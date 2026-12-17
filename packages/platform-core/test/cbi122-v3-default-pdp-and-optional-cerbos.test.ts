import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  AuthPermissionsResponse,
  CerbosPrincipal,
  ColumnWhitelist,
  DatasetManifestResponse,
  DomainCerbosPolicyBundle,
  DomainPermissionsCatalog,
  DrilldownResponse,
  PermissionsPolicyConfig,
  SliceDescriptor,
} from '@local-bi/contracts';
import {
  adaptCerbosServiceToPdp,
  authorizeMcpTool,
  CerbosUnavailableError,
  checkDataSourceActionWithPdp,
  checkEffectiveDataSourceAction,
  createDefaultPermissionsConfig,
  createMcpToolRegistry,
  createPlatformPolicyDecisionPoint,
  createPlatformServer,
  DEFAULT_PLATFORM_POLICIES,
  executeMcpTool,
  ExternalCerbosHttpPdpAdapter,
  HttpCerbosClient,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  LocalCerbosPolicyEngine,
  resolveAuthConfigFromEnv,
  resolveCerbosConfigFromEnv,
  TwoLayerAuthorizer,
  V3PermissionsPdp,
} from '../src/index.ts';

const TEST_SECRET = 'cbi122-v3-default-pdp-test-secret-with-32-plus-bytes-001';

const ZERO_CERBOS_CATALOG: DomainPermissionsCatalog = {
  pages: [
    { id: 'overview', label: { zh: '总览', en: 'Overview' }, group: 'core' },
    { id: 'orders', label: { zh: '订单明细', en: 'Orders' }, group: 'core' },
    { id: 'audit', label: { zh: '审计日志', en: 'Audit' }, group: 'detail' },
  ],
  departmentOptions: [
    {
      key: 'dept_sales',
      canonicalId: 'dept_sales',
      label: { zh: '销售部', en: 'Sales' },
      level: 1,
    },
    {
      key: 'dept_ops',
      canonicalId: 'dept_ops',
      label: { zh: '运营部', en: 'Operations' },
      level: 1,
    },
  ],
  variables: [],
  dataSources: [
    {
      key: 'orders',
      label: { zh: '订单数据', en: 'Orders' },
      sliceNames: ['orders_summary', 'orders_detail'],
      targetKinds: ['order_row'],
      supportedActions: ['read', 'write', 'create', 'update', 'delete', 'export'],
      fields: [
        {
          key: 'dept',
          label: { zh: '部门', en: 'Department' },
          type: 'org_hierarchy',
          legacyKeys: ['dept_id'],
        },
        {
          key: 'region',
          label: { zh: '区域', en: 'Region' },
          type: 'enum',
        },
      ],
    },
    {
      key: 'invoices',
      label: { zh: '发票数据', en: 'Invoices' },
      sliceNames: ['invoices_detail'],
      targetKinds: ['invoice_row'],
      supportedActions: ['read', 'create'],
      fields: [
        {
          key: 'dept',
          label: { zh: '部门', en: 'Department' },
          type: 'org_hierarchy',
          legacyKeys: ['dept_id'],
        },
      ],
    },
  ],
};

const ZERO_CERBOS_WHITELISTS: ColumnWhitelist = {
  orders_summary: {
    dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
    region: { col: 'region', duckdbType: 'VARCHAR' },
  },
  order_row: {
    dept: { col: 'dept_id', duckdbType: 'VARCHAR' },
    dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
    region: { col: 'region', duckdbType: 'VARCHAR' },
  },
  invoice_row: {
    dept: { col: 'dept_id', duckdbType: 'VARCHAR' },
    dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
  },
};

const ZERO_CERBOS_SLICES: readonly SliceDescriptor[] = [
  {
    name: 'orders_summary',
    lakeArtifact: 'ads/orders_summary.json',
    wave: 1,
    layer: 'layer1_summary',
    cerbosResource: 'bi_dashboard',
    cerbosAction: 'view_summary',
    targetKind: 'orders_summary',
    orderBy: ['dept_id'],
  },
  {
    name: 'orders_detail',
    lakeArtifact: 'dwd/orders_detail.json',
    wave: 2,
    layer: 'layer2_row',
    cerbosResource: 'bi_dashboard',
    cerbosAction: 'view_detail',
    targetKind: 'order_row',
    orderBy: ['order_id'],
    maxRowsHardLimit: 200,
  },
];

const SAMPLE_ORDER_ROWS = [
  { order_id: 'ord_1', dept_id: 'dept_sales', region: 'north', amount: 1200 },
  { order_id: 'ord_2', dept_id: 'dept_sales', region: 'south', amount: 850 },
  { order_id: 'ord_3', dept_id: 'dept_ops', region: 'north', amount: 430 },
  { order_id: 'ord_4', dept_id: 'dept_ops', region: 'west', amount: 910 },
];

const SAMPLE_SUMMARY_ROWS = [
  { dept_id: 'dept_sales', region: 'north', total_amount: 1200 },
  { dept_id: 'dept_ops', region: 'north', total_amount: 430 },
];

const DOMAIN_ROUTE_PREFIX = `/api/${'domains'}`;
function domainApiPath(domainId: string, subPath: string): string {
  return `${DOMAIN_ROUTE_PREFIX}/${domainId}${subPath}`;
}

function createZeroCerbosDomainExtension(domainId = 'acme-commerce'): ApiDomainExtension {
  return {
    domainId,
    permissionsCatalog: ZERO_CERBOS_CATALOG,
    slices: ZERO_CERBOS_SLICES,
    columnWhitelists: ZERO_CERBOS_WHITELISTS,
    drilldownConfig: {
      lakeGlob: 'dwd/orders_detail.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'order_id ASC',
    },
    mcpTools: [
      {
        name: 'list_orders_summary',
        description: 'Read orders summary',
        readOnly: true,
      },
      {
        name: 'create_order_record',
        description: 'Create order',
        readOnly: false,
        dataSourceKey: 'orders',
        requiredAction: 'create',
        execute: async (args) => ({ created: true, title: String(args.title ?? '') }),
      },
    ],
    registerRoutes: (router) => {
      router.post(
        domainApiPath(domainId, '/orders'),
        async (_req, _res, ctx) => {
          const body = await ctx.readJsonBody();
          ctx.sendJson(201, {
            ok: true,
            createdBy: ctx.user.userId,
            title: String(body.title ?? 'untitled'),
          });
        },
        {
          requiredDataSourceAction: { dataSourceKey: 'orders', action: 'create' },
          auditAction: 'ACME_ORDER_CREATE',
        },
      );
      router.delete(
        domainApiPath(domainId, '/orders/:id'),
        async (_req, _res, ctx) => {
          ctx.sendJson(200, { ok: true, deletedId: ctx.params.id });
        },
        {
          requiredDataSourceAction: { dataSourceKey: 'orders', action: 'delete' },
          auditAction: 'ACME_ORDER_DELETE',
        },
      );
      router.post(
        domainApiPath(domainId, '/orders/:id/imperative-delete'),
        async (_req, _res, ctx) => {
          ctx.requireDataSourceAction('orders', 'delete');
          ctx.sendJson(200, { ok: true, imperativeDeletedId: ctx.params.id });
        },
        {
          auditAction: 'ACME_ORDER_IMPERATIVE_DELETE',
        },
      );
    },
  };
}

function seedZeroCerbosLake(lakeRoot: string, domainId: string): void {
  const version = 'v1-acme';
  const domainDir = join(lakeRoot, domainId);
  const vDir = join(domainDir, 'lake', `v=${version}`);
  mkdirSync(join(vDir, 'ads'), { recursive: true });
  mkdirSync(join(vDir, 'dwd'), { recursive: true });
  const summaryBytes = Buffer.from(JSON.stringify(SAMPLE_SUMMARY_ROWS), 'utf8');
  const detailBytes = Buffer.from(JSON.stringify(SAMPLE_ORDER_ROWS), 'utf8');
  writeFileSync(join(vDir, 'ads/orders_summary.json'), summaryBytes);
  writeFileSync(join(vDir, 'dwd/orders_detail.json'), detailBytes);
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId,
      activeVersion: version,
      previousVersion: null,
      switchedAt: '2026-12-17T10:00:00Z',
      manifestPath: `lake/v=${version}/release-manifest.json`,
    }),
  );
  writeFileSync(
    join(vDir, 'release-manifest.json'),
    JSON.stringify({
      domainId,
      dataVersion: version,
      generatedAt: '2026-12-17T10:00:00Z',
      artifacts: [
        {
          name: 'orders_summary',
          path: 'ads/orders_summary.json',
          rowCount: SAMPLE_SUMMARY_ROWS.length,
          byteSize: summaryBytes.byteLength,
          sha256: 'sha-orders-summary',
          format: 'json',
        },
        {
          name: 'orders_detail',
          path: 'dwd/orders_detail.json',
          rowCount: SAMPLE_ORDER_ROWS.length,
          byteSize: detailBytes.byteLength,
          sha256: 'sha-orders-detail',
          format: 'json',
        },
      ],
    }),
  );
}

