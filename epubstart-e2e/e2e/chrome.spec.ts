// 工具卡几何：浮动的顶卡/底卡永远不得盖住正文视口。
// 正文留白由 index.css 的 --reader-chrome-top / --reader-chrome-bottom 固定预留，
// 与 ReaderChrome 的卡片几何（顶卡 16+68=84px、底卡 16+136=152px）联动。

import { test, expect } from "@playwright/test";
import { openFixture, TARGET } from "./adapter.ts";
import { readUnhandledIpcCommands } from "./app/tauri-mock.ts";

test.afterEach(async ({ page }) => {
  if (TARGET !== "app") return;
  const unhandled = await readUnhandledIpcCommands(page);
  expect(unhandled, `Tauri mock 缺少 IPC handler：${unhandled.join(", ")}`).toEqual([]);
});

interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

function overlapArea(a: Rect, b: Rect): number {
  const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return x * y;
}

async function measure(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const rectOf = (el: Element | null): Rect | null => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { top: b.top, bottom: b.bottom, left: b.left, right: b.right };
    };
    return {
      viewport: rectOf(document.querySelector("#epub-reader-viewport")),
      header: rectOf(document.querySelector("header")),
      navigation: rectOf(document.querySelector("[data-reader-navigation]")),
    };
  });
}

test.describe("阅读工具卡几何", () => {
  test.skip(TARGET !== "app", "仅 app 目标");
  test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });

  test("展开与收起状态都不压住正文视口", async ({ page }) => {
    await openFixture(page, "long-chapter.epub");

    // 收起状态：只有底部细条，也必须完整落在正文视口之外
    const collapsed = await measure(page);
    expect(collapsed.viewport, "缺少 #epub-reader-viewport").not.toBeNull();
    expect(collapsed.navigation, "收起态缺少 data-reader-navigation").not.toBeNull();
    expect(
      overlapArea(collapsed.viewport!, collapsed.navigation!),
      "收起态底条与正文视口相交",
    ).toBe(0);

    // 点收起态底条展开工具卡（iframe 内点击区由 MutationObserver 异步挂接，底条按钮是确定性的真实入口）
    await page.locator("button[data-reader-navigation]").click();
    await expect(page.locator("nav[data-reader-navigation]")).toBeVisible();

    const expanded = await measure(page);
    expect(expanded.header, "展开态缺少顶卡 header").not.toBeNull();
    expect(
      overlapArea(expanded.viewport!, expanded.header!),
      `顶卡压住正文：viewport ${JSON.stringify(expanded.viewport)} header ${JSON.stringify(expanded.header)}`,
    ).toBe(0);
    expect(
      overlapArea(expanded.viewport!, expanded.navigation!),
      `底卡压住正文：viewport ${JSON.stringify(expanded.viewport)} nav ${JSON.stringify(expanded.navigation)}`,
    ).toBe(0);

    // 1280×800 无安全区时文本列高度：800 − 84（顶卡）− 152（底卡）= 564
    const height = expanded.viewport!.bottom - expanded.viewport!.top;
    expect(height, "文本列高度小于 800−84−152").toBeGreaterThanOrEqual(564);
  });
});
