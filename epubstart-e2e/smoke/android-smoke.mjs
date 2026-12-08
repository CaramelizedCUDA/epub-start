// Android 冒烟层：真实 Tauri IPC + 真实系统 WebView + 真实 SAF 选择器。
//
// 与 run.mjs（Windows 真应用）同属冒烟层，但驱动方式不同：
//   - 动作：绑定 serial 的 adb shell input（真实触摸），坐标由 CDP 读到的元素几何换算
//   - 观察：CDP 只读真实 WebView（DOM 文本、页码指示），不做任何注入
//   - 取证：adb screencap
// 不使用 mock IPC，也不使用 ?e2e=1 开发钩子（profile 构建里不存在）。
//
// 为什么不用 Playwright 的 connectOverCDP：它会调用 Browser.setDownloadBehavior，
// 而 Android WebView 的 DevTools 不支持 browser context 管理（实测报
// "Browser context management is not supported"）。这里用最小化的原生 CDP 客户端，
// 直接连 /json/list 给出的 page / iframe target，不引入新依赖。
//
// 用法：
//   node smoke/android-smoke.mjs                # 全量
//   node smoke/android-smoke.mjs --keep-data    # 不清应用数据
//   node smoke/android-smoke.mjs --keep-emulator
//   node smoke/android-smoke.mjs --scenarios=SHELF-01,IMPORT-01   # 只跑子集（按 id 前缀）
//
// 前置：epubstart-e2e/fixtures/long-chapter.epub（npm run fixtures）
//       与已构建的 x86_64 profile APK（ANDROID_PROFILE_APK 可覆盖路径）；
//       adb / emulator 由 ANDROID_ADB / ANDROID_EMULATOR 定位，未设置时从 ANDROID_HOME / ANDROID_SDK_ROOT 推导。

import { execFileSync, spawn } from 'node:child_process';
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
const EMULATOR = sdkTool('ANDROID_EMULATOR', 'emulator', process.platform === 'win32' ? 'emulator.exe' : 'emulator');
let SERIAL = process.env.ANDROID_SERIAL ?? 'emulator-5570';
const AVD = process.env.ANDROID_AVD ?? 'EpubStart-E2E';
// 不用标准变量 ANDROID_AVD_HOME 做覆盖：它在很多机器上是指向其它 AVD 集合的全局配置，
// 会静默遮蔽项目本地 AVD，spawn 出来的模拟器立即退出，只留下误导性的 boot 超时。
const AVD_HOME = process.env.EPUBSTART_AVD_HOME ?? path.join(ROOT, 'target', 'avd-e2e');
const APK = process.env.ANDROID_PROFILE_APK ?? path.join(ROOT, 'src-tauri', 'gen', 'android', 'app', 'build', 'outputs', 'apk', 'x86_64', 'profile', 'app-x86_64-profile.apk');
const PACKAGE = 'com.epubstart.reader.profile';
const ACTIVITY = PACKAGE + '/com.epubstart.reader.MainActivity';
const CDP_PORT = Number(process.env.ANDROID_CDP_PORT ?? 9223);
const FIXTURES = path.join(ROOT, 'epubstart-e2e', 'fixtures');
const EVIDENCE = path.join(ROOT, 'target', 'android-e2e');
const SHOTS = path.join(EVIDENCE, 'shots');
const BOOK_FILE = 'long-chapter.epub';
const BOOK_TITLE = 'Long Chapter';
const SLIDER_SEL = 'input[aria-label="字号滑块"]';

