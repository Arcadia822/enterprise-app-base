import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { ApiDomainExtension, ColumnWhitelist } from '@local-bi/contracts';
import {
  createFeishuIdentityProvider,
  createPlatformServer,
  InMemoryOAuthTransactionStore,
  InMemorySessionStore,
  isLoopbackHostname,
  normalizeHttpOrigin,
  parseAuthorityHostToOrigin,
  resolveAllowedRequestOrigin,
  resolveAuthConfigFromEnv,
  resolveDeviceVerificationBaseUrl,
  resolveOAuthRedirectUri,
  sanitizeReturnTo,
  signAccessJwt,
  verifyAccessJwt,
  type PlatformServerOptions,
} from '../src/index.ts';

const TEST_SECRET = 'test-signing-secret-with-at-least-32-bytes-length-001';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept_id', duckdbType: 'VARCHAR' },
  },
};

const SAMPLE_EXTENSION: ApiDomainExtension = {
  domainId: 'sample-domain',
  slices: [
    {
      name: 'summary_cube',
      lakeArtifact: 'ads/summary_cube.json',
      wave: 1,
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_agg_cube',
      targetKind: 'ledger_row',
      orderBy: ['biz_month'],
    },
  ],
  columnWhitelists: SAMPLE_WHITELIST,
  drilldownConfig: {
    lakeGlob: 'dwd/biz_month=*/part-*.json',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'biz_date DESC',
  },
  mcpTools: [],
};

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function extractCookiePair(setCookieHeaders: readonly string[], name: string): string {
  for (const header of setCookieHeaders) {
    const firstPart = header.split(';')[0] ?? '';
    const eq = firstPart.indexOf('=');
    if (eq > 0 && firstPart.slice(0, eq) === name) {
      return firstPart;
    }
  }
  throw new Error(`Expected Set-Cookie for ${name}, got: ${JSON.stringify(setCookieHeaders)}`);
}

interface RawHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly setCookies: readonly string[];
  readonly body: string;
}

