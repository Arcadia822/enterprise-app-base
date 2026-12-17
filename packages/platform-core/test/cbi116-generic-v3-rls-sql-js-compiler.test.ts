import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDuckDbNodeSlicePruner } from '../../analytics-core/src/server-slice-pruner.ts';
import type {
  ApiDomainExtension,
  AuthPermissionsResponse,
  AuthUserIdentity,
  CerbosPrincipal,
  ColumnWhitelist,
  DataSourcePolicyV3,
  DatasetManifestResponse,
  DomainCerbosPolicyBundle,
  DomainPermissionsCatalog,
  DrilldownResponse,
  EffectiveDataSourcePermission,
  McpStarterDataSourceDescriptor,
  OrgTreeMatchMode,
  PermissionsPolicyConfig,
  ResolvedDataSourceCondition,
} from '@local-bi/contracts';
import {
  BUILTIN_ADMIN_ROLE,
  BUILTIN_DEFAULT_ROLE,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  createDefaultPermissionsConfig,
  createMockIdentityProvider,
  createPlatformServer,
  resolveAuthConfigFromEnv,
} from '../src/index.ts';
import {
  compileGenericDataSourcePermissionsWhere,
  compileV3RlsSql,
  createV3RlsCompiler,
  evaluateV3RlsRow,
  filterRowsWithV3Rls,
  type V3RlsPolicyEntry,
  type V3RlsSchemaColumnMap,
  type V3RlsUserContext,
} from '../src/permissions/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const DUCKDB_DIST_DIR = path.resolve(
  __dirname,
  '../../analytics-core/node_modules/@duckdb/duckdb-wasm/dist',
);

const ORIGIN = 'http://localhost:3000';
const TEST_SECRET = 'cbi116-test-session-secret-0123456789abcdef';

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sqlLit(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  return `'${String(val).replace(/'/g, "''")}'`;
}

