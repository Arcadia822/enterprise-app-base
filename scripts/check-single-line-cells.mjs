#!/usr/bin/env node
/**
 * Static Single-Line Table Cell Guardrail.
 *
 * Scans business data-table page files under `domains/<domain>/web/pages/`
 * (`.tsx` and `.jsx`) using the TypeScript JSX AST parser and blocks multi-line
 * cell regressions:
 *
 *   1. `FORBIDDEN_CELL_SUB`:
 *      Any usage of `cellSub` (e.g. `styles.cellSub`, `styles['cellSub']`, or
 *      `className="... cellSub ..."`) inside domain page components.
 *   2. `FORBIDDEN_NESTED_DIV_IN_SINGLE_LINE_CELL` / `FORBIDDEN_NESTED_BR_IN_SINGLE_LINE_CELL`:
 *      Any nested `<div>` or `<br>` element rendered inside a `singleTextCell`
 *      table cell or a `<SingleLineCell>` component.
 *   3. `FORBIDDEN_SINGLE_LINE_CELL_CHILDREN` / `FORBIDDEN_SINGLE_LINE_CELL_PROP`:
 *      Any JSX children or forbidden multi-line props (`children`, `subText`,
 *      `subtitle`) passed to `<SingleLineCell>`.
 *
 * Usage:
 *   node scripts/check-single-line-cells.mjs [--root <dir>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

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

const CELL_SUB_WORD_REGEX = /\bcellSub\b/;
const SINGLE_TEXT_CELL_WORD_REGEX = /\bsingleTextCell\b/;
const FORBIDDEN_SINGLE_LINE_CELL_PROPS = new Set(['children', 'subText', 'subtitle']);

function normalizeRelPath(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

function collectJsxFilesRecursive(dir, out = []) {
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
      collectJsxFilesRecursive(path.join(dir, entry.name), out);
    } else if (entry.isFile() && (entry.name.endsWith('.tsx') || entry.name.endsWith('.jsx'))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function collectDomainPageFiles(rootDir) {
  const domainsDir = path.join(rootDir, 'domains');
  let domainEntries;
  try {
    domainEntries = fs.readdirSync(domainsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  domainEntries.sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of domainEntries) {
    if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
    const pagesDir = path.join(domainsDir, entry.name, 'web', 'pages');
    if (fs.existsSync(pagesDir) && fs.statSync(pagesDir).isDirectory()) {
      collectJsxFilesRecursive(pagesDir, files);
    }
  }
  return files;
}

function getLocation(sourceFile, node) {
  const pos = node.getStart(sourceFile);
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos);
  return { line: line + 1, column: character + 1 };
}

function getJsxTagName(tagNameNode) {
  if (ts.isIdentifier(tagNameNode)) {
    return tagNameNode.text;
  }
  if (ts.isPropertyAccessExpression(tagNameNode)) {
    return `${getJsxTagName(tagNameNode.expression)}.${tagNameNode.name.text}`;
  }
  if (ts.isJsxNamespacedName(tagNameNode)) {
    return `${tagNameNode.namespace.text}:${tagNameNode.name.text}`;
  }
  return tagNameNode.getText();
}

const SINGLE_LINE_CELL_COMPONENT_TAGS = new Set([
  'SingleLineCell',
  'EntityRefCell',
  'PersonRefCell',
  'OrgRefCell',
]);

function isSingleLineCellTag(tagName) {
  if (SINGLE_LINE_CELL_COMPONENT_TAGS.has(tagName)) return true;
  const dotIdx = tagName.lastIndexOf('.');
  return dotIdx !== -1 && SINGLE_LINE_CELL_COMPONENT_TAGS.has(tagName.slice(dotIdx + 1));
}

function isClassAttributeName(attrName) {
  return attrName === 'class' || attrName === 'className' || attrName.endsWith('ClassName');
}

/**
 * Inspect an expression subtree for references to a specific CSS class identifier
 * (via property access `*.<token>`, element access `*['<token>']`, or string/template
 * literal word match).
 */
