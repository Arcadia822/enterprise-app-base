import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { ApiDomainExtension, ColumnWhitelist } from '@local-bi/contracts';
import {
  InMemoryOrgDirectoryStore,
  createFeishuIdentityProvider,
  createPlatformServer,
  hashOAuthBindToken,
  InMemoryControlPlaneStore,
  resolveAuthConfigFromEnv,
} from '../src/index.ts';

const TEST_SECRET = 'cbi-oauth-callback-perf-test-secret-32b';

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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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

async function waitForCondition(
  condition: () => boolean,
  timeoutMs = 1500,
  intervalMs = 10,
): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
}

function createBaseFeishuFetch(options?: {
  readonly contactUser?: Record<string, unknown>;
  readonly deptById?: Readonly<Record<string, { readonly name?: string; readonly parent?: string }>>;
  readonly userInfo?: Record<string, unknown>;
  readonly onRequest?: (pathname: string) => void;
  readonly tokenHandler?: () => Promise<Response>;
  readonly userInfoHandler?: () => Promise<Response>;
  readonly contactHandler?: () => Promise<Response>;
}): typeof fetch {
  return async (input, init) => {
    const parsed = new URL(typeof input === 'string' ? input : input.toString());
    options?.onRequest?.(parsed.pathname);
    if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
      if (options?.tokenHandler) {
        return await options.tokenHandler();
      }
      return jsonResponse({ code: 0, access_token: 'u_at_perf_test', expires_in: 3600 });
    }
    if (parsed.pathname === '/open-apis/authen/v1/user_info') {
      if (options?.userInfoHandler) {
        return await options.userInfoHandler();
      }
      return jsonResponse({
        code: 0,
        data: options?.userInfo ?? { union_id: 'on_perf_1', open_id: 'ou_perf_1', name: 'Perf User' },
      });
    }
    if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return jsonResponse({ code: 0, tenant_access_token: 't_perf', expire: 7200 });
    }
    if (parsed.pathname.startsWith('/open-apis/contact/v3/users/find_by_department')) {
      return jsonResponse({ code: 0, data: { has_more: false, items: [] } });
    }
    if (parsed.pathname.startsWith('/open-apis/contact/v3/users/')) {
      if (options?.contactHandler) {
        return await options.contactHandler();
      }
      return jsonResponse({
        code: 0,
        data: {
          user: options?.contactUser ?? {
            union_id: 'on_perf_1',
            open_id: 'ou_perf_1',
            user_id: 'u_perf_1',
            department_ids: ['od_l3'],
          },
        },
      });
    }
    if (parsed.pathname.endsWith('/children')) {
      const id = decodeURIComponent(
        parsed.pathname.slice(
          '/open-apis/contact/v3/departments/'.length,
          -'/children'.length,
        ),
      );
      if (id === '0') {
        return jsonResponse({
          code: 0,
          data: {
            has_more: false,
            items: [{ open_department_id: 'od_l1', name: 'Engineering' }],
          },
        });
      }
      return jsonResponse({ code: 0, data: { has_more: false, items: [] } });
    }
    if (parsed.pathname.startsWith('/open-apis/contact/v3/departments/')) {
      const id = decodeURIComponent(
        parsed.pathname.slice('/open-apis/contact/v3/departments/'.length),
      );
      const dept =
        options?.deptById?.[id] ??
        (id === 'od_l3' ? { name: 'Team L3', parent: 'od_l2' } : undefined) ??
        (id === 'od_l2' ? { name: 'Division L2', parent: '0' } : undefined) ??
        (id === 'od_l1' ? { name: 'Engineering', parent: '0' } : undefined);
      if (!dept) {
        return jsonResponse({ code: 404 }, 404);
      }
      return jsonResponse({
        code: 0,
        data: {
          department: {
            open_department_id: id,
            parent_department_id: dept.parent ?? '0',
            name: dept.name,
          },
        },
      });
    }
    throw new Error(`Unexpected Feishu URL in test: ${parsed.pathname} (${init?.method ?? 'GET'})`);
  };
}

