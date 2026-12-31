import {
  DEFAULT_LOCAL_MAX_ROWS,
  DEFAULT_LOCAL_WINDOW_DAYS,
  type CerbosPlanInput,
  type ColumnWhitelist,
  type CompiledDuckDbWhere,
  type DrilldownResponse,
  type PaginatedAnalyticsQueryResult,
  type PaginatedQueryFallbackReason,
  type TableDateRangePolicy,
  type TableKind,
} from '@local-bi/contracts';
import type { DuckDbQueryOptions, DuckDbQueryResult } from './duckdb-worker-engine.ts';
import { AnalyticsEngineError } from './errors.ts';
import {
  intersectCompiledDuckDbWhere,
  type AnalyticsOrderBy,
  type DuckDbColumnType,
} from './query-compiler.ts';

const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_PAGINATED_PAGE_SIZE = 5000;
const MAX_PIVOT_LIMIT = 50000;
const ALLOWED_PIVOT_FNS = new Set<string>(['SUM', 'COUNT', 'COUNT_DISTINCT', 'AVG', 'MIN', 'MAX']);
const ALLOWED_FUNNEL_OPS = new Set<string>(['eq', 'neq', 'is_not_null', 'gt', 'gte']);

export interface DuckDbQueryable {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
    options?: DuckDbQueryOptions,
  ): Promise<DuckDbQueryResult<TRow>>;
  getRegisteredViews?(): readonly string[];
}

export interface SliceDateRangeEnsureResult {
  readonly loaded: boolean;
  readonly viewName: string;
  readonly empty?: boolean;
}

export interface SliceDateRangeEnsureAdapter {
  ensureDateRangeSlices?(options: {
    readonly sliceName: string;
    readonly startDate?: string;
    readonly endDate?: string;
    readonly signal?: AbortSignal;
  }): Promise<boolean | SliceDateRangeEnsureResult>;
  ensureSlice?(sliceName: string, signal?: AbortSignal): Promise<boolean>;
}

export interface SqlDateRangeFilter {
  readonly column: string;
  readonly startDate?: string;
  readonly endDate?: string;
}

export interface CompiledSqlStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface PaginatedDetailQuerySpec {
  readonly viewName: string;
  readonly targetKind: string;
  readonly select: readonly string[];
  readonly where?: CompiledDuckDbWhere;
  readonly dateRange?: SqlDateRangeFilter;
  readonly orderBy?: readonly AnalyticsOrderBy[];
  readonly page?: number;
  readonly pageSize?: number;
}

export interface CompiledPaginatedDetailQuery {
  readonly allowed: boolean;
  readonly page: number;
  readonly pageSize: number;
  readonly offset: number;
  readonly countQuery: CompiledSqlStatement;
  readonly pageQuery: CompiledSqlStatement;
}

export type PivotMeasureFn = 'SUM' | 'COUNT' | 'COUNT_DISTINCT' | 'AVG' | 'MIN' | 'MAX';

export interface PivotMeasureSpec {
  readonly fn: PivotMeasureFn;
  readonly column: string | '*';
  readonly alias: string;
}

export interface PivotQuerySpec {
  readonly viewName: string;
  readonly targetKind: string;
  readonly rowDimensions: readonly string[];
  readonly colDimensions?: readonly string[];
  readonly measures: readonly PivotMeasureSpec[];
  readonly where?: CompiledDuckDbWhere;
  readonly dateRange?: SqlDateRangeFilter;
  readonly includeSubtotals?: boolean;
  readonly includeGrandTotal?: boolean;
  readonly orderBy?: readonly AnalyticsOrderBy[];
  readonly limit?: number;
}

export interface CompiledPivotQuery {
  readonly allowed: boolean;
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly usesGroupingSets: boolean;
}

export type FunnelStageOperator = 'eq' | 'neq' | 'is_not_null' | 'gt' | 'gte';

export interface FunnelPredicateStageSpec {
  readonly id: string;
  readonly label?: string;
  readonly column: string;
  readonly operator: FunnelStageOperator;
  readonly value?: string | number | boolean;
}

export interface FunnelStageColumnQuerySpec {
  readonly mode: 'stage_column';
  readonly viewName: string;
  readonly targetKind: string;
  readonly stageColumn: string;
  readonly stages?: readonly string[];
  readonly entityColumn?: string;
  readonly valueColumn?: string;
  readonly where?: CompiledDuckDbWhere;
  readonly dateRange?: SqlDateRangeFilter;
}

export interface FunnelPredicateStagesQuerySpec {
  readonly mode: 'stage_predicates';
  readonly viewName: string;
  readonly targetKind: string;
  readonly stages: readonly FunnelPredicateStageSpec[];
  readonly entityColumn?: string;
  readonly valueColumn?: string;
  readonly where?: CompiledDuckDbWhere;
  readonly dateRange?: SqlDateRangeFilter;
}

export type FunnelQuerySpec = FunnelStageColumnQuerySpec | FunnelPredicateStagesQuerySpec;

export interface CompiledFunnelQuery {
  readonly allowed: boolean;
  readonly mode: FunnelQuerySpec['mode'];
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly stageOrder: readonly string[];
}

export interface FunnelStageResult {
  readonly stageId: string;
  readonly count: number;
  readonly valueTotal?: number;
  readonly conversionFromPrev: number;
  readonly conversionFromFirst: number;
}

export interface FunnelExecutionResult {
  readonly allowed: boolean;
  readonly stages: readonly FunnelStageResult[];
  readonly latencyMs: number;
}

export interface LocalVsServerRouteInput {
  readonly startDate?: string;
  readonly endDate?: string;
  readonly dateRangePolicy?: Partial<TableDateRangePolicy>;
  readonly tableKind?: TableKind;
  readonly estimatedRows?: number;
  readonly minAvailableDate?: string;
  readonly maxAvailableDate?: string;
  readonly localViewAvailable?: boolean;
  readonly unboundedTriggersFallback?: boolean;
}

export interface LocalVsServerRouteDecision {
  readonly route: 'local_duckdb' | 'server_drilldown';
  readonly reason?: PaginatedQueryFallbackReason;
  readonly windowDays: number | null;
  readonly localWindowDays: number;
  readonly localMaxRows: number;
}

