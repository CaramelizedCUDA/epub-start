# 02 · 多格式渲染技术分析：EPUB / PDF / CBZ / CBR / TXT / FB2（2026-10-16）

范围：本项目 React 18 + TS + Vite 前端跑在两个壳——Tauri 2（系统 WebView：Windows=WebView2/Chromium，Linux=WebKitGTK，macOS=WebKit）与 Android Profile APK（系统 WebView，当前验证实测 124.0.6367.219）。现有 EPUB 引擎 epubjs 0.3.93。本文只回答"每个格式在这个技术栈里怎么渲染最合理"，不替代 P3.0 架构评审；实施顺序沿用 ROADMAP 的 P3.1 TXT → P3.2 CBZ → P3.3 PDF → P3.4 CBR。文中体积均为 npm/制品实测原始大小（未压缩），标注"推断"处未经本环境实测。

## 1) EPUB（现状：epubjs 0.3.93）

**兼容性**：epubjs 是纯 JS + DOM（iframe/shadow 页面 + CSS 多栏分页），不依赖服务端；在 WebView2 与 Android WebView（均 Chromium）中可用。本项目已用四项验证过的修复（重排队列、安全区同步等）证明可在项目约束下工作。已知坑：
- 分页走 CSS multi-column：慢、部分 CSS 行为不合预期（foliate-js 作者对同源引擎的公开评价，epubjs 同样适用）；双页首个文本行等精确取景在我们这一侧是自研算法，与库无关。
- 大 EPUB：JSZip 经整文件 ArrayBuffer 解压（主线程，50MB+ 书开书会卡）；`loadLocations()`（CFI→全书百分比预计算）对大书是 O(页数) 级重活，大书应禁用、维持章级比值进度（项目现方案已规避）。
- 安全：内容在 iframe 渲染，必须 CSP 封锁书内脚本（foliate-js README 对同类库有正式警告）。现有壳应补 CSP。
- 上游状态：npm 主线 `epubjs` 最新版 0.3.93（2022-02 发布，4 年半未发新版）；futurepress/epub.js 仓库未归档（最后 push 2026-03）但 500+ open issues、社区（jellyfin-web 讨论文 #8278）普遍按已弃维对待。替代选项：
  - `@intity/epub-js`（0.3.103，2026-09-26 发布，活跃；但作者承认对核心渲染做了重构、"API 破坏性变更"，且运行时依赖带 jsdom/marked 等，`browser` 入口是 498KB 的 webpack 一体包）→ 半 drop-in，迁移成本+不确定性高。
  - `foliate-js`（Foliate 3 引擎，纯 JS、无硬依赖、模块化：epub/fb2/cbz/mobi/pdadapter 接口化，另含 Codable CFI 工具 `epubcfi.js`）→ 长期最优但官方声明"无稳定 API、随时可破坏变更、建议以 git submodule 引入"。
- 结论：**EPUB 不换引擎**。0.3.93 的坑已由我们自己的适配层吸收，替换回报不明而迁移面=整个已验收阅读层，违背"少量自动化、优先边界"。风险对冲：把 CFI/DOM 抽象薄封装，使 foliate-js 的 epubcfi 子模块将来可替换；若未来必须换，先 intity 过渡、后 foliate-js。

## 2) PDF：pdfjs-dist

**可行性**：纯 JS 前端流产品展示可用——业界大量生产案例；Android WebView + PDF.js 的混合阅读器是成熟路线（如 fajaranungas/pdfviewer 项目即"WebView + PDF.js 高性能混合"）。无需双壳各自原生渲染（那会破坏单前端架构且双倍维护）。

**体积（v6.4.299 实测）**：`pdf.min.mjs` 448KB + `pdf.worker.min.mjs` 1235KB ≈ **1.7MB（min）**，gzip 后推断约 0.5–0.7MB；另有按需 wasm 资源：jbig2 101KB、openjpeg 245KB、qcms 94KB、quickjs-eval 458KB（只在解析到对应编码/JPEG2000/PDF 内嵌 JS 时才加载）。ESM-only（v4 起），Vite 需按官方指南配 worker；Worker 不可用时 fake-worker 回退会回到主线程。

**大 PDF 内存/性能上限（关键工程点）**：pdfjs 流式解析、按需渲染，本身不要求整本进内存（xref/对象图 + 当前页资源）；压力来自：① 整文件 ArrayBuffer 一次性读入（Android 大扫描件要改用 File.slice 分块喂 `getDocument({data 起})`/URL 流）② 已渲染页 canvas 不释放（必须翻走即 `canvas.cleanup()`/移出缓存）③ 大图解码爆堆（`maxImagePixels`、视口倍数封顶）④ 旧内存机上数百页扫描书会 OOM——推断 100–300 页常规数字版无问题，400+ 页扫描件属"真机未验"区。建议：只渲染 可视±1 屏、缩放上限、翻页回收缓存；沙箱/脚本执行（quickjs 路径）默认禁用，与本项目"不执行书内脚本"一致。

