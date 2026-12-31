#!/usr/bin/env node
/**
 * Static 3-Layer UI Boundary Enforcer.
 *
 * Scans Layer 1 (`packages/ui-kit/src/**`), Layer 2 (`packages/bi-shell/src/**`,
 * `packages/app-shell/src/**`), Layer 3 (`domains/<domain>/web/**`), and browser
 * composition roots (`apps/web/src/**`, `apps/status-page/src/**`) using the
 * TypeScript AST parser and blocks UI boundary violations:
 *
 *   1. `UI_LAYER_UPWARD_IMPORT`:
 *      - Blocks `packages/ui-kit/src/**` from importing `@local-bi/bi-shell`,
 *        `@local-bi/app-shell`, `@local-bi/platform-core`, `@local-bi/analytics-core`,
 *        or `domains/<id>` (bare or relative).
 *      - Blocks `packages/bi-shell/src/**` and `packages/app-shell/src/**` from
 *        importing `domains/<id>` (bare or relative).
 *   2. `DOMAIN_DIRECT_BI_SHELL_IMPORT`:
 *      - Blocks `domains/<domain>/web/**`, `apps/web/src/**`, and
 *        `apps/status-page/src/**` from importing `@local-bi/bi-shell` directly
 *        (must go through `@local-bi/app-shell`).
 *   3. `DOMAIN_BYPASS_SHELL_LAYOUT`:
 *      - Blocks `domains/<domain>/web/**` from importing `DataTablePageLayout`,
 *        `EntityDetailPageLayout`, or `InboxPageLayout` from
 *        `@local-bi/ui-kit/arc/page-layouts` (or ui-kit barrels); must import
 *        from `@local-bi/app-shell/layouts`.
 *   4. `DOMAIN_DIRECT_RADIX_IMPORT`:
 *      - Blocks `domains/<domain>/web/**` from importing `@radix-ui/<pkg>` directly
 *        (new primitives must live inside `packages/ui-kit/src/arc/`).
 *   5. `UI_DEEP_INTERNAL_PATH`:
 *      - Blocks imports targeting `@local-bi/ui-kit/arc/lib/<path>`,
 *        `@local-bi/ui-kit/src/<path>`, or raw `.tsx` leaf files inside
 *        `@local-bi/ui-kit/arc/<component>/<file>.tsx` from outside `packages/ui-kit`.
 *      - Supports a frozen explicit `(file, specifier)` legacy allowlist
 *        (TODO(W4-T4)) so pre-existing deep imports are ratcheted without
 *        allowing any new deep imports; pass `--strict` to disable the allowlist.
 *   6. `DOMAIN_RAW_SERVER_IMPORT`:
 *      - Blocks browser layers (`domains/<domain>/web/**`, `apps/web/src/**`,
 *        `apps/status-page/src/**`, `packages/bi-shell/src/**`,
 *        `packages/app-shell/src/**`) from importing `@local-bi/platform-core`
 *        or `@local-bi/analytics-core/server`.
 *
 * Usage:
 *   node scripts/check-ui-layers.mjs [--root <dir>] [--json] [--strict]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_FILE);
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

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

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

const UI_KIT_FORBIDDEN_PACKAGES = [
  '@local-bi/bi-shell',
  '@local-bi/app-shell',
  '@local-bi/platform-core',
  '@local-bi/analytics-core',
  '@local-bi/data-core',
];

const UI_KIT_FORBIDDEN_REL_PREFIXES = [
  'packages/bi-shell',
  'packages/app-shell',
  'packages/platform-core',
  'packages/analytics-core',
  'packages/data-core',
  'domains',
];

const PUBLIC_ARC_MULTI_SEGMENT_EXPORTS = new Set([
  '@local-bi/ui-kit/arc/date-range-picker/utils',
  '@local-bi/ui-kit/arc/blocks/agent-routines',
  '@local-bi/ui-kit/arc/blocks/ai-chat',
  '@local-bi/ui-kit/arc/blocks/funnel-builder',
  '@local-bi/ui-kit/arc/blocks/month-calendar',
  '@local-bi/ui-kit/arc/blocks/revenue-globe',
  '@local-bi/ui-kit/arc/blocks/uptime-status',
]);

const RAW_CODE_EXT_REGEX = /\.[mc]?[jt]sx?$/i;
const TEST_FILE_REGEX = /\.(?:test|spec)\.[mc]?[jt]sx?$/i;

const FORBIDDEN_SHELL_LAYOUT_SYMBOLS = new Set([
  'DataTablePageLayout',
  'EntityDetailPageLayout',
  'InboxPageLayout',
]);

const FORBIDDEN_SHELL_LAYOUT_LEAF_REGEX =
  /\/(?:data-table-page-layout|entity-detail-page-layout|inbox-page-layout)(?:\.[mc]?[jt]sx?)?$/i;

/**
 * TODO(W4-T4): Explicit frozen legacy allowlist for pre-existing deep `.tsx` / `/arc/lib/`
 * imports that predate `@local-bi/ui-kit` barrel normalization.
 *
 * Ratchet invariant:
 *   - Every entry is pinned to an exact `(repo-relative file, specifier)` pair.
 *   - Adding ANY new deep import to any existing or new file fails immediately.
 *   - W4-T4 will add barrel exports in `packages/ui-kit`, migrate these files,
 *     wire `lint:ui-layers` into `check:boundaries`, and empty this map.
 */
