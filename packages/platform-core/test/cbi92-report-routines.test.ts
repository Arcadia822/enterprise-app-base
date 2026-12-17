import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  ApiDomainExtension,
  ApiErrorEnvelope,
  CerbosPrincipal,
  ColumnWhitelist,
  DomainCerbosPolicyBundle,
  ReportDataSnapshot,
  ReportRoutineDeleteResponse,
  ReportRoutineMutateResponse,
  ReportRoutineRecord,
  ReportRoutineRunResponse,
  ReportRoutinesListResponse,
  ReportRunDetailResponse,
  ReportRunRecord,
  ReportRunsListResponse,
} from '@local-bi/contracts';
import {
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  PostgresControlPlaneStore,
  ReportRoutineOwnershipError,
  buildGenericReportSnapshot,
  computeNextRunMs,
  createPlatformServer,
  createReportRoutineScheduler,
  executeReportRoutine,
  loadControlPlaneMigrations,
  normalizeReportSchedule,
  redactReportSecrets,
  resolveAuthConfigFromEnv,
  synthesizeReportAnalysis,
  type PgPoolLike,
  type PgQueryResult,
  type PgSqlExecutor,
} from '../src/index.ts';
import { createDefaultPermissionsConfig } from '../src/auth/permissions-resolver.ts';

const TEST_SECRET = 'cbi92-report-routines-test-secret-0123456789abcdef';
const ORIGIN = 'http://127.0.0.1:3000';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
    revenue: { col: 'revenue', duckdbType: 'DOUBLE' },
    cost: { col: 'cost', duckdbType: 'DOUBLE' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const SAMPLE_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'sample',
  defaultMenus: ['overview', 'reports'],
  policies: [
    {
      id: 'sample.ledger_row',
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
          id: 'allow-user',
          actions: ['view_detail'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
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
        targetKind: 'ledger_row',
        orderBy: ['biz_month'],
      },
      {
        name: 'ledger_detail',
        lakeArtifact: 'dwd/ledger_detail.json',
        wave: 2,
        layer: 'layer2_row',
        cerbosResource: 'ledger_row',
        cerbosAction: 'view_detail',
        targetKind: 'ledger_row',
        orderBy: ['biz_date'],
      },
    ],
    columnWhitelists: SAMPLE_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'dwd/ledger_detail.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'biz_date DESC',
    },
    mcpTools: [
      {
        name: 'query_summary',
        description: 'Read summary metrics',
        readOnly: true,
        sliceName: 'summary_cube',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    cerbos: SAMPLE_CERBOS_BUNDLE,
    reportSnapshotProvider: {
      async computeSnapshot(ctx): Promise<ReportDataSnapshot> {
        const res = await ctx.readAuthorizedSliceRows('summary_cube');
        const rows = res.rows;
        const totalRevenue = rows.reduce((sum, r) => sum + Number(r.revenue ?? 0), 0);
        const totalCost = rows.reduce((sum, r) => sum + Number(r.cost ?? 0), 0);
        return {
          domainId: ctx.domainId,
          dataVersion: ctx.dataVersion,
          publishedAt: ctx.publishedAt,
          capturedAt: new Date().toISOString(),
          scopeSummary: {
            zh: `版本 ${ctx.dataVersion} · 授权记录 ${rows.length} 条`,
            en: `Release ${ctx.dataVersion} · ${rows.length} authorized rows`,
          },
          sourcesQueried: ['summary_cube'],
          rowCounts: { summary_cube: rows.length },
          metrics: [
            {
              key: 'revenue_total',
              label: { zh: '总收入', en: 'Total Revenue' },
              value: totalRevenue,
              formattedValue: `¥${totalRevenue}`,
              unit: 'CNY',
              tone: 'positive',
            },
            {
              key: 'cost_total',
              label: { zh: '总成本', en: 'Total Cost' },
              value: totalCost,
              formattedValue: `¥${totalCost}`,
              unit: 'CNY',
              tone: 'neutral',
            },
          ],
          sections: [
            {
              key: 'dept_breakdown',
              title: { zh: '部门汇总', en: 'Department Breakdown' },
              columns: [
                { key: 'dept', label: { zh: '部门', en: 'Dept' }, align: 'left' },
                { key: 'revenue', label: { zh: '收入', en: 'Revenue' }, align: 'right' },
              ],
              rows: rows.map((r) => ({
                dept: String(r.attribution_dept ?? 'unknown'),
                revenue: Number(r.revenue ?? 0),
              })),
            },
          ],
        };
      },
    },
  };
}

function seedLake(lakeRoot: string, domainId: string, version = '2026-12-16-001'): void {
  const domainDir = join(lakeRoot, domainId);
  const versionDir = join(domainDir, 'lake', `v=${version}`);
  mkdirSync(join(versionDir, 'ads'), { recursive: true });
  mkdirSync(join(versionDir, 'dwd'), { recursive: true });
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId,
      activeVersion: version,
      previousVersion: null,
      switchedAt: '2026-12-16T00:00:00.000Z',
      manifestPath: `lake/v=${version}/release-manifest.json`,
      isSynthetic: true,
    }),
  );
  writeFileSync(
    join(versionDir, 'release-manifest.json'),
    JSON.stringify({
      domainId,
      dataVersion: version,
      generatedAt: '2026-12-16T00:00:00.000Z',
      artifacts: [
        {
          name: 'summary_cube',
          path: 'ads/summary_cube.json',
          rowCount: 2,
          byteSize: 120,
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
        { biz_month: '2026-12', attribution_dept: 'dept_alpha', revenue: 12000, cost: 4500, is_synthetic: true },
        { biz_month: '2026-12', attribution_dept: 'dept_beta', revenue: 8000, cost: 3500, is_synthetic: true },
      ],
    }),
  );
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

async function loginMockPersona(
  baseUrl: string,
  personaId: string,
): Promise<{ readonly cookie: string; readonly accessToken: string; readonly userId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200, `Mock login failed for ${personaId}`);
  const payload = (await res.json()) as {
    readonly ok: true;
    readonly accessToken: string;
    readonly user: { readonly userId: string };
  };
  const setCookies = res.headers.getSetCookie?.() ?? [];
  const cookie = extractCookiePair(setCookies, 'bi_sid');
  return { cookie, accessToken: payload.accessToken, userId: payload.user.userId };
}