export interface ServerDrilldownFallbackOptions {
  readonly fetchImpl?: typeof fetch;
  readonly endpoint?: string;
  readonly apiBaseUrl?: string;
  readonly sliceName?: string;
  readonly targetKind?: string;
  readonly plan?: CerbosPlanInput;
  readonly signal?: AbortSignal;
}

export interface ExecutePaginatedTableQueryOptions {
  readonly engine: DuckDbQueryable;
  readonly spec: PaginatedDetailQuerySpec;
  readonly columnWhitelists: ColumnWhitelist;
  readonly allowedViews: ReadonlySet<string> | readonly string[];
  readonly sliceName?: string;
  readonly tableKind?: TableKind;
  readonly dateRangePolicy?: Partial<TableDateRangePolicy>;
  readonly estimatedRows?: number;
  readonly minAvailableDate?: string;
  readonly maxAvailableDate?: string;
  readonly sliceLoader?: SliceDateRangeEnsureAdapter;
  readonly serverFallback?: ServerDrilldownFallbackOptions;
  readonly queryOptions?: DuckDbQueryOptions;
}

interface WhitelistEntry {
  readonly col: string;
  readonly duckdbType: DuckDbColumnType;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafeIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !IDENTIFIER_PATTERN.test(value)) {
    throw new AnalyticsEngineError('INVALID_QUERY', `Unsafe ${label} identifier "${String(value)}"`);
  }
  return value;
}

function reindexPlaceholdersQuoteSafe(sql: string, offset: number): string {
  if (offset === 0) return sql;
  let out = '';
  let i = 0;
  let inSingleQuote = false;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'") {
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "''";
        i += 2;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      out += ch;
      i += 1;
      continue;
    }
    if (!inSingleQuote && ch === '$') {
      const match = /^\$(\d+)(?!\d)/.exec(sql.slice(i));
      if (match) {
        out += `$${Number(match[1]) + offset}`;
        i += match[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function assertValidIsoDate(raw: string, label: string): string {
  const match = ISO_DATE_PATTERN.exec(raw);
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

function countIsoRangeDaysInclusive(startDate?: string, endDate?: string): number | null {
  if (!startDate || !endDate) return null;
  if (!ISO_DATE_PATTERN.test(startDate) || !ISO_DATE_PATTERN.test(endDate)) return null;
  const s = new Date(`${startDate}T00:00:00Z`).getTime();
  const e = new Date(`${endDate}T00:00:00Z`).getTime();
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return Math.round(Math.abs(e - s) / 86_400_000) + 1;
}

function normalizePositiveInt(raw: number | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1) {
    return fallback;
  }
  return Math.floor(raw);
}

function resolveWhitelist(
  targetKind: string,
  columnWhitelists: ColumnWhitelist,
): Record<string, WhitelistEntry> {
  if (
    typeof targetKind !== 'string' ||
    targetKind.length === 0 ||
    !isPlainRecord(columnWhitelists) ||
    !Object.hasOwn(columnWhitelists, targetKind)
  ) {
    throw new AnalyticsEngineError('INVALID_QUERY', `Unknown targetKind "${String(targetKind)}"`);
  }
  const raw = columnWhitelists[targetKind];
  if (!isPlainRecord(raw)) {
    throw new AnalyticsEngineError('INVALID_QUERY', `Invalid whitelist for targetKind "${targetKind}"`);
  }
  const out: Record<string, WhitelistEntry> = {};
  for (const key of Object.keys(raw)) {
    const entry = raw[key];
    if (!isPlainRecord(entry)) {
      throw new AnalyticsEngineError('INVALID_QUERY', `Invalid whitelist entry "${key}"`);
    }
    const col = assertSafeIdentifier(entry.col, `whitelist column (${key})`);
    const duckdbType = entry.duckdbType as DuckDbColumnType;
    if (
      duckdbType !== 'VARCHAR' &&
      duckdbType !== 'BOOLEAN' &&
      duckdbType !== 'DATE' &&
      duckdbType !== 'DOUBLE'
    ) {
      throw new AnalyticsEngineError(
        'INVALID_QUERY',
        `Unsupported DuckDB type "${String(duckdbType)}" for "${key}"`,
      );
    }
    out[key] = { col, duckdbType };
  }
  return out;
}

function lookupColumn(
  whitelist: Record<string, WhitelistEntry>,
  name: string,
): WhitelistEntry | null {
  if (Object.hasOwn(whitelist, name)) {
    return whitelist[name]!;
  }
  for (const key of Object.keys(whitelist)) {
    if (whitelist[key]!.col === name) {
      return whitelist[key]!;
    }
  }
  return null;
}

function assertAllowedView(
  viewName: string,
  allowedViews: ReadonlySet<string> | readonly string[],
): string {
  const safe = assertSafeIdentifier(viewName, 'viewName');
  const allowedSet =
    allowedViews instanceof Set
      ? allowedViews
      : new Set(Array.isArray(allowedViews) ? allowedViews : []);
  if (!allowedSet.has(safe)) {
    throw new AnalyticsEngineError('INVALID_QUERY', `View "${safe}" is not in allowedViews`);
  }
  return safe;
}

/**
 * Compiles a strictly validated, parameterized date-range predicate for DuckDB.
 */
export function compileDateRangeWhere(
  dateRange: SqlDateRangeFilter | undefined,
  targetKind: string,
  columnWhitelists: ColumnWhitelist,
): CompiledDuckDbWhere | undefined {
  if (!dateRange) return undefined;
  const startRaw = dateRange.startDate?.trim() || undefined;
  const endRaw = dateRange.endDate?.trim() || undefined;
  if (!startRaw && !endRaw) return undefined;

  const whitelist = resolveWhitelist(targetKind, columnWhitelists);
  const colSpec = lookupColumn(whitelist, dateRange.column);
  if (!colSpec) {
    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      `Date range column "${String(dateRange.column)}" is not in whitelist`,
    );
  }
  if (colSpec.duckdbType !== 'DATE' && colSpec.duckdbType !== 'VARCHAR') {
    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      `Date range column "${colSpec.col}" must be DATE or VARCHAR, got ${colSpec.duckdbType}`,
    );
  }

  const startDate = startRaw ? assertValidIsoDate(startRaw, 'startDate') : undefined;
  const endDate = endRaw ? assertValidIsoDate(endRaw, 'endDate') : undefined;
  if (startDate && endDate && startDate > endDate) {
    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      `Date range startDate "${startDate}" exceeds endDate "${endDate}"`,
    );
  }

  const colExpr =
    colSpec.duckdbType === 'DATE'
      ? `"${colSpec.col}"`
      : `SUBSTR(CAST("${colSpec.col}" AS VARCHAR), 1, 10)`;
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (startDate) {
    params.push(startDate);
    clauses.push(`${colExpr} >= $${params.length}`);
  }
  if (endDate) {
    params.push(endDate);
    clauses.push(`${colExpr} <= $${params.length}`);
  }

  return {
    allowed: true,
    sql: clauses.join(' AND '),
    params,
  };
}

