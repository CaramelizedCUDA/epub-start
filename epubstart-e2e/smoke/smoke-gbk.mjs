// Real-app WebView2 smoke for the uncommitted P3 changes.
// Covers: legacy TXT encodings (gb18030 / big5 / shift_jis) entering the series
// search index, UTF-16 code-unit offsets in TXT search payloads, and GBK-named
// ZIP entries (CBZ chapters + EPUB spine). Parks and restores the real profile
// exactly like smoke/run.mjs and smoke/txt-smoke.mjs.
//
// Usage:
//   node epubstart-e2e/smoke/smoke-gbk.mjs --prep-only   # fixtures + expectations only
//   node epubstart-e2e/smoke/smoke-gbk.mjs               # full run
import { chromium } from 'playwright';
import { spawn, execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const EXE = path.resolve(REPO, 'src-tauri/target/release/epub-start.exe');
const FILL_DIALOG = path.resolve(REPO, 'epubstart-e2e/smoke/fill-dialog.ps1');
const CORPUS = path.resolve(REPO, '测试文档存放处');
const SAMPLES = path.join(CORPUS, 'txt/p31-samples');
const FIX = path.join(CORPUS, 'smoke-gbk');
const EVIDENCE = path.join(REPO, 'target', 'smoke-gbk');
const APP_DATA = path.join(process.env.APPDATA, 'com.epubstart.reader');
const BACKUP = APP_DATA + '.smoke-backup';
const CDP_PORT = 9226;
const PREP_ONLY = process.argv.includes('--prep-only');
const SERIES_NAME = '烟测系列';
const MID_MARKER = '烟测中段词';
const TAIL_MARKER = '烟测尾词';
const BEFORE_MARKER = '烟测前置词';
const HEADER_LINE = '第一章 astral 多段偏移烟测';
const ASTRAL = String.fromCodePoint(0x20000);
const MARKER_RE = /【定位标记 \d{4}】/g;

const NOVEL = path.join(SAMPLES, 'novel-gb18030.txt');
const SHIFTJIS = path.join(SAMPLES, 'japanese-novel-shiftjis.txt');
const BIG5 = path.join(SAMPLES, 'taiwan-novel-big5.txt');
const ASTRAL_GB = path.join(FIX, 'astral-gb18030.txt');
const ASTRAL_UTF8 = path.join(FIX, 'astral-utf8.txt');
const ASTRAL_LARGE = path.join(FIX, 'astral-large-utf8.txt');
const EPUB_SRC = path.join(FIX, 'gbk-names.epub');
const CBZ_SRC = path.join(FIX, 'gbk-names.cbz');

const LEGACY = [
  { key: 'novel', file: NOVEL, phrase: '不能舍弃对魔法的向往之心。', encoding: 'gb18030', override: 'gb18030' },
  { key: 'shiftjis', file: SHIFTJIS, phrase: '静かな放課後', encoding: 'shift_jis', override: 'shift_jis' },
  { key: 'big5', file: BIG5, phrase: '黃昏的圖書館', encoding: 'big5', override: 'big5' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- fixtures ----------

function buildLargeAstralText() {
  const lines = [HEADER_LINE];
  let marker = 0;
  const fillerLines = 1700;
  for (let i = 0; i < fillerLines; i += 1) {
    if (i % 24 === 0) {
      lines.push('【定位标记 ' + String(marker).padStart(4, '0') + '】');
      marker += 1;
    }
    if (i === Math.floor(fillerLines / 2)) lines.push(MID_MARKER + '：这一行出现在文件中部。');
    lines.push(ASTRAL.repeat(20) + '烟测填充文本'.repeat(6));
  }
  lines.push(TAIL_MARKER);
  return lines.join('\n'); // no trailing newline: the last segment keeps the tail marker
}

/** Mirrors src/features/reader/txt/txtStreamLoader.ts drainSegments/emitSegment. */
function readerSegments(buf, encoding) {
  const TARGET = 24 * 1024;
  const decoder = new TextDecoder(encoding, { fatal: false });
  const segments = [];
  let pos = 0;
  let charCursor = 0;
  let fallbacks = 0;
  const emit = (byteStart, byteEnd) => {
    if (byteEnd <= byteStart) return;
    const text = decoder.decode(buf.subarray(byteStart, byteEnd)).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    segments.push({ index: segments.length, byteStart, byteEnd, charStart: charCursor, charEnd: charCursor + text.length, text });
    charCursor += text.length;
  };
  while (buf.length - pos >= TARGET) {
    const window = buf.subarray(pos, pos + TARGET);
    let cut = -1;
    for (let i = window.length - 1; i >= 0; i -= 1) {
      if (window[i] === 0x0a) { cut = i + 1; break; }
    }
    if (cut <= 0) { fallbacks += 1; cut = TARGET; }
    emit(pos, pos + cut);
    pos += cut;
  }
  if (pos < buf.length) emit(pos, buf.length);
  return { segments, totalChars: charCursor, fallbacks };
}

/** Mirrors findSegmentForCharOffset in txtEngine.ts. */
function findSegmentForCharOffset(segments, charOffset) {
  if (segments.length === 0) return 0;
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const seg = segments[mid];
    if (charOffset < seg.charStart) hi = mid - 1;
    else if (charOffset >= seg.charEnd && mid < segments.length - 1) lo = mid + 1;
    else return mid;
  }
  return 0;
}

function firstNonEmptyLine(text) {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

function pickUniqueCjkRun(text, others, minRatio) {
  const start = Math.floor(text.length * minRatio);
  for (let i = start; i < text.length - 12; i += 1) {
    const candidate = text.slice(i, i + 10);
    if (!/^[\u4e00-\u9fff]{10}$/.test(candidate)) continue;
    if (text.indexOf(candidate) !== i) continue;
    if (others.some((other) => other.includes(candidate))) continue;
    return { phrase: candidate, offset: i };
  }
  throw new Error('no unique 10-char CJK run found after the requested ratio');
}

function prepareFixtures() {
  fs.mkdirSync(FIX, { recursive: true });
  const largeText = buildLargeAstralText();
  fs.writeFileSync(ASTRAL_LARGE, Buffer.from(largeText, 'utf8'));
  const largeBuf = fs.readFileSync(ASTRAL_LARGE);
  const large = readerSegments(largeBuf, 'utf-8');
  if (large.fallbacks !== 0) throw new Error('astral-large fixture needs a newline inside every 24 KiB window');

  const novelBuf = fs.readFileSync(NOVEL);
  const novelText = new TextDecoder('gb18030').decode(novelBuf);
  const novel = readerSegments(novelBuf, 'gb18030');
  if (novel.fallbacks !== 0) throw new Error('gb18030 novel needs a newline inside every 24 KiB window');

  const others = [
    new TextDecoder('big5').decode(fs.readFileSync(BIG5)),
    new TextDecoder('shift_jis').decode(fs.readFileSync(SHIFTJIS)),
    largeText,
    new TextDecoder('utf-8').decode(fs.readFileSync(ASTRAL_UTF8)),
    new TextDecoder('gb18030').decode(fs.readFileSync(ASTRAL_GB)),
  ];
  const late = pickUniqueCjkRun(novelText, others, 0.55);

  const small = {};
  for (const [key, file, enc] of [['gb18030', ASTRAL_GB, 'gb18030'], ['utf8', ASTRAL_UTF8, 'utf-8']]) {
    const text = new TextDecoder(enc).decode(fs.readFileSync(file));
    small[key] = { utf16: text.length, scalars: [...text].length };
  }

  return {
    largeText,
    largeSegs: large.segments,
    largeUtf16: largeText.length,
    largeScalars: [...largeText].length,
    midOffset: largeText.indexOf(MID_MARKER),
    midScalarOffset: [...largeText.slice(0, largeText.indexOf(MID_MARKER))].length,
    tailOffset: largeText.indexOf(TAIL_MARKER),
    novelText,
    novelSegs: novel.segments,
    novelFirstLine: firstNonEmptyLine(novelText).slice(0, 16),
    latePhrase: late.phrase,
    lateOffset: late.offset,
    small,
  };
}

// ---------- app lifecycle ----------

function isAppRunning() {
  try {
    return execSync('tasklist /FI "IMAGENAME eq epub-start.exe"', { encoding: 'utf8' }).toLowerCase().includes('epub-start.exe');
  } catch { return false; }
}

function killApp() {
  try { execSync('taskkill /IM epub-start.exe /F', { stdio: 'ignore' }); } catch {}
}

async function waitForCdp(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch('http://localhost:' + port + '/json/version');
      if (r.ok) return;
    } catch {}
    if (Date.now() > deadline) throw new Error('CDP timeout on port ' + port);
    await sleep(350);
  }
}

async function launchApp() {
  const child = spawn(EXE, [], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + CDP_PORT },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  await waitForCdp(CDP_PORT);
  const browser = await chromium.connectOverCDP('http://localhost:' + CDP_PORT);
  const page = browser.contexts()[0].pages()[0];
  page.setDefaultTimeout(20000);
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

// ---------- UI helpers ----------

async function ipc(page, cmd, args = {}) {
  return page.evaluate(({ cmd, args }) => window.__TAURI_INTERNALS__.invoke(cmd, args), { cmd, args });
}

async function listBooks(page) {
  return ipc(page, 'list_books');
}

/**
 * Imports one file through the native dialog and returns the newly added book.
 * Identifies the book by the shelf card count plus a list_books diff, so titles
 * that come from container metadata (EPUB OPF, CBZ catalog) are not guessed.
 */
async function importViaDialog(page, filePath) {
  const cards = page.locator('article.library-book-card');
  const beforeCount = await cards.count();
  const beforeIds = new Set((await listBooks(page)).map((b) => b.id));
  await page.getByRole('button', { name: '导入' }).first().click();
  await page.getByRole('menuitem', { name: '添加单本书籍' }).click();
  await sleep(900);
  const fill = () => {
    try {
      execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', FILL_DIALOG, '-FilePath', filePath], {
        encoding: 'utf8',
        timeout: 40000,
      });
      return true;
    } catch (err) {
      console.log('    [fill] failed: ' + String(err.message).split('\n')[0]);
      return false;
    }
  };
  const waitForNewCard = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await cards.count()) > beforeCount) return true;
      await sleep(600);
    }
    return false;
  };
  fill();
  if (!(await waitForNewCard(20000))) {
    fill();
    if (!(await waitForNewCard(30000))) {
      throw new Error('no new shelf card after importing ' + path.basename(filePath));
    }
  }
  const added = (await listBooks(page)).filter((b) => !beforeIds.has(b.id));
  if (added.length !== 1) {
    throw new Error('expected exactly 1 new book after importing ' + path.basename(filePath) + ', got ' + added.length + (added.length ? ': ' + added.map((b) => b.title).join(', ') : ''));
  }
  await cards.filter({ hasText: added[0].title }).first().waitFor({ state: 'visible', timeout: 25000 });
  return added[0];
}