async function withFeishuServer(
  options: {
    readonly providerConfig?: Partial<Parameters<typeof createFeishuIdentityProvider>[0]>;
    readonly fetchImpl?: typeof fetch;
    readonly orgStore?: InMemoryOrgDirectoryStore;
    readonly controlPlane?: InMemoryControlPlaneStore;
    readonly nowMs?: () => number;
  },
  fn: (
    baseUrl: string,
    context: { readonly controlPlane: InMemoryControlPlaneStore },
  ) => Promise<void>,
): Promise<void> {
  const controlPlane = options.controlPlane ?? new InMemoryControlPlaneStore();
  const config = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'feishu',
    FEISHU_APP_ID: 'cli_perf_app',
    FEISHU_APP_SECRET: 'sec_perf_app',
    FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
    AUTH_SESSION_SECRET: TEST_SECRET,
    COOKIE_SECURE: 'false',
    AUTH_ALLOWED_ORIGINS: 'http://127.0.0.1:3000',
  });
  const provider = createFeishuIdentityProvider({
    appId: config.feishu!.appId,
    appSecret: config.feishu!.appSecret,
    redirectUri: config.feishu!.redirectUri,
    fetchImpl: options.fetchImpl ?? createBaseFeishuFetch(),
    ...options.providerConfig,
  });
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi-oauth-perf-'));
  const server = createPlatformServer({
    domainExtension: SAMPLE_EXTENSION,
    lakeRoot,
    auth: {
      config,
      provider,
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    },
    controlPlane: { store: controlPlane },
    ...(options.orgStore ? { orgSync: { store: options.orgStore } } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
    throw new Error('Expected TCP server');
  }
  try {
    await fn(`http://127.0.0.1:${addr.port}`, { controlPlane });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

describe('Feishu OAuth callback hot-path performance', () => {
  test('login never synchronously crawls the org tree when contact/dept/email are missing', async () => {
    let orgChildrenCalls = 0;
    let orgMemberCalls = 0;
    const deptGetCalls: string[] = [];
    const baseFetch = createBaseFeishuFetch({
      onRequest: (pathname) => {
        if (pathname.endsWith('/children')) {
          orgChildrenCalls += 1;
        }
        if (pathname.startsWith('/open-apis/contact/v3/users/find_by_department')) {
          orgMemberCalls += 1;
        }
        if (
          pathname.startsWith('/open-apis/contact/v3/departments/') &&
          !pathname.endsWith('/children')
        ) {
          deptGetCalls.push(pathname);
        }
      },
    });
    const provider = createFeishuIdentityProvider({
      appId: 'cli_perf_hot',
      appSecret: 'sec_perf_hot',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: baseFetch,
      orgTreeBackgroundPrewarm: false,
    });
    const stages: Record<string, number> = {};
    const result = await provider.exchangeAuthCodeForSession(
      'code_perf',
      'http://localhost:3000/api/auth/feishu/callback',
      undefined,
      { timing: { record: (stage, durationMs) => (stages[stage] = durationMs) } },
    );
    assert.equal(orgChildrenCalls, 0);
    assert.equal(orgMemberCalls, 0);
    assert.deepEqual(deptGetCalls, [
      '/open-apis/contact/v3/departments/od_l3',
      '/open-apis/contact/v3/departments/od_l2',
    ]);
    assert.equal(result.user.departmentId, 'feishu_dept:od_l3');
    assert.equal(result.user.departmentName, 'Team L3');
    assert.equal(result.user.email, undefined);
    assert.deepEqual(result.user.roles, ['platform_user']);
    assert.ok(typeof stages.feishu_token_exchange === 'number');
    assert.ok(typeof stages.feishu_user_info === 'number');
    assert.ok(typeof stages.feishu_contact_enrichment === 'number');
    assert.equal(stages.feishu_warm_org_tree_lookup, undefined);

    // Runtime-level degradation: when Contact v3 misses email/department, the shared
    // control-plane org snapshot (orgStore) still supplies identity fields without a crawl.
    const orgStore = new InMemoryOrgDirectoryStore();
    orgStore.upsertUser({
      userId: 'feishu:on_perf_1',
      displayName: 'Perf User',
      primaryDeptId: 'feishu_dept:od_snapshot',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_snapshot'],
      deptIds: ['feishu_dept:od_snapshot'],
      status: 'active',
      externalProvider: 'feishu',
      externalSubjectId: 'on_perf_1',
      attributes: { email: 'snapshot@example.com' },
      roles: ['platform_user'],
      permVersion: 1,
      isSynthetic: false,
      lastEventTs: 1,
      lastEventId: 'evt_on_perf_1',
    });
    await withFeishuServer(
      {
        fetchImpl: baseFetch,
        orgStore,
        providerConfig: { orgTreeBackgroundPrewarm: false },
      },
      async (baseUrl) => {
        const loginRes = await fetch(`${baseUrl}/api/auth/feishu/login?returnTo=/`, {
          redirect: 'manual',
        });
        const state = new URL(loginRes.headers.get('location') ?? '').searchParams.get('state') ?? '';
        const txCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_oauth_tx');
        const cbRes = await fetch(
          `${baseUrl}/api/auth/feishu/callback?code=c1&state=${encodeURIComponent(state)}`,
          { redirect: 'manual', headers: { cookie: txCookie } },
        );
        assert.equal(cbRes.status, 302);
        const sidCookie = extractCookiePair(cbRes.headers.getSetCookie(), 'bi_sid');
        const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
          headers: { cookie: sidCookie },
        });
        assert.equal(sessionRes.status, 200);
        const body = (await sessionRes.json()) as {
          user: { departmentId: string; email?: string };
        };
        assert.equal(body.user.departmentId, 'feishu_dept:od_snapshot');
        assert.equal(body.user.email, 'snapshot@example.com');
        assert.equal(orgChildrenCalls, 0);
        assert.equal(orgMemberCalls, 0);
      },
    );
  });

  test('contact enrichment is time-bounded and critical upstream timeouts fail closed', async () => {
    let hangingResolve: ((response: Response) => void) | undefined;
    const hangingPromise = new Promise<Response>((resolve) => {
      hangingResolve = resolve;
    });
    const provider = createFeishuIdentityProvider({
      appId: 'cli_perf_timeout',
      appSecret: 'sec_perf_timeout',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      contactEnrichmentTimeoutMs: 60,
      httpTimeoutMs: 400,
      orgTreeBackgroundPrewarm: false,
      fetchImpl: createBaseFeishuFetch({
        contactHandler: () => hangingPromise,
      }),
    });
    const startedAt = Date.now();
    const result = await provider.exchangeAuthCodeForSession(
      'code_timeout',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    const elapsedMs = Date.now() - startedAt;
    hangingResolve?.(jsonResponse({ code: 0, data: {} }));
    assert.ok(elapsedMs < 350, `Expected bounded contact enrichment, got ${elapsedMs}ms`);
    assert.equal(result.user.departmentId, 'dept_root');
    assert.equal(result.user.email, undefined);
    assert.equal(result.user.displayName, 'Perf User');

    const tokenProvider = createFeishuIdentityProvider({
      appId: 'cli_perf_token_timeout',
      appSecret: 'sec_perf_token_timeout',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      httpTimeoutMs: 60,
      orgTreeBackgroundPrewarm: false,
      fetchImpl: createBaseFeishuFetch({
        tokenHandler: () => new Promise<Response>(() => {}),
      }),
    });
    const tokenStartedAt = Date.now();
    await assert.rejects(
      () =>
        tokenProvider.exchangeAuthCodeForSession(
          'code_token_timeout',
          'http://localhost:3000/api/auth/feishu/callback',
        ),
      /timed out/i,
    );
    assert.ok(Date.now() - tokenStartedAt < 350);

    const userInfoProvider = createFeishuIdentityProvider({
      appId: 'cli_perf_userinfo_timeout',
      appSecret: 'sec_perf_userinfo_timeout',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      httpTimeoutMs: 60,
      orgTreeBackgroundPrewarm: false,
      fetchImpl: createBaseFeishuFetch({
        userInfoHandler: () => new Promise<Response>(() => {}),
      }),
    });
    const userInfoStartedAt = Date.now();
    await assert.rejects(
      () =>
        userInfoProvider.exchangeAuthCodeForSession(
          'code_userinfo_timeout',
          'http://localhost:3000/api/auth/feishu/callback',
        ),
      /timed out/i,
    );
    assert.ok(Date.now() - userInfoStartedAt < 350);

    const stalledBodyProvider = createFeishuIdentityProvider({
      appId: 'cli_perf_body_timeout',
      appSecret: 'sec_perf_body_timeout',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      httpTimeoutMs: 60,
      orgTreeBackgroundPrewarm: false,
      fetchImpl: createBaseFeishuFetch({
        tokenHandler: () =>
          Promise.resolve(
            new Response(
              new ReadableStream({
                start() {
                  // Headers sent, body never completes.
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          ),
      }),
    });
    const stalledBodyStartedAt = Date.now();
    await assert.rejects(
      () =>
        stalledBodyProvider.exchangeAuthCodeForSession(
          'code_body_timeout',
          'http://localhost:3000/api/auth/feishu/callback',
        ),
      /timed out/i,
    );
    assert.ok(Date.now() - stalledBodyStartedAt < 350);

    let resolveTenant: ((response: Response) => void) | undefined;
    const tenantProvider = createFeishuIdentityProvider({
      appId: 'cli_perf_tenant_budget',
      appSecret: 'sec_perf_tenant_budget',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      contactEnrichmentTimeoutMs: 60,
      httpTimeoutMs: 400,
      orgTreeBackgroundPrewarm: false,
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return jsonResponse({ code: 0, access_token: 'u_at_tenant_budget', expires_in: 3600 });
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return jsonResponse({
            code: 0,
            data: { union_id: 'on_tenant_budget', name: 'Tenant Budget' },
          });
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return await new Promise<Response>((resolve) => {
            resolveTenant = resolve;
          });
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });
    const tenantBudgetStartedAt = Date.now();
    const tenantBudgetResult = await tenantProvider.exchangeAuthCodeForSession(
      'code_tenant_budget',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    const tenantBudgetElapsed = Date.now() - tenantBudgetStartedAt;
    resolveTenant?.(jsonResponse({ code: 0, tenant_access_token: 't_late', expire: 7200 }));
    assert.ok(
      tenantBudgetElapsed < 350,
      `Contact budget must include tenant-token wait, got ${tenantBudgetElapsed}ms`,
    );
    assert.equal(tenantBudgetResult.user.departmentId, 'dept_root');
    assert.equal(tenantBudgetResult.user.displayName, 'Tenant Budget');
  });

  test('tenant token fetch overlaps user_info instead of serializing after it', async () => {
    let tenantStartedResolve!: () => void;
    const tenantStarted = new Promise<void>((resolve) => {
      tenantStartedResolve = resolve;
    });
    let tokenRequested = false;
    let userInfoSawTenantInFlight = false;
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
        return jsonResponse({ code: 0, access_token: 'u_at_overlap', expires_in: 3600 });
      }
      if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        tokenRequested = true;
        tenantStartedResolve();
        return jsonResponse({ code: 0, tenant_access_token: 't_overlap', expire: 7200 });
      }
      if (parsed.pathname === '/open-apis/authen/v1/user_info') {
        await Promise.race([
          tenantStarted,
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error('user_info waited on serial tenant token')), 300),
          ),
        ]);
        userInfoSawTenantInFlight = tokenRequested;
        return jsonResponse({
          code: 0,
          data: { union_id: 'on_overlap', open_id: 'ou_overlap', name: 'Overlap', email: 'o@example.com' },
        });
      }
      if (parsed.pathname.startsWith('/open-apis/contact/v3/users/')) {
        return jsonResponse({
          code: 0,
          data: {
            user: {
              union_id: 'on_overlap',
              open_id: 'ou_overlap',
              email: 'o@example.com',
              department_ids: ['od_l3'],
            },
          },
        });
      }
      if (parsed.pathname.endsWith('/children')) {
        return jsonResponse({ code: 0, data: { has_more: false, items: [] } });
      }
      if (parsed.pathname.startsWith('/open-apis/contact/v3/departments/')) {
        return jsonResponse({
          code: 0,
          data: { department: { open_department_id: 'od_l3', parent_department_id: '0', name: 'Team' } },
        });
      }
      throw new Error(`Unexpected URL: ${parsed.pathname}`);
    };
    const provider = createFeishuIdentityProvider({
      appId: 'cli_perf_overlap',
      appSecret: 'sec_perf_overlap',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl,
      orgTreeBackgroundPrewarm: false,
    });
    const result = await provider.exchangeAuthCodeForSession(
      'code_overlap',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(userInfoSawTenantInFlight, true);
    assert.equal(result.user.email, 'o@example.com');
  });

  test('department chain cache avoids repeated department GETs across logins', async () => {
    let deptGetCalls = 0;
    const baseFetch = createBaseFeishuFetch({
      onRequest: (pathname) => {
        if (
          pathname.startsWith('/open-apis/contact/v3/departments/') &&
          !pathname.endsWith('/children')
        ) {
          deptGetCalls += 1;
        }
      },
    });
    const provider = createFeishuIdentityProvider({
      appId: 'cli_perf_dept_cache',
      appSecret: 'sec_perf_dept_cache',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: baseFetch,
      departmentCacheTtlMs: 60_000,
      orgTreeBackgroundPrewarm: false,
    });
    const first = await provider.exchangeAuthCodeForSession(
      'code_cache_1',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(deptGetCalls, 2);
    const second = await provider.exchangeAuthCodeForSession(
      'code_cache_2',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(deptGetCalls, 2);
    assert.equal(first.user.departmentId, 'feishu_dept:od_l3');
    assert.equal(second.user.departmentId, 'feishu_dept:od_l3');
  });

  test('cold org tree is warmed in the background after login without blocking the exchange', async () => {
    let releaseRoot!: () => void;
    const rootGate = new Promise<void>((resolve) => {
      releaseRoot = resolve;
    });
    let rootEnteredResolve!: () => void;
    const rootEntered = new Promise<void>((resolve) => {
      rootEnteredResolve = resolve;
    });
    let orgChildrenCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
        return jsonResponse({ code: 0, access_token: 'u_at_prewarm', expires_in: 3600 });
      }
      if (parsed.pathname === '/open-apis/authen/v1/user_info') {
        return jsonResponse({
          code: 0,
          data: { union_id: 'on_prewarm', open_id: 'ou_prewarm', name: 'Prewarm', email: 'p@example.com' },
        });
      }
      if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return jsonResponse({ code: 0, tenant_access_token: 't_prewarm', expire: 7200 });
      }
      if (parsed.pathname.startsWith('/open-apis/contact/v3/users/')) {
        if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
          const deptId = parsed.searchParams.get('department_id');
          return jsonResponse({
            code: 0,
            data: {
              has_more: false,
              items:
                deptId === 'od_l1'
                  ? [
                      {
                        union_id: 'on_prewarm',
                        open_id: 'ou_prewarm',
                        name: 'Prewarm',
                        email: 'p@example.com',
                      },
                    ]
                  : [],
            },
          });
        }
        return jsonResponse({
          code: 0,
          data: {
            user: {
              union_id: 'on_prewarm',
              open_id: 'ou_prewarm',
              email: 'p@example.com',
              department_ids: ['od_l1'],
            },
          },
        });
      }
      if (parsed.pathname.endsWith('/children')) {
        orgChildrenCalls += 1;
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          rootEnteredResolve();
          await rootGate;
          return jsonResponse({
            code: 0,
            data: {
              has_more: false,
              items: [{ open_department_id: 'od_l1', name: 'Engineering' }],
            },
          });
        }
        return jsonResponse({ code: 0, data: { has_more: false, items: [] } });
      }
      if (parsed.pathname.startsWith('/open-apis/contact/v3/departments/')) {
        return jsonResponse({
          code: 0,
          data: { department: { open_department_id: 'od_l1', parent_department_id: '0', name: 'Engineering' } },
        });
      }
      throw new Error(`Unexpected URL: ${parsed.pathname}`);
    };
    const provider = createFeishuIdentityProvider({
      appId: 'cli_perf_prewarm',
      appSecret: 'sec_perf_prewarm',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl,
      orgTreeCacheTtlMs: 60_000,
      orgTreeBackgroundPrewarm: true,
    });
    const exchange = await provider.exchangeAuthCodeForSession(
      'code_prewarm',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(exchange.user.email, 'p@example.com');
    assert.equal(orgChildrenCalls, 0);
    await Promise.race([
      rootEntered,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('Background org-tree prewarm never started')), 1000),
      ),
    ]);
    releaseRoot();
    await waitForCondition(() => orgChildrenCalls >= 2, 1500);
    const index = await provider.getOrgTreeMemberIndex!();
    assert.equal(index.get('ou_prewarm')?.primaryDeptId, 'feishu_dept:od_l1');
    const callsAfterWarm = orgChildrenCalls;
    await provider.getOrgTreeMemberIndex!();
    assert.equal(orgChildrenCalls, callsAfterWarm);
  });

  test('duplicate callback coalesces, replays success, and handles repeated clicks friendly for browsers', async () => {
    let tokenCalls = 0;
    let releaseToken!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      releaseToken = resolve;
    });
    let tokenEnteredResolve!: () => void;
    const tokenEntered = new Promise<void>((resolve) => {
      tokenEnteredResolve = resolve;
    });
    const upstreamAccessToken = 'u_at_secret_perf_route';
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
        tokenCalls += 1;
        tokenEnteredResolve();
        await tokenGate;
        return jsonResponse({
          code: 0,
          access_token: upstreamAccessToken,
          refresh_token: 'u_rt_secret_perf_route',
          expires_in: 3600,
        });
      }
      if (parsed.pathname === '/open-apis/authen/v1/user_info') {
        return jsonResponse({
          code: 0,
          data: { union_id: 'on_perf_route', open_id: 'ou_perf_route', name: 'Route User', email: 'route@example.com' },
        });
      }
      if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return jsonResponse({ code: 0, tenant_access_token: 't_route', expire: 7200 });
      }
      if (parsed.pathname.startsWith('/open-apis/contact/v3/users/find_by_department')) {
        return jsonResponse({ code: 0, data: { has_more: false, items: [] } });
      }
      if (parsed.pathname.startsWith('/open-apis/contact/v3/users/')) {
        return jsonResponse({
          code: 0,
          data: {
            user: {
              union_id: 'on_perf_route',
              open_id: 'ou_perf_route',
              email: 'route@example.com',
              department_ids: ['od_l1'],
            },
          },
        });
      }
      if (parsed.pathname.endsWith('/children')) {
        return jsonResponse({ code: 0, data: { has_more: false, items: [] } });
      }
      if (parsed.pathname.startsWith('/open-apis/contact/v3/departments/')) {
        return jsonResponse({
          code: 0,
          data: { department: { open_department_id: 'od_l1', parent_department_id: '0', name: 'Engineering' } },
        });
      }
      throw new Error(`Unexpected URL: ${parsed.pathname}`);
    };
    await withFeishuServer(
      { fetchImpl, providerConfig: { orgTreeBackgroundPrewarm: false } },
      async (baseUrl, { controlPlane }) => {
        const loginRes = await fetch(`${baseUrl}/api/auth/feishu/login?returnTo=/views/summary`, {
          redirect: 'manual',
        });
        assert.equal(loginRes.status, 302);
        const state = new URL(loginRes.headers.get('location') ?? '').searchParams.get('state') ?? '';
        const txCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_oauth_tx');
        const callbackUrl = `${baseUrl}/api/auth/feishu/callback?code=route_code&state=${encodeURIComponent(state)}`;
        const capturedLogs: string[] = [];
        const originalInfo = console.info;
        console.info = (...args: unknown[]) => {
          capturedLogs.push(args.map((arg) => String(arg)).join(' '));
        };
        try {
          const firstPromise = fetch(callbackUrl, {
            redirect: 'manual',
            headers: { cookie: txCookie, accept: 'text/html' },
          });
          await tokenEntered;
          const secondPromise = fetch(callbackUrl, {
            redirect: 'manual',
            headers: { cookie: txCookie, accept: 'text/html' },
          });
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
          releaseToken();
          const [first, second] = await Promise.all([firstPromise, secondPromise]);
          assert.equal(first.status, 302);
          assert.equal(second.status, 302);
          assert.equal(first.headers.get('location'), '/views/summary');
          assert.equal(second.headers.get('location'), '/views/summary');
          const firstSid = extractCookiePair(first.headers.getSetCookie(), 'bi_sid');
          const secondSid = extractCookiePair(second.headers.getSetCookie(), 'bi_sid');
          assert.equal(firstSid, secondSid);
          assert.equal(tokenCalls, 1);
          const serverTiming = first.headers.get('server-timing') ?? '';
          assert.match(serverTiming, /total;dur=/);
          assert.match(serverTiming, /feishu_token_exchange;dur=/);
          assert.match(serverTiming, /identity_exchange;dur=/);

          const timingLogs = capturedLogs
            .map((line) => {
              try {
                return JSON.parse(line) as Record<string, unknown>;
              } catch {
                return null;
              }
            })
            .filter((entry): entry is Record<string, unknown> =>
              Boolean(entry && entry.event === 'auth_callback_timing'),
            );
          assert.equal(timingLogs.length, 1);
          const timingLog = timingLogs[0]!;
          assert.equal(timingLog.provider, 'feishu');
          assert.equal(timingLog.outcome, 'success');
          const stagesMs = timingLog.stagesMs as Record<string, number>;
          assert.ok(typeof stagesMs.feishu_token_exchange === 'number');
          assert.ok(typeof stagesMs.total !== 'number');
          const serializedLog = JSON.stringify(timingLog);
          assert.equal(serializedLog.includes(upstreamAccessToken), false);
          assert.equal(serializedLog.includes('sec_perf_app'), false);
          assert.equal(serializedLog.includes('route_code'), false);
          assert.equal(serializedLog.includes(state), false);

          // Sequential replay within the replay window returns the same completed response.
          const replay = await fetch(callbackUrl, {
            redirect: 'manual',
            headers: { cookie: txCookie, accept: 'text/html' },
          });
          assert.equal(replay.status, 302);
          assert.equal(replay.headers.get('location'), '/views/summary');
          assert.equal(extractCookiePair(replay.headers.getSetCookie(), 'bi_sid'), firstSid);
          assert.equal(tokenCalls, 1);

          // Wrong bind cookie never replays or creates a session.
          const wrongCookieApi = await fetch(callbackUrl, {
            redirect: 'manual',
            headers: { cookie: 'bi_oauth_tx=wrong_bind_token' },
          });
          assert.equal(wrongCookieApi.status, 400);
          assert.equal(
            ((await wrongCookieApi.json()) as { code: string }).code,
            'INVALID_OAUTH_STATE',
          );
          const wrongCookieBrowser = await fetch(callbackUrl, {
            redirect: 'manual',
            headers: { cookie: 'bi_oauth_tx=wrong_bind_token', accept: 'text/html' },
          });
          assert.equal(wrongCookieBrowser.status, 302);
          assert.equal(
            wrongCookieBrowser.headers.get('location'),
            'http://localhost:3000/login?auth_error=login_incomplete',
          );

          // A repeated click after a valid login lands the browser in the workspace, not on a raw error.
          const repeatedWithSession = await fetch(
            `${baseUrl}/api/auth/feishu/callback?code=replayed&state=already_consumed`,
            {
              redirect: 'manual',
              headers: {
                cookie: `${txCookie}; ${firstSid}`,
                accept: 'text/html',
              },
            },
          );
          assert.equal(repeatedWithSession.status, 302);
          assert.equal(repeatedWithSession.headers.get('location'), 'http://localhost:3000/');

          const sessions = await controlPlane.listActiveSessions();
          const userSessions = sessions.filter((s) => s.user.userId === 'feishu:on_perf_route');
          assert.equal(userSessions.length, 1);
        } finally {
          console.info = originalInfo;
        }
      },
    );
  });

  test('background prewarm does not cache a partially failed org tree for the full TTL', async () => {
    let memberFail = true;
    let memberGateEnteredResolve!: () => void;
    const memberGateEntered = new Promise<void>((resolve) => {
      memberGateEnteredResolve = resolve;
    });
    let releaseMemberGate!: () => void;
    const memberGate = new Promise<void>((resolve) => {
      releaseMemberGate = resolve;
    });
    let memberCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
        return jsonResponse({ code: 0, access_token: 'u_at_partial', expires_in: 3600 });
      }
      if (parsed.pathname === '/open-apis/authen/v1/user_info') {
        return jsonResponse({
          code: 0,
          data: { union_id: 'on_partial', open_id: 'ou_partial', name: 'Partial', email: 'partial@example.com' },
        });
      }
      if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return jsonResponse({ code: 0, tenant_access_token: 't_partial', expire: 7200 });
      }
      if (parsed.pathname.startsWith('/open-apis/contact/v3/users/find_by_department')) {
        memberCalls += 1;
        if (parsed.searchParams.get('department_id') === 'od_l1') {
          if (memberFail) {
            memberGateEnteredResolve();
            await memberGate;
            return jsonResponse({ code: 500 }, 500);
          }
          return jsonResponse({
            code: 0,
            data: {
              has_more: false,
              items: [{ open_id: 'ou_partial', union_id: 'on_partial', name: 'Partial Member' }],
            },
          });
        }
        return jsonResponse({ code: 0, data: { has_more: false, items: [] } });
      }
      if (parsed.pathname.startsWith('/open-apis/contact/v3/users/')) {
        return jsonResponse({
          code: 0,
          data: {
            user: {
              union_id: 'on_partial',
              open_id: 'ou_partial',
              email: 'partial@example.com',
              department_ids: ['od_l1'],
            },
          },
        });
      }
      if (parsed.pathname.endsWith('/children')) {
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          return jsonResponse({
            code: 0,
            data: { has_more: false, items: [{ open_department_id: 'od_l1', name: 'Engineering' }] },
          });
        }
        return jsonResponse({ code: 0, data: { has_more: false, items: [] } });
      }
      if (parsed.pathname.startsWith('/open-apis/contact/v3/departments/')) {
        return jsonResponse({
          code: 0,
          data: { department: { open_department_id: 'od_l1', parent_department_id: '0', name: 'Engineering' } },
        });
      }
      throw new Error(`Unexpected URL: ${parsed.pathname}`);
    };
    const provider = createFeishuIdentityProvider({
      appId: 'cli_perf_partial',
      appSecret: 'sec_perf_partial',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl,
      orgTreeCacheTtlMs: 60_000,
      orgTreeBackgroundPrewarm: true,
    });
    await provider.exchangeAuthCodeForSession(
      'code_partial',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    await Promise.race([
      memberGateEntered,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('Background org-tree prewarm never reached member fetch')), 1000),
      ),
    ]);
    releaseMemberGate();
    // Join the in-flight background prewarm: partial results must not be cached.
    const partial = await provider.getOrgTreeMemberIndex!();
    assert.equal(partial.has('ou_partial'), false);
    memberFail = false;
    const recovered = await provider.getOrgTreeMemberIndex!();
    assert.equal(memberCalls >= 3, true);
    assert.equal(recovered.get('ou_partial')?.primaryDeptId, 'feishu_dept:od_l1');
  });

  test('replay window expires and OAuth state stays single-use in the control plane', async () => {
    let clockMs = 5_000_000;
    const fetchImpl: typeof fetch = createBaseFeishuFetch({
      contactUser: {
        union_id: 'on_replay_ttl',
        open_id: 'ou_replay_ttl',
        email: 'replay.ttl@example.com',
        department_ids: ['od_l1'],
      },
      userInfo: {
        union_id: 'on_replay_ttl',
        open_id: 'ou_replay_ttl',
        name: 'Replay TTL',
        email: 'replay.ttl@example.com',
      },
    });
    await withFeishuServer(
      {
        fetchImpl,
        providerConfig: { orgTreeBackgroundPrewarm: false },
        nowMs: () => clockMs,
      },
      async (baseUrl, { controlPlane }) => {
        const loginRes = await fetch(`${baseUrl}/api/auth/feishu/login?returnTo=/`, {
          redirect: 'manual',
        });
        const state = new URL(loginRes.headers.get('location') ?? '').searchParams.get('state') ?? '';
        const txCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_oauth_tx');
        const bindToken = txCookie.slice('bi_oauth_tx='.length);
        const callbackUrl = `${baseUrl}/api/auth/feishu/callback?code=ttl_code&state=${encodeURIComponent(state)}`;
        const first = await fetch(callbackUrl, {
          redirect: 'manual',
          headers: { cookie: txCookie, accept: 'text/html' },
        });
        assert.equal(first.status, 302);
        assert.equal(
          await controlPlane.consumeOAuthTransaction(
            state,
            hashOAuthBindToken(bindToken),
            clockMs,
          ),
          null,
        );
        clockMs += 60_001;
        const expiredReplay = await fetch(callbackUrl, {
          redirect: 'manual',
          headers: { cookie: txCookie, accept: 'text/html' },
        });
        assert.equal(expiredReplay.status, 302);
        assert.equal(
          expiredReplay.headers.get('location'),
          'http://localhost:3000/login?auth_error=login_incomplete',
        );
        assert.equal(
          expiredReplay.headers.getSetCookie().some((c) => c.startsWith('bi_sid=') && !c.includes('Max-Age=0')),
          false,
        );
      },
    );
  });
});
