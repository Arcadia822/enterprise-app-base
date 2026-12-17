import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ColumnWhitelist, CompiledDuckDbWhere, DatasetManifestResponse } from '@local-bi/contracts';
import {
  AnalyticsEngineError,
  DuckDbWorkerEngine,
  HeartbeatGuard,
  WaveSliceLoader,
  compileAnalyticsQuery,
  compileSearchDslToDuckDbWhere,
  computeSha256Hex,
  createCrossTabPurgeChannel,
  createTieredSliceCache,
  getDefaultDuckDbBundles,
  intersectCompiledDuckDbWhere,
  registerDefaultDuckDbBundles,
  type ArrowTableLike,
  type AsyncDuckDbLike,
  type BroadcastChannelLike,
  type DuckDbBundleMap,
  type DuckDbWasmModuleLike,
  type SliceLoaderProgress,
} from '../src/index.ts';

function makeArrowTable(columns: string[], rows: Record<string, unknown>[]): ArrowTableLike {
  return {
    schema: {
      fields: columns.map((name) => ({ name })),
    },
    toArray: () => rows,
  };
}

interface FakeEngineHarness {
  readonly moduleLoader: () => Promise<DuckDbWasmModuleLike>;
  readonly workerFactory: (url: string) => { terminate(): void };
  readonly selectedWorkerUrls: string[];
  readonly selectedModuleUrls: string[];
  readonly executedSql: { sql: string; params: unknown[] }[];
  readonly registeredBuffers: string[];
  readonly workerTerminatedCount: () => number;
  readonly dbTerminatedCount: () => number;
  readonly connClosedCount: () => number;
  setInstantiateGate(promise: Promise<void>, onEnter?: () => void): void;
  setQueryGate(promise: Promise<void>): void;
}

function createFakeDuckDbHarness(options?: {
  onQuery?: (sql: string, params: unknown[]) => ArrowTableLike;
}): FakeEngineHarness {
  const selectedWorkerUrls: string[] = [];
  const selectedModuleUrls: string[] = [];
  const executedSql: { sql: string; params: unknown[] }[] = [];
  const registeredBuffers: string[] = [];
  let workerTerms = 0;
  let dbTerms = 0;
  let connCloses = 0;
  let instantiateGate: Promise<void> | null = null;
  let onInstantiateEnter: (() => void) | null = null;
  let queryGate: Promise<void> | null = null;

  const workerFactory = (url: string) => {
    selectedWorkerUrls.push(url);
    return {
      terminate() {
        workerTerms += 1;
      },
    };
  };

  const moduleLoader = async (): Promise<DuckDbWasmModuleLike> => ({
    VoidLogger: class {
      log() {}
    },
    AsyncDuckDB: class implements AsyncDuckDbLike {
      async instantiate(mainModuleURL: string) {
        selectedModuleUrls.push(mainModuleURL);
        onInstantiateEnter?.();
        if (instantiateGate) {
          await instantiateGate;
        }
      }
      async open() {}
      async connect() {
        return {
          async query(text: string): Promise<ArrowTableLike> {
            executedSql.push({ sql: text, params: [] });
            if (text.startsWith('DESCRIBE SELECT * FROM')) {
              return makeArrowTable(['column_name'], [{ column_name: 'id' }, { column_name: 'val' }]);
            }
            if (queryGate) {
              await queryGate;
            }
            if (options?.onQuery) {
              return options.onQuery(text, []);
            }
            return makeArrowTable(['ok'], [{ ok: 1 }]);
          },
          async prepare(text: string) {
            return {
              async query(...params: unknown[]): Promise<ArrowTableLike> {
                executedSql.push({ sql: text, params });
                if (queryGate) {
                  await queryGate;
                }
                if (options?.onQuery) {
                  return options.onQuery(text, params);
                }
                return makeArrowTable(['ok'], [{ ok: 1 }]);
              },
              async close() {},
            };
          },
          async close() {
            connCloses += 1;
          },
        };
      }
      async registerFileBuffer(name: string) {
        registeredBuffers.push(name);
      }
      async terminate() {
        dbTerms += 1;
      }
    },
  });

  return {
    moduleLoader,
    workerFactory,
    selectedWorkerUrls,
    selectedModuleUrls,
    executedSql,
    registeredBuffers,
    workerTerminatedCount: () => workerTerms,
    dbTerminatedCount: () => dbTerms,
    connClosedCount: () => connCloses,
    setInstantiateGate(p: Promise<void>, onEnter?: () => void) {
      instantiateGate = p;
      onInstantiateEnter = onEnter ?? null;
    },
    setQueryGate(p: Promise<void>) {
      queryGate = p;
    },
  };
}

