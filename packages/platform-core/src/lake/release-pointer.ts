import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import {
  ERROR_CODES,
  type BitableDataSourceMode,
  type DailyReportFileEntry,
  type DatasetTaxonomyManifest,
  type EtlBatchAuditRecord,
  type LakeReleaseVersionRecord,
  type ObjectStorageDriver,
  type ReleasePointerAction,
  type ReleasePointerHistoryRecord,
  type ReportScope,
  type RollbackDrillReceipt,
  type SchedulerLedgerRecord,
  type SchedulerLedgerStatus,
  type SliceRole,
  type TableDateRangePolicy,
  type TableKind,
  type TaxonomyManifestRef,
  type WarmupReceiptSummary,
  type WarmupTierTelemetrySummary,
} from '@local-bi/contracts';
import {
  LocalFilesystemObjectStorageAdapter,
  normalizeStorageKey,
  ObjectNotFoundError,
  type ObjectStorageAdapter,
} from './object-storage.ts';

export interface ReleasePointerRecord {
  readonly domainId: string;
  readonly activeVersion: string;
  readonly previousVersion: string | null;
  readonly switchedAt: string;
  readonly manifestPath: string;
  readonly manifestSha256?: string | null;
  readonly storageBackend?: ObjectStorageDriver;
  readonly storageBucket?: string | null;
  readonly storagePrefix?: string;
  readonly isSynthetic?: boolean;
  readonly sourceMode?: BitableDataSourceMode;
  readonly pointerRevision?: number;
  readonly batchId?: string | null;
}

export interface LakeArtifactAlternate {
  readonly path: string;
  readonly byteSize: number;
  readonly sha256: string;
}

export interface LakeArtifactEntry {
  readonly name: string;
  readonly path: string;
  readonly rowCount: number;
  readonly byteSize: number;
  readonly sha256: string;
  readonly format: 'parquet' | 'json';
  readonly compression?: 'uncompressed' | 'gzip';
  readonly sliceRole?: SliceRole;
  readonly deprecatedLegacy?: boolean;
  readonly canonicalSliceName?: string;
  readonly tableKind?: TableKind;
  readonly dateRangePolicy?: TableDateRangePolicy;
  readonly alternates?: {
    readonly json?: LakeArtifactAlternate;
    readonly parquet?: LakeArtifactAlternate;
  };
}

export interface LakePartitionManifestItem {
  readonly artifact: string;
  readonly month: string;
  readonly path: string;
  readonly rowCount: number;
  readonly byteSize: number;
  readonly sha256: string;
  readonly contentHash?: string;
  readonly carriedForwardFromVersion?: string | null;
}

export interface ReleaseManifestPartitions {
  readonly schemaVersion: 1;
  readonly partitionBy: 'month' | 'day';
  readonly items: readonly LakePartitionManifestItem[];
}

export interface ReleaseManifestRecord {
  readonly domainId: string;
  readonly dataVersion: string;
  readonly generatedAt: string;
  readonly isSynthetic?: boolean;
  readonly sourceMode?: BitableDataSourceMode;
  readonly storageBackend?: ObjectStorageDriver;
  readonly manifestSha256?: string;
  readonly taxonomyManifest?: TaxonomyManifestRef;
  readonly partitions?: ReleaseManifestPartitions;
  readonly artifacts: readonly LakeArtifactEntry[];
}

export interface ManifestIntegrityVerificationResult {
  readonly ok: true;
  readonly manifest: ReleaseManifestRecord;
  readonly manifestSha256: string;
  readonly verifiedArtifacts: number;
}

export class ManifestIntegrityError extends Error {
  readonly code = ERROR_CODES.MANIFEST_INTEGRITY_ERROR;

  constructor(message: string) {
    super(message);
    this.name = 'ManifestIntegrityError';
  }
}

