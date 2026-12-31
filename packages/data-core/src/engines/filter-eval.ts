import type {
  DataAggregationSpec,
  DataDateRangeSpec,
  DataFilterNode,
  DataFunnelResultStage,
  DataFunnelSpec,
  DataPivotSpec,
  DataQuerySpec,
  DataSortSpec,
  DataTimeBucketGranularity,
} from '@local-bi/contracts';
import { AnalyticsEngineError } from '../errors.ts';

const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/;
const MAX_FILTER_DEPTH = 32;
const MAX_FILTER_NODES = 256;

export function encodeCursorOffset(offset: number): string {
  const safeOffset = Math.max(0, Math.floor(offset));
  const payload = JSON.stringify({ o: safeOffset });
  const bytes = new TextEncoder().encode(payload);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const base64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return `v1_${base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

export function decodeCursorOffset(cursor: string): number {
  if (typeof cursor !== 'string' || !cursor.startsWith('v1_')) {
    throw new AnalyticsEngineError('INVALID_QUERY', `Invalid pagination cursor "${String(cursor)}"`);
  }
  const body = cursor.slice(3).replace(/-/g, '+').replace(/_/g, '/');
  const padded = body.padEnd(body.length + ((4 - (body.length % 4)) % 4), '=');
  let decodedStr: string;
  try {
    if (typeof atob === 'function') {
      const bin = atob(padded);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
      decodedStr = new TextDecoder().decode(bytes);
    } else {
      decodedStr = Buffer.from(padded, 'base64').toString('utf8');
    }
    const parsed = JSON.parse(decodedStr) as { readonly o?: unknown };
    if (typeof parsed.o !== 'number' || !Number.isInteger(parsed.o) || parsed.o < 0) {
      throw new Error('Invalid offset');
    }
    return parsed.o;
  } catch {
    throw new AnalyticsEngineError('INVALID_QUERY', `Malformed pagination cursor "${cursor}"`);
  }
}

export function tokenizeSearchText(text: string): string[] {
  const lowered = text.toLowerCase();
  const tokens = new Set<string>();

  // Latin / numeric / underscore words
  const wordMatches = lowered.match(/[a-z0-9_-]+/g);
  if (wordMatches) {
    for (const w of wordMatches) {
      if (w.length > 0) {
        tokens.add(w);
      }
    }
  }

  // CJK characters & bigrams for instant Chinese/Japanese/Korean matching
  const cjkRuns = lowered.match(/[\u4e00-\u9fff\u3400-\u4dbf]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length; i += 1) {
        tokens.add(run[i]!);
        if (i + 1 < run.length) {
          tokens.add(run.slice(i, i + 2));
        }
      }
    }
  }

  return Array.from(tokens);
}

/**
 * Lightweight zero-dependency inverted token index for sub-millisecond local search
 * in `InteractiveDataEngine` (supporting prefix matching for Latin tokens and
 * unigram/bigram matching for CJK).
 */
export class InvertedTokenIndex {
  private readonly tokenToIds = new Map<string, Set<string>>();
  private readonly idToTokens = new Map<string, readonly string[]>();

  clear(): void {
    this.tokenToIds.clear();
    this.idToTokens.clear();
  }

  size(): number {
    return this.idToTokens.size;
  }

  indexRecord(id: string, record: Readonly<Record<string, unknown>>, fields?: readonly string[]): void {
    this.removeRecord(id);
    const keys = fields && fields.length > 0 ? fields : Object.keys(record);
    const parts: string[] = [];
    for (const key of keys) {
      const val = record[key];
      if (val === null || val === undefined) continue;
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        parts.push(String(val));
      } else if (Array.isArray(val)) {
        for (const item of val) {
          if (item !== null && item !== undefined) {
            parts.push(String(item));
          }
        }
      }
    }
    const tokens = tokenizeSearchText(parts.join(' '));
    this.idToTokens.set(id, tokens);
    for (const token of tokens) {
      let bucket = this.tokenToIds.get(token);
      if (!bucket) {
        bucket = new Set<string>();
        this.tokenToIds.set(token, bucket);
      }
      bucket.add(id);
    }
  }

  removeRecord(id: string): void {
    const existing = this.idToTokens.get(id);
    if (!existing) return;
    for (const token of existing) {
      const bucket = this.tokenToIds.get(token);
      if (bucket) {
        bucket.delete(id);
        if (bucket.size === 0) {
          this.tokenToIds.delete(token);
        }
      }
    }
    this.idToTokens.delete(id);
  }

  /**
   * Returns candidate record IDs matching every whitespace-separated positive term
   * (via exact or prefix match on indexed tokens), excluding any `-negated` terms.
   * Returns `null` when query has no positive terms.
   */
  searchCandidates(rawQuery: string): {
    readonly includeIds: ReadonlySet<string> | null;
    readonly excludeIds: ReadonlySet<string>;
  } {
    const parts = rawQuery
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    if (parts.length === 0) {
      return { includeIds: null, excludeIds: new Set() };
    }

    let includeIds: Set<string> | null = null;
    const excludeIds = new Set<string>();

    const lookupTerm = (term: string): Set<string> => {
      const tokens = tokenizeSearchText(term);
      if (tokens.length === 0) {
        return new Set();
      }
      let termResult: Set<string> | null = null;
      for (const tok of tokens) {
        const matched = new Set<string>();
        const exact = this.tokenToIds.get(tok);
        if (exact) {
          for (const id of exact) matched.add(id);
        }
        // Prefix scan for ASCII/alphanumeric terms
        if (/^[a-z0-9_-]+$/.test(tok)) {
          for (const [indexedTok, ids] of this.tokenToIds.entries()) {
            if (indexedTok !== tok && indexedTok.startsWith(tok)) {
              for (const id of ids) matched.add(id);
            }
          }
        }
        if (termResult === null) {
          termResult = matched;
        } else {
          for (const id of Array.from(termResult)) {
            if (!matched.has(id)) {
              termResult.delete(id);
            }
          }
        }
      }
      return termResult ?? new Set();
    };

    for (const part of parts) {
      const negated = part.startsWith('-') && part.length > 1;
      const cleanTerm = negated ? part.slice(1) : part;
      const matches = lookupTerm(cleanTerm);
      if (negated) {
        for (const id of matches) excludeIds.add(id);
      } else if (includeIds === null) {
        includeIds = matches;
      } else {
        for (const id of Array.from(includeIds)) {
          if (!matches.has(id)) {
            includeIds.delete(id);
          }
        }
      }
    }

    return { includeIds, excludeIds };
  }
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) return 0;
  if (aNull) return -1;
  if (bNull) return 1;

  if (typeof a === 'number' && typeof b === 'number') {
    return a - b;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return Number(a) - Number(b);
  }
  const aNum = typeof a === 'number' ? a : Number.NaN;
  const bNum = typeof b === 'number' ? b : Number.NaN;
  if (!Number.isNaN(aNum) && !Number.isNaN(bNum)) {
    return aNum - bNum;
  }
  return String(a).localeCompare(String(b));
}

function rowMatchesSearchText(
  row: Readonly<Record<string, unknown>>,
  rawQuery: string,
  fields?: readonly string[],
): boolean {
  const parts = rawQuery
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (parts.length === 0) return true;

  const targetKeys = fields && fields.length > 0 ? fields : Object.keys(row);
  let haystack = '';
  for (const key of targetKeys) {
    const v = row[key];
    if (v !== null && v !== undefined) {
      haystack += `${String(v).toLowerCase()} `;
    }
  }

  for (const part of parts) {
    const negated = part.startsWith('-') && part.length > 1;
    const term = (negated ? part.slice(1) : part).toLowerCase();
    const contains = haystack.includes(term);
    if (negated ? contains : !contains) {
      return false;
    }
  }
  return true;
}

export function evaluateDataFilterNode(
  row: Readonly<Record<string, unknown>>,
  node: DataFilterNode,
  state: { depth: number; visited: number } = { depth: 0, visited: 0 },
): boolean {
  if (state.depth > MAX_FILTER_DEPTH) {
    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      `Filter tree exceeds maximum nesting depth (${MAX_FILTER_DEPTH})`,
    );
  }
  state.visited += 1;
  if (state.visited > MAX_FILTER_NODES) {
    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      `Filter tree exceeds maximum node count (${MAX_FILTER_NODES})`,
    );
  }

  switch (node.kind) {
    case 'and': {
      for (const child of node.nodes) {
        if (!evaluateDataFilterNode(row, child, { depth: state.depth + 1, visited: state.visited })) {
          return false;
        }
      }
      return true;
    }
    case 'or': {
      if (node.nodes.length === 0) return false;
      for (const child of node.nodes) {
        if (evaluateDataFilterNode(row, child, { depth: state.depth + 1, visited: state.visited })) {
          return true;
        }
      }
      return false;
    }
    case 'not':
      return !evaluateDataFilterNode(row, node.node, {
        depth: state.depth + 1,
        visited: state.visited,
      });
    case 'search':
      return rowMatchesSearchText(row, node.query, node.fields);
    case 'predicate': {
      const actual = row[node.field];
      switch (node.op) {
        case 'is_null':
          return actual === null || actual === undefined;
        case 'is_not_null':
          return actual !== null && actual !== undefined;
        case 'eq':
          return actual !== null && actual !== undefined && compareValues(actual, node.value) === 0;
        case 'neq':
          return actual === null || actual === undefined || compareValues(actual, node.value) !== 0;
        case 'gt':
          return actual !== null && actual !== undefined && compareValues(actual, node.value) > 0;
        case 'gte':
          return actual !== null && actual !== undefined && compareValues(actual, node.value) >= 0;
        case 'lt':
          return actual !== null && actual !== undefined && compareValues(actual, node.value) < 0;
        case 'lte':
          return actual !== null && actual !== undefined && compareValues(actual, node.value) <= 0;
        case 'in': {
          const vals = node.values ?? (Array.isArray(node.value) ? node.value : []);
          if (actual === null || actual === undefined || vals.length === 0) return false;
          return vals.some((v) => compareValues(actual, v) === 0);
        }
        case 'not_in': {
          const vals = node.values ?? (Array.isArray(node.value) ? node.value : []);
          if (actual === null || actual === undefined) return true;
          return !vals.some((v) => compareValues(actual, v) === 0);
        }
        case 'contains':
          if (actual === null || actual === undefined || node.value === undefined) return false;
          return String(actual).toLowerCase().includes(String(node.value).toLowerCase());
        case 'starts_with':
          if (actual === null || actual === undefined || node.value === undefined) return false;
          return String(actual).toLowerCase().startsWith(String(node.value).toLowerCase());
        case 'ends_with':
          if (actual === null || actual === undefined || node.value === undefined) return false;
          return String(actual).toLowerCase().endsWith(String(node.value).toLowerCase());
        case 'between': {
          if (actual === null || actual === undefined || !node.range || node.range.length !== 2) {
            return false;
          }
          return (
            compareValues(actual, node.range[0]) >= 0 &&
            compareValues(actual, node.range[1]) <= 0
          );
        }
      }
    }
  }
}

export function computeTimeBucketValue(
  raw: unknown,
  granularity: DataTimeBucketGranularity,
): string | null {
  if (raw === null || raw === undefined) return null;
  const str = raw instanceof Date ? raw.toISOString() : String(raw).trim();
  if (!str) return null;

  const isoMatch = ISO_DATE_PREFIX_RE.exec(str);
  const dt = isoMatch
    ? new Date(str.includes('T') || str.includes(' ') ? str : `${isoMatch[0]}T00:00:00.000Z`)
    : new Date(str);
  if (Number.isNaN(dt.getTime())) {
    return null;
  }

  const y = dt.getUTCFullYear();
  const m = dt.getUTCMonth();
  const d = dt.getUTCDate();
  const h = dt.getUTCHours();

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad4 = (n: number) => String(n).padStart(4, '0');

  switch (granularity) {
    case 'hour':
      return `${pad4(y)}-${pad2(m + 1)}-${pad2(d)}T${pad2(h)}:00:00.000Z`;
    case 'day':
      return `${pad4(y)}-${pad2(m + 1)}-${pad2(d)}`;
    case 'week': {
      // ISO Monday-start week matching DuckDB DATE_TRUNC('week', ...)
      const dayOfWeek = dt.getUTCDay(); // 0=Sun..6=Sat
      const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
      const monday = new Date(Date.UTC(y, m, d + diffToMonday));
      return `${pad4(monday.getUTCFullYear())}-${pad2(monday.getUTCMonth() + 1)}-${pad2(monday.getUTCDate())}`;
    }
    case 'month':
      return `${pad4(y)}-${pad2(m + 1)}-01`;
    case 'quarter': {
      const qMonth = Math.floor(m / 3) * 3 + 1;
      return `${pad4(y)}-${pad2(qMonth)}-01`;
    }
    case 'year':
      return `${pad4(y)}-01-01`;
  }
}

function matchesDateRange(
  row: Readonly<Record<string, unknown>>,
  dateRange: DataDateRangeSpec | undefined,
): boolean {
  if (!dateRange) return true;
  const startDate = dateRange.startDate?.trim() || undefined;
  const endDate = dateRange.endDate?.trim() || undefined;
  if (!startDate && !endDate) return true;
  const raw = row[dateRange.field];
  if (raw === null || raw === undefined) return false;
  const str = raw instanceof Date ? raw.toISOString().slice(0, 10) : String(raw).trim().slice(0, 10);
  if (!ISO_DATE_PREFIX_RE.test(str)) return false;
  if (startDate && str < startDate) return false;
  if (endDate && str > endDate) return false;
  return true;
}

function computeAggregation(
  rows: readonly Readonly<Record<string, unknown>>[],
  agg: DataAggregationSpec,
): number | null {
  if (agg.fn === 'COUNT') {
    if (agg.field === '*') {
      return rows.length;
    }
    let count = 0;
    for (const row of rows) {
      const v = row[agg.field];
      if (v !== null && v !== undefined) count += 1;
    }
    return count;
  }

  if (agg.fn === 'COUNT_DISTINCT') {
    const distinct = new Set<string>();
    for (const row of rows) {
      const v = row[agg.field];
      if (v !== null && v !== undefined) {
        distinct.add(`${typeof v}:${String(v)}`);
      }
    }
    return distinct.size;
  }

  const nums: number[] = [];
  for (const row of rows) {
    const v = row[agg.field];
    if (v === null || v === undefined || v === '') continue;
    const n = typeof v === 'number' ? v : Number(v);
    if (Number.isFinite(n)) nums.push(n);
  }
  if (nums.length === 0) return null;

  if (agg.fn === 'SUM') {
    return nums.reduce((acc, n) => acc + n, 0);
  }
  if (agg.fn === 'AVG') {
    return nums.reduce((acc, n) => acc + n, 0) / nums.length;
  }
  if (agg.fn === 'MIN') {
    return Math.min(...nums);
  }
  if (agg.fn === 'MAX') {
    return Math.max(...nums);
  }
  return null;
}

function sortRows<TRow extends Readonly<Record<string, unknown>>>(
  rows: readonly TRow[],
  sort: readonly DataSortSpec[] | undefined,
): TRow[] {
  if (!sort || sort.length === 0) return [...rows];
  return [...rows].sort((a, b) => {
    for (const term of sort) {
      const av = a[term.field];
      const bv = b[term.field];
      const aNull = av === null || av === undefined;
      const bNull = bv === null || bv === undefined;
      if (aNull && bNull) continue;
      const nullsLast = (term.nulls ?? 'LAST') === 'LAST';
      if (aNull) return nullsLast ? 1 : -1;
      if (bNull) return nullsLast ? -1 : 1;
      const cmp = compareValues(av, bv);
      if (cmp !== 0) {
        return (term.direction ?? 'ASC') === 'DESC' ? -cmp : cmp;
      }
    }
    return 0;
  });
}

function evaluateFunnelInMemory(
  rows: readonly Readonly<Record<string, unknown>>[],
  funnel: DataFunnelSpec,
): {
  readonly rows: Record<string, unknown>[];
  readonly stages: DataFunnelResultStage[];
} {
  const rawStages: Array<{ readonly stageId: string; readonly count: number; readonly valueTotal?: number }> = [];

  if (funnel.mode === 'stage_column') {
    const groups = new Map<string, Readonly<Record<string, unknown>>[]>();
    for (const row of rows) {
      const stageId = row[funnel.stageField] == null ? '' : String(row[funnel.stageField]);
      if (funnel.stages && funnel.stages.length > 0 && !funnel.stages.includes(stageId)) {
        continue;
      }
      const list = groups.get(stageId);
      if (list) list.push(row);
      else groups.set(stageId, [row]);
    }
    const orderedIds =
      funnel.stages && funnel.stages.length > 0 ? funnel.stages : Array.from(groups.keys());
    for (const stageId of orderedIds) {
      const bucket = groups.get(stageId) ?? [];
      const count = funnel.entityField
        ? (computeAggregation(bucket, {
            fn: 'COUNT_DISTINCT',
            field: funnel.entityField,
            alias: 'c',
          }) ?? 0)
        : bucket.length;
      const valueTotal = funnel.valueField
        ? (computeAggregation(bucket, { fn: 'SUM', field: funnel.valueField, alias: 'v' }) ?? 0)
        : undefined;
      rawStages.push({
        stageId,
        count,
        ...(valueTotal !== undefined ? { valueTotal } : {}),
      });
    }
  } else {
    for (const stage of funnel.stages) {
      const matched = rows.filter((row) =>
        evaluateDataFilterNode(row, {
          kind: 'predicate',
          field: stage.field,
          op: stage.op,
          value: stage.value,
        }),
      );
      const count = funnel.entityField
        ? (computeAggregation(matched, {
            fn: 'COUNT_DISTINCT',
            field: funnel.entityField,
            alias: 'c',
          }) ?? 0)
        : matched.length;
      const valueTotal = funnel.valueField
        ? (computeAggregation(matched, { fn: 'SUM', field: funnel.valueField, alias: 'v' }) ?? 0)
        : undefined;
      rawStages.push({
        stageId: stage.id,
        count,
        ...(valueTotal !== undefined ? { valueTotal } : {}),
      });
    }
  }

  const firstCount = rawStages[0]?.count ?? 0;
  const stages: DataFunnelResultStage[] = rawStages.map((entry, idx) => {
    const prevCount = idx === 0 ? entry.count : (rawStages[idx - 1]?.count ?? 0);
    return {
      stageId: entry.stageId,
      count: entry.count,
      ...(entry.valueTotal !== undefined ? { valueTotal: entry.valueTotal } : {}),
      conversionFromPrev: idx === 0 ? (entry.count > 0 ? 1 : 0) : prevCount > 0 ? entry.count / prevCount : 0,
      conversionFromFirst:
        idx === 0 ? (entry.count > 0 ? 1 : 0) : firstCount > 0 ? entry.count / firstCount : 0,
    };
  });

  const outRows = stages.map((s) => ({
    stage_id: s.stageId,
    count: s.count,
    ...(s.valueTotal !== undefined ? { value_total: s.valueTotal } : {}),
    conversion_from_prev: s.conversionFromPrev,
    conversion_from_first: s.conversionFromFirst,
  }));

  return { rows: outRows, stages };
}

function evaluatePivotInMemory(
  rows: readonly Readonly<Record<string, unknown>>[],
  pivot: DataPivotSpec,
): Record<string, unknown>[] {
  const allDims: string[] = [];
  for (const d of [...pivot.rowDimensions, ...(pivot.colDimensions ?? [])]) {
    if (!allDims.includes(d)) allDims.push(d);
  }

  const groupingSets: string[][] = [allDims];
  const seenSetKeys = new Set<string>([allDims.join('\u0000')]);
  const addSet = (cols: string[]) => {
    const key = cols.join('\u0000');
    if (!seenSetKeys.has(key)) {
      seenSetKeys.add(key);
      groupingSets.push(cols);
    }
  };
  if (pivot.includeSubtotals) {
    if ((pivot.colDimensions?.length ?? 0) > 0 && pivot.rowDimensions.length > 0) {
      addSet([...pivot.rowDimensions]);
    }
    for (let i = pivot.rowDimensions.length - 1; i >= 1; i -= 1) {
      addSet(pivot.rowDimensions.slice(0, i));
    }
  }
  if (pivot.includeGrandTotal) {
    addSet([]);
  }

  const usesGroupingSets = Boolean(pivot.includeSubtotals || pivot.includeGrandTotal) && allDims.length > 0;
  const out: Record<string, unknown>[] = [];

  for (const activeDims of groupingSets) {
    const activeSet = new Set(activeDims);
    let groupingId = 0;
    if (usesGroupingSets) {
      for (let i = 0; i < allDims.length; i += 1) {
        groupingId = (groupingId << 1) | (activeSet.has(allDims[i]!) ? 0 : 1);
      }
    }

    const buckets = new Map<string, Readonly<Record<string, unknown>>[]>();
    for (const row of rows) {
      const key = activeDims.map((d) => `${typeof row[d]}:${String(row[d] ?? '')}`).join('\u001f');
      const list = buckets.get(key);
      if (list) list.push(row);
      else buckets.set(key, [row]);
    }
    if (activeDims.length === 0 && buckets.size === 0 && rows.length === 0) {
      continue;
    }

    for (const bucket of buckets.values()) {
      const sample = bucket[0] ?? {};
      const record: Record<string, unknown> = {};
      for (const dim of allDims) {
        record[dim] = activeSet.has(dim) ? (sample[dim] ?? null) : null;
      }
      if (usesGroupingSets) {
        record._grouping_id = groupingId;
      }
      for (const measure of pivot.measures) {
        record[measure.alias] = computeAggregation(bucket, measure);
      }
      out.push(record);
    }
  }

  return out;
}

export interface EvaluateDataQueryInMemoryOptions {
  readonly searchIndex?: InvertedTokenIndex;
  readonly idField?: string;
}

export interface EvaluateDataQueryInMemoryResult<TRow = Record<string, unknown>> {
  readonly rows: readonly TRow[];
  readonly total: number;
  readonly columns: readonly string[];
  readonly page?: number;
  readonly pageSize?: number;
  readonly nextCursor?: string | null;
  readonly truncated: boolean;
  readonly funnelStages?: readonly DataFunnelResultStage[];
}

export function evaluateDataQueryInMemory<TRow = Record<string, unknown>>(
  sourceRows: readonly Readonly<Record<string, unknown>>[],
  spec: DataQuerySpec,
  options?: EvaluateDataQueryInMemoryOptions,
): EvaluateDataQueryInMemoryResult<TRow> {
  let working: Readonly<Record<string, unknown>>[] = [...sourceRows];

  // Fast pre-filter with inverted index when spec.search is provided
  if (spec.search && spec.search.trim().length > 0) {
    if (options?.searchIndex && options.idField) {
      const { includeIds, excludeIds } = options.searchIndex.searchCandidates(spec.search);
      const idField = options.idField;
      working = working.filter((row) => {
        const id = String(row[idField] ?? '');
        if (excludeIds.has(id)) return false;
        if (includeIds !== null && !includeIds.has(id)) return false;
        return rowMatchesSearchText(row, spec.search!);
      });
    } else {
      working = working.filter((row) => rowMatchesSearchText(row, spec.search!));
    }
  }

  if (spec.dateRange) {
    working = working.filter((row) => matchesDateRange(row, spec.dateRange));
  }

  if (spec.filter) {
    working = working.filter((row) => evaluateDataFilterNode(row, spec.filter!));
  }

  if (spec.funnel) {
    const funnelResult = evaluateFunnelInMemory(working, spec.funnel);
    const columns = funnelResult.rows[0] ? Object.keys(funnelResult.rows[0]) : ['stage_id', 'count'];
    return {
      rows: funnelResult.rows as unknown as TRow[],
      total: funnelResult.rows.length,
      columns,
      truncated: false,
      funnelStages: funnelResult.stages,
    };
  }

  let transformed: Record<string, unknown>[];

  if (spec.pivot) {
    transformed = evaluatePivotInMemory(working, spec.pivot);
  } else if (
    (spec.groupBy && spec.groupBy.length > 0) ||
    spec.timeBucket !== undefined ||
    (spec.aggregations && spec.aggregations.length > 0)
  ) {
    const groupFields = spec.groupBy ? [...spec.groupBy] : [];
    const timeBucket = spec.timeBucket;
    const aggs = spec.aggregations ?? [];

    const buckets = new Map<
      string,
      {
        readonly keys: Record<string, unknown>;
        readonly rows: Readonly<Record<string, unknown>>[];
      }
    >();

    for (const row of working) {
      const keyObj: Record<string, unknown> = {};
      const keyParts: string[] = [];
      if (timeBucket) {
        const bucketVal = computeTimeBucketValue(row[timeBucket.field], timeBucket.granularity);
        keyObj[timeBucket.alias] = bucketVal;
        keyParts.push(`tb:${String(bucketVal ?? 'NULL')}`);
      }
      for (const field of groupFields) {
        const val = row[field] ?? null;
        keyObj[field] = val;
        keyParts.push(`${typeof val}:${String(val)}`);
      }
      const key = keyParts.join('\u001f');
      const existing = buckets.get(key);
      if (existing) {
        existing.rows.push(row);
      } else {
        buckets.set(key, { keys: keyObj, rows: [row] });
      }
    }

    transformed = [];
    for (const bucket of buckets.values()) {
      const outRow: Record<string, unknown> = { ...bucket.keys };
      for (const agg of aggs) {
        outRow[agg.alias] = computeAggregation(bucket.rows, agg);
      }
      transformed.push(outRow);
    }
  } else {
    transformed = working.map((row) => {
      if (spec.select && spec.select.length > 0) {
        const projected: Record<string, unknown> = {};
        for (const col of spec.select) {
          if (col in row) {
            projected[col] = row[col];
          }
        }
        return projected;
      }
      return { ...row };
    });
  }

  const sorted = sortRows(transformed, spec.sort);
  const total = sorted.length;

  let offset = 0;
  let limit = spec.limit ?? total;
  let page: number | undefined;
  let pageSize: number | undefined;

  if (spec.pagination) {
    if (spec.pagination.cursor) {
      offset = decodeCursorOffset(spec.pagination.cursor);
      limit = spec.pagination.limit ?? spec.pagination.pageSize ?? spec.limit ?? 50;
      pageSize = limit;
      page = Math.floor(offset / Math.max(1, limit)) + 1;
    } else if (spec.pagination.page !== undefined || spec.pagination.pageSize !== undefined) {
      page = Math.max(1, Math.floor(spec.pagination.page ?? 1));
      pageSize = Math.max(1, Math.floor(spec.pagination.pageSize ?? spec.limit ?? 50));
      offset = (page - 1) * pageSize;
      limit = pageSize;
    } else {
      offset = Math.max(0, Math.floor(spec.pagination.offset ?? 0));
      limit = Math.max(0, Math.floor(spec.pagination.limit ?? spec.limit ?? total));
    }
  }

  const paged = sorted.slice(offset, offset + Math.max(0, limit));
  const hasMore = offset + paged.length < total;
  const nextCursor = hasMore ? encodeCursorOffset(offset + paged.length) : null;
  const columns =
    spec.select && spec.select.length > 0 && !spec.pivot && !spec.groupBy && !spec.timeBucket
      ? [...spec.select]
      : paged[0]
        ? Object.keys(paged[0])
        : sorted[0]
          ? Object.keys(sorted[0])
          : [];

  return {
    rows: paged as unknown as TRow[],
    total,
    columns,
    ...(page !== undefined ? { page } : {}),
    ...(pageSize !== undefined ? { pageSize } : {}),
    nextCursor,
    truncated: hasMore,
  };
}
