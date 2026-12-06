# EpubStart

Local-first cross-platform reader (EPUB, TXT, CBZ) built with Tauri v2, Rust, SQLite, React 18, TypeScript, TailwindCSS, and Zustand. Licensed under `GPL-3.0-only` (see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

## Commands

- `npm ci && npm run tauri dev` — desktop development
- `npm run check:fast` — fast verification gate (typecheck, architecture & repo invariants, rustfmt, clippy, Rust & frontend tests)
- `npm run tauri build` — desktop release build
- `npm run audit:android-release` — audit arm64 Android release artifacts against `release-baselines/android-arm64-release.json`