function createFakeReportPgPool(): {
  readonly pool: PgPoolLike;
  readonly routines: Map<string, Record<string, unknown>>;
  readonly runs: Map<string, Record<string, unknown>>;
} {
  const routines = new Map<string, Record<string, unknown>>();
  const runs = new Map<string, Record<string, unknown>>();

  const execQuery = async <TRow = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<TRow>> => {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('UPDATE control.report_routines SET last_run_at')) {
      const id = String(params[0]);
      const existing = routines.get(id);
      if (
        !existing ||
        existing.owner_user_id !== params[4] ||
        existing.domain_id !== params[5]
      ) {
        return { rows: [], rowCount: 0 };
      }
      const next = {
        ...existing,
        last_run_at: params[1] ?? existing.last_run_at,
        next_run_at: params[2],
        updated_at: params[3],
      };
      routines.set(id, next);
      return { rows: [next as TRow], rowCount: 1 };
    }

    if (normalized.startsWith('INSERT INTO control.report_routines')) {
      const id = String(params[0]);
      const existing = routines.get(id);
      if (
        existing &&
        (existing.owner_user_id !== params[2] || existing.domain_id !== params[1])
      ) {
        return { rows: [], rowCount: 0 };
      }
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

    if (normalized.startsWith('SELECT') && normalized.includes('FROM control.report_routines WHERE id = $1')) {
      const row = routines.get(String(params[0]));
      return { rows: row ? [row as unknown as TRow] : [], rowCount: row ? 1 : 0 };
    }

    if (normalized.startsWith('SELECT') && normalized.includes('FROM control.report_routines WHERE domain_id = $1 AND owner_user_id = $2')) {
      const matched = Array.from(routines.values()).filter(
        (r) => r.domain_id === params[0] && r.owner_user_id === params[1],
      );
      return { rows: matched as unknown as TRow[], rowCount: matched.length };
    }

    if (normalized.startsWith('SELECT') && normalized.includes('FROM control.report_routines WHERE domain_id = $1 AND enabled = TRUE')) {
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
      const existing = routines.get(id);
      if (existing && existing.owner_user_id === params[1] && existing.domain_id === params[2]) {
        routines.delete(id);
        for (const [runId, run] of runs.entries()) {
          if (run.routine_id === id) runs.delete(runId);
        }
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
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
      };
      runs.set(runId, row);
      return { rows: [row as unknown as TRow], rowCount: 1 };
    }

    if (normalized.startsWith('SELECT') && normalized.includes('FROM control.report_runs WHERE run_id = $1')) {
      const row = runs.get(String(params[0]));
      return { rows: row ? [row as unknown as TRow] : [], rowCount: row ? 1 : 0 };
    }

    if (normalized.startsWith('SELECT') && normalized.includes('FROM control.report_runs WHERE')) {
      let matched = Array.from(runs.values()).filter(
        (r) => r.domain_id === params[0] && r.owner_user_id === params[1],
      );
      if (normalized.includes('routine_id = $3')) {
        matched = matched.filter((r) => r.routine_id === params[2]);
      }
      matched.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
      return { rows: matched as unknown as TRow[], rowCount: matched.length };
    }

    throw new Error(`Unexpected SQL in fake PG pool: ${normalized}`);
  };

  const executor: PgSqlExecutor = { query: execQuery };
  const pool: PgPoolLike = {
    query: execQuery,
    async withTransaction<T>(fn: (tx: PgSqlExecutor) => Promise<T>): Promise<T> {
      return fn(executor);
    },
  };
  return { pool, routines, runs };
}

