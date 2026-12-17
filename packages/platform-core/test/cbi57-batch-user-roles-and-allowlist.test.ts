import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  AuthUserIdentity,
  ColumnWhitelist,
  DomainCerbosPolicyBundle,
  DomainPermissionsCatalog,
  PermissionsPolicyConfig,
} from '@local-bi/contracts';
import {
  BUILTIN_DEFAULT_ROLE,
  createDefaultPermissionsConfig,
  createMockIdentityProvider,
  createPlatformServer,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  InMemorySessionStore,
  isUserAllowedToLogin,
  resolveAuthConfigFromEnv,
  signSessionCookieValue,
} from '../src/index.ts';

const TEST_SECRET = 'cbi57-batch-roles-and-allowlist-secret-32b!';
const ORIGIN = 'http://127.0.0.1:3000';

const TEST_CATALOG: DomainPermissionsCatalog = {
  pages: [
    { id: 'overview', group: 'overview', label: { zh: '总览', en: 'Overview' }, supportsVariableFilter: true },
    { id: 'activities', group: 'core', label: { zh: '动态', en: 'Activities' }, alwaysIncluded: true, supportsVariableFilter: true },
  ],
  departmentOptions: [
    { key: 'alpha_bu', canonicalId: 'DEPT_ALPHA', label: { zh: '阿尔法事业部', en: 'Alpha BU' }, level: 1, aliases: ['dept_alpha'] },
  ],
  dataSources: [
    { key: 'contracts', label: { zh: '合同明细', en: 'Contracts' }, description: { zh: '合同', en: 'Contracts' }, targetKinds: ['ledger_row'] },
  ],
};

const TEST_WHITELIST: ColumnWhitelist = {
  contracts: { contract_id: { col: 'contract_id', duckdbType: 'VARCHAR' } },
};

const TEST_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'cbi57-test-domain',
  defaultMenus: ['overview', 'activities'],
  policies: [
    {
      id: 'cbi57_dash',
      kind: 'resource',
      resource: 'bi_dashboard',
      version: '1.0',
      layer: 'layer1_summary',
      rules: [
        {
          actions: ['view_menu', 'view_summary', 'drilldown_from_board', 'view_detail'],
          roles: ['platform_admin', 'platform_user'],
          effect: 'EFFECT_ALLOW',
        },
      ],
    },
    {
      id: 'cbi57_ledger',
      kind: 'resource',
      resource: 'ledger_row',
      version: '1.0',
      layer: 'layer2_row',
      rules: [
        {
          actions: ['view_detail'],
          roles: ['platform_admin', 'platform_user'],
          effect: 'EFFECT_ALLOW',
        },
      ],
    },
  ],
};

function makeDomainExt(): ApiDomainExtension {
  return {
    domainId: 'cbi57-test-domain',
    slices: [
      {
        name: 'contracts',
        lakeArtifact: 'dwd/contracts.json',
        wave: 2,
        layer: 'layer2_row',
        cerbosResource: 'ledger_row',
        cerbosAction: 'view_detail',
        targetKind: 'ledger_row',
        orderBy: ['contract_id'],
      },
    ],
    columnWhitelists: TEST_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'dwd/*.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'contract_id',
    },
    cerbos: TEST_CERBOS_BUNDLE,
    mcpTools: [],
    permissionsCatalog: TEST_CATALOG,
  };
}