const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function assertSafeLakeIdentifier(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    !SAFE_IDENTIFIER_RE.test(value)
  ) {
    throw new ManifestIntegrityError(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
  return value;
}

export function assertSafeIsoDate(value: string, label = 'reportDate'): string {
  if (typeof value !== 'string' || !SAFE_ISO_DATE_RE.test(value)) {
    throw new ManifestIntegrityError(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    throw new ManifestIntegrityError(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    throw new ManifestIntegrityError(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
  return value;
}

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function verifyParquetMagicBytes(data: Uint8Array, label: string): void {
  if (data.length < 12) {
    throw new ManifestIntegrityError(
      `Parquet artifact ${label} is truncated (${data.length} bytes < 12 bytes)`,
    );
  }
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const header = buf.subarray(0, 4).toString('ascii');
  const trailer = buf.subarray(buf.length - 4).toString('ascii');
  if (header !== 'PAR1' || trailer !== 'PAR1') {
    throw new ManifestIntegrityError(
      `Parquet artifact ${label} failed PAR1 header/trailer magic check`,
    );
  }
}

export function findExpectedManifestArtifact(
  manifest: ReleaseManifestRecord | null | undefined,
  artifactRelPath: string,
): { readonly byteSize: number; readonly sha256: string } | null {
  if (!manifest || !Array.isArray(manifest.artifacts)) {
    return null;
  }
  for (const entry of manifest.artifacts) {
    if (entry.path === artifactRelPath) {
      return { byteSize: entry.byteSize, sha256: entry.sha256 };
    }
    if (entry.alternates?.json?.path === artifactRelPath) {
      return {
        byteSize: entry.alternates.json.byteSize,
        sha256: entry.alternates.json.sha256,
      };
    }
    if (entry.alternates?.parquet?.path === artifactRelPath) {
      return {
        byteSize: entry.alternates.parquet.byteSize,
        sha256: entry.alternates.parquet.sha256,
      };
    }
  }
  if (Array.isArray(manifest.partitions?.items)) {
    for (const part of manifest.partitions!.items) {
      if (part && part.path === artifactRelPath) {
        return { byteSize: part.byteSize, sha256: part.sha256 };
      }
    }
  }
  return null;
}

export function verifySliceBytesAgainstManifest(input: {
  readonly domainId: string;
  readonly dataVersion: string;
  readonly manifest: ReleaseManifestRecord | null | undefined;
  readonly artifactRelPath: string;
  readonly bytes: Uint8Array;
}): void {
  const { domainId, dataVersion, manifest, artifactRelPath, bytes } = input;
  if (!manifest) {
    throw new ManifestIntegrityError(
      `Release manifest missing for ${domainId}/${dataVersion}`,
    );
  }
  const expected = findExpectedManifestArtifact(manifest, artifactRelPath);
  if (!expected) {
    throw new ManifestIntegrityError(
      `Slice ${artifactRelPath} is not declared in release manifest for ${domainId}/${dataVersion}`,
    );
  }
  if (bytes.length !== expected.byteSize) {
    throw new ManifestIntegrityError(
      `Slice ${artifactRelPath} byteSize mismatch: expected ${expected.byteSize}, got ${bytes.length}`,
    );
  }
  const actualSha256 = sha256Hex(bytes);
  if (actualSha256 !== expected.sha256) {
    throw new ManifestIntegrityError(
      `Slice ${artifactRelPath} sha256 mismatch: expected ${expected.sha256}, got ${actualSha256}`,
    );
  }
  if (artifactRelPath.endsWith('.parquet')) {
    verifyParquetMagicBytes(bytes, artifactRelPath);
  }
}

function normalizeVersionRecord(
  raw: Record<string, unknown>,
  fallbackDomainId: string,
): LakeReleaseVersionRecord {
  return {
    domainId: String(raw.domainId ?? raw.domain_id ?? fallbackDomainId),
    dataVersion: String(raw.dataVersion ?? raw.data_version ?? ''),
    manifestPath: String(raw.manifestPath ?? raw.manifest_path ?? ''),
    manifestSha256: String(raw.manifestSha256 ?? raw.manifest_sha256 ?? ''),
    artifactCount: Number(raw.artifactCount ?? raw.artifact_count ?? 0),
    totalByteSize: Number(raw.totalByteSize ?? raw.total_byte_size ?? 0),
    storageBackend: String(raw.storageBackend ?? raw.storage_backend ?? 'local') as ObjectStorageDriver,
    storageBucket:
      raw.storageBucket !== undefined
        ? (raw.storageBucket as string | null)
        : ((raw.storage_bucket as string | null | undefined) ?? null),
    storagePrefix: String(raw.storagePrefix ?? raw.storage_prefix ?? ''),
    isSynthetic: Boolean(raw.isSynthetic ?? raw.is_synthetic ?? true),
    sourceMode: String(
      raw.sourceMode ?? raw.source_mode ?? 'local-synthetic',
    ) as BitableDataSourceMode,
    manifestJson: ((raw.manifestJson ?? raw.manifest_json ?? {}) as Readonly<
      Record<string, unknown>
    >),
    publishedBy: String(raw.publishedBy ?? raw.published_by ?? 'SYSTEM'),
    publishedAt: String(raw.publishedAt ?? raw.published_at ?? ''),
    verifiedAt: String(raw.verifiedAt ?? raw.verified_at ?? ''),
  };
}

function normalizeHistoryRecord(
  raw: Record<string, unknown>,
  fallbackDomainId: string,
  fallbackId: number,
): ReleasePointerHistoryRecord {
  return {
    historyId: Number(raw.historyId ?? raw.history_id ?? fallbackId),
    domainId: String(raw.domainId ?? raw.domain_id ?? fallbackDomainId),
    action: String(raw.action ?? 'PROMOTE') as ReleasePointerAction,
    fromVersion:
      raw.fromVersion !== undefined
        ? (raw.fromVersion as string | null)
        : ((raw.from_version as string | null | undefined) ?? null),
    toVersion: String(raw.toVersion ?? raw.to_version ?? ''),
    manifestPath: String(raw.manifestPath ?? raw.manifest_path ?? ''),
    manifestSha256:
      raw.manifestSha256 !== undefined
        ? (raw.manifestSha256 as string | null)
        : ((raw.manifest_sha256 as string | null | undefined) ?? null),
    pointerRevision: Number(raw.pointerRevision ?? raw.pointer_revision ?? 1),
    switchedBy: String(raw.switchedBy ?? raw.switched_by ?? 'SYSTEM'),
    reason: String(raw.reason ?? ''),
    switchedAt: String(raw.switchedAt ?? raw.switched_at ?? ''),
  };
}

const VALID_BATCH_AUDIT_STATUSES = new Set<EtlBatchAuditRecord['status']>([
  'RUNNING',
  'PASSED',
  'FAILED',
  'ROLLED_BACK',
]);

export function compareBatchAuditsDesc(a: EtlBatchAuditRecord, b: EtlBatchAuditRecord): number {
  const timeA = Date.parse(a.startedAt);
  const timeB = Date.parse(b.startedAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeB - timeA;
  }
  if (a.startedAt !== b.startedAt) {
    return b.startedAt.localeCompare(a.startedAt);
  }
  return b.batchId.localeCompare(a.batchId);
}

function normalizeRowCounts(raw: unknown): Readonly<Record<string, number>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof val === 'number') {
      if (Number.isFinite(val)) {
        out[key] = val;
      }
    } else if (typeof val === 'string' && val.trim().length > 0) {
      const coerced = Number(val);
      if (Number.isFinite(coerced)) {
        out[key] = coerced;
      }
    }
  }
  return out;
}

function normalizeBatchAuditRecord(
  raw: Record<string, unknown>,
  fallbackDomainId: string,
): EtlBatchAuditRecord {
  const rawStatus = String(raw.status ?? 'FAILED');
  const status: EtlBatchAuditRecord['status'] = VALID_BATCH_AUDIT_STATUSES.has(
    rawStatus as EtlBatchAuditRecord['status'],
  )
    ? (rawStatus as EtlBatchAuditRecord['status'])
    : 'FAILED';
  const rawGateSummary = raw.gateSummary ?? raw.gate_summary;
  const gateSummary: Readonly<Record<string, unknown>> =
    rawGateSummary && typeof rawGateSummary === 'object' && !Array.isArray(rawGateSummary)
      ? (rawGateSummary as Readonly<Record<string, unknown>>)
      : {};
  const rawCompleted = raw.completedAt !== undefined ? raw.completedAt : raw.completed_at;
  return {
    batchId: String(raw.batchId ?? raw.batch_id ?? ''),
    domainId: String(raw.domainId ?? raw.domain_id ?? fallbackDomainId),
    status,
    gateSummary,
    rowCounts: normalizeRowCounts(raw.rowCounts ?? raw.row_counts),
    startedAt: String(raw.startedAt ?? raw.started_at ?? ''),
    completedAt: rawCompleted === null || rawCompleted === undefined ? null : String(rawCompleted),
  };
}

const VALID_SCHEDULER_LEDGER_STATUSES = new Set<SchedulerLedgerStatus>([
  'RUNNING',
  'SUCCEEDED',
  'BLOCKED',
  'FAILED',
]);

function normalizeOptionalString(
  primary: unknown,
  secondary: unknown,
): string | null {
  const val = primary !== undefined ? primary : secondary;
  return val === null || val === undefined ? null : String(val);
}

function normalizeStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => typeof item === 'string');
}

function normalizePlainRecord(raw: unknown): Readonly<Record<string, unknown>> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Readonly<Record<string, unknown>>;
  }
  return {};
}

export function compareSchedulerLedgerDesc(
  a: SchedulerLedgerRecord,
  b: SchedulerLedgerRecord,
): number {
  if (a.bizDate !== b.bizDate) {
    return b.bizDate.localeCompare(a.bizDate);
  }
  if (a.windowId !== b.windowId) {
    return b.windowId.localeCompare(a.windowId);
  }
  const timeA = Date.parse(a.startedAt);
  const timeB = Date.parse(b.startedAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeB - timeA;
  }
  if (a.startedAt !== b.startedAt) {
    return b.startedAt.localeCompare(a.startedAt);
  }
  return b.runId.localeCompare(a.runId) || b.idempotencyKey.localeCompare(a.idempotencyKey);
}