const args = process.argv.slice(2);
const KEEP_DATA = args.includes('--keep-data');
const KEEP_EMULATOR = args.includes('--keep-emulator');
const ONLY = (args.find((a) => a.startsWith('--scenarios=')) || '')
  .slice('--scenarios='.length)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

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
// 截图只是佐证材料不是行为断言本体：adb pull/screencap 偶发瞬时失败不应判红场景，
// 重试两次仍失败则降级为告警（输出留痕），证据缺失本身不再制造假失败。
function shot(name) {
  const remote = '/sdcard/e2e-' + name + '.png';
  fs.mkdirSync(SHOTS, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      shell('screencap -p ' + remote);
      adb('pull', remote, path.join(SHOTS, name + '.png'));
      shell('rm -f ' + remote);
      return;
    } catch { /* 瞬时失败，重试 */ }
  }
  console.log('  [warn] screenshot ' + name + ' could not be captured after 3 attempts — continuing without it');
}
// uiautomator dump 偶发 "null root node"（窗口切换瞬间无障碍树为空）且失败即无文件，
// 单发必败，必须重试；同时校验产物确实是层级 XML，防止空文件下游误读。
async function uiDump() {
  const remote = '/sdcard/e2e-ui.xml';
  fs.mkdirSync(EVIDENCE, { recursive: true });
  const local = path.join(EVIDENCE, 'ui-dump.xml');
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      shell('rm -f ' + remote);
      shell('uiautomator dump ' + remote);
      adb('pull', remote, local);
      shell('rm -f ' + remote);
      const xml = fs.readFileSync(local, 'utf8');
      if (xml.includes('<hierarchy')) return xml;
      lastError = new Error('ui dump produced no hierarchy (' + xml.length + ' bytes)');
    } catch (error) {
      lastError = error;
    }
    await sleep(1000);
  }
  throw lastError;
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
function findNodeBy(xml, predicate) {
  const re = /<node[^>]*>/g;
  let m;
  while ((m = re.exec(xml))) {
    const tag = m[0];
    const b = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(tag);
    if (!b) continue;
    const node = {
      x1: Number(b[1]),
      y1: Number(b[2]),
      x2: Number(b[3]),
      y2: Number(b[4]),
      text: (/text="([^"]*)"/.exec(tag) || [])[1] || '',
      desc: (/content-desc="([^"]*)"/.exec(tag) || [])[1] || '',
      resId: (/resource-id="([^"]*)"/.exec(tag) || [])[1] || '',
    };
    if (predicate(node)) return node;
  }
  return null;
}
function findExactNode(xml, names) {
  return findNodeBy(xml, (n) => names.some((name) => n.text === name || n.desc === name));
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

// ---------- emulator ----------
function onlineEmulatorSerials() {
  const out = execFileSync(ADB, ['devices'], { encoding: 'utf8' });
  return [...out.matchAll(/^(emulator-\d+)\s+device/gm)].map((m) => m[1]);
}
function emulatorOnline() {
  return onlineEmulatorSerials().includes(SERIAL);
}
function avdNameOf(serial) {
  try {
    return execFileSync(ADB, ['-s', serial, 'emu', 'avd', 'name'], { encoding: 'utf8', timeout: 5000 }).split('\n')[0].trim();
  } catch {
    return '';
  }
}
// 手工启动的模拟器端口不固定，而同一 AVD 同时只能有一个实例，按 avd name 认领
// 任意序列号的在线实例是安全的；ANDROID_SERIAL 显式指定时保持精确匹配语义。
function adoptRunningEmulator() {
  if (process.env.ANDROID_SERIAL) return emulatorOnline();
  for (const serial of onlineEmulatorSerials()) {
    if (avdNameOf(serial) === AVD) {
      if (serial !== SERIAL) {
        console.log('[smoke] adopting running emulator ' + serial + ' (avd ' + AVD + ')');
        SERIAL = serial;
      }
      return true;
    }
  }
  return false;
}
function freeEmulatorPort() {
  const out = execFileSync(ADB, ['devices'], { encoding: 'utf8' });
  const used = new Set([...out.matchAll(/^(emulator-\d+)\s/gm)].map((m) => Number(m[1].replace('emulator-', ''))));
  for (let port = 5570; port < 5600; port += 2) {
    if (!used.has(port)) return port;
  }
  return 5570;
}
function avdLockHint() {
  try {
    const locks = fs.readdirSync(path.join(AVD_HOME, AVD + '.avd')).filter((f) => f.endsWith('.lock'));
    if (locks.length === 0) return '';
    return '（' + AVD + '.avd 下存在锁文件 ' + locks.slice(0, 2).join('、') + '，另一实例很可能正在占用，关闭后重试）';
  } catch {
    return '';
  }
}
async function ensureEmulator() {
  if (adoptRunningEmulator()) return false;
  if (!fs.existsSync(path.join(AVD_HOME, AVD + '.ini'))) {
    throw new Error('AVD ' + AVD + ' 不存在于 ' + AVD_HOME + '（先用 avdmanager 创建，或设 EPUBSTART_AVD_HOME 指向它所在目录）');
  }
  const port = process.env.ANDROID_SERIAL ? SERIAL.replace('emulator-', '') : String(freeEmulatorPort());
  SERIAL = 'emulator-' + port;
  const child = spawn(EMULATOR, ['-avd', AVD, '-port', port, '-no-snapshot', '-no-audio', '-no-boot-anim', '-no-window'], {
    env: { ...process.env, ANDROID_AVD_HOME: AVD_HOME },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    if (emulatorOnline()) {
      let booted = '';
      try { booted = shell('getprop sys.boot_completed').trim(); } catch { booted = ''; }
      if (booted === '1') return true;
    }
    await sleep(2000);
  }
  throw new Error('emulator did not boot in time ' + avdLockHint());
}
// boot_completed 之后系统还有几分钟首启/重启颠簸（dex2oat、媒体扫描、GMS），
// loadavg 实测可达 10-28，system_server 与应用会成片 ANR，物理点击被吞。
// 必须等负载连续回落再开跑，否则失败全是环境噪声而非应用回归。
async function waitSystemSettled(timeoutMs = 480000) {
  try { shell('wm dismiss-keyguard'); } catch { /* keyguard 可忽略 */ }
  const deadline = Date.now() + timeoutMs;
  let quietStreak = 0;
  let lastLoad = NaN;
  while (Date.now() < deadline) {
    try {
      lastLoad = parseFloat(shell('cat /proc/loadavg').trim().split(/\s+/)[0]);
    } catch { lastLoad = NaN; }
    if (Number.isFinite(lastLoad) && lastLoad < 3.0) {
      quietStreak += 1;
      if (quietStreak >= 3) {
        console.log('[smoke] system settled (load1=' + lastLoad + ')');
        return;
      }
    } else {
      quietStreak = 0;
    }
    await sleep(5000);
  }
  console.log('[smoke] WARNING: system load did not settle in time (last load1=' + lastLoad + '), continuing anyway — failures may be environmental');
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
async function evalIn(cdp, expression, timeoutMs = 8000) {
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
function pageEval(session, expr) {
  return evalIn(session.cdp, expr);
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

// ---------- 元素几何（CDP 只读，不注入） ----------
const RECT = '(el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }';
function buttonRectExpr(name) {
  return '(() => { const el = [...document.querySelectorAll("button")].find((e) => ((e.getAttribute("aria-label") || "") + "|" + (e.innerText || "")).includes(' + JSON.stringify(name) + ')); return (' + RECT + ')(el); })()';
}
function cardButtonRectExpr(title) {
  return '(() => { const card = [...document.querySelectorAll("article.library-book-card")].find((e) => (e.innerText || "").includes(' + JSON.stringify(title) + ')); if (!card) return null; return (' + RECT + ')(card.querySelector("button")); })()';
}
function dialogButtonRectExpr() {
  return '(() => { const el = [...document.querySelectorAll("dialog[open] button")].find((e) => /开始阅读|继续阅读/.test(e.innerText || "")); return (' + RECT + ')(el); })()';
}
function sliderRectExpr() {
  return '(' + RECT + ')(document.querySelector(' + JSON.stringify(SLIDER_SEL) + '))';
}
function sliderValueExpr() {
  return '(() => { const el = document.querySelector(' + JSON.stringify(SLIDER_SEL) + '); return el ? el.value : null; })()';
}
// 阅读器面板是 <aside role="dialog" aria-modal="true">，自带全屏遮罩 + 标题栏的「完成 / 关闭」。
// 面板打开时工具栏按钮虽然有矩形，但点击会被模态层吞掉，所以收起必须点面板自己的按钮。
function panelOpenExpr() {
  return '(() => { const el = document.querySelector("[role=dialog][aria-modal=true]"); return (' + RECT + ')(el); })()';
}
function closePanelExpr() {
  return '(() => { const panel = document.querySelector("[role=dialog][aria-modal=true]"); const el = panel ? [...panel.querySelectorAll("button")].find((e) => /^(完成|关闭)$/.test((e.innerText || "").trim())) : null; return (' + RECT + ')(el); })()';
}
async function waitRect(session, expr, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = 'not evaluated';
  while (Date.now() < deadline) {
    try {
      const r = await pageEval(session, expr);
      if (r && r.width > 0 && r.height > 0) return r;
      last = r ? 'zero-size rect ' + JSON.stringify(r) : 'element not found in DOM';
    } catch (error) {
      last = 'eval error: ' + error.message;
    }
    await sleep(300);
  }
  throw new Error('element not visible: ' + label + ' (' + last + ')');
}
async function waitGone(session, expr, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last = 'not evaluated';
  while (Date.now() < deadline) {
    try {
      const r = await pageEval(session, expr);
      if (!r || r.width === 0 || r.height === 0) return;
      last = 'still visible ' + JSON.stringify(r);
    } catch (error) {
      last = 'eval error: ' + error.message;
    }
    await sleep(300);
  }
  throw new Error('element did not disappear: ' + label + ' (' + last + ')');
}
async function closePanelIfOpen(session, m) {
  const r = await pageEval(session, panelOpenExpr()).catch(() => null);
  if (!r || r.width === 0) return;
  await tapExpr(session, m, closePanelExpr(), '完成/关闭(收起面板)');
  await waitGone(session, panelOpenExpr(), '阅读器面板');
}
async function tapExpr(session, m, expr, label) {
  const r = await waitRect(session, expr, label);
  const x = (r.x + r.width / 2) * m.scaleX;
  const y = (r.y + r.height / 2) * m.scaleY;
  tap(x, y);
  return { x, y, r };
}
async function metrics(session) {
  const m = await pageEval(session, '({ dpr: window.devicePixelRatio, innerWidth: window.innerWidth, innerHeight: window.innerHeight })');
  const d = deviceSize();
  return { ...m, device: d, scaleX: d.width / m.innerWidth, scaleY: d.height / m.innerHeight };
}
async function countOf(session, sel) {
  return pageEval(session, 'document.querySelectorAll(' + JSON.stringify(sel) + ').length');
}
async function pageIndicator(session) {
  const text = await pageEval(session, 'document.body.innerText');
  const m = text.match(/\d+\s*\/\s*\d+/);
  return m ? m[0] : '';
}
// 页码指示出现说明首个 relocated 事件已落地（正文渲染基本完成），
// 比固定 sleep 可靠：冷启大字重排时固定时长可能不够，热机又白等。
async function waitPageIndicator(session, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ind = await pageIndicator(session).catch(() => '');
    if (ind) return ind;
    await sleep(400);
  }
  throw new Error('page indicator did not appear in time');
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
async function openTools(session, m) {
  const back = await pageEval(session, buttonRectExpr('返回书架')).catch(() => null);
  if (back && back.width > 0 && back.height > 0) return;
  // 模拟器合成 tap 存在间歇性事件丢失（实测约 1/5，与系统负载无关，成功展开都在
  // 25ms 内——是二值丢失不是处理慢），单次长等待既慢又救不回来；短超时加重试更稳。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await tapExpr(session, m, buttonRectExpr('阅读工具'), '阅读工具');
    try {
      await waitRect(session, buttonRectExpr('返回书架'), '返回书架', 2000);
      return;
    } catch { /* 本次点击丢失，重试 */ }
  }
  await waitRect(session, buttonRectExpr('返回书架'), '返回书架', 4000);
}
// 「设置」点击同样受合成 tap 丢失影响，误触还可能把工具卡重新关上，
// 所以每轮重试先确保卡片展开，再点设置并以滑块出现为成功判据。返回滑块矩形。
async function openSettingsPanel(session, m) {
  const existing = await pageEval(session, sliderRectExpr()).catch(() => null);
  if (existing && existing.width > 0) return existing;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await openTools(session, m);
    await tapExpr(session, m, buttonRectExpr('设置'), '设置');
    try {
      return await waitRect(session, sliderRectExpr(), '字号滑块', 2000);
    } catch { /* 点击丢失或误收卡片，重试 */ }
  }
  return waitRect(session, sliderRectExpr(), '字号滑块', 4000);
}
async function openBook(session, m) {
  await tapExpr(session, m, cardButtonRectExpr(BOOK_TITLE), 'card button');
  await waitRect(session, dialogButtonRectExpr(), '开始阅读/继续阅读', 15000);
  await tapExpr(session, m, dialogButtonRectExpr(), '开始阅读/继续阅读');
}

// ---------- SAF 选择器（系统 UI，不在 WebView 里） ----------
async function waitForPicker(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const focus = currentFocus();
    if (focus && !focus.includes(PACKAGE)) return focus;
    await sleep(500);
  }
  throw new Error('system picker did not open');
}
// 选择器可能停在空的 "Recent" 根（adb push 的文件不进 MediaStore 最近列表），
// 所以先点左上角的 roots 抽屉按钮，再进 Downloads 根，然后才找文件。
async function findInPicker(name, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  const tried = { roots: false, downloads: false };
  let lastXml = '';
  while (Date.now() < deadline) {
    const xml = await uiDump();
    lastXml = xml;
    const hit = findExactNode(xml, [name]) || findNode(xml, name);
    if (hit) return hit;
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
    await sleep(1000);
  }
  fs.writeFileSync(path.join(EVIDENCE, 'ui-dump-picker-fail.xml'), lastXml);
  throw new Error('file not found in picker: ' + name);
}

// ---------- 场景 ----------
async function s1EmptyShelf(session) {
  await waitRect(session, buttonRectExpr('导入'), '导入', 20000);
  const cards = await countOf(session, 'article.library-book-card');
  if (cards !== 0) throw new Error('expected empty shelf, found ' + cards + ' cards');
  shot('01-empty-shelf');
}

async function s2SafImport(session, m) {
  adb('push', path.join(FIXTURES, BOOK_FILE), '/sdcard/Download/' + BOOK_FILE);
  await tapExpr(session, m, buttonRectExpr('导入'), '导入');
  await sleep(600);
  shot('02-import-menu');
  await tapExpr(session, m, '(() => { const el = [...document.querySelectorAll("button, [role=menuitem]")].find((e) => (e.innerText || "").includes("添加单本书籍")); return (' + RECT + ')(el); })()', '添加单本书籍');
  await waitForPicker();
  const node = await findInPicker(BOOK_FILE);
  shot('02-picker');
  tap((node.x1 + node.x2) / 2, (node.y1 + node.y2) / 2);
  const deadline = Date.now() + 120000;
  let found = false;
  while (Date.now() < deadline) {
    const r = await pageEval(session, cardButtonRectExpr(BOOK_TITLE)).catch(() => null);
    if (r) { found = true; break; }
    await sleep(1000);
  }
  if (!found) throw new Error('imported book card did not appear');
  shot('03-shelf-with-book');
}

async function s3OpenAndRender(session, m) {
  await openBook(session, m);
  await waitPageIndicator(session);
  await sleep(1000);
  const r = await readerText(session);
  if (!r.text || r.text.trim().length < 20) throw new Error('reader text did not render (via ' + r.via + ')');
  shot('04-reader');
  return 'rendered ' + r.text.trim().length + ' chars via ' + r.via;
}

async function s4PageTurn(session, m) {
  const before = await pageIndicator(session);
  let how = 'tap';
  for (let i = 0; i < 3; i += 1) {
    tap(m.innerWidth * 0.76 * m.scaleX, m.innerHeight * 0.5 * m.scaleY);
    await sleep(900);
  }
  let after = await pageIndicator(session);
  if (before && after === before) {
    how = 'swipe';
    for (let i = 0; i < 3; i += 1) {
      swipe(m.innerWidth * 0.8 * m.scaleX, m.innerHeight * 0.5 * m.scaleY, m.innerWidth * 0.2 * m.scaleX, m.innerHeight * 0.5 * m.scaleY);
      await sleep(900);
    }
    after = await pageIndicator(session);
  }
  if (!before || before === after) throw new Error('page turn did not advance indicator: ' + before + ' -> ' + after);
  shot('05-after-turn');
  return before + ' -> ' + after + ' (' + how + ')';
}

async function s5Reflow(session, m) {
  const r = await openSettingsPanel(session, m);
  const before = Number(await pageEval(session, sliderValueExpr()));
  const frac = before >= 24 ? 0.15 : 0.85;
  tap((r.x + r.width * frac) * m.scaleX, (r.y + r.height / 2) * m.scaleY);
  await sleep(2500);
  const after = Number(await pageEval(session, sliderValueExpr()));
  if (after === before) throw new Error('font size slider did not move: ' + before + ' -> ' + after);
  await tapExpr(session, m, closePanelExpr(), '完成(收起设置面板)');
  await waitGone(session, sliderRectExpr(), '字号滑块');
  await sleep(500);
  shot('06-after-reflow');
  return { before, after };
}

async function s6BackToShelf(session, m) {
  await closePanelIfOpen(session, m);
  await openTools(session, m);
  await tapExpr(session, m, buttonRectExpr('返回书架'), '返回书架');
  const deadline = Date.now() + 15000;
  let ok = false;
  while (Date.now() < deadline) {
    if ((await countOf(session, 'article.library-book-card')) > 0) { ok = true; break; }
    await sleep(400);
  }
  if (!ok) throw new Error('did not return to shelf');
  shot('07-back-on-shelf');
}

async function s7ColdRestart(expect) {
  shell('am force-stop ' + PACKAGE);
  await sleep(1500);
  launchApp();
  const session = await connect();
  await waitAppReady(session);
  const m = await metrics(session);
  await openBook(session, m);
  await waitPageIndicator(session);
  await sleep(1000);
  const r = await readerText(session);
  const text = r.text.trim();
  await openSettingsPanel(session, m);
  const persisted = Number(await pageEval(session, sliderValueExpr()));
  if (persisted !== expect.fontAfter) throw new Error('font size not persisted: expected ' + expect.fontAfter + ', got ' + persisted);
  shot('08-after-restart');
  if (expect.anchor && text.includes(expect.anchor.slice(0, 20))) {
    return { session, note: 'font persisted, anchor text restored' };
  }
  return { session, note: 'font persisted; anchor differs (acceptable), first text: ' + text.slice(0, 30) };
}

// ---------- main ----------
async function main() {
  if (!fs.existsSync(APK)) throw new Error('profile APK not found: ' + APK + '（先构建 x86_64 profile APK，或用 ANDROID_PROFILE_APK 指向已有 APK）');
  if (!fs.existsSync(path.join(FIXTURES, BOOK_FILE))) {
    throw new Error('fixture missing: ' + BOOK_FILE + ' (run npm run fixtures in epubstart-e2e)');
  }

  fs.mkdirSync(EVIDENCE, { recursive: true });
  // 上轮残留截图会冒充本轮证据（曾把两天前的 08-after-restart 当新结果读），开跑前清掉。
  if (fs.existsSync(SHOTS)) {
    for (const stale of fs.readdirSync(SHOTS).filter((f) => f.endsWith('.png'))) {
      fs.rmSync(path.join(SHOTS, stale), { force: true });
    }
  }
  const startedEmulator = await ensureEmulator();
  console.log('[smoke] emulator ready: ' + SERIAL + (startedEmulator ? ' (started by this run)' : ' (reused)'));
  await waitSystemSettled();

  console.log('[smoke] installing profile APK');
  adb('install', '-r', APK);
  if (!KEEP_DATA) {
    console.log('[smoke] clearing app data for a deterministic empty shelf');
    shell('pm clear ' + PACKAGE);
  }
  shell('rm -f /sdcard/Download/' + BOOK_FILE);

  launchApp();
  let session = await connect();
  await waitAppReady(session);
  const m = await metrics(session);
  console.log('[smoke] page metrics ' + JSON.stringify(m));

  const run = async (id, fn) => {
    if (ONLY.length && !ONLY.some((prefix) => id.startsWith(prefix))) {
      console.log('[smoke] skip ' + id);
      return;
    }
    console.log('[smoke] ' + id + ' ...');
    try {
      record(id, true, (await fn()) || '');
    } catch (error) {
      record(id, false, error.message);
      try { shot('fail-' + results.length); } catch { /* evidence best effort */ }
    }
  };

  let fontAfter = null;
  let anchor = '';
  try {
    await run('SHELF-01 空库启动', () => s1EmptyShelf(session));
    await run('IMPORT-01 SAF 导入', () => s2SafImport(session, m));
    await run('READER-01 开书与正文渲染', () => s3OpenAndRender(session, m));
    await run('READER-02 翻页与页码指示', () => s4PageTurn(session, m));
    await run('READER-03 字号重排', async () => {
      const r = await s5Reflow(session, m);
      fontAfter = r.after;
      anchor = (await readerText(session)).text.trim().slice(0, 40);
      return '字号 ' + r.before + ' -> ' + r.after;
    });
    await run('SHELF-02 返回书架', () => s6BackToShelf(session, m));
    await run('RESTART-01 冷启恢复', async () => {
      try { session.cdp.close(); } catch { /* 旧 pid 已消失 */ }
      const next = await s7ColdRestart({ fontAfter, anchor });
      session = next.session;
      return next.note;
    });
  } finally {
    try { session.cdp.close(); } catch { /* already closed */ }
    try { adb('forward', '--remove', 'tcp:' + CDP_PORT); } catch { /* not forwarded */ }
    try { shell('am force-stop ' + PACKAGE); } catch { /* already stopped */ }
    // fixture 源文件留设备上：开跑时的 rm 已保证下一轮确定性，留着则书架里的书
    // 在跑完后仍可打开，便于人工续查；SAF 书签指向被删文件会让书变「已移动」。
    if (startedEmulator && !KEEP_EMULATOR) {
      try { adb('emu', 'kill'); } catch { /* emulator already gone */ }
      await sleep(3000);
      try {
        const others = execFileSync(ADB, ['devices'], { encoding: 'utf8' })
          .split('\n')
          .filter((l) => /\s+device$/.test(l.trim()));
        if (others.length === 0) execFileSync(ADB, ['kill-server'], { stdio: 'ignore' });
      } catch { /* adb server already down */ }
    }
  }

  console.log('\n=== android smoke results ===');
  for (const row of results) {
    console.log((row.pass ? 'PASS' : 'FAIL') + '  ' + row.id + (row.note ? '  — ' + row.note : ''));
  }
  const logPath = path.join(EVIDENCE, 'android-smoke-' + new Date().toISOString().replace(/[:.]/g, '-') + '.log');
  fs.writeFileSync(logPath, results.map((r) => (r.pass ? 'PASS' : 'FAIL') + '\t' + r.id + '\t' + r.note).join('\n') + '\n');
  console.log('evidence:', logPath);
  process.exitCode = results.length > 0 && results.every((r) => r.pass) ? 0 : 1;
}

main().catch((error) => { console.error('[smoke] fatal:', error.message); process.exitCode = 2; });
