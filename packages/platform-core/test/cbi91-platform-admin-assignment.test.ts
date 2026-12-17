import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  DEFAULT_FALLBACK_ROLE_ID,
  PLATFORM_ADMIN_ROLE_ID,
  type AdminPermissionsConfigResponse,
  type AdminPermissionsRoleMutationResponse,
  type AdminPermissionsRolesResponse,
  type AdminPermissionsSimulateResponse,
  type ApiDomainExtension,
  type AuthPermissionsResponse,
  type AuthRefreshResponse,
  type AuthSessionResponse,
  type ColumnWhitelist,
  type DomainCerbosPolicyBundle,
  type DomainPermissionsCatalog,
  type EffectivePermissionsResponse,
  type PermissionsPolicyConfig,
} from '@local-bi/contracts';
import {
  BUILTIN_ADMIN_ROLE,
  BUILTIN_DEFAULT_ROLE,
  createFeishuIdentityProvider,
  createPlatformServer,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  InMemorySessionStore,
  resolveAuthConfigFromEnv,
  signMcpJwt,
  signSessionCookieValue,
} from '../src/index.ts';

const TEST_SECRET = 'cbi91-platform-admin-assignment-secret-32b!';
const ORIGIN = 'http://127.0.0.1:3000';

const TEST_CATALOG: DomainPermissionsCatalog = {
  pages: [
    {
      id: 'overview',
      group: 'overview',
      label: { zh: '总览', en: 'Overview' },
      supportsVariableFilter: true,
    },
    {
      id: 'activities',
      group: 'core',
      label: { zh: '动态', en: 'Activities' },
      alwaysIncluded: true,
      supportsVariableFilter: true,
    },
    {
      id: 'analytics',
      group: 'analytics',
      label: { zh: '分析', en: 'Analytics' },
      supportsVariableFilter: true,
    },
  ],
  departmentOptions: [
    {
      key: 'alpha_bu',
      canonicalId: 'DEPT_ALPHA',
      label: { zh: '阿尔法事业部', en: 'Alpha BU' },
      level: 1,
      aliases: ['dept_alpha'],
    },
    {
      key: 'beta_bu',
      canonicalId: 'DEPT_BETA',
      label: { zh: '贝塔事业部', en: 'Beta BU' },
      level: 1,
      aliases: ['dept_beta'],
    },
  ],
  dataSources: [
    {
      key: 'orders',
      label: { zh: '订单明细', en: 'Orders' },
      description: { zh: '订单明细表', en: 'Orders detail' },
      targetKinds: ['ledger_row'],
      sliceNames: ['orders'],
      fields: [
        {
          key: 'dept_key',
          label: { zh: '部门', en: 'Dept' },
          type: 'org_hierarchy',
          operators: ['org_matches_user', 'org_exact', 'org_self_and_descendants'],
        },
      ],
    },
  ],
};

const TEST_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    order_id: { col: 'order_id', duckdbType: 'VARCHAR' },
    dept_key: { col: 'dept_key', duckdbType: 'VARCHAR' },
  },
};

const TEST_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'cbi91-test-domain',
  defaultMenus: ['overview', 'activities', 'analytics'],
  policies: [
    {
      id: 'cbi91_dash',
      kind: 'resource',
      resource: 'bi_dashboard',
      version: '1.0',
      layer: 'layer1_summary',
      rules: [
        {
          actions: ['view_menu', 'view_summary', 'drilldown_from_board', 'view_detail'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin', 'platform_user'],
        },
      ],
    },
    {
      id: 'cbi91_ledger',
      kind: 'resource',
      resource: 'ledger_row',
      version: '1.0',
      layer: 'layer2_row',
      rules: [
        {
          actions: ['view_detail'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin', 'platform_user'],
        },
      ],
    },
  ],
};

function makeDomainExtension(): ApiDomainExtension {
  return {
    domainId: 'cbi91-test-domain',
    slices: [
      {
        name: 'orders',
        lakeArtifact: 'dwd/orders.json',
        wave: 2,
        layer: 'layer2_row',
        cerbosResource: 'ledger_row',
        cerbosAction: 'view_detail',
        targetKind: 'ledger_row',
        orderBy: ['order_id'],
      },
    ],
    columnWhitelists: TEST_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'dwd/*.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'order_id',
    },
    cerbos: TEST_CERBOS_BUNDLE,
    permissionsCatalog: TEST_CATALOG,
    mcpTools: [
      {
        name: 'list_orders_probe',
        description: 'Probe tool returning caller admin state and dataSource permission',
        readOnly: true,
        targetKind: 'ledger_row',
        cerbosAction: 'view_detail',
        sliceName: 'orders',
        execute: async (_args, ctx) => {
          const dsPerms = (
            ctx.principal.attr.custom as
              | { readonly dataSourcePermissions?: Record<string, { readonly allowed: boolean }> }
              | undefined
          )?.dataSourcePermissions;
          return {
            principalId: ctx.principal.id,
            isAdminPrincipal: ctx.principal.roles.includes('platform_admin'),
            ordersAllowed: ctx.principal.roles.includes('platform_admin')
              ? true
              : Boolean(dsPerms?.orders?.allowed),
          };
        },
      },
    ],
  };
}

function seedSyntheticLake(lakeRoot: string): void {
  const version = '2026-12-16-cbi91';
  const domainDir = join(lakeRoot, 'cbi91-test-domain');
  const versionDir = join(domainDir, 'lake', `v=${version}`);
  mkdirSync(join(versionDir, 'dwd'), { recursive: true });
  const rows = [
    { order_id: 'ORD-1', dept_key: 'alpha_bu' },
    { order_id: 'ORD-2', dept_key: 'beta_bu' },
  ];
  const content = Buffer.from(JSON.stringify({ rows }), 'utf-8');
  writeFileSync(join(versionDir, 'dwd', 'orders.json'), content);
  const sha = createHash('sha256').update(content).digest('hex');
  writeFileSync(
    join(versionDir, 'release-manifest.json'),
    JSON.stringify({
      domainId: 'cbi91-test-domain',
      dataVersion: version,
      generatedAt: new Date(0).toISOString(),
      isSynthetic: true,
      artifacts: [
        {
          name: 'summary',
          path: 'dwd/orders.json',
          format: 'json',
          rowCount: rows.length,
          byteSize: content.byteLength,
          sha256: sha,
          alternates: {
            json: {
              path: 'dwd/orders.json',
              format: 'json',
              rowCount: rows.length,
              byteSize: content.byteLength,
              sha256: sha,
            },
          },
        },
        {
          name: 'orders',
          path: 'dwd/orders.json',
          format: 'json',
          rowCount: rows.length,
          byteSize: content.byteLength,
          sha256: sha,
          alternates: {
            json: {
              path: 'dwd/orders.json',
              format: 'json',
              rowCount: rows.length,
              byteSize: content.byteLength,
              sha256: sha,
            },
          },
        },
      ],
    }),
    'utf-8',
  );
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId: 'cbi91-test-domain',
      activeVersion: version,
      previousVersion: null,
      switchedAt: new Date(0).toISOString(),
      manifestPath: `lake/v=${version}/release-manifest.json`,
      isSynthetic: true,
    }),
    'utf-8',
  );
}