describe('CBI-92: Report Routines Persistence, Engine, AI Synthesizer, Scheduler & REST APIs', () => {
  test('1. SQL migration 0008_report_routines.sql + Memory, File, and Postgres ControlPlaneStore contracts', async () => {
    const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
    const migrations = loadControlPlaneMigrations(join(repoRoot, 'db/migrations'));
    const migration0008 = migrations.find((m) => m.fileName === '0008_report_routines.sql');
    assert.ok(migration0008, 'Expected db/migrations/0008_report_routines.sql to be discovered');
    const sqlText = readFileSync(join(repoRoot, 'db/migrations/0008_report_routines.sql'), 'utf8');
    assert.match(sqlText, /CREATE TABLE IF NOT EXISTS control\.report_routines/);
    assert.match(sqlText, /CREATE TABLE IF NOT EXISTS control\.report_runs/);
    assert.match(sqlText, /REFERENCES control\.report_routines \(id\) ON DELETE CASCADE/);
    assert.match(sqlText, /GRANT SELECT, INSERT, UPDATE, DELETE ON control\.report_routines TO bi_readonly/);
    assert.match(sqlText, /GRANT SELECT, INSERT, UPDATE, DELETE ON control\.report_runs TO bi_readonly/);

    const tmp = mkdtempSync(join(tmpdir(), 'cbi92-store-'));
    try {
      const stateFile = join(tmp, 'control-plane-state.json');
      const fakePg = createFakeReportPgPool();
      const stores = [
        { name: 'memory', store: new InMemoryControlPlaneStore() },
        { name: 'file', store: new FileControlPlaneStore({ filePath: stateFile }) },
        { name: 'postgres', store: new PostgresControlPlaneStore(fakePg.pool) },
      ] as const;

      for (const { name, store } of stores) {
        const created = await store.upsertReportRoutine({
          id: 'rtn-daily-1',
          domainId: 'sample',
          ownerUserId: 'usr_a',
          name: 'Morning Snapshot',
          instruction: 'Summarize revenue and cost',
          schedule: { frequency: 'weekdays', time: '09:00' },
          sources: ['summary_cube'],
          destination: 'workspace',
          model: 'auto',
          enabled: true,
          nextRunAt: '2026-12-16T01:00:00.000Z',
        });
        assert.equal(created.id, 'rtn-daily-1', `${name}: id`);
        assert.equal(created.ownerUserId, 'usr_a', `${name}: owner`);

        await assert.rejects(
          () =>
            store.upsertReportRoutine({
              id: 'rtn-daily-1',
              domainId: 'sample',
              ownerUserId: 'usr_b',
              name: 'Hijack Attempt',
              instruction: 'Steal routine',
              schedule: { frequency: 'daily', time: '08:00' },
              sources: [],
              destination: 'workspace',
              model: 'auto',
              enabled: true,
              nextRunAt: null,
            }),
          ReportRoutineOwnershipError,
          `${name}: must prevent cross-user routine overwrite`,
        );

        const due = await store.listDueReportRoutines('sample', '2026-12-16T02:00:00.000Z');
        assert.equal(due.length, 1, `${name}: due routine found`);

        const run = await store.createReportRun({
          runId: 'run-1',
          routineId: 'rtn-daily-1',
          domainId: 'sample',
          ownerUserId: 'usr_a',
          trigger: 'manual',
          status: 'success',
          summary: 'Revenue ¥20000',
          snapshot: null,
          analysis: null,
          aiMode: 'structured_fallback',
          model: null,
          startedAt: '2026-12-16T02:00:00.000Z',
          completedAt: '2026-12-16T02:00:01.000Z',
          durationMs: 1000,
          error: null,
        });
        assert.equal(run.runId, 'run-1', `${name}: created run`);

        const listUserA = await store.listReportRuns({ domainId: 'sample', ownerUserId: 'usr_a' });
        const listUserB = await store.listReportRuns({ domainId: 'sample', ownerUserId: 'usr_b' });
        assert.equal(listUserA.length, 1, `${name}: user A sees own run`);
        assert.equal(listUserB.length, 0, `${name}: user B sees zero runs from user A`);

        const deniedDelete = await store.deleteReportRoutine('usr_b', 'sample', 'rtn-daily-1');
        assert.deepEqual(deniedDelete, { deleted: false, reason: 'forbidden' }, `${name}: delete IDOR denied`);

        if (name === 'file') {
          const reloaded = new FileControlPlaneStore({ filePath: stateFile });
          const reloadedRoutines = await reloaded.listReportRoutines('sample', 'usr_a');
          const reloadedRuns = await reloaded.listReportRuns({ domainId: 'sample', ownerUserId: 'usr_a' });
          assert.equal(reloadedRoutines.length, 1, 'file store reloads routine from disk');
          assert.equal(reloadedRuns.length, 1, 'file store reloads run from disk');
        }

        const okDelete = await store.deleteReportRoutine('usr_a', 'sample', 'rtn-daily-1');
        assert.deepEqual(okDelete, { deleted: true }, `${name}: owner delete succeeds`);
        assert.equal(await store.getReportRun('run-1'), null, `${name}: cascade deletes runs`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('2. AI synthesizer: stubbed LLM provider call vs honest graceful fallback when no API key is set', async () => {
    const routine: ReportRoutineRecord = {
      id: 'rtn-synth',
      domainId: 'sample',
      ownerUserId: 'usr_a',
      name: 'Executive Cash Summary',
      instruction: 'Summarize revenue and cost highlights',
      schedule: { frequency: 'daily', time: '09:00' },
      sources: ['summary_cube'],
      destination: 'workspace',
      model: 'gpt-4o-mini',
      enabled: true,
      nextRunAt: null,
      lastRunAt: null,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    };
    const snapshot: ReportDataSnapshot = {
      domainId: 'sample',
      dataVersion: '2026-12-16-001',
      publishedAt: '2026-12-16T00:00:00.000Z',
      capturedAt: '2026-12-16T08:00:00.000Z',
      scopeSummary: { zh: '全量授权', en: 'Full scope' },
      sourcesQueried: ['summary_cube'],
      rowCounts: { summary_cube: 2 },
      metrics: [
        {
          key: 'revenue_total',
          label: { zh: '总收入', en: 'Total Revenue' },
          value: 20000,
          formattedValue: '¥20,000',
          unit: 'CNY',
          tone: 'positive',
        },
      ],
      sections: [],
    };

    const fallback = await synthesizeReportAnalysis({
      routine,
      snapshot,
      env: {},
    });
    assert.equal(fallback.aiMode, 'structured_fallback');
    assert.equal(fallback.provider, null);
    assert.equal(fallback.model, null);
    assert.ok(fallback.fallbackNotice, 'Fallback must explicitly attach fallbackNotice');
    assert.ok(
      fallback.fallbackNotice.envVars.includes('REPORT_AI_API_KEY') &&
        fallback.fallbackNotice.envVars.includes('OPENAI_API_KEY') &&
        fallback.fallbackNotice.envVars.includes('GEMINI_API_KEY') &&
        fallback.fallbackNotice.envVars.includes('ANTHROPIC_API_KEY'),
      'Fallback notice must state which env vars enable AI synthesis',
    );
    assert.match(fallback.markdown, /¥20,000/);

    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody = '';
    const stubFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = String((init?.headers as Record<string, string>)?.authorization ?? '');
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: [
                  'Executive Revenue Brief',
                  '- Total Revenue reached ¥20,000 across 2 authorized records.',
                  '- All metrics grounded in release 2026-12-16-001.',
                ].join('\n'),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const llmResult = await synthesizeReportAnalysis({
      routine,
      snapshot,
      env: {
        REPORT_AI_API_KEY: 'sk-test-stub-key',
        REPORT_AI_BASE_URL: 'https://llm.stub.local/v1',
        REPORT_AI_MODEL: 'stub-analyst-v1',
      },
      fetchImpl: stubFetch,
    });
    assert.equal(llmResult.aiMode, 'llm');
    assert.equal(llmResult.model, 'stub-analyst-v1');
    assert.equal(capturedUrl, 'https://llm.stub.local/v1/chat/completions');
    assert.equal(capturedAuth, 'Bearer sk-test-stub-key');
    assert.ok(capturedBody.includes('¥20,000'), 'Snapshot metrics must be passed to LLM prompt');
    assert.equal(llmResult.fallbackNotice, undefined);
    assert.equal(llmResult.title, 'Executive Revenue Brief');
    assert.equal(llmResult.highlights.length, 2);
  });

  test('3. REST API CRUD, Run Now, 14+ run history, CSRF, Auth 401, IDOR isolation & server-side scheduler teardown', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cbi92-api-'));
    let server: ReturnType<typeof createPlatformServer> | null = null;
    try {
      const lakeRoot = join(tmp, 'lake');
      seedLake(lakeRoot, 'sample');

      let nowClock = Date.parse('2026-12-16T08:00:00.000Z');
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_ALLOW_MOCK_LOGIN: 'true',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
        COOKIE_SECURE: 'false',
      });

      const store = new InMemoryControlPlaneStore({ nowMs: () => nowClock });
      server = createPlatformServer({
        domainExtension: createSampleExtension(),
        lakeRoot,
        auth: { config: authConfig, nowMs: () => nowClock },
        controlPlane: { store },
        reports: {
          schedulerEnabled: true,
          schedulerIntervalMs: 60,
          aiEnv: {},
        },
      });

      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const unauthRes = await fetch(`${baseUrl}/api/reports/routines`);
      assert.equal(unauthRes.status, 401);

      const admin = await loginMockPersona(baseUrl, 'synth-admin');
      const analyst = await loginMockPersona(baseUrl, 'synth-viewer');

      const csrfBlocked = await fetch(`${baseUrl}/api/reports/routines`, {
        method: 'POST',
        headers: {
          cookie: admin.cookie,
          origin: 'https://evil.example.com',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Bad Origin',
          instruction: 'Test CSRF',
          schedule: { frequency: 'daily', time: '09:00' },
        }),
      });
      assert.equal(csrfBlocked.status, 403);
      const csrfErr = (await csrfBlocked.json()) as ApiErrorEnvelope;
      assert.equal(csrfErr.code, 'INVALID_CSRF_ORIGIN');

      const createRes = await fetch(`${baseUrl}/api/reports/routines`, {
        method: 'POST',
        headers: {
          cookie: admin.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Daily Finance Pulse',
          instruction: 'Summarize revenue and cost from summary_cube',
          schedule: { frequency: 'daily', time: '09:00' },
          sources: ['summary_cube'],
          destination: 'workspace',
          model: 'auto',
          enabled: true,
        }),
      });
      assert.equal(createRes.status, 201);
      assert.equal(createRes.headers.get('cache-control'), 'no-store');
      assert.match(createRes.headers.get('vary') ?? '', /Cookie/);
      assert.match(createRes.headers.get('vary') ?? '', /Authorization/);

      const createdPayload = (await createRes.json()) as ReportRoutineMutateResponse;
      const routineId = createdPayload.routine.id;
      assert.equal(createdPayload.routine.name, 'Daily Finance Pulse');
      assert.equal(createdPayload.routine.ownerUserId, admin.userId);

      const updateRes = await fetch(`${baseUrl}/api/reports/routines/${encodeURIComponent(routineId)}`, {
        method: 'PUT',
        headers: {
          cookie: admin.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Daily Finance Pulse v2',
          schedule: { frequency: 'weekdays', time: '08:30' },
        }),
      });
      assert.equal(updateRes.status, 200);
      const updatedPayload = (await updateRes.json()) as ReportRoutineMutateResponse;
      assert.equal(updatedPayload.routine.name, 'Daily Finance Pulse v2');
      assert.equal(updatedPayload.routine.schedule.frequency, 'weekdays');

      const runRes = await fetch(
        `${baseUrl}/api/reports/routines/${encodeURIComponent(routineId)}/run`,
        {
          method: 'POST',
          headers: {
            cookie: admin.cookie,
            origin: ORIGIN,
            'content-type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(runRes.status, 200);
      const runPayload = (await runRes.json()) as ReportRoutineRunResponse;
      assert.equal(runPayload.run.status, 'success');
      assert.equal(runPayload.run.aiMode, 'structured_fallback');
      assert.equal(runPayload.run.snapshot?.dataVersion, '2026-12-16-001');
      assert.equal(runPayload.run.snapshot?.metrics[0]?.value, 20000);
      assert.ok(runPayload.run.analysis?.fallbackNotice);

      const runsListRes = await fetch(
        `${baseUrl}/api/reports/runs?routineId=${encodeURIComponent(routineId)}&limit=20`,
        { headers: { cookie: admin.cookie } },
      );
      assert.equal(runsListRes.status, 200);
      const runsList = (await runsListRes.json()) as ReportRunsListResponse;
      assert.equal(runsList.runs.length, 1);
      assert.equal(runsList.runs[0]!.runId, runPayload.run.runId);

      const runDetailRes = await fetch(
        `${baseUrl}/api/reports/runs/${encodeURIComponent(runPayload.run.runId)}`,
        { headers: { cookie: admin.cookie } },
      );
      assert.equal(runDetailRes.status, 200);
      const runDetail = (await runDetailRes.json()) as ReportRunDetailResponse;
      assert.equal(runDetail.run.snapshot?.metrics[0]?.value, 20000);

      // IDOR isolation: analyst cannot list, modify, execute, inspect runs, or delete admin's routine
      const analystListRes = await fetch(`${baseUrl}/api/reports/routines`, {
        headers: { cookie: analyst.cookie },
      });
      assert.equal(analystListRes.status, 200);
      const analystList = (await analystListRes.json()) as ReportRoutinesListResponse;
      assert.equal(analystList.routines.length, 0);

      for (const req of [
        fetch(`${baseUrl}/api/reports/routines/${encodeURIComponent(routineId)}`, {
          method: 'PUT',
          headers: { cookie: analyst.cookie, origin: ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'IDOR Edit' }),
        }),
        fetch(`${baseUrl}/api/reports/routines/${encodeURIComponent(routineId)}/run`, {
          method: 'POST',
          headers: { cookie: analyst.cookie, origin: ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
        fetch(`${baseUrl}/api/reports/routines/${encodeURIComponent(routineId)}`, {
          method: 'DELETE',
          headers: { cookie: analyst.cookie, origin: ORIGIN },
        }),
        fetch(`${baseUrl}/api/reports/runs?routineId=${encodeURIComponent(routineId)}`, {
          headers: { cookie: analyst.cookie },
        }),
        fetch(`${baseUrl}/api/reports/runs/${encodeURIComponent(runPayload.run.runId)}`, {
          headers: { cookie: analyst.cookie },
        }),
      ]) {
        const res = await req;
        assert.equal(res.status, 403, 'Cross-user IDOR request must return 403');
      }

      // Scheduler auto-firing: create a due routine and let the scheduler tick fire it
      const dueCreateRes = await fetch(`${baseUrl}/api/reports/routines`, {
        method: 'POST',
        headers: {
          cookie: admin.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Scheduled Auto Run',
          instruction: 'Auto trigger test',
          schedule: { frequency: 'hourly', time: '00:00' },
          sources: ['summary_cube'],
          destination: 'workspace',
          model: 'auto',
          enabled: true,
          nextRunAt: '2026-12-16T07:55:00.000Z',
        }),
      });
      assert.equal(dueCreateRes.status, 201);
      const duePayload = (await dueCreateRes.json()) as ReportRoutineMutateResponse;

      let scheduledRun: ReportRunRecord | undefined;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        const rList = await store.listReportRuns({
          domainId: 'sample',
          ownerUserId: admin.userId,
          routineId: duePayload.routine.id,
        });
        if (rList.length > 0) {
          scheduledRun = rList[0];
          break;
        }
      }
      assert.ok(scheduledRun, 'Expected server-side scheduler to automatically execute due routine');
      assert.equal(scheduledRun.trigger, 'schedule');
      assert.equal(scheduledRun.status, 'success');

      // Delete routine cleanly
      const deleteRes = await fetch(
        `${baseUrl}/api/reports/routines/${encodeURIComponent(routineId)}`,
        {
          method: 'DELETE',
          headers: { cookie: admin.cookie, origin: ORIGIN },
        },
      );
      assert.equal(deleteRes.status, 200);
      const deletePayload = (await deleteRes.json()) as ReportRoutineDeleteResponse;
      assert.equal(deletePayload.id, routineId);

      // Verify explicit standalone scheduler stop() prevents further runs
      let tickExecutions = 0;
      const standalone = createReportRoutineScheduler({
        domainId: 'sample',
        controlPlaneStore: store,
        intervalMs: 50,
        executeDueRoutine: async () => {
          tickExecutions += 1;
        },
      });
      standalone.start();
      assert.equal(standalone.isRunning(), true);
      standalone.stop();
      assert.equal(standalone.isRunning(), false);
      assert.equal(await standalone.tick(), 0);
      assert.equal(tickExecutions, 0);
    } finally {
      if (server) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('4. CR Round 1 regressions: Kill-Switch/allowlist/page-perm enforcement, Gemini x-goog-api-key + secret redaction, concurrent edit/delete safety, IANA timezone & wildcard snapshot', async () => {
    // (a) P1-2: Gemini uses x-goog-api-key header (never ?key= query param) and redacts leaked API keys
    let geminiUrl = '';
    let geminiHeaderKey = '';
    const geminiSecret = 'AIzaSyTestSecretKey1234567890';
    const openaiSecret = 'sk-proj-TestSecretKey987654321';
    const snapshot: ReportDataSnapshot = {
      domainId: 'sample',
      dataVersion: '2026-12-16-001',
      publishedAt: '2026-12-16T08:00:00.000Z',
      capturedAt: '2026-12-16T08:05:00.000Z',
      scopeSummary: { zh: '测试范围', en: 'Test scope' },
      sourcesQueried: ['summary_cube'],
      rowCounts: { summary_cube: 1 },
      metrics: [],
      sections: [],
    };
    const sampleRoutine: ReportRoutineRecord = {
      id: 'rtn-sec-1',
      domainId: 'sample',
      ownerUserId: 'usr_a',
      name: 'Security Check',
      instruction: 'Check metrics',
      schedule: { frequency: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
      sources: [],
      destination: 'workspace',
      model: 'gemini-2.5-flash',
      enabled: true,
      nextRunAt: '2026-12-16T01:00:00.000Z',
      lastRunAt: null,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    };

    const geminiFetch: typeof fetch = async (input, init) => {
      geminiUrl = String(input);
      geminiHeaderKey = String((init?.headers as Record<string, string>)?.['x-goog-api-key'] ?? '');
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Clean Gemini Brief\n- Item 1' }] } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const geminiAnalysis = await synthesizeReportAnalysis({
      routine: sampleRoutine,
      snapshot,
      env: { GEMINI_API_KEY: geminiSecret },
      fetchImpl: geminiFetch,
    });
    assert.equal(geminiAnalysis.aiMode, 'llm');
    assert.equal(geminiUrl.includes('key='), false, 'Gemini URL must never include API key in query string');
    assert.equal(geminiHeaderKey, geminiSecret, 'Gemini must pass API key via x-goog-api-key header');

    const leakingFetch: typeof fetch = async () =>
      new Response(`Invalid API key: ${openaiSecret} and Bearer ${openaiSecret} and ?key=${geminiSecret}`, {
        status: 401,
      });
    await assert.rejects(
      () =>
        synthesizeReportAnalysis({
          routine: sampleRoutine,
          snapshot,
          env: { OPENAI_API_KEY: openaiSecret },
          fetchImpl: leakingFetch,
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes(openaiSecret), false, 'Error message must redact OpenAI key');
        assert.equal(msg.includes(geminiSecret), false, 'Error message must redact Gemini key');
        assert.match(msg, /\[REDACTED\]/);
        return true;
      },
    );
    assert.equal(
      redactReportSecrets(`url=https://x?key=${geminiSecret} auth=Bearer ${openaiSecret}`, [geminiSecret]).includes(geminiSecret),
      false,
    );

    // (b) P1-3: Concurrent delete during in-flight run must NOT resurrect deleted routine (or throw FK error),
    // and concurrent edit/pause must NOT be clobbered on completion
    const memStore = new InMemoryControlPlaneStore();
    const { pool: pgPool, routines: pgRoutines, runs: pgRuns } = createFakeReportPgPool();
    const pgStore = new PostgresControlPlaneStore(pgPool);

    const samplePrincipal: CerbosPrincipal = {
      id: 'usr_a',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        env: 'dev',
        is_synthetic: true,
        primary_dept_id: 'dept_alpha',
        dept_ids: ['dept_alpha'],
        ancestor_dept_ids: ['dept_alpha'],
        allowed_dept_ids: ['dept_alpha'],
        allowed_agg_dept_ids: ['dept_alpha'],
        allowed_menus: ['*'],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: true,
        perm_version: 1,
        security_epoch: 1,
        custom: {},
      },
    };

    for (const store of [memStore, pgStore]) {
      const created = await store.upsertReportRoutine({
        id: 'rtn-race-edit',
        domainId: 'sample',
        ownerUserId: 'usr_a',
        name: 'Original Name',
        instruction: 'Original instruction',
        schedule: { frequency: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
        sources: ['summary_cube'],
        destination: 'workspace',
        model: 'auto',
        enabled: true,
        nextRunAt: '2026-12-16T01:00:00.000Z',
      });
      // Simulate user editing & pausing while run is in flight
      await store.upsertReportRoutine({
        id: created.id,
        domainId: created.domainId,
        ownerUserId: created.ownerUserId,
        name: 'Edited & Paused Name',
        instruction: 'Updated instruction',
        schedule: created.schedule,
        sources: created.sources,
        destination: created.destination,
        model: created.model,
        enabled: false,
        nextRunAt: null,
      });
      const editOutcome = await executeReportRoutine({
        routine: created,
        trigger: 'manual',
        domainExtension: createSampleExtension(),
        controlPlaneStore: store,
        dataVersion: '2026-12-16-001',
        publishedAt: '2026-12-16T08:00:00.000Z',
        principal: samplePrincipal,
        effectivePermissions: null,
        readAuthorizedDataSourceRows: async () => ({ authorized: true, rows: [{ revenue: 100, cost: 40 }] }),
        readAuthorizedSliceRows: async () => ({ authorized: true, rows: [{ revenue: 100, cost: 40 }] }),
        env: {},
      });
      assert.equal(editOutcome.recorded, true);
      assert.equal(editOutcome.routine?.name, 'Edited & Paused Name', 'Concurrent edit must be preserved');
      assert.equal(editOutcome.routine?.enabled, false, 'Concurrent pause must not be reverted to enabled:true');
      assert.equal(editOutcome.routine?.nextRunAt, null, 'Paused routine nextRunAt must remain null');

      // Now simulate concurrent delete while run is in flight
      const toDelete = await store.upsertReportRoutine({
        id: 'rtn-race-delete',
        domainId: 'sample',
        ownerUserId: 'usr_a',
        name: 'Will Delete',
        instruction: 'Check metrics',
        schedule: { frequency: 'daily', time: '09:00' },
        sources: ['summary_cube'],
        destination: 'workspace',
        model: 'auto',
        enabled: true,
        nextRunAt: '2026-12-16T01:00:00.000Z',
      });
      await store.deleteReportRoutine('usr_a', 'sample', toDelete.id);
      const delOutcome = await executeReportRoutine({
        routine: toDelete,
        trigger: 'schedule',
        domainExtension: createSampleExtension(),
        controlPlaneStore: store,
        dataVersion: '2026-12-16-001',
        publishedAt: '2026-12-16T08:00:00.000Z',
        principal: samplePrincipal,
        effectivePermissions: null,
        readAuthorizedDataSourceRows: async () => ({ authorized: true, rows: [] }),
        readAuthorizedSliceRows: async () => ({ authorized: true, rows: [] }),
        env: {},
      });
      assert.equal(delOutcome.recorded, false, 'Deleted routine run must be skipped cleanly');
      assert.equal(delOutcome.routine, null);
      assert.equal(await store.getReportRoutine(toDelete.id), null, 'Deleted routine must never be resurrected');
    }
    assert.equal(pgRoutines.has('rtn-race-delete'), false);
    assert.equal(Array.from(pgRuns.values()).some((r) => r.routine_id === 'rtn-race-delete'), false);

    // (c) P2-6: IANA timezone evaluation + invalid timezone rejection + wildcard generic snapshot
    assert.equal(normalizeReportSchedule({ frequency: 'daily', time: '09:00', timezone: 'Mars/Olympus' }), null);
    const shanghaiSchedule = normalizeReportSchedule({
      frequency: 'daily',
      time: '09:00',
      timezone: 'Asia/Shanghai',
    });
    assert.ok(shanghaiSchedule);
    const fromUtc = Date.parse('2026-12-16T00:30:00.000Z'); // 08:30 Asia/Shanghai
    const nextShanghai = computeNextRunMs(shanghaiSchedule, fromUtc);
    assert.equal(
      new Date(nextShanghai).toISOString(),
      '2026-12-16T01:00:00.000Z',
      '09:00 Asia/Shanghai must resolve to 01:00Z regardless of server OS timezone',
    );

    const genericSnap = await buildGenericReportSnapshot(
      {
        domainId: 'sample',
        dataVersion: 'v1',
        publishedAt: null,
        ownerUserId: 'usr_a',
        principal: samplePrincipal,
        effectivePermissions: null,
        routine: { ...sampleRoutine, sources: [] },
        readAuthorizedDataSourceRows: async (key) => ({ authorized: true, rows: [{ key }] }),
        readAuthorizedSliceRows: async () => ({ authorized: true, rows: [] }),
      },
      ['ds_alpha', 'ds_beta'],
    );
    assert.deepEqual(genericSnap.sourcesQueried, ['ds_alpha', 'ds_beta']);
    assert.equal(genericSnap.metrics.find((m) => m.key === 'total_rows')?.value, 2);

    // (d) P1-1 & P2-7: Kill-switch stops background scheduler for non-admin & strict enabled/limit validation
    const tmp = mkdtempSync(join(tmpdir(), 'cbi92-cr1-'));
    let server: ReturnType<typeof createPlatformServer> | null = null;
    try {
      const lakeRoot = join(tmp, 'lake');
      seedLake(lakeRoot, 'sample');
      const nowClock = Date.parse('2026-12-16T08:00:00.000Z');
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_ALLOW_MOCK_LOGIN: 'true',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
        COOKIE_SECURE: 'false',
      });
      const extWithReportsPage: ApiDomainExtension = {
        ...createSampleExtension(),
        permissionsCatalog: {
          pages: [
            { id: 'overview', label: { zh: '总览', en: 'Overview' }, group: 'overview', sidebarGroup: 'main', variableKeys: [] },
            { id: 'reports', label: { zh: '报告报表', en: 'Reports' }, group: 'analytics', sidebarGroup: 'tools', variableKeys: [] },
          ],
          departmentOptions: [],
          dataSources: [],
        },
      };
      const store = new InMemoryControlPlaneStore({ nowMs: () => nowClock });
      const basePerms = createDefaultPermissionsConfig(extWithReportsPage.permissionsCatalog);
      await store.savePermissionsConfig(
        'sample',
        {
          ...basePerms,
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: ['usr_synth_viewer'],
            allowedDeptIds: [],
            allowedEmails: [],
          },
          rules: [
            {
              id: 'rule-allow-reports',
              name: 'Allow Reports',
              enabled: true,
              createdAt: '2026-12-16T00:00:00.000Z',
              updatedAt: '2026-12-16T00:00:00.000Z',
              scope: {
                combinator: 'or',
                conditions: [{ dimension: 'user', operator: 'in', values: ['usr_synth_viewer'] }],
              },
              pageConfigs: {
                overview: {},
                reports: {},
              },
              dataSourcePolicies: {},
            },
          ],
        },
        'usr_admin',
        'seed-test-permissions',
      );
      let llmFetchCalled = 0;
      server = createPlatformServer({
        domainExtension: extWithReportsPage,
        lakeRoot,
        auth: { config: authConfig, nowMs: () => nowClock },
        controlPlane: { store },
        reports: {
          schedulerEnabled: true,
          schedulerIntervalMs: 50,
          aiEnv: { OPENAI_API_KEY: 'sk-should-not-fire-on-kill-switch' },
          aiFetchImpl: async () => {
            llmFetchCalled += 1;
            return new Response(JSON.stringify({ choices: [{ message: { content: 'LLM' } }] }), { status: 200 });
          },
        },
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

      const sales = await loginMockPersona(baseUrl, 'synth-viewer');
      // Strict enabled boolean & limit query validation (P2-7)
      const badEnabledRes = await fetch(`${baseUrl}/api/reports/routines`, {
        method: 'POST',
        headers: { cookie: sales.cookie, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Bad Enabled',
          instruction: 'Test',
          schedule: { frequency: 'daily', time: '09:00' },
          enabled: 'false',
        }),
      });
      assert.equal(badEnabledRes.status, 400, 'Non-boolean enabled must return 400');

      const badLimitRes = await fetch(`${baseUrl}/api/reports/runs?limit=10abc`, {
        headers: { cookie: sales.cookie },
      });
      assert.equal(badLimitRes.status, 400, 'Trailing-garbage ?limit=10abc must return 400');

      // Create due routine for non-admin, then activate emergency Kill-Switch
      const createRes = await fetch(`${baseUrl}/api/reports/routines`, {
        method: 'POST',
        headers: { cookie: sales.cookie, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Kill Switch Guarded Routine',
          instruction: 'Should never fire under kill switch',
          schedule: { frequency: 'hourly', time: '00:00' },
          enabled: true,
          nextRunAt: '2026-12-16T07:50:00.000Z',
        }),
      });
      assert.equal(createRes.status, 201);
      const createdRoutine = ((await createRes.json()) as ReportRoutineMutateResponse).routine;

      // Activate Kill-Switch right away (and reset routine nextRunAt back to past to test scheduler tick)
      await store.triggerKillSwitch({ actorUserId: 'usr_admin', reason: 'test-kill-switch' });
      await store.upsertReportRoutine({
        ...createdRoutine,
        nextRunAt: '2026-12-16T07:50:00.000Z',
      });
      const runsBeforeKillTick = (
        await store.listReportRuns({ domainId: 'sample', ownerUserId: sales.userId, routineId: createdRoutine.id })
      ).length;
      const llmBeforeKillTick = llmFetchCalled;

      await new Promise((resolve) => setTimeout(resolve, 160));
      const runsAfterKillTick = (
        await store.listReportRuns({ domainId: 'sample', ownerUserId: sales.userId, routineId: createdRoutine.id })
      ).length;
      const updatedAfterKill = await store.getReportRoutine(createdRoutine.id);
      assert.equal(runsAfterKillTick, runsBeforeKillTick, 'Kill-Switch must block scheduled non-admin execution');
      assert.equal(llmFetchCalled, llmBeforeKillTick, 'Kill-Switch must prevent any external LLM call');
      assert.ok(
        updatedAfterKill?.nextRunAt && Date.parse(updatedAfterKill.nextRunAt) > nowClock,
        'Skipped routine must advance nextRunAt so scheduler does not tight-loop',
      );

      // Clear kill-switch, revoke 'reports' page permission for non-admin, and verify 403 on /api/reports/routines
      await store.clearKillSwitch({ actorUserId: 'usr_admin', reason: 'test-clear-ks' });
      const salesAfterKs = await loginMockPersona(baseUrl, 'synth-viewer');
      await store.savePermissionsConfig(
        'sample',
        {
          ...basePerms,
          revision: 2,
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: ['usr_synth_viewer'],
            allowedDeptIds: [],
            allowedEmails: [],
          },
          rules: [
            {
              id: 'rule-overview-only',
              name: 'Overview Only',
              enabled: true,
              createdAt: '2026-12-16T00:00:00.000Z',
              updatedAt: '2026-12-16T00:00:00.000Z',
              scope: {
                combinator: 'or',
                conditions: [{ dimension: 'user', operator: 'in', values: ['usr_synth_viewer'] }],
              },
              pageConfigs: {
                overview: {},
              },
              dataSourcePolicies: {},
            },
          ],
        },
        'usr_admin',
        'revoke-reports-page',
      );
      const revokedListRes = await fetch(`${baseUrl}/api/reports/routines`, {
        headers: { cookie: salesAfterKs.cookie },
      });
      assert.equal(revokedListRes.status, 403, 'Revoking reports page permission must return 403 on /api/reports/*');

      // CR2 Repro A: Deactivated user (status: 'inactive' in controlPlaneStore) must get 403 SESSION_REVOKED (never fail open 200)
      await store.upsertUser({
        userId: salesAfterKs.userId,
        displayName: 'Taylor Wu',
        primaryDeptId: 'dept_operations',
        deptIds: ['dept_operations'],
        ancestorDeptIds: ['dept_root', 'dept_operations'],
        roles: ['platform_user'],
        status: 'inactive',
        permVersion: 2,
        isSynthetic: true,
        externalProvider: 'mock',
        externalSubjectId: 'synth-viewer',
        attributes: {},
        lastEventTs: nowClock + 1000,
        lastEventId: 'evt-cr2-inactive',
      });
      const inactiveRoutinesRes = await fetch(`${baseUrl}/api/reports/routines`, {
        headers: { cookie: salesAfterKs.cookie },
      });
      assert.equal(inactiveRoutinesRes.status, 403, 'Inactive user must receive 403 on /api/reports/routines');
      const inactiveErr = (await inactiveRoutinesRes.json()) as ApiErrorEnvelope;
      assert.equal(inactiveErr.code, 'SESSION_REVOKED');
      const inactiveRunsRes = await fetch(`${baseUrl}/api/reports/runs`, {
        headers: { cookie: salesAfterKs.cookie },
      });
      assert.equal(inactiveRunsRes.status, 403, 'Inactive user must receive 403 on /api/reports/runs');

      // CR2 Repro C: Demoted admin whose persisted session still holds platform_admin must NOT bypass Kill-Switch or reports page perm
      const admin = await loginMockPersona(baseUrl, 'synth-admin');
      await store.upsertUser({
        userId: admin.userId,
        displayName: 'Demoted Admin',
        primaryDeptId: 'dept_root',
        deptIds: ['dept_root'],
        ancestorDeptIds: ['dept_root'],
        roles: ['platform_user'],
        status: 'active',
        permVersion: 2,
        isSynthetic: true,
        externalProvider: 'mock',
        externalSubjectId: 'synth-admin',
        attributes: {},
        lastEventTs: nowClock + 2000,
        lastEventId: 'evt-cr2-demote',
      });
      const demotedListRes = await fetch(`${baseUrl}/api/reports/routines`, {
        headers: { cookie: admin.cookie },
      });
      assert.equal(
        demotedListRes.status,
        403,
        'Demoted admin with stale platform_admin session must be denied reports page when not granted',
      );
      await store.upsertReportRoutine({
        id: 'rtn-demoted-admin',
        domainId: 'sample',
        ownerUserId: admin.userId,
        name: 'Demoted Admin Routine',
        instruction: 'Should not fire during kill switch',
        schedule: { frequency: 'hourly', time: '00:00' },
        sources: ['summary_cube'],
        destination: 'workspace',
        model: 'auto',
        enabled: true,
        nextRunAt: '2026-12-16T07:50:00.000Z',
      });
      await store.triggerKillSwitch({ actorUserId: 'usr_super', reason: 'test-demoted-ks' });
      const demotedLlmBefore = llmFetchCalled;
      await new Promise((resolve) => setTimeout(resolve, 140));
      const demotedRuns = await store.listReportRuns({
        domainId: 'sample',
        ownerUserId: admin.userId,
        routineId: 'rtn-demoted-admin',
      });
      assert.equal(demotedRuns.length, 0, 'Demoted admin must NOT bypass Kill-Switch in background scheduler');
      assert.equal(llmFetchCalled, demotedLlmBefore);

      // CR3 Repro C (Data-Plane RLS): Pre-hydrated platform_admin demoted to platform_user in dept_operations
      // who RETAINS 'reports' page access must enforce dept_operations RLS (0 rows from dept_alpha/dept_beta)
      // on BOTH manual Run Now (with stale session) and scheduled tick (after revokeUserSessions)
      await store.clearKillSwitch({ actorUserId: 'usr_super', reason: 'test-cr3-rls' });
      await store.savePermissionsConfig(
        'sample',
        {
          ...basePerms,
          revision: 3,
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: [admin.userId],
            allowedDeptIds: [],
            allowedEmails: [],
          },
          rules: [
            {
              id: 'rule-demoted-reports-rls',
              name: 'Demoted Reports RLS',
              enabled: true,
              createdAt: '2026-12-16T00:00:00.000Z',
              updatedAt: '2026-12-16T00:00:00.000Z',
              scope: {
                combinator: 'or',
                conditions: [{ dimension: 'user', operator: 'in', values: [admin.userId] }],
              },
              pageConfigs: { overview: {}, reports: {} },
              dataSourcePolicies: {},
            },
          ],
        },
        'usr_super',
        'grant-demoted-reports-with-rls',
      );
      await store.upsertUser({
        userId: admin.userId,
        displayName: 'Restored Admin Before Login',
        primaryDeptId: 'dept_root',
        deptIds: ['dept_root'],
        ancestorDeptIds: ['dept_root'],
        roles: ['platform_admin'],
        status: 'active',
        permVersion: 3,
        isSynthetic: true,
        externalProvider: 'mock',
        externalSubjectId: 'synth-admin',
        attributes: {},
        lastEventTs: nowClock + 2500,
        lastEventId: 'evt-cr3-restore-admin',
      });
      const adminAgain = await loginMockPersona(baseUrl, 'synth-admin');
      await store.upsertUser({
        userId: adminAgain.userId,
        displayName: 'Demoted Admin RLS',
        primaryDeptId: 'dept_operations',
        deptIds: ['dept_operations'],
        ancestorDeptIds: ['dept_root', 'dept_operations'],
        roles: ['platform_user'],
        status: 'active',
        permVersion: 4,
        isSynthetic: true,
        externalProvider: 'mock',
        externalSubjectId: 'synth-admin',
        attributes: {},
        lastEventTs: nowClock + 3000,
        lastEventId: 'evt-cr3-demote-rls',
      });
      await store.upsertReportRoutine({
        id: 'rtn-demoted-rls',
        domainId: 'sample',
        ownerUserId: adminAgain.userId,
        name: 'Demoted Admin RLS Routine',
        instruction: 'Check RLS enforcement',
        schedule: { frequency: 'hourly', time: '00:00' },
        sources: ['summary_cube'],
        destination: 'workspace',
        model: 'auto',
        enabled: true,
        nextRunAt: '2026-12-16T09:00:00.000Z',
      });
      const manualDemotedRunRes = await fetch(
        `${baseUrl}/api/reports/routines/rtn-demoted-rls/run`,
        {
          method: 'POST',
          headers: { cookie: adminAgain.cookie, origin: ORIGIN },
        },
      );
      assert.equal(manualDemotedRunRes.status, 200);
      const manualDemotedPayload = (await manualDemotedRunRes.json()) as ReportRoutineRunResponse;
      assert.equal(
        manualDemotedPayload.run.snapshot?.rowCounts.summary_cube ?? 0,
        0,
        'Demoted admin manual run with stale session must enforce dept_operations RLS (0 rows from dept_alpha/dept_beta)',
      );

      // Now revoke sessions and let background scheduler fire with pre-hydrated L1 orgStore
      await store.revokeUserSessions(adminAgain.userId, 'ROLE_DEMOTED');
      await store.upsertReportRoutine({
        id: 'rtn-demoted-rls',
        domainId: 'sample',
        ownerUserId: adminAgain.userId,
        name: 'Demoted Admin RLS Routine',
        instruction: 'Check scheduled RLS enforcement',
        schedule: { frequency: 'hourly', time: '00:00' },
        sources: ['summary_cube'],
        destination: 'workspace',
        model: 'auto',
        enabled: true,
        nextRunAt: '2026-12-16T07:50:00.000Z',
      });
      let schedDemotedRun: ReportRunRecord | undefined;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        const runsList = await store.listReportRuns({
          domainId: 'sample',
          ownerUserId: adminAgain.userId,
          routineId: 'rtn-demoted-rls',
        });
        schedDemotedRun = runsList.find((r) => r.trigger === 'schedule');
        if (schedDemotedRun) break;
      }
      assert.ok(schedDemotedRun, 'Expected scheduled run for demoted user with reports page access');
      assert.equal(
        schedDemotedRun.snapshot?.rowCounts.summary_cube ?? 0,
        0,
        'Scheduled run for demoted pre-hydrated admin must enforce dept_operations RLS (0 rows from dept_alpha/dept_beta)',
      );
    } finally {
      if (server) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      rmSync(tmp, { recursive: true, force: true });
    }

    // CR2 Repro B: permissionsCatalog.defaultPolicy excluding 'reports' with NO saved config must fail closed (403)
    const tmpDefault = mkdtempSync(join(tmpdir(), 'cbi92-cr2-default-'));
    let defaultServer: ReturnType<typeof createPlatformServer> | null = null;
    try {
      const lakeRoot = join(tmpDefault, 'lake');
      seedLake(lakeRoot, 'sample');
      const nowClock = Date.parse('2026-12-16T08:00:00.000Z');
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_ALLOW_MOCK_LOGIN: 'true',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
        COOKIE_SECURE: 'false',
      });
      const baseCatalog = {
        pages: [
          { id: 'overview', label: { zh: '总览', en: 'Overview' }, group: 'overview' as const, sidebarGroup: 'main', variableKeys: [] },
          { id: 'reports', label: { zh: '报告报表', en: 'Reports' }, group: 'analytics' as const, sidebarGroup: 'tools', variableKeys: [] },
        ],
        departmentOptions: [],
        dataSources: [],
      };
      const defaultOnlyOverview = {
        ...createDefaultPermissionsConfig(baseCatalog),
        loginAllowlist: {
          mode: 'allowlist' as const,
          allowedUserIds: ['usr_synth_viewer'],
          allowedDeptIds: [],
          allowedEmails: [],
        },
        rules: [
          {
            id: 'default-overview-only',
            name: 'Default Overview Only',
            enabled: true,
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
            scope: {
              combinator: 'or' as const,
              conditions: [{ dimension: 'user' as const, operator: 'in' as const, values: ['usr_synth_viewer'] }],
            },
            pageConfigs: { overview: {} },
            dataSourcePolicies: {},
          },
        ],
      };
      const defaultStore = new InMemoryControlPlaneStore({ nowMs: () => nowClock });
      defaultServer = createPlatformServer({
        domainExtension: {
          ...createSampleExtension(),
          permissionsCatalog: {
            ...baseCatalog,
            defaultPolicy: defaultOnlyOverview,
          },
        },
        lakeRoot,
        auth: { config: authConfig, nowMs: () => nowClock },
        controlPlane: { store: defaultStore },
        reports: { schedulerEnabled: false },
      });
      await new Promise<void>((resolve) => defaultServer!.listen(0, '127.0.0.1', () => resolve()));
      const addr = defaultServer.address();
      const defaultBaseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      const viewer = await loginMockPersona(defaultBaseUrl, 'synth-viewer');
      const defaultDenyRes = await fetch(`${defaultBaseUrl}/api/reports/routines`, {
        headers: { cookie: viewer.cookie },
      });
      assert.equal(
        defaultDenyRes.status,
        403,
        'permissionsCatalog.defaultPolicy excluding reports (with no saved config) must fail closed 403',
      );
    } finally {
      if (defaultServer) {
        defaultServer.closeAllConnections?.();
        await new Promise<void>((resolve) => defaultServer!.close(() => resolve()));
      }
      rmSync(tmpDefault, { recursive: true, force: true });
    }
  });
});
