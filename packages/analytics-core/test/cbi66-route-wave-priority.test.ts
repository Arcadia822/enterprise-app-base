import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import type { DatasetManifestResponse } from '@local-bi/contracts';
import {
  WaveSliceLoader,
  createTieredSliceCache,
  planSliceLoadWaves,
  type DuckDbWorkerEngine,
} from '../src/index.ts';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function createManifest(sliceBytesByName: Record<string, Uint8Array>): DatasetManifestResponse {
  return {
    domainId: 'acme',
    dataVersion: 'v20261215',
    permHash: 'ph-cbi66',
    generatedAt: '2026-12-15T00:00:00.000Z',
    slices: [
      {
        name: 'monthly_cube',
        wave: 1,
        rowCount: 10,
        byteSize: sliceBytesByName.monthly_cube!.byteLength,
        sha256: sha256Hex(sliceBytesByName.monthly_cube!),
        url: '/slices/monthly_cube.parquet',
        format: 'parquet',
      },
      {
        name: 'projects',
        wave: 1,
        rowCount: 20,
        byteSize: sliceBytesByName.projects!.byteLength,
        sha256: sha256Hex(sliceBytesByName.projects!),
        url: '/slices/projects.parquet',
        format: 'parquet',
      },
      {
        name: 'calendar_milestones',
        wave: 2,
        rowCount: 30,
        byteSize: sliceBytesByName.calendar_milestones!.byteLength,
        sha256: sha256Hex(sliceBytesByName.calendar_milestones!),
        url: '/slices/calendar_milestones.parquet',
        format: 'parquet',
      },
      {
        name: 'latest_day_detail',
        wave: 2,
        rowCount: 40,
        byteSize: sliceBytesByName.latest_day_detail!.byteLength,
        sha256: sha256Hex(sliceBytesByName.latest_day_detail!),
        url: '/slices/latest_day_detail.parquet',
        format: 'parquet',
      },
    ],
  };
}

function createStubEngine(): DuckDbWorkerEngine & { readonly registered: string[] } {
  const registered: string[] = [];
  let terminated = false;
  return {
    registered,
    init: async () => {},
    registerParquetSlice: async (name: string) => {
      registered.push(name);
    },
    query: async () => ({ rows: [], rowCount: 0, latencyMs: 0, columns: [] }),
    terminate: async () => {
      terminated = true;
    },
    isTerminated: () => terminated,
  } as unknown as DuckDbWorkerEngine & { readonly registered: string[] };
}