const LEGACY_UI_DEEP_IMPORT_ENTRIES = Object.freeze({
  'apps/status-page/src/StatusPageApp.tsx': [
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/blocks/uptime-status/uptime-status.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/screen-shell/screen-shell.tsx',
  ],
  'apps/status-page/src/main.tsx': ['@local-bi/ui-kit/arc/lib/arc-provider.tsx'],
  'apps/status-page/src/probe.ts': ['@local-bi/ui-kit/arc/blocks/uptime-status/uptime-data.ts'],
  'domains/_template/web/TemplateWorkbenchPages.tsx': [
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
  ],
  'packages/bi-shell/src/AppShell.tsx': [
    '@local-bi/ui-kit/arc/lib/arc-provider.tsx',
    '@local-bi/ui-kit/arc/screen-shell/screen-shell.tsx',
    '@local-bi/ui-kit/arc/toast-stack/toast-stack.tsx',
    '@local-bi/ui-kit/arc/tooltip/tooltip.tsx',
  ],
  'packages/bi-shell/src/components/AgentAccessDialog.tsx': [
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/copy-button/copy-button.tsx',
    '@local-bi/ui-kit/arc/dialog/dialog.tsx',
  ],
  'packages/bi-shell/src/components/AppSidebarFooter.tsx': [
    '@local-bi/ui-kit/arc/kbd/kbd.tsx',
    '@local-bi/ui-kit/arc/popover/popover.tsx',
    '@local-bi/ui-kit/arc/screen-shell/screen-shell.tsx',
    '@local-bi/ui-kit/arc/tooltip/tooltip.tsx',
  ],
  'packages/bi-shell/src/components/NotificationInboxBell.tsx': [
    '@local-bi/ui-kit/arc/popover/popover.tsx',
  ],
  'packages/bi-shell/src/components/SettingsModal.tsx': [
    '@local-bi/ui-kit/arc/dialog/dialog.tsx',
    '@local-bi/ui-kit/arc/kbd/kbd.tsx',
    '@local-bi/ui-kit/arc/popover/popover.tsx',
    '@local-bi/ui-kit/arc/search-field/search-field.tsx',
    '@local-bi/ui-kit/arc/switch/switch.tsx',
  ],
  'packages/bi-shell/src/components/permissions/AuthorizedMembersTable.tsx': [
    '@local-bi/ui-kit/arc/avatar/avatar.tsx',
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/checkbox/checkbox.tsx',
    '@local-bi/ui-kit/arc/empty-state/empty-state.tsx',
    '@local-bi/ui-kit/arc/popover/popover.tsx',
  ],
  'packages/bi-shell/src/components/permissions/DataSourceV3ConditionBuilder.tsx': [
    '@local-bi/ui-kit/arc/input/input.tsx',
    '@local-bi/ui-kit/arc/popover/popover.tsx',
    '@local-bi/ui-kit/arc/segmented-control/segmented-control.tsx',
    '@local-bi/ui-kit/arc/select/select.tsx',
  ],
  'packages/bi-shell/src/components/permissions/EffectivePermissionsSimulator.tsx': [
    '@local-bi/ui-kit/arc/avatar/avatar.tsx',
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/empty-state/empty-state.tsx',
    '@local-bi/ui-kit/arc/search-field/search-field.tsx',
  ],
  'packages/bi-shell/src/components/permissions/LoginAuthOrgModal.tsx': [
    '@local-bi/ui-kit/arc/avatar/avatar.tsx',
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/checkbox/checkbox.tsx',
  ],
  'packages/bi-shell/src/components/permissions/PermissionsConfirmDialog.tsx': [
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/dialog/dialog.tsx',
  ],
  'packages/bi-shell/src/components/permissions/RoleEditorModal.tsx': [
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/input/input.tsx',
  ],
  'packages/bi-shell/src/components/permissions/RolesManagementPanel.tsx': [
    '@local-bi/ui-kit/arc/avatar-group/avatar-group.tsx',
    '@local-bi/ui-kit/arc/avatar/avatar.tsx',
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/popover/popover.tsx',
  ],
  'packages/bi-shell/src/components/permissions/RuleDataSourcesStudioTab.tsx': [
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/checkbox/checkbox.tsx',
    '@local-bi/ui-kit/arc/segmented-control/segmented-control.tsx',
    '@local-bi/ui-kit/arc/select/select.tsx',
    '@local-bi/ui-kit/arc/switch/switch.tsx',
  ],
  'packages/bi-shell/src/components/permissions/RulePagesStudioTab.tsx': [
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/checkbox/checkbox.tsx',
    '@local-bi/ui-kit/arc/segmented-control/segmented-control.tsx',
    '@local-bi/ui-kit/arc/select/select.tsx',
    '@local-bi/ui-kit/arc/switch/switch.tsx',
  ],
  'packages/bi-shell/src/components/permissions/RuleScopeBuilder.tsx': [
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/popover/popover.tsx',
    '@local-bi/ui-kit/arc/segmented-control/segmented-control.tsx',
    '@local-bi/ui-kit/arc/select/select.tsx',
  ],
  'packages/bi-shell/src/components/permissions/RuleStudioEditor.tsx': [
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/input/input.tsx',
    '@local-bi/ui-kit/arc/switch/switch.tsx',
    '@local-bi/ui-kit/arc/tabs/tabs.tsx',
  ],
  'packages/bi-shell/src/components/workbench/DisplayMenu.tsx': [
    '@local-bi/ui-kit/arc/popover/popover.tsx',
    '@local-bi/ui-kit/arc/segmented-control/segmented-control.tsx',
    '@local-bi/ui-kit/arc/switch/switch.tsx',
  ],
  'packages/bi-shell/src/components/workbench/EnumMultiSelectMenu.tsx': [
    '@local-bi/ui-kit/arc/avatar/avatar.tsx',
    '@local-bi/ui-kit/arc/search-field/search-field.tsx',
  ],
  'packages/bi-shell/src/components/workbench/FilterBar.tsx': [
    '@local-bi/ui-kit/arc/avatar/avatar.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/input/input.tsx',
    '@local-bi/ui-kit/arc/popover/popover.tsx',
    '@local-bi/ui-kit/arc/search-field/search-field.tsx',
  ],
  'packages/bi-shell/src/components/workbench/FloatingTableBatchBar.tsx': [
    '@local-bi/ui-kit/arc/button/button.tsx',
  ],
  'packages/bi-shell/src/components/workbench/StandardDataTablePageLayout.tsx': [
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/dialog/dialog.tsx',
    '@local-bi/ui-kit/arc/empty-state/empty-state.tsx',
    '@local-bi/ui-kit/arc/sortable-data-table/sortable-data-table.tsx',
  ],
  'packages/bi-shell/src/pages/ActivitiesPage.tsx': [
    '@local-bi/ui-kit/arc/avatar/avatar.tsx',
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/empty-state/empty-state.tsx',
  ],
  'packages/bi-shell/src/pages/DeviceVerifyPage.tsx': [
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/screen-shell/screen-shell.tsx',
  ],
  'packages/bi-shell/src/pages/LoginPage.tsx': [
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/screen-shell/screen-shell.tsx',
  ],
  'packages/bi-shell/src/pages/ReportsPage.tsx': [
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
  ],
  'packages/bi-shell/src/pages/StatusPage.tsx': [
    '@local-bi/ui-kit/arc/badge/badge.tsx',
    '@local-bi/ui-kit/arc/blocks/uptime-status/uptime-data.ts',
    '@local-bi/ui-kit/arc/blocks/uptime-status/uptime-status.tsx',
    '@local-bi/ui-kit/arc/button/button.tsx',
    '@local-bi/ui-kit/arc/screen-shell/screen-shell.tsx',
    '@local-bi/ui-kit/arc/segmented-control/segmented-control.tsx',
  ],
  'packages/bi-shell/src/shell.ts': ['@local-bi/ui-kit/arc/toast-stack/toast-stack.tsx'],
});

