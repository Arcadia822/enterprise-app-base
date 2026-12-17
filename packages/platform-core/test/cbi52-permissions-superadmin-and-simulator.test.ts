import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  AdminPermissionsConfigResponse,
  AdminPermissionsRolesResponse,
  AdminPermissionsSimulateResponse,
  ApiDomainExtension,
  AuthUserIdentity,
  ColumnWhitelist,
  DomainCerbosPolicyBundle,
  DomainPermissionsCatalog,
  EffectivePermissionsResponse,
  PermissionsPolicyConfig,
} from '@local-bi/contracts';
import {
  BUILTIN_DEFAULT_ROLE,
  createDefaultPermissionsConfig,
  createFeishuIdentityProvider,
  createMockIdentityProvider,
  createPlatformServer,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  InMemorySessionStore,
  isReservedSuperAdminRoleIdOrName,
  isUserAllowedToLogin,
  normalizePermissionsPolicyConfig,
  resolveAuthConfigFromEnv,
  signSessionCookieValue,
} from '../src/index.ts';

const TEST_SECRET = 'cbi52-permissions-superadmin-test-secret-32b!';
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
      key: 'alpha_bu::team_a1',
      canonicalId: 'DEPT_A1',
      label: { zh: '团队A1', en: 'Team A1' },
      level: 2,
      parentKey: 'alpha_bu',
      aliases: ['dept_a1'],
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
    },
  ],
};

const TEST_WHITELIST: ColumnWhitelist = {
  orders: {
    order_id: { col: 'order_id', duckdbType: 'VARCHAR' },
    dept_key: { col: 'dept_key', duckdbType: 'VARCHAR' },
  },
};

