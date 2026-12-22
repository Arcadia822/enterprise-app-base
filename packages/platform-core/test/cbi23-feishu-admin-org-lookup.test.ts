import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import {
  createFeishuIdentityProvider,
  InMemoryOrgDirectoryStore,
  OrgSyncService,
  resolveAuthConfigFromEnv,
  runOrgSyncCli,
} from '../src/index.ts';

const TEST_SECRET = 'cbi23-feishu-admin-org-lookup-secret-32b';

describe('@local-bi/platform-core CBI-23 Feishu Admin Emails & Org-Tree Reverse Lookup', () => {
  test('FEISHU_ADMIN_EMAILS parses case-insensitive deduplicated CSV, coexists with FEISHU_ADMIN_SUBJECT_IDS, and wires server --help + org-sync CLI', async () => {
    const config = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      FEISHU_APP_ID: 'cli_cbi23_cfg',
      FEISHU_APP_SECRET: 'sec_cbi23_cfg',
      FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
      AUTH_SESSION_SECRET: TEST_SECRET,
      FEISHU_ADMIN_SUBJECT_IDS: ' on_subj_admin , ou_subj_admin ',
      FEISHU_ADMIN_EMAILS: ' Alice.Admin@Example.COM , bob@example.com, alice.admin@example.com ,  ',
    });

    assert.deepEqual(config.feishu?.adminSubjectIds, ['on_subj_admin', 'ou_subj_admin']);
    assert.deepEqual(config.feishu?.adminEmails, ['alice.admin@example.com', 'bob@example.com']);

    const provider = createFeishuIdentityProvider({
      appId: config.feishu!.appId,
      appSecret: config.feishu!.appSecret,
      redirectUri: config.feishu!.redirectUri,
      adminSubjectIds: config.feishu!.adminSubjectIds,
      adminEmails: config.feishu!.adminEmails,
      deptSyncStrategy: 'fetch_child',
      userSyncStrategy: 'users',
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_admin', expire: 7200 }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/users') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    union_id: 'on_email_ent',
                    name: 'Ent Email Admin',
                    enterprise_email: 'ALICE.ADMIN@example.com',
                    department_ids: ['od_1'],
                  },
                  {
                    union_id: 'on_email_plain',
                    name: 'Plain Email Admin',
                    email: 'Bob@Example.COM',
                    department_ids: ['od_1'],
                  },
                  {
                    union_id: 'on_subj_admin',
                    name: 'Subject Admin',
                    email: 'notadmin@example.com',
                    department_ids: ['od_1'],
                  },
                  {
                    union_id: 'on_regular',
                    name: 'Regular User',
                    enterprise_email: 'regular@example.com',
                    department_ids: ['od_1'],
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
    const byId = new Map(users.map((u) => [u.externalSubjectId, u]));
    assert.deepEqual(byId.get('on_email_ent')?.attributes?.roles, ['platform_admin']);
    assert.deepEqual(byId.get('on_email_plain')?.attributes?.roles, ['platform_admin']);
    assert.deepEqual(byId.get('on_subj_admin')?.attributes?.roles, ['platform_admin']);
    assert.deepEqual(byId.get('on_regular')?.attributes?.roles, ['platform_user']);

    const evEntAdmin = provider.normalizeOrgEvent!({
      header: { event_id: 'ev_ent', event_type: 'contact.user.created_v3', create_time: '1765000001' },
      event: { object: { union_id: 'on_ev_1', name: 'Ev 1', enterprise_email: 'Alice.Admin@EXAMPLE.com' } },
    });
    const evPlainAdmin = provider.normalizeOrgEvent!({
      header: { event_id: 'ev_plain', event_type: 'contact.user.updated_v3', create_time: '1765000002' },
      event: { object: { union_id: 'on_ev_2', name: 'Ev 2', email: 'bob@example.com' } },
    });
    const evRegular = provider.normalizeOrgEvent!({
      header: { event_id: 'ev_reg', event_type: 'contact.user.created_v3', create_time: '1765000003' },
      event: { object: { union_id: 'on_ev_3', name: 'Ev 3', email: 'user@example.com' } },
    });
    assert.deepEqual(evEntAdmin.user?.roles, ['platform_admin']);
    assert.deepEqual(evPlainAdmin.user?.roles, ['platform_admin']);
    assert.deepEqual(evRegular.user?.roles, ['platform_user']);

    const serverHelpRaw = execFileSync(
      'bun',
      [resolve(process.cwd(), 'apps/api/src/server.ts'), '--help'],
      { encoding: 'utf8' },
    );
    const serverHelp = JSON.parse(serverHelpRaw) as { env: string[] };
    assert.ok(serverHelp.env.includes('FEISHU_ADMIN_SUBJECT_IDS'));
    assert.ok(serverHelp.env.includes('FEISHU_ADMIN_EMAILS'));

    const apiServer = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('content-type', 'application/json');
      if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 't_cli', expire: 7200 }));
        return;
      }
      if (url.pathname === '/open-apis/contact/v3/departments/0/children') {
        res.end(
          JSON.stringify({
            code: 0,
            data: { has_more: false, items: [{ open_department_id: 'od_cli', parent_department_id: '0', name: 'CLI Dept' }] },
          }),
        );
        return;
      }
      if (url.pathname === '/open-apis/contact/v3/departments/od_cli/children') {
        res.end(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        return;
      }
      if (url.pathname === '/open-apis/contact/v3/users/find_by_department') {
        const deptId = url.searchParams.get('department_id');
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items:
                deptId === 'od_cli'
                  ? [
                      {
                        union_id: 'on_cli_admin',
                        name: 'CLI Email Admin',
                        enterprise_email: 'CLI.Admin@Example.COM',
                        department_ids: ['od_cli'],
                      },
                    ]
                  : [],
            },
          }),
        );
        return;
      }
      if (url.pathname === '/open-apis/contact/v3/departments') {
        res.end(
          JSON.stringify({
            code: 0,
            data: { has_more: false, items: [{ open_department_id: 'od_cli', parent_department_id: '0', name: 'CLI Dept' }] },
          }),
        );
        return;
      }
      if (url.pathname === '/open-apis/contact/v3/users') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  union_id: 'on_cli_admin',
                  name: 'CLI Email Admin',
                  enterprise_email: 'CLI.Admin@Example.COM',
                  department_ids: ['od_cli'],
                },
              ],
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: 404 }));
    });
    await new Promise<void>((resolveListen) => apiServer.listen(0, '127.0.0.1', resolveListen));
    const addr = apiServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi23-cli-'));
    try {
      const outPath = join(tmpDir, 'org-snap.json');
      const code = await runOrgSyncCli(['reconcile', '--provider', 'feishu', '--out', outPath], {
        env: {
          FEISHU_APP_ID: 'cli_cli',
          FEISHU_APP_SECRET: 'sec_cli',
          FEISHU_OPEN_API_BASE_URL: `http://127.0.0.1:${port}`,
          FEISHU_ADMIN_EMAILS: ' cli.admin@example.com , cli.admin@example.com ',
        },
        stdout: () => {},
        stderr: () => {},
      });
      assert.equal(code, 0);
      const snapshot = JSON.parse(readFileSync(outPath, 'utf8')) as {
        users: Array<{ externalSubjectId: string; attributes: { roles: string[] } }>;
      };
      const cliUser = snapshot.users.find((u) => u.externalSubjectId === 'on_cli_admin');
      assert.deepEqual(cliUser?.attributes.roles, ['platform_admin']);
    } finally {
      apiServer.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Org-tree reverse lookup traverses L1->L2 with fetch_child=false, pagination, bounded concurrency, and L2 specificity', async () => {
    let activeRequests = 0;
    let maxActiveRequests = 0;
    const seenUrls: string[] = [];

    const provider = createFeishuIdentityProvider({
      appId: 'cli_tree_1',
      appSecret: 'sec_tree_1',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      orgTreeConcurrency: 2,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        seenUrls.push(url);
        const parsed = new URL(url);

        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_tree', expire: 7200 }));
        }

        activeRequests += 1;
        maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
        await new Promise((r) => setTimeout(r, 0));
        try {
          if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
            assert.equal(parsed.searchParams.get('fetch_child'), 'false');
            assert.equal(parsed.searchParams.get('department_id_type'), 'open_department_id');
            assert.equal(parsed.searchParams.get('page_size'), '50');
            const pt = parsed.searchParams.get('page_token');
            if (!pt) {
              return new Response(
                JSON.stringify({
                  code: 0,
                  data: {
                    has_more: true,
                    page_token: 'p_root_2',
                    items: [{ open_department_id: 'od_l1_eng', name: 'Engineering' }],
                  },
                }),
              );
            }
            assert.equal(pt, 'p_root_2');
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    { open_department_id: 'od_l1_sales', name: 'Sales' },
                    { open_department_id: 'od_l1_ops', name: 'Ops' },
                  ],
                },
              }),
            );
          }

          if (parsed.pathname === '/open-apis/contact/v3/departments/od_l1_eng/children') {
            assert.equal(parsed.searchParams.get('fetch_child'), 'false');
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

          if (
            parsed.pathname === '/open-apis/contact/v3/departments/od_l1_sales/children' ||
            parsed.pathname === '/open-apis/contact/v3/departments/od_l1_ops/children' ||
            parsed.pathname === '/open-apis/contact/v3/departments/od_l2_bi/children'
          ) {
            return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
          }

          if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
            const deptId = parsed.searchParams.get('department_id');
            const pt = parsed.searchParams.get('page_token');
            if (deptId === 'od_l1_eng') {
              if (!pt) {
                return new Response(
                  JSON.stringify({
                    code: 0,
                    data: {
                      has_more: true,
                      page_token: 'p_eng_2',
                      items: [
                        {
                          open_id: 'ou_multi',
                          union_id: 'on_multi',
                          user_id: 'u_multi',
                          name: 'Multi Dept User',
                          email: 'multi.fallback@example.com',
                          avatar: { avatar_72: 'https://cdn.example.com/multi_72.png' },
                        },
                      ],
                    },
                  }),
                );
              }
              assert.equal(pt, 'p_eng_2');
              return new Response(
                JSON.stringify({
                  code: 0,
                  data: {
                    has_more: false,
                    items: [{ open_id: 'ou_l1_only', union_id: 'on_l1_only', name: 'L1 Only' }],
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
                        open_id: 'ou_multi',
                        union_id: 'on_multi',
                        enterprise_email: 'multi.ent@example.com',
                      },
                    ],
                  },
                }),
              );
            }
            return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
          }

          throw new Error(`Unexpected URL: ${url}`);
        } finally {
          activeRequests -= 1;
        }
      },
    });

    const index = await provider.getOrgTreeMemberIndex!();
    assert.equal(maxActiveRequests, 2, `Expected max concurrency === 2, got ${maxActiveRequests}`);
    assert.equal(index.size, 2);

    const multi = index.get('ou_multi');
    assert.ok(multi);
    assert.equal(multi.primaryDeptId, 'feishu_dept:od_l2_bi');
    assert.equal(multi.primaryDeptRawId, 'od_l2_bi');
    assert.equal(multi.primaryL1DeptId, 'feishu_dept:od_l1_eng');
    assert.equal(multi.primaryL1DeptName, 'Engineering');
    assert.equal(multi.primaryL2DeptId, 'feishu_dept:od_l2_bi');
    assert.equal(multi.primaryL2DeptName, 'BI Platform');
    assert.deepEqual(multi.departmentPath, ['Engineering', 'BI Platform']);
    assert.deepEqual(multi.ancestorDeptIds, [
      'dept_root',
      'feishu_dept:od_l1_eng',
      'feishu_dept:od_l2_bi',
    ]);
    assert.equal(multi.email, 'multi.ent@example.com');
    assert.equal(multi.avatarUrl, 'https://cdn.example.com/multi_72.png');
    assert.equal(multi.userId, 'u_multi');

    const l1Only = index.get('ou_l1_only');
    assert.ok(l1Only);
    assert.equal(l1Only.primaryDeptId, 'feishu_dept:od_l1_eng');
    assert.deepEqual(l1Only.departmentPath, ['Engineering']);
    assert.equal(l1Only.primaryL2DeptId, undefined);
    assert.ok(seenUrls.some((u) => u.includes('fetch_child=false')));
  });

  test('Org-tree cache TTL, forceRefresh, ttl=0, singleflight dedup, partial error degradation, and root non-poisoning', async () => {
    let clockMs = 1_000;
    let rootBuildCount = 0;
    let rootShouldFail = true;
    let rootGate: Promise<void> | null = null;
    let releaseRootGate: (() => void) | null = null;
    let notifyRootEntered: (() => void) | null = null;

    const provider = createFeishuIdentityProvider({
      appId: 'cli_cache',
      appSecret: 'sec_cache',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      orgTreeCacheTtlMs: 5_000,
      nowMs: () => clockMs,
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_cache', expire: 7200 }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          rootBuildCount += 1;
          notifyRootEntered?.();
          if (rootGate) {
            await rootGate;
          }
          if (rootShouldFail) {
            return new Response(JSON.stringify({ code: 500, msg: 'root fail' }), { status: 500 });
          }
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  { open_department_id: 'od_ok', name: 'Healthy Dept' },
                  { open_department_id: 'od_bad_children', name: 'Broken Children Dept' },
                ],
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_bad_children/children') {
          return new Response('not-json', { status: 200 });
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_ok/children') {
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
          const deptId = parsed.searchParams.get('department_id');
          if (deptId === 'od_bad_children') {
            throw new Error('Network drop');
          }
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [{ open_id: 'ou_healthy', union_id: 'on_healthy', name: 'Healthy Member' }],
              },
            }),
          );
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });

    const emptyOnRootFail = await provider.getOrgTreeMemberIndex!();
    assert.equal(emptyOnRootFail.size, 0);
    assert.equal(rootBuildCount, 1);

    rootShouldFail = false;
    let rootEnteredResolve!: () => void;
    const rootEntered = new Promise<void>((res) => {
      rootEnteredResolve = res;
    });
    notifyRootEntered = rootEnteredResolve;
    rootGate = new Promise<void>((res) => {
      releaseRootGate = res;
    });
    const concurrentBuild = Promise.all([
      provider.getOrgTreeMemberIndex!(),
      provider.getOrgTreeMemberIndex!(),
      provider.getOrgTreeMemberIndex!(),
    ]);
    await rootEntered;
    releaseRootGate!();
    rootGate = null;
    notifyRootEntered = null;
    const [m1, m2, m3] = await concurrentBuild;
    assert.equal(rootBuildCount, 2);
    assert.equal(m1.size, 1);
    assert.equal(m2.get('ou_healthy')?.primaryDeptId, 'feishu_dept:od_ok');
    assert.equal(m3.get('ou_healthy')?.name, 'Healthy Member');

    clockMs = 5_999;
    await provider.getOrgTreeMemberIndex!();
    assert.equal(rootBuildCount, 2);

    clockMs = 6_000;
    rootShouldFail = true;
    const stalePreserved = await provider.getOrgTreeMemberIndex!();
    assert.equal(rootBuildCount, 3);
    assert.equal(stalePreserved.get('ou_healthy')?.primaryDeptId, 'feishu_dept:od_ok');

    rootShouldFail = false;
    const refreshed = await provider.getOrgTreeMemberIndex!({ forceRefresh: true });
    assert.equal(rootBuildCount, 4);
    assert.equal(refreshed.size, 1);

    let zeroTtlBuilds = 0;
    const noCacheProvider = createFeishuIdentityProvider({
      appId: 'cli_nocache',
      appSecret: 'sec_nocache',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      orgTreeCacheTtlMs: 0,
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_nc', expire: 7200 }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          zeroTtlBuilds += 1;
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });
    await noCacheProvider.getOrgTreeMemberIndex!();
    await noCacheProvider.getOrgTreeMemberIndex!();
    assert.equal(zeroTtlBuilds, 2);
  });

  test('exchangeAuthCodeForSession hydrates department & email from org-tree index + personEmailFallbackMap and promotes FEISHU_ADMIN_EMAILS', async () => {
    for (const userIdType of ['union_id', 'open_id'] as const) {
      const provider = createFeishuIdentityProvider({
        appId: `cli_hydrate_${userIdType}`,
        appSecret: 'sec_hydrate',
        redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
        userIdType,
        adminEmails: ['hydrated.admin@example.com'],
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
                  union_id: 'on_hyd_1',
                  open_id: 'ou_hyd_1',
                  user_id: 'u_hyd_1',
                  name: 'Hydrated Admin',
                },
              }),
            );
          }
          if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
            return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_hyd', expire: 7200 }));
          }
          if (parsed.pathname.startsWith('/open-apis/contact/v3/users/find_by_department')) {
            const deptId = parsed.searchParams.get('department_id');
            if (deptId === 'od_l2_fin') {
              return new Response(
                JSON.stringify({
                  code: 0,
                  data: {
                    has_more: false,
                    items: [
                      {
                        open_id: 'ou_hyd_1',
                        union_id: 'on_hyd_1',
                        user_id: 'u_hyd_1',
                        name: 'Hydrated Admin',
                        enterprise_email: 'Hydrated.Admin@Example.COM',
                        avatar: { avatar_240: 'https://cdn.example.com/hyd_240.png' },
                      },
                    ],
                  },
                }),
              );
            }
            return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
          }
          if (parsed.pathname.startsWith('/open-apis/contact/v3/users/')) {
            return new Response(
              JSON.stringify({
                code: 0,
                data: { user: { union_id: 'on_hyd_1', open_id: 'ou_hyd_1', department_ids: ['0'] } },
              }),
            );
          }
          if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: { has_more: false, items: [{ open_department_id: 'od_l1_corp', name: 'Corporate' }] },
              }),
            );
          }
          if (parsed.pathname === '/open-apis/contact/v3/departments/od_l1_corp/children') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: { has_more: false, items: [{ open_department_id: 'od_l2_fin', name: 'Finance BI' }] },
              }),
            );
          }
          if (parsed.pathname === '/open-apis/contact/v3/departments/od_l2_fin/children') {
            return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
          }
          throw new Error(`Unexpected URL: ${parsed.pathname}`);
        },
      });

      // Prewarm the org-tree cache: login hydrates from a warm cache but never crawls it.
      await provider.getOrgTreeMemberIndex!();
      const session = await provider.exchangeAuthCodeForSession!(
        'code_hyd',
        'http://localhost:3000/api/auth/feishu/callback',
      );
      const expectedSubj = userIdType === 'union_id' ? 'on_hyd_1' : 'ou_hyd_1';
      assert.equal(session.user.externalSubjectId, expectedSubj);
      assert.equal(session.user.departmentId, 'feishu_dept:od_l2_fin');
      assert.equal(session.user.departmentName, 'Corporate / Finance BI');
      assert.deepEqual(session.user.ancestorDeptIds, [
        'dept_root',
        'feishu_dept:od_l1_corp',
        'feishu_dept:od_l2_fin',
      ]);
      assert.equal(session.user.email, 'Hydrated.Admin@Example.COM');
      assert.equal(session.user.avatarUrl, 'https://cdn.example.com/hyd_240.png');
      assert.deepEqual(session.user.roles, ['platform_admin']);
    }

    const fallbackProvider = createFeishuIdentityProvider({
      appId: 'cli_fb_map',
      appSecret: 'sec_fb_map',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      adminEmails: ['fallback.admin@example.com'],
      personEmailFallbackMap: {
        'Display Only Spoof': 'Fallback.Admin@Example.com',
        on_immutable_fb: 'Fallback.Admin@Example.com',
      },
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_fb', expires_in: 3600 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          const authHeader = '';
          void authHeader;
          return new Response(
            JSON.stringify({ code: 0, data: { union_id: 'on_spoof', name: '  Display Only Spoof  ' } }),
          );
        }
        return new Response(JSON.stringify({ code: 500 }), { status: 500 });
      },
    });

    const displayOnlySession = await fallbackProvider.exchangeAuthCodeForSession!(
      'code_fb_display',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(displayOnlySession.user.email, 'Fallback.Admin@Example.com');
    assert.deepEqual(displayOnlySession.user.roles, ['platform_user']);

    const immutableFallbackProvider = createFeishuIdentityProvider({
      appId: 'cli_fb_imm',
      appSecret: 'sec_fb_imm',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      adminEmails: ['fallback.admin@example.com'],
      personEmailFallbackMap: {
        on_immutable_fb: 'Fallback.Admin@Example.com',
      },
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_fb2', expires_in: 3600 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({ code: 0, data: { union_id: 'on_immutable_fb', name: 'Immutable Match' } }),
          );
        }
        return new Response(JSON.stringify({ code: 500 }), { status: 500 });
      },
    });

    const immSession = await immutableFallbackProvider.exchangeAuthCodeForSession!(
      'code_fb_imm',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    assert.equal(immSession.user.email, 'Fallback.Admin@Example.com');
    assert.deepEqual(immSession.user.roles, ['platform_admin']);
  });

  test('syncUsers find_by_department falls back to extDeptId when item.department_ids is omitted or ["0"]', async () => {
    const provider = createFeishuIdentityProvider({
      appId: 'cli_sync_fb',
      appSecret: 'sec_sync_fb',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      deptSyncStrategy: 'children_bfs',
      userSyncStrategy: 'find_by_department',
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_sync', expire: 7200 }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { has_more: false, items: [{ open_department_id: 'od_sales', name: 'Sales' }] },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_sales/children') {
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
          const deptId = parsed.searchParams.get('department_id');
          if (deptId === '0') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [{ union_id: 'on_sales_1', name: 'Sales Rep' }],
                },
              }),
            );
          }
          if (deptId === 'od_sales') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    { union_id: 'on_sales_1', name: 'Sales Rep' },
                    { union_id: 'on_sales_2', name: 'Sales Lead', department_ids: [] },
                    { union_id: 'on_sales_3', name: 'Sales Root Marker', department_ids: ['0'] },
                  ],
                },
              }),
            );
          }
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });

    const users = await provider.syncUsers!();
    const byId = new Map(users.map((u) => [u.externalSubjectId, u]));
    assert.equal(byId.get('on_sales_1')?.primaryDeptId, 'feishu_dept:od_sales');
    assert.deepEqual(byId.get('on_sales_1')?.attributes?.deptIds, ['feishu_dept:od_sales']);
    assert.equal(byId.get('on_sales_2')?.primaryDeptId, 'feishu_dept:od_sales');
    assert.deepEqual(byId.get('on_sales_2')?.attributes?.deptIds, ['feishu_dept:od_sales']);
    assert.equal(byId.get('on_sales_3')?.primaryDeptId, 'feishu_dept:od_sales');
    assert.deepEqual(byId.get('on_sales_3')?.attributes?.deptIds, ['feishu_dept:od_sales']);
  });

  test('OrgSyncService.resolveEffectiveIdentity retains FEISHU_ADMIN_EMAILS and hydrated dept over stale orgStore record', () => {
    const provider = createFeishuIdentityProvider({
      appId: 'cli_reconcile_cr1',
      appSecret: 'sec_reconcile_cr1',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      adminEmails: ['ops.admin@example.com'],
    });
    const store = new InMemoryOrgDirectoryStore();
    store.upsertDepartment({
      deptId: 'dept_root',
      parentDeptId: null,
      name: 'Organization Root',
      ancestorDeptIds: ['dept_root'],
      externalProvider: 'feishu',
      isDeleted: false,
      lastEventTs: 100,
      lastEventId: 'ev_root',
      unresolvedParent: false,
    });
    store.upsertUser({
      userId: 'feishu:on_stale_admin',
      displayName: 'Ops Admin',
      primaryDeptId: 'dept_root',
      status: 'active',
      externalProvider: 'feishu',
      externalSubjectId: 'on_stale_admin',
      ancestorDeptIds: ['dept_root'],
      deptIds: ['dept_root'],
      roles: ['platform_user'],
      permVersion: 3,
      isSynthetic: false,
      lastEventTs: 100,
      lastEventId: 'ev_u1',
      attributes: { email: 'Ops.Admin@Example.com' },
    });
    store.upsertUser({
      userId: 'feishu:on_revoked_admin',
      displayName: 'Regular User',
      primaryDeptId: 'feishu_dept:od_sales',
      status: 'active',
      externalProvider: 'feishu',
      externalSubjectId: 'on_revoked_admin',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_sales'],
      deptIds: ['feishu_dept:od_sales'],
      roles: ['platform_user'],
      permVersion: 2,
      isSynthetic: false,
      lastEventTs: 100,
      lastEventId: 'ev_u2',
      attributes: { email: 'regular@example.com' },
    });

    const orgSync = new OrgSyncService({ provider, store });

    const adminResolved = orgSync.resolveEffectiveIdentity({
      userId: 'feishu:on_stale_admin',
      displayName: 'Ops Admin',
      email: 'Ops.Admin@Example.com',
      departmentId: 'feishu_dept:od_l2_bi',
      departmentName: 'Engineering / BI Platform',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_l1_eng', 'feishu_dept:od_l2_bi'],
      roles: ['platform_admin'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'on_stale_admin',
    });
    assert.equal(adminResolved.allowed, true);
    assert.deepEqual(adminResolved.identity.roles, ['platform_admin']);
    assert.equal(adminResolved.identity.departmentId, 'feishu_dept:od_l2_bi');
    assert.equal(adminResolved.identity.departmentName, 'Engineering / BI Platform');
    assert.deepEqual(adminResolved.identity.ancestorDeptIds, [
      'dept_root',
      'feishu_dept:od_l1_eng',
      'feishu_dept:od_l2_bi',
    ]);

    const nonAdminResolved = orgSync.resolveEffectiveIdentity({
      userId: 'feishu:on_revoked_admin',
      displayName: 'Regular User',
      email: 'regular@example.com',
      departmentId: 'feishu_dept:od_sales',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_sales'],
      roles: ['platform_admin'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'on_revoked_admin',
    });
    assert.equal(nonAdminResolved.allowed, true);
    assert.deepEqual(nonAdminResolved.identity.roles, ['platform_user']);

    store.upsertUser({
      userId: 'feishu:on_spoof_name',
      displayName: 'Ops Admin',
      primaryDeptId: 'feishu_dept:od_sales',
      status: 'active',
      externalProvider: 'feishu',
      externalSubjectId: 'on_spoof_name',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_sales'],
      deptIds: ['feishu_dept:od_sales'],
      roles: ['platform_user'],
      permVersion: 1,
      isSynthetic: false,
      lastEventTs: 100,
      lastEventId: 'ev_u3',
      attributes: {},
    });
    const spoofResolved = orgSync.resolveEffectiveIdentity({
      userId: 'feishu:on_spoof_name',
      displayName: 'Ops Admin',
      email: 'ops.admin@example.com',
      departmentId: 'feishu_dept:od_sales',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_sales'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'on_spoof_name',
    });
    assert.equal(spoofResolved.allowed, true);
    assert.deepEqual(spoofResolved.identity.roles, ['platform_user']);
  });

  test('Org-tree lookup non-poisoning on all find_by_department failure, 401 token refresh, generation race guard, and equal-depth tie-breaker', async () => {
    let clockMs = 1_000;
    let memberFail = true;
    let childrenCalls = 0;
    const memberFailProvider = createFeishuIdentityProvider({
      appId: 'cli_mem_fail',
      appSecret: 'sec_mem_fail',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      orgTreeCacheTtlMs: 5_000,
      nowMs: () => clockMs,
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_mf', expire: 7200 }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          childrenCalls += 1;
          return new Response(
            JSON.stringify({
              code: 0,
              data: { has_more: false, items: [{ open_department_id: 'od_1', name: 'Dept 1' }] },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_1/children') {
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
          if (memberFail) {
            return new Response(JSON.stringify({ code: 500 }), { status: 500 });
          }
          return new Response(
            JSON.stringify({
              code: 0,
              data: { has_more: false, items: [{ open_id: 'ou_m1', name: 'M1' }] },
            }),
          );
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });

    const coldFail = await memberFailProvider.getOrgTreeMemberIndex!();
    assert.equal(coldFail.size, 0);
    assert.equal(childrenCalls, 1);

    memberFail = false;
    const recovered = await memberFailProvider.getOrgTreeMemberIndex!();
    assert.equal(childrenCalls, 2);
    assert.equal(recovered.get('ou_m1')?.primaryDeptId, 'feishu_dept:od_1');

    clockMs = 6_000;
    memberFail = true;
    const warmPreserved = await memberFailProvider.getOrgTreeMemberIndex!();
    assert.equal(childrenCalls, 3);
    assert.equal(warmPreserved.get('ou_m1')?.primaryDeptId, 'feishu_dept:od_1');

    let tokenCounter = 0;
    let orgTreeAuthHeader: string | null = null;
    const tokenRefreshProvider = createFeishuIdentityProvider({
      appId: 'cli_401_tree',
      appSecret: 'sec_401_tree',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: async (input, init) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_at_401', expires_in: 3600 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({ code: 0, data: { union_id: 'on_401_tree', open_id: 'ou_401_tree', name: '401 User' } }),
          );
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          tokenCounter += 1;
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: `t_fresh_${tokenCounter}`, expire: 7200 }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/on_401_tree') {
          return new Response(JSON.stringify({ code: 99991663, msg: 'expired' }), { status: 401 });
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          orgTreeAuthHeader = new Headers(init?.headers).get('authorization');
          return new Response(
            JSON.stringify({
              code: 0,
              data: { has_more: false, items: [{ open_department_id: 'od_tree_ok', name: 'Recovered Dept' }] },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_tree_ok/children') {
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [{ open_id: 'ou_401_tree', union_id: 'on_401_tree', email: '401@example.com' }],
              },
            }),
          );
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });
    const session401 = await tokenRefreshProvider.exchangeAuthCodeForSession!(
      'code_401',
      'http://localhost:3000/api/auth/feishu/callback',
    );
    // Contact v3 401 degradation: login completes with base identity and does NOT crawl org tree.
    assert.equal(session401.user.departmentId, 'dept_root');
    assert.equal(session401.user.email, undefined);
    assert.equal(orgTreeAuthHeader, null);
    const index401 = await tokenRefreshProvider.getOrgTreeMemberIndex!();
    assert.equal(tokenCounter, 2);
    assert.equal(orgTreeAuthHeader, 'Bearer t_fresh_2');
    assert.equal(index401.get('ou_401_tree')?.primaryDeptId, 'feishu_dept:od_tree_ok');
    assert.equal(index401.get('ou_401_tree')?.email, '401@example.com');

    let buildSeq = 0;
    let releaseBuildA!: () => void;
    let markBuildAEntered!: () => void;
    const buildAEntered = new Promise<void>((resolveEntered) => {
      markBuildAEntered = resolveEntered;
    });
    const buildAGate = new Promise<void>((resolveGate) => {
      releaseBuildA = resolveGate;
    });
    const raceProvider = createFeishuIdentityProvider({
      appId: 'cli_gen_race',
      appSecret: 'sec_gen_race',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_race', expire: 7200 }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          buildSeq += 1;
          const mySeq = buildSeq;
          if (mySeq === 1) {
            markBuildAEntered();
            await buildAGate;
            return new Response(
              JSON.stringify({
                code: 0,
                data: { has_more: false, items: [{ open_department_id: 'od_stale_a', name: 'Stale A' }] },
              }),
            );
          }
          return new Response(
            JSON.stringify({
              code: 0,
              data: { has_more: false, items: [{ open_department_id: 'od_fresh_b', name: 'Fresh B' }] },
            }),
          );
        }
        if (parsed.pathname.endsWith('/children')) {
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
          const deptId = parsed.searchParams.get('department_id');
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [{ open_id: 'ou_race', name: deptId === 'od_fresh_b' ? 'Fresh Name' : 'Stale Name' }],
              },
            }),
          );
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });
    const buildAPromise = raceProvider.getOrgTreeMemberIndex!();
    await buildAEntered;
    const buildBResult = await raceProvider.getOrgTreeMemberIndex!({ forceRefresh: true });
    assert.equal(buildBResult.get('ou_race')?.primaryDeptId, 'feishu_dept:od_fresh_b');
    releaseBuildA();
    await buildAPromise;
    const cachedAfterRace = await raceProvider.getOrgTreeMemberIndex!();
    assert.equal(cachedAfterRace.get('ou_race')?.primaryDeptId, 'feishu_dept:od_fresh_b');
    assert.equal(cachedAfterRace.get('ou_race')?.name, 'Fresh Name');

    for (const [firstToSettle, secondToSettle] of [
      ['od_beta', 'od_alpha'],
      ['od_alpha', 'od_beta'],
    ] as const) {
      let releaseSecond!: () => void;
      const secondGate = new Promise<void>((res) => {
        releaseSecond = res;
      });
      const tieProvider = createFeishuIdentityProvider({
        appId: `cli_tie_${firstToSettle}`,
        appSecret: 'sec_tie',
        redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
        orgTreeConcurrency: 2,
        fetchImpl: async (input) => {
          const parsed = new URL(typeof input === 'string' ? input : input.toString());
          if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
            return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_tie', expire: 7200 }));
          }
          if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    { open_department_id: 'od_beta', name: 'Beta' },
                    { open_department_id: 'od_alpha', name: 'Alpha' },
                  ],
                },
              }),
            );
          }
          if (parsed.pathname.endsWith('/children')) {
            return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
          }
          if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
            const deptId = parsed.searchParams.get('department_id');
            if (deptId === firstToSettle) {
              queueMicrotask(() => releaseSecond());
            } else if (deptId === secondToSettle) {
              await secondGate;
            }
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      open_id: 'ou_tie',
                      name: 'Tie User',
                      ...(deptId === 'od_beta' ? { email: 'tie@example.com' } : {}),
                    },
                  ],
                },
              }),
            );
          }
          throw new Error(`Unexpected URL: ${parsed.pathname}`);
        },
      });
      const tieIndex = await tieProvider.getOrgTreeMemberIndex!();
      const entry = tieIndex.get('ou_tie');
      assert.equal(entry?.primaryDeptRawId, 'od_alpha');
      assert.equal(entry?.primaryDeptId, 'feishu_dept:od_alpha');
      assert.equal(entry?.email, 'tie@example.com');
    }
  });
});
