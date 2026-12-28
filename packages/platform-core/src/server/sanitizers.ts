import {
  extractExternalIdentities,
  normalizeExternalIdentities,
  type ApiDomainExtension,
  AuthUserIdentity,
  CerbosPrincipal,
  DirectoryUserItem,
  EffectiveDataSourcePermission,
  EffectivePermissionsResponse,
  EtlBatchAuditRecord,
  LakeReleaseVersionRecord,
  OrgDirectoryResponse,
  OrgUserNode,
  PlatformRole,
  ReleasePointerHistoryRecord,
  SanitizedBatchAuditSummary,
  SanitizedBatchGateOutcome,
  SanitizedPointerHistoryEntry,
  SanitizedReleaseVersionSummary,
  SanitizedSchedulerRunSummary,
  SchedulerLedgerRecord,
} from '@local-bi/contracts';
import type { PermissionsOrgLookup } from '../auth/permissions-resolver.ts';
import {
  InvalidDrilldownFilterError,
  type CerbosPlanInput,
  type CompiledDuckDbWhere,
} from '../cerbos/index.ts';
import {
  ManifestIntegrityError,
  sanitizeObservabilityText,
  type LakeArtifactEntry,
} from '../lake/release-pointer.ts';
import {
  resolveDepartmentHierarchy,
  type DepartmentHierarchyNode,
} from '../org-sync/index.ts';

export const LAYER1_SLICE_ACTIONS_SET = new Set([
  'view_menu',
  'view_summary',
  'view_agg_cube',
  'view_project_board',
  'view_calendar',
]);

export class SlicePrunerUnavailableError extends Error {
  readonly code = 'SLICE_PRUNER_UNAVAILABLE' as const;

  constructor(message: string) {
    super(message);
    this.name = 'SlicePrunerUnavailableError';
  }
}

export interface PrunedSliceCacheEntry {
  readonly bytes: Uint8Array | null;
  readonly rowCount: number;
  readonly byteSize: number;
  readonly sha256: string;
  readonly layer: 'layer1_summary' | 'layer2_row';
  readonly allowed: boolean;
  readonly conditional: boolean;
  readonly targetKind: string;
  readonly sliceName?: string;
  readonly compiledWhere: CompiledDuckDbWhere;
  readonly baseCerbosWhere?: CompiledDuckDbWhere;
  readonly whereHash: string;
  readonly dataSourceExpressionsHash?: string;
  readonly allowedColumns?: readonly string[] | null;
  readonly excludedColumns?: readonly string[] | null;
  readonly effectivePermissions?: EffectivePermissionsResponse | null;
  readonly principal?: CerbosPrincipal;
  readonly dataSourcePermissions?: Readonly<Record<string, EffectiveDataSourcePermission>>;
  readonly plan: CerbosPlanInput;
  readonly policyRevision: number;
  readonly expiresAtMs: number;
}

export function buildStemPairedArtifacts(
  slices: readonly NonNullable<ApiDomainExtension['slices']>[number][],
): Set<string> {
  const allowed = new Set<string>();
  for (const slice of slices) {
    allowed.add(slice.lakeArtifact);
    if (slice.lakeArtifact.endsWith('.json')) {
      allowed.add(`${slice.lakeArtifact.slice(0, -5)}.parquet`);
    } else if (slice.lakeArtifact.endsWith('.parquet')) {
      allowed.add(`${slice.lakeArtifact.slice(0, -8)}.json`);
    }
  }
  return allowed;
}

export function resolveManifestSliceArtifact(
  desc: NonNullable<ApiDomainExtension['slices']>[number],
  artifact: LakeArtifactEntry | undefined,
  requestedFormat: 'parquet' | 'json' | null,
): {
  readonly artifactPath: string;
  readonly format: 'parquet' | 'json';
  readonly rowCount: number;
  readonly byteSize: number;
  readonly sha256: string;
} {
  if (!artifact) {
    return {
      artifactPath: desc.lakeArtifact,
      format: desc.lakeArtifact.endsWith('.parquet') ? 'parquet' : 'json',
      rowCount: 0,
      byteSize: 0,
      sha256: 'uninitialized',
    };
  }
  if (requestedFormat && artifact.format !== requestedFormat) {
    const alt = artifact.alternates?.[requestedFormat];
    if (alt) {
      return {
        artifactPath: alt.path,
        format: requestedFormat,
        rowCount: artifact.rowCount,
        byteSize: alt.byteSize,
        sha256: alt.sha256,
      };
    }
  }
  return {
    artifactPath: artifact.path,
    format: artifact.format,
    rowCount: artifact.rowCount,
    byteSize: artifact.byteSize,
    sha256: artifact.sha256,
  };
}

