import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  ColumnWhitelist,
  DirectoryUsersResponse,
  OrgDirectoryResponse,
} from '@local-bi/contracts';
import {
  ControlPlaneOrgDirectoryBridge,
  ControlPlaneSessionStoreBridge,
  createFeishuIdentityProvider,
  createPlatformRequestHandler,
  createPlatformServer,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  OrgSyncService,
  resolveAuthConfigFromEnv,
  verifyAndDecryptFeishuWebhook,
  type PlatformServerOptions,
} from '../src/index.ts';

const TEST_SECRET = 'cbi40-feishu-org-sync-test-secret-32b!';
const ORIGIN = 'http://localhost:3000';
const TEST_ENCRYPT_KEY = 'cbi40-webhook-encrypt-key-secret';
const TEST_VERIFY_TOKEN = 'cbi40-webhook-verify-token-secret';

const TEST_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
  },
};

function makeDomainExtension(): ApiDomainExtension {
  return {
    domainId: 'acme-bi',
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
}

function encryptFeishuEvent(payload: unknown, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, encrypted]).toString('base64');
}

function signFeishuWebhookRequest(
  rawBody: string,
  encryptKey: string,
  timestampSec: number,
  nonce = 'nonce-cbi40-1',
): Record<string, string> {
  const ts = String(timestampSec);
  const sig = createHash('sha256')
    .update(`${ts}${nonce}${encryptKey}${rawBody}`, 'utf8')
    .digest('hex');
  return {
    'content-type': 'application/json',
    'x-lark-request-timestamp': ts,
    'x-lark-request-nonce': nonce,
    'x-lark-signature': sig,
  };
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

describe('@local-bi/platform-core CBI-40 Feishu Org Sync, Webhook & Lazy Search', () => {
  test('default children_bfs + find_by_department handles 4-level omitted parent_department_id, multi-dept accumulation, deepest primaryDeptId, and job_title propagation', async () => {
    const seenUrls: string[] = [];
    const provider = createFeishuIdentityProvider({
      appId: 'cli_cbi40_sync',
      appSecret: 'sec_cbi40_sync',
      redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
      adminSubjectIds: ['on_multi'],
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        seenUrls.push(`${parsed.pathname}${parsed.search}`);

        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_cbi40', expire: 7200 }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          assert.equal(parsed.searchParams.get('fetch_child'), 'false');
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  { open_department_id: 'od_l1_group', name: 'Product Group' },
                  { open_department_id: 'od_l1_ops', name: 'Operations' },
                ],
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_l1_group/children') {
          assert.equal(parsed.searchParams.get('fetch_child'), 'false');
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  { open_department_id: 'od_l2_eng', name: 'Engineering' },
                  { open_department_id: 'od_l2_data', name: 'Data Science' },
                ],
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_l2_eng/children') {
          assert.equal(parsed.searchParams.get('fetch_child'), 'false');
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [{ open_department_id: 'od_l3_plat', name: 'Platform Core' }],
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_l3_plat/children') {
          assert.equal(parsed.searchParams.get('fetch_child'), 'false');
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [{ open_department_id: 'od_l4_query', name: 'Query Engine' }],
              },
            }),
          );
        }
        if (parsed.pathname.endsWith('/children')) {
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
                  items: [
                    {
                      open_id: 'ou_multi',
                      name: '张伟',
                      en_name: 'Wei Zhang',
                      mobile: '13800138000',
                      department_ids: ['0'],
                    },
                    {
                      union_id: 'on_root_only',
                      open_id: 'ou_root_only',
                      name: 'Root Only User',
                      job_title: 'Advisor',
                      department_ids: ['0'],
                    },
                  ],
                },
              }),
            );
          }
          if (deptId === 'od_l1_group') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      open_id: 'ou_multi',
                      union_id: 'on_multi',
                      name: '张伟',
                      en_name: 'Wei Zhang',
                      email: 'wei.zhang@acme.example',
                      avatar: { avatar_240: 'https://cdn.example.com/wei_240.png' },
                    },
                    {
                      union_id: 'on_frozen_hit',
                      open_id: 'ou_frozen_hit',
                      name: 'Frozen Cross Dept',
                      status: { is_activated: true },
                    },
                  ],
                },
              }),
            );
          }
          if (deptId === 'od_l3_plat') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      union_id: 'on_multi',
                      name: '张伟',
                      job_title: 'Staff Architect',
                    },
                  ],
                },
              }),
            );
          }
          if (deptId === 'od_l2_eng') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      union_id: 'on_tie_l2',
                      open_id: 'ou_tie_l2',
                      name: 'Equal Depth User',
                      job_title: 'Tech Lead',
                    },
                    {
                      union_id: 'on_frozen_hit',
                      name: 'Frozen Cross Dept',
                      status: { is_frozen: true },
                    },
                  ],
                },
              }),
            );
          }
          if (deptId === 'od_l2_data') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      union_id: 'on_tie_l2',
                      open_id: 'ou_tie_l2',
                      name: 'Equal Depth User',
                    },
                  ],
                },
              }),
            );
          }
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });

    const depts = await provider.syncDepartments!();
    const users = await provider.syncUsers!();
    const rootChildrenCalls = seenUrls.filter((u) =>
      u.startsWith('/open-apis/contact/v3/departments/0/children'),
    ).length;
    assert.equal(rootChildrenCalls, 2);

    seenUrls.length = 0;
    const [concurrentDepts, concurrentUsers] = await Promise.all([
      provider.syncDepartments!(),
      provider.syncUsers!(),
    ]);
    assert.equal(concurrentDepts.length, depts.length);
    assert.equal(concurrentUsers.length, users.length);
    const concurrentRootChildrenCalls = seenUrls.filter((u) =>
      u.startsWith('/open-apis/contact/v3/departments/0/children'),
    ).length;
    assert.equal(concurrentRootChildrenCalls, 1);
    assert.equal(
      seenUrls.some((u) => u.startsWith('/open-apis/contact/v3/departments?')),
      false,
    );
    assert.equal(
      seenUrls.some((u) => u.startsWith('/open-apis/contact/v3/users?')),
      false,
    );

    const deptMap = new Map(depts.map((d) => [d.deptId, d]));
    assert.equal(deptMap.get('dept_root')?.parentDeptId, null);
    assert.equal(deptMap.get('feishu_dept:od_l1_group')?.parentDeptId, 'dept_root');
    assert.equal(deptMap.get('feishu_dept:od_l2_eng')?.parentDeptId, 'feishu_dept:od_l1_group');
    assert.equal(deptMap.get('feishu_dept:od_l3_plat')?.parentDeptId, 'feishu_dept:od_l2_eng');
    assert.equal(deptMap.get('feishu_dept:od_l4_query')?.parentDeptId, 'feishu_dept:od_l3_plat');
    assert.deepEqual(deptMap.get('feishu_dept:od_l4_query')?.ancestorDeptIds, [
      'dept_root',
      'feishu_dept:od_l1_group',
      'feishu_dept:od_l2_eng',
      'feishu_dept:od_l3_plat',
      'feishu_dept:od_l4_query',
    ]);

    const userMap = new Map(users.map((u) => [u.externalSubjectId, u]));
    const multi = userMap.get('on_multi');
    assert.ok(multi);
    assert.equal(multi.primaryDeptId, 'feishu_dept:od_l3_plat');
    assert.deepEqual([...((multi.attributes?.deptIds as readonly string[] | undefined) ?? [])].sort(), [
      'feishu_dept:od_l1_group',
      'feishu_dept:od_l3_plat',
    ]);
    assert.equal(multi.attributes?.jobTitle, 'Staff Architect');
    assert.equal(multi.attributes?.mobile, '13800138000');
    assert.equal(multi.attributes?.enName, 'Wei Zhang');
    assert.equal(multi.attributes?.email, 'wei.zhang@acme.example');
    assert.equal(multi.attributes?.avatarUrl, 'https://cdn.example.com/wei_240.png');
    assert.deepEqual(multi.attributes?.roles, ['platform_admin']);

    const tieUser = userMap.get('on_tie_l2');
    assert.ok(tieUser);
    assert.equal(tieUser.primaryDeptId, 'feishu_dept:od_l2_data');
    assert.deepEqual([...((tieUser.attributes?.deptIds as readonly string[] | undefined) ?? [])].sort(), [
      'feishu_dept:od_l2_data',
      'feishu_dept:od_l2_eng',
    ]);
    assert.equal(tieUser.attributes?.jobTitle, 'Tech Lead');

    const rootOnly = userMap.get('on_root_only');
    assert.ok(rootOnly);
    assert.equal(rootOnly.primaryDeptId, 'dept_root');
    assert.deepEqual(rootOnly.attributes?.deptIds, ['dept_root']);
    assert.equal(rootOnly.attributes?.jobTitle, 'Advisor');

    assert.equal(userMap.get('on_frozen_hit')?.status, 'inactive');

    const treeIndex = await provider.getOrgTreeMemberIndex!();
    const indexMulti = treeIndex.get('ou_multi');
    assert.ok(indexMulti);
    assert.equal(indexMulti.primaryDeptId, 'feishu_dept:od_l3_plat');
    assert.equal(indexMulti.jobTitle, 'Staff Architect');
    assert.equal(indexMulti.enName, 'Wei Zhang');
    assert.deepEqual([...indexMulti.deptIds].sort(), [
      'feishu_dept:od_l1_group',
      'feishu_dept:od_l3_plat',
    ]);
    const indexRootOnly = treeIndex.get('ou_root_only');
    assert.ok(indexRootOnly);
    assert.equal(indexRootOnly.primaryDeptId, 'dept_root');
    assert.deepEqual(indexRootOnly.deptIds, ['dept_root']);
    assert.deepEqual(indexRootOnly.departmentPath, []);
    assert.deepEqual(indexRootOnly.ancestorDeptIds, ['dept_root']);
  });

  test('reconciler preserves jobTitle, mobile, enName, and multi-dept deptIds across reconcileFull and contact events', async () => {
    let currentTitle = 'Senior Engineer';
    const provider = createFeishuIdentityProvider({
      appId: 'cli_rec_cbi40',
      appSecret: 'sec_rec_cbi40',
      redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_rec', expire: 7200 }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { has_more: false, items: [{ open_department_id: 'od_a', name: 'Dept A' }] },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_a/children') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { has_more: false, items: [{ open_department_id: 'od_b', name: 'Dept B' }] },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_b/children') {
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
          const dId = parsed.searchParams.get('department_id');
          if (dId === 'od_a' || dId === 'od_b') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      union_id: 'on_eng_1',
                      open_id: 'ou_eng_1',
                      name: 'Li Ming',
                      en_name: 'Ming Li',
                      job_title: currentTitle,
                      mobile: '13900001111',
                      email: 'liming@acme.example',
                    },
                  ],
                },
              }),
            );
          }
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });

    const store = new InMemoryOrgDirectoryStore();
    let clockMs = 1_765_000_100_000;
    const service = new OrgSyncService({ provider, store, nowMs: () => clockMs });

    const r1 = await service.reconcileFull();
    assert.equal(r1.applied, true);
    const u1 = store.getUser('feishu:on_eng_1');
    assert.ok(u1);
    assert.equal(u1.primaryDeptId, 'feishu_dept:od_b');
    assert.deepEqual([...u1.deptIds].sort(), ['feishu_dept:od_a', 'feishu_dept:od_b']);
    assert.equal(u1.attributes?.jobTitle, 'Senior Engineer');
    assert.equal(u1.attributes?.mobile, '13900001111');
    assert.equal(u1.attributes?.enName, 'Ming Li');
    assert.equal(u1.permVersion, 1);

    currentTitle = 'Principal Engineer';
    const r2 = await service.reconcileFull();
    assert.equal(r2.usersUpdated, 1);
    const u2 = store.getUser('feishu:on_eng_1');
    assert.equal(u2?.attributes?.jobTitle, 'Principal Engineer');
    assert.equal(u2?.permVersion, 1);

    await service.applyRawEvents([
      {
        header: {
          event_id: 'ev_del_title',
          event_type: 'contact.user.deleted_v3',
          create_time: '1765000999',
        },
        event: {
          object: { union_id: 'on_eng_1', open_id: 'ou_eng_1' },
          old_object: {
            union_id: 'on_eng_1',
            open_id: 'ou_eng_1',
            name: 'Li Ming',
            job_title: 'Director',
            department_ids: ['od_b'],
          },
        },
      },
    ]);
    const u3 = store.getUser('feishu:on_eng_1');
    assert.equal(u3?.status, 'inactive');
    assert.equal(u3?.attributes?.jobTitle, 'Director');
  });

  test('config parsing and server --help expose new org-sync & Feishu webhook env variables with fail-closed validation', () => {
    const defaultCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      FEISHU_APP_ID: 'cli_cfg',
      FEISHU_APP_SECRET: 'sec_cfg',
    });
    assert.equal(defaultCfg.orgSync.reconcileIntervalMs, 15 * 60 * 1000);
    assert.equal(defaultCfg.orgSync.autoReconcile, undefined);
    assert.equal(defaultCfg.feishu?.eventEncryptKey, undefined);
    assert.equal(defaultCfg.feishu?.eventVerificationToken, undefined);
    assert.equal(defaultCfg.feishu?.eventMaxTimestampSkewSec, 300);

    const customCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      FEISHU_APP_ID: 'cli_cfg',
      FEISHU_APP_SECRET: 'sec_cfg',
      ORG_SYNC_RECONCILE_INTERVAL_MS: '0',
      ORG_SYNC_AUTO_RECONCILE: 'true',
      FEISHU_EVENT_ENCRYPT_KEY: '  enc_key_1  ',
      FEISHU_EVENT_VERIFICATION_TOKEN: '  ver_tok_1  ',
      FEISHU_EVENT_MAX_TIMESTAMP_SKEW_SEC: '120',
    });
    assert.equal(customCfg.orgSync.reconcileIntervalMs, 0);
    assert.equal(customCfg.orgSync.autoReconcile, true);
    assert.equal(customCfg.feishu?.eventEncryptKey, 'enc_key_1');
    assert.equal(customCfg.feishu?.eventVerificationToken, 'ver_tok_1');
    assert.equal(customCfg.feishu?.eventMaxTimestampSkewSec, 120);

    const disabledCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      FEISHU_APP_ID: 'cli_cfg',
      FEISHU_APP_SECRET: 'sec_cfg',
      ORG_SYNC_AUTO_RECONCILE: '0',
    });
    assert.equal(disabledCfg.orgSync.autoReconcile, false);

    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          ORG_SYNC_RECONCILE_INTERVAL_MS: '-1',
        }),
      /ORG_SYNC_RECONCILE_INTERVAL_MS/,
    );
    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          ORG_SYNC_AUTO_RECONCILE: 'maybe',
        }),
      /ORG_SYNC_AUTO_RECONCILE/,
    );
    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'feishu',
          AUTH_SESSION_SECRET: TEST_SECRET,
          FEISHU_APP_ID: 'cli_cfg',
          FEISHU_APP_SECRET: 'sec_cfg',
          FEISHU_EVENT_MAX_TIMESTAMP_SKEW_SEC: '0',
        }),
      /FEISHU_EVENT_MAX_TIMESTAMP_SKEW_SEC/,
    );

    const helpJson = JSON.parse(
      execFileSync('bun', [resolve(process.cwd(), 'apps/api/src/server.ts'), '--help'], {
        encoding: 'utf8',
      }),
    ) as { env: string[] };
    for (const key of [
      'ORG_SYNC_RECONCILE_INTERVAL_MS',
      'ORG_SYNC_AUTO_RECONCILE',
      'FEISHU_EVENT_ENCRYPT_KEY',
      'FEISHU_EVENT_VERIFICATION_TOKEN',
      'FEISHU_EVENT_MAX_TIMESTAMP_SKEW_SEC',
    ]) {
      assert.ok(helpJson.env.includes(key), `Missing ${key} in apps/api/src/server.ts --help`);
    }
  });

  test('verifyAndDecryptFeishuWebhook enforces fail-closed signature, timestamp skew, AES-256-CBC decryption, and verification token', () => {
    const fixedNowMs = 1_765_800_000_000;
    const fixedNowSec = Math.floor(fixedNowMs / 1000);
    const challengeInner = {
      type: 'url_verification',
      challenge: 'ch_unit_1',
      token: TEST_VERIFY_TOKEN,
    };
    const encryptedBody = JSON.stringify({
      encrypt: encryptFeishuEvent(challengeInner, TEST_ENCRYPT_KEY),
    });

    const unconfigured = verifyAndDecryptFeishuWebhook({
      rawBody: encryptedBody,
      headers: {},
      config: {},
      nowMs: fixedNowMs,
    });
    assert.equal(unconfigured.ok, false);
    if (!unconfigured.ok) {
      assert.equal(unconfigured.statusCode, 503);
    }

    const headerlessUrlVerify = verifyAndDecryptFeishuWebhook({
      rawBody: encryptedBody,
      headers: {},
      config: { eventEncryptKey: TEST_ENCRYPT_KEY, eventVerificationToken: TEST_VERIFY_TOKEN },
      nowMs: fixedNowMs,
    });
    assert.equal(headerlessUrlVerify.ok, true);
    if (headerlessUrlVerify.ok) {
      assert.equal(headerlessUrlVerify.payload.challenge, 'ch_unit_1');
    }

    const headerlessWrongKey = verifyAndDecryptFeishuWebhook({
      rawBody: JSON.stringify({
        encrypt: encryptFeishuEvent(challengeInner, 'wrong-encrypt-key'),
      }),
      headers: {},
      config: { eventEncryptKey: TEST_ENCRYPT_KEY, eventVerificationToken: TEST_VERIFY_TOKEN },
      nowMs: fixedNowMs,
    });
    assert.equal(headerlessWrongKey.ok, false);
    if (!headerlessWrongKey.ok) {
      assert.equal(headerlessWrongKey.statusCode, 401);
    }

    const headerlessPlainUrlVerify = verifyAndDecryptFeishuWebhook({
      rawBody: JSON.stringify(challengeInner),
      headers: {},
      config: { eventEncryptKey: TEST_ENCRYPT_KEY, eventVerificationToken: TEST_VERIFY_TOKEN },
      nowMs: fixedNowMs,
    });
    assert.equal(headerlessPlainUrlVerify.ok, false);
    if (!headerlessPlainUrlVerify.ok) {
      assert.equal(headerlessPlainUrlVerify.statusCode, 401);
    }

    const headerlessContactEvent = verifyAndDecryptFeishuWebhook({
      rawBody: JSON.stringify({
        encrypt: encryptFeishuEvent(
          {
            schema: '2.0',
            header: {
              event_id: 'ev_hl_1',
              event_type: 'contact.user.created_v3',
              create_time: String(fixedNowSec),
              token: TEST_VERIFY_TOKEN,
            },
            event: { object: { union_id: 'on_hl_1' } },
          },
          TEST_ENCRYPT_KEY,
        ),
      }),
      headers: {},
      config: { eventEncryptKey: TEST_ENCRYPT_KEY, eventVerificationToken: TEST_VERIFY_TOKEN },
      nowMs: fixedNowMs,
    });
    assert.equal(headerlessContactEvent.ok, false);
    if (!headerlessContactEvent.ok) {
      assert.equal(headerlessContactEvent.statusCode, 401);
    }

    const partialHeaders = verifyAndDecryptFeishuWebhook({
      rawBody: encryptedBody,
      headers: { 'x-lark-request-timestamp': String(fixedNowSec) },
      config: { eventEncryptKey: TEST_ENCRYPT_KEY },
      nowMs: fixedNowMs,
    });
    assert.equal(partialHeaders.ok, false);
    if (!partialHeaders.ok) {
      assert.equal(partialHeaders.statusCode, 401);
    }

    const staleHeaders = signFeishuWebhookRequest(
      encryptedBody,
      TEST_ENCRYPT_KEY,
      fixedNowSec - 301,
    );
    const stale = verifyAndDecryptFeishuWebhook({
      rawBody: encryptedBody,
      headers: staleHeaders,
      config: { eventEncryptKey: TEST_ENCRYPT_KEY, eventMaxTimestampSkewSec: 300 },
      nowMs: fixedNowMs,
    });
    assert.equal(stale.ok, false);
    if (!stale.ok) {
      assert.equal(stale.statusCode, 401);
    }

    const badSigHeaders = {
      ...signFeishuWebhookRequest(encryptedBody, TEST_ENCRYPT_KEY, fixedNowSec),
      'x-lark-signature': '0'.repeat(64),
    };
    const badSig = verifyAndDecryptFeishuWebhook({
      rawBody: encryptedBody,
      headers: badSigHeaders,
      config: { eventEncryptKey: TEST_ENCRYPT_KEY },
      nowMs: fixedNowMs,
    });
    assert.equal(badSig.ok, false);
    if (!badSig.ok) {
      assert.equal(badSig.statusCode, 401);
    }

    const corruptCipherBody = JSON.stringify({ encrypt: Buffer.from('corrupt-bytes').toString('base64') });
    const corruptCipherHeaders = signFeishuWebhookRequest(
      corruptCipherBody,
      TEST_ENCRYPT_KEY,
      fixedNowSec,
    );
    const badDecrypt = verifyAndDecryptFeishuWebhook({
      rawBody: corruptCipherBody,
      headers: corruptCipherHeaders,
      config: { eventEncryptKey: TEST_ENCRYPT_KEY },
      nowMs: fixedNowMs,
    });
    assert.equal(badDecrypt.ok, false);
    if (!badDecrypt.ok) {
      assert.equal(badDecrypt.statusCode, 401);
    }

    const wrongTokenBody = JSON.stringify({
      encrypt: encryptFeishuEvent(
        { type: 'url_verification', challenge: 'ch_bad', token: 'wrong-token' },
        TEST_ENCRYPT_KEY,
      ),
    });
    const wrongTokenHeaders = signFeishuWebhookRequest(wrongTokenBody, TEST_ENCRYPT_KEY, fixedNowSec);
    const wrongTokenRes = verifyAndDecryptFeishuWebhook({
      rawBody: wrongTokenBody,
      headers: wrongTokenHeaders,
      config: { eventEncryptKey: TEST_ENCRYPT_KEY, eventVerificationToken: TEST_VERIFY_TOKEN },
      nowMs: fixedNowMs,
    });
    assert.equal(wrongTokenRes.ok, false);
    if (!wrongTokenRes.ok) {
      assert.equal(wrongTokenRes.statusCode, 401);
    }

    const validHeaders = signFeishuWebhookRequest(encryptedBody, TEST_ENCRYPT_KEY, fixedNowSec);
    const validRes = verifyAndDecryptFeishuWebhook({
      rawBody: encryptedBody,
      headers: validHeaders,
      config: { eventEncryptKey: TEST_ENCRYPT_KEY, eventVerificationToken: TEST_VERIFY_TOKEN },
      nowMs: fixedNowMs,
    });
    assert.equal(validRes.ok, true);
    if (validRes.ok) {
      assert.equal(validRes.payload.challenge, 'ch_unit_1');
    }
  });

  test('createPlatformServer triggers startup & periodic reconcile and cleans up timers on close, while createPlatformRequestHandler runs no background timers', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi40-autorec-'));
    try {
      let syncCalls = 0;
      let notifyFirstSync!: () => void;
      const firstSyncDone = new Promise<void>((res) => {
        notifyFirstSync = res;
      });
      let notifySecondSync!: () => void;
      const secondSyncDone = new Promise<void>((res) => {
        notifySecondSync = res;
      });

      const makeProvider = () =>
        createFeishuIdentityProvider({
          appId: 'cli_auto_rec',
          appSecret: 'sec_auto_rec',
          redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
          fetchImpl: async (input) => {
            const parsed = new URL(typeof input === 'string' ? input : input.toString());
            if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
              return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_auto', expire: 7200 }));
            }
            if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
              return new Response(
                JSON.stringify({
                  code: 0,
                  data: { has_more: false, items: [{ open_department_id: 'od_auto', name: 'Auto Dept' }] },
                }),
              );
            }
            if (parsed.pathname === '/open-apis/contact/v3/departments/od_auto/children') {
              return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
            }
            if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
              const dId = parsed.searchParams.get('department_id');
              if (dId === 'od_auto') {
                syncCalls += 1;
                if (syncCalls === 1) {
                  queueMicrotask(notifyFirstSync);
                } else if (syncCalls === 2) {
                  queueMicrotask(notifySecondSync);
                }
                return new Response(
                  JSON.stringify({
                    code: 0,
                    data: {
                      has_more: false,
                      items: [
                        {
                          union_id: 'on_auto_1',
                          open_id: 'ou_auto_1',
                          name: 'Auto Synced User',
                          job_title: 'Analyst',
                        },
                      ],
                    },
                  }),
                );
              }
              return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
            }
            throw new Error(`Unexpected URL: ${parsed.pathname}`);
          },
        });

      const serverlessStore = new InMemoryOrgDirectoryStore();
      const serverlessConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'feishu',
        AUTH_SESSION_SECRET: TEST_SECRET,
        FEISHU_APP_ID: 'cli_auto_rec',
        FEISHU_APP_SECRET: 'sec_auto_rec',
        ORG_SYNC_AUTO_RECONCILE: 'true',
        ORG_SYNC_RECONCILE_INTERVAL_MS: '10',
      });
      createPlatformRequestHandler({
        domainExtension: makeDomainExtension(),
        lakeRoot,
        auth: { config: serverlessConfig, provider: makeProvider() },
        orgSync: { store: serverlessStore },
        controlPlane: { statePath: null },
      });
      assert.equal(syncCalls, 0);
      assert.equal(serverlessStore.listUsers().length, 0);

      const controlPlane = new InMemoryControlPlaneStore();
      const orgBridge = new ControlPlaneOrgDirectoryBridge(controlPlane);
      const envConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'feishu',
        AUTH_SESSION_SECRET: TEST_SECRET,
        FEISHU_APP_ID: 'cli_auto_rec',
        FEISHU_APP_SECRET: 'sec_auto_rec',
        ORG_SYNC_AUTO_RECONCILE: 'true',
        ORG_SYNC_RECONCILE_INTERVAL_MS: '25',
      });
      const server = createPlatformServer({
        domainExtension: makeDomainExtension(),
        lakeRoot,
        auth: { config: envConfig, provider: makeProvider() },
        orgSync: { store: orgBridge },
        controlPlane: { store: controlPlane, statePath: null },
      });
      await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));

      await firstSyncDone;
      await secondSyncDone;
      assert.ok(syncCalls >= 2);
      assert.equal(orgBridge.getUser('feishu:on_auto_1')?.attributes?.jobTitle, 'Analyst');
      assert.equal((await controlPlane.listUsers()).length, 1);

      await new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res())));
      await Promise.resolve();
      await Promise.resolve();
      const callsAfterClose = syncCalls;
      await new Promise((res) => setTimeout(res, 60));
      assert.equal(syncCalls, callsAfterClose);
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('HTTP POST /api/auth/feishu/events, GET /api/org/directory, and GET /api/directory/users lazy search with zero PII leakage', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi40-http-e2e-'));
    const fixedNowMs = 1_765_900_000_000;
    const fixedNowSec = Math.floor(fixedNowMs / 1000);
    let getOrgTreeCalls = 0;

    let notifyInitialReconcile!: () => void;
    const initialReconcileDone = new Promise<void>((res) => {
      notifyInitialReconcile = res;
    });

    const baseProvider = createFeishuIdentityProvider({
      appId: 'cli_http_cbi40',
      appSecret: 'sec_http_cbi40',
      redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
      adminSubjectIds: ['on_admin'],
      nowMs: () => fixedNowMs,
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
          return new Response(JSON.stringify({ code: 0, access_token: 'u_at_cbi40', expires_in: 7200 }));
        }
        if (parsed.pathname === '/open-apis/authen/v1/user_info') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                open_id: 'ou_admin',
                union_id: 'on_admin',
                name: 'Admin Lead',
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_http', expire: 7200 }));
        }
        if (parsed.pathname.startsWith('/open-apis/contact/v3/users/on_')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { user: { open_id: 'ou_admin', union_id: 'on_admin', department_ids: ['od_l1_prod'] } },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_l1_prod') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { department: { open_department_id: 'od_l1_prod', parent_department_id: '0', name: 'Product Division' } },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  { open_department_id: 'od_l1_prod', name: 'Product Division' },
                  { open_department_id: 'od_l1_fin', name: 'Finance Division' },
                ],
              },
            }),
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_l1_prod/children') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [{ open_department_id: 'od_l2_core', name: 'Core Analytics' }],
              },
            }),
          );
        }
        if (parsed.pathname.endsWith('/children')) {
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
          const dId = parsed.searchParams.get('department_id');
          if (dId === 'od_l1_prod') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      open_id: 'ou_admin',
                      union_id: 'on_admin',
                      name: 'Admin Lead',
                      en_name: 'Admin Lead',
                      job_title: 'VP Engineering',
                      email: 'admin.lead@acme.example',
                      mobile: '13611112222',
                    },
                    {
                      open_id: 'ou_zhang',
                      union_id: 'on_zhang',
                      name: '张伟',
                      job_title: 'Data Analyst',
                      email: 'zhang.wei@acme.example',
                      mobile: '13733334444',
                    },
                  ],
                },
              }),
            );
          }
          if (dId === 'od_l2_core') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      open_id: 'ou_zhang',
                      union_id: 'on_zhang',
                      name: '张伟',
                      job_title: 'Data Analyst',
                    },
                    {
                      open_id: 'ou_lin',
                      union_id: 'on_lin',
                      name: 'Lin Mei',
                      en_name: 'Mei Lin',
                      job_title: 'BI Architect',
                      email: 'mei.lin@acme.example',
                      mobile: '13955556666',
                    },
                  ],
                },
              }),
            );
          }
          if (dId === 'od_l1_fin') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      open_id: 'ou_chen',
                      union_id: 'on_chen',
                      name: 'Chen Bo',
                      job_title: 'Controller',
                      email: 'bo.chen@acme.example',
                      mobile: '13577778888',
                    },
                  ],
                },
              }),
            );
          }
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }));
        }
        throw new Error(`Unexpected URL: ${parsed.pathname}`);
      },
    });

    const spiedProvider: typeof baseProvider = {
      ...baseProvider,
      async getOrgTreeMemberIndex(opts) {
        getOrgTreeCalls += 1;
        return baseProvider.getOrgTreeMemberIndex!(opts);
      },
    };

    const config = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_http_cbi40',
      FEISHU_APP_SECRET: 'sec_http_cbi40',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
      FEISHU_ADMIN_SUBJECT_IDS: 'on_admin',
      FEISHU_EVENT_ENCRYPT_KEY: TEST_ENCRYPT_KEY,
      FEISHU_EVENT_VERIFICATION_TOKEN: TEST_VERIFY_TOKEN,
      FEISHU_EVENT_MAX_TIMESTAMP_SKEW_SEC: '300',
      ORG_SYNC_RECONCILE_INTERVAL_MS: '0',
    });

    const controlPlane = new InMemoryControlPlaneStore({ nowMs: () => fixedNowMs });
    const origSetOrgCursor = controlPlane.setOrgCursor.bind(controlPlane);
    controlPlane.setOrgCursor = async (cursor) => {
      await origSetOrgCursor(cursor);
      notifyInitialReconcile();
    };
    const orgBridge = new ControlPlaneOrgDirectoryBridge(controlPlane);
    const serverOpts: PlatformServerOptions = {
      domainExtension: makeDomainExtension(),
      lakeRoot,
      auth: {
        config,
        provider: spiedProvider,
        nowMs: () => fixedNowMs,
      },
      orgSync: {
        store: orgBridge,
        autoReconcile: true,
        reconcileIntervalMs: 0,
      },
      controlPlane: {
        store: controlPlane,
        statePath: null,
      },
    };

    const server = createPlatformServer(serverOpts);
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    const mockServer = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot,
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
        }),
      },
      controlPlane: { statePath: null },
    });
    await new Promise<void>((res) => mockServer.listen(0, '127.0.0.1', res));
    const mockPort = (mockServer.address() as { port: number }).port;

    try {
      await initialReconcileDone;

      const mockWebhookRes = await fetch(`http://127.0.0.1:${mockPort}/api/auth/feishu/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'url_verification', challenge: 'x' }),
      });
      assert.equal(mockWebhookRes.status, 403);

      const challengePayload = {
        type: 'url_verification',
        challenge: 'cbi40_challenge_xyz',
        token: TEST_VERIFY_TOKEN,
      };
      const encChallengeBody = JSON.stringify({
        encrypt: encryptFeishuEvent(challengePayload, TEST_ENCRYPT_KEY),
      });
      const challengeRes = await fetch(`${baseUrl}/api/auth/feishu/events`, {
        method: 'POST',
        headers: signFeishuWebhookRequest(encChallengeBody, TEST_ENCRYPT_KEY, fixedNowSec),
        body: encChallengeBody,
      });
      assert.equal(challengeRes.status, 200);
      assert.deepEqual(await challengeRes.json(), { challenge: 'cbi40_challenge_xyz' });

      const headerlessChallengeRes = await fetch(`${baseUrl}/api/auth/feishu/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: encChallengeBody,
      });
      assert.equal(headerlessChallengeRes.status, 200);
      assert.deepEqual(await headerlessChallengeRes.json(), { challenge: 'cbi40_challenge_xyz' });

      const badSigRes = await fetch(`${baseUrl}/api/auth/feishu/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-lark-request-timestamp': String(fixedNowSec),
          'x-lark-request-nonce': 'bad',
          'x-lark-signature': 'f'.repeat(64),
        },
        body: encChallengeBody,
      });
      assert.equal(badSigRes.status, 401);

      const oversizedPayload = JSON.stringify({ padding: 'x'.repeat(1024 * 1024 + 64) });
      const oversizedRes = await fetch(`${baseUrl}/api/auth/feishu/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversizedPayload,
      });
      assert.equal(oversizedRes.status, 413);
      assert.equal(oversizedRes.headers.get('connection'), 'close');

      const streamed413 = await new Promise<{ status: number; connection?: string }>((resolveStream, rejectStream) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/auth/feishu/events',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'transfer-encoding': 'chunked',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => {
              resolveStream({
                status: res.statusCode ?? 0,
                connection: res.headers.connection,
              });
            });
          },
        );
        req.on('error', () => {
        });
        req.write('{"padding":"');
        req.write('a'.repeat(512 * 1024));
        req.write('b'.repeat(512 * 1024 + 128));
        req.end('"}');
        setTimeout(() => rejectStream(new Error('Timed out waiting for chunked 413')), 5000).unref?.();
      });
      assert.equal(streamed413.status, 413);
      assert.equal(streamed413.connection, 'close');

      const headerlessEventBody = JSON.stringify({
        encrypt: encryptFeishuEvent(
          {
            schema: '2.0',
            header: {
              event_id: 'ev_hl_http_1',
              event_type: 'contact.user.created_v3',
              create_time: String(fixedNowSec + 1),
              token: TEST_VERIFY_TOKEN,
            },
            event: { object: { union_id: 'on_hl_http_1', name: 'Blocked' } },
          },
          TEST_ENCRYPT_KEY,
        ),
      });
      const headerlessEventRes = await fetch(`${baseUrl}/api/auth/feishu/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: headerlessEventBody,
      });
      assert.equal(headerlessEventRes.status, 401);

      const newUserEvent = {
        schema: '2.0',
        header: {
          event_id: 'ev_webhook_uc_1',
          event_type: 'contact.user.created_v3',
          create_time: String(fixedNowSec + 5),
          token: TEST_VERIFY_TOKEN,
        },
        event: {
          object: {
            union_id: 'on_webhook_1',
            open_id: 'ou_webhook_1',
            name: 'Webhook New Hire',
            en_name: 'New Hire',
            job_title: 'Security Engineer',
            email: 'webhook.hire@acme.example',
            mobile: '13499990000',
            department_ids: ['od_l2_core'],
            status: { is_activated: true },
          },
        },
      };
      const encEventBody = JSON.stringify({
        encrypt: encryptFeishuEvent(newUserEvent, TEST_ENCRYPT_KEY),
      });
      const webhookEventRes = await fetch(`${baseUrl}/api/auth/feishu/events`, {
        method: 'POST',
        headers: signFeishuWebhookRequest(encEventBody, TEST_ENCRYPT_KEY, fixedNowSec, 'n-ev-1'),
        body: encEventBody,
      });
      assert.equal(webhookEventRes.status, 200);
      const webhookEventJson = (await webhookEventRes.json()) as {
        ok: boolean;
        receipts: Array<{ applied: boolean; entityId: string }>;
      };
      assert.equal(webhookEventJson.ok, true);
      assert.equal(webhookEventJson.receipts[0]?.applied, true);
      assert.equal(webhookEventJson.receipts[0]?.entityId, 'feishu:on_webhook_1');

      const loginRes = await fetch(`${baseUrl}/api/auth/feishu/login?returnTo=/`, {
        redirect: 'manual',
      });
      assert.equal(loginRes.status, 302);
      const txCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_oauth_tx');
      const state = new URL(loginRes.headers.get('location')!).searchParams.get('state')!;
      const cbRes = await fetch(
        `${baseUrl}/api/auth/feishu/callback?code=c_cbi40&state=${encodeURIComponent(state)}`,
        { redirect: 'manual', headers: { cookie: txCookie } },
      );
      assert.equal(cbRes.status, 302);
      const adminCookie = extractCookiePair(cbRes.headers.getSetCookie(), 'bi_sid');

      const orgDirRes = await fetch(`${baseUrl}/api/org/directory`, {
        headers: { cookie: adminCookie },
      });
      assert.equal(orgDirRes.status, 200);
      const orgDir = (await orgDirRes.json()) as OrgDirectoryResponse;
      assert.equal(
        orgDir.snapshot.departments.find((d) => d.deptId === 'feishu_dept:od_l2_core')?.parentDeptId,
        'feishu_dept:od_l1_prod',
      );
      const zhangOrg = orgDir.snapshot.users.find((u) => u.externalSubjectId === 'on_zhang');
      assert.ok(zhangOrg);
      assert.equal(zhangOrg.attributes?.jobTitle, 'Data Analyst');
      assert.deepEqual([...zhangOrg.deptIds].sort(), [
        'feishu_dept:od_l1_prod',
        'feishu_dept:od_l2_core',
      ]);

      const fullDirRes = await fetch(`${baseUrl}/api/directory/users`, {
        headers: { cookie: adminCookie },
      });
      assert.equal(fullDirRes.status, 200);
      assert.equal(getOrgTreeCalls, 0);
      const fullRawText = await fullDirRes.text();
      assert.equal(fullRawText.includes('acme.example'), false);
      assert.equal(fullRawText.includes('13733334444'), false);
      assert.equal(fullRawText.includes('13955556666'), false);
      const fullDir = JSON.parse(fullRawText) as DirectoryUsersResponse;
      assert.equal(fullDir.users.length, 5);
      for (const u of fullDir.users) {
        assert.equal('email' in u, false);
        assert.equal('mobile' in u, false);
      }
      const zhangDir = fullDir.users.find((u) => u.open_id === 'ou_zhang');
      assert.equal(zhangDir?.jobTitle, 'Data Analyst');
      assert.deepEqual([...(zhangDir?.deptIds ?? [])].sort(), [
        'feishu_dept:od_l1_prod',
        'feishu_dept:od_l2_core',
      ]);

      const searchCases: ReadonlyArray<readonly [string, readonly string[]]> = [
        ['q=zw', ['feishu:ou_zhang']],
        ['q=zhang.wei@acme', ['feishu:ou_zhang']],
        ['q=13955556666', ['feishu:ou_lin']],
        ['q=Security%20Engineer', ['feishu:ou_webhook_1']],
        ['q=Mei%20Lin', ['feishu:ou_lin']],
        ['q=Finance%20Division', ['feishu:ou_chen']],
      ];
      for (const [qs, expectedIds] of searchCases) {
        const res = await fetch(`${baseUrl}/api/directory/users?${qs}`, {
          headers: { cookie: adminCookie },
        });
        assert.equal(res.status, 200, `Expected 200 for ?${qs}`);
        const text = await res.text();
        assert.equal(text.includes('@acme.example'), false, `Email leaked for ?${qs}`);
        assert.equal(text.includes('13955556666'), false, `Mobile leaked for ?${qs}`);
        const body = JSON.parse(text) as DirectoryUsersResponse;
        assert.deepEqual(
          body.users.map((u) => u.userId).sort(),
          [...expectedIds].sort(),
          `Mismatch for ?${qs}`,
        );
        assert.equal(body.total, expectedIds.length);
        assert.equal(body.hasMore, false);
      }

      const deptRes = await fetch(
        `${baseUrl}/api/directory/users?departmentId=${encodeURIComponent('feishu_dept:od_l1_prod')}`,
        { headers: { cookie: adminCookie } },
      );
      assert.equal(deptRes.status, 200);
      const deptBody = (await deptRes.json()) as DirectoryUsersResponse;
      assert.deepEqual(
        deptBody.users.map((u) => u.userId).sort(),
        ['feishu:ou_admin', 'feishu:ou_lin', 'feishu:ou_webhook_1', 'feishu:ou_zhang'],
      );
      assert.equal(deptBody.total, 4);
      assert.equal(deptBody.hasMore, false);

      const limitRes = await fetch(
        `${baseUrl}/api/directory/users?departmentId=${encodeURIComponent('feishu_dept:od_l1_prod')}&limit=2`,
        { headers: { cookie: adminCookie } },
      );
      assert.equal(limitRes.status, 200);
      const limitBody = (await limitRes.json()) as DirectoryUsersResponse;
      assert.equal(limitBody.users.length, 2);
      assert.equal(limitBody.total, 4);
      assert.equal(limitBody.hasMore, true);

      const badLimitRes = await fetch(`${baseUrl}/api/directory/users?limit=0`, {
        headers: { cookie: adminCookie },
      });
      assert.equal(badLimitRes.status, 400);
    } finally {
      await new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res())));
      await new Promise<void>((res, rej) => mockServer.close((err) => (err ? rej(err) : res())));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
