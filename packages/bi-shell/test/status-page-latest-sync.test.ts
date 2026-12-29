import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  BiDomainPlugin,
  PlatformStatusResponse,
  SanitizedBatchAuditSummary,
} from '@local-bi/contracts';
import { TimezoneProvider } from '@local-bi/ui-kit/arc/localized-timestamp';
import { AppStatusPage, type AppStatusPageProps } from '../src/pages/StatusPage.tsx';
import { installMinimalDom, type MinimalDom } from './dom-harness.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

const BATCH_DOMAIN_PLUGIN: BiDomainPlugin = {
  domainId: 'acme-lake',
  storagePrefix: 'acme_lake',
  brand: {
    name: 'Acme Analytics',
    shortName: 'AA',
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
  observability: {
    schemaVersion: 1,
    services: [
      {
        id: 'platform-api',
        nameZh: '平台 API',
        nameEn: 'Platform API',
        detailZh: '核心接口',
        detailEn: 'Core API',
        signalSource: 'api',
      },
      {
        id: 'batch-sync',
        nameZh: '数据同步',
        nameEn: 'Data Sync',
        detailZh: '例行同步任务',
        detailEn: 'Scheduled sync job',
        signalSource: 'batch',
      },
    ],
    batch: {
      rollbackSlaMs: 1000,
      batchWindow: '19:00',
      killSwitchSlaMinutes: 15,
    },
  },
  getPageTitle: ({ locale }) => (locale === 'zh' ? '总览' : 'Overview'),
};

function makeBatch(
  overrides: Partial<SanitizedBatchAuditSummary> = {},
): SanitizedBatchAuditSummary {
  return {
    batchId: 'batch-latest-001',
    status: 'PASSED',
    startedAt: '2026-12-29T10:55:00.000Z',
    completedAt: '2026-12-29T11:00:00.000Z',
    dataVersion: '20261229_1900',
    isSynthetic: false,
    sourceMode: 'local-synthetic',
    dryRun: false,
    gatesPassed: true,
    blockedStage: null,
    retainedVersion: null,
    fallbackToRetained: false,
    rowCounts: {
      fact_orders: 18420,
      dim_org: 312,
    },
    gates: [
      {
        gateName: 'Gate 1: Source Schema',
        stage: 'pre_transform',
        severity: 'blocking',
        passed: true,
        detail: 'All source columns matched contract',
        metrics: { columns: 24 },
      },
      {
        gateName: 'Gate 2: Freshness',
        stage: 'pre_transform',
        severity: 'blocking',
        passed: true,
        detail: 'Source updated within SLA',
        metrics: {},
      },
      {
        gateName: 'Gate 3: Row Volume',
        stage: 'pre_transform',
        severity: 'blocking',
        passed: true,
        detail: 'Row volume delta +1.2%',
        metrics: {},
      },
      {
        gateName: 'Gate 4: Org Mapping',
        stage: 'post_transform',
        severity: 'blocking',
        passed: true,
        detail: 'Org mapping rate 100%',
        metrics: {},
      },
      {
        gateName: 'Gate 5: Reconciliation',
        stage: 'post_transform',
        severity: 'blocking',
        passed: true,
        detail: 'Reconciliation delta 0.00',
        metrics: {},
      },
    ],
    ...overrides,
  };
}

function makeStatus(
  batchHealthOverrides: Partial<PlatformStatusResponse['batchHealth']> = {},
): PlatformStatusResponse {
  return {
    ok: true,
    schemaVersion: 1,
    domainId: 'acme-lake',
    generatedAt: '2026-12-29T11:05:00.000Z',
    checkedAt: '2026-12-29T11:05:00.000Z',
    overallStatus: 'operational',
    batchHealth: {
      window: {
        windowId: '1900',
        timezone: 'Asia/Shanghai',
        batchStartHhmm: '19:00',
        reportDispatchHhmm: '19:00',
      },
      status: 'healthy',
      retainedFallbackActive: false,
      latestBatch: null,
      latestSchedulerRun: null,
      recentBatches: [],
      ...batchHealthOverrides,
    },
    releasePointer: {
      releaseExists: true,
      storageBackend: 'local',
      activeVersion: '20261229_1900',
      previousVersion: '20261228_1900',
      pointerRevision: 4,
      switchedAt: '2026-12-29T11:00:00.000Z',
      isSynthetic: false,
      sourceMode: 'local-synthetic',
      manifestSha256: 'abc123',
      artifactCount: 4,
      availableVersions: [],
      recentHistory: [],
      latestRollbackDrill: null,
    },
    warmupTelemetry: {
      dcdnEnabled: false,
      edgeSlicePathStyle: 'version_prefix',
      enforceActiveVersion: true,
      latestReceipt: null,
      edgeSignatureMetrics: {
        totalRequests: 0,
        allowedRequests: 0,
        deniedRequests: 0,
      },
    },
    controlPlaneHealth: {
      status: 'ok',
      securityEpoch: 2,
      policyRevision: 1,
      killSwitchActive: false,
      mcpEnabled: true,
      updatedAt: '2026-12-29T11:05:00.000Z',
      authProvider: 'mock',
      controlPlaneDriver: 'memory',
    },
    diagnostics: {
      uptimeSeconds: 3600,
      syntheticDataOnly: false,
      redactedSecrets: true,
      viewerRole: 'authenticated',
      canTriggerRollback: false,
    },
  };
}

function renderStatusHtml(
  initialStatus: PlatformStatusResponse,
  locale: 'zh' | 'en',
  extraProps: Partial<AppStatusPageProps> = {},
): string {
  return renderToStaticMarkup(
    React.createElement(TimezoneProvider, {
      preference: 'Asia/Shanghai',
      children: React.createElement(AppStatusPage, {
        plugin: BATCH_DOMAIN_PLUGIN,
        locale,
        onToggleLocale: () => {},
        isAuthenticated: true,
        onBack: () => {},
        initialStatus,
        skipInitialFetch: true,
        ...extraProps,
      }),
    }),
  );
}

function extractLatestSyncCardHtml(html: string): string {
  const match = /<article[^>]*data-testid="status-latest-sync-card"[\s\S]*?<\/article>/.exec(html);
  assert.ok(match, 'Expected status-latest-sync-card article in rendered HTML');
  return match[0];
}

function assertBadgeWithTone(
  fragmentHtml: string,
  tone: 'success' | 'danger' | 'warning' | 'info' | 'neutral',
  label: string,
): void {
  const chunks = fragmentHtml.split('<span class="badge_').slice(1);
  const found = chunks.some((chunk) => {
    const classEnd = chunk.indexOf('"');
    const classList = classEnd >= 0 ? chunk.slice(0, classEnd) : '';
    const hasTone = new RegExp(`\\b${tone}_`).test(classList);
    return hasTone && chunk.includes(label);
  });
  assert.ok(found, `Expected Badge with tone="${tone}" and label "${label}" in fragment`);
}

function collectCssFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCssFiles(full, out);
    } else if (entry.name.endsWith('.css')) {
      out.push(full);
    }
  }
  return out;
}

