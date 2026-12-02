# v0.2.0 发布候选验证记录 — 2026-11-19

- 状态：**发布候选（未正式签名、未打 tag、未发布至 GitHub）**
- 范围：基于 `main` (`c707cca`) 加本轮 `v0.2.0`（Android `versionCode = 2000`）2B 死代码清理、3A 契约/审计修复与版本号升级，面向 **Windows x64** 与 **Android arm64-v8a**；采用 `GPL-3.0-only` 许可，无新增生产运行时依赖，不解锁 P3 多格式代码。

## 变更范围（相对 v0.1.0 / `ed7e300`）

1. **已合入 `main`（`eb2d1b9`..`c707cca`）**：
   - `protocol/mod.rs` URI 百分号解码（`eb2d1b9`）与图片查看器 URL 编码修复（`90e34fe`）。
   - 纸与墨 UI 重构与分页/恢复修复（`9ef66cf` / `415c704`）：`BookActionsSheet`、`ReaderChrome`、`ReaderSettingsPanel`、`pagination.ts`、初始恢复重排队列、`MainActivity.kt` 真实安全区与系统栏主题同步、PI-01..04 及 10-11 三项审阅修正。
   - 重排锚定列窗口与分页页校正修复、Playwright E2E 套件（`epubstart-e2e/`，嵌入 NotoSansSC 子集字体与基线快照）及暂存区门禁（`8c12282`、`9e64fa2`、`ec82ed4`）。
2. **2026-11-19 候选收口改动（工作区待用户提交）**：
   - **2B 死代码清理与真实滑动回归**：移除 `src/features/reader/EpubReader.tsx` 与 `src/index.css` 中无效的 `pageTurn` 控制器/状态分支、`contentDriven` 死 CSS，消除 `handleSaveImage` 重复实现，并删除零调用的死桩文件 `src/features/reader/engine/pageTurn.ts`；将 `scripts/frontend-tests/pageTurn.test.cjs` 重写为直连真实 `EpubReader.tsx` + `imageInteractions.ts` 的滑动提交/取消/陈旧会话防护测试（隔离注入 drop-nav / double-nav / stale-guard 三类缺陷红→绿自证），并将全部被测生产文件（`src/lib/tauri.ts`、`EpubReader.tsx`、`reflow.ts`、`imageInteractions.ts`）纳入 `scripts/test-frontend.mjs` 指纹哈希。清理后 `dist/` 由 `667,769 B` 降至 `666,877 B`（`-892 B`）；后续测试与死桩删除未修改任何运行时包文件，`dist/` 保持逐字节一致（同 4 个哈希文件），因此下方新构建的 `v0.2.0` Windows EXE 与 Android arm64 APK/AAB 无需重编、继续有效。
   - **3A 契约/审计对齐**：`src-tauri/src/services/reading_activity_service.rs:243-268` 合并为单一穷尽 `match period`，消除第 254 行防御性 `unreachable!()`（全量生产代码 `0` 处 `.unwrap()`、`0` 处 `unreachable!()`）；`src/lib/tauri.ts` 的 `knownPrefixes` 补齐 `SEARCH_INDEX_CANCELLED:` 与 `SEARCH_INDEX_INTERRUPTED:`（与 [IPC.md](../../IPC.md) 19/19 一致），并在 `scripts/frontend-tests/seriesSearch-closeout.test.cjs` 完成红→绿自证（修前 `83/85`、修后 `90/90`）。
   - **版本号升级**：`package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json` 升级至 `0.2.0`（Tauri v2 自动计算 Android `versionCode = 2000`）。
   - **2A 基线刷新与治理文档同步**：因 2B 清理后 `dist/` 仍为 `666,877 B`（相对 2026-08-22 B2 基线 `595,644 B` 为 `+11.96%`，超出 `+10%` 增幅门禁、远低于 `2 MiB` 绝对上限），按 [ROADMAP.md](../../ROADMAP.md) 第 119–121 行与 [ARCHITECTURE.md](../../ARCHITECTURE.md) 第 94 行，经用户批准「先 2B 后 2A」刷新 `release-baselines/android-arm64-release.json`（保留 `schemaVersion: 1`、全部 12 项工具链锁与全部 4 项上限），并已同步登记于 [ROADMAP.md](../../ROADMAP.md) 与 [SECURITY.md](../../SECURITY.md)。同时已将 `.review/` 加入 `.gitignore`，确保原始审阅记录不进入发布提交或源码归档。

