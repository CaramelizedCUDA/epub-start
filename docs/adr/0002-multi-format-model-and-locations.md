# ADR 0002：多格式阅读模型、能力矩阵与通用位置/设置 Schema

- 日期：2026-10-16（2026-12-02 经两轮审查修订并由用户正式批准）
- 状态：已接受（Accepted — 2026-12-02 批准；解锁 P3.1 TXT 实施，P3.2–P3.5 继续按各自阶段/依赖/语料门禁推进）
- 范围：P3.0 多格式架构评审（面向 P3.1 TXT、P3.2 CBZ、P3.3 PDF、P3.4 CBR 的统一阅读模型、数据库 V6 迁移与前端 Reader 适配边界）
- 相关规范：[ROADMAP.md](../../ROADMAP.md)、[DATABASE.md](../../DATABASE.md)、[IPC.md](../../IPC.md)、[ARCHITECTURE.md](../../ARCHITECTURE.md)、[CONTEXT.md](../../CONTEXT.md)

> [!NOTE]
> 本 ADR 已于 2026-12-02 获用户正式批准（已吸收两轮独立审查意见与全部用户决策），解锁 **P3.1 TXT** 实施及对应实时契约（V6 Schema / IPC / TypeScript 镜像）同步。P3.2 CBZ、P3.3 PDF、P3.4 CBR、P3.5 外层 ZIP 仍受 [ADR 0005](0005-p3-bundle-budget-and-dependencies.md) 各阶段前置门禁与依赖白名单约束，不随本批准提前解锁。

## 背景

EpubStart v0.1.0–v0.2.0 围绕单一格式 EPUB 冻结了后端契约（V1–V5 Schema 与 49 个 IPC Command）。现有设计中存在五处 EPUB 强耦合，若直接堆叠 TXT/CBZ/PDF/CBR，会污染既有契约或造成代码复制：

1. **阅读位置强绑 CFI**：`reading_progress.location_cfi` 仅承载 EPUB CFI，`notes` 以必填 `cfi_start`/`cfi_end` 定位，`search_documents` 假定 `spine_index`/`href`/`cfi`（[DATABASE.md](../../DATABASE.md)）。
2. **设置表强绑可重排排版**：`global_reading_settings` / `book_reading_settings`（V3/V4）只表达字号、行距、段距、首行缩进、列宽、flow/spread 等文本排版字段，无法表达固定页面的缩放、适宽/适高、单双页、连续纵向与阅读方向（LTR/RTL）。
3. **前端阅读器与 EPUB.js 紧耦合**：`src/App.tsx` 直接路由到 `<EpubReader>` 并传递 `epubRootUrl`；`src/stores/readerStore.ts` 直接持有 EPUB.js `Book`/`Rendition`/`TocItem` 与 CFI 导航方法；`NotesPanel.tsx` 直接消费 `useReaderStore`（架构现状见 P3.0 审计）。
4. **内容类别与文件格式混淆风险**：轻小说与漫画属于**内容类别（Content Category）**，PDF 可同时承载两者；扫描版 PDF 无可靠文本层，CBR 生态退潮需收敛承诺，不能在 UI 中通过散落的 `format === ...` 分支硬编码功能入口。
5. **TXT 中文及东亚编码复杂度**：[ROADMAP.md](../../ROADMAP.md) P3.1 明确要求评估 UTF-8、GBK、Big5、Shift-JIS、BOM 与错误编码处理，需要区分零依赖自动探测边界与手动/扩展解码兜底。

## 决策

### 1. 两类阅读模型与按文件声明的能力矩阵

严格区分 [CONTEXT.md](../../CONTEXT.md) 定义的**文件格式（Format）**、**内容类别（Content Category）**与**阅读模型（Reading Model）**：

