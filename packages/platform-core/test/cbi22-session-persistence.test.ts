import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  ApiDomainExtension,
  ApiErrorEnvelope,
  AuthMockLoginResponse,
  AuthRefreshResponse,
  AuthSessionResponse,
  AuthUserIdentity,
  ColumnWhitelist,
  HeartbeatResponse,
  KillSwitchResponse,
  OrgSyncEventsResponse,
  SecurityEpochBumpResponse,
} from '@local-bi/contracts';
import {
  ControlPlaneSessionStoreBridge,
  createPlatformServer,
  DEFAULT_SESSION_TTL_SECONDS,
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  InMemorySessionStore,
  PostgresControlPlaneStore,
  resolveAuthConfigFromEnv,
  type PgPoolLike,
  type PgQueryResult,
  type PlatformServerOptions,
  type ServerIdentityOrgProvider,
} from '../src/index.ts';

const TEST_SECRET = 'cbi22-session-persistence-test-secret-32-bytes!';
const SEVEN_DAYS_SECONDS = 604_800;
const SEVEN_DAYS_MS = SEVEN_DAYS_SECONDS * 1000;
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const EIGHT_DAYS_MS = 8 * 24 * 60 * 60 * 1000;
const ORIGIN = 'http://localhost:3000';

const TEST_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept_id', duckdbType: 'VARCHAR' },
  },
};

const TEST_DOMAIN: ApiDomainExtension = {
  domainId: 'sample-domain',
  slices: [
    {
      name: 'summary_cube',
      lakeArtifact: 'ads/summary_cube.json',
      wave: 1,
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_summary',
      targetKind: 'ledger_row',
      orderBy: ['biz_month'],
    },
  ],
  columnWhitelists: TEST_WHITELIST,
  drilldownConfig: {
    lakeGlob: 'dwd/biz_month=*/part-*.json',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'biz_date DESC',
  },
  mcpTools: [],
};

interface HttpResponse {
  readonly status: number;
  readonly headers: IncomingMessage['headers'];
  readonly text: string;
}

