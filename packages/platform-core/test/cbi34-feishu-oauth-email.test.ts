import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import type { ApiDomainExtension, AuthUserIdentity, ColumnWhitelist } from '@local-bi/contracts';
import {
  ControlPlaneOrgDirectoryBridge,
  ControlPlaneSessionStoreBridge,
  createFeishuIdentityProvider,
  createPlatformServer,
  InMemoryControlPlaneStore,
  resolveAuthConfigFromEnv,
  type PlatformServerOptions,
} from '../src/index.ts';

const TEST_SECRET = 'cbi34-feishu-oauth-email-test-secret-32b';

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
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi34-oauth-email-'));
  const server = createPlatformServer({
    domainExtension: SAMPLE_EXTENSION,
    lakeRoot,
    auth: options.auth,
    orgSync: options.orgSync,
    controlPlane: options.controlPlane,
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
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

describe('@local-bi/platform-core CBI-34 Feishu OAuth Scope & Email Extraction', () => {
  test('buildAuthorizeUrl defaults scope and wires FEISHU_OAUTH_SCOPES overrides cleanly', async () => {
    const baseEnv = {
      AUTH_PROVIDER: 'feishu',
      FEISHU_APP_ID: 'cli_scope_test',
      FEISHU_APP_SECRET: 'sec_scope_test',
      FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    };

    const defaultCfg = resolveAuthConfigFromEnv(baseEnv);
    assert.equal(defaultCfg.feishu?.oauthScopes, '');

    const blankCfg = resolveAuthConfigFromEnv({
      ...baseEnv,
      FEISHU_OAUTH_SCOPES: '   \t\n  ',
    });
    assert.equal(blankCfg.feishu?.oauthScopes, '');

    const customCfg = resolveAuthConfigFromEnv({
      ...baseEnv,
      FEISHU_OAUTH_SCOPES: '  offline_access   contact:user.email:readonly \t contact:user.base_info:readonly  ',
    });
    assert.equal(
      customCfg.feishu?.oauthScopes,
      'offline_access contact:user.email:readonly contact:user.base_info:readonly',
    );

    const directDefaultProvider = createFeishuIdentityProvider({
      appId: 'cli_direct',
      appSecret: 'sec_direct',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
    });
    const directDefaultUrl = new URL(
      directDefaultProvider.buildAuthorizeUrl!({
        state: 'st_1',
        codeChallenge: 'cc_1',
        redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      }),
    );
    assert.equal(directDefaultUrl.searchParams.has('scope'), false);

    const directBlankProvider = createFeishuIdentityProvider({
      appId: 'cli_direct_blank',
      appSecret: 'sec_direct_blank',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      oauthScopes: '   ',
    });
    const directBlankUrl = new URL(
      directBlankProvider.buildAuthorizeUrl!({
        state: 'st_2',
        codeChallenge: 'cc_2',
        redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      }),
    );
    assert.equal(directBlankUrl.searchParams.has('scope'), false);

    await withServer({ auth: { config: customCfg } }, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/auth/feishu/login?returnTo=/`, {
        redirect: 'manual',
      });
      assert.equal(res.status, 302);
      const location = new URL(res.headers.get('location') ?? '');
      assert.equal(
        location.searchParams.get('scope'),
        'offline_access contact:user.email:readonly contact:user.base_info:readonly',
      );
    });

    const serverHelpRaw = execFileSync(
      'bun',
      [resolve(process.cwd(), 'apps/api/src/server.ts'), '--help'],
      { encoding: 'utf8' },
    );
    const serverHelp = JSON.parse(serverHelpRaw) as { env: string[] };
    assert.ok(serverHelp.env.includes('FEISHU_OAUTH_SCOPES'));

    const envExample = readFileSync(resolve(process.cwd(), '.env.example'), 'utf8');
    assert.ok(envExample.includes('FEISHU_OAUTH_SCOPES='));
    assert.equal(
      envExample.includes('FEISHU_OAUTH_SCOPES=offline_access contact:user.email:readonly'),
      false,
    );
  });

  test('exchangeAuthCodeForSession and /api/auth/session consistently extract email || enterprise_email across all paths', async () => {
    const scenarios: readonly {
      readonly name: string;
      readonly subjectId: string;
      readonly userInfo: Record<string, unknown>;
      readonly contactUser: Record<string, unknown>;
      readonly orgTreeMember?: Record<string, unknown>;
      readonly warmOrgTree?: boolean;
      readonly expectedEmail: string;
    }[] = [
      {
        name: 'personal email only in user_info',
        subjectId: 'on_personal_only',
        userInfo: {
          union_id: 'on_personal_only',
          name: 'Personal Only',
          email: 'personal.only@example.com',
        },
        contactUser: {
          union_id: 'on_personal_only',
          department_ids: ['od_eng'],
        },
        expectedEmail: 'personal.only@example.com',
      },
      {
        name: 'enterprise_email only when personal email is blank/absent',
        subjectId: 'on_ent_only',
        userInfo: {
          union_id: 'on_ent_only',
          name: 'Enterprise Only',
          email: '   ',
          enterprise_email: 'ent.only@corp.example',
        },
        contactUser: {
          union_id: 'on_ent_only',
          email: '',
          department_ids: ['od_eng'],
        },
        expectedEmail: 'ent.only@corp.example',
      },
      {
        name: 'both email and enterprise_email present in user_info and Contact v3 (email wins)',
        subjectId: 'on_both_present',
        userInfo: {
          union_id: 'on_both_present',
          name: 'Both Present',
          email: 'user.info@example.com',
          enterprise_email: 'user.info.ent@corp.example',
        },
        contactUser: {
          union_id: 'on_both_present',
          email: 'contact.personal@example.com',
          enterprise_email: 'contact.ent@corp.example',
          department_ids: ['od_eng'],
        },
        expectedEmail: 'contact.personal@example.com',
      },
      {
        name: 'user_info personal email beats Contact v3 enterprise_email when Contact v3 lacks email',
        subjectId: 'on_userinfo_email_vs_contact_ent',
        userInfo: {
          union_id: 'on_userinfo_email_vs_contact_ent',
          name: 'UserInfo Email',
          email: 'userinfo.primary@example.com',
        },
        contactUser: {
          union_id: 'on_userinfo_email_vs_contact_ent',
          enterprise_email: 'contact.ent.only@corp.example',
          department_ids: ['od_eng'],
        },
        expectedEmail: 'userinfo.primary@example.com',
      },
      {
        name: 'org-tree hydration supplies email || enterprise_email when user_info and Contact v3 omit email',
        subjectId: 'on_org_tree_email',
        userInfo: {
          union_id: 'on_org_tree_email',
          open_id: 'ou_org_tree_email',
          name: 'Org Tree Email',
        },
        contactUser: {
          union_id: 'on_org_tree_email',
          open_id: 'ou_org_tree_email',
          department_ids: ['0'],
        },
        orgTreeMember: {
          union_id: 'on_org_tree_email',
          open_id: 'ou_org_tree_email',
          name: 'Org Tree Email',
          email: 'tree.personal@example.com',
          enterprise_email: 'tree.ent@corp.example',
        },
        warmOrgTree: true,
        expectedEmail: 'tree.personal@example.com',
      },
    ];

    for (const scenario of scenarios) {
      const controlPlane = new InMemoryControlPlaneStore();
      const orgStore = new ControlPlaneOrgDirectoryBridge(controlPlane);
      const sessionStore = new ControlPlaneSessionStoreBridge(controlPlane);

      const config = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'feishu',
        FEISHU_APP_ID: 'cli_email_paths',
        FEISHU_APP_SECRET: 'sec_email_paths',
        FEISHU_REDIRECT_URI: 'http://localhost:3000/api/auth/feishu/callback',
        AUTH_SESSION_SECRET: TEST_SECRET,
        COOKIE_SECURE: 'false',
      });

      const provider = createFeishuIdentityProvider({
        appId: config.feishu!.appId,
        appSecret: config.feishu!.appSecret,
        redirectUri: config.feishu!.redirectUri,
        oauthScopes: config.feishu!.oauthScopes,
        orgTreeCacheTtlMs: 60_000,
        fetchImpl: async (input) => {
          const parsed = new URL(typeof input === 'string' ? input : input.toString());
          if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
            return new Response(JSON.stringify({ code: 0, access_token: 'u_at', expires_in: 3600 }));
          }
          if (parsed.pathname === '/open-apis/authen/v1/user_info') {
            return new Response(JSON.stringify({ code: 0, data: scenario.userInfo }));
          }
          if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
            return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_at', expire: 7200 }));
          }
          if (parsed.pathname === `/open-apis/contact/v3/users/${scenario.subjectId}`) {
            return new Response(JSON.stringify({ code: 0, data: { user: scenario.contactUser } }));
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
          if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [{ open_department_id: 'od_eng', name: 'Engineering' }],
                },
              }),
            );
          }
          if (parsed.pathname === '/open-apis/contact/v3/departments/od_eng/children') {
            return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
          }
          if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: scenario.orgTreeMember ? [scenario.orgTreeMember] : [],
                },
              }),
            );
          }
          throw new Error(`Unexpected URL for ${scenario.name}: ${parsed.pathname}`);
        },
      });

      if (scenario.warmOrgTree) {
        // Login only reads a warm org-tree cache (O(1)); it never triggers a crawl itself.
        await provider.getOrgTreeMemberIndex!();
      }
      const directExchange = await provider.exchangeAuthCodeForSession!(
        'code_direct',
        'http://localhost:3000/api/auth/feishu/callback',
      );
      assert.equal(
        directExchange.user.email,
        scenario.expectedEmail,
        `${scenario.name}: session.user.email mismatch`,
      );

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
            `${baseUrl}/api/auth/feishu/callback?code=code_srv&state=${encodeURIComponent(state)}`,
            { redirect: 'manual', headers: { cookie: txCookie } },
          );
          assert.equal(cbRes.status, 302);
          const sidCookie = extractCookiePair(cbRes.headers.getSetCookie(), 'bi_sid');

          const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
            headers: { cookie: sidCookie },
          });
          assert.equal(sessionRes.status, 200);
          const sessionBody = (await sessionRes.json()) as { user: AuthUserIdentity };
          assert.equal(
            sessionBody.user.email,
            scenario.expectedEmail,
            `${scenario.name}: /api/auth/session user.email mismatch`,
          );
        },
      );
    }
  });

  test('getOrgTreeMemberIndex, syncUsers, and normalizeOrgEvent consistently extract email || enterprise_email', async () => {
    const provider = createFeishuIdentityProvider({
      appId: 'cli_dir_email',
      appSecret: 'sec_dir_email',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      deptSyncStrategy: 'fetch_child',
      userSyncStrategy: 'users',
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_dir', expire: 7200 }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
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
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    open_id: 'ou_both',
                    union_id: 'on_both',
                    name: 'Both Emails',
                    email: 'both.personal@example.com',
                    enterprise_email: 'both.ent@corp.example',
                  },
                  {
                    open_id: 'ou_ent',
                    union_id: 'on_ent',
                    name: 'Ent Fallback',
                    email: ' ',
                    enterprise_email: 'ent.fallback@corp.example',
                  },
                ],
              },
            }),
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
                    union_id: 'on_sync_both',
                    name: 'Sync Both',
                    email: 'sync.personal@example.com',
                    enterprise_email: 'sync.ent@corp.example',
                    department_ids: ['od_1'],
                  },
                  {
                    union_id: 'on_sync_ent',
                    name: 'Sync Ent',
                    enterprise_email: 'sync.only.ent@corp.example',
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

    const treeIndex = await provider.getOrgTreeMemberIndex!();
    assert.equal(treeIndex.get('ou_both')?.email, 'both.personal@example.com');
    assert.equal(treeIndex.get('ou_ent')?.email, 'ent.fallback@corp.example');

    const syncedUsers = await provider.syncUsers!();
    const byId = new Map(syncedUsers.map((u) => [u.externalSubjectId, u]));
    assert.equal(byId.get('on_sync_both')?.attributes?.email, 'sync.personal@example.com');
    assert.equal(byId.get('on_sync_ent')?.attributes?.email, 'sync.only.ent@corp.example');

    const evtBoth = provider.normalizeOrgEvent!({
      header: { event_id: 'e1', event_type: 'contact.user.created_v3', create_time: '1765000010' },
      event: {
        object: {
          union_id: 'on_ev_both',
          name: 'Ev Both',
          email: 'ev.personal@example.com',
          enterprise_email: 'ev.ent@corp.example',
        },
      },
    });
    assert.equal(evtBoth.user?.attributes?.email, 'ev.personal@example.com');

    const evtDeletedFallback = provider.normalizeOrgEvent!({
      header: { event_id: 'e2', event_type: 'contact.user.deleted_v3', create_time: '1765000011' },
      event: {
        object: { union_id: 'on_ev_del' },
        old_object: {
          name: 'Ev Del',
          email: 'old.personal@example.com',
          enterprise_email: 'old.ent@corp.example',
        },
      },
    });
    assert.equal(evtDeletedFallback.user?.attributes?.email, 'old.personal@example.com');
  });
});
