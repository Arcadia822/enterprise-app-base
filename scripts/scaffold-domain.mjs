#!/usr/bin/env bun
/**
 * One-Command Domain Scaffold & Isolated Domain-Switch / Golden Path OLTP Drill CLI (CBI-14 / CBI-121).
 *
 * Default mode is `oltp-starter` (`--minimal` alias): <1,000 LOC, zero ETL/Parquet, powered by
 * `defineDomainEntity`, `router.typedRoute` (OpenAPI 3.1), `usePlatformInbox`, and `InteractiveDataEngine`.
 * Pass `--with-analytics` to scaffold the full lakehouse + Python ETL template from `domains/_template`.
 *
 * Usage:
 *   bun scripts/scaffold-domain.mjs --domain-id <slug> [--display-zh <text>] [--display-en <text>] [--target-dir <dir>] [--with-analytics | --minimal] [--dry-run] [--json]
 *   bun scripts/scaffold-domain.mjs --drill [--with-analytics | --minimal | --crm-demo] [--domain-id <slug>] [--verify-web-build | --skip-web-build] [--keep-temp] [--json]
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scanRepositoryCleanliness } from './audit-base-cleanliness.mjs';
import { scanUiCopyAndNav } from './check-ui-copy-and-nav.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_TEMPLATE_DIR = path.join(REPO_ROOT, 'domains', '_template');

export const DOMAIN_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
export const RESERVED_DOMAIN_IDS = new Set([
  '_template',
  'template-demo',
  'platform',
  'core',
]);

const SKIP_DIR_NAMES = new Set([
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  'dist',
]);
const SKIP_FILE_NAMES = new Set(['.DS_Store']);

function assertSafeString(value, label) {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string`);
  }
}

export function validateScaffoldDomainId(rawDomainId) {
  assertSafeString(rawDomainId, 'domainId');
  if (rawDomainId.length === 0 || rawDomainId.trim() !== rawDomainId) {
    throw new Error('domainId must be a non-empty slug without surrounding whitespace');
  }
  if (
    rawDomainId.includes('/') ||
    rawDomainId.includes('\\') ||
    rawDomainId.includes('..') ||
    rawDomainId.includes('\0')
  ) {
    throw new Error(`Invalid domainId "${rawDomainId}": path traversal or separator characters are forbidden`);
  }
  if (RESERVED_DOMAIN_IDS.has(rawDomainId)) {
    throw new Error(`Invalid domainId "${rawDomainId}": reserved domain name`);
  }
  if (rawDomainId.length < 2 || rawDomainId.length > 32 || !DOMAIN_ID_PATTERN.test(rawDomainId)) {
    throw new Error(
      `Invalid domainId "${rawDomainId}": must be 2-32 chars matching ${DOMAIN_ID_PATTERN.source}`,
    );
  }
  return rawDomainId;
}

function normalizeDisplayLabel(rawValue, fallback, label) {
  if (rawValue === undefined || rawValue === null) {
    return fallback;
  }
  assertSafeString(rawValue, label);
  if (CONTROL_CHAR_PATTERN.test(rawValue)) {
    throw new Error(`Invalid ${label}: control characters and newlines are forbidden`);
  }
  const trimmed = rawValue.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

export function buildReplacementTokens(domainId, options = {}) {
  const validId = validateScaffoldDomainId(domainId);
  const segments = validId.split('-').filter((part) => part.length > 0);
  const snakeId = validId.replace(/-/g, '_');
  const upperSnake = snakeId.toUpperCase();
  const pascalName = segments
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');
  const camelName = pascalName[0].toLowerCase() + pascalName.slice(1);
  const shortName =
    segments.length >= 2
      ? segments
          .map((part) => part[0].toUpperCase())
          .join('')
          .slice(0, 4)
      : validId.slice(0, 3).toUpperCase();

  const displayZh = normalizeDisplayLabel(options.displayZh, `${pascalName} 业务域`, 'displayZh');
  const displayEn = normalizeDisplayLabel(options.displayEn, `${pascalName} Operations`, 'displayEn');

  return {
    domainId: validId,
    snakeId,
    upperSnake,
    pascalName,
    camelName,
    shortName,
    displayZh,
    displayEn,
    packageName: `@local-bi/domain-${validId}`,
    storagePrefix: `${snakeId}_bi`,
  };
}

function escapeSingleQuoted(text) {
  return text.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function escapeJsonStringBody(text) {
  return JSON.stringify(text).slice(1, -1);
}

function walkTemplateFiles(rootDir, currentDir = rootDir, out = []) {
  for (const entry of readdirSync(currentDir).sort()) {
    if (SKIP_DIR_NAMES.has(entry) || SKIP_FILE_NAMES.has(entry)) {
      continue;
    }
    const fullPath = path.join(currentDir, entry);
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      walkTemplateFiles(rootDir, fullPath, out);
    } else if (st.isFile() && !entry.endsWith('.pyc')) {
      const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
      out.push({ relPath: rel, fullPath });
    }
  }
  return out;
}

function mapTargetRelPath(relPath, tokens) {
  if (relPath === 'web/analytics/template-schemas.ts') {
    return `web/analytics/${tokens.domainId}-schemas.ts`;
  }
  if (relPath === 'web/TemplateWorkbenchApp.tsx') {
    return `web/${tokens.pascalName}WorkbenchApp.tsx`;
  }
  if (relPath === 'web/TemplateWorkbenchPages.tsx') {
    return `web/${tokens.pascalName}WorkbenchPages.tsx`;
  }
  if (relPath === 'web/TemplateWorkbench.module.css') {
    return `web/${tokens.pascalName}Workbench.module.css`;
  }
  if (relPath === 'tests/template-spi.test.ts') {
    return `tests/${tokens.domainId}-spi.test.ts`;
  }
  if (relPath === 'tests/cbi121-template-writable-app.test.ts') {
    return `tests/${tokens.domainId}-writable-app.test.ts`;
  }
  if (relPath === 'tests/test_template_etl.py') {
    return `tests/test_${tokens.snakeId}_etl.py`;
  }
  return relPath;
}

function rewriteTemplateTestPython(text, tokens) {
  let out = text;
  out = out.replace(
    /from pipeline\.domain_registry import \([\s\S]*?load_domain_pack_from_dir[\s\S]*?\)/,
    'import importlib.util\nfrom pipeline.domain_registry import load_domain_pack_from_dir',
  );
  out = out.replace(
    /from domains\._template\.etl\.fixtures import generate_template_synthetic_fixtures\nfrom domains\._template\.etl\.pack import SyntheticConsistencyGate, TemplateDomainPack/,
    [
      '_DOMAIN_DIR = Path(__file__).resolve().parents[1]',
      '_FIXTURES_SPEC = importlib.util.spec_from_file_location(',
      `    "${tokens.snakeId}_etl_fixtures", _DOMAIN_DIR / "etl" / "fixtures.py"`,
      ')',
      'assert _FIXTURES_SPEC is not None and _FIXTURES_SPEC.loader is not None',
      '_FIXTURES_MOD = importlib.util.module_from_spec(_FIXTURES_SPEC)',
      '_FIXTURES_SPEC.loader.exec_module(_FIXTURES_MOD)',
      `generate_${tokens.snakeId}_synthetic_fixtures = _FIXTURES_MOD.generate_${tokens.snakeId}_synthetic_fixtures`,
    ].join('\n'),
  );
  out = out.replace(
    /pack = TemplateDomainPack\(\)/,
    'pack = load_domain_pack_from_dir(_DOMAIN_DIR)',
  );
  out = out.replace(
    /gate = SyntheticConsistencyGate\(\)\n\s*pack = TemplateDomainPack\(\)/,
    'pack = load_domain_pack_from_dir(_DOMAIN_DIR)\n        gate = next(iter(pack.get_quality_gates()))',
  );
  out = out
    .replace('without_gate5_or_foreign_domain', 'without_gate5_or_legacy_domain')
    .replace('zero foreign domain imports', 'zero legacy domain imports')
    .replace(
      /\s*foreign_domain_modules = \[\s*\n\s*m for m in sys\.modules if m\.startswith\("domains\."\) and not m\.startswith\("domains\._template"\)\s*\n\s*\]\s*\n\s*self\.assertEqual\(foreign_domain_modules, \[\]\)/,
      '\n        self.assertEqual([m for m in sys.modules if m.startswith("domains.")], [])',
    );
  out = out.replace(
    /def test_domain_registry_resolves_and_loads_template_without_foreign_domain\(self\) -> None:[\s\S]*?(?=\n\nif __name__ == "__main__":)/,
    [
      `def test_domain_registry_loads_${tokens.snakeId}_without_legacy_domain(self) -> None:`,
      `        """Intent: domain_registry dynamically loads ${tokens.domainId} pack from directory without importing legacy domains."""`,
      '        loaded = load_domain_pack_from_dir(_DOMAIN_DIR)',
      `        self.assertEqual(loaded.domain_id, "${tokens.domainId}")`,
      '        self.assertFalse(hasattr(loaded, "run_gate5_reconciliation"))',
      '',
      '        cli_source = (REPO_ROOT / "services/pipeline/src/pipeline/cli.py").read_text(encoding="utf-8")',
      '        self.assertNotIn("domains.", cli_source)',
      '        self.assertEqual([m for m in sys.modules if m.startswith("domains.")], [])',
    ].join('\n'),
  );
  return out;
}

function rewriteFileContent(relSource, text, tokens) {
  let out = text;

  if (relSource === 'domain.manifest.json') {
    out = out
      .replace('"domainId": "template-demo"', `"domainId": "${tokens.domainId}"`)
      .replace('"status": "template"', '"status": "scaffolded"')
      .replace('"zh": "示例业务域模板"', `"zh": "${escapeJsonStringBody(tokens.displayZh)}"`)
      .replace('"en": "Starter Domain Template"', `"en": "${escapeJsonStringBody(tokens.displayEn)}"`);
    return out;
  }

  if (relSource === 'web/index.tsx') {
    out = out
      .replace("name: 'Starter BI Template'", `name: '${escapeSingleQuoted(tokens.displayEn)}'`)
      .replace("shortName: 'TPL'", `shortName: '${tokens.shortName}'`)
      .replace(
        "zh: '模板起步域示例（仅含合成运营指标数据）：复制 domains/_template/ 即可接入新业务数据源。'",
        `zh: '${escapeSingleQuoted(tokens.displayZh)}（仅含合成运营指标数据）。'`,
      )
      .replace(
        "en: 'Starter template domain (synthetic operational metrics only). Copy domains/_template/ to onboard a new dataset.'",
        `en: '${escapeSingleQuoted(tokens.displayEn)} (synthetic operational metrics only).'`,
      );
  }

  if (relSource === 'etl/schema.json') {
    out = out
      .replace(
        '"company_name_zh": "示例模板组织（合成数据）"',
        `"company_name_zh": "${escapeJsonStringBody(`${tokens.displayZh}（合成数据）`)}"`,
      )
      .replace(
        '"company_name_en": "Starter Template Org (Synthetic)"',
        `"company_name_en": "${escapeJsonStringBody(`${tokens.displayEn} (Synthetic)`)}"`,
      )
      .replace(
        '"base_name": "Starter Operations Work Items (Synthetic)"',
        `"base_name": "${escapeJsonStringBody(`${tokens.displayEn} Work Items (Synthetic)`)}"`,
      );
  }

  if (relSource === 'etl/field-bindings.json') {
    out = out
      .replace('"tenant": "template-synthetic-sandbox"', `"tenant": "${tokens.domainId}-synthetic-sandbox"`)
      .replace(
        '"base_name": "Starter Operations Work Items (Synthetic)"',
        `"base_name": "${escapeJsonStringBody(`${tokens.displayEn} Work Items (Synthetic)`)}"`,
      );
  }

  if (relSource === 'etl/fixtures.py') {
    out = out.replace(
      '"base_name": "Starter Operations Work Items (Synthetic)"',
      `"base_name": "${escapeJsonStringBody(`${tokens.displayEn} Work Items (Synthetic)`)}"`,
    );
  }

  if (relSource === 'etl/pack.py') {
    out = out
      .replace('合成示例日报', '合成日报')
      .replace(
        'title=f"Starter Operations Daily {report_date} ({dept})"',
        `title=${JSON.stringify(`${tokens.displayEn} Daily `)} + f"{report_date} ({dept})"`,
      );
  }

  if (relSource === 'tests/template-spi.test.ts') {
    out = out
      .replace("assert.equal(manifest.status, 'template');", "assert.equal(manifest.status, 'scaffolded');")
      .replace("describe('domains/_template SPI", `describe('domains/${tokens.domainId} SPI`);
  }

  if (relSource === 'tests/test_template_etl.py') {
    out = rewriteTemplateTestPython(out, tokens);
  }

  const orderedPairs = [
    ['@local-bi/domain-template', tokens.packageName],
    ['app_template_demo_work_items', `app_${tokens.snakeId}_work_items`],
    ['template_demo_work_items', `${tokens.snakeId}_work_items`],
    ['template_demo_bi', tokens.storagePrefix],
    ['template-demo', tokens.domainId],
    ['template_synthetic_consistency', `${tokens.snakeId}_synthetic_consistency`],
    ['query_template_summary', `query_${tokens.snakeId}_summary`],
    ['list_template_records', `list_${tokens.snakeId}_records`],
    ['create_template_record', `create_${tokens.snakeId}_record`],
    ['update_template_record', `update_${tokens.snakeId}_record`],
    ['delete_template_record', `delete_${tokens.snakeId}_record`],
    ['template.ledger_row', `${tokens.snakeId}.ledger_row`],
    ['template.bi_dashboard', `${tokens.snakeId}.bi_dashboard`],
    ['createTemplateApiExtension', `create${tokens.pascalName}ApiExtension`],
    ['resetTemplateRecordStore', `reset${tokens.pascalName}RecordStore`],
    ['createTemplateRecordStore', `create${tokens.pascalName}RecordStore`],
    ['createTemplateRouteRegistrar', `create${tokens.pascalName}RouteRegistrar`],
    ['createTemplateMcpTools', `create${tokens.pascalName}McpTools`],
    ['filterTemplateRecordsByV3Rls', `filter${tokens.pascalName}RecordsByV3Rls`],
    ['filterTemplateRowsByV3Rls', `filter${tokens.pascalName}RowsByV3Rls`],
    ['canAccessTemplateRecordByV3Rls', `canAccess${tokens.pascalName}RecordByV3Rls`],
    ['TemplateV3RlsAuthzContext', `${tokens.pascalName}V3RlsAuthzContext`],
    ['seedTemplateV3Permissions', `seed${tokens.pascalName}V3Permissions`],
    ['validateCreateTemplateRecordInput', `validateCreate${tokens.pascalName}RecordInput`],
    ['validateUpdateTemplateRecordInput', `validateUpdate${tokens.pascalName}RecordInput`],
    ['buildCandidateTemplateRecord', `buildCandidate${tokens.pascalName}Record`],
    ['applyTemplateRecordPatch', `apply${tokens.pascalName}RecordPatch`],
    ['templateApiExtension', `${tokens.camelName}ApiExtension`],
    ['templateWebPlugin', `${tokens.camelName}WebPlugin`],
    ['TemplateWorkbenchAppProps', `${tokens.pascalName}WorkbenchAppProps`],
    ['TemplateWorkbenchApp', `${tokens.pascalName}WorkbenchApp`],
    ['TemplateWorkbenchPages', `${tokens.pascalName}WorkbenchPages`],
    ['TemplateWorkbench.module.css', `${tokens.pascalName}Workbench.module.css`],
    ['TemplateOverviewPageProps', `${tokens.pascalName}OverviewPageProps`],
    ['TemplateOverviewPage', `${tokens.pascalName}OverviewPage`],
    ['TemplateRecordsPageProps', `${tokens.pascalName}RecordsPageProps`],
    ['TemplateRecordsPage', `${tokens.pascalName}RecordsPage`],
    ['TemplatePermissionsPageProps', `${tokens.pascalName}PermissionsPageProps`],
    ['TemplatePermissionsPage', `${tokens.pascalName}PermissionsPage`],
    ['TemplateAnalyticsPageProps', `${tokens.pascalName}AnalyticsPageProps`],
    ['TemplateAnalyticsPage', `${tokens.pascalName}AnalyticsPage`],
    ['TemplateWorkItemCategory', `${tokens.pascalName}WorkItemCategory`],
    ['TemplateWorkItemStatus', `${tokens.pascalName}WorkItemStatus`],
    ['TemplateWorkItemRecord', `${tokens.pascalName}WorkItemRecord`],
    ['TemplateRecordStore', `${tokens.pascalName}RecordStore`],
    ['TemplateRecordTriplesResult', `${tokens.pascalName}RecordTriplesResult`],
    ['TemplateClientRecord', `${tokens.pascalName}ClientRecord`],
    ['CreateTemplateRecordInput', `Create${tokens.pascalName}RecordInput`],
    ['UpdateTemplateRecordInput', `Update${tokens.pascalName}RecordInput`],
    ['TemplateDomainPack', `${tokens.pascalName}DomainPack`],
    ['TemplateAnalyticsViewName', `${tokens.pascalName}AnalyticsViewName`],
    ['BuildTemplateSummaryQueryOptions', `Build${tokens.pascalName}SummaryQueryOptions`],
    ['BuildTemplateDetailQueryOptions', `Build${tokens.pascalName}DetailQueryOptions`],
    ['buildTemplateSummaryQuery', `build${tokens.pascalName}SummaryQuery`],
    ['buildTemplateDetailQuery', `build${tokens.pascalName}DetailQuery`],
    ['enrichTemplatePrincipal', `enrich${tokens.pascalName}Principal`],
    ['matchesTemplateSyntheticScope', `matches${tokens.pascalName}SyntheticScope`],
    ['readAllTemplateSliceRows', `readAll${tokens.pascalName}SliceRows`],
    ['template-schemas.ts', `${tokens.domainId}-schemas.ts`],
    ['template-spi.test.ts', `${tokens.domainId}-spi.test.ts`],
    ['cbi121-template-writable-app.test.ts', `${tokens.domainId}-writable-app.test.ts`],
    ['test_template_etl.py', `test_${tokens.snakeId}_etl.py`],
    ['load_template_bindings', `load_${tokens.snakeId}_bindings`],
    ['build_template_work_items_payload', `build_${tokens.snakeId}_work_items_payload`],
    ['generate_template_synthetic_fixtures', `generate_${tokens.snakeId}_synthetic_fixtures`],
    ['DEFAULT_TEMPLATE_RECORD_STORE', `DEFAULT_${tokens.upperSnake}_RECORD_STORE`],
    ['TEMPLATE_', `${tokens.upperSnake}_`],
    ['template-overview-page', `${tokens.domainId}-overview-page`],
    ['template-records-page', `${tokens.domainId}-records-page`],
    ['template-permissions-page', `${tokens.domainId}-permissions-page`],
    ['template-analytics-page', `${tokens.domainId}-analytics-page`],
    ['template-create-form', `${tokens.domainId}-create-form`],
    ['Template navigation', `${tokens.pascalName} navigation`],
    ["'Template Layer ", `'${tokens.pascalName} Layer `],
    ['for the starter template domain', `for ${escapeSingleQuoted(tokens.displayEn)}`],
  ];

  for (const [search, replacement] of orderedPairs) {
    out = out.split(search).join(replacement);
  }

  if (relSource === 'README.md') {
    out = out
      .replace('# Starter domain template (`domains/_template`)', `# ${tokens.displayEn} (\`domains/${tokens.domainId}\`)`)
      .replace(/domains\/_template\/?/g, `domains/${tokens.domainId}/`);
  }

  return out;
}

function resolveCanonicalPath(targetPath) {
  let current = path.resolve(targetPath);
  const trailing = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return path.resolve(targetPath);
    }
    trailing.unshift(path.basename(current));
    current = parent;
  }
  const canonicalBase = realpathSync(current);
  return trailing.length > 0 ? path.join(canonicalBase, ...trailing) : canonicalBase;
}

const AUTO_DISCOVERED_REGISTRATION_POINTS = [
  'apps/web/vite.config.ts (virtual:active-domain-plugin via domain.manifest.json)',
  'apps/web/src/domain-registry.ts (compile-time single-domain virtual module)',
  'apps/api/src/domain-registry.ts (manifest auto-discovery)',
  'services/pipeline/src/pipeline/domain_registry.py (discover_domain_dirs + load_domain_pack_from_dir)',
  'scripts/verify-domain-spi.mjs (manifest auto-discovery)',
];

/**
 * Generates a Golden Path `oltp-starter` operational domain (<1,000 LOC, zero ETL/Parquet):
 * - `defineDomainEntity` from `@local-bi/platform-core` (Drizzle/PG + memory fallback, SQL V3 RLS,
 *   optimistic locking 409 VERSION_CONFLICT, soft delete + restore, PG outbox, auto MCP tools)
 * - `router.typedRoute` auto OpenAPI 3.1 + neutral error codes (`RECORD_NOT_FOUND` / `INVALID_REQUEST`)
 * - `@local-bi/app-shell` declarative shell + `DataTablePageLayout` + `InteractiveDataEngine`
 * - `usePlatformInbox` header notifications bell + zero duplicate `permissions` sidebar nav
 */
