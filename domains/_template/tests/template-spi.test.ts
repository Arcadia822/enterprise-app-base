import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createCatalogOrgHierarchyMatcher,
  resolveBrandName,
  validateApiDomainExtension,
  validateDomainManifest,
  type BiDomainPlugin,
  type BiShellRuntimeContext,
  type CerbosPrincipal,
  type DomainMcpToolDef,
  type McpSliceQueryOptions,
  type McpToolExecutionContext,
} from '@local-bi/contracts';
import {
  TEMPLATE_PERMISSIONS_CATALOG,
  TEMPLATE_SAMPLE_DEPARTMENTS,
  TEMPLATE_SLICES,
  TEMPLATE_WHITELISTS,
} from '../contracts/index.ts';
import {
  InMemoryOrgDirectoryStore,
  LocalCerbosPolicyEngine,
  TwoLayerAuthorizer,
  V3PermissionsPdp,
  createMcpToolRegistry,
  executeMcpTool,
  type PlatformSession,
} from '../../../packages/platform-core/src/index.ts';
import { templateApiExtension } from '../api/index.ts';
import { TEMPLATE_MCP_TOOLS } from '../api/mcp-tools.ts';
import { TEMPLATE_CERBOS_BUNDLE } from '../policies/index.ts';
import {
  TEMPLATE_ANALYTICS_VIEWS,
  TEMPLATE_VIEW_SCHEMAS,
  buildTemplateDetailQuery,
  buildTemplateSummaryQuery,
} from '../web/analytics/template-schemas.ts';

async function loadTemplateWebRuntime() {
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  if (!globalThis.document) {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: { createElement: () => ({}) },
    });
  }
  try {
    const [webMod, appShellMod] = await Promise.all([
      import('../web/index.tsx'),
      import('@local-bi/app-shell/shell'),
    ]);
    return {
      templateWebPlugin: webMod.templateWebPlugin as BiDomainPlugin,
      AppShellHost: appShellMod.AppShellHost,
    };
  } finally {
    if (prevDoc) {
      Object.defineProperty(globalThis, 'document', prevDoc);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  }
}

function buildPrincipal(
  overrides: {
    readonly id?: string;
    readonly roles?: CerbosPrincipal['roles'];
    readonly attr?: Partial<CerbosPrincipal['attr']>;
  } = {},
): CerbosPrincipal {
  return {
    id: overrides.id ?? 'usr_synth_analyst',
    roles: overrides.roles ?? ['platform_user'],
    attr: {
      status: 'active',
      env: 'dev',
      is_synthetic: true,
      primary_dept_id: 'DEPT_NORTH',
      dept_ids: ['DEPT_NORTH'],
      ancestor_dept_ids: ['dept_root', 'DEPT_NORTH'],
      allowed_dept_ids: ['DEPT_NORTH'],
      allowed_agg_dept_ids: ['DEPT_NORTH'],
      allowed_menus: ['overview', 'records', 'analytics'],
      delegated_user_ids: [],
      allowed_project_ids: [],
      allow_detail_drilldown: true,
      perm_version: 1,
      security_epoch: 1,
      custom: {},
      ...overrides.attr,
    },
  };
}

function getTool(name: string): DomainMcpToolDef {
  const tool = (templateApiExtension.mcpTools ?? []).find((item) => item.name === name);
  assert.ok(tool, `Expected tool ${name} to be registered`);
  return tool;
}

const SAMPLE_SUMMARY_CUBE: readonly Record<string, unknown>[] = [
  {
    biz_month: '2026-12',
    dept: 'DEPT_NORTH',
    attribution_dept: 'DEPT_NORTH',
    record_count: 10,
    metric_total: 2605.0,
    is_synthetic: true,
  },
  {
    biz_month: '2026-12',
    dept: 'DEPT_SOUTH',
    attribution_dept: 'DEPT_SOUTH',
    record_count: 10,
    metric_total: 2855.0,
    is_synthetic: true,
  },
  {
    biz_month: '2026-12',
    dept: 'DEPT_NORTH',
    attribution_dept: 'DEPT_NORTH',
    record_count: 1,
    metric_total: 9999.0,
    is_synthetic: false,
  },
];

const SAMPLE_ROW_DETAIL: readonly Record<string, unknown>[] = [
  {
    source_id: 'TPL-001',
    attribution_dept: 'DEPT_NORTH',
    category: 'OPS',
    status: 'OPEN',
    biz_date: '2026-12-01',
    biz_month: '2026-12',
    metric_value: 35.5,
    owner_name: 'Synth Operator 01',
    is_synthetic: true,
  },
  {
    source_id: 'TPL-002',
    attribution_dept: 'DEPT_SOUTH',
    category: 'SUPPORT',
    status: 'CLOSED',
    biz_date: '2026-12-02',
    biz_month: '2026-12',
    metric_value: 60.5,
    owner_name: 'Synth Operator 02',
    is_synthetic: true,
  },
  {
    source_id: 'TPL-REAL-999',
    attribution_dept: 'DEPT_NORTH',
    category: 'OPS',
    status: 'OPEN',
    biz_date: '2026-12-03',
    biz_month: '2026-12',
    metric_value: 999.0,
    owner_name: 'Non-Synthetic Row',
    is_synthetic: false,
  },
];

function createMcpContext(
  principal: CerbosPrincipal,
  maxRows = 50,
): McpToolExecutionContext {
  const datasets: Record<string, readonly Record<string, unknown>[]> = {
    summary_cube: SAMPLE_SUMMARY_CUBE,
    row_detail: SAMPLE_ROW_DETAIL,
  };
  return {
    domainId: 'template-demo',
    dataVersion: 'v-tpl-test',
    principal,
    whereSql: '1 = 1',
    whereParams: [],
    maxRows,
    readSliceRows(sliceName: string, options?: McpSliceQueryOptions) {
      const rows = datasets[sliceName] ?? [];
      const offset = options?.offset ?? 0;
      const limit = options?.limit ?? maxRows;
      return rows.slice(offset, offset + limit);
    },
  };
}

