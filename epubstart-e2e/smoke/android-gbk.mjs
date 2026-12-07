// Android 专项验收：验证 c94bcb9 的三处改动在真实 Android WebView + 真实 IPC 上成立。
//
// 驱动方式与 epubstart-e2e/smoke/android-smoke.mjs 相同：adb 真实触摸 + CDP 读真实 WebView。
// 与该基线冒烟的差异（显式记录，不冒充产品 UI 路径）：
//   - 系列建立/书籍归属/索引触发/搜索结果读取：通过页面上下文调用应用自身的 Tauri Command
//     （与 B2 closeout 面板调用的是同一批命令），不做 mock，也不注入应用状态；
//   - 打开命中位置仍然走真实 UI 点击（搜索藏书 -> 系列正文 -> 搜索 -> 打开命中位置）。
// 文本输入使用 CDP Input.insertText（等价于输入法提交），不使用 JS 改写受控输入框。
//
// 用法：node epubstart-e2e/smoke/android-gbk.mjs
// 前置：当前提交构建的 x86_64 profile APK、已启动的 AVD（默认 emulator-5554）；
//       adb 由 ANDROID_ADB 定位，未设置时从 ANDROID_HOME / ANDROID_SDK_ROOT 推导。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WS = globalThis.WebSocket;
if (typeof WS !== 'function') throw new Error('需要 Node 22+ 的全局 WebSocket');

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../..');
// 工具链路径不写死本机：优先显式环境变量，其次从 ANDROID_HOME / ANDROID_SDK_ROOT 推导。
function sdkTool(envName, ...segments) {
  const explicit = process.env[envName];
  if (explicit) return explicit;
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  if (!sdk) {
    throw new Error('缺少 ' + envName + '，且未设置 ANDROID_HOME / ANDROID_SDK_ROOT，无法定位 ' + segments.join('/'));
  }
  return path.join(sdk, ...segments);
}
const ADB = sdkTool('ANDROID_ADB', 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
const SERIAL = process.env.ANDROID_SERIAL ?? 'emulator-5554';
const APK = process.env.ANDROID_PROFILE_APK ?? path.join(ROOT, 'src-tauri', 'gen', 'android', 'app', 'build', 'outputs', 'apk', 'x86_64', 'profile', 'app-x86_64-profile.apk');
const PACKAGE = 'com.epubstart.reader.profile';
const ACTIVITY = PACKAGE + '/com.epubstart.reader.MainActivity';
const CDP_PORT = Number(process.env.ANDROID_CDP_PORT ?? 9231);
const CORPUS = path.join(ROOT, '测试文档存放处');
const SAMPLES = path.join(CORPUS, 'txt', 'p31-samples');
const FIX = path.join(CORPUS, 'smoke-gbk');
const EVIDENCE = path.join(ROOT, 'target', 'android-gbk');
const SHOTS = path.join(EVIDENCE, 'shots');

const SERIES_NAME = 'Android 验收系列';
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
  { key: 'novel', file: NOVEL, device: 'novel-gb18030.txt', phrase: '不能舍弃对魔法的向往之心。', encoding: 'gb18030', override: null },
  { key: 'shiftjis', file: SHIFTJIS, device: 'japanese-novel-shiftjis.txt', phrase: '静かな放課後', encoding: 'shift_jis', override: 'shift_jis' },
  { key: 'big5', file: BIG5, device: 'taiwan-novel-big5.txt', phrase: '黃昏的圖書館', encoding: 'big5', override: 'big5' },
];

const DEVICE_FILES = [
  { src: NOVEL, name: 'novel-gb18030.txt' },
  { src: SHIFTJIS, name: 'japanese-novel-shiftjis.txt' },
  { src: BIG5, name: 'taiwan-novel-big5.txt' },
  { src: ASTRAL_GB, name: 'astral-gb18030.txt' },
  { src: ASTRAL_UTF8, name: 'astral-utf8.txt' },
  { src: ASTRAL_LARGE, name: 'astral-large-utf8.txt' },
  { src: EPUB_SRC, name: 'gbk-names.epub' },
  { src: CBZ_SRC, name: 'gbk-names.cbz' },
];

