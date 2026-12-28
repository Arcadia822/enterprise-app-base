import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import type { ColumnWhitelist, DatasetManifestResponse } from '@local-bi/contracts';
import {
  compileFunnelQuery,
  compilePaginatedDetailQuery,
  compilePivotQuery,
  evaluateLocalVsServerRoute,
  executeFunnelQuery,
  executePaginatedTableQuery,
  executePivotQuery,
  planSliceLoadWaves,
  resolveMonthsInDateRange,
  selectDateRangePartitions,
  WaveSliceLoader,
  type DuckDbQueryable,
  type DuckDbQueryResult,
} from '../src/index.ts';
import type { DuckDbWorkerEngine } from '../src/duckdb-worker-engine.ts';
import { createTieredSliceCache } from '../src/slice-cache.ts';

interface BlockingDuckDbHandle {
  readonly queryable: DuckDbQueryable;
  readonly parquetByMonth: Record<string, Uint8Array>;
  close(): void;
}

const LEDGER_WHITELISTS: ColumnWhitelist = {
  ledger_records: {
    record_id: { col: 'record_id', duckdbType: 'VARCHAR' },
    biz_date: { col: 'biz_date', duckdbType: 'VARCHAR' },
    dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
    category: { col: 'category', duckdbType: 'VARCHAR' },
    stage: { col: 'stage', duckdbType: 'VARCHAR' },
    is_qualified: { col: 'is_qualified', duckdbType: 'BOOLEAN' },
    is_closed: { col: 'is_closed', duckdbType: 'BOOLEAN' },
    amount: { col: 'amount', duckdbType: 'DOUBLE' },
  },
};

