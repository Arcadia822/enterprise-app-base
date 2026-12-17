import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { LakeReleaseVersionRecord } from '@local-bi/contracts';
import {
  ControlPlaneReleasePointerAdapter,
  ImmutableVersionConflictError,
  InMemoryControlPlaneStore,
  loadControlPlaneMigrations,
  PostgresControlPlaneStore,
  ReleasePointerConflictError,
  runControlPlaneMigrations,
  type PgPoolLike,
  type PgQueryResult,
  type PgSqlExecutor,
} from '../src/control-plane/index.ts';
import {
  InMemoryObjectStorageAdapter,
  type ObjectStorageAdapter,
} from '../src/lake/object-storage.ts';
import {
  FileReleasePointerStore,
  ManifestIntegrityError,
  verifyReleaseVersionIntegrity,
  type ReleaseManifestRecord,
} from '../src/lake/release-pointer.ts';

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

interface ReleasePgState {
  schemaMigrations: Map<string, string>;
  releasePointers: Map<string, Record<string, unknown>>;
  lakeVersions: Map<string, Record<string, unknown>>;
  releasePointerHistory: Record<string, unknown>[];
  nextHistoryId: number;
}

function cloneReleasePgState(state: ReleasePgState): ReleasePgState {
  return {
    schemaMigrations: new Map(state.schemaMigrations),
    releasePointers: new Map(
      Array.from(state.releasePointers.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    lakeVersions: new Map(
      Array.from(state.lakeVersions.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    releasePointerHistory: structuredClone(state.releasePointerHistory),
    nextHistoryId: state.nextHistoryId,
  };
}

class ReleasePointerPgMock implements PgPoolLike {
  private state: ReleasePgState = {
    schemaMigrations: new Map(),
    releasePointers: new Map(),
    lakeVersions: new Map(),
    releasePointerHistory: [],
    nextHistoryId: 1,
  };
  private clockSeq = 1;
  readonly recordedQueries: Array<{ readonly sql: string; readonly params: readonly unknown[] }> = [];

  private nextIso(): string {
    const iso = new Date(Date.UTC(2026, 11, 10, 10, 0, 0) + this.clockSeq * 1000).toISOString();
    this.clockSeq += 1;
    return iso;
  }

  async query<Row = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    return this.exec<Row>(this.state, sql, params);
  }

  async withTransaction<T>(fn: (tx: PgSqlExecutor) => Promise<T>): Promise<T> {
    const working = cloneReleasePgState(this.state);
    const tx: PgSqlExecutor = {
      query: async <Row = Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ) => this.exec<Row>(working, sql, params),
    };
    const res = await fn(tx);
    this.state = working;
    return res;
  }

  private async exec<Row>(
    state: ReleasePgState,
    sql: string,
    params: readonly unknown[],
  ): Promise<PgQueryResult<Row>> {
    this.recordedQueries.push({ sql, params: [...params] });
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (
      norm === 'CREATE SCHEMA IF NOT EXISTS control;' ||
      norm.startsWith('CREATE TABLE IF NOT EXISTS control.schema_migrations') ||
      norm.includes('CREATE SCHEMA IF NOT EXISTS') ||
      norm.includes('CREATE TABLE IF NOT EXISTS') ||
      norm.includes('CREATE ROLE bi_readonly') ||
      norm.includes('ALTER TABLE control.data_release_pointer') ||
      norm.includes('ALTER TABLE auth.org_department')
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (norm.startsWith('SELECT version, checksum FROM control.schema_migrations')) {
      const rows = Array.from(state.schemaMigrations.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([version, checksum]) => ({ version, checksum }));
      return { rows: rows as unknown as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('INSERT INTO control.schema_migrations')) {
      const version = String(params[0]);
      if (!state.schemaMigrations.has(version)) {
        state.schemaMigrations.set(version, String(params[1]));
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes('FROM control.data_release_pointer WHERE domain_id = $1')) {
      const found = state.releasePointers.get(String(params[0]));
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.startsWith('INSERT INTO control.data_release_pointer (')) {
      const domainId = String(params[0]);
      const isPromote = norm.includes('VALUES ($1, $2, $3, $4, $5, now()');
      const row = isPromote
        ? {
            domain_id: domainId,
            active_version: params[1],
            previous_version: params[2],
            manifest_path: params[3],
            switched_by: params[4],
            switched_at: this.nextIso(),
            manifest_sha256: params[5],
            storage_backend: params[6],
            storage_bucket: params[7],
            storage_prefix: params[8],
            is_synthetic: Boolean(params[9]),
            source_mode: params[10],
            pointer_revision: Number(params[11]),
            batch_id: params[12],
          }
        : {
            domain_id: domainId,
            active_version: params[1],
            previous_version: params[2],
            manifest_path: params[3],
            switched_by: params[4],
            switched_at: String(params[5]),
            manifest_sha256: params[6] ?? null,
            storage_backend: params[7] ?? 'local',
            storage_bucket: params[8] ?? null,
            storage_prefix: params[9] ?? '',
            is_synthetic: Boolean(params[10] ?? true),
            source_mode: params[11] ?? 'local-synthetic',
            pointer_revision: Number(params[12] ?? 0),
            batch_id: params[13] ?? null,
          };
      state.releasePointers.set(domainId, row);
      return { rows: norm.includes('RETURNING') ? ([structuredClone(row)] as Row[]) : [], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE control.data_release_pointer')) {
      const domainId = String(params[0]);
      if (!state.releasePointers.has(domainId)) {
        return { rows: [], rowCount: 0 };
      }
      const row = {
        domain_id: domainId,
        active_version: params[1],
        previous_version: params[2],
        manifest_path: params[3],
        switched_by: params[4],
        switched_at: this.nextIso(),
        manifest_sha256: params[5],
        storage_backend: params[6],
        storage_bucket: params[7],
        storage_prefix: params[8],
        is_synthetic: Boolean(params[9]),
        source_mode: params[10],
        pointer_revision: Number(params[11]),
        batch_id: null,
      };
      state.releasePointers.set(domainId, row);
      return { rows: [structuredClone(row)] as Row[], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO control.lake_release_version')) {
      const key = `${params[0]}\u0000${params[1]}`;
      if (state.lakeVersions.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      state.lakeVersions.set(key, {
        domain_id: params[0],
        data_version: params[1],
        manifest_path: params[2],
        manifest_sha256: params[3],
        artifact_count: Number(params[4]),
        total_byte_size: Number(params[5]),
        storage_backend: params[6],
        storage_bucket: params[7],
        storage_prefix: params[8],
        is_synthetic: Boolean(params[9]),
        source_mode: params[10],
        manifest_json: params[11],
        published_by: params[12],
        published_at: params[13],
        verified_at: params[14],
      });
      return { rows: [{ domain_id: params[0] }] as Row[], rowCount: 1 };
    }

    if (norm.includes('FROM control.lake_release_version WHERE domain_id = $1 AND data_version = $2')) {
      const found = state.lakeVersions.get(`${params[0]}\u0000${params[1]}`);
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.includes('FROM control.lake_release_version WHERE domain_id = $1')) {
      let rows = Array.from(state.lakeVersions.values()).filter((v) => v.domain_id === params[0]);
      rows.sort(
        (a, b) =>
          String(b.published_at).localeCompare(String(a.published_at)) ||
          String(b.data_version).localeCompare(String(a.data_version)),
      );
      if (norm.includes('LIMIT $2')) {
        rows = rows.slice(0, Number(params[1]));
      }
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('INSERT INTO control.data_release_pointer_history')) {
      const action = norm.includes("'ROLLBACK'")
        ? 'ROLLBACK'
        : norm.includes("'BOOTSTRAP'")
          ? 'BOOTSTRAP'
          : 'PROMOTE';
      state.releasePointerHistory.push({
        history_id: state.nextHistoryId++,
        domain_id: params[0],
        action,
        from_version: params[1],
        to_version: params[2],
        manifest_path: params[3],
        manifest_sha256: params[4],
        pointer_revision: Number(params[5]),
        switched_by: params[6],
        reason: params[7],
        switched_at: params[8],
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM control.data_release_pointer_history WHERE domain_id = $1')) {
      let rows = state.releasePointerHistory.filter((h) => h.domain_id === params[0]);
      rows.sort(
        (a, b) =>
          String(b.switched_at).localeCompare(String(a.switched_at)) ||
          Number(b.history_id) - Number(a.history_id),
      );
      if (norm.includes('LIMIT $2')) {
        rows = rows.slice(0, Number(params[1]));
      }
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    throw new Error(`ReleasePointerPgMock unhandled SQL: ${norm}`);
  }
}

async function seedStorageVersion(
  storage: ObjectStorageAdapter,
  domainId: string,
  dataVersion: string,
  options: { readonly isSynthetic?: boolean; readonly corruptParquet?: boolean } = {},
): Promise<{ readonly manifest: ReleaseManifestRecord; readonly manifestSha256: string }> {
  const parquetBytes = options.corruptParquet
    ? Buffer.from('BAD1not-parquetBAD1', 'ascii')
    : Buffer.from('PAR1fake-parquet-payloadPAR1', 'ascii');
  const jsonBytes = Buffer.from(JSON.stringify([{ id: 1, metric: 42 }]), 'utf8');

  const pqKey = `${domainId}/lake/v=${dataVersion}/ads/summary.parquet`;
  const jsonKey = `${domainId}/lake/v=${dataVersion}/ads/summary.json`;
  await storage.putObject(pqKey, parquetBytes, { contentType: 'application/vnd.apache.parquet' });
  await storage.putObject(jsonKey, jsonBytes, { contentType: 'application/json; charset=utf-8' });

  const manifest: ReleaseManifestRecord = {
    domainId,
    dataVersion,
    generatedAt: '2026-12-10T10:00:00.000Z',
    isSynthetic: options.isSynthetic ?? true,
    sourceMode: options.isSynthetic === false ? 'feishu-bitable' : 'local-synthetic',
    storageBackend: storage.backendName,
    artifacts: [
      {
        name: 'summary',
        path: 'ads/summary.parquet',
        rowCount: 1,
        byteSize: parquetBytes.length,
        sha256: sha256Hex(parquetBytes),
        format: 'parquet',
        alternates: {
          json: {
            path: 'ads/summary.json',
            byteSize: jsonBytes.length,
            sha256: sha256Hex(jsonBytes),
          },
        },
      },
    ],
  };

  const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
  await storage.putObject(`${domainId}/lake/v=${dataVersion}/release-manifest.json`, manifestBuf, {
    contentType: 'application/json; charset=utf-8',
  });
  return { manifest, manifestSha256: sha256Hex(manifestBuf) };
}

describe('@local-bi/platform-core CBI-7 Release Pointer & History', () => {
  test('0005_lake_release_history.sql is idempotent and defines immutable version & pointer-history DDL', async () => {
    const migrations = loadControlPlaneMigrations();
    const m0005 = migrations.find((m) => m.fileName === '0005_lake_release_history.sql');
    assert.ok(m0005, 'Expected 0005_lake_release_history.sql');
    assert.match(m0005.sql, /ALTER TABLE control\.data_release_pointer/);
    assert.match(m0005.sql, /ADD COLUMN IF NOT EXISTS pointer_revision BIGINT NOT NULL DEFAULT 1/);
    assert.match(m0005.sql, /CREATE TABLE IF NOT EXISTS control\.lake_release_version/);
    assert.match(m0005.sql, /CREATE TABLE IF NOT EXISTS control\.data_release_pointer_history/);
    assert.match(
      m0005.sql,
      /REVOKE UPDATE, DELETE, TRUNCATE ON control\.lake_release_version, control\.data_release_pointer_history FROM bi_readonly, etl_writer;/,
    );

    const pool = new ReleasePointerPgMock();
    const first = await runControlPlaneMigrations(pool, migrations);
    assert.equal(first.applied.includes('0005_lake_release_history'), true);
    const second = await runControlPlaneMigrations(pool, migrations);
    assert.equal(second.skipped.includes('0005_lake_release_history'), true);
  });

  test('PBT (seed 0xcbi70001): InMemory vs Postgres release-pointer state-machine parity across 160 random transitions', async () => {
    const rng = createPrng(0xc7170001);
    let clockMs = Date.UTC(2026, 11, 10, 10, 0, 0);
    const memStore = new InMemoryControlPlaneStore({
      nowMs: () => {
        clockMs += 1000;
        return clockMs;
      },
    });
    const pool = new ReleasePointerPgMock();
    await runControlPlaneMigrations(pool);
    const pgStore = new PostgresControlPlaneStore(pool);

    const domainId = 'sample-domain';
    const registeredVersions: string[] = [];
    const expectedManifestHashes = new Map<string, string>();
    let expectedRevision = 0;
    let expectedActive: string | null = null;
    let expectedPrevious: string | null = null;
    let expectedHistoryCount = 0;

    for (let step = 0; step < 160; step += 1) {
      const roll = rng();

      if (registeredVersions.length === 0 || roll < 0.32) {
        const ver = `2026-12-10-${String(step).padStart(3, '0')}`;
        const manifestSha = sha256Hex(`manifest-${ver}`);
        const record: LakeReleaseVersionRecord = {
          domainId,
          dataVersion: ver,
          manifestPath: `lake/v=${ver}/release-manifest.json`,
          manifestSha256: manifestSha,
          artifactCount: 2,
          totalByteSize: 1024 + step,
          storageBackend: step % 2 === 0 ? 'oss' : 'local',
          storageBucket: step % 2 === 0 ? 'lake-bucket' : null,
          storagePrefix: step % 2 === 0 ? 'prod' : '',
          isSynthetic: step % 3 !== 0,
          sourceMode: step % 3 !== 0 ? 'local-synthetic' : 'feishu-bitable',
          manifestJson: { domainId, dataVersion: ver },
          publishedBy: 'etl-job',
          publishedAt: new Date(Date.UTC(2026, 11, 10, 9, 0, 0) + step * 1000).toISOString(),
          verifiedAt: new Date(Date.UTC(2026, 11, 10, 9, 0, 0) + step * 1000).toISOString(),
        };

        await memStore.registerLakeReleaseVersion(record);
        await pgStore.registerLakeReleaseVersion(record);
        registeredVersions.push(ver);
        expectedManifestHashes.set(ver, manifestSha);

        const tamperedRecord: LakeReleaseVersionRecord = {
          ...record,
          manifestSha256: sha256Hex(`tampered-${ver}`),
          totalByteSize: 999999,
        };
        await assert.rejects(
          () => memStore.registerLakeReleaseVersion(tamperedRecord),
          ImmutableVersionConflictError,
        );
        await assert.rejects(
          () => pgStore.registerLakeReleaseVersion(tamperedRecord),
          ImmutableVersionConflictError,
        );
      } else if (roll < 0.7) {
        const target = registeredVersions[Math.floor(rng() * registeredVersions.length)]!;
        const memPtr = await memStore.promoteReleasePointer({
          domainId,
          targetVersion: target,
          manifestPath: `lake/v=${target}/release-manifest.json`,
          manifestSha256: expectedManifestHashes.get(target)!,
          switchedBy: 'pipeline-cli',
          reason: `promote-${step}`,
          expectedRevision,
        });
        const pgPtr = await pgStore.promoteReleasePointer({
          domainId,
          targetVersion: target,
          manifestPath: `lake/v=${target}/release-manifest.json`,
          manifestSha256: expectedManifestHashes.get(target)!,
          switchedBy: 'pipeline-cli',
          reason: `promote-${step}`,
          expectedRevision,
        });

        expectedPrevious = expectedActive === target ? expectedPrevious : expectedActive;
        expectedActive = target;
        expectedRevision += 1;
        expectedHistoryCount += 1;

        assert.equal(memPtr.activeVersion, expectedActive);
        assert.equal(pgPtr.activeVersion, expectedActive);
        assert.equal(memPtr.previousVersion, expectedPrevious);
        assert.equal(pgPtr.previousVersion, expectedPrevious);
        assert.equal(memPtr.pointerRevision, expectedRevision);
        assert.equal(pgPtr.pointerRevision, expectedRevision);
        assert.equal(memPtr.manifestSha256, expectedManifestHashes.get(target));
        assert.equal(pgPtr.manifestSha256, expectedManifestHashes.get(target));
      } else if (roll < 0.9 && expectedActive !== null && expectedPrevious !== null) {
        const explicitTarget =
          rng() < 0.4
            ? registeredVersions[Math.floor(rng() * registeredVersions.length)]!
            : undefined;
        const resolvedTarget: string = explicitTarget ?? expectedPrevious;

        const memPtr = await memStore.rollbackReleasePointer({
          domainId,
          targetVersion: explicitTarget,
          switchedBy: 'u-admin',
          reason: `rollback-${step}`,
          expectedRevision,
          requireRegisteredVersion: true,
        });
        const pgPtr = await pgStore.rollbackReleasePointer({
          domainId,
          targetVersion: explicitTarget,
          switchedBy: 'u-admin',
          reason: `rollback-${step}`,
          expectedRevision,
          requireRegisteredVersion: true,
        });

        expectedPrevious = expectedActive;
        expectedActive = resolvedTarget;
        expectedRevision += 1;
        expectedHistoryCount += 1;

        assert.equal(memPtr.activeVersion, expectedActive);
        assert.equal(pgPtr.activeVersion, expectedActive);
        assert.equal(memPtr.previousVersion, expectedPrevious);
        assert.equal(pgPtr.previousVersion, expectedPrevious);
        assert.equal(memPtr.pointerRevision, expectedRevision);
        assert.equal(pgPtr.pointerRevision, expectedRevision);
      } else if (expectedActive !== null) {
        await assert.rejects(
          () =>
            memStore.promoteReleasePointer({
              domainId,
              targetVersion: expectedActive!,
              manifestPath: `lake/v=${expectedActive}/release-manifest.json`,
              switchedBy: 'stale-actor',
              expectedRevision: expectedRevision + 99,
            }),
          ReleasePointerConflictError,
        );
        await assert.rejects(
          () =>
            pgStore.promoteReleasePointer({
              domainId,
              targetVersion: expectedActive!,
              manifestPath: `lake/v=${expectedActive}/release-manifest.json`,
              switchedBy: 'stale-actor',
              expectedRevision: expectedRevision + 99,
            }),
          ReleasePointerConflictError,
        );
      }

      const [memCurrent, pgCurrent, memVersions, pgVersions, memHistory, pgHistory] =
        await Promise.all([
          memStore.getReleasePointer(domainId),
          pgStore.getReleasePointer(domainId),
          memStore.listLakeReleaseVersions(domainId),
          pgStore.listLakeReleaseVersions(domainId),
          memStore.listReleasePointerHistory(domainId),
          pgStore.listReleasePointerHistory(domainId),
        ]);

      assert.equal(memCurrent?.activeVersion ?? null, expectedActive);
      assert.equal(pgCurrent?.activeVersion ?? null, expectedActive);
      assert.equal(memCurrent?.previousVersion ?? null, expectedPrevious);
      assert.equal(pgCurrent?.previousVersion ?? null, expectedPrevious);
      assert.equal(memCurrent?.pointerRevision ?? 0, expectedRevision);
      assert.equal(pgCurrent?.pointerRevision ?? 0, expectedRevision);

      assert.equal(memVersions.length, registeredVersions.length);
      assert.equal(pgVersions.length, registeredVersions.length);
      assert.deepEqual(
        memVersions.map((v) => [v.dataVersion, v.manifestSha256]),
        pgVersions.map((v) => [v.dataVersion, v.manifestSha256]),
      );

      assert.equal(memHistory.length, expectedHistoryCount);
      assert.equal(pgHistory.length, expectedHistoryCount);
      assert.deepEqual(
        memHistory.map((h) => [h.action, h.fromVersion, h.toVersion, h.pointerRevision]),
        pgHistory.map((h) => [h.action, h.fromVersion, h.toVersion, h.pointerRevision]),
      );
    }

    const forUpdateQueries = pool.recordedQueries.filter(
      (q) => q.sql.includes('FROM control.data_release_pointer') && q.sql.includes('FOR UPDATE'),
    );
    assert.ok(forUpdateQueries.length >= 10);
  });

  test('ControlPlaneReleasePointerAdapter verifies SHA-256 and PAR1 magic before promote/rollback and performs fast atomic rollback', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'cbi7-adapter-'));
    try {
      const memStorage = new InMemoryObjectStorageAdapter({ bucket: 'lake-test' });
      const cpStore = new InMemoryControlPlaneStore();
      const fileStore = new FileReleasePointerStore(tempRoot);
      const adapter = new ControlPlaneReleasePointerAdapter(fileStore, cpStore, {
        objectStorage: memStorage,
      });

      const v1 = await seedStorageVersion(memStorage, 'dom-x', 'v1', { isSynthetic: true });
      const v2 = await seedStorageVersion(memStorage, 'dom-x', 'v2', { isSynthetic: false });
      const vBad = await seedStorageVersion(memStorage, 'dom-x', 'v-corrupt-pq', {
        corruptParquet: true,
      });

      await cpStore.registerLakeReleaseVersion({
        domainId: 'dom-x',
        dataVersion: 'v1',
        manifestPath: 'lake/v=v1/release-manifest.json',
        manifestSha256: v1.manifestSha256,
        artifactCount: 1,
        totalByteSize: 100,
        storageBackend: 'memory',
        storageBucket: 'lake-test',
        storagePrefix: '',
        isSynthetic: true,
        sourceMode: 'local-synthetic',
        manifestJson: v1.manifest as unknown as Record<string, unknown>,
        publishedBy: 'cli',
        publishedAt: '2026-12-10T10:00:00.000Z',
        verifiedAt: '2026-12-10T10:00:00.000Z',
      });
      await cpStore.registerLakeReleaseVersion({
        domainId: 'dom-x',
        dataVersion: 'v2',
        manifestPath: 'lake/v=v2/release-manifest.json',
        manifestSha256: v2.manifestSha256,
        artifactCount: 1,
        totalByteSize: 100,
        storageBackend: 'memory',
        storageBucket: 'lake-test',
        storagePrefix: '',
        isSynthetic: false,
        sourceMode: 'feishu-bitable',
        manifestJson: v2.manifest as unknown as Record<string, unknown>,
        publishedBy: 'cli',
        publishedAt: '2026-12-10T10:05:00.000Z',
        verifiedAt: '2026-12-10T10:05:00.000Z',
      });

      const p1 = await adapter.promotePointer({
        domainId: 'dom-x',
        targetVersion: 'v1',
        manifestPath: 'lake/v=v1/release-manifest.json',
        switchedBy: 'cli',
      });
      assert.equal(p1.activeVersion, 'v1');
      assert.equal(p1.isSynthetic, true);

      const p2 = await adapter.promotePointer({
        domainId: 'dom-x',
        targetVersion: 'v2',
        manifestPath: 'lake/v=v2/release-manifest.json',
        switchedBy: 'cli',
      });
      assert.equal(p2.activeVersion, 'v2');
      assert.equal(p2.previousVersion, 'v1');
      assert.equal(p2.isSynthetic, false);
      assert.equal(p2.sourceMode, 'feishu-bitable');

      await assert.rejects(
        () =>
          adapter.promotePointer({
            domainId: 'dom-x',
            targetVersion: 'v-corrupt-pq',
            manifestPath: 'lake/v=v-corrupt-pq/release-manifest.json',
            switchedBy: 'cli',
          }),
        ManifestIntegrityError,
      );
      assert.equal((await adapter.readPointerAsync('dom-x'))?.activeVersion, 'v2');

      await memStorage.putObject(
        'dom-x/lake/v=v-corrupt-pq/ads/summary.parquet',
        Buffer.from('PAR1tamperedPAR1', 'ascii'),
      );
      await assert.rejects(
        () => verifyReleaseVersionIntegrity(memStorage, 'dom-x', 'v-corrupt-pq'),
        ManifestIntegrityError,
      );

      await assert.rejects(
        () => adapter.rollbackPointer('dom-x', 'v-nonexistent', 'u-admin'),
        ManifestIntegrityError,
      );

      await assert.rejects(
        () =>
          adapter.rollbackPointer('dom-x', 'v-corrupt-pq', 'u-admin', {
            verifyBytes: true,
          }),
        ManifestIntegrityError,
      );

      const startedNs = process.hrtime.bigint();
      const rolled = await adapter.rollbackPointer('dom-x', undefined, 'u-admin', {
        reason: 'fast-rollback-test',
        verifyBytes: true,
      });
      const elapsedMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;
      assert.ok(elapsedMs <= 1000, `Expected rollback <= 1000ms, got ${elapsedMs}ms`);
      assert.equal(rolled.activeVersion, 'v1');
      assert.equal(rolled.previousVersion, 'v2');
      assert.equal(rolled.pointerRevision, 3);

      const v2Slice = await adapter.readSliceObjectAsync('dom-x', 'v2', 'ads/summary.parquet');
      assert.equal(v2Slice.toString('ascii'), 'PAR1fake-parquet-payloadPAR1');

      const snapshot = await adapter.getStatusSnapshot('dom-x');
      assert.equal(snapshot.storageBackend, 'memory');
      assert.equal(snapshot.pointer?.activeVersion, 'v1');
      assert.equal(snapshot.versions.length, 2);
      assert.equal(snapshot.history.length, 3);
      assert.equal(snapshot.history[0]?.action, 'ROLLBACK');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('FileReleasePointerStore interoperates with _control/versions and _control/pointer-history registries', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi7-file-control-'));
    try {
      const domainId = 'sample-domain';
      mkdirSync(join(lakeRoot, domainId, 'lake', 'v=v1', 'ads'), { recursive: true });
      mkdirSync(join(lakeRoot, '_control', 'versions'), { recursive: true });
      mkdirSync(join(lakeRoot, '_control', 'pointer-history'), { recursive: true });

      const pqBytes = Buffer.from('PAR1diskPAR1', 'ascii');
      writeFileSync(join(lakeRoot, domainId, 'lake', 'v=v1', 'ads', 'summary.parquet'), pqBytes);
      writeFileSync(
        join(lakeRoot, domainId, 'lake', 'v=v1', 'release-manifest.json'),
        JSON.stringify({
          domainId,
          dataVersion: 'v1',
          generatedAt: '2026-12-10T10:00:00.000Z',
          isSynthetic: true,
          sourceMode: 'local-synthetic',
          artifacts: [
            {
              name: 'summary',
              path: 'ads/summary.parquet',
              rowCount: 1,
              byteSize: pqBytes.length,
              sha256: sha256Hex(pqBytes),
              format: 'parquet',
            },
          ],
        }),
      );
      writeFileSync(
        join(lakeRoot, domainId, 'current-pointer.json'),
        JSON.stringify({
          domainId,
          activeVersion: 'v1',
          previousVersion: null,
          switchedAt: '2026-12-10T10:00:00.000Z',
          manifestPath: 'lake/v=v1/release-manifest.json',
          pointerRevision: 1,
        }),
      );
      writeFileSync(
        join(lakeRoot, '_control', 'versions', `${domainId}.json`),
        JSON.stringify([
          {
            domain_id: domainId,
            data_version: 'v1',
            manifest_path: 'lake/v=v1/release-manifest.json',
            manifest_sha256: sha256Hex(
              readFileSync(join(lakeRoot, domainId, 'lake', 'v=v1', 'release-manifest.json')),
            ),
            artifact_count: 1,
            total_byte_size: pqBytes.length,
            storage_backend: 'local',
            storage_bucket: null,
            storage_prefix: '',
            is_synthetic: true,
            source_mode: 'local-synthetic',
            manifest_json: { dataVersion: 'v1' },
            published_by: 'cli',
            published_at: '2026-12-10T10:00:00.000Z',
            verified_at: '2026-12-10T10:00:00.000Z',
          },
        ]),
      );
      writeFileSync(
        join(lakeRoot, '_control', 'pointer-history', `${domainId}.json`),
        JSON.stringify([
          {
            history_id: 1,
            domain_id: domainId,
            action: 'PROMOTE',
            from_version: null,
            to_version: 'v1',
            manifest_path: 'lake/v=v1/release-manifest.json',
            manifest_sha256: 'abc',
            pointer_revision: 1,
            switched_by: 'cli',
            reason: 'initial',
            switched_at: '2026-12-10T10:00:00.000Z',
          },
        ]),
      );

      const fileStore = new FileReleasePointerStore(lakeRoot);
      const cpStore = new InMemoryControlPlaneStore();
      const adapter = new ControlPlaneReleasePointerAdapter(fileStore, cpStore);

      const status = await adapter.getStatusSnapshot(domainId);
      assert.equal(status.pointer?.activeVersion, 'v1');
      assert.equal(status.versions.length, 1);
      assert.equal(status.versions[0]?.dataVersion, 'v1');
      assert.equal(status.history.length, 1);
      assert.equal(status.history[0]?.action, 'PROMOTE');

      const verified = await adapter.verifyVersionIntegrity(domainId, 'v1');
      assert.equal(verified.verifiedArtifacts, 1);
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