| 阅读模型 | 文件格式 | 默认核心能力 | 按文件实际能力声明（不可假定） |
| --- | --- | --- | --- |
| **可重排文档（Reflowable）** | `epub`、`txt` | 字体、字号、行距、段距、缩进、边距、重排翻页/滚动、文本搜索 | EPUB 固定版式（`rendition:layout=pre-paginated`）排除重排排版基线；TXT 目录依赖章节标题启发式，缺失时诚实声明无目录 |
| **固定页面（Fixed Page）** | `pdf`、`cbz`、`cbr` | 稳定**页面（Page）**导航、缩放、适宽/适高、单页/双页/连续纵向、LTR/RTL、封面单页 | PDF 目录、文本搜索、文本选区与批注仅在文件具备可靠文本层时声明可用；扫描版 PDF 明确声明不支持文本搜索/批注且不承诺 OCR；`cbr` 仅作只读导入与降级支持，拒绝加密归档 |

能力声明必须区分三种语义，前端只消费能力模型而非散落判断 `format === ...`：
- **不支持（Unsupported）**：格式或该具体文件不具备该能力（如 CBZ 无文本搜索、扫描版 PDF 无文本层），UI 隐藏或禁用入口，后端返回稳定 `FORMAT_NOT_SUPPORTED:`，严禁返回空数组伪装支持。
- **解析失败（Failed）**：具备能力但文件损坏或超预算，返回稳定错误前缀并展示可操作反馈。
- **支持但无结果（Empty）**：真实执行解析后确实无目录或无命中，正常展示空状态。

> 遵循 [ROADMAP.md](../../ROADMAP.md) P3.0 原则：Rust 能力接口从现有 `MetadataProvider`、`ResourceProvider`、`SearchContentProvider`（`src-tauri/src/formats/capabilities.rs`）出发演进；页面列表、文本分段、目录等新能力接口**仅在对应格式获批实现时引入**，不预建空占位 trait。

### 2. 数据库 V6 追加迁移草案（不可改写 V1–V5）

V6 必须作为独立追加迁移（`BEGIN IMMEDIATE ... COMMIT/ROLLBACK`）实现，**严禁改写已发布迁移 V1–V5**，并保留全部既有 EPUB 数据 100% 可读。

#### 2.1 通用阅读位置模型（`reading_progress` 演进）

保持 `reading_progress.location_cfi` 专供 EPUB（非 EPUB 保持 `NULL`），保持 `progression REAL CHECK (0.0..=1.0)` 作为跨格式粗略进度比例，在 V6 追加显式类型化定位字段（或独立校验列）：

```sql
-- V6 草案（仅评审，不代表已批准实施）
ALTER TABLE reading_progress ADD COLUMN location_kind TEXT
  CHECK (location_kind IS NULL OR location_kind IN ('epub_cfi', 'txt_anchor', 'fixed_page'));
ALTER TABLE reading_progress ADD COLUMN location_version INTEGER
  CHECK (location_version IS NULL OR location_version >= 1);
ALTER TABLE reading_progress ADD COLUMN location_payload TEXT;
ALTER TABLE reading_progress ADD COLUMN content_revision TEXT;
```

关键约束与回填规则：
- **旧 EPUB 兼容回填**：V6 迁移中对已有 `location_cfi IS NOT NULL` 的 EPUB 行，可保持 `location_cfi` 原样，同步将 `location_kind = 'epub_cfi'`、`location_version = 1`，或由服务层读写双轨兼容；旧版 EPUB CFI 字段与数据零丢失。
- **按 `location_kind` 在 Rust 服务层强校验 `location_payload` JSON**（拒绝任意未定义通用 JSON）：
  - `epub_cfi` (v1)：与 `location_cfi` 同步，沿用最大 4,096 Unicode 字符约束。
  - `txt_anchor` (v1)：`{ "byte_offset": u64, "char_offset": u64, "chapter_index": u32 | null, "encoding": string, "prefix_snippet": string, "suffix_snippet": string, "snippet_hash": string }`；明确以归一化分段后的 UTF-8 字节/字符偏移为锚点，结合 `content_revision` 与恢复点前后文片段（prefix/suffix snippet）双重校验文件是否变更。
  - `fixed_page` (v1)：`{ "page_index": u32, "page_key": string | null, "entry_crc32": u32 | null, "zoom": f64 | null, "viewport_x": f64 | null, "viewport_y": f64 | null }`；`page_index` 为 0 基稳定页序，`page_key`（如 CBZ 规范化条目路径/条目索引或 PDF 页对象号）与 `entry_crc32`（ZIP/CBZ 目标条目 CRC-32）用于在增删页、重排或原地替换单张图页时检测漂移。