async function sendRawHttpRequest(
  baseUrl: string,
  path: string,
  options?: {
    readonly method?: 'GET' | 'POST';
    readonly headers?: Record<string, string | string[]>;
    readonly body?: string;
  },
): Promise<RawHttpResponse> {
  const target = new URL(path, baseUrl);
  return await new Promise<RawHttpResponse>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: `${target.pathname}${target.search}`,
        method: options?.method ?? 'GET',
        headers: options?.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
        res.on('end', () => {
          const rawSetCookie = res.headers['set-cookie'];
          const setCookies = Array.isArray(rawSetCookie)
            ? rawSetCookie
            : typeof rawSetCookie === 'string'
              ? [rawSetCookie]
              : [];
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            setCookies,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options?.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function makeFakeIncomingMessage(headers: Record<string, string | string[] | undefined>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

async function withServer(
  authOptions: PlatformServerOptions['auth'],
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'platform-sso-test-'));
  const server = createPlatformServer({
    domainExtension: SAMPLE_EXTENSION,
    lakeRoot,
    auth: authOptions,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
    throw new Error('Expected TCP port');
  }
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

describe('@local-bi/platform-core SSO & Session Security', () => {
  test('I-AUTH-1: protected routes reject unauthenticated requests while public routes succeed', async () => {
    await withServer({}, async (baseUrl) => {
      const publicChecks = [
        await fetch(`${baseUrl}/healthz`),
        await fetch(`${baseUrl}/readyz`),
        await fetch(`${baseUrl}/api/auth/providers`),
      ];
      for (const res of publicChecks) {
        assert.equal(res.status, 200);
      }

      const protectedRoutes: Array<{ method: 'GET' | 'POST'; path: string }> = [
        { method: 'GET', path: '/api/meta/domain' },
        { method: 'GET', path: '/api/datasets/manifest' },
        { method: 'POST', path: '/api/analytics/drilldown' },
        { method: 'GET', path: '/api/auth/heartbeat' },
        { method: 'GET', path: '/api/auth/session' },
        { method: 'POST', path: '/api/auth/refresh' },
      ];

      for (const route of protectedRoutes) {
        const res = await fetch(`${baseUrl}${route.path}`, {
          method: route.method,
          headers: route.method === 'POST' ? { 'content-type': 'application/json' } : undefined,
          body: route.method === 'POST' ? '{}' : undefined,
        });
        assert.equal(res.status, 401, `Expected 401 for ${route.method} ${route.path}`);
        const envelope = (await res.json()) as { ok: boolean; code: string };
        assert.equal(envelope.ok, false);
        assert.equal(envelope.code, 'AUTH_REQUIRED');
      }
    });
  });

  test('Mock OAuth PKCE loop, cookie/JWT auth, single-use state with idempotent replay, and post-logout rejection', async () => {
    const config = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
      ALLOW_SIMULATE_REVOKED: '1',
    });

    await withServer({ config }, async (baseUrl) => {
      const providersRes = await fetch(`${baseUrl}/api/auth/providers`);
      assert.equal(providersRes.status, 200);
      const providers = (await providersRes.json()) as {
        activeProvider: string;
        supportsMockLogin: boolean;
        mockPersonas: Array<{ personaId: string }>;
      };
      assert.equal(providers.activeProvider, 'mock');
      assert.equal(providers.supportsMockLogin, true);
      assert.deepEqual(
        providers.mockPersonas.map((p) => p.personaId),
        ['synth-analyst', 'synth-admin', 'synth-viewer'],
      );

      const loginRes = await fetch(
        `${baseUrl}/api/auth/mock/login?persona=synth-admin&returnTo=${encodeURIComponent('/analytics?tab=overview')}`,
        { redirect: 'manual' },
      );
      assert.equal(loginRes.status, 302);
      const authorizeLocation = loginRes.headers.get('location') ?? '';
      assert.ok(authorizeLocation.includes('/api/auth/mock/callback?'));
      const txCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_oauth_tx');

      const callbackRes = await fetch(authorizeLocation, {
        redirect: 'manual',
        headers: { cookie: txCookie },
      });
      assert.equal(callbackRes.status, 302);
      assert.equal(callbackRes.headers.get('location'), '/analytics?tab=overview');
      const callbackCookies = callbackRes.headers.getSetCookie();
      const sidCookie = extractCookiePair(callbackCookies, 'bi_sid');
      const clearedTxHeader = callbackCookies.find((c) => c.startsWith('bi_oauth_tx='));
      assert.ok(clearedTxHeader?.includes('Max-Age=0'));

      // Repeated click / duplicate callback for the exact same state + bind cookie replays the
      // completed response idempotently instead of surfacing a raw INVALID_OAUTH_STATE page.
      const replayRes = await fetch(authorizeLocation, {
        redirect: 'manual',
        headers: { cookie: txCookie },
      });
      assert.equal(replayRes.status, 302);
      assert.equal(replayRes.headers.get('location'), '/analytics?tab=overview');
      assert.equal(extractCookiePair(replayRes.headers.getSetCookie(), 'bi_sid'), sidCookie);

      // State remains single-use: a mismatched bind cookie can never consume or replay it.
      const wrongBindRes = await fetch(authorizeLocation, {
        redirect: 'manual',
        headers: { cookie: 'bi_oauth_tx=wrong_bind_token' },
      });
      assert.equal(wrongBindRes.status, 400);
      assert.equal(((await wrongBindRes.json()) as { code: string }).code, 'INVALID_OAUTH_STATE');

      const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: sidCookie },
      });
      assert.equal(sessionRes.status, 200);
      const sessionBody = (await sessionRes.json()) as {
        user: { userId: string; displayName: string; roles: string[]; isSynthetic: boolean };
        session: { providerId: string; isSynthetic: boolean };
      };
      assert.equal(sessionBody.user.userId, 'usr_synth_admin');
      assert.equal(sessionBody.user.displayName, 'Morgan Lee');
      assert.deepEqual(sessionBody.user.roles, ['platform_admin']);
      assert.equal(sessionBody.user.isSynthetic, true);
      assert.equal(sessionBody.session.providerId, 'mock');

      const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: { origin: baseUrl, cookie: sidCookie },
      });
      assert.equal(refreshRes.status, 200);
      const refreshBody = (await refreshRes.json()) as { accessToken: string; tokenType: string };
      assert.equal(refreshBody.tokenType, 'Bearer');

      const metaRes = await fetch(`${baseUrl}/api/meta/domain`, {
        headers: { authorization: `Bearer ${refreshBody.accessToken}` },
      });
      assert.equal(metaRes.status, 200);

      const hbRes = await fetch(`${baseUrl}/api/auth/heartbeat`, {
        headers: { cookie: sidCookie, authorization: `Bearer ${refreshBody.accessToken}` },
      });
      assert.equal(hbRes.status, 200);
      const hbBody = (await hbRes.json()) as { ok: boolean; status: string };
      assert.equal(hbBody.ok, true);
      assert.equal(hbBody.status, 'active');

      const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { origin: baseUrl, cookie: sidCookie },
      });
      assert.equal(logoutRes.status, 200);
      const logoutBody = (await logoutRes.json()) as { ok: boolean; action: string };
      assert.deepEqual(logoutBody, { ok: true, action: 'PURGE_LOCAL_CACHE' });
      const clearedSid = logoutRes.headers.getSetCookie().find((c) => c.startsWith('bi_sid='));
      assert.ok(clearedSid?.includes('Max-Age=0'));

      const afterLogoutCookie = await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { cookie: sidCookie },
      });
      assert.equal(afterLogoutCookie.status, 403);
      assert.equal(((await afterLogoutCookie.json()) as { code: string }).code, 'SESSION_REVOKED');

      const afterLogoutJwt = await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${refreshBody.accessToken}` },
      });
      assert.equal(afterLogoutJwt.status, 403);
      const jwtRevokedBody = (await afterLogoutJwt.json()) as { code: string; action: string };
      assert.equal(jwtRevokedBody.code, 'SESSION_REVOKED');
      assert.equal(jwtRevokedBody.action, 'PURGE_LOCAL_CACHE');

      const afterLogoutHb = await fetch(`${baseUrl}/api/auth/heartbeat`, {
        headers: { authorization: `Bearer ${refreshBody.accessToken}` },
      });
      assert.equal(afterLogoutHb.status, 403);
      assert.equal(((await afterLogoutHb.json()) as { status: string }).status, 'revoked');
    });
  });

  test('Security epoch drift rejects heartbeat with epoch_mismatch and blocks protected routes', async () => {
    const sessionStore = new InMemorySessionStore();
    const config = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      ALLOW_SIMULATE_REVOKED: '0',
    });

    await withServer({ config, sessionStore }, async (baseUrl) => {
      const loginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ personaId: 'synth-viewer' }),
      });
      assert.equal(loginRes.status, 200);
      const sidCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_sid');
      const { accessToken } = (await loginRes.json()) as { accessToken: string };

      const hbActive = await fetch(`${baseUrl}/api/auth/heartbeat?simulateRevoked=1`, {
        headers: { cookie: sidCookie },
      });
      assert.equal(hbActive.status, 200);

      const nextEpoch = sessionStore.bumpSecurityEpoch();
      assert.equal(nextEpoch, 2);

      const hbDrift = await fetch(`${baseUrl}/api/auth/heartbeat`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      assert.equal(hbDrift.status, 403);
      const driftBody = (await hbDrift.json()) as {
        ok: boolean;
        status: string;
        securityEpoch: number;
        action: string;
      };
      assert.equal(driftBody.ok, false);
      assert.equal(driftBody.status, 'epoch_mismatch');
      assert.equal(driftBody.securityEpoch, 2);
      assert.equal(driftBody.action, 'PURGE_LOCAL_CACHE');

      const metaDrift = await fetch(`${baseUrl}/api/meta/domain`, {
        headers: { cookie: sidCookie },
      });
      assert.equal(metaDrift.status, 403);
    });
  });

  test('I-AUTH-3 & I-AUTH-4: Feishu adapter PKCE S256 flow, zero token leakage, and fail-closed config', async () => {
    assert.throws(
      () => resolveAuthConfigFromEnv({ AUTH_PROVIDER: 'feishu', AUTH_SESSION_SECRET: TEST_SECRET }),
      /FEISHU_APP_ID/,
    );
    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'feishu',
          FEISHU_APP_ID: 'app_1',
          AUTH_SESSION_SECRET: TEST_SECRET,
        }),
      /FEISHU_APP_SECRET/,
    );
    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'feishu',
          FEISHU_APP_ID: 'app_1',
          FEISHU_APP_SECRET: 'sec_1',
          AUTH_SESSION_SECRET: 'too-short',
        }),
      /32 bytes/,
    );
    assert.throws(
      () => resolveAuthConfigFromEnv({ AUTH_PROVIDER: 'unknown-idp' }),
      /Unsupported AUTH_PROVIDER/,
    );
    assert.throws(
      () => resolveAuthConfigFromEnv({ AUTH_PROVIDER: 'mock', NODE_ENV: 'production' }),
      /AUTH_SESSION_SECRET/,
    );

    const upstreamSecret = 'feishu-super-secret-value-xyz';
    const upstreamAccessToken = 'u_at_secret_987654321';
    const upstreamRefreshToken = 'u_rt_secret_123456789';
    let capturedTokenBody: Record<string, unknown> | null = null;
    let capturedUserInfoAuth: string | null = null;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
        capturedTokenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            code: 0,
            access_token: upstreamAccessToken,
            refresh_token: upstreamRefreshToken,
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        const headers = new Headers(init?.headers);
        capturedUserInfoAuth = headers.get('authorization');
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              union_id: 'on_union_42',
              open_id: 'ou_open_42',
              name: 'Jordan Lin',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected upstream fetch URL: ${url}`);
    };

    const config = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      FEISHU_APP_ID: 'cli_test_app',
      FEISHU_APP_SECRET: upstreamSecret,
      FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
      AUTH_SESSION_SECRET: TEST_SECRET,
      FEISHU_ADMIN_SUBJECT_IDS: 'on_union_42',
    });

    const sessionStore = new InMemorySessionStore();
    const feishuProvider = createFeishuIdentityProvider({
      appId: config.feishu!.appId,
      appSecret: config.feishu!.appSecret,
      redirectUri: config.feishu!.redirectUri,
      adminSubjectIds: config.feishu!.adminSubjectIds,
      fetchImpl: fakeFetch,
    });

    await withServer({ config, provider: feishuProvider, sessionStore }, async (baseUrl) => {
      const mockLoginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ personaId: 'synth-analyst' }),
      });
      assert.equal(mockLoginRes.status, 403);
      assert.equal(((await mockLoginRes.json()) as { code: string }).code, 'MOCK_LOGIN_DISABLED');

      const loginRes = await fetch(`${baseUrl}/api/auth/feishu/login?returnTo=/views/summary`, {
        redirect: 'manual',
      });
      assert.equal(loginRes.status, 302);
      const authUrl = new URL(loginRes.headers.get('location') ?? '');
      assert.equal(authUrl.origin, 'https://accounts.feishu.cn');
      assert.equal(authUrl.pathname, '/open-apis/authen/v1/authorize');
      assert.equal(authUrl.searchParams.get('client_id'), 'cli_test_app');
      assert.equal(authUrl.searchParams.get('redirect_uri'), 'http://localhost:3000/api/auth/feishu/callback');
      assert.equal(authUrl.searchParams.get('response_type'), 'code');
      assert.equal(authUrl.searchParams.has('scope'), false);
      assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
      const state = authUrl.searchParams.get('state') ?? '';
      const challenge = authUrl.searchParams.get('code_challenge') ?? '';
      assert.ok(state.length > 10);
      assert.ok(challenge.length > 20);

      const txCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_oauth_tx');

      const cbRes = await fetch(
        `${baseUrl}/api/auth/feishu/callback?code=feishu_auth_code_1&state=${encodeURIComponent(state)}`,
        { redirect: 'manual', headers: { cookie: txCookie } },
      );
      assert.equal(cbRes.status, 302);
      assert.equal(cbRes.headers.get('location'), '/views/summary');
      const sidCookie = extractCookiePair(cbRes.headers.getSetCookie(), 'bi_sid');

      assert.ok(capturedTokenBody !== null);
      assert.equal(capturedTokenBody.grant_type, 'authorization_code');
      assert.equal(capturedTokenBody.client_secret, upstreamSecret);
      assert.equal(capturedTokenBody.code, 'feishu_auth_code_1');
      const sentVerifier = String(capturedTokenBody.code_verifier ?? '');
      const expectedChallenge = createHash('sha256').update(sentVerifier, 'utf8').digest('base64url');
      assert.equal(expectedChallenge, challenge);
      assert.equal(capturedUserInfoAuth, `Bearer ${upstreamAccessToken}`);

      const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: sidCookie },
      });
      const sessionText = await sessionRes.text();
      assert.equal(sessionRes.status, 200);
      assert.ok(!sessionText.includes(upstreamSecret));
      assert.ok(!sessionText.includes(upstreamAccessToken));
      assert.ok(!sessionText.includes(upstreamRefreshToken));
      assert.ok(!sessionText.includes(sentVerifier));

      const sessionJson = JSON.parse(sessionText) as {
        user: { userId: string; isSynthetic: boolean; roles: string[] };
        session: { sessionId: string };
      };
      assert.equal(sessionJson.user.userId, 'feishu:on_union_42');
      assert.equal(sessionJson.user.isSynthetic, false);
      assert.deepEqual(sessionJson.user.roles, ['platform_admin']);

      const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: { origin: baseUrl, cookie: sidCookie },
      });
      const refreshText = await refreshRes.text();
      assert.equal(refreshRes.status, 200);
      assert.ok(!refreshText.includes(upstreamSecret));
      assert.ok(!refreshText.includes(upstreamAccessToken));
      assert.ok(!refreshText.includes(upstreamRefreshToken));

      const { accessToken } = JSON.parse(refreshText) as { accessToken: string };
      const payloadSegment = accessToken.split('.')[1] ?? '';
      const decodedJwtPayload = Buffer.from(payloadSegment, 'base64url').toString('utf8');
      assert.ok(!decodedJwtPayload.includes(upstreamSecret));
      assert.ok(!decodedJwtPayload.includes(upstreamAccessToken));
      assert.ok(!decodedJwtPayload.includes(upstreamRefreshToken));

      const vaultTokens = sessionStore.getUpstreamTokens(sessionJson.session.sessionId);
      assert.equal(vaultTokens?.accessToken, upstreamAccessToken);
      assert.equal(vaultTokens?.refreshToken, upstreamRefreshToken);
    });
  });

  test('I-SM-2: Singleflight refresh serializes concurrent refreshes and revokes on CAS/reuse error', async () => {
    const sessionStore = new InMemorySessionStore();
    const session = sessionStore.createSession({
      providerId: 'feishu',
      user: {
        userId: 'feishu:u1',
        displayName: 'User One',
        departmentId: 'dept_external',
        ancestorDeptIds: ['dept_root', 'dept_external'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        isSynthetic: false,
      },
      ttlMs: 60_000,
    });
    sessionStore.setUpstreamTokens(session.sessionId, {
      accessToken: 'at_v1',
      refreshToken: 'rt_v1',
      expiresAtMs: Date.now() + 60_000,
      tokenVersion: 1,
    });

    let refreshCallCount = 0;
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });

    const provider = createFeishuIdentityProvider({
      appId: 'cli_1',
      appSecret: 'sec_1',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: async () => {
        refreshCallCount += 1;
        await upstreamGate;
        return new Response(
          JSON.stringify({
            code: 0,
            access_token: 'at_v2',
            refresh_token: 'rt_v2',
            expires_in: 7200,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const pending = Array.from({ length: 10 }, () =>
      provider.refreshUpstreamToken(session.sessionId, sessionStore, 1_000_000),
    );
    releaseUpstream();
    const results = await Promise.all(pending);

    assert.equal(refreshCallCount, 1);
    for (const record of results) {
      assert.equal(record.accessToken, 'at_v2');
      assert.equal(record.refreshToken, 'rt_v2');
      assert.equal(record.tokenVersion, 2);
    }

    const casConflictProvider = createFeishuIdentityProvider({
      appId: 'cli_1',
      appSecret: 'sec_1',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: async () => {
        sessionStore.compareAndSwapUpstreamTokens(session.sessionId, 2, {
          accessToken: 'at_concurrent',
          refreshToken: 'rt_concurrent',
          expiresAtMs: 2_000_000,
          tokenVersion: 3,
        });
        return new Response(
          JSON.stringify({
            code: 0,
            access_token: 'at_stale',
            refresh_token: 'rt_stale',
            expires_in: 7200,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    await assert.rejects(
      () => casConflictProvider.refreshUpstreamToken(session.sessionId, sessionStore),
      /conflict/i,
    );
    assert.equal(sessionStore.getSession(session.sessionId)?.status, 'revoked');
    assert.equal(sessionStore.getUpstreamTokens(session.sessionId), null);

    const session2 = sessionStore.createSession({
      providerId: 'feishu',
      user: session.user,
      ttlMs: 60_000,
    });
    sessionStore.setUpstreamTokens(session2.sessionId, {
      accessToken: 'at_s2',
      refreshToken: 'rt_s2',
      expiresAtMs: Date.now() + 60_000,
      tokenVersion: 1,
    });
    const reuseProvider = createFeishuIdentityProvider({
      appId: 'cli_1',
      appSecret: 'sec_1',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ code: 20003, error: 'invalid_grant' }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
    });

    await assert.rejects(
      () => reuseProvider.refreshUpstreamToken(session2.sessionId, sessionStore),
      /rejected/i,
    );
    assert.equal(sessionStore.getSession(session2.sessionId)?.status, 'revoked');

    const session3 = sessionStore.createSession({
      providerId: 'feishu',
      user: {
        userId: 'usr_feishu_malformed',
        displayName: 'Malformed User',
        departmentId: 'dept_ext',
        ancestorDeptIds: ['dept_ext'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        isSynthetic: false,
      },
      ttlMs: 60_000,
    });
    sessionStore.setUpstreamTokens(session3.sessionId, {
      accessToken: 'old_at_3',
      refreshToken: 'old_rt_3',
      expiresAtMs: Date.now() + 60_000,
      tokenVersion: 1,
    });
    const malformedProvider = createFeishuIdentityProvider({
      appId: 'cli_sf_app',
      appSecret: 'sec_sf_secret',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: async () => new Response('not-json', { status: 200 }),
    });
    await assert.rejects(
      () => malformedProvider.refreshUpstreamToken(session3.sessionId, sessionStore),
      /malformed JSON/i,
    );
    assert.equal(sessionStore.getSession(session3.sessionId)?.status, 'revoked');
  });

  test('CSRF same-origin enforcement rejects cross-site Origin/Referer/Sec-Fetch-Site on auth POST routes', async () => {
    const config = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: 'http://127.0.0.1:5173',
    });

    await withServer({ config }, async (baseUrl) => {
      const postPaths = ['/api/auth/mock/login', '/api/auth/refresh', '/api/auth/logout'];
      for (const path of postPaths) {
        const evilOrigin = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
          body: '{}',
        });
        assert.equal(evilOrigin.status, 403);
        assert.equal(((await evilOrigin.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

        const crossSite = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
          body: '{}',
        });
        assert.equal(crossSite.status, 403);
        assert.equal(((await crossSite.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

        const opaqueOrigin = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'null' },
          body: '{}',
        });
        assert.equal(opaqueOrigin.status, 403);

        const evilReferer = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', referer: 'https://evil.example/phish' },
          body: '{}',
        });
        assert.equal(evilReferer.status, 403);
        assert.equal(((await evilReferer.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

        const emptyOrigin = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: '' },
          body: '{}',
        });
        assert.equal(emptyOrigin.status, 403);
        assert.equal(((await emptyOrigin.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');
      }

      const allowedOriginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1:5173',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ personaId: 'synth-analyst' }),
      });
      assert.equal(allowedOriginRes.status, 200);
    });
  });

  test('I-AUTH-5 property test: sanitizeReturnTo blocks open redirects across 250 fixed-seed inputs', () => {
    const rand = createPrng(0x5eed1234);
    const hostileTemplates = [
      '//evil.example/steal',
      '///evil.example/steal',
      '/\\evil.example',
      '\\/evil.example',
      'https://evil.example/login',
      'http://127.0.0.1:9999/phish',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      '/%2f%2fevil.example',
      '%2f%2fevil.example',
      '/%5cevil.example',
      '/\r\nSet-Cookie: a=1',
      '/%0d%0aLocation:%20https://evil.example',
      '/\0evil',
      '/%ZZmalformed',
      '\\\\unc-server\\share',
      '   //evil.example',
    ];
    const safePaths = [
      '/',
      '/dashboard',
      '/views/overview?tab=revenue&sort=desc#panel-2',
      '/analytics/detail?q=hello%20world',
      '/settings/profile',
    ];

    for (let i = 0; i < 250; i++) {
      let candidate: string;
      if (i < hostileTemplates.length) {
        candidate = hostileTemplates[i]!;
      } else if (i % 3 === 0) {
        candidate = safePaths[Math.floor(rand() * safePaths.length)]!;
      } else if (i % 3 === 1) {
        const prefix = ['//', '/\\', 'https://', 'http://', 'javascript:', '%2f%2f', '/%0a'][
          Math.floor(rand() * 7)
        ]!;
        candidate = `${prefix}host-${Math.floor(rand() * 1000)}.example/path?x=${i}`;
      } else {
        candidate = `/segment-${Math.floor(rand() * 500)}?k=${Math.floor(rand() * 99)}#sec-${i}`;
      }

      const result = sanitizeReturnTo(candidate);
      assert.ok(result.startsWith('/'), `Must start with '/': ${result}`);
      assert.ok(!result.startsWith('//'), `Must never start with '//': ${result}`);
      assert.ok(!result.startsWith('/\\'), `Must never start with '/\\': ${result}`);
      assert.ok(!/[\u0000-\u001f\u007f\\]/.test(result), `Must have no control/backslash: ${result}`);
      const resolved = new URL(result, 'http://localhost.invalid');
      assert.equal(resolved.origin, 'http://localhost.invalid');
    }

    assert.equal(sanitizeReturnTo('/views/a?x=1#h'), '/views/a?x=1#h');
    assert.equal(sanitizeReturnTo('https://evil.example/x'), '/');
    assert.equal(sanitizeReturnTo('/%2f%2fevil.example'), '/');
  });

  test('I-CS-1 property test: HS256 JWT accepts valid tokens and rejects 220 tampered/alg-none/expired mutations', () => {
    const rand = createPrng(0x9e3779b9);
    const fixedNow = 1_765_000_000;

    for (let i = 0; i < 220; i++) {
      const sub = `usr_${i}`;
      const sid = `sid_${Math.floor(rand() * 100_000)}`;
      const pv = 1 + (i % 5);
      const ep = 1 + (i % 3);
      const roles = i % 2 === 0 ? (['platform_admin'] as const) : (['platform_user'] as const);
      const synth = i % 3 === 0;

      const token = signAccessJwt({ sub, sid, pv, ep, roles, synth }, TEST_SECRET, 300, fixedNow);
      const okResult = verifyAccessJwt(token, TEST_SECRET, fixedNow + 10);
      assert.equal(okResult.ok, true);
      if (okResult.ok) {
        assert.equal(okResult.claims.sub, sub);
        assert.equal(okResult.claims.sid, sid);
        assert.equal(okResult.claims.pv, pv);
        assert.equal(okResult.claims.ep, ep);
        assert.deepEqual(okResult.claims.roles, [...roles]);
        assert.equal(okResult.claims.synth, synth);
        assert.equal(okResult.claims.iss, 'local-bi-auth');
        assert.equal(okResult.claims.aud, 'bi-web');
      }

      assert.equal(verifyAccessJwt(token, TEST_SECRET, fixedNow + 300).ok, false);

      const [h, p, s] = token.split('.');
      let mutated: string;
      const mode = i % 5;
      if (mode === 0) {
        const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
        mutated = `${noneHeader}.${p}.`;
      } else if (mode === 1) {
        const badSig = createHmac('sha256', 'wrong-secret-000000000000000000000000')
          .update(`${h}.${p}`)
          .digest('base64url');
        mutated = `${h}.${p}.${badSig}`;
      } else if (mode === 2) {
        const decoded = JSON.parse(Buffer.from(p!, 'base64url').toString('utf8')) as Record<string, unknown>;
        decoded.roles = ['platform_admin'];
        decoded.sub = 'usr_escalated';
        const tamperedPayload = Buffer.from(JSON.stringify(decoded)).toString('base64url');
        mutated = `${h}.${tamperedPayload}.${s}`;
      } else if (mode === 3) {
        const chars = s!.split('');
        const idx = Math.floor(rand() * chars.length);
        chars[idx] = chars[idx] === 'A' ? 'B' : 'A';
        mutated = `${h}.${p}.${chars.join('')}`;
      } else {
        mutated = `${h}.${p}`;
      }

      assert.equal(verifyAccessJwt(mutated, TEST_SECRET, fixedNow + 10).ok, false);
    }
  });

  test('I-SM-1 property test: OAuthTransactionStore enforces single-use, CSRF hash binding, and 5-min TTL', () => {
    const rand = createPrng(0x243f6a88);
    const store = new InMemoryOAuthTransactionStore();

    for (let i = 0; i < 200; i++) {
      const baseMs = 1_765_000_000_000 + i * 1000;
      const tx = store.create({
        providerId: i % 2 === 0 ? 'mock' : 'feishu',
        returnTo: `/view/${i}`,
        codeVerifier: `verifier_${i}`,
        codeChallenge: `challenge_${i}`,
        redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
        nowMs: baseMs,
      });

      const mode = i % 4;
      if (mode === 0) {
        assert.equal(store.consume(tx.state, `wrong_bind_${Math.floor(rand() * 1000)}`, baseMs + 100), null);
        const consumed = store.consume(tx.state, tx.bindToken, baseMs + 200);
        assert.ok(consumed !== null);
        assert.equal(consumed.codeVerifier, `verifier_${i}`);
        assert.equal(store.consume(tx.state, tx.bindToken, baseMs + 300), null);
      } else if (mode === 1) {
        assert.equal(store.consume(tx.state, tx.bindToken, baseMs + 300_000), null);
      } else if (mode === 2) {
        assert.equal(store.consume(`bad_state_${i}`, tx.bindToken, baseMs + 50), null);
      } else {
        const first = store.consume(tx.state, tx.bindToken, baseMs + 299_999);
        assert.ok(first !== null);
        assert.equal(store.consume(tx.state, tx.bindToken, baseMs + 299_999), null);
      }
    }
  });

  test('Provider-scoped auth routes: legacy 404, mismatched provider fail-closed, tx.providerId guard, and default Feishu redirectUri', async () => {
    const defaultFeishuConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      FEISHU_APP_ID: 'cli_default_redirect',
      FEISHU_APP_SECRET: 'sec_default_redirect',
      AUTH_SESSION_SECRET: TEST_SECRET,
    });
    assert.equal(
      defaultFeishuConfig.feishu?.redirectUri,
      'http://localhost:3000/api/auth/feishu/callback',
    );

    const mockOauthStore = new InMemoryOAuthTransactionStore();
    const mockConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    });

    await withServer({ config: mockConfig, oauthTransactionStore: mockOauthStore }, async (baseUrl) => {
      for (const legacyPath of ['/api/auth/login', '/api/auth/login?persona=synth-analyst', '/api/auth/callback', '/api/auth/callback?code=x&state=y']) {
        const res = await fetch(`${baseUrl}${legacyPath}`, { redirect: 'manual' });
        assert.equal(res.status, 404, `Expected 404 for legacy route ${legacyPath}`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'SLICE_NOT_FOUND');
      }

      for (const unknownPath of ['/api/auth/unknown/login', '/api/auth/unknown/callback']) {
        const res = await fetch(`${baseUrl}${unknownPath}`, { redirect: 'manual' });
        assert.equal(res.status, 404, `Expected 404 for ${unknownPath}`);
        assert.equal(((await res.json()) as { code: string }).code, 'SLICE_NOT_FOUND');
      }

      const feishuLoginWhenMock = await fetch(`${baseUrl}/api/auth/feishu/login`, { redirect: 'manual' });
      assert.equal(feishuLoginWhenMock.status, 503);
      assert.equal(
        ((await feishuLoginWhenMock.json()) as { code: string }).code,
        'AUTH_PROVIDER_UNAVAILABLE',
      );

      const feishuCbWhenMock = await fetch(`${baseUrl}/api/auth/feishu/callback?code=c&state=s`, {
        redirect: 'manual',
        headers: { cookie: 'bi_oauth_tx=stale' },
      });
      assert.equal(feishuCbWhenMock.status, 503);
      assert.equal(
        ((await feishuCbWhenMock.json()) as { code: string }).code,
        'AUTH_PROVIDER_UNAVAILABLE',
      );
      assert.ok(
        feishuCbWhenMock.headers.getSetCookie().some((c) => c.startsWith('bi_oauth_tx=') && c.includes('Max-Age=0')),
      );

      const mismatchedTx = mockOauthStore.create({
        providerId: 'feishu',
        returnTo: '/overview',
        codeVerifier: 'verifier_mismatch_1',
        codeChallenge: 'challenge_mismatch_1',
        redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      });
      const mismatchCb = await fetch(
        `${baseUrl}/api/auth/mock/callback?code=mock_code&state=${encodeURIComponent(mismatchedTx.state)}`,
        {
          redirect: 'manual',
          headers: { cookie: `bi_oauth_tx=${mismatchedTx.bindToken}` },
        },
      );
      assert.equal(mismatchCb.status, 400);
      assert.equal(((await mismatchCb.json()) as { code: string }).code, 'INVALID_OAUTH_STATE');
      assert.ok(
        mismatchCb.headers.getSetCookie().some((c) => c.startsWith('bi_oauth_tx=') && c.includes('Max-Age=0')),
      );
      assert.equal(mockOauthStore.consume(mismatchedTx.state, mismatchedTx.bindToken), null);

      const mismatchedErrTx = mockOauthStore.create({
        providerId: 'feishu',
        returnTo: '/overview',
        codeVerifier: 'verifier_mismatch_err',
        codeChallenge: 'challenge_mismatch_err',
        redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      });
      const mismatchErrCb = await fetch(
        `${baseUrl}/api/auth/mock/callback?error=access_denied&state=${encodeURIComponent(mismatchedErrTx.state)}`,
        {
          redirect: 'manual',
          headers: { cookie: `bi_oauth_tx=${mismatchedErrTx.bindToken}` },
        },
      );
      assert.equal(mismatchErrCb.status, 400);
      assert.equal(((await mismatchErrCb.json()) as { code: string }).code, 'INVALID_OAUTH_STATE');
      assert.equal(mockOauthStore.consume(mismatchedErrTx.state, mismatchedErrTx.bindToken), null);
    });

    const feishuOauthStore = new InMemoryOAuthTransactionStore();
    await withServer(
      { config: defaultFeishuConfig, oauthTransactionStore: feishuOauthStore },
      async (baseUrl) => {
        for (const legacyPath of ['/api/auth/login', '/api/auth/callback']) {
          const res = await fetch(`${baseUrl}${legacyPath}`, { redirect: 'manual' });
          assert.equal(res.status, 404);
          assert.equal(((await res.json()) as { code: string }).code, 'SLICE_NOT_FOUND');
        }

        const mockGetLogin = await fetch(`${baseUrl}/api/auth/mock/login?persona=synth-analyst`, {
          redirect: 'manual',
        });
        assert.equal(mockGetLogin.status, 403);
        assert.equal(((await mockGetLogin.json()) as { code: string }).code, 'MOCK_LOGIN_DISABLED');

        const mockGetCb = await fetch(`${baseUrl}/api/auth/mock/callback?code=c&state=s`, {
          redirect: 'manual',
          headers: { cookie: 'bi_oauth_tx=stale' },
        });
        assert.equal(mockGetCb.status, 403);
        assert.equal(((await mockGetCb.json()) as { code: string }).code, 'MOCK_LOGIN_DISABLED');
        assert.ok(
          mockGetCb.headers.getSetCookie().some((c) => c.startsWith('bi_oauth_tx=') && c.includes('Max-Age=0')),
        );

        const feishuLogin = await fetch(
          `${baseUrl}/api/auth/feishu/login?persona=unknown-ignored&returnTo=/views/home`,
          { redirect: 'manual' },
        );
        assert.equal(feishuLogin.status, 302);
        const authUrl = new URL(feishuLogin.headers.get('location') ?? '');
        assert.equal(
          authUrl.searchParams.get('redirect_uri'),
          'http://localhost:3000/api/auth/feishu/callback',
        );

        const mockTx = feishuOauthStore.create({
          providerId: 'mock',
          returnTo: '/overview',
          codeVerifier: 'verifier_mock_1',
          codeChallenge: 'challenge_mock_1',
          redirectUri: 'http://localhost:3000/api/auth/mock/callback',
        });
        const mismatchFeishuCb = await fetch(
          `${baseUrl}/api/auth/feishu/callback?code=fc&state=${encodeURIComponent(mockTx.state)}`,
          {
            redirect: 'manual',
            headers: { cookie: `bi_oauth_tx=${mockTx.bindToken}` },
          },
        );
        assert.equal(mismatchFeishuCb.status, 400);
        assert.equal(
          ((await mismatchFeishuCb.json()) as { code: string }).code,
          'INVALID_OAUTH_STATE',
        );
        assert.equal(feishuOauthStore.consume(mockTx.state, mockTx.bindToken), null);
      },
    );
  });

  test('AUTH_ALLOWED_ORIGINS strict normalization, deduplication, and credential/path rejection', () => {
    const validConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS:
        ' http://10.1.23.78:3000/ , HTTP://10.1.23.78:3000 , https://100.68.219.107:3000/ , http://localhost:3000 , http://100.68.219.107:3000 ',
    });
    assert.deepEqual(validConfig.allowedOrigins, [
      'http://10.1.23.78:3000',
      'https://100.68.219.107:3000',
      'http://localhost:3000',
      'http://100.68.219.107:3000',
    ]);

    const invalidAllowlistEntries = [
      'http://user:pass@10.1.23.78:3000',
      'http://user@10.1.23.78:3000',
      'http://10.1.23.78:3000/callback',
      'http://10.1.23.78:3000//',
      'http://10.1.23.78:3000?x=1',
      'http://10.1.23.78:3000#frag',
      'ftp://10.1.23.78:3000',
      'javascript:alert(1)',
      'http://10.1.23.78:3000\\evil',
      'http://10.1.23.78:3000 extra',
      'http://10.1.23.78:3000\tevil',
      '10.1.23.78:3000',
      'http://',
    ];
    assert.equal(normalizeHttpOrigin('http://10.1.23.78:3000\t'), null);
    for (const badEntry of invalidAllowlistEntries) {
      assert.equal(normalizeHttpOrigin(badEntry), null, `Expected null for ${JSON.stringify(badEntry)}`);
      assert.throws(
        () =>
          resolveAuthConfigFromEnv({
            AUTH_PROVIDER: 'mock',
            AUTH_SESSION_SECRET: TEST_SECRET,
            AUTH_ALLOWED_ORIGINS: badEntry,
          }),
        /Invalid entry in AUTH_ALLOWED_ORIGINS/,
        `Expected AUTH_ALLOWED_ORIGINS rejection for ${badEntry}`,
      );
    }

    assert.equal(normalizeHttpOrigin('https://100.68.219.107:3000/'), 'https://100.68.219.107:3000');
    assert.equal(normalizeHttpOrigin('http://[::1]:3000/'), 'http://[::1]:3000');
    assert.equal(normalizeHttpOrigin('http://10.1.23.78:3000\r\n'), null);

    for (const badRedirectUri of [
      'http://user:pass@10.1.23.78:3000/api/auth/feishu/callback',
      'http://10.1.23.78:3000/api/auth/feishu/callback?extra=1',
      'http://10.1.23.78:3000/api/auth/feishu/callback#frag',
    ]) {
      assert.throws(
        () =>
          resolveAuthConfigFromEnv({
            AUTH_PROVIDER: 'feishu',
            FEISHU_APP_ID: 'cli_1',
            FEISHU_APP_SECRET: 'sec_1',
            AUTH_SESSION_SECRET: TEST_SECRET,
            FEISHU_REDIRECT_URI: badRedirectUri,
          }),
        /Invalid FEISHU_REDIRECT_URI/,
        `Expected FEISHU_REDIRECT_URI rejection for ${badRedirectUri}`,
      );

      const directResult = resolveOAuthRedirectUri({
        req: makeFakeIncomingMessage({ host: 'evil.example' }),
        providerId: 'feishu',
        allowedOrigins: ['http://10.1.23.78:3000'],
        cookieSecure: false,
        configuredFeishuRedirectUri: badRedirectUri,
      });
      assert.equal(directResult.ok, true);
      if (directResult.ok) {
        assert.equal(directResult.redirectUri, 'http://localhost:3000/api/auth/feishu/callback');
        assert.equal(directResult.source, 'fallback');
      }
    }

    assert.equal(isLoopbackHostname('localhost'), true);
    assert.equal(isLoopbackHostname('LOCALHOST'), true);
    assert.equal(isLoopbackHostname('127.0.0.1'), true);
    assert.equal(isLoopbackHostname('::1'), true);
    assert.equal(isLoopbackHostname('[::1]'), true);
    assert.equal(isLoopbackHostname('10.1.23.78'), false);
    assert.equal(isLoopbackHostname('127.0.0.2'), false);
    assert.equal(isLoopbackHostname('localhost.evil.com'), false);

    assert.deepEqual(parseAuthorityHostToOrigin('10.1.23.78:3000', 'http'), {
      origin: 'http://10.1.23.78:3000',
      hostname: '10.1.23.78',
    });
    assert.deepEqual(parseAuthorityHostToOrigin('100.68.219.107:443', 'https'), {
      origin: 'https://100.68.219.107',
      hostname: '100.68.219.107',
    });
    assert.equal(parseAuthorityHostToOrigin('evil@10.1.23.78:3000', 'http'), null);
    assert.equal(parseAuthorityHostToOrigin('10.1.23.78:3000/evil', 'http'), null);
    assert.equal(parseAuthorityHostToOrigin('10.1.23.78:03000', 'http'), null);

    const crlfReq = makeFakeIncomingMessage({ host: '10.1.23.78:3000\r\n' });
    assert.deepEqual(
      resolveAllowedRequestOrigin({
        req: crlfReq,
        allowedOrigins: ['http://10.1.23.78:3000'],
        cookieSecure: false,
      }),
      { ok: false, reason: 'invalid_host_header' },
    );
    const dupProtoReq = makeFakeIncomingMessage({
      host: '10.1.23.78:3000',
      'x-forwarded-proto': ['https', 'http'],
    });
    assert.deepEqual(
      resolveAllowedRequestOrigin({
        req: dupProtoReq,
        allowedOrigins: ['https://10.1.23.78:3000'],
        cookieSecure: false,
      }),
      { ok: false, reason: 'invalid_forwarded_proto' },
    );
  });

  test('LAN and Tailscale OAuth redirect_uri resolution across Host, X-Forwarded-Host, Origin, Referer, and Feishu chat click-in', async () => {
    const allowedOrigins = [
      'http://localhost:3000',
      'http://10.1.23.78:3000',
      'http://100.68.219.107:3000',
      'https://100.68.219.107:3000',
    ];
    const feishuConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      FEISHU_APP_ID: 'cli_lan_test',
      FEISHU_APP_SECRET: 'sec_lan_test',
      FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
      AUTH_ALLOWED_ORIGINS: allowedOrigins.join(','),
    });

    const feishuProvider = createFeishuIdentityProvider({
      appId: feishuConfig.feishu!.appId,
      appSecret: feishuConfig.feishu!.appSecret,
      redirectUri: feishuConfig.feishu!.redirectUri,
      fetchImpl: async () => {
        throw new Error('Not called in login redirect test');
      },
    });

    await withServer({ config: feishuConfig, provider: feishuProvider }, async (baseUrl) => {
      const lanHostRes = await sendRawHttpRequest(baseUrl, '/api/auth/feishu/login?returnTo=/views/a', {
        headers: { host: '10.1.23.78:3000' },
      });
      assert.equal(lanHostRes.status, 302);
      assert.equal(
        new URL(String(lanHostRes.headers.location)).searchParams.get('redirect_uri'),
        'http://10.1.23.78:3000/api/auth/feishu/callback',
      );

      const tsHostRes = await sendRawHttpRequest(baseUrl, '/api/auth/feishu/login', {
        headers: { host: '100.68.219.107:3000' },
      });
      assert.equal(tsHostRes.status, 302);
      assert.equal(
        new URL(String(tsHostRes.headers.location)).searchParams.get('redirect_uri'),
        'http://100.68.219.107:3000/api/auth/feishu/callback',
      );

      const xfHttpsRes = await sendRawHttpRequest(baseUrl, '/api/auth/feishu/login', {
        headers: {
          host: '127.0.0.1:3001',
          'x-forwarded-host': '100.68.219.107:3000',
          'x-forwarded-proto': 'https',
        },
      });
      assert.equal(xfHttpsRes.status, 302);
      assert.equal(
        new URL(String(xfHttpsRes.headers.location)).searchParams.get('redirect_uri'),
        'https://100.68.219.107:3000/api/auth/feishu/callback',
      );

      const originRes = await sendRawHttpRequest(baseUrl, '/api/auth/feishu/login', {
        headers: {
          host: '127.0.0.1:3001',
          origin: 'http://10.1.23.78:3000',
        },
      });
      assert.equal(originRes.status, 302);
      assert.equal(
        new URL(String(originRes.headers.location)).searchParams.get('redirect_uri'),
        'http://10.1.23.78:3000/api/auth/feishu/callback',
      );

      const refererRes = await sendRawHttpRequest(baseUrl, '/api/auth/feishu/login', {
        headers: {
          host: '127.0.0.1:3001',
          referer: 'http://100.68.219.107:3000/analytics?tab=1',
        },
      });
      assert.equal(refererRes.status, 302);
      assert.equal(
        new URL(String(refererRes.headers.location)).searchParams.get('redirect_uri'),
        'http://100.68.219.107:3000/api/auth/feishu/callback',
      );

      const chatClickInRes = await sendRawHttpRequest(baseUrl, '/api/auth/feishu/login', {
        headers: {
          host: '10.1.23.78:3000',
          referer: 'https://feishu.cn/chat/1',
          'sec-fetch-site': 'cross-site',
        },
      });
      assert.equal(chatClickInRes.status, 302);
      assert.equal(
        new URL(String(chatClickInRes.headers.location)).searchParams.get('redirect_uri'),
        'http://10.1.23.78:3000/api/auth/feishu/callback',
      );
    });
  });

  test('OAuth login attack suite: hostile Host/Origin/X-Forwarded-Host/Referer and scheme downgrade fail closed', async () => {
    const allowedOrigins = ['http://10.1.23.78:3000', 'https://100.68.219.107:3000'];
    const configuredFallback = 'http://localhost:3000/api/auth/feishu/callback';

    const feishuConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      FEISHU_APP_ID: 'cli_attack_test',
      FEISHU_APP_SECRET: 'sec_attack_test',
      FEISHU_REDIRECT_URI: configuredFallback,
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
      AUTH_ALLOWED_ORIGINS: allowedOrigins.join(','),
    });
    const feishuProvider = createFeishuIdentityProvider({
      appId: feishuConfig.feishu!.appId,
      appSecret: feishuConfig.feishu!.appSecret,
      redirectUri: feishuConfig.feishu!.redirectUri,
      fetchImpl: async () => {
        throw new Error('Not called');
      },
    });

    const mockConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
      AUTH_ALLOWED_ORIGINS: allowedOrigins.join(','),
    });

    const attackCases: Array<{ name: string; headers: Record<string, string> }> = [
      { name: 'unallowlisted host', headers: { host: 'evil.example' } },
      { name: 'suffix attack host', headers: { host: '10.1.23.78:3000.evil.com' } },
      { name: 'userinfo host', headers: { host: 'evil@10.1.23.78:3000' } },
      { name: 'path injection host', headers: { host: '10.1.23.78:3000/evil' } },
      { name: 'comma-joined host', headers: { host: '10.1.23.78:3000,evil.example' } },
      {
        name: 'hostile Origin even when Host is allowlisted',
        headers: { host: '10.1.23.78:3000', origin: 'https://evil.example' },
      },
      {
        name: 'opaque Origin null even when Host is allowlisted',
        headers: { host: '10.1.23.78:3000', origin: 'null' },
      },
      {
        name: 'spoofed X-Forwarded-Host even when Host is allowlisted',
        headers: { host: '10.1.23.78:3000', 'x-forwarded-host': 'evil.example' },
      },
      {
        name: 'spoofed Referer with internal Host',
        headers: { host: '127.0.0.1:3001', referer: 'https://evil.example/login' },
      },
      {
        name: 'invalid X-Forwarded-Proto ftp',
        headers: { host: '10.1.23.78:3000', 'x-forwarded-proto': 'ftp' },
      },
      {
        name: 'multi-value X-Forwarded-Proto',
        headers: { host: '10.1.23.78:3000', 'x-forwarded-proto': 'http, https' },
      },
      {
        name: 'http request against https-only origin',
        headers: { host: '100.68.219.107:3000', 'x-forwarded-proto': 'http' },
      },
    ];

    await withServer({ config: feishuConfig, provider: feishuProvider }, async (baseUrl) => {
      for (const tc of attackCases) {
        const res = await sendRawHttpRequest(baseUrl, '/api/auth/feishu/login', {
          headers: tc.headers,
        });
        assert.equal(res.status, 302, `Feishu attack case "${tc.name}" expected 302 fallback`);
        const redirectUri = new URL(String(res.headers.location)).searchParams.get('redirect_uri');
        assert.equal(
          redirectUri,
          configuredFallback,
          `Feishu attack case "${tc.name}" must fall back to configured FEISHU_REDIRECT_URI, got ${redirectUri}`,
        );
      }
    });

    await withServer({ config: mockConfig }, async (baseUrl) => {
      for (const tc of attackCases) {
        if (tc.name === 'spoofed Referer with internal Host') {
          const res = await sendRawHttpRequest(baseUrl, '/api/auth/mock/login', {
            headers: tc.headers,
          });
          assert.equal(res.status, 302);
          const locationUrl = new URL(String(res.headers.location), baseUrl);
          assert.equal(
            `${locationUrl.origin}${locationUrl.pathname}`,
            'http://127.0.0.1:3001/api/auth/mock/callback',
          );
          continue;
        }
        const res = await sendRawHttpRequest(baseUrl, '/api/auth/mock/login', {
          headers: tc.headers,
        });
        assert.equal(res.status, 403, `Mock attack case "${tc.name}" expected 403, got ${res.status}`);
        const body = JSON.parse(res.body) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'INVALID_CSRF_ORIGIN');
      }
    });

    const secureFeishuConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      FEISHU_APP_ID: 'cli_secure',
      FEISHU_APP_SECRET: 'sec_secure',
      FEISHU_REDIRECT_URI: 'https://100.68.219.107:3000/api/auth/feishu/callback',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'true',
      AUTH_ALLOWED_ORIGINS: 'http://10.1.23.78:3000,https://100.68.219.107:3000',
    });
    const secureMockConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'true',
      AUTH_ALLOWED_ORIGINS: 'http://10.1.23.78:3000,https://100.68.219.107:3000',
    });

    await withServer({ config: secureFeishuConfig, provider: feishuProvider }, async (baseUrl) => {
      const downgradeRes = await sendRawHttpRequest(baseUrl, '/api/auth/feishu/login', {
        headers: {
          host: '100.68.219.107:3000',
          'x-forwarded-proto': 'http',
        },
      });
      assert.equal(downgradeRes.status, 302);
      assert.equal(
        new URL(String(downgradeRes.headers.location)).searchParams.get('redirect_uri'),
        'https://100.68.219.107:3000/api/auth/feishu/callback',
      );

      const httpOriginRes = await sendRawHttpRequest(baseUrl, '/api/auth/feishu/login', {
        headers: {
          host: '100.68.219.107:3000',
          origin: 'http://10.1.23.78:3000',
        },
      });
      assert.equal(httpOriginRes.status, 302);
      assert.equal(
        new URL(String(httpOriginRes.headers.location)).searchParams.get('redirect_uri'),
        'https://100.68.219.107:3000/api/auth/feishu/callback',
      );
    });

    await withServer({ config: secureMockConfig }, async (baseUrl) => {
      const downgradeMock = await sendRawHttpRequest(baseUrl, '/api/auth/mock/login', {
        headers: {
          host: '100.68.219.107:3000',
          'x-forwarded-proto': 'http',
        },
      });
      assert.equal(downgradeMock.status, 403);
      assert.equal((JSON.parse(downgradeMock.body) as { code: string }).code, 'INVALID_CSRF_ORIGIN');
    });

    const dualSchemeAllowed = ['http://10.1.23.78:3000', 'https://10.1.23.78:3000'];
    const mismatchUnit = resolveAllowedRequestOrigin({
      req: makeFakeIncomingMessage({
        host: '127.0.0.1:3001',
        'x-forwarded-proto': 'https',
        referer: 'http://10.1.23.78:3000/login',
      }),
      allowedOrigins: dualSchemeAllowed,
      cookieSecure: false,
    });
    assert.deepEqual(mismatchUnit, {
      ok: true,
      matchedOrigin: null,
      source: 'none',
      loopbackHostOrigin: 'https://127.0.0.1:3001',
      proto: 'https',
    });

    const dualSchemeFeishuConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      FEISHU_APP_ID: 'cli_dual_scheme',
      FEISHU_APP_SECRET: 'sec_dual_scheme',
      FEISHU_REDIRECT_URI: configuredFallback,
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
      AUTH_ALLOWED_ORIGINS: dualSchemeAllowed.join(','),
    });
    await withServer({ config: dualSchemeFeishuConfig, provider: feishuProvider }, async (baseUrl) => {
      const downgradeRefererRes = await sendRawHttpRequest(baseUrl, '/api/auth/feishu/login', {
        headers: {
          host: '127.0.0.1:3001',
          'x-forwarded-proto': 'https',
          referer: 'http://10.1.23.78:3000/login',
        },
      });
      assert.equal(downgradeRefererRes.status, 302);
      assert.equal(
        new URL(String(downgradeRefererRes.headers.location)).searchParams.get('redirect_uri'),
        configuredFallback,
      );
    });
  });

  test('End-to-end Feishu login -> callback preserves exact state-bound LAN & Tailscale redirect_uri in upstream token exchange', async () => {
    const capturedTokenRequests: Array<Record<string, unknown>> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
        capturedTokenRequests.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            code: 0,
            access_token: 'u_at_lan_test',
            refresh_token: 'u_rt_lan_test',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { union_id: 'on_lan_user_1', name: 'LAN Tester' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const config = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      FEISHU_APP_ID: 'cli_e2e_lan',
      FEISHU_APP_SECRET: 'sec_e2e_lan',
      FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
      AUTH_ALLOWED_ORIGINS: 'http://10.1.23.78:3000,http://100.68.219.107:3000',
    });

    const provider = createFeishuIdentityProvider({
      appId: config.feishu!.appId,
      appSecret: config.feishu!.appSecret,
      redirectUri: config.feishu!.redirectUri,
      fetchImpl: fakeFetch,
    });

    await withServer({ config, provider }, async (baseUrl) => {
      const scenarios = [
        {
          label: 'LAN',
          loginHeaders: { host: '10.1.23.78:3000' },
          expectedRedirectUri: 'http://10.1.23.78:3000/api/auth/feishu/callback',
          returnTo: '/analytics?view=lan',
          callbackHost: '127.0.0.1:3001',
        },
        {
          label: 'Tailscale',
          loginHeaders: { host: '100.68.219.107:3000' },
          expectedRedirectUri: 'http://100.68.219.107:3000/api/auth/feishu/callback',
          returnTo: '/overview?from=ts#panel',
          callbackHost: 'evil.example',
        },
      ];

      for (const [idx, scenario] of scenarios.entries()) {
        const loginRes = await sendRawHttpRequest(
          baseUrl,
          `/api/auth/feishu/login?returnTo=${encodeURIComponent(scenario.returnTo)}`,
          { headers: scenario.loginHeaders },
        );
        assert.equal(loginRes.status, 302, `${scenario.label} login status`);
        const authUrl = new URL(String(loginRes.headers.location));
        assert.equal(authUrl.searchParams.get('redirect_uri'), scenario.expectedRedirectUri);
        const state = authUrl.searchParams.get('state') ?? '';
        const txCookie = extractCookiePair(loginRes.setCookies, 'bi_oauth_tx');

        const cbRes = await sendRawHttpRequest(
          baseUrl,
          `/api/auth/feishu/callback?code=code_${idx}&state=${encodeURIComponent(state)}`,
          {
            headers: {
              host: scenario.callbackHost,
              cookie: txCookie,
            },
          },
        );
        assert.equal(cbRes.status, 302, `${scenario.label} callback status`);
        assert.equal(cbRes.headers.location, scenario.returnTo);
        extractCookiePair(cbRes.setCookies, 'bi_sid');

        const tokenBody = capturedTokenRequests[idx];
        assert.ok(tokenBody !== undefined);
        assert.equal(tokenBody.redirect_uri, scenario.expectedRedirectUri);
      }
    });
  });

  test('Property test (seed 0x1a2b3c4d): resolveOAuthRedirectUri never emits an unallowlisted origin across 250 adversarial trials', () => {
    const rand = createPrng(0x1a2b3c4d);
    const configuredFallback = 'http://localhost:3000/api/auth/feishu/callback';
    const allowlist = [
      'http://10.1.23.78:3000',
      'https://10.1.23.78:3000',
      'http://100.68.219.107:3000',
      'https://100.68.219.107:3000',
    ];
    const allowlistSet = new Set(allowlist);

    const candidateOrigins = [
      'http://10.1.23.78:3000',
      'https://10.1.23.78:3000',
      'http://100.68.219.107:3000',
      'https://100.68.219.107:3000',
      'https://evil.example',
      'http://evil.example:3000',
      'http://10.1.23.78:3000.evil.com',
      'http://user:pass@10.1.23.78:3000',
      'null',
      'javascript:alert(1)',
      'http://10.1.23.78:3000/steal',
      'http://10.1.23.78:3000\\evil',
      'http://10.1.23.78:3000\r\n',
      '',
    ];
    const candidateHosts = [
      '10.1.23.78:3000',
      '100.68.219.107:3000',
      '127.0.0.1:3001',
      'localhost:3000',
      'evil.example',
      '10.1.23.78:3000.evil.com',
      'evil@10.1.23.78:3000',
      '10.1.23.78:3000/evil',
      '10.1.23.78:3000,evil.example',
      '10.1.23.78:03000',
      '10.1.23.78:3000\n',
      '',
    ];
    const candidateProtos = ['http', 'https', 'HTTP', 'ftp', 'http, https', 'https\r', ''];

    for (let i = 0; i < 250; i += 1) {
      const headers: Record<string, string | string[] | undefined> = {};
      if (rand() > 0.25) {
        headers.host =
          rand() > 0.1
            ? candidateHosts[Math.floor(rand() * candidateHosts.length)]
            : ['10.1.23.78:3000', 'evil.example'];
      }
      if (rand() > 0.5) {
        headers.origin =
          rand() > 0.1
            ? candidateOrigins[Math.floor(rand() * candidateOrigins.length)]
            : ['http://10.1.23.78:3000', 'https://evil.example'];
      }
      if (rand() > 0.5) {
        headers['x-forwarded-host'] =
          rand() > 0.1
            ? candidateHosts[Math.floor(rand() * candidateHosts.length)]
            : ['10.1.23.78:3000', 'evil.example'];
      }
      if (rand() > 0.5) {
        headers['x-forwarded-proto'] =
          rand() > 0.1
            ? candidateProtos[Math.floor(rand() * candidateProtos.length)]
            : ['https', 'http'];
      }
      if (rand() > 0.5) {
        const refOrigin = candidateOrigins[Math.floor(rand() * candidateOrigins.length)] ?? '';
        headers.referer = refOrigin.startsWith('http') ? `${refOrigin}/path?q=1` : refOrigin;
      }

      const cookieSecure = i % 3 === 0;
      const req = makeFakeIncomingMessage(headers);
      let explicitProto: 'http' | 'https' | null = null;
      const rawProto = headers['x-forwarded-proto'];
      if (typeof rawProto === 'string' && !/[\u0000-\u001f\u007f]/.test(rawProto)) {
        const lowerProto = rawProto.trim().toLowerCase();
        if (lowerProto === 'http' || lowerProto === 'https') {
          explicitProto = lowerProto;
        }
      }

      const feishuResult = resolveOAuthRedirectUri({
        req,
        providerId: 'feishu',
        allowedOrigins: allowlist,
        cookieSecure,
        configuredFeishuRedirectUri: configuredFallback,
      });
      assert.equal(feishuResult.ok, true);
      if (feishuResult.ok) {
        if (feishuResult.redirectUri !== configuredFallback) {
          const parsed = new URL(feishuResult.redirectUri);
          assert.equal(parsed.pathname, '/api/auth/feishu/callback');
          assert.equal(parsed.search, '');
          assert.equal(parsed.hash, '');
          assert.equal(allowlistSet.has(parsed.origin), true, `Unallowlisted origin emitted: ${parsed.origin}`);
          if (cookieSecure) {
            assert.equal(parsed.protocol, 'https:');
          }
          if (explicitProto) {
            assert.equal(parsed.protocol, `${explicitProto}:`);
          }
        }
      }

      const mockResult = resolveOAuthRedirectUri({
        req,
        providerId: 'mock',
        allowedOrigins: allowlist,
        cookieSecure,
      });
      if (mockResult.ok) {
        const parsed = new URL(mockResult.redirectUri);
        assert.equal(parsed.pathname, '/api/auth/mock/callback');
        const isAllowed = allowlistSet.has(parsed.origin);
        const isLoopback = isLoopbackHostname(parsed.hostname);
        assert.equal(
          isAllowed || isLoopback,
          true,
          `Mock emitted unallowlisted non-loopback origin: ${parsed.origin}`,
        );
        if (cookieSecure && isAllowed) {
          assert.equal(parsed.protocol, 'https:');
        }
        if (explicitProto) {
          assert.equal(parsed.protocol, `${explicitProto}:`);
        }
      } else {
        assert.equal(mockResult.statusCode, 403);
        assert.equal(mockResult.code, 'INVALID_CSRF_ORIGIN');
      }

      const deviceResult = resolveDeviceVerificationBaseUrl({
        req,
        allowedOrigins: allowlist,
        cookieSecure,
      });
      if (deviceResult.ok) {
        const parsed = new URL(deviceResult.baseUrl);
        assert.equal(allowlistSet.has(parsed.origin) || isLoopbackHostname(parsed.hostname), true);
      }
    }
  });

  test('CBI-21: FEISHU_ADMIN_SUBJECT_IDS matching by open_id and feishu: prefix grants platform_admin when FEISHU_USER_ID_TYPE=union_id', async () => {
    const cases: ReadonlyArray<{
      name: string;
      adminIds: string;
      profile: { union_id: string; open_id: string; user_id: string; name: string };
      expectedRole: 'platform_admin' | 'platform_user';
    }> = [
      {
        name: 'raw open_id in FEISHU_ADMIN_SUBJECT_IDS with userIdType=union_id',
        adminIds: 'ou_admin_open_99',
        profile: { union_id: 'on_union_99', open_id: 'ou_admin_open_99', user_id: 'u_99', name: 'OpenId Admin' },
        expectedRole: 'platform_admin',
      },
      {
        name: 'feishu:-prefixed open_id in FEISHU_ADMIN_SUBJECT_IDS with userIdType=union_id',
        adminIds: 'feishu:ou_prefixed_open_88',
        profile: { union_id: 'on_union_88', open_id: 'ou_prefixed_open_88', user_id: 'u_88', name: 'Prefixed OpenId Admin' },
        expectedRole: 'platform_admin',
      },
      {
        name: 'feishu:-prefixed union_id in FEISHU_ADMIN_SUBJECT_IDS with userIdType=union_id',
        adminIds: 'feishu:on_prefixed_union_77',
        profile: { union_id: 'on_prefixed_union_77', open_id: 'ou_other_77', user_id: 'u_77', name: 'Prefixed UnionId Admin' },
        expectedRole: 'platform_admin',
      },
      {
        name: 'unlisted user remains platform_user',
        adminIds: 'ou_admin_open_99,feishu:ou_prefixed_open_88',
        profile: { union_id: 'on_regular_11', open_id: 'ou_regular_11', user_id: 'u_11', name: 'Regular User' },
        expectedRole: 'platform_user',
      },
    ];

    for (const c of cases) {
      const config = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'feishu',
        FEISHU_APP_ID: 'cli_admin_match',
        FEISHU_APP_SECRET: 'sec_admin_match',
        FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
        AUTH_SESSION_SECRET: TEST_SECRET,
        FEISHU_USER_ID_TYPE: 'union_id',
        FEISHU_ADMIN_SUBJECT_IDS: c.adminIds,
      });

      const provider = createFeishuIdentityProvider({
        appId: config.feishu!.appId,
        appSecret: config.feishu!.appSecret,
        redirectUri: config.feishu!.redirectUri,
        userIdType: 'union_id',
        adminSubjectIds: config.feishu!.adminSubjectIds,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
            return new Response(
              JSON.stringify({
                code: 0,
                access_token: 'at_feishu_match',
                refresh_token: 'rt_feishu_match',
                expires_in: 3600,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (url.endsWith('/open-apis/authen/v1/user_info')) {
            return new Response(
              JSON.stringify({
                code: 0,
                data: c.profile,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          throw new Error(`Unexpected URL in admin match test: ${url}`);
        },
      });

      const result = await provider.exchangeAuthCodeForSession(
        'code_123',
        config.feishu!.redirectUri,
        'verifier_123',
      );

      assert.equal(result.user.userId, `feishu:${c.profile.union_id}`, c.name);
      assert.equal(result.user.externalSubjectId, c.profile.union_id, c.name);
      assert.deepEqual(result.user.roles, [c.expectedRole], c.name);
    }
  });
});