const ALLOWED_VIEWS = ['ledger_records'] as const;

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function createRealDuckDbFixture(): Promise<BlockingDuckDbHandle> {
  const req = createRequire(import.meta.url);
  const blockingEntry = req.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
  const distDir = path.dirname(blockingEntry);
  const duckdbNode = req(blockingEntry) as {
    VoidLogger: new () => unknown;
    NODE_RUNTIME: unknown;
    createDuckDB: (
      bundles: unknown,
      logger: unknown,
      runtime: unknown,
    ) => Promise<{
      instantiate(): Promise<void>;
      open(cfg: unknown): void;
      connect(): {
        query(sql: string): { schema?: { fields?: { name: string }[] }; toArray(): unknown[] };
        prepare(sql: string): {
          query(...params: unknown[]): { schema?: { fields?: { name: string }[] }; toArray(): unknown[] };
          close(): void;
        };
        close(): void;
      };
      registerFileBuffer(name: string, bytes: Uint8Array): void;
      dropFile(name: string): void;
    }>;
  };

  const db = await duckdbNode.createDuckDB(
    {
      mvp: {
        mainModule: path.join(distDir, 'duckdb-mvp.wasm'),
        mainWorker: path.join(distDir, 'duckdb-node-mvp.worker.cjs'),
      },
      eh: {
        mainModule: path.join(distDir, 'duckdb-eh.wasm'),
        mainWorker: path.join(distDir, 'duckdb-node-eh.worker.cjs'),
      },
    },
    new duckdbNode.VoidLogger(),
    duckdbNode.NODE_RUNTIME,
  );
  await db.instantiate();
  db.open({ query: { castBigIntToDouble: true } });

  const conn = db.connect();
  conn.query(`
    CREATE TEMP TABLE ledger_records AS
    SELECT * FROM (VALUES
      ('rec-01', '2026-10-15', 'dept_a', 'travel', 'lead', true, false, 100.0::DOUBLE),
      ('rec-02', '2026-11-10', 'dept_a', 'cloud',  'proposal', true, false, 200.0::DOUBLE),
      ('rec-03', '2026-11-20', 'dept_b', 'travel', 'won', true, true, 300.0::DOUBLE),
      ('rec-04', '2026-12-05', 'dept_a', 'travel', 'won', true, true, 400.0::DOUBLE),
      ('rec-05', '2026-12-28', 'dept_a', 'cloud',  'proposal', true, false, 150.0::DOUBLE),
      ('rec-06', '2026-12-28', 'dept_b', 'cloud',  'won', true, true, 250.0::DOUBLE),
      ('rec-07', '2026-12-28', 'dept_b', 'travel', 'lead', false, false, 50.0::DOUBLE)
    ) AS t(record_id, biz_date, dept_id, category, stage, is_qualified, is_closed, amount)
  `);

  const scratch = mkdtempSync(path.join(tmpdir(), 'stage5a-part-'));
  const parquetByMonth: Record<string, Uint8Array> = {};
  try {
    for (const month of ['2026-10', '2026-11', '2026-12']) {
      const p = path.join(scratch, `${month}.parquet`);
      const escaped = p.replace(/\\/g, '/').replace(/'/g, "''");
      conn.query(
        `COPY (SELECT * FROM ledger_records WHERE SUBSTR(biz_date, 1, 7) = '${month}') TO '${escaped}' (FORMAT PARQUET)`,
      );
      parquetByMonth[month] = new Uint8Array(readFileSync(p));
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const { normalizeDuckDbListParams } = await import('../src/query-compiler.ts');

  const queryable: DuckDbQueryable = {
    getRegisteredViews: () => ['ledger_records'],
    async query<TRow = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<DuckDbQueryResult<TRow>> {
      const normalized = normalizeDuckDbListParams(sql, params);
      const table =
        normalized.params.length === 0
          ? conn.query(normalized.sql)
          : (() => {
              const stmt = conn.prepare(normalized.sql);
              try {
                return stmt.query(...normalized.params);
              } finally {
                stmt.close();
              }
            })();
      const columns = table.schema?.fields?.map((f) => f.name) ?? [];
      const rows = table.toArray().map((raw) => {
        const obj =
          raw && typeof raw === 'object' && 'toJSON' in raw
            ? (raw as { toJSON(): Record<string, unknown> }).toJSON()
            : (raw as Record<string, unknown>);
        const plain: Record<string, unknown> = {};
        for (const col of columns) {
          const val = obj[col];
          plain[col] = typeof val === 'bigint' ? Number(val) : val;
        }
        return plain as TRow;
      });
      return { rows, rowCount: rows.length, latencyMs: 1, columns };
    },
  };

  return {
    queryable,
    parquetByMonth,
    close: () => {
      try {
        conn.close();
      } catch {}
    },
  };
}

describe('DuckDB-WASM paginated table, SQL pivot (GROUPING SETS), SQL funnel & fallback primitives', () => {
  test('real DuckDB-WASM executes paginated detail query with LIMIT/OFFSET, ORDER BY, date pruning & accurate total', async () => {
    const fx = await createRealDuckDbFixture();
    try {
      const page1 = await executePaginatedTableQuery({
        engine: fx.queryable,
        spec: {
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          select: ['record_id', 'biz_date', 'dept_id', 'amount'],
          dateRange: { column: 'biz_date', startDate: '2026-12-28', endDate: '2026-12-28' },
          orderBy: [{ column: 'amount', direction: 'DESC' }],
          page: 1,
          pageSize: 2,
        },
        columnWhitelists: LEDGER_WHITELISTS,
        allowedViews: ALLOWED_VIEWS,
        tableKind: 'record',
      });

      assert.equal(page1.source, 'local_duckdb');
      assert.equal(page1.total, 3);
      assert.equal(page1.page, 1);
      assert.equal(page1.pageSize, 2);
      assert.equal(page1.truncated, true);
      assert.deepEqual(
        page1.rows.map((r) => r.record_id),
        ['rec-06', 'rec-05'],
      );

      const page2 = await executePaginatedTableQuery({
        engine: fx.queryable,
        spec: {
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          select: ['record_id', 'biz_date', 'amount'],
          dateRange: { column: 'biz_date', startDate: '2026-12-28', endDate: '2026-12-28' },
          orderBy: [{ column: 'amount', direction: 'DESC' }],
          page: 2,
          pageSize: 2,
        },
        columnWhitelists: LEDGER_WHITELISTS,
        allowedViews: ALLOWED_VIEWS,
        tableKind: 'record',
      });
      assert.equal(page2.total, 3);
      assert.equal(page2.truncated, false);
      assert.deepEqual(
        page2.rows.map((r) => r.record_id),
        ['rec-07'],
      );

      // Fail-closed when RLS where is denied
      const denied = await executePaginatedTableQuery({
        engine: fx.queryable,
        spec: {
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          select: ['record_id'],
          where: { allowed: false, sql: '1 = 0', params: [] },
          page: 1,
          pageSize: 50,
        },
        columnWhitelists: LEDGER_WHITELISTS,
        allowedViews: ALLOWED_VIEWS,
      });
      assert.equal(denied.total, 0);
      assert.deepEqual(denied.rows, []);
    } finally {
      fx.close();
    }
  });

  test('real DuckDB-WASM executes SQL Pivot with GROUP BY GROUPING SETS (subtotals + grand total)', async () => {
    const fx = await createRealDuckDbFixture();
    try {
      const compiled = compilePivotQuery(
        {
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          rowDimensions: ['dept_id'],
          colDimensions: ['category'],
          measures: [
            { fn: 'SUM', column: 'amount', alias: 'total_amount' },
            { fn: 'COUNT', column: '*', alias: 'row_count' },
          ],
          includeSubtotals: true,
          includeGrandTotal: true,
          orderBy: [{ column: '_grouping_id', direction: 'ASC' }],
        },
        LEDGER_WHITELISTS,
        ALLOWED_VIEWS,
      );
      assert.equal(compiled.usesGroupingSets, true);
      assert.match(compiled.sql, /GROUP BY GROUPING SETS/);

      const pivot = await executePivotQuery<{
        dept_id: string | null;
        category: string | null;
        _grouping_id: number;
        total_amount: number;
        row_count: number;
      }>(
        fx.queryable,
        {
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          rowDimensions: ['dept_id'],
          colDimensions: ['category'],
          measures: [
            { fn: 'SUM', column: 'amount', alias: 'total_amount' },
            { fn: 'COUNT', column: '*', alias: 'row_count' },
          ],
          includeSubtotals: true,
          includeGrandTotal: true,
        },
        LEDGER_WHITELISTS,
        ALLOWED_VIEWS,
      );

      assert.equal(pivot.allowed, true);
      assert.equal(pivot.usesGroupingSets, true);
      const grandTotal = pivot.rows.find((r) => r.dept_id === null && r.category === null);
      assert.ok(grandTotal, 'Expected grand total row from GROUPING SETS');
      assert.equal(grandTotal.total_amount, 1450);
      assert.equal(grandTotal.row_count, 7);

      const deptASubtotal = pivot.rows.find((r) => r.dept_id === 'dept_a' && r.category === null);
      assert.ok(deptASubtotal, 'Expected dept_a subtotal row');
      assert.equal(deptASubtotal.total_amount, 850);
      assert.equal(deptASubtotal.row_count, 4);
    } finally {
      fx.close();
    }
  });

  test('real DuckDB-WASM executes SQL Funnel queries in stage_column and stage_predicates modes', async () => {
    const fx = await createRealDuckDbFixture();
    try {
      const colFunnel = await executeFunnelQuery(
        fx.queryable,
        {
          mode: 'stage_column',
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          stageColumn: 'stage',
          stages: ['lead', 'proposal', 'won'],
          valueColumn: 'amount',
        },
        LEDGER_WHITELISTS,
        ALLOWED_VIEWS,
      );
      assert.equal(colFunnel.allowed, true);
      assert.equal(colFunnel.stages.length, 3);
      assert.equal(colFunnel.stages[0]!.stageId, 'lead');
      assert.equal(colFunnel.stages[0]!.count, 2);
      assert.equal(colFunnel.stages[0]!.valueTotal, 150);
      assert.equal(colFunnel.stages[1]!.stageId, 'proposal');
      assert.equal(colFunnel.stages[1]!.count, 2);
      assert.equal(colFunnel.stages[2]!.stageId, 'won');
      assert.equal(colFunnel.stages[2]!.count, 3);
      assert.equal(colFunnel.stages[2]!.valueTotal, 950);

      const predCompiled = compileFunnelQuery(
        {
          mode: 'stage_predicates',
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          stages: [
            { id: 'all_records', column: 'record_id', operator: 'is_not_null' },
            { id: 'qualified', column: 'is_qualified', operator: 'eq', value: true },
            { id: 'closed', column: 'is_closed', operator: 'eq', value: true },
          ],
          entityColumn: 'record_id',
          valueColumn: 'amount',
          where: { allowed: true, sql: "dept_id <> '$1_literal' AND amount >= $1", params: [50] },
        },
        LEDGER_WHITELISTS,
        ALLOWED_VIEWS,
      );
      // Verify single-quoted literal '$1_literal' was NOT corrupted by placeholder reindexing
      assert.match(predCompiled.sql, /'\$1_literal'/);

      const predFunnel = await executeFunnelQuery(
        fx.queryable,
        {
          mode: 'stage_predicates',
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          stages: [
            { id: 'all_records', column: 'record_id', operator: 'is_not_null' },
            { id: 'qualified', column: 'is_qualified', operator: 'eq', value: true },
            { id: 'closed', column: 'is_closed', operator: 'eq', value: true },
          ],
          entityColumn: 'record_id',
          valueColumn: 'amount',
        },
        LEDGER_WHITELISTS,
        ALLOWED_VIEWS,
      );
      assert.equal(predFunnel.stages[0]!.count, 7);
      assert.equal(predFunnel.stages[1]!.count, 6);
      assert.equal(predFunnel.stages[2]!.count, 3);
      assert.equal(predFunnel.stages[2]!.conversionFromPrev, 0.5);
    } finally {
      fx.close();
    }
  });

  test('transparent server fallback routes >90d and >200,000 rows to POST /api/analytics/drilldown with fail-closed 403', async () => {
    const fx = await createRealDuckDbFixture();
    try {
      assert.equal(
        evaluateLocalVsServerRoute({
          startDate: '2026-01-01',
          endDate: '2026-12-28',
          tableKind: 'record',
        }).route,
        'server_drilldown',
      );
      assert.equal(
        evaluateLocalVsServerRoute({
          startDate: '2026-12-28',
          endDate: '2026-12-28',
          estimatedRows: 250_000,
          tableKind: 'record',
        }).reason,
        'row_limit_exceeded',
      );

      const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedRequests.push({ url: String(input), body });
        return new Response(
          JSON.stringify({
            ok: true,
            allowed: true,
            rows: [{ record_id: 'cold-1', biz_date: '2025-01-10', amount: 999 }],
            total: 420,
            totalCount: 420,
            page: 2,
            pageSize: 50,
            source: 'server_drilldown',
            truncated: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const coldRes = await executePaginatedTableQuery({
        engine: fx.queryable,
        spec: {
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          select: ['record_id', 'biz_date', 'amount'],
          dateRange: { column: 'biz_date', startDate: '2025-01-01', endDate: '2026-12-28' },
          orderBy: [{ column: 'biz_date', direction: 'DESC' }],
          page: 2,
          pageSize: 50,
        },
        columnWhitelists: LEDGER_WHITELISTS,
        allowedViews: ALLOWED_VIEWS,
        tableKind: 'record',
        serverFallback: { fetchImpl: mockFetch },
      });

      assert.equal(coldRes.source, 'server_drilldown');
      assert.equal(coldRes.fallbackReason, 'window_exceeded');
      assert.equal(coldRes.total, 420);
      assert.equal(coldRes.page, 2);
      assert.equal(coldRes.pageSize, 50);
      assert.equal(coldRes.rows.length, 1);
      assert.equal(capturedRequests.length, 1);
      assert.equal(capturedRequests[0]!.url, '/api/analytics/drilldown');
      assert.equal(capturedRequests[0]!.body.startDate, '2025-01-01');
      assert.equal(capturedRequests[0]!.body.endDate, '2026-12-28');
      assert.equal(capturedRequests[0]!.body.page, 2);
      assert.equal(capturedRequests[0]!.body.pageSize, 50);
      assert.equal(capturedRequests[0]!.body.offset, undefined);

      // H1: Refuses to silently drop non-trivial spec.where when serverFallback.plan is missing
      await assert.rejects(
        () =>
          executePaginatedTableQuery({
            engine: fx.queryable,
            spec: {
              viewName: 'ledger_records',
              targetKind: 'ledger_records',
              select: ['record_id'],
              where: { allowed: true, sql: 'dept_id = $1', params: ['dept_a'] },
              dateRange: { column: 'biz_date', startDate: '2025-01-01', endDate: '2026-12-28' },
              page: 1,
              pageSize: 50,
            },
            columnWhitelists: LEDGER_WHITELISTS,
            allowedViews: ALLOWED_VIEWS,
            tableKind: 'record',
            serverFallback: { fetchImpl: mockFetch },
          }),
        /structured serverFallback\.plan/,
      );

      // Fail-closed on HTTP 403 (with explicit denied: true flag)
      const deniedRes = await executePaginatedTableQuery({
        engine: fx.queryable,
        spec: {
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          select: ['record_id'],
          dateRange: { column: 'biz_date', startDate: '2025-01-01', endDate: '2026-12-28' },
          page: 1,
          pageSize: 50,
        },
        columnWhitelists: LEDGER_WHITELISTS,
        allowedViews: ALLOWED_VIEWS,
        tableKind: 'record',
        serverFallback: {
          fetchImpl: async () => new Response(JSON.stringify({ ok: false, allowed: false }), { status: 403 }),
        },
      });
      assert.equal(deniedRes.source, 'server_drilldown');
      assert.equal(deniedRes.denied, true);
      assert.equal(deniedRes.total, 0);
      assert.deepEqual(deniedRes.rows, []);
    } finally {
      fx.close();
    }
  });

  test('WaveSliceLoader defers deprecatedLegacy/lazyLoad slices and prunes date partitions to active month only', async () => {
    const fx = await createRealDuckDbFixture();
    try {
      const decBytes = fx.parquetByMonth['2026-12']!;
      const novBytes = fx.parquetByMonth['2026-11']!;
      const octBytes = fx.parquetByMonth['2026-10']!;

      const manifest: DatasetManifestResponse = {
        domainId: 'demo-bi',
        dataVersion: 'v1',
        permHash: 'ph-1',
        generatedAt: '2026-12-28T00:00:00Z',
        slices: [
          {
            name: 'summary_cube',
            wave: 1,
            rowCount: 3,
            byteSize: decBytes.byteLength,
            sha256: sha256Hex(decBytes),
            url: '/slices/summary_cube.parquet',
            format: 'parquet',
            sliceRole: 'summary',
          },
          {
            name: 'legacy_expenses',
            wave: 2,
            rowCount: 7,
            byteSize: decBytes.byteLength,
            sha256: sha256Hex(decBytes),
            url: '/slices/legacy_expenses.parquet',
            format: 'parquet',
            sliceRole: 'legacy_detail_alias',
            deprecatedLegacy: true,
            canonicalSliceName: 'ledger_records',
            lazyLoad: true,
          },
          {
            name: 'ledger_records',
            wave: 2,
            rowCount: 7,
            byteSize: decBytes.byteLength,
            sha256: sha256Hex(decBytes),
            url: '/slices/ledger_records.parquet',
            format: 'parquet',
            sliceRole: 'canonical_detail',
            tableKind: 'record',
            lazyLoad: true,
          },
        ],
        partitions: {
          schemaVersion: 1,
          partitionBy: 'month',
          items: [
            {
              sliceName: 'ledger_records',
              artifact: 'dwd/ledger_records',
              month: '2026-10',
              path: 'partitions/dwd/ledger_records/month=2026-10.parquet',
              rowCount: 1,
              byteSize: octBytes.byteLength,
              sha256: sha256Hex(octBytes),
              url: '/slices/part-2026-10.parquet',
            },
            {
              sliceName: 'ledger_records',
              artifact: 'dwd/ledger_records',
              month: '2026-11',
              path: 'partitions/dwd/ledger_records/month=2026-11.parquet',
              rowCount: 2,
              byteSize: novBytes.byteLength,
              sha256: sha256Hex(novBytes),
              url: '/slices/part-2026-11.parquet',
            },
            {
              sliceName: 'ledger_records',
              artifact: 'dwd/ledger_records',
              month: '2026-12',
              path: 'partitions/dwd/ledger_records/month=2026-12.parquet',
              rowCount: 4,
              byteSize: decBytes.byteLength,
              sha256: sha256Hex(decBytes),
              url: '/slices/part-2026-12.parquet',
            },
          ],
        },
      };

      const planned = planSliceLoadWaves(manifest, { includeWave2: false });
      assert.deepEqual(
        planned.wave1.map((s) => s.name),
        ['summary_cube'],
      );
      assert.deepEqual(planned.wave2, []);
      assert.deepEqual(
        planned.deferred.map((s) => s.name),
        ['legacy_expenses', 'ledger_records'],
      );

      assert.deepEqual(resolveMonthsInDateRange('2026-12-28', '2026-12-28'), ['2026-12']);
      assert.deepEqual(resolveMonthsInDateRange('2026-11-15', '2026-12-28'), ['2026-11', '2026-12']);
      assert.deepEqual(
        selectDateRangePartitions(manifest, {
          sliceName: 'ledger_records',
          startDate: '2026-12-28',
          endDate: '2026-12-28',
        }).map((p) => p.month),
        ['2026-12'],
      );

      const fetchedUrls: string[] = [];
      const registeredViews = new Set<string>();
      const registeredPartitionCalls: Array<{ viewName: string; files: string[] }> = [];

      const fakeEngine = {
        init: async () => {},
        isTerminated: () => false,
        getRegisteredViews: () => Array.from(registeredViews),
        registerParquetSlice: async (name: string) => {
          registeredViews.add(name);
        },
        registerParquetPartitionedView: async (
          viewName: string,
          parts: readonly { fileName: string; bytes: Uint8Array }[],
        ) => {
          registeredViews.add(viewName);
          registeredPartitionCalls.push({ viewName, files: parts.map((p) => p.fileName) });
        },
        terminate: async () => {},
      } as unknown as DuckDbWorkerEngine;

      const bytesByUrl: Record<string, Uint8Array> = {
        '/slices/summary_cube.parquet': decBytes,
        '/slices/part-2026-10.parquet': octBytes,
        '/slices/part-2026-11.parquet': novBytes,
        '/slices/part-2026-12.parquet': decBytes,
      };

      const loader = new WaveSliceLoader({
        engine: fakeEngine,
        cache: createTieredSliceCache({ preferredTier: 'memory' }),
        fetchImpl: async (input) => {
          const url = String(input);
          fetchedUrls.push(url);
          if (url.includes('/api/datasets/manifest')) {
            return new Response(JSON.stringify(manifest), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          const payload = bytesByUrl[url];
          if (!payload) return new Response('not found', { status: 404 });
          return new Response(Buffer.from(payload), { status: 200 });
        },
      });

      await loader.loadManifestAndWaves({ loadWave2Mode: 'on_demand' });
      // Initial boot downloads ONLY Wave 1 summary — NEVER full-history detail or legacy alias!
      assert.deepEqual(fetchedUrls, ['/api/datasets/manifest?format=parquet', '/slices/summary_cube.parquet']);

      // Opening latestBusinessDay fetches ONLY the 2026-12 partition into a range-isolated view (never overwriting full view!)
      const decEnsured = await loader.ensureDateRangeSlices({
        sliceName: 'ledger_records',
        startDate: '2026-12-28',
        endDate: '2026-12-28',
      });
      assert.equal(decEnsured.loaded, true);
      assert.equal(decEnsured.empty, undefined);
      assert.equal(decEnsured.viewName, 'ledger_records__part_2026_12');
      assert.equal(registeredViews.has('ledger_records'), false);
      assert.deepEqual(fetchedUrls, [
        '/api/datasets/manifest?format=parquet',
        '/slices/summary_cube.parquet',
        '/slices/part-2026-12.parquet',
      ]);
      assert.equal(registeredPartitionCalls.length, 1);
      assert.equal(registeredPartitionCalls[0]!.viewName, 'ledger_records__part_2026_12');
      assert.deepEqual(registeredPartitionCalls[0]!.files, ['ledger_records__m_2026_12.parquet']);

      // Repeating same range is a cache/view no-op
      const decRepeat = await loader.ensureDateRangeSlices({
        sliceName: 'ledger_records',
        startDate: '2026-12-28',
        endDate: '2026-12-28',
      });
      assert.equal(decRepeat.viewName, 'ledger_records__part_2026_12');
      assert.equal(registeredPartitionCalls.length, 1);

      // M3: Unmatched month on a partitioned slice returns empty WITHOUT downloading full-history slice
      const emptyMonth = await loader.ensureDateRangeSlices({
        sliceName: 'ledger_records',
        startDate: '2026-01-01',
        endDate: '2026-01-31',
      });
      assert.equal(emptyMonth.loaded, true);
      assert.equal(emptyMonth.empty, true);
      assert.deepEqual(fetchedUrls, [
        '/api/datasets/manifest?format=parquet',
        '/slices/summary_cube.parquet',
        '/slices/part-2026-12.parquet',
      ]);

      // Expanding to Nov..Dec fetches ONLY 2026-11 (2026-12 hits cache) and NEVER fetches 2026-10 or legacy_expenses!
      const novDecEnsured = await loader.ensureDateRangeSlices({
        sliceName: 'ledger_records',
        startDate: '2026-11-10',
        endDate: '2026-12-28',
      });
      assert.equal(novDecEnsured.viewName, 'ledger_records__part_2026_11__2026_12__n2');
      assert.deepEqual(fetchedUrls, [
        '/api/datasets/manifest?format=parquet',
        '/slices/summary_cube.parquet',
        '/slices/part-2026-12.parquet',
        '/slices/part-2026-11.parquet',
      ]);
      assert.equal(registeredPartitionCalls.length, 2);
      assert.deepEqual(registeredPartitionCalls[1]!.files, [
        'ledger_records__m_2026_11.parquet',
        'ledger_records__m_2026_12.parquet',
      ]);
    } finally {
      fx.close();
    }
  });

  test('compilePaginatedDetailQuery rejects unsafe identifiers, invalid dates, and appends tie-breakers', () => {
    const ordered = compilePaginatedDetailQuery(
      {
        viewName: 'ledger_records',
        targetKind: 'ledger_records',
        select: ['record_id', 'biz_date', 'amount'],
        orderBy: [{ column: 'biz_date', direction: 'DESC' }],
        page: 1,
        pageSize: 20,
      },
      LEDGER_WHITELISTS,
      ALLOWED_VIEWS,
    );
    assert.match(
      ordered.pageQuery.sql,
      /ORDER BY "biz_date" DESC NULLS LAST, "record_id" ASC NULLS LAST, "amount" ASC NULLS LAST/,
    );

    assert.throws(() =>
      compilePaginatedDetailQuery(
        {
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          select: ['record_id'],
          dateRange: { column: 'biz_date', startDate: '2026-02-31', endDate: '2026-03-01' },
        },
        LEDGER_WHITELISTS,
        ALLOWED_VIEWS,
      ),
    );
    assert.throws(() =>
      compilePaginatedDetailQuery(
        {
          viewName: 'ledger_records',
          targetKind: 'ledger_records',
          select: ['record_id'],
          dateRange: { column: 'biz_date', startDate: '2026-12-28', endDate: '2026-01-01' },
        },
        LEDGER_WHITELISTS,
        ALLOWED_VIEWS,
      ),
    );
  });
});