const results = [];
function record(id, pass, note = '') {
  results.push({ id, pass, note });
  console.log('  [' + (pass ? 'PASS' : 'FAIL') + '] ' + id + (note ? ' — ' + note : ''));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- adb ----------
function adb(...a) {
  return execFileSync(ADB, ['-s', SERIAL, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
function shell(cmd) {
  return adb('shell', cmd);
}
function tap(x, y) {
  shell('input tap ' + Math.round(x) + ' ' + Math.round(y));
}
function swipe(x1, y1, x2, y2, ms = 220) {
  shell('input swipe ' + Math.round(x1) + ' ' + Math.round(y1) + ' ' + Math.round(x2) + ' ' + Math.round(y2) + ' ' + ms);
}
function deviceSize() {
  const m = /(\d+)x(\d+)/.exec(shell('wm size'));
  if (!m) throw new Error('cannot read device size');
  return { width: Number(m[1]), height: Number(m[2]) };
}
function shot(name) {
  const remote = '/sdcard/e2e-' + name + '.png';
  shell('screencap -p ' + remote);
  fs.mkdirSync(SHOTS, { recursive: true });
  adb('pull', remote, path.join(SHOTS, name + '.png'));
  shell('rm -f ' + remote);
}
function uiDump() {
  const remote = '/sdcard/e2e-ui.xml';
  shell('uiautomator dump ' + remote);
  fs.mkdirSync(EVIDENCE, { recursive: true });
  const local = path.join(EVIDENCE, 'ui-dump.xml');
  adb('pull', remote, local);
  shell('rm -f ' + remote);
  return fs.readFileSync(local, 'utf8');
}
function findNode(xml, text) {
  const re = /<node[^>]*>/g;
  let m;
  while ((m = re.exec(xml))) {
    const tag = m[0];
    const t = (/text="([^"]*)"/.exec(tag) || [])[1] || '';
    const d = (/content-desc="([^"]*)"/.exec(tag) || [])[1] || '';
    if (t === text || d === text || t.includes(text) || d.includes(text)) {
      const b = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(tag);
      if (b) return { x1: Number(b[1]), y1: Number(b[2]), x2: Number(b[3]), y2: Number(b[4]), text: t, desc: d };
    }
  }
  return null;
}
function findExactNode(xml, names) {
  const re = /<node[^>]*>/g;
  let m;
  while ((m = re.exec(xml))) {
    const tag = m[0];
    const t = (/text="([^"]*)"/.exec(tag) || [])[1] || '';
    const d = (/content-desc="([^"]*)"/.exec(tag) || [])[1] || '';
    if (names.some((name) => t === name || d === name)) {
      const b = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(tag);
      if (b) return { x1: Number(b[1]), y1: Number(b[2]), x2: Number(b[3]), y2: Number(b[4]), text: t, desc: d };
    }
  }
  return null;
}
function centerOf(node) {
  return { x: (node.x1 + node.x2) / 2, y: (node.y1 + node.y2) / 2 };
}
const ROOTS_BUTTON = ['Show roots', '显示根目录', '打开根目录'];
const DOWNLOADS_ROOT = ['Downloads', '下载'];
function pickerDrawerOpen(xml) {
  return /resource-id="[^"]*roots[^"]*"/.test(xml) || Boolean(findExactNode(xml, DOWNLOADS_ROOT));
}
function currentFocus() {
  try {
    return shell('dumpsys window | grep mCurrentFocus').trim();
  } catch {
    return '';
  }
}

// ---------- 原生 CDP 客户端 ----------
class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }
  async open() {
    await new Promise((resolve, reject) => {
      const ws = new WS(this.url);
      this.ws = ws;
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('cdp websocket error: ' + this.url)), { once: true });
      ws.addEventListener('message', (ev) => this.onMessage(ev));
    });
  }
  onMessage(ev) {
    let msg;
    try {
      msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
    } catch {
      return;
    }
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message + (msg.error.data ? ' — ' + msg.error.data : '')));
      else resolve(msg.result);
    }
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { if (this.ws) this.ws.close(); } catch { /* already closed */ }
  }
}
async function evalIn(cdp, expression, timeoutMs = 15000) {
  let timer;
  const res = await Promise.race([
    cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('cdp eval timeout after ' + timeoutMs + 'ms')), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  if (res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error('page eval failed: ' + ((d.exception && d.exception.description) || d.text));
  }
  return res.result.value;
}
async function listTargets() {
  const res = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/list');
  if (!res.ok) throw new Error('devtools http ' + res.status);
  return res.json();
}

// ---------- app 生命周期 ----------
function appPid() {
  try {
    return shell('pidof ' + PACKAGE).trim();
  } catch {
    return '';
  }
}
function launchApp() {
  shell('am start -n ' + ACTIVITY);
}
async function waitAppProcess(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pid = appPid();
    if (pid) return pid;
    await sleep(500);
  }
  throw new Error('app process did not start');
}
async function connect(timeoutMs = 45000) {
  const pid = await waitAppProcess(timeoutMs);
  adb('forward', 'tcp:' + CDP_PORT, 'localabstract:webview_devtools_remote_' + pid);
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const list = await listTargets();
      const target = list.find((t) => t.type === 'page');
      if (!target) throw new Error('no page target');
      const cdp = new Cdp(target.webSocketDebuggerUrl);
      await cdp.open();
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      return { cdp, mainTargetId: target.id, pid };
    } catch (error) {
      lastError = error;
      await sleep(1000);
    }
  }
  throw new Error('CDP did not become available: ' + (lastError ? lastError.message : 'unknown'));
}
function pageEval(session, expr, timeoutMs) {
  return evalIn(session.cdp, expr, timeoutMs);
}
async function waitAppReady(session, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await pageEval(session, 'document.readyState === "complete" && !!document.body && document.body.innerText.length > 0').catch(() => false);
    if (ok) return;
    await sleep(400);
  }
  throw new Error('app page did not become ready');
}
async function ipc(session, cmd, args = {}, timeoutMs = 30000) {
  const expr = 'window.__TAURI_INTERNALS__.invoke(' + JSON.stringify(cmd) + ', ' + JSON.stringify(args) + ')';
  return evalIn(session.cdp, expr, timeoutMs);
}

