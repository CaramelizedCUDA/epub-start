# ADR 0004：资源流式/Range 供应、CBZ 解压选型、解码预算与 CSP 安全加固

- 日期：2026-10-16（2026-12-02 经两轮审查修订并由用户正式批准）
- 状态：已接受（Accepted — 2026-12-02 批准；解锁 P3.1 真 Range/流式供应与协议/壳 CSP 加固，CBZ/PDF 依赖按阶段门禁推进）
- 范围：P3.0 `ResourceProvider` 流式/Range 演进、图片/PDF 解码内存预算、ZIP 安全工具抽离、CBZ 解压路线对比与 WebView/协议 CSP 加固
- 相关规范：[ROADMAP.md](../../ROADMAP.md)、[ARCHITECTURE.md](../../ARCHITECTURE.md)、[SECURITY.md](../../SECURITY.md)、[IPC.md](../../IPC.md)、[CONVENTIONS.md](../../CONVENTIONS.md)

> [!NOTE]
> 本 ADR 已于 2026-12-02 获用户正式批准，解锁 P3.1 TXT 所需的真 Range/流式 `ResourceProvider` 及应用壳/协议响应级 CSP 加固。P3.2 CBZ（含 `zip` crate 使用范围扩展审批）与 P3.3 PDF（含实机内存生死门禁与 `pdfjs-dist` 白名单审批）仍按阶段门禁推进。

## 背景

代码审计揭示现有资源链与安全配置存在四处面向多格式的硬约束：

1. **伪 Range（先整条读入内存再切片）与 PDF 内存边界**：`src-tauri/src/formats/capabilities.rs:45-51` 的 `ResourceProvider::read_resource` 返回完整 `ResourceContent { body: Vec<u8>, mime: String }`；`src-tauri/src/protocol/mod.rs:26-38,101` 先将整条资源读入 `Vec<u8>`，再在 `serve_range` 中切片。对 EPUB 内数十 KB 的 XHTML 可接受，但面对 30–100 MB 的大型 PDF（若不改真 Range，Rust 侧一次请求即分配整本内存或撞 50 MiB 单条目上限）以及连续大尺寸漫画图页完全不可行。同时须实事求是区分**Rust/协议供应层内存**与 **PDF.js Worker 内部后备缓冲**——前者可通过真 Range 做到 O(chunk)，后者仍受 `pdf.js` 内部实现约束（见下文 §1 与 §2 实证修正）。
2. **ZIP 预算与 MIME 工具耦合在 EPUB 模块内**：ZIP bomb 防护常量（5,000 条目、2 MiB 控制文件、50 MiB 单条目、2 GiB 总解压、200:1 压缩比）与 `mime_for_path` 目前内联在 `src-tauri/src/formats/epub/mod.rs:80-88,826-945`。按 [SECURITY.md](../../SECURITY.md) 第 32 行要求，CBZ/图片 ZIP 与分发 ZIP 必须复用安全原则但**重新评估**专属预算（含单图尺寸/像素/解码内存），不得直接跨模块依赖 `formats::epub::*`。
3. **CBZ 解压路线二选一**：纯前端路线（自写 EOCD/中央目录 + `File.slice` + `DecompressionStream('deflate-raw')`，兜底 `@zip.js/zip.js` 439 KB）与 Rust 后端路线（复用已批准的 `zip` crate + `ResourceProvider` 经自定义协议按页提供图片）在跨平台兼容（Linux WebKitGTK）、包体、非 UTF-8 文件名与安全预算方面差异显著。
4. **CSP 与书内脚本防护需补齐深度防御**：`src-tauri/tauri.conf.json:24` 已为应用壳配置 `script-src 'self'`，但缺少显式 `object-src 'none'`、`base-uri 'none'` 与 `worker-src` 声明；`src-tauri/src/protocol/mod.rs` 响应尚未附加响应级 `Content-Security-Policy` 响应头（当前 EPUB iframe 隔离主要依赖 EPUB.js 内置 sandbox，见 [SECURITY.md](../../SECURITY.md) 第 145 行）；此外，P3.3 `pdfjs-dist` 需要独立 Worker 且必须禁用 PDF 内嵌脚本（quickjs/eval），P3.4 JS7z 多线程所需 COOP/COEP 响应头存在破坏现有自定义协议的风险。

