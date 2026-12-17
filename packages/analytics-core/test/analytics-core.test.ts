import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { DatasetManifestResponse } from '@local-bi/contracts';
import {
  HeartbeatGuard,
  QueryCoordinator,
  parseSearchQuery,
  planSliceLoadWaves,
} from '../src/index.ts';

describe('@local-bi/analytics-core', () => {
  test('parseSearchQuery parses aliases, include terms, and exclusions', () => {
    const parsed = parseSearchQuery('部门:华东 合同 -作废 alpha', {
      部门: 'dept_name',
    });

    assert.deepEqual(parsed.fieldFilters, [{ column: 'dept_name', value: '华东' }]);
    assert.deepEqual(parsed.includeTerms, ['合同', 'alpha']);
    assert.deepEqual(parsed.excludeTerms, ['作废']);
  });

  test('planSliceLoadWaves splits slices dynamically by wave', () => {
    const manifest: DatasetManifestResponse = {
      domainId: 'demo',
      dataVersion: '2026-12-10-01',
      permHash: 'abc123',
      generatedAt: '2026-12-10T12:00:00Z',
      slices: [
        {
          name: 'summary_cube',
          wave: 1,
          rowCount: 10,
          byteSize: 1024,
          sha256: 'sha1',
          url: '/slices/a.parquet',
          format: 'parquet',
        },
        {
          name: 'row_detail',
          wave: 2,
          rowCount: 100,
          byteSize: 4096,
          sha256: 'sha2',
          url: '/slices/b.parquet',
          format: 'parquet',
        },
      ],
    };

    const waves = planSliceLoadWaves(manifest);
    assert.deepEqual(
      waves.wave1.map((s) => s.name),
      ['summary_cube'],
    );
    assert.deepEqual(
      waves.wave2.map((s) => s.name),
      ['row_detail'],
    );
  });

  test('HeartbeatGuard triggers purge on PURGE_LOCAL_CACHE and epoch drift', async () => {
    let purgeCalls = 0;
    const guard = new HeartbeatGuard(() => {
      purgeCalls += 1;
    });

    const first = await guard.evaluate({
      ok: true,
      status: 'active',
      dataVersion: 'v1',
      permHash: 'p1',
      securityEpoch: 1,
    });
    assert.equal(first, 'ok');
    assert.equal(purgeCalls, 0);

    const epochDrift = await guard.evaluate({
      ok: true,
      status: 'active',
      dataVersion: 'v1',
      permHash: 'p1',
      securityEpoch: 2,
    });
    assert.equal(epochDrift, 'purged');
    assert.equal(purgeCalls, 1);

    const forced = await guard.evaluate({
      ok: false,
      status: 'revoked',
      dataVersion: 'v1',
      permHash: 'p1',
      securityEpoch: 2,
      action: 'PURGE_LOCAL_CACHE',
    });
    assert.equal(forced, 'purged');
    assert.equal(purgeCalls, 2);
  });

  test('HeartbeatGuard seeded with initial (securityEpoch, permHash) detects drift on the very first heartbeat', async () => {
    let epochDriftPurges = 0;
    const epochSeededGuard = new HeartbeatGuard(
      () => {
        epochDriftPurges += 1;
      },
      { securityEpoch: 5, permHash: 'perm-a' },
    );

    assert.equal(
      await epochSeededGuard.evaluate({
        ok: true,
        status: 'active',
        dataVersion: 'v1',
        permHash: 'perm-a',
        securityEpoch: 5,
      }),
      'ok',
    );
    assert.equal(epochDriftPurges, 0);

    let firstEpochPurges = 0;
    const staleEpochGuard = new HeartbeatGuard(
      () => {
        firstEpochPurges += 1;
      },
      { securityEpoch: 5, permHash: 'perm-a' },
    );
    assert.equal(
      await staleEpochGuard.evaluate({
        ok: true,
        status: 'active',
        dataVersion: 'v1',
        permHash: 'perm-a',
        securityEpoch: 6,
      }),
      'purged',
    );
    assert.equal(firstEpochPurges, 1);

    let firstPermPurges = 0;
    const stalePermGuard = new HeartbeatGuard(
      () => {
        firstPermPurges += 1;
      },
      { securityEpoch: 5, permHash: 'perm-a' },
    );
    assert.equal(
      await stalePermGuard.evaluate({
        ok: true,
        status: 'active',
        dataVersion: 'v1',
        permHash: 'perm-b',
        securityEpoch: 5,
      }),
      'purged',
    );
    assert.equal(firstPermPurges, 1);
  });

  test('HeartbeatGuard handles boundary initial seeds (0, NaN, empty string, null, undefined)', async () => {
    const purges: string[] = [];

    const zeroEpochGuard = new HeartbeatGuard(
      () => {
        purges.push('zero-epoch');
      },
      { securityEpoch: 0, permHash: '' },
    );
    assert.equal(
      await zeroEpochGuard.evaluate({
        ok: true,
        status: 'active',
        dataVersion: 'v1',
        permHash: '',
        securityEpoch: 0,
      }),
      'ok',
    );
    assert.equal(
      await zeroEpochGuard.evaluate({
        ok: true,
        status: 'active',
        dataVersion: 'v1',
        permHash: 'ph-1',
        securityEpoch: 0,
      }),
      'purged',
    );

    const nanEpochGuard = new HeartbeatGuard(
      () => {
        purges.push('nan-epoch');
      },
      { securityEpoch: Number.NaN, permHash: undefined },
    );
    assert.equal(
      await nanEpochGuard.evaluate({
        ok: true,
        status: 'active',
        dataVersion: 'v1',
        permHash: 'ph-init',
        securityEpoch: 42,
      }),
      'ok',
    );
    assert.equal(
      await nanEpochGuard.evaluate({
        ok: true,
        status: 'active',
        dataVersion: 'v1',
        permHash: 'ph-init',
        securityEpoch: 43,
      }),
      'purged',
    );

    assert.deepEqual(purges, ['zero-epoch', 'nan-epoch']);
  });

  test('HeartbeatGuard property test: independent session-baseline specification oracle across boundary and randomized sequences', async () => {
    let state = 0x51a7c0de;
    const nextInt = (maxExclusive: number): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % maxExclusive;
    };

    const statuses = ['active', 'revoked', 'epoch_mismatch'] as const;
    const permHashes = ['', 'ph-alpha', 'ph-beta', 'ph-gamma'] as const;
    const seedEpochChoices: ReadonlyArray<number | null | undefined> = [
      undefined,
      null,
      Number.NaN,
      0,
      1,
      2,
      3,
    ];
    const seedPermChoices: ReadonlyArray<string | null | undefined> = [
      undefined,
      null,
      '',
      'ph-alpha',
      'ph-beta',
    ];

    for (let trial = 0; trial < 60; trial += 1) {
      const seedEpoch = seedEpochChoices[nextInt(seedEpochChoices.length)];
      const seedPerm = seedPermChoices[nextInt(seedPermChoices.length)];

      let specEpoch: number | undefined =
        typeof seedEpoch === 'number' && Number.isFinite(seedEpoch) ? seedEpoch : undefined;
      let specPerm: string | undefined = typeof seedPerm === 'string' ? seedPerm : undefined;
      let actualPurgeCount = 0;
      let expectedPurgeCount = 0;

      const guard = new HeartbeatGuard(
        () => {
          actualPurgeCount += 1;
        },
        seedEpoch === undefined && seedPerm === undefined
          ? undefined
          : { securityEpoch: seedEpoch, permHash: seedPerm },
      );

      for (let step = 0; step < 12; step += 1) {
        const ok = nextInt(5) !== 0;
        const status = statuses[nextInt(statuses.length)]!;
        const securityEpoch = nextInt(4);
        const permHash = permHashes[nextInt(permHashes.length)]!;
        const action = nextInt(5) === 0 ? ('PURGE_LOCAL_CACHE' as const) : undefined;

        const effectiveEpoch = specEpoch ?? securityEpoch;
        const effectivePerm = specPerm ?? permHash;
        const serverHealthy = ok && status === 'active' && action === undefined;
        const baselineConsistent =
          securityEpoch === effectiveEpoch && permHash === effectivePerm;
        const expectedOutcome = serverHealthy && baselineConsistent ? 'ok' : 'purged';

        const actual = await guard.evaluate({
          ok,
          status,
          dataVersion: 'v1',
          permHash,
          securityEpoch,
          ...(action ? { action } : {}),
        });

        if (expectedOutcome === 'purged') {
          expectedPurgeCount += 1;
        }
        specEpoch = securityEpoch;
        specPerm = permHash;

        assert.equal(actual, expectedOutcome);
        assert.equal(actualPurgeCount, expectedPurgeCount);
      }
    }
  });

  test('QueryCoordinator drops stale results and caches latest values', async () => {
    const coord = new QueryCoordinator<number>(2);
    let resolveSlow: ((v: number) => void) | undefined;
    const slowPromise = coord.run(
      'k1',
      () =>
        new Promise<number>((resolve) => {
          resolveSlow = resolve;
        }),
    );
    const fastResult = await coord.run('k2', async () => 42);
    resolveSlow?.(7);
    const slowResult = await slowPromise;

    assert.equal(fastResult.stale, false);
    assert.equal(fastResult.value, 42);
    assert.equal(slowResult.stale, true);
    assert.equal(slowResult.value, null);
  });

  test('HeartbeatGuard.syncPolicyRevision advances permHash without purging on policy hot-reload', async () => {
    let purgeCount = 0;
    const guard = new HeartbeatGuard(
      () => {
        purgeCount += 1;
      },
      { securityEpoch: 1, permHash: 'ph-rev1' },
    );

    guard.syncPolicyRevision('ph-rev2');
    const outcome = await guard.evaluate({
      ok: true,
      status: 'active',
      dataVersion: 'v1',
      permHash: 'ph-rev2',
      securityEpoch: 1,
      policyRevision: 2,
    });
    assert.equal(outcome, 'ok');
    assert.equal(purgeCount, 0);

    const purgeOutcome = await guard.evaluate({
      ok: true,
      status: 'active',
      dataVersion: 'v1',
      permHash: 'ph-rev3',
      securityEpoch: 1,
    });
    assert.equal(purgeOutcome, 'purged');
    assert.equal(purgeCount, 1);
  });
});
