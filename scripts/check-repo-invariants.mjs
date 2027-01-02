#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const APPROVED_CAPABILITIES = {
  'src-tauri/capabilities/default.json': ['core:default', 'core:window:allow-set-fullscreen', 'core:window:allow-set-size'],
  'src-tauri/capabilities/desktop-dialog.json': ['dialog:default', 'dialog:allow-open'],
};

export const APPROVED_DEPS = {
  rootDependencies: [
    '@tauri-apps/api',
    '@tauri-apps/plugin-dialog',
    'epubjs',
    'react',
    'react-dom',
    'zustand',
  ],
  rootDevDependencies: [
    '@tauri-apps/cli',
    '@types/react',
    '@types/react-dom',
    '@vitejs/plugin-react',
    'autoprefixer',
    'jsdom',
    'postcss',
    'tailwindcss',
    'typescript',
    'vite',
  ],
  e2eDevDependencies: [
    '@playwright/test',
    '@types/node',
    'epubjs',
    'jszip',
    'typescript',
  ],
  cargoDependencies: [
    'encoding_rs',
    'quick-xml',
    'rusqlite',
    'serde',
    'serde_json',
    'tauri',
    'tauri-build',
    'tauri-plugin-dialog',
    'tokio',
    'uuid',
    'zip',
  ],
  // Permanently banned regardless of the allowlists above. Each entry carries the
  // red line that bans it so the failure message can say which one was hit.
  bannedAlways: {
    // ADR 0005 (approved by the user on 2026-12-02): RARLAB UnRAR and the 7-Zip
    // RAR codecs may never enter a GPL-3.0-only release build.
    licence: {
      packages: ['unrar', 'unrar-android', 'js7z', '7z-wasm'],
      reason:
        "the RARLAB UnRAR licence and the 7-Zip RAR codecs (LGPL + unRAR restriction) are incompatible with this project's GPL-3.0-only licence (ADR 0005, P3.4 CBR red line approved 2026-12-02). Use a GPL-3.0 compatible decoder such as libarchive (BSD-2-Clause). ADR 0005 is no longer in the repository; read it with 'git show a7443b4^:docs/adr/0005-p3-bundle-budget-and-dependencies.md'.",
    },
    // Architecture rule: the project must not add `jni` directly.
    architecture: {
      packages: ['jni'],
      reason:
        "the project must not add this package directly (architecture rule: commands and the protocol layer must never call Kotlin, JNI or Android APIs; Tauri's own transitive dependency is not a project allowlist entry).",
    },
  },
};

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === 'dist' || entry.name.startsWith('.')) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

