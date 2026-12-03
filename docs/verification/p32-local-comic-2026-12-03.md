# P3.2 本地漫画（CBZ / Mihon 文件夹）验证记录

日期：2026-12-03。范围是本地漫画导入和逐页阅读，不是 Mihon 备份、在线源、CBR 或 PDF。

## 支持的布局

- 单个 `.cbz`，或只含图片（可带 `ComicInfo.xml`、封面和说明文件）的 `.zip`。入库格式是 `cbz`，不是 `zip`。
- 选中的文件夹像 Mihon 本地库：根上可以有 `cover.jpg/png/webp/gif` 和 `ComicInfo.xml`；每一话是子文件夹里的图片，或一个 `.cbz`/`.zip`。`卷/话/图片` 这种再套一层也会收成一话。
- 图片类型与 Mihon 本地源常见名单一致：jpg、jpeg、jpe、png、gif、webp、avif、heif、heic、jxl。
- `ComicInfo.xml` 的系列、标题、话数、作者、题材/标签、`Manga` 阅读方向会用到。没有 XML 时用文件夹名、文件名和自然排序（2 在 10 前面）。
- 阅读方向可以跟随漫画信息，也可以在阅读器里改成从左向右或从右向左。翻页是单页点击，或上下滚动。
- 系列名会挂到现有系列，题材和标签会挂到现有标签。进度用 `fixed_page` 页码。

不包含：RAR/CBR、Mihon 备份数据库、在线扩展、PDF。压缩包里如果混有 PDF 等非漫画文件，整包拒绝。

## 手动试用

1. 准备一个 Mihon 本地文件夹，例如 `系列名/cover.jpg`、`系列名/ComicInfo.xml`、`系列名/Chapter 1/001.jpg`、`系列名/Chapter 2.cbz`。
2. 桌面：书架「导入」选 `.cbz` 或图片 `.zip`；「文件夹」选上面的系列文件夹。
3. Android：导入选 CBZ/ZIP。文件夹用系统的「选择文件夹」。授权后应能列话、看封面、翻页。
4. 打开后确认封面、话序、从右向左（`Manga` 为 Yes 或 YesAndRightToLeft），退出再进应回到原来的页。

## 这次跑过的检查

命令在仓库根目录。Rust 使用本机 stable 1.100.1（仓库锁文件需要 edition 2024，环境里自带的 1.83 打不开）。

- `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib`：231 通过，0 失败。其中漫画目录、ComicInfo、路径安全和 ZIP/文件夹样例在 `formats::cbz`，图片 ZIP 识别在 `import_inspector`。
- `npm run typecheck`：通过。
- `npm run test:frontend -- --reader`：95 通过。`npm run test:frontend -- --library library`：6 通过。
- `npm run audit:check`：仍是 678 行 / 693 次，与登记一致。
- `npm run check:arch`：45 个文件，0 错误。

没有 Windows 或 Android 真机，所以没有手翻页，也没有 SAF 文件夹的运行态结论。Linux 桌面 GTK 依赖装上之后能编译 Rust 测试，但没有打开图形界面把一本书点完。
