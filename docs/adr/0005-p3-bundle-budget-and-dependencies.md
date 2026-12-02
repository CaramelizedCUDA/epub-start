# ADR 0005：P3 产物包体预算修订、分阶段依赖白名单与测试语料门禁

- 日期：2026-10-16（2026-12-02 经两轮审查修订并由用户正式批准）
- 状态：已接受（Accepted — 2026-12-02 批准；正式解锁 P3.1 TXT 零新增依赖实施，后续各阶段依赖与预算按本表逐段审批）
- 范围：P3.0 `audit-android-release.mjs` / `release-baselines` 预算拆分策略、分阶段依赖审批矩阵、UnRAR/GPL-3.0 合规红线与多格式验收语料前置
- 相关规范：[ROADMAP.md](../../ROADMAP.md)、[CONVENTIONS.md](../../CONVENTIONS.md)、[SECURITY.md](../../SECURITY.md)、[docs/VERIFICATION.md](../VERIFICATION.md)、[LICENSE](../../LICENSE)

> [!NOTE]
> 本 ADR 已于 2026-12-02 获用户正式批准，正式解锁 **P3.1 TXT**（0 新增前端依赖、0 新增 Rust crate）。P3.2–P3.5 的预算基线升级（`schemaVersion: 2`）与新增依赖仍须在进入对应阶段时逐项核准并同步写入 [CONVENTIONS.md](../../CONVENTIONS.md) 唯一白名单。

## 背景

根据当前基线与 2026-10-16 实测数据，现有单一包体预算门禁与 P3 多格式路线存在直接冲突：

1. **现有单一 `distBytes` 门禁已被 EPUB v0.2.0 触及，且与 P3 懒加载机制冲突**：
   - `release-baselines/android-arm64-release.json`（`schemaVersion: 1`，记录于 2026-08-22 B2 阶段）规定：`apkBytes <= 40 MiB`、`rustNativeBytes <= 30 MiB`、`distBytes <= 2 MiB (2,097,152 B)`，以及全部 5 项分项相对基线增幅 `relativeGrowthPercent <= 10%`。
   - 2026-11-19 发布 v0.2.0 时经用户批准，已将 `schemaVersion: 1` 的 `distBytes` 基线由 `595,644 B`（原 `+10%` 上限 `655,208 B`）刷新至 `666,877 B`（纸与墨重构 + 2B 死代码清理后，仅为 `2 MiB` 绝对上限的 `31.8%`），四项上限维持不变；APK 与打包 `.so` 远低于限制。
   - 但 `scripts/audit-android-release.mjs:489` 仍将整个 `dist/` 目录所有文件求和为单一 `distBytes`。即便 P3.3 将 `pdfjs-dist`（实测 `pdf.min.mjs` 448 KB + `pdf.worker.min.mjs` 1,235 KB ≈ **1.7 MB min**，另加按需 wasm 94–458 KB）做成动态 `import()` 懒加载、**零进入 EPUB 首屏**，其产物文件依然落盘在 `dist/assets/` 内，必然同时击穿现行 `+10%`（相对 `666,877 B` 约 `733.6 KB`）与 `2 MiB` 上限。
2. **P3.3 PDF 存在旧设备 WebView 79 语法与性能硬风险**：项目保留较低配置/旧系统代表设备（黑鲨 SKW-A0，Android 9 / WebView **79.0.3945.116**，见 `BACKEND_AUDIT.md:234`），这也是 `vite.config.ts` 固定 `build.target="es2019"` 的直接原因（`BACKEND_AUDIT.md:256`）。`pdfjs-dist` v6 为现代 ESM-only 构建，在 WebView 79 的兼容性（是否必须使用 `legacy` 构建）与 200–400 页 PDF 实机内存占用均未实测。
3. **P3.4 CBR 存在 `GPL-3.0-only` 许可证红线**：本仓库已于 v0.1.0 正式采用 `GPL-3.0-only`（[LICENSE](../../LICENSE)）。RARLAB 官方 UnRAR 许可附带「不得用于重建 RAR 压缩算法 / 不得使软件具备创建 RAR 能力」的使用限制，与 GPL-3.0 第 6/7 条「不得附加额外限制」存在严重许可证冲突风险（此前研究报告初稿称其「与 GPL-3.0 无冲突」的判断需按法律条文修正）。
4. **多格式测试语料缺失**：当前本地语料目录 `测试文档存放处/` 包含 39 本 EPUB、3 个 TXT（`6.txt`、第五卷、外传）与 1 个多 TXT ZIP（`1-4+外传.zip`），但**尚无任何 PDF、CBZ 或 CBR 真实样本**。

## 决策

### 1. 预算门禁升级：`release-baselines` Schema v2 拆分「首屏核心」与「按需格式块」

