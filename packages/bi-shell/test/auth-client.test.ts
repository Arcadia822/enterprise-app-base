import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HeartbeatGuard } from '../../analytics-core/src/index.ts';
import type {
  AuthMockLoginResponse,
  AuthProvidersResponse,
  AuthRefreshResponse,
  AuthSessionResponse,
  AuthUserIdentity,
  DeviceRevokeResponse,
  DeviceSessionsResponse,
  DeviceVerifyDecisionResponse,
  DeviceVerifyLookupResponse,
  HeartbeatResponse,
} from '@local-bi/contracts';
import {
  buildSsoLoginUrl,
  createSingleFlightRefresher,
  fetchAuthProviders,
  fetchCurrentSession,
  fetchHeartbeat,
  fetchHeartbeatWithSilentRefresh,
  isExplicitPurgePayload,
  listDeviceSessions,
  loginWithMockPersona,
  logoutSession,
  lookupDeviceAuthorization,
  purgeLocalAuthAndDataCaches,
  refreshAccessToken,
  revokeDeviceSession,
  submitDeviceDecision,
  type CacheStorageAdapter,
  type IndexedDbAdapter,
  type OpfsDirectoryAdapter,
} from '../src/auth/auth-client.ts';

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.store.set(k, v);
    }
  }

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }

  snapshot(): Record<string, string> {
    return Object.fromEntries(this.store.entries());
  }
}

const SAMPLE_USER: AuthUserIdentity = {
  userId: 'usr_synth_analyst',
  displayName: 'Alex Chen',
  departmentId: 'dept_analytics',
  ancestorDeptIds: ['dept_root', 'dept_analytics'],
  roles: ['platform_user'],
  activeSecurityEpoch: 3,
  permVersion: 2,
  isSynthetic: true,
};