## 决策

### 1. 真 Range / 流式 `ResourceProvider` 演进

在 P3 解锁后扩展 `src-tauri/src/formats/capabilities.rs` 与 `src-tauri/src/protocol/mod.rs`，保持 `protocol/` 零依赖 `formats::epub::*` 的单向原则：

1. **新增显式 Range 与元数据读取能力（严格区分供应层 O(chunk) 与 PDF.js Worker 内存现实）**：
   - `read_resource_meta(reader, entry_path) -> Result<ResourceMeta { total_len: u64, mime: String, supports_range: bool }, String>`
   - `read_resource_range(reader, entry_path, range: ByteRange, max_chunk_bytes: u64) -> Result<ResourceSlice, String>`
   - **Rust 供应层（PDF、TXT）**：直接对 `Box<dyn ReadSeek>` 执行 `seek(Start(start))` + `take(len)`，单次 Range 请求受上限约束（如 4–8 MiB），**Rust 端严格保持 O(chunk) 内存**；对 **TXT** 配合前端窗口化分段缓存，可实现**端到端 O(chunk)** 流式读取。
   - **PDF 受控启动路径（消除无 Range 首包整本拉取）**：经逐行核查 `pdf.js v6.4.299` `fetch_stream.js` 源码，PDF.js 默认 loader 的首次请求是**不带 `Range` 头的普通 GET**（用于探测总长与 Range 能力），直接传入主文档 URL 会触发全文件首包传输。因此 P3.3 **禁止**让 PDF.js 走默认无 Range GET 首包，必须先经元数据接口（`read_resource_meta` / `HEAD`）取得精确 `length`，再通过 **`PDFDataRangeTransport`** 配合 `disableAutoFetch: true`、`disableStream: true` 按 64–256 KB 分块驱动 Range 请求，确保渐进首屏启动且 Rust/IPC 侧永不出现整本缓冲峰值。
   - **PDF.js Worker 内存现实约束（2026-12-02 源码实证修正——撤销原「PDF 端到端 O(chunk) 内存」主张）**：经逐行核查 `pdf.js v6.4.299` `chunked_stream.js` 源码，其构造函数执行 `super(new Uint8Array(length), ...)`——**即使使用自定义 `PDFDataRangeTransport`，PDF.js Worker 仍会按 PDF 文件全长预分配一块 `Uint8Array` 后备缓冲**。Range 分块加载能缩短首屏时间、省带宽并保住 Rust 侧 O(chunk)，**但无法阻止 Worker 持有整本文件大小的 backing store**（例如 50 MB 扫描 PDF 在 Worker 至少常驻 50 MB，100 MB PDF 至少常驻 100 MB）。因此 PDF 的**受控启动路径**与 **Worker 内存预算**必须分开规定，并在 §2 预算表及 [ADR 0005](0005-p3-bundle-budget-and-dependencies.md) P3.3 旧设备基准中按「文件全长 backing store + 渲染缓冲」重算验收标准。
   - 对压缩归档格式（**EPUB、CBZ**）：单条目仍经 `Read::take(entry_limit)` 受控读取；对 `STORED`（未压缩）图片条目可直接支持零解压 `seek + take`，对 `DEFLATED` 条目受单图字节上限约束并在流式解压后返回。
2. **协议路由与取消/租约保护**：
   - 保持 `book_id -> SourceLease -> ActiveFormat -> ResourceProvider -> Response` 流转，租约在读取完成前保护缓存不被淘汰，每个并发请求使用独立 `Read + Seek` 句柄。
   - 对 PDF/TXT 主文档暴露受控资源端点（例如复用现有 `epub://` / `http://epub.localhost/book/{book_id}/...` 或在 P3.0 审批中统一逻辑路径 `book/{book_id}/source`、`book/{book_id}/page/{index}`），保持相同的路径规范化、来源脱敏、CORS 白名单与 HTTP 状态码映射（400/403/404/413/416/422/501/500）。
   - 切换书籍或快速翻页时，前端通过 `AbortController` 取消过期页面/Range 请求；Rust 端分段读取受单次 chunk 上限约束，避免慢连接或超大读请求阻塞线程池。

