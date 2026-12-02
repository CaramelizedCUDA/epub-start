# ADR 0003：ImportInspector、FormatRegistry 与来源/受管理原件生命周期

- 日期：2026-10-16（2026-12-02 经两轮审查修订并由用户正式批准）
- 状态：已接受（Accepted — 2026-12-02 批准；解锁 P3.1 TXT 统一导入契约与桌面单实例锁，P3.2/P3.5 仍按阶段门禁推进）
- 范围：P3.0 导入检查管线、多格式 IPC 契约演进、外层 ZIP 受管理原件策略与 Android SAF 目录树边界
- 相关规范：[ROADMAP.md](../../ROADMAP.md)、[ARCHITECTURE.md](../../ARCHITECTURE.md)、[DATABASE.md](../../DATABASE.md)、[IPC.md](../../IPC.md)、[CONVENTIONS.md](../../CONVENTIONS.md)、[CONTEXT.md](../../CONTEXT.md)、[SECURITY.md](../../SECURITY.md)

> [!NOTE]
> 本 ADR 已于 2026-12-02 获用户正式批准，解锁 **P3.1 TXT** 所需的 `ImportInspector`（EPUB/TXT 识别，其余归档稳定拒绝）、统一多格式导入 Command 族与桌面单实例锁。严禁定义 `BookFormat::Zip`；外层分发 ZIP 解包（P3.5）与图片 ZIP 漫画导入（P3.2）在各自阶段解锁前继续返回 `FORMAT_NOT_SUPPORTED:`。

## 背景

当前导入链路（`select_epub_sources` → `import_book`）与来源模型专为单文件 EPUB 设计：
1. `select_epub_sources`、`platform/desktop.rs`、`platform/android.rs` 和 `services/library_service.rs` 均假设所选来源为单个 `.epub` 文件，并硬编码 `BookFormat::Epub`。
2. `books.source_locator` 存储桌面绝对路径或 Android 单文档 `content://` URI（`source_kind IN ('desktop_path', 'android_content_uri')`）；Android `EpubSafPlugin.kt` 使用 `ACTION_OPEN_DOCUMENT` 与单文档持久权限。
3. 进入 P3 后，用户会选择 `.txt`、`.cbz`、`.pdf`、`.cbr` 以及外层 `.zip`（可能是单书包装、多书分发包或纯图片漫画归档），未来还可能在 P3.2 专项中涉及散图/图片文件夹。若不将「来源识别/拆包」与「格式解析」解耦，或把临时解包路径当作永久 `source_locator` / 可淘汰缓存，将导致数据静默丢失、EPUB 被通用 ZIP 误拆、以及旧 EPUB IPC 语义被破坏。

## 决策

### 1. 导入检查管线：`ImportInspector` → `ImportCandidate[]` → `FormatRegistry`

严格按 [ROADMAP.md](../../ROADMAP.md) 与 [ARCHITECTURE.md](../../ARCHITECTURE.md) 确立四段式单向管线，分离「容器检查」与「格式处理器」：

```text
SelectedSource（桌面路径 / Android SAF 单文档 / 未来 P4 远程受控缓存）
  -> ImportInspector（只读检查字节签名与容器结构，不落库）
  -> ImportCandidate[]（候选列表、识别结果、歧义与拒绝原因）
  -> 用户确认（单候选取默认确认，多候选/纯图片 ZIP/混杂归档显式预览确认）
  -> FormatRegistry -> 对应格式导入服务（EPUB / TXT / CBZ / PDF / CBR）
```

