# IPC 通信契约

本文件是 Tauri Command 的唯一公开接口定义。数据库字段定义以 [DATABASE.md](DATABASE.md) 为准，前端调用位置以 [ARCHITECTURE.md](ARCHITECTURE.md) 为准。serde 结构体字段与 TypeScript 镜像字段使用 `snake_case`；Tauri 扁平 Command 参数键遵循 Tauri v2 调用约定，在 TypeScript 中使用 `camelCase`（例如 Rust `book_id` 对应 `bookId`）。禁止对嵌套 serde 对象做隐式重命名。

本文件定义当前已实现的公开契约；阶段状态与执行顺序只在 [TODO.md](TODO.md) 维护。新增能力必须交付真实 Rust 实现、测试和契约，再同步 TypeScript 镜像及调用方；不得为了展示页面注册 stub Command。冻结后的语义变更仍须履行迁移、IPC 同步和验证流程。正式 release 签名另属最终发布门禁。

## 共享模型

Rust 端放在 `src-tauri/src/db/models.rs`（或紧邻其职责的模块），并使用 `serde`：

```rust
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BookFormat { Epub, Txt, Pdf, Cbz, Cbr }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind { DesktopPath, AndroidContentUri }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BookStatus { Available, Missing, Error }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Book {
    pub id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub format: BookFormat,
    pub cover_cache_path: Option<String>,
    pub source_locator: String,
    pub source_kind: SourceKind,
    pub file_size_bytes: i64,
    pub last_modified_ts: i64,
    pub package_identifier: Option<String>,
    pub status: BookStatus,
    pub status_detail: Option<String>,
    pub added_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadingProgress {
    pub book_id: String,
    pub location_cfi: Option<String>,
    pub progression: Option<f64>,
    pub updated_at: i64,
}
```

TypeScript 镜像放在 `src/types/models.ts`：

```ts
export type BookFormat = 'epub' | 'txt' | 'pdf' | 'cbz' | 'cbr';
export type SourceKind = 'desktop_path' | 'android_content_uri';
export type BookStatus = 'available' | 'missing' | 'error';

export interface Book {
  id: string;
  title: string;
  authors: string[];
  format: BookFormat;
  cover_cache_path: string | null;
  source_locator: string;
  source_kind: SourceKind;
  file_size_bytes: number;
  last_modified_ts: number;
  package_identifier: string | null;
  status: BookStatus;
  status_detail: string | null;
  added_at: number;
  updated_at: number;
}

/** Shelf-safe view — identical to Book except source_locator / source_kind are omitted. */
export interface BookSummary {
  id: string;
  title: string;
  authors: string[];
  format: BookFormat;
  cover_cache_path: string | null;
  file_size_bytes: number;
  last_modified_ts: number;
  package_identifier: string | null;
  status: BookStatus;
  status_detail: string | null;
  added_at: number;
  updated_at: number;
}

export interface ReadingProgress {
  book_id: string;
  location_cfi: string | null;
  progression: number | null;
  updated_at: number;
}
```

实现时 Rust enum 必须使用 serde 的 `snake_case` 重命名策略，以与 TypeScript 字符串联合类型一致；不得改变结构体字段名。

## Phase 1 Commands

前端所有调用经 `src/lib/tauri.ts` 使用 `invoke<T>(command, args)` 封装。下表中的 args 和成功返回值均须在 `src/types/ipc.ts` 声明镜像。