function makeOrgStore(): InMemoryOrgDirectoryStore {
  const store = new InMemoryOrgDirectoryStore();
  store.upsertDepartment({
    deptId: 'dept_root',
    externalProvider: 'feishu',
    externalId: 'od_root',
    name: 'Root Org',
    parentDeptId: null,
    ancestorDeptIds: ['dept_root'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-d0',
    unresolvedParent: false,
  });
  store.upsertDepartment({
    deptId: 'dept_alpha',
    externalProvider: 'feishu',
    externalId: 'od_alpha',
    name: '阿尔法事业部',
    parentDeptId: 'dept_root',
    ancestorDeptIds: ['dept_root', 'dept_alpha'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-d1',
    unresolvedParent: false,
  });
  store.upsertDepartment({
    deptId: 'dept_beta',
    externalProvider: 'feishu',
    externalId: 'od_beta',
    name: '贝塔事业部',
    parentDeptId: 'dept_root',
    ancestorDeptIds: ['dept_root', 'dept_beta'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-d2',
    unresolvedParent: false,
  });
  return store;
}

async function httpCall(
  baseUrl: string,
  path: string,
  options?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  },
): Promise<{ status: number; headers: IncomingMessage['headers']; text: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const bodyText = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = httpRequest(
      url,
      {
        method: options?.method ?? 'GET',
        headers: {
          ...(bodyText !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options?.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf-8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyText !== undefined) {
      req.write(bodyText);
    }
    req.end();
  });
}

function makeCookie(sessionId: string): string {
  return `bi_sid=${signSessionCookieValue(sessionId, TEST_SECRET)}`;
}

describe('@local-bi/platform-core CBI-91 Open platform_admin Role Assignment & Tier Guardrails', () => {
  test('1. Grant -> immediate full admin control-plane/data-plane/MCP/allowlist-exempt -> peer admin revoke -> immediate 403, ETag bump & restored RLS', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi91-grant-revoke-'));
    seedSyntheticLake(lakeRoot);
    const orgStore = makeOrgStore();

    orgStore.upsertUser({
      userId: 'usr_env_boss',
      displayName: 'Env Super Admin',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_env_boss',
      lastEventTs: 1,
      lastEventId: 'ev-u0',
      attributes: { openId: 'ou_env_boss', unionId: 'on_env_boss', email: 'env.boss@synth.local' },
    });
    orgStore.upsertUser({
      userId: 'usr_alice',
      displayName: 'Alice Regular',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_alice',
      lastEventTs: 1,
      lastEventId: 'ev-u1',
      attributes: { openId: 'ou_alice', unionId: 'on_alice', email: 'alice@synth.local' },
    });
    orgStore.upsertUser({
      userId: 'usr_bob',
      displayName: 'Bob Peer',
      primaryDeptId: 'dept_beta',
      deptIds: ['dept_beta'],
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_bob',
      lastEventTs: 1,
      lastEventId: 'ev-u2',
      attributes: { openId: 'ou_bob', unionId: 'on_bob', email: 'bob@synth.local' },
    });
    orgStore.upsertUser({
      userId: 'usr_outside_allowlist',
      displayName: 'Carol Outside Allowlist',
      primaryDeptId: 'dept_beta',
      deptIds: ['dept_beta'],
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_carol',
      lastEventTs: 1,
      lastEventId: 'ev-u3',
      attributes: { openId: 'ou_carol', unionId: 'on_carol', email: 'carol@synth.local' },
    });

    const cpStore = new InMemoryControlPlaneStore();
    const sessionStore = new InMemorySessionStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_cbi91',
      FEISHU_APP_SECRET: 'sec_cbi91',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
      FEISHU_ADMIN_SUBJECT_IDS: 'on_env_boss',
      FEISHU_ADMIN_EMAILS: 'env.boss@synth.local',
    });
    const provider = createFeishuIdentityProvider(authConfig.feishu!);
    const server = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot,
      auth: { config: authConfig, provider, sessionStore },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const envSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_env_boss',
          displayName: 'Env Super Admin',
          email: 'env.boss@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_admin'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_env_boss',
        },
        ttlMs: 3_600_000,
      });
      const aliceSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_alice',
          displayName: 'Alice Regular',
          email: 'alice@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_alice',
        },
        ttlMs: 3_600_000,
      });
      const bobSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_bob',
          displayName: 'Bob Peer',
          email: 'bob@synth.local',
          departmentId: 'dept_beta',
          ancestorDeptIds: ['dept_root', 'dept_beta'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_bob',
        },
        ttlMs: 3_600_000,
      });
      const carolSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_outside_allowlist',
          displayName: 'Carol Outside Allowlist',
          email: 'carol@synth.local',
          departmentId: 'dept_beta',
          ancestorDeptIds: ['dept_root', 'dept_beta'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_carol',
        },
        ttlMs: 3_600_000,
      });
      const aliceMcpSess = sessionStore.createSession({
        providerId: 'feishu',
        clientType: 'MCP',
        deviceCodeId: 'dc-alice-1',
        user: aliceSess.user,
        ttlMs: 3_600_000,
      });
      const aliceMcpToken = signMcpJwt(
        {
          sub: 'usr_alice',
          sid: aliceMcpSess.sessionId,
          pv: 1,
          ep: 1,
          roles: ['platform_user'],
          synth: false,
          scope: 'bi:read',
          client_id: 'bi-mcp-cli',
          dcid: 'dc-alice-1',
        },
        TEST_SECRET,
        900,
      );

      const envCookie = makeCookie(envSess.sessionId);
      const aliceCookie = makeCookie(aliceSess.sessionId);
      const bobCookie = makeCookie(bobSess.sessionId);
      const carolCookie = makeCookie(carolSess.sessionId);

      const allowRes = await httpCall(baseUrl, '/api/admin/permissions/login-allowlist', {
        method: 'PUT',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: {
          mode: 'allowlist',
          allowedUserIds: ['usr_alice', 'usr_bob'],
          allowedEmails: [],
          allowedDeptIds: [],
        },
      });
      assert.equal(allowRes.status, 200);

      const aliceBeforeAdmin = await httpCall(baseUrl, '/api/admin/permissions/config', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceBeforeAdmin.status, 403);

      const aliceEffBefore = await httpCall(baseUrl, '/api/permissions/effective', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceEffBefore.status, 200);
      const aliceEffBeforeBody = JSON.parse(aliceEffBefore.text) as EffectivePermissionsResponse;
      assert.equal(aliceEffBeforeBody.isAdmin, false);
      assert.equal(aliceEffBeforeBody.dataSources.orders?.allowed, false);

      const grantAlice = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: { userId: 'usr_alice', roleIds: [PLATFORM_ADMIN_ROLE_ID] },
      });
      assert.equal(grantAlice.status, 200);

      const aliceConfigRes = await httpCall(baseUrl, '/api/admin/permissions/config', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceConfigRes.status, 200);
      const aliceEtag = String(aliceConfigRes.headers.etag ?? '');
      assert.ok(aliceEtag.length > 0);
      const aliceConfigBody = JSON.parse(aliceConfigRes.text) as AdminPermissionsConfigResponse;
      assert.ok(
        aliceConfigBody.config.roles?.some(
          (r) => r.id === PLATFORM_ADMIN_ROLE_ID && r.isBuiltin === true,
        ),
      );
      assert.equal(
        aliceConfigBody.protectedAdmins.some((a) => a.userId === 'usr_alice'),
        false,
        'Assigned RBAC admin must NOT be listed in immutable protectedAdmins',
      );
      assert.equal(
        aliceConfigBody.protectedAdmins.some((a) => a.userId === 'usr_env_boss' && a.isEnvAdmin),
        true,
      );

      const aliceSessionRes = await httpCall(baseUrl, '/api/auth/session', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceSessionRes.status, 200);
      const aliceSessionBody = JSON.parse(aliceSessionRes.text) as AuthSessionResponse;
      assert.deepEqual(aliceSessionBody.user.roles, ['platform_admin']);

      const aliceAuthPermsRes = await httpCall(baseUrl, '/api/auth/permissions', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceAuthPermsRes.status, 200);
      const aliceAuthPerms = JSON.parse(aliceAuthPermsRes.text) as AuthPermissionsResponse & {
        effectivePermissions: EffectivePermissionsResponse;
      };
      assert.ok(aliceAuthPerms.roles.includes('platform_admin'));
      assert.equal(aliceAuthPerms.effectivePermissions.isAdmin, true);
      assert.deepEqual(aliceAuthPerms.effectivePermissions.allowedPages, ['*']);
      assert.equal(aliceAuthPerms.effectivePermissions.dataSources.orders?.allowed, true);
      assert.equal(aliceAuthPerms.effectivePermissions.dataSources.orders?.mode, 'all');

      const aliceMcpWhileAdmin = await httpCall(baseUrl, '/api/mcp/tools/call', {
        method: 'POST',
        headers: { authorization: `Bearer ${aliceMcpToken}` },
        body: { name: 'list_orders_probe', arguments: {} },
      });
      assert.equal(aliceMcpWhileAdmin.status, 200);
      const mcpAdminData = (
        JSON.parse(aliceMcpWhileAdmin.text) as { data: Record<string, unknown> }
      ).data;
      assert.equal(mcpAdminData.isAdminPrincipal, true);
      assert.equal(mcpAdminData.ordersAllowed, true);

      const grantCarol = await httpCall(baseUrl, '/api/admin/permissions/roles/platform_admin/members', {
        method: 'PUT',
        headers: { cookie: aliceCookie, origin: ORIGIN },
        body: { userIds: ['usr_alice', 'usr_bob', 'usr_outside_allowlist'] },
      });
      assert.equal(grantCarol.status, 200);

      const carolEffRes = await httpCall(baseUrl, '/api/permissions/effective', {
        headers: { cookie: carolCookie },
      });
      assert.equal(carolEffRes.status, 200);
      const carolEffBody = JSON.parse(carolEffRes.text) as EffectivePermissionsResponse;
      assert.equal(carolEffBody.isAdmin, true);
      assert.equal(carolEffBody.loginAllowed, true);

      const simAlice = await httpCall(
        baseUrl,
        '/api/admin/permissions/simulate?userId=usr_alice',
        { headers: { cookie: bobCookie } },
      );
      assert.equal(simAlice.status, 200);
      const simAliceBody = JSON.parse(simAlice.text) as AdminPermissionsSimulateResponse;
      assert.equal(simAliceBody.simulation.isAdmin, true);
      assert.equal(simAliceBody.simulation.isEnvAdmin, undefined);
      assert.ok(
        simAliceBody.simulation.assignedRoles?.some((r) => r.roleId === PLATFORM_ADMIN_ROLE_ID),
      );

      const bobConfigBeforeRevoke = await httpCall(baseUrl, '/api/admin/permissions/config', {
        headers: { cookie: bobCookie },
      });
      assert.equal(bobConfigBeforeRevoke.status, 200);
      const bobEtagBefore = String(bobConfigBeforeRevoke.headers.etag ?? '');
      const revBefore = (
        JSON.parse(bobConfigBeforeRevoke.text) as AdminPermissionsConfigResponse
      ).policyRevision;

      const bobRevokesAlice = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: bobCookie, origin: ORIGIN },
        body: { userId: 'usr_alice', roleIds: [DEFAULT_FALLBACK_ROLE_ID] },
      });
      assert.equal(bobRevokesAlice.status, 200);
      const revokeBody = JSON.parse(bobRevokesAlice.text) as AdminPermissionsRoleMutationResponse;
      assert.ok(revokeBody.policyRevision > revBefore);

      const bobConfigAfterRevoke = await httpCall(baseUrl, '/api/admin/permissions/config', {
        headers: { cookie: bobCookie, 'if-none-match': bobEtagBefore },
      });
      assert.equal(bobConfigAfterRevoke.status, 200);
      assert.notEqual(String(bobConfigAfterRevoke.headers.etag ?? ''), bobEtagBefore);

      const aliceAdminAfterRevoke = await httpCall(baseUrl, '/api/admin/permissions/config', {
        headers: { cookie: aliceCookie, 'if-none-match': aliceEtag },
      });
      assert.equal(aliceAdminAfterRevoke.status, 403);

      const aliceRolesAfterRevoke = await httpCall(baseUrl, '/api/admin/permissions/roles', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceRolesAfterRevoke.status, 403);

      const aliceEffAfterRevoke = await httpCall(baseUrl, '/api/permissions/effective', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceEffAfterRevoke.status, 200);
      const aliceEffAfterBody = JSON.parse(aliceEffAfterRevoke.text) as EffectivePermissionsResponse;
      assert.equal(aliceEffAfterBody.isAdmin, false);
      assert.equal(aliceEffAfterBody.policyRevision, revokeBody.policyRevision);
      assert.equal(aliceEffAfterBody.dataSources.orders?.allowed, false);

      const aliceAuthPermsAfter = await httpCall(baseUrl, '/api/auth/permissions', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceAuthPermsAfter.status, 200);
      const aliceAuthPermsAfterBody = JSON.parse(
        aliceAuthPermsAfter.text,
      ) as AuthPermissionsResponse & { effectivePermissions: EffectivePermissionsResponse };
      assert.equal(aliceAuthPermsAfterBody.roles.includes('platform_admin'), false);
      assert.equal(aliceAuthPermsAfterBody.effectivePermissions.isAdmin, false);

      const aliceRefreshAfter = await httpCall(baseUrl, '/api/auth/refresh', {
        method: 'POST',
        headers: { cookie: aliceCookie, origin: ORIGIN },
      });
      assert.equal(aliceRefreshAfter.status, 200);
      const aliceRefreshBody = JSON.parse(aliceRefreshAfter.text) as AuthRefreshResponse;
      assert.equal(aliceRefreshBody.user.roles.includes('platform_admin'), false);

      const aliceMcpAfterRevoke = await httpCall(baseUrl, '/api/mcp/tools/call', {
        method: 'POST',
        headers: { authorization: `Bearer ${aliceMcpToken}` },
        body: { name: 'list_orders_probe', arguments: {} },
      });
      assert.equal(aliceMcpAfterRevoke.status, 403);

      const bobRevokesCarol = await httpCall(
        baseUrl,
        '/api/admin/permissions/roles/platform_admin/members',
        {
          method: 'PUT',
          headers: { cookie: bobCookie, origin: ORIGIN },
          body: { userIds: ['usr_bob'] },
        },
      );
      assert.equal(bobRevokesCarol.status, 200);

      const carolAfterRevoke = await httpCall(baseUrl, '/api/permissions/effective', {
        headers: { cookie: carolCookie },
      });
      assert.equal(carolAfterRevoke.status, 403);
      assert.equal((JSON.parse(carolAfterRevoke.text) as { code: string }).code, 'LOGIN_NOT_ALLOWED');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('2. Env admin immutability, non-admin escalation 403, anti-self-lockout guardrail & built-in platform_admin role protection', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi91-guardrails-'));
    const orgStore = makeOrgStore();

    orgStore.upsertUser({
      userId: 'usr_env_admin',
      displayName: 'Env Protected Boss',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_env_admin',
      lastEventTs: 1,
      lastEventId: 'ev-e0',
      attributes: {
        openId: 'ou_env_admin',
        unionId: 'on_env_admin',
        email: 'env.protected@synth.local',
      },
    });
    orgStore.upsertUser({
      userId: 'usr_rbac_admin',
      displayName: 'Assigned Admin One',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_rbac_admin',
      lastEventTs: 1,
      lastEventId: 'ev-e1',
      attributes: { openId: 'ou_rbac_admin', email: 'rbac1@synth.local' },
    });
    orgStore.upsertUser({
      userId: 'usr_regular',
      displayName: 'Regular User',
      primaryDeptId: 'dept_beta',
      deptIds: ['dept_beta'],
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_regular',
      lastEventTs: 1,
      lastEventId: 'ev-e2',
      attributes: { openId: 'ou_regular', email: 'regular@synth.local' },
    });

    const cpStore = new InMemoryControlPlaneStore();
    const sessionStore = new InMemorySessionStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_cbi91_g',
      FEISHU_APP_SECRET: 'sec_cbi91_g',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
      FEISHU_ADMIN_SUBJECT_IDS: 'on_env_admin',
      FEISHU_ADMIN_EMAILS: 'env.protected@synth.local',
    });
    const provider = createFeishuIdentityProvider(authConfig.feishu!);
    const server = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot,
      auth: { config: authConfig, provider, sessionStore },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const envSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_env_admin',
          displayName: 'Env Protected Boss',
          email: 'env.protected@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_admin'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_env_admin',
        },
        ttlMs: 3_600_000,
      });
      const rbacAdminSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_rbac_admin',
          displayName: 'Assigned Admin One',
          email: 'rbac1@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_rbac_admin',
        },
        ttlMs: 3_600_000,
      });
      const regularSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_regular',
          displayName: 'Regular User',
          email: 'regular@synth.local',
          departmentId: 'dept_beta',
          ancestorDeptIds: ['dept_root', 'dept_beta'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_regular',
        },
        ttlMs: 3_600_000,
      });

      const envCookie = makeCookie(envSess.sessionId);
      const rbacCookie = makeCookie(rbacAdminSess.sessionId);
      const regularCookie = makeCookie(regularSess.sessionId);

      assert.equal(
        (
          await httpCall(baseUrl, '/api/admin/permissions/login-allowlist', {
            method: 'PUT',
            headers: { cookie: envCookie, origin: ORIGIN },
            body: {
              mode: 'allowlist',
              allowedUserIds: ['usr_rbac_admin', 'usr_regular'],
              allowedEmails: [],
              allowedDeptIds: [],
            },
          })
        ).status,
        200,
      );

      assert.equal(
        (
          await httpCall(baseUrl, '/api/admin/permissions/roles', {
            method: 'POST',
            headers: { cookie: envCookie, origin: ORIGIN },
            body: { id: 'role_ops', name: '运营专员' },
          })
        ).status,
        201,
      );

      assert.equal(
        (
          await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
            method: 'PUT',
            headers: { cookie: envCookie, origin: ORIGIN },
            body: { userId: 'usr_rbac_admin', roleIds: [PLATFORM_ADMIN_ROLE_ID] },
          })
        ).status,
        200,
      );

      const nonAdminGrantSelf = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: regularCookie, origin: ORIGIN },
        body: { userId: 'usr_regular', roleIds: [PLATFORM_ADMIN_ROLE_ID] },
      });
      assert.equal(nonAdminGrantSelf.status, 403);

      const nonAdminRoleMembers = await httpCall(
        baseUrl,
        '/api/admin/permissions/roles/platform_admin/members',
        {
          method: 'PUT',
          headers: { cookie: regularCookie, origin: ORIGIN },
          body: { userIds: ['usr_regular'] },
        },
      );
      assert.equal(nonAdminRoleMembers.status, 403);

      const nonAdminCreateRole = await httpCall(baseUrl, '/api/admin/permissions/roles', {
        method: 'POST',
        headers: { cookie: regularCookie, origin: ORIGIN },
        body: { name: 'Rogue Role' },
      });
      assert.equal(nonAdminCreateRole.status, 403);

      for (const envAlias of [
        'usr_env_admin',
        'ou_env_admin',
        'feishu:ou_env_admin',
        'on_env_admin',
        'feishu:on_env_admin',
      ]) {
        const demoteSingle = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
          method: 'PUT',
          headers: { cookie: rbacCookie, origin: ORIGIN },
          body: { userId: envAlias, roleIds: [] },
        });
        assert.equal(demoteSingle.status, 400);
        assert.equal(
          (JSON.parse(demoteSingle.text) as { code: string }).code,
          'SUPER_ADMIN_ROLE_ASSIGNMENT_FORBIDDEN',
        );

        const demoteBatch = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
          method: 'PUT',
          headers: { cookie: rbacCookie, origin: ORIGIN },
          body: { assignments: { [envAlias]: ['role_ops'], usr_regular: ['role_ops'] } },
        });
        assert.equal(demoteBatch.status, 400);
        assert.equal(
          (JSON.parse(demoteBatch.text) as { code: string }).code,
          'SUPER_ADMIN_ROLE_ASSIGNMENT_FORBIDDEN',
        );

        const membersAttempt = await httpCall(
          baseUrl,
          '/api/admin/permissions/roles/platform_admin/members',
          {
            method: 'PUT',
            headers: { cookie: rbacCookie, origin: ORIGIN },
            body: { userIds: ['usr_rbac_admin', envAlias] },
          },
        );
        assert.equal(membersAttempt.status, 400);
        assert.equal(
          (JSON.parse(membersAttempt.text) as { code: string }).code,
          'SUPER_ADMIN_ROLE_ASSIGNMENT_FORBIDDEN',
        );
      }

      const selfDemoteSingle = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: rbacCookie, origin: ORIGIN },
        body: { userId: 'usr_rbac_admin', roleIds: ['role_ops'] },
      });
      assert.equal(selfDemoteSingle.status, 400);
      assert.equal(
        (JSON.parse(selfDemoteSingle.text) as { code: string }).code,
        'ADMIN_SELF_DEMOTION_FORBIDDEN',
      );

      const selfDemoteMembers = await httpCall(
        baseUrl,
        '/api/admin/permissions/roles/platform_admin/members',
        {
          method: 'PUT',
          headers: { cookie: rbacCookie, origin: ORIGIN },
          body: { userIds: [] },
        },
      );
      assert.equal(selfDemoteMembers.status, 400);
      assert.equal(
        (JSON.parse(selfDemoteMembers.text) as { code: string }).code,
        'ADMIN_SELF_DEMOTION_FORBIDDEN',
      );

      const selfKeepAdminAddCustom = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: rbacCookie, origin: ORIGIN },
        body: { userId: 'usr_rbac_admin', roleIds: [PLATFORM_ADMIN_ROLE_ID, 'role_ops'] },
      });
      assert.equal(selfKeepAdminAddCustom.status, 200);

      const delBuiltinAdmin = await httpCall(
        baseUrl,
        '/api/admin/permissions/roles/platform_admin',
        { method: 'DELETE', headers: { cookie: envCookie, origin: ORIGIN } },
      );
      assert.equal(delBuiltinAdmin.status, 400);
      assert.equal(
        (JSON.parse(delBuiltinAdmin.text) as { code: string }).code,
        'BUILTIN_ROLE_PROTECTED',
      );

      const renameBuiltinAdmin = await httpCall(
        baseUrl,
        '/api/admin/permissions/roles/platform_admin',
        {
          method: 'PUT',
          headers: { cookie: envCookie, origin: ORIGIN },
          body: { name: 'Renamed Admin' },
        },
      );
      assert.equal(renameBuiltinAdmin.status, 400);
      assert.equal(
        (JSON.parse(renameBuiltinAdmin.text) as { code: string }).code,
        'BUILTIN_ROLE_PROTECTED',
      );

      for (const spoofPayload of [
        { id: 'platform_admin', name: 'Fake Admin' },
        { name: '管理员' },
        { name: 'Admin' },
        { id: 'super_admin', name: 'Custom Super' },
        { name: '超级管理员' },
      ]) {
        const spoofRes = await httpCall(baseUrl, '/api/admin/permissions/roles', {
          method: 'POST',
          headers: { cookie: envCookie, origin: ORIGIN },
          body: spoofPayload,
        });
        assert.equal(spoofRes.status, 400);
        assert.equal(
          (JSON.parse(spoofRes.text) as { code: string }).code,
          'SUPER_ADMIN_ROLE_FORBIDDEN',
        );
      }

      const envRevokesAllAssigned = await httpCall(
        baseUrl,
        '/api/admin/permissions/roles/platform_admin/members',
        {
          method: 'PUT',
          headers: { cookie: envCookie, origin: ORIGIN },
          body: { userIds: [] },
        },
      );
      assert.equal(envRevokesAllAssigned.status, 200);

      const rbacAdminAfterEnvRevoke = await httpCall(baseUrl, '/api/admin/permissions/roles', {
        headers: { cookie: rbacCookie },
      });
      assert.equal(rbacAdminAfterEnvRevoke.status, 403);

      const rolesListAfter = await httpCall(baseUrl, '/api/admin/permissions/roles', {
        headers: { cookie: envCookie },
      });
      assert.equal(rolesListAfter.status, 200);
      const rolesListBody = JSON.parse(rolesListAfter.text) as AdminPermissionsRolesResponse;
      assert.ok(
        rolesListBody.roles.some(
          (r) =>
            r.id === BUILTIN_ADMIN_ROLE.id &&
            r.name === BUILTIN_ADMIN_ROLE.name &&
            r.isBuiltin === true,
        ),
      );
      assert.ok(
        rolesListBody.roles.some(
          (r) => r.id === BUILTIN_DEFAULT_ROLE.id && r.isBuiltin === true,
        ),
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('3. Last-admin lockout prevention when zero env admins exist', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi91-last-admin-'));
    const orgStore = makeOrgStore();
    orgStore.upsertUser({
      userId: 'usr_solo_admin',
      displayName: 'Solo Assigned Admin',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_solo_admin',
      lastEventTs: 1,
      lastEventId: 'ev-s0',
      attributes: { openId: 'ou_solo_admin', email: 'solo@synth.local' },
    });

    const cpStore = new InMemoryControlPlaneStore();
    const initialPolicy: PermissionsPolicyConfig = {
      schemaVersion: 3,
      updatedAt: new Date(0).toISOString(),
      updatedBy: 'bootstrap',
      revision: 1,
      roles: [BUILTIN_DEFAULT_ROLE, BUILTIN_ADMIN_ROLE],
      userRoleAssignments: {
        usr_solo_admin: [PLATFORM_ADMIN_ROLE_ID],
      },
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: ['usr_solo_admin'],
        allowedEmails: [],
        allowedDeptIds: [],
      },
      rules: [],
      pagePolicies: {
        defaultPolicy: {
          allowedPages: [],
          variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] },
        },
      },
      dataSourcePolicies: {
        defaultRules: {},
      },
    };
    await cpStore.savePermissionsConfig('cbi91-test-domain', initialPolicy, 'bootstrap', 'INIT');

    const sessionStore = new InMemorySessionStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_cbi91_solo',
      FEISHU_APP_SECRET: 'sec_cbi91_solo',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
    });
    const provider = createFeishuIdentityProvider(authConfig.feishu!);
    const server = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot,
      auth: { config: authConfig, provider, sessionStore },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const soloSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_solo_admin',
          displayName: 'Solo Assigned Admin',
          email: 'solo@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_solo_admin',
        },
        ttlMs: 3_600_000,
      });
      const soloCookie = makeCookie(soloSess.sessionId);

      const cfgRes = await httpCall(baseUrl, '/api/admin/permissions/config', {
        headers: { cookie: soloCookie },
      });
      assert.equal(cfgRes.status, 200);
      const cfgBody = JSON.parse(cfgRes.text) as AdminPermissionsConfigResponse;
      assert.equal(cfgBody.protectedAdmins.length, 0);

      const selfLockout1 = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: soloCookie, origin: ORIGIN },
        body: { userId: 'usr_solo_admin', roleIds: [] },
      });
      assert.equal(selfLockout1.status, 400);
      assert.equal(
        (JSON.parse(selfLockout1.text) as { code: string }).code,
        'ADMIN_SELF_DEMOTION_FORBIDDEN',
      );

      const selfLockout2 = await httpCall(
        baseUrl,
        '/api/admin/permissions/roles/platform_admin/members',
        {
          method: 'PUT',
          headers: { cookie: soloCookie, origin: ORIGIN },
          body: { userIds: [] },
        },
      );
      assert.equal(selfLockout2.status, 400);
      assert.equal(
        (JSON.parse(selfLockout2.text) as { code: string }).code,
        'ADMIN_SELF_DEMOTION_FORBIDDEN',
      );

      const stillAdminRes = await httpCall(baseUrl, '/api/admin/permissions/roles', {
        headers: { cookie: soloCookie },
      });
      assert.equal(stillAdminRes.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('4. Addendum #194 — Admin global page & data permissions invariant (rows/columns/views) unaffected by legacy user rules + clean restoration on revocation', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi91-global-invariant-'));
    seedSyntheticLake(lakeRoot);
    const orgStore = makeOrgStore();

    orgStore.upsertUser({
      userId: 'usr_env_boss',
      displayName: 'Env Super Admin',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_env_boss',
      lastEventTs: 1,
      lastEventId: 'ev-g0',
      attributes: { openId: 'ou_env_boss', unionId: 'on_env_boss', email: 'env.boss@synth.local' },
    });
    orgStore.upsertUser({
      userId: 'usr_alice',
      displayName: 'Alice Scoped',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_alice',
      lastEventTs: 1,
      lastEventId: 'ev-g1',
      attributes: { openId: 'ou_alice', unionId: 'on_alice', email: 'alice@synth.local' },
    });

    const cpStore = new InMemoryControlPlaneStore();
    const sessionStore = new InMemorySessionStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_cbi91_inv',
      FEISHU_APP_SECRET: 'sec_cbi91_inv',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
      FEISHU_ADMIN_SUBJECT_IDS: 'on_env_boss',
      FEISHU_ADMIN_EMAILS: 'env.boss@synth.local',
    });
    const provider = createFeishuIdentityProvider(authConfig.feishu!);
    const server = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot,
      auth: { config: authConfig, provider, sessionStore },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const envSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_env_boss',
          displayName: 'Env Super Admin',
          email: 'env.boss@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_admin'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_env_boss',
        },
        ttlMs: 3_600_000,
      });
      const aliceSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_alice',
          displayName: 'Alice Scoped',
          email: 'alice@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_alice',
        },
        ttlMs: 3_600_000,
      });
      const envCookie = makeCookie(envSess.sessionId);
      const aliceCookie = makeCookie(aliceSess.sessionId);

      const allowRes = await httpCall(baseUrl, '/api/admin/permissions/login-allowlist', {
        method: 'PUT',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: {
          mode: 'allowlist',
          allowedUserIds: ['usr_alice'],
          allowedEmails: [],
          allowedDeptIds: [],
        },
      });
      assert.equal(allowRes.status, 200);

      const createRuleRes = await httpCall(baseUrl, '/api/admin/permissions/rules', {
        method: 'POST',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: {
          name: 'Alice Narrow Scope Rule',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'user', operator: 'in', values: ['usr_alice'] }],
          },
          pageConfigs: {
            overview: {},
          },
          dataSourcePolicies: {
            orders: {
              enabled: true,
              actions: ['read'],
              recordScope: {
                kind: 'conditions',
                conditionGroup: {
                  combinator: 'and',
                  conditions: [
                    {
                      field: 'dept_key',
                      operator: 'org_exact',
                      orgTreeMode: 'exact',
                      valueSource: { kind: 'literal', values: ['alpha_bu'], orgTreeMode: 'exact' },
                    },
                  ],
                },
              },
              fieldPermissions: { mode: 'custom', readableFields: ['order_id'] },
              viewPermissions: { mode: 'custom', allowedViewIds: ['view_alpha'] },
            },
          },
        },
      });
      assert.equal(createRuleRes.status, 201);
      const createdRuleId = (JSON.parse(createRuleRes.text) as { rule: { id: string } }).rule.id;

      const aliceEffBefore = await httpCall(baseUrl, '/api/permissions/effective', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceEffBefore.status, 200);
      const beforeBody = JSON.parse(aliceEffBefore.text) as EffectivePermissionsResponse;
      assert.equal(beforeBody.isAdmin, false);
      assert.equal(beforeBody.allowedPages.includes('*'), false);
      assert.equal(beforeBody.allowedPages.includes('overview'), true);
      assert.equal(beforeBody.allowedPages.includes('analytics'), false);
      assert.equal(beforeBody.dataSources.orders?.recordScopeKind, 'conditions');
      assert.deepEqual(beforeBody.dataSources.orders?.fieldPermissions, {
        mode: 'custom',
        readableFields: ['order_id'],
      });
      assert.deepEqual(beforeBody.dataSources.orders?.viewPermissions, {
        mode: 'custom',
        allowedViewIds: ['view_alpha'],
      });

      const promoteRes = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: { userId: 'usr_alice', roleIds: [PLATFORM_ADMIN_ROLE_ID] },
      });
      assert.equal(promoteRes.status, 200);

      const aliceEffAdmin = await httpCall(baseUrl, '/api/permissions/effective', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceEffAdmin.status, 200);
      const adminBody = JSON.parse(aliceEffAdmin.text) as EffectivePermissionsResponse;
      assert.equal(adminBody.isAdmin, true);
      assert.deepEqual(adminBody.allowedPages, ['*']);
      assert.deepEqual(adminBody.variables.allowedValues, ['*']);
      assert.equal(adminBody.dataSources.orders?.allowed, true);
      assert.equal(adminBody.dataSources.orders?.mode, 'all');
      assert.equal(adminBody.dataSources.orders?.recordScopeKind, 'all');
      assert.equal(adminBody.dataSources.orders?.fieldPermissions, undefined);
      assert.equal(adminBody.dataSources.orders?.viewPermissions, undefined);

      const simAliceAdminRes = await httpCall(
        baseUrl,
        '/api/admin/permissions/simulate?userId=usr_alice',
        { headers: { cookie: envCookie } },
      );
      assert.equal(simAliceAdminRes.status, 200);
      const simAliceAdmin = (JSON.parse(simAliceAdminRes.text) as AdminPermissionsSimulateResponse)
        .simulation;
      assert.equal(simAliceAdmin.isAdmin, true);
      assert.deepEqual(simAliceAdmin.allowedPages, ['*']);
      assert.deepEqual(simAliceAdmin.matchedRules, []);
      assert.equal(simAliceAdmin.pagesAttribution.kind, 'admin_bypass');
      assert.equal(simAliceAdmin.dataSources.orders?.attribution.kind, 'admin_bypass');
      assert.equal(simAliceAdmin.dataSources.orders?.recordScopeKind, 'all');
      assert.equal(simAliceAdmin.dataSources.orders?.fieldPermissions, undefined);
      assert.equal(simAliceAdmin.dataSources.orders?.viewPermissions, undefined);

      const simEnvAdminRes = await httpCall(
        baseUrl,
        '/api/admin/permissions/simulate?userId=usr_env_boss',
        { headers: { cookie: envCookie } },
      );
      assert.equal(simEnvAdminRes.status, 200);
      const simEnvAdmin = (JSON.parse(simEnvAdminRes.text) as AdminPermissionsSimulateResponse)
        .simulation;
      assert.equal(simEnvAdmin.isAdmin, true);
      assert.equal(simEnvAdmin.isEnvAdmin, true);
      assert.deepEqual(simEnvAdmin.allowedPages, ['*']);
      assert.equal(simEnvAdmin.pagesAttribution.kind, 'admin_bypass');
      assert.equal(simEnvAdmin.dataSources.orders?.attribution.kind, 'admin_bypass');

      const readConfigWithLegacyRule = await httpCall(baseUrl, '/api/admin/permissions/config', {
        headers: { cookie: envCookie },
      });
      assert.equal(readConfigWithLegacyRule.status, 200);

      const updateLegacyRuleRes = await httpCall(
        baseUrl,
        `/api/admin/permissions/rules/${encodeURIComponent(createdRuleId)}`,
        {
          method: 'PUT',
          headers: { cookie: envCookie, origin: ORIGIN },
          body: {
            name: 'Alice Narrow Scope Rule (Legacy Kept)',
            enabled: true,
            scope: {
              combinator: 'and',
              conditions: [{ dimension: 'user', operator: 'in', values: ['usr_alice'] }],
            },
            pageConfigs: { overview: {} },
            dataSourcePolicies: {
              orders: {
                enabled: true,
                actions: ['read'],
                recordScope: {
                  kind: 'conditions',
                  conditionGroup: {
                    combinator: 'and',
                    conditions: [
                      {
                        field: 'dept_key',
                        operator: 'org_exact',
                        orgTreeMode: 'exact',
                        valueSource: { kind: 'literal', values: ['alpha_bu'], orgTreeMode: 'exact' },
                      },
                    ],
                  },
                },
                fieldPermissions: { mode: 'custom', readableFields: ['order_id'] },
                viewPermissions: { mode: 'custom', allowedViewIds: ['view_alpha'] },
              },
            },
          },
        },
      );
      assert.equal(updateLegacyRuleRes.status, 200);

      const revokeRes = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: { userId: 'usr_alice', roleIds: [DEFAULT_FALLBACK_ROLE_ID] },
      });
      assert.equal(revokeRes.status, 200);

      const aliceEffRestored = await httpCall(baseUrl, '/api/permissions/effective', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(aliceEffRestored.status, 200);
      const restoredBody = JSON.parse(aliceEffRestored.text) as EffectivePermissionsResponse;
      assert.equal(restoredBody.isAdmin, false);
      assert.equal(restoredBody.allowedPages.includes('*'), false);
      assert.equal(restoredBody.allowedPages.includes('overview'), true);
      assert.equal(restoredBody.allowedPages.includes('analytics'), false);
      assert.equal(restoredBody.dataSources.orders?.recordScopeKind, 'conditions');
      assert.deepEqual(restoredBody.dataSources.orders?.fieldPermissions, {
        mode: 'custom',
        readableFields: ['order_id'],
      });
      assert.deepEqual(restoredBody.dataSources.orders?.viewPermissions, {
        mode: 'custom',
        allowedViewIds: ['view_alpha'],
      });

      const simAliceRestored = await httpCall(
        baseUrl,
        '/api/admin/permissions/simulate?userId=usr_alice',
        { headers: { cookie: envCookie } },
      );
      assert.equal(simAliceRestored.status, 200);
      const simRestoredBody = (JSON.parse(simAliceRestored.text) as AdminPermissionsSimulateResponse)
        .simulation;
      assert.equal(simRestoredBody.isAdmin, false);
      assert.ok(simRestoredBody.matchedRules?.some((r) => r.ruleId === createdRuleId));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('5. Addendum #194 — Backend rule create/update/bulk rejects platform_admin in roleIds and newly adding any admin in userIds with 400', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi91-rule-scope-exclusion-'));
    const orgStore = makeOrgStore();

    orgStore.upsertUser({
      userId: 'usr_env_boss',
      displayName: 'Env Super Admin',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_env_boss',
      lastEventTs: 1,
      lastEventId: 'ev-r0',
      attributes: { openId: 'ou_env_boss', unionId: 'on_env_boss', email: 'env.boss@synth.local' },
    });
    orgStore.upsertUser({
      userId: 'usr_assigned_admin',
      displayName: 'Assigned Admin',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_assigned_admin',
      lastEventTs: 1,
      lastEventId: 'ev-r1',
      attributes: { openId: 'ou_assigned_admin', email: 'assigned@synth.local' },
    });
    orgStore.upsertUser({
      userId: 'usr_bob',
      displayName: 'Bob Regular',
      primaryDeptId: 'dept_beta',
      deptIds: ['dept_beta'],
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_bob',
      lastEventTs: 1,
      lastEventId: 'ev-r2',
      attributes: { openId: 'ou_bob', email: 'bob@synth.local' },
    });

    const cpStore = new InMemoryControlPlaneStore();
    const sessionStore = new InMemorySessionStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_cbi91_rse',
      FEISHU_APP_SECRET: 'sec_cbi91_rse',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
      FEISHU_ADMIN_SUBJECT_IDS: 'on_env_boss',
      FEISHU_ADMIN_EMAILS: 'env.boss@synth.local',
    });
    const provider = createFeishuIdentityProvider(authConfig.feishu!);
    const server = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot,
      auth: { config: authConfig, provider, sessionStore },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const envSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_env_boss',
          displayName: 'Env Super Admin',
          email: 'env.boss@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_admin'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_env_boss',
        },
        ttlMs: 3_600_000,
      });
      const envCookie = makeCookie(envSess.sessionId);

      const grantAssigned = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: { userId: 'usr_assigned_admin', roleIds: [PLATFORM_ADMIN_ROLE_ID] },
      });
      assert.equal(grantAssigned.status, 200);

      const createWithPlatformAdminRole = await httpCall(baseUrl, '/api/admin/permissions/rules', {
        method: 'POST',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: {
          name: 'Invalid Admin Role Rule',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'role', operator: 'in', values: [PLATFORM_ADMIN_ROLE_ID] }],
          },
          pageConfigs: { overview: {} },
          dataSourcePolicies: {},
        },
      });
      assert.equal(createWithPlatformAdminRole.status, 400);
      assert.equal(
        (JSON.parse(createWithPlatformAdminRole.text) as { code: string }).code,
        'SUPER_ADMIN_ROLE_FORBIDDEN',
      );

      for (const forbiddenUserToken of [
        'usr_env_boss',
        'ou_env_boss',
        'feishu:ou_env_boss',
        'env.boss@synth.local',
        'usr_assigned_admin',
        'ou_assigned_admin',
        'feishu:ou_assigned_admin',
        'assigned@synth.local',
      ]) {
        const res = await httpCall(baseUrl, '/api/admin/permissions/rules', {
          method: 'POST',
          headers: { cookie: envCookie, origin: ORIGIN },
          body: {
            name: `Forbidden Admin Scope ${forbiddenUserToken}`,
            enabled: true,
            scope: {
              combinator: 'and',
              conditions: [{ dimension: 'user', operator: 'in', values: [forbiddenUserToken] }],
            },
            pageConfigs: { overview: {} },
            dataSourcePolicies: {},
          },
        });
        assert.equal(res.status, 400, `Expected 400 for admin token ${forbiddenUserToken}`);
        assert.equal(
          (JSON.parse(res.text) as { code: string }).code,
          'ADMIN_RULE_SCOPE_FORBIDDEN',
        );
      }

      const validCreate = await httpCall(baseUrl, '/api/admin/permissions/rules', {
        method: 'POST',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: {
          name: 'Bob Valid Rule',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'user', operator: 'in', values: ['usr_bob'] }],
          },
          pageConfigs: { overview: {} },
          dataSourcePolicies: {},
        },
      });
      assert.equal(validCreate.status, 201);
      const bobRuleId = (JSON.parse(validCreate.text) as { rule: { id: string } }).rule.id;

      const updateAddingRole = await httpCall(
        baseUrl,
        `/api/admin/permissions/rules/${encodeURIComponent(bobRuleId)}`,
        {
          method: 'PUT',
          headers: { cookie: envCookie, origin: ORIGIN },
          body: {
            name: 'Bob Valid Rule',
            enabled: true,
            scope: {
              combinator: 'or',
              conditions: [
                { dimension: 'user', operator: 'in', values: ['usr_bob'] },
                { dimension: 'role', operator: 'in', values: [PLATFORM_ADMIN_ROLE_ID] },
              ],
            },
            pageConfigs: { overview: {} },
            dataSourcePolicies: {},
          },
        },
      );
      assert.equal(updateAddingRole.status, 400);
      assert.equal(
        (JSON.parse(updateAddingRole.text) as { code: string }).code,
        'SUPER_ADMIN_ROLE_FORBIDDEN',
      );

      const updateAddingAssignedAdmin = await httpCall(
        baseUrl,
        `/api/admin/permissions/rules/${encodeURIComponent(bobRuleId)}`,
        {
          method: 'PUT',
          headers: { cookie: envCookie, origin: ORIGIN },
          body: {
            name: 'Bob Valid Rule',
            enabled: true,
            scope: {
              combinator: 'and',
              conditions: [
                { dimension: 'user', operator: 'in', values: ['usr_bob', 'usr_assigned_admin'] },
              ],
            },
            pageConfigs: { overview: {} },
            dataSourcePolicies: {},
          },
        },
      );
      assert.equal(updateAddingAssignedAdmin.status, 400);
      assert.equal(
        (JSON.parse(updateAddingAssignedAdmin.text) as { code: string }).code,
        'ADMIN_RULE_SCOPE_FORBIDDEN',
      );

      const bulkWithNewAdmin = await httpCall(baseUrl, '/api/admin/permissions/rules', {
        method: 'PUT',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: {
          rules: [
            {
              id: bobRuleId,
              name: 'Bob Valid Rule',
              enabled: true,
              scope: {
                combinator: 'and',
                conditions: [
                  { dimension: 'user', operator: 'in', values: ['usr_bob', 'usr_env_boss'] },
                ],
              },
              pageConfigs: { overview: {} },
              dataSourcePolicies: {},
            },
          ],
        },
      });
      assert.equal(bulkWithNewAdmin.status, 400);
      assert.equal(
        (JSON.parse(bulkWithNewAdmin.text) as { code: string }).code,
        'ADMIN_RULE_SCOPE_FORBIDDEN',
      );

      const promoteBob = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: { userId: 'usr_bob', roleIds: [PLATFORM_ADMIN_ROLE_ID] },
      });
      assert.equal(promoteBob.status, 200);

      const bulkKeepingLegacyBob = await httpCall(baseUrl, '/api/admin/permissions/rules', {
        method: 'PUT',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: {
          rules: [
            {
              id: bobRuleId,
              name: 'Bob Legacy Kept Rule',
              enabled: false,
              scope: {
                combinator: 'and',
                conditions: [{ dimension: 'user', operator: 'in', values: ['usr_bob'] }],
              },
              pageConfigs: { overview: {} },
              dataSourcePolicies: {},
            },
          ],
        },
      });
      assert.equal(bulkKeepingLegacyBob.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('6. CR P1 regressions — Cerbos drops platform_user & clears allowDetailDrilldown; /slices/* returns 409 POLICY_REVISION_STALE on promote & revoke; self-demotion alias, nonexistent last-admin, and email canonicalization', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi91-cr-p1-'));
    seedSyntheticLake(lakeRoot);
    const orgStore = makeOrgStore();

    orgStore.upsertUser({
      userId: 'usr_env_boss',
      displayName: 'Env Super Admin',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_env_boss',
      lastEventTs: 1,
      lastEventId: 'ev-p1-0',
      attributes: { openId: 'ou_env_boss', unionId: 'on_env_boss', email: 'env.boss@synth.local' },
    });
    orgStore.upsertUser({
      userId: 'usr_alice',
      displayName: 'Alice Restricted Viewer',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_alice',
      lastEventTs: 1,
      lastEventId: 'ev-p1-1',
      attributes: {
        openId: 'ou_alice',
        email: 'alice@synth.local',
        allowDetailDrilldown: false,
      },
    });
    orgStore.upsertUser({
      userId: 'usr_bob',
      displayName: 'Bob Email Target',
      primaryDeptId: 'dept_beta',
      deptIds: ['dept_beta'],
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_bob',
      lastEventTs: 1,
      lastEventId: 'ev-p1-2',
      attributes: { openId: 'ou_bob', email: 'bob@synth.local' },
    });

    const baseExt = makeDomainExtension();
    const denyPlatformUserExt: ApiDomainExtension = {
      ...baseExt,
      slices: [
        {
          name: 'summary',
          lakeArtifact: 'dwd/orders.json',
          wave: 1,
          layer: 'layer1_summary',
          cerbosResource: 'bi_dashboard',
          cerbosAction: 'view_summary',
          targetKind: 'ledger_row',
          orderBy: ['order_id'],
        },
        ...baseExt.slices!,
      ],
      cerbos: {
        ...TEST_CERBOS_BUNDLE,
        policies: [
          ...TEST_CERBOS_BUNDLE.policies,
          {
            id: 'cbi91_deny_platform_user_detail',
            kind: 'resource',
            resource: 'ledger_row',
            version: '1.0',
            layer: 'layer2_row',
            rules: [
              {
                actions: ['view_detail'],
                effect: 'EFFECT_DENY',
                roles: ['platform_user'],
              },
            ],
          },
        ],
      },
    };

    const cpStore = new InMemoryControlPlaneStore();
    const sessionStore = new InMemorySessionStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_cbi91_p1',
      FEISHU_APP_SECRET: 'sec_cbi91_p1',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
      FEISHU_ADMIN_SUBJECT_IDS: 'on_env_boss',
      FEISHU_ADMIN_EMAILS: 'env.boss@synth.local',
    });
    const provider = createFeishuIdentityProvider(authConfig.feishu!);
    const server = createPlatformServer({
      domainExtension: denyPlatformUserExt,
      lakeRoot,
      auth: { config: authConfig, provider, sessionStore },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const envSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_env_boss',
          displayName: 'Env Super Admin',
          email: 'env.boss@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_admin'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_env_boss',
        },
        ttlMs: 3_600_000,
      });
      const aliceMismatchSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'feishu:on_alice_session_only',
          displayName: 'Alice Restricted Viewer',
          email: 'alice@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_alice',
        },
        ttlMs: 3_600_000,
      });
      const bobSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_bob',
          displayName: 'Bob Email Target',
          email: 'bob@synth.local',
          departmentId: 'dept_beta',
          ancestorDeptIds: ['dept_root', 'dept_beta'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_bob',
        },
        ttlMs: 3_600_000,
      });

      const envCookie = makeCookie(envSess.sessionId);
      const aliceCookie = makeCookie(aliceMismatchSess.sessionId);
      const bobCookie = makeCookie(bobSess.sessionId);

      const allowRes = await httpCall(baseUrl, '/api/admin/permissions/login-allowlist', {
        method: 'PUT',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: {
          mode: 'allowlist',
          allowedUserIds: ['usr_alice', 'usr_bob'],
          allowedEmails: [],
          allowedDeptIds: [],
        },
      });
      assert.equal(allowRes.status, 200);

      const manifestBeforePromote = await httpCall(baseUrl, '/api/datasets/manifest?format=json', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(manifestBeforePromote.status, 200);
      const prePromoteSliceUrl = (
        JSON.parse(manifestBeforePromote.text) as { slices: Array<{ url: string }> }
      ).slices[0]!.url;

      const promoteAlice = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: envCookie, origin: ORIGIN },
        body: { userId: 'usr_alice', roleIds: [PLATFORM_ADMIN_ROLE_ID] },
      });
      assert.equal(promoteAlice.status, 200);

      const alicePerms = await httpCall(baseUrl, '/api/auth/permissions', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(alicePerms.status, 200);
      const alicePermsBody = JSON.parse(alicePerms.text) as AuthPermissionsResponse;
      assert.deepEqual(alicePermsBody.roles, ['platform_admin']);
      assert.deepEqual(alicePermsBody.layer1.allowedMenus, ['overview', 'activities', 'analytics']);
      assert.deepEqual(alicePermsBody.layer1.allowedAggDeptIds, ['*']);
      assert.equal(alicePermsBody.layer1.canDrilldownFromBoard, true);
      assert.equal(alicePermsBody.layer1.detailDrilldownScope, 'all');
      assert.equal(alicePermsBody.layer2.ledger_row?.allowed, true);

      const staleAfterPromote = await httpCall(baseUrl, prePromoteSliceUrl, {
        headers: { cookie: aliceCookie },
      });
      assert.equal(staleAfterPromote.status, 409);
      const stalePromoteBody = JSON.parse(staleAfterPromote.text) as {
        code: string;
        action: string;
      };
      assert.equal(stalePromoteBody.code, 'POLICY_REVISION_STALE');
      assert.equal(stalePromoteBody.action, 'RELOAD_POLICY');

      const manifestAsAdmin = await httpCall(baseUrl, '/api/datasets/manifest?format=json', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(manifestAsAdmin.status, 200);
      const adminSliceUrl = (
        JSON.parse(manifestAsAdmin.text) as { slices: Array<{ url: string }> }
      ).slices[0]!.url;

      const crossUserReplay = await httpCall(baseUrl, adminSliceUrl, {
        headers: { cookie: bobCookie },
      });
      assert.equal(crossUserReplay.status, 403);
      assert.equal((JSON.parse(crossUserReplay.text) as { code: string }).code, 'SESSION_REVOKED');

      const selfDemoteViaAlias = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: aliceCookie, origin: ORIGIN },
        body: { userId: 'usr_alice', roleIds: [DEFAULT_FALLBACK_ROLE_ID] },
      });
      assert.equal(selfDemoteViaAlias.status, 400);
      assert.equal(
        (JSON.parse(selfDemoteViaAlias.text) as { code: string }).code,
        'ADMIN_SELF_DEMOTION_FORBIDDEN',
      );

      const grantBobByEmail = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: aliceCookie, origin: ORIGIN },
        body: { userId: 'bob@synth.local', roleIds: [PLATFORM_ADMIN_ROLE_ID] },
      });
      assert.equal(grantBobByEmail.status, 200);

      const bobRolesRes = await httpCall(baseUrl, '/api/admin/permissions/roles', {
        headers: { cookie: bobCookie },
      });
      assert.equal(bobRolesRes.status, 200);
      const bobRolesBody = JSON.parse(bobRolesRes.text) as AdminPermissionsRolesResponse;
      assert.deepEqual(bobRolesBody.userRoleAssignments.usr_bob, [PLATFORM_ADMIN_ROLE_ID]);

      const bobRevokesAlice = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: bobCookie, origin: ORIGIN },
        body: { userId: 'usr_alice', roleIds: [DEFAULT_FALLBACK_ROLE_ID] },
      });
      assert.equal(bobRevokesAlice.status, 200);

      const staleAfterRevoke = await httpCall(baseUrl, adminSliceUrl, {
        headers: { cookie: aliceCookie },
      });
      assert.equal(staleAfterRevoke.status, 409);
      const staleRevokeBody = JSON.parse(staleAfterRevoke.text) as {
        code: string;
        action: string;
      };
      assert.equal(staleRevokeBody.code, 'POLICY_REVISION_STALE');
      assert.equal(staleRevokeBody.action, 'RELOAD_POLICY');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('7. CR P1 regression — Last-admin lockout cannot be bypassed via nonexistent typo userId when zero env admins exist', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi91-typo-last-admin-'));
    const orgStore = makeOrgStore();
    orgStore.upsertUser({
      userId: 'usr_admin_a',
      displayName: 'Active Admin A',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_admin_a',
      lastEventTs: 1,
      lastEventId: 'ev-la-0',
      attributes: { openId: 'ou_admin_a', email: 'admin.a@synth.local' },
    });
    orgStore.upsertUser({
      userId: 'usr_admin_b',
      displayName: 'Active Admin B',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_admin_b',
      lastEventTs: 1,
      lastEventId: 'ev-la-1',
      attributes: { openId: 'ou_admin_b', email: 'admin.b@synth.local' },
    });

    const cpStore = new InMemoryControlPlaneStore();
    const initialPolicy: PermissionsPolicyConfig = {
      schemaVersion: 3,
      updatedAt: new Date(0).toISOString(),
      updatedBy: 'bootstrap',
      revision: 1,
      roles: [BUILTIN_DEFAULT_ROLE, BUILTIN_ADMIN_ROLE],
      userRoleAssignments: {
        usr_admin_a: [PLATFORM_ADMIN_ROLE_ID],
        usr_admin_b: [PLATFORM_ADMIN_ROLE_ID],
      },
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: ['usr_admin_a', 'usr_admin_b'],
        allowedEmails: [],
        allowedDeptIds: [],
      },
      rules: [],
      pagePolicies: {
        defaultPolicy: {
          allowedPages: [],
          variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] },
        },
      },
      dataSourcePolicies: { defaultRules: {} },
    };
    await cpStore.savePermissionsConfig('cbi91-test-domain', initialPolicy, 'bootstrap', 'INIT');

    const sessionStore = new InMemorySessionStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_cbi91_la',
      FEISHU_APP_SECRET: 'sec_cbi91_la',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
    });
    const provider = createFeishuIdentityProvider(authConfig.feishu!);
    const server = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot,
      auth: { config: authConfig, provider, sessionStore },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const adminASess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_admin_a',
          displayName: 'Active Admin A',
          email: 'admin.a@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_admin_a',
        },
        ttlMs: 3_600_000,
      });
      const adminACookie = makeCookie(adminASess.sessionId);

      const ghostSwapRes = await httpCall(
        baseUrl,
        '/api/admin/permissions/roles/platform_admin/members',
        {
          method: 'PUT',
          headers: { cookie: adminACookie, origin: ORIGIN },
          body: { userIds: ['usr_typo_nonexistent_ghost'] },
        },
      );
      assert.equal(ghostSwapRes.status, 400);
      assert.equal(
        (JSON.parse(ghostSwapRes.text) as { code: string }).code,
        'ADMIN_SELF_DEMOTION_FORBIDDEN',
      );

      const grantGhostAndDropB = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: adminACookie, origin: ORIGIN },
        body: {
          assignments: {
            usr_admin_b: [DEFAULT_FALLBACK_ROLE_ID],
            usr_typo_nonexistent_ghost: [PLATFORM_ADMIN_ROLE_ID],
          },
        },
      });
      assert.equal(grantGhostAndDropB.status, 200);

      const soloSelfDropWithGhost = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: adminACookie, origin: ORIGIN },
        body: {
          assignments: {
            usr_admin_a: [DEFAULT_FALLBACK_ROLE_ID],
            usr_typo_nonexistent_ghost: [PLATFORM_ADMIN_ROLE_ID],
          },
        },
      });
      assert.equal(soloSelfDropWithGhost.status, 400);
      assert.equal(
        (JSON.parse(soloSelfDropWithGhost.text) as { code: string }).code,
        'ADMIN_SELF_DEMOTION_FORBIDDEN',
      );

      const stillAdmin = await httpCall(baseUrl, '/api/admin/permissions/roles', {
        headers: { cookie: adminACookie },
      });
      assert.equal(stillAdmin.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
