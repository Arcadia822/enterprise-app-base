import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  ColumnWhitelist,
  DatasetManifestResponse,
  DomainCerbosPolicyBundle,
  DrilldownResponse,
} from '@local-bi/contracts';
import { createDuckDbNodeSlicePruner } from '../../analytics-core/src/server-slice-pruner.ts';
import {
  createPlatformServer,
  findExpectedManifestArtifact,
  InMemoryControlPlaneStore,
  InMemoryObjectStorageAdapter,
  parseEdgeSlicePath,
  resolveAuthConfigFromEnv,
  type ReleaseManifestRecord,
} from '../src/index.ts';

const TEST_SECRET = 'stage5a-drilldown-pagination-secret-at-least-32-bytes';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const WHITELISTS: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    biz_date: { col: 'biz_date', duckdbType: 'VARCHAR' },
    amount: { col: 'amount', duckdbType: 'DOUBLE' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
  monthly_cube: {
    attribution_dept: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const POLICIES: DomainCerbosPolicyBundle = {
  domainId: 'demo-stage5a',
  defaultMenus: ['overview', 'records'],
  policies: [
    {
      id: 'demo.ledger_row',
      kind: 'resource',
      resource: 'ledger_row',
      version: 'default',
      layer: 'layer2_row',
      rules: [
        {
          id: 'allow-admin',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
        {
          id: 'allow-dept-user',
          actions: ['view_detail', 'drilldown_from_board'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: {
            kind: 'all',
            of: [
              { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
              {
                kind: 'resource_attr_in_principal_list',
                resourceAttr: 'owner_dept_id',
                principalAttr: 'allowed_dept_ids',
              },
            ],
          },
        },
      ],
    },
    {
      id: 'demo.monthly_cube',
      kind: 'resource',
      resource: 'monthly_cube',
      version: 'default',
      layer: 'layer1_summary',
      rules: [
        {
          id: 'allow-all-active',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin', 'platform_user'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
      ],
    },
  ],
};

async function createLedgerParquetBytes(): Promise<{
  readonly full: Uint8Array;
  readonly decPart: Uint8Array;
}> {
  const req = createRequire(import.meta.url);
  const analyticsCorePkgUrl = new URL('../../analytics-core/package.json', import.meta.url);
  const analyticsReq = createRequire(analyticsCorePkgUrl);
  const blockingEntry = analyticsReq.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
  const distDir = join(blockingEntry, '..');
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
  const db = await duckdbNode.createDuckDB(
    {
      mvp: {
        mainModule: join(distDir, 'duckdb-mvp.wasm'),
        mainWorker: join(distDir, 'duckdb-node-mvp.worker.cjs'),
      },
      eh: {
        mainModule: join(distDir, 'duckdb-eh.wasm'),
        mainWorker: join(distDir, 'duckdb-node-eh.worker.cjs'),
      },
    },
    new duckdbNode.VoidLogger(),
    duckdbNode.NODE_RUNTIME,
  );
  await db.instantiate();
  db.open({ query: { castBigIntToDouble: true } });

  const scratch = mkdtempSync(join(tmpdir(), 'stage5a-srv-pq-'));
  const conn = db.connect();
  try {
    conn.query(`
      CREATE TEMP TABLE ledger AS
      SELECT * FROM (VALUES
        ('id-1', '2025-05-01', 'dept_analytics', 100.0::DOUBLE, true),
        ('id-2', '2025-08-15', 'dept_finance', 200.0::DOUBLE, true),
        ('id-3', '2026-10-10', 'dept_analytics', 300.0::DOUBLE, true),
        ('id-4', '2026-12-20', 'dept_analytics', 400.0::DOUBLE, true),
        ('id-5', '2026-12-28', 'dept_finance', 500.0::DOUBLE, true),
        ('id-6', '2026-12-28', 'dept_analytics', 600.0::DOUBLE, true)
      ) AS t(source_id, biz_date, attribution_dept, amount, is_synthetic)
    `);
    const fullPath = join(scratch, 'full.parquet');
    const decPath = join(scratch, 'dec.parquet');
    conn.query(`COPY ledger TO '${fullPath.replace(/\\/g, '/').replace(/'/g, "''")}' (FORMAT PARQUET)`);
    conn.query(
      `COPY (SELECT * FROM ledger WHERE SUBSTR(biz_date, 1, 7) = '2026-12') TO '${decPath.replace(/\\/g, '/').replace(/'/g, "''")}' (FORMAT PARQUET)`,
    );
    return {
      full: new Uint8Array(readFileSync(fullPath)),
      decPart: new Uint8Array(readFileSync(decPath)),
    };
  } finally {
    try {
      conn.close();
    } catch {}
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function loginAs(baseUrl: string, personaId: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200);
  const setCookies = res.headers.getSetCookie?.() ?? [];
  const cookie = setCookies.map((c) => c.split(';')[0] ?? '').find((c) => c.startsWith('bi_sid='));
  assert.ok(cookie, 'Expected bi_sid cookie');
  return cookie;
}

describe('Platform server manifest metadata, canonicalOnly, partition signing, and paginated drilldown RLS parity', () => {
  test('POST /api/analytics/drilldown enforces pagination, date range, orderBy, and fail-closed RLS on Parquet', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'stage5a-lake-'));
    const versionDir = join(lakeRoot, 'demo-stage5a', 'lake', 'v=v1');
    mkdirSync(join(versionDir, 'dwd'), { recursive: true });
    mkdirSync(join(versionDir, 'ads'), { recursive: true });
    mkdirSync(join(versionDir, 'partitions', 'dwd', 'canonical_ledger'), { recursive: true });

    const { full, decPart } = await createLedgerParquetBytes();
    const summaryJson = Buffer.from(JSON.stringify([{ attribution_dept: 'dept_a', biz_month: '2026-12', is_synthetic: true }]), 'utf-8');

    writeFileSync(join(versionDir, 'ads', 'monthly_cube.json'), summaryJson);
    writeFileSync(join(versionDir, 'dwd', 'canonical_ledger.parquet'), full);
    writeFileSync(join(versionDir, 'dwd', 'legacy_ledger.parquet'), full);
    writeFileSync(
      join(versionDir, 'partitions', 'dwd', 'canonical_ledger', 'month=2026-12.parquet'),
      decPart,
    );

    const manifest = {
      domainId: 'demo-stage5a',
      dataVersion: 'v1',
      generatedAt: '2026-12-28T00:00:00Z',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      artifacts: [
        {
          name: 'monthly_cube',
          path: 'ads/monthly_cube.json',
          rowCount: 1,
          byteSize: summaryJson.byteLength,
          sha256: sha256Hex(summaryJson),
          format: 'json',
        },
        {
          name: 'canonical_ledger',
          path: 'dwd/canonical_ledger.parquet',
          rowCount: 6,
          byteSize: full.byteLength,
          sha256: sha256Hex(full),
          format: 'parquet',
          sliceRole: 'canonical_detail',
          tableKind: 'record',
        },
        {
          name: 'legacy_ledger',
          path: 'dwd/legacy_ledger.parquet',
          rowCount: 6,
          byteSize: full.byteLength,
          sha256: sha256Hex(full),
          format: 'parquet',
          sliceRole: 'legacy_detail_alias',
          deprecatedLegacy: true,
          canonicalSliceName: 'canonical_ledger',
        },
      ],
      partitions: {
        schemaVersion: 1,
        partitionBy: 'month',
        items: [
          {
            artifact: 'dwd/canonical_ledger',
            month: '2026-12',
            path: 'partitions/dwd/canonical_ledger/month=2026-12.parquet',
            rowCount: 3,
            byteSize: decPart.byteLength,
            sha256: sha256Hex(decPart),
          },
        ],
      },
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8');
    writeFileSync(join(versionDir, 'release-manifest.json'), manifestBytes);
    writeFileSync(
      join(lakeRoot, 'demo-stage5a', 'current-pointer.json'),
      JSON.stringify({
        domainId: 'demo-stage5a',
        activeVersion: 'v1',
        previousVersion: null,
        switchedAt: '2026-12-28T00:00:00Z',
        manifestPath: 'lake/v=v1/release-manifest.json',
        manifestSha256: sha256Hex(manifestBytes),
        isSynthetic: true,
        sourceMode: 'local-synthetic',
      }),
    );

    const domainExtension: ApiDomainExtension = {
      domainId: 'demo-stage5a',
      cerbos: POLICIES,
      columnWhitelists: WHITELISTS,
      slices: [
        {
          name: 'monthly_cube',
          lakeArtifact: 'ads/monthly_cube.json',
          wave: 1,
          layer: 'layer1_summary',
          cerbosResource: 'monthly_cube',
          cerbosAction: 'view_agg_cube',
          targetKind: 'monthly_cube',
          orderBy: ['biz_month'],
          sliceRole: 'summary',
        },
        {
          name: 'canonical_ledger',
          lakeArtifact: 'dwd/canonical_ledger.parquet',
          wave: 2,
          layer: 'layer2_row',
          cerbosResource: 'ledger_row',
          cerbosAction: 'view_detail',
          targetKind: 'ledger_row',
          orderBy: ['biz_date DESC'],
          maxRowsHardLimit: 200,
          tableKind: 'record',
          dateRangePolicy: {
            defaultPreset: 'latest_business_day',
            dateColumn: 'biz_date',
            localWindowDays: 90,
            localMaxRows: 200_000,
          },
          sliceRole: 'canonical_detail',
          lazyLoad: true,
        },
        {
          name: 'legacy_ledger',
          lakeArtifact: 'dwd/legacy_ledger.parquet',
          wave: 2,
          layer: 'layer2_row',
          cerbosResource: 'ledger_row',
          cerbosAction: 'view_detail',
          targetKind: 'ledger_row',
          orderBy: ['biz_date DESC'],
          maxRowsHardLimit: 200,
          sliceRole: 'legacy_detail_alias',
          deprecatedLegacy: true,
          canonicalSliceName: 'canonical_ledger',
          lazyLoad: true,
        },
      ],
    };

    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    });

    const server = createPlatformServer({
      lakeRoot,
      domainExtension,
      auth: { config: authConfig },
      controlPlane: { store: new InMemoryControlPlaneStore() },
      slicePruner: createDuckDbNodeSlicePruner(),
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const adminCookie = await loginAs(baseUrl, 'synth-admin');
      const deptACookie = await loginAs(baseUrl, 'synth-analyst');

      // 1. Admin manifest forwards tableKind, dateRangePolicy, sliceRole, deprecatedLegacy, lazyLoad & signed partitions
      const fullManifestRes = await fetch(`${baseUrl}/api/datasets/manifest?format=parquet`, {
        headers: { cookie: adminCookie },
      });
      assert.equal(fullManifestRes.status, 200);
      const fullManifest = (await fullManifestRes.json()) as DatasetManifestResponse;
      assert.equal(fullManifest.slices.length, 3);
      const canonicalMeta = fullManifest.slices.find((s) => s.name === 'canonical_ledger');
      assert.equal(canonicalMeta?.tableKind, 'record');
      assert.equal(canonicalMeta?.dateRangePolicy?.defaultPreset, 'latest_business_day');
      assert.equal(canonicalMeta?.sliceRole, 'canonical_detail');
      assert.equal(canonicalMeta?.lazyLoad, true);
      const legacyMeta = fullManifest.slices.find((s) => s.name === 'legacy_ledger');
      assert.equal(legacyMeta?.deprecatedLegacy, true);
      assert.equal(legacyMeta?.canonicalSliceName, 'canonical_ledger');
      assert.equal(fullManifest.partitions?.items.length, 1);
      assert.equal(fullManifest.partitions?.items[0]?.month, '2026-12');

      // Verify signed partition URL is actually downloadable by admin
      const partUrl = fullManifest.partitions!.items[0]!.url!;
      const partRes = await fetch(`${baseUrl}${partUrl}`, {
        headers: { cookie: adminCookie },
      });
      assert.equal(partRes.status, 200);
      const partBuf = new Uint8Array(await partRes.arrayBuffer());
      assert.equal(sha256Hex(partBuf), sha256Hex(decPart));

      // 2. ?canonicalOnly=1 strips deprecatedLegacy slices cleanly
      const canonicalManifestRes = await fetch(
        `${baseUrl}/api/datasets/manifest?format=parquet&canonicalOnly=1`,
        { headers: { cookie: adminCookie } },
      );
      assert.equal(canonicalManifestRes.status, 200);
      const canonicalManifest = (await canonicalManifestRes.json()) as DatasetManifestResponse;
      assert.deepEqual(
        canonicalManifest.slices.map((s) => s.name),
        ['monthly_cube', 'canonical_ledger'],
      );

      // 3. Scoped user manifest does NOT leak unpruned partition URLs (conditional slice)
      const deptAManifestRes = await fetch(`${baseUrl}/api/datasets/manifest?format=parquet`, {
        headers: { cookie: deptACookie },
      });
      assert.equal(deptAManifestRes.status, 200);
      const deptAManifest = (await deptAManifestRes.json()) as DatasetManifestResponse;
      assert.equal(deptAManifest.partitions, undefined);

      // 4. Admin cold-history paginated drilldown across >90d range
      const adminDrillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: baseUrl,
        },
        body: JSON.stringify({
          sliceName: 'canonical_ledger',
          targetKind: 'ledger_row',
          page: 1,
          pageSize: 2,
          dateColumn: 'biz_date',
          startDate: '2025-01-01',
          endDate: '2026-12-28',
          orderBy: [{ column: 'amount', direction: 'DESC' }],
        }),
      });
      assert.equal(adminDrillRes.status, 200);
      const adminDrill = (await adminDrillRes.json()) as DrilldownResponse;
      assert.equal(adminDrill.source, 'server_drilldown');
      assert.equal(adminDrill.total, 6);
      assert.equal(adminDrill.totalCount, 6);
      assert.equal(adminDrill.page, 1);
      assert.equal(adminDrill.pageSize, 2);
      assert.equal(adminDrill.truncated, true);
      assert.deepEqual(
        (adminDrill.rows as Array<{ source_id: string }>).map((r) => r.source_id),
        ['id-6', 'id-5'],
      );

      // 5. Scoped user (dept_a only) cold-history paginated drilldown MUST enforce RLS (zero dept_b rows!)
      const deptADrillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: deptACookie,
          origin: baseUrl,
        },
        body: JSON.stringify({
          sliceName: 'canonical_ledger',
          targetKind: 'ledger_row',
          page: 1,
          pageSize: 10,
          dateColumn: 'biz_date',
          startDate: '2025-01-01',
          endDate: '2026-12-28',
          orderBy: [{ column: 'biz_date', direction: 'ASC' }],
        }),
      });
      assert.equal(deptADrillRes.status, 200);
      const deptADrill = (await deptADrillRes.json()) as DrilldownResponse;
      assert.equal(deptADrill.source, 'server_drilldown');
      assert.equal(deptADrill.total, 4);
      const returnedRows = deptADrill.rows as Array<{ source_id: string; attribution_dept: string }>;
      assert.ok(returnedRows.every((r) => r.attribution_dept === 'dept_analytics'));
      assert.deepEqual(
        returnedRows.map((r) => r.source_id),
        ['id-1', 'id-3', 'id-4', 'id-6'],
      );

      // 6. Fail-closed on invalid date range or unknown dateColumn/orderBy
      const badDateRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: baseUrl,
        },
        body: JSON.stringify({
          sliceName: 'canonical_ledger',
          targetKind: 'ledger_row',
          dateColumn: 'biz_date',
          startDate: '2026-12-28',
          endDate: '2025-01-01',
        }),
      });
      assert.equal(badDateRes.status, 400);

      const badColRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: baseUrl,
        },
        body: JSON.stringify({
          sliceName: 'canonical_ledger',
          targetKind: 'ledger_row',
          dateColumn: 'nonexistent_col',
          startDate: '2026-01-01',
          endDate: '2026-12-28',
        }),
      });
      assert.equal(badColRes.status, 400);

      // M1 + L1: Reject pageSize > maxRowsHardLimit and huge page overflow with 400 (never silent page skew or 503)
      const overCapRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: baseUrl,
        },
        body: JSON.stringify({
          sliceName: 'canonical_ledger',
          targetKind: 'ledger_row',
          page: 1,
          pageSize: 500,
        }),
      });
      assert.equal(overCapRes.status, 400);

      const hugePageRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: baseUrl,
        },
        body: JSON.stringify({
          sliceName: 'canonical_ledger',
          targetKind: 'ledger_row',
          page: 1e20,
          pageSize: 10,
        }),
      });
      assert.equal(hugePageRes.status, 400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('H3 & parseEdgeSlicePath: object-storage partition verification succeeds and invalid partition paths fail closed', async () => {
    // 1. parseEdgeSlicePath accepts valid monthly partition leaf and rejects invalid/smuggled paths
    const okPart = parseEdgeSlicePath('/slices/demo/v1/partitions/dwd/canonical_ledger/month=2026-12.parquet');
    assert.equal(okPart.ok, true);

    const badMonth13 = parseEdgeSlicePath('/slices/demo/v1/partitions/dwd/canonical_ledger/month=2026-13.parquet');
    assert.equal(badMonth13.ok, false);

    const badPrefix = parseEdgeSlicePath('/slices/demo/v1/dwd/canonical_ledger/month=2026-12.parquet');
    assert.equal(badPrefix.ok, false);

    const badMiddle = parseEdgeSlicePath('/slices/demo/v1/partitions/month=2026-12.parquet/leaf.parquet');
    assert.equal(badMiddle.ok, false);

    // 2. findExpectedManifestArtifact resolves partitions.items[] (fixing object-storage 503!)
    const { full, decPart } = await createLedgerParquetBytes();
    const manifestObj: ReleaseManifestRecord = {
      domainId: 'demo-stage5a',
      dataVersion: 'v1',
      generatedAt: '2026-12-28T00:00:00Z',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      artifacts: [
        {
          name: 'canonical_ledger',
          path: 'dwd/canonical_ledger.parquet',
          rowCount: 6,
          byteSize: full.byteLength,
          sha256: sha256Hex(full),
          format: 'parquet',
        },
      ],
      partitions: {
        schemaVersion: 1,
        partitionBy: 'month',
        items: [
          {
            artifact: 'dwd/canonical_ledger',
            month: '2026-12',
            path: 'partitions/dwd/canonical_ledger/month=2026-12.parquet',
            rowCount: 3,
            byteSize: decPart.byteLength,
            sha256: sha256Hex(decPart),
          },
        ],
      },
    };
    const foundPart = findExpectedManifestArtifact(
      manifestObj,
      'partitions/dwd/canonical_ledger/month=2026-12.parquet',
    );
    assert.deepEqual(foundPart, {
      byteSize: decPart.byteLength,
      sha256: sha256Hex(decPart),
    });

    // 3. End-to-end object-storage server serves verified partition bytes with HTTP 200
    const storage = new InMemoryObjectStorageAdapter();
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj), 'utf-8');
    await storage.putObject('demo-stage5a/lake/v=v1/dwd/canonical_ledger.parquet', full, {
      contentType: 'application/vnd.apache.parquet',
    });
    await storage.putObject(
      'demo-stage5a/lake/v=v1/partitions/dwd/canonical_ledger/month=2026-12.parquet',
      decPart,
      { contentType: 'application/vnd.apache.parquet' },
    );
    await storage.putObject('demo-stage5a/lake/v=v1/release-manifest.json', manifestBytes, {
      contentType: 'application/json',
    });

    const store = new InMemoryControlPlaneStore();
    await store.registerLakeReleaseVersion({
      domainId: 'demo-stage5a',
      dataVersion: 'v1',
      manifestPath: 'lake/v=v1/release-manifest.json',
      manifestSha256: sha256Hex(manifestBytes),
      artifactCount: 1,
      totalByteSize: full.byteLength,
      storageBackend: 's3',
      storageBucket: 'demo-bucket',
      storagePrefix: '',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      manifestJson: manifestObj as unknown as Record<string, unknown>,
      publishedBy: 'TEST',
      publishedAt: '2026-12-28T00:00:00Z',
      verifiedAt: '2026-12-28T00:00:00Z',
    });
    await store.promoteReleasePointer({
      domainId: 'demo-stage5a',
      targetVersion: 'v1',
      manifestPath: 'lake/v=v1/release-manifest.json',
      manifestSha256: sha256Hex(manifestBytes),
      storageBackend: 's3',
      storageBucket: 'demo-bucket',
      storagePrefix: '',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      switchedBy: 'TEST',
      reason: 'seed',
    });

    const lakeRoot = mkdtempSync(join(tmpdir(), 'stage5a-obj-'));
    const server = createPlatformServer({
      lakeRoot,
      objectStorage: storage,
      domainExtension: {
        domainId: 'demo-stage5a',
        cerbos: POLICIES,
        columnWhitelists: WHITELISTS,
        slices: [
          {
            name: 'canonical_ledger',
            lakeArtifact: 'dwd/canonical_ledger.parquet',
            wave: 2,
            layer: 'layer2_row',
            cerbosResource: 'ledger_row',
            cerbosAction: 'view_detail',
            targetKind: 'ledger_row',
            orderBy: ['biz_date DESC'],
            maxRowsHardLimit: 200,
          },
        ],
      },
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          COOKIE_SECURE: 'false',
        }),
      },
      controlPlane: { store },
      slicePruner: createDuckDbNodeSlicePruner(),
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const adminCookie = await loginAs(baseUrl, 'synth-admin');
      const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest?format=parquet`, {
        headers: { cookie: adminCookie },
      });
      assert.equal(manifestRes.status, 200);
      const manifestBody = (await manifestRes.json()) as DatasetManifestResponse;
      assert.equal(manifestBody.partitions?.items.length, 1);

      const partRes = await fetch(`${baseUrl}${manifestBody.partitions!.items[0]!.url!}`, {
        headers: { cookie: adminCookie },
      });
      assert.equal(partRes.status, 200);
      assert.equal(sha256Hex(new Uint8Array(await partRes.arrayBuffer())), sha256Hex(decPart));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
