import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  CompiledDuckDbWhere,
  ServerAnalyticsQueryExecutor,
  ServerAnalyticsQueryInput,
  ServerAnalyticsQueryOutput,
  SliceValueRemap,
} from '@local-bi/contracts';
import { AnalyticsEngineError } from './errors.ts';
import { normalizeDuckDbListParams } from './query-compiler.ts';
import {
  compileServerTempTableAnalyticsPlan,
  finalizeServerAnalyticsOutput,
} from './server/analytics-query-executor.ts';

export interface PruneParquetBufferInput {
  readonly bytes: Uint8Array;
  readonly compiledWhere: CompiledDuckDbWhere;
  readonly viewName?: string;
  readonly optionalColumns?: readonly string[];
  readonly allowedColumns?: readonly string[];
  readonly excludedColumns?: readonly string[];
  readonly valueRemaps?: readonly SliceValueRemap[];
  readonly signal?: AbortSignal;
}

export interface PruneParquetBufferResult {
  readonly bytes: Uint8Array;
  readonly rowCount: number;
}

export interface QueryParquetOrderBySpec {
  readonly column: string;
  readonly direction?: 'ASC' | 'DESC';
}

export interface QueryParquetRowsInput {
  readonly bytes: Uint8Array;
  readonly compiledWhere: CompiledDuckDbWhere;
  readonly limit: number;
  readonly offset: number;
  readonly orderBy?: readonly QueryParquetOrderBySpec[];
  readonly optionalColumns?: readonly string[];
  readonly allowedColumns?: readonly string[];
  readonly excludedColumns?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface QueryParquetRowsResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly totalCount: number;
}

export interface DuckDbNodeSlicePrunerOptions {
  readonly distDir?: string;
  readonly tempRootDir?: string;
}

export interface ServerSlicePruner {
  pruneParquetBuffer(input: PruneParquetBufferInput): Promise<PruneParquetBufferResult>;
  queryParquetRows(input: QueryParquetRowsInput): Promise<QueryParquetRowsResult>;
  inspectParquetColumns?(bytes: Uint8Array): Promise<readonly string[]>;
  executeAnalyticsQuery?(input: ServerAnalyticsQueryInput): Promise<ServerAnalyticsQueryOutput>;
}

interface BlockingArrowTableLike {
  readonly schema?: {
    readonly fields?: readonly { readonly name: string }[];
  };
  toArray(): readonly unknown[];
}

interface BlockingPreparedLike {
  query(...params: unknown[]): BlockingArrowTableLike;
  close(): void;
}

interface BlockingConnLike {
  query(sql: string): BlockingArrowTableLike;
  prepare(sql: string): BlockingPreparedLike;
  close(): void;
}

interface BlockingDbLike {
  instantiate(): Promise<void>;
  open(cfg: { query?: { castBigIntToDouble?: boolean } }): void;
  connect(): BlockingConnLike;
  registerFileBuffer(name: string, buf: Uint8Array): void;
  dropFile(name: string): void;
}

function escapeDuckDbSqlPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/'/g, "''");
}

interface DuckDbNodeBlockingModule {
  VoidLogger: new () => unknown;
  NODE_RUNTIME: unknown;
  createDuckDB(
    bundles: unknown,
    logger: unknown,
    runtime: unknown,
  ): Promise<BlockingDbLike>;
}

const sharedBlockingDbs = new Map<string, Promise<BlockingDbLike>>();
const mutexTails = new Map<string, Promise<void>>();
let opCounter = 0;

function resolveDbCacheKey(distDir?: string): string {
  const normalizedDistDir = distDir?.trim() ? path.resolve(distDir.trim()) : undefined;
  return normalizedDistDir ?? '__default__';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  const err = new Error(
    typeof signal.reason === 'string' && signal.reason.trim().length > 0
      ? signal.reason
      : 'Slice pruner operation aborted',
  );
  err.name = 'AbortError';
  throw err;
}

function withMutex<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = mutexTails.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  mutexTails.set(key, tail);
  void tail.finally(() => {
    if (mutexTails.get(key) === tail) {
      mutexTails.delete(key);
    }
  });
  return next;
}

function loadDuckDbBlockingModule(
  req: NodeRequire,
  blockingEntry: string,
): DuckDbNodeBlockingModule {
  const rawLoaded = req(blockingEntry) as
    | (DuckDbNodeBlockingModule & { readonly default?: DuckDbNodeBlockingModule })
    | undefined;
  const resolved =
    rawLoaded && typeof rawLoaded.createDuckDB === 'function'
      ? rawLoaded
      : rawLoaded?.default && typeof rawLoaded.default.createDuckDB === 'function'
        ? rawLoaded.default
        : null;
  if (!resolved) {
    throw new AnalyticsEngineError(
      'ENGINE_INIT_FAILED',
      `Failed to load DuckDB node-blocking module from ${blockingEntry}`,
    );
  }
  return resolved;
}

function evictSharedBlockingDb(
  cacheKey: string,
  failedPromise?: Promise<BlockingDbLike>,
): void {
  if (failedPromise === undefined || sharedBlockingDbs.get(cacheKey) === failedPromise) {
    sharedBlockingDbs.delete(cacheKey);
  }
}