- **内容修订失效（`content_revision` — 必须覆盖被锚定正文，禁止仅凭文件大小与头部摘要判定）**：为彻底防止「文件等长且头部未变、但中段正文或中段图片已被外部替换」导致的静默误挂，按格式强制定义覆盖锚定内容的修订校验口径：
  - **TXT**：**全文件流式 SHA-256** + 当前生效 `encoding` 标签（按 Rust/Chromium `500+ MB/s` 吞吐，20 MiB 文件仅耗时约 `~40 ms`），并在恢复时二次比对 `txt_anchor` 内的 `prefix_snippet` / `suffix_snippet`；任何中段等长编辑或编码切换必然触发修订失配。
  - **CBZ / EPUB（ZIP 容器）**：**完整 Central Directory 摘要**——对归档全部有序条目的「规范化名称 + 未压缩大小 + 逐条目 CRC-32」计算 SHA-256（不解压任何图片即可在 `<1 ms` 内捕获归档中段任意页面/图像增删或等长替换），同时在锚点 payload 中校验目标条目的 `entry_crc32`。
  - **PDF**：导入/打开流式读取期间计算的**全文件流式 SHA-256** + 总页数校验（`page_count`），确保等长中段对象替换必然触发修订失配。
  - **失配处理**：`content_revision` 失配时严禁静默将旧精确位置或旧批注挂到新内容上；若存在可靠局部回退（如未损坏的 `page_key` + `entry_crc32` 或粗略 `progression`），以明确降级提示恢复，否则安全回到起始页并标记原精确锚点失效。

#### 2.2 按阅读模型拆分的设置表（不污染既有排版表）

保留 V3/V4 的 `global_reading_settings` 与 `book_reading_settings` 专用于**可重排文档（EPUB/TXT）**，在 V6 追加独立的**固定页面设置表**：

```sql
-- V6 草案：固定页面阅读设置（PDF / CBZ / CBR）
CREATE TABLE global_fixed_page_settings (
  singleton_id INTEGER PRIMARY KEY NOT NULL CHECK (singleton_id = 1),
  theme TEXT NOT NULL DEFAULT 'dark' CHECK (theme IN ('light', 'sepia', 'dark')),
  fit_mode TEXT NOT NULL DEFAULT 'fit_width' CHECK (fit_mode IN ('fit_width', 'fit_height', 'fit_page', 'original')),
  page_layout TEXT NOT NULL DEFAULT 'single' CHECK (page_layout IN ('single', 'double', 'continuous_vertical')),
  reading_direction TEXT NOT NULL DEFAULT 'ltr' CHECK (reading_direction IN ('ltr', 'rtl')),
  cover_single_page INTEGER NOT NULL DEFAULT 1 CHECK (cover_single_page IN (0, 1)),
  page_gap_px INTEGER NOT NULL DEFAULT 8 CHECK (page_gap_px BETWEEN 0 AND 48),
  updated_at INTEGER NOT NULL
);

CREATE TABLE book_fixed_page_settings (
  book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  theme TEXT CHECK (theme IS NULL OR theme IN ('light', 'sepia', 'dark')),
  fit_mode TEXT CHECK (fit_mode IS NULL OR fit_mode IN ('fit_width', 'fit_height', 'fit_page', 'original')),
  page_layout TEXT CHECK (page_layout IS NULL OR page_layout IN ('single', 'double', 'continuous_vertical')),
  reading_direction TEXT CHECK (reading_direction IS NULL OR reading_direction IN ('ltr', 'rtl')),
  cover_single_page INTEGER CHECK (cover_single_page IS NULL OR cover_single_page IN (0, 1)),
  page_gap_px INTEGER CHECK (page_gap_px IS NULL OR page_gap_px BETWEEN 0 AND 48),
  updated_at INTEGER NOT NULL
);
```