**强制识别顺序与防误判规则**：
1. **禁止 `BookFormat::Zip`**：`.zip` 在领域模型中永远不是图书格式，只能是「外层分发容器」或「纯图片漫画归档」。数据库 `books.format` 保持 `('epub', 'txt', 'pdf', 'cbz', 'cbr')` 不变。
2. **EPUB 优先于通用 ZIP 检查**：虽然 EPUB 底层是 ZIP 容器，但 `ImportInspector` 必须先检查 EPUB 魔数与结构（`mimetype` = `application/epub+zip` 与 `META-INF/container.xml`）。符合 EPUB 结构的 `.epub`（乃至误改扩展名的 EPUB）直接识别为 `BookFormat::Epub`，**严禁交由外层 ZIP 规则解包**。
3. **内容优先于扩展名/MIME**：`.cbz` 必须检查归档条目是否为受支持图片；仅含受支持图片的 `.zip` 识别为「漫画归档候选」，经用户确认后以 `BookFormat::Cbz` 语义入库（P3.2）；含受支持图书的 `.zip` 留至 P3.5 处理：
   - 仅含一本受支持图书（EPUB/TXT/PDF）：生成单个解包候选，按内部真实格式入库；
   - 含多本受支持图书：返回多个 `ImportCandidate` 供前端展示候选预览并逐项确认/报告结果；
   - 图片、图书与附件混杂：首版要求用户明确选择或安全拒绝，不得猜测；
   - 加密归档、符号链接、绝对路径、路径穿越、重名/大小写冲突、嵌套超过 1 层或超安全预算的归档直接拒绝（[SECURITY.md](../../SECURITY.md)）。
4. **归档元数据垃圾过滤与原始字节文件名解码（Probe A / Probe B 实测硬要求）**：
   - **过滤 OS 打包元数据垃圾**：Probe A 在仓库真实分发包 `测试文档存放处/txt/1-4+外传.zip`（14 个条目）中实测发现 **6/14 个条目为 macOS AppleDouble 二进制垃圾文件**（`__MACOSX/._*.txt`，魔数 `00 05 16 07`）。`ImportInspector` 在分类归档（判断纯图片/单书/多书/混杂）前**必须忽略 `__MACOSX/` 目录、`._*` AppleDouble 条目、`.DS_Store` 与 `Thumbs.db`**，避免把合法漫画或小说分发包误判为「混杂/损坏文件」。
   - **从 `entry.name_raw()` 解码 ZIP 文件名**：Probe B 扫描仓库全部 41 个真实归档后实测发现，**14/14 个非 ASCII ZIP 条目**（均位于 `1-4+外传.zip`）的通用位标志 **`GPBF bit 11 (is_utf8)` 均为 `false`**，尽管其原始字节本身就是有效 UTF-8；而直接核查 `zip-0.6.6/src/read.rs:1063-1065` 证实，`zip` crate 在 `is_utf8 == false` 时默认按 CP437 解码，会**100% 破坏 macOS 未置位 UTF-8 文件名与 Windows GBK 中文文件名**。因此 `ImportInspector` 必须直接读取 `entry.name_raw()`，优先执行严格 `std::str::from_utf8()`，失败后再走 CP437/GBK 展示名回退（CBZ/ZIP 内部寻址与重名冲突校验应结合规范化名称与条目索引，避免解码歧义）。
5. **未解锁格式保持稳定拒绝**：按阶段顺序（P3.1 TXT → P3.2 CBZ → P3.3 PDF → P3.4 CBR → P3.5 ZIP 分发包）逐步在 `FormatRegistry` 启用；尚未解锁的格式继续返回稳定 `FORMAT_NOT_SUPPORTED:`，不注册占位处理器。

### 2. 永久来源 vs 受管理原件（Managed Original）所有权决策

[ROADMAP.md](../../ROADMAP.md) P3.0 要求在实施前明确外层分发 ZIP 解包后的永久来源策略。对比两种方案：

| 方案 | 优点 | 缺点与风险 | 判定 |
| --- | --- | --- | --- |
| **A. 保留原归档 + 条目路径引用**（不保留独立原件） | 不多占应用数据目录空间 | 每次打开需嵌套打开外层 ZIP + 内层 EPUB/PDF（双层 `Read + Seek` 无法直接对压缩内层随机 seek，大书仍须整本解压到缓存）；外层分发包被用户删改或 Android SAF 权限撤销后，已导入的多本书同时失联且无法按单书 `relocate_book` 语义恢复 | **不采用**（高复杂度且破坏既有单书来源与重新定位语义） |
| **B. 受管理原件（Managed Original）**（仅对从外层分发 ZIP 提取出的单本内容生效） | 提取后的 EPUB/TXT/PDF 成为独立本地文件，完全复用既有 `Read + Seek`、指纹、`SourceLease` 与单书生命周期；用户删除原始下载 `.zip` 后已入库图书仍安全可读；与可重建缓存彻底隔离 | 占用应用数据空间（与用户自主复制等价，需在导入确认 UI 中明确告知大小与空间占用） | **采用（推荐）** |