export function stripArtifactExtension(artifactPath: string): string {
  return artifactPath.replace(/\.(parquet|json)$/i, '');
}

const MONTHLY_PARTITION_PATH_RE = /^partitions\/(.+)\/month=(\d{4}-(?:0[1-9]|1[0-2])|__null__)\.parquet$/;

/**
 * Extracts the parent artifact stem from a monthly partition path
 * (`partitions/<stem>/month=<YYYY-MM|__null__>.parquet`), or `null` for non-partition paths.
 */
export function resolvePartitionParentStem(artifactPath: string): string | null {
  const match = MONTHLY_PARTITION_PATH_RE.exec(artifactPath);
  return match ? match[1]! : null;
}

export function isLayer2SliceDescriptor(
  desc: NonNullable<ApiDomainExtension['slices']>[number],
): boolean {
  return (
    desc.layer === 'layer2_row' ||
    (desc.layer !== 'layer1_summary' && !LAYER1_SLICE_ACTIONS_SET.has(desc.cerbosAction))
  );
}

export function parseJsonSliceRows(rawBytes: Uint8Array): {
  readonly rows: Record<string, unknown>[];
  readonly wrapResult: (filtered: Record<string, unknown>[]) => Buffer;
} {
  const parsed: unknown = JSON.parse(Buffer.from(rawBytes).toString('utf-8'));
  if (Array.isArray(parsed)) {
    return {
      rows: parsed as Record<string, unknown>[],
      wrapResult: (filtered) => Buffer.from(JSON.stringify(filtered), 'utf-8'),
    };
  }
  if (
    parsed !== null &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as { rows?: unknown }).rows)
  ) {
    const envelope = parsed as Record<string, unknown>;
    return {
      rows: envelope.rows as Record<string, unknown>[],
      wrapResult: (filtered) => Buffer.from(JSON.stringify({ ...envelope, rows: filtered }), 'utf-8'),
    };
  }
  throw new InvalidDrilldownFilterError('Unsupported JSON slice payload shape');
}

function arrayStringEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function slimAttributesRecord(
  attrs: Record<string, unknown> | undefined,
  redundantLists?: {
    readonly deptIds?: readonly string[];
    readonly ancestorDeptIds?: readonly string[];
  },
): Record<string, unknown> | undefined {
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) {
    return undefined;
  }
  let out: Record<string, unknown> | undefined;
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null) {
      continue;
    }
    if (typeof val === 'string' && val.trim().length === 0) {
      continue;
    }
    if (Array.isArray(val)) {
      if (val.length === 0) {
        continue;
      }
      if (
        key === 'deptIds' &&
        redundantLists?.deptIds &&
        val.every((item): item is string => typeof item === 'string') &&
        arrayStringEqual(val, redundantLists.deptIds)
      ) {
        continue;
      }
      if (
        key === 'ancestorDeptIds' &&
        redundantLists?.ancestorDeptIds &&
        val.every((item): item is string => typeof item === 'string') &&
        arrayStringEqual(val, redundantLists.ancestorDeptIds)
      ) {
        continue;
      }
    }
    if (!out) {
      out = {};
    }
    out[key] = val;
  }
  return out;
}

export function slimOrgDirectorySnapshotForHttp(
  snapshot: OrgDirectoryResponse['snapshot'],
): OrgDirectoryResponse['snapshot'] {
  const departments = snapshot.departments.map((dept) => {
    const rawDept = dept as OrgDirectoryResponse['snapshot']['departments'][number] & {
      readonly attributes?: Record<string, unknown>;
    };
    if (!rawDept.attributes) {
      return dept;
    }
    const slimAttrs = slimAttributesRecord(rawDept.attributes);
    const { attributes: _origAttrs, ...rest } = rawDept;
    return (slimAttrs ? { ...rest, attributes: slimAttrs } : rest) as typeof dept;
  });
  const users = snapshot.users.map((user) => {
    const slimAttrs = slimAttributesRecord(user.attributes as Record<string, unknown> | undefined, {
      deptIds: user.deptIds,
      ancestorDeptIds: user.ancestorDeptIds,
    });
    const { attributes: _origAttrs, ...rest } = user;
    return slimAttrs ? { ...rest, attributes: slimAttrs } : rest;
  });
  return {
    schemaVersion: snapshot.schemaVersion,
    providerId: snapshot.providerId,
    generatedAt: snapshot.generatedAt,
    cursor: snapshot.cursor,
    departments,
    users,
    dedupEventIds: [],
  };
}

