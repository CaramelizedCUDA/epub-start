// 被测目标的适配层。四种目标：
//   E2E_TARGET=harness（默认）  纯 EPUB.js 基线页，见 e2e/harness/。没有 EpubStart 的任何补丁。
//   E2E_TARGET=app             EpubStart 本体（浏览器 + Tauri mock）。下面标了 TODO(adapt) 的地方需要按你的实际 UI/钩子改。
//   E2E_TARGET=app-real        EpubStart 本体在真实 Rust 后端（Tauri debug 应用）下运行，经 connectOverCDP 接管 WebView2。
//   E2E_TARGET=mock            不依赖 EPUB.js 的模拟 rendition（e2e/selftest/）。只用来验证“测试框架本身”
//                              （矩阵、走书、快照、Playwright 配置）是通的，它的结果不代表任何真实阅读器的行为。
//
// 两种目标跑同一套不变量，是为了做归因：
//   基线能复现 -> 问题在 EPUB.js；只有 app 出现 -> 问题在 reflow.ts / pagination.ts 等项目自己的代码。

import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CDPSession, Page } from "@playwright/test";
import type { SettingsCase, ViewportCase } from "./types.ts";
import { installTauriMock } from "./app/tauri-mock.ts";
// @ts-ignore 无类型声明的 .mjs
import { readBookEntry } from "./app/book-entries.mjs";

export const TARGET = (process.env.E2E_TARGET ?? "harness") as "harness" | "app" | "app-real" | "mock";
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// app / app-real 目标：项目的 Vite 开发服务器（vite.config.ts 的 1420 端口）
export function baseUrl(): string {
  if (TARGET === "app-real") return process.env.E2E_BASE_URL ?? "http://localhost:1420";
  return process.env.E2E_BASE_URL ?? (TARGET === "app" ? "http://127.0.0.1:1420" : "http://127.0.0.1:4173");
}

// app-real 目标：页面跑在真实应用的 WebView2 里，由启动脚本传入 CDP 端口。
// Playwright 的 test.use 视口选项只对 Playwright 自建的 context 生效，接管已有页面时不会应用，
// 所以视口与 DPR 必须走裸 CDP 仿真。
const REAL_FIXTURE_TITLES: Record<string, string> = {
  "long-chapter": "Long Chapter",
  "short-chapters": "Short Chapters",
  "chapter-top-image": "Chapter Top Image",
  "cjk-mixed": "CJK Mixed",
  "progress-epub": "Progress EPUB",
  "comic-fullscreen": "Comic Fullscreen",
  "comic-progress": "Comic Progress",
};

export type RealBookFormat = "epub" | "cbz";

const REAL_COMIC_FIXTURE_IDS = new Set(["comic-fullscreen", "comic-progress"]);

export interface RealBookSummary {
  id: string;
  title: string;
  format: string;
  cover_cache_path: string | null;
  status?: string;
}

const emulatedDpr = new WeakMap<Page, number>();

export async function emulateViewport(
  page: Page,
  viewport: Pick<ViewportCase, "width" | "height" | "dpr">,
): Promise<void> {
  if (TARGET !== "app-real") return;
  // Playwright 跨用例复用同一个真实页面时，旧 CDP 会话上再次下发 Emulation 不会生效
  // （实测同一 worker 第二个用例 DPR 仍停在系统缩放值）。每次仿真新建一个会话，
  // 旧会话不主动 detach，避免它的清理动作把刚生效的仿真参数重置回默认值。
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.dpr,
    mobile: false,
  });
  emulatedDpr.set(page, viewport.dpr);
  // 只等视口尺寸与 DPR 已应用（CDP 读回的 DPR 带 float32 噪声，按近似比较）；排版稳定由走书器的 settle 负责。
  try {
    await page.waitForFunction(
      ([width, height, dpr]) =>
        window.innerWidth === width &&
        window.innerHeight === height &&
        Math.abs(window.devicePixelRatio - dpr) < 0.001,
      [viewport.width, viewport.height, viewport.dpr] as const,
      { timeout: 10_000 },
    );
  } catch (error) {
    const actual = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
      url: location.href,
    }));
    throw new Error(
      `视口仿真未生效：目标 ${viewport.width}x${viewport.height}@${viewport.dpr}，实际 ${actual.innerWidth}x${actual.innerHeight}@${actual.devicePixelRatio}（${actual.url}）`,
      { cause: error },
    );
  }
}