**受管理原件生命周期铁律**：
1. **原生直选文件不复制为受管理原件**：用户直接选择的 `.epub`、`.txt`、`.pdf`、`.cbz`、`.cbr`（含作为整体漫画归档导入的纯图片 `.zip`）继续保留用户外部来源（桌面路径或 Android SAF `content://` URI），沿用现有 `relocate_book` 与 Android 私有来源缓存机制。
2. **外层分发 ZIP 提取内容采用受管理原件（两阶段提交意图 + 确定性启动对账）**：仅当 P3.5 从外层分发 `.zip` 解包内部图书时，为彻底闭合「已原子改名移入 `managed-originals/` 但 SQLite `COMMIT` 前进程崩溃」的孤儿窗口，强制按下列协议执行：
   - **暂存隔离**：解包与内容校验先在 `$APPDATA/import-staging/<task_id>/` 完成；**暂存路径严禁写入 `books.source_locator`**。
   - **阶段 1（落盘前写意图日志）**：在将文件从暂存目录移入 `$APPDATA/managed-originals/<book_id>.<ext>` **之前**，先在 SQLite 追加的 `pending_managed_imports` 意图日志表写入一条已提交记录（`id`、`book_id`、限定为受管理目录直接子路径的 `target_rel_path`、`staging_rel_path`、`created_at`）。
   - **阶段 2（原子落盘 + 原子提交入库）**：执行从暂存文件到 `$APPDATA/managed-originals/<book_id>.<ext>` 的同文件系统原子 `rename` + 目录 `sync`；随后在单一 `BEGIN IMMEDIATE` 事务中插入 `books` 行（通过追加迁移合法扩展 `source_kind = 'managed_original'`）并**原子删除**对应的 `pending_managed_imports` 意图行。
   - **确定性启动对账（仅清扫明确未提交的意图项，严禁盲扫 `managed-originals/`）**：应用启动时，**仅在取得单实例排他锁、数据库正常打开且通过一致性/迁移检查之后**，扫描 `pending_managed_imports` 表（以及残留的 `$APPDATA/import-staging/` 目录）：
     - 若意图行对应的 `book_id` 在一致性快照的 `books` 表中**不存在**（说明在 `rename` 后、`books` 提交前崩溃或事务回滚），则仅删除该意图行明确登记且校验位于 `$APPDATA/managed-originals/` 内的 `target_rel_path` 文件及其暂存副本，再删除意图行；
     - 若 `book_id` **已存在**于 `books` 表中，则保留受管理原件不动，仅清理多余的意图行与暂存副本；
     - **安全红线**：**严禁对 `$APPDATA/managed-originals/` 执行无日志依据的盲目目录清扫**（尤其当数据库损坏、不可读或迁移未完成时），确保任何已提交的用户唯一原件绝不会被误删。
   - **绝对不进入可淘汰缓存**：`$APPDATA/managed-originals/` 独立于 `source_cache_entries`（512 MiB 硬上限）和 896 MiB 可重建缓存预算，**禁止 LRU 淘汰或自动清理删除用户唯一副本**；仅当用户显式调用 `delete_book` 时通过下方对称删除协议清理。
   - **对称可恢复删除协议（两阶段删除意图日志）**：为闭合 `delete_book` 在「SQLite 删行提交后、磁盘文件删除前」崩溃留下的孤儿原件窗口，对称引入 `pending_managed_deletions` 意图日志表（`id`、`book_id`、限定为 `$APPDATA/managed-originals/` 直接子路径的 `target_rel_path`、`created_at`）：
     - 用户删除 `source_kind = 'managed_original'` 图书时，在**同一 `BEGIN IMMEDIATE` 事务**内先写入 `pending_managed_deletions` 意图行、再删除 `books` 行（级联清理关联表）并 `COMMIT`；
     - 事务提交后再删除磁盘原件（忽略 `NotFound`），删除成功后清除对应意图行；
     - 启动对账在确认单实例排他与数据库健康后，扫描 `pending_managed_deletions`（核对 `book_id` 已不在 `books` 表且路径合法位于 `$APPDATA/managed-originals/` 直接子路径下），补删残留文件并清除意图行。崩溃既不会产生悬空书目，也不会永久残留孤儿大文件。
