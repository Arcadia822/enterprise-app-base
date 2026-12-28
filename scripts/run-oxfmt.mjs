#!/usr/bin/env node
/**
 * Safe additive Oxfmt wrapper for enterprise-app-base.
 *
 * Prevents accidental repo-wide mass-reformatting of parity-protected shared
 * source trees (`packages/*\/src`, `apps/*\/src`) while keeping `pnpm run format:check`
 * clean on untouched checkouts and supporting targeted checks/writes:
 *
 *   pnpm run format:check                  # checks uncommitted/untracked changed files (skips shared *\/src)
 *   pnpm run format:check -- <paths...>    # checks explicit paths
 *   pnpm run format:write -- <paths...>    # formats explicit paths (blocks shared *\/src unless --allow-shared-src)
 *   pnpm run format:write -- --changed     # formats uncommitted/untracked changed files (skips shared *\/src)
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const PROTECTED_SHARED_SRC_ROOTS = [
  'packages/contracts/src',
  'packages/logs/src',
  'packages/notifications/src',
  'packages/i18n/src',
  'packages/platform-core/src',
  'packages/analytics-core/src',
  'packages/mcp-bridge/src',
  'packages/ui-kit/src',
  'packages/bi-shell/src',
  'packages/app-shell/src',
  'apps/api/src',
  'apps/web/src',
  'apps/status-page/src',
];

const PROTECTED_SHARED_SRC_RE =
  /^(?:packages\/(?:contracts|logs|notifications|i18n|platform-core|analytics-core|mcp-bridge|ui-kit|bi-shell|app-shell)|apps\/(?:api|web|status-page))\/src(?:\/|$)/;

const GLOB_META_RE = /[*?[\]{}]/;

const FORMATTABLE_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.json',
  '.jsonc',
  '.css',
]);

function normalizeRelPath(rawPath) {
  const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(REPO_ROOT, rawPath);
  return path.relative(REPO_ROOT, abs).split(path.sep).join('/');
}

function isProtectedSharedSrc(relPath) {
  return PROTECTED_SHARED_SRC_RE.test(relPath);
}

function overlapsProtectedSharedSrc(rawTarget) {
  if (GLOB_META_RE.test(rawTarget)) {
    return true;
  }
  const rel = normalizeRelPath(rawTarget).replace(/\/+$/, '');
  if (rel === '' || rel === '.' || rel === '..' || rel.startsWith('../')) {
    return true;
  }
  return PROTECTED_SHARED_SRC_ROOTS.some(
    (root) => rel === root || rel.startsWith(`${root}/`) || root.startsWith(`${rel}/`),
  );
}

function collectChangedFiles() {
  const files = new Set();
  for (const args of [
    ['diff', '--name-only', '--diff-filter=ACMR', 'HEAD'],
    ['diff', '--name-only', '--cached', '--diff-filter=ACMR'],
    ['ls-files', '--others', '--exclude-standard'],
  ]) {
    const res = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf-8' });
    if (res.status !== 0) {
      continue;
    }
    for (const line of res.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!existsSync(path.join(REPO_ROOT, trimmed))) continue;
      if (isProtectedSharedSrc(trimmed)) continue;
      const ext = path.extname(trimmed).toLowerCase();
      if (!FORMATTABLE_EXTS.has(ext)) continue;
      files.add(trimmed);
    }
  }
  return Array.from(files).sort();
}

function main() {
  const rawArgs = process.argv.slice(2);
  let mode = null;
  let useChanged = false;
  let allowSharedSrc = false;
  const targets = [];

  for (const arg of rawArgs) {
    if (arg === '--') continue;
    if (arg === '--check' || arg === '--write') {
      mode = arg;
    } else if (arg === '--changed') {
      useChanged = true;
    } else if (arg === '--allow-shared-src') {
      allowSharedSrc = true;
    } else {
      targets.push(arg);
    }
  }

  if (!mode) {
    console.error('[run-oxfmt] Missing required mode: pass --check or --write.');
    process.exit(2);
  }

  let resolvedTargets = [];
  if (targets.length > 0) {
    resolvedTargets = targets;
  } else if (mode === '--check' || useChanged) {
    resolvedTargets = collectChangedFiles();
    if (resolvedTargets.length === 0) {
      console.log(
        `[run-oxfmt] PASS: 0 changed formattable files to ${mode === '--check' ? 'check' : 'format'} (pass explicit paths to target specific files).`,
      );
      process.exit(0);
    }
  } else {
    console.error(
      '[run-oxfmt] Refusing unguarded repo-wide --write to protect parity-tracked shared */src trees. Pass explicit file/dir paths (e.g. `pnpm run format:write -- <path>`) or `--changed`.',
    );
    process.exit(2);
  }

  if (mode === '--write' && !allowSharedSrc) {
    const blocked = resolvedTargets.filter((t) => overlapsProtectedSharedSrc(t));
    if (blocked.length > 0) {
      console.error(
        `[run-oxfmt] Refusing --write on parity-protected shared */src path(s) or glob(s): ${blocked.join(', ')} (pass --allow-shared-src only during an explicit coordinated parity wave).`,
      );
      process.exit(2);
    }
  }

  const oxfmtBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'oxfmt');
  const proc = spawnSync(
    oxfmtBin,
    [
      '--config',
      path.join(REPO_ROOT, '.oxfmtrc.json'),
      mode,
      '--no-error-on-unmatched-pattern',
      ...resolvedTargets,
    ],
    { cwd: REPO_ROOT, stdio: 'inherit' },
  );
  process.exit(proc.status ?? 1);
}

main();
