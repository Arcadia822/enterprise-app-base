#!/usr/bin/env node
/**
 * Static Domain UI Copy & Sidebar Navigation Guardrail.
 *
 * Scans `domains/*\/web/**\/*.{ts,tsx}` (excluding tests) using the TypeScript
 * AST to enforce `.agents/skills/build-on-app-base/SKILL.md`:
 *
 *   (a) Copy discipline (§3):
 *       - `FORBIDDEN_AI_FILLER`:
 *         Blocks AI/marketing filler phrases:
 *         `实时掌握`, `全流程追踪`, `一键赋能`, `智能洞察`, `全面提升`, `打造闭环`, `赋能业务`
 *       - `FORBIDDEN_TECH_JARGON`:
 *         Blocks internal engineering jargon in user-facing copy:
 *         `基于 Triple-Store`, `V3 权限引擎`, `Canvas 防作弊`, `UTF-8 BOM`, `合成测试身份`
 *
 *   (b) Navigation discipline (§5):
 *       Inspects `DomainNavItem` definitions (both direct object literals in
 *       `navigation.items` / typed arrays AND `IDS.map((id) => ({ ... }))`
 *       patterns backed by `defineNamespace` / const records) to enforce:
 *       - `NAV_LABEL_TOO_LONG`: Chinese sidebar label must be <= 4 CJK characters.
 *       - `MISSING_NAV_ICON`: Every `DomainNavItem` must explicitly specify `icon`
 *         (and any static record lookup `ICON_MAP[id]` must define a non-null entry).
 *       - `DUPLICATE_PERMISSIONS_NAV_ITEM`: Forbids duplicate `/permissions` sidebar
 *         items (>1 permissions nav entry, or a permissions nav entry combined with
 *         explicit `shell.features.permissions: true`).
 *
 * Usage:
 *   node scripts/check-ui-copy-and-nav.mjs [--root <dir>] [--json]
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

const FORBIDDEN_AI_FILLER = [
  '实时掌握',
  '全流程追踪',
  '一键赋能',
  '智能洞察',
  '全面提升',
  '打造闭环',
  '赋能业务',
];

const FORBIDDEN_TECH_JARGON = [
  '基于 Triple-Store',
  'V3 权限引擎',
  'Canvas 防作弊',
  'UTF-8 BOM',
  '合成测试身份',
];

const MAX_CJK_NAV_LABEL_LEN = 4;
const CJK_CHAR_REGEX = /[\u3400-\u9FFF\uF900-\uFAFF]/g;

function normalizeRelPath(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

function isTestFile(relPath) {
  return (
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relPath) ||
    relPath.includes('/__tests__/') ||
    relPath.includes('/test/') ||
    relPath.includes('/tests/')
  );
}

function collectDomainWebFiles(rootDir) {
  const domainsDir = path.join(rootDir, 'domains');
  let domainEntries;
  try {
    domainEntries = fs.readdirSync(domainsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  domainEntries.sort((a, b) => a.name.localeCompare(b.name));
  const files = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (
        entry.isFile() &&
        (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
        !entry.name.endsWith('.d.ts')
      ) {
        const fullPath = path.join(dir, entry.name);
        if (!isTestFile(normalizeRelPath(rootDir, fullPath))) {
          files.push(fullPath);
        }
      }
    }
  }

  for (const entry of domainEntries) {
    if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
    const webDir = path.join(domainsDir, entry.name, 'web');
    if (fs.existsSync(webDir) && fs.statSync(webDir).isDirectory()) {
      walk(webDir);
    }
  }

  return files;
}

function getLocation(sourceFile, node) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: line + 1, column: character + 1 };
}

function getPropertyNameText(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function unwrapExpression(expr) {
  let current = expr;
  while (current) {
    if (
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    break;
  }
  return current;
}

function getObjectProp(objLiteral, propName) {
  for (const prop of objLiteral.properties) {
    if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === propName) {
      return prop.initializer;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return prop.name;
    }
  }
  return null;
}

function countCjkChars(text) {
  const matches = text.match(CJK_CHAR_REGEX);
  return matches ? matches.length : 0;
}

function isPermissionsValue(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim().toLowerCase();
  return trimmed === 'permissions' || trimmed === '/permissions';
}

function typeNodeMentionsDomainNavItem(typeNode) {
  if (!typeNode) return false;
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    if (typeNode.typeName.text === 'DomainNavItem') return true;
  }
  let found = false;
  ts.forEachChild(typeNode, (child) => {
    if (!found && typeNodeMentionsDomainNavItem(child)) {
      found = true;
    }
  });
  return found;
}

/**
 * Collect top-level const initializers in the source file so patterns like
 * `TEMPLATE_NAV_IDS.map((id) => ({ id, label: { zh: ns.zh.nav[id] }, icon: ICONS[id] }))`
 * can be statically inspected.
 */