export function stripRustTestModules(source) {
  const lines = source.split(/\r?\n/);
  const out = [];
  let inCfgTest = false;
  let pendingCfgTest = false;
  let braceDepth = 0;
  let enteredBlock = false;

  for (const line of lines) {
    if (!inCfgTest && /^\s*#\[cfg\(test\)\]/.test(line)) {
      pendingCfgTest = true;
      out.push('');
      continue;
    }
    if (pendingCfgTest) {
      const trimmed = line.trim();
      if (trimmed.startsWith('#[') || trimmed === '' || trimmed.startsWith('//')) {
        out.push('');
        continue;
      }
      inCfgTest = true;
      pendingCfgTest = false;
      braceDepth = 0;
      enteredBlock = false;
    }
    if (inCfgTest) {
      for (const ch of line) {
        if (ch === '{') {
          braceDepth += 1;
          enteredBlock = true;
        } else if (ch === '}') {
          braceDepth -= 1;
        }
      }
      out.push('');
      if (enteredBlock && braceDepth <= 0) {
        inCfgTest = false;
      } else if (!enteredBlock && line.includes(';')) {
        inCfgTest = false;
      }
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

export function stripRustCommentsAndStrings(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (c === '/' && next === '*') {
      let depth = 1;
      out += '  ';
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          out += '  ';
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          out += '  ';
          i += 2;
        } else {
          out += source[i] === '\n' ? '\n' : ' ';
          i += 1;
        }
      }
      continue;
    }
    if (c === 'r' && (next === '"' || next === '#')) {
      let hashes = 0;
      let j = i + 1;
      while (source[j] === '#') {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        out += ' '.repeat(j - i + 1);
        i = j + 1;
        const closer = '"' + '#'.repeat(hashes);
        while (i < source.length && !source.startsWith(closer, i)) {
          out += source[i] === '\n' ? '\n' : ' ';
          i += 1;
        }
        if (source.startsWith(closer, i)) {
          out += ' '.repeat(closer.length);
          i += closer.length;
        }
        continue;
      }
    }
    if (c === '"') {
      out += ' ';
      i += 1;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < source.length) {
          out += '  ';
          i += 2;
        } else {
          out += source[i] === '\n' ? '\n' : ' ';
          i += 1;
        }
      }
      if (i < source.length) {
        out += ' ';
        i += 1;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

function lineNumberAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

const DEP_TABLE_KEYED = /^(?:.+\.)?(?:dependencies|dev-dependencies|build-dependencies)\.([A-Za-z0-9_-]+)$/;
const DEP_TABLE_PLAIN = /^(?:.+\.)?(?:dependencies|dev-dependencies|build-dependencies)$/;

export function parseCargoDependencyNames(cargoToml) {
  const names = new Set();
  let inDepSection = false;
  let tableKey = null;
  let inlineKey = null;
  for (const rawLine of cargoToml.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const section = line.match(/^\[(.+)\]$/);
    if (section) {
      const header = section[1].trim();
      const keyed = header.match(DEP_TABLE_KEYED);
      inDepSection = Boolean(keyed || DEP_TABLE_PLAIN.test(header));
      tableKey = keyed ? keyed[1] : null;
      inlineKey = null;
      if (tableKey) names.add(tableKey);
      continue;
    }
    if (!inDepSection) continue;
    // `package = "x"` renames the crate: both the key and the real crate must be checked.
    const rename = line.match(/^package\s*=\s*["']([^"']+)["']/);
    if (rename && (tableKey || inlineKey)) {
      names.add(rename[1]);
      if (line.includes('}')) inlineKey = null;
      continue;
    }
    if (tableKey || inlineKey) {
      // Settings inside [dependencies.<name>] or inside an open inline table.
      if (line.includes('}')) inlineKey = null;
      continue;
    }
    const eq = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.*)$/);
    if (!eq) continue;
    names.add(eq[1]);
    const rest = eq[2];
    const inlineRename = rest.match(/package\s*=\s*["']([^"']+)["']/);
    if (inlineRename) names.add(inlineRename[1]);
    if (rest.includes('{') && !rest.includes('}')) inlineKey = eq[1];
  }
  return [...names].sort();
}

export function checkDependencyAllowlist(rootDir = REPO_ROOT) {
  const errors = [];
  const banned = new Map();
  for (const { packages, reason } of Object.values(APPROVED_DEPS.bannedAlways)) {
    for (const pkg of packages) banned.set(pkg, reason);
  }

  const checkSet = (label, actual, allowedList) => {
    const allowed = new Set(allowedList);
    for (const pkg of actual) {
      const banReason = banned.get(pkg);
      if (banReason) {
        errors.push(`[deps-allowlist] ${label}: '${pkg}' is permanently banned: ${banReason}`);
      } else if (!allowed.has(pkg)) {
        errors.push(
          `[deps-allowlist] ${label}: unapproved dependency '${pkg}'. Obtain explicit approval and add it to APPROVED_DEPS in scripts/check-repo-invariants.mjs.`,
        );
      }
    }
  };

  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  checkSet('package.json dependencies', Object.keys(rootPkg.dependencies ?? {}), APPROVED_DEPS.rootDependencies);
  checkSet('package.json devDependencies', Object.keys(rootPkg.devDependencies ?? {}), APPROVED_DEPS.rootDevDependencies);

  const e2ePkgPath = path.join(rootDir, 'epubstart-e2e', 'package.json');
  if (fs.existsSync(e2ePkgPath)) {
    const e2ePkg = JSON.parse(fs.readFileSync(e2ePkgPath, 'utf8'));
    checkSet('epubstart-e2e/package.json dependencies', Object.keys(e2ePkg.dependencies ?? {}), []);
    checkSet('epubstart-e2e/package.json devDependencies', Object.keys(e2ePkg.devDependencies ?? {}), APPROVED_DEPS.e2eDevDependencies);
  }

  const cargoToml = fs.readFileSync(path.join(rootDir, 'src-tauri', 'Cargo.toml'), 'utf8');
  checkSet('src-tauri/Cargo.toml', parseCargoDependencyNames(cargoToml), APPROVED_DEPS.cargoDependencies);

  return errors;
}

