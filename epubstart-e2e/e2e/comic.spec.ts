import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures.ts";
import { baseUrl, invokeReal, listRealBooks, openFixture, openRealBookshelf, TARGET } from "./adapter.ts";
import { installTauriMock, readUnhandledIpcCommands } from "./app/tauri-mock.ts";

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function setFullscreenValues(page: Page): Promise<unknown[]> {
  return page.evaluate(() => {
    const calls = ((window as any).__E2E_IPC_CALLS__ ?? []) as Array<{ cmd: string; args: { value?: unknown } }>;
    return calls
      .filter((call) => call.cmd === "plugin:window|set_fullscreen")
      .map((call) => call.args.value);
  });
}

async function isWindowFullscreen(page: Page): Promise<boolean> {
  return invokeReal<boolean>(page, "plugin:window|is_fullscreen");
}

async function setWindowFullscreen(page: Page, value: boolean): Promise<void> {
  await invokeReal<void>(page, "plugin:window|set_fullscreen", { value });
}

test.afterEach(async ({ page }) => {
  if (TARGET !== "app") return;
  const unhandled = await readUnhandledIpcCommands(page);
  expect(unhandled, `Tauri mock 缺少 IPC handler：${unhandled.join(", ")}`).toEqual([]);
});

test.describe("漫画阅读器全屏（app mock）", () => {
  test.skip(TARGET !== "app", "仅 app 目标");
  test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });

  test("点击全屏发出 plugin:window|set_fullscreen true，再点发出 false", async ({ page }) => {
    const id = "comic-fullscreen";
    await page.route("http://epub.localhost/book/**", async (route) => {
      if (route.request().url().endsWith("/page-1.png")) {
        return route.fulfill({ status: 200, contentType: "image/png", body: PNG_1PX });
      }
      return route.fulfill({ status: 404, body: "" });
    });
    await installTauriMock(page, {
      books: [{ id, title: id, format: "cbz" }],
      bookBase: "http://epub.localhost",
    });
    await page.goto(`${baseUrl()}/?e2e=1`);
    await page.locator(".library-book-card", { hasText: id }).locator("button").first().click();
    await page.getByRole("button", { name: "开始阅读", exact: true }).click();
    await expect(page.getByRole("navigation", { name: "阅读工具" }).getByText("Comic Chapter")).toBeVisible();

    const button = page.locator('[data-reader-tool="fullscreen"]');
    await expect(button).toBeVisible();
    await button.click();
    await expect.poll(() => setFullscreenValues(page)).toEqual([true]);
    await expect(button).toHaveAttribute("aria-pressed", "true");

    await button.click();
    await expect.poll(() => setFullscreenValues(page)).toEqual([true, false]);
    await expect(button).toHaveAttribute("aria-pressed", "false");
  });
});

test.describe("漫画阅读器（app-real 真实后端）", () => {
  test.skip(TARGET !== "app-real", "仅 app-real 目标");
  test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });

  test.afterEach(async ({ page }) => {
    const fullscreen = await isWindowFullscreen(page).catch(() => false);
    if (fullscreen) await setWindowFullscreen(page, false);
    expect(await isWindowFullscreen(page), "用例结束时窗口必须恢复非全屏").toBe(false);
  });

  test("CBZ 夹具在书架显示真实封面", async ({ page }) => {
    await openRealBookshelf(page);
    const books = await listRealBooks(page);
    const book = books.find((item) => item.title === "Comic Fullscreen" && item.format === "cbz");
    expect(book, "书架应有 CBZ 夹具 Comic Fullscreen").toBeTruthy();
    expect(book?.cover_cache_path, "CBZ 导入应写入封面缓存").toBeTruthy();

    const card = page.locator(".library-book-card", { hasText: "Comic Fullscreen" }).first();
    await expect(card).toBeVisible();
    const cover = card.locator(".library-shelf-cover img");
    await expect(cover, "书架应渲染 CBZ 封面 <img>（而不是 onError 回退为文字）").toHaveCount(1);
    await expect
      .poll(
        () =>
          cover.evaluate((element) => {
            const img = element as HTMLImageElement;
            return { complete: img.complete, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight };
          }),
        { message: "封面应经 asset 协议真实加载为 48x64 夹具图" },
      )
      .toEqual({ complete: true, naturalWidth: 48, naturalHeight: 64 });
  });

  test("真实窗口全屏开/关并在结束时恢复非全屏", async ({ page }) => {
    await openFixture(page, "comic-fullscreen.cbz", { width: 1280, height: 800, dpr: 1 });
    expect(await isWindowFullscreen(page), "初始窗口应非全屏").toBe(false);

    const button = page.locator('[data-reader-tool="fullscreen"]');
    await expect(button).toBeVisible();
    await expect(button).toHaveAttribute("aria-pressed", "false");

    await button.click();
    await expect.poll(() => isWindowFullscreen(page), { message: "点击全屏后真实窗口应进入全屏" }).toBe(true);
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(button).toHaveAttribute("aria-label", "退出全屏");

    await button.click();
    await expect.poll(() => isWindowFullscreen(page), { message: "再次点击后真实窗口应退出全屏" }).toBe(false);
    await expect(button).toHaveAttribute("aria-pressed", "false");
    await expect(button).toHaveAttribute("aria-label", "全屏");
  });
});