function buildMinimalDomainFiles(tokens) {
  const manifest = {
    domainId: tokens.domainId,
    status: 'scaffolded',
    spiVersion: '2.0',
    displayName: {
      zh: tokens.displayZh,
      en: tokens.displayEn,
    },
    defaultRoute: 'overview',
    slices: [],
  };

  const pkgJson = {
    name: tokens.packageName,
    version: '0.1.0',
    private: true,
    type: 'module',
    exports: {
      '.': './src/index.ts',
      './api': './api/index.ts',
      './web': './web/index.tsx',
    },
    scripts: {
      test: 'bun test tests',
      typecheck: 'tsc --noEmit',
    },
    dependencies: {
      '@local-bi/app-shell': 'workspace:*',
      '@local-bi/contracts': 'workspace:*',
      '@local-bi/data-core': 'workspace:*',
      '@local-bi/platform-core': 'workspace:*',
      '@local-bi/ui-kit': 'workspace:*',
      zod: 'catalog:',
    },
    devDependencies: {
      '@types/node': 'catalog:',
      '@types/react': 'catalog:',
      '@types/react-dom': 'catalog:',
      react: 'catalog:',
      'react-dom': 'catalog:',
      typescript: 'catalog:',
    },
  };

  const apiPermissions = `import type {
  DomainPermissionDataSourceMeta,
  DomainPermissionDeptMeta,
  DomainPermissionOrgHierarchyNode,
  DomainPermissionPageMeta,
  DomainPermissionUserAttributeMeta,
  DomainPermissionVariableMeta,
  DomainPermissionsCatalog,
} from '@local-bi/contracts';

export const ${tokens.upperSnake}_ORG_NODES: readonly DomainPermissionOrgHierarchyNode[] = [
  { key: 'org_north', canonicalId: 'org_north', label: { zh: '北区大区', en: 'North Region' }, fullLabel: { zh: '北区大区', en: 'North Region' }, level: 1, aliases: ['DEPT_NORTH'] },
  { key: 'org_north_enterprise', canonicalId: 'org_north_enterprise', label: { zh: '北区大客户组', en: 'North Enterprise' }, fullLabel: { zh: '北区大区 / 北区大客户组', en: 'North Region / Enterprise' }, level: 2, parentKey: 'org_north' },
  { key: 'org_north_midmarket', canonicalId: 'org_north_midmarket', label: { zh: '北区成长客户组', en: 'North Mid-Market' }, fullLabel: { zh: '北区大区 / 北区成长客户组', en: 'North Region / Mid-Market' }, level: 2, parentKey: 'org_north' },
  { key: 'org_south', canonicalId: 'org_south', label: { zh: '南区大区', en: 'South Region' }, fullLabel: { zh: '南区大区', en: 'South Region' }, level: 1, aliases: ['DEPT_SOUTH'] },
  { key: 'org_south_smb', canonicalId: 'org_south_smb', label: { zh: '南区商业客户组', en: 'South SMB' }, fullLabel: { zh: '南区大区 / 南区商业客户组', en: 'South Region / SMB' }, level: 2, parentKey: 'org_south' },
];

export const ${tokens.upperSnake}_DEPARTMENTS: readonly DomainPermissionDeptMeta[] =
  ${tokens.upperSnake}_ORG_NODES.map(({ fullLabel: _fullLabel, ...dept }) => dept);

export const ${tokens.upperSnake}_VARIABLES: readonly DomainPermissionVariableMeta[] = [
  {
    key: 'org_unit',
    kind: 'org_hierarchy',
    label: { zh: '归属组织', en: 'Organization Unit' },
    supportedOrgModes: ['self_and_descendants', 'ancestors_self_and_descendants'],
    supportedDynamicBindings: ['user.orgSubtree', 'user.orgAncestorsAndSubtree'],
    defaultHeaderBinding: { slot: 'primary', controlType: 'tree_select', paramKey: 'orgUnitId', requiredForVisibility: true },
    nodes: ${tokens.upperSnake}_ORG_NODES,
  },
];

export const ${tokens.upperSnake}_PAGES: readonly DomainPermissionPageMeta[] = [
  {
    id: 'overview',
    group: 'overview',
    label: { zh: '工作台', en: 'Overview' },
    supportsVariableFilter: true,
    variableKeys: ['org_unit'],
    headerBindings: [{ variableKey: 'org_unit', slot: 'primary', controlType: 'tree_select', paramKey: 'orgUnitId', requiredForVisibility: true }],
  },
  { id: 'accounts', group: 'core', label: { zh: '客户台账', en: 'Accounts' }, supportsVariableFilter: false, variableKeys: [], headerBindings: [] },
];

export const ${tokens.upperSnake}_DATA_SOURCES: readonly DomainPermissionDataSourceMeta[] = [
  {
    key: 'crm_accounts',
    label: { zh: '客户主数据', en: 'Accounts' },
    description: { zh: '关系型可写客户主数据', en: 'Relational writable accounts dataset' },
    supportedActions: ['read', 'create', 'update', 'delete'],
    fields: [
      {
        key: 'org_unit',
        legacyKeys: ['attribution_dept', 'owner_dept_id', 'dept'],
        label: { zh: '归属组织', en: 'Organization Unit' },
        type: 'org_hierarchy',
        supportedOrgTreeModes: ['exact', 'self_and_descendants', 'self_and_ancestors', 'ancestors_self_and_descendants'],
        operators: ['org_matches_user', 'org_exact', 'org_self_and_descendants', 'org_self_and_ancestors', 'org_ancestors_self_and_descendants', 'in', 'not_in'],
      },
      { key: 'owner_id', legacyKeys: ['assignee_id'], label: { zh: '负责人', en: 'Owner' }, type: 'user_id', operators: ['is_current_user', 'eq', 'neq', 'in', 'not_in'] },
      {
        key: 'stage',
        label: { zh: '阶段', en: 'Stage' },
        type: 'enum',
        operators: ['eq', 'neq', 'in', 'not_in'],
        enumOptions: [
          { value: 'PROSPECT', label: { zh: '潜在', en: 'Prospect' } },
          { value: 'ACTIVE', label: { zh: '签约', en: 'Active' } },
          { value: 'RENEWAL', label: { zh: '续约', en: 'Renewal' } },
        ],
      },
      {
        key: 'status',
        label: { zh: '状态', en: 'Status' },
        type: 'enum',
        operators: ['eq', 'neq', 'in', 'not_in'],
        enumOptions: [
          { value: 'OPEN', label: { zh: '跟进中', en: 'Open' } },
          { value: 'WON', label: { zh: '已成交', en: 'Won' } },
          { value: 'PAUSED', label: { zh: '已暂停', en: 'Paused' } },
        ],
      },
    ],
  },
];

export const ${tokens.upperSnake}_USER_ATTRIBUTES: readonly DomainPermissionUserAttributeMeta[] = [
  { key: 'user.userId', label: { zh: '用户 ID', en: 'User ID' }, valueType: 'scalar' },
  { key: 'user.email', label: { zh: '邮箱', en: 'Email' }, valueType: 'scalar' },
  { key: 'user.name', label: { zh: '姓名', en: 'Name' }, valueType: 'scalar' },
  { key: 'user.orgSubtree', label: { zh: '组织树', en: 'Org Tree' }, valueType: 'org_hierarchy' },
];

export const ${tokens.upperSnake}_PERMISSIONS_CATALOG: DomainPermissionsCatalog = {
  defaultLandingRoute: 'overview',
  capabilities: { readOnly: false, supportedActions: ['read', 'create', 'update', 'delete'] },
  defaultDataSourceActions: ['read'],
  pages: ${tokens.upperSnake}_PAGES,
  departmentOptions: ${tokens.upperSnake}_DEPARTMENTS,
  variables: ${tokens.upperSnake}_VARIABLES,
  dataSources: ${tokens.upperSnake}_DATA_SOURCES,
  dataSourceUserAttributes: ${tokens.upperSnake}_USER_ATTRIBUTES,
};
`;

  const apiAccountsEntity = `import { defineDomainEntity, z, type DomainEntityDefinition } from '@local-bi/platform-core';
import { ${tokens.upperSnake}_PERMISSIONS_CATALOG } from './permissions.ts';

export const ${tokens.upperSnake}_ACCOUNT_STAGES = ['PROSPECT', 'ACTIVE', 'RENEWAL'] as const;
export const ${tokens.upperSnake}_ACCOUNT_STATUSES = ['OPEN', 'WON', 'PAUSED'] as const;

export const Create${tokens.pascalName}AccountSchema = z.object({
  account_name: z.string().trim().min(1).max(160),
  org_unit: z.string().trim().min(1).max(80),
  stage: z.enum(${tokens.upperSnake}_ACCOUNT_STAGES).optional().default('PROSPECT'),
  status: z.enum(${tokens.upperSnake}_ACCOUNT_STATUSES).optional().default('OPEN'),
  owner_id: z.string().trim().min(1).max(120).optional().default('usr_synth_analyst'),
  owner_name: z.string().trim().min(1).max(120).optional().default('Account Owner'),
  annual_value: z.number().finite().min(0).optional().default(0),
});

export const Update${tokens.pascalName}AccountSchema = z
  .object({
    account_name: z.string().trim().min(1).max(160).optional(),
    org_unit: z.string().trim().min(1).max(80).optional(),
    stage: z.enum(${tokens.upperSnake}_ACCOUNT_STAGES).optional(),
    status: z.enum(${tokens.upperSnake}_ACCOUNT_STATUSES).optional(),
    owner_id: z.string().trim().min(1).max(120).optional(),
    owner_name: z.string().trim().min(1).max(120).optional(),
    annual_value: z.number().finite().min(0).optional(),
  })
  .strict();

export const ${tokens.pascalName}AccountRowSchema = z.object({
  id: z.string(),
  account_name: z.string(),
  org_unit: z.string(),
  stage: z.enum(${tokens.upperSnake}_ACCOUNT_STAGES),
  status: z.enum(${tokens.upperSnake}_ACCOUNT_STATUSES),
  owner_id: z.string(),
  owner_name: z.string(),
  annual_value: z.number(),
  version: z.number().int().positive(),
  deleted_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  created_by: z.string(),
  updated_by: z.string(),
});

export type Create${tokens.pascalName}AccountInput = z.infer<typeof Create${tokens.pascalName}AccountSchema>;
export type Update${tokens.pascalName}AccountInput = z.infer<typeof Update${tokens.pascalName}AccountSchema>;
export type ${tokens.pascalName}AccountRow = z.infer<typeof ${tokens.pascalName}AccountRowSchema>;

const SEED_TS = '2026-12-01T08:00:00.000Z';
export const ${tokens.upperSnake}_SEED_ACCOUNTS: readonly ${tokens.pascalName}AccountRow[] = [
  { id: 'ACC-001', account_name: 'Northstar Logistics', org_unit: 'org_north_enterprise', stage: 'ACTIVE', status: 'WON', owner_id: 'usr_synth_analyst', owner_name: 'Alex Chen', annual_value: 48000, version: 1, deleted_at: null, created_at: SEED_TS, updated_at: SEED_TS, created_by: 'usr_synth_admin', updated_by: 'usr_synth_admin' },
  { id: 'ACC-002', account_name: 'Aurora Retail Group', org_unit: 'org_north_midmarket', stage: 'PROSPECT', status: 'OPEN', owner_id: 'usr_synth_analyst', owner_name: 'Alex Chen', annual_value: 22000, version: 1, deleted_at: null, created_at: SEED_TS, updated_at: SEED_TS, created_by: 'usr_synth_admin', updated_by: 'usr_synth_admin' },
  { id: 'ACC-003', account_name: 'Harbor BioLabs', org_unit: 'org_south_smb', stage: 'RENEWAL', status: 'OPEN', owner_id: 'usr_synth_viewer', owner_name: 'Morgan Lin', annual_value: 31500, version: 1, deleted_at: null, created_at: SEED_TS, updated_at: SEED_TS, created_by: 'usr_synth_admin', updated_by: 'usr_synth_admin' },
  { id: 'ACC-004', account_name: 'Southern Precision Co', org_unit: 'org_south', stage: 'ACTIVE', status: 'WON', owner_id: 'usr_synth_admin', owner_name: 'Taylor Wu', annual_value: 64000, version: 1, deleted_at: null, created_at: SEED_TS, updated_at: SEED_TS, created_by: 'usr_synth_admin', updated_by: 'usr_synth_admin' },
];

export type ${tokens.pascalName}AccountsEntity = DomainEntityDefinition<
  Create${tokens.pascalName}AccountInput,
  Update${tokens.pascalName}AccountInput,
  ${tokens.pascalName}AccountRow
>;

export function create${tokens.pascalName}AccountsEntity(): ${tokens.pascalName}AccountsEntity {
  return defineDomainEntity({
    domainId: '${tokens.domainId}',
    entityKey: 'accounts',
    tableName: 'domain_${tokens.snakeId}.accounts',
    dataSourceKey: 'crm_accounts',
    columns: [
      { name: 'account_name', type: 'text', searchable: true, sortable: true, updatable: true },
      { name: 'org_unit', type: 'text', filterable: true, sortable: true, updatable: true, rlsField: 'org_unit', rlsFieldType: 'org_hierarchy' },
      { name: 'stage', type: 'text', filterable: true, sortable: true, updatable: true, rlsField: 'stage', rlsFieldType: 'enum' },
      { name: 'status', type: 'text', filterable: true, sortable: true, updatable: true, rlsField: 'status', rlsFieldType: 'enum' },
      { name: 'owner_id', type: 'text', filterable: true, sortable: true, updatable: true, rlsField: 'owner_id', rlsFieldType: 'user_id' },
      { name: 'owner_name', type: 'text', searchable: true, sortable: true, updatable: true },
      { name: 'annual_value', type: 'number', filterable: true, sortable: true, updatable: true },
    ],
    createSchema: Create${tokens.pascalName}AccountSchema,
    updateSchema: Update${tokens.pascalName}AccountSchema,
    rowSchema: ${tokens.pascalName}AccountRowSchema,
    softDelete: true,
    optimisticLocking: true,
    outboxEventPrefix: '${tokens.domainId}.account',
    permissionsCatalog: ${tokens.upperSnake}_PERMISSIONS_CATALOG,
    initialMemoryRows: ${tokens.upperSnake}_SEED_ACCOUNTS,
    mcp: { enabled: true, toolPrefix: '${tokens.snakeId}_account' },
  });
}
`;

  const apiRoutes = `import type { DomainRouteRegistrationContext, DomainRouter } from '@local-bi/contracts';
import { z } from '@local-bi/platform-core';
import {
  ${tokens.upperSnake}_ACCOUNT_STAGES,
  type ${tokens.pascalName}AccountsEntity,
} from './accounts-entity.ts';
import { ${tokens.upperSnake}_PERMISSIONS_CATALOG } from './permissions.ts';

const SummaryQuerySchema = z.object({
  stage: z.enum(${tokens.upperSnake}_ACCOUNT_STAGES).optional(),
});

const SummaryOutputSchema = z.object({
  ok: z.literal(true),
  totalAccounts: z.number().int().nonnegative(),
  totalAnnualValue: z.number().nonnegative(),
  storageMode: z.enum(['postgres', 'memory']),
});

export function create${tokens.pascalName}RouteRegistrar(
  entity: ${tokens.pascalName}AccountsEntity,
): (router: DomainRouter, ctx: DomainRouteRegistrationContext) => void {
  return (router) => {
    router.typedRoute({
      method: 'GET',
      path: '/accounts/summary',
      authz: { kind: 'dataSource', dataSourceKey: 'crm_accounts', action: 'read' },
      auditAction: '${tokens.upperSnake}_ACCOUNT_SUMMARY',
      resourceKind: 'crm_account',
      input: { query: SummaryQuerySchema },
      output: SummaryOutputSchema,
      handler: async ({ query }, ctx) => {
        const result = await entity.repository.list(
          {
            domainId: ctx.domainId,
            user: ctx.user,
            isAdmin: ctx.isAdmin,
            effectivePermissions: ctx.effectivePermissions,
            domainDb: ctx.domainDb,
            permissionsCatalog: ${tokens.upperSnake}_PERMISSIONS_CATALOG,
          },
          {
            ...(query.stage ? { filters: { stage: query.stage } } : {}),
            limit: 200,
          },
        );
        const totalAnnualValue = result.items.reduce((sum, item) => sum + item.annual_value, 0);
        return {
          ok: true as const,
          totalAccounts: result.total,
          totalAnnualValue,
          storageMode: result.storageMode,
        };
      },
    });

    entity.registerRoutes(router, '/accounts');
  };
}
`;

  const apiIndex = `import type { CoreApiDomainExtension } from '@local-bi/contracts';
import {
  create${tokens.pascalName}AccountsEntity,
  type ${tokens.pascalName}AccountsEntity,
} from './accounts-entity.ts';
import { ${tokens.upperSnake}_PERMISSIONS_CATALOG } from './permissions.ts';
import { create${tokens.pascalName}RouteRegistrar } from './routes.ts';

export function create${tokens.pascalName}ApiExtension(
  entity: ${tokens.pascalName}AccountsEntity = create${tokens.pascalName}AccountsEntity(),
): CoreApiDomainExtension {
  return {
    domainId: '${tokens.domainId}',
    permissionsCatalog: ${tokens.upperSnake}_PERMISSIONS_CATALOG,
    registerRoutes: create${tokens.pascalName}RouteRegistrar(entity),
    mcpTools: entity.createMcpTools(),
  };
}

export const ${tokens.camelName}ApiExtension: CoreApiDomainExtension =
  create${tokens.pascalName}ApiExtension();
`;

  const webCss = `.pageStack {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.card {
  background: var(--surface);
  color: var(--foreground);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  padding: 16px;
}

.inlineCreateBar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--surface);
}

.input,
.select {
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-control);
  border: 1px solid var(--border);
  background: var(--background);
  color: var(--foreground);
  font-size: var(--text-sm);
}

.actionRow {
  display: flex;
  align-items: center;
  gap: 8px;
}

.mutedText {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.errorBanner {
  padding: 8px 16px;
  font-size: var(--text-sm);
  color: var(--danger);
  border-bottom: 1px solid var(--border-subtle);
}

.monoCell {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

.fullBleedHost {
  width: 100%;
  min-height: 100%;
}
`;

  const webPages = `import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type { BiShellRuntimeContext } from '@local-bi/contracts';
import { createInteractiveDataEngine } from '@local-bi/app-shell/data';
import { DataTablePageLayout, type DataTableColumn } from '@local-bi/app-shell/layouts';
import { AppPermissionsPage } from '@local-bi/app-shell/permissions';
import { formatDisplayAmount, maskDisplayValue } from '@local-bi/app-shell/shell';
import type { ActiveFilterCondition, FilterFieldDef } from '@local-bi/app-shell/workbench';
import { Badge } from '@local-bi/ui-kit/arc/badge';
import { Button } from '@local-bi/ui-kit/arc/button';
import type { ${tokens.pascalName}AccountRow } from '../api/accounts-entity.ts';
import { ${tokens.upperSnake}_ORG_NODES } from '../api/permissions.ts';
import styles from './${tokens.pascalName}Workbench.module.css';

type AccountTableRow = { readonly [K in keyof ${tokens.pascalName}AccountRow]: ${tokens.pascalName}AccountRow[K] };

const FALLBACK_TS = '2026-12-01T08:00:00.000Z';
const INITIAL_FALLBACK_ACCOUNTS: readonly ${tokens.pascalName}AccountRow[] = [
  { id: 'ACC-001', account_name: 'Northstar Logistics', org_unit: 'org_north_enterprise', stage: 'ACTIVE', status: 'WON', owner_id: 'usr_synth_analyst', owner_name: 'Alex Chen', annual_value: 48000, version: 1, deleted_at: null, created_at: FALLBACK_TS, updated_at: FALLBACK_TS, created_by: 'usr_synth_admin', updated_by: 'usr_synth_admin' },
  { id: 'ACC-002', account_name: 'Aurora Retail Group', org_unit: 'org_north_midmarket', stage: 'PROSPECT', status: 'OPEN', owner_id: 'usr_synth_analyst', owner_name: 'Alex Chen', annual_value: 22000, version: 1, deleted_at: null, created_at: FALLBACK_TS, updated_at: FALLBACK_TS, created_by: 'usr_synth_admin', updated_by: 'usr_synth_admin' },
];

function resolveApiUrl(pathname: string, apiBaseUrl?: string): string {
  if (!apiBaseUrl) return pathname;
  return \`\${apiBaseUrl.replace(/\\/+$/, '')}\${pathname}\`;
}

export function ${tokens.pascalName}OverviewPage({
  runtime,
  navigate,
}: {
  readonly runtime: BiShellRuntimeContext;
  readonly navigate: (target: string) => void;
}) {
  const isZh = runtime.locale === 'zh';
  return (
    <div className={styles.pageStack} data-testid="${tokens.domainId}-overview-page">
      <section className={styles.card}>
        <p className={styles.mutedText}>
          {isZh
            ? '${escapeSingleQuoted(tokens.displayZh)}工作台：管理客户记录、查看汇总并配置成员访问范围。'
            : '${escapeSingleQuoted(tokens.displayEn)} workspace: manage accounts, review totals, and configure access rules.'}
        </p>
        <div className={styles.actionRow} style={{ marginTop: '12px' }}>
          <Button type="button" variant="primary" size="sm" onClick={() => navigate('/accounts')}>
            {isZh ? '进入客户台账' : 'Open Accounts'}
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => navigate('/permissions')}>
            {isZh ? '权限管理' : 'Permissions'}
          </Button>
        </div>
      </section>
    </div>
  );
}

export function ${tokens.pascalName}AccountsPage({
  runtime,
}: {
  readonly runtime: BiShellRuntimeContext;
}) {
  const isZh = runtime.locale === 'zh';
  const privacyMasked = Boolean(runtime.privacyMask);
  const fetchClient =
    runtime.fetchProtected ?? runtime.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  const requestBaseUrl = runtime.fetchProtected ? undefined : runtime.apiBaseUrl;

  const engine = useMemo(
    () =>
      createInteractiveDataEngine({
        initialDatasets: { accounts: INITIAL_FALLBACK_ACCOUNTS },
        searchFieldsByDataset: { accounts: ['id', 'account_name', 'org_unit', 'owner_name'] },
      }),
    [],
  );

  const [accounts, setAccounts] = useState<readonly ${tokens.pascalName}AccountRow[]>(() =>
    engine.getDatasetRows<${tokens.pascalName}AccountRow>('accounts'),
  );
  const [activeViewId, setActiveViewId] = useState('all');
  const [searchValue, setSearchValue] = useState('');
  const [conditions, setConditions] = useState<ActiveFilterCondition[]>([]);
  const [draftName, setDraftName] = useState('');
  const [draftOrg, setDraftOrg] = useState('org_north_enterprise');
  const [draftValue, setDraftValue] = useState('15000');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    return engine.subscribe('accounts', () => {
      setAccounts(engine.getDatasetRows<${tokens.pascalName}AccountRow>('accounts'));
    });
  }, [engine]);

  const loadAccounts = useCallback(async () => {
    if (!fetchClient || typeof window === 'undefined') return;
    try {
      const res = await fetchClient(resolveApiUrl('/api/domain/accounts', requestBaseUrl), {
        credentials: 'include',
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          engine.seedDataset('accounts', []);
        }
        const errBody = (await res.json().catch(() => ({}))) as { readonly message?: string };
        setErrorMessage(errBody.message ?? \`HTTP \${res.status}\`);
        return;
      }
      const body = (await res.json()) as { readonly items?: readonly ${tokens.pascalName}AccountRow[] };
      if (Array.isArray(body.items)) {
        engine.seedDataset('accounts', body.items);
        setErrorMessage(null);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  }, [engine, fetchClient, requestBaseUrl]);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!fetchClient || !draftName.trim()) return;
    setErrorMessage(null);
    try {
      const res = await fetchClient(resolveApiUrl('/api/domain/accounts', requestBaseUrl), {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          account_name: draftName.trim(),
          org_unit: draftOrg,
          annual_value: Number(draftValue) || 0,
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { readonly message?: string };
        setErrorMessage(errBody.message ?? \`HTTP \${res.status}\`);
        return;
      }
      setDraftName('');
      await loadAccounts();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = useCallback(
    async (row: ${tokens.pascalName}AccountRow) => {
      if (!fetchClient) return;
      setErrorMessage(null);
      try {
        const res = await fetchClient(
          resolveApiUrl(
            \`/api/domain/accounts/\${encodeURIComponent(row.id)}?expectedVersion=\${row.version}\`,
            requestBaseUrl,
          ),
          { method: 'DELETE', credentials: 'include' },
        );
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { readonly message?: string };
          setErrorMessage(errBody.message ?? \`HTTP \${res.status}\`);
          return;
        }
        await loadAccounts();
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : String(err));
      }
    },
    [fetchClient, loadAccounts, requestBaseUrl],
  );

  const filterFields = useMemo<FilterFieldDef[]>(
    () => [
      {
        id: 'stage',
        label: isZh ? '阶段' : 'Stage',
        options: [
          { value: 'PROSPECT', label: isZh ? '潜在' : 'Prospect' },
          { value: 'ACTIVE', label: isZh ? '签约' : 'Active' },
          { value: 'RENEWAL', label: isZh ? '续约' : 'Renewal' },
        ],
      },
      {
        id: 'status',
        label: isZh ? '状态' : 'Status',
        options: [
          { value: 'OPEN', label: isZh ? '跟进中' : 'Open' },
          { value: 'WON', label: isZh ? '已成交' : 'Won' },
          { value: 'PAUSED', label: isZh ? '已暂停' : 'Paused' },
        ],
      },
    ],
    [isZh],
  );

  const tableRows = useMemo<AccountTableRow[]>(() => {
    if (activeViewId === 'open') return accounts.filter((r) => r.status === 'OPEN');
    if (activeViewId === 'won') return accounts.filter((r) => r.status === 'WON');
    return [...accounts];
  }, [accounts, activeViewId]);

  const columns = useMemo<DataTableColumn<AccountTableRow>[]>(
    () => [
      { key: 'id', label: isZh ? '编号' : 'ID', width: 120, pinned: true, render: (val) => <span className={styles.monoCell}>{String(val ?? '')}</span> },
      { key: 'account_name', label: isZh ? '客户名称' : 'Account', width: 220 },
      { key: 'org_unit', label: isZh ? '归属组织' : 'Org Unit', width: 180 },
      { key: 'stage', label: isZh ? '阶段' : 'Stage', width: 108, render: (val) => <Badge size="sm" tone="neutral">{String(val ?? '')}</Badge> },
      {
        key: 'status',
        label: isZh ? '状态' : 'Status',
        width: 108,
        render: (val) => <Badge size="sm" tone={val === 'WON' ? 'success' : val === 'OPEN' ? 'warning' : 'neutral'}>{String(val ?? '')}</Badge>,
      },
      { key: 'owner_name', label: isZh ? '负责人' : 'Owner', width: 132, render: (_val, row) => maskDisplayValue(row.owner_name, privacyMasked, 'name') },
      { key: 'annual_value', label: isZh ? '金额' : 'Annual Value', width: 128, numeric: true, render: (_val, row) => <span className={styles.monoCell}>{formatDisplayAmount(row.annual_value, privacyMasked)}</span> },
      {
        key: 'updated_by',
        label: isZh ? '操作' : 'Actions',
        width: 104,
        sortable: false,
        render: (_val, row) => <Button type="button" variant="ghost" size="sm" onClick={() => void handleDelete(row)}>{isZh ? '删除' : 'Delete'}</Button>,
      },
    ],
    [handleDelete, isZh, privacyMasked],
  );

  return (
    <DataTablePageLayout<AccountTableRow>
      testId="${tokens.domainId}-accounts-page"
      locale={runtime.locale}
      privacyMask={privacyMasked}
      savedViews={{
        ariaLabel: isZh ? '视图' : 'Views',
        builtInViews: [
          { id: 'all', label: isZh ? '全部客户' : 'All Accounts' },
          { id: 'open', label: isZh ? '跟进中' : 'Open' },
          { id: 'won', label: isZh ? '已成交' : 'Won' },
        ],
        customViews: [],
        activeViewId,
        onSelectBuiltIn: setActiveViewId,
        onSelectCustom: () => undefined,
      }}
      search={{
        value: searchValue,
        onChange: setSearchValue,
        placeholder: isZh ? '搜索客户名称、编号或组织...' : 'Search accounts...',
      }}
      filterFields={filterFields}
      conditions={conditions}
      onConditionsChange={setConditions}
      banners={
        <>
          {errorMessage ? <div className={styles.errorBanner} role="alert">{errorMessage}</div> : null}
          <form className={styles.inlineCreateBar} onSubmit={(e) => void handleCreate(e)}>
            <input
              type="text"
              className={styles.input}
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              placeholder={isZh ? '新增客户名称...' : 'New account name...'}
              aria-label={isZh ? '客户名称' : 'Account Name'}
              required
            />
            <select
              className={styles.select}
              value={draftOrg}
              aria-label={isZh ? '归属组织' : 'Org Unit'}
              onChange={(e) => setDraftOrg(e.target.value)}
            >
              {${tokens.upperSnake}_ORG_NODES.map((node) => (
                <option key={node.key} value={node.key}>
                  {node.label[runtime.locale]}
                </option>
              ))}
            </select>
            <input
              type="number"
              min="0"
              className={styles.input}
              value={draftValue}
              aria-label={isZh ? '金额' : 'Annual Value'}
              onChange={(e) => setDraftValue(e.target.value)}
            />
            <Button type="submit" variant="primary" size="sm">
              {isZh ? '新建客户' : 'Create Account'}
            </Button>
          </form>
        </>
      }
      rows={tableRows}
      columns={columns}
      rowKey="id"
      defaultSort={{ key: 'updated_at', direction: 'desc' }}
      emptyMessage={isZh ? '暂无符合条件的客户记录。' : 'No accounts match the active filters.'}
    />
  );
}

export function ${tokens.pascalName}PermissionsPage({
  runtime,
}: {
  readonly runtime: BiShellRuntimeContext;
}) {
  const roleBasedAdmin = Boolean(runtime.user?.roles.includes('platform_admin'));
  const [effectiveAdmin, setEffectiveAdmin] = useState(roleBasedAdmin);
  const fetchClient = runtime.fetchProtected ?? runtime.fetchImpl;
  const requestBaseUrl = runtime.fetchProtected ? undefined : runtime.apiBaseUrl;

  useEffect(() => {
    setEffectiveAdmin(roleBasedAdmin);
    if (roleBasedAdmin || !fetchClient || typeof window === 'undefined') {
      return;
    }
    let cancelled = false;
    void fetchClient(resolveApiUrl('/api/permissions/effective', requestBaseUrl), {
      credentials: 'include',
    })
      .then(async (res) => {
        if (!res.ok) return;
        const body = (await res.json().catch(() => ({}))) as { readonly isAdmin?: boolean };
        if (!cancelled && body.isAdmin === true) {
          setEffectiveAdmin(true);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [fetchClient, requestBaseUrl, roleBasedAdmin, runtime.user?.userId]);

  return (
    <div data-testid="${tokens.domainId}-permissions-page" className={styles.fullBleedHost}>
      <AppPermissionsPage
        domainId={runtime.plugin.domainId}
        locale={runtime.locale}
        privacyMask={runtime.privacyMask}
        apiBaseUrl={requestBaseUrl}
        fetchProtected={fetchClient}
        authUser={runtime.user}
        authSession={runtime.session}
        isGuest={runtime.isGuest}
        isAdmin={effectiveAdmin}
        showBuiltInTabs
      />
    </div>
  );
}
`;

  const webIndex = `import type {
  BiShellRuntimeContext,
  CoreAppDomainPlugin,
  DomainNavIcon,
} from '@local-bi/contracts';
import { usePlatformInbox } from '@local-bi/app-shell/data';
import {
  ${tokens.pascalName}AccountsPage,
  ${tokens.pascalName}OverviewPage,
  ${tokens.pascalName}PermissionsPage,
} from './${tokens.pascalName}WorkbenchPages.tsx';

function OverviewNavIcon({ size = 16, strokeWidth = 1.75, className }: { size?: number | string; strokeWidth?: number | string; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect width="7" height="9" x="3" y="3" rx="1" />
      <rect width="7" height="5" x="14" y="3" rx="1" />
      <rect width="7" height="9" x="14" y="12" rx="1" />
      <rect width="7" height="5" x="3" y="16" rx="1" />
    </svg>
  );
}

function AccountsNavIcon({ size = 16, strokeWidth = 1.75, className }: { size?: number | string; strokeWidth?: number | string; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M9 3H5a2 2 0 0 0-2 2v4m6-6h10a2 2 0 0 1 2 2v4M9 3v18m0 0h10a2 2 0 0 0 2-2V9M9 21H5a2 2 0 0 1-2-2V9m0 0h18" />
    </svg>
  );
}

const NAV_IDS = ['overview', 'accounts'] as const;

const NAV_ICONS: Record<string, DomainNavIcon> = {
  overview: OverviewNavIcon,
  accounts: AccountsNavIcon,
};

const NAV_LABELS: Record<string, { readonly zh: string; readonly en: string }> = {
  overview: { zh: '工作台', en: 'Overview' },
  accounts: { zh: '客户台账', en: 'Accounts' },
  permissions: { zh: '权限管理', en: 'Permissions' },
};

function use${tokens.pascalName}Notifications(runtime: BiShellRuntimeContext) {
  return usePlatformInbox({
    enabled: runtime.authPhase === 'authenticated' && typeof window !== 'undefined',
    apiBaseUrl: runtime.fetchProtected ? undefined : runtime.apiBaseUrl,
    fetchImpl: runtime.fetchProtected ?? runtime.fetchImpl,
  });
}

export const ${tokens.camelName}WebPlugin: CoreAppDomainPlugin = {
  domainId: '${tokens.domainId}',
  storagePrefix: '${tokens.storagePrefix}',
  brand: {
    name: '${escapeSingleQuoted(tokens.displayEn)}',
    shortName: '${tokens.shortName}',
    defaultLocale: 'zh',
  },
  navigation: {
    defaultRoute: 'overview',
    items: NAV_IDS.map((id, index) => ({
      id,
      menuCode: id,
      label: NAV_LABELS[id]!,
      icon: NAV_ICONS[id],
      order: index + 1,
    })),
  },
  getPageTitle: ({ locale, routeId }) =>
    (NAV_LABELS[routeId] ?? NAV_LABELS.overview)![locale],
  shell: {
    supportsMcpWrite: true,
    useNotifications: use${tokens.pascalName}Notifications,
    routes: [
      {
        id: 'overview',
        path: '/overview',
        render: ({ runtime, navigate }) => (
          <${tokens.pascalName}OverviewPage runtime={runtime} navigate={navigate} />
        ),
      },
      {
        id: 'accounts',
        path: '/accounts',
        layout: 'table',
        fullBleed: true,
        render: ({ runtime }) => <${tokens.pascalName}AccountsPage runtime={runtime} />,
      },
      {
        id: 'permissions',
        path: '/permissions',
        fullBleed: true,
        render: ({ runtime }) => <${tokens.pascalName}PermissionsPage runtime={runtime} />,
      },
    ],
  },
};
`;

  const srcIndex = [
    `export { create${tokens.pascalName}ApiExtension, ${tokens.camelName}ApiExtension } from '../api/index.ts';`,
    `export { ${tokens.camelName}WebPlugin } from '../web/index.tsx';`,
    '',
  ].join('\n');

  const starterTest = `import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { createInteractiveDataEngine } from '@local-bi/app-shell/data';
import { DomainEntityError } from '@local-bi/platform-core';
import { create${tokens.pascalName}AccountsEntity } from '../api/accounts-entity.ts';
import { create${tokens.pascalName}ApiExtension } from '../api/index.ts';

const ADMIN_CTX = {
  domainId: '${tokens.domainId}',
  user: {
    userId: 'usr_synth_admin',
    departmentId: 'org_north',
    ancestorDeptIds: ['org_north'],
    roles: ['platform_admin'],
  },
  isAdmin: true,
  effectivePermissions: {
    ok: true as const,
    userId: 'usr_synth_admin',
    isAdmin: true,
    isGuest: false,
    loginAllowed: true,
    permHash: 'starter-test',
    policyRevision: 1,
    allowedPages: ['*'],
    variables: { mode: 'all' as const, allowUnfilteredAll: true, allowedValues: ['*'] },
    dataSources: {},
  },
};

describe('domains/${tokens.domainId} oltp-starter SPI & defineDomainEntity CRUD', () => {
  test('declares zero slices, zero ETL, typed routes, and 5 auto-generated MCP tools', () => {
    const domainRoot = resolve(import.meta.dirname, '..');
    const manifest = JSON.parse(readFileSync(resolve(domainRoot, 'domain.manifest.json'), 'utf-8')) as {
      readonly domainId: string;
      readonly slices: readonly string[];
    };
    const ext = create${tokens.pascalName}ApiExtension();
    assert.equal(manifest.domainId, '${tokens.domainId}');
    assert.deepEqual(manifest.slices, []);
    assert.equal(existsSync(resolve(domainRoot, 'etl')), false);
    assert.equal(ext.domainId, '${tokens.domainId}');
    assert.equal('slices' in ext, false);
    assert.equal(typeof ext.registerRoutes, 'function');
    assert.equal(ext.mcpTools?.length, 5);
  });

  test('defineDomainEntity supports CRUD, optimistic locking, soft delete, restore, and InteractiveDataEngine', async () => {
    const entity = create${tokens.pascalName}AccountsEntity();
    const created = await entity.repository.create(ADMIN_CTX, {
      account_name: 'Starter Alpha',
      org_unit: 'org_north_enterprise',
      annual_value: 12000,
    });
    assert.equal(created.version, 1);

    await assert.rejects(
      () => entity.repository.update(ADMIN_CTX, created.id, { status: 'WON' }, 99),
      (err: unknown) => err instanceof DomainEntityError && err.code === 'VERSION_CONFLICT',
    );

    const updated = await entity.repository.update(ADMIN_CTX, created.id, { status: 'WON' }, 1);
    assert.equal(updated.version, 2);
    assert.equal(updated.status, 'WON');

    const delRes = await entity.repository.softDelete(ADMIN_CTX, created.id, 2);
    assert.equal(delRes.deleted, true);
    assert.equal(await entity.repository.getById(ADMIN_CTX, created.id), null);

    const restored = await entity.repository.restore(ADMIN_CTX, created.id);
    assert.equal(restored.deleted_at, null);

    const engine = createInteractiveDataEngine({ initialDatasets: { accounts: [restored] } });
    assert.equal(engine.getDatasetSize('accounts'), 1);
  });
});
`;

  const webCssTypes = [
    "declare module '*.module.css' {",
    '  const classes: Record<string, string>;',
    '  export default classes;',
    '}',
    '',
    "declare module '*.css' {}",
    '',
  ].join('\n');

  const tsconfigJson = {
    extends: '../../tsconfig.base.json',
    include: ['src', 'api', 'web'],
  };

  return [
    { source: '(oltp-starter)', target: 'domain.manifest.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
    { source: '(oltp-starter)', target: 'package.json', content: `${JSON.stringify(pkgJson, null, 2)}\n` },
    { source: '(oltp-starter)', target: 'tsconfig.json', content: `${JSON.stringify(tsconfigJson, null, 2)}\n` },
    { source: '(oltp-starter)', target: 'api/permissions.ts', content: apiPermissions },
    { source: '(oltp-starter)', target: 'api/accounts-entity.ts', content: apiAccountsEntity },
    { source: '(oltp-starter)', target: 'api/routes.ts', content: apiRoutes },
    { source: '(oltp-starter)', target: 'api/index.ts', content: apiIndex },
    { source: '(oltp-starter)', target: 'web/css.d.ts', content: webCssTypes },
    { source: '(oltp-starter)', target: `web/${tokens.pascalName}Workbench.module.css`, content: webCss },
    { source: '(oltp-starter)', target: `web/${tokens.pascalName}WorkbenchPages.tsx`, content: webPages },
    { source: '(oltp-starter)', target: 'web/index.tsx', content: webIndex },
    { source: '(oltp-starter)', target: 'src/index.ts', content: srcIndex },
    { source: '(oltp-starter)', target: `tests/${tokens.domainId}-spi.test.ts`, content: starterTest },
  ];
}

export function wireWorkspaceRegistration(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT);
  const canonicalRepoDomainsDir = resolveCanonicalPath(path.join(repoRoot, 'domains'));
  const canonicalTargetDir = resolveCanonicalPath(options.targetDir);
  const targetInsideRepoDomains =
    path.dirname(canonicalTargetDir) === canonicalRepoDomainsDir;
  const dryRun = Boolean(options.dryRun);
  const wireWorkspace = options.wireWorkspace !== false;
  const packageName = options.packageName;

  const workspaceDeps = [];
  const hostPackageRelPaths = ['apps/web/package.json', 'apps/api/package.json'];

  for (const relPath of hostPackageRelPaths) {
    const absPath = path.join(repoRoot, relPath);
    if (!wireWorkspace) {
      workspaceDeps.push({ file: relPath, packageName, status: 'disabled' });
      continue;
    }
    if (!targetInsideRepoDomains) {
      workspaceDeps.push({ file: relPath, packageName, status: 'skipped_external_target' });
      continue;
    }
    if (!existsSync(absPath)) {
      workspaceDeps.push({ file: relPath, packageName, status: 'not_found' });
      continue;
    }

    const parsed = JSON.parse(readFileSync(absPath, 'utf-8'));
    const existingDeps = parsed.dependencies && typeof parsed.dependencies === 'object'
      ? parsed.dependencies
      : {};
    if (existingDeps[packageName] === 'workspace:*') {
      workspaceDeps.push({ file: relPath, packageName, status: 'unchanged' });
      continue;
    }

    const sortedDeps = {};
    for (const key of Object.keys({ ...existingDeps, [packageName]: 'workspace:*' }).sort()) {
      sortedDeps[key] = key === packageName ? 'workspace:*' : existingDeps[key];
    }
    const nextPkg = {
      ...parsed,
      dependencies: sortedDeps,
    };

    if (!dryRun) {
      writeFileSync(absPath, `${JSON.stringify(nextPkg, null, 2)}\n`, 'utf-8');
    }
    workspaceDeps.push({
      file: relPath,
      packageName,
      status: dryRun ? 'planned' : 'added',
    });
  }

  return {
    manualEditsRequired: 0,
    autoDiscovered: [...AUTO_DISCOVERED_REGISTRATION_POINTS],
    workspaceDeps,
  };
}

