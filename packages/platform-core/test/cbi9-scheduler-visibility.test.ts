import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import type {
  AdminSchedulerStatusResponse,
  ApiDomainExtension,
  ColumnWhitelist,
  SchedulerLedgerStatus,
} from '@local-bi/contracts';
import {
  assertSafeIsoDate,
  assertSafeLakeIdentifier,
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

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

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

describe('CBI-9 Scheduler & Daily Report Visibility', () => {
  test('FileReleasePointerStore reads scheduler ledger and daily report archives safely', () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi9-store-'));
    const outsideRoot = mkdtempSync(join(tmpdir(), 'cbi9-outside-'));
    try {
      const store = new FileReleasePointerStore(lakeRoot);

      assert.throws(() => store.getSchedulerLedgerPath('../escape'), ManifestIntegrityError);
      assert.throws(() => store.getDailyReportsDir('bad/domain'), ManifestIntegrityError);
      for (const badDate of [
        '',
        '../etc',
        '2026-02-30',
        '2025-02-29',
        '2026-13-01',
        '2026-00-10',
        '2026-01-00',
        '2026/12/10',
        '2026-12-10T00:00:00Z',
      ]) {
        assert.throws(() => store.getDailyReportsPath('sample-domain', badDate), ManifestIntegrityError);
      }
      assert.equal(assertSafeIsoDate('2024-02-29'), '2024-02-29');

      assert.deepEqual(store.readSchedulerLedger('sample-domain'), []);
      assert.deepEqual(store.readSchedulerLedger('sample-domain', 0), []);
      assert.deepEqual(store.readSchedulerLedger('sample-domain', -1), []);
      assert.deepEqual(store.readDailyReports('sample-domain', '2026-12-10'), []);
      assert.deepEqual(store.listDailyReportDates('sample-domain'), []);
      assert.deepEqual(store.listDailyReportDates('sample-domain', 0), []);

      mkdirSync(join(lakeRoot, '_control', 'scheduler', 'ledger'), { recursive: true });
      writeFileSync(
        store.getSchedulerLedgerPath('sample-domain'),
        JSON.stringify([
          {
            idempotency_key: 'sample-domain:2026-12-09:1900',
            domain_id: 'sample-domain',
            biz_date: '2026-12-09',
            window_id: '1900',
            run_id: 'run-001',
            batch_id: 'batch-001',
            data_version: 'v1',
            active_version_after: 'v1',
            status: 'SUCCEEDED',
            reports_dispatched: true,
            report_targets_sent: ['executive:all', 'dept:dept_alpha'],
            report_targets_failed: [],
            fallback_to_retained: false,
            blocked_stage: null,
            error: null,
            started_at: '2026-12-09T19:00:00+08:00',
            completed_at: '2026-12-09T19:05:05+08:00',
          },
          {
            idempotencyKey: 'sample-domain:2026-12-10:1900',
            domainId: 'sample-domain',
            bizDate: '2026-12-10',
            windowId: '1900',
            runId: 'run-002',
            batchId: 'batch-002',
            dataVersion: 'v2-rc1',
            activeVersionAfter: 'v1',
            status: 'BLOCKED',
            reportsDispatched: false,
            reportTargetsSent: [],
            reportTargetsFailed: [],
            fallbackToRetained: true,
            blockedStage: 'post_transform',
            error: 'gate_failed',
            startedAt: '2026-12-10T11:00:00Z',
            completedAt: '2026-12-10T11:00:03Z',
          },
        ]),
      );

      const ledgerAll = store.readSchedulerLedger('sample-domain');
      assert.equal(ledgerAll.length, 2);
      assert.equal(ledgerAll[0]!.runId, 'run-002');
      assert.equal(ledgerAll[0]!.status, 'BLOCKED');
      assert.equal(ledgerAll[0]!.fallbackToRetained, true);
      assert.equal(ledgerAll[1]!.runId, 'run-001');
      assert.deepEqual(ledgerAll[1]!.reportTargetsSent, ['executive:all', 'dept:dept_alpha']);
      assert.equal(store.readSchedulerLedger('sample-domain', 1).length, 1);

      const reportsDir = store.getDailyReportsDir('sample-domain');
      mkdirSync(reportsDir, { recursive: true });
      writeFileSync(join(reportsDir, 'README.txt'), 'ignore');
      writeFileSync(join(reportsDir, '2026-02-30.json'), '[]');
      writeFileSync(
        store.getDailyReportsPath('sample-domain', '2026-12-09'),
        JSON.stringify([
          {
            domain_id: 'sample-domain',
            report_date: '2026-12-09',
            target_key: 'dept:dept_alpha',
            report_scope: 'department',
            report_type: 'DAILY',
            data_version: 'v1',
            data_cutoff_date: '2026-12-09',
            is_fallback_yesterday: false,
            is_synthetic: true,
            title: 'Dept Alpha Daily',
            summary: { row_count: 10 },
            rendered_zh: '部门甲日报',
            rendered_en: 'Dept Alpha Report',
            created_at: '2026-12-09T19:01:00+08:00',
          },
        ]),
      );
      writeFileSync(
        store.getDailyReportsPath('sample-domain', '2026-12-10'),
        JSON.stringify([
          {
            domain_id: 'sample-domain',
            report_date: '2026-12-10',
            target_key: 'dept:dept_beta',
            report_scope: 'department',
            report_type: 'DAILY',
            data_version: 'v1',
            data_cutoff_date: '2026-12-09',
            is_fallback_yesterday: true,
            is_synthetic: true,
            title: 'Dept Beta Daily',
            summary: { row_count: 4 },
            rendered_zh: '部门乙日报',
            rendered_en: 'Dept Beta Report',
            created_at: '2026-12-10T19:01:00+08:00',
          },
          {
            domain_id: 'sample-domain',
            report_date: '2026-12-10',
            target_key: 'executive:all',
            report_scope: 'executive',
            report_type: 'DAILY',
            data_version: 'v1',
            data_cutoff_date: '2026-12-09',
            is_fallback_yesterday: true,
            is_synthetic: true,
            title: 'Executive Daily',
            summary: { total_rows: 14 },
            rendered_zh: '管理层日报',
            rendered_en: 'Executive Report',
            created_at: '2026-12-10T19:01:00+08:00',
          },
        ]),
      );

      assert.deepEqual(store.listDailyReportDates('sample-domain'), ['2026-12-10', '2026-12-09']);
      assert.deepEqual(store.listDailyReportDates('sample-domain', 1), ['2026-12-10']);

      const dec10Reports = store.readDailyReports('sample-domain', '2026-12-10');
      assert.equal(dec10Reports.length, 2);
      assert.equal(dec10Reports[0]!.reportScope, 'executive');
      assert.equal(dec10Reports[0]!.targetKey, 'executive:all');
      assert.equal(dec10Reports[0]!.isFallbackYesterday, true);
      assert.equal(dec10Reports[1]!.reportScope, 'department');
      assert.equal(dec10Reports[1]!.targetKey, 'dept:dept_beta');

      const outsideFile = join(outsideRoot, 'outside.json');
      writeFileSync(outsideFile, '[]');
      symlinkSync(outsideFile, store.getSchedulerLedgerPath('symlink-domain'));
      assert.throws(() => store.readSchedulerLedger('symlink-domain'), ManifestIntegrityError);

      symlinkSync(
        store.getSchedulerLedgerPath('sample-domain'),
        store.getSchedulerLedgerPath('internal-symlink-domain'),
      );
      assert.throws(() => store.readSchedulerLedger('internal-symlink-domain'), ManifestIntegrityError);

      symlinkSync(outsideFile, store.getDailyReportsPath('sample-domain', '2026-12-11'));
      assert.throws(
        () => store.readDailyReports('sample-domain', '2026-12-11'),
        ManifestIntegrityError,
      );
      assert.deepEqual(store.listDailyReportDates('sample-domain'), ['2026-12-10', '2026-12-09']);

      const escapeDir = join(outsideRoot, 'escape-reports');
      mkdirSync(escapeDir, { recursive: true });
      writeFileSync(join(escapeDir, '2026-12-10.json'), '[]');
      symlinkSync(escapeDir, store.getDailyReportsDir('dir-symlink-domain'));
      assert.throws(() => store.listDailyReportDates('dir-symlink-domain'), ManifestIntegrityError);
      assert.throws(
        () => store.readDailyReports('dir-symlink-domain', '2026-12-10'),
        ManifestIntegrityError,
      );
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  test('GET /api/control/scheduler-status enforces RBAC, validates query params, and returns ledger + reports', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi9-server-'));
    const storage = new InMemoryObjectStorageAdapter({ bucket: 'test-bucket', prefix: 'lakehouse' });
    const controlPlane = new InMemoryControlPlaneStore();
    const fileStore = new FileReleasePointerStore(lakeRoot);

    mkdirSync(join(lakeRoot, '_control', 'scheduler', 'ledger'), { recursive: true });
    mkdirSync(fileStore.getDailyReportsDir(DEMO_EXTENSION.domainId), { recursive: true });

    writeFileSync(
      fileStore.getSchedulerLedgerPath(DEMO_EXTENSION.domainId),
      JSON.stringify([
        {
          idempotency_key: 'sample-domain:2026-12-09:1900',
          domain_id: DEMO_EXTENSION.domainId,
          biz_date: '2026-12-09',
          window_id: '1900',
          run_id: 'run-20261209',
          batch_id: 'batch-001',
          data_version: 'v1',
          active_version_after: 'v1',
          status: 'SUCCEEDED',
          reports_dispatched: true,
          report_targets_sent: ['executive:all'],
          report_targets_failed: [],
          fallback_to_retained: false,
          blocked_stage: null,
          error: null,
          started_at: '2026-12-09T19:00:00+08:00',
          completed_at: '2026-12-09T19:05:01+08:00',
        },
        {
          idempotency_key: 'sample-domain:2026-12-10:1900',
          domain_id: DEMO_EXTENSION.domainId,
          biz_date: '2026-12-10',
          window_id: '1900',
          run_id: 'run-20261210',
          batch_id: 'batch-002',
          data_version: 'v2',
          active_version_after: 'v2',
          status: 'SUCCEEDED',
          reports_dispatched: true,
          report_targets_sent: ['executive:all', 'dept:dept_alpha'],
          report_targets_failed: [],
          fallback_to_retained: false,
          blocked_stage: null,
          error: null,
          started_at: '2026-12-10T19:00:00+08:00',
          completed_at: '2026-12-10T19:05:02+08:00',
        },
      ]),
    );

    writeFileSync(
      fileStore.getDailyReportsPath(DEMO_EXTENSION.domainId, '2026-12-09'),
      JSON.stringify([
        {
          domain_id: DEMO_EXTENSION.domainId,
          report_date: '2026-12-09',
          target_key: 'executive:all',
          report_scope: 'executive',
          report_type: 'DAILY',
          data_version: 'v1',
          data_cutoff_date: '2026-12-09',
          is_fallback_yesterday: false,
          is_synthetic: true,
          title: '2026-12-09 Executive',
          summary: { count: 10 },
          rendered_zh: '昨日管理层日报',
          rendered_en: 'Yesterday Executive',
          created_at: '2026-12-09T19:02:00+08:00',
        },
      ]),
    );
    writeFileSync(
      fileStore.getDailyReportsPath(DEMO_EXTENSION.domainId, '2026-12-10'),
      JSON.stringify([
        {
          domain_id: DEMO_EXTENSION.domainId,
          report_date: '2026-12-10',
          target_key: 'executive:all',
          report_scope: 'executive',
          report_type: 'DAILY',
          data_version: 'v2',
          data_cutoff_date: '2026-12-10',
          is_fallback_yesterday: false,
          is_synthetic: true,
          title: '2026-12-10 Executive',
          summary: { count: 12 },
          rendered_zh: '今日管理层日报',
          rendered_en: 'Today Executive',
          created_at: '2026-12-10T19:02:00+08:00',
        },
      ]),
    );

    await controlPlane.promoteReleasePointer({
      domainId: DEMO_EXTENSION.domainId,
      targetVersion: 'v2',
      manifestPath: 'lake/v=v2/release-manifest.json',
      storageBackend: 'memory',
      storageBucket: 'test-bucket',
      storagePrefix: 'lakehouse',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      switchedBy: 'etl-scheduler',
      reason: 'daily batch',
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

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const unauthRes = await fetch(`${baseUrl}/api/control/scheduler-status`);
      assert.equal(unauthRes.status, 401);

      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const forbiddenRes = await fetch(`${baseUrl}/api/control/scheduler-status`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(forbiddenRes.status, 403);

      const okRes = await fetch(`${baseUrl}/api/control/scheduler-status`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as AdminSchedulerStatusResponse;
      assert.equal(body.ok, true);
      assert.equal(body.domainId, DEMO_EXTENSION.domainId);
      assert.deepEqual(body.window, {
        windowId: '1900',
        timezone: 'Asia/Shanghai',
        batchStartHhmm: '19:00',
        reportDispatchHhmm: '19:00',
      });
      assert.equal(body.activeVersion, 'v2');
      assert.equal(body.latestRun?.runId, 'run-20261210');
      assert.equal(body.runs.length, 2);
      assert.deepEqual(body.availableReportDates, ['2026-12-10', '2026-12-09']);
      assert.equal(body.selectedReportDate, '2026-12-10');
      assert.equal(body.reports.length, 1);
      assert.equal(body.reports[0]!.title, '2026-12-10 Executive');

      const filteredRes = await fetch(
        `${baseUrl}/api/control/scheduler-status?limit=1&reportDate=2026-12-09`,
        { headers: { authorization: `Bearer ${admin.accessToken}` } },
      );
      assert.equal(filteredRes.status, 200);
      const filtered = (await filteredRes.json()) as AdminSchedulerStatusResponse;
      assert.equal(filtered.runs.length, 1);
      assert.equal(filtered.runs[0]!.runId, 'run-20261210');
      assert.equal(filtered.selectedReportDate, '2026-12-09');
      assert.equal(filtered.reports[0]!.title, '2026-12-09 Executive');

      for (const badQuery of [
        '?limit=0',
        '?limit=101',
        '?limit=-1',
        '?limit=abc',
        '?reportDate=2026-02-30',
        '?reportDate=../etc',
        '?reportDate=not-a-date',
        '?reportDate=',
      ]) {
        const badRes = await fetch(`${baseUrl}/api/control/scheduler-status${badQuery}`, {
          headers: { authorization: `Bearer ${admin.accessToken}` },
        });
        assert.equal(badRes.status, 400, `Expected 400 for ${badQuery}, got ${badRes.status}`);
      }
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('Declarative scheduler manifests enforce 19:00 Asia/Shanghai cron schedules', () => {
    const configPath = join(REPO_ROOT, 'infra', 'scheduler', 'schedule-config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as {
      window: {
        windowId: string;
        timezone: string;
        batchStartHhmm: string;
        reportDispatchHhmm: string;
      };
      jobs: {
        dailyBatch: { schedule: string; timeZone: string; command: string[] };
        reportPush: { schedule: string; timeZone: string; command: string[] };
      };
    };

    assert.equal(config.window.windowId, '1900');
    assert.equal(config.window.timezone, 'Asia/Shanghai');
    assert.equal(config.window.batchStartHhmm, '19:00');
    assert.equal(config.window.reportDispatchHhmm, '19:00');
    assert.equal(config.jobs.dailyBatch.schedule, '0 19 * * *');
    assert.equal(config.jobs.dailyBatch.timeZone, 'Asia/Shanghai');
    assert.equal(config.jobs.dailyBatch.command.includes('--no-push-reports'), false);
    assert.equal(config.jobs.reportPush.schedule, '15 19 * * *');
    assert.equal(config.jobs.reportPush.timeZone, 'Asia/Shanghai');

    const batchYaml = readFileSync(
      join(REPO_ROOT, 'infra', 'scheduler', 'k8s-cronjob-daily-batch.yaml'),
      'utf-8',
    );
    assert.match(batchYaml, /schedule:\s*"0 19 \* \* \*"/);
    assert.match(batchYaml, /timeZone:\s*"Asia\/Shanghai"/);
    assert.match(batchYaml, /concurrencyPolicy:\s*Forbid/);
    assert.match(batchYaml, /daily-run/);
    assert.equal(batchYaml.includes('--no-push-reports'), false);

    const pushYaml = readFileSync(
      join(REPO_ROOT, 'infra', 'scheduler', 'k8s-cronjob-report-push.yaml'),
      'utf-8',
    );
    assert.match(pushYaml, /schedule:\s*"15 19 \* \* \*"/);
    assert.match(pushYaml, /timeZone:\s*"Asia\/Shanghai"/);
    assert.match(pushYaml, /concurrencyPolicy:\s*Forbid/);
    assert.match(pushYaml, /push-report/);
  });

  test('Property (seed 20261210): date/identifier validation and ledger ordering/limit invariants', () => {
    const prng = createPrng(20261210);

    const unsafeChars = ['/', '\\', ' ', '\t', ':', ';', '*', '?'];
    for (let i = 0; i < 120; i += 1) {
      const year = 2000 + Math.floor(prng() * 40);
      const month = 1 + Math.floor(prng() * 12);
      const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const day = 1 + Math.floor(prng() * maxDay);
      const validDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      assert.equal(assertSafeIsoDate(validDate), validDate);
      assert.equal(assertSafeLakeIdentifier(`domain-${validDate}`, 'domainId'), `domain-${validDate}`);

      const badDay = maxDay + 1 + Math.floor(prng() * 5);
      const invalidCalendarDate = `${year}-${String(month).padStart(2, '0')}-${String(badDay).padStart(2, '0')}`;
      assert.throws(() => assertSafeIsoDate(invalidCalendarDate), ManifestIntegrityError);

      const badChar = unsafeChars[Math.floor(prng() * unsafeChars.length)]!;
      const unsafeValue = `${validDate}${badChar}x`;
      assert.throws(() => assertSafeIsoDate(unsafeValue), ManifestIntegrityError);
      assert.throws(() => assertSafeLakeIdentifier(unsafeValue, 'domainId'), ManifestIntegrityError);
      assert.throws(() => assertSafeIsoDate(`../${validDate}`), ManifestIntegrityError);
      assert.throws(() => assertSafeLakeIdentifier(`../${validDate}`, 'domainId'), ManifestIntegrityError);
    }

    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi9-prop-ledger-'));
    try {
      const store = new FileReleasePointerStore(lakeRoot);
      mkdirSync(join(lakeRoot, '_control', 'scheduler', 'ledger'), { recursive: true });
      const statuses: readonly SchedulerLedgerStatus[] = [
        'RUNNING',
        'SUCCEEDED',
        'BLOCKED',
        'FAILED',
      ];

      for (let trial = 0; trial < 25; trial += 1) {
        const count = 1 + Math.floor(prng() * 20);
        const rows: Record<string, unknown>[] = [];
        for (let idx = 0; idx < count; idx += 1) {
          const offsetSec = Math.floor(prng() * 12);
          const startedAt = new Date(Date.UTC(2026, 11, 10, 11, 0, offsetSec)).toISOString();
          const bizDay = 1 + Math.floor(prng() * 28);
          const bizDate = `2026-12-${String(bizDay).padStart(2, '0')}`;
          const runId = `run-${String(idx).padStart(2, '0')}-${Math.floor(prng() * 1000)}`;
          const status = statuses[Math.floor(prng() * statuses.length)]!;
          const useSnake = prng() > 0.5;
          if (useSnake) {
            rows.push({
              idempotency_key: `prop-domain:${bizDate}:1900`,
              domain_id: 'prop-domain',
              biz_date: bizDate,
              window_id: '1900',
              run_id: runId,
              status,
              reports_dispatched: status === 'SUCCEEDED',
              report_targets_sent: ['executive:all'],
              report_targets_failed: [],
              fallback_to_retained: status === 'BLOCKED',
              started_at: startedAt,
              completed_at: startedAt,
            });
          } else {
            rows.push({
              idempotencyKey: `prop-domain:${bizDate}:1900`,
              domainId: 'prop-domain',
              bizDate,
              windowId: '1900',
              runId,
              status,
              reportsDispatched: status === 'SUCCEEDED',
              reportTargetsSent: ['executive:all'],
              reportTargetsFailed: [],
              fallbackToRetained: status === 'BLOCKED',
              startedAt,
              completedAt: startedAt,
            });
          }
        }
        writeFileSync(store.getSchedulerLedgerPath('prop-domain'), JSON.stringify(rows));
        const limit = 1 + Math.floor(prng() * 25);
        const result = store.readSchedulerLedger('prop-domain', limit);
        assert.equal(result.length, Math.min(limit, count));
        for (let i = 1; i < result.length; i += 1) {
          const prev = result[i - 1]!;
          const curr = result[i]!;
          assert.ok(prev.bizDate.localeCompare(curr.bizDate) >= 0);
          if (prev.bizDate === curr.bizDate && prev.windowId === curr.windowId) {
            const tPrev = Date.parse(prev.startedAt);
            const tCurr = Date.parse(curr.startedAt);
            assert.ok(tPrev >= tCurr);
            if (tPrev === tCurr) {
              assert.ok(prev.runId.localeCompare(curr.runId) >= 0);
            }
          }
        }
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