function normalizeSchedulerLedgerRecord(
  raw: Record<string, unknown>,
  fallbackDomainId: string,
): SchedulerLedgerRecord {
  const rawStatus = String(raw.status ?? 'FAILED');
  const status: SchedulerLedgerStatus = VALID_SCHEDULER_LEDGER_STATUSES.has(
    rawStatus as SchedulerLedgerStatus,
  )
    ? (rawStatus as SchedulerLedgerStatus)
    : 'FAILED';
  return {
    idempotencyKey: String(raw.idempotencyKey ?? raw.idempotency_key ?? ''),
    domainId: String(raw.domainId ?? raw.domain_id ?? fallbackDomainId),
    bizDate: String(raw.bizDate ?? raw.biz_date ?? ''),
    windowId: String(raw.windowId ?? raw.window_id ?? ''),
    runId: String(raw.runId ?? raw.run_id ?? ''),
    batchId: normalizeOptionalString(raw.batchId, raw.batch_id),
    dataVersion: normalizeOptionalString(raw.dataVersion, raw.data_version),
    activeVersionAfter: normalizeOptionalString(
      raw.activeVersionAfter,
      raw.active_version_after,
    ),
    status,
    reportsDispatched: Boolean(raw.reportsDispatched ?? raw.reports_dispatched ?? false),
    reportTargetsSent: normalizeStringArray(raw.reportTargetsSent ?? raw.report_targets_sent),
    reportTargetsFailed: normalizeStringArray(
      raw.reportTargetsFailed ?? raw.report_targets_failed,
    ),
    fallbackToRetained: Boolean(raw.fallbackToRetained ?? raw.fallback_to_retained ?? false),
    blockedStage: normalizeOptionalString(raw.blockedStage, raw.blocked_stage),
    error: normalizeOptionalString(raw.error, undefined),
    startedAt: String(raw.startedAt ?? raw.started_at ?? ''),
    completedAt: normalizeOptionalString(raw.completedAt, raw.completed_at),
  };
}

function normalizeDailyReportEntry(
  raw: Record<string, unknown>,
  fallbackDomainId: string,
  fallbackReportDate: string,
): DailyReportFileEntry {
  const rawScope = String(raw.reportScope ?? raw.report_scope ?? 'department');
  const reportScope: ReportScope = rawScope === 'executive' ? 'executive' : 'department';
  const rawType = String(raw.reportType ?? raw.report_type ?? 'DAILY');
  const reportType: 'DAILY' | 'MTD' = rawType === 'MTD' ? 'MTD' : 'DAILY';
  return {
    domainId: String(raw.domainId ?? raw.domain_id ?? fallbackDomainId),
    reportDate: String(raw.reportDate ?? raw.report_date ?? fallbackReportDate),
    targetKey: String(raw.targetKey ?? raw.target_key ?? ''),
    reportScope,
    reportType,
    dataVersion: String(raw.dataVersion ?? raw.data_version ?? ''),
    dataCutoffDate: String(
      raw.dataCutoffDate ?? raw.data_cutoff_date ?? fallbackReportDate,
    ),
    isFallbackYesterday: Boolean(
      raw.isFallbackYesterday ?? raw.is_fallback_yesterday ?? false,
    ),
    isSynthetic: Boolean(raw.isSynthetic ?? raw.is_synthetic ?? true),
    title: String(raw.title ?? ''),
    summary: normalizePlainRecord(raw.summary),
    renderedZh: String(raw.renderedZh ?? raw.rendered_zh ?? ''),
    renderedEn: String(raw.renderedEn ?? raw.rendered_en ?? ''),
    createdAt: String(raw.createdAt ?? raw.created_at ?? ''),
  };
}

const MAX_LAKE_CONTROL_FILE_BYTES = 5 * 1024 * 1024;
const MAX_WARMUP_RECEIPT_FILES = 200;

export function sanitizeObservabilityText(raw: string): string {
  return raw
    .replace(/(https?|postgres(?:ql)?|redis):\/\/[^\s/@]+@/gi, '$1://[REDACTED_CREDENTIALS]@')
    .replace(/https?:\/\/[^\s"'<>]*(?:webhook|hook|bot)[^\s"'<>]*/gi, '[REDACTED_WEBHOOK]')
    .replace(/\?[^\s"'<>]*/g, '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(
      /(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]*(?:secret|token|password|passwd|api[_-]?key|signing[_-]?key|access[_-]?key|webhook(?:_url)?|credential|authorization|cookie|sig))(["']?\s*[:=]\s*["']?)([^\s"'&<>,}]+)/gi,
      '$1$2$3[REDACTED]',
    )
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]');
}

function assertNoSymlinkSegmentsInLakeRoot(
  lakeRoot: string,
  relSegments: readonly string[],
  label: string,
): void {
  let cur = lakeRoot;
  for (const seg of relSegments) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new ManifestIntegrityError(`${label} path cannot contain a symlink`);
    }
  }
}

function normalizeWarmupTierSummary(raw: Record<string, unknown>): WarmupTierTelemetrySummary {
  const rawTier = Number(raw.tier ?? 1);
  const tier: 1 | 2 | 3 = rawTier === 1 || rawTier === 2 || rawTier === 3 ? rawTier : 1;
  return {
    tier,
    planned: Number(raw.planned ?? 0),
    succeeded: Number(raw.succeeded ?? 0),
    failed: Number(raw.failed ?? 0),
    skipped: Number(raw.skipped ?? 0),
    durationMs: Number(raw.durationMs ?? raw.duration_ms ?? 0),
  };
}

function normalizeWarmupReceiptSummary(raw: Record<string, unknown>): WarmupReceiptSummary {
  const rawEdgeRegions = raw.edgeRegions ?? raw.edge_regions;
  const edgeRegionsSet = new Set<string>();
  if (Array.isArray(rawEdgeRegions)) {
    for (const item of rawEdgeRegions) {
      if (typeof item === 'string' && item.trim().length > 0) {
        const cleaned = sanitizeObservabilityText(item.trim());
        if (cleaned.length > 0) {
          edgeRegionsSet.add(cleaned);
        }
      }
    }
  }
  if (edgeRegionsSet.size === 0 && Array.isArray(raw.receipts)) {
    for (const entry of raw.receipts) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        const region = rec.edgeRegion ?? rec.edge_region;
        if (typeof region === 'string' && region.trim().length > 0) {
          const cleaned = sanitizeObservabilityText(region.trim());
          if (cleaned.length > 0) {
            edgeRegionsSet.add(cleaned);
          }
        }
      }
    }
  }

  const rawTierSummaries = raw.tierSummaries ?? raw.tier_summaries;
  const tierSummaries: WarmupTierTelemetrySummary[] = Array.isArray(rawTierSummaries)
    ? rawTierSummaries
        .filter(
          (item): item is Record<string, unknown> =>
            item !== null && typeof item === 'object' && !Array.isArray(item),
        )
        .map(normalizeWarmupTierSummary)
    : [];

  const rawCompleted = raw.completedAt !== undefined ? raw.completedAt : raw.completed_at;
  const completedAt =
    rawCompleted === null || rawCompleted === undefined
      ? null
      : sanitizeObservabilityText(String(rawCompleted));

  return {
    dataVersion: sanitizeObservabilityText(String(raw.dataVersion ?? raw.data_version ?? '')),
    ok: Boolean(raw.ok ?? false),
    dryRun: Boolean(raw.dryRun ?? raw.dry_run ?? false),
    skippedDuplicate: Boolean(raw.skippedDuplicate ?? raw.skipped_duplicate ?? false),
    edgeRegions: Array.from(edgeRegionsSet),
    totalPlanned: Number(raw.totalPlanned ?? raw.total_planned ?? 0),
    totalSucceeded: Number(raw.totalSucceeded ?? raw.total_succeeded ?? 0),
    totalFailed: Number(raw.totalFailed ?? raw.total_failed ?? 0),
    totalSkipped: Number(raw.totalSkipped ?? raw.total_skipped ?? 0),
    durationMs: Number(raw.durationMs ?? raw.duration_ms ?? 0),
    completedAt,
    tierSummaries,
  };
}