结论：**纯前端流**；`pdfjs-dist` 动态 import（开 PDF 才拉 ~1.7MB chunk），不进 EPUB 首屏。

## 3) CBZ / CBR 漫画：按页图片

**CBZ（=ZIP）**：最小依赖路径（推断但也按推荐项目评审该路径）：自写 zip 中央目录解析（~200 行：EOCD→central dir→定位条目）+ `File.slice(start,end)` 取页 + `DecompressionStream('deflate-raw'/'deflate')` 解压缩——**零新增依赖**（DecompressionStream 为 Chromium 标配；WebKitGTK 支持情况需真机/WebKit 版本验证，未核实）。次选 zip.js（`@zip.js/zip.js` 2.23.0 实测 dist 439KB，零依赖，支持 File 随机访问，foliate-js 官方选型，gzip 推断 ~110–140KB）；再切 pako/fflate 方案（fflate 全库 90KB）只适合 jszip 这类全流程。另：若 P3.0 选了 foliate-js，其 `comic-book.js` 直接吃"loader 接口"（zip.js 实现），等于半个现成。
渲染固定页模式：单个 `<img>/<canvas>` 按页翻页 + 适宽/连续滚动双模式即可，图片本体浏览器解，无内核风险。

**CBR（=RAR）**：纯 JS 现实选项只有一条——**JS7z**（7-Zip 25.01 Emscripten 移植，Emscripten 系，含 RAR/RAR5 解码，多线程、免依赖，实测说明：**约 550KB gzip / 450KB brotli**，处理 2GiB 以上归档）。两个坑：① 多线程版需要 `SharedArrayBuffer` → 页面要带 Cross-Origin Isolation（COOP/COEP）响应头；WebView 内嵌页的头注入能力（Tauri/Profile 壳）未核实，无 COOP/COEP 可降单线程构建（慢一些）；② 550KB gzip 的静态资产+worker 与"少依赖"纪律正面冲突（即使不算 npm 依赖，也是体积依赖）。`rar6js`、`7zip.js`（纯 JS）npm registry 均 404/无此包——纯 JS RAR 解压器**未找到**可用物。替代路线：桌面 Rust 侧 `unrar` 系 crate 解包后喂给前端（Rust 侧已有网络；但 RAR 官方许可禁止修改/衍生分发，需法务核对，推断低风险但**未核实**）；Android 侧加 .so 解码则引入本项目首个原生依赖包。
结论：CBZ 纯前端零/微依赖可解决；**CBR 二选一——接受 JS7z 的 ~450KB brotli + COOP/COEP 工程问题，或把 CBR 后置（P3.4 本就压轴）等生态/评审**。合规性提示：RAR 解压器许可（7-Zip UnRAR/JS7z 系）需按 THIRD_PARTY_NOTICES 登记。

## 4) TXT：纯前端流式重排，零依赖可行

最简做法：`File.arrayBuffer()` → 前 4–8KB 探测（BOM、典型字节模式）→ `new TextDecoder('utf-8', {fatal:true})` 严格解码：过→UTF-8；不过→大概率中文旧编码，用**浏览器原生 `TextDecoder('gb18030')`**（WhatWG Encoding 标准含 gb18030/gbk 标签；第三方指南称现代浏览器均可用，Chromium 系确认可用，**未核实**的最小支持版本需一次性 build 内自测断言 `new TextDecoder('gb18030')` 可构造）。纯 ASCII 两路同果；GBK/GB18030 混排边界由 gb18030 超集覆盖；分块流式解码必须开 `stream:true` 否则跨块汉字坏死。自动识别库（若不用探测法）：RoNow `chardet` 2.2.0（npm 制品 ~170KB，零依赖，自研 CJK 分析，浏览器用）或 `jschardet` 4.0.0（min 1.14MB，含查表，gzip 后推断 300–500KB）——**首推探测法零依赖**，错误率高时再上 chardet（+~20–30KB gzip，未核实）。重排/分页：HTML 包体 `<pre-wrap>`→ 转段落（空行/CRLF 规整）→ 与 FB2 共用现有可重排管线；位置存"文本锚点"（ROADMAP/DATABASE 已规划，不复用 CFI）。大文件：全量解码成 JS 字符串可控（20MB TXT ≈ 10–20MB UTF-16，推断普通机可行，超大文件用按需切段+增量渲染，真机未验）。

## 5) FB2：最低成本路径