async function clickCardOpen(page, title) {
  await page.locator('article.library-book-card').filter({ hasText: title }).first().getByRole('button').first().click();
  await page.locator('dialog[open]').getByRole('button', { name: /开始阅读|继续阅读/ }).first().click();
}

async function openTxt(page, title) {
  await clickCardOpen(page, title);
  await page.locator('[data-reader-format="txt"]').waitFor({ state: 'visible', timeout: 25000 });
  await page.locator('[data-txt-article]').waitFor({ state: 'visible', timeout: 40000 });
}

async function articleText(page) {
  return page.locator('[data-txt-article]').innerText();
}

async function waitForArticle(page, predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    last = await articleText(page).catch(() => '');
    if (last && predicate(last)) return last;
    await sleep(500);
  }
  throw new Error('article text never satisfied the predicate; head=' + JSON.stringify(last.slice(0, 90)));
}

async function openTools(page) {
  const back = page.getByRole('button', { name: '返回书架' });
  if (await back.first().isVisible().catch(() => false)) return;
  await page.getByRole('button', { name: /显示阅读工具|阅读工具/ }).first().click();
  await back.first().waitFor({ state: 'visible', timeout: 8000 });
}

async function backToShelf(page) {
  await openTools(page);
  await page.getByRole('button', { name: '返回书架' }).first().click();
  const toShelf = page.getByRole('button', { name: '← 藏书' });
  await sleep(400);
  if (await toShelf.first().isVisible().catch(() => false)) await toShelf.first().click();
  await page.getByRole('button', { name: '导入' }).first().waitFor({ state: 'visible', timeout: 20000 });
}