export async function invokeReal<T = unknown>(page: Page, cmd: string, args?: unknown): Promise<T> {
  const result = await page.evaluate(
    async ([command, payload]) => {
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
        }
      ).__TAURI_INTERNALS__;
      if (!internals) throw new Error("__TAURI_INTERNALS__ 不存在：app-real 需要运行在 Tauri 应用里");
      return payload === null ? internals.invoke(command) : internals.invoke(command, payload);
    },
    [cmd, args ?? null] as const,
  );
  return result as T;
}

export async function listRealBooks(page: Page): Promise<RealBookSummary[]> {
  const books = await invokeReal<RealBookSummary[]>(page, "list_books");
  if (!Array.isArray(books)) throw new Error("list_books 返回值不是数组");
  return books;
}

async function ensureRealFixturesImported(page: Page): Promise<void> {
  const fixtures = Object.entries(REAL_FIXTURE_TITLES).map(([id, title]) => {
    const format: RealBookFormat = REAL_COMIC_FIXTURE_IDS.has(id) ? "cbz" : "epub";
    return { id, title, format, path: path.join(ROOT, "fixtures", `${id}.${format}`) };
  });
  const statuses = await page.evaluate(async (items) => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
      }
    ).__TAURI_INTERNALS__;
    if (!internals) throw new Error("__TAURI_INTERNALS__ 不存在：app-real 需要运行在 Tauri 应用里");
    const existing = (await internals.invoke("list_books")) as { title: string; format: string }[];
    const known = new Set(existing.map((book) => `${book.format}:${book.title}`));
    for (const item of items) {
      if (known.has(`${item.format}:${item.title}`)) continue;
      if (item.format === "epub") {
        const book = (await internals.invoke("import_book", {
          source: { source_locator: item.path, source_kind: "desktop_path" },
        })) as { title?: string; format?: string };
        known.add(`${book.format ?? item.format}:${book.title ?? item.title}`);
        continue;
      }
      // import_book 只接受 EPUB；CBZ 必须走应用真实的 inspect + commit 导入链路。
      const inspection = (await internals.invoke("inspect_import_sources", {
        sources: [{ source_locator: item.path, source_kind: "desktop_path" }],
      })) as {
        inspection_id: string;
        candidates: Array<{
          candidate_id: string;
          detected_format?: string | null;
          importable: boolean;
          reason?: string | null;
        }>;
      };
      const candidate = inspection.candidates.find((c) => c.importable && c.detected_format === "cbz");
      if (!candidate) {
        const reason = inspection.candidates.map((c) => c.reason).filter(Boolean).join("; ") || "没有可导入的 CBZ 候选";
        throw new Error(`CBZ 夹具不可导入 ${item.path}：${reason}`);
      }
      const committed = (await internals.invoke("commit_import_candidates", {
        inspectionId: inspection.inspection_id,
        selections: [{ candidate_id: candidate.candidate_id }],
      })) as {
        imported: Array<{ title?: string; format?: string }>;
        failed?: Array<{ suggested_title?: string; error?: string }>;
      };
      if (!committed.imported?.length || committed.failed?.length) {
        throw new Error(`CBZ 夹具导入失败 ${item.path}：${JSON.stringify(committed.failed ?? [])}`);
      }
      for (const book of committed.imported) {
        known.add(`${book.format ?? "cbz"}:${book.title ?? item.title}`);
      }
    }
    return items.map((item) => ({
      title: item.title,
      format: item.format,
      imported: known.has(`${item.format}:${item.title}`),
    }));
  }, fixtures);
  const missing = statuses.filter((item) => !item.imported).map((item) => `${item.format}:${item.title}`);
  if (missing.length) throw new Error(`app-real 夹具导入后仍不在书架：${missing.join(", ")}`);
}

async function waitForTauriInternals(page: Page, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await page
      .evaluate(() => Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__))
      .catch(() => false);
    if (ready) return true;
    await page.waitForTimeout(200);
  }
  return false;
}

