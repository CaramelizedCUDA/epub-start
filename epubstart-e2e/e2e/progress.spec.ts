// 阅读进度端到端：真实 Rust 后端 + 真实 SQLite（app-real）。
// 隔离设计：每个用例使用独立夹具书（progress-epub / comic-progress），书 id 由真实 DB 生成；
// 只通过真实 UI 翻页、关闭、重开，并用真实 IPC get_reading_progress 读取落库结果。

import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures.ts";
import {
  invokeReal,
  listRealBooks,
  openFixture,
  openRealBookFromShelf,
  TARGET,
  waitForRealReaderReady,
} from "./adapter.ts";
import { advance, installWalker, readCurrent } from "./walk.ts";
import { signature } from "./types.ts";

const DESKTOP_VP = { width: 1280, height: 800, dpr: 1 } as const;

interface ReadingProgressRow {
  book_id: string;
  location_kind?: string | null;
  location_version?: number | null;
  location_payload?: string | null;
  content_revision?: string | null;
  progression: number | null;
  updated_at: number;
}

interface ComicOutlineRow {
  content_revision: string;
  reading_direction: string;
  page_layout: string;
  pages: Array<{ index: number; key: string; chapter_index: number; entry_crc32: number | null }>;
}

async function readProgress(page: Page, bookId: string): Promise<ReadingProgressRow | null> {
  return invokeReal<ReadingProgressRow | null>(page, "get_reading_progress", { bookId });
}

async function expectComicAt(
  page: Page,
  outline: ComicOutlineRow,
  index: number,
): Promise<void> {
  const total = outline.pages.length;
  const expected = outline.pages[index];
  if (!expected) throw new Error(`漫画夹具缺少第 ${index} 页`);
  await expect(page.locator("[data-reader-page]")).toHaveText(`${index + 1} / ${total}`);
  await expect
    .poll(
      () =>
        page.locator('img[src*="/book/"]').first().evaluate((element, expectedKey) => {
          const img = element as HTMLImageElement;
          const pathname = decodeURIComponent(new URL(img.src).pathname);
          return {
            loaded: img.complete && img.naturalWidth === 48 && img.naturalHeight === 64,
            key: pathname.endsWith(expectedKey),
          };
        }, expected.key),
      { message: `漫画应实际显示第 ${index + 1} 页（${expected.key}）` },
    )
    .toEqual({ loaded: true, key: true });
}