describe('StatusPage latest data sync panel (#26-Base)', () => {
  test('renders concise empty state in zh and en when no sync batches exist', () => {
    const emptyStatus = makeStatus({ latestBatch: null, recentBatches: [] });

    const htmlZh = renderStatusHtml(emptyStatus, 'zh');
    assert.match(htmlZh, /data-testid="status-quality-gates"/);
    assert.match(htmlZh, /最近一次数据同步状态/);
    assert.match(htmlZh, /展示最近一次数据同步的执行结果与异常报错/);
    assert.match(htmlZh, /暂无数据同步记录/);
    assert.doesNotMatch(htmlZh, /status-latest-sync-card/);
    assert.doesNotMatch(htmlZh, /audit-filter-/);

    const htmlEn = renderStatusHtml(emptyStatus, 'en');
    assert.match(htmlEn, /Latest Data Sync Status/);
    assert.match(htmlEn, /Latest data sync execution status and error details/);
    assert.match(htmlEn, /No data sync records yet\./);
    assert.doesNotMatch(htmlEn, /status-latest-sync-card/);
    assert.doesNotMatch(htmlEn, /audit-filter-/);
  });

  test('renders healthy latest sync card with latest-sync-ok, completedAt timestamp, and ZERO passing Gate 1-5 pills, rowCounts, auditFilter, or multi-batch wall', () => {
    const latest = makeBatch({
      batchId: 'batch-20261229-ok',
      dataVersion: '20261229_1900',
      startedAt: '2026-12-29T10:55:00.000Z',
      completedAt: '2026-12-29T11:00:00.000Z',
    });
    const olderBatch = makeBatch({
      batchId: 'batch-20261228-older',
      dataVersion: '20261228_1900',
      status: 'FAILED',
      gatesPassed: false,
      gates: [
        {
          gateName: 'Gate 3: Older Failure',
          stage: 'pre_transform',
          severity: 'blocking',
          passed: false,
          detail: 'Should never show historical batch error',
          metrics: {},
        },
      ],
    });
    const status = makeStatus({
      latestBatch: latest,
      recentBatches: [latest, olderBatch],
    });

    const htmlZh = renderStatusHtml(status, 'zh');
    const cardZh = extractLatestSyncCardHtml(htmlZh);
    assertBadgeWithTone(cardZh, 'success', '同步成功');
    assertBadgeWithTone(cardZh, 'neutral', '20261229_1900');
    assert.match(cardZh, /data-testid="latest-sync-ok"/);
    assert.match(cardZh, /最近一次数据同步正常，无异常报错。/);
    assert.match(cardZh, /19:00:00 \(UTC\+8\)/);
    assert.doesNotMatch(cardZh, /18:55:00/);
    assert.doesNotMatch(htmlZh, /data-testid="latest-sync-errors"/);
    assert.doesNotMatch(htmlZh, /audit-filter-/);
    assert.doesNotMatch(htmlZh, /Gate 1: Source Schema/);
    assert.doesNotMatch(htmlZh, /Gate 5: Reconciliation/);
    assert.doesNotMatch(htmlZh, /All source columns matched contract/);
    assert.doesNotMatch(htmlZh, /fact_orders/);
    assert.doesNotMatch(htmlZh, /18420/);
    assert.doesNotMatch(htmlZh, /batch-20261228-older/);
    assert.doesNotMatch(htmlZh, /Should never show historical batch error/);

    const htmlEn = renderStatusHtml(status, 'en');
    const cardEn = extractLatestSyncCardHtml(htmlEn);
    assertBadgeWithTone(cardEn, 'success', 'Sync Succeeded');
    assert.match(cardEn, /Latest data sync completed with no errors\./);
    assert.match(cardEn, /19:00:00 \(UTC\+8\)/);
    assert.doesNotMatch(htmlEn, /Gate 1: Source Schema/);
    assert.doesNotMatch(htmlEn, /fact_orders/);
  });

  test('falls back to recentBatches[0] only when latestBatch is null and omits dataVersion badge when null', () => {
    const first = makeBatch({
      batchId: 'batch-recent-first',
      dataVersion: null,
    });
    const second = makeBatch({
      batchId: 'batch-recent-second',
      dataVersion: '20261228_1800',
    });
    const status = makeStatus({
      latestBatch: null,
      recentBatches: [first, second],
    });

    const html = renderStatusHtml(status, 'en');
    const card = extractLatestSyncCardHtml(html);
    assertBadgeWithTone(card, 'success', 'Sync Succeeded');
    assert.match(card, /data-testid="latest-sync-ok"/);
    assert.doesNotMatch(card, /20261228_1800/);
    assert.doesNotMatch(card, /\bneutral_/);
  });

  test('renders failed sync with only failed gates, danger/warning severity tones, and sanitized error details', () => {
    const failedBatch = makeBatch({
      batchId: 'batch-20261229-fail',
      status: 'FAILED',
      gatesPassed: false,
      gates: [
        {
          gateName: 'Gate 1: Schema',
          stage: 'pre_transform',
          severity: 'blocking',
          passed: true,
          detail: 'PASSING_GATE_MUST_NOT_APPEAR',
          metrics: {},
        },
        {
          gateName: 'Gate 2: Connection',
          stage: 'pre_transform',
          severity: 'blocking',
          passed: false,
          detail:
            'Upstream postgres://admin:s3cr3tPass@db.internal:5432/bi failed with Bearer eyJsecret.tok.val api_key=sk_live_999 notify https://open.feishu.cn/open-apis/bot/v2/hook/secretHook contact ops@acme.test',
          metrics: {},
        },
        {
          gateName: 'Gate 4: Mapping',
          stage: 'post_transform',
          severity: 'warning',
          passed: false,
          detail: 'Org mapping dropped to 94.2% (threshold 98%)',
          metrics: {},
        },
      ],
    });
    const status = makeStatus({
      status: 'degraded',
      latestBatch: failedBatch,
      recentBatches: [failedBatch],
    });

    const htmlZh = renderStatusHtml(status, 'zh');
    const cardZh = extractLatestSyncCardHtml(htmlZh);
    assert.match(cardZh, /data-testid="latest-sync-errors"/);
    assert.doesNotMatch(cardZh, /data-testid="latest-sync-ok"/);
    assertBadgeWithTone(cardZh, 'danger', '同步失败');
    assertBadgeWithTone(cardZh, 'danger', '阻断');
    assertBadgeWithTone(cardZh, 'warning', '告警');
    assert.match(cardZh, /Org mapping dropped to 94\.2%/);
    assert.doesNotMatch(cardZh, /PASSING_GATE_MUST_NOT_APPEAR/);

    // Verify full secret/credential/PII redaction
    assert.doesNotMatch(cardZh, /s3cr3tPass/);
    assert.doesNotMatch(cardZh, /eyJsecret\.tok\.val/);
    assert.doesNotMatch(cardZh, /sk_live_999/);
    assert.doesNotMatch(cardZh, /secretHook/);
    assert.doesNotMatch(cardZh, /ops@acme\.test/);
    assert.match(cardZh, /postgres:\/\/\[redacted\]@db\.internal/);
    assert.match(cardZh, /Bearer \[redacted\]/);
    assert.match(cardZh, /\[redacted-webhook\]/);
    assert.match(cardZh, /\[redacted-email\]/);

    const htmlEn = renderStatusHtml(status, 'en');
    const cardEn = extractLatestSyncCardHtml(htmlEn);
    assertBadgeWithTone(cardEn, 'danger', 'Sync Failed');
    assertBadgeWithTone(cardEn, 'danger', 'Blocking');
    assertBadgeWithTone(cardEn, 'warning', 'Warning');
  });

  test('renders latest-sync-errors when non-FAILED batch has a failed warning gate', () => {
    const passedWithWarning = makeBatch({
      status: 'PASSED',
      gatesPassed: true,
      gates: [
        {
          gateName: 'Gate 4: Mapping',
          stage: 'post_transform',
          severity: 'warning',
          passed: false,
          detail: 'Unmapped department count 3 for owner ops@acme.test',
          metrics: {},
        },
      ],
    });
    const html = renderStatusHtml(makeStatus({ latestBatch: passedWithWarning }), 'en');
    const card = extractLatestSyncCardHtml(html);
    assertBadgeWithTone(card, 'success', 'Sync Succeeded');
    assertBadgeWithTone(card, 'warning', 'Warning');
    assert.match(card, /data-testid="latest-sync-errors"/);
    assert.doesNotMatch(card, /data-testid="latest-sync-ok"/);
    assert.match(card, /\[redacted-email\]/);
    assert.doesNotMatch(card, /ops@acme\.test/);
  });

  test('renders fallback error summary when FAILED batch has empty gates array', () => {
    const failedWithStage = makeBatch({
      status: 'FAILED',
      gatesPassed: false,
      blockedStage: 'post_transform token=leak_me_123',
      gates: [],
    });
    const htmlStageZh = renderStatusHtml(
      makeStatus({ status: 'degraded', latestBatch: failedWithStage }),
      'zh',
    );
    const cardStageZh = extractLatestSyncCardHtml(htmlStageZh);
    assert.match(cardStageZh, /data-testid="latest-sync-errors"/);
    assert.doesNotMatch(cardStageZh, /data-testid="latest-sync-ok"/);
    assertBadgeWithTone(cardStageZh, 'danger', '阻断');
    assert.match(cardStageZh, /数据同步执行失败/);
    assert.match(cardStageZh, /post_transform token=\[redacted\]/);
    assert.doesNotMatch(cardStageZh, /leak_me_123/);

    const failedGeneric = makeBatch({
      status: 'FAILED',
      gatesPassed: false,
      blockedStage: null,
      gates: [],
    });
    const htmlGenericZh = renderStatusHtml(
      makeStatus({ status: 'degraded', latestBatch: failedGeneric }),
      'zh',
    );
    assert.match(htmlGenericZh, /data-testid="latest-sync-errors"/);
    assert.match(htmlGenericZh, /最近一次数据同步失败，未返回具体错误明细。/);

    const htmlGenericEn = renderStatusHtml(
      makeStatus({ status: 'degraded', latestBatch: failedGeneric }),
      'en',
    );
    assert.match(htmlGenericEn, /data-testid="latest-sync-errors"/);
    assert.match(htmlGenericEn, /Latest data sync failed without detailed error diagnostics\./);
  });

  test('renders RUNNING (info) and ROLLED_BACK (warning) statuses, startedAt fallback, fallbackToRetained, and isSynthetic badges accurately in zh and en', () => {
    const runningBatch = makeBatch({
      status: 'RUNNING',
      completedAt: null,
      startedAt: '2026-12-29T10:42:15.000Z',
      fallbackToRetained: true,
      isSynthetic: true,
      gates: [],
    });
    const runningStatus = makeStatus({
      status: 'running',
      latestBatch: runningBatch,
    });

    const runningZh = extractLatestSyncCardHtml(renderStatusHtml(runningStatus, 'zh'));
    assertBadgeWithTone(runningZh, 'info', '同步中');
    assertBadgeWithTone(runningZh, 'warning', '保留昨日版本');
    assertBadgeWithTone(runningZh, 'info', '合成数据');
    assert.match(runningZh, /18:42:15 \(UTC\+8\)/);
    assert.match(runningZh, /data-testid="latest-sync-ok"/);

    const runningEn = extractLatestSyncCardHtml(renderStatusHtml(runningStatus, 'en'));
    assertBadgeWithTone(runningEn, 'info', 'Syncing');
    assertBadgeWithTone(runningEn, 'warning', 'Retained Previous Version');
    assertBadgeWithTone(runningEn, 'info', 'Synthetic Data');
    assert.match(runningEn, /18:42:15 \(UTC\+8\)/);

    const rolledBackBatch = makeBatch({
      status: 'ROLLED_BACK',
      fallbackToRetained: true,
      gates: [],
    });
    const rolledBackStatus = makeStatus({
      status: 'retained_fallback',
      retainedFallbackActive: true,
      latestBatch: rolledBackBatch,
    });

    const rolledBackZh = extractLatestSyncCardHtml(renderStatusHtml(rolledBackStatus, 'zh'));
    assertBadgeWithTone(rolledBackZh, 'warning', '已回滚');
    assertBadgeWithTone(rolledBackZh, 'warning', '保留昨日版本');

    const rolledBackEn = extractLatestSyncCardHtml(renderStatusHtml(rolledBackStatus, 'en'));
    assertBadgeWithTone(rolledBackEn, 'warning', 'Rolled Back');
    assertBadgeWithTone(rolledBackEn, 'warning', 'Retained Previous Version');
  });

  test('accepts deprecated renderAuditFilterBar prop without invoking it and mounts cleanly in DOM', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevIntersectionObserver = Object.getOwnPropertyDescriptor(g, 'IntersectionObserver');
    let dom: MinimalDom | null = null;
    let root: Root | null = null;
    let auditBarInvocations = 0;

    try {
      dom = installMinimalDom({ lang: 'zh' });
      Object.defineProperty(g, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: class FakeIntersectionObserver {
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      });
      root = createRoot(dom.rootContainer as unknown as Element);

      const status = makeStatus({
        latestBatch: makeBatch({
          fallbackToRetained: true,
          isSynthetic: true,
        }),
      });

      await act(async () => {
        root!.render(
          React.createElement(TimezoneProvider, {
            preference: 'Asia/Shanghai',
            children: React.createElement(AppStatusPage, {
              plugin: BATCH_DOMAIN_PLUGIN,
              locale: 'zh',
              onToggleLocale: () => {},
              isAuthenticated: true,
              onBack: () => {},
              initialStatus: status,
              skipInitialFetch: true,
              renderAuditFilterBar: (control) => {
                auditBarInvocations += 1;
                return control;
              },
            }),
          }),
        );
      });

      assert.equal(auditBarInvocations, 0, 'Deprecated renderAuditFilterBar must not be rendered');
      const card = dom.document.body.querySelector('[data-testid="status-latest-sync-card"]');
      assert.ok(card, 'status-latest-sync-card must mount in DOM');
      const okBanner = dom.document.body.querySelector('[data-testid="latest-sync-ok"]');
      assert.ok(okBanner, 'latest-sync-ok must mount in DOM');
      assert.equal(dom.document.body.querySelector('[data-testid="audit-filter-all"]'), null);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      if (prevIntersectionObserver) {
        Object.defineProperty(g, 'IntersectionObserver', prevIntersectionObserver);
      } else {
        Reflect.deleteProperty(g, 'IntersectionObserver');
      }
      dom?.cleanup();
    }
  });

  test('StatusPage.module.css has zero hardcoded hex colors, zero unused classes, zero undefined tokens, and high-contrast support', () => {
    const css = readFileSync(
      resolve(REPO_ROOT, 'packages/bi-shell/src/pages/StatusPage.module.css'),
      'utf8',
    );
    const tsx = readFileSync(
      resolve(REPO_ROOT, 'packages/bi-shell/src/pages/StatusPage.tsx'),
      'utf8',
    );

    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'Must not contain hardcoded hex colors');
    assert.ok(css.includes('data-contrast="high"'), 'Must include high-contrast rules');

    const definedClasses = new Set(
      Array.from(css.matchAll(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g), (m) => m[1]!),
    );
    const usedClasses = new Set(
      Array.from(tsx.matchAll(/styles\.([a-zA-Z_][a-zA-Z0-9_-]*)/g), (m) => m[1]!),
    );
    const unusedClasses = Array.from(definedClasses).filter((cls) => !usedClasses.has(cls));
    const missingClasses = Array.from(usedClasses).filter((cls) => !definedClasses.has(cls));
    assert.deepEqual(unusedClasses, [], `Found unused CSS classes: ${unusedClasses.join(', ')}`);
    assert.deepEqual(missingClasses, [], `Found missing CSS classes: ${missingClasses.join(', ')}`);

    const uiKitCss = collectCssFiles(resolve(REPO_ROOT, 'packages/ui-kit/src'))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    const definedTokens = new Set(
      Array.from(uiKitCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g), (m) => m[1]!),
    );
    const referencedTokens = Array.from(
      new Set(Array.from(css.matchAll(/(--[a-zA-Z0-9_-]+)/g), (m) => m[1]!)),
    );
    const undefinedTokens = referencedTokens.filter((token) => !definedTokens.has(token));
    assert.deepEqual(
      undefinedTokens,
      [],
      `Found undefined CSS tokens: ${undefinedTokens.join(', ')}`,
    );
  });
});
