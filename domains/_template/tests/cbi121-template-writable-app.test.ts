import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  resolveBrandName,
  type BiDomainPlugin,
  type BiShellRuntimeContext,
  type CerbosPrincipal,
  type DeviceAuthorizationResponse,
  type DeviceTokenResponse,
  type DomainSqlExecutor,
  type EffectivePermissionsResponse,
} from '@local-bi/contracts';
import {
  ENTITY_TRIPLES_TABLE,
  compileGenericDataSourcePermissionsWhere,
  createDomainDbExecutor,
  createPlatformServer,
  filterRowsWithGenericDataSourcePermissions,
  InMemoryControlPlaneStore,
  resolveAuthConfigFromEnv,
} from '../../../packages/platform-core/src/index.ts';
import { createTemplateApiExtension } from '../api/index.ts';
import { createTemplateMcpTools } from '../api/mcp-tools.ts';
import {
  TEMPLATE_SEED_RECORDS,
  canAccessTemplateRecordByV3Rls,
  createTemplateRecordStore,
  filterTemplateRecordsByV3Rls,
  isValidIsoCalendarDate,
} from '../api/records-store.ts';
import { TEMPLATE_PERMISSIONS_CATALOG } from '../contracts/index.ts';

const TEST_SECRET = 'cbi121-template-writable-app-secret-at-least-32-bytes';

function extractCookiePair(setCookieHeaders: readonly string[], name: string): string {
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq) === name) {
      return first;
    }
  }
  throw new Error(`Missing Set-Cookie for ${name}`);
}

async function loginMock(baseUrl: string, personaId: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200);
  return extractCookiePair(res.headers.getSetCookie(), 'bi_sid');
}