function combineFailClosedWhere(
  primary: CompiledDuckDbWhere | undefined,
  secondary: CompiledDuckDbWhere | undefined,
): CompiledDuckDbWhere | undefined {
  if (primary && secondary) {
    return intersectCompiledDuckDbWhere(primary, secondary);
  }
  return primary ?? secondary;
}

/**
 * Evaluates whether a paginated query should run locally in DuckDB-WASM or
 * transparently fall back to server-side `POST /api/analytics/drilldown`.
 */
export function evaluateLocalVsServerRoute(
  input: LocalVsServerRouteInput,
): LocalVsServerRouteDecision {
  const localWindowDays = normalizePositiveInt(
    input.dateRangePolicy?.localWindowDays,
    DEFAULT_LOCAL_WINDOW_DAYS,
  );
  const localMaxRows = normalizePositiveInt(
    input.dateRangePolicy?.localMaxRows,
    DEFAULT_LOCAL_MAX_ROWS,
  );

  if (input.localViewAvailable === false) {
    return {
      route: 'server_drilldown',
      reason: 'slice_not_local',
      windowDays: countIsoRangeDaysInclusive(input.startDate, input.endDate),
      localWindowDays,
      localMaxRows,
    };
  }

  if (
    typeof input.estimatedRows === 'number' &&
    Number.isFinite(input.estimatedRows) &&
    input.estimatedRows > localMaxRows
  ) {
    return {
      route: 'server_drilldown',
      reason: 'row_limit_exceeded',
      windowDays: countIsoRangeDaysInclusive(input.startDate, input.endDate),
      localWindowDays,
      localMaxRows,
    };
  }

  const windowDays = countIsoRangeDaysInclusive(input.startDate, input.endDate);
  if (windowDays !== null) {
    if (windowDays > localWindowDays) {
      return {
        route: 'server_drilldown',
        reason: 'window_exceeded',
        windowDays,
        localWindowDays,
        localMaxRows,
      };
    }
    return {
      route: 'local_duckdb',
      windowDays,
      localWindowDays,
      localMaxRows,
    };
  }

  if (input.minAvailableDate && input.maxAvailableDate) {
    const span = countIsoRangeDaysInclusive(input.minAvailableDate, input.maxAvailableDate);
    if (span !== null && span <= localWindowDays) {
      return {
        route: 'local_duckdb',
        windowDays: span,
        localWindowDays,
        localMaxRows,
      };
    }
    return {
      route: 'server_drilldown',
      reason: 'window_exceeded',
      windowDays: span,
      localWindowDays,
      localMaxRows,
    };
  }

  const fallbackOnUnbounded =
    input.unboundedTriggersFallback ??
    (input.tableKind === 'event' || input.tableKind === 'record');
  if (fallbackOnUnbounded) {
    return {
      route: 'server_drilldown',
      reason: 'window_exceeded',
      windowDays: null,
      localWindowDays,
      localMaxRows,
    };
  }

  return {
    route: 'local_duckdb',
    windowDays: null,
    localWindowDays,
    localMaxRows,
  };
}

/**
 * Compiles a DuckDB-WASM paginated detail query (`COUNT(*)` + `SELECT ... ORDER BY ... LIMIT ... OFFSET ...`)
 * so detail tables materialize ONLY the active page instead of hydrating full tables into React JS arrays.
 */
export function compilePaginatedDetailQuery(
  spec: PaginatedDetailQuerySpec,
  columnWhitelists: ColumnWhitelist,
  allowedViews: ReadonlySet<string> | readonly string[],
): CompiledPaginatedDetailQuery {
  if (!isPlainRecord(spec)) {
    throw new AnalyticsEngineError('INVALID_QUERY', 'Paginated detail query spec must be an object');
  }
  const viewName = assertAllowedView(spec.viewName, allowedViews);
  const whitelist = resolveWhitelist(spec.targetKind, columnWhitelists);

  if (!Array.isArray(spec.select) || spec.select.length === 0) {
    throw new AnalyticsEngineError('INVALID_QUERY', 'Paginated query requires at least one select column');
  }
  const selectCols = spec.select.map((colName) => {
    const colSpec = lookupColumn(whitelist, colName);
    if (!colSpec) {
      throw new AnalyticsEngineError('INVALID_QUERY', `Column "${String(colName)}" is not in whitelist`);
    }
    return `"${colSpec.col}"`;
  });

  const page = spec.page === undefined ? 1 : spec.page;
  const pageSize = spec.pageSize === undefined ? 50 : spec.pageSize;
  if (!Number.isInteger(page) || page < 1) {
    throw new AnalyticsEngineError('INVALID_QUERY', `Invalid page "${String(page)}": expected integer >= 1`);
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGINATED_PAGE_SIZE) {
    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      `Invalid pageSize "${String(pageSize)}": expected integer between 1 and ${MAX_PAGINATED_PAGE_SIZE}`,
    );
  }
  const offset = (page - 1) * pageSize;

  const dateWhere = compileDateRangeWhere(spec.dateRange, spec.targetKind, columnWhitelists);
  const combinedWhere = combineFailClosedWhere(spec.where, dateWhere);

  if (combinedWhere && (!combinedWhere.allowed || combinedWhere.sql.trim() === '1 = 0')) {
    return {
      allowed: false,
      page,
      pageSize,
      offset,
      countQuery: {
        sql: `SELECT COUNT(*)::DOUBLE AS "total_count" FROM "${viewName}" WHERE 1 = 0`,
        params: [],
      },
      pageQuery: {
        sql: `SELECT ${selectCols.join(', ')} FROM "${viewName}" WHERE 1 = 0 LIMIT ${pageSize} OFFSET ${offset}`,
        params: [],
      },
    };
  }

  let whereSql = '';
  let params: readonly unknown[] = [];
  if (combinedWhere) {
    const trimmed = combinedWhere.sql.trim();
    if (!(trimmed === '1 = 1' && combinedWhere.params.length === 0)) {
      whereSql = ` WHERE ${combinedWhere.sql}`;
      params = [...combinedWhere.params];
    }
  }

  let orderBySql = '';
  if (spec.orderBy && spec.orderBy.length > 0) {
    const orderedCols = new Set<string>();
    const terms = spec.orderBy.map((item) => {
      const safeCol = assertSafeIdentifier(item.column, 'orderBy column');
      const colSpec = lookupColumn(whitelist, safeCol);
      if (!colSpec) {
        throw new AnalyticsEngineError('INVALID_QUERY', `ORDER BY column "${safeCol}" is not in whitelist`);
      }
      const dir = item.direction === undefined ? 'ASC' : String(item.direction).toUpperCase();
      if (dir !== 'ASC' && dir !== 'DESC') {
        throw new AnalyticsEngineError('INVALID_QUERY', `Invalid ORDER BY direction "${String(item.direction)}"`);
      }
      orderedCols.add(colSpec.col);
      return `"${colSpec.col}" ${dir} NULLS LAST`;
    });
    // Append deterministic tie-breaker columns from select so multi-threaded DuckDB pages never repeat/skip tied rows.
    for (const colName of spec.select) {
      const colSpec = lookupColumn(whitelist, colName);
      if (colSpec && !orderedCols.has(colSpec.col)) {
        orderedCols.add(colSpec.col);
        terms.push(`"${colSpec.col}" ASC NULLS LAST`);
      }
    }
    orderBySql = ` ORDER BY ${terms.join(', ')}`;
  }

  return {
    allowed: true,
    page,
    pageSize,
    offset,
    countQuery: {
      sql: `SELECT COUNT(*)::DOUBLE AS "total_count" FROM "${viewName}"${whereSql}`,
      params,
    },
    pageQuery: {
      sql: `SELECT ${selectCols.join(', ')} FROM "${viewName}"${whereSql}${orderBySql} LIMIT ${pageSize} OFFSET ${offset}`,
      params,
    },
  };
}