export interface SlimDirectoryUserItemOptions {
  /** Only platform_admin callers may receive cross-app union_id / feishu_union_id identifiers. */
  readonly includeSensitiveIdentifiers?: boolean;
}

export function slimDirectoryUserItem(
  item: DirectoryUserItem,
  options?: SlimDirectoryUserItemOptions,
): DirectoryUserItem {
  const includeSensitiveIdentifiers = options?.includeSensitiveIdentifiers === true;
  const rawExternalIdentities = normalizeExternalIdentities(item.externalIdentities);
  let externalIdentities = rawExternalIdentities;
  if (!includeSensitiveIdentifiers && rawExternalIdentities) {
    const filteredEntries = Object.entries(rawExternalIdentities).filter(
      ([key]) => key !== 'feishu_union_id' && key !== 'union_id' && key !== 'unionId',
    );
    externalIdentities =
      filteredEntries.length > 0 ? Object.fromEntries(filteredEntries) : undefined;
  }
  const openId = item.open_id?.trim() || undefined;
  const unionId = includeSensitiveIdentifiers ? item.union_id?.trim() || undefined : undefined;
  const email = item.email?.trim() || undefined;
  const jobTitle = item.jobTitle?.trim() || undefined;
  const avatarUrl = item.avatarUrl?.trim() || undefined;
  const l1DeptId = item.l1DeptId?.trim() || undefined;
  const l1DeptName = item.l1DeptName?.trim() || undefined;
  const l2DeptId = item.l2DeptId?.trim() || undefined;
  const l2DeptName = item.l2DeptName?.trim() || undefined;
  const deptIds =
    item.deptIds && item.deptIds.length > 0 ? item.deptIds : undefined;
  return {
    userId: item.userId,
    ...(externalIdentities !== undefined ? { externalIdentities } : {}),
    ...(openId !== undefined ? { open_id: openId } : {}),
    ...(unionId !== undefined ? { union_id: unionId } : {}),
    name: item.name,
    ...(email !== undefined ? { email } : {}),
    ...(jobTitle !== undefined ? { jobTitle } : {}),
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    primaryDeptId: item.primaryDeptId,
    ...(deptIds !== undefined ? { deptIds } : {}),
    ...(l1DeptId !== undefined ? { l1DeptId } : {}),
    ...(l1DeptName !== undefined ? { l1DeptName } : {}),
    ...(l2DeptId !== undefined ? { l2DeptId } : {}),
    ...(l2DeptName !== undefined ? { l2DeptName } : {}),
    departmentPath: item.departmentPath,
    isSynthetic: item.isSynthetic,
  };
}

export const VALID_BATCH_AUDIT_STATUSES = new Set<EtlBatchAuditRecord['status']>([
  'RUNNING',
  'PASSED',
  'FAILED',
  'ROLLED_BACK',
]);
export const SAFE_GATE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const SENSITIVE_METRIC_KEY_RE =
  /secret|token|password|passwd|webhook|email|phone|mobile|open_?id|union_?id|user_?id|employee|credential|authorization|cookie|sig|access_key|signing_key|url|endpoint|switched_by/i;
export const SYSTEM_ACTOR_IDS = new Set([
  'SYSTEM',
  'FILE_SEED',
  'STORAGE_SEED',
  'SCHEDULER',
  'PIPELINE',
  'CI',
]);
export const MAX_DIRECTORY_SEARCH_LIMIT = 200;
export const MAX_ROLLBACK_REASON_LENGTH = 512;
export const DAILY_SCHEDULE_WINDOW = {
  windowId: '1900',
  timezone: 'Asia/Shanghai',
  batchStartHhmm: '19:00',
  reportDispatchHhmm: '19:00',
} as const;

export function mapActorScope(switchedBy: string): 'system' | 'admin' {
  const upper = switchedBy.trim().toUpperCase();
  if (
    upper.length === 0 ||
    SYSTEM_ACTOR_IDS.has(upper) ||
    upper.startsWith('SYSTEM_') ||
    upper.startsWith('AUTO_')
  ) {
    return 'system';
  }
  return 'admin';
}

export function sanitizeGateMetrics(
  raw: unknown,
): Readonly<Record<string, number | string | boolean | null>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, number | string | boolean | null> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (SENSITIVE_METRIC_KEY_RE.test(key)) {
      continue;
    }
    if (val === null || typeof val === 'boolean') {
      out[key] = val;
    } else if (typeof val === 'number') {
      if (Number.isFinite(val)) {
        out[key] = val;
      }
    } else if (typeof val === 'string') {
      out[key] = sanitizeObservabilityText(val);
    }
  }
  return out;
}