describe('CBI-66 route-prioritized wave loading, idle prewarm & manifest ETag/304', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  test('planSliceLoadWaves promotes priority slices to wave1 in order, orders wave2 core-first, and falls back when unmatched', () => {
    const enc = new TextEncoder();
    const manifest = createManifest({
      monthly_cube: enc.encode('mc'),
      projects: enc.encode('pr'),
      calendar_milestones: enc.encode('cm'),
      latest_day_detail: enc.encode('ld'),
    });

    const defaultPlan = planSliceLoadWaves(manifest);
    assert.deepEqual(
      defaultPlan.wave1.map((s) => s.name),
      ['monthly_cube', 'projects'],
    );
    assert.deepEqual(
      defaultPlan.wave2.map((s) => s.name),
      ['calendar_milestones', 'latest_day_detail'],
    );

    const activitiesPlan = planSliceLoadWaves(manifest, {
      prioritySliceNames: ['calendar_milestones', 'latest_day_detail', 'calendar_milestones'],
    });
    assert.deepEqual(
      activitiesPlan.wave1.map((s) => s.name),
      ['calendar_milestones', 'latest_day_detail'],
    );
    assert.deepEqual(
      activitiesPlan.wave2.map((s) => s.name),
      ['monthly_cube', 'projects'],
    );

    const fallbackPlan = planSliceLoadWaves(manifest, {
      prioritySliceNames: ['nonexistent_slice'],
    });
    assert.deepEqual(
      fallbackPlan.wave1.map((s) => s.name),
      ['monthly_cube', 'projects'],
    );
  });

  test('WaveSliceLoader defers wave2 via requestIdleCallback, supports ensureSlices promotion, and honors manifest If-None-Match 304', async () => {
    const enc = new TextEncoder();
    const bytesMap: Record<string, Uint8Array> = {
      monthly_cube: enc.encode('PAR1-mc'),
      projects: enc.encode('PAR1-pr'),
      calendar_milestones: enc.encode('PAR1-cm'),
      latest_day_detail: enc.encode('PAR1-ld'),
    };
    const manifest = createManifest(bytesMap);

    const g = globalThis as Record<string, unknown>;
    const origRic = g.requestIdleCallback;
    const origCic = g.cancelIdleCallback;
    let nextIdleId = 1;
    const scheduledIdle = new Map<number, () => void>();
    const cancelledIdle: number[] = [];
    g.requestIdleCallback = (cb: () => void) => {
      const id = nextIdleId++;
      scheduledIdle.set(id, cb);
      return id;
    };
    g.cancelIdleCallback = (id: number) => {
      cancelledIdle.push(id);
      scheduledIdle.delete(id);
    };
    cleanups.push(() => {
      if (origRic === undefined) delete g.requestIdleCallback;
      else g.requestIdleCallback = origRic;
      if (origCic === undefined) delete g.cancelIdleCallback;
      else g.cancelIdleCallback = origCic;
    });

    const fetchedUrls: string[] = [];
    const manifestIfNoneMatch: Array<string | null> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.startsWith('/api/datasets/manifest')) {
        const hdrs = new Headers(init?.headers);
        const inm = hdrs.get('if-none-match');
        manifestIfNoneMatch.push(inm);
        if (inm === 'W/"manifest-v1"') {
          return new Response(null, { status: 304, headers: { etag: 'W/"manifest-v1"' } });
        }
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: 'W/"manifest-v1"' },
        });
      }
      const match = /\/slices\/([^/.]+)\.parquet/.exec(url);
      const bytes = match?.[1] ? bytesMap[match[1]] : undefined;
      if (!bytes) {
        return new Response('not found', { status: 404 });
      }
      return new Response(Buffer.from(bytes), { status: 200 });
    };

    const engine = createStubEngine();
    const cache = createTieredSliceCache({ preferredTier: 'memory' });
    const loader = new WaveSliceLoader({ engine, cache, fetchImpl });

    const w1Progress = await loader.loadManifestAndWaves({
      prioritySliceNames: ['calendar_milestones'],
      loadWave2InBackground: true,
      wave2DelayStrategy: 'idle',
    });

    assert.equal(w1Progress.phase, 'wave1_ready');
    assert.deepEqual(w1Progress.loadedSlices, ['calendar_milestones']);
    assert.equal(scheduledIdle.size, 1);
    assert.deepEqual(fetchedUrls, ['/api/datasets/manifest?format=parquet', '/slices/calendar_milestones.parquet']);

    await loader.ensureSlices(['projects']);
    assert.ok(loader.getProgress().loadedSlices.includes('projects'));

    for (const [id, cb] of Array.from(scheduledIdle.entries())) {
      scheduledIdle.delete(id);
      cb();
    }
    await loader.waitForWave2();
    assert.equal(loader.getProgress().phase, 'ready');
    assert.equal(loader.getProgress().loadedSlices.length, 4);

    await loader.loadManifestAndWaves({
      prioritySliceNames: ['monthly_cube'],
      loadWave2InBackground: true,
      wave2DelayStrategy: 'idle',
    });
    assert.deepEqual(manifestIfNoneMatch, [null, 'W/"manifest-v1"']);
    assert.equal(scheduledIdle.size, 1);

    await loader.abortAndPurge();
    assert.equal(scheduledIdle.size, 0);
    assert.equal(cancelledIdle.length, 1);
  });
});