async function ensureRealAppReady(page: Page): Promise<void> {
  // 启动器等到 CDP target 出现就交给 Playwright，此时首个文档可能尚未稳定；
  // 等首屏 load + 短暂缓冲，避免在 Tauri 注入脚本注册前抢先导航。
  await page.waitForLoadState("load").catch(() => undefined);
  await page.waitForTimeout(300);
  if (await waitForTauriInternals(page, 2_000)) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.goto(`${baseUrl()}/`);
    await page.waitForLoadState("load").catch(() => undefined);
    if (await waitForTauriInternals(page, 3_000)) return;
    await page.waitForTimeout(500);
  }
  throw new Error("app-real 页面未挂载 __TAURI_INTERNALS__：Tauri 运行时未就绪");
}

export async function openRealBookshelf(page: Page): Promise<void> {
  if (TARGET !== "app-real") throw new Error("openRealBookshelf 仅用于 app-real 目标");
  await ensureRealAppReady(page);
  await ensureRealFixturesImported(page);
  await page.goto(`${baseUrl()}/?e2e=1`);
  await page.locator(".library-book-card").first().waitFor();
}

export async function openRealBookFromShelf(page: Page, title: string): Promise<void> {
  const card = page.locator(".library-book-card", { hasText: title }).first();
  await card.waitFor();
  // 卡片点击先打开书籍操作面板，再点“开始阅读”才进入阅读器
  await card.locator("button").first().click();
  await page.getByRole("button", { name: "开始阅读", exact: true }).click();
}

export async function waitForRealReaderReady(
  page: Page,
  title: string,
  format: RealBookFormat,
): Promise<void> {
  if (TARGET !== "app-real") throw new Error("waitForRealReaderReady 仅用于 app-real 目标");
  if (format === "epub") {
    await page.waitForFunction(() => {
      const hook = (
        window as unknown as {
          __EPUBSTART_E2E__?: { rendition?: { getContents?: () => unknown[] } };
        }
      ).__EPUBSTART_E2E__;
      const opening = (document.body.innerText || "").includes("正在打开");
      return !opening && Boolean(hook?.rendition?.getContents?.().length);
    });
    return;
  }
  await page.waitForFunction(() => {
    const text = document.body.innerText || "";
    if (text.includes("正在打开漫画")) return false;
    if (!document.querySelector('nav[aria-label="阅读工具"]')) return false;
    const pageLabel = document.querySelector("[data-reader-page]")?.getAttribute("aria-label") ?? "";
    if (!/^当前章节第 \d+ 页，共 \d+ 页$/.test(pageLabel)) return false;
    return Array.from(document.querySelectorAll("img")).some((image) => image.complete && image.naturalWidth > 0);
  });
  // 用真实 get_comic_outline 核对页数与界面页码一致，不只看 DOM。
  const books = await listRealBooks(page);
  const book = books.find((item) => item.title === title && item.format === "cbz");
  if (!book) throw new Error(`书架上找不到 CBZ《${title}》`);
  const outline = await invokeReal<{ pages?: unknown[] }>(page, "get_comic_outline", { bookId: book.id });
  const label = (await page.locator("[data-reader-page]").getAttribute("aria-label")) ?? "";
  const total = Number(/共 (\d+) 页/.exec(label)?.[1]);
  if (!Array.isArray(outline.pages) || outline.pages.length === 0 || outline.pages.length !== total) {
    throw new Error(
      `漫画就绪状态不一致：get_comic_outline 返回 ${outline.pages?.length ?? "?"} 页，界面显示共 ${total} 页`,
    );
  }
}

async function openAppReal(
  page: Page,
  file: string,
  viewport?: Pick<ViewportCase, "width" | "height" | "dpr">,
): Promise<void> {
  const id = path.parse(file).name;
  const title = REAL_FIXTURE_TITLES[id];
  if (!title) throw new Error(`app-real 没有登记夹具 ${id} 的真实书名`);
  const format: RealBookFormat = file.toLowerCase().endsWith(".cbz") ? "cbz" : "epub";
  if (viewport) await emulateViewport(page, viewport);

  // 真实后端的书由 Rust 端导入并持久化；先确保全部夹具都在书架上，再进入带开发钩子的页面。
  await openRealBookshelf(page);
  const books = await listRealBooks(page);
  if (!books.some((book) => book.title === title && book.format === format)) {
    throw new Error(`书架上找不到《${title}》`);
  }
  await openRealBookFromShelf(page, title);
  await waitForRealReaderReady(page, title, format);
}