describe('DuckDbWorkerEngine lifecycle, bundle selection, and query concurrency', () => {
  const bundles: DuckDbBundleMap = {
    mvp: { mainModule: '/assets/mvp.wasm', mainWorker: '/assets/mvp.worker.js' },
    eh: { mainModule: '/assets/eh.wasm', mainWorker: '/assets/eh.worker.js' },
    coi: {
      mainModule: '/assets/coi.wasm',
      mainWorker: '/assets/coi.worker.js',
      pthreadWorker: '/assets/coi.pthread.js',
    },
  };

  test('fails closed with ENGINE_INIT_FAILED when no local bundles are configured', async () => {
    const prev = getDefaultDuckDbBundles();
    registerDefaultDuckDbBundles(null);
    try {
      const engine = new DuckDbWorkerEngine();
      await assert.rejects(
        () => engine.init(),
        (err) => err instanceof AnalyticsEngineError && err.code === 'ENGINE_INIT_FAILED',
      );
    } finally {
      registerDefaultDuckDbBundles(prev);
    }
  });

  test('selects eh when not crossOriginIsolated and mvp when eh omitted; validates memoryLimit', async () => {
    assert.throws(
      () => new DuckDbWorkerEngine({ bundles, memoryLimit: 'invalid' }),
      (err) => err instanceof AnalyticsEngineError && err.code === 'ENGINE_INIT_FAILED',
    );

    const h1 = createFakeDuckDbHarness();
    const e1 = new DuckDbWorkerEngine({
      bundles,
      workerFactory: h1.workerFactory,
      moduleLoader: h1.moduleLoader,
    });
    await e1.init();
    assert.deepEqual(h1.selectedModuleUrls, ['/assets/eh.wasm']);
    assert.deepEqual(h1.selectedWorkerUrls, ['/assets/eh.worker.js']);
    await e1.terminate();

    const h2 = createFakeDuckDbHarness();
    const e2 = new DuckDbWorkerEngine({
      bundles: { mvp: bundles.mvp },
      workerFactory: h2.workerFactory,
      moduleLoader: h2.moduleLoader,
    });
    await e2.init();
    assert.deepEqual(h2.selectedModuleUrls, ['/assets/mvp.wasm']);
    await e2.terminate();

    const prevCrossOrigin = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
    Object.defineProperty(globalThis, 'crossOriginIsolated', { value: true, configurable: true });
    try {
      const h3 = createFakeDuckDbHarness();
      const e3 = new DuckDbWorkerEngine({
        bundles,
        workerFactory: h3.workerFactory,
        moduleLoader: h3.moduleLoader,
      });
      await e3.init();
      assert.deepEqual(h3.selectedModuleUrls, ['/assets/coi.wasm']);
      assert.deepEqual(h3.selectedWorkerUrls, ['/assets/coi.worker.js']);
      await e3.terminate();
    } finally {
      if (prevCrossOrigin) {
        Object.defineProperty(globalThis, 'crossOriginIsolated', prevCrossOrigin);
      } else {
        delete (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated;
      }
    }
  });

  test('StrictMode idempotent concurrent init and mid-init terminate teardown', async () => {
    const h1 = createFakeDuckDbHarness();
    let releaseGate!: () => void;
    h1.setInstantiateGate(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      }),
    );

    const engine = new DuckDbWorkerEngine({
      bundles,
      workerFactory: h1.workerFactory,
      moduleLoader: h1.moduleLoader,
    });

    const p1 = engine.init();
    const p2 = engine.init();
    releaseGate();
    await Promise.all([p1, p2]);
    assert.equal(engine.isInitialized(), true);
    assert.equal(h1.selectedWorkerUrls.length, 1);
    await engine.terminate();
    assert.equal(engine.isTerminated(), true);

    const h2 = createFakeDuckDbHarness();
    let releaseGate2!: () => void;
    let enteredInstantiate!: () => void;
    const instantiateStarted = new Promise<void>((resolve) => {
      enteredInstantiate = resolve;
    });
    const gate2 = new Promise<void>((resolve) => {
      releaseGate2 = resolve;
    });
    h2.setInstantiateGate(gate2, () => {
      enteredInstantiate();
    });
    const engine2 = new DuckDbWorkerEngine({
      bundles,
      workerFactory: h2.workerFactory,
      moduleLoader: h2.moduleLoader,
    });
    const initPromise = engine2.init();
    await instantiateStarted;
    const termPromise = engine2.terminate();
    assert.equal(h2.workerTerminatedCount(), 1);
    releaseGate2();

    await assert.rejects(
      () => initPromise,
      (err) => err instanceof AnalyticsEngineError && err.code === 'ENGINE_TERMINATED',
    );
    await termPromise;
    assert.equal(h2.workerTerminatedCount(), 1);
    assert.equal(h2.dbTerminatedCount(), 1);
  });

  test('serializes queries, cancels stale queryKey, honors AbortSignal, and fails closed after terminate', async () => {
    let activeCount = 0;
    let maxConcurrent = 0;
    const h = createFakeDuckDbHarness({
      onQuery: (sql, params) => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        activeCount -= 1;
        return makeArrowTable(['sql', 'count'], [{ sql, count: params.length }]);
      },
    });

    const engine = new DuckDbWorkerEngine({
      bundles,
      workerFactory: h.workerFactory,
      moduleLoader: h.moduleLoader,
    });
    await engine.init();

    let releaseFirst!: () => void;
    h.setQueryGate(
      new Promise<void>((resolve) => {
        releaseFirst = resolve;
      }),
    );

    const q1 = engine.query('SELECT $1 AS a', ['first'], { queryKey: 'search' });
    const q2 = (async () => {
      h.setQueryGate(Promise.resolve());
      return engine.query('SELECT $1 AS a', ['second'], { queryKey: 'search' });
    })();

    releaseFirst();

    await assert.rejects(
      () => q1,
      (err) => err instanceof AnalyticsEngineError && err.code === 'QUERY_ABORTED',
    );
    const r2 = await q2;
    assert.equal(r2.rowCount, 1);
    assert.equal(maxConcurrent, 1);

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => engine.query('SELECT 1', [], { signal: ac.signal }),
      (err) => err instanceof AnalyticsEngineError && err.code === 'QUERY_ABORTED',
    );

    let releaseStuck!: () => void;
    h.setQueryGate(
      new Promise<void>((resolve) => {
        releaseStuck = resolve;
      }),
    );
    const inFlight = engine.query('SELECT 99', []);
    await engine.terminate();
    releaseStuck();

    await assert.rejects(
      () => inFlight,
      (err) => err instanceof AnalyticsEngineError && err.code === 'ENGINE_TERMINATED',
    );
    await assert.rejects(
      () => engine.query('SELECT 1', []),
      (err) => err instanceof AnalyticsEngineError && err.code === 'ENGINE_TERMINATED',
    );
    assert.equal(h.workerTerminatedCount(), 1);
    assert.equal(h.dbTerminatedCount(), 1);
    assert.equal(h.connClosedCount(), 1);
  });
});