3. **进程级单实例限定（消除多实例启动对账竞态，零新增依赖）**：
   - 核查现行实现确认：Android 端已在 `AndroidManifest.xml` 声明 `android:launchMode="singleTask"` 并由系统保证单进程；但桌面端（Windows / Linux）`src-tauri/src/lib.rs` 当前未施加单实例限制，双开会导致第二实例共用同一 `$APPDATA` 数据库，并在第一实例处于「`rename` 完成、SQLite `books` 未提交」窗口时由第二实例启动对账误删活跃导入原件。
   - **决策（用户初审确认：限定单实例，不做多实例并发租约方案）**：桌面端在 `lib.rs` 启动路径中、**早于打开 SQLite、执行迁移及运行任何启动对账之前**，对 `$APPDATA/.instance.lock` 获取操作系统独占文件锁（直接使用 Rust 1.89+ 标准库 `std::fs::File::try_lock()`，当前工具链 Rust 1.97.1 已实证可用，**零新增依赖**；锁文件句柄由 `AppState` 持有，正常退出或进程崩溃均由操作系统内核自动释放，无陈旧锁文件问题）。若返回 `TryLockError::WouldBlock`，第二实例立即以明确提示退出，严禁访问数据库、`managed-originals/` 或 `import-staging/`。若后续需要「桌面双开时自动唤起聚焦已有窗口」体验，再单独按 [CONVENTIONS.md](../../CONVENTIONS.md) 白名单提案评估 `tauri-plugin-single-instance`。
4. **多候选逐项事务语义**：多书分发包导入按每个候选独立事务提交，单本失败或超预算不影响其他有效候选，返回逐项成功/失败明细供 UI 展示。

### 3. 多格式 IPC 契约演进（严守 Phase 1 向后兼容）

按 [IPC.md](../../IPC.md) 第 142–144 行要求：**不得偷偷扩展 `select_epub_sources` / `import_book` 改变既定 Phase 1 EPUB 语义**。P3 引入独立的新增 Command 族（仅在对应阶段获批后注册，P3.0 不注册 stub）：

| 规划 Command（P3 草案） | 职责与关键语义 | 阶段 |
| --- | --- | --- |
| `select_import_sources` | 桌面使用支持当前已解锁格式扩展名的系统对话框；Android 通过 `EpubSafPlugin` 扩展多 MIME 选择（仍坚持单文档 `ACTION_OPEN_DOCUMENT` + `takePersistableUriPermission` 成功后才返回）。取消返回空数组 | P3.1 |
| `inspect_import_sources` | 接受 `SelectedSource[]`，调用 `ImportInspector` 只读检查，返回 `ImportInspectionResult`（含 `inspection_id`、`ImportCandidate[]`：建议标题、真实 `BookFormat`、是否漫画归档、文件大小、歧义提示、可导入/拒绝原因）。不写库、不留永久文件 | P3.1（单文件） / P3.2（图片 ZIP） / P3.5（多书 ZIP） |
| `commit_import_candidates` | 接受 `inspection_id` 与用户确认的候选 ID 及选项（如图片 ZIP 确认按 `cbz` 导入、TXT 编码覆写），逐项事务导入并返回逐项结果（`imported: Book[]`、`failed: ImportCandidateFailure[]`）；取消或结束后清理暂存并尽力释放未采纳的 Android SAF 权限 | P3.1+ |
| `cancel_import_inspection` | 取消进行中的大归档检查/解包并清理私有暂存 | P3.5 |