## 2026-11-19 已执行验证（全部通过）

| 检查项 / 命令 | 结果 | 退出码 | 耗时 | 关键数据与证据 |
| --- | --- | ---: | ---: | --- |
| `npm run typecheck` | PASS | 0 | — | `tsc --noEmit` 0 错误 |
| `npm run check:arch` | PASS | 0 | — | 39 个文件（已删死桩 `pageTurn.ts`），0 error，0 warning |
| `npm run test:frontend` | PASS | 0 | — | **90/90**（`library` + `reader`，含 `mapError` 搜索前缀及真实 `EpubReader` + `imageInteractions` 滑动提交/取消/陈旧会话红绿用例；source `af422c7c13b9`，已哈希 `tauri.ts`/`EpubReader.tsx`/`reflow.ts`/`imageInteractions.ts`） |
| `npm run audit:check` | PASS | 0 | — | `678` 行 / `693` 次调用（100% 位于 `#[cfg(test)]`，与 `BACKEND_AUDIT.md` / `TODO.md` 一致） |
| `cargo fmt --manifest-path src-tauri/Cargo.toml --check` | PASS | 0 | — | 格式无漂移 |
| `cargo test --manifest-path src-tauri/Cargo.toml` | PASS | 0 | — | **199 passed; 0 failed** |
| `npm run check:fast` | PASS | 0 | 63.16s | 涵盖上述快速项 + `test:e2e:unit`（16/16 + selftest 5/5+4/4）+ `test:gate`（6/6） |
| `node epubstart-e2e/scripts/e2e.mjs harness` | PASS | 0 | 39.05s | **8 passed**, 16 skipped, 0 failed |
| `node epubstart-e2e/scripts/e2e.mjs app` | PASS | 0 | 151.41s | **24/24 passed**（确认 2B 清理零快照/重排/点击区回归） |
| `npm run tauri -- build --no-bundle --ci -- --locked` | PASS | 0 | 206.18s | 产出新 Windows x64 `v0.2.0` `epub-start.exe` 与 `dist/`（199 modules，4 文件，`666,877 B`） |
| `npm run tauri -- android build --target aarch64 --ci -- --locked` | PASS | 0 | 213.0s | 产出新 `v0.2.0` `aarch64` `.so`（确认内嵌 `index-Fs1S_QDb.js` 与 `index-QOF-o3S0.css`） |
| `.\gradlew.bat :app:assembleArm64Release :app:bundleArm64Release :app:lintArm64Release -x rustBuildArm64Release` | PASS | 0 | 449.1s / 160.95s | 清除忽略目录 `main/assets/` 残留旧副本（减包 ~195 KB）；**lint 0 errors, 37 warnings, 1 hint** |
| 刷新前 `npm run audit:android-release` | FAIL（预期） | 1 | — | 唯一失败项：`distBytes +11.96% > 10%`（APK `+1.39%`、AAB `+1.38%`、Cargo `.so` `+1.93%`、打包 `.so` `+1.79%`） |
| 刷新后 `npm run audit:android-release` | **PASS** | 0 | 1.63s | 5 项指标 `0.00%`；工具链 12/12 精确匹配；`arm64-v8a` 单 ABI；`AArch64` ELF 0 禁止调试段与禁止 payload |

## 当前候选制品（未正式签名）