function compareWarmupReceiptsDesc(a: WarmupReceiptSummary, b: WarmupReceiptSummary): number {
  const aTime = a.completedAt ? Date.parse(a.completedAt) : Number.NaN;
  const bTime = b.completedAt ? Date.parse(b.completedAt) : Number.NaN;
  if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) {
    return bTime - aTime;
  }
  if ((a.completedAt ?? '') !== (b.completedAt ?? '')) {
    return (b.completedAt ?? '').localeCompare(a.completedAt ?? '');
  }
  return b.dataVersion.localeCompare(a.dataVersion);
}

function normalizeNullableNumber(primary: unknown, secondary: unknown): number | null {
  const val = primary !== undefined ? primary : secondary;
  if (val === null || val === undefined) {
    return null;
  }
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function normalizeRollbackDrillReceipt(
  raw: Readonly<Record<string, unknown>>,
  fallbackDomainId: string,
): RollbackDrillReceipt {
  const rawScope = raw.actorScope ?? raw.actor_scope;
  const actorScope: 'system' | 'admin' = rawScope === 'admin' ? 'admin' : 'system';
  return {
    drillId: sanitizeObservabilityText(String(raw.drillId ?? raw.drill_id ?? '')),
    domainId: sanitizeObservabilityText(String(raw.domainId ?? raw.domain_id ?? fallbackDomainId)),
    ok: Boolean(raw.ok ?? false),
    dryRun: Boolean(raw.dryRun ?? raw.dry_run ?? false),
    mutated: Boolean(raw.mutated ?? false),
    fromVersion: sanitizeObservabilityText(String(raw.fromVersion ?? raw.from_version ?? '')),
    toVersion: sanitizeObservabilityText(String(raw.toVersion ?? raw.to_version ?? '')),
    activeVersionAfter: sanitizeObservabilityText(
      String(raw.activeVersionAfter ?? raw.active_version_after ?? ''),
    ),
    previousVersionAfter: normalizeOptionalString(
      raw.previousVersionAfter,
      raw.previous_version_after,
    ),
    pointerRevisionAfter: normalizeNullableNumber(
      raw.pointerRevisionAfter,
      raw.pointer_revision_after,
    ),
    elapsedMs: Number(raw.elapsedMs ?? raw.elapsed_ms ?? 0),
    slaMs: Number(raw.slaMs ?? raw.sla_ms ?? 1000),
    withinSla: Boolean(raw.withinSla ?? raw.within_sla ?? false),
    immutableArtifactsIntact: Boolean(
      raw.immutableArtifactsIntact ?? raw.immutable_artifacts_intact ?? false,
    ),
    fromManifestSha256: normalizeOptionalString(
      raw.fromManifestSha256,
      raw.from_manifest_sha256,
    ),
    toManifestSha256: normalizeOptionalString(raw.toManifestSha256, raw.to_manifest_sha256),
    verifiedArtifacts: Number(raw.verifiedArtifacts ?? raw.verified_artifacts ?? 0),
    reason: sanitizeObservabilityText(String(raw.reason ?? '')).slice(0, 512),
    executedAt: sanitizeObservabilityText(String(raw.executedAt ?? raw.executed_at ?? '')),
    actorScope,
  };
}

function compareRollbackDrillsDesc(a: RollbackDrillReceipt, b: RollbackDrillReceipt): number {
  const timeA = Date.parse(a.executedAt);
  const timeB = Date.parse(b.executedAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeB - timeA;
  }
  if (a.executedAt !== b.executedAt) {
    return b.executedAt.localeCompare(a.executedAt);
  }
  return b.drillId.localeCompare(a.drillId);
}

function readSafeJsonFileInLakeRoot(
  lakeRoot: string,
  filePath: string,
  label: string,
): unknown | null {
  let lstat;
  try {
    lstat = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  if (lstat.isSymbolicLink()) {
    throw new ManifestIntegrityError(`${label} file cannot be a symlink`);
  }
  if (!lstat.isFile()) {
    throw new ManifestIntegrityError(`${label} path must be a regular file`);
  }
  if (lstat.size > MAX_LAKE_CONTROL_FILE_BYTES) {
    throw new ManifestIntegrityError(`${label} file exceeds maximum allowed size`);
  }
  const baseReal = realpathSync(lakeRoot);
  const real = realpathSync(filePath);
  if (!real.startsWith(`${baseReal}${sep}`)) {
    throw new ManifestIntegrityError(`${label} path escapes lake root`);
  }
  return JSON.parse(readFileSync(real, 'utf-8')) as unknown;
}

function extractRecordArray(parsed: unknown, wrapperKeys: readonly string[]): readonly Record<string, unknown>[] {
  let rows: unknown[] = [];
  if (Array.isArray(parsed)) {
    rows = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const key of wrapperKeys) {
      if (Array.isArray(obj[key])) {
        rows = obj[key] as unknown[];
        break;
      }
    }
  }
  return rows.filter(
    (item): item is Record<string, unknown> =>
      item !== null && typeof item === 'object' && !Array.isArray(item),
  );
}

export class FileReleasePointerStore {
  private readonly lakeRoot: string;

  constructor(lakeRoot: string) {
    this.lakeRoot = lakeRoot;
  }

  getLakeRoot(): string {
    return this.lakeRoot;
  }

  getPointerPath(domainId: string): string {
    assertSafeLakeIdentifier(domainId, 'domainId');
    return join(this.lakeRoot, domainId, 'current-pointer.json');
  }

  getVersionsRegistryPath(domainId: string): string {
    assertSafeLakeIdentifier(domainId, 'domainId');
    return join(this.lakeRoot, '_control', 'versions', `${domainId}.json`);
  }

  getPointerHistoryPath(domainId: string): string {
    assertSafeLakeIdentifier(domainId, 'domainId');
    return join(this.lakeRoot, '_control', 'pointer-history', `${domainId}.json`);
  }

  getBatchAuditsPath(domainId: string): string {
    assertSafeLakeIdentifier(domainId, 'domainId');
    return join(this.lakeRoot, '_control', 'batch-audits', `${domainId}.json`);
  }

  getSchedulerLedgerPath(domainId: string): string {
    assertSafeLakeIdentifier(domainId, 'domainId');
    return join(this.lakeRoot, '_control', 'scheduler', 'ledger', `${domainId}.json`);
  }

  getDailyReportsDir(domainId: string): string {
    assertSafeLakeIdentifier(domainId, 'domainId');
    return join(this.lakeRoot, '_control', 'daily-reports', domainId);
  }

  getDailyReportsPath(domainId: string, reportDate: string): string {
    assertSafeLakeIdentifier(domainId, 'domainId');
    assertSafeIsoDate(reportDate, 'reportDate');
    return join(this.lakeRoot, '_control', 'daily-reports', domainId, `${reportDate}.json`);
  }

  getWarmupLedgerDir(domainId: string): string {
    assertSafeLakeIdentifier(domainId, 'domainId');
    return join(this.lakeRoot, '_scheduler', 'warmup', domainId);
  }

  getRollbackDrillsPath(domainId: string): string {
    assertSafeLakeIdentifier(domainId, 'domainId');
    return join(this.lakeRoot, '_control', 'rollback-drills', `${domainId}.json`);
  }

  readPointer(domainId: string): ReleasePointerRecord | null {
    const pointerPath = this.getPointerPath(domainId);
    assertNoSymlinkSegmentsInLakeRoot(
      this.lakeRoot,
      [domainId, 'current-pointer.json'],
      'Release pointer',
    );
    const parsed = readSafeJsonFileInLakeRoot(this.lakeRoot, pointerPath, 'Release pointer');
    return parsed === null ? null : (parsed as ReleasePointerRecord);
  }

  readManifestForVersion(domainId: string, dataVersion: string): ReleaseManifestRecord | null {
    assertSafeLakeIdentifier(domainId, 'domainId');
    assertSafeLakeIdentifier(dataVersion, 'dataVersion');
    if (dataVersion === 'uninitialized') {
      return null;
    }
    const manifestFile = join(
      this.lakeRoot,
      domainId,
      'lake',
      `v=${dataVersion}`,
      'release-manifest.json',
    );
    if (!existsSync(manifestFile)) {
      return null;
    }
    const baseReal = realpathSync(this.lakeRoot);
    const lstat = lstatSync(manifestFile);
    if (lstat.isSymbolicLink()) {
      throw new ManifestIntegrityError('Manifest file cannot be a symlink');
    }
    const real = realpathSync(manifestFile);
    if (!real.startsWith(`${baseReal}${sep}`)) {
      throw new ManifestIntegrityError('Manifest path escapes lake root');
    }
    const raw = readFileSync(manifestFile, 'utf-8');
    return JSON.parse(raw) as ReleaseManifestRecord;
  }

  readActiveManifest(domainId: string): ReleaseManifestRecord | null {
    const pointer = this.readPointer(domainId);
    if (!pointer) {
      return null;
    }
    return this.readManifestForVersion(domainId, pointer.activeVersion);
  }

  readTaxonomyForVersion(
    domainId: string,
    dataVersion: string,
    expectedMeta?: Partial<TaxonomyManifestRef>,
  ): DatasetTaxonomyManifest | null {
    assertSafeLakeIdentifier(domainId, 'domainId');
    assertSafeLakeIdentifier(dataVersion, 'dataVersion');
    if (dataVersion === 'uninitialized') {
      return null;
    }
    const validatedMeta =
      expectedMeta !== undefined ? assertValidTaxonomyManifestRef(expectedMeta) : undefined;
    const relPath = normalizeStorageKey(validatedMeta?.path || 'dataset-taxonomy.json');
    const relSegments = relPath.split('/');
    assertNoSymlinkSegmentsInLakeRoot(
      this.lakeRoot,
      [domainId, 'lake', `v=${dataVersion}`, ...relSegments],
      'Taxonomy manifest',
    );
    const taxonomyFile = join(this.lakeRoot, domainId, 'lake', `v=${dataVersion}`, ...relSegments);
    let lstat;
    try {
      lstat = lstatSync(taxonomyFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (
          expectedMeta !== undefined &&
          (expectedMeta.byteSize !== undefined || expectedMeta.sha256 !== undefined)
        ) {
          throw new ManifestIntegrityError(
            `Missing taxonomy manifest ${domainId}/lake/v=${dataVersion}/${relPath}`,
          );
        }
        return null;
      }
      throw err;
    }
    if (lstat.isSymbolicLink()) {
      throw new ManifestIntegrityError('Taxonomy manifest file cannot be a symlink');
    }
    if (!lstat.isFile()) {
      throw new ManifestIntegrityError('Taxonomy manifest path must be a regular file');
    }
    const baseReal = realpathSync(this.lakeRoot);
    const real = realpathSync(taxonomyFile);
    if (!real.startsWith(`${baseReal}${sep}`)) {
      throw new ManifestIntegrityError('Taxonomy manifest path escapes lake root');
    }
    const buf = readFileSync(real);
    return parseAndVerifyTaxonomyBuffer(
      buf,
      domainId,
      dataVersion,
      `${domainId}/lake/v=${dataVersion}/${relPath}`,
      expectedMeta,
    );
  }

  readVersionRegistry(domainId: string): readonly LakeReleaseVersionRecord[] {
    const filePath = this.getVersionsRegistryPath(domainId);
    assertNoSymlinkSegmentsInLakeRoot(
      this.lakeRoot,
      ['_control', 'versions', `${domainId}.json`],
      'Version registry',
    );
    const parsed = readSafeJsonFileInLakeRoot(this.lakeRoot, filePath, 'Version registry');
    if (parsed === null) {
      return [];
    }
    const rows = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { versions?: unknown }).versions)
        ? ((parsed as { versions: unknown[] }).versions)
        : [];
    return rows
      .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
      .map((item) => normalizeVersionRecord(item, domainId))
      .sort(
        (a, b) =>
          b.publishedAt.localeCompare(a.publishedAt) ||
          b.dataVersion.localeCompare(a.dataVersion),
      );
  }

  readPointerHistory(domainId: string): readonly ReleasePointerHistoryRecord[] {
    const filePath = this.getPointerHistoryPath(domainId);
    assertNoSymlinkSegmentsInLakeRoot(
      this.lakeRoot,
      ['_control', 'pointer-history', `${domainId}.json`],
      'Pointer history',
    );
    const parsed = readSafeJsonFileInLakeRoot(this.lakeRoot, filePath, 'Pointer history');
    if (parsed === null) {
      return [];
    }
    const rows = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { history?: unknown }).history)
        ? ((parsed as { history: unknown[] }).history)
        : [];
    return rows
      .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
      .map((item, idx) => normalizeHistoryRecord(item, domainId, idx + 1))
      .sort((a, b) => b.historyId - a.historyId);
  }

  readBatchAudits(domainId: string, limit = 50): readonly EtlBatchAuditRecord[] {
    const filePath = this.getBatchAuditsPath(domainId);
    if (!Number.isInteger(limit) || limit <= 0) {
      return [];
    }
    assertNoSymlinkSegmentsInLakeRoot(
      this.lakeRoot,
      ['_control', 'batch-audits', `${domainId}.json`],
      'Batch audits',
    );
    const parsed = readSafeJsonFileInLakeRoot(this.lakeRoot, filePath, 'Batch audits');
    if (parsed === null) {
      return [];
    }
    return extractRecordArray(parsed, ['audits'])
      .map((item) => normalizeBatchAuditRecord(item, domainId))
      .sort(compareBatchAuditsDesc)
      .slice(0, limit);
  }

  readSchedulerLedger(domainId: string, limit = 50): readonly SchedulerLedgerRecord[] {
    const filePath = this.getSchedulerLedgerPath(domainId);
    if (!Number.isInteger(limit) || limit <= 0) {
      return [];
    }
    assertNoSymlinkSegmentsInLakeRoot(
      this.lakeRoot,
      ['_control', 'scheduler', 'ledger', `${domainId}.json`],
      'Scheduler ledger',
    );
    const parsed = readSafeJsonFileInLakeRoot(this.lakeRoot, filePath, 'Scheduler ledger');
    if (parsed === null) {
      return [];
    }
    return extractRecordArray(parsed, ['ledger', 'runs', 'records'])
      .map((item) => normalizeSchedulerLedgerRecord(item, domainId))
      .sort(compareSchedulerLedgerDesc)
      .slice(0, limit);
  }

  readDailyReports(domainId: string, reportDate: string): readonly DailyReportFileEntry[] {
    const filePath = this.getDailyReportsPath(domainId, reportDate);
    const parsed = readSafeJsonFileInLakeRoot(this.lakeRoot, filePath, 'Daily reports');
    if (parsed === null) {
      return [];
    }
    return extractRecordArray(parsed, ['reports', 'entries'])
      .map((item) => normalizeDailyReportEntry(item, domainId, reportDate))
      .sort((a, b) => {
        if (a.reportScope !== b.reportScope) {
          return a.reportScope === 'executive' ? -1 : 1;
        }
        return (
          a.targetKey.localeCompare(b.targetKey) ||
          a.reportType.localeCompare(b.reportType)
        );
      });
  }

  listDailyReportDates(domainId: string, limit = 30): readonly string[] {
    const dirPath = this.getDailyReportsDir(domainId);
    if (!Number.isInteger(limit) || limit <= 0) {
      return [];
    }
    let lstat;
    try {
      lstat = lstatSync(dirPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
    if (lstat.isSymbolicLink()) {
      throw new ManifestIntegrityError('Daily reports directory cannot be a symlink');
    }
    if (!lstat.isDirectory()) {
      throw new ManifestIntegrityError('Daily reports path is not a directory');
    }
    const baseReal = realpathSync(this.lakeRoot);
    const realDir = realpathSync(dirPath);
    if (!realDir.startsWith(`${baseReal}${sep}`)) {
      throw new ManifestIntegrityError('Daily reports directory escapes lake root');
    }
    const dates: string[] = [];
    for (const entry of readdirSync(realDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        continue;
      }
      const candidate = entry.name.slice(0, -5);
      try {
        assertSafeIsoDate(candidate, 'reportDate');
        dates.push(candidate);
      } catch {
      }
    }
    return dates.sort((a, b) => b.localeCompare(a)).slice(0, limit);
  }

  readWarmupReceipts(domainId: string, limit = 10): readonly WarmupReceiptSummary[] {
    const dirPath = this.getWarmupLedgerDir(domainId);
    if (!Number.isInteger(limit) || limit <= 0) {
      return [];
    }
    assertNoSymlinkSegmentsInLakeRoot(
      this.lakeRoot,
      ['_scheduler', 'warmup', domainId],
      'Warmup ledger directory',
    );
    let lstat;
    try {
      lstat = lstatSync(dirPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
    if (lstat.isSymbolicLink()) {
      throw new ManifestIntegrityError('Warmup ledger directory cannot be a symlink');
    }
    if (!lstat.isDirectory()) {
      throw new ManifestIntegrityError('Warmup ledger path is not a directory');
    }
    const baseReal = realpathSync(this.lakeRoot);
    const realDir = realpathSync(dirPath);
    if (!realDir.startsWith(`${baseReal}${sep}`)) {
      throw new ManifestIntegrityError('Warmup ledger directory escapes lake root');
    }

    const summaries: WarmupReceiptSummary[] = [];
    let scannedFiles = 0;
    for (const entry of readdirSync(realDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        throw new ManifestIntegrityError('Warmup receipt file cannot be a symlink');
      }
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        continue;
      }
      if (scannedFiles >= MAX_WARMUP_RECEIPT_FILES) {
        break;
      }
      scannedFiles += 1;
      try {
        const parsed = readSafeJsonFileInLakeRoot(
          this.lakeRoot,
          join(realDir, entry.name),
          'Warmup receipt',
        );
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          summaries.push(normalizeWarmupReceiptSummary(parsed as Record<string, unknown>));
        }
      } catch (err) {
        if (err instanceof ManifestIntegrityError) {
          throw err;
        }
        if (err instanceof SyntaxError) {
          continue;
        }
        throw err;
      }
    }
    return summaries.sort(compareWarmupReceiptsDesc).slice(0, limit);
  }

  readRollbackDrills(domainId: string, limit = 20): readonly RollbackDrillReceipt[] {
    const filePath = this.getRollbackDrillsPath(domainId);
    if (!Number.isInteger(limit) || limit <= 0) {
      return [];
    }
    assertNoSymlinkSegmentsInLakeRoot(
      this.lakeRoot,
      ['_control', 'rollback-drills', `${domainId}.json`],
      'Rollback drills',
    );
    const parsed = readSafeJsonFileInLakeRoot(this.lakeRoot, filePath, 'Rollback drills');
    if (parsed === null) {
      return [];
    }
    return extractRecordArray(parsed, ['drills'])
      .map((item) => normalizeRollbackDrillReceipt(item, domainId))
      .sort(compareRollbackDrillsDesc)
      .slice(0, limit);
  }

  appendRollbackDrill(
    domainId: string,
    receipt: RollbackDrillReceipt,
    maxEntries = 50,
  ): readonly RollbackDrillReceipt[] {
    const filePath = this.getRollbackDrillsPath(domainId);
    const effectiveMax = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 50;
    assertNoSymlinkSegmentsInLakeRoot(
      this.lakeRoot,
      ['_control', 'rollback-drills', `${domainId}.json`],
      'Rollback drills',
    );

    let existing: readonly RollbackDrillReceipt[];
    try {
      existing = this.readRollbackDrills(domainId, effectiveMax);
    } catch (err) {
      if (err instanceof ManifestIntegrityError) {
        throw err;
      }
      if (err instanceof SyntaxError) {
        existing = [];
      } else {
        throw err;
      }
    }
    const normalizedNew = normalizeRollbackDrillReceipt(
      { ...receipt },
      domainId,
    );
    const deduped = [
      normalizedNew,
      ...existing.filter((item) => item.drillId !== normalizedNew.drillId),
    ]
      .sort(compareRollbackDrillsDesc)
      .slice(0, effectiveMax);

    const dirPath = dirname(filePath);
    mkdirSync(dirPath, { recursive: true });
    const baseReal = realpathSync(this.lakeRoot);
    const dirReal = realpathSync(dirPath);
    if (!dirReal.startsWith(`${baseReal}${sep}`)) {
      throw new ManifestIntegrityError('Rollback drills directory escapes lake root');
    }

    const payload = {
      schemaVersion: 1,
      domainId,
      updatedAt: new Date().toISOString(),
      drills: deduped,
    };
    const tmpPath = join(dirReal, `.${domainId}.${process.pid}.${randomUUID()}.tmp`);
    try {
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf-8',
        flag: 'wx',
        mode: 0o600,
      });
      renameSync(tmpPath, join(dirReal, `${domainId}.json`));
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
      }
      throw err;
    }
    return deduped;
  }

  asObjectStorageAdapter(): ObjectStorageAdapter {
    return new LocalFilesystemObjectStorageAdapter(this.lakeRoot);
  }
}

