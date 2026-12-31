import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type {
  ColumnWhitelist,
  DataChangeEvent,
  DataResult,
} from '@local-bi/contracts';
import * as AnalyticsCoreCompat from '../../analytics-core/src/index.ts';
import * as AnalyticsCoreServerCompat from '../../analytics-core/src/server-slice-pruner.ts';
import {
  AnalyticsEngineError,
  compileDataFilterNodeToDuckDbWhere,
  compileDataQuerySpecToDuckDb,
  createDataEngineRouter,
  createInteractiveDataEngine,
  createLocalOlapDataEngine,
  createServerOlapDataEngine,
  decodeCursorOffset,
  encodeCursorOffset,
  InvertedTokenIndex,
  type DuckDbLazyQueryable,
  type InteractiveRemoteStreamEvent,
} from '../src/index.ts';
import * as DataCoreServer from '../src/server/index.ts';

const SAMPLE_ROWS = [
  {
    id: 'REC-1',
    title: 'North Cluster Readiness Review',
    dept: 'DEPT_NORTH',
    status: 'OPEN',
    owner: 'Alice',
    amount: 120,
    biz_date: '2026-11-05',
    version: 1,
  },
  {
    id: 'REC-2',
    title: 'South Service Desk Onboarding',
    dept: 'DEPT_SOUTH',
    status: 'CLOSED',
    owner: 'Bob',
    amount: 240,
    biz_date: '2026-11-18',
    version: 1,
  },
  {
    id: 'REC-3',
    title: 'North Capacity Audit 华北巡检',
    dept: 'DEPT_NORTH',
    status: 'CLOSED',
    owner: 'Alice',
    amount: 180,
    biz_date: '2026-12-03',
    version: 1,
  },
  {
    id: 'REC-4',
    title: 'South Escalation Triage',
    dept: 'DEPT_SOUTH',
    status: 'OPEN',
    owner: 'Carol',
    amount: 310,
    biz_date: '2026-12-12',
    version: 1,
  },
  {
    id: 'REC-5',
    title: 'West Archived Draft',
    dept: 'DEPT_WEST',
    status: 'ARCHIVED',
    owner: null,
    amount: 50,
    biz_date: '2026-12-20',
    version: 1,
  },
] as const;

const WHITELISTS: ColumnWhitelist = {
  work_items: {
    id: { col: 'id', duckdbType: 'VARCHAR' },
    title: { col: 'title', duckdbType: 'VARCHAR' },
    dept: { col: 'dept', duckdbType: 'VARCHAR' },
    status: { col: 'status', duckdbType: 'VARCHAR' },
    owner: { col: 'owner', duckdbType: 'VARCHAR' },
    amount: { col: 'amount', duckdbType: 'DOUBLE' },
    biz_date: { col: 'biz_date', duckdbType: 'DATE' },
    _search_doc: { col: '_search_doc', duckdbType: 'VARCHAR' },
  },
};