function buildSalesOpsPermissionsConfig(): PermissionsPolicyConfig {
  const base = createDefaultPermissionsConfig(ZERO_CERBOS_CATALOG);
  const nowIso = '2026-12-17T10:00:00Z';
  return {
    ...base,
    loginAllowlist: {
      mode: 'allowlist',
      allowedUserIds: ['usr_synth_analyst', 'usr_synth_viewer'],
      allowedEmails: [],
      allowedDeptIds: [],
    },
    roles: [
      ...(base.roles ?? []),
      {
        id: 'role_sales_ops',
        name: 'Sales Ops',
        description: 'Scoped sales orders reader/creator/exporter',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    userRoleAssignments: {
      ...(base.userRoleAssignments ?? {}),
      usr_synth_analyst: ['role_sales_ops'],
    },
    rules: [
      {
        id: 'rule_sales_ops_v3',
        name: 'Sales Ops V3 Rule',
        enabled: true,
        scope: {
          combinator: 'or',
          conditions: [
            {
              dimension: 'role',
              operator: 'in',
              values: ['role_sales_ops'],
            },
          ],
        },
        pageConfigs: {
          overview: {},
          orders: {},
        },
        dataSourcePolicies: {
          orders: {
            enabled: true,
            actions: ['read', 'create', 'export'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'and',
                conditions: [
                  {
                    field: 'dept',
                    operator: 'org_exact',
                    valueSource: { kind: 'literal', values: ['dept_sales'] },
                  },
                ],
              },
            },
            fieldPermissions: { mode: 'all' },
          },
          invoices: {
            enabled: false,
            actions: [],
            recordScope: { kind: 'all' },
            fieldPermissions: { mode: 'all' },
          },
        },
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
  };
}

async function loginMock(
  baseUrl: string,
  personaId: string,
): Promise<{ readonly accessToken: string; readonly userId: string; readonly cookie: string }> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200);
  const rawCookie = res.headers.getSetCookie().find((line) => line.startsWith('bi_sid='));
  const cookie = rawCookie ? rawCookie.split(';')[0]! : '';
  const body = (await res.json()) as {
    readonly accessToken: string;
    readonly user: { readonly userId: string };
  };
  return { accessToken: body.accessToken, userId: body.user.userId, cookie };
}

async function mintMcpWriteToken(
  baseUrl: string,
  cookie: string,
  clock: { now: number },
): Promise<string> {
  const initRes = await fetch(`${baseUrl}/api/auth/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read mcp:write' }),
  });
  assert.equal(initRes.status, 200);
  const authz = (await initRes.json()) as {
    readonly device_code: string;
    readonly user_code: string;
  };
  const verifyRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: baseUrl },
    body: JSON.stringify({ user_code: authz.user_code, decision: 'approve' }),
  });
  assert.equal(verifyRes.status, 200);
  clock.now += 6_000;
  const tokenRes = await fetch(`${baseUrl}/api/auth/device/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: authz.device_code,
      client_id: 'bi-mcp-cli',
    }),
  });
  assert.equal(tokenRes.status, 200);
  const tokenBody = (await tokenRes.json()) as { readonly access_token: string };
  return tokenBody.access_token;
}

async function withMockHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    server.close();
  }
}