function buildTopLevelConstMap(sourceFile) {
  const map = new Map();
  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) {
        map.set(decl.name.text, unwrapExpression(decl.initializer));
      }
    }
  }
  return map;
}

function extractStringArray(expr, constMap) {
  const unwrapped = unwrapExpression(expr);
  if (!unwrapped) return null;
  if (ts.isIdentifier(unwrapped) && constMap.has(unwrapped.text)) {
    return extractStringArray(constMap.get(unwrapped.text), constMap);
  }
  if (ts.isArrayLiteralExpression(unwrapped)) {
    const values = [];
    for (const el of unwrapped.elements) {
      const item = unwrapExpression(el);
      if (ts.isStringLiteral(item) || ts.isNoSubstitutionTemplateLiteral(item)) {
        values.push(item.text);
      } else {
        return null;
      }
    }
    return values;
  }
  return null;
}

function resolveObjectFromExpr(expr, constMap) {
  const unwrapped = unwrapExpression(expr);
  if (!unwrapped) return null;
  if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped;
  if (ts.isIdentifier(unwrapped) && constMap.has(unwrapped.text)) {
    return resolveObjectFromExpr(constMap.get(unwrapped.text), constMap);
  }
  if (
    ts.isCallExpression(unwrapped) &&
    ts.isIdentifier(unwrapped.expression) &&
    unwrapped.expression.text === 'defineNamespace' &&
    unwrapped.arguments.length >= 1
  ) {
    return resolveObjectFromExpr(unwrapped.arguments[0], constMap);
  }
  return null;
}

function resolveMemberChainObject(expr, constMap) {
  const unwrapped = unwrapExpression(expr);
  if (!unwrapped) return null;
  if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped;
  if (ts.isIdentifier(unwrapped)) {
    return resolveObjectFromExpr(unwrapped, constMap);
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const parentObj = resolveMemberChainObject(unwrapped.expression, constMap);
    if (!parentObj) return null;
    const propInit = getObjectProp(parentObj, unwrapped.name.text);
    return propInit ? resolveObjectFromExpr(propInit, constMap) : null;
  }
  return null;
}

function resolveStaticString(expr, idParamName, currentId, constMap) {
  const unwrapped = unwrapExpression(expr);
  if (!unwrapped) return null;
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  if (idParamName && currentId !== null && ts.isIdentifier(unwrapped) && unwrapped.text === idParamName) {
    return currentId;
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    const obj = resolveMemberChainObject(unwrapped.expression, constMap);
    const keyVal = resolveStaticString(unwrapped.argumentExpression, idParamName, currentId, constMap);
    if (obj && keyVal !== null) {
      const entry = getObjectProp(obj, keyVal);
      if (entry) {
        return resolveStaticString(entry, null, null, constMap);
      }
    }
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const obj = resolveMemberChainObject(unwrapped.expression, constMap);
    if (obj) {
      const entry = getObjectProp(obj, unwrapped.name.text);
      if (entry) {
        return resolveStaticString(entry, null, null, constMap);
      }
    }
  }
  return null;
}

