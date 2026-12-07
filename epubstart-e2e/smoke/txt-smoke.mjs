// Real-app Windows WebView2 smoke for P3.1 TXT + desktop single-instance lock.
// Parks and restores %APPDATA%\com.epubstart.reader identically to smoke/run.mjs.
import { chromium } from 'playwright';
import { spawn, execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const EXE = path.resolve(REPO, 'src-tauri/target/release/epub-start.exe');
const FILL_DIALOG = path.join(HERE, 'fill-dialog.ps1');
const APP_DATA = path.join(process.env.APPDATA, 'com.epubstart.reader');
const BACKUP = `${APP_DATA}.smoke-backup`;
const CDP_PORT = 9225;

const SAMPLE_UTF16 = path.resolve(REPO, '测试文档存放处/txt/这里是终末停滞委员会 外传 精翻 utf-8.txt');
const SAMPLE_12MB = path.resolve(REPO, '测试文档存放处/txt/p31-samples/large-12mb-utf8.txt');
const SAMPLE_BIG5 = path.resolve(REPO, '测试文档存放处/txt/p31-samples/taiwan-novel-big5.txt');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isAppRunning() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq epub-start.exe"', { encoding: 'utf8' });
    return out.toLowerCase().includes('epub-start.exe');
  } catch {
    return false;
  }
}

function killApp() {
  try {
    execSync('taskkill /IM epub-start.exe /F', { stdio: 'ignore' });
  } catch {}
}

async function waitForCdp(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(`http://localhost:${port}/json/version`);
      if (r.ok) return;
    } catch {}
    if (Date.now() > deadline) throw new Error(`CDP timeout on port ${port}`);
    await sleep(350);
  }
}

async function launchApp() {
  const child = spawn(EXE, [], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
    },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  await waitForCdp(CDP_PORT);
  const browser = await chromium.connectOverCDP(`http://localhost:${CDP_PORT}`);
  const page = browser.contexts()[0].pages()[0];
  page.setDefaultTimeout(15000);
  await page.waitForLoadState('domcontentloaded');
  return { browser, page };
}

async function closeApp(browser) {
  try { await browser.close(); } catch {}
  try {
    execSync('powershell -NoProfile -Command "Get-Process epub-start -ErrorAction SilentlyContinue | ForEach-Object { $_.CloseMainWindow() | Out-Null }"', { stdio: 'ignore' });
  } catch {}
  for (let i = 0; i < 15; i += 1) {
    if (!isAppRunning()) return;
    await sleep(300);
  }
  killApp();
  await sleep(600);
}

async function importViaDialog(page, filePath, expectedTitleFragment) {
  await page.getByRole('button', { name: '导入' }).first().click();
  await page.getByRole('menuitem', { name: '添加单本书籍' }).click();
  await sleep(900);
  const card = page
    .locator('article.library-book-card')
    .filter({ hasText: expectedTitleFragment })
    .first();
  const fill = () => {
    try {
      const out = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', FILL_DIALOG, '-FilePath', filePath], {
        encoding: 'utf8',
        timeout: 40000,
      });
      console.log(`    [fill] ${out.trim().split('\n').join(' | ')}`);
      return true;
    } catch (err) {
      console.log(`    [fill] failed: ${String(err.message).split('\n')[0]}`);
      return false;
    }
  };
  fill();
  // The native dialog fill can lose the foreground race on Windows; retry once if no card appears.
  try {
    await card.waitFor({ state: 'visible', timeout: 12000 });
    return;
  } catch {}
  if (fill()) {
    await card.waitFor({ state: 'visible', timeout: 20000 });
  } else {
    await card.waitFor({ state: 'visible', timeout: 5000 });
  }
}

async function openCard(page, titleFragment) {
  await page
    .locator('article.library-book-card')
    .filter({ hasText: titleFragment })
    .first()
    .getByRole('button')
    .first()
    .click();
  await page
    .locator('dialog[open]')
    .getByRole('button', { name: /开始阅读|继续阅读/ })
    .first()
    .click();
  await page.locator('[data-reader-format="txt"]').waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('[data-txt-article]').waitFor({ state: 'visible', timeout: 30000 });
}