const TEST_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'cbi52-test-domain',
  defaultMenus: ['overview', 'activities', 'analytics'],
  policies: [
    {
      id: 'cbi52_dash',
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
      id: 'cbi52_ledger',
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
    domainId: 'cbi52-test-domain',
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
    mcpTools: [],
  };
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
    lastEventId: 'ev-dept-root',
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
    lastEventId: 'ev-dept-alpha',
    unresolvedParent: false,
  });
  store.upsertDepartment({
    deptId: 'dept_a1',
    externalProvider: 'feishu',
    externalId: 'od_a1',
    name: '团队A1',
    parentDeptId: 'dept_alpha',
    ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-a1',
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
    lastEventId: 'ev-dept-beta',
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

function extractCookiePair(headers: IncomingMessage['headers'], cookieName: string): string {
  const setCookie = headers['set-cookie'];
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const entry of list) {
    const first = entry.split(';')[0]?.trim();
    if (first && first.startsWith(`${cookieName}=`)) {
      return first;
    }
  }
  throw new Error(`Cookie ${cookieName} not found in set-cookie`);
}

describe('@local-bi/platform-core CBI-52 Super-Admin Pinning, RBAC Exclusion & Simulator Parity', () => {
  test('GET /api/admin/permissions/config pins & enriches env super admins + empty allowlist anti-lockout', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi52-feishu-cfg-'));
    const orgStore = makeOrgStore();

    orgStore.upsertUser({
      userId: 'usr_env_union',
      displayName: '张超管',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha', 'dept_a1'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_env_union_open',
      lastEventTs: 1,
      lastEventId: 'ev-u1',
      attributes: {
        email: 'union.boss@corp.com',
        openId: 'ou_env_union_open',
        unionId: 'on_env_union_1',
        avatarUrl: 'https://cdn.example.com/boss1.png',
        jobTitle: 'VP Engineering',
      },
    });

    orgStore.upsertUser({
      userId: 'feishu:ou_env_email_user',
      displayName: '李财务总监',
      primaryDeptId: 'dept_beta',
      deptIds: ['dept_beta'],
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_env_email_user',
      lastEventTs: 1,
      lastEventId: 'ev-u2',
      attributes: {
        email: 'CFO.Admin@Corp.COM',
        open_id: 'ou_env_email_user',
        union_id: 'on_env_email_union',
        jobTitle: 'CFO',
      },
    });

    orgStore.upsertUser({
      userId: 'usr_attr_admin',
      displayName: 'Attr Role Admin',
      primaryDeptId: 'dept_root',
      deptIds: ['dept_root'],
      ancestorDeptIds: ['dept_root'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_attr_admin',
      lastEventTs: 1,
      lastEventId: 'ev-u3',
      attributes: {
        email: 'attr.admin@corp.com',
        roles: ['platform_admin'],
      },
    });

    orgStore.upsertUser({
      userId: 'usr_inactive_admin',
      displayName: 'Inactive Admin',
      primaryDeptId: 'dept_root',
      deptIds: ['dept_root'],
      ancestorDeptIds: ['dept_root'],
      roles: ['platform_admin'],
      status: 'inactive',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_inactive_admin',
      lastEventTs: 1,
      lastEventId: 'ev-u4',
    });

    const cpStore = new InMemoryControlPlaneStore();
    const sessionStore = new InMemorySessionStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_test_app',
      FEISHU_APP_SECRET: 'sec_test_app',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
      FEISHU_ADMIN_SUBJECT_IDS: 'on_env_union_1,feishu:on_env_union_1,ou_unmatched_env',
      FEISHU_ADMIN_EMAILS: 'cfo.admin@corp.com,unmatched.env@corp.com',
    });

    const defaultCfg = createDefaultPermissionsConfig(TEST_CATALOG);
    await cpStore.savePermissionsConfig(
      'cbi52-test-domain',
      {
        ...defaultCfg,
        roles: [
          BUILTIN_DEFAULT_ROLE,
          {
            id: 'role_analyst',
            name: '数据分析师',
            description: 'Analyst',
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
          },
          {
            id: 'super_admin',
            name: '超级管理员',
            description: 'Stray',
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
          },
        ],
        userRoleAssignments: {
          usr_env_union: ['role_analyst'],
          'feishu:ou_env_email_user': ['role_analyst'],
          usr_regular: ['role_analyst'],
        },
      },
      'usr_env_union',
    );

    const feishuProvider = createFeishuIdentityProvider(authConfig.feishu!);
    const server = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot,
      auth: { config: authConfig, provider: feishuProvider, sessionStore },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const adminIdentity: AuthUserIdentity = {
        userId: 'usr_env_union',
        displayName: '张超管',
        email: 'union.boss@corp.com',
        departmentId: 'dept_alpha',
        ancestorDeptIds: ['dept_root', 'dept_alpha'],
        roles: ['platform_admin'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        externalProvider: 'feishu',
        externalSubjectId: 'ou_env_union_open',
      };
      const adminSess = sessionStore.createSession({
        providerId: 'feishu',
        user: adminIdentity,
        permHash: 'hash_admin',
        ttlMs: 3_600_000,
      });
      const adminCookie = `bi_sid=${signSessionCookieValue(adminSess.sessionId, TEST_SECRET)}`;

      const emailAdminIdentity: AuthUserIdentity = {
        userId: 'feishu:ou_env_email_user',
        displayName: '李财务总监',
        email: 'CFO.Admin@Corp.COM',
        departmentId: 'dept_beta',
        ancestorDeptIds: ['dept_root', 'dept_beta'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        externalProvider: 'feishu',
        externalSubjectId: 'ou_env_email_user',
      };
      const emailAdminSess = sessionStore.createSession({
        providerId: 'feishu',
        user: emailAdminIdentity,
        permHash: 'hash_email_admin',
        ttlMs: 3_600_000,
      });
      const emailAdminCookie = `bi_sid=${signSessionCookieValue(emailAdminSess.sessionId, TEST_SECRET)}`;

      const cfgRes = await httpCall(baseUrl, '/api/admin/permissions/config', {
        headers: { cookie: adminCookie },
      });
      assert.equal(cfgRes.status, 200);
      const cfgBody = JSON.parse(cfgRes.text) as AdminPermissionsConfigResponse;

      assert.deepEqual(cfgBody.envAdminSubjectIds, [
        'on_env_union_1',
        'feishu:on_env_union_1',
        'ou_unmatched_env',
      ]);
      assert.deepEqual(cfgBody.envAdminEmails, [
        'cfo.admin@corp.com',
        'unmatched.env@corp.com',
      ]);

      assert.deepEqual(cfgBody.config.userRoleAssignments, {
        usr_regular: ['role_analyst'],
      });
      assert.equal(
        (cfgBody.config.roles ?? []).some((r) => r.id === 'super_admin' || r.name === '超级管理员'),
        false,
      );

      const rolesRes = await httpCall(baseUrl, '/api/admin/permissions/roles', {
        headers: { cookie: adminCookie },
      });
      assert.equal(rolesRes.status, 200);
      const rolesBody = JSON.parse(rolesRes.text) as AdminPermissionsRolesResponse;
      assert.equal(rolesBody.roles.some((r) => r.id === 'super_admin'), false);
      assert.deepEqual(rolesBody.userRoleAssignments, { usr_regular: ['role_analyst'] });

      const byId = new Map(cfgBody.protectedAdmins.map((a) => [a.userId, a]));
      assert.equal(byId.get('usr_inactive_admin'), undefined);

      const unionAdmin = byId.get('usr_env_union');
      assert.ok(unionAdmin);
      assert.equal(unionAdmin.isEnvAdmin, true);
      assert.equal(unionAdmin.openId, 'ou_env_union_open');
      assert.equal(unionAdmin.unionId, 'on_env_union_1');
      assert.equal(unionAdmin.primaryDeptId, 'dept_alpha');
      assert.deepEqual(unionAdmin.deptIds, ['dept_alpha', 'dept_a1']);
      assert.equal(unionAdmin.avatarUrl, 'https://cdn.example.com/boss1.png');
      assert.equal(unionAdmin.jobTitle, 'VP Engineering');

      const emailAdmin = byId.get('feishu:ou_env_email_user');
      assert.ok(emailAdmin);
      assert.equal(emailAdmin.isEnvAdmin, true);
      assert.equal(emailAdmin.openId, 'ou_env_email_user');
      assert.equal(emailAdmin.unionId, 'on_env_email_union');
      assert.equal(emailAdmin.jobTitle, 'CFO');

      const attrAdmin = byId.get('usr_attr_admin');
      assert.ok(attrAdmin);
      assert.equal(attrAdmin.isEnvAdmin, false);

      const fallbackSub = byId.get('ou_unmatched_env');
      assert.ok(fallbackSub);
      assert.equal(fallbackSub.isEnvAdmin, true);
      assert.equal(fallbackSub.openId, 'ou_unmatched_env');
      assert.equal(fallbackSub.externalSubjectId, 'ou_unmatched_env');

      const fallbackEmail = byId.get('unmatched.env@corp.com');
      assert.ok(fallbackEmail);
      assert.equal(fallbackEmail.isEnvAdmin, true);
      assert.equal(fallbackEmail.email, 'unmatched.env@corp.com');

      assert.equal(cfgBody.protectedAdmins.length, 5);

      const putAllowlist = await httpCall(baseUrl, '/api/admin/permissions/login-allowlist', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: {
          mode: 'allowlist',
          allowedUserIds: [],
          allowedEmails: [],
          allowedDeptIds: [],
        },
      });
      assert.equal(putAllowlist.status, 200);

      const effEmailRes = await httpCall(baseUrl, '/api/permissions/effective', {
        headers: { cookie: emailAdminCookie },
      });
      assert.equal(effEmailRes.status, 200);
      const effEmailBody = JSON.parse(effEmailRes.text) as EffectivePermissionsResponse;
      assert.equal(effEmailBody.isAdmin, true);
      assert.equal(effEmailBody.loginAllowed, true);
      assert.deepEqual(effEmailBody.allowedPages, ['*']);

      for (const target of [
        'usr_env_union',
        'on_env_union_1',
        'feishu:ou_env_email_user',
        'ou_unmatched_env',
        'unmatched.env@corp.com',
      ]) {
        const simRes = await httpCall(
          baseUrl,
          `/api/admin/permissions/simulate?userId=${encodeURIComponent(target)}`,
          { headers: { cookie: adminCookie } },
        );
        assert.equal(simRes.status, 200, `Expected 200 simulating ${target}, got ${simRes.text}`);
        const simBody = JSON.parse(simRes.text) as AdminPermissionsSimulateResponse;
        assert.equal(simBody.simulation.isAdmin, true);
        assert.equal(simBody.simulation.loginAllowed, true);
        assert.equal(simBody.simulation.pagesAttribution.kind, 'admin_bypass');
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('RBAC role CRUD & role assignments strictly reject super-admin roles and super-admin users', async () => {
    assert.equal(isReservedSuperAdminRoleIdOrName(undefined, '超级管理员'), true);
    assert.equal(isReservedSuperAdminRoleIdOrName(undefined, '  Super   Admin '), true);
    assert.equal(isReservedSuperAdminRoleIdOrName('SUPER_ADMIN', undefined), true);
    assert.equal(isReservedSuperAdminRoleIdOrName('__super_admin__', undefined), true);
    assert.equal(isReservedSuperAdminRoleIdOrName('__admin__', undefined), true);
    assert.equal(isReservedSuperAdminRoleIdOrName('role_superadmin', undefined), true);
    assert.equal(isReservedSuperAdminRoleIdOrName('platform_admin', undefined), true);
    assert.equal(isReservedSuperAdminRoleIdOrName('role_analyst', '数据分析师'), false);

    const normalized = normalizePermissionsPolicyConfig({
      ...createDefaultPermissionsConfig(TEST_CATALOG),
      roles: [
        BUILTIN_DEFAULT_ROLE,
        {
          id: 'role_viewer',
          name: '只读访客',
          description: '',
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
        },
        {
          id: 'role_super_admin',
          name: '系统超级管理员',
          description: '',
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
        },
      ],
      userRoleAssignments: {
        u_regular: ['role_viewer', 'role_super_admin', 'platform_admin'],
      },
      pagePolicies: {
        defaultPolicy: {
          allowedPages: ['overview'],
          variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
        },
        roleRules: {
          role_viewer: {
            allowedPages: ['overview'],
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
          super_admin: {
            allowedPages: ['*'],
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
        },
      },
    });
    assert.deepEqual(
      (normalized.roles ?? []).map((r) => r.id),
      ['__default__', 'platform_admin', 'role_viewer'],
    );
    assert.deepEqual(normalized.userRoleAssignments, { u_regular: ['role_viewer', 'platform_admin'] });
    assert.deepEqual(Object.keys(normalized.pagePolicies.roleRules ?? {}), ['role_viewer']);

    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi52-rbac-excl-'));
    const orgStore = makeOrgStore();
    orgStore.upsertUser({
      userId: 'usr_env_boss',
      displayName: 'Env Boss',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_boss_open',
      lastEventTs: 1,
      lastEventId: 'ev-boss',
      attributes: {
        email: 'Boss.Admin@Corp.COM',
        openId: 'ou_boss_open',
        unionId: 'on_boss_union',
      },
    });
    orgStore.upsertUser({
      userId: 'usr_regular',
      displayName: 'Regular Dept Member',
      primaryDeptId: 'dept_a1',
      deptIds: ['dept_a1'],
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_regular_open',
      lastEventTs: 1,
      lastEventId: 'ev-reg',
      attributes: {
        email: 'regular@corp.com',
        openId: 'ou_regular_open',
      },
    });

    const cpStore = new InMemoryControlPlaneStore();
    const sessionStore = new InMemorySessionStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_test_app',
      FEISHU_APP_SECRET: 'sec_test_app',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
      FEISHU_ADMIN_SUBJECT_IDS: 'on_boss_union,ou_unmatched_admin',
      FEISHU_ADMIN_EMAILS: 'boss.admin@corp.com,unmatched.boss@corp.com',
    });
    const feishuProvider = createFeishuIdentityProvider(authConfig.feishu!);
    const server = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot,
      auth: { config: authConfig, provider: feishuProvider, sessionStore },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const adminSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'usr_env_boss',
          displayName: 'Env Boss',
          email: 'Boss.Admin@Corp.COM',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          roles: ['platform_admin'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_boss_open',
        },
        permHash: 'h1',
        ttlMs: 3_600_000,
      });
      const adminCookie = `bi_sid=${signSessionCookieValue(adminSess.sessionId, TEST_SECRET)}`;

      const createValidRes = await httpCall(baseUrl, '/api/admin/permissions/roles', {
        method: 'POST',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { id: 'role_ops', name: '运营专员', description: 'Ops' },
      });
      assert.equal(createValidRes.status, 201);

      const forbiddenCreatePayloads = [
        { name: '超级管理员' },
        { name: '系统超级管理员' },
        { name: 'Super Admin' },
        { name: '  super   admin ' },
        { name: 'superadmin' },
        { id: 'super_admin', name: 'Custom Name' },
        { id: 'platform_admin', name: 'Custom Name 2' },
        { id: '__super_admin__', name: 'Custom Name 3' },
      ];
      for (const payload of forbiddenCreatePayloads) {
        const res = await httpCall(baseUrl, '/api/admin/permissions/roles', {
          method: 'POST',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: payload,
        });
        assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(payload)}, got ${res.status}`);
        assert.equal(
          (JSON.parse(res.text) as { code: string }).code,
          'SUPER_ADMIN_ROLE_FORBIDDEN',
        );
      }

      const renameRes = await httpCall(baseUrl, '/api/admin/permissions/roles/role_ops', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { name: 'Super Admin', description: 'Sneaky rename' },
      });
      assert.equal(renameRes.status, 400);
      assert.equal(
        (JSON.parse(renameRes.text) as { code: string }).code,
        'SUPER_ADMIN_ROLE_FORBIDDEN',
      );

      const superAdminTargets = [
        'usr_env_boss',
        'ou_boss_open',
        'feishu:ou_boss_open',
        'on_boss_union',
        'feishu:on_boss_union',
        'ou_unmatched_admin',
        'feishu:ou_unmatched_admin',
        'unmatched.boss@corp.com',
      ];
      for (const targetId of superAdminTargets) {
        for (const roleIds of [['role_ops'], []]) {
          const res = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
            method: 'PUT',
            headers: { cookie: adminCookie, origin: ORIGIN },
            body: { userId: targetId, roleIds },
          });
          assert.equal(
            res.status,
            400,
            `Expected 400 on PUT /user-roles for ${targetId} with roleIds=${JSON.stringify(roleIds)}`,
          );
          assert.equal(
            (JSON.parse(res.text) as { code: string }).code,
            'SUPER_ADMIN_ROLE_ASSIGNMENT_FORBIDDEN',
          );
        }

        const batchRes = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            assignments: {
              usr_regular: ['role_ops'],
              [targetId]: ['role_ops'],
            },
          },
        });
        assert.equal(batchRes.status, 400);
        assert.equal(
          (JSON.parse(batchRes.text) as { code: string }).code,
          'SUPER_ADMIN_ROLE_ASSIGNMENT_FORBIDDEN',
        );

        const membersRes = await httpCall(
          baseUrl,
          '/api/admin/permissions/roles/role_ops/members',
          {
            method: 'PUT',
            headers: { cookie: adminCookie, origin: ORIGIN },
            body: { userIds: ['usr_regular', targetId] },
          },
        );
        assert.equal(membersRes.status, 400);
        assert.equal(
          (JSON.parse(membersRes.text) as { code: string }).code,
          'SUPER_ADMIN_ROLE_ASSIGNMENT_FORBIDDEN',
        );
      }

      const okAssignRes = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { userId: 'usr_regular', roleIds: ['role_ops'] },
      });
      assert.equal(okAssignRes.status, 200);
      const okAssignBody = JSON.parse(okAssignRes.text) as {
        config: PermissionsPolicyConfig;
      };
      assert.deepEqual(okAssignBody.config.userRoleAssignments, {
        usr_regular: ['role_ops'],
      });

      const okMembersRes = await httpCall(
        baseUrl,
        '/api/admin/permissions/roles/role_ops/members',
        {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: { userIds: ['feishu:ou_regular_open'] },
        },
      );
      assert.equal(okMembersRes.status, 200);
      const okMembersBody = JSON.parse(okMembersRes.text) as {
        config: PermissionsPolicyConfig;
      };
      assert.deepEqual(okMembersBody.config.userRoleAssignments, {
        usr_regular: ['role_ops'],
      });

      orgStore.upsertUser({
        userId: 'usr_offboarded_admin',
        displayName: 'Offboarded Env Admin',
        primaryDeptId: 'dept_alpha',
        deptIds: ['dept_alpha'],
        ancestorDeptIds: ['dept_root', 'dept_alpha'],
        roles: ['platform_admin'],
        status: 'inactive',
        permVersion: 1,
        isSynthetic: false,
        externalProvider: 'feishu',
        externalSubjectId: 'ou_unmatched_admin',
        lastEventTs: 2,
        lastEventId: 'ev-offboarded-admin',
        attributes: {
          openId: 'ou_unmatched_admin',
          email: 'unmatched.boss@corp.com',
        },
      });
      const cfgAfterOffboard = await httpCall(baseUrl, '/api/admin/permissions/config', {
        headers: { cookie: adminCookie },
      });
      assert.equal(cfgAfterOffboard.status, 200);
      const cfgAfterOffboardBody = JSON.parse(cfgAfterOffboard.text) as AdminPermissionsConfigResponse;
      assert.equal(
        cfgAfterOffboardBody.protectedAdmins.some(
          (a) =>
            a.userId === 'usr_offboarded_admin' ||
            a.userId === 'ou_unmatched_admin' ||
            a.userId === 'unmatched.boss@corp.com' ||
            a.email === 'unmatched.boss@corp.com',
        ),
        false,
        'Offboarded inactive org user must not be synthesized into protectedAdmins',
      );
      for (const inactiveQuery of ['ou_unmatched_admin', 'unmatched.boss@corp.com']) {
        const simInactive = await httpCall(
          baseUrl,
          `/api/admin/permissions/simulate?userId=${encodeURIComponent(inactiveQuery)}`,
          { headers: { cookie: adminCookie } },
        );
        assert.equal(
          simInactive.status,
          404,
          `Inactive offboarded admin "${inactiveQuery}" must return 404 USER_NOT_FOUND`,
        );
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('GET /api/admin/permissions/simulate matches canonical isUserAllowedToLogin across allowlist & env-admin paths', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi52-sim-parity-'));
    const orgStore = makeOrgStore();

    orgStore.upsertUser({
      userId: 'usr_direct',
      displayName: 'Direct User',
      primaryDeptId: 'dept_beta',
      deptIds: ['dept_beta'],
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_direct',
      lastEventTs: 1,
      lastEventId: 'ev-direct',
      attributes: { openId: 'ou_direct', email: 'direct@corp.com' },
    });

    orgStore.upsertUser({
      userId: 'usr_email_allowed',
      displayName: 'Email Allowed User',
      primaryDeptId: 'dept_beta',
      deptIds: ['dept_beta'],
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_email_allowed',
      lastEventTs: 1,
      lastEventId: 'ev-email',
      attributes: { openId: 'ou_email_allowed', email: 'VIP.User@Corp.COM' },
    });

    orgStore.upsertUser({
      userId: 'usr_dept_child',
      displayName: 'Child Dept User',
      primaryDeptId: 'dept_a1',
      deptIds: ['dept_a1'],
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_dept_child',
      lastEventTs: 1,
      lastEventId: 'ev-child',
      attributes: { openId: 'ou_dept_child', email: 'child@corp.com' },
    });

    orgStore.upsertUser({
      userId: 'usr_unauth',
      displayName: 'Unauthorized User',
      primaryDeptId: 'dept_beta',
      deptIds: ['dept_beta'],
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_unauth',
      lastEventTs: 1,
      lastEventId: 'ev-unauth',
      attributes: { openId: 'ou_unauth', email: 'unauth@corp.com' },
    });

    const cpStore = new InMemoryControlPlaneStore();
    const sessionStore = new InMemorySessionStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_test_app',
      FEISHU_APP_SECRET: 'sec_test_app',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
      FEISHU_ADMIN_SUBJECT_IDS: 'ou_tree_env_admin',
      FEISHU_ADMIN_EMAILS: 'tree.email.admin@corp.com',
    });

    const baseFeishuProvider = createFeishuIdentityProvider(authConfig.feishu!);
    const feishuProvider = {
      ...baseFeishuProvider,
      async getOrgTreeMemberIndex() {
        return new Map([
          [
            'ou_tree_env_admin',
            {
              openId: 'ou_tree_env_admin',
              unionId: 'on_tree_env_admin',
              userId: 'u_tree_env',
              name: 'Tree Env Admin',
              email: 'other@corp.com',
              primaryDeptId: 'dept_beta',
              deptIds: ['dept_beta'],
              ancestorDeptIds: ['dept_root', 'dept_beta'],
              departmentPath: ['贝塔事业部'],
              status: 'active' as const,
            },
          ],
          [
            'ou_tree_email_admin',
            {
              openId: 'ou_tree_email_admin',
              unionId: 'on_tree_email_admin',
              userId: 'u_tree_email',
              name: 'Tree Email Admin',
              email: 'Tree.Email.Admin@Corp.com',
              primaryDeptId: 'dept_beta',
              deptIds: ['dept_beta'],
              ancestorDeptIds: ['dept_root', 'dept_beta'],
              departmentPath: ['贝塔事业部'],
              status: 'active' as const,
            },
          ],
        ]);
      },
    };

    const server = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot,
      auth: { config: authConfig, provider: feishuProvider, sessionStore },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const adminSess = sessionStore.createSession({
        providerId: 'feishu',
        user: {
          userId: 'feishu:ou_tree_env_admin',
          displayName: 'Tree Env Admin',
          departmentId: 'dept_beta',
          ancestorDeptIds: ['dept_root', 'dept_beta'],
          roles: ['platform_admin'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_tree_env_admin',
        },
        permHash: 'h-sim',
        ttlMs: 3_600_000,
      });
      const adminCookie = `bi_sid=${signSessionCookieValue(adminSess.sessionId, TEST_SECRET)}`;

      const allowlistPayload = {
        mode: 'allowlist' as const,
        allowedUserIds: ['feishu:ou_direct'],
        allowedEmails: ['vip.user@corp.com'],
        allowedDeptIds: ['dept_alpha'],
      };
      const putAllow = await httpCall(baseUrl, '/api/admin/permissions/login-allowlist', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: allowlistPayload,
      });
      assert.equal(putAllow.status, 200);

      const cases: Array<{
        readonly queryUserId: string;
        readonly expectedLoginAllowed: boolean;
        readonly expectedIsAdmin: boolean;
        readonly oracleIdentity?: AuthUserIdentity;
        readonly oracleConfiguredAdmin?: boolean;
      }> = [
        {
          queryUserId: 'usr_direct',
          expectedLoginAllowed: true,
          expectedIsAdmin: false,
          oracleIdentity: {
            userId: 'usr_direct',
            displayName: 'Direct User',
            email: 'direct@corp.com',
            departmentId: 'dept_beta',
            ancestorDeptIds: ['dept_root', 'dept_beta'],
            roles: ['platform_user'],
            activeSecurityEpoch: 1,
            permVersion: 1,
            externalProvider: 'feishu',
            externalSubjectId: 'ou_direct',
          },
          oracleConfiguredAdmin: false,
        },
        {
          queryUserId: 'usr_email_allowed',
          expectedLoginAllowed: true,
          expectedIsAdmin: false,
          oracleIdentity: {
            userId: 'usr_email_allowed',
            displayName: 'Email Allowed User',
            email: 'VIP.User@Corp.COM',
            departmentId: 'dept_beta',
            ancestorDeptIds: ['dept_root', 'dept_beta'],
            roles: ['platform_user'],
            activeSecurityEpoch: 1,
            permVersion: 1,
            externalProvider: 'feishu',
            externalSubjectId: 'ou_email_allowed',
          },
          oracleConfiguredAdmin: false,
        },
        {
          queryUserId: 'usr_dept_child',
          expectedLoginAllowed: true,
          expectedIsAdmin: false,
          oracleIdentity: {
            userId: 'usr_dept_child',
            displayName: 'Child Dept User',
            email: 'child@corp.com',
            departmentId: 'dept_a1',
            ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
            roles: ['platform_user'],
            activeSecurityEpoch: 1,
            permVersion: 1,
            externalProvider: 'feishu',
            externalSubjectId: 'ou_dept_child',
          },
          oracleConfiguredAdmin: false,
        },
        {
          queryUserId: 'usr_unauth',
          expectedLoginAllowed: false,
          expectedIsAdmin: false,
          oracleIdentity: {
            userId: 'usr_unauth',
            displayName: 'Unauthorized User',
            email: 'unauth@corp.com',
            departmentId: 'dept_beta',
            ancestorDeptIds: ['dept_root', 'dept_beta'],
            roles: ['platform_user'],
            activeSecurityEpoch: 1,
            permVersion: 1,
            externalProvider: 'feishu',
            externalSubjectId: 'ou_unauth',
          },
          oracleConfiguredAdmin: false,
        },
        {
          queryUserId: 'on_tree_env_admin',
          expectedLoginAllowed: true,
          expectedIsAdmin: true,
        },
        {
          queryUserId: 'feishu:ou_tree_email_admin',
          expectedLoginAllowed: true,
          expectedIsAdmin: true,
        },
      ];

      for (const c of cases) {
        const res = await httpCall(
          baseUrl,
          `/api/admin/permissions/simulate?userId=${encodeURIComponent(c.queryUserId)}`,
          { headers: { cookie: adminCookie } },
        );
        assert.equal(res.status, 200, `Expected 200 for ${c.queryUserId}, got ${res.text}`);
        const body = JSON.parse(res.text) as AdminPermissionsSimulateResponse;
        assert.equal(body.ok, true);
        assert.equal(
          body.simulation.loginAllowed,
          c.expectedLoginAllowed,
          `loginAllowed mismatch for ${c.queryUserId}`,
        );
        assert.equal(
          body.simulation.isAdmin,
          c.expectedIsAdmin,
          `isAdmin mismatch for ${c.queryUserId}`,
        );

        if (c.oracleIdentity) {
          const oracleAllowed = isUserAllowedToLogin({
            identity: c.oracleIdentity,
            allowlist: allowlistPayload,
            orgStore,
            catalog: TEST_CATALOG,
            isConfiguredAdmin: c.oracleConfiguredAdmin ?? false,
            isGuest: false,
          });
          assert.equal(
            body.simulation.loginAllowed,
            oracleAllowed,
            `Simulator diverged from isUserAllowedToLogin for ${c.queryUserId}`,
          );
        }
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