function resolveIconPresence(iconExpr, idParamName, currentId, constMap) {
  if (!iconExpr) return false;
  const unwrapped = unwrapExpression(iconExpr);
  if (!unwrapped) return false;
  if (
    unwrapped.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(unwrapped) && unwrapped.text === 'undefined')
  ) {
    return false;
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    const obj = resolveMemberChainObject(unwrapped.expression, constMap);
    const keyVal = resolveStaticString(unwrapped.argumentExpression, idParamName, currentId, constMap);
    if (obj && keyVal !== null) {
      const entry = getObjectProp(obj, keyVal);
      if (!entry) return false;
      return resolveIconPresence(entry, null, null, constMap);
    }
  }
  return true;
}

function hasExplicitPermissionsFeatureTrue(pluginObj) {
  const shellExpr = getObjectProp(pluginObj, 'shell');
  const shellObj = shellExpr ? unwrapExpression(shellExpr) : null;
  if (!shellObj || !ts.isObjectLiteralExpression(shellObj)) return false;

  const featuresExpr = getObjectProp(shellObj, 'features');
  const featuresObj = featuresExpr ? unwrapExpression(featuresExpr) : null;
  if (!featuresObj || !ts.isObjectLiteralExpression(featuresObj)) return false;

  const permExpr = getObjectProp(featuresObj, 'permissions');
  const permVal = permExpr ? unwrapExpression(permExpr) : null;
  return Boolean(permVal && permVal.kind === ts.SyntaxKind.TrueKeyword);
}