async function openTools(page) {
  const back = page.getByRole('button', { name: '返回书架' });
  if (await back.first().isVisible().catch(() => false)) return;
  await page.getByRole('button', { name: /显示阅读工具|阅读工具/ }).first().click();
  await back.first().waitFor({ state: 'visible', timeout: 6000 });
}

async function backToShelf(page) {
  await openTools(page);
  await page.getByRole('button', { name: '返回书架' }).first().click();
  await page.locator('article.library-book-card').first().waitFor({ state: 'visible', timeout: 15000 });
}

// Recover to shelf state after a mid-scenario failure (reader open, panel open, etc.)
async function ensureOnShelf(page) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const importBtn = page.getByRole('button', { name: '导入' }).first();
    if (await importBtn.isVisible().catch(() => false)) return;
    const inReader = await page.locator('[data-reader-format]').first().isVisible().catch(() => false);
    if (inReader) {
      await backToShelf(page).catch(() => {});
    } else {
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(400);
    }
  }
}

const results = [];
let parked = false;
let session = null;

async function scenario(name, fn) {
  console.log(`[txt-smoke] ${name} ...`);
  try {
    if (session) await ensureOnShelf(session.page);
    const detail = await fn();
    results.push({ name, pass: true, detail });
    console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
    results.push({ name, pass: false, detail: msg });
    console.log(`  [FAIL] ${name} — ${msg}`);
    if (session) {
      try {
        const stamp = Date.now();
        const evidenceDir = path.join(HERE, '..', '..', 'target', 'txt-smoke');
        fs.mkdirSync(evidenceDir, { recursive: true });
        const shotPath = path.join(evidenceDir, `txt-smoke-fail-${stamp}.png`);
        await session.page.screenshot({ path: shotPath });
        const dump = await session.page.evaluate(() => document.body.innerText.slice(0, 500)).catch(() => '<eval failed>');
        console.log(`  [evidence] screenshot: ${shotPath}`);
        console.log(`  [evidence] body: ${JSON.stringify(dump)}`);
      } catch {}
      await ensureOnShelf(session.page).catch(() => {});
    }
  }
}