| Command | Args | 成功返回 | Rust 状态变更与前端责任 |
| --- | --- | --- | --- |
| `select_epub_sources` | 无 | `SelectedSource[]` | Windows/Linux 调起官方 Dialog 并返回绝对路径；Android 调起项目自有 SAF 插件，只有 `takePersistableUriPermission` 成功才返回 `content://` URI。用户取消统一返回空数组。前端传给导入。 |
| `import_book` | `{ source: SelectedSource }` | `Book` | 校验并解析 EPUB；优先更新同来源图书，否则仅在 `missing/error` 记录中按重新定位指纹规则恢复唯一匹配的原 `book_id`，零匹配时创建新书，多匹配时返回 `VALIDATION_ERROR:` 且不猜测。解析失败将记录为 `error`。前端刷新书架并显示失败原因。 |
| `list_books` | 无 | `BookSummary[]` | 不隐式验证所有来源；不含 `source_locator`/`source_kind` 敏感字段。前端按 `status` 显示状态。 |
| `open_book` | Rust：`book_id`; TS：`{ bookId: string }` | `OpenBookResult` | 校验来源；Android 必须在应用重启后重新确认持久读取权限和 Provider 可访问性。失效时更新 `missing` 并返回不可用错误。成功返回以 `/` 结尾的 `epub_root_url` 与图书；EPUB.js 从该根地址相对请求 `META-INF/container.xml`，再请求 OPF、NAV/NCX、spine 与关联资源。 |
| `relocate_book` | Rust：`book_id`, `source`; TS：`{ bookId: string, source: SelectedSource }` | `Book` | 候选必须已通过平台权限校验。完整大小/mtime 指纹匹配，或在元数据不完整时匹配非空 OPF 标识符，才更新原记录。Android 失败候选应尽力释放新授权；前端仅在成功后重试打开。 |
| `get_reading_progress` | Rust：`book_id`; TS：`{ bookId: string }` | `ReadingProgress \| null` | 只读；前端将 EPUB CFI 交给 EPUB.js。 |
| `save_reading_progress` | Rust：`book_id`, `location_cfi`, `progression`; TS：`{ bookId: string, locationCfi: string, progression: number }` | `ReadingProgress` | 目标图书必须存在且为 EPUB；`location_cfi` 修剪后必须非空且最多 4,096 个 Unicode 字符，`progression` 必须在 `[0.0, 1.0]`。非法参数或非 EPUB 返回 `VALIDATION_ERROR:`，图书不存在返回 `BOOK_NOT_FOUND:`；校验通过后 upsert 进度。前端在定位变化后节流调用。 |
| `delete_book` | Rust：`book_id`; TS：`{ bookId: string }` | `String`（已删除 book_id） | 删除图书及级联的进度和笔记；清理内存 EPUB、封面缓存文件，并在 Android 尽力释放持久 SAF 授权。前端从本地状态移除对应卡片，无需重新加载列表。 |
| `save_book_image` | Rust：`book_id`, `entry_path`; TS：`{ bookId: string, entryPath: string }` | `boolean` | 校验图书可用状态和 EPUB 内部规范化路径，经来源租约与格式资源能力读取单个 `image/*` 条目并应用既有 50 MiB 单条目/ZIP 总预算；桌面调用系统保存对话框，保存成功返回 `true`，用户取消返回 `false`。Android 在 SAF `ACTION_CREATE_DOCUMENT` 能力完成前返回 `FORMAT_NOT_SUPPORTED:`。不得返回来源定位符、目标路径或图片字节给前端。 |

```ts
export interface SelectedSource {
  source_locator: string;
  source_kind: SourceKind;
}

export interface OpenBookResult {
  book: Book;
  epub_root_url: string; // Windows/Android: http://epub.localhost/book/{id}/; Linux: epub://localhost/book/{id}/
}

export type DeleteBookArgs = {
  bookId: string;
};

export type SaveBookImageArgs = {
  bookId: string;
  entryPath: string;
};
```

`epub_root_url` 是受控资源根地址，不是来源路径，也不是可直接下载的 EPUB 文件。资源协议必须通过 `book_id -> SourceLease -> ActiveFormat -> ResourceProvider` 提供目录与阅读链所需条目，并保持以下 MIME：`container.xml` 为 `application/xml`、OPF 为 `application/oebps-package+xml`、EPUB 3 NAV/XHTML 为 `application/xhtml+xml`、EPUB 2 NCX 为 `application/x-dtbncx+xml`。协议层继续为 CSS、图片和字体返回各自 MIME，并应用现有路径规范化、ZIP 预算、CORS 与 Range 规则；不新增“目录 Command”，也不向前端返回 ZIP 字节或宿主路径。

`select_epub_sources` 在 Phase 1 只选择 EPUB；未来格式不可借用该 Command。批注、设置、系列与标签基础 Command 可以保留并继续审计；系列全文搜索 Command 必须由 TODO 的 B2 搜索任务连同真实后台任务、取消和预算一起交付，不得添加空实现。

P3 解锁后，通用来源选择、导入检查与导入提交必须使用新的契约，不能偷偷扩展 `select_epub_sources`/`import_book` 改变 Phase 1 EPUB 语义。规划模型至少应区分 `ImportCandidate`、候选真实格式、是否为漫画图片归档、单书/多书和需要用户选择的歧义；具体 Command 在 P3.0 评审后确定。ZIP 不得加入 `BookFormat`，图片 ZIP 成功导入后返回 `cbz`，单书 ZIP 返回内部真实格式。

