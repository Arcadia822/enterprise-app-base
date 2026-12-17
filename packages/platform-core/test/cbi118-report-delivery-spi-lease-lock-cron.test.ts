import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  ApiDomainExtension,
  CerbosPrincipal,
  ColumnWhitelist,
  DomainCerbosPolicyBundle,
  ReportDataSnapshot,
  ReportDeliveryAdapter,
  ReportDeliveryPayload,
  ReportRoutineMutateResponse,
  ReportRoutineRecord,
  ReportScheduleLeaseStatus,
  ReportTickSummary,
} from '@local-bi/contracts';
import {
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  PostgresControlPlaneStore,
  ReportDeliveryRegistry,
  assertResolvedHostSafe,
  buildFeishuReportInteractiveCard,
  buildReportLeaseKey,
  computeWebhookSignature,
  createDefaultReportDeliveryRegistry,
  createFeishuReportDeliveryAdapter,
  createPlatformServer,
  createWebhookReportDeliveryAdapter,
  executeReportRoutine,
  isPrivateOrReservedIp,
  loadControlPlaneMigrations,
  resolveAuthConfigFromEnv,
  resolveReportCronSecrets,
  runReportScheduleTick,
  sanitizeDeliveryUrl,
  signFeishuWebhook,
  validateDeliveryUrl,
  verifyReportCronAuthorization,
  type PgPoolLike,
  type PgQueryResult,
  type PgSqlExecutor,
} from '../src/index.ts';

const TEST_SECRET = 'cbi118-report-delivery-lease-cron-secret-0123456789abcdef';
const ORIGIN = 'http://127.0.0.1:3000';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  metric_row: {
    owner_dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
    period: { col: 'period', duckdbType: 'VARCHAR' },
    amount: { col: 'amount', duckdbType: 'DOUBLE' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const SAMPLE_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'sample',
  defaultMenus: ['overview', 'reports'],
  policies: [
    {
      id: 'sample.metric_row',
      kind: 'resource',
      resource: 'metric_row',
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
      ],
    },
  ],
};

function createSampleExtension(): ApiDomainExtension {
  return {
    domainId: 'sample',
    slices: [
      {
        name: 'summary_cube',
        lakeArtifact: 'ads/summary_cube.json',
        wave: 1,
        layer: 'layer1_summary',
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_agg_cube',
        targetKind: 'metric_row',
        orderBy: ['period'],
      },
    ],
    columnWhitelists: SAMPLE_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'ads/summary_cube.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'period DESC',
    },
    cerbos: SAMPLE_CERBOS_BUNDLE,
    reportSnapshotProvider: {
      async computeSnapshot(ctx): Promise<ReportDataSnapshot> {
        const res = await ctx.readAuthorizedSliceRows('summary_cube');
        const total = res.rows.reduce((sum, r) => sum + Number(r.amount ?? 0), 0);
        return {
          domainId: ctx.domainId,
          dataVersion: ctx.dataVersion,
          publishedAt: ctx.publishedAt,
          capturedAt: '2026-12-17T01:00:00.000Z',
          scopeSummary: {
            zh: `版本 ${ctx.dataVersion} · ${res.rows.length} 条`,
            en: `Version ${ctx.dataVersion} · ${res.rows.length} rows`,
          },
          sourcesQueried: ['summary_cube'],
          rowCounts: { summary_cube: res.rows.length },
          metrics: [
            {
              key: 'total_amount',
              label: { zh: '总额', en: 'Total Amount' },
              value: total,
              formattedValue: `${total}`,
              unit: 'units',
              tone: 'positive',
            },
          ],
          sections: [],
        };
      },
    },
  };
}

function seedLake(lakeRoot: string, domainId: string, version = '2026-12-17-001'): void {
  const domainDir = join(lakeRoot, domainId);
  const versionDir = join(domainDir, 'lake', `v=${version}`);
  mkdirSync(join(versionDir, 'ads'), { recursive: true });
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId,
      activeVersion: version,
      previousVersion: null,
      switchedAt: '2026-12-17T00:00:00.000Z',
      manifestPath: `lake/v=${version}/release-manifest.json`,
      isSynthetic: true,
    }),
  );
  writeFileSync(
    join(versionDir, 'release-manifest.json'),
    JSON.stringify({
      domainId,
      dataVersion: version,
      generatedAt: '2026-12-17T00:00:00.000Z',
      artifacts: [
        {
          name: 'summary_cube',
          path: 'ads/summary_cube.json',
          rowCount: 2,
          byteSize: 80,
          sha256: 'test',
          format: 'json',
        },
      ],
    }),
  );
  writeFileSync(
    join(versionDir, 'ads', 'summary_cube.json'),
    JSON.stringify({
      rows: [
        { period: '2026-12', dept_id: 'dept_a', amount: 300, is_synthetic: true },
        { period: '2026-12', dept_id: 'dept_b', amount: 700, is_synthetic: true },
      ],
    }),
  );
}