export function scaffoldDomain(options = {}) {
  if (options.minimal === true && options.withAnalytics === true) {
    throw new Error('Cannot combine --minimal and --with-analytics');
  }
  const tokens = buildReplacementTokens(options.domainId, {
    displayZh: options.displayZh,
    displayEn: options.displayEn,
  });

  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT);
  const withAnalytics = Boolean(options.withAnalytics);
  const minimal = options.minimal !== undefined ? Boolean(options.minimal) : !withAnalytics;
  const templateDir = path.resolve(options.templateDir ?? DEFAULT_TEMPLATE_DIR);
  if (!minimal && !existsSync(templateDir)) {
    throw new Error(`Template directory not found: ${templateDir}`);
  }
  const canonicalTemplateDir = existsSync(templateDir)
    ? realpathSync(templateDir)
    : resolveCanonicalPath(templateDir);

  const targetDir = path.resolve(
    options.targetDir ?? path.join(repoRoot, 'domains', tokens.domainId),
  );
  const canonicalTargetDir = resolveCanonicalPath(targetDir);
  if (
    canonicalTargetDir === canonicalTemplateDir ||
    canonicalTargetDir.startsWith(canonicalTemplateDir + path.sep)
  ) {
    throw new Error(`Refusing to write inside template directory: ${targetDir}`);
  }

  const dryRun = Boolean(options.dryRun);
  const overwrite = Boolean(options.overwrite);
  const plannedFiles = minimal
    ? buildMinimalDomainFiles(tokens).map((file) => ({
        ...file,
        fullTargetPath: path.join(targetDir, file.target),
      }))
    : walkTemplateFiles(templateDir).map((entry) => {
        const relTarget = mapTargetRelPath(entry.relPath, tokens);
        const rawContent = readFileSync(entry.fullPath, 'utf-8');
        const rewrittenContent = rewriteFileContent(entry.relPath, rawContent, tokens);
        return {
          source: entry.relPath,
          target: relTarget,
          fullTargetPath: path.join(targetDir, relTarget),
          content: rewrittenContent,
        };
      });

  if (!dryRun) {
    if (existsSync(targetDir)) {
      if (!statSync(targetDir).isDirectory()) {
        throw new Error(`Target path exists and is not a directory: ${targetDir}`);
      }
      if (!overwrite) {
        const existingEntries = readdirSync(targetDir);
        if (existingEntries.length > 0) {
          throw new Error(`Target directory already exists and is non-empty: ${targetDir}`);
        }
      }
    }
    for (const file of plannedFiles) {
      mkdirSync(path.dirname(file.fullTargetPath), { recursive: true });
      writeFileSync(file.fullTargetPath, file.content, 'utf-8');
    }
  }

  const registration = wireWorkspaceRegistration({
    domainId: tokens.domainId,
    packageName: tokens.packageName,
    targetDir,
    repoRoot,
    dryRun,
    wireWorkspace: options.wireWorkspace,
  });

  const totalLines = plannedFiles.reduce(
    (sum, f) => sum + (f.content.length === 0 ? 0 : f.content.split('\n').length),
    0,
  );

  return {
    ok: true,
    dryRun,
    minimal,
    mode: minimal ? 'oltp-starter' : 'with-analytics',
    domainId: tokens.domainId,
    templateDir,
    targetDir,
    tokens,
    fileCount: plannedFiles.length,
    totalLines,
    files: plannedFiles.map((f) => ({
      source: f.source,
      target: f.target,
      fullTargetPath: f.fullTargetPath,
      byteSize: Buffer.byteLength(f.content, 'utf-8'),
    })),
    registration,
  };
}