function expressionReferencesClassToken(expr, token, wordRegex) {
  let found = false;
  function visit(node) {
    if (found || !node) return;
    if (ts.isPropertyAccessExpression(node) && node.name.text === token) {
      found = true;
      return;
    }
    if (ts.isElementAccessExpression(node)) {
      const arg = node.argumentExpression;
      if (
        (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
        arg.text === token
      ) {
        found = true;
        return;
      }
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (wordRegex.test(node.text)) {
        found = true;
        return;
      }
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (wordRegex.test(node.text)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(expr);
  return found;
}

function jsxOpeningHasSingleTextCellClass(openingLike) {
  for (const prop of openingLike.attributes.properties) {
    if (!ts.isJsxAttribute(prop)) continue;
    const attrName = prop.name.getText();
    if (!isClassAttributeName(attrName) || !prop.initializer) continue;

    if (ts.isStringLiteral(prop.initializer)) {
      if (SINGLE_TEXT_CELL_WORD_REGEX.test(prop.initializer.text)) {
        return true;
      }
    } else if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
      if (
        expressionReferencesClassToken(
          prop.initializer.expression,
          'singleTextCell',
          SINGLE_TEXT_CELL_WORD_REGEX,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function findStringCellSubMatches(expr, out = []) {
  function visit(node) {
    if (!node) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      // Skip element-access argument literals like `styles['cellSub']` (handled separately).
      if (
        ts.isElementAccessExpression(node.parent) &&
        node.parent.argumentExpression === node
      ) {
        return;
      }
      if (CELL_SUB_WORD_REGEX.test(node.text)) {
        out.push(node);
      }
      return;
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (CELL_SUB_WORD_REGEX.test(node.text)) {
        out.push(node);
      }
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(expr);
  return out;
}

function hasNonEmptyJsxChild(children) {
  for (const child of children) {
    if (ts.isJsxText(child)) {
      if (child.text.trim().length > 0) return true;
      continue;
    }
    if (ts.isJsxExpression(child)) {
      if (child.expression) return true;
      continue;
    }
    return true;
  }
  return false;
}

export function lintSingleLineCellsSource(content, relPath) {
  const scriptKind = relPath.endsWith('.jsx') ? ts.ScriptKind.JSX : ts.ScriptKind.TSX;
  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const violations = [];
  const seenKeys = new Set();

  function addViolation(node, code, message) {
    const { line, column } = getLocation(sourceFile, node);
    const key = `${relPath}:${line}:${column}:${code}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    violations.push({
      file: relPath,
      line,
      column,
      code,
      message,
    });
  }

  function checkOpeningAttributes(openingLike, tagName) {
    const isSingleLineComponent = isSingleLineCellTag(tagName);
    for (const prop of openingLike.attributes.properties) {
      if (!ts.isJsxAttribute(prop)) continue;
      const attrName = prop.name.getText();

      if (isSingleLineComponent && FORBIDDEN_SINGLE_LINE_CELL_PROPS.has(attrName)) {
        addViolation(
          prop,
          'FORBIDDEN_SINGLE_LINE_CELL_PROP',
          `<${tagName}> forbids "${attrName}" prop; keep table cells strictly single-line (use tooltip/title or hoverSubtitle instead).`,
        );
      }

      if (isClassAttributeName(attrName) && prop.initializer) {
        if (ts.isStringLiteral(prop.initializer)) {
          if (CELL_SUB_WORD_REGEX.test(prop.initializer.text)) {
            addViolation(
              prop.initializer,
              'FORBIDDEN_CELL_SUB',
              `Forbidden "cellSub" class in "${attrName}"; data-table cells must render strictly single-line (use <SingleLineCell> with tooltip/title instead).`,
            );
          }
        } else if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
          for (const litNode of findStringCellSubMatches(prop.initializer.expression)) {
            addViolation(
              litNode,
              'FORBIDDEN_CELL_SUB',
              `Forbidden "cellSub" class token in "${attrName}"; data-table cells must render strictly single-line (use <SingleLineCell> with tooltip/title instead).`,
            );
          }
        }
      }
    }
  }

  function visit(node, activeSingleLineCellContext) {
    // 1. Block `*.cellSub` property access and `*['cellSub']` element access anywhere in domain page files.
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'cellSub') {
      addViolation(
        node,
        'FORBIDDEN_CELL_SUB',
        'Forbidden "cellSub" reference in data-table page; render single-line content via <SingleLineCell> with tooltip/title instead.',
      );
    } else if (ts.isElementAccessExpression(node)) {
      const arg = node.argumentExpression;
      if (
        (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
        arg.text === 'cellSub'
      ) {
        addViolation(
          node,
          'FORBIDDEN_CELL_SUB',
          'Forbidden "cellSub" style reference in data-table page; render single-line content via <SingleLineCell> with tooltip/title instead.',
        );
      }
    }

    // 2. Handle self-closing JSX elements (<Tag ... />).
    if (ts.isJsxSelfClosingElement(node)) {
      const tagName = getJsxTagName(node.tagName);
      const lowerTag = tagName.toLowerCase();

      if (activeSingleLineCellContext && (lowerTag === 'div' || lowerTag === 'br')) {
        addViolation(
          node,
          lowerTag === 'div'
            ? 'FORBIDDEN_NESTED_DIV_IN_SINGLE_LINE_CELL'
            : 'FORBIDDEN_NESTED_BR_IN_SINGLE_LINE_CELL',
          `Forbidden nested <${lowerTag}> inside ${activeSingleLineCellContext}; keep table cells strictly single-line.`,
        );
      }

      checkOpeningAttributes(node, tagName);
      // Inspect attribute expressions with outer context cleared so prop payloads (e.g. Tooltip content)
      // are still checked for cellSub without false nested-div errors, while real JSX children are checked below.
      ts.forEachChild(node.attributes, (child) => visit(child, null));
      return;
    }

    // 3. Handle paired JSX elements (<Tag ...>...</Tag>).
    if (ts.isJsxElement(node)) {
      const opening = node.openingElement;
      const tagName = getJsxTagName(opening.tagName);
      const lowerTag = tagName.toLowerCase();

      if (activeSingleLineCellContext && (lowerTag === 'div' || lowerTag === 'br')) {
        addViolation(
          opening,
          lowerTag === 'div'
            ? 'FORBIDDEN_NESTED_DIV_IN_SINGLE_LINE_CELL'
            : 'FORBIDDEN_NESTED_BR_IN_SINGLE_LINE_CELL',
          `Forbidden nested <${lowerTag}> inside ${activeSingleLineCellContext}; keep table cells strictly single-line.`,
        );
      }

      const isSingleLineComp = isSingleLineCellTag(tagName);
      if (isSingleLineComp && hasNonEmptyJsxChild(node.children)) {
        addViolation(
          opening,
          'FORBIDDEN_SINGLE_LINE_CELL_CHILDREN',
          `<${tagName}> must be self-closing and must not wrap JSX children.`,
        );
      }

      checkOpeningAttributes(opening, tagName);
      ts.forEachChild(opening.attributes, (child) => visit(child, null));

      const nextContext = isSingleLineComp
        ? `<${tagName}>`
        : jsxOpeningHasSingleTextCellClass(opening)
          ? `singleTextCell (<${tagName}>)`
          : activeSingleLineCellContext;

      for (const child of node.children) {
        visit(child, nextContext);
      }
      return;
    }

    ts.forEachChild(node, (child) => visit(child, activeSingleLineCellContext));
  }

  visit(sourceFile, null);
  return { violations };
}

export function scanSingleLineCells(rootDir = DEFAULT_REPO_ROOT) {
  const files = collectDomainPageFiles(rootDir);
  const violations = [];

  for (const absPath of files) {
    const relPath = normalizeRelPath(rootDir, absPath);
    const content = fs.readFileSync(absPath, 'utf-8');
    const result = lintSingleLineCellsSource(content, relPath);
    violations.push(...result.violations);
  }

  return {
    ok: violations.length === 0,
    rootDir,
    scannedFiles: files.length,
    violationCount: violations.length,
    violations,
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
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const { rootDir, json } = parseCliArgs(process.argv.slice(2));
  const report = scanSingleLineCells(rootDir);

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log(
      `[lint:single-line-cells] PASS (${report.scannedFiles} domain page files scanned, 0 violations).`,
    );
  } else {
    console.error(
      `[lint:single-line-cells] FAIL (${report.violationCount} violations across ${report.scannedFiles} domain page files):`,
    );
    for (const v of report.violations) {
      console.error(`  - ${v.file}:${v.line}:${v.column} [${v.code}] ${v.message}`);
    }
  }

  process.exit(report.ok ? 0 : 1);
}
