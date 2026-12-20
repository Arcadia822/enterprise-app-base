import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  ApiErrorEnvelope,
  AuthProvidersResponse,
  ColumnWhitelist,
} from '@local-bi/contracts';
import {
  computeUserPermHash,
  ControlPlaneSessionStoreBridge,
  createFeishuIdentityProvider,
  createPlatformServer,
  DEFAULT_FEISHU_OAUTH_SCOPES,
  GUEST_USER_ID,
  InMemoryControlPlaneStore,
  normalizeFeishuOAuthScopes,
  resolveAuthConfigFromEnv,
  signSessionCookieValue,
} from '../src/index.ts';

const TEST_SECRET = 'cbi93-no-guest-and-feishu-scope-secret-32b!';
const ORIGIN = 'http://127.0.0.1:3000';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
  },
};

const SAMPLE_EXTENSION: ApiDomainExtension = {
  domainId: 'cbi93-sample',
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
    lakeGlob: 'dwd/active_rows.json',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'biz_date DESC',
  },
  mcpTools: [],
};

function seedLake(lakeRoot: string, domainId: string): void {
  const domainDir = join(lakeRoot, domainId);
  const vDir = join(domainDir, 'lake', 'v=v1-cbi93');
  mkdirSync(join(vDir, 'ads'), { recursive: true });
  writeFileSync(join(vDir, 'ads', 'summary_cube.json'), JSON.stringify([]));
  writeFileSync(
    join(vDir, 'release-manifest.json'),
    JSON.stringify({
      domainId,
      dataVersion: 'v1-cbi93',
      generatedAt: '2026-12-16T00:00:00Z',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      artifacts: [],
    }),
  );
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId,
      activeVersion: 'v1-cbi93',
      previousVersion: null,
      switchedAt: '2026-12-16T00:00:00Z',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      manifestPath: 'lake/v=v1-cbi93/release-manifest.json',
    }),
  );
}

