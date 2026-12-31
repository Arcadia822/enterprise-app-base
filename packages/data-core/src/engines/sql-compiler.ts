import type {
  ColumnWhitelist,
  CompiledDuckDbWhere,
  DataAggregationSpec,
  DataFilterNode,
  DataQuerySpec,
  DataTimeBucketGranularity,
} from '@local-bi/contracts';
import { AnalyticsEngineError } from '../errors.ts';
import { intersectCompiledDuckDbWhere } from '../query-compiler.ts';
import { decodeCursorOffset } from './filter-eval.ts';

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_FILTER_DEPTH = 32;
const MAX_FILTER_NODES = 256;
const MAX_SQL_LIMIT = 50_000;
const ALLOWED_AGG_FNS = new Set<string>(['COUNT', 'COUNT_DISTINCT', 'SUM', 'AVG', 'MIN', 'MAX']);
const ALLOWED_GRANULARITIES = new Set<DataTimeBucketGranularity>([
  'hour',
  'day',
  'week',
  'month',
  'quarter',
  'year',
]);

function assertSafeIdent(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_IDENT_RE.test(value)) {
    throw new AnalyticsEngineError('INVALID_QUERY', `Unsafe ${label} identifier "${String(value)}"`);
  }
  return value;
}

function escapeLike(term: string): string {
  return term.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function assertIsoDate(raw: string, label: string): string {
  const match = ISO_DATE_RE.exec(raw);
  if (!match) {
    throw new AnalyticsEngineError('INVALID_QUERY', `Invalid ${label} "${raw}", expected YYYY-MM-DD`);
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new AnalyticsEngineError('INVALID_QUERY', `Invalid calendar ${label} "${raw}"`);
  }
  return raw;
}

export interface ColumnResolverOptions {
  readonly targetKind?: string;
  readonly columnWhitelists?: ColumnWhitelist;
  readonly availableColumns?: ReadonlySet<string> | readonly string[];
}

interface ResolvedColumnInfo {
  readonly col: string;
  readonly duckdbType?: 'VARCHAR' | 'BOOLEAN' | 'DATE' | 'DOUBLE';
}

function buildColumnResolver(options: ColumnResolverOptions): {
  readonly resolve: (field: string) => ResolvedColumnInfo;
  readonly allColumns: readonly string[];
  readonly hasColumn: (field: string) => boolean;
} {
  const byLogical = new Map<string, ResolvedColumnInfo>();
  const allCols: string[] = [];

  if (options.columnWhitelists && options.targetKind && Object.hasOwn(options.columnWhitelists, options.targetKind)) {
    const wl = options.columnWhitelists[options.targetKind]!;
    for (const [key, entry] of Object.entries(wl)) {
      const col = assertSafeIdent(entry.col, `whitelist column (${key})`);
      const info: ResolvedColumnInfo = { col, duckdbType: entry.duckdbType };
      byLogical.set(key, info);
      byLogical.set(col, info);
      if (!allCols.includes(col)) allCols.push(col);
    }
  } else if (options.availableColumns) {
    const iter =
      options.availableColumns instanceof Set
        ? Array.from(options.availableColumns)
        : options.availableColumns;
    for (const col of iter) {
      if (typeof col === 'string' && SAFE_IDENT_RE.test(col)) {
        byLogical.set(col, { col });
        if (!allCols.includes(col)) allCols.push(col);
      }
    }
  }

  return {
    allColumns: allCols,
    hasColumn: (field: string) => byLogical.has(field),
    resolve: (field: string): ResolvedColumnInfo => {
      const safe = assertSafeIdent(field, 'column');
      if (byLogical.size === 0) {
        return { col: safe };
      }
      const found = byLogical.get(safe);
      if (!found) {
        throw new AnalyticsEngineError('INVALID_QUERY', `Column "${safe}" is not allowed or unavailable`);
      }
      return found;
    },
  };
}

export interface CompileDataFilterOptions extends ColumnResolverOptions {
  readonly searchDocColumn?: string;
}

/**
 * Compiles a recursive boolean `DataFilterNode` (`and`, `or`, `not`, field predicates,
 * and `search` nodes) into strictly parameterized DuckDB SQL `CompiledDuckDbWhere`.
 */
export function compileDataFilterNodeToDuckDbWhere(
  node: DataFilterNode | undefined,
  options: CompileDataFilterOptions = {},
): CompiledDuckDbWhere {
  if (!node) {
    return { allowed: true, sql: '1 = 1', params: [] };
  }
  const resolver = buildColumnResolver(options);
  const searchDocCol = assertSafeIdent(options.searchDocColumn ?? '_search_doc', 'searchDocColumn');
  const params: unknown[] = [];
  let visited = 0;

  const bind = (val: unknown): string => {
    params.push(val);
    return `$${params.length}`;
  };

  const compileSearch = (rawQuery: string, fields?: readonly string[]): string => {
    const parts = rawQuery
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    if (parts.length === 0) return '1 = 1';

    let targetCols: string[];
    if (fields && fields.length > 0) {
      targetCols = fields.map((f) => resolver.resolve(f).col);
    } else if (resolver.hasColumn(searchDocCol)) {
      targetCols = [searchDocCol];
    } else if (resolver.allColumns.length > 0) {
      targetCols = [...resolver.allColumns];
    } else {
      targetCols = [searchDocCol];
    }

    const termClauses: string[] = [];
    for (const part of parts) {
      const negated = part.startsWith('-') && part.length > 1;
      const cleanTerm = negated ? part.slice(1) : part;
      const ph = bind(`%${escapeLike(cleanTerm)}%`);
      if (targetCols.length === 1) {
        const col = targetCols[0]!;
        if (negated) {
          termClauses.push(`("${col}" IS NULL OR CAST("${col}" AS VARCHAR) NOT ILIKE ${ph} ESCAPE '\\')`);
        } else {
          termClauses.push(`CAST("${col}" AS VARCHAR) ILIKE ${ph} ESCAPE '\\'`);
        }
      } else if (negated) {
        const checks = targetCols.map(
          (col) => `("${col}" IS NULL OR CAST("${col}" AS VARCHAR) NOT ILIKE ${ph} ESCAPE '\\')`,
        );
        termClauses.push(`(${checks.join(' AND ')})`);
      } else {
        const checks = targetCols.map((col) => `CAST("${col}" AS VARCHAR) ILIKE ${ph} ESCAPE '\\'`);
        termClauses.push(`(${checks.join(' OR ')})`);
      }
    }
    return termClauses.join(' AND ');
  };

  const compileNode = (cur: DataFilterNode, depth: number): string => {
    if (depth > MAX_FILTER_DEPTH) {
      throw new AnalyticsEngineError(
        'INVALID_QUERY',
        `Filter nesting exceeds maximum depth (${MAX_FILTER_DEPTH})`,
      );
    }
    visited += 1;
    if (visited > MAX_FILTER_NODES) {
      throw new AnalyticsEngineError(
        'INVALID_QUERY',
        `Filter tree exceeds maximum node count (${MAX_FILTER_NODES})`,
      );
    }

    switch (cur.kind) {
      case 'and': {
        if (!Array.isArray(cur.nodes) || cur.nodes.length === 0) return '1 = 1';
        const parts = cur.nodes.map((child) => `(${compileNode(child, depth + 1)})`);
        return parts.join(' AND ');
      }
      case 'or': {
        if (!Array.isArray(cur.nodes) || cur.nodes.length === 0) return '1 = 0';
        const parts = cur.nodes.map((child) => `(${compileNode(child, depth + 1)})`);
        return parts.join(' OR ');
      }
      case 'not':
        return `NOT (${compileNode(cur.node, depth + 1)})`;
      case 'search':
        return compileSearch(cur.query, cur.fields);
      case 'predicate': {
        const colInfo = resolver.resolve(cur.field);
        const colSql = `"${colInfo.col}"`;
        switch (cur.op) {
          case 'is_null':
            return `${colSql} IS NULL`;
          case 'is_not_null':
            return `${colSql} IS NOT NULL`;
          case 'eq':
            return `${colSql} = ${bind(cur.value)}`;
          case 'neq':
            return `(${colSql} IS NULL OR ${colSql} <> ${bind(cur.value)})`;
          case 'gt':
            return `${colSql} > ${bind(cur.value)}`;
          case 'gte':
            return `${colSql} >= ${bind(cur.value)}`;
          case 'lt':
            return `${colSql} < ${bind(cur.value)}`;
          case 'lte':
            return `${colSql} <= ${bind(cur.value)}`;
          case 'in': {
            const vals = cur.values ?? (Array.isArray(cur.value) ? cur.value : []);
            if (vals.length === 0) return '1 = 0';
            const placeholders = vals.map((v) => bind(v)).join(', ');
            return `${colSql} IN (${placeholders})`;
          }
          case 'not_in': {
            const vals = cur.values ?? (Array.isArray(cur.value) ? cur.value : []);
            if (vals.length === 0) return '1 = 1';
            const placeholders = vals.map((v) => bind(v)).join(', ');
            return `(${colSql} IS NULL OR ${colSql} NOT IN (${placeholders}))`;
          }
          case 'contains':
            return `CAST(${colSql} AS VARCHAR) ILIKE ${bind(`%${escapeLike(String(cur.value ?? ''))}%`)} ESCAPE '\\'`;
          case 'starts_with':
            return `CAST(${colSql} AS VARCHAR) ILIKE ${bind(`${escapeLike(String(cur.value ?? ''))}%`)} ESCAPE '\\'`;
          case 'ends_with':
            return `CAST(${colSql} AS VARCHAR) ILIKE ${bind(`%${escapeLike(String(cur.value ?? ''))}`)} ESCAPE '\\'`;
          case 'between': {
            if (!cur.range || cur.range.length !== 2) {
              throw new AnalyticsEngineError('INVALID_QUERY', 'between operator requires a 2-tuple range');
            }
            const pStart = bind(cur.range[0]);
            const pEnd = bind(cur.range[1]);
            return `(${colSql} >= ${pStart} AND ${colSql} <= ${pEnd})`;
          }
          default:
            throw new AnalyticsEngineError(
              'INVALID_QUERY',
              `Unsupported filter operator "${String((cur as { op?: unknown }).op)}"`,
            );
        }
      }
    }
  };

  const sql = compileNode(node, 0);
  return {
    allowed: sql.trim() !== '1 = 0',
    sql,
    params,
  };
}

function renderAggregationSql(
  agg: DataAggregationSpec,
  resolve: (field: string) => ResolvedColumnInfo,
): { readonly sql: string; readonly alias: string } {
  if (!ALLOWED_AGG_FNS.has(agg.fn)) {
    throw new AnalyticsEngineError('INVALID_QUERY', `Unsupported aggregation fn "${String(agg.fn)}"`);
  }
  const alias = assertSafeIdent(agg.alias, 'aggregation alias');
  if (agg.field === '*') {
    if (agg.fn !== 'COUNT') {
      throw new AnalyticsEngineError('INVALID_QUERY', `Wildcard "*" only allowed with COUNT, got ${agg.fn}`);
    }
    return { sql: `COUNT(*)::DOUBLE AS "${alias}"`, alias };
  }
  const col = resolve(agg.field).col;
  if (agg.fn === 'COUNT_DISTINCT') {
    return { sql: `COUNT(DISTINCT "${col}")::DOUBLE AS "${alias}"`, alias };
  }
  if (agg.fn === 'COUNT') {
    return { sql: `COUNT("${col}")::DOUBLE AS "${alias}"`, alias };
  }
  return { sql: `${agg.fn}("${col}")::DOUBLE AS "${alias}"`, alias };
}

function renderTimeBucketExpr(fieldCol: string, granularity: DataTimeBucketGranularity): string {
  if (!ALLOWED_GRANULARITIES.has(granularity)) {
    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      `Unsupported timeBucket granularity "${String(granularity)}"`,
    );
  }
  const truncExpr = `DATE_TRUNC('${granularity}', CAST("${fieldCol}" AS TIMESTAMP))`;
  if (granularity === 'hour') {
    return `STRFTIME(${truncExpr}, '%Y-%m-%dT%H:00:00.000Z')`;
  }
  return `STRFTIME(${truncExpr}, '%Y-%m-%d')`;
}