function createRuntimeContext(
  plugin: BiDomainPlugin,
  overrides: Partial<BiShellRuntimeContext> = {},
): BiShellRuntimeContext {
  const noop = () => undefined;
  return {
    plugin,
    authEnabled: true,
    authPhase: 'authenticated',
    user: {
      userId: 'usr_synth_analyst',
      displayName: 'Alex Chen',
      departmentId: 'DEPT_NORTH',
      departmentName: 'North Operations',
      ancestorDeptIds: ['dept_root', 'DEPT_NORTH'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: true,
      externalProvider: 'mock',
      externalSubjectId: 'synth-analyst',
    },
    session: null,
    providers: {
      ok: true,
      activeProvider: 'mock',
      supportsMockLogin: true,
      mockPersonas: [],
    },
    loadingProviders: false,
    providersError: null,
    notice: null,
    signingOut: false,
    locale: 'en',
    setLocale: noop,
    toggleLocale: noop,
    privacyMask: false,
    setPrivacyMask: noop,
    togglePrivacyMask: noop,
    retryProviders: noop,
    loginWithProvider: noop,
    logout: async () => undefined,
    getAccessToken: () => null,
    storage: {
      get: () => null,
      set: noop,
      remove: noop,
    },
    ...overrides,
  };
}

describe('domains/_template SPI, policies, MCP tools, and analytics bridge', () => {
  test('Intent: manifest, contracts, and sample departments satisfy SPI 1.0 without legacy domain vocabulary', () => {
    const manifestPath = resolve(import.meta.dirname, '../domain.manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;

    assert.equal(manifest.domainId, 'template-demo');
    assert.equal(manifest.status, 'template');
    assert.equal(manifest.spiVersion, '1.0');
    assert.equal(manifest.defaultRoute, 'overview');
    assert.deepEqual(manifest.slices, ['summary_cube', 'row_detail']);

    assert.deepEqual(TEMPLATE_SAMPLE_DEPARTMENTS, ['DEPT_NORTH', 'DEPT_SOUTH']);
    assert.equal(TEMPLATE_SLICES.length, 2);
    assert.equal(TEMPLATE_SLICES[0]?.name, 'summary_cube');
    assert.equal(TEMPLATE_SLICES[0]?.layer, 'layer1_summary');
    assert.equal(TEMPLATE_SLICES[1]?.name, 'row_detail');
    assert.equal(TEMPLATE_SLICES[1]?.layer, 'layer2_row');
    assert.equal(TEMPLATE_SLICES[1]?.maxRowsHardLimit, 1000);
    assert.equal(TEMPLATE_WHITELISTS.ledger_row?.owner_dept_id?.col, 'attribution_dept');
    assert.equal(TEMPLATE_WHITELISTS.ledger_row?.record_id?.col, 'source_id');
    assert.equal(TEMPLATE_WHITELISTS.ledger_row?.metric_value?.duckdbType, 'DOUBLE');
  });

  test('Intent: Cerbos two-layer policy bundle enforces active status, is_synthetic, drilldown, and department scope', async () => {
    assert.equal(TEMPLATE_CERBOS_BUNDLE.domainId, 'template-demo');
    assert.deepEqual(TEMPLATE_CERBOS_BUNDLE.defaultMenus, ['overview', 'records', 'analytics']);

    const engine = new LocalCerbosPolicyEngine(TEMPLATE_CERBOS_BUNDLE.policies);
    const authorizer = new TwoLayerAuthorizer(engine);

    const adminAuthz = await authorizer.evaluateManifestAuthz(
      buildPrincipal({ id: 'usr_synth_admin', roles: ['platform_admin'], attr: { allowed_dept_ids: ['*'] } }),
      TEMPLATE_SLICES,
      TEMPLATE_WHITELISTS,
      TEMPLATE_CERBOS_BUNDLE.defaultMenus,
    );
    assert.equal(adminAuthz.layer1.canDrilldownFromBoard, true);
    assert.equal(adminAuthz.layer2.ledger_row?.allowed, true);
    assert.match(adminAuthz.layer2.ledger_row?.sql ?? '', /is_synthetic/);

    const scopedUserAuthz = await authorizer.evaluateManifestAuthz(
      buildPrincipal({ attr: { allow_detail_drilldown: true, allowed_dept_ids: ['DEPT_NORTH'] } }),
      TEMPLATE_SLICES,
      TEMPLATE_WHITELISTS,
      TEMPLATE_CERBOS_BUNDLE.defaultMenus,
    );
    assert.equal(scopedUserAuthz.layer1.canDrilldownFromBoard, true);
    assert.equal(scopedUserAuthz.layer2.ledger_row?.allowed, true);
    assert.match(scopedUserAuthz.layer2.ledger_row?.sql ?? '', /attribution_dept/);

    const viewerAuthz = await authorizer.evaluateManifestAuthz(
      buildPrincipal({
        id: 'usr_synth_viewer',
        attr: { allow_detail_drilldown: false, allowed_dept_ids: [] },
      }),
      TEMPLATE_SLICES,
      TEMPLATE_WHITELISTS,
      TEMPLATE_CERBOS_BUNDLE.defaultMenus,
    );
    assert.equal(viewerAuthz.layer1.canDrilldownFromBoard, false);
    assert.equal(viewerAuthz.layer2.ledger_row?.allowed, false);
    assert.equal(viewerAuthz.layer2.ledger_row?.sql, '1 = 0');
    assert.equal(
      viewerAuthz.slices.find((s) => s.name === 'summary_cube')?.allowed,
      true,
    );

    const inactiveAuthz = await authorizer.evaluateManifestAuthz(
      buildPrincipal({ attr: { status: 'inactive' } }),
      TEMPLATE_SLICES,
      TEMPLATE_WHITELISTS,
      TEMPLATE_CERBOS_BUNDLE.defaultMenus,
    );
    assert.equal(inactiveAuthz.layer1.canDrilldownFromBoard, false);
    assert.equal(inactiveAuthz.layer2.ledger_row?.allowed, false);
  });

  test('Intent: TEMPLATE_MCP_TOOLS register read-only + writable tools and enforce RBAC/RLS/synthetic isolation', async () => {
    const registry = createMcpToolRegistry(templateApiExtension);
    assert.equal(registry.list().length, 15);
    assert.equal(registry.list().filter((t) => t.tier === 'starter').length, 10);
    assert.equal(registry.list().filter((t) => t.tier === 'domain').length, 5);
    assert.equal(TEMPLATE_MCP_TOOLS.length, 5);
    assert.equal(templateApiExtension.filterRowsByDataSourcePermissions, undefined);
    assert.equal(templateApiExtension.compileDataSourcePermissionsWhere, undefined);
    assert.equal(typeof templateApiExtension.registerRoutes, 'function');

    const readOnlyTools = TEMPLATE_MCP_TOOLS.filter((t) => t.readOnly === true);
    const writableTools = TEMPLATE_MCP_TOOLS.filter((t) => t.readOnly === false);
    assert.equal(readOnlyTools.length, 2);
    assert.equal(writableTools.length, 3);
    for (const tool of TEMPLATE_MCP_TOOLS) {
      const desc = Object.getOwnPropertyDescriptor(tool, 'readOnly');
      assert.equal(typeof desc?.value, 'boolean');
    }
    for (const tool of writableTools) {
      assert.equal(tool.dataSourceKey, 'work_items');
      assert.ok(tool.requiredAction && tool.requiredAction !== 'read');
      assert.equal(typeof tool.execute, 'function');
    }

    const summaryTool = getTool('query_template_summary');
    const summaryRes = (await summaryTool.execute?.(
      { limit: 99 },
      createMcpContext(
        buildPrincipal({ attr: { allowed_agg_dept_ids: ['DEPT_NORTH'] } }),
        1,
      ),
    )) as { rows: Record<string, unknown>[]; totalRows: number };
    assert.equal(summaryRes.totalRows, 1);
    assert.equal(summaryRes.rows.length, 1);
    assert.equal(summaryRes.rows[0]?.attribution_dept, 'DEPT_NORTH');
    assert.equal(summaryRes.rows[0]?.is_synthetic, true);

    const listTool = getTool('list_template_records');
    const listScoped = (await listTool.execute?.(
      { category: 'OPS', status: 'OPEN' },
      createMcpContext(
        buildPrincipal({ attr: { allow_detail_drilldown: true, allowed_dept_ids: ['DEPT_NORTH'] } }),
      ),
    )) as { records: Record<string, unknown>[]; totalCount: number };
    assert.equal(listScoped.totalCount, 1);
    assert.equal(listScoped.records[0]?.source_id, 'TPL-001');

    const listDeniedViewer = (await listTool.execute?.(
      {},
      createMcpContext(
        buildPrincipal({ attr: { allow_detail_drilldown: false, allowed_dept_ids: ['DEPT_NORTH'] } }),
      ),
    )) as { records: Record<string, unknown>[]; totalCount: number };
    assert.equal(listDeniedViewer.totalCount, 0);
    assert.equal(listDeniedViewer.records.length, 0);

    const enrichedAnalyst = templateApiExtension.enrichPrincipal?.(
      buildPrincipal({ id: 'usr_synth_analyst', attr: { allowed_dept_ids: [] } }),
    );
    assert.deepEqual(enrichedAnalyst?.attr.allowed_dept_ids, ['DEPT_NORTH', 'dept_analytics']);

    const enrichedRestrictedUser = templateApiExtension.enrichPrincipal?.(
      buildPrincipal({
        id: 'usr_custom_restricted',
        attr: {
          allowed_agg_dept_ids: [],
          custom: { allowedAggDeptIds: [] },
        },
      }),
    );
    assert.deepEqual(enrichedRestrictedUser?.attr.allowed_agg_dept_ids, []);

    let adminDeniedReads = 0;
    const adminDeniedCtx: McpToolExecutionContext = {
      ...createMcpContext(
        buildPrincipal({
          id: 'usr_synth_admin',
          roles: ['platform_admin'],
          attr: { allow_detail_drilldown: false, allowed_dept_ids: [] },
        }),
      ),
      readSliceRows() {
        adminDeniedReads += 1;
        return SAMPLE_ROW_DETAIL;
      },
    };
    const listAdminDenied = (await listTool.execute?.({}, adminDeniedCtx)) as {
      records: Record<string, unknown>[];
      totalCount: number;
    };
    assert.equal(listAdminDenied.totalCount, 0);
    assert.equal(listAdminDenied.records.length, 0);
    assert.equal(adminDeniedReads, 0);

    let inactiveReads = 0;
    const inactiveCtx: McpToolExecutionContext = {
      ...createMcpContext(buildPrincipal({ attr: { status: 'inactive' } })),
      readSliceRows() {
        inactiveReads += 1;
        return SAMPLE_SUMMARY_CUBE;
      },
    };
    const summaryInactive = (await summaryTool.execute?.({}, inactiveCtx)) as {
      rows: Record<string, unknown>[];
      totalRows: number;
    };
    assert.equal(summaryInactive.totalRows, 0);
    assert.equal(inactiveReads, 0);

    const missingFlagCtx: McpToolExecutionContext = {
      ...createMcpContext(
        buildPrincipal({ attr: { allowed_agg_dept_ids: ['DEPT_NORTH', ''] } }),
      ),
      readSliceRows(sliceName) {
        if (sliceName === 'summary_cube') {
          return [
            { biz_month: '2026-12', attribution_dept: 'DEPT_NORTH', record_count: 1, metric_total: 10 },
            { biz_month: '2026-12', attribution_dept: '', record_count: 1, metric_total: 20, is_synthetic: true },
            { biz_month: '2026-12', attribution_dept: 'DEPT_NORTH', record_count: 2, metric_total: 30, is_synthetic: true },
          ];
        }
        return [
          { source_id: 'TPL-OMIT', attribution_dept: 'DEPT_NORTH', category: 'OPS', status: 'OPEN' },
          { source_id: 'TPL-OK', attribution_dept: 'DEPT_NORTH', category: 'OPS', status: 'OPEN', is_synthetic: true },
        ];
      },
    };
    const summaryOmitted = (await summaryTool.execute?.({}, missingFlagCtx)) as {
      rows: Record<string, unknown>[];
      totalRows: number;
    };
    assert.equal(summaryOmitted.totalRows, 1);
    assert.equal(summaryOmitted.rows[0]?.metric_total, 30);

    const listOmitted = (await listTool.execute?.({}, missingFlagCtx)) as {
      records: Record<string, unknown>[];
      totalCount: number;
    };
    assert.equal(listOmitted.totalCount, 1);
    assert.equal(listOmitted.records[0]?.source_id, 'TPL-OK');
  });

  test('Intent: DuckDB-WASM query compiler bridge and declarative @local-bi/app-shell mount respect auth gates, CRUD, permissions, and privacy mask', async () => {
    const { templateWebPlugin, AppShellHost } = await loadTemplateWebRuntime();
    assert.equal(TEMPLATE_ANALYTICS_VIEWS.summaryCube, 'summary_cube');
    assert.equal(TEMPLATE_ANALYTICS_VIEWS.rowDetail, 'row_detail');
    assert.ok(TEMPLATE_VIEW_SCHEMAS.row_detail?.metric_value?.duckdbType === 'DOUBLE');

    const summaryQuery = buildTemplateSummaryQuery({
      dept: 'DEPT_NORTH',
      cerbosWhere: { allowed: true, sql: 'is_synthetic = $1', params: [true] },
    });
    assert.equal(summaryQuery.allowed, true);
    assert.match(summaryQuery.sql, /FROM "summary_cube"/);
    assert.deepEqual(summaryQuery.params, [true, 'DEPT_NORTH']);

    const detailQuery = buildTemplateDetailQuery({
      searchRaw: 'dept:DEPT_NORTH status:OPEN',
      limit: 25,
    });
    assert.equal(detailQuery.allowed, true);
    assert.match(detailQuery.sql, /FROM "row_detail"/);
    assert.match(detailQuery.sql, /LIMIT 25/);
    assert.deepEqual(detailQuery.params, ['DEPT_NORTH', 'OPEN']);

    assert.equal(templateWebPlugin.domainId, 'template-demo');
    assert.equal(templateWebPlugin.storagePrefix, 'template_demo_bi');
    assert.equal(templateWebPlugin.renderApp, undefined, 'Must mount declaratively via shell, zero renderApp bypass');
    assert.equal(templateWebPlugin.shell?.supportsMcpWrite, true);
    assert.equal(typeof templateWebPlugin.shell?.useNotifications, 'function');
    assert.equal(templateWebPlugin.navigation.items.length, 3);
    assert.equal(
      templateWebPlugin.navigation.items.some((item) => item.id === 'permissions'),
      false,
      'Must not duplicate built-in AppShell permissions sidebar entry',
    );
    assert.deepEqual(
      templateWebPlugin.shell?.routes?.map((r) => r.id),
      ['overview', 'records', 'permissions', 'analytics'],
    );
    assert.equal(templateWebPlugin.i18n?.formatEnumLabel('status', 'OPEN', 'zh'), '处理中');

    const checkingHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: templateWebPlugin,
        runtime: createRuntimeContext(templateWebPlugin, { authPhase: 'checking' }),
      }),
    );
    assert.match(checkingHtml, /Verifying session/);

    const loginHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: templateWebPlugin,
        runtime: createRuntimeContext(templateWebPlugin, { authPhase: 'unauthenticated' }),
      }),
    );
    assert.equal(loginHtml.includes(resolveBrandName(templateWebPlugin.brand.name, 'zh')), true);

    const overviewHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: templateWebPlugin,
        runtime: createRuntimeContext(templateWebPlugin, { privacyMask: false }),
      }),
    );
    assert.match(overviewHtml, /template-overview-page/);
    assert.match(overviewHtml, /template-demo/);

    const recordsRoute = templateWebPlugin.shell?.routes?.find((r) => r.id === 'records');
    assert.ok(recordsRoute, 'Expected declarative records route');
    const unmaskedRecordsHtml = renderToStaticMarkup(
      recordsRoute.render({
        runtime: createRuntimeContext(templateWebPlugin, { privacyMask: false }),
        routeId: 'records',
        pathname: '/records',
        search: '',
        navigate: () => undefined,
      }) as React.ReactElement,
    );
    assert.match(unmaskedRecordsHtml, /template-records-page/);
    assert.match(unmaskedRecordsHtml, /Synth Analyst/);
    assert.match(unmaskedRecordsHtml, /120\.50/);

    const maskedRecordsHtml = renderToStaticMarkup(
      recordsRoute.render({
        runtime: createRuntimeContext(templateWebPlugin, { privacyMask: true }),
        routeId: 'records',
        pathname: '/records',
        search: '',
        navigate: () => undefined,
      }) as React.ReactElement,
    );
    assert.doesNotMatch(maskedRecordsHtml, /Synth Analyst/);
    assert.doesNotMatch(maskedRecordsHtml, /120\.50/);
  });

  test('Intent: _template domain.manifest.json warmup tiers and TEMPLATE_SLICES pass SPI validation cleanly', () => {
    const manifestPath = resolve(import.meta.dirname, '../domain.manifest.json');
    const manifestText = readFileSync(manifestPath, 'utf-8');
    const manifest = JSON.parse(manifestText) as {
      domainId: string;
      slices: string[];
      warmup?: {
        schemaVersion: number;
        defaultConcurrency?: number;
        defaultRetryAttempts?: number;
        tiers: Array<{
          slice: string;
          tier: number;
          priority: number;
          artifact?: string;
          edgeCacheable?: boolean;
          formats?: string[];
        }>;
      };
    };

    const manifestRes = validateDomainManifest(manifest);
    assert.equal(manifestRes.ok, true, JSON.stringify(manifestRes.issues));
    const extRes = validateApiDomainExtension(templateApiExtension, manifest as never);
    assert.equal(extRes.ok, true, JSON.stringify(extRes.issues));

    assert.ok(manifest.warmup, 'Expected warmup section in template domain.manifest.json');
    assert.equal(manifest.warmup.schemaVersion, 1);
    const tierBySlice = new Map(manifest.warmup.tiers.map((t) => [t.slice, t]));
    assert.equal(tierBySlice.get('summary_cube')?.tier, 1);
    assert.equal(tierBySlice.get('summary_cube')?.edgeCacheable, true);
    assert.equal(tierBySlice.get('row_detail')?.tier, 3);
    assert.equal(tierBySlice.get('row_detail')?.edgeCacheable, false);

    for (const sliceDesc of TEMPLATE_SLICES) {
      const tier = tierBySlice.get(sliceDesc.name);
      assert.ok(tier, `Missing warmup tier for template slice ${sliceDesc.name}`);
      assert.equal(sliceDesc.warmupTier, tier.tier);
      assert.equal(sliceDesc.warmupPriority, tier.priority);
      assert.equal(sliceDesc.edgeCacheable, tier.edgeCacheable);
    }

    assert.doesNotMatch(manifestText, /monthly_cube|project_board|calendar_milestones/);
  });

  test('Intent: TEMPLATE_PERMISSIONS_CATALOG proves domain-agnostic V3 extensibility (CRUD actions, 4-level org tree, Custom Header bindings, pure table variableKeys: [])', () => {
    const manifestPath = resolve(import.meta.dirname, '../domain.manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));

    assert.equal(templateApiExtension.permissionsCatalog, TEMPLATE_PERMISSIONS_CATALOG);
    const extRes = validateApiDomainExtension(templateApiExtension, manifest);
    assert.equal(extRes.ok, true, JSON.stringify(extRes.issues));

    assert.equal(TEMPLATE_PERMISSIONS_CATALOG.defaultLandingRoute, 'overview');
    assert.equal(TEMPLATE_PERMISSIONS_CATALOG.capabilities?.readOnly, false);
    assert.deepEqual(TEMPLATE_PERMISSIONS_CATALOG.capabilities?.supportedActions, [
      'read',
      'create',
      'update',
      'delete',
    ]);
    assert.deepEqual(TEMPLATE_PERMISSIONS_CATALOG.defaultDataSourceActions, ['read']);

    const workItems = TEMPLATE_PERMISSIONS_CATALOG.dataSources.find((ds) => ds.key === 'work_items');
    assert.ok(workItems, 'Expected work_items data source in TEMPLATE_PERMISSIONS_CATALOG');
    assert.deepEqual(workItems.supportedActions, ['read', 'create', 'update', 'delete']);
    assert.deepEqual(workItems.targetKinds, ['ledger_row']);
    assert.deepEqual(workItems.sliceNames, ['summary_cube', 'row_detail']);

    const orgField = workItems.fields?.find((f) => f.key === 'org_unit');
    assert.equal(orgField?.type, 'org_hierarchy');
    assert.deepEqual(orgField?.supportedOrgTreeModes, [
      'exact',
      'self_and_descendants',
      'self_and_ancestors',
      'ancestors_self_and_descendants',
    ]);
    const assigneeField = workItems.fields?.find((f) => f.key === 'assignee_id');
    assert.equal(assigneeField?.type, 'user_id');
    assert.ok(assigneeField?.operators?.includes('is_current_user'));

    const overviewPage = TEMPLATE_PERMISSIONS_CATALOG.pages.find((p) => p.id === 'overview');
    const recordsPage = TEMPLATE_PERMISSIONS_CATALOG.pages.find((p) => p.id === 'records');
    const analyticsPage = TEMPLATE_PERMISSIONS_CATALOG.pages.find((p) => p.id === 'analytics');

    assert.deepEqual(overviewPage?.variableKeys, ['org_unit', 'work_category']);
    assert.equal(overviewPage?.headerBindings?.length, 2);
    assert.equal(overviewPage?.headerBindings?.[0]?.slot, 'primary');
    assert.equal(overviewPage?.headerBindings?.[0]?.controlType, 'tree_select');
    assert.equal(overviewPage?.headerBindings?.[1]?.slot, 'secondary');
    assert.equal(overviewPage?.headerBindings?.[1]?.controlType, 'select');

    assert.equal(recordsPage?.supportsVariableFilter, false);
    assert.deepEqual(recordsPage?.variableKeys, []);
    assert.deepEqual(recordsPage?.headerBindings, []);

    assert.deepEqual(analyticsPage?.variableKeys, ['org_unit', 'assignee']);
    assert.equal(analyticsPage?.headerBindings?.length, 2);
    assert.equal(analyticsPage?.headerBindings?.[1]?.variableKey, 'assignee');
    assert.equal(analyticsPage?.headerBindings?.[1]?.controlType, 'user_picker');

    const orgVar = TEMPLATE_PERMISSIONS_CATALOG.variables?.find((v) => v.key === 'org_unit');
    assert.ok(orgVar, 'Expected org_unit variable');
    assert.deepEqual(orgVar.supportedOrgModes, [
      'self_and_descendants',
      'ancestors_self_and_descendants',
    ]);
    const maxLevel = Math.max(...(orgVar.nodes ?? []).map((n) => n.level));
    assert.ok(maxLevel >= 4, `Expected >= 4 org hierarchy levels, got ${maxLevel}`);

    const matcher = createCatalogOrgHierarchyMatcher(TEMPLATE_PERMISSIONS_CATALOG);
    const target = ['org_north_ops_t1'];

    assert.equal(matcher(['org_north_ops_t1'], target, 'in', 'exact'), true);
    assert.equal(matcher(['org_north_ops'], target, 'in', 'exact'), false);
    assert.equal(matcher(['org_north_ops_t1_pod_a'], target, 'in', 'exact'), false);
    assert.equal(matcher(['org_north_ops_t2'], target, 'in', 'exact'), false);

    assert.equal(matcher(['org_north_ops_t1'], target, 'org_subtree_of', 'self_and_descendants'), true);
    assert.equal(matcher(['org_north_ops_t1_pod_a'], target, 'org_subtree_of', 'self_and_descendants'), true);
    assert.equal(matcher(['org_north_ops_t1_pod_b'], target, 'org_subtree_of', 'self_and_descendants'), true);
    assert.equal(matcher(['org_north_ops'], target, 'org_subtree_of', 'self_and_descendants'), false);
    assert.equal(matcher(['org_north'], target, 'org_subtree_of', 'self_and_descendants'), false);
    assert.equal(matcher(['org_north_ops_t2'], target, 'org_subtree_of', 'self_and_descendants'), false);
    assert.equal(matcher(['org_south_support_desk_pod_a'], target, 'org_subtree_of', 'self_and_descendants'), false);

    assert.equal(matcher(['org_north_ops_t1'], target, 'org_subtree_of', 'self_and_ancestors'), true);
    assert.equal(matcher(['org_north_ops'], target, 'org_subtree_of', 'self_and_ancestors'), true);
    assert.equal(matcher(['org_north'], target, 'org_subtree_of', 'self_and_ancestors'), true);
    assert.equal(matcher(['DEPT_NORTH'], target, 'org_subtree_of', 'self_and_ancestors'), true);
    assert.equal(matcher(['org_north_ops_t1_pod_a'], target, 'org_subtree_of', 'self_and_ancestors'), false);
    assert.equal(matcher(['org_north_ops_t2'], target, 'org_subtree_of', 'self_and_ancestors'), false);
    assert.equal(matcher(['org_south'], target, 'org_subtree_of', 'self_and_ancestors'), false);

    assert.equal(matcher(['org_north'], target, 'org_subtree_of', 'ancestors_self_and_descendants'), true);
    assert.equal(matcher(['org_north_ops'], target, 'org_subtree_of', 'ancestors_self_and_descendants'), true);
    assert.equal(matcher(['org_north_ops_t1'], target, 'org_subtree_of', 'ancestors_self_and_descendants'), true);
    assert.equal(matcher(['org_north_ops_t1_pod_a'], target, 'org_subtree_of', 'ancestors_self_and_descendants'), true);
    assert.equal(matcher(['org_north_ops_t2'], target, 'org_subtree_of', 'ancestors_self_and_descendants'), false);
    assert.equal(matcher(['org_south'], target, 'org_subtree_of', 'ancestors_self_and_descendants'), false);
    assert.equal(
      matcher(['org_south_support_desk_pod_a'], target, 'org_subtree_of', 'ancestors_self_and_descendants'),
      false,
    );

    assert.equal(
      matcher(['org_north'], ['org_north_ops_t1_pod_a'], 'org_subtree_of', 'self_and_ancestors'),
      true,
    );
    assert.equal(
      matcher(['org_north_ops_t1_pod_b'], ['org_north_ops_t1_pod_a'], 'org_subtree_of', 'ancestors_self_and_descendants'),
      false,
    );

    const repoRoot = resolve(import.meta.dirname, '../../..');
    const domainDir = resolve(import.meta.dirname, '..');
    const spiRun = spawnSync(
      'bun',
      ['scripts/verify-domain-spi.mjs', '--domain-dir', domainDir, '--json'],
      { cwd: repoRoot, encoding: 'utf-8' },
    );
    assert.equal(spiRun.status, 0, spiRun.stderr || spiRun.stdout);
    const parsedSpi = JSON.parse(spiRun.stdout) as { ok: boolean; domains: Array<{ domainId: string; ok: boolean }> };
    assert.equal(parsedSpi.ok, true);
    assert.equal(parsedSpi.domains[0]?.domainId, 'template-demo');
    assert.equal(parsedSpi.domains[0]?.ok, true);
  });

  test('Intent: SPI validator rejects undeclared variableKeys, legacy l1/l2 org modes, invalid headerBindings, and invalid supportedActions', () => {
    const manifestPath = resolve(import.meta.dirname, '../domain.manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));

    const badVarKeyExt = {
      ...templateApiExtension,
      permissionsCatalog: {
        ...TEMPLATE_PERMISSIONS_CATALOG,
        pages: [
          {
            ...TEMPLATE_PERMISSIONS_CATALOG.pages[0]!,
            variableKeys: ['org_unit', 'nonexistent_var'],
            headerBindings: [
              {
                variableKey: 'nonexistent_var',
                slot: 'primary' as const,
                controlType: 'select' as const,
                paramKey: 'missingParam',
              },
            ],
          },
        ],
      },
    };
    const badVarKeyRes = validateApiDomainExtension(badVarKeyExt, manifest);
    assert.equal(badVarKeyRes.ok, false);
    assert.ok(
      badVarKeyRes.issues.some((i) => i.code === 'API_EXT_UNKNOWN_PERMISSIONS_PAGE_VARIABLE_KEY'),
      JSON.stringify(badVarKeyRes.issues),
    );
    assert.ok(
      badVarKeyRes.issues.some((i) => i.code === 'API_EXT_UNKNOWN_PERMISSIONS_PAGE_HEADER_VAR_KEY'),
      JSON.stringify(badVarKeyRes.issues),
    );

    const legacyOrgModeExt = {
      ...templateApiExtension,
      permissionsCatalog: {
        ...TEMPLATE_PERMISSIONS_CATALOG,
        variables: TEMPLATE_PERMISSIONS_CATALOG.variables?.map((v) =>
          v.key === 'org_unit' ? { ...v, supportedOrgModes: ['l1', 'l2'] as never } : v,
        ),
      },
    };
    const legacyOrgModeRes = validateApiDomainExtension(legacyOrgModeExt, manifest);
    assert.equal(legacyOrgModeRes.ok, false);
    assert.ok(
      legacyOrgModeRes.issues.some((i) => i.code === 'API_EXT_INVALID_PERMISSIONS_VARIABLE_ORG_MODES'),
      JSON.stringify(legacyOrgModeRes.issues),
    );

    const badHeaderBindingExt = {
      ...templateApiExtension,
      permissionsCatalog: {
        ...TEMPLATE_PERMISSIONS_CATALOG,
        pages: [
          {
            ...TEMPLATE_PERMISSIONS_CATALOG.pages[0]!,
            headerBindings: [
              {
                variableKey: 'org_unit',
                slot: 'invalid_slot' as never,
                controlType: 'invalid_widget' as never,
                paramKey: 'orgUnitId',
              },
            ],
          },
        ],
      },
    };
    const badHeaderBindingRes = validateApiDomainExtension(badHeaderBindingExt, manifest);
    assert.equal(badHeaderBindingRes.ok, false);
    assert.ok(
      badHeaderBindingRes.issues.some((i) => i.code === 'API_EXT_INVALID_PERMISSIONS_PAGE_HEADER_SLOT'),
      JSON.stringify(badHeaderBindingRes.issues),
    );
    assert.ok(
      badHeaderBindingRes.issues.some((i) => i.code === 'API_EXT_INVALID_PERMISSIONS_PAGE_HEADER_CONTROL'),
      JSON.stringify(badHeaderBindingRes.issues),
    );

    const badActionsExt = {
      ...templateApiExtension,
      permissionsCatalog: {
        ...TEMPLATE_PERMISSIONS_CATALOG,
        capabilities: {
          readOnly: false,
          supportedActions: ['INVALID ACTION!' as never],
        },
        dataSources: TEMPLATE_PERMISSIONS_CATALOG.dataSources.map((ds) => ({
          ...ds,
          supportedActions: [],
        })),
      },
    };
    const badActionsRes = validateApiDomainExtension(badActionsExt, manifest);
    assert.equal(badActionsRes.ok, false);
    assert.ok(
      badActionsRes.issues.some((i) => i.code === 'API_EXT_INVALID_PERMISSIONS_CAPABILITIES_ACTIONS'),
      JSON.stringify(badActionsRes.issues),
    );
    assert.ok(
      badActionsRes.issues.some((i) => i.code === 'API_EXT_INVALID_PERMISSIONS_DS_ACTIONS'),
      JSON.stringify(badActionsRes.issues),
    );
  });

  test('Intent: _template escapes XML in SVG sample data URIs, masks owner_name under privacyMask, uses distinct nav icons, and marks permissions fullBleed', async () => {
    const { templateWebPlugin } = await loadTemplateWebRuntime();
    const { buildRecordSampleImages, escapeXml } = await import(
      '../web/TemplateWorkbenchPages.tsx'
    );

    assert.equal(
      escapeXml(`R&D \u0000\u0007<script>"x"</script> 'ok'`),
      'R&amp;D &lt;script&gt;&quot;x&quot;&lt;/script&gt; &#39;ok&#39;',
    );

    const maliciousRecord = {
      id: 'TPL-XSS',
      source_id: 'TPL-XSS',
      title: 'R&D <script>alert(1)</script>',
      org_unit: 'org_north & south',
      attribution_dept: 'DEPT_NORTH',
      category: 'OPS' as const,
      status: 'ARCHIVED' as const,
      assignee_id: 'usr_1',
      owner_name: 'Alice Secret',
      metric_value: 42,
      biz_date: '2026-12-19',
    };

    const maskedImages = buildRecordSampleImages(maliciousRecord, 'zh', true);
    assert.equal(maskedImages.length, 3);
    const decodedBefore = decodeURIComponent(maskedImages[0]!.src);
    const decodedDetail = decodeURIComponent(maskedImages[2]!.src);
    assert.doesNotMatch(decodedBefore, /<script>/, 'SVG data URI must escape injected tags');
    assert.match(decodedBefore, /R&amp;D &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(decodedDetail, /Alice Secret/, 'SVG data URI must mask owner_name when privacyMasked is true');

    // Distinct icons on every nav item & fullBleed on permissions route
    const icons = templateWebPlugin.navigation.items.map((item) => item.icon);
    assert.ok(icons.every(Boolean), 'Every _template nav item must provide an icon');
    assert.equal(new Set(icons).size, icons.length, 'Each _template nav item must use a distinct icon');
    const permsRoute = templateWebPlugin.shell?.routes?.find((r) => r.id === 'permissions');
    assert.equal(permsRoute?.fullBleed, true, '_template permissions route must set fullBleed: true');

    // Domain-neutral starter copy (zero site-inspection/remediation terminology)
    const templateSource = readFileSync(
      resolve(import.meta.dirname, '../web/TemplateWorkbenchPages.tsx'),
      'utf-8',
    );
    assert.doesNotMatch(templateSource, /整改前|整改后|现场照片|Before Remediation|After Remediation/);
  });

  test('Intent: list_template_records enforces V3 custom readableFields on lake & OLTP fallback and fails closed when readableFields is empty', async () => {
    const registry = createMcpToolRegistry(templateApiExtension);
    const pdp = new V3PermissionsPdp({
      catalog: templateApiExtension.permissionsCatalog,
      slices: templateApiExtension.slices,
      columnWhitelists: templateApiExtension.columnWhitelists,
    });
    const authorizer = new TwoLayerAuthorizer(pdp);
    const orgStore = new InMemoryOrgDirectoryStore();
    const session: PlatformSession = {
      sessionId: 'sess-tpl-fields',
      providerId: 'mock',
      clientType: 'MCP',
      deviceCodeId: 'dc-tpl',
      user: {
        userId: 'usr_tpl_scoped',
        displayName: 'Scoped User',
        departmentId: 'DEPT_NORTH',
        ancestorDeptIds: ['DEPT_NORTH'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        isSynthetic: true,
      },
      status: 'active',
      securityEpoch: 1,
      permVersion: 1,
      permHash: 'ph-tpl',
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    };

    const customFieldsPerms = {
      isAdmin: false,
      pages: { records: {} },
      dataSources: {
        work_items: {
          allowed: true,
          mode: 'all' as const,
          allowedValues: ['*'],
          allowedActions: ['read' as const],
          fieldPermissions: {
            mode: 'custom' as const,
            readableFields: ['category', 'status'],
          },
        },
      },
    };
    const customPrincipal = buildPrincipal({
      id: 'usr_tpl_scoped',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        is_synthetic: true,
        dept_ids: ['DEPT_NORTH'],
        allowed_dept_ids: ['DEPT_NORTH'],
        allow_detail_drilldown: true,
        custom: {
          dataSourcePermissions: customFieldsPerms.dataSources,
        },
      },
    });

    // 1. OLTP fallback (no lakeRoot) projects records to readableFields and strips owner_name / metric_value
    const oltpRes = await executeMcpTool({
      toolName: 'list_template_records',
      args: {},
      registry,
      domainExtension: templateApiExtension,
      session,
      orgStore,
      cerbosRuntimeEnv: 'ops-staging',
      authorizer,
      cerbosService: pdp,
      principalOverride: customPrincipal,
      effectivePermissions: customFieldsPerms as never,
      lakeRoot: resolve(import.meta.dirname, '.nonexistent-lake'),
      dataVersion: 'uninitialized',
      maxRows: 100,
    });
    assert.equal(oltpRes.allowed, true);
    if (oltpRes.allowed) {
      const records = (oltpRes.result.data as { records: Record<string, unknown>[] }).records;
      assert.ok(records.length > 0, 'OLTP fallback should return projected records');
      for (const rec of records) {
        assert.deepEqual(Object.keys(rec).sort(), ['category', 'status']);
        assert.equal('owner_name' in rec, false);
        assert.equal('metric_value' in rec, false);
      }
    }

    // 2. Empty readableFields fails closed BEFORE tool.execute (zero OLTP leak)
    const emptyFieldsPerms = {
      isAdmin: false,
      pages: { records: {} },
      dataSources: {
        work_items: {
          allowed: true,
          mode: 'all' as const,
          allowedValues: ['*'],
          allowedActions: ['read' as const],
          fieldPermissions: {
            mode: 'custom' as const,
            readableFields: [],
          },
        },
      },
    };
    const emptyPrincipal = buildPrincipal({
      id: 'usr_tpl_empty',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        is_synthetic: true,
        dept_ids: ['DEPT_NORTH'],
        allowed_dept_ids: ['DEPT_NORTH'],
        allow_detail_drilldown: true,
        custom: {
          dataSourcePermissions: emptyFieldsPerms.dataSources,
        },
      },
    });
    const deniedRes = await executeMcpTool({
      toolName: 'list_template_records',
      args: {},
      registry,
      domainExtension: templateApiExtension,
      session,
      orgStore,
      cerbosRuntimeEnv: 'ops-staging',
      authorizer,
      cerbosService: pdp,
      principalOverride: emptyPrincipal,
      effectivePermissions: emptyFieldsPerms as never,
      lakeRoot: resolve(import.meta.dirname, '.nonexistent-lake'),
      dataVersion: 'uninitialized',
      maxRows: 100,
    });
    assert.equal(deniedRes.allowed, false);
    if (!deniedRes.allowed) {
      assert.equal(deniedRes.reason, 'policy_denied');
    }

    // 3. query_template_summary projects Zero-Parquet OLTP fallback rows to readableFields (no metric_total / attribution_dept leak)
    const summaryCustomPerms = {
      isAdmin: false,
      pages: { overview: {}, records: {} },
      dataSources: {
        work_items: {
          allowed: true,
          mode: 'all' as const,
          allowedValues: ['*'],
          allowedActions: ['read' as const],
          fieldPermissions: {
            mode: 'custom' as const,
            readableFields: ['biz_month', 'record_count'],
          },
        },
      },
    };
    const summaryCustomPrincipal = buildPrincipal({
      id: 'usr_tpl_summary_scoped',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        is_synthetic: true,
        dept_ids: ['DEPT_NORTH'],
        allowed_dept_ids: ['DEPT_NORTH'],
        allowed_agg_dept_ids: ['DEPT_NORTH'],
        allow_detail_drilldown: true,
        custom: {
          dataSourcePermissions: summaryCustomPerms.dataSources,
        },
      },
    });
    const summaryOltpRes = await executeMcpTool({
      toolName: 'query_template_summary',
      args: {},
      registry,
      domainExtension: templateApiExtension,
      session,
      orgStore,
      cerbosRuntimeEnv: 'ops-staging',
      authorizer,
      cerbosService: pdp,
      principalOverride: summaryCustomPrincipal,
      effectivePermissions: summaryCustomPerms as never,
      lakeRoot: resolve(import.meta.dirname, '.nonexistent-lake'),
      dataVersion: 'uninitialized',
      maxRows: 100,
    });
    assert.equal(summaryOltpRes.allowed, true);
    if (summaryOltpRes.allowed) {
      const rows = (summaryOltpRes.result.data as { rows: Record<string, unknown>[] }).rows;
      assert.ok(rows.length > 0, 'OLTP summary fallback should return projected rows');
      for (const row of rows) {
        assert.deepEqual(Object.keys(row).sort(), ['biz_month', 'record_count']);
        assert.equal('metric_total' in row, false, 'metric_total must not leak on OLTP fallback');
        assert.equal('attribution_dept' in row, false, 'attribution_dept must not leak on OLTP fallback');
        assert.equal('is_synthetic' in row, false, 'is_synthetic must not leak on OLTP fallback');
      }
    }

    // 4. query_template_summary on lake slice with manual DEPT_NORTH V3 RLS + readableFields:['biz_month','record_count']
    // preserves DEPT_NORTH rows (excluding DEPT_SOUTH) even though attribution_dept is stripped from readableFields!
    const tmpLakeRoot = mkdtempSync(join(tmpdir(), 'tpl-summary-rls-'));
    try {
      const lakeDir = join(tmpLakeRoot, 'template-demo', 'lake', 'v=v-summary-test', 'ads');
      mkdirSync(lakeDir, { recursive: true });
      writeFileSync(
        join(lakeDir, 'summary_cube.json'),
        JSON.stringify({
          rows: [
            {
              biz_month: '2026-11',
              attribution_dept: 'DEPT_NORTH',
              record_count: 11,
              metric_total: 1100,
              is_synthetic: true,
            },
            {
              biz_month: '2026-12',
              attribution_dept: 'DEPT_SOUTH',
              record_count: 22,
              metric_total: 2200,
              is_synthetic: true,
            },
          ],
        }),
      );
      const scopedSummaryPerms = {
        isAdmin: false,
        pages: { overview: {}, records: {} },
        dataSources: {
          work_items: {
            allowed: true,
            mode: 'manual' as const,
            allowedValues: ['DEPT_NORTH'],
            allowedActions: ['read' as const],
            fieldPermissions: {
              mode: 'custom' as const,
              readableFields: ['biz_month', 'record_count'],
            },
          },
        },
      };
      const scopedSummaryPrincipal = buildPrincipal({
        id: 'usr_tpl_summary_north',
        roles: ['platform_user'],
        attr: {
          status: 'active',
          is_synthetic: true,
          dept_ids: ['DEPT_NORTH'],
          allowed_dept_ids: ['DEPT_NORTH'],
          allowed_agg_dept_ids: ['DEPT_NORTH'],
          allow_detail_drilldown: true,
          custom: {
            dataSourcePermissions: scopedSummaryPerms.dataSources,
          },
        },
      });
      // Use declarativePolicies: templateApiExtension.cerbos?.policies (matching real runtime.ts!)
      // to verify pre-projection V3 RLS runs even when declarative Cerbos exists for ledger_row!
      const pdpWithDeclarative = new V3PermissionsPdp({
        catalog: templateApiExtension.permissionsCatalog,
        slices: templateApiExtension.slices,
        columnWhitelists: templateApiExtension.columnWhitelists,
        declarativePolicies: templateApiExtension.cerbos?.policies,
      });
      const authzWithDeclarative = new TwoLayerAuthorizer(pdpWithDeclarative);
      const summaryLakeRes = await executeMcpTool({
        toolName: 'query_template_summary',
        args: {},
        registry,
        domainExtension: templateApiExtension,
        session,
        orgStore,
        cerbosRuntimeEnv: 'ops-staging',
        authorizer: authzWithDeclarative,
        cerbosService: pdpWithDeclarative,
        principalOverride: scopedSummaryPrincipal,
        effectivePermissions: scopedSummaryPerms as never,
        lakeRoot: tmpLakeRoot,
        dataVersion: 'v-summary-test',
        maxRows: 100,
      });
      assert.equal(summaryLakeRes.allowed, true);
      if (summaryLakeRes.allowed) {
        const rows = (summaryLakeRes.result.data as { rows: Record<string, unknown>[] }).rows;
        assert.equal(rows.length, 1, 'DEPT_NORTH summary row must survive V3 RLS while DEPT_SOUTH is excluded even with declarative Cerbos');
        assert.equal(rows[0]!.biz_month, '2026-11');
        assert.equal(rows[0]!.record_count, 11);
        assert.deepEqual(Object.keys(rows[0]!).sort(), ['biz_month', 'record_count']);
      }

      // 5. Partial projection keeping attribution_dept while stripping non-org V3 filter column (category == 'OPS')
      // must NOT re-run filterTemplateRowsByV3Rls on stripped rows and drop authorized rows!
      writeFileSync(
        join(lakeDir, 'summary_cube.json'),
        JSON.stringify({
          rows: [
            {
              biz_month: '2026-11',
              attribution_dept: 'DEPT_NORTH',
              category: 'OPS',
              record_count: 11,
              metric_total: 1100,
              is_synthetic: true,
            },
            {
              biz_month: '2026-12',
              attribution_dept: 'DEPT_NORTH',
              category: 'SUPPORT',
              record_count: 22,
              metric_total: 2200,
              is_synthetic: true,
            },
          ],
        }),
      );
      const nonOrgExprPerms = {
        isAdmin: false,
        pages: { overview: {}, records: {} },
        dataSources: {
          work_items: {
            allowed: true,
            mode: 'expression' as const,
            allowedValues: [],
            allowedActions: ['read' as const],
            expressions: [
              {
                combinator: 'all' as const,
                conditions: [
                  {
                    field: 'category',
                    operator: 'eq' as const,
                    values: ['OPS'],
                  },
                ],
              },
            ],
            fieldPermissions: {
              mode: 'custom' as const,
              readableFields: ['attribution_dept', 'record_count'],
            },
          },
        },
      };
      const nonOrgExprPrincipal = buildPrincipal({
        id: 'usr_tpl_ops_only',
        roles: ['platform_user'],
        attr: {
          status: 'active',
          is_synthetic: true,
          dept_ids: ['DEPT_NORTH'],
          allowed_dept_ids: ['DEPT_NORTH'],
          allowed_agg_dept_ids: ['DEPT_NORTH'],
          allow_detail_drilldown: true,
          custom: {
            __hasV3Rules: true,
            dataSourcePermissions: nonOrgExprPerms.dataSources,
          },
        },
      });
      const partialProjRes = await executeMcpTool({
        toolName: 'query_template_summary',
        args: {},
        registry,
        domainExtension: templateApiExtension,
        session,
        orgStore,
        cerbosRuntimeEnv: 'ops-staging',
        authorizer: authzWithDeclarative,
        cerbosService: pdpWithDeclarative,
        principalOverride: nonOrgExprPrincipal,
        effectivePermissions: nonOrgExprPerms as never,
        lakeRoot: tmpLakeRoot,
        dataVersion: 'v-summary-test',
        maxRows: 100,
      });
      assert.equal(partialProjRes.allowed, true);
      if (partialProjRes.allowed) {
        const rows = (partialProjRes.result.data as { rows: Record<string, unknown>[] }).rows;
        assert.equal(rows.length, 1, 'OPS row must survive when category is stripped and attribution_dept is kept');
        assert.equal(rows[0]!.record_count, 11);
        assert.deepEqual(Object.keys(rows[0]!).sort(), ['attribution_dept', 'record_count']);
      }
    } finally {
      rmSync(tmpLakeRoot, { recursive: true, force: true });
    }
  });
});