function getSetCookies(headers: Headers): string[] {
  if (typeof (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function') {
    return (headers as unknown as { getSetCookie(): string[] }).getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

async function withTestServer(
  env: Record<string, string | undefined>,
  fn: (ctx: {
    readonly baseUrl: string;
    readonly controlPlaneStore: InMemoryControlPlaneStore;
    readonly sessionStore: ControlPlaneSessionStoreBridge;
    readonly nowMs: number;
  }) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi93-server-'));
  seedLake(lakeRoot, SAMPLE_EXTENSION.domainId);
  const nowMs = 1_765_900_000_000;
  const controlPlaneStore = new InMemoryControlPlaneStore({ nowMs: () => nowMs });
  const sessionStore = new ControlPlaneSessionStoreBridge(controlPlaneStore);
  const authConfig = resolveAuthConfigFromEnv(env);
  const server = createPlatformServer({
    domainExtension: SAMPLE_EXTENSION,
    lakeRoot,
    controlPlane: { store: controlPlaneStore },
    auth: {
      config: authConfig,
      sessionStore,
      nowMs: () => nowMs,
    },
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
    throw new Error('Expected TCP address');
  }
  try {
    await fn({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      controlPlaneStore,
      sessionStore,
      nowMs,
    });
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

describe('CBI-93: Remove Guest Login & Fix Feishu Default OAuth Scopes', () => {
  test('Guest login is permanently disabled across config, providers, guest endpoints, stateless cookies, and legacy persisted guest sessions', async () => {
    const mockCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_ALLOW_GUEST: 'true',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
    });
    assert.equal(mockCfg.allowGuest, false);

    const feishuCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_ALLOW_GUEST: 'true',
      FEISHU_APP_ID: 'cli_cbi93_test',
      FEISHU_APP_SECRET: 'sec_cbi93_test',
      FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
    });
    assert.equal(feishuCfg.allowGuest, false);

    for (const env of [
      {
        AUTH_PROVIDER: 'mock',
        AUTH_ALLOW_GUEST: 'true',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
      },
      {
        AUTH_PROVIDER: 'feishu',
        AUTH_ALLOW_GUEST: 'true',
        FEISHU_APP_ID: 'cli_cbi93_test',
        FEISHU_APP_SECRET: 'sec_cbi93_test',
        FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
      },
    ]) {
      await withTestServer(env, async ({ baseUrl, controlPlaneStore, sessionStore, nowMs }) => {
        const providersRes = await fetch(`${baseUrl}/api/auth/providers`);
        assert.equal(providersRes.status, 200);
        const providers = (await providersRes.json()) as AuthProvidersResponse;
        assert.equal(providers.ok, true);
        assert.equal(providers.guestEnabled, false);

        const guestAttempts: readonly { readonly method: string; readonly path: string }[] = [
          { method: 'POST', path: '/api/auth/guest' },
          { method: 'GET', path: '/api/auth/guest' },
          { method: 'POST', path: '/api/auth/guest/login' },
          { method: 'GET', path: '/api/auth/guest/login?returnTo=/overview-today' },
        ];
        for (const attempt of guestAttempts) {
          const res = await fetch(`${baseUrl}${attempt.path}`, {
            method: attempt.method,
            redirect: 'manual',
            headers:
              attempt.method === 'POST'
                ? { origin: ORIGIN, 'content-type': 'application/json' }
                : {},
            ...(attempt.method === 'POST' ? { body: JSON.stringify({ returnTo: '/' }) } : {}),
          });
          assert.ok(
            res.status === 403 || res.status === 404,
            `${attempt.method} ${attempt.path} must return 403 or 404, got ${res.status}`,
          );
          const body = (await res.json()) as ApiErrorEnvelope;
          assert.equal(body.ok, false);
          const cookies = getSetCookies(res.headers);
          assert.equal(
            cookies.some((c) => c.includes('bi_sid=')),
            false,
            `${attempt.method} ${attempt.path} must never set bi_sid`,
          );
        }

        const unauthEndpoints = [
          '/api/auth/session',
          '/api/auth/sessions',
          '/api/datasets/manifest',
          '/api/datasets/taxonomy',
          '/api/permissions/effective',
          '/api/saved-views',
        ];
        for (const endpoint of unauthEndpoints) {
          const res = await fetch(`${baseUrl}${endpoint}`);
          assert.equal(res.status, 401, `Unauthenticated ${endpoint} must return 401`);
          const body = (await res.json()) as ApiErrorEnvelope;
          assert.equal(body.code, 'AUTH_REQUIRED');
        }

        const expSec = Math.floor(nowMs / 1000) + 3600;
        const forgedGuestSid = `guest_${expSec}_1_0123456789abcdef0123456789abcdef`;
        const forgedGuestCookie = `bi_sid=${signSessionCookieValue(forgedGuestSid, TEST_SECRET)}`;

        const statelessSessionRes = await fetch(`${baseUrl}/api/auth/session`, {
          headers: { cookie: forgedGuestCookie },
        });
        assert.equal(statelessSessionRes.status, 401);

        const statelessRefreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
          method: 'POST',
          headers: { origin: ORIGIN, cookie: forgedGuestCookie },
        });
        assert.equal(statelessRefreshRes.status, 401);

        const legacyGuestUser = {
          userId: GUEST_USER_ID,
          displayName: 'Guest',
          departmentId: 'dept_guest',
          departmentName: 'Guest',
          ancestorDeptIds: [] as readonly string[],
          roles: ['platform_user'] as const,
          activeSecurityEpoch: 1,
          permVersion: 1,
          isSynthetic: true,
          isGuest: true,
        };
        const legacyGuestSession = {
          sessionId: forgedGuestSid,
          providerId: (env.AUTH_PROVIDER === 'feishu' ? 'feishu' : 'mock') as 'feishu' | 'mock',
          user: legacyGuestUser,
          permHash: computeUserPermHash(legacyGuestUser, 1),
        };
        await controlPlaneStore.createSession({
          sessionId: legacyGuestSession.sessionId,
          userId: legacyGuestSession.user.userId,
          providerId: legacyGuestSession.providerId,
          clientType: 'WEB',
          deviceCodeId: null,
          user: legacyGuestSession.user,
          status: 'active',
          securityEpoch: 1,
          permVersion: 1,
          permHash: legacyGuestSession.permHash,
          createdAtMs: nowMs,
          expiresAtMs: expSec * 1000,
        });
        await sessionStore.hydrate();

        const persistedGuestSessionRes = await fetch(`${baseUrl}/api/auth/session`, {
          headers: { cookie: forgedGuestCookie },
        });
        assert.equal(persistedGuestSessionRes.status, 401);

        const persistedGuestRefreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
          method: 'POST',
          headers: { origin: ORIGIN, cookie: forgedGuestCookie },
        });
        assert.equal(persistedGuestRefreshRes.status, 401);
      });
    }
  });

  test('Feishu OAuth omits scope query parameter by default, preserves explicit FEISHU_OAUTH_SCOPES, and retains tenant_access_token enrichment', async () => {
    assert.equal(DEFAULT_FEISHU_OAUTH_SCOPES, '');
    assert.equal(normalizeFeishuOAuthScopes(undefined), '');
    assert.equal(normalizeFeishuOAuthScopes(''), '');
    assert.equal(normalizeFeishuOAuthScopes('   \t\n  '), '');
    assert.equal(
      normalizeFeishuOAuthScopes('  contact:user.email:readonly   offline_access  contact:user.email:readonly '),
      'contact:user.email:readonly offline_access',
    );

    const baseEnv = {
      AUTH_PROVIDER: 'feishu',
      FEISHU_APP_ID: 'cli_cbi93_scope',
      FEISHU_APP_SECRET: 'sec_cbi93_scope',
      FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    };

    const defaultCfg = resolveAuthConfigFromEnv(baseEnv);
    assert.equal(defaultCfg.feishu?.oauthScopes, '');

    const emptyCfg = resolveAuthConfigFromEnv({
      ...baseEnv,
      FEISHU_OAUTH_SCOPES: '   ',
    });
    assert.equal(emptyCfg.feishu?.oauthScopes, '');

    const provider = createFeishuIdentityProvider({
      appId: defaultCfg.feishu!.appId,
      appSecret: defaultCfg.feishu!.appSecret,
      redirectUri: defaultCfg.feishu!.redirectUri,
      oauthScopes: defaultCfg.feishu!.oauthScopes,
      orgTreeCacheTtlMs: 0,
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_at_cbi93', expires_in: 3600 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                union_id: 'on_cbi93_user',
                name: 'CBI93 User',
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_at_cbi93', expire: 7200 }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/on_cbi93_user') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                user: {
                  union_id: 'on_cbi93_user',
                  email: 'cbi93.user@example.com',
                  department_ids: ['od_eng'],
                  avatar: { avatar_240: 'https://cdn.example.com/avatar-240.png' },
                },
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_eng') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                department: {
                  open_department_id: 'od_eng',
                  parent_department_id: '0',
                  name: 'Engineering',
                },
              },
            }),
          );
        }
        throw new Error(`Unexpected fetch URL: ${parsed.pathname}`);
      },
    });

    const defaultAuthStr = provider.buildAuthorizeUrl!({
      state: 'st_cbi93_1',
      codeChallenge: 'cc_cbi93_1',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
    });
    assert.equal(defaultAuthStr.includes('scope='), false);
    assert.equal(defaultAuthStr.includes('contact%3Auser.email%3Areadonly'), false);
    assert.equal(defaultAuthStr.includes('contact:user.email:readonly'), false);
    assert.equal(defaultAuthStr.includes('offline_access'), false);
    const defaultAuthUrl = new URL(defaultAuthStr);
    assert.equal(defaultAuthUrl.searchParams.has('scope'), false);
    assert.equal(defaultAuthUrl.searchParams.get('client_id'), 'cli_cbi93_scope');
    assert.equal(
      defaultAuthUrl.searchParams.get('redirect_uri'),
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(defaultAuthUrl.searchParams.get('response_type'), 'code');
    assert.equal(defaultAuthUrl.searchParams.get('state'), 'st_cbi93_1');
    assert.equal(defaultAuthUrl.searchParams.get('code_challenge'), 'cc_cbi93_1');
    assert.equal(defaultAuthUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(defaultAuthUrl.searchParams.has('prompt'), false);

    const consentAuthUrl = new URL(
      provider.buildAuthorizeUrl!({
        state: 'st_cbi93_2',
        codeChallenge: 'cc_cbi93_2',
        redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
        prompt: 'consent',
      }),
    );
    assert.equal(consentAuthUrl.searchParams.has('scope'), false);
    assert.equal(consentAuthUrl.searchParams.get('prompt'), 'consent');

    await withTestServer(baseEnv, async ({ baseUrl }) => {
      const loginRes = await fetch(`${baseUrl}/api/auth/feishu/login?returnTo=/overview-today`, {
        redirect: 'manual',
      });
      assert.equal(loginRes.status, 302);
      const locationStr = loginRes.headers.get('location') ?? '';
      assert.equal(locationStr.includes('scope='), false);
      assert.equal(locationStr.includes('offline_access'), false);
      assert.equal(locationStr.includes('contact:user.email:readonly'), false);
      assert.equal(locationStr.includes('contact%3Auser.email%3Areadonly'), false);
      const location = new URL(locationStr);
      assert.equal(location.searchParams.has('scope'), false);
      assert.equal(location.searchParams.has('prompt'), false);

      const switchRes = await fetch(
        `${baseUrl}/api/auth/feishu/login?returnTo=/overview-today&prompt=consent`,
        { redirect: 'manual' },
      );
      assert.equal(switchRes.status, 302);
      const switchLocation = new URL(switchRes.headers.get('location') ?? '');
      assert.equal(switchLocation.searchParams.has('scope'), false);
      assert.equal(switchLocation.searchParams.get('prompt'), 'consent');
    });

    await withTestServer(
      {
        ...baseEnv,
        FEISHU_OAUTH_SCOPES: '  contact:user.base_info:readonly   contact:user.base_info:readonly  ',
      },
      async ({ baseUrl }) => {
        const loginRes = await fetch(`${baseUrl}/api/auth/feishu/login?returnTo=/`, {
          redirect: 'manual',
        });
        assert.equal(loginRes.status, 302);
        const location = new URL(loginRes.headers.get('location') ?? '');
        assert.equal(location.searchParams.get('scope'), 'contact:user.base_info:readonly');
      },
    );

    const exchanged = await provider.exchangeAuthCodeForSession!(
      'code_cbi93',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(exchanged.user.email, 'cbi93.user@example.com');
    assert.equal(exchanged.user.departmentId, 'feishu_dept:od_eng');
    assert.equal(exchanged.user.departmentName, 'Engineering');
    assert.equal(exchanged.user.avatarUrl, 'https://cdn.example.com/avatar-240.png');
  });
});