P4 外部网盘解锁前，不增加登录、列目录、下载、刷新令牌、远程打开或同步相关 Command，也不扩展 `SelectedSource`/`SourceKind` 伪装远程能力。未来 Provider 契约必须区分账号授权、远程对象选择、下载/缓存任务和本地受控来源转换；阅读进度与批注跨设备同步不属于远程文件来源 Command。

## 后端业务 Commands（B2，前端冻结后消费）

所有后端业务模型同时定义于 Rust serde 模型、`src/types/models.ts` 与 `src/types/ipc.ts`。字符串输入必须修剪、限制长度并使用 SQLite 参数绑定；批注、标签和搜索摘要只按纯文本渲染。

数据库/服务层生成所有后端业务记录的 UUID 与时间戳；前端创建/更新时只提交可编辑字段。具体契约如下：

| Command | Args | 成功返回 | 关键语义 |
| --- | --- | --- | --- |
| `list_notes` | `{ bookId }` | `Note[]` | 目标图书不存在时返回 `BOOK_NOT_FOUND:`。 |
| `create_note` | `{ note: CreateNoteInput }` | `Note` | Rust 生成 `id/created_at/updated_at`；高亮是 `content` 为空的 Note。 |
| `update_note` | `{ note: UpdateNoteInput }` | `Note` | 不允许改变 `book_id/created_at`；缺失笔记返回 `NOTE_NOT_FOUND:`。 |
| `delete_note` | `{ noteId }` | `void` | 缺失笔记返回 `NOTE_NOT_FOUND:`。 |
| `get_reading_settings` | `{ bookId }` | `ReadingSettingsResult` | 返回 `effective/global/book_override`；逐字段按单书非空覆盖全局值；图书不存在返回 `BOOK_NOT_FOUND:`。 |
| `get_global_reading_settings` | 无 | `ReadingSettings` | 供书架设置入口读取全局默认值；不要求当前打开图书，不读取或修改单书覆盖。 |
| `save_global_reading_settings` | `{ settings: ReadingSettingsInput }` | `ReadingSettings` | 校验所有范围/枚举后整行持久化；Rust 写入 `updated_at`；非法值返回 `VALIDATION_ERROR:`。 |
| `save_book_reading_settings` | `{ settings: BookReadingSettingsInput }` | `BookReadingSettings` | 保存可空的逐字段覆盖，`NULL` 表示继承；Rust 写入 `updated_at`；图书不存在返回 `BOOK_NOT_FOUND:`，非法值返回 `VALIDATION_ERROR:`。 |
| `clear_book_reading_settings` | `{ bookId }` | `void` | 删除单书覆盖，恢复全局设置；图书不存在返回 `BOOK_NOT_FOUND:`。 |
| `list_series` | 无 | `Series[]` | 按名称排序。 |
| `create_series` / `update_series` | `{ series: CreateSeriesInput }` / `{ series: UpdateSeriesInput }` | `Series` | 名称修剪后 1–200 字符；Rust 管理 UUID/时间戳。 |
| `delete_series` | `{ seriesId }` | `void` | 删除归属和系列标签关系，不删除图书。 |
| `set_book_series` / `clear_book_series` | `{ assignment: BookSeries }` / `{ bookId }` | `BookSeries` / `void` | `book_id` 主键保证每本书最多一个系列；卷标修剪后最多 200 字符。 |
| `list_series_books` | `{ seriesId }` | `BookSeries[]` | 返回目标系列的完整归属、卷标与排序，按 `sort_order, book_id` 排序；系列不存在返回 `SERIES_NOT_FOUND:`。 |
| `reorder_series_books` | `{ seriesId, positions }` | `BookSeries[]` | ID 必须唯一且全部属于目标系列；事务更新后返回完整有序列表。 |
| `list_tag_groups` | 无 | `TagGroup[]` | 按 `sort_order` 和名称排序。 |
| `create_tag_group` / `update_tag_group` | `{ group: CreateTagGroupInput }` / `{ group: UpdateTagGroupInput }` | `TagGroup` | 名称修剪后 1–200 字符并按 NOCASE 唯一；冲突返回 `VALIDATION_ERROR:`；Rust 管理 UUID/时间戳。 |
| `delete_tag_group` | `{ groupId }` | `void` | 标签通过 `ON DELETE SET NULL` 变为未分组。 |
| `list_tags` | 无 | `Tag[]` | 返回直接可管理的标签定义，按名称 NOCASE、ID 稳定排序。 |
| `create_tag` / `update_tag` | `{ tag: CreateTagInput }` / `{ tag: UpdateTagInput }` | `Tag` | 名称修剪后 1–200 字符；同一非空标签组内按 NOCASE 唯一，冲突返回 `VALIDATION_ERROR:`；颜色规范为小写 `#RRGGBB`；Rust 管理 UUID/时间戳。 |
| `delete_tag` | `{ tagId }` | `void` | 删除书籍/系列关系，不删除图书。 |
| `set_book_tags` / `set_series_tags` | `{ bookId, tagIds }` / `{ seriesId, tagIds }` | `BookTag[]` / `void` | 原子替换，ID 非空、唯一且必须存在。 |
| `list_series_tags` | `{ seriesId }` | `Tag[]` | 返回系列直接标签，按名称 NOCASE、ID 稳定排序；缺失系列返回 `SERIES_NOT_FOUND:`。 |
| `list_book_tags` | `{ bookId }` | `BookTag[]` | 返回直接与系列继承标签；同一标签直接关系优先、继承关系去重，按名称 NOCASE、ID 稳定排序。 |
| `filter_books_by_tags` | `{ tagIds }` | `BookSummary[]` | `tagIds` 必须非空、唯一且全部存在；书籍必须同时具有全部所选有效标签（直接或系列继承），直接/继承重复按同一标签计数一次；结果按 `updated_at DESC, title NOCASE, id` 稳定排序且不返回来源定位符。 |