export const LEGACY_UI_DEEP_IMPORT_ALLOWLIST = new Map(
  Object.entries(LEGACY_UI_DEEP_IMPORT_ENTRIES).map(([file, specs]) => [file, new Set(specs)]),
);

function normalizeRelPath(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

function normalizePosixPath(relPath) {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function classifyLayer(relPath) {
  const norm = normalizePosixPath(relPath);
  if (/(?:^|\/)__tests__\//.test(norm) || TEST_FILE_REGEX.test(norm)) {
    return null;
  }
  if (norm.startsWith('packages/ui-kit/src/')) return 'ui-kit';
  if (norm.startsWith('packages/bi-shell/src/')) return 'bi-shell';
  if (norm.startsWith('packages/app-shell/src/')) return 'app-shell';
  if (/^domains\/[^/]+\/web\//.test(norm)) return 'domain-web';
  if (norm.startsWith('apps/web/src/')) return 'app-web';
  if (norm.startsWith('apps/status-page/src/')) return 'app-status-page';
  return null;
}

function getDomainIdFromRelPath(normRelPath) {
  const match = /^domains\/([^/]+)\//.exec(normRelPath);
  return match ? match[1] : null;
}

function getScriptKind(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function matchesPackage(spec, pkgName) {
  return spec === pkgName || spec.startsWith(`${pkgName}/`);
}

function matchesRelPrefix(resolvedRel, prefix) {
  return resolvedRel === prefix || resolvedRel.startsWith(`${prefix}/`);
}

function stripSpecifierQuery(specifier) {
  return specifier.split(/[?#]/, 1)[0];
}

function resolveRelativeRepoPath(fromRelPath, specifier) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    return null;
  }
  const normFrom = normalizePosixPath(fromRelPath);
  const dir = path.posix.dirname(normFrom);
  return path.posix.normalize(path.posix.join(dir, specifier));
}

function getLocation(sourceFile, node) {
  const pos = node.getStart(sourceFile);
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos);
  return { line: line + 1, column: character + 1 };
}

function getRootEntityName(entityName) {
  if (ts.isIdentifier(entityName)) {
    return entityName.text;
  }
  if (ts.isQualifiedName(entityName)) {
    return getRootEntityName(entityName.left);
  }
  return null;
}

function extractModuleReferences(sourceFile) {
  const refs = [];

  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause;
        let namedSpecifiers = [];
        let hasNamespaceOrStar = false;

        if (clause) {
          if (clause.name) {
            namedSpecifiers.push('default');
          }
          if (clause.namedBindings) {
            if (ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                namedSpecifiers.push(el.propertyName ? el.propertyName.text : el.name.text);
              }
            } else if (ts.isNamespaceImport(clause.namedBindings)) {
              hasNamespaceOrStar = true;
            }
          }
        }

        refs.push({
          specifier: node.moduleSpecifier.text,
          node: node.moduleSpecifier,
          kind: 'import',
          namedSpecifiers,
          hasNamespaceOrStar,
        });
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        let namedSpecifiers = [];
        let hasNamespaceOrStar = false;

        if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) {
          hasNamespaceOrStar = true;
        } else if (ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            namedSpecifiers.push(el.propertyName ? el.propertyName.text : el.name.text);
          }
        }

        refs.push({
          specifier: node.moduleSpecifier.text,
          node: node.moduleSpecifier,
          kind: 'export',
          namedSpecifiers,
          hasNamespaceOrStar,
        });
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        refs.push({
          specifier: node.moduleReference.expression.text,
          node: node.moduleReference.expression,
          kind: 'import-equals',
          namedSpecifiers: null,
          hasNamespaceOrStar: true,
        });
      }
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isImportMetaGlob =
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'glob' &&
        ts.isMetaProperty(node.expression.expression) &&
        node.expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword;

      if ((isDynamicImport || isRequire) && node.arguments.length >= 1) {
        const arg = node.arguments[0];
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          refs.push({
            specifier: arg.text,
            node: arg,
            kind: isDynamicImport ? 'dynamic-import' : 'require',
            namedSpecifiers: null,
            hasNamespaceOrStar: true,
          });
        } else if (ts.isTemplateExpression(arg) && arg.head.text.length > 0) {
          refs.push({
            specifier: arg.head.text,
            node: arg,
            kind: isDynamicImport ? 'dynamic-import' : 'require',
            namedSpecifiers: null,
            hasNamespaceOrStar: true,
          });
        }
      } else if (isImportMetaGlob && node.arguments.length >= 1) {
        const firstArg = node.arguments[0];
        const patternNodes = ts.isArrayLiteralExpression(firstArg) ? firstArg.elements : [firstArg];
        for (const pNode of patternNodes) {
          if (ts.isStringLiteral(pNode) || ts.isNoSubstitutionTemplateLiteral(pNode)) {
            refs.push({
              specifier: pNode.text,
              node: pNode,
              kind: 'import-meta-glob',
              namedSpecifiers: null,
              hasNamespaceOrStar: true,
            });
          } else if (ts.isTemplateExpression(pNode) && pNode.head.text.length > 0) {
            refs.push({
              specifier: pNode.head.text,
              node: pNode,
              kind: 'import-meta-glob',
              namedSpecifiers: null,
              hasNamespaceOrStar: true,
            });
          }
        }
      }
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        const rootName = node.qualifier ? getRootEntityName(node.qualifier) : null;
        refs.push({
          specifier: node.argument.literal.text,
          node: node.argument.literal,
          kind: 'import-type',
          namedSpecifiers: rootName ? [rootName] : null,
          hasNamespaceOrStar: !rootName,
        });
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return refs;
}