describe('InteractiveDataEngine (zero-WASM interactive & workflow store)', () => {
  test('supports boolean AND/OR/NOT filters, inverted token search (Latin + CJK), and cursor pagination', async () => {
    const engine = createInteractiveDataEngine({
      initialDatasets: { work_items: SAMPLE_ROWS },
    });
    assert.equal(engine.capabilities.requiresWasm, false);
    assert.equal(engine.capabilities.supportsMutations, true);

    const boolRes = await engine.query({
      dataset: 'work_items',
      filter: {
        kind: 'and',
        nodes: [
          {
            kind: 'or',
            nodes: [
              { kind: 'predicate', field: 'dept', op: 'eq', value: 'DEPT_NORTH' },
              { kind: 'predicate', field: 'amount', op: 'gte', value: 300 },
            ],
          },
          {
            kind: 'not',
            node: { kind: 'predicate', field: 'status', op: 'eq', value: 'ARCHIVED' },
          },
        ],
      },
      sort: [{ field: 'amount', direction: 'DESC' }],
    });

    assert.equal(boolRes.engineId, 'interactive');
    assert.equal(boolRes.total, 3);
    assert.deepEqual(
      boolRes.rows.map((r) => r.id),
      ['REC-4', 'REC-3', 'REC-1'],
    );

    // Inverted token index search: Latin prefix + CJK + exclusion
    const cjkSearch = await engine.query({
      dataset: 'work_items',
      search: '华北 -Readiness',
    });
    assert.deepEqual(
      cjkSearch.rows.map((r) => r.id),
      ['REC-3'],
    );

    const prefixSearch = await engine.query({
      dataset: 'work_items',
      search: 'escala',
    });
    assert.deepEqual(
      prefixSearch.rows.map((r) => r.id),
      ['REC-4'],
    );

    // Cursor pagination round-trip
    const page1 = await engine.query({
      dataset: 'work_items',
      sort: [{ field: 'id', direction: 'ASC' }],
      pagination: { pageSize: 2, page: 1 },
    });
    assert.equal(page1.total, 5);
    assert.equal(page1.truncated, true);
    assert.ok(page1.nextCursor);
    assert.equal(decodeCursorOffset(page1.nextCursor!), 2);
    assert.deepEqual(
      page1.rows.map((r) => r.id),
      ['REC-1', 'REC-2'],
    );

    const page2 = await engine.query({
      dataset: 'work_items',
      sort: [{ field: 'id', direction: 'ASC' }],
      pagination: { cursor: page1.nextCursor!, limit: 2 },
    });
    assert.deepEqual(
      page2.rows.map((r) => r.id),
      ['REC-3', 'REC-4'],
    );
    assert.equal(page2.truncated, true);

    const page3 = await engine.query({
      dataset: 'work_items',
      sort: [{ field: 'id', direction: 'ASC' }],
      pagination: { cursor: page2.nextCursor!, limit: 2 },
    });
    assert.deepEqual(
      page3.rows.map((r) => r.id),
      ['REC-5'],
    );
    assert.equal(page3.truncated, false);
    assert.equal(page3.nextCursor, null);
  });

  test('supports groupBy, timeBucket, countDistinct, pivot with grand total, and funnel locally', async () => {
    const engine = createInteractiveDataEngine({
      initialDatasets: { work_items: SAMPLE_ROWS },
    });

    const aggRes = await engine.query({
      dataset: 'work_items',
      timeBucket: { field: 'biz_date', granularity: 'month', alias: 'month_bucket' },
      groupBy: ['dept'],
      aggregations: [
        { fn: 'COUNT', field: '*', alias: 'cnt' },
        { fn: 'COUNT_DISTINCT', field: 'owner', alias: 'unique_owners' },
        { fn: 'SUM', field: 'amount', alias: 'total_amount' },
      ],
      sort: [
        { field: 'month_bucket', direction: 'ASC' },
        { field: 'dept', direction: 'ASC' },
      ],
    });

    assert.equal(aggRes.total, 5);
    const novNorth = aggRes.rows.find((r) => r.month_bucket === '2026-11-01' && r.dept === 'DEPT_NORTH');
    assert.ok(novNorth);
    assert.equal(novNorth.cnt, 1);
    assert.equal(novNorth.unique_owners, 1);
    assert.equal(novNorth.total_amount, 120);

    const pivotRes = await engine.query({
      dataset: 'work_items',
      pivot: {
        rowDimensions: ['dept'],
        measures: [{ fn: 'SUM', field: 'amount', alias: 'sum_amount' }],
        includeGrandTotal: true,
      },
    });
    const grandTotal = pivotRes.rows.find((r) => r.dept === null);
    assert.ok(grandTotal);
    assert.equal(grandTotal.sum_amount, 900);

    const funnelRes = await engine.query({
      dataset: 'work_items',
      funnel: {
        mode: 'stage_column',
        stageField: 'status',
        stages: ['OPEN', 'CLOSED', 'ARCHIVED'],
        valueField: 'amount',
      },
    });
    assert.equal(funnelRes.funnelStages?.length, 3);
    assert.equal(funnelRes.funnelStages?.[0]?.count, 2);
    assert.equal(funnelRes.funnelStages?.[1]?.count, 2);
    assert.equal(funnelRes.funnelStages?.[2]?.count, 1);
    assert.equal(funnelRes.funnelStages?.[2]?.conversionFromFirst, 0.5);
  });

  test('supports optimistic mutations with expectedVersion conflict check, idempotencyKey dedup, rollback, and SSE stream sync', async () => {
    let streamCallback: ((event: InteractiveRemoteStreamEvent) => void) | null = null;
    let shouldFailRemote = false;
    let remoteCallCount = 0;

    const engine = createInteractiveDataEngine({
      initialDatasets: { work_items: SAMPLE_ROWS.slice(0, 2) },
      transport: {
        async mutate<TRecord = Record<string, unknown>, TPayload = Record<string, unknown>>(
          spec: Parameters<NonNullable<import('../src/index.ts').InteractiveRemoteTransport['mutate']>>[0],
        ) {
          remoteCallCount += 1;
          if (shouldFailRemote) {
            throw new Error('Network timeout');
          }
          return {
            ok: true,
            recordId: spec.recordId ?? 'REC-NEW',
            record: {
              ...(spec.payload as Record<string, unknown>),
              id: spec.recordId ?? 'REC-NEW',
              status: (spec.payload as Record<string, unknown>)?.status ?? 'OPEN',
            } as unknown as TRecord,
            version: (spec.expectedVersion ?? 0) + 1,
          };
        },
        connectStream(_dataset, onEvent) {
          streamCallback = onEvent;
          return () => {
            streamCallback = null;
          };
        },
      },
    });

    const events: DataChangeEvent[] = [];
    const unsubEvents = engine.subscribe('work_items', (ev) => events.push(ev));

    // Version conflict fails locally before hitting remote
    const conflictRes = await engine.mutate({
      dataset: 'work_items',
      op: 'patch',
      recordId: 'REC-1',
      expectedVersion: 99,
      payload: { status: 'CLOSED' },
    });
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.conflict?.code, 'VERSION_CONFLICT');
    assert.equal(conflictRes.conflict?.actualVersion, 1);
    assert.equal(remoteCallCount, 0);

    // Valid optimistic patch with idempotencyKey
    const patchRes = await engine.mutate({
      dataset: 'work_items',
      op: 'patch',
      recordId: 'REC-1',
      expectedVersion: 1,
      idempotencyKey: 'idem-001',
      payload: { title: 'North Updated Title', status: 'CLOSED' },
    });
    assert.equal(patchRes.ok, true);
    assert.equal(patchRes.version, 2);
    assert.equal(remoteCallCount, 1);

    // Replaying same idempotencyKey returns cached result without repeating remote call
    const replayRes = await engine.mutate({
      dataset: 'work_items',
      op: 'patch',
      recordId: 'REC-1',
      expectedVersion: 1,
      idempotencyKey: 'idem-001',
      payload: { title: 'North Updated Title', status: 'CLOSED' },
    });
    assert.equal(replayRes.ok, true);
    assert.equal(remoteCallCount, 1);

    // Rollback on remote failure restores previous state & search index
    shouldFailRemote = true;
    await assert.rejects(
      () =>
        engine.mutate({
          dataset: 'work_items',
          op: 'patch',
          recordId: 'REC-1',
          expectedVersion: 2,
          payload: { title: 'SHOULD_ROLLBACK' },
        }),
      /Network timeout/,
    );
    const afterRollback = await engine.query({
      dataset: 'work_items',
      search: 'SHOULD_ROLLBACK',
    });
    assert.equal(afterRollback.total, 0);
    const afterRollbackOrig = await engine.query({
      dataset: 'work_items',
      search: 'Updated',
    });
    assert.equal(afterRollbackOrig.total, 1);

    // SSE realtime push upsert updates store & search index immediately
    const disconnect = engine.connectRealtime('work_items');
    const emitStream = streamCallback as ((event: InteractiveRemoteStreamEvent) => void) | null;
    assert.ok(emitStream);
    emitStream({
      dataset: 'work_items',
      kind: 'upsert',
      recordId: 'REC-LIVE',
      record: { id: 'REC-LIVE', title: 'Realtime Approval Ticket', status: 'OPEN', amount: 500 },
      version: 3,
    });
    const liveSearch = await engine.query({ dataset: 'work_items', search: 'Approval' });
    assert.equal(liveSearch.total, 1);
    assert.equal(liveSearch.rows[0]?.id, 'REC-LIVE');
    assert.ok(events.length >= 3);

    disconnect();
    unsubEvents();
    engine.dispose();
  });
});