`CreateNoteInput` 不含 `id/created_at/updated_at`；`UpdateNoteInput` 不含 `book_id/created_at/updated_at`。`ReadingSettingsInput` 不含 `updated_at`，`BookReadingSettingsInput` 不含 `updated_at`。系列、标签组与标签的 Create 输入不含 ID/时间戳，Update 输入仅包含 ID 和可编辑字段。

批注创建与更新会修剪所有文本字段的外层空白；`cfi_start`/`cfi_end` 修剪后必须非空，空白 `cfi_range` 归一为 `null`。单个 CFI 最多 4,096 个字符，`selected_text` 最多 10,000 个字符，`content` 最多 20,000 个字符；三项按 Unicode 字符而非 UTF-8 字节计数。选中文本与正文只作为字面纯文本往返，不解析 HTML；颜色接受修剪后的 `#RRGGBB` 并返回小写形式。更新保留原始 `book_id`/`created_at`，删除图书级联删除批注。

`ReadingSettings` / `ReadingSettingsInput` 的阅读排版字段为：`font_size_px`（12–32）、`line_height_multiplier`（1.0–3.0）、`paragraph_spacing_multiplier`（0–2.0）、`text_indent_em`（0–4.0）、`margin_top_px` / `margin_bottom_px`（0–100）、`margin_left_percent` / `margin_right_percent`（0–20）、`max_column_width_px`（300–1200）。`BookReadingSettings` / `BookReadingSettingsInput` 使用同名可空字段逐项覆盖；主题、字体、flow、spread 契约保持不变。前端保存异步执行，失败重试一次；第二次失败显示错误但不得回滚已应用的阅读预览。

| `ensure_series_search_index` / `rebuild_search_index` | `{ seriesId }` | `SearchTaskStatus` | 启动惰性增量索引或强制重建；返回任务 ID、状态和进度。来源指纹变化时自动重建；同一系列已有活动任务时返回 `SEARCH_INDEX_UNAVAILABLE:`，不启动竞争任务。 |
| `get_search_index_status` | `{ seriesId }` | `SearchIndexStatus` | 返回系列聚合状态、已索引/总章节、部分结果错误和更新时间；即使状态为 `ready`，也保留章节超限等部分结果明细。 |
| `cancel_search_index` | `{ taskId }` | `void` | 设置取消标记；任务在章节边界安全停止并保留已提交的部分结果。 |
| `search_series` | `{ seriesId, query, limit? }` | `SearchResult[]` | 查询最大 200 字符，默认最多 100 条；少于 3 个字符使用参数化 `LIKE` 并将 `%`、`_`、反斜杠按字面匹配，否则使用 FTS5 trigram。`href` 是 OPF manifest 中供 EPUB.js 定位的章节 href；B2 不伪造 DOM 位置，返回的 `cfi` 固定为 `null`。 |