export interface CompileDataQuerySpecOptions extends ColumnResolverOptions {
  readonly viewName: string;
  readonly rlsWhere?: CompiledDuckDbWhere;
  readonly searchDocColumn?: string;
}

export interface CompiledDataQueryPlan {
  readonly allowed: boolean;
  readonly kind: 'flat' | 'aggregate' | 'pivot' | 'funnel';
  readonly dataSql: string;
  readonly dataParams: readonly unknown[];
  readonly countSql?: string;
  readonly countParams?: readonly unknown[];
  readonly offset: number;
  readonly limit?: number;
  readonly page?: number;
  readonly pageSize?: number;
  readonly funnelStageOrder?: readonly string[];
  readonly funnelMode?: 'stage_column' | 'stage_predicates';
  readonly funnelHasValue?: boolean;
}

/**
 * Compiles a unified engine-agnostic `DataQuerySpec` into strictly parameterized DuckDB SQL
 * supporting boolean filters, search, date-range, `GROUP BY`, `DATE_TRUNC` time buckets,
 * `COUNT(DISTINCT)`, `GROUPING SETS` pivot, funnel, deterministic sorting, and cursor/offset pagination.
 */
export function compileDataQuerySpecToDuckDb(
  spec: DataQuerySpec,
  options: CompileDataQuerySpecOptions,
): CompiledDataQueryPlan {
  const viewName = assertSafeIdent(options.viewName, 'viewName');
  const resolver = buildColumnResolver({
    targetKind: options.targetKind ?? spec.targetKind ?? spec.dataset,
    columnWhitelists: options.columnWhitelists,
    availableColumns: options.availableColumns,
  });

  // Build combined WHERE: RLS AND filter AND search AND dateRange
  let combinedWhere: CompiledDuckDbWhere = options.rlsWhere ?? {
    allowed: true,
    sql: '1 = 1',
    params: [],
  };

  if (spec.filter) {
    const filterWhere = compileDataFilterNodeToDuckDbWhere(spec.filter, {
      targetKind: options.targetKind ?? spec.targetKind ?? spec.dataset,
      columnWhitelists: options.columnWhitelists,
      availableColumns: options.availableColumns,
      searchDocColumn: options.searchDocColumn,
    });
    combinedWhere = intersectCompiledDuckDbWhere(combinedWhere, filterWhere);
  }

  if (spec.search && spec.search.trim().length > 0) {
    const searchWhere = compileDataFilterNodeToDuckDbWhere(
      { kind: 'search', query: spec.search },
      {
        targetKind: options.targetKind ?? spec.targetKind ?? spec.dataset,
        columnWhitelists: options.columnWhitelists,
        availableColumns: options.availableColumns,
        searchDocColumn: options.searchDocColumn,
      },
    );
    combinedWhere = intersectCompiledDuckDbWhere(combinedWhere, searchWhere);
  }

  if (spec.dateRange) {
    const startDate = spec.dateRange.startDate?.trim() || undefined;
    const endDate = spec.dateRange.endDate?.trim() || undefined;
    if (startDate || endDate) {
      const colInfo = resolver.resolve(spec.dateRange.field);
      const validStart = startDate ? assertIsoDate(startDate, 'startDate') : undefined;
      const validEnd = endDate ? assertIsoDate(endDate, 'endDate') : undefined;
      if (validStart && validEnd && validStart > validEnd) {
        throw new AnalyticsEngineError(
          'INVALID_QUERY',
          `dateRange startDate "${validStart}" exceeds endDate "${validEnd}"`,
        );
      }
      const colExpr =
        colInfo.duckdbType === 'DATE'
          ? `"${colInfo.col}"`
          : `SUBSTR(CAST("${colInfo.col}" AS VARCHAR), 1, 10)`;
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (validStart) {
        params.push(validStart);
        clauses.push(`${colExpr} >= $${params.length}`);
      }
      if (validEnd) {
        params.push(validEnd);
        clauses.push(`${colExpr} <= $${params.length}`);
      }
      combinedWhere = intersectCompiledDuckDbWhere(combinedWhere, {
        allowed: true,
        sql: clauses.join(' AND '),
        params,
      });
    }
  }

  // Resolve pagination / offset / limit
  let offset = 0;
  let limit: number | undefined = spec.limit !== undefined ? Math.min(Math.max(0, Math.floor(spec.limit)), MAX_SQL_LIMIT) : undefined;
  let page: number | undefined;
  let pageSize: number | undefined;

  if (spec.pagination) {
    if (spec.pagination.cursor) {
      offset = decodeCursorOffset(spec.pagination.cursor);
      const requestedLimit = spec.pagination.limit ?? spec.pagination.pageSize ?? spec.limit ?? 50;
      limit = Math.min(Math.max(1, Math.floor(requestedLimit)), MAX_SQL_LIMIT);
      pageSize = limit;
      page = Math.floor(offset / limit) + 1;
    } else if (spec.pagination.page !== undefined || spec.pagination.pageSize !== undefined) {
      page = Math.max(1, Math.floor(spec.pagination.page ?? 1));
      pageSize = Math.min(Math.max(1, Math.floor(spec.pagination.pageSize ?? spec.limit ?? 50)), MAX_SQL_LIMIT);
      offset = (page - 1) * pageSize;
      limit = pageSize;
    } else {
      if (spec.pagination.offset !== undefined) {
        offset = Math.max(0, Math.floor(spec.pagination.offset));
      }
      if (spec.pagination.limit !== undefined) {
        limit = Math.min(Math.max(0, Math.floor(spec.pagination.limit)), MAX_SQL_LIMIT);
      }
    }
  }

  if (!combinedWhere.allowed || combinedWhere.sql.trim() === '1 = 0') {
    const kind = spec.funnel ? 'funnel' : spec.pivot ? 'pivot' : spec.groupBy || spec.timeBucket || spec.aggregations ? 'aggregate' : 'flat';
    return {
      allowed: false,
      kind,
      dataSql: `SELECT * FROM "${viewName}" WHERE 1 = 0`,
      dataParams: [],
      offset,
      ...(limit !== undefined ? { limit } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(pageSize !== undefined ? { pageSize } : {}),
    };
  }

  const hasNonTrivialWhere = !(
    combinedWhere.sql.trim() === '1 = 1' && combinedWhere.params.length === 0
  );
  const whereClauseSql = hasNonTrivialWhere ? ` WHERE ${combinedWhere.sql}` : '';
  const whereParams = hasNonTrivialWhere ? [...combinedWhere.params] : [];

  // 1. Funnel query
  if (spec.funnel) {
    const funnel = spec.funnel;
    const entityCol = funnel.entityField ? resolver.resolve(funnel.entityField).col : undefined;
    const valueCol = funnel.valueField ? resolver.resolve(funnel.valueField).col : undefined;

    if (funnel.mode === 'stage_column') {
      const stageCol = resolver.resolve(funnel.stageField).col;
      const stageOrder = funnel.stages ? [...funnel.stages] : [];
      let funnelWhere = combinedWhere;
      if (stageOrder.length > 0) {
        const placeholders = stageOrder.map((_, idx) => `$${idx + 1}`).join(', ');
        funnelWhere = intersectCompiledDuckDbWhere(funnelWhere, {
          allowed: true,
          sql: `CAST("${stageCol}" AS VARCHAR) IN (${placeholders})`,
          params: stageOrder,
        });
      }
      const fWhereSql =
        funnelWhere.sql.trim() === '1 = 1' && funnelWhere.params.length === 0
          ? ''
          : ` WHERE ${funnelWhere.sql}`;
      const selectParts = [
        `CAST("${stageCol}" AS VARCHAR) AS "stage_id"`,
        entityCol
          ? `COUNT(DISTINCT "${entityCol}")::DOUBLE AS "stage_count"`
          : `COUNT(*)::DOUBLE AS "stage_count"`,
        ...(valueCol ? [`COALESCE(SUM("${valueCol}"), 0)::DOUBLE AS "stage_value"`] : []),
      ];
      return {
        allowed: true,
        kind: 'funnel',
        dataSql: `SELECT ${selectParts.join(', ')} FROM "${viewName}"${fWhereSql} GROUP BY "${stageCol}"`,
        dataParams: fWhereSql ? [...funnelWhere.params] : [],
        offset: 0,
        funnelStageOrder: stageOrder,
        funnelMode: 'stage_column',
        funnelHasValue: Boolean(valueCol),
      };
    }

    // stage_predicates mode
    const params: unknown[] = [...whereParams];
    const bind = (val: unknown): string => {
      params.push(val);
      return `$${params.length}`;
    };
    const selectParts: string[] = [];
    const stageOrder = funnel.stages.map((s) => s.id);
    for (let idx = 0; idx < funnel.stages.length; idx += 1) {
      const st = funnel.stages[idx]!;
      const col = resolver.resolve(st.field).col;
      let predSql: string;
      if (st.op === 'is_not_null') {
        predSql = `"${col}" IS NOT NULL`;
      } else {
        const opMap: Record<'eq' | 'neq' | 'gt' | 'gte', string> = {
          eq: '=',
          neq: '<>',
          gt: '>',
          gte: '>=',
        };
        predSql = `"${col}" ${opMap[st.op]} ${bind(st.value)}`;
      }
      selectParts.push(
        entityCol
          ? `COUNT(DISTINCT CASE WHEN ${predSql} THEN "${entityCol}" END)::DOUBLE AS "stage_${idx}_count"`
          : `COUNT(CASE WHEN ${predSql} THEN 1 END)::DOUBLE AS "stage_${idx}_count"`,
      );
      if (valueCol) {
        selectParts.push(
          `COALESCE(SUM(CASE WHEN ${predSql} THEN "${valueCol}" ELSE 0 END), 0)::DOUBLE AS "stage_${idx}_value"`,
        );
      }
    }
    return {
      allowed: true,
      kind: 'funnel',
      dataSql: `SELECT ${selectParts.join(', ')} FROM "${viewName}"${whereClauseSql}`,
      dataParams: params,
      offset: 0,
      funnelStageOrder: stageOrder,
      funnelMode: 'stage_predicates',
      funnelHasValue: Boolean(valueCol),
    };
  }

  const buildOrderBySql = (definedAliases: ReadonlySet<string>, tieBreakers?: readonly string[]): string => {
    if (!spec.sort || spec.sort.length === 0) return '';
    const orderedCols = new Set<string>();
    const terms = spec.sort.map((s) => {
      const safeField = assertSafeIdent(s.field, 'sort field');
      const targetCol = definedAliases.has(safeField) ? safeField : resolver.resolve(safeField).col;
      const dir = (s.direction ?? 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
      const nulls = (s.nulls ?? 'LAST').toUpperCase() === 'FIRST' ? 'NULLS FIRST' : 'NULLS LAST';
      orderedCols.add(targetCol);
      return `"${targetCol}" ${dir} ${nulls}`;
    });
    if (tieBreakers) {
      for (const col of tieBreakers) {
        if (!orderedCols.has(col)) {
          orderedCols.add(col);
          terms.push(`"${col}" ASC NULLS LAST`);
        }
      }
    }
    return ` ORDER BY ${terms.join(', ')}`;
  };

  // 2. Pivot query
  if (spec.pivot) {
    const pivot = spec.pivot;
    const rowDims = pivot.rowDimensions.map((d) => resolver.resolve(d).col);
    const colDims = (pivot.colDimensions ?? []).map((d) => resolver.resolve(d).col);
    const allDims: string[] = [];
    for (const d of [...rowDims, ...colDims]) {
      if (!allDims.includes(d)) allDims.push(d);
    }
    const definedAliases = new Set<string>(allDims);
    const selectParts = allDims.map((d) => `"${d}"`);
    const usesGroupingSets = Boolean(pivot.includeSubtotals || pivot.includeGrandTotal) && allDims.length > 0;
    if (usesGroupingSets) {
      selectParts.push(`GROUPING(${allDims.map((d) => `"${d}"`).join(', ')})::DOUBLE AS "_grouping_id"`);
      definedAliases.add('_grouping_id');
    }
    for (const measure of pivot.measures) {
      const rendered = renderAggregationSql(measure, resolver.resolve);
      definedAliases.add(rendered.alias);
      selectParts.push(rendered.sql);
    }

    let groupSql = '';
    if (usesGroupingSets) {
      const sets: string[][] = [allDims];
      const seen = new Set<string>([allDims.join('\u0000')]);
      const pushSet = (cols: string[]) => {
        const k = cols.join('\u0000');
        if (!seen.has(k)) {
          seen.add(k);
          sets.push(cols);
        }
      };
      if (pivot.includeSubtotals) {
        if (colDims.length > 0 && rowDims.length > 0) pushSet(rowDims);
        for (let i = rowDims.length - 1; i >= 1; i -= 1) pushSet(rowDims.slice(0, i));
      }
      if (pivot.includeGrandTotal) pushSet([]);
      groupSql = ` GROUP BY GROUPING SETS (${sets.map((s) => `(${s.map((c) => `"${c}"`).join(', ')})`).join(', ')})`;
    } else if (allDims.length > 0) {
      groupSql = ` GROUP BY ${allDims.map((d) => `"${d}"`).join(', ')}`;
    }

    const orderBySql = buildOrderBySql(definedAliases);
    const limitSql = limit !== undefined ? ` LIMIT ${limit}` : '';
    const offsetSql = offset > 0 ? ` OFFSET ${offset}` : '';
    const baseSql = `SELECT ${selectParts.join(', ')} FROM "${viewName}"${whereClauseSql}${groupSql}`;

    return {
      allowed: true,
      kind: 'pivot',
      dataSql: `${baseSql}${orderBySql}${limitSql}${offsetSql}`,
      dataParams: whereParams,
      countSql: `SELECT COUNT(*)::DOUBLE AS "total_count" FROM (${baseSql}) AS _pivot_cnt`,
      countParams: whereParams,
      offset,
      ...(limit !== undefined ? { limit } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(pageSize !== undefined ? { pageSize } : {}),
    };
  }

  // 3. Aggregate / GroupBy / TimeBucket query
  if (
    (spec.groupBy && spec.groupBy.length > 0) ||
    spec.timeBucket !== undefined ||
    (spec.aggregations && spec.aggregations.length > 0)
  ) {
    const selectParts: string[] = [];
    const groupExprs: string[] = [];
    const definedAliases = new Set<string>();

    if (spec.timeBucket) {
      const tbCol = resolver.resolve(spec.timeBucket.field).col;
      const tbAlias = assertSafeIdent(spec.timeBucket.alias, 'timeBucket alias');
      const tbExpr = renderTimeBucketExpr(tbCol, spec.timeBucket.granularity);
      selectParts.push(`${tbExpr} AS "${tbAlias}"`);
      groupExprs.push(tbExpr);
      definedAliases.add(tbAlias);
    }

    for (const dim of spec.groupBy ?? []) {
      const col = resolver.resolve(dim).col;
      selectParts.push(`"${col}"`);
      groupExprs.push(`"${col}"`);
      definedAliases.add(col);
    }

    for (const agg of spec.aggregations ?? []) {
      const rendered = renderAggregationSql(agg, resolver.resolve);
      selectParts.push(rendered.sql);
      definedAliases.add(rendered.alias);
    }

    const groupBySql = groupExprs.length > 0 ? ` GROUP BY ${groupExprs.join(', ')}` : '';
    const orderBySql = buildOrderBySql(definedAliases);
    const limitSql = limit !== undefined ? ` LIMIT ${limit}` : '';
    const offsetSql = offset > 0 ? ` OFFSET ${offset}` : '';
    const baseSql = `SELECT ${selectParts.join(', ')} FROM "${viewName}"${whereClauseSql}${groupBySql}`;

    return {
      allowed: true,
      kind: 'aggregate',
      dataSql: `${baseSql}${orderBySql}${limitSql}${offsetSql}`,
      dataParams: whereParams,
      countSql: `SELECT COUNT(*)::DOUBLE AS "total_count" FROM (${baseSql}) AS _agg_cnt`,
      countParams: whereParams,
      offset,
      ...(limit !== undefined ? { limit } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(pageSize !== undefined ? { pageSize } : {}),
    };
  }

  // 4. Flat / paginated detail table query
  const projectedCols =
    spec.select && spec.select.length > 0
      ? spec.select.map((c) => resolver.resolve(c).col)
      : resolver.allColumns.length > 0
        ? [...resolver.allColumns]
        : [];
  const selectSql = projectedCols.length > 0 ? projectedCols.map((c) => `"${c}"`).join(', ') : '*';
  const orderBySql = buildOrderBySql(new Set(projectedCols), projectedCols);
  const limitSql = limit !== undefined ? ` LIMIT ${limit}` : '';
  const offsetSql = offset > 0 ? ` OFFSET ${offset}` : '';

  return {
    allowed: true,
    kind: 'flat',
    dataSql: `SELECT ${selectSql} FROM "${viewName}"${whereClauseSql}${orderBySql}${limitSql}${offsetSql}`,
    dataParams: whereParams,
    countSql: `SELECT COUNT(*)::DOUBLE AS "total_count" FROM "${viewName}"${whereClauseSql}`,
    countParams: whereParams,
    offset,
    ...(limit !== undefined ? { limit } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(pageSize !== undefined ? { pageSize } : {}),
  };
}