describe('@local-bi/bi-shell auth client', () => {
  test('[intent: buildSsoLoginUrl constructs provider-scoped login URLs, restricts persona to mock, rejects invalid providers, and clamps unsafe returnTo redirects]', () => {
    assert.equal(buildSsoLoginUrl({ provider: 'feishu' }), '/api/auth/feishu/login');
    assert.equal(
      buildSsoLoginUrl({
        provider: 'feishu',
        apiBaseUrl: 'http://127.0.0.1:3001/',
        personaId: 'analyst',
        returnTo: '/overview?tab=summary#top',
      }),
      'http://127.0.0.1:3001/api/auth/feishu/login?returnTo=%2Foverview%3Ftab%3Dsummary%23top',
    );
    assert.equal(
      buildSsoLoginUrl({
        provider: 'mock',
        apiBaseUrl: 'http://127.0.0.1:3001/',
        personaId: 'analyst',
        returnTo: '/overview?tab=summary#top',
      }),
      'http://127.0.0.1:3001/api/auth/mock/login?persona=analyst&returnTo=%2Foverview%3Ftab%3Dsummary%23top',
    );
    assert.equal(
      buildSsoLoginUrl({ provider: 'mock', personaId: '' }),
      '/api/auth/mock/login',
    );

    assert.equal(buildSsoLoginUrl({ provider: 'oidc' }), '/api/auth/oidc/login');
    assert.equal(
      buildSsoLoginUrl({
        provider: 'okta',
        returnTo: '/overview',
        prompt: 'login',
      }),
      '/api/auth/okta/login?prompt=login&returnTo=%2Foverview',
    );

    for (const invalidProvider of ['', '../admin', 'mock/extra', 'bad provider', 'UPPER', '-bad']) {
      assert.throws(() =>
        buildSsoLoginUrl({ provider: invalidProvider }),
      );
    }

    const unsafeInputs = [
      '//evil.example/steal',
      '/a/..//evil.example/steal',
      'https://evil.example/steal',
      '/\\evil.example/steal',
      '%2f%2fevil.example',
      '/\n/evil',
      '/\u0007/evil',
      'javascript:alert(1)',
    ];
    for (const unsafe of unsafeInputs) {
      assert.equal(
        buildSsoLoginUrl({ provider: 'feishu', returnTo: unsafe }),
        '/api/auth/feishu/login?returnTo=%2F',
      );
      assert.equal(
        buildSsoLoginUrl({ provider: 'mock', personaId: 'analyst', returnTo: unsafe }),
        '/api/auth/mock/login?persona=analyst&returnTo=%2F',
      );
    }
  });

  test('[intent: fetchAuthProviders sends cookie-included no-store GET and returns providers]', async () => {
    const captured: { url: string; init?: RequestInit }[] = [];
    const expected: AuthProvidersResponse = {
      ok: true,
      activeProvider: 'mock',
      supportsMockLogin: true,
      mockPersonas: [
        {
          personaId: 'analyst',
          userId: 'usr_synth_analyst',
          displayName: 'Alex Chen',
          departmentId: 'dept_analytics',
          roles: ['platform_user'],
          isSynthetic: true,
        },
      ],
    };

    const fetchImpl: typeof fetch = async (input, init) => {
      captured.push({ url: String(input), init });
      return new Response(JSON.stringify(expected), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const result = await fetchAuthProviders({ apiBaseUrl: 'http://127.0.0.1:3001', fetchImpl });
    assert.deepEqual(result, expected);
    assert.equal(captured[0]?.url, 'http://127.0.0.1:3001/api/auth/providers');
    assert.equal(captured[0]?.init?.method, 'GET');
    assert.equal(captured[0]?.init?.credentials, 'include');
    assert.equal(captured[0]?.init?.cache, 'no-store');
  });

  test('[intent: fetchCurrentSession handles 200 active, 401 unauthenticated, and 403 purge]', async () => {
    const activeBody: AuthSessionResponse = {
      ok: true,
      user: SAMPLE_USER,
      session: {
        sessionId: 'sess_123',
        providerId: 'mock',
        isSynthetic: true,
        securityEpoch: 3,
        permHash: 'ph_abc',
        expiresAt: '2026-12-11T00:00:00.000Z',
      },
    };

    const okResult = await fetchCurrentSession({
      fetchImpl: async () =>
        new Response(JSON.stringify(activeBody), { status: 200 }),
    });
    assert.equal(okResult.authenticated, true);
    if (okResult.authenticated) {
      assert.equal(okResult.user.userId, 'usr_synth_analyst');
      assert.equal(okResult.session.sessionId, 'sess_123');
    }

    const unauthResult = await fetchCurrentSession({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', message: 'Authentication required' }),
          { status: 401 },
        ),
    });
    assert.deepEqual(unauthResult, {
      authenticated: false,
      purged: false,
      code: 'AUTH_REQUIRED',
    });

    const revokedResult = await fetchCurrentSession({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            code: 'SESSION_REVOKED',
            message: 'Session revoked',
            action: 'PURGE_LOCAL_CACHE',
          }),
          { status: 403 },
        ),
    });
    assert.deepEqual(revokedResult, {
      authenticated: false,
      purged: true,
      code: 'SESSION_REVOKED',
    });
  });

  test('[intent: refreshAccessToken returns short-lived token on 200 and flags purge on 403]', async () => {
    const refreshBody: AuthRefreshResponse = {
      ok: true,
      accessToken: 'jwt.header.sig',
      tokenType: 'Bearer',
      expiresIn: 900,
      user: SAMPLE_USER,
      securityEpoch: 3,
      permHash: 'ph_abc',
    };

    const success = await refreshAccessToken({
      fetchImpl: async (_input, init) => {
        assert.equal(init?.method, 'POST');
        assert.equal(init?.credentials, 'include');
        assert.equal(init?.cache, 'no-store');
        return new Response(JSON.stringify(refreshBody), { status: 200 });
      },
    });
    assert.equal(success.ok, true);
    if (success.ok) {
      assert.equal(success.data.accessToken, 'jwt.header.sig');
      assert.equal(success.data.expiresIn, 900);
    }

    const revoked = await refreshAccessToken({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            code: 'SESSION_REVOKED',
            message: 'Revoked',
            action: 'PURGE_LOCAL_CACHE',
          }),
          { status: 403 },
        ),
    });
    assert.deepEqual(revoked, {
      ok: false,
      status: 403,
      purged: true,
      code: 'SESSION_REVOKED',
    });
  });

  test('[intent: loginWithMockPersona posts personaId and handles disabled provider error]', async () => {
    const mockLoginResp: AuthMockLoginResponse = {
      ok: true,
      accessToken: 'jwt.mock.sig',
      tokenType: 'Bearer',
      expiresIn: 900,
      user: SAMPLE_USER,
      securityEpoch: 3,
      permHash: 'ph_abc',
      session: {
        sessionId: 'sess_mock',
        providerId: 'mock',
        isSynthetic: true,
        securityEpoch: 3,
        permHash: 'ph_abc',
        expiresAt: '2026-12-11T00:00:00.000Z',
      },
      returnTo: '/overview',
    };

    const ok = await loginWithMockPersona('analyst', '/overview', {
      fetchImpl: async (_input, init) => {
        assert.equal(init?.method, 'POST');
        assert.equal(init?.credentials, 'include');
        assert.equal(init?.body, JSON.stringify({ personaId: 'analyst', returnTo: '/overview' }));
        return new Response(JSON.stringify(mockLoginResp), { status: 200 });
      },
    });
    assert.equal(ok.ok, true);

    const disabled = await loginWithMockPersona('analyst', '/', {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            code: 'MOCK_LOGIN_DISABLED',
            message: 'Mock login disabled',
          }),
          { status: 403 },
        ),
    });
    assert.deepEqual(disabled, {
      ok: false,
      status: 403,
      code: 'MOCK_LOGIN_DISABLED',
      message: 'Mock login disabled',
    });
  });

  test('[intent: fetchHeartbeat forwards Bearer token and integrates with HeartbeatGuard purge transitions]', async () => {
    let purgeCalls = 0;
    const guard = new HeartbeatGuard(() => {
      purgeCalls += 1;
    });

    const activePayload: HeartbeatResponse = {
      ok: true,
      status: 'active',
      dataVersion: 'v1',
      permHash: 'ph_1',
      securityEpoch: 1,
    };

    let seenAuthHeader: string | undefined;
    const hbActive = await fetchHeartbeat(
      'in-memory-jwt',
      undefined,
      {
        fetchImpl: async (_input, init) => {
          const headers = init?.headers as Record<string, string>;
          seenAuthHeader = headers.Authorization;
          return new Response(JSON.stringify(activePayload), { status: 200 });
        },
      },
    );
    assert.equal(seenAuthHeader, 'Bearer in-memory-jwt');
    assert.equal(hbActive.httpStatus, 200);
    assert.equal(hbActive.unauthenticated, false);
    assert.ok(hbActive.payload);
    assert.equal(await guard.evaluate(hbActive.payload), 'ok');
    assert.equal(purgeCalls, 0);

    const hbEpochDrift = await fetchHeartbeat('in-memory-jwt', undefined, {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            status: 'active',
            dataVersion: 'v1',
            permHash: 'ph_1',
            securityEpoch: 2,
          } satisfies HeartbeatResponse),
          { status: 200 },
        ),
    });
    assert.ok(hbEpochDrift.payload);
    assert.equal(await guard.evaluate(hbEpochDrift.payload), 'purged');
    assert.equal(purgeCalls, 1);

    const hbRevoked = await fetchHeartbeat(
      'in-memory-jwt',
      { simulateRevoked: true },
      {
        fetchImpl: async (input) => {
          assert.equal(String(input), '/api/auth/heartbeat?simulateRevoked=1');
          return new Response(
            JSON.stringify({
              ok: false,
              status: 'revoked',
              dataVersion: 'v1',
              permHash: 'ph_1',
              securityEpoch: 2,
              action: 'PURGE_LOCAL_CACHE',
            } satisfies HeartbeatResponse),
            { status: 403 },
          );
        },
      },
    );
    assert.equal(hbRevoked.httpStatus, 403);
    assert.equal(hbRevoked.unauthenticated, false);
    assert.ok(hbRevoked.payload);
    assert.equal(await guard.evaluate(hbRevoked.payload), 'purged');
    assert.equal(purgeCalls, 2);

    const hbUnauth = await fetchHeartbeat(null, undefined, {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', message: 'Missing auth' }),
          { status: 401 },
        ),
    });
    assert.deepEqual(hbUnauth, {
      httpStatus: 401,
      payload: null,
      unauthenticated: true,
    });
  });

  test('[intent: logoutSession posts with credentials and Bearer header and returns PURGE_LOCAL_CACHE]', async () => {
    let seenMethod: string | undefined;
    let seenAuth: string | undefined;
    const res = await logoutSession('token-123', {
      fetchImpl: async (_input, init) => {
        seenMethod = init?.method;
        seenAuth = (init?.headers as Record<string, string>).Authorization;
        assert.equal(init?.credentials, 'include');
        assert.equal(init?.cache, 'no-store');
        return new Response(
          JSON.stringify({ ok: true, action: 'PURGE_LOCAL_CACHE' }),
          { status: 200 },
        );
      },
    });
    assert.equal(seenMethod, 'POST');
    assert.equal(seenAuth, 'Bearer token-123');
    assert.deepEqual(res, { ok: true, action: 'PURGE_LOCAL_CACHE' });
  });

  test('[intent: purgeLocalAuthAndDataCaches clears domain cache keys while preserving locale]', async () => {
    const localStorageStub = new MemoryStorage({
      'bi-app:locale': 'en',
      'bi-app:filters': '{"dept":"d1"}',
      'bi-app:query-cache': 'cached-rows',
      'unrelated:key': 'keep-me',
    });
    const sessionStorageStub = new MemoryStorage({
      'bi-app:temp': 'transient',
      'bi-app:locale': 'should-clear-from-session',
      'unrelated:sess': 'keep-session',
    });
    let cacheCleared = false;

    await purgeLocalAuthAndDataCaches('bi-app', {
      storage: localStorageStub,
      sessionStorage: sessionStorageStub,
      clearCaches: () => {
        cacheCleared = true;
      },
    });

    assert.equal(cacheCleared, true);
    assert.deepEqual(localStorageStub.snapshot(), {
      'bi-app:locale': 'en',
      'unrelated:key': 'keep-me',
    });
    assert.deepEqual(sessionStorageStub.snapshot(), {
      'unrelated:sess': 'keep-session',
    });

    await purgeLocalAuthAndDataCaches('bi-app', {
      storage: localStorageStub,
      sessionStorage: sessionStorageStub,
      clearCaches: () => {
        throw new Error('OPFS unavailable');
      },
    });
  });

  test('[intent: fetchHeartbeatWithSilentRefresh refreshes an expired Access JWT once before expiring or purging]', async () => {
    const calls: { url: string; method: string; auth?: string }[] = [];
    const refreshedPayload: AuthRefreshResponse = {
      ok: true,
      accessToken: 'jwt.fresh.token',
      tokenType: 'Bearer',
      expiresIn: 300,
      user: SAMPLE_USER,
      securityEpoch: 3,
      permHash: 'perm-v2',
    };
    const activeHeartbeat: HeartbeatResponse = {
      ok: true,
      status: 'active',
      dataVersion: 'v1',
      permHash: 'perm-v2',
      securityEpoch: 3,
    };

    const recovered = await fetchHeartbeatWithSilentRefresh('jwt.expired.token', {
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        calls.push({ url, method, auth });
        if (url === '/api/auth/heartbeat' && auth === 'Bearer jwt.expired.token') {
          return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), {
            status: 401,
          });
        }
        if (url === '/api/auth/refresh' && method === 'POST') {
          return new Response(JSON.stringify(refreshedPayload), { status: 200 });
        }
        if (url === '/api/auth/heartbeat' && auth === 'Bearer jwt.fresh.token') {
          return new Response(JSON.stringify(activeHeartbeat), { status: 200 });
        }
        throw new Error(`Unexpected request ${method} ${url}`);
      },
    });

    assert.equal(recovered.kind, 'heartbeat');
    if (recovered.kind === 'heartbeat') {
      assert.equal(recovered.refreshed?.accessToken, 'jwt.fresh.token');
      assert.equal(recovered.result.httpStatus, 200);
      assert.equal(recovered.result.payload?.status, 'active');
    }
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      ['GET /api/auth/heartbeat', 'POST /api/auth/refresh', 'GET /api/auth/heartbeat'],
    );

    const revoked = await fetchHeartbeatWithSilentRefresh('jwt.expired.token', {
      fetchImpl: async (input) => {
        if (String(input) === '/api/auth/heartbeat') {
          return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), {
            status: 401,
          });
        }
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'SESSION_REVOKED',
            action: 'PURGE_LOCAL_CACHE',
          }),
          { status: 403 },
        );
      },
    });
    assert.deepEqual(revoked, { kind: 'purged' });

    const expired = await fetchHeartbeatWithSilentRefresh('jwt.expired.token', {
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 }),
    });
    assert.deepEqual(expired, { kind: 'expired' });
  });

  test('[intent: createSingleFlightRefresher deduplicates 5 concurrent refresh calls to 1 POST /api/auth/refresh, starts fresh after settlement, clears slot on network error, and honors reset()]', async () => {
    let refreshCallCount = 0;
    let releaseFirstRefresh!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstRefresh = resolve;
    });

    const refresher = createSingleFlightRefresher({
      fetchImpl: async (input, init) => {
        assert.equal(String(input), '/api/auth/refresh');
        assert.equal(init?.method, 'POST');
        refreshCallCount += 1;
        const callNum = refreshCallCount;
        if (callNum === 1) {
          await firstGate;
        }
        if (callNum === 2) {
          throw new TypeError('Simulated network outage');
        }
        const body: AuthRefreshResponse = {
          ok: true,
          accessToken: `jwt.call.${callNum}`,
          tokenType: 'Bearer',
          expiresIn: 300,
          user: SAMPLE_USER,
          securityEpoch: 3,
          permHash: 'perm-v2',
        };
        return new Response(JSON.stringify(body), { status: 200 });
      },
    });

    const concurrent = [
      refresher.refresh(),
      refresher.refresh(),
      refresher.refresh(),
      refresher.refresh(),
      refresher.refresh(),
    ];
    assert.equal(refreshCallCount, 1);
    releaseFirstRefresh();
    const firstResults = await Promise.all(concurrent);
    assert.equal(refreshCallCount, 1);
    for (const result of firstResults) {
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.data.accessToken, 'jwt.call.1');
      }
    }

    await assert.rejects(() => refresher.refresh(), /Simulated network outage/);
    assert.equal(refreshCallCount, 2);

    const recovered = await refresher.refresh();
    assert.equal(refreshCallCount, 3);
    assert.equal(recovered.ok, true);
    if (recovered.ok) {
      assert.equal(recovered.data.accessToken, 'jwt.call.3');
    }

    let releaseStale!: (val: AuthRefreshResponse) => void;
    let releaseFresh!: (val: AuthRefreshResponse) => void;
    let customCalls = 0;
    const customRefresher = createSingleFlightRefresher(undefined, async () => {
      customCalls += 1;
      const callNum = customCalls;
      const data = await new Promise<AuthRefreshResponse>((resolve) => {
        if (callNum === 1) releaseStale = resolve;
        else releaseFresh = resolve;
      });
      return { ok: true, data };
    });

    const stalePromise = customRefresher.refresh();
    customRefresher.reset();
    const freshPromise = customRefresher.refresh();
    const freshFollower = customRefresher.refresh();
    assert.equal(customCalls, 2);

    releaseStale({
      ok: true,
      accessToken: 'stale-jwt',
      tokenType: 'Bearer',
      expiresIn: 300,
      user: SAMPLE_USER,
      securityEpoch: 3,
      permHash: 'perm-v2',
    });
    const staleRes = await stalePromise;
    assert.equal(staleRes.ok && staleRes.data.accessToken, 'stale-jwt');

    const joinedFresh = customRefresher.refresh();
    assert.equal(customCalls, 2);

    releaseFresh({
      ok: true,
      accessToken: 'fresh-jwt',
      tokenType: 'Bearer',
      expiresIn: 300,
      user: SAMPLE_USER,
      securityEpoch: 3,
      permHash: 'perm-v2',
    });
    const [r1, r2, r3] = await Promise.all([freshPromise, freshFollower, joinedFresh]);
    assert.equal(r1.ok && r1.data.accessToken, 'fresh-jwt');
    assert.equal(r2.ok && r2.data.accessToken, 'fresh-jwt');
    assert.equal(r3.ok && r3.data.accessToken, 'fresh-jwt');
  });

  test('[intent: fetchHeartbeatWithSilentRefresh returns transient_error on 502/503/429 without expiring, supports shared refreshToken deduplication, and preserves purged/expired semantics]', async () => {
    for (const status of [502, 503, 504, 429, 500]) {
      const outcome = await fetchHeartbeatWithSilentRefresh('jwt.expired.token', {
        fetchImpl: async (input) => {
          if (String(input) === '/api/auth/heartbeat') {
            return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), {
              status: 401,
            });
          }
          return new Response(JSON.stringify({ ok: false, message: 'Service restarting' }), {
            status,
          });
        },
      });
      assert.deepEqual(outcome, { kind: 'transient_error', status });
    }

    const killSwitchOutcome = await fetchHeartbeatWithSilentRefresh('jwt.expired.token', {
      fetchImpl: async (input) => {
        if (String(input) === '/api/auth/heartbeat') {
          return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), {
            status: 401,
          });
        }
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'KILL_SWITCH_ACTIVE',
            action: 'PURGE_LOCAL_CACHE',
          }),
          { status: 503 },
        );
      },
    });
    assert.deepEqual(killSwitchOutcome, { kind: 'purged' });

    let refreshHits = 0;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const sharedFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === '/api/auth/refresh') {
        refreshHits += 1;
        await refreshGate;
        const body: AuthRefreshResponse = {
          ok: true,
          accessToken: 'jwt.shared.fresh',
          tokenType: 'Bearer',
          expiresIn: 300,
          user: SAMPLE_USER,
          securityEpoch: 3,
          permHash: 'perm-v2',
        };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      if (url === '/api/auth/heartbeat') {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (auth === 'Bearer jwt.shared.fresh') {
          const hb: HeartbeatResponse = {
            ok: true,
            status: 'active',
            dataVersion: 'v1',
            permHash: 'perm-v2',
            securityEpoch: 3,
          };
          return new Response(JSON.stringify(hb), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), {
          status: 401,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const singleFlight = createSingleFlightRefresher({ fetchImpl: sharedFetch });
    const concurrentHeartbeats = Promise.all([
      fetchHeartbeatWithSilentRefresh('jwt.expired.1', {
        fetchImpl: sharedFetch,
        refreshToken: () => singleFlight.refresh(),
      }),
      fetchHeartbeatWithSilentRefresh('jwt.expired.2', {
        fetchImpl: sharedFetch,
        refreshToken: () => singleFlight.refresh(),
      }),
      fetchHeartbeatWithSilentRefresh('jwt.expired.3', {
        fetchImpl: sharedFetch,
        refreshToken: () => singleFlight.refresh(),
      }),
    ]);

    await Promise.resolve();
    await Promise.resolve();
    releaseRefresh();

    const outcomes = await concurrentHeartbeats;
    assert.equal(refreshHits, 1);
    for (const outcome of outcomes) {
      assert.equal(outcome.kind, 'heartbeat');
      if (outcome.kind === 'heartbeat') {
        assert.equal(outcome.refreshed?.accessToken, 'jwt.shared.fresh');
        assert.equal(outcome.result.httpStatus, 200);
      }
    }
  });

  test('[intent: lookupDeviceAuthorization URL-encodes user_code, uses cookie-included no-store GET, and propagates 404/409/410/403 errors]', async () => {
    const captured: { url: string; init?: RequestInit }[] = [];
    const lookupBody: DeviceVerifyLookupResponse = {
      ok: true,
      userCode: 'ABCD-2345',
      clientId: 'bi-mcp-cli',
      scope: 'mcp:read',
      status: 'PENDING',
      expiresIn: 540,
      activeProvider: 'mock',
    };

    const okResult = await lookupDeviceAuthorization('ABCD 2345+test', {
      apiBaseUrl: 'http://127.0.0.1:3001/',
      fetchImpl: async (input, init) => {
        captured.push({ url: String(input), init });
        return new Response(JSON.stringify(lookupBody), { status: 200 });
      },
    });
    assert.deepEqual(okResult, { ok: true, data: lookupBody });
    assert.equal(
      captured[0]?.url,
      'http://127.0.0.1:3001/api/auth/device/verify?user_code=ABCD%202345%2Btest',
    );
    assert.equal(captured[0]?.init?.method, 'GET');
    assert.equal(captured[0]?.init?.credentials, 'include');
    assert.equal(captured[0]?.init?.cache, 'no-store');

    const errorCases = [
      { status: 404, code: 'DEVICE_CODE_NOT_FOUND', message: 'Device code not found' },
      { status: 409, code: 'DEVICE_CODE_ALREADY_USED', message: 'Already decided' },
      { status: 410, code: 'DEVICE_CODE_EXPIRED', message: 'Device code expired' },
      { status: 403, code: 'KILL_SWITCH_ACTIVE', message: 'Kill switch active' },
    ] as const;

    for (const errCase of errorCases) {
      const res = await lookupDeviceAuthorization('ABCD-2345', {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ ok: false, code: errCase.code, message: errCase.message }),
            { status: errCase.status },
          ),
      });
      assert.deepEqual(res, {
        ok: false,
        status: errCase.status,
        code: errCase.code,
        message: errCase.message,
      });
    }
  });

  test('[intent: submitDeviceDecision posts user_code and approve/deny decision with credentials and propagates conflict/expiry errors]', async () => {
    const captured: { url: string; init?: RequestInit }[] = [];
    const approvedBody: DeviceVerifyDecisionResponse = {
      ok: true,
      userCode: 'WXYZ-6789',
      status: 'APPROVED',
      clientId: 'claude-desktop-mcp',
      scope: 'mcp:read',
    };

    const approveRes = await submitDeviceDecision('WXYZ-6789', 'approve', {
      apiBaseUrl: 'http://127.0.0.1:3001',
      fetchImpl: async (input, init) => {
        captured.push({ url: String(input), init });
        return new Response(JSON.stringify(approvedBody), { status: 200 });
      },
    });
    assert.deepEqual(approveRes, { ok: true, data: approvedBody });
    assert.equal(captured[0]?.url, 'http://127.0.0.1:3001/api/auth/device/verify');
    assert.equal(captured[0]?.init?.method, 'POST');
    assert.equal(captured[0]?.init?.credentials, 'include');
    assert.equal(captured[0]?.init?.cache, 'no-store');
    assert.deepEqual(captured[0]?.init?.headers, { 'Content-Type': 'application/json' });
    assert.equal(
      captured[0]?.init?.body,
      JSON.stringify({ user_code: 'WXYZ-6789', decision: 'approve' }),
    );

    const deniedBody: DeviceVerifyDecisionResponse = {
      ok: true,
      userCode: 'WXYZ-6789',
      status: 'DENIED',
      clientId: 'claude-desktop-mcp',
      scope: 'mcp:read',
    };
    const denyRes = await submitDeviceDecision('WXYZ-6789', 'deny', {
      fetchImpl: async (_input, init) => {
        assert.equal(init?.body, JSON.stringify({ user_code: 'WXYZ-6789', decision: 'deny' }));
        return new Response(JSON.stringify(deniedBody), { status: 200 });
      },
    });
    assert.deepEqual(denyRes, { ok: true, data: deniedBody });

    const conflictRes = await submitDeviceDecision('WXYZ-6789', 'approve', {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            code: 'DEVICE_CODE_ALREADY_USED',
            message: 'Device code already decided',
          }),
          { status: 409 },
        ),
    });
    assert.deepEqual(conflictRes, {
      ok: false,
      status: 409,
      code: 'DEVICE_CODE_ALREADY_USED',
      message: 'Device code already decided',
    });

    const csrfRes = await submitDeviceDecision('WXYZ-6789', 'approve', {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            code: 'INVALID_CSRF_ORIGIN',
            message: 'Origin mismatch',
          }),
          { status: 403 },
        ),
    });
    assert.deepEqual(csrfRes, {
      ok: false,
      status: 403,
      code: 'INVALID_CSRF_ORIGIN',
      message: 'Origin mismatch',
    });
  });

  test('[intent: listDeviceSessions and revokeDeviceSession manage MCP sessions with cookie-included requests and error propagation]', async () => {
    const sessionsBody: DeviceSessionsResponse = {
      ok: true,
      sessions: [
        {
          sessionId: 'sess_mcp_01',
          userId: 'usr_synth_analyst',
          providerId: 'mock',
          deviceCodeId: 'dc_01',
          status: 'active',
          securityEpoch: 3,
          createdAt: '2026-12-10T09:00:00.000Z',
          expiresAt: '2027-01-09T09:00:00.000Z',
        },
      ],
    };

    const listRes = await listDeviceSessions({
      apiBaseUrl: 'http://127.0.0.1:3001',
      fetchImpl: async (input, init) => {
        assert.equal(String(input), 'http://127.0.0.1:3001/api/auth/device/sessions');
        assert.equal(init?.method, 'GET');
        assert.equal(init?.credentials, 'include');
        assert.equal(init?.cache, 'no-store');
        return new Response(JSON.stringify(sessionsBody), { status: 200 });
      },
    });
    assert.deepEqual(listRes, { ok: true, data: sessionsBody });

    const unauthList = await listDeviceSessions({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', message: 'Login required' }),
          { status: 401 },
        ),
    });
    assert.deepEqual(unauthList, {
      ok: false,
      status: 401,
      code: 'AUTH_REQUIRED',
      message: 'Login required',
    });

    const revokeBody: DeviceRevokeResponse = {
      ok: true,
      revoked: true,
      sessionId: 'sess_mcp_01',
    };
    const revokeRes = await revokeDeviceSession('sess_mcp_01', {
      apiBaseUrl: 'http://127.0.0.1:3001',
      fetchImpl: async (input, init) => {
        assert.equal(String(input), 'http://127.0.0.1:3001/api/auth/device/revoke');
        assert.equal(init?.method, 'POST');
        assert.equal(init?.credentials, 'include');
        assert.equal(init?.cache, 'no-store');
        assert.deepEqual(init?.headers, { 'Content-Type': 'application/json' });
        assert.equal(init?.body, JSON.stringify({ session_id: 'sess_mcp_01' }));
        return new Response(JSON.stringify(revokeBody), { status: 200 });
      },
    });
    assert.deepEqual(revokeRes, { ok: true, data: revokeBody });

    const forbiddenRevoke = await revokeDeviceSession('sess_other', {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ ok: false, code: 'FORBIDDEN', message: 'Cannot revoke session' }),
          { status: 403 },
        ),
    });
    assert.deepEqual(forbiddenRevoke, {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      message: 'Cannot revoke session',
    });
  });

  test('[intent: KILL_SWITCH_ACTIVE envelope triggers purge detection in session, refresh, and explicit purge checks]', async () => {
    assert.equal(isExplicitPurgePayload({ ok: false, code: 'KILL_SWITCH_ACTIVE', message: 'Halted' }), true);
    assert.equal(isExplicitPurgePayload({ ok: false, code: 'FORBIDDEN', message: 'Denied' }), false);

    const sessionKilled = await fetchCurrentSession({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            code: 'KILL_SWITCH_ACTIVE',
            message: 'Emergency stop active',
          }),
          { status: 503 },
        ),
    });
    assert.deepEqual(sessionKilled, {
      authenticated: false,
      purged: true,
      code: 'KILL_SWITCH_ACTIVE',
    });

    const refreshKilled = await refreshAccessToken({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            code: 'KILL_SWITCH_ACTIVE',
            message: 'Emergency stop active',
          }),
          { status: 503 },
        ),
    });
    assert.deepEqual(refreshKilled, {
      ok: false,
      status: 503,
      purged: true,
      code: 'KILL_SWITCH_ACTIVE',
    });
  });

  test('[intent: purgeLocalAuthAndDataCaches clears localStorage, sessionStorage, CacheStorage, OPFS, and IndexedDB while preserving UI preferences]', async () => {
    const localStorageStub = new MemoryStorage({
      'bi-app:locale': 'zh',
      'bi-app:theme': 'dark',
      'bi-app:appearance-v3': '{"appearance":"dark"}',
      'bi-app:accent': 'blue',
      'bi-app:favorites-v3': '[{"id":"p1"}]',
      'bi-app:saved-views-v1': '[{"id":"v1"}]',
      'bi-app:query-cache': 'secret-rows',
      'other:key': 'preserve-unrelated',
    });
    const sessionStorageStub = new MemoryStorage({
      'bi-app:token-meta': 'ep-3',
      'bi-app:theme': 'clear-session-theme',
      'other:sess': 'preserve-session',
    });

    const cachesRemaining = new Set(['bi-slices-v1', 'bi-manifest-v1']);
    const cacheStorage: CacheStorageAdapter = {
      keys: async () => Array.from(cachesRemaining),
      delete: async (name) => cachesRemaining.delete(name),
    };

    const opfsRemaining = new Set(['duckdb-temp.db', 'slices-dir']);
    const opfsDir: OpfsDirectoryAdapter = {
      async *keys() {
        for (const name of opfsRemaining) {
          yield name;
        }
      },
      removeEntry: async (name) => {
        opfsRemaining.delete(name);
      },
    };

    const idbRemaining = new Set(['bi-duckdb-cache', 'bi-offline-slices', 'bi-blocked-db', 'bi-hung-db']);
    const indexedDb: IndexedDbAdapter = {
      databases: async () => [
        { name: 'bi-duckdb-cache' },
        { name: 'bi-blocked-db' },
        { name: 'bi-hung-db' },
      ],
      deleteDatabase: (name) => {
        const req = {
          onsuccess: null as ((event?: unknown) => void) | null,
          onerror: null as ((event?: unknown) => void) | null,
          onblocked: null as ((event?: unknown) => void) | null,
        };
        queueMicrotask(() => {
          if (name === 'bi-duckdb-cache') {
            idbRemaining.delete(name);
            req.onsuccess?.({});
          } else if (name === 'bi-offline-slices') {
            idbRemaining.delete(name);
            req.onerror?.({});
          } else if (name === 'bi-blocked-db') {
            idbRemaining.delete(name);
            req.onblocked?.({});
          }
        });
        return req;
      },
    };

    await purgeLocalAuthAndDataCaches('bi-app', {
      storage: localStorageStub,
      sessionStorage: sessionStorageStub,
      cacheStorage,
      getOpfsDirectory: async () => opfsDir,
      indexedDb,
      knownIndexedDbNames: ['bi-offline-slices'],
      indexedDbTimeoutMs: 10,
    });

    assert.deepEqual(localStorageStub.snapshot(), {
      'bi-app:locale': 'zh',
      'bi-app:theme': 'dark',
      'bi-app:appearance-v3': '{"appearance":"dark"}',
      'bi-app:accent': 'blue',
      'other:key': 'preserve-unrelated',
    });
    assert.deepEqual(sessionStorageStub.snapshot(), {
      'other:sess': 'preserve-session',
    });
    assert.equal(cachesRemaining.size, 0);
    assert.equal(opfsRemaining.size, 0);
    assert.deepEqual(Array.from(idbRemaining), ['bi-hung-db']);
  });

  test('[intent: purgeLocalAuthAndDataCaches supports OPFS entries() fallback and stays resilient when individual adapters fail]', async () => {
    const localStorageStub = new MemoryStorage({
      'bi-app:locale': 'en',
      'bi-app:sensitive': 'rows',
    });
    const opfsRemaining = new Set(['slice-a.parquet', 'slice-b.parquet']);
    const opfsDirViaEntries: OpfsDirectoryAdapter = {
      async *entries() {
        for (const name of opfsRemaining) {
          yield [name, { kind: 'file' }];
        }
      },
      removeEntry: async (name) => {
        if (name === 'slice-a.parquet') {
          throw new Error('locked');
        }
        opfsRemaining.delete(name);
      },
    };

    await purgeLocalAuthAndDataCaches('bi-app', {
      storage: localStorageStub,
      sessionStorage: new MemoryStorage(),
      cacheStorage: {
        keys: async () => {
          throw new Error('caches disabled');
        },
        delete: async () => false,
      },
      getOpfsDirectory: async () => opfsDirViaEntries,
      indexedDb: {
        databases: async () => {
          throw new Error('databases() unsupported');
        },
        deleteDatabase: () => {
          throw new Error('deleteDatabase blocked');
        },
      },
      knownIndexedDbNames: ['fallback-db'],
      clearCaches: () => {
        throw new Error('clearCaches failed');
      },
    });

    assert.deepEqual(localStorageStub.snapshot(), { 'bi-app:locale': 'en' });
    assert.deepEqual(Array.from(opfsRemaining), ['slice-a.parquet']);
  });

  test('[intent: purgeLocalAuthAndDataCaches property test removes arbitrary sensitive keys, enforces clearCaches-before-storage ordering, passes recursive OPFS delete, and handles all IDB settle paths]', async () => {
    let state = 0x9e3779b9;
    const nextInt = (maxExclusive: number): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % maxExclusive;
    };
    const keyAlphabet = 'abcdefghijklmnopqrstuvwxyz0123456789-_.';
    const nextKeyToken = (minLen: number, maxLen: number): string => {
      const len = minLen + nextInt(maxLen - minLen + 1);
      let out = '';
      for (let i = 0; i < len; i += 1) {
        out += keyAlphabet[nextInt(keyAlphabet.length)]!;
      }
      return out;
    };

    const preservedPool = ['locale', 'theme', 'appearance-v3', 'accent'] as const;
    const preservedSet = new Set<string>(preservedPool);

    for (let trial = 0; trial < 35; trial += 1) {
      const localInit: Record<string, string> = {};
      const expectedLocal: Record<string, string> = {};
      const sessionInit: Record<string, string> = {};
      const expectedSession: Record<string, string> = {};

      for (const k of preservedPool) {
        if (nextInt(2) === 0) {
          const val = `val-${trial}-${k}`;
          localInit[`cw:${k}`] = val;
          expectedLocal[`cw:${k}`] = val;
        }
      }

      const sensitiveCount = 1 + nextInt(6);
      for (let i = 0; i < sensitiveCount; i += 1) {
        let token = nextKeyToken(3, 14);
        if (preservedSet.has(token)) {
          token = `sensitive-${token}`;
        }
        localInit[`cw:${token}`] = `secret-${trial}-${i}`;
        if (nextInt(2) === 0) {
          sessionInit[`cw:${token}`] = `sess-${trial}-${i}`;
        }
      }
      const unrelatedToken = nextKeyToken(3, 10);
      localInit[`other-app:${unrelatedToken}`] = 'keep-local';
      expectedLocal[`other-app:${unrelatedToken}`] = 'keep-local';
      sessionInit[`other-app:${unrelatedToken}`] = 'keep-session';
      expectedSession[`other-app:${unrelatedToken}`] = 'keep-session';

      const localStorageStub = new MemoryStorage(localInit);
      const sessionStorageStub = new MemoryStorage(sessionInit);

      const cacheSet = new Set<string>();
      const opfsEntries = new Map<string, string[]>();
      const idbEnumerated = new Set<string>();
      const idbKnownOnly = new Set<string>();
      const nItems = 1 + nextInt(4);
      for (let i = 0; i < nItems; i += 1) {
        cacheSet.add(`cache-${trial}-${i}`);
        const opfsName = `dir-${trial}-${i}`;
        opfsEntries.set(opfsName, [`nested-${i}.parquet`, `sub-${i}/chunk.bin`]);
        if (i % 2 === 0) {
          idbEnumerated.add(`idb-enum-${trial}-${i}`);
        } else {
          idbKnownOnly.add(`idb-known-${trial}-${i}`);
        }
      }

      const events: string[] = [];
      let clearCachesFinished = false;
      const recursiveFlags: boolean[] = [];
      const allIdbSet = new Set<string>([...idbEnumerated, ...idbKnownOnly]);
      const supportsDatabasesApi = trial % 3 !== 0;
      const settleModes = ['onsuccess', 'onerror', 'onblocked', 'timeout'] as const;

      await purgeLocalAuthAndDataCaches('cw', {
        storage: localStorageStub,
        sessionStorage: sessionStorageStub,
        clearCaches: async () => {
          events.push('clearCaches:start');
          await Promise.resolve();
          clearCachesFinished = true;
          events.push('clearCaches:end');
        },
        cacheStorage: {
          keys: () => Array.from(cacheSet),
          delete: (name) => {
            assert.equal(clearCachesFinished, true, 'clearCaches must finish before cacheStorage delete');
            return cacheSet.delete(name);
          },
        },
        getOpfsDirectory: async () => ({
          keys: () => opfsEntries.keys(),
          removeEntry: (name, opts) => {
            assert.equal(clearCachesFinished, true, 'clearCaches must finish before OPFS removeEntry');
            recursiveFlags.push(Boolean(opts?.recursive));
            assert.equal(opts?.recursive, true, 'OPFS removeEntry must specify recursive: true');
            opfsEntries.delete(name);
          },
        }),
        indexedDb: {
          ...(supportsDatabasesApi
            ? {
                databases: async () => Array.from(idbEnumerated, (name) => ({ name })),
              }
            : {}),
          deleteDatabase: (name) => {
            assert.equal(clearCachesFinished, true, 'clearCaches must finish before IndexedDB deleteDatabase');
            events.push(`idb:${name}`);
            const mode = settleModes[(trial + name.length) % settleModes.length]!;
            const req = {
              onsuccess: null as (() => void) | null,
              onerror: null as (() => void) | null,
              onblocked: null as (() => void) | null,
            };
            queueMicrotask(() => {
              allIdbSet.delete(name);
              if (mode === 'onsuccess') req.onsuccess?.();
              else if (mode === 'onerror') req.onerror?.();
              else if (mode === 'onblocked') req.onblocked?.();
            });
            return req;
          },
        },
        knownIndexedDbNames: Array.from(idbKnownOnly),
        indexedDbTimeoutMs: 5,
      });

      assert.equal(events[0], 'clearCaches:start');
      assert.equal(events[1], 'clearCaches:end');
      assert.deepEqual(localStorageStub.snapshot(), expectedLocal);
      assert.deepEqual(sessionStorageStub.snapshot(), expectedSession);
      assert.equal(cacheSet.size, 0);
      assert.equal(opfsEntries.size, 0);
      assert.equal(recursiveFlags.length, nItems);
      assert.ok(recursiveFlags.every(Boolean));
      for (const knownName of idbKnownOnly) {
        assert.equal(allIdbSet.has(knownName), false);
      }
      if (supportsDatabasesApi) {
        assert.equal(allIdbSet.size, 0);
      }
    }
  });
});