// ---------- 元素几何与真实触摸 ----------
const EL = {
  button: (name) => '[...document.querySelectorAll("button")].find((e) => ((e.getAttribute("aria-label") || "") + "|" + (e.innerText || "")).includes(' + JSON.stringify(name) + '))',
  buttonExact: (name) => '[...document.querySelectorAll("button")].find((e) => (e.innerText || "").trim() === ' + JSON.stringify(name) + ')',
  cardButton: (title) => '(() => { const card = [...document.querySelectorAll("article.library-book-card")].find((e) => (e.innerText || "").includes(' + JSON.stringify(title) + ')); return card ? card.querySelector("button") : null; })()',
  dialogAction: () => '[...document.querySelectorAll("dialog[open] button")].find((e) => /开始阅读|继续阅读/.test(e.innerText || ""))',
  addSingleBook: () => '[...document.querySelectorAll("button, [role=menuitem]")].find((e) => (e.innerText || "").includes("添加单本书籍"))',
  panel: () => 'document.querySelector("[role=dialog][aria-modal=true]")',
  panelClose: () => '(() => { const p = document.querySelector("[role=dialog][aria-modal=true]"); return p ? [...p.querySelectorAll("button")].find((e) => /^(完成|关闭)$/.test((e.innerText || "").trim())) : null; })()',
  tab: (name) => '[...document.querySelectorAll("[role=tab]")].find((e) => (e.innerText || "").includes(' + JSON.stringify(name) + '))',
  bySelector: (sel) => 'document.querySelector(' + JSON.stringify(sel) + ')',
};
function elRectExpr(elJs) {
  return '(() => { const el = ' + elJs + '; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()';
}
function elScrollRectExpr(elJs) {
  return '(() => { const el = ' + elJs + '; if (!el) return null; el.scrollIntoView({ block: "center", inline: "nearest" }); const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()';
}
async function metrics(session) {
  const m = await pageEval(session, '({ dpr: window.devicePixelRatio, innerWidth: window.innerWidth, innerHeight: window.innerHeight })');
  const d = deviceSize();
  return { ...m, device: d, scaleX: d.width / m.innerWidth, scaleY: d.height / m.innerHeight };
}
async function waitEl(session, elJs, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = 'not evaluated';
  while (Date.now() < deadline) {
    try {
      const r = await pageEval(session, elRectExpr(elJs));
      if (r && r.width > 0 && r.height > 0) return r;
      last = r ? 'zero-size rect ' + JSON.stringify(r) : 'element not found in DOM';
    } catch (error) {
      last = 'eval error: ' + error.message;
    }
    await sleep(300);
  }
  throw new Error('element not visible: ' + label + ' (' + last + ')');
}
async function waitGone(session, elJs, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last = 'not evaluated';
  while (Date.now() < deadline) {
    try {
      const r = await pageEval(session, elRectExpr(elJs));
      if (!r || r.width === 0 || r.height === 0) return;
      last = 'still visible ' + JSON.stringify(r);
    } catch (error) {
      last = 'eval error: ' + error.message;
    }
    await sleep(300);
  }
  throw new Error('element did not disappear: ' + label + ' (' + last + ')');
}
async function tapEl(session, m, elJs, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = 'not evaluated';
  while (Date.now() < deadline) {
    try {
      const r = await pageEval(session, elScrollRectExpr(elJs));
      if (!r) last = 'element not found in DOM';
      else if (!(r.width > 0 && r.height > 0)) last = 'zero-size rect ' + JSON.stringify(r);
      else {
        const cx = r.x + r.width / 2;
        const cy = r.y + r.height / 2;
        if (cx >= 0 && cx <= m.innerWidth && cy >= 0 && cy <= m.innerHeight) {
          tap(cx * m.scaleX, cy * m.scaleY);
          return { x: cx * m.scaleX, y: cy * m.scaleY, r };
        }
        last = 'rect outside viewport ' + JSON.stringify(r);
      }
    } catch (error) {
      last = 'eval error: ' + error.message;
    }
    await sleep(300);
  }
  throw new Error('element not tappable: ' + label + ' (' + last + ')');
}
async function countOf(session, sel) {
  return pageEval(session, 'document.querySelectorAll(' + JSON.stringify(sel) + ').length');
}
async function textOf(session, sel) {
  return pageEval(session, '(() => { const el = document.querySelector(' + JSON.stringify(sel) + '); return el ? el.innerText : ""; })()');
}
async function closePanelIfOpen(session, m) {
  const r = await pageEval(session, elRectExpr(EL.panel())).catch(() => null);
  if (!r || r.width === 0) return;
  await tapEl(session, m, EL.panelClose(), '完成/关闭(收起面板)');
  await waitGone(session, EL.panel(), '阅读器面板');
}
async function openTools(session, m) {
  const back = await pageEval(session, elRectExpr(EL.button('返回书架'))).catch(() => null);
  if (back && back.width > 0 && back.height > 0) return;
  await tapEl(session, m, EL.button('阅读工具'), '阅读工具');
  await waitEl(session, EL.button('返回书架'), '返回书架', 8000);
}
async function backToShelf(session, m) {
  await closePanelIfOpen(session, m);
  await openTools(session, m);
  await tapEl(session, m, EL.button('返回书架'), '返回书架');
  await waitEl(session, EL.button('导入'), '导入', 20000);
}
async function openBook(session, m, title) {
  await tapEl(session, m, EL.cardButton(title), 'card button ' + title, 20000);
  await waitEl(session, EL.dialogAction(), '开始阅读/继续阅读', 15000);
  await tapEl(session, m, EL.dialogAction(), '开始阅读/继续阅读');
}
async function readerText(session) {
  const list = await listTargets();
  const others = list.filter((t) => t.id !== session.mainTargetId);
  for (const t of others) {
    let c = null;
    try {
      c = new Cdp(t.webSocketDebuggerUrl);
      await c.open();
      const text = await evalIn(c, 'document.body ? document.body.innerText : ""');
      if (text && text.trim().length > 0) return { text, via: 'target:' + t.type, url: t.url };
    } catch {
      /* 试下一个 target */
    } finally {
      if (c) c.close();
    }
  }
  try {
    const { frameTree } = await session.cdp.send('Page.getFrameTree');
    const frames = [];
    (function walk(node) { frames.push(node.frame); (node.childFrames || []).forEach(walk); })(frameTree);
    for (const f of frames) {
      if (f.id === frameTree.frame.id) continue;
      try {
        const { executionContextId } = await session.cdp.send('Page.createIsolatedWorld', { frameId: f.id, worldName: 'e2e-' + f.id, grantUniveralAccess: true });
        const res = await session.cdp.send('Runtime.evaluate', { expression: 'document.body ? document.body.innerText : ""', contextId: executionContextId, returnByValue: true });
        const text = (res.result && res.result.value) || '';
        if (text && text.trim().length > 0) return { text, via: 'isolated-world', url: f.url };
      } catch {
        /* 下一个 frame */
      }
    }
  } catch {
    /* 没有 frame tree */
  }
  return { text: '', via: 'none', url: '' };
}