- 既有 `select_epub_sources` 与 `import_book` 在过渡期内保持原签名与行为，保障既有 EPUB 测试与前端回退路径稳定；待全部调用方迁移完成后再单独评审是否废弃。P3.1 TXT 起直接走上述统一新契约（单候选无歧义时前端自动提交以减少额外弹窗摩擦，用户初审确认）。
- `relocate_book` 同步扩展各格式的内容身份校验规则（不再假定所有格式都有 OPF `package_identifier`：TXT/PDF/CBZ/CBR 在元数据不完整时使用内容哈希/结构指纹而非仅凭文件名关联）。

### 4. Android SAF 目录树与散图文件夹严格隔离（P3.2 专项边界）

按 [ROADMAP.md](../../ROADMAP.md) P3.2 与多格式研究报告第 3.4 节核实结果：
- 现有 `source_kind = 'android_content_uri'` 专指 `ACTION_OPEN_DOCUMENT` 取得的单文档 URI，依赖单个 `ParcelFileDescriptor.detachFd()` 移交 Rust `File`。
- Android 选择散图/图片文件夹必须使用 **`ACTION_OPEN_DOCUMENT_TREE`** 与 `DocumentFile.fromTreeUri`，其持久授权模型、子项枚举、增删页检测与单文档 `open_source_file -> File` 完全不同。
- **硬边界决策**：
  1. **严禁将 `tree URI` 混入现有 `android_content_uri` 或复用单文档 `SourceLease` / `open_source_file` 语义**。
  2. P3.2 优先交付单文件 **CBZ 与纯图片 ZIP**（完全复用单文档 SAF 链）。
  3. 散图文件夹支持必须单列 P3.2 专项设计（新增独立的 `source_kind` 枚举如 `desktop_directory` / `android_document_tree`、稳定页序与增删页规则、`EpubSafPlugin.kt` tree 授权与子文档 FD 访问协议，并完成真机 SAF tree 验收），未完成专项设计与设备验证前不承诺文件夹漫画支持。

## 后果

- **正向**：EPUB 永远不会被通用 ZIP 检查误拆；用户从外层分发 ZIP 导入的图书受「受管理原件」保护，不会被缓存 LRU 意外淘汰；Phase 1 EPUB IPC 契约零破坏；Android 单文档 SAF 与目录树 SAF 权限模型清晰隔离。
- **约束**：需要新增 `$APPDATA/import-staging/`、`$APPDATA/managed-originals/` 目录管理、`pending_managed_imports` / `pending_managed_deletions` 两阶段意图日志与确定性启动对账（禁止盲扫受管理目录），并在桌面端启动时先获取 `$APPDATA/.instance.lock` 独占文件锁（单实例限定）。V6（或 P3.5 追加迁移）在 `books.source_kind` 的 `CHECK` 约束中通过表重建合法追加 `'managed_original'`（不能改写 V1），**必须严格执行 [ADR 0002](0002-multi-format-model-and-locations.md) §2.4 外键安全重建规程**（事务外 `PRAGMA foreign_keys = OFF`、`CREATE books_v6 -> INSERT -> DROP books -> ALTER RENAME`、提交前 `PRAGMA foreign_key_check` 归零、事务外恢复 `PRAGMA foreign_keys = ON`，并由含已填充 `reading_progress`/`notes`/`book_reading_settings`/`book_series`/`book_tags`/`reading_activity_sessions` 的 V5→V6 保活测试验证零级联删除）。
- **用户签批决策（2026-12-02 已生效）**：(1) 外层分发 ZIP 采纳「受管理原件（方案 B）」，同步吸收删除对称意图日志，并以桌面单实例锁（`File::try_lock()`）而非多实例并发租约消除对账竞态；(2) P3.1 单文件 TXT 直接采用 `select_import_sources` + `inspect_import_sources` + `commit_import_candidates` 统一新契约（单候选无歧义一步自动提交）。