### 2. 固定页面渲染与解码内存预算（CBZ / PDF）

针对 Android WebView 多进程内存模型（低端机 OOM 风险），确立硬性前端与后端联合预算：

| 预算维度 | 规划约束 | 适用格式 | 说明 |
| --- | --- | --- | --- |
| **PDF Worker 全长后备缓冲** | 实证约束：`pdf.js` `ChunkedStream` 按 `new Uint8Array(length)` 预分配文件全长后备缓冲；PDF 总内存账本 = **文件全长 backing store + 渲染/解码缓冲**（仅 Rust/IPC 供应层为 O(chunk)） | PDF | P3.3 须在低端目标机按此真实账本实测 30–50 MB 扫描 PDF 峰值内存，评审单文件体积安全阈值；若实测 Web 方案 OOM 不可接受，转向原生/混合渲染（如 Android `PdfRenderer`） |
| **视口预加载窗口** | 仅保持当前可视页 `±1` 页渲染/解码（连续滚动模式严格虚拟化，视口外销毁 Canvas/释放 `blob:` URL） | PDF、CBZ、CBR | 防止快速翻页累积数十张高分辨率位图爆堆 |
| **Canvas 显式回收** | 离开窗口立即调用 `pdfPage.cleanup()`、将 `canvas.width = 0; canvas.height = 0` 并移除引用 | PDF | 缓解已知 pdf.js worker/canvas 不回收泄漏（pdf.js #20198） |
| **缩放与像素封顶** | 渲染倍率与 `maxImagePixels` 按设备 DPR 与可用内存封顶（如单页解码像素上限 ~16–25 MP，禁止无限放大导致 GPU 纹理 OOM） | PDF、CBZ、CBR | 单图超限或损坏时局部降级提示，不崩溃整本书 |
| **后端单条目与归档预算** | 抽离公共 `archive_budget` 模块（从 `formats/epub/mod.rs` 迁出），按格式独立参数化：CBZ/图片 ZIP 重新核定条目上限、单图字节上限（如 32–50 MiB）、总解压上限（2 GiB）与压缩比（200:1）；PDF 源文件受控流式读取，不套用 50 MiB 整条缓冲限制 | EPUB、CBZ、ZIP 分发包、PDF | 按 [SECURITY.md](../../SECURITY.md) 第 32 行要求独立评估，不盲抄 EPUB 限制 |
| **缓存总硬上限不变** | Android 来源缓存（256/512 MiB）、封面缓存（64/128 MiB）、搜索索引（256 MiB）合计 **896 MiB（≤ 1 GiB）** 保持冻结，不为多格式自动放宽 | 全部格式 | 超过硬上限返回 `BOOK_RESOURCE_LIMIT_EXCEEDED:` |

### 3. CBZ 解压架构选型：Rust `ResourceProvider` + `zip` crate vs 前端 `DecompressionStream`

对比两种零/低依赖路线：

| 维度 | 路线 1：Rust `ResourceProvider` + 现有 `zip` crate（推荐） | 路线 2：前端 EOCD/中央目录 + `File.slice` + `DecompressionStream` |
| --- | --- | --- |
| **新增依赖与 `dist` 体积** | **0 新增依赖、0 B 前端增量**（`zip` crate 已在白名单，只需 P3.2 审批放行其用于 CBZ，见 [CONVENTIONS.md](../../CONVENTIONS.md) 第 107 行） | 零依赖（但若 Linux WebKitGTK 不支持 `deflate-raw`，需退回 `@zip.js/zip.js` **+439 KB**） |
| **跨平台 WebView 一致性** | **100% 一致**（Windows WebView2 / Linux WebKitGTK / Android WebView 79–150 均只消费标准 `<img>` HTTP/协议流） | 强依赖旧 Android WebView 79 与 Linux WebKitGTK 对 `DecompressionStream('deflate-raw')` 支持（Chromium 80+ 才引入 `DecompressionStream` — **黑鲨 Android 9 / WebView 79 不支持**！） |
| **来源与安全模型契合度** | **完全契合** [ARCHITECTURE.md](../../ARCHITECTURE.md)：前端不接触主机文件或 `File` 对象，继续经 `book_id -> SourceLease -> ResourceProvider`，统一执行 ZIP bomb 预算、路径规范化与非 UTF-8（GBK/Shift-JIS）文件名解码 | 需先把整本 CBZ 或分片通过协议暴露给前端再由 JS 解析 ZIP，等于绕过 Rust 集中式安全预算与路径清洗 |

