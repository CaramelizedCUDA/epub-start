// 按目标切换的 Playwright test fixture：
//   app-real 通过 connectOverCDP 接管启动脚本拉起的真实应用页面（WebView2），不自建 browser/context/page；
//   其他目标保持 Playwright 默认行为。所有 spec 统一从这里导入 test/expect。

import { test as base, expect, chromium } from "@playwright/test";

const isAppReal = process.env.E2E_TARGET === "app-real";

const cdpTest = base.extend({
  browser: [
    async ({}, use) => {
      const cdpUrl = process.env.E2E_CDP_URL ?? "http://127.0.0.1:9222";
      const browser = await chromium.connectOverCDP(cdpUrl);
      try {
        await use(browser);
      } finally {
        // 只结束 Playwright 侧连接；应用进程由 scripts/e2e-app-real.mjs 收尾
        await browser.close().catch(() => undefined);
      }
    },
    { scope: "worker" },
  ],
  context: async ({ browser }, use) => {
    const context = browser.contexts()[0];
    if (!context) throw new Error("connectOverCDP 后没有可用的 browser context");
    await use(context);
  },
  page: async ({ context }, use) => {
    // connectOverCDP 返回后页面 URL 可能还没刷新到 devUrl；hooks/test.use 会提前解析 page fixture，
    // 不能立刻回退到 pages[0]（那可能是 about:blank，不带 Tauri 初始化脚本）。
    const deadline = Date.now() + 30_000;
    let page = context.pages().find((candidate) => candidate.url().startsWith("http://localhost:1420"));
    while (!page && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      page = context.pages().find((candidate) => candidate.url().startsWith("http://localhost:1420"));
    }
    if (!page) throw new Error("connectOverCDP 后没有找到真实应用页面（http://localhost:1420）");
    await use(page);
  },
});

export const test = (isAppReal ? cdpTest : base) as typeof base;
export { expect };