- 沿用现有 `settings_service` 的逐字段可空覆盖与 `NULL` 继承语义；删书时由 `ON DELETE CASCADE` 自动清理单书覆盖。
- 漫画/PDF 模式不展示字号/行距/缩进控件，EPUB/TXT 模式不展示适宽/双页漫画方向控件。

#### 2.3 多格式批注（`notes`）与非 spine 搜索命中（`search_documents`）

- **批注（`notes`）**：
  - 既有 EPUB 批注保留 `cfi_start`、`cfi_end`、`cfi_range` 及 4,096 / 10,000 / 20,000 字符上限与字面纯文本语义。
  - **V6 一次性重建 `notes` 表（用户初审确认）**：因 V1 将 `cfi_start` / `cfi_end` 设为 `NOT NULL`（V2 追加可空 `cfi_range`），V6 在同一外键安全迁移规程下重建 `notes` 表，避免后续格式再次表重建：完整保留 `cfi_range` 列，追加 `anchor_kind TEXT NOT NULL DEFAULT 'epub_cfi' CHECK (anchor_kind IN ('epub_cfi', 'txt_range', 'pdf_text_range', 'page_bookmark'))`、`anchor_payload TEXT` 与 `content_revision TEXT`，将 `cfi_start`/`cfi_end` 放宽为可空，并通过表级 `CHECK ((anchor_kind = 'epub_cfi' AND cfi_start IS NOT NULL AND cfi_end IS NOT NULL) OR (anchor_kind IN ('txt_range', 'pdf_text_range', 'page_bookmark') AND anchor_payload IS NOT NULL))` 禁止非 EPUB 批注伪造空串 CFI；全部既有 EPUB 批注行与 `idx_notes_book_id` 原样保留。
  - **范围收敛**：P3.1 TXT 支持文本区间高亮/批注（`txt_range` 起止字符偏移 + 上下文校验摘要）；P3.2 CBZ / P3.4 CBR 不承诺文本高亮（后续按需评估页级书签）；P3.3 PDF 首版**只交付页面阅读**，可靠文本层批注另立后续验收，扫描版 PDF 显式不支持文本批注。
- **全文搜索（`search_documents` / `SearchResult` — 事务化重建表以解除 EPUB 独占约束）**：
  - 核查现行 V2 迁移（`src-tauri/src/db/migrations.rs:134-147`）可知：`search_documents` 将 `spine_index INTEGER NOT NULL`、`href TEXT NOT NULL` 与 `UNIQUE(book_id, spine_index)` 设为表级硬约束；`search_documents_fts` 为无触发器的外部内容 FTS5 trigram 虚拟表（`content='search_documents', content_rowid='id'`），由 `services/search_service.rs:498,606,769` 显式执行 `INSERT INTO search_documents_fts(search_documents_fts) VALUES ('rebuild')` 维护。仅做 `ALTER TABLE ADD COLUMN` **无法**让 TXT 分段或 PDF 页在不伪造 `spine_index`/`href` 的前提下写入。
  - 因此 V6 必须在单一 `BEGIN IMMEDIATE ... COMMIT/ROLLBACK` 事务内对 `search_documents` 执行**表重建迁移**，保留全部既有 EPUB `id` 与正文，解除非 EPUB 行的 `spine_index`/`href` 非空约束，并以 `(book_id, locator_kind, locator_key)` 建立统一行身份，同时重建 `search_documents_fts` 并执行全量 `rebuild`：

