#!/usr/bin/env node
/**
 * Static Design Token & Motion Discipline Lint Guardrail.
 *
 * Scans:
 *   - `packages/ui-kit/src/**\/*.module.css` and `domains/*\/web/**\/*.module.css`
 *   - `packages/ui-kit/src/**\/*.tsx` and `domains/*\/web/**\/*.tsx` (excluding tests)
 *
 * Enforces:
 *   (a) `RAW_COLOR_LITERAL`:
 *       Blocks raw hex (`#...`), `rgb()`/`rgba()`, `hsl()`/`hsla()`, and raw
 *       `oklch()` color literals in `.module.css` outside theme files
 *       (`foundation.css`, `theme.css`, `factory-themes.css`) and benign
 *       grayscale `mask-image` / `-webkit-mask-image` alpha stops.
 *   (b) `RAW_TAILWIND_COLOR_CLASS`:
 *       Blocks raw Tailwind palette color classes (`bg-white`, `text-black`,
 *       `bg-slate-100`, `text-gray-500`, etc.) inside TSX class attributes.
 *   (c) `HARDCODED_Z_INDEX`:
 *       Blocks hardcoded numeric `z-index >= 10` (must use `var(--z-*)`).
 *   (d) `HARDCODED_MOTION_DURATION`:
 *       Blocks hardcoded non-zero CSS `animation`/`transition` `ms`/`s` durations
 *       (must use `var(--duration-*)`).
 *
 * Explicit documented exemptions are supported via immediately adjacent or inline
 * comments with a mandatory reason (>= 8 non-whitespace chars):
 *   CSS: `/* design-token-lint-ignore: <reason> *\/`
 *   TSX: `// design-token-lint-ignore: <reason>` or `/* design-token-lint-ignore: <reason> *\/`
 *
 * The 2 active infinite shimmer loops in `research-run.module.css` and
 * `stream-text.module.css` are narrowly exempted and reported in `exemptions[]`.
 *
 * Usage:
 *   node scripts/check-design-tokens.mjs [--root <dir>] [--json]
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

const THEME_FILE_BASENAMES = new Set(['foundation.css', 'theme.css', 'factory-themes.css']);

const ACTIVE_SHIMMER_EXEMPT_FILES = new Set([
  'packages/ui-kit/src/arc/blocks/research-run/research-run.module.css',
  'packages/ui-kit/src/arc/blocks/research-run/stream-text.module.css',
]);

const EXEMPTION_REGEX = /design-token-lint-ignore\s*:\s*(.+)/i;
const BARE_EXEMPTION_REGEX = /design-token-lint-ignore\b/i;

const RAW_COLOR_REGEX =
  /(?<![&\w-])(#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\s*\([^)]*\))/gi;

const MASK_PROPS = new Set(['mask-image', '-webkit-mask-image', 'mask', '-webkit-mask']);
const BENIGN_MASK_COLOR_REGEX =
  /^(?:#(?:000|0000|000000|000000[0-9a-fA-F]{2}|fff|ffff|ffffff|ffffff[0-9a-fA-F]{2})|rgba?\(\s*(?:0\s*,\s*0\s*,\s*0|255\s*,\s*255\s*,\s*255)(?:\s*,\s*[0-9.]+)?\s*\)|oklch\(\s*(?:0%|100%|0|1)\s+0\s+0(?:\s*\/\s*[0-9.]+)?\s*\))$/i;

const DURATION_PROPS = new Set([
  'transition',
  'transition-duration',
  'animation',
  'animation-duration',
]);
const DURATION_LITERAL_REGEX = /(?<![\w.-])(\d+(?:\.\d+)?|\.\d+)(ms|s)\b/gi;

const TAILWIND_PREFIX_ALT =
  'bg|text|border|ring|fill|stroke|from|via|to|divide|outline|shadow|accent|caret|decoration|placeholder';
const TAILWIND_PALETTE_ALT =
  'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose';
const TAILWIND_COLOR_CLASS_REGEX = new RegExp(
  `(?:^|\\s|["'\`])((?:[a-z0-9-]+:)*(?:${TAILWIND_PREFIX_ALT})-(?:(?:white|black)|(?:${TAILWIND_PALETTE_ALT})-(?:50|100|200|300|400|500|600|700|800|900|950))(?:\\/(?:\\d{1,3}|\\[[^\\]]+\\]))?)(?=$|\\s|["'\`])`,
  'g',
);

function normalizeRelPath(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

function isEscaped(str, idx) {
  let backslashes = 0;
  for (let k = idx - 1; k >= 0 && str[k] === '\\'; k -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function isTestFile(relPath) {
  return (
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relPath) ||
    relPath.includes('/__tests__/') ||
    relPath.includes('/test/') ||
    relPath.includes('/tests/')
  );
}

function collectFilesMatching(dir, predicate, out = []) {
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
      collectFilesMatching(path.join(dir, entry.name), predicate, out);
    } else if (entry.isFile() && predicate(entry.name, path.join(dir, entry.name))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function collectTargetFiles(rootDir) {
  const roots = [path.join(rootDir, 'packages', 'ui-kit', 'src')];
  const domainsDir = path.join(rootDir, 'domains');
  try {
    const domainEntries = fs.readdirSync(domainsDir, { withFileTypes: true });
    domainEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of domainEntries) {
      if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
      roots.push(path.join(domainsDir, entry.name, 'web'));
    }
  } catch {
    // No domains directory in fixture
  }

  const cssFiles = [];
  const tsxFiles = [];
  for (const scanRoot of roots) {
    if (!fs.existsSync(scanRoot)) continue;
    collectFilesMatching(
      scanRoot,
      (name) => name.endsWith('.module.css'),
      cssFiles,
    );
    collectFilesMatching(
      scanRoot,
      (name, fullPath) => {
        if (!name.endsWith('.tsx')) return false;
        const rel = normalizeRelPath(rootDir, fullPath);
        return !isTestFile(rel);
      },
      tsxFiles,
    );
  }
  return { cssFiles, tsxFiles };
}

function stripCssCommentsAndRecord(source) {
  const commentsByEndLine = new Map();
  let out = '';
  let i = 0;
  let line = 1;
  let inSingle = false;
  let inDouble = false;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (!inSingle && !inDouble && ch === '/' && next === '*') {
      const startLine = line;
      let j = i + 2;
      let commentBody = '';
      while (j < source.length && !(source[j] === '*' && source[j + 1] === '/')) {
        if (source[j] === '\n') line += 1;
        commentBody += source[j];
        j += 1;
      }
      const endLine = line;
      const list = commentsByEndLine.get(endLine) ?? [];
      list.push({ startLine, endLine, text: commentBody.trim() });
      commentsByEndLine.set(endLine, list);

      const newlineCount = endLine - startLine;
      out += newlineCount > 0 ? '\n'.repeat(newlineCount) : ' ';
      i = j + 2;
      continue;
    }

    if (!inDouble && ch === "'" && !isEscaped(source, i)) {
      inSingle = !inSingle;
    } else if (!inSingle && ch === '"' && !isEscaped(source, i)) {
      inDouble = !inDouble;
    }

    if (ch === '\n') line += 1;
    out += ch;
    i += 1;
  }

  return { cleaned: out, commentsByEndLine };
}

function parseExemptionFromComments(comments) {
  if (!comments) return null;
  for (let k = comments.length - 1; k >= 0; k -= 1) {
    const c = comments[k];
    const m = c.text.match(EXEMPTION_REGEX);
    if (m) {
      const reason = m[1].trim();
      if (reason.replace(/\s+/g, '').length >= 8) {
        return { valid: true, reason, line: c.startLine };
      }
      return { valid: false, reason, line: c.startLine };
    }
    if (BARE_EXEMPTION_REGEX.test(c.text)) {
      return { valid: false, reason: '', line: c.startLine };
    }
  }
  return null;
}

function getCssExemptionForLine(commentsByEndLine, cleanedLines, targetLine, minLine = 1) {
  const sameLine = parseExemptionFromComments(commentsByEndLine.get(targetLine));
  if (sameLine) return sameLine;

  for (let ln = targetLine - 1; ln >= Math.max(1, minLine); ln -= 1) {
    const match = parseExemptionFromComments(commentsByEndLine.get(ln));
    if (match) {
      const cleanedLine = cleanedLines[ln - 1] ?? '';
      return cleanedLine.trim().length === 0 ? match : null;
    }
    const cleanedLine = cleanedLines[ln - 1] ?? '';
    if (cleanedLine.trim().length > 0) {
      return null;
    }
  }
  return null;
}

function parseCssDeclarations(cleaned) {
  const decls = [];
  const len = cleaned.length;
  let i = 0;
  let line = 1;

  function pushDecl(selector, rawText, declLine, selectorLine, bodyStartLine) {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) return;
    const prop = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const rawVal = trimmed.slice(colonIdx + 1).trim();
    if (!prop || !rawVal) return;
    // Skip nested selector-like noise with no valid property syntax
    if (!/^--?[a-z][a-z0-9-]*$/i.test(prop) && !/^[a-z][a-z0-9-]*$/i.test(prop)) return;
    decls.push({
      selector: selector ?? '',
      selectorLine,
      bodyStartLine,
      prop,
      rawVal,
      line: declLine,
    });
  }

  function parseBlock(parentSelector, parentSelectorLine, parentBodyStartLine) {
    let buffer = '';
    let bufferStartLine = line;
    let parenDepth = 0;
    let inSingle = false;
    let inDouble = false;

    while (i < len) {
      const ch = cleaned[i];
      if (ch === '\n') line += 1;

      if (!inDouble && ch === "'" && !isEscaped(cleaned, i)) {
        inSingle = !inSingle;
        buffer += ch;
        i += 1;
        continue;
      }
      if (!inSingle && ch === '"' && !isEscaped(cleaned, i)) {
        inDouble = !inDouble;
        buffer += ch;
        i += 1;
        continue;
      }

      if (!inSingle && !inDouble) {
        if (ch === '(') {
          parenDepth += 1;
          buffer += ch;
          i += 1;
          continue;
        }
        if (ch === ')' && parenDepth > 0) {
          parenDepth -= 1;
          buffer += ch;
          i += 1;
          continue;
        }
        if (ch === '{' && parenDepth === 0) {
          const prelude = buffer.trim();
          const startLine = bufferStartLine;
          buffer = '';
          i += 1;
          const isKeyframes = /^@(-webkit-)?keyframes\b/i.test(prelude);
          const isConditional = /^@(media|supports|layer|container|document|scope)\b/i.test(prelude);
          if (isKeyframes) {
            parseBlock(prelude, startLine, line);
          } else if (isConditional) {
            parseBlock(parentSelector, startLine, line);
          } else {
            const nextSel = prelude || parentSelector;
            parseBlock(nextSel, startLine, line);
          }
          bufferStartLine = line;
          continue;
        }
        if (ch === ';' && parenDepth === 0) {
          pushDecl(parentSelector, buffer, bufferStartLine, parentSelectorLine, parentBodyStartLine);
          buffer = '';
          bufferStartLine = line;
          i += 1;
          continue;
        }
        if (ch === '}' && parenDepth === 0) {
          pushDecl(parentSelector, buffer, bufferStartLine, parentSelectorLine, parentBodyStartLine);
          i += 1;
          return;
        }
      }

      if (!buffer && /\s/.test(ch)) {
        bufferStartLine = line;
      } else {
        buffer += ch;
      }
      i += 1;
    }
  }

  parseBlock('', 1, 1);
  return decls;
}

/**
 * Strip `var(...)` fallbacks? No — raw color literals inside `var(--foo, #123)`
 * SHOULD be flagged. Strip `url(...)` and quoted strings only to avoid `#id` URL refs.
 */