function isDeepUiKitInternalPath(cleanSpec, resolvedRel) {
  if (matchesPackage(cleanSpec, '@local-bi/ui-kit/arc/lib')) {
    return true;
  }
  if (matchesPackage(cleanSpec, '@local-bi/ui-kit/src')) {
    return true;
  }
  if (cleanSpec.startsWith('@local-bi/ui-kit/arc/')) {
    if (RAW_CODE_EXT_REGEX.test(cleanSpec)) {
      return true;
    }
    const subPath = cleanSpec.slice('@local-bi/ui-kit/arc/'.length);
    if (subPath.includes('/') && !PUBLIC_ARC_MULTI_SEGMENT_EXPORTS.has(cleanSpec)) {
      return true;
    }
  }
  if (resolvedRel !== null && matchesRelPrefix(resolvedRel, 'packages/ui-kit/src')) {
    return true;
  }
  return false;
}

function isServerOnlyImport(cleanSpec, resolvedRel) {
  if (matchesPackage(cleanSpec, '@local-bi/platform-core')) {
    return true;
  }
  if (matchesPackage(cleanSpec, '@local-bi/analytics-core/server')) {
    return true;
  }
  if (matchesPackage(cleanSpec, '@local-bi/data-core/server')) {
    return true;
  }
  if (resolvedRel !== null) {
    if (matchesRelPrefix(resolvedRel, 'packages/platform-core')) {
      return true;
    }
    if (
      resolvedRel.startsWith('packages/analytics-core/src/server-') ||
      resolvedRel.startsWith('packages/data-core/src/server-') ||
      matchesRelPrefix(resolvedRel, 'packages/data-core/src/server')
    ) {
      return true;
    }
    if (/^domains\/[^/]+\/api(?:\/|$)/.test(resolvedRel)) {
      return true;
    }
  }
  return false;
}

