import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  PLATFORM_ADMIN_ROLE_ID,
  type ApiDomainExtension,
  type DomainPermissionsCatalog,
  type PermissionsPolicyConfig,
  type PlatformStatusResponse,
  type ReportRoutineRecord,
} from '@local-bi/contracts';
import {
  BUILTIN_ADMIN_ROLE,
  BUILTIN_DEFAULT_ROLE,
  createDefaultPermissionsConfig,
  createMockIdentityProvider,
  createPlatformServer,
  executeReportRoutine,
  InMemoryControlPlaneStore,
  LastAdminLockoutError,
  PostgresControlPlaneStore,
  resolveAiEnabledFromEnv,
  resolveAuthConfigFromEnv,
  resolvePlatformAiEnabled,
  synthesizeReportAnalysis,
  type ApiDomainExtensionWithBackendSpi,
  type DomainDefaultPermissionsFactory,
  type PgPoolLike,
  type PgQueryResult,
  type PgSqlExecutor,
} from '../src/index.ts';
import { createVercelHandler } from '../../../apps/api/src/vercel-handler.ts';

const TEST_CATALOG: DomainPermissionsCatalog = {
  pages: [
    { id: 'overview', label: { zh: '工作台', en: 'Overview' }, group: 'overview' },
    { id: 'inspections', label: { zh: '巡检', en: 'Inspections' }, group: 'core' },
    { id: 'work-orders', label: { zh: '工单', en: 'Work Orders' }, group: 'core' },
    { id: 'reports', label: { zh: '报告', en: 'Reports' }, group: 'analytics' },
  ],
  departmentOptions: [
    { key: 'org_root', canonicalId: 'org_root', label: { zh: '集团运营总部', en: 'Operations HQ' }, level: 0 },
    { key: 'org_east', canonicalId: 'org_east', label: { zh: '华东园区', en: 'East Region' }, level: 1, parentKey: 'org_root' },
    { key: 'org_east_safety', canonicalId: 'org_east_safety', label: { zh: '华东安全环保组', en: 'East Safety Team' }, level: 2, parentKey: 'org_east' },
    { key: 'org_south_ops', canonicalId: 'org_south_ops', label: { zh: '华南设施维护组', en: 'South Maintenance Team' }, level: 1, parentKey: 'org_root' },
  ],
  dataSources: [
    {
      key: 'work_orders',
      label: { zh: '工单数据', en: 'Work Orders' },
      supportedActions: ['read', 'create', 'update', 'delete', 'export'],
      fields: [
        { key: 'id', label: { zh: '编号', en: 'ID' }, type: 'string' },
        { key: 'dept_id', label: { zh: '部门', en: 'Department' }, type: 'org_hierarchy' },
        { key: 'status', label: { zh: '状态', en: 'Status' }, type: 'enum' },
      ],
    },
  ],
};

function createCustomDefaultPermissionsConfig(
  catalog: DomainPermissionsCatalog | undefined,
  ctx: { readonly authProvider: string; readonly defaultMockAllowedUserIds?: readonly string[] },
  extraUserRoles?: Readonly<Record<string, readonly string[]>>,
): PermissionsPolicyConfig {
  const base = createDefaultPermissionsConfig(catalog, {
    authProvider: ctx.authProvider,
    defaultMockAllowedUserIds: ctx.defaultMockAllowedUserIds,
  });
  return {
    ...base,
    roles: [
      BUILTIN_DEFAULT_ROLE,
      BUILTIN_ADMIN_ROLE,
      {
        id: 'role_inspector',
        name: 'Field Inspector',
        description: 'Inspects sites and views overview',
        isBuiltin: false,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: 'role_reviewer',
        name: 'Rectification Owner',
        description: 'Handles assigned remediation items',
        isBuiltin: false,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ],
    userRoleAssignments: {
      usr_synth_analyst: ['role_inspector'],
      usr_synth_viewer: ['role_reviewer'],
      ...(extraUserRoles ?? {}),
    },
    rules: [
      {
        id: 'rule_inspector_default',
        name: 'Inspector Default Rule',
        enabled: true,
        scope: {
          combinator: 'or',
          conditions: [{ dimension: 'role', operator: 'in', values: ['role_inspector'] }],
        },
        pageConfigs: {
          overview: {},
          inspections: {},
        },
        dataSourcePolicies: {
          work_orders: {
            enabled: true,
            actions: ['read', 'create'],
            recordScope: { kind: 'all' },
            fieldPermissions: { mode: 'all' },
          },
        },
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: 'rule_reviewer_default',
        name: 'Reviewer Default Rule',
        enabled: true,
        scope: {
          combinator: 'or',
          conditions: [{ dimension: 'role', operator: 'in', values: ['role_reviewer'] }],
        },
        pageConfigs: {
          overview: {},
          'work-orders': {},
        },
        dataSourcePolicies: {
          work_orders: {
            enabled: true,
            actions: ['read', 'update'],
            recordScope: { kind: 'all' },
            fieldPermissions: { mode: 'all' },
          },
        },
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ],
  };
}

async function startTestServer(
  domainExtension: ApiDomainExtensionWithBackendSpi,
  extraOptions?: {
    readonly aiEnabled?: boolean;
    readonly authMock?: Parameters<typeof createMockIdentityProvider>[0];
    readonly controlPlaneStore?: InMemoryControlPlaneStore;
    readonly createDefaultPermissionsConfig?: DomainDefaultPermissionsFactory;
    readonly reportsAiEnv?: Readonly<Record<string, string | undefined>>;
    readonly reportsAiFetchImpl?: typeof fetch;
  },
) {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'base-wave0-backend-spi-'));
  const controlPlaneStore = extraOptions?.controlPlaneStore ?? new InMemoryControlPlaneStore();
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_ALLOW_MOCK_LOGIN: 'true',
    AUTH_SESSION_SECRET: 'test-wave0-backend-spi-secret-32-chars!!',
    AUTH_ALLOWED_ORIGINS: 'http://127.0.0.1,http://localhost:3000',
  });
  const server = createPlatformServer({
    domainExtension,
    lakeRoot,
    ...(extraOptions?.aiEnabled !== undefined ? { aiEnabled: extraOptions.aiEnabled } : {}),
    ...(extraOptions?.createDefaultPermissionsConfig
      ? { createDefaultPermissionsConfig: extraOptions.createDefaultPermissionsConfig }
      : {}),
    auth: {
      config: authConfig,
      ...(extraOptions?.authMock ? { mock: extraOptions.authMock } : {}),
    },
    controlPlane: { store: controlPlaneStore },
    reports: {
      schedulerEnabled: false,
      ...(extraOptions?.reportsAiEnv ? { aiEnv: extraOptions.reportsAiEnv } : {}),
      ...(extraOptions?.reportsAiFetchImpl
        ? { aiFetchImpl: extraOptions.reportsAiFetchImpl }
        : {}),
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    controlPlaneStore,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    },
  };
}

