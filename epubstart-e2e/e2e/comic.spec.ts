import { expect, test, type Page } from "@playwright/test";
import { baseUrl, TARGET } from "./adapter.ts";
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

test.afterEach(async ({ page }) => {
  if (TARGET !== "app") return;
  const unhandled = await readUnhandledIpcCommands(page);
  expect(unhandled, `Tauri mock 缺少 IPC handler：${unhandled.join(", ")}`).toEqual([]);
});

test.describe("漫画阅读器全屏", () => {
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