// ---------- SAF 选择器 ----------
async function waitForPicker(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const focus = currentFocus();
    if (focus && !focus.includes(PACKAGE)) return focus;
    await sleep(500);
  }
  throw new Error('system picker did not open');
}
async function findInPicker(name, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  const tried = { roots: false, downloads: false };
  const screen = deviceSize();
  let lastXml = '';
  let lastLen = -1;
  let stall = 0;
  let scrolls = 0;
  while (Date.now() < deadline) {
    const xml = uiDump();
    lastXml = xml;
    const hit = findExactNode(xml, [name]) || findNode(xml, name);
    if (hit) {
      // 命中项贴边时先微调滚动，保证点击落在列表项中心而不是顶栏或手势条。
      if ((hit.y1 < 150 || hit.y2 > screen.height - 80) && scrolls < 20) {
        swipe(screen.width * 0.5, screen.height * 0.6, screen.width * 0.5, screen.height * 0.42, 260);
        scrolls += 1;
        await sleep(1200);
        continue;
      }
      return hit;
    }
    if (!tried.downloads) {
      if (pickerDrawerOpen(xml)) {
        const dl = findExactNode(xml, DOWNLOADS_ROOT);
        if (dl) {
          const c = centerOf(dl);
          tap(c.x, c.y);
          tried.downloads = true;
          await sleep(2500);
          continue;
        }
      } else if (!tried.roots) {
        const roots = findExactNode(xml, ROOTS_BUTTON);
        if (roots) {
          const c = centerOf(roots);
          tap(c.x, c.y);
          tried.roots = true;
          await sleep(1500);
          continue;
        }
      }
    }
    // 文件按名称排序，目标可能在首屏之外：连续两次 dump 相同就向下滚一页。
    if (xml.length === lastLen) stall += 1;
    else {
      stall = 0;
      lastLen = xml.length;
    }
    if (stall >= 2) {
      if (scrolls >= 20) break;
      swipe(screen.width * 0.5, screen.height * 0.78, screen.width * 0.5, screen.height * 0.32, 320);
      scrolls += 1;
      stall = 0;
      lastLen = -1;
      await sleep(1500);
    }
    await sleep(1000);
  }
  fs.writeFileSync(path.join(EVIDENCE, 'ui-dump-picker-fail.xml'), lastXml);
  throw new Error('file not found in picker: ' + name);
}

// ---------- 期望值（复刻桌面烟测口径） ----------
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
function prepareExpectations() {
  const largeBuf = fs.readFileSync(ASTRAL_LARGE);
  const largeText = new TextDecoder('utf-8').decode(largeBuf);
  const large = readerSegments(largeBuf, 'utf-8');
  if (large.fallbacks !== 0) throw new Error('astral-large fixture needs a newline inside every 24 KiB window');
  if (large.segments.map((s) => s.text).join('') !== largeText) throw new Error('segment concatenation does not match the decoded fixture');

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

// ---------- 索引与搜索 ----------
async function waitForIndexReady(session, seriesId, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await ipc(session, 'get_search_index_status', { seriesId });
    if (last.status === 'ready') return last;
    if (last.status === 'error') throw new Error('index error: ' + last.error_detail);
    await sleep(800);
  }
  throw new Error('index not ready in time; last=' + JSON.stringify(last));
}
async function ensureIndex(session, seriesId) {
  let lastError = '';
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await ipc(session, 'ensure_series_search_index', { seriesId });
      return waitForIndexReady(session, seriesId);
    } catch (err) {
      lastError = String(err.message ?? err);
      if (!lastError.includes('already running')) throw err;
      await sleep(1500);
    }
  }
  throw new Error('ensure_series_search_index kept failing: ' + lastError);
}
function parsePayload(result) {
  try { return JSON.parse(result.locator_payload); } catch { return {}; }
}
async function searchSeries(session, seriesId, query, limit = 50) {
  return ipc(session, 'search_series', { seriesId, query, limit });
}

// ---------- 导入 ----------
async function importViaSaf(session, m, deviceName) {
  const before = new Set((await ipc(session, 'list_books')).map((b) => b.id));
  await tapEl(session, m, EL.button('导入'), '导入');
  await sleep(600);
  await tapEl(session, m, EL.addSingleBook(), '添加单本书籍');
  await waitForPicker();
  const node = await findInPicker(deviceName);
  shot('import-' + deviceName.replace(/[^a-z0-9]+/gi, '-'));
  tap((node.x1 + node.x2) / 2, (node.y1 + node.y2) / 2);
  const deadline = Date.now() + 120000;
  let added = [];
  while (Date.now() < deadline) {
    added = (await ipc(session, 'list_books')).filter((b) => !before.has(b.id));
    if (added.length > 0) break;
    await sleep(1000);
  }
  if (added.length !== 1) {
    throw new Error('expected exactly 1 new book after importing ' + deviceName + ', got ' + added.length);
  }
  await waitEl(session, EL.cardButton(added[0].title), 'card ' + added[0].title, 25000);
  return added[0];
}
async function waitArticle(session, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    last = await textOf(session, '[data-txt-article]').catch(() => '');
    if (last && predicate(last)) return last;
    await sleep(600);
  }
  throw new Error('article text never satisfied the predicate; head=' + JSON.stringify(last.slice(0, 90)));
}
async function openTxt(session, m, title) {
  await openBook(session, m, title);
  await waitEl(session, EL.bySelector('[data-reader-format="txt"]'), 'txt reader', 30000);
  await waitEl(session, EL.bySelector('[data-txt-article]'), 'txt article', 40000);
}
async function openComic(session, m, title) {
  await openBook(session, m, title);
  await waitEl(session, EL.bySelector('[data-reader-back]'), 'comic reader', 30000);
}
async function comicImageWidths(session) {
  return pageEval(session, '[...document.querySelectorAll("img")].map((img) => img.naturalWidth)');
}