function isFatalWasmRuntimeError(error: unknown): boolean {
  if (typeof WebAssembly !== 'undefined' && error instanceof WebAssembly.RuntimeError) {
    return true;
  }
  const msg = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /out of bounds memory access|wasm|unreachable/i.test(msg);
}

function getSharedBlockingDbEntry(distDir?: string): {
  readonly cacheKey: string;
  readonly dbPromise: Promise<BlockingDbLike>;
} {
  const normalizedDistDir = distDir?.trim() ? path.resolve(distDir.trim()) : undefined;
  const cacheKey = normalizedDistDir ?? '__default__';
  const existing = sharedBlockingDbs.get(cacheKey);
  if (existing) {
    return { cacheKey, dbPromise: existing };
  }

  const created = (async () => {
    const req = createRequire(import.meta.url);
    const blockingEntry = normalizedDistDir
      ? path.join(normalizedDistDir, 'duckdb-node-blocking.cjs')
      : req.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
    const duckdbDistDir = normalizedDistDir ?? path.dirname(blockingEntry);
    const duckdbNode = loadDuckDbBlockingModule(req, blockingEntry);

    const nodeBundles = {
      mvp: {
        mainModule: path.join(duckdbDistDir, 'duckdb-mvp.wasm'),
        mainWorker: path.join(duckdbDistDir, 'duckdb-node-mvp.worker.cjs'),
      },
      eh: {
        mainModule: path.join(duckdbDistDir, 'duckdb-eh.wasm'),
        mainWorker: path.join(duckdbDistDir, 'duckdb-node-eh.worker.cjs'),
      },
    };

    const db = await duckdbNode.createDuckDB(
      nodeBundles,
      new duckdbNode.VoidLogger(),
      duckdbNode.NODE_RUNTIME,
    );
    await db.instantiate();
    db.open({ query: { castBigIntToDouble: true } });
    // Direct spill files to os.tmpdir() so read-only serverless CWDs (e.g. /var/task) are never written.
    let initConn: BlockingConnLike | null = null;
    try {
      initConn = db.connect();
      initConn.query(`SET temp_directory='${escapeDuckDbSqlPath(tmpdir())}'`);
    } catch {
    } finally {
      try {
        initConn?.close();
      } catch {}
    }
    return db;
  })().catch((err) => {
    if (sharedBlockingDbs.get(cacheKey) === created) {
      sharedBlockingDbs.delete(cacheKey);
    }
    throw err;
  });

  sharedBlockingDbs.set(cacheKey, created);
  return { cacheKey, dbPromise: created };
}

function normalizeJsonValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    const asNum = Number(value);
    return Number.isSafeInteger(asNum) ? asNum : Number(value);
  }
  if (Array.isArray(value)) {
    return value.map(normalizeJsonValue);
  }
  return value;
}

function extractPlainRows(table: BlockingArrowTableLike): Record<string, unknown>[] {
  const columns = table.schema?.fields?.map((f) => f.name) ?? null;
  const rawRows = table.toArray();
  const out: Record<string, unknown>[] = [];

  for (const rawRow of rawRows) {
    const jsonRow =
      rawRow !== null &&
      typeof rawRow === 'object' &&
      'toJSON' in rawRow &&
      typeof (rawRow as { toJSON?: unknown }).toJSON === 'function'
        ? (rawRow as { toJSON: () => Record<string, unknown> }).toJSON()
        : (rawRow as Record<string, unknown>);

    const row: Record<string, unknown> = {};
    const keys = columns ?? Object.keys(jsonRow ?? {});
    for (const key of keys) {
      row[key] = normalizeJsonValue(jsonRow?.[key]);
    }
    out.push(row);
  }

  return out;
}

function readSingleNumericCount(table: BlockingArrowTableLike): number {
  const rows = extractPlainRows(table);
  if (rows.length === 0) {
    return 0;
  }
  const first = rows[0]!;
  const val = Object.values(first)[0];
  return typeof val === 'number' && Number.isFinite(val) ? val : Number(val ?? 0);
}

const SQL_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const DEFAULT_OPTIONAL_COLUMNS: readonly string[] = ['user_id'];
const SQL_KEYWORDS = new Set<string>([
  'ALL',
  'AND',
  'ANY',
  'ARRAY',
  'AS',
  'ASC',
  'BETWEEN',
  'BIGINT',
  'BLOB',
  'BOOLEAN',
  'BY',
  'CASE',
  'CAST',
  'CREATE',
  'DATE',
  'DECIMAL',
  'DELETE',
  'DESC',
  'DISTINCT',
  'DOUBLE',
  'DROP',
  'ELSE',
  'END',
  'ESCAPE',
  'EXCLUDE',
  'EXISTS',
  'FALSE',
  'FIRST',
  'FLOAT',
  'FROM',
  'GROUP',
  'HAVING',
  'ILIKE',
  'IN',
  'INSERT',
  'INT',
  'INTEGER',
  'IS',
  'JOIN',
  'LAST',
  'LIKE',
  'LIMIT',
  'LIST',
  'LIST_CONTAINS',
  'LIST_VALUE',
  'MAP',
  'NOT',
  'NULL',
  'NULLS',
  'NUMERIC',
  'OFFSET',
  'ON',
  'OR',
  'ORDER',
  'READ_PARQUET',
  'SELECT',
  'SET',
  'SMALLINT',
  'SOME',
  'STRUCT',
  'TABLE',
  'TEMP',
  'TEMPORARY',
  'THEN',
  'TIME',
  'TIMESTAMP',
  'TINYINT',
  'TO',
  'TRUE',
  'UNION',
  'UPDATE',
  'USING',
  'VALUES',
  'VARCHAR',
  'WHEN',
  'WHERE',
  'WITH',
]);