export function lintUiCopyAndNavSource(content, relPath) {
  const scriptKind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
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
    const key = `${relPath}:${line}:${column}:${code}:${message}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    violations.push({ file: relPath, line, column, code, message });
  }

  // (a) Copy checks on string literals, template literals, and JSX text (skipping import specifiers)
  function checkCopyText(node, text) {
    if (!text) return;
    if (ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent)) return;

    for (const phrase of FORBIDDEN_AI_FILLER) {
      if (text.includes(phrase)) {
        addViolation(
          node,
          'FORBIDDEN_AI_FILLER',
          `Forbidden AI marketing filler "${phrase}" in UI copy; use plain factual operational wording.`,
        );
      }
    }

    const lowered = text.toLowerCase();
    for (const phrase of FORBIDDEN_TECH_JARGON) {
      if (lowered.includes(phrase.toLowerCase())) {
        addViolation(
          node,
          'FORBIDDEN_TECH_JARGON',
          `Forbidden user-facing technical jargon "${phrase}" in UI copy; replace with plain business terminology.`,
        );
      }
    }
  }

  const constMap = buildTopLevelConstMap(sourceFile);
  const checkedNavNodes = new Set();

  function inspectNavGroup(items, explicitPermissionsFeature) {
    const permissionItems = [];

    for (const item of items) {
      // Label CJK length check
      if (typeof item.zhLabel === 'string') {
        const cjkCount = countCjkChars(item.zhLabel);
        if (cjkCount > MAX_CJK_NAV_LABEL_LEN) {
          addViolation(
            item.labelNode ?? item.node,
            'NAV_LABEL_TOO_LONG',
            `Chinese sidebar label "${item.zhLabel}" has ${cjkCount} CJK chars (max ${MAX_CJK_NAV_LABEL_LEN}).`,
          );
        }
      }

      // Explicit icon check
      if (!item.hasIcon) {
        addViolation(
          item.node,
          'MISSING_NAV_ICON',
          `DomainNavItem "${item.id ?? '(unknown)'}" must explicitly specify a distinct "icon" component.`,
        );
      }

      if (
        isPermissionsValue(item.id) ||
        isPermissionsValue(item.menuCode) ||
        isPermissionsValue(item.path) ||
        isPermissionsValue(item.href)
      ) {
        permissionItems.push(item);
      }
    }

    if (permissionItems.length > 1) {
      for (const dup of permissionItems.slice(1)) {
        addViolation(
          dup.node,
          'DUPLICATE_PERMISSIONS_NAV_ITEM',
          `Duplicate "/permissions" sidebar item "${dup.id ?? dup.path ?? dup.href}"; keep only one permissions entry or use the built-in AppShell entry.`,
        );
      }
    } else if (permissionItems.length === 1 && explicitPermissionsFeature) {
      addViolation(
        permissionItems[0].node,
        'DUPLICATE_PERMISSIONS_NAV_ITEM',
        `Sidebar item "${permissionItems[0].id ?? permissionItems[0].path ?? permissionItems[0].href}" duplicates the built-in AppShell "/permissions" entry when shell.features.permissions is true.`,
      );
    }
  }

  function extractItemFromObject(objNode, idParamName, currentId) {
    const id = resolveStaticString(getObjectProp(objNode, 'id'), idParamName, currentId, constMap);
    const menuCode = resolveStaticString(
      getObjectProp(objNode, 'menuCode'),
      idParamName,
      currentId,
      constMap,
    );
    const pathVal = resolveStaticString(
      getObjectProp(objNode, 'path'),
      idParamName,
      currentId,
      constMap,
    );
    const hrefVal = resolveStaticString(
      getObjectProp(objNode, 'href'),
      idParamName,
      currentId,
      constMap,
    );

    const labelExpr = getObjectProp(objNode, 'label');
    let zhLabel = null;
    let labelNode = labelExpr;
    if (labelExpr) {
      const labelObj = resolveObjectFromExpr(labelExpr, constMap);
      if (labelObj) {
        const zhExpr = getObjectProp(labelObj, 'zh');
        labelNode = zhExpr ?? labelExpr;
        zhLabel = zhExpr ? resolveStaticString(zhExpr, idParamName, currentId, constMap) : null;
      } else {
        zhLabel = resolveStaticString(labelExpr, idParamName, currentId, constMap);
      }
    }

    const iconExpr = getObjectProp(objNode, 'icon');
    const hasIcon = resolveIconPresence(iconExpr, idParamName, currentId, constMap);

    return {
      node: objNode,
      labelNode,
      id,
      menuCode,
      path: pathVal,
      href: hrefVal,
      zhLabel,
      hasIcon,
    };
  }

  function extractItemsFromNavItemsExpr(expr) {
    const unwrapped = unwrapExpression(expr);
    if (!unwrapped) return [];
    checkedNavNodes.add(unwrapped);

    if (ts.isArrayLiteralExpression(unwrapped)) {
      const items = [];
      for (const el of unwrapped.elements) {
        const obj = unwrapExpression(el);
        if (obj && ts.isObjectLiteralExpression(obj)) {
          checkedNavNodes.add(obj);
          items.push(extractItemFromObject(obj, null, null));
        }
      }
      return items;
    }

    // Handle `IDS.map((id) => ({ ... }))`
    if (
      ts.isCallExpression(unwrapped) &&
      ts.isPropertyAccessExpression(unwrapped.expression) &&
      unwrapped.expression.name.text === 'map' &&
      unwrapped.arguments.length >= 1
    ) {
      const ids = extractStringArray(unwrapped.expression.expression, constMap);
      const callback = unwrapExpression(unwrapped.arguments[0]);
      if (ids && callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
        const paramName =
          callback.parameters[0] && ts.isIdentifier(callback.parameters[0].name)
            ? callback.parameters[0].name.text
            : null;
        let bodyObj = null;
        if (ts.isObjectLiteralExpression(unwrapExpression(callback.body))) {
          bodyObj = unwrapExpression(callback.body);
        } else if (ts.isBlock(callback.body)) {
          for (const stmt of callback.body.statements) {
            if (ts.isReturnStatement(stmt) && stmt.expression) {
              const ret = unwrapExpression(stmt.expression);
              if (ret && ts.isObjectLiteralExpression(ret)) {
                bodyObj = ret;
                break;
              }
            }
          }
        }
        if (bodyObj) {
          checkedNavNodes.add(bodyObj);
          return ids.map((id) => extractItemFromObject(bodyObj, paramName, id));
        }
      }
    }

    return [];
  }

  function visit(node) {
    // Copy checks
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      checkCopyText(node, node.text);
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      checkCopyText(node, node.text);
    } else if (ts.isJsxText(node)) {
      checkCopyText(node, node.text);
    }

    // Plugin object literals with `navigation: { items: [...] }`
    if (ts.isObjectLiteralExpression(node)) {
      const navProp = getObjectProp(node, 'navigation');
      const navObj = navProp ? unwrapExpression(navProp) : null;
      if (navObj && ts.isObjectLiteralExpression(navObj)) {
        const itemsProp = getObjectProp(navObj, 'items');
        if (itemsProp) {
          const items = extractItemsFromNavItemsExpr(itemsProp);
          if (items.length > 0) {
            inspectNavGroup(items, hasExplicitPermissionsFeatureTrue(node));
          }
        }
      }
    }

    // Explicitly typed `DomainNavItem` / `DomainNavItem[]` variable declarations
    if (ts.isVariableDeclaration(node) && node.initializer && typeNodeMentionsDomainNavItem(node.type)) {
      const init = unwrapExpression(node.initializer);
      if (init && !checkedNavNodes.has(init)) {
        if (ts.isArrayLiteralExpression(init)) {
          const items = extractItemsFromNavItemsExpr(init);
          if (items.length > 0) inspectNavGroup(items, false);
        } else if (ts.isObjectLiteralExpression(init)) {
          checkedNavNodes.add(init);
          inspectNavGroup([extractItemFromObject(init, null, null)], false);
        }
      }
    }

    // `satisfies DomainNavItem` or `as DomainNavItem`
    if (
      (ts.isSatisfiesExpression(node) || ts.isAsExpression(node)) &&
      typeNodeMentionsDomainNavItem(node.type)
    ) {
      const expr = unwrapExpression(node.expression);
      if (expr && !checkedNavNodes.has(expr)) {
        if (ts.isArrayLiteralExpression(expr)) {
          const items = extractItemsFromNavItemsExpr(expr);
          if (items.length > 0) inspectNavGroup(items, false);
        } else if (ts.isObjectLiteralExpression(expr)) {
          checkedNavNodes.add(expr);
          inspectNavGroup([extractItemFromObject(expr, null, null)], false);
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { violations };
}

export function scanUiCopyAndNav(rootDir = DEFAULT_REPO_ROOT) {
  const files = collectDomainWebFiles(rootDir);
  const violations = [];

  for (const absPath of files) {
    const relPath = normalizeRelPath(rootDir, absPath);
    const content = fs.readFileSync(absPath, 'utf-8');
    const result = lintUiCopyAndNavSource(content, relPath);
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
  path.resolve(process.argv[1]) === path.resolve(currentFilename);

if (isDirectRun) {
  const { rootDir, json } = parseCliArgs(process.argv.slice(2));
  const report = scanUiCopyAndNav(rootDir);

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log(
      `[lint:ui-copy-and-nav] PASS (${report.scannedFiles} domain web files scanned, 0 violations).`,
    );
  } else {
    console.error(
      `[lint:ui-copy-and-nav] FAIL (${report.violationCount} violations across ${report.scannedFiles} domain web files):`,
    );
    for (const v of report.violations) {
      console.error(`  - ${v.file}:${v.line}:${v.column} [${v.code}] ${v.message}`);
    }
  }

  process.exit(report.ok ? 0 : 1);
}
