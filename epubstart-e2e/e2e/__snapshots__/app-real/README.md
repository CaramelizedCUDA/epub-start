# app-real 快照基线说明

本目录是 `E2E_TARGET=app-real`（真实 Tauri 后端 + WebView2 引擎）的排版快照基线，与 `../app/`（Playwright Chromium 引擎）的基线各自独立。

- 8 个同名基线中有 7 个与 `../app/` 逐字节一致。
- `cjk-mixed__odd-1137x713@1.25__f16-single.json` 是唯一与 app 基线不同的条目：CJK 断行和页边界偏移（例如 `totalPages` 为 40 而 app 基线为 41），但探针显示两边视口、容器、iframe 尺寸和字体一致。
- 差异原因**推断**为 Chromium 156 与 WebView2 Edge 159 的排版引擎差异，尚未被直接证明（没有旧版 WebView2 可对照）。app-real 目标以真实引擎的输出为基线，因此该差异不视为仿真错误，也不应改成与 app 基线一致。