export function resolveAllowedOptionalColumns(optionalColumns: readonly string[] | undefined): string[] {
  if (optionalColumns === undefined) {
    return [...DEFAULT_OPTIONAL_COLUMNS];
  }
  if (!Array.isArray(optionalColumns)) {
    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      'optionalColumns must be an array of SQL column identifiers',
    );
  }
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const rawCol of optionalColumns) {
    if (typeof rawCol !== 'string' || !SQL_IDENTIFIER_PATTERN.test(rawCol)) {
      throw new AnalyticsEngineError(
        'INVALID_QUERY',
        `Unsafe optional column identifier "${String(rawCol)}"`,
      );
    }
    if (SQL_KEYWORDS.has(rawCol.toUpperCase())) {
      continue;
    }
    if (!seen.has(rawCol)) {
      seen.add(rawCol);
      resolved.push(rawCol);
    }
  }
  return resolved;
}

function extractUnquotedSqlIdentifiers(sql: string): Set<string> {
  const identifiers = new Set<string>();
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i]!;

    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '"') {
      let quoted = '';
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            quoted += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        quoted += sql[i]!;
        i += 1;
      }
      if (SQL_IDENTIFIER_PATTERN.test(quoted) && !SQL_KEYWORDS.has(quoted.toUpperCase())) {
        identifiers.add(quoted);
      }
      continue;
    }

    if (ch === '$' && i + 1 < sql.length && /[0-9]/.test(sql[i + 1]!)) {
      i += 1;
      while (i < sql.length && /[0-9]/.test(sql[i]!)) {
        i += 1;
      }
      continue;
    }

    if (/[a-zA-Z_]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[a-zA-Z0-9_]/.test(sql[end]!)) {
        end += 1;
      }
      const token = sql.slice(i, end);
      let lookahead = end;
      while (lookahead < sql.length && /\s/.test(sql[lookahead]!)) {
        lookahead += 1;
      }
      const isFunctionCall = sql[lookahead] === '(';
      if (!isFunctionCall && !SQL_KEYWORDS.has(token.toUpperCase())) {
        identifiers.add(token);
      }
      i = end;
      continue;
    }

    i += 1;
  }

  return identifiers;
}

function inspectParquetColumns(conn: BlockingConnLike, inFileName: string): Set<string> {
  const table = conn.query(`DESCRIBE SELECT * FROM read_parquet('${inFileName}')`);
  const rows = extractPlainRows(table);
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.column_name === 'string') {
      cols.add(row.column_name);
    }
  }
  return cols;
}

