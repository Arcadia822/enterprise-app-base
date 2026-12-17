import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  DEFAULT_FALLBACK_ROLE_ID,
  PLATFORM_ADMIN_ROLE_ID,
  type ApiDomainExtension,
  type AuthFeishuH5LoginResponse,
  type AuthProvidersResponse,
  type AuthSessionResponse,
  type PermissionsPolicyConfig,
} from '@local-bi/contracts';
import {
  BUILTIN_ADMIN_ROLE,
  BUILTIN_DEFAULT_ROLE,
  createDefaultPermissionsConfig,
  createFeishuIdentityProvider,
  createPlatformServer,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  resolveAuthConfigFromEnv,
} from '../src/index.ts';

const TEST_SECRET = 'cbi108-feishu-h5-sso-test-secret-32b!';
const ORIGIN = 'http://127.0.0.1:3000';
const APP_ID = 'cli_cbi108_public_app';
const APP_SECRET = 'sec_cbi108_top_secret_never_leak';

function sha256Hex(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function createTempLake(): string {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi108-lake-'));
  const dataVersion = '2026-12-16-cbi108';
  const baseDir = join(lakeRoot, 'acme', 'lake', `v=${dataVersion}`);
  mkdirSync(join(baseDir, 'ads'), { recursive: true });
  const content = JSON.stringify([{ id: 1, metric: 42 }]);
  writeFileSync(join(baseDir, 'ads', 'summary.json'), content, 'utf8');
  const manifestJson = JSON.stringify({
    domainId: 'acme',
    dataVersion,
    generatedAt: '2026-12-16T00:00:00.000Z',
    isSynthetic: true,
    artifacts: [
      {
        name: 'summary',
        path: 'ads/summary.json',
        format: 'json',
        rowCount: 1,
        byteSize: Buffer.byteLength(content, 'utf8'),
        sha256: sha256Hex(content),
      },
    ],
  });
  writeFileSync(join(baseDir, 'release-manifest.json'), manifestJson, 'utf8');
  writeFileSync(
    join(lakeRoot, 'acme', 'current-pointer.json'),
    JSON.stringify({
      domainId: 'acme',
      activeVersion: dataVersion,
      previousVersion: null,
      manifestPath: `lake/v=${dataVersion}/release-manifest.json`,
      manifestSha256: sha256Hex(manifestJson),
      switchedAt: '2026-12-16T00:00:00.000Z',
      switchedBy: 'cbi108-test',
      isSynthetic: true,
      sourceMode: 'sandbox',
      pointerRevision: 1,
    }),
    'utf8',
  );
  return lakeRoot;
}

const TEST_DOMAIN_EXTENSION: ApiDomainExtension = {
  domainId: 'acme',
  slices: [
    {
      name: 'summary',
      lakeArtifact: 'ads/summary.json',
      wave: 1,
      layer: 'layer1_summary',
      cerbosResource: 'bi_slice',
      cerbosAction: 'read',
      targetKind: 'summary',
      orderBy: ['id'],
    },
  ],
  columnWhitelists: {
    summary: {
      id: { col: 'id', duckdbType: 'DOUBLE' },
      metric: { col: 'metric', duckdbType: 'DOUBLE' },
    },
  },
  drilldownConfig: {
    lakeGlob: 'ads/summary.json',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'id ASC',
  },
  mcpTools: [],
  permissionsCatalog: {
    pages: [
      {
        id: 'overview',
        group: 'overview',
        label: { zh: '总览', en: 'Overview' },
        shortLabel: { zh: '总览', en: 'Overview' },
      },
    ],
    departmentOptions: [],
    dataSources: [],
  },
};

function extractCookiePair(setCookies: readonly string[], name: string): { pair: string; raw: string } {
  for (const h of setCookies) {
    const pair = h.split(';')[0] ?? '';
    if (pair.startsWith(`${name}=`)) {
      return { pair, raw: h };
    }
  }
  throw new Error(`Missing cookie ${name} in ${JSON.stringify(setCookies)}`);
}

interface UpstreamCapture {
  readonly v2Bodies: Record<string, unknown>[];
  readonly oidcBodies: Record<string, unknown>[];
  readonly oidcAuthHeaders: (string | null)[];
  appTokenRequests: number;
  tenantTokenRequests: number;
  userInfoRequests: number;
}

function createFakeFeishuFetch(options: {
  readonly v2Behavior?: (body: Record<string, unknown>) => Response;
  readonly oidcBehavior?: (body: Record<string, unknown>, authHeader: string | null) => Response;
  readonly userInfo?: Record<string, unknown>;
  readonly contactUser?: Record<string, unknown>;
  readonly department?: Record<string, unknown>;
}): { fetchImpl: typeof fetch; capture: UpstreamCapture } {
  const capture: UpstreamCapture = {
    v2Bodies: [],
    oidcBodies: [],
    oidcAuthHeaders: [],
    appTokenRequests: 0,
    tenantTokenRequests: 0,
    userInfoRequests: 0,
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(urlStr);

    if (url.pathname === '/open-apis/authen/v2/oauth/token') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capture.v2Bodies.push(body);
      if (options.v2Behavior) {
        return options.v2Behavior(body);
      }
      return new Response(
        JSON.stringify({
          code: 0,
          access_token: 'u_access_v2_token',
          refresh_token: 'u_refresh_v2_token',
          expires_in: 7200,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.pathname === '/open-apis/auth/v3/app_access_token/internal') {
      capture.appTokenRequests += 1;
      return new Response(
        JSON.stringify({
          code: 0,
          app_access_token: 'app_internal_tok_1',
          expire: 7200,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.pathname === '/open-apis/authen/v1/oidc/access_token') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const headers = new Headers(init?.headers);
      const authHeader = headers.get('authorization');
      capture.oidcBodies.push(body);
      capture.oidcAuthHeaders.push(authHeader);
      if (options.oidcBehavior) {
        return options.oidcBehavior(body, authHeader);
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            access_token: 'u_access_oidc_token',
            refresh_token: 'u_refresh_oidc_token',
            expires_in: 7200,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.pathname === '/open-apis/authen/v1/user_info') {
      capture.userInfoRequests += 1;
      return new Response(
        JSON.stringify({
          code: 0,
          data: options.userInfo ?? {
            union_id: 'on_h5_alice',
            open_id: 'ou_h5_alice',
            name: 'Alice Chen',
            email: 'alice@example.com',
            avatar_url: 'https://cdn.example.com/alice.png',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      capture.tenantTokenRequests += 1;
      return new Response(
        JSON.stringify({
          code: 0,
          tenant_access_token: 't_internal_tok_1',
          expire: 7200,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.pathname.startsWith('/open-apis/contact/v3/users/')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            user: options.contactUser ?? {
              union_id: 'on_h5_alice',
              open_id: 'ou_h5_alice',
              name: 'Alice Chen',
              email: 'alice@example.com',
              department_ids: ['od_eng'],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.pathname.startsWith('/open-apis/contact/v3/departments/')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            department: options.department ?? {
              open_department_id: 'od_eng',
              parent_department_id: '0',
              name: 'Engineering',
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    throw new Error(`Unexpected upstream fetch URL: ${urlStr}`);
  };

  return { fetchImpl, capture };
}

async function withFeishuServer(
  options: {
    readonly fetchImpl: typeof fetch;
    readonly adminSubjectIds?: readonly string[];
    readonly adminEmails?: readonly string[];
    readonly permissionsConfig?: PermissionsPolicyConfig;
    readonly orgUsers?: readonly {
      readonly userId: string;
      readonly displayName: string;
      readonly primaryDeptId: string;
      readonly status: 'active' | 'inactive';
      readonly externalProvider: string;
      readonly externalSubjectId: string;
    }[];
    readonly triggerKillSwitch?: boolean;
  },
  fn: (ctx: { readonly baseUrl: string; readonly cpStore: InMemoryControlPlaneStore }) => Promise<void>,
): Promise<void> {
  const lakeRoot = createTempLake();
  const cpStore = new InMemoryControlPlaneStore();
  const effectivePermissionsConfig =
    options.permissionsConfig ??
    {
      ...createDefaultPermissionsConfig(TEST_DOMAIN_EXTENSION.permissionsCatalog),
      loginAllowlist: {
        mode: 'allowlist' as const,
        allowedUserIds: ['feishu:on_h5_alice'],
        allowedEmails: ['alice@example.com'],
        allowedDeptIds: [],
      },
    };
  await cpStore.savePermissionsConfig('acme', effectivePermissionsConfig, 'seed');
  let orgStore: InMemoryOrgDirectoryStore | undefined;
  if (options.orgUsers && options.orgUsers.length > 0) {
    orgStore = new InMemoryOrgDirectoryStore();
    orgStore.upsertDepartment({
      deptId: 'dept_root',
      parentDeptId: null,
      name: 'Root',
      ancestorDeptIds: ['dept_root'],
      externalProvider: 'feishu',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'evt_dept_root',
      unresolvedParent: false,
    });
    orgStore.upsertDepartment({
      deptId: 'feishu_dept:od_eng',
      parentDeptId: 'dept_root',
      name: 'Engineering',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
      externalProvider: 'feishu',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'evt_dept_eng',
      unresolvedParent: false,
    });
    for (const u of options.orgUsers) {
      orgStore.upsertUser({
        userId: u.userId,
        displayName: u.displayName,
        primaryDeptId: u.primaryDeptId,
        deptIds: [u.primaryDeptId],
        ancestorDeptIds: ['dept_root', u.primaryDeptId],
        status: u.status,
        externalProvider: u.externalProvider,
        externalSubjectId: u.externalSubjectId,
        roles: ['platform_user'],
        permVersion: 1,
        isSynthetic: false,
        lastEventTs: 1,
        lastEventId: `evt_${u.externalSubjectId}`,
      });
    }
  }
  if (options.triggerKillSwitch) {
    await cpStore.triggerKillSwitch({
      actorUserId: 'admin',
      reason: 'cbi108-drill',
    });
  }

  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'feishu',
    AUTH_SESSION_SECRET: TEST_SECRET,
    AUTH_ALLOWED_ORIGINS: ORIGIN,
    FEISHU_APP_ID: APP_ID,
    FEISHU_APP_SECRET: APP_SECRET,
    FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
    ...(options.adminSubjectIds ? { FEISHU_ADMIN_SUBJECT_IDS: options.adminSubjectIds.join(',') } : {}),
    ...(options.adminEmails ? { FEISHU_ADMIN_EMAILS: options.adminEmails.join(',') } : {}),
  });

  const provider = createFeishuIdentityProvider({
    ...authConfig.feishu!,
    fetchImpl: options.fetchImpl,
  });

  const server = createPlatformServer({
    domainExtension: TEST_DOMAIN_EXTENSION,
    lakeRoot,
    auth: {
      config: authConfig,
      provider,
    },
    ...(orgStore ? { orgSync: { store: orgStore, autoReconcile: false } } : {}),
    controlPlane: {
      store: cpStore,
      statePath: null,
    },
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await fn({ baseUrl, cpStore });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

describe('CBI-108 Backend: Feishu H5 Silent SSO', () => {
  test('GET /api/auth/providers exposes feishuAppId when Feishu is active and NEVER leaks app_secret', async () => {
    const { fetchImpl } = createFakeFeishuFetch({});
    await withFeishuServer({ fetchImpl }, async ({ baseUrl }) => {
      const res = await fetch(`${baseUrl}/api/auth/providers`);
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.equal(text.includes(APP_SECRET), false, 'app_secret must NEVER appear in response');
      assert.equal(text.includes('appSecret'), false);
      assert.equal(text.includes('app_secret'), false);

      const json = JSON.parse(text) as AuthProvidersResponse;
      assert.equal(json.ok, true);
      assert.equal(json.activeProvider, 'feishu');
      assert.equal(json.feishuAppId, APP_ID);
    });
  });

  test('GET /api/auth/providers omits feishuAppId when mock provider is active', async () => {
    const lakeRoot = createTempLake();
    const server = createPlatformServer({
      domainExtension: TEST_DOMAIN_EXTENSION,
      lakeRoot,
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          AUTH_ALLOWED_ORIGINS: ORIGIN,
        }),
      },
      controlPlane: { statePath: null },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/auth/providers`);
      assert.equal(res.status, 200);
      const json = (await res.json()) as AuthProvidersResponse;
      assert.equal(json.activeProvider, 'mock');
      assert.equal(json.feishuAppId, undefined);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('POST /api/auth/feishu/h5-login exchanges v2 code without redirect_uri, enriches org profile, issues HttpOnly SameSite=Lax WEB cookie, and logs AUTH_LOGIN_SUCCESS via feishu_h5_sso', async () => {
    const { fetchImpl, capture } = createFakeFeishuFetch({});
    await withFeishuServer({ fetchImpl }, async ({ baseUrl, cpStore }) => {
      const res = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          'x-requested-with': 'XMLHttpRequest',
        },
        body: JSON.stringify({ code: 'h5_v2_code_123' }),
      });

      assert.equal(res.status, 200);
      const setCookies = res.headers.getSetCookie();
      const { pair: cookiePair, raw: rawCookie } = extractCookiePair(setCookies, 'bi_sid');
      assert.match(rawCookie, /HttpOnly/i);
      assert.match(rawCookie, /SameSite=Lax/i);

      const payload = (await res.json()) as AuthFeishuH5LoginResponse;
      assert.equal(payload.ok, true);
      assert.equal(payload.user.userId, 'feishu:on_h5_alice');
      assert.equal(payload.user.displayName, 'Alice Chen');
      assert.equal(payload.user.email, 'alice@example.com');
      assert.equal(payload.user.departmentId, 'feishu_dept:od_eng');
      assert.equal(payload.user.departmentName, 'Engineering');
      assert.deepEqual(payload.user.ancestorDeptIds, ['dept_root', 'feishu_dept:od_eng']);
      assert.ok(payload.session?.sessionId);
      const persisted = await cpStore.getSession(payload.session.sessionId);
      assert.equal(persisted?.clientType, 'WEB');

      // Verify v2 token request omitted redirect_uri
      assert.equal(capture.v2Bodies.length, 1);
      assert.equal(capture.v2Bodies[0]?.grant_type, 'authorization_code');
      assert.equal(capture.v2Bodies[0]?.client_id, APP_ID);
      assert.equal(capture.v2Bodies[0]?.client_secret, APP_SECRET);
      assert.equal(capture.v2Bodies[0]?.code, 'h5_v2_code_123');
      assert.equal('redirect_uri' in capture.v2Bodies[0]!, false, 'H5 v2 token exchange must omit redirect_uri');
      assert.equal(capture.oidcBodies.length, 0);
      assert.equal(capture.userInfoRequests, 1);
      assert.equal(capture.tenantTokenRequests, 1);

      // Cookie authenticates /api/auth/session
      const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: cookiePair },
      });
      assert.equal(sessionRes.status, 200);
      const sessionJson = (await sessionRes.json()) as AuthSessionResponse;
      assert.equal(sessionJson.user.userId, 'feishu:on_h5_alice');
      assert.equal(sessionJson.session.providerId, 'feishu');

      // Audit log contains AUTH_LOGIN_SUCCESS with via: 'feishu_h5_sso'
      const audits = await cpStore.listAuditLogs({ eventAction: 'AUTH_LOGIN_SUCCESS' });
      assert.equal(audits.length, 1);
      assert.equal(audits[0]?.actorUserId, 'feishu:on_h5_alice');
      assert.equal(audits[0]?.decision, 'ALLOW');
      assert.equal(audits[0]?.detail?.via, 'feishu_h5_sso');
    });
  });

  test('POST /api/auth/feishu/h5-login falls back to legacy oidc/access_token when v2 fails (and directly when flow=requestAuthCode)', async () => {
    const { fetchImpl, capture } = createFakeFeishuFetch({
      v2Behavior: () =>
        new Response(JSON.stringify({ code: 20003, error: 'invalid_grant' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    });

    await withFeishuServer({ fetchImpl }, async ({ baseUrl, cpStore }) => {
      // 1) Automatic fallback when only { code } is sent and v2 rejects
      const resAuto = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          'x-requested-with': 'XMLHttpRequest',
        },
        body: JSON.stringify({ code: 'legacy_auth_code_1' }),
      });
      assert.equal(resAuto.status, 200);
      const bodyAuto = (await resAuto.json()) as AuthFeishuH5LoginResponse;
      assert.equal(bodyAuto.ok, true);
      assert.equal(bodyAuto.user.userId, 'feishu:on_h5_alice');
      assert.equal(capture.v2Bodies.length, 1);
      assert.equal(capture.oidcBodies.length, 1);
      assert.equal(capture.oidcBodies[0]?.code, 'legacy_auth_code_1');
      assert.equal(capture.oidcAuthHeaders[0], 'Bearer app_internal_tok_1');

      // 2) Direct oidc/access_token when flow='requestAuthCode' is indicated
      const resDirect = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          'x-requested-with': 'XMLHttpRequest',
        },
        body: JSON.stringify({ code: 'legacy_auth_code_2', flow: 'requestAuthCode' }),
      });
      assert.equal(resDirect.status, 200);
      assert.equal(capture.v2Bodies.length, 1, 'v2 should not be called again when flow=requestAuthCode');
      assert.equal(capture.oidcBodies.length, 2);
      assert.equal(capture.oidcBodies[1]?.code, 'legacy_auth_code_2');
      assert.equal(capture.appTokenRequests, 1, 'cached app_access_token should be reused');

      const audits = await cpStore.listAuditLogs({ eventAction: 'AUTH_LOGIN_SUCCESS' });
      assert.equal(audits.length, 2);
      assert.equal(audits.every((a) => a.detail?.via === 'feishu_h5_sso'), true);
      assert.ok(audits.some((a) => a.detail?.flow === 'requestAuthCode'));
    });
  });

  test('POST /api/auth/feishu/h5-login refreshes invalidated app_access_token (99991663) across concurrent OIDC logins and preserves 503 on v2 upstream 5xx', async () => {
    let appTokenIssuance = 0;
    const { fetchImpl } = createFakeFeishuFetch({
      oidcBehavior: (_body, authHeader) => {
        if (authHeader === 'Bearer app_stale_1') {
          return new Response(JSON.stringify({ code: 99991663, msg: 'app_access_token invalid' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: { access_token: 'u_oidc_refreshed', refresh_token: 'r_oidc_refreshed', expires_in: 7200 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const rotatingFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (new URL(urlStr).pathname === '/open-apis/auth/v3/app_access_token/internal') {
        appTokenIssuance += 1;
        return new Response(
          JSON.stringify({
            code: 0,
            app_access_token: appTokenIssuance === 1 ? 'app_stale_1' : 'app_fresh_2',
            expire: 7200,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return fetchImpl(input, init);
    };

    await withFeishuServer({ fetchImpl: rotatingFetch }, async ({ baseUrl }) => {
      const [r1, r2] = await Promise.all([
        fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: ORIGIN,
            'x-requested-with': 'XMLHttpRequest',
          },
          body: JSON.stringify({ code: 'concurrent_legacy_1', flow: 'requestAuthCode' }),
        }),
        fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: ORIGIN,
            'x-requested-with': 'XMLHttpRequest',
          },
          body: JSON.stringify({ code: 'concurrent_legacy_2', flow: 'requestAuthCode' }),
        }),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(appTokenIssuance, 2, 'single-flight refresh should issue exactly one replacement app_access_token');
    });

    // Upstream 5xx on v2 should return 503 AUTH_PROVIDER_UNAVAILABLE without masking via OIDC fallback
    const outageFetch = createFakeFeishuFetch({
      v2Behavior: () => new Response('upstream unavailable', { status: 503 }),
      oidcBehavior: () =>
        new Response(JSON.stringify({ code: 20003, msg: 'invalid' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    });
    await withFeishuServer({ fetchImpl: outageFetch.fetchImpl }, async ({ baseUrl }) => {
      const res = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          'x-requested-with': 'XMLHttpRequest',
        },
        body: JSON.stringify({ code: 'v2_code_during_outage' }),
      });
      assert.equal(res.status, 503);
      assert.equal(((await res.json()) as { code: string }).code, 'AUTH_PROVIDER_UNAVAILABLE');
      assert.equal(outageFetch.capture.oidcBodies.length, 0);
    });
  });

  test('POST /api/auth/feishu/h5-login strictly enforces same-origin Origin/Referer and X-Requested-With CSRF checks', async () => {
    const { fetchImpl } = createFakeFeishuFetch({});
    await withFeishuServer({ fetchImpl }, async ({ baseUrl }) => {
      // Missing X-Requested-With
      const noXrw = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ code: 'code_1' }),
      });
      assert.equal(noXrw.status, 403);
      assert.equal(((await noXrw.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

      // Missing Origin AND Referer
      const noOrigin = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
        body: JSON.stringify({ code: 'code_1' }),
      });
      assert.equal(noOrigin.status, 403);
      assert.equal(((await noOrigin.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

      // Cross-origin Origin
      const badOrigin = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example.com',
          'x-requested-with': 'XMLHttpRequest',
        },
        body: JSON.stringify({ code: 'code_1' }),
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(((await badOrigin.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

      // Cross-origin Referer
      const badReferer = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          referer: 'https://evil.example.com/attack',
          'x-requested-with': 'XMLHttpRequest',
        },
        body: JSON.stringify({ code: 'code_1' }),
      });
      assert.equal(badReferer.status, 403);
      assert.equal(((await badReferer.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

      // Sec-Fetch-Site: cross-site
      const crossSite = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          'sec-fetch-site': 'cross-site',
          'x-requested-with': 'XMLHttpRequest',
        },
        body: JSON.stringify({ code: 'code_1' }),
      });
      assert.equal(crossSite.status, 403);
      assert.equal(((await crossSite.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

      // Same-origin Referer (without Origin) + X-Requested-With succeeds
      const okReferer = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          referer: `${ORIGIN}/projects?stage=delivery`,
          'x-requested-with': 'XMLHttpRequest',
        },
        body: JSON.stringify({ code: 'code_ref_ok' }),
      });
      assert.equal(okReferer.status, 200);
    });
  });

  test('POST /api/auth/feishu/h5-login rejects missing/invalid code cleanly and logs AUTH_LOGIN_DENIED', async () => {
    const { fetchImpl } = createFakeFeishuFetch({
      v2Behavior: () =>
        new Response(JSON.stringify({ code: 20003, error: 'invalid_grant' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      oidcBehavior: () =>
        new Response(JSON.stringify({ code: 20003, msg: 'invalid code' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    });

    await withFeishuServer({ fetchImpl }, async ({ baseUrl, cpStore }) => {
      const emptyRes = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          'x-requested-with': 'XMLHttpRequest',
        },
        body: JSON.stringify({ code: '   ' }),
      });
      assert.equal(emptyRes.status, 400);

      const invalidRes = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          'x-requested-with': 'XMLHttpRequest',
        },
        body: JSON.stringify({ code: 'expired_bad_code' }),
      });
      assert.equal(invalidRes.status, 401);
      assert.equal(invalidRes.headers.getSetCookie().length, 0);
      const errBody = (await invalidRes.json()) as { ok: false; code: string };
      assert.equal(errBody.ok, false);
      assert.equal(errBody.code, 'AUTH_REQUIRED');

      const denied = await cpStore.listAuditLogs({ eventAction: 'AUTH_LOGIN_DENIED' });
      assert.equal(denied.length, 1);
      assert.equal(denied[0]?.detail?.via, 'feishu_h5_sso');
      assert.equal(denied[0]?.detail?.reason, 'invalid_auth_code');
    });
  });

  test('POST /api/auth/feishu/h5-login returns explicit 403 LOGIN_NOT_ALLOWED when outside loginAllowlist and promotes env super admin & RBAC platform_admin', async () => {
    const baseCfg = createDefaultPermissionsConfig(TEST_DOMAIN_EXTENSION.permissionsCatalog);
    const allowlistConfig: PermissionsPolicyConfig = {
      ...baseCfg,
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: ['feishu:on_allowed_only'],
        allowedEmails: [],
        allowedDeptIds: [],
      },
      roles: [BUILTIN_ADMIN_ROLE, BUILTIN_DEFAULT_ROLE],
      userRoleAssignments: {
        'feishu:on_rbac_admin': [PLATFORM_ADMIN_ROLE_ID],
      },
    };

    // 1) Non-allowlisted regular user -> 403 LOGIN_NOT_ALLOWED
    const deniedFetch = createFakeFeishuFetch({
      userInfo: {
        union_id: 'on_blocked_user',
        open_id: 'ou_blocked_user',
        name: 'Blocked User',
        email: 'blocked@example.com',
      },
      contactUser: {
        union_id: 'on_blocked_user',
        open_id: 'ou_blocked_user',
        name: 'Blocked User',
        email: 'blocked@example.com',
        department_ids: ['od_eng'],
      },
    }).fetchImpl;

    await withFeishuServer(
      { fetchImpl: deniedFetch, permissionsConfig: allowlistConfig },
      async ({ baseUrl, cpStore }) => {
        const res = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: ORIGIN,
            'x-requested-with': 'XMLHttpRequest',
          },
          body: JSON.stringify({ code: 'blocked_user_code' }),
        });
        assert.equal(res.status, 403);
        assert.equal(res.headers.getSetCookie().length, 0);
        const body = (await res.json()) as { ok: false; code: string };
        assert.equal(body.code, 'LOGIN_NOT_ALLOWED');

        const audits = await cpStore.listAuditLogs({ eventAction: 'AUTH_LOGIN_DENIED' });
        assert.equal(audits.length, 1);
        assert.equal(audits[0]?.detail?.via, 'feishu_h5_sso');
        assert.equal(audits[0]?.detail?.reason, 'excluded_by_login_allowlist');
      },
    );

    // 2) RBAC platform_admin bypasses allowlist & receives platform_admin role
    const rbacAdminFetch = createFakeFeishuFetch({
      userInfo: {
        union_id: 'on_rbac_admin',
        open_id: 'ou_rbac_admin',
        name: 'RBAC Admin',
        email: 'rbac.admin@example.com',
      },
      contactUser: {
        union_id: 'on_rbac_admin',
        open_id: 'ou_rbac_admin',
        name: 'RBAC Admin',
        email: 'rbac.admin@example.com',
        department_ids: ['od_eng'],
      },
    }).fetchImpl;

    await withFeishuServer(
      { fetchImpl: rbacAdminFetch, permissionsConfig: allowlistConfig },
      async ({ baseUrl }) => {
        const res = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: ORIGIN,
            'x-requested-with': 'XMLHttpRequest',
          },
          body: JSON.stringify({ code: 'rbac_admin_code' }),
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as AuthFeishuH5LoginResponse;
        assert.equal(body.user.roles.includes('platform_admin'), true);
      },
    );

    // 3) Env super admin bypasses allowlist & receives platform_admin role
    const envAdminFetch = createFakeFeishuFetch({
      userInfo: {
        union_id: 'on_env_admin',
        open_id: 'ou_env_admin',
        name: 'Env Admin',
        email: 'superadmin@example.com',
      },
      contactUser: {
        union_id: 'on_env_admin',
        open_id: 'ou_env_admin',
        name: 'Env Admin',
        email: 'superadmin@example.com',
        department_ids: ['od_eng'],
      },
    }).fetchImpl;

    await withFeishuServer(
      {
        fetchImpl: envAdminFetch,
        permissionsConfig: allowlistConfig,
        adminEmails: ['superadmin@example.com'],
      },
      async ({ baseUrl }) => {
        const res = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: ORIGIN,
            'x-requested-with': 'XMLHttpRequest',
          },
          body: JSON.stringify({ code: 'env_admin_code' }),
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as AuthFeishuH5LoginResponse;
        assert.equal(body.user.roles.includes('platform_admin'), true);
      },
    );
  });

  test('POST /api/auth/feishu/h5-login blocks deactivated employees in org directory and respects emergency kill-switch', async () => {
    const { fetchImpl } = createFakeFeishuFetch({});

    // Inactive employee blocked
    await withFeishuServer(
      {
        fetchImpl,
        orgUsers: [
          {
            userId: 'feishu:on_h5_alice',
            displayName: 'Alice Chen',
            primaryDeptId: 'feishu_dept:od_eng',
            status: 'inactive',
            externalProvider: 'feishu',
            externalSubjectId: 'on_h5_alice',
          },
        ],
      },
      async ({ baseUrl, cpStore }) => {
        const res = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: ORIGIN,
            'x-requested-with': 'XMLHttpRequest',
          },
          body: JSON.stringify({ code: 'inactive_user_code' }),
        });
        assert.equal(res.status, 403);
        assert.equal(((await res.json()) as { code: string }).code, 'SESSION_REVOKED');
        const audits = await cpStore.listAuditLogs({ eventAction: 'AUTH_LOGIN_DENIED' });
        assert.equal(audits[0]?.detail?.via, 'feishu_h5_sso');
        assert.equal(audits[0]?.detail?.reason, 'org_user_inactive');
      },
    );

    // Kill-switch blocks non-admin
    await withFeishuServer(
      { fetchImpl, triggerKillSwitch: true },
      async ({ baseUrl, cpStore }) => {
        const res = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: ORIGIN,
            'x-requested-with': 'XMLHttpRequest',
          },
          body: JSON.stringify({ code: 'killswitch_user_code' }),
        });
        assert.equal(res.status, 403);
        assert.equal(((await res.json()) as { code: string }).code, 'KILL_SWITCH_ACTIVE');
        const audits = await cpStore.listAuditLogs({ eventAction: 'AUTH_LOGIN_DENIED' });
        assert.equal(audits[0]?.detail?.via, 'feishu_h5_sso');
        assert.equal(audits[0]?.detail?.reason, 'kill_switch_active');
      },
    );
  });
});
