import {
  DEFAULT_LOCAL_MAX_ROWS,
  type ColumnWhitelist,
  type CompiledDuckDbWhere,
  type DataEngine,
  type DataEngineCapabilities,
  type DataExecutionOptions,
  type DataFunnelResultStage,
  type DataQuerySpec,
  type DataResult,
} from '@local-bi/contracts';
import { QueryCoordinator } from '../coordinator.ts';
import {
  DuckDbWorkerEngine,
  type DuckDbEngineOptions,
  type DuckDbQueryOptions,
  type DuckDbQueryResult,
} from '../duckdb-worker-engine.ts';
import { AnalyticsEngineError } from '../errors.ts';
import type { SliceCacheStore } from '../slice-cache.ts';
import type { SliceDateRangeEnsureAdapter } from '../table-query-engine.ts';
import { encodeCursorOffset } from './filter-eval.ts';
import { compileDataQuerySpecToDuckDb } from './sql-compiler.ts';

export interface DuckDbLazyQueryable {
  isInitialized?(): boolean;
  init?(): Promise<void>;
  terminate?(): Promise<void>;
  getRegisteredViews?(): readonly string[];
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
    options?: DuckDbQueryOptions,
  ): Promise<DuckDbQueryResult<TRow>>;
}

export interface LocalOlapDataEngineOptions {
  /** Pre-created engine instance OR lazy factory invoked ONLY on first analytical query. */
  readonly engine?: DuckDbLazyQueryable;
  readonly engineFactory?: () => DuckDbLazyQueryable;
  readonly engineOptions?: DuckDbEngineOptions;
  readonly coordinator?: QueryCoordinator<DataResult<Record<string, unknown>>>;
  readonly sliceLoader?: SliceDateRangeEnsureAdapter;
  readonly sliceCache?: SliceCacheStore;
  readonly columnWhitelists?: ColumnWhitelist;
  readonly rlsWhereByDataset?: Readonly<Record<string, CompiledDuckDbWhere>>;
  readonly searchDocColumn?: string;
  readonly maxRecommendedRows?: number;
}

/**
 * Lazy-booting browser DuckDB-WASM OLAP engine (`scenario: 'charting'`).
 * Never initializes DuckDB-WASM until the first analytical `.query(...)` call,
 * preserving 0ms startup for interactive-only routes.
 */
export class LocalOlapDataEngine implements DataEngine {
  readonly id = 'local-olap' as const;
  readonly capabilities: DataEngineCapabilities;

  private readonly engineFactory: () => DuckDbLazyQueryable;
  private readonly coordinator: QueryCoordinator<DataResult<Record<string, unknown>>>;
  private readonly sliceLoader?: SliceDateRangeEnsureAdapter;
  private readonly sliceCache?: SliceCacheStore;
  private readonly columnWhitelists?: ColumnWhitelist;
  private readonly rlsWhereByDataset: Readonly<Record<string, CompiledDuckDbWhere>>;
  private readonly searchDocColumn?: string;

  private engineInstance: DuckDbLazyQueryable | null = null;
  private bootPromise: Promise<DuckDbLazyQueryable> | null = null;
  private bootCount = 0;

  constructor(options: LocalOlapDataEngineOptions = {}) {
    this.engineInstance = options.engine ?? null;
    this.engineFactory =
      options.engineFactory ?? (() => new DuckDbWorkerEngine(options.engineOptions));
    this.coordinator = options.coordinator ?? new QueryCoordinator(64);
    this.sliceLoader = options.sliceLoader;
    this.sliceCache = options.sliceCache;
    this.columnWhitelists = options.columnWhitelists;
    this.rlsWhereByDataset = options.rlsWhereByDataset ?? {};
    this.searchDocColumn = options.searchDocColumn;
    this.capabilities = {
      supportsMutations: false,
      supportsOptimisticUpdates: false,
      supportsOfflineCache: Boolean(options.sliceCache),
      supportsGroupBy: true,
      supportsPivot: true,
      supportsFunnel: true,
      supportsTimeBucket: true,
      supportsCountDistinct: true,
      supportsBooleanFilters: true,
      supportsFullTextSearch: true,
      supportsCursorPagination: true,
      requiresWasm: true,
      maxRecommendedRows: options.maxRecommendedRows ?? DEFAULT_LOCAL_MAX_ROWS,
    };
  }

  isBooted(): boolean {
    if (!this.engineInstance) return false;
    return this.engineInstance.isInitialized ? this.engineInstance.isInitialized() : this.bootCount > 0;
  }

  getBootCount(): number {
    return this.bootCount;
  }

  invalidateCache(channel?: string): void {
    this.coordinator.invalidate(channel);
  }