function hasNegationOrNullMatchContext(sql: string, col: string): boolean {
  const stripped = sql.replace(/'(?:''|[^'])*'/g, "''");
  const colToken = `(?:"${col}"|\\b${col}\\b)`;
  const colRegex = new RegExp(colToken);
  // Shimming a missing column as NULL is only fail-closed for positive equality/IN predicates.
  // Any IS NULL, NOT (...), NOT fn(...), inequality (!=, <>), IS [NOT] DISTINCT FROM,
  // COALESCE/IFNULL/NVL/NULLIF, or CASE referencing the missing column could turn a shimmed
  // NULL into TRUE (fail-open), so reject shimming in all of those contexts.
  const directUnsafePatterns = [
    new RegExp(`${colToken}\\s+IS\\s+NULL\\b`, 'i'),
    new RegExp(`${colToken}\\s+IS\\s+(?:NOT\\s+)?DISTINCT\\s+FROM\\b`, 'i'),
    new RegExp(`\\bIS\\s+(?:NOT\\s+)?DISTINCT\\s+FROM\\s+${colToken}`, 'i'),
    new RegExp(`${colToken}\\s*(?:!=|<>)`, 'i'),
    new RegExp(`(?:!=|<>)\\s*${colToken}`, 'i'),
    new RegExp(`${colToken}\\s+NOT\\s+(?:IN|LIKE|ILIKE|SIMILAR|BETWEEN)\\b`, 'i'),
    new RegExp(`\\bNOT\\s+${colToken}`, 'i'),
  ];
  if (directUnsafePatterns.some((pat) => pat.test(stripped))) {
    return true;
  }

  // Scan any balanced parenthesized expression preceded by NOT (including NOT fn(...)),
  // or by NULL-coalescing functions (COALESCE, IFNULL, NVL, NULLIF).
  const scopedParenRegex =
    /\b(?:NOT\s+(?:[A-Za-z_][A-Za-z0-9_]*\s*)*|(?:COALESCE|IFNULL|NVL|NULLIF)\s*)\(/gi;
  let match: RegExpExecArray | null;
  while ((match = scopedParenRegex.exec(stripped)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    while (i < stripped.length && depth > 0) {
      const ch = stripped[i];
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
      i += 1;
    }
    const inner = stripped.slice(start, depth === 0 ? i - 1 : stripped.length);
    if (colRegex.test(inner)) {
      return true;
    }
  }

  // Scan balanced CASE ... END blocks so CASE expressions referencing the missing column cannot
  // evaluate to TRUE on NULL.
  const caseTokenRegex = /\b(?:CASE|END)\b/gi;
  let caseDepth = 0;
  let caseStart = -1;
  while ((match = caseTokenRegex.exec(stripped)) !== null) {
    const kw = match[0].toUpperCase();
    if (kw === 'CASE') {
      if (caseDepth === 0) {
        caseStart = match.index;
      }
      caseDepth += 1;
    } else if (caseDepth > 0) {
      caseDepth -= 1;
      if (caseDepth === 0 && caseStart >= 0) {
        const block = stripped.slice(caseStart, match.index + match[0].length);
        if (colRegex.test(block)) {
          return true;
        }
        caseStart = -1;
      }
    }
  }
  if (caseDepth > 0 && caseStart >= 0) {
    const trailingBlock = stripped.slice(caseStart);
    if (colRegex.test(trailingBlock)) {
      return true;
    }
  }

  return false;
}

function resolveAllowedProjectionColumns(
  allowedColumns: readonly string[] | undefined,
  excludedColumns: readonly string[] | undefined,
  existingCols: ReadonlySet<string>,
): readonly string[] | null {
  const hasAllowed = allowedColumns !== undefined;
  const hasExcluded = excludedColumns !== undefined && excludedColumns.length > 0;
  if (!hasAllowed && !hasExcluded) {
    return null;
  }
  if (hasAllowed && !Array.isArray(allowedColumns)) {
    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      'allowedColumns must be an array of SQL column identifiers',
    );
  }
  if (hasExcluded && !Array.isArray(excludedColumns)) {
    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      'excludedColumns must be an array of SQL column identifiers',
    );
  }

  const existingByLower = new Map<string, string>();
  for (const col of existingCols) {
    if (SQL_IDENTIFIER_PATTERN.test(col)) {
      const lower = col.toLowerCase();
      if (!existingByLower.has(lower)) {
        existingByLower.set(lower, col);
      }
    }
  }

  const excludedLower = new Set<string>();
  if (hasExcluded) {
    for (const rawCol of excludedColumns!) {
      if (typeof rawCol === 'string' && rawCol.trim()) {
        excludedLower.add(rawCol.trim().toLowerCase());
      }
    }
  }

  if (hasAllowed) {
    const seen = new Set<string>();
    const resolved: string[] = [];
    for (const rawCol of allowedColumns!) {
      if (typeof rawCol !== 'string') {
        continue;
      }
      const trimmed = rawCol.trim();
      if (!trimmed || !SQL_IDENTIFIER_PATTERN.test(trimmed)) {
        continue;
      }
      const lower = trimmed.toLowerCase();
      if (excludedLower.has(lower)) {
        continue;
      }
      const actualCol = existingByLower.get(lower);
      if (actualCol && !seen.has(actualCol)) {
        seen.add(actualCol);
        resolved.push(actualCol);
      }
    }
    return resolved;
  }

  const resolved: string[] = [];
  for (const col of existingCols) {
    if (!SQL_IDENTIFIER_PATTERN.test(col)) {
      continue;
    }
    if (!excludedLower.has(col.toLowerCase())) {
      resolved.push(col);
    }
  }
  return resolved;
}

