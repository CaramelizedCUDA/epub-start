// 主线程响应性回归（app-real 真实后端）：长耗时 command 必须离开 Tauri 主线程。
//
// 判定方式说明：WebView2 渲染进程的 requestAnimationFrame 不受 Rust 主线程阻塞影响——
// 基线实测主线程被 import_book 占住 ~1.7s 时 rAF 最大帧间隔仅 ~12ms。
// 真正能观测主线程冻结的是“并发短同步 IPC”：测试期间每 8ms 调用纯内存同步命令
// cancel_search_index（不碰 SQLite/文件，任务不存在时立即返回错误），记录往返延迟。
// 修复前主线程被同步 command 阻塞，心跳延迟会接近整个 command 耗时；修复后心跳仍在数毫秒内返回。
// 同步往返延迟断言阈值取 100ms：改后实测 ~6ms，基线实测 ~1689ms，两侧都有充足余量。

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures.ts";
import { ROOT, TARGET } from "./adapter.ts";

const HEARTBEAT_INTERVAL_MS = 8;
const MAX_HEARTBEAT_LATENCY_MS = 100;
// 确保被测 command 的阻塞窗口足够长，心跳确实与长耗时 command 重叠。
const MIN_COMMAND_DURATION_MS = 300;
const MIN_HEARTBEAT_COUNT = 10;
const SLOW_EPUB_COVER_MIB = 1;
const SLOW_EPUB_EXTRA_ENTRIES = 4900;
const LARGE_TXT_MIB = 64;

let CRC_TABLE: Uint32Array | null = null;
function crc32(buf: Buffer): number {
  let table = CRC_TABLE;
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    CRC_TABLE = table;
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntryInput {
  name: string;
  data: Buffer;
  deflate?: boolean;
}

function zipMixed(entries: ZipEntryInput[]): Buffer {
  const out: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const method = e.deflate ? 8 : 0;
    const payload = e.deflate ? zlib.deflateRawSync(e.data, { level: 6 }) : e.data;
    const crc = crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(payload.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    out.push(lh, name, payload);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(payload.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + payload.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...out, cd, end]);
}

function makeSlowCover(mib: number): Buffer {
  const size = mib * 1024 * 1024;
  const buf = Buffer.alloc(size, 0);
  let state = 0x12345678;
  for (let i = 0; i < size; i += 64) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    buf[i] = state >>> 24;
  }
  return buf;
}

// 构造一个合法但解析成本明显偏高的 EPUB：大量 manifest 条目 + 大封面（导入时被解析并抽入封面缓存）。
function makeSlowEpub(coverMib: number, extraEntries: number): Buffer {
  const cover = makeSlowCover(coverMib);
  const xhtml = (title: string, body: string) =>
    '<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n' +
    '<html xmlns="http://www.w3.org/1999/xhtml" lang="zh-CN"><head><meta charset="utf-8"/>' +
    `<title>${title}</title></head><body>${body}</body></html>\n`;
  const extraItems: string[] = [];
  const extraFiles: ZipEntryInput[] = [];
  for (let i = 0; i < extraEntries; i++) {
    const id = `x${i}`;
    const href = `extra/${id}.txt`;
    extraItems.push(`<item id="${id}" href="${href}" media-type="text/plain"/>`);
    extraFiles.push({ name: `OEBPS/${href}`, data: Buffer.from(`extra ${i}`, "utf8") });
  }
  const opf =
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    '<dc:identifier id="uid">urn:uuid:main-thread-probe</dc:identifier>' +
    "<dc:title>Main Thread Probe</dc:title><dc:language>zh-CN</dc:language>" +
    "</metadata><manifest>" +
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' +
    '<item id="c1" href="ch01.xhtml" media-type="application/xhtml+xml"/>' +
    '<item id="cover-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>' +
    extraItems.join("") +
    '</manifest><spine><itemref idref="c1"/></spine></package>\n';
  return zipMixed([
    { name: "mimetype", data: Buffer.from("application/epub+zip", "utf8") },
    {
      name: "META-INF/container.xml",
      data: Buffer.from(
        '<?xml version="1.0" encoding="utf-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>\n',
        "utf8",
      ),
    },
    { name: "OEBPS/content.opf", data: Buffer.from(opf, "utf8"), deflate: true },
    {
      name: "OEBPS/nav.xhtml",
      data: Buffer.from(xhtml("目录", '<nav><ol><li><a href="ch01.xhtml">第 1 章</a></li></ol></nav>'), "utf8"),
      deflate: true,
    },
    {
      name: "OEBPS/ch01.xhtml",
      data: Buffer.from(xhtml("第 1 章", "<h1>第 1 章</h1><p>main thread probe body</p>"), "utf8"),
      deflate: true,
    },
    ...extraFiles,
    { name: "OEBPS/images/cover.png", data: cover, deflate: true },
  ]);
}

