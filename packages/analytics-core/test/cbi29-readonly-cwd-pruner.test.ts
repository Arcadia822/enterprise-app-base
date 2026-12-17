import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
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

function listPruneScratchFilesInTmp(): string[] {
  return readdirSync(tmpdir()).filter(
    (name) => name.startsWith('prune_out_') && name.endsWith('.parquet'),
  );
}

async function createSyntheticFixtureParquet(): Promise<Uint8Array> {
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

  const scratchDir = mkdtempSync(path.join(tmpdir(), 'cbi29-fixture-'));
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
      CREATE TEMP TABLE cbi29_fixture_rows AS
      SELECT * FROM (VALUES
        ('2026-12-01', 'src-1', 'dept_a', 'syn-alpha', true, 120.5::DOUBLE),
        ('2026-12-02', 'src-2', 'dept_a', 'syn-beta', true, 240.0::DOUBLE),
        ('2026-12-03', 'src-3', 'dept_b', 'syn-gamma', true, 360.25::DOUBLE),
        ('2026-12-04', 'src-4', 'dept_a', 'prod-delta', false, 999.0::DOUBLE),
        ('2026-12-05', 'src-5', 'dept_b', 'prod-epsilon', false, 888.0::DOUBLE)
      ) AS t(biz_date, source_id, dept_id, label, is_synthetic, amount)
    `);
    conn.query(`COPY cbi29_fixture_rows TO '${escapedFixturePath}' (FORMAT PARQUET)`);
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

async function withReadOnlyCwd<T>(fn: (roDir: string) => Promise<T>): Promise<T> {
  const origCwd = process.cwd();
  const roDir = mkdtempSync(path.join(tmpdir(), 'cbi29-ro-cwd-'));
  chmodSync(roDir, 0o555);
  try {
    process.chdir(roDir);
    return await fn(roDir);
  } finally {
    process.chdir(origCwd);
    chmodSync(roDir, 0o755);
    rmSync(roDir, { recursive: true, force: true });
  }
}

describe('CBI-29 server-slice-pruner under read-only (0o555) CWD', () => {
  test('pruneParquetBuffer and queryParquetRows succeed with parameterized is_synthetic = $1 under 0o555 CWD without writing to CWD or leaking tmpdir files', async () => {
    const fixtureBytes = await createSyntheticFixtureParquet();
    const pruner = createDuckDbNodeSlicePruner();
    const beforeTmpFiles = new Set(listPruneScratchFilesInTmp());

    await withReadOnlyCwd(async (roDir) => {
      const pruned = await pruner.pruneParquetBuffer({
        bytes: fixtureBytes,
        compiledWhere: {
          allowed: true,
          sql: 'is_synthetic = $1',
          params: [true],
        },
      });

      assert.equal(pruned.rowCount, 3);
      assertParquetMagic(pruned.bytes);

      const queried = await pruner.queryParquetRows({
        bytes: pruned.bytes,
        compiledWhere: {
          allowed: true,
          sql: 'is_synthetic = $1',
          params: [true],
        },
        limit: 10,
        offset: 0,
      });

      assert.equal(queried.totalCount, 3);
      assert.equal(queried.rows.length, 3);
      assert.deepEqual(
        queried.rows.map((row) => row.source_id),
        ['src-3', 'src-2', 'src-1'],
      );
      assert.deepEqual(
        queried.rows.map((row) => row.is_synthetic),
        [true, true, true],
      );

      const scopedQuery = await pruner.queryParquetRows({
        bytes: fixtureBytes,
        compiledWhere: {
          allowed: true,
          sql: 'dept_id = $1 AND is_synthetic = $2',
          params: ['dept_a', true],
        },
        limit: 10,
        offset: 0,
      });

      assert.equal(scopedQuery.totalCount, 2);
      assert.deepEqual(
        scopedQuery.rows.map((row) => row.label),
        ['syn-beta', 'syn-alpha'],
      );

      assert.deepEqual(
        readdirSync(roDir),
        [],
        'Expected 0 files created inside the 0o555 read-only CWD',
      );
    });

    const leftoverTmpFiles = listPruneScratchFilesInTmp().filter((f) => !beforeTmpFiles.has(f));
    assert.deepEqual(
      leftoverTmpFiles,
      [],
      `Expected 0 leftover prune_out_*.parquet files in tmpdir(), found: ${leftoverTmpFiles.join(', ')}`,
    );
  });

  test('pruneParquetBuffer handles 0-row filtered result and failing queries under 0o555 CWD without leaking files', async () => {
    const fixtureBytes = await createSyntheticFixtureParquet();
    const pruner = createDuckDbNodeSlicePruner();
    const beforeTmpFiles = new Set(listPruneScratchFilesInTmp());

    await withReadOnlyCwd(async (roDir) => {
      const emptyPruned = await pruner.pruneParquetBuffer({
        bytes: fixtureBytes,
        compiledWhere: {
          allowed: true,
          sql: 'is_synthetic = $1 AND dept_id = $2',
          params: [true, 'dept_nonexistent'],
        },
      });

      assert.equal(emptyPruned.rowCount, 0);
      assertParquetMagic(emptyPruned.bytes);

      await assert.rejects(() =>
        pruner.pruneParquetBuffer({
          bytes: fixtureBytes,
          compiledWhere: {
            allowed: true,
            sql: 'nonexistent_column = $1',
            params: ['x'],
          },
        }),
      );

      assert.deepEqual(
        readdirSync(roDir),
        [],
        'Expected 0 files created inside the 0o555 read-only CWD',
      );
    });

    const leftoverTmpFiles = listPruneScratchFilesInTmp().filter((f) => !beforeTmpFiles.has(f));
    assert.deepEqual(
      leftoverTmpFiles,
      [],
      `Expected 0 leftover prune_out_*.parquet files in tmpdir(), found: ${leftoverTmpFiles.join(', ')}`,
    );
  });
});