describe('CBI-122: Built-In V3 Default PDP & Optional External Cerbos HTTP Adapter', () => {
  test('1. resolveCerbosConfigFromEnv defaults to V3 engine (unset/v3/disabled/local) and validates CERBOS_MODE=http + CERBOS_HTTP_URL fail-closed', async () => {
    const unsetCfg = resolveCerbosConfigFromEnv({});
    assert.equal(unsetCfg.mode, 'v3');
    assert.equal(unsetCfg.pdpMode, 'v3');
    assert.equal(unsetCfg.externalCerbosEnabled, false);
    assert.equal(unsetCfg.endpoint, undefined);
    assert.equal(unsetCfg.httpUrl, undefined);

    const explicitV3 = resolveCerbosConfigFromEnv({ CERBOS_MODE: 'v3' });
    assert.equal(explicitV3.mode, 'v3');
    assert.equal(explicitV3.pdpMode, 'v3');
    assert.equal(explicitV3.externalCerbosEnabled, false);

    const disabledCfg = resolveCerbosConfigFromEnv({ CERBOS_MODE: 'disabled' });
    assert.equal(disabledCfg.mode, 'disabled');
    assert.equal(disabledCfg.pdpMode, 'v3');
    assert.equal(disabledCfg.externalCerbosEnabled, false);

    const legacyLocalCfg = resolveCerbosConfigFromEnv({ CERBOS_MODE: 'local' });
    assert.equal(legacyLocalCfg.mode, 'local');
    assert.equal(legacyLocalCfg.pdpMode, 'v3');
    assert.equal(legacyLocalCfg.externalCerbosEnabled, false);

    const httpUrlCfg = resolveCerbosConfigFromEnv({
      CERBOS_MODE: 'http',
      CERBOS_HTTP_URL: 'http://127.0.0.1:3592///',
      CERBOS_TIMEOUT_MS: '1200',
    });
    assert.equal(httpUrlCfg.mode, 'http');
    assert.equal(httpUrlCfg.pdpMode, 'http');
    assert.equal(httpUrlCfg.externalCerbosEnabled, true);
    assert.equal(httpUrlCfg.httpUrl, 'http://127.0.0.1:3592');
    assert.equal(httpUrlCfg.endpoint, 'http://127.0.0.1:3592');

    const precedenceCfg = resolveCerbosConfigFromEnv({
      CERBOS_MODE: 'http',
      CERBOS_HTTP_URL: 'https://cerbos-primary.internal:3592/',
      CERBOS_ENDPOINT: 'http://cerbos-legacy.internal:3592/',
    });
    assert.equal(precedenceCfg.httpUrl, 'https://cerbos-primary.internal:3592');
    assert.equal(precedenceCfg.endpoint, 'https://cerbos-primary.internal:3592');

    assert.throws(
      () => resolveCerbosConfigFromEnv({ CERBOS_MODE: 'http' }),
      /CERBOS_HTTP_URL.*CERBOS_ENDPOINT/,
    );
    assert.throws(
      () =>
        resolveCerbosConfigFromEnv({
          CERBOS_MODE: 'http',
          CERBOS_HTTP_URL: 'not-a-valid-url',
        }),
      /CERBOS_HTTP_URL/,
    );
    assert.throws(
      () =>
        resolveCerbosConfigFromEnv({
          CERBOS_MODE: 'http',
          CERBOS_HTTP_URL: 'ftp://127.0.0.1:3592',
        }),
      /CERBOS_HTTP_URL/,
    );
    assert.throws(
      () =>
        resolveCerbosConfigFromEnv({
          CERBOS_MODE: 'http',
          CERBOS_HTTP_URL: 'http://127.0.0.1:3592',
          CERBOS_ENDPOINT: 'ftp://bad-legacy',
        }),
      /CERBOS_ENDPOINT/,
    );
    assert.throws(() => resolveCerbosConfigFromEnv({ CERBOS_MODE: 'grpc' }), /CERBOS_MODE/);

    let fetchCalled = false;
    const defaultPdp = createPlatformPolicyDecisionPoint({
      config: unsetCfg,
      catalog: ZERO_CERBOS_CATALOG,
      columnWhitelists: ZERO_CERBOS_WHITELISTS,
      fetchImpl: (async () => {
        fetchCalled = true;
        throw new Error('fetch must never be invoked in default V3 PDP mode');
      }) as typeof fetch,
    });
    assert.ok(defaultPdp instanceof V3PermissionsPdp);
    assert.equal(defaultPdp.mode, 'v3');
    assert.equal(defaultPdp.provider, 'v3_engine');
    const health = await defaultPdp.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'v3');
    assert.equal(health.provider, 'v3_engine');
    assert.equal(fetchCalled, false);
  });

  test('2. V3PermissionsPdp directly evaluates RBAC, pages, data sources, all 6 DataSourceActions, and CBI-116 V3 RLS with ZERO Cerbos YAML', async () => {
    const pdp = new V3PermissionsPdp({
      catalog: ZERO_CERBOS_CATALOG,
      slices: ZERO_CERBOS_SLICES,
      columnWhitelists: ZERO_CERBOS_WHITELISTS,
    });

    const scopedEffectivePerms = {
      ok: true as const,
      userId: 'u_sales',
      isAdmin: false,
      isGuest: false,
      loginAllowed: true,
      permHash: 'hash_sales',
      policyRevision: 1,
      allowedPages: ['overview', 'orders'],
      variables: {
        mode: 'manual' as const,
        allowUnfilteredAll: false,
        allowedValues: ['dept_sales'],
      },
      dataSources: {
        orders: {
          allowed: true,
          enabled: true,
          mode: 'manual' as const,
          allowedValues: ['dept_sales'],
          actions: ['read', 'create', 'export'],
        },
        invoices: {
          allowed: false,
          enabled: false,
          mode: 'denied' as const,
          allowedValues: [],
          actions: [],
        },
      },
    };

    const salesPrincipal: CerbosPrincipal = {
      id: 'u_sales',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        env: 'dev',
        is_synthetic: true,
        primary_dept_id: 'dept_sales',
        dept_ids: ['dept_sales'],
        ancestor_dept_ids: ['dept_sales'],
        allowed_dept_ids: ['dept_sales'],
        allowed_agg_dept_ids: ['dept_sales'],
        allowed_menus: ['overview', 'orders'],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: true,
        perm_version: 1,
        security_epoch: 1,
        custom: {
          dataSourcePermissions: scopedEffectivePerms.dataSources,
          __effectivePermissions: scopedEffectivePerms,
          __hasV3Rules: true,
        },
      },
    };

    const adminPrincipal: CerbosPrincipal = {
      ...salesPrincipal,
      id: 'u_admin',
      roles: ['platform_admin'],
      attr: {
        ...salesPrincipal.attr,
        allowed_dept_ids: ['*'],
        allowed_agg_dept_ids: ['*'],
        allowed_menus: ['*'],
        custom: {},
      },
    };

    const inactivePrincipal: CerbosPrincipal = {
      ...salesPrincipal,
      attr: { ...salesPrincipal.attr, status: 'inactive' },
    };

    // Page access checks
    assert.equal((await pdp.checkPageAccess({ principal: salesPrincipal, pageId: 'orders' })).allowed, true);
    assert.equal((await pdp.checkPageAccess({ principal: salesPrincipal, pageId: 'audit' })).allowed, false);
    assert.equal((await pdp.checkPageAccess({ principal: adminPrincipal, pageId: 'audit' })).allowed, true);
    assert.equal((await pdp.checkPageAccess({ principal: inactivePrincipal, pageId: 'orders' })).allowed, false);

    // DataSourceAction checks (read / write / create / update / delete / export)
    for (const allowedAction of ['read', 'create', 'export'] as const) {
      const res = await checkDataSourceActionWithPdp({
        pdp,
        principal: salesPrincipal,
        effectivePermissions: scopedEffectivePerms,
        dataSourceKey: 'orders',
        action: allowedAction,
      });
      assert.equal(res.allowed, true, `Expected ${allowedAction} allowed for sales user`);
    }
    for (const deniedAction of ['write', 'update', 'delete'] as const) {
      const res = await checkDataSourceActionWithPdp({
        pdp,
        principal: salesPrincipal,
        effectivePermissions: scopedEffectivePerms,
        dataSourceKey: 'orders',
        action: deniedAction,
      });
      assert.equal(res.allowed, false, `Expected ${deniedAction} denied for sales user`);
      assert.equal(res.reason, 'action_not_permitted');
    }

    // Admin allowed all 6 actions
    for (const action of ['read', 'write', 'create', 'update', 'delete', 'export'] as const) {
      const res = await pdp.checkDataSourceAction({
        principal: adminPrincipal,
        dataSourceKey: 'orders',
        action,
      });
      assert.equal(res.allowed, true);
      assert.equal(res.reason, 'platform_admin');
    }

    // Denied data source & inactive principal fail closed
    const deniedInvoice = await pdp.checkDataSourceAction({
      principal: salesPrincipal,
      dataSourceKey: 'invoices',
      action: 'read',
    });
    assert.equal(deniedInvoice.allowed, false);
    assert.equal(deniedInvoice.reason, 'data_source_denied');

    const inactiveAction = await pdp.checkDataSourceAction({
      principal: inactivePrincipal,
      dataSourceKey: 'orders',
      action: 'read',
    });
    assert.equal(inactiveAction.allowed, false);

    // Resource checks on data_source & catalog targetKind (zero Cerbos YAML!)
    const dsCheck = await pdp.checkResources({
      principal: salesPrincipal,
      resource: { kind: 'data_source', id: 'orders', attr: { data_source_key: 'orders' } },
      actions: ['read', 'create', 'delete'],
    });
    assert.equal(dsCheck.actions.read, 'EFFECT_ALLOW');
    assert.equal(dsCheck.actions.create, 'EFFECT_ALLOW');
    assert.equal(dsCheck.actions.delete, 'EFFECT_DENY');

    // Public dashboard drilldown stays blocked even for admin
    const publicDrilldown = await pdp.checkResources({
      principal: adminPrincipal,
      resource: { kind: 'bi_dashboard', attr: { is_public_dashboard: true } },
      actions: ['drilldown_from_board'],
    });
    assert.equal(publicDrilldown.actions.drilldown_from_board, 'EFFECT_DENY');

    // Unknown resource kind fails closed
    const unknownPlan = await pdp.planResources({
      principal: salesPrincipal,
      resource: { kind: 'unregistered_secret_table' },
      action: 'view_detail',
    });
    assert.equal(unknownPlan.kind, 'KIND_ALWAYS_DENIED');

    // Catalog targetKind plans cleanly and CBI-116 RLS compiles SQL + filters JS rows
    const orderPlan = await pdp.planResources({
      principal: salesPrincipal,
      resource: { kind: 'order_row' },
      action: 'view_detail',
    });
    assert.equal(orderPlan.kind, 'KIND_ALWAYS_ALLOWED');

    const invoicePlan = await pdp.planResources({
      principal: salesPrincipal,
      resource: { kind: 'invoice_row' },
      action: 'view_detail',
    });
    assert.equal(invoicePlan.kind, 'KIND_ALWAYS_DENIED');

    const compiledWhere = pdp.compileDataSourceWhere({
      targetKind: 'order_row',
      sliceName: 'orders_detail',
      layer: 'layer2_row',
      principal: salesPrincipal,
      dataSourcePermissions: scopedEffectivePerms.dataSources,
    });
    assert.ok(compiledWhere && compiledWhere.allowed);
    assert.notEqual(compiledWhere.sql.trim(), '1 = 1');
    assert.ok(
      compiledWhere.params.some((p) =>
        Array.isArray(p) ? p.includes('dept_sales') : p === 'dept_sales',
      ),
      `Expected dept_sales in compiled params: ${JSON.stringify(compiledWhere)}`,
    );

    const filteredRows = pdp.filterDataSourceRows({
      targetKind: 'order_row',
      sliceName: 'orders_detail',
      layer: 'layer2_row',
      principal: salesPrincipal,
      dataSourcePermissions: scopedEffectivePerms.dataSources,
      rows: SAMPLE_ORDER_ROWS,
    });
    assert.equal(filteredRows.length, 2);
    assert.ok(filteredRows.every((r) => r.dept_id === 'dept_sales'));
  });

  test('3. HTTP E2E on zero-Cerbos synthetic domain in DEFAULT mode (CERBOS_MODE unset / disabled / v3) enforces RBAC, RLS, DataSourceAction with ZERO external Cerbos calls', async () => {
    for (const envMode of [undefined, 'v3', 'disabled'] as const) {
      const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi122-zero-cerbos-'));
      seedZeroCerbosLake(lakeRoot, 'acme-commerce');
      const store = new InMemoryControlPlaneStore();
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
        COOKIE_SECURE: 'false',
        ...(envMode !== undefined ? { CERBOS_MODE: envMode } : {}),
      });
      assert.equal(authConfig.cerbos.pdpMode, 'v3');
      assert.equal(authConfig.cerbos.externalCerbosEnabled, false);

      const server = createPlatformServer({
        domainExtension: createZeroCerbosDomainExtension(),
        lakeRoot,
        auth: { config: authConfig },
        controlPlane: { store },
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const admin = await loginMock(baseUrl, 'synth-admin');

        // Seed login allowlist only (zero rules!) so analyst & viewer can authenticate under zero-default V3 policy
        await store.savePermissionsConfig(
          'acme-commerce',
          {
            ...createDefaultPermissionsConfig(ZERO_CERBOS_CATALOG),
            loginAllowlist: {
              mode: 'allowlist',
              allowedUserIds: ['usr_synth_analyst', 'usr_synth_viewer'],
              allowedEmails: [],
              allowedDeptIds: [],
            },
          },
          admin.userId,
          'CBI122_ALLOWLIST_ONLY',
        );

        const analyst = await loginMock(baseUrl, 'synth-analyst');
        const viewer = await loginMock(baseUrl, 'synth-viewer');

        // Phase A: Before saving any V3 grant rules, zero-default fail-closed for non-admins
        const preDrillAnalyst = await fetch(`${baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${analyst.accessToken}`,
            origin: baseUrl,
          },
          body: JSON.stringify({ targetKind: 'order_row', sliceName: 'orders_detail' }),
        });
        assert.equal(preDrillAnalyst.status, 403);

        const preDrillAdmin = await fetch(`${baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${admin.accessToken}`,
            origin: baseUrl,
          },
          body: JSON.stringify({ targetKind: 'order_row', sliceName: 'orders_detail' }),
        });
        assert.equal(preDrillAdmin.status, 200);
        const preAdminBody = (await preDrillAdmin.json()) as DrilldownResponse;
        assert.equal(preAdminBody.rows.length, 4);

        // Phase B: Save V3 RBAC + rules config in ControlPlaneStore (zero Cerbos YAML!)
        await store.savePermissionsConfig(
          'acme-commerce',
          buildSalesOpsPermissionsConfig(),
          admin.userId,
          'CBI122_SEED_V3',
        );

        // Analyst permissions reflect V3 pages + compiled V3 RLS predicate in layer2 & slices
        const analystPermsRes = await fetch(`${baseUrl}/api/auth/permissions`, {
          headers: { authorization: `Bearer ${analyst.accessToken}` },
        });
        assert.equal(analystPermsRes.status, 200);
        const analystPerms = (await analystPermsRes.json()) as AuthPermissionsResponse;
        assert.deepEqual([...analystPerms.layer1.allowedMenus].sort(), ['orders', 'overview']);
        assert.equal(analystPerms.layer2.order_row?.allowed, true);
        assert.notEqual(analystPerms.layer2.order_row?.sql.trim(), '1 = 1');

        // Manifest & signed slice bytes contain ONLY dept_sales rows (zero dept_ops wire leakage)
        const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest`, {
          headers: { authorization: `Bearer ${analyst.accessToken}` },
        });
        assert.equal(manifestRes.status, 200);
        const manifest = (await manifestRes.json()) as DatasetManifestResponse;
        assert.deepEqual([...(manifest.uiPermissions?.allowedMenus ?? [])].sort(), [
          'orders',
          'overview',
        ]);
        const detailSlice = manifest.slices.find((s) => s.name === 'orders_detail');
        assert.ok(detailSlice, 'Expected orders_detail slice for authorized analyst');
        assert.equal(detailSlice.rowCount, 2);

        const sliceRes = await fetch(`${baseUrl}${detailSlice.url}`, {
          headers: { authorization: `Bearer ${analyst.accessToken}` },
        });
        assert.equal(sliceRes.status, 200);
        const wireRows = (await sliceRes.json()) as Array<{ readonly dept_id: string }>;
        assert.equal(wireRows.length, 2);
        assert.ok(wireRows.every((r) => r.dept_id === 'dept_sales'));

        // Drilldown returns ONLY dept_sales rows for analyst, 403 for viewer, 403 for public dashboard
        const analystDrillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${analyst.accessToken}`,
            origin: baseUrl,
          },
          body: JSON.stringify({ targetKind: 'order_row', sliceName: 'orders_detail' }),
        });
        assert.equal(analystDrillRes.status, 200);
        const analystDrill = (await analystDrillRes.json()) as DrilldownResponse;
        assert.equal(analystDrill.scopeMode, 'scoped');
        assert.equal(analystDrill.rows.length, 2);
        assert.ok(
          (analystDrill.rows as Array<{ readonly dept_id: string }>).every(
            (r) => r.dept_id === 'dept_sales',
          ),
        );

        const publicDrillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${admin.accessToken}`,
            origin: baseUrl,
          },
          body: JSON.stringify({
            targetKind: 'order_row',
            sliceName: 'orders_detail',
            isPublicDashboard: true,
          }),
        });
        assert.equal(publicDrillRes.status, 403);
        assert.equal(((await publicDrillRes.json()) as { code: string }).code, 'PUBLIC_DRILLDOWN_DISABLED');

        const viewerDrillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${viewer.accessToken}`,
            origin: baseUrl,
          },
          body: JSON.stringify({ targetKind: 'order_row', sliceName: 'orders_detail' }),
        });
        assert.equal(viewerDrillRes.status, 403);

        // Controlled OLTP routes enforce V3 DataSourceAction directly (create allowed, delete denied for analyst)
        const createAllowed = await fetch(`${baseUrl}${domainApiPath('acme-commerce', '/orders')}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${analyst.accessToken}`,
            origin: baseUrl,
          },
          body: JSON.stringify({ title: 'Q4 Deal' }),
        });
        assert.equal(createAllowed.status, 201);

        const deleteDenied = await fetch(`${baseUrl}${domainApiPath('acme-commerce', '/orders/ord_1')}`, {
          method: 'DELETE',
          headers: {
            authorization: `Bearer ${analyst.accessToken}`,
            origin: baseUrl,
          },
        });
        assert.equal(deleteDenied.status, 403);

        const deleteAdminAllowed = await fetch(`${baseUrl}${domainApiPath('acme-commerce', '/orders/ord_1')}`, {
          method: 'DELETE',
          headers: {
            authorization: `Bearer ${admin.accessToken}`,
            origin: baseUrl,
          },
        });
        assert.equal(deleteAdminAllowed.status, 200);
      } finally {
        server.close();
        rmSync(lakeRoot, { recursive: true, force: true });
      }
    }
  });

  test('4. Dual-track parity: domain WITH declarative policy bundle still runs on V3 default PDP without Cerbos HTTP and supports /api/admin/policies upsert', async () => {
    const legacyBundle: DomainCerbosPolicyBundle = {
      domainId: 'legacy-bi',
      defaultMenus: ['overview', 'orders'],
      policies: [
        {
          id: 'legacy.order_row',
          kind: 'resource',
          resource: 'order_row',
          version: 'default',
          layer: 'layer2_row',
          rules: [
            {
              id: 'allow-admin',
              actions: ['*'],
              effect: 'EFFECT_ALLOW',
              roles: ['platform_admin'],
            },
            {
              id: 'allow-user-dept',
              actions: ['view_detail', 'drilldown_from_board'],
              effect: 'EFFECT_ALLOW',
              roles: ['platform_user'],
              condition: {
                kind: 'resource_attr_in_principal_list',
                resourceAttr: 'dept_id',
                principalAttr: 'allowed_dept_ids',
              },
            },
          ],
        },
      ],
    };

    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi122-legacy-bundle-'));
    seedZeroCerbosLake(lakeRoot, 'legacy-bi');
    const store = new InMemoryControlPlaneStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    });

    const server = createPlatformServer({
      domainExtension: {
        ...createZeroCerbosDomainExtension('legacy-bi'),
        cerbos: legacyBundle,
      },
      lakeRoot,
      auth: { config: authConfig },
      controlPlane: { store },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const admin = await loginMock(baseUrl, 'synth-admin');
      const getPoliciesRes = await fetch(`${baseUrl}/api/admin/policies`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(getPoliciesRes.status, 200);
      const listed = (await getPoliciesRes.json()) as {
        readonly ok: true;
        readonly policies: ReadonlyArray<{ readonly id: string }>;
      };
      assert.ok(listed.policies.some((p) => p.id === 'legacy.order_row'));

      const upsertRes = await fetch(`${baseUrl}/api/admin/policies`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({
          policies: [
            {
              id: 'legacy.order_row',
              kind: 'resource',
              resource: 'order_row',
              version: 'v2',
              layer: 'layer2_row',
              rules: [
                {
                  id: 'allow-admin-v2',
                  actions: ['*'],
                  effect: 'EFFECT_ALLOW',
                  roles: ['platform_admin'],
                },
              ],
            },
          ],
        }),
      });
      assert.equal(upsertRes.status, 200);
      await store.savePermissionsConfig(
        'legacy-bi',
        {
          ...createDefaultPermissionsConfig(ZERO_CERBOS_CATALOG),
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: ['usr_synth_analyst'],
            allowedEmails: [],
            allowedDeptIds: [],
          },
        },
        admin.userId,
        'CBI122_LEGACY_ALLOWLIST',
      );
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const deniedDrill = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ targetKind: 'order_row', sliceName: 'orders_detail' }),
      });
      assert.equal(deniedDrill.status, 403);
    } finally {
      server.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('5. Optional CERBOS_MODE=http + CERBOS_HTTP_URL delegates allow/deny to external Cerbos HTTP PDP and fails closed when unreachable/5xx', async () => {
    let externalCallCount = 0;
    let shouldFailClosed = false;
    let denyOrdersCreate = true;

    await withMockHttpServer(
      async (req, res) => {
        externalCallCount += 1;
        if (shouldFailClosed) {
          res.statusCode = 503;
          res.end('cerbos sidecar unavailable');
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        }
        const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};

        if (req.url === '/_cerbos/health') {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ status: 'SERVING' }));
          return;
        }

        if (req.url === '/api/check/resources') {
          const resources = body.resources as Array<{
            readonly resource: { readonly kind: string; readonly id?: string; readonly attr?: Record<string, unknown> };
            readonly actions: readonly string[];
          }>;
          const first = resources[0]!;
          const actions: Record<string, 'EFFECT_ALLOW' | 'EFFECT_DENY'> = {};
          for (const action of first.actions) {
            if (first.resource.kind === 'data_source' && action === 'create' && denyOrdersCreate) {
              actions[action] = 'EFFECT_DENY';
            } else if (
              first.resource.kind === 'bi_dashboard' &&
              action === 'drilldown_from_board' &&
              first.resource.attr?.is_public_dashboard === true
            ) {
              actions[action] = 'EFFECT_DENY';
            } else {
              actions[action] = 'EFFECT_ALLOW';
            }
          }
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ results: [{ resource: first.resource, actions }] }));
          return;
        }

        if (req.url === '/api/plan/resources') {
          const resource = body.resource as { readonly kind: string };
          res.setHeader('content-type', 'application/json');
          if (resource.kind === 'order_row') {
            res.end(
              JSON.stringify({
                filter: {
                  kind: 'KIND_CONDITIONAL',
                  condition: {
                    expression: {
                      operator: 'eq',
                      operands: [
                        { variable: 'request.resource.attr.dept_id' },
                        { value: 'dept_ops' },
                      ],
                    },
                  },
                },
              }),
            );
            return;
          }
          res.end(JSON.stringify({ filter: { kind: 'KIND_ALWAYS_ALLOWED' } }));
          return;
        }

        res.statusCode = 404;
        res.end('not found');
      },
      async (cerbosHttpUrl) => {
        const cfg = resolveCerbosConfigFromEnv({
          CERBOS_MODE: 'http',
          CERBOS_HTTP_URL: cerbosHttpUrl,
          CERBOS_TIMEOUT_MS: '500',
        });
        const adapter = createPlatformPolicyDecisionPoint({ config: cfg });
        assert.ok(adapter instanceof ExternalCerbosHttpPdpAdapter);
        assert.equal(adapter.mode, 'http');
        assert.equal(adapter.provider, 'cerbos_http');

        const health = await adapter.healthCheck();
        assert.equal(health.ok, true);
        assert.equal(health.mode, 'http');
        assert.equal(health.provider, 'cerbos_http');

        const activePrincipal: CerbosPrincipal = {
          id: 'u_ext',
          roles: ['platform_user'],
          attr: {
            status: 'active',
            env: 'dev',
            is_synthetic: true,
            primary_dept_id: 'dept_ops',
            dept_ids: ['dept_ops'],
            ancestor_dept_ids: ['dept_ops'],
            allowed_dept_ids: ['dept_ops'],
            allowed_agg_dept_ids: ['dept_ops'],
            allowed_menus: ['orders'],
            delegated_user_ids: [],
            allowed_project_ids: [],
            allow_detail_drilldown: true,
            perm_version: 1,
            security_epoch: 1,
            custom: {},
          },
        };

        // External Cerbos HTTP denies `create` when policy denies, allows when policy allows
        denyOrdersCreate = true;
        const deniedCreate = await adapter.checkDataSourceAction({
          principal: activePrincipal,
          dataSourceKey: 'orders',
          action: 'create',
        });
        assert.equal(deniedCreate.allowed, false);

        denyOrdersCreate = false;
        const allowedCreate = await adapter.checkDataSourceAction({
          principal: activePrincipal,
          dataSourceKey: 'orders',
          action: 'create',
        });
        assert.equal(allowedCreate.allowed, true);

        // Full platform server with CERBOS_MODE=http + CERBOS_HTTP_URL
        const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi122-http-pdp-'));
        seedZeroCerbosLake(lakeRoot, 'acme-commerce');
        const store = new InMemoryControlPlaneStore();
        const authConfig = resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          COOKIE_SECURE: 'false',
          CERBOS_MODE: 'http',
          CERBOS_HTTP_URL: cerbosHttpUrl,
          CERBOS_TIMEOUT_MS: '500',
        });
        const server = createPlatformServer({
          domainExtension: createZeroCerbosDomainExtension(),
          lakeRoot,
          auth: { config: authConfig },
          controlPlane: { store },
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const addr = server.address();
        assert.ok(addr && typeof addr !== 'string');
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        try {
          const admin = await loginMock(baseUrl, 'synth-admin');

          // Happy path: external Cerbos returns conditional dept_ops plan -> drilldown honors it!
          const callsBefore = externalCallCount;
          const drillOk = await fetch(`${baseUrl}/api/analytics/drilldown`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${admin.accessToken}`,
              origin: baseUrl,
            },
            body: JSON.stringify({ targetKind: 'order_row', sliceName: 'orders_detail' }),
          });
          assert.equal(drillOk.status, 200);
          assert.ok(externalCallCount > callsBefore, 'Expected external Cerbos HTTP calls');
          const drillBody = (await drillOk.json()) as DrilldownResponse;
          assert.equal(drillBody.rows.length, 2);
          assert.ok(
            (drillBody.rows as Array<{ readonly dept_id: string }>).every(
              (r) => r.dept_id === 'dept_ops',
            ),
          );

          // Fail-closed: when external Cerbos returns 503, ALL protected authz endpoints fail closed with 503 CERBOS_UNAVAILABLE!
          shouldFailClosed = true;
          for (const reqPromise of [
            fetch(`${baseUrl}/api/auth/permissions`, {
              headers: { authorization: `Bearer ${admin.accessToken}` },
            }),
            fetch(`${baseUrl}/api/datasets/manifest`, {
              headers: { authorization: `Bearer ${admin.accessToken}` },
            }),
            fetch(`${baseUrl}/api/analytics/drilldown`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${admin.accessToken}`,
                origin: baseUrl,
              },
              body: JSON.stringify({ targetKind: 'order_row', sliceName: 'orders_detail' }),
            }),
            fetch(`${baseUrl}${domainApiPath('acme-commerce', '/orders')}`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${admin.accessToken}`,
                origin: baseUrl,
              },
              body: JSON.stringify({ title: 'FailClosed' }),
            }),
          ]) {
            const res = await reqPromise;
            assert.equal(res.status, 503);
            assert.equal(((await res.json()) as { code: string }).code, 'CERBOS_UNAVAILABLE');
          }

          await assert.rejects(
            () =>
              adapter.checkDataSourceAction({
                principal: activePrincipal,
                dataSourceKey: 'orders',
                action: 'read',
              }),
            CerbosUnavailableError,
          );
          await assert.rejects(
            () => adapter.checkPageAccess({ principal: activePrincipal, pageId: 'orders' }),
            CerbosUnavailableError,
          );
          const downHealth = await adapter.healthCheck();
          assert.equal(downHealth.ok, false);
        } finally {
          server.close();
          rmSync(lakeRoot, { recursive: true, force: true });
        }
      },
    );

    // Explicit test injection backward compatibility (LocalCerbosPolicyEngine & HttpCerbosClient)
    const injectedLocal = adaptCerbosServiceToPdp(
      new LocalCerbosPolicyEngine(DEFAULT_PLATFORM_POLICIES),
    );
    assert.equal(injectedLocal.mode, 'local');
    assert.equal(injectedLocal.provider, 'cerbos_local');

    const injectedHttp = adaptCerbosServiceToPdp(
      new HttpCerbosClient({ endpoint: 'http://127.0.0.1:1', timeoutMs: 100 }),
    );
    assert.ok(injectedHttp instanceof ExternalCerbosHttpPdpAdapter);
    assert.equal(injectedHttp.mode, 'http');
    assert.equal(injectedHttp.provider, 'cerbos_http');
  });

  test('6. CR Round 1 P0-1 regression: CERBOS_MODE=http enforces external data_source DENY and 503 fail-closed on domain routes (declarative + imperative) AND MCP write tools', async () => {
    let shouldFail503 = false;
    let denyCreate = true;
    let denyDelete = true;

    await withMockHttpServer(
      async (req, res) => {
        if (shouldFail503) {
          res.statusCode = 503;
          res.end('cerbos down');
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        }
        const body =
          chunks.length > 0
            ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
            : {};

        if (req.url === '/api/check/resources') {
          const resources = body.resources as Array<{
            readonly resource: { readonly kind: string; readonly id?: string };
            readonly actions: readonly string[];
          }>;
          const first = resources[0]!;
          const actions: Record<string, 'EFFECT_ALLOW' | 'EFFECT_DENY'> = {};
          for (const action of first.actions) {
            if (first.resource.kind === 'data_source' && first.resource.id === 'orders') {
              if (action === 'create' && denyCreate) {
                actions[action] = 'EFFECT_DENY';
                continue;
              }
              if (action === 'delete' && denyDelete) {
                actions[action] = 'EFFECT_DENY';
                continue;
              }
            }
            // Always ALLOW bi_dashboard:view_summary to prove data_source actions are checked independently
            actions[action] = 'EFFECT_ALLOW';
          }
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ results: [{ resource: first.resource, actions }] }));
          return;
        }

        if (req.url === '/api/plan/resources') {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ filter: { kind: 'KIND_ALWAYS_ALLOWED' } }));
          return;
        }

        res.statusCode = 404;
        res.end('not found');
      },
      async (cerbosHttpUrl) => {
        const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi122-p01-http-'));
        seedZeroCerbosLake(lakeRoot, 'acme-commerce');
        const store = new InMemoryControlPlaneStore();
        const clock = { now: Date.now() };
        const authConfig = resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          COOKIE_SECURE: 'false',
          CERBOS_MODE: 'http',
          CERBOS_HTTP_URL: cerbosHttpUrl,
          CERBOS_TIMEOUT_MS: '500',
        });
        const server = createPlatformServer({
          domainExtension: createZeroCerbosDomainExtension('acme-commerce'),
          lakeRoot,
          auth: { config: authConfig, nowMs: () => clock.now },
          controlPlane: { store },
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const addr = server.address();
        assert.ok(addr && typeof addr !== 'string');
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        try {
          const admin = await loginMock(baseUrl, 'synth-admin');
          const mcpWriteToken = await mintMcpWriteToken(baseUrl, admin.cookie, clock);

          // 1. External Cerbos ALLOWS bi_dashboard:view_summary, DENIES data_source:orders create & delete
          denyCreate = true;
          denyDelete = true;

          const declarativeDenied = await fetch(`${baseUrl}${domainApiPath('acme-commerce', '/orders')}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${admin.accessToken}`,
              origin: baseUrl,
            },
            body: JSON.stringify({ title: 'Should Be Denied By External Cerbos' }),
          });
          assert.equal(declarativeDenied.status, 403);

          const imperativeDenied = await fetch(
            `${baseUrl}${domainApiPath('acme-commerce', '/orders/ord_1/imperative-delete')}`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${admin.accessToken}`,
                origin: baseUrl,
              },
              body: JSON.stringify({}),
            },
          );
          assert.equal(imperativeDenied.status, 403);

          const mcpWriteDenied = await fetch(`${baseUrl}/api/mcp/tools/call`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${mcpWriteToken}`,
            },
            body: JSON.stringify({ name: 'create_order_record', arguments: { title: 'Blocked' } }),
          });
          assert.equal(mcpWriteDenied.status, 403);

          // 2. When external Cerbos allows create & delete, both domain routes & MCP write tool succeed
          denyCreate = false;
          denyDelete = false;

          const declarativeAllowed = await fetch(`${baseUrl}${domainApiPath('acme-commerce', '/orders')}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${admin.accessToken}`,
              origin: baseUrl,
            },
            body: JSON.stringify({ title: 'Allowed By External Cerbos' }),
          });
          assert.equal(declarativeAllowed.status, 201);

          const imperativeAllowed = await fetch(
            `${baseUrl}${domainApiPath('acme-commerce', '/orders/ord_1/imperative-delete')}`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${admin.accessToken}`,
                origin: baseUrl,
              },
              body: JSON.stringify({}),
            },
          );
          assert.equal(imperativeAllowed.status, 200);

          const mcpWriteAllowed = await fetch(`${baseUrl}/api/mcp/tools/call`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${mcpWriteToken}`,
            },
            body: JSON.stringify({ name: 'create_order_record', arguments: { title: 'Allowed' } }),
          });
          assert.equal(mcpWriteAllowed.status, 200);

          // 3. When external Cerbos returns 503, MCP write tool MUST fail closed with 503 CERBOS_UNAVAILABLE (NEVER fail open!)
          shouldFail503 = true;
          const mcpWriteFailClosed = await fetch(`${baseUrl}/api/mcp/tools/call`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${mcpWriteToken}`,
            },
            body: JSON.stringify({ name: 'create_order_record', arguments: { title: 'Outage' } }),
          });
          assert.equal(mcpWriteFailClosed.status, 503);
          assert.equal(
            ((await mcpWriteFailClosed.json()) as { code: string }).code,
            'CERBOS_UNAVAILABLE',
          );
        } finally {
          server.close();
          rmSync(lakeRoot, { recursive: true, force: true });
        }
      },
    );
  });

  test('7. CR Round 1 P1-1 & P1-2 regressions: Guest write denial, inactive-admin denial, unknown dataSource/action fail-closed even for admin, disabled policy lockdown, and bi_dashboard override', async () => {
    const pdp = new V3PermissionsPdp({
      catalog: ZERO_CERBOS_CATALOG,
      slices: ZERO_CERBOS_SLICES,
      columnWhitelists: ZERO_CERBOS_WHITELISTS,
    });

    const guestPrincipal: CerbosPrincipal = {
      id: 'usr_guest',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        env: 'dev',
        is_synthetic: true,
        primary_dept_id: 'dept_sales',
        dept_ids: ['dept_sales'],
        ancestor_dept_ids: [],
        allowed_dept_ids: ['*'],
        allowed_agg_dept_ids: ['*'],
        allowed_menus: ['*'],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: true,
        perm_version: 1,
        security_epoch: 1,
        custom: { isGuest: true },
      },
    };
    const adminPrincipal: CerbosPrincipal = {
      ...guestPrincipal,
      id: 'usr_admin',
      roles: ['platform_admin'],
      attr: { ...guestPrincipal.attr, custom: {} },
    };
    const inactiveAdminPrincipal: CerbosPrincipal = {
      ...adminPrincipal,
      attr: { ...adminPrincipal.attr, status: 'inactive' },
    };

    // Guest write denied even if isAdmin is mistakenly passed to checkEffectiveDataSourceAction or PDPs
    assert.equal(
      checkEffectiveDataSourceAction({
        effectivePermissions: null,
        dataSourceKey: 'orders',
        action: 'create',
        isAdmin: true,
        isGuest: true,
      }).allowed,
      false,
    );
    assert.equal(
      (
        await pdp.checkDataSourceAction({
          principal: guestPrincipal,
          dataSourceKey: 'orders',
          action: 'create',
          isAdmin: true,
        })
      ).allowed,
      false,
    );

    const injectedAdapter = adaptCerbosServiceToPdp(
      new LocalCerbosPolicyEngine(DEFAULT_PLATFORM_POLICIES),
    );
    assert.equal(
      (
        await injectedAdapter.checkDataSourceAction({
          principal: guestPrincipal,
          dataSourceKey: 'orders',
          action: 'delete',
          isAdmin: true,
        })
      ).allowed,
      false,
    );
    assert.equal(
      (
        await injectedAdapter.checkDataSourceAction({
          principal: inactiveAdminPrincipal,
          dataSourceKey: 'orders',
          action: 'read',
          isAdmin: true,
        })
      ).allowed,
      false,
    );

    // ExternalCerbosHttpPdpAdapter rejects guest writes before even calling external Cerbos
    let guestHttpCalls = 0;
    const guestHttpAdapter = new ExternalCerbosHttpPdpAdapter({
      endpoint: 'http://127.0.0.1:1',
      fetchImpl: (async () => {
        guestHttpCalls += 1;
        throw new Error('Should not be called for guest write');
      }) as typeof fetch,
    });
    const guestHttpRes = await guestHttpAdapter.checkDataSourceAction({
      principal: guestPrincipal,
      dataSourceKey: 'orders',
      action: 'write',
    });
    assert.equal(guestHttpRes.allowed, false);
    assert.equal(guestHttpRes.reason, 'action_not_permitted');
    assert.equal(guestHttpCalls, 0);

    // Unknown dataSourceKey & unknown/unsupported actions fail closed even for platform_admin
    const unknownDsAdmin = await pdp.checkDataSourceAction({
      principal: adminPrincipal,
      dataSourceKey: 'unregistered_secret',
      action: 'read',
    });
    assert.equal(unknownDsAdmin.allowed, false);
    assert.equal(unknownDsAdmin.reason, 'data_source_not_found');

    const unknownActionAdmin = await pdp.checkDataSourceAction({
      principal: adminPrincipal,
      dataSourceKey: 'orders',
      action: 'drop_table',
    });
    assert.equal(unknownActionAdmin.allowed, false);
    assert.equal(unknownActionAdmin.reason, 'action_not_permitted');

    // invoices only supports ['read', 'create'], NOT 'delete'
    const unsupportedInvoiceDelete = await pdp.checkDataSourceAction({
      principal: adminPrincipal,
      dataSourceKey: 'invoices',
      action: 'delete',
    });
    assert.equal(unsupportedInvoiceDelete.allowed, false);
    assert.equal(unsupportedInvoiceDelete.reason, 'action_not_permitted');

    // P1-2: disabled: true declarative policy locks down resource fail-closed (never falls back to catalog ALLOW!)
    await pdp.upsertPolicies([
      {
        id: 'lockdown.order_row',
        kind: 'resource',
        resource: 'order_row',
        version: 'v1',
        disabled: true,
        layer: 'layer2_row',
        rules: [
          { actions: ['*'], effect: 'EFFECT_ALLOW', roles: ['platform_admin'] },
        ],
      },
    ]);
    assert.equal(pdp.hasDeclarativePolicyForResource('order_row'), true);
    const lockedPlan = await pdp.planResources({
      principal: adminPrincipal,
      resource: { kind: 'order_row' },
      action: 'view_detail',
    });
    assert.equal(lockedPlan.kind, 'KIND_ALWAYS_DENIED');

    // P1-2: bi_dashboard declarative override in constructor is honored & planResources still enforces public drilldown deny
    const biOverridePdp = new V3PermissionsPdp({
      catalog: ZERO_CERBOS_CATALOG,
      declarativePolicies: [
        {
          id: 'custom.bi_dashboard',
          kind: 'resource',
          resource: 'bi_dashboard',
          version: 'v1',
          layer: 'layer1_summary',
          rules: [
            { actions: ['*'], effect: 'EFFECT_ALLOW', roles: ['platform_admin', 'platform_user'] },
          ],
        },
      ],
    });
    const publicPlan = await biOverridePdp.planResources({
      principal: adminPrincipal,
      resource: { kind: 'bi_dashboard', attr: { is_public_dashboard: true } },
      action: 'drilldown_from_board',
    });
    assert.equal(publicPlan.kind, 'KIND_ALWAYS_DENIED');
  });

  test('8. CR Round 1 P0-3 & P2-1 regressions: org_bound/manual RLS without __hasV3Rules, direct evaluateDrilldownAuthz, multi-slice same-targetKind & detailDrilldownScope denied, and Vercel handler wiring', async () => {
    const pdp = new V3PermissionsPdp({
      catalog: ZERO_CERBOS_CATALOG,
      slices: ZERO_CERBOS_SLICES,
      columnWhitelists: ZERO_CERBOS_WHITELISTS,
    });
    const authorizer = new TwoLayerAuthorizer(pdp);

    // Principal with manual dept_sales scope WITHOUT private __hasV3Rules flag!
    const manualPrincipalNoFlag: CerbosPrincipal = {
      id: 'u_manual',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        env: 'dev',
        is_synthetic: true,
        primary_dept_id: 'dept_sales',
        dept_ids: ['dept_sales'],
        ancestor_dept_ids: [],
        allowed_dept_ids: ['dept_sales'],
        allowed_agg_dept_ids: ['dept_sales'],
        allowed_menus: ['orders'],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: true,
        perm_version: 1,
        security_epoch: 1,
        custom: {
          dataSourcePermissions: {
            orders: {
              allowed: true,
              enabled: true,
              mode: 'manual',
              allowedValues: ['dept_sales'],
              actions: ['read'],
            },
          },
        },
      },
    };

    // Direct evaluateDrilldownAuthz MUST emit scoped SQL (NEVER 1 = 1!)
    const directDrill = await authorizer.evaluateDrilldownAuthz(
      manualPrincipalNoFlag,
      'order_row',
      ZERO_CERBOS_WHITELISTS,
    );
    assert.equal(directDrill.allowed, true);
    assert.notEqual(directDrill.compiledWhere.sql.trim(), '1 = 1');
    assert.equal(directDrill.v3RlsApplied, true);

    // Denied V3 user on zero-Cerbos domain -> detailDrilldownScope MUST be 'denied' and canDrilldownFromBoard false
    const zeroDefaultPrincipal: CerbosPrincipal = {
      ...manualPrincipalNoFlag,
      id: 'u_denied',
      attr: {
        ...manualPrincipalNoFlag.attr,
        custom: {
          dataSourcePermissions: {
            orders: {
              allowed: false,
              enabled: false,
              mode: 'denied',
              allowedValues: [],
              actions: [],
            },
          },
        },
      },
    };
    const deniedManifestAuthz = await authorizer.evaluateManifestAuthz(
      zeroDefaultPrincipal,
      ZERO_CERBOS_SLICES,
      ZERO_CERBOS_WHITELISTS,
      ['overview', 'orders'],
    );
    assert.equal(deniedManifestAuthz.layer1.canDrilldownFromBoard, false);
    assert.equal(deniedManifestAuthz.layer1.detailDrilldownScope, 'denied');
    assert.deepEqual(deniedManifestAuthz.layer1.allowedDetailDeptIds, []);
    const deniedSliceSummary = deniedManifestAuthz.slices.find((s) => s.name === 'orders_detail')!;
    assert.equal(deniedSliceSummary.allowed, false);
    assert.equal(deniedSliceSummary.compiledWhere.sql.trim(), '1 = 0');

    // Dual-track domain (cerbos bundle present ONLY for invoices, NOT for order_row) with org_bound/manual rule:
    // HTTP E2E drilldown MUST filter rows to dept_sales with zero dept_ops leakage!
    const dualTrackBundle: DomainCerbosPolicyBundle = {
      domainId: 'dual-track',
      defaultMenus: ['overview', 'orders'],
      policies: [
        {
          id: 'dual.invoice_row',
          kind: 'resource',
          resource: 'invoice_row',
          version: 'default',
          layer: 'layer2_row',
          rules: [{ actions: ['*'], effect: 'EFFECT_ALLOW', roles: ['platform_admin'] }],
        },
      ],
    };
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi122-dual-orgbound-'));
    seedZeroCerbosLake(lakeRoot, 'dual-track');
    const store = new InMemoryControlPlaneStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    });
    const server = createPlatformServer({
      domainExtension: {
        ...createZeroCerbosDomainExtension('dual-track'),
        cerbos: dualTrackBundle,
      },
      lakeRoot,
      auth: { config: authConfig },
      controlPlane: { store },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const admin = await loginMock(baseUrl, 'synth-admin');
      const baseCfg = createDefaultPermissionsConfig(ZERO_CERBOS_CATALOG);
      await store.savePermissionsConfig(
        'dual-track',
        {
          ...baseCfg,
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: ['usr_synth_analyst'],
            allowedEmails: [],
            allowedDeptIds: [],
          },
          dataSourcePolicies: {
            ...baseCfg.dataSourcePolicies,
            userOverrides: {
              usr_synth_analyst: {
                orders: {
                  mode: 'manual',
                  manualValues: ['dept_sales'],
                },
              },
            },
          },
        },
        admin.userId,
        'CBI122_DUAL_MANUAL',
      );
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const drillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ targetKind: 'order_row', sliceName: 'orders_detail' }),
      });
      assert.equal(drillRes.status, 200);
      const drillBody = (await drillRes.json()) as DrilldownResponse;
      assert.equal(drillBody.rows.length, 2);
      assert.ok(
        (drillBody.rows as Array<{ readonly dept_id: string }>).every(
          (r) => r.dept_id === 'dept_sales',
        ),
      );
    } finally {
      server.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }

    // Vercel handler wiring: default V3 mode starts cleanly without Cerbos URL; CERBOS_MODE=http without URL throws fail-closed!
    const { createVercelHandler } = await import('../../../apps/api/src/vercel-handler.ts');
    const vercelLakeRoot = mkdtempSync(join(tmpdir(), 'cbi122-vercel-'));
    try {
      const v3Handler = createVercelHandler({
        domainId: 'template-demo',
        lakeRoot: vercelLakeRoot,
        duckdbDistDir: '',
        env: {
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          CONTROL_PLANE_DRIVER: 'memory',
        },
      });
      await v3Handler.close?.();

      assert.throws(
        () =>
          createVercelHandler({
            domainId: 'template-demo',
            lakeRoot: vercelLakeRoot,
            duckdbDistDir: '',
            env: {
              AUTH_PROVIDER: 'mock',
              AUTH_SESSION_SECRET: TEST_SECRET,
              CONTROL_PLANE_DRIVER: 'memory',
              CERBOS_MODE: 'http',
            },
          }),
        /CERBOS_HTTP_URL/,
      );
    } finally {
      rmSync(vercelLakeRoot, { recursive: true, force: true });
    }
  });

  test('9. Round 2 CR regressions: drilldown clientPlan preservation, MCP JSON/filterRows V3 RLS without __hasV3Rules, MCP/starter CERBOS_MODE=http enforcement & V3 PDP defense-in-depth', async () => {
    // (a) P1-1: POST /api/analytics/drilldown preserves body.plan (clientPlan) alongside V3 RLS
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi122-r2-regressions-'));
    seedZeroCerbosLake(lakeRoot, 'r2-domain');
    const store = new InMemoryControlPlaneStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    });
    const domainExt = createZeroCerbosDomainExtension('r2-domain');
    const server = createPlatformServer({
      domainExtension: domainExt,
      lakeRoot,
      auth: { config: authConfig },
      controlPlane: { store },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const admin = await loginMock(baseUrl, 'synth-admin');
      const baseCfg = createDefaultPermissionsConfig(ZERO_CERBOS_CATALOG);
      await store.savePermissionsConfig(
        'r2-domain',
        {
          ...baseCfg,
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: ['usr_synth_analyst'],
            allowedEmails: [],
            allowedDeptIds: [],
          },
          dataSourcePolicies: {
            ...baseCfg.dataSourcePolicies,
            userOverrides: {
              usr_synth_analyst: {
                orders: {
                  mode: 'manual',
                  manualValues: ['dept_sales'],
                },
              },
            },
          },
        },
        admin.userId,
        'CBI122_R2_CLIENT_PLAN',
      );
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const clientPlan = {
        kind: 'KIND_CONDITIONAL' as const,
        condition: {
          expression: {
            operator: 'eq',
            operands: [
              { variable: 'request.resource.attr.region' },
              { value: 'north' },
            ],
          },
        },
      };
      const drillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({
          targetKind: 'order_row',
          sliceName: 'orders_detail',
          plan: clientPlan,
        }),
      });
      assert.equal(drillRes.status, 200);
      const drillBody = (await drillRes.json()) as DrilldownResponse;
      assert.equal(drillBody.allowed, true);
      assert.match(drillBody.whereSql, /region/);
      assert.ok(drillBody.params.includes('north'));
      assert.equal(drillBody.rows.length, 1);
      assert.equal((drillBody.rows[0] as { readonly order_id: string }).order_id, 'ord_1');
    } finally {
      server.close();
    }

    try {
      // (b) P1-2: executeMcpTool on JSON slice + ctx.filterRowsForTargetKind enforce V3 RLS even when __hasV3Rules is absent
      const v3Pdp = new V3PermissionsPdp({
        catalog: ZERO_CERBOS_CATALOG,
        slices: ZERO_CERBOS_SLICES,
        columnWhitelists: ZERO_CERBOS_WHITELISTS,
        declarativePolicies: DEFAULT_PLATFORM_POLICIES,
        defaultMenus: ['overview', 'orders'],
      });
      const v3Authorizer = new TwoLayerAuthorizer(v3Pdp);
      const orgStore = new InMemoryOrgDirectoryStore();
      const now = Date.now();
      const mcpSession = {
        sessionId: 'sess_mcp_sales',
        providerId: 'mock',
        status: 'active' as const,
        securityEpoch: 1,
        permVersion: 1,
        createdAtMs: now,
        user: {
          userId: 'usr_mcp_sales',
          email: 'mcp-sales@acme.test',
          displayName: 'MCP Sales',
          status: 'active' as const,
          departmentId: 'dept_sales',
          deptIds: ['dept_sales'],
          ancestorDeptIds: [],
          roles: ['platform_user' as const],
          activeSecurityEpoch: 1,
          permVersion: 1,
        },
        permHash: 'perm_mcp_sales',
        issuedAtMs: now,
        expiresAtMs: now + 60_000,
        lastSeenAtMs: now,
        tokenEpoch: 1,
        policyRevision: 1,
      };

      const manualMcpPrincipal: CerbosPrincipal = {
        id: 'usr_mcp_sales',
        roles: ['platform_user'],
        attr: {
          status: 'active',
          env: 'dev',
          is_synthetic: true,
          primary_dept_id: 'dept_sales',
          dept_ids: ['dept_sales'],
          ancestor_dept_ids: [],
          allowed_dept_ids: ['dept_sales'],
          allowed_agg_dept_ids: ['dept_sales'],
          allowed_menus: ['orders'],
          delegated_user_ids: [],
          allowed_project_ids: [],
          allow_detail_drilldown: true,
          perm_version: 1,
          security_epoch: 1,
          custom: {
            dataSourcePermissions: {
              orders: {
                allowed: true,
                mode: 'manual',
                allowedValues: ['dept_sales'],
                actions: ['read'],
              },
            },
          },
        },
      };

      let filteredByCtx: readonly Record<string, unknown>[] = [];
      const mcpDomainExt: ApiDomainExtension = {
        ...domainExt,
        mcpTools: [
          {
            name: 'read_orders_json',
            description: 'Read orders JSON slice',
            readOnly: true,
            sliceName: 'orders_detail',
            targetKind: 'order_row',
            dataSourceKey: 'orders',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'custom_filter_orders',
            description: 'Filter orders via ctx.filterRowsForTargetKind',
            readOnly: true,
            targetKind: 'order_row',
            dataSourceKey: 'orders',
            inputSchema: { type: 'object', properties: {} },
            execute: async (_args, ctx) => {
              assert.ok(ctx.filterRowsForTargetKind);
              filteredByCtx = await ctx.filterRowsForTargetKind('order_row', SAMPLE_ORDER_ROWS);
              return { rows: filteredByCtx, totalCount: filteredByCtx.length };
            },
          },
        ],
      };
      const registry = createMcpToolRegistry(mcpDomainExt);

      const jsonRes = await executeMcpTool({
        registry,
        toolName: 'read_orders_json',
        args: {},
        session: mcpSession,
        principalOverride: manualMcpPrincipal,
        orgStore,
        cerbosRuntimeEnv: 'dev',
        cerbosService: v3Pdp,
        authorizer: v3Authorizer,
        domainExtension: mcpDomainExt,
        lakeRoot,
        dataVersion: 'v1-acme',
        maxRows: 50,
        tokenScope: 'mcp:read',
      });
      assert.equal(jsonRes.allowed, true);
      if (jsonRes.allowed) {
        const jsonRows = ((jsonRes.result.data as { readonly rows?: Array<{ readonly dept_id: string }> })
          ?.rows ?? []);
        assert.equal(jsonRows.length, 2);
        assert.ok(jsonRows.every((r) => r.dept_id === 'dept_sales'));
      }

      const filterRes = await executeMcpTool({
        registry,
        toolName: 'custom_filter_orders',
        args: {},
        session: mcpSession,
        principalOverride: manualMcpPrincipal,
        orgStore,
        cerbosRuntimeEnv: 'dev',
        cerbosService: v3Pdp,
        authorizer: v3Authorizer,
        domainExtension: mcpDomainExt,
        lakeRoot,
        dataVersion: 'v1-acme',
        maxRows: 50,
        tokenScope: 'mcp:read',
      });
      assert.equal(filterRes.allowed, true);
      assert.equal(filteredByCtx.length, 2);
      assert.ok(
        (filteredByCtx as Array<{ readonly dept_id: string }>).every(
          (r) => r.dept_id === 'dept_sales',
        ),
      );

      // (c) P2-1 item 3: direct authorizeMcpTool with V3PermissionsPdp (mode='v3') and effectivePermissions=undefined enforces dataSourceKey read
      const noDsPrincipal: CerbosPrincipal = {
        id: 'usr_no_ds',
        roles: ['platform_user'],
        attr: {
          status: 'active',
          env: 'dev',
          is_synthetic: true,
          primary_dept_id: 'dept_sales',
          dept_ids: ['dept_sales'],
          ancestor_dept_ids: [],
          allowed_dept_ids: ['dept_sales'],
          allowed_agg_dept_ids: ['dept_sales'],
          allowed_menus: ['orders'],
          delegated_user_ids: [],
          allowed_project_ids: [],
          allow_detail_drilldown: true,
          perm_version: 1,
          security_epoch: 1,
          custom: {
            dataSourcePermissions: {
              orders: { allowed: false, mode: 'denied', allowedValues: [], actions: [] },
            },
          },
        },
      };
      const directDenied = await authorizeMcpTool({
        tool: {
          name: 'read_orders_direct',
          description: 'Read orders directly',
          readOnly: true,
          dataSourceKey: 'orders',
          inputSchema: { type: 'object', properties: {} },
        },
        principal: noDsPrincipal,
        cerbosService: v3Pdp,
        authorizer: v3Authorizer,
        domainExtension: domainExt,
        tokenScope: 'mcp:read',
      });
      assert.equal(directDenied.allowed, false);
      assert.equal(directDenied.reason, 'policy_denied');

      // (d) P2-1 items 1 & 2: CERBOS_MODE=http enforces external data_source DENY in BOTH custom MCP ctx.checkDataSourceAction AND starter tools
      let denyOrdersReadExternally = true;
      const mockCerbos = createServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            readonly resources?: Array<{
              readonly resource: { readonly kind: string; readonly id?: string };
              readonly actions: readonly string[];
            }>;
          };
          if (req.url === '/api/check/resources') {
            const results = (parsed.resources ?? []).map((entry) => {
              const actions: Record<string, 'EFFECT_ALLOW' | 'EFFECT_DENY'> = {};
              for (const action of entry.actions) {
                if (
                  entry.resource.kind === 'data_source' &&
                  entry.resource.id === 'orders' &&
                  denyOrdersReadExternally &&
                  (action === 'read' || action === 'write')
                ) {
                  actions[action] = 'EFFECT_DENY';
                } else {
                  actions[action] = 'EFFECT_ALLOW';
                }
              }
              return { resource: entry.resource, actions };
            });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ results }));
            return;
          }
          if (req.url === '/api/plan/resources') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ filter: { kind: 'KIND_ALWAYS_ALLOWED' } }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });
      await new Promise<void>((resolve) => mockCerbos.listen(0, '127.0.0.1', () => resolve()));
      const cerbosAddr = mockCerbos.address();
      assert.ok(cerbosAddr && typeof cerbosAddr !== 'string');
      const cerbosUrl = `http://127.0.0.1:${cerbosAddr.port}`;

      try {
        const httpClient = new HttpCerbosClient({ endpoint: cerbosUrl, timeoutMs: 2000 });
        const httpPdp = new ExternalCerbosHttpPdpAdapter(httpClient);
        const httpAuthorizer = new TwoLayerAuthorizer(httpPdp);

        let ctxCheckReadAllowed: boolean | null = null;
        let ctxCheckWriteAllowed: boolean | null = null;
        const starterDomainExt: ApiDomainExtension = {
          ...domainExt,
          mcpTools: [
            {
              name: 'custom_imperative_check',
              description: 'Checks orders via ctx.checkDataSourceAction',
              readOnly: true,
              inputSchema: { type: 'object', properties: {} },
              execute: async (_args, ctx) => {
                assert.ok(ctx.checkDataSourceAction);
                ctxCheckReadAllowed = ctx.checkDataSourceAction('orders', 'read').allowed;
                ctxCheckWriteAllowed = ctx.checkDataSourceAction('orders', 'write').allowed;
                return {
                  rows: [{ read: ctxCheckReadAllowed, write: ctxCheckWriteAllowed }],
                  totalCount: 1,
                };
              },
            },
          ],
          dataSourceCatalog: [
            {
              key: 'orders',
              label: { zh: '订单', en: 'Orders' },
              description: { zh: '订单表', en: 'Orders table' },
              primaryEntityType: 'order',
              sliceName: 'orders_detail',
              targetKind: 'order_row',
              permissionDataSourceKey: 'orders',
              fields: [
                { key: 'order_id', label: { zh: '编号', en: 'ID' }, type: 'string' },
                { key: 'dept_id', label: { zh: '部门', en: 'Dept' }, type: 'string' },
              ],
            },
          ],
        };
        const extRegistry = createMcpToolRegistry(starterDomainExt);

        const effectiveAllowAll = {
          ok: true as const,
          userId: 'usr_mcp_sales',
          isAdmin: false,
          isGuest: false,
          loginAllowed: true,
          allowedPages: ['overview', 'orders'],
          variables: { mode: 'all' as const, allowUnfilteredAll: true, allowedValues: ['*'] },
          dataSources: {
            orders: {
              allowed: true,
              mode: 'all' as const,
              allowedValues: ['*'],
              actions: ['read' as const, 'write' as const],
            },
          },
          permHash: 'perm_mcp_sales',
          policyRevision: 1,
          compiledAt: new Date().toISOString(),
        };

        const customRes = await executeMcpTool({
          registry: extRegistry,
          toolName: 'custom_imperative_check',
          args: {},
          session: mcpSession,
          principalOverride: manualMcpPrincipal,
          orgStore,
          cerbosRuntimeEnv: 'dev',
          cerbosService: httpPdp,
          authorizer: httpAuthorizer,
          domainExtension: starterDomainExt,
          lakeRoot,
          dataVersion: 'v1-acme',
          maxRows: 50,
          tokenScope: 'mcp:read',
          effectivePermissions: effectiveAllowAll,
        });
        assert.equal(customRes.allowed, true);
        assert.equal(ctxCheckReadAllowed, false);
        assert.equal(ctxCheckWriteAllowed, false);

        await assert.rejects(
          () =>
            executeMcpTool({
              registry: extRegistry,
              toolName: 'query_records',
              args: { dataSource: 'orders' },
              session: mcpSession,
              principalOverride: manualMcpPrincipal,
              orgStore,
              cerbosRuntimeEnv: 'dev',
              cerbosService: httpPdp,
              authorizer: httpAuthorizer,
              domainExtension: starterDomainExt,
              lakeRoot,
              dataVersion: 'v1-acme',
              maxRows: 50,
              tokenScope: 'mcp:read',
              effectivePermissions: effectiveAllowAll,
            }),
          (err: unknown) =>
            err instanceof Error &&
            (err as { readonly code?: string }).code === 'FORBIDDEN' &&
            (err as { readonly reason?: string }).reason === 'data_source_read_denied',
        );

        denyOrdersReadExternally = false;
        const starterAllowed = await executeMcpTool({
          registry: extRegistry,
          toolName: 'query_records',
          args: { dataSource: 'orders' },
          session: mcpSession,
          principalOverride: manualMcpPrincipal,
          orgStore,
          cerbosRuntimeEnv: 'dev',
          cerbosService: httpPdp,
          authorizer: httpAuthorizer,
          domainExtension: starterDomainExt,
          lakeRoot,
          dataVersion: 'v1-acme',
          maxRows: 50,
          tokenScope: 'mcp:read',
          effectivePermissions: effectiveAllowAll,
        });
        assert.equal(starterAllowed.allowed, true);
      } finally {
        mockCerbos.close();
      }

      // (e) P3-1: V3PermissionsPdp defense-in-depth (guest-before-admin on catalog target & bi_dashboard override on checkPageAccess)
      const guestAdminPrincipal: CerbosPrincipal = {
        id: 'guest_with_admin_role',
        roles: ['platform_admin'],
        attr: {
          status: 'active',
          env: 'dev',
          is_synthetic: true,
          primary_dept_id: 'dept_sales',
          dept_ids: ['dept_sales'],
          ancestor_dept_ids: [],
          allowed_dept_ids: ['*'],
          allowed_agg_dept_ids: ['*'],
          allowed_menus: ['*'],
          delegated_user_ids: [],
          allowed_project_ids: [],
          allow_detail_drilldown: true,
          perm_version: 1,
          security_epoch: 1,
          custom: { isGuest: true },
        },
      };
      const guestWriteCheck = await v3Pdp.checkResources({
        principal: guestAdminPrincipal,
        resource: { kind: 'order_row', id: 'ord_1' },
        actions: ['create', 'view_detail'],
      });
      assert.equal(guestWriteCheck.actions.create, 'EFFECT_DENY');
      assert.equal(guestWriteCheck.actions.view_detail, 'EFFECT_ALLOW');

      const overriddenPdp = new V3PermissionsPdp({
        catalog: ZERO_CERBOS_CATALOG,
        slices: ZERO_CERBOS_SLICES,
        columnWhitelists: ZERO_CERBOS_WHITELISTS,
        declarativePolicies: [
          ...DEFAULT_PLATFORM_POLICIES,
          {
            id: 'override.bi_dashboard',
            kind: 'resource',
            resource: 'bi_dashboard',
            version: 'v1',
            layer: 'layer1_summary',
            rules: [
              {
                actions: ['view_summary'],
                roles: ['platform_admin'],
                effect: 'EFFECT_DENY',
              },
            ],
          },
        ],
      });
      const adminPageCheck = await overriddenPdp.checkPageAccess({
        principal: {
          id: 'usr_admin_override',
          roles: ['platform_admin'],
          attr: {
            status: 'active',
            env: 'dev',
            is_synthetic: true,
            primary_dept_id: 'dept_sales',
            dept_ids: ['dept_sales'],
            ancestor_dept_ids: [],
            allowed_dept_ids: ['*'],
            allowed_agg_dept_ids: ['*'],
            allowed_menus: ['*'],
            delegated_user_ids: [],
            allowed_project_ids: [],
            allow_detail_drilldown: true,
            perm_version: 1,
            security_epoch: 1,
            custom: {},
          },
        },
        pageId: 'overview',
      });
      assert.equal(adminPageCheck.allowed, false);
      assert.equal(adminPageCheck.reason, 'declarative_policy_denied');
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