describe('Boolean SQL Compiler & LocalOlapDataEngine (lazy DuckDB-WASM boot)', () => {
  test('compiles recursive boolean DataFilterNode + timeBucket + countDistinct + pivot to parameterized DuckDB SQL', () => {
    const compiledWhere = compileDataFilterNodeToDuckDbWhere(
      {
        kind: 'and',
        nodes: [
          {
            kind: 'or',
            nodes: [
              { kind: 'predicate', field: 'dept', op: 'in', values: ['DEPT_NORTH', 'DEPT_SOUTH'] },
              { kind: 'predicate', field: 'amount', op: 'between', range: [100, 500] },
            ],
          },
          {
            kind: 'not',
            node: { kind: 'predicate', field: 'status', op: 'eq', value: 'ARCHIVED' },
          },
          { kind: 'search', query: 'cluster -draft' },
        ],
      },
      { targetKind: 'work_items', columnWhitelists: WHITELISTS },
    );

    assert.equal(compiledWhere.allowed, true);
    assert.match(compiledWhere.sql, /"dept" IN \(\$1, \$2\)/);
    assert.match(compiledWhere.sql, /"amount" >= \$3 AND "amount" <= \$4/);
    assert.match(compiledWhere.sql, /NOT \("status" = \$5\)/);
    assert.match(compiledWhere.sql, /"_search_doc" AS VARCHAR\) ILIKE \$6/);
    assert.deepEqual(compiledWhere.params, [
      'DEPT_NORTH',
      'DEPT_SOUTH',
      100,
      500,
      'ARCHIVED',
      '%cluster%',
      '%draft%',
    ]);

    const aggPlan = compileDataQuerySpecToDuckDb(
      {
        dataset: 'work_items',
        timeBucket: { field: 'biz_date', granularity: 'month', alias: 'biz_month' },
        groupBy: ['dept'],
        aggregations: [
          { fn: 'COUNT_DISTINCT', field: 'owner', alias: 'owners' },
          { fn: 'SUM', field: 'amount', alias: 'total' },
        ],
        sort: [{ field: 'total', direction: 'DESC' }],
        pagination: { cursor: encodeCursorOffset(10), limit: 25 },
      },
      { viewName: 'work_items', columnWhitelists: WHITELISTS },
    );

    assert.equal(aggPlan.kind, 'aggregate');
    assert.match(aggPlan.dataSql, /DATE_TRUNC\('month', CAST\("biz_date" AS TIMESTAMP\)\)/);
    assert.match(aggPlan.dataSql, /COUNT\(DISTINCT "owner"\)::DOUBLE AS "owners"/);
    assert.match(aggPlan.dataSql, /LIMIT 25 OFFSET 10/);
  });

  test('LocalOlapDataEngine lazy-boots strictly on first analytical query', async () => {
    let factoryCalls = 0;
    let initCalls = 0;
    const executedSql: string[] = [];

    const mockWorkerEngine: DuckDbLazyQueryable = {
      isInitialized: () => initCalls > 0,
      async init() {
        initCalls += 1;
      },
      getRegisteredViews: () => ['work_items'],
      async query<TRow = Record<string, unknown>>(sql: string) {
        executedSql.push(sql);
        if (sql.includes('total_count')) {
          return {
            rows: [{ total_count: 1 }] as unknown as TRow[],
            rowCount: 1,
            latencyMs: 1,
            columns: ['total_count'],
          };
        }
        return {
          rows: [{ dept: 'DEPT_NORTH', total_amount: 300 }] as unknown as TRow[],
          rowCount: 1,
          latencyMs: 2,
          columns: ['dept', 'total_amount'],
        };
      },
    };

    const localOlap = createLocalOlapDataEngine({
      engineFactory: () => {
        factoryCalls += 1;
        return mockWorkerEngine;
      },
      columnWhitelists: WHITELISTS,
    });

    // Zero WASM initialization on construction!
    assert.equal(factoryCalls, 0);
    assert.equal(initCalls, 0);
    assert.equal(localOlap.isBooted(), false);
    assert.equal(localOlap.getBootCount(), 0);

    const res = await localOlap.query({
      dataset: 'work_items',
      groupBy: ['dept'],
      aggregations: [{ fn: 'SUM', field: 'amount', alias: 'total_amount' }],
    });

    assert.equal(factoryCalls, 1);
    assert.equal(initCalls, 1);
    assert.equal(localOlap.isBooted(), true);
    assert.equal(res.engineId, 'local-olap');
    assert.equal(res.rows[0]?.dept, 'DEPT_NORTH');
    assert.ok(executedSql.some((s) => s.includes('GROUP BY "dept"')));
  });
});

