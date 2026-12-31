#!/usr/bin/env node
/**
 * Static UI-Kit i18n Locale Hardcoding Guardrail.
 *
 * Scans `packages/ui-kit/src/**\/*.{ts,tsx}` (excluding tests,
 * `src/arc/lib/intl.ts`, and `src/lib/timezone.ts`) using the TypeScript AST
 * and blocks hardcoded locale literals in:
 *
 *   1. `HARDCODED_INTL_LOCALE`:
 *      `new Intl.*("en-US"|"zh-CN"|"en"|...)` or `Intl.*("en-US"|"zh-CN"|"en"|...)`
 *      (including array literals like `["en-US"]` as first argument).
 *   2. `HARDCODED_TO_LOCALE`:
 *      `*.toLocale*("en-US"|"zh-CN"|"en"|...)` (e.g. `toLocaleString`,
 *      `toLocaleDateString`, `toLocaleTimeString`, `toLocaleLowerCase`,
 *      `toLocaleUpperCase`).
 *
 * Components in `@local-bi/ui-kit` must accept a dynamic `locale` parameter
 * instead of pinning a hardcoded locale tag.
 *
 * Explicit documented exemptions are supported via an immediately preceding or
 * inline comment (>= 8 non-whitespace chars):
 *   `// ui-i18n-lint-ignore: <reason>`
 *
 * Usage:
 *   node scripts/check-ui-i18n.mjs [--root <dir>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const currentFilename = fileURLToPath(import.meta.url);
const currentDirname = path.dirname(currentFilename);
const DEFAULT_REPO_ROOT = path.resolve(currentDirname, '..');

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.vercel',
  '.factory',
  '.factory-state',
  '.turbo',
  'coverage',
  'tmp',
]);

const EXCLUDED_FILES = new Set([
  'packages/ui-kit/src/arc/lib/intl.ts',
  'packages/ui-kit/src/lib/timezone.ts',
]);

const HARDCODED_LOCALE_REGEX = /^(?:en|zh)(?:-[A-Za-z]{2,4})?$/i;
const EXEMPTION_REGEX = /ui-i18n-lint-ignore\s*:\s*(.+)/i;
const BARE_EXEMPTION_REGEX = /ui-i18n-lint-ignore\b/i;

function normalizeRelPath(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

function isExcludedPath(relPath) {
  if (EXCLUDED_FILES.has(relPath)) return true;
  return (
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relPath) ||
    relPath.includes('/__tests__/') ||
    relPath.includes('/test/') ||
    relPath.includes('/tests/')
  );
}

function collectSourceFiles(dir, rootDir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      collectSourceFiles(path.join(dir, entry.name), rootDir, out);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.d.ts')
    ) {
      const fullPath = path.join(dir, entry.name);
      const relPath = normalizeRelPath(rootDir, fullPath);
      if (!isExcludedPath(relPath)) {
        out.push(fullPath);
      }
    }
  }
  return out;
}

function getExemptionForLine(sourceText, lineNumber) {
  const lines = sourceText.split(/\r?\n/);
  const candidates = [lines[lineNumber - 1] ?? ''];
  if (lineNumber >= 2) {
    const prev = lines[lineNumber - 2] ?? '';
    if (/^\s*(?:\/\/|\/\*)/.test(prev)) {
      candidates.push(prev);
    }
  }
  for (const text of candidates) {
    const m = text.match(EXEMPTION_REGEX);
    if (m) {
      const reason = m[1].replace(/\*\/\s*$/, '').trim();
      if (reason.replace(/\s+/g, '').length >= 8) {
        return { valid: true, reason };
      }
      return { valid: false, reason };
    }
    if (BARE_EXEMPTION_REGEX.test(text)) {
      return { valid: false, reason: '' };
    }
  }
  return null;
}

function extractHardcodedLocaleLiteral(argNode) {
  if (!argNode) return null;
  if (ts.isStringLiteral(argNode) || ts.isNoSubstitutionTemplateLiteral(argNode)) {
    const val = argNode.text.trim();
    return HARDCODED_LOCALE_REGEX.test(val) ? val : null;
  }
  if (ts.isArrayLiteralExpression(argNode)) {
    for (const elem of argNode.elements) {
      if (ts.isStringLiteral(elem) || ts.isNoSubstitutionTemplateLiteral(elem)) {
        const val = elem.text.trim();
        if (HARDCODED_LOCALE_REGEX.test(val)) {
          return val;
        }
      }
    }
  }
  return null;
}

export function lintUiI18nSource(content, relPath) {
  const violations = [];
  const exemptions = [];

  if (isExcludedPath(relPath)) {
    return { violations, exemptions };
  }

  const scriptKind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );

  function recordHit(node, code, callName, localeLiteral) {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    const lineNum = line + 1;
    const exemption = getExemptionForLine(content, lineNum);
    if (exemption?.valid) {
      exemptions.push({
        file: relPath,
        line: lineNum,
        code,
        reason: exemption.reason,
      });
      return;
    }
    violations.push({
      file: relPath,
      line: lineNum,
      column: character + 1,
      code: exemption && !exemption.valid ? 'INVALID_EXEMPTION' : code,
      locale: localeLiteral,
      call: callName,
      message:
        exemption && !exemption.valid
          ? `ui-i18n-lint-ignore requires a clear justification (>= 8 chars) for ${callName}("${localeLiteral}").`
          : `Hardcoded locale "${localeLiteral}" in ${callName}(); accept a dynamic locale parameter instead.`,
    });
  }

  function checkCallOrNew(node) {
    const expr = node.expression;
    const firstArg = node.arguments?.[0];
    if (!firstArg || !ts.isPropertyAccessExpression(expr)) return;

    const methodName = expr.name.text;
    const localeLiteral = extractHardcodedLocaleLiteral(firstArg);
    if (!localeLiteral) return;

    if (ts.isIdentifier(expr.expression) && expr.expression.text === 'Intl') {
      recordHit(node, 'HARDCODED_INTL_LOCALE', `Intl.${methodName}`, localeLiteral);
      return;
    }

    if (
      ts.isPropertyAccessExpression(expr.expression) &&
      ts.isIdentifier(expr.expression.expression) &&
      expr.expression.expression.text === 'globalThis' &&
      expr.expression.name.text === 'Intl'
    ) {
      recordHit(node, 'HARDCODED_INTL_LOCALE', `globalThis.Intl.${methodName}`, localeLiteral);
      return;
    }

    if (ts.isCallExpression(node) && methodName.startsWith('toLocale')) {
      recordHit(node, 'HARDCODED_TO_LOCALE', methodName, localeLiteral);
    }
  }

  function visit(node) {
    if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
      checkCallOrNew(node);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { violations, exemptions };
}

export function scanUiI18n(rootDir = DEFAULT_REPO_ROOT) {
  const uiKitSrc = path.join(rootDir, 'packages', 'ui-kit', 'src');
  const files = fs.existsSync(uiKitSrc) ? collectSourceFiles(uiKitSrc, rootDir) : [];
  const violations = [];
  const exemptions = [];

  for (const absPath of files) {
    const relPath = normalizeRelPath(rootDir, absPath);
    const content = fs.readFileSync(absPath, 'utf-8');
    const result = lintUiI18nSource(content, relPath);
    violations.push(...result.violations);
    exemptions.push(...result.exemptions);
  }

  return {
    ok: violations.length === 0,
    rootDir,
    scannedFiles: files.length,
    violationCount: violations.length,
    exemptionCount: exemptions.length,
    violations,
    exemptions,
  };
}

function parseCliArgs(argv) {
  let rootDir = DEFAULT_REPO_ROOT;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--root' && argv[i + 1]) {
      rootDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { rootDir, json };
}

const isDirectRun =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(currentFilename);

if (isDirectRun) {
  const { rootDir, json } = parseCliArgs(process.argv.slice(2));
  const report = scanUiI18n(rootDir);

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log(
      `[lint:ui-i18n] PASS (${report.scannedFiles} ui-kit files scanned, 0 violations, ${report.exemptionCount} exemptions).`,
    );
  } else {
    console.error(
      `[lint:ui-i18n] FAIL (${report.violationCount} violations across ${report.scannedFiles} ui-kit files):`,
    );
    for (const v of report.violations) {
      console.error(`  - ${v.file}:${v.line}:${v.column} [${v.code}] ${v.message}`);
    }
  }

  process.exit(report.ok ? 0 : 1);
}