// ---------- 搜索 UI ----------
async function openSeriesSearch(session, m, query) {
  await tapEl(session, m, EL.button('搜索藏书'), '搜索藏书', 20000);
  await waitEl(session, EL.bySelector('#archive-search-query'), '搜索输入框', 15000);
  await tapEl(session, m, EL.tab('系列正文'), '系列正文 页签');
  const selectResult = await pageEval(session, '(() => { const label = [...document.querySelectorAll("label")].find((l) => (l.innerText || "").includes("搜索范围")); const sel = label ? label.querySelector("select") : null; if (!sel) return "no-select"; const opt = [...sel.options].find((o) => (o.textContent || "").trim() === ' + JSON.stringify(SERIES_NAME) + '); if (!opt) return "no-option"; sel.value = opt.value; sel.dispatchEvent(new Event("change", { bubbles: true })); return "ok"; })()');
  if (selectResult !== 'ok') throw new Error('series select failed: ' + selectResult);
  await sleep(1200);
  await tapEl(session, m, EL.bySelector('#archive-search-query'), '搜索输入框');
  // 受控输入框可能保留上一轮查询词：先全选再插入，避免新旧文本拼成不存在的短语。
  const before = await pageEval(session, '(() => { const el = document.querySelector("#archive-search-query"); return el ? el.value : ""; })()');
  if (before) {
    await pageEval(session, '(() => { const el = document.querySelector("#archive-search-query"); if (el) el.select(); return true; })()');
    await sleep(150);
  }
  await session.cdp.send('Input.insertText', { text: query });
  await sleep(400);
  const typed = await pageEval(session, '(() => { const el = document.querySelector("#archive-search-query"); return el ? el.value : ""; })()');
  if (typed !== query) throw new Error('query input mismatch: expected ' + query + ', got ' + typed);
  // 收起软键盘：否则「搜索」按钮被键盘遮住，真实触摸会落到键盘按键上（上一轮就因此多打了一个字符）。
  await pageEval(session, '(() => { const el = document.activeElement; if (el && typeof el.blur === "function") el.blur(); return true; })()');
  await sleep(900);
  await tapEl(session, m, EL.buttonExact('搜索'), '搜索');
}

