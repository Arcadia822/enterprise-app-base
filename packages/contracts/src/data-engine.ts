import type { CompiledDuckDbWhere } from './cerbos.ts';
import type { TableKind } from './table-policy.ts';

/**
 * Execution scenario hint for `@local-bi/data-core` engine routing:
 * - `'interactive'`: zero-WASM in-memory/REST store optimized for small, mutable,
 *   high-frequency interactive tables, workflows, and instant local search.
 * - `'charting'`: lazy-booting browser DuckDB-WASM engine for local charting,
 *   pivots, funnels, and medium-scale analytical slicing.
 * - `'large-olap'`: server-side pushdown analytical engine (`POST /api/analytics/query`)
 *   for large historical datasets, cross-partition aggregations, or uncached slices.
 * - `'auto'`: let `DataEngineRouter` select the optimal engine from dataset hints,
 *   query shape, row/window budgets, and mutation requirements.
 */
export type DataScenario = 'interactive' | 'charting' | 'large-olap' | 'auto';

export type ResolvedDataScenario = Exclude<DataScenario, 'auto'>;

export type DataEngineId = 'interactive' | 'local-olap' | 'server-olap' | (string & {});

export interface DataEngineCapabilities {
  readonly supportsMutations: boolean;
  readonly supportsOptimisticUpdates: boolean;
  readonly supportsOfflineCache: boolean;
  readonly supportsGroupBy: boolean;
  readonly supportsPivot: boolean;
  readonly supportsFunnel: boolean;
  readonly supportsTimeBucket: boolean;
  readonly supportsCountDistinct: boolean;
  readonly supportsBooleanFilters: boolean;
  readonly supportsFullTextSearch: boolean;
  readonly supportsCursorPagination: boolean;
  readonly requiresWasm: boolean;
  readonly maxRecommendedRows?: number;
}

export type DataFilterOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'contains'
  | 'starts_with'
  | 'ends_with'
  | 'is_null'
  | 'is_not_null'
  | 'between';

export interface DataFilterAndNode {
  readonly kind: 'and';
  readonly nodes: readonly DataFilterNode[];
}

export interface DataFilterOrNode {
  readonly kind: 'or';
  readonly nodes: readonly DataFilterNode[];
}

export interface DataFilterNotNode {
  readonly kind: 'not';
  readonly node: DataFilterNode;
}

export interface DataFilterPredicateNode {
  readonly kind: 'predicate';
  readonly field: string;
  readonly op: DataFilterOperator;
  readonly value?: unknown;
  readonly values?: readonly unknown[];
  readonly range?: readonly [unknown, unknown];
}

export interface DataFilterSearchNode {
  readonly kind: 'search';
  readonly query: string;
  readonly fields?: readonly string[];
}

export type DataFilterNode =
  | DataFilterAndNode
  | DataFilterOrNode
  | DataFilterNotNode
  | DataFilterPredicateNode
  | DataFilterSearchNode;

export type DataAggregationFn = 'COUNT' | 'COUNT_DISTINCT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';

export interface DataAggregationSpec {
  readonly fn: DataAggregationFn;
  readonly field: string | '*';
  readonly alias: string;
}

export type DataTimeBucketGranularity = 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year';

export interface DataTimeBucketSpec {
  readonly field: string;
  readonly granularity: DataTimeBucketGranularity;
  readonly alias: string;
}

export interface DataSortSpec {
  readonly field: string;
  readonly direction?: 'ASC' | 'DESC';
  readonly nulls?: 'FIRST' | 'LAST';
}

export interface DataDateRangeSpec {
  readonly field: string;
  readonly startDate?: string;
  readonly endDate?: string;
}

export interface DataPivotSpec {
  readonly rowDimensions: readonly string[];
  readonly colDimensions?: readonly string[];
  readonly measures: readonly DataAggregationSpec[];
  readonly includeSubtotals?: boolean;
  readonly includeGrandTotal?: boolean;
}

export type DataFunnelStageOperator = 'eq' | 'neq' | 'is_not_null' | 'gt' | 'gte';

export interface DataFunnelPredicateStageSpec {
  readonly id: string;
  readonly label?: string;
  readonly field: string;
  readonly op: DataFunnelStageOperator;
  readonly value?: string | number | boolean;
}

export interface DataFunnelStageColumnSpec {
  readonly mode: 'stage_column';
  readonly stageField: string;
  readonly stages?: readonly string[];
  readonly entityField?: string;
  readonly valueField?: string;
}

export interface DataFunnelPredicateStagesSpec {
  readonly mode: 'stage_predicates';
  readonly stages: readonly DataFunnelPredicateStageSpec[];
  readonly entityField?: string;
  readonly valueField?: string;
}

export type DataFunnelSpec = DataFunnelStageColumnSpec | DataFunnelPredicateStagesSpec;

