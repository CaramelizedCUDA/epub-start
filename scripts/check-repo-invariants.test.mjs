import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  checkDependencyAllowlist,
  checkFrontendBoundaries,
  checkIpcSync,
  checkRustLayerBoundaries,
  checkRustProdNoPanic,
  checkSecurityConfig,
  runAllChecks,
} from './check-repo-invariants.mjs';

function makeFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-test-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function validBaselineFiles() {
  return {
    'package.json': JSON.stringify({
      dependencies: { react: '^18.3.1', zustand: '^4.5.0' },
      devDependencies: { typescript: '^5.6.0', vite: '^5.4.0' },
    }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'ES2020', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      include: ['src'],
    }),
    'src-tauri/Cargo.toml': '[dependencies]\ntauri = "2"\nserde = "1"\n',
    'src-tauri/tauri.conf.json': JSON.stringify({
      app: {
        security: {
          csp: "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; worker-src 'self'",
          assetProtocol: { enable: true, scope: { allow: ['$APPDATA/covers/**'], deny: [] } },
        },
      },
    }),
    'src-tauri/capabilities/default.json': JSON.stringify({
      permissions: ['core:default', 'core:window:allow-set-fullscreen', 'core:window:allow-set-size'],
    }),
    'src-tauri/capabilities/desktop-dialog.json': JSON.stringify({
      platforms: ['linux', 'macOS', 'windows'],
      permissions: ['dialog:default', 'dialog:allow-open'],
    }),
    'src-tauri/src/lib.rs': `
      pub fn run() {
        let _ = tauri::generate_handler![commands::books::get_book];
        builder.run().expect("error while running tauri application");
      }
    `,
    'src-tauri/src/commands/books.rs': `
      #[tauri::command]
      pub fn get_book(state: tauri::State<'_, AppState>, book_id: String) -> Result<BookSummary, String> {
        let _ = (state, book_id);
        Err("BOOK_NOT_FOUND: missing".to_string())
      }
    `,
    'src-tauri/src/db/models.rs': `
      #[derive(Serialize, Deserialize)]
      #[serde(rename_all = "snake_case")]
      pub enum BookFormat { Epub, Txt }

      #[derive(Serialize, Deserialize)]
      pub struct BookSummary {
        pub id: String,
        pub title: String,
      }
    `,
    'src-tauri/src/protocol/mod.rs': `
      const CSP: &str = "script-src 'none'; object-src 'none'; base-uri 'none'";
    `,
    'src-tauri/src/services/search_service.rs': 'pub fn index() {}\n',
    'src/index.css': '@tailwind base;\n',
    'src/types/models.ts': `
      export type BookFormat = 'epub' | 'txt';
      export interface BookSummary { id: string; title: string; }
    `,
    'src/types/ipc.ts': `
      export type BookIdArgs = { bookId: string };
    `,
    'src/lib/tauri.ts': `
      declare function invoke<T>(cmd: string, args?: unknown): Promise<T>;
      const knownPrefixes = ['BOOK_NOT_FOUND:', 'INTERNAL_ERROR:'];
      export function getBook(args: { bookId: string }) {
        return invoke('get_book', args);
      }
    `,
  };
}

test('real repository passes all invariants', () => {
  assert.deepEqual(runAllChecks(), []);
});

test('deps-allowlist rejects unapproved deps and reports the licence and architecture bans separately', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'package.json': JSON.stringify({
      dependencies: { react: '^18.3.1', lodash: '^4.17.21', redux: '^5.0.0', js7z: '^0.1.0' },
      devDependencies: { '@reduxjs/toolkit': '^2.0.0', '7z-wasm': '^1.0.0' },
    }),
    'src-tauri/Cargo.toml': '[dependencies]\ntauri = "2"\nunrar = "0.5"\njni = "0.21"\n',
  });
  try {
    const errs = checkDependencyAllowlist(fx.dir);
    assert.ok(errs.some((e) => e.includes("'lodash'") && e.includes('unapproved')));
    // redux / @reduxjs/toolkit have no documented red line: they fail as unapproved.
    assert.ok(errs.some((e) => e.includes("'redux'") && e.includes('unapproved')));
    assert.ok(errs.some((e) => e.includes("'@reduxjs/toolkit'") && e.includes('unapproved')));
    assert.ok(!errs.some((e) => e.includes('permanently banned') && e.includes('redux')));
    for (const pkg of ['unrar', 'js7z', '7z-wasm']) {
      assert.ok(
        errs.some(
          (e) =>
            e.includes(`'${pkg}'`) &&
            e.includes('permanently banned') &&
            e.includes('GPL-3.0-only') &&
            e.includes('ADR 0005'),
        ),
        `${pkg} must be banned by the licence red line`,
      );
    }
    assert.ok(
      errs.some(
        (e) =>
          e.includes("'jni'") &&
          e.includes('permanently banned') &&
          e.includes('must not add this package directly'),
      ),
      'jni must be banned by the architecture rule',
    );
    assert.ok(!errs.some((e) => e.includes('GPL-3.0 / architecture policy')));
  } finally {
    fx.cleanup();
  }
});