| 制品 | 路径 | 字节 | MiB | SHA-256 |
| --- | --- | ---: | ---: | --- |
| Windows x64 Release EXE | `src-tauri/target/release/epub-start.exe` | `12,667,904` | `12.081` | `9EC2110761329D1DA7F06DD5F16ED474D880E46649657C0EA9049E54AA6227DF` |
| Android arm64 Unsigned APK | `src-tauri/gen/android/app/build/outputs/apk/arm64/release/app-arm64-release-unsigned.apk` | `11,717,768` | `11.175` | `88D5645EA213A5E1036DC2366F3A16D258D2A4A2959CDEA9313F809561028298` |
| Android arm64 Release AAB | `src-tauri/gen/android/app/build/outputs/bundle/arm64Release/app-arm64-release.aab` | `11,522,542` | `10.989` | `F864157A8F66EC3F827D2B9EC77C6D8F8E9D6E31D3DD9AF7081CFCE7A7E77284` |
| Cargo `aarch64` Release `.so` | `src-tauri/target/aarch64-linux-android/release/libepub_start_lib.so` | `13,291,368` | `12.676` | `78AA7549515F46606DE695BF770636CAEB00E05B62EB0A3592D53E36E12ACD31` |
| APK/AAB 打包 `.so` | `lib/arm64-v8a/libepub_start_lib.so` | `9,111,944` | `8.690` | —（AAB 符号元数据 `12,899,040 B` / `12.301 MiB`，不安装到设备） |
| 前端 `dist/`（4 文件） | `index.html` (`506`), `epubjs-D4cINunX.js` (`290,232`), `index-Fs1S_QDb.js` (`334,485`), `index-QOF-o3S0.css` (`41,654`) | `666,877` | `0.636` | 内嵌于 `.so` 与 EXE |

- `aapt2 dump badging` 核验：`package: name='com.epubstart.reader' versionCode='2000' versionName='0.2.0'`，`minSdkVersion='24'`，`targetSdkVersion='36'`。
- 构建副作用核对：Android 交叉编译期间 `tauri_build::build()` 曾覆写 `src-tauri/gen/schemas/acl-manifests.json`（移除桌面 `"dialog"` 键），随后经桌面 `cargo check --manifest-path src-tauri/Cargo.toml` 恢复与 `HEAD` 逐字节一致（SHA-256 `D3EACE193B1E…`，`git diff -- src-tauri/gen/schemas/` 为空），且二次复跑 `npm run audit:android-release` 通过。

## 证据复用、非正式自用记录与待签发项