// ---------- main ----------
async function main() {
  if (!fs.existsSync(APK)) throw new Error('profile APK not found: ' + APK + '（先构建 x86_64 profile APK，或用 ANDROID_PROFILE_APK 指向已有 APK）');
  for (const item of DEVICE_FILES) {
    if (!fs.existsSync(item.src)) throw new Error('fixture missing: ' + item.src);
  }
  fs.mkdirSync(SHOTS, { recursive: true });

  const devices = execFileSync(ADB, ['devices'], { encoding: 'utf8' });
  if (!new RegExp('^' + SERIAL + '\\s+device', 'm').test(devices)) throw new Error('device not online: ' + SERIAL);
  const booted = shell('getprop sys.boot_completed').trim();
  if (booted !== '1') throw new Error('device not booted: ' + booted);
  const qemu = shell('getprop ro.kernel.qemu').trim();
  if (qemu !== '1') throw new Error('refusing to run on a non-emulator target: ' + SERIAL);

  // 上一轮可能停在系统选择器里：先按返回键把它关掉，避免和本轮新开的 picker 叠在一起。
  shell('input keyevent 4');
  await sleep(800);
  console.log('[android-gbk] installing profile APK on ' + SERIAL);
  shell('am force-stop ' + PACKAGE);
  adb('install', '-r', APK);
  console.log('[android-gbk] clearing app data');
  shell('pm clear ' + PACKAGE);
  for (const item of DEVICE_FILES) {
    adb('push', item.src, '/sdcard/Download/' + item.name);
  }

  const exp = prepareExpectations();
  console.log('[android-gbk] expectations: ' + JSON.stringify({
    largeUtf16: exp.largeUtf16,
    largeScalars: exp.largeScalars,
    largeSegments: exp.largeSegs.length,
    midOffset: exp.midOffset,
    midScalarOffset: exp.midScalarOffset,
    tailOffset: exp.tailOffset,
    novelSegments: exp.novelSegs.length,
    latePhrase: exp.latePhrase,
    small: exp.small,
  }));
  if (exp.largeUtf16 === exp.largeScalars) throw new Error('astral-large fixture has no astral characters');

  launchApp();
  const session = await connect();
  await waitAppReady(session);
  const m = await metrics(session);
  console.log('[android-gbk] page metrics ' + JSON.stringify(m));

  const hasInvoke = await pageEval(session, 'typeof window.__TAURI_INTERNALS__ === "object" && typeof window.__TAURI_INTERNALS__.invoke === "function"');
  if (!hasInvoke) throw new Error('window.__TAURI_INTERNALS__.invoke unavailable in the Android WebView');

  const run = async (id, fn) => {
    console.log('[android-gbk] ' + id + ' ...');
    try {
      record(id, true, (await fn()) || '');
    } catch (error) {
      record(id, false, error.message);
      try { shot('fail-' + results.length); } catch { /* evidence best effort */ }
      try { await backToShelf(session, m); } catch { /* 恢复失败留给人工判断 */ }
    }
  };

  const lib = {};
  let seriesId = null;
  let midCharStart = null;

  try {
    await run('IMPORT-TXT-LEGACY 遗留编码导入并正确渲染', async () => {
      const notes = [];
      for (const item of LEGACY) {
        const book = await importViaSaf(session, m, item.device);
        lib[item.key] = book;
        await openTxt(session, m, book.title);
        let text = await waitArticle(session, (t) => t.length > 20, 25000);
        let route = 'auto';
        if (!text.includes(item.phrase)) {
          if (!item.override) throw new Error(item.key + ': phrase missing without override route');
          await backToShelf(session, m);
          await ipc(session, 'set_txt_book_encoding', { bookId: book.id, encodingOverride: item.override });
          await openTxt(session, m, book.title);
          text = await waitArticle(session, (t) => t.includes(item.phrase), 30000);
          route = 'override=' + item.override;
        }
        if (text.includes('\uFFFD')) throw new Error(item.key + ': U+FFFD mojibake in reader');
        notes.push(book.title + ':' + route);
        await backToShelf(session, m);
      }
      return notes.join(' ');
    });

    await run('IMPORT-ASTRAL astral 样本导入', async () => {
      lib.astralGb = await importViaSaf(session, m, 'astral-gb18030.txt');
      lib.astralUtf8 = await importViaSaf(session, m, 'astral-utf8.txt');
      lib.astralLarge = await importViaSaf(session, m, 'astral-large-utf8.txt');
      await openTxt(session, m, lib.astralLarge.title);
      const text = await waitArticle(session, (t) => t.includes(HEADER_LINE), 40000);
      if (text.includes('\uFFFD')) throw new Error('astral-large-utf8: U+FFFD mojibake in reader');
      if (!text.includes(ASTRAL)) throw new Error('astral characters did not render');
      await backToShelf(session, m);
      return 'first segment rendered ' + text.length + ' chars with astral characters';
    });

    await run('EPUB-GBK GBK 命名 EPUB 打开与正文', async () => {
      lib.epub = await importViaSaf(session, m, 'gbk-names.epub');
      await openBook(session, m, lib.epub.title);
      await sleep(5000);
      const r = await readerText(session);
      if (!r.text.includes('第 1 章')) throw new Error('EPUB reader text missing 第 1 章: ' + r.text.slice(0, 120));
      if (!r.text.includes('settle anchor baseline')) throw new Error('EPUB chapter 1 body missing');
      shot('epub-gbk');
      await backToShelf(session, m);
      return 'title=' + lib.epub.title + ', reader text ok via ' + r.via + ' (' + r.text.length + ' chars)';
    });

    await run('CBZ-GBK GBK 命名 CBZ 章节与图片', async () => {
      lib.cbz = await importViaSaf(session, m, 'gbk-names.cbz');
      const bookId = lib.cbz.id;
      await openComic(session, m, lib.cbz.title);
      const outline = await ipc(session, 'get_comic_outline', { bookId });
      const titles = outline.chapters.map((c) => c.title);
      if (outline.pages.length !== 3) throw new Error('expected 3 pages, got ' + outline.pages.length);
      if (!titles.includes('第一话') || !titles.includes('第二话')) {
        throw new Error('chapter titles not decoded: ' + JSON.stringify(titles));
      }
      const deadline = Date.now() + 30000;
      let widths = [];
      while (Date.now() < deadline) {
        widths = await comicImageWidths(session);
        if (widths.length > 0 && widths[0] > 0) break;
        await sleep(600);
      }
      if (!(widths[0] > 0)) throw new Error('first comic page did not decode: ' + JSON.stringify(widths));
      shot('cbz-single');
      await backToShelf(session, m);

      await ipc(session, 'set_comic_reading_preferences', { bookId, readingDirection: 'ltr', pageLayout: 'continuous_vertical' });
      await openComic(session, m, lib.cbz.title);
      const deadline2 = Date.now() + 30000;
      let nodeCount = 0;
      while (Date.now() < deadline2) {
        nodeCount = await countOf(session, '[data-comic-page]');
        if (nodeCount === 3) break;
        await sleep(600);
      }
      if (nodeCount !== 3) throw new Error('expected 3 [data-comic-page] nodes, got ' + nodeCount);
      for (let i = 0; i < 6; i += 1) {
        swipe(m.innerWidth * 0.5 * m.scaleX, m.innerHeight * 0.8 * m.scaleY, m.innerWidth * 0.5 * m.scaleX, m.innerHeight * 0.2 * m.scaleY, 260);
        await sleep(500);
      }
      const deadline3 = Date.now() + 30000;
      let lastWidth = 0;
      while (Date.now() < deadline3) {
        lastWidth = await pageEval(session, '(() => { const nodes = [...document.querySelectorAll("[data-comic-page]")]; return nodes.length ? nodes[nodes.length - 1].naturalWidth : 0; })()');
        if (lastWidth > 0) break;
        await sleep(600);
      }
      if (!(lastWidth > 0)) throw new Error('last comic page did not decode in vertical layout: ' + lastWidth);
      shot('cbz-vertical');
      await backToShelf(session, m);
      return 'title=' + lib.cbz.title + ' chapters=' + JSON.stringify(titles) + ' pages=' + outline.pages.length + ' singleWidth=' + widths[0] + ' verticalNodes=' + nodeCount + ' lastWidth=' + lastWidth;
    });

    await run('SERIES 建立系列并加入 7 本', async () => {
      const existing = (await ipc(session, 'list_series')).find((s) => s.name === SERIES_NAME);
      const series = existing ?? await ipc(session, 'create_series', { series: { name: SERIES_NAME } });
      seriesId = series.id;
      const books = [lib.novel, lib.shiftjis, lib.big5, lib.astralGb, lib.astralUtf8, lib.astralLarge, lib.epub];
      for (const [index, book] of books.entries()) {
        await ipc(session, 'set_book_series', {
          assignment: { book_id: book.id, series_id: series.id, volume_label: String(index + 1), sort_order: index },
        });
      }
      const members = await ipc(session, 'list_series_books', { seriesId: series.id });
      if (members.length !== books.length) throw new Error('expected ' + books.length + ' members, got ' + members.length);
      return 'seriesId=' + series.id + ' members=' + members.length;
    });

    await run('SEARCH-INDEX 系列正文索引就绪', async () => {
      if (!seriesId) throw new Error('seriesId missing');
      const status = await ensureIndex(session, seriesId);
      if (status.error_detail) throw new Error('partial index: ' + status.error_detail);
      if (status.indexed_documents !== status.total_documents) {
        throw new Error('indexed ' + status.indexed_documents + ' of ' + status.total_documents);
      }
      if (!(status.total_documents > 0)) throw new Error('no documents indexed');
      return 'ready ' + status.indexed_documents + '/' + status.total_documents + ' documents, error_detail=null';
    });

    await run('SEARCH-LEGACY 三种遗留编码命中系列索引', async () => {
      const notes = [];
      for (const item of LEGACY) {
        const book = lib[item.key];
        const hits = (await searchSeries(session, seriesId, item.phrase)).filter((h) => h.book_id === book.id);
        if (hits.length === 0) throw new Error('no hit for ' + book.title + ' phrase ' + item.phrase);
        const payload = parsePayload(hits[0]);
        if (hits[0].locator_kind !== 'txt_segment') throw new Error('unexpected locator_kind ' + hits[0].locator_kind);
        if (payload.encoding !== item.encoding) throw new Error(book.title + ': payload encoding ' + payload.encoding + ' != ' + item.encoding);
        if (!hits[0].snippet) throw new Error(book.title + ': empty snippet');
        notes.push(book.title + ':' + payload.encoding);
      }
      const epubHits = (await searchSeries(session, seriesId, 'settle anchor baseline')).filter((h) => h.book_id === lib.epub.id);
      if (epubHits.length === 0) throw new Error('no EPUB hit for settle anchor baseline');
      if (epubHits[0].locator_kind !== 'epub_spine') throw new Error('EPUB locator_kind ' + epubHits[0].locator_kind);
      if (!(epubHits[0].href ?? '').includes('第一章')) throw new Error('EPUB href not decoded: ' + epubHits[0].href);
      notes.push('epub href=' + epubHits[0].href);
      return notes.join(' ');
    });

    await run('SEARCH-ASTRAL 偏移单位为 UTF-16 码元', async () => {
      const notes = [];
      for (const [key, smallKey] of [['astralGb', 'gb18030'], ['astralUtf8', 'utf8']]) {
        const book = lib[key];
        const hits = (await searchSeries(session, seriesId, BEFORE_MARKER)).filter((h) => h.book_id === book.id);
        if (hits.length === 0) throw new Error('no hit for ' + book.title);
        const payload = parsePayload(hits[0]);
        if (payload.char_start !== 0) throw new Error(book.title + ': char_start ' + payload.char_start + ' != 0');
        if (payload.char_end !== exp.small[smallKey].utf16) {
          throw new Error(book.title + ': char_end ' + payload.char_end + ' != utf16 ' + exp.small[smallKey].utf16 + ' (scalars ' + exp.small[smallKey].scalars + ')');
        }
        notes.push(book.title + ':char_end=' + payload.char_end);
      }

      const largeId = lib.astralLarge.id;
      const tailHits = (await searchSeries(session, seriesId, TAIL_MARKER)).filter((h) => h.book_id === largeId);
      if (tailHits.length === 0) throw new Error('no hit for tail marker');
      const tail = parsePayload(tailHits[0]);
      if (tail.char_end !== exp.largeUtf16) {
        throw new Error('tail char_end ' + tail.char_end + ' != utf16 ' + exp.largeUtf16 + ' (scalars ' + exp.largeScalars + ')');
      }
      if (!(tail.char_start > 0)) throw new Error('tail segment char_start ' + tail.char_start + ' should be > 0');
      notes.push('tail char_end=' + tail.char_end + ' (scalars would be ' + exp.largeScalars + ')');

      const midHits = (await searchSeries(session, seriesId, MID_MARKER)).filter((h) => h.book_id === largeId);
      if (midHits.length === 0) throw new Error('no hit for mid marker');
      const mid = parsePayload(midHits[0]);
      if (!(mid.char_start <= exp.midOffset && exp.midOffset < mid.char_end)) {
        throw new Error('mid offset ' + exp.midOffset + ' outside payload range [' + mid.char_start + ', ' + mid.char_end + ')');
      }
      if (mid.char_start <= exp.midScalarOffset && exp.midScalarOffset < mid.char_end) {
        throw new Error('mid payload range also contains the scalar offset: fixture cannot discriminate the unit');
      }
      midCharStart = mid.char_start;
      notes.push('mid range [' + mid.char_start + ',' + mid.char_end + ') contains utf16 ' + exp.midOffset + ' only');
      return notes.join(' ');
    });

    await run('SEARCH-UI 系列正文搜索并跳转到正确分段（astral）', async () => {
      if (typeof midCharStart !== 'number') throw new Error('mid payload missing from the previous scenario');
      const expectedIndex = findSegmentForCharOffset(exp.largeSegs, midCharStart);
      const scalarStart = [...exp.largeText.slice(0, midCharStart)].length;
      const scalarIndex = findSegmentForCharOffset(exp.largeSegs, scalarStart);
      if (expectedIndex === scalarIndex) throw new Error('fixture cannot discriminate: both units map to reader segment ' + expectedIndex);
      const expectedMarkers = new Set([...exp.largeSegs[expectedIndex].text.matchAll(MARKER_RE)].map((mm) => mm[0]));
      if (expectedMarkers.size === 0) throw new Error('expected reader segment has no locator marker');

      await openSeriesSearch(session, m, MID_MARKER);
      const hitExpr = EL.buttonExact('打开命中位置 →');
      await waitEl(session, hitExpr, '打开命中位置', 120000);
      if ((await countOf(session, 'button')) === 0) throw new Error('search page lost its buttons');
      const hitCount = await pageEval(session, '[...document.querySelectorAll("button")].filter((e) => (e.innerText || "").trim() === "打开命中位置 →").length');
      if (hitCount !== 1) throw new Error('expected exactly 1 hit, got ' + hitCount);
      shot('search-astral-results');
      await tapEl(session, m, hitExpr, '打开命中位置');

      await waitEl(session, EL.bySelector('[data-reader-format="txt"]'), 'txt reader', 40000);
      await waitEl(session, EL.bySelector('[data-txt-article]'), 'txt article', 40000);
      const text = await waitArticle(session, (t) => [...t.matchAll(MARKER_RE)].some((mm) => expectedMarkers.has(mm[0])), 40000);
      const found = [...text.matchAll(MARKER_RE)].map((mm) => mm[0]);
      const foreign = found.filter((mm) => !expectedMarkers.has(mm));
      if (foreign.length > 0) throw new Error('article shows markers from other segments: ' + JSON.stringify(foreign.slice(0, 3)));
      shot('search-astral-jump');
      await backToShelf(session, m);
      return 'landed on reader segment ' + expectedIndex + ' (scalar unit would be ' + scalarIndex + '); markers=' + found.length;
    });

    await run('SEARCH-UI 遗留编码命中跳转（gb18030 后段）', async () => {
      const bookId = lib.novel.id;
      const hits = (await searchSeries(session, seriesId, exp.latePhrase)).filter((h) => h.book_id === bookId);
      if (hits.length !== 1) throw new Error('expected 1 hit for the late phrase, got ' + hits.length);
      const payload = parsePayload(hits[0]);
      if (!(payload.char_start > 0)) throw new Error('late phrase payload char_start ' + payload.char_start + ' should be > 0');
      if (payload.encoding !== 'gb18030') throw new Error('payload encoding ' + payload.encoding);
      const expectedIndex = findSegmentForCharOffset(exp.novelSegs, payload.char_start);
      const candidateLines = [expectedIndex - 1, expectedIndex, expectedIndex + 1]
        .filter((i) => i >= 0 && i < exp.novelSegs.length)
        .map((i) => firstNonEmptyLine(exp.novelSegs[i].text).slice(0, 16))
        .filter((line) => line.length >= 8);

      await openSeriesSearch(session, m, exp.latePhrase);
      const hitExpr = EL.buttonExact('打开命中位置 →');
      await waitEl(session, hitExpr, '打开命中位置', 120000);
      const hitCount = await pageEval(session, '[...document.querySelectorAll("button")].filter((e) => (e.innerText || "").trim() === "打开命中位置 →").length');
      if (hitCount !== 1) throw new Error('expected exactly 1 hit for the late phrase');
      await tapEl(session, m, hitExpr, '打开命中位置');

      await waitEl(session, EL.bySelector('[data-reader-format="txt"]'), 'txt reader', 40000);
      await waitEl(session, EL.bySelector('[data-txt-article]'), 'txt article', 40000);
      const text = await waitArticle(session, (t) => candidateLines.some((line) => t.includes(line)), 40000);
      if (text.includes(exp.novelFirstLine)) throw new Error('jump did not leave the first reader segment');
      shot('search-legacy-jump');
      await backToShelf(session, m);
      return 'payload char_start=' + payload.char_start + ' -> reader segment ' + expectedIndex;
    });
  } finally {
    try { session.cdp.close(); } catch { /* already closed */ }
    try { adb('forward', '--remove', 'tcp:' + CDP_PORT); } catch { /* not forwarded */ }
    try { shell('am force-stop ' + PACKAGE); } catch { /* already stopped */ }
    for (const item of DEVICE_FILES) {
      try { shell('rm -f /sdcard/Download/' + item.name); } catch { /* nothing to clean */ }
    }
  }

  console.log('\n=== android gbk results ===');
  for (const row of results) {
    console.log((row.pass ? 'PASS' : 'FAIL') + '  ' + row.id + (row.note ? '  — ' + row.note : ''));
  }
  const logPath = path.join(EVIDENCE, 'android-gbk-' + new Date().toISOString().replace(/[:.]/g, '-') + '.log');
  fs.writeFileSync(logPath, results.map((r) => (r.pass ? 'PASS' : 'FAIL') + '\t' + r.id + '\t' + r.note).join('\n') + '\n');
  console.log('evidence:', logPath);
  process.exitCode = results.length > 0 && results.every((r) => r.pass) ? 0 : 1;
}

main().catch((error) => { console.error('[android-gbk] fatal:', error.message); process.exitCode = 2; });
