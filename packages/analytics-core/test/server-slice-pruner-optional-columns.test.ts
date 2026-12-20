import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { AnalyticsEngineError } from '../src/errors.ts';
import { createDuckDbNodeSlicePruner } from '../src/server-slice-pruner.ts';

const PARQUET_MAGIC = new Uint8Array([0x50, 0x41, 0x52, 0x31]);

function assertParquetMagic(bytes: Uint8Array): void {
  assert.ok(bytes.byteLength >= 8, `Expected at least 8 Parquet bytes, got ${bytes.byteLength}`);
  assert.deepEqual(bytes.subarray(0, 4), PARQUET_MAGIC, 'Expected PAR1 header magic bytes');
  assert.deepEqual(
    bytes.subarray(bytes.byteLength - 4),
    PARQUET_MAGIC,
    'Expected PAR1 footer magic bytes',
  );
}

async function createFixtureParquetWithoutOptionalCols(): Promise<Uint8Array> {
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
        query(sql: string): unknown;
        close(): void;
      };
      dropFile(name: string): void;
    }>;
  };

  const scratchDir = mkdtempSync(path.join(tmpdir(), 'pruner-opt-cols-'));
  const fixturePath = path.join(scratchDir, 'fixture.parquet');
  const escapedFixturePath = fixturePath.replace(/\\/g, '/').replace(/'/g, "''");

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
      CREATE TEMP TABLE opt_fixture_rows AS
      SELECT * FROM (VALUES
        ('2026-12-01', 'src-1', 'dept_a', 'alpha', true, 100.0::DOUBLE),
        ('2026-12-02', 'src-2', 'dept_b', 'beta', true, 200.0::DOUBLE),
        ('2026-12-03', 'src-3', 'dept_a', 'opt_literal_only', true, 300.0::DOUBLE)
      ) AS t(biz_date, source_id, dept_id, label, is_synthetic, amount)
    `);
    conn.query(`COPY opt_fixture_rows TO '${escapedFixturePath}' (FORMAT PARQUET)`);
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

describe('server-slice-pruner generalized optional missing-column NULL projection', () => {
  test('supports multi-column optional shimming and excludes shimmed columns from pruned Parquet output', async () => {
    const fixtureBytes = await createFixtureParquetWithoutOptionalCols();
    const pruner = createDuckDbNodeSlicePruner();

    const compiledWhere = {
      allowed: true,
      sql: `is_synthetic = $1 AND (dept_id = $2 OR opt_region = $3 OR list_contains($4::VARCHAR[], opt_tier) OR opt_tag = $5) AND label <> 'opt_literal_only'`,
      params: [true, 'dept_a', 'north', ['gold', 'silver'], 'vip'],
    };

    const pruned = await pruner.pruneParquetBuffer({
      bytes: fixtureBytes,
      compiledWhere,
      optionalColumns: ['opt_region', 'opt_tier', 'opt_tag'],
    });

    assert.equal(pruned.rowCount, 1);
    assertParquetMagic(pruned.bytes);

    const verifiedRows = await pruner.queryParquetRows({
      bytes: pruned.bytes,
      compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
      limit: 10,
      offset: 0,
    });
    assert.equal(verifiedRows.totalCount, 1);
    assert.equal(verifiedRows.rows[0]?.source_id, 'src-1');
    assert.deepEqual(Object.keys(verifiedRows.rows[0]!).sort(), [
      'amount',
      'biz_date',
      'dept_id',
      'is_synthetic',
      'label',
      'source_id',
    ]);
    assert.equal('opt_region' in verifiedRows.rows[0]!, false);
    assert.equal('opt_tier' in verifiedRows.rows[0]!, false);
    assert.equal('opt_tag' in verifiedRows.rows[0]!, false);

    const directQuery = await pruner.queryParquetRows({
      bytes: fixtureBytes,
      compiledWhere,
      optionalColumns: ['opt_region', 'opt_tier', 'opt_tag'],
      limit: 10,
      offset: 0,
    });
    assert.equal(directQuery.totalCount, 1);
    assert.equal(directQuery.rows[0]?.source_id, 'src-1');
    assert.equal('opt_region' in directQuery.rows[0]!, false);
    assert.equal('opt_tier' in directQuery.rows[0]!, false);
    assert.equal('opt_tag' in directQuery.rows[0]!, false);
  });

  test('preserves backward-compatible user_id default when optionalColumns is omitted, and respects explicit empty []', async () => {
    const fixtureBytes = await createFixtureParquetWithoutOptionalCols();
    const pruner = createDuckDbNodeSlicePruner();

    const userIdWhere = {
      allowed: true,
      sql: 'dept_id = $1 OR user_id = $2',
      params: ['dept_a', 'u_123'],
    };

    const defaultPruned = await pruner.pruneParquetBuffer({
      bytes: fixtureBytes,
      compiledWhere: userIdWhere,
    });
    assert.equal(defaultPruned.rowCount, 2);
    assertParquetMagic(defaultPruned.bytes);

    await assert.rejects(
      () =>
        pruner.pruneParquetBuffer({
          bytes: fixtureBytes,
          compiledWhere: userIdWhere,
          optionalColumns: [],
        }),
      /Referenced column "user_id" not found|Binder Error/i,
    );
  });

  test('never shims SQL keywords even when passed in optionalColumns', async () => {
    const fixtureBytes = await createFixtureParquetWithoutOptionalCols();
    const pruner = createDuckDbNodeSlicePruner();

    const sqlKeywords = [
      'AND',
      'OR',
      'NOT',
      'IN',
      'IS',
      'NULL',
      'TRUE',
      'FALSE',
      'LIKE',
      'BETWEEN',
      'CASE',
      'WHEN',
      'THEN',
      'ELSE',
      'END',
      'CAST',
      'AS',
      'SELECT',
      'FROM',
      'WHERE',
      'VARCHAR',
      'INTEGER',
      'BIGINT',
      'DOUBLE',
      'BOOLEAN',
    ];

    const res = await pruner.queryParquetRows({
      bytes: fixtureBytes,
      compiledWhere: {
        allowed: true,
        sql: "dept_id = $1 AND (opt_region = $2 OR CAST(amount AS DOUBLE) > 50) AND CASE WHEN is_synthetic THEN TRUE ELSE FALSE END",
        params: ['dept_b', 'south'],
      },
      optionalColumns: ['opt_region', ...sqlKeywords],
      limit: 10,
      offset: 0,
    });
    assert.equal(res.totalCount, 1);
    assert.equal(res.rows[0]?.source_id, 'src-2');

    await assert.rejects(
      () =>
        pruner.pruneParquetBuffer({
          bytes: fixtureBytes,
          compiledWhere: {
            allowed: true,
            sql: 'SELECT = $1',
            params: ['x'],
          },
          optionalColumns: ['SELECT', 'WHERE'],
        }),
      /Parser Error|syntax error/i,
    );
  });

  test('strictly rejects unallowed missing columns and unsafe optionalColumns identifiers', async () => {
    const fixtureBytes = await createFixtureParquetWithoutOptionalCols();
    const pruner = createDuckDbNodeSlicePruner();

    await assert.rejects(
      () =>
        pruner.pruneParquetBuffer({
          bytes: fixtureBytes,
          compiledWhere: {
            allowed: true,
            sql: '(dept_id = $1 OR opt_region = $2) AND unallowed_typo_col = $3',
            params: ['dept_a', 'north', 'x'],
          },
          optionalColumns: ['opt_region'],
        }),
      /Referenced column "unallowed_typo_col" not found|Binder Error/i,
    );

    await assert.rejects(
      () =>
        pruner.queryParquetRows({
          bytes: fixtureBytes,
          compiledWhere: {
            allowed: true,
            sql: 'unallowed_typo_col = $1',
            params: ['x'],
          },
          optionalColumns: ['opt_region'],
          limit: 10,
          offset: 0,
        }),
      /Referenced column "unallowed_typo_col" not found|Binder Error/i,
    );

    for (const unsafeSql of [
      'opt_region IS NULL',
      'NOT (opt_region = $1)',
      'NOT ((dept_id = $1) AND (opt_region IS NOT NULL))',
      'NOT list_contains($1::VARCHAR[], opt_region)',
      '(NOT list_contains($1::VARCHAR[], opt_region))',
      '(NOT (list_contains($1::VARCHAR[], opt_region)))',
      'opt_region IS DISTINCT FROM $1',
      '$1 IS DISTINCT FROM opt_region',
      'COALESCE(opt_region, $1) = $1',
      'IFNULL(opt_region, $1) = $1',
      'CASE WHEN opt_region IS NULL THEN TRUE ELSE FALSE END',
      '(NOT (((CASE WHEN opt_region IS NULL THEN NULL ELSE (1 = 0) END)) OR (dept_id = $1)))',
      'opt_region NOT IN ($1)',
      'opt_region <> $1',
      'opt_region != $1',
      'opt_region IS NOT DISTINCT FROM NULL',
    ]) {
      const params = unsafeSql.includes('list_contains')
        ? [['north']]
        : unsafeSql.includes('$1')
          ? ['north']
          : [];
      await assert.rejects(
        () =>
          pruner.pruneParquetBuffer({
            bytes: fixtureBytes,
            compiledWhere: {
              allowed: true,
              sql: unsafeSql,
              params,
            },
            optionalColumns: ['opt_region'],
          }),
        (err: unknown) =>
          err instanceof AnalyticsEngineError &&
          err.code === 'INVALID_QUERY' &&
          /Cannot NULL-shim missing optional column "opt_region"/i.test(err.message),
        `Expected fail-closed INVALID_QUERY for unsafe optional predicate: ${unsafeSql}`,
      );
    }

    for (const unsafeCol of ['opt_a; DROP TABLE t', 'opt-a', '', '123col', 'opt"col']) {
      await assert.rejects(
        () =>
          pruner.pruneParquetBuffer({
            bytes: fixtureBytes,
            compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
            optionalColumns: [unsafeCol],
          }),
        (err: unknown) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
      );
    }

    const deniedPruned = await pruner.pruneParquetBuffer({
      bytes: fixtureBytes,
      compiledWhere: { allowed: false, sql: 'opt_region = $1', params: ['x'] },
      optionalColumns: ['opt_region'],
    });
    assert.equal(deniedPruned.rowCount, 0);
    assertParquetMagic(deniedPruned.bytes);
  });
});