/** Brings the UI back to a shelf section from any reader / panel / search state. */
async function recoverToShelf(page) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await page.getByRole('button', { name: '导入' }).first().isVisible().catch(() => false)) return true;
    const back = page.getByRole('button', { name: '返回书架' }).first();
    if (await back.isVisible().catch(() => false)) {
      await back.click({ timeout: 5000 }).catch(() => {});
    } else {
      const tools = page.getByRole('button', { name: /显示阅读工具|阅读工具/ }).first();
      if (await tools.isVisible().catch(() => false)) await tools.click({ timeout: 5000 }).catch(() => {});
    }
    await sleep(700);
    const toShelf = page.getByRole('button', { name: '← 藏书' }).first();
    if (await toShelf.isVisible().catch(() => false)) await toShelf.click({ timeout: 5000 }).catch(() => {});
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(500);
  }
  return page.getByRole('button', { name: '导入' }).first().isVisible().catch(() => false);
}

async function setEncodingOverride(page, value) {
  await openTools(page);
  await page.getByRole('button', { name: '设置' }).first().click();
  const select = page.getByLabel('文本编码');
  await select.waitFor({ state: 'visible', timeout: 8000 });
  await select.selectOption(value);
  await sleep(2500);
  await page.getByRole('button', { name: '完成' }).first().click();
  await sleep(800);
  await page.locator('[data-txt-article]').waitFor({ state: 'visible', timeout: 20000 });
}

