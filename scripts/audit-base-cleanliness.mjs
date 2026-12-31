#!/usr/bin/env node
/**
 * Base Cleanliness Audit Gate.
 *
 * Scans repository source, config, documentation, test, and lockfile artifacts
 * (excluding `.git`, `node_modules`, `dist`, and cache/runtime dirs) for forbidden
 * organization, domain, or personal identifiers using case-insensitive matching.
 *
 * - Path/filename scanning covers ALL non-skipped entries: regular files (including
 *   binary extensions), directories (including empty/binary-only directories), and
 *   symlinks (both entry path and raw `readlinkSync` target without following links).
 * - Content scanning covers all non-binary regular files including `pnpm-lock.yaml`.
 * - Patterns are constructed from Unicode code points so this audit script itself
 *   contains zero raw forbidden substrings.
 *
 * Usage:
 *   node scripts/audit-base-cleanliness.mjs [--root <dir>] [--json]
 */

import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.turbo',
  '.pnpm-store',
  '.uv-cache',
  '__pycache__',
  '.venv',
  '.pytest_cache',
  '.local-lake',
  '.local-minio',
  '.impeccable',
]);

const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.wasm',
  '.parquet',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.duckdb',
  '.sqlite',
  '.db',
  '.pyc',
]);

// Forbidden terms encoded via Unicode code points (case-insensitive matching).
const FORBIDDEN_CODEPOINT_SPECS = [
  { id: 'rule-01', codes: [99, 108, 111, 117, 100, 119, 105, 115, 101] },
  { id: 'rule-02', codes: [20113, 26234, 24935] },
  { id: 'rule-03', codes: [97, 114, 99, 97, 100, 105, 97] },
  { id: 'rule-04', codes: [121, 117, 109, 105] },
  { id: 'rule-05', codes: [104, 97, 114, 114, 121, 32, 108, 97, 110, 103] },
  { id: 'rule-06', codes: [98, 97, 107, 101, 114, 32, 115, 117, 110] },
  { id: 'rule-07', codes: [113, 117, 101, 110, 116, 105, 110] },
  { id: 'rule-08', codes: [119, 105, 108, 108, 105, 97, 109, 32, 104, 111, 117] },
  { id: 'rule-09', codes: [114, 121, 97, 110, 110] },
  { id: 'rule-10', codes: [108, 101, 111, 32, 108, 105, 117] },
  { id: 'rule-11', codes: [115, 104, 97, 121, 97, 110, 122, 104, 117] },
  { id: 'rule-12', codes: [105, 98, 121, 116, 101, 112, 108, 117, 115] },
];

const FORBIDDEN_PATTERNS = FORBIDDEN_CODEPOINT_SPECS.map((spec) => ({
  id: spec.id,
  needle: String.fromCodePoint(...spec.codes).toLowerCase(),
}));

function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--root') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--root requires a directory path');
      }
      root = path.resolve(next);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/audit-base-cleanliness.mjs [--root <dir>] [--json]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { root, json };
}

function isLikelyBinary(buf) {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function scanTextForHits(text, file, line, kind, hits) {
  const lowered = text.toLowerCase();
  for (const pattern of FORBIDDEN_PATTERNS) {
    let searchFrom = 0;
    while (searchFrom <= lowered.length) {
      const pos = lowered.indexOf(pattern.needle, searchFrom);
      if (pos === -1) {
        break;
      }
      hits.push({
        file,
        line,
        column: pos + 1,
        ruleId: pattern.id,
        kind,
      });
      searchFrom = pos + pattern.needle.length;
    }
  }
}

export function scanRepositoryCleanliness(rootDir = DEFAULT_ROOT) {
  const resolvedRoot = path.resolve(rootDir);
  if (!existsSync(resolvedRoot)) {
    throw new Error(`Audit root does not exist: ${resolvedRoot}`);
  }
  const rootStat = lstatSync(resolvedRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`Audit root must be a directory: ${resolvedRoot}`);
  }

  const hits = [];
  let scannedFiles = 0;
  let scannedEntries = 0;

  function walk(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if ((entry.isDirectory() && SKIP_DIRS.has(entry.name)) || entry.name === '.git') {
        continue;
      }

      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
      scannedEntries += 1;

      if (entry.isDirectory()) {
        // Check directory name segment (avoids duplicating ancestor matches on every child)
        scanTextForHits(entry.name, relPath, 0, 'dirname', hits);
        walk(fullPath);
        continue;
      }

      if (entry.isSymbolicLink()) {
        // Check symlink filename and raw link target string without following the symlink
        scanTextForHits(entry.name, relPath, 0, 'symlink', hits);
        const linkTarget = readlinkSync(fullPath);
        scanTextForHits(linkTarget, relPath, 0, 'symlink-target', hits);
        continue;
      }

      if (!entry.isFile()) {
        scanTextForHits(entry.name, relPath, 0, 'filename', hits);
        continue;
      }

      // Check filename for ALL regular files including BINARY_EXTS
      scanTextForHits(entry.name, relPath, 0, 'filename', hits);

      const ext = path.extname(entry.name).toLowerCase();
      if (BINARY_EXTS.has(ext)) {
        continue;
      }

      const rawBuf = readFileSync(fullPath);
      if (isLikelyBinary(rawBuf)) {
        continue;
      }
      scannedFiles += 1;

      const text = rawBuf.toString('utf-8');
      const lines = text.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx += 1) {
        scanTextForHits(lines[idx], relPath, idx + 1, 'content', hits);
      }
    }
  }

  walk(resolvedRoot);

  return {
    ok: hits.length === 0,
    root: resolvedRoot,
    scannedFiles,
    scannedEntries,
    ruleCount: FORBIDDEN_PATTERNS.length,
    hitCount: hits.length,
    hits,
  };
}

function main() {
  const rawArgv = process.argv.slice(2);
  const wantsJson = rawArgv.includes('--json');
  try {
    const { root, json } = parseArgs(rawArgv);
    const report = scanRepositoryCleanliness(root);

    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report.ok) {
      console.log(
        `[audit-base-cleanliness] PASS: scanned ${report.scannedFiles} files (${report.scannedEntries} entries) across ${report.ruleCount} forbidden-token rules (0 hits).`,
      );
    } else {
      console.error(
        `[audit-base-cleanliness] FAIL: found ${report.hitCount} forbidden-token hit(s) across ${report.scannedFiles} scanned files:`,
      );
      for (const hit of report.hits) {
        const loc =
          hit.kind === 'content'
            ? `${hit.file}:${hit.line}:${hit.column}`
            : `${hit.file} (${hit.kind}:${hit.column})`;
        console.error(`  - [${hit.ruleId}] ${loc}`);
      }
    }

    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      console.error(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(`[audit-base-cleanliness] ERROR: ${message}`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