/**
 * Compiles a domain-agnostic SQL Pivot query using DuckDB `GROUPING SETS` (when subtotals
 * or grand totals are requested) or multi-dimensional `GROUP BY`.
 */
export function compilePivotQuery(
  spec: PivotQuerySpec,
  columnWhitelists: ColumnWhitelist,
  allowedViews: ReadonlySet<string> | readonly string[],
): CompiledPivotQuery {
  if (!isPlainRecord(spec)) {
    throw new AnalyticsEngineError('INVALID_QUERY', 'Pivot query spec must be an object');
  }
  const viewName = assertAllowedView(spec.viewName, allowedViews);
  const whitelist = resolveWhitelist(spec.targetKind, columnWhitelists);

  if (!Array.isArray(spec.rowDimensions)) {
    throw new AnalyticsEngineError('INVALID_QUERY', 'rowDimensions must be an array');
  }
  const colDimensions = spec.colDimensions ?? [];
  if (!Array.isArray(colDimensions)) {
    throw new AnalyticsEngineError('INVALID_QUERY', 'colDimensions must be an array');
  }
  if (!Array.isArray(spec.measures) || spec.measures.length === 0) {
    throw new AnalyticsEngineError('INVALID_QUERY', 'Pivot query requires at least one measure');
  }

  const resolveDim = (dim: string): string => {
    const colSpec = lookupColumn(whitelist, dim);
    if (!colSpec) {
      throw new AnalyticsEngineError('INVALID_QUERY', `Pivot dimension "${String(dim)}" is not in whitelist`);
    }
    return colSpec.col;
  };

  const resolvedRowDims = spec.rowDimensions.map(resolveDim);
  const resolvedColDims = colDimensions.map(resolveDim);
  const allDims: string[] = [];
  for (const d of [...resolvedRowDims, ...resolvedColDims]) {
    if (!allDims.includes(d)) allDims.push(d);
  }

  const selectParts: string[] = allDims.map((d) => `"${d}"`);
  const definedAliases = new Set<string>(allDims);

  const usesGroupingSets =
    Boolean(spec.includeSubtotals || spec.includeGrandTotal) && allDims.length > 0;
  if (usesGroupingSets) {
    selectParts.push(`GROUPING(${allDims.map((d) => `"${d}"`).join(', ')})::DOUBLE AS "_grouping_id"`);
    definedAliases.add('_grouping_id');
  }

  for (const m of spec.measures) {
    if (!isPlainRecord(m)) {
      throw new AnalyticsEngineError('INVALID_QUERY', 'Invalid pivot measure specification');
    }
    if (typeof m.fn !== 'string' || !ALLOWED_PIVOT_FNS.has(m.fn)) {
      throw new AnalyticsEngineError('INVALID_QUERY', `Unsupported pivot measure fn "${String(m.fn)}"`);
    }
    const alias = assertSafeIdentifier(m.alias, 'measure alias');
    definedAliases.add(alias);
    if (m.column === '*') {
      if (m.fn !== 'COUNT') {
        throw new AnalyticsEngineError('INVALID_QUERY', `Wildcard "*" only allowed for COUNT, got ${m.fn}`);
      }
      selectParts.push(`COUNT(*)::DOUBLE AS "${alias}"`);
    } else {
      if (typeof m.column !== 'string') {
        throw new AnalyticsEngineError('INVALID_QUERY', `Measure column "${String(m.column)}" must be a string`);
      }
      const colSpec = lookupColumn(whitelist, m.column);
      if (!colSpec) {
        throw new AnalyticsEngineError('INVALID_QUERY', `Measure column "${String(m.column)}" is not in whitelist`);
      }
      if (m.fn === 'COUNT_DISTINCT') {
        selectParts.push(`COUNT(DISTINCT "${colSpec.col}")::DOUBLE AS "${alias}"`);
      } else if (m.fn === 'COUNT') {
        selectParts.push(`COUNT("${colSpec.col}")::DOUBLE AS "${alias}"`);
      } else {
        selectParts.push(`${m.fn}("${colSpec.col}")::DOUBLE AS "${alias}"`);
      }
    }
  }

  const dateWhere = compileDateRangeWhere(spec.dateRange, spec.targetKind, columnWhitelists);
  const combinedWhere = combineFailClosedWhere(spec.where, dateWhere);
  if (combinedWhere && (!combinedWhere.allowed || combinedWhere.sql.trim() === '1 = 0')) {
    return {
      allowed: false,
      sql: `SELECT ${selectParts.join(', ')} FROM "${viewName}" WHERE 1 = 0`,
      params: [],
      usesGroupingSets,
    };
  }

  const clauses: string[] = [`SELECT ${selectParts.join(', ')} FROM "${viewName}"`];
  let params: readonly unknown[] = [];
  if (combinedWhere) {
    const trimmed = combinedWhere.sql.trim();
    if (!(trimmed === '1 = 1' && combinedWhere.params.length === 0)) {
      clauses.push(`WHERE ${combinedWhere.sql}`);
      params = [...combinedWhere.params];
    }
  }

  if (usesGroupingSets) {
    const sets: string[][] = [allDims];
    const seenKeys = new Set<string>([allDims.join('\u0000')]);
    const pushSet = (cols: string[]) => {
      const key = cols.join('\u0000');
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        sets.push(cols);
      }
    };

    if (spec.includeSubtotals) {
      if (resolvedColDims.length > 0 && resolvedRowDims.length > 0) {
        pushSet(resolvedRowDims);
      }
      for (let i = resolvedRowDims.length - 1; i >= 1; i -= 1) {
        pushSet(resolvedRowDims.slice(0, i));
      }
    }
    if (spec.includeGrandTotal) {
      pushSet([]);
    }

    const renderedSets = sets
      .map((cols) => `(${cols.map((c) => `"${c}"`).join(', ')})`)
      .join(', ');
    clauses.push(`GROUP BY GROUPING SETS (${renderedSets})`);
  } else if (allDims.length > 0) {
    clauses.push(`GROUP BY ${allDims.map((d) => `"${d}"`).join(', ')}`);
  }

  if (spec.orderBy && spec.orderBy.length > 0) {
    const orderTerms = spec.orderBy.map((item) => {
      const col = assertSafeIdentifier(item.column, 'orderBy column');
      const colSpec = lookupColumn(whitelist, col);
      if (!colSpec && !definedAliases.has(col)) {
        throw new AnalyticsEngineError(
          'INVALID_QUERY',
          `Pivot ORDER BY column "${col}" is not in whitelist or measure aliases`,
        );
      }
      const targetCol = colSpec ? colSpec.col : col;
      const dir = item.direction === undefined ? 'ASC' : String(item.direction).toUpperCase();
      if (dir !== 'ASC' && dir !== 'DESC') {
        throw new AnalyticsEngineError('INVALID_QUERY', `Invalid ORDER BY direction "${String(item.direction)}"`);
      }
      return `"${targetCol}" ${dir} NULLS LAST`;
    });
    clauses.push(`ORDER BY ${orderTerms.join(', ')}`);
  }

  if (spec.limit !== undefined) {
    if (!Number.isInteger(spec.limit) || spec.limit < 0) {
      throw new AnalyticsEngineError('INVALID_QUERY', `Invalid LIMIT "${String(spec.limit)}"`);
    }
    clauses.push(`LIMIT ${Math.min(spec.limit, MAX_PIVOT_LIMIT)}`);
  }

  return {
    allowed: true,
    sql: clauses.join(' '),
    params,
    usesGroupingSets,
  };
}

