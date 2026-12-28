import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  ApiErrorEnvelope,
  AuthMockLoginResponse,
  ColumnWhitelist,
  DirectoryUsersResponse,
  DomainDirectoryFixtures,
  OrgDepartmentNode,
  OrgUserNode,
} from '@local-bi/contracts';
import {
  computeUserPermHash,
  createFeishuIdentityProvider,
  createPlatformServer,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  resolveAuthConfigFromEnv,
  resolveDepartmentHierarchy,
  signSessionCookieValue,
  type DepartmentHierarchyNode,
  type PlatformServerOptions,
  type ServerIdentityOrgProvider,
} from '../src/index.ts';

const TEST_SECRET = 'cbi24-directory-users-test-secret-32-bytes!';
const ORIGIN = 'http://localhost:3000';

const TEST_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
  },
};

function makeDomainExtension(directoryFixtures?: DomainDirectoryFixtures): ApiDomainExtension {
  return {
    domainId: 'acme-analytics',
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
    ...(directoryFixtures ? { directoryFixtures } : {}),
  };
}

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

function extractCookiePair(headers: IncomingMessage['headers'], cookieName: string): string {
  const raw = headers['set-cookie'];
  const list = !raw ? [] : Array.isArray(raw) ? raw : [raw];
  for (const header of list) {
    const first = header.split(';', 1)[0]?.trim() ?? '';
    if (first.startsWith(`${cookieName}=`)) {
      return first;
    }
  }
  throw new Error(`Missing Set-Cookie for ${cookieName}`);
}