```sql
-- V6 草案：重建 search_documents 与外部内容 FTS5 同步（仅评审，须在 BEGIN IMMEDIATE 事务内执行）
CREATE TABLE search_documents_v6 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  locator_kind TEXT NOT NULL DEFAULT 'epub_spine'
    CHECK (locator_kind IN ('epub_spine', 'txt_segment', 'pdf_page')),
  locator_key TEXT NOT NULL,
  locator_payload TEXT NOT NULL,
  spine_index INTEGER,
  href TEXT,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  cfi TEXT,
  UNIQUE(book_id, locator_kind, locator_key),
  CHECK (
    (locator_kind = 'epub_spine' AND spine_index IS NOT NULL AND href IS NOT NULL)
    OR (locator_kind IN ('txt_segment', 'pdf_page'))
  )
);

INSERT INTO search_documents_v6 (
  id, book_id, locator_kind, locator_key, locator_payload,
  spine_index, href, title, body, cfi
)
SELECT
  id,
  book_id,
  'epub_spine',
  CAST(spine_index AS TEXT),
  json_object('spine_index', spine_index, 'href', href),
  spine_index,
  href,
  title,
  body,
  cfi
FROM search_documents;

DROP TABLE search_documents_fts;
DROP TABLE search_documents;
ALTER TABLE search_documents_v6 RENAME TO search_documents;

CREATE UNIQUE INDEX idx_search_documents_epub_spine_unique
  ON search_documents(book_id, spine_index)
  WHERE spine_index IS NOT NULL;
CREATE INDEX idx_search_documents_book_locator
  ON search_documents(book_id, locator_kind, locator_key);

CREATE VIRTUAL TABLE search_documents_fts USING fts5(
  title, body, content='search_documents', content_rowid='id', tokenize='trigram'
);
INSERT INTO search_documents_fts(search_documents_fts) VALUES ('rebuild');
```

  - 继续沿用 `256 MiB` UTF-8 账面硬预算；TXT 写入 `locator_kind = 'txt_segment'`、`spine_index = NULL`、`href = NULL`（`locator_key` 为分段序号，`locator_payload` 携带字节/字符偏移区间），PDF 写入 `locator_kind = 'pdf_page'`（`locator_key` 为 0 基页码），彻底不伪造 EPUB 字段。

#### 2.4 V6 表重建外键安全规程与迁移回滚测试门禁（进入 P3.1 时必跑）

`src-tauri/src/db/migrations.rs:307` 在启动时开启了 `PRAGMA foreign_keys = ON;`，且全库共有 10 张子表引用 `books(id)`（9 张 `ON DELETE CASCADE`、1 张 `ON DELETE SET NULL`）。SQLite 中 `PRAGMA foreign_keys` 在事务内修改无效；若带 `foreign_keys = ON` 直接 `DROP TABLE books`，会触发级联清空全部阅读进度、批注、设置、系列/标签归属与搜索索引，并将 `reading_activity_sessions.book_id` 置空。因此 V6（及后续任何表重建迁移，涵盖 `books`、`notes`、`search_documents`）**必须严格遵循 SQLite 外键安全重建规程**：
1. **事务外**执行 `PRAGMA foreign_keys = OFF;`，并确保无论后续成功或报错，退出迁移函数前必定恢复 `PRAGMA foreign_keys = ON;`；
2. 在单一 `BEGIN IMMEDIATE ...` 事务内执行：`CREATE TABLE <name>_v6` → `INSERT INTO <name>_v6 SELECT ...` → `DROP TABLE <name>` → `ALTER TABLE <name>_v6 RENAME TO <name>`（**严禁**将旧表改名为 `*_old`，否则 SQLite 会把子表外键目标改写为指向已删除的旧名）→ 重建全部索引与 `search_documents_fts`；
3. 在 `COMMIT` 之前执行 `PRAGMA foreign_key_check;`，返回任意行即视为迁移失败并立即 `ROLLBACK`；
4. `COMMIT` 或 `ROLLBACK` 之后，于事务外恢复 `PRAGMA foreign_keys = ON;`。

