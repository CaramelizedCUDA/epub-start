#!/usr/bin/env node
/**
 * audit-unwrap.mjs — 审计 src-tauri/src 下 Rust 源码中的 `.unwrap()` 统计，
 * 并在 `--check` 模式下强制保证生产路径（非 `#[cfg(test)]`）零 `.unwrap()` / `panic!` / `todo!` / `unimplemented!`。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRustProdNoPanic } from './check-repo-invariants.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src-tauri', 'src');
const PATTERN = /\.unwrap\(\)/g;

function collectRsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectRsFiles(full));
    } else if (name.endsWith('.rs')) {
      out.push(full);
    }
  }
  return out;
}

function countUnwrap(files) {
  let matchLines = 0;
  let totalCalls = 0;
  const perFile = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf-8');
    const lines = content.split('\n');
    let fileLines = 0;
    let fileCalls = 0;
    for (const line of lines) {
      const matches = line.match(PATTERN);
      if (matches) {
        fileLines += 1;
        fileCalls += matches.length;
      }
    }
    if (fileLines > 0) {
      perFile.push({ file: file.slice(ROOT.length + 1), lines: fileLines, calls: fileCalls });
      matchLines += fileLines;
      totalCalls += fileCalls;
    }
  }
  return { matchLines, totalCalls, perFile };
}

const files = collectRsFiles(SRC);
const { matchLines, totalCalls, perFile } = countUnwrap(files);

console.log(`Rust 文件数      : ${files.length}`);
console.log(`测试代码匹配行数 : ${matchLines}`);
console.log(`测试代码调用次数 : ${totalCalls}`);
console.log('');
console.log('Top 文件分布:');
for (const p of perFile.sort((a, b) => b.calls - a.calls).slice(0, 8)) {
  console.log(`  ${p.file}: ${p.lines} 行 / ${p.calls} 次`);
}

if (process.argv.includes('--check')) {
  console.log('');
  const prodViolations = checkRustProdNoPanic(ROOT);
  if (prodViolations.length > 0) {
    console.error('[check] 生产 Rust 代码存在禁止的 unwrap/expect/panic/todo/unimplemented：');
    for (const v of prodViolations) console.error(`  - ${v}`);
    process.exit(1);
  }
  console.log('[check] 生产 Rust 代码零禁止 unwrap/expect/panic/todo/unimplemented ✓');
}
