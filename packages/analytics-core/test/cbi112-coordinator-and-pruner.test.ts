import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { QueryCoordinator } from '../src/coordinator.ts';
import { AnalyticsEngineError } from '../src/errors.ts';
import { createDuckDbNodeSlicePruner } from '../src/server-slice-pruner.ts';

const PARQUET_MAGIC = new Uint8Array([0x50, 0x41, 0x52, 0x31]);

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function assertParquetMagic(bytes: Uint8Array): void {
  assert.ok(bytes.byteLength >= 8, `Expected at least 8 Parquet bytes, got ${bytes.byteLength}`);
  assert.deepEqual(bytes.subarray(0, 4), PARQUET_MAGIC);
  assert.deepEqual(bytes.subarray(bytes.byteLength - 4), PARQUET_MAGIC);
}

async function createFixtureParquet(): Promise<Uint8Array> {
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

  const scratchDir = mkdtempSync(path.join(tmpdir(), 'cbi112-fixture-'));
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
      CREATE TEMP TABLE cbi112_fixture AS
      SELECT * FROM (VALUES
        ('2026-12-01', 'src-1', 'dept_a', true, 100.0::DOUBLE),
        ('2026-12-02', 'src-2', 'dept_b', true, 250.0::DOUBLE),
        ('2026-12-03', 'src-3', 'dept_a', false, 500.0::DOUBLE)
      ) AS t(biz_date, source_id, dept_id, is_synthetic, amount)
    `);
    conn.query(`COPY cbi112_fixture TO '${escapedFixturePath}' (FORMAT PARQUET)`);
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

describe('CBI-112 QueryCoordinator per-channel concurrency', () => {
  test('concurrent cards on distinct channels never cancel each other regardless of completion order', async () => {
    const coord = new QueryCoordinator<string>(16);
    const cardA = createDeferred<string>();
    const cardB = createDeferred<string>();
    const cardC = createDeferred<string>();

    const pA = coord.run('k', () => cardA.promise, { channel: 'card-a' });
    const pB = coord.run('k', () => cardB.promise, { channel: 'card-b' });
    const pC = coord.run('k', () => cardC.promise, { channel: 'card-c' });

    // Resolve out-of-order: B -> C -> A
    cardB.resolve('value-b');
    cardC.resolve('value-c');
    cardA.resolve('value-a');

    const [rA, rB, rC] = await Promise.all([pA, pB, pC]);
    assert.deepEqual(rA, { stale: false, generation: 1, value: 'value-a' });
    assert.deepEqual(rB, { stale: false, generation: 1, value: 'value-b' });
    assert.deepEqual(rC, { stale: false, generation: 1, value: 'value-c' });

    // Each channel has its own cache namespace even for the same cacheKey 'k'
    let invoked = 0;
    const hitA = await coord.run(
      'k',
      async () => {
        invoked += 1;
        return 'recomputed-a';
      },
      { channel: 'card-a' },
    );
    const hitB = await coord.run(
      'k',
      async () => {
        invoked += 1;
        return 'recomputed-b';
      },
      { channel: 'card-b' },
    );
    assert.equal(invoked, 0);
    assert.equal(hitA.value, 'value-a');
    assert.equal(hitB.value, 'value-b');
  });

  test('newer retry within the same channel cancels older in-flight query without affecting other channels', async () => {
    const coord = new QueryCoordinator<string>(16);
    const cardA1 = createDeferred<string>();
    const cardA2 = createDeferred<string>();
    const cardB1 = createDeferred<string>();

    const pA1 = coord.run('range=7d', () => cardA1.promise, { channel: 'card-a' });
    const pB1 = coord.run('range=7d', () => cardB1.promise, { channel: 'card-b' });
    const pA2 = coord.run('range=30d', () => cardA2.promise, { channel: 'card-a' });

    assert.equal(coord.currentGeneration('card-a'), 2);
    assert.equal(coord.currentGeneration('card-b'), 1);

    cardA2.resolve('a-fresh');
    cardA1.resolve('a-stale');
    cardB1.resolve('b-fresh');

    const [rA1, rA2, rB1] = await Promise.all([pA1, pA2, pB1]);
    assert.deepEqual(rA1, { stale: true, generation: 1, value: null });
    assert.deepEqual(rA2, { stale: false, generation: 2, value: 'a-fresh' });
    assert.deepEqual(rB1, { stale: false, generation: 1, value: 'b-fresh' });
  });

  test('scoped invalidate(channel) affects only that channel while global invalidate() cancels all channels', async () => {
    const coord = new QueryCoordinator<string>(16);
    await coord.run('k1', async () => 'cached-a', { channel: 'card-a' });
    await coord.run('k1', async () => 'cached-b', { channel: 'card-b' });

    const inFlightA = createDeferred<string>();
    const inFlightB = createDeferred<string>();
    const pA = coord.run('k2', () => inFlightA.promise, { channel: 'card-a' });
    const pB = coord.run('k2', () => inFlightB.promise, { channel: 'card-b' });

    // Invalidate only card-a
    const nextGenA = coord.invalidate('card-a');
    assert.equal(nextGenA, 3);
    assert.equal(coord.currentGeneration('card-a'), 3);
    assert.equal(coord.currentGeneration('card-b'), 2);

    inFlightA.resolve('late-a');
    inFlightB.resolve('valid-b');
    const [rA, rB] = await Promise.all([pA, pB]);
    assert.equal(rA.stale, true);
    assert.equal(rA.value, null);
    assert.equal(rB.stale, false);
    assert.equal(rB.value, 'valid-b');

    // card-b cache is still warm, card-a cache was evicted
    let aRecomputed = false;
    let bRecomputed = false;
    const postA = await coord.run(
      'k1',
      async () => {
        aRecomputed = true;
        return 'recomputed-a';
      },
      { channel: 'card-a' },
    );
    const postB = await coord.run(
      'k1',
      async () => {
        bRecomputed = true;
        return 'recomputed-b';
      },
      { channel: 'card-b' },
    );
    assert.equal(aRecomputed, true);
    assert.equal(postA.value, 'recomputed-a');
    assert.equal(bRecomputed, false);
    assert.equal(postB.value, 'cached-b');

    // Global invalidate cancels all channels and clears all caches
    const gA = createDeferred<string>();
    const gB = createDeferred<string>();
    const pgA = coord.run('k3', () => gA.promise, { channel: 'card-a' });
    const pgB = coord.run('k3', () => gB.promise, { channel: 'card-b' });
    const prevDefaultGen = coord.currentGeneration();
    const nextDefaultGen = coord.invalidate();
    assert.equal(nextDefaultGen, prevDefaultGen + 1);
    assert.equal(coord.currentGeneration(), nextDefaultGen);

    gA.resolve('late-g-a');
    gB.resolve('late-g-b');
    const [rgA, rgB] = await Promise.all([pgA, pgB]);
    assert.equal(rgA.stale, true);
    assert.equal(rgB.stale, true);
  });

  test('default channel preserves backward-compatible single-lane cancellation and high-cardinality channels never falsely drop in-flight work', async () => {
    const coord = new QueryCoordinator<number>(4);

    // Backward-compatible default channel cancellation
    const d1 = createDeferred<number>();
    const p1 = coord.run('default-1', () => d1.promise);
    const r2 = await coord.run('default-2', async () => 99);
    d1.resolve(11);
    const r1 = await p1;
    assert.equal(r2.stale, false);
    assert.equal(r2.value, 99);
    assert.equal(r1.stale, true);
    assert.equal(r1.value, null);

    // High-cardinality ephemeral channels must not prune an active in-flight channel before staleness check
    const longLived = createDeferred<number>();
    const longPromise = coord.run('k', () => longLived.promise, { channel: 'pinned-card' });
    for (let i = 0; i < 320; i += 1) {
      await coord.run('k', async () => i, { channel: `ephemeral-${i}` });
    }
    longLived.resolve(777);
    const longResult = await longPromise;
    assert.deepEqual(longResult, { stale: false, generation: 1, value: 777 });

    // Rejected executor must not poison subsequent runs on the same channel
    await assert.rejects(
      () =>
        coord.run(
          'boom',
          async () => {
            throw new Error('query boom');
          },
          { channel: 'recover-card' },
        ),
      /query boom/,
    );
    const recovered = await coord.run('boom', async () => 123, { channel: 'recover-card' });
    assert.equal(recovered.stale, false);
    assert.equal(recovered.value, 123);
  });
});

describe('CBI-112 ServerSlicePruner isolated temp dir, deterministic cleanup, and concurrency', () => {
  test('cleans up unique per-op temp directories deterministically across errors, corrupt buffers, and AbortSignal', async () => {
    const fixtureBytes = await createFixtureParquet();
    const isolatedTmpRoot = mkdtempSync(path.join(tmpdir(), 'cbi112-pruner-root-'));

    try {
      const pruner = createDuckDbNodeSlicePruner({ tempRootDir: isolatedTmpRoot });

      // 1. Happy path creates and removes its own unique slice-prune-* directory
      const ok = await pruner.pruneParquetBuffer({
        bytes: fixtureBytes,
        compiledWhere: { allowed: true, sql: 'dept_id = $1 AND is_synthetic = $2', params: ['dept_a', true] },
      });
      assert.equal(ok.rowCount, 1);
      assertParquetMagic(ok.bytes);
      assert.deepEqual(readdirSync(isolatedTmpRoot), [], 'Expected 0 leftover temp dirs after success');

      // 2. DuckDB SQL execution error (missing column) leaves 0 temp files/dirs
      await assert.rejects(() =>
        pruner.pruneParquetBuffer({
          bytes: fixtureBytes,
          compiledWhere: { allowed: true, sql: 'no_such_col = $1', params: ['x'] },
        }),
      );
      assert.deepEqual(readdirSync(isolatedTmpRoot), [], 'Expected 0 leftover temp dirs after SQL error');

      // 3. Corrupt Parquet bytes fail cleanly and leave 0 temp files/dirs
      await assert.rejects(() =>
        pruner.pruneParquetBuffer({
          bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
          compiledWhere: { allowed: true, sql: 'dept_id = $1', params: ['dept_a'] },
        }),
      );
      assert.deepEqual(readdirSync(isolatedTmpRoot), [], 'Expected 0 leftover temp dirs after corrupt input');

      // 4. Security invariant preserved: missing optional column under negation still fails closed
      await assert.rejects(
        () =>
          pruner.pruneParquetBuffer({
            bytes: fixtureBytes,
            optionalColumns: ['missing_opt_col'],
            compiledWhere: { allowed: true, sql: 'missing_opt_col IS NULL', params: [] },
          }),
        (err: unknown) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
      );
      assert.deepEqual(readdirSync(isolatedTmpRoot), []);

      // 5. Pre-aborted AbortSignal rejects immediately without leaking temp dirs
      const preAborted = new AbortController();
      preAborted.abort(new Error('client disconnected'));
      await assert.rejects(
        () =>
          pruner.pruneParquetBuffer({
            bytes: fixtureBytes,
            compiledWhere: { allowed: true, sql: 'dept_id = $1', params: ['dept_a'] },
            signal: preAborted.signal,
          }),
        /client disconnected/,
      );
      await assert.rejects(
        () =>
          pruner.queryParquetRows({
            bytes: fixtureBytes,
            compiledWhere: { allowed: true, sql: 'dept_id = $1', params: ['dept_a'] },
            limit: 5,
            offset: 0,
            signal: preAborted.signal,
          }),
        /client disconnected/,
      );
      assert.deepEqual(readdirSync(isolatedTmpRoot), [], 'Expected 0 leftover temp dirs after abort');

      // 6. Concurrent mixed batch: valid prunes, failing SQL, corrupt buffers, and queued aborts
      const queuedAbort = new AbortController();
      const batch = [
        pruner.pruneParquetBuffer({
          bytes: fixtureBytes,
          compiledWhere: { allowed: true, sql: 'is_synthetic = $1', params: [true] },
        }),
        pruner.pruneParquetBuffer({
          bytes: fixtureBytes,
          compiledWhere: { allowed: true, sql: 'bad_column_name = $1', params: ['boom'] },
        }),
        pruner.pruneParquetBuffer({
          bytes: fixtureBytes,
          compiledWhere: { allowed: true, sql: 'dept_id = $1', params: ['dept_b'] },
          signal: queuedAbort.signal,
        }),
        pruner.pruneParquetBuffer({
          bytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03]),
          compiledWhere: { allowed: true, sql: 'dept_id = $1', params: ['dept_a'] },
        }),
        pruner.pruneParquetBuffer({
          bytes: fixtureBytes,
          compiledWhere: { allowed: true, sql: 'dept_id = $1', params: ['dept_a'] },
        }),
      ];
      queuedAbort.abort(new Error('queued abort'));

      const settled = await Promise.allSettled(batch);
      assert.equal(settled[0].status, 'fulfilled');
      assert.equal(settled[0].value.rowCount, 2);
      assertParquetMagic(settled[0].value.bytes);

      assert.equal(settled[1].status, 'rejected');
      assert.equal(settled[2].status, 'rejected');
      assert.equal(settled[3].status, 'rejected');

      assert.equal(settled[4].status, 'fulfilled');
      assert.equal(settled[4].value.rowCount, 2);
      assertParquetMagic(settled[4].value.bytes);

      assert.deepEqual(
        readdirSync(isolatedTmpRoot),
        [],
        'Expected 0 leftover temp dirs after concurrent mixed batch',
      );

      // 7. Subsequent operation after failures verifies mutex and DB remain healthy
      const afterBatch = await pruner.queryParquetRows({
        bytes: settled[0].value.bytes,
        compiledWhere: { allowed: true, sql: 'is_synthetic = $1', params: [true] },
        limit: 10,
        offset: 0,
      });
      assert.equal(afterBatch.totalCount, 2);
      assert.deepEqual(
        afterBatch.rows.map((r) => r.source_id),
        ['src-2', 'src-1'],
      );
    } finally {
      rmSync(isolatedTmpRoot, { recursive: true, force: true });
    }
  });
});