所有 V6 迁移必须按既有 V1–V5 标准补齐并完成**红绿自证**：
1. 空库 V1→V6 建表与幂等重复启动测试。
2. **满载数据 V5→V6 保活升级测试**：构造同时包含真实 EPUB 图书、`reading_progress`、`notes`、`book_reading_settings`、`book_series`、`book_tags`、`search_documents`、`search_index_state`、`book_reading_state` 与 `reading_activity_sessions` 的旧库升级到 V6，验证全部子表零级联丢失、`reading_activity_sessions.book_id` 未被置空、原有 EPUB 数据逐字段原样保留，且 **V5→V6 升级前后 FTS5 trigram 与短词 `LIKE` 查询返回完全一致的命中集合与 `rowid` 对齐**。
3. 验证非 EPUB 行（`txt_segment` / `pdf_page`）可在 `spine_index = NULL, href = NULL` 下正常写入、检索与按 `book_id` 级联删除；验证非 EPUB 批注（`txt_range`）可在 `cfi_start = NULL, cfi_end = NULL` 下正常写入；同时验证 `epub_spine` 缺 `spine_index`/`href`、`epub_cfi` 批注缺 CFI 或重复 `(book_id, locator_kind, locator_key)` 均被约束拒绝。
4. 在 V6 后段（含 `search_documents_fts` 重建之后）通过 `_migrations` 触发器制造失败，验证 `BEGIN IMMEDIATE ... ROLLBACK` 完整回滚全部 V6 对象、`PRAGMA foreign_keys` 已恢复为 `ON` 且原有 `books`/`notes`/`search_documents`/`search_documents_fts` 完全可读，并通过临时破坏回滚证明断言可变红。
5. 删书外键级联测试覆盖新增的 `book_fixed_page_settings` 与重建后的 `notes`、`search_documents`。

### 3. 前端 Reader Host 与格式引擎适配边界（延至 P3.1 第一步实施）

按 [ROADMAP.md](../../ROADMAP.md) P3.0 要求，避免复制整个 `EpubReader` 或把所有格式塞入单一巨型组件，确立两层前端边界：

```text
App.tsx (按 book.format 分派，不再硬编码 epubRootUrl / <EpubReader>)
  -> ReaderHost (格式无关壳层：ReaderChrome、全屏、阅读活动计时 useReadingActivity、快捷键骨架、按能力显隐面板)
       ├── EpubEngineAdapter  (保留既有 src/features/reader/engine/*，不替换 epubjs 0.3.93)
       ├── TxtEngineAdapter   (P3.1：流式分块重排 + txt_anchor 恢复，复用可重排设置面板)
       └── FixedPageAdapter   (P3.2/P3.3：统一页面视口/缩放/单双页/连续纵向 + 固定页设置面板；由 CBZ/PDF 数据源驱动)
```

- **Store 拆分原则**：将当前 `readerStore.ts`（828 行）拆分为格式无关的阅读会话状态（当前打开的 `Book`、声明的 `FormatCapabilities`、chrome 显隐、通用位置与进度摘要、错误状态）与格式内部状态（EPUB.js `Book`/`Rendition`/`TocItem` 留归 EPUB 适配器）；`NotesPanel` 通过格式无关接口请求跳转，而非直接调用 `rendition.display(note.cfi_start)`。
- **实施时机**：P3.0 **不动生产源码**；该拆分作为 **P3.1 TXT 的第一步**执行，使新抽离的接口立即同时接受 EPUB 与 TXT 两种真实格式验证，避免猜测式过度抽象。

### 4. TXT 编码识别策略（含 Big5 / Shift-JIS 处理与 Probe A 修订）

