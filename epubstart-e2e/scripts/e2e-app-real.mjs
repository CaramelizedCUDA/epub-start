// app-real E2E 启动器：清空数据目录 → 编译并启动真实 Tauri 应用（调试端口 + EPUBSTART_DATA_DIR）→
// 启动 Vite 开发服务器 → 等 CDP 就绪 → 运行 Playwright → 无论成败都关掉应用与 dev server 并清空数据目录。
//
// 为什么需要独立启动器：app-real 的目标是真实 Rust 后端 + WebView2，不是 Playwright 自带的浏览器；
// 测试侧只通过 connectOverCDP 接管，进程生命周期由这里统一管理。
//
//   node scripts/e2e-app-real.mjs [--update-snapshots] [-g "..."] [playwright 参数...]

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SUITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(SUITE_ROOT, "..");
const args = process.argv.slice(2);
const cdpPort = process.env.E2E_CDP_PORT ?? "9222";
const cdpUrl = `http://127.0.0.1:${cdpPort}`;
const devServerUrl = "http://127.0.0.1:1420";
const appPageUrl = /^http:\/\/localhost:1420/;
const dataDir = path.join(SUITE_ROOT, ".app-data", "app-real");
const appBin = path.join(
  REPO_ROOT,
  "src-tauri",
  "target",
  "debug",
  process.platform === "win32" ? "epub-start.exe" : "epub-start",
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clearDataDir() {
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  fs.mkdirSync(dataDir, { recursive: true });
}

function removeDataDir() {
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  // 父目录若已空则顺手移除（非空时 rmdirSync 会失败，忽略）
  try {
    fs.rmdirSync(path.dirname(dataDir));
  } catch {
    /* 忽略 */
  }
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

async function ensurePortFree(port, label) {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(800) });
    throw new Error(`${label} 端口 ${port} 已被占用，请先停掉占用进程`);
  } catch (error) {
    if (error instanceof Error && error.message.includes("已被占用")) throw error;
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
  console.log("[app-real] cargo build（debug，真实后端）...");
  const result = spawnSync("cargo", ["build", "--manifest-path", path.join(REPO_ROOT, "src-tauri", "Cargo.toml")], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: { ...process.env, CARGO_BUILD_JOBS: "8" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cargo build 失败（exit ${result.status ?? result.signal}）`);
  if (!fs.existsSync(appBin)) throw new Error(`找不到应用可执行文件：${appBin}`);
}

let viteHandle = null;
let appHandle = null;
let cleaned = false;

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
  try {
    removeDataDir();
  } catch (error) {
    console.error(`[app-real] 清理数据目录失败：${dataDir}：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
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
  clearDataDir();
  buildApp();

  viteHandle = startProcess(process.execPath, [path.join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js")], {
    cwd: REPO_ROOT,
    env: { ...process.env, BROWSER: "none" },
  });
  await waitForHttp(`${devServerUrl}/`, 60000, "Vite dev server", viteHandle);

  console.log(`[app-real] 启动应用（CDP ${cdpUrl}，数据目录 ${dataDir}）`);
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
  if (process.exitCode !== 1) process.exitCode = exitCode;
}
process.exit(process.exitCode ?? exitCode);