export function sanitizeBatchGateOutcome(raw: unknown): SanitizedBatchGateOutcome | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const gateName = String(rec.gateName ?? rec.gate_name ?? '').trim();
  if (!gateName) {
    return null;
  }
  const rawStage = String(rec.stage ?? 'pre_transform');
  const stage: SanitizedBatchGateOutcome['stage'] =
    rawStage === 'post_transform' ? 'post_transform' : 'pre_transform';
  const rawSeverity = String(rec.severity ?? 'blocking');
  const severity: SanitizedBatchGateOutcome['severity'] =
    rawSeverity === 'warning' ? 'warning' : 'blocking';
  return {
    gateName: sanitizeObservabilityText(gateName),
    stage,
    severity,
    passed: Boolean(rec.passed ?? false),
    detail: sanitizeObservabilityText(String(rec.detail ?? '')),
    metrics: sanitizeGateMetrics(rec.metrics),
  };
}

export function sanitizeBatchAuditSummary(record: EtlBatchAuditRecord): SanitizedBatchAuditSummary {
  const gs = (record.gateSummary ?? {}) as Record<string, unknown>;
  const rawGates = Array.isArray(gs.gates) ? gs.gates : [];
  const gates: SanitizedBatchGateOutcome[] = [];
  for (const rawGate of rawGates) {
    const sanitized = sanitizeBatchGateOutcome(rawGate);
    if (sanitized) {
      gates.push(sanitized);
    }
  }

  const rawDataVersion = gs.dataVersion ?? gs.data_version;
  const dataVersion =
    typeof rawDataVersion === 'string' && rawDataVersion.trim().length > 0
      ? sanitizeObservabilityText(rawDataVersion.trim())
      : null;

  const rawSourceMode = gs.sourceMode ?? gs.source_mode;
  const sourceMode: SanitizedBatchAuditSummary['sourceMode'] =
    rawSourceMode === 'local-synthetic' || rawSourceMode === 'feishu-bitable'
      ? rawSourceMode
      : null;

  const rawBlockedStage = gs.blockedStage ?? gs.blocked_stage;
  const blockedStage =
    typeof rawBlockedStage === 'string' && rawBlockedStage.trim().length > 0
      ? sanitizeObservabilityText(rawBlockedStage.trim())
      : null;

  const rawRetainedVersion = gs.retainedVersion ?? gs.retained_version;
  const retainedVersion =
    typeof rawRetainedVersion === 'string' && rawRetainedVersion.trim().length > 0
      ? sanitizeObservabilityText(rawRetainedVersion.trim())
      : null;

  const rawGatesPassed = gs.gatesPassed ?? gs.gates_passed;
  const gatesPassed =
    typeof rawGatesPassed === 'boolean'
      ? rawGatesPassed
      : record.status === 'PASSED';

  const rowCounts: Record<string, number> = {};
  for (const [k, v] of Object.entries(record.rowCounts ?? {})) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      rowCounts[k] = v;
    }
  }

  return {
    batchId: sanitizeObservabilityText(record.batchId),
    status: record.status,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    dataVersion,
    isSynthetic: Boolean(gs.isSynthetic ?? gs.is_synthetic ?? true),
    sourceMode,
    dryRun: Boolean(gs.dryRun ?? gs.dry_run ?? false),
    gatesPassed,
    blockedStage,
    retainedVersion,
    fallbackToRetained: Boolean(gs.fallbackToRetained ?? gs.fallback_to_retained ?? false),
    rowCounts,
    gates,
  };
}

export function sanitizeSchedulerRunSummary(run: SchedulerLedgerRecord): SanitizedSchedulerRunSummary {
  return {
    runId: sanitizeObservabilityText(run.runId),
    bizDate: run.bizDate,
    windowId: run.windowId,
    status: run.status,
    dataVersion: run.dataVersion ? sanitizeObservabilityText(run.dataVersion) : null,
    activeVersionAfter: run.activeVersionAfter
      ? sanitizeObservabilityText(run.activeVersionAfter)
      : null,
    reportsDispatched: run.reportsDispatched,
    fallbackToRetained: run.fallbackToRetained,
    blockedStage: run.blockedStage ? sanitizeObservabilityText(run.blockedStage) : null,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
  };
}

