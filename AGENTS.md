# Project Rules

- Verify changes with `npm run check:fast` (enforces TypeScript, architecture, IPC sync, dependency allowlist, security config, Rust format, Rust clippy panic/unwrap bans, and unit tests).
- Never bypass or relax lints, security policies, dependency allowlists, resource budgets, or tests to make checks pass.
- Protect existing workspace edits, untracked files, and user data.
- Do not run git write operations (commit, push, branch) unless explicitly authorized; commits use user's noreply identity without tool trailers.
