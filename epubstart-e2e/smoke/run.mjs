// Real-application Windows smoke harness.
//
// Unlike the browser-harness regression suite (../e2e, tauri-mock), this layer
// drives the real built epub-start.exe over the WebView2 CDP debug port: real
// Tauri IPC, real SQLite, real process restarts. It is a smoke layer for normal
// usage paths, not a boundary matrix.
//
// Usage:
//   node smoke/run.mjs                 # full run, auto file-dialog fill, fallback manual
//   node smoke/run.mjs --manual-dialog # pause at the file dialog for a human pick
//   node smoke/run.mjs --keep-evidence # keep smoke app-data for inspection (backup still restored)
//
// Data safety: the real profile (%APPDATA%/com.epubstart.reader) is renamed aside
// for the whole run and restored in a finally block. A stale backup means a
// previous run died mid-way; it is restored before anything else happens.

import { chromium } from 'playwright';
import { spawn, execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXE = path.resolve(here, '../../src-tauri/target/release/epub-start.exe');
const FIXTURES = path.resolve(here, '../fixtures');
const CDP_PORT = 9223;
const APP_DATA = path.join(process.env.APPDATA, 'com.epubstart.reader');
const BACKUP = APP_DATA + '.smoke-backup';
const EVIDENCE_DIR = path.resolve(here, '../../target/smoke');
const args = process.argv.slice(2);
const MANUAL_DIALOG = args.includes('--manual-dialog');

const results = [];
function record(id, pass, note = '') {
  results.push({ id, pass, note });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${id}${note ? ' — ' + note : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- preflight ----------

function exeRunning() {
  try {
    return execSync('tasklist /FI "IMAGENAME eq epub-start.exe" /NH', { encoding: 'utf8' }).includes('epub-start.exe');
  } catch { return false; }
}

function prepareDataIsolation() {
  if (fs.existsSync(BACKUP)) {
    console.log('[smoke] stale backup found from an interrupted run, restoring it first');
    if (fs.existsSync(APP_DATA)) fs.rmSync(APP_DATA, { recursive: true, force: true });
    fs.renameSync(BACKUP, APP_DATA);
  }
  if (!fs.existsSync(APP_DATA)) {
    console.log('[smoke] no existing profile, nothing to park');
    return false;
  }
  fs.renameSync(APP_DATA, BACKUP);
  console.log('[smoke] real profile parked at', BACKUP);
  return true;
}

function restoreData(parked, keepEvidence) {
  let ok = true;
  if (fs.existsSync(APP_DATA)) {
    if (keepEvidence) {
      const target = path.join(EVIDENCE_DIR, 'smoke-appdata');
      try {
        fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
        fs.rmSync(target, { recursive: true, force: true });
        fs.cpSync(APP_DATA, target, { recursive: true });
        console.log('[smoke] smoke app-data evidence saved to', target);
      } catch (error) {
        ok = false;
        console.error('[smoke] evidence save failed, discarding smoke profile:', error.message);
      }
    }
    try {
      fs.rmSync(APP_DATA, { recursive: true, force: true });
    } catch (error) {
      ok = false;
      console.error('[smoke] failed to remove smoke profile:', error.message);
    }
  }
  try {
    if (parked && fs.existsSync(BACKUP)) {
      if (fs.existsSync(APP_DATA)) throw new Error('smoke profile still exists at ' + APP_DATA);
      fs.renameSync(BACKUP, APP_DATA);
      console.log('[smoke] real profile restored');
    }
  } catch (error) {
    ok = false;
    console.error('[smoke] RESTORE FAILED, real profile is at', BACKUP, error.message);
  }
  return ok;
}

// ---------- app lifecycle ----------

async function waitCdp(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://localhost:${CDP_PORT}/json/version`);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await sleep(400);
  }
  throw new Error('CDP port did not open in time');
}

async function launchApp() {
  const proc = spawn(EXE, [], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}` },
    detached: true,
    stdio: 'ignore',
  });
  proc.unref();
  await waitCdp();
  const browser = await chromium.connectOverCDP(`http://localhost:${CDP_PORT}`);
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? (await context.waitForEvent('page'));
  page.setDefaultTimeout(15000);
  return { proc, browser, page };
}

async function closeAppGracefully() {
  try { execSync('taskkill /IM epub-start.exe', { stdio: 'ignore' }); } catch { /* already gone */ }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (!exeRunning()) return;
    await sleep(300);
  }
  try { execSync('taskkill /IM epub-start.exe /F', { stdio: 'ignore' }); } catch { /* give up */ }
}

// ---------- native file dialog ----------

function fillDialog(filePath) {
  const script = path.join(here, 'fill-dialog.ps1');
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-FilePath', filePath], { stdio: 'ignore' });
}

async function importBook(page, filePath, title, { timeoutMs = 90000 } = {}) {
  await page.getByRole('button', { name: '导入' }).first().click();
  await page.getByRole('menuitem', { name: '添加单本书籍' }).click();
  if (MANUAL_DIALOG) {
    console.log(`  [manual] 请在文件对话框中选择: ${filePath}`);
  } else {
    // Let the dialog open before the filler starts hunting for it.
    await sleep(800);
    try { fillDialog(filePath); } catch (error) {
      console.log(`  [warn] dialog auto-fill failed (${error.message}); please pick manually: ${filePath}`);
    }
  }
  console.log('    [step] dialog filled, waiting card: ' + title);
  await page.locator('article.library-book-card').filter({ hasText: title }).first()
    .waitFor({ state: 'visible', timeout: timeoutMs });
  console.log('    [step] card visible');
}

// ---------- small UI helpers ----------

async function openBookCard(page, text) {
  console.log('    [step] click card: ' + text);
  await page.locator('article.library-book-card').filter({ hasText: text }).first()
    .getByRole('button').first().click();
  console.log('    [step] card clicked, clicking open');
  await page.locator('dialog[open]').getByRole('button', { name: /开始阅读|继续阅读/ }).first().click();
  console.log('    [step] open clicked');
}

async function readerText(page) {
  const frame = page.frames().find((f) => f !== page.mainFrame() && f.url() !== 'about:blank');
  if (!frame) return '';
  try { return await frame.locator('body').innerText({ timeout: 5000 }); } catch { return ''; }
}

async function openReaderTools(page) {
  const back = page.getByRole('button', { name: '返回书架' });
  if (await back.first().isVisible().catch(() => false)) return;
  await page.getByRole('button', { name: '阅读工具' }).first().click();
  await back.first().waitFor({ state: 'visible', timeout: 6000 });
}

async function backToShelf(page) {
  await openReaderTools(page);
  console.log('    [step] tools open, clicking back');
  await page.getByRole('button', { name: '返回书架' }).first().click();
  await page.locator('article.library-book-card').first().waitFor({ state: 'visible' });
  console.log('    [step] back on shelf');
}

// ---------- scenarios ----------

async function s1ShelfImportOpen(page, bookA) {
  await page.getByRole('button', { name: '导入' }).first().waitFor({ state: 'visible' });
  const cards = await page.locator('article.library-book-card').count();
  if (cards !== 0) throw new Error(`expected empty library, found ${cards} cards`);
  await importBook(page, bookA, 'Long Chapter');
  await openBookCard(page, 'Long Chapter');
  await page.waitForTimeout(4000);
  const text = await readerText(page);
  if (!text || text.trim().length < 20) throw new Error('reader text did not render');
  await backToShelf(page);
}

async function s2PercentPathImport(page, stagedB) {
  await importBook(page, stagedB, 'CJK Mixed');
  await openBookCard(page, 'CJK Mixed');
  await page.waitForTimeout(4000);
  const text = await readerText(page);
  if (!text || text.trim().length < 20) throw new Error('percent-path book text did not render');
  await backToShelf(page);
}

async function s3FastSwitch(page, bookAName, bookBName) {
  await openBookCard(page, bookAName);
  await page.waitForTimeout(1500);
  await backToShelf(page); // close A quickly after opening
  await openBookCard(page, bookBName);
  await page.waitForTimeout(4000);
  const rendered = await readerText(page);
  if (!rendered || rendered.trim().length < 20) throw new Error('book B text did not render');
  // epub.js renders the whole chapter into the iframe and paginates via CSS columns,
  // so frame text is constant across pages; the user-visible page indicator is not.
  const indicator = async () => (await page.locator('body').innerText()).match(/\d+ \/ \d+/)?.[0] ?? '';
  const before = await indicator();
  for (let i = 0; i < 3; i += 1) {
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(900);
  }
  const after = await indicator();
  if (!before || before === after) throw new Error('page turn did not advance indicator: ' + before + ' -> ' + after);
  await backToShelf(page);
}

async function s4ImageViewer(page, imageBook, imageName) {
  await importBook(page, imageBook, 'Chapter Top Image');
  await openBookCard(page, imageName);
  await page.waitForTimeout(4500);
  const frame = page.frames().find((f) => f !== page.mainFrame() && f.url() !== 'about:blank');
  if (!frame) throw new Error('no reader frame');
  const img = frame.locator('img').first();
  await img.waitFor({ state: 'visible', timeout: 8000 });
  await img.click();
  const close = page.getByRole('button', { name: '← 返回正文' });
  await close.waitFor({ state: 'visible', timeout: 8000 });
  await close.click();
  await page.waitForTimeout(600);
  await backToShelf(page);
}

async function s5ReflowAndRestart(page, relaunch, bookBName) {
  await openBookCard(page, bookBName);
  await page.waitForTimeout(4000);
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(1200);
  const anchor = (await readerText(page)).trim().slice(0, 60);
  // Change font size through the settings panel slider.
  await openReaderTools(page);
  await page.getByRole('button', { name: '设置' }).first().click();
  const slider = page.locator('input[aria-label="字号滑块"]').first();
  await slider.waitFor({ state: 'visible', timeout: 8000 });
  const before = Number(await slider.inputValue());
  const direction = before >= 24 ? 'ArrowDown' : 'ArrowUp';
  const target = before + (direction === 'ArrowUp' ? 4 : -4);
  await slider.focus();
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press(direction);
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(2500); // let reflow + delayed save flush settle
  await page.keyboard.press('Escape');
  await page.waitForTimeout(1000);
  await closeAppGracefully();
  // Relaunch and verify persistence.
  const again = await relaunch();
  await openBookCard(again.page, bookBName);
  await again.page.waitForTimeout(4500);
  const text = (await readerText(again.page)).trim();
  const slider2 = again.page.locator('input[aria-label="字号滑块"]');
  await openReaderTools(again.page);
  await again.page.getByRole('button', { name: '设置' }).first().click();
  const persisted = Number(await slider2.inputValue({ timeout: 8000 }).catch(() => NaN));
  if (persisted !== target) throw new Error(`font size not persisted: expected ${target}, got ${persisted}`);
  if (anchor && text.includes(anchor.slice(0, 30))) {
    return 'position restored on same content';
  }
  return `font persisted; anchor differs (acceptable per scenario: reasonable anchoring), first text: ${text.slice(0, 30)}`;
}

// ---------- main ----------

async function main() {
  if (!fs.existsSync(EXE)) throw new Error(`exe not found: ${EXE}`);
  if (exeRunning()) throw new Error('epub-start.exe is already running; close it first');
  for (const name of ['long-chapter.epub', 'cjk-mixed.epub', 'chapter-top-image.epub']) {
    if (!fs.existsSync(path.join(FIXTURES, name))) throw new Error(`fixture missing: ${name} (run npm run fixtures)`);
  }

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'epub-smoke-'));
  const bookA = path.join(FIXTURES, 'long-chapter.epub');
  const stagedB = path.join(staging, '测试 书 β.epub');
  fs.copyFileSync(path.join(FIXTURES, 'cjk-mixed.epub'), stagedB);
  const bookC = path.join(FIXTURES, 'chapter-top-image.epub');
  const nameA = 'Long Chapter';
  const nameB = 'CJK Mixed';
  const nameC = 'Chapter Top Image';

  const parked = prepareDataIsolation();
  let browser = null;
  let restoreOk = true;
  try {
    console.log('[smoke] launching app (round 1)');
    let session = await launchApp();
    browser = session.browser;

    const run = async (id, fn) => {
      process.stdout.write(`[smoke] ${id} ...\n`);
      try { record(id, true, (await fn()) ?? ''); }
      catch (error) { record(id, false, error.message); }
    };

    await run('SHELF-01 空库导入开书返回', () => s1ShelfImportOpen(session.page, bookA));
    await run('IMPORT-百分号路径', () => s2PercentPathImport(session.page, stagedB));
    await run('READER-01 快速切书翻页', () => s3FastSwitch(session.page, nameA, nameB));
    await run('IMAGE-01 图片查看器', () => s4ImageViewer(session.page, bookC, nameC));
    await run('READER-02 字号与重启恢复', () => s5ReflowAndRestart(session.page, async () => {
      console.log('[smoke] relaunching app (round 2)');
      session = await launchApp();
      browser = session.browser;
      return session;
    }, nameB));
  } finally {
    try { if (browser) await browser.close(); } catch { /* already closed */ }
    await closeAppGracefully();
    restoreOk = restoreData(parked, args.includes('--keep-evidence'));
    fs.rmSync(staging, { recursive: true, force: true });
  }

  console.log('\n=== smoke results ===');
  for (const row of results) console.log(`${row.pass ? 'PASS' : 'FAIL'}  ${row.id}${row.note ? '  — ' + row.note : ''}`);
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const logPath = path.join(EVIDENCE_DIR, `smoke-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
  fs.writeFileSync(logPath, results.map((r) => `${r.pass ? 'PASS' : 'FAIL'}\t${r.id}\t${r.note}`).join('\n') + '\n');
  console.log('evidence:', logPath);
  process.exitCode = results.every((r) => r.pass) && restoreOk ? 0 : 1;
}

main().catch((error) => { console.error('[smoke] fatal:', error.message); process.exitCode = 2; });