**决策锁定**：P3.2 CBZ **明确采用路线 1（Rust `ResourceProvider` + 现有 `zip` crate 按页提供受控图片响应）**，**不采纳**前端 JS 解压或 `@zip.js/zip.js`（439 KB）。同时，Probe B 直接核查代码发现两处必须在 P3.2/P3.1 同步消除的后端热点：
1. `src-tauri/src/formats/epub/mod.rs:41-58, 826-882` 当前在**每次**资源读取时都会重新 `ZipArchive::new`、执行 O(N) 的 `validate_archive_budget` 并线性扫描 `0..archive.len()`。P3.2 抽离共享 ZIP 预算/MIME/`name_raw()` 辅助模块时，应按活动 `SourceLease` 缓存已校验的归档目录索引与预算状态，使 CBZ 按条目索引达到 O(1) 定位。
2. 遵循 ADR 0003 与 Probe B 结论，Rust 解码 ZIP 文件名必须改读 `entry.name_raw()`（先严格 `std::str::from_utf8`，修复 `zip 0.6.6` 按 CP437 破坏 macOS 未置位 UTF-8 文件名的缺陷）；CBZ 页面 URL 优先按归档条目索引寻址，若需准确展示 Windows GBK 中文文件名则在 P3.2/P3.5 单独评审是否将 `encoding_rs` 加入白名单。

### 4. CSP 加固与 COOP/COEP 影响边界（Probe C 实证核验）

针对 [SECURITY.md](../../SECURITY.md) 第 64–75、94–96、145 行与 Probe C 源码/Chromium 156 实测结果，确立四项加固措施：

1. **应用壳 CSP 加固（`src-tauri/tauri.conf.json:24`）**：
   - 在现有 CSP 基础上显式补充 `object-src 'none'; base-uri 'none'; worker-src 'self'`；
   - 保持 `script-src 'self'`（严禁 `'unsafe-inline'`、`'unsafe-eval'`）；
   - **Static Worker 约束（Probe C 实测）**：`worker-src 'self'` 允许同源静态 Worker（`new Worker('/worker.js')` 通过），但会**拦截 `blob:` Worker**。因此 P3.3 的 `pdfjs-dist` Worker **必须通过 Vite `new URL(..., import.meta.url)` 产出同源静态资产**，不得走 `blob:` 回退；
   - **WASM 最小授权约束（Probe C 实测）**：在 `script-src 'self'` 下 `WebAssembly.compile()` 会报 `CompileError`；仅当 P3.3 实际启用 `pdfjs-dist` 可选 WASM 编解码器（`openjpeg`/`jbig2`/`qcms`）时，才最小范围追加 `'wasm-unsafe-eval'`（经实测允许 WASM 同时继续保持 JS `eval()` 报 `EvalError` 被拦截），**严禁开放 `'unsafe-eval'`**。