保持既有 3 项硬上限不变（arm64 release APK ≤ **40 MiB**、Rust 原生库 ≤ **30 MiB**、可重建运行时缓存合计 ≤ **896 MiB / 1 GiB**），但在 P3 引入任何新格式前端 chunk 前，将 `scripts/audit-android-release.mjs` 与 `release-baselines/android-arm64-release.json` 升级至 `schemaVersion: 2`，把前端 `dist` 拆分为两层独立门禁：

| 指标 | 统计口径 | 建议绝对上限 | 相对基线增幅门禁 | 目的 |
| --- | --- | --- | --- | --- |
| **`coreDistBytes`**（首屏与 EPUB 核心） | `dist/index.html` + 入口 JS/CSS + EPUB 既有核心块（排除显式声明的 P3 懒加载格式 chunk/worker/wasm） | **≤ 1.0 MiB**（远严于旧 2 MiB，锁死首屏不膨胀） | **≤ +10%**（相对 v0.2.0 核准后的核心基线） | 确保引入 TXT/CBZ/PDF 绝不拖慢 EPUB 启动与首屏加载 |
| **`lazyFormatDistBytes`**（按需格式块） | 仅在打开对应格式时动态 `import()` 的格式 chunk、Worker 与 wasm 资产（逐格式列明细：`pdf` / `cbr` 等） | **≤ 3.5 MiB**（未压缩 raw；实测进 APK 经 ZIP 压缩后约 0.8–1.2 MiB，仍须同时满足 APK ≤ 40 MiB） | 每次引入新格式须在基线 JSON 显式登记该格式分项上限，常规提交相对该格式基线 **≤ +10%** | 允许经批准的懒加载格式库落地，同时防止无节制膨胀 |
| **`apkBytes` / `aabBytes` / `rustNativeBytes` / `packagedNativeBytes`** | 保持现有全量统计与 ELF/ABI/禁止载荷审计不变 | APK ≤ **40 MiB**；Rust `.so` ≤ **30 MiB** | 常规提交 **≤ +10%**；每个新格式阶段首次合入可随人工批准刷新对应基线并记录原因 | 守住最终分发包体总天花板 |

- **前置门禁**：`audit-android-release.mjs` 必须验证 Vite manifest 或静态引用关系，确认归类为 `lazyFormatDistBytes` 的文件**未被 `index.html` 静态 `<script>`/`<link rel="modulepreload">` 提前拉入首屏**，防止借「懒加载分类」绕过 `coreDistBytes` 门禁。
- **不自动放宽**：v0.2.0 EPUB 收尾阶段仍维持 `schemaVersion: 1`；只有在 P3.3（或首个需引入前端新依赖的阶段）获批时，才同步提交 `schemaVersion: 2` 变更与 [ROADMAP.md](../../ROADMAP.md) / [SECURITY.md](../../SECURITY.md) 更新。

### 2. 分阶段依赖白名单规划（全部待人工批准，当前均未入白名单）

严格遵守 [CONVENTIONS.md](../../CONVENTIONS.md) 唯一白名单制度，各阶段依赖引入按需审批、逐个解锁：