describe('WaveSliceLoader + HeartbeatGuard + CrossTabPurgeChannel end-to-end', () => {
  const bundles: DuckDbBundleMap = {
    mvp: { mainModule: '/assets/mvp.wasm', mainWorker: '/assets/mvp.worker.js' },
  };

  test('loads Wave 1 before Wave 2, deduplicates ensureSlice, and uses cache hits without re-fetch', async () => {
    const w1Bytes = new TextEncoder().encode('wave1-parquet-payload');
    const w2Bytes = new TextEncoder().encode('wave2-parquet-payload');
    const w1Sha = await computeSha256Hex(w1Bytes);
    const w2Sha = await computeSha256Hex(w2Bytes);

    const manifest: DatasetManifestResponse = {
      domainId: 'demo',
      dataVersion: 'v100',
      permHash: 'ph1',
      generatedAt: '2026-12-10T00:00:00Z',
      slices: [
        {
          name: 'summary_cube',
          wave: 1,
          rowCount: 10,
          byteSize: w1Bytes.byteLength,
          sha256: w1Sha,
          url: '/slices/summary_cube.parquet',
          format: 'parquet',
        },
        {
          name: 'detail_rows',
          wave: 2,
          rowCount: 100,
          byteSize: w2Bytes.byteLength,
          sha256: w2Sha,
          url: '/slices/detail_rows.parquet',
          format: 'parquet',
        },
      ],
    };

    const fetchCounts = new Map<string, number>();
    let releaseWave2!: () => void;
    const wave2Gate = new Promise<void>((resolve) => {
      releaseWave2 = resolve;
    });

    const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
      if (url.includes('manifest')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (url.includes('summary_cube')) {
        return new Response(w1Bytes, { status: 200 });
      }
      if (url.includes('detail_rows')) {
        await wave2Gate;
        return new Response(w2Bytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const h = createFakeDuckDbHarness();
    const engine = new DuckDbWorkerEngine({
      bundles,
      workerFactory: h.workerFactory,
      moduleLoader: h.moduleLoader,
    });
    const cache = createTieredSliceCache({ preferredTier: 'memory' });
    const phases: SliceLoaderProgress['phase'][] = [];

    const loader = new WaveSliceLoader({
      engine,
      cache,
      fetchImpl: fakeFetch,
      onProgress: (p) => phases.push(p.phase),
    });

    const initialProgress = await loader.loadManifestAndWaves({ loadWave2InBackground: true });
    assert.equal(initialProgress.phase, 'wave1_ready');
    assert.deepEqual(initialProgress.loadedSlices, ['summary_cube']);
    assert.deepEqual(h.registeredBuffers, ['summary_cube.parquet']);

    const ensureA = loader.ensureSlice('detail_rows');
    const ensureB = loader.ensureSlice('detail_rows');
    releaseWave2();
    const [okA, okB] = await Promise.all([ensureA, ensureB]);
    await loader.waitForWave2();

    assert.equal(okA, true);
    assert.equal(okB, true);
    assert.equal(fetchCounts.get('/slices/detail_rows.parquet'), 1);
    assert.equal(loader.getProgress().phase, 'ready');
    assert.ok(phases.includes('wave1_ready'));
    assert.ok(phases.includes('ready'));

    const h2 = createFakeDuckDbHarness();
    const engine2 = new DuckDbWorkerEngine({
      bundles,
      workerFactory: h2.workerFactory,
      moduleLoader: h2.moduleLoader,
    });
    const loader2 = new WaveSliceLoader({
      engine: engine2,
      cache,
      fetchImpl: fakeFetch,
    });
    const p2 = await loader2.loadManifestAndWaves({ loadWave2InBackground: false });
    assert.equal(p2.phase, 'ready');
    assert.deepEqual(p2.cacheHits, ['summary_cube', 'detail_rows']);
    assert.deepEqual(p2.cacheMisses, []);
    assert.equal(fetchCounts.get('/slices/summary_cube.parquet'), 1);
    assert.equal(fetchCounts.get('/slices/detail_rows.parquet'), 1);

    await loader.abortAndPurge();
    await loader2.abortAndPurge();
  });

  test('fails closed on SHA-256 mismatch without registering slice or caching', async () => {
    const manifest: DatasetManifestResponse = {
      domainId: 'demo',
      dataVersion: 'v1',
      permHash: 'ph1',
      generatedAt: '2026-12-10T00:00:00Z',
      slices: [
        {
          name: 'bad_slice',
          wave: 1,
          rowCount: 1,
          byteSize: 4,
          sha256: 'a'.repeat(64),
          url: '/slices/bad.parquet',
          format: 'parquet',
        },
      ],
    };

    const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('manifest')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      return new Response(new Uint8Array([9, 8, 7, 6]), { status: 200 });
    }) as typeof fetch;

    const h = createFakeDuckDbHarness();
    const engine = new DuckDbWorkerEngine({
      bundles,
      workerFactory: h.workerFactory,
      moduleLoader: h.moduleLoader,
    });
    const cache = createTieredSliceCache({ preferredTier: 'memory' });
    const loader = new WaveSliceLoader({ engine, cache, fetchImpl: fakeFetch });

    await assert.rejects(
      () => loader.loadManifestAndWaves(),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INTEGRITY_MISMATCH',
    );
    assert.deepEqual(h.registeredBuffers, []);
    assert.equal(loader.getProgress().phase, 'error');
    assert.deepEqual(loader.getProgress().failedSlices, ['bad_slice']);
    await engine.terminate();
  });

  test('fails closed on HTTP error responses and returns false for unknown ensureSlice', async () => {
    const h = createFakeDuckDbHarness();
    const engine = new DuckDbWorkerEngine({
      bundles,
      workerFactory: h.workerFactory,
      moduleLoader: h.moduleLoader,
    });
    const cache = createTieredSliceCache({ preferredTier: 'memory' });
    const loader = new WaveSliceLoader({
      engine,
      cache,
      fetchImpl: (async () => new Response('Forbidden', { status: 403 })) as typeof fetch,
    });

    assert.equal(await loader.ensureSlice('nonexistent'), false);
    await assert.rejects(
      () => loader.loadManifestAndWaves(),
      (err) => err instanceof AnalyticsEngineError && err.code === 'SLICE_FETCH_FAILED',
    );
    assert.equal(loader.getProgress().phase, 'error');
    await engine.terminate();
  });

  test('HeartbeatGuard PURGE_LOCAL_CACHE + CrossTabPurgeChannel terminates worker and wipes cache', async () => {
    const w1Bytes = new TextEncoder().encode('sensitive-slice-bytes');
    const w1Sha = await computeSha256Hex(w1Bytes);

    const manifest: DatasetManifestResponse = {
      domainId: 'demo',
      dataVersion: 'v1',
      permHash: 'ph-active',
      generatedAt: '2026-12-10T00:00:00Z',
      slices: [
        {
          name: 'summary_cube',
          wave: 1,
          rowCount: 5,
          byteSize: w1Bytes.byteLength,
          sha256: w1Sha,
          url: '/slices/summary.parquet',
          format: 'parquet',
        },
      ],
    };

    const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('manifest')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      return new Response(w1Bytes, { status: 200 });
    }) as typeof fetch;

    const h = createFakeDuckDbHarness();
    const engine = new DuckDbWorkerEngine({
      bundles,
      workerFactory: h.workerFactory,
      moduleLoader: h.moduleLoader,
    });
    const cache = createTieredSliceCache({ preferredTier: 'memory' });
    const loader = new WaveSliceLoader({ engine, cache, fetchImpl: fakeFetch });

    await loader.loadManifestAndWaves();
    assert.equal(engine.isInitialized(), true);

    const busListeners = new Set<(e: MessageEvent) => void>();
    const makeBusChannel = (): BroadcastChannelLike => {
      const ownListeners = new Set<(e: MessageEvent) => void>();
      return {
        postMessage(msg: unknown) {
          for (const listener of busListeners) {
            if (!ownListeners.has(listener)) {
              listener({ data: msg } as MessageEvent);
            }
          }
        },
        addEventListener(_type, listener) {
          ownListeners.add(listener);
          busListeners.add(listener);
        },
        removeEventListener(_type, listener) {
          ownListeners.delete(listener);
          busListeners.delete(listener);
        },
        close() {
          for (const listener of ownListeners) {
            busListeners.delete(listener);
          }
          ownListeners.clear();
        },
      };
    };

    const tab1Channel = createCrossTabPurgeChannel('bi_purge:demo', makeBusChannel);
    const tab2Channel = createCrossTabPurgeChannel('bi_purge:demo', makeBusChannel);
    const tab2Purges: string[] = [];
    tab2Channel.subscribe((msg) => {
      tab2Purges.push(msg.reason);
    });

    const guard = new HeartbeatGuard(
      async () => {
        await loader.abortAndPurge();
        tab1Channel.broadcastPurge('heartbeat_revoked');
      },
      { securityEpoch: 1, permHash: 'ph-active' },
    );

    const outcome = await guard.evaluate({
      ok: false,
      status: 'revoked',
      dataVersion: 'v1',
      permHash: 'ph-active',
      securityEpoch: 1,
      action: 'PURGE_LOCAL_CACHE',
    });

    assert.equal(outcome, 'purged');
    assert.equal(engine.isTerminated(), true);
    assert.equal(h.workerTerminatedCount(), 1);
    assert.equal(loader.getProgress().phase, 'purged');
    assert.deepEqual(tab2Purges, ['heartbeat_revoked']);
    assert.equal(
      await cache.get(
        {
          domainId: 'demo',
          dataVersion: 'v1',
          permHash: 'ph-active',
          sliceName: 'summary_cube',
          format: 'parquet',
        },
        w1Sha,
      ),
      null,
    );

    tab1Channel.close();
    tab2Channel.close();
  });
});

