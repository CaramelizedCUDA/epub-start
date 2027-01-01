// app-real E2E 启动器：清空数据目录与 WebView2 profile → 编译（e2e identifier）并启动真实 Tauri 应用
// （调试端口 + EPUBSTART_DATA_DIR）→ 启动 Vite 开发服务器 → 等 CDP 就绪 → 运行 Playwright
// → 无论成败都关掉应用与 dev server，并清空应用数据目录和 e2e WebView2 数据目录。
//
// 为什么需要独立启动器：app-real 的目标是真实 Rust 后端 + WebView2，不是 Playwright 自带的浏览器；
// 测试侧只通过 connectOverCDP 接管，进程生命周期由这里统一管理。
//
// WebView2 profile 隔离：Tauri 2.11 的窗口 dataDirectory 只能配相对路径，解析结果是
// %LOCALAPPDATA%/<窗口 label>/<relative>，无法指向工作区；identifier 又是编译期写死的。
// 所以构建时用 TAURI_CONFIG 合并 identifier=com.epubstart.reader.e2e（不触碰 app.windows），
// 让 WebView2 数据落到 %LOCALAPPDATA%/com.epubstart.reader.e2e，与用户真实 profile 隔离，每轮清空。
// 同时把 e2e 数据目录下的 covers 追加进 assetProtocol.scope.allow（json_patch::merge 对数组整体替换，
// 所以显式保留正式配置的 "$APPDATA/covers/**"），让真实 CBZ 封面能经 asset 协议加载；
// 正式配置 src-tauri/tauri.conf.json 保持不变。
//
//   node scripts/e2e-app-real.mjs [--update-snapshots] [-g "..."] [playwright 参数...]

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SUITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(SUITE_ROOT, "..");
const args = process.argv.slice(2);
const cdpPort = process.env.E2E_CDP_PORT ?? "9222";
const cdpUrl = `http://127.0.0.1:${cdpPort}`;
const devServerUrl = "http://127.0.0.1:1420";
const appPageUrl = /^http:\/\/localhost:1420/;
const APP_IDENTIFIER = "com.epubstart.reader.e2e";
const REAL_APP_IDENTIFIER = "com.epubstart.reader";
if (APP_IDENTIFIER === REAL_APP_IDENTIFIER) {
  throw new Error("e2e identifier 不能与真实应用 identifier 相同");
}
const dataDir = path.join(SUITE_ROOT, ".app-data", "app-real");
const e2eCoverScope = path.join(dataDir, "covers", "**").replace(/\\/g, "/");
const tauriConfigOverride = JSON.stringify({
  identifier: APP_IDENTIFIER,
  app: {
    security: {
      assetProtocol: {
        scope: {
          allow: ["$APPDATA/covers/**", e2eCoverScope],
          deny: [],
        },
      },
    },
  },
});
const appBin = path.join(
  REPO_ROOT,
  "src-tauri",
  "target",
  "debug",
  process.platform === "win32" ? "epub-start.exe" : "epub-start",
);

function localDataDir() {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA;
    return base && base.length > 0 ? base : path.join(os.homedir(), "AppData", "Local");
  }
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg && xdg.length > 0) return xdg;
  return path.join(os.homedir(), ".local", "share");
}

// Windows / Linux 上 Tauri 强制 WebView2/WebKitGTK 数据目录为 local_data_dir()/<identifier>；macOS 不在此逻辑内。
const webviewDataDir = process.platform === "darwin" ? null : path.join(localDataDir(), APP_IDENTIFIER);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function removeDir(target, label) {
  if (!fs.existsSync(target)) return false;
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  if (fs.existsSync(target)) throw new Error(`清理${label}失败：${target}`);
  return true;
}

let runDirsPrepared = false;

function clearRunDirs() {
  removeDir(dataDir, "应用数据目录");
  fs.mkdirSync(dataDir, { recursive: true });
  if (webviewDataDir) removeDir(webviewDataDir, "WebView2 数据目录");
  runDirsPrepared = true;
}