export function sanitizeReleaseVersionSummary(
  version: LakeReleaseVersionRecord,
  activeVersion: string | null,
): SanitizedReleaseVersionSummary {
  return {
    dataVersion: version.dataVersion,
    publishedAt: version.publishedAt,
    verifiedAt: version.verifiedAt,
    artifactCount: version.artifactCount,
    totalByteSize: version.totalByteSize,
    storageBackend: version.storageBackend,
    isSynthetic: version.isSynthetic,
    sourceMode: version.sourceMode,
    manifestSha256: version.manifestSha256,
    isActive: activeVersion !== null && version.dataVersion === activeVersion,
  };
}

export function sanitizePointerHistoryEntry(
  entry: ReleasePointerHistoryRecord,
): SanitizedPointerHistoryEntry {
  return {
    historyId: entry.historyId,
    action: entry.action,
    fromVersion: entry.fromVersion,
    toVersion: entry.toVersion,
    pointerRevision: entry.pointerRevision,
    actorScope: mapActorScope(entry.switchedBy),
    reason: sanitizeObservabilityText(entry.reason),
    switchedAt: entry.switchedAt,
  };
}

export function readAuxiliarySafe<T>(reader: () => readonly T[]): readonly T[] {
  try {
    return reader();
  } catch (err) {
    if (err instanceof ManifestIntegrityError) {
      throw err;
    }
    return [];
  }
}

export function resolveRecordTimestampMs(completedAt: string | null, startedAt: string): number {
  const parsedCompleted = completedAt ? Date.parse(completedAt) : Number.NaN;
  if (Number.isFinite(parsedCompleted)) {
    return parsedCompleted;
  }
  const parsedStarted = Date.parse(startedAt);
  return Number.isFinite(parsedStarted) ? parsedStarted : Number.NEGATIVE_INFINITY;
}

export function nonEmptyDirectoryString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const SAVED_VIEW_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
export const SAVED_VIEW_SCOPE_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;
export const SAVED_VIEW_MAX_NAME_LENGTH = 120;
export const SAVED_VIEW_MAX_REORDER_IDS = 500;
export const SAVED_VIEW_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidSavedViewId(raw: string): boolean {
  return (
    raw !== 'reorder' &&
    !SAVED_VIEW_FORBIDDEN_KEYS.has(raw) &&
    SAVED_VIEW_ID_RE.test(raw)
  );
}

export function isValidSavedViewScope(raw: string): boolean {
  return SAVED_VIEW_SCOPE_RE.test(raw);
}