async function httpCall(
  baseUrl: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const url = new URL(path, baseUrl);
  const bodyStr = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (bodyStr !== undefined) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(bodyStr));
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers,
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf-8') }));
      },
    );
    req.on('error', reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

describe('CBI-57 Backend Atomic Batch User Roles & Batch Allowlist Removal', () => {
  test('PUT /user-roles { assignments } atomically replaces roles, resets to default, and rejects super admin / org unit with zero partial writes', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi57-api-'));
    try {
      const orgStore = new InMemoryOrgDirectoryStore();
      await orgStore.upsertDepartment({
        deptId: 'dept_alpha',
        externalProvider: 'feishu',
        externalId: 'ext_alpha',
        name: '阿尔法事业部',
        parentDeptId: null,
        ancestorDeptIds: [],
        isDeleted: false,
        unresolvedParent: false,
        lastEventTs: 1,
        lastEventId: 'e1',
      });
      for (const u of [
        { userId: 'usr_super', openId: 'ou_super', name: 'Super Admin', roles: ['platform_admin'] as const, email: 'super@synth.local' },
        { userId: 'usr_a', openId: 'ou_a', name: 'Alice', roles: ['platform_user'] as const, email: 'alice@synth.local' },
        { userId: 'usr_b', openId: 'ou_b', name: 'Bob', roles: ['platform_user'] as const, email: 'bob@synth.local' },
        { userId: 'usr_c', openId: 'ou_c', name: 'Charlie', roles: ['platform_user'] as const, email: 'charlie@synth.local' },
      ]) {
        await orgStore.upsertUser({
          userId: u.userId,
          externalProvider: 'feishu',
          externalSubjectId: u.openId,
          displayName: u.name,
          primaryDeptId: 'dept_alpha',
          deptIds: ['dept_alpha'],
          ancestorDeptIds: [],
          status: 'active',
          roles: [...u.roles],
          permVersion: 1,
          isSynthetic: true,
          lastEventTs: 2,
          lastEventId: `e_${u.userId}`,
          attributes: { openId: u.openId, email: u.email, roles: [...u.roles] },
        });
      }

      const controlPlaneStore = new InMemoryControlPlaneStore();
      const baseCfg = createDefaultPermissionsConfig(TEST_CATALOG);
      const seededCfg: PermissionsPolicyConfig = {
        ...baseCfg,
        loginAllowlist: {
          mode: 'allowlist',
          allowedUserIds: ['usr_a', 'usr_b', 'usr_c'],
          allowedEmails: ['bob@synth.local'],
          allowedDeptIds: [],
        },
        roles: [
          BUILTIN_DEFAULT_ROLE,
          { id: 'role_ops', name: '运营', description: '运营视角', createdAt: '2099-01-01T00:00:00.000Z', updatedAt: '2099-01-01T00:00:00.000Z' },
          { id: 'role_fin', name: '财务', description: '财务视角', createdAt: '2099-01-01T00:00:00.000Z', updatedAt: '2099-01-01T00:00:00.000Z' },
        ],
        userRoleAssignments: {
          'feishu:ou_a': ['role_ops'],
          usr_c: ['role_fin'],
        },
      };
      await controlPlaneStore.savePermissionsConfig('cbi57-test-domain', seededCfg, 'usr_super', 'SEED');

      const sessionStore = new InMemorySessionStore();
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_ENABLED: 'true',
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
        FEISHU_ADMIN_SUBJECT_IDS: 'usr_super,feishu:ou_super',
        FEISHU_ADMIN_EMAILS: 'super@synth.local',
      });

      const server = createPlatformServer({
        domainExtension: makeDomainExt(),
        lakeRoot: tmpDir,
        auth: { config: authConfig, provider: createMockIdentityProvider(), sessionStore },
        orgSync: { store: orgStore, autoReconcile: false },
        controlPlane: { store: controlPlaneStore },
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const adminIdentity: AuthUserIdentity = {
          userId: 'usr_super',
          displayName: 'Super Admin',
          email: 'super@synth.local',
          departmentId: 'dept_alpha',
          ancestorDeptIds: [],
          roles: ['platform_admin'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'feishu',
          externalSubjectId: 'ou_super',
        };
        const session = sessionStore.createSession({
          providerId: 'mock',
          user: adminIdentity,
          permHash: 'cbi57-admin-hash',
          ttlMs: 3_600_000,
        });
        const cookieVal = signSessionCookieValue(session.sessionId, TEST_SECRET);
        const adminCookie = `bi_sid=${cookieVal}`;

        const replaceRes = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            assignments: {
              usr_a: ['role_ops', 'role_fin'],
              usr_b: ['role_ops', 'role_fin'],
            },
          },
        });
        assert.equal(replaceRes.status, 200);
        const replaceBody = JSON.parse(replaceRes.text) as { config: PermissionsPolicyConfig };
        assert.deepEqual(replaceBody.config.userRoleAssignments, {
          usr_a: ['role_ops', 'role_fin'],
          usr_b: ['role_ops', 'role_fin'],
          usr_c: ['role_fin'],
        });

        const superRejectRes = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            assignments: {
              usr_c: ['role_ops'],
              usr_super: ['role_ops'],
            },
          },
        });
        assert.equal(superRejectRes.status, 400);
        assert.equal((JSON.parse(superRejectRes.text) as { code: string }).code, 'SUPER_ADMIN_ROLE_ASSIGNMENT_FORBIDDEN');

        const cfgAfterReject = await httpCall(baseUrl, '/api/admin/permissions/config', {
          headers: { cookie: adminCookie },
        });
        assert.deepEqual(
          (JSON.parse(cfgAfterReject.text) as { config: PermissionsPolicyConfig }).config.userRoleAssignments,
          {
            usr_a: ['role_ops', 'role_fin'],
            usr_b: ['role_ops', 'role_fin'],
            usr_c: ['role_fin'],
          },
        );

        const resetRes = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            assignments: {
              usr_a: [],
              usr_b: [],
            },
          },
        });
        assert.equal(resetRes.status, 200);
        const resetBody = JSON.parse(resetRes.text) as { config: PermissionsPolicyConfig };
        assert.deepEqual(resetBody.config.userRoleAssignments, {
          usr_a: [],
          usr_b: [],
          usr_c: ['role_fin'],
        });

        const builtinBatchRes = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            assignments: {
              usr_a: ['__default__'],
              usr_b: ['__default__', 'role_ops'],
            },
          },
        });
        assert.equal(builtinBatchRes.status, 200);
        const builtinBatchBody = JSON.parse(builtinBatchRes.text) as { config: PermissionsPolicyConfig };
        assert.deepEqual(builtinBatchBody.config.userRoleAssignments, {
          usr_a: ['__default__'],
          usr_b: ['__default__', 'role_ops'],
          usr_c: ['role_fin'],
        });

        const batchRemoveRes = await httpCall(baseUrl, '/api/admin/permissions/login-allowlist', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            mode: 'allowlist',
            allowedUserIds: ['usr_c'],
            allowedEmails: [],
            allowedDeptIds: [],
          },
        });
        assert.equal(batchRemoveRes.status, 200);
        const updatedAllowlist = (JSON.parse(batchRemoveRes.text) as { config: PermissionsPolicyConfig }).config
          .loginAllowlist;
        assert.deepEqual(updatedAllowlist.allowedUserIds, ['usr_c']);
        assert.deepEqual(updatedAllowlist.allowedEmails, []);

        assert.equal(
          isUserAllowedToLogin({
            identity: {
              userId: 'usr_a',
              displayName: 'Alice',
              email: 'alice@synth.local',
              departmentId: 'dept_alpha',
              ancestorDeptIds: [],
              roles: ['platform_user'],
              activeSecurityEpoch: 1,
              permVersion: 1,
              externalProvider: 'feishu',
              externalSubjectId: 'ou_a',
            },
            allowlist: updatedAllowlist,
            orgStore,
            catalog: TEST_CATALOG,
          }),
          false,
        );
        assert.equal(
          isUserAllowedToLogin({
            identity: {
              userId: 'usr_c',
              displayName: 'Charlie',
              email: 'charlie@synth.local',
              departmentId: 'dept_alpha',
              ancestorDeptIds: [],
              roles: ['platform_user'],
              activeSecurityEpoch: 1,
              permVersion: 1,
              externalProvider: 'feishu',
              externalSubjectId: 'ou_c',
            },
            allowlist: updatedAllowlist,
            orgStore,
            catalog: TEST_CATALOG,
          }),
          true,
        );
        assert.equal(
          isUserAllowedToLogin({
            identity: adminIdentity,
            allowlist: updatedAllowlist,
            orgStore,
            catalog: TEST_CATALOG,
            isConfiguredAdmin: true,
          }),
          true,
          'Env super admin remains protected from lockout',
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
