import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  AuthProvidersResponse,
  DomainPermissionsCatalog,
} from '@local-bi/contracts';
import {
  createDefaultPermissionsConfig,
  createPlatformServer,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  InMemorySessionStore,
  PostgresControlPlaneStore,
  resolveAuthConfigFromEnv,
  type PgPoolLike,
} from '../src/index.ts';

const TEST_SECRET = 'cbi138-mock-default-allowlist-secret-32b!';
const ORIGIN = 'http://127.0.0.1:3000';

const TEST_CATALOG: DomainPermissionsCatalog = {
  defaultLandingRoute: 'overview',
  pages: [
    {
      id: 'overview',
      group: 'overview',
      label: { zh: '工作台', en: 'Overview' },
      supportsVariableFilter: false,
    },
  ],
  departmentOptions: [
    {
      key: 'dept_root',
      canonicalId: 'dept_root',
      label: { zh: '总部', en: 'HQ' },
      level: 1,
    },
  ],
  dataSources: [],
};

function httpCall(
  baseUrl: string,
  path: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  } = {},
): Promise<{
  readonly status: number;
  readonly text: string;
  readonly setCookies: readonly string[];
}> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = httpRequest(
      url,
      {
        method: options.method ?? 'GET',
        headers: {
          ...(payload ? { 'content-type': 'application/json' } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          const rawCookies = res.headers['set-cookie'];
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
            setCookies: Array.isArray(rawCookies) ? rawCookies : rawCookies ? [rawCookies] : [],
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function extractCookiePair(setCookies: readonly string[]): string {
  return setCookies
    .map((header) => header.split(';')[0]?.trim() ?? '')
    .filter(Boolean)
    .join('; ');
}

describe('CBI-138: Mock mode default V3 loginAllowlist & persona avatars', () => {
  test('1. createDefaultPermissionsConfig seeds built-in mock personas only in mock mode and stays fail-closed for non-mock providers', () => {
    const defaultCfg = createDefaultPermissionsConfig(TEST_CATALOG);
    assert.deepEqual(defaultCfg.loginAllowlist.allowedUserIds, []);

    const feishuCfg = createDefaultPermissionsConfig(TEST_CATALOG, { authProvider: 'feishu' });
    assert.deepEqual(feishuCfg.loginAllowlist.allowedUserIds, []);

    const oidcCfg = createDefaultPermissionsConfig(TEST_CATALOG, { authProvider: 'oidc' });
    assert.deepEqual(oidcCfg.loginAllowlist.allowedUserIds, []);

    const mockCfg = createDefaultPermissionsConfig(TEST_CATALOG, { authProvider: 'mock' });
    assert.ok(mockCfg.loginAllowlist.allowedUserIds.includes('usr_synth_analyst'));
    assert.ok(mockCfg.loginAllowlist.allowedUserIds.includes('usr_synth_viewer'));
    assert.equal(
      mockCfg.loginAllowlist.allowedUserIds.includes('usr_synth_admin'),
      false,
      'Superadmin bypasses allowlist automatically and must not be pinned into default allowedUserIds',
    );
  });

  test('2. Mock mode server allows Alex, Morgan, and Taylor out of the box (fixing 403) and honors explicit admin allowlist narrowing', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi138-mock-allowlist-'));
    const domainExtension: ApiDomainExtension = {
      domainId: 'cbi138-mock-app',
      permissionsCatalog: TEST_CATALOG,
    };
    const authConfig = resolveAuthConfigFromEnv({
      NODE_ENV: 'development',
      AUTH_PROVIDER: 'mock',
      SESSION_SECRET: TEST_SECRET,
      ALLOWED_ORIGINS: ORIGIN,
    });
    const controlPlaneStore = new InMemoryControlPlaneStore();
    const orgStore = new InMemoryOrgDirectoryStore();
    const sessionStore = new InMemorySessionStore();

    const server = createPlatformServer({
      lakeRoot,
      domainExtension,
      auth: { config: authConfig, sessionStore },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: controlPlaneStore },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      // Providers include avatarUrl for all mock personas
      const providersRes = await httpCall(baseUrl, '/api/auth/providers');
      assert.equal(providersRes.status, 200);
      const providersBody = JSON.parse(providersRes.text) as AuthProvidersResponse;
      assert.equal(providersBody.activeProvider, 'mock');
      assert.ok((providersBody.mockPersonas?.length ?? 0) >= 3);
      for (const persona of providersBody.mockPersonas ?? []) {
        assert.ok(
          typeof persona.avatarUrl === 'string' && persona.avatarUrl.startsWith('/avatars/'),
          `Expected avatarUrl on mock persona ${persona.personaId}`,
        );
      }

      // Out-of-the-box login succeeds for ALL built-in personas (Alex, Morgan, Taylor)
      const cookiesByPersona = new Map<string, string>();
      for (const personaId of ['synth-analyst', 'synth-admin', 'synth-viewer']) {
        const loginRes = await httpCall(baseUrl, '/api/auth/mock/login', {
          method: 'POST',
          headers: { origin: baseUrl },
          body: { personaId, returnTo: '/' },
        });
        assert.equal(
          loginRes.status,
          200,
          `Expected HTTP 200 for mock persona ${personaId}, got ${loginRes.status}: ${loginRes.text}`,
        );
        const cookie = extractCookiePair(loginRes.setCookies);
        assert.ok(cookie.length > 0, `Expected session cookie for ${personaId}`);
        cookiesByPersona.set(personaId, cookie);

        const effRes = await httpCall(baseUrl, '/api/permissions/effective', {
          headers: { cookie },
        });
        assert.equal(
          effRes.status,
          200,
          `Expected HTTP 200 on /api/permissions/effective for ${personaId}, got ${effRes.status}`,
        );
      }

      // Admin explicitly narrows loginAllowlist to exclude Taylor -> Taylor gets 403 LOGIN_NOT_ALLOWED
      const adminCookie = cookiesByPersona.get('synth-admin')!;
      const updateAllowlistRes = await httpCall(baseUrl, '/api/admin/permissions/login-allowlist', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: baseUrl },
        body: {
          mode: 'allowlist',
          allowedUserIds: ['usr_synth_analyst'],
          allowedEmails: [],
          allowedDeptIds: [],
        },
      });
      assert.equal(updateAllowlistRes.status, 200, updateAllowlistRes.text);

      const taylorDeniedRes = await httpCall(baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: baseUrl },
        body: { personaId: 'synth-viewer', returnTo: '/' },
      });
      assert.equal(taylorDeniedRes.status, 403);
      assert.equal((JSON.parse(taylorDeniedRes.text) as { code?: string }).code, 'LOGIN_NOT_ALLOWED');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('3. CR P1-2: Granular GET and DELETE /api/permissions/allowlist reflect and revoke unpersisted mock defaults', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi138-granular-allowlist-'));
    const domainExtension: ApiDomainExtension = {
      domainId: 'cbi138-granular-app',
      permissionsCatalog: TEST_CATALOG,
    };
    const authConfig = resolveAuthConfigFromEnv({
      NODE_ENV: 'development',
      AUTH_PROVIDER: 'mock',
      SESSION_SECRET: TEST_SECRET,
      ALLOWED_ORIGINS: ORIGIN,
    });
    const server = createPlatformServer({
      lakeRoot,
      domainExtension,
      auth: { config: authConfig, sessionStore: new InMemorySessionStore() },
      orgSync: { store: new InMemoryOrgDirectoryStore(), autoReconcile: false },
      controlPlane: { store: new InMemoryControlPlaneStore() },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const adminLogin = await httpCall(baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: baseUrl },
        body: { personaId: 'synth-admin' },
      });
      assert.equal(adminLogin.status, 200);
      const adminCookie = extractCookiePair(adminLogin.setCookies);

      // Fresh mock server: GET /api/permissions/allowlist exposes default mock personas
      const listRes = await httpCall(baseUrl, '/api/permissions/allowlist', {
        headers: { cookie: adminCookie },
      });
      assert.equal(listRes.status, 200);
      const listBody = JSON.parse(listRes.text) as {
        total: number;
        entries: Array<{ entryType: string; entryValue: string }>;
      };
      assert.equal(listBody.total, 2);
      const values = listBody.entries.map((e) => e.entryValue).sort();
      assert.deepEqual(values, ['usr_synth_analyst', 'usr_synth_viewer']);

      // DELETE /api/permissions/allowlist/usr_synth_viewer materializes defaults and removes Taylor
      const delRes = await httpCall(baseUrl, '/api/permissions/allowlist/usr_synth_viewer', {
        method: 'DELETE',
        headers: { cookie: adminCookie, origin: baseUrl },
      });
      assert.equal(delRes.status, 200);
      assert.equal((JSON.parse(delRes.text) as { deleted: boolean }).deleted, true);

      // Taylor is now denied (403) while Alex remains allowed (200)
      const taylorLogin = await httpCall(baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: baseUrl },
        body: { personaId: 'synth-viewer' },
      });
      assert.equal(taylorLogin.status, 403);
      assert.equal((JSON.parse(taylorLogin.text) as { code?: string }).code, 'LOGIN_NOT_ALLOWED');

      const alexLogin = await httpCall(baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: baseUrl },
        body: { personaId: 'synth-analyst' },
      });
      assert.equal(alexLogin.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('4. CR P1-1: PostgresControlPlaneStore seeds control.login_allowlist on initial metadata / granular write', async () => {
    const insertedAllowlistValues: string[] = [];
    let hasDomainRow = false;
    const fakeExecutor = {
      async query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
        if (sql.includes('UPDATE auth.auth_security_epoch')) {
          return {
            rows: [
              {
                global_epoch: 1,
                mcp_enabled: true,
                kill_switch_active: false,
                policy_revision: 2,
                triggered_by: 'usr_synth_admin',
                reason: 'test',
                updated_at: '2026-12-18T00:00:00.000Z',
              } as T,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM control.permissions_policy_config') && sql.includes('FOR UPDATE')) {
          return { rows: [] as T[], rowCount: 0 };
        }
        if (sql.includes('INSERT INTO control.permissions_policy_config')) {
          const inserted = !hasDomainRow;
          hasDomainRow = true;
          return {
            rows: inserted ? ([{ domain_id: String(params?.[0] ?? '') }] as T[]) : ([] as T[]),
            rowCount: inserted ? 1 : 0,
          };
        }
        if (sql.includes('INSERT INTO control.login_allowlist')) {
          insertedAllowlistValues.push(String(params?.[2] ?? ''));
          return { rows: [] as T[], rowCount: 1 };
        }
        return { rows: [] as T[], rowCount: 0 };
      },
    };
    const fakePool: PgPoolLike = {
      query: fakeExecutor.query.bind(fakeExecutor),
      withTransaction: async (fn) => fn(fakeExecutor),
    };
    const pgStore = new PostgresControlPlaneStore(fakePool);
    const mockDefaultConfig = createDefaultPermissionsConfig(TEST_CATALOG, { authProvider: 'mock' });

    await pgStore.savePermissionsPolicyMetadata({
      domainId: 'pg-mock-domain',
      config: mockDefaultConfig,
      actorUserId: 'usr_synth_admin',
      reason: 'create_role',
    });

    assert.deepEqual(insertedAllowlistValues.sort(), ['usr_synth_analyst', 'usr_synth_viewer']);

    // Also verify setUserRoleAssignment seeds allowlist on initial domain insert
    insertedAllowlistValues.length = 0;
    hasDomainRow = false;
    await pgStore.setUserRoleAssignment({
      domainId: 'pg-mock-domain-2',
      userId: 'usr_synth_analyst',
      roleIds: ['member'],
      actorUserId: 'usr_synth_admin',
      initialConfigIfMissing: mockDefaultConfig,
    });
    assert.deepEqual(insertedAllowlistValues.sort(), ['usr_synth_analyst', 'usr_synth_viewer']);
  });
});
