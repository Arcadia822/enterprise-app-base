import type {
  DataQuerySpec,
  ServerAnalyticsQueryInput,
  ServerAnalyticsQueryOutput,
} from '@local-bi/contracts';
import {
  encodeCursorOffset,
  evaluateDataQueryInMemory,
} from '../engines/filter-eval.ts';
import { buildFunnelStagesFromRows } from '../engines/local-olap-engine.ts';
import { compileDataQuerySpecToDuckDb } from '../engines/sql-compiler.ts';
import { normalizeDuckDbListParams } from '../query-compiler.ts';

export interface CompiledServerAnalyticsSqlPlan {
  readonly allowed: boolean;
  readonly kind: 'flat' | 'aggregate' | 'pivot' | 'funnel';
  readonly dataSql: string;
  readonly dataParams: readonly unknown[];
  readonly countSql?: string;
  readonly countParams?: readonly unknown[];
  readonly offset: number;
  readonly limit?: number;
  readonly funnelStageOrder?: readonly string[];
  readonly funnelMode?: 'stage_column' | 'stage_predicates';
  readonly funnelHasValue?: boolean;
}

/**
 * Compiles a `DataQuerySpec` against the already-RLS-filtered and column-projected
 * temp table created by the server slice executor, normalizing DuckDB list parameters.
 */
export function compileServerTempTableAnalyticsPlan(input: {
  readonly tempTableName: string;
  readonly spec: DataQuerySpec;
  readonly projectedColumns: ReadonlySet<string>;
}): CompiledServerAnalyticsSqlPlan {
  const compiled = compileDataQuerySpecToDuckDb(input.spec, {
    viewName: input.tempTableName,
    availableColumns: input.projectedColumns,
  });

  if (!compiled.allowed) {
    return {
      allowed: false,
      kind: compiled.kind,
      dataSql: compiled.dataSql,
      dataParams: [],
      offset: compiled.offset,
      ...(compiled.limit !== undefined ? { limit: compiled.limit } : {}),
    };
  }

  const normalizedData = normalizeDuckDbListParams(compiled.dataSql, compiled.dataParams);
  const normalizedCount = compiled.countSql
    ? normalizeDuckDbListParams(compiled.countSql, compiled.countParams ?? [])
    : undefined;

  return {
    allowed: true,
    kind: compiled.kind,
    dataSql: normalizedData.sql,
    dataParams: normalizedData.params,
    ...(normalizedCount ? { countSql: normalizedCount.sql, countParams: normalizedCount.params } : {}),
    offset: compiled.offset,
    ...(compiled.limit !== undefined ? { limit: compiled.limit } : {}),
    ...(compiled.funnelStageOrder ? { funnelStageOrder: compiled.funnelStageOrder } : {}),
    ...(compiled.funnelMode ? { funnelMode: compiled.funnelMode } : {}),
    ...(compiled.funnelHasValue !== undefined ? { funnelHasValue: compiled.funnelHasValue } : {}),
  };
}

export function finalizeServerAnalyticsOutput(input: {
  readonly plan: CompiledServerAnalyticsSqlPlan;
  readonly rows: readonly Record<string, unknown>[];
  readonly columns: readonly string[];
  readonly totalCount: number;
  readonly startMs: number;
}): ServerAnalyticsQueryOutput {
  const latencyMs = Math.max(0, performance.now() - input.startMs);

  if (input.plan.kind === 'funnel') {
    const stages = buildFunnelStagesFromRows(
      input.rows,
      input.plan.funnelMode ?? 'stage_column',
      input.plan.funnelStageOrder ?? [],
      Boolean(input.plan.funnelHasValue),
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
      nextCursor: null,
      truncated: false,
      funnelStages: stages,
      latencyMs,
    };
  }

  const total = input.plan.countSql ? input.totalCount : input.rows.length;
  const truncated = input.plan.offset + input.rows.length < total;
  const nextCursor = truncated ? encodeCursorOffset(input.plan.offset + input.rows.length) : null;

  return {
    rows: input.rows,
    total,
    columns: input.columns,
    nextCursor,
    truncated,
    latencyMs,
  };
}

/**
 * Evaluates a `DataQuerySpec` over already-RLS-filtered JSON slice rows on the server
 * (for JSON slices and Zero-Docker environments).
 */
export function executeJsonServerAnalyticsQuery(
  rows: readonly Readonly<Record<string, unknown>>[],
  spec: DataQuerySpec,
): ServerAnalyticsQueryOutput {
  const startMs = performance.now();
  const evaluated = evaluateDataQueryInMemory(rows, spec);
  return {
    rows: evaluated.rows as readonly Record<string, unknown>[],
    total: evaluated.total,
    columns: evaluated.columns,
    ...(evaluated.nextCursor !== undefined ? { nextCursor: evaluated.nextCursor } : {}),
    truncated: evaluated.truncated,
    ...(evaluated.funnelStages ? { funnelStages: evaluated.funnelStages } : {}),
    latencyMs: Math.max(0, performance.now() - startMs),
  };
}

export type { ServerAnalyticsQueryInput, ServerAnalyticsQueryOutput };