export function hasUnsafeSavedViewObjectKeys(value: unknown, depth = 0): boolean {
  if (depth > 32) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasUnsafeSavedViewObjectKeys(item, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (SAVED_VIEW_FORBIDDEN_KEYS.has(key)) {
        return true;
      }
      if (hasUnsafeSavedViewObjectKeys(obj[key], depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

export function isPlainDirectoryRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveDirectoryUserIsSynthetic(
  user: OrgUserNode & { readonly isSynthetic?: boolean },
  defaultSynthetic: boolean,
): boolean {
  const attrs = isPlainDirectoryRecord(user.attributes) ? user.attributes : {};
  if (typeof user.isSynthetic === 'boolean') {
    return user.isSynthetic;
  }
  if (typeof attrs.isSynthetic === 'boolean') {
    return attrs.isSynthetic;
  }
  return defaultSynthetic;
}

export function mapOrgUserToDirectoryItem(
  user: OrgUserNode & {
    readonly ancestorDeptIds?: readonly string[];
    readonly deptIds?: readonly string[];
    readonly isSynthetic?: boolean;
  },
  deptMap: ReadonlyMap<string, DepartmentHierarchyNode>,
  defaultSynthetic: boolean,
  feishuMode: boolean,
): DirectoryUserItem {
  const attrs = isPlainDirectoryRecord(user.attributes) ? user.attributes : {};
  const externalIdentities = extractExternalIdentities({
    userId: user.userId,
    externalProvider: user.externalProvider,
    externalSubjectId: user.externalSubjectId,
    externalIdentities: user.externalIdentities,
    attributes: attrs,
  });
  const openId =
    nonEmptyDirectoryString(attrs.open_id) ??
    nonEmptyDirectoryString(attrs.openId) ??
    nonEmptyDirectoryString(externalIdentities?.feishu_open_id) ??
    (user.externalSubjectId.startsWith('ou_') ? user.externalSubjectId : undefined);
  const unionId =
    nonEmptyDirectoryString(attrs.union_id) ??
    nonEmptyDirectoryString(attrs.unionId) ??
    nonEmptyDirectoryString(externalIdentities?.feishu_union_id) ??
    (user.externalSubjectId.startsWith('on_') ? user.externalSubjectId : undefined);
  const avatarUrl = nonEmptyDirectoryString(attrs.avatarUrl);
  const jobTitle = nonEmptyDirectoryString(attrs.jobTitle);
  const attrDeptIds = Array.isArray(attrs.deptIds)
    ? attrs.deptIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : undefined;
  const rawDeptIds = user.deptIds && user.deptIds.length > 0 ? user.deptIds : attrDeptIds;
  const deptIds =
    rawDeptIds && rawDeptIds.length > 0
      ? Array.from(
          new Set(
            [user.primaryDeptId, ...rawDeptIds]
              .map((id) => id.trim())
              .filter((id) => id.length > 0),
          ),
        )
      : user.primaryDeptId
        ? [user.primaryDeptId]
        : [];
  const attrAncestors = Array.isArray(attrs.ancestorDeptIds)
    ? attrs.ancestorDeptIds.filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      )
    : undefined;
  const ancestorDeptIds =
    user.ancestorDeptIds && user.ancestorDeptIds.length > 0
      ? user.ancestorDeptIds
      : attrAncestors && attrAncestors.length > 0
        ? attrAncestors
        : deptMap.get(user.primaryDeptId)?.ancestorDeptIds;

  const hierarchy = resolveDepartmentHierarchy(user.primaryDeptId, deptMap, ancestorDeptIds);
  const isSynthetic = resolveDirectoryUserIsSynthetic(user, defaultSynthetic);
  const userId = feishuMode
    ? openId
      ? `feishu:${openId}`
      : user.userId.startsWith('feishu:')
        ? user.userId
        : `feishu:${user.userId}`
    : user.userId;

  return {
    userId,
    ...(externalIdentities !== undefined ? { externalIdentities } : {}),
    ...(openId !== undefined ? { open_id: openId } : {}),
    ...(unionId !== undefined ? { union_id: unionId } : {}),
    name: user.displayName,
    ...(jobTitle !== undefined ? { jobTitle } : {}),
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    primaryDeptId: user.primaryDeptId,
    ...(deptIds.length > 0 ? { deptIds } : {}),
    ...(hierarchy.l1DeptId !== undefined ? { l1DeptId: hierarchy.l1DeptId } : {}),
    ...(hierarchy.l1DeptName !== undefined ? { l1DeptName: hierarchy.l1DeptName } : {}),
    ...(hierarchy.l2DeptId !== undefined ? { l2DeptId: hierarchy.l2DeptId } : {}),
    ...(hierarchy.l2DeptName !== undefined ? { l2DeptName: hierarchy.l2DeptName } : {}),
    departmentPath: hierarchy.departmentPath,
    isSynthetic,
  };
}

const PINYIN_COLLATOR = new Intl.Collator('zh-Hans-CN-u-co-pinyin');
const PINYIN_INITIAL_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ['z', '匝'],
  ['y', '压'],
  ['x', '昔'],
  ['w', '挖'],
  ['t', '塌'],
  ['s', '撒'],
  ['r', '然'],
  ['q', '期'],
  ['p', '啪'],
  ['o', '哦'],
  ['n', '拿'],
  ['m', '妈'],
  ['l', '垃'],
  ['k', '喀'],
  ['j', '击'],
  ['h', '哈'],
  ['g', '噶'],
  ['f', '发'],
  ['e', '蛾'],
  ['d', '搭'],
  ['c', '擦'],
  ['b', '芭'],
  ['a', '啊'],
];

export function extractPinyinInitials(text: string): string {
  let out = '';
  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch)) {
      for (const [letter, boundary] of PINYIN_INITIAL_BOUNDARIES) {
        if (PINYIN_COLLATOR.compare(ch, boundary) >= 0) {
          out += letter;
          break;
        }
      }
    } else if (/[a-zA-Z0-9]/.test(ch)) {
      out += ch.toLowerCase();
    }
  }
  return out;
}

export interface DirectorySearchEntry {
  readonly item: DirectoryUserItem;
  readonly ancestorDeptIds: readonly string[];
  readonly deptNames: readonly string[];
  readonly searchEmail?: string;
  readonly searchMobile?: string;
  readonly searchEnName?: string;
}

export function collectDeptNamesForUser(
  item: DirectoryUserItem,
  deptMap: ReadonlyMap<string, DepartmentHierarchyNode>,
): readonly string[] {
  const names = new Set<string>(item.departmentPath);
  for (const dId of item.deptIds ?? [item.primaryDeptId]) {
    const name = nonEmptyDirectoryString(deptMap.get(dId)?.name);
    if (name) {
      names.add(name);
    }
  }
  return Array.from(names);
}