try {
  if (isAppRunning()) throw new Error('epub-start.exe is already running; close it first');
  if (fs.existsSync(BACKUP)) throw new Error(`stale backup exists at ${BACKUP}; restore manually first`);
  if (fs.existsSync(APP_DATA)) {
    fs.renameSync(APP_DATA, BACKUP);
    parked = true;
    console.log(`[txt-smoke] real profile parked at ${BACKUP}`);
  }

  session = await launchApp();

  await scenario('SINGLE-INSTANCE 桌面单实例锁阻断双开', async () => {
    const second = spawn(EXE, [], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    second.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => { try { second.kill(); } catch {} resolve('still-running'); }, 8000);
      second.on('exit', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
    });
    if (code === 'still-running') {
      throw new Error('second instance did not exit under single-instance lock');
    }
    // Primary instance must remain healthy and responsive (allow brief reflow)
    await session.page.getByRole('button', { name: '导入' }).first().waitFor({ state: 'visible', timeout: 8000 });
    return `2nd instance exited with code ${code}; primary healthy${stderr.trim() ? `; stderr: ${stderr.trim().slice(0, 90)}` : ''}`;
  });

  await scenario('TXT-UTF16 BOM优先（标名utf-8.txt的真实UTF-16LE文件）', async () => {
    await importViaDialog(session.page, SAMPLE_UTF16, '外传');
    await openCard(session.page, '外传');
    await sleep(1200);
    const text = await session.page.locator('[data-txt-article]').innerText();
    if (text.length < 40) throw new Error(`unexpectedly short text (${text.length})`);
    if (text.includes('\uFFFD')) throw new Error('mojibake U+FFFD detected in UTF-16LE book');
    await backToShelf(session.page);
    return `rendered ${text.length} chars cleanly without mojibake`;
  });

  await scenario('TXT-12MB 流式Range大文件 + 目录 + 翻页 + 字号与重启恢复', async () => {
    const t0 = Date.now();
    await importViaDialog(session.page, SAMPLE_12MB, 'large-12mb-utf8');
    await openCard(session.page, 'large-12mb-utf8');
    const loadMs = Date.now() - t0;
    const initialText = await session.page.locator('[data-txt-article]').innerText();
    if (!initialText.includes('第1章')) throw new Error('expected 第1章 in rendered text');

    // Open TOC and verify heuristic chapters populated
    await openTools(session.page);
    await session.page.getByRole('button', { name: '目录' }).first().click();
    await sleep(500);
    const tocText = await session.page.locator('[data-reader-panel]').innerText();
    if (!tocText.includes('第2章')) throw new Error('heuristic TOC missing 第2章');
    await session.page.getByRole('button', { name: '关闭' }).first().click();

    // Advance pages via ArrowRight; page indicator lives in the chrome (visible once tools opened)
    const indicator = async () => {
      const el = session.page.locator('[data-reader-page]').first();
      if (!(await el.isVisible().catch(() => false))) return '';
      return (await el.innerText()).trim();
    };
    const beforeInd = await indicator();
    await session.page.keyboard.press('ArrowRight');
    await sleep(400);
    await session.page.keyboard.press('ArrowRight');
    await sleep(600);
    const afterInd = await indicator();
    if (!afterInd || afterInd === '—') {
      throw new Error(`page indicator unreadable after ArrowRight (before=${beforeInd})`);
    }
    if (beforeInd === afterInd) {
      throw new Error(`ArrowRight did not advance TXT page (${beforeInd})`);
    }

    // Adjust font size in settings and wait for debounced save + progress flush
    await openTools(session.page);
    await session.page.getByRole('button', { name: '设置' }).first().click();
    const slider = session.page.locator('input[aria-label="字号滑块"]').first();
    await slider.waitFor({ state: 'visible', timeout: 6000 });
    const beforeSize = Number(await slider.inputValue());
    const targetSize = beforeSize >= 22 ? beforeSize - 2 : beforeSize + 2;
    const key = targetSize > beforeSize ? 'ArrowUp' : 'ArrowDown';
    await slider.focus();
    for (let i = 0; i < 2; i += 1) {
      await session.page.keyboard.press(key);
      await sleep(250);
    }
    await sleep(3200); // let settings + txt_anchor flush settle
    await closeApp(session.browser);
    session = null;

    // Relaunch and verify font size, and that txt_anchor restored past page 1
    session = await launchApp();
    await openCard(session.page, 'large-12mb-utf8');
    await sleep(1200);
    await openTools(session.page);
    const restoredInd = await indicator();
    const restoredPage = Number((restoredInd.match(/^(\d+) \/ /) ?? [])[1] ?? 0);
    if (restoredPage <= 1) {
      throw new Error(`txt_anchor did not restore past page 1 after restart (indicator: ${restoredInd})`);
    }
    await session.page.getByRole('button', { name: '设置' }).first().click();
    const restoredSize = Number(await session.page.locator('input[aria-label="字号滑块"]').first().inputValue());
    if (restoredSize !== targetSize) {
      throw new Error(`font size not persisted: expected ${targetSize}, got ${restoredSize}`);
    }
    await session.page.getByRole('button', { name: '完成' }).first().click();
    await backToShelf(session.page);
    return `12 MiB loaded+indexed (${loadMs}ms incl. dialog), TOC ok, page ${beforeInd}->${afterInd}, size ${beforeSize}->${restoredSize} persisted`;
  });

  await scenario('TXT-PAGINATION 翻页步长与真实列距对齐（累计漂移）', async () => {
    await openCard(session.page, 'large-12mb-utf8');
    await sleep(1200);

    // Zero the text indent so every line starts exactly at a column-left edge
    await openTools(session.page);
    await session.page.getByRole('button', { name: '设置' }).first().click();
    await session.page.locator('summary').filter({ hasText: '更多排版' }).first().click();
    await sleep(400);
    const decBtn = session.page.getByRole('button', { name: '首行缩进减小' }).first();
    await decBtn.waitFor({ state: 'visible', timeout: 6000 });
    for (let i = 0; i < 4; i += 1) {
      await decBtn.click();
      await sleep(220);
    }
    await session.page.getByRole('button', { name: '完成' }).first().click();
    await sleep(1600);

    // Turn forward 15 pages; cumulative drift (if any) becomes measurable.
    // Track per-press scroll positions so the evidence shows effective pages advanced.
    const slTrack = [];
    for (let i = 0; i < 15; i += 1) {
      await session.page.keyboard.press('ArrowRight');
      await sleep(260);
      slTrack.push(await session.page.evaluate(() => document.querySelector('[data-txt-viewport]')?.scrollLeft ?? -1));
    }
    await sleep(500);

    const m = await session.page.evaluate(() => {
      const vp = document.querySelector('[data-txt-viewport]');
      const art = document.querySelector('[data-txt-article]');
      if (!vp || !art) return { error: 'reader nodes missing' };
      const range = document.createRange();
      range.selectNodeContents(art);
      const rects = Array.from(range.getClientRects());
      const xs = [...new Set(rects.map((r) => Math.round(r.x * 100) / 100))].sort((a, b) => a - b);
      const diffs = [];
      for (let i = 1; i < xs.length; i += 1) diffs.push(Math.round((xs[i] - xs[i - 1]) * 100) / 100);
      diffs.sort((a, b) => a - b);
      const pitch = diffs.length ? diffs[Math.floor(diffs.length / 2)] : null;
      const sl = vp.scrollLeft;
      let errPx = null;
      if (pitch) {
        const ratio = sl / pitch;
        const frac = Math.abs(ratio - Math.round(ratio));
        errPx = Math.round(Math.min(frac, 1 - frac) * pitch * 1000) / 1000;
      }
      return {
        pitch,
        scrollLeft: sl,
        errPx,
        clientWidth: art.clientWidth,
        rectWidth: Math.round(art.getBoundingClientRect().width * 10000) / 10000,
        nxs: xs.length,
      };
    });
    if (m.error) throw new Error(m.error);
    if (!m.pitch) throw new Error(`no column pitch measurable (nxs=${m.nxs})`);
    if (!(m.errPx < 1)) {
      throw new Error(`cumulative drift ${m.errPx}px (pitch=${m.pitch}, sl=${m.scrollLeft}, clientW=${m.clientWidth}, rectW=${m.rectWidth}, track=${slTrack.map((v) => Math.round(v)).join(',')})`);
    }
    await backToShelf(session.page);
    return `aligned within ${m.errPx}px (pitch=${m.pitch}, clientW=${m.clientWidth}, rectW=${m.rectWidth}, track=${slTrack.map((v) => Math.round(v)).join(',')})`;
  });

  await scenario('TXT-BIG5 手动编码覆写持久化（auto -> big5）', async () => {
    await importViaDialog(session.page, SAMPLE_BIG5, 'taiwan-novel-big5');
    await openCard(session.page, 'taiwan-novel-big5');
    await sleep(800);

    // Switch encoding from auto (gb18030 fallback) to big5 in Settings
    await openTools(session.page);
    await session.page.getByRole('button', { name: '设置' }).first().click();
    const select = session.page.getByLabel('文本编码');
    await select.waitFor({ state: 'visible', timeout: 6000 });
    await select.selectOption('big5');
    await sleep(1500);
    await session.page.getByRole('button', { name: '完成' }).first().click();
    await sleep(500);

    const decoded = await session.page.locator('[data-txt-article]').innerText();
    if (!decoded.includes('黃昏的圖書館') || !decoded.includes('遠方的來信')) {
      throw new Error(`Big5 text did not decode cleanly: ${decoded.slice(0, 80)}`);
    }

    // Restart and verify Big5 override persisted
    await closeApp(session.browser);
    session = null;
    session = await launchApp();
    await openCard(session.page, 'taiwan-novel-big5');
    await sleep(1200);
    const afterRestart = await session.page.locator('[data-txt-article]').innerText();
    if (!afterRestart.includes('黃昏的圖書館')) {
      throw new Error('Big5 encoding override did not persist across restart');
    }
    return 'switched auto->big5, Traditional Chinese verified before & after restart';
  });
} finally {
  if (session) await closeApp(session.browser);
  killApp();
  await sleep(600);
  try { fs.rmSync(APP_DATA, { recursive: true, force: true }); } catch {}
  if (parked && fs.existsSync(BACKUP)) {
    fs.renameSync(BACKUP, APP_DATA);
    console.log('[txt-smoke] real profile restored');
  }
}

console.log('\n=== TXT SMOKE SUMMARY ===');
for (const r of results) {
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
}
if (results.some((r) => !r.pass)) process.exit(1);