describe('ServerOlapDataEngine & DataEngineRouter', () => {
  test('ServerOlapDataEngine posts DataQuerySpec to POST /api/analytics/query and handles 403 fail-closed', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const serverEngine = createServerOlapDataEngine({
      apiBaseUrl: 'https://api.example.test',
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const parsedBody = JSON.parse(String(init?.body ?? '{}'));
        calls.push({ url: String(url), body: parsedBody });
        if (parsedBody.spec?.dataset === 'denied_slice') {
          return new Response(JSON.stringify({ ok: false, code: 'FORBIDDEN' }), { status: 403 });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            domainId: 'template-demo',
            dataset: 'work_items',
            targetKind: 'work_items',
            allowed: true,
            rows: [{ dept: 'DEPT_NORTH', total: 300 }],
            total: 1,
            columns: ['dept', 'total'],
            truncated: false,
            engineId: 'server-olap',
            latencyMs: 12,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const okRes = await serverEngine.query({
      dataset: 'work_items',
      groupBy: ['dept'],
      aggregations: [{ fn: 'SUM', field: 'amount', alias: 'total' }],
    });
    assert.equal(calls[0]?.url, 'https://api.example.test/api/analytics/query');
    assert.equal(okRes.engineId, 'server-olap');
    assert.equal(okRes.rows[0]?.total, 300);

    const deniedRes = await serverEngine.query({ dataset: 'denied_slice' });
    assert.equal(deniedRes.denied, true);
    assert.equal(deniedRes.rows.length, 0);
  });

  test('DataEngineRouter routes by scenario, dataset size/window thresholds, and write capability without unnecessary WASM boot', async () => {
    let localOlapBooted = false;
    const interactive = createInteractiveDataEngine({
      initialDatasets: { active_tasks: SAMPLE_ROWS },
    });
    const localOlap = createLocalOlapDataEngine({
      engineFactory: () => {
        localOlapBooted = true;
        return {
          isInitialized: () => true,
          async init() {},
          getRegisteredViews: () => ['monthly_cube'],
          async query<TRow = Record<string, unknown>>() {
            return {
              rows: [{ dept: 'DEPT_NORTH', cnt: 10 }] as unknown as TRow[],
              rowCount: 1,
              latencyMs: 1,
              columns: ['dept', 'cnt'],
            };
          },
        };
      },
    });
    const serverOlap = createServerOlapDataEngine({
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            allowed: true,
            rows: [{ dept: 'DEPT_ALL', cnt: 500000 }],
            total: 1,
            columns: ['dept', 'cnt'],
            truncated: false,
            engineId: 'server-olap',
            latencyMs: 8,
          }),
          { status: 200 },
        )) as typeof fetch,
    });

    const router = createDataEngineRouter({
      engines: [interactive, localOlap, serverOlap],
      policy: {
        interactiveMaxRows: 10_000,
        localOlapMaxRows: 200_000,
        localOlapWindowDays: 90,
      },
    });

    // 1. Warm interactive dataset stays zero-WASM (never boots local-olap!)
    const r1: DataResult = await router.query({ dataset: 'active_tasks', scenario: 'auto' });
    assert.equal(r1.engineId, 'interactive');
    assert.equal(localOlapBooted, false);

    // 2. Large dataset (>200k rows) or >90d window routes automatically to server-olap
    const r2 = await router.query({
      dataset: 'historical_ledger',
      scenario: 'auto',
      dateRange: { field: 'biz_date', startDate: '2025-01-01', endDate: '2026-12-31' },
    });
    assert.equal(r2.engineId, 'server-olap');
    assert.equal(localOlapBooted, false);

    const r3 = await router.query({
      dataset: 'big_events',
      hints: { estimatedRows: 1_000_000 },
    });
    assert.equal(r3.engineId, 'server-olap');
    assert.equal(localOlapBooted, false);

    // 3. Mutations always route to writable interactive engine
    const mut = await router.mutate({
      dataset: 'active_tasks',
      op: 'create',
      payload: { id: 'REC-99', title: 'New Task', status: 'OPEN', amount: 10 },
    });
    assert.equal(mut.ok, true);
    assert.equal(mut.engineId, 'interactive');
    assert.equal(localOlapBooted, false);

    // 4. Analytical charting query routes to local-olap and lazy-boots it on demand
    const r4 = await router.query({
      dataset: 'monthly_cube',
      scenario: 'charting',
      groupBy: ['dept'],
      aggregations: [{ fn: 'COUNT', field: '*', alias: 'cnt' }],
    });
    assert.equal(r4.engineId, 'local-olap');
    assert.equal(localOlapBooted, true);

    await router.dispose();
  });
});

describe('@local-bi/analytics-core backward-compatible facade', () => {
  test('re-exports core and server symbols cleanly from @local-bi/data-core', () => {
    assert.equal(AnalyticsCoreCompat.AnalyticsEngineError, AnalyticsEngineError);
    assert.equal(AnalyticsCoreCompat.InvertedTokenIndex, InvertedTokenIndex);
    assert.equal(AnalyticsCoreCompat.createDataEngineRouter, createDataEngineRouter);
    assert.equal(
      AnalyticsCoreServerCompat.createDuckDbNodeSlicePruner,
      DataCoreServer.createDuckDbNodeSlicePruner,
    );
    assert.equal(
      AnalyticsCoreServerCompat.createWorkerPoolDataExecutor,
      DataCoreServer.createWorkerPoolDataExecutor,
    );
  });
});
