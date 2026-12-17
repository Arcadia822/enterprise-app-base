import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  validateApiDomainExtension,
  validateBiDomainPlugin,
  type AdminAuditLogsResponse,
  type ApiDomainExtension,
  type BiDomainPlugin,
  type ColumnWhitelist,
  type DatasetManifestResponse,
  type DomainObservabilitySpec,
  type PlatformStatusAuditsResponse,
  type PlatformStatusResponse,
  type RollbackDrillReceipt,
  type RollbackDrillResponse,
} from '@local-bi/contracts';
import {
  ControlPlaneAuditLogger,
  ControlPlaneReleasePointerAdapter,
  createPlatformServer,
  executeRollbackDrill,
  FileReleasePointerStore,
  InMemoryControlPlaneStore,
  InMemoryObjectStorageAdapter,
  ManifestIntegrityError,
  resolveAuthConfigFromEnv,
  RollbackDrillConflictError,
  RollbackDrillValidationError,
} from '../src/index.ts';

function sha256Hex(buf: Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeMinimalParquetBytes(marker: string): Buffer {
  const body = Buffer.from(marker.padEnd(16, '_'), 'utf8');
  return Buffer.concat([Buffer.from('PAR1', 'ascii'), body, Buffer.from('PAR1', 'ascii')]);
}

const SAMPLE_OBSERVABILITY: DomainObservabilitySpec = {
  schemaVersion: 1,
  services: [
    {
      id: 'web-portal',
      nameZh: '门户服务',
      nameEn: 'Portal Web Service',
      detailZh: 'BFF 与切片清单分发',
      detailEn: 'BFF and slice manifest delivery',
      slaTargetMs: 250,
      baseLatencyMs: 32,
      spread: 14,
      signalSource: 'api',
    },
    {
      id: 'batch-etl',
      nameZh: '批处理引擎',
      nameEn: 'Batch ETL Engine',
      detailZh: '每日定时窗口数据构建',
      detailEn: 'Daily scheduled window build',
      slaTargetMs: 1000,
      baseLatencyMs: 145,
      spread: 45,
      signalSource: 'batch',
    },
    {
      id: 'release-pointer',
      nameZh: '发布指针',
      nameEn: 'Release Pointer',
      detailZh: '不可变快照切换与回滚',
      detailEn: 'Immutable snapshot switch and rollback',
      slaTargetMs: 1000,
      baseLatencyMs: 18,
      spread: 8,
      signalSource: 'release',
    },
  ],
  metricExplanations: [
    {
      id: 'rollback-sla',
      titleZh: '秒级回滚 SLA',
      titleEn: 'Sub-Second Rollback SLA',
      descriptionZh: '不可变版本指针回退在 1000ms 内完成并保持快照完整。',
      descriptionEn: 'Immutable pointer rollback completes within 1000ms without mutating snapshots.',
      thresholdLabelZh: '<= 1000ms',
      thresholdLabelEn: '<= 1000ms',
    },
    {
      id: 'kill-switch',
      titleZh: '应急止损开关',
      titleEn: 'Emergency Kill-Switch',
      descriptionZh: '安全纪元递增并在 15 分钟内阻断会话与边缘切片签名。',
      descriptionEn: 'Security epoch bump revokes sessions and edge signatures within 15 minutes.',
      thresholdLabelZh: '<= 15 min',
      thresholdLabelEn: '<= 15 min',
    },
  ],
  alertThresholds: {
    rollbackSlaMs: 1000,
    batchWindow: '19:00',
    gate3MaxDropRatio: 0.2,
    gate3MaxSpikeMultiplier: 3.0,
    gate4MinMappingRate: 0.99,
    gate5MaxTolerance: 0.01,
    killSwitchSlaMinutes: 15,
  },
};

const DEMO_WHITELIST: ColumnWhitelist = {
  summary_cube: {
    attribution_dept: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    biz_date: { col: 'biz_date', duckdbType: 'DATE' },
    metric_value: { col: 'metric_value', duckdbType: 'DOUBLE' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

function createDemoExtension(
  observability: DomainObservabilitySpec | undefined = SAMPLE_OBSERVABILITY,
): ApiDomainExtension {
  return {
    domainId: 'acme-obs',
    slices: [
      {
        name: 'monthly_cube',
        lakeArtifact: 'ads/monthly_cube.json',
        wave: 1,
        layer: 'layer1_summary',
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_agg_cube',
        targetKind: 'summary_cube',
        orderBy: ['biz_month'],
        warmupTier: 1,
        warmupPriority: 10,
        edgeCacheable: true,
      },
    ],
    columnWhitelists: DEMO_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'dwd/active_rows.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'biz_date DESC',
    },
    mcpTools: [
      {
        name: 'query_acme_cube',
        description: 'Read synthetic monthly cube',
        readOnly: true,
        sliceName: 'monthly_cube',
        cerbosAction: 'view_agg_cube',
      },
    ],
    ...(observability ? { observability } : {}),
  };
}

function createDemoPlugin(
  observability: DomainObservabilitySpec | undefined = SAMPLE_OBSERVABILITY,
): BiDomainPlugin {
  return {
    domainId: 'acme-obs',
    storagePrefix: 'acme_obs_bi',
    brand: {
      name: 'Acme Obs BI',
      shortName: 'AOB',
      defaultLocale: 'zh',
    },
    navigation: {
      defaultRoute: 'overview',
      items: [
        {
          id: 'overview',
          menuCode: 'overview',
          label: { zh: '总览', en: 'Overview' },
          order: 1,
        },
      ],
    },
    search: {
      fieldAliases: { 部门: 'attribution_dept' },
    },
    i18n: {
      formatEnumLabel: (_g, code, locale) => `${locale}:${code}`,
    },
    sampleSummary: [
      {
        id: 'rows',
        label: { zh: '记录数', en: 'Rows' },
        value: '10',
        tone: 'neutral',
      },
    ],
    getPageTitle: ({ locale, routeId }) => `${locale}:${routeId}`,
    ...(observability ? { observability } : {}),
  };
}

async function seedImmutableVersionInStorage(
  storage: InMemoryObjectStorageAdapter,
  controlPlane: InMemoryControlPlaneStore,
  domainId: string,
  dataVersion: string,
  options: { readonly promote?: boolean; readonly marker?: string } = {},
): Promise<{
  readonly parquetBytes: Buffer;
  readonly jsonBytes: Buffer;
  readonly manifestBytes: Buffer;
  readonly manifestSha256: string;
}> {
  const parquetBytes = makeMinimalParquetBytes(options.marker ?? dataVersion);
  const jsonBytes = Buffer.from(
    JSON.stringify([
      {
        attribution_dept: 'dept_analytics',
        biz_month: '2026-12',
        version_tag: dataVersion,
        is_synthetic: true,
      },
    ]),
    'utf8',
  );
  const parquetPath = 'ads/monthly_cube.parquet';
  const jsonPath = 'ads/monthly_cube.json';

  await storage.putObject(`${domainId}/lake/v=${dataVersion}/${parquetPath}`, parquetBytes, {
    contentType: 'application/vnd.apache.parquet',
    ifNoneMatch: true,
  });
  await storage.putObject(`${domainId}/lake/v=${dataVersion}/${jsonPath}`, jsonBytes, {
    contentType: 'application/json; charset=utf-8',
    ifNoneMatch: true,
  });

  const manifestObj = {
    domainId,
    dataVersion,
    generatedAt: '2026-12-10T19:05:00Z',
    isSynthetic: true,
    sourceMode: 'local-synthetic' as const,
    storageBackend: storage.backendName,
    artifacts: [
      {
        name: 'monthly_cube',
        path: parquetPath,
        rowCount: 1,
        byteSize: parquetBytes.length,
        sha256: sha256Hex(parquetBytes),
        format: 'parquet' as const,
        alternates: {
          json: {
            path: jsonPath,
            byteSize: jsonBytes.length,
            sha256: sha256Hex(jsonBytes),
          },
        },
      },
    ],
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8');
  const manifestSha256 = sha256Hex(manifestBytes);
  const manifestKey = `${domainId}/lake/v=${dataVersion}/release-manifest.json`;
  await storage.putObject(manifestKey, manifestBytes, {
    contentType: 'application/json; charset=utf-8',
    ifNoneMatch: true,
  });

  await controlPlane.registerLakeReleaseVersion({
    domainId,
    dataVersion,
    manifestPath: manifestKey,
    manifestSha256,
    artifactCount: 1,
    totalByteSize: parquetBytes.length + jsonBytes.length,
    storageBackend: storage.backendName,
    storageBucket: storage.bucketName,
    storagePrefix: storage.keyPrefix,
    isSynthetic: true,
    sourceMode: 'local-synthetic',
    manifestJson: manifestObj,
    publishedBy: 'SYSTEM',
    publishedAt: '2026-12-10T19:05:00Z',
    verifiedAt: '2026-12-10T19:05:01Z',
  });

  if (options.promote) {
    const promoted = await controlPlane.promoteReleasePointer({
      domainId,
      targetVersion: dataVersion,
      manifestPath: manifestKey,
      manifestSha256,
      storageBackend: storage.backendName,
      storageBucket: storage.bucketName,
      storagePrefix: storage.keyPrefix,
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      switchedBy: 'SYSTEM',
      reason: `promote-${dataVersion}`,
    });
    await storage.putObject(
      `${domainId}/current-pointer.json`,
      `${JSON.stringify(promoted, null, 2)}\n`,
      { contentType: 'application/json; charset=utf-8', ifNoneMatch: false },
    );
  }

  return { parquetBytes, jsonBytes, manifestBytes, manifestSha256 };
}

async function loginMock(
  baseUrl: string,
  persona: string,
): Promise<{ readonly accessToken: string; readonly cookieHeader: string }> {
  const loginRes = await fetch(
    `${baseUrl}/api/auth/mock/login?persona=${encodeURIComponent(persona)}&returnTo=/overview`,
    { redirect: 'manual' },
  );
  const cookies: string[] = [];
  const collectCookies = (res: Response) => {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const entry of raw) {
      const pair = entry.split(';')[0];
      if (pair) {
        cookies.push(pair);
      }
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
  return {
    accessToken: refreshBody.accessToken,
    cookieHeader: cookies.join('; '),
  };
}

describe('CBI-16 SPI Observability Validation & Confined Lake Telemetry Readers', () => {
  test('validateApiDomainExtension and validateBiDomainPlugin accept valid optional observability and fail closed on invalid specs', () => {
    assert.equal(validateApiDomainExtension(createDemoExtension(undefined)).ok, true);
    assert.equal(validateBiDomainPlugin(createDemoPlugin(undefined)).ok, true);

    assert.equal(validateApiDomainExtension(createDemoExtension(SAMPLE_OBSERVABILITY)).ok, true);
    assert.equal(validateBiDomainPlugin(createDemoPlugin(SAMPLE_OBSERVABILITY)).ok, true);

    const badExt = createDemoExtension({
      ...SAMPLE_OBSERVABILITY,
      schemaVersion: 2 as unknown as 1,
      services: [],
      metricExplanations: [],
      alertThresholds: {
        ...SAMPLE_OBSERVABILITY.alertThresholds,
        rollbackSlaMs: 0,
        killSwitchSlaMinutes: -1,
      },
    });
    const badRes = validateApiDomainExtension(badExt);
    assert.equal(badRes.ok, false);
    const codes = new Set(badRes.issues.map((i) => i.code));
    assert.ok(codes.has('API_EXT_INVALID_OBSERVABILITY_SCHEMA_VERSION'));
    assert.ok(codes.has('API_EXT_INVALID_OBSERVABILITY_SERVICES'));
    assert.ok(codes.has('API_EXT_INVALID_OBSERVABILITY_METRICS'));
    assert.ok(codes.has('API_EXT_INVALID_OBSERVABILITY_ROLLBACK_SLA'));
    assert.ok(codes.has('API_EXT_INVALID_OBSERVABILITY_KILL_SWITCH_SLA'));

    const dupPlugin = createDemoPlugin({
      ...SAMPLE_OBSERVABILITY,
      services: [SAMPLE_OBSERVABILITY.services[0]!, SAMPLE_OBSERVABILITY.services[0]!],
    });
    const dupRes = validateBiDomainPlugin(dupPlugin);
    assert.equal(dupRes.ok, false);
    assert.ok(dupRes.issues.some((i) => i.code === 'PLUGIN_DUPLICATE_OBSERVABILITY_SERVICE_ID'));
  });

  test('FileReleasePointerStore reads normalized warmup receipts and rollback drills with symlink rejection and query stripping', () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi16-lake-store-'));
    const outsideRoot = mkdtempSync(join(tmpdir(), 'cbi16-outside-'));
    try {
      const store = new FileReleasePointerStore(lakeRoot);

      assert.throws(() => store.getWarmupLedgerDir('../escape'), ManifestIntegrityError);
      assert.throws(() => store.getRollbackDrillsPath('../escape'), ManifestIntegrityError);
      assert.deepEqual(store.readWarmupReceipts('acme-obs'), []);
      assert.deepEqual(store.readRollbackDrills('acme-obs'), []);

      const warmupDir = store.getWarmupLedgerDir('acme-obs');
      mkdirSync(warmupDir, { recursive: true });
      writeFileSync(
        join(warmupDir, 'v1.json'),
        JSON.stringify({
          data_version: 'v1?sig=secret-signature',
          ok: true,
          dry_run: false,
          skipped_duplicate: false,
          total_planned: 3,
          total_succeeded: 3,
          total_failed: 0,
          total_skipped: 0,
          duration_ms: 42.5,
          completed_at: '2026-12-10T20:01:00+08:00',
          tier_summaries: [
            { tier: 1, planned: 1, succeeded: 1, failed: 0, skipped: 0, duration_ms: 10.2 },
            { tier: 2, planned: 2, succeeded: 2, failed: 0, skipped: 0, duration_ms: 32.3 },
          ],
          receipts: [
            { edge_region: 'cn-east?token=abc', slice_name: 'monthly_cube' },
            { edge_region: 'cn-north', slice_name: 'monthly_cube' },
          ],
        }),
        'utf8',
      );
      writeFileSync(
        join(warmupDir, 'v2.json'),
        JSON.stringify({
          dataVersion: 'v2',
          ok: false,
          dryRun: false,
          skippedDuplicate: false,
          edgeRegions: ['cn-south?exp=123'],
          totalPlanned: 2,
          totalSucceeded: 1,
          totalFailed: 1,
          totalSkipped: 0,
          durationMs: 18.0,
          completedAt: '2026-12-11T20:01:00+08:00',
          tierSummaries: [{ tier: 1, planned: 2, succeeded: 1, failed: 1, skipped: 0, durationMs: 18 }],
        }),
        'utf8',
      );

      const receipts = store.readWarmupReceipts('acme-obs', 10);
      assert.equal(receipts.length, 2);
      assert.equal(receipts[0]!.dataVersion, 'v2');
      assert.deepEqual(receipts[0]!.edgeRegions, ['cn-south']);
      assert.equal(receipts[1]!.dataVersion, 'v1');
      assert.deepEqual(receipts[1]!.edgeRegions, ['cn-east', 'cn-north']);
      assert.equal(receipts[1]!.tierSummaries.length, 2);
      assert.ok(!JSON.stringify(receipts).includes('secret-signature'));
      assert.ok(!JSON.stringify(receipts).includes('token=abc'));

      const outsideFile = join(outsideRoot, 'outside.json');
      writeFileSync(outsideFile, '{}', 'utf8');
      symlinkSync(outsideFile, join(warmupDir, 'evil.json'));
      assert.throws(() => store.readWarmupReceipts('acme-obs'), ManifestIntegrityError);
      rmSync(join(warmupDir, 'evil.json'));

      const drillsPath = store.getRollbackDrillsPath('acme-obs');
      mkdirSync(join(lakeRoot, '_control', 'rollback-drills'), { recursive: true });
      writeFileSync(
        drillsPath,
        JSON.stringify({
          schemaVersion: 1,
          drills: [
            {
              drill_id: 'drill-py-1',
              domain_id: 'acme-obs',
              ok: true,
              dry_run: false,
              mutated: true,
              from_version: 'v2',
              to_version: 'v1',
              active_version_after: 'v1',
              previous_version_after: 'v2',
              pointer_revision_after: 3,
              elapsed_ms: 12.34,
              sla_ms: 1000,
              within_sla: true,
              immutable_artifacts_intact: true,
              from_manifest_sha256: 'aaa',
              to_manifest_sha256: 'bbb',
              verified_artifacts: 2,
              reason: 'py-drill?token=leak',
              executed_at: '2026-12-10T20:05:00Z',
              actor_scope: 'system',
            },
          ],
        }),
        'utf8',
      );

      const appended: RollbackDrillReceipt = {
        drillId: 'drill-ts-2',
        domainId: 'acme-obs',
        ok: true,
        dryRun: false,
        mutated: true,
        fromVersion: 'v1',
        toVersion: 'v2',
        activeVersionAfter: 'v2',
        previousVersionAfter: 'v1',
        pointerRevisionAfter: 4,
        elapsedMs: 5.5,
        slaMs: 1000,
        withinSla: true,
        immutableArtifactsIntact: true,
        fromManifestSha256: 'bbb',
        toManifestSha256: 'aaa',
        verifiedArtifacts: 2,
        reason: 'ts-drill',
        executedAt: '2026-12-11T20:05:00Z',
        actorScope: 'admin',
      };
      store.appendRollbackDrill('acme-obs', appended, 50);

      const drills = store.readRollbackDrills('acme-obs', 20);
      assert.equal(drills.length, 2);
      assert.equal(drills[0]!.drillId, 'drill-ts-2');
      assert.equal(drills[1]!.drillId, 'drill-py-1');
      assert.equal(drills[1]!.reason, 'py-drill');
      assert.equal(drills[1]!.actorScope, 'system');

      rmSync(drillsPath);
      symlinkSync(outsideFile, drillsPath);
      assert.throws(() => store.readRollbackDrills('acme-obs'), ManifestIntegrityError);
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });
});

describe('CBI-16 Rollback Drill Engine & Platform Observability HTTP Endpoints', () => {
  test('executeRollbackDrill supports zero-write dryRun, fast <= 1s atomic rollback, and fail-closed validation/integrity checks', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi16-drill-engine-'));
    const storage = new InMemoryObjectStorageAdapter({ bucket: 'obs-bucket', prefix: 'lake' });
    const controlPlane = new InMemoryControlPlaneStore();
    const fileStore = new FileReleasePointerStore(lakeRoot);
    const pointerAdapter = new ControlPlaneReleasePointerAdapter(fileStore, controlPlane, {
      objectStorage: storage,
    });
    const auditLogger = new ControlPlaneAuditLogger(controlPlane);

    try {
      const v1 = await seedImmutableVersionInStorage(storage, controlPlane, 'acme-obs', 'v1-init', {
        promote: true,
      });
      const v2 = await seedImmutableVersionInStorage(storage, controlPlane, 'acme-obs', 'v2-next', {
        promote: true,
      });

      await assert.rejects(
        () =>
          executeRollbackDrill({
            domainId: 'acme-obs',
            pointerAdapter,
            filePointerStore: fileStore,
            auditLogger,
            slaMs: 5,
          }),
        RollbackDrillValidationError,
      );

      await assert.rejects(
        () =>
          executeRollbackDrill({
            domainId: 'acme-obs',
            pointerAdapter,
            filePointerStore: fileStore,
            auditLogger,
            targetVersion: 'v2-next',
          }),
        RollbackDrillConflictError,
      );

      const dryDrill = await executeRollbackDrill({
        domainId: 'acme-obs',
        pointerAdapter,
        filePointerStore: fileStore,
        auditLogger,
        actorUserId: 'usr_synth_admin',
        actorScope: 'admin',
        dryRun: true,
        verifyBytes: true,
      });
      assert.equal(dryDrill.ok, true);
      assert.equal(dryDrill.dryRun, true);
      assert.equal(dryDrill.mutated, false);
      assert.equal(dryDrill.fromVersion, 'v2-next');
      assert.equal(dryDrill.toVersion, 'v1-init');
      assert.equal(dryDrill.activeVersionAfter, 'v2-next');
      assert.equal(dryDrill.withinSla, true);
      assert.equal(dryDrill.immutableArtifactsIntact, true);
      assert.equal(dryDrill.fromManifestSha256, v2.manifestSha256);
      assert.equal(dryDrill.toManifestSha256, v1.manifestSha256);
      assert.equal(existsSync(fileStore.getRollbackDrillsPath('acme-obs')), false);
      assert.equal((await auditLogger.list()).length, 0);

      let cacheClearedCount = 0;
      const liveDrill = await executeRollbackDrill({
        domainId: 'acme-obs',
        pointerAdapter,
        filePointerStore: fileStore,
        auditLogger,
        actorUserId: 'usr_synth_admin',
        actorScope: 'admin',
        dryRun: false,
        verifyBytes: true,
        reason: 'cbi16-unit-drill',
        onPointerSwitched: () => {
          cacheClearedCount += 1;
        },
      });
      assert.equal(cacheClearedCount, 1);
      assert.equal(liveDrill.ok, true);
      assert.equal(liveDrill.dryRun, false);
      assert.equal(liveDrill.mutated, true);
      assert.equal(liveDrill.activeVersionAfter, 'v1-init');
      assert.equal(liveDrill.previousVersionAfter, 'v2-next');
      assert.equal(liveDrill.pointerRevisionAfter, 3);
      assert.equal(liveDrill.withinSla, true);
      assert.ok(liveDrill.elapsedMs <= 1000);
      assert.equal(liveDrill.immutableArtifactsIntact, true);
      assert.equal(liveDrill.verifiedArtifacts, 1);

      const persistedDrills = fileStore.readRollbackDrills('acme-obs');
      assert.equal(persistedDrills.length, 1);
      assert.equal(persistedDrills[0]!.drillId, liveDrill.drillId);
      const audits = await auditLogger.list({ eventAction: 'RELEASE_POINTER_ROLLBACK_DRILL' });
      assert.equal(audits.length, 1);
      assert.equal(audits[0]!.decision, 'ALLOW');
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('GET /api/status, GET /api/status/audits, and RBAC-gated POST /api/control/release-pointer/rollback-drill work end-to-end', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi16-server-e2e-'));
    const storage = new InMemoryObjectStorageAdapter({ bucket: 'obs-bucket', prefix: 'lake' });
    const controlPlane = new InMemoryControlPlaneStore();
    const fileStore = new FileReleasePointerStore(lakeRoot);

    const v1 = await seedImmutableVersionInStorage(storage, controlPlane, 'acme-obs', 'v1-init', {
      promote: true,
    });
    const v2 = await seedImmutableVersionInStorage(storage, controlPlane, 'acme-obs', 'v2-next', {
      promote: true,
    });

    const secretToken = 'Bearer super-secret-jwt-token-do-not-leak';
    const webhookUrl = 'https://open.example.invalid/open-apis/bot/v2/hook/secret-webhook-123';
    const sensitiveEmail = 'private.employee@example.invalid';
    await controlPlane.upsertBatchAudit({
      batchId: 'batch-20261210-001',
      domainId: 'acme-obs',
      status: 'PASSED',
      gateSummary: {
        schemaVersion: 1,
        dataVersion: 'v2-next',
        sourceMode: 'local-synthetic',
        isSynthetic: true,
        dryRun: false,
        gatesPassed: true,
        blockedStage: null,
        retainedVersion: null,
        fallbackToRetained: false,
        gates: [
          {
            gateName: 'gate1_schema',
            stage: 'pre_transform',
            severity: 'blocking',
            passed: true,
            detail: `Schema verified via ${secretToken} and ${webhookUrl}`,
            metrics: {
              columnsMatched: 12,
              api_secret: 'must-be-dropped',
              operator_note: `contact ${sensitiveEmail} ?token=query-secret`,
              nestedObj: { ignored: true },
            },
          },
          {
            gateName: 'gate4_org_mapping',
            stage: 'post_transform',
            severity: 'blocking',
            passed: true,
            detail: 'Mapping rate 100%',
            metrics: { mappingRate: 1.0 },
          },
          {
            gateName: 'gate5_reconciliation',
            stage: 'post_transform',
            severity: 'blocking',
            passed: true,
            detail: 'Reconciled cleanly',
            metrics: { delta: 0 },
          },
        ],
      },
      rowCounts: { source_total: 10, active_rows: 10 },
      startedAt: '2026-12-10T19:00:00+08:00',
      completedAt: '2026-12-10T19:05:00+08:00',
    });

    mkdirSync(join(lakeRoot, '_control', 'scheduler', 'ledger'), { recursive: true });
    writeFileSync(
      fileStore.getSchedulerLedgerPath('acme-obs'),
      JSON.stringify({
        schemaVersion: 1,
        runs: [
          {
            idempotencyKey: 'sched:2026-12-10:1900',
            domainId: 'acme-obs',
            bizDate: '2026-12-10',
            windowId: '1900',
            runId: 'run-20261210-1900',
            batchId: 'batch-20261210-001',
            dataVersion: 'v2-next',
            activeVersionAfter: 'v2-next',
            status: 'SUCCEEDED',
            reportsDispatched: true,
            reportTargetsSent: ['ou_private_target_id'],
            reportTargetsFailed: [],
            fallbackToRetained: false,
            blockedStage: null,
            error: 'internal-error-should-never-appear',
            startedAt: '2026-12-10T19:00:00+08:00',
            completedAt: '2026-12-10T19:05:05+08:00',
          },
        ],
      }),
      'utf8',
    );
    mkdirSync(fileStore.getWarmupLedgerDir('acme-obs'), { recursive: true });
    writeFileSync(
      join(fileStore.getWarmupLedgerDir('acme-obs'), 'v2-next.json'),
      JSON.stringify({
        data_version: 'v2-next',
        ok: true,
        dry_run: false,
        skipped_duplicate: false,
        total_planned: 3,
        total_succeeded: 3,
        total_failed: 0,
        total_skipped: 0,
        duration_ms: 28.4,
        completed_at: '2026-12-10T19:06:00+08:00',
        tier_summaries: [
          { tier: 1, planned: 1, succeeded: 1, failed: 0, skipped: 0, duration_ms: 8.1 },
          { tier: 2, planned: 1, succeeded: 1, failed: 0, skipped: 0, duration_ms: 10.2 },
          { tier: 3, planned: 1, succeeded: 1, failed: 0, skipped: 0, duration_ms: 10.1 },
        ],
        receipts: [{ edge_region: 'cn-east', slice_name: 'monthly_cube' }],
      }),
      'utf8',
    );

    const server = createPlatformServer({
      domainExtension: createDemoExtension(SAMPLE_OBSERVABILITY),
      lakeRoot,
      objectStorage: storage,
      controlPlane: { store: controlPlane },
      dcdn: {
        enabled: true,
        edgeSlicePathStyle: 'domain_first',
        enforceActiveVersion: true,
      },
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
      const anonRes = await fetch(`${baseUrl}/api/status`, {
        headers: { authorization: 'Bearer invalid.expired.jwt' },
      });
      assert.equal(anonRes.status, 200);
      const anonStatus = (await anonRes.json()) as PlatformStatusResponse;
      const anonJson = JSON.stringify(anonStatus);

      assert.equal(anonStatus.ok, true);
      assert.equal(anonStatus.schemaVersion, 1);
      assert.equal(anonStatus.domainId, 'acme-obs');
      assert.equal(anonStatus.overallStatus, 'operational');
      assert.equal(anonStatus.batchHealth.window.windowId, '1900');
      assert.equal(anonStatus.batchHealth.window.timezone, 'Asia/Shanghai');
      assert.equal(anonStatus.batchHealth.status, 'healthy');
      assert.equal(anonStatus.batchHealth.retainedFallbackActive, false);
      assert.equal(anonStatus.batchHealth.latestBatch?.gates.length, 3);
      assert.equal(anonStatus.batchHealth.latestSchedulerRun?.reportsDispatched, true);
      assert.equal(anonStatus.releasePointer.activeVersion, 'v2-next');
      assert.equal(anonStatus.releasePointer.previousVersion, 'v1-init');
      assert.equal(anonStatus.releasePointer.pointerRevision, 2);
      assert.equal(anonStatus.releasePointer.availableVersions.length, 2);
      assert.equal(anonStatus.warmupTelemetry.dcdnEnabled, true);
      assert.equal(anonStatus.warmupTelemetry.latestReceipt?.dataVersion, 'v2-next');
      assert.equal(anonStatus.warmupTelemetry.latestReceipt?.tierSummaries.length, 3);
      assert.deepEqual(anonStatus.warmupTelemetry.latestReceipt?.edgeRegions, ['cn-east']);
      assert.equal(anonStatus.controlPlaneHealth.securityEpoch, 1);
      assert.equal(anonStatus.controlPlaneHealth.killSwitchActive, false);
      assert.equal(anonStatus.diagnostics.syntheticDataOnly, true);
      assert.equal(anonStatus.diagnostics.redactedSecrets, true);
      assert.equal(anonStatus.diagnostics.viewerRole, 'anonymous');
      assert.equal(anonStatus.diagnostics.canTriggerRollback, false);
      assert.equal(anonStatus.domainObservability?.alertThresholds?.rollbackSlaMs, 1000);

      assert.equal(anonJson.includes('super-secret-jwt-token'), false);
      assert.equal(anonJson.includes('secret-webhook-123'), false);
      assert.equal(anonJson.includes('must-be-dropped'), false);
      assert.equal(anonJson.includes(sensitiveEmail), false);
      assert.equal(anonJson.includes('query-secret'), false);
      assert.equal(anonJson.includes('ou_private_target_id'), false);
      assert.equal(anonJson.includes('internal-error-should-never-appear'), false);

      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const viewer = await loginMock(baseUrl, 'synth-viewer');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const analystStatus = (await fetch(`${baseUrl}/api/status`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      }).then((r) => r.json())) as PlatformStatusResponse;
      assert.equal(analystStatus.diagnostics.viewerRole, 'authenticated');
      assert.equal(analystStatus.diagnostics.canTriggerRollback, false);

      const adminStatus = (await fetch(`${baseUrl}/api/status`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      }).then((r) => r.json())) as PlatformStatusResponse;
      assert.equal(adminStatus.diagnostics.viewerRole, 'platform_admin');
      assert.equal(adminStatus.diagnostics.canTriggerRollback, true);

      const badLimitRes = await fetch(`${baseUrl}/api/status/audits?limit=101`);
      assert.equal(badLimitRes.status, 400);
      const badStatusRes = await fetch(`${baseUrl}/api/status/audits?status=UNKNOWN`);
      assert.equal(badStatusRes.status, 400);
      const badGateRes = await fetch(`${baseUrl}/api/status/audits?gate=../bad`);
      assert.equal(badGateRes.status, 400);

      const filteredAuditsRes = await fetch(
        `${baseUrl}/api/status/audits?limit=5&status=PASSED&gate=gate4_org_mapping`,
      );
      assert.equal(filteredAuditsRes.status, 200);
      const filteredAudits = (await filteredAuditsRes.json()) as PlatformStatusAuditsResponse;
      assert.equal(filteredAudits.ok, true);
      assert.equal(filteredAudits.activeVersion, 'v2-next');
      assert.equal(filteredAudits.retainedFallbackActive, false);
      assert.equal(filteredAudits.totalReturned, 1);
      assert.equal(filteredAudits.audits[0]!.batchId, 'batch-20261210-001');

      const anonDrillRes = await fetch(`${baseUrl}/api/control/release-pointer/rollback-drill`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ dryRun: true }),
      });
      assert.equal(anonDrillRes.status, 401);

      const analystDrillRes = await fetch(`${baseUrl}/api/control/release-pointer/rollback-drill`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ dryRun: false }),
      });
      assert.equal(analystDrillRes.status, 403);

      const viewerDrillRes = await fetch(`${baseUrl}/api/control/release-pointer/rollback-drill`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${viewer.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ dryRun: false }),
      });
      assert.equal(viewerDrillRes.status, 403);

      const csrfDrillRes = await fetch(`${baseUrl}/api/control/release-pointer/rollback-drill`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: 'https://evil.example.invalid',
        },
        body: JSON.stringify({ dryRun: true }),
      });
      assert.equal(csrfDrillRes.status, 403);

      const dryRunRes = await fetch(`${baseUrl}/api/control/release-pointer/rollback-drill`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ dryRun: true, verifyBytes: true, reason: 'cbi16-http-dry-run' }),
      });
      assert.equal(dryRunRes.status, 200);
      const dryRunBody = (await dryRunRes.json()) as RollbackDrillResponse;
      assert.equal(dryRunBody.ok, true);
      assert.equal(dryRunBody.drill.dryRun, true);
      assert.equal(dryRunBody.drill.mutated, false);
      assert.equal(dryRunBody.drill.activeVersionAfter, 'v2-next');
      assert.equal(dryRunBody.drill.withinSla, true);
      assert.equal(dryRunBody.drill.immutableArtifactsIntact, true);
      assert.equal(existsSync(fileStore.getRollbackDrillsPath('acme-obs')), false);

      const legacyDryRes = await fetch(`${baseUrl}/api/control/release-pointer/rollback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ dryRun: true, verifyBytes: true }),
      });
      assert.equal(legacyDryRes.status, 200);
      const legacyDryBody = (await legacyDryRes.json()) as {
        ok: boolean;
        dryRun: boolean;
        withinSla: boolean;
        pointer: { activeVersion: string };
      };
      assert.equal(legacyDryBody.dryRun, true);
      assert.equal(legacyDryBody.withinSla, true);
      assert.equal(legacyDryBody.pointer.activeVersion, 'v2-next');

      const realDrillRes = await fetch(`${baseUrl}/api/control/release-pointer/rollback-drill`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ dryRun: false, verifyBytes: true, reason: 'cbi16-http-drill' }),
      });
      assert.equal(realDrillRes.status, 200);
      const realDrillBody = (await realDrillRes.json()) as RollbackDrillResponse;
      assert.equal(realDrillBody.ok, true);
      assert.equal(realDrillBody.drill.mutated, true);
      assert.equal(realDrillBody.drill.fromVersion, 'v2-next');
      assert.equal(realDrillBody.drill.toVersion, 'v1-init');
      assert.equal(realDrillBody.drill.activeVersionAfter, 'v1-init');
      assert.equal(realDrillBody.drill.previousVersionAfter, 'v2-next');
      assert.ok(realDrillBody.drill.elapsedMs < 1000);
      assert.equal(realDrillBody.drill.withinSla, true);
      assert.equal(realDrillBody.drill.immutableArtifactsIntact, true);
      assert.equal(realDrillBody.drill.actorScope, 'admin');

      const v1Obj = await storage.getObject('acme-obs/lake/v=v1-init/ads/monthly_cube.parquet');
      const v2Obj = await storage.getObject('acme-obs/lake/v=v2-next/ads/monthly_cube.parquet');
      assert.equal(sha256Hex(v1Obj), sha256Hex(v1.parquetBytes));
      assert.equal(sha256Hex(v2Obj), sha256Hex(v2.parquetBytes));

      const manifestAfter = (await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      }).then((r) => r.json())) as DatasetManifestResponse;
      assert.equal(manifestAfter.dataVersion, 'v1-init');

      const statusAfterDrill = (await fetch(`${baseUrl}/api/status`).then((r) =>
        r.json(),
      )) as PlatformStatusResponse;
      assert.equal(statusAfterDrill.releasePointer.activeVersion, 'v1-init');
      assert.equal(statusAfterDrill.releasePointer.previousVersion, 'v2-next');
      assert.equal(
        statusAfterDrill.releasePointer.latestRollbackDrill?.drillId,
        realDrillBody.drill.drillId,
      );
      assert.equal(statusAfterDrill.releasePointer.recentHistory[0]?.actorScope, 'admin');
      assert.equal(JSON.stringify(statusAfterDrill).includes('usr_synth_admin'), false);

      const auditLogs = (await fetch(`${baseUrl}/api/admin/audit-logs?limit=20`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      }).then((r) => r.json())) as AdminAuditLogsResponse;
      assert.ok(
        auditLogs.entries.some((e) => e.eventAction === 'RELEASE_POINTER_ROLLBACK_DRILL'),
      );
      assert.ok(auditLogs.entries.some((e) => e.eventAction === 'ADMIN_ACCESS_DENIED'));

      await controlPlane.upsertBatchAudit({
        batchId: 'batch-20261211-002',
        domainId: 'acme-obs',
        status: 'FAILED',
        gateSummary: {
          schemaVersion: 1,
          dataVersion: 'v3-bad',
          sourceMode: 'local-synthetic',
          isSynthetic: true,
          gatesPassed: false,
          blockedStage: 'post_transform',
          retainedVersion: 'v1-init',
          fallbackToRetained: true,
          gates: [
            {
              gateName: 'gate3_row_drift',
              stage: 'post_transform',
              severity: 'blocking',
              passed: false,
              detail: 'Row drop exceeded 20% threshold',
              metrics: { dropRatio: 0.35 },
            },
          ],
        },
        rowCounts: { source_total: 10 },
        startedAt: '2026-12-11T19:00:00+08:00',
        completedAt: '2026-12-11T19:02:00+08:00',
      });

      const degradedStatus = (await fetch(`${baseUrl}/api/status`).then((r) =>
        r.json(),
      )) as PlatformStatusResponse;
      assert.equal(degradedStatus.batchHealth.status, 'retained_fallback');
      assert.equal(degradedStatus.batchHealth.retainedFallbackActive, true);
      assert.equal(degradedStatus.overallStatus, 'degraded');

      const failedAudits = (await fetch(`${baseUrl}/api/status/audits?status=FAILED`).then((r) =>
        r.json(),
      )) as PlatformStatusAuditsResponse;
      assert.equal(failedAudits.retainedFallbackActive, true);
      assert.equal(failedAudits.totalReturned, 1);
      assert.equal(failedAudits.audits[0]!.batchId, 'batch-20261211-002');

      const ksRes = await fetch(`${baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({
          action: 'trigger',
          confirm: true,
          disableMcp: true,
          reason: 'cbi16-outage-drill',
        }),
      });
      assert.equal(ksRes.status, 200);

      const staleAdminOutageStatus = (await fetch(`${baseUrl}/api/status`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      }).then((r) => r.json())) as PlatformStatusResponse;
      assert.equal(staleAdminOutageStatus.overallStatus, 'outage');
      assert.equal(staleAdminOutageStatus.controlPlaneHealth.status, 'kill_switch_active');
      assert.equal(staleAdminOutageStatus.controlPlaneHealth.killSwitchActive, true);
      assert.equal(staleAdminOutageStatus.controlPlaneHealth.mcpEnabled, false);
      assert.equal(staleAdminOutageStatus.controlPlaneHealth.securityEpoch, 2);
      assert.equal(staleAdminOutageStatus.diagnostics.viewerRole, 'anonymous');
      assert.equal(staleAdminOutageStatus.diagnostics.canTriggerRollback, false);

      const adminEpoch2 = await loginMock(baseUrl, 'synth-admin');
      const outageStatus = (await fetch(`${baseUrl}/api/status`, {
        headers: { authorization: `Bearer ${adminEpoch2.accessToken}` },
      }).then((r) => r.json())) as PlatformStatusResponse;
      assert.equal(outageStatus.overallStatus, 'outage');
      assert.equal(outageStatus.diagnostics.viewerRole, 'platform_admin');
      assert.equal(outageStatus.diagnostics.canTriggerRollback, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('CR & Security Audit regressions: redaction, corrupt JSON resilience, timestamp precedence, orgStore revocation, 400 validation, and uninitialized outage', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi16-cr-sec-'));
    const storage = new InMemoryObjectStorageAdapter({ bucket: 'obs-bucket', prefix: 'lake' });
    const controlPlane = new InMemoryControlPlaneStore();
    const fileStore = new FileReleasePointerStore(lakeRoot);

    const server = createPlatformServer({
      domainExtension: createDemoExtension(SAMPLE_OBSERVABILITY),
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
      const uninitStatus = (await fetch(`${baseUrl}/api/status`).then((r) =>
        r.json(),
      )) as PlatformStatusResponse;
      assert.equal(uninitStatus.releasePointer.releaseExists, false);
      assert.equal(uninitStatus.batchHealth.status, 'uninitialized');
      assert.equal(uninitStatus.overallStatus, 'outage');

      await seedImmutableVersionInStorage(storage, controlPlane, 'acme-obs', 'v1-init', {
        promote: true,
      });
      await seedImmutableVersionInStorage(storage, controlPlane, 'acme-obs', 'v2-next', {
        promote: true,
      });

      const admin = await loginMock(baseUrl, 'synth-admin');

      const badTargetDrill = await fetch(`${baseUrl}/api/control/release-pointer/rollback-drill`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ targetVersion: '../../etc/passwd', dryRun: true }),
      });
      assert.equal(badTargetDrill.status, 400);
      const badTargetBody = (await badTargetDrill.json()) as { code: string; message: string };
      assert.equal(badTargetBody.code, 'INVALID_ADMIN_REQUEST');
      assert.equal(badTargetBody.message.includes('../../etc/passwd'), false);

      const badTargetLegacy = await fetch(`${baseUrl}/api/control/release-pointer/rollback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ targetVersion: '../../etc/passwd', dryRun: true }),
      });
      assert.equal(badTargetLegacy.status, 400);

      mkdirSync(fileStore.getWarmupLedgerDir('acme-obs'), { recursive: true });
      writeFileSync(join(fileStore.getWarmupLedgerDir('acme-obs'), 'corrupt.json'), '{not-valid-json', 'utf8');
      mkdirSync(join(lakeRoot, '_control', 'rollback-drills'), { recursive: true });
      writeFileSync(fileStore.getRollbackDrillsPath('acme-obs'), '{corrupt-drill-json', 'utf8');

      mkdirSync(join(lakeRoot, '_control', 'scheduler', 'ledger'), { recursive: true });
      writeFileSync(
        fileStore.getSchedulerLedgerPath('acme-obs'),
        JSON.stringify({
          schemaVersion: 1,
          runs: [
            {
              idempotencyKey: 'sched:2026-12-10:1900',
              domainId: 'acme-obs',
              bizDate: '2026-12-10',
              windowId: '1900',
              runId: 'run-old-blocked',
              batchId: 'batch-old',
              dataVersion: 'v2-next',
              activeVersionAfter: 'v1-init',
              status: 'BLOCKED',
              reportsDispatched: false,
              fallbackToRetained: true,
              blockedStage: 'post_transform',
              startedAt: '2026-12-10T19:00:00+08:00',
              completedAt: '2026-12-10T19:02:00+08:00',
            },
          ],
        }),
        'utf8',
      );
      await controlPlane.upsertBatchAudit({
        batchId: 'batch-newer-passed',
        domainId: 'acme-obs',
        status: 'PASSED',
        gateSummary: {
          schemaVersion: 1,
          dataVersion: 'v2-next',
          sourceMode: 'local-synthetic',
          isSynthetic: true,
          gatesPassed: true,
          fallbackToRetained: false,
          gates: [
            {
              gateName: 'gate1_schema',
              stage: 'pre_transform',
              severity: 'blocking',
              passed: true,
              detail:
                'AUTH_SESSION_SECRET=s3cr3t123 FEISHU_APP_SECRET=appsec456 {"token": "tok789"} postgres://dbuser:dbpass@db.internal/app https://open.example.invalid/bot/webhook/abc private@example.invalid',
              metrics: { okCount: 1, access_key: 'drop-me', credential_blob: 'drop-me' },
            },
          ],
        },
        rowCounts: { source_total: 10 },
        startedAt: '2026-12-10T19:10:00+08:00',
        completedAt: '2026-12-10T19:12:00+08:00',
      });

      const drillRes = await fetch(`${baseUrl}/api/control/release-pointer/rollback-drill`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({
          dryRun: false,
          reason:
            'incident AUTH_SESSION_SECRET=leak1 FEISHU_APP_SECRET=leak2 {"token": "leak3"} postgres://admin:pw123@db.internal/bi https://hooks.example.invalid/webhook/secret99 ops@example.invalid',
        }),
      });
      assert.equal(drillRes.status, 200);
      const drillBody = (await drillRes.json()) as RollbackDrillResponse;
      assert.equal(drillBody.drill.activeVersionAfter, 'v1-init');

      const statusRes = await fetch(`${baseUrl}/api/status`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(statusRes.status, 200);
      const status = (await statusRes.json()) as PlatformStatusResponse;
      assert.equal(status.batchHealth.retainedFallbackActive, false);
      assert.equal(status.batchHealth.status, 'healthy');
      assert.equal(status.overallStatus, 'operational');
      assert.ok(status.releasePointer.latestRollbackDrill);
      const serialized = JSON.stringify(status);
      for (const secret of [
        's3cr3t123',
        'appsec456',
        'tok789',
        'dbuser:dbpass',
        'private@example.invalid',
        'leak1',
        'leak2',
        'leak3',
        'admin:pw123',
        'secret99',
        'ops@example.invalid',
        'drop-me',
      ]) {
        assert.equal(serialized.includes(secret), false, `Secret leaked in /api/status: ${secret}`);
      }
      assert.ok(
        status.releasePointer.latestRollbackDrill.reason.includes('AUTH_SESSION_SECRET=[REDACTED]'),
      );
      assert.ok(
        status.releasePointer.latestRollbackDrill.reason.includes(
          'postgres://[REDACTED_CREDENTIALS]@db.internal/bi',
        ),
      );
      assert.ok(
        status.releasePointer.latestRollbackDrill.reason.includes('[REDACTED_WEBHOOK]'),
      );
      assert.ok(
        status.releasePointer.latestRollbackDrill.reason.includes('[REDACTED_EMAIL]'),
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('revoking platform_admin in orgStore immediately downgrades GET /api/status viewerRole and blocks rollback with 403', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi16-org-revoke-'));
    const storage = new InMemoryObjectStorageAdapter({ bucket: 'obs-bucket', prefix: 'lake' });
    const controlPlane = new InMemoryControlPlaneStore();

    await seedImmutableVersionInStorage(storage, controlPlane, 'acme-obs', 'v1-init', {
      promote: true,
    });
    await seedImmutableVersionInStorage(storage, controlPlane, 'acme-obs', 'v2-next', {
      promote: true,
    });

    const { InMemoryOrgDirectoryStore } = await import('../src/index.ts');
    const orgStore = new InMemoryOrgDirectoryStore();
    orgStore.upsertDepartment({
      deptId: 'dept_root',
      name: 'Root',
      parentDeptId: null,
      ancestorDeptIds: ['dept_root'],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'evt-dept-root',
      unresolvedParent: false,
    });
    orgStore.upsertDepartment({
      deptId: 'dept_platform',
      name: 'Platform',
      parentDeptId: 'dept_root',
      ancestorDeptIds: ['dept_root', 'dept_platform'],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 2,
      lastEventId: 'evt-dept-platform',
      unresolvedParent: false,
    });
    orgStore.upsertUser({
      userId: 'usr_synth_admin',
      externalProvider: 'mock',
      externalSubjectId: 'synth-admin',
      displayName: 'Morgan Lee',
      primaryDeptId: 'dept_platform',
      deptIds: ['dept_platform'],
      ancestorDeptIds: ['dept_root', 'dept_platform'],
      roles: ['platform_admin'],
      status: 'active',
      permVersion: 1,
      isSynthetic: true,
      lastEventTs: 3,
      lastEventId: 'evt-user-1',
    });

    const server = createPlatformServer({
      domainExtension: createDemoExtension(SAMPLE_OBSERVABILITY),
      lakeRoot,
      objectStorage: storage,
      controlPlane: { store: controlPlane },
      orgSync: { store: orgStore },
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
      const admin = await loginMock(baseUrl, 'synth-admin');

      const beforeStatus = (await fetch(`${baseUrl}/api/status`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      }).then((r) => r.json())) as PlatformStatusResponse;
      assert.equal(beforeStatus.diagnostics.viewerRole, 'platform_admin');
      assert.equal(beforeStatus.diagnostics.canTriggerRollback, true);

      orgStore.upsertUser({
        userId: 'usr_synth_admin',
        externalProvider: 'mock',
        externalSubjectId: 'synth-admin',
        displayName: 'Morgan Lee',
        primaryDeptId: 'dept_platform',
        deptIds: ['dept_platform'],
        ancestorDeptIds: ['dept_root', 'dept_platform'],
        roles: ['platform_user'],
        status: 'active',
        permVersion: 2,
        isSynthetic: true,
        lastEventTs: 4,
        lastEventId: 'evt-user-2',
      });

      const afterStatus = (await fetch(`${baseUrl}/api/status`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      }).then((r) => r.json())) as PlatformStatusResponse;
      assert.equal(afterStatus.diagnostics.viewerRole, 'authenticated');
      assert.equal(afterStatus.diagnostics.canTriggerRollback, false);

      const deniedDrill = await fetch(`${baseUrl}/api/control/release-pointer/rollback-drill`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ dryRun: true }),
      });
      assert.equal(deniedDrill.status, 403);

      // CBI-124: Public credential-less CORS, /api/health, modules[], and zero latency fields
      const optionsRes = await fetch(`${baseUrl}/api/status`, {
        method: 'OPTIONS',
        headers: { origin: 'https://status.external.test' },
      });
      assert.equal(optionsRes.status, 204);
      assert.equal(optionsRes.headers.get('access-control-allow-origin'), '*');
      assert.equal(optionsRes.headers.get('access-control-allow-credentials'), null);

      const healthRes = await fetch(`${baseUrl}/api/health`, {
        headers: { origin: 'https://status.external.test' },
      });
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get('access-control-allow-origin'), '*');
      const healthBody = (await healthRes.json()) as { ok: boolean; status: string; checkedAt?: string };
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.status, 'ok');
      assert.equal(typeof healthBody.checkedAt, 'string');

      const corsStatusRes = await fetch(`${baseUrl}/api/status`, {
        headers: {
          origin: 'https://status.external.test',
          authorization: `Bearer ${admin.accessToken}`,
        },
      });
      assert.equal(corsStatusRes.status, 200);
      assert.equal(corsStatusRes.headers.get('access-control-allow-origin'), '*');
      assert.equal(corsStatusRes.headers.get('access-control-allow-credentials'), null);
      const corsStatus = (await corsStatusRes.json()) as PlatformStatusResponse;
      assert.equal(corsStatus.diagnostics.viewerRole, 'anonymous');
      assert.ok(Array.isArray(corsStatus.modules) && corsStatus.modules.length > 0);
      const rawStatusJson = JSON.stringify(corsStatus);
      assert.equal(rawStatusJson.includes('slaTargetMs'), false);
      assert.equal(rawStatusJson.includes('baseLatencyMs'), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