function maskNonColorRegions(value) {
  return value.replace(/url\([^)]*\)/gi, (match) => ' '.repeat(match.length));
}

/**
 * Remove `var(...)` expressions when scanning for hardcoded duration literals so
 * `var(--duration-fast)` is accepted while `200ms` or `.3s` is caught.
 */
function stripVarFunctions(value) {
  let out = '';
  let i = 0;
  while (i < value.length) {
    if (/^var\s*\(/i.test(value.slice(i))) {
      const openIdx = value.indexOf('(', i);
      let depth = 1;
      let j = openIdx + 1;
      while (j < value.length && depth > 0) {
        if (value[j] === '(') depth += 1;
        else if (value[j] === ')') depth -= 1;
        j += 1;
      }
      out += ' '.repeat(j - i);
      i = j;
      continue;
    }
    out += value[i];
    i += 1;
  }
  return out;
}

function isActiveShimmerExemption(relPath, decl) {
  if (!ACTIVE_SHIMMER_EXEMPT_FILES.has(relPath)) return false;
  if (decl.prop !== 'animation') return false;
  if (!decl.selector.includes('.shimmer')) return false;
  return /\bshimmer\s+2\.2s\s+linear\s+infinite\b/i.test(decl.rawVal);
}

export function lintCssModuleContent(content, relPath) {
  const violations = [];
  const exemptions = [];

  if (THEME_FILE_BASENAMES.has(path.basename(relPath))) {
    return { violations, exemptions };
  }

  const { cleaned, commentsByEndLine } = stripCssCommentsAndRecord(content);
  const cleanedLines = cleaned.split('\n');
  const decls = parseCssDeclarations(cleaned);

  for (const decl of decls) {
    const lineExemption =
      getCssExemptionForLine(commentsByEndLine, cleanedLines, decl.line, decl.bodyStartLine) ??
      getCssExemptionForLine(commentsByEndLine, cleanedLines, decl.selectorLine, 1);

    // (a) Raw color literals
    const sanitizedForColors = maskNonColorRegions(decl.rawVal);
    RAW_COLOR_REGEX.lastIndex = 0;
    let colorMatch;
    while ((colorMatch = RAW_COLOR_REGEX.exec(sanitizedForColors)) !== null) {
      const token = colorMatch[1];
      if (MASK_PROPS.has(decl.prop) && BENIGN_MASK_COLOR_REGEX.test(token.trim())) {
        continue;
      }
      if (lineExemption?.valid) {
        exemptions.push({
          file: relPath,
          line: decl.line,
          code: 'RAW_COLOR_LITERAL',
          reason: lineExemption.reason,
        });
        break;
      }
      violations.push({
        file: relPath,
        line: decl.line,
        code: lineExemption && !lineExemption.valid ? 'INVALID_EXEMPTION' : 'RAW_COLOR_LITERAL',
        selector: decl.selector,
        declaration: `${decl.prop}: ${decl.rawVal}`,
        message:
          lineExemption && !lineExemption.valid
            ? `design-token-lint-ignore requires a clear justification (>= 8 chars) for "${token}".`
            : `Raw color literal "${token}" in "${decl.prop}" outside theme files; use a semantic CSS variable token instead.`,
      });
    }

    // (c) Hardcoded z-index >= 10
    if (decl.prop === 'z-index') {
      const normalized = decl.rawVal.replace(/\s*!important\s*$/i, '').trim();
      if (/^-?\d+$/.test(normalized) && Number(normalized) >= 10) {
        if (lineExemption?.valid) {
          exemptions.push({
            file: relPath,
            line: decl.line,
            code: 'HARDCODED_Z_INDEX',
            reason: lineExemption.reason,
          });
        } else {
          violations.push({
            file: relPath,
            line: decl.line,
            code: lineExemption && !lineExemption.valid ? 'INVALID_EXEMPTION' : 'HARDCODED_Z_INDEX',
            selector: decl.selector,
            declaration: `${decl.prop}: ${decl.rawVal}`,
            message:
              lineExemption && !lineExemption.valid
                ? `design-token-lint-ignore requires a clear justification (>= 8 chars) for "z-index: ${normalized}".`
                : `Hardcoded "z-index: ${normalized}" (>= 10); use a semantic var(--z-*) token instead.`,
          });
        }
      }
    }

    // (d) Hardcoded non-zero animation/transition duration
    if (DURATION_PROPS.has(decl.prop)) {
      const withoutVars = stripVarFunctions(decl.rawVal);
      DURATION_LITERAL_REGEX.lastIndex = 0;
      let durMatch;
      while ((durMatch = DURATION_LITERAL_REGEX.exec(withoutVars)) !== null) {
        const numeric = Number(durMatch[1]);
        const unit = durMatch[2];
        if (!Number.isFinite(numeric) || numeric === 0) continue;
        if (isActiveShimmerExemption(relPath, decl)) {
          exemptions.push({
            file: relPath,
            line: decl.line,
            code: 'HARDCODED_MOTION_DURATION',
            reason: 'Active continuous shimmer loop in research-run/stream-text.',
          });
          break;
        }
        if (lineExemption?.valid) {
          exemptions.push({
            file: relPath,
            line: decl.line,
            code: 'HARDCODED_MOTION_DURATION',
            reason: lineExemption.reason,
          });
          break;
        }
        violations.push({
          file: relPath,
          line: decl.line,
          code:
            lineExemption && !lineExemption.valid
              ? 'INVALID_EXEMPTION'
              : 'HARDCODED_MOTION_DURATION',
          selector: decl.selector,
          declaration: `${decl.prop}: ${decl.rawVal}`,
          message:
            lineExemption && !lineExemption.valid
              ? `design-token-lint-ignore requires a clear justification (>= 8 chars) for "${numeric}${unit}".`
              : `Hardcoded motion duration "${durMatch[1]}${unit}" in "${decl.prop}"; use a var(--duration-*) token instead.`,
        });
      }
    }
  }

  return { violations, exemptions };
}

function getTsExemptionForLine(sourceText, lineNumber) {
  const lines = sourceText.split(/\r?\n/);
  const candidates = [lines[lineNumber - 1] ?? ''];
  if (lineNumber >= 2) {
    const prev = lines[lineNumber - 2] ?? '';
    if (/^\s*(?:\/\/|\/\*)/.test(prev) || /^\s*\{\s*\/\*/.test(prev)) {
      candidates.push(prev);
    }
  }
  for (const text of candidates) {
    const m = text.match(EXEMPTION_REGEX);
    if (m) {
      const reason = m[1].replace(/\*\/\s*\}?\s*$/, '').trim();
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

function isClassAttributeName(attrName) {
  return attrName === 'class' || attrName === 'className' || attrName.endsWith('ClassName');
}

function collectClassStringsFromExpr(expr, out = []) {
  function visit(node) {
    if (!node) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      out.push({ node, text: node.text });
      return;
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      out.push({ node, text: node.text });
      return;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(expr);
  return out;
}

export function lintTsxDesignTokens(content, relPath) {
  const violations = [];
  const exemptions = [];

  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

  function checkClassString(node, text) {
    const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    const line = pos.line + 1;
    const column = pos.character + 1;
    const exemption = getTsExemptionForLine(content, line);

    TAILWIND_COLOR_CLASS_REGEX.lastIndex = 0;
    let m;
    while ((m = TAILWIND_COLOR_CLASS_REGEX.exec(text)) !== null) {
      const cls = m[1];
      if (exemption?.valid) {
        exemptions.push({
          file: relPath,
          line,
          code: 'RAW_TAILWIND_COLOR_CLASS',
          reason: exemption.reason,
        });
        return;
      }
      violations.push({
        file: relPath,
        line,
        column,
        code: exemption && !exemption.valid ? 'INVALID_EXEMPTION' : 'RAW_TAILWIND_COLOR_CLASS',
        token: cls,
        message:
          exemption && !exemption.valid
            ? `design-token-lint-ignore requires a clear justification (>= 8 chars) for "${cls}".`
            : `Raw Tailwind color class "${cls}" in TSX; use semantic design token styles instead.`,
      });
    }
  }

  function visit(node) {
    if (ts.isJsxAttribute(node)) {
      const attrName = node.name.getText(sourceFile);
      if (isClassAttributeName(attrName) && node.initializer) {
        if (ts.isStringLiteral(node.initializer)) {
          checkClassString(node.initializer, node.initializer.text);
        } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
          for (const item of collectClassStringsFromExpr(node.initializer.expression)) {
            checkClassString(item.node, item.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { violations, exemptions };
}

export function scanDesignTokens(rootDir = DEFAULT_REPO_ROOT) {
  const { cssFiles, tsxFiles } = collectTargetFiles(rootDir);
  const violations = [];
  const exemptions = [];

  for (const absPath of cssFiles) {
    const relPath = normalizeRelPath(rootDir, absPath);
    const content = fs.readFileSync(absPath, 'utf-8');
    const result = lintCssModuleContent(content, relPath);
    violations.push(...result.violations);
    exemptions.push(...result.exemptions);
  }

  for (const absPath of tsxFiles) {
    const relPath = normalizeRelPath(rootDir, absPath);
    const content = fs.readFileSync(absPath, 'utf-8');
    const result = lintTsxDesignTokens(content, relPath);
    violations.push(...result.violations);
    exemptions.push(...result.exemptions);
  }

  return {
    ok: violations.length === 0,
    rootDir,
    scannedFiles: cssFiles.length + tsxFiles.length,
    scannedCssFiles: cssFiles.length,
    scannedTsxFiles: tsxFiles.length,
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
  const report = scanDesignTokens(rootDir);

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log(
      `[lint:design-tokens] PASS (${report.scannedFiles} files scanned, 0 violations, ${report.exemptionCount} exemptions).`,
    );
  } else {
    console.error(
      `[lint:design-tokens] FAIL (${report.violationCount} violations across ${report.scannedFiles} files):`,
    );
    for (const v of report.violations) {
      console.error(`  - ${v.file}:${v.line} [${v.code}] ${v.message}`);
    }
  }

  process.exit(report.ok ? 0 : 1);
}