function isPageLayoutsModule(cleanSpec, resolvedRel) {
  if (matchesPackage(cleanSpec, '@local-bi/ui-kit/arc/page-layouts')) {
    return true;
  }
  if (resolvedRel !== null && matchesRelPrefix(resolvedRel, 'packages/ui-kit/src/arc/page-layouts')) {
    return true;
  }
  return false;
}

function isUiKitLayoutBarrel(cleanSpec, resolvedRel) {
  if (
    cleanSpec === '@local-bi/ui-kit' ||
    cleanSpec === '@local-bi/ui-kit/arc' ||
    /^@local-bi\/ui-kit\/arc\/index(?:\.[mc]?[jt]sx?)?$/i.test(cleanSpec) ||
    /^@local-bi\/ui-kit\/src(?:\/(?:arc\/)?index(?:\.[mc]?[jt]sx?)?)?$/i.test(cleanSpec)
  ) {
    return true;
  }
  if (resolvedRel !== null) {
    return (
      resolvedRel === 'packages/ui-kit/src' ||
      resolvedRel === 'packages/ui-kit/src/arc' ||
      /^packages\/ui-kit\/src\/(?:arc\/)?index(?:\.[mc]?[jt]sx?)?$/i.test(resolvedRel)
    );
  }
  return false;
}

