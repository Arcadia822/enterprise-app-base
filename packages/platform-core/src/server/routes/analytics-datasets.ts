import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';

import {
  join,
  sep,
} from 'node:path';

import {
  AnalyticsQueryApiResponse,
  ApiDomainExtension,
  AuthUserIdentity,
  CerbosPrincipal,
  DataAggregationSpec,
  DataFilterNode,
  DataQuerySpec,
  DatasetManifestPartitions,
  DatasetManifestResponse,
  DatasetTaxonomyManifest,
  DetailDrilldownScope,
  DrilldownOrderBySpec,
  DrilldownResponse,
  EffectiveDataSourcePermission,
  EffectivePermissionsResponse,
  ErrorCode,
  ServerAnalyticsQueryExecutor,
  type DataSourcePolicySet,
  SliceManifestItem,
  SlicePartitionManifestItem,
} from '@local-bi/contracts';

import {
  parseCookieHeader,
} from '../../auth/cookies.ts';

import {
  isStalePolicyRevisionPermHash,
  signEdgeSliceUrl,
  verifyEdgeSliceRequest,
} from '../../auth/edge-signature.ts';
import {
  buildEdgeSliceResponseHeaders,
} from '../../dcdn/routing-policy.ts';

import {
  isGuestSession,
} from '../../auth/guest-session.ts';

import {
  verifySameOriginPost,
} from '../../auth/middleware.ts';

import {
  isExpressionLikeDataSourceRule,
  normalizePermissionsPolicyConfig,
} from '../../auth/permissions-resolver.ts';
import {
  excludeRowColumns,
  extractPrincipalDataSourcePermissions,
  hasActiveDataSourceExpressions,
  hasScopedDataSourcePolicy,
  projectRowToAllowedColumns,
  resolveAllowedColumnsForSlice,
} from '../../auth/data-source-expression.ts';
import { resolveMatchingCatalogDataSources } from '../../permissions/index.ts';

import {
  computeUserPermHash,
  type PlatformSession,
} from '../../auth/session-store.ts';
import {
  CerbosUnavailableError,
  compileCerbosPlanToDuckDbWhere,
  filterRowsByCerbosPlan,
  intersectCerbosPlans,
  intersectCompiledWhere,
  InvalidDrilldownFilterError,
  V3PermissionsPdp,
  type CerbosPlanInput,
  type CompiledDuckDbWhere,
} from '../../cerbos/index.ts';

import {
  ObjectNotFoundError,
  ObjectStorageError,
  UnsafeStorageKeyError,
} from '../../lake/object-storage.ts';
import {
  ManifestIntegrityError,
  type LakeArtifactEntry,
} from '../../lake/release-pointer.ts';

import {
  readJsonBody,
  sendError,
  sendJson,
  sendJsonWithEtag,
  computeWeakEtag,
  matchesIfNoneMatch,
  mergeVaryHeader,
} from '../http-helpers.ts';
import {
  buildStemPairedArtifacts,
  isLayer2SliceDescriptor,
  parseJsonSliceRows,
  resolveManifestSliceArtifact,
  resolvePartitionParentStem,
  SlicePrunerUnavailableError,
  stripArtifactExtension,
} from '../sanitizers.ts';
import type { PlatformRouteRequest } from './types.ts';

const SAFE_DRILLDOWN_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const STRICT_ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

interface ParsedDrilldownDateRange {
  readonly column: string;
  readonly startDate?: string;
  readonly endDate?: string;
}

function parseStrictIsoDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = STRICT_ISO_DATE_RE.exec(trimmed);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return trimmed;
}

function parseDrilldownDateRangeFilter(
  body: Record<string, unknown>,
  defaultDateColumn?: string,
): ParsedDrilldownDateRange | null {
  const hasStart = body.startDate !== undefined && body.startDate !== null && body.startDate !== '';
  const hasEnd = body.endDate !== undefined && body.endDate !== null && body.endDate !== '';
  if (!hasStart && !hasEnd) {
    return null;
  }
  const rawCol =
    typeof body.dateColumn === 'string' && body.dateColumn.trim().length > 0
      ? body.dateColumn.trim()
      : defaultDateColumn?.trim() || 'biz_date';
  if (!SAFE_DRILLDOWN_IDENT_RE.test(rawCol)) {
    throw new InvalidDrilldownFilterError(`Invalid drilldown dateColumn "${String(body.dateColumn)}"`);
  }
  const startDate = hasStart ? parseStrictIsoDate(body.startDate) : undefined;
  if (hasStart && !startDate) {
    throw new InvalidDrilldownFilterError(`Invalid drilldown startDate "${String(body.startDate)}"`);
  }
  const endDate = hasEnd ? parseStrictIsoDate(body.endDate) : undefined;
  if (hasEnd && !endDate) {
    throw new InvalidDrilldownFilterError(`Invalid drilldown endDate "${String(body.endDate)}"`);
  }
  if (startDate && endDate && startDate > endDate) {
    throw new InvalidDrilldownFilterError(
      `Invalid drilldown date range: startDate "${startDate}" exceeds endDate "${endDate}"`,
    );
  }
  return {
    column: rawCol,
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
  };
}

function parseDrilldownOrderBySpecs(
  body: Record<string, unknown>,
): readonly DrilldownOrderBySpec[] | undefined {
  if (body.orderBy === undefined) {
    return undefined;
  }
  if (!Array.isArray(body.orderBy) || body.orderBy.length > 8) {
    throw new InvalidDrilldownFilterError('Invalid drilldown orderBy');
  }
  const parsed: DrilldownOrderBySpec[] = [];
  for (const item of body.orderBy) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new InvalidDrilldownFilterError('Invalid drilldown orderBy item');
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.column !== 'string' || !SAFE_DRILLDOWN_IDENT_RE.test(rec.column)) {
      throw new InvalidDrilldownFilterError(
        `Invalid drilldown orderBy column "${String(rec.column)}"`,
      );
    }
    const rawDir = rec.direction === undefined ? 'ASC' : String(rec.direction).toUpperCase();
    if (rawDir !== 'ASC' && rawDir !== 'DESC') {
      throw new InvalidDrilldownFilterError(
        `Invalid drilldown orderBy direction "${String(rec.direction)}"`,
      );
    }
    parsed.push({ column: rec.column, direction: rawDir });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function isColumnAllowedByPermissions(
  column: string,
  colPerms: {
    readonly allowedColumns?: readonly string[] | null;
    readonly excludedColumns?: readonly string[] | null;
  },
): boolean {
  const lower = column.toLowerCase();
  if (
    colPerms.excludedColumns &&
    colPerms.excludedColumns.some((c) => c.toLowerCase() === lower)
  ) {
    return false;
  }
  if (
    colPerms.allowedColumns &&
    !colPerms.allowedColumns.some((c) => c.toLowerCase() === lower)
  ) {
    return false;
  }
  return true;
}

function buildDrilldownDateRangeWhere(filter: ParsedDrilldownDateRange): CompiledDuckDbWhere {
  const colExpr = `SUBSTR(CAST("${filter.column}" AS VARCHAR), 1, 10)`;
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.startDate) {
    params.push(filter.startDate);
    clauses.push(`${colExpr} >= $${params.length}`);
  }
  if (filter.endDate) {
    params.push(filter.endDate);
    clauses.push(`${colExpr} <= $${params.length}`);
  }
  return {
    allowed: true,
    sql: clauses.join(' AND '),
    params,
  };
}

function filterJsonRowsByDateRange(
  rows: readonly Record<string, unknown>[],
  filter: ParsedDrilldownDateRange,
): Record<string, unknown>[] {
  return rows.filter((row) => {
    const raw = row[filter.column];
    const iso =
      typeof raw === 'string'
        ? raw.trim().slice(0, 10)
        : raw instanceof Date
          ? raw.toISOString().slice(0, 10)
          : '';
    if (!iso || !STRICT_ISO_DATE_RE.test(iso)) {
      return false;
    }
    if (filter.startDate && iso < filter.startDate) return false;
    if (filter.endDate && iso > filter.endDate) return false;
    return true;
  });
}

function sortJsonRowsByOrderBy(
  rows: readonly Record<string, unknown>[],
  orderBy: readonly DrilldownOrderBySpec[],
): Record<string, unknown>[] {
  return [...rows].sort((a, b) => {
    for (const term of orderBy) {
      const av = a[term.column];
      const bv = b[term.column];
      const aEmpty = av === null || av === undefined || av === '';
      const bEmpty = bv === null || bv === undefined || bv === '';
      if (aEmpty && bEmpty) continue;
      if (aEmpty) return 1;
      if (bEmpty) return -1;
      let cmp = 0;
      if (typeof av === 'number' && typeof bv === 'number') {
        cmp = av - bv;
      } else {
        cmp = String(av).localeCompare(String(bv));
      }
      if (cmp !== 0) {
        return term.direction === 'DESC' ? -cmp : cmp;
      }
    }
    return 0;
  });
}

function compareAnalyticsScalar(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return String(a).localeCompare(String(b));
}

function evaluateJsonAnalyticsFilterNode(
  row: Readonly<Record<string, unknown>>,
  node: DataFilterNode,
  depth = 0,
): boolean {
  if (depth > 32) {
    throw new InvalidDrilldownFilterError('Analytics filter nesting exceeds maximum depth');
  }
  switch (node.kind) {
    case 'and':
      return node.nodes.every((n) => evaluateJsonAnalyticsFilterNode(row, n, depth + 1));
    case 'or':
      return node.nodes.length > 0 && node.nodes.some((n) => evaluateJsonAnalyticsFilterNode(row, n, depth + 1));
    case 'not':
      return !evaluateJsonAnalyticsFilterNode(row, node.node, depth + 1);
    case 'search': {
      const terms = node.query.trim().split(/\s+/).filter(Boolean);
      if (terms.length === 0) return true;
      const keys = node.fields && node.fields.length > 0 ? node.fields : Object.keys(row);
      const haystack = keys
        .map((k) => (row[k] === null || row[k] === undefined ? '' : String(row[k]).toLowerCase()))
        .join(' ');
      return terms.every((t) => {
        const neg = t.startsWith('-') && t.length > 1;
        const clean = (neg ? t.slice(1) : t).toLowerCase();
        return neg ? !haystack.includes(clean) : haystack.includes(clean);
      });
    }
    case 'predicate': {
      const val = row[node.field];
      switch (node.op) {
        case 'is_null':
          return val === null || val === undefined;
        case 'is_not_null':
          return val !== null && val !== undefined;
        case 'eq':
          return val !== null && val !== undefined && compareAnalyticsScalar(val, node.value) === 0;
        case 'neq':
          return val === null || val === undefined || compareAnalyticsScalar(val, node.value) !== 0;
        case 'gt':
          return val !== null && val !== undefined && compareAnalyticsScalar(val, node.value) > 0;
        case 'gte':
          return val !== null && val !== undefined && compareAnalyticsScalar(val, node.value) >= 0;
        case 'lt':
          return val !== null && val !== undefined && compareAnalyticsScalar(val, node.value) < 0;
        case 'lte':
          return val !== null && val !== undefined && compareAnalyticsScalar(val, node.value) <= 0;
        case 'in': {
          const list = node.values ?? (Array.isArray(node.value) ? node.value : []);
          return val !== null && val !== undefined && list.some((v) => compareAnalyticsScalar(val, v) === 0);
        }
        case 'not_in': {
          const list = node.values ?? (Array.isArray(node.value) ? node.value : []);
          return val === null || val === undefined || !list.some((v) => compareAnalyticsScalar(val, v) === 0);
        }
        case 'contains':
          return val !== null && val !== undefined && String(val).toLowerCase().includes(String(node.value ?? '').toLowerCase());
        case 'starts_with':
          return val !== null && val !== undefined && String(val).toLowerCase().startsWith(String(node.value ?? '').toLowerCase());
        case 'ends_with':
          return val !== null && val !== undefined && String(val).toLowerCase().endsWith(String(node.value ?? '').toLowerCase());
        case 'between':
          return (
            val !== null &&
            val !== undefined &&
            Array.isArray(node.range) &&
            node.range.length === 2 &&
            compareAnalyticsScalar(val, node.range[0]) >= 0 &&
            compareAnalyticsScalar(val, node.range[1]) <= 0
          );
      }
    }
  }
}

function computeJsonTimeBucket(raw: unknown, granularity: string): string | null {
  if (raw === null || raw === undefined) return null;
  const str = raw instanceof Date ? raw.toISOString() : String(raw).trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(str);
  const dt = iso ? new Date(str.includes('T') || str.includes(' ') ? str : `${iso[0]}T00:00:00.000Z`) : new Date(str);
  if (Number.isNaN(dt.getTime())) return null;
  const y = dt.getUTCFullYear();
  const m = dt.getUTCMonth();
  const d = dt.getUTCDate();
  const h = dt.getUTCHours();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  if (granularity === 'hour') return `${y}-${pad2(m + 1)}-${pad2(d)}T${pad2(h)}:00:00.000Z`;
  if (granularity === 'day') return `${y}-${pad2(m + 1)}-${pad2(d)}`;
  if (granularity === 'week') {
    const dow = dt.getUTCDay();
    const mon = new Date(Date.UTC(y, m, d + (dow === 0 ? -6 : 1 - dow)));
    return `${mon.getUTCFullYear()}-${pad2(mon.getUTCMonth() + 1)}-${pad2(mon.getUTCDate())}`;
  }
  if (granularity === 'month') return `${y}-${pad2(m + 1)}-01`;
  if (granularity === 'quarter') return `${y}-${pad2(Math.floor(m / 3) * 3 + 1)}-01`;
  return `${y}-01-01`;
}

function computeJsonAggValue(rows: readonly Record<string, unknown>[], agg: DataAggregationSpec): number | null {
  if (agg.fn === 'COUNT') {
    return agg.field === '*' ? rows.length : rows.filter((r) => r[agg.field] !== null && r[agg.field] !== undefined).length;
  }
  if (agg.fn === 'COUNT_DISTINCT') {
    const s = new Set<string>();
    for (const r of rows) {
      const v = r[agg.field];
      if (v !== null && v !== undefined) s.add(`${typeof v}:${String(v)}`);
    }
    return s.size;
  }
  const nums: number[] = [];
  for (const r of rows) {
    const v = r[agg.field];
    if (v === null || v === undefined || v === '') continue;
    const n = typeof v === 'number' ? v : Number(v);
    if (Number.isFinite(n)) nums.push(n);
  }
  if (nums.length === 0) return null;
  if (agg.fn === 'SUM') return nums.reduce((a, b) => a + b, 0);
  if (agg.fn === 'AVG') return nums.reduce((a, b) => a + b, 0) / nums.length;
  if (agg.fn === 'MIN') return Math.min(...nums);
  return Math.max(...nums);
}

function decodeAnalyticsCursorOffset(cursor: string): number {
  if (typeof cursor !== 'string' || !cursor.startsWith('v1_')) {
    throw new InvalidDrilldownFilterError('Invalid pagination cursor');
  }
  try {
    const b64 = cursor.slice(3).replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as { readonly o?: unknown };
    if (typeof parsed.o !== 'number' || !Number.isInteger(parsed.o) || parsed.o < 0) {
      throw new Error('bad offset');
    }
    return parsed.o;
  } catch {
    throw new InvalidDrilldownFilterError('Malformed pagination cursor');
  }
}