test('rust-prod-no-panic catches prod unwrap/expect/panic/todo but allows cfg(test)', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'src-tauri/src/services/bad.rs': `
      pub fn prod() {
        let _ = Some(1).unwrap();
        let _ = Some(2).expect("boom");
        todo!();
      }
      #[cfg(test)]
      mod tests {
        #[test]
        fn ok_in_test() {
          let _ = Some(1).unwrap();
        }
      }
    `,
  });
  try {
    const errs = checkRustProdNoPanic(fx.dir);
    assert.equal(errs.length, 3);
    assert.ok(errs.some((e) => e.includes('.unwrap()')));
    assert.ok(errs.some((e) => e.includes('.expect()')));
    assert.ok(errs.some((e) => e.includes('todo!()')));
  } finally {
    fx.cleanup();
  }
});

test('rust-boundaries catches SQL in command, non-Result return, formats::epub in protocol, BookFormat::Zip', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'src-tauri/src/commands/bad.rs': `
      #[tauri::command]
      pub fn bad_cmd() -> String {
        #[cfg(target_os = "android")]
        let _sql = "SELECT id FROM books";
        String::new()
      }
    `,
    'src-tauri/src/protocol/mod.rs': `
      use crate::formats::epub::parse;
      const H: &str = "Access-Control-Allow-Origin", "*";
    `,
    'src-tauri/src/services/search_service.rs': 'use crate::formats::epub::extract;\nlet _ = BookFormat::Zip;\n',
  });
  try {
    const errs = checkRustLayerBoundaries(fx.dir);
    assert.ok(errs.some((e) => e.includes('must return Result<T, String>')));
    assert.ok(errs.some((e) => e.includes('contains SQL')));
    assert.ok(errs.some((e) => e.includes('platform cfg')));
    assert.ok(errs.some((e) => e.includes('protocol/mod.rs') && e.includes('formats::epub')));
    assert.ok(errs.some((e) => e.includes('search_service.rs') && e.includes('formats::epub')));
    assert.ok(errs.some((e) => e.includes('BookFormat::Zip')));
  } finally {
    fx.cleanup();
  }
});

test('ipc-sync catches missing TS command, param name drift, model field drift, BookSummary leak, missing error prefix', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'src-tauri/src/commands/books.rs': `
      #[tauri::command]
      pub fn get_book(book_id: String, extra_flag: bool) -> Result<BookSummary, String> {
        Err("NEW_UNREGISTERED_ERR: fail".to_string())
      }
    `,
    'src-tauri/src/db/models.rs': `
      #[derive(Serialize, Deserialize)]
      #[serde(rename_all = "snake_case")]
      pub enum BookFormat { Epub, Txt }

      #[derive(Serialize, Deserialize)]
      pub struct BookSummary {
        pub id: String,
        pub title: String,
        pub source_locator: String,
      }
    `,
  });
  try {
    const errs = checkIpcSync(fx.dir);
    assert.ok(errs.some((e) => e.includes('extraFlag')));
    assert.ok(errs.some((e) => e.includes('BookSummary') && e.includes('source_locator')));
    assert.ok(errs.some((e) => e.includes('NEW_UNREGISTERED_ERR:')));
  } finally {
    fx.cleanup();
  }
});

test('frontend-boundaries catches extra css, direct invoke, createContext, class component, saveReadingProgress in TxtReader', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'src/extra.css': 'body { color: red; }\n',
    'src/features/library/Bad.tsx': `
      import { invoke } from '@tauri-apps/api/core';
      import { createContext } from 'react';
      const Ctx = createContext(null);
      class Old extends React.Component {}
      export function f() { return invoke('list_books'); }
    `,
    'src/features/reader/TxtReader.tsx': 'export function f() { saveReadingProgress(); }\n',
  });
  try {
    const errs = checkFrontendBoundaries(fx.dir);
    assert.ok(errs.some((e) => e.includes('src/extra.css')));
    assert.ok(errs.some((e) => e.includes('imports invoke directly')));
    assert.ok(errs.some((e) => e.includes('Context API')));
    assert.ok(errs.some((e) => e.includes('class component')));
    assert.ok(errs.some((e) => e.includes('saveReadingProgress')));
  } finally {
    fx.cleanup();
  }
});

