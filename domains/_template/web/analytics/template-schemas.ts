import {
  AnalyticsEngineError,
  compileAnalyticsQuery,
  compileSearchDslToDuckDbWhere,
  intersectCompiledDuckDbWhere,
  type CompiledAnalyticsQuery,
} from '@local-bi/analytics-core';
import type { ColumnWhitelist, CompiledDuckDbWhere } from '@local-bi/contracts';

export const TEMPLATE_ANALYTICS_VIEWS = {
  summaryCube: 'summary_cube',
  rowDetail: 'row_detail',
} as const;

export type TemplateAnalyticsViewName =
  (typeof TEMPLATE_ANALYTICS_VIEWS)[keyof typeof TEMPLATE_ANALYTICS_VIEWS];

export const TEMPLATE_ALLOWED_VIEWS: readonly TemplateAnalyticsViewName[] = [
  TEMPLATE_ANALYTICS_VIEWS.summaryCube,
  TEMPLATE_ANALYTICS_VIEWS.rowDetail,
];

export const TEMPLATE_VIEW_SCHEMAS: ColumnWhitelist = {
  [TEMPLATE_ANALYTICS_VIEWS.summaryCube]: {
    biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
    dept: { col: 'dept', duckdbType: 'VARCHAR' },
    attribution_dept: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    record_count: { col: 'record_count', duckdbType: 'DOUBLE' },
    metric_total: { col: 'metric_total', duckdbType: 'DOUBLE' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
  [TEMPLATE_ANALYTICS_VIEWS.rowDetail]: {
    source_id: { col: 'source_id', duckdbType: 'VARCHAR' },
    attribution_dept: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    category: { col: 'category', duckdbType: 'VARCHAR' },
    status: { col: 'status', duckdbType: 'VARCHAR' },
    biz_date: { col: 'biz_date', duckdbType: 'DATE' },
    biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
    metric_value: { col: 'metric_value', duckdbType: 'DOUBLE' },
    owner_name: { col: 'owner_name', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
    _search_doc: { col: '_search_doc', duckdbType: 'VARCHAR' },
  },
};

export const TEMPLATE_SEARCH_ALIASES: Record<string, string> = {
  部门: 'attribution_dept',
  dept: 'attribution_dept',
  类别: 'category',
  category: 'category',
  状态: 'status',
  status: 'status',
  日期: 'biz_date',
  date: 'biz_date',
  月份: 'biz_month',
  month: 'biz_month',
  指标: 'metric_value',
  metric: 'metric_value',
  单据: 'source_id',
  id: 'source_id',
  负责人: 'owner_name',
  owner: 'owner_name',
};

const DETAIL_PROJECTION_COLUMNS = [
  'source_id',
  'attribution_dept',
  'category',
  'status',
  'biz_date',
  'biz_month',
  'metric_value',
  'owner_name',
  'is_synthetic',
] as const;

const UNSAFE_FILTER_CHARS = /[\u0000-\u001f\u007f;'\"\\]|--|\/\*|\*\//;

function assertSafeFilterValue(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new AnalyticsEngineError('INVALID_QUERY', `${label} filter must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128 || UNSAFE_FILTER_CHARS.test(trimmed)) {
    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      `Invalid or unsafe ${label} filter "${String(value)}"`,
    );
  }
  return trimmed;
}

function combineWhereClauses(
  clauses: readonly (CompiledDuckDbWhere | undefined)[],
): CompiledDuckDbWhere | undefined {
  let combined: CompiledDuckDbWhere | undefined;
  for (const clause of clauses) {
    if (!clause) {
      continue;
    }
    combined = combined ? intersectCompiledDuckDbWhere(combined, clause) : clause;
  }
  return combined;
}

export interface BuildTemplateSummaryQueryOptions {
  readonly dept?: string;
  readonly cerbosWhere?: CompiledDuckDbWhere;
}

export function buildTemplateSummaryQuery(
  options?: BuildTemplateSummaryQueryOptions,
): CompiledAnalyticsQuery {
  const deptWhere: CompiledDuckDbWhere | undefined =
    options?.dept !== undefined && options.dept !== 'all'
      ? {
          allowed: true,
          sql: 'attribution_dept = $1',
          params: [assertSafeFilterValue(options.dept, 'Department')],
        }
      : undefined;

  return compileAnalyticsQuery(
    {
      viewName: TEMPLATE_ANALYTICS_VIEWS.summaryCube,
      targetKind: TEMPLATE_ANALYTICS_VIEWS.summaryCube,
      select: ['biz_month', 'attribution_dept'],
      aggregations: [
        { fn: 'SUM', column: 'record_count', alias: 'total_records' },
        { fn: 'SUM', column: 'metric_total', alias: 'total_metric' },
      ],
      where: combineWhereClauses([options?.cerbosWhere, deptWhere]),
      groupBy: ['biz_month', 'attribution_dept'],
      orderBy: [
        { column: 'biz_month', direction: 'DESC' },
        { column: 'attribution_dept', direction: 'ASC' },
      ],
    },
    TEMPLATE_VIEW_SCHEMAS,
    TEMPLATE_ALLOWED_VIEWS,
  );
}

export interface BuildTemplateDetailQueryOptions {
  readonly searchRaw?: string;
  readonly dept?: string;
  readonly category?: string;
  readonly status?: string;
  readonly cerbosWhere?: CompiledDuckDbWhere;
  readonly limit?: number;
}

export function buildTemplateDetailQuery(
  options?: BuildTemplateDetailQueryOptions,
): CompiledAnalyticsQuery {
  const searchWhere = compileSearchDslToDuckDbWhere(options?.searchRaw ?? '', {
    targetKind: TEMPLATE_ANALYTICS_VIEWS.rowDetail,
    columnWhitelists: TEMPLATE_VIEW_SCHEMAS,
    fieldAliases: TEMPLATE_SEARCH_ALIASES,
    searchDocColumn: '_search_doc',
  });

  const deptWhere: CompiledDuckDbWhere | undefined =
    options?.dept !== undefined && options.dept !== 'all'
      ? {
          allowed: true,
          sql: 'attribution_dept = $1',
          params: [assertSafeFilterValue(options.dept, 'Department')],
        }
      : undefined;

  const categoryWhere: CompiledDuckDbWhere | undefined =
    options?.category !== undefined && options.category !== 'all'
      ? {
          allowed: true,
          sql: 'category = $1',
          params: [assertSafeFilterValue(options.category, 'Category')],
        }
      : undefined;

  const statusWhere: CompiledDuckDbWhere | undefined =
    options?.status !== undefined && options.status !== 'all'
      ? {
          allowed: true,
          sql: 'status = $1',
          params: [assertSafeFilterValue(options.status, 'Status')],
        }
      : undefined;

  return compileAnalyticsQuery(
    {
      viewName: TEMPLATE_ANALYTICS_VIEWS.rowDetail,
      targetKind: TEMPLATE_ANALYTICS_VIEWS.rowDetail,
      select: [...DETAIL_PROJECTION_COLUMNS],
      where: combineWhereClauses([
        options?.cerbosWhere,
        searchWhere,
        deptWhere,
        categoryWhere,
        statusWhere,
      ]),
      orderBy: [
        { column: 'biz_date', direction: 'DESC' },
        { column: 'source_id', direction: 'ASC' },
      ],
      limit: options?.limit ?? 100,
    },
    TEMPLATE_VIEW_SCHEMAS,
    TEMPLATE_ALLOWED_VIEWS,
  );
}