function httpCall(
  baseUrl: string,
  path: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  } = {},
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const bodyText = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers: {
          ...(bodyText !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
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

function getSetCookies(headers: IncomingMessage['headers']): string[] {
  const raw = headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function extractCookiePair(setCookies: readonly string[], cookieName: string): string {
  for (const header of setCookies) {
    const first = header.split(';', 1)[0]?.trim() ?? '';
    if (first.startsWith(`${cookieName}=`)) {
      return first;
    }
  }
  throw new Error(`Missing Set-Cookie for ${cookieName}`);
}

function findSetCookieHeader(setCookies: readonly string[], cookieName: string): string {
  for (const header of setCookies) {
    if (header.trim().startsWith(`${cookieName}=`)) {
      return header;
    }
  }
  throw new Error(`Missing Set-Cookie header for ${cookieName}`);
}

async function startTestServer(
  lakeRoot: string,
  clock: { nowMs: number },
  overrides: {
    readonly statePath?: string | null;
    readonly useEnvStatePath?: string;
    readonly useStore?: InMemoryControlPlaneStore;
    readonly provider?: ServerIdentityOrgProvider;
    readonly providerId?: 'mock' | 'feishu';
  } = {},
): Promise<{
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: overrides.providerId ?? 'mock',
    AUTH_SESSION_SECRET: TEST_SECRET,
    AUTH_ALLOWED_ORIGINS: ORIGIN,
    ...(overrides.providerId === 'feishu'
      ? {
          FEISHU_APP_ID: 'cli_test_app_id',
          FEISHU_APP_SECRET: 'feishu-test-app-secret',
          FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
          FEISHU_ADMIN_SUBJECT_IDS: 'admin-sub-001',
        }
      : {}),
    ...(overrides.useEnvStatePath !== undefined
      ? { CONTROL_PLANE_STATE_PATH: overrides.useEnvStatePath }
      : {}),
  });

  const serverOpts: PlatformServerOptions = {
    domainExtension: TEST_DOMAIN,
    lakeRoot,
    auth: {
      config: authConfig,
      nowMs: () => clock.nowMs,
      ...(overrides.provider ? { provider: overrides.provider } : {}),
    },
    ...(overrides.useStore
      ? { controlPlane: { store: overrides.useStore } }
      : overrides.statePath !== undefined
        ? { controlPlane: { statePath: overrides.statePath } }
        : {}),
  };

  const server = createPlatformServer(serverOpts);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Expected TCP port address');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createFakeFeishuProvider(
  user: AuthUserIdentity,
  upstreamTokens: { accessToken: string; refreshToken?: string; expiresAtMs: number },
): ServerIdentityOrgProvider {
  return {
    providerId: 'feishu',
    supportsSso: true,
    supportsOrgSync: true,
    buildAuthorizeUrl: ({ state, redirectUri }) =>
      `https://accounts.feishu.test/authorize?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    exchangeAuthCode: async () => user,
    exchangeAuthCodeForSession: async () => ({
      user,
      upstreamTokens,
    }),
    syncDepartments: async () => [
      {
        deptId: 'dept-sales',
        externalProvider: 'feishu',
        name: 'Sales',
        parentDeptId: null,
        ancestorDeptIds: [],
        isDeleted: false,
        unresolvedParent: false,
        lastEventTs: 1,
        lastEventId: 'init-dept',
      },
    ],
    syncUsers: async () => [],
    pullOrgEvents: async () => ({
      events: [],
      nextCursor: null,
      hasMore: false,
    }),
    normalizeOrgEvent: () => {
      throw new Error('not used');
    },
  };
}

describe('@local-bi/platform-core CBI-22 7-Day Session & Persistence', () => {
  test('1. default AUTH_SESSION_TTL_SECONDS is 604800, CONTROL_PLANE_STATE_PATH validates NUL bytes, and .env.example matches', () => {
    assert.equal(DEFAULT_SESSION_TTL_SECONDS, SEVEN_DAYS_SECONDS);

    const mockCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
    });
    assert.equal(mockCfg.sessionTtlSeconds, SEVEN_DAYS_SECONDS);
    assert.equal(mockCfg.controlPlane.statePath, undefined);

    const feishuCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      FEISHU_APP_ID: 'cli_test_001',
      FEISHU_APP_SECRET: 'secret_test_001',
      CONTROL_PLANE_STATE_PATH: '  /tmp/custom-cp-state.json  ',
    });
    assert.equal(feishuCfg.sessionTtlSeconds, SEVEN_DAYS_SECONDS);
    assert.equal(feishuCfg.controlPlane.statePath, '/tmp/custom-cp-state.json');

    const emptyPathCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      CONTROL_PLANE_STATE_PATH: '   ',
    });
    assert.equal(emptyPathCfg.controlPlane.statePath, undefined);

    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          CONTROL_PLANE_STATE_PATH: '/tmp/bad\0path.json',
        }),
      /NUL/,
    );

    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
    const envExample = readFileSync(join(repoRoot, '.env.example'), 'utf8');
    assert.match(envExample, /^AUTH_SESSION_TTL_SECONDS=604800$/m);
    assert.match(envExample, /^CONTROL_PLANE_STATE_PATH=$/m);
  });

  test('2. mock login and OAuth callback issue Set-Cookie with Max-Age=604800 and 7-day expiresAt', async () => {
    const dir = makeTempDir('cbi22-login-ttl-');
    const clock = { nowMs: 1_770_000_000_000 };
    try {
      const mockSrv = await startTestServer(join(dir, 'lake-mock'), clock);
      try {
        const loginRes = await httpCall(mockSrv.baseUrl, '/api/auth/mock/login', {
          method: 'POST',
          headers: { origin: ORIGIN },
          body: { personaId: 'synth-analyst' },
        });
        assert.equal(loginRes.status, 200);
        const setCookie = findSetCookieHeader(getSetCookies(loginRes.headers), 'bi_sid');
        assert.match(setCookie, /Max-Age=604800\b/);
        assert.match(setCookie, /\bHttpOnly\b/);
        assert.match(setCookie, /\bSameSite=Lax\b/);

        const payload = JSON.parse(loginRes.text) as AuthMockLoginResponse;
        assert.equal(
          Date.parse(payload.session.expiresAt),
          clock.nowMs + SEVEN_DAYS_MS,
        );
      } finally {
        await mockSrv.close();
      }

      const feishuUser: AuthUserIdentity = {
        userId: 'feishu-u-001',
        displayName: 'Lin Wei',
        departmentId: 'dept-sales',
        ancestorDeptIds: ['dept-sales'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
      };
      const feishuProvider = createFakeFeishuProvider(feishuUser, {
        accessToken: 'u-access-secret-token-xyz',
        refreshToken: 'u-refresh-secret-token-xyz',
        expiresAtMs: clock.nowMs + 7_200_000,
      });
      const feishuSrv = await startTestServer(join(dir, 'lake-feishu'), clock, {
        providerId: 'feishu',
        provider: feishuProvider,
      });
      try {
        const startRes = await httpCall(feishuSrv.baseUrl, '/api/auth/feishu/login?returnTo=%2F', {
          headers: { host: 'localhost:3000' },
        });
        assert.equal(startRes.status, 302);
        const txCookie = extractCookiePair(getSetCookies(startRes.headers), 'bi_oauth_tx');
        const state = new URL(String(startRes.headers.location)).searchParams.get('state');
        assert.ok(state);

        const cbRes = await httpCall(
          feishuSrv.baseUrl,
          `/api/auth/feishu/callback?code=auth_code_1&state=${encodeURIComponent(state)}`,
          {
            headers: { cookie: txCookie },
          },
        );
        assert.equal(cbRes.status, 302);
        const cbCookies = getSetCookies(cbRes.headers);
        const sidCookieHeader = findSetCookieHeader(cbCookies, 'bi_sid');
        assert.match(sidCookieHeader, /Max-Age=604800\b/);
        assert.match(sidCookieHeader, /\bHttpOnly\b/);

        const sidCookie = extractCookiePair(cbCookies, 'bi_sid');
        const sessRes = await httpCall(feishuSrv.baseUrl, '/api/auth/session', {
          headers: { cookie: sidCookie },
        });
        assert.equal(sessRes.status, 200);
        const sessBody = JSON.parse(sessRes.text) as AuthSessionResponse;
        assert.equal(Date.parse(sessBody.session.expiresAt), clock.nowMs + SEVEN_DAYS_MS);
      } finally {
        await feishuSrv.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('3. active sliding renewal on POST /api/auth/refresh keeps session alive past original day-7 expiry and extendSession is monotonic', async () => {
    const dir = makeTempDir('cbi22-sliding-');
    const statePath = join(dir, 'cp-state.json');
    const clock = { nowMs: 1_770_000_000_000 };

    try {
      const srv = await startTestServer(join(dir, 'lake'), clock, { statePath });
      try {
        const loginRes = await httpCall(srv.baseUrl, '/api/auth/mock/login', {
          method: 'POST',
          headers: { origin: ORIGIN },
          body: { personaId: 'synth-analyst' },
        });
        assert.equal(loginRes.status, 200);
        const loginBody = JSON.parse(loginRes.text) as AuthMockLoginResponse;
        let cookie = extractCookiePair(getSetCookies(loginRes.headers), 'bi_sid');
        const tLogin = clock.nowMs;
        assert.equal(Date.parse(loginBody.session.expiresAt), tLogin + SEVEN_DAYS_MS);

        clock.nowMs = tLogin + THREE_DAYS_MS;
        const refreshRes = await httpCall(srv.baseUrl, '/api/auth/refresh', {
          method: 'POST',
          headers: { origin: ORIGIN, cookie },
        });
        assert.equal(refreshRes.status, 200);
        const refreshBody = JSON.parse(refreshRes.text) as AuthRefreshResponse;
        assert.equal(refreshBody.ok, true);
        assert.ok(refreshBody.accessToken.length > 0);

        const refreshedCookieHeader = findSetCookieHeader(getSetCookies(refreshRes.headers), 'bi_sid');
        assert.match(refreshedCookieHeader, /Max-Age=604800\b/);
        assert.match(refreshedCookieHeader, /\bHttpOnly\b/);
        assert.match(refreshedCookieHeader, /\bSameSite=Lax\b/);
        cookie = extractCookiePair(getSetCookies(refreshRes.headers), 'bi_sid');

        const sessRes = await httpCall(srv.baseUrl, '/api/auth/session', {
          headers: { cookie },
        });
        assert.equal(sessRes.status, 200);
        const sessBody = JSON.parse(sessRes.text) as AuthSessionResponse;
        const expectedDay10Expiry = clock.nowMs + SEVEN_DAYS_MS;
        assert.equal(Date.parse(sessBody.session.expiresAt), expectedDay10Expiry);

        const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as {
          sessions: Array<{ sessionId: string; expiresAtMs: number }>;
        };
        const persistedSess = persisted.sessions.find((s) => s.sessionId === loginBody.session.sessionId);
        assert.equal(persistedSess?.expiresAtMs, expectedDay10Expiry);

        clock.nowMs = tLogin + EIGHT_DAYS_MS;
        const day8SessRes = await httpCall(srv.baseUrl, '/api/auth/session', {
          headers: { cookie },
        });
        assert.equal(day8SessRes.status, 200);
        const day8RefreshRes = await httpCall(srv.baseUrl, '/api/auth/refresh', {
          method: 'POST',
          headers: { origin: ORIGIN, cookie },
        });
        assert.equal(day8RefreshRes.status, 200);
        const day8RefreshBody = JSON.parse(day8RefreshRes.text) as AuthRefreshResponse;
        const day8MetaRes = await httpCall(srv.baseUrl, '/api/meta/domain', {
          headers: { cookie, authorization: `Bearer ${day8RefreshBody.accessToken}` },
        });
        assert.equal(day8MetaRes.status, 200);
      } finally {
        await srv.close();
      }

      const memSessionStore = new InMemorySessionStore();
      const s = memSessionStore.createSession({
        providerId: 'mock',
        user: {
          userId: 'u1',
          displayName: 'User 1',
          departmentId: 'd1',
          ancestorDeptIds: ['d1'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
        },
        ttlMs: 1000,
        nowMs: 10_000,
      });
      assert.equal(memSessionStore.extendSession(s.sessionId, 10_500), true);
      assert.equal(memSessionStore.getSession(s.sessionId)?.expiresAtMs, 11_000);
      assert.equal(memSessionStore.extendSession(s.sessionId, 20_000), true);
      assert.equal(memSessionStore.getSession(s.sessionId)?.expiresAtMs, 20_000);
      memSessionStore.revokeSession(s.sessionId);
      assert.equal(memSessionStore.extendSession(s.sessionId, 30_000), false);
      assert.equal(memSessionStore.extendSession('missing-sid', 30_000), false);

      const memCp = new InMemoryControlPlaneStore({ nowMs: () => 10_000 });
      await memCp.createSession({
        sessionId: 'cp-s1',
        userId: 'u1',
        providerId: 'mock',
        user: s.user,
        status: 'active',
        securityEpoch: 1,
        permVersion: 1,
        permHash: 'h1',
        createdAtMs: 10_000,
        expiresAtMs: 11_000,
      });
      assert.equal(await memCp.extendSession('cp-s1', 10_200), true);
      assert.equal((await memCp.getSession('cp-s1'))?.expiresAtMs, 11_000);
      assert.equal(await memCp.extendSession('cp-s1', 25_000), true);
      assert.equal((await memCp.getSession('cp-s1'))?.expiresAtMs, 25_000);
      await memCp.revokeSession('cp-s1');
      assert.equal(await memCp.extendSession('cp-s1', 35_000), false);
      assert.equal(await memCp.extendSession('missing-cp', 35_000), false);

      const bridge = new ControlPlaneSessionStoreBridge(memCp);
      const bridgedSess = bridge.createSession({
        providerId: 'mock',
        user: s.user,
        ttlMs: 1000,
        nowMs: 10_000,
      });
      assert.equal(bridge.extendSession(bridgedSess.sessionId, 50_000), true);
      await bridge.flush();
      assert.equal((await memCp.getSession(bridgedSess.sessionId))?.expiresAtMs, 50_000);

      const executedQueries: Array<{ sql: string; params: readonly unknown[] }> = [];
      let nextRowCount = 1;
      const mockPool: PgPoolLike = {
        async query<Row = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = [],
        ): Promise<PgQueryResult<Row>> {
          executedQueries.push({ sql, params });
          return { rows: [], rowCount: nextRowCount };
        },
        async withTransaction<T>(fn: (tx: PgPoolLike) => Promise<T>): Promise<T> {
          return fn(this);
        },
      };
      const pgStore = new PostgresControlPlaneStore(mockPool);
      assert.equal(await pgStore.extendSession('pg-s1', 1_770_604_800_000), true);
      nextRowCount = 0;
      assert.equal(await pgStore.extendSession('pg-revoked', 1_770_604_800_000), false);
      assert.equal(executedQueries.length, 3);
      assert.match(executedQueries[0]!.sql, /UPDATE auth\.auth_session/i);
      assert.match(executedQueries[0]!.sql, /GREATEST\(expires_at,\s*\$2::timestamptz\)/i);
      assert.match(executedQueries[0]!.sql, /WHERE session_id = \$1 AND status = 'active'/i);
      assert.deepEqual(executedQueries[0]!.params, [
        'pg-s1',
        new Date(1_770_604_800_000).toISOString(),
      ]);
      assert.match(executedQueries[1]!.sql, /UPDATE auth\.auth_security_epoch\s+SET session_revision = session_revision \+ 1/i);
      assert.match(executedQueries[2]!.sql, /UPDATE auth\.auth_session/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('4. atomic disk persistence enforces 0600/0700 permissions, encrypts upstream tokens, rejects symlinks, and fails closed on corruption', async () => {
    const dir = makeTempDir('cbi22-atomic-');
    try {
      const platformDir = join(dir, '_platform');
      const statePath = join(platformDir, 'control-plane-state.json');
      const clock = { nowMs: 1_770_000_000_000 };

      const store1 = new FileControlPlaneStore({
        filePath: statePath,
        nowMs: () => clock.nowMs,
        tokenEncryptionSecret: TEST_SECRET,
      });
      assert.equal(existsSync(statePath), false);

      const user: AuthUserIdentity = {
        userId: 'u-oauth-1',
        displayName: 'OAuth User',
        departmentId: 'dept-1',
        ancestorDeptIds: ['dept-1'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
      };
      await store1.createSession({
        sessionId: 'sess-enc-1',
        userId: user.userId,
        providerId: 'feishu',
        user,
        status: 'active',
        securityEpoch: 1,
        permVersion: 1,
        permHash: 'perm-1',
        createdAtMs: clock.nowMs,
        expiresAtMs: clock.nowMs + SEVEN_DAYS_MS,
      });
      await store1.setUpstreamTokens('sess-enc-1', {
        accessToken: 'plaintext-upstream-access-secret-999',
        refreshToken: 'plaintext-upstream-refresh-secret-888',
        expiresAtMs: clock.nowMs + 3_600_000,
        tokenVersion: 1,
      });

      assert.equal(existsSync(statePath), true);
      assert.equal(statSync(platformDir).mode & 0o777, 0o700);
      assert.equal(statSync(statePath).mode & 0o777, 0o600);
      assert.deepEqual(readdirSync(platformDir), ['control-plane-state.json']);

      const rawDiskText = readFileSync(statePath, 'utf8');
      assert.equal(rawDiskText.includes('plaintext-upstream-access-secret-999'), false);
      assert.equal(rawDiskText.includes('plaintext-upstream-refresh-secret-888'), false);

      await Promise.all([
        store1.createSession({
          sessionId: 'sess-conc-1',
          userId: user.userId,
          providerId: 'feishu',
          user,
          status: 'active',
          securityEpoch: 1,
          permVersion: 1,
          permHash: 'perm-1',
          createdAtMs: clock.nowMs,
          expiresAtMs: clock.nowMs + SEVEN_DAYS_MS,
        }),
        store1.createSession({
          sessionId: 'sess-conc-2',
          userId: user.userId,
          providerId: 'feishu',
          user,
          status: 'active',
          securityEpoch: 1,
          permVersion: 1,
          permHash: 'perm-1',
          createdAtMs: clock.nowMs,
          expiresAtMs: clock.nowMs + SEVEN_DAYS_MS,
        }),
        store1.appendAuditLog({
          actorUserId: user.userId,
          eventAction: 'CONCURRENT_AUDIT_CHECK',
          channel: 'WEB',
          decision: 'ALLOW',
          detail: { seq: 1 },
        }),
      ]);

      const store2 = new FileControlPlaneStore({
        filePath: statePath,
        nowMs: () => clock.nowMs,
        tokenEncryptionSecret: TEST_SECRET,
      });
      assert.ok(await store2.getSession('sess-conc-1'));
      assert.ok(await store2.getSession('sess-conc-2'));
      const reloadedAudits = await store2.listAuditLogs({ eventAction: 'CONCURRENT_AUDIT_CHECK' });
      assert.equal(reloadedAudits.length, 1);
      const loadedTokens = await store2.getUpstreamTokens('sess-enc-1');
      assert.equal(loadedTokens?.accessToken, 'plaintext-upstream-access-secret-999');
      assert.equal(loadedTokens?.refreshToken, 'plaintext-upstream-refresh-secret-888');

      const storeRotated = new FileControlPlaneStore({
        filePath: statePath,
        nowMs: () => clock.nowMs,
        tokenEncryptionSecret: 'rotated-different-secret-at-least-32-bytes!',
      });
      assert.ok(await storeRotated.getSession('sess-enc-1'));
      assert.equal(await storeRotated.getUpstreamTokens('sess-enc-1'), null);

      const noSecretPath = join(dir, 'no-secret.json');
      const storeNoSecret = new FileControlPlaneStore({
        filePath: noSecretPath,
        nowMs: () => clock.nowMs,
      });
      await storeNoSecret.createSession({
        sessionId: 'sess-nosec',
        userId: user.userId,
        providerId: 'feishu',
        user,
        status: 'active',
        securityEpoch: 1,
        permVersion: 1,
        permHash: 'perm-1',
        createdAtMs: clock.nowMs,
        expiresAtMs: clock.nowMs + SEVEN_DAYS_MS,
      });
      await storeNoSecret.setUpstreamTokens('sess-nosec', {
        accessToken: 'should-never-touch-disk',
        expiresAtMs: clock.nowMs + 3_600_000,
        tokenVersion: 1,
      });
      const noSecretDisk = readFileSync(noSecretPath, 'utf8');
      assert.equal(noSecretDisk.includes('should-never-touch-disk'), false);
      assert.equal(noSecretDisk.includes('upstreamTokensEnc'), false);

      const corruptPath = join(dir, 'corrupt.json');
      writeFileSync(corruptPath, '{not-valid-json', { mode: 0o600 });
      assert.throws(() => new FileControlPlaneStore({ filePath: corruptPath }), /JSON/i);

      const badSchemaPath = join(dir, 'bad-schema.json');
      writeFileSync(badSchemaPath, JSON.stringify({ schemaVersion: 1, sessions: [] }), {
        mode: 0o600,
      });
      assert.throws(() => new FileControlPlaneStore({ filePath: badSchemaPath }), /securityEpoch/);

      const realTarget = join(dir, 'real-target.json');
      writeFileSync(realTarget, '{}', { mode: 0o600 });
      const symlinkPath = join(dir, 'symlink-state.json');
      symlinkSync(realTarget, symlinkPath);
      assert.throws(() => new FileControlPlaneStore({ filePath: symlinkPath }), /symlink/i);

      const swapPath = join(dir, 'swap-target.json');
      const swapStore = new FileControlPlaneStore({ filePath: swapPath, nowMs: () => clock.nowMs });
      symlinkSync(realTarget, swapPath);
      await assert.rejects(() => swapStore.bumpPolicyRevision('admin-1', 'test'), /symlink/i);
      assert.equal((await swapStore.getSecurityEpoch()).policyRevision, 1);

      rmSync(swapPath);
      await swapStore.createSession({
        sessionId: 'sess-after-rollback',
        userId: user.userId,
        providerId: 'mock',
        user,
        status: 'active',
        securityEpoch: 1,
        permVersion: 1,
        permHash: 'perm-1',
        createdAtMs: clock.nowMs,
        expiresAtMs: clock.nowMs + SEVEN_DAYS_MS,
      });
      const reloadedAfterRollback = new FileControlPlaneStore({ filePath: swapPath });
      assert.equal((await reloadedAfterRollback.getSecurityEpoch()).policyRevision, 1);
      assert.ok(await reloadedAfterRollback.getSession('sess-after-rollback'));

      const validRaw = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      const validSessions = validRaw.sessions as Array<Record<string, unknown>>;
      const mismatchedPath = join(dir, 'mismatch-userid.json');
      writeFileSync(
        mismatchedPath,
        JSON.stringify({
          ...validRaw,
          sessions: [{ ...validSessions[0], userId: 'attacker-other-user' }],
        }),
        { mode: 0o600 },
      );
      assert.throws(() => new FileControlPlaneStore({ filePath: mismatchedPath }), /malformed session/i);

      const dupSessionPath = join(dir, 'dup-session.json');
      writeFileSync(
        dupSessionPath,
        JSON.stringify({
          ...validRaw,
          sessions: [validSessions[0], validSessions[0]],
        }),
        { mode: 0o600 },
      );
      assert.throws(() => new FileControlPlaneStore({ filePath: dupSessionPath }), /duplicate sessionId/i);

      const dupDeviceCodePath = join(dir, 'dup-device-code.json');
      const dcEntry = {
        deviceCodeId: 'dc-1',
        deviceCodeHash: 'hash-1',
        userCode: 'ABCD-EFGH',
        clientId: 'bi-mcp-cli',
        scope: 'mcp:read',
        status: 'PENDING',
        approvedUserId: null,
        intervalSec: 5,
        lastPolledAtMs: null,
        expiresAtMs: clock.nowMs + 600_000,
        createdAtMs: clock.nowMs,
      };
      writeFileSync(
        dupDeviceCodePath,
        JSON.stringify({
          ...validRaw,
          deviceCodes: [dcEntry, { ...dcEntry, deviceCodeHash: 'hash-2', userCode: 'JKLM-NPQR' }],
        }),
        { mode: 0o600 },
      );
      assert.throws(
        () => new FileControlPlaneStore({ filePath: dupDeviceCodePath }),
        /duplicate deviceCodeId/i,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('5. sessions survive restart across separate server instances and support refresh, heartbeat, and domain metadata', async () => {
    const dir = makeTempDir('cbi22-survive-');
    try {
      for (const mode of ['default-lake', 'explicit-env'] as const) {
        const lakeRoot = join(dir, mode, 'lake');
        mkdirSync(lakeRoot, { recursive: true });
        const explicitStatePath =
          mode === 'explicit-env' ? join(dir, mode, 'custom-cp.json') : undefined;
        const clock = { nowMs: 1_770_000_000_000 };

        let cookie = '';
        let jwt = '';
        let sessionId = '';

        const srv1 = await startTestServer(lakeRoot, clock, {
          ...(explicitStatePath ? { useEnvStatePath: explicitStatePath } : {}),
        });
        try {
          const loginRes = await httpCall(srv1.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-analyst' },
          });
          assert.equal(loginRes.status, 200);
          const loginBody = JSON.parse(loginRes.text) as AuthMockLoginResponse;
          sessionId = loginBody.session.sessionId;
          jwt = loginBody.accessToken;
          cookie = extractCookiePair(getSetCookies(loginRes.headers), 'bi_sid');
        } finally {
          await srv1.close();
        }

        const expectedPath =
          explicitStatePath ?? join(lakeRoot, '_platform', 'control-plane-state.json');
        assert.equal(existsSync(expectedPath), true);

        clock.nowMs += 2 * 24 * 60 * 60 * 1000;
        const srv2 = await startTestServer(lakeRoot, clock, {
          ...(explicitStatePath ? { useEnvStatePath: explicitStatePath } : {}),
        });
        try {
          const sessRes = await httpCall(srv2.baseUrl, '/api/auth/session', {
            headers: { cookie },
          });
          assert.equal(sessRes.status, 200);
          const sessBody = JSON.parse(sessRes.text) as AuthSessionResponse;
          assert.equal(sessBody.session.sessionId, sessionId);

          const expiredRes = await httpCall(srv2.baseUrl, '/api/meta/domain', {
            headers: { authorization: `Bearer ${jwt}` },
          });
          assert.equal(expiredRes.status, 401);

          const refreshRes = await httpCall(srv2.baseUrl, '/api/auth/refresh', {
            method: 'POST',
            headers: { origin: ORIGIN, cookie },
          });
          assert.equal(refreshRes.status, 200);
          const refreshBody = JSON.parse(refreshRes.text) as AuthRefreshResponse;
          const renewedCookieHeader = findSetCookieHeader(getSetCookies(refreshRes.headers), 'bi_sid');
          assert.match(renewedCookieHeader, /Max-Age=604800\b/);
          cookie = extractCookiePair(getSetCookies(refreshRes.headers), 'bi_sid');

          const hbRes = await httpCall(srv2.baseUrl, '/api/auth/heartbeat', {
            headers: { cookie, authorization: `Bearer ${refreshBody.accessToken}` },
          });
          assert.equal(hbRes.status, 200);
          const hbBody = JSON.parse(hbRes.text) as HeartbeatResponse;
          assert.equal(hbBody.ok, true);
          assert.equal(hbBody.status, 'active');

          const metaRes = await httpCall(srv2.baseUrl, '/api/meta/domain', {
            headers: { cookie, authorization: `Bearer ${refreshBody.accessToken}` },
          });
          assert.equal(metaRes.status, 200);
        } finally {
          await srv2.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('6. cross-restart immediate invalidation preserved for logout, user offboarding, security epoch bump, and kill-switch', async () => {
    const dir = makeTempDir('cbi22-inval-');
    try {
      async function assertPurgedAcrossEndpoints(
        scenario: string,
        baseUrl: string,
        cookie: string,
        jwt: string,
        expectedCode: 'SESSION_REVOKED' | 'KILL_SWITCH_ACTIVE',
      ): Promise<void> {
        for (const [label, hdrs] of [
          ['cookie', { cookie }],
          ['jwt', { authorization: `Bearer ${jwt}` }],
        ] as const) {
          const manifestRes = await httpCall(baseUrl, '/api/datasets/manifest', { headers: hdrs });
          assert.equal(manifestRes.status, 403, `${scenario} manifest (${label}): ${manifestRes.text}`);
          const manifestErr = JSON.parse(manifestRes.text) as ApiErrorEnvelope;
          assert.equal(manifestErr.code, expectedCode);
          assert.equal(manifestErr.action, 'PURGE_LOCAL_CACHE');

          const hbRes = await httpCall(baseUrl, '/api/auth/heartbeat', { headers: hdrs });
          assert.equal(hbRes.status, 403, `heartbeat (${label})`);
          const hbBody = JSON.parse(hbRes.text) as HeartbeatResponse;
          assert.equal(hbBody.ok, false);
          assert.equal(hbBody.action, 'PURGE_LOCAL_CACHE');
        }

        const refreshRes = await httpCall(baseUrl, '/api/auth/refresh', {
          method: 'POST',
          headers: { origin: ORIGIN, cookie },
        });
        assert.equal(refreshRes.status, 403);
        const refreshErr = JSON.parse(refreshRes.text) as ApiErrorEnvelope;
        assert.equal(refreshErr.code, expectedCode);
        assert.equal(refreshErr.action, 'PURGE_LOCAL_CACHE');
      }

      {
        const lakeRoot = join(dir, 'logout-srv1');
        const clock = { nowMs: 1_770_000_000_000 };
        let cookie = '';
        let jwt = '';
        const srv1 = await startTestServer(lakeRoot, clock);
        try {
          const login = await httpCall(srv1.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-analyst' },
          });
          const body = JSON.parse(login.text) as AuthMockLoginResponse;
          jwt = body.accessToken;
          cookie = extractCookiePair(getSetCookies(login.headers), 'bi_sid');

          const logoutRes = await httpCall(srv1.baseUrl, '/api/auth/logout', {
            method: 'POST',
            headers: { origin: ORIGIN, cookie, authorization: `Bearer ${jwt}` },
          });
          assert.equal(logoutRes.status, 200);
        } finally {
          await srv1.close();
        }

        const srv2 = await startTestServer(lakeRoot, clock);
        try {
          await assertPurgedAcrossEndpoints('6a-1', srv2.baseUrl, cookie, jwt, 'SESSION_REVOKED');
        } finally {
          await srv2.close();
        }
      }

      {
        const lakeRoot = join(dir, 'logout-first-srv2');
        const clock = { nowMs: 1_770_000_000_000 };
        let cookie = '';
        let jwt = '';
        const srv1 = await startTestServer(lakeRoot, clock);
        try {
          const login = await httpCall(srv1.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-analyst' },
          });
          const body = JSON.parse(login.text) as AuthMockLoginResponse;
          jwt = body.accessToken;
          cookie = extractCookiePair(getSetCookies(login.headers), 'bi_sid');
        } finally {
          await srv1.close();
        }

        const srv2 = await startTestServer(lakeRoot, clock);
        try {
          const logoutRes = await httpCall(srv2.baseUrl, '/api/auth/logout', {
            method: 'POST',
            headers: { origin: ORIGIN, cookie },
          });
          assert.equal(logoutRes.status, 200);
          await assertPurgedAcrossEndpoints('6a-2-srv2', srv2.baseUrl, cookie, jwt, 'SESSION_REVOKED');
        } finally {
          await srv2.close();
        }

        const srv3 = await startTestServer(lakeRoot, clock);
        try {
          await assertPurgedAcrossEndpoints('6a-2-srv3', srv3.baseUrl, cookie, jwt, 'SESSION_REVOKED');
        } finally {
          await srv3.close();
        }
      }

      for (const variant of ['user.deleted', 'status-inactive'] as const) {
        const lakeRoot = join(dir, `offboard-${variant}`);
        const clock = { nowMs: 1_770_000_000_000 };
        let userCookie = '';
        let userJwt = '';
        let userId = '';

        const srv1 = await startTestServer(lakeRoot, clock);
        try {
          const userLogin = await httpCall(srv1.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-analyst' },
          });
          const userBody = JSON.parse(userLogin.text) as AuthMockLoginResponse;
          userId = userBody.user.userId;
          userJwt = userBody.accessToken;
          userCookie = extractCookiePair(getSetCookies(userLogin.headers), 'bi_sid');

          const adminLogin = await httpCall(srv1.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-admin' },
          });
          const adminBody = JSON.parse(adminLogin.text) as AuthMockLoginResponse;
          const adminCookie = extractCookiePair(getSetCookies(adminLogin.headers), 'bi_sid');

          const eventPayload =
            variant === 'user.deleted'
              ? {
                  eventId: 'evt-offboard-del-1',
                  providerId: 'mock',
                  eventType: 'user.deleted',
                  eventTs: clock.nowMs + 1000,
                  isSynthetic: true,
                  user: {
                    userId,
                    externalSubjectId: userId,
                    displayName: userBody.user.displayName,
                    primaryDeptId: userBody.user.departmentId,
                    deptIds: [userBody.user.departmentId],
                    status: 'inactive',
                    roles: ['platform_user'],
                  },
                }
              : {
                  eventId: 'evt-offboard-inact-1',
                  providerId: 'mock',
                  eventType: 'user.updated',
                  eventTs: clock.nowMs + 1000,
                  isSynthetic: true,
                  user: {
                    userId,
                    externalSubjectId: userId,
                    displayName: userBody.user.displayName,
                    primaryDeptId: userBody.user.departmentId,
                    deptIds: [userBody.user.departmentId],
                    status: 'inactive',
                    roles: ['platform_user'],
                  },
                };

          const orgRes = await httpCall(srv1.baseUrl, '/api/org/sync/events', {
            method: 'POST',
            headers: {
              origin: ORIGIN,
              cookie: adminCookie,
              authorization: `Bearer ${adminBody.accessToken}`,
            },
            body: { events: [eventPayload] },
          });
          assert.equal(orgRes.status, 200);
          const orgBody = JSON.parse(orgRes.text) as OrgSyncEventsResponse;
          assert.equal(orgBody.ok, true);
          assert.equal(orgBody.receipts[0]?.applied, true);
          assert.equal(orgBody.receipts[0]?.revokedSessions, 1);
        } finally {
          await srv1.close();
        }

        const srv2 = await startTestServer(lakeRoot, clock);
        try {
          await assertPurgedAcrossEndpoints(`6b-${variant}`, srv2.baseUrl, userCookie, userJwt, 'SESSION_REVOKED');

          const reloginRes = await httpCall(srv2.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-analyst' },
          });
          assert.equal(reloginRes.status, 403);
          const reloginErr = JSON.parse(reloginRes.text) as ApiErrorEnvelope;
          assert.equal(reloginErr.code, 'SESSION_REVOKED');
          assert.equal(reloginErr.action, 'PURGE_LOCAL_CACHE');
        } finally {
          await srv2.close();
        }
      }

      {
        const lakeRoot = join(dir, 'epoch-bump');
        const clock = { nowMs: 1_770_000_000_000 };
        let userCookie = '';
        let userJwt = '';
        const srv1 = await startTestServer(lakeRoot, clock);
        try {
          const userLogin = await httpCall(srv1.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-analyst' },
          });
          const userBody = JSON.parse(userLogin.text) as AuthMockLoginResponse;
          userJwt = userBody.accessToken;
          userCookie = extractCookiePair(getSetCookies(userLogin.headers), 'bi_sid');

          const adminLogin = await httpCall(srv1.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-admin' },
          });
          const adminBody = JSON.parse(adminLogin.text) as AuthMockLoginResponse;
          const adminCookie = extractCookiePair(getSetCookies(adminLogin.headers), 'bi_sid');

          const bumpRes = await httpCall(srv1.baseUrl, '/api/admin/security-epoch/bump', {
            method: 'POST',
            headers: {
              origin: ORIGIN,
              cookie: adminCookie,
              authorization: `Bearer ${adminBody.accessToken}`,
            },
            body: { confirm: true, reason: 'incident-rotation-cbi22' },
          });
          assert.equal(bumpRes.status, 200);
          const bumpBody = JSON.parse(bumpRes.text) as SecurityEpochBumpResponse;
          assert.equal(bumpBody.globalEpoch, 2);
        } finally {
          await srv1.close();
        }

        const srv2 = await startTestServer(lakeRoot, clock);
        try {
          await assertPurgedAcrossEndpoints('6c-epoch', srv2.baseUrl, userCookie, userJwt, 'SESSION_REVOKED');

          const adminLogin2 = await httpCall(srv2.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-admin' },
          });
          assert.equal(adminLogin2.status, 200);
          const adminBody2 = JSON.parse(adminLogin2.text) as AuthMockLoginResponse;
          assert.equal(adminBody2.securityEpoch, 2);
        } finally {
          await srv2.close();
        }
      }

      {
        const lakeRoot = join(dir, 'kill-switch');
        const clock = { nowMs: 1_770_000_000_000 };
        let userCookie = '';
        let userJwt = '';
        const srv1 = await startTestServer(lakeRoot, clock);
        try {
          const userLogin = await httpCall(srv1.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-analyst' },
          });
          const userBody = JSON.parse(userLogin.text) as AuthMockLoginResponse;
          userJwt = userBody.accessToken;
          userCookie = extractCookiePair(getSetCookies(userLogin.headers), 'bi_sid');

          const adminLogin = await httpCall(srv1.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-admin' },
          });
          const adminBody = JSON.parse(adminLogin.text) as AuthMockLoginResponse;
          const adminCookie = extractCookiePair(getSetCookies(adminLogin.headers), 'bi_sid');

          const ksRes = await httpCall(srv1.baseUrl, '/api/admin/kill-switch', {
            method: 'POST',
            headers: {
              origin: ORIGIN,
              cookie: adminCookie,
              authorization: `Bearer ${adminBody.accessToken}`,
            },
            body: { action: 'trigger', confirm: true, reason: 'emergency-halt-cbi22' },
          });
          assert.equal(ksRes.status, 200);
          const ksBody = JSON.parse(ksRes.text) as KillSwitchResponse;
          assert.equal(ksBody.killSwitchActive, true);
        } finally {
          await srv1.close();
        }

        const srv2 = await startTestServer(lakeRoot, clock);
        try {
          await assertPurgedAcrossEndpoints('6d-killswitch', srv2.baseUrl, userCookie, userJwt, 'KILL_SWITCH_ACTIVE');

          const nonAdminRelogin = await httpCall(srv2.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-analyst' },
          });
          assert.equal(nonAdminRelogin.status, 403);
          const nonAdminErr = JSON.parse(nonAdminRelogin.text) as ApiErrorEnvelope;
          assert.equal(nonAdminErr.code, 'KILL_SWITCH_ACTIVE');
          assert.equal(nonAdminErr.action, 'PURGE_LOCAL_CACHE');

          const adminLogin2 = await httpCall(srv2.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-admin' },
          });
          assert.equal(adminLogin2.status, 200);
          const adminBody2 = JSON.parse(adminLogin2.text) as AuthMockLoginResponse;
          const adminCookie2 = extractCookiePair(getSetCookies(adminLogin2.headers), 'bi_sid');

          const clearRes = await httpCall(srv2.baseUrl, '/api/admin/kill-switch', {
            method: 'POST',
            headers: {
              origin: ORIGIN,
              cookie: adminCookie2,
              authorization: `Bearer ${adminBody2.accessToken}`,
            },
            body: { action: 'clear', confirm: true, reason: 'resolved-cbi22' },
          });
          assert.equal(clearRes.status, 200);
          const clearBody = JSON.parse(clearRes.text) as KillSwitchResponse;
          assert.equal(clearBody.killSwitchActive, false);

          const nonAdminAfterClear = await httpCall(srv2.baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'synth-analyst' },
          });
          assert.equal(nonAdminAfterClear.status, 200);
        } finally {
          await srv2.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('7. controlPlane.statePath: null and explicit InMemoryControlPlaneStore never create control-plane-state.json', async () => {
    const dir = makeTempDir('cbi22-isolation-');
    try {
      const clock = { nowMs: 1_770_000_000_000 };

      const lakeNull = join(dir, 'lake-null');
      const srvNull = await startTestServer(lakeNull, clock, { statePath: null });
      try {
        const login = await httpCall(srvNull.baseUrl, '/api/auth/mock/login', {
          method: 'POST',
          headers: { origin: ORIGIN },
          body: { personaId: 'synth-analyst' },
        });
        assert.equal(login.status, 200);
        const cookie = extractCookiePair(getSetCookies(login.headers), 'bi_sid');
        const refresh = await httpCall(srvNull.baseUrl, '/api/auth/refresh', {
          method: 'POST',
          headers: { origin: ORIGIN, cookie },
        });
        assert.equal(refresh.status, 200);
        assert.equal(existsSync(join(lakeNull, '_platform', 'control-plane-state.json')), false);
      } finally {
        await srvNull.close();
      }

      const lakeMem = join(dir, 'lake-mem');
      const srvMem = await startTestServer(lakeMem, clock, {
        useStore: new InMemoryControlPlaneStore({ nowMs: () => clock.nowMs }),
      });
      try {
        const login = await httpCall(srvMem.baseUrl, '/api/auth/mock/login', {
          method: 'POST',
          headers: { origin: ORIGIN },
          body: { personaId: 'synth-analyst' },
        });
        assert.equal(login.status, 200);
        assert.equal(existsSync(join(lakeMem, '_platform', 'control-plane-state.json')), false);
      } finally {
        await srvMem.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