async function openEpubFrame(page, title) {
  await clickCardOpen(page, title);
  const deadline = Date.now() + 40000;
  let frame = null;
  while (Date.now() < deadline) {
    frame = page.frames().find((f) => f !== page.mainFrame() && f.url() !== 'about:blank');
    if (frame) break;
    await sleep(400);
  }
  if (!frame) throw new Error('no EPUB reader frame appeared');
  await frame.locator('body').waitFor({ state: 'visible', timeout: 30000 });
  return frame;
}

async function openComic(page, title) {
  await clickCardOpen(page, title);
  await page.locator('[data-reader-back]').waitFor({ state: 'visible', timeout: 30000 });
  await page.locator('img').first().waitFor({ state: 'visible', timeout: 30000 });
}

async function comicImageWidths(page) {
  return page.evaluate(() => [...document.querySelectorAll('img')].map((img) => img.naturalWidth));
}

async function waitForIndexReady(page, seriesId, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await ipc(page, 'get_search_index_status', { seriesId });
    if (last.status === 'ready') return last;
    if (last.status === 'error') throw new Error('index error: ' + last.error_detail);
    await sleep(700);
  }
  throw new Error('index not ready in time; last=' + JSON.stringify(last));
}

async function ensureIndex(page, seriesId) {
  let lastError = '';
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await ipc(page, 'ensure_series_search_index', { seriesId });
      return waitForIndexReady(page, seriesId);
    } catch (err) {
      lastError = String(err.message ?? err);
      if (!lastError.includes('already running')) throw err;
      await sleep(1200);
    }
  }
  throw new Error('ensure_series_search_index kept failing: ' + lastError);
}

function parsePayload(result) {
  try { return JSON.parse(result.locator_payload); } catch { return {}; }
}

// ---------- scenarios ----------

const results = [];
let session = null;

async function scenario(name, fn) {
  console.log('[smoke-gbk] ' + name + ' ...');
  if (session) {
    const onShelf = await recoverToShelf(session.page).catch(() => false);
    if (!onShelf) console.log('  [warn] could not confirm a shelf section before this scenario');
  }
  try {
    const detail = await fn();
    results.push({ name, pass: true, detail });
    console.log('  [PASS] ' + name + (detail ? ' — ' + detail : ''));
  } catch (err) {
    const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
    results.push({ name, pass: false, detail: msg });
    console.log('  [FAIL] ' + name + ' — ' + msg);
    if (session) {
      try {
        fs.mkdirSync(EVIDENCE, { recursive: true });
        const shot = path.join(EVIDENCE, 'smoke-gbk-fail-' + Date.now() + '.png');
        await session.page.screenshot({ path: shot });
        console.log('  [evidence] ' + shot);
        const body = await session.page.evaluate(() => document.body.innerText.slice(0, 400));
        console.log('  [evidence] body: ' + JSON.stringify(body));
      } catch {}
      try { await recoverToShelf(session.page); } catch {}
    }
  }
}

