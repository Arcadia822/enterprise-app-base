import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  createDuckDbNodeSlicePruner,
  createWorkerPoolDataExecutor,
  executeJsonServerAnalyticsQuery,
} from '../src/server/index.ts';

async function createAnalyticsFixtureParquet(): Promise<Uint8Array> {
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
      connect(): { query(sql: string): unknown; close(): void };
      dropFile(name: string): void;
    }>;
  };

  const scratchDir = mkdtempSync(path.join(tmpdir(), 'data-core-fixture-'));
  const fixturePath = path.join(scratchDir, 'analytics_fixture.parquet');
  const escaped = fixturePath.replace(/\\/g, '/').replace(/'/g, "''");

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
  try {
    conn.query(`
      CREATE TEMP TABLE fixture_rows AS
      SELECT * FROM (VALUES
        ('2026-11-05', 'REC-1', 'DEPT_NORTH', 'OPS', 'OPEN', 'usr_a', 'North Cluster Review', 100.0::DOUBLE, 'secret-1'),
        ('2026-11-18', 'REC-2', 'DEPT_NORTH', 'OPS', 'CLOSED', 'usr_b', 'North Capacity Plan', 200.0::DOUBLE, 'secret-2'),
        ('2026-12-03', 'REC-3', 'DEPT_NORTH', 'SUPPORT', 'CLOSED', 'usr_a', 'North Escalation Fix', 150.0::DOUBLE, 'secret-3'),
        ('2026-12-10', 'REC-4', 'DEPT_SOUTH', 'SUPPORT', 'OPEN', 'usr_c', 'South Onboarding Ticket', 300.0::DOUBLE, 'secret-4'),
        ('2026-12-15', 'REC-5', 'DEPT_SOUTH', 'OPS', 'ARCHIVED', 'usr_c', 'South Archived Item', 50.0::DOUBLE, 'secret-5')
      ) AS t(biz_date, source_id, dept, category, status, owner_id, title, amount, secret_note)
    `);
    conn.query(`COPY fixture_rows TO '${escaped}' (FORMAT PARQUET)`);
    return new Uint8Array(readFileSync(fixturePath));
  } finally {
    try {
      conn.close();
    } catch {}
    try {
      db.dropFile(fixturePath.replace(/\\/g, '/'));
    } catch {}
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

describe('Server Analytics Pushdown & Off-Main-Thread Worker Pool Executor', () => {
  test('createWorkerPoolDataExecutor executes GROUP BY, COUNT(DISTINCT), DATE_TRUNC, boolean filters, and RLS off main thread', async () => {
    const parquetBytes = await createAnalyticsFixtureParquet();
    const executor = createWorkerPoolDataExecutor({ poolSize: 2, executionMode: 'worker_pool' });

    try {
      const cols = await executor.inspectParquetColumns!(parquetBytes);
      assert.ok(cols.includes('dept'));
      assert.ok(cols.includes('amount'));

      // 1. GROUP BY + COUNT(DISTINCT) + DATE_TRUNC + boolean filter + RLS + excludedColumns
      const aggRes = await executor.executeAnalyticsQuery({
        bytes: parquetBytes,
        compiledWhere: {
          allowed: true,
          sql: 'dept = $1',
          params: ['DEPT_NORTH'],
        },
        excludedColumns: ['secret_note'],
        spec: {
          dataset: 'work_items',
          timeBucket: { field: 'biz_date', granularity: 'month', alias: 'biz_month' },
          groupBy: ['dept'],
          filter: {
            kind: 'not',
            node: { kind: 'predicate', field: 'status', op: 'eq', value: 'ARCHIVED' },
          },
          aggregations: [
            { fn: 'COUNT', field: '*', alias: 'row_count' },
            { fn: 'COUNT_DISTINCT', field: 'owner_id', alias: 'unique_owners' },
            { fn: 'SUM', field: 'amount', alias: 'total_amount' },
          ],
          sort: [{ field: 'biz_month', direction: 'ASC' }],
        },
      });

      assert.equal(aggRes.total, 2);
      assert.deepEqual(aggRes.rows, [
        { biz_month: '2026-11-01', dept: 'DEPT_NORTH', row_count: 2, unique_owners: 2, total_amount: 300 },
        { biz_month: '2026-12-01', dept: 'DEPT_NORTH', row_count: 1, unique_owners: 1, total_amount: 150 },
      ]);

      // 2. Boolean OR filter + search + cursor pagination
      const page1 = await executor.executeAnalyticsQuery({
        bytes: parquetBytes,
        compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
        excludedColumns: ['secret_note'],
        spec: {
          dataset: 'work_items',
          select: ['source_id', 'dept', 'status', 'amount'],
          filter: {
            kind: 'or',
            nodes: [
              { kind: 'predicate', field: 'status', op: 'eq', value: 'OPEN' },
              { kind: 'predicate', field: 'amount', op: 'gte', value: 200 },
            ],
          },
          sort: [{ field: 'amount', direction: 'DESC' }],
          pagination: { page: 1, pageSize: 2 },
        },
      });

      assert.equal(page1.total, 3);
      assert.equal(page1.truncated, true);
      assert.ok(page1.nextCursor);
      assert.deepEqual(
        page1.rows.map((r) => r.source_id),
        ['REC-4', 'REC-2'],
      );
      assert.equal('secret_note' in (page1.rows[0] ?? {}), false);

      const page2 = await executor.executeAnalyticsQuery({
        bytes: parquetBytes,
        compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
        excludedColumns: ['secret_note'],
        spec: {
          dataset: 'work_items',
          select: ['source_id', 'dept', 'status', 'amount'],
          filter: {
            kind: 'or',
            nodes: [
              { kind: 'predicate', field: 'status', op: 'eq', value: 'OPEN' },
              { kind: 'predicate', field: 'amount', op: 'gte', value: 200 },
            ],
          },
          sort: [{ field: 'amount', direction: 'DESC' }],
          pagination: { cursor: page1.nextCursor!, limit: 2 },
        },
      });
      assert.deepEqual(
        page2.rows.map((r) => r.source_id),
        ['REC-1'],
      );
      assert.equal(page2.truncated, false);
      assert.equal(page2.nextCursor, null);

      // 3. Pivot with GROUPING SETS grand total
      const pivotRes = await executor.executeAnalyticsQuery({
        bytes: parquetBytes,
        compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
        spec: {
          dataset: 'work_items',
          pivot: {
            rowDimensions: ['dept'],
            measures: [{ fn: 'SUM', field: 'amount', alias: 'sum_amount' }],
            includeGrandTotal: true,
          },
        },
      });
      const grand = pivotRes.rows.find((r) => r.dept === null);
      assert.ok(grand);
      assert.equal(grand.sum_amount, 800);

      // 4. Concurrent queries execute cleanly via pool
      const [c1, c2] = await Promise.all([
        executor.queryParquetRows({
          bytes: parquetBytes,
          compiledWhere: { allowed: true, sql: 'dept = $1', params: ['DEPT_NORTH'] },
          limit: 10,
          offset: 0,
        }),
        executor.queryParquetRows({
          bytes: parquetBytes,
          compiledWhere: { allowed: true, sql: 'dept = $1', params: ['DEPT_SOUTH'] },
          limit: 10,
          offset: 0,
        }),
      ]);
      assert.equal(c1.totalCount, 3);
      assert.equal(c2.totalCount, 2);

      const stats = executor.getPoolStats();
      assert.ok(stats.completedTasks >= 6);
    } finally {
      await executor.dispose();
    }
  });

  test('inline createDuckDbNodeSlicePruner also implements executeAnalyticsQuery + JSON fallback works', async () => {
    const parquetBytes = await createAnalyticsFixtureParquet();
    const pruner = createDuckDbNodeSlicePruner();
    const res = await pruner.executeAnalyticsQuery({
      bytes: parquetBytes,
      compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
      spec: {
        dataset: 'work_items',
        funnel: {
          mode: 'stage_column',
          stageField: 'status',
          stages: ['OPEN', 'CLOSED', 'ARCHIVED'],
          valueField: 'amount',
        },
      },
    });
    assert.equal(res.funnelStages?.length, 3);
    assert.equal(res.funnelStages?.[0]?.count, 2);
    assert.equal(res.funnelStages?.[1]?.count, 2);
    assert.equal(res.funnelStages?.[2]?.count, 1);

    const jsonOut = executeJsonServerAnalyticsQuery(
      [
        { dept: 'A', owner: 'u1', amount: 10 },
        { dept: 'A', owner: 'u2', amount: 20 },
        { dept: 'B', owner: 'u1', amount: 50 },
      ],
      {
        dataset: 'work_items',
        groupBy: ['dept'],
        aggregations: [
          { fn: 'COUNT_DISTINCT', field: 'owner', alias: 'owners' },
          { fn: 'SUM', field: 'amount', alias: 'total' },
        ],
        sort: [{ field: 'total', direction: 'DESC' }],
      },
    );
    assert.deepEqual(jsonOut.rows, [
      { dept: 'B', owners: 1, total: 50 },
      { dept: 'A', owners: 2, total: 30 },
    ]);
  });
});