test('security-config catches unsafe CSP, global COOP, widened asset scope, shell capability, android dialog', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'src-tauri/tauri.conf.json': JSON.stringify({
      app: {
        security: {
          csp: "default-src 'self'; script-src 'self' 'unsafe-eval'",
          headers: { 'Cross-Origin-Opener-Policy': 'same-origin' },
          assetProtocol: { enable: true, scope: { allow: ['$HOME/**'], deny: [] } },
        },
      },
    }),
    'src-tauri/capabilities/default.json': JSON.stringify({ permissions: ['shell:allow-execute'] }),
    'src-tauri/capabilities/desktop-dialog.json': JSON.stringify({
      platforms: ['windows', 'android'],
      permissions: ['dialog:default'],
    }),
  });
  try {
    const errs = checkSecurityConfig(fx.dir);
    assert.ok(errs.some((e) => e.includes("'unsafe-eval'")));
    assert.ok(errs.some((e) => e.includes('Cross-Origin-Opener-Policy')));
    assert.ok(errs.some((e) => e.includes('$HOME/**')));
    assert.ok(errs.some((e) => e.includes('shell:allow-execute')));
    assert.ok(errs.some((e) => e.includes('must not include android')));
  } finally {
    fx.cleanup();
  }
});

test('deps-allowlist catches Cargo table syntax, package renames and target tables', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'src-tauri/Cargo.toml': [
      '[dependencies]',
      'serde = "1"',
      'zip = { package = "unrar" }',
      '[dependencies.jni]',
      'version = "0.21"',
      "[target.'cfg(windows)'.dependencies.mystery-crate]",
      'version = "1"',
      '',
    ].join('\n'),
  });
  try {
    const errs = checkDependencyAllowlist(fx.dir);
    assert.ok(errs.some((e) => e.includes("'unrar'") && e.includes('permanently banned')));
    assert.ok(errs.some((e) => e.includes("'jni'") && e.includes('permanently banned')));
    assert.ok(errs.some((e) => e.includes("'mystery-crate'") && e.includes('unapproved')));
    assert.ok(!errs.some((e) => e.includes("'serde'")));
    assert.ok(!errs.some((e) => e.includes("'zip'")));
  } finally {
    fx.cleanup();
  }
});

test('deps-allowlist accepts approved crates written as tables', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'src-tauri/Cargo.toml': [
      '[dependencies]',
      'serde = "1"',
      '[dependencies.tauri]',
      'version = "2"',
      "[target.'cfg(windows)'.dependencies.zip]",
      'version = "0.6"',
      '',
    ].join('\n'),
  });
  try {
    assert.deepEqual(checkDependencyAllowlist(fx.dir), []);
  } finally {
    fx.cleanup();
  }
});

test('rust-boundaries catches grouped formats::epub import and cfg(mobile)', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'src-tauri/src/protocol/mod.rs': `
      use crate::formats::{epub::parse, txt::Reader};
      const CSP: &str = "script-src 'none'; object-src 'none'; base-uri 'none'";
    `,
    'src-tauri/src/commands/books.rs': `
      #[tauri::command]
      pub fn get_book(book_id: String) -> Result<BookSummary, String> {
        #[cfg(mobile)]
        let _ = book_id;
        Err("BOOK_NOT_FOUND: missing".to_string())
      }
    `,
  });
  try {
    const errs = checkRustLayerBoundaries(fx.dir);
    assert.ok(errs.some((e) => e.includes('protocol/mod.rs') && e.includes('formats::epub')));
    assert.ok(errs.some((e) => e.includes('commands/books.rs') && e.includes('platform cfg')));
  } finally {
    fx.cleanup();
  }
});

test('security-config catches unapproved, missing and unknown capability files', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'src-tauri/capabilities/default.json': JSON.stringify({
      permissions: ['core:default', 'fs:allow-read'],
    }),
    'src-tauri/capabilities/extra.json': JSON.stringify({ permissions: ['core:default'] }),
  });
  try {
    const errs = checkSecurityConfig(fx.dir);
    assert.ok(errs.some((e) => e.includes('grants unapproved capability') && e.includes('fs:allow-read')));
    assert.ok(errs.some((e) => e.includes("is missing approved capability 'core:window:allow-set-fullscreen'")));
    assert.ok(errs.some((e) => e.includes('extra.json') && e.includes('not an approved capability file')));
  } finally {
    fx.cleanup();
  }
});

test('ipc-sync catches serialized enum without serde rename_all snake_case', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'src-tauri/src/db/models.rs': `
      #[derive(Serialize, Deserialize)]
      pub enum BookFormat { Epub, Txt }

      #[derive(Serialize, Deserialize)]
      pub struct BookSummary {
        pub id: String,
        pub title: String,
      }
    `,
  });
  try {
    const errs = checkIpcSync(fx.dir);
    assert.ok(errs.some((e) => e.includes('BookFormat') && e.includes('rename_all')));
  } finally {
    fx.cleanup();
  }
});

test('frontend-boundaries catches dynamic import of a forbidden module', () => {
  const fx = makeFixture({
    ...validBaselineFiles(),
    'src/features/library/Bad.tsx': `
      export async function unzip() {
        const mod = await import('jszip');
        return mod;
      }
    `,
  });
  try {
    const errs = checkFrontendBoundaries(fx.dir);
    assert.ok(errs.some((e) => e.includes('src/features/library/Bad.tsx') && e.includes('dynamically loads')));
  } finally {
    fx.cleanup();
  }
});
