import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  AuthUserIdentity,
  ColumnWhitelist,
} from '@local-bi/contracts';
import {
  computeUserPermHash,
  ControlPlaneOrgDirectoryBridge,
  ControlPlaneSessionStoreBridge,
  createFeishuIdentityProvider,
  createMockIdentityProvider,
  createPlatformServer,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  InMemorySessionStore,
  OrgSyncService,
  PostgresControlPlaneStore,
  resolveAuthConfigFromEnv,
  verifyAccessJwt,
  type PgPoolLike,
  type PgQueryResult,
  type PgSqlExecutor,
  type PlatformServerOptions,
} from '../src/index.ts';

const TEST_SECRET = 'feishu-profile-sync-test-secret-with-32-bytes-001';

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

async function withServer(
  options: {
    readonly auth?: PlatformServerOptions['auth'];
    readonly orgSync?: PlatformServerOptions['orgSync'];
    readonly controlPlane?: PlatformServerOptions['controlPlane'];
  },
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'feishu-profile-sync-test-'));
  const server = createPlatformServer({
    domainExtension: SAMPLE_EXTENSION,
    lakeRoot,
    auth: options.auth,
    orgSync: options.orgSync,
    controlPlane: options.controlPlane,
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

describe('@local-bi/platform-core Feishu Real Profile Sync (CBI-18)', () => {
  test('Feishu exchangeAuthCodeForSession enriches email, avatarUrl, departmentName, and multi-hop ancestorDeptIds', async () => {
    const requestedUrls: string[] = [];

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      const parsed = new URL(url);

      if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
        return new Response(
          JSON.stringify({
            code: 0,
            access_token: 'u_at_1',
            refresh_token: 'u_rt_1',
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/authen/v1/user_info') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              union_id: 'on_user_1',
              open_id: 'ou_user_1',
              name: 'Sam Rivera',
              email: 'sam.personal@example.com',
              avatar_thumb: 'https://cdn.example.com/thumb.png',
              avatar_middle: 'https://cdn.example.com/middle.png',
              avatar_big: 'https://cdn.example.com/big.png',
            },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't_at_1', expire: 7200 }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/users/on_user_1') {
        assert.equal(parsed.searchParams.get('user_id_type'), 'union_id');
        assert.equal(parsed.searchParams.get('department_id_type'), 'open_department_id');
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              user: {
                union_id: 'on_user_1',
                enterprise_email: 'sam.rivera@corp.example',
                email: 'sam.secondary@corp.example',
                avatar: {
                  avatar_240: 'https://cdn.example.com/contact_240.png',
                },
                department_ids: ['od_team_alpha'],
              },
            },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/departments/od_team_alpha') {
        assert.equal(parsed.searchParams.get('department_id_type'), 'open_department_id');
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              department: {
                open_department_id: 'od_team_alpha',
                parent_department_id: 'od_division_eng',
                name: 'Data Platform Team',
              },
            },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/departments/od_division_eng') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              department: {
                open_department_id: 'od_division_eng',
                parent_department_id: '0',
                name: 'Engineering Division',
              },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const provider = createFeishuIdentityProvider({
      appId: 'cli_profile_1',
      appSecret: 'sec_profile_1',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: fakeFetch,
    });

    const result = await provider.exchangeAuthCodeForSession!(
      'code_1',
      'http://localhost:3000/api/auth/feishu/callback',
    );

    assert.equal(result.user.userId, 'feishu:on_user_1');
    assert.equal(result.user.displayName, 'Sam Rivera');
    assert.equal(result.user.email, 'sam.secondary@corp.example');
    assert.equal(result.user.avatarUrl, 'https://cdn.example.com/big.png');
    assert.equal(result.user.departmentId, 'feishu_dept:od_team_alpha');
    assert.equal(result.user.departmentName, 'Data Platform Team');
    assert.deepEqual(result.user.ancestorDeptIds, [
      'dept_root',
      'feishu_dept:od_division_eng',
      'feishu_dept:od_team_alpha',
    ]);
    assert.ok(!JSON.stringify(result.user).includes('dept_external'));
    assert.ok(requestedUrls.some((u) => u.includes('/open-apis/contact/v3/departments/od_division_eng')));
  });

  test('Feishu email preference and Contact v3 avatar fallback when user_info has no avatar', async () => {
    const provider = createFeishuIdentityProvider({
      appId: 'cli_profile_2',
      appSecret: 'sec_profile_2',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      userIdType: 'open_id',
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_at_2', expires_in: 3600 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                open_id: 'ou_avatar_fallback',
                name: 'Robin Cho',
                enterprise_email: 'robin.ent@corp.example',
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 't_at_2', expire: 7200 }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/ou_avatar_fallback') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                user: {
                  open_id: 'ou_avatar_fallback',
                  email: 'robin.plain@corp.example',
                  avatar: {
                    avatar_72: 'https://cdn.example.com/72.png',
                    avatar_origin: 'https://cdn.example.com/origin.png',
                    avatar_640: 'https://cdn.example.com/640.png',
                  },
                  department_ids: ['0'],
                },
              },
            }),
          );
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });

    const user = await provider.exchangeAuthCode!(
      'code_2',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(user.email, 'robin.plain@corp.example');
    assert.equal(user.avatarUrl, 'https://cdn.example.com/640.png');
    assert.equal(user.departmentId, 'dept_root');
    assert.equal(user.departmentName, undefined);
    assert.deepEqual(user.ancestorDeptIds, ['dept_root']);
  });

  test('Feishu graceful degradation on Contact v3 errors, 401 token cache clear, cycles, and depth > 16', async () => {
    const tokenFailProvider = createFeishuIdentityProvider({
      appId: 'cli_deg_1',
      appSecret: 'sec_deg_1',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_at', expires_in: 3600 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                union_id: 'on_deg_1',
                name: 'Grace User',
                email: 'grace@example.com',
                avatar_url: 'https://cdn.example.com/grace.png',
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response('internal error', { status: 500 });
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });
    const deg1User = await tokenFailProvider.exchangeAuthCode!(
      'c1',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(deg1User.departmentId, 'dept_root');
    assert.deepEqual(deg1User.ancestorDeptIds, ['dept_root']);
    assert.equal(deg1User.departmentName, undefined);
    assert.equal(deg1User.email, 'grace@example.com');
    assert.equal(deg1User.avatarUrl, 'https://cdn.example.com/grace.png');

    let tenantFetchCount = 0;
    let userLookupAttempt = 0;
    const clearCacheProvider = createFeishuIdentityProvider({
      appId: 'cli_deg_401',
      appSecret: 'sec_deg_401',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      orgTreeBackgroundPrewarm: false,
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_at', expires_in: 3600 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({ code: 0, data: { union_id: 'on_401', name: 'Token Retry' } }),
          );
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          tenantFetchCount += 1;
          return new Response(
            JSON.stringify({
              code: 0,
              tenant_access_token: `t_at_${tenantFetchCount}`,
              expire: 7200,
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/on_401') {
          userLookupAttempt += 1;
          if (userLookupAttempt === 1) {
            return new Response(JSON.stringify({ code: 99991663 }), { status: 401 });
          }
          return new Response(
            JSON.stringify({
              code: 0,
              data: { user: { union_id: 'on_401', department_ids: ['od_recovered'] } },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_recovered') {
          return new Response('not json', { status: 200 });
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });

    const first401 = await clearCacheProvider.exchangeAuthCode!(
      'c1',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(first401.departmentId, 'dept_root');
    // 401 clears the cached tenant token, but login no longer crawls the org tree synchronously.
    assert.equal(tenantFetchCount, 1);

    const secondRecovered = await clearCacheProvider.exchangeAuthCode!(
      'c2',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(tenantFetchCount, 2);
    assert.equal(userLookupAttempt, 2);
    assert.equal(secondRecovered.departmentId, 'feishu_dept:od_recovered');
    assert.equal(secondRecovered.departmentName, undefined);
    assert.deepEqual(secondRecovered.ancestorDeptIds, ['dept_root', 'feishu_dept:od_recovered']);

    const midFailProvider = createFeishuIdentityProvider({
      appId: 'cli_mid_fail',
      appSecret: 'sec_mid_fail',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_at', expires_in: 3600 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({ code: 0, data: { union_id: 'on_mid', name: 'Mid User' } }),
          );
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 't_mid', expire: 7200 }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/on_mid') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { user: { union_id: 'on_mid', department_ids: ['od_leaf'] } },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_leaf') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { department: { name: 'Leaf Team', parent_department_id: 'od_parent' } },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_parent') {
          return new Response(JSON.stringify({ code: 403, msg: 'forbidden' }), { status: 403 });
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });
    const midUser = await midFailProvider.exchangeAuthCode!(
      'c3',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(midUser.departmentId, 'feishu_dept:od_leaf');
    assert.equal(midUser.departmentName, 'Leaf Team');
    assert.deepEqual(midUser.ancestorDeptIds, ['dept_root', 'feishu_dept:od_leaf']);

    const cycleProvider = createFeishuIdentityProvider({
      appId: 'cli_cycle',
      appSecret: 'sec_cycle',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_at', expires_in: 3600 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({ code: 0, data: { union_id: 'on_cyc', name: 'Cycle User' } }),
          );
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 't_cyc', expire: 7200 }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/on_cyc') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { user: { union_id: 'on_cyc', department_ids: ['od_a'] } },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_a') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { department: { name: 'Dept A', parent_department_id: 'od_b' } },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_b') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { department: { name: 'Dept B', parent_department_id: 'od_a' } },
            }),
          );
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });
    const cycUser = await cycleProvider.exchangeAuthCode!(
      'c4',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(cycUser.departmentId, 'feishu_dept:od_a');
    assert.equal(cycUser.departmentName, 'Dept A');
    assert.deepEqual(cycUser.ancestorDeptIds, [
      'dept_root',
      'feishu_dept:od_b',
      'feishu_dept:od_a',
    ]);

    let deptHops = 0;
    const deepProvider = createFeishuIdentityProvider({
      appId: 'cli_deep',
      appSecret: 'sec_deep',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_at', expires_in: 3600 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({ code: 0, data: { union_id: 'on_deep', name: 'Deep User' } }),
          );
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 't_deep', expire: 7200 }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/on_deep') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { user: { union_id: 'on_deep', department_ids: ['od_1'] } },
            }),
          );
        }
        if (parsed.pathname.startsWith('/open-apis/contact/v3/departments/od_')) {
          deptHops += 1;
          const num = Number(parsed.pathname.split('od_')[1]);
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                department: {
                  name: `Depth ${num}`,
                  parent_department_id: num < 20 ? `od_${num + 1}` : '0',
                },
              },
            }),
          );
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });
    const deepUser = await deepProvider.exchangeAuthCode!(
      'c5',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(deptHops, 16);
    assert.equal(deepUser.departmentId, 'feishu_dept:od_1');
    assert.equal(deepUser.departmentName, 'Depth 1');
    assert.equal(deepUser.ancestorDeptIds.length, 17);
    assert.equal(deepUser.ancestorDeptIds[0], 'dept_root');
    assert.equal(deepUser.ancestorDeptIds[16], 'feishu_dept:od_1');

    for (const userFailCase of [
      { label: '403', res: () => new Response(JSON.stringify({ code: 403 }), { status: 403 }) },
      { label: '500', res: () => new Response('server error', { status: 500 }) },
      { label: 'malformed-json', res: () => new Response('{broken-json', { status: 200 }) },
    ]) {
      const failProvider = createFeishuIdentityProvider({
        appId: `cli_u_${userFailCase.label}`,
        appSecret: 'sec_u_fail',
        redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
        fetchImpl: async (input) => {
          const parsed = new URL(typeof input === 'string' ? input : input.toString());
          if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
            return new Response(JSON.stringify({ code: 0, access_token: 'u_at', expires_in: 3600 }));
          }
          if (parsed.pathname === '/open-apis/authen/v1/user_info') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  union_id: `on_${userFailCase.label}`,
                  name: `User ${userFailCase.label}`,
                  email: `${userFailCase.label}@example.com`,
                },
              }),
            );
          }
          if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
            return new Response(
              JSON.stringify({ code: 0, tenant_access_token: 't_ok', expire: 7200 }),
            );
          }
          if (parsed.pathname.startsWith('/open-apis/contact/v3/users/')) {
            return userFailCase.res();
          }
          throw new Error(`Unexpected URL: ${parsed.pathname}`);
        },
      });
      const fallbackUser = await failProvider.exchangeAuthCode!(
        'c_fail',
        'http://localhost:3000/api/auth/feishu/callback',
      );
      assert.equal(fallbackUser.departmentId, 'dept_root', userFailCase.label);
      assert.deepEqual(fallbackUser.ancestorDeptIds, ['dept_root'], userFailCase.label);
      assert.equal(fallbackUser.departmentName, undefined, userFailCase.label);
      assert.equal(fallbackUser.email, `${userFailCase.label}@example.com`, userFailCase.label);
    }
  });

  test('F6 property test (seed 0x43424931): bounded acyclic Contact v3 department chain traversal across 60 seeded graphs', async () => {
    let seed = 0x43424931;
    const nextRand = (): number => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let trial = 0; trial < 60; trial += 1) {
      const nodeCount = 1 + Math.floor(nextRand() * 25);
      const primaryIdx = Math.floor(nextRand() * nodeCount);
      const primaryRawId = `od_n_${trial}_${primaryIdx}`;

      const parentOf = new Map<string, string | undefined>();
      if (trial % 10 === 0) {
        const deepLen = 17 + (trial % 9);
        for (let i = 0; i < deepLen; i += 1) {
          parentOf.set(`od_n_${trial}_${i}`, i + 1 < deepLen ? `od_n_${trial}_${i + 1}` : '0');
        }
      } else {
        for (let i = 0; i < nodeCount; i += 1) {
          const id = `od_n_${trial}_${i}`;
          const roll = nextRand();
          if (roll < 0.15) {
            parentOf.set(id, '0');
          } else if (roll < 0.25) {
            parentOf.set(id, `od_missing_${trial}_${i}`);
          } else if (roll < 0.35) {
            parentOf.set(id, undefined);
          } else {
            const targetIdx = Math.floor(nextRand() * nodeCount);
            parentOf.set(id, `od_n_${trial}_${targetIdx}`);
          }
        }
      }
      const effectivePrimaryRawId = trial % 10 === 0 ? `od_n_${trial}_0` : primaryRawId;

      const failMode = trial % 5;
      let deptRequestCount = 0;
      const provider = createFeishuIdentityProvider({
        appId: 'cli_prop_dept',
        appSecret: 'sec_prop_dept',
        redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
        fetchImpl: async (input) => {
          const parsed = new URL(typeof input === 'string' ? input : input.toString());
          if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
            return new Response(
              JSON.stringify({ code: 0, access_token: 'u_at_p', expires_in: 3600 }),
            );
          }
          if (parsed.pathname === '/open-apis/authen/v1/user_info') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: { union_id: `on_p_${trial}`, name: `Prop ${trial}` },
              }),
            );
          }
          if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
            return new Response(
              JSON.stringify({ code: 0, tenant_access_token: 't_p', expire: 7200 }),
            );
          }
          if (parsed.pathname === `/open-apis/contact/v3/users/on_p_${trial}`) {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  user: {
                    union_id: `on_p_${trial}`,
                    department_ids: [effectivePrimaryRawId],
                  },
                },
              }),
            );
          }
          if (parsed.pathname.startsWith('/open-apis/contact/v3/departments/')) {
            deptRequestCount += 1;
            const rawId = decodeURIComponent(
              parsed.pathname.slice('/open-apis/contact/v3/departments/'.length),
            );
            if (!parentOf.has(rawId)) {
              return new Response(JSON.stringify({ code: 40004, msg: 'not found' }), {
                status: 404,
              });
            }
            if (failMode === 1 && deptRequestCount === 1) {
              return new Response(JSON.stringify({ code: 500 }), { status: 500 });
            }
            if (failMode === 2 && deptRequestCount === 2) {
              return new Response('bad-json', { status: 200 });
            }
            if (failMode === 3 && deptRequestCount === 3) {
              return new Response(JSON.stringify({ code: 99991663 }), { status: 401 });
            }
            const parentDeptId = parentOf.get(rawId);
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  department: {
                    open_department_id: rawId,
                    name: `Dept ${rawId}`,
                    ...(parentDeptId !== undefined ? { parent_department_id: parentDeptId } : {}),
                  },
                },
              }),
            );
          }
          throw new Error(`Unexpected URL: ${parsed.pathname}`);
        },
      });

      const result = await provider.exchangeAuthCodeForSession!(
        `code_prop_${trial}`,
        'http://localhost:3000/api/auth/feishu/callback',
      );
      const { departmentId, ancestorDeptIds } = result.user;

      assert.ok(
        deptRequestCount <= 16,
        `Trial ${trial}: expected <= 16 dept requests, got ${deptRequestCount}`,
      );
      assert.equal(departmentId, `feishu_dept:${effectivePrimaryRawId}`);
      assert.equal(ancestorDeptIds[0], 'dept_root', `Trial ${trial}: must start with dept_root`);
      assert.equal(
        ancestorDeptIds[ancestorDeptIds.length - 1],
        departmentId,
        `Trial ${trial}: must end with departmentId`,
      );
      assert.equal(
        new Set(ancestorDeptIds).size,
        ancestorDeptIds.length,
        `Trial ${trial}: ancestorDeptIds must be acyclic and duplicate-free`,
      );
    }
  });

  test('Feishu syncUsers and normalizeOrgEvent propagate email and avatarUrl into attributes', async () => {
    const provider = createFeishuIdentityProvider({
      appId: 'cli_org_attrs',
      appSecret: 'sec_org_attrs',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      deptSyncStrategy: 'fetch_child',
      userSyncStrategy: 'users',
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 't_org', expire: 7200 }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/users') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    union_id: 'on_u1',
                    name: 'User One',
                    email: 'u1.personal@example.com',
                    enterprise_email: 'u1@corp.example',
                    avatar: {
                      avatar_72: 'https://cdn.example.com/72.png',
                      avatar_240: 'https://cdn.example.com/240.png',
                    },
                    department_ids: ['od_sales'],
                  },
                  {
                    union_id: 'on_u2',
                    name: 'User Two',
                    email: 'u2@corp.example',
                    avatar: {
                      avatar_origin: 'https://cdn.example.com/origin.png',
                    },
                    department_ids: ['0'],
                  },
                ],
              },
            }),
          );
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });

    const users = await provider.syncUsers!();
    assert.equal(users.length, 2);
    assert.equal(users[0]?.attributes?.email, 'u1.personal@example.com');
    assert.equal(users[0]?.attributes?.avatarUrl, 'https://cdn.example.com/240.png');
    assert.equal(users[1]?.attributes?.email, 'u2@corp.example');
    assert.equal(users[1]?.attributes?.avatarUrl, 'https://cdn.example.com/origin.png');

    const normalizedCreated = provider.normalizeOrgEvent!({
      header: {
        event_id: 'evt_u_created_1',
        event_type: 'contact.user.created_v3',
        create_time: '1765000000',
      },
      event: {
        object: {
          union_id: 'on_ev_1',
          name: 'Event User',
          enterprise_email: 'ev@corp.example',
          email: 'ev.personal@example.com',
          avatar: {
            avatar_640: 'https://cdn.example.com/ev_640.png',
            avatar_72: 'https://cdn.example.com/ev_72.png',
          },
          department_ids: ['od_ops'],
        },
      },
    });
    assert.equal(normalizedCreated.user?.attributes?.email, 'ev.personal@example.com');
    assert.equal(normalizedCreated.user?.attributes?.avatarUrl, 'https://cdn.example.com/ev_640.png');

    const normalizedClearedUpdate = provider.normalizeOrgEvent!({
      header: {
        event_id: 'evt_u_updated_cleared',
        event_type: 'contact.user.updated_v3',
        create_time: '1765000001',
      },
      event: {
        object: {
          union_id: 'on_ev_1',
          name: 'Event User',
          enterprise_email: '',
          email: '',
          avatar: {},
          department_ids: ['od_ops'],
        },
        old_object: {
          enterprise_email: 'stale@corp.example',
          email: 'stale.personal@example.com',
          avatar: { avatar_240: 'https://cdn.example.com/stale_240.png' },
        },
      },
    });
    assert.equal(normalizedClearedUpdate.user?.attributes?.email, undefined);
    assert.equal(normalizedClearedUpdate.user?.attributes?.avatarUrl, undefined);

    const normalizedDeleted = provider.normalizeOrgEvent!({
      header: {
        event_id: 'evt_u_deleted_fallback',
        event_type: 'contact.user.deleted_v3',
        create_time: '1765000002',
      },
      event: {
        object: {
          union_id: 'on_ev_1',
        },
        old_object: {
          name: 'Event User',
          enterprise_email: 'deleted@corp.example',
          avatar: { avatar_240: 'https://cdn.example.com/deleted_240.png' },
          department_ids: ['od_ops'],
        },
      },
    });
    assert.equal(normalizedDeleted.user?.attributes?.email, 'deleted@corp.example');
    assert.equal(normalizedDeleted.user?.attributes?.avatarUrl, 'https://cdn.example.com/deleted_240.png');
  });

  test('Mock provider personas and DEFAULT_SYNTHETIC_USERS expose synthetic profile fields', async () => {
    const mockProvider = createMockIdentityProvider();

    const analyst = mockProvider.resolvePersonaIdentity('synth-analyst');
    assert.ok(analyst !== null);
    assert.equal(analyst.departmentId, 'dept_analytics');
    assert.equal(analyst.departmentName, 'Analytics Department');
    assert.equal(analyst.avatarUrl, '/avatars/synth-analyst.svg');
    assert.ok(typeof analyst.email === 'string' && analyst.email.includes('@'));

    const admin = mockProvider.resolvePersonaIdentity('synth-admin');
    assert.ok(admin !== null);
    assert.equal(admin.departmentId, 'dept_platform');
    assert.equal(admin.departmentName, 'Platform Department');
    assert.equal(admin.avatarUrl, '/avatars/synth-admin.svg');
    assert.ok(typeof admin.email === 'string' && admin.email.includes('@'));

    const viewer = mockProvider.resolvePersonaIdentity('synth-viewer');
    assert.ok(viewer !== null);
    assert.equal(viewer.departmentId, 'dept_operations');
    assert.equal(viewer.departmentName, 'Operations Department');
    assert.equal(viewer.avatarUrl, '/avatars/synth-viewer.svg');
    assert.ok(typeof viewer.email === 'string' && viewer.email.includes('@'));

    const syncedUsers = await mockProvider.syncUsers!();
    const syncedAnalyst = syncedUsers.find((u) => u.userId === 'usr_synth_analyst');
    assert.equal(syncedAnalyst?.attributes?.email, analyst.email);
    assert.equal(syncedAnalyst?.attributes?.avatarUrl, '/avatars/synth-analyst.svg');
  });

  test('OrgSync & session stores propagate departmentName, email, avatarUrl without bumping permVersion on profile/dept-name-only changes', async () => {
    const store = new InMemoryOrgDirectoryStore();
    const controlPlane = new InMemoryControlPlaneStore();
    const sessionBridge = new ControlPlaneSessionStoreBridge(controlPlane);
    const mockProvider = createMockIdentityProvider();

    const service = new OrgSyncService({
      provider: mockProvider,
      store,
      sessionStore: sessionBridge,
      nowMs: () => 1_765_000_000_000,
    });

    store.upsertDepartment({
      deptId: 'feishu_dept:od_eng',
      parentDeptId: 'dept_root',
      name: 'Platform Engineering',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
      externalProvider: 'feishu',
      isDeleted: false,
      lastEventTs: 100,
      lastEventId: 'e1',
      unresolvedParent: false,
    });

    const absentUserBase: AuthUserIdentity = {
      userId: 'feishu:on_absent',
      displayName: 'Absent User',
      email: 'absent@corp.example',
      avatarUrl: 'https://cdn.example.com/absent.png',
      departmentId: 'feishu_dept:od_eng',
      departmentName: 'Stale Login Name',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'on_absent',
    };
    const absentResolved = service.resolveEffectiveIdentity(absentUserBase);
    assert.equal(absentResolved.allowed, true);
    assert.equal(absentResolved.identity.departmentName, 'Platform Engineering');
    assert.equal(absentResolved.identity.email, 'absent@corp.example');
    assert.equal(absentResolved.identity.avatarUrl, 'https://cdn.example.com/absent.png');

    store.upsertUser({
      userId: 'feishu:on_moved',
      displayName: 'Moved User',
      primaryDeptId: 'feishu_dept:od_missing',
      status: 'active',
      externalProvider: 'feishu',
      externalSubjectId: 'on_moved',
      attributes: {
        deptIds: ['feishu_dept:od_missing'],
        roles: ['platform_user'],
        email: 'moved.dir@corp.example',
      },
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_missing'],
      deptIds: ['feishu_dept:od_missing'],
      roles: ['platform_user'],
      permVersion: 2,
      isSynthetic: false,
      lastEventTs: 200,
      lastEventId: 'e2',
    });
    const movedResolved = service.resolveEffectiveIdentity({
      ...absentUserBase,
      userId: 'feishu:on_moved',
      externalSubjectId: 'on_moved',
      departmentId: 'feishu_dept:od_eng',
      departmentName: 'Stale Old Dept',
      avatarUrl: 'https://cdn.example.com/base_avatar.png',
    });
    assert.equal(movedResolved.allowed, true);
    assert.equal(movedResolved.identity.departmentId, 'feishu_dept:od_missing');
    assert.equal(movedResolved.identity.departmentName, undefined);
    assert.equal(movedResolved.identity.email, 'moved.dir@corp.example');
    assert.equal(movedResolved.identity.avatarUrl, 'https://cdn.example.com/base_avatar.png');

    await service.applyEvent({
      eventId: 'evt_dept_root',
      eventType: 'department.created',
      eventTs: 1_000,
      providerId: 'feishu',
      isSynthetic: false,
      department: {
        deptId: 'dept_root',
        externalId: '0',
        parentDeptId: null,
        name: 'Organization Root',
      },
    });
    await service.applyEvent({
      eventId: 'evt_dept_sales',
      eventType: 'department.created',
      eventTs: 1_001,
      providerId: 'feishu',
      isSynthetic: false,
      department: {
        deptId: 'feishu_dept:od_sales',
        externalId: 'od_sales',
        parentDeptId: 'dept_root',
        name: 'Sales Team',
      },
    });
    await service.applyEvent({
      eventId: 'evt_user_alice_create',
      eventType: 'user.created',
      eventTs: 1_002,
      providerId: 'feishu',
      isSynthetic: false,
      user: {
        userId: 'feishu:on_alice',
        externalSubjectId: 'on_alice',
        displayName: 'Alice',
        primaryDeptId: 'feishu_dept:od_sales',
        deptIds: ['feishu_dept:od_sales'],
        status: 'active',
        roles: ['platform_user'],
        attributes: {
          email: 'alice.v1@corp.example',
          avatarUrl: 'https://cdn.example.com/alice_v1.png',
        },
      },
    });

    const aliceBaseIdentity = service.resolveEffectiveIdentity({
      userId: 'feishu:on_alice',
      displayName: 'Alice',
      departmentId: 'feishu_dept:od_sales',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_sales'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'on_alice',
    }).identity;
    assert.equal(aliceBaseIdentity.departmentName, 'Sales Team');
    assert.equal(aliceBaseIdentity.email, 'alice.v1@corp.example');
    assert.equal(aliceBaseIdentity.avatarUrl, 'https://cdn.example.com/alice_v1.png');

    const aliceSession = sessionBridge.createSession({
      providerId: 'feishu',
      user: aliceBaseIdentity,
      ttlMs: 3_600_000,
    });
    const initialPermHash = aliceSession.permHash;
    assert.equal(
      initialPermHash,
      computeUserPermHash(aliceBaseIdentity, 1),
    );

    const profileReceipt = await service.applyEvent({
      eventId: 'evt_user_alice_profile',
      eventType: 'user.updated',
      eventTs: 1_003,
      providerId: 'feishu',
      isSynthetic: false,
      user: {
        userId: 'feishu:on_alice',
        externalSubjectId: 'on_alice',
        displayName: 'Alice',
        primaryDeptId: 'feishu_dept:od_sales',
        deptIds: ['feishu_dept:od_sales'],
        status: 'active',
        roles: ['platform_user'],
        attributes: {
          email: 'alice.v2@corp.example',
          avatarUrl: 'https://cdn.example.com/alice_v2.png',
        },
      },
    });
    assert.equal(profileReceipt.applied, true);
    assert.equal(profileReceipt.syncedSessions, 1);
    assert.equal(store.getUser('feishu:on_alice')?.permVersion, 1);
    assert.equal(sessionBridge.getSession(aliceSession.sessionId)?.permVersion, 1);
    assert.equal(sessionBridge.getSession(aliceSession.sessionId)?.permHash, initialPermHash);
    assert.equal(
      sessionBridge.getSession(aliceSession.sessionId)?.user.email,
      'alice.v2@corp.example',
    );
    assert.equal(
      sessionBridge.getSession(aliceSession.sessionId)?.user.avatarUrl,
      'https://cdn.example.com/alice_v2.png',
    );

    const renameReceipt = await service.applyEvent({
      eventId: 'evt_dept_sales_rename',
      eventType: 'department.updated',
      eventTs: 1_004,
      providerId: 'feishu',
      isSynthetic: false,
      department: {
        deptId: 'feishu_dept:od_sales',
        externalId: 'od_sales',
        parentDeptId: 'dept_root',
        name: 'Enterprise Sales',
      },
    });
    assert.equal(renameReceipt.applied, true);
    assert.equal(renameReceipt.syncedSessions, 1);
    assert.deepEqual(renameReceipt.affectedUserIds, ['feishu:on_alice']);
    assert.equal(store.getUser('feishu:on_alice')?.permVersion, 1);
    assert.equal(sessionBridge.getSession(aliceSession.sessionId)?.permHash, initialPermHash);
    assert.equal(
      sessionBridge.getSession(aliceSession.sessionId)?.user.departmentName,
      'Enterprise Sales',
    );

    await sessionBridge.flush();
    const persisted = await controlPlane.getSession(aliceSession.sessionId);
    assert.equal(persisted?.user.departmentName, 'Enterprise Sales');
    assert.equal(persisted?.user.email, 'alice.v2@corp.example');
    assert.equal(persisted?.user.avatarUrl, 'https://cdn.example.com/alice_v2.png');

    const memSessionStore = new InMemorySessionStore();
    const fullStore = new InMemoryOrgDirectoryStore();
    const fullMock = createMockIdentityProvider({
      initialDepartments: [
        {
          deptId: 'dept_root',
          parentDeptId: null,
          name: 'Organization Root',
          ancestorDeptIds: ['dept_root'],
        },
        {
          deptId: 'dept_fin',
          parentDeptId: 'dept_root',
          name: 'Finance v1',
          ancestorDeptIds: ['dept_root', 'dept_fin'],
        },
      ],
      initialUsers: [
        {
          userId: 'mock:u_fin',
          displayName: 'Fin User',
          primaryDeptId: 'dept_fin',
          status: 'active',
          externalProvider: 'mock',
          externalSubjectId: 'u_fin',
          attributes: {
            deptIds: ['dept_fin'],
            roles: ['platform_user'],
            email: 'fin.v1@synthetic.local',
            avatarUrl: '/avatars/fin_v1.svg',
            isSynthetic: true,
          },
        },
      ],
    });
    const fullService = new OrgSyncService({
      provider: fullMock,
      store: fullStore,
      sessionStore: memSessionStore,
    });
    await fullService.reconcileFull();
    const finSess = memSessionStore.createSession({
      providerId: 'mock',
      user: {
        userId: 'mock:u_fin',
        displayName: 'Fin User',
        email: 'fin.v1@synthetic.local',
        avatarUrl: '/avatars/fin_v1.svg',
        departmentId: 'dept_fin',
        departmentName: 'Finance v1',
        ancestorDeptIds: ['dept_root', 'dept_fin'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        isSynthetic: true,
      },
      ttlMs: 3_600_000,
    });
    const finHashBefore = finSess.permHash;

    fullMock.setSyntheticDepartments([
      {
        deptId: 'dept_root',
        parentDeptId: null,
        name: 'Organization Root',
        ancestorDeptIds: ['dept_root'],
      },
      {
        deptId: 'dept_fin',
        parentDeptId: 'dept_root',
        name: 'Finance v2',
        ancestorDeptIds: ['dept_root', 'dept_fin'],
      },
    ]);
    fullMock.setSyntheticUsers([
      {
        userId: 'mock:u_fin',
        displayName: 'Fin User',
        primaryDeptId: 'dept_fin',
        status: 'active',
        externalProvider: 'mock',
        externalSubjectId: 'u_fin',
        attributes: {
          deptIds: ['dept_fin'],
          roles: ['platform_user'],
          email: 'fin.v2@synthetic.local',
          avatarUrl: '/avatars/fin_v2.svg',
          isSynthetic: true,
        },
      },
    ]);
    const fullReport = await fullService.reconcileFull();
    assert.equal(fullReport.usersUpdated, 1);
    assert.equal(fullReport.sessionsSynced, 1);
    assert.equal(fullStore.getUser('mock:u_fin')?.permVersion, 1);
    assert.equal(memSessionStore.getSession(finSess.sessionId)?.permHash, finHashBefore);
    assert.equal(memSessionStore.getSession(finSess.sessionId)?.user.departmentName, 'Finance v2');
    assert.equal(memSessionStore.getSession(finSess.sessionId)?.user.email, 'fin.v2@synthetic.local');
    assert.equal(memSessionStore.getSession(finSess.sessionId)?.user.avatarUrl, '/avatars/fin_v2.svg');

    const f4SessionStore = new InMemorySessionStore();
    const f4DirStore = new InMemoryOrgDirectoryStore();
    const f4Provider = createMockIdentityProvider({
      initialDepartments: [
        {
          deptId: 'dept_root',
          parentDeptId: null,
          name: 'Organization Root',
          ancestorDeptIds: ['dept_root'],
        },
        {
          deptId: 'dept_temp',
          parentDeptId: 'dept_root',
          name: 'Temp Dept',
          ancestorDeptIds: ['dept_root', 'dept_temp'],
        },
      ],
      initialUsers: [
        {
          userId: 'feishu:on_f4_login_only',
          displayName: 'Login Only Email',
          primaryDeptId: 'dept_new_later',
          status: 'active',
          externalProvider: 'feishu',
          externalSubjectId: 'on_f4_login_only',
          attributes: { deptIds: ['dept_new_later'], roles: ['platform_user'] },
        },
        {
          userId: 'feishu:on_f4_org_owned',
          displayName: 'Org Owned Email',
          primaryDeptId: 'dept_temp',
          status: 'active',
          externalProvider: 'feishu',
          externalSubjectId: 'on_f4_org_owned',
          attributes: {
            deptIds: ['dept_temp'],
            roles: ['platform_user'],
            email: 'org.owned@corp.example',
          },
        },
      ],
    });
    const f4Service = new OrgSyncService({
      provider: f4Provider,
      store: f4DirStore,
      sessionStore: f4SessionStore,
    });
    await f4Service.reconcileFull();

    const sessLoginOnly = f4SessionStore.createSession({
      providerId: 'feishu',
      user: {
        userId: 'feishu:on_f4_login_only',
        displayName: 'Login Only Email',
        email: 'userinfo@example.com',
        avatarUrl: 'https://cdn.example.com/userinfo.png',
        departmentId: 'dept_new_later',
        ancestorDeptIds: ['dept_root', 'dept_new_later'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        isSynthetic: false,
      },
      ttlMs: 3_600_000,
    });
    const sessOrgOwned = f4SessionStore.createSession({
      providerId: 'feishu',
      user: {
        userId: 'feishu:on_f4_org_owned',
        displayName: 'Org Owned Email',
        email: 'org.owned@corp.example',
        departmentId: 'dept_temp',
        departmentName: 'Temp Dept',
        ancestorDeptIds: ['dept_root', 'dept_temp'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        isSynthetic: false,
      },
      ttlMs: 3_600_000,
    });

    f4Provider.setSyntheticDepartments([
      {
        deptId: 'dept_root',
        parentDeptId: null,
        name: 'Organization Root',
        ancestorDeptIds: ['dept_root'],
      },
      {
        deptId: 'dept_new_later',
        parentDeptId: 'dept_root',
        name: 'Newly Created Dept',
        ancestorDeptIds: ['dept_root', 'dept_new_later'],
      },
    ]);
    f4Provider.setSyntheticUsers([
      {
        userId: 'feishu:on_f4_login_only',
        displayName: 'Login Only Email',
        primaryDeptId: 'dept_new_later',
        status: 'active',
        externalProvider: 'feishu',
        externalSubjectId: 'on_f4_login_only',
        attributes: { deptIds: ['dept_new_later'], roles: ['platform_user'] },
      },
      {
        userId: 'feishu:on_f4_org_owned',
        displayName: 'Org Owned Email',
        primaryDeptId: 'dept_temp',
        status: 'active',
        externalProvider: 'feishu',
        externalSubjectId: 'on_f4_org_owned',
        attributes: { deptIds: ['dept_temp'], roles: ['platform_user'] },
      },
    ]);
    await f4Service.reconcileFull();

    const updatedLoginOnly = f4SessionStore.getSession(sessLoginOnly.sessionId)!.user;
    assert.equal(updatedLoginOnly.departmentName, 'Newly Created Dept');
    assert.equal(updatedLoginOnly.email, 'userinfo@example.com');
    assert.equal(updatedLoginOnly.avatarUrl, 'https://cdn.example.com/userinfo.png');

    const updatedOrgOwned = f4SessionStore.getSession(sessOrgOwned.sessionId)!.user;
    assert.equal(updatedOrgOwned.departmentName, undefined);
    assert.equal('departmentName' in updatedOrgOwned, false);
    assert.equal(updatedOrgOwned.email, undefined);
    assert.equal('email' in updatedOrgOwned, false);

    f4Provider.setSyntheticDepartments([
      {
        deptId: 'dept_root',
        parentDeptId: null,
        name: 'Organization Root',
        ancestorDeptIds: ['dept_root'],
      },
      {
        deptId: 'dept_new_later',
        parentDeptId: 'dept_root',
        name: 'Newly Created Dept',
        ancestorDeptIds: ['dept_root', 'dept_new_later'],
      },
      {
        deptId: 'dept_temp',
        parentDeptId: 'dept_root',
        name: 'Restored Temp Dept',
        ancestorDeptIds: ['dept_root', 'dept_temp'],
      },
    ]);
    await f4Service.reconcileFull();
    assert.equal(
      f4SessionStore.getSession(sessOrgOwned.sessionId)!.user.departmentName,
      'Restored Temp Dept',
    );
  });

  test('Platform server Feishu OAuth callback, /api/auth/session, and /api/auth/refresh return enriched & synced profile', async () => {
    const controlPlane = new InMemoryControlPlaneStore();
    const orgStore = new ControlPlaneOrgDirectoryBridge(controlPlane);
    const sessionStore = new ControlPlaneSessionStoreBridge(controlPlane);

    const feishuFetch: typeof fetch = async (input) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
        return new Response(
          JSON.stringify({
            code: 0,
            access_token: 'u_at_e2e',
            refresh_token: 'u_rt_e2e',
            expires_in: 3600,
          }),
        );
      }
      if (parsed.pathname === '/open-apis/authen/v1/user_info') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              union_id: 'on_e2e_1',
              name: 'Casey Park',
              email: 'casey@example.com',
              avatar_middle: 'https://cdn.example.com/casey_mid.png',
            },
          }),
        );
      }
      if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't_e2e', expire: 7200 }),
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/users/on_e2e_1') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              user: {
                union_id: 'on_e2e_1',
                enterprise_email: 'casey.park@corp.example',
                department_ids: ['od_product'],
              },
            },
          }),
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/departments/od_product') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              department: {
                open_department_id: 'od_product',
                parent_department_id: '0',
                name: 'Product Strategy',
              },
            },
          }),
        );
      }
      throw new Error(`Unexpected URL: ${parsed.pathname}`);
    };

    const config = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      FEISHU_APP_ID: 'cli_e2e_profile',
      FEISHU_APP_SECRET: 'sec_e2e_profile',
      FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    });

    const provider = createFeishuIdentityProvider({
      appId: config.feishu!.appId,
      appSecret: config.feishu!.appSecret,
      redirectUri: config.feishu!.redirectUri,
      fetchImpl: feishuFetch,
    });

    await withServer(
      {
        auth: { config, provider, sessionStore },
        orgSync: { store: orgStore },
        controlPlane: { store: controlPlane },
      },
      async (baseUrl) => {
        const loginRes = await fetch(`${baseUrl}/api/auth/feishu/login?returnTo=/`, {
          redirect: 'manual',
        });
        assert.equal(loginRes.status, 302);
        const state = new URL(loginRes.headers.get('location') ?? '').searchParams.get('state') ?? '';
        const txCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_oauth_tx');

        const cbRes = await fetch(
          `${baseUrl}/api/auth/feishu/callback?code=code_e2e&state=${encodeURIComponent(state)}`,
          { redirect: 'manual', headers: { cookie: txCookie } },
        );
        assert.equal(cbRes.status, 302);
        const sidCookie = extractCookiePair(cbRes.headers.getSetCookie(), 'bi_sid');

        const sessionRes1 = await fetch(`${baseUrl}/api/auth/session`, {
          headers: { cookie: sidCookie },
        });
        assert.equal(sessionRes1.status, 200);
        const sessionBody1 = (await sessionRes1.json()) as { user: AuthUserIdentity };
        assert.equal(sessionBody1.user.email, 'casey@example.com');
        assert.equal(sessionBody1.user.avatarUrl, 'https://cdn.example.com/casey_mid.png');
        assert.equal(sessionBody1.user.departmentId, 'feishu_dept:od_product');
        assert.equal(sessionBody1.user.departmentName, 'Product Strategy');
        assert.deepEqual(sessionBody1.user.ancestorDeptIds, ['dept_root', 'feishu_dept:od_product']);

        orgStore.upsertDepartment({
          deptId: 'feishu_dept:od_product',
          parentDeptId: 'dept_root',
          name: 'Product & Growth',
          ancestorDeptIds: ['dept_root', 'feishu_dept:od_product'],
          externalProvider: 'feishu',
          isDeleted: false,
          lastEventTs: 5_000,
          lastEventId: 'evt_dept_rename_e2e',
          unresolvedParent: false,
        });
        orgStore.upsertUser({
          userId: 'feishu:on_e2e_1',
          displayName: 'Casey Park',
          primaryDeptId: 'feishu_dept:od_product',
          status: 'active',
          externalProvider: 'feishu',
          externalSubjectId: 'on_e2e_1',
          attributes: {
            deptIds: ['feishu_dept:od_product'],
            roles: ['platform_user'],
            email: 'casey.updated@corp.example',
            avatarUrl: 'https://cdn.example.com/casey_new.png',
          },
          ancestorDeptIds: ['dept_root', 'feishu_dept:od_product'],
          deptIds: ['feishu_dept:od_product'],
          roles: ['platform_user'],
          permVersion: 1,
          isSynthetic: false,
          lastEventTs: 5_001,
          lastEventId: 'evt_user_profile_e2e',
        });

        orgStore.upsertDepartment({
          deptId: 'feishu_dept:od_growth',
          parentDeptId: 'dept_root',
          name: 'Growth Division',
          ancestorDeptIds: ['dept_root', 'feishu_dept:od_growth'],
          externalProvider: 'feishu',
          isDeleted: false,
          lastEventTs: 5_002,
          lastEventId: 'evt_dept_growth_e2e',
          unresolvedParent: false,
        });
        orgStore.upsertUser({
          userId: 'feishu:on_e2e_1',
          displayName: 'Casey Park',
          primaryDeptId: 'feishu_dept:od_growth',
          status: 'active',
          externalProvider: 'feishu',
          externalSubjectId: 'on_e2e_1',
          attributes: {
            deptIds: ['feishu_dept:od_growth'],
            roles: ['platform_admin'],
            email: 'casey.updated@corp.example',
            avatarUrl: 'https://cdn.example.com/casey_new.png',
          },
          ancestorDeptIds: ['dept_root', 'feishu_dept:od_growth'],
          deptIds: ['feishu_dept:od_growth'],
          roles: ['platform_admin'],
          permVersion: 3,
          isSynthetic: false,
          lastEventTs: 5_003,
          lastEventId: 'evt_user_perm_e2e',
        });

        const sessionRes2 = await fetch(`${baseUrl}/api/auth/session`, {
          headers: { cookie: sidCookie },
        });
        assert.equal(sessionRes2.status, 200);
        const sessionBody2 = (await sessionRes2.json()) as { user: AuthUserIdentity };
        assert.equal(sessionBody2.user.departmentId, 'feishu_dept:od_growth');
        assert.equal(sessionBody2.user.departmentName, 'Growth Division');
        assert.equal(sessionBody2.user.email, 'casey.updated@corp.example');
        assert.equal(sessionBody2.user.avatarUrl, 'https://cdn.example.com/casey_new.png');
        assert.equal(sessionBody2.user.permVersion, 3);
        assert.deepEqual(sessionBody2.user.roles, ['platform_admin']);

        const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
          method: 'POST',
          headers: { origin: baseUrl, cookie: sidCookie },
        });
        assert.equal(refreshRes.status, 200);
        const refreshBody = (await refreshRes.json()) as {
          accessToken: string;
          user: AuthUserIdentity;
          permHash: string;
        };
        assert.equal(refreshBody.user.departmentId, 'feishu_dept:od_growth');
        assert.equal(refreshBody.user.departmentName, 'Growth Division');
        assert.equal(refreshBody.user.email, 'casey.updated@corp.example');
        assert.equal(refreshBody.user.avatarUrl, 'https://cdn.example.com/casey_new.png');
        assert.equal(refreshBody.user.permVersion, 3);
        assert.deepEqual(refreshBody.user.roles, ['platform_admin']);
        assert.equal(
          refreshBody.permHash,
          computeUserPermHash(refreshBody.user, 1),
        );
        const verifiedJwt = verifyAccessJwt(refreshBody.accessToken, TEST_SECRET);
        assert.equal(verifiedJwt.ok, true);
        if (verifiedJwt.ok) {
          assert.equal(verifiedJwt.claims.pv, 3);
          assert.deepEqual(verifiedJwt.claims.roles, ['platform_admin']);
        }

        orgStore.upsertUser({
          userId: 'feishu:on_e2e_1',
          displayName: 'Casey Park',
          primaryDeptId: 'feishu_dept:od_growth',
          status: 'inactive',
          externalProvider: 'feishu',
          externalSubjectId: 'on_e2e_1',
          attributes: {
            deptIds: ['feishu_dept:od_growth'],
            roles: ['platform_admin'],
            email: 'casey.updated@corp.example',
            avatarUrl: 'https://cdn.example.com/casey_new.png',
          },
          ancestorDeptIds: ['dept_root', 'feishu_dept:od_growth'],
          deptIds: ['feishu_dept:od_growth'],
          roles: ['platform_admin'],
          permVersion: 4,
          isSynthetic: false,
          lastEventTs: 5_004,
          lastEventId: 'evt_user_inactive_e2e',
        });

        const inactiveSessionRes = await fetch(`${baseUrl}/api/auth/session`, {
          headers: { cookie: sidCookie },
        });
        assert.equal(inactiveSessionRes.status, 403);
        const inactiveBody = (await inactiveSessionRes.json()) as {
          ok: boolean;
          code: string;
          action: string;
        };
        assert.equal(inactiveBody.ok, false);
        assert.equal(inactiveBody.code, 'SESSION_REVOKED');
        assert.equal(inactiveBody.action, 'PURGE_LOCAL_CACHE');
        const clearedSid = inactiveSessionRes.headers
          .getSetCookie()
          .find((c) => c.startsWith('bi_sid='));
        assert.ok(clearedSid?.includes('Max-Age=0'));
      },
    );
  });

  test('Mock SSO session/refresh profile fields and PostgresControlPlaneStore syncUserSessions parity', async () => {
    const mockConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    });

    await withServer({ auth: { config: mockConfig } }, async (baseUrl) => {
      const loginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ personaId: 'synth-analyst' }),
      });
      assert.equal(loginRes.status, 200);
      const sidCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_sid');
      const loginBody = (await loginRes.json()) as { user: AuthUserIdentity };
      assert.equal(loginBody.user.email, 'alex.chen@synthetic.local');
      assert.equal(loginBody.user.departmentName, 'Analytics Department');
      assert.equal(loginBody.user.avatarUrl, '/avatars/synth-analyst.svg');

      const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: sidCookie },
      });
      assert.equal(sessionRes.status, 200);
      const sessionBody = (await sessionRes.json()) as { user: AuthUserIdentity };
      assert.equal(sessionBody.user.email, 'alex.chen@synthetic.local');
      assert.equal(sessionBody.user.departmentName, 'Analytics Department');
      assert.equal(sessionBody.user.avatarUrl, '/avatars/synth-analyst.svg');

      const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: { origin: baseUrl, cookie: sidCookie },
      });
      assert.equal(refreshRes.status, 200);
      const refreshBody = (await refreshRes.json()) as { user: AuthUserIdentity };
      assert.equal(refreshBody.user.email, 'alex.chen@synthetic.local');
      assert.equal(refreshBody.user.departmentName, 'Analytics Department');
      assert.equal(refreshBody.user.avatarUrl, '/avatars/synth-analyst.svg');
    });

    let storedSnapshot: AuthUserIdentity = {
      userId: 'feishu:on_pg_1',
      displayName: 'PG User',
      email: 'old@corp.example',
      avatarUrl: 'https://cdn.example.com/old.png',
      departmentId: 'feishu_dept:od_old',
      departmentName: 'Old Dept',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_old'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: false,
    };

    const executor: PgSqlExecutor = {
      async query<TRow = Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ): Promise<PgQueryResult<TRow>> {
        if (sql.includes('SELECT session_id, user_snapshot_json')) {
          return {
            rows: [
              {
                session_id: 'sess_pg_1',
                user_snapshot_json: storedSnapshot,
              } as unknown as TRow,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('UPDATE auth.auth_session')) {
          storedSnapshot = JSON.parse(String(params[1])) as AuthUserIdentity;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('UPDATE auth.auth_security_epoch')) {
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };
    const pool: PgPoolLike = {
      query: executor.query,
      async withTransaction<T>(fn: (tx: PgSqlExecutor) => Promise<T>): Promise<T> {
        return fn(executor);
      },
    };
    const pgStore = new PostgresControlPlaneStore(pool, { tokenEncryptionSecret: TEST_SECRET });
    const updatedCount = await pgStore.syncUserSessions(
      'feishu:on_pg_1',
      {
        departmentId: 'feishu_dept:od_new',
        departmentName: 'New Dept',
        ancestorDeptIds: ['dept_root', 'feishu_dept:od_new'],
        permVersion: 2,
        email: 'new@corp.example',
        avatarUrl: 'https://cdn.example.com/new.png',
      },
      'hash_v2',
    );
    assert.equal(updatedCount, 1);
    assert.equal(storedSnapshot.departmentId, 'feishu_dept:od_new');
    assert.equal(storedSnapshot.departmentName, 'New Dept');
    assert.equal(storedSnapshot.email, 'new@corp.example');
    assert.equal(storedSnapshot.avatarUrl, 'https://cdn.example.com/new.png');

    await pgStore.syncUserSessions(
      'feishu:on_pg_1',
      {
        departmentId: 'feishu_dept:od_unmapped',
        ancestorDeptIds: ['dept_root', 'feishu_dept:od_unmapped'],
        permVersion: 3,
      },
      'hash_v3',
    );
    assert.equal(storedSnapshot.departmentId, 'feishu_dept:od_unmapped');
    assert.equal(storedSnapshot.departmentName, undefined);
    assert.equal('departmentName' in storedSnapshot, false);
  });
});