export function buildFilteredTableStatementFromColumns(input: {
  readonly existingCols: ReadonlySet<string>;
  readonly inFileName: string;
  readonly tempTableName: string;
  readonly compiledWhere: CompiledDuckDbWhere;
  readonly allowedOptionalColumns: readonly string[];
  readonly allowedColumns?: readonly string[];
  readonly excludedColumns?: readonly string[];
  readonly valueRemaps?: readonly SliceValueRemap[];
}): {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly existingCols: ReadonlySet<string>;
  readonly projectedCols: ReadonlySet<string>;
} {
  const {
    existingCols,
    inFileName,
    tempTableName,
    compiledWhere,
    allowedOptionalColumns,
    allowedColumns,
    excludedColumns,
    valueRemaps,
  } = input;
  const effectiveWhere: CompiledDuckDbWhere = compiledWhere.allowed
    ? compiledWhere
    : { allowed: false, sql: '1 = 0', params: [] };

  const projectedList = resolveAllowedProjectionColumns(
    allowedColumns,
    excludedColumns,
    existingCols,
  );
  if (projectedList !== null && projectedList.length === 0) {
    return {
      sql: `CREATE TEMP TABLE ${tempTableName} AS SELECT CAST(NULL AS VARCHAR) AS _denied WHERE 1 = 0`,
      params: [],
      existingCols,
      projectedCols: new Set<string>(),
    };
  }

  const referencedIds = extractUnquotedSqlIdentifiers(effectiveWhere.sql);
  const missingShimCols = allowedOptionalColumns.filter(
    (col) => !existingCols.has(col) && referencedIds.has(col),
  );
  for (const col of missingShimCols) {
    if (hasNegationOrNullMatchContext(effectiveWhere.sql, col)) {
      throw new AnalyticsEngineError(
        'INVALID_QUERY',
        `Cannot NULL-shim missing optional column "${col}" under negation or IS NULL predicate`,
      );
    }
  }

  const fromExpr =
    missingShimCols.length > 0
      ? `(SELECT *, ${missingShimCols.map((col) => `CAST(NULL AS VARCHAR) AS "${col}"`).join(', ')} FROM read_parquet('${inFileName}')) AS _src`
      : `read_parquet('${inFileName}')`;

  const activeRemaps = (valueRemaps ?? []).filter(
    (r) =>
      SQL_IDENTIFIER_PATTERN.test(r.column) &&
      existingCols.has(r.column) &&
      Array.isArray(r.matchValues) &&
      r.matchValues.length > 0,
  );

  const normalized = normalizeDuckDbListParams(effectiveWhere.sql, effectiveWhere.params);

  if (activeRemaps.length === 0) {
    const selectExpr =
      projectedList !== null
        ? projectedList.map((col) => `"${col}"`).join(', ')
        : missingShimCols.length > 0
          ? `* EXCLUDE (${missingShimCols.map((col) => `"${col}"`).join(', ')})`
          : '*';
    return {
      sql: `CREATE TEMP TABLE ${tempTableName} AS SELECT ${selectExpr} FROM ${fromExpr} WHERE ${normalized.sql}`,
      params: normalized.params,
      existingCols,
      projectedCols: projectedList !== null ? new Set(projectedList) : existingCols,
    };
  }

  const outCols =
    projectedList !== null
      ? [...projectedList]
      : Array.from(existingCols).filter((c) => SQL_IDENTIFIER_PATTERN.test(c));
  const remapByCol = new Map<string, SliceValueRemap>();
  const sumColMap = new Map<string, { castType?: 'DOUBLE' | 'BIGINT'; roundDecimals?: number }>();
  for (const remap of activeRemaps) {
    remapByCol.set(remap.column, remap);
    for (const sc of remap.sumColumns ?? []) {
      if (SQL_IDENTIFIER_PATTERN.test(sc.column) && outCols.includes(sc.column)) {
        sumColMap.set(sc.column, {
          ...(sc.castType ? { castType: sc.castType } : {}),
          ...(typeof sc.roundDecimals === 'number' ? { roundDecimals: sc.roundDecimals } : {}),
        });
      }
    }
  }

  const allParams: unknown[] = [...normalized.params];
  const nextParam = (val: unknown): string => {
    allParams.push(val);
    return `$${allParams.length}`;
  };

  const innerSelectParts = outCols.map((col) => {
    const remap = remapByCol.get(col);
    if (!remap) {
      return `"${col}"`;
    }
    const placeholders = remap.matchValues.map((v) => nextParam(v)).join(', ');
    const replPh = nextParam(remap.replacement);
    return `CASE WHEN "${col}" IN (${placeholders}) THEN ${replPh} ELSE "${col}" END AS "${col}"`;
  });

  const baseSelectSql = `SELECT ${innerSelectParts.join(', ')} FROM ${fromExpr} WHERE ${normalized.sql}`;
  if (sumColMap.size === 0) {
    return {
      sql: `CREATE TEMP TABLE ${tempTableName} AS ${baseSelectSql}`,
      params: allParams,
      existingCols,
      projectedCols: new Set(outCols),
    };
  }

  const groupCols = outCols.filter((c) => !sumColMap.has(c));
  const aggSelectParts = outCols.map((col) => {
    const sc = sumColMap.get(col);
    if (!sc) {
      return `"${col}"`;
    }
    const sumExpr =
      typeof sc.roundDecimals === 'number'
        ? `ROUND(SUM("${col}"), ${Math.max(0, Math.min(6, Math.trunc(sc.roundDecimals)))})`
        : `SUM("${col}")`;
    const castSuffix = sc.castType === 'BIGINT' ? '::BIGINT' : '::DOUBLE';
    return `${sumExpr}${castSuffix} AS "${col}"`;
  });
  const groupByClause =
    groupCols.length > 0 ? ` GROUP BY ${groupCols.map((c) => `"${c}"`).join(', ')}` : '';
  return {
    sql: `CREATE TEMP TABLE ${tempTableName} AS SELECT ${aggSelectParts.join(', ')} FROM (${baseSelectSql}) AS _remapped${groupByClause}`,
    params: allParams,
    existingCols,
    projectedCols: new Set(outCols),
  };
}

function buildFilteredTableStatement(input: {
  readonly conn: BlockingConnLike;
  readonly inFileName: string;
  readonly tempTableName: string;
  readonly compiledWhere: CompiledDuckDbWhere;
  readonly allowedOptionalColumns: readonly string[];
  readonly allowedColumns?: readonly string[];
  readonly excludedColumns?: readonly string[];
  readonly valueRemaps?: readonly SliceValueRemap[];
}): {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly existingCols: ReadonlySet<string>;
  readonly projectedCols: ReadonlySet<string>;
} {
  const existingCols = inspectParquetColumns(input.conn, input.inFileName);
  return buildFilteredTableStatementFromColumns({
    existingCols,
    inFileName: input.inFileName,
    tempTableName: input.tempTableName,
    compiledWhere: input.compiledWhere,
    allowedOptionalColumns: input.allowedOptionalColumns,
    ...(input.allowedColumns !== undefined ? { allowedColumns: input.allowedColumns } : {}),
    ...(input.excludedColumns !== undefined ? { excludedColumns: input.excludedColumns } : {}),
    ...(input.valueRemaps !== undefined ? { valueRemaps: input.valueRemaps } : {}),
  });
}

