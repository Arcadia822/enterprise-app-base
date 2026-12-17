import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  AdminBatchAuditsResponse,
  AdminReleasePointerStatusResponse,
  ApiDomainExtension,
  ColumnWhitelist,
  EtlBatchAuditRecord,
} from '@local-bi/contracts';
import {
  ControlPlaneReleasePointerAdapter,
  createPlatformServer,
  FileReleasePointerStore,
  InMemoryControlPlaneStore,
  InMemoryObjectStorageAdapter,
  ManifestIntegrityError,
  resolveAuthConfigFromEnv,
} from '../src/index.ts';

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const DEMO_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const DEMO_EXTENSION: ApiDomainExtension = {
  domainId: 'sample-domain',
  slices: [
    {
      name: 'monthly_cube',
      lakeArtifact: 'ads/monthly_cube.json',
      wave: 1,
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_agg_cube',
      targetKind: 'ledger_row',
      orderBy: ['biz_month'],
    },
  ],
  columnWhitelists: DEMO_WHITELIST,
  drilldownConfig: {
    lakeGlob: 'dwd/active_rows.json',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'biz_date DESC',
  },
  mcpTools: [
    { name: 'query_sample_cube', description: 'Read sample cube', readOnly: true },
  ],
};

async function loginMock(baseUrl: string, persona: string): Promise<{ readonly accessToken: string }> {
  const loginRes = await fetch(
    `${baseUrl}/api/auth/mock/login?persona=${encodeURIComponent(persona)}&returnTo=/overview`,
    { redirect: 'manual' },
  );
  const cookies: string[] = [];
  const collectCookies = (res: Response) => {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const entry of raw) {
      const pair = entry.split(';')[0];
      if (pair) cookies.push(pair);
    }
  };
  collectCookies(loginRes);
  const cbLoc = loginRes.headers.get('location')!;
  const cbUrl = cbLoc.startsWith('http') ? cbLoc : `${baseUrl}${cbLoc}`;
  const cbRes = await fetch(cbUrl, {
    redirect: 'manual',
    headers: { cookie: cookies.join('; ') },
  });
  collectCookies(cbRes);
  const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
    method: 'POST',
    headers: { cookie: cookies.join('; '), origin: baseUrl },
  });
  assert.equal(refreshRes.status, 200);
  const refreshBody = (await refreshRes.json()) as { readonly accessToken: string };
  return { accessToken: refreshBody.accessToken };
}

function makeStructuredGateSummary(options: {
  readonly dataVersion: string;
  readonly gatesPassed: boolean;
  readonly retainedVersion?: string | null;
  readonly fallbackToRetained?: boolean;
}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    dataVersion: options.dataVersion,
    sourceMode: 'local-synthetic',
    isSynthetic: true,
    dryRun: false,
    gatesPassed: options.gatesPassed,
    blockedStage: options.gatesPassed ? null : 'post_transform',
    retainedVersion: options.retainedVersion ?? null,
    fallbackToRetained: options.fallbackToRetained ?? false,
    pointerAction: options.gatesPassed ? 'PROMOTED' : 'RETAINED',
    gates: [
      {
        gateName: 'gate3_row_drift',
        stage: 'pre_transform',
        severity: 'blocking',
        passed: options.gatesPassed,
        detail: options.gatesPassed ? 'Row drift within bounds' : 'Row drop exceeded threshold',
        metrics: { baselineMode: 'cold_start' },
        issues: [],
      },
    ],
    alertSummary: {
      total: options.gatesPassed ? 0 : 1,
      bySeverity: options.gatesPassed ? {} : { critical: 1 },
      events: [],
    },
  };
}