function buildPythonEnv() {
  const pythonPaths = [
    path.join(REPO_ROOT, 'packages', 'feishu-bitable', 'src'),
    path.join(REPO_ROOT, 'services', 'etl-core', 'src'),
    path.join(REPO_ROOT, 'services', 'pipeline', 'src'),
    REPO_ROOT,
  ];
  if (process.env.PYTHONPATH) {
    pythonPaths.push(process.env.PYTHONPATH);
  }
  return {
    ...process.env,
    PYTHONPATH: pythonPaths.join(path.delimiter),
  };
}

function validateGeneratedFilesSyntax(domainDir) {
  const pyFiles = [];
  const checked = { json: 0, tsTsx: 0, python: 0, yaml: 0 };

  function walk(dir) {
    for (const entry of readdirSync(dir).sort()) {
      const full = path.join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.endsWith('.json')) {
        JSON.parse(readFileSync(full, 'utf-8'));
        checked.json += 1;
      } else if (entry.endsWith('.ts') || entry.endsWith('.tsx') || entry.endsWith('.js') || entry.endsWith('.mjs')) {
        const loader = entry.endsWith('.tsx')
          ? 'tsx'
          : entry.endsWith('.ts')
            ? 'ts'
            : 'js';
        const transpiler = new Bun.Transpiler({ loader });
        transpiler.transformSync(readFileSync(full, 'utf-8'));
        checked.tsTsx += 1;
      } else if (entry.endsWith('.py')) {
        pyFiles.push(full);
      } else if (entry.endsWith('.yaml') || entry.endsWith('.yml')) {
        const yamlText = readFileSync(full, 'utf-8');
        if (!yamlText.includes('apiVersion:') || !yamlText.includes('resourcePolicy:')) {
          throw new Error(`Invalid Cerbos YAML structure in ${full}`);
        }
        checked.yaml += 1;
      }
    }
  }

  walk(domainDir);

  if (pyFiles.length > 0) {
    const pyCheck = spawnSync(
      'python3',
      [
        '-c',
        [
          'import ast, json, sys',
          'for p in sys.argv[1:]:',
          '    with open(p, "r", encoding="utf-8") as fh:',
          '        ast.parse(fh.read(), filename=p)',
          'print(json.dumps({"parsed": len(sys.argv[1:])}))',
        ].join('\n'),
        ...pyFiles,
      ],
      { cwd: REPO_ROOT, encoding: 'utf-8' },
    );
    if (pyCheck.status !== 0) {
      throw new Error(
        `Python syntax validation failed: ${(pyCheck.stderr || pyCheck.stdout || '').trim()}`,
      );
    }
    checked.python = pyFiles.length;
  }

  return checked;
}