export async function openFixture(
  page: Page,
  file: string,
  viewport?: Pick<ViewportCase, "width" | "height" | "dpr">,
): Promise<void> {
  if (TARGET === "mock") {
    // 模拟页不读 epub，而是直接拿生成器导出的章节 HTML（只支持内置 fixture，不支持 regression/ 里的书）
    // @ts-ignore 无类型声明的 .mjs
    const mod = await import("../scripts/make-fixtures.mjs");
    const id = path.basename(file, ".epub");
    await page.addInitScript((b) => ((window as any).__MOCK_BOOK = b), mod.exportForMock(id));
    await page.goto(`${baseUrl()}/e2e/selftest/mock-rendition.html`);
    await page.evaluate(() => (window as any).__mockReady);
    return;
  }
  if (TARGET === "harness") {
    await page.goto(`${baseUrl()}/e2e/harness/index.html`);
    await page.evaluate((f) => (window as any).__harness.open(`/fixtures/${f}`), file);
    return;
  }
  if (TARGET === "app-real") {
    await openAppReal(page, file, viewport);
    return;
  }
  // EpubStart 本体：浏览器里跑 Vite 开发服务器。Tauri IPC 由 tauri-mock 模拟（书架只有这一本书），
  // 书的资源由 book-server 从 fixture 提供。从书架点击打开，与真实用户路径一致。
  // 开发钩子 ?e2e=1 只在 DEV 构建挂出（src/stores/readerStore.ts 末尾）。
  const id = path.basename(file, ".epub");
  // 书资源：拦截 Windows 桌面版的 epub 根地址 http://epub.localhost/book/<id>/，从 fixture 取条目。
  // 应用的 normalizeEpubRequestUrl 只原样放行这个前缀，所以根地址必须用它。
  await page.route("http://epub.localhost/book/**", async (route) => {
    const u = new URL(route.request().url());
    const m = /^\/book\/([\w-]+)\/(.+)$/.exec(u.pathname);
    const entry = m ? await readBookEntry(m[1]!, decodeURIComponent(m[2]!)) : null;
    if (!entry) return route.fulfill({ status: 404 });
    return route.fulfill({
      status: 200,
      body: entry.body,
      contentType: entry.type,
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  });
  await installTauriMock(page, { books: [{ id, title: id }], bookBase: "http://epub.localhost" });
  await page.goto(`${baseUrl()}/?e2e=1`);
  // 卡片点击先打开书籍操作面板，再点“开始阅读”才进入阅读器
  await page.locator(".library-book-card", { hasText: id }).locator("button").first().click();
  await page.getByRole("button", { name: "开始阅读", exact: true }).click();
  await page.waitForFunction(() => Boolean((window as any).__EPUBSTART_E2E__?.rendition?.getContents?.().length));
}

export async function applySettings(page: Page, s: SettingsCase): Promise<void> {
  if (TARGET === "mock") return; // 模拟页没有可调设置
  if (TARGET === "harness") {
    await page.evaluate((x) => (window as any).__harness.applySettings(x), s);
    return;
  }
  // 必须走应用自己的设置入口（经 applyReadingSettings -> reflow.ts / preserveAndReflow），
  // 不能直接调 rendition.resize()，那正是 ARCHITECTURE.md 禁止的。
  // 以当前生效设置为底，只替换本用例关心的字段。
  const current = await page.evaluate(() => (window as any).__EPUBSTART_E2E__.readingSettings());
  await page.evaluate(
    ([cur, x]) =>
      (window as any).__EPUBSTART_E2E__.applySettings({
        ...cur,
        font_size_px: x.fontSizePx,
        spread: x.spread === "double" ? "always" : "none",
      }),
    [current, s] as const,
  );
}

/** 窗口缩放：交给应用的 resize 监听去触发重排（app-real 用裸 CDP 仿真，保持当前 DPR） */
export async function resizeViewport(page: Page, width: number, height: number): Promise<void> {
  if (TARGET === "app-real") {
    await emulateViewport(page, { width, height, dpr: emulatedDpr.get(page) ?? 1 });
    return;
  }
  await page.setViewportSize({ width, height });
}