export function lintUiLayersSource(content, relPath, options = {}) {
  const strict = Boolean(options.strict);
  const normRelPath = normalizePosixPath(relPath);
  const layer = classifyLayer(normRelPath);
  if (!layer) {
    return { violations: [], legacyAllowlistedCount: 0 };
  }

  const sourceFile = ts.createSourceFile(
    normRelPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(normRelPath),
  );
  const refs = extractModuleReferences(sourceFile);

  const violations = [];
  const seenKeys = new Set();
  let legacyAllowlistedCount = 0;

  function addViolation(node, code, specifier, message) {
    const { line, column } = getLocation(sourceFile, node);
    const key = `${normRelPath}:${line}:${column}:${code}:${specifier}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    violations.push({
      file: normRelPath,
      line,
      column,
      code,
      specifier,
      message,
    });
  }

  for (const ref of refs) {
    const cleanSpec = stripSpecifierQuery(ref.specifier);
    const resolvedRel = resolveRelativeRepoPath(normRelPath, cleanSpec);

    // 1. UI_LAYER_UPWARD_IMPORT
    if (layer === 'ui-kit') {
      const violatesPkg =
        UI_KIT_FORBIDDEN_PACKAGES.some((pkg) => matchesPackage(cleanSpec, pkg)) ||
        matchesPackage(cleanSpec, 'domains');
      const violatesRel =
        resolvedRel !== null &&
        UI_KIT_FORBIDDEN_REL_PREFIXES.some((prefix) => matchesRelPrefix(resolvedRel, prefix));

      if (violatesPkg || violatesRel) {
        addViolation(
          ref.node,
          'UI_LAYER_UPWARD_IMPORT',
          ref.specifier,
          `Layer 1 (@local-bi/ui-kit) must not import upward/domain module "${ref.specifier}".`,
        );
      }
      continue;
    }

    if (layer === 'bi-shell' || layer === 'app-shell') {
      const importsDomain =
        matchesPackage(cleanSpec, 'domains') ||
        (resolvedRel !== null && matchesRelPrefix(resolvedRel, 'domains'));
      if (importsDomain) {
        addViolation(
          ref.node,
          'UI_LAYER_UPWARD_IMPORT',
          ref.specifier,
          `Layer 2 (${layer}) must not import Layer 3 domain module "${ref.specifier}".`,
        );
      }
    }

    // 2. DOMAIN_DIRECT_BI_SHELL_IMPORT
    if (layer === 'domain-web' || layer === 'app-web' || layer === 'app-status-page') {
      const importsBiShell =
        matchesPackage(cleanSpec, '@local-bi/bi-shell') ||
        (resolvedRel !== null && matchesRelPrefix(resolvedRel, 'packages/bi-shell'));
      if (importsBiShell) {
        addViolation(
          ref.node,
          'DOMAIN_DIRECT_BI_SHELL_IMPORT',
          ref.specifier,
          `Direct import of "${ref.specifier}" is forbidden in ${layer}; import from "@local-bi/app-shell/*" instead.`,
        );
      }
    }

    // 3. DOMAIN_BYPASS_SHELL_LAYOUT
    if (layer === 'domain-web') {
      const targetsPageLayouts = isPageLayoutsModule(cleanSpec, resolvedRel);
      const targetsUiKitBarrel = isUiKitLayoutBarrel(cleanSpec, resolvedRel);

      if (targetsPageLayouts || targetsUiKitBarrel) {
        const bypassedNames = (ref.namedSpecifiers ?? []).filter((name) =>
          FORBIDDEN_SHELL_LAYOUT_SYMBOLS.has(name),
        );
        const targetsLayoutLeaf =
          targetsPageLayouts && FORBIDDEN_SHELL_LAYOUT_LEAF_REGEX.test(cleanSpec);

        if (bypassedNames.length > 0) {
          addViolation(
            ref.node,
            'DOMAIN_BYPASS_SHELL_LAYOUT',
            ref.specifier,
            `Importing ${bypassedNames.join(', ')} from "${ref.specifier}" bypasses AppShell header hoisting; import from "@local-bi/app-shell/layouts" instead.`,
          );
        } else if (ref.hasNamespaceOrStar || targetsLayoutLeaf) {
          addViolation(
            ref.node,
            'DOMAIN_BYPASS_SHELL_LAYOUT',
            ref.specifier,
            `Namespace, star, or dynamic import of "${ref.specifier}" exposes unhoisted page layouts; use named imports for non-layout primitives and import DataTablePageLayout, EntityDetailPageLayout, or InboxPageLayout from "@local-bi/app-shell/layouts" instead.`,
          );
        }
      }
    }

    // 3b. Cross-domain isolation in Layer 3 (domains/<id>/web/**)
    if (layer === 'domain-web') {
      const currentDomain = getDomainIdFromRelPath(normRelPath);
      const targetDomain =
        resolvedRel !== null ? getDomainIdFromRelPath(resolvedRel) : getDomainIdFromRelPath(cleanSpec);
      const isCrossDomainRel = targetDomain !== null && targetDomain !== currentDomain;
      const isBareDomainPkg =
        matchesPackage(cleanSpec, 'domains') || cleanSpec.startsWith('@local-bi/domain-');

      if (isCrossDomainRel || isBareDomainPkg) {
        addViolation(
          ref.node,
          'DOMAIN_CROSS_DOMAIN_IMPORT',
          ref.specifier,
          `Domain "${currentDomain}" must not import from another domain via "${ref.specifier}".`,
        );
      }
    }

    // 4. DOMAIN_DIRECT_RADIX_IMPORT
    if (layer === 'domain-web') {
      if (matchesPackage(cleanSpec, '@radix-ui')) {
        addViolation(
          ref.node,
          'DOMAIN_DIRECT_RADIX_IMPORT',
          ref.specifier,
          `Direct Radix UI import "${ref.specifier}" is forbidden in domains/*/web; wrap Radix primitives in @local-bi/ui-kit instead.`,
        );
      }
    }

    // 5. UI_DEEP_INTERNAL_PATH (for all layers outside packages/ui-kit)
    if (isDeepUiKitInternalPath(cleanSpec, resolvedRel)) {
      const allowedSpecs = strict ? undefined : LEGACY_UI_DEEP_IMPORT_ALLOWLIST.get(normRelPath);
      if (allowedSpecs && allowedSpecs.has(ref.specifier)) {
        legacyAllowlistedCount += 1;
      } else {
        addViolation(
          ref.node,
          'UI_DEEP_INTERNAL_PATH',
          ref.specifier,
          `Deep internal @local-bi/ui-kit import "${ref.specifier}" is forbidden outside packages/ui-kit; use a public package entrypoint instead.`,
        );
      }
    }

    // 6. DOMAIN_RAW_SERVER_IMPORT
    if (isServerOnlyImport(cleanSpec, resolvedRel)) {
      addViolation(
        ref.node,
        'DOMAIN_RAW_SERVER_IMPORT',
        ref.specifier,
        `Importing server-only module "${ref.specifier}" is forbidden in browser UI layer (${layer}).`,
      );
    }
  }

  return { violations, legacyAllowlistedCount };
}

function collectSourceFilesRecursive(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  const sortedEntries = entries.toSorted((a, b) => a.name.localeCompare(b.name));
  for (const entry of sortedEntries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name) || entry.name === '__tests__') continue;
      collectSourceFilesRecursive(path.join(dir, entry.name), out);
    } else if (
      entry.isFile() &&
      SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) &&
      !TEST_FILE_REGEX.test(entry.name)
    ) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function collectLayerFiles(rootDir) {
  const files = [];
  const staticDirs = [
    path.join(rootDir, 'packages', 'ui-kit', 'src'),
    path.join(rootDir, 'packages', 'bi-shell', 'src'),
    path.join(rootDir, 'packages', 'app-shell', 'src'),
    path.join(rootDir, 'apps', 'web', 'src'),
    path.join(rootDir, 'apps', 'status-page', 'src'),
  ];

  for (const dir of staticDirs) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      collectSourceFilesRecursive(dir, files);
    }
  }

  const domainsDir = path.join(rootDir, 'domains');
  if (fs.existsSync(domainsDir) && fs.statSync(domainsDir).isDirectory()) {
    const entries = fs
      .readdirSync(domainsDir, { withFileTypes: true })
      .toSorted((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
      const webDir = path.join(domainsDir, entry.name, 'web');
      if (fs.existsSync(webDir) && fs.statSync(webDir).isDirectory()) {
        collectSourceFilesRecursive(webDir, files);
      }
    }
  }

  return files;
}

export function scanUiLayers(rootDir = DEFAULT_REPO_ROOT, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Scan root does not exist or is not a directory: ${resolvedRoot}`);
  }

  const strict = Boolean(options.strict);
  const files = collectLayerFiles(resolvedRoot);
  const violations = [];
  let legacyAllowlistedCount = 0;

  for (const absPath of files) {
    const relPath = normalizeRelPath(resolvedRoot, absPath);
    const content = fs.readFileSync(absPath, 'utf-8');
    const result = lintUiLayersSource(content, relPath, { strict });
    violations.push(...result.violations);
    legacyAllowlistedCount += result.legacyAllowlistedCount;
  }

  return {
    ok: violations.length === 0,
    rootDir: resolvedRoot,
    strict,
    scannedFiles: files.length,
    violationCount: violations.length,
    legacyAllowlistedCount,
    violations,
  };
}

function parseCliArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('Usage: node scripts/check-ui-layers.mjs [--root <dir>] [--json] [--strict]');
    process.exit(0);
  }

  let rootDir = DEFAULT_REPO_ROOT;
  let json = false;
  let strict = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '--root') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error('--root requires a directory path');
      }
      rootDir = path.resolve(next);
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) {
        throw new Error('--root requires a directory path');
      }
      rootDir = path.resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { rootDir, json, strict };
}

const isDirectRun =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(SCRIPT_FILE);

if (isDirectRun) {
  const rawArgv = process.argv.slice(2);
  const wantsJson = rawArgv.includes('--json');

  try {
    const { rootDir, json, strict } = parseCliArgs(rawArgv);
    const report = scanUiLayers(rootDir, { strict });

    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report.ok) {
      const legacyNote =
        report.legacyAllowlistedCount > 0
          ? `, ${report.legacyAllowlistedCount} legacy allowlisted`
          : '';
      console.log(
        `[lint:ui-layers] PASS (${report.scannedFiles} files scanned, 0 violations${legacyNote}).`,
      );
    } else {
      console.error(
        `[lint:ui-layers] FAIL (${report.violationCount} violations across ${report.scannedFiles} files):`,
      );
      for (const v of report.violations) {
        console.error(`  - ${v.file}:${v.line}:${v.column} [${v.code}] ${v.message}`);
      }
    }

    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      console.error(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(`[lint:ui-layers] ERROR: ${message}`);
    }
    process.exit(1);
  }
}