export function buildDirectorySearchEntryFromOrgUser(
  user: OrgUserNode & {
    readonly ancestorDeptIds?: readonly string[];
    readonly deptIds?: readonly string[];
    readonly isSynthetic?: boolean;
  },
  deptMap: ReadonlyMap<string, DepartmentHierarchyNode>,
  defaultSynthetic: boolean,
  feishuMode: boolean,
): DirectorySearchEntry {
  const item = mapOrgUserToDirectoryItem(user, deptMap, defaultSynthetic, feishuMode);
  const attrs = isPlainDirectoryRecord(user.attributes) ? user.attributes : {};
  const attrAncestors = Array.isArray(attrs.ancestorDeptIds)
    ? attrs.ancestorDeptIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  const ancestorSet = new Set<string>([
    ...(user.ancestorDeptIds ?? []),
    ...attrAncestors,
    ...(deptMap.get(user.primaryDeptId)?.ancestorDeptIds ?? []),
  ]);
  for (const dId of item.deptIds ?? []) {
    for (const ancId of deptMap.get(dId)?.ancestorDeptIds ?? []) {
      ancestorSet.add(ancId);
    }
  }
  return {
    item,
    ancestorDeptIds: Array.from(ancestorSet),
    deptNames: collectDeptNamesForUser(item, deptMap),
    searchEmail: nonEmptyDirectoryString(attrs.email),
    searchMobile: nonEmptyDirectoryString(attrs.mobile),
    searchEnName:
      nonEmptyDirectoryString(attrs.enName) ?? nonEmptyDirectoryString(attrs.en_name),
  };
}

export function matchesDepartmentFilter(
  entry: DirectorySearchEntry,
  filterDeptId: string,
  deptMap: ReadonlyMap<string, DepartmentHierarchyNode>,
): boolean {
  if (entry.item.primaryDeptId === filterDeptId) {
    return true;
  }
  if (entry.item.deptIds?.includes(filterDeptId)) {
    return true;
  }
  if (entry.ancestorDeptIds.includes(filterDeptId)) {
    return true;
  }
  for (const deptId of [entry.item.primaryDeptId, ...(entry.item.deptIds ?? [])]) {
    const visited = new Set<string>();
    let curr: string | null | undefined = deptId;
    while (curr && !visited.has(curr)) {
      if (curr === filterDeptId) {
        return true;
      }
      visited.add(curr);
      curr = deptMap.get(curr)?.parentDeptId;
    }
  }
  return false;
}

export interface MatchesKeywordFilterOptions {
  /**
   * Only platform_admin callers may match redacted email/mobile PII fields.
   * Defaults to false (fail-closed) to prevent character-by-character search-oracle leaks.
   */
  readonly allowPiiSearch?: boolean;
}

export function matchesKeywordFilter(
  entry: DirectorySearchEntry,
  lowerQuery: string,
  options?: MatchesKeywordFilterOptions,
): boolean {
  if (entry.item.name.toLowerCase().includes(lowerQuery)) {
    return true;
  }
  if (entry.searchEnName && entry.searchEnName.toLowerCase().includes(lowerQuery)) {
    return true;
  }
  const initials = extractPinyinInitials(entry.item.name);
  if (initials.length > 0 && initials.includes(lowerQuery)) {
    return true;
  }
  if (options?.allowPiiSearch === true) {
    if (entry.searchEmail && entry.searchEmail.toLowerCase().includes(lowerQuery)) {
      return true;
    }
    if (entry.searchMobile && entry.searchMobile.toLowerCase().includes(lowerQuery)) {
      return true;
    }
  }
  if (entry.item.jobTitle && entry.item.jobTitle.toLowerCase().includes(lowerQuery)) {
    return true;
  }
  if (entry.item.departmentPath.some((name) => name.toLowerCase().includes(lowerQuery))) {
    return true;
  }
  if (entry.deptNames.some((name) => name.toLowerCase().includes(lowerQuery))) {
    return true;
  }
  return false;
}

export type DirectoryFixtureUserNode = OrgUserNode & {
  readonly ancestorDeptIds?: readonly string[];
  readonly deptIds?: readonly string[];
  readonly roles?: readonly PlatformRole[];
  readonly permVersion?: number;
  readonly isSynthetic?: boolean;
};

export type PermissionsOrgUserShape = NonNullable<ReturnType<PermissionsOrgLookup['getUser']>>;
export type PermissionsOrgDeptShape = NonNullable<ReturnType<PermissionsOrgLookup['getDepartment']>>;

