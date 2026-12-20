import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  AuthFeishuH5LoginResponse,
  AuthSessionResponse,
  OrgDirectoryDepartmentRecord,
  OrgDirectoryUserRecord,
} from '@local-bi/contracts';
import {
  ControlPlaneOrgDirectoryBridge,
  ControlPlaneSessionStoreBridge,
  createDefaultPermissionsConfig,
  createFeishuIdentityProvider,
  createPlatformServer,
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  InMemorySessionStore,
  loadControlPlaneMigrations,
  OrgSyncService,
  PostgresControlPlaneStore,
  resolveAuthConfigFromEnv,
  type PgPoolLike,
  type PgQueryResult,
  type PgSqlExecutor,
} from '../src/index.ts';

const TEST_SECRET = 'cbi107-feishu-sync-dept-user-id-test-secret-32b';
const ORIGIN = 'http://localhost:3000';
const APP_ID = 'cli_cbi107_app';
const APP_SECRET = 'sec_cbi107_secret';

const TEST_DOMAIN_EXTENSION: ApiDomainExtension = {
  domainId: 'acme',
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
  columnWhitelists: {
    ledger_row: {
      owner_dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
    },
  },
  drilldownConfig: {
    lakeGlob: 'dwd/biz_month=*/part-*.json',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'biz_date DESC',
  },
  mcpTools: [],
  permissionsCatalog: {
    pages: [
      { id: 'overview', group: 'overview', label: { zh: '概览', en: 'Overview' } },
      { id: 'settings', group: 'core', label: { zh: '设置', en: 'Settings' } },
    ],
    departmentOptions: [],
    variables: [],
    dataSources: [],
  },
};

function createTempDir(prefix = 'cbi107-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function extractCookiePair(setCookies: readonly string[], name: string): string {
  for (const header of setCookies) {
    const first = header.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq) === name) {
      return first;
    }
  }
  throw new Error(`Missing Set-Cookie ${name} in ${JSON.stringify(setCookies)}`);
}

class OrgMockPgPool implements PgPoolLike {
  readonly departments = new Map<string, Record<string, unknown>>();
  readonly users = new Map<string, Record<string, unknown>>();