async function main() {
  if (!fs.existsSync(EXE)) throw new Error('exe not found: ' + EXE);
  for (const file of [NOVEL, SHIFTJIS, BIG5, ASTRAL_GB, ASTRAL_UTF8, EPUB_SRC, CBZ_SRC]) {
    if (!fs.existsSync(file)) throw new Error('fixture missing: ' + file);
  }

  const exp = prepareFixtures();
  console.log('[smoke-gbk] expectations:', JSON.stringify({
    largeUtf16: exp.largeUtf16,
    largeScalars: exp.largeScalars,
    largeSegments: exp.largeSegs.length,
    midOffset: exp.midOffset,
    midScalarOffset: exp.midScalarOffset,
    tailOffset: exp.tailOffset,
    novelSegments: exp.novelSegs.length,
    latePhrase: exp.latePhrase,
    lateOffset: exp.lateOffset,
    small: exp.small,
  }));
  if (exp.largeUtf16 === exp.largeScalars) throw new Error('astral-large fixture has no astral characters');
  if (PREP_ONLY) { console.log('[smoke-gbk] prep only, exiting'); return; }

  if (isAppRunning()) throw new Error('epub-start.exe is already running; close it first');
  if (fs.existsSync(BACKUP)) throw new Error('stale backup exists at ' + BACKUP + '; restore manually first');

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'epub-smoke-gbk-'));
  const epubStaged = path.join(staging, 'epub-gbk-names.epub');
  const cbzStaged = path.join(staging, 'cbz-gbk-names.cbz');
  fs.copyFileSync(EPUB_SRC, epubStaged);
  fs.copyFileSync(CBZ_SRC, cbzStaged);

  let parked = false;
  const lib = {};
  try {
    if (fs.existsSync(APP_DATA)) {
      fs.renameSync(APP_DATA, BACKUP);
      parked = true;
      console.log('[smoke-gbk] real profile parked at ' + BACKUP);
    }
    session = await launchApp();

    await scenario('IMPORT-TXT-LEGACY 遗留编码导入并正确渲染', async () => {
      const notes = [];
      for (const item of LEGACY) {
        const book = await importViaDialog(session.page, item.file);
        lib[item.key] = book;
        await openTxt(session.page, book.title);
        let text = await waitForArticle(session.page, (t) => t.length > 20, 20000);
        let route = 'auto';
        if (!text.includes(item.phrase)) {
          await setEncodingOverride(session.page, item.override);
          text = await waitForArticle(session.page, (t) => t.includes(item.phrase), 25000);
          route = 'override=' + item.override;
        }
        if (text.includes('\uFFFD')) throw new Error(item.key + ': U+FFFD mojibake in reader');
        notes.push(book.title + ':' + route);
        await backToShelf(session.page);
      }
      return notes.join(' ');
    });

    await scenario('IMPORT-ASTRAL astral 样本导入', async () => {
      lib.astralGb = await importViaDialog(session.page, ASTRAL_GB);
      lib.astralUtf8 = await importViaDialog(session.page, ASTRAL_UTF8);
      lib.astralLarge = await importViaDialog(session.page, ASTRAL_LARGE);
      await openTxt(session.page, lib.astralLarge.title);
      // The reader only renders the current segment, and a fresh book opens on segment 0;
      // the mid-file marker is covered by the jump scenario instead.
      const text = await waitForArticle(session.page, (t) => t.includes(HEADER_LINE), 30000);
      if (text.includes('\uFFFD')) throw new Error('astral-large-utf8: U+FFFD mojibake in reader');
      if (!text.includes(ASTRAL)) throw new Error('astral characters did not render');
      await backToShelf(session.page);
      return 'first segment rendered ' + text.length + ' chars with astral characters';
    });

    await scenario('EPUB-GBK GBK 命名 EPUB 打开与正文', async () => {
      lib.epub = await importViaDialog(session.page, epubStaged);
      const frame = await openEpubFrame(session.page, lib.epub.title);
      const text = await frame.locator('body').innerText();
      if (!text.includes('第 1 章')) throw new Error('EPUB reader text missing 第 1 章: ' + text.slice(0, 120));
      if (!text.includes('settle anchor baseline')) throw new Error('EPUB chapter 1 body missing');
      await backToShelf(session.page);
      return 'title=' + lib.epub.title + ', iframe text ok (' + text.length + ' chars)';
    });

    await scenario('CBZ-GBK GBK 命名 CBZ 章节与图片', async () => {
      lib.cbz = await importViaDialog(session.page, cbzStaged);
      const bookId = lib.cbz.id;
      await openComic(session.page, lib.cbz.title);
      const outline = await ipc(session.page, 'get_comic_outline', { bookId });
      const titles = outline.chapters.map((c) => c.title);
      if (outline.pages.length !== 3) throw new Error('expected 3 pages, got ' + outline.pages.length);
      if (!titles.includes('第一话') || !titles.includes('第二话')) {
        throw new Error('chapter titles not decoded: ' + JSON.stringify(titles));
      }
      const deadline = Date.now() + 25000;
      let widths = [];
      while (Date.now() < deadline) {
        widths = await comicImageWidths(session.page);
        if (widths.length > 0 && widths[0] > 0) break;
        await sleep(500);
      }
      if (!(widths[0] > 0)) throw new Error('first comic page did not decode: ' + JSON.stringify(widths));
      await backToShelf(session.page);

      // Switch to the continuous vertical layout so every GBK-named page key is requested.
      await ipc(session.page, 'set_comic_reading_preferences', {
        bookId,
        readingDirection: 'ltr',
        pageLayout: 'continuous_vertical',
      });
      await openComic(session.page, lib.cbz.title);
      const pageNodes = session.page.locator('[data-comic-page]');
      await pageNodes.first().waitFor({ state: 'visible', timeout: 30000 });
      const nodeCount = await pageNodes.count();
      if (nodeCount !== 3) throw new Error('expected 3 [data-comic-page] nodes, got ' + nodeCount);
      await session.page.evaluate(() => {
        const container = document.querySelector('[data-comic-page]')?.parentElement;
        if (container) container.scrollTop = container.scrollHeight;
      });
      const deadline2 = Date.now() + 25000;
      let lastWidth = 0;
      while (Date.now() < deadline2) {
        lastWidth = await session.page.evaluate(() => {
          const nodes = [...document.querySelectorAll('[data-comic-page]')];
          return nodes.length ? nodes[nodes.length - 1].naturalWidth : 0;
        });
        if (lastWidth > 0) break;
        await sleep(500);
      }
      if (!(lastWidth > 0)) throw new Error('last comic page did not decode in vertical layout: ' + lastWidth);
      await backToShelf(session.page);
      return 'title=' + lib.cbz.title + ' chapters=' + JSON.stringify(titles) + ' pages=' + outline.pages.length + ' singleWidth=' + widths[0] + ' verticalNodes=' + nodeCount + ' lastWidth=' + lastWidth;
    });

    await scenario('SERIES 建立系列并加入 7 本', async () => {
      const toShelf = session.page.getByRole('button', { name: '← 藏书' }).first();
      if (await toShelf.isVisible().catch(() => false)) await toShelf.click();
      await session.page.locator('nav[aria-label="藏书分类"]').getByRole('button', { name: '系列', exact: true }).click();
      await session.page.locator('#new-series-name').waitFor({ state: 'visible', timeout: 15000 });
      await session.page.locator('#new-series-name').fill(SERIES_NAME);
      await session.page.getByRole('button', { name: '添加', exact: true }).click();
      const series = (await ipc(session.page, 'list_series')).find((s) => s.name === SERIES_NAME);
      if (!series) throw new Error('series not created');
      session.seriesId = series.id;

      const titles = [
        lib.novel.title, lib.shiftjis.title, lib.big5.title,
        lib.astralGb.title, lib.astralUtf8.title, lib.astralLarge.title, lib.epub.title,
      ];
      const select = session.page.locator('select[aria-label="选择书籍"]');
      const detail = session.page.locator('section[aria-labelledby="series-detail-title"]');
      for (const title of titles) {
        await select.selectOption({ label: title });
        await detail.locator('article').filter({ hasText: title }).first().waitFor({ state: 'visible', timeout: 20000 });
      }
      const members = await ipc(session.page, 'list_series_books', { seriesId: series.id });
      if (members.length !== titles.length) throw new Error('expected ' + titles.length + ' members, got ' + members.length);
      return 'seriesId=' + series.id + ' members=' + members.length + ' titles=' + JSON.stringify(titles);
    });

    await scenario('SEARCH-INDEX 系列正文索引就绪', async () => {
      if (!session.seriesId) throw new Error('seriesId missing from the SERIES scenario');
      const status = await ensureIndex(session.page, session.seriesId);
      if (status.error_detail) throw new Error('partial index: ' + status.error_detail);
      if (status.indexed_documents !== status.total_documents) {
        throw new Error('indexed ' + status.indexed_documents + ' of ' + status.total_documents);
      }
      if (!(status.total_documents > 0)) throw new Error('no documents indexed');
      return 'ready ' + status.indexed_documents + '/' + status.total_documents + ' documents, error_detail=null';
    });

    await scenario('SEARCH-LEGACY 三种遗留编码命中系列索引', async () => {
      const notes = [];
      for (const item of LEGACY) {
        const book = lib[item.key];
        const hits = await ipc(session.page, 'search_series', { seriesId: session.seriesId, query: item.phrase, limit: 50 });
        const mine = hits.filter((h) => h.book_id === book.id);
        if (mine.length === 0) throw new Error('no hit for ' + book.title + ' phrase ' + item.phrase);
        const payload = parsePayload(mine[0]);
        if (mine[0].locator_kind !== 'txt_segment') throw new Error('unexpected locator_kind ' + mine[0].locator_kind);
        if (payload.encoding !== item.encoding) throw new Error(book.title + ': payload encoding ' + payload.encoding + ' != ' + item.encoding);
        if (!mine[0].snippet) throw new Error(book.title + ': empty snippet');
        notes.push(book.title + ':' + payload.encoding);
      }
      const epubHits = await ipc(session.page, 'search_series', { seriesId: session.seriesId, query: 'settle anchor baseline', limit: 50 });
      const epubMine = epubHits.filter((h) => h.book_id === lib.epub.id);
      if (epubMine.length === 0) throw new Error('no EPUB hit for settle anchor baseline');
      if (epubMine[0].locator_kind !== 'epub_spine') throw new Error('EPUB locator_kind ' + epubMine[0].locator_kind);
      if (!(epubMine[0].href ?? '').includes('第一章')) throw new Error('EPUB href not decoded: ' + epubMine[0].href);
      notes.push('epub href=' + epubMine[0].href);
      return notes.join(' ');
    });

    await scenario('SEARCH-ASTRAL 偏移单位为 UTF-16 码元', async () => {
      const notes = [];
      for (const [key, smallKey] of [['astralGb', 'gb18030'], ['astralUtf8', 'utf8']]) {
        const book = lib[key];
        const hits = (await ipc(session.page, 'search_series', { seriesId: session.seriesId, query: BEFORE_MARKER, limit: 50 }))
          .filter((h) => h.book_id === book.id);
        if (hits.length === 0) throw new Error('no hit for ' + book.title);
        const payload = parsePayload(hits[0]);
        if (payload.char_start !== 0) throw new Error(book.title + ': char_start ' + payload.char_start + ' != 0');
        if (payload.char_end !== exp.small[smallKey].utf16) {
          throw new Error(book.title + ': char_end ' + payload.char_end + ' != utf16 ' + exp.small[smallKey].utf16 + ' (scalars ' + exp.small[smallKey].scalars + ')');
        }
        notes.push(book.title + ':char_end=' + payload.char_end);
      }

      const largeId = lib.astralLarge.id;
      const tailHits = (await ipc(session.page, 'search_series', { seriesId: session.seriesId, query: TAIL_MARKER, limit: 50 }))
        .filter((h) => h.book_id === largeId);
      if (tailHits.length === 0) throw new Error('no hit for tail marker');
      const tail = parsePayload(tailHits[0]);
      if (tail.char_end !== exp.largeUtf16) {
        throw new Error('tail char_end ' + tail.char_end + ' != utf16 ' + exp.largeUtf16 + ' (scalars ' + exp.largeScalars + ')');
      }
      if (!(tail.char_start > 0)) throw new Error('tail segment char_start ' + tail.char_start + ' should be > 0');
      notes.push('tail char_end=' + tail.char_end + ' (scalars would be ' + exp.largeScalars + ')');

      const midHits = (await ipc(session.page, 'search_series', { seriesId: session.seriesId, query: MID_MARKER, limit: 50 }))
        .filter((h) => h.book_id === largeId);
      if (midHits.length === 0) throw new Error('no hit for mid marker');
      const mid = parsePayload(midHits[0]);
      if (!(mid.char_start <= exp.midOffset && exp.midOffset < mid.char_end)) {
        throw new Error('mid offset ' + exp.midOffset + ' outside payload range [' + mid.char_start + ', ' + mid.char_end + ')');
      }
      if (mid.char_start <= exp.midScalarOffset && exp.midScalarOffset < mid.char_end) {
        throw new Error('mid payload range also contains the scalar offset: fixture cannot discriminate the unit');
      }
      session.midCharStart = mid.char_start;
      notes.push('mid range [' + mid.char_start + ',' + mid.char_end + ') contains utf16 ' + exp.midOffset + ' only');
      return notes.join(' ');
    });

    await scenario('SEARCH-UI 系列正文搜索并跳转到正确分段（astral）', async () => {
      const charStart = session.midCharStart;
      if (typeof charStart !== 'number') throw new Error('mid payload missing from the previous scenario');
      const expectedIndex = findSegmentForCharOffset(exp.largeSegs, charStart);
      const scalarStart = [...exp.largeText.slice(0, charStart)].length;
      const scalarIndex = findSegmentForCharOffset(exp.largeSegs, scalarStart);
      if (expectedIndex === scalarIndex) throw new Error('fixture cannot discriminate: both units map to reader segment ' + expectedIndex);
      const expectedMarkers = new Set([...exp.largeSegs[expectedIndex].text.matchAll(MARKER_RE)].map((m) => m[0]));
      if (expectedMarkers.size === 0) throw new Error('expected reader segment has no locator marker');

      await session.page.getByRole('button', { name: '搜索藏书' }).click();
      await session.page.locator('#archive-search-query').waitFor({ state: 'visible', timeout: 15000 });
      await session.page.getByRole('tab', { name: '系列正文' }).click();
      const seriesSelect = session.page.locator('label', { hasText: '搜索范围' }).locator('select');
      await seriesSelect.waitFor({ state: 'visible', timeout: 10000 });
      await seriesSelect.selectOption({ label: SERIES_NAME });
      await session.page.locator('#archive-search-query').fill(MID_MARKER);
      await session.page.getByRole('button', { name: '搜索', exact: true }).click();
      const hitButtons = session.page.getByRole('button', { name: '打开命中位置 →' });
      await hitButtons.first().waitFor({ state: 'visible', timeout: 120000 });
      const hitCount = await hitButtons.count();
      if (hitCount !== 1) throw new Error('expected exactly 1 hit, got ' + hitCount);
      await session.page.locator('span', { hasText: '已就绪' }).first().waitFor({ state: 'visible', timeout: 15000 });
      await hitButtons.first().click();

      await session.page.locator('[data-reader-format="txt"]').waitFor({ state: 'visible', timeout: 30000 });
      await session.page.locator('[data-txt-article]').waitFor({ state: 'visible', timeout: 30000 });
      const text = await waitForArticle(session.page, (t) => [...t.matchAll(MARKER_RE)].some((m) => expectedMarkers.has(m[0])), 30000);
      const found = [...text.matchAll(MARKER_RE)].map((m) => m[0]);
      const foreign = found.filter((m) => !expectedMarkers.has(m));
      if (foreign.length > 0) throw new Error('article shows markers from other segments: ' + JSON.stringify(foreign.slice(0, 3)));
      await backToShelf(session.page);
      return 'landed on reader segment ' + expectedIndex + ' (scalar unit would be ' + scalarIndex + '); markers=' + found.length;
    });

    await scenario('SEARCH-UI 遗留编码命中跳转（gb18030 后段）', async () => {
      const bookId = lib.novel.id;
      const hits = (await ipc(session.page, 'search_series', { seriesId: session.seriesId, query: exp.latePhrase, limit: 50 }))
        .filter((h) => h.book_id === bookId);
      if (hits.length !== 1) throw new Error('expected 1 hit for the late phrase, got ' + hits.length);
      const payload = parsePayload(hits[0]);
      if (!(payload.char_start > 0)) throw new Error('late phrase payload char_start ' + payload.char_start + ' should be > 0');
      if (payload.encoding !== 'gb18030') throw new Error('payload encoding ' + payload.encoding);
      const expectedIndex = findSegmentForCharOffset(exp.novelSegs, payload.char_start);
      const candidateLines = [expectedIndex - 1, expectedIndex, expectedIndex + 1]
        .filter((i) => i >= 0 && i < exp.novelSegs.length)
        .map((i) => firstNonEmptyLine(exp.novelSegs[i].text).slice(0, 16))
        .filter((line) => line.length >= 8);

      await session.page.getByRole('button', { name: '搜索藏书' }).click();
      await session.page.locator('#archive-search-query').waitFor({ state: 'visible', timeout: 15000 });
      await session.page.getByRole('tab', { name: '系列正文' }).click();
      const seriesSelect = session.page.locator('label', { hasText: '搜索范围' }).locator('select');
      await seriesSelect.waitFor({ state: 'visible', timeout: 10000 });
      await seriesSelect.selectOption({ label: SERIES_NAME });
      await session.page.locator('#archive-search-query').fill(exp.latePhrase);
      await session.page.getByRole('button', { name: '搜索', exact: true }).click();
      const hitButtons = session.page.getByRole('button', { name: '打开命中位置 →' });
      await hitButtons.first().waitFor({ state: 'visible', timeout: 120000 });
      if ((await hitButtons.count()) !== 1) throw new Error('expected exactly 1 hit for the late phrase');
      await hitButtons.first().click();

      await session.page.locator('[data-reader-format="txt"]').waitFor({ state: 'visible', timeout: 30000 });
      await session.page.locator('[data-txt-article]').waitFor({ state: 'visible', timeout: 30000 });
      const text = await waitForArticle(session.page, (t) => candidateLines.some((line) => t.includes(line)), 30000);
      if (text.includes(exp.novelFirstLine)) throw new Error('jump did not leave the first reader segment');
      await backToShelf(session.page);
      return 'payload char_start=' + payload.char_start + ' -> reader segment ' + expectedIndex;
    });
  } finally {
    if (session) await closeApp(session.browser);
    killApp();
    await sleep(600);
    try { fs.rmSync(APP_DATA, { recursive: true, force: true }); } catch {}
    if (parked && fs.existsSync(BACKUP)) {
      fs.renameSync(BACKUP, APP_DATA);
      console.log('[smoke-gbk] real profile restored');
    }
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

main()
  .catch((error) => {
    console.error('[smoke-gbk] fatal:', error.message);
    results.push({ name: 'FATAL', pass: false, detail: error.message });
  })
  .finally(() => {
    console.log('\n=== SMOKE-GBK SUMMARY ===');
    for (const r of results) console.log((r.pass ? 'PASS' : 'FAIL') + '  ' + r.name + (r.detail ? ' — ' + r.detail : ''));
    fs.mkdirSync(EVIDENCE, { recursive: true });
    const logPath = path.join(EVIDENCE, 'smoke-gbk-' + new Date().toISOString().replace(/[:.]/g, '-') + '.log');
    fs.writeFileSync(logPath, results.map((r) => (r.pass ? 'PASS' : 'FAIL') + '\t' + r.name + '\t' + (r.detail ?? '')).join('\n') + '\n');
    console.log('evidence:', logPath);
    process.exitCode = PREP_ONLY ? 0 : (results.length > 0 && results.every((r) => r.pass) ? 0 : 1);
  });