  private async ensureBooted(): Promise<DuckDbLazyQueryable> {
    if (this.engineInstance && (!this.engineInstance.isInitialized || this.engineInstance.isInitialized())) {
      return this.engineInstance;
    }
    if (this.bootPromise) {
      return this.bootPromise;
    }
    this.bootPromise = (async () => {
      const instance = this.engineInstance ?? this.engineFactory();
      this.engineInstance = instance;
      if (typeof instance.init === 'function' && (!instance.isInitialized || !instance.isInitialized())) {
        await instance.init();
      }
      this.bootCount += 1;
      return instance;
    })().finally(() => {
      this.bootPromise = null;
    });
    return this.bootPromise;
  }

  async query<TRow = Record<string, unknown>>(
    spec: DataQuerySpec,
    options?: DataExecutionOptions,
  ): Promise<DataResult<TRow>> {
    if (options?.signal?.aborted) {
      throw new AnalyticsEngineError('QUERY_ABORTED', 'Local OLAP query aborted');
    }

    const cacheKey = JSON.stringify({
      spec,
      rls: this.rlsWhereByDataset[spec.dataset]?.sql ?? null,
    });

    const coordResult = await this.coordinator.run(
      cacheKey,
      async () => this.executeQueryUncached(spec, options),
      { channel: options?.channel ?? options?.queryKey ?? spec.dataset },
    );

    if (coordResult.stale || !coordResult.value) {
      throw new AnalyticsEngineError(
        'QUERY_ABORTED',
        `Local OLAP query on "${spec.dataset}" was superseded`,
      );
    }

    return coordResult.value as unknown as DataResult<TRow>;
  }

  private async executeQueryUncached(
    spec: DataQuerySpec,
    options?: DataExecutionOptions,
  ): Promise<DataResult<Record<string, unknown>>> {
    const startMs = performance.now();
    const engine = await this.ensureBooted();

    let effectiveViewName = spec.dataset;
    const registeredViews = engine.getRegisteredViews?.();
    const isRegistered = registeredViews ? registeredViews.includes(spec.dataset) : true;

    if (this.sliceLoader?.ensureDateRangeSlices && (spec.dateRange?.startDate || spec.dateRange?.endDate || !isRegistered)) {
      const ensured = await this.sliceLoader.ensureDateRangeSlices({
        sliceName: spec.dataset,
        startDate: spec.dateRange?.startDate,
        endDate: spec.dateRange?.endDate,
        signal: options?.signal,
      });
      if (typeof ensured === 'object' && ensured !== null) {
        if (ensured.empty) {
          return {
            rows: [],
            total: 0,
            columns: [],
            truncated: false,
            engineId: this.id,
            scenario: 'charting',
            latencyMs: Math.max(0, performance.now() - startMs),
          };
        }
        if (ensured.loaded) {
          effectiveViewName = ensured.viewName;
        }
      }
    } else if (!isRegistered && this.sliceLoader?.ensureSlice) {
      await this.sliceLoader.ensureSlice(spec.dataset, options?.signal);
    }

    const rlsWhere = this.rlsWhereByDataset[spec.dataset];
    const plan = compileDataQuerySpecToDuckDb(spec, {
      viewName: effectiveViewName,
      targetKind: spec.targetKind ?? spec.dataset,
      columnWhitelists: this.columnWhitelists,
      rlsWhere,
      searchDocColumn: this.searchDocColumn,
    });

    if (!plan.allowed) {
      return {
        rows: [],
        total: 0,
        columns: [],
        denied: true,
        truncated: false,
        engineId: this.id,
        scenario: 'charting',
        latencyMs: Math.max(0, performance.now() - startMs),
      };
    }

    const queryOpts: DuckDbQueryOptions = {
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.queryKey ? { queryKey: options.queryKey } : {}),
    };

    if (plan.kind === 'funnel') {
      const res = await engine.query<Record<string, unknown>>(plan.dataSql, plan.dataParams, queryOpts);
      const stages = buildFunnelStagesFromRows(
        res.rows,
        plan.funnelMode ?? 'stage_column',
        plan.funnelStageOrder ?? [],
        Boolean(plan.funnelHasValue),
      );
      const outRows = stages.map((s) => ({
        stage_id: s.stageId,
        count: s.count,
        ...(s.valueTotal !== undefined ? { value_total: s.valueTotal } : {}),
        conversion_from_prev: s.conversionFromPrev,
        conversion_from_first: s.conversionFromFirst,
      }));
      return {
        rows: outRows,
        total: outRows.length,
        columns: outRows[0] ? Object.keys(outRows[0]) : ['stage_id', 'count'],
        truncated: false,
        engineId: this.id,
        scenario: 'charting',
        latencyMs: Math.max(0, performance.now() - startMs),
        funnelStages: stages,
      };
    }