function createSampleRoutine(overrides: Partial<ReportRoutineRecord> = {}): ReportRoutineRecord {
  return {
    id: 'rtn-cbi118-1',
    domainId: 'sample',
    ownerUserId: 'usr_a',
    name: 'Morning Ops Digest',
    instruction: 'Summarize daily operational metrics',
    schedule: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
    sources: ['summary_cube'],
    destination: 'workspace',
    model: 'auto',
    enabled: true,
    nextRunAt: '2026-12-17T09:00:00.000Z',
    lastRunAt: null,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

function createSampleDeliveryPayload(
  overrides: Partial<ReportDeliveryPayload> = {},
): ReportDeliveryPayload {
  const routine = overrides.routine ?? createSampleRoutine();
  return {
    runId: 'run_cbi118_001',
    routine,
    trigger: 'schedule',
    status: 'success',
    dataVersion: '2026-12-17-001',
    publishedAt: '2026-12-17T08:00:00.000Z',
    startedAt: '2026-12-17T09:00:00.000Z',
    completedAt: '2026-12-17T09:00:02.000Z',
    summary: 'Total Amount reached 1000 across 2 rows.',
    snapshot: {
      domainId: 'sample',
      dataVersion: '2026-12-17-001',
      publishedAt: '2026-12-17T08:00:00.000Z',
      capturedAt: '2026-12-17T09:00:01.000Z',
      scopeSummary: { zh: '测试范围', en: 'Test scope' },
      sourcesQueried: ['summary_cube'],
      rowCounts: { summary_cube: 2 },
      metrics: [
        {
          key: 'total_amount',
          label: { zh: '总额', en: 'Total Amount' },
          value: 1000,
          formattedValue: '1,000',
          unit: 'units',
          tone: 'positive',
        },
      ],
      sections: [],
    },
    analysis: {
      title: 'Morning Ops Digest',
      summary: 'Total Amount reached 1000 across 2 rows.',
      markdown: '# Morning Ops Digest\n\n- Total Amount: 1,000',
      highlights: ['Total Amount: 1,000', 'All sources healthy'],
      provider: null,
      model: null,
      aiMode: 'structured_fallback',
    },
    ...overrides,
  };
}

interface FakeLeaseRow {
  lease_key: string;
  domain_id: string;
  routine_id: string;
  scheduled_slot: string;
  owner_id: string;
  fence_token: number;
  status: ReportScheduleLeaseStatus;
  acquired_at: string;
  expires_at: string;
  completed_at: string | null;
  run_id: string | null;
  last_error: string | null;
  updated_at: string;
}

function createFakeLeasePgPool(): {
  readonly pool: PgPoolLike;
  readonly routines: Map<string, Record<string, unknown>>;
  readonly runs: Map<string, Record<string, unknown>>;
  readonly leases: Map<string, FakeLeaseRow>;
} {
  const routines = new Map<string, Record<string, unknown>>();
  const runs = new Map<string, Record<string, unknown>>();
  const leases = new Map<string, FakeLeaseRow>();

  const execQuery = async <TRow = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<TRow>> => {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('INSERT INTO control.report_routines')) {
      const id = String(params[0]);
      const row = {
        id,
        domain_id: params[1],
        owner_user_id: params[2],
        name: params[3],
        instruction: params[4],
        schedule_json: JSON.parse(String(params[5])),
        sources_json: JSON.parse(String(params[6])),
        destination: params[7],
        model: params[8],
        enabled: params[9],
        next_run_at: params[10],
        last_run_at: params[11],
        created_at: params[12],
        updated_at: params[13],
      };
      routines.set(id, row);
      return { rows: [row as unknown as TRow], rowCount: 1 };
    }

    if (
      normalized.startsWith('SELECT') &&
      normalized.includes('FROM control.report_routines WHERE id = $1')
    ) {
      const row = routines.get(String(params[0]));
      return { rows: row ? [row as unknown as TRow] : [], rowCount: row ? 1 : 0 };
    }

    if (
      normalized.startsWith('SELECT') &&
      normalized.includes('FROM control.report_routines WHERE domain_id = $1 AND enabled = TRUE')
    ) {
      const nowMs = Date.parse(String(params[1]));
      const matched = Array.from(routines.values()).filter(
        (r) =>
          r.domain_id === params[0] &&
          r.enabled === true &&
          r.next_run_at !== null &&
          Date.parse(String(r.next_run_at)) <= nowMs,
      );
      return { rows: matched as unknown as TRow[], rowCount: matched.length };
    }

    if (normalized.startsWith('DELETE FROM control.report_routines')) {
      const id = String(params[0]);
      routines.delete(id);
      for (const [leaseKey, lease] of leases.entries()) {
        if (lease.routine_id === id) leases.delete(leaseKey);
      }
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith('INSERT INTO control.report_schedule_leases')) {
      const leaseKey = String(params[0]);
      const domainId = String(params[1]);
      const routineId = String(params[2]);
      const scheduledSlot = new Date(Date.parse(String(params[3]))).toISOString();
      const ownerId = String(params[4]);
      const isExplicitNow = params.length >= 7;
      const nowMsVal = isExplicitNow ? Date.parse(String(params[5])) : Date.now();
      const nowIso = new Date(nowMsVal).toISOString();
      const expiresAt = isExplicitNow
        ? new Date(Date.parse(String(params[6]))).toISOString()
        : new Date(nowMsVal + Number(params[5])).toISOString();

      const routineRow = routines.get(routineId);
      if (!routineRow) {
        const err = new Error('insert or update violates foreign key constraint') as Error & {
          code: string;
        };
        err.code = '23503';
        throw err;
      }

      // Enforce UNIQUE (routine_id, scheduled_slot) for distinct lease_key
      for (const [k, existing] of leases.entries()) {
        if (
          k !== leaseKey &&
          existing.routine_id === routineId &&
          existing.scheduled_slot === scheduledSlot
        ) {
          const err = new Error('duplicate key value violates unique constraint') as Error & {
            code: string;
          };
          err.code = '23505';
          throw err;
        }
      }

      const existing = leases.get(leaseKey);
      let nextFenceToken = 1;
      if (existing) {
        const tupleMatch =
          existing.domain_id === domainId &&
          existing.routine_id === routineId &&
          existing.scheduled_slot === scheduledSlot;
        const canTakeOver =
          tupleMatch &&
          existing.status === 'acquired' &&
          Date.parse(existing.expires_at) <= Date.parse(nowIso);
        if (!canTakeOver) {
          return { rows: [], rowCount: 0 };
        }
        nextFenceToken = existing.fence_token + 1;
      }

      const nextRow: FakeLeaseRow = {
        lease_key: leaseKey,
        domain_id: domainId,
        routine_id: routineId,
        scheduled_slot: scheduledSlot,
        owner_id: ownerId,
        fence_token: nextFenceToken,
        status: 'acquired',
        acquired_at: nowIso,
        expires_at: expiresAt,
        completed_at: null,
        run_id: null,
        last_error: null,
        updated_at: nowIso,
      };
      leases.set(leaseKey, nextRow);
      return { rows: [{ ...nextRow } as unknown as TRow], rowCount: 1 };
    }

    if (normalized.startsWith('UPDATE control.report_schedule_leases')) {
      const leaseKey = String(params[0]);
      const ownerId = String(params[1]);
      const status = params[2] as ReportScheduleLeaseStatus;
      const completedAt = String(params[3]);
      const runId = (params[4] as string | null) ?? null;
      const lastError = (params[5] as string | null) ?? null;
      const expectedFence = params.length >= 7 ? Number(params[6]) : undefined;
      const existing = leases.get(leaseKey);
      if (
        !existing ||
        existing.owner_id !== ownerId ||
        existing.status !== 'acquired' ||
        (expectedFence !== undefined && existing.fence_token !== expectedFence)
      ) {
        return { rows: [], rowCount: 0 };
      }
      const updated: FakeLeaseRow = {
        ...existing,
        status,
        completed_at: completedAt,
        run_id: runId,
        last_error: lastError,
        updated_at: completedAt,
      };
      leases.set(leaseKey, updated);
      return { rows: [{ ...updated } as unknown as TRow], rowCount: 1 };
    }

    if (normalized.startsWith('DELETE FROM control.report_schedule_leases')) {
      const leaseKey = String(params[0]);
      const ownerId = String(params[1]);
      const expectedFence = params.length >= 3 ? Number(params[2]) : undefined;
      const existing = leases.get(leaseKey);
      if (
        !existing ||
        existing.owner_id !== ownerId ||
        existing.status !== 'acquired' ||
        (expectedFence !== undefined && existing.fence_token !== expectedFence)
      ) {
        return { rows: [], rowCount: 0 };
      }
      leases.delete(leaseKey);
      return { rows: [], rowCount: 1 };
    }

    if (
      normalized.startsWith('SELECT') &&
      normalized.includes('FROM control.report_schedule_leases WHERE lease_key = $1 OR')
    ) {
      const leaseKey = String(params[0]);
      const routineId = String(params[1]);
      const scheduledSlot = new Date(Date.parse(String(params[2]))).toISOString();
      const byKey = leases.get(leaseKey);
      if (byKey) {
        return { rows: [{ ...byKey } as unknown as TRow], rowCount: 1 };
      }
      for (const lease of leases.values()) {
        if (lease.routine_id === routineId && lease.scheduled_slot === scheduledSlot) {
          return { rows: [{ ...lease } as unknown as TRow], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    if (
      normalized.startsWith('SELECT') &&
      normalized.includes('FROM control.report_schedule_leases WHERE lease_key = $1')
    ) {
      const existing = leases.get(String(params[0]));
      return { rows: existing ? [{ ...existing } as unknown as TRow] : [], rowCount: existing ? 1 : 0 };
    }

    if (normalized.startsWith('INSERT INTO control.report_runs')) {
      const runId = String(params[0]);
      const row = {
        run_id: runId,
        routine_id: params[1],
        domain_id: params[2],
        owner_user_id: params[3],
        trigger_kind: params[4],
        status: params[5],
        summary: params[6],
        snapshot_json: params[7] === null ? null : JSON.parse(String(params[7])),
        analysis_json: params[8] === null ? null : JSON.parse(String(params[8])),
        ai_mode: params[9],
        model: params[10],
        started_at: params[11],
        completed_at: params[12],
        duration_ms: params[13],
        error: params[14],
        delivery_json: params[15] == null ? null : JSON.parse(String(params[15])),
      };
      runs.set(runId, row);
      return { rows: [row as unknown as TRow], rowCount: 1 };
    }

    if (normalized.startsWith('UPDATE control.report_routines SET last_run_at')) {
      const id = String(params[0]);
      const existing = routines.get(id);
      if (!existing) return { rows: [], rowCount: 0 };
      const next = {
        ...existing,
        last_run_at: params[1] ?? existing.last_run_at,
        next_run_at: params[2],
        updated_at: params[3],
      };
      routines.set(id, next);
      return { rows: [next as TRow], rowCount: 1 };
    }

    throw new Error(`Unexpected SQL in fake lease PG pool: ${normalized}`);
  };

  const executor: PgSqlExecutor = { query: execQuery };
  const pool: PgPoolLike = {
    query: execQuery,
    async withTransaction<T>(fn: (tx: PgSqlExecutor) => Promise<T>): Promise<T> {
      return fn(executor);
    },
  };
  return { pool, routines, runs, leases };
}

function extractCookiePair(setCookies: readonly string[], name: string): string {
  for (const header of setCookies) {
    const first = header.split(';', 1)[0]?.trim() ?? '';
    if (first.startsWith(`${name}=`)) {
      return first;
    }
  }
  throw new Error(`Cookie "${name}" not found`);
}

async function loginMockAdmin(
  baseUrl: string,
): Promise<{ readonly cookie: string; readonly userId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ personaId: 'synth-admin' }),
  });
  assert.equal(res.status, 200);
  const payload = (await res.json()) as { readonly user: { readonly userId: string } };
  const setCookies = res.headers.getSetCookie?.() ?? [];
  return { cookie: extractCookiePair(setCookies, 'bi_sid'), userId: payload.user.userId };
}

describe('CBI-118: ReportDeliveryAdapter SPI, Built-in Adapters, DB Lease Locks & Authenticated Cron Tick', () => {
  test('1. Migration 0011_report_schedule_leases.sql is idempotent, domain-agnostic, and enforces 0010 role grants', () => {
    const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
    const migrations = loadControlPlaneMigrations(join(repoRoot, 'db/migrations'));
    const mig0011 = migrations.find((m) => m.fileName === '0011_report_schedule_leases.sql');
    assert.ok(mig0011, 'Expected db/migrations/0011_report_schedule_leases.sql to be loaded');

    const sql = readFileSync(join(repoRoot, 'db/migrations/0011_report_schedule_leases.sql'), 'utf8');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS control\.report_schedule_leases/);
    assert.match(sql, /lease_key TEXT PRIMARY KEY/);
    assert.match(sql, /routine_id TEXT NOT NULL REFERENCES control\.report_routines \(id\) ON DELETE CASCADE/);
    assert.match(sql, /UNIQUE \(routine_id, scheduled_slot\)/);
    assert.match(sql, /CHECK \(status IN \('acquired', 'completed', 'failed'\)\)/);
    assert.match(sql, /fence_token BIGINT NOT NULL DEFAULT 1/);
    assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_report_schedule_leases_domain_slot/);
    assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_report_schedule_leases_status_expires/);
    assert.match(sql, /ALTER TABLE control\.report_runs\s+ADD COLUMN IF NOT EXISTS delivery_json JSONB/);

    // Verify 0010 least-privilege role split: app_control_rw ONLY, revoked from PUBLIC & analytics/domain/etl roles
    assert.match(sql, /REVOKE ALL PRIVILEGES ON control\.report_schedule_leases FROM PUBLIC;/);
    assert.match(
      sql,
      /GRANT SELECT, INSERT, UPDATE, DELETE ON control\.report_schedule_leases TO app_control_rw;/,
    );
    assert.match(sql, /REVOKE ALL PRIVILEGES ON control\.report_schedule_leases FROM app_domain_rw;/);
    assert.match(sql, /REVOKE ALL PRIVILEGES ON control\.report_schedule_leases FROM bi_analytics_ro;/);
    assert.match(sql, /REVOKE ALL PRIVILEGES ON control\.report_schedule_leases FROM bi_readonly;/);
    assert.match(sql, /REVOKE ALL PRIVILEGES ON control\.report_schedule_leases FROM etl_writer;/);
    assert.equal(
      /GRANT[^;]*TO (bi_readonly|bi_analytics_ro|app_domain_rw|etl_writer)/i.test(sql),
      false,
      'Non-control roles must never receive grants on control.report_schedule_leases',
    );
  });

  test('2. Webhook adapter: HMAC-SHA256 signing, custom headers, strict SSRF & DNS-rebinding guards, timeout & real local HTTP delivery', async () => {
    // (a) SSRF guard blocks loopback, link-local, RFC1918, cloud metadata, IPv6 private/mapped, bad schemes, embedded credentials
    const blockedUrls = [
      'http://127.0.0.1:8080/hook',
      'http://127.0.0.5/hook',
      'http://localhost/hook',
      'http://api.localhost/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.42/hook',
      'http://172.16.1.2/hook',
      'http://192.168.1.50/hook',
      'http://100.64.0.1/hook',
      'http://0.0.0.0/hook',
      'http://[::1]/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://[::ffff:169.254.169.254]/hook',
      'http://[::ffff:0:127.0.0.1]/hook',
      'http://[64:ff9b:1::1]/hook',
      'http://[2002:a9fe:a9fe::1]/hook',
      'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/hook',
      'http://[2001:db8::1]/hook',
      'http://[fe80::1]/hook',
      'http://[fc00::1]/hook',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://db.internal/hook',
      'file:///etc/passwd',
      'ftp://hooks.example.com/report',
      'https://user:pass@hooks.example.com/report',
    ];
    for (const url of blockedUrls) {
      const check = validateDeliveryUrl(url);
      assert.equal(check.ok, false, `Expected SSRF guard to block ${url}`);
    }
    assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
    assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:10.0.0.1'), true);
    assert.equal(sanitizeDeliveryUrl('https://open.feishu.cn/open-apis/bot/v2/hook/tok-abc?k=1'), 'https://open.feishu.cn/open-apis/bot/v2/hook/[REDACTED]?[REDACTED]');

    // (b) DNS rebinding protection blocks hostname resolving to private/metadata IP
    const rebindCheck = await assertResolvedHostSafe('rebind.example.com', {
      resolveHostname: async () => ['93.184.216.34', '169.254.169.254'],
    });
    assert.equal(rebindCheck.ok, false);
    const rebindAdapter = createWebhookReportDeliveryAdapter({
      resolveHostname: async () => ['127.0.0.1'],
    });
    const rebindRes = await rebindAdapter.deliver(
      createSampleDeliveryPayload(),
      { channel: 'webhook', url: 'https://rebind.example.com/hook' },
      {
        domainId: 'sample',
        idempotencyKey: 'idem-rebind',
        fetchImpl: async () => {
          throw new Error('fetch should not be called on blocked DNS rebinding');
        },
      },
    );
    assert.equal(rebindRes.status, 'failed');
    assert.match(rebindRes.error ?? '', /SSRF guard blocked/i);

    // (c) Forbidden / CRLF / case-insensitive protocol collision headers rejected
    const webhookAdapter = createWebhookReportDeliveryAdapter();
    assert.equal(
      webhookAdapter.validateTarget({
        channel: 'webhook',
        url: 'https://hooks.example.com/report',
        headers: { Host: 'evil.example' },
      }).valid,
      false,
    );
    assert.equal(
      webhookAdapter.validateTarget({
        channel: 'webhook',
        url: 'https://hooks.example.com/report',
        headers: { 'X-Report-Signature-256': 'sha256=spoofed' },
      }).valid,
      false,
    );
    assert.equal(
      webhookAdapter.validateTarget({
        channel: 'webhook',
        url: 'https://hooks.example.com/report',
        headers: { 'Content-Type': 'text/plain' },
      }).valid,
      false,
    );
    assert.equal(
      webhookAdapter.validateTarget({
        channel: 'webhook',
        recipient: 'ftp://evil.example/hook',
      }).valid,
      false,
    );
    assert.equal(
      webhookAdapter.validateTarget({
        channel: 'webhook',
        url: 'https://hooks.example.com/report',
        headers: { 'X-Custom': 'bad\r\nInjected: yes' },
      }).valid,
      false,
    );
    assert.equal(
      sanitizeDeliveryUrl('https://hooks.slack.com/services/T000/B000/secretTok123'),
      'https://hooks.slack.com/services/[REDACTED]',
    );

    // (d) Real loopback HTTP server with explicit allowPrivateNetworkUrls: true verifies HMAC-SHA256 + custom headers + timeout
    let capturedHeaders: Record<string, string | string[] | undefined> = {};
    let capturedRawBody = '';
    let delayMs = 0;

    const sinkServer: Server = createServer(async (req, res) => {
      capturedHeaders = req.headers;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      }
      capturedRawBody = Buffer.concat(chunks).toString('utf8');
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, messageId: 'wh_msg_42' }));
    });
    await new Promise<void>((resolve) => sinkServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = sinkServer.address();
    assert.ok(addr && typeof addr !== 'string');
    const localWebhookUrl = `http://127.0.0.1:${addr.port}/ingest?token=secret-query-val`;

    try {
      const secret = 'whsec_test_hmac_key_999';
      const fixedNowMs = Date.parse('2026-12-17T09:00:05.000Z');
      const registry = createDefaultReportDeliveryRegistry({
        webhook: { allowPrivateNetworkUrls: true },
      });

      const delivered = await registry.deliver(
        createSampleDeliveryPayload(),
        {
          channel: 'webhook',
          url: localWebhookUrl,
          secret,
          headers: { 'X-Tenant-Trace': 'trace-118' },
        },
        {
          domainId: 'sample',
          idempotencyKey: 'sample:rtn-cbi118-1:2026-12-17T09:00:00.000Z',
          nowMs: () => fixedNowMs,
          allowPrivateNetworkUrls: true,
        },
      );
      assert.equal(delivered.status, 'delivered');
      assert.equal(delivered.statusCode, 200);
      assert.equal(delivered.messageId, 'wh_msg_42');
      assert.equal(delivered.endpointSanitized?.includes('secret-query-val'), false);
      assert.equal(capturedHeaders['x-tenant-trace'], 'trace-118');
      assert.equal(
        capturedHeaders['x-report-idempotency-key'],
        'sample:rtn-cbi118-1:2026-12-17T09:00:00.000Z',
      );
      const expectedTs = String(Math.floor(fixedNowMs / 1000));
      assert.equal(capturedHeaders['x-report-timestamp'], expectedTs);
      assert.equal(
        capturedHeaders['x-report-signature-256'],
        computeWebhookSignature(secret, expectedTs, capturedRawBody),
      );

      // Timeout returns structured failed result without leaking secret
      delayMs = 250;
      const timedOut = await registry.deliver(
        createSampleDeliveryPayload(),
        { channel: 'webhook', url: localWebhookUrl, secret },
        {
          domainId: 'sample',
          idempotencyKey: 'idem-timeout',
          timeoutMs: 60,
          allowPrivateNetworkUrls: true,
        },
      );
      assert.equal(timedOut.status, 'failed');
      assert.equal(timedOut.error?.includes(secret), false);
      assert.equal(timedOut.error?.includes('secret-query-val'), false);
    } finally {
      sinkServer.closeAllConnections?.();
      await new Promise<void>((resolve) => sinkServer.close(() => resolve()));
    }
  });

  test('3. Feishu adapter (webhook card + signing + IM mode), custom domain adapter registration & engine dispatch', async () => {
    const fixedNowMs = Date.parse('2026-12-17T09:00:10.000Z');
    const feishuSecret = 'feishu_sign_secret_xyz';
    const feishuHookUrl = 'https://open.feishu.cn/open-apis/bot/v2/hook/hook-tok-secret-888';

    let feishuSentBody: Record<string, unknown> | null = null;
    const feishuAdapter = createFeishuReportDeliveryAdapter({
      resolveHostname: async () => ['93.184.216.34'],
    });
    const payload = createSampleDeliveryPayload();

    const card = buildFeishuReportInteractiveCard(payload);
    assert.equal(typeof card.header, 'object');

    // (a0) Feishu P0 regressions: untrusted host rejected, explicit recipient never hijacked to webhook, global secret never leaked to caller URL
    assert.equal(
      feishuAdapter.validateTarget(
        { channel: 'feishu', url: 'https://evil.example.com/hook/fake' },
        { env: { REPORT_FEISHU_WEBHOOK_SECRET: 'global-secret-must-not-leak' } },
      ).valid,
      false,
    );
    let capturedCallerHookBody: Record<string, unknown> | null = null;
    const noLeakRes = await feishuAdapter.deliver(
      payload,
      { channel: 'feishu', url: feishuHookUrl },
      {
        domainId: 'sample',
        idempotencyKey: 'idem-no-global-secret-leak',
        env: { REPORT_FEISHU_WEBHOOK_SECRET: 'global-secret-must-not-leak' },
        nowMs: () => fixedNowMs,
        fetchImpl: async (_url, init) => {
          capturedCallerHookBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return new Response(JSON.stringify({ code: 0 }), { status: 200 });
        },
      },
    );
    assert.equal(noLeakRes.status, 'delivered');
    assert.equal(
      capturedCallerHookBody?.['sign'],
      undefined,
      'Global env webhook secret must NEVER be attached to caller-supplied target.url',
    );
    // Explicit IM recipient routes to IM even when REPORT_FEISHU_WEBHOOK_URL is set in env
    let imCalledInsteadOfWebhook = false;
    const recipientRouteRes = await feishuAdapter.deliver(
      payload,
      { channel: 'feishu', recipient: 'open_id:ou_scoped_user' },
      {
        domainId: 'sample',
        idempotencyKey: 'idem-im-priority',
        env: {
          REPORT_FEISHU_WEBHOOK_URL: feishuHookUrl,
          FEISHU_APP_ID: 'cli_test_app',
          FEISHU_APP_SECRET: 'app_secret_hidden',
        },
        fetchImpl: async (url) => {
          const urlStr = String(url);
          if (urlStr.includes('/bot/v2/hook/')) {
            throw new Error('Explicit IM recipient must NEVER be hijacked into global webhook!');
          }
          if (urlStr.includes('tenant_access_token')) {
            return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-tok' }), {
              status: 200,
            });
          }
          imCalledInsteadOfWebhook = true;
          return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_scoped_1' } }), {
            status: 200,
          });
        },
      },
    );
    assert.equal(recipientRouteRes.status, 'delivered');
    assert.equal(imCalledInsteadOfWebhook, true);

    // (a) Feishu Bot v2 webhook interactive card + signature
    const okRes = await feishuAdapter.deliver(
      payload,
      { channel: 'feishu', url: feishuHookUrl, secret: feishuSecret },
      {
        domainId: 'sample',
        idempotencyKey: 'idem-feishu-1',
        nowMs: () => fixedNowMs,
        fetchImpl: async (_url, init) => {
          feishuSentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return new Response(JSON.stringify({ code: 0, msg: 'success', data: { message_id: 'om_test_1' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    );
    assert.equal(okRes.status, 'delivered');
    assert.equal(okRes.messageId, 'om_test_1');
    assert.equal(okRes.endpointSanitized, 'https://open.feishu.cn/open-apis/bot/v2/hook/[REDACTED]');
    assert.ok(feishuSentBody);
    assert.equal(feishuSentBody['msg_type'], 'interactive');
    const expectedTs = String(Math.floor(fixedNowMs / 1000));
    assert.equal(feishuSentBody['timestamp'], expectedTs);
    assert.equal(feishuSentBody['sign'], signFeishuWebhook(expectedTs, feishuSecret));

    // (b) Feishu application-level non-zero error code fails cleanly and redacts hook token & secret
    const errRes = await feishuAdapter.deliver(
      payload,
      { channel: 'feishu', url: feishuHookUrl, secret: feishuSecret },
      {
        domainId: 'sample',
        idempotencyKey: 'idem-feishu-2',
        nowMs: () => fixedNowMs,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              code: 19021,
              msg: `sign match fail for hook-tok-secret-888 and ${feishuSecret}`,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      },
    );
    assert.equal(errRes.status, 'failed');
    assert.equal(errRes.error?.includes('hook-tok-secret-888'), false);
    assert.equal(errRes.error?.includes(feishuSecret), false);

    // (c) Feishu Open API IM mode fallback (tenant token + /im/v1/messages)
    let imSendUrl = '';
    let imSendBody: Record<string, unknown> | null = null;
    const imRes = await feishuAdapter.deliver(
      payload,
      { channel: 'feishu', recipient: 'chat_id:oc_room_123' },
      {
        domainId: 'sample',
        idempotencyKey: 'sample:rtn-1:2026-12-17T09:00:00.000Z',
        env: {
          FEISHU_APP_ID: 'cli_test_app',
          FEISHU_APP_SECRET: 'app_secret_super_hidden',
        },
        fetchImpl: async (url, init) => {
          const urlStr = String(url);
          if (urlStr.includes('tenant_access_token')) {
            return new Response(
              JSON.stringify({ code: 0, tenant_access_token: 't-secret-token' }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          imSendUrl = urlStr;
          imSendBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return new Response(
            JSON.stringify({ code: 0, data: { message_id: 'om_im_99' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    );
    assert.equal(imRes.status, 'delivered');
    assert.equal(imRes.messageId, 'om_im_99');
    assert.match(imSendUrl, /receive_id_type=chat_id/);
    assert.equal(imSendBody?.['receive_id'], 'oc_room_123');
    assert.equal(imSendBody?.['msg_type'], 'interactive');
    assert.equal(typeof imSendBody?.['uuid'], 'string');

    // (d) Custom domain adapter registration + ReportRoutine execution dispatch via ReportDeliveryRegistry
    const customDeliveries: Array<{ readonly recipient: string | undefined; readonly runId: string }> = [];
    const customAdapter: ReportDeliveryAdapter = {
      id: 'domain-alert',
      displayName: 'Custom Domain Alert Bus',
      validateTarget(target) {
        return target.recipient ? { valid: true } : { valid: false, reason: 'recipient required' };
      },
      async deliver(deliveryPayload, target, ctx) {
        customDeliveries.push({ recipient: target.recipient, runId: deliveryPayload.runId });
        return {
          channel: 'domain-alert',
          status: 'delivered',
          deliveredAt: new Date((ctx.nowMs ?? Date.now)()).toISOString(),
          messageId: `custom_${deliveryPayload.runId}`,
          endpointSanitized: `domain-alert:${target.recipient}`,
          error: null,
        };
      },
    };

    const registry = createDefaultReportDeliveryRegistry();
    // Legacy CBI-92 colon-containing free-form destination routes cleanly to workspace archive
    assert.deepEqual(registry.resolveTarget('Daily Digest: APAC'), {
      channel: 'workspace',
      recipient: 'Daily Digest: APAC',
    });
    registry.register(customAdapter, { aliases: ['ops-bus'] });
    assert.equal(registry.has('ops-bus'), true);
    assert.deepEqual(registry.resolveTarget('ops-bus:channel-alpha'), {
      channel: 'domain-alert',
      recipient: 'channel-alpha',
    });
    // Registering custom adapter with overwrite: true clears any colliding alias (e.g. 'archive')
    registry.register(
      {
        id: 'archive',
        validateTarget: () => ({ valid: true }),
        deliver: async () => ({
          channel: 'archive',
          status: 'delivered',
          deliveredAt: new Date(fixedNowMs).toISOString(),
        }),
      },
      { overwrite: true },
    );
    assert.equal(registry.resolveChannelId('archive'), 'archive');

    const store = new InMemoryControlPlaneStore();
    const routine = await store.upsertReportRoutine({
      id: 'rtn-custom-delivery',
      domainId: 'sample',
      ownerUserId: 'usr_a',
      name: 'Custom Bus Routine',
      instruction: 'Check totals',
      schedule: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
      sources: ['summary_cube'],
      destination: 'ops-bus:channel-alpha',
      model: 'auto',
      enabled: true,
      nextRunAt: '2026-12-17T09:00:00.000Z',
    });

    const principal: CerbosPrincipal = {
      id: 'usr_a',
      roles: ['platform_admin'],
      attr: {
        status: 'active',
        env: 'dev',
        is_synthetic: true,
        primary_dept_id: 'dept_a',
        dept_ids: ['dept_a'],
        ancestor_dept_ids: ['dept_a'],
        allowed_dept_ids: ['dept_a'],
        allowed_agg_dept_ids: ['dept_a'],
        allowed_menus: ['overview', 'reports'],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: true,
        perm_version: 1,
        security_epoch: 1,
        custom: {},
      },
    };
    const execOutcome = await executeReportRoutine({
      routine,
      trigger: 'schedule',
      domainExtension: createSampleExtension(),
      controlPlaneStore: store,
      dataVersion: '2026-12-17-001',
      publishedAt: '2026-12-17T08:00:00.000Z',
      principal,
      effectivePermissions: null,
      readAuthorizedDataSourceRows: async () => ({ authorized: true, rows: [] }),
      readAuthorizedSliceRows: async () => ({
        authorized: true,
        rows: [{ period: '2026-12', dept_id: 'dept_a', amount: 500 }],
      }),
      env: {},
      deliveryRegistry: registry,
      nowMs: () => fixedNowMs,
    });

    assert.equal(execOutcome.recorded, true);
    assert.equal(execOutcome.run.status, 'success');
    assert.equal(execOutcome.delivery?.channel, 'domain-alert');
    assert.equal(execOutcome.delivery?.status, 'delivered');
    assert.equal(execOutcome.run.delivery?.channel, 'domain-alert');
    assert.equal(customDeliveries.length, 1);
    assert.equal(customDeliveries[0]?.recipient, 'channel-alpha');

    // (e) Delivery failure marks run failed while preserving snapshot & analysis
    const failingRegistry = new ReportDeliveryRegistry();
    failingRegistry.register({
      id: 'broken',
      validateTarget: () => ({ valid: true }),
      deliver: async () => ({
        channel: 'broken',
        status: 'failed',
        deliveredAt: new Date(fixedNowMs).toISOString(),
        error: 'Upstream 502 Bad Gateway',
      }),
    });
    const brokenRoutine = await store.upsertReportRoutine({
      id: 'rtn-broken-delivery',
      domainId: 'sample',
      ownerUserId: 'usr_a',
      name: 'Broken Delivery Routine',
      instruction: 'Check totals',
      schedule: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
      sources: ['summary_cube'],
      destination: 'broken:target',
      model: 'auto',
      enabled: true,
      nextRunAt: '2026-12-17T09:00:00.000Z',
    });
    const failOutcome = await executeReportRoutine({
      routine: brokenRoutine,
      trigger: 'schedule',
      domainExtension: createSampleExtension(),
      controlPlaneStore: store,
      dataVersion: '2026-12-17-001',
      publishedAt: '2026-12-17T08:00:00.000Z',
      principal,
      effectivePermissions: null,
      readAuthorizedDataSourceRows: async () => ({ authorized: true, rows: [] }),
      readAuthorizedSliceRows: async () => ({
        authorized: true,
        rows: [{ period: '2026-12', dept_id: 'dept_a', amount: 500 }],
      }),
      env: {},
      deliveryRegistry: failingRegistry,
      nowMs: () => fixedNowMs,
    });
    assert.equal(failOutcome.recorded, true);
    assert.equal(failOutcome.run.status, 'failed');
    assert.ok(failOutcome.run.snapshot, 'Snapshot must be preserved even if delivery fails');
    assert.ok(failOutcome.run.analysis, 'Analysis must be preserved even if delivery fails');
    assert.equal(failOutcome.run.delivery?.status, 'failed');
    assert.match(failOutcome.run.error ?? '', /502 Bad Gateway/);
  });

  test('4. Multi-instance concurrency race (N=12), completed-slot idempotency & expired lease takeover with fencing across Memory, File, and Postgres stores', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cbi118-lease-'));
    try {
      let clockMs = Date.parse('2026-12-17T09:00:05.000Z');
      const nowFn = () => clockMs;
      const stateFile = join(tmp, 'control-plane-state.json');
      const fakePg = createFakeLeasePgPool();

      const backends = [
        { name: 'memory', store: new InMemoryControlPlaneStore({ nowMs: nowFn }) },
        { name: 'file', store: new FileControlPlaneStore({ filePath: stateFile, nowMs: nowFn }) },
        { name: 'postgres', store: new PostgresControlPlaneStore(fakePg.pool) },
      ] as const;

      for (const { name, store } of backends) {
        const slot = '2026-12-17T09:00:00.000Z';
        const routine = await store.upsertReportRoutine({
          id: `rtn-race-${name}`,
          domainId: 'sample',
          ownerUserId: 'usr_a',
          name: `Race Routine (${name})`,
          instruction: 'Concurrency test',
          schedule: { frequency: 'hourly', time: '00:00', timezone: 'UTC' },
          sources: ['summary_cube'],
          destination: 'workspace',
          model: 'auto',
          enabled: true,
          nextRunAt: slot,
        });

        let execCount = 0;
        const N = 12;
        const summaries = await Promise.all(
          Array.from({ length: N }, (_, idx) =>
            runReportScheduleTick({
              domainId: 'sample',
              controlPlaneStore: store,
              ownerId: `instance-${idx}`,
              leaseTtlMs: 30_000,
              nowMs: nowFn,
              executeDueRoutine: async () => {
                // Deliberately yield to expose any non-atomic race
                await new Promise((r) => setTimeout(r, 15));
                execCount += 1;
              },
            }),
          ),
        );

        assert.equal(execCount, 1, `${name}: exactly 1 execution must occur across ${N} concurrent ticks`);
        const totalAcquired = summaries.reduce((acc, s) => acc + s.acquired, 0);
        const totalSucceeded = summaries.reduce((acc, s) => acc + s.succeeded, 0);
        const totalSkipped = summaries.reduce((acc, s) => acc + s.skippedAlreadyLeased, 0);
        assert.equal(totalAcquired, 1, `${name}: totalAcquired === 1`);
        assert.equal(totalSucceeded, 1, `${name}: totalSucceeded === 1`);
        assert.equal(totalSkipped, N - 1, `${name}: totalSkipped === N - 1`);

        // Completed lease blocks replay even if nextRunAt was not advanced
        const replay = await runReportScheduleTick({
          domainId: 'sample',
          controlPlaneStore: store,
          ownerId: 'instance-replay',
          leaseTtlMs: 30_000,
          nowMs: nowFn,
          executeDueRoutine: async () => {
            execCount += 1;
          },
        });
        assert.equal(replay.acquired, 0, `${name}: completed slot must not re-acquire`);
        assert.equal(replay.skippedAlreadyLeased, 1, `${name}: replay skipped as already leased`);
        assert.equal(execCount, 1, `${name}: execCount remains 1 after replay`);

        // Restart durability for FileControlPlaneStore
        if (name === 'file') {
          const reloaded = new FileControlPlaneStore({ filePath: stateFile, nowMs: nowFn });
          const leaseKey = buildReportLeaseKey('sample', routine.id, slot);
          const persistedLease = await reloaded.getReportLease(leaseKey);
          assert.ok(persistedLease, 'file: lease must persist across store reload');
          assert.equal(persistedLease.status, 'completed');
          const afterReload = await reloaded.tryAcquireReportLease({
            leaseKey,
            domainId: 'sample',
            routineId: routine.id,
            scheduledSlot: slot,
            ownerId: 'after-restart',
            leaseTtlMs: 30_000,
            nowIso: new Date(clockMs).toISOString(),
          });
          assert.equal(afterReload.acquired, false, 'file: completed lease blocks re-acquire after restart');
        }

        // Expired lease takeover + owner fencing
        const crashSlot = '2026-12-17T10:00:00.000Z';
        const crashKey = buildReportLeaseKey('sample', routine.id, crashSlot);
        const t0 = Date.parse('2026-12-17T10:00:00.000Z');
        const acqA = await store.tryAcquireReportLease({
          leaseKey: crashKey,
          domainId: 'sample',
          routineId: routine.id,
          scheduledSlot: crashSlot,
          ownerId: 'worker-A',
          leaseTtlMs: 5_000,
          nowIso: new Date(t0).toISOString(),
        });
        assert.equal(acqA.acquired, true, `${name}: worker-A acquires lease`);

        // Before expiry: worker-B cannot steal
        const acqBEarly = await store.tryAcquireReportLease({
          leaseKey: crashKey,
          domainId: 'sample',
          routineId: routine.id,
          scheduledSlot: crashSlot,
          ownerId: 'worker-B',
          leaseTtlMs: 5_000,
          nowIso: new Date(t0 + 4_999).toISOString(),
        });
        assert.equal(acqBEarly.acquired, false, `${name}: worker-B cannot steal before expiry`);

        // At/after expiry: worker-B takes over deterministically
        const acqBTakeover = await store.tryAcquireReportLease({
          leaseKey: crashKey,
          domainId: 'sample',
          routineId: routine.id,
          scheduledSlot: crashSlot,
          ownerId: 'worker-B',
          leaseTtlMs: 5_000,
          nowIso: new Date(t0 + 5_000).toISOString(),
        });
        assert.equal(acqBTakeover.acquired, true, `${name}: worker-B takes over expired lease`);
        assert.equal(acqBTakeover.lease?.ownerId, 'worker-B');
        assert.equal(acqBTakeover.lease?.fenceToken, 2, `${name}: monotonic fenceToken increments on takeover`);

        // Stale worker-A is fenced out from completing or releasing worker-B's lease
        const staleComplete = await store.completeReportLease({
          leaseKey: crashKey,
          ownerId: 'worker-A',
          fenceToken: 1,
          status: 'completed',
          completedAt: new Date(t0 + 5_100).toISOString(),
        });
        assert.equal(staleComplete, null, `${name}: stale owner cannot complete another owner's lease`);
        const staleRelease = await store.releaseReportLease(crashKey, 'worker-A', 1);
        assert.equal(staleRelease, false, `${name}: stale owner cannot release another owner's lease`);

        // Active owner worker-B completes cleanly
        const okComplete = await store.completeReportLease({
          leaseKey: crashKey,
          ownerId: 'worker-B',
          fenceToken: 2,
          status: 'completed',
          completedAt: new Date(t0 + 5_200).toISOString(),
          runId: 'run_takeover_1',
        });
        assert.equal(okComplete?.status, 'completed');
        assert.equal(okComplete?.runId, 'run_takeover_1');

        // Explicit release on acquired lease allows immediate re-acquisition
        const relSlot = '2026-12-17T11:00:00.000Z';
        const relKey = buildReportLeaseKey('sample', routine.id, relSlot);
        const relAcq = await store.tryAcquireReportLease({
          leaseKey: relKey,
          domainId: 'sample',
          routineId: routine.id,
          scheduledSlot: relSlot,
          ownerId: 'worker-C',
          leaseTtlMs: 30_000,
          nowIso: new Date(t0 + 60_000).toISOString(),
        });
        assert.equal(relAcq.acquired, true);
        assert.equal(await store.releaseReportLease(relKey, 'worker-C'), true);
        const reAcq = await store.tryAcquireReportLease({
          leaseKey: relKey,
          domainId: 'sample',
          routineId: routine.id,
          scheduledSlot: relSlot,
          ownerId: 'worker-D',
          leaseTtlMs: 30_000,
          nowIso: new Date(t0 + 60_100).toISOString(),
        });
        assert.equal(reAcq.acquired, true, `${name}: released lease can be re-acquired immediately`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('5. Authenticated POST /api/internal/reports/tick: fail-closed auth (503/401), CRON_SECRET & INTERNAL_CRON_SECRET, multi-instance HTTP race & idempotency', async () => {
    // Unit checks on cron secret resolution & constant-time auth helper
    assert.deepEqual(resolveReportCronSecrets({ cronSecret: '' }), []);
    assert.deepEqual(
      resolveReportCronSecrets({
        env: { INTERNAL_CRON_SECRET: 'internal-1', CRON_SECRET: 'vercel-2' },
      }),
      ['internal-1', 'vercel-2'],
    );
    const unconfigured = verifyReportCronAuthorization('Bearer any', []);
    assert.equal(unconfigured.ok, false);
    assert.equal(unconfigured.status, 503);
    const missingAuth = verifyReportCronAuthorization(undefined, ['s1']);
    assert.equal(missingAuth.ok, false);
    assert.equal(missingAuth.status, 401);
    const nonBearer = verifyReportCronAuthorization('Basic abc', ['s1']);
    assert.equal(nonBearer.ok, false);
    assert.equal(nonBearer.status, 401);
    const wrongToken = verifyReportCronAuthorization('Bearer wrong', ['s1']);
    assert.equal(wrongToken.ok, false);
    assert.equal(wrongToken.status, 401);
    assert.equal(verifyReportCronAuthorization('Bearer s1', ['s1']).ok, true);
    assert.equal(verifyReportCronAuthorization('bearer s2', ['s1', 's2']).ok, true);

    const tmp = mkdtempSync(join(tmpdir(), 'cbi118-http-'));
    const lakeRoot = join(tmp, 'lake');
    seedLake(lakeRoot, 'sample');

    const fixedNowMs = Date.parse('2026-12-17T09:05:00.000Z');
    const sharedStore = new InMemoryControlPlaneStore({ nowMs: () => fixedNowMs });
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_ALLOW_MOCK_LOGIN: 'true',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      COOKIE_SECURE: 'false',
      CERBOS_MODE: 'local',
    });

    const deliveredRuns: Array<{ readonly runId: string; readonly idempotencyKey: string }> = [];
    const customCronAdapter: ReportDeliveryAdapter = {
      id: 'cron-sink',
      validateTarget: () => ({ valid: true }),
      async deliver(payload, _target, ctx) {
        await new Promise((r) => setTimeout(r, 20));
        deliveredRuns.push({ runId: payload.runId, idempotencyKey: ctx.idempotencyKey });
        return {
          channel: 'cron-sink',
          status: 'delivered',
          deliveredAt: new Date(fixedNowMs).toISOString(),
          messageId: `msg_${payload.runId}`,
          error: null,
        };
      },
    };

    // Server 0: unconfigured cron secret -> strictly fail-closed 503
    const serverUnconfigured = createPlatformServer({
      domainExtension: createSampleExtension(),
      lakeRoot,
      auth: { config: authConfig, nowMs: () => fixedNowMs },
      controlPlane: { store: sharedStore },
      cerbos: { config: authConfig.cerbos },
      reports: {
        schedulerEnabled: false,
        cronSecret: '',
      },
    });

    // Instance A & Instance B: share the exact same ControlPlaneStore, configured with CRON_SECRET & INTERNAL_CRON_SECRET
    const serverA = createPlatformServer({
      domainExtension: createSampleExtension(),
      lakeRoot,
      auth: { config: authConfig, nowMs: () => fixedNowMs },
      controlPlane: { store: sharedStore },
      cerbos: { config: authConfig.cerbos },
      reports: {
        schedulerEnabled: false,
        schedulerOwnerId: 'api-instance-a',
        cronEnv: { CRON_SECRET: 'vercel-cron-secret-118' },
        deliveryAdapters: [customCronAdapter],
        aiEnv: {},
      },
    });
    const serverB = createPlatformServer({
      domainExtension: createSampleExtension(),
      lakeRoot,
      auth: { config: authConfig, nowMs: () => fixedNowMs },
      controlPlane: { store: sharedStore },
      cerbos: { config: authConfig.cerbos },
      reports: {
        schedulerEnabled: false,
        schedulerOwnerId: 'api-instance-b',
        cronEnv: {
          CRON_SECRET: 'vercel-cron-secret-118',
          INTERNAL_CRON_SECRET: 'internal-cron-secret-118',
        },
        deliveryAdapters: [customCronAdapter],
        aiEnv: {},
      },
    });

    const listen = async (srv: Server): Promise<string> => {
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
      const addr = srv.address();
      assert.ok(addr && typeof addr !== 'string');
      return `http://127.0.0.1:${addr.port}`;
    };

    try {
      const [urlUnconf, urlA, urlB] = await Promise.all([
        listen(serverUnconfigured),
        listen(serverA),
        listen(serverB),
      ]);

      // (a) Fail-closed 503 when no cron secret configured
      const res503 = await fetch(`${urlUnconf}/api/internal/reports/tick`, {
        method: 'POST',
        headers: { authorization: 'Bearer anything' },
      });
      assert.equal(res503.status, 503);

      // (b) Fail-closed 401 when missing or mismatched bearer token
      const res401Missing = await fetch(`${urlA}/api/internal/reports/tick`, { method: 'POST' });
      assert.equal(res401Missing.status, 401);
      assert.equal(res401Missing.headers.get('www-authenticate'), 'Bearer');

      const res401Wrong = await fetch(`${urlA}/api/internal/reports/tick`, {
        method: 'POST',
        headers: { authorization: 'Bearer wrong-token' },
      });
      assert.equal(res401Wrong.status, 401);

      // (b2) Unsupported method returns 405 with Allow: GET, POST
      const res405 = await fetch(`${urlA}/api/internal/reports/tick`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer vercel-cron-secret-118' },
      });
      assert.equal(res405.status, 405);
      assert.equal(res405.headers.get('allow'), 'GET, POST');

      // (b3) Multi-valued Authorization header rejected with 401
      const multiHeaderAuth = verifyReportCronAuthorization(['Bearer s1', 'Bearer s2'], ['s1']);
      assert.equal(multiHeaderAuth.ok, false);
      assert.equal(multiHeaderAuth.status, 401);

      // (c) Seed an authenticated owner + due scheduled routine routed to custom 'cron-sink' adapter
      const admin = await loginMockAdmin(urlA);
      const createRes = await fetch(`${urlA}/api/reports/routines`, {
        method: 'POST',
        headers: {
          cookie: admin.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Vercel Cron Delivery Test',
          instruction: 'Summarize latest totals',
          schedule: { frequency: 'hourly', time: '00:00', timezone: 'UTC' },
          sources: ['summary_cube'],
          destination: 'cron-sink:ops-channel',
          model: 'auto',
          enabled: true,
          nextRunAt: '2026-12-17T09:00:00.000Z',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as ReportRoutineMutateResponse;

      // (d) Fire 6 simultaneous POST /api/internal/reports/tick across BOTH Instance A and Instance B
      const tickResponses = await Promise.all([
        fetch(`${urlA}/api/internal/reports/tick`, {
          method: 'POST',
          headers: { authorization: 'Bearer vercel-cron-secret-118' },
        }),
        fetch(`${urlB}/api/internal/reports/tick`, {
          method: 'POST',
          headers: { authorization: 'Bearer internal-cron-secret-118' },
        }),
        fetch(`${urlA}/api/internal/reports/tick`, {
          method: 'POST',
          headers: { authorization: 'Bearer vercel-cron-secret-118' },
        }),
        fetch(`${urlB}/api/internal/reports/tick`, {
          method: 'POST',
          headers: { authorization: 'Bearer vercel-cron-secret-118' },
        }),
        fetch(`${urlA}/api/internal/reports/tick`, {
          method: 'POST',
          headers: { authorization: 'Bearer vercel-cron-secret-118' },
        }),
        fetch(`${urlB}/api/internal/reports/tick`, {
          method: 'POST',
          headers: { authorization: 'Bearer internal-cron-secret-118' },
        }),
      ]);

      const summaries: ReportTickSummary[] = [];
      for (const res of tickResponses) {
        assert.equal(res.status, 200);
        summaries.push((await res.json()) as ReportTickSummary);
      }

      const totalAcquired = summaries.reduce((sum, s) => sum + s.acquired, 0);
      const totalSucceeded = summaries.reduce((sum, s) => sum + s.succeeded, 0);
      const totalFailed = summaries.reduce((sum, s) => sum + s.failed, 0);
      assert.equal(totalAcquired, 1, 'Exactly 1 instance must acquire the lease');
      assert.equal(totalSucceeded, 1, 'Exactly 1 execution must succeed');
      assert.equal(totalFailed, 0, 'Zero failures expected');
      assert.equal(deliveredRuns.length, 1, 'Delivery adapter must be invoked exactly once');
      assert.equal(
        deliveredRuns[0]?.idempotencyKey,
        buildReportLeaseKey('sample', created.routine.id, '2026-12-17T09:00:00.000Z'),
      );

      // Verify run history has strictly 1 record with delivery receipt
      const runs = await sharedStore.listReportRuns({
        domainId: 'sample',
        ownerUserId: admin.userId,
        routineId: created.routine.id,
      });
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.trigger, 'schedule');
      assert.equal(runs[0]?.status, 'success');
      assert.equal(runs[0]?.delivery?.channel, 'cron-sink');
      assert.equal(runs[0]?.delivery?.status, 'delivered');

      // (e) Second tick within the same slot (via native Vercel Cron GET) executes 0 duplicates
      const secondTickRes = await fetch(`${urlB}/api/internal/reports/tick`, {
        method: 'GET',
        headers: { authorization: 'Bearer internal-cron-secret-118' },
      });
      assert.equal(secondTickRes.status, 200);
      const secondSummary = (await secondTickRes.json()) as ReportTickSummary;
      assert.equal(secondSummary.acquired, 0);
      assert.equal(secondSummary.succeeded, 0);
      assert.equal(deliveredRuns.length, 1);
    } finally {
      for (const srv of [serverUnconfigured, serverA, serverB]) {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('6. Vercel serverless handler wires stateless POST /api/internal/reports/tick with CRON_SECRET and disables interval scheduler', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cbi118-vercel-'));
    const lakeRoot = join(tmp, 'lake');
    seedLake(lakeRoot, 'template-demo');
    const store = new InMemoryControlPlaneStore();
    const { createVercelHandler } = await import('../../../apps/api/src/vercel-handler.ts');
    const handler = createVercelHandler({
      domainId: 'template-demo',
      lakeRoot,
      duckdbDistDir: '',
      controlPlaneStore: store,
      env: {
        NODE_ENV: 'development',
        AUTH_PROVIDER: 'mock',
        AUTH_ALLOW_MOCK_LOGIN: 'true',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
        COOKIE_SECURE: 'false',
        CERBOS_MODE: 'local',
        CRON_SECRET: 'vercel-prod-cron-secret-118',
      },
    });
    const srv = createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const unauth = await fetch(`${baseUrl}/api/index?__path=/api/internal/reports/tick`, {
        method: 'POST',
      });
      assert.equal(unauth.status, 401);

      const authedGet = await fetch(`${baseUrl}/api/index?__path=/api/internal/reports/tick`, {
        method: 'GET',
        headers: { authorization: 'Bearer vercel-prod-cron-secret-118' },
      });
      assert.equal(authedGet.status, 200);

      const authed = await fetch(`${baseUrl}/api/index?__path=/api/internal/reports/tick`, {
        method: 'POST',
        headers: { authorization: 'Bearer vercel-prod-cron-secret-118' },
      });
      assert.equal(authed.status, 200);
      const summary = (await authed.json()) as ReportTickSummary;
      assert.equal(summary.ok, true);
      assert.equal(summary.domainId, 'template-demo');
      assert.equal(summary.evaluated, 0);
      assert.equal(summary.acquired, 0);
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await handler.close?.();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('7. CR Round 1 lease-fencing, non-release on completeReportLease error, and stale nextRunAt self-healing regressions', async () => {
    const t0 = Date.parse('2026-12-17T09:00:00.000Z');
    const store = new InMemoryControlPlaneStore({ nowMs: () => t0 });
    const routine = await store.upsertReportRoutine({
      id: 'rtn-fence-test',
      domainId: 'sample',
      ownerUserId: 'usr_a',
      name: 'Fencing Test',
      instruction: 'Check totals',
      schedule: { frequency: 'hourly', time: '00:00', timezone: 'UTC' },
      sources: ['summary_cube'],
      destination: 'fence-sink:room',
      model: 'auto',
      enabled: true,
      nextRunAt: '2026-12-17T09:00:00.000Z',
    });

    // (a) Worker A acquires lease (fenceToken=1), expires, Worker B takes over (fenceToken=2).
    //     Worker A running executeReportRoutine with stale leaseGuard (fenceToken=1) must abort BEFORE delivery and commit!
    const leaseKey = buildReportLeaseKey('sample', routine.id, routine.nextRunAt!);
    const acqA = await store.tryAcquireReportLease({
      leaseKey,
      domainId: 'sample',
      routineId: routine.id,
      scheduledSlot: routine.nextRunAt!,
      ownerId: 'worker-A',
      leaseTtlMs: 1_000,
      nowIso: new Date(t0).toISOString(),
    });
    assert.equal(acqA.acquired, true);
    assert.equal(acqA.lease?.fenceToken, 1);

    const acqB = await store.tryAcquireReportLease({
      leaseKey,
      domainId: 'sample',
      routineId: routine.id,
      scheduledSlot: routine.nextRunAt!,
      ownerId: 'worker-B',
      leaseTtlMs: 30_000,
      nowIso: new Date(t0 + 2_000).toISOString(),
    });
    assert.equal(acqB.acquired, true);
    assert.equal(acqB.lease?.fenceToken, 2);

    let deliveryCalls = 0;
    const fenceRegistry = createDefaultReportDeliveryRegistry({
      customAdapters: [
        {
          id: 'fence-sink',
          validateTarget: () => ({ valid: true }),
          async deliver() {
            deliveryCalls += 1;
            return {
              channel: 'fence-sink',
              status: 'delivered',
              deliveredAt: new Date(t0 + 2_100).toISOString(),
            };
          },
        },
      ],
    });
    const principal: CerbosPrincipal = {
      id: 'usr_a',
      roles: ['platform_admin'],
      attr: {
        status: 'active',
        env: 'dev',
        is_synthetic: true,
        primary_dept_id: 'dept_a',
        dept_ids: ['dept_a'],
        ancestor_dept_ids: ['dept_a'],
        allowed_dept_ids: ['dept_a'],
        allowed_agg_dept_ids: ['dept_a'],
        allowed_menus: ['overview', 'reports'],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: true,
        perm_version: 1,
        security_epoch: 1,
        custom: {},
      },
    };
    const staleExec = await executeReportRoutine({
      routine,
      trigger: 'schedule',
      domainExtension: createSampleExtension(),
      controlPlaneStore: store,
      dataVersion: '2026-12-17-001',
      publishedAt: '2026-12-17T08:00:00.000Z',
      principal,
      effectivePermissions: null,
      readAuthorizedDataSourceRows: async () => ({ authorized: true, rows: [] }),
      readAuthorizedSliceRows: async () => ({ authorized: true, rows: [] }),
      env: {},
      deliveryRegistry: fenceRegistry,
      leaseGuard: { leaseKey, ownerId: 'worker-A', fenceToken: 1 },
      nowMs: () => t0 + 2_100,
    });
    assert.equal(staleExec.recorded, false);
    assert.equal(staleExec.leaseLost, true);
    assert.equal(deliveryCalls, 0, 'Stale fenced worker must NEVER invoke external delivery');
    assert.equal(
      (await store.listReportRuns({ domainId: 'sample', ownerUserId: 'usr_a', routineId: routine.id }))
        .length,
      0,
    );

    // (b) Stale nextRunAt self-healing when slot lease is already terminal
    await store.completeReportLease({
      leaseKey,
      ownerId: 'worker-B',
      fenceToken: 2,
      status: 'completed',
      completedAt: new Date(t0 + 2_200).toISOString(),
    });
    assert.equal((await store.getReportRoutine(routine.id))?.nextRunAt, '2026-12-17T09:00:00.000Z');
    const healSummary = await runReportScheduleTick({
      domainId: 'sample',
      controlPlaneStore: store,
      ownerId: 'healer-1',
      nowMs: () => t0 + 5_000,
      executeDueRoutine: async () => {
        throw new Error('Must not execute already-completed slot');
      },
    });
    assert.equal(healSummary.acquired, 0);
    assert.equal(healSummary.skippedAlreadyLeased, 1);
    const healedRoutine = await store.getReportRoutine(routine.id);
    assert.equal(
      healedRoutine?.nextRunAt,
      '2026-12-17T10:00:00.000Z',
      'Stale nextRunAt must self-heal past completed slot to avoid permanent deadlock',
    );

    // (c) Post-execution completeReportLease DB error must NEVER release the lease
    const slot2 = '2026-12-17T10:00:00.000Z';
    const leaseKey2 = buildReportLeaseKey('sample', routine.id, slot2);
    let releaseCalls = 0;
    const origComplete = store.completeReportLease.bind(store);
    const origRelease = store.releaseReportLease.bind(store);
    store.completeReportLease = async () => {
      throw new Error('transient db glitch');
    };
    store.releaseReportLease = async (...args) => {
      releaseCalls += 1;
      return origRelease(...args);
    };
    const errTick = await runReportScheduleTick({
      domainId: 'sample',
      controlPlaneStore: store,
      ownerId: 'worker-glitch',
      nowMs: () => Date.parse('2026-12-17T10:00:05.000Z'),
      executeDueRoutine: async () => {
        // Succeeded & delivered
      },
    });
    store.completeReportLease = origComplete;
    store.releaseReportLease = origRelease;
    assert.equal(errTick.failed, 1);
    assert.equal(releaseCalls, 0, 'completeReportLease error must NEVER call releaseReportLease');
    const stillLocked = await store.getReportLease(leaseKey2);
    assert.equal(stillLocked?.status, 'acquired', 'Lease must remain locked until TTL expiry');
  });
});