describe('CBI-8 Batch Audit File Store, Adapter & HTTP Endpoint', () => {
  test('FileReleasePointerStore.readBatchAudits handles missing files, normalization, sorting, limits, and symlink rejection', () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi8-file-audits-'));
    const outsideRoot = mkdtempSync(join(tmpdir(), 'cbi8-outside-'));
    try {
      const store = new FileReleasePointerStore(lakeRoot);

      assert.throws(() => store.getBatchAuditsPath('../escape'), ManifestIntegrityError);
      assert.throws(() => store.readBatchAudits(''), ManifestIntegrityError);
      assert.deepEqual(store.readBatchAudits('sample-domain'), []);
      assert.deepEqual(store.readBatchAudits('sample-domain', 0), []);
      assert.deepEqual(store.readBatchAudits('sample-domain', -5), []);
      assert.deepEqual(store.readBatchAudits('sample-domain', 1.5), []);

      const auditsDir = join(lakeRoot, '_control', 'batch-audits');
      mkdirSync(auditsDir, { recursive: true });

      const snakePayload = [
        {
          batch_id: 'batch-20261210-001',
          domain_id: 'sample-domain',
          status: 'PASSED',
          gate_summary: makeStructuredGateSummary({ dataVersion: 'v1', gatesPassed: true }),
          row_counts: { source_total: 10, 'dwd.active_rows': '8', bad_nan: 'not-a-number' },
          started_at: '2026-12-10T20:00:00+08:00',
          completed_at: '2026-12-10T20:00:02+08:00',
        },
        {
          batchId: 'batch-20261210-003',
          domainId: 'sample-domain',
          status: 'FAILED',
          gateSummary: makeStructuredGateSummary({
            dataVersion: 'v2',
            gatesPassed: false,
            retainedVersion: 'v1',
            fallbackToRetained: true,
          }),
          rowCounts: { source_total: 2 },
          startedAt: '2026-12-10T12:00:05Z',
          completedAt: null,
        },
        {
          batch_id: 'batch-20261210-002',
          domain_id: 'sample-domain',
          status: 'FAILED',
          gate_summary: makeStructuredGateSummary({
            dataVersion: 'v2-rc1',
            gatesPassed: false,
            retainedVersion: 'v1',
            fallbackToRetained: true,
          }),
          row_counts: { source_total: 2 },
          started_at: '2026-12-10T12:00:05Z',
          completed_at: '2026-12-10T12:00:06Z',
        },
      ];
      writeFileSync(store.getBatchAuditsPath('sample-domain'), JSON.stringify(snakePayload));

      const all = store.readBatchAudits('sample-domain');
      assert.equal(all.length, 3);
      assert.deepEqual(
        all.map((item) => item.batchId),
        ['batch-20261210-003', 'batch-20261210-002', 'batch-20261210-001'],
      );
      assert.equal(all[0]!.completedAt, null);
      assert.deepEqual(all[2]!.rowCounts, { source_total: 10, 'dwd.active_rows': 8 });

      const wrappedPath = store.getBatchAuditsPath('wrapped-domain');
      writeFileSync(wrappedPath, JSON.stringify({ audits: snakePayload }));
      const limited = store.readBatchAudits('wrapped-domain', 2);
      assert.equal(limited.length, 2);
      assert.deepEqual(
        limited.map((item) => item.batchId),
        ['batch-20261210-003', 'batch-20261210-002'],
      );

      const outsideFile = join(outsideRoot, 'outside.json');
      writeFileSync(outsideFile, '[]');
      symlinkSync(outsideFile, store.getBatchAuditsPath('symlinked-domain'));
      assert.throws(() => store.readBatchAudits('symlinked-domain'), ManifestIntegrityError);

      const escapeDir = join(outsideRoot, 'escape-dir');
      mkdirSync(escapeDir, { recursive: true });
      writeFileSync(join(escapeDir, 'dir-escape.json'), '[]');
      const linkedLake = mkdtempSync(join(tmpdir(), 'cbi8-linked-lake-'));
      try {
        mkdirSync(join(linkedLake, '_control'), { recursive: true });
        symlinkSync(escapeDir, join(linkedLake, '_control', 'batch-audits'));
        const escapeStore = new FileReleasePointerStore(linkedLake);
        assert.throws(() => escapeStore.readBatchAudits('dir-escape'), ManifestIntegrityError);
      } finally {
        rmSync(linkedLake, { recursive: true, force: true });
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  test('Property: deterministic ordering and limit invariant across randomized audit batches', () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi8-prop-audits-'));
    try {
      const store = new FileReleasePointerStore(lakeRoot);
      mkdirSync(join(lakeRoot, '_control', 'batch-audits'), { recursive: true });
      const prng = createPrng(20261210);
      const statuses: readonly EtlBatchAuditRecord['status'][] = [
        'RUNNING',
        'PASSED',
        'FAILED',
        'ROLLED_BACK',
      ];

      for (let trial = 0; trial < 15; trial += 1) {
        const count = 1 + Math.floor(prng() * 20);
        const rawRecords: Record<string, unknown>[] = [];
        for (let i = 0; i < count; i += 1) {
          const offsetSec = Math.floor(prng() * 10);
          const iso = new Date(Date.UTC(2026, 11, 10, 12, 0, offsetSec)).toISOString();
          const useSnake = prng() > 0.5;
          const batchId = `b-${String(i).padStart(2, '0')}-${Math.floor(prng() * 100)}`;
          const status = statuses[Math.floor(prng() * statuses.length)]!;
          if (useSnake) {
            rawRecords.push({
              batch_id: batchId,
              domain_id: 'prop-domain',
              status,
              gate_summary: { gatesPassed: status === 'PASSED' },
              row_counts: { source_total: Math.floor(prng() * 500) },
              started_at: iso,
              completed_at: iso,
            });
          } else {
            rawRecords.push({
              batchId,
              domainId: 'prop-domain',
              status,
              gateSummary: { gatesPassed: status === 'PASSED' },
              rowCounts: { source_total: Math.floor(prng() * 500) },
              startedAt: iso,
              completedAt: iso,
            });
          }
        }
        writeFileSync(store.getBatchAuditsPath('prop-domain'), JSON.stringify(rawRecords));

        const limit = 1 + Math.floor(prng() * 25);
        const result = store.readBatchAudits('prop-domain', limit);
        assert.equal(result.length, Math.min(limit, count));
        for (let i = 1; i < result.length; i += 1) {
          const prev = result[i - 1]!;
          const curr = result[i]!;
          const tPrev = Date.parse(prev.startedAt);
          const tCurr = Date.parse(curr.startedAt);
          assert.ok(tPrev >= tCurr, `Expected ${prev.startedAt} >= ${curr.startedAt}`);
          if (tPrev === tCurr) {
            assert.ok(
              prev.batchId.localeCompare(curr.batchId) >= 0,
              `Expected tie-break ${prev.batchId} >= ${curr.batchId}`,
            );
          }
        }
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('ControlPlaneReleasePointerAdapter prefers control-plane store, falls back to file store, and populates latestBatchAudit', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi8-adapter-audits-'));
    try {
      const fileStore = new FileReleasePointerStore(lakeRoot);
      const cpStore = new InMemoryControlPlaneStore();
      const adapter = new ControlPlaneReleasePointerAdapter(fileStore, cpStore);

      const emptySnap = await adapter.getStatusSnapshot('sample-domain');
      assert.equal(emptySnap.latestBatchAudit, null);

      mkdirSync(join(lakeRoot, '_control', 'batch-audits'), { recursive: true });
      writeFileSync(
        fileStore.getBatchAuditsPath('sample-domain'),
        JSON.stringify([
          {
            batch_id: 'file-batch-001',
            domain_id: 'sample-domain',
            status: 'FAILED',
            gate_summary: makeStructuredGateSummary({
              dataVersion: 'v2',
              gatesPassed: false,
              retainedVersion: 'v1',
              fallbackToRetained: true,
            }),
            row_counts: { source_total: 0 },
            started_at: '2026-12-10T20:05:00+08:00',
            completed_at: '2026-12-10T20:05:01+08:00',
          },
        ]),
      );

      const fallbackAudits = await adapter.readBatchAuditsAsync('sample-domain');
      assert.equal(fallbackAudits.length, 1);
      assert.equal(fallbackAudits[0]!.batchId, 'file-batch-001');
      assert.equal(fallbackAudits[0]!.status, 'FAILED');

      const fallbackSnap = await adapter.getStatusSnapshot('sample-domain');
      assert.equal(fallbackSnap.latestBatchAudit?.batchId, 'file-batch-001');

      await cpStore.upsertBatchAudit({
        batchId: 'cp-batch-002',
        domainId: 'sample-domain',
        status: 'PASSED',
        gateSummary: makeStructuredGateSummary({ dataVersion: 'v3', gatesPassed: true }),
        rowCounts: { source_total: 42 },
        startedAt: '2026-12-10T12:10:00.000Z',
        completedAt: '2026-12-10T12:10:01.000Z',
      });

      const cpAudits = await adapter.readBatchAuditsAsync('sample-domain');
      assert.equal(cpAudits.length, 1);
      assert.equal(cpAudits[0]!.batchId, 'cp-batch-002');
      const cpSnap = await adapter.getStatusSnapshot('sample-domain');
      assert.equal(cpSnap.latestBatchAudit?.batchId, 'cp-batch-002');
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('GET /api/control/batch-audits enforces admin RBAC, validates query params, computes retainedFallbackActive, and reads both file fallback and control-plane stores', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi8-server-audits-'));
    const storage = new InMemoryObjectStorageAdapter({ bucket: 'test-bucket', prefix: 'lakehouse' });
    const controlPlane = new InMemoryControlPlaneStore();

    mkdirSync(join(lakeRoot, '_control', 'batch-audits'), { recursive: true });
    const fileStore = new FileReleasePointerStore(lakeRoot);
    writeFileSync(
      fileStore.getBatchAuditsPath(DEMO_EXTENSION.domainId),
      JSON.stringify([
        {
          batch_id: 'batch-file-pass-001',
          domain_id: DEMO_EXTENSION.domainId,
          status: 'PASSED',
          gate_summary: makeStructuredGateSummary({ dataVersion: 'v1', gatesPassed: true }),
          row_counts: { source_total: 25 },
          started_at: '2026-12-10T19:00:00+08:00',
          completed_at: '2026-12-10T19:00:03+08:00',
        },
        {
          batch_id: 'batch-file-fail-002',
          domain_id: DEMO_EXTENSION.domainId,
          status: 'FAILED',
          gate_summary: makeStructuredGateSummary({
            dataVersion: 'v2',
            gatesPassed: false,
            retainedVersion: 'v1',
            fallbackToRetained: true,
          }),
          row_counts: { source_total: 0 },
          started_at: '2026-12-10T20:00:00+08:00',
          completed_at: '2026-12-10T20:00:01+08:00',
        },
      ]),
    );

    await controlPlane.promoteReleasePointer({
      domainId: DEMO_EXTENSION.domainId,
      targetVersion: 'v1',
      manifestPath: 'lake/v=v1/release-manifest.json',
      storageBackend: 'memory',
      storageBucket: 'test-bucket',
      storagePrefix: 'lakehouse',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      switchedBy: 'etl-test',
      reason: 'initial',
    });

    const server = createPlatformServer({
      domainExtension: DEMO_EXTENSION,
      lakeRoot,
      objectStorage: storage,
      controlPlane: { store: controlPlane },
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: 'test-session-secret-with-at-least-32-bytes-length',
          COOKIE_SECURE: 'false',
        }),
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const unauthRes = await fetch(`${baseUrl}/api/control/batch-audits`);
      assert.equal(unauthRes.status, 401);

      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const forbiddenRes = await fetch(`${baseUrl}/api/control/batch-audits`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(forbiddenRes.status, 403);

      const readyRes = await fetch(`${baseUrl}/readyz`);
      assert.equal(readyRes.status, 200);
      const readyJson = (await readyRes.json()) as Record<string, unknown>;
      assert.deepEqual(Object.keys(readyJson).sort(), [
        'activeVersion',
        'domainId',
        'ok',
        'pointerRevision',
        'releaseExists',
        'storageBackend',
      ]);

      const fileFallbackRes = await fetch(`${baseUrl}/api/control/batch-audits`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(fileFallbackRes.status, 200);
      const fileFallbackBody = (await fileFallbackRes.json()) as AdminBatchAuditsResponse;
      assert.equal(fileFallbackBody.ok, true);
      assert.equal(fileFallbackBody.domainId, DEMO_EXTENSION.domainId);
      assert.equal(fileFallbackBody.activeVersion, 'v1');
      assert.equal(fileFallbackBody.retainedFallbackActive, true);
      assert.equal(fileFallbackBody.latest?.batchId, 'batch-file-fail-002');
      assert.equal(fileFallbackBody.audits.length, 2);

      const releaseStatusRes = await fetch(`${baseUrl}/api/control/release-pointer`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(releaseStatusRes.status, 200);
      const releaseStatus = (await releaseStatusRes.json()) as AdminReleasePointerStatusResponse;
      assert.equal(releaseStatus.latestBatchAudit?.batchId, 'batch-file-fail-002');

      for (const badQuery of [
        '?limit=0',
        '?limit=-1',
        '?limit=201',
        '?limit=abc',
        '?limit=1.5',
        '?limit=',
        '?status=UNKNOWN',
        '?status=',
      ]) {
        const badRes = await fetch(`${baseUrl}/api/control/batch-audits${badQuery}`, {
          headers: { authorization: `Bearer ${admin.accessToken}` },
        });
        assert.equal(badRes.status, 400, `Expected 400 for ${badQuery}, got ${badRes.status}`);
      }

      await controlPlane.upsertBatchAudit({
        batchId: 'batch-cp-001',
        domainId: DEMO_EXTENSION.domainId,
        status: 'FAILED',
        gateSummary: makeStructuredGateSummary({
          dataVersion: 'v2-bad',
          gatesPassed: false,
          retainedVersion: 'v1',
          fallbackToRetained: true,
        }),
        rowCounts: { source_total: 0 },
        startedAt: '2026-12-10T13:00:00.000Z',
        completedAt: '2026-12-10T13:00:01.000Z',
      });
      await controlPlane.upsertBatchAudit({
        batchId: 'batch-cp-002',
        domainId: DEMO_EXTENSION.domainId,
        status: 'FAILED',
        gateSummary: makeStructuredGateSummary({
          dataVersion: 'v2-bad-2',
          gatesPassed: false,
          retainedVersion: 'v1',
          fallbackToRetained: true,
        }),
        rowCounts: { source_total: 1 },
        startedAt: '2026-12-10T13:05:00.000Z',
        completedAt: '2026-12-10T13:05:01.000Z',
      });
      await controlPlane.upsertBatchAudit({
        batchId: 'batch-cp-003',
        domainId: DEMO_EXTENSION.domainId,
        status: 'PASSED',
        gateSummary: makeStructuredGateSummary({ dataVersion: 'v2', gatesPassed: true }),
        rowCounts: { source_total: 30 },
        startedAt: '2026-12-10T13:10:00.000Z',
        completedAt: '2026-12-10T13:10:02.000Z',
      });

      const filteredRes = await fetch(
        `${baseUrl}/api/control/batch-audits?status=FAILED&limit=1`,
        { headers: { authorization: `Bearer ${admin.accessToken}` } },
      );
      assert.equal(filteredRes.status, 200);
      const filteredBody = (await filteredRes.json()) as AdminBatchAuditsResponse;
      assert.equal(filteredBody.retainedFallbackActive, false);
      assert.equal(filteredBody.latest?.batchId, 'batch-cp-003');
      assert.equal(filteredBody.audits.length, 1);
      assert.equal(filteredBody.audits[0]?.batchId, 'batch-cp-002');
      assert.equal(filteredBody.audits[0]?.status, 'FAILED');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