- **复用有效证据（按 [VERIFICATION.md](../VERIFICATION.md) 第 44 行不重跑）**：B1/B2 Android SAF 持久权限、来源/封面缓存硬上限与 LRU、ENOSPC / SQLite `SQLITE_FULL` / 2 GiB 受控 AVD 压力、V1–V5 数据库迁移回滚（上述 Rust 模块与 `EpubSafPlugin.kt` 自 `v0.1.0` 以来均未改动）；以及 2026-10-09–10-11 Android API 35 AVD 的 PI-01..04 边界记录（[纸与墨重构记录](ui-paper-ink-2026-10-09.md)）。
- **Windows 运行态快速核验（2026-11-19，用户实测）**：用户于 2026-11-19 直接运行本次新构建的 `v0.2.0` `src-tauri/target/release/epub-start.exe`，确认基本开书与正文阅读正常（“至少能正常看书”）。
- **Windows WebView2 完整交互冒烟（2026-12-01，5/5 PASS，已补测）**：`epubstart-e2e/smoke/run.mjs` 驱动本次新构建的真实 `v0.2.0` `epub-start.exe`（`--remote-debugging-port` 经 WebView2 CDP + Playwright，零新增依赖），原生文件对话框由 `smoke/fill-dialog.ps1`（PowerShell UIAutomation，按 `#32770` 类名定位）自动填充；全程将真实 `%APPDATA%\com.epubstart.reader\` 改名换出、跑完后逐字节还原（核验 258,048 B 数据库 + 8 封面完整、无残留）。五场景全绿：`SHELF-01` 空库导入开书返回、`IMPORT-百分号路径`（空格+中文+β 文件名 EPUB 导入开书正常）、`READER-01` 快速切书翻页（页码指示器推进）、`IMAGE-01` 图片查看器、`READER-02` 字号调整后杀进程重启——**字号持久化且阅读位置恢复在同一内容上**（`position restored on same content`）。证据日志：`epubstart-e2e/test-results/smoke-2026-12-01T12-08-58-336Z.log`。调试期间的四处失败均为 harness 选择器/断言问题（modal 正确拦截越界点击、epub.js 分栏 DOM 不随翻页变化等），无产品缺陷。
- **2026-11-17 个人自用升级线索（非正式验收）**：维护者已于 2026-11-17 在个人手机上以正式签名原地升级 `c707cca`（`versionName=0.1.0` / `versionCode=1000`）arm64 APK（`target/self-update-20261117/`，保留自 2026-08-24 的应用数据），但未编写运行态检查日志，且早于本次 `v0.2.0` 改动，不替代下方待办冒烟。
- **正式签发前必完成项**：
  1. ~~**Windows WebView2 完整交互冒烟**~~（**2026-12-01 已完成**，5/5 PASS，见上条补测记录）。
  2. **Android 正式签名与升级冒烟（2026-12-02 已以 AVD 替代真机完成核心项，见下方补记）**：~~安装到真实 Android 设备~~。真机触控翻页、章内页码（PI-01）、继续阅读文案（PI-02）、安全区（PI-03）、深浅色系统栏图标（PI-04）按证据复用 2026-10 AVD 边界记录（相关模块未改动）；真机独有价值仅剩 OEM WebView 差异与硬件触摸手感，待真机可用时可选补测。
- **Android 正式签名与 AVD 升级冒烟（2026-12-02 补记，核心项 PASS）**：找回维护者正式签名材料（`D:\epub-start-deliveries\private\android-signing\`，非仓库），keytool 验证证书 SHA-256 与上文发布记录逐字节一致。按 [BUILDING-v0.1.0](../releases/BUILDING-v0.1.0.md) 流程对本次 `app-arm64-release-unsigned.apk` 嵌入许可文件、`zipalign -P 16 -f 4`、`apksigner` v2/v3 签名：产出 **`EpubStart-0.2.0-android-arm64.apk`（12,016,653 B，SHA-256 `3b70fa7d40cc9e1b4ad2dc375c6ad547bb7a8c50a346dbaae17ae48ae6abaf0d`）**，`apksigner verify` 通过且 signer 证书指纹为发布记录值 `ecaffd7e…c5ca`，zipalign `-c` 复检通过。升级测试环境为新建 `EpubStart-v020` AVD（Android 15 / API 35 / x86_64 google_apis，**ARM 翻译层实测可运行 arm64 正式 APK**）：先安装 v0.1 公开版 `EpubStart-0.1.0-android-arm64.apk`（versionCode 1000），移植维护者真实书架数据（Windows 端同构 24 表 SQLite，8 书 + 1 批注 + 8 封面；书架完整渲染验证 v0.1.0 读取正常），随后 `adb install -r` 覆盖安装签名版 v0.2.0——**系统接受升级（签名链连续），versionCode 2000 / versionName 0.2.0，8 书 + 1 批注全数保留，书架重启后完整渲染全部书目与批注入口**。证据归档 `D:\epub-start-deliveries\private\avd-upgrade-smoke-20261202\`（签名 APK、升级前后数据库快照、升级后书架截图）。**诚实边界**：（a）种子数据经 root 移植而非 UI 导入——因该模拟器上 v0.1.0 的 SAF 导入调用在应用层失败（系统 picker 用完全相同 intent 组成手动触发正常打开；真实设备导入历来正常，疑似 x86 翻译层与应用/插件交互问题，未证实根因，v0.2.0 上快速复测未复现横幅但也未拉起 picker，留待真机核验，不构成 v0.2.0 回归证据——v0.1.0 已发布版同样表现）；（b）未在升级后实际开书阅读（移植数据无 source-cache，书源路径为 Windows 形态）；（c）WebView 内小目标 tap 自动化不稳定，未做设置项翻转持久化验证。
  3. ~~**Git 提交、打 `v0.2.0` tag、生成源码/校验归档与公开 Release**~~（**2026-12-02 已由用户授权执行完成**）。
- **正式发布记录（2026-12-02）**：`main` 推送至 `65ce7d659860b736fa953321209b1e6fc6ed3739`；annotated tag `v0.2.0`（`7bbc5fdf`）指向同一提交，本地 main、云端 main、tag 三者一致。GitHub Release `v0.2.0` 已公开，7 个发行文件全部上传：Windows x64 ZIP（`EpubStart.exe` + 许可文件 + 开始使用指南，EXE 无 Authenticode 沿用首版声明）、正式签名 Android arm64 APK、源码归档（`git archive` tag 本身）、第三方许可证与第三方源码归档（依赖树与 v0.1.0 逐字节一致，含 lock 文件 diff 佐证，故许可/来源归档原文复用并已在 manifest 注明）、`build-manifest.json` 与 `SHA256SUMS.txt`。GitHub 侧 7 文件大小全部与本地一致，并下载 APK 实测 SHA-256 `3b70fa7d…` 与本地逐字节吻合。签名 APK 原载荷 921 条目在签名后逐字节不变（zipalign + v2/v3 仅追加签名块）。真机冒烟按用户决策不在发布前执行，由用户发布后自用实测。
- **明确未覆盖范围（不补勾历史 E5–E11 全矩阵）**：Linux 桌面、iOS、旧 Android 9 全矩阵、固定/混合版式与 RTL/双页完整真机矩阵、长期耗电/性能、早期触控偶发未响应归因及用户原样本 issue #3。

## Codex 两轮独立审查闭环与影响评估（2026-11-30 补记）

按《Codex Reviewer 协作协议》对本轮候选改动执行两轮 `codex review --uncommitted`（gpt-6.2-sol），原始记录留存于本地 `.review/`（已被 `.gitignore` 隔离，不进提交与源码归档），逐条处理记录见 `.review/fixes.md`：

- **第一轮**（2026-11-19，exit 0）：**P0: 0，P1: 0，P2: 5，P3: 0**；5 项 P2 均为 P3.0 草案（Proposed）加固建议，按协议只记录不修。
- **第二轮**（2026-11-30 补跑，exit 0；11-19 首次尝试因 Codex 额度中断，未计为已审查）：**P0: 0，P1: 0，P2: 3，P3: 1**。
- **第二轮发现的影响性核查**（2026-11-30 按实际代码路径与可复现证据逐条验证）：
  1. **测试质量 P2**——前提属实（两个搜索索引前缀在 Rust 中仅写入 `error_detail`，从不作为 invoke 拒绝），但**无生产 bug**：`seriesSearch.ts:62-65` 直接解析 `error_detail` 正确停止轮询，且修前已有同形态负载的中断停轮测试；审查者漏看该项既有覆盖，真实级别约为测试纯净度。`tauri.ts` 前缀镜像为无害防御性对齐。
  2. **多实例竞态 P2（ADR-0003）**——属实：当前应用无单实例强制，桌面多进程可共用同一 app-data 数据库；批准 ADR-0003 前须补跨进程互斥或评审单实例插件替代方案。对 v0.2.0 零影响（机制尚不存在）。
  3. **PDF.js 内存 P2（ADR-0004）**——经 pdf.js v6.4.299 源码逐行验证完全属实：首包为无 Range 普通 GET，`ChunkedStream` 构造按文件全长 `new Uint8Array(length)` 预分配。**ADR-0004 对 PDF 的「O(chunk) 内存」主张不成立**，P3.3 验收标准须按「文件全长 backing store + 渲染缓冲」重写；不推翻 PDF 支持本身。
  4. **UTF-8 flush P3（ADR-0002）**——已复现：`stream: true` 解码静默吞掉末尾半字符，仅最终 flush 抛错；P3.1 实施时覆盖即可。
- **结论**：两轮审查均为 0 P0/0 P1，四项发现全部不影响本候选；草案相关项待 P3.0 ADR 正式评审时吸收。候选源码、测试与构建证据不因审查发现改变。