以上 Command 已有真实 Rust 后台实现；当前 APK 已在黑鲨 Android 9 验证取消、进程终止恢复、系统 picker 的 13.20 MiB 单次导入、超大章节拒绝和来源授权撤销后的 `BOOK_SOURCE_UNAVAILABLE`，并记录过一次 135/135 重建的主库与 rollback journal 占用。来源/封面缓存维护仍是后端内部生命周期，不需要也没有新增统计/清理 Command；未来若向前端暴露，必须先在本文件冻结模型与错误语义。受控 AVD 已补齐低存储、固定样本累计 2 GiB 逻辑压力、活动读者、来源 hard-limit、SQLite 低余量和综合恢复的限定范围证据；覆盖边界见 [ANDROID_STORAGE_ACCEPTANCE.md](ANDROID_STORAGE_ACCEPTANCE.md)。

目录树解析、DOM 渲染、当前书的章节内查找与搜索命中的精确 CFI 生成由后端冻结后的 EPUB.js 适配层完成；同系列/多卷搜索由 B2 后端索引 Command 提供。跨卷命中先按 `book_id` 打开图书，再用 `href` 导航；后端不得根据 spine 序号拼接伪 CFI。查询词最大 200 字符，默认最多返回 100 条；批注正文最大 20,000 字符，选中文本最大 10,000 字符，单个由前端提交保存的 CFI 最大 4,096 字符。

## B4 阅读时长、足迹、继续阅读与离线推荐

本节是已接受并已实现的 B4 契约；5 个新 Command 已与 Rust 实现、测试和 TypeScript wrapper 同步，当前总数为 49。它不授权实现书架或 Reader UI。

### 共享模型

- `ReadingActivityState`：`visible | paused | ended`。`ended` 是终态。
- `ReadingActivityReceipt`：`session_id`、`sequence`、`state`、`accepted_at`。
- `ReadingOverviewPeriod`：`day | week | month | quarter`。
- `ReadingTimeBucketKind`：`hour | day | week`。
- `ReadingDurationBucket`：`kind`、`start_local_date`、`end_local_date`、`hour: number | null`、`reading_ms`。日视图固定返回 24 个 `hour` 桶；周固定 7 个 `day` 桶；月按自然日；季度从季度首日开始按最多 7 天的 `week` 桶覆盖完整季度。
- `ReadingDurationSummary`：`period`、`range_start_local_date`、`range_end_local_date`、`total_reading_ms`、`buckets`。
- `ContinueReadingItem`：`book: BookSummary`、`progress: ReadingProgress | null`、`last_read_at`。
- `ReadingRecommendationReason` 使用 `kind` 内部标记，只有三种 JSON 形状：
  - `{ kind: 'next_in_series', series_id, series_name, previous_book_title }`
  - `{ kind: 'unfinished_return', days_since_last_read }`
  - `{ kind: 'unstarted_in_library' }`
- `ReadingRecommendation`：`book: BookSummary`、`reason: ReadingRecommendationReason`。
- `LibraryReadingOverview`：`duration`、`continue_reading: ContinueReadingItem | null`、`recommendations: ReadingRecommendation[]`。
- `ReadingFootprintScope`：`{ kind: 'year', year } | { kind: 'all' }`。
- `ReadingFootprintDay`：`local_date`、`reading_ms`、`distinct_books`、`distinct_series`。
- `ReadingFootprintTotals`：`reading_ms`、`active_days`、`distinct_books`、`distinct_series`。
- `ReadingFootprintYear`：`year`、`totals`、`days`；年视图与总计中的每个年份都返回该自然年的 365/366 个日单元，包含零值日期。
- `ReadingFootprint`：`scope`、`totals`、`first_local_date: string | null`、`last_local_date: string | null`、`years`。`all` 在无历史时返回空 `years`，否则覆盖首末记录之间的每个自然年。
- `ReadingHistoryScope`：`{ kind: 'session', session_id } | { kind: 'date', local_date } | { kind: 'book', recorded_book_id } | { kind: 'all' }`。
- `DeleteReadingHistoryResult`：`deleted_sessions`、`deleted_segments`。

所有日期字符串严格使用 `YYYY-MM-DD`。时间戳是后端生成的 UTC epoch 毫秒；`utc_offset_minutes` 只允许 `-840..840`。嵌套对象保持上述 `snake_case`，不得在 TypeScript 层改写为 camelCase。

### Commands