async function mockLogin(baseUrl: string, personaId: string): Promise<{
  readonly cookie: string;
  readonly accessToken: string;
  readonly body: Record<string, unknown>;
}> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost:3000',
    },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200, `mock login failed for ${personaId}: ${res.status}`);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0] ?? '';
  const body = (await res.json()) as Record<string, unknown>;
  const accessToken = String(body.accessToken ?? '');
  return { cookie, accessToken, body };
}

describe('Wave 0B Backend SPI — BASE-01/02 createDefaultPermissionsConfig & Granular User-Role SPI', () => {
  test('custom createDefaultPermissionsConfig feeds effective permissions, granular GET, and seeding DELETE without losing sibling defaults', async () => {
    const ext: ApiDomainExtensionWithBackendSpi = {
      domainId: 'ops-spi-demo',
      permissionsCatalog: TEST_CATALOG,
      createDefaultPermissionsConfig: (catalog, ctx) =>
        createCustomDefaultPermissionsConfig(catalog, ctx),
    };
    const srv = await startTestServer(ext);
    try {
      const admin = await mockLogin(srv.baseUrl, 'synth-admin');
      const analyst = await mockLogin(srv.baseUrl, 'synth-analyst');
      const viewer = await mockLogin(srv.baseUrl, 'synth-viewer');

      // 1. Effective permissions before any config is saved come from custom factory
      const analystEffRes = await fetch(`${srv.baseUrl}/api/permissions/effective`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(analystEffRes.status, 200);
      const analystEff = (await analystEffRes.json()) as {
        allowedPages: string[];
        dataSources: Record<string, { actions?: string[] }>;
      };
      assert.deepEqual([...analystEff.allowedPages].sort(), ['inspections', 'overview']);
      assert.deepEqual([...(analystEff.dataSources.work_orders?.actions ?? [])].sort(), [
        'create',
        'read',
      ]);

      const viewerEffRes = await fetch(`${srv.baseUrl}/api/permissions/effective`, {
        headers: { authorization: `Bearer ${viewer.accessToken}` },
      });
      assert.equal(viewerEffRes.status, 200);
      const viewerEff = (await viewerEffRes.json()) as {
        allowedPages: string[];
        dataSources: Record<string, { actions?: string[] }>;
      };
      assert.deepEqual([...viewerEff.allowedPages].sort(), ['overview', 'work-orders']);
      assert.deepEqual([...(viewerEff.dataSources.work_orders?.actions ?? [])].sort(), [
        'read',
        'update',
      ]);

      // 2. Granular GET reads unsaved default assignments from createDefaultPermissionsConfig
      const getBeforeDelete = await fetch(
        `${srv.baseUrl}/api/permissions/users/usr_synth_analyst/roles`,
        { headers: { authorization: `Bearer ${admin.accessToken}` } },
      );
      assert.equal(getBeforeDelete.status, 200);
      const getBeforeBody = (await getBeforeDelete.json()) as {
        hasExplicitAssignment: boolean;
        roleIds: string[];
      };
      assert.equal(getBeforeBody.hasExplicitAssignment, true);
      assert.deepEqual(getBeforeBody.roleIds, ['role_inspector']);

      // 3. Granular DELETE on unsaved domain seeds initialConfigIfMissing and preserves sibling role assignment
      const delRes = await fetch(
        `${srv.baseUrl}/api/permissions/users/usr_synth_analyst/roles`,
        {
          method: 'DELETE',
          headers: {
            authorization: `Bearer ${admin.accessToken}`,
            origin: 'http://localhost:3000',
          },
        },
      );
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as { ok: boolean; deleted: boolean };
      assert.equal(delBody.ok, true);
      assert.equal(delBody.deleted, true);

      // Deleted user now has no explicit assignment
      const getAfterDelete = await fetch(
        `${srv.baseUrl}/api/permissions/users/usr_synth_analyst/roles`,
        { headers: { authorization: `Bearer ${admin.accessToken}` } },
      );
      assert.equal(getAfterDelete.status, 200);
      const getAfterBody = (await getAfterDelete.json()) as {
        hasExplicitAssignment: boolean;
        roleIds: string[];
      };
      assert.equal(getAfterBody.hasExplicitAssignment, false);
      assert.deepEqual(getAfterBody.roleIds, []);

      // Sibling user's default assignment was preserved when seeding on DELETE
      const siblingGet = await fetch(
        `${srv.baseUrl}/api/permissions/users/usr_synth_viewer/roles`,
        { headers: { authorization: `Bearer ${admin.accessToken}` } },
      );
      assert.equal(siblingGet.status, 200);
      const siblingBody = (await siblingGet.json()) as {
        hasExplicitAssignment: boolean;
        roleIds: string[];
      };
      assert.equal(siblingBody.hasExplicitAssignment, true);
      assert.deepEqual(siblingBody.roleIds, ['role_reviewer']);
    } finally {
      await srv.close();
    }
  });

  test('custom createDefaultPermissionsConfig granting platform_admin elevates user before config persistence', async () => {
    const ext: ApiDomainExtensionWithBackendSpi = {
      domainId: 'ops-admin-default-demo',
      permissionsCatalog: TEST_CATALOG,
      createDefaultPermissionsConfig: (catalog, ctx) =>
        createCustomDefaultPermissionsConfig(catalog, ctx, {
          usr_synth_analyst: [PLATFORM_ADMIN_ROLE_ID],
        }),
    };
    const srv = await startTestServer(ext);
    try {
      const analyst = await mockLogin(srv.baseUrl, 'synth-analyst');
      const configRes = await fetch(`${srv.baseUrl}/api/admin/permissions/config`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(configRes.status, 200);
      const configBody = (await configRes.json()) as { ok: boolean; currentAdminUserId: string };
      assert.equal(configBody.ok, true);
      assert.equal(configBody.currentAdminUserId, 'usr_synth_analyst');
    } finally {
      await srv.close();
    }
  });

  test('PostgresControlPlaneStore.deleteUserRoleAssignment seeds initialConfigIfMissing atomically and preserves Wave C epoch columns', async () => {
    const executedSql: string[] = [];
    let remainingAdminCount = 1;
    const mockExecutor: PgSqlExecutor = {
      async query<Row = Record<string, unknown>>(
        sql: string,
        _params?: readonly unknown[],
      ): Promise<PgQueryResult<Row>> {
        executedSql.push(sql);
        if (sql.includes('UPDATE auth.auth_security_epoch')) {
          return {
            rows: [
              {
                global_epoch: 1,
                mcp_enabled: true,
                kill_switch_active: false,
                policy_revision: 4,
                session_revision: 7,
                org_revision: 3,
                triggered_by: 'usr_synth_admin',
                reason: 'PERMISSIONS_USER_ROLE_DELETED',
                updated_at: new Date('2026-12-20T00:00:00.000Z').toISOString(),
              } as Row,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('INSERT INTO control.permissions_policy_config')) {
          return {
            rows: [{ domain_id: 'ops-pg-demo' } as Row],
            rowCount: 1,
          };
        }
        if (sql.includes('DELETE FROM control.user_role_assignments')) {
          return {
            rows: [{ user_id: 'usr_synth_analyst' } as Row],
            rowCount: 1,
          };
        }
        if (sql.includes('COUNT(DISTINCT lower(user_id))')) {
          return {
            rows: [{ remaining: remainingAdminCount } as Row],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };
    const mockPool: PgPoolLike = {
      query: mockExecutor.query.bind(mockExecutor),
      async withTransaction<T>(fn: (tx: PgSqlExecutor) => Promise<T>): Promise<T> {
        return fn(mockExecutor);
      },
    };

    const pgStore = new PostgresControlPlaneStore(mockPool);
    const seedConfig = createCustomDefaultPermissionsConfig(TEST_CATALOG, {
      authProvider: 'mock',
      defaultMockAllowedUserIds: ['usr_synth_analyst', 'usr_synth_viewer'],
    });
    const res = await pgStore.deleteUserRoleAssignment({
      domainId: 'ops-pg-demo',
      userId: 'usr_synth_analyst',
      actorUserId: 'usr_synth_admin',
      reason: 'PERMISSIONS_USER_ROLE_DELETED',
      initialConfigIfMissing: seedConfig,
      guardLastAdmin: {
        adminRoleId: PLATFORM_ADMIN_ROLE_ID,
        activeProtectedAdminCount: 0,
      },
    });

    assert.equal(res.deleted, true);
    assert.equal(res.epochState.policyRevision, 4);
    assert.equal(res.epochState.sessionRevision, 7);
    assert.equal(res.epochState.orgRevision, 3);
    assert.ok(
      executedSql.some((s) => s.includes('INSERT INTO control.permissions_policy_config')),
      'expected atomic initialConfigIfMissing seed insert',
    );
    assert.ok(
      executedSql.some((s) => s.includes('INSERT INTO control.user_role_assignments')),
      'expected normalized user_role_assignments seeding from initialConfigIfMissing',
    );
    assert.ok(
      executedSql.some((s) => s.includes('COUNT(DISTINCT lower(user_id))')),
      'expected last-admin guard SQL check when activeProtectedAdminCount === 0',
    );
    const seedIdx = executedSql.findIndex((s) =>
      s.includes('INSERT INTO control.permissions_policy_config'),
    );
    const deleteIdx = executedSql.findIndex((s) =>
      s.includes('DELETE FROM control.user_role_assignments'),
    );
    assert.ok(seedIdx >= 0 && deleteIdx > seedIdx, 'seed must run before DELETE');

    // Verify LastAdminLockoutError is thrown when remaining admin count drops to 0
    remainingAdminCount = 0;
    await assert.rejects(
      () =>
        pgStore.deleteUserRoleAssignment({
          domainId: 'ops-pg-demo',
          userId: 'usr_synth_analyst',
          actorUserId: 'usr_synth_admin',
          reason: 'PERMISSIONS_USER_ROLE_DELETED',
          initialConfigIfMissing: seedConfig,
          guardLastAdmin: {
            adminRoleId: PLATFORM_ADMIN_ROLE_ID,
            activeProtectedAdminCount: 0,
          },
        }),
      LastAdminLockoutError,
    );
  });

  test('InMemoryControlPlaneStore.deleteUserRoleAssignment rolls back seeded config cleanly on LastAdminLockoutError', async () => {
    const store = new InMemoryControlPlaneStore();
    const seedConfig = createCustomDefaultPermissionsConfig(
      TEST_CATALOG,
      { authProvider: 'mock', defaultMockAllowedUserIds: ['usr_synth_analyst'] },
      { usr_synth_analyst: [PLATFORM_ADMIN_ROLE_ID] },
    );
    await assert.rejects(
      () =>
        store.deleteUserRoleAssignment({
          domainId: 'ops-mem-rollback',
          userId: 'usr_synth_analyst',
          actorUserId: 'usr_synth_analyst',
          reason: 'PERMISSIONS_USER_ROLE_DELETED',
          initialConfigIfMissing: seedConfig,
          guardLastAdmin: {
            adminRoleId: PLATFORM_ADMIN_ROLE_ID,
            activeProtectedAdminCount: 0,
          },
        }),
      LastAdminLockoutError,
    );
    assert.equal(await store.getPermissionsConfig('ops-mem-rollback'), null);
    assert.equal(await store.getPermissionsPolicyMetadata('ops-mem-rollback'), null);
    const lookup = await store.getUserRoleAssignment('ops-mem-rollback', 'usr_synth_analyst');
    assert.equal(lookup.hasExplicitAssignment, false);
  });

  test('options.createDefaultPermissionsConfig overrides domainExtension, activates PDP without catalog, supports PUT/PATCH & stays O(1) after save', async () => {
    const store = new InMemoryControlPlaneStore();
    let getPermissionsConfigCalls = 0;
    const origGetPermissionsConfig = store.getPermissionsConfig.bind(store);
    store.getPermissionsConfig = async (domainId: string) => {
      getPermissionsConfigCalls += 1;
      return origGetPermissionsConfig(domainId);
    };

    const ext: ApiDomainExtensionWithBackendSpi = {
      domainId: 'ops-options-override-demo',
      // Explicitly enable analytics routes on this zero-slice test domain so /api/datasets/manifest can verify PDP uiPermissions.
      features: { analytics: true },
      // Deliberately omit permissionsCatalog to verify pdpActive activates from custom factory
      createDefaultPermissionsConfig: (catalog, ctx) =>
        createCustomDefaultPermissionsConfig(catalog, ctx),
    };
    const srv = await startTestServer(ext, {
      controlPlaneStore: store,
      createDefaultPermissionsConfig: (catalog, ctx) =>
        createCustomDefaultPermissionsConfig(catalog, ctx, {
          usr_synth_analyst: ['role_reviewer'],
        }),
    });
    try {
      const admin = await mockLogin(srv.baseUrl, 'synth-admin');
      const analyst = await mockLogin(srv.baseUrl, 'synth-analyst');

      // 1. options.createDefaultPermissionsConfig took precedence over domainExtension
      const getRolesRes = await fetch(
        `${srv.baseUrl}/api/permissions/users/usr_synth_analyst/roles`,
        { headers: { authorization: `Bearer ${admin.accessToken}` } },
      );
      assert.equal(getRolesRes.status, 200);
      const getRolesBody = (await getRolesRes.json()) as {
        hasExplicitAssignment: boolean;
        roleIds: string[];
      };
      assert.equal(getRolesBody.hasExplicitAssignment, true);
      assert.deepEqual(getRolesBody.roleIds, ['role_reviewer']);

      // 2. PDP is active even without permissionsCatalog -> /api/datasets/manifest returns uiPermissions.allowedMenus
      const manifestRes = await fetch(`${srv.baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(manifestRes.status, 200);
      const manifestBody = (await manifestRes.json()) as {
        uiPermissions?: { allowedMenus?: string[] };
      };
      assert.ok(
        Array.isArray(manifestBody.uiPermissions?.allowedMenus),
        'PDP must populate uiPermissions.allowedMenus',
      );
      assert.deepEqual([...manifestBody.uiPermissions!.allowedMenus!].sort(), [
        'overview',
        'work-orders',
      ]);

      // 3. Granular PUT on unsaved domain persists policy + updates role cleanly
      const putRes = await fetch(
        `${srv.baseUrl}/api/permissions/users/usr_synth_analyst/roles`,
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${admin.accessToken}`,
            'content-type': 'application/json',
            origin: 'http://localhost:3000',
          },
          body: JSON.stringify({ roleIds: ['role_inspector'] }),
        },
      );
      assert.equal(putRes.status, 200);
      const putBody = (await putRes.json()) as { roleIds: string[] };
      assert.deepEqual(putBody.roleIds, ['role_inspector']);

      // 4. Once policy is saved, authenticated non-admin GET /api/meta/domain performs 0 full getPermissionsConfig hydrations
      getPermissionsConfigCalls = 0;
      const metaRes = await fetch(`${srv.baseUrl}/api/meta/domain`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(metaRes.status, 200);
      assert.equal(
        getPermissionsConfigCalls,
        0,
        'non-admin auth & allowlist fast path must not hydrate full getPermissionsConfig',
      );
    } finally {
      await srv.close();
    }
  });
});

describe('Wave 0B Backend SPI — BASE-05 Mock Provider Org/Department & Email Customization Hook', () => {
  test('default Mock provider preserves backward-compatible personas, emails, and departments when omitted', async () => {
    const provider = createMockIdentityProvider();
    const personas = provider.listSyntheticPersonas?.() ?? [];
    assert.equal(personas.length, 3);
    const analyst = provider.resolvePersonaIdentity('synth-analyst');
    assert.equal(analyst?.email, 'alex.chen@synthetic.local');
    assert.equal(analyst?.departmentId, 'dept_analytics');
    assert.equal(analyst?.departmentName, 'Analytics Department');
    const depts = await provider.syncDepartments!();
    assert.deepEqual(
      depts.map((d) => d.name),
      [
        'Organization Root',
        'Analytics Department',
        'Platform Department',
        'Operations Department',
      ],
    );
  });

  test('domain mockAuth customization eliminates @synthetic.local and BI department names across auth, directory, and org sync', async () => {
    const ext: ApiDomainExtensionWithBackendSpi = {
      domainId: 'ops-mock-custom',
      permissionsCatalog: TEST_CATALOG,
      mockAuth: {
        mockEmailDomain: 'ops.example.com',
        replaceDefaultDepartments: true,
        mockOrgProfiles: [
          { deptId: 'org_root', parentDeptId: null, name: '集团运营总部' },
          { deptId: 'org_east', parentDeptId: 'org_root', name: '华东园区' },
          { deptId: 'org_east_safety', parentDeptId: 'org_east', name: '华东安全环保组' },
          { deptId: 'org_south_ops', parentDeptId: 'org_root', name: '华南设施维护组' },
        ],
        mockUsers: {
          'synth-admin': {
            departmentId: 'org_root',
            email: 'admin@ops.example.com',
          },
          'synth-analyst': {
            departmentId: 'org_east_safety',
          },
          usr_synth_viewer: {
            departmentId: 'org_south_ops',
            email: 'rectifier@ops.example.com',
          },
        },
      },
    };
    const srv = await startTestServer(ext);
    try {
      // 1. /api/auth/providers
      const providersRes = await fetch(`${srv.baseUrl}/api/auth/providers`);
      assert.equal(providersRes.status, 200);
      const providersText = await providersRes.text();
      assert.equal(providersText.includes('@synthetic.local'), false);
      assert.equal(providersText.includes('Analytics Department'), false);
      const providersBody = JSON.parse(providersText) as {
        mockPersonas: Array<{ personaId: string; departmentId: string }>;
      };
      assert.equal(
        providersBody.mockPersonas.find((p) => p.personaId === 'synth-analyst')?.departmentId,
        'org_east_safety',
      );

      // 2. /api/auth/mock/login & /api/auth/session
      const admin = await mockLogin(srv.baseUrl, 'synth-admin');
      const analyst = await mockLogin(srv.baseUrl, 'synth-analyst');
      const viewer = await mockLogin(srv.baseUrl, 'synth-viewer');

      const analystSessionRes = await fetch(`${srv.baseUrl}/api/auth/session`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(analystSessionRes.status, 200);
      const analystSession = (await analystSessionRes.json()) as {
        user: {
          email?: string;
          departmentId: string;
          departmentName?: string;
          ancestorDeptIds: string[];
        };
      };
      assert.equal(analystSession.user.email, 'alex.chen@ops.example.com');
      assert.equal(analystSession.user.departmentId, 'org_east_safety');
      assert.equal(analystSession.user.departmentName, '华东安全环保组');
      assert.deepEqual(analystSession.user.ancestorDeptIds, [
        'org_root',
        'org_east',
        'org_east_safety',
      ]);

      const viewerSessionRes = await fetch(`${srv.baseUrl}/api/auth/session`, {
        headers: { authorization: `Bearer ${viewer.accessToken}` },
      });
      const viewerSession = (await viewerSessionRes.json()) as {
        user: { email?: string; departmentName?: string };
      };
      assert.equal(viewerSession.user.email, 'rectifier@ops.example.com');
      assert.equal(viewerSession.user.departmentName, '华南设施维护组');

      // 3. /api/directory/users & /api/org/sync/reconcile + /api/org/directory
      const dirRes = await fetch(`${srv.baseUrl}/api/directory/users`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(dirRes.status, 200);
      const dirText = await dirRes.text();
      for (const forbidden of [
        '@synthetic.local',
        'Analytics Department',
        'Platform Department',
        'Operations Department',
      ]) {
        assert.equal(dirText.includes(forbidden), false, `directory leaked "${forbidden}"`);
      }
      assert.equal(dirText.includes('华东安全环保组'), true);

      const reconcileRes = await fetch(`${srv.baseUrl}/api/org/sync/reconcile`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${admin.accessToken}`,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({}),
      });
      assert.equal(reconcileRes.status, 200);

      const orgDirRes = await fetch(`${srv.baseUrl}/api/org/directory`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(orgDirRes.status, 200);
      const orgDirText = await orgDirRes.text();
      for (const forbidden of [
        '@synthetic.local',
        'Analytics Department',
        'Platform Department',
        'Operations Department',
      ]) {
        assert.equal(orgDirText.includes(forbidden), false, `org directory leaked "${forbidden}"`);
      }
      assert.equal(orgDirText.includes('集团运营总部'), true);
      assert.equal(orgDirText.includes('admin@ops.example.com'), true);
    } finally {
      await srv.close();
    }
  });

  test('merge mode propagates renamed department names and email domain without explicit mockUsers', async () => {
    const provider = createMockIdentityProvider({
      mockEmailDomain: '@team.example.org',
      mockOrgProfiles: [
        { deptId: 'dept_analytics', name: 'Quality Assurance' },
        { deptId: 'dept_platform', name: 'Workspace Admin' },
        { deptId: 'dept_operations', name: 'Field Services' },
      ],
    });
    const analyst = provider.resolvePersonaIdentity('synth-analyst');
    const admin = provider.resolvePersonaIdentity('synth-admin');
    const viewer = provider.resolvePersonaIdentity('synth-viewer');
    assert.equal(analyst?.departmentName, 'Quality Assurance');
    assert.equal(analyst?.email, 'alex.chen@team.example.org');
    assert.equal(admin?.departmentName, 'Workspace Admin');
    assert.equal(admin?.email, 'morgan.lee@team.example.org');
    assert.equal(viewer?.departmentName, 'Field Services');
    assert.equal(viewer?.email, 'taylor.wu@team.example.org');
  });

  test('replaceDefaultDepartments: true without mockUsers never leaks BI departments and preserves explicit ancestorDeptIds', async () => {
    const provider = createMockIdentityProvider({
      mockEmailDomain: 'ops.example.com',
      replaceDefaultDepartments: true,
      mockOrgProfiles: [
        {
          deptId: 'org_root',
          parentDeptId: null,
          name: '集团运营总部',
          ancestorDeptIds: ['org_enterprise', 'org_root'],
        },
        {
          deptId: 'org_east',
          parentDeptId: 'org_root',
          name: '华东园区',
          ancestorDeptIds: ['org_enterprise', 'org_root', 'org_east'],
        },
        {
          deptId: 'org_south',
          parentDeptId: 'org_root',
          name: '华南园区',
        },
      ],
    });

    const depts = await provider.syncDepartments!();
    assert.deepEqual(
      depts.find((d) => d.deptId === 'org_east')?.ancestorDeptIds,
      ['org_enterprise', 'org_root', 'org_east'],
    );
    const users = await provider.syncUsers!();
    const personas = provider.listSyntheticPersonas?.() ?? [];
    const serialized = JSON.stringify({
      depts,
      users,
      personas,
      identities: personas.map((p) => provider.resolvePersonaIdentity(p.personaId)),
    });
    for (const forbidden of [
      '@synthetic.local',
      'Analytics Department',
      'Platform Department',
      'Operations Department',
      'dept_analytics',
      'dept_platform',
      'dept_operations',
      'dept_root',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `must not leak "${forbidden}"`);
    }

    const admin = provider.resolvePersonaIdentity('synth-admin');
    const analyst = provider.resolvePersonaIdentity('synth-analyst');
    const viewer = provider.resolvePersonaIdentity('synth-viewer');
    assert.equal(admin?.departmentId, 'org_root');
    assert.equal(admin?.departmentName, '集团运营总部');
    assert.deepEqual(admin?.ancestorDeptIds, ['org_enterprise', 'org_root']);
    assert.equal(analyst?.departmentId, 'org_east');
    assert.equal(analyst?.departmentName, '华东园区');
    assert.deepEqual(analyst?.ancestorDeptIds, ['org_enterprise', 'org_root', 'org_east']);
    assert.equal(viewer?.departmentId, 'org_south');
    assert.equal(viewer?.departmentName, '华南园区');
  });

  test('options.auth.mock overrides domainExtension.mockAuth precedence', async () => {
    const ext: ApiDomainExtensionWithBackendSpi = {
      domainId: 'ops-mock-precedence',
      mockAuth: {
        mockEmailDomain: 'domain-default.example.com',
      },
    };
    const srv = await startTestServer(ext, {
      authMock: {
        mockEmailDomain: 'bootstrap-override.example.com',
      },
    });
    try {
      const analyst = await mockLogin(srv.baseUrl, 'synth-analyst');
      const sessionRes = await fetch(`${srv.baseUrl}/api/auth/session`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      const sessionBody = (await sessionRes.json()) as { user: { email?: string } };
      assert.equal(sessionBody.user.email, 'alex.chen@bootstrap-override.example.com');
    } finally {
      await srv.close();
    }
  });
});

describe('Wave 0B Backend SPI — Zero-Residue Configurable AI Route Gate (aiEnabled)', () => {
  test('resolveAiEnabledFromEnv and resolvePlatformAiEnabled follow deterministic priority', () => {
    assert.equal(resolveAiEnabledFromEnv({}), undefined);
    assert.equal(resolveAiEnabledFromEnv({ AI_ENABLED: 'false' }), false);
    assert.equal(resolveAiEnabledFromEnv({ AI_ENABLED: '0' }), false);
    assert.equal(resolveAiEnabledFromEnv({ AI_ENABLED: 'true' }), true);
    assert.equal(
      resolveAiEnabledFromEnv({ AI_ENABLED: 'true', PLATFORM_AI_ENABLED: 'false' }),
      false,
    );

    const baseExt: ApiDomainExtension = { domainId: 'demo' };
    assert.equal(resolvePlatformAiEnabled({ domainExtension: baseExt, lakeRoot: '/tmp' }), true);
    assert.equal(
      resolvePlatformAiEnabled({
        domainExtension: { ...baseExt, features: { ai: false } },
        lakeRoot: '/tmp',
      }),
      false,
    );
    assert.equal(
      resolvePlatformAiEnabled({
        domainExtension: { ...baseExt, features: { aiEnabled: false } },
        lakeRoot: '/tmp',
      }),
      false,
    );
    assert.equal(
      resolvePlatformAiEnabled({
        domainExtension: { ...baseExt, aiEnabled: false },
        lakeRoot: '/tmp',
      }),
      false,
    );
    assert.equal(
      resolvePlatformAiEnabled({
        domainExtension: { ...baseExt, features: { ai: false } },
        lakeRoot: '/tmp',
        aiEnabled: true,
      }),
      true,
    );
  });

  test('aiEnabled: false unmounts all AI/Agent/MCP routes (404), suppresses capability exposure, and blocks LLM synthesis', async () => {
    const ext: ApiDomainExtensionWithBackendSpi = {
      domainId: 'no-ai-ops-demo',
      permissionsCatalog: TEST_CATALOG,
      features: { ai: false },
      mcpTools: [
        {
          name: 'list_records',
          description: 'List records',
          readOnly: true,
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    };
    let llmFetchCalls = 0;
    const mockLlmFetch = (async () => {
      llmFetchCalls += 1;
      throw new Error('LLM fetch must never be called when aiEnabled is false');
    }) as unknown as typeof fetch;

    const srv = await startTestServer(ext, {
      reportsAiEnv: { OPENAI_API_KEY: 'sk-should-never-be-called' },
      reportsAiFetchImpl: mockLlmFetch,
    });
    try {
      const admin = await mockLogin(srv.baseUrl, 'synth-admin');

      // 1. All AI / Agent / MCP routes return standard 404
      const blockedRoutes: Array<{ method: string; path: string; body?: string }> = [
        { method: 'GET', path: '/agent-guide' },
        { method: 'GET', path: '/agent-guide/mcp.md' },
        { method: 'GET', path: '/mcp' },
        { method: 'POST', path: '/mcp', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) },
        { method: 'GET', path: '/api/mcp/tools' },
        { method: 'POST', path: '/api/mcp/tools/call', body: JSON.stringify({ name: 'list_records', arguments: {} }) },
        { method: 'POST', path: '/api/auth/device/code', body: JSON.stringify({ client_id: 'bi-mcp-cli' }) },
        { method: 'GET', path: '/api/auth/device/verify?user_code=ABCD-EFGH' },
        { method: 'POST', path: '/api/auth/device/verify', body: JSON.stringify({ user_code: 'ABCD-EFGH', decision: 'approve' }) },
        { method: 'POST', path: '/api/auth/device/token', body: JSON.stringify({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: 'bi-mcp-cli', device_code: 'x' }) },
        { method: 'POST', path: '/api/auth/device/revoke', body: JSON.stringify({ session_id: 's1' }) },
        { method: 'GET', path: '/api/auth/device/sessions' },
        { method: 'GET', path: '/api/ai' },
        { method: 'POST', path: '/api/ai/chat', body: JSON.stringify({ prompt: 'hello' }) },
        { method: 'POST', path: '/api/reports/ai/synthesize', body: JSON.stringify({}) },
      ];
      for (const route of blockedRoutes) {
        const res = await fetch(`${srv.baseUrl}${route.path}`, {
          method: route.method,
          headers: {
            authorization: `Bearer ${admin.accessToken}`,
            origin: 'http://localhost:3000',
            ...(route.body ? { 'content-type': 'application/json' } : {}),
          },
          ...(route.body ? { body: route.body } : {}),
        });
        assert.equal(
          res.status,
          404,
          `expected 404 for ${route.method} ${route.path} when aiEnabled=false, got ${res.status}`,
        );
      }

      // 2. Zero AI capability advertised in /api/health, /healthz, /api/meta/domain, /api/status, and admin epoch/kill-switch
      const healthRes = await fetch(`${srv.baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as { ok: boolean; aiEnabled: boolean };
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.aiEnabled, false);

      const healthzRes = await fetch(`${srv.baseUrl}/healthz`);
      assert.equal(healthzRes.status, 200);
      const healthzBody = (await healthzRes.json()) as { ok: boolean; aiEnabled: boolean };
      assert.equal(healthzBody.ok, true);
      assert.equal(healthzBody.aiEnabled, false);

      const metaRes = await fetch(`${srv.baseUrl}/api/meta/domain`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(metaRes.status, 200);
      const metaBody = (await metaRes.json()) as {
        ok: boolean;
        aiEnabled: boolean;
        mcpTools: unknown[];
      };
      assert.equal(metaBody.ok, true);
      assert.equal(metaBody.aiEnabled, false);
      assert.deepEqual(metaBody.mcpTools, []);

      const statusRes = await fetch(`${srv.baseUrl}/api/status`);
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as PlatformStatusResponse;
      assert.equal(statusBody.controlPlaneHealth.mcpEnabled, false);

      const epochRes = await fetch(`${srv.baseUrl}/api/admin/security-epoch`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(epochRes.status, 200);
      const epochBody = (await epochRes.json()) as { mcpEnabled: boolean };
      assert.equal(epochBody.mcpEnabled, false);

      const bumpRes = await fetch(`${srv.baseUrl}/api/admin/security-epoch/bump`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${admin.accessToken}`,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({ confirm: true, reason: 'verify no-ai mask' }),
      });
      assert.equal(bumpRes.status, 200);
      const bumpBody = (await bumpRes.json()) as { mcpEnabled: boolean };
      assert.equal(bumpBody.mcpEnabled, false);

      // Re-login after security epoch bump
      const adminAfterBump = await mockLogin(srv.baseUrl, 'synth-admin');
      const ksTriggerRes = await fetch(`${srv.baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminAfterBump.accessToken}`,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({ action: 'trigger', confirm: true, reason: 'drill', disableMcp: false }),
      });
      assert.equal(ksTriggerRes.status, 200);
      assert.equal(((await ksTriggerRes.json()) as { mcpEnabled: boolean }).mcpEnabled, false);

      const adminAfterTrigger = await mockLogin(srv.baseUrl, 'synth-admin');
      const ksClearRes = await fetch(`${srv.baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminAfterTrigger.accessToken}`,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({ action: 'clear', confirm: true, reason: 'restore', enableMcp: true }),
      });
      assert.equal(ksClearRes.status, 200);
      assert.equal(((await ksClearRes.json()) as { mcpEnabled: boolean }).mcpEnabled, false);

      // HTTP POST /api/reports/routines + /run never invokes LLM when aiEnabled=false
      const createRoutineRes = await fetch(`${srv.baseUrl}/api/reports/routines`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminAfterTrigger.accessToken}`,
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({
          name: 'Daily Snapshot',
          instruction: 'Summarize counts',
          schedule: { frequency: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
          sources: ['work_orders'],
          destination: 'workspace',
          model: 'gpt-4o-mini',
        }),
      });
      assert.equal(createRoutineRes.status, 201);
      const createdRoutine = (await createRoutineRes.json()) as { routine: { id: string } };
      const runRoutineRes = await fetch(
        `${srv.baseUrl}/api/reports/routines/${encodeURIComponent(createdRoutine.routine.id)}/run`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${adminAfterTrigger.accessToken}`,
            origin: 'http://localhost:3000',
          },
        },
      );
      assert.equal(runRoutineRes.status, 200);
      const runRoutineBody = (await runRoutineRes.json()) as {
        run: {
          aiMode: string;
          model: string | null;
          analysis?: { fallbackNotice?: unknown; markdown: string; summary: string };
        };
      };
      assert.equal(llmFetchCalls, 0);
      assert.equal(runRoutineBody.run.aiMode, 'structured_fallback');
      assert.equal(runRoutineBody.run.model, null);
      assert.equal(runRoutineBody.run.analysis?.fallbackNotice, undefined);
      assert.equal(runRoutineBody.run.analysis?.markdown.includes('LLM'), false);

      // 3. Direct programmatic report synthesis & routine execution respect domainExtension.features.ai=false and AI_ENABLED=false even when input.aiEnabled is omitted
      const routine: ReportRoutineRecord = {
        id: 'rtn_no_ai_1',
        domainId: 'no-ai-ops-demo',
        ownerUserId: 'usr_synth_admin',
        name: 'Daily Ops Snapshot',
        instruction: 'Summarize daily counts',
        schedule: { frequency: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
        sources: ['work_orders'],
        destination: 'workspace',
        model: 'gpt-4o-mini',
        enabled: true,
        nextRunAt: null,
        lastRunAt: null,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      };
      const directAnalysis = await synthesizeReportAnalysis({
        routine,
        snapshot: {
          domainId: 'no-ai-ops-demo',
          dataVersion: 'v1',
          publishedAt: null,
          capturedAt: '2026-12-20T08:00:00.000Z',
          scopeSummary: { zh: '全部数据', en: 'All data' },
          sourcesQueried: ['work_orders'],
          rowCounts: { work_orders: 5 },
          metrics: [],
          sections: [],
        },
        env: { OPENAI_API_KEY: 'sk-should-never-be-called', AI_ENABLED: 'false' },
        fetchImpl: mockLlmFetch,
      });
      assert.equal(llmFetchCalls, 0);
      assert.equal(directAnalysis.aiMode, 'structured_fallback');
      assert.equal(directAnalysis.fallbackNotice, undefined);
      assert.equal(directAnalysis.markdown.includes('LLM'), false);
      assert.equal(directAnalysis.markdown.includes('OPENAI_API_KEY'), false);
      assert.equal(directAnalysis.summary.includes('LLM'), false);

      const engineOutcome = await executeReportRoutine({
        routine,
        trigger: 'manual',
        domainExtension: ext,
        controlPlaneStore: srv.controlPlaneStore,
        dataVersion: 'v1',
        publishedAt: null,
        principal: {
          id: 'usr_synth_admin',
          roles: ['platform_admin'],
          attr: {
            status: 'active',
            env: 'dev',
            is_synthetic: true,
            primary_dept_id: 'org_root',
            dept_ids: ['org_root'],
            ancestor_dept_ids: ['org_root'],
            allowed_dept_ids: ['*'],
            allowed_agg_dept_ids: ['*'],
            allowed_menus: ['*'],
            delegated_user_ids: [],
            allowed_project_ids: ['*'],
            allow_detail_drilldown: true,
            perm_version: 1,
            security_epoch: 1,
            custom: {},
          },
        },
        effectivePermissions: null,
        readAuthorizedDataSourceRows: async () => ({ authorized: true, rows: [] }),
        readAuthorizedSliceRows: async () => ({ authorized: true, rows: [] }),
        env: { OPENAI_API_KEY: 'sk-should-never-be-called' },
        fetchImpl: mockLlmFetch,
      });
      assert.equal(llmFetchCalls, 0);
      assert.equal(engineOutcome.run.aiMode, 'structured_fallback');
      assert.equal(engineOutcome.run.model, null);
      assert.equal(engineOutcome.run.analysis?.fallbackNotice, undefined);
      // 4. GET /api/auth/sessions filters out any pre-existing MCP session when aiEnabled=false
      const currentEpoch = (await srv.controlPlaneStore.getSecurityEpoch()).globalEpoch;
      await srv.controlPlaneStore.createSession({
        sessionId: 'mcp_session_should_hide',
        providerId: 'mock',
        clientType: 'MCP',
        deviceCodeId: 'dc_hidden',
        userId: 'usr_synth_admin',
        user: {
          userId: 'usr_synth_admin',
          displayName: 'Morgan Lee',
          departmentId: 'dept_platform',
          ancestorDeptIds: ['dept_root', 'dept_platform'],
          roles: ['platform_admin'],
          activeSecurityEpoch: currentEpoch,
          permVersion: 1,
          isSynthetic: true,
        },
        securityEpoch: currentEpoch,
        permVersion: 1,
        permHash: 'ph_hidden',
        status: 'active',
        createdAtMs: Date.now() - 1000,
        expiresAtMs: Date.now() + 60_000,
      });
      const sessionsRes = await fetch(`${srv.baseUrl}/api/auth/sessions`, {
        headers: { authorization: `Bearer ${adminAfterTrigger.accessToken}` },
      });
      assert.equal(sessionsRes.status, 200);
      const sessionsBody = (await sessionsRes.json()) as {
        sessions: Array<{ sessionId: string; kind: string }>;
      };
      assert.equal(
        sessionsBody.sessions.some((s) => s.kind === 'mcp' || s.sessionId === 'mcp_session_should_hide'),
        false,
        'MCP sessions must not be advertised in /api/auth/sessions when aiEnabled=false',
      );
      assert.ok(sessionsBody.sessions.some((s) => s.kind === 'browser'));
    } finally {
      await srv.close();
    }
  });

  test('default behavior (aiEnabled omitted) preserves AI/Agent/MCP routes and capability exposure', async () => {
    const ext: ApiDomainExtensionWithBackendSpi = {
      domainId: 'default-ai-ops-demo',
      permissionsCatalog: TEST_CATALOG,
      mcpTools: [
        {
          name: 'list_records',
          description: 'List records',
          readOnly: true,
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    };
    const srv = await startTestServer(ext);
    try {
      const admin = await mockLogin(srv.baseUrl, 'synth-admin');

      const healthRes = await fetch(`${srv.baseUrl}/api/health`);
      const healthBody = (await healthRes.json()) as { aiEnabled: boolean };
      assert.equal(healthBody.aiEnabled, true);

      const metaRes = await fetch(`${srv.baseUrl}/api/meta/domain`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      const metaBody = (await metaRes.json()) as { aiEnabled: boolean; mcpTools: unknown[] };
      assert.equal(metaBody.aiEnabled, true);
      assert.equal(metaBody.mcpTools.length, 1);

      const guideRes = await fetch(`${srv.baseUrl}/agent-guide/mcp.md`);
      assert.equal(guideRes.status, 200);

      const deviceRes = await fetch(`${srv.baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'bi-mcp-cli' }),
      });
      assert.equal(deviceRes.status, 200);

      const statusRes = await fetch(`${srv.baseUrl}/api/status`);
      const statusBody = (await statusRes.json()) as PlatformStatusResponse;
      assert.equal(statusBody.controlPlaneHealth.mcpEnabled, true);
    } finally {
      await srv.close();
    }
  });

  test('Vercel handler honors AI_ENABLED=false env override', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'base-wave0-vercel-noai-'));
    const handler = createVercelHandler({
      domainId: 'template-demo',
      lakeRoot,
      env: {
        AUTH_PROVIDER: 'mock',
        AUTH_ALLOW_MOCK_LOGIN: 'true',
        AUTH_SESSION_SECRET: 'test-vercel-noai-secret-32-characters!!',
        AI_ENABLED: 'false',
      },
    });
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as { aiEnabled: boolean };
      assert.equal(healthBody.aiEnabled, false);

      const guideRes = await fetch(`${baseUrl}/agent-guide`);
      assert.equal(guideRes.status, 404);

      const mcpRes = await fetch(`${baseUrl}/api/mcp/tools`);
      assert.equal(mcpRes.status, 404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await handler.close?.();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