async function buildParquetFromRows(
  tableName: string,
  colDefs: readonly { readonly name: string; readonly sqlType: string }[],
  rows: readonly Record<string, unknown>[],
): Promise<{ readonly bytes: Uint8Array; readonly cleanup: () => void }> {
  const duckdbNode = req(path.join(DUCKDB_DIST_DIR, 'duckdb-node-blocking.cjs')) as {
    VoidLogger: new () => unknown;
    NODE_RUNTIME: unknown;
    createDuckDB: (bundles: unknown, logger: unknown, runtime: unknown) => Promise<{
      instantiate(): Promise<void>;
      open(cfg: Record<string, unknown>): void;
      connect(): { query(sql: string): unknown; close(): void };
      close?(): void;
    }>;
  };
  const db = await duckdbNode.createDuckDB(
    {
      mvp: {
        mainModule: path.join(DUCKDB_DIST_DIR, 'duckdb-mvp.wasm'),
        mainWorker: path.join(DUCKDB_DIST_DIR, 'duckdb-node-mvp.worker.cjs'),
      },
      eh: {
        mainModule: path.join(DUCKDB_DIST_DIR, 'duckdb-eh.wasm'),
        mainWorker: path.join(DUCKDB_DIST_DIR, 'duckdb-node-eh.worker.cjs'),
      },
    },
    new duckdbNode.VoidLogger(),
    duckdbNode.NODE_RUNTIME,
  );
  await db.instantiate();
  db.open({ query: { castBigIntToDouble: true } });
  const scratchDir = fs.mkdtempSync(path.join(tmpdir(), `cbi116-${tableName}-`));
  const parquetPath = path.join(scratchDir, `${tableName}.parquet`);
  const conn = db.connect();
  try {
    conn.query(
      `CREATE TABLE ${tableName} (${colDefs.map((c) => `"${c.name}" ${c.sqlType}`).join(', ')});`,
    );
    for (const row of rows) {
      const vals = colDefs.map((c) => sqlLit(row[c.name])).join(', ');
      conn.query(`INSERT INTO ${tableName} VALUES (${vals});`);
    }
    conn.query(`COPY ${tableName} TO '${parquetPath.replace(/'/g, "''")}' (FORMAT PARQUET);`);
    const bytes = new Uint8Array(fs.readFileSync(parquetPath));
    return {
      bytes,
      cleanup: () => {
        try {
          fs.rmSync(scratchDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      },
    };
  } finally {
    conn.close();
    db.close?.();
  }
}

async function httpCall(
  baseUrl: string,
  urlPath: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  },
): Promise<{
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly text: string;
  readonly bytes: Uint8Array;
}> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: init?.method ?? 'GET',
    headers: {
      ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const arrBuf = await res.arrayBuffer();
  const bytes = new Uint8Array(arrBuf);
  const text = Buffer.from(bytes).toString('utf8');
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  return { status: res.status, headers, text, bytes };
}

function extractCookiePair(headers: Record<string, string>, name: string): string {
  const raw = headers['set-cookie'] ?? '';
  const match = new RegExp(`${name}=([^;]+)`).exec(raw);
  assert.ok(match, `Expected Set-Cookie for ${name}, got: ${raw}`);
  return `${name}=${match[1]}`;
}

const ACME_CATALOG: DomainPermissionsCatalog = {
  pages: [
    {
      id: 'tickets',
      group: 'core',
      label: { zh: '工单台账', en: 'Tickets' },
      supportsVariableFilter: false,
      variableKeys: [],
    },
  ],
  departmentOptions: [
    { key: 'org_eng', canonicalId: 'org_eng', label: { zh: '工程部', en: 'Engineering' }, level: 1, aliases: ['ENG'] },
    { key: 'org_eng_core', canonicalId: 'org_eng_core', label: { zh: '核心平台', en: 'Core Platform' }, level: 2, parentKey: 'org_eng' },
    { key: 'org_eng_core_sre', canonicalId: 'org_eng_core_sre', label: { zh: 'SRE 组', en: 'SRE Squad' }, level: 3, parentKey: 'org_eng_core' },
    { key: 'org_eng_core_sre_oncall', canonicalId: 'org_eng_core_sre_oncall', label: { zh: '值守分队', en: 'On-Call Pod' }, level: 4, parentKey: 'org_eng_core_sre' },
    { key: 'org_eng_app', canonicalId: 'org_eng_app', label: { zh: '应用组', en: 'App Team' }, level: 2, parentKey: 'org_eng' },
    { key: 'org_sales', canonicalId: 'org_sales', label: { zh: '销售部', en: 'Sales' }, level: 1, aliases: ['SALES'] },
    { key: 'org_sales_west', canonicalId: 'org_sales_west', label: { zh: '西区团队', en: 'West Team' }, level: 2, parentKey: 'org_sales' },
  ],
  dataSources: [
    {
      key: 'tickets',
      label: { zh: '工单', en: 'Tickets' },
      supportedActions: ['read', 'create', 'update'],
      targetKinds: ['ticket_row'],
      sliceNames: ['tickets_detail'],
      fields: [
        { key: 'org_unit', label: { zh: '组织单元', en: 'Org Unit' }, type: 'org_hierarchy' },
        { key: 'assignee_id', label: { zh: '负责人', en: 'Assignee' }, type: 'user_id' },
        {
          key: 'priority',
          label: { zh: '优先级', en: 'Priority' },
          type: 'enum',
          enumOptions: [
            { value: 'P0', label: { zh: '紧急', en: 'Critical' } },
            { value: 'P1', label: { zh: '高', en: 'High' } },
            { value: 'P2', label: { zh: '中', en: 'Medium' } },
          ],
        },
        { key: 'title', label: { zh: '标题', en: 'Title' }, type: 'string' },
        { key: 'amount', label: { zh: '金额', en: 'Amount' }, type: 'number' },
        { key: 'created_date', label: { zh: '创建日期', en: 'Created Date' }, type: 'date' },
        { key: 'is_escalated', label: { zh: '是否升级', en: 'Escalated' }, type: 'boolean' },
      ],
    },
  ],
};

const ACME_SCHEMA_COLS: V3RlsSchemaColumnMap = {
  org_unit: ['org_unit'],
  assignee_id: ['assignee_id'],
  priority: ['priority'],
  title: ['title'],
  amount: ['amount'],
  created_date: ['created_date'],
  is_escalated: ['is_escalated'],
};

const ACME_COL_DEFS = [
  { name: 'id', sqlType: 'VARCHAR' },
  { name: 'org_unit', sqlType: 'VARCHAR' },
  { name: 'assignee_id', sqlType: 'VARCHAR' },
  { name: 'priority', sqlType: 'VARCHAR' },
  { name: 'title', sqlType: 'VARCHAR' },
  { name: 'amount', sqlType: 'DOUBLE' },
  { name: 'created_date', sqlType: 'VARCHAR' },
  { name: 'is_escalated', sqlType: 'BOOLEAN' },
] as const;

const ACME_ROWS: Record<string, unknown>[] = [
  {
    id: 'T1',
    org_unit: 'org_eng',
    assignee_id: 'u_alice',
    priority: 'P0',
    title: 'API Gateway 50% Spike',
    amount: 0,
    created_date: '2026-01-15',
    is_escalated: true,
  },
  {
    id: 'T2',
    org_unit: 'org_eng_core',
    assignee_id: 'feishu:u_bob',
    priority: 'P1',
    title: 'Cache_Key Eviction Bug',
    amount: 125.5,
    created_date: '2026-03-01T08:30:00Z',
    is_escalated: false,
  },
  {
    id: 'T3',
    org_unit: 'org_eng_core_sre',
    assignee_id: 'U_ALICE',
    priority: 'P2',
    title: 'Backslash \\ Path Check',
    amount: -42.25,
    created_date: '2026-06-20',
    is_escalated: true,
  },
  {
    id: 'T4',
    org_unit: 'org_eng_core_sre_oncall',
    assignee_id: 'u_carol',
    priority: 'P0',
    title: 'OnCall Pager Duty',
    amount: 999.99,
    created_date: '2026-09-10',
    is_escalated: false,
  },
  {
    id: 'T5',
    org_unit: 'org_eng_app',
    assignee_id: 'u_dave',
    priority: 'p1',
    title: '   ',
    amount: null,
    created_date: '2026-02-30', // invalid calendar date
    is_escalated: null,
  },
  {
    id: 'T6',
    org_unit: 'org_sales_west',
    assignee_id: 'u_eve',
    priority: null,
    title: null,
    amount: 500,
    created_date: null,
    is_escalated: false,
  },
  {
    id: 'T7',
    org_unit: null,
    assignee_id: null,
    priority: '',
    title: 'Orphan Ticket',
    amount: 100.004,
    created_date: '2024-02-29', // leap year valid date
    is_escalated: true,
  },
];

describe('CBI-116: Generic Domain-Agnostic V3 RLS SQL + JS Compiler', () => {
  test('1. Real DuckDB SQL <-> Pure JS parity across ALL 12 operators, all 7 field types, and null/empty/case/date/number/boolean edge cases', async () => {
    const pruner = createDuckDbNodeSlicePruner({ distDir: DUCKDB_DIST_DIR });
    const parquet = await buildParquetFromRows('tickets', ACME_COL_DEFS, ACME_ROWS);
    const compiler = createV3RlsCompiler({ catalog: ACME_CATALOG });

    try {
      const cases: Array<{
        readonly label: string;
        readonly condition: ResolvedDataSourceCondition;
        readonly expectedIds: readonly string[];
      }> = [
        // String / Enum operators
        { label: 'string eq case-insensitive', condition: { field: 'priority', operator: 'eq', values: ['p1'] }, expectedIds: ['T2', 'T5'] },
        { label: 'string neq null-fail-closed', condition: { field: 'priority', operator: 'neq', values: ['P0'] }, expectedIds: ['T2', 'T3', 'T5'] },
        { label: 'enum in multi', condition: { field: 'priority', operator: 'in', values: ['P0', 'P2'] }, expectedIds: ['T1', 'T3', 'T4'] },
        { label: 'enum not_in null-fail-closed', condition: { field: 'priority', operator: 'not_in', values: ['P0', 'P1'] }, expectedIds: ['T3'] },
        { label: 'string contains LIKE % escape', condition: { field: 'title', operator: 'contains', values: ['50%'] }, expectedIds: ['T1'] },
        { label: 'string contains LIKE _ escape', condition: { field: 'title', operator: 'contains', values: ['cache_key'] }, expectedIds: ['T2'] },
        { label: 'string contains LIKE \\ escape', condition: { field: 'title', operator: 'contains', values: ['\\'] }, expectedIds: ['T3'] },
        { label: 'string not_contains null/whitespace fail-closed', condition: { field: 'title', operator: 'not_contains', values: ['bug', 'spike'] }, expectedIds: ['T3', 'T4', 'T7'] },
        { label: 'string is_empty', condition: { field: 'title', operator: 'is_empty', values: [] }, expectedIds: ['T5', 'T6'] },
        { label: 'string is_not_empty', condition: { field: 'title', operator: 'is_not_empty', values: [] }, expectedIds: ['T1', 'T2', 'T3', 'T4', 'T7'] },
        { label: 'string gt lexicographical', condition: { field: 'title', operator: 'gt', values: ['c'] }, expectedIds: ['T2', 'T4', 'T7'] },
        { label: 'string lte lexicographical', condition: { field: 'title', operator: 'lte', values: ['c'] }, expectedIds: ['T1', 'T3'] },

        // Number operators
        { label: 'number eq zero', condition: { field: 'amount', operator: 'eq', values: ['0'] }, expectedIds: ['T1'] },
        { label: 'number eq negative', condition: { field: 'amount', operator: 'eq', values: ['-42.25'] }, expectedIds: ['T3'] },
        { label: 'number neq null-fail-closed', condition: { field: 'amount', operator: 'neq', values: ['0', '500'] }, expectedIds: ['T2', 'T3', 'T4', 'T7'] },
        { label: 'number in', condition: { field: 'amount', operator: 'in', values: ['125.5', '100.004'] }, expectedIds: ['T2', 'T7'] },
        { label: 'number not_in', condition: { field: 'amount', operator: 'not_in', values: ['0', '125.5', '-42.25'] }, expectedIds: ['T4', 'T6', 'T7'] },
        { label: 'number gt', condition: { field: 'amount', operator: 'gt', values: ['125.5'] }, expectedIds: ['T4', 'T6'] },
        { label: 'number gte', condition: { field: 'amount', operator: 'gte', values: ['125.5'] }, expectedIds: ['T2', 'T4', 'T6'] },
        { label: 'number lt', condition: { field: 'amount', operator: 'lt', values: ['0'] }, expectedIds: ['T3'] },
        { label: 'number lte', condition: { field: 'amount', operator: 'lte', values: ['0'] }, expectedIds: ['T1', 'T3'] },
        { label: 'number is_empty', condition: { field: 'amount', operator: 'is_empty', values: [] }, expectedIds: ['T5'] },
        { label: 'number is_not_empty', condition: { field: 'amount', operator: 'is_not_empty', values: [] }, expectedIds: ['T1', 'T2', 'T3', 'T4', 'T6', 'T7'] },

        // Date operators (including ISO timestamp & invalid calendar date fail-closed)
        { label: 'date eq ISO timestamp day', condition: { field: 'created_date', operator: 'eq', values: ['2026-03-01'] }, expectedIds: ['T2'] },
        { label: 'date eq leap day', condition: { field: 'created_date', operator: 'eq', values: ['2024-02-29'] }, expectedIds: ['T7'] },
        { label: 'date neq excludes null and invalid 2026-02-30', condition: { field: 'created_date', operator: 'neq', values: ['2026-01-15'] }, expectedIds: ['T2', 'T3', 'T4', 'T7'] },
        { label: 'date gt', condition: { field: 'created_date', operator: 'gt', values: ['2026-03-01'] }, expectedIds: ['T3', 'T4'] },
        { label: 'date gte', condition: { field: 'created_date', operator: 'gte', values: ['2026-03-01'] }, expectedIds: ['T2', 'T3', 'T4'] },
        { label: 'date lt', condition: { field: 'created_date', operator: 'lt', values: ['2026-03-01'] }, expectedIds: ['T1', 'T7'] },
        { label: 'date lte', condition: { field: 'created_date', operator: 'lte', values: ['2026-03-01'] }, expectedIds: ['T1', 'T2', 'T7'] },
        { label: 'date is_empty', condition: { field: 'created_date', operator: 'is_empty', values: [] }, expectedIds: ['T6'] },
        { label: 'date is_not_empty', condition: { field: 'created_date', operator: 'is_not_empty', values: [] }, expectedIds: ['T1', 'T2', 'T3', 'T4', 'T5', 'T7'] },

        // Boolean operators
        { label: 'boolean eq true', condition: { field: 'is_escalated', operator: 'eq', values: ['true'] }, expectedIds: ['T1', 'T3', 'T7'] },
        { label: 'boolean neq true excludes null', condition: { field: 'is_escalated', operator: 'neq', values: ['true'] }, expectedIds: ['T2', 'T4', 'T6'] },
        { label: 'boolean is_empty', condition: { field: 'is_escalated', operator: 'is_empty', values: [] }, expectedIds: ['T5'] },
        { label: 'boolean is_not_empty', condition: { field: 'is_escalated', operator: 'is_not_empty', values: [] }, expectedIds: ['T1', 'T2', 'T3', 'T4', 'T6', 'T7'] },

        // User ID prefix & case normalization
        { label: 'user_id eq feishu prefix normalization', condition: { field: 'assignee_id', operator: 'eq', values: ['u_bob'] }, expectedIds: ['T2'] },
        { label: 'user_id eq case-insensitive', condition: { field: 'assignee_id', operator: 'eq', values: ['feishu:u_alice'] }, expectedIds: ['T1', 'T3'] },
        { label: 'user_id not_in null-fail-closed', condition: { field: 'assignee_id', operator: 'not_in', values: ['u_alice', 'u_bob'] }, expectedIds: ['T4', 'T5', 'T6'] },
      ];

      for (const tc of cases) {
        const rule: EffectiveDataSourcePermission = {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [{ combinator: 'all', conditions: [tc.condition] }],
        };
        const compiled = compiler.compileSql({
          rule,
          dataSourceKey: 'tickets',
          schemaCols: ACME_SCHEMA_COLS,
        });
        assert.equal(compiled.allowed, true, `[${tc.label}] SQL must be allowed`);
        const duckRes = await pruner.queryParquetRows({
          bytes: parquet.bytes,
          compiledWhere: compiled,
          limit: 100,
          offset: 0,
        });
        const sqlIds = duckRes.rows.map((r) => String(r.id)).sort();
        const jsIds = compiler
          .filterRows({
            rows: ACME_ROWS,
            rule,
            dataSourceKey: 'tickets',
            schemaCols: ACME_SCHEMA_COLS,
          })
          .map((r) => String(r.id))
          .sort();
        const expected = [...tc.expectedIds].sort();
        assert.deepEqual(jsIds, expected, `[${tc.label}] JS mismatch`);
        assert.deepEqual(sqlIds, expected, `[${tc.label}] DuckDB SQL mismatch (sql=${compiled.sql})`);
      }

      // JS array cell support
      const arrayRows = [
        { id: 'A1', title: ['alpha', 'beta'] },
        { id: 'A2', title: ['gamma'] },
        { id: 'A3', title: [] },
        { id: 'A4', title: ['   '] },
      ];
      assert.deepEqual(
        filterRowsWithV3Rls({
          rows: arrayRows,
          catalog: ACME_CATALOG,
          dataSourceKey: 'tickets',
          schemaCols: { title: ['title'] },
          rule: {
            allowed: true,
            mode: 'expression',
            allowedValues: [],
            expressions: [{ combinator: 'all', conditions: [{ field: 'title', operator: 'contains', values: ['bet'] }] }],
          },
        }).map((r) => r.id),
        ['A1'],
      );
      assert.deepEqual(
        filterRowsWithV3Rls({
          rows: arrayRows,
          catalog: ACME_CATALOG,
          dataSourceKey: 'tickets',
          schemaCols: { title: ['title'] },
          rule: {
            allowed: true,
            mode: 'expression',
            allowedValues: [],
            expressions: [{ combinator: 'all', conditions: [{ field: 'title', operator: 'is_empty', values: [] }] }],
          },
        }).map((r) => r.id),
        ['A3', 'A4'],
      );
    } finally {
      parquet.cleanup();
    }
  });

  test('2. Real DuckDB SQL <-> JS parity for orgHierarchy (4-level subtrees, all 4 OrgTreeMatchModes, L1=L2 auto-fold), related_to_me, entityRelations, multi-role union & explicit deny precedence', async () => {
    const pruner = createDuckDbNodeSlicePruner({ distDir: DUCKDB_DIST_DIR });
    const parquet = await buildParquetFromRows('tickets_org', ACME_COL_DEFS, ACME_ROWS);
    const compiler = createV3RlsCompiler({ catalog: ACME_CATALOG });

    try {
      const orgModeCases: Array<{
        readonly mode: OrgTreeMatchMode;
        readonly target: string;
        readonly expectedIds: readonly string[];
      }> = [
        { mode: 'exact', target: 'org_eng', expectedIds: ['T1'] },
        { mode: 'self_and_descendants', target: 'org_eng', expectedIds: ['T1', 'T2', 'T3', 'T4', 'T5'] },
        { mode: 'exact', target: 'org_eng_core_sre', expectedIds: ['T3'] },
        { mode: 'self_and_descendants', target: 'org_eng_core_sre', expectedIds: ['T3', 'T4'] },
        { mode: 'self_and_ancestors', target: 'org_eng_core_sre', expectedIds: ['T1', 'T2', 'T3'] },
        { mode: 'ancestors_self_and_descendants', target: 'org_eng_core_sre', expectedIds: ['T1', 'T2', 'T3', 'T4'] },
      ];

      for (const tc of orgModeCases) {
        const policy: DataSourcePolicyV3 = {
          enabled: true,
          actions: ['read'],
          recordScope: {
            kind: 'conditions',
            conditionGroup: {
              combinator: 'and',
              conditions: [
                {
                  field: 'org_unit',
                  operator: 'org_matches_user',
                  orgTreeMode: tc.mode,
                  valueSource: { kind: 'current_user_org', orgTreeMode: tc.mode },
                },
              ],
            },
          },
        };
        const userContext: V3RlsUserContext = { orgUnitKeys: [tc.target] };
        const compiled = compiler.compileSql({
          policy,
          userContext,
          dataSourceKey: 'tickets',
          schemaCols: ACME_SCHEMA_COLS,
        });
        assert.equal(compiled.allowed, true);
        const duckRes = await pruner.queryParquetRows({
          bytes: parquet.bytes,
          compiledWhere: compiled,
          limit: 100,
          offset: 0,
        });
        const sqlIds = duckRes.rows.map((r) => String(r.id)).sort();
        const jsIds = compiler
          .filterRows({
            rows: ACME_ROWS,
            policy,
            userContext,
            dataSourceKey: 'tickets',
            schemaCols: ACME_SCHEMA_COLS,
          })
          .map((r) => String(r.id))
          .sort();
        assert.deepEqual(jsIds, [...tc.expectedIds].sort(), `[org ${tc.mode}] JS mismatch`);
        assert.deepEqual(sqlIds, [...tc.expectedIds].sort(), `[org ${tc.mode}] SQL mismatch`);
      }

      // related_to_me (OR and AND combinators)
      const userAliceSre: V3RlsUserContext = {
        userId: 'u_alice',
        orgUnitKeys: ['org_eng_core_sre'],
      };
      for (const combinator of ['or', 'and'] as const) {
        const relPolicy: DataSourcePolicyV3 = {
          enabled: true,
          actions: ['read'],
          recordScope: {
            kind: 'related_to_me',
            combinator,
            targets: [
              { kind: 'user_field', field: 'assignee_id' },
              { kind: 'org_field', field: 'org_unit', orgTreeMode: 'self_and_descendants' },
            ],
          },
        };
        const compiled = compiler.compileSql({
          policy: relPolicy,
          userContext: userAliceSre,
          dataSourceKey: 'tickets',
          schemaCols: ACME_SCHEMA_COLS,
        });
        const duckRes = await pruner.queryParquetRows({
          bytes: parquet.bytes,
          compiledWhere: compiled,
          limit: 100,
          offset: 0,
        });
        const sqlIds = duckRes.rows.map((r) => String(r.id)).sort();
        const jsIds = compiler
          .filterRows({
            rows: ACME_ROWS,
            policy: relPolicy,
            userContext: userAliceSre,
            dataSourceKey: 'tickets',
            schemaCols: ACME_SCHEMA_COLS,
          })
          .map((r) => String(r.id))
          .sort();
        // u_alice owns T1, T3; SRE subtree contains T3, T4
        const expected = combinator === 'or' ? ['T1', 'T3', 'T4'] : ['T3'];
        assert.deepEqual(jsIds, expected, `[related_to_me ${combinator}] JS mismatch`);
        assert.deepEqual(sqlIds, expected, `[related_to_me ${combinator}] SQL mismatch`);
      }

      // entityRelations binding (virtual relation field mapped to physical FK column)
      const entityRelPolicy: DataSourcePolicyV3 = {
        enabled: true,
        actions: ['read'],
        recordScope: {
          kind: 'conditions',
          conditionGroup: {
            combinator: 'and',
            conditions: [{ field: 'owner_entity', operator: 'is_current_user' }],
          },
        },
      };
      const relCompiled = compiler.compileSql({
        policy: entityRelPolicy,
        userContext: { userId: 'u_alice' },
        dataSourceKey: 'tickets',
        schemaCols: ACME_SCHEMA_COLS,
        entityRelations: [{ field: 'owner_entity', targetEntity: 'user', columns: ['assignee_id'] }],
      });
      const relSqlIds = (
        await pruner.queryParquetRows({ bytes: parquet.bytes, compiledWhere: relCompiled, limit: 100, offset: 0 })
      ).rows
        .map((r) => String(r.id))
        .sort();
      const relJsIds = compiler
        .filterRows({
          rows: ACME_ROWS,
          policy: entityRelPolicy,
          userContext: { userId: 'u_alice' },
          dataSourceKey: 'tickets',
          schemaCols: ACME_SCHEMA_COLS,
          entityRelations: [{ field: 'owner_entity', targetEntity: 'user', columns: ['assignee_id'] }],
        })
        .map((r) => String(r.id))
        .sort();
      assert.deepEqual(relJsIds, ['T1', 'T3']);
      assert.deepEqual(relSqlIds, ['T1', 'T3']);

      // Multi-role union + explicit deny precedence (nested AND/OR + allow/deny)
      const policies: readonly V3RlsPolicyEntry[] = [
        {
          roleId: 'role_eng',
          effect: 'allow',
          policy: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'and',
                conditions: [
                  {
                    field: 'org_unit',
                    operator: 'org_self_and_descendants',
                    valueSource: { kind: 'literal', values: ['org_eng'] },
                  },
                ],
              },
            },
          },
        },
        {
          roleId: 'role_high_value',
          effect: 'allow',
          policy: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'and',
                conditions: [
                  { field: 'amount', operator: 'gte', valueSource: { kind: 'literal', values: ['500'] } },
                ],
              },
            },
          },
        },
        {
          roleId: 'deny_p0_escalated',
          effect: 'deny',
          policy: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'and',
                conditions: [
                  { field: 'priority', operator: 'eq', valueSource: { kind: 'literal', values: ['P0'] } },
                  { field: 'is_escalated', operator: 'eq', valueSource: { kind: 'literal', values: ['true'] } },
                ],
              },
            },
          },
        },
      ];
      // Allow union: org_eng (T1,T2,T3,T4,T5) U amount>=500 (T4,T6) = T1,T2,T3,T4,T5,T6
      // Deny: priority=P0 AND is_escalated=true = T1
      // Final: T2, T3, T4, T5, T6
      const multiCompiled = compiler.compileSql({
        policies,
        dataSourceKey: 'tickets',
        schemaCols: ACME_SCHEMA_COLS,
      });
      const multiSqlIds = (
        await pruner.queryParquetRows({ bytes: parquet.bytes, compiledWhere: multiCompiled, limit: 100, offset: 0 })
      ).rows
        .map((r) => String(r.id))
        .sort();
      const multiJsIds = compiler
        .filterRows({
          rows: ACME_ROWS,
          policies,
          dataSourceKey: 'tickets',
          schemaCols: ACME_SCHEMA_COLS,
        })
        .map((r) => String(r.id))
        .sort();
      assert.deepEqual(multiJsIds, ['T2', 'T3', 'T4', 'T5', 'T6']);
      assert.deepEqual(multiSqlIds, ['T2', 'T3', 'T4', 'T5', 'T6']);

      // Unconditional deny overrides allow-all
      const denyAllPolicies: readonly V3RlsPolicyEntry[] = [
        { effect: 'allow', policy: { enabled: true, actions: ['read'], recordScope: { kind: 'all' } } },
        { effect: 'deny', policy: { enabled: true, actions: ['read'], recordScope: { kind: 'all' } } },
      ];
      const denyAllSql = compiler.compileSql({
        policies: denyAllPolicies,
        dataSourceKey: 'tickets',
        schemaCols: ACME_SCHEMA_COLS,
      });
      assert.equal(denyAllSql.allowed, false);
      assert.equal(denyAllSql.sql, '1 = 0');
      assert.equal(
        compiler.filterRows({
          rows: ACME_ROWS,
          policies: denyAllPolicies,
          dataSourceKey: 'tickets',
          schemaCols: ACME_SCHEMA_COLS,
        }).length,
        0,
      );

      // L1=L2 auto-fold in generic structured multi-column org rows
      const foldedRows = [
        { id: 'F1', l1_dept_id: 'org_eng', l2_dept_id: 'org_eng', l3_dept_id: null, org_path: 'org_eng / org_eng' },
        { id: 'F2', l1_dept_id: 'org_eng', l2_dept_id: 'org_eng', l3_dept_id: 'org_eng_core', org_path: 'org_eng / org_eng / org_eng_core' },
      ];
      const structuredCols: V3RlsSchemaColumnMap = {
        org_unit: ['l1_dept_id', 'l2_dept_id', 'l3_dept_id', 'org_path'],
      };
      const exactEngRule: EffectiveDataSourcePermission = {
        allowed: true,
        mode: 'expression',
        allowedValues: [],
        expressions: [
          {
            combinator: 'all',
            conditions: [{ field: 'org_unit', operator: 'in', values: ['org_eng'], fieldType: 'org_hierarchy', orgTreeMode: 'exact' }],
          },
        ],
      };
      const foldedJsExact = compiler
        .filterRows({ rows: foldedRows, rule: exactEngRule, dataSourceKey: 'tickets', schemaCols: structuredCols })
        .map((r) => r.id);
      assert.deepEqual(foldedJsExact, ['F1'], 'L1=L2 fold must keep F1 as L1 leaf and exclude deeper F2 under exact(L1)');
    } finally {
      parquet.cleanup();
    }
  });

  test('3. SQL injection hardening, column whitelist enforcement, fail-closed unknown fields/operators, PostgreSQL dialect & browser-safe bundle check', async () => {
    const pruner = createDuckDbNodeSlicePruner({ distDir: DUCKDB_DIST_DIR });
    const parquet = await buildParquetFromRows('tickets_sec', ACME_COL_DEFS, ACME_ROWS);
    const compiler = createV3RlsCompiler({ catalog: ACME_CATALOG });

    try {
      const payloads = [
        "' OR '1'='1",
        "'; DROP TABLE tickets_sec; --",
        'P0") OR 1=1 --',
        '100% UNION SELECT * FROM pg_shadow',
      ];
      for (const payload of payloads) {
        const rule: EffectiveDataSourcePermission = {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [{ combinator: 'all', conditions: [{ field: 'title', operator: 'eq', values: [payload] }] }],
        };
        const compiled = compiler.compileSql({
          rule,
          dataSourceKey: 'tickets',
          schemaCols: ACME_SCHEMA_COLS,
        });
        assert.equal(compiled.allowed, true);
        assert.equal(compiled.sql.includes(payload), false, 'Injection payload must never be interpolated into SQL');
        assert.equal(compiled.sql.includes('DROP TABLE'), false);
        assert.equal(compiled.sql.includes('UNION SELECT'), false);
        const duckRes = await pruner.queryParquetRows({
          bytes: parquet.bytes,
          compiledWhere: compiled,
          limit: 100,
          offset: 0,
        });
        assert.equal(duckRes.rows.length, 0);
      }

      // Unknown / prototype-pollution fields MUST fail closed EVEN for is_empty / neq / not_in / not_contains
      for (const badField of ['nonexistent', '__proto__', 'constructor', 'toString', 'secret_col']) {
        for (const op of ['eq', 'neq', 'in', 'not_in', 'contains', 'not_contains', 'is_empty', 'is_not_empty'] as const) {
          const badRule: EffectiveDataSourcePermission = {
            allowed: true,
            mode: 'expression',
            allowedValues: [],
            expressions: [{ combinator: 'all', conditions: [{ field: badField, operator: op, values: ['x'] }] }],
          };
          const sqlRes = compiler.compileSql({
            rule: badRule,
            dataSourceKey: 'tickets',
            schemaCols: ACME_SCHEMA_COLS,
          });
          assert.equal(sqlRes.allowed, false, `SQL must fail closed for ${badField} ${op}`);
          assert.equal(sqlRes.sql, '1 = 0');
          assert.equal(
            compiler.evaluateRow({
              row: ACME_ROWS[0]!,
              rule: badRule,
              dataSourceKey: 'tickets',
              schemaCols: ACME_SCHEMA_COLS,
            }),
            false,
            `JS must fail closed for ${badField} ${op}`,
          );
        }
      }

      // Unsafe column identifier in schemaCols MUST be stripped and fail closed
      const unsafeColRes = compileV3RlsSql({
        rule: {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [{ combinator: 'all', conditions: [{ field: 'evil', operator: 'eq', values: ['x'] }] }],
        },
        schemaCols: { evil: ['title; DROP TABLE x --'] },
      });
      assert.equal(unsafeColRes.allowed, false);
      assert.equal(unsafeColRes.sql, '1 = 0');

      // Unknown operator MUST fail closed
      const unknownOpRule: EffectiveDataSourcePermission = {
        allowed: true,
        mode: 'expression',
        allowedValues: [],
        expressions: [
          {
            combinator: 'all',
            conditions: [{ field: 'priority', operator: 'regex_match' as never, values: ['.*'] }],
          },
        ],
      };
      assert.equal(
        compiler.compileSql({ rule: unknownOpRule, dataSourceKey: 'tickets', schemaCols: ACME_SCHEMA_COLS }).sql,
        '1 = 0',
      );
      assert.equal(
        compiler.evaluateRow({
          row: ACME_ROWS[0]!,
          rule: unknownOpRule,
          dataSourceKey: 'tickets',
          schemaCols: ACME_SCHEMA_COLS,
        }),
        false,
      );

      // PostgreSQL dialect generates safe PG-native parameterized SQL (no DuckDB-only functions)
      const pgRule: EffectiveDataSourcePermission = {
        allowed: true,
        mode: 'expression',
        allowedValues: [],
        expressions: [
          {
            combinator: 'all',
            conditions: [
              { field: 'priority', operator: 'in', values: ['P0', 'P1'] },
              { field: 'amount', operator: 'gte', values: ['100'] },
              { field: 'is_escalated', operator: 'eq', values: ['true'] },
              { field: 'created_date', operator: 'gt', values: ['2025-01-01'] },
            ],
          },
        ],
      };
      const pgCompiled = compiler.compileSql({
        rule: pgRule,
        dataSourceKey: 'tickets',
        schemaCols: ACME_SCHEMA_COLS,
        dialect: 'postgres',
      });
      assert.equal(pgCompiled.allowed, true);
      assert.ok(pgCompiled.sql.includes('= ANY($1::text[])'), `Expected PG ANY() in: ${pgCompiled.sql}`);
      assert.ok(pgCompiled.sql.includes('"priority"'), 'Identifiers must be safely double-quoted');
      assert.equal(pgCompiled.sql.includes('list_contains'), false, 'PG SQL must not contain DuckDB list_contains');
      assert.equal(pgCompiled.sql.includes('TRY_CAST'), false, 'PG SQL must not contain DuckDB TRY_CAST');
      assert.equal(pgCompiled.sql.includes('regexp_matches'), false, 'PG SQL must not contain DuckDB regexp_matches');
      assert.equal(pgCompiled.params.length, 4);

      // Pure browser-safe bundle verification: bundling @local-bi/platform-core/permissions with platform='browser'
      // MUST succeed with ZERO Node.js built-ins, ZERO pg, ZERO DuckDB imports!
      const rootReq = createRequire(path.join(REPO_ROOT, 'package.json'));
      const viteReq = createRequire(rootReq.resolve('vite/package.json'));
      const esbuild = viteReq('esbuild') as {
        build: (opts: Record<string, unknown>) => Promise<{
          outputFiles: Array<{ text: string }>;
        }>;
      };
      const bundleRes = await esbuild.build({
        entryPoints: [path.resolve(__dirname, '../src/permissions/index.ts')],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
      });
      const bundleText = bundleRes.outputFiles[0]?.text ?? '';
      assert.ok(bundleText.length > 500, 'Browser bundle must contain compiled V3 RLS functions');
      assert.equal(/\bnode:(fs|path|crypto|http|os|child_process)\b/.test(bundleText), false, 'Browser bundle must contain zero node:* imports');
      assert.equal(/\bfrom\s+["']pg["']/.test(bundleText), false, 'Browser bundle must not import pg');
      assert.equal(/duckdb-wasm/.test(bundleText), false, 'Browser bundle must not import duckdb-wasm');
    } finally {
      parquet.cleanup();
    }
  });

  test('4. End-to-end synthetic custom domain with ZERO custom RLS hooks enforces V3 RLS across Web manifest/slices (JSON+Parquet), drilldown & Starter MCP (zero 1=0 false deny!)', async () => {
    const pruner = createDuckDbNodeSlicePruner({ distDir: DUCKDB_DIST_DIR });
    const lakeRoot = fs.mkdtempSync(path.join(tmpdir(), 'cbi116-acme-e2e-'));
    const parquet = await buildParquetFromRows('tickets_detail', ACME_COL_DEFS, ACME_ROWS);

    try {
      const domainId = 'acme-tickets';
      const version = 'v1-acme';
      const vDir = path.join(lakeRoot, domainId, 'lake', `v=${version}`);
      fs.mkdirSync(path.join(vDir, 'dwd'), { recursive: true });
      const jsonBytes = Buffer.from(JSON.stringify(ACME_ROWS), 'utf8');
      fs.writeFileSync(path.join(vDir, 'dwd', 'tickets_detail.json'), jsonBytes);
      fs.writeFileSync(path.join(vDir, 'dwd', 'tickets_detail.parquet'), parquet.bytes);
      fs.writeFileSync(
        path.join(vDir, 'release-manifest.json'),
        JSON.stringify({
          domainId,
          dataVersion: version,
          generatedAt: '2026-12-17T00:00:00Z',
          artifacts: [
            {
              name: 'tickets_detail',
              path: 'dwd/tickets_detail.parquet',
              format: 'parquet',
              rowCount: ACME_ROWS.length,
              byteSize: parquet.bytes.byteLength,
              sha256: sha256Hex(parquet.bytes),
              alternates: {
                parquet: {
                  path: 'dwd/tickets_detail.parquet',
                  rowCount: ACME_ROWS.length,
                  byteSize: parquet.bytes.byteLength,
                  sha256: sha256Hex(parquet.bytes),
                },
                json: {
                  path: 'dwd/tickets_detail.json',
                  rowCount: ACME_ROWS.length,
                  byteSize: jsonBytes.byteLength,
                  sha256: sha256Hex(jsonBytes),
                },
              },
            },
          ],
        }),
      );
      fs.writeFileSync(
        path.join(lakeRoot, domainId, 'current-pointer.json'),
        JSON.stringify({
          domainId,
          activeVersion: version,
          previousVersion: null,
          switchedAt: '2026-12-17T00:00:00Z',
          manifestPath: `lake/v=${version}/release-manifest.json`,
        }),
      );

      const whitelist: ColumnWhitelist = {
        ticket_row: {
          org_unit: { col: 'org_unit', duckdbType: 'VARCHAR' },
          assignee_id: { col: 'assignee_id', duckdbType: 'VARCHAR' },
          priority: { col: 'priority', duckdbType: 'VARCHAR' },
        },
      };

      const dataSourceCatalog: readonly McpStarterDataSourceDescriptor[] = [
        {
          key: 'tickets',
          permissionDataSourceKey: 'tickets',
          label: { zh: '工单', en: 'Tickets' },
          description: { zh: '工单记录', en: 'Ticket records' },
          primaryEntityType: 'ticket',
          sliceName: 'tickets_detail',
          targetKind: 'ticket_row',
          orgField: 'org_unit',
          fields: [
            { key: 'id', label: { zh: 'ID', en: 'ID' }, type: 'string' },
            { key: 'org_unit', label: { zh: '组织单元', en: 'Org Unit' }, type: 'org_hierarchy' },
            { key: 'assignee_id', label: { zh: '负责人', en: 'Assignee' }, type: 'user' },
            { key: 'priority', label: { zh: '优先级', en: 'Priority' }, type: 'enum' },
            { key: 'title', label: { zh: '标题', en: 'Title' }, type: 'string' },
            { key: 'amount', label: { zh: '金额', en: 'Amount' }, type: 'number' },
            { key: 'created_date', label: { zh: '创建日期', en: 'Created Date' }, type: 'date' },
            { key: 'is_escalated', label: { zh: '是否升级', en: 'Escalated' }, type: 'boolean' },
          ],
        },
      ];

      const cerbosBundle: DomainCerbosPolicyBundle = {
        domainId,
        defaultMenus: ['tickets'],
        policies: [
          {
            id: 'acme_bi_dashboard',
            kind: 'resource',
            resource: 'bi_dashboard',
            version: '1.0',
            layer: 'layer1_summary',
            rules: [
              {
                actions: ['view_menu', 'view_summary', 'drilldown_from_board', 'view_detail'],
                effect: 'EFFECT_ALLOW',
                roles: ['platform_admin', 'platform_user'],
              },
            ],
          },
          {
            id: 'acme_ticket_row',
            kind: 'resource',
            resource: 'ticket_row',
            version: '1.0',
            layer: 'layer2_row',
            rules: [
              {
                actions: ['view_detail'],
                effect: 'EFFECT_ALLOW',
                roles: ['platform_admin', 'platform_user'],
              },
            ],
          },
        ],
      };

      // NOTE: ZERO custom compileDataSourcePermissionsWhere & ZERO custom filterRowsByDataSourcePermissions!
      const acmeExtension: ApiDomainExtension = {
        domainId,
        slices: [
          {
            name: 'tickets_detail',
            lakeArtifact: 'dwd/tickets_detail.parquet',
            wave: 2,
            layer: 'layer2_row',
            cerbosResource: 'ticket_row',
            cerbosAction: 'view_detail',
            targetKind: 'ticket_row',
            orderBy: ['id'],
          },
        ],
        columnWhitelists: whitelist,
        cerbos: cerbosBundle,
        permissionsCatalog: ACME_CATALOG,
        dataSourceCatalog,
        drilldownConfig: {
          lakeGlob: 'dwd/tickets_detail.parquet',
          searchDocColumn: '_search_doc',
          defaultOrderBy: 'id ASC',
        },
        mcpTools: [
          {
            name: 'read_tickets_slice',
            description: 'Read tickets slice',
            readOnly: true,
            targetKind: 'ticket_row',
            sliceName: 'tickets_detail',
          },
        ],
      };

      const orgStore = new InMemoryOrgDirectoryStore();
      for (const dept of ACME_CATALOG.departmentOptions) {
        orgStore.upsertDepartment({
          deptId: dept.key,
          parentDeptId: dept.parentKey ?? null,
          name: dept.label.en,
          ancestorDeptIds: [dept.key],
          externalProvider: 'mock',
          externalId: dept.key,
          isDeleted: false,
          lastEventTs: 1,
          lastEventId: `d-${dept.key}`,
          unresolvedParent: false,
        });
      }

      const aliceIdentity: AuthUserIdentity = {
        userId: 'u_alice',
        displayName: 'Alice SRE',
        departmentId: 'org_eng_core_sre',
        ancestorDeptIds: ['org_eng', 'org_eng_core', 'org_eng_core_sre'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        externalProvider: 'mock',
        externalSubjectId: 'u_alice',
      };
      orgStore.upsertUser({
        userId: aliceIdentity.userId,
        displayName: aliceIdentity.displayName,
        primaryDeptId: aliceIdentity.departmentId,
        deptIds: [aliceIdentity.departmentId],
        ancestorDeptIds: [...aliceIdentity.ancestorDeptIds],
        roles: ['platform_user'],
        status: 'active',
        permVersion: 1,
        isSynthetic: true,
        lastEventTs: 1,
        lastEventId: 'u-alice',
        externalProvider: 'mock',
        externalSubjectId: 'u_alice',
        attributes: { roles: ['platform_user'] },
      });

      const baseMock = createMockIdentityProvider();
      const mockProvider = {
        ...baseMock,
        resolvePersonaIdentity: (personaId: string) =>
          personaId === 'u_alice' ? aliceIdentity : baseMock.resolvePersonaIdentity(personaId),
      };

      const cpStore = new InMemoryControlPlaneStore();
      const baseCfg = createDefaultPermissionsConfig(ACME_CATALOG);
      const v3Config: PermissionsPolicyConfig = {
        ...baseCfg,
        schemaVersion: 3,
        revision: 2,
        loginAllowlist: {
          mode: 'allowlist',
          allowedUserIds: ['u_alice'],
          allowedEmails: [],
          allowedDeptIds: [],
        },
        roles: [
          BUILTIN_ADMIN_ROLE,
          BUILTIN_DEFAULT_ROLE,
          {
            id: 'role_sre_agent',
            name: 'SRE Agent',
            createdAt: '2026-12-17T00:00:00Z',
            updatedAt: '2026-12-17T00:00:00Z',
          },
        ],
        userRoleAssignments: { u_alice: ['role_sre_agent'] },
        rules: [
          {
            id: 'rule_sre_rls',
            name: 'SRE V3 RLS Rule',
            enabled: true,
            scope: {
              combinator: 'and',
              conditions: [{ dimension: 'role', operator: 'in', values: ['role_sre_agent'] }],
            },
            pageConfigs: { tickets: { variantMode: 'inherit' } },
            dataSourcePolicies: {
              tickets: {
                enabled: true,
                actions: ['read'],
                recordScope: {
                  kind: 'related_to_me',
                  combinator: 'or',
                  targets: [
                    { kind: 'user_field', field: 'assignee_id' },
                    { kind: 'org_field', field: 'org_unit', orgTreeMode: 'self_and_descendants' },
                  ],
                },
              },
            },
            createdAt: '2026-12-17T00:00:00Z',
            updatedAt: '2026-12-17T00:00:00Z',
          },
        ],
      };
      await cpStore.savePermissionsConfig(domainId, v3Config, 'test');

      const authConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
        AUTH_ALLOW_MOCK_LOGIN: 'true',
        MCP_ENABLED: 'true',
        MCP_CLIENT_IDS: 'bi-mcp-cli',
      });

      const server = createPlatformServer({
        domainExtension: acmeExtension,
        lakeRoot,
        auth: { config: authConfig, provider: mockProvider },
        orgSync: { store: orgStore, autoReconcile: false },
        controlPlane: { store: cpStore },
        slicePruner: pruner,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const loginRes = await httpCall(baseUrl, '/api/auth/mock/login', {
          method: 'POST',
          headers: { origin: ORIGIN },
          body: { personaId: 'u_alice' },
        });
        assert.equal(loginRes.status, 200);
        const cookie = extractCookiePair(loginRes.headers, 'bi_sid');

        // 1. /api/auth/permissions -> scoped (NOT 1 = 0!)
        const permsRes = await httpCall(baseUrl, '/api/auth/permissions', { headers: { cookie } });
        assert.equal(permsRes.status, 200);
        const perms = JSON.parse(permsRes.text) as AuthPermissionsResponse;
        assert.equal(perms.layer1.detailDrilldownScope, 'scoped');
        assert.equal(perms.layer2.ticket_row?.allowed, true);
        assert.notEqual(perms.layer2.ticket_row?.sql.trim(), '1 = 0');

        // 2. /api/datasets/manifest + JSON & Parquet slices -> exact T1, T3, T4
        const manifestJsonRes = await httpCall(baseUrl, '/api/datasets/manifest?format=json', {
          headers: { cookie },
        });
        assert.equal(manifestJsonRes.status, 200);
        const manifestJson = JSON.parse(manifestJsonRes.text) as DatasetManifestResponse;
        const jsonSlice = manifestJson.slices.find((s) => s.name === 'tickets_detail');
        assert.ok(jsonSlice, 'JSON slice must be returned for hookless domain');
        assert.equal(jsonSlice.rowCount, 3);
        const fetchedJsonSlice = await httpCall(baseUrl, jsonSlice.url, { headers: { cookie } });
        assert.equal(fetchedJsonSlice.status, 200);
        assert.deepEqual(
          (JSON.parse(fetchedJsonSlice.text) as Array<{ id: string }>).map((r) => r.id).sort(),
          ['T1', 'T3', 'T4'],
        );

        const manifestPqRes = await httpCall(baseUrl, '/api/datasets/manifest?format=parquet', {
          headers: { cookie },
        });
        assert.equal(manifestPqRes.status, 200);
        const manifestPq = JSON.parse(manifestPqRes.text) as DatasetManifestResponse;
        const pqSlice = manifestPq.slices.find((s) => s.name === 'tickets_detail');
        assert.ok(pqSlice, 'Parquet slice must be returned for hookless domain');
        assert.equal(pqSlice.rowCount, 3);

        // 3. /api/analytics/drilldown (Parquet) -> exact T1, T3, T4
        const ddRes = await httpCall(baseUrl, '/api/analytics/drilldown', {
          method: 'POST',
          headers: { cookie, origin: ORIGIN },
          body: { targetKind: 'ticket_row', sliceName: 'tickets_detail', includeRows: true },
        });
        assert.equal(ddRes.status, 200);
        const dd = JSON.parse(ddRes.text) as DrilldownResponse;
        assert.equal(dd.scopeMode, 'scoped');
        assert.notEqual(dd.whereSql.trim(), '1 = 0');
        assert.deepEqual(
          (dd.rows as Array<{ id: string }>).map((r) => r.id).sort(),
          ['T1', 'T3', 'T4'],
        );

        // 4. MCP custom slice tool AND Starter MCP query_records -> exact T1, T3, T4 (ZERO missing_expression_enforcer!)
        const startDev = await httpCall(baseUrl, '/api/auth/device/code', {
          method: 'POST',
          body: { client_id: 'bi-mcp-cli', scope: 'bi:read' },
        });
        assert.equal(startDev.status, 200);
        const { device_code: deviceCode, user_code: userCode } = JSON.parse(startDev.text) as {
          device_code: string;
          user_code: string;
        };
        const approve = await httpCall(baseUrl, '/api/auth/device/verify', {
          method: 'POST',
          headers: { cookie, origin: ORIGIN },
          body: { user_code: userCode, decision: 'approve' },
        });
        assert.equal(approve.status, 200);
        const poll = await httpCall(baseUrl, '/api/auth/device/token', {
          method: 'POST',
          body: {
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: deviceCode,
            client_id: 'bi-mcp-cli',
          },
        });
        assert.equal(poll.status, 200);
        const { access_token: accessToken } = JSON.parse(poll.text) as { access_token: string };

        const mcpSliceRes = await httpCall(baseUrl, '/api/mcp/tools/call', {
          method: 'POST',
          headers: { authorization: `Bearer ${accessToken}` },
          body: { name: 'read_tickets_slice', arguments: {} },
        });
        assert.equal(mcpSliceRes.status, 200);
        const mcpSliceBody = JSON.parse(mcpSliceRes.text) as {
          ok: boolean;
          whereSql?: string;
          data: { rows: Array<{ id: string }> };
        };
        assert.notEqual(mcpSliceBody.whereSql?.trim(), '1 = 0');
        assert.deepEqual(
          mcpSliceBody.data.rows.map((r) => r.id).sort(),
          ['T1', 'T3', 'T4'],
        );

        const starterRes = await httpCall(baseUrl, '/api/mcp/tools/call', {
          method: 'POST',
          headers: { authorization: `Bearer ${accessToken}` },
          body: {
            name: 'query_records',
            arguments: { dataSource: 'tickets', fields: ['id', 'priority', 'amount'] },
          },
        });
        assert.equal(starterRes.status, 200);
        const starterBody = JSON.parse(starterRes.text) as {
          ok: boolean;
          data: { rows: Array<{ id: string }> };
        };
        assert.deepEqual(
          starterBody.data.rows.map((r) => r.id).sort(),
          ['T1', 'T3', 'T4'],
        );

        // 5. Genuinely denied policy STILL fails closed with 1 = 0 / 403
        await cpStore.savePermissionsConfig(
          domainId,
          {
            ...v3Config,
            revision: 3,
            rules: [
              {
                ...v3Config.rules![0]!,
                dataSourcePolicies: {
                  tickets: { enabled: false, actions: [], recordScope: { kind: 'all' } },
                },
              },
            ],
          },
          'test',
        );
        const ddDenied = await httpCall(baseUrl, '/api/analytics/drilldown', {
          method: 'POST',
          headers: { cookie, origin: ORIGIN },
          body: { targetKind: 'ticket_row', sliceName: 'tickets_detail', includeRows: true },
        });
        assert.equal(ddDenied.status, 403);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      parquet.cleanup();
      fs.rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('5. Domain-agnostic platform boundary: zero reverse domain imports or Node.js imports in contracts & platform-core permissions', () => {
    const filesToCheck = [
      'packages/contracts/src/permissions.ts',
      'packages/platform-core/src/permissions/index.ts',
      'packages/platform-core/src/permissions/v3-rls-compiler.ts',
      'packages/platform-core/src/permissions/v3-rls-runtime-adapter.ts',
    ];
    const forbiddenPrefix = ['dom', 'ains/'].join('');
    const forbiddenSentinel = '未标注';
    for (const rel of filesToCheck) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      assert.equal(src.includes(forbiddenPrefix), false, `${rel} must not reference domain modules`);
      assert.equal(/\bnode:[a-z_]+\b/.test(src), false, `${rel} must remain 100% browser-safe with zero node:* imports`);
      assert.equal(src.includes(forbiddenSentinel), false, `${rel} must not hardcode domain-specific unassigned sentinel`);
    }
  });

  test('6. Parity & hardening regressions: org_hierarchy ordering/contains, empty/unknown fieldTypes fail-closed, mapped Parquet MCP slices, PG number/date guards, boolean tokens & enumValueExpander', async () => {
    const pruner = createDuckDbNodeSlicePruner({ distDir: DUCKDB_DIST_DIR });
    const compiler = createV3RlsCompiler({ catalog: ACME_CATALOG });
    const ticketsParquet = await buildParquetFromRows('tickets_cr', ACME_COL_DEFS, ACME_ROWS);

    try {
      // [P1-1] org_hierarchy + gt/gte/lt/lte MUST fail closed identically in BOTH SQL (1 = 0) and JS (false)
      for (const op of ['gt', 'gte', 'lt', 'lte'] as const) {
        const orgOrderRule: EffectiveDataSourcePermission = {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [
            { combinator: 'all', conditions: [{ field: 'org_unit', operator: op, values: ['a'] }] },
          ],
        };
        const sqlRes = compiler.compileSql({
          rule: orgOrderRule,
          dataSourceKey: 'tickets',
          schemaCols: ACME_SCHEMA_COLS,
        });
        assert.equal(sqlRes.allowed, false, `org_hierarchy ${op} SQL must fail closed`);
        assert.equal(sqlRes.sql, '1 = 0');
        const jsIds = compiler
          .filterRows({
            rows: ACME_ROWS,
            rule: orgOrderRule,
            dataSourceKey: 'tickets',
            schemaCols: ACME_SCHEMA_COLS,
          })
          .map((r) => String(r.id));
        assert.deepEqual(jsIds, [], `org_hierarchy ${op} JS must fail closed (zero row leak)`);
      }

      // [P1-1] org_hierarchy + contains/not_contains MUST expand orgIndex node tokens identically in DuckDB SQL and JS
      for (const op of ['contains', 'not_contains'] as const) {
        const orgContainsRule: EffectiveDataSourcePermission = {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [
            { combinator: 'all', conditions: [{ field: 'org_unit', operator: op, values: ['工程'] }] },
          ],
        };
        const sqlRes = compiler.compileSql({
          rule: orgContainsRule,
          dataSourceKey: 'tickets',
          schemaCols: ACME_SCHEMA_COLS,
        });
        assert.equal(sqlRes.allowed, true);
        const duckRes = await pruner.queryParquetRows({
          bytes: ticketsParquet.bytes,
          compiledWhere: sqlRes,
          limit: 100,
          offset: 0,
        });
        const sqlIds = duckRes.rows.map((r) => String(r.id)).sort();
        const jsIds = compiler
          .filterRows({
            rows: ACME_ROWS,
            rule: orgContainsRule,
            dataSourceKey: 'tickets',
            schemaCols: ACME_SCHEMA_COLS,
          })
          .map((r) => String(r.id))
          .sort();
        assert.deepEqual(jsIds, sqlIds, `org_hierarchy ${op}('工程') SQL <-> JS parity`);
        if (op === 'contains') {
          assert.ok(sqlIds.includes('T1'), 'org_eng must match Chinese label substring 工程');
          assert.equal(sqlIds.includes('T6'), false, 'org_sales_west must not match 工程');
        } else {
          assert.equal(sqlIds.includes('T1'), false, 'not_contains(工程) must exclude org_eng');
          assert.ok(sqlIds.includes('T6'), 'not_contains(工程) must include org_sales_west');
        }
      }

      // [P1-1] Custom containsAliasExpander MUST apply identically in BOTH DuckDB SQL and JS
      const aliasCompiler = createV3RlsCompiler({
        catalog: ACME_CATALOG,
        containsAliasExpander: (field, _fieldType, subs) =>
          field === 'org_unit' && subs.some((s) => 'shared-pool'.includes(s))
            ? ['org_sales_west']
            : [],
      });
      for (const op of ['contains', 'not_contains'] as const) {
        const rule: EffectiveDataSourcePermission = {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [
            { combinator: 'all', conditions: [{ field: 'org_unit', operator: op, values: ['pool'] }] },
          ],
        };
        const sqlRes = aliasCompiler.compileSql({
          rule,
          dataSourceKey: 'tickets',
          schemaCols: ACME_SCHEMA_COLS,
        });
        const duckRes = await pruner.queryParquetRows({
          bytes: ticketsParquet.bytes,
          compiledWhere: sqlRes,
          limit: 100,
          offset: 0,
        });
        const sqlIds = duckRes.rows.map((r) => String(r.id)).sort();
        const jsIds = aliasCompiler
          .filterRows({
            rows: ACME_ROWS,
            rule,
            dataSourceKey: 'tickets',
            schemaCols: ACME_SCHEMA_COLS,
          })
          .map((r) => String(r.id))
          .sort();
        assert.deepEqual(jsIds, sqlIds, `containsAliasExpander ${op} SQL <-> JS parity`);
        if (op === 'contains') {
          assert.deepEqual(sqlIds, ['T6']);
        } else {
          assert.equal(sqlIds.includes('T6'), false);
          assert.ok(sqlIds.includes('T1'));
        }
      }

      // [P1-2] Empty fieldTypes, fieldless catalog data source, unknown dataSourceKey & prototype keys MUST fail closed when schemaCols is omitted
      const emptyDsCatalog: DomainPermissionsCatalog = {
        ...ACME_CATALOG,
        dataSources: [
          ...ACME_CATALOG.dataSources,
          { key: 'empty_ds', label: { zh: '空源', en: 'Empty DS' }, fields: [] },
        ],
      };
      const undeclaredIsEmptyRule: EffectiveDataSourcePermission = {
        allowed: true,
        mode: 'expression',
        allowedValues: [],
        expressions: [
          { combinator: 'all', conditions: [{ field: 'undeclared_secret', operator: 'is_empty', values: [] }] },
        ],
      };
      assert.equal(
        evaluateV3RlsRow({
          row: { id: '1' },
          rule: undeclaredIsEmptyRule,
          catalog: emptyDsCatalog,
          dataSourceKey: 'empty_ds',
        }),
        false,
        'Fieldless data source MUST fail closed even for is_empty',
      );
      assert.equal(
        evaluateV3RlsRow({
          row: { id: '1' },
          rule: undeclaredIsEmptyRule,
          fieldTypes: new Map(),
        }),
        false,
        'Explicit empty fieldTypes Map MUST fail closed even for is_empty',
      );
      assert.equal(
        compiler.getFieldTypes('unknown_ds').size,
        0,
        'Unknown dataSourceKey MUST NOT inherit globalFieldTypes from other data sources',
      );
      assert.equal(
        compiler.evaluateRow({
          row: ACME_ROWS[0]!,
          rule: {
            allowed: true,
            mode: 'expression',
            allowedValues: [],
            expressions: [{ combinator: 'all', conditions: [{ field: 'priority', operator: 'eq', values: ['P0'] }] }],
          },
          dataSourceKey: 'unknown_ds',
        }),
        false,
        'Unknown dataSourceKey MUST fail closed in evaluateRow',
      );
      // Prototype keys must not be read from Object.prototype even if field is listed in fieldTypes
      assert.equal(
        evaluateV3RlsRow({
          row: { id: '1' },
          rule: {
            allowed: true,
            mode: 'expression',
            allowedValues: [],
            expressions: [{ combinator: 'all', conditions: [{ field: 'toString', operator: 'is_not_empty', values: [] }] }],
          },
          fieldTypes: new Map([['toString', 'string']]),
        }),
        false,
        'hasOwnProperty guard must prevent reading Object.prototype properties',
      );

      // [P2-1] Boolean SQL <-> JS parity across whitespace strings, 't'/'f', and non-0/1 numeric tokens
      const boolRows: Record<string, unknown>[] = [
        { id: 'B1', flag: ' true ' },
        { id: 'B2', flag: ' FALSE ' },
        { id: 'B3', flag: '1' },
        { id: 'B4', flag: '0' },
        { id: 'B5', flag: 't' },
        { id: 'B6', flag: 'f' },
        { id: 'B7', flag: '2' },
        { id: 'B8', flag: '-1' },
        { id: 'B9', flag: '' },
        { id: 'B10', flag: null },
      ];
      const boolParquet = await buildParquetFromRows(
        'bool_edge_cases',
        [
          { name: 'id', sqlType: 'VARCHAR' },
          { name: 'flag', sqlType: 'VARCHAR' },
        ],
        boolRows,
      );
      try {
        const boolSchema: V3RlsSchemaColumnMap = { flag: ['flag'] };
        const boolTypes = new Map([['flag', 'boolean' as const]]);
        const boolCases: Array<{ op: 'eq' | 'neq' | 'in' | 'not_in'; values: string[]; expected: string[] }> = [
          { op: 'eq', values: ['true'], expected: ['B1', 'B3'] },
          { op: 'eq', values: ['false'], expected: ['B2', 'B4'] },
          { op: 'neq', values: ['true'], expected: ['B2', 'B4'] },
          { op: 'in', values: ['true', 'false'], expected: ['B1', 'B2', 'B3', 'B4'] },
          { op: 'not_in', values: ['false'], expected: ['B1', 'B3'] },
        ];
        for (const tc of boolCases) {
          const rule: EffectiveDataSourcePermission = {
            allowed: true,
            mode: 'expression',
            allowedValues: [],
            expressions: [
              { combinator: 'all', conditions: [{ field: 'flag', fieldType: 'boolean', operator: tc.op, values: tc.values }] },
            ],
          };
          const compiled = compileV3RlsSql({ rule, schemaCols: boolSchema, fieldTypes: boolTypes });
          const duckRes = await pruner.queryParquetRows({
            bytes: boolParquet.bytes,
            compiledWhere: compiled,
            limit: 100,
            offset: 0,
          });
          const sqlIds = duckRes.rows.map((r) => String(r.id)).sort();
          const jsIds = filterRowsWithV3Rls({
            rows: boolRows,
            rule,
            schemaCols: boolSchema,
            fieldTypes: boolTypes,
          })
            .map((r) => String(r.id))
            .sort();
          assert.deepEqual(sqlIds, [...tc.expected].sort(), `boolean ${tc.op}(${tc.values.join(',')}) DuckDB`);
          assert.deepEqual(jsIds, sqlIds, `boolean ${tc.op}(${tc.values.join(',')}) JS <-> DuckDB parity`);
        }
      } finally {
        boolParquet.cleanup();
      }

      // [P2-2] enumValueExpander MUST expand targets for eq/in/neq/not_in ONLY and NEVER diverge on gt/gte/lt/lte
      const enumExpander = (field: string, values: readonly string[]): readonly string[] => {
        if (field !== 'status' && field !== 'label_str') return values;
        const out = new Set<string>(values);
        if (values.some((v) => v.toLowerCase() === 'open' || v === '开启')) {
          out.add('open');
          out.add('开启');
        }
        return Array.from(out);
      };
      const enumRows: Record<string, unknown>[] = [
        { id: 'E1', status: 'open', label_str: 'open' },
        { id: 'E2', status: 'closed', label_str: 'closed' },
      ];
      const enumParquet = await buildParquetFromRows(
        'enum_edge_cases',
        [
          { name: 'id', sqlType: 'VARCHAR' },
          { name: 'status', sqlType: 'VARCHAR' },
          { name: 'label_str', sqlType: 'VARCHAR' },
        ],
        enumRows,
      );
      try {
        const enumSchema: V3RlsSchemaColumnMap = { status: ['status'], label_str: ['label_str'] };
        const enumTypes = new Map<string, 'enum' | 'string'>([
          ['status', 'enum'],
          ['label_str', 'string'],
        ]);
        // eq matches expanded alias identically in SQL & JS
        const eqAliasRule: EffectiveDataSourcePermission = {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [{ combinator: 'all', conditions: [{ field: 'status', fieldType: 'enum', operator: 'eq', values: ['开启'] }] }],
        };
        const eqSql = compileV3RlsSql({ rule: eqAliasRule, schemaCols: enumSchema, fieldTypes: enumTypes, enumValueExpander: enumExpander });
        const eqDuck = await pruner.queryParquetRows({ bytes: enumParquet.bytes, compiledWhere: eqSql, limit: 100, offset: 0 });
        assert.deepEqual(eqDuck.rows.map((r) => String(r.id)), ['E1']);
        assert.deepEqual(
          filterRowsWithV3Rls({ rows: enumRows, rule: eqAliasRule, schemaCols: enumSchema, fieldTypes: enumTypes, enumValueExpander: enumExpander }).map((r) => String(r.id)),
          ['E1'],
        );
        // enum gt fails closed in BOTH SQL & JS
        const enumGtRule: EffectiveDataSourcePermission = {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [{ combinator: 'all', conditions: [{ field: 'status', fieldType: 'enum', operator: 'gt', values: ['z'] }] }],
        };
        const enumGtSql = compileV3RlsSql({ rule: enumGtRule, schemaCols: enumSchema, fieldTypes: enumTypes, enumValueExpander: enumExpander });
        assert.equal(enumGtSql.sql, '1 = 0');
        assert.deepEqual(
          filterRowsWithV3Rls({ rows: enumRows, rule: enumGtRule, schemaCols: enumSchema, fieldTypes: enumTypes, enumValueExpander: enumExpander }),
          [],
        );
        // string gt with enumValueExpander active compares raw unexpanded row values ('open' > 'z' is false, NOT '开启' > 'z')
        const strGtRule: EffectiveDataSourcePermission = {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [{ combinator: 'all', conditions: [{ field: 'label_str', fieldType: 'string', operator: 'gt', values: ['z'] }] }],
        };
        const strGtSql = compileV3RlsSql({ rule: strGtRule, schemaCols: enumSchema, fieldTypes: enumTypes, enumValueExpander: enumExpander });
        const strGtDuck = await pruner.queryParquetRows({ bytes: enumParquet.bytes, compiledWhere: strGtSql, limit: 100, offset: 0 });
        const strGtJs = filterRowsWithV3Rls({ rows: enumRows, rule: strGtRule, schemaCols: enumSchema, fieldTypes: enumTypes, enumValueExpander: enumExpander });
        assert.deepEqual(strGtDuck.rows.map((r) => String(r.id)), []);
        assert.deepEqual(strGtJs.map((r) => String(r.id)), []);
      } finally {
        enumParquet.cleanup();
      }

      // [P1-4] PostgreSQL dialect: safe CASE-guarded numeric overflow/underflow & exact calendar leap-year date validation
      const pgNumIsEmpty = compiler.compileSql({
        rule: {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [{ combinator: 'all', conditions: [{ field: 'amount', operator: 'is_empty', values: [] }] }],
        },
        dataSourceKey: 'tickets',
        schemaCols: ACME_SCHEMA_COLS,
        dialect: 'postgres',
      });
      assert.equal(pgNumIsEmpty.allowed, true);
      assert.equal(
        pgNumIsEmpty.sql.includes('AND CAST('),
        false,
        `PG number is_empty must guard CAST inside CASE WHEN (never unguarded AND CAST): ${pgNumIsEmpty.sql}`,
      );
      assert.ok(
        pgNumIsEmpty.sql.includes('1.7976931348623157e+308::numeric'),
        `PG number expression must guard double-precision overflow: ${pgNumIsEmpty.sql}`,
      );
      assert.ok(
        pgNumIsEmpty.sql.includes('2.2250738585072014e-308::numeric'),
        `PG number expression must guard double-precision underflow: ${pgNumIsEmpty.sql}`,
      );
      const pgDateEq = compiler.compileSql({
        rule: {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [{ combinator: 'all', conditions: [{ field: 'created_date', operator: 'eq', values: ['2024-02-29'] }] }],
        },
        dataSourceKey: 'tickets',
        schemaCols: ACME_SCHEMA_COLS,
        dialect: 'postgres',
      });
      assert.equal(pgDateEq.allowed, true);
      assert.ok(
        pgDateEq.sql.includes('% 400 = 0') && pgDateEq.sql.includes('<= 30'),
        `PG date validation must enforce exact calendar month lengths & leap-year rule: ${pgDateEq.sql}`,
      );
      const pgBoolEq = compiler.compileSql({
        rule: {
          allowed: true,
          mode: 'expression',
          allowedValues: [],
          expressions: [{ combinator: 'all', conditions: [{ field: 'is_escalated', operator: 'eq', values: ['true'] }] }],
        },
        dataSourceKey: 'tickets',
        schemaCols: ACME_SCHEMA_COLS,
        dialect: 'postgres',
      });
      assert.equal(pgBoolEq.sql.includes("WHEN 't'"), false, 'PG boolExpr must not coerce t/f to match JS parseBooleanToken');

      // [P1-3] Hookless domain with columnWhitelists logical->physical mapping + legacyKeys + MCP aliases MUST NOT inject non-existent columns or crash DuckDB Parquet MCP tools
      const mappedCatalog: DomainPermissionsCatalog = {
        ...ACME_CATALOG,
        dataSources: [
          {
            key: 'mapped_tickets',
            label: { zh: '映射工单', en: 'Mapped Tickets' },
            sliceNames: ['mapped_tickets_parquet'],
            targetKinds: ['mapped_ticket_row'],
            fields: [
              {
                key: 'ticket_dept',
                legacyKeys: ['old_dept_name'],
                label: { zh: '部门', en: 'Dept' },
                type: 'org_hierarchy',
                operators: ['eq', 'in', 'org_subtree_of', 'org_self_and_descendants'],
              },
              {
                key: 'ticket_amount',
                legacyKeys: ['old_amount'],
                label: { zh: '金额', en: 'Amount' },
                type: 'number',
                operators: ['eq', 'gte', 'gt'],
              },
            ],
          },
        ],
      };
      const mappedWhitelist: ColumnWhitelist = {
        mapped_ticket_row: {
          ticket_dept: { col: 'phys_dept_col', duckdbType: 'VARCHAR' },
          ticket_amount: { col: 'phys_amount_col', duckdbType: 'DOUBLE' },
        },
      };
      const mappedMcpDs: readonly McpStarterDataSourceDescriptor[] = [
        {
          key: 'mapped_tickets',
          label: { zh: '映射工单', en: 'Mapped Tickets' },
          description: { zh: '映射工单 Parquet 切片', en: 'Mapped tickets Parquet slice' },
          permissionDataSourceKey: 'mapped_tickets',
          sliceName: 'mapped_tickets_parquet',
          targetKind: 'mapped_ticket_row',
          primaryEntityType: 'ticket',
          orgField: 'alias_org_col',
          fields: [
            { key: 'ticket_dept', label: { zh: '部门', en: 'Dept' }, type: 'org_hierarchy', aliases: ['alias_dept_col'] },
            { key: 'ticket_amount', label: { zh: '金额', en: 'Amount' }, type: 'number', aliases: ['alias_amt_col'] },
          ],
        },
      ];
      const mappedPrincipal: CerbosPrincipal = {
        id: 'usr_mapped',
        roles: ['platform_user'],
        attr: {
          status: 'active',
          env: 'dev',
          is_synthetic: true,
          primary_dept_id: 'org_eng',
          dept_ids: ['org_eng'],
          ancestor_dept_ids: [],
          allowed_dept_ids: ['org_eng'],
          allowed_agg_dept_ids: ['org_eng'],
          allowed_menus: ['*'],
          delegated_user_ids: [],
          allowed_project_ids: [],
          allow_detail_drilldown: true,
          perm_version: 1,
          security_epoch: 1,
          custom: {},
        },
      };
      const mappedRule: EffectiveDataSourcePermission = {
        allowed: true,
        mode: 'expression',
        allowedValues: [],
        expressions: [
          {
            combinator: 'all',
            conditions: [
              { field: 'ticket_dept', fieldType: 'org_hierarchy', operator: 'org_subtree_of', values: ['org_eng'] },
              { field: 'ticket_amount', fieldType: 'number', operator: 'gte', values: ['100'] },
            ],
          },
        ],
      };

      // Uninspected SQL compilation MUST emit ONLY whitelisted physical columns (never unverified logical/legacy/alias columns)
      const uninspectedCompiled = compileGenericDataSourcePermissionsWhere({
        catalog: mappedCatalog,
        columnWhitelists: mappedWhitelist,
        dataSourceCatalog: mappedMcpDs,
        targetKind: 'mapped_ticket_row',
        sliceName: 'mapped_tickets_parquet',
        layer: 'layer2_row',
        principal: mappedPrincipal,
        dataSourcePermissions: { mapped_tickets: mappedRule },
      });
      assert.ok(uninspectedCompiled && uninspectedCompiled.allowed);
      assert.ok(uninspectedCompiled.sql.includes('"phys_dept_col"'));
      assert.ok(uninspectedCompiled.sql.includes('"phys_amount_col"'));
      for (const badCol of ['"ticket_dept"', '"old_dept_name"', '"alias_dept_col"', '"alias_org_col"', '"ticket_amount"', '"old_amount"', '"alias_amt_col"']) {
        assert.equal(
          uninspectedCompiled.sql.includes(badCol),
          false,
          `Uninspected SQL must not inject unverified column ${badCol}: ${uninspectedCompiled.sql}`,
        );
      }

      // End-to-end Parquet MCP tool execution over physical-only Parquet file (zero Binder Error!)
      const mappedRows: Record<string, unknown>[] = [
        { id: 'M1', phys_dept_col: 'org_eng', phys_amount_col: 250 },
        { id: 'M2', phys_dept_col: 'org_eng_core', phys_amount_col: 50 },
        { id: 'M3', phys_dept_col: 'org_sales_west', phys_amount_col: 500 },
        { id: 'M4', phys_dept_col: 'org_eng_app', phys_amount_col: 120 },
      ];
      const mappedParquet = await buildParquetFromRows(
        'mapped_tickets_parquet',
        [
          { name: 'id', sqlType: 'VARCHAR' },
          { name: 'phys_dept_col', sqlType: 'VARCHAR' },
          { name: 'phys_amount_col', sqlType: 'DOUBLE' },
        ],
        mappedRows,
      );
      const mappedLakeRoot = fs.mkdtempSync(path.join(tmpdir(), 'cbi116-mapped-mcp-'));
      try {
        const domainId = 'acme-mapped';
        const version = '2026-12-17-mapped';
        const versionDir = path.join(mappedLakeRoot, domainId, 'lake', `v=${version}`);
        fs.mkdirSync(path.join(versionDir, 'slices'), { recursive: true });
        fs.writeFileSync(path.join(versionDir, 'slices', 'mapped_tickets.parquet'), mappedParquet.bytes);
        fs.writeFileSync(
          path.join(versionDir, 'release-manifest.json'),
          JSON.stringify({
            domainId,
            dataVersion: version,
            generatedAt: '2026-12-17T00:00:00.000Z',
            artifacts: [
              {
                name: 'mapped_tickets_parquet',
                path: 'slices/mapped_tickets.parquet',
                format: 'parquet',
                rowCount: mappedRows.length,
                byteSize: mappedParquet.bytes.byteLength,
                sha256: sha256Hex(mappedParquet.bytes),
              },
            ],
          }),
        );
        fs.writeFileSync(
          path.join(mappedLakeRoot, domainId, 'current-pointer.json'),
          JSON.stringify({
            domainId,
            activeVersion: version,
            previousVersion: null,
            switchedAt: '2026-12-17T00:00:00.000Z',
            manifestPath: `lake/v=${version}/release-manifest.json`,
          }),
        );

        const mappedCerbos: DomainCerbosPolicyBundle = {
          domainId,
          defaultMenus: ['tickets'],
          policies: [
            {
              id: 'mapped_bi_dashboard',
              kind: 'resource',
              resource: 'bi_dashboard',
              version: '1.0',
              layer: 'layer1_summary',
              rules: [
                {
                  actions: ['view_menu', 'view_summary', 'drilldown_from_board', 'view_detail'],
                  effect: 'EFFECT_ALLOW',
                  roles: ['platform_admin', 'platform_user'],
                },
              ],
            },
            {
              id: 'mapped_ticket_row_policy',
              kind: 'resource',
              resource: 'mapped_ticket_row',
              version: '1.0',
              layer: 'layer2_row',
              rules: [
                {
                  actions: ['view_detail'],
                  effect: 'EFFECT_ALLOW',
                  roles: ['platform_admin', 'platform_user'],
                },
              ],
            },
          ],
        };

        const mappedExt: ApiDomainExtension = {
          domainId,
          permissionsCatalog: mappedCatalog,
          dataSourceCatalog: mappedMcpDs,
          columnWhitelists: mappedWhitelist,
          cerbos: mappedCerbos,
          slices: [
            {
              name: 'mapped_tickets_parquet',
              lakeArtifact: 'slices/mapped_tickets.parquet',
              wave: 2,
              layer: 'layer2_row',
              cerbosResource: 'mapped_ticket_row',
              cerbosAction: 'view_detail',
              targetKind: 'mapped_ticket_row',
              orderBy: ['id'],
            },
          ],
          mcpTools: [
            {
              name: 'read_mapped_parquet_slice',
              description: 'Read mapped Parquet tickets slice',
              readOnly: true,
              sliceName: 'mapped_tickets_parquet',
              targetKind: 'mapped_ticket_row',
              dataSourceKey: 'mapped_tickets',
            },
          ],
        };

        const cpStore = new InMemoryControlPlaneStore();
        const orgStore = new InMemoryOrgDirectoryStore();
        const analystIdentity: AuthUserIdentity = {
          userId: 'u_mapped_analyst',
          email: 'mapped@acme.test',
          displayName: 'Mapped Analyst',
          departmentId: 'org_eng',
          ancestorDeptIds: [],
          roles: ['platform_user'],
          isSynthetic: true,
          activeSecurityEpoch: 1,
          permVersion: 1,
        };
        await orgStore.upsertUser({
          userId: analystIdentity.userId,
          displayName: analystIdentity.displayName,
          primaryDeptId: analystIdentity.departmentId,
          deptIds: [analystIdentity.departmentId],
          ancestorDeptIds: [...analystIdentity.ancestorDeptIds],
          roles: ['platform_user'],
          status: 'active',
          permVersion: 1,
          isSynthetic: true,
          lastEventTs: 1,
          lastEventId: 'u-mapped-analyst',
          externalProvider: 'mock',
          externalSubjectId: 'u_mapped_analyst',
          attributes: { roles: ['platform_user'], email: analystIdentity.email },
        });
        const baseMock = createMockIdentityProvider();
        const mockProvider = {
          ...baseMock,
          resolvePersonaIdentity: (personaId: string) =>
            personaId === 'u_mapped_analyst'
              ? analystIdentity
              : baseMock.resolvePersonaIdentity(personaId),
        };
        const baseCfg = createDefaultPermissionsConfig(mappedCatalog);
        const mappedPolicyCfg: PermissionsPolicyConfig = {
          ...baseCfg,
          schemaVersion: 3,
          revision: 2,
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: ['u_mapped_analyst'],
            allowedEmails: [],
            allowedDeptIds: [],
          },
          roles: [
            BUILTIN_ADMIN_ROLE,
            BUILTIN_DEFAULT_ROLE,
            {
              id: 'role_mapped',
              name: 'Mapped Role',
              createdAt: '2026-12-17T00:00:00Z',
              updatedAt: '2026-12-17T00:00:00Z',
            },
          ],
          userRoleAssignments: { u_mapped_analyst: ['role_mapped'] },
          rules: [
            {
              id: 'rule_mapped_tickets',
              name: 'Mapped Tickets Scope',
              enabled: true,
              scope: {
                combinator: 'and',
                conditions: [{ dimension: 'role', operator: 'in', values: ['role_mapped'] }],
              },
              pageConfigs: { tickets: { variantMode: 'inherit' } },
              dataSourcePolicies: {
                mapped_tickets: {
                  enabled: true,
                  actions: ['read'],
                  recordScope: {
                    kind: 'conditions',
                    conditionGroup: {
                      combinator: 'and',
                      conditions: [
                        { field: 'ticket_dept', operator: 'org_self_and_descendants', valueSource: { kind: 'literal', values: ['org_eng'] } },
                        { field: 'ticket_amount', operator: 'gte', valueSource: { kind: 'literal', values: ['100'] } },
                      ],
                    },
                  },
                },
              },
              createdAt: '2026-12-17T00:00:00Z',
              updatedAt: '2026-12-17T00:00:00Z',
            },
          ],
        };
        await cpStore.savePermissionsConfig(domainId, mappedPolicyCfg, 'test');

        const authConfig = resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          AUTH_ALLOWED_ORIGINS: ORIGIN,
          AUTH_ALLOW_MOCK_LOGIN: 'true',
          MCP_ENABLED: 'true',
          MCP_CLIENT_IDS: 'bi-mcp-cli',
        });

        const srv = createPlatformServer({
          domainExtension: mappedExt,
          lakeRoot: mappedLakeRoot,
          auth: { config: authConfig, provider: mockProvider },
          orgSync: { store: orgStore, autoReconcile: false },
          controlPlane: { store: cpStore },
          slicePruner: pruner,
        });
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
        const addr = srv.address();
        assert.ok(addr && typeof addr !== 'string');
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        try {
          const login = await httpCall(baseUrl, '/api/auth/mock/login', {
            method: 'POST',
            headers: { origin: ORIGIN },
            body: { personaId: 'u_mapped_analyst' },
          });
          assert.equal(login.status, 200);
          const cookie = extractCookiePair(login.headers, 'bi_sid');
          const devStart = await httpCall(baseUrl, '/api/auth/device/code', {
            method: 'POST',
            body: { client_id: 'bi-mcp-cli', scope: 'bi:read' },
          });
          assert.equal(devStart.status, 200);
          const { device_code: deviceCode, user_code: userCode } = JSON.parse(devStart.text) as {
            device_code: string;
            user_code: string;
          };
          const approve = await httpCall(baseUrl, '/api/auth/device/verify', {
            method: 'POST',
            headers: { cookie, origin: ORIGIN },
            body: { user_code: userCode, decision: 'approve' },
          });
          assert.equal(approve.status, 200);
          const poll = await httpCall(baseUrl, '/api/auth/device/token', {
            method: 'POST',
            body: {
              grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
              device_code: deviceCode,
              client_id: 'bi-mcp-cli',
            },
          });
          assert.equal(poll.status, 200);
          const { access_token: accessToken } = JSON.parse(poll.text) as { access_token: string };

          const permsRes = await httpCall(baseUrl, '/api/auth/permissions', { headers: { cookie } });
          assert.equal(permsRes.status, 200, `permsRes: ${permsRes.text}`);
          const permsBody = JSON.parse(permsRes.text) as AuthPermissionsResponse;
          assert.equal(
            permsBody.layer2.mapped_ticket_row?.allowed,
            true,
            `Expected layer2.mapped_ticket_row allowed, got: ${permsRes.text}`,
          );

          const mcpRes = await httpCall(baseUrl, '/api/mcp/tools/call', {
            method: 'POST',
            headers: { authorization: `Bearer ${accessToken}` },
            body: { name: 'read_mapped_parquet_slice', arguments: {} },
          });
          assert.equal(mcpRes.status, 200, `Expected 200 (zero Binder Error), got ${mcpRes.status}: ${mcpRes.text}`);
          const mcpBody = JSON.parse(mcpRes.text) as { ok: boolean; data: { rows: Array<{ id: string }> } };
          assert.deepEqual(
            mcpBody.data.rows.map((r) => r.id).sort(),
            ['M1', 'M4'],
            'Mapped Parquet MCP slice must enforce RLS cleanly over physical columns',
          );
        } finally {
          await new Promise<void>((resolve) => srv.close(() => resolve()));
        }
      } finally {
        mappedParquet.cleanup();
        fs.rmSync(mappedLakeRoot, { recursive: true, force: true });
      }
      // [P2-R2-1] Multi-column org_hierarchy contains/not_contains MUST evaluate raw mapped columns identically in DuckDB SQL and JS
      const multiColOrgRows: Record<string, unknown>[] = [
        { id: 'MC1', l1_dept_id: 'org_sales', l2_dept_id: 'org_sales_west', org_path: null },
        { id: 'MC2', l1_dept_id: 'org_eng', l2_dept_id: 'org_eng_core', org_path: 'org_eng / org_eng_core' },
        { id: 'MC3', l1_dept_id: null, l2_dept_id: null, org_path: null },
      ];
      const multiColOrgParquet = await buildParquetFromRows(
        'multi_col_org_contains',
        [
          { name: 'id', sqlType: 'VARCHAR' },
          { name: 'l1_dept_id', sqlType: 'VARCHAR' },
          { name: 'l2_dept_id', sqlType: 'VARCHAR' },
          { name: 'org_path', sqlType: 'VARCHAR' },
        ],
        multiColOrgRows,
      );
      try {
        const multiColSchema: V3RlsSchemaColumnMap = {
          org_unit: ['l1_dept_id', 'l2_dept_id', 'org_path'],
        };
        const multiCases: Array<{
          label: string;
          op: 'contains' | 'not_contains';
          values: string[];
          expected: string[];
        }> = [
          // Parent L1 Chinese label '销售' MUST match MC1 via l1_dept_id = 'org_sales'
          { label: 'multi-col not_contains(销售)', op: 'not_contains', values: ['销售'], expected: ['MC2'] },
          { label: 'multi-col contains(销售)', op: 'contains', values: ['销售'], expected: ['MC1'] },
          // Synthesized '::' MUST NOT leak into contains matching when physical columns have no '::'
          { label: 'multi-col contains(::)', op: 'contains', values: ['::'], expected: [] },
          { label: 'multi-col not_contains(::)', op: 'not_contains', values: ['::'], expected: ['MC1', 'MC2'] },
          // Physical '/' in org_path MUST match MC2 identically in SQL and JS
          { label: 'multi-col contains(/)', op: 'contains', values: ['/'], expected: ['MC2'] },
          { label: 'multi-col not_contains(/)', op: 'not_contains', values: ['/'], expected: ['MC1'] },
        ];
        for (const tc of multiCases) {
          const rule: EffectiveDataSourcePermission = {
            allowed: true,
            mode: 'expression',
            allowedValues: [],
            expressions: [
              {
                combinator: 'all',
                conditions: [{ field: 'org_unit', fieldType: 'org_hierarchy', operator: tc.op, values: tc.values }],
              },
            ],
          };
          const sqlRes = compiler.compileSql({
            rule,
            dataSourceKey: 'tickets',
            schemaCols: multiColSchema,
          });
          const duckRes = await pruner.queryParquetRows({
            bytes: multiColOrgParquet.bytes,
            compiledWhere: sqlRes,
            limit: 100,
            offset: 0,
          });
          const sqlIds = duckRes.rows.map((r) => String(r.id)).sort();
          const jsIds = compiler
            .filterRows({
              rows: multiColOrgRows,
              rule,
              dataSourceKey: 'tickets',
              schemaCols: multiColSchema,
            })
            .map((r) => String(r.id))
            .sort();
          assert.deepEqual(sqlIds, [...tc.expected].sort(), `${tc.label} DuckDB`);
          assert.deepEqual(jsIds, sqlIds, `${tc.label} JS <-> DuckDB parity`);
        }
      } finally {
        multiColOrgParquet.cleanup();
      }

      // [P2-R2-2] unassignedTokensLower on unified org_hierarchy column vs sub-dept-only column MUST match identically in DuckDB SQL and JS
      const unassignedRows: Record<string, unknown>[] = [
        { id: 'U1', org_unit: 'UNASSIGNED_DEPT', org_unit_id: 'UNASSIGNED_DEPT' },
        { id: 'U2', org_unit: 'org_eng', org_unit_id: 'org_eng_core' },
        { id: 'U3', org_unit: null, org_unit_id: null },
      ];
      const unassignedParquet = await buildParquetFromRows(
        'unassigned_org_parity',
        [
          { name: 'id', sqlType: 'VARCHAR' },
          { name: 'org_unit', sqlType: 'VARCHAR' },
          { name: 'org_unit_id', sqlType: 'VARCHAR' },
        ],
        unassignedRows,
      );
      try {
        const unassignedCompiler = createV3RlsCompiler({
          catalog: ACME_CATALOG,
          unassignedTokensLower: ['unassigned_dept'],
        });
        const unifiedSchema: V3RlsSchemaColumnMap = { org_unit: ['org_unit'] };
        const subOnlySchema: V3RlsSchemaColumnMap = { org_unit: ['org_unit_id'] };
        const unassignedCases: Array<{
          label: string;
          schema: V3RlsSchemaColumnMap;
          cond: ResolvedDataSourceCondition;
          expected: string[];
        }> = [
          // Unified org column: 'UNASSIGNED_DEPT' is NOT treated as empty in SQL or JS
          {
            label: 'unified is_empty',
            schema: unifiedSchema,
            cond: { field: 'org_unit', fieldType: 'org_hierarchy', operator: 'is_empty', values: [] },
            expected: ['U3'],
          },
          {
            label: 'unified is_not_empty',
            schema: unifiedSchema,
            cond: { field: 'org_unit', fieldType: 'org_hierarchy', operator: 'is_not_empty', values: [] },
            expected: ['U1', 'U2'],
          },
          {
            label: 'unified neq org_eng',
            schema: unifiedSchema,
            cond: { field: 'org_unit', fieldType: 'org_hierarchy', operator: 'neq', values: ['org_eng'] },
            expected: ['U1'],
          },
          // Sub-dept/org_unit_id-only column: 'UNASSIGNED_DEPT' IS treated as empty in BOTH SQL and JS
          {
            label: 'sub-only is_empty',
            schema: subOnlySchema,
            cond: { field: 'org_unit', fieldType: 'org_hierarchy', operator: 'is_empty', values: [] },
            expected: ['U1', 'U3'],
          },
          {
            label: 'sub-only is_not_empty',
            schema: subOnlySchema,
            cond: { field: 'org_unit', fieldType: 'org_hierarchy', operator: 'is_not_empty', values: [] },
            expected: ['U2'],
          },
          {
            label: 'sub-only neq org_eng',
            schema: subOnlySchema,
            cond: { field: 'org_unit', fieldType: 'org_hierarchy', operator: 'neq', values: ['org_eng'] },
            expected: [],
          },
        ];
        for (const tc of unassignedCases) {
          const rule: EffectiveDataSourcePermission = {
            allowed: true,
            mode: 'expression',
            allowedValues: [],
            expressions: [{ combinator: 'all', conditions: [tc.cond] }],
          };
          const sqlRes = unassignedCompiler.compileSql({
            rule,
            dataSourceKey: 'tickets',
            schemaCols: tc.schema,
          });
          const duckRes = await pruner.queryParquetRows({
            bytes: unassignedParquet.bytes,
            compiledWhere: sqlRes,
            limit: 100,
            offset: 0,
          });
          const sqlIds = duckRes.rows.map((r) => String(r.id)).sort();
          const jsIds = unassignedCompiler
            .filterRows({
              rows: unassignedRows,
              rule,
              dataSourceKey: 'tickets',
              schemaCols: tc.schema,
            })
            .map((r) => String(r.id))
            .sort();
          assert.deepEqual(sqlIds, [...tc.expected].sort(), `${tc.label} DuckDB`);
          assert.deepEqual(jsIds, sqlIds, `${tc.label} JS <-> DuckDB parity`);
        }
      } finally {
        unassignedParquet.cleanup();
      }
    } finally {
      ticketsParquet.cleanup();
    }
  });
});
