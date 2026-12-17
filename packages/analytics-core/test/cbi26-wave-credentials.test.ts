import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DatasetManifestResponse } from '@local-bi/contracts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { restoreVercelRequestUrl, createVercelHandler } from '../../../apps/api/src/vercel-handler.ts';
import {
  DuckDbWorkerEngine,
  WaveSliceLoader,
  computeSha256Hex,
  createTieredSliceCache,
  type ArrowTableLike,
  type AsyncDuckDbLike,
  type DuckDbWasmModuleLike,
} from '../src/index.ts';
import { createDuckDbNodeSlicePruner } from '../src/server-slice-pruner.ts';

function createMinimalEngineHarness() {
  const registeredSlices: string[] = [];
  const moduleLoader = async (): Promise<DuckDbWasmModuleLike> => ({
    VoidLogger: class {
      log() {}
    },
    AsyncDuckDB: class implements AsyncDuckDbLike {
      async instantiate() {}
      async open() {}
      async registerFileBuffer(name: string) {
        registeredSlices.push(name);
      }
      async connect() {
        return {
          async query(): Promise<ArrowTableLike> {
            return { schema: { fields: [] }, toArray: () => [] };
          },
          async prepare() {
            return {
              async query(): Promise<ArrowTableLike> {
                return { schema: { fields: [] }, toArray: () => [] };
              },
              async close() {},
            };
          },
          async close() {},
        };
      }
      async terminate() {}
    },
  });

  const engine = new DuckDbWorkerEngine({
    bundles: {
      mvp: { mainModule: '/duckdb-mvp.wasm', mainWorker: '/duckdb-mvp.worker.js' },
    },
    workerFactory: () => ({ terminate() {} }),
    moduleLoader,
  });

  return { engine, registeredSlices };
}