export function normalizeDirectoryUserToOrgShape(
  user: DirectoryFixtureUserNode,
  deptMap: ReadonlyMap<string, PermissionsOrgDeptShape>,
): PermissionsOrgUserShape & { readonly displayName: string; readonly roles: readonly PlatformRole[] } {
  const attrs = isPlainDirectoryRecord(user.attributes) ? user.attributes : {};
  const attrDeptIds = Array.isArray(attrs.deptIds)
    ? attrs.deptIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  const rawDeptIds = user.deptIds && user.deptIds.length > 0 ? user.deptIds : attrDeptIds;
  const deptIds = Array.from(
    new Set([user.primaryDeptId, ...rawDeptIds].map((id) => id.trim()).filter(Boolean)),
  );
  const attrAncestors = Array.isArray(attrs.ancestorDeptIds)
    ? attrs.ancestorDeptIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  const deptAncestors = deptMap.get(user.primaryDeptId)?.ancestorDeptIds ?? [];
  const ancestorDeptIds =
    user.ancestorDeptIds && user.ancestorDeptIds.length > 0
      ? [...user.ancestorDeptIds]
      : attrAncestors.length > 0
        ? attrAncestors
        : [...deptAncestors];
  const rawRoles = Array.isArray(user.roles)
    ? user.roles
    : Array.isArray(attrs.roles)
      ? attrs.roles
      : [];
  const validRoles = rawRoles.filter(
    (r): r is PlatformRole => r === 'platform_admin' || r === 'platform_user',
  );
  return {
    userId: user.userId,
    displayName: user.displayName,
    primaryDeptId: user.primaryDeptId,
    deptIds: deptIds.length > 0 ? deptIds : user.primaryDeptId ? [user.primaryDeptId] : [],
    ancestorDeptIds,
    externalProvider: user.externalProvider,
    externalSubjectId: user.externalSubjectId,
    status: user.status,
    roles: validRoles.length > 0 ? validRoles : ['platform_user'],
    attributes: attrs,
  };
}

export function buildDirectoryUserIdentity(
  user: PermissionsOrgUserShape & { readonly displayName: string; readonly roles: readonly PlatformRole[] },
  deptMap: ReadonlyMap<string, PermissionsOrgDeptShape>,
  globalEpoch: number,
  permVersion: number,
  isSynthetic: boolean,
): AuthUserIdentity {
  const attrs = user.attributes ?? {};
  const email = nonEmptyDirectoryString(attrs.email);
  const avatarUrl = nonEmptyDirectoryString(attrs.avatarUrl);
  const departmentName = deptMap.get(user.primaryDeptId)?.name;
  return {
    userId: user.userId,
    displayName: user.displayName,
    ...(email !== undefined ? { email } : {}),
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    departmentId: user.primaryDeptId,
    ...(departmentName !== undefined ? { departmentName } : {}),
    ancestorDeptIds: [...user.ancestorDeptIds],
    roles: [...user.roles],
    activeSecurityEpoch: globalEpoch,
    permVersion,
    isSynthetic,
    externalProvider: user.externalProvider,
    externalSubjectId: user.externalSubjectId,
  };
}

export function createOverlayOrgLookup(
  deptMap: ReadonlyMap<string, PermissionsOrgDeptShape>,
  userById: ReadonlyMap<string, PermissionsOrgUserShape>,
  fallbackOrgStore?: PermissionsOrgLookup,
): PermissionsOrgLookup {
  return {
    getDepartment(deptId) {
      return deptMap.get(deptId) ?? fallbackOrgStore?.getDepartment(deptId) ?? null;
    },
    listDepartments() {
      if (!fallbackOrgStore) {
        return Array.from(deptMap.values());
      }
      const merged = new Map<string, PermissionsOrgDeptShape>();
      for (const d of fallbackOrgStore.listDepartments()) {
        if (!d.isDeleted) merged.set(d.deptId, d);
      }
      for (const [id, d] of deptMap.entries()) {
        merged.set(id, d);
      }
      return Array.from(merged.values());
    },
    getUser(userId) {
      return fallbackOrgStore?.getUser(userId) ?? userById.get(userId) ?? null;
    },
    getUserByExternalSubject(externalProvider, externalSubjectId) {
      const fromStore = fallbackOrgStore?.getUserByExternalSubject?.(externalProvider, externalSubjectId);
      if (fromStore) {
        return fromStore;
      }
      for (const u of userById.values()) {
        if (u.externalProvider === externalProvider && u.externalSubjectId === externalSubjectId) {
          return u;
        }
      }
      return null;
    },
  };
}