2. **协议响应级 CSP 加固（`src-tauri/src/protocol/mod.rs:102-117, 281-299`）**：
   - `protocol_response` 与 `serve_range` 当前仅输出 `Content-Type`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`、`Accept-Ranges: bytes` 与条件 `ACAO`，缺少 `Content-Security-Policy`；
   - 统一追加 `Content-Security-Policy: script-src 'none'; object-src 'none'; base-uri 'none'`，经 Chromium 156 实测在直接导航场景下可拦截外部与内联 `<script>`，与 EPUB.js `iframe.js:97,366` 现有的 `<iframe sandbox="allow-same-origin" srcdoc="...">`（不含 `allow-scripts`）形成双层防线。
3. **PDF 书内脚本禁用（P3.3）**：
   - 初始化 `pdfjs-dist` 时显式禁用 PDF 内嵌 JavaScript 与 eval 路径（`isEvalSupported: false`，不打包/不加载 `quickjs-eval` wasm），与项目「禁止执行任何书内脚本」红线一致。
4. **明确拒绝全局启用 COOP/COEP（Probe C 源码 + Chromium 156 实证）**：
   - 核查本仓库已锁定版本 **`tauri-2.11.5`** 源码证实：`src/protocol/tauri.rs:168` 与 `isolation.rs:59` 是唯二应用 `app.security.headers` 的位置；**内置 `src/protocol/asset.rs:13-226` 从不应用 `app.security.headers`，也从不发送 `Cross-Origin-Resource-Policy`**（仅在 L39 设置 `ACAO`）；同时前端全部 4 处封面 `<img>`（`ArchiveSearchPage.tsx:262`、`BookShelf.tsx:409`、`LibraryBookCover.tsx:22`、`ReadingInsights.tsx:289`）以无 `crossOrigin` 属性的 `no-cors` 模式加载 `convertFileSrc(...)`。
   - Chromium 156 实测在 `COOP: same-origin` + `COEP: require-corp` 下：无 CORP 且无 `crossOrigin` 的跨源 `asset`-like `<img>` 直接被拦截（`loaded: false, w: 0`，**立即破坏 100% 书架封面**）；EPUB `sandbox="allow-same-origin" srcdoc` iframe 内无 CORP 的跨源资源同样被拦截（`loaded: false, w: 0`）。此外 Android `http://tauri.localhost`（未启 `useHttpsScheme`）与旧 WebKitGTK 对跨源隔离亦存在兼容风险。
   - **决策**：**严禁启用全局 COOP/COEP**（也不为 P3.4 引入依赖 `SharedArrayBuffer` 的多线程 WASM 解压器）。

### 5. Probe B 与 Probe C 实测依据

#### 5.1 Probe B（真实 ZIP 随机访问对照与边界核验）

| 真实归档（`测试文档存放处/`） | 体积 | 条目（S/D） | 中央目录 / 峰值缓冲 | CD 解析（冷/热） | 最大条目提取（热 / 峰值缓冲） | CRC-32 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `txt/1-4+外传.zip` | 0.63 MiB | 14 (0/13) | 1.8 KB / 67.4 KB | 3.49 / **0.39 ms** | 382 KB DEFLATED：`4.19 ms`（Chromium `7.3 ms`）/ 542 KB | 100% OK |
| `epub/短篇 - 01.epub` | 0.03 MiB | 13 (1/12) | 0.9 KB / 36.0 KB | 1.13 / **0.42 ms** | 20 B STORED `0.18 ms`；16 KB JPG `0.55 ms` / 32 KB | 100% OK |
| `epub/1-297.epub` | 11.41 MiB | 323 (1/322) | 23.2 KB / 88.8 KB | 1.46 / **0.58 ms** | 538 KB DEFLATED：`3.98 ms` / 1.08 MB | 100% OK |
| `epub/お隣の天使様 11.5.epub` | 15.57 MiB | 162 (1/159) | 10.3 KB / 75.9 KB | 1.20 / **0.45 ms** | 932 KB JPG：`6.81 ms` / 1.86 MB | 100% OK |
| `epub/special book.epub` | 22.72 MiB | 137 (1/130) | 9.3 KB / 74.9 KB | 1.42 / **0.54 ms** | 892 KB JPG：`9.12 ms`（Chromium `6.9 ms`）/ 1.70 MB | 100% OK |
| `epub/1-8合集.epub` | 29.51 MiB | 442 (1/441) | 31.3 KB / 96.9 KB | 3.03 / **0.73 ms** | 866 KB JPG：`8.11 ms` / 1.71 MB | 100% OK |