[ROADMAP.md](../../ROADMAP.md) P3.1 要求评估 UTF-8、GBK、Big5、Shift-JIS、BOM 与错误编码处理。结合 Probe A 实测结果，确立以下策略：
- **禁止仅做 4–8 KB 前缀 UTF-8 嗅探**：Probe A 证实，仅检前 8 KB 会在「超过 8 KB ASCII 头部 + 后续 GBK 正文」及后段损坏 UTF-8 样本上误判为 `utf-8`。
- **必须采用「BOM 优先 → 全流严格 UTF-8 → 回退」**：
  1. **BOM 优先**：先检 `EF BB BF`（UTF-8）、`FF FE`（UTF-16LE）、`FE FF`（UTF-16BE）——Probe A 在仓库真实语料中发现 **2/9 个文件名标着 `utf-8.txt` 的文件实际是 UTF-16LE+BOM**，跳过 BOM 检查会直接导致乱码。
  2. **全流严格 UTF-8（含终态 flush）**：无 BOM 时以 `TextDecoder('utf-8', { fatal: true })` 流式分块（`stream: true`）校验，并在全部字节喂完后**必须追加一次不带 `stream` 的终态 `decoder.decode()` flush**，否则末字节截断在多字节字符中间（如尾字节 `0xC3`）会被 `stream: true` 静默吞掉而误判为合法 UTF-8（已于 2026-11-30 用 Node 实测复现）。若任意分块或终态 flush 抛出解码错误，则转入回退解码。P3.1 编码回归必须覆盖末字符不完整的截断样本。
  3. **多编码回退与单书持久化覆写（零新增依赖，用户初审确认）**：Probe A 证实，简单的两路 `UTF-8 → gb18030` 对 Big5 与 Shift-JIS 均存在 **100% 静默误判**（约 97% 字符乱码且几乎不产生 `U+FFFD`）。由于浏览器/WebView 原生 `TextDecoder` 已内建 `utf-8`、`utf-16le`、`utf-16be`、`gb18030`、`gbk`、`big5`、`shift_jis`（Chromium/Android WebView 38+、WebKit 10.1+ 均支持），P3.1 采用零依赖方案：将「BOM 优先 + 全流严格 UTF-8（含终态 flush）+ `gb18030` 默认回退」与**单书持久化手动编码覆写**（`auto | utf-8 | gb18030 | big5 | shift_jis | utf-16le | utf-16be`）绑定。修改编码覆写时必须同步完成两项失效联动：(a) 更新 `content_revision` 使旧 `txt_anchor` 显式失效/重新定位；(b) 将当前生效 `encoding` 与 `content_revision` 一并纳入 `search_index_state.fingerprint_json`，确保切换编码后自动判定全文搜索索引过期并触发重建，避免残留旧编码乱码索引。
  4. **可选探测依赖门禁**：仅当补充真实 GBK/Big5/Shift-JIS 网文语料后自动误判率在产品上不可接受时，才按 [CONVENTIONS.md](../../CONVENTIONS.md) 提案评估 `chardet`（~170 KB）或 Rust `chardetng`。

### 5. Probe A 实测依据（TXT 编码与流式分块探针）

实测环境：Node `v22.22.2` + Playwright Chromium `156.0.8078.4`（两端原生 `TextDecoder` 对 `utf-8`、`utf-16le`、`utf-16be`、`gb18030`、`gbk`、`big5`、`shift_jis` 行为完全一致）。

1. **仓库真实语料（`测试文档存放处/txt/`：3 个独立 `.txt` + `1-4+外传.zip` 共 9 个真实 TXT）**：
   - 7 个无 BOM UTF-8；**2 个实为 UTF-16LE + BOM（`FF FE`）却在文件名中标注 `utf-8.txt`**（`这里是终末停滞委员会 外传 精翻 utf-8.txt` `130,498 B` 与 `1-4+外传.zip` 内 `短篇 utf-8.txt` `3,646 B`），直接证实 BOM 优先为硬性要求。
   - `1-4+外传.zip` 另含 **6/14 个 macOS AppleDouble 元数据垃圾文件**（`__MACOSX/._*.txt`，魔数 `00 05 16 07`），归入 ADR 0003 `ImportInspector` 过滤规则。
   - 9/9 个真实文件在 `1 B / 3 B / 4 KB / 64 KB` 跨字符边界分块下（`stream: true`）均达到 **100% 逐字符一致、0 个 `U+FFFD`**（Node 与 Chromium 156 一致）。
   - 当前本地语料中尚无真实 GBK/GB18030、Big5 或 Shift-JIS 样本（缺口记入 ADR 0005）。