| 阶段 | 格式 | 规划新增前端依赖 | 规划新增 Rust 依赖 | 解锁前置与审批门禁 |
| --- | --- | --- | --- | --- |
| **P3.1** | **TXT** | **0**（零依赖 BOM 优先 + 全流严格 UTF-8 含终态 flush + 原生 `TextDecoder('gb18030'\|'big5'\|'shift_jis')` + 单书持久化编码覆写；仅当补充真实 GBK/Big5/Shift-JIS 语料后自动误判率不可接受时，单独提案 `chardet` ~170 KB 或 Rust `chardetng`） | **0**（桌面单实例锁亦使用 Rust 标准库 `File::try_lock()`，零新增 crate） | ADR 0002/0003 批准 + V6 外键安全迁移与满载保活/回滚测试 + 补齐真实 GBK/Big5/Shift-JIS 语料 |
| **P3.2** | **CBZ / 纯图片 ZIP** | **0**（锁定 ADR 0004 路线 1：Rust `ResourceProvider` 按页提供图片，**不采用** JS `DecompressionStream` 或 `@zip.js/zip.js` 439 KB） | **0 新增 crate**（需人工批准更新 `CONVENTIONS.md:107`，将既有 `zip` crate 使用范围从 EPUB 扩展至 CBZ 并抽离共享预算/`name_raw()` 辅助模块；仅在需展示 Windows GBK 中文文件名时评审 `encoding_rs`） | P3.1 完成 + CBZ 真实样本语料 + 专项 ZIP/图片解码安全测试 |
| **P3.3** | **PDF** | **`pdfjs-dist`**（动态 `import()`；静态同源 Worker，禁止 `blob:`；经 `PDFDataRangeTransport` 消除无 Range 首包；须实测标准构建 vs `legacy` 构建在黑鲨 Android 9 / WebView 79 上的兼容性；**禁用 `quickjs-eval` 路径**；若使用可选 WASM 编解码器须在壳 CSP 最小追加 `'wasm-unsafe-eval'`） | **0**（若因 `ChunkedStream` 全长 backing store 导致低端机内存不达标，另立原生/混合方案如 Android `PdfRenderer` 评审） | **生死硬门禁**：在真实旧设备（黑鲨 Android 9 / WebView 79）与主流设备（荣耀 Android 15）按「文件全长 backing store + 渲染缓冲」真实账本完成 200 页数字 PDF + 30–50 MB 扫描 PDF 实机内存基准测试 + `schemaVersion: 2` 预算批准 + `CONVENTIONS.md` 白名单更新 |
| **P3.4** | **CBR** | **严禁引入 JS7z（7-Zip WASM）**（含 `GPL-3.0-only` 不兼容的 unRAR 限制条款，且多线程需 COOP/COEP 会破坏 `asset://` 封面） | **严禁引入 RARLAB UnRAR / `unrar-android` / 7-Zip RAR 编解码器**；主选 `libarchive`（`BSD-2-Clause`），观察纯 Rust `rars`（`Apache-2.0`） | **硬门禁**：CBZ 与 PDF 稳定后重新评估；仅允许 `GPL-3.0-only` 兼容的净室只读实现 + 全 ABI `.so` 体积审计；允许经产品评审维持 `FORMAT_NOT_SUPPORTED:` |
| **P3.5** | **通用 ZIP 分发包** | **0** | **0 新增 crate**（批准既有 `zip` crate 用于受控单层外层分发解包，配合 `name_raw()` 解码与 `__MACOSX`/`._*` 过滤） | P3.1–P3.3 目标处理器与受管理原件生命周期稳定 + 外层 ZIP 专项安全测试（嵌套/符号链接/路径穿越/大小写重名/加密/取消清理） |

- **既有引擎维持不变**：`epubjs 0.3.93` 继续保留，不在 P3 顺带替换（风险与迁移面已由 `epubstart-e2e/HANDOVER.md` 与多格式研究报告共同确认）。

### 3. P3.4 CBR 与 `GPL-3.0-only` 许可证合规红线（Probe C 实证核验）

经核查本仓库根目录 [LICENSE](../../LICENSE)、[NOTICE](../../NOTICE) 第 6 行与 [README.md](../../README.md) 第 50 行，本项目采用 **`GPL-3.0-only`**。Probe C 逐条比对许可证后确认，`.yan/research/多格式支持研究报告.md` 第 60 行关于 UnRAR「与 GPL-3.0 无冲突」的表述**在法律上不成立**，必须按本节红线更正：

1. **精确冲突条款**：
   - RARLAB UnRAR 许可禁止使用源码「重建专有 RAR 压缩算法（*must not be used to re-create the RAR compression algorithm*）」或开发 RAR 创建程序；
   - **GPL-3.0 §7** 仅允许 6 类极窄的附加条款 `(a)–(f)`，并将任何使用领域或衍生功能限制归类为 **§10** 禁止的「附加限制（further restrictions）」；**§5(c)** 与 **§6** 要求整个组合作品及对应源码按 GPL-3.0 许可；**§12（No Surrender of Others' Freedom）** 禁止在存在冲突条件时分发该组合作品。
   - FSF、Debian（DFSG 归入 `non-free`）与 Fedora（拒绝收录）均明确判定 UnRAR 许可**非自由且与 GPL-3.0 严格不兼容**。
2. **关键双重影响（同步封禁 JS7z / 7-Zip RAR）**：
   - **7-Zip 的 RAR/RAR5 编解码器（`CPP/7zip/Compress/Rar*`）及其 Emscripten 移植 JS7z（7-Zip 25.01 WASM）采用「GNU LGPL + unRAR restriction」许可**，携带完全相同的 GPL-3.0 不兼容限制条款。
   - 因此，**无论是原生 `unrar`/`unrar-android` `.so`、Rust `unrar` crate，还是前端 `JS7z` WASM，均不得进入 `GPL-3.0-only` 版本的发行产物**。
3. **P3.4 CBR 的 `GPL-3.0-only` 合规备选矩阵**：