function encodeAnalyticsCursorOffset(offset: number): string {
  const b64 = Buffer.from(JSON.stringify({ o: Math.max(0, Math.floor(offset)) }), 'utf8').toString('base64');
  return `v1_${b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

function executeJsonAnalyticsQuerySpec(
  sourceRows: readonly Record<string, unknown>[],
  spec: DataQuerySpec,
): {
  readonly rows: readonly Record<string, unknown>[];
  readonly total: number;
  readonly columns: readonly string[];
  readonly page?: number;
  readonly pageSize?: number;
  readonly nextCursor: string | null;
  readonly truncated: boolean;
} {
  let working = [...sourceRows];
  if (spec.search && spec.search.trim().length > 0) {
    working = working.filter((r) => evaluateJsonAnalyticsFilterNode(r, { kind: 'search', query: spec.search! }));
  }
  if (spec.dateRange && (spec.dateRange.startDate || spec.dateRange.endDate)) {
    working = filterJsonRowsByDateRange(working, {
      column: spec.dateRange.field,
      ...(spec.dateRange.startDate ? { startDate: spec.dateRange.startDate } : {}),
      ...(spec.dateRange.endDate ? { endDate: spec.dateRange.endDate } : {}),
    });
  }
  if (spec.filter) {
    working = working.filter((r) => evaluateJsonAnalyticsFilterNode(r, spec.filter!));
  }

  let transformed: Record<string, unknown>[];
  if ((spec.groupBy && spec.groupBy.length > 0) || spec.timeBucket || (spec.aggregations && spec.aggregations.length > 0)) {
    const groups = new Map<string, { readonly keys: Record<string, unknown>; readonly rows: Record<string, unknown>[] }>();
    for (const row of working) {
      const keys: Record<string, unknown> = {};
      const parts: string[] = [];
      if (spec.timeBucket) {
        const b = computeJsonTimeBucket(row[spec.timeBucket.field], spec.timeBucket.granularity);
        keys[spec.timeBucket.alias] = b;
        parts.push(`tb:${String(b ?? 'NULL')}`);
      }
      for (const dim of spec.groupBy ?? []) {
        const val = row[dim] ?? null;
        keys[dim] = val;
        parts.push(`${typeof val}:${String(val)}`);
      }
      const key = parts.join('\u001f');
      const existing = groups.get(key);
      if (existing) existing.rows.push(row);
      else groups.set(key, { keys, rows: [row] });
    }
    transformed = [];
    for (const g of groups.values()) {
      const outRow: Record<string, unknown> = { ...g.keys };
      for (const agg of spec.aggregations ?? []) {
        outRow[agg.alias] = computeJsonAggValue(g.rows, agg);
      }
      transformed.push(outRow);
    }
  } else if (spec.select && spec.select.length > 0) {
    transformed = working.map((row) => {
      const out: Record<string, unknown> = {};
      for (const col of spec.select!) {
        if (col in row) out[col] = row[col];
      }
      return out;
    });
  } else {
    transformed = working;
  }

  if (spec.sort && spec.sort.length > 0) {
    transformed = sortJsonRowsByOrderBy(
      transformed,
      spec.sort.map((s) => ({ column: s.field, ...(s.direction ? { direction: s.direction } : {}) })),
    );
  }

  const total = transformed.length;
  let offset = 0;
  let limit = spec.limit ?? total;
  let page: number | undefined;
  let pageSize: number | undefined;

  if (spec.pagination) {
    if (spec.pagination.cursor) {
      offset = decodeAnalyticsCursorOffset(spec.pagination.cursor);
      limit = Math.max(1, Math.floor(spec.pagination.limit ?? spec.pagination.pageSize ?? spec.limit ?? 50));
      pageSize = limit;
      page = Math.floor(offset / limit) + 1;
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

  const paged = transformed.slice(offset, offset + Math.max(0, limit));
  const truncated = offset + paged.length < total;
  const nextCursor = truncated ? encodeAnalyticsCursorOffset(offset + paged.length) : null;
  const columns =
    paged[0] ? Object.keys(paged[0]) : transformed[0] ? Object.keys(transformed[0]) : [];
  return {
    rows: paged,
    total,
    columns,
    ...(page !== undefined ? { page } : {}),
    ...(pageSize !== undefined ? { pageSize } : {}),
    nextCursor,
    truncated,
  };
}

function buildManifestSliceMetadata(
  desc: NonNullable<ApiDomainExtension['slices']>[number],
  lakeArtifact?: LakeArtifactEntry,
): Pick<
  SliceManifestItem,
  | 'tableKind'
  | 'dateRangePolicy'
  | 'sliceRole'
  | 'deprecatedLegacy'
  | 'canonicalSliceName'
  | 'lazyLoad'
> {
  const tableKind = desc.tableKind ?? lakeArtifact?.tableKind;
  const dateRangePolicy = desc.dateRangePolicy ?? lakeArtifact?.dateRangePolicy;
  const sliceRole = desc.sliceRole ?? lakeArtifact?.sliceRole;
  const deprecatedLegacy = desc.deprecatedLegacy ?? lakeArtifact?.deprecatedLegacy;
  const canonicalSliceName = desc.canonicalSliceName ?? lakeArtifact?.canonicalSliceName;
  const lazyLoad = desc.lazyLoad;
  return {
    ...(tableKind !== undefined ? { tableKind } : {}),
    ...(dateRangePolicy !== undefined ? { dateRangePolicy } : {}),
    ...(sliceRole !== undefined ? { sliceRole } : {}),
    ...(deprecatedLegacy !== undefined ? { deprecatedLegacy } : {}),
    ...(canonicalSliceName !== undefined ? { canonicalSliceName } : {}),
    ...(lazyLoad !== undefined ? { lazyLoad } : {}),
  };
}

export async function handleDomainMetaRoute(input: PlatformRouteRequest): Promise<boolean> {
  const { rt, req, res, method, path } = input;
  if (method !== 'GET' || path !== '/api/meta/domain') {
    return false;
  }

  const authed = await rt.requireAuth(req, res);
  if (!authed) {
    return true;
  }

  sendJson(res, 200, {
    ok: true,
    domainId: rt.domainExtension.domainId,
    slices: rt.domainSlices,
    mcpTools: rt.aiEnabled ? rt.domainMcpTools : [],
    aiEnabled: rt.aiEnabled,
    features: rt.appConfig.features,
    ...(rt.domainExtension.drilldownConfig !== undefined
      ? { drilldownConfig: rt.domainExtension.drilldownConfig }
      : {}),
  });
  return true;
}

export async function handleAnalyticsDatasetRoutes(input: PlatformRouteRequest): Promise<boolean> {
  const { rt, req, res, method, path, parsedUrl, rawUrl } = input;
  const {
    options,
    domainExtension,
    lakeRoot,
    domainSlices,
    domainColumnWhitelists,
    domainMcpTools,
    authConfig,
    nowMs,
    controlPlaneStore,
    auditLogger,
    objectStorage,
    pointerAdapter,
    sessionStore,
    sessionBridge,
    orgSyncService,
    hasDomainPermissionsCatalog,
    defaultMenus,
    cerbosActive,
    pdp,
    authorizer,
    sessionCookieName,
    edgeSignatureTtlSeconds,
    edgeSigningKey,
    dcdnConfig,
    dcdnPolicy,
    dcdnMetrics,
    sliceSecurityHeaders,
    computeEffectiveSliceWhereHash,
    computeSlicePolicyHash,
    getPrunedSliceCache,
    setPrunedSliceCache,
    getPermissionsCatalog,
    resolveIdentityWithRbacAdmin,
    buildEffectivePrincipal,
    readLakeArtifactBytesIfExists,
    extractInternalEffectivePermissions,
    findDataSourceCatalogHookForSlice,
    compileEffectiveWhereWithDataSourceExpressions,
    filterJsonRowsWithDataSourceExpressions,
    pruneConditionalSliceBytes,
    readActivePointer,
    syncControlPlaneEpoch,
    authenticateWithControlPlane,
    enforceLoginAllowlistForSession,
    requireAuth,
    verifyObjectStorageSliceAgainstManifest,
  } = rt;

  let fellThrough = false;
  const dispatch = async (): Promise<void> => {
    if (method === 'GET' && path === '/api/datasets/manifest') {
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }

      if (authed.epochState.killSwitchActive) {
        sendError(
          res,
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active; slice manifest signing is halted',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      const rawRequestedFormat = parsedUrl.searchParams.get('format');
      let requestedFormat: 'parquet' | 'json' | null = null;
      if (rawRequestedFormat !== null && rawRequestedFormat.trim() !== '') {
        const normalizedFormat = rawRequestedFormat.trim().toLowerCase();
        if (normalizedFormat !== 'parquet' && normalizedFormat !== 'json') {
          sendError(res, 400, 'SLICE_NOT_FOUND', 'Unsupported manifest format; expected parquet or json');
          return;
        }
        requestedFormat = normalizedFormat;
      }
      const rawCanonicalOnly = parsedUrl.searchParams.get('canonicalOnly')?.trim().toLowerCase();
      const canonicalOnly = rawCanonicalOnly === '1' || rawCanonicalOnly === 'true';

      const pointer = await readActivePointer();
      const manifest = await pointerAdapter.readActiveManifestAsync(domainExtension.domainId);
      const dataVersion = pointer?.activeVersion ?? 'uninitialized';
      const storageBackend = pointer?.storageBackend ?? pointerAdapter.getStorageBackend();
      const currentSec = Math.floor(nowMs() / 1000);
      const manifestPolicyRevision = authed.epochState.policyRevision;
      const manifestPermHash = authed.session.permHash;
      const byArtifact = new Map(
        (manifest?.artifacts ?? []).map((item) => [item.name, item]),
      );
      const normalizeArtifactStem = (p: string): string => p.replace(/\.(parquet|json)$/i, '');
      const byArtifactPath = new Map<string, LakeArtifactEntry>();
      for (const item of manifest?.artifacts ?? []) {
        byArtifactPath.set(item.path, item);
        byArtifactPath.set(normalizeArtifactStem(item.path), item);
        if (item.alternates?.parquet?.path) {
          byArtifactPath.set(item.alternates.parquet.path, item);
        }
        if (item.alternates?.json?.path) {
          byArtifactPath.set(item.alternates.json.path, item);
        }
      }
      const findLakeArtifact = (
        desc: NonNullable<ApiDomainExtension['slices']>[number],
      ): LakeArtifactEntry | undefined =>
        byArtifact.get(desc.name) ??
        byArtifactPath.get(desc.lakeArtifact) ??
        byArtifactPath.get(normalizeArtifactStem(desc.lakeArtifact));

      if (cerbosActive && authorizer) {
        const built = await buildEffectivePrincipal(authed.session, {
          policyRevision: manifestPolicyRevision,
        });
        if (!built.allowed) {
          sendError(res, 403, 'FORBIDDEN', 'User account is inactive in organization directory');
          return;
        }

        try {
          const authzResult = await authorizer.evaluateManifestAuthz(
            built.principal,
            domainSlices,
            domainColumnWhitelists,
            defaultMenus,
          );
          const catalog = getPermissionsCatalog();
          const dsPerms = extractPrincipalDataSourcePermissions(built.principal);
          const effectivePerms = extractInternalEffectivePermissions(built.principal);
          const isManagedNonAdmin =
            Boolean(effectivePerms) &&
            !built.principal.roles.includes('platform_admin') &&
            built.principal.attr.custom?.isGuest !== true;
          const authzBySlice = new Map(authzResult.slices.map((item) => [item.name, item]));
          const slices: SliceManifestItem[] = [];
          const unconditionalSliceStemToName = new Map<string, string>();
          const cacheExpiresAtMs = nowMs() + edgeSignatureTtlSeconds * 1000;
          for (const desc of domainSlices) {
            const lakeArtifactPreview = findLakeArtifact(desc);
            if (
              canonicalOnly &&
              (desc.deprecatedLegacy === true || lakeArtifactPreview?.deprecatedLegacy === true)
            ) {
              continue;
            }
            const sliceAuthz = authzBySlice.get(desc.name);
            if (
              !sliceAuthz ||
              !sliceAuthz.allowed ||
              (sliceAuthz.layer === 'layer2_row' && sliceAuthz.compiledWhere.sql.trim() === '1 = 0')
            ) {
              continue;
            }
            const catalogHookDs = isManagedNonAdmin
              ? findDataSourceCatalogHookForSlice(desc.name)
              : undefined;
            const catalogHookDenied =
              Boolean(catalogHookDs?.authorizeAccess) &&
              !catalogHookDs!.authorizeAccess!({
                principal: built.principal,
                effectivePermissions: effectivePerms,
              });
            if (catalogHookDenied && sliceAuthz.layer === 'layer2_row') {
              continue;
            }
            const colPerms = resolveAllowedColumnsForSlice(dsPerms, {
              catalog,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              sliceName: desc.name,
              targetKind: desc.targetKind,
              principal: built.principal,
              effectivePermissions: effectivePerms,
            });
            if (colPerms.denied) {
              continue;
            }
            const lakeArtifact = findLakeArtifact(desc);
            if (
              desc.optionalInLegacyManifest === true &&
              manifest !== null &&
              Array.isArray(manifest.artifacts) &&
              manifest.artifacts.length > 0 &&
              !lakeArtifact
            ) {
              continue;
            }
            const resolved = resolveManifestSliceArtifact(
              desc,
              lakeArtifact,
              requestedFormat,
            );
            let outRowCount = resolved.rowCount;
            let outByteSize = resolved.byteSize;
            let outSha256 = resolved.sha256;

            const needsV3TargetRls =
              pdp instanceof V3PermissionsPdp &&
              !pdp.hasDeclarativePolicyForResource(desc.targetKind) &&
              !built.principal.roles.includes('platform_admin') &&
              built.principal.attr.custom?.isGuest !== true;
            const hasActiveExpr =
              hasActiveDataSourceExpressions(dsPerms, {
                catalog,
                dataSourceCatalog: domainExtension.dataSourceCatalog,
                sliceName: desc.name,
                targetKind: desc.targetKind,
                layer: sliceAuthz.layer,
              }) ||
              hasScopedDataSourcePolicy(dsPerms, {
                catalog,
                dataSourceCatalog: domainExtension.dataSourceCatalog,
                sliceName: desc.name,
                targetKind: desc.targetKind,
                layer: sliceAuthz.layer,
                principal: built.principal,
              }) ||
              (needsV3TargetRls &&
                sliceAuthz.layer === 'layer2_row' &&
                Boolean(dsPerms) &&
                Object.values(dsPerms!).some(
                  (perm) =>
                    !perm ||
                    !perm.allowed ||
                    perm.mode !== 'all',
                ));
            const hasHookFilter =
              Boolean(catalogHookDs?.filterRowsByPrincipal) ||
              Boolean(
                catalogHookDs?.getParquetValueRemaps &&
                  catalogHookDs.getParquetValueRemaps({
                    principal: built.principal,
                    effectivePermissions: effectivePerms,
                  }).length > 0,
              ) ||
              catalogHookDenied;

            let sliceIsConditional = false;
            if (
              sliceAuthz.layer === 'layer2_row' ||
              hasActiveExpr ||
              colPerms.restricted ||
              hasHookFilter
            ) {
              const targetStem = stripArtifactExtension(resolved.artifactPath);
              const sharedPeers =
                sliceAuthz.layer === 'layer2_row'
                  ? domainSlices.filter(
                      (s) =>
                        isLayer2SliceDescriptor(s) &&
                        (s.lakeArtifact === resolved.artifactPath ||
                          stripArtifactExtension(s.lakeArtifact) === targetStem),
                    )
                  : [desc];
              let baseCerbosWhere =
                authzResult.baseSliceWheres?.[desc.name] ?? sliceAuthz.compiledWhere;
              let effectivePlan: CerbosPlanInput = authzResult.plans?.[desc.name] ?? {
                kind: 'KIND_ALWAYS_DENIED',
              };
              for (const peerDesc of sharedPeers) {
                if (peerDesc.name === desc.name) {
                  continue;
                }
                const peerAuthz = authzBySlice.get(peerDesc.name);
                if (!peerAuthz || !peerAuthz.allowed) {
                  baseCerbosWhere = { allowed: false, sql: '1 = 0', params: [] };
                  effectivePlan = { kind: 'KIND_ALWAYS_DENIED' };
                  break;
                }
                baseCerbosWhere = intersectCompiledWhere(
                  baseCerbosWhere,
                  authzResult.baseSliceWheres?.[peerDesc.name] ?? peerAuthz.compiledWhere,
                );
                effectivePlan = intersectCerbosPlans(
                  effectivePlan,
                  authzResult.plans?.[peerDesc.name] ?? { kind: 'KIND_ALWAYS_DENIED' },
                );
              }
              let effectiveWhere = catalogHookDenied
                ? { allowed: true, sql: '1 = 0', params: [] }
                : baseCerbosWhere;
              if (!catalogHookDenied && (hasActiveExpr || hasHookFilter)) {
                effectiveWhere = compileEffectiveWhereWithDataSourceExpressions({
                  baseWhere: baseCerbosWhere,
                  targetKind: desc.targetKind,
                  sliceName: desc.name,
                  layer: sliceAuthz.layer,
                  principal: built.principal,
                  forceDomainCompile: hasHookFilter,
                });
              }
              if (
                (!hasHookFilter || hasActiveExpr) &&
                (!effectiveWhere.allowed || effectiveWhere.sql.trim() === '1 = 0')
              ) {
                continue;
              }
              const sqlTrimmed = effectiveWhere.sql.trim();
              const isConditional =
                hasActiveExpr ||
                colPerms.restricted ||
                hasHookFilter ||
                sqlTrimmed !== '1 = 1' ||
                effectiveWhere.params.length > 0;
              sliceIsConditional = isConditional;
              const dsExprHash = computeSlicePolicyHash({
                dsPerms,
                hasActiveExpr,
                allowedColumns: colPerms.allowedColumns,
                excludedColumns: colPerms.excludedColumns,
                hasHookFilter,
                effectivePermissions: effectivePerms,
              });
              const whereHash = computeEffectiveSliceWhereHash(effectiveWhere, dsExprHash);
              const cacheKey = `${domainExtension.domainId}:${dataVersion}:${manifestPermHash}:${resolved.artifactPath}`;

              if (!isConditional) {
                setPrunedSliceCache(cacheKey, {
                  bytes: null,
                  rowCount: outRowCount,
                  byteSize: outByteSize,
                  sha256: outSha256,
                  layer: sliceAuthz.layer,
                  allowed: true,
                  conditional: false,
                  targetKind: desc.targetKind,
                  sliceName: desc.name,
                  compiledWhere: effectiveWhere,
                  baseCerbosWhere,
                  whereHash,
                  ...(dsExprHash !== undefined ? { dataSourceExpressionsHash: dsExprHash } : {}),
                  ...(colPerms.allowedColumns ? { allowedColumns: colPerms.allowedColumns } : {}),
                  ...(colPerms.excludedColumns
                    ? { excludedColumns: colPerms.excludedColumns }
                    : {}),
                  ...(effectivePerms ? { effectivePermissions: effectivePerms } : {}),
                  principal: built.principal,
                  ...(dsPerms ? { dataSourcePermissions: dsPerms } : {}),
                  plan: effectivePlan,
                  policyRevision: authed.epochState.policyRevision,
                  expiresAtMs: cacheExpiresAtMs,
                });
              } else {
                const existing = getPrunedSliceCache(
                  cacheKey,
                  authed.epochState.policyRevision,
                  whereHash,
                );
                if (existing && existing.allowed && existing.conditional && existing.bytes !== null) {
                  outRowCount = existing.rowCount;
                  outByteSize = existing.byteSize;
                  outSha256 = existing.sha256;
                } else {
                  const readRes = await readLakeArtifactBytesIfExists(
                    domainExtension.domainId,
                    dataVersion,
                    resolved.artifactPath,
                  );
                  if (!readRes.ok) {
                    sendError(res, readRes.statusCode, readRes.code, readRes.message);
                    return;
                  }
                  if (readRes.found) {
                    const pruned = await pruneConditionalSliceBytes({
                      artifactPath: resolved.artifactPath,
                      rawBytes: readRes.bytes,
                      targetKind: desc.targetKind,
                      plan: effectivePlan,
                      compiledWhere: effectiveWhere,
                      baseCerbosWhere,
                      viewName: desc.name,
                      principal: built.principal,
                      sliceName: desc.name,
                      layer: sliceAuthz.layer,
                      ...(dsPerms ? { dataSourcePermissions: dsPerms } : {}),
                      ...(colPerms.allowedColumns
                        ? { allowedColumns: colPerms.allowedColumns }
                        : {}),
                      ...(colPerms.excludedColumns
                        ? { excludedColumns: colPerms.excludedColumns }
                        : {}),
                      ...(effectivePerms ? { effectivePermissions: effectivePerms } : {}),
                    });
                    outRowCount = pruned.rowCount;
                    outByteSize = pruned.byteSize;
                    outSha256 = pruned.sha256;
                    setPrunedSliceCache(cacheKey, {
                      bytes: pruned.bytes,
                      rowCount: outRowCount,
                      byteSize: outByteSize,
                      sha256: outSha256,
                      layer: sliceAuthz.layer,
                      allowed: true,
                      conditional: true,
                      targetKind: desc.targetKind,
                      sliceName: desc.name,
                      compiledWhere: effectiveWhere,
                      baseCerbosWhere,
                      whereHash,
                      ...(dsExprHash !== undefined ? { dataSourceExpressionsHash: dsExprHash } : {}),
                      ...(colPerms.allowedColumns
                        ? { allowedColumns: colPerms.allowedColumns }
                        : {}),
                      ...(colPerms.excludedColumns
                        ? { excludedColumns: colPerms.excludedColumns }
                        : {}),
                      ...(effectivePerms ? { effectivePermissions: effectivePerms } : {}),
                      principal: built.principal,
                      ...(dsPerms ? { dataSourcePermissions: dsPerms } : {}),
                      plan: effectivePlan,
                      policyRevision: authed.epochState.policyRevision,
                      expiresAtMs: cacheExpiresAtMs,
                    });
                  } else {
                    setPrunedSliceCache(cacheKey, {
                      bytes: null,
                      rowCount: outRowCount,
                      byteSize: outByteSize,
                      sha256: outSha256,
                      layer: sliceAuthz.layer,
                      allowed: true,
                      conditional: true,
                      targetKind: desc.targetKind,
                      sliceName: desc.name,
                      compiledWhere: effectiveWhere,
                      baseCerbosWhere,
                      whereHash,
                      ...(dsExprHash !== undefined ? { dataSourceExpressionsHash: dsExprHash } : {}),
                      ...(colPerms.allowedColumns
                        ? { allowedColumns: colPerms.allowedColumns }
                        : {}),
                      ...(colPerms.excludedColumns
                        ? { excludedColumns: colPerms.excludedColumns }
                        : {}),
                      ...(effectivePerms ? { effectivePermissions: effectivePerms } : {}),
                      principal: built.principal,
                      ...(dsPerms ? { dataSourcePermissions: dsPerms } : {}),
                      plan: effectivePlan,
                      policyRevision: authed.epochState.policyRevision,
                      expiresAtMs: cacheExpiresAtMs,
                    });
                  }
                }
              }
            }

            const signed = signEdgeSliceUrl({
              domainId: domainExtension.domainId,
              dataVersion,
              artifactPath: resolved.artifactPath,
              securityEpoch: authed.session.securityEpoch,
              permHash: manifestPermHash,
              policyRevision: manifestPolicyRevision,
              ttlSeconds: edgeSignatureTtlSeconds,
              signingKey: edgeSigningKey,
              nowSec: currentSec,
              pathStyle: dcdnConfig.edgeSlicePathStyle,
            });
            if (!sliceIsConditional) {
              unconditionalSliceStemToName.set(
                stripArtifactExtension(resolved.artifactPath),
                desc.name,
              );
            }
            slices.push({
              name: desc.name,
              wave: desc.wave,
              rowCount: outRowCount,
              byteSize: outByteSize,
              sha256: outSha256,
              url: signed.url,
              format: resolved.format,
              authzLayer: sliceAuthz.layer,
              expiresAt: signed.expiresAt,
              ...(desc.warmupTier !== undefined ? { warmupTier: desc.warmupTier } : {}),
              ...(desc.edgeCacheable !== undefined ? { edgeCacheable: desc.edgeCacheable } : {}),
              ...buildManifestSliceMetadata(desc, lakeArtifact),
            });
          }

          let signedPartitions: DatasetManifestPartitions | undefined;
          if (manifest?.partitions?.items && manifest.partitions.items.length > 0) {
            const partitionItems: SlicePartitionManifestItem[] = [];
            for (const part of manifest.partitions.items) {
              const partStem = stripArtifactExtension(part.artifact);
              const sliceName = unconditionalSliceStemToName.get(partStem);
              if (!sliceName) {
                continue;
              }
              const signedPart = signEdgeSliceUrl({
                domainId: domainExtension.domainId,
                dataVersion,
                artifactPath: part.path,
                securityEpoch: authed.session.securityEpoch,
                permHash: manifestPermHash,
                policyRevision: manifestPolicyRevision,
                ttlSeconds: edgeSignatureTtlSeconds,
                signingKey: edgeSigningKey,
                nowSec: currentSec,
                pathStyle: dcdnConfig.edgeSlicePathStyle,
              });
              partitionItems.push({
                sliceName,
                artifact: part.artifact,
                month: part.month,
                path: part.path,
                rowCount: part.rowCount,
                byteSize: part.byteSize,
                sha256: part.sha256,
                url: signedPart.url,
              });
            }
            if (partitionItems.length > 0) {
              signedPartitions = {
                schemaVersion: 1,
                partitionBy: manifest.partitions.partitionBy,
                items: partitionItems,
              };
            }
          }

          await auditLogger.logEvent({
            actorUserId: authed.session.user.userId,
            eventAction: 'MANIFEST_ISSUED',
            channel: 'WEB',
            resourceKind: 'bi_dashboard',
            permHash: authed.session.permHash,
            decision: 'ALLOW',
            detail: {
              domainId: domainExtension.domainId,
              sliceCount: slices.length,
              securityEpoch: authed.session.securityEpoch,
              storageBackend,
            },
          });

          const resolvedIsSynthetic = manifest?.isSynthetic ?? pointer?.isSynthetic;
          const resolvedSourceMode = manifest?.sourceMode ?? pointer?.sourceMode;
          const response: DatasetManifestResponse = {
            domainId: domainExtension.domainId,
            dataVersion,
            permHash: manifestPermHash,
            generatedAt: manifest?.generatedAt ?? new Date(0).toISOString(),
            slices,
            uiPermissions: authzResult.layer1,
            securityEpoch: authed.session.securityEpoch,
            policyRevision: manifestPolicyRevision,
            storageBackend,
            ...(resolvedIsSynthetic !== undefined ? { isSynthetic: resolvedIsSynthetic } : {}),
            ...(resolvedSourceMode !== undefined ? { sourceMode: resolvedSourceMode } : {}),
            ...(manifest?.taxonomyManifest
              ? {
                  taxonomyUrl: '/api/datasets/taxonomy',
                  taxonomySha256: manifest.taxonomyManifest.sha256,
                }
              : {}),
            ...(signedPartitions ? { partitions: signedPartitions } : {}),
          };
          const sigWindow = Math.floor(
            currentSec / Math.max(1, Math.floor(edgeSignatureTtlSeconds / 2)),
          );
          const manifestEtag = computeWeakEtag(
            JSON.stringify({
              endpoint: 'datasets_manifest_cerbos',
              userId: authed.session.user.userId,
              effectiveDeptId: built.principal.attr.deptId ?? '',
              effectiveRoles: built.principal.roles,
              domainId: response.domainId,
              dataVersion: response.dataVersion,
              permHash: response.permHash,
              policyRevision: response.policyRevision,
              securityEpoch: response.securityEpoch,
              isSynthetic: response.isSynthetic ?? null,
              sourceMode: response.sourceMode ?? null,
              requestedFormat: requestedFormat ?? '',
              canonicalOnly,
              storageBackend: response.storageBackend,
              taxonomySha256: response.taxonomySha256 ?? '',
              sigWindow,
              uiPermissions: response.uiPermissions,
              slices: response.slices.map((s) => [
                s.name,
                s.wave,
                s.sha256,
                s.byteSize,
                s.rowCount,
                s.format,
                s.deprecatedLegacy ?? false,
                s.lazyLoad ?? false,
              ]),
              partitions: signedPartitions?.items.map((p) => [p.sliceName, p.month, p.sha256]) ?? [],
            }),
          );
          sendJsonWithEtag(req, res, 200, response, manifestEtag);
          return;
        } catch (error) {
          if (error instanceof CerbosUnavailableError) {
            sendError(res, 503, 'CERBOS_UNAVAILABLE', error.message);
            return;
          }
          if (error instanceof SlicePrunerUnavailableError) {
            sendError(res, 503, 'SLICE_PRUNER_UNAVAILABLE', error.message);
            return;
          }
          if (error instanceof InvalidDrilldownFilterError) {
            sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', error.message);
            return;
          }
          throw error;
        }
      }

      const plainStemToSliceName = new Map<string, string>();
      const slices: SliceManifestItem[] = domainSlices
        .filter((desc) => {
          if (!canonicalOnly) return true;
          const art = findLakeArtifact(desc);
          return desc.deprecatedLegacy !== true && art?.deprecatedLegacy !== true;
        })
        .map((desc) => {
          const lakeArtifact = findLakeArtifact(desc);
          const resolved = resolveManifestSliceArtifact(
            desc,
            lakeArtifact,
            requestedFormat,
          );
          plainStemToSliceName.set(stripArtifactExtension(resolved.artifactPath), desc.name);
          const signed = signEdgeSliceUrl({
            domainId: domainExtension.domainId,
            dataVersion,
            artifactPath: resolved.artifactPath,
            securityEpoch: authed.session.securityEpoch,
            permHash: manifestPermHash,
            policyRevision: manifestPolicyRevision,
            ttlSeconds: edgeSignatureTtlSeconds,
            signingKey: edgeSigningKey,
            nowSec: currentSec,
            pathStyle: dcdnConfig.edgeSlicePathStyle,
          });
          return {
            name: desc.name,
            wave: desc.wave,
            rowCount: resolved.rowCount,
            byteSize: resolved.byteSize,
            sha256: resolved.sha256,
            url: signed.url,
            format: resolved.format,
            expiresAt: signed.expiresAt,
            ...(desc.warmupTier !== undefined ? { warmupTier: desc.warmupTier } : {}),
            ...(desc.edgeCacheable !== undefined ? { edgeCacheable: desc.edgeCacheable } : {}),
            ...buildManifestSliceMetadata(desc, lakeArtifact),
          };
        });

      let plainPartitions: DatasetManifestPartitions | undefined;
      if (manifest?.partitions?.items && manifest.partitions.items.length > 0) {
        const items: SlicePartitionManifestItem[] = [];
        for (const part of manifest.partitions.items) {
          const sliceName = plainStemToSliceName.get(stripArtifactExtension(part.artifact));
          if (!sliceName) continue;
          const signedPart = signEdgeSliceUrl({
            domainId: domainExtension.domainId,
            dataVersion,
            artifactPath: part.path,
            securityEpoch: authed.session.securityEpoch,
            permHash: manifestPermHash,
            policyRevision: manifestPolicyRevision,
            ttlSeconds: edgeSignatureTtlSeconds,
            signingKey: edgeSigningKey,
            nowSec: currentSec,
            pathStyle: dcdnConfig.edgeSlicePathStyle,
          });
          items.push({
            sliceName,
            artifact: part.artifact,
            month: part.month,
            path: part.path,
            rowCount: part.rowCount,
            byteSize: part.byteSize,
            sha256: part.sha256,
            url: signedPart.url,
          });
        }
        if (items.length > 0) {
          plainPartitions = {
            schemaVersion: 1,
            partitionBy: manifest.partitions.partitionBy,
            items,
          };
        }
      }

      const resolvedIsSynthetic = manifest?.isSynthetic ?? pointer?.isSynthetic;
      const resolvedSourceMode = manifest?.sourceMode ?? pointer?.sourceMode;
      const response: DatasetManifestResponse = {
        domainId: domainExtension.domainId,
        dataVersion,
        permHash: manifestPermHash,
        generatedAt: manifest?.generatedAt ?? new Date(0).toISOString(),
        slices,
        securityEpoch: authed.session.securityEpoch,
        policyRevision: manifestPolicyRevision,
        storageBackend,
        ...(resolvedIsSynthetic !== undefined ? { isSynthetic: resolvedIsSynthetic } : {}),
        ...(resolvedSourceMode !== undefined ? { sourceMode: resolvedSourceMode } : {}),
        ...(manifest?.taxonomyManifest
          ? {
              taxonomyUrl: '/api/datasets/taxonomy',
              taxonomySha256: manifest.taxonomyManifest.sha256,
            }
          : {}),
        ...(plainPartitions ? { partitions: plainPartitions } : {}),
      };
      const sigWindow = Math.floor(
        currentSec / Math.max(1, Math.floor(edgeSignatureTtlSeconds / 2)),
      );
      const manifestEtag = computeWeakEtag(
        JSON.stringify({
          endpoint: 'datasets_manifest_plain',
          userId: authed.session.user.userId,
          domainId: response.domainId,
          dataVersion: response.dataVersion,
          permHash: response.permHash,
          policyRevision: response.policyRevision,
          securityEpoch: response.securityEpoch,
          isSynthetic: response.isSynthetic ?? null,
          sourceMode: response.sourceMode ?? null,
          requestedFormat: requestedFormat ?? '',
          canonicalOnly,
          storageBackend: response.storageBackend,
          taxonomySha256: response.taxonomySha256 ?? '',
          sigWindow,
          slices: response.slices.map((s) => [
            s.name,
            s.wave,
            s.sha256,
            s.byteSize,
            s.rowCount,
            s.format,
            s.deprecatedLegacy ?? false,
            s.lazyLoad ?? false,
          ]),
          partitions: plainPartitions?.items.map((p) => [p.sliceName, p.month, p.sha256]) ?? [],
        }),
      );
      sendJsonWithEtag(req, res, 200, response, manifestEtag);
      return;
    }

    if (method === 'GET' && path === '/api/datasets/taxonomy') {
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }

      if (authed.epochState.killSwitchActive) {
        sendError(
          res,
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active; dataset taxonomy reads are halted',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      if (cerbosActive) {
        const built = await buildEffectivePrincipal(authed.session, {
          policyRevision: authed.epochState.policyRevision,
        });
        if (!built.allowed) {
          sendError(res, 403, 'FORBIDDEN', 'User account is inactive in organization directory');
          return;
        }
      }

      try {
        const taxonomy: DatasetTaxonomyManifest | null =
          await pointerAdapter.readActiveTaxonomyAsync(domainExtension.domainId);
        if (!taxonomy) {
          sendError(
            res,
            404,
            'SLICE_NOT_FOUND',
            'Dataset taxonomy manifest not found for active release',
          );
          return;
        }

        await auditLogger.logEvent({
          actorUserId: authed.session.user.userId,
          eventAction: 'TAXONOMY_READ',
          channel: 'WEB',
          resourceKind: 'bi_dashboard',
          permHash: authed.session.permHash,
          decision: 'ALLOW',
          detail: {
            domainId: domainExtension.domainId,
            dataVersion: taxonomy.dataVersion,
            securityEpoch: authed.session.securityEpoch,
            storageBackend: taxonomy.storageBackend ?? pointerAdapter.getStorageBackend(),
          },
        });

        const taxonomyEtag = computeWeakEtag(
          JSON.stringify({
            endpoint: 'datasets_taxonomy',
            userId: authed.session.user.userId,
            policyRevision: authed.epochState.policyRevision,
            securityEpoch: authed.session.securityEpoch,
            domainId: domainExtension.domainId,
            dataVersion: taxonomy.dataVersion,
            generatedAt: taxonomy.generatedAt,
            taxonomy,
          }),
        );
        sendJsonWithEtag(req, res, 200, taxonomy, taxonomyEtag);
        return;
      } catch (error) {
        if (error instanceof ManifestIntegrityError || error instanceof UnsafeStorageKeyError) {
          sendError(res, 503, 'MANIFEST_INTEGRITY_ERROR', error.message);
          return;
        }
        if (error instanceof ObjectStorageError) {
          sendError(res, 503, 'OBJECT_STORAGE_UNAVAILABLE', error.message);
          return;
        }
        throw error;
      }
    }

    const rawPath = rawUrl.split('?')[0] ?? '/';
    const isSliceRoute =
      path === '/slices' ||
      path.startsWith('/slices/') ||
      rawPath === '/slices' ||
      rawPath.startsWith('/slices/');
    if (isSliceRoute) {
      const logSliceDenied = async (input: {
        readonly actorUserId: string | null;
        readonly permHash: string | null;
        readonly reason: string;
        readonly code: ErrorCode;
        readonly domainId: string | null;
        readonly dataVersion: string | null;
        readonly artifactPath: string | null;
      }): Promise<void> => {
        await auditLogger.logEvent({
          actorUserId: input.actorUserId,
          eventAction: 'SLICE_ACCESS_DENIED',
          channel: 'WEB',
          resourceKind: 'lake_slice',
          permHash: input.permHash,
          decision: 'DENY',
          detail: {
            reason: input.reason,
            code: input.code,
            domainId: input.domainId,
            dataVersion: input.dataVersion,
            artifactPath: input.artifactPath,
          },
        });
      };

      const hasNonEmptyHeader = (val: string | readonly string[] | undefined): boolean => {
        if (typeof val === 'string') {
          return val.trim().length > 0;
        }
        if (Array.isArray(val)) {
          return val.some((entry) => typeof entry === 'string' && entry.trim().length > 0);
        }
        return false;
      };
      const hasAnyCookieOrAuthHeader =
        hasNonEmptyHeader(req.headers.cookie) ||
        hasNonEmptyHeader(req.headers.cookie2) ||
        hasNonEmptyHeader(req.headers.authorization) ||
        hasNonEmptyHeader(req.headers['proxy-authorization']) ||
        hasNonEmptyHeader(req.headers['x-session-token']);

      if (method !== 'GET' && method !== 'HEAD') {
        dcdnMetrics.record({
          timestampMs: nowMs(),
          method,
          pathStyle: 'unknown',
          domainId: null,
          dataVersion: null,
          artifactPath: rawPath,
          outcome: 'deny',
          code: 'DCDN_ROUTE_REJECTED',
          reason: 'method_not_allowed',
          cachePolicy: 'bypass-private',
        });
        await logSliceDenied({
          actorUserId: null,
          permHash: null,
          reason: 'method_not_allowed',
          code: 'DCDN_ROUTE_REJECTED',
          domainId: null,
          dataVersion: null,
          artifactPath: rawPath,
        });
        sendError(
          res,
          405,
          'DCDN_ROUTE_REJECTED',
          `Method ${method} is not allowed on slice routes`,
          undefined,
          sliceSecurityHeaders,
        );
        return;
      }

      const epochState = await syncControlPlaneEpoch();
      const effectiveEpoch = Math.max(epochState.globalEpoch, sessionStore.currentSecurityEpoch);
      const registeredArtifacts = buildStemPairedArtifacts(domainSlices);
      if (rawUrl.includes('/partitions/')) {
        try {
          const activeManifestForPartitions = await pointerAdapter.readActiveManifestAsync(
            domainExtension.domainId,
          );
          if (activeManifestForPartitions?.partitions?.items) {
            const registeredStems = new Set(
              domainSlices.map((s) => stripArtifactExtension(s.lakeArtifact)),
            );
            for (const part of activeManifestForPartitions.partitions.items) {
              const parentStem = resolvePartitionParentStem(part.path);
              if (parentStem && registeredStems.has(parentStem)) {
                registeredArtifacts.add(part.path);
              }
            }
          }
        } catch (err) {
          if (err instanceof ManifestIntegrityError) {
            sendError(res, 503, 'MANIFEST_INTEGRITY_ERROR', err.message);
            return;
          }
          throw err;
        }
      }
      const activePointer = dcdnConfig.enforceActiveVersion
        ? await readActivePointer()
        : null;
      const expectedDataVersion = dcdnConfig.enforceActiveVersion
        ? activePointer?.activeVersion && activePointer.activeVersion !== 'uninitialized'
          ? activePointer.activeVersion
          : 'uninitialized'
        : undefined;

      const verifyResult = await verifyEdgeSliceRequest({
        method,
        rawUrl,
        currentSecurityEpoch: effectiveEpoch,
        killSwitchActive: epochState.killSwitchActive,
        signingKey: edgeSigningKey,
        expectedDomainId: domainExtension.domainId,
        expectedDataVersion,
        registeredArtifacts,
        nowSec: Math.floor(nowMs() / 1000),
      });

      if (!verifyResult.ok) {
        dcdnMetrics.record({
          timestampMs: nowMs(),
          method,
          pathStyle: verifyResult.pathStyle,
          domainId: verifyResult.domainId,
          dataVersion: verifyResult.dataVersion,
          artifactPath: verifyResult.artifactPath,
          outcome: 'deny',
          code: verifyResult.code,
          reason: verifyResult.reason,
          cachePolicy: 'bypass-private',
        });
        await logSliceDenied({
          actorUserId: null,
          permHash: null,
          reason: verifyResult.reason,
          code: verifyResult.code,
          domainId: verifyResult.domainId,
          dataVersion: verifyResult.dataVersion,
          artifactPath: verifyResult.artifactPath,
        });
        const errorHeaders =
          dcdnConfig.enabled || verifyResult.pathStyle === 'version_prefix'
            ? buildEdgeSliceResponseHeaders({
                cacheableAtEdge: false,
                hasRequestAuthOrCookie: hasAnyCookieOrAuthHeader,
                isError: true,
                policy: dcdnPolicy,
                ...(verifyResult.dataVersion ? { dataVersion: verifyResult.dataVersion } : {}),
              })
            : sliceSecurityHeaders;
        sendError(
          res,
          verifyResult.statusCode,
          verifyResult.code,
          verifyResult.message,
          verifyResult.action,
          errorHeaders,
        );
        return;
      }

      const reqDomainId = verifyResult.domainId;
      const reqDataVersion = verifyResult.dataVersion;
      const artifactRelPath = verifyResult.artifactPath;
      const dcdnActiveForRequest =
        dcdnConfig.enabled || verifyResult.pathStyle === 'version_prefix';
      const sigResult = {
        ok: true as const,
        ep: verifyResult.ep,
        exp: verifyResult.exp,
        permHash: verifyResult.permHash,
        pr: verifyResult.pr,
      };
      const getErrorHeaders = (): Record<string, string> =>
        dcdnActiveForRequest
          ? buildEdgeSliceResponseHeaders({
              cacheableAtEdge: false,
              hasRequestAuthOrCookie: hasAnyCookieOrAuthHeader,
              isError: true,
              policy: dcdnPolicy,
              dataVersion: reqDataVersion,
              canonicalCacheKey: verifyResult.canonicalPath,
            })
          : sliceSecurityHeaders;
      const recordPostVerifyDeny = (code: ErrorCode, reason: string): void => {
        dcdnMetrics.record({
          timestampMs: nowMs(),
          method,
          pathStyle: verifyResult.pathStyle,
          domainId: reqDomainId,
          dataVersion: reqDataVersion,
          artifactPath: artifactRelPath,
          outcome: 'deny',
          code,
          reason,
          cachePolicy: 'bypass-private',
        });
      };
      const writeSliceSuccessResponse = (
        bytes: Uint8Array,
        contentType: string,
        cacheableAtEdge: boolean,
      ): void => {
        const baseResponseHeaders = dcdnActiveForRequest
          ? buildEdgeSliceResponseHeaders({
              cacheableAtEdge,
              hasRequestAuthOrCookie: hasAnyCookieOrAuthHeader,
              isError: false,
              policy: dcdnPolicy,
              dataVersion: reqDataVersion,
              canonicalCacheKey: verifyResult.canonicalPath,
            })
          : sliceSecurityHeaders;
        const responseHeaders: Record<string, string> = { ...baseResponseHeaders };
        if (!cacheableAtEdge || hasAnyCookieOrAuthHeader) {
          responseHeaders.vary = mergeVaryHeader(
            mergeVaryHeader(responseHeaders.vary ?? responseHeaders.Vary, 'Cookie'),
            'Authorization',
          );
          if ('Vary' in responseHeaders) {
            delete responseHeaders.Vary;
          }
        }
        const payloadSha256 = createHash('sha256').update(bytes).digest('hex');
        const sliceEtag = computeWeakEtag(
          JSON.stringify({
            endpoint: 'slice',
            domainId: reqDomainId,
            dataVersion: reqDataVersion,
            artifactPath: artifactRelPath,
            permHash: sigResult.permHash,
            policyRevision: epochState.policyRevision,
            userId: optionalActorUserId ?? '',
            sha256: payloadSha256,
          }),
        );
        const cachePolicy =
          dcdnActiveForRequest && cacheableAtEdge && !hasAnyCookieOrAuthHeader
            ? 'edge-immutable'
            : 'bypass-private';
        dcdnMetrics.record({
          timestampMs: nowMs(),
          method,
          pathStyle: verifyResult.pathStyle,
          domainId: reqDomainId,
          dataVersion: reqDataVersion,
          artifactPath: artifactRelPath,
          outcome: 'allow',
          cachePolicy,
        });
        if (matchesIfNoneMatch(req.headers['if-none-match'], sliceEtag)) {
          res.writeHead(304, {
            etag: sliceEtag,
            ...responseHeaders,
          });
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-type': contentType,
          'content-length': String(bytes.byteLength),
          etag: sliceEtag,
          ...responseHeaders,
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          res.end(bytes);
        }
      };

      const reqCookies = parseCookieHeader(req.headers.cookie);
      const hasSessionCookie =
        reqCookies[sessionCookieName] !== undefined && reqCookies[sessionCookieName]!.length > 0;
      const hasAuthHeader =
        typeof req.headers.authorization === 'string' && req.headers.authorization.trim().length > 0;
      let optionalActorUserId: string | null = null;
      let optionalSession: PlatformSession | null = null;

      if (hasSessionCookie || hasAuthHeader) {
        const { auth, epochState: authedEpoch } = await authenticateWithControlPlane(req);
        if (!auth.ok) {
          const denyCode: ErrorCode =
            auth.code === 'KILL_SWITCH_ACTIVE' ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED';
          recordPostVerifyDeny(denyCode, auth.code);
          await logSliceDenied({
            actorUserId: auth.session?.user.userId ?? null,
            permHash: sigResult.permHash,
            reason: auth.code,
            code: denyCode,
            domainId: reqDomainId,
            dataVersion: reqDataVersion,
            artifactPath: artifactRelPath,
          });
          sendError(
            res,
            403,
            denyCode,
            auth.message,
            'PURGE_LOCAL_CACHE',
            getErrorHeaders(),
          );
          return;
        }
        optionalSession = auth.session;
        optionalActorUserId = auth.session.user.userId;
        const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(auth.session.user);
        if (!effectiveIdentity.allowed) {
          sessionStore.revokeUserSessions(optionalActorUserId);
          await controlPlaneStore.revokeUserSessions(optionalActorUserId, 'ORG_USER_INACTIVE');
          await sessionBridge?.flush();
          recordPostVerifyDeny('SESSION_REVOKED', effectiveIdentity.reason ?? 'user_inactive');
          await logSliceDenied({
            actorUserId: optionalActorUserId,
            permHash: sigResult.permHash,
            reason: effectiveIdentity.reason ?? 'user_inactive',
            code: 'SESSION_REVOKED',
            domainId: reqDomainId,
            dataVersion: reqDataVersion,
            artifactPath: artifactRelPath,
          });
          sendError(
            res,
            403,
            'SESSION_REVOKED',
            'User account is inactive in organization directory',
            'PURGE_LOCAL_CACHE',
            getErrorHeaders(),
          );
          return;
        }
        if (!(await enforceLoginAllowlistForSession(res, auth.session, getErrorHeaders()))) {
          recordPostVerifyDeny('LOGIN_NOT_ALLOWED', 'excluded_by_login_allowlist');
          return;
        }
        const livePolicyRevision = Math.max(
          epochState.policyRevision,
          authedEpoch.policyRevision,
          sessionStore.policyRevision ?? authedEpoch.policyRevision,
        );
        const liveRbacSlice = isGuestSession(auth.session)
          ? { identity: auth.session.user, isAssignedAdmin: false, isAdmin: false }
          : await resolveIdentityWithRbacAdmin(effectiveIdentity.identity);
        const slicePermHashUser = isGuestSession(auth.session)
          ? auth.session.user
          : liveRbacSlice.isAdmin
            ? liveRbacSlice.identity
            : effectiveIdentity.identity;
        const sliceRoleMatchesSession =
          auth.session.user.roles.includes('platform_admin') === liveRbacSlice.isAdmin;
        const livePermHash =
          isGuestSession(auth.session) ||
          (livePolicyRevision === authedEpoch.policyRevision &&
            sliceRoleMatchesSession &&
            auth.session.user.departmentId === slicePermHashUser.departmentId)
            ? auth.session.permHash
            : computeUserPermHash(slicePermHashUser, livePolicyRevision);
        if (
          livePermHash !== sigResult.permHash ||
          (sigResult.pr !== undefined && sigResult.pr < livePolicyRevision)
        ) {
          const sameUserHashVariants: AuthUserIdentity[] = isGuestSession(auth.session)
            ? [auth.session.user]
            : [
                slicePermHashUser,
                auth.session.user,
                { ...effectiveIdentity.identity, roles: ['platform_user'] },
                { ...effectiveIdentity.identity, roles: ['platform_admin'] },
              ];
          const isStalePolicyRevision =
            (livePermHash === sigResult.permHash &&
              sigResult.pr !== undefined &&
              sigResult.pr < livePolicyRevision) ||
            sameUserHashVariants.some((variant) =>
              isStalePolicyRevisionPermHash({
                candidatePermHash: sigResult.permHash,
                currentPolicyRevision: livePolicyRevision,
                signedPolicyRevision: sigResult.pr,
                computePermHashForRevision: (rev) => computeUserPermHash(variant, rev),
              }),
            );
          if (isStalePolicyRevision) {
            recordPostVerifyDeny('POLICY_REVISION_STALE', 'policy_revision_stale');
            await logSliceDenied({
              actorUserId: optionalActorUserId,
              permHash: sigResult.permHash,
              reason: 'policy_revision_stale',
              code: 'POLICY_REVISION_STALE',
              domainId: reqDomainId,
              dataVersion: reqDataVersion,
              artifactPath: artifactRelPath,
            });
            sendError(
              res,
              409,
              'POLICY_REVISION_STALE',
              'Edge slice permission hash belongs to a superseded policy revision',
              'RELOAD_POLICY',
              getErrorHeaders(),
              {
                policyRevision: livePolicyRevision,
                permHash: livePermHash,
              },
            );
            return;
          }
          recordPostVerifyDeny('SESSION_REVOKED', 'perm_hash_mismatch');
          await logSliceDenied({
            actorUserId: optionalActorUserId,
            permHash: sigResult.permHash,
            reason: 'perm_hash_mismatch',
            code: 'SESSION_REVOKED',
            domainId: reqDomainId,
            dataVersion: reqDataVersion,
            artifactPath: artifactRelPath,
          });
          sendError(
            res,
            403,
            'SESSION_REVOKED',
            'Edge slice permission hash does not match active session',
            'PURGE_LOCAL_CACHE',
            getErrorHeaders(),
          );
          return;
        }
      } else if (sigResult.pr !== undefined && sigResult.pr < epochState.policyRevision) {
        recordPostVerifyDeny('POLICY_REVISION_STALE', 'policy_revision_stale');
        await logSliceDenied({
          actorUserId: null,
          permHash: sigResult.permHash,
          reason: 'policy_revision_stale',
          code: 'POLICY_REVISION_STALE',
          domainId: reqDomainId,
          dataVersion: reqDataVersion,
          artifactPath: artifactRelPath,
        });
        sendError(
          res,
          409,
          'POLICY_REVISION_STALE',
          'Edge slice signature belongs to a superseded policy revision',
          'RELOAD_POLICY',
          getErrorHeaders(),
          {
            policyRevision: epochState.policyRevision,
          },
        );
        return;
      }

      const targetStem =
        resolvePartitionParentStem(artifactRelPath) ?? stripArtifactExtension(artifactRelPath);
      const matchingDescriptors = domainSlices.filter(
        (s) =>
          s.lakeArtifact === artifactRelPath || stripArtifactExtension(s.lakeArtifact) === targetStem,
      );
      const matchingLayer2 = matchingDescriptors.filter(isLayer2SliceDescriptor);
      let isLayer1Cacheable =
        matchingLayer2.length === 0 &&
        !matchingDescriptors.some((d) => d.edgeCacheable === false);
      const sliceContentType = artifactRelPath.endsWith('.parquet')
        ? 'application/vnd.apache.parquet'
        : 'application/json; charset=utf-8';

      if (cerbosActive && authorizer) {
        const cacheKey = `${reqDomainId}:${reqDataVersion}:${sigResult.permHash}:${artifactRelPath}`;
        const catalog = getPermissionsCatalog();
        let builtForSlice:
          | {
              readonly allowed: boolean;
              readonly principal: CerbosPrincipal;
              readonly reason?: 'user_inactive';
            }
          | null = null;
        let matchingExprDescriptors: NonNullable<ApiDomainExtension['slices']>[number][] = [];
        let matchingRestrictedDescriptors: NonNullable<ApiDomainExtension['slices']>[number][] = [];
        let dsPermsForSlice: Readonly<Record<string, EffectiveDataSourcePermission>> | null = null;
        let effectivePermsForSlice: EffectivePermissionsResponse | null = null;
        let isManagedNonAdminForSlice = false;
        let resolvedAllowedColumnsForSlice: readonly string[] | null = null;
        let resolvedExcludedColumnsForSlice: readonly string[] | null = null;
        let hasHookFilterForSlice = false;

        if (optionalSession !== null) {
          builtForSlice = await buildEffectivePrincipal(optionalSession);
          if (!builtForSlice.allowed) {
            if (matchingLayer2.length > 0) {
              recordPostVerifyDeny('FORBIDDEN', 'user_inactive');
              await logSliceDenied({
                actorUserId: optionalActorUserId,
                permHash: sigResult.permHash,
                reason: 'user_inactive',
                code: 'FORBIDDEN',
                domainId: reqDomainId,
                dataVersion: reqDataVersion,
                artifactPath: artifactRelPath,
              });
              sendError(
                res,
                403,
                'FORBIDDEN',
                'User account is inactive in organization directory',
                undefined,
                getErrorHeaders(),
              );
              return;
            }
          } else {
            dsPermsForSlice = extractPrincipalDataSourcePermissions(builtForSlice.principal);
            effectivePermsForSlice = extractInternalEffectivePermissions(builtForSlice.principal);
            isManagedNonAdminForSlice =
              Boolean(effectivePermsForSlice) &&
              !builtForSlice.principal.roles.includes('platform_admin') &&
              builtForSlice.principal.attr.custom?.isGuest !== true;
            matchingExprDescriptors = matchingDescriptors.filter(
              (d) =>
                hasActiveDataSourceExpressions(dsPermsForSlice, {
                  catalog,
                  dataSourceCatalog: domainExtension.dataSourceCatalog,
                  sliceName: d.name,
                  targetKind: d.targetKind,
                  layer: isLayer2SliceDescriptor(d) ? 'layer2_row' : 'layer1_summary',
                }) ||
                hasScopedDataSourcePolicy(dsPermsForSlice, {
                  catalog,
                  dataSourceCatalog: domainExtension.dataSourceCatalog,
                  sliceName: d.name,
                  targetKind: d.targetKind,
                  layer: isLayer2SliceDescriptor(d) ? 'layer2_row' : 'layer1_summary',
                  principal: builtForSlice!.principal,
                }),
            );
            for (const d of matchingDescriptors) {
              const hookDs = isManagedNonAdminForSlice
                ? findDataSourceCatalogHookForSlice(d.name)
                : undefined;
              const hookDenied =
                Boolean(hookDs?.authorizeAccess) &&
                !hookDs!.authorizeAccess!({
                  principal: builtForSlice.principal,
                  effectivePermissions: effectivePermsForSlice,
                });
              if (hookDenied && isLayer2SliceDescriptor(d)) {
                recordPostVerifyDeny('FORBIDDEN', 'policy_denied');
                await logSliceDenied({
                  actorUserId: optionalActorUserId,
                  permHash: sigResult.permHash,
                  reason: 'policy_denied',
                  code: 'FORBIDDEN',
                  domainId: reqDomainId,
                  dataVersion: reqDataVersion,
                  artifactPath: artifactRelPath,
                });
                sendError(
                  res,
                  403,
                  'FORBIDDEN',
                  'Slice access denied by data source authorization policy',
                  undefined,
                  getErrorHeaders(),
                );
                return;
              }
              const colPerms = resolveAllowedColumnsForSlice(dsPermsForSlice, {
                catalog,
                dataSourceCatalog: domainExtension.dataSourceCatalog,
                sliceName: d.name,
                targetKind: d.targetKind,
                principal: builtForSlice.principal,
                effectivePermissions: effectivePermsForSlice,
              });
              if (colPerms.denied) {
                recordPostVerifyDeny('FORBIDDEN', 'no_readable_fields');
                await logSliceDenied({
                  actorUserId: optionalActorUserId,
                  permHash: sigResult.permHash,
                  reason: 'no_readable_fields',
                  code: 'FORBIDDEN',
                  domainId: reqDomainId,
                  dataVersion: reqDataVersion,
                  artifactPath: artifactRelPath,
                });
                sendError(
                  res,
                  403,
                  'FORBIDDEN',
                  'Slice access denied because no readable fields are permitted',
                  undefined,
                  getErrorHeaders(),
                );
                return;
              }
              if (colPerms.restricted && colPerms.allowedColumns) {
                resolvedAllowedColumnsForSlice =
                  resolvedAllowedColumnsForSlice === null
                    ? colPerms.allowedColumns
                    : resolvedAllowedColumnsForSlice.filter((c) =>
                        colPerms.allowedColumns!.some((o) => o.toLowerCase() === c.toLowerCase()),
                      );
                matchingRestrictedDescriptors.push(d);
              }
              if (colPerms.restricted && colPerms.excludedColumns && colPerms.excludedColumns.length > 0) {
                resolvedExcludedColumnsForSlice =
                  resolvedExcludedColumnsForSlice === null
                    ? [...colPerms.excludedColumns]
                    : Array.from(new Set([...resolvedExcludedColumnsForSlice, ...colPerms.excludedColumns]));
                if (!matchingRestrictedDescriptors.includes(d)) {
                  matchingRestrictedDescriptors.push(d);
                }
              }
              if (
                hookDs?.filterRowsByPrincipal ||
                (hookDs?.getParquetValueRemaps &&
                  hookDs.getParquetValueRemaps({
                    principal: builtForSlice.principal,
                    effectivePermissions: effectivePermsForSlice,
                  }).length > 0) ||
                hookDenied
              ) {
                hasHookFilterForSlice = true;
                if (!matchingRestrictedDescriptors.includes(d)) {
                  matchingRestrictedDescriptors.push(d);
                }
              }
            }
          }
        }

        const cachedWithoutSession =
          optionalSession === null && matchingLayer2.length === 0
            ? getPrunedSliceCache(cacheKey, epochState.policyRevision)
            : null;
        let hasSavedExpressionRuleForLayer1Slice = false;
        if (
          optionalSession === null &&
          matchingLayer2.length === 0 &&
          cachedWithoutSession === null &&
          matchingDescriptors.length > 0
        ) {
          const rawSavedConfig = await controlPlaneStore.getPermissionsConfig(
            domainExtension.domainId,
          );
          const effectiveLayer1Config = rawSavedConfig
            ? normalizePermissionsPolicyConfig(rawSavedConfig, catalog)
            : rt.hasCustomDefaultPermissionsHook ||
                (!domainExtension.cerbos && hasDomainPermissionsCatalog)
              ? rt.createRuntimeDefaultPermissionsConfig(catalog)
              : null;
          if (effectiveLayer1Config) {
            const savedConfig = effectiveLayer1Config;
            if (matchingDescriptors.some((d) => Boolean(findDataSourceCatalogHookForSlice(d.name)))) {
              hasSavedExpressionRuleForLayer1Slice = true;
            }
            const targetedDsKeys = new Set<string>();
            for (const d of matchingDescriptors) {
              const matchedForDesc = resolveMatchingCatalogDataSources({
                catalog,
                dataSourceCatalog: domainExtension.dataSourceCatalog,
                sliceName: d.name,
                targetKind: d.targetKind,
                layer: isLayer2SliceDescriptor(d) ? 'layer2_row' : 'layer1_summary',
              });
              for (const ds of matchedForDesc) {
                targetedDsKeys.add(ds.key);
              }
            }
            const dsMetaByKey = new Map(catalog.dataSources.map((ds) => [ds.key, ds] as const));
            const dsPolicies = savedConfig.dataSourcePolicies;
            const checkPolicySet = (
              set: Partial<DataSourcePolicySet> | undefined,
            ): boolean => {
              if (!set) return false;
              for (const dsKey of targetedDsKeys) {
                const rule = set[dsKey];
                if (
                  rule &&
                  (isExpressionLikeDataSourceRule(rule, dsMetaByKey.get(dsKey), catalog) ||
                    ('fieldPermissions' in rule && rule.fieldPermissions?.mode === 'custom') ||
                    ('enabled' in rule &&
                      (rule.enabled === false || rule.recordScope?.kind !== 'all')) ||
                    ('mode' in rule && rule.mode !== 'all'))
                ) {
                  return true;
                }
              }
              return false;
            };
            const configuredRules = savedConfig.rules ?? [];
            const hasV3Layer1Enforcement =
              targetedDsKeys.size > 0 &&
              (configuredRules.length === 0 ||
                !configuredRules.some((rule) => rule.enabled !== false) ||
                configuredRules.some((rule) => !rule.sourceOrigin));
            if (
              hasV3Layer1Enforcement ||
              checkPolicySet(dsPolicies.defaultRules) ||
              Object.values(dsPolicies.roleRules ?? {}).some((set) => checkPolicySet(set)) ||
              Object.values(dsPolicies.deptRules ?? {}).some((set) => checkPolicySet(set)) ||
              Object.values(dsPolicies.userOverrides ?? {}).some((set) => checkPolicySet(set)) ||
              configuredRules.some(
                (rule) => rule.enabled !== false && checkPolicySet(rule.dataSourcePolicies),
              )
            ) {
              hasSavedExpressionRuleForLayer1Slice = true;
            }
          }
        }
        const shouldEnforcePrune =
          matchingLayer2.length > 0 ||
          matchingExprDescriptors.length > 0 ||
          matchingRestrictedDescriptors.length > 0 ||
          (cachedWithoutSession !== null && cachedWithoutSession.conditional) ||
          hasSavedExpressionRuleForLayer1Slice;

        if (shouldEnforcePrune) {
          const activeDescriptors =
            matchingLayer2.length > 0
              ? matchingLayer2
              : matchingExprDescriptors.length > 0
                ? matchingExprDescriptors
                : matchingRestrictedDescriptors.length > 0
                  ? matchingRestrictedDescriptors
                  : matchingDescriptors.slice(0, 1);
          const anyActiveExpr =
            matchingExprDescriptors.length > 0 ||
            matchingRestrictedDescriptors.length > 0 ||
            Boolean(cachedWithoutSession?.dataSourceExpressionsHash);
          if (anyActiveExpr) {
            isLayer1Cacheable = false;
          }

          let sliceAllowed = false;
          let isConditional = true;
          let sliceLayer: 'layer1_summary' | 'layer2_row' =
            matchingLayer2.length > 0 ? 'layer2_row' : 'layer1_summary';
          let targetKind = activeDescriptors[0]?.targetKind ?? '';
          let primarySliceName = activeDescriptors[0]?.name;
          let baseCerbosWhere: CompiledDuckDbWhere = { allowed: false, sql: '1 = 0', params: [] };
          let effectiveWhere: CompiledDuckDbWhere = { allowed: false, sql: '1 = 0', params: [] };
          let dsExprHash: string | undefined;
          let effectiveWhereHash = computeEffectiveSliceWhereHash(effectiveWhere);
          let effectivePlan: CerbosPlanInput = { kind: 'KIND_ALWAYS_DENIED' };
          let cachedBytes: Uint8Array | null = null;
          let effectivePrincipal: CerbosPrincipal | undefined = builtForSlice?.principal;
          let effectiveDsPerms: Readonly<Record<string, EffectiveDataSourcePermission>> | undefined =
            dsPermsForSlice ?? undefined;
          let effectiveAllowedColumns: readonly string[] | null | undefined =
            resolvedAllowedColumnsForSlice;
          let effectiveExcludedColumns: readonly string[] | null | undefined =
            resolvedExcludedColumnsForSlice;
          let effectivePermsResolved: EffectivePermissionsResponse | null | undefined =
            effectivePermsForSlice;

          if (optionalSession !== null && builtForSlice) {
            if (!builtForSlice.allowed) {
              recordPostVerifyDeny('FORBIDDEN', 'user_inactive');
              await logSliceDenied({
                actorUserId: optionalActorUserId,
                permHash: sigResult.permHash,
                reason: 'user_inactive',
                code: 'FORBIDDEN',
                domainId: reqDomainId,
                dataVersion: reqDataVersion,
                artifactPath: artifactRelPath,
              });
              sendError(
                res,
                403,
                'FORBIDDEN',
                'User account is inactive in organization directory',
                undefined,
                getErrorHeaders(),
              );
              return;
            }

            try {
              const authzResult = await authorizer.evaluateManifestAuthz(
                builtForSlice.principal,
                activeDescriptors,
                domainColumnWhitelists,
                defaultMenus,
              );
              const allAllowed =
                authzResult.slices.length === activeDescriptors.length &&
                authzResult.slices.every(
                  (s) => s.allowed && s.compiledWhere.sql.trim() !== '1 = 0',
                );
              if (!allAllowed) {
                recordPostVerifyDeny('FORBIDDEN', 'cerbos_layer2_denied');
                await logSliceDenied({
                  actorUserId: optionalActorUserId,
                  permHash: sigResult.permHash,
                  reason: 'cerbos_layer2_denied',
                  code: 'FORBIDDEN',
                  domainId: reqDomainId,
                  dataVersion: reqDataVersion,
                  artifactPath: artifactRelPath,
                });
                sendError(
                  res,
                  403,
                  'FORBIDDEN',
                  'Layer 2 slice access denied by authorization policy',
                  undefined,
                  getErrorHeaders(),
                );
                return;
              }

              baseCerbosWhere =
                authzResult.baseSliceWheres?.[activeDescriptors[0]!.name] ??
                authzResult.slices[0]!.compiledWhere;
              effectivePlan = authzResult.plans?.[activeDescriptors[0]!.name] ?? {
                kind: 'KIND_ALWAYS_DENIED',
              };
              for (let idx = 1; idx < activeDescriptors.length; idx += 1) {
                const desc = activeDescriptors[idx]!;
                const summary = authzResult.slices[idx]!;
                baseCerbosWhere = intersectCompiledWhere(
                  baseCerbosWhere,
                  authzResult.baseSliceWheres?.[desc.name] ?? summary.compiledWhere,
                );
                effectivePlan = intersectCerbosPlans(
                  effectivePlan,
                  authzResult.plans?.[desc.name] ?? { kind: 'KIND_ALWAYS_DENIED' },
                );
              }
              effectiveWhere = baseCerbosWhere;
              for (const desc of activeDescriptors) {
                const descLayer: 'layer1_summary' | 'layer2_row' = isLayer2SliceDescriptor(desc)
                  ? 'layer2_row'
                  : 'layer1_summary';
                const descNeedsV3Rls =
                  pdp instanceof V3PermissionsPdp &&
                  !pdp.hasDeclarativePolicyForResource(desc.targetKind) &&
                  descLayer === 'layer2_row' &&
                  !builtForSlice.principal.roles.includes('platform_admin') &&
                  builtForSlice.principal.attr.custom?.isGuest !== true;
                const descHasExpr =
                  hasActiveDataSourceExpressions(dsPermsForSlice, {
                    catalog,
                    dataSourceCatalog: domainExtension.dataSourceCatalog,
                    sliceName: desc.name,
                    targetKind: desc.targetKind,
                    layer: descLayer,
                  }) ||
                  hasScopedDataSourcePolicy(dsPermsForSlice, {
                    catalog,
                    dataSourceCatalog: domainExtension.dataSourceCatalog,
                    sliceName: desc.name,
                    targetKind: desc.targetKind,
                    layer: descLayer,
                    principal: builtForSlice.principal,
                  }) ||
                  descNeedsV3Rls;
                const descHasHook =
                  isManagedNonAdminForSlice &&
                  Boolean(findDataSourceCatalogHookForSlice(desc.name)?.filterRowsByPrincipal);
                if (descHasExpr || descHasHook) {
                  effectiveWhere = compileEffectiveWhereWithDataSourceExpressions({
                    baseWhere: effectiveWhere,
                    targetKind: desc.targetKind,
                    sliceName: desc.name,
                    layer: descLayer,
                    principal: builtForSlice.principal,
                    forceDomainCompile: descHasHook,
                  });
                }
              }
              if (
                (!hasHookFilterForSlice || matchingExprDescriptors.length > 0) &&
                (!effectiveWhere.allowed || effectiveWhere.sql.trim() === '1 = 0')
              ) {
                recordPostVerifyDeny('FORBIDDEN', 'policy_denied');
                await logSliceDenied({
                  actorUserId: optionalActorUserId,
                  permHash: sigResult.permHash,
                  reason: 'policy_denied',
                  code: 'FORBIDDEN',
                  domainId: reqDomainId,
                  dataVersion: reqDataVersion,
                  artifactPath: artifactRelPath,
                });
                sendError(
                  res,
                  403,
                  'FORBIDDEN',
                  'Slice access denied by data source permission policy',
                  undefined,
                  getErrorHeaders(),
                );
                return;
              }

              sliceAllowed = true;
              const sqlTrimmed = effectiveWhere.sql.trim();
              isConditional =
                anyActiveExpr ||
                resolvedAllowedColumnsForSlice !== null ||
                (resolvedExcludedColumnsForSlice !== null && resolvedExcludedColumnsForSlice.length > 0) ||
                hasHookFilterForSlice ||
                sqlTrimmed !== '1 = 1' ||
                effectiveWhere.params.length > 0;
              dsExprHash = computeSlicePolicyHash({
                dsPerms: dsPermsForSlice,
                hasActiveExpr: matchingExprDescriptors.length > 0,
                allowedColumns: resolvedAllowedColumnsForSlice,
                excludedColumns: resolvedExcludedColumnsForSlice,
                hasHookFilter: hasHookFilterForSlice,
                effectivePermissions: effectivePermsForSlice,
              });
              effectiveWhereHash = computeEffectiveSliceWhereHash(effectiveWhere, dsExprHash);

              const cached = getPrunedSliceCache(
                cacheKey,
                epochState.policyRevision,
                effectiveWhereHash,
              );
              if (cached && cached.allowed && cached.bytes !== null) {
                cachedBytes = cached.bytes;
              }
            } catch (error) {
              if (error instanceof CerbosUnavailableError) {
                recordPostVerifyDeny('CERBOS_UNAVAILABLE', 'cerbos_unavailable');
                sendError(
                  res,
                  503,
                  'CERBOS_UNAVAILABLE',
                  error.message,
                  undefined,
                  getErrorHeaders(),
                );
                return;
              }
              throw error;
            }
          } else {
            const cached =
              cachedWithoutSession ?? getPrunedSliceCache(cacheKey, epochState.policyRevision);
            if (!cached || !cached.allowed) {
              recordPostVerifyDeny('FORBIDDEN', 'layer2_authz_cache_miss_or_denied');
              await logSliceDenied({
                actorUserId: null,
                permHash: sigResult.permHash,
                reason: 'layer2_authz_cache_miss_or_denied',
                code: 'FORBIDDEN',
                domainId: reqDomainId,
                dataVersion: reqDataVersion,
                artifactPath: artifactRelPath,
              });
              sendError(
                res,
                403,
                'FORBIDDEN',
                'Layer 2 slice requires active manifest authorization',
                undefined,
                getErrorHeaders(),
              );
              return;
            }
            sliceAllowed = true;
            isConditional = cached.conditional;
            sliceLayer = cached.layer;
            targetKind = cached.targetKind;
            primarySliceName = cached.sliceName ?? primarySliceName;
            effectiveWhere = cached.compiledWhere;
            baseCerbosWhere = cached.baseCerbosWhere ?? cached.compiledWhere;
            dsExprHash = cached.dataSourceExpressionsHash;
            effectiveWhereHash = cached.whereHash;
            effectivePlan = cached.plan;
            cachedBytes = cached.bytes;
            effectivePrincipal = cached.principal;
            effectiveDsPerms = cached.dataSourcePermissions;
            effectiveAllowedColumns = cached.allowedColumns;
            effectiveExcludedColumns = cached.excludedColumns;
            effectivePermsResolved = cached.effectivePermissions;
            if (cached.dataSourceExpressionsHash) {
              isLayer1Cacheable = false;
            }
          }

          if (sliceAllowed && isConditional) {
            if (cachedBytes !== null) {
              writeSliceSuccessResponse(cachedBytes, sliceContentType, false);
              return;
            }

            const readRes = await readLakeArtifactBytesIfExists(
              reqDomainId,
              reqDataVersion,
              artifactRelPath,
            );
            if (!readRes.ok) {
              recordPostVerifyDeny(readRes.code, readRes.reason);
              await logSliceDenied({
                actorUserId: optionalActorUserId,
                permHash: sigResult.permHash,
                reason: readRes.reason,
                code: readRes.code,
                domainId: reqDomainId,
                dataVersion: reqDataVersion,
                artifactPath: artifactRelPath,
              });
              sendError(
                res,
                readRes.statusCode,
                readRes.code,
                readRes.message,
                undefined,
                getErrorHeaders(),
              );
              return;
            }
            if (!readRes.found) {
              recordPostVerifyDeny('SLICE_NOT_FOUND', 'slice_file_not_found');
              await logSliceDenied({
                actorUserId: optionalActorUserId,
                permHash: sigResult.permHash,
                reason: 'slice_file_not_found',
                code: 'SLICE_NOT_FOUND',
                domainId: reqDomainId,
                dataVersion: reqDataVersion,
                artifactPath: artifactRelPath,
              });
              sendError(
                res,
                404,
                'SLICE_NOT_FOUND',
                'Slice artifact file not found',
                undefined,
                getErrorHeaders(),
              );
              return;
            }

            try {
              const pruned = await pruneConditionalSliceBytes({
                artifactPath: artifactRelPath,
                rawBytes: readRes.bytes,
                targetKind,
                plan: effectivePlan,
                compiledWhere: effectiveWhere,
                baseCerbosWhere,
                viewName: primarySliceName,
                principal: effectivePrincipal,
                sliceName: primarySliceName,
                layer: sliceLayer,
                dataSourcePermissions: effectiveDsPerms,
                ...(effectiveAllowedColumns ? { allowedColumns: effectiveAllowedColumns } : {}),
                ...(effectiveExcludedColumns && effectiveExcludedColumns.length > 0
                  ? { excludedColumns: effectiveExcludedColumns }
                  : {}),
                ...(effectivePermsResolved
                  ? { effectivePermissions: effectivePermsResolved }
                  : {}),
              });
              setPrunedSliceCache(cacheKey, {
                bytes: pruned.bytes,
                rowCount: pruned.rowCount,
                byteSize: pruned.byteSize,
                sha256: pruned.sha256,
                layer: sliceLayer,
                allowed: true,
                conditional: true,
                targetKind,
                ...(primarySliceName !== undefined ? { sliceName: primarySliceName } : {}),
                compiledWhere: effectiveWhere,
                baseCerbosWhere,
                whereHash: effectiveWhereHash,
                ...(dsExprHash !== undefined ? { dataSourceExpressionsHash: dsExprHash } : {}),
                ...(effectiveAllowedColumns ? { allowedColumns: effectiveAllowedColumns } : {}),
                ...(effectiveExcludedColumns && effectiveExcludedColumns.length > 0
                  ? { excludedColumns: effectiveExcludedColumns }
                  : {}),
                ...(effectivePermsResolved
                  ? { effectivePermissions: effectivePermsResolved }
                  : {}),
                ...(effectivePrincipal ? { principal: effectivePrincipal } : {}),
                ...(effectiveDsPerms ? { dataSourcePermissions: effectiveDsPerms } : {}),
                plan: effectivePlan,
                policyRevision: epochState.policyRevision,
                expiresAtMs: nowMs() + edgeSignatureTtlSeconds * 1000,
              });
              writeSliceSuccessResponse(pruned.bytes, sliceContentType, false);
              return;
            } catch (error) {
              if (error instanceof SlicePrunerUnavailableError) {
                recordPostVerifyDeny('SLICE_PRUNER_UNAVAILABLE', 'slice_pruner_unavailable');
                sendError(
                  res,
                  503,
                  'SLICE_PRUNER_UNAVAILABLE',
                  error.message,
                  undefined,
                  getErrorHeaders(),
                );
                return;
              }
              if (error instanceof InvalidDrilldownFilterError) {
                recordPostVerifyDeny('INVALID_DRILLDOWN_FILTER', 'invalid_drilldown_filter');
                sendError(
                  res,
                  400,
                  'INVALID_DRILLDOWN_FILTER',
                  error.message,
                  undefined,
                  getErrorHeaders(),
                );
                return;
              }
              throw error;
            }
          }
        }
      }

      if (objectStorage) {
        try {
          const objectBytes = await pointerAdapter.readSliceObjectAsync(
            reqDomainId,
            reqDataVersion,
            artifactRelPath,
          );
          await verifyObjectStorageSliceAgainstManifest(
            reqDomainId,
            reqDataVersion,
            artifactRelPath,
            objectBytes,
          );
          const contentType = artifactRelPath.endsWith('.parquet')
            ? 'application/vnd.apache.parquet'
            : 'application/json; charset=utf-8';
          writeSliceSuccessResponse(objectBytes, contentType, isLayer1Cacheable);
          return;
        } catch (error) {
          if (error instanceof ObjectNotFoundError) {
            recordPostVerifyDeny('SLICE_NOT_FOUND', 'storage_object_not_found');
            await logSliceDenied({
              actorUserId: optionalActorUserId,
              permHash: sigResult.permHash,
              reason: 'storage_object_not_found',
              code: 'SLICE_NOT_FOUND',
              domainId: reqDomainId,
              dataVersion: reqDataVersion,
              artifactPath: artifactRelPath,
            });
            sendError(
              res,
              404,
              'SLICE_NOT_FOUND',
              'Slice artifact object not found',
              undefined,
              getErrorHeaders(),
            );
            return;
          }
          if (error instanceof ManifestIntegrityError) {
            recordPostVerifyDeny('MANIFEST_INTEGRITY_ERROR', 'slice_integrity_mismatch');
            await logSliceDenied({
              actorUserId: optionalActorUserId,
              permHash: sigResult.permHash,
              reason: 'slice_integrity_mismatch',
              code: 'MANIFEST_INTEGRITY_ERROR',
              domainId: reqDomainId,
              dataVersion: reqDataVersion,
              artifactPath: artifactRelPath,
            });
            sendError(
              res,
              503,
              'MANIFEST_INTEGRITY_ERROR',
              error.message,
              undefined,
              getErrorHeaders(),
            );
            return;
          }
          if (error instanceof UnsafeStorageKeyError) {
            recordPostVerifyDeny('FORBIDDEN', 'unsafe_storage_key');
            await logSliceDenied({
              actorUserId: optionalActorUserId,
              permHash: sigResult.permHash,
              reason: 'unsafe_storage_key',
              code: 'FORBIDDEN',
              domainId: reqDomainId,
              dataVersion: reqDataVersion,
              artifactPath: artifactRelPath,
            });
            sendError(
              res,
              403,
              'FORBIDDEN',
              'Unsafe slice storage key rejected',
              undefined,
              getErrorHeaders(),
            );
            return;
          }
          recordPostVerifyDeny('OBJECT_STORAGE_UNAVAILABLE', 'object_storage_unavailable');
          sendError(
            res,
            503,
            'OBJECT_STORAGE_UNAVAILABLE',
            'Object storage failed to fetch slice artifact',
            undefined,
            getErrorHeaders(),
          );
          return;
        }
      }

      const rawVersionDir = join(lakeRoot, domainExtension.domainId, 'lake', `v=${reqDataVersion}`);
      if (!existsSync(rawVersionDir)) {
        recordPostVerifyDeny('SLICE_NOT_FOUND', 'version_dir_not_found');
        await logSliceDenied({
          actorUserId: optionalActorUserId,
          permHash: sigResult.permHash,
          reason: 'version_dir_not_found',
          code: 'SLICE_NOT_FOUND',
          domainId: reqDomainId,
          dataVersion: reqDataVersion,
          artifactPath: artifactRelPath,
        });
        sendError(
          res,
          404,
          'SLICE_NOT_FOUND',
          'Slice version directory not found',
          undefined,
          getErrorHeaders(),
        );
        return;
      }

      let versionDirStat;
      try {
        versionDirStat = lstatSync(rawVersionDir);
      } catch {
        recordPostVerifyDeny('SLICE_NOT_FOUND', 'version_dir_stat_failed');
        await logSliceDenied({
          actorUserId: optionalActorUserId,
          permHash: sigResult.permHash,
          reason: 'version_dir_stat_failed',
          code: 'SLICE_NOT_FOUND',
          domainId: reqDomainId,
          dataVersion: reqDataVersion,
          artifactPath: artifactRelPath,
        });
        sendError(
          res,
          404,
          'SLICE_NOT_FOUND',
          'Slice version directory not found',
          undefined,
          getErrorHeaders(),
        );
        return;
      }

      if (versionDirStat.isSymbolicLink() || !versionDirStat.isDirectory()) {
        recordPostVerifyDeny('FORBIDDEN', 'version_dir_symlink_rejected');
        await logSliceDenied({
          actorUserId: optionalActorUserId,
          permHash: sigResult.permHash,
          reason: 'version_dir_symlink_rejected',
          code: 'FORBIDDEN',
          domainId: reqDomainId,
          dataVersion: reqDataVersion,
          artifactPath: artifactRelPath,
        });
        sendError(
          res,
          403,
          'FORBIDDEN',
          'Symlink slice directory rejected',
          undefined,
          getErrorHeaders(),
        );
        return;
      }

      const baseDir = realpathSync(rawVersionDir);
      const artifactParts = artifactRelPath.split('/');
      let curPath = baseDir;
      for (let idx = 0; idx < artifactParts.length; idx += 1) {
        curPath = join(curPath, artifactParts[idx]!);
        let entryStat;
        try {
          entryStat = lstatSync(curPath);
        } catch {
          recordPostVerifyDeny('SLICE_NOT_FOUND', 'slice_file_not_found');
          await logSliceDenied({
            actorUserId: optionalActorUserId,
            permHash: sigResult.permHash,
            reason: 'slice_file_not_found',
            code: 'SLICE_NOT_FOUND',
            domainId: reqDomainId,
            dataVersion: reqDataVersion,
            artifactPath: artifactRelPath,
          });
          sendError(
            res,
            404,
            'SLICE_NOT_FOUND',
            'Slice artifact file not found',
            undefined,
            getErrorHeaders(),
          );
          return;
        }

        if (entryStat.isSymbolicLink()) {
          recordPostVerifyDeny('FORBIDDEN', 'symlink_rejected');
          await logSliceDenied({
            actorUserId: optionalActorUserId,
            permHash: sigResult.permHash,
            reason: 'symlink_rejected',
            code: 'FORBIDDEN',
            domainId: reqDomainId,
            dataVersion: reqDataVersion,
            artifactPath: artifactRelPath,
          });
          sendError(
            res,
            403,
            'FORBIDDEN',
            'Symlink slice path rejected',
            undefined,
            getErrorHeaders(),
          );
          return;
        }

        if (idx === artifactParts.length - 1 && !entryStat.isFile()) {
          recordPostVerifyDeny('FORBIDDEN', 'not_a_regular_file');
          await logSliceDenied({
            actorUserId: optionalActorUserId,
            permHash: sigResult.permHash,
            reason: 'not_a_regular_file',
            code: 'FORBIDDEN',
            domainId: reqDomainId,
            dataVersion: reqDataVersion,
            artifactPath: artifactRelPath,
          });
          sendError(
            res,
            403,
            'FORBIDDEN',
            'Slice artifact must be a regular file',
            undefined,
            getErrorHeaders(),
          );
          return;
        }
      }

      const resolvedTarget = realpathSync(curPath);
      if (!resolvedTarget.startsWith(baseDir + sep)) {
        recordPostVerifyDeny('FORBIDDEN', 'realpath_escape_rejected');
        await logSliceDenied({
          actorUserId: optionalActorUserId,
          permHash: sigResult.permHash,
          reason: 'realpath_escape_rejected',
          code: 'FORBIDDEN',
          domainId: reqDomainId,
          dataVersion: reqDataVersion,
          artifactPath: artifactRelPath,
        });
        sendError(
          res,
          403,
          'FORBIDDEN',
          'Slice path escapes version directory',
          undefined,
          getErrorHeaders(),
        );
        return;
      }

      const fileBytes = await readFile(resolvedTarget);
      const contentType = artifactRelPath.endsWith('.parquet')
        ? 'application/vnd.apache.parquet'
        : 'application/json; charset=utf-8';
      writeSliceSuccessResponse(fileBytes, contentType, isLayer1Cacheable);
      return;
    }

    if (method === 'POST' && path === '/api/analytics/query') {
      const startMs = performance.now();
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }

      if (authed.epochState.killSwitchActive) {
        sendError(
          res,
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active; server analytics queries are halted',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', 'Invalid JSON request body');
        return;
      }

      const rawSpec =
        body.spec && typeof body.spec === 'object' && !Array.isArray(body.spec)
          ? (body.spec as Record<string, unknown>)
          : body;
      const dataset = typeof rawSpec.dataset === 'string' ? rawSpec.dataset.trim() : '';
      if (!dataset || !SAFE_DRILLDOWN_IDENT_RE.test(dataset)) {
        sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', 'Analytics query requires a valid dataset name');
        return;
      }

      const sliceDesc = domainSlices.find((s) => s.name === dataset);
      if (!sliceDesc) {
        sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', `Unknown analytics dataset "${dataset}"`);
        return;
      }

      const querySpec = {
        ...(rawSpec as unknown as DataQuerySpec),
        dataset: sliceDesc.name,
        targetKind: sliceDesc.targetKind,
      };
      const targetKind = sliceDesc.targetKind;
      const sliceLayer: 'layer1_summary' | 'layer2_row' = isLayer2SliceDescriptor(sliceDesc)
        ? 'layer2_row'
        : 'layer1_summary';

      let effectiveWhere: CompiledDuckDbWhere = { allowed: true, sql: '1 = 1', params: [] };
      let effectivePlan: CerbosPlanInput = { kind: 'KIND_ALWAYS_ALLOWED' };
      let allowedColumns: readonly string[] | undefined;
      let excludedColumns: readonly string[] | undefined;
      let hasActiveExpr = false;
      let builtPrincipal: CerbosPrincipal | undefined;
      let extractedDsPerms: Readonly<Record<string, EffectiveDataSourcePermission>> | null = null;
      let activeDataSourceKey: string | undefined;

      if (cerbosActive && authorizer) {
        const matchedDataSources = resolveMatchingCatalogDataSources({
          catalog: getPermissionsCatalog(),
          dataSourceCatalog: domainExtension.dataSourceCatalog,
          sliceName: sliceDesc.name,
          targetKind,
          layer: sliceLayer,
        });
        activeDataSourceKey = matchedDataSources.length === 1 ? matchedDataSources[0]!.key : undefined;
        const built = await buildEffectivePrincipal(authed.session, {
          activeDrilldownDataSourceKey: activeDataSourceKey,
        });
        if (!built.allowed) {
          sendError(res, 403, 'FORBIDDEN', 'User account is inactive in organization directory');
          return;
        }
        builtPrincipal = built.principal;
        extractedDsPerms = extractPrincipalDataSourcePermissions(built.principal);
        const effectivePerms = extractInternalEffectivePermissions(built.principal);

        try {
          const authzResult = await authorizer.evaluateManifestAuthz(
            built.principal,
            [sliceDesc],
            domainColumnWhitelists,
            defaultMenus,
          );
          const sliceAuthz = authzResult.slices.find((s) => s.name === sliceDesc.name);
          if (
            !sliceAuthz ||
            !sliceAuthz.allowed ||
            (sliceLayer === 'layer2_row' && sliceAuthz.compiledWhere.sql.trim() === '1 = 0')
          ) {
            await auditLogger.logEvent({
              actorUserId: authed.session.user.userId,
              eventAction: 'ANALYTICS_QUERY_DENIED',
              channel: 'WEB',
              resourceKind: targetKind,
              permHash: authed.session.permHash,
              decision: 'DENY',
              detail: { dataset, reason: 'policy_denied' },
            });
            sendJson(res, 403, {
              ok: false,
              code: 'FORBIDDEN',
              message: 'Analytics query denied by authorization policy',
              allowed: false,
              rows: [],
              total: 0,
            });
            return;
          }

          const catalog = getPermissionsCatalog();
          const colPerms = resolveAllowedColumnsForSlice(extractedDsPerms, {
            activeDataSourceKey,
            catalog,
            dataSourceCatalog: domainExtension.dataSourceCatalog,
            sliceName: sliceDesc.name,
            targetKind,
            principal: built.principal,
            effectivePermissions: effectivePerms,
          });
          if (colPerms.denied) {
            await auditLogger.logEvent({
              actorUserId: authed.session.user.userId,
              eventAction: 'ANALYTICS_QUERY_DENIED',
              channel: 'WEB',
              resourceKind: targetKind,
              permHash: authed.session.permHash,
              decision: 'DENY',
              detail: { dataset, reason: 'no_readable_fields' },
            });
            sendJson(res, 403, {
              ok: false,
              code: 'FORBIDDEN',
              message: 'Analytics query denied because no readable fields are permitted',
              allowed: false,
              rows: [],
              total: 0,
            });
            return;
          }
          allowedColumns = colPerms.allowedColumns ?? undefined;
          excludedColumns = colPerms.excludedColumns ?? undefined;

          const baseCerbosWhere = authzResult.baseSliceWheres?.[sliceDesc.name] ?? sliceAuthz.compiledWhere;
          effectivePlan = authzResult.plans?.[sliceDesc.name] ?? { kind: 'KIND_ALWAYS_ALLOWED' };
          if (body.plan && typeof body.plan === 'object') {
            effectivePlan = intersectCerbosPlans(effectivePlan, body.plan as CerbosPlanInput);
          }

          const needsV3Rls =
            pdp instanceof V3PermissionsPdp &&
            !pdp.hasDeclarativePolicyForResource(targetKind) &&
            !built.principal.roles.includes('platform_admin') &&
            built.principal.attr.custom?.isGuest !== true &&
            Boolean(extractedDsPerms) &&
            Object.values(extractedDsPerms!).some((perm) => !perm || !perm.allowed || perm.mode !== 'all');
          hasActiveExpr =
            hasActiveDataSourceExpressions(extractedDsPerms, {
              catalog,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              activeDataSourceKey,
              sliceName: sliceDesc.name,
              targetKind,
              layer: sliceLayer,
            }) ||
            hasScopedDataSourcePolicy(extractedDsPerms, {
              catalog,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              activeDataSourceKey,
              sliceName: sliceDesc.name,
              targetKind,
              layer: sliceLayer,
              principal: built.principal,
            }) ||
            needsV3Rls;

          effectiveWhere = hasActiveExpr
            ? compileEffectiveWhereWithDataSourceExpressions({
                baseWhere: baseCerbosWhere,
                targetKind,
                sliceName: sliceDesc.name,
                layer: sliceLayer,
                activeDataSourceKey,
                principal: built.principal,
              })
            : sliceAuthz.compiledWhere;

          if (!effectiveWhere.allowed || effectiveWhere.sql.trim() === '1 = 0') {
            await auditLogger.logEvent({
              actorUserId: authed.session.user.userId,
              eventAction: 'ANALYTICS_QUERY_DENIED',
              channel: 'WEB',
              resourceKind: targetKind,
              permHash: authed.session.permHash,
              decision: 'DENY',
              detail: { dataset, reason: 'rls_denied' },
            });
            sendJson(res, 403, {
              ok: false,
              code: 'FORBIDDEN',
              message: 'Analytics query denied by row-level security policy',
              allowed: false,
              rows: [],
              total: 0,
            });
            return;
          }
        } catch (error) {
          if (error instanceof CerbosUnavailableError) {
            sendError(res, 503, 'CERBOS_UNAVAILABLE', error.message);
            return;
          }
          sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', 'Invalid analytics query authorization context');
          return;
        }
      }

      const pointer = await readActivePointer();
      const manifest = await pointerAdapter.readActiveManifestAsync(domainExtension.domainId);
      const dataVersion = pointer?.activeVersion ?? 'uninitialized';

      if (dataVersion === 'uninitialized') {
        const emptyRes: AnalyticsQueryApiResponse = {
          ok: true,
          domainId: domainExtension.domainId,
          dataset: sliceDesc.name,
          targetKind,
          allowed: true,
          rows: [],
          total: 0,
          columns: [],
          nextCursor: null,
          truncated: false,
          engineId: 'server-olap',
          latencyMs: Math.max(0, performance.now() - startMs),
        };
        sendJson(res, 200, emptyRes);
        return;
      }

      const queryExecutor = options.slicePruner as
        | (typeof options.slicePruner & Partial<ServerAnalyticsQueryExecutor>)
        | undefined;
      const hasParquetQueryExecutor = typeof queryExecutor?.executeAnalyticsQuery === 'function';

      const artifacts = manifest?.artifacts ?? [];
      const artifactStem = stripArtifactExtension(sliceDesc.lakeArtifact);
      const matchedArtifact = artifacts.find(
        (a) =>
          a.name === sliceDesc.name ||
          a.path === sliceDesc.lakeArtifact ||
          stripArtifactExtension(a.path) === artifactStem,
      );
      const candidatePaths: string[] = [];
      const pushCandidate = (p: string | undefined) => {
        if (p && !candidatePaths.includes(p)) candidatePaths.push(p);
      };
      if (hasParquetQueryExecutor) {
        pushCandidate(matchedArtifact?.alternates?.parquet?.path);
        if (matchedArtifact?.format === 'parquet') pushCandidate(matchedArtifact.path);
        pushCandidate(`${artifactStem}.parquet`);
        pushCandidate(matchedArtifact?.alternates?.json?.path);
        if (matchedArtifact?.format === 'json') pushCandidate(matchedArtifact.path);
        pushCandidate(`${artifactStem}.json`);
      } else {
        pushCandidate(matchedArtifact?.alternates?.json?.path);
        if (matchedArtifact?.format === 'json') pushCandidate(matchedArtifact.path);
        pushCandidate(`${artifactStem}.json`);
        pushCandidate(matchedArtifact?.alternates?.parquet?.path);
        if (matchedArtifact?.format === 'parquet') pushCandidate(matchedArtifact.path);
        pushCandidate(`${artifactStem}.parquet`);
      }

      try {
        let sawParquetWithoutExecutor = false;
        for (const candidatePath of candidatePaths) {
          const readRes = await readLakeArtifactBytesIfExists(
            domainExtension.domainId,
            dataVersion,
            candidatePath,
          );
          if (!readRes.ok) {
            sendError(res, readRes.statusCode, readRes.code, readRes.message);
            return;
          }
          if (!readRes.found) {
            continue;
          }

          if (candidatePath.endsWith('.parquet')) {
            if (!hasParquetQueryExecutor) {
              sawParquetWithoutExecutor = true;
              continue;
            }
            let parquetWhere = effectiveWhere;
            if (hasActiveExpr && builtPrincipal && typeof queryExecutor?.inspectParquetColumns === 'function') {
              const availableCols = await queryExecutor.inspectParquetColumns(readRes.bytes);
              parquetWhere = compileEffectiveWhereWithDataSourceExpressions({
                baseWhere: effectiveWhere,
                targetKind,
                sliceName: sliceDesc.name,
                layer: sliceLayer,
                activeDataSourceKey,
                principal: builtPrincipal,
                availableColumns: availableCols,
              });
            }
            const execOut = await queryExecutor!.executeAnalyticsQuery!({
              bytes: readRes.bytes,
              spec: querySpec,
              compiledWhere: parquetWhere,
              ...(allowedColumns ? { allowedColumns } : {}),
              ...(excludedColumns && excludedColumns.length > 0 ? { excludedColumns } : {}),
            });
            await auditLogger.logEvent({
              actorUserId: authed.session.user.userId,
              eventAction: 'ANALYTICS_QUERY_EVAL',
              channel: 'WEB',
              resourceKind: targetKind,
              permHash: authed.session.permHash,
              decision: 'ALLOW',
              detail: { dataset: sliceDesc.name, total: execOut.total, format: 'parquet' },
            });
            const apiRes: AnalyticsQueryApiResponse = {
              ok: true,
              domainId: domainExtension.domainId,
              dataset: sliceDesc.name,
              targetKind,
              allowed: true,
              rows: execOut.rows,
              total: execOut.total,
              columns: execOut.columns,
              ...(querySpec.pagination?.page !== undefined ? { page: querySpec.pagination.page } : {}),
              ...(querySpec.pagination?.pageSize !== undefined ? { pageSize: querySpec.pagination.pageSize } : {}),
              ...(execOut.nextCursor !== undefined ? { nextCursor: execOut.nextCursor } : {}),
              truncated: execOut.truncated,
              engineId: 'server-olap',
              latencyMs: execOut.latencyMs,
              ...(execOut.funnelStages ? { funnelStages: execOut.funnelStages } : {}),
            };
            sendJson(res, 200, apiRes);
            return;
          }

          // JSON artifact evaluation path
          const rawRows = parseJsonSliceRows(readRes.bytes).rows;
          const cerbosFiltered = cerbosActive
            ? filterRowsByCerbosPlan(effectivePlan, targetKind, domainColumnWhitelists, rawRows, {
                maxDepth: 32,
                maxNodes: 512,
              })
            : rawRows;
          const exprFiltered =
            hasActiveExpr && builtPrincipal
              ? filterJsonRowsWithDataSourceExpressions({
                  rows: cerbosFiltered,
                  targetKind,
                  sliceName: sliceDesc.name,
                  layer: sliceLayer,
                  activeDataSourceKey,
                  principal: builtPrincipal,
                  dataSourcePermissions: extractedDsPerms ?? undefined,
                })
              : cerbosFiltered;
          let projected = allowedColumns
            ? exprFiltered
                .map((row) => projectRowToAllowedColumns(row, allowedColumns!))
                .filter((row) => Object.keys(row).length > 0)
            : exprFiltered;
          if (excludedColumns && excludedColumns.length > 0) {
            projected = projected.map((row) => excludeRowColumns(row, excludedColumns!));
          }
          const jsonOut = executeJsonAnalyticsQuerySpec(projected, querySpec);
          await auditLogger.logEvent({
            actorUserId: authed.session.user.userId,
            eventAction: 'ANALYTICS_QUERY_EVAL',
            channel: 'WEB',
            resourceKind: targetKind,
            permHash: authed.session.permHash,
            decision: 'ALLOW',
            detail: { dataset: sliceDesc.name, total: jsonOut.total, format: 'json' },
          });
          const apiRes: AnalyticsQueryApiResponse = {
            ok: true,
            domainId: domainExtension.domainId,
            dataset: sliceDesc.name,
            targetKind,
            allowed: true,
            rows: jsonOut.rows,
            total: jsonOut.total,
            columns: jsonOut.columns,
            ...(jsonOut.page !== undefined ? { page: jsonOut.page } : {}),
            ...(jsonOut.pageSize !== undefined ? { pageSize: jsonOut.pageSize } : {}),
            nextCursor: jsonOut.nextCursor,
            truncated: jsonOut.truncated,
            engineId: 'server-olap',
            latencyMs: Math.max(0, performance.now() - startMs),
          };
          sendJson(res, 200, apiRes);
          return;
        }

        if (sawParquetWithoutExecutor) {
          sendError(
            res,
            503,
            'SLICE_PRUNER_UNAVAILABLE',
            'Parquet server analytics query requires ServerAnalyticsQueryExecutor to be configured',
          );
          return;
        }

        const emptyRes: AnalyticsQueryApiResponse = {
          ok: true,
          domainId: domainExtension.domainId,
          dataset: sliceDesc.name,
          targetKind,
          allowed: true,
          rows: [],
          total: 0,
          columns: [],
          nextCursor: null,
          truncated: false,
          engineId: 'server-olap',
          latencyMs: Math.max(0, performance.now() - startMs),
        };
        sendJson(res, 200, emptyRes);
        return;
      } catch (error) {
        if (error instanceof InvalidDrilldownFilterError) {
          sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', error.message);
          return;
        }
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          (error as { code?: unknown }).code === 'INVALID_QUERY'
        ) {
          sendError(
            res,
            400,
            'INVALID_DRILLDOWN_FILTER',
            error instanceof Error ? error.message : 'Invalid analytics query',
          );
          return;
        }
        sendError(res, 503, 'SLICE_PRUNER_UNAVAILABLE', 'Failed to execute server analytics query');
        return;
      }
    }

    if (method === 'POST' && path === '/api/analytics/drilldown') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }

      if (cerbosActive && authorizer) {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch {
          sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', 'Invalid JSON request body');
          return;
        }

        let sliceDesc: NonNullable<ApiDomainExtension['slices']>[number] | undefined;
        if (body.sliceName !== undefined) {
          if (typeof body.sliceName !== 'string' || body.sliceName.trim().length === 0) {
            sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', 'Invalid drilldown sliceName');
            return;
          }
          const requestedSliceName = body.sliceName.trim();
          sliceDesc = domainSlices.find((s) => s.name === requestedSliceName);
          if (!sliceDesc) {
            sendError(
              res,
              400,
              'INVALID_DRILLDOWN_FILTER',
              `Unknown drilldown sliceName "${requestedSliceName}"`,
            );
            return;
          }
          const isDeclaredDetailSlice = getPermissionsCatalog().dataSources.some(
            (ds) => ds.sliceNames?.includes(sliceDesc!.name) && !(ds.targetKinds && ds.targetKinds.length > 0),
          );
          if (!isLayer2SliceDescriptor(sliceDesc) && !isDeclaredDetailSlice) {
            sendError(
              res,
              400,
              'INVALID_DRILLDOWN_FILTER',
              `Drilldown sliceName "${requestedSliceName}" is not a layer2_row slice`,
            );
            return;
          }
          if (body.targetKind !== undefined && body.targetKind !== sliceDesc.targetKind) {
            sendError(
              res,
              400,
              'INVALID_DRILLDOWN_FILTER',
              `Drilldown targetKind "${String(body.targetKind)}" does not match slice "${requestedSliceName}"`,
            );
            return;
          }
        }

        const hardLimit = sliceDesc?.maxRowsHardLimit ?? 200;
        const MAX_DRILLDOWN_PAGE = 1_000_000;
        const MAX_DRILLDOWN_OFFSET = 10_000_000;
        let limit = Math.min(200, hardLimit);
        if (body.pageSize !== undefined) {
          if (
            typeof body.pageSize !== 'number' ||
            !Number.isFinite(body.pageSize) ||
            !Number.isInteger(body.pageSize) ||
            body.pageSize < 1
          ) {
            sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', 'Invalid drilldown pageSize');
            return;
          }
          if (body.pageSize > hardLimit) {
            sendError(
              res,
              400,
              'INVALID_DRILLDOWN_FILTER',
              `Drilldown pageSize (${body.pageSize}) exceeds slice maxRowsHardLimit (${hardLimit})`,
            );
            return;
          }
          limit = body.pageSize;
        } else if (body.limit !== undefined) {
          if (typeof body.limit !== 'number' || !Number.isFinite(body.limit)) {
            sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', 'Invalid drilldown limit');
            return;
          }
          limit = Math.min(Math.max(1, Math.floor(body.limit)), hardLimit);
        }

        let offset = 0;
        let effectivePage = 1;
        if (body.offset !== undefined) {
          if (
            typeof body.offset !== 'number' ||
            !Number.isFinite(body.offset) ||
            body.offset < 0 ||
            body.offset > MAX_DRILLDOWN_OFFSET
          ) {
            sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', 'Invalid drilldown offset');
            return;
          }
          offset = Math.floor(body.offset);
          effectivePage = Math.floor(offset / limit) + 1;
        } else if (body.page !== undefined) {
          if (
            typeof body.page !== 'number' ||
            !Number.isFinite(body.page) ||
            !Number.isInteger(body.page) ||
            body.page < 1 ||
            body.page > MAX_DRILLDOWN_PAGE
          ) {
            sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', 'Invalid drilldown page');
            return;
          }
          effectivePage = body.page;
          offset = (effectivePage - 1) * limit;
          if (offset > MAX_DRILLDOWN_OFFSET) {
            sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', 'Drilldown page offset exceeds maximum allowed range');
            return;
          }
        }

        let drilldownDateFilter: ParsedDrilldownDateRange | null = null;
        let drilldownOrderBy: readonly DrilldownOrderBySpec[] | undefined;
        try {
          drilldownDateFilter = parseDrilldownDateRangeFilter(
            body,
            sliceDesc?.dateRangePolicy?.dateColumn,
          );
          drilldownOrderBy = parseDrilldownOrderBySpecs(body);
        } catch (err) {
          sendError(
            res,
            400,
            'INVALID_DRILLDOWN_FILTER',
            err instanceof Error ? err.message : 'Invalid drilldown filter',
          );
          return;
        }

        const includeRows = body.includeRows !== false;

        let targetKind: string;
        if (body.targetKind === undefined) {
          targetKind = sliceDesc?.targetKind ?? Object.keys(domainColumnWhitelists)[0] ?? 'default';
        } else if (
          typeof body.targetKind === 'string' &&
          Object.hasOwn(domainColumnWhitelists, body.targetKind)
        ) {
          targetKind = body.targetKind;
        } else {
          sendError(
            res,
            400,
            'INVALID_DRILLDOWN_FILTER',
            `Unknown drilldown targetKind "${String(body.targetKind)}"`,
          );
          return;
        }

        const isEffectiveDataSourcePermDenied = (
          perm: EffectiveDataSourcePermission | undefined,
        ): boolean =>
          !perm || perm.allowed !== true || perm.enabled === false || perm.mode === 'denied';

        const matchedDataSources = resolveMatchingCatalogDataSources({
          catalog: getPermissionsCatalog(),
          dataSourceCatalog: domainExtension.dataSourceCatalog,
          sliceName: sliceDesc?.name,
          targetKind,
          layer: 'layer2_row',
        });
        const activeDataSourceKey =
          matchedDataSources.length === 1 ? matchedDataSources[0]!.key : undefined;
        const built = await buildEffectivePrincipal(authed.session, {
          activeDrilldownDataSourceKey: activeDataSourceKey,
        });
        if (!built.allowed) {
          sendError(res, 403, 'FORBIDDEN', 'User account is inactive in organization directory');
          return;
        }

        const isGuestCaller = isGuestSession(authed.session);
        const isAdminCaller = !isGuestCaller && built.principal.roles.includes('platform_admin');
        const dsPerms = built.principal.attr.custom?.dataSourcePermissions as
          | Readonly<Record<string, EffectiveDataSourcePermission>>
          | undefined;
        if (!isGuestCaller && !isAdminCaller && dsPerms && typeof dsPerms === 'object') {
          if (
            matchedDataSources.length > 0 &&
            matchedDataSources.every((ds) => isEffectiveDataSourcePermDenied(dsPerms[ds.key]))
          ) {
            await auditLogger.logEvent({
              actorUserId: authed.session.user.userId,
              eventAction: 'DRILLDOWN_DENIED',
              channel: 'WEB',
              resourceKind: targetKind,
              permHash: authed.session.permHash,
              decision: 'DENY',
              detail: {
                reason: 'data_source_denied',
                ...(activeDataSourceKey
                  ? { dataSourceKey: activeDataSourceKey }
                  : { dataSourceKeys: matchedDataSources.map((ds) => ds.key) }),
              },
            });
            sendJson(res, 403, {
              ok: false,
              code: 'FORBIDDEN',
              message: 'Drilldown denied by data source permission policy',
              whereSql: '1 = 0',
              params: [],
              scopeMode: 'denied',
              reason: 'policy_denied',
              rows: [],
              totalCount: 0,
              truncated: false,
            });
            return;
          }
        }

        try {
          const result = await authorizer.evaluateDrilldownAuthz(
            built.principal,
            targetKind,
            domainColumnWhitelists,
            {
              isPublicDashboard: body.isPublicDashboard === true,
              clientPlan: body.plan as CerbosPlanInput | undefined,
            },
          );

          if (result.publicDrilldownBlocked) {
            await auditLogger.logEvent({
              actorUserId: authed.session.user.userId,
              eventAction: 'DRILLDOWN_DENIED',
              channel: 'WEB',
              resourceKind: targetKind,
              permHash: authed.session.permHash,
              decision: 'DENY',
              detail: { reason: 'public_dashboard_disabled' },
            });
            sendJson(res, 403, {
              ok: false,
              code: 'PUBLIC_DRILLDOWN_DISABLED',
              message: 'Row-level drilldown is disabled on public dashboards',
              scopeMode: 'denied',
              reason: 'public_drilldown_blocked',
              rows: [],
              totalCount: 0,
              truncated: false,
            });
            return;
          }

          if (!result.allowed) {
            await auditLogger.logEvent({
              actorUserId: authed.session.user.userId,
              eventAction: 'DRILLDOWN_DENIED',
              channel: 'WEB',
              resourceKind: targetKind,
              permHash: authed.session.permHash,
              decision: 'DENY',
              detail: { reason: 'policy_denied' },
            });
            sendJson(res, 403, {
              ok: false,
              code: 'FORBIDDEN',
              message: 'Drilldown denied by authorization policy',
              whereSql: '1 = 0',
              params: [],
              scopeMode: 'denied',
              reason: 'policy_denied',
              rows: [],
              totalCount: 0,
              truncated: false,
            });
            return;
          }

          const catalog = getPermissionsCatalog();
          const extractedDsPerms = extractPrincipalDataSourcePermissions(built.principal);
          const drilldownEffectivePerms = extractInternalEffectivePermissions(built.principal);
          const drilldownColPerms = resolveAllowedColumnsForSlice(extractedDsPerms, {
            activeDataSourceKey,
            catalog,
            dataSourceCatalog: domainExtension.dataSourceCatalog,
            sliceName: sliceDesc?.name,
            targetKind,
            principal: built.principal,
            effectivePermissions: drilldownEffectivePerms,
          });
          if (drilldownColPerms.denied) {
            await auditLogger.logEvent({
              actorUserId: authed.session.user.userId,
              eventAction: 'DRILLDOWN_DENIED',
              channel: 'WEB',
              resourceKind: targetKind,
              permHash: authed.session.permHash,
              decision: 'DENY',
              detail: {
                reason: 'no_readable_fields',
                ...(activeDataSourceKey
                  ? { dataSourceKey: activeDataSourceKey }
                  : matchedDataSources.length > 0
                    ? { dataSourceKeys: matchedDataSources.map((ds) => ds.key) }
                    : {}),
              },
            });
            sendJson(res, 403, {
              ok: false,
              code: 'FORBIDDEN',
              message: 'Drilldown denied because no readable fields are permitted',
              whereSql: '1 = 0',
              params: [],
              scopeMode: 'denied',
              reason: 'policy_denied',
              rows: [],
              totalCount: 0,
              truncated: false,
            });
            return;
          }
          const drilldownNeedsV3Rls =
            pdp instanceof V3PermissionsPdp &&
            !pdp.hasDeclarativePolicyForResource(targetKind) &&
            !built.principal.roles.includes('platform_admin') &&
            built.principal.attr.custom?.isGuest !== true &&
            Boolean(extractedDsPerms) &&
            Object.values(extractedDsPerms!).some((perm) => !perm || !perm.allowed || perm.mode !== 'all');
          const hasActiveExpr =
            hasActiveDataSourceExpressions(extractedDsPerms, {
              catalog,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              activeDataSourceKey,
              sliceName: sliceDesc?.name,
              targetKind,
              layer: 'layer2_row',
            }) ||
            hasScopedDataSourcePolicy(extractedDsPerms, {
              catalog,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              activeDataSourceKey,
              sliceName: sliceDesc?.name,
              targetKind,
              layer: 'layer2_row',
              principal: built.principal,
            }) ||
            drilldownNeedsV3Rls;
          const drilldownBaseWhere = result.basePlanWhere ?? result.compiledWhere;
          let effectiveWhere = hasActiveExpr
            ? compileEffectiveWhereWithDataSourceExpressions({
                baseWhere: drilldownBaseWhere,
                targetKind,
                sliceName: sliceDesc?.name,
                layer: 'layer2_row',
                activeDataSourceKey,
                principal: built.principal,
              })
            : result.compiledWhere;

          if (!effectiveWhere.allowed || effectiveWhere.sql.trim() === '1 = 0') {
            await auditLogger.logEvent({
              actorUserId: authed.session.user.userId,
              eventAction: 'DRILLDOWN_DENIED',
              channel: 'WEB',
              resourceKind: targetKind,
              permHash: authed.session.permHash,
              decision: 'DENY',
              detail: {
                reason: 'policy_denied',
                ...(activeDataSourceKey
                  ? { dataSourceKey: activeDataSourceKey }
                  : matchedDataSources.length > 0
                    ? { dataSourceKeys: matchedDataSources.map((ds) => ds.key) }
                    : {}),
              },
            });
            sendJson(res, 403, {
              ok: false,
              code: 'FORBIDDEN',
              message: 'Drilldown denied by authorization policy',
              whereSql: '1 = 0',
              params: [],
              scopeMode: 'denied',
              reason: 'policy_denied',
              rows: [],
              totalCount: 0,
              truncated: false,
            });
            return;
          }

          const isTargetDsWildcard =
            matchedDataSources.length > 0 && dsPerms
              ? matchedDataSources.every((ds) => {
                  const perm = dsPerms[ds.key];
                  return Boolean(perm?.allowed && perm.allowedValues.includes('*'));
                })
              : built.principal.attr.allowed_dept_ids.includes('*');
          const isAllScope =
            !hasActiveExpr &&
            (built.principal.roles.includes('platform_admin') ||
              isTargetDsWildcard ||
              result.plan.kind === 'KIND_ALWAYS_ALLOWED' ||
              result.plan.kind === 'ALWAYS_ALLOWED');
          let scopeMode: DetailDrilldownScope = isAllScope ? 'all' : 'scoped';

          let rows: readonly unknown[] = [];
          let totalCount = 0;
          let truncated = false;

          if (includeRows) {
            const pointer = await readActivePointer();
            const manifest = await pointerAdapter.readActiveManifestAsync(domainExtension.domainId);
            const dataVersion = pointer?.activeVersion ?? 'uninitialized';

            if (dataVersion !== 'uninitialized') {
              const artifacts = manifest?.artifacts ?? [];
              const candidates: Array<{
                readonly path: string;
                readonly sliceName?: string;
              }> = [];
              const candidateKeysSeen = new Set<string>();
              const resolveLogicalSliceNameForPath = (
                artifactPath: string,
                fallbackName?: string,
              ): string | undefined => {
                if (
                  fallbackName !== undefined &&
                  domainSlices.some((s) => s.name === fallbackName)
                ) {
                  return fallbackName;
                }
                const stem = stripArtifactExtension(artifactPath);
                const exactTargetMatch = domainSlices.find(
                  (s) =>
                    s.targetKind === targetKind &&
                    (s.lakeArtifact === artifactPath ||
                      stripArtifactExtension(s.lakeArtifact) === stem),
                );
                if (exactTargetMatch) {
                  return exactTargetMatch.name;
                }
                const anySliceMatch = domainSlices.find(
                  (s) =>
                    s.lakeArtifact === artifactPath ||
                    stripArtifactExtension(s.lakeArtifact) === stem,
                );
                if (anySliceMatch) {
                  return anySliceMatch.name;
                }
                return fallbackName;
              };
              const addCandidate = (p: string | undefined, candidateSliceName?: string): void => {
                if (!p) {
                  return;
                }
                const logicalSliceName = resolveLogicalSliceNameForPath(p, candidateSliceName);
                const dedupKey = `${p}\0${logicalSliceName ?? ''}`;
                if (!candidateKeysSeen.has(dedupKey)) {
                  candidateKeysSeen.add(dedupKey);
                  candidates.push({
                    path: p,
                    ...(logicalSliceName !== undefined ? { sliceName: logicalSliceName } : {}),
                  });
                }
              };
              const addStemFromManifest = (
                stemOrPath: string,
                candidateSliceName?: string,
              ): void => {
                const stem = stripArtifactExtension(stemOrPath);
                for (const item of artifacts) {
                  if (item.path === stemOrPath || stripArtifactExtension(item.path) === stem) {
                    const resolvedName =
                      candidateSliceName ?? resolveLogicalSliceNameForPath(item.path, item.name);
                    if (options.slicePruner) {
                      addCandidate(item.alternates?.parquet?.path, resolvedName);
                      if (item.format === 'parquet') {
                        addCandidate(item.path, resolvedName);
                      }
                      addCandidate(item.alternates?.json?.path, resolvedName);
                      if (item.format === 'json') {
                        addCandidate(item.path, resolvedName);
                      }
                    } else {
                      addCandidate(item.alternates?.json?.path, resolvedName);
                      if (item.format === 'json') {
                        addCandidate(item.path, resolvedName);
                      }
                      addCandidate(item.alternates?.parquet?.path, resolvedName);
                      if (item.format === 'parquet') {
                        addCandidate(item.path, resolvedName);
                      }
                    }
                  }
                }
              };
              const addStemFallbacks = (
                artifactPath: string,
                candidateSliceName?: string,
              ): void => {
                const stem = stripArtifactExtension(artifactPath);
                const resolvedName =
                  candidateSliceName ?? resolveLogicalSliceNameForPath(artifactPath);
                if (options.slicePruner) {
                  addCandidate(`${stem}.parquet`, resolvedName);
                  addCandidate(`${stem}.json`, resolvedName);
                } else {
                  addCandidate(`${stem}.json`, resolvedName);
                  addCandidate(`${stem}.parquet`, resolvedName);
                }
              };

              if (sliceDesc) {
                const byName = artifacts.find((a) => a.name === sliceDesc.name);
                if (byName) {
                  addStemFromManifest(byName.path, sliceDesc.name);
                }
                addStemFromManifest(sliceDesc.lakeArtifact, sliceDesc.name);
                addStemFallbacks(sliceDesc.lakeArtifact, sliceDesc.name);
              } else {
                const mcpCatalogEntries = domainExtension.dataSourceCatalog ?? [];
                for (const matchedDs of matchedDataSources) {
                  if (
                    !isGuestCaller &&
                    !isAdminCaller &&
                    dsPerms &&
                    isEffectiveDataSourcePermDenied(dsPerms[matchedDs.key])
                  ) {
                    continue;
                  }
                  const preferredNames = new Set<string>(matchedDs.sliceNames ?? []);
                  for (const mcpDs of mcpCatalogEntries) {
                    if (
                      mcpDs.key === matchedDs.key ||
                      mcpDs.permissionDataSourceKey === matchedDs.key
                    ) {
                      if (mcpDs.sliceName) preferredNames.add(mcpDs.sliceName);
                      if (mcpDs.fallbackSliceName) preferredNames.add(mcpDs.fallbackSliceName);
                      for (const extra of mcpDs.additionalSliceNames ?? []) {
                        if (extra) preferredNames.add(extra);
                      }
                      for (const mappedSlice of Object.keys(mcpDs.sliceFieldExclusionMap ?? {})) {
                        if (mappedSlice) preferredNames.add(mappedSlice);
                      }
                    }
                  }
                  for (const preferredSliceName of preferredNames) {
                    const s = domainSlices.find(
                      (desc) => desc.name === preferredSliceName && desc.targetKind === targetKind,
                    );
                    if (s) {
                      const byName = artifacts.find((a) => a.name === s.name);
                      if (byName) {
                        addStemFromManifest(byName.path, s.name);
                      }
                      addStemFromManifest(s.lakeArtifact, s.name);
                      addStemFallbacks(s.lakeArtifact, s.name);
                    }
                  }
                }
                for (const s of domainSlices) {
                  if (isLayer2SliceDescriptor(s) && s.targetKind === targetKind) {
                    const byName = artifacts.find((a) => a.name === s.name);
                    if (byName) {
                      addStemFromManifest(byName.path, s.name);
                    }
                    addStemFromManifest(s.lakeArtifact, s.name);
                    addStemFallbacks(s.lakeArtifact, s.name);
                  }
                }
                const lakeGlob = domainExtension.drilldownConfig?.lakeGlob;
                if (lakeGlob) {
                  if (!lakeGlob.includes('*')) {
                    addStemFromManifest(lakeGlob);
                    addStemFallbacks(lakeGlob);
                  } else {
                    const globRegex = new RegExp(
                      `^${lakeGlob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`,
                    );
                    for (const item of artifacts) {
                      if (globRegex.test(item.path)) {
                        addStemFromManifest(
                          item.path,
                          resolveLogicalSliceNameForPath(item.path, item.name),
                        );
                      }
                    }
                  }
                }
              }

              let sawParquetWithoutPruner = false;
              let sawDeniedCandidate = false;
              let executed = false;

              for (const candidate of candidates) {
                const candidatePath = candidate.path;
                const candidateSliceName = candidate.sliceName ?? sliceDesc?.name;
                const readRes = await readLakeArtifactBytesIfExists(
                  domainExtension.domainId,
                  dataVersion,
                  candidatePath,
                );
                if (!readRes.ok) {
                  sendError(res, readRes.statusCode, readRes.code, readRes.message);
                  return;
                }
                if (!readRes.found) {
                  continue;
                }

                const candidateMatchedDataSources =
                  candidateSliceName !== sliceDesc?.name
                    ? resolveMatchingCatalogDataSources({
                        catalog,
                        dataSourceCatalog: domainExtension.dataSourceCatalog,
                        sliceName: candidateSliceName,
                        targetKind,
                        layer: 'layer2_row',
                      })
                    : matchedDataSources;
                if (
                  candidateSliceName !== sliceDesc?.name &&
                  !isGuestCaller &&
                  !isAdminCaller &&
                  dsPerms &&
                  candidateMatchedDataSources.length > 0 &&
                  candidateMatchedDataSources.every((ds) =>
                    isEffectiveDataSourcePermDenied(dsPerms[ds.key]),
                  )
                ) {
                  sawDeniedCandidate = true;
                  continue;
                }
                const candidateActiveDataSourceKey =
                  candidateSliceName !== sliceDesc?.name
                    ? candidateMatchedDataSources.length === 1
                      ? candidateMatchedDataSources[0]!.key
                      : undefined
                    : activeDataSourceKey;

                const candidateColPerms =
                  candidateSliceName !== sliceDesc?.name
                    ? resolveAllowedColumnsForSlice(extractedDsPerms, {
                        activeDataSourceKey: candidateActiveDataSourceKey,
                        catalog,
                        dataSourceCatalog: domainExtension.dataSourceCatalog,
                        sliceName: candidateSliceName,
                        targetKind,
                        principal: built.principal,
                        effectivePermissions: drilldownEffectivePerms,
                      })
                    : drilldownColPerms;
                if (candidateColPerms.denied) {
                  sawDeniedCandidate = true;
                  continue;
                }

                const candidateHasActiveExpr =
                  candidateSliceName !== sliceDesc?.name
                    ? hasActiveDataSourceExpressions(extractedDsPerms, {
                        catalog,
                        dataSourceCatalog: domainExtension.dataSourceCatalog,
                        activeDataSourceKey: candidateActiveDataSourceKey,
                        sliceName: candidateSliceName,
                        targetKind,
                        layer: 'layer2_row',
                      }) ||
                      hasScopedDataSourcePolicy(extractedDsPerms, {
                        catalog,
                        dataSourceCatalog: domainExtension.dataSourceCatalog,
                        activeDataSourceKey: candidateActiveDataSourceKey,
                        sliceName: candidateSliceName,
                        targetKind,
                        layer: 'layer2_row',
                        principal: built.principal,
                      }) ||
                      drilldownNeedsV3Rls
                    : hasActiveExpr;

                const candidateWhere =
                  candidateHasActiveExpr &&
                  (candidateSliceName !== sliceDesc?.name || !hasActiveExpr)
                    ? compileEffectiveWhereWithDataSourceExpressions({
                        baseWhere: drilldownBaseWhere,
                        targetKind,
                        sliceName: candidateSliceName,
                        layer: 'layer2_row',
                        activeDataSourceKey: candidateActiveDataSourceKey,
                        principal: built.principal,
                      })
                    : effectiveWhere;

                if (
                  candidateHasActiveExpr &&
                  (!candidateWhere.allowed || candidateWhere.sql.trim() === '1 = 0')
                ) {
                  sawDeniedCandidate = true;
                  continue;
                }

                if (drilldownDateFilter && !isColumnAllowedByPermissions(drilldownDateFilter.column, candidateColPerms)) {
                  throw new InvalidDrilldownFilterError(
                    `Date filter column "${drilldownDateFilter.column}" is not permitted`,
                  );
                }
                if (drilldownOrderBy) {
                  for (const term of drilldownOrderBy) {
                    if (!isColumnAllowedByPermissions(term.column, candidateColPerms)) {
                      throw new InvalidDrilldownFilterError(
                        `Order-by column "${term.column}" is not permitted`,
                      );
                    }
                  }
                }

                if (candidatePath.endsWith('.parquet')) {
                  if (!options.slicePruner) {
                    sawParquetWithoutPruner = true;
                    continue;
                  }
                  let parquetWhere = candidateWhere;
                  let availableParquetColumns: readonly string[] | undefined;
                  if (
                    (candidateHasActiveExpr || drilldownDateFilter || drilldownOrderBy) &&
                    typeof options.slicePruner.inspectParquetColumns === 'function'
                  ) {
                    availableParquetColumns = await options.slicePruner.inspectParquetColumns(
                      readRes.bytes,
                    );
                  }
                  if (candidateHasActiveExpr && availableParquetColumns) {
                    parquetWhere = compileEffectiveWhereWithDataSourceExpressions({
                      baseWhere: drilldownBaseWhere,
                      targetKind,
                      sliceName: candidateSliceName,
                      layer: 'layer2_row',
                      activeDataSourceKey: candidateActiveDataSourceKey,
                      principal: built.principal,
                      availableColumns: availableParquetColumns,
                    });
                    if (!parquetWhere.allowed || parquetWhere.sql.trim() === '1 = 0') {
                      sawDeniedCandidate = true;
                      continue;
                    }
                  }
                  if (drilldownDateFilter) {
                    if (
                      availableParquetColumns &&
                      !availableParquetColumns.includes(drilldownDateFilter.column)
                    ) {
                      throw new InvalidDrilldownFilterError(
                        `Unknown drilldown dateColumn "${drilldownDateFilter.column}"`,
                      );
                    }
                    parquetWhere = intersectCompiledWhere(
                      parquetWhere,
                      buildDrilldownDateRangeWhere(drilldownDateFilter),
                    );
                  }
                  if (drilldownOrderBy && availableParquetColumns) {
                    for (const term of drilldownOrderBy) {
                      if (!availableParquetColumns.includes(term.column)) {
                        throw new InvalidDrilldownFilterError(
                          `Unknown drilldown orderBy column "${term.column}"`,
                        );
                      }
                    }
                  }
                  let queryRes: {
                    readonly rows: readonly Record<string, unknown>[];
                    readonly totalCount: number;
                  };
                  try {
                    queryRes = await options.slicePruner.queryParquetRows({
                      bytes: readRes.bytes,
                      compiledWhere: parquetWhere,
                      limit,
                      offset,
                      ...(drilldownOrderBy ? { orderBy: drilldownOrderBy } : {}),
                      ...(candidateColPerms.allowedColumns
                        ? { allowedColumns: candidateColPerms.allowedColumns }
                        : {}),
                      ...(candidateColPerms.excludedColumns &&
                      candidateColPerms.excludedColumns.length > 0
                        ? { excludedColumns: candidateColPerms.excludedColumns }
                        : {}),
                    });
                  } catch (error) {
                    if (error instanceof InvalidDrilldownFilterError) {
                      throw error;
                    }
                    if (
                      error &&
                      typeof error === 'object' &&
                      'code' in error &&
                      (error as { code?: unknown }).code === 'INVALID_QUERY'
                    ) {
                      throw new InvalidDrilldownFilterError(
                        error instanceof Error ? error.message : 'Invalid drilldown query',
                      );
                    }
                    throw new SlicePrunerUnavailableError('Failed to execute Parquet drilldown query');
                  }
                  let projectedParquetRows: readonly Record<string, unknown>[] =
                    candidateColPerms.allowedColumns
                      ? queryRes.rows
                          .map((row) =>
                            projectRowToAllowedColumns(row, candidateColPerms.allowedColumns!),
                          )
                          .filter((row) => Object.keys(row).length > 0)
                      : queryRes.rows;
                  if (
                    candidateColPerms.excludedColumns &&
                    candidateColPerms.excludedColumns.length > 0
                  ) {
                    projectedParquetRows = projectedParquetRows.map((row) =>
                      excludeRowColumns(row, candidateColPerms.excludedColumns!),
                    );
                  }
                  if (candidateHasActiveExpr) {
                    scopeMode = 'scoped';
                  }
                  effectiveWhere = parquetWhere;
                  rows = projectedParquetRows;
                  totalCount = queryRes.totalCount;
                  truncated = offset + rows.length < totalCount;
                  executed = true;
                  break;
                }

                let rawRows: Record<string, unknown>[];
                try {
                  rawRows = parseJsonSliceRows(readRes.bytes).rows;
                } catch (error) {
                  if (error instanceof InvalidDrilldownFilterError) {
                    throw error;
                  }
                  throw new SlicePrunerUnavailableError('Failed to parse JSON drilldown slice');
                }
                const combinedPlan = intersectCerbosPlans(
                  result.plan,
                  body.plan as CerbosPlanInput | undefined,
                );
                const cerbosFiltered = filterRowsByCerbosPlan(
                  combinedPlan,
                  targetKind,
                  domainColumnWhitelists,
                  rawRows,
                  { maxDepth: 32, maxNodes: 512 },
                );
                const filtered = candidateHasActiveExpr
                  ? filterJsonRowsWithDataSourceExpressions({
                      rows: cerbosFiltered,
                      targetKind,
                      sliceName: candidateSliceName,
                      layer: 'layer2_row',
                      activeDataSourceKey: candidateActiveDataSourceKey,
                      principal: built.principal,
                      dataSourcePermissions: extractedDsPerms ?? undefined,
                    })
                  : cerbosFiltered;
                const dateFiltered = drilldownDateFilter
                  ? filterJsonRowsByDateRange(filtered, drilldownDateFilter)
                  : filtered;
                let projected = candidateColPerms.allowedColumns
                  ? dateFiltered
                      .map((row) =>
                        projectRowToAllowedColumns(row, candidateColPerms.allowedColumns!),
                      )
                      .filter((row) => Object.keys(row).length > 0)
                  : dateFiltered;
                if (
                  candidateColPerms.excludedColumns &&
                  candidateColPerms.excludedColumns.length > 0
                ) {
                  projected = projected.map((row) =>
                    excludeRowColumns(row, candidateColPerms.excludedColumns!),
                  );
                }
                if (drilldownOrderBy && drilldownOrderBy.length > 0) {
                  projected = sortJsonRowsByOrderBy(projected, drilldownOrderBy);
                }
                if (candidateHasActiveExpr) {
                  scopeMode = 'scoped';
                }
                effectiveWhere = drilldownDateFilter
                  ? intersectCompiledWhere(
                      candidateWhere,
                      buildDrilldownDateRangeWhere(drilldownDateFilter),
                    )
                  : candidateWhere;
                totalCount = projected.length;
                rows = projected.slice(offset, offset + limit);
                truncated = offset + rows.length < totalCount;
                executed = true;
                break;
              }

              if (!executed && sawParquetWithoutPruner) {
                sendError(
                  res,
                  503,
                  'SLICE_PRUNER_UNAVAILABLE',
                  'Parquet drilldown query requires ServerSlicePruner to be configured',
                );
                return;
              }
              if (!executed && sawDeniedCandidate) {
                await auditLogger.logEvent({
                  actorUserId: authed.session.user.userId,
                  eventAction: 'DRILLDOWN_DENIED',
                  channel: 'WEB',
                  resourceKind: targetKind,
                  permHash: authed.session.permHash,
                  decision: 'DENY',
                  detail: { reason: 'data_source_expression_denied' },
                });
                sendJson(res, 403, {
                  ok: false,
                  code: 'FORBIDDEN',
                  message: 'Drilldown denied by data source expression policy',
                  whereSql: '1 = 0',
                  params: [],
                  scopeMode: 'denied',
                  reason: 'policy_denied',
                  rows: [],
                  totalCount: 0,
                  truncated: false,
                });
                return;
              }
            }
          }

          await auditLogger.logEvent({
            actorUserId: authed.session.user.userId,
            eventAction: 'DRILLDOWN_EVAL',
            channel: 'WEB',
            resourceKind: targetKind,
            permHash: authed.session.permHash,
            decision: 'ALLOW',
            detail: { whereSql: effectiveWhere.sql, scopeMode, totalCount },
          });

          const response: DrilldownResponse = {
            ok: true,
            domainId: domainExtension.domainId,
            targetKind,
            layer: 'layer2_row',
            allowed: true,
            whereSql: effectiveWhere.sql,
            params: effectiveWhere.params,
            permHash: authed.session.permHash,
            rows,
            totalCount,
            total: totalCount,
            page: effectivePage,
            pageSize: limit,
            source: 'server_drilldown',
            truncated,
            scopeMode,
          };
          sendJson(res, 200, response);
          return;
        } catch (error) {
          if (error instanceof CerbosUnavailableError) {
            sendError(res, 503, 'CERBOS_UNAVAILABLE', error.message);
            return;
          }
          if (error instanceof SlicePrunerUnavailableError) {
            sendError(res, 503, 'SLICE_PRUNER_UNAVAILABLE', error.message);
            return;
          }
          if (error instanceof InvalidDrilldownFilterError) {
            sendError(res, 400, 'INVALID_DRILLDOWN_FILTER', error.message);
            return;
          }
          sendError(
            res,
            400,
            'INVALID_DRILLDOWN_FILTER',
            'Invalid drilldown filter',
          );
          return;
        }
      }

      try {
        const body = await readJsonBody(req);
        if (body.isPublicDashboard === true) {
          sendError(
            res,
            403,
            'PUBLIC_DRILLDOWN_DISABLED',
            'Row-level drilldown is disabled on public dashboards',
          );
          return;
        }

        let targetKind: string;
        if (body.targetKind === undefined) {
          targetKind = Object.keys(domainColumnWhitelists)[0] ?? 'default';
        } else if (
          typeof body.targetKind === 'string' &&
          Object.hasOwn(domainColumnWhitelists, body.targetKind)
        ) {
          targetKind = body.targetKind;
        } else {
          sendError(
            res,
            400,
            'INVALID_DRILLDOWN_FILTER',
            'Unknown drilldown targetKind',
          );
          return;
        }

        const plan: CerbosPlanInput =
          body.plan && typeof body.plan === 'object'
            ? (body.plan as CerbosPlanInput)
            : { kind: 'KIND_ALWAYS_ALLOWED' };

        const compiled = compileCerbosPlanToDuckDbWhere(
          plan,
          targetKind,
          domainColumnWhitelists,
        );

        sendJson(res, 200, {
          ok: true,
          domainId: domainExtension.domainId,
          targetKind,
          allowed: compiled.allowed,
          whereSql: compiled.sql,
          params: compiled.params,
          rows: [],
        });
      } catch (error) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_DRILLDOWN_FILTER',
          message:
            error instanceof InvalidDrilldownFilterError
              ? error.message
              : 'Invalid drilldown filter',
        });
      }
      return;
    }
    fellThrough = true;
  };

  await dispatch();
  return !fellThrough || res.headersSent || res.writableEnded;
}