interface HeartbeatProbeResult {
  elapsedMs: number;
  rafFrameCount: number;
  rafMaxGapMs: number;
  heartbeatCount: number;
  heartbeatMaxLatencyMs: number;
  heartbeatMaxGapMs: number;
  result: unknown;
  error: string | null;
}

async function measureCommand(
  page: Page,
  cmd: string,
  args: unknown,
  heartbeatTaskId: string,
): Promise<HeartbeatProbeResult> {
  return page.evaluate(
    async ({ cmd, args, heartbeatEveryMs, heartbeatTaskId }) => {
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
        }
      ).__TAURI_INTERNALS__;
      if (!internals) throw new Error("__TAURI_INTERNALS__ 不存在");
      const rafGaps: number[] = [];
      let rafLast = 0;
      let measuring = false;
      let running = true;
      const tick = (now: number) => {
        if (measuring && rafLast) rafGaps.push(now - rafLast);
        rafLast = now;
        if (running) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);

      const heartbeats: Array<{ latency: number; gap: number }> = [];
      let hbLast = 0;
      const hbTimer = window.setInterval(() => {
        if (!measuring) return;
        const start = performance.now();
        const gap = hbLast ? start - hbLast : 0;
        hbLast = start;
        void internals
          .invoke("cancel_search_index", { taskId: heartbeatTaskId })
          .catch(() => undefined)
          .finally(() => {
            if (measuring) heartbeats.push({ latency: performance.now() - start, gap });
          });
      }, heartbeatEveryMs);

      // 先让页面和 IPC 通道稳定，再开始测量。
      await new Promise((resolve) => setTimeout(resolve, 200));
      measuring = true;
      rafLast = performance.now();
      hbLast = performance.now();
      const startedAt = performance.now();
      let result: unknown = null;
      let error: string | null = null;
      try {
        result = await internals.invoke(cmd, args);
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      const elapsedMs = performance.now() - startedAt;
      // 覆盖 command 结束后紧邻的调度，避免漏掉尾巴上的阻塞。
      await new Promise((resolve) => setTimeout(resolve, 200));
      measuring = false;
      running = false;
      window.clearInterval(hbTimer);
      const max = (values: number[]) => (values.length ? Math.max(...values) : 0);
      return {
        elapsedMs,
        rafFrameCount: rafGaps.length,
        rafMaxGapMs: max(rafGaps),
        heartbeatCount: heartbeats.length,
        heartbeatMaxLatencyMs: max(heartbeats.map((h) => h.latency)),
        heartbeatMaxGapMs: max(heartbeats.map((h) => h.gap)),
        result,
        error,
      };
    },
    { cmd, args, heartbeatEveryMs: HEARTBEAT_INTERVAL_MS, heartbeatTaskId },
  );
}