| Command | Args | 成功返回 | 关键语义 |
| --- | --- | --- | --- |
| `begin_reading_activity` | Rust：`book_id`, `utc_offset_minutes`; TS：`{ bookId, utcOffsetMinutes }` | `ReadingActivityReceipt` | 只在正文成功显示且页面前台可见后调用；后端生成 UUID/时间戳、快照书名/作者/系列并打开首个零时长可见区段，同时推进独立的图书阅读状态。 |
| `observe_reading_activity` | Rust：`session_id`, `sequence`, `activity_state`, `utc_offset_minutes`; TS：`{ sessionId, sequence, activityState, utcOffsetMinutes }` | `ReadingActivityReceipt` | `sequence` 从 1 严格递增；重复最后一次序列幂等返回，过旧或跳号返回冲突。`visible` 延长/开启区段，`paused` 关闭区段，`ended` 关闭并终止活动。确认间隔超过 90 秒、偏移变化或启动恢复均不补算未知时间。 |
| `get_library_reading_overview` | Rust：`period`, `anchor_local_date`, `utc_offset_minutes`; TS：`{ period, anchorLocalDate, utcOffsetMinutes }` | `LibraryReadingOverview` | 返回中性时间桶、最近仍在书架中的继续阅读项，以及按“系列下一本 → 较久未读完 → 未开始”稳定优先级去重后的最多 3 个离线候选。未读完默认指 progression `< 0.98` 且至少 14 天未读；偏移只用于本地日期归属。 |
| `get_reading_footprint` | Rust/TS：`{ scope }` | `ReadingFootprint` | 只读历史区段，按本地日期返回阅读毫秒、接触图书数和接触系列数；不计算 streak、目标或成就。 |
| `delete_reading_history` | Rust/TS：`{ scope }` | `DeleteReadingHistoryResult` | 按活动、日期、历史图书身份或全部删除历史；不存在的范围返回零计数。不得删除图书、进度或图书阅读状态。 |

直接终止进程时，阅读时长只保留到最后一次已接受观察；正常 30 秒确认下通常最多少记一个周期，不向退出后外推。删书后历史快照仍可查询，但 `ContinueReadingItem` 与推荐只返回仍在书架中的 `BookSummary`。保存进度也会推进图书阅读状态，以兼容尚未接入活动观察的 legacy shell。

推荐理由由后续前端根据结构化 `reason` 本地化组织。正文、精彩文段、`search_documents` 和搜索索引不参与 B4 推荐；未来正文推荐必须在 Reader 完成后单独评审并显式扩展枚举/Command，不预留空字段、通用 JSON 或永不返回的理由分支。

## P3.1 多格式统一导入、通用位置与 TXT 编码 Commands

本节是经 [ADR 0002](docs/adr/0002-multi-format-model-and-locations.md)–[ADR 0005](docs/adr/0005-p3-bundle-budget-and-dependencies.md) 批准并实现的 P3.1 契约，在完整保留全部既有 49 个 Phase 1 / B2 / B4 Command 的前提下新增 5 个 Command（当前生产总数为 54）：

### 新增与扩展共享模型

- `SourceKind` 扩展为 `'desktop_path' | 'android_content_uri' | 'managed_original'`。
- `ReadingModel`：`'reflowable' | 'fixed_page'`；`FormatCapabilities`：`reading_model`、`toc`、`search`、`notes`、`encoding_override`、`image_export`（附加在 `OpenBookResult.capabilities` 中）。
- `TxtBookEncodingState`：`book_id`、`encoding_override`（`auto | utf-8 | gb18030 | big5 | shift_jis | utf-16le | utf-16be`）、`detected_encoding`、`effective_encoding`、`content_revision`、`updated_at`（TXT 打开时随 `OpenBookResult.txt_encoding` 返回，EPUB 为 `null`）。
- `ReadingProgress` 向后兼容扩展可空列：`location_kind`、`location_version`、`location_payload`、`content_revision`；TXT 位置保持 `location_cfi = null`。
- `Note` / `CreateNoteInput` / `UpdateNoteInput` 扩展 `anchor_kind`（默认 `'epub_cfi'`）、`anchor_payload`、`content_revision`，`cfi_start`/`cfi_end` 对 `txt_range` 为 `null`。
- `SearchResult` 扩展 `locator_kind`、`locator_key`、`locator_payload`，`spine_index`/`href` 对 `txt_segment` 为 `null`。
- 导入检查模型：`ImportCandidate`（不含敏感 `source_locator`）、`ImportInspectionResult`、`ImportCandidateSelection`、`ImportCandidateFailure`、`CommitImportResult`。

### Commands