async function issueDeviceToken(
  baseUrl: string,
  cookie: string,
  scope: string,
): Promise<DeviceTokenResponse> {
  const codeRes = await fetch(`${baseUrl}/api/auth/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'bi-mcp-cli', scope }),
  });
  assert.equal(codeRes.status, 200);
  const authz = (await codeRes.json()) as DeviceAuthorizationResponse;

  const verifyRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: baseUrl },
    body: JSON.stringify({ user_code: authz.user_code, decision: 'approve' }),
  });
  assert.equal(verifyRes.status, 200);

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
  return (await tokenRes.json()) as DeviceTokenResponse;
}

function countParquetFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  let count = 0;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      count += countParquetFiles(full);
    } else if (entry.toLowerCase().endsWith('.parquet')) {
      count += 1;
    }
  }
  return count;
}

async function seedTemplateV3Permissions(
  store: InMemoryControlPlaneStore,
  domainId: string,
): Promise<void> {
  const nowIso = '2026-12-16T00:00:00.000Z';
  await store.savePermissionsConfig(
    domainId,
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
          name: 'North Writer Full CRUD',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'role', operator: 'in', values: ['role_north_writer'] }],
          },
          pageConfigs: { overview: {}, records: {}, analytics: {} },
          dataSourcePolicies: {
            work_items: {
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
                      valueSource: {
                        kind: 'literal',
                        values: ['org_north'],
                        orgTreeMode: 'self_and_descendants',
                      },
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
          name: 'South Reader Only',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'role', operator: 'in', values: ['role_south_reader'] }],
          },
          pageConfigs: { overview: {}, records: {} },
          dataSourcePolicies: {
            work_items: {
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
                      valueSource: {
                        kind: 'literal',
                        values: ['org_south'],
                        orgTreeMode: 'self_and_descendants',
                      },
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
    'CBI121_SEED_V3',
  );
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
      userId: 'usr_synth_admin',
      displayName: 'Synth Admin',
      departmentId: 'org_north',
      departmentName: 'North Division',
      ancestorDeptIds: ['org_north'],
      roles: ['platform_admin'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: true,
      externalProvider: 'mock',
      externalSubjectId: 'synth-admin',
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

const LEGACY_DOMAIN_TOKEN = ['cloud', 'wise'].join('');

describe('CBI-121: Upgraded starter domain template (@local-bi/app-shell + Writable HTTP/MCP + Generic V3 RLS + Zero Parquet)', () => {
  test('mounts declaratively onto @local-bi/app-shell (zero renderApp, /device mcp:write, V3 PermissionsPage, FilterBar/DisplayMenu CRUD)', async () => {
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    if (!globalThis.document) {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: { createElement: () => ({}) },
      });
    }
    let templateWebPlugin: BiDomainPlugin;
    let AppShellHost: (typeof import('@local-bi/app-shell/shell'))['AppShellHost'];
    let ToastStackProvider: (typeof import('@local-bi/app-shell/shell'))['ToastStackProvider'];
    let hasWriteScope: (typeof import('@local-bi/app-shell/shell'))['hasWriteScope'];
    try {
      const [webMod, appShellMod] = await Promise.all([
        import('../web/index.tsx'),
        import('@local-bi/app-shell/shell'),
      ]);
      templateWebPlugin = webMod.templateWebPlugin;
      AppShellHost = appShellMod.AppShellHost;
      ToastStackProvider = appShellMod.ToastStackProvider;
      hasWriteScope = appShellMod.hasWriteScope;
    } finally {
      if (prevDoc) {
        Object.defineProperty(globalThis, 'document', prevDoc);
      } else {
        Reflect.deleteProperty(globalThis, 'document');
      }
    }

    assert.equal(templateWebPlugin.renderApp, undefined, 'Zero renderApp bypass allowed');
    assert.equal(templateWebPlugin.shell?.supportsMcpWrite, true);
    assert.deepEqual(
      templateWebPlugin.shell?.routes?.map((r) => r.id),
      ['overview', 'records', 'permissions', 'analytics'],
    );
    assert.equal(hasWriteScope('mcp:read'), false);
    assert.equal(hasWriteScope('mcp:read mcp:write'), true);

    const loginHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: templateWebPlugin,
        runtime: createRuntimeContext(templateWebPlugin, { authPhase: 'unauthenticated' }),
      }),
    );
    assert.equal(loginHtml.includes(resolveBrandName(templateWebPlugin.brand.name, 'zh')), true);
    assert.equal(loginHtml.toLowerCase().includes(LEGACY_DOMAIN_TOKEN), false);

    const authOverviewHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: templateWebPlugin,
        runtime: createRuntimeContext(templateWebPlugin),
      }),
    );
    assert.match(authOverviewHtml, /template-overview-page/);
    assert.match(authOverviewHtml, /sidebar-permissions-nav/);
    assert.doesNotMatch(authOverviewHtml, /sidebar-nav-permissions/);
    assert.match(authOverviewHtml, /sidebar-nav-records/);
    assert.equal(authOverviewHtml.toLowerCase().includes(LEGACY_DOMAIN_TOKEN), false);

    const recordsRoute = templateWebPlugin.shell!.routes!.find((r) => r.id === 'records')!;
    const recordsHtml = renderToStaticMarkup(
      recordsRoute.render({
        runtime: createRuntimeContext(templateWebPlugin),
        routeId: 'records',
        pathname: '/records',
        search: '',
        navigate: () => undefined,
      }) as React.ReactElement,
    );
    assert.match(recordsHtml, /template-records-page/);
    assert.match(recordsHtml, /template-create-form/);
    assert.match(recordsHtml, /Filter/);
    assert.match(recordsHtml, /Display/);

    const permissionsRoute = templateWebPlugin.shell!.routes!.find((r) => r.id === 'permissions')!;
    const permissionsHtml = renderToStaticMarkup(
      React.createElement(
        ToastStackProvider,
        null,
        permissionsRoute.render({
          runtime: createRuntimeContext(templateWebPlugin),
          routeId: 'permissions',
          pathname: '/permissions',
          search: '',
          navigate: () => undefined,
        }) as React.ReactElement,
      ),
    );
    assert.match(permissionsHtml, /template-permissions-page/);
    assert.equal(permissionsHtml.toLowerCase().includes(LEGACY_DOMAIN_TOKEN), false);
  });

  test('live server boots with ZERO Parquet: controlled writable HTTP CRUD + CSRF + V3 DataSourceAction + generic V3 RLS + writable MCP (mcp:read 403 / mcp:write 200) + audit trail', async () => {
    const emptyLakeRoot = mkdtempSync(join(tmpdir(), 'cbi121-zero-parquet-'));
    const controlPlaneStore = new InMemoryControlPlaneStore();
    const apiExtension = createTemplateApiExtension();

    assert.equal(apiExtension.filterRowsByDataSourcePermissions, undefined);
    assert.equal(apiExtension.compileDataSourcePermissionsWhere, undefined);
    assert.equal(typeof apiExtension.registerRoutes, 'function');

    await seedTemplateV3Permissions(controlPlaneStore, apiExtension.domainId);
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    });

    const server = createPlatformServer({
      domainExtension: apiExtension,
      lakeRoot: emptyLakeRoot,
      controlPlane: { store: controlPlaneStore },
      auth: { config: authConfig },
    });

    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const analystCookie = await loginMock(baseUrl, 'synth-analyst');
      const viewerCookie = await loginMock(baseUrl, 'synth-viewer');

      // 1. Controlled writable HTTP routes: Auth + CSRF + V3 DataSourceAction + V3 RLS
      assert.equal((await fetch(`${baseUrl}/api/domain/records`)).status, 401);

      const csrfDenied = await fetch(`${baseUrl}/api/domain/records`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: analystCookie,
          origin: 'https://untrusted.example.com',
        },
        body: JSON.stringify({
          title: 'CSRF Blocked',
          org_unit: 'org_north_ops_t1_pod_a',
          category: 'OPS',
        }),
      });
      assert.equal(csrfDenied.status, 403);
      assert.equal(((await csrfDenied.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

      const viewerCreate = await fetch(`${baseUrl}/api/domain/records`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: viewerCookie, origin: baseUrl },
        body: JSON.stringify({
          title: 'Viewer Denied',
          org_unit: 'org_south_support',
          category: 'SUPPORT',
        }),
      });
      assert.equal(viewerCreate.status, 403);

      const crossOrgCreate = await fetch(`${baseUrl}/api/domain/records`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: analystCookie, origin: baseUrl },
        body: JSON.stringify({
          title: 'Cross-Org Blocked',
          org_unit: 'org_south_support_desk_pod_a',
          category: 'OPS',
        }),
      });
      assert.equal(crossOrgCreate.status, 403);

      const invalidDateRes = await fetch(`${baseUrl}/api/domain/records`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: analystCookie, origin: baseUrl },
        body: JSON.stringify({
          title: 'Invalid Date Rejected',
          org_unit: 'org_north_ops_t1_pod_a',
          category: 'OPS',
          biz_date: '2026-99-99',
        }),
      });
      assert.equal(invalidDateRes.status, 400);
      assert.equal(((await invalidDateRes.json()) as { code: string }).code, 'INVALID_REQUEST');

      const missingRecRes = await fetch(`${baseUrl}/api/domain/records/NO-SUCH-RECORD`, {
        headers: { cookie: analystCookie },
      });
      assert.equal(missingRecRes.status, 404);
      assert.equal(((await missingRecRes.json()) as { code: string }).code, 'RECORD_NOT_FOUND');

      const createRes = await fetch(`${baseUrl}/api/domain/records`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: analystCookie, origin: baseUrl },
        body: JSON.stringify({
          title: 'North Pod A Deployment',
          org_unit: 'org_north_ops_t1_pod_a',
          category: 'OPS',
          metric_value: 250.5,
        }),
      });
      assert.equal(createRes.status, 201);
      const createPayload = (await createRes.json()) as {
        storageMode: string;
        record: { id: string; org_unit: string; status: string; version?: number };
      };
      assert.equal(createPayload.storageMode, 'memory_triple');
      const created = createPayload.record;
      assert.ok(created.id);
      assert.equal(created.org_unit, 'org_north_ops_t1_pod_a');
      assert.equal(created.version, 1);

      const analystTriplesRes = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(created.id)}/triples`,
        { headers: { cookie: analystCookie } },
      );
      assert.equal(analystTriplesRes.status, 200);
      const analystTriplesBody = (await analystTriplesRes.json()) as {
        storageMode: string;
        version: number;
        triples: Array<{ predicate: string; objectType: string; objectText: string | null; objectNum: number | null }>;
      };
      assert.equal(analystTriplesBody.storageMode, 'memory_triple');
      assert.equal(analystTriplesBody.version, 1);
      assert.ok(
        analystTriplesBody.triples.some(
          (t) => t.predicate === 'title' && t.objectType === 'text' && t.objectText === 'North Pod A Deployment',
        ),
      );
      assert.ok(
        analystTriplesBody.triples.some(
          (t) => t.predicate === 'metric_value' && t.objectType === 'num' && t.objectNum === 250.5,
        ),
      );

      const viewerTriplesRes = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(created.id)}/triples`,
        { headers: { cookie: viewerCookie } },
      );
      assert.equal(viewerTriplesRes.status, 403);

      const analystListRes = await fetch(`${baseUrl}/api/domain/records`, {
        headers: { cookie: analystCookie },
      });
      assert.equal(analystListRes.status, 200);
      const analystList = (await analystListRes.json()) as {
        records: Array<{ id: string; org_unit: string }>;
        storageMode: string;
      };
      assert.equal(analystList.storageMode, 'memory_triple');
      assert.ok(analystList.records.some((r) => r.id === created.id));
      assert.equal(
        analystList.records.some((r) => r.org_unit.startsWith('org_south')),
        false,
      );

      const viewerListRes = await fetch(`${baseUrl}/api/domain/records`, {
        headers: { cookie: viewerCookie },
      });
      assert.equal(viewerListRes.status, 200);
      const viewerList = (await viewerListRes.json()) as {
        records: Array<{ id: string; org_unit: string }>;
      };
      assert.ok(viewerList.records.length > 0);
      assert.equal(
        viewerList.records.every((r) => r.org_unit.startsWith('org_south')),
        true,
      );

      const viewerDirectNorth = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(created.id)}`,
        { headers: { cookie: viewerCookie } },
      );
      assert.equal(viewerDirectNorth.status, 403);

      const crossOrgPatch = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(created.id)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', cookie: analystCookie, origin: baseUrl },
          body: JSON.stringify({ org_unit: 'org_south' }),
        },
      );
      assert.equal(crossOrgPatch.status, 403);

      const stalePatchRes = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(created.id)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', cookie: analystCookie, origin: baseUrl },
          body: JSON.stringify({ status: 'CLOSED', expected_version: 99 }),
        },
      );
      assert.equal(stalePatchRes.status, 409);

      const patchRes = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(created.id)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', cookie: analystCookie, origin: baseUrl },
          body: JSON.stringify({ status: 'CLOSED', expected_version: 1 }),
        },
      );
      assert.equal(patchRes.status, 200);
      const patchedBody = (await patchRes.json()) as {
        storageMode: string;
        record: { status: string; version?: number };
      };
      assert.equal(patchedBody.storageMode, 'memory_triple');
      assert.equal(patchedBody.record.status, 'CLOSED');
      assert.equal(patchedBody.record.version, 2);

      const emptyVerDelRes = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(created.id)}?expected_version=`,
        {
          method: 'DELETE',
          headers: { cookie: analystCookie, origin: baseUrl },
        },
      );
      assert.equal(emptyVerDelRes.status, 400);

      const staleDelRes = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(created.id)}?expected_version=99`,
        {
          method: 'DELETE',
          headers: { cookie: analystCookie, origin: baseUrl },
        },
      );
      assert.equal(staleDelRes.status, 409);

      const delRes = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(created.id)}?expected_version=2`,
        {
          method: 'DELETE',
          headers: { cookie: analystCookie, origin: baseUrl },
        },
      );
      assert.equal(delRes.status, 200);

      // 2. Generic V3 RLS SQL+JS compiler directly on TEMPLATE_PERMISSIONS_CATALOG
      const effRes = await fetch(`${baseUrl}/api/permissions/effective`, {
        headers: { cookie: analystCookie },
      });
      assert.equal(effRes.status, 200);
      const effPerms = (await effRes.json()) as EffectivePermissionsResponse;
      const analystPrincipal: CerbosPrincipal = {
        id: 'usr_synth_analyst',
        roles: ['platform_user'],
        attr: {
          status: 'active',
          env: 'dev',
          is_synthetic: true,
          primary_dept_id: 'org_north',
          dept_ids: ['org_north'],
          ancestor_dept_ids: ['org_north'],
          allowed_dept_ids: ['DEPT_NORTH'],
          allowed_agg_dept_ids: ['*'],
          allowed_menus: ['overview', 'records'],
          delegated_user_ids: [],
          allowed_project_ids: [],
          allow_detail_drilldown: true,
          perm_version: 1,
          security_epoch: 1,
          custom: {},
        },
      };
      const compiledSql = compileGenericDataSourcePermissionsWhere({
        catalog: TEMPLATE_PERMISSIONS_CATALOG,
        columnWhitelists: apiExtension.columnWhitelists,
        targetKind: 'ledger_row',
        activeDataSourceKey: 'work_items',
        principal: analystPrincipal,
        dataSourcePermissions: effPerms.dataSources,
        availableColumns: ['org_unit', 'attribution_dept'],
      });
      assert.ok(compiledSql && compiledSql.allowed);
      assert.notEqual(compiledSql.sql.trim(), '1 = 0');

      const filteredJs = filterRowsWithGenericDataSourcePermissions({
        catalog: TEMPLATE_PERMISSIONS_CATALOG,
        columnWhitelists: apiExtension.columnWhitelists,
        targetKind: 'ledger_row',
        activeDataSourceKey: 'work_items',
        principal: analystPrincipal,
        dataSourcePermissions: effPerms.dataSources,
        rows: [
          { id: 'N1', org_unit: 'org_north_ops_t1_pod_a' },
          { id: 'S1', org_unit: 'org_south_support_desk_pod_a' },
        ],
      });
      assert.deepEqual(
        filteredJs.map((r) => r.id),
        ['N1'],
      );

      // 3. MCP Device Flow: mcp:read rejected (403) on writable tool, mcp:write allowed (200)
      const readToken = await issueDeviceToken(baseUrl, analystCookie, 'mcp:read');
      const writeToken = await issueDeviceToken(baseUrl, analystCookie, 'mcp:read mcp:write');
      const viewerWriteToken = await issueDeviceToken(baseUrl, viewerCookie, 'mcp:read mcp:write');

      const summaryRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${readToken.access_token}`,
        },
        body: JSON.stringify({ name: 'query_template_summary', arguments: {} }),
      });
      assert.equal(summaryRes.status, 200);
      const summaryBody = (await summaryRes.json()) as { data: { rows: unknown[] } };
      assert.ok(summaryBody.data.rows.length > 0);

      // V3-authorized read-only viewer (scoped to org_south) succeeds 200 on list_template_records
      const viewerReadToken = await issueDeviceToken(baseUrl, viewerCookie, 'mcp:read');
      const viewerListMcpRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${viewerReadToken.access_token}`,
        },
        body: JSON.stringify({ name: 'list_template_records', arguments: {} }),
      });
      assert.equal(viewerListMcpRes.status, 200);
      const viewerListMcpBody = (await viewerListMcpRes.json()) as {
        data: { records: Array<{ org_unit: string }> };
      };
      assert.ok(viewerListMcpBody.data.records.length > 0);
      assert.equal(
        viewerListMcpBody.data.records.every((r) => r.org_unit.startsWith('org_south')),
        true,
      );

      const readScopeWrite = await fetch(`${baseUrl}/api/mcp/tools/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${readToken.access_token}`,
        },
        body: JSON.stringify({
          name: 'create_template_record',
          arguments: { title: 'Blocked Read Token', org_unit: 'org_north_ops_t1', category: 'OPS' },
        }),
      });
      assert.equal(readScopeWrite.status, 403);
      assert.equal(((await readScopeWrite.json()) as { code: string }).code, 'MCP_WRITE_SCOPE_REQUIRED');

      const viewerMcpWrite = await fetch(`${baseUrl}/api/mcp/tools/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${viewerWriteToken.access_token}`,
        },
        body: JSON.stringify({
          name: 'create_template_record',
          arguments: { title: 'Blocked Viewer', org_unit: 'org_south_support', category: 'SUPPORT' },
        }),
      });
      assert.equal(viewerMcpWrite.status, 403);

      const mcpCreateRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${writeToken.access_token}`,
        },
        body: JSON.stringify({
          name: 'create_template_record',
          arguments: {
            title: 'MCP Created Work Item',
            org_unit: 'org_north_ops_t1_pod_a',
            category: 'OPS',
            metric_value: 333,
          },
        }),
      });
      assert.equal(mcpCreateRes.status, 200);
      const mcpCreateBody = (await mcpCreateRes.json()) as {
        readOnly: boolean;
        data: { created: { id: string } };
      };
      assert.equal(mcpCreateBody.readOnly, false);
      const mcpRecordId = mcpCreateBody.data.created.id;

      const rpcUpdateRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${writeToken.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'rpc-upd',
          method: 'tools/call',
          params: {
            name: 'update_template_record',
            arguments: { id: mcpRecordId, status: 'CLOSED', expected_version: 1 },
          },
        }),
      });
      assert.equal(rpcUpdateRes.status, 200);
      const rpcUpdateBody = (await rpcUpdateRes.json()) as {
        result: { isError: boolean; structuredContent: { data: { updated: { status: string } } } };
      };
      assert.equal(rpcUpdateBody.result.isError, false);
      assert.equal(rpcUpdateBody.result.structuredContent.data.updated.status, 'CLOSED');

      const mcpDeleteRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${writeToken.access_token}`,
        },
        body: JSON.stringify({
          name: 'delete_template_record',
          arguments: { id: mcpRecordId, expected_version: 2 },
        }),
      });
      assert.equal(mcpDeleteRes.status, 200);

      const audits = await controlPlaneStore.listAuditLogs({ limit: 200 });
      const createAllowAudits = audits.filter(
        (a) => a.eventAction === 'TEMPLATE_RECORD_CREATE' && a.decision === 'ALLOW',
      );
      assert.equal(createAllowAudits.length, 1, 'DomainRouter must emit exactly one ALLOW audit per HTTP create');
      assert.ok(
        audits.some(
          (a) =>
            a.channel === 'MCP' &&
            a.eventAction === 'MCP_TOOL_CALL' &&
            a.decision === 'DENY' &&
            a.detail?.reason === 'mcp_write_scope_required',
        ),
      );
      assert.ok(
        audits.some(
          (a) =>
            a.channel === 'MCP' &&
            a.eventAction === 'MCP_TOOL_CALL' &&
            a.decision === 'ALLOW' &&
            a.detail?.toolName === 'create_template_record' &&
            a.detail?.readOnly === false,
        ),
      );
      assert.equal(countParquetFiles(emptyLakeRoot), 0);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(emptyLakeRoot, { recursive: true, force: true });
    }
  });

  test('controlled writable HTTP route delegates parameterized PG Triple-Store SQL to injected DomainSqlExecutor (domainDb)', async () => {
    const emptyLakeRoot = mkdtempSync(join(tmpdir(), 'cbi121-domain-db-'));
    const queries: Array<{ readonly sql: string; readonly params: readonly unknown[] }> = [];
    const tripleTable = new Map<string, Record<string, unknown>>();
    const tripleKey = (r: Record<string, unknown>) =>
      `${String(r.domain_id)}\u0000${String(r.entity_type)}\u0000${String(r.subject_id)}\u0000${String(r.predicate)}`;

    const runTripleQuery = async (
      store: Map<string, Record<string, unknown>>,
      sql: string,
      params: readonly unknown[] = [],
    ) => {
      queries.push({ sql, params });
      const upper = sql.trim().toUpperCase();
      if (upper.startsWith('SELECT PG_ADVISORY_XACT_LOCK(')) {
        return { rowCount: 1, rows: [{ pg_advisory_xact_lock: '' } as never] };
      }
      if (upper.startsWith('INSERT INTO')) {
        const row: Record<string, unknown> = {
          domain_id: params[0],
          entity_type: params[1],
          subject_id: params[2],
          predicate: params[3],
          object_type: params[4],
          object_text: params[5],
          object_num: params[6],
          object_bool: params[7],
          object_json: typeof params[8] === 'string' ? JSON.parse(params[8]) : params[8],
          object_ref: params[9],
          version: params[10],
          created_at: params[11],
          updated_at: params[12],
          updated_by: params[13],
        };
        store.set(tripleKey(row), row);
        return { rowCount: 1, rows: [structuredClone(row) as never] };
      }
      if (upper.startsWith('UPDATE')) {
        let count = 0;
        for (const row of store.values()) {
          if (
            row.domain_id === params[0] &&
            row.entity_type === params[1] &&
            row.subject_id === params[2] &&
            row.version !== params[3]
          ) {
            row.version = params[3];
            row.updated_at = params[4];
            row.updated_by = params[5];
            count += 1;
          }
        }
        return { rowCount: count, rows: [] };
      }
      if (upper.startsWith('DELETE FROM')) {
        let count = 0;
        for (const [k, row] of Array.from(store.entries())) {
          if (row.domain_id === params[0] && row.entity_type === params[1] && row.subject_id === params[2]) {
            store.delete(k);
            count += 1;
          }
        }
        return { rowCount: count, rows: count > 0 ? [{ subject_id: params[2] } as never] : [] };
      }
      if (upper.startsWith('SELECT')) {
        const matched = Array.from(store.values()).filter(
          (r) =>
            r.domain_id === params[0] &&
            r.entity_type === params[1] &&
            (params.length < 3 || r.subject_id === params[2]),
        );
        return { rowCount: matched.length, rows: matched.map((r) => structuredClone(r) as never) };
      }
      return { rowCount: 0, rows: [] };
    };

    const rawDomainDb: DomainSqlExecutor = {
      async query(sql, params = []) {
        return runTripleQuery(tripleTable, sql, params);
      },
      async withTransaction(fn) {
        const snapshot = new Map<string, Record<string, unknown>>();
        for (const [k, v] of tripleTable.entries()) snapshot.set(k, structuredClone(v));
        const tx: DomainSqlExecutor = {
          async query(sql, params = []) {
            return runTripleQuery(snapshot, sql, params);
          },
        };
        const result = await fn(tx);
        tripleTable.clear();
        for (const [k, v] of snapshot.entries()) tripleTable.set(k, v);
        return result;
      },
    };
    const fakeDomainDb = createDomainDbExecutor({ executor: rawDomainDb });

    const server = createPlatformServer({
      domainExtension: createTemplateApiExtension(),
      lakeRoot: emptyLakeRoot,
      domainDb: { executor: fakeDomainDb },
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          COOKIE_SECURE: 'false',
        }),
      },
    });

    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const adminCookie = await loginMock(baseUrl, 'synth-admin');
      const res = await fetch(`${baseUrl}/api/domain/records`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie, origin: baseUrl },
        body: JSON.stringify({
          title: 'PG Parameterized Write',
          org_unit: 'org_north',
          category: 'OPS',
          metric_value: 42,
        }),
      });
      assert.equal(res.status, 201);
      const body = (await res.json()) as {
        storageMode: string;
        record: { id: string; title: string; version?: number };
      };
      assert.equal(body.storageMode, 'pg_triple_store');
      assert.equal(body.record.title, 'PG Parameterized Write');
      assert.equal(body.record.version, 1);
      assert.ok(queries.some((q) => q.sql.includes(`INSERT INTO ${ENTITY_TRIPLES_TABLE}`)));

      const triplesRes = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(body.record.id)}/triples`,
        { headers: { cookie: adminCookie } },
      );
      assert.equal(triplesRes.status, 200);
      const triplesBody = (await triplesRes.json()) as {
        storageMode: string;
        version: number;
        triples: Array<{ predicate: string; objectText: string | null }>;
      };
      assert.equal(triplesBody.storageMode, 'pg_triple_store');
      assert.equal(triplesBody.version, 1);
      assert.ok(
        triplesBody.triples.some((t) => t.predicate === 'title' && t.objectText === 'PG Parameterized Write'),
      );

      const staleRes = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(body.record.id)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', cookie: adminCookie, origin: baseUrl },
          body: JSON.stringify({ status: 'CLOSED', expected_version: 5 }),
        },
      );
      assert.equal(staleRes.status, 409);

      const okPatchRes = await fetch(
        `${baseUrl}/api/domain/records/${encodeURIComponent(body.record.id)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', cookie: adminCookie, origin: baseUrl },
          body: JSON.stringify({ status: 'CLOSED', expected_version: 1 }),
        },
      );
      assert.equal(okPatchRes.status, 200);
      const okPatchBody = (await okPatchRes.json()) as {
        storageMode: string;
        record: { status: string; version?: number };
      };
      assert.equal(okPatchBody.storageMode, 'pg_triple_store');
      assert.equal(okPatchBody.record.status, 'CLOSED');
      assert.equal(okPatchBody.record.version, 2);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(emptyLakeRoot, { recursive: true, force: true });
    }
  });

  test('V3 RLS security hardening: org_exact / org_self_and_ancestors hierarchy isolation, anti-owner_name spoofing, dynamic orgTreeNodes, lake summary RLS, inactive principal deny & collision-free IDs', async () => {
    const basePerms = (
      condition: Record<string, unknown>,
      overrides: Partial<EffectivePermissionsResponse> = {},
    ): EffectivePermissionsResponse => ({
      ok: true,
      userId: 'usr_synth_analyst',
      isAdmin: false,
      isGuest: false,
      loginAllowed: true,
      permHash: 'test-hash',
      policyRevision: 1,
      allowedPages: ['overview', 'records'],
      variables: {
        mode: 'manual',
        allowUnfilteredAll: false,
        allowedValues: [],
      },
      dataSources: {
        work_items: {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          actions: ['read', 'create', 'update', 'delete'],
          expressions: [
            {
              combinator: 'all',
              conditions: [condition as never],
            },
          ],
        },
      },
      ...overrides,
    });

    // 1. org_exact on org_north matches ONLY TPL-005 (not deep children with attribution_dept=DEPT_NORTH)
    const exactNorth = filterTemplateRecordsByV3Rls(TEMPLATE_SEED_RECORDS, {
      isAdmin: false,
      effectivePermissions: basePerms({
        field: 'org_unit',
        fieldType: 'org_hierarchy',
        operator: 'in',
        orgTreeMode: 'exact',
        values: ['org_north'],
      }),
    });
    assert.deepEqual(
      exactNorth.map((r) => r.id),
      ['TPL-005'],
    );

    // 2. org_self_and_ancestors on org_north_ops_t1_pod_a includes TPL-001 & TPL-005 and EXCLUDES sibling TPL-003
    const selfAndAncestors = filterTemplateRecordsByV3Rls(TEMPLATE_SEED_RECORDS, {
      isAdmin: false,
      effectivePermissions: basePerms({
        field: 'org_unit',
        fieldType: 'org_hierarchy',
        operator: 'org_subtree_of',
        orgTreeMode: 'self_and_ancestors',
        values: ['org_north_ops_t1_pod_a'],
      }),
    });
    assert.equal(selfAndAncestors.some((r) => r.id === 'TPL-001'), true);
    assert.equal(selfAndAncestors.some((r) => r.id === 'TPL-005'), true);
    assert.equal(selfAndAncestors.some((r) => r.id === 'TPL-003'), false);

    // 3. owner_name spoofing MUST NOT satisfy assignee_id = current user
    const spoofedRow = {
      ...TEMPLATE_SEED_RECORDS[0]!,
      assignee_id: 'usr_ceo',
      owner_name: 'usr_attacker',
    };
    const spoofAllowed = canAccessTemplateRecordByV3Rls(spoofedRow, {
      isAdmin: false,
      effectivePermissions: basePerms({
        field: 'assignee_id',
        fieldType: 'user_id',
        operator: 'eq',
        values: ['usr_attacker'],
      }),
    });
    assert.equal(spoofAllowed, false);

    // 4. Dynamic orgTreeNodes attached on principal resolve child org units under org_north
    const dynamicChildRow = {
      ...TEMPLATE_SEED_RECORDS[0]!,
      id: 'TPL-DYN',
      org_unit: 'org_north_dynamic_lab',
      attribution_dept: 'DEPT_OTHER',
    };
    const dynamicPrincipal: CerbosPrincipal = {
      id: 'usr_synth_analyst',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        env: 'dev',
        is_synthetic: true,
        primary_dept_id: 'org_north',
        dept_ids: ['org_north'],
        ancestor_dept_ids: ['org_north'],
        allowed_dept_ids: ['*'],
        allowed_agg_dept_ids: ['*'],
        allowed_menus: ['overview', 'records'],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: true,
        perm_version: 1,
        security_epoch: 1,
        custom: {
          orgTreeNodes: [
            {
              key: 'org_north_dynamic_lab',
              canonicalId: 'org_north_dynamic_lab',
              parentKey: 'org_north',
              depth: 2,
            },
          ],
        },
      },
    };
    assert.equal(
      canAccessTemplateRecordByV3Rls(dynamicChildRow, {
        isAdmin: false,
        effectivePermissions: basePerms({
          field: 'org_unit',
          fieldType: 'org_hierarchy',
          operator: 'org_subtree_of',
          orgTreeMode: 'self_and_descendants',
          values: ['org_north'],
        }),
        principal: dynamicPrincipal,
      }),
      true,
    );

    // 5. query_template_summary applies V3 RLS to lake summary_cube rows (zero cross-org leak)
    const tools = createTemplateMcpTools(createTemplateRecordStore());
    const summaryTool = tools.find((t) => t.name === 'query_template_summary')!;
    const createTool = tools.find((t) => t.name === 'create_template_record')!;
    const northOnlyPerms = basePerms({
      field: 'org_unit',
      fieldType: 'org_hierarchy',
      operator: 'org_subtree_of',
      orgTreeMode: 'self_and_descendants',
      values: ['org_north'],
    });
    const lakeSummaryRes = (await summaryTool.execute?.(
      {},
      {
        domainId: 'template-demo',
        dataVersion: 'test-v1',
        whereSql: '1 = 1',
        whereParams: [],
        principal: dynamicPrincipal,
        effectivePermissions: northOnlyPerms,
        maxRows: 50,
        readSliceRows: async () => [
          { attribution_dept: 'DEPT_NORTH', category: 'OPS', status: 'OPEN', item_count: 2, metric_total: 100, is_synthetic: true },
          { attribution_dept: 'DEPT_SOUTH', category: 'SUPPORT', status: 'OPEN', item_count: 3, metric_total: 200, is_synthetic: true },
        ],
      },
    )) as { rows: Array<{ attribution_dept: string }> };
    assert.deepEqual(
      lakeSummaryRes.rows.map((r) => r.attribution_dept),
      ['DEPT_NORTH'],
    );

    // 6. Inactive principal is rejected on writable MCP tools
    const inactivePrincipal: CerbosPrincipal = {
      ...dynamicPrincipal,
      attr: { ...dynamicPrincipal.attr, status: 'inactive' },
    };
    await assert.rejects(
      () =>
        Promise.resolve(
          createTool.execute?.(
            { title: 'Inactive Blocked', org_unit: 'org_north', category: 'OPS' },
            {
              domainId: 'template-demo',
              dataVersion: 'test-v1',
              whereSql: '1 = 1',
              whereParams: [],
              principal: inactivePrincipal,
              effectivePermissions: basePerms({}, { isAdmin: true }),
              maxRows: 50,
              readSliceRows: async () => [],
            },
          ),
        ),
      /inactive/i,
    );

    // 7. Collision-free UUID IDs across fresh stores + strict calendar date validation
    const storeA = createTemplateRecordStore();
    const storeB = createTemplateRecordStore();
    const recA = await storeA.create(
      { title: 'A', org_unit: 'org_north', category: 'OPS' },
      { userId: 'usr_1', displayName: 'User 1' },
    );
    const recB = await storeB.create(
      { title: 'B', org_unit: 'org_north', category: 'OPS' },
      { userId: 'usr_1', displayName: 'User 1' },
    );
    assert.notEqual(recA.id, recB.id);
    assert.equal(isValidIsoCalendarDate('2026-12-16'), true);
    assert.equal(isValidIsoCalendarDate('2026-99-99'), false);
    assert.equal(isValidIsoCalendarDate('2026-02-30'), false);
  });
});