function startProcess(command, commandArgs, options) {
  const child = spawn(command, commandArgs, {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const logChunks = [];
  const record = (buf) => {
    logChunks.push(buf.toString("utf8"));
    if (logChunks.length > 400) logChunks.shift();
  };
  child.stdout.on("data", record);
  child.stderr.on("data", record);
  let exitInfo = null;
  child.once("exit", (code, signal) => {
    exitInfo = { code, signal };
  });
  return {
    child,
    logs: () => logChunks.join(""),
    exitInfo: () => exitInfo,
  };
}

function killProcessTree(proc) {
  if (!proc?.pid || proc.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      try {
        proc.kill("SIGTERM");
      } catch {
        /* 已退出 */
      }
    }
  }
}

function waitForExit(proc, timeoutMs) {
  if (proc.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function isPortInUse(port, host = "127.0.0.1", timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    let settled = false;
    const done = (inUse) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

async function ensurePortFree(port, label) {
  if (await isPortInUse(port)) {
    throw new Error(`${label} 端口 ${port} 已被占用（TCP 连接成功），请先停掉占用进程`);
  }
}

async function waitForHttp(url, timeoutMs, label, processHandle) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    const exited = processHandle.exitInfo();
    if (exited) {
      throw new Error(`${label} 提前退出（${JSON.stringify(exited)}）\n${processHandle.logs().slice(-4000)}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(250);
  }
  throw new Error(`等待 ${label} 超时（${url}）：${lastError}`);
}

async function waitForCdpPage(timeoutMs, appHandle) {
  const deadline = Date.now() + timeoutMs;
  let lastState = "no response";
  while (Date.now() < deadline) {
    const exited = appHandle.exitInfo();
    if (exited) {
      throw new Error(`应用在 CDP 就绪前退出（${JSON.stringify(exited)}）\n${appHandle.logs().slice(-4000)}`);
    }
    try {
      const res = await fetch(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find(
          (target) => target.type === "page" && typeof target.url === "string" && appPageUrl.test(target.url),
        );
        if (page) return;
        lastState = `page targets: ${targets.map((t) => `${t.type}:${t.url}`).join(", ") || "none"}`;
      } else {
        lastState = `HTTP ${res.status}`;
      }
    } catch (error) {
      lastState = error instanceof Error ? error.message : String(error);
    }
    await sleep(300);
  }
  throw new Error(`等待 CDP（${cdpUrl}）就绪超时：${lastState}`);
}

function buildApp() {
  fs.mkdirSync(path.join(REPO_ROOT, "dist"), { recursive: true });
  console.log(`[app-real] cargo build（debug，identifier=${APP_IDENTIFIER}）...`);
  const result = spawnSync("cargo", ["build", "--manifest-path", path.join(REPO_ROOT, "src-tauri", "Cargo.toml")], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: { ...process.env, CARGO_BUILD_JOBS: "8", TAURI_CONFIG: tauriConfigOverride },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cargo build 失败（exit ${result.status ?? result.signal}）`);
  if (!fs.existsSync(appBin)) throw new Error(`找不到应用可执行文件：${appBin}`);
}

let viteHandle = null;
let appHandle = null;
let cleaned = false;
let cleanupFailed = false;

async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  if (appHandle) {
    killProcessTree(appHandle.child);
    await waitForExit(appHandle.child, 15000);
  }
  if (viteHandle) {
    killProcessTree(viteHandle.child);
    await waitForExit(viteHandle.child, 10000);
  }
  if (!runDirsPrepared) return;
  const hadWebviewData = webviewDataDir ? fs.existsSync(webviewDataDir) : false;
  try {
    removeDir(dataDir, "应用数据目录");
    // 父目录若已空则顺手移除（非空时 rmdirSync 会失败，忽略）
    try {
      fs.rmdirSync(path.dirname(dataDir));
    } catch {
      /* 忽略 */
    }
  } catch (error) {
    cleanupFailed = true;
    console.error(`[app-real] ${error instanceof Error ? error.message : String(error)}`);
  }
  if (webviewDataDir) {
    try {
      removeDir(webviewDataDir, "WebView2 数据目录");
      if (hadWebviewData) console.log(`[app-real] 已清理 WebView2 数据目录：${webviewDataDir}`);
    } catch (error) {
      cleanupFailed = true;
      console.error(`[app-real] ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    cleanup().finally(() => process.exit(1));
  });
}

let exitCode = 1;
try {
  await ensurePortFree(1420, "Vite dev server");
  await ensurePortFree(Number(cdpPort), "CDP");
  clearRunDirs();
  buildApp();

  viteHandle = startProcess(process.execPath, [path.join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js")], {
    cwd: REPO_ROOT,
    env: { ...process.env, BROWSER: "none" },
  });
  await waitForHttp(`${devServerUrl}/`, 60000, "Vite dev server", viteHandle);

  console.log(
    `[app-real] 启动应用（CDP ${cdpUrl}，数据目录 ${dataDir}，WebView2 数据目录 ${webviewDataDir ?? "平台默认"}）`,
  );
  const browserArgs = [process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, `--remote-debugging-port=${cdpPort}`]
    .filter(Boolean)
    .join(" ");
  appHandle = startProcess(appBin, [], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      EPUBSTART_DATA_DIR: dataDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: browserArgs,
    },
  });
  await waitForCdpPage(120000, appHandle);
  if (webviewDataDir && !fs.existsSync(webviewDataDir)) {
    throw new Error(`identifier 覆盖未生效：预期 WebView2 数据目录不存在：${webviewDataDir}`);
  }
  if (webviewDataDir) {
    console.log(`[app-real] WebView2 数据已落在 e2e 目录：${webviewDataDir}`);
  }

  const run = spawnSync(process.execPath, [path.join(SUITE_ROOT, "scripts", "e2e.mjs"), "app-real", ...args], {
    cwd: SUITE_ROOT,
    stdio: "inherit",
    env: { ...process.env, E2E_TARGET: "app-real", E2E_CDP_URL: cdpUrl },
  });
  exitCode = run.status ?? 1;
  if (exitCode !== 0) {
    console.error(`--- 应用输出 ---\n${appHandle.logs().slice(-4000)}`);
    console.error(`--- Vite 输出 ---\n${viteHandle.logs().slice(-2000)}`);
  }
} catch (error) {
  console.error(`[app-real] ${error instanceof Error ? error.message : String(error)}`);
  if (viteHandle) console.error(`--- Vite 输出 ---\n${viteHandle.logs().slice(-4000)}`);
  if (appHandle) console.error(`--- 应用输出 ---\n${appHandle.logs().slice(-4000)}`);
  exitCode = 1;
} finally {
  await cleanup();
  if (cleanupFailed) exitCode = 1;
}
process.exit(exitCode);