function expectMainThreadResponsive(label: string, measured: HeartbeatProbeResult): void {
  test.info().annotations.push({
    type: "main-thread-evidence",
    description:
      `${label} elapsedMs=${measured.elapsedMs.toFixed(1)} heartbeatCount=${measured.heartbeatCount} ` +
      `heartbeatMaxLatencyMs=${measured.heartbeatMaxLatencyMs.toFixed(1)} ` +
      `heartbeatMaxGapMs=${measured.heartbeatMaxGapMs.toFixed(1)} rafMaxGapMs=${measured.rafMaxGapMs.toFixed(1)}`,
  });
  expect(measured.error, `${label} 不应失败`).toBeNull();
  expect(measured.elapsedMs, `${label} 需达到最短阻塞窗口`).toBeGreaterThanOrEqual(MIN_COMMAND_DURATION_MS);
  expect(measured.heartbeatCount, `${label} 需采到足够心跳样本`).toBeGreaterThanOrEqual(MIN_HEARTBEAT_COUNT);
  expect(
    measured.heartbeatMaxLatencyMs,
    `${label} 期间主线程被阻塞：同步 IPC 心跳最大往返延迟 ${measured.heartbeatMaxLatencyMs.toFixed(1)}ms 超过 ${MAX_HEARTBEAT_LATENCY_MS}ms`,
  ).toBeLessThan(MAX_HEARTBEAT_LATENCY_MS);
}

async function waitForRealBackend(page: Page): Promise<void> {
  await page.waitForLoadState("load").catch(() => undefined);
  await page.waitForFunction(
    () => Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__),
    undefined,
    { timeout: 30_000 },
  );
  await page.waitForTimeout(300);
}

const DATA_DIR = path.join(ROOT, ".app-data", "app-real");

test.describe("主线程响应性（app-real 真实后端）", () => {
  test.skip(TARGET !== "app-real", "仅 app-real 目标");
  test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  test.setTimeout(300_000);

  test("长耗时 EPUB 导入期间主线程心跳保持响应", async ({ page }) => {
    await waitForRealBackend(page);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const epubPath = path.join(DATA_DIR, "main-thread-probe.epub");
    fs.writeFileSync(epubPath, makeSlowEpub(SLOW_EPUB_COVER_MIB, SLOW_EPUB_EXTRA_ENTRIES));

    const measured = await measureCommand(
      page,
      "import_book",
      { source: { source_locator: epubPath, source_kind: "desktop_path" } },
      "probe-import-book-heartbeat",
    );
    expectMainThreadResponsive("import_book", measured);
    const book = measured.result as {
      title?: string;
      status?: string;
      cover_cache_path?: string | null;
      file_size_bytes?: number;
    };
    expect(book.title).toBe("Main Thread Probe");
    expect(book.status).toBe("available");
    expect(book.cover_cache_path).toBeTruthy();
    expect(book.file_size_bytes).toBeGreaterThan(0);
  });

  test("大 TXT 预检期间主线程心跳保持响应", async ({ page }) => {
    await waitForRealBackend(page);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const txtPath = path.join(DATA_DIR, "main-thread-probe-large.txt");
    fs.writeFileSync(txtPath, Buffer.alloc(LARGE_TXT_MIB * 1024 * 1024, "a"));

    const measured = await measureCommand(
      page,
      "inspect_import_sources",
      { sources: [{ source_locator: txtPath, source_kind: "desktop_path" }] },
      "probe-inspect-sources-heartbeat",
    );
    expectMainThreadResponsive("inspect_import_sources", measured);
    const inspection = measured.result as {
      inspection_id?: string;
      candidates?: Array<{ importable?: boolean; detected_format?: string | null }>;
    };
    expect(inspection.inspection_id).toBeTruthy();
    expect(inspection.candidates?.length).toBeGreaterThan(0);
    expect(inspection.candidates?.[0]?.importable).toBe(true);
    expect(inspection.candidates?.[0]?.detected_format).toBe("txt");
  });
});