function countParquetFiles(rootDir) {
  let count = 0;
  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules') continue;
      const full = path.join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (entry.toLowerCase().endsWith('.parquet')) {
        count += 1;
      }
    }
  }
  walk(rootDir);
  return count;
}

function runStaticBoundaryVerification(tmpRoot, domainDir) {
  const scannerProc = spawnSync(
    'python3',
    [
      path.join(REPO_ROOT, 'scripts', 'check-no-prod-leakage.py'),
      '--repo-root',
      tmpRoot,
      '--json',
    ],
    { cwd: REPO_ROOT, encoding: 'utf-8' },
  );
  if (scannerProc.status !== 0) {
    throw new Error(
      `Boundary scan failed (exit ${scannerProc.status}): ${(scannerProc.stdout || scannerProc.stderr || '').trim()}`,
    );
  }
  const report = JSON.parse(scannerProc.stdout.trim());
  if (!report.ok || report.violations.length > 0) {
    throw new Error(`Boundary violations detected: ${JSON.stringify(report.violations)}`);
  }

  const alwaysForbiddenLiterals = [
    '@local-bi/domain-template',
    'domains/_template',
  ];
  const nonTestForbiddenLiterals = [
    'gate5_reconciliation',
    'run_gate5_reconciliation',
  ];
  const cleanliness = scanRepositoryCleanliness(domainDir);
  if (!cleanliness.ok) {
    throw new Error(
      `Scaffolded domain cleanliness violations: ${JSON.stringify(cleanliness.hits)}`,
    );
  }
  const uiCopyAndNav = scanUiCopyAndNav(tmpRoot);
  if (!uiCopyAndNav.ok) {
    throw new Error(
      `Scaffolded domain UI copy/nav violations: ${JSON.stringify(uiCopyAndNav.violations)}`,
    );
  }
  const violations = [];
  function scanText(dir) {
    for (const entry of readdirSync(dir).sort()) {
      const full = path.join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        scanText(full);
        continue;
      }
      const rel = path.relative(domainDir, full).split(path.sep).join('/');
      const isTestFile = rel.startsWith('tests/');
      const lower = readFileSync(full, 'utf-8').toLowerCase();
      const terms = isTestFile
        ? alwaysForbiddenLiterals
        : [...alwaysForbiddenLiterals, ...nonTestForbiddenLiterals];
      for (const term of terms) {
        if (lower.includes(term)) {
          violations.push(`${rel}: contains forbidden literal "${term}"`);
        }
      }
    }
  }
  scanText(domainDir);
  if (violations.length > 0) {
    throw new Error(`Scaffolded domain hygiene violations: ${violations.join('; ')}`);
  }

  return {
    ok: true,
    scannedFiles: report.scanned_files,
    violations: report.violations,
  };
}

function runSpiVerification(domainDir) {
  const spiProc = spawnSync(
    'bun',
    [
      path.join(REPO_ROOT, 'scripts', 'verify-domain-spi.mjs'),
      '--domain-dir',
      domainDir,
      '--json',
    ],
    { cwd: REPO_ROOT, encoding: 'utf-8' },
  );
  if (spiProc.status !== 0) {
    throw new Error(
      `SPI verification failed (exit ${spiProc.status}): ${(spiProc.stdout || spiProc.stderr || '').trim()}`,
    );
  }
  const parsed = JSON.parse(spiProc.stdout.trim());
  if (!parsed.ok || !parsed.domains?.[0]?.ok) {
    throw new Error(`SPI verification returned ok=false: ${spiProc.stdout}`);
  }
  const domainResult = parsed.domains[0];
  if (domainResult.forbidLegacyReconcile !== true) {
    throw new Error('Expected forbidLegacyReconcile === true for scaffolded domain');
  }
  return {
    ok: true,
    domainId: domainResult.domainId,
    forbidLegacyReconcile: domainResult.forbidLegacyReconcile,
    tiers: {
      manifest: domainResult.tiers.manifest.ok,
      web: domainResult.tiers.web.ok,
      api: domainResult.tiers.api.ok,
      etl: domainResult.tiers.etl.ok,
    },
  };
}

function runPythonEtlDrill(domainDir, lakeRoot, domainId) {
  const pythonScript = `
import importlib.util
import json
import sys
import tempfile
from pathlib import Path
from local_bi_etl_core import PipelineRunner
from pipeline.domain_registry import load_domain_pack_from_dir

domain_dir = Path(sys.argv[1]).resolve()
lake_root = Path(sys.argv[2]).resolve()
expected_domain_id = sys.argv[3]
snake_id = expected_domain_id.replace("-", "_")

pack = load_domain_pack_from_dir(domain_dir)
assert pack.domain_id == expected_domain_id, f"Expected {expected_domain_id}, got {pack.domain_id}"
assert not hasattr(pack, "run_gate5_reconciliation"), "Scaffolded pack must not define run_gate5_reconciliation"

fixtures_spec = importlib.util.spec_from_file_location(
    f"{snake_id}_etl_fixtures", domain_dir / "etl" / "fixtures.py"
)
assert fixtures_spec is not None and fixtures_spec.loader is not None
fixtures_mod = importlib.util.module_from_spec(fixtures_spec)
fixtures_spec.loader.exec_module(fixtures_mod)
generate_fn = getattr(fixtures_mod, f"generate_{snake_id}_synthetic_fixtures")

with tempfile.TemporaryDirectory(prefix=f"{snake_id}-src-") as tmp_src:
    source_dir = Path(tmp_src)
    generate_fn(source_dir)
    runner = PipelineRunner(pack)
    report = runner.run_local(
        source_dir=source_dir,
        lake_root=lake_root,
        data_version="drill-v1",
        report_date="2026-12-10",
        is_synthetic=True,
        dry_run=False,
    )

gate_names = [g.gate_name for g in report.gates]
assert report.gates_passed is True, f"Pipeline gates failed: {report.gates}"
assert report.active_rows > 0, f"Expected active_rows > 0, got {report.active_rows}"
assert report.artifact_count > 0, f"Expected artifact_count > 0, got {report.artifact_count}"
assert report.pointer is not None and report.pointer.get("activeVersion") == "drill-v1", f"Pointer mismatch: {report.pointer}"
assert "gate5_reconciliation" not in gate_names, f"Unexpected gate5_reconciliation in {gate_names}"
assert [m for m in sys.modules if m.startswith("domains.")] == [], f"Unexpected domain modules in sys.modules: {[m for m in sys.modules if m.startswith('domains.')]}"

print(json.dumps({
    "ok": True,
    "domainId": pack.domain_id,
    "dataVersion": report.data_version,
    "activeRows": report.active_rows,
    "excludedRows": report.excluded_rows,
    "artifactCount": report.artifact_count,
    "reportCount": report.report_count,
    "gatesPassed": report.gates_passed,
    "gateNames": gate_names,
    "activeVersion": report.pointer.get("activeVersion"),
    "foreignDomainImported": any(m.startswith("domains.") for m in sys.modules),
}, ensure_ascii=False))
`;

  const proc = spawnSync(
    'python3',
    ['-c', pythonScript, domainDir, lakeRoot, domainId],
    {
      cwd: REPO_ROOT,
      env: buildPythonEnv(),
      encoding: 'utf-8',
    },
  );
  if (proc.status !== 0) {
    throw new Error(
      `Python ETL drill failed (exit ${proc.status}): ${(proc.stderr || proc.stdout || '').trim()}`,
    );
  }
  return JSON.parse(proc.stdout.trim());
}

/**
 * Runs real `VITE_BI_DOMAIN=<domainId> pnpm run build:web` against the isolated temp domain,
 * verifies ZERO forbidden brand/domain leakage in `apps/web/dist`,
 * and ALWAYS restores default `pnpm run build:web` afterward so `apps/web/dist` stays on the default domain.
 */
function runIsolatedWebBuildVerification(tmpRoot, domainId) {
  const tmpNodeModulesLink = path.join(tmpRoot, 'node_modules');
  const tmpTsconfigBaseLink = path.join(tmpRoot, 'tsconfig.base.json');
  const webNodeModules = path.join(REPO_ROOT, 'apps', 'web', 'node_modules');
  const repoTsconfigBase = path.join(REPO_ROOT, 'tsconfig.base.json');
  const distDir = path.join(REPO_ROOT, 'apps', 'web', 'dist');
  let createdNodeModulesLink = false;
  let createdTsconfigBaseLink = false;

  if (!existsSync(tmpNodeModulesLink) && existsSync(webNodeModules)) {
    symlinkSync(webNodeModules, tmpNodeModulesLink, 'dir');
    createdNodeModulesLink = true;
  }
  if (!existsSync(tmpTsconfigBaseLink) && existsSync(repoTsconfigBase)) {
    symlinkSync(repoTsconfigBase, tmpTsconfigBaseLink, 'file');
    createdTsconfigBaseLink = true;
  }

  let distFilesScanned = 0;
  let hasPermissionsRuleStudioChunk = false;
  let hasPermissionsSimulatorChunk = false;
  let restoredDefaultBuild = false;

  let primaryError = null;
  try {
    const buildEnv = {
      ...process.env,
      NODE_ENV: 'production',
      VITE_BI_DOMAIN: domainId,
      BI_DOMAINS_DIR: path.join(tmpRoot, 'domains'),
    };
    const buildProc = spawnSync('pnpm', ['run', 'build:web'], {
      cwd: REPO_ROOT,
      env: buildEnv,
      encoding: 'utf-8',
    });
    if (buildProc.status !== 0) {
      throw new Error(
        `VITE_BI_DOMAIN=${domainId} pnpm run build:web failed (exit ${buildProc.status}): ${(buildProc.stderr || buildProc.stdout || '').slice(-1500)}`,
      );
    }

    const indexHtmlPath = path.join(distDir, 'index.html');
    if (!existsSync(indexHtmlPath)) {
      throw new Error(`Expected ${indexHtmlPath} after build:web`);
    }
    const indexHtml = readFileSync(indexHtmlPath, 'utf-8');
    if (!indexHtml.includes(`data-bi-domain="${domainId}"`)) {
      throw new Error(`apps/web/dist/index.html missing data-bi-domain="${domainId}"`);
    }

    const leakedFiles = [];
    const textExts = new Set(['.html', '.js', '.mjs', '.css', '.json']);
    function scanDist(dir) {
      for (const entry of readdirSync(dir).sort()) {
        const full = path.join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
          scanDist(full);
          continue;
        }
        const rel = path.relative(distDir, full).split(path.sep).join('/');
        if (entry.includes('RuleStudioEditor') && entry.endsWith('.js')) {
          hasPermissionsRuleStudioChunk = true;
        }
        if (entry.includes('EffectivePermissionsSimulator') && entry.endsWith('.js')) {
          hasPermissionsSimulatorChunk = true;
        }
        const ext = path.extname(entry).toLowerCase();
        if (!textExts.has(ext)) {
          continue;
        }
        distFilesScanned += 1;
      }
    }
    scanDist(distDir);

    const distCleanliness = scanRepositoryCleanliness(distDir);
    if (!distCleanliness.ok) {
      for (const hit of distCleanliness.hits) {
        leakedFiles.push(`${hit.kind}:${hit.file}:${hit.ruleId}`);
      }
    }

    if (leakedFiles.length > 0) {
      throw new Error(
        `Forbidden brand/domain leakage detected in VITE_BI_DOMAIN=${domainId} dist bundle: ${leakedFiles.join(', ')}`,
      );
    }
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    const cleanupErrors = [];
    if (createdNodeModulesLink && existsSync(tmpNodeModulesLink)) {
      try {
        rmSync(tmpNodeModulesLink, { force: true });
      } catch (cleanupErr) {
        cleanupErrors.push(cleanupErr);
      }
    }
    if (createdTsconfigBaseLink && existsSync(tmpTsconfigBaseLink)) {
      try {
        rmSync(tmpTsconfigBaseLink, { force: true });
      } catch (cleanupErr) {
        cleanupErrors.push(cleanupErr);
      }
    }
    const restoreEnv = { ...process.env, NODE_ENV: 'production' };
    delete restoreEnv.VITE_BI_DOMAIN;
    delete restoreEnv.BI_DOMAINS_DIR;
    const restoreProc = spawnSync('pnpm', ['run', 'build:web'], {
      cwd: REPO_ROOT,
      env: restoreEnv,
      encoding: 'utf-8',
    });
    if (restoreProc.status !== 0) {
      const restoreErr = new Error(
        `Failed to restore default pnpm run build:web after drill: ${(restoreProc.stderr || restoreProc.stdout || '').slice(-1500)}`,
      );
      if (primaryError) {
        throw new AggregateError(
          [primaryError, ...cleanupErrors, restoreErr],
          `${primaryError instanceof Error ? primaryError.message : String(primaryError)}; additionally failed to restore default build:web`,
        );
      }
      throw restoreErr;
    }
    restoredDefaultBuild = true;
  }

  return {
    ok: true,
    domainId,
    distFilesScanned,
    zeroLegacyDomainCss: true,
    zeroLegacyDomainLeakage: true,
    hasPermissionsRuleStudioChunk,
    hasPermissionsSimulatorChunk,
    restoredDefaultBuild,
  };
}