describe('Real @duckdb/duckdb-wasm Parquet execution test', () => {
  test('executes compiled Search DSL + Cerbos WHERE + AnalyticsQuery over real Parquet bytes', async () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const duckdbDistDir = path.resolve(testDir, '../node_modules/@duckdb/duckdb-wasm/dist');
    const blockingEntry = path.join(duckdbDistDir, 'duckdb-node-blocking.cjs');
    const duckdbNode = (await import(blockingEntry)) as {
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
          query(sql: string): ArrowTableLike;
          prepare(sql: string): { query(...params: unknown[]): ArrowTableLike; close(): void };
          close(): void;
        };
        registerFileBuffer(name: string, buf: Uint8Array): void;
        copyFileToBuffer(name: string): Uint8Array;
      }>;
    };

    const nodeBundles = {
      mvp: {
        mainModule: path.join(duckdbDistDir, 'duckdb-mvp.wasm'),
        mainWorker: path.join(duckdbDistDir, 'duckdb-node-mvp.worker.cjs'),
      },
      eh: {
        mainModule: path.join(duckdbDistDir, 'duckdb-eh.wasm'),
        mainWorker: path.join(duckdbDistDir, 'duckdb-node-eh.worker.cjs'),
      },
    };

    const blockingDb = await duckdbNode.createDuckDB(
      nodeBundles,
      new duckdbNode.VoidLogger(),
      duckdbNode.NODE_RUNTIME,
    );
    await blockingDb.instantiate();
    blockingDb.open({ query: { castBigIntToDouble: true } });
    const scratchDir = mkdtempSync(path.join(tmpdir(), 'wave-loader-parquet-'));
    const parquetPath = path.join(scratchDir, 'seed_rows.parquet');
    const setupConn = blockingDb.connect();
    let parquetBytes: Uint8Array;
    try {
      setupConn.query(`
      CREATE TABLE seed_rows AS
      SELECT * FROM (VALUES
        ('d_east', 'East Alpha 100% _ok', DATE '2026-01-15', 150.0::DOUBLE, true),
        ('d_east', 'East Voided', DATE '2026-01-20', 220.0::DOUBLE, true),
        ('d_west', 'West Beta 100% _ok', DATE '2026-02-01', 300.0::DOUBLE, true),
        ('d_north', 'North Gamma 100% _ok', DATE '2026-02-10', 90.0::DOUBLE, false)
      ) AS t(dept_name, _search_doc, biz_date, amount, is_active)
    `);
      setupConn.query(`COPY seed_rows TO '${parquetPath.replace(/'/g, "''")}' (FORMAT PARQUET)`);
      parquetBytes = new Uint8Array(readFileSync(parquetPath));
    } finally {
      try {
        setupConn.close();
      } catch {
        // ignore
      }
      rmSync(scratchDir, { recursive: true, force: true });
    }

    const moduleLoader = async (): Promise<DuckDbWasmModuleLike> => ({
      VoidLogger: class {
        log() {}
      },
      AsyncDuckDB: class implements AsyncDuckDbLike {
        async instantiate() {}
        async open() {}
        async connect() {
          const c = blockingDb.connect();
          return {
            async query(text: string): Promise<ArrowTableLike> {
              return c.query(text);
            },
            async prepare(text: string) {
              const stmt = c.prepare(text);
              return {
                async query(...params: unknown[]): Promise<ArrowTableLike> {
                  return stmt.query(...params);
                },
                async close() {
                  stmt.close();
                },
              };
            },
            async close() {
              c.close();
            },
          };
        }
        async registerFileBuffer(name: string, buffer: Uint8Array) {
          blockingDb.registerFileBuffer(name, buffer);
        }
        async terminate() {}
      },
    });

    const engine = new DuckDbWorkerEngine({
      bundles: nodeBundles,
      workerFactory: () => ({ terminate() {} }),
      moduleLoader,
    });

    await engine.init();
    await engine.registerParquetSlice('demo_rows', parquetBytes);

    const cols = await engine.getViewColumns('demo_rows');
    assert.deepEqual(cols, ['dept_name', '_search_doc', 'biz_date', 'amount', 'is_active']);

    const whitelists: ColumnWhitelist = {
      record_row: {
        dept_name: { col: 'dept_name', duckdbType: 'VARCHAR' },
        _search_doc: { col: '_search_doc', duckdbType: 'VARCHAR' },
        biz_date: { col: 'biz_date', duckdbType: 'DATE' },
        amount: { col: 'amount', duckdbType: 'DOUBLE' },
        is_active: { col: 'is_active', duckdbType: 'BOOLEAN' },
      },
    };

    const cerbosWhere: CompiledDuckDbWhere = {
      allowed: true,
      sql: 'list_contains($1::VARCHAR[], dept_name) AND is_active = $2',
      params: [['d_east', 'd_west'], true],
    };

    const searchWhere = compileSearchDslToDuckDbWhere(
      '100% _ok -Voided amount:>=100 date:2026-01-01..2026-02-15',
      {
        targetKind: 'record_row',
        columnWhitelists: whitelists,
        fieldAliases: { amount: 'amount', date: 'biz_date' },
      },
    );

    const combinedWhere = intersectCompiledDuckDbWhere(cerbosWhere, searchWhere);
    const compiled = compileAnalyticsQuery(
      {
        viewName: 'demo_rows',
        targetKind: 'record_row',
        select: ['dept_name'],
        aggregations: [
          { fn: 'SUM', column: 'amount', alias: 'total_amt' },
          { fn: 'COUNT', column: '*', alias: 'cnt' },
        ],
        where: combinedWhere,
        groupBy: ['dept_name'],
        orderBy: [{ column: 'total_amt', direction: 'DESC' }],
      },
      whitelists,
      new Set(['demo_rows']),
    );

    assert.equal(compiled.allowed, true);
    const result = await engine.query<{
      readonly dept_name: string;
      readonly total_amt: number;
      readonly cnt: number;
    }>(compiled.sql, compiled.params);

    assert.equal(result.rowCount, 2);
    assert.deepEqual(result.rows, [
      { dept_name: 'd_west', total_amt: 300, cnt: 1 },
      { dept_name: 'd_east', total_amt: 150, cnt: 1 },
    ]);

    await engine.terminate();
  });

  test('terminate() does not deadlock when conn.close() and db.terminate() hang after worker.terminate()', async () => {
    let workerTerminated = 0;
    const engine = new DuckDbWorkerEngine({
      bundles: {
        mvp: { mainModule: '/mvp.wasm', mainWorker: '/mvp.worker.js' },
      },
      workerFactory: () => ({
        terminate() {
          workerTerminated += 1;
        },
      }),
      moduleLoader: async () => ({
        AsyncDuckDB: class {
          async instantiate(): Promise<void> {}
          async open(): Promise<void> {}
          async registerFileBuffer(): Promise<void> {}
          async connect() {
            return {
              async query() {
                return { schema: { fields: [] }, toArray: () => [] };
              },
              async prepare() {
                return {
                  async query() {
                    return { schema: { fields: [] }, toArray: () => [] };
                  },
                  async close() {},
                };
              },
              close: () => new Promise<void>(() => {}),
            };
          }
          terminate = () => new Promise<void>(() => {});
        },
      }),
    });

    await engine.init();
    const start = performance.now();
    await engine.terminate();
    const elapsedMs = performance.now() - start;

    assert.equal(workerTerminated, 1);
    assert.equal(engine.isTerminated(), true);
    assert.ok(elapsedMs < 500, `terminate() must finish promptly without deadlocking (got ${elapsedMs}ms)`);
  });
});