async function startTestServer(
  lakeRoot: string,
  options: {
    readonly allowGuest?: boolean;
    readonly providerId?: 'mock' | 'feishu';
    readonly provider?: ServerIdentityOrgProvider;
    readonly directoryFixtures?: DomainDirectoryFixtures;
    readonly orgStore?: InMemoryOrgDirectoryStore;
    readonly controlPlaneStore?: InMemoryControlPlaneStore;
    readonly nowMs?: () => number;
  } = {},
): Promise<{
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  const providerId = options.providerId ?? 'mock';
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: providerId,
    ...(options.allowGuest !== undefined ? { AUTH_ALLOW_GUEST: String(options.allowGuest) } : {}),
    AUTH_SESSION_SECRET: TEST_SECRET,
    AUTH_ALLOWED_ORIGINS: ORIGIN,
    ...(providerId === 'feishu'
      ? {
          FEISHU_APP_ID: 'cli_cbi24_test',
          FEISHU_APP_SECRET: 'sec_cbi24_test',
          FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
          FEISHU_ADMIN_SUBJECT_IDS: 'ou_feishu_admin',
        }
      : {}),
  });

  const serverOpts: PlatformServerOptions = {
    domainExtension: makeDomainExtension(options.directoryFixtures),
    lakeRoot,
    auth: {
      config: authConfig,
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    },
    ...(options.orgStore ? { orgSync: { store: options.orgStore } } : {}),
    controlPlane: {
      store: options.controlPlaneStore ?? new InMemoryControlPlaneStore(),
      statePath: null,
    },
  };

  const server = createPlatformServer(serverOpts);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('@local-bi/platform-core CBI-24 /api/directory/users & Dept Hierarchy', () => {
  test('resolveDepartmentHierarchy handles root stripping, L1/L2/L3 depth, ancestor fallback, and cycles', () => {
    const departments: readonly DepartmentHierarchyNode[] = [
      { deptId: 'dept_root', parentDeptId: null, name: 'Organization Root', ancestorDeptIds: ['dept_root'] },
      { deptId: '0', parentDeptId: null, name: 'Zero Root' },
      { deptId: 'dept_eng', parentDeptId: 'dept_root', name: 'Engineering', ancestorDeptIds: ['dept_root', 'dept_eng'] },
      { deptId: 'dept_bi', parentDeptId: 'dept_eng', name: 'BI Platform', ancestorDeptIds: ['dept_root', 'dept_eng', 'dept_bi'] },
      { deptId: 'dept_viz', parentDeptId: 'dept_bi', name: 'Visualization Squad', ancestorDeptIds: ['dept_root', 'dept_eng', 'dept_bi', 'dept_viz'] },
    ];

    assert.deepEqual(resolveDepartmentHierarchy('dept_root', departments), {
      departmentPath: [],
    });
    assert.deepEqual(resolveDepartmentHierarchy('0', departments), {
      departmentPath: [],
    });

    assert.deepEqual(resolveDepartmentHierarchy('dept_eng', departments), {
      l1DeptId: 'dept_eng',
      l1DeptName: 'Engineering',
      departmentPath: ['Engineering'],
    });

    assert.deepEqual(resolveDepartmentHierarchy('dept_bi', departments), {
      l1DeptId: 'dept_eng',
      l1DeptName: 'Engineering',
      l2DeptId: 'dept_bi',
      l2DeptName: 'BI Platform',
      departmentPath: ['Engineering', 'BI Platform'],
    });

    assert.deepEqual(resolveDepartmentHierarchy('dept_viz', departments), {
      l1DeptId: 'dept_eng',
      l1DeptName: 'Engineering',
      l2DeptId: 'dept_bi',
      l2DeptName: 'BI Platform',
      departmentPath: ['Engineering', 'BI Platform', 'Visualization Squad'],
    });

    assert.deepEqual(
      resolveDepartmentHierarchy('dept_missing_leaf', departments, ['dept_root', 'dept_eng', 'dept_missing_leaf']),
      {
        l1DeptId: 'dept_eng',
        l1DeptName: 'Engineering',
        l2DeptId: 'dept_missing_leaf',
        l2DeptName: 'dept_missing_leaf',
        departmentPath: ['Engineering', 'dept_missing_leaf'],
      },
    );

    const cyclicDepts: readonly DepartmentHierarchyNode[] = [
      { deptId: 'dept_a', parentDeptId: 'dept_b', name: 'Dept A' },
      { deptId: 'dept_b', parentDeptId: 'dept_a', name: 'Dept B' },
      { deptId: 'dept_self', parentDeptId: 'dept_self', name: 'Self Dept' },
    ];
    const cycleRes = resolveDepartmentHierarchy('dept_b', cyclicDepts);
    assert.deepEqual(cycleRes, {
      l1DeptId: 'dept_a',
      l1DeptName: 'Dept A',
      l2DeptId: 'dept_b',
      l2DeptName: 'Dept B',
      departmentPath: ['Dept A', 'Dept B'],
    });
    const selfRes = resolveDepartmentHierarchy('dept_self', cyclicDepts);
    assert.deepEqual(selfRes, {
      l1DeptId: 'dept_self',
      l1DeptName: 'Self Dept',
      departmentPath: ['Self Dept'],
    });
  });

  test('GET /api/directory/users enforces auth, kill-switch, inactive user, and resolves mock + directoryFixtures L1/L2 hierarchy', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi24-dir-mock-'));
    const orgStore = new InMemoryOrgDirectoryStore();
    const controlPlaneStore = new InMemoryControlPlaneStore();

    const fixtureDepts: readonly OrgDepartmentNode[] = [
      { deptId: 'DEPT_ROOT', parentDeptId: null, name: 'Acme Corp', ancestorDeptIds: ['DEPT_ROOT'] },
      { deptId: 'DEPT_FINANCE', parentDeptId: 'DEPT_ROOT', name: 'Finance Group', ancestorDeptIds: ['DEPT_ROOT', 'DEPT_FINANCE'] },
      { deptId: 'DEPT_FINANCE_FP', parentDeptId: 'DEPT_FINANCE', name: 'FP&A Team', ancestorDeptIds: ['DEPT_ROOT', 'DEPT_FINANCE', 'DEPT_FINANCE_FP'] },
    ];
    const fixtureUsers: readonly OrgUserNode[] = [
      {
        userId: 'usr_fixture_l2',
        displayName: 'Lin Wei',
        primaryDeptId: 'DEPT_FINANCE_FP',
        status: 'active',
        externalProvider: 'mock',
        externalSubjectId: 'ou_fixture_lin_wei',
        attributes: {
          open_id: 'ou_fixture_lin_wei',
          email: 'lin.wei@acme.example',
          avatarUrl: 'https://cdn.example.com/lin-wei.png',
          isSynthetic: true,
        },
      },
      {
        userId: 'usr_fixture_inactive',
        displayName: 'Former Member',
        primaryDeptId: 'DEPT_FINANCE',
        status: 'inactive',
        externalProvider: 'mock',
        externalSubjectId: 'ou_fixture_inactive',
      },
    ];

    const srv = await startTestServer(lakeRoot, {
      providerId: 'mock',
      orgStore,
      controlPlaneStore,
      directoryFixtures: { departments: fixtureDepts, users: fixtureUsers },
    });

    try {
      const unauthRes = await httpCall(srv.baseUrl, '/api/directory/users');
      assert.equal(unauthRes.status, 401);

      const analystLogin = await httpCall(srv.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-analyst' },
      });
      assert.equal(analystLogin.status, 200);
      const analystBody = JSON.parse(analystLogin.text) as AuthMockLoginResponse;
      const analystCookie = extractCookiePair(analystLogin.headers, 'bi_sid');

      const userDirRes = await httpCall(srv.baseUrl, '/api/directory/users', {
        headers: { cookie: analystCookie },
      });
      assert.equal(userDirRes.status, 200);
      assert.equal(userDirRes.headers['cache-control'], 'private, no-store');

      const dirPayload = JSON.parse(userDirRes.text) as DirectoryUsersResponse;
      assert.equal(dirPayload.ok, true);
      assert.equal(dirPayload.providerId, 'mock');
      assert.ok(Date.parse(dirPayload.generatedAt) > 0);

      const synthAnalyst = dirPayload.users.find((u) => u.userId === 'usr_synth_analyst');
      assert.ok(synthAnalyst);
      assert.equal(synthAnalyst.name, 'Alex Chen');
      assert.equal(synthAnalyst.email, undefined);
      assert.equal('email' in synthAnalyst, false);
      assert.equal(synthAnalyst.l1DeptId, 'dept_analytics');
      assert.equal(synthAnalyst.l1DeptName, 'Analytics Department');
      assert.equal(synthAnalyst.l2DeptId, undefined);
      assert.deepEqual(synthAnalyst.departmentPath, ['Analytics Department']);
      assert.equal(synthAnalyst.avatarUrl, '/avatars/synth-analyst.svg');
      assert.equal(synthAnalyst.isSynthetic, true);

      const fixtureUser = dirPayload.users.find((u) => u.userId === 'usr_fixture_l2');
      assert.ok(fixtureUser);
      assert.equal(fixtureUser.open_id, 'ou_fixture_lin_wei');
      assert.equal(fixtureUser.email, undefined);
      assert.equal('email' in fixtureUser, false);
      assert.equal(fixtureUser.avatarUrl, 'https://cdn.example.com/lin-wei.png');
      assert.equal(fixtureUser.l1DeptId, 'DEPT_FINANCE');
      assert.equal(fixtureUser.l1DeptName, 'Finance Group');
      assert.equal(fixtureUser.l2DeptId, 'DEPT_FINANCE_FP');
      assert.equal(fixtureUser.l2DeptName, 'FP&A Team');
      assert.deepEqual(fixtureUser.departmentPath, ['Finance Group', 'FP&A Team']);

      assert.equal(
        dirPayload.users.find((u) => u.userId === 'usr_fixture_inactive'),
        undefined,
      );

      const adminLogin = await httpCall(srv.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-admin' },
      });
      assert.equal(adminLogin.status, 200);
      const adminCookie = extractCookiePair(adminLogin.headers, 'bi_sid');

      const adminDirRes = await httpCall(srv.baseUrl, '/api/directory/users', {
        headers: { Authorization: `Bearer ${(JSON.parse(adminLogin.text) as AuthMockLoginResponse).accessToken}` },
      });
      assert.equal(adminDirRes.status, 200);

      const viewerLogin = await httpCall(srv.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-viewer' },
      });
      assert.equal(viewerLogin.status, 200);
      const viewerBody = JSON.parse(viewerLogin.text) as AuthMockLoginResponse;
      const viewerCookie = extractCookiePair(viewerLogin.headers, 'bi_sid');
      orgStore.upsertUser({
        userId: viewerBody.user.userId,
        displayName: viewerBody.user.displayName,
        primaryDeptId: viewerBody.user.departmentId,
        status: 'inactive',
        externalProvider: 'mock',
        externalSubjectId: 'synth-viewer',
        ancestorDeptIds: viewerBody.user.ancestorDeptIds,
        deptIds: [viewerBody.user.departmentId],
        roles: [...viewerBody.user.roles],
        permVersion: 2,
        isSynthetic: true,
        lastEventTs: Date.now(),
        lastEventId: 'ev_deactivate_viewer',
      });
      const inactiveRes = await httpCall(srv.baseUrl, '/api/directory/users', {
        headers: { cookie: viewerCookie },
      });
      assert.equal(inactiveRes.status, 403);
      const inactiveErr = JSON.parse(inactiveRes.text) as ApiErrorEnvelope;
      assert.equal(inactiveErr.code, 'SESSION_REVOKED');
      assert.equal(inactiveErr.action, 'PURGE_LOCAL_CACHE');

      const ksOn = await httpCall(srv.baseUrl, '/api/admin/kill-switch', {
        method: 'POST',
        headers: { origin: ORIGIN, cookie: adminCookie },
        body: { action: 'trigger', confirm: true, reason: 'cbi24 test' },
      });
      assert.equal(ksOn.status, 200);

      const ksUserRes = await httpCall(srv.baseUrl, '/api/directory/users', {
        headers: { Authorization: `Bearer ${analystBody.accessToken}` },
      });
      assert.equal(ksUserRes.status, 403);
      assert.equal((JSON.parse(ksUserRes.text) as ApiErrorEnvelope).code, 'KILL_SWITCH_ACTIVE');

      // Stale pre-kill-switch admin cookie receives SESSION_REVOKED (prompting epoch refresh);
      // a fresh admin session at the new epoch still receives KILL_SWITCH_ACTIVE on /api/directory/users.
      const ksStaleAdminRes = await httpCall(srv.baseUrl, '/api/directory/users', {
        headers: { cookie: adminCookie },
      });
      assert.equal(ksStaleAdminRes.status, 403);
      assert.equal((JSON.parse(ksStaleAdminRes.text) as ApiErrorEnvelope).code, 'SESSION_REVOKED');

      const freshAdminLogin = await httpCall(srv.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-admin' },
      });
      assert.equal(freshAdminLogin.status, 200);
      const freshAdminCookie = extractCookiePair(freshAdminLogin.headers, 'bi_sid');
      const ksFreshAdminRes = await httpCall(srv.baseUrl, '/api/directory/users', {
        headers: { cookie: freshAdminCookie },
      });
      assert.equal(ksFreshAdminRes.status, 403);
      assert.equal((JSON.parse(ksFreshAdminRes.text) as ApiErrorEnvelope).code, 'KILL_SWITCH_ACTIVE');
    } finally {
      await srv.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('GET /api/directory/users in Feishu mode resolves org-tree L1/L2 without directoryFixtures and falls back to orgStore', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi24-dir-feishu-'));
    const orgStore = new InMemoryOrgDirectoryStore();
    let orgTreeUnavailable = false;

    const feishuProvider = createFeishuIdentityProvider({
      appId: 'cli_cbi24_test',
      appSecret: 'sec_cbi24_test',
      redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
      adminSubjectIds: ['ou_feishu_admin'],
      orgTreeCacheTtlMs: 0,
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_tok_1', expires_in: 7200 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                open_id: 'ou_feishu_admin',
                union_id: 'on_feishu_admin',
                name: 'Admin User',
                enterprise_email: 'admin@acme.example',
                avatar_url: 'https://cdn.feishu.example/admin.png',
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_tok_1', expire: 7200 }));
        }
        if (parsed.pathname.startsWith('/open-apis/contact/v3/users/ou_')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                user: {
                  open_id: 'ou_feishu_admin',
                  union_id: 'on_feishu_admin',
                  department_ids: ['od_l1_eng'],
                },
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_l1_eng') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                department: {
                  open_department_id: 'od_l1_eng',
                  parent_department_id: '0',
                  name: 'Engineering',
                },
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          if (orgTreeUnavailable) {
            return new Response(JSON.stringify({ code: 500, msg: 'unavailable' }), { status: 500 });
          }
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [{ open_department_id: 'od_l1_eng', name: 'Engineering' }],
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_l1_eng/children') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [{ open_department_id: 'od_l2_bi', name: 'BI Platform' }],
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_l2_bi/children') {
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
          const deptId = parsed.searchParams.get('department_id');
          if (deptId === 'od_l1_eng') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      open_id: 'ou_feishu_admin',
                      union_id: 'on_feishu_admin',
                      user_id: 'u_admin',
                      name: 'Admin User',
                      enterprise_email: 'admin@acme.example',
                      avatar: { avatar_240: 'https://cdn.feishu.example/admin_240.png' },
                    },
                    {
                      open_id: 'ou_feishu_l2',
                      union_id: 'on_feishu_l2',
                      name: 'L2 Member',
                    },
                    {
                      open_id: 'ou_feishu_frozen',
                      union_id: 'on_feishu_frozen',
                      name: 'Frozen Member',
                      status: { is_frozen: true },
                    },
                    {
                      open_id: 'ou_feishu_unactivated',
                      union_id: 'on_feishu_unactivated',
                      name: 'Unactivated Member',
                      status: { is_activated: false },
                    },
                    {
                      open_id: 'ou_feishu_unjoin',
                      union_id: 'on_feishu_unjoin',
                      name: 'Unjoined Member',
                      status: { is_unjoin: true },
                    },
                  ],
                },
              }),
            );
          }
          if (deptId === 'od_l2_bi') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      open_id: 'ou_feishu_l2',
                      union_id: 'on_feishu_l2',
                      user_id: 'u_l2',
                      name: 'L2 Member',
                      email: 'l2@acme.example',
                      avatar: { avatar_640: 'https://cdn.feishu.example/l2_640.png' },
                    },
                    {
                      open_id: 'ou_feishu_resigned',
                      union_id: 'on_feishu_resigned',
                      name: 'Resigned Member',
                      status: { is_resigned: true },
                    },
                  ],
                },
              }),
            );
          }
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        throw new Error(`Unexpected Feishu API URL: ${parsed.pathname}`);
      },
    });

    const fixtureMustNotLeak: DomainDirectoryFixtures = {
      departments: [{ deptId: 'DEPT_LEAK', parentDeptId: null, name: 'Leaked Synthetic Dept', ancestorDeptIds: ['DEPT_LEAK'] }],
      users: [
        {
          userId: 'usr_leaked_fixture',
          displayName: 'Should Never Appear In Feishu Mode',
          primaryDeptId: 'DEPT_LEAK',
          status: 'active',
          externalProvider: 'mock',
          externalSubjectId: 'usr_leaked_fixture',
        },
      ],
    };

    const srv = await startTestServer(lakeRoot, {
      providerId: 'feishu',
      provider: feishuProvider,
      orgStore,
      directoryFixtures: fixtureMustNotLeak,
    });

    try {
      const loginStart = await httpCall(srv.baseUrl, '/api/auth/feishu/login?returnTo=/');
      assert.equal(loginStart.status, 302);
      const txCookie = extractCookiePair(loginStart.headers, 'bi_oauth_tx');
      const authUrl = new URL(String(loginStart.headers.location));
      const state = authUrl.searchParams.get('state') ?? '';
      assert.ok(state.length > 0);

      const cbRes = await httpCall(
        srv.baseUrl,
        `/api/auth/feishu/callback?code=code_cbi24&state=${encodeURIComponent(state)}`,
        { headers: { cookie: txCookie } },
      );
      assert.equal(cbRes.status, 302);
      const sessionCookie = extractCookiePair(cbRes.headers, 'bi_sid');

      const dirRes = await httpCall(srv.baseUrl, '/api/directory/users', {
        headers: { cookie: sessionCookie },
      });
      assert.equal(dirRes.status, 200);
      const payload = JSON.parse(dirRes.text) as DirectoryUsersResponse;
      assert.equal(payload.providerId, 'feishu');
      assert.equal(payload.users.length, 2);
      assert.equal(
        payload.users.find((u) => u.userId === 'usr_leaked_fixture'),
        undefined,
      );
      for (const inactiveOpenId of [
        'ou_feishu_frozen',
        'ou_feishu_resigned',
        'ou_feishu_unactivated',
        'ou_feishu_unjoin',
      ]) {
        assert.equal(
          payload.users.find((u) => u.open_id === inactiveOpenId),
          undefined,
          `Expected inactive Feishu member ${inactiveOpenId} to be excluded`,
        );
      }

      const l1User = payload.users.find((u) => u.open_id === 'ou_feishu_admin');
      assert.ok(l1User);
      assert.equal(l1User.userId, 'feishu:ou_feishu_admin');
      assert.equal(l1User.name, 'Admin User');
      assert.equal(l1User.email, undefined);
      assert.equal('email' in l1User, false);
      assert.equal(l1User.l1DeptId, 'feishu_dept:od_l1_eng');
      assert.equal(l1User.l1DeptName, 'Engineering');
      assert.equal(l1User.l2DeptId, undefined);
      assert.equal(l1User.l2DeptName, undefined);
      assert.deepEqual(l1User.departmentPath, ['Engineering']);
      assert.equal(l1User.avatarUrl, 'https://cdn.feishu.example/admin_240.png');
      assert.equal(l1User.isSynthetic, false);

      const l2User = payload.users.find((u) => u.open_id === 'ou_feishu_l2');
      assert.ok(l2User);
      assert.equal(l2User.userId, 'feishu:ou_feishu_l2');
      assert.equal(l2User.union_id, 'on_feishu_l2');
      assert.equal(l2User.email, undefined);
      assert.equal('email' in l2User, false);
      assert.equal(l2User.avatarUrl, 'https://cdn.feishu.example/l2_640.png');
      assert.equal(l2User.l1DeptId, 'feishu_dept:od_l1_eng');
      assert.equal(l2User.l1DeptName, 'Engineering');
      assert.equal(l2User.l2DeptId, 'feishu_dept:od_l2_bi');
      assert.equal(l2User.l2DeptName, 'BI Platform');
      assert.deepEqual(l2User.departmentPath, ['Engineering', 'BI Platform']);
      assert.equal(l2User.isSynthetic, false);

      orgTreeUnavailable = true;
      orgStore.upsertDepartment({
        deptId: 'dept_root',
        parentDeptId: null,
        name: 'Organization Root',
        ancestorDeptIds: ['dept_root'],
        externalProvider: 'feishu',
        isDeleted: false,
        lastEventTs: 1,
        lastEventId: 'e1',
        unresolvedParent: false,
      });
      orgStore.upsertDepartment({
        deptId: 'feishu_dept:od_ops',
        parentDeptId: 'dept_root',
        name: 'Operations',
        ancestorDeptIds: ['dept_root', 'feishu_dept:od_ops'],
        externalProvider: 'feishu',
        isDeleted: false,
        lastEventTs: 2,
        lastEventId: 'e2',
        unresolvedParent: false,
      });
      orgStore.upsertUser({
        userId: 'feishu:on_fallback_1',
        displayName: 'Fallback User',
        primaryDeptId: 'feishu_dept:od_ops',
        status: 'active',
        externalProvider: 'feishu',
        externalSubjectId: 'on_fallback_1',
        attributes: {
          openId: 'ou_fallback_1',
          email: 'fallback@acme.example',
          avatarUrl: 'https://cdn.feishu.example/fb.png',
        },
        ancestorDeptIds: ['dept_root', 'feishu_dept:od_ops'],
        deptIds: ['feishu_dept:od_ops'],
        roles: ['platform_user'],
        permVersion: 1,
        isSynthetic: false,
        lastEventTs: 3,
        lastEventId: 'e3',
      });

      const fallbackRes = await httpCall(srv.baseUrl, '/api/directory/users', {
        headers: { cookie: sessionCookie },
      });
      assert.equal(fallbackRes.status, 200);
      const fallbackPayload = JSON.parse(fallbackRes.text) as DirectoryUsersResponse;
      assert.equal(fallbackPayload.users.length, 1);
      assert.equal(fallbackPayload.users[0]?.userId, 'feishu:ou_fallback_1');
      assert.equal(fallbackPayload.users[0]?.open_id, 'ou_fallback_1');
      assert.equal(fallbackPayload.users[0]?.union_id, 'on_fallback_1');
      assert.equal(fallbackPayload.users[0]?.email, undefined);
      assert.equal('email' in (fallbackPayload.users[0] ?? {}), false);
      assert.equal(fallbackPayload.users[0]?.l1DeptId, 'feishu_dept:od_ops');
      assert.equal(fallbackPayload.users[0]?.l1DeptName, 'Operations');
      assert.deepEqual(fallbackPayload.users[0]?.departmentPath, ['Operations']);
      assert.equal(fallbackPayload.users[0]?.isSynthetic, false);
    } finally {
      await srv.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('hybrid AUTH_PROVIDER=feishu + AUTH_ALLOW_GUEST=true isolates guest and synthetic sessions from Feishu directory', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi24-hybrid-feishu-guest-'));
    const orgStore = new InMemoryOrgDirectoryStore();
    const controlPlaneStore = new InMemoryControlPlaneStore();
    const now = Date.now();

    orgStore.upsertDepartment({
      deptId: 'feishu_dept:od_live_sales',
      parentDeptId: '0',
      name: 'Live Sales Dept',
      ancestorDeptIds: ['0', 'feishu_dept:od_live_sales'],
      externalProvider: 'feishu',
      isDeleted: false,
      lastEventTs: now,
      lastEventId: 'ev_live_dept_1',
      unresolvedParent: false,
    });
    orgStore.upsertUser({
      userId: 'feishu:on_orgstore_live_1',
      displayName: 'Real OrgStore Employee',
      primaryDeptId: 'feishu_dept:od_live_sales',
      status: 'active',
      externalProvider: 'feishu',
      externalSubjectId: 'on_orgstore_live_1',
      attributes: {
        openId: 'ou_orgstore_live_1',
        isSynthetic: false,
      },
      ancestorDeptIds: ['0', 'feishu_dept:od_live_sales'],
      deptIds: ['feishu_dept:od_live_sales'],
      roles: ['platform_user'],
      permVersion: 1,
      isSynthetic: false,
      lastEventTs: now,
      lastEventId: 'ev_live_user_1',
    });

    const baseFeishuProvider = createFeishuIdentityProvider({
      appId: 'cli_cbi24_hybrid',
      appSecret: 'sec_cbi24_hybrid',
      redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
      adminSubjectIds: ['ou_feishu_admin'],
      orgTreeCacheTtlMs: 0,
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_tok_hybrid', expires_in: 7200 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                open_id: 'ou_feishu_admin',
                union_id: 'on_feishu_admin',
                name: 'Real Feishu Admin',
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_tok_hybrid', expire: 7200 }));
        }
        if (parsed.pathname.startsWith('/open-apis/contact/v3/users/ou_')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                user: {
                  open_id: 'ou_feishu_admin',
                  union_id: 'on_feishu_admin',
                  department_ids: ['od_live_eng'],
                },
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_live_eng') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                department: {
                  open_department_id: 'od_live_eng',
                  parent_department_id: '0',
                  name: 'Live Engineering',
                },
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [{ open_department_id: 'od_live_eng', name: 'Live Engineering' }],
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_live_eng/children') {
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
          const deptId = parsed.searchParams.get('department_id');
          if (deptId === 'od_live_eng') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      open_id: 'ou_feishu_admin',
                      union_id: 'on_feishu_admin',
                      user_id: 'u_live_admin',
                      name: 'Real Feishu Admin',
                    },
                    {
                      open_id: 'ou_feishu_live_2',
                      union_id: 'on_feishu_live_2',
                      user_id: 'u_live_2',
                      name: 'Real Feishu Employee',
                    },
                  ],
                },
              }),
            );
          }
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        throw new Error(`Unexpected Feishu API URL: ${parsed.pathname}`);
      },
    });

    let getOrgTreeMemberIndexCalls = 0;
    let syncUsersCalls = 0;
    let syncDepartmentsCalls = 0;
    const spiedFeishuProvider: typeof baseFeishuProvider = {
      ...baseFeishuProvider,
      async getOrgTreeMemberIndex() {
        getOrgTreeMemberIndexCalls += 1;
        return baseFeishuProvider.getOrgTreeMemberIndex!();
      },
      async syncUsers() {
        syncUsersCalls += 1;
        return baseFeishuProvider.syncUsers!();
      },
      async syncDepartments() {
        syncDepartmentsCalls += 1;
        return baseFeishuProvider.syncDepartments!();
      },
    };

    const directoryFixtures: DomainDirectoryFixtures = {
      departments: [
        { deptId: 'DEPT_SYNTH_ROOT', parentDeptId: null, name: 'Synthetic Corp', ancestorDeptIds: ['DEPT_SYNTH_ROOT'] },
        { deptId: 'DEPT_SYNTH_L1', parentDeptId: 'DEPT_SYNTH_ROOT', name: 'Synthetic Ops', ancestorDeptIds: ['DEPT_SYNTH_ROOT', 'DEPT_SYNTH_L1'] },
        { deptId: 'DEPT_SYNTH_L2', parentDeptId: 'DEPT_SYNTH_L1', name: 'Synthetic Analytics', ancestorDeptIds: ['DEPT_SYNTH_ROOT', 'DEPT_SYNTH_L1', 'DEPT_SYNTH_L2'] },
      ],
      users: [
        {
          userId: 'usr_synth_fixture_1',
          displayName: 'Synthetic Demo Lead',
          primaryDeptId: 'DEPT_SYNTH_L2',
          status: 'active',
          externalProvider: 'mock',
          externalSubjectId: 'ou_synth_fixture_1',
          attributes: {
            open_id: 'ou_synth_fixture_1',
            avatarUrl: '/avatars/synth-demo-1.svg',
            isSynthetic: true,
          },
        },
        {
          userId: 'usr_synth_fixture_default',
          displayName: 'Synthetic Default Flag User',
          primaryDeptId: 'DEPT_SYNTH_L1',
          status: 'active',
          externalProvider: 'mock',
          externalSubjectId: 'usr_synth_fixture_default',
        },
        {
          userId: 'usr_fixture_non_synthetic',
          displayName: 'Non-Synthetic Fixture Must Be Excluded',
          primaryDeptId: 'DEPT_SYNTH_L1',
          status: 'active',
          externalProvider: 'feishu',
          externalSubjectId: 'ou_fixture_non_synth',
          attributes: { isSynthetic: false },
        },
        {
          userId: 'usr_synth_fixture_inactive',
          displayName: 'Inactive Synthetic Fixture',
          primaryDeptId: 'DEPT_SYNTH_L1',
          status: 'inactive',
          externalProvider: 'mock',
          externalSubjectId: 'usr_synth_fixture_inactive',
          attributes: { isSynthetic: true },
        },
      ],
    };

    const synthUser = {
      userId: 'usr_synth_non_guest',
      displayName: 'Synthetic Non-Guest Analyst',
      departmentId: 'DEPT_SYNTH_L1',
      departmentName: 'Synthetic Ops',
      ancestorDeptIds: ['DEPT_SYNTH_ROOT', 'DEPT_SYNTH_L1'],
      roles: ['platform_user'] as const,
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: true,
      externalProvider: 'mock' as const,
      externalSubjectId: 'usr_synth_non_guest',
    };
    const synthSid = 'sess_synth_non_guest_hybrid_1';
    await controlPlaneStore.createSession({
      sessionId: synthSid,
      userId: synthUser.userId,
      providerId: 'feishu',
      clientType: 'WEB',
      deviceCodeId: null,
      user: synthUser,
      status: 'active',
      securityEpoch: 1,
      permVersion: 1,
      permHash: computeUserPermHash(synthUser, 1),
      createdAtMs: now,
      expiresAtMs: now + 3_600_000,
    });

    const srv = await startTestServer(lakeRoot, {
      providerId: 'feishu',
      allowGuest: true,
      provider: spiedFeishuProvider,
      orgStore,
      controlPlaneStore,
      directoryFixtures,
    });

    try {
      const guestLoginRes = await httpCall(srv.baseUrl, '/api/auth/guest/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
      });
      assert.equal(guestLoginRes.status, 403);

      const synthCookie = `bi_sid=${signSessionCookieValue(synthSid, TEST_SECRET)}`;

      const synthDirRes = await httpCall(srv.baseUrl, '/api/directory/users', {
        headers: { cookie: synthCookie },
      });
      assert.equal(synthDirRes.status, 200);
      assert.equal(getOrgTreeMemberIndexCalls, 0);
      assert.equal(syncUsersCalls, 0);
      assert.equal(syncDepartmentsCalls, 0);

      const synthDir = JSON.parse(synthDirRes.text) as DirectoryUsersResponse;
      assert.equal(synthDir.ok, true);
      assert.deepEqual(
        synthDir.users.map((u) => u.userId),
        ['usr_synth_fixture_1', 'usr_synth_fixture_default'],
      );
      for (const u of synthDir.users) {
        assert.equal(u.isSynthetic, true);
      }

      const loginStart = await httpCall(srv.baseUrl, '/api/auth/feishu/login?returnTo=/');
      assert.equal(loginStart.status, 302);
      const txCookie = extractCookiePair(loginStart.headers, 'bi_oauth_tx');
      const authUrl = new URL(String(loginStart.headers.location));
      const state = authUrl.searchParams.get('state') ?? '';
      const cbRes = await httpCall(
        srv.baseUrl,
        `/api/auth/feishu/callback?code=code_hybrid_real&state=${encodeURIComponent(state)}`,
        { headers: { cookie: txCookie } },
      );
      assert.equal(cbRes.status, 302);
      const realFeishuCookie = extractCookiePair(cbRes.headers, 'bi_sid');

      const realDirRes = await httpCall(srv.baseUrl, '/api/directory/users', {
        headers: { cookie: realFeishuCookie },
      });
      assert.equal(realDirRes.status, 200);
      assert.equal(getOrgTreeMemberIndexCalls, 1);

      const realDir = JSON.parse(realDirRes.text) as DirectoryUsersResponse;
      assert.equal(realDir.providerId, 'feishu');
      assert.deepEqual(
        realDir.users.map((u) => u.userId).sort(),
        ['feishu:ou_feishu_admin', 'feishu:ou_feishu_live_2'],
      );
      for (const u of realDir.users) {
        assert.equal(u.isSynthetic, false);
      }
      assert.equal(
        realDir.users.find((u) => u.userId === 'usr_synth_fixture_1'),
        undefined,
      );
    } finally {
      await srv.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('mock provider synthetic session excludes non-synthetic orgStore users in GET /api/directory/users', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi24-mock-synth-filter-'));
    const orgStore = new InMemoryOrgDirectoryStore();
    orgStore.upsertDepartment({
      deptId: 'dept_demo',
      parentDeptId: null,
      name: 'Demo Dept',
      ancestorDeptIds: ['dept_demo'],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'e1',
      unresolvedParent: false,
    });
    orgStore.upsertUser({
      userId: 'usr_real_org_leak',
      displayName: 'Real Org Leak User',
      primaryDeptId: 'dept_demo',
      status: 'active',
      externalProvider: 'feishu',
      externalSubjectId: 'ou_real_org_leak',
      attributes: { openId: 'ou_real_org_leak' },
      ancestorDeptIds: ['dept_demo'],
      deptIds: ['dept_demo'],
      roles: ['platform_user'],
      permVersion: 1,
      isSynthetic: false,
      lastEventTs: 2,
      lastEventId: 'e2',
    });
    orgStore.upsertUser({
      userId: 'usr_synth_org_ok',
      displayName: 'Synthetic Org User',
      primaryDeptId: 'dept_demo',
      status: 'active',
      externalProvider: 'mock',
      externalSubjectId: 'usr_synth_org_ok',
      attributes: {},
      ancestorDeptIds: ['dept_demo'],
      deptIds: ['dept_demo'],
      roles: ['platform_user'],
      permVersion: 1,
      isSynthetic: true,
      lastEventTs: 3,
      lastEventId: 'e3',
    });

    const srv = await startTestServer(lakeRoot, {
      providerId: 'mock',
      orgStore,
    });

    try {
      const loginRes = await httpCall(srv.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-admin' },
      });
      assert.equal(loginRes.status, 200);
      const cookie = extractCookiePair(loginRes.headers, 'bi_sid');

      const dirRes = await httpCall(srv.baseUrl, '/api/directory/users', {
        headers: { cookie },
      });
      assert.equal(dirRes.status, 200);
      const payload = JSON.parse(dirRes.text) as DirectoryUsersResponse;
      assert.equal(payload.ok, true);
      assert.equal(
        payload.users.find((u) => u.userId === 'usr_real_org_leak'),
        undefined,
        'Synthetic session must never receive non-synthetic orgStore users',
      );
      assert.ok(
        payload.users.some((u) => u.userId === 'usr_synth_org_ok'),
        'Synthetic session should still receive synthetic orgStore users',
      );
      for (const u of payload.users) {
        assert.equal(u.isSynthetic, true);
      }
    } finally {
      await srv.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