export async function readPointerFromObjectStorage(
  storage: ObjectStorageAdapter,
  domainId: string,
): Promise<ReleasePointerRecord | null> {
  assertSafeLakeIdentifier(domainId, 'domainId');
  const key = normalizeStorageKey(`${domainId}/current-pointer.json`);
  let buf: Buffer;
  try {
    buf = await storage.getObject(key);
  } catch (err) {
    if (err instanceof ObjectNotFoundError) {
      return null;
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf-8'));
  } catch {
    throw new ManifestIntegrityError(`Release pointer ${key} is invalid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ManifestIntegrityError(`Release pointer ${key} must be a JSON object`);
  }
  return parsed as ReleasePointerRecord;
}

export async function readManifestFromObjectStorage(
  storage: ObjectStorageAdapter,
  domainId: string,
  dataVersion: string,
): Promise<ReleaseManifestRecord | null> {
  assertSafeLakeIdentifier(domainId, 'domainId');
  assertSafeLakeIdentifier(dataVersion, 'dataVersion');
  if (dataVersion === 'uninitialized') {
    return null;
  }
  const key = normalizeStorageKey(`${domainId}/lake/v=${dataVersion}/release-manifest.json`);
  let buf: Buffer;
  try {
    buf = await storage.getObject(key);
  } catch (err) {
    if (err instanceof ObjectNotFoundError) {
      return null;
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf-8'));
  } catch {
    throw new ManifestIntegrityError(`Release manifest ${key} is invalid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ManifestIntegrityError(`Release manifest ${key} must be a JSON object`);
  }
  return parsed as ReleaseManifestRecord;
}

export function assertValidTaxonomyManifestRef(raw: unknown): TaxonomyManifestRef {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ManifestIntegrityError('Manifest taxonomyManifest must be a JSON object');
  }
  const rec = raw as Record<string, unknown>;
  const rawPath = rec.path === undefined ? 'dataset-taxonomy.json' : rec.path;
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new ManifestIntegrityError('Manifest taxonomyManifest.path must be a non-empty string');
  }
  let safePath: string;
  try {
    safePath = normalizeStorageKey(rawPath.trim());
  } catch {
    throw new ManifestIntegrityError(`Manifest taxonomyManifest.path is unsafe: ${rawPath}`);
  }
  if (
    typeof rec.byteSize !== 'number' ||
    !Number.isInteger(rec.byteSize) ||
    rec.byteSize < 0
  ) {
    throw new ManifestIntegrityError(
      'Manifest taxonomyManifest.byteSize must be a non-negative integer',
    );
  }
  if (typeof rec.sha256 !== 'string' || rec.sha256.trim().length === 0) {
    throw new ManifestIntegrityError(
      'Manifest taxonomyManifest.sha256 must be a non-empty string',
    );
  }
  return {
    path: safePath,
    byteSize: rec.byteSize,
    sha256: rec.sha256.trim(),
  };
}