FB2 是 UTF-8 XML 容器：前端 `decode→DOMParser`（原生，零依赖）→ 遍历 `<body>/<section>/<p>`，映射 `<emphasis>/<p>/<subtitle>/<a>` 到现有 CSS 类/标签 → 按 section 切块喂**与 TXT 同一条**可重排管线（或合成单文档按章节分页）。无 CFI 则按 ROADMAP 归"文本锚点"类。参考实现：foliate-js 的 `fb2.js`（纯 JS 无硬依赖），实现时直接对照即可。坑：个别文件带 BOM/错标 UTF-16（同 TXT 解码层兜底）；嵌套 section→嵌套 heading 层级别丢；footnote 元素可选先忽略。成本：**≈新增一个解析器（推断 1–2 天）+ 0 新依赖**。

## 总表

| 格式 | 推荐实现 | 新增依赖 | 体积量级（实测 min/raw） | 主要坑 | 与"少依赖"冲突 |
|---|---|---|---|---|---|
| EPUB | 维持 epubjs 0.3.93 + 自研适配层 | 0（现 epub.min 219KB + jszip 95KB 已含） | — | 上游停滞、CSS columns 性能、大书开书卡、CSP 必补 | 无；换引擎才冲突 |
| PDF | 纯前端 pdfjs-dist（动态 import） | pdfjs-dist | 448KB + 1235KB worker；按需 wasm 94–458KB | ESM/worker 配置、canvas 不回收爆内存、大扫描件真机未验 | 最大单体引入（懒加载缓解） |
| CBZ | 自写 zip 目录 + DecompressionStream（零依赖）或 zip.js | 0 或 @zip.js/zip.js | 0 / 439KB raw | DecompressionStream 在 WebKitGTK 未核实 | 无/轻 |
| CBR | JS7z wasm 或后置 | JS7z（静态资产） | ~450KB brotli | 需 COOP/COEP（未核实壳能力）、wasm 资产、许可登记 | **正面冲突**（建议生态里后置，P3.4 本就压轴） |
| TXT | 前端探测 + TextDecoder 流式 | 0（可选 chardet） | 0 / +170KB 级 | 边界跨块、GBK/GB18030 区分靠 gb18030 超集 | 无 |
| FB2 | DOMParser + 现有重排管线 | 0 | 0 | 编码兜底、footnote、层级 | 无 |

## 来源
- epubjs 弃维讨论与替代评估：https://github.com/jellyfin/jellyfin-web/discussions/8278
- epubjs 主线版本：npm registry `epubjs`（latest 0.3.93，2022-02-16）；仓库 https://github.com/futurepress/epub.js（pushed_at 2026-03）
- @intity/epub-js（活跃 fork，API 重构说明、browser 入口构建）：https://registry.npmjs.org/@intity/epub-js ；https://intity.github.io/epub-js/
- foliate-js（格式支持/无硬依赖/zip.js random access/CSP 警告/paginator 用同款 CSS columns）：https://github.com/johnfactotum/foliate-js
- pdfjs-dist 文件与 wasm 资产实测：jsDelivr file tree of `pdfjs-dist@6.4.299`（data.jsdelivr.com）；v6 API/worker 指南 https://deepwiki.com/mozilla/pdfjs-dist/6-2-advanced-configuration ；Android WebView+PDF.js 混合案例 https://github.com/fajaranugrah/pdfviewer ；大 PDF canvas 存活讨论 https://github.com/mozilla/pdf.js/discussions/21423
- JS7z（7-Zip 25.01 wasm，~550KB gzip/450KB brotli，RAR 解码，多线程/COOP-COEP 要求）：https://github.com/GMH-Code/JS7z ；演示站 https://7z.m-h.org.uk/
- zip.js（random access File）：https://github.com/gildas-lormeau/zip.js
- TextDecoder/编码标签（gb18030）：https://developer.mozilla.org/en-US/docs/Web/API/TextDecoder ；https://mojoauth.com/dev-guides/gb-18030-encoding--javascript-in-browser
- chardet / jschardet 体积与状态：npm registry（chardet 2.2.0、jschardet 4.0.0，jsDelivr file tree）
- Tauri WebView 版本策略（Android=系统 WebView，不捆绑）：https://v2.tauri.app/reference/webview-versions/

## 未核实/推断清单
- `rar6js`、`7zip.js`、`cfi-ranges`、`epubcfi`（独立 npm 包）registry 404；任务书所述"cfi-ranges / @nicolo-ribaudo 系"未找到对应产物，仅记录为"未核实"；CFI 工具面只有 epubjs 内置与 foliate-js 的 epubcfi.js。
- GB18030 各内核最小支持版本、DecompressionStream('deflate-raw') 在 WebKitGTK 的支持、COOP/COEP 能否注入到 Tauri/Profile WebView 内嵌页、pdfjs 大扫描件真机内存上限、chardet gzip 后体积、JS7z 单线程构建在 RAR5 上的速度差额——均需在 P3.0/P3.x 开工时做一次性探针验证。
- 所有"推断"数字为按 raw 体积与同类经验估算，开工前用 `vite build`/esbuild 实测替代。