async function importExternalDomainModule(entryPath) {
  const resolvedEntry = path.resolve(entryPath);
  const webAnchorDir = path.join(REPO_ROOT, 'apps', 'web');
  const apiAnchorDir = path.join(REPO_ROOT, 'apps', 'api');
  const templateAnchorDir = path.join(REPO_ROOT, 'domains', '_template');
  const sharedExternalPkgs = [
    'react',
    'react-dom',
    'react-dom/server',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    '@local-bi/contracts',
    '@local-bi/i18n',
    '@local-bi/i18n/react',
    '@local-bi/i18n/formatters',
    '@local-bi/i18n/namespaces/shell',
    '@local-bi/platform-core',
    '@local-bi/platform-core/triple-store',
    '@local-bi/data-core',
    '@local-bi/analytics-core',
    '@local-bi/bi-shell',
    '@local-bi/bi-shell/shell',
    '@local-bi/bi-shell/layouts',
    '@local-bi/bi-shell/workbench',
    '@local-bi/bi-shell/data',
    '@local-bi/app-shell',
    '@local-bi/app-shell/shell',
    '@local-bi/app-shell/layouts',
    '@local-bi/app-shell/permissions',
    '@local-bi/app-shell/workbench',
    '@local-bi/app-shell/data',
    '@local-bi/ui-kit',
    '@local-bi/ui-kit/arc/badge',
    '@local-bi/ui-kit/arc/button',
    '@local-bi/ui-kit/arc/scroll-area',
    '@local-bi/ui-kit/arc/page-layouts',
    '@local-bi/ui-kit/arc/saved-view-tabs',
    '@local-bi/ui-kit/arc/lightbox-gallery',
    '@local-bi/ui-kit/arc/image-compare',
  ];
  const externalMap = new Map();
  for (const pkg of sharedExternalPkgs) {
    for (const anchor of [webAnchorDir, apiAnchorDir, templateAnchorDir]) {
      try {
        externalMap.set(pkg, Bun.resolveSync(pkg, anchor));
        break;
      } catch {
        // Try next resolution anchor
      }
    }
  }

  const buildResult = await Bun.build({
    entrypoints: [resolvedEntry],
    target: 'bun',
    format: 'esm',
    external: Array.from(externalMap.keys()),
    plugins: [
      {
        name: 'cbi14-drill-workspace-resolve',
        setup(build) {
          build.onResolve({ filter: /^[^./]/ }, (args) => {
            if (externalMap.has(args.path)) {
              return { path: args.path, external: true };
            }
            if (args.path.startsWith('@local-bi/')) {
              for (const anchorDir of [webAnchorDir, apiAnchorDir, templateAnchorDir, REPO_ROOT]) {
                try {
                  const resolved = Bun.resolveSync(args.path, anchorDir);
                  if (existsSync(resolved)) {
                    externalMap.set(args.path, resolved);
                    return { path: args.path, external: true };
                  }
                } catch {
                  // Continue to next anchor
                }
              }
            }
            if (args.importer && args.importer.startsWith(REPO_ROOT + path.sep)) {
              return undefined;
            }
            for (const anchorDir of [
              webAnchorDir,
              apiAnchorDir,
              templateAnchorDir,
              REPO_ROOT,
              args.importer ? path.dirname(args.importer) : null,
            ]) {
              if (!anchorDir) continue;
              try {
                const resolved = Bun.resolveSync(args.path, anchorDir);
                if (existsSync(resolved)) {
                  return { path: resolved };
                }
              } catch {
                // Continue to next anchor
              }
            }
            return undefined;
          });
        },
      },
    ],
  });

  if (!buildResult.success || buildResult.outputs.length === 0) {
    const msgs = buildResult.logs.map((l) => l.message).join('; ') || 'Bun.build failed';
    throw new Error(`Failed to bundle ${resolvedEntry}: ${msgs}`);
  }

  let bundleCode = await buildResult.outputs[0].text();
  for (const [pkg, resolvedPath] of externalMap.entries()) {
    const fileUrl = pathToFileURL(resolvedPath).href;
    bundleCode = bundleCode
      .split(`from "${pkg}"`)
      .join(`from "${fileUrl}"`)
      .split(`from '${pkg}'`)
      .join(`from '${fileUrl}'`)
      .split(`import("${pkg}")`)
      .join(`import("${fileUrl}")`)
      .split(`import('${pkg}')`)
      .join(`import('${fileUrl}')`);
  }
  // Bun.build's `external` matches subpath imports (e.g. `@local-bi/ui-kit/arc/badge/badge.tsx`).
  // Rewrite any remaining workspace `@local-bi/*` subpath specifiers to absolute file:// URLs so
  // loading from os.tmpdir() never falls back to Bun's network auto-installer.
  const remainingWorkspaceSpecs = new Set();
  for (const match of bundleCode.matchAll(/(?:from\s+|import\s*\(\s*)(["'])(@local-bi\/[^"']+)\1/g)) {
    if (match[2]) remainingWorkspaceSpecs.add(match[2]);
  }
  for (const spec of remainingWorkspaceSpecs) {
    let resolvedPath = null;
    for (const anchor of [webAnchorDir, apiAnchorDir, templateAnchorDir, REPO_ROOT]) {
      try {
        resolvedPath = Bun.resolveSync(spec, anchor);
        break;
      } catch {
        // Try next resolution anchor
      }
    }
    if (!resolvedPath) continue;
    const fileUrl = pathToFileURL(resolvedPath).href;
    bundleCode = bundleCode
      .split(`from "${spec}"`)
      .join(`from "${fileUrl}"`)
      .split(`from '${spec}'`)
      .join(`from '${fileUrl}'`)
      .split(`import("${spec}")`)
      .join(`import("${fileUrl}")`)
      .split(`import('${spec}')`)
      .join(`import('${fileUrl}')`);
  }

  const bundleTmp = mkdtempSync(path.join(os.tmpdir(), 'cbi14-mod-bundle-'));
  try {
    const bundlePath = path.join(bundleTmp, 'entry.mjs');
    writeFileSync(bundlePath, bundleCode, 'utf-8');
    return await import(pathToFileURL(bundlePath).href);
  } finally {
    rmSync(bundleTmp, { recursive: true, force: true });
  }
}

function findExportedApiExtension(mod, expectedDomainId) {
  for (const value of Object.values(mod)) {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      value.domainId === expectedDomainId &&
      Array.isArray(value.mcpTools)
    ) {
      return value;
    }
  }
  throw new Error(`No ApiDomainExtension for domainId="${expectedDomainId}" found`);
}

function findExportedWebPlugin(mod, expectedDomainId) {
  for (const value of Object.values(mod)) {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      value.domainId === expectedDomainId &&
      value.navigation &&
      typeof value.getPageTitle === 'function'
    ) {
      return value;
    }
  }
  throw new Error(`No CoreAppDomainPlugin for domainId="${expectedDomainId}" found`);
}

function extractCookiePair(setCookies, name) {
  for (const entry of setCookies) {
    const pair = entry.split(';')[0] ?? '';
    if (pair.startsWith(`${name}=`)) {
      return pair;
    }
  }
  return null;
}

async function loginMockPersona(baseUrl, personaId) {
  const loginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: baseUrl,
    },
    body: JSON.stringify({ personaId }),
  });
  if (loginRes.status !== 200) {
    throw new Error(`POST /api/auth/mock/login (${personaId}) returned ${loginRes.status}`);
  }
  const sessionCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_sid');
  if (!sessionCookie) {
    throw new Error(`Missing bi_sid cookie for persona ${personaId}`);
  }
  return sessionCookie;
}

async function completeDeviceFlow(baseUrl, sessionCookie, scope) {
  const deviceCodeRes = await fetch(`${baseUrl}/api/auth/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'bi-mcp-cli', scope }),
  });
  if (deviceCodeRes.status !== 200) {
    throw new Error(`POST /api/auth/device/code (${scope}) returned ${deviceCodeRes.status}`);
  }
  const deviceCodeBody = await deviceCodeRes.json();

  const verifyRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: sessionCookie,
      origin: baseUrl,
    },
    body: JSON.stringify({ user_code: deviceCodeBody.user_code, decision: 'approve' }),
  });
  if (verifyRes.status !== 200) {
    throw new Error(`POST /api/auth/device/verify (${scope}) returned ${verifyRes.status}`);
  }

  const tokenRes = await fetch(`${baseUrl}/api/auth/device/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCodeBody.device_code,
      client_id: 'bi-mcp-cli',
    }),
  });
  if (tokenRes.status !== 200) {
    throw new Error(`POST /api/auth/device/token (${scope}) returned ${tokenRes.status}`);
  }
  return tokenRes.json();
}