/**
 * Compiles a domain-agnostic SQL Funnel stage aggregation query executed directly in DuckDB-WASM.
 */
export function compileFunnelQuery(
  spec: FunnelQuerySpec,
  columnWhitelists: ColumnWhitelist,
  allowedViews: ReadonlySet<string> | readonly string[],
): CompiledFunnelQuery {
  if (!isPlainRecord(spec)) {
    throw new AnalyticsEngineError('INVALID_QUERY', 'Funnel query spec must be an object');
  }
  const viewName = assertAllowedView(spec.viewName, allowedViews);
  const whitelist = resolveWhitelist(spec.targetKind, columnWhitelists);

  const entityCol = spec.entityColumn
    ? (() => {
        const c = lookupColumn(whitelist, spec.entityColumn);
        if (!c) {
          throw new AnalyticsEngineError(
            'INVALID_QUERY',
            `Funnel entityColumn "${spec.entityColumn}" is not in whitelist`,
          );
        }
        return c.col;
      })()
    : undefined;

  const valueCol = spec.valueColumn
    ? (() => {
        const c = lookupColumn(whitelist, spec.valueColumn);
        if (!c) {
          throw new AnalyticsEngineError(
            'INVALID_QUERY',
            `Funnel valueColumn "${spec.valueColumn}" is not in whitelist`,
          );
        }
        return c.col;
      })()
    : undefined;

  const dateWhere = compileDateRangeWhere(spec.dateRange, spec.targetKind, columnWhitelists);
  const baseWhere = combineFailClosedWhere(spec.where, dateWhere);

  if (spec.mode === 'stage_column') {
    const stageSpec = lookupColumn(whitelist, spec.stageColumn);
    if (!stageSpec) {
      throw new AnalyticsEngineError(
        'INVALID_QUERY',
        `Funnel stageColumn "${String(spec.stageColumn)}" is not in whitelist`,
      );
    }
    const stageOrder = spec.stages ? [...spec.stages] : [];
    const stageFilterWhere: CompiledDuckDbWhere | undefined =
      stageOrder.length > 0
        ? {
            allowed: true,
            sql: `list_contains($1::VARCHAR[], CAST("${stageSpec.col}" AS VARCHAR))`,
            params: [stageOrder],
          }
        : undefined;
    const combinedWhere = combineFailClosedWhere(baseWhere, stageFilterWhere);

    const selectParts = [
      `CAST("${stageSpec.col}" AS VARCHAR) AS "stage_id"`,
      entityCol
        ? `COUNT(DISTINCT "${entityCol}")::DOUBLE AS "stage_count"`
        : `COUNT(*)::DOUBLE AS "stage_count"`,
    ];
    if (valueCol) {
      selectParts.push(`COALESCE(SUM("${valueCol}"), 0)::DOUBLE AS "stage_value"`);
    }

    if (combinedWhere && (!combinedWhere.allowed || combinedWhere.sql.trim() === '1 = 0')) {
      return {
        allowed: false,
        mode: 'stage_column',
        sql: `SELECT ${selectParts.join(', ')} FROM "${viewName}" WHERE 1 = 0 GROUP BY 1`,
        params: [],
        stageOrder,
      };
    }

    const clauses = [`SELECT ${selectParts.join(', ')} FROM "${viewName}"`];
    let params: readonly unknown[] = [];
    if (combinedWhere) {
      const trimmed = combinedWhere.sql.trim();
      if (!(trimmed === '1 = 1' && combinedWhere.params.length === 0)) {
        clauses.push(`WHERE ${combinedWhere.sql}`);
        params = [...combinedWhere.params];
      }
    }
    clauses.push(`GROUP BY "${stageSpec.col}"`);

    return {
      allowed: true,
      mode: 'stage_column',
      sql: clauses.join(' '),
      params,
      stageOrder,
    };
  }

  if (spec.mode === 'stage_predicates') {
    if (!Array.isArray(spec.stages) || spec.stages.length === 0) {
      throw new AnalyticsEngineError('INVALID_QUERY', 'stage_predicates funnel requires at least one stage');
    }
    const stageOrder = spec.stages.map((s) => s.id);
    const params: unknown[] = [];
    const bind = (val: unknown): string => {
      params.push(val);
      return `$${params.length}`;
    };

    const selectParts: string[] = [];
    for (let idx = 0; idx < spec.stages.length; idx += 1) {
      const stage = spec.stages[idx]!;
      if (!isPlainRecord(stage) || typeof stage.id !== 'string' || !stage.id.trim()) {
        throw new AnalyticsEngineError('INVALID_QUERY', `Invalid funnel stage at index ${idx}`);
      }
      if (typeof stage.operator !== 'string' || !ALLOWED_FUNNEL_OPS.has(stage.operator)) {
        throw new AnalyticsEngineError(
          'INVALID_QUERY',
          `Unsupported funnel stage operator "${String(stage.operator)}"`,
        );
      }
      const stageOp = stage.operator as FunnelStageOperator;
      if (typeof stage.column !== 'string') {
        throw new AnalyticsEngineError(
          'INVALID_QUERY',
          `Funnel stage column "${String(stage.column)}" must be a string`,
        );
      }
      const colSpec = lookupColumn(whitelist, stage.column);
      if (!colSpec) {
        throw new AnalyticsEngineError(
          'INVALID_QUERY',
          `Funnel stage column "${String(stage.column)}" is not in whitelist`,
        );
      }

      let predicateSql: string;
      if (stageOp === 'is_not_null') {
        predicateSql = `"${colSpec.col}" IS NOT NULL`;
      } else {
        if (stage.value === undefined) {
          throw new AnalyticsEngineError(
            'INVALID_QUERY',
            `Funnel stage "${stage.id}" operator "${stageOp}" requires a value`,
          );
        }
        const ph = bind(stage.value);
        const opMap: Record<Exclude<FunnelStageOperator, 'is_not_null'>, string> = {
          eq: '=',
          neq: '<>',
          gt: '>',
          gte: '>=',
        };
        predicateSql = `"${colSpec.col}" ${opMap[stageOp]} ${ph}`;
      }

      if (entityCol) {
        selectParts.push(
          `COUNT(DISTINCT CASE WHEN ${predicateSql} THEN "${entityCol}" END)::DOUBLE AS "stage_${idx}_count"`,
        );
      } else {
        selectParts.push(
          `COUNT(CASE WHEN ${predicateSql} THEN 1 END)::DOUBLE AS "stage_${idx}_count"`,
        );
      }
      if (valueCol) {
        selectParts.push(
          `COALESCE(SUM(CASE WHEN ${predicateSql} THEN "${valueCol}" ELSE 0 END), 0)::DOUBLE AS "stage_${idx}_value"`,
        );
      }
    }

    if (baseWhere && (!baseWhere.allowed || baseWhere.sql.trim() === '1 = 0')) {
      return {
        allowed: false,
        mode: 'stage_predicates',
        sql: `SELECT ${selectParts.join(', ')} FROM "${viewName}" WHERE 1 = 0`,
        params: [],
        stageOrder,
      };
    }

    const clauses = [`SELECT ${selectParts.join(', ')} FROM "${viewName}"`];
    if (baseWhere) {
      const trimmed = baseWhere.sql.trim();
      if (!(trimmed === '1 = 1' && baseWhere.params.length === 0)) {
        const reindexed = reindexPlaceholdersQuoteSafe(baseWhere.sql, params.length);
        clauses.push(`WHERE ${reindexed}`);
        params.push(...baseWhere.params);
      }
    }

    return {
      allowed: true,
      mode: 'stage_predicates',
      sql: clauses.join(' '),
      params,
      stageOrder,
    };
  }

  throw new AnalyticsEngineError('INVALID_QUERY', 'Unsupported funnel query mode');
}