test.describe("阅读进度持久化（app-real 真实 SQLite）", () => {
  test.skip(TARGET !== "app-real", "仅 app-real 目标");
  test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });

  test("EPUB 翻页节流/关闭 flush 落库，关闭重开恢复真实位置", async ({ page }) => {
    const bookTitle = "Progress EPUB";
    await installWalker(page);
    await openFixture(page, "progress-epub.epub", DESKTOP_VP);

    const books = await listRealBooks(page);
    const book = books.find((item) => item.title === bookTitle && item.format === "epub");
    if (!book) throw new Error(`书架找不到独立 EPUB 进度夹具《${bookTitle}》`);
    const bookId = book.id;

    const initial = await readCurrent(page);
    await advance(page, 2);
    const mid = await readCurrent(page);
    expect(signature(mid), "advance 后应离开初始页").not.toBe(signature(initial));
    expect(mid.cfi).not.toBe("");

    // 路径一：3 秒节流，等待 save_reading_location 真正写入 SQLite。
    await expect
      .poll(async () => (await readProgress(page, bookId))?.location_payload ?? null, {
        timeout: 15_000,
        message: "翻页后 save_reading_location 应经 3 秒节流落库",
      })
      .toBe(mid.cfi);

    // 先显示真实阅读工具，随后再翻一页并立即真实关闭，走卸载 flush。
    await page.mouse.click(640, 400);
    await expect(page.locator("[data-reader-back]")).toBeVisible();
    await advance(page, 4);
    const beforeClose = await readCurrent(page);
    expect(signature(beforeClose), "关闭前应位于新的一页").not.toBe(signature(mid));
    expect(beforeClose.cfi).not.toBe("");

    const closedAt = Date.now();
    await page.locator("[data-reader-back]").click();
    await expect(page.locator(".library-book-card", { hasText: bookTitle }).first()).toBeVisible();

    // 路径二：真实关闭 ReaderHost 触发 close() -> flushPendingProgress()。
    await expect
      .poll(async () => (await readProgress(page, bookId))?.location_payload ?? null, {
        timeout: 15_000,
        message: "真实关闭阅读器时 flush 应把最新页 CFI 写入 SQLite",
      })
      .toBe(beforeClose.cfi);
    const closeFlushMs = Date.now() - closedAt;

    const stored = await readProgress(page, bookId);
    expect(stored?.location_payload).toBe(beforeClose.cfi);
    expect(stored?.location_kind).toBe("epub_cfi");
    expect(stored?.location_version).toBe(1);
    // EPUB 现在也带内容版本：open_book 算出的 epub:<sha256> 随位置一起落库。
    expect(stored?.content_revision ?? "").toMatch(/^epub:[0-9a-f]{64}$/);
    expect(stored?.progression ?? 0).toBeGreaterThan(0);

    // 从书架重新打开：应用先读真实 SQLite，再恢复到保存的位置。
    await openRealBookFromShelf(page, bookTitle);
    await waitForRealReaderReady(page, bookTitle, "epub");
    const restored = await readCurrent(page);
    expect(signature(restored), "重开后 UI 实际渲染页应与关闭前一致").toBe(signature(beforeClose));
    expect(restored.href).toBe(beforeClose.href);
    expect(restored.first).toBe(beforeClose.first);
    expect(restored.cfi).toBe(beforeClose.cfi);

    const afterReopen = await readProgress(page, bookId);
    expect(afterReopen?.location_payload).toBe(beforeClose.cfi);
    expect(afterReopen?.content_revision).toBe(stored?.content_revision);
    // 便于排查的上下文（不影响断言）
    test.info().annotations.push({
      type: "progress-evidence",
      description: `epub throttleCfi=${mid.cfi} closedCfi=${beforeClose.cfi} closeFlushMs=${closeFlushMs}`,
    });
  });

  test("CBZ fixed_page 翻页落库，关闭重开恢复页索引与页图", async ({ page }) => {
    const bookTitle = "Comic Progress";
    await openFixture(page, "comic-progress.cbz", DESKTOP_VP);

    const books = await listRealBooks(page);
    const book = books.find((item) => item.title === bookTitle && item.format === "cbz");
    if (!book) throw new Error(`书架找不到独立 CBZ 进度夹具《${bookTitle}》`);
    const bookId = book.id;
    const outline = await invokeReal<ComicOutlineRow>(page, "get_comic_outline", { bookId });
    expect(outline.pages.length).toBe(5);
    await expectComicAt(page, outline, 0);

    const nav = page.locator('[data-reader-navigation]');
    const nextButton = nav.getByRole("button", { name: "下一页" });
    await nextButton.click();
    await expect(page.locator("[data-reader-page]")).toHaveText("2 / 5");
    await nextButton.click();
    await expectComicAt(page, outline, 2);

    // 翻到第 3 页（索引 2）后立即关闭，验证真实关闭 flush 写入 fixed_page。
    await page.locator("[data-reader-back]").click();
    await expect(page.locator(".library-book-card", { hasText: bookTitle }).first()).toBeVisible();

    const third = outline.pages[2]!;
    const expectedPayload = {
      page_index: 2,
      page_key: third.key,
      entry_crc32: third.entry_crc32,
      zoom: null,
      viewport_x: null,
      viewport_y: null,
    };
    await expect
      .poll(
        async () => {
          const progress = await readProgress(page, bookId);
          if (!progress) return null;
          let payload: unknown = null;
          try {
            payload = progress.location_payload ? JSON.parse(progress.location_payload) : null;
          } catch {
            payload = progress.location_payload;
          }
          return {
            location_kind: progress.location_kind,
            location_version: progress.location_version,
            content_revision: progress.content_revision,
            progression: progress.progression,
            payload,
          };
        },
        { timeout: 15_000, message: "关闭后 save_reading_location 应把 fixed_page 写入 SQLite" },
      )
      .toEqual({
        location_kind: "fixed_page",
        location_version: 1,
        content_revision: outline.content_revision,
        progression: 2 / (outline.pages.length - 1),
        payload: expectedPayload,
      });

    // 重开：ComicReader 经 get_reading_progress 恢复 exact 页索引 2。
    await openRealBookFromShelf(page, bookTitle);
    await waitForRealReaderReady(page, bookTitle, "cbz");
    await expectComicAt(page, outline, 2);
    await expect(page.locator("[data-reader-page]")).toHaveAttribute(
      "aria-label",
      `当前章节第 3 页，共 ${outline.pages.length} 页`,
    );

    const afterReopen = await readProgress(page, bookId);
    expect(afterReopen?.location_kind).toBe("fixed_page");
    expect(JSON.parse(afterReopen?.location_payload ?? "null")).toEqual(expectedPayload);
  });
});