export interface DataPaginationSpec {
  readonly page?: number;
  readonly pageSize?: number;
  readonly offset?: number;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface DataDatasetHints {
  readonly estimatedRows?: number;
  readonly localWindowDays?: number;
  readonly localMaxRows?: number;
  readonly tableKind?: TableKind;
  readonly mutable?: boolean;
  readonly preferEngine?: DataEngineId;
}

export interface DataQuerySpec {
  readonly dataset: string;
  readonly targetKind?: string;
  readonly scenario?: DataScenario;
  readonly select?: readonly string[];
  readonly filter?: DataFilterNode;
  readonly search?: string;
  readonly dateRange?: DataDateRangeSpec;
  readonly groupBy?: readonly string[];
  readonly timeBucket?: DataTimeBucketSpec;
  readonly aggregations?: readonly DataAggregationSpec[];
  readonly pivot?: DataPivotSpec;
  readonly funnel?: DataFunnelSpec;
  readonly sort?: readonly DataSortSpec[];
  readonly pagination?: DataPaginationSpec;
  readonly limit?: number;
  readonly hints?: DataDatasetHints;
}

export type DataMutationOp = 'create' | 'update' | 'patch' | 'delete';

export interface DataMutationSpec<TPayload = Record<string, unknown>> {
  readonly dataset: string;
  readonly op: DataMutationOp;
  readonly recordId?: string;
  readonly payload?: TPayload;
  readonly expectedVersion?: number;
  readonly idempotencyKey?: string;
  readonly optimistic?: boolean;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface DataFunnelResultStage {
  readonly stageId: string;
  readonly count: number;
  readonly valueTotal?: number;
  readonly conversionFromPrev: number;
  readonly conversionFromFirst: number;
}

export interface DataResult<TRow = Record<string, unknown>> {
  readonly rows: readonly TRow[];
  readonly total: number;
  readonly columns?: readonly string[];
  readonly page?: number;
  readonly pageSize?: number;
  readonly nextCursor?: string | null;
  readonly truncated?: boolean;
  readonly denied?: boolean;
  readonly engineId: DataEngineId;
  readonly scenario: ResolvedDataScenario;
  readonly latencyMs: number;
  readonly funnelStages?: readonly DataFunnelResultStage[];
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface DataMutationConflictInfo {
  readonly code: string;
  readonly expectedVersion?: number;
  readonly actualVersion?: number;
}

export interface DataMutationResult<TRecord = Record<string, unknown>> {
  readonly ok: boolean;
  readonly dataset: string;
  readonly op: DataMutationOp;
  readonly recordId?: string;
  readonly record?: TRecord | null;
  readonly version?: number;
  readonly engineId: DataEngineId;
  readonly optimistic?: boolean;
  readonly conflict?: DataMutationConflictInfo;
  readonly latencyMs: number;
}

export interface DataChangeEvent {
  readonly dataset: string;
  readonly kind: 'mutated' | 'invalidated' | 'synced';
  readonly recordIds?: readonly string[];
  readonly version?: number;
  readonly timestamp: number;
}

export interface DataExecutionOptions {
  readonly signal?: AbortSignal;
  readonly queryKey?: string;
  readonly channel?: string;
}

export interface DataEngine {
  readonly id: DataEngineId;
  readonly capabilities: DataEngineCapabilities;
  query<TRow = Record<string, unknown>>(
    spec: DataQuerySpec,
    options?: DataExecutionOptions,
  ): Promise<DataResult<TRow>>;
  mutate?<TRecord = Record<string, unknown>, TPayload = Record<string, unknown>>(
    spec: DataMutationSpec<TPayload>,
    options?: DataExecutionOptions,
  ): Promise<DataMutationResult<TRecord>>;
  subscribe?(dataset: string, listener: (event: DataChangeEvent) => void): () => void;
  dispose?(): Promise<void> | void;
}

export interface DataDatasetRouteOverride {
  readonly engineId?: DataEngineId;
  readonly scenario?: DataScenario;
  readonly mutable?: boolean;
  readonly estimatedRows?: number;
}

export interface DataEngineRoutingPolicy {
  /** Maximum row count preferred for zero-WASM interactive engine (default 10_000). */
  readonly interactiveMaxRows?: number;
  /** Maximum row count preferred for browser DuckDB-WASM OLAP engine (default 200_000). */
  readonly localOlapMaxRows?: number;
  /** Maximum calendar day window preferred for browser DuckDB-WASM OLAP engine (default 90). */
  readonly localOlapWindowDays?: number;
  /** Fallback scenario when `spec.scenario` is omitted or `'auto'` and no hints match. */
  readonly defaultReadScenario?: ResolvedDataScenario;
  /** Per-dataset explicit routing overrides. */
  readonly datasetOverrides?: Readonly<Record<string, DataDatasetRouteOverride>>;
}

export const DEFAULT_INTERACTIVE_MAX_ROWS = 10_000;

/**
 * Server-side pushdown analytical query executor contract shared between
 * `@local-bi/platform-core` and `@local-bi/data-core/server` without creating
 * a direct package dependency from platform-core onto data-core.
 */
export interface ServerAnalyticsQueryInput {
  readonly bytes: Uint8Array;
  readonly spec: DataQuerySpec;
  readonly compiledWhere: CompiledDuckDbWhere;
  readonly allowedColumns?: readonly string[];
  readonly excludedColumns?: readonly string[];
  readonly optionalColumns?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface ServerAnalyticsQueryOutput {
  readonly rows: readonly Record<string, unknown>[];
  readonly total: number;
  readonly columns: readonly string[];
  readonly nextCursor?: string | null;
  readonly truncated: boolean;
  readonly funnelStages?: readonly DataFunnelResultStage[];
  readonly latencyMs: number;
}

export interface ServerAnalyticsQueryExecutor {
  executeAnalyticsQuery(input: ServerAnalyticsQueryInput): Promise<ServerAnalyticsQueryOutput>;
}

export interface AnalyticsQueryApiResponse<TRow = Record<string, unknown>> {
  readonly ok: true;
  readonly domainId: string;
  readonly dataset: string;
  readonly targetKind: string;
  readonly allowed: boolean;
  readonly rows: readonly TRow[];
  readonly total: number;
  readonly columns: readonly string[];
  readonly page?: number;
  readonly pageSize?: number;
  readonly nextCursor?: string | null;
  readonly truncated: boolean;
  readonly engineId: DataEngineId;
  readonly latencyMs: number;
  readonly funnelStages?: readonly DataFunnelResultStage[];
  readonly reason?: 'policy_denied' | 'public_drilldown_blocked';
}