export function buildOrderBySqlForProjectedCols(
  projectedCols: ReadonlySet<string>,
  orderBy?: readonly QueryParquetOrderBySpec[],
): string {
  let orderBySql =
    projectedCols.has('biz_date') && projectedCols.has('source_id')
      ? 'ORDER BY biz_date DESC NULLS LAST, source_id ASC NULLS LAST'
      : 'ORDER BY ALL';
  if (orderBy && orderBy.length > 0) {
    const safeOrderTerms: string[] = [];
    const seenCols = new Set<string>();
    for (const entry of orderBy) {
      if (
        typeof entry.column !== 'string' ||
        !SQL_IDENTIFIER_PATTERN.test(entry.column) ||
        !projectedCols.has(entry.column)
      ) {
        throw new AnalyticsEngineError(
          'INVALID_QUERY',
          `Unsafe or unavailable ORDER BY column "${String(entry.column)}"`,
        );
      }
      const dir =
        entry.direction === undefined ? 'ASC' : String(entry.direction).toUpperCase();
      if (dir !== 'ASC' && dir !== 'DESC') {
        throw new AnalyticsEngineError(
          'INVALID_QUERY',
          `Invalid ORDER BY direction "${String(entry.direction)}"`,
        );
      }
      if (!seenCols.has(entry.column)) {
        seenCols.add(entry.column);
        safeOrderTerms.push(`"${entry.column}" ${dir} NULLS LAST`);
      }
    }
    if (safeOrderTerms.length > 0) {
      for (const col of projectedCols) {
        if (SQL_IDENTIFIER_PATTERN.test(col) && !seenCols.has(col)) {
          seenCols.add(col);
          safeOrderTerms.push(`"${col}" ASC NULLS LAST`);
        }
      }
      orderBySql = `ORDER BY ${safeOrderTerms.join(', ')}`;
    }
  }
  return orderBySql;
}