| Command | Args | 成功返回 | 关键语义 |
| --- | --- | --- | --- |
| `select_import_sources` | 无 | `SelectedSource[]` | 桌面弹出支持当前已解锁格式（EPUB / TXT / CBZ / ZIP）的多选文件对话框；Android 通过 `EpubSafPlugin.pickImportSources` 选单文档并持久化 SAF 权限。取消返回空数组。 |
| `select_comic_folder` | 无 | `SelectedSource[]` | 桌面选择一个漫画文件夹；Android 通过 `ACTION_OPEN_DOCUMENT_TREE` 选择文件夹并持久化读取权限。取消返回空数组。文件夹按 CBZ 语义导入，不新增 `BookFormat::Zip`。 |
| `get_comic_outline` | `{ bookId }` | `ComicOutline` | 只对 `cbz` 图书返回章节、页键、内容修订和生效的阅读方向/翻页方式。页图仍由 `epub://` / `http://epub.localhost` 协议按页读取。 |
| `set_comic_reading_preferences` | `{ bookId, readingDirection, pageLayout }` | `ComicOutline` | `readingDirection` 为 `ltr` / `rtl` / `inherit`，`pageLayout` 为 `single` / `continuous_vertical`。写入已有的 `book_fixed_page_settings`，不改 EPUB/TXT 排版表。 |
| `inspect_import_sources` | `{ sources: SelectedSource[] }` | `ImportInspectionResult` | 只读调用 `ImportInspector`（内容优先：EPUB 优先于通用 ZIP；纯图片 ZIP/CBZ 记为 `cbz`；其他 ZIP、PDF、CBR 返回 `FORMAT_NOT_SUPPORTED:`；漫画文件夹按 Mihon 本地布局列话；TXT 执行单遍流式 SHA-256 + BOM 优先 + 全流严格 UTF-8 含终态 flush）。不暴露宿主路径。 |
| `commit_import_candidates` | `{ inspectionId, selections }` | `CommitImportResult` | 按候选独立事务入库（EPUB 复用原导入链，TXT 事务写入 `books` + `txt_book_metadata`），返回逐项 `imported` / `failed` 明细，并尽力释放未选中或失败候选的 Android SAF 权限。 |
| `save_reading_location` | `{ bookId, locationKind, locationVersion, locationPayload, contentRevision?, progression }` | `ReadingProgress` | 按 `location_kind` 在 Rust 强校验 JSON 载荷。`txt_anchor` v1 必填文本锚点且 `location_cfi = null`。`fixed_page` v1 只接受 CBZ，载荷含 `page_index` 与可选 `page_key` / `entry_crc32`。并推进 `book_reading_state.last_read_at`。 |
| `set_txt_book_encoding` | `{ bookId, encodingOverride }` | `TxtBookEncodingState` | 仅限 TXT 图书（其他格式返回 `FORMAT_NOT_SUPPORTED:`）；重算 `content_revision = sha256:<hex>:enc:<effective>` 并持久化至 `txt_book_metadata`，同步令旧进度锚点与 `search_index_state` 搜索指纹失效。 |

协议层补充：对流式资源（如 TXT `book/{book_id}/source`）支持 `OPTIONS` CORS 预检、`HEAD` 元数据查询与真正的 O(chunk) `Range` 字节分片（单次上限 4 MiB，暴露 `Content-Range, Content-Length, Accept-Ranges`），所有协议响应统一附加 `Content-Security-Policy: script-src 'none'; object-src 'none'; base-uri 'none'`。

## B3 受控诊断 Command（非稳定接口）

`get_b3_private_data_report` 只在显式启用 `b3-diagnostics` Cargo feature 的 release-like 诊断构建中注册，用于两台 arm64 真机的私有 data 精确分项取证；普通 release 不注册该 Command，因此它不计入稳定的 49 个生产 Command，也不能由前端产品功能调用。该 Command 无入参，返回 `B3PrivateDataReport`：`schema_version`、`book_count`、`total_bytes`、`database_bytes`、`source_cache_bytes`、`cover_cache_bytes`、`other_bytes`、`search_index_text_bytes` 和 `search_document_count`。`book_count` 只统计当前 SQLite `books` 行数，用来解释样本导入规模，不改变物理字节分类。

其中前五个字节字段是应用 data 根目录内 regular file 的物理字节分类，`total_bytes` 等于四个物理分类之和；`search_index_text_bytes` 复用现有搜索预算的 UTF-8 账面口径，位于 SQLite 内部，不重复计入 `total_bytes`。诊断路径只读取并通过 logcat 返回结果，不写入被测 data 根目录，不改变稳定 IPC、数据库 Schema 或发布制品内容。