async function runHttpMcpAndWebDrill(domainDir, lakeRoot, tokens, options = {}) {
  const minimal = Boolean(options.minimal);
  const {
    createPlatformServer,
    InMemoryControlPlaneStore,
    resolveAuthConfigFromEnv,
    compileGenericDataSourcePermissionsWhere,
    filterRowsWithGenericDataSourcePermissions,
  } = await import('../packages/platform-core/src/index.ts');
  const { AppShell } = await import('../packages/app-shell/src/shell.ts');
  const webAnchorDir = path.join(REPO_ROOT, 'apps', 'web');
  const React = await import(pathToFileURL(Bun.resolveSync('react', webAnchorDir)).href);
  const { renderToStaticMarkup } = await import(
    pathToFileURL(Bun.resolveSync('react-dom/server', webAnchorDir)).href
  );

  const apiMod = await importExternalDomainModule(path.join(domainDir, 'api', 'index.ts'));
  const apiExtension = findExportedApiExtension(apiMod, tokens.domainId);

  if (apiExtension.filterRowsByDataSourcePermissions !== undefined) {
    throw new Error('Domain extension must NOT define custom filterRowsByDataSourcePermissions hook');
  }
  if (apiExtension.compileDataSourcePermissionsWhere !== undefined) {
    throw new Error('Domain extension must NOT define custom compileDataSourcePermissionsWhere hook');
  }
  if (typeof apiExtension.registerRoutes !== 'function') {
    throw new Error('Domain extension must implement registerRoutes(router, ctx)');
  }

  const webMod = await importExternalDomainModule(path.join(domainDir, 'web', 'index.tsx'));
  const webPlugin = findExportedWebPlugin(webMod, tokens.domainId);
  if (webPlugin.renderApp !== undefined) {
    throw new Error('WebPlugin must mount declaratively via shell (ZERO renderApp bypass)');
  }
  if (webPlugin.shell?.supportsMcpWrite !== true) {
    throw new Error('WebPlugin shell must declare supportsMcpWrite: true');
  }

  const dsKey = minimal ? 'crm_accounts' : 'work_items';
  const routeBase = minimal ? '/api/domain/accounts' : '/api/domain/records';
  const writeToolName = minimal
    ? `${tokens.snakeId}_account_create`
    : `create_${tokens.snakeId}_record`;
  const readToolName = minimal
    ? `${tokens.snakeId}_account_list`
    : `query_${tokens.snakeId}_summary`;

  // Seed V3 permissions policy proving:
  // - usr_synth_analyst: org_north subtree, read + create + update + delete
  // - usr_synth_viewer: org_south subtree, read-only (NO create/update/delete)
  const nowIso = '2026-12-16T00:00:00.000Z';
  const controlPlaneStore = new InMemoryControlPlaneStore();
  await controlPlaneStore.savePermissionsConfig(
    tokens.domainId,
    {
      schemaVersion: 3,
      updatedAt: nowIso,
      updatedBy: 'usr_synth_admin',
      revision: 1,
      roles: [
        { id: 'role_north_writer', name: 'North Writer', createdAt: nowIso, updatedAt: nowIso },
        { id: 'role_south_reader', name: 'South Reader', createdAt: nowIso, updatedAt: nowIso },
      ],
      userRoleAssignments: {
        usr_synth_analyst: ['role_north_writer'],
        usr_synth_viewer: ['role_south_reader'],
      },
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: ['usr_synth_analyst', 'usr_synth_viewer'],
        allowedEmails: [],
        allowedDeptIds: [],
      },
      rules: [
        {
          id: 'rule-north-writer',
          name: 'North Writer CRUD',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'role', operator: 'in', values: ['role_north_writer'] }],
          },
          pageConfigs: minimal ? { overview: {}, accounts: {} } : { overview: {}, records: {}, analytics: {} },
          dataSourcePolicies: {
            [dsKey]: {
              enabled: true,
              actions: ['read', 'create', 'update', 'delete'],
              recordScope: {
                kind: 'conditions',
                conditionGroup: {
                  combinator: 'and',
                  conditions: [
                    {
                      field: 'org_unit',
                      operator: 'org_self_and_descendants',
                      orgTreeMode: 'self_and_descendants',
                      valueSource: { kind: 'literal', values: ['org_north'], orgTreeMode: 'self_and_descendants' },
                    },
                  ],
                },
              },
            },
          },
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: 'rule-south-reader',
          name: 'South Read-Only',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'role', operator: 'in', values: ['role_south_reader'] }],
          },
          pageConfigs: minimal ? { overview: {}, accounts: {} } : { overview: {}, records: {} },
          dataSourcePolicies: {
            [dsKey]: {
              enabled: true,
              actions: ['read'],
              recordScope: {
                kind: 'conditions',
                conditionGroup: {
                  combinator: 'and',
                  conditions: [
                    {
                      field: 'org_unit',
                      operator: 'org_self_and_descendants',
                      orgTreeMode: 'self_and_descendants',
                      valueSource: { kind: 'literal', values: ['org_south'], orgTreeMode: 'self_and_descendants' },
                    },
                  ],
                },
              },
            },
          },
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      pagePolicies: {
        defaultPolicy: {
          allowedPages: [],
          variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] },
        },
      },
      dataSourcePolicies: { defaultRules: {} },
    },
    'usr_synth_admin',
    'DRILL_SEED_V3_PERMS',
  );

  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_SESSION_SECRET: 'cbi14-drill-session-secret-with-at-least-32-bytes',
    COOKIE_SECURE: 'false',
  });

  const server = createPlatformServer({
    domainExtension: apiExtension,
    lakeRoot,
    controlPlane: { store: controlPlaneStore },
    auth: { config: authConfig },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral localhost port');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let apiResult;
  try {
    const healthRes = await fetch(`${baseUrl}/healthz`);
    if (healthRes.status !== 200) {
      throw new Error(`GET /healthz returned ${healthRes.status}`);
    }
    const healthBody = await healthRes.json();
    if (healthBody.domainId !== tokens.domainId) {
      throw new Error(`/healthz domainId mismatch: ${JSON.stringify(healthBody)}`);
    }

    const readyRes = await fetch(`${baseUrl}/readyz`);
    if (readyRes.status !== 200) {
      throw new Error(`GET /readyz returned ${readyRes.status}`);
    }
    const readyBody = await readyRes.json();
    if (readyBody.ok !== true) {
      throw new Error(`/readyz failed: ${JSON.stringify(readyBody)}`);
    }
    if (!minimal && (readyBody.releaseExists !== true || readyBody.activeVersion !== 'drill-v1')) {
      throw new Error(`/readyz expected activeVersion=drill-v1, got: ${JSON.stringify(readyBody)}`);
    }

    const adminCookie = await loginMockPersona(baseUrl, 'synth-admin');
    const analystCookie = await loginMockPersona(baseUrl, 'synth-analyst');
    const viewerCookie = await loginMockPersona(baseUrl, 'synth-viewer');

    let manifestSlices = [];
    let drilldownRowCount = 0;
    if (!minimal) {
      const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest?format=json`, {
        headers: { cookie: adminCookie },
      });
      if (manifestRes.status !== 200) {
        throw new Error(
          `GET /api/datasets/manifest?format=json returned ${manifestRes.status}: ${await manifestRes.text()}`,
        );
      }
      const manifestBody = await manifestRes.json();
      manifestSlices = (manifestBody.slices ?? []).map((s) => s.name);
      if (
        manifestBody.domainId !== tokens.domainId ||
        !manifestSlices.includes('summary_cube') ||
        !manifestSlices.includes('row_detail')
      ) {
        throw new Error(`Unexpected dataset manifest: ${JSON.stringify(manifestBody)}`);
      }

      const drilldownRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: baseUrl,
        },
        body: JSON.stringify({
          sliceName: 'row_detail',
          targetKind: 'ledger_row',
          limit: 10,
        }),
      });
      if (drilldownRes.status !== 200) {
        throw new Error(
          `POST /api/analytics/drilldown returned ${drilldownRes.status}: ${await drilldownRes.text()}`,
        );
      }
      const drilldownBody = await drilldownRes.json();
      drilldownRowCount = Array.isArray(drilldownBody.rows) ? drilldownBody.rows.length : 0;
      if (drilldownRowCount === 0) {
        throw new Error(`Expected non-empty drilldown rows: ${JSON.stringify(drilldownBody)}`);
      }
    }

    // 1. Controlled writable HTTP routes: unauth -> 401, missing CSRF -> 403, V3 read-only -> 403, V3 writer -> CRUD + RLS
    const unauthRes = await fetch(`${baseUrl}${routeBase}`);
    if (unauthRes.status !== 401) {
      throw new Error(`Expected 401 on unauthenticated ${routeBase}, got ${unauthRes.status}`);
    }

    const csrfRejectRes = await fetch(`${baseUrl}${routeBase}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: analystCookie,
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify(
        minimal
          ? { account_name: 'CSRF Blocked', org_unit: 'org_north_enterprise' }
          : { title: 'CSRF Blocked', org_unit: 'org_north_ops_t1_pod_a', category: 'OPS' },
      ),
    });
    if (csrfRejectRes.status !== 403) {
      throw new Error(`Expected 403 CSRF rejection on ${routeBase}, got ${csrfRejectRes.status}`);
    }

    const viewerWriteDeniedRes = await fetch(`${baseUrl}${routeBase}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: viewerCookie,
        origin: baseUrl,
      },
      body: JSON.stringify(
        minimal
          ? { account_name: 'Viewer Denied', org_unit: 'org_south_smb' }
          : { title: 'Viewer Denied', org_unit: 'org_south_support', category: 'SUPPORT' },
      ),
    });
    if (viewerWriteDeniedRes.status !== 403) {
      throw new Error(`Expected 403 V3 create deny for read-only viewer, got ${viewerWriteDeniedRes.status}`);
    }

    // Out-of-scope write by North writer into org_south must fail closed (403)!
    const crossOrgWriteDeniedRes = await fetch(`${baseUrl}${routeBase}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: analystCookie,
        origin: baseUrl,
      },
      body: JSON.stringify(
        minimal
          ? { account_name: 'Cross Org Denied', org_unit: 'org_south_smb' }
          : { title: 'Cross Org Denied', org_unit: 'org_south_support', category: 'OPS' },
      ),
    });
    if (crossOrgWriteDeniedRes.status !== 403) {
      throw new Error(
        `Expected 403 V3 RLS deny on cross-org write, got ${crossOrgWriteDeniedRes.status}`,
      );
    }

    // Authorized North writer creates a record inside org_north subtree -> 201!
    const createRes = await fetch(`${baseUrl}${routeBase}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: analystCookie,
        origin: baseUrl,
      },
      body: JSON.stringify(
        minimal
          ? { account_name: 'Drill Acme North', org_unit: 'org_north_enterprise', annual_value: 75000 }
          : { title: 'Drill North Item', org_unit: 'org_north_ops_t1_pod_a', category: 'OPS', metric_value: 88 },
      ),
    });
    if (createRes.status !== 201) {
      throw new Error(`Expected 201 on authorized POST ${routeBase}, got ${createRes.status}: ${await createRes.text()}`);
    }
    const createBody = await createRes.json();
    const createdId = minimal ? createBody.item?.id : createBody.record?.id;
    if (!createdId) {
      throw new Error(`Missing created id from ${routeBase}: ${JSON.stringify(createBody)}`);
    }

    if (minimal) {
      // Verify auto OpenAPI 3.1 registration via router.typedRoute
      const openApiRes = await fetch(`${baseUrl}/api/openapi.json`, {
        headers: { cookie: analystCookie },
      });
      if (openApiRes.status === 200) {
        const openApiDoc = await openApiRes.json();
        const paths = Object.keys(openApiDoc.paths ?? {});
        if (!paths.includes('/api/domain/accounts') || !paths.includes('/api/domain/accounts/summary')) {
          throw new Error(`OpenAPI document missing typedRoute domain paths: ${JSON.stringify(paths)}`);
        }
      }

      // Verify custom router.typedRoute summary endpoint
      const summaryRes = await fetch(`${baseUrl}/api/domain/accounts/summary`, {
        headers: { cookie: analystCookie },
      });
      if (summaryRes.status !== 200) {
        throw new Error(`GET /api/domain/accounts/summary returned ${summaryRes.status}`);
      }
      const summaryBody = await summaryRes.json();
      if (summaryBody.ok !== true || typeof summaryBody.totalAccounts !== 'number' || summaryBody.totalAccounts < 1) {
        throw new Error(`Unexpected summary payload: ${JSON.stringify(summaryBody)}`);
      }

      // Verify neutral 404 RECORD_NOT_FOUND error code
      const missingRes = await fetch(`${baseUrl}${routeBase}/NO-SUCH-ACCOUNT`, {
        headers: { cookie: analystCookie },
      });
      if (missingRes.status !== 404) {
        throw new Error(`Expected 404 for missing account, got ${missingRes.status}`);
      }
      const missingBody = await missingRes.json();
      if (missingBody.code !== 'RECORD_NOT_FOUND') {
        throw new Error(`Expected RECORD_NOT_FOUND on 404, got: ${JSON.stringify(missingBody)}`);
      }
    } else {
      if (createBody.storageMode !== 'memory_triple') {
        throw new Error(`Expected storageMode=memory_triple, got: ${JSON.stringify(createBody)}`);
      }

      // Verify GET /:id/triples returns typed EAV triples & enforces V3 RLS
      const triplesRes = await fetch(`${baseUrl}${routeBase}/${encodeURIComponent(createdId)}/triples`, {
        headers: { cookie: analystCookie },
      });
      if (triplesRes.status !== 200) {
        throw new Error(`GET ${routeBase}/${createdId}/triples returned ${triplesRes.status}: ${await triplesRes.text()}`);
      }
      const triplesBody = await triplesRes.json();
      if (
        triplesBody.storageMode !== 'memory_triple' ||
        triplesBody.version !== 1 ||
        !Array.isArray(triplesBody.triples) ||
        triplesBody.triples.length === 0
      ) {
        throw new Error(`Unexpected triples payload: ${JSON.stringify(triplesBody)}`);
      }
      const crossOrgTriplesRes = await fetch(`${baseUrl}${routeBase}/${encodeURIComponent(createdId)}/triples`, {
        headers: { cookie: viewerCookie },
      });
      if (crossOrgTriplesRes.status !== 403) {
        throw new Error(`Expected 403 V3 RLS deny on cross-org GET /triples, got ${crossOrgTriplesRes.status}`);
      }
    }

    // Optimistic locking check: stale version -> 409 CONFLICT
    const conflictPatchRes = await fetch(`${baseUrl}${routeBase}/${encodeURIComponent(createdId)}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: analystCookie,
        origin: baseUrl,
      },
      body: JSON.stringify(
        minimal
          ? { status: 'WON', expectedVersion: 999 }
          : { status: 'CLOSED', expected_version: 999 },
      ),
    });
    if (conflictPatchRes.status !== 409) {
      throw new Error(`Expected 409 on stale version PATCH, got ${conflictPatchRes.status}`);
    }

    // North writer lists records -> sees ONLY org_north subtree rows (including newly created row, ZERO org_south rows!)
    const analystListRes = await fetch(`${baseUrl}${routeBase}`, {
      headers: { cookie: analystCookie },
    });
    if (analystListRes.status !== 200) {
      throw new Error(`GET ${routeBase} for analyst returned ${analystListRes.status}`);
    }
    const analystListBody = await analystListRes.json();
    const analystRows = minimal ? analystListBody.items : analystListBody.records;
    if (
      !Array.isArray(analystRows) ||
      analystRows.length === 0 ||
      !analystRows.some((r) => r.id === createdId) ||
      analystRows.some((r) => String(r.org_unit).startsWith('org_south'))
    ) {
      throw new Error(`Unexpected V3 RLS filtered rows for analyst: ${JSON.stringify(analystRows)}`);
    }

    // South viewer tries to GET North record directly -> fail-closed (404 RECORD_NOT_FOUND in defineDomainEntity or 403)!
    const crossOrgGetRes = await fetch(`${baseUrl}${routeBase}/${encodeURIComponent(createdId)}`, {
      headers: { cookie: viewerCookie },
    });
    if (minimal ? crossOrgGetRes.status !== 404 : crossOrgGetRes.status !== 403) {
      throw new Error(`Expected fail-closed V3 RLS deny on cross-org GET, got ${crossOrgGetRes.status}`);
    }

    // Authorized North writer updates & deletes the created record!
    const patchRes = await fetch(`${baseUrl}${routeBase}/${encodeURIComponent(createdId)}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: analystCookie,
        origin: baseUrl,
      },
      body: JSON.stringify(minimal ? { status: 'WON', expectedVersion: 1 } : { status: 'CLOSED' }),
    });
    if (patchRes.status !== 200) {
      throw new Error(`PATCH ${routeBase}/${createdId} returned ${patchRes.status}`);
    }

    const versionQueryKey = minimal ? 'expectedVersion' : 'expected_version';
    const conflictDeleteRes = await fetch(
      `${baseUrl}${routeBase}/${encodeURIComponent(createdId)}?${versionQueryKey}=999`,
      {
        method: 'DELETE',
        headers: {
          cookie: analystCookie,
          origin: baseUrl,
        },
      },
    );
    if (conflictDeleteRes.status !== 409) {
      throw new Error(`Expected 409 on stale version DELETE, got ${conflictDeleteRes.status}`);
    }

    const deleteRes = await fetch(
      `${baseUrl}${routeBase}/${encodeURIComponent(createdId)}?${versionQueryKey}=2`,
      {
        method: 'DELETE',
        headers: {
          cookie: analystCookie,
          origin: baseUrl,
        },
      },
    );
    if (deleteRes.status !== 200) {
      throw new Error(`DELETE ${routeBase}/${createdId} returned ${deleteRes.status}`);
    }

    if (minimal) {
      const restoreRes = await fetch(
        `${baseUrl}${routeBase}/${encodeURIComponent(createdId)}/restore`,
        {
          method: 'POST',
          headers: { cookie: analystCookie, origin: baseUrl },
        },
      );
      if (restoreRes.status !== 200) {
        throw new Error(`POST ${routeBase}/${createdId}/restore returned ${restoreRes.status}`);
      }
    }

    // 2. Direct verification of platform's built-in generic V3 RLS SQL+JS compiler against DomainPermissionsCatalog
    const analystPermsRes = await fetch(`${baseUrl}/api/permissions/effective`, {
      headers: { cookie: analystCookie },
    });
    if (analystPermsRes.status !== 200) {
      throw new Error(`GET /api/permissions/effective returned ${analystPermsRes.status}`);
    }
    const analystPerms = await analystPermsRes.json();
    const genericSqlAllowed = compileGenericDataSourcePermissionsWhere({
      catalog: apiExtension.permissionsCatalog,
      targetKind: minimal ? dsKey : 'ledger_row',
      activeDataSourceKey: dsKey,
      principal: {
        id: 'usr_synth_analyst',
        roles: ['platform_user'],
        attr: { status: 'active', env: 'dev', is_synthetic: true, primary_dept_id: 'org_north', dept_ids: ['org_north'], ancestor_dept_ids: ['org_north'], allowed_dept_ids: [], allowed_agg_dept_ids: [], allowed_menus: [], delegated_user_ids: [], allowed_project_ids: [], allow_detail_drilldown: true, perm_version: 1, security_epoch: 1, custom: {} },
      },
      dataSourcePermissions: analystPerms.dataSources,
      availableColumns: ['org_unit'],
    });
    if (!genericSqlAllowed || !genericSqlAllowed.allowed || genericSqlAllowed.sql.trim() === '1 = 0') {
      throw new Error(`Generic V3 RLS SQL compiler returned false deny: ${JSON.stringify(genericSqlAllowed)}`);
    }
    const genericJsAllowed = filterRowsWithGenericDataSourcePermissions({
      catalog: apiExtension.permissionsCatalog,
      targetKind: minimal ? dsKey : 'ledger_row',
      activeDataSourceKey: dsKey,
      principal: {
        id: 'usr_synth_analyst',
        roles: ['platform_user'],
        attr: { status: 'active', env: 'dev', is_synthetic: true, primary_dept_id: 'org_north', dept_ids: ['org_north'], ancestor_dept_ids: ['org_north'], allowed_dept_ids: [], allowed_agg_dept_ids: [], allowed_menus: [], delegated_user_ids: [], allowed_project_ids: [], allow_detail_drilldown: true, perm_version: 1, security_epoch: 1, custom: {} },
      },
      dataSourcePermissions: analystPerms.dataSources,
      rows: [
        { id: 'R1', org_unit: minimal ? 'org_north_enterprise' : 'org_north_ops_t1_pod_a' },
        { id: 'R2', org_unit: minimal ? 'org_south_smb' : 'org_south_support_desk_pod_a' },
      ],
    });
    if (genericJsAllowed.length !== 1 || genericJsAllowed[0]?.id !== 'R1') {
      throw new Error(`Generic V3 RLS JS filter mismatch: ${JSON.stringify(genericJsAllowed)}`);
    }
    const genericSqlDenied = compileGenericDataSourcePermissionsWhere({
      catalog: apiExtension.permissionsCatalog,
      targetKind: minimal ? dsKey : 'ledger_row',
      activeDataSourceKey: dsKey,
      principal: {
        id: 'usr_unmapped',
        roles: ['platform_user'],
        attr: { status: 'active', env: 'dev', is_synthetic: true, primary_dept_id: '', dept_ids: [], ancestor_dept_ids: [], allowed_dept_ids: [], allowed_agg_dept_ids: [], allowed_menus: [], delegated_user_ids: [], allowed_project_ids: [], allow_detail_drilldown: false, perm_version: 1, security_epoch: 1, custom: {} },
      },
      dataSourcePermissions: { [dsKey]: { allowed: false, mode: 'denied', allowedValues: [] } },
      availableColumns: ['org_unit'],
    });
    if (!genericSqlDenied || genericSqlDenied.allowed !== false || genericSqlDenied.sql.trim() !== '1 = 0') {
      throw new Error(`Generic V3 RLS SQL compiler must fail closed on denied policy: ${JSON.stringify(genericSqlDenied)}`);
    }

    // 3. Full MCP Device Flow:
    //    - mcp:read token allowed on read-only tool, REJECTED (403 MCP_WRITE_SCOPE_REQUIRED) on writable tool
    //    - mcp:write token for read-only viewer REJECTED (403 FORBIDDEN) on writable tool
    //    - mcp:write token for authorized writer ALLOWED (200) on writable tool with audit log
    const analystReadTokens = await completeDeviceFlow(baseUrl, analystCookie, 'mcp:read');
    const analystWriteTokens = await completeDeviceFlow(baseUrl, analystCookie, 'mcp:read mcp:write');
    const viewerWriteTokens = await completeDeviceFlow(baseUrl, viewerCookie, 'mcp:read mcp:write');

    const mcpToolsRes = await fetch(`${baseUrl}/api/mcp/tools`, {
      headers: { authorization: `Bearer ${analystWriteTokens.access_token}` },
    });
    if (mcpToolsRes.status !== 200) {
      throw new Error(`GET /api/mcp/tools returned ${mcpToolsRes.status}`);
    }
    const mcpToolsBody = await mcpToolsRes.json();
    const toolMap = new Map((mcpToolsBody.tools ?? []).map((t) => [t.name, t]));
    if (toolMap.get(readToolName)?.readOnly !== true) {
      throw new Error(`Expected ${readToolName} to have readOnly: true`);
    }
    if (toolMap.get(writeToolName)?.readOnly !== false || toolMap.get(writeToolName)?.requiredScope !== 'mcp:write') {
      throw new Error(`Expected ${writeToolName} to declare readOnly: false and requiredScope: mcp:write`);
    }

    const mcpReadCallRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${analystReadTokens.access_token}`,
      },
      body: JSON.stringify({ name: readToolName, arguments: {} }),
    });
    if (mcpReadCallRes.status !== 200) {
      throw new Error(`POST /api/mcp/tools/call (${readToolName}) returned ${mcpReadCallRes.status}: ${await mcpReadCallRes.text()}`);
    }
    const mcpReadCallBody = await mcpReadCallRes.json();
    const readRows = minimal ? (mcpReadCallBody.data?.items ?? []) : (mcpReadCallBody.data?.rows ?? []);
    if (mcpReadCallBody.readOnly !== true || !Array.isArray(readRows) || readRows.length === 0) {
      throw new Error(`Unexpected read-only MCP response: ${JSON.stringify(mcpReadCallBody)}`);
    }

    const mcpReadTokenWriteAttempt = await fetch(`${baseUrl}/api/mcp/tools/call`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${analystReadTokens.access_token}`,
      },
      body: JSON.stringify({
        name: writeToolName,
        arguments: minimal
          ? { account_name: 'Rejected Read Scope', org_unit: 'org_north_enterprise' }
          : { title: 'Rejected Read Scope', org_unit: 'org_north_ops_t1_pod_a', category: 'OPS' },
      }),
    });
    if (mcpReadTokenWriteAttempt.status !== 403) {
      throw new Error(`Expected 403 when calling writable MCP tool with mcp:read token, got ${mcpReadTokenWriteAttempt.status}`);
    }
    const mcpReadScopeRejectBody = await mcpReadTokenWriteAttempt.json();
    if (mcpReadScopeRejectBody.code !== 'MCP_WRITE_SCOPE_REQUIRED') {
      throw new Error(`Expected code MCP_WRITE_SCOPE_REQUIRED, got ${JSON.stringify(mcpReadScopeRejectBody)}`);
    }

    const viewerWriteToolReject = await fetch(`${baseUrl}/api/mcp/tools/call`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${viewerWriteTokens.access_token}`,
      },
      body: JSON.stringify({
        name: writeToolName,
        arguments: minimal
          ? { account_name: 'Rejected V3 ReadOnly', org_unit: 'org_south_smb' }
          : { title: 'Rejected V3 ReadOnly', org_unit: 'org_south_support', category: 'SUPPORT' },
      }),
    });
    if (viewerWriteToolReject.status !== 403) {
      throw new Error(`Expected 403 when read-only viewer calls writable MCP tool, got ${viewerWriteToolReject.status}`);
    }

    const writerMcpCallRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${analystWriteTokens.access_token}`,
      },
      body: JSON.stringify({
        name: writeToolName,
        arguments: minimal
          ? { account_name: 'MCP Created North Corp', org_unit: 'org_north_enterprise', annual_value: 99000 }
          : { title: 'MCP Created North Item', org_unit: 'org_north_ops_t1_pod_a', category: 'OPS', metric_value: 140 },
      }),
    });
    if (writerMcpCallRes.status !== 200) {
      throw new Error(`Expected 200 on authorized writable MCP tool call, got ${writerMcpCallRes.status}: ${await writerMcpCallRes.text()}`);
    }
    const writerMcpCallBody = await writerMcpCallRes.json();
    const mcpCreatedId = minimal
      ? writerMcpCallBody.data?.item?.id
      : writerMcpCallBody.data?.created?.id;
    if (writerMcpCallBody.readOnly !== false || !mcpCreatedId) {
      throw new Error(`Unexpected writable MCP response: ${JSON.stringify(writerMcpCallBody)}`);
    }

    const auditEntries = await controlPlaneStore.listAuditLogs({ limit: 200 });
    const hasHttpWriteAudit = auditEntries.some(
      (e) => e.decision === 'ALLOW' && e.eventAction.toLowerCase().includes('create'),
    );
    const hasMcpWriteAllowAudit = auditEntries.some(
      (e) =>
        e.channel === 'MCP' &&
        e.eventAction === 'MCP_TOOL_CALL' &&
        e.decision === 'ALLOW' &&
        e.detail?.toolName === writeToolName &&
        e.detail?.readOnly === false,
    );
    const hasMcpWriteDenyAudit = auditEntries.some(
      (e) =>
        e.channel === 'MCP' &&
        e.eventAction === 'MCP_TOOL_CALL' &&
        e.decision === 'DENY' &&
        e.detail?.reason === 'mcp_write_scope_required',
    );
    if (!hasHttpWriteAudit || !hasMcpWriteAllowAudit || !hasMcpWriteDenyAudit) {
      throw new Error(
        `Missing expected audit logs: httpWrite=${hasHttpWriteAudit}, mcpAllow=${hasMcpWriteAllowAudit}, mcpDeny=${hasMcpWriteDenyAudit}`,
      );
    }

    apiResult = {
      ok: true,
      domainId: tokens.domainId,
      minimal,
      activeVersion: readyBody.activeVersion,
      manifestSlices,
      drilldownRowCount,
      mcpTools: Array.from(toolMap.keys()),
      mcpSummaryRowCount: readRows.length,
      mcpReadOnly: mcpReadCallBody.readOnly,
      writableHttpCrudVerified: true,
      csrfEnforcementVerified: true,
      genericV3RlsVerified: true,
      zeroCustomRlsHooks: true,
      mcpWriteScopeRejectVerified: true,
      mcpWriteAllowVerified: true,
      auditTrailVerified: true,
      auditEntryCount: auditEntries.length,
    };
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }

  const pageTitleEn = webPlugin.getPageTitle({ locale: 'en', routeId: 'overview' });
  const minNavItems = minimal ? 2 : 3;
  if (
    typeof pageTitleEn !== 'string' ||
    pageTitleEn.length === 0 ||
    !Array.isArray(webPlugin.navigation?.items) ||
    webPlugin.navigation.items.length < minNavItems
  ) {
    throw new Error('Scaffolded WebPlugin contract assertions failed');
  }
  if (webPlugin.navigation.items.some((item) => item.id === 'permissions')) {
    throw new Error('Scaffolded WebPlugin must not duplicate permissions in navigation.items');
  }
  if (typeof webPlugin.shell?.useNotifications !== 'function') {
    throw new Error('Scaffolded WebPlugin shell must wire usePlatformInbox via useNotifications');
  }
  if (!minimal) {
    const enumLabelZh = webPlugin.i18n?.formatEnumLabel('status', 'OPEN', 'zh');
    if (enumLabelZh !== '处理中') {
      throw new Error(`Expected zh status enum label "处理中", got "${enumLabelZh}"`);
    }
  }

  const ssrHtml = renderToStaticMarkup(
    React.createElement(AppShell, {
      plugin: webPlugin,
      auth: { enabled: false },
    }),
  );
  if (!ssrHtml.includes(tokens.domainId) || !ssrHtml.includes(webPlugin.brand.name)) {
    throw new Error('AppShell SSR output missing scaffolded domain identity');
  }
  const ssrTmpDir = mkdtempSync(path.join(os.tmpdir(), 'scaffold-ssr-check-'));
  try {
    writeFileSync(path.join(ssrTmpDir, 'ssr.html'), ssrHtml, 'utf-8');
    const ssrClean = scanRepositoryCleanliness(ssrTmpDir);
    if (!ssrClean.ok) {
      throw new Error('AppShell SSR output leaked forbidden brand/domain text');
    }
  } finally {
    rmSync(ssrTmpDir, { recursive: true, force: true });
  }

  const webResult = {
    ok: true,
    domainId: webPlugin.domainId,
    brandName: webPlugin.brand.name,
    shortName: webPlugin.brand.shortName,
    pageTitleEn,
    navItemCount: webPlugin.navigation.items.length,
    declarativeAppShell: webPlugin.renderApp === undefined && Boolean(webPlugin.shell?.routes?.length),
    supportsMcpWrite: webPlugin.shell?.supportsMcpWrite === true,
    ssrHtmlBytes: Buffer.byteLength(ssrHtml, 'utf-8'),
  };

  return { api: apiResult, web: webResult };
}

export async function runDomainSwitchDrill(options = {}) {
  if (options.minimal === true && options.withAnalytics === true) {
    throw new Error('Cannot combine --minimal and --with-analytics');
  }
  const withAnalytics = Boolean(options.withAnalytics);
  const minimal = options.minimal !== undefined ? Boolean(options.minimal) : !withAnalytics;
  const defaultDomainId = minimal ? 'crm-demo' : 'ops-tickets';
  const domainId = validateScaffoldDomainId(options.domainId ?? defaultDomainId);
  const tokens = buildReplacementTokens(domainId, {
    displayZh: options.displayZh ?? (minimal ? '可写客户关系演示' : undefined),
    displayEn: options.displayEn ?? (minimal ? 'Writable CRM Demo' : undefined),
  });
  const keepTemp = Boolean(options.keepTemp);
  const verifyWebBuild =
    options.verifyWebBuild !== undefined ? Boolean(options.verifyWebBuild) : minimal;
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), `cbi14-drill-${domainId}-`));
  const domainDir = path.join(tmpRoot, 'domains', domainId);
  const lakeRoot = path.join(tmpRoot, 'lake');

  const steps = [];
  let boundaries = null;
  let spi = null;
  let autoDiscovery = null;
  let etl = null;
  let webBuild = null;
  let api = null;
  let web = null;
  let parquetFileCount = 0;
  let totalLines = 0;

  try {
    const scaffoldResult = scaffoldDomain({
      domainId,
      displayZh: tokens.displayZh,
      displayEn: tokens.displayEn,
      targetDir: domainDir,
      minimal,
      withAnalytics,
      dryRun: false,
    });
    totalLines = scaffoldResult.totalLines;
    if (minimal && totalLines >= 1000) {
      throw new Error(`Expected oltp-starter < 1000 LOC, got ${totalLines}`);
    }
    if (minimal && existsSync(path.join(domainDir, 'etl'))) {
      throw new Error('Expected zero etl/ directory in oltp-starter mode');
    }
    const syntaxChecked = validateGeneratedFilesSyntax(domainDir);
    steps.push({
      step: 'scaffold_and_syntax',
      ok: true,
      minimal,
      mode: scaffoldResult.mode,
      fileCount: scaffoldResult.fileCount,
      totalLines,
      syntaxChecked,
    });

    boundaries = runStaticBoundaryVerification(tmpRoot, domainDir);
    steps.push({ step: 'static_boundaries', ok: boundaries.ok });

    spi = runSpiVerification(domainDir);
    steps.push({ step: 'spi_conformance', ok: spi.ok });

    const tmpDomainsRoot = path.join(tmpRoot, 'domains');
    const { discoverWebDomains } = await import('../apps/web/vite.config.ts');
    const { discoverApiDomainManifests } = await import('../apps/api/src/domain-registry.ts');
    const webDiscovered = discoverWebDomains(tmpDomainsRoot).some((d) => d.domainId === domainId);
    const apiDiscovered = discoverApiDomainManifests(tmpDomainsRoot).some(
      (d) => d.domainId === domainId,
    );
    let pipelineDiscovered = false;
    if (!minimal) {
      const pyDiscoveryProc = spawnSync(
        'python3',
        [
          '-c',
          [
            'import json, sys',
            'from pathlib import Path',
            'from pipeline.domain_registry import discover_domain_dirs, resolve_domain_pack',
            'root = Path(sys.argv[1])',
            'domain_id = sys.argv[2]',
            'discovered = discover_domain_dirs(root)',
            'pack = resolve_domain_pack(domain_id, domains_root=root)',
            'assert pack.domain_id == domain_id',
            'print(json.dumps({"ok": True, "discovered": sorted(discovered.keys()), "domainId": pack.domain_id}))',
          ].join('\n'),
          tmpDomainsRoot,
          domainId,
        ],
        { cwd: REPO_ROOT, env: buildPythonEnv(), encoding: 'utf-8' },
      );
      if (pyDiscoveryProc.status !== 0) {
        throw new Error(
          `Python auto-discovery drill failed: ${(pyDiscoveryProc.stderr || pyDiscoveryProc.stdout || '').trim()}`,
        );
      }
      const pyDiscovery = JSON.parse(pyDiscoveryProc.stdout.trim());
      pipelineDiscovered = Boolean(pyDiscovery.ok);
    }
    if (!webDiscovered || !apiDiscovered || (!minimal && !pipelineDiscovered)) {
      throw new Error(
        `Auto-discovery drill failed: web=${webDiscovered}, api=${apiDiscovered}, py=${pipelineDiscovered}`,
      );
    }
    autoDiscovery = {
      ok: true,
      web: webDiscovered,
      api: apiDiscovered,
      pipeline: minimal ? false : pipelineDiscovered,
      pipelineSkipped: minimal,
      manualEditsRequired: scaffoldResult.registration.manualEditsRequired,
    };
    steps.push({ step: 'auto_discovery', ok: true });

    if (!minimal) {
      etl = runPythonEtlDrill(domainDir, lakeRoot, domainId);
      steps.push({ step: 'python_etl_pipeline', ok: etl.ok });
    } else {
      etl = { ok: true, skipped: true, reason: 'non_bi_zero_parquet_oltp_app' };
      steps.push({ step: 'zero_parquet_non_bi_mode', ok: true });
    }

    if (verifyWebBuild) {
      webBuild = runIsolatedWebBuildVerification(tmpRoot, domainId);
      steps.push({ step: 'isolated_web_build_bundle_hygiene', ok: webBuild.ok });
    }

    const serverAndWeb = await runHttpMcpAndWebDrill(domainDir, lakeRoot, tokens, { minimal });
    api = serverAndWeb.api;
    web = serverAndWeb.web;
    steps.push({ step: 'isolated_platform_server_http_mcp', ok: api.ok });
    steps.push({ step: 'isolated_app_shell_ssr', ok: web.ok });

    parquetFileCount = countParquetFiles(tmpRoot);
    if (minimal && parquetFileCount !== 0) {
      throw new Error(`Expected 0 Parquet files in non-BI drill, found ${parquetFileCount}`);
    }
  } finally {
    if (!keepTemp) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  const cleanedUp = !keepTemp && !existsSync(tmpRoot);
  return {
    ok: true,
    domainId,
    minimal,
    mode: minimal ? 'oltp-starter' : 'with-analytics',
    totalLines,
    tempDir: tmpRoot,
    cleanedUp,
    parquetFileCount,
    steps,
    boundaries,
    spi,
    autoDiscovery,
    etl,
    webBuild,
    api,
    web,
  };
}

export async function runWritableCrmDemoDrill(options = {}) {
  return runDomainSwitchDrill({
    ...options,
    minimal: true,
    domainId: options.domainId ?? 'crm-demo',
    displayZh: options.displayZh ?? '可写客户关系演示',
    displayEn: options.displayEn ?? 'Writable CRM Demo',
    verifyWebBuild: options.verifyWebBuild ?? true,
  });
}

function parseCliArgs(argv) {
  const args = {
    domainId: undefined,
    displayZh: undefined,
    displayEn: undefined,
    targetDir: undefined,
    repoRoot: undefined,
    minimal: undefined,
    withAnalytics: false,
    crmDemo: false,
    verifyWebBuild: undefined,
    wireWorkspace: true,
    dryRun: false,
    drill: false,
    keepTemp: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      continue;
    }
    if (token === '--help' || token === '-h') {
      args.help = true;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--minimal') {
      args.minimal = true;
    } else if (token === '--with-analytics') {
      args.withAnalytics = true;
    } else if (token === '--crm-demo') {
      args.crmDemo = true;
      args.minimal = true;
      args.drill = true;
    } else if (token === '--verify-web-build') {
      args.verifyWebBuild = true;
    } else if (token === '--skip-web-build') {
      args.verifyWebBuild = false;
    } else if (token === '--no-wire') {
      args.wireWorkspace = false;
    } else if (token === '--drill') {
      args.drill = true;
    } else if (token === '--keep-temp') {
      args.keepTemp = true;
    } else if (token === '--json') {
      args.json = true;
    } else if (token === '--domain-id' || token === '--id') {
      const val = argv[++i];
      if (val === undefined) {
        throw new Error(`${token} requires a value`);
      }
      args.domainId = val;
    } else if (token === '--display-zh' || token === '--name') {
      const val = argv[++i];
      if (val === undefined) {
        throw new Error(`${token} requires a value`);
      }
      args.displayZh = val;
    } else if (token === '--display-en' || token === '--name-en') {
      const val = argv[++i];
      if (val === undefined) {
        throw new Error(`${token} requires a value`);
      }
      args.displayEn = val;
    } else if (token === '--target-dir') {
      const val = argv[++i];
      if (val === undefined) {
        throw new Error('--target-dir requires a value');
      }
      args.targetDir = val;
    } else if (token === '--repo-root') {
      const val = argv[++i];
      if (val === undefined) {
        throw new Error('--repo-root requires a value');
      }
      args.repoRoot = val;
    } else {
      throw new Error(`Unknown CLI argument: ${token}`);
    }
  }

  if (args.minimal === true && args.withAnalytics === true) {
    throw new Error('Cannot combine --minimal and --with-analytics');
  }
  args.minimal = args.minimal !== undefined ? args.minimal : !args.withAnalytics;

  return args;
}

function printUsage(json) {
  const usage = {
    usage:
      'bun scripts/scaffold-domain.mjs (--domain-id <slug> | --drill [--with-analytics | --minimal | --crm-demo] [--domain-id <slug>]) [--display-zh <text>] [--display-en <text>] [--target-dir <dir>] [--repo-root <dir>] [--with-analytics | --minimal] [--verify-web-build | --skip-web-build] [--no-wire] [--dry-run] [--keep-temp] [--json]',
    flags: [
      '--domain-id, --id <slug>    Domain slug matching /^[a-z][a-z0-9-]{1,31}$/ (defaults to "crm-demo", or "ops-tickets" under --with-analytics)',
      '--display-zh, --name <text> Chinese display name (defaults to "<PascalName> 业务域")',
      '--display-en, --name-en <t> English display name (defaults to "<PascalName> Operations")',
      '--target-dir <dir>          Target output directory (defaults to domains/<domainId>)',
      '--repo-root <dir>           Repository root for workspace registration wiring (defaults to current repo)',
      '--with-analytics            Generate full lakehouse/ETL domain from domains/_template (DuckDB + Python ETL + Parquet slices)',
      '--minimal                   Backward-compatible alias for the default oltp-starter mode (<1,000 LOC, zero ETL/Parquet, defineDomainEntity + typedRoute + usePlatformInbox + InteractiveDataEngine)',
      '--crm-demo                  Shortcut for --drill --domain-id crm-demo (full E2E oltp-starter CRM drill + Vite bundle hygiene check)',
      '--verify-web-build          Force VITE_BI_DOMAIN=<id> pnpm run build:web bundle hygiene check during --drill (default true for oltp-starter)',
      '--skip-web-build            Skip VITE_BI_DOMAIN=<id> pnpm run build:web check during --drill',
      '--no-wire                   Skip wiring @local-bi/domain-<id> workspace dependency into apps/*/package.json',
      '--dry-run                   Plan manifest, tokens, and registration with zero filesystem writes',
      '--drill                     Run end-to-end isolated domain-switch & writable app drill in a temp directory',
      '--keep-temp                 Preserve temp drill directory (only with --drill)',
      '--json                      Emit structured JSON output',
      '--help, -h                  Show usage and exit 0',
    ],
  };
  if (json) {
    console.log(JSON.stringify(usage, null, 2));
  } else {
    console.log(`${usage.usage}\n\n${usage.flags.join('\n')}`);
  }
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printUsage(args.json);
    process.exit(0);
  }

  if (args.drill) {
    if (typeof globalThis.Bun === 'undefined' && process.env.SCAFFOLD_BUN_REEXEC !== '1') {
      const reexec = spawnSync('bun', [__filename, ...process.argv.slice(2)], {
        cwd: process.cwd(),
        env: { ...process.env, SCAFFOLD_BUN_REEXEC: '1' },
        stdio: 'inherit',
      });
      if (reexec.error) {
        throw new Error(
          `--drill requires Bun runtime for TypeScript/JSX execution (failed to spawn bun: ${reexec.error.message})`,
        );
      }
      process.exit(reexec.status ?? 1);
    }
    const drillResult = args.crmDemo
      ? await runWritableCrmDemoDrill({
          domainId: args.domainId,
          displayZh: args.displayZh,
          displayEn: args.displayEn,
          verifyWebBuild: args.verifyWebBuild,
          keepTemp: args.keepTemp,
        })
      : await runDomainSwitchDrill({
          domainId: args.domainId,
          displayZh: args.displayZh,
          displayEn: args.displayEn,
          minimal: args.minimal,
          withAnalytics: args.withAnalytics,
          verifyWebBuild: args.verifyWebBuild,
          keepTemp: args.keepTemp,
        });
    if (args.json) {
      console.log(JSON.stringify(drillResult, null, 2));
    } else {
      console.log(
        `[PASS] Domain-Switch Isolation Drill (${drillResult.domainId}, mode=${drillResult.mode}) — ` +
          `${drillResult.steps.length} steps passed, cleanedUp=${drillResult.cleanedUp}`,
      );
    }
    process.exit(0);
  }

  if (args.domainId === undefined) {
    throw new Error('--domain-id <slug> is required unless --drill is set');
  }

  const scaffoldResult = scaffoldDomain({
    domainId: args.domainId,
    displayZh: args.displayZh,
    displayEn: args.displayEn,
    targetDir: args.targetDir,
    repoRoot: args.repoRoot,
    minimal: args.minimal,
    withAnalytics: args.withAnalytics,
    wireWorkspace: args.wireWorkspace,
    dryRun: args.dryRun,
  });

  if (args.json) {
    console.log(JSON.stringify(scaffoldResult, null, 2));
  } else {
    const modeLabel = scaffoldResult.dryRun ? 'DRY-RUN' : 'CREATED';
    console.log(
      `[${modeLabel}] ${scaffoldResult.domainId} (${scaffoldResult.mode}, ${scaffoldResult.totalLines} LOC) -> ${scaffoldResult.targetDir} (${scaffoldResult.fileCount} files)`,
    );
  }
  process.exit(0);
}

const isCliEntrypoint =
  typeof import.meta.main === 'boolean'
    ? import.meta.main
    : Boolean(process.argv[1] && path.resolve(process.argv[1]) === __filename);

if (isCliEntrypoint) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    if (process.argv.includes('--json')) {
      console.error(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(`SCAFFOLD ERROR: ${message}`);
    }
    process.exit(1);
  });
}