function toSafeUint8Array(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new AnalyticsEngineError('INVALID_QUERY', 'Parquet buffer must be a non-empty Uint8Array');
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function execCreateTempTable(
  conn: BlockingConnLike,
  sql: string,
  params: readonly unknown[],
): void {
  if (params.length === 0) {
    conn.query(sql);
    return;
  }
  const stmt = conn.prepare(sql);
  try {
    stmt.query(...params);
  } finally {
    stmt.close();
  }
}

export function createDuckDbNodeSlicePruner(
  options?: DuckDbNodeSlicePrunerOptions,
): ServerSlicePruner & ServerAnalyticsQueryExecutor {
  const distDir = options?.distDir;
  const dbCacheKey = resolveDbCacheKey(distDir);
  const resolvedTempRoot = options?.tempRootDir?.trim()
    ? path.resolve(options.tempRootDir.trim())
    : undefined;
  return {
    async pruneParquetBuffer(input: PruneParquetBufferInput): Promise<PruneParquetBufferResult> {
      throwIfAborted(input.signal);
      const safeBytes = toSafeUint8Array(input.bytes);
      const allowedOptionalColumns = resolveAllowedOptionalColumns(input.optionalColumns);
      return withMutex(dbCacheKey, async () => {
        throwIfAborted(input.signal);
        const { cacheKey, dbPromise } = getSharedBlockingDbEntry(distDir);
        const db = await dbPromise;
        throwIfAborted(input.signal);

        const opId = `${++opCounter}_${randomUUID().replace(/-/g, '')}`;
        const inFileName = `prune_in_${opId}.parquet`;
        const tempTableName = `tmp_prune_${opId}`;

        let registeredInFile = false;
        let conn: BlockingConnLike | null = null;
        let tempTableCreated = false;
        let opTempDir: string | null = null;
        let duckDbOutFilePath: string | null = null;

        try {
          db.registerFileBuffer(inFileName, safeBytes);
          registeredInFile = true;
          conn = db.connect();

          const effectiveWhere: CompiledDuckDbWhere = input.compiledWhere.allowed
            ? input.compiledWhere
            : { allowed: false, sql: '1 = 0', params: [] };

          if (
            effectiveWhere.sql.trim() === '1 = 1' &&
            effectiveWhere.params.length === 0 &&
            input.allowedColumns === undefined &&
            (input.excludedColumns === undefined || input.excludedColumns.length === 0) &&
            (input.valueRemaps === undefined || input.valueRemaps.length === 0)
          ) {
            const countTable = conn.query(
              `SELECT COUNT(*)::DOUBLE AS row_count FROM read_parquet('${inFileName}')`,
            );
            throwIfAborted(input.signal);
            const rowCount = readSingleNumericCount(countTable);
            return { bytes: new Uint8Array(safeBytes), rowCount };
          }

          const { sql, params } = buildFilteredTableStatement({
            conn,
            inFileName,
            tempTableName,
            compiledWhere: effectiveWhere,
            allowedOptionalColumns,
            ...(input.allowedColumns !== undefined ? { allowedColumns: input.allowedColumns } : {}),
            ...(input.excludedColumns !== undefined
              ? { excludedColumns: input.excludedColumns }
              : {}),
            ...(input.valueRemaps !== undefined && input.valueRemaps.length > 0
              ? { valueRemaps: input.valueRemaps }
              : {}),
          });
          throwIfAborted(input.signal);
          execCreateTempTable(conn, sql, params);
          tempTableCreated = true;

          const countTable = conn.query(`SELECT COUNT(*)::DOUBLE AS row_count FROM ${tempTableName}`);
          const rowCount = readSingleNumericCount(countTable);
          throwIfAborted(input.signal);

          const tempBase = resolvedTempRoot ?? tmpdir();
          opTempDir = mkdtempSync(path.join(tempBase, 'slice-prune-'));
          const outFilePath = path.join(opTempDir, `prune_out_${opId}.parquet`);
          duckDbOutFilePath = outFilePath.replace(/\\/g, '/');
          const escapedOutFilePath = escapeDuckDbSqlPath(outFilePath);

          conn.query(`COPY ${tempTableName} TO '${escapedOutFilePath}' (FORMAT PARQUET)`);
          throwIfAborted(input.signal);
          const outBytes = new Uint8Array(readFileSync(outFilePath));
          return { bytes: outBytes, rowCount };
        } catch (error) {
          if (isFatalWasmRuntimeError(error)) {
            evictSharedBlockingDb(cacheKey, dbPromise);
          }
          throw error;
        } finally {
          if (conn !== null) {
            if (tempTableCreated) {
              try {
                conn.query(`DROP TABLE IF EXISTS ${tempTableName}`);
              } catch {}
            }
            try {
              conn.close();
            } catch {}
          }
          if (registeredInFile) {
            try {
              db.dropFile(inFileName);
            } catch {}
          }
          if (duckDbOutFilePath !== null) {
            try {
              db.dropFile(duckDbOutFilePath);
            } catch {}
          }
          if (opTempDir !== null) {
            try {
              rmSync(opTempDir, { recursive: true, force: true });
            } catch {}
          }
        }
      });
    },

    async queryParquetRows(input: QueryParquetRowsInput): Promise<QueryParquetRowsResult> {
      throwIfAborted(input.signal);
      const safeBytes = toSafeUint8Array(input.bytes);
      const allowedOptionalColumns = resolveAllowedOptionalColumns(input.optionalColumns);
      const limit = Number.isInteger(input.limit) && input.limit > 0 ? input.limit : 1;
      const offset = Number.isInteger(input.offset) && input.offset >= 0 ? input.offset : 0;

      if (!input.compiledWhere.allowed || input.compiledWhere.sql.trim() === '1 = 0') {
        return { rows: [], totalCount: 0 };
      }

      return withMutex(dbCacheKey, async () => {
        throwIfAborted(input.signal);
        const { cacheKey, dbPromise } = getSharedBlockingDbEntry(distDir);
        const db = await dbPromise;
        throwIfAborted(input.signal);

        const opId = `${++opCounter}_${randomUUID().replace(/-/g, '')}`;
        const inFileName = `query_in_${opId}.parquet`;
        const tempTableName = `tmp_query_${opId}`;

        let registeredInFile = false;
        let conn: BlockingConnLike | null = null;
        let tempTableCreated = false;

        try {
          db.registerFileBuffer(inFileName, safeBytes);
          registeredInFile = true;
          conn = db.connect();

          const { sql, params, projectedCols } = buildFilteredTableStatement({
            conn,
            inFileName,
            tempTableName,
            compiledWhere: input.compiledWhere,
            allowedOptionalColumns,
            ...(input.allowedColumns !== undefined ? { allowedColumns: input.allowedColumns } : {}),
            ...(input.excludedColumns !== undefined
              ? { excludedColumns: input.excludedColumns }
              : {}),
          });
          throwIfAborted(input.signal);
          execCreateTempTable(conn, sql, params);
          tempTableCreated = true;

          const countTable = conn.query(
            `SELECT COUNT(*)::DOUBLE AS total_count FROM ${tempTableName}`,
          );
          const totalCount = readSingleNumericCount(countTable);

          const orderBySql = buildOrderBySqlForProjectedCols(projectedCols, input.orderBy);
          const rowsTable = conn.query(
            `SELECT * FROM ${tempTableName} ${orderBySql} LIMIT ${limit} OFFSET ${offset}`,
          );
          throwIfAborted(input.signal);
          const rows = extractPlainRows(rowsTable);
          return { rows, totalCount };
        } catch (error) {
          if (isFatalWasmRuntimeError(error)) {
            evictSharedBlockingDb(cacheKey, dbPromise);
          }
          throw error;
        } finally {
          if (conn !== null) {
            if (tempTableCreated) {
              try {
                conn.query(`DROP TABLE IF EXISTS ${tempTableName}`);
              } catch {}
            }
            try {
              conn.close();
            } catch {}
          }
          if (registeredInFile) {
            try {
              db.dropFile(inFileName);
            } catch {}
          }
        }
      });
    },

    async executeAnalyticsQuery(
      input: ServerAnalyticsQueryInput,
    ): Promise<ServerAnalyticsQueryOutput> {
      throwIfAborted(input.signal);
      const startMs = performance.now();
      const safeBytes = toSafeUint8Array(input.bytes);
      const allowedOptionalColumns = resolveAllowedOptionalColumns(input.optionalColumns);

      if (!input.compiledWhere.allowed || input.compiledWhere.sql.trim() === '1 = 0') {
        return {
          rows: [],
          total: 0,
          columns: [],
          nextCursor: null,
          truncated: false,
          latencyMs: Math.max(0, performance.now() - startMs),
        };
      }

      return withMutex(dbCacheKey, async () => {
        throwIfAborted(input.signal);
        const { cacheKey, dbPromise } = getSharedBlockingDbEntry(distDir);
        const db = await dbPromise;
        throwIfAborted(input.signal);

        const opId = `${++opCounter}_${randomUUID().replace(/-/g, '')}`;
        const inFileName = `analytics_in_${opId}.parquet`;
        const tempTableName = `tmp_analytics_${opId}`;

        let registeredInFile = false;
        let conn: BlockingConnLike | null = null;
        let tempTableCreated = false;

        const runStatement = (
          activeConn: BlockingConnLike,
          sql: string,
          params: readonly unknown[],
        ): BlockingArrowTableLike => {
          if (params.length === 0) {
            return activeConn.query(sql);
          }
          const stmt = activeConn.prepare(sql);
          try {
            return stmt.query(...params);
          } finally {
            stmt.close();
          }
        };

        try {
          db.registerFileBuffer(inFileName, safeBytes);
          registeredInFile = true;
          conn = db.connect();

          const { sql, params, projectedCols } = buildFilteredTableStatement({
            conn,
            inFileName,
            tempTableName,
            compiledWhere: input.compiledWhere,
            allowedOptionalColumns,
            ...(input.allowedColumns !== undefined ? { allowedColumns: input.allowedColumns } : {}),
            ...(input.excludedColumns !== undefined
              ? { excludedColumns: input.excludedColumns }
              : {}),
          });
          throwIfAborted(input.signal);
          if (projectedCols.size === 0) {
            return {
              rows: [],
              total: 0,
              columns: [],
              nextCursor: null,
              truncated: false,
              latencyMs: Math.max(0, performance.now() - startMs),
            };
          }

          execCreateTempTable(conn, sql, params);
          tempTableCreated = true;

          const plan = compileServerTempTableAnalyticsPlan({
            tempTableName,
            spec: input.spec,
            projectedColumns: projectedCols,
          });

          if (!plan.allowed) {
            return {
              rows: [],
              total: 0,
              columns: [],
              nextCursor: null,
              truncated: false,
              latencyMs: Math.max(0, performance.now() - startMs),
            };
          }

          let totalCount = 0;
          if (plan.countSql) {
            const countTable = runStatement(conn, plan.countSql, plan.countParams ?? []);
            totalCount = readSingleNumericCount(countTable);
          }
          throwIfAborted(input.signal);

          const dataTable = runStatement(conn, plan.dataSql, plan.dataParams);
          throwIfAborted(input.signal);
          const rows = extractPlainRows(dataTable);
          const columns =
            dataTable.schema?.fields?.map((f) => f.name) ??
            (rows[0] ? Object.keys(rows[0]) : []);

          return finalizeServerAnalyticsOutput({
            plan,
            rows,
            columns,
            totalCount,
            startMs,
          });
        } catch (error) {
          if (isFatalWasmRuntimeError(error)) {
            evictSharedBlockingDb(cacheKey, dbPromise);
          }
          throw error;
        } finally {
          if (conn !== null) {
            if (tempTableCreated) {
              try {
                conn.query(`DROP TABLE IF EXISTS ${tempTableName}`);
              } catch {}
            }
            try {
              conn.close();
            } catch {}
          }
          if (registeredInFile) {
            try {
              db.dropFile(inFileName);
            } catch {}
          }
        }
      });
    },

    async inspectParquetColumns(bytes: Uint8Array): Promise<readonly string[]> {
      const safeBytes = toSafeUint8Array(bytes);
      return withMutex(dbCacheKey, async () => {
        const { cacheKey, dbPromise } = getSharedBlockingDbEntry(distDir);
        const db = await dbPromise;
        const opId = `${++opCounter}_${randomUUID().replace(/-/g, '')}`;
        const inFileName = `inspect_in_${opId}.parquet`;
        let registeredInFile = false;
        let conn: BlockingConnLike | null = null;
        try {
          db.registerFileBuffer(inFileName, safeBytes);
          registeredInFile = true;
          conn = db.connect();
          return Array.from(inspectParquetColumns(conn, inFileName));
        } catch (error) {
          if (isFatalWasmRuntimeError(error)) {
            evictSharedBlockingDb(cacheKey, dbPromise);
          }
          throw error;
        } finally {
          if (conn !== null) {
            try {
              conn.close();
            } catch {}
          }
          if (registeredInFile) {
            try {
              db.dropFile(inFileName);
            } catch {}
          }
        }
      });
    },
  };
}