2. **合成边界与误判率实测（对应 [ROADMAP.md](../../ROADMAP.md) P3.1 编码范围）**：

| 测试样本集 | 8 KB 前缀嗅探 | 全流 UTF-8→GB18030 | 零依赖三路启发式 | `1B/3B/4KB/64KB` 流式保真（Node & Chromium） |
| --- | --- | --- | --- | --- |
| ASCII / UTF-8 / UTF-8+BOM / UTF-16LE+BOM / UTF-16BE+BOM | 5/5 正确 | 5/5 正确 | 5/5 正确 | **100% 一致，0 `U+FFFD`** |
| GBK 小说 & GB18030 四字节汉字（`𠀀`/`𠮷`/`𪚥`） | 2/2 正确 | 2/2 正确 | 2/2 正确 | **100% 一致，0 `U+FFFD`** |
| 12 KB ASCII 头部 + 后续 GBK（`gbk_after_12kb_ascii`） | **失败**（误判 `utf-8`） | **正确**（`gb18030`） | **正确**（`gb18030`） | **100% 一致** |
| UTF-8+BOM 夹带损坏字节 / 后段 16 KB 损坏 UTF-8 | 漏检 / 误判 | **检出损坏** / 转回退 | 不稳定 | — |
| **Big5（10 段台港小说样本）** | **10/10（100%）误判** | **10/10（100%）误判**（96.8% 字符乱码，**0 `U+FFFD`** 静默损坏） | 8/10（2 段 ~90 B 误判 SJIS） | 指定 `TextDecoder('big5')` **100% 一致** |
| **Shift-JIS（10 段日文小说样本）** | **10/10（100%）误判** | **10/10（100%）误判**（97.1% 字符乱码，仅 3 个 `U+FFFD`） | 10/10 | 指定 `TextDecoder('shift_jis')` **100% 一致** |

3. **20 MiB 大文件解码吞吐（5 次中位数）**：
   - Node `22.22.2`：`utf-8` 64 KB 分块 `32.5 ms`（`616.4 MB/s`），`gb18030` 64 KB 分块 `55.0 ms`（`363.8 MB/s`）。
   - Chromium `156`：`utf-8` 64 KB 分块 `24.0 ms`（`833.3 MB/s`），`gb18030` 64 KB 分块 `206.1 ms`（`97.0 MB/s`）/ 4 KB 分块 `187.7 ms`（`106.6 MB/s`）。
   - 结论：原生流式 `TextDecoder` 性能充裕，无需引入前端解码库；流式分块可安全控制在 4–64 KB。

## 后果

- **正向**：既有 V1–V5 EPUB 数据、CFI 进度、批注、阅读设置和 B4 阅读历史零破坏；UI 消费能力声明而非分散的格式分支；Reader 适配层在 P3.1 落地时立即由 EPUB + TXT 双格式验证。
- **约束**：V6 迁移增加 `location_kind`/`location_payload`、固定页设置两张表并重建 `notes` 与 `search_documents`（含外键安全规程），所有读写必须经 Rust 强类型校验与 `BEGIN IMMEDIATE` 事务，并补齐满载数据保活与回滚红绿测试；TXT 编码切换须同时失效进度锚点与搜索索引指纹；PDF 首版不承诺文本搜索/批注，扫描版 PDF 显式声明不支持。
- **用户签批决策（2026-12-02 已生效）**：(1) TXT 采用零依赖自动检测（BOM 优先 → 全流严格 UTF-8 含终态 flush → `gb18030` 回退）+ 单书手动编码覆写；(2) `notes` 非 EPUB 锚点在 V6 一次性建表重建，避免后续二次表重建。