function parseAndVerifyTaxonomyBuffer(
  buf: Buffer,
  domainId: string,
  dataVersion: string,
  label: string,
  expectedMeta?: Partial<TaxonomyManifestRef>,
): DatasetTaxonomyManifest {
  const validatedMeta =
    expectedMeta !== undefined ? assertValidTaxonomyManifestRef(expectedMeta) : undefined;
  if (validatedMeta !== undefined) {
    if (buf.length !== validatedMeta.byteSize) {
      throw new ManifestIntegrityError(
        `Taxonomy manifest ${label} byteSize mismatch: expected ${validatedMeta.byteSize}, got ${buf.length}`,
      );
    }
    const actualSha256 = sha256Hex(buf);
    if (actualSha256 !== validatedMeta.sha256) {
      throw new ManifestIntegrityError(
        `Taxonomy manifest ${label} sha256 mismatch: expected ${validatedMeta.sha256}, got ${actualSha256}`,
      );
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf-8'));
  } catch {
    throw new ManifestIntegrityError(`Taxonomy manifest ${label} is invalid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ManifestIntegrityError(`Taxonomy manifest ${label} must be a JSON object`);
  }
  const record = parsed as Partial<DatasetTaxonomyManifest>;
  if (record.schemaVersion !== 1) {
    throw new ManifestIntegrityError(
      `Taxonomy manifest ${label} has unsupported schemaVersion: ${String(record.schemaVersion)}`,
    );
  }
  if (record.domainId !== domainId || record.dataVersion !== dataVersion) {
    throw new ManifestIntegrityError(
      `Taxonomy manifest ${label} metadata mismatch for ${domainId}/${dataVersion}`,
    );
  }
  return parsed as DatasetTaxonomyManifest;
}

export async function readTaxonomyFromObjectStorage(
  storage: ObjectStorageAdapter,
  domainId: string,
  dataVersion: string,
  expectedMeta?: Partial<TaxonomyManifestRef>,
): Promise<DatasetTaxonomyManifest | null> {
  assertSafeLakeIdentifier(domainId, 'domainId');
  assertSafeLakeIdentifier(dataVersion, 'dataVersion');
  if (dataVersion === 'uninitialized') {
    return null;
  }
  const validatedMeta =
    expectedMeta !== undefined ? assertValidTaxonomyManifestRef(expectedMeta) : undefined;
  const relPath = normalizeStorageKey(validatedMeta?.path || 'dataset-taxonomy.json');
  const key = normalizeStorageKey(`${domainId}/lake/v=${dataVersion}/${relPath}`);
  let buf: Buffer;
  try {
    buf = await storage.getObject(key);
  } catch (err) {
    if (err instanceof ObjectNotFoundError) {
      if (validatedMeta !== undefined) {
        throw new ManifestIntegrityError(`Missing taxonomy manifest ${key}`);
      }
      return null;
    }
    throw err;
  }
  return parseAndVerifyTaxonomyBuffer(buf, domainId, dataVersion, key, validatedMeta);
}

export interface VerifyVersionIntegrityOptions {
  readonly verifyArtifacts?: boolean;
  readonly verifyBytes?: boolean;
  readonly expectedManifestSha256?: string;
}

async function verifySingleArtifactAsset(
  storage: ObjectStorageAdapter,
  domainId: string,
  dataVersion: string,
  assetPath: string,
  expectedByteSize: number,
  expectedSha256: string,
  format: 'parquet' | 'json',
  verifyBytes: boolean,
): Promise<void> {
  const normalizedRelPath = normalizeStorageKey(assetPath);
  const fullKey = normalizeStorageKey(`${domainId}/lake/v=${dataVersion}/${normalizedRelPath}`);

  if (!verifyBytes) {
    const head = await storage.headObject(fullKey);
    if (!head) {
      throw new ManifestIntegrityError(`Missing lake artifact ${fullKey}`);
    }
    if (head.byteSize !== expectedByteSize) {
      throw new ManifestIntegrityError(
        `Artifact ${fullKey} byteSize mismatch: expected ${expectedByteSize}, got ${head.byteSize}`,
      );
    }
    if (head.sha256 !== null && head.sha256 !== expectedSha256) {
      throw new ManifestIntegrityError(
        `Artifact ${fullKey} sha256 mismatch: expected ${expectedSha256}, got ${head.sha256}`,
      );
    }
    return;
  }

  let data: Buffer;
  try {
    data = await storage.getObject(fullKey);
  } catch (err) {
    if (err instanceof ObjectNotFoundError) {
      throw new ManifestIntegrityError(`Missing lake artifact ${fullKey}`);
    }
    throw err;
  }

  if (data.length !== expectedByteSize) {
    throw new ManifestIntegrityError(
      `Artifact ${fullKey} byteSize mismatch: expected ${expectedByteSize}, got ${data.length}`,
    );
  }

  const actualSha256 = sha256Hex(data);
  if (actualSha256 !== expectedSha256) {
    throw new ManifestIntegrityError(
      `Artifact ${fullKey} sha256 mismatch: expected ${expectedSha256}, got ${actualSha256}`,
    );
  }

  if (format === 'parquet') {
    verifyParquetMagicBytes(data, fullKey);
  } else {
    try {
      JSON.parse(data.toString('utf-8'));
    } catch {
      throw new ManifestIntegrityError(`JSON artifact ${fullKey} is not valid JSON`);
    }
  }
}

export async function verifyReleaseVersionIntegrity(
  storage: ObjectStorageAdapter,
  domainId: string,
  dataVersion: string,
  options: VerifyVersionIntegrityOptions = {},
): Promise<ManifestIntegrityVerificationResult> {
  assertSafeLakeIdentifier(domainId, 'domainId');
  assertSafeLakeIdentifier(dataVersion, 'dataVersion');
  if (dataVersion === 'uninitialized') {
    throw new ManifestIntegrityError('Cannot verify uninitialized dataVersion');
  }

  const manifestKey = normalizeStorageKey(`${domainId}/lake/v=${dataVersion}/release-manifest.json`);
  let rawManifestBuf: Buffer;
  try {
    rawManifestBuf = await storage.getObject(manifestKey);
  } catch (err) {
    if (err instanceof ObjectNotFoundError) {
      throw new ManifestIntegrityError(
        `Release manifest missing for ${domainId} version ${dataVersion}`,
      );
    }
    throw err;
  }

  const manifestSha256 = sha256Hex(rawManifestBuf);
  if (
    options.expectedManifestSha256 &&
    options.expectedManifestSha256 !== manifestSha256
  ) {
    throw new ManifestIntegrityError(
      `Manifest sha256 mismatch for ${domainId}/${dataVersion}: expected ${options.expectedManifestSha256}, got ${manifestSha256}`,
    );
  }

  let manifest: ReleaseManifestRecord;
  try {
    manifest = JSON.parse(rawManifestBuf.toString('utf-8')) as ReleaseManifestRecord;
  } catch {
    throw new ManifestIntegrityError(
      `Release manifest for ${domainId}/${dataVersion} is invalid JSON`,
    );
  }

  if (!manifest || manifest.domainId !== domainId || manifest.dataVersion !== dataVersion) {
    throw new ManifestIntegrityError(
      `Release manifest metadata mismatch for ${domainId}/${dataVersion}`,
    );
  }
  if (!Array.isArray(manifest.artifacts)) {
    throw new ManifestIntegrityError(
      `Release manifest for ${domainId}/${dataVersion} is missing artifacts array`,
    );
  }

  const verifyArtifacts = options.verifyArtifacts !== false;
  const verifyBytes = options.verifyBytes !== false;
  let verifiedArtifacts = 0;

  if (verifyArtifacts) {
    for (const artifact of manifest.artifacts) {
      await verifySingleArtifactAsset(
        storage,
        domainId,
        dataVersion,
        artifact.path,
        artifact.byteSize,
        artifact.sha256,
        artifact.format,
        verifyBytes,
      );
      verifiedArtifacts += 1;

      if (artifact.alternates?.json) {
        await verifySingleArtifactAsset(
          storage,
          domainId,
          dataVersion,
          artifact.alternates.json.path,
          artifact.alternates.json.byteSize,
          artifact.alternates.json.sha256,
          'json',
          verifyBytes,
        );
      }
      if (artifact.alternates?.parquet) {
        await verifySingleArtifactAsset(
          storage,
          domainId,
          dataVersion,
          artifact.alternates.parquet.path,
          artifact.alternates.parquet.byteSize,
          artifact.alternates.parquet.sha256,
          'parquet',
          verifyBytes,
        );
      }
    }

    if (manifest.taxonomyManifest) {
      if (
        typeof manifest.taxonomyManifest !== 'object' ||
        typeof manifest.taxonomyManifest.byteSize !== 'number' ||
        typeof manifest.taxonomyManifest.sha256 !== 'string'
      ) {
        throw new ManifestIntegrityError(
          `Release manifest for ${domainId}/${dataVersion} has invalid taxonomyManifest reference`,
        );
      }
      const taxPath = manifest.taxonomyManifest.path?.trim() || 'dataset-taxonomy.json';
      await verifySingleArtifactAsset(
        storage,
        domainId,
        dataVersion,
        taxPath,
        manifest.taxonomyManifest.byteSize,
        manifest.taxonomyManifest.sha256,
        'json',
        verifyBytes,
      );
    }
  }

  return {
    ok: true,
    manifest,
    manifestSha256,
    verifiedArtifacts,
  };
}