实测暴露的关键边界：
- **非 UTF-8 / 未置位 UTF-8 文件名**：41 个真实归档中 14/14 个非 ASCII 条目均 `GPBF bit 11 = false`；`zip-0.6.6/src/read.rs:1063-1065` 默认走 `from_cp437()`，必须改用 `entry.name_raw()`。
- **LFH Extra 长度差异与 Data Descriptor（bit 3）**：合成样本（`cdExtraLen=0`, `lhExtraLen=16`）证实仅凭 CD 偏移切分数据会出错，必须读 30 B Local File Header；ZIP64 需完整解析扩展字段 `0x0001`。
- **`DecompressionStream('deflate-raw')` 无内置输出上限**：对 10 MiB 零字节炸弹（10.2 KB 压缩，`1027.7:1`）须手工在读取流中按 1 MiB 阈值中断（`4.69 ms`、超调 `16 KiB`），且仅在 Chromium 80+ / WebKitGTK 2.40–2.42+ 可用（不覆盖黑鲨 Android 9 / WebView 79）。
- **结论**：因渲染层本就不持有主机 `File` 句柄，经 Rust `ResourceProvider` + 现有 `zip` crate 直接按页流式响应 `<img src="...">` 在性能、安全预算一致性、跨 WebView 兼容性与零前端体积上全面胜出。

#### 5.2 Probe C（CSP 与 COOP/COEP 实测矩阵，Chromium `156.0.8078.4` + `tauri-2.11.5`）

| 验证项 | 实测结果 | 工程约束 |
| --- | --- | --- |
| 壳 CSP 新增 `object-src 'none'; base-uri 'none'; worker-src 'self'` | 同源 `/worker.js` **PASS**；`blob:` Worker **BLOCKED** | P3.3 `pdfjs-dist` Worker 必须作为同源静态资产打包 |
| 协议头 `Content-Security-Policy: script-src 'none'; object-src 'none'; base-uri 'none'` | 直接导航外链与内联 `<script>` 均 **BLOCKED** | P3.0 起在 `protocol/mod.rs` 响应中统一附加 |
| `script-src 'self'` 下 `WebAssembly.compile()` | 无 `'wasm-unsafe-eval'` 报 `CompileError`；加 `'wasm-unsafe-eval'` 后 WASM **OK** 且 JS `eval()` 仍 **BLOCKED** (`EvalError`) | 仅在 P3.3 确实需要 PDF 可选 WASM 编解码器时最小追加 `'wasm-unsafe-eval'` |
| `COOP: same-origin` + `COEP: require-corp` 对 `asset://` 封面与 EPUB `srcdoc` | 无 CORP 封面 `<img>` **BLOCKED (`w:0`)**；无 CORP EPUB `srcdoc` 图片 **BLOCKED (`w:0`)**；`tauri-2.11.5/src/protocol/asset.rs` 不发送 CORP | **永久拒绝全局 COOP/COEP** |

## 后果

- **正向**：大 TXT 获得端到端 O(chunk) 流式读取；大 PDF 在 Rust/IPC 供应层实现 O(chunk) 真 Range 分块与受控渐进启动（经 `PDFDataRangeTransport` 消除无 Range 首包），同时诚实记录 `pdf.js` Worker 全长 backing store 的真实内存账本；CBZ 走 Rust `ResourceProvider` 彻底规避旧 WebView 79 与 WebKitGTK 的 `DecompressionStream` 缺失风险，且不增加 439 KB 前端依赖；EPUB/PDF/CBZ 均处于「协议响应 CSP + iframe sandbox + 禁用书内 JS」多层纵深防御下。
- **约束**：P3.0 后 `formats/capabilities.rs` 需向后兼容地新增 Range 能力方法，并在 `formats/epub/mod.rs` 拆出共享 `archive_budget`/`mime` 工具模块（仅在 P3.2/P3.5 实际需要时抽离，遵守「不预建」原则）；P3.3 PDF 必须把低端设备在「文件全长 backing store + 渲染缓冲」下的实机内存表现作为 Web 方案的硬否决门禁。
- **用户签批决策（2026-12-02 已生效）**：确认 P3.2 CBZ 采纳「Rust `ResourceProvider` + 现有 `zip` crate」路线（P3.2 解锁时更新 `CONVENTIONS.md:107` 放行范围）。