async function createSampleParquetBuffer(distDir: string): Promise<Uint8Array> {
  const req = createRequire(import.meta.url);
  const blockingEntry = path.join(distDir, 'duckdb-node-blocking.cjs');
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
      copyFileToBuffer(name: string): Uint8Array;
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

  const scratchDir = mkdtempSync(path.join(tmpdir(), 'cbi26-wave-parquet-'));
  const parquetPath = path.join(scratchDir, 'cbi26_sample.parquet');
  const conn = db.connect();
  try {
    conn.query(`
      CREATE TEMP TABLE cbi26_sample_rows AS
      SELECT * FROM (VALUES
        ('dept_a', 'alpha', 100.0::DOUBLE),
        ('dept_a', 'beta', 250.0::DOUBLE),
        ('dept_b', 'gamma', 400.0::DOUBLE)
      ) AS t(dept_id, label, amount)
    `);
    conn.query(`COPY cbi26_sample_rows TO '${parquetPath.replace(/'/g, "''")}' (FORMAT PARQUET)`);
    return new Uint8Array(readFileSync(parquetPath));
  } finally {
    try {
      conn.close();
    } catch {
      // ignore
    }
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

describe('CBI-26 WaveSliceLoader credentials, custom DuckDB distDir, and Vercel URL restoration', () => {
  test('WaveSliceLoader passes credentials: "include" on manifest, wave, and ensureSlice fetches', async () => {
    const wave1Bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const wave2Bytes = new Uint8Array([6, 7, 8, 9, 10]);
    const wave1Sha = await computeSha256Hex(wave1Bytes);
    const wave2Sha = await computeSha256Hex(wave2Bytes);

    const manifest: DatasetManifestResponse = {
      domainId: 'demo',
      dataVersion: '2026-12-12',
      permHash: 'ph-cred-1',
      generatedAt: '2026-12-12T00:00:00.000Z',
      slices: [
        {
          name: 'wave1_summary',
          wave: 1,
          format: 'parquet',
          url: '/slices/demo/2026-12-12/wave1_summary.parquet?exp=123&ep=1&ph=ph-cred-1&sig=sig1',
          sha256: wave1Sha,
          byteSize: wave1Bytes.byteLength,
          rowCount: 1,
        },
        {
          name: 'wave2_detail',
          wave: 2,
          format: 'parquet',
          url: '/slices/demo/2026-12-12/wave2_detail.parquet?exp=123&ep=1&ph=ph-cred-1&sig=sig2',
          sha256: wave2Sha,
          byteSize: wave2Bytes.byteLength,
          rowCount: 1,
        },
      ],
    };

    const recordedFetches: { readonly url: string; readonly init?: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      recordedFetches.push({ url, init });

      if (url.startsWith('/api/datasets/manifest')) {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('wave1_summary.parquet')) {
        return new Response(wave1Bytes, { status: 200 });
      }
      if (url.includes('wave2_detail.parquet')) {
        return new Response(wave2Bytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const { engine } = createMinimalEngineHarness();
    const cache = createTieredSliceCache({
      maxMemoryEntries: 16,
      preferredTier: 'memory',
    });
    const loader = new WaveSliceLoader({ engine, cache, fetchImpl });

    const wave1Progress = await loader.loadManifestAndWaves({
      manifestUrl: '/api/datasets/manifest?format=parquet',
      loadWave2InBackground: true,
    });
    assert.equal(wave1Progress.phase, 'wave1_ready');

    const ensureOk = await loader.ensureSlice('wave2_detail');
    assert.equal(ensureOk, true);
    await loader.waitForWave2();

    assert.ok(recordedFetches.length >= 3, 'Expected manifest + wave1 + wave2 fetch calls');
    for (const call of recordedFetches) {
      assert.equal(
        call.init?.credentials,
        'include',
        `Expected credentials: "include" for ${call.url}`,
      );
      assert.ok(call.init?.signal instanceof AbortSignal, `Expected signal for ${call.url}`);
    }

    await loader.abortAndPurge();
  });

  test('createDuckDbNodeSlicePruner({ distDir }) loads and prunes real Parquet buffer from custom distDir', async () => {
    const req = createRequire(import.meta.url);
    const defaultDistDir = path.dirname(
      req.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs'),
    );
    const parquetBytes = await createSampleParquetBuffer(defaultDistDir);

    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(testDir, '../../..');
    const bundledDistDir = path.join(repoRoot, 'api', '_duckdb');
    const targetDistDir = existsSync(path.join(bundledDistDir, 'duckdb-node-blocking.cjs'))
      ? bundledDistDir
      : defaultDistDir;

    const customPruner = createDuckDbNodeSlicePruner({ distDir: targetDistDir });
    const pruned = await customPruner.pruneParquetBuffer({
      bytes: parquetBytes,
      compiledWhere: {
        allowed: true,
        sql: 'dept_id = $1',
        params: ['dept_a'],
      },
    });

    assert.equal(pruned.rowCount, 2);
    assert.ok(pruned.bytes.byteLength > 0);

    const queried = await customPruner.queryParquetRows({
      bytes: pruned.bytes,
      compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
      limit: 10,
      offset: 0,
    });
    assert.equal(queried.totalCount, 2);
    assert.deepEqual(
      queried.rows.map((r) => r.label),
      ['alpha', 'beta'],
    );

    const missingPruner = createDuckDbNodeSlicePruner({
      distDir: path.join(repoRoot, 'nonexistent-duckdb-dist'),
    });
    await assert.rejects(
      () =>
        missingPruner.pruneParquetBuffer({
          bytes: parquetBytes,
          compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
        }),
    );

    const defaultPruner = createDuckDbNodeSlicePruner();
    const defaultQueried = await defaultPruner.queryParquetRows({
      bytes: parquetBytes,
      compiledWhere: { allowed: true, sql: 'dept_id = $1', params: ['dept_b'] },
      limit: 10,
      offset: 0,
    });
    assert.equal(defaultQueried.totalCount, 1);
    assert.equal(defaultQueried.rows[0]?.label, 'gamma');
  });

  test('restoreVercelRequestUrl restores __path and preserves signed slice & auth query params', () => {
    assert.equal(
      restoreVercelRequestUrl(
        '/api/index?__path=/slices/demo/v1/main.parquet&exp=123&ep=1&ph=abc&sig=xyz',
      ),
      '/slices/demo/v1/main.parquet?exp=123&ep=1&ph=abc&sig=xyz',
    );

    assert.equal(
      restoreVercelRequestUrl('/api/index?__path=/api/auth/guest/login&returnTo=%2Fprojects'),
      '/api/auth/guest/login?returnTo=%2Fprojects',
    );

    assert.equal(
      restoreVercelRequestUrl('/api/index?__path=healthz'),
      '/healthz',
    );

    assert.equal(
      restoreVercelRequestUrl('/api/index?__path=/api/datasets/manifest?format=parquet&ep=2'),
      '/api/datasets/manifest?format=parquet&ep=2',
    );

    assert.equal(
      restoreVercelRequestUrl('/api/index?__path=/api/auth/providers%3Ffoo%3D1&bar=2'),
      '/api/auth/providers%3Ffoo=1?bar=2',
    );
    assert.equal(
      restoreVercelRequestUrl('/api/index?__path=//evil.example/api/healthz'),
      '/evil.example/api/healthz',
    );

    assert.equal(
      restoreVercelRequestUrl('/api/datasets/manifest?format=parquet'),
      '/api/datasets/manifest?format=parquet',
    );

    assert.equal(restoreVercelRequestUrl(undefined), '/');
  });

  test('createVercelHandler fails closed on mock login in production and fails fast when VERCEL=1 lacks duckdb assets', async () => {
    const prodSecret = 'cbi26-vercel-prod-secret-0123456789abcdef012345';
    const handler = createVercelHandler({
      env: {
        NODE_ENV: 'production',
        AUTH_ALLOW_GUEST: 'true',
        AUTH_SESSION_SECRET: prodSecret,
        AUTH_ALLOWED_ORIGINS: 'https://demo.vercel.app',
      },
    });
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const providersRes = await fetch(`${baseUrl}/api/index?__path=/api/auth/providers`);
      assert.equal(providersRes.status, 200);
      const providersBody = (await providersRes.json()) as {
        supportsMockLogin: boolean;
        guestEnabled: boolean;
        mockPersonas?: unknown[];
      };
      assert.equal(providersBody.supportsMockLogin, false);
      assert.equal(providersBody.guestEnabled, false);
      assert.equal(providersBody.mockPersonas, undefined);

      const mockLoginRes = await fetch(`${baseUrl}/api/index?__path=/api/auth/mock/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://demo.vercel.app',
        },
        body: JSON.stringify({ personaId: 'synth-admin' }),
      });
      assert.equal(mockLoginRes.status, 403);
      assert.equal(((await mockLoginRes.json()) as { code: string }).code, 'MOCK_LOGIN_DISABLED');

      const guestLoginRes = await fetch(`${baseUrl}/api/index?__path=/api/auth/guest/login`, {
        method: 'POST',
        headers: { origin: 'https://demo.vercel.app' },
      });
      assert.equal(guestLoginRes.status, 403);
      assert.equal(((await guestLoginRes.json()) as { code: string }).code, 'FORBIDDEN');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    assert.throws(
      () =>
        createVercelHandler({
          env: {
            VERCEL: '1',
            NODE_ENV: 'production',
            AUTH_ALLOW_GUEST: 'true',
            AUTH_SESSION_SECRET: prodSecret,
          },
          duckdbDistDir: '',
        }),
      /Bundled DuckDB WASM Node assets/,
    );
  });
});