## 错误契约

每个 Command 统一返回 `Result<T, String>`。错误字符串必须含稳定前缀和人类可读的简短详情：

| 前缀 | 含义 | React 行为 |
| --- | --- | --- |
| `BOOK_SOURCE_UNAVAILABLE:` | 文件不存在、不可读或 Android URI 持久权限无效 | 显示“文件已移动，请重新选择”，进入重新定位流程。 |
| `SAF_PERMISSION_DENIED:` | Android 文件选择已返回 URI，但无法取得持久读取权限，或插件无法确认授权 | 保持当前页面并提示重新选择；不得调用 `import_book`，不得持久化 URI。 |
| `BOOK_RELOCATION_MISMATCH:` | 新来源未通过大小、修改时间和 OPF 标识符验证 | 保留旧记录为 missing，提示选择正确文件。 |
| `BOOK_PARSE_FAILED:` | EPUB ZIP、container 或 OPF 无法解析 | 显示导入/打开失败，展示 `status_detail`。 |
| `BOOK_NOT_FOUND:` | `book_id` 无对应记录 | 回到书架并刷新列表。 |
| `NOTE_NOT_FOUND:` | `note_id` 无对应记录 | 刷新批注列表并保留阅读位置。 |
| `SERIES_NOT_FOUND:` | `series_id` 无对应记录 | 刷新系列列表。 |
| `TAG_NOT_FOUND:` | `tag_id` 无对应记录 | 刷新标签列表。 |
| `TAG_GROUP_NOT_FOUND:` | `group_id` 无对应记录 | 刷新标签组与标签列表。 |
| `READING_ACTIVITY_NOT_FOUND:` | `session_id` 无对应阅读活动，或已被历史删除 | 停止观察并丢弃本地活动句柄；不得自动补记时间。 |
| `READING_ACTIVITY_CONFLICT:` | 活动已结束、序列过旧/跳号或状态迁移冲突 | 停止当前活动并在下次正文可见时重新开始；不得重放未知区间。 |
| `VALIDATION_ERROR:` | 参数格式/值不合法，或系列、标签组、同组标签等唯一名称冲突 | 保留当前 UI，显示可操作错误。 |
| `BOOK_RESOURCE_NOT_FOUND:` | 请求的 EPUB 内部条目不存在或路径无效 | 资源加载失败或图片导出提示条目缺失；不暴露宿主路径。 |
| `BOOK_RESOURCE_LIMIT_EXCEEDED:` | EPUB、来源/封面缓存或搜索索引超过安全预算，或受控写入遇到存储耗尽 | 停止当前导入、读取或索引，保留旧状态并提示释放空间、清理可重建缓存或选择较小文件。 |
| `FORMAT_NOT_SUPPORTED:` | 当前 Phase 未实现该格式 | 返回书架并保留图书记录。 |
| `SEARCH_INDEX_UNAVAILABLE:` | FTS5、来源或索引任务不可用 | 显示状态并允许稍后重试或重建。 |
| `SEARCH_INDEX_CANCELLED:` | 已提交取消的任务在章节边界停止，状态详情保留该稳定前缀 | 保留已提交的部分结果，允许用户稍后重建。 |
| `SEARCH_INDEX_INTERRUPTED:` | 启动恢复发现上次进程在索引中断，状态重置为 `pending` 并保留该详情 | 显示可恢复状态，允许重新执行索引。 |
| `INTERNAL_ERROR:` | 已脱敏的内部错误 | 显示通用重试提示，不展示内部详情。 |

错误发生时不得把 Rust 堆栈、原始 SQL 或完整敏感 URI 传给前端。任何 Command 签名、模型字段或错误前缀变更必须同步修改本文件及前端镜像。

`epub_root_url` 资源协议的稳定 HTTP 状态映射为：`BOOK_SOURCE_UNAVAILABLE:` / `BOOK_RESOURCE_NOT_FOUND:` → 404，`VALIDATION_ERROR:` → 400（路径穿越在路由校验阶段为 403），`BOOK_RESOURCE_LIMIT_EXCEEDED:` → 413，`BOOK_PARSE_FAILED:` → 422，`FORMAT_NOT_SUPPORTED:` → 501，未知或 `INTERNAL_ERROR:` → 500。来源错误正文只保留白名单前缀与脱敏详情。
