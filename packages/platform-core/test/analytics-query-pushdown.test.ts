import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  AnalyticsQueryApiResponse,
  ApiDomainExtension,
  ColumnWhitelist,
  DomainCerbosPolicyBundle,
} from '@local-bi/contracts';
import { createServerOlapDataEngine } from '../../data-core/src/engines/server-olap-engine.ts';
import { createWorkerPoolDataExecutor } from '../../data-core/src/server/index.ts';
import {
  createPlatformServer,
  InMemoryControlPlaneStore,
  resolveAuthConfigFromEnv,
} from '../src/index.ts';

const TEST_SECRET = 'analytics-query-pushdown-secret-at-least-32-bytes';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const WHITELISTS: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    attribution_dept: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    category: { col: 'category', duckdbType: 'VARCHAR' },
    owner_id: { col: 'owner_id', duckdbType: 'VARCHAR' },
    biz_date: { col: 'biz_date', duckdbType: 'VARCHAR' },
    amount: { col: 'amount', duckdbType: 'DOUBLE' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const POLICIES: DomainCerbosPolicyBundle = {
  domainId: 'demo-query-pushdown',
  defaultMenus: ['overview', 'records'],
  policies: [
    {
      id: 'demo.ledger_row',
      kind: 'resource',
      resource: 'ledger_row',
      version: 'default',
      layer: 'layer2_row',
      rules: [
        {
          id: 'allow-admin',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
        {
          id: 'allow-dept-user',
          actions: ['view_detail', 'drilldown_from_board'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: {
            kind: 'all',
            of: [
              { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
              {
                kind: 'resource_attr_in_principal_list',
                resourceAttr: 'owner_dept_id',
                principalAttr: 'allowed_dept_ids',
              },
            ],
          },
        },
      ],
    },
  ],
};

async function createParquetFixture(
  rows: ReadonlyArray<{
    readonly biz_date: string;
    readonly attribution_dept: string;
    readonly category: string;
    readonly owner_id: string;
    readonly amount: number;
    readonly is_synthetic: boolean;
  }>,
): Promise<Uint8Array> {
  const req = createRequire(new URL('../../data-core/package.json', import.meta.url));
  const blockingEntry = req.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
  const distDir = join(blockingEntry, '..');
  const duckdbNode = req(blockingEntry) as {
    VoidLogger: new () => unknown;
    NODE_RUNTIME: unknown;
    createDuckDB: (bundles: unknown, logger: unknown, runtime: unknown) => Promise<{
      instantiate(): Promise<void>;
      open(cfg: unknown): void;
      connect(): { query(sql: string): unknown; close(): void };
      dropFile(name: string): void;
    }>;
  };
  const scratchDir = mkdtempSync(join(tmpdir(), 'platform-query-pq-'));
  const outPath = join(scratchDir, 'ledger.parquet');
  const escapedOut = outPath.replace(/\\/g, '/').replace(/'/g, "''");
  const db = await duckdbNode.createDuckDB(
    {
      mvp: {
        mainModule: join(distDir, 'duckdb-mvp.wasm'),
        mainWorker: join(distDir, 'duckdb-node-mvp.worker.cjs'),
      },
      eh: {
        mainModule: join(distDir, 'duckdb-eh.wasm'),
        mainWorker: join(distDir, 'duckdb-node-eh.worker.cjs'),
      },
    },
    new duckdbNode.VoidLogger(),
    duckdbNode.NODE_RUNTIME,
  );
  await db.instantiate();
  db.open({ query: { castBigIntToDouble: true } });
  const conn = db.connect();
  try {
    const valuesSql = rows
      .map(
        (r) =>
          `('${r.biz_date}', '${r.attribution_dept}', '${r.category}', '${r.owner_id}', ${r.amount}::DOUBLE, ${r.is_synthetic ? 'true' : 'false'})`,
      )
      .join(', ');
    conn.query(
      `CREATE TEMP TABLE q_rows AS SELECT * FROM (VALUES ${valuesSql}) AS t(biz_date, attribution_dept, category, owner_id, amount, is_synthetic)`,
    );
    conn.query(`COPY q_rows TO '${escapedOut}' (FORMAT PARQUET)`);
    return new Uint8Array(readFileSync(outPath));
  } finally {
    try {
      conn.close();
    } catch {}
    try {
      db.dropFile(outPath.replace(/\\/g, '/'));
    } catch {}
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

describe('POST /api/analytics/query server pushdown route', () => {
  test('executes Parquet GROUP BY + COUNT(DISTINCT) + DATE_TRUNC + boolean filter with RLS and ServerOlapDataEngine round-trip', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'platform-analytics-query-'));
    const dataVersion = 'v1';
    const releaseDir = join(lakeRoot, 'demo-query-pushdown', 'lake', `v=${dataVersion}`);
    mkdirSync(join(releaseDir, 'dwd'), { recursive: true });

    const rows = [
      { biz_date: '2026-11-05', attribution_dept: 'DEPT_A', category: 'OPS', owner_id: 'u1', amount: 100, is_synthetic: true },
      { biz_date: '2026-11-18', attribution_dept: 'DEPT_A', category: 'OPS', owner_id: 'u2', amount: 250, is_synthetic: true },
      { biz_date: '2026-12-03', attribution_dept: 'DEPT_A', category: 'SUPPORT', owner_id: 'u1', amount: 150, is_synthetic: true },
      { biz_date: '2026-12-12', attribution_dept: 'DEPT_B', category: 'OPS', owner_id: 'u3', amount: 900, is_synthetic: true },
    ];
    const pqBytes = await createParquetFixture(rows);
    writeFileSync(join(releaseDir, 'dwd', 'ledger_detail.parquet'), pqBytes);
    const manifestBytes = Buffer.from(
      JSON.stringify(
        {
          domainId: 'demo-query-pushdown',
          dataVersion,
          generatedAt: '2026-12-31T00:00:00.000Z',
          isSynthetic: true,
          sourceMode: 'local-synthetic',
          artifacts: [
            {
              name: 'ledger_detail',
              path: 'dwd/ledger_detail.parquet',
              format: 'parquet',
              rowCount: rows.length,
              byteSize: pqBytes.byteLength,
              sha256: sha256Hex(pqBytes),
            },
          ],
        },
        null,
        2,
      ),
      'utf-8',
    );
    writeFileSync(join(releaseDir, 'release-manifest.json'), manifestBytes);
    writeFileSync(
      join(lakeRoot, 'demo-query-pushdown', 'current-pointer.json'),
      JSON.stringify({
        domainId: 'demo-query-pushdown',
        activeVersion: dataVersion,
        previousVersion: null,
        switchedAt: '2026-12-31T00:00:00.000Z',
        manifestPath: `lake/v=${dataVersion}/release-manifest.json`,
        manifestSha256: sha256Hex(manifestBytes),
        isSynthetic: true,
        sourceMode: 'local-synthetic',
      }),
    );

    const domainExt: ApiDomainExtension = {
      domainId: 'demo-query-pushdown',
      slices: [
        {
          name: 'ledger_detail',
          wave: 2,
          layer: 'layer2_row',
          cerbosResource: 'ledger_row',
          cerbosAction: 'view_detail',
          targetKind: 'ledger_row',
          orderBy: ['biz_date DESC'],
          lakeArtifact: 'dwd/ledger_detail.parquet',
        },
      ],
      columnWhitelists: WHITELISTS,
      cerbos: POLICIES,
    };

    const controlPlaneStore = new InMemoryControlPlaneStore();

    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_ALLOW_MOCK_LOGIN: 'true',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: 'http://127.0.0.1',
      CERBOS_MODE: 'v3',
    });

    const workerExecutor = createWorkerPoolDataExecutor({ poolSize: 1 });
    const server = createPlatformServer({
      domainExtension: domainExt,
      lakeRoot,
      slicePruner: workerExecutor,
      auth: { config: authConfig },
      controlPlane: { store: controlPlaneStore },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated request rejected fail-closed
      const unauthRes = await fetch(`${baseUrl}/api/analytics/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ spec: { dataset: 'ledger_detail' } }),
      });
      assert.equal(unauthRes.status, 401);

      // Login as synth-admin mock persona
      const loginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ personaId: 'synth-admin' }),
      });
      assert.equal(loginRes.status, 200);
      const setCookies = loginRes.headers.getSetCookie?.() ?? [];
      const cookieHeader = setCookies
        .map((c) => c.split(';')[0] ?? '')
        .find((c) => c.startsWith('bi_sid='))!;
      assert.ok(cookieHeader);

      // Unknown dataset -> 400
      const badRes = await fetch(`${baseUrl}/api/analytics/query`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: baseUrl,
          cookie: cookieHeader,
        },
        body: JSON.stringify({ spec: { dataset: 'nonexistent_slice' } }),
      });
      assert.equal(badRes.status, 400);

      // Round-trip through ServerOlapDataEngine client adapter
      const clientEngine = createServerOlapDataEngine({
        apiBaseUrl: baseUrl,
        headers: { origin: baseUrl, cookie: cookieHeader },
      });

      const queryRes = await clientEngine.query({
        dataset: 'ledger_detail',
        timeBucket: { field: 'biz_date', granularity: 'month', alias: 'month' },
        groupBy: ['attribution_dept'],
        filter: {
          kind: 'predicate',
          field: 'category',
          op: 'eq',
          value: 'OPS',
        },
        aggregations: [
          { fn: 'COUNT_DISTINCT', field: 'owner_id', alias: 'unique_owners' },
          { fn: 'SUM', field: 'amount', alias: 'sum_amount' },
        ],
        sort: [{ field: 'month', direction: 'ASC' }],
      });

      assert.equal(queryRes.engineId, 'server-olap');
      assert.equal(queryRes.total, 2);
      assert.deepEqual(queryRes.rows, [
        { month: '2026-11-01', attribution_dept: 'DEPT_A', unique_owners: 2, sum_amount: 350 },
        { month: '2026-12-01', attribution_dept: 'DEPT_B', unique_owners: 1, sum_amount: 900 },
      ]);

      // Direct HTTP response envelope check
      const rawRes = await fetch(`${baseUrl}/api/analytics/query`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: baseUrl,
          cookie: cookieHeader,
        },
        body: JSON.stringify({
          spec: {
            dataset: 'ledger_detail',
            select: ['attribution_dept', 'amount'],
            sort: [{ field: 'amount', direction: 'DESC' }],
            pagination: { page: 1, pageSize: 2 },
          },
        }),
      });
      assert.equal(rawRes.status, 200);
      const payload = (await rawRes.json()) as AnalyticsQueryApiResponse;
      assert.equal(payload.ok, true);
      assert.equal(payload.total, 4);
      assert.equal(payload.truncated, true);
      assert.ok(payload.nextCursor);
      assert.equal(payload.rows.length, 2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await workerExecutor.dispose();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