function buildServerDrilldownUrl(options?: ServerDrilldownFallbackOptions): string {
  const endpoint = options?.endpoint?.trim() || '/api/analytics/drilldown';
  if (/^https?:\/\//i.test(endpoint)) {
    return endpoint;
  }
  const base = options?.apiBaseUrl?.trim().replace(/\/+$/, '') ?? '';
  if (!base || base === '/') {
    return endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  }
  return `${base}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
}

/**
 * Executes a paginated table query in DuckDB-WASM when inside local window/row budget,
 * and transparently falls back to server-side `POST /api/analytics/drilldown` when the
 * requested date window exceeds `localWindowDays` (default 90) or `localMaxRows` (default 200,000),
 * returning a unified `{ rows, total, page, pageSize, source }` contract.
 */
export async function executePaginatedTableQuery<TRow = Record<string, unknown>>(
  options: ExecutePaginatedTableQueryOptions,
): Promise<PaginatedAnalyticsQueryResult<TRow>> {
  const {
    engine,
    spec,
    columnWhitelists,
    allowedViews,
    sliceName,
    tableKind,
    dateRangePolicy,
    estimatedRows,
    minAvailableDate,
    maxAvailableDate,
    sliceLoader,
    serverFallback,
    queryOptions,
  } = options;

  const compiled = compilePaginatedDetailQuery(spec, columnWhitelists, allowedViews);
  const startMs = performance.now();

  if (!compiled.allowed) {
    return {
      rows: [],
      total: 0,
      page: compiled.page,
      pageSize: compiled.pageSize,
      source: 'local_duckdb',
      truncated: false,
      latencyMs: 0,
    };
  }

  const effectiveSliceName = sliceName ?? spec.viewName;
  const initialDecision = evaluateLocalVsServerRoute({
    startDate: spec.dateRange?.startDate,
    endDate: spec.dateRange?.endDate,
    dateRangePolicy,
    tableKind,
    estimatedRows,
    minAvailableDate,
    maxAvailableDate,
  });

  let route = initialDecision.route;
  let fallbackReason: PaginatedQueryFallbackReason | undefined = initialDecision.reason;
  let effectiveLocalViewName = spec.viewName;

  if (route === 'local_duckdb') {
    const registeredViews = engine.getRegisteredViews?.();
    const isRegistered = registeredViews ? registeredViews.includes(spec.viewName) : true;
    const hasDateRangeBounds = Boolean(spec.dateRange?.startDate || spec.dateRange?.endDate);
    if (sliceLoader?.ensureDateRangeSlices && (hasDateRangeBounds || !isRegistered)) {
      const ensured = await sliceLoader.ensureDateRangeSlices({
        sliceName: effectiveSliceName,
        startDate: spec.dateRange?.startDate,
        endDate: spec.dateRange?.endDate,
        signal: queryOptions?.signal,
      });
      if (typeof ensured === 'boolean') {
        if (!ensured && !isRegistered) {
          route = 'server_drilldown';
          fallbackReason = 'slice_not_local';
        }
      } else {
        if (ensured.empty) {
          return {
            rows: [],
            total: 0,
            page: compiled.page,
            pageSize: compiled.pageSize,
            source: 'local_duckdb',
            truncated: false,
            latencyMs: Math.max(0, performance.now() - startMs),
          };
        }
        if (ensured.loaded) {
          effectiveLocalViewName = ensured.viewName;
        } else if (!isRegistered) {
          route = 'server_drilldown';
          fallbackReason = 'slice_not_local';
        }
      }
    } else if (!isRegistered && sliceLoader?.ensureSlice) {
      const loaded = await sliceLoader.ensureSlice(effectiveSliceName, queryOptions?.signal);
      if (!loaded) {
        route = 'server_drilldown';
        fallbackReason = 'slice_not_local';
      }
    } else if (!isRegistered) {
      route = 'server_drilldown';
      fallbackReason = 'slice_not_local';
    }
  }

  if (route === 'server_drilldown') {
    const hasNonTrivialWhere =
      spec.where !== undefined &&
      !(spec.where.sql.trim() === '1 = 1' && spec.where.params.length === 0);
    if (hasNonTrivialWhere && !serverFallback?.plan) {
      throw new AnalyticsEngineError(
        'INVALID_QUERY',
        'Server drilldown fallback requires structured serverFallback.plan when non-trivial spec.where filters are present (refusing to silently drop filters)',
      );
    }

    const fetchImpl = serverFallback?.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new AnalyticsEngineError(
        'SLICE_FETCH_FAILED',
        'Server drilldown fallback requires fetch implementation',
      );
    }
    const whitelist = resolveWhitelist(spec.targetKind, columnWhitelists);
    const physicalDateColumn = spec.dateRange?.column
      ? (lookupColumn(whitelist, spec.dateRange.column)?.col ?? spec.dateRange.column)
      : undefined;
    const physicalOrderBy = spec.orderBy?.map((item) => ({
      column: lookupColumn(whitelist, item.column)?.col ?? item.column,
      ...(item.direction ? { direction: item.direction } : {}),
    }));

    const url = buildServerDrilldownUrl(serverFallback);
    const payload: Record<string, unknown> = {
      sliceName: serverFallback?.sliceName ?? effectiveSliceName,
      targetKind: serverFallback?.targetKind ?? spec.targetKind,
      page: compiled.page,
      pageSize: compiled.pageSize,
      includeRows: true,
      ...(physicalDateColumn ? { dateColumn: physicalDateColumn } : {}),
      ...(spec.dateRange?.startDate ? { startDate: spec.dateRange.startDate } : {}),
      ...(spec.dateRange?.endDate ? { endDate: spec.dateRange.endDate } : {}),
      ...(physicalOrderBy && physicalOrderBy.length > 0 ? { orderBy: physicalOrderBy } : {}),
      ...(serverFallback?.plan ? { plan: serverFallback.plan } : {}),
    };

    const signal = serverFallback?.signal ?? queryOptions?.signal;
    const response = await fetchImpl(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    });

    if (response.status === 403) {
      return {
        rows: [],
        total: 0,
        page: compiled.page,
        pageSize: compiled.pageSize,
        source: 'server_drilldown',
        denied: true,
        ...(fallbackReason ? { fallbackReason } : {}),
        truncated: false,
        latencyMs: Math.max(0, performance.now() - startMs),
      };
    }

    if (response.status !== 200) {
      throw new AnalyticsEngineError(
        'SLICE_FETCH_FAILED',
        `Server drilldown fallback failed: HTTP ${response.status}`,
      );
    }

    const body = (await response.json()) as Partial<DrilldownResponse>;
    if (body.allowed === false) {
      return {
        rows: [],
        total: 0,
        page: compiled.page,
        pageSize: compiled.pageSize,
        source: 'server_drilldown',
        denied: true,
        ...(fallbackReason ? { fallbackReason } : {}),
        truncated: false,
        latencyMs: Math.max(0, performance.now() - startMs),
      };
    }

    const rows = Array.isArray(body.rows) ? (body.rows as TRow[]) : [];
    const total =
      typeof body.total === 'number'
        ? body.total
        : typeof body.totalCount === 'number'
          ? body.totalCount
          : rows.length;
    const resolvedPage = typeof body.page === 'number' ? body.page : compiled.page;
    const resolvedPageSize = typeof body.pageSize === 'number' ? body.pageSize : compiled.pageSize;

    return {
      rows,
      total,
      page: resolvedPage,
      pageSize: resolvedPageSize,
      source: 'server_drilldown',
      ...(fallbackReason ? { fallbackReason } : {}),
      truncated: body.truncated ?? (resolvedPage - 1) * resolvedPageSize + rows.length < total,
      latencyMs: Math.max(0, performance.now() - startMs),
    };
  }

  const effectiveCompiled =
    effectiveLocalViewName === spec.viewName
      ? compiled
      : compilePaginatedDetailQuery(
          { ...spec, viewName: effectiveLocalViewName },
          columnWhitelists,
          new Set([
            ...(allowedViews instanceof Set ? Array.from(allowedViews) : allowedViews),
            effectiveLocalViewName,
          ]),
        );

  const countRes = await engine.query<{ readonly total_count?: unknown }>(
    effectiveCompiled.countQuery.sql,
    effectiveCompiled.countQuery.params,
    queryOptions,
  );
  const rawTotal = countRes.rows[0]?.total_count;
  const total = typeof rawTotal === 'number' && Number.isFinite(rawTotal) ? rawTotal : Number(rawTotal ?? 0);

  if (total === 0) {
    return {
      rows: [],
      total: 0,
      page: effectiveCompiled.page,
      pageSize: effectiveCompiled.pageSize,
      source: 'local_duckdb',
      truncated: false,
      latencyMs: Math.max(0, performance.now() - startMs),
    };
  }

  const pageRes = await engine.query<TRow>(
    effectiveCompiled.pageQuery.sql,
    effectiveCompiled.pageQuery.params,
    queryOptions,
  );

  return {
    rows: pageRes.rows,
    total,
    page: effectiveCompiled.page,
    pageSize: effectiveCompiled.pageSize,
    source: 'local_duckdb',
    truncated: effectiveCompiled.offset + pageRes.rows.length < total,
    latencyMs: Math.max(0, performance.now() - startMs),
  };
}

/**
 * Executes a compiled SQL Pivot query directly in DuckDB-WASM.
 */
export async function executePivotQuery<TRow = Record<string, unknown>>(
  engine: DuckDbQueryable,
  spec: PivotQuerySpec,
  columnWhitelists: ColumnWhitelist,
  allowedViews: ReadonlySet<string> | readonly string[],
  queryOptions?: DuckDbQueryOptions,
): Promise<{
  readonly allowed: boolean;
  readonly rows: readonly TRow[];
  readonly rowCount: number;
  readonly usesGroupingSets: boolean;
  readonly latencyMs: number;
}> {
  const compiled = compilePivotQuery(spec, columnWhitelists, allowedViews);
  if (!compiled.allowed) {
    return {
      allowed: false,
      rows: [],
      rowCount: 0,
      usesGroupingSets: compiled.usesGroupingSets,
      latencyMs: 0,
    };
  }
  const result = await engine.query<TRow>(compiled.sql, compiled.params, queryOptions);
  return {
    allowed: true,
    rows: result.rows,
    rowCount: result.rowCount,
    usesGroupingSets: compiled.usesGroupingSets,
    latencyMs: result.latencyMs,
  };
}

/**
 * Executes a compiled SQL Funnel query directly in DuckDB-WASM and computes
 * per-stage conversion ratios.
 */
export async function executeFunnelQuery(
  engine: DuckDbQueryable,
  spec: FunnelQuerySpec,
  columnWhitelists: ColumnWhitelist,
  allowedViews: ReadonlySet<string> | readonly string[],
  queryOptions?: DuckDbQueryOptions,
): Promise<FunnelExecutionResult> {
  const compiled = compileFunnelQuery(spec, columnWhitelists, allowedViews);
  if (!compiled.allowed) {
    return {
      allowed: false,
      stages: compiled.stageOrder.map((stageId) => ({
        stageId,
        count: 0,
        ...(spec.valueColumn ? { valueTotal: 0 } : {}),
        conversionFromPrev: 0,
        conversionFromFirst: 0,
      })),
      latencyMs: 0,
    };
  }

  const res = await engine.query<Record<string, unknown>>(
    compiled.sql,
    compiled.params,
    queryOptions,
  );

  const rawStages: Array<{ readonly stageId: string; readonly count: number; readonly valueTotal?: number }> = [];

  if (compiled.mode === 'stage_column') {
    const byId = new Map<string, { count: number; valueTotal?: number }>();
    for (const row of res.rows) {
      const stageId = row.stage_id == null ? '' : String(row.stage_id);
      const count = Number(row.stage_count ?? 0);
      const valueTotal = spec.valueColumn ? Number(row.stage_value ?? 0) : undefined;
      byId.set(stageId, {
        count: Number.isFinite(count) ? count : 0,
        ...(valueTotal !== undefined ? { valueTotal: Number.isFinite(valueTotal) ? valueTotal : 0 } : {}),
      });
    }
    const orderedIds =
      compiled.stageOrder.length > 0 ? compiled.stageOrder : Array.from(byId.keys());
    for (const stageId of orderedIds) {
      const found = byId.get(stageId);
      rawStages.push({
        stageId,
        count: found?.count ?? 0,
        ...(spec.valueColumn ? { valueTotal: found?.valueTotal ?? 0 } : {}),
      });
    }
  } else {
    const row = res.rows[0] ?? {};
    for (let idx = 0; idx < compiled.stageOrder.length; idx += 1) {
      const stageId = compiled.stageOrder[idx]!;
      const count = Number(row[`stage_${idx}_count`] ?? 0);
      const valueTotal = spec.valueColumn ? Number(row[`stage_${idx}_value`] ?? 0) : undefined;
      rawStages.push({
        stageId,
        count: Number.isFinite(count) ? count : 0,
        ...(valueTotal !== undefined ? { valueTotal: Number.isFinite(valueTotal) ? valueTotal : 0 } : {}),
      });
    }
  }

  const firstCount = rawStages[0]?.count ?? 0;
  const stages: FunnelStageResult[] = rawStages.map((entry, idx) => {
    const prevCount = idx === 0 ? entry.count : (rawStages[idx - 1]?.count ?? 0);
    const conversionFromPrev =
      idx === 0
        ? entry.count > 0
          ? 1
          : 0
        : prevCount > 0
          ? entry.count / prevCount
          : 0;
    const conversionFromFirst =
      idx === 0
        ? entry.count > 0
          ? 1
          : 0
        : firstCount > 0
          ? entry.count / firstCount
          : 0;
    return {
      stageId: entry.stageId,
      count: entry.count,
      ...(entry.valueTotal !== undefined ? { valueTotal: entry.valueTotal } : {}),
      conversionFromPrev,
      conversionFromFirst,
    };
  });

  return {
    allowed: true,
    stages,
    latencyMs: res.latencyMs,
  };
}