| 候选方案 | 许可证 | 与 `GPL-3.0-only` 兼容？ | 技术评估与取舍 |
| --- | --- | --- | --- |
| **P3.0–P3.3 暂缓 CBR（当前决策）** | — | 完全合规 | `BookFormat::Cbr` 保持 `FORMAT_NOT_SUPPORTED:`，在能力声明与文档中收敛承诺 |
| **`libarchive`（P3.4 主选合规方案）** | `BSD-2-Clause` | **兼容** | 净室只读实现，支持 RAR4/RAR5，拒绝加密 RAR5（契合 [ROADMAP.md](../../ROADMAP.md) 第 248 行）；固实 RAR5 仅顺序读取（随机跳页偏慢），极少数 RAR5 过滤器不支持；成本为 Windows/Linux/Android NDK 跨平台 C 构建与 `.so` 体积审计（须守住 30/40 MiB 上限） |
| **`rars`（纯 Rust 观察项）** | `Apache-2.0` | **兼容** | 净室纯 Rust 实现（RAR4/RAR5/RAR7），无 C/NDK 跨编译负担；目前 `0.12.x` 尚年轻，待成熟与 fuzz 审计后再评审 |
| `unar` / `XADMaster` | `LGPL-2.1+` | 兼容 | 依赖 Objective-C / GNUstep 运行时，在 Tauri Windows/Android 上工程不可行，**淘汰** |
| RARLAB UnRAR / `unrar-android` / 7-Zip RAR / **JS7z** | UnRAR / LGPL+unRAR 限制 | **不兼容（禁止）** | 违反 GPL-3.0 §5(c)/§6/§7/§10/§12，**永久禁止进入发行产物** |

### 4. 多格式验收语料前置清单（禁止用 EPUB 证据外推新格式）

按 [ROADMAP.md](../../ROADMAP.md) 第 203 行，每个格式进入实现前须在本地忽略目录 `测试文档存放处/` 备齐最小代表语料（不入 Git 仓库）：

| 格式 | 当前本地语料现状（经 Probe A/B 实测核查） | 进入该阶段前需补齐的代表样本 |
| --- | --- | --- |
| **EPUB** | 已具备（`测试文档存放处/epub/` 39 本，含多目录结构、SVG 插图、合集 30.9 MB） | 维持现状（仅缺用户原样本 issue #3） |
| **TXT（P3.1）** | **9 个真实 TXT**（`测试文档存放处/txt/` 3 个独立文件 + `1-4+外传.zip` 内 6 个真实 TXT；另有 6 个 `__MACOSX/._*` 垃圾条目）：实测 **7 个无 BOM UTF-8 + 2 个实为 UTF-16LE+BOM 却标名 `utf-8.txt`**；**0 个真实 GBK/GB18030、Big5 或 Shift-JIS 样本** | 必补：1 个超大 TXT（10–20 MB，验证流式与内存）、真实无 BOM GBK/GB18030 网文样本、真实 Big5（台港）与 Shift-JIS（日文）样本、含截断/损坏字节异常样本 |
| **CBZ（P3.2）** | **0 个样本（缺失）** | 准备：标准 `.cbz`（自然排序页码、跨页双图、封面单页）、纯图片 `.zip`、含非 UTF-8 文件名与损坏图片条目的异常样本、超大分辨率单图边界样本 |
| **PDF（P3.3）** | **0 个样本（缺失）** | 准备：1 本 150–300 页数字版带目录/文本层 PDF（含 CJK 字体）、1 本 200–400 页 30–50 MB 扫描版无文本层 PDF（用于黑鲨 Android 9 WebView 79 实机基准）、1 个含 PDF 内嵌 JS/畸形对象的安全测试样本 |
| **CBR（P3.4）** | **0 个样本（缺失）** | 若决定实施：RAR4 与 RAR5 漫画样本各 1 个、加密 RAR 拒绝测试样本 1 个 |
| **ZIP 分发包（P3.5）** | **已有 1 个真实样本**：`测试文档存放处/txt/1-4+外传.zip` | 补充：单本 EPUB 包装 ZIP、图片+书籍混杂歧义 ZIP、两层嵌套/路径穿越/大小写重名/加密恶意安全测试 ZIP |

## 后果

- **正向**：EPUB 首屏包体被独立锁死在 `coreDistBytes` 门禁下，不被 P3 懒加载格式拖累；`pdfjs-dist` 在合入前有明确的旧设备（WebView 79）实机否决权；提前拦截了 UnRAR 与 `GPL-3.0-only` 的许可证违规风险；各格式验收样本缺口透明可见。
- **约束**：P3.3 解锁前必须改造 `scripts/audit-android-release.mjs` 至 `schemaVersion: 2` 并校验首屏静态引用隔离；P3.2/P3.3 开工前需人工补齐本地测试语料并显式签署对应依赖审批。
- **用户签批决策（2026-12-02 已生效）**：(1) 采纳 `schemaVersion: 2` 拆分 `coreDistBytes` 与 `lazyFormatDistBytes` 的预算模型；(2) 确认 P3.4 CBR 在 `GPL-3.0-only` 红线下永久排斥 RARLAB UnRAR 及 7-Zip/JS7z RAR 编解码器（仅允许 GPL 兼容实现或维持 `FORMAT_NOT_SUPPORTED:`）。