  async query<Row = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (norm.startsWith('INSERT INTO auth.org_department')) {
      const deptId = String(params[0]);
      this.departments.set(deptId, {
        dept_id: deptId,
        external_provider: params[1],
        external_id: params[2],
        dept_name: params[3],
        parent_dept_id: params[4],
        ancestor_ids: [...(params[5] as string[])],
        is_deleted: Boolean(params[6]),
        unresolved_parent: Boolean(params[7]),
        last_event_ts: Number(params[8]),
        last_event_id: String(params[9]),
        department_id: params[10] ?? null,
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM auth.org_department')) {
      const rows = Array.from(this.departments.values()).sort((a, b) =>
        String(a.dept_id).localeCompare(String(b.dept_id)),
      );
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('INSERT INTO auth.org_user')) {
      const userId = String(params[0]);
      this.users.set(userId, {
        user_id: userId,
        external_provider: params[1],
        external_subject_id: params[2],
        display_name: params[3],
        primary_dept_id: params[4],
        dept_ids: [...(params[5] as string[])],
        ancestor_dept_ids: [...(params[6] as string[])],
        status: params[7],
        roles: [...(params[8] as string[])],
        attributes: params[9],
        perm_version: Number(params[10]),
        is_synthetic: Boolean(params[11]),
        last_event_ts: Number(params[12]),
        last_event_id: String(params[13]),
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM auth.org_user WHERE user_id = $1')) {
      const found = this.users.get(String(params[0]));
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.includes('FROM auth.org_user WHERE external_provider = $1 AND external_subject_id = $2')) {
      const found = Array.from(this.users.values()).find(
        (u) => u.external_provider === params[0] && u.external_subject_id === params[1],
      );
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.includes('FROM auth.org_user ORDER BY user_id ASC')) {
      const rows = Array.from(this.users.values()).sort((a, b) =>
        String(a.user_id).localeCompare(String(b.user_id)),
      );
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.includes('FROM auth.org_sync_cursor') || norm.includes('FROM auth.org_event_dedup')) {
      return { rows: [], rowCount: 0 };
    }

    if (norm.startsWith('UPDATE auth.auth_security_epoch SET org_revision = org_revision + 1')) {
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM auth.auth_security_epoch WHERE id = 1')) {
      return {
        rows: [
          {
            global_epoch: 1,
            mcp_enabled: true,
            kill_switch_active: false,
            policy_revision: 1,
            session_revision: 1,
            org_revision: 1,
            triggered_by: null,
            reason: null,
            updated_at: '2026-12-17T00:00:00.000Z',
          } as unknown as Row,
        ],
        rowCount: 1,
      };
    }

    throw new Error(`Unhandled SQL in OrgMockPgPool: ${norm}`);
  }

  async withTransaction<T>(fn: (tx: PgSqlExecutor) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

describe('CBI-107: Feishu sync persists optional tenant department_id and user_id without breaking primary keys', () => {
  test('1. syncDepartments & syncUsers persist trimmed departmentId and attributes.feishuUserId across both sync strategies while keeping existing primary keys unchanged', async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());

      if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't_tok_1', expire: 7200 }),
          { status: 200 },
        );
      }

      // children_bfs endpoints
      if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  open_department_id: 'od_eng',
                  department_id: '  d_tenant_eng  ',
                  parent_department_id: '0',
                  name: 'Engineering',
                },
                {
                  open_department_id: 'od_ops',
                  department_id: '   ',
                  parent_department_id: '0',
                  name: 'Operations',
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/departments/od_eng/children') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  open_department_id: 'od_platform',
                  department_id: 'd_tenant_platform',
                  name: 'Platform Core',
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (
        parsed.pathname === '/open-apis/contact/v3/departments/od_platform/children' ||
        parsed.pathname === '/open-apis/contact/v3/departments/od_ops/children'
      ) {
        return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }), {
          status: 200,
        });
      }

      // fetch_child endpoint
      if (parsed.pathname === '/open-apis/contact/v3/departments') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  open_department_id: 'od_eng',
                  department_id: '  d_tenant_eng  ',
                  parent_department_id: '0',
                  name: 'Engineering',
                },
                {
                  open_department_id: 'od_platform',
                  department_id: 'd_tenant_platform',
                  parent_department_id: 'od_eng',
                  name: 'Platform Core',
                },
                {
                  open_department_id: 'od_ops',
                  parent_department_id: '0',
                  name: 'Operations',
                },
              ],
            },
          }),
          { status: 200 },
        );
      }

      // find_by_department endpoint
      if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
        const deptId = parsed.searchParams.get('department_id');
        if (deptId === 'od_eng') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    open_id: 'ou_alice',
                    union_id: 'on_alice',
                    user_id: '  emp_alice_01  ',
                    name: 'Alice Chen',
                    email: 'alice@example.com',
                    department_ids: ['od_eng', 'od_platform'],
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (deptId === 'od_platform') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    open_id: 'ou_alice',
                    union_id: 'on_alice',
                    // Omitted on second hit: accumulated userId from od_eng must be retained
                    name: 'Alice Chen',
                    department_ids: ['od_platform'],
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (deptId === 'od_ops') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    open_id: 'ou_bob',
                    union_id: 'on_bob',
                    user_id: '   ',
                    name: 'Bob Li',
                    email: 'bob@example.com',
                    department_ids: ['od_ops'],
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }), {
          status: 200,
        });
      }

      // users endpoint
      if (parsed.pathname === '/open-apis/contact/v3/users') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  open_id: 'ou_alice',
                  union_id: 'on_alice',
                  user_id: '  emp_alice_01  ',
                  name: 'Alice Chen',
                  email: 'alice@example.com',
                  department_ids: ['od_platform', 'od_eng'],
                },
                {
                  open_id: 'ou_bob',
                  union_id: 'on_bob',
                  name: 'Bob Li',
                  email: 'bob@example.com',
                  department_ids: ['od_ops'],
                },
              ],
            },
          }),
          { status: 200 },
        );
      }

      throw new Error(`Unexpected URL: ${parsed.toString()}`);
    };

    // (a) Default strategies: children_bfs + find_by_department
    const defaultProvider = createFeishuIdentityProvider({
      appId: APP_ID,
      appSecret: APP_SECRET,
      redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
      fetchImpl: fakeFetch,
    });

    const deptsBfs = await defaultProvider.syncDepartments!();
    const engBfs = deptsBfs.find((d) => d.deptId === 'feishu_dept:od_eng');
    const platBfs = deptsBfs.find((d) => d.deptId === 'feishu_dept:od_platform');
    const opsBfs = deptsBfs.find((d) => d.deptId === 'feishu_dept:od_ops');
    const rootBfs = deptsBfs.find((d) => d.deptId === 'dept_root');

    assert.equal(engBfs?.externalId, 'od_eng');
    assert.equal(engBfs?.departmentId, 'd_tenant_eng');
    assert.equal(platBfs?.externalId, 'od_platform');
    assert.equal(platBfs?.departmentId, 'd_tenant_platform');
    assert.deepEqual(platBfs?.ancestorDeptIds, [
      'dept_root',
      'feishu_dept:od_eng',
      'feishu_dept:od_platform',
    ]);
    assert.equal(opsBfs?.externalId, 'od_ops');
    assert.equal(opsBfs?.departmentId, undefined);
    assert.equal('departmentId' in (opsBfs ?? {}), false);
    assert.equal(rootBfs?.departmentId, undefined);

    const usersByDept = await defaultProvider.syncUsers!();
    const aliceByDept = usersByDept.find((u) => u.userId === 'feishu:on_alice');
    const bobByDept = usersByDept.find((u) => u.userId === 'feishu:on_bob');

    assert.equal(aliceByDept?.externalSubjectId, 'on_alice');
    assert.equal(aliceByDept?.primaryDeptId, 'feishu_dept:od_platform');
    assert.equal(aliceByDept?.attributes?.openId, 'ou_alice');
    assert.equal(aliceByDept?.attributes?.unionId, 'on_alice');
    assert.equal(aliceByDept?.attributes?.feishuUserId, 'emp_alice_01');
    assert.equal(bobByDept?.externalSubjectId, 'on_bob');
    assert.equal(bobByDept?.attributes?.feishuUserId, undefined);
    assert.equal('feishuUserId' in (bobByDept?.attributes ?? {}), false);

    // (b) Alternate strategies: fetch_child + users
    const flatProvider = createFeishuIdentityProvider({
      appId: APP_ID,
      appSecret: APP_SECRET,
      redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
      deptSyncStrategy: 'fetch_child',
      userSyncStrategy: 'users',
      fetchImpl: fakeFetch,
    });

    const deptsFlat = await flatProvider.syncDepartments!();
    assert.equal(deptsFlat.find((d) => d.deptId === 'feishu_dept:od_eng')?.departmentId, 'd_tenant_eng');
    assert.equal(deptsFlat.find((d) => d.deptId === 'feishu_dept:od_ops')?.departmentId, undefined);

    const usersFlat = await flatProvider.syncUsers!();
    const aliceFlat = usersFlat.find((u) => u.userId === 'feishu:on_alice');
    const bobFlat = usersFlat.find((u) => u.userId === 'feishu:on_bob');
    assert.equal(aliceFlat?.attributes?.feishuUserId, 'emp_alice_01');
    assert.equal(bobFlat?.attributes?.feishuUserId, undefined);
    assert.equal('feishuUserId' in (bobFlat?.attributes ?? {}), false);
  });

  test('2. normalizeOrgEvent & applyRawEvents persist optional departmentId and attributes.feishuUserId and handle blank/omitted values safely', async () => {
    const provider = createFeishuIdentityProvider({
      appId: APP_ID,
      appSecret: APP_SECRET,
      redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
    });
    const store = new InMemoryOrgDirectoryStore();
    const service = new OrgSyncService({ provider, store });

    const receipts = await service.applyRawEvents([
      {
        header: {
          event_id: 'evt_dept_1',
          event_type: 'contact.department.created_v3',
          create_time: '1700000001000',
        },
        event: {
          object: {
            open_department_id: 'od_sales',
            department_id: '  d_sales_tenant  ',
            parent_department_id: '0',
            name: 'Sales',
          },
        },
      },
      {
        header: {
          event_id: 'evt_dept_2',
          event_type: 'contact.department.updated_v3',
          create_time: '1700000002000',
        },
        event: {
          object: {
            open_department_id: 'od_sales',
            parent_department_id: '0',
            name: 'Global Sales',
          },
        },
      },
      {
        header: {
          event_id: 'evt_dept_3',
          event_type: 'contact.department.created_v3',
          create_time: '1700000003000',
        },
        event: {
          object: {
            open_department_id: 'od_support',
            department_id: '   ',
            parent_department_id: '0',
            name: 'Support',
          },
        },
      },
      {
        header: {
          event_id: 'evt_user_1',
          event_type: 'contact.user.created_v3',
          create_time: '1700000004000',
        },
        event: {
          object: {
            open_id: 'ou_carol',
            union_id: 'on_carol',
            user_id: '  emp_carol_7  ',
            name: 'Carol Wu',
            department_ids: ['od_sales'],
          },
        },
      },
      {
        header: {
          event_id: 'evt_user_2',
          event_type: 'contact.user.created_v3',
          create_time: '1700000005000',
        },
        event: {
          object: {
            open_id: 'ou_dave',
            union_id: 'on_dave',
            name: 'Dave Zhou',
            department_ids: ['od_support'],
          },
        },
      },
    ]);

    assert.equal(receipts.every((r) => r.applied), true);

    const sales = store.getDepartment('feishu_dept:od_sales');
    assert.equal(sales?.externalId, 'od_sales');
    assert.equal(sales?.departmentId, 'd_sales_tenant');
    assert.equal(sales?.name, 'Global Sales');

    const support = store.getDepartment('feishu_dept:od_support');
    assert.equal(support?.externalId, 'od_support');
    assert.equal(support?.departmentId, undefined);
    assert.equal('departmentId' in (support ?? {}), false);

    const carol = store.getUser('feishu:on_carol');
    assert.equal(carol?.externalSubjectId, 'on_carol');
    assert.equal(carol?.attributes?.feishuUserId, 'emp_carol_7');

    const dave = store.getUser('feishu:on_dave');
    assert.equal(dave?.externalSubjectId, 'on_dave');
    assert.equal(dave?.attributes?.feishuUserId, undefined);
    assert.equal('feishuUserId' in (dave?.attributes ?? {}), false);
  });

  test('3. Memory, File, Postgres ControlPlaneStore and OrgDirectoryStore snapshots cleanly round-trip departmentId and attributes.feishuUserId including legacy rows', async () => {
    const tmpDir = createTempDir('cbi107-stores-');
    try {
      const deptWithId: OrgDirectoryDepartmentRecord = {
        deptId: 'feishu_dept:od_eng',
        parentDeptId: 'dept_root',
        name: 'Engineering',
        ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
        externalId: 'od_eng',
        departmentId: '  d_eng_tenant  ',
        externalProvider: 'feishu',
        isDeleted: false,
        lastEventTs: 100,
        lastEventId: 'evt_1',
        unresolvedParent: false,
      };
      const deptWithoutId: OrgDirectoryDepartmentRecord = {
        deptId: 'feishu_dept:od_blank',
        parentDeptId: 'dept_root',
        name: 'No Tenant ID Dept',
        ancestorDeptIds: ['dept_root', 'feishu_dept:od_blank'],
        externalId: 'od_blank',
        departmentId: '   ',
        externalProvider: 'feishu',
        isDeleted: false,
        lastEventTs: 101,
        lastEventId: 'evt_2',
        unresolvedParent: false,
      };
      const userWithId: OrgDirectoryUserRecord = {
        userId: 'feishu:on_u1',
        displayName: 'User One',
        primaryDeptId: 'feishu_dept:od_eng',
        deptIds: ['feishu_dept:od_eng'],
        ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
        status: 'active',
        externalProvider: 'feishu',
        externalSubjectId: 'on_u1',
        roles: ['platform_user'],
        attributes: {
          openId: 'ou_u1',
          unionId: 'on_u1',
          feishuUserId: '  emp_u1  ',
        },
        permVersion: 1,
        isSynthetic: false,
        lastEventTs: 102,
        lastEventId: 'evt_3',
      };
      const userWithoutId: OrgDirectoryUserRecord = {
        userId: 'feishu:on_u2',
        displayName: 'User Two',
        primaryDeptId: 'feishu_dept:od_blank',
        deptIds: ['feishu_dept:od_blank'],
        ancestorDeptIds: ['dept_root', 'feishu_dept:od_blank'],
        status: 'active',
        externalProvider: 'feishu',
        externalSubjectId: 'on_u2',
        roles: ['platform_user'],
        attributes: {
          openId: 'ou_u2',
          unionId: 'on_u2',
          feishuUserId: '   ',
        },
        permVersion: 1,
        isSynthetic: false,
        lastEventTs: 103,
        lastEventId: 'evt_4',
      };

      // (a) InMemoryOrgDirectoryStore + atomic JSON snapshot + legacy snapshot load
      const dirStore = new InMemoryOrgDirectoryStore();
      dirStore.upsertDepartment(deptWithId);
      dirStore.upsertDepartment(deptWithoutId);
      dirStore.upsertUser(userWithId);
      dirStore.upsertUser(userWithoutId);

      const snapshotFile = join(tmpDir, 'org-snapshot.json');
      dirStore.saveSnapshotAtomic(snapshotFile, 'feishu', 1_700_000_000_000);

      const reloadedDirStore = new InMemoryOrgDirectoryStore();
      const loadedSnapshot = reloadedDirStore.loadSnapshot(snapshotFile);
      assert.ok(loadedSnapshot);
      reloadedDirStore.importSnapshot(loadedSnapshot);

      assert.equal(reloadedDirStore.getDepartment('feishu_dept:od_eng')?.departmentId, 'd_eng_tenant');
      assert.equal(reloadedDirStore.getDepartment('feishu_dept:od_eng')?.externalId, 'od_eng');
      assert.equal(reloadedDirStore.getDepartment('feishu_dept:od_blank')?.departmentId, undefined);
      assert.equal('departmentId' in (reloadedDirStore.getDepartment('feishu_dept:od_blank') ?? {}), false);
      assert.equal(reloadedDirStore.getUser('feishu:on_u1')?.attributes?.feishuUserId, 'emp_u1');
      assert.equal(reloadedDirStore.getUser('feishu:on_u2')?.attributes?.feishuUserId, undefined);
      assert.equal('feishuUserId' in (reloadedDirStore.getUser('feishu:on_u2')?.attributes ?? {}), false);

      // Legacy snapshot JSON without departmentId or feishuUserId loads cleanly
      const legacySnapshotPath = join(tmpDir, 'legacy-org-snapshot.json');
      writeFileSync(
        legacySnapshotPath,
        JSON.stringify({
          schemaVersion: 1,
          providerId: 'feishu',
          generatedAt: '2026-01-01T00:00:00.000Z',
          cursor: null,
          departments: [
            {
              deptId: 'feishu_dept:od_legacy',
              parentDeptId: null,
              name: 'Legacy Dept',
              ancestorDeptIds: ['feishu_dept:od_legacy'],
              externalId: 'od_legacy',
              externalProvider: 'feishu',
              isDeleted: false,
              lastEventTs: 1,
              lastEventId: '',
              unresolvedParent: false,
            },
          ],
          users: [
            {
              userId: 'feishu:on_legacy',
              displayName: 'Legacy User',
              primaryDeptId: 'feishu_dept:od_legacy',
              deptIds: ['feishu_dept:od_legacy'],
              ancestorDeptIds: ['feishu_dept:od_legacy'],
              status: 'active',
              externalProvider: 'feishu',
              externalSubjectId: 'on_legacy',
              roles: ['platform_user'],
              permVersion: 1,
              isSynthetic: false,
              lastEventTs: 1,
              lastEventId: '',
            },
          ],
          dedupEventIds: [],
        }),
        'utf-8',
      );
      const legacySnap = reloadedDirStore.loadSnapshot(legacySnapshotPath);
      assert.ok(legacySnap);
      assert.equal(legacySnap.departments[0]?.departmentId, undefined);
      assert.equal(legacySnap.users[0]?.attributes?.feishuUserId, undefined);

      // (b) InMemoryControlPlaneStore
      const memStore = new InMemoryControlPlaneStore();
      await memStore.upsertDepartment(deptWithId);
      await memStore.upsertDepartment(deptWithoutId);
      await memStore.upsertUser(userWithId);
      await memStore.upsertUser(userWithoutId);
      const memDepts = await memStore.listDepartments();
      assert.equal(memDepts.find((d) => d.deptId === 'feishu_dept:od_eng')?.departmentId, 'd_eng_tenant');
      assert.equal(memDepts.find((d) => d.deptId === 'feishu_dept:od_blank')?.departmentId, undefined);
      assert.equal((await memStore.getUser('feishu:on_u1'))?.attributes?.feishuUserId, 'emp_u1');
      assert.equal((await memStore.getUser('feishu:on_u2'))?.attributes?.feishuUserId, undefined);
      assert.equal('feishuUserId' in ((await memStore.getUser('feishu:on_u2'))?.attributes ?? {}), false);

      // (c) FileControlPlaneStore write + reload + legacy JSON compatibility
      const cpFilePath = join(tmpDir, 'control-plane-state.json');
      const fileStore1 = new FileControlPlaneStore({ filePath: cpFilePath });
      await fileStore1.upsertDepartment(deptWithId);
      await fileStore1.upsertDepartment(deptWithoutId);
      await fileStore1.upsertUser(userWithId);
      await fileStore1.upsertUser(userWithoutId);

      const fileStore2 = new FileControlPlaneStore({ filePath: cpFilePath });
      const fileDepts = await fileStore2.listDepartments();
      assert.equal(fileDepts.find((d) => d.deptId === 'feishu_dept:od_eng')?.departmentId, 'd_eng_tenant');
      assert.equal(fileDepts.find((d) => d.deptId === 'feishu_dept:od_blank')?.departmentId, undefined);
      assert.equal('departmentId' in (fileDepts.find((d) => d.deptId === 'feishu_dept:od_blank') ?? {}), false);
      assert.equal((await fileStore2.getUser('feishu:on_u1'))?.attributes?.feishuUserId, 'emp_u1');
      assert.equal((await fileStore2.getUser('feishu:on_u2'))?.attributes?.feishuUserId, undefined);
      assert.equal('feishuUserId' in ((await fileStore2.getUser('feishu:on_u2'))?.attributes ?? {}), false);

      // Strip departmentId & feishuUserId from saved file to simulate legacy persisted file
      const rawFileJson = JSON.parse(readFileSync(cpFilePath, 'utf-8')) as {
        departments: Array<Record<string, unknown>>;
        users: Array<Record<string, unknown>>;
      };
      for (const d of rawFileJson.departments) {
        delete d.departmentId;
      }
      for (const u of rawFileJson.users) {
        if (u.attributes && typeof u.attributes === 'object') {
          delete (u.attributes as Record<string, unknown>).feishuUserId;
        }
      }
      writeFileSync(cpFilePath, JSON.stringify(rawFileJson, null, 2), 'utf-8');
      const fileStoreLegacy = new FileControlPlaneStore({ filePath: cpFilePath });
      assert.equal(
        (await fileStoreLegacy.listDepartments()).every((d) => d.departmentId === undefined),
        true,
      );
      assert.equal(
        (await fileStoreLegacy.listUsers()).every((u) => u.attributes?.feishuUserId === undefined),
        true,
      );

      // (d) PostgresControlPlaneStore + SQL migration 0009 + legacy NULL row
      const migrations = loadControlPlaneMigrations();
      const mig0009 = migrations.find((m) => m.fileName === '0009_org_department_tenant_id.sql');
      assert.ok(mig0009, 'Expected 0009_org_department_tenant_id.sql migration');
      assert.match(mig0009.sql, /ALTER TABLE auth\.org_department/i);
      assert.match(mig0009.sql, /ADD COLUMN IF NOT EXISTS department_id TEXT/i);

      const pgPool = new OrgMockPgPool();
      // Seed a legacy DB row where department_id is NULL (pre-CBI-107 row)
      pgPool.departments.set('feishu_dept:od_legacy_db', {
        dept_id: 'feishu_dept:od_legacy_db',
        external_provider: 'feishu',
        external_id: 'od_legacy_db',
        department_id: null,
        dept_name: 'Legacy DB Dept',
        parent_dept_id: 'dept_root',
        ancestor_ids: ['dept_root', 'feishu_dept:od_legacy_db'],
        is_deleted: false,
        unresolved_parent: false,
        last_event_ts: 1,
        last_event_id: '',
      });

      const pgStore = new PostgresControlPlaneStore(pgPool);
      await pgStore.upsertDepartment(deptWithId);
      await pgStore.upsertDepartment(deptWithoutId);
      await pgStore.upsertUser(userWithId);
      await pgStore.upsertUser(userWithoutId);

      const pgDepts = await pgStore.listDepartments();
      assert.equal(pgDepts.find((d) => d.deptId === 'feishu_dept:od_eng')?.departmentId, 'd_eng_tenant');
      assert.equal(pgDepts.find((d) => d.deptId === 'feishu_dept:od_blank')?.departmentId, undefined);
      assert.equal(pgDepts.find((d) => d.deptId === 'feishu_dept:od_legacy_db')?.departmentId, undefined);
      assert.equal((await pgStore.getUser('feishu:on_u1'))?.attributes?.feishuUserId, 'emp_u1');
      assert.equal((await pgStore.getUser('feishu:on_u2'))?.attributes?.feishuUserId, undefined);
      assert.equal('feishuUserId' in ((await pgStore.getUser('feishu:on_u2'))?.attributes ?? {}), false);

      // ControlPlaneOrgDirectoryBridge hydrate/flush round-trip
      const bridge = new ControlPlaneOrgDirectoryBridge(pgStore);
      await bridge.hydrate();
      assert.equal(bridge.getDepartment('feishu_dept:od_eng')?.departmentId, 'd_eng_tenant');
      assert.equal(bridge.getDepartment('feishu_dept:od_blank')?.departmentId, undefined);
      assert.equal(bridge.getUser('feishu:on_u1')?.attributes?.feishuUserId, 'emp_u1');
      assert.equal(bridge.getUser('feishu:on_u2')?.attributes?.feishuUserId, undefined);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('4. OrgSyncService.reconcileFull updates departmentId and attributes.feishuUserId when newly granted without bumping permVersion, and preserves OAuth-enriched feishuUserId when scope is still absent', async () => {
    let grantTenantIds = false;

    const fakeFetch: typeof fetch = async (input) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't_tok_2', expire: 7200 }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  open_department_id: 'od_eng',
                  ...(grantTenantIds ? { department_id: 'd_tenant_eng' } : {}),
                  parent_department_id: '0',
                  name: 'Engineering',
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/departments/od_eng/children') {
        return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }), {
          status: 200,
        });
      }
      if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
        const dId = parsed.searchParams.get('department_id');
        if (dId === 'od_eng') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    open_id: 'ou_eva',
                    union_id: 'on_eva',
                    ...(grantTenantIds ? { user_id: 'emp_eva_42' } : {}),
                    name: 'Eva Lin',
                    department_ids: ['od_eng'],
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected URL: ${parsed.toString()}`);
    };

    const provider = createFeishuIdentityProvider({
      appId: APP_ID,
      appSecret: APP_SECRET,
      redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
      fetchImpl: fakeFetch,
    });
    const cpStore = new InMemoryControlPlaneStore();
    const bridge = new ControlPlaneOrgDirectoryBridge(cpStore);
    const service = new OrgSyncService({ provider, store: bridge });

    // Round 1: scope not yet granted -> departmentId & feishuUserId safely undefined
    const r1 = await service.reconcileFull();
    await bridge.flush();
    assert.equal(r1.ok, true);
    assert.equal(bridge.getDepartment('feishu_dept:od_eng')?.departmentId, undefined);
    assert.equal(bridge.getUser('feishu:on_eva')?.attributes?.feishuUserId, undefined);
    assert.equal(bridge.getUser('feishu:on_eva')?.permVersion, 1);

    // Simulate OAuth/H5 user_info enriching feishuUserId while contact scope is still absent
    const preEnriched = bridge.getUser('feishu:on_eva')!;
    bridge.upsertUser({
      ...preEnriched,
      attributes: { ...preEnriched.attributes, feishuUserId: 'emp_eva_oauth' },
    });
    await bridge.flush();

    // Round 2: contact/v3/users still omits user_id -> OAuth-enriched feishuUserId is preserved
    const r2 = await service.reconcileFull();
    await bridge.flush();
    assert.equal(r2.ok, true);
    assert.equal(bridge.getUser('feishu:on_eva')?.attributes?.feishuUserId, 'emp_eva_oauth');
    assert.equal(bridge.getUser('feishu:on_eva')?.permVersion, 1);

    // Round 3: tenant scope granted -> departmentId and feishuUserId updated without bumping permVersion
    grantTenantIds = true;
    const r3 = await service.reconcileFull();
    await bridge.flush();
    assert.equal(r3.ok, true);
    assert.equal(r3.departmentsUpdated, 1);
    assert.equal(r3.usersUpdated, 1);
    assert.equal(bridge.getDepartment('feishu_dept:od_eng')?.departmentId, 'd_tenant_eng');
    assert.equal(bridge.getUser('feishu:on_eva')?.attributes?.feishuUserId, 'emp_eva_42');
    assert.equal(bridge.getUser('feishu:on_eva')?.permVersion, 1);
    assert.equal((await cpStore.getUser('feishu:on_eva'))?.attributes?.feishuUserId, 'emp_eva_42');
  });

  test('5. OAuth callback & Feishu H5 SSO enrich attributes.feishuUserId from user_info onto org user & session with zero regression on allowlist, admin matching, and org hierarchy', async () => {
    const scenarios: ReadonlyArray<{
      readonly label: string;
      readonly userInfoUserId?: string;
      readonly expectedFeishuUserId?: string;
    }> = [
      {
        label: 'user_info returns user_id',
        userInfoUserId: '  emp_h5_alice_99  ',
        expectedFeishuUserId: 'emp_h5_alice_99',
      },
      {
        label: 'user_info omits user_id (unauthorized scope)',
        userInfoUserId: undefined,
        expectedFeishuUserId: undefined,
      },
      {
        label: 'user_info returns blank user_id',
        userInfoUserId: '   ',
        expectedFeishuUserId: undefined,
      },
    ];

    for (const scenario of scenarios) {
      const tmpDir = createTempDir('cbi107-login-');
      try {
        const fakeFetch: typeof fetch = async (input) => {
          const parsed = new URL(typeof input === 'string' ? input : input.toString());
          if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
            return new Response(
              JSON.stringify({ code: 0, access_token: 'u_at_1', refresh_token: 'u_rt_1', expires_in: 3600 }),
              { status: 200 },
            );
          }
          if (parsed.pathname === '/open-apis/authen/v1/user_info') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  union_id: 'on_h5_alice',
                  open_id: 'ou_h5_alice',
                  ...(scenario.userInfoUserId !== undefined ? { user_id: scenario.userInfoUserId } : {}),
                  name: 'Alice Chen',
                  email: 'alice@example.com',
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
          if (parsed.pathname === '/open-apis/contact/v3/users/on_h5_alice') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  user: {
                    union_id: 'on_h5_alice',
                    open_id: 'ou_h5_alice',
                    name: 'Alice Chen',
                    email: 'alice@example.com',
                    department_ids: ['od_eng'],
                  },
                },
              }),
              { status: 200 },
            );
          }
          if (parsed.pathname === '/open-apis/contact/v3/departments/od_eng') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  department: {
                    open_department_id: 'od_eng',
                    department_id: 'd_tenant_eng',
                    parent_department_id: '0',
                    name: 'Engineering',
                  },
                },
              }),
              { status: 200 },
            );
          }
          throw new Error(`Unexpected URL: ${parsed.toString()}`);
        };

        const cpStore = new FileControlPlaneStore({
          filePath: join(tmpDir, 'cp-state.json'),
        });
        await cpStore.savePermissionsConfig(
          'acme',
          {
            ...createDefaultPermissionsConfig(TEST_DOMAIN_EXTENSION.permissionsCatalog),
            loginAllowlist: {
              mode: 'allowlist',
              allowedUserIds: ['feishu:on_h5_alice'],
              allowedEmails: [],
              allowedDeptIds: [],
            },
          },
          'seed',
        );
        await cpStore.upsertDepartment({
          deptId: 'dept_root',
          parentDeptId: null,
          name: 'Root',
          ancestorDeptIds: ['dept_root'],
          externalId: '0',
          externalProvider: 'feishu',
          isDeleted: false,
          lastEventTs: 1,
          lastEventId: 'e0',
          unresolvedParent: false,
        });
        await cpStore.upsertDepartment({
          deptId: 'feishu_dept:od_eng',
          parentDeptId: 'dept_root',
          name: 'Engineering',
          ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
          externalId: 'od_eng',
          departmentId: 'd_tenant_eng',
          externalProvider: 'feishu',
          isDeleted: false,
          lastEventTs: 1,
          lastEventId: 'e1',
          unresolvedParent: false,
        });
        await cpStore.upsertUser({
          userId: 'feishu:on_h5_alice',
          displayName: 'Alice Chen',
          primaryDeptId: 'feishu_dept:od_eng',
          deptIds: ['feishu_dept:od_eng'],
          ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
          status: 'active',
          externalProvider: 'feishu',
          externalSubjectId: 'on_h5_alice',
          roles: ['platform_user'],
          attributes: {
            openId: 'ou_h5_alice',
            unionId: 'on_h5_alice',
            email: 'alice@example.com',
          },
          permVersion: 1,
          isSynthetic: false,
          lastEventTs: 1,
          lastEventId: 'e2',
        });

        const authConfig = resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'feishu',
          AUTH_SESSION_SECRET: TEST_SECRET,
          AUTH_ALLOWED_ORIGINS: ORIGIN,
          FEISHU_APP_ID: APP_ID,
          FEISHU_APP_SECRET: APP_SECRET,
          FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
          FEISHU_ADMIN_SUBJECT_IDS: 'ou_h5_alice',
        });
        const provider = createFeishuIdentityProvider({
          ...authConfig.feishu!,
          fetchImpl: fakeFetch,
        });

        const server = createPlatformServer({
          domainExtension: TEST_DOMAIN_EXTENSION,
          lakeRoot: tmpDir,
          auth: { config: authConfig, provider },
          controlPlane: { store: cpStore, statePath: null },
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const addr = server.address();
        assert.ok(addr && typeof addr === 'object');
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        try {
          // Test H5 SSO login flow
          const h5Res = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: ORIGIN,
              'x-requested-with': 'XMLHttpRequest',
            },
            body: JSON.stringify({ code: 'h5_code_1' }),
          });
          assert.equal(h5Res.status, 200, scenario.label);
          const h5Body = (await h5Res.json()) as AuthFeishuH5LoginResponse;
          assert.equal(h5Body.user.userId, 'feishu:on_h5_alice');
          assert.equal(h5Body.user.departmentId, 'feishu_dept:od_eng');
          assert.equal(h5Body.user.departmentName, 'Engineering');
          assert.deepEqual(h5Body.user.ancestorDeptIds, ['dept_root', 'feishu_dept:od_eng']);
          assert.deepEqual(h5Body.user.roles, ['platform_admin']);
          assert.equal(
            h5Body.user.attributes?.feishuUserId,
            scenario.expectedFeishuUserId,
            scenario.label,
          );

          // Verify durable ControlPlaneStore user record was enriched (or stayed undefined)
          const reloadedCp = new FileControlPlaneStore({
            filePath: join(tmpDir, 'cp-state.json'),
          });
          const persistedUser = await reloadedCp.getUser('feishu:on_h5_alice');
          assert.equal(
            persistedUser?.attributes?.feishuUserId,
            scenario.expectedFeishuUserId,
            scenario.label,
          );

          // Verify /api/auth/session preserves attributes.feishuUserId and org hierarchy
          const sidCookie = extractCookiePair(h5Res.headers.getSetCookie(), 'bi_sid');
          const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
            headers: { cookie: sidCookie },
          });
          assert.equal(sessionRes.status, 200);
          const sessionBody = (await sessionRes.json()) as AuthSessionResponse;
          assert.equal(sessionBody.user.userId, 'feishu:on_h5_alice');
          assert.equal(sessionBody.user.departmentId, 'feishu_dept:od_eng');
          assert.equal(
            sessionBody.user.attributes?.feishuUserId,
            scenario.expectedFeishuUserId,
            scenario.label,
          );

          // Also verify standard OAuth callback flow
          const loginRes = await fetch(`${baseUrl}/api/auth/feishu/login`, {
            headers: { origin: ORIGIN },
            redirect: 'manual',
          });
          assert.equal(loginRes.status, 302);
          const authorizeUrl = new URL(loginRes.headers.get('location')!);
          const oauthState = authorizeUrl.searchParams.get('state')!;
          const txCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_oauth_tx');

          const cbRes = await fetch(
            `${baseUrl}/api/auth/feishu/callback?code=oauth_code_1&state=${encodeURIComponent(oauthState)}`,
            {
              headers: { cookie: txCookie },
              redirect: 'manual',
            },
          );
          assert.equal(cbRes.status, 302, scenario.label);
          assert.equal(cbRes.headers.get('location'), '/');
          const cbSid = extractCookiePair(cbRes.headers.getSetCookie(), 'bi_sid');
          const cbSessionRes = await fetch(`${baseUrl}/api/auth/session`, {
            headers: { cookie: cbSid },
          });
          assert.equal(cbSessionRes.status, 200);
          const cbSessionBody = (await cbSessionRes.json()) as AuthSessionResponse;
          assert.equal(cbSessionBody.user.userId, 'feishu:on_h5_alice');
          assert.equal(
            cbSessionBody.user.attributes?.feishuUserId,
            scenario.expectedFeishuUserId,
            scenario.label,
          );
        } finally {
          await new Promise<void>((resolve, reject) =>
            server.close((err) => (err ? reject(err) : resolve())),
          );
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test('6. Carbon CR regressions: active-session feishuUserId grant/update/clear sync without resurrection, and H5 login transition from emp_old to emp_new stays consistent across orgStore, session, and response', async () => {
    // (a) Active-session sync (grant -> update -> clear) across ControlPlaneSessionStoreBridge & InMemorySessionStore
    const cpStore = new InMemoryControlPlaneStore();
    const orgBridge = new ControlPlaneOrgDirectoryBridge(cpStore);
    const sessionBridge = new ControlPlaneSessionStoreBridge(cpStore);
    const inMemSessions = new InMemorySessionStore();

    let currentFeishuUserId: string | undefined;
    const provider = createFeishuIdentityProvider({
      appId: APP_ID,
      appSecret: APP_SECRET,
      redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
      fetchImpl: async (input) => {
        const parsed = new URL(typeof input === 'string' ? input : input.toString());
        if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: 't_tok_cr', expire: 7200 }),
            { status: 200 },
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  {
                    open_department_id: 'od_eng',
                    department_id: 'd_eng',
                    parent_department_id: '0',
                    name: 'Engineering',
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (parsed.pathname === '/open-apis/contact/v3/departments/od_eng/children') {
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }), {
            status: 200,
          });
        }
        if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
          const dId = parsed.searchParams.get('department_id');
          if (dId === 'od_eng') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  has_more: false,
                  items: [
                    {
                      open_id: 'ou_sync_u1',
                      union_id: 'on_sync_u1',
                      ...(currentFeishuUserId !== undefined ? { user_id: currentFeishuUserId } : {}),
                      name: 'Sync User',
                      department_ids: ['od_eng'],
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }), {
            status: 200,
          });
        }
        throw new Error(`Unexpected URL: ${parsed.toString()}`);
      },
    });

    const service = new OrgSyncService({ provider, store: orgBridge, sessionStore: sessionBridge });
    await service.reconcileFull();
    await orgBridge.flush();

    const baseSession = sessionBridge.createSession({
      providerId: 'feishu',
      clientType: 'WEB',
      user: {
        userId: 'feishu:on_sync_u1',
        displayName: 'Sync User',
        departmentId: 'feishu_dept:od_eng',
        ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        externalProvider: 'feishu',
        externalSubjectId: 'on_sync_u1',
      },
      ttlMs: 3_600_000,
    });
    const memOnlySession = inMemSessions.createSession({
      providerId: 'feishu',
      clientType: 'WEB',
      user: { ...baseSession.user },
      ttlMs: 3_600_000,
    });
    await sessionBridge.flush();
    assert.equal(baseSession.user.attributes?.feishuUserId, undefined);

    // Grant feishuUserId via reconcileFull -> active & persisted sessions updated
    currentFeishuUserId = 'emp_sync_v1';
    const grantReport = await service.reconcileFull();
    await orgBridge.flush();
    await sessionBridge.flush();
    assert.equal(grantReport.sessionsSynced, 1);
    assert.equal(
      sessionBridge.getSession(baseSession.sessionId)?.user.attributes?.feishuUserId,
      'emp_sync_v1',
    );
    assert.equal(
      (await cpStore.getSession(baseSession.sessionId))?.user.attributes?.feishuUserId,
      'emp_sync_v1',
    );

    // Update feishuUserId via reconcileFull -> active & persisted sessions updated
    currentFeishuUserId = 'emp_sync_v2';
    const updateReport = await service.reconcileFull();
    await orgBridge.flush();
    await sessionBridge.flush();
    assert.equal(updateReport.sessionsSynced, 1);
    assert.equal(
      sessionBridge.getSession(baseSession.sessionId)?.user.attributes?.feishuUserId,
      'emp_sync_v2',
    );
    assert.equal(
      (await cpStore.getSession(baseSession.sessionId))?.user.attributes?.feishuUserId,
      'emp_sync_v2',
    );

    // Clear feishuUserId via user.updated event -> removed from active session, persisted snapshot, and never resurrected by resolveEffectiveIdentity
    const clearReceipt = await service.applyEvent({
      eventId: 'evt_clear_feishu_uid',
      eventType: 'user.updated',
      eventTs: Date.now() + 10_000,
      providerId: 'feishu',
      isSynthetic: false,
      user: {
        userId: 'feishu:on_sync_u1',
        externalSubjectId: 'on_sync_u1',
        displayName: 'Sync User',
        primaryDeptId: 'feishu_dept:od_eng',
        deptIds: ['feishu_dept:od_eng'],
        status: 'active',
        attributes: {
          feishuUserId: '',
        },
      },
    });
    await orgBridge.flush();
    await sessionBridge.flush();
    assert.equal(clearReceipt.applied, true);
    assert.equal(clearReceipt.syncedSessions, 1);
    assert.equal(orgBridge.getUser('feishu:on_sync_u1')?.attributes?.feishuUserId, undefined);
    const clearedActiveSession = sessionBridge.getSession(baseSession.sessionId)!;
    assert.equal(clearedActiveSession.user.attributes?.feishuUserId, undefined);
    assert.equal(
      (await cpStore.getSession(baseSession.sessionId))?.user.attributes?.feishuUserId,
      undefined,
    );
    const reResolved = service.resolveEffectiveIdentity(clearedActiveSession.user);
    assert.equal(reResolved.allowed, true);
    assert.equal(reResolved.identity.attributes?.feishuUserId, undefined);

    // Also verify InMemorySessionStore syncUserSessions handles grant & clear cleanly
    inMemSessions.syncUserSessions('feishu:on_sync_u1', {
      departmentId: 'feishu_dept:od_eng',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
      permVersion: 1,
      feishuUserId: 'emp_mem_1',
    });
    assert.equal(
      inMemSessions.getSession(memOnlySession.sessionId)?.user.attributes?.feishuUserId,
      'emp_mem_1',
    );
    inMemSessions.syncUserSessions('feishu:on_sync_u1', {
      departmentId: 'feishu_dept:od_eng',
      ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
      permVersion: 1,
      feishuUserId: null,
    });
    assert.equal(
      inMemSessions.getSession(memOnlySession.sessionId)?.user.attributes?.feishuUserId,
      undefined,
    );

    // (b) Login transition: existing orgStore user has emp_old, live user_info returns emp_new ->
    // orgStore, newly minted session, and H5 login response ALL reflect emp_new immediately.
    const tmpDir = createTempDir('cbi107-cr-transition-');
    try {
      const transitionCp = new InMemoryControlPlaneStore();
      await transitionCp.savePermissionsConfig(
        'acme',
        {
          ...createDefaultPermissionsConfig(TEST_DOMAIN_EXTENSION.permissionsCatalog),
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: ['feishu:on_tr_alice'],
            allowedEmails: [],
            allowedDeptIds: [],
          },
        },
        'seed',
      );
      await transitionCp.upsertDepartment({
        deptId: 'dept_root',
        parentDeptId: null,
        name: 'Root',
        ancestorDeptIds: ['dept_root'],
        externalId: '0',
        externalProvider: 'feishu',
        isDeleted: false,
        lastEventTs: 1,
        lastEventId: 'd0',
        unresolvedParent: false,
      });
      await transitionCp.upsertDepartment({
        deptId: 'feishu_dept:od_eng',
        parentDeptId: 'dept_root',
        name: 'Engineering',
        ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
        externalId: 'od_eng',
        departmentId: 'd_eng',
        externalProvider: 'feishu',
        isDeleted: false,
        lastEventTs: 1,
        lastEventId: 'd1',
        unresolvedParent: false,
      });
      await transitionCp.upsertUser({
        userId: 'feishu:on_tr_alice',
        displayName: 'Alice Transition',
        primaryDeptId: 'feishu_dept:od_eng',
        deptIds: ['feishu_dept:od_eng'],
        ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
        status: 'active',
        externalProvider: 'feishu',
        externalSubjectId: 'on_tr_alice',
        roles: ['platform_user'],
        attributes: {
          openId: 'ou_tr_alice',
          unionId: 'on_tr_alice',
          feishuUserId: 'emp_old',
        },
        permVersion: 1,
        isSynthetic: false,
        lastEventTs: 1,
        lastEventId: 'u1',
      });

      const authConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'feishu',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
        FEISHU_APP_ID: APP_ID,
        FEISHU_APP_SECRET: APP_SECRET,
        FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
      });
      const transitionProvider = createFeishuIdentityProvider({
        ...authConfig.feishu!,
        fetchImpl: async (input) => {
          const parsed = new URL(typeof input === 'string' ? input : input.toString());
          if (parsed.pathname === '/open-apis/authen/v2/oauth/token') {
            return new Response(
              JSON.stringify({ code: 0, access_token: 'u_at_tr', expires_in: 3600 }),
              { status: 200 },
            );
          }
          if (parsed.pathname === '/open-apis/authen/v1/user_info') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  union_id: 'on_tr_alice',
                  open_id: 'ou_tr_alice',
                  user_id: 'emp_new',
                  name: 'Alice Transition',
                },
              }),
              { status: 200 },
            );
          }
          if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
            return new Response(
              JSON.stringify({ code: 0, tenant_access_token: 't_at_tr', expire: 7200 }),
              { status: 200 },
            );
          }
          if (parsed.pathname === '/open-apis/contact/v3/users/on_tr_alice') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  user: {
                    union_id: 'on_tr_alice',
                    open_id: 'ou_tr_alice',
                    name: 'Alice Transition',
                    department_ids: ['od_eng'],
                  },
                },
              }),
              { status: 200 },
            );
          }
          if (parsed.pathname === '/open-apis/contact/v3/departments/od_eng') {
            return new Response(
              JSON.stringify({
                code: 0,
                data: {
                  department: {
                    open_department_id: 'od_eng',
                    department_id: 'd_eng',
                    parent_department_id: '0',
                    name: 'Engineering',
                  },
                },
              }),
              { status: 200 },
            );
          }
          throw new Error(`Unexpected URL: ${parsed.toString()}`);
        },
      });

      const server = createPlatformServer({
        domainExtension: TEST_DOMAIN_EXTENSION,
        lakeRoot: tmpDir,
        auth: { config: authConfig, provider: transitionProvider },
        controlPlane: { store: transitionCp, statePath: null },
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const res = await fetch(`${baseUrl}/api/auth/feishu/h5-login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: ORIGIN,
            'x-requested-with': 'XMLHttpRequest',
          },
          body: JSON.stringify({ code: 'h5_tr_code' }),
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as AuthFeishuH5LoginResponse;
        assert.equal(body.user.attributes?.feishuUserId, 'emp_new');
        assert.equal(
          (await transitionCp.getUser('feishu:on_tr_alice'))?.attributes?.feishuUserId,
          'emp_new',
        );
        assert.equal(
          (await transitionCp.getSession(body.session!.sessionId))?.user.attributes?.feishuUserId,
          'emp_new',
        );
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        );
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