    let total = 0;
    if (plan.countSql && (plan.limit !== undefined || plan.offset > 0)) {
      const countRes = await engine.query<{ readonly total_count?: unknown }>(
        plan.countSql,
        plan.countParams ?? [],
        queryOpts,
      );
      const rawTotal = countRes.rows[0]?.total_count;
      total = typeof rawTotal === 'number' && Number.isFinite(rawTotal) ? rawTotal : Number(rawTotal ?? 0);
      if (total === 0) {
        return {
          rows: [],
          total: 0,
          columns: [],
          ...(plan.page !== undefined ? { page: plan.page } : {}),
          ...(plan.pageSize !== undefined ? { pageSize: plan.pageSize } : {}),
          nextCursor: null,
          truncated: false,
          engineId: this.id,
          scenario: 'charting',
          latencyMs: Math.max(0, performance.now() - startMs),
        };
      }
    }

    const dataRes = await engine.query<Record<string, unknown>>(
      plan.dataSql,
      plan.dataParams,
      queryOpts,
    );
    if (!plan.countSql || (plan.limit === undefined && plan.offset === 0)) {
      total = dataRes.rowCount;
    }
    const truncated = plan.offset + dataRes.rows.length < total;
    const nextCursor = truncated ? encodeCursorOffset(plan.offset + dataRes.rows.length) : null;

    return {
      rows: dataRes.rows,
      total,
      columns: dataRes.columns,
      ...(plan.page !== undefined ? { page: plan.page } : {}),
      ...(plan.pageSize !== undefined ? { pageSize: plan.pageSize } : {}),
      nextCursor,
      truncated,
      engineId: this.id,
      scenario: 'charting',
      latencyMs: Math.max(0, performance.now() - startMs),
    };
  }

  async dispose(): Promise<void> {
    this.coordinator.invalidate();
    if (this.engineInstance?.terminate) {
      await this.engineInstance.terminate();
    }
    if (this.sliceCache) {
      await this.sliceCache.close();
    }
    this.engineInstance = null;
  }
}

export function buildFunnelStagesFromRows(
  rows: readonly Record<string, unknown>[],
  mode: 'stage_column' | 'stage_predicates',
  stageOrder: readonly string[],
  hasValue: boolean,
): DataFunnelResultStage[] {
  const rawStages: Array<{ readonly stageId: string; readonly count: number; readonly valueTotal?: number }> = [];

  if (mode === 'stage_column') {
    const byId = new Map<string, { count: number; valueTotal?: number }>();
    for (const row of rows) {
      const stageId = row.stage_id == null ? '' : String(row.stage_id);
      const count = Number(row.stage_count ?? 0);
      const valueTotal = hasValue ? Number(row.stage_value ?? 0) : undefined;
      byId.set(stageId, {
        count: Number.isFinite(count) ? count : 0,
        ...(valueTotal !== undefined ? { valueTotal: Number.isFinite(valueTotal) ? valueTotal : 0 } : {}),
      });
    }
    const orderedIds = stageOrder.length > 0 ? stageOrder : Array.from(byId.keys());
    for (const stageId of orderedIds) {
      const found = byId.get(stageId);
      rawStages.push({
        stageId,
        count: found?.count ?? 0,
        ...(hasValue ? { valueTotal: found?.valueTotal ?? 0 } : {}),
      });
    }
  } else {
    const row = rows[0] ?? {};
    for (let idx = 0; idx < stageOrder.length; idx += 1) {
      const stageId = stageOrder[idx]!;
      const count = Number(row[`stage_${idx}_count`] ?? 0);
      const valueTotal = hasValue ? Number(row[`stage_${idx}_value`] ?? 0) : undefined;
      rawStages.push({
        stageId,
        count: Number.isFinite(count) ? count : 0,
        ...(hasValue ? { valueTotal: Number.isFinite(valueTotal) ? valueTotal : 0 } : {}),
      });
    }
  }

  const firstCount = rawStages[0]?.count ?? 0;
  return rawStages.map((entry, idx) => {
    const prevCount = idx === 0 ? entry.count : (rawStages[idx - 1]?.count ?? 0);
    return {
      stageId: entry.stageId,
      count: entry.count,
      ...(entry.valueTotal !== undefined ? { valueTotal: entry.valueTotal } : {}),
      conversionFromPrev:
        idx === 0 ? (entry.count > 0 ? 1 : 0) : prevCount > 0 ? entry.count / prevCount : 0,
      conversionFromFirst:
        idx === 0 ? (entry.count > 0 ? 1 : 0) : firstCount > 0 ? entry.count / firstCount : 0,
    };
  });
}

export function createLocalOlapDataEngine(
  options?: LocalOlapDataEngineOptions,
): LocalOlapDataEngine {
  return new LocalOlapDataEngine(options);
}