export function checkRustProdNoPanic(rootDir = REPO_ROOT) {
  const errors = [];
  const rsRoot = path.join(rootDir, 'src-tauri', 'src');
  const rsFiles = walkFiles(rsRoot, (f) => f.endsWith('.rs'));

  const patterns = [
    { id: 'unwrap', re: /\.unwrap\s*\(/g, label: '.unwrap()' },
    { id: 'expect', re: /\.expect\s*\(/g, label: '.expect()' },
    { id: 'panic', re: /\bpanic!\s*[(\[{]/g, label: 'panic!()' },
    { id: 'todo', re: /\btodo!\s*[(\[{]/g, label: 'todo!()' },
    { id: 'unimplemented', re: /\bunimplemented!\s*[(\[{]/g, label: 'unimplemented!()' },
  ];

  for (const file of rsFiles) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const raw = fs.readFileSync(file, 'utf8');
    const prodOnly = stripRustTestModules(raw);
    const cleaned = stripRustCommentsAndStrings(prodOnly);
    const rawLines = raw.split(/\r?\n/);

    for (const pat of patterns) {
      pat.re.lastIndex = 0;
      for (const match of cleaned.matchAll(pat.re)) {
        const line = lineNumberAt(cleaned, match.index);
        if (
          pat.id === 'expect' &&
          rel === 'src-tauri/src/lib.rs' &&
          /error while running tauri application/.test(rawLines[line - 1] ?? '')
        ) {
          continue;
        }
        errors.push(
          `[rust-prod-no-panic] ${rel}:${line} forbids ${pat.label} in production Rust code; return Result<T, String> or propagate with '?'.`,
        );
      }
    }
  }

  return errors;
}

function splitTopLevelParams(paramList) {
  const out = [];
  let cur = '';
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  for (const ch of paramList) {
    if (ch === '<') angle += 1;
    else if (ch === '>') angle = Math.max(0, angle - 1);
    else if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);

    if (ch === ',' && angle === 0 && paren === 0 && bracket === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function parseRustCommandsInFile(source) {
  const prod = stripRustTestModules(source);
  const commands = [];
  const cmdRe = /#\[tauri::command[^\]]*\](?:\s*#\[[^\]]*\])*\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*\(([\s\S]*?)\)\s*->\s*([^\{]+)/g;
  for (const match of prod.matchAll(cmdRe)) {
    const name = match[1];
    const rawParams = splitTopLevelParams(match[2]);
    const returnType = match[3].replace(/\s+/g, ' ').trim();
    const params = [];
    for (const param of rawParams) {
      const colon = param.indexOf(':');
      if (colon === -1) continue;
      const paramName = param.slice(0, colon).trim().replace(/^mut\s+/, '').replace(/^_/, '');
      const paramType = param.slice(colon + 1).trim();
      if (/^(?:tauri::)?(?:AppHandle|State|Window|WebviewWindow)\b/.test(paramType)) {
        continue;
      }
      params.push({
        rustName: paramName,
        camelName: paramName.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase()),
        optional: /^Option\s*</.test(paramType),
      });
    }
    commands.push({ name, returnType, params, line: lineNumberAt(prod, match.index) });
  }
  return commands;
}

export function checkRustLayerBoundaries(rootDir = REPO_ROOT) {
  const errors = [];
  const cmdDir = path.join(rootDir, 'src-tauri', 'src', 'commands');

  for (const file of walkFiles(cmdDir, (f) => f.endsWith('.rs'))) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const raw = fs.readFileSync(file, 'utf8');
    const prod = stripRustTestModules(raw);
    const cleaned = stripRustCommentsAndStrings(prod);

    for (const cmd of parseRustCommandsInFile(raw)) {
      if (!/^Result\s*<[\s\S]+,\s*String\s*>$/.test(cmd.returnType)) {
        errors.push(
          `[rust-command-layer] ${rel}:${cmd.line} command '${cmd.name}' must return Result<T, String> (got '${cmd.returnType}').`,
        );
      }
    }

    if (/\b(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|PRAGMA\s+)\b/i.test(prod)) {
      errors.push(`[rust-command-layer] ${rel} contains SQL; keep commands thin and move queries to db/ or services/.`);
    }

    if (
      /\btarget_os\s*=/.test(cleaned) ||
      /\bcfg\s*\(\s*(?:mobile|desktop)\b/.test(cleaned) ||
      /\bjni::/.test(cleaned)
    ) {
      errors.push(`[rust-command-layer] ${rel} contains platform cfg or JNI logic; isolate platform code in platform/.`);
    }
  }

  const protocolDir = path.join(rootDir, 'src-tauri', 'src', 'protocol');
  for (const file of walkFiles(protocolDir, (f) => f.endsWith('.rs'))) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const raw = fs.readFileSync(file, 'utf8');
    const prod = stripRustTestModules(raw);
    const cleaned = stripRustCommentsAndStrings(prod);

    const normalized = cleaned.replace(/\s*::\s*/g, '::');
    if (/\bformats::epub\b/.test(normalized) || /\bformats::\{[^}]*\bepub\b/.test(normalized)) {
      errors.push(`[rust-module-boundaries] ${rel} must not depend on formats::epub; dispatch through ActiveFormat / ResourceProvider.`);
    }
    if (
      /\btarget_os\s*=/.test(cleaned) ||
      /\bcfg\s*\(\s*(?:mobile|desktop)\b/.test(cleaned) ||
      /\bjni::/.test(cleaned)
    ) {
      errors.push(`[rust-module-boundaries] ${rel} must not inline platform cfg or JNI logic; move to platform/.`);
    }
    if (rel.endsWith('protocol/mod.rs')) {
      if (!prod.includes("script-src 'none'; object-src 'none'; base-uri 'none'")) {
        errors.push(`[rust-module-boundaries] ${rel} must send Content-Security-Policy: script-src 'none'; object-src 'none'; base-uri 'none'.`);
      }
      if (/Access-Control-Allow-Origin",\s*"\*"/.test(prod)) {
        errors.push(`[rust-module-boundaries] ${rel} must not emit wildcard Access-Control-Allow-Origin: *.`);
      }
    }
  }

  const searchServicePath = path.join(rootDir, 'src-tauri', 'src', 'services', 'search_service.rs');
  if (fs.existsSync(searchServicePath)) {
    const cleaned = stripRustCommentsAndStrings(stripRustTestModules(fs.readFileSync(searchServicePath, 'utf8')));
    const normalized = cleaned.replace(/\s*::\s*/g, '::');
    if (/\bformats::epub\b/.test(normalized) || /\bformats::\{[^}]*\bepub\b/.test(normalized)) {
      errors.push('[rust-module-boundaries] src-tauri/src/services/search_service.rs must not depend on formats::epub; use SearchContentProvider.');
    }
  }

  const allSource = [
    ...walkFiles(path.join(rootDir, 'src-tauri', 'src'), (f) => f.endsWith('.rs')),
    ...walkFiles(path.join(rootDir, 'src'), (f) => /\.(?:ts|tsx)$/.test(f)),
  ];
  for (const file of allSource) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const raw = fs.readFileSync(file, 'utf8');
    const prod = rel.endsWith('.rs') ? stripRustCommentsAndStrings(stripRustTestModules(raw)) : raw;
    if (/\bBookFormat::Zip\b/.test(prod)) {
      errors.push(`[rust-module-boundaries] ${rel} defines or references forbidden BookFormat::Zip.`);
    }
  }

  return errors;
}

function createTsChecker(rootDir) {
  const configPath = path.join(rootDir, 'tsconfig.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, rootDir);
  const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
  return { program, checker: program.getTypeChecker() };
}

function toSnakeCase(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

export function parseRustModels(source) {
  const prod = stripRustTestModules(source);
  const structs = [];
  const enums = [];

  const structRe = /#\[derive\([^\]]*Serialize[^\]]*\)\](?:\s*#\[[^\]]*\])*\s*pub\s+struct\s+(\w+)\s*\{([\s\S]*?)\}/g;
  for (const m of prod.matchAll(structRe)) {
    const fields = [...m[2].matchAll(/pub\s+(\w+)\s*:/g)].map((f) => f[1]);
    structs.push({ name: m[1], fields });
  }

  const enumRe = /#\[derive\([^\]]*Serialize[^\]]*\)\]([\s\S]*?)pub\s+enum\s+(\w+)\s*\{([\s\S]*?)\}/g;
  for (const m of prod.matchAll(enumRe)) {
    const attrs = m[1];
    const name = m[2];
    const body = m[3];
    const snakeCaseRename = /#\[serde\([^)]*rename_all\s*=\s*["']snake_case["']/.test(attrs);
    const isTagged = /#\[serde\([^\]]*tag\s*=/.test(attrs);
    if (isTagged) {
      const variants = [...body.matchAll(/^\s*([A-Z]\w*)\b/gm)].map((v) => toSnakeCase(v[1]));
      enums.push({ name, tagged: true, variants, snakeCaseRename });
    } else {
      const variants = [...body.matchAll(/^\s*([A-Z]\w*)\s*,?/gm)].map((v) => toSnakeCase(v[1]));
      enums.push({ name, tagged: false, variants, snakeCaseRename });
    }
  }

  return { structs, enums };
}

function extractBalancedBracketBlock(source, marker) {
  const start = source.indexOf(marker);
  if (start === -1) return null;
  const openIdx = source.indexOf('[', start);
  if (openIdx === -1) return null;
  let depth = 0;
  for (let i = openIdx; i < source.length; i += 1) {
    if (source[i] === '[') depth += 1;
    else if (source[i] === ']') {
      depth -= 1;
      if (depth === 0) return source.slice(openIdx + 1, i);
    }
  }
  return null;
}

export function checkIpcSync(rootDir = REPO_ROOT) {
  const errors = [];
  const { program, checker } = createTsChecker(rootDir);

  // 1. Registered Rust commands vs src/lib/tauri.ts invoke()
  const libRs = fs.readFileSync(path.join(rootDir, 'src-tauri', 'src', 'lib.rs'), 'utf8');
  const handlerBody = extractBalancedBracketBlock(libRs, 'generate_handler!');
  if (handlerBody === null) {
    errors.push('[ipc-sync] Could not locate tauri::generate_handler![...] in src-tauri/src/lib.rs.');
    return errors;
  }
  const rustRegistered = new Set([...handlerBody.matchAll(/commands::(?:\w+::)+(\w+)/g)].map((m) => m[1]));

  const cmdMeta = new Map();
  for (const file of walkFiles(path.join(rootDir, 'src-tauri', 'src', 'commands'), (f) => f.endsWith('.rs'))) {
    for (const cmd of parseRustCommandsInFile(fs.readFileSync(file, 'utf8'))) {
      cmdMeta.set(cmd.name, cmd);
    }
  }

  const tauriFile = program.getSourceFile(path.join(rootDir, 'src', 'lib', 'tauri.ts'));
  if (!tauriFile) {
    errors.push('[ipc-sync] Could not load src/lib/tauri.ts in TypeScript program.');
    return errors;
  }

  const tsInvokes = new Map();
  const visitInvoke = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'invoke') {
      const [firstArg, secondArg] = node.arguments;
      if (firstArg && ts.isStringLiteral(firstArg)) {
        const cmdName = firstArg.text;
        const propKeys = new Set();
        if (secondArg) {
          const argType = checker.getTypeAtLocation(secondArg);
          for (const prop of argType.getProperties()) {
            propKeys.add(prop.getName());
          }
        }
        tsInvokes.set(cmdName, propKeys);
      }
    }
    ts.forEachChild(node, visitInvoke);
  };
  visitInvoke(tauriFile);

  for (const cmd of rustRegistered) {
    if (!tsInvokes.has(cmd)) {
      errors.push(`[ipc-sync] Rust command '${cmd}' registered in lib.rs is missing a wrapper in src/lib/tauri.ts.`);
    }
  }
  for (const cmd of tsInvokes.keys()) {
    if (!rustRegistered.has(cmd)) {
      errors.push(`[ipc-sync] TS wrapper invoke('${cmd}') in src/lib/tauri.ts is not registered in src-tauri/src/lib.rs.`);
    }
  }

  // Verify camelCase argument keys match Rust #[tauri::command] params
  for (const [cmdName, tsKeys] of tsInvokes.entries()) {
    const rustCmd = cmdMeta.get(cmdName);
    if (!rustCmd) continue;
    const expectedKeys = new Set(rustCmd.params.map((p) => p.camelName));
    for (const param of rustCmd.params) {
      if (!tsKeys.has(param.camelName)) {
        errors.push(
          `[ipc-sync] Command '${cmdName}': Rust param '${param.rustName}' (TS key '${param.camelName}') missing in src/lib/tauri.ts call.`,
        );
      }
    }
    for (const key of tsKeys) {
      if (!expectedKeys.has(key)) {
        errors.push(
          `[ipc-sync] Command '${cmdName}': TS passes extra arg key '${key}' not accepted by Rust command.`,
        );
      }
    }
  }

  // 2. Rust serde models vs TS interfaces/types
  const tsTypeDecls = new Map();
  for (const rel of ['src/types/models.ts', 'src/types/ipc.ts']) {
    const sf = program.getSourceFile(path.join(rootDir, rel));
    if (!sf) continue;
    ts.forEachChild(sf, (node) => {
      if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name) {
        tsTypeDecls.set(node.name.text, checker.getTypeAtLocation(node));
      }
    });
  }

  const rustModelFiles = [
    path.join(rootDir, 'src-tauri', 'src', 'db', 'models.rs'),
    path.join(rootDir, 'src-tauri', 'src', 'services', 'private_data_report.rs'),
  ].filter((f) => fs.existsSync(f));

  const rustNameToTsName = { PrivateDataReport: 'B3PrivateDataReport' };

  for (const file of rustModelFiles) {
    const { structs, enums } = parseRustModels(fs.readFileSync(file, 'utf8'));
    for (const st of structs) {
      const tsName = rustNameToTsName[st.name] ?? st.name;
      const tsType = tsTypeDecls.get(tsName);
      if (!tsType) {
        errors.push(`[ipc-model-sync] Rust serde struct '${st.name}' has no TypeScript mirror '${tsName}' in src/types/{models,ipc}.ts.`);
        continue;
      }
      const tsProps = new Set(tsType.getProperties().map((p) => p.getName()));
      for (const field of st.fields) {
        if (!tsProps.has(field)) {
          errors.push(`[ipc-model-sync] Struct '${st.name}' field '${field}' is missing in TypeScript type '${tsName}'.`);
        }
      }
      for (const prop of tsProps) {
        if (!st.fields.includes(prop)) {
          errors.push(`[ipc-model-sync] TypeScript type '${tsName}' has extra property '${prop}' not present in Rust struct '${st.name}'.`);
        }
      }
      if (st.name === 'BookSummary') {
        for (const forbidden of ['source_locator', 'source_kind']) {
          if (st.fields.includes(forbidden) || tsProps.has(forbidden)) {
            errors.push(`[ipc-model-sync] BookSummary must never expose '${forbidden}'.`);
          }
        }
      }
    }

    for (const en of enums) {
      if (!en.snakeCaseRename) {
        errors.push(
          `[ipc-model-sync] Rust serde enum '${en.name}' must declare #[serde(rename_all = "snake_case")]; the TypeScript mirror assumes snake_case wire values.`,
        );
      }
      const tsType = tsTypeDecls.get(en.name);
      if (!tsType) {
        errors.push(`[ipc-model-sync] Rust serde enum '${en.name}' has no TypeScript mirror in src/types/{models,ipc}.ts.`);
        continue;
      }
      if (!en.tagged && tsType.isUnion()) {
        const tsLiterals = new Set(
          tsType.types.filter((t) => t.isStringLiteral()).map((t) => t.value),
        );
        for (const variant of en.variants) {
          if (!tsLiterals.has(variant)) {
            errors.push(`[ipc-model-sync] Enum '${en.name}' variant '${variant}' missing in TypeScript union.`);
          }
        }
        for (const lit of tsLiterals) {
          if (!en.variants.includes(lit)) {
            errors.push(`[ipc-model-sync] TypeScript union '${en.name}' has extra variant '${lit}' not in Rust enum.`);
          }
        }
      }
    }
  }

  // 3. Rust error prefixes vs src/lib/tauri.ts knownPrefixes
  const rsFiles = walkFiles(path.join(rootDir, 'src-tauri', 'src'), (f) => f.endsWith('.rs'));
  const rustPrefixes = new Set();
  for (const file of rsFiles) {
    const prod = stripRustTestModules(fs.readFileSync(file, 'utf8'));
    for (const m of prod.matchAll(/["']([A-Z][A-Z0-9_]{3,}:)/g)) {
      rustPrefixes.add(m[1]);
    }
    for (const m of prod.matchAll(/=>\s*"([A-Z][A-Z0-9_]{3,})"/g)) {
      if (/(?:NOT_FOUND|ERROR|UNAVAILABLE|DENIED|MISMATCH|FAILED|EXCEEDED|SUPPORTED|CONFLICT|CANCELLED|INTERRUPTED)$/.test(m[1])) {
        rustPrefixes.add(`${m[1]}:`);
      }
    }
  }
  const tauriSrc = fs.readFileSync(path.join(rootDir, 'src', 'lib', 'tauri.ts'), 'utf8');
  const knownMatch = tauriSrc.match(/knownPrefixes\s*=\s*\[([\s\S]*?)\]/);
  if (!knownMatch) {
    errors.push('[ipc-error-prefix-sync] Could not locate knownPrefixes array in src/lib/tauri.ts.');
  } else {
    const tsPrefixes = new Set([...knownMatch[1].matchAll(/['"]([A-Z0-9_]+:)['"]/g)].map((m) => m[1]));
    for (const prefix of rustPrefixes) {
      if (!tsPrefixes.has(prefix)) {
        errors.push(
          `[ipc-error-prefix-sync] Rust emits error prefix '${prefix}' which is missing from knownPrefixes in src/lib/tauri.ts (mapError would swallow it into INTERNAL_ERROR:).`,
        );
      }
    }
  }

  return errors;
}

export function checkFrontendBoundaries(rootDir = REPO_ROOT) {
  const errors = [];
  const srcRoot = path.join(rootDir, 'src');

  const cssFiles = walkFiles(srcRoot, (f) => f.endsWith('.css')).map((f) => path.relative(rootDir, f).replace(/\\/g, '/'));
  for (const css of cssFiles) {
    if (css !== 'src/index.css') {
      errors.push(`[frontend-boundaries] Extra CSS file '${css}' forbidden; use Tailwind utilities (only src/index.css is allowed).`);
    }
  }

  const tsFiles = walkFiles(srcRoot, (f) => /\.(?:ts|tsx)$/.test(f) && !f.endsWith('.d.ts'));
  for (const file of tsFiles) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const raw = fs.readFileSync(file, 'utf8');

    if (rel !== 'src/lib/tauri.ts' && rel !== 'src/lib/window.ts') {
      if (/from\s+['"]@tauri-apps\/api\/core['"]/.test(raw) && /\binvoke\b/.test(raw)) {
        errors.push(`[frontend-boundaries] ${rel} imports invoke directly; route all backend IPC through src/lib/tauri.ts.`);
      }
    }
    if (rel === 'src/lib/window.ts') {
      for (const m of raw.matchAll(/\binvoke(?:<[^>]+>)?\(\s*['"]([^'"]+)['"]/g)) {
        if (!m[1].startsWith('plugin:window|')) {
          errors.push(`[frontend-boundaries] src/lib/window.ts may only invoke plugin:window|* commands (got '${m[1]}').`);
        }
      }
    }
    if (/\bextends\s+(?:React\.)?(?:Pure)?Component\b/.test(raw)) {
      errors.push(`[frontend-boundaries] ${rel} uses a React class component; use function components and Hooks only.`);
    }
    if (/\bcreateContext\s*[<(]/.test(raw)) {
      errors.push(`[frontend-boundaries] ${rel} uses React Context API; manage shared state with Zustand or props.`);
    }
    if (/from\s+['"](?:node:fs|fs|jszip|rusqlite|redux|@reduxjs\/toolkit)['"]/.test(raw)) {
      errors.push(`[frontend-boundaries] ${rel} imports a forbidden frontend module (fs/jszip/rusqlite/redux).`);
    }
    if (/\b(?:import|require)\s*\(\s*['"](?:node:fs(?:\/promises)?|fs|jszip|rusqlite|redux|@reduxjs\/toolkit)['"]\s*\)/.test(raw)) {
      errors.push(`[frontend-boundaries] ${rel} dynamically loads a forbidden frontend module (fs/jszip/rusqlite/redux).`);
    }
    if (
      rel === 'src/features/reader/TxtReader.tsx' ||
      rel === 'src/features/reader/ComicReader.tsx' ||
      rel === 'src/features/reader/txt/txtEngine.ts' ||
      rel === 'src/features/reader/comic/comicNavigation.ts'
    ) {
      if (/\bsaveReadingProgress\b/.test(raw)) {
        errors.push(`[frontend-boundaries] ${rel} must not call EPUB-only saveReadingProgress; use saveReadingLocation.`);
      }
    }
  }

  return errors;
}

export function checkSecurityConfig(rootDir = REPO_ROOT) {
  const errors = [];
  const tauriConf = JSON.parse(fs.readFileSync(path.join(rootDir, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const sec = tauriConf?.app?.security ?? {};
  const csp = String(sec.csp ?? '');

  for (const required of ["script-src 'self'", "object-src 'none'", "base-uri 'none'", "worker-src 'self'"]) {
    if (!csp.includes(required)) {
      errors.push(`[security-config] src-tauri/tauri.conf.json CSP must include "${required}".`);
    }
  }
  if (/'unsafe-eval'/.test(csp)) {
    errors.push(`[security-config] src-tauri/tauri.conf.json CSP must not allow 'unsafe-eval'.`);
  }
  const scriptSrc = csp.match(/script-src\s+([^;]+)/)?.[1] ?? '';
  if (scriptSrc.includes("'unsafe-inline'")) {
    errors.push(`[security-config] src-tauri/tauri.conf.json script-src must not allow 'unsafe-inline'.`);
  }
  const headers = sec.headers ?? {};
  for (const h of Object.keys(headers)) {
    if (/^cross-origin-(opener|embedder)-policy$/i.test(h)) {
      errors.push(`[security-config] src-tauri/tauri.conf.json must not set global ${h} (breaks asset:// cover loading).`);
    }
  }
  const scopeAllow = sec.assetProtocol?.scope?.allow ?? [];
  for (const entry of scopeAllow) {
    if (entry !== '$APPDATA/covers/**') {
      errors.push(`[security-config] assetProtocol.scope.allow must stay restricted to "$APPDATA/covers/**" (got "${entry}").`);
    }
  }

  const capDir = path.join(rootDir, 'src-tauri', 'capabilities');
  for (const file of walkFiles(capDir, (f) => f.endsWith('.json'))) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const cap = JSON.parse(fs.readFileSync(file, 'utf8'));
    const perms = (cap.permissions ?? []).map((p) => (typeof p === 'string' ? p : JSON.stringify(p)));
    for (const permStr of perms) {
      if (/(?:^|["'])(?:shell:|fs:allow-write|core:window:allow-create)/.test(permStr)) {
        errors.push(`[security-config] ${rel} grants forbidden capability '${permStr}'.`);
      }
    }
    const approved = APPROVED_CAPABILITIES[rel];
    if (!approved) {
      errors.push(
        `[security-config] ${rel} is not an approved capability file; review it and add its exact permission set to APPROVED_CAPABILITIES in scripts/check-repo-invariants.mjs.`,
      );
    } else {
      for (const permStr of perms) {
        if (!approved.includes(permStr)) {
          errors.push(
            `[security-config] ${rel} grants unapproved capability '${permStr}'; the approved set is [${approved.join(', ')}].`,
          );
        }
      }
      for (const perm of approved) {
        if (!perms.includes(perm)) {
          errors.push(`[security-config] ${rel} is missing approved capability '${perm}'.`);
        }
      }
    }
    if (rel.endsWith('desktop-dialog.json') && Array.isArray(cap.platforms) && cap.platforms.includes('android')) {
      errors.push('[security-config] desktop-dialog.json must not include android platform.');
    }
  }

  return errors;
}

export function runAllChecks(rootDir = REPO_ROOT) {
  return [
    ...checkDependencyAllowlist(rootDir),
    ...checkRustProdNoPanic(rootDir),
    ...checkRustLayerBoundaries(rootDir),
    ...checkIpcSync(rootDir),
    ...checkFrontendBoundaries(rootDir),
    ...checkSecurityConfig(rootDir),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const errors = runAllChecks(REPO_ROOT);
  if (errors.length > 0) {
    console.error(`Repo invariants FAILED (${errors.length} violation${errors.length === 1 ? '' : 's'}):`);
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log('Repo invariants PASSED (deps-allowlist, rust-prod-no-panic, rust-boundaries, ipc-sync, frontend-boundaries, security-config).');
}
