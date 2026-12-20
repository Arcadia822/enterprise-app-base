import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  DEFAULT_SAVED_VIEW_DOMAIN_ID,
  normalizeExternalIdentities,
  type AcquireReportLeaseInput,
  type AcquireReportLeaseResult,
  type AuthClientType,
  type AuthProviderId,
  type AuthUserIdentity,
  type BitableDataSourceMode,
  type CompleteReportLeaseInput,
  type ControlReleasePointerRecord,
  type DailyReportArchiveRecord,
  type DeclarativeCerbosPolicy,
  type DeviceCodeRecord,
  type DeviceCodeStatus,
  type EtlBatchAuditRecord,
  type EtlFieldBindingRecord,
  type LakeReleaseVersionRecord,
  type LoginAllowlistEntryRecord,
  type LoginAllowlistEntryType,
  type NewPermAuditLogEntry,
  type ObjectStorageDriver,
  type OrgDirectoryDepartmentRecord,
  type OrgDirectoryUserRecord,
  type OrgSyncCursor,
  type PermAuditChannel,
  type PermAuditDecision,
  type PermAuditLogRecord,
  type PermissionsPolicyConfig,
  type PlatformRole,
  type PromoteReleasePointerInput,
  type ReleasePointerAction,
  type ReleasePointerHistoryRecord,
  type ReportDataSnapshot,
  type ReportDeliveryResult,
  type ReportLeaseFenceGuard,
  type ReportRoutineRecord,
  type ReportRoutineSchedule,
  type ReportRunAiMode,
  type ReportRunAnalysis,
  type ReportRunRecord,
  type ReportRunStatus,
  type ReportRunTrigger,
  type ReportScheduleLeaseRecord,
  type ReportScheduleLeaseStatus,
  type RollbackReleasePointerInput,
  type SavedViewRecord,
  type SecurityEpochState,
  type StoredCerbosPolicyRecord,
  type UpsertReportRoutineInput,
  type UpsertSavedViewInput,
  type UserRoleAssignmentRecord,
} from '@local-bi/contracts';
import type {
  OAuthTransaction,
  PersistedOAuthTransactionRecord,
} from '../auth/oauth-state.ts';
import {
  applySessionUserPatch,
  type SyncUserSessionsPatch,
  type UpstreamTokenRecord,
} from '../auth/session-store.ts';
import {
  createDefaultPermissionsConfig,
  normalizePermissionsPolicyConfig,
  resyncLegacyPoliciesIntoRules,
} from '../auth/permissions-resolver.ts';
import {
  buildSlimPermissionsConfigBlob,
  extractNormalizedLoginAllowlistEntries,
  extractNormalizedUserRoleAssignments,
  hydratePermissionsConfigFromNormalizedRows,
} from './permissions-normalization.ts';
import type { PgPoolLike, PgSqlExecutor } from './pg-executor.ts';
import {
  ImmutableVersionConflictError,
  LastAdminLockoutError,
  ReleasePointerConflictError,
  type RecordReportRoutineRunResult,
  ReportRoutineOwnershipError,
  SavedViewNotFoundError,
  SavedViewOwnershipError,
  type AuditLogFilter,
  type BumpSecurityEpochInput,
  type BumpSecurityEpochResult,
  type ClearKillSwitchInput,
  type ControlPlaneStore,
  type DailyReportFilter,
  type DeleteLoginAllowlistEntryInput,
  type DeleteLoginAllowlistEntryResult,
  type DeleteReportRoutineResult,
  type DeleteSavedViewResult,
  type DeleteUserRoleAssignmentInput,
  type DeleteUserRoleAssignmentResult,
  type DeviceCodeDecisionResult,
  type DeviceCodePollOutcome,
  type LoginAllowlistMatchCandidates,
  type LoginAllowlistPageOptions,
  type LoginAllowlistPageResult,
  type PersistedSessionRecord,
  type ReportRunListFilter,
  type SavePermissionsPolicyMetadataInput,
  type SetUserRoleAssignmentInput,
  type SetUserRoleAssignmentResult,
  type TriggerKillSwitchInput,
  type TriggerKillSwitchResult,
  type UpsertLoginAllowlistEntryInput,
  type UpsertLoginAllowlistEntryResult,
  type UserRoleAssignmentLookupResult,
} from './store.ts';

interface EpochRow {
  readonly global_epoch: number | string;
  readonly mcp_enabled: boolean;
  readonly kill_switch_active: boolean;
  readonly policy_revision: number | string;
  readonly session_revision?: number | string;
  readonly org_revision?: number | string;
  readonly triggered_by: string | null;
  readonly reason: string | null;
  readonly updated_at: Date | string;
}

interface OAuthTransactionRow {
  readonly state: string;
  readonly provider_id: AuthProviderId;
  readonly return_to: string;
  readonly code_verifier: string;
  readonly code_challenge: string;
  readonly redirect_uri: string;
  readonly nonce: string | null;
  readonly persona_id: string | null;
  readonly created_at: Date | string;
  readonly expires_at: Date | string;
}

interface DepartmentRow {
  readonly dept_id: string;
  readonly external_provider: string;
  readonly external_id: string | null;
  readonly department_id?: string | null;
  readonly dept_name: string;
  readonly parent_dept_id: string | null;
  readonly ancestor_ids: readonly string[];
  readonly is_deleted: boolean;
  readonly unresolved_parent: boolean;
  readonly last_event_ts: number | string;
  readonly last_event_id: string;
}

interface UserRow {
  readonly user_id: string;
  readonly external_provider: string;
  readonly external_subject_id: string;
  readonly display_name: string;
  readonly primary_dept_id: string;
  readonly dept_ids: readonly string[];
  readonly ancestor_dept_ids: readonly string[];
  readonly status: 'active' | 'inactive';
  readonly roles: readonly PlatformRole[];
  readonly attributes: Record<string, unknown> | string | null;
  readonly perm_version: number | string;
  readonly is_synthetic: boolean;
  readonly last_event_ts: number | string;
  readonly last_event_id: string;
}

interface CursorRow {
  readonly provider_id: string;
  readonly cursor: string | null;
  readonly watermark_ts: number | string;
  readonly updated_at: Date | string;
}

interface SessionRow {
  readonly session_id: string;
  readonly user_id: string;
  readonly provider_id: AuthProviderId;
  readonly client_type: 'WEB' | 'MCP';
  readonly device_code_id: string | null;
  readonly status: 'active' | 'revoked';
  readonly user_snapshot_json: AuthUserIdentity | string;
  readonly security_epoch: number | string;
  readonly perm_version: number | string;
  readonly perm_hash: string;
  readonly expires_at: Date | string;
  readonly revoked_at: Date | string | null;
  readonly revoke_reason: string | null;
  readonly created_at: Date | string;
}

interface DeviceCodeRow {
  readonly device_code_id: string;
  readonly device_code_hash: string;
  readonly user_code: string;
  readonly client_id: string;
  readonly scope: string;
  readonly status: DeviceCodeStatus;
  readonly approved_user_id: string | null;
  readonly interval_sec: number | string;
  readonly last_polled_at: Date | string | null;
  readonly expires_at: Date | string;
  readonly created_at: Date | string;
}

interface PolicyRow {
  readonly id: number | string;
  readonly policy_key: string;
  readonly domain_id: string | null;
  readonly kind: 'resource';
  readonly name: string;
  readonly version: string;
  readonly scope: string;
  readonly description: string;
  readonly disabled: boolean;
  readonly definition: Uint8Array | Buffer | string;
  readonly definition_json: DeclarativeCerbosPolicy | string | null;
  readonly updated_at: Date | string;
}

interface SavedViewRow {
  readonly id: string;
  readonly domain_id?: string | null;
  readonly user_id: string;
  readonly scope: string;
  readonly name: string;
  readonly config_json: Record<string, unknown> | string;
  readonly order_index: number | string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface UserRoleAssignmentRow {
  readonly domain_id: string;
  readonly user_id: string;
  readonly role_id: string;
  readonly order_index?: number | string | null;
  readonly assigned_by: string | null;
  readonly assigned_at: Date | string;
}

interface LoginAllowlistRow {
  readonly domain_id: string;
  readonly entry_type: LoginAllowlistEntryType;
  readonly entry_value: string;
  readonly created_by: string | null;
  readonly created_at: Date | string;
}

interface ReportRoutineRow {
  readonly id: string;
  readonly domain_id: string;
  readonly owner_user_id: string;
  readonly name: string;
  readonly instruction: string;
  readonly schedule_json: ReportRoutineSchedule | string;
  readonly sources_json: readonly string[] | string;
  readonly destination: string;
  readonly model: string;
  readonly enabled: boolean;
  readonly next_run_at: Date | string | null;
  readonly last_run_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface ReportRunRow {
  readonly run_id: string;
  readonly routine_id: string;
  readonly domain_id: string;
  readonly owner_user_id: string;
  readonly trigger_kind: ReportRunTrigger;
  readonly status: ReportRunStatus;
  readonly summary: string;
  readonly snapshot_json: ReportDataSnapshot | string | null;
  readonly analysis_json: ReportRunAnalysis | string | null;
  readonly delivery_json?: ReportDeliveryResult | string | null;
  readonly ai_mode: ReportRunAiMode;
  readonly model: string | null;
  readonly started_at: Date | string;
  readonly completed_at: Date | string;
  readonly duration_ms: number | string;
  readonly error: string | null;
}

interface ReportScheduleLeaseRow {
  readonly lease_key: string;
  readonly domain_id: string;
  readonly routine_id: string;
  readonly scheduled_slot: Date | string;
  readonly owner_id: string;
  readonly fence_token?: number | string;
  readonly status: ReportScheduleLeaseStatus;
  readonly acquired_at: Date | string;
  readonly expires_at: Date | string;
  readonly completed_at: Date | string | null;
  readonly run_id: string | null;
  readonly last_error: string | null;
  readonly updated_at: Date | string;
}

interface ReleasePointerRow {
  readonly domain_id: string;
  readonly active_version: string;
  readonly previous_version: string | null;
  readonly manifest_path: string;
  readonly switched_by: string;
  readonly switched_at: Date | string;
  readonly manifest_sha256?: string | null;
  readonly storage_backend?: string;
  readonly storage_bucket?: string | null;
  readonly storage_prefix?: string;
  readonly is_synthetic?: boolean;
  readonly source_mode?: string;
  readonly pointer_revision?: number | string;
  readonly batch_id?: string | null;
}

interface LakeReleaseVersionRow {
  readonly domain_id: string;
  readonly data_version: string;
  readonly manifest_path: string;
  readonly manifest_sha256: string;
  readonly artifact_count: number | string;
  readonly total_byte_size: number | string;
  readonly storage_backend: string;
  readonly storage_bucket: string | null;
  readonly storage_prefix: string;
  readonly is_synthetic: boolean;
  readonly source_mode: string;
  readonly manifest_json: Record<string, unknown> | string;
  readonly published_by: string;
  readonly published_at: Date | string;
  readonly verified_at: Date | string;
}

interface ReleasePointerHistoryRow {
  readonly history_id: number | string;
  readonly domain_id: string;
  readonly action: ReleasePointerAction;
  readonly from_version: string | null;
  readonly to_version: string;
  readonly manifest_path: string;
  readonly manifest_sha256: string | null;
  readonly pointer_revision: number | string;
  readonly switched_by: string;
  readonly reason: string;
  readonly switched_at: Date | string;
}

interface FieldBindingRow {
  readonly domain_id: string;
  readonly source_app_token: string;
  readonly source_table_id: string;
  readonly field_id: string;
  readonly field_key: string;
  readonly canonical_column: string;
  readonly field_type: number | string;
  readonly etl_contract: 'CRITICAL' | 'OPTIONAL';
  readonly display_name: string;
  readonly updated_at: Date | string;
}

interface BatchAuditRow {
  readonly batch_id: string;
  readonly domain_id: string;
  readonly status: 'RUNNING' | 'PASSED' | 'FAILED' | 'ROLLED_BACK';
  readonly gate_summary: Record<string, unknown> | string;
  readonly row_counts: Record<string, number> | string;
  readonly started_at: Date | string;
  readonly completed_at: Date | string | null;
}

interface DailyReportRow {
  readonly report_id: number | string;
  readonly domain_id: string;
  readonly report_date: Date | string;
  readonly dept_id: string;
  readonly report_type: 'DAILY' | 'MTD';
  readonly data_cutoff_date: Date | string;
  readonly is_fallback_yesterday: boolean;
  readonly metrics_json: Record<string, unknown> | string;
  readonly rendered_zh: string;
  readonly rendered_en: string;
  readonly created_at: Date | string;
}

interface AuditLogRow {
  readonly audit_id: number | string;
  readonly occurred_at: Date | string;
  readonly actor_user_id: string | null;
  readonly target_user_id: string | null;
  readonly event_action: string;
  readonly channel: PermAuditChannel;
  readonly resource_kind: string | null;
  readonly perm_hash: string | null;
  readonly decision: PermAuditDecision;
  readonly detail_json: Record<string, unknown> | string;
}

interface PermissionsPolicyConfigRow {
  readonly domain_id: string;
  readonly config_json: PermissionsPolicyConfig | string;
  readonly updated_by: string | null;
  readonly updated_at: Date | string;
}

function toNumber(value: number | string): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) {
    throw new Error(`Expected finite numeric value, got ${String(value)}`);
  }
  return num;
}

function toIsoString(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return value;
}

function toDateOnlyString(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return value.slice(0, 10);
}

function toMs(value: Date | string): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  return Date.parse(value);
}

function parseJsonValue<T>(raw: T | string): T {
  if (typeof raw === 'string') {
    return JSON.parse(raw) as T;
  }
  return raw;
}

function encodeByteaJson(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8');
}

const TOKEN_ENVELOPE_VERSION = 0x01;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;

function normalizeBytea(raw: Uint8Array | Buffer | string): Buffer {
  if (typeof raw === 'string') {
    if (raw.startsWith('\\x')) {
      return Buffer.from(raw.slice(2), 'hex');
    }
    return Buffer.from(raw, 'utf8');
  }
  return Buffer.from(raw);
}

function decodeByteaJson<T>(raw: Uint8Array | Buffer | string): T {
  return JSON.parse(normalizeBytea(raw).toString('utf8')) as T;
}

function deriveTokenEncryptionKey(secret?: string | Buffer): Buffer {
  if (secret === undefined || secret.length === 0) {
    // Ephemeral per-instance key ensures plaintext upstream tokens are never written to PG.
    return randomBytes(32);
  }
  return createHash('sha256').update(secret).digest();
}

function encryptUpstreamTokens(record: UpstreamTokenRecord, key: Buffer): Buffer {
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(record), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([TOKEN_ENVELOPE_VERSION]), iv, authTag, ciphertext]);
}

function decryptUpstreamTokens(raw: Uint8Array | Buffer | string, key: Buffer): UpstreamTokenRecord {
  const buf = normalizeBytea(raw);
  const headerLen = 1 + AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES;
  if (buf.length < headerLen || buf[0] !== TOKEN_ENVELOPE_VERSION) {
    throw new Error('Invalid encrypted upstream token envelope');
  }
  const iv = buf.subarray(1, 1 + AES_GCM_IV_BYTES);
  const authTag = buf.subarray(1 + AES_GCM_IV_BYTES, headerLen);
  const ciphertext = buf.subarray(headerLen);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plaintext) as UpstreamTokenRecord;
}

function normalizeQueryLimit(limit: number | undefined): number | undefined {
  if (limit === undefined) {
    return undefined;
  }
  if (!Number.isFinite(limit)) {
    throw new Error(`Invalid query limit: ${String(limit)}`);
  }
  return Math.floor(Math.max(0, limit));
}

function derivePolicyBigIntId(policyKey: string): string {
  const digest = createHash('sha256').update(policyKey, 'utf8').digest();
  const raw64 = digest.readBigUInt64BE(0);
  // Mask to 62 bits and set bit 0 so the ID stays positive within signed BIGINT.
  const positive63 = (raw64 & 0x3fffffffffffffffn) | 1n;
  return positive63.toString(10);
}

function mapEpochRow(row: EpochRow): SecurityEpochState {
  return {
    globalEpoch: toNumber(row.global_epoch),
    mcpEnabled: row.mcp_enabled,
    killSwitchActive: row.kill_switch_active,
    policyRevision: toNumber(row.policy_revision),
    sessionRevision:
      row.session_revision !== undefined && row.session_revision !== null
        ? toNumber(row.session_revision)
        : 1,
    orgRevision:
      row.org_revision !== undefined && row.org_revision !== null
        ? toNumber(row.org_revision)
        : 1,
    triggeredBy: row.triggered_by,
    reason: row.reason,
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapOAuthTransactionRow(row: OAuthTransactionRow): OAuthTransaction {
  return {
    state: row.state,
    providerId: row.provider_id,
    returnTo: row.return_to,
    codeVerifier: row.code_verifier,
    codeChallenge: row.code_challenge,
    redirectUri: row.redirect_uri,
    ...(row.nonce !== null ? { nonce: row.nonce } : {}),
    ...(row.persona_id !== null ? { personaId: row.persona_id } : {}),
    createdAtMs: toMs(row.created_at),
    expiresAtMs: toMs(row.expires_at),
  };
}

function mapDepartmentRow(row: DepartmentRow): OrgDirectoryDepartmentRecord {
  const departmentId =
    typeof row.department_id === 'string' && row.department_id.trim().length > 0
      ? row.department_id.trim()
      : undefined;
  return {
    deptId: row.dept_id,
    externalProvider: row.external_provider,
    ...(row.external_id !== null ? { externalId: row.external_id } : {}),
    ...(departmentId !== undefined ? { departmentId } : {}),
    name: row.dept_name,
    parentDeptId: row.parent_dept_id,
    ancestorDeptIds: [...row.ancestor_ids],
    isDeleted: row.is_deleted,
    unresolvedParent: row.unresolved_parent,
    lastEventTs: toNumber(row.last_event_ts),
    lastEventId: row.last_event_id,
  };
}

function normalizeUserAttributesJson(
  attributes: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!attributes) {
    return {};
  }
  const cloned = structuredClone(attributes);
  if ('feishuUserId' in cloned) {
    const raw = cloned.feishuUserId;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      cloned.feishuUserId = raw.trim();
    } else {
      delete cloned.feishuUserId;
    }
  }
  return cloned;
}

function normalizeAuthUserAttributesJson(
  attributes: AuthUserIdentity['attributes'],
): AuthUserIdentity['attributes'] {
  if (!attributes) {
    return undefined;
  }
  const normalized = normalizeUserAttributesJson(attributes);
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function mapUserRow(row: UserRow): OrgDirectoryUserRecord {
  const rawAttrs = row.attributes ? parseJsonValue<Record<string, unknown>>(row.attributes) : {};
  const externalIdentities = normalizeExternalIdentities(rawAttrs.externalIdentities);
  const attrs = normalizeUserAttributesJson(rawAttrs);
  delete attrs.externalIdentities;
  return {
    userId: row.user_id,
    externalProvider: row.external_provider,
    externalSubjectId: row.external_subject_id,
    ...(externalIdentities ? { externalIdentities } : {}),
    displayName: row.display_name,
    primaryDeptId: row.primary_dept_id,
    deptIds: [...row.dept_ids],
    ancestorDeptIds: [...row.ancestor_dept_ids],
    status: row.status,
    roles: [...row.roles],
    attributes: attrs,
    permVersion: toNumber(row.perm_version),
    isSynthetic: row.is_synthetic,
    lastEventTs: toNumber(row.last_event_ts),
    lastEventId: row.last_event_id,
  };
}

function mapSessionRow(row: SessionRow): PersistedSessionRecord {
  const userSnapshot = parseJsonValue<AuthUserIdentity>(row.user_snapshot_json);
  const normalizedAttributes = normalizeAuthUserAttributesJson(userSnapshot.attributes);
  const normalizedExternalIdentities = normalizeExternalIdentities(userSnapshot.externalIdentities);
  const { attributes: _origAttrs, externalIdentities: _origExtIds, ...userRest } = userSnapshot;
  return {
    sessionId: row.session_id,
    userId: row.user_id,
    providerId: row.provider_id,
    clientType: row.client_type,
    deviceCodeId: row.device_code_id,
    user: {
      ...userRest,
      ancestorDeptIds: [...userSnapshot.ancestorDeptIds],
      roles: [...userSnapshot.roles],
      ...(normalizedExternalIdentities !== undefined
        ? { externalIdentities: normalizedExternalIdentities }
        : {}),
      ...(normalizedAttributes !== undefined ? { attributes: normalizedAttributes } : {}),
    },
    status: row.status,
    securityEpoch: toNumber(row.security_epoch),
    permVersion: toNumber(row.perm_version),
    permHash: row.perm_hash,
    createdAtMs: toMs(row.created_at),
    expiresAtMs: toMs(row.expires_at),
    revokedAtMs: row.revoked_at !== null ? toMs(row.revoked_at) : null,
    revokeReason: row.revoke_reason,
  };
}

function mapDeviceCodeRow(row: DeviceCodeRow): DeviceCodeRecord {
  return {
    deviceCodeId: row.device_code_id,
    deviceCodeHash: row.device_code_hash,
    userCode: row.user_code,
    clientId: row.client_id,
    scope: row.scope,
    status: row.status,
    approvedUserId: row.approved_user_id,
    intervalSec: toNumber(row.interval_sec),
    lastPolledAtMs: row.last_polled_at !== null ? toMs(row.last_polled_at) : null,
    expiresAtMs: toMs(row.expires_at),
    createdAtMs: toMs(row.created_at),
  };
}

function mapPolicyRow(row: PolicyRow): StoredCerbosPolicyRecord {
  const parsedPolicy =
    row.definition_json !== null
      ? parseJsonValue<DeclarativeCerbosPolicy>(row.definition_json)
      : decodeByteaJson<DeclarativeCerbosPolicy>(row.definition);

  return {
    id: row.policy_key,
    domainId: row.domain_id,
    kind: row.kind,
    resource: row.name,
    version: row.version,
    scope: row.scope,
    description: row.description,
    disabled: row.disabled,
    policy: parsedPolicy,
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapReleasePointerRow(row: ReleasePointerRow): ControlReleasePointerRecord {
  const revision = row.pointer_revision !== undefined ? toNumber(row.pointer_revision) : 0;
  const base: ControlReleasePointerRecord = {
    domainId: row.domain_id,
    activeVersion: row.active_version,
    previousVersion: row.previous_version,
    manifestPath: row.manifest_path,
    switchedBy: row.switched_by,
    switchedAt: toIsoString(row.switched_at),
  };
  if (revision === 0) {
    return base;
  }
  return {
    ...base,
    manifestSha256: row.manifest_sha256 ?? null,
    storageBackend: (row.storage_backend ?? 'local') as ObjectStorageDriver,
    storageBucket: row.storage_bucket ?? null,
    storagePrefix: row.storage_prefix ?? '',
    isSynthetic: row.is_synthetic ?? true,
    sourceMode: (row.source_mode ?? 'local-synthetic') as BitableDataSourceMode,
    pointerRevision: revision,
    batchId: row.batch_id ?? null,
  };
}

function mapLakeReleaseVersionRow(row: LakeReleaseVersionRow): LakeReleaseVersionRecord {
  return {
    domainId: row.domain_id,
    dataVersion: row.data_version,
    manifestPath: row.manifest_path,
    manifestSha256: row.manifest_sha256,
    artifactCount: toNumber(row.artifact_count),
    totalByteSize: toNumber(row.total_byte_size),
    storageBackend: row.storage_backend as ObjectStorageDriver,
    storageBucket: row.storage_bucket,
    storagePrefix: row.storage_prefix,
    isSynthetic: row.is_synthetic,
    sourceMode: row.source_mode as BitableDataSourceMode,
    manifestJson: parseJsonValue<Record<string, unknown>>(row.manifest_json),
    publishedBy: row.published_by,
    publishedAt: toIsoString(row.published_at),
    verifiedAt: toIsoString(row.verified_at),
  };
}

function mapReleasePointerHistoryRow(
  row: ReleasePointerHistoryRow,
): ReleasePointerHistoryRecord {
  return {
    historyId: toNumber(row.history_id),
    domainId: row.domain_id,
    action: row.action,
    fromVersion: row.from_version,
    toVersion: row.to_version,
    manifestPath: row.manifest_path,
    manifestSha256: row.manifest_sha256,
    pointerRevision: toNumber(row.pointer_revision),
    switchedBy: row.switched_by,
    reason: row.reason,
    switchedAt: toIsoString(row.switched_at),
  };
}

function mapFieldBindingRow(row: FieldBindingRow): EtlFieldBindingRecord {
  return {
    domainId: row.domain_id,
    sourceAppToken: row.source_app_token,
    sourceTableId: row.source_table_id,
    fieldId: row.field_id,
    fieldKey: row.field_key,
    canonicalColumn: row.canonical_column,
    fieldType: toNumber(row.field_type),
    etlContract: row.etl_contract,
    displayName: row.display_name,
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapBatchAuditRow(row: BatchAuditRow): EtlBatchAuditRecord {
  return {
    batchId: row.batch_id,
    domainId: row.domain_id,
    status: row.status,
    gateSummary: parseJsonValue<Record<string, unknown>>(row.gate_summary),
    rowCounts: parseJsonValue<Record<string, number>>(row.row_counts),
    startedAt: toIsoString(row.started_at),
    completedAt: row.completed_at !== null ? toIsoString(row.completed_at) : null,
  };
}

function mapDailyReportRow(row: DailyReportRow): DailyReportArchiveRecord {
  return {
    reportId: toNumber(row.report_id),
    domainId: row.domain_id,
    reportDate: toDateOnlyString(row.report_date),
    deptId: row.dept_id,
    reportType: row.report_type,
    dataCutoffDate: toDateOnlyString(row.data_cutoff_date),
    isFallbackYesterday: row.is_fallback_yesterday,
    metrics: parseJsonValue<Record<string, unknown>>(row.metrics_json),
    renderedZh: row.rendered_zh,
    renderedEn: row.rendered_en,
    createdAt: toIsoString(row.created_at),
  };
}

function mapAuditLogRow(row: AuditLogRow): PermAuditLogRecord {
  return {
    auditId: toNumber(row.audit_id),
    occurredAt: toIsoString(row.occurred_at),
    actorUserId: row.actor_user_id,
    targetUserId: row.target_user_id,
    eventAction: row.event_action,
    channel: row.channel,
    resourceKind: row.resource_kind,
    permHash: row.perm_hash,
    decision: row.decision,
    detail: parseJsonValue<Record<string, unknown>>(row.detail_json),
  };
}

function normalizePgSavedViewDomainId(domainId: string | null | undefined): string {
  const trimmed = domainId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_SAVED_VIEW_DOMAIN_ID;
}

function mapUserRoleAssignmentRow(row: UserRoleAssignmentRow): UserRoleAssignmentRecord {
  const orderIndex =
    row.order_index !== undefined && row.order_index !== null ? toNumber(row.order_index) : undefined;
  return {
    domainId: row.domain_id,
    userId: row.user_id,
    roleId: row.role_id,
    ...(orderIndex !== undefined ? { orderIndex } : {}),
    assignedBy: row.assigned_by,
    assignedAt: toIsoString(row.assigned_at),
  };
}

function mapLoginAllowlistRow(row: LoginAllowlistRow): LoginAllowlistEntryRecord {
  return {
    domainId: row.domain_id,
    entryType: row.entry_type,
    entryValue: row.entry_value,
    createdBy: row.created_by,
    createdAt: toIsoString(row.created_at),
  };
}

function mapSavedViewRow(row: SavedViewRow): SavedViewRecord {
  return {
    id: row.id,
    domainId: normalizePgSavedViewDomainId(row.domain_id),
    userId: row.user_id,
    scope: row.scope,
    name: row.name,
    config: parseJsonValue<Record<string, unknown>>(row.config_json),
    orderIndex: toNumber(row.order_index),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapReportRoutineRow(row: ReportRoutineRow): ReportRoutineRecord {
  const sources = parseJsonValue<readonly string[]>(row.sources_json);
  return {
    id: row.id,
    domainId: row.domain_id,
    ownerUserId: row.owner_user_id,
    name: row.name,
    instruction: row.instruction,
    schedule: parseJsonValue<ReportRoutineSchedule>(row.schedule_json),
    sources: Array.isArray(sources) ? [...sources] : [],
    destination: row.destination,
    model: row.model,
    enabled: Boolean(row.enabled),
    nextRunAt: row.next_run_at ? toIsoString(row.next_run_at) : null,
    lastRunAt: row.last_run_at ? toIsoString(row.last_run_at) : null,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapReportRunRow(row: ReportRunRow): ReportRunRecord {
  const delivery =
    row.delivery_json !== undefined && row.delivery_json !== null
      ? parseJsonValue<ReportDeliveryResult>(row.delivery_json)
      : row.delivery_json === null
        ? null
        : undefined;
  return {
    runId: row.run_id,
    routineId: row.routine_id,
    domainId: row.domain_id,
    ownerUserId: row.owner_user_id,
    trigger: row.trigger_kind,
    status: row.status,
    summary: row.summary,
    snapshot: row.snapshot_json === null ? null : parseJsonValue<ReportDataSnapshot>(row.snapshot_json),
    analysis: row.analysis_json === null ? null : parseJsonValue<ReportRunAnalysis>(row.analysis_json),
    ...(delivery !== undefined ? { delivery } : {}),
    aiMode: row.ai_mode,
    model: row.model,
    startedAt: toIsoString(row.started_at),
    completedAt: toIsoString(row.completed_at),
    durationMs: toNumber(row.duration_ms),
    error: row.error,
  };
}

function mapReportScheduleLeaseRow(row: ReportScheduleLeaseRow): ReportScheduleLeaseRecord {
  return {
    leaseKey: row.lease_key,
    domainId: row.domain_id,
    routineId: row.routine_id,
    scheduledSlot: toIsoString(row.scheduled_slot),
    ownerId: row.owner_id,
    fenceToken: row.fence_token !== undefined ? toNumber(row.fence_token) : 1,
    status: row.status,
    acquiredAt: toIsoString(row.acquired_at),
    expiresAt: toIsoString(row.expires_at),
    completedAt: row.completed_at ? toIsoString(row.completed_at) : null,
    runId: row.run_id,
    lastError: row.last_error,
    updatedAt: toIsoString(row.updated_at),
  };
}

async function insertAuditLogRow(
  executor: PgSqlExecutor,
  entry: NewPermAuditLogEntry,
): Promise<PermAuditLogRecord> {
  const detailJson = JSON.stringify(entry.detail ?? {});
  const result = entry.occurredAt
    ? await executor.query<AuditLogRow>(
        `INSERT INTO auth.auth_perm_audit_log (
          occurred_at, actor_user_id, target_user_id, event_action, channel, resource_kind, perm_hash, decision, detail_json
        ) VALUES ($1::timestamptz, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
        RETURNING audit_id, occurred_at, actor_user_id, target_user_id, event_action, channel, resource_kind, perm_hash, decision, detail_json;`,
        [
          entry.occurredAt,
          entry.actorUserId ?? null,
          entry.targetUserId ?? null,
          entry.eventAction,
          entry.channel,
          entry.resourceKind ?? null,
          entry.permHash ?? null,
          entry.decision,
          detailJson,
        ],
      )
    : await executor.query<AuditLogRow>(
        `INSERT INTO auth.auth_perm_audit_log (
          actor_user_id, target_user_id, event_action, channel, resource_kind, perm_hash, decision, detail_json
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
        RETURNING audit_id, occurred_at, actor_user_id, target_user_id, event_action, channel, resource_kind, perm_hash, decision, detail_json;`,
        [
          entry.actorUserId ?? null,
          entry.targetUserId ?? null,
          entry.eventAction,
          entry.channel,
          entry.resourceKind ?? null,
          entry.permHash ?? null,
          entry.decision,
          detailJson,
        ],
      );

  const row = result.rows[0];
  if (!row) {
    throw new Error('Failed to insert into auth.auth_perm_audit_log');
  }
  return mapAuditLogRow(row);
}

export interface PostgresControlPlaneStoreOptions {
  readonly tokenEncryptionSecret?: string | Buffer;
}

export class PostgresControlPlaneStore implements ControlPlaneStore {
  private readonly pool: PgPoolLike;
  private readonly tokenEncryptionKey: Buffer;

  constructor(pool: PgPoolLike, options: PostgresControlPlaneStoreOptions = {}) {
    this.pool = pool;
    this.tokenEncryptionKey = deriveTokenEncryptionKey(options.tokenEncryptionSecret);
  }

  async getSecurityEpoch(): Promise<SecurityEpochState> {
    const result = await this.pool.query<EpochRow>(
      `SELECT global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at
       FROM auth.auth_security_epoch
       WHERE id = 1;`,
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
    }
    return mapEpochRow(row);
  }

  async bumpSecurityEpoch(input: BumpSecurityEpochInput): Promise<BumpSecurityEpochResult> {
    const reason = input.reason.trim();
    if (!reason) {
      throw new Error('bumpSecurityEpoch requires a non-empty reason');
    }

    return this.pool.withTransaction(async (tx) => {
      const currentRes = await tx.query<EpochRow>(
        `SELECT global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at
         FROM auth.auth_security_epoch
         WHERE id = 1
         FOR UPDATE;`,
      );
      const current = currentRes.rows[0];
      if (!current) {
        throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
      }

      const previousEpoch = toNumber(current.global_epoch);
      const nextEpoch = previousEpoch + 1;

      const updatedEpochRes = await tx.query<EpochRow>(
        `UPDATE auth.auth_security_epoch
         SET global_epoch = $1,
             triggered_by = $2,
             reason = $3,
             session_revision = session_revision + 1,
             updated_at = now()
         WHERE id = 1
         RETURNING global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at;`,
        [nextEpoch, input.actorUserId, reason],
      );
      const updatedEpochRow = updatedEpochRes.rows[0];
      if (!updatedEpochRow) {
        throw new Error('Failed to update auth.auth_security_epoch');
      }

      let revokedSessions = 0;
      if (input.revokeSessions !== false) {
        const revokeRes = await tx.query(
          `UPDATE auth.auth_session
           SET status = 'revoked',
               upstream_tokens_enc = NULL,
               revoked_at = now(),
               revoke_reason = $1
           WHERE status = 'active';`,
          ['SECURITY_EPOCH_BUMPED'],
        );
        revokedSessions = revokeRes.rowCount;
      }

      let expiredDeviceCodes = 0;
      if (input.expireDeviceCodes !== false) {
        const expireDeviceRes = await tx.query(
          `UPDATE auth.auth_device_code
           SET status = 'EXPIRED',
               approved_user_id = NULL
           WHERE status IN ('PENDING', 'APPROVED');`,
        );
        expiredDeviceCodes = expireDeviceRes.rowCount;
      }

      await insertAuditLogRow(tx, {
        actorUserId: input.actorUserId,
        eventAction: 'SECURITY_EPOCH_BUMPED',
        channel: 'ADMIN_API',
        resourceKind: 'auth_security_epoch',
        decision: 'PURGE',
        detail: {
          reason,
          previousEpoch,
          globalEpoch: nextEpoch,
          killSwitchActive: updatedEpochRow.kill_switch_active,
          mcpEnabled: updatedEpochRow.mcp_enabled,
          revokedSessions,
          expiredDeviceCodes,
        },
      });

      return {
        ...mapEpochRow(updatedEpochRow),
        previousEpoch,
        revokedSessions,
        expiredDeviceCodes,
      };
    });
  }

  async triggerKillSwitch(input: TriggerKillSwitchInput): Promise<TriggerKillSwitchResult> {
    return this.pool.withTransaction(async (tx) => {
      const currentRes = await tx.query<EpochRow>(
        `SELECT global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at
         FROM auth.auth_security_epoch
         WHERE id = 1
         FOR UPDATE;`,
      );
      const current = currentRes.rows[0];
      if (!current) {
        throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
      }

      const nextEpoch = toNumber(current.global_epoch) + 1;
      const nextMcpEnabled = input.disableMcp === false ? current.mcp_enabled : false;

      const updatedEpochRes = await tx.query<EpochRow>(
        `UPDATE auth.auth_security_epoch
         SET global_epoch = $1,
             mcp_enabled = $2,
             kill_switch_active = TRUE,
             triggered_by = $3,
             reason = $4,
             session_revision = session_revision + 1,
             updated_at = now()
         WHERE id = 1
         RETURNING global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at;`,
        [nextEpoch, nextMcpEnabled, input.actorUserId, input.reason],
      );
      const updatedEpochRow = updatedEpochRes.rows[0];
      if (!updatedEpochRow) {
        throw new Error('Failed to update auth.auth_security_epoch');
      }

      const revokeRes = await tx.query(
        `UPDATE auth.auth_session
         SET status = 'revoked',
             upstream_tokens_enc = NULL,
             revoked_at = now(),
             revoke_reason = $1
         WHERE status = 'active';`,
        ['KILL_SWITCH_TRIGGERED'],
      );
      const revokedSessions = revokeRes.rowCount;

      const expireDeviceRes = await tx.query(
        `UPDATE auth.auth_device_code
         SET status = 'EXPIRED',
             approved_user_id = NULL
         WHERE status IN ('PENDING', 'APPROVED');`,
      );
      const expiredDeviceCodes = expireDeviceRes.rowCount;

      await insertAuditLogRow(tx, {
        actorUserId: input.actorUserId,
        eventAction: 'KILL_SWITCH_TRIGGERED',
        channel: 'ADMIN_API',
        resourceKind: 'auth_security_epoch',
        decision: 'PURGE',
        detail: {
          reason: input.reason,
          globalEpoch: nextEpoch,
          mcpEnabled: nextMcpEnabled,
          revokedSessions,
          expiredDeviceCodes,
        },
      });

      return {
        ...mapEpochRow(updatedEpochRow),
        revokedSessions,
      };
    });
  }

  async clearKillSwitch(input: ClearKillSwitchInput): Promise<SecurityEpochState> {
    return this.pool.withTransaction(async (tx) => {
      const currentRes = await tx.query<EpochRow>(
        `SELECT global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at
         FROM auth.auth_security_epoch
         WHERE id = 1
         FOR UPDATE;`,
      );
      const current = currentRes.rows[0];
      if (!current) {
        throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
      }

      const nextMcpEnabled = input.enableMcp === true ? true : current.mcp_enabled;
      const reason = input.reason ?? 'cleared';

      const updatedRes = await tx.query<EpochRow>(
        `UPDATE auth.auth_security_epoch
         SET mcp_enabled = $1,
             kill_switch_active = FALSE,
             triggered_by = $2,
             reason = $3,
             session_revision = session_revision + 1,
             updated_at = now()
         WHERE id = 1
         RETURNING global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at;`,
        [nextMcpEnabled, input.actorUserId, reason],
      );
      const updated = updatedRes.rows[0];
      if (!updated) {
        throw new Error('Failed to clear kill switch in auth.auth_security_epoch');
      }

      await insertAuditLogRow(tx, {
        actorUserId: input.actorUserId,
        eventAction: 'KILL_SWITCH_CLEARED',
        channel: 'ADMIN_API',
        resourceKind: 'auth_security_epoch',
        decision: 'ALLOW',
        detail: {
          reason,
          globalEpoch: toNumber(updated.global_epoch),
          mcpEnabled: nextMcpEnabled,
        },
      });

      return mapEpochRow(updated);
    });
  }

  async bumpPolicyRevision(actorUserId: string, reason?: string): Promise<SecurityEpochState> {
    const res = await this.pool.query<EpochRow>(
      `UPDATE auth.auth_security_epoch
       SET policy_revision = policy_revision + 1,
           triggered_by = $1,
           reason = COALESCE($2, reason),
           updated_at = now()
       WHERE id = 1
       RETURNING global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at;`,
      [actorUserId, reason ?? null],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
    }
    return mapEpochRow(row);
  }

  private async bumpSessionRevision(executor: PgSqlExecutor): Promise<void> {
    await executor.query(
      `UPDATE auth.auth_security_epoch
       SET session_revision = session_revision + 1,
           updated_at = now()
       WHERE id = 1;`,
    );
  }

  private async bumpOrgRevision(executor: PgSqlExecutor): Promise<void> {
    await executor.query(
      `UPDATE auth.auth_security_epoch
       SET org_revision = org_revision + 1,
           updated_at = now()
       WHERE id = 1;`,
    );
  }

  async upsertDepartment(record: OrgDirectoryDepartmentRecord): Promise<void> {
    const normalizedDepartmentId =
      typeof record.departmentId === 'string' && record.departmentId.trim().length > 0
        ? record.departmentId.trim()
        : null;
    await this.pool.withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO auth.org_department (
          dept_id, external_provider, external_id, dept_name, parent_dept_id, ancestor_ids,
          is_deleted, unresolved_parent, last_event_ts, last_event_id, department_id, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, $10, $11, now())
        ON CONFLICT (dept_id) DO UPDATE SET
          external_provider = EXCLUDED.external_provider,
          external_id = EXCLUDED.external_id,
          dept_name = EXCLUDED.dept_name,
          parent_dept_id = EXCLUDED.parent_dept_id,
          ancestor_ids = EXCLUDED.ancestor_ids,
          is_deleted = EXCLUDED.is_deleted,
          unresolved_parent = EXCLUDED.unresolved_parent,
          last_event_ts = EXCLUDED.last_event_ts,
          last_event_id = EXCLUDED.last_event_id,
          department_id = EXCLUDED.department_id,
          updated_at = now();`,
        [
          record.deptId,
          record.externalProvider,
          record.externalId ?? null,
          record.name,
          record.parentDeptId,
          [...record.ancestorDeptIds],
          record.isDeleted,
          record.unresolvedParent,
          record.lastEventTs,
          record.lastEventId,
          normalizedDepartmentId,
        ],
      );
      await this.bumpOrgRevision(tx);
    });
  }

  async listDepartments(): Promise<readonly OrgDirectoryDepartmentRecord[]> {
    const res = await this.pool.query<DepartmentRow>(
      `SELECT dept_id, external_provider, external_id, department_id, dept_name, parent_dept_id, ancestor_ids,
              is_deleted, unresolved_parent, last_event_ts, last_event_id
       FROM auth.org_department
       ORDER BY dept_id ASC;`,
    );
    return res.rows.map(mapDepartmentRow);
  }

  async upsertUser(record: OrgDirectoryUserRecord): Promise<void> {
    const attrsJson = normalizeUserAttributesJson(record.attributes);
    const normalizedExternalIdentities = normalizeExternalIdentities(record.externalIdentities);
    if (normalizedExternalIdentities) {
      attrsJson.externalIdentities = normalizedExternalIdentities;
    } else {
      delete attrsJson.externalIdentities;
    }
    await this.pool.withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO auth.org_user (
          user_id, external_provider, external_subject_id, display_name, primary_dept_id,
          dept_ids, ancestor_dept_ids, status, roles, attributes, perm_version,
          is_synthetic, last_event_ts, last_event_id, resigned_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6::text[], $7::text[], $8, $9::text[], $10::jsonb, $11,
          $12, $13, $14, CASE WHEN $8 = 'inactive' THEN now() ELSE NULL END, now()
        )
        ON CONFLICT (user_id) DO UPDATE SET
          external_provider = EXCLUDED.external_provider,
          external_subject_id = EXCLUDED.external_subject_id,
          display_name = EXCLUDED.display_name,
          primary_dept_id = EXCLUDED.primary_dept_id,
          dept_ids = EXCLUDED.dept_ids,
          ancestor_dept_ids = EXCLUDED.ancestor_dept_ids,
          status = EXCLUDED.status,
          roles = EXCLUDED.roles,
          attributes = EXCLUDED.attributes,
          perm_version = EXCLUDED.perm_version,
          is_synthetic = EXCLUDED.is_synthetic,
          last_event_ts = EXCLUDED.last_event_ts,
          last_event_id = EXCLUDED.last_event_id,
          resigned_at = CASE WHEN EXCLUDED.status = 'inactive' THEN COALESCE(auth.org_user.resigned_at, now()) ELSE NULL END,
          updated_at = now();`,
        [
          record.userId,
          record.externalProvider,
          record.externalSubjectId,
          record.displayName,
          record.primaryDeptId,
          [...record.deptIds],
          [...record.ancestorDeptIds],
          record.status,
          [...record.roles],
          JSON.stringify(attrsJson),
          record.permVersion,
          record.isSynthetic,
          record.lastEventTs,
          record.lastEventId,
        ],
      );
      await this.bumpOrgRevision(tx);
    });
  }

  async getUser(userId: string): Promise<OrgDirectoryUserRecord | null> {
    const res = await this.pool.query<UserRow>(
      `SELECT user_id, external_provider, external_subject_id, display_name, primary_dept_id,
              dept_ids, ancestor_dept_ids, status, roles, attributes, perm_version,
              is_synthetic, last_event_ts, last_event_id
       FROM auth.org_user
       WHERE user_id = $1;`,
      [userId],
    );
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async getUserByExternalSubject(
    externalProvider: string,
    externalSubjectId: string,
  ): Promise<OrgDirectoryUserRecord | null> {
    const res = await this.pool.query<UserRow>(
      `SELECT user_id, external_provider, external_subject_id, display_name, primary_dept_id,
              dept_ids, ancestor_dept_ids, status, roles, attributes, perm_version,
              is_synthetic, last_event_ts, last_event_id
       FROM auth.org_user
       WHERE (lower(external_provider) = lower($1) AND external_subject_id = $2)
          OR (attributes->'externalIdentities'->>lower($1) = $2)
       ORDER BY (lower(external_provider) = lower($1) AND external_subject_id = $2) DESC
       LIMIT 1;`,
      [externalProvider, externalSubjectId],
    );
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async listUsers(): Promise<readonly OrgDirectoryUserRecord[]> {
    const res = await this.pool.query<UserRow>(
      `SELECT user_id, external_provider, external_subject_id, display_name, primary_dept_id,
              dept_ids, ancestor_dept_ids, status, roles, attributes, perm_version,
              is_synthetic, last_event_ts, last_event_id
       FROM auth.org_user
       ORDER BY user_id ASC;`,
    );
    return res.rows.map(mapUserRow);
  }

  async getOrgCursor(providerId?: string): Promise<OrgSyncCursor | null> {
    const res =
      providerId !== undefined
        ? await this.pool.query<CursorRow>(
            `SELECT provider_id, cursor, watermark_ts, updated_at
             FROM auth.org_sync_cursor
             WHERE provider_id = $1;`,
            [providerId],
          )
        : await this.pool.query<CursorRow>(
            `SELECT provider_id, cursor, watermark_ts, updated_at
             FROM auth.org_sync_cursor
             ORDER BY updated_at DESC
             LIMIT 1;`,
          );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    return {
      providerId: row.provider_id,
      cursor: row.cursor,
      watermarkTs: toNumber(row.watermark_ts),
      updatedAt: toIsoString(row.updated_at),
    };
  }

  async setOrgCursor(cursor: OrgSyncCursor | null, providerId?: string): Promise<void> {
    if (cursor === null) {
      if (providerId !== undefined) {
        await this.pool.query('DELETE FROM auth.org_sync_cursor WHERE provider_id = $1;', [
          providerId,
        ]);
      } else {
        await this.pool.query('DELETE FROM auth.org_sync_cursor;');
      }
      return;
    }

    await this.pool.query(
      `INSERT INTO auth.org_sync_cursor (provider_id, cursor, watermark_ts, updated_at)
       VALUES ($1, $2, $3, $4::timestamptz)
       ON CONFLICT (provider_id) DO UPDATE SET
         cursor = EXCLUDED.cursor,
         watermark_ts = EXCLUDED.watermark_ts,
         updated_at = EXCLUDED.updated_at;`,
      [cursor.providerId, cursor.cursor, cursor.watermarkTs, cursor.updatedAt],
    );
  }

  async hasProcessedOrgEvent(eventId: string): Promise<boolean> {
    const res = await this.pool.query<{ readonly event_id: string }>(
      'SELECT event_id FROM auth.org_event_dedup WHERE event_id = $1;',
      [eventId],
    );
    return res.rows.length > 0;
  }

  async recordProcessedOrgEvent(
    eventId: string,
    providerId = 'default',
    eventType = 'unknown',
  ): Promise<void> {
    if (!eventId) {
      return;
    }
    await this.pool.query(
      `INSERT INTO auth.org_event_dedup (event_id, provider_id, event_type)
       VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING;`,
      [eventId, providerId, eventType],
    );
  }

  async listProcessedOrgEventIds(): Promise<readonly string[]> {
    const res = await this.pool.query<{ readonly event_id: string }>(
      'SELECT event_id FROM auth.org_event_dedup ORDER BY received_at ASC;',
    );
    return res.rows.map((row) => row.event_id);
  }

  async createSession(session: PersistedSessionRecord): Promise<void> {
    await this.pool.withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO auth.auth_session (
          session_id, user_id, provider_id, client_type, device_code_id, status,
          user_snapshot_json, upstream_token_version, security_epoch, perm_version, perm_hash,
          expires_at, revoked_at, revoke_reason, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7::jsonb, 1, $8, $9, $10,
          $11::timestamptz, $12::timestamptz, $13, $14::timestamptz
        );`,
        [
          session.sessionId,
          session.userId,
          session.providerId,
          session.clientType ?? 'WEB',
          session.deviceCodeId ?? null,
          session.status,
          JSON.stringify(session.user),
          session.securityEpoch,
          session.permVersion,
          session.permHash,
          new Date(session.expiresAtMs).toISOString(),
          session.revokedAtMs != null ? new Date(session.revokedAtMs).toISOString() : null,
          session.revokeReason ?? null,
          new Date(session.createdAtMs).toISOString(),
        ],
      );
      await this.bumpSessionRevision(tx);
    });
  }

  async getSession(sessionId: string): Promise<PersistedSessionRecord | null> {
    const res = await this.pool.query<SessionRow>(
      `SELECT session_id, user_id, provider_id, client_type, device_code_id, status,
              user_snapshot_json, security_epoch, perm_version, perm_hash,
              expires_at, revoked_at, revoke_reason, created_at
       FROM auth.auth_session
       WHERE session_id = $1;`,
      [sessionId],
    );
    return res.rows[0] ? mapSessionRow(res.rows[0]) : null;
  }

  async getLatestUserSession(
    userId: string,
    clientType?: AuthClientType,
  ): Promise<PersistedSessionRecord | null> {
    const res =
      clientType !== undefined
        ? await this.pool.query<SessionRow>(
            `SELECT session_id, user_id, provider_id, client_type, device_code_id, status,
                    user_snapshot_json, security_epoch, perm_version, perm_hash,
                    expires_at, revoked_at, revoke_reason, created_at
             FROM auth.auth_session
             WHERE user_id = $1 AND client_type = $2
             ORDER BY created_at DESC, session_id DESC
             LIMIT 1;`,
            [userId, clientType],
          )
        : await this.pool.query<SessionRow>(
            `SELECT session_id, user_id, provider_id, client_type, device_code_id, status,
                    user_snapshot_json, security_epoch, perm_version, perm_hash,
                    expires_at, revoked_at, revoke_reason, created_at
             FROM auth.auth_session
             WHERE user_id = $1
             ORDER BY created_at DESC, session_id DESC
             LIMIT 1;`,
            [userId],
          );
    return res.rows[0] ? mapSessionRow(res.rows[0]) : null;
  }

  async listUserSessions(
    userId: string,
    clientType?: AuthClientType,
  ): Promise<readonly PersistedSessionRecord[]> {
    const res =
      clientType !== undefined
        ? await this.pool.query<SessionRow>(
            `SELECT session_id, user_id, provider_id, client_type, device_code_id, status,
                    user_snapshot_json, security_epoch, perm_version, perm_hash,
                    expires_at, revoked_at, revoke_reason, created_at
             FROM auth.auth_session
             WHERE user_id = $1 AND client_type = $2
             ORDER BY created_at DESC, session_id DESC;`,
            [userId, clientType],
          )
        : await this.pool.query<SessionRow>(
            `SELECT session_id, user_id, provider_id, client_type, device_code_id, status,
                    user_snapshot_json, security_epoch, perm_version, perm_hash,
                    expires_at, revoked_at, revoke_reason, created_at
             FROM auth.auth_session
             WHERE user_id = $1
             ORDER BY created_at DESC, session_id DESC;`,
            [userId],
          );
    return res.rows.map(mapSessionRow);
  }

  async listActiveSessions(): Promise<readonly PersistedSessionRecord[]> {
    const res = await this.pool.query<SessionRow>(
      `SELECT session_id, user_id, provider_id, client_type, device_code_id, status,
              user_snapshot_json, security_epoch, perm_version, perm_hash,
              expires_at, revoked_at, revoke_reason, created_at
       FROM auth.auth_session
       WHERE status = 'active'
       ORDER BY created_at ASC;`,
    );
    return res.rows.map(mapSessionRow);
  }

  async revokeSession(sessionId: string, reason?: string): Promise<boolean> {
    return this.pool.withTransaction(async (tx) => {
      const res = await tx.query(
        `UPDATE auth.auth_session
         SET status = 'revoked',
             upstream_tokens_enc = NULL,
             revoked_at = COALESCE(revoked_at, now()),
             revoke_reason = COALESCE($2, revoke_reason)
         WHERE session_id = $1;`,
        [sessionId, reason ?? null],
      );
      if (res.rowCount > 0) {
        await this.bumpSessionRevision(tx);
      }
      return res.rowCount > 0;
    });
  }

  async extendSession(sessionId: string, expiresAtMs: number): Promise<boolean> {
    if (!Number.isFinite(expiresAtMs)) {
      return false;
    }
    return this.pool.withTransaction(async (tx) => {
      const res = await tx.query(
        `UPDATE auth.auth_session
         SET expires_at = GREATEST(expires_at, $2::timestamptz)
         WHERE session_id = $1 AND status = 'active';`,
        [sessionId, new Date(expiresAtMs).toISOString()],
      );
      if (res.rowCount > 0) {
        await this.bumpSessionRevision(tx);
      }
      return res.rowCount > 0;
    });
  }

  async revokeUserSessions(userId: string, reason?: string): Promise<number> {
    return this.pool.withTransaction(async (tx) => {
      const res = await tx.query(
        `UPDATE auth.auth_session
         SET status = 'revoked',
             upstream_tokens_enc = NULL,
             revoked_at = now(),
             revoke_reason = $2
         WHERE user_id = $1 AND status = 'active';`,
        [userId, reason ?? null],
      );
      if (res.rowCount > 0) {
        await this.bumpSessionRevision(tx);
      }
      return res.rowCount;
    });
  }

  async revokeAllSessions(reason?: string): Promise<number> {
    return this.pool.withTransaction(async (tx) => {
      const res = await tx.query(
        `UPDATE auth.auth_session
         SET status = 'revoked',
             upstream_tokens_enc = NULL,
             revoked_at = now(),
             revoke_reason = $1
         WHERE status = 'active';`,
        [reason ?? null],
      );
      if (res.rowCount > 0) {
        await this.bumpSessionRevision(tx);
      }
      return res.rowCount;
    });
  }

  async syncUserSessions(
    userId: string,
    patch: SyncUserSessionsPatch,
    permHash: string,
  ): Promise<number> {
    return this.pool.withTransaction(async (tx) => {
      const existing = await tx.query<{
        readonly session_id: string;
        readonly user_snapshot_json: AuthUserIdentity | string;
      }>(
        `SELECT session_id, user_snapshot_json
         FROM auth.auth_session
         WHERE user_id = $1 AND status = 'active'
         FOR UPDATE;`,
        [userId],
      );

      let updated = 0;
      for (const row of existing.rows) {
        const snapshot = parseJsonValue<AuthUserIdentity>(row.user_snapshot_json);
        const nextUser = applySessionUserPatch(snapshot, patch);
        const updateRes = await tx.query(
          `UPDATE auth.auth_session
           SET user_snapshot_json = $2::jsonb,
               perm_version = $3,
               perm_hash = $4
           WHERE session_id = $1 AND status = 'active' AND perm_version <= $3;`,
          [row.session_id, JSON.stringify(nextUser), patch.permVersion, permHash],
        );
        updated += updateRes.rowCount;
      }
      if (updated > 0) {
        await this.bumpSessionRevision(tx);
      }
      return updated;
    });
  }

  async setUpstreamTokens(sessionId: string, record: UpstreamTokenRecord): Promise<void> {
    const encrypted = encryptUpstreamTokens(record, this.tokenEncryptionKey);
    await this.pool.withTransaction(async (tx) => {
      const res = await tx.query(
        `UPDATE auth.auth_session
         SET upstream_tokens_enc = $2,
             upstream_token_version = $3
         WHERE session_id = $1 AND status = 'active';`,
        [sessionId, encrypted, record.tokenVersion],
      );
      if (res.rowCount > 0) {
        await this.bumpSessionRevision(tx);
      }
    });
  }

  async getUpstreamTokens(sessionId: string): Promise<UpstreamTokenRecord | null> {
    const res = await this.pool.query<{
      readonly upstream_tokens_enc: Uint8Array | Buffer | string | null;
    }>(
      `SELECT upstream_tokens_enc
       FROM auth.auth_session
       WHERE session_id = $1 AND status = 'active';`,
      [sessionId],
    );
    const raw = res.rows[0]?.upstream_tokens_enc;
    if (raw === null || raw === undefined) {
      return null;
    }
    return decryptUpstreamTokens(raw, this.tokenEncryptionKey);
  }

  async compareAndSwapUpstreamTokens(
    sessionId: string,
    expectedVersion: number,
    nextRecord: UpstreamTokenRecord,
  ): Promise<boolean> {
    const nextVersion =
      nextRecord.tokenVersion > expectedVersion
        ? nextRecord.tokenVersion
        : expectedVersion + 1;

    const persistedRecord: UpstreamTokenRecord = {
      accessToken: nextRecord.accessToken,
      ...(nextRecord.refreshToken !== undefined ? { refreshToken: nextRecord.refreshToken } : {}),
      expiresAtMs: nextRecord.expiresAtMs,
      tokenVersion: nextVersion,
    };
    const encrypted = encryptUpstreamTokens(persistedRecord, this.tokenEncryptionKey);

    return this.pool.withTransaction(async (tx) => {
      const res = await tx.query(
        `UPDATE auth.auth_session
         SET upstream_tokens_enc = $3,
             upstream_token_version = $4
         WHERE session_id = $1 AND status = 'active' AND upstream_token_version = $2 AND upstream_tokens_enc IS NOT NULL;`,
        [sessionId, expectedVersion, encrypted, nextVersion],
      );
      if (res.rowCount > 0) {
        await this.bumpSessionRevision(tx);
      }
      return res.rowCount > 0;
    });
  }

  async createOAuthTransaction(
    record: PersistedOAuthTransactionRecord,
    nowMs: number = Date.now(),
  ): Promise<void> {
    await this.pool.withTransaction(async (tx) => {
      await tx.query(
        `DELETE FROM auth.auth_oauth_transaction
         WHERE state IN (
           SELECT state
           FROM auth.auth_oauth_transaction
           WHERE expires_at <= $1::timestamptz
           ORDER BY expires_at ASC
           LIMIT 64
           FOR UPDATE SKIP LOCKED
         );`,
        [new Date(nowMs).toISOString()],
      );
      await tx.query(
        `INSERT INTO auth.auth_oauth_transaction (
          state, provider_id, return_to, code_verifier, code_challenge,
          redirect_uri, nonce, persona_id, bind_token_hash, created_at, expires_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9, $10::timestamptz, $11::timestamptz
        );`,
        [
          record.state,
          record.providerId,
          record.returnTo,
          record.codeVerifier,
          record.codeChallenge,
          record.redirectUri,
          record.nonce ?? null,
          record.personaId ?? null,
          record.bindTokenHash,
          new Date(record.createdAtMs).toISOString(),
          new Date(record.expiresAtMs).toISOString(),
        ],
      );
    });
  }

  async consumeOAuthTransaction(
    state: string,
    bindTokenHash: string,
    nowMs: number = Date.now(),
  ): Promise<OAuthTransaction | null> {
    if (!state || !bindTokenHash) {
      return null;
    }
    const res = await this.pool.query<OAuthTransactionRow>(
      `DELETE FROM auth.auth_oauth_transaction
       WHERE state = $1
         AND bind_token_hash = $2
         AND expires_at > $3::timestamptz
       RETURNING state, provider_id, return_to, code_verifier, code_challenge,
                 redirect_uri, nonce, persona_id, created_at, expires_at;`,
      [state, bindTokenHash, new Date(nowMs).toISOString()],
    );
    const row = res.rows[0];
    return row ? mapOAuthTransactionRow(row) : null;
  }

  async createDeviceCode(record: DeviceCodeRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO auth.auth_device_code (
        device_code_id, device_code_hash, user_code, client_id, scope, status,
        approved_user_id, interval_sec, last_polled_at, expires_at, created_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9::timestamptz, $10::timestamptz, $11::timestamptz
      );`,
      [
        record.deviceCodeId,
        record.deviceCodeHash,
        record.userCode,
        record.clientId,
        record.scope,
        record.status,
        record.approvedUserId,
        record.intervalSec,
        record.lastPolledAtMs !== null ? new Date(record.lastPolledAtMs).toISOString() : null,
        new Date(record.expiresAtMs).toISOString(),
        new Date(record.createdAtMs).toISOString(),
      ],
    );
  }

  async getDeviceCodeByHash(deviceCodeHash: string): Promise<DeviceCodeRecord | null> {
    const res = await this.pool.query<DeviceCodeRow>(
      `SELECT device_code_id, device_code_hash, user_code, client_id, scope, status,
              approved_user_id, interval_sec, last_polled_at, expires_at, created_at
       FROM auth.auth_device_code
       WHERE device_code_hash = $1;`,
      [deviceCodeHash],
    );
    return res.rows[0] ? mapDeviceCodeRow(res.rows[0]) : null;
  }

  async getDeviceCodeByUserCode(userCode: string): Promise<DeviceCodeRecord | null> {
    const res = await this.pool.query<DeviceCodeRow>(
      `SELECT device_code_id, device_code_hash, user_code, client_id, scope, status,
              approved_user_id, interval_sec, last_polled_at, expires_at, created_at
       FROM auth.auth_device_code
       WHERE user_code = $1;`,
      [userCode],
    );
    return res.rows[0] ? mapDeviceCodeRow(res.rows[0]) : null;
  }

  private async decideDeviceCode(
    userCode: string,
    decision: 'approve' | 'deny',
    approvedUserId: string | null,
    nowMs?: number,
  ): Promise<DeviceCodeDecisionResult> {
    return this.pool.withTransaction(async (tx) => {
      const existingRes = await tx.query<DeviceCodeRow>(
        `SELECT device_code_id, device_code_hash, user_code, client_id, scope, status,
                approved_user_id, interval_sec, last_polled_at, expires_at, created_at
         FROM auth.auth_device_code
         WHERE user_code = $1
         FOR UPDATE;`,
        [userCode],
      );
      const existingRow = existingRes.rows[0];
      if (!existingRow) {
        return { updated: false, record: null, reason: 'not_found' };
      }

      const existing = mapDeviceCodeRow(existingRow);
      if (existing.status === 'EXPIRED') {
        return { updated: false, record: existing, reason: 'expired' };
      }
      if (existing.status !== 'PENDING') {
        return { updated: false, record: existing, reason: 'already_decided' };
      }

      const now = nowMs ?? Date.now();
      if (existing.expiresAtMs <= now) {
        const expiredRes = await tx.query<DeviceCodeRow>(
          `UPDATE auth.auth_device_code
           SET status = 'EXPIRED'
           WHERE device_code_id = $1
           RETURNING device_code_id, device_code_hash, user_code, client_id, scope, status,
                     approved_user_id, interval_sec, last_polled_at, expires_at, created_at;`,
          [existing.deviceCodeId],
        );
        const expiredRow = expiredRes.rows[0];
        if (!expiredRow) {
          throw new Error('Failed to expire auth.auth_device_code row');
        }
        return { updated: false, record: mapDeviceCodeRow(expiredRow), reason: 'expired' };
      }

      const nextRes =
        decision === 'approve'
          ? await tx.query<DeviceCodeRow>(
              `UPDATE auth.auth_device_code
               SET status = 'APPROVED',
                   approved_user_id = $2
               WHERE device_code_id = $1
               RETURNING device_code_id, device_code_hash, user_code, client_id, scope, status,
                         approved_user_id, interval_sec, last_polled_at, expires_at, created_at;`,
              [existing.deviceCodeId, approvedUserId],
            )
          : await tx.query<DeviceCodeRow>(
              `UPDATE auth.auth_device_code
               SET status = 'DENIED',
                   approved_user_id = NULL
               WHERE device_code_id = $1
               RETURNING device_code_id, device_code_hash, user_code, client_id, scope, status,
                         approved_user_id, interval_sec, last_polled_at, expires_at, created_at;`,
              [existing.deviceCodeId],
            );
      const nextRow = nextRes.rows[0];
      if (!nextRow) {
        throw new Error('Failed to update auth.auth_device_code row');
      }
      return { updated: true, record: mapDeviceCodeRow(nextRow) };
    });
  }

  async approveDeviceCode(
    userCode: string,
    approvedUserId: string,
    nowMs?: number,
  ): Promise<DeviceCodeDecisionResult> {
    return this.decideDeviceCode(userCode, 'approve', approvedUserId, nowMs);
  }

  async denyDeviceCode(userCode: string, nowMs?: number): Promise<DeviceCodeDecisionResult> {
    return this.decideDeviceCode(userCode, 'deny', null, nowMs);
  }

  async pollDeviceCode(
    deviceCodeHash: string,
    clientId: string,
    nowMs?: number,
  ): Promise<DeviceCodePollOutcome> {
    return this.pool.withTransaction(async (tx) => {
      const existingRes = await tx.query<DeviceCodeRow>(
        `SELECT device_code_id, device_code_hash, user_code, client_id, scope, status,
                approved_user_id, interval_sec, last_polled_at, expires_at, created_at
         FROM auth.auth_device_code
         WHERE device_code_hash = $1
         FOR UPDATE;`,
        [deviceCodeHash],
      );
      const existingRow = existingRes.rows[0];
      if (!existingRow) {
        return { outcome: 'not_found' };
      }

      const existing = mapDeviceCodeRow(existingRow);
      if (existing.clientId !== clientId) {
        return { outcome: 'client_mismatch' };
      }
      if (existing.status === 'CONSUMED') {
        return { outcome: 'already_consumed' };
      }
      if (existing.status === 'DENIED') {
        return { outcome: 'access_denied' };
      }
      if (existing.status === 'EXPIRED') {
        return { outcome: 'expired_token' };
      }

      const now = nowMs ?? Date.now();
      const nowIso = new Date(now).toISOString();
      if (existing.expiresAtMs <= now) {
        await tx.query(
          `UPDATE auth.auth_device_code
           SET status = 'EXPIRED'
           WHERE device_code_id = $1;`,
          [existing.deviceCodeId],
        );
        return { outcome: 'expired_token' };
      }

      if (existing.status === 'PENDING') {
        if (
          existing.lastPolledAtMs !== null &&
          now - existing.lastPolledAtMs < existing.intervalSec * 1000
        ) {
          const nextInterval = existing.intervalSec + 5;
          await tx.query(
            `UPDATE auth.auth_device_code
             SET interval_sec = $2,
                 last_polled_at = $3::timestamptz
             WHERE device_code_id = $1;`,
            [existing.deviceCodeId, nextInterval, nowIso],
          );
          return { outcome: 'slow_down', intervalSec: nextInterval };
        }
        await tx.query(
          `UPDATE auth.auth_device_code
           SET last_polled_at = $2::timestamptz
           WHERE device_code_id = $1;`,
          [existing.deviceCodeId, nowIso],
        );
        return { outcome: 'authorization_pending', intervalSec: existing.intervalSec };
      }

      const consumedRes = await tx.query<DeviceCodeRow>(
        `UPDATE auth.auth_device_code
         SET status = 'CONSUMED',
             last_polled_at = $2::timestamptz
         WHERE device_code_id = $1
         RETURNING device_code_id, device_code_hash, user_code, client_id, scope, status,
                   approved_user_id, interval_sec, last_polled_at, expires_at, created_at;`,
        [existing.deviceCodeId, nowIso],
      );
      const consumedRow = consumedRes.rows[0];
      if (!consumedRow) {
        throw new Error('Failed to consume auth.auth_device_code row');
      }
      return { outcome: 'consumed', record: mapDeviceCodeRow(consumedRow) };
    });
  }

  async upsertPolicy(
    policy: StoredCerbosPolicyRecord,
    actorUserId?: string,
  ): Promise<SecurityEpochState> {
    return this.pool.withTransaction(async (tx) => {
      const policyBigIntId = derivePolicyBigIntId(policy.id);
      const definitionBytes = encodeByteaJson(policy.policy);
      const definitionJson = JSON.stringify(policy.policy);

      const existing = await tx.query<{ readonly id: number | string }>(
        'SELECT id FROM cerbos_policies.policy WHERE policy_key = $1;',
        [policy.id],
      );
      const action = existing.rows.length > 0 ? 'UPDATE' : 'INSERT';

      await tx.query(
        `INSERT INTO cerbos_policies.policy (
          id, policy_key, domain_id, kind, name, version, scope, description, disabled,
          definition, definition_json, updated_at
        ) VALUES ($1::bigint, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::timestamptz)
        ON CONFLICT (policy_key) DO UPDATE SET
          domain_id = EXCLUDED.domain_id,
          kind = EXCLUDED.kind,
          name = EXCLUDED.name,
          version = EXCLUDED.version,
          scope = EXCLUDED.scope,
          description = EXCLUDED.description,
          disabled = EXCLUDED.disabled,
          definition = EXCLUDED.definition,
          definition_json = EXCLUDED.definition_json,
          updated_at = EXCLUDED.updated_at;`,
        [
          policyBigIntId,
          policy.id,
          policy.domainId,
          policy.kind,
          policy.resource,
          policy.version,
          policy.scope,
          policy.description,
          policy.disabled,
          definitionBytes,
          definitionJson,
          policy.updatedAt,
        ],
      );

      await tx.query(
        `INSERT INTO cerbos_policies.policy_revision (
          action, id, kind, name, version, scope, description, disabled, definition
        ) VALUES ($1, $2::bigint, $3, $4, $5, $6, $7, $8, $9);`,
        [
          action,
          policyBigIntId,
          policy.kind,
          policy.resource,
          policy.version,
          policy.scope,
          policy.description,
          policy.disabled,
          definitionBytes,
        ],
      );

      const epochRes = await tx.query<EpochRow>(
        `UPDATE auth.auth_security_epoch
         SET policy_revision = policy_revision + 1,
             triggered_by = COALESCE($1, triggered_by),
             updated_at = now()
         WHERE id = 1
         RETURNING global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at;`,
        [actorUserId ?? null],
      );
      const epochRow = epochRes.rows[0];
      if (!epochRow) {
        throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
      }
      return mapEpochRow(epochRow);
    });
  }

  async listPolicies(domainId?: string): Promise<readonly StoredCerbosPolicyRecord[]> {
    const res =
      domainId !== undefined
        ? await this.pool.query<PolicyRow>(
            `SELECT id, policy_key, domain_id, kind, name, version, scope, description, disabled,
                    definition, definition_json, updated_at
             FROM cerbos_policies.policy
             WHERE domain_id = $1
             ORDER BY policy_key ASC;`,
            [domainId],
          )
        : await this.pool.query<PolicyRow>(
            `SELECT id, policy_key, domain_id, kind, name, version, scope, description, disabled,
                    definition, definition_json, updated_at
             FROM cerbos_policies.policy
             ORDER BY policy_key ASC;`,
          );
    return res.rows.map(mapPolicyRow);
  }

  async deletePolicy(id: string, actorUserId?: string): Promise<boolean> {
    return this.pool.withTransaction(async (tx) => {
      const deletedRes = await tx.query<PolicyRow>(
        `DELETE FROM cerbos_policies.policy
         WHERE policy_key = $1
         RETURNING id, policy_key, domain_id, kind, name, version, scope, description, disabled,
                   definition, definition_json, updated_at;`,
        [id],
      );
      const deletedRow = deletedRes.rows[0];
      if (!deletedRow) {
        return false;
      }

      await tx.query(
        `INSERT INTO cerbos_policies.policy_revision (
          action, id, kind, name, version, scope, description, disabled, definition
        ) VALUES ('DELETE', $1::bigint, $2, $3, $4, $5, $6, $7, $8);`,
        [
          String(deletedRow.id),
          deletedRow.kind,
          deletedRow.name,
          deletedRow.version,
          deletedRow.scope,
          deletedRow.description,
          deletedRow.disabled,
          deletedRow.definition,
        ],
      );

      await tx.query(
        `UPDATE auth.auth_security_epoch
         SET policy_revision = policy_revision + 1,
             triggered_by = COALESCE($1, triggered_by),
             updated_at = now()
         WHERE id = 1;`,
        [actorUserId ?? null],
      );

      return true;
    });
  }

  private async queryNormalizedPermissionsRows(
    executor: PgSqlExecutor,
    domainId: string,
  ): Promise<{
    readonly assignments: readonly UserRoleAssignmentRecord[];
    readonly allowlist: readonly LoginAllowlistEntryRecord[];
  }> {
    const [assignmentsRes, allowlistRes] = await Promise.all([
      executor.query<UserRoleAssignmentRow>(
        `SELECT domain_id, user_id, role_id, order_index, assigned_by, assigned_at
         FROM control.user_role_assignments
         WHERE domain_id = $1
         ORDER BY user_id ASC, order_index ASC, role_id ASC;`,
        [domainId],
      ),
      executor.query<LoginAllowlistRow>(
        `SELECT domain_id, entry_type, entry_value, created_by, created_at
         FROM control.login_allowlist
         WHERE domain_id = $1
         ORDER BY entry_type ASC, entry_value ASC;`,
        [domainId],
      ),
    ]);
    return {
      assignments: assignmentsRes.rows.map(mapUserRoleAssignmentRow),
      allowlist: allowlistRes.rows.map(mapLoginAllowlistRow),
    };
  }

  async getPermissionsConfig(domainId: string): Promise<PermissionsPolicyConfig | null> {
    const res = await this.pool.query<PermissionsPolicyConfigRow>(
      `SELECT domain_id, config_json, updated_by, updated_at
       FROM control.permissions_policy_config
       WHERE domain_id = $1;`,
      [domainId],
    );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    const parsed = parseJsonValue<PermissionsPolicyConfig>(row.config_json);
    const baseConfig = normalizePermissionsPolicyConfig({
      ...parsed,
      updatedAt: parsed.updatedAt ?? toIsoString(row.updated_at),
      updatedBy: parsed.updatedBy !== undefined ? parsed.updatedBy : row.updated_by,
    });
    const normalized = await this.queryNormalizedPermissionsRows(this.pool, domainId);
    return hydratePermissionsConfigFromNormalizedRows(
      baseConfig,
      normalized.assignments,
      normalized.allowlist,
    );
  }

  async listUserRoleAssignments(domainId: string): Promise<readonly UserRoleAssignmentRecord[]> {
    const res = await this.pool.query<UserRoleAssignmentRow>(
      `SELECT domain_id, user_id, role_id, order_index, assigned_by, assigned_at
       FROM control.user_role_assignments
       WHERE domain_id = $1
       ORDER BY user_id ASC, order_index ASC, role_id ASC;`,
      [domainId],
    );
    if (res.rows.length > 0) {
      return res.rows.map(mapUserRoleAssignmentRow);
    }
    const cfgRes = await this.pool.query<PermissionsPolicyConfigRow>(
      `SELECT domain_id, config_json, updated_by, updated_at
       FROM control.permissions_policy_config
       WHERE domain_id = $1;`,
      [domainId],
    );
    const cfgRow = cfgRes.rows[0];
    if (!cfgRow) {
      return [];
    }
    const parsed = parseJsonValue<PermissionsPolicyConfig>(cfgRow.config_json);
    return extractNormalizedUserRoleAssignments(
      domainId,
      parsed,
      parsed.updatedBy !== undefined ? parsed.updatedBy : cfgRow.updated_by,
      parsed.updatedAt ?? toIsoString(cfgRow.updated_at),
    );
  }

  async listLoginAllowlistEntries(domainId: string): Promise<readonly LoginAllowlistEntryRecord[]> {
    const res = await this.pool.query<LoginAllowlistRow>(
      `SELECT domain_id, entry_type, entry_value, created_by, created_at
       FROM control.login_allowlist
       WHERE domain_id = $1
       ORDER BY entry_type ASC, entry_value ASC;`,
      [domainId],
    );
    if (res.rows.length > 0) {
      return res.rows.map(mapLoginAllowlistRow);
    }
    const cfgRes = await this.pool.query<PermissionsPolicyConfigRow>(
      `SELECT domain_id, config_json, updated_by, updated_at
       FROM control.permissions_policy_config
       WHERE domain_id = $1;`,
      [domainId],
    );
    const cfgRow = cfgRes.rows[0];
    if (!cfgRow) {
      return [];
    }
    const parsed = parseJsonValue<PermissionsPolicyConfig>(cfgRow.config_json);
    return extractNormalizedLoginAllowlistEntries(
      domainId,
      parsed,
      parsed.updatedBy !== undefined ? parsed.updatedBy : cfgRow.updated_by,
      parsed.updatedAt ?? toIsoString(cfgRow.updated_at),
    );
  }

  async getPermissionsPolicyMetadata(domainId: string): Promise<PermissionsPolicyConfig | null> {
    const res = await this.pool.query<PermissionsPolicyConfigRow>(
      `SELECT domain_id, config_json, updated_by, updated_at
       FROM control.permissions_policy_config
       WHERE domain_id = $1;`,
      [domainId.trim()],
    );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    const parsed = parseJsonValue<PermissionsPolicyConfig>(row.config_json);
    const normalized = normalizePermissionsPolicyConfig({
      ...parsed,
      updatedBy: parsed.updatedBy !== undefined ? parsed.updatedBy : row.updated_by,
      updatedAt: parsed.updatedAt ?? toIsoString(row.updated_at),
    });
    return buildSlimPermissionsConfigBlob(normalized);
  }

  async listRoleMemberUserIds(domainId: string, roleId: string): Promise<readonly string[]> {
    const res = await this.pool.query<{ readonly user_id: string }>(
      `SELECT DISTINCT user_id
       FROM control.user_role_assignments
       WHERE domain_id = $1 AND role_id = $2
       ORDER BY user_id ASC;`,
      [domainId.trim(), roleId.trim()],
    );
    return res.rows.map((row) => row.user_id);
  }

  async listLoginAllowlistPage(
    domainId: string,
    options?: LoginAllowlistPageOptions,
  ): Promise<LoginAllowlistPageResult> {
    const normalizedDomainId = domainId.trim();
    const offset = Math.max(0, options?.offset ?? 0);
    const limit = options?.limit;
    const whereParts = ['domain_id = $1'];
    const baseParams: unknown[] = [normalizedDomainId];
    if (options?.entryType) {
      baseParams.push(options.entryType);
      whereParts.push(`entry_type = $${baseParams.length}`);
    }
    const whereClause = whereParts.join(' AND ');

    const countRes = await this.pool.query<{ readonly total: number | string }>(
      `SELECT COUNT(*)::int AS total
       FROM control.login_allowlist
       WHERE ${whereClause};`,
      baseParams,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const pageParams = [...baseParams, offset];
    let paginationSql = `OFFSET $${pageParams.length}`;
    if (limit !== undefined) {
      pageParams.push(limit);
      paginationSql = `LIMIT $${pageParams.length} OFFSET $${pageParams.length - 1}`;
    }

    const rowsRes = await this.pool.query<LoginAllowlistRow>(
      `SELECT domain_id, entry_type, entry_value, created_by, created_at
       FROM control.login_allowlist
       WHERE ${whereClause}
       ORDER BY entry_type ASC, entry_value ASC
       ${paginationSql};`,
      pageParams,
    );
    return {
      entries: rowsRes.rows.map(mapLoginAllowlistRow),
      total,
    };
  }

  async hasLoginAllowlistMatch(
    domainId: string,
    candidates: LoginAllowlistMatchCandidates,
  ): Promise<boolean> {
    const userIdsLower = Array.from(
      new Set((candidates.userIds ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean)),
    );
    const emailsLower = Array.from(
      new Set((candidates.emails ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean)),
    );
    const deptIdsLower = Array.from(
      new Set((candidates.deptIds ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean)),
    );
    if (userIdsLower.length === 0 && emailsLower.length === 0 && deptIdsLower.length === 0) {
      return false;
    }

    const res = await this.pool.query<{ readonly matched: number }>(
      `SELECT 1 AS matched
       FROM control.login_allowlist
       WHERE domain_id = $1
         AND (
           (entry_type = 'user_id' AND lower(entry_value) = ANY($2::text[]))
           OR (entry_type = 'email' AND lower(entry_value) = ANY($3::text[]))
           OR (entry_type = 'dept_id' AND lower(entry_value) = ANY($4::text[]))
         )
       LIMIT 1;`,
      [domainId.trim(), userIdsLower, emailsLower, deptIdsLower],
    );
    return res.rows.length > 0;
  }

  async savePermissionsPolicyMetadata(
    input: SavePermissionsPolicyMetadataInput,
  ): Promise<{ readonly config: PermissionsPolicyConfig; readonly epochState: SecurityEpochState }> {
    const domainId = input.domainId.trim();
    return this.pool.withTransaction(async (tx) => {
      const epochRes = await tx.query<EpochRow>(
        `UPDATE auth.auth_security_epoch
         SET policy_revision = policy_revision + 1,
             triggered_by = $1,
             reason = COALESCE($2, reason),
             updated_at = now()
         WHERE id = 1
         RETURNING global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at;`,
        [input.actorUserId, input.reason ?? null],
      );
      const epochRow = epochRes.rows[0];
      if (!epochRow) {
        throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
      }
      const epochState = mapEpochRow(epochRow);

      const prevRes = await tx.query<PermissionsPolicyConfigRow>(
        `SELECT domain_id, config_json, updated_by, updated_at
         FROM control.permissions_policy_config
         WHERE domain_id = $1
         FOR UPDATE;`,
        [domainId],
      );
      const prevRow = prevRes.rows[0];
      const prevRaw = prevRow ? parseJsonValue<PermissionsPolicyConfig>(prevRow.config_json) : null;
      const prevConfig = prevRaw ? normalizePermissionsPolicyConfig(prevRaw) : null;

      let effectiveConfig = input.config;
      if (
        prevConfig &&
        Array.isArray(input.config.rules) &&
        JSON.stringify(input.config.rules) === JSON.stringify(prevConfig.rules ?? []) &&
        (JSON.stringify(input.config.pagePolicies) !== JSON.stringify(prevConfig.pagePolicies) ||
          JSON.stringify(input.config.dataSourcePolicies) !==
            JSON.stringify(prevConfig.dataSourcePolicies))
      ) {
        effectiveConfig = {
          ...input.config,
          schemaVersion: 3,
          rules: resyncLegacyPoliciesIntoRules(input.config, prevConfig.rules),
        };
      }

      // Preserve live CBI-61 explicit-empty [] markers from current DB row without wiping
      // normalized control.user_role_assignments or control.login_allowlist tables.
      const preservedEmptyMarkers: Record<string, readonly string[]> = {};
      const liveAssignmentsObj = prevRaw?.userRoleAssignments ?? {};
      for (const [key, val] of Object.entries(liveAssignmentsObj)) {
        if (Array.isArray(val) && val.length === 0) {
          Object.defineProperty(preservedEmptyMarkers, key, {
            value: [],
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }

      const storedMeta = normalizePermissionsPolicyConfig({
        ...effectiveConfig,
        revision: epochState.policyRevision,
        updatedAt: epochState.updatedAt,
        updatedBy: input.actorUserId,
        userRoleAssignments: preservedEmptyMarkers,
      });
      const slimBlob = buildSlimPermissionsConfigBlob(storedMeta);

      await tx.query<PermissionsPolicyConfigRow>(
        `INSERT INTO control.permissions_policy_config (
          domain_id, config_json, updated_by, updated_at
        ) VALUES ($1, $2::jsonb, $3, $4::timestamptz)
        ON CONFLICT (domain_id) DO UPDATE SET
          config_json = EXCLUDED.config_json,
          updated_by = EXCLUDED.updated_by,
          updated_at = EXCLUDED.updated_at
        RETURNING domain_id, config_json, updated_by, updated_at;`,
        [domainId, JSON.stringify(slimBlob), input.actorUserId, epochState.updatedAt],
      );

      if (!prevRow) {
        await this.seedNormalizedPermissionsRows(
          tx,
          domainId,
          effectiveConfig,
          input.actorUserId,
          epochState.updatedAt,
        );
      }

      if (input.removedRoleId) {
        await tx.query(
          `DELETE FROM control.user_role_assignments
           WHERE domain_id = $1 AND role_id = $2;`,
          [domainId, input.removedRoleId.trim()],
        );
      }

      const normalized = await this.queryNormalizedPermissionsRows(tx, domainId);
      const hydrated = hydratePermissionsConfigFromNormalizedRows(
        slimBlob,
        normalized.assignments,
        normalized.allowlist,
      );
      return {
        config: hydrated,
        epochState,
      };
    });
  }

  async savePermissionsConfig(
    domainId: string,
    config: PermissionsPolicyConfig,
    actorUserId: string,
    reason?: string,
  ): Promise<{ readonly config: PermissionsPolicyConfig; readonly epochState: SecurityEpochState }> {
    return this.pool.withTransaction(async (tx) => {
      const epochRes = await tx.query<EpochRow>(
        `UPDATE auth.auth_security_epoch
         SET policy_revision = policy_revision + 1,
             triggered_by = $1,
             reason = COALESCE($2, reason),
             updated_at = now()
         WHERE id = 1
         RETURNING global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at;`,
        [actorUserId, reason ?? null],
      );
      const epochRow = epochRes.rows[0];
      if (!epochRow) {
        throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
      }
      const epochState = mapEpochRow(epochRow);
      const prevRes = await tx.query<PermissionsPolicyConfigRow>(
        `SELECT domain_id, config_json, updated_by, updated_at
         FROM control.permissions_policy_config
         WHERE domain_id = $1;`,
        [domainId],
      );
      const prevRow = prevRes.rows[0];
      const prevConfig = prevRow
        ? normalizePermissionsPolicyConfig(parseJsonValue<PermissionsPolicyConfig>(prevRow.config_json))
        : null;
      let effectiveConfig = config;
      if (
        prevConfig &&
        Array.isArray(config.rules) &&
        JSON.stringify(config.rules) === JSON.stringify(prevConfig.rules ?? []) &&
        (JSON.stringify(config.pagePolicies) !== JSON.stringify(prevConfig.pagePolicies) ||
          JSON.stringify(config.dataSourcePolicies) !==
            JSON.stringify(prevConfig.dataSourcePolicies))
      ) {
        effectiveConfig = {
          ...config,
          schemaVersion: 3,
          rules: resyncLegacyPoliciesIntoRules(config, prevConfig.rules),
        };
      }
      const storedConfig = normalizePermissionsPolicyConfig({
        ...effectiveConfig,
        revision: epochState.policyRevision,
        updatedAt: epochState.updatedAt,
        updatedBy: actorUserId,
      });
      const slimBlob = buildSlimPermissionsConfigBlob(storedConfig);
      await tx.query<PermissionsPolicyConfigRow>(
        `INSERT INTO control.permissions_policy_config (
          domain_id, config_json, updated_by, updated_at
        ) VALUES ($1, $2::jsonb, $3, $4::timestamptz)
        ON CONFLICT (domain_id) DO UPDATE SET
          config_json = EXCLUDED.config_json,
          updated_by = EXCLUDED.updated_by,
          updated_at = EXCLUDED.updated_at
        RETURNING domain_id, config_json, updated_by, updated_at;`,
        [domainId, JSON.stringify(slimBlob), actorUserId, epochState.updatedAt],
      );

      const assignmentRows = extractNormalizedUserRoleAssignments(
        domainId,
        storedConfig,
        actorUserId,
        epochState.updatedAt,
      );
      await tx.query(
        'DELETE FROM control.user_role_assignments WHERE domain_id = $1;',
        [domainId],
      );
      for (const assignment of assignmentRows) {
        await tx.query(
          `INSERT INTO control.user_role_assignments (
            domain_id, user_id, role_id, order_index, assigned_by, assigned_at
          ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
          ON CONFLICT (domain_id, user_id, role_id) DO UPDATE SET
            order_index = EXCLUDED.order_index,
            assigned_by = EXCLUDED.assigned_by,
            assigned_at = EXCLUDED.assigned_at;`,
          [
            assignment.domainId,
            assignment.userId,
            assignment.roleId,
            assignment.orderIndex ?? 0,
            assignment.assignedBy,
            assignment.assignedAt,
          ],
        );
      }

      const allowlistRows = extractNormalizedLoginAllowlistEntries(
        domainId,
        storedConfig,
        actorUserId,
        epochState.updatedAt,
      );
      await tx.query(
        'DELETE FROM control.login_allowlist WHERE domain_id = $1;',
        [domainId],
      );
      for (const entry of allowlistRows) {
        await tx.query(
          `INSERT INTO control.login_allowlist (
            domain_id, entry_type, entry_value, created_by, created_at
          ) VALUES ($1, $2, $3, $4, $5::timestamptz)
          ON CONFLICT (domain_id, entry_type, entry_value) DO UPDATE SET
            created_by = EXCLUDED.created_by,
            created_at = EXCLUDED.created_at;`,
          [
            entry.domainId,
            entry.entryType,
            entry.entryValue,
            entry.createdBy,
            entry.createdAt,
          ],
        );
      }

      const hydrated = hydratePermissionsConfigFromNormalizedRows(
        slimBlob,
        assignmentRows,
        allowlistRows,
      );
      return {
        config: hydrated,
        epochState,
      };
    });
  }

  async getUserRoleAssignment(
    domainId: string,
    userId: string,
  ): Promise<UserRoleAssignmentLookupResult> {
    const normalizedDomainId = domainId.trim();
    const normalizedUserId = userId.trim();
    const res = await this.pool.query<UserRoleAssignmentRow>(
      `SELECT domain_id, user_id, role_id, order_index, assigned_by, assigned_at
       FROM control.user_role_assignments
       WHERE domain_id = $1 AND lower(user_id) = lower($2)
       ORDER BY (CASE WHEN user_id = $2 THEN 0 ELSE 1 END) ASC, order_index ASC, role_id ASC;`,
      [normalizedDomainId, normalizedUserId],
    );
    if (res.rows.length > 0) {
      const seenRoles = new Set<string>();
      const roleIds: string[] = [];
      for (const row of res.rows) {
        if (!seenRoles.has(row.role_id)) {
          seenRoles.add(row.role_id);
          roleIds.push(row.role_id);
        }
      }
      return {
        userId: normalizedUserId,
        roleIds,
        hasExplicitAssignment: true,
      };
    }

    const emptyCheck = await this.pool.query<{ readonly has_empty: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM jsonb_each(COALESCE(config_json -> 'userRoleAssignments', '{}'::jsonb)) AS kv(k, v)
         WHERE lower(kv.k) = lower($2)
           AND jsonb_typeof(kv.v) = 'array'
           AND jsonb_array_length(kv.v) = 0
       ) AS has_empty
       FROM control.permissions_policy_config
       WHERE domain_id = $1;`,
      [normalizedDomainId, normalizedUserId],
    );
    return {
      userId: normalizedUserId,
      roleIds: [],
      hasExplicitAssignment: Boolean(emptyCheck.rows[0]?.has_empty),
    };
  }

  async setUserRoleAssignment(
    input: SetUserRoleAssignmentInput,
  ): Promise<SetUserRoleAssignmentResult> {
    const domainId = input.domainId.trim();
    const userId = input.userId.trim();
    const clearLowerList = Array.from(
      new Set(
        [
          userId,
          ...(input.aliasUserIdsToClear ?? []).map((a) => a.trim()).filter((a) => a.length > 0),
        ].map((s) => s.toLowerCase()),
      ),
    );
    const dedupedRoleIds: string[] = [];
    const seenRoles = new Set<string>();
    for (const rawRole of input.roleIds) {
      const trimmed = typeof rawRole === 'string' ? rawRole.trim() : '';
      if (trimmed && !seenRoles.has(trimmed)) {
        seenRoles.add(trimmed);
        dedupedRoleIds.push(trimmed);
      }
    }

    return this.pool.withTransaction(async (tx) => {
      const epochRes = await tx.query<EpochRow>(
        `UPDATE auth.auth_security_epoch
         SET policy_revision = policy_revision + 1,
             triggered_by = $1,
             reason = COALESCE($2, reason),
             updated_at = now()
         WHERE id = 1
         RETURNING global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at;`,
        [input.actorUserId, input.reason ?? null],
      );
      const epochRow = epochRes.rows[0];
      if (!epochRow) {
        throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
      }
      const epochState = mapEpochRow(epochRow);

      const seedConfig = normalizePermissionsPolicyConfig({
        ...(input.initialConfigIfMissing ?? createDefaultPermissionsConfig()),
        revision: epochState.policyRevision,
        updatedAt: epochState.updatedAt,
        updatedBy: input.actorUserId,
      });
      const seedBlob = buildSlimPermissionsConfigBlob(seedConfig);
      const insertedRes = await tx.query<{ readonly domain_id: string }>(
        `INSERT INTO control.permissions_policy_config (
          domain_id, config_json, updated_by, updated_at
        ) VALUES ($1, $2::jsonb, $3, $4::timestamptz)
        ON CONFLICT (domain_id) DO NOTHING
        RETURNING domain_id;`,
        [domainId, JSON.stringify(seedBlob), input.actorUserId, epochState.updatedAt],
      );
      if (insertedRes.rows.length > 0) {
        await this.seedNormalizedPermissionsRows(
          tx,
          domainId,
          seedConfig,
          input.actorUserId,
          epochState.updatedAt,
        );
      }

      await tx.query(
        `DELETE FROM control.user_role_assignments
         WHERE domain_id = $1 AND lower(user_id) = ANY($2::text[]);`,
        [domainId, clearLowerList],
      );

      for (let idx = 0; idx < dedupedRoleIds.length; idx += 1) {
        const roleId = dedupedRoleIds[idx]!;
        await tx.query(
          `INSERT INTO control.user_role_assignments (
            domain_id, user_id, role_id, order_index, assigned_by, assigned_at
          ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
          ON CONFLICT (domain_id, user_id, role_id) DO UPDATE SET
            order_index = EXCLUDED.order_index,
            assigned_by = EXCLUDED.assigned_by,
            assigned_at = EXCLUDED.assigned_at;`,
          [domainId, userId, roleId, idx, input.actorUserId, epochState.updatedAt],
        );
      }

      if (input.guardLastAdmin && input.guardLastAdmin.activeProtectedAdminCount === 0) {
        const inactiveLower = (input.guardLastAdmin.inactiveUserIdsLower ?? []).map((u) =>
          u.toLowerCase(),
        );
        const remainingRes = await tx.query<{ readonly remaining: number | string }>(
          `SELECT COUNT(DISTINCT lower(user_id))::int AS remaining
           FROM control.user_role_assignments
           WHERE domain_id = $1
             AND role_id = $2
             AND NOT (lower(user_id) = ANY($3::text[]));`,
          [domainId, input.guardLastAdmin.adminRoleId, inactiveLower],
        );
        const remaining = Number(remainingRes.rows[0]?.remaining ?? 0);
        if (remaining === 0) {
          throw new LastAdminLockoutError();
        }
      }

      if (dedupedRoleIds.length === 0) {
        await tx.query(
          `UPDATE control.permissions_policy_config
           SET config_json = jsonb_set(
                 config_json,
                 '{userRoleAssignments}',
                 COALESCE(
                   (SELECT jsonb_object_agg(kv.k, kv.v)
                    FROM jsonb_each(COALESCE(config_json -> 'userRoleAssignments', '{}'::jsonb)) AS kv(k, v)
                    WHERE lower(kv.k) <> ALL($2::text[])),
                   '{}'::jsonb
                 ) || jsonb_build_object($3::text, '[]'::jsonb),
                 TRUE
               ),
               updated_by = $4,
               updated_at = $5::timestamptz
           WHERE domain_id = $1;`,
          [domainId, clearLowerList, userId, input.actorUserId, epochState.updatedAt],
        );
      } else {
        await tx.query(
          `UPDATE control.permissions_policy_config
           SET config_json = jsonb_set(
                 config_json,
                 '{userRoleAssignments}',
                 COALESCE(
                   (SELECT jsonb_object_agg(kv.k, kv.v)
                    FROM jsonb_each(COALESCE(config_json -> 'userRoleAssignments', '{}'::jsonb)) AS kv(k, v)
                    WHERE lower(kv.k) <> ALL($2::text[])),
                   '{}'::jsonb
                 ),
                 TRUE
               ),
               updated_by = $3,
               updated_at = $4::timestamptz
           WHERE domain_id = $1;`,
          [domainId, clearLowerList, input.actorUserId, epochState.updatedAt],
        );
      }

      return {
        userId,
        roleIds: dedupedRoleIds,
        epochState,
      };
    });
  }

  async deleteUserRoleAssignment(
    input: DeleteUserRoleAssignmentInput,
  ): Promise<DeleteUserRoleAssignmentResult> {
    const domainId = input.domainId.trim();
    const userId = input.userId.trim();
    const clearLowerList = Array.from(
      new Set(
        [
          userId,
          ...(input.aliasUserIdsToClear ?? []).map((a) => a.trim()).filter((a) => a.length > 0),
        ].map((s) => s.toLowerCase()),
      ),
    );

    return this.pool.withTransaction(async (tx) => {
      const epochRes = await tx.query<EpochRow>(
        `UPDATE auth.auth_security_epoch
         SET policy_revision = policy_revision + 1,
             triggered_by = $1,
             reason = COALESCE($2, reason),
             updated_at = now()
         WHERE id = 1
         RETURNING global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at;`,
        [input.actorUserId, input.reason ?? null],
      );
      const epochRow = epochRes.rows[0];
      if (!epochRow) {
        throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
      }
      const epochState = mapEpochRow(epochRow);

      if (input.initialConfigIfMissing) {
        const seedConfig = normalizePermissionsPolicyConfig({
          ...input.initialConfigIfMissing,
          revision: epochState.policyRevision,
          updatedAt: epochState.updatedAt,
          updatedBy: input.actorUserId,
        });
        const seedBlob = buildSlimPermissionsConfigBlob(seedConfig);
        const insertedRes = await tx.query<{ readonly domain_id: string }>(
          `INSERT INTO control.permissions_policy_config (
            domain_id, config_json, updated_by, updated_at
          ) VALUES ($1, $2::jsonb, $3, $4::timestamptz)
          ON CONFLICT (domain_id) DO NOTHING
          RETURNING domain_id;`,
          [domainId, JSON.stringify(seedBlob), input.actorUserId, epochState.updatedAt],
        );
        if (insertedRes.rows.length > 0) {
          await this.seedNormalizedPermissionsRows(
            tx,
            domainId,
            seedConfig,
            input.actorUserId,
            epochState.updatedAt,
          );
        }
      }

      const delRes = await tx.query<{ readonly user_id: string }>(
        `DELETE FROM control.user_role_assignments
         WHERE domain_id = $1 AND lower(user_id) = ANY($2::text[])
         RETURNING user_id;`,
        [domainId, clearLowerList],
      );

      if (input.guardLastAdmin && input.guardLastAdmin.activeProtectedAdminCount === 0) {
        const inactiveLower = (input.guardLastAdmin.inactiveUserIdsLower ?? []).map((u) =>
          u.toLowerCase(),
        );
        const remainingRes = await tx.query<{ readonly remaining: number | string }>(
          `SELECT COUNT(DISTINCT lower(user_id))::int AS remaining
           FROM control.user_role_assignments
           WHERE domain_id = $1
             AND role_id = $2
             AND NOT (lower(user_id) = ANY($3::text[]));`,
          [domainId, input.guardLastAdmin.adminRoleId, inactiveLower],
        );
        const remaining = Number(remainingRes.rows[0]?.remaining ?? 0);
        if (remaining === 0) {
          throw new LastAdminLockoutError();
        }
      }

      const emptyMarkerRes = await tx.query<{ readonly had_marker: boolean }>(
        `UPDATE control.permissions_policy_config
         SET config_json = jsonb_set(
               config_json,
               '{userRoleAssignments}',
               COALESCE(
                 (SELECT jsonb_object_agg(kv.k, kv.v)
                  FROM jsonb_each(COALESCE(config_json -> 'userRoleAssignments', '{}'::jsonb)) AS kv(k, v)
                  WHERE lower(kv.k) <> ALL($2::text[])),
                 '{}'::jsonb
               ),
               TRUE
             ),
             updated_by = $3,
             updated_at = $4::timestamptz
         WHERE domain_id = $1
           AND EXISTS (
             SELECT 1
             FROM jsonb_each(COALESCE(config_json -> 'userRoleAssignments', '{}'::jsonb)) AS kv(k, v)
             WHERE lower(kv.k) = ANY($2::text[])
           )
         RETURNING TRUE AS had_marker;`,
        [domainId, clearLowerList, input.actorUserId, epochState.updatedAt],
      );

      return {
        userId,
        deleted: delRes.rows.length > 0 || emptyMarkerRes.rows.length > 0,
        epochState,
      };
    });
  }

  async upsertLoginAllowlistEntry(
    input: UpsertLoginAllowlistEntryInput,
  ): Promise<UpsertLoginAllowlistEntryResult> {
    const domainId = input.domainId.trim();
    const entryType = input.entryType;
    const trimmed = input.entryValue.trim();
    const entryValue = entryType === 'email' ? trimmed.toLowerCase() : trimmed;

    return this.pool.withTransaction(async (tx) => {
      const epochRes = await tx.query<EpochRow>(
        `UPDATE auth.auth_security_epoch
         SET policy_revision = policy_revision + 1,
             triggered_by = $1,
             reason = COALESCE($2, reason),
             updated_at = now()
         WHERE id = 1
         RETURNING global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at;`,
        [input.actorUserId, input.reason ?? null],
      );
      const epochRow = epochRes.rows[0];
      if (!epochRow) {
        throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
      }
      const epochState = mapEpochRow(epochRow);

      const seedConfig = normalizePermissionsPolicyConfig({
        ...(input.initialConfigIfMissing ?? createDefaultPermissionsConfig()),
        revision: epochState.policyRevision,
        updatedAt: epochState.updatedAt,
        updatedBy: input.actorUserId,
      });
      const seedBlob = buildSlimPermissionsConfigBlob(seedConfig);
      const insertedRes = await tx.query<{ readonly domain_id: string }>(
        `INSERT INTO control.permissions_policy_config (
          domain_id, config_json, updated_by, updated_at
        ) VALUES ($1, $2::jsonb, $3, $4::timestamptz)
        ON CONFLICT (domain_id) DO NOTHING
        RETURNING domain_id;`,
        [domainId, JSON.stringify(seedBlob), input.actorUserId, epochState.updatedAt],
      );
      if (insertedRes.rows.length > 0) {
        await this.seedNormalizedPermissionsRows(
          tx,
          domainId,
          seedConfig,
          input.actorUserId,
          epochState.updatedAt,
        );
      }

      const upsertRes = await tx.query<LoginAllowlistRow & { readonly created?: boolean }>(
        `INSERT INTO control.login_allowlist (
          domain_id, entry_type, entry_value, created_by, created_at
        ) VALUES ($1, $2, $3, $4, $5::timestamptz)
        ON CONFLICT (domain_id, entry_type, entry_value) DO UPDATE SET
          created_by = EXCLUDED.created_by,
          created_at = EXCLUDED.created_at
        RETURNING domain_id, entry_type, entry_value, created_by, created_at, (xmax = 0) AS created;`,
        [domainId, entryType, entryValue, input.actorUserId, epochState.updatedAt],
      );
      const row = upsertRes.rows[0];
      const entry: LoginAllowlistEntryRecord = row
        ? mapLoginAllowlistRow(row)
        : {
            domainId,
            entryType,
            entryValue,
            createdBy: input.actorUserId,
            createdAt: epochState.updatedAt,
          };

      return {
        entry,
        created: row?.created !== false,
        epochState,
      };
    });
  }

  async deleteLoginAllowlistEntry(
    input: DeleteLoginAllowlistEntryInput,
  ): Promise<DeleteLoginAllowlistEntryResult> {
    const domainId = input.domainId.trim();
    const entryType = input.entryType;
    const trimmed = input.entryValue.trim();
    const entryValue = entryType === 'email' ? trimmed.toLowerCase() : trimmed;

    return this.pool.withTransaction(async (tx) => {
      const epochRes = await tx.query<EpochRow>(
        `UPDATE auth.auth_security_epoch
         SET policy_revision = policy_revision + 1,
             triggered_by = $1,
             reason = COALESCE($2, reason),
             updated_at = now()
         WHERE id = 1
         RETURNING global_epoch, mcp_enabled, kill_switch_active, policy_revision, session_revision, org_revision, triggered_by, reason, updated_at;`,
        [input.actorUserId, input.reason ?? null],
      );
      const epochRow = epochRes.rows[0];
      if (!epochRow) {
        throw new Error('Missing auth.auth_security_epoch row id = 1 (run migrations first)');
      }
      const epochState = mapEpochRow(epochRow);

      if (input.initialConfigIfMissing) {
        const seedConfig = normalizePermissionsPolicyConfig({
          ...input.initialConfigIfMissing,
          revision: epochState.policyRevision,
          updatedAt: epochState.updatedAt,
          updatedBy: input.actorUserId,
        });
        const seedBlob = buildSlimPermissionsConfigBlob(seedConfig);
        const insertedRes = await tx.query<{ readonly domain_id: string }>(
          `INSERT INTO control.permissions_policy_config (
            domain_id, config_json, updated_by, updated_at
          ) VALUES ($1, $2::jsonb, $3, $4::timestamptz)
          ON CONFLICT (domain_id) DO NOTHING
          RETURNING domain_id;`,
          [domainId, JSON.stringify(seedBlob), input.actorUserId, epochState.updatedAt],
        );
        if (insertedRes.rows.length > 0) {
          await this.seedNormalizedPermissionsRows(
            tx,
            domainId,
            seedConfig,
            input.actorUserId,
            epochState.updatedAt,
          );
        }
      }

      const delRes = await tx.query<{ readonly entry_value: string }>(
        `DELETE FROM control.login_allowlist
         WHERE domain_id = $1 AND entry_type = $2 AND entry_value = $3
         RETURNING entry_value;`,
        [domainId, entryType, entryValue],
      );

      return {
        entryType,
        entryValue,
        deleted: delRes.rows.length > 0,
        epochState,
      };
    });
  }

  private async seedNormalizedPermissionsRows(
    tx: PgSqlExecutor,
    domainId: string,
    seedConfig: PermissionsPolicyConfig,
    actorUserId: string,
    updatedAt: string,
  ): Promise<void> {
    const assignmentRows = extractNormalizedUserRoleAssignments(
      domainId,
      seedConfig,
      actorUserId,
      updatedAt,
    );
    for (const assignment of assignmentRows) {
      await tx.query(
        `INSERT INTO control.user_role_assignments (
          domain_id, user_id, role_id, order_index, assigned_by, assigned_at
        ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
        ON CONFLICT (domain_id, user_id, role_id) DO NOTHING;`,
        [
          assignment.domainId,
          assignment.userId,
          assignment.roleId,
          assignment.orderIndex,
          assignment.assignedBy,
          assignment.assignedAt,
        ],
      );
    }

    const allowlistRows = extractNormalizedLoginAllowlistEntries(
      domainId,
      seedConfig,
      actorUserId,
      updatedAt,
    );
    for (const entry of allowlistRows) {
      await tx.query(
        `INSERT INTO control.login_allowlist (
          domain_id, entry_type, entry_value, created_by, created_at
        ) VALUES ($1, $2, $3, $4, $5::timestamptz)
        ON CONFLICT (domain_id, entry_type, entry_value) DO NOTHING;`,
        [
          entry.domainId,
          entry.entryType,
          entry.entryValue,
          entry.createdBy,
          entry.createdAt,
        ],
      );
    }
  }

  async getReleasePointer(domainId: string): Promise<ControlReleasePointerRecord | null> {
    const res = await this.pool.query<ReleasePointerRow>(
      `SELECT domain_id, active_version, previous_version, manifest_path, switched_by, switched_at,
              manifest_sha256, storage_backend, storage_bucket, storage_prefix,
              is_synthetic, source_mode, pointer_revision, batch_id
       FROM control.data_release_pointer
       WHERE domain_id = $1;`,
      [domainId],
    );
    return res.rows[0] ? mapReleasePointerRow(res.rows[0]) : null;
  }

  async upsertReleasePointer(pointer: ControlReleasePointerRecord): Promise<void> {
    const hasExtendedFields =
      pointer.manifestSha256 !== undefined ||
      pointer.storageBackend !== undefined ||
      pointer.storageBucket !== undefined ||
      pointer.storagePrefix !== undefined ||
      pointer.isSynthetic !== undefined ||
      pointer.sourceMode !== undefined ||
      pointer.pointerRevision !== undefined ||
      pointer.batchId !== undefined;

    await this.pool.query(
      `INSERT INTO control.data_release_pointer (
        domain_id, active_version, previous_version, manifest_path, switched_by, switched_at,
        manifest_sha256, storage_backend, storage_bucket, storage_prefix,
        is_synthetic, source_mode, pointer_revision, batch_id
      ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7, $8, $9, $10, $11, $12, $13, $14)
      ON CONFLICT (domain_id) DO UPDATE SET
        active_version = EXCLUDED.active_version,
        previous_version = EXCLUDED.previous_version,
        manifest_path = EXCLUDED.manifest_path,
        switched_by = EXCLUDED.switched_by,
        switched_at = EXCLUDED.switched_at,
        manifest_sha256 = EXCLUDED.manifest_sha256,
        storage_backend = EXCLUDED.storage_backend,
        storage_bucket = EXCLUDED.storage_bucket,
        storage_prefix = EXCLUDED.storage_prefix,
        is_synthetic = EXCLUDED.is_synthetic,
        source_mode = EXCLUDED.source_mode,
        pointer_revision = EXCLUDED.pointer_revision,
        batch_id = EXCLUDED.batch_id;`,
      [
        pointer.domainId,
        pointer.activeVersion,
        pointer.previousVersion,
        pointer.manifestPath,
        pointer.switchedBy,
        pointer.switchedAt,
        pointer.manifestSha256 ?? null,
        pointer.storageBackend ?? 'local',
        pointer.storageBucket ?? null,
        pointer.storagePrefix ?? '',
        pointer.isSynthetic ?? true,
        pointer.sourceMode ?? 'local-synthetic',
        hasExtendedFields ? (pointer.pointerRevision ?? 1) : 0,
        pointer.batchId ?? null,
      ],
    );
  }

  async registerLakeReleaseVersion(record: LakeReleaseVersionRecord): Promise<void> {
    const res = await this.pool.query<{ readonly domain_id: string }>(
      `INSERT INTO control.lake_release_version (
        domain_id, data_version, manifest_path, manifest_sha256, artifact_count, total_byte_size,
        storage_backend, storage_bucket, storage_prefix, is_synthetic, source_mode,
        manifest_json, published_by, published_at, verified_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14::timestamptz, $15::timestamptz)
      ON CONFLICT (domain_id, data_version) DO NOTHING
      RETURNING domain_id;`,
      [
        record.domainId,
        record.dataVersion,
        record.manifestPath,
        record.manifestSha256,
        record.artifactCount,
        record.totalByteSize,
        record.storageBackend,
        record.storageBucket,
        record.storagePrefix,
        record.isSynthetic,
        record.sourceMode,
        JSON.stringify(record.manifestJson),
        record.publishedBy,
        record.publishedAt,
        record.verifiedAt,
      ],
    );
    if (res.rows.length === 0) {
      throw new ImmutableVersionConflictError(record.domainId, record.dataVersion);
    }
  }

  async getLakeReleaseVersion(
    domainId: string,
    dataVersion: string,
  ): Promise<LakeReleaseVersionRecord | null> {
    const res = await this.pool.query<LakeReleaseVersionRow>(
      `SELECT domain_id, data_version, manifest_path, manifest_sha256, artifact_count, total_byte_size,
              storage_backend, storage_bucket, storage_prefix, is_synthetic, source_mode,
              manifest_json, published_by, published_at, verified_at
       FROM control.lake_release_version
       WHERE domain_id = $1 AND data_version = $2;`,
      [domainId, dataVersion],
    );
    return res.rows[0] ? mapLakeReleaseVersionRow(res.rows[0]) : null;
  }

  async listLakeReleaseVersions(
    domainId: string,
    limit?: number,
  ): Promise<readonly LakeReleaseVersionRecord[]> {
    const params: unknown[] = [domainId];
    const normalizedLimit = normalizeQueryLimit(limit);
    let limitSql = '';
    if (normalizedLimit !== undefined) {
      params.push(normalizedLimit);
      limitSql = `LIMIT $${params.length}`;
    }

    const res = await this.pool.query<LakeReleaseVersionRow>(
      `SELECT domain_id, data_version, manifest_path, manifest_sha256, artifact_count, total_byte_size,
              storage_backend, storage_bucket, storage_prefix, is_synthetic, source_mode,
              manifest_json, published_by, published_at, verified_at
       FROM control.lake_release_version
       WHERE domain_id = $1
       ORDER BY published_at DESC, data_version DESC
       ${limitSql};`,
      params,
    );
    return res.rows.map(mapLakeReleaseVersionRow);
  }

  async promoteReleasePointer(
    input: PromoteReleasePointerInput,
  ): Promise<ControlReleasePointerRecord> {
    return this.pool.withTransaction(async (tx) => {
      const currentRes = await tx.query<ReleasePointerRow>(
        `SELECT domain_id, active_version, previous_version, manifest_path, switched_by, switched_at,
                manifest_sha256, storage_backend, storage_bucket, storage_prefix,
                is_synthetic, source_mode, pointer_revision, batch_id
         FROM control.data_release_pointer
         WHERE domain_id = $1
         FOR UPDATE;`,
        [input.domainId],
      );
      const current = currentRes.rows[0] ?? null;
      const currentRevision = current ? toNumber(current.pointer_revision ?? 0) : 0;
      if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
        throw new ReleasePointerConflictError(
          `Release pointer revision conflict for ${input.domainId}: expected ${input.expectedRevision}, got ${currentRevision}`,
        );
      }

      const registeredRes = await tx.query<LakeReleaseVersionRow>(
        `SELECT domain_id, data_version, manifest_path, manifest_sha256, artifact_count, total_byte_size,
                storage_backend, storage_bucket, storage_prefix, is_synthetic, source_mode,
                manifest_json, published_by, published_at, verified_at
         FROM control.lake_release_version
         WHERE domain_id = $1 AND data_version = $2;`,
        [input.domainId, input.targetVersion],
      );
      const registered = registeredRes.rows[0] ?? null;

      const previousVersion = current
        ? current.active_version === input.targetVersion
          ? current.previous_version
          : current.active_version
        : null;
      const nextRevision = current ? currentRevision + 1 : 1;
      const manifestSha256 =
        input.manifestSha256 !== undefined
          ? input.manifestSha256
          : (registered?.manifest_sha256 ?? null);
      const storageBackend =
        input.storageBackend ??
        registered?.storage_backend ??
        current?.storage_backend ??
        'local';
      const storageBucket =
        input.storageBucket !== undefined
          ? input.storageBucket
          : (registered?.storage_bucket ?? current?.storage_bucket ?? null);
      const storagePrefix =
        input.storagePrefix ?? registered?.storage_prefix ?? current?.storage_prefix ?? '';
      const isSynthetic =
        input.isSynthetic ?? registered?.is_synthetic ?? current?.is_synthetic ?? true;
      const sourceMode =
        input.sourceMode ??
        registered?.source_mode ??
        current?.source_mode ??
        'local-synthetic';
      const batchId = input.batchId !== undefined ? input.batchId : null;

      const upsertedRes = await tx.query<ReleasePointerRow>(
        `INSERT INTO control.data_release_pointer (
          domain_id, active_version, previous_version, manifest_path, switched_by, switched_at,
          manifest_sha256, storage_backend, storage_bucket, storage_prefix,
          is_synthetic, source_mode, pointer_revision, batch_id
        ) VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8, $9, $10, $11, $12, $13)
        ON CONFLICT (domain_id) DO UPDATE SET
          active_version = EXCLUDED.active_version,
          previous_version = EXCLUDED.previous_version,
          manifest_path = EXCLUDED.manifest_path,
          switched_by = EXCLUDED.switched_by,
          switched_at = EXCLUDED.switched_at,
          manifest_sha256 = EXCLUDED.manifest_sha256,
          storage_backend = EXCLUDED.storage_backend,
          storage_bucket = EXCLUDED.storage_bucket,
          storage_prefix = EXCLUDED.storage_prefix,
          is_synthetic = EXCLUDED.is_synthetic,
          source_mode = EXCLUDED.source_mode,
          pointer_revision = EXCLUDED.pointer_revision,
          batch_id = EXCLUDED.batch_id
        RETURNING domain_id, active_version, previous_version, manifest_path, switched_by, switched_at,
                  manifest_sha256, storage_backend, storage_bucket, storage_prefix,
                  is_synthetic, source_mode, pointer_revision, batch_id;`,
        [
          input.domainId,
          input.targetVersion,
          previousVersion,
          input.manifestPath,
          input.switchedBy,
          manifestSha256,
          storageBackend,
          storageBucket,
          storagePrefix,
          isSynthetic,
          sourceMode,
          nextRevision,
          batchId,
        ],
      );
      const updated = upsertedRes.rows[0];
      if (!updated) {
        throw new Error('Failed to promote control.data_release_pointer');
      }

      await tx.query(
        `INSERT INTO control.data_release_pointer_history (
          domain_id, action, from_version, to_version, manifest_path, manifest_sha256,
          pointer_revision, switched_by, reason, switched_at
        ) VALUES ($1, 'PROMOTE', $2, $3, $4, $5, $6, $7, $8, $9::timestamptz);`,
        [
          input.domainId,
          current?.active_version ?? null,
          input.targetVersion,
          input.manifestPath,
          manifestSha256,
          nextRevision,
          input.switchedBy,
          input.reason ?? '',
          toIsoString(updated.switched_at),
        ],
      );

      return mapReleasePointerRow(updated);
    });
  }

  async rollbackReleasePointer(
    input: RollbackReleasePointerInput,
  ): Promise<ControlReleasePointerRecord> {
    return this.pool.withTransaction(async (tx) => {
      const currentRes = await tx.query<ReleasePointerRow>(
        `SELECT domain_id, active_version, previous_version, manifest_path, switched_by, switched_at,
                manifest_sha256, storage_backend, storage_bucket, storage_prefix,
                is_synthetic, source_mode, pointer_revision, batch_id
         FROM control.data_release_pointer
         WHERE domain_id = $1
         FOR UPDATE;`,
        [input.domainId],
      );
      const current = currentRes.rows[0];
      if (!current) {
        throw new Error(`No release pointer found for domain: ${input.domainId}`);
      }

      const currentRevision = toNumber(current.pointer_revision ?? 0);
      if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
        throw new ReleasePointerConflictError(
          `Release pointer revision conflict for ${input.domainId}: expected ${input.expectedRevision}, got ${currentRevision}`,
        );
      }

      const targetVersion = input.targetVersion?.trim() || current.previous_version;
      if (!targetVersion) {
        throw new Error(`No rollback target version available for domain: ${input.domainId}`);
      }

      const registeredRes = await tx.query<LakeReleaseVersionRow>(
        `SELECT domain_id, data_version, manifest_path, manifest_sha256, artifact_count, total_byte_size,
                storage_backend, storage_bucket, storage_prefix, is_synthetic, source_mode,
                manifest_json, published_by, published_at, verified_at
         FROM control.lake_release_version
         WHERE domain_id = $1 AND data_version = $2;`,
        [input.domainId, targetVersion],
      );
      const registered = registeredRes.rows[0] ?? null;
      if (input.requireRegisteredVersion && !registered) {
        throw new Error(
          `Rollback target version ${targetVersion} is not registered for domain: ${input.domainId}`,
        );
      }

      const nextRevision = currentRevision + 1;
      const manifestPath =
        registered?.manifest_path ?? `lake/v=${targetVersion}/release-manifest.json`;
      const manifestSha256 = registered?.manifest_sha256 ?? input.manifestSha256 ?? null;
      const storageBackend =
        registered?.storage_backend ?? current.storage_backend ?? 'local';
      const storageBucket =
        registered !== null ? registered.storage_bucket : (current.storage_bucket ?? null);
      const storagePrefix = registered?.storage_prefix ?? current.storage_prefix ?? '';
      const isSynthetic = registered?.is_synthetic ?? current.is_synthetic ?? true;
      const sourceMode =
        registered?.source_mode ?? current.source_mode ?? 'local-synthetic';

      const updatedRes = await tx.query<ReleasePointerRow>(
        `UPDATE control.data_release_pointer
         SET active_version = $2,
             previous_version = $3,
             manifest_path = $4,
             switched_by = $5,
             switched_at = now(),
             manifest_sha256 = $6,
             storage_backend = $7,
             storage_bucket = $8,
             storage_prefix = $9,
             is_synthetic = $10,
             source_mode = $11,
             pointer_revision = $12,
             batch_id = NULL
         WHERE domain_id = $1
         RETURNING domain_id, active_version, previous_version, manifest_path, switched_by, switched_at,
                   manifest_sha256, storage_backend, storage_bucket, storage_prefix,
                   is_synthetic, source_mode, pointer_revision, batch_id;`,
        [
          input.domainId,
          targetVersion,
          current.active_version,
          manifestPath,
          input.switchedBy,
          manifestSha256,
          storageBackend,
          storageBucket,
          storagePrefix,
          isSynthetic,
          sourceMode,
          nextRevision,
        ],
      );
      const updated = updatedRes.rows[0];
      if (!updated) {
        throw new Error('Failed to rollback control.data_release_pointer');
      }

      await tx.query(
        `INSERT INTO control.data_release_pointer_history (
          domain_id, action, from_version, to_version, manifest_path, manifest_sha256,
          pointer_revision, switched_by, reason, switched_at
        ) VALUES ($1, 'ROLLBACK', $2, $3, $4, $5, $6, $7, $8, $9::timestamptz);`,
        [
          input.domainId,
          current.active_version,
          targetVersion,
          manifestPath,
          manifestSha256,
          nextRevision,
          input.switchedBy,
          input.reason ?? '',
          toIsoString(updated.switched_at),
        ],
      );

      return mapReleasePointerRow(updated);
    });
  }

  async listReleasePointerHistory(
    domainId: string,
    limit?: number,
  ): Promise<readonly ReleasePointerHistoryRecord[]> {
    const params: unknown[] = [domainId];
    const normalizedLimit = normalizeQueryLimit(limit);
    let limitSql = '';
    if (normalizedLimit !== undefined) {
      params.push(normalizedLimit);
      limitSql = `LIMIT $${params.length}`;
    }

    const res = await this.pool.query<ReleasePointerHistoryRow>(
      `SELECT history_id, domain_id, action, from_version, to_version, manifest_path, manifest_sha256,
              pointer_revision, switched_by, reason, switched_at
       FROM control.data_release_pointer_history
       WHERE domain_id = $1
       ORDER BY switched_at DESC, history_id DESC
       ${limitSql};`,
      params,
    );
    return res.rows.map(mapReleasePointerHistoryRow);
  }

  async upsertFieldBinding(binding: EtlFieldBindingRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO control.etl_field_binding (
        domain_id, source_app_token, source_table_id, field_id, field_key,
        canonical_column, field_type, etl_contract, display_name, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz)
      ON CONFLICT (domain_id, source_app_token, source_table_id, field_id) DO UPDATE SET
        field_key = EXCLUDED.field_key,
        canonical_column = EXCLUDED.canonical_column,
        field_type = EXCLUDED.field_type,
        etl_contract = EXCLUDED.etl_contract,
        display_name = EXCLUDED.display_name,
        updated_at = EXCLUDED.updated_at;`,
      [
        binding.domainId,
        binding.sourceAppToken,
        binding.sourceTableId,
        binding.fieldId,
        binding.fieldKey,
        binding.canonicalColumn,
        binding.fieldType,
        binding.etlContract,
        binding.displayName,
        binding.updatedAt,
      ],
    );
  }

  async listFieldBindings(domainId?: string): Promise<readonly EtlFieldBindingRecord[]> {
    const res =
      domainId !== undefined
        ? await this.pool.query<FieldBindingRow>(
            `SELECT domain_id, source_app_token, source_table_id, field_id, field_key,
                    canonical_column, field_type, etl_contract, display_name, updated_at
             FROM control.etl_field_binding
             WHERE domain_id = $1
             ORDER BY domain_id ASC, source_app_token ASC, source_table_id ASC, field_id ASC;`,
            [domainId],
          )
        : await this.pool.query<FieldBindingRow>(
            `SELECT domain_id, source_app_token, source_table_id, field_id, field_key,
                    canonical_column, field_type, etl_contract, display_name, updated_at
             FROM control.etl_field_binding
             ORDER BY domain_id ASC, source_app_token ASC, source_table_id ASC, field_id ASC;`,
          );
    return res.rows.map(mapFieldBindingRow);
  }

  async upsertBatchAudit(audit: EtlBatchAuditRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO control.etl_batch_audit (
        batch_id, domain_id, status, gate_summary, row_counts, started_at, completed_at
      ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::timestamptz, $7::timestamptz)
      ON CONFLICT (batch_id) DO UPDATE SET
        domain_id = EXCLUDED.domain_id,
        status = EXCLUDED.status,
        gate_summary = EXCLUDED.gate_summary,
        row_counts = EXCLUDED.row_counts,
        started_at = EXCLUDED.started_at,
        completed_at = EXCLUDED.completed_at;`,
      [
        audit.batchId,
        audit.domainId,
        audit.status,
        JSON.stringify(audit.gateSummary),
        JSON.stringify(audit.rowCounts),
        audit.startedAt,
        audit.completedAt,
      ],
    );
  }

  async listBatchAudits(
    domainId?: string,
    limit?: number,
  ): Promise<readonly EtlBatchAuditRecord[]> {
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (domainId !== undefined) {
      params.push(domainId);
      clauses.push(`domain_id = $${params.length}`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const normalizedLimit = normalizeQueryLimit(limit);
    let limitSql = '';
    if (normalizedLimit !== undefined) {
      params.push(normalizedLimit);
      limitSql = `LIMIT $${params.length}`;
    }

    const res = await this.pool.query<BatchAuditRow>(
      `SELECT batch_id, domain_id, status, gate_summary, row_counts, started_at, completed_at
       FROM control.etl_batch_audit
       ${whereSql}
       ORDER BY started_at DESC, batch_id DESC
       ${limitSql};`,
      params,
    );
    return res.rows.map(mapBatchAuditRow);
  }

  async upsertDailyReport(report: DailyReportArchiveRecord): Promise<DailyReportArchiveRecord> {
    const res = await this.pool.query<DailyReportRow>(
      `INSERT INTO control.daily_report_archive (
        domain_id, report_date, dept_id, report_type, data_cutoff_date,
        is_fallback_yesterday, metrics_json, rendered_zh, rendered_en, created_at
      ) VALUES ($1, $2::date, $3, $4, $5::date, $6, $7::jsonb, $8, $9, $10::timestamptz)
      ON CONFLICT (domain_id, report_date, dept_id, report_type) DO UPDATE SET
        data_cutoff_date = EXCLUDED.data_cutoff_date,
        is_fallback_yesterday = EXCLUDED.is_fallback_yesterday,
        metrics_json = EXCLUDED.metrics_json,
        rendered_zh = EXCLUDED.rendered_zh,
        rendered_en = EXCLUDED.rendered_en
      RETURNING report_id, domain_id, report_date, dept_id, report_type, data_cutoff_date,
                is_fallback_yesterday, metrics_json, rendered_zh, rendered_en, created_at;`,
      [
        report.domainId,
        report.reportDate,
        report.deptId,
        report.reportType,
        report.dataCutoffDate,
        report.isFallbackYesterday,
        JSON.stringify(report.metrics),
        report.renderedZh,
        report.renderedEn,
        report.createdAt,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Failed to upsert control.daily_report_archive');
    }
    return mapDailyReportRow(row);
  }

  async listDailyReports(
    filter: DailyReportFilter = {},
  ): Promise<readonly DailyReportArchiveRecord[]> {
    const params: unknown[] = [];
    const clauses: string[] = [];

    if (filter.domainId !== undefined) {
      params.push(filter.domainId);
      clauses.push(`domain_id = $${params.length}`);
    }
    if (filter.reportDate !== undefined) {
      params.push(filter.reportDate);
      clauses.push(`report_date = $${params.length}::date`);
    }
    if (filter.deptId !== undefined) {
      params.push(filter.deptId);
      clauses.push(`dept_id = $${params.length}`);
    }
    if (filter.reportType !== undefined) {
      params.push(filter.reportType);
      clauses.push(`report_type = $${params.length}`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const normalizedLimit = normalizeQueryLimit(filter.limit);
    let limitSql = '';
    if (normalizedLimit !== undefined) {
      params.push(normalizedLimit);
      limitSql = `LIMIT $${params.length}`;
    }

    const res = await this.pool.query<DailyReportRow>(
      `SELECT report_id, domain_id, report_date, dept_id, report_type, data_cutoff_date,
              is_fallback_yesterday, metrics_json, rendered_zh, rendered_en, created_at
       FROM control.daily_report_archive
       ${whereSql}
       ORDER BY report_date DESC, report_id DESC
       ${limitSql};`,
      params,
    );
    return res.rows.map(mapDailyReportRow);
  }

  async appendAuditLog(entry: NewPermAuditLogEntry): Promise<PermAuditLogRecord> {
    return insertAuditLogRow(this.pool, entry);
  }

  async listAuditLogs(filter: AuditLogFilter = {}): Promise<readonly PermAuditLogRecord[]> {
    const params: unknown[] = [];
    const clauses: string[] = [];

    if (filter.actorUserId !== undefined) {
      params.push(filter.actorUserId);
      clauses.push(`actor_user_id = $${params.length}`);
    }
    if (filter.targetUserId !== undefined) {
      params.push(filter.targetUserId);
      clauses.push(`target_user_id = $${params.length}`);
    }
    if (filter.eventAction !== undefined) {
      params.push(filter.eventAction);
      clauses.push(`event_action = $${params.length}`);
    }
    if (filter.channel !== undefined) {
      params.push(filter.channel);
      clauses.push(`channel = $${params.length}`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const normalizedLimit = normalizeQueryLimit(filter.limit);
    let limitSql = '';
    if (normalizedLimit !== undefined) {
      params.push(normalizedLimit);
      limitSql = `LIMIT $${params.length}`;
    }

    const res = await this.pool.query<AuditLogRow>(
      `SELECT audit_id, occurred_at, actor_user_id, target_user_id, event_action, channel,
              resource_kind, perm_hash, decision, detail_json
       FROM auth.auth_perm_audit_log
       ${whereSql}
       ORDER BY audit_id DESC
       ${limitSql};`,
      params,
    );
    return res.rows.map(mapAuditLogRow);
  }

  async listSavedViews(
    userId: string,
    scope?: string,
    domainId?: string,
  ): Promise<readonly SavedViewRecord[]> {
    const filterDomainId =
      domainId !== undefined ? normalizePgSavedViewDomainId(domainId) : undefined;
    let res;
    if (filterDomainId !== undefined && scope !== undefined) {
      res = await this.pool.query<SavedViewRow>(
        `SELECT id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
         FROM control.saved_views
         WHERE domain_id = $1 AND user_id = $2 AND scope = $3
         ORDER BY order_index ASC, created_at ASC, id ASC;`,
        [filterDomainId, userId, scope],
      );
    } else if (filterDomainId !== undefined) {
      res = await this.pool.query<SavedViewRow>(
        `SELECT id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
         FROM control.saved_views
         WHERE domain_id = $1 AND user_id = $2
         ORDER BY order_index ASC, created_at ASC, id ASC;`,
        [filterDomainId, userId],
      );
    } else if (scope !== undefined) {
      res = await this.pool.query<SavedViewRow>(
        `SELECT id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
         FROM control.saved_views
         WHERE user_id = $1 AND scope = $2
         ORDER BY order_index ASC, created_at ASC, id ASC;`,
        [userId, scope],
      );
    } else {
      res = await this.pool.query<SavedViewRow>(
        `SELECT id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
         FROM control.saved_views
         WHERE user_id = $1
         ORDER BY order_index ASC, created_at ASC, id ASC;`,
        [userId],
      );
    }
    return res.rows.map(mapSavedViewRow);
  }

  async getSavedView(id: string, domainId?: string): Promise<SavedViewRecord | null> {
    const filterDomainId =
      domainId !== undefined ? normalizePgSavedViewDomainId(domainId) : undefined;
    const res =
      filterDomainId !== undefined
        ? await this.pool.query<SavedViewRow>(
            `SELECT id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
             FROM control.saved_views
             WHERE id = $1 AND domain_id = $2
             LIMIT 1;`,
            [id, filterDomainId],
          )
        : await this.pool.query<SavedViewRow>(
            `SELECT id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
             FROM control.saved_views
             WHERE id = $1
             ORDER BY (CASE WHEN domain_id = 'default' THEN 0 ELSE 1 END), domain_id ASC
             LIMIT 1;`,
            [id],
          );
    const row = res.rows[0];
    return row ? mapSavedViewRow(row) : null;
  }

  async upsertSavedView(input: UpsertSavedViewInput): Promise<SavedViewRecord> {
    const id = input.id.trim();
    const userId = input.userId.trim();
    const scope = input.scope.trim();
    const name = input.name.trim();
    const domainId = normalizePgSavedViewDomainId(input.domainId);
    if (!id || !userId || !scope || !name) {
      throw new Error('upsertSavedView requires non-empty id, userId, scope, and name');
    }
    if (input.orderIndex !== undefined && (!Number.isInteger(input.orderIndex) || input.orderIndex < 0)) {
      throw new Error('upsertSavedView orderIndex must be a non-negative integer');
    }

    return this.pool.withTransaction(async (tx) => {
      const existingRes = await tx.query<SavedViewRow>(
        `SELECT id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
         FROM control.saved_views
         WHERE domain_id = $1 AND id = $2
         FOR UPDATE;`,
        [domainId, id],
      );
      const existing = existingRes.rows[0] ?? null;
      if (existing && existing.user_id !== userId) {
        throw new SavedViewOwnershipError();
      }

      let orderIndex: number;
      if (input.orderIndex !== undefined) {
        orderIndex = input.orderIndex;
      } else if (existing && existing.scope === scope) {
        orderIndex = Number(existing.order_index);
      } else {
        const maxRes = await tx.query<{ readonly next_order: number | string }>(
          `SELECT COALESCE(MAX(order_index), -1) + 1 AS next_order
           FROM control.saved_views
           WHERE domain_id = $1 AND user_id = $2 AND scope = $3 AND id <> $4;`,
          [domainId, userId, scope, id],
        );
        orderIndex = Number(maxRes.rows[0]?.next_order ?? 0);
      }

      const now = new Date().toISOString();
      const createdAt = existing ? toIsoString(existing.created_at) : now;
      const upsertRes = await tx.query<SavedViewRow>(
        `INSERT INTO control.saved_views (
          id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::timestamptz, $9::timestamptz)
        ON CONFLICT (domain_id, id) DO UPDATE SET
          scope = EXCLUDED.scope,
          name = EXCLUDED.name,
          config_json = EXCLUDED.config_json,
          order_index = EXCLUDED.order_index,
          updated_at = EXCLUDED.updated_at
        WHERE control.saved_views.user_id = EXCLUDED.user_id
        RETURNING id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at;`,
        [id, domainId, userId, scope, name, JSON.stringify(input.config), orderIndex, createdAt, now],
      );
      const row = upsertRes.rows[0];
      if (!row) {
        throw new SavedViewOwnershipError();
      }
      return mapSavedViewRow(row);
    });
  }

  async deleteSavedView(
    userId: string,
    id: string,
    domainId?: string,
  ): Promise<DeleteSavedViewResult> {
    const filterDomainId =
      domainId !== undefined ? normalizePgSavedViewDomainId(domainId) : undefined;
    return this.pool.withTransaction(async (tx) => {
      const existingRes =
        filterDomainId !== undefined
          ? await tx.query<{
              readonly id: string;
              readonly domain_id?: string | null;
              readonly user_id: string;
            }>(
              `SELECT id, domain_id, user_id
               FROM control.saved_views
               WHERE domain_id = $1 AND id = $2
               FOR UPDATE;`,
              [filterDomainId, id],
            )
          : await tx.query<{
              readonly id: string;
              readonly domain_id?: string | null;
              readonly user_id: string;
            }>(
              `SELECT id, domain_id, user_id
               FROM control.saved_views
               WHERE id = $1
               ORDER BY (CASE WHEN domain_id = 'default' THEN 0 ELSE 1 END), domain_id ASC
               LIMIT 1
               FOR UPDATE;`,
              [id],
            );
      const existing = existingRes.rows[0];
      if (!existing) {
        return { deleted: false, reason: 'not_found' };
      }
      if (existing.user_id !== userId) {
        return { deleted: false, reason: 'forbidden' };
      }
      const targetDomainId = normalizePgSavedViewDomainId(existing.domain_id);
      await tx.query(
        `DELETE FROM control.saved_views
         WHERE domain_id = $1 AND id = $2 AND user_id = $3;`,
        [targetDomainId, id, userId],
      );
      return { deleted: true };
    });
  }

  async reorderSavedViews(
    userId: string,
    scope: string,
    orderedIds: readonly string[],
    domainId?: string,
  ): Promise<readonly SavedViewRecord[]> {
    const normalizedScope = scope.trim();
    if (!normalizedScope) {
      throw new Error('reorderSavedViews requires a non-empty scope');
    }
    const filterDomainId =
      domainId !== undefined ? normalizePgSavedViewDomainId(domainId) : undefined;

    const seen = new Set<string>();
    const normalizedIds: string[] = [];
    for (const rawId of orderedIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id) {
        throw new Error('reorderSavedViews orderedIds must contain non-empty strings');
      }
      if (seen.has(id)) {
        throw new Error(`reorderSavedViews contains duplicate id: ${id}`);
      }
      seen.add(id);
      normalizedIds.push(id);
    }

    return this.pool.withTransaction(async (tx) => {
      if (normalizedIds.length > 0) {
        const lookupRes =
          filterDomainId !== undefined
            ? await tx.query<{
                readonly id: string;
                readonly domain_id?: string | null;
                readonly user_id: string;
                readonly scope: string;
              }>(
                `SELECT id, domain_id, user_id, scope
                 FROM control.saved_views
                 WHERE domain_id = $1 AND id = ANY($2::text[])
                 FOR UPDATE;`,
                [filterDomainId, normalizedIds],
              )
            : await tx.query<{
                readonly id: string;
                readonly domain_id?: string | null;
                readonly user_id: string;
                readonly scope: string;
              }>(
                `SELECT id, domain_id, user_id, scope
                 FROM control.saved_views
                 WHERE id = ANY($1::text[])
                 FOR UPDATE;`,
                [normalizedIds],
              );
        const byId = new Map(lookupRes.rows.map((row) => [row.id, row]));
        for (const id of normalizedIds) {
          const found = byId.get(id);
          if (!found) {
            throw new SavedViewNotFoundError(
              filterDomainId !== undefined
                ? `Saved view not found in domain "${filterDomainId}": ${id}`
                : `Saved view not found: ${id}`,
            );
          }
          if (found.user_id !== userId) {
            throw new SavedViewOwnershipError();
          }
          if (found.scope !== normalizedScope) {
            throw new SavedViewNotFoundError(
              `Saved view not found in scope "${normalizedScope}": ${id}`,
            );
          }
        }
      }

      const scopeRes =
        filterDomainId !== undefined
          ? await tx.query<SavedViewRow>(
              `SELECT id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
               FROM control.saved_views
               WHERE domain_id = $1 AND user_id = $2 AND scope = $3
               ORDER BY order_index ASC, created_at ASC, id ASC
               FOR UPDATE;`,
              [filterDomainId, userId, normalizedScope],
            )
          : await tx.query<SavedViewRow>(
              `SELECT id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
               FROM control.saved_views
               WHERE user_id = $1 AND scope = $2
               ORDER BY order_index ASC, created_at ASC, id ASC
               FOR UPDATE;`,
              [userId, normalizedScope],
            );
      const existingById = new Map(scopeRes.rows.map((row) => [row.id, row]));
      const remainingIds = scopeRes.rows.map((row) => row.id).filter((id) => !seen.has(id));
      const finalOrder = [...normalizedIds, ...remainingIds];
      const now = new Date().toISOString();

      for (let idx = 0; idx < finalOrder.length; idx += 1) {
        const id = finalOrder[idx]!;
        const current = existingById.get(id);
        if (current && Number(current.order_index) !== idx) {
          const rowDomainId = filterDomainId ?? normalizePgSavedViewDomainId(current.domain_id);
          await tx.query(
            `UPDATE control.saved_views
             SET order_index = $1, updated_at = $2::timestamptz
             WHERE domain_id = $3 AND id = $4 AND user_id = $5 AND scope = $6;`,
            [idx, now, rowDomainId, id, userId, normalizedScope],
          );
        }
      }

      const finalRes =
        filterDomainId !== undefined
          ? await tx.query<SavedViewRow>(
              `SELECT id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
               FROM control.saved_views
               WHERE domain_id = $1 AND user_id = $2 AND scope = $3
               ORDER BY order_index ASC, created_at ASC, id ASC;`,
              [filterDomainId, userId, normalizedScope],
            )
          : await tx.query<SavedViewRow>(
              `SELECT id, domain_id, user_id, scope, name, config_json, order_index, created_at, updated_at
               FROM control.saved_views
               WHERE user_id = $1 AND scope = $2
               ORDER BY order_index ASC, created_at ASC, id ASC;`,
              [userId, normalizedScope],
            );
      return finalRes.rows.map(mapSavedViewRow);
    });
  }

  async listReportRoutines(
    domainId: string,
    ownerUserId: string,
  ): Promise<readonly ReportRoutineRecord[]> {
    const res = await this.pool.query<ReportRoutineRow>(
      `SELECT id, domain_id, owner_user_id, name, instruction, schedule_json, sources_json,
              destination, model, enabled, next_run_at, last_run_at, created_at, updated_at
       FROM control.report_routines
       WHERE domain_id = $1 AND owner_user_id = $2
       ORDER BY updated_at DESC, id ASC;`,
      [domainId, ownerUserId],
    );
    return res.rows.map(mapReportRoutineRow);
  }

  async listDueReportRoutines(
    domainId: string,
    nowIso: string,
  ): Promise<readonly ReportRoutineRecord[]> {
    const res = await this.pool.query<ReportRoutineRow>(
      `SELECT id, domain_id, owner_user_id, name, instruction, schedule_json, sources_json,
              destination, model, enabled, next_run_at, last_run_at, created_at, updated_at
       FROM control.report_routines
       WHERE domain_id = $1 AND enabled = TRUE AND next_run_at IS NOT NULL AND next_run_at <= $2::timestamptz
       ORDER BY next_run_at ASC, id ASC;`,
      [domainId, nowIso],
    );
    return res.rows.map(mapReportRoutineRow);
  }

  async getReportRoutine(id: string): Promise<ReportRoutineRecord | null> {
    const res = await this.pool.query<ReportRoutineRow>(
      `SELECT id, domain_id, owner_user_id, name, instruction, schedule_json, sources_json,
              destination, model, enabled, next_run_at, last_run_at, created_at, updated_at
       FROM control.report_routines
       WHERE id = $1
       LIMIT 1;`,
      [id],
    );
    const row = res.rows[0];
    return row ? mapReportRoutineRow(row) : null;
  }

  async upsertReportRoutine(input: UpsertReportRoutineInput): Promise<ReportRoutineRecord> {
    const id = input.id.trim();
    const domainId = input.domainId.trim();
    const ownerUserId = input.ownerUserId.trim();
    const name = input.name.trim();
    const instruction = input.instruction.trim();
    if (!id || !domainId || !ownerUserId || !name || !instruction) {
      throw new Error(
        'upsertReportRoutine requires non-empty id, domainId, ownerUserId, name, and instruction',
      );
    }

    return this.pool.withTransaction(async (tx) => {
      const existingRes = await tx.query<ReportRoutineRow>(
        `SELECT id, domain_id, owner_user_id, name, instruction, schedule_json, sources_json,
                destination, model, enabled, next_run_at, last_run_at, created_at, updated_at
         FROM control.report_routines
         WHERE id = $1
         FOR UPDATE;`,
        [id],
      );
      const existing = existingRes.rows[0] ?? null;
      if (existing && (existing.owner_user_id !== ownerUserId || existing.domain_id !== domainId)) {
        throw new ReportRoutineOwnershipError();
      }

      const now = new Date().toISOString();
      const createdAt = existing ? toIsoString(existing.created_at) : now;
      const lastRunAt =
        input.lastRunAt !== undefined
          ? input.lastRunAt
          : existing?.last_run_at
            ? toIsoString(existing.last_run_at)
            : null;

      const upsertRes = await tx.query<ReportRoutineRow>(
        `INSERT INTO control.report_routines (
          id, domain_id, owner_user_id, name, instruction, schedule_json, sources_json,
          destination, model, enabled, next_run_at, last_run_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6::jsonb, $7::jsonb,
          $8, $9, $10, $11::timestamptz, $12::timestamptz, $13::timestamptz, $14::timestamptz
        )
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          instruction = EXCLUDED.instruction,
          schedule_json = EXCLUDED.schedule_json,
          sources_json = EXCLUDED.sources_json,
          destination = EXCLUDED.destination,
          model = EXCLUDED.model,
          enabled = EXCLUDED.enabled,
          next_run_at = EXCLUDED.next_run_at,
          last_run_at = EXCLUDED.last_run_at,
          updated_at = EXCLUDED.updated_at
        WHERE control.report_routines.owner_user_id = EXCLUDED.owner_user_id
          AND control.report_routines.domain_id = EXCLUDED.domain_id
        RETURNING id, domain_id, owner_user_id, name, instruction, schedule_json, sources_json,
                  destination, model, enabled, next_run_at, last_run_at, created_at, updated_at;`,
        [
          id,
          domainId,
          ownerUserId,
          name,
          instruction,
          JSON.stringify(input.schedule),
          JSON.stringify([...input.sources]),
          input.destination.trim() || 'workspace',
          input.model.trim() || 'auto',
          Boolean(input.enabled),
          input.nextRunAt,
          lastRunAt,
          createdAt,
          now,
        ],
      );
      const row = upsertRes.rows[0];
      if (!row) {
        throw new ReportRoutineOwnershipError();
      }
      return mapReportRoutineRow(row);
    });
  }

  async deleteReportRoutine(
    ownerUserId: string,
    domainId: string,
    id: string,
  ): Promise<DeleteReportRoutineResult> {
    return this.pool.withTransaction(async (tx) => {
      const existingRes = await tx.query<{
        readonly id: string;
        readonly domain_id: string;
        readonly owner_user_id: string;
      }>(
        `SELECT id, domain_id, owner_user_id
         FROM control.report_routines
         WHERE id = $1
         FOR UPDATE;`,
        [id],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        return { deleted: false, reason: 'not_found' };
      }
      if (existing.owner_user_id !== ownerUserId || existing.domain_id !== domainId) {
        return { deleted: false, reason: 'forbidden' };
      }
      await tx.query(
        `DELETE FROM control.report_routines
         WHERE id = $1 AND owner_user_id = $2 AND domain_id = $3;`,
        [id, ownerUserId, domainId],
      );
      return { deleted: true };
    });
  }

  async createReportRun(record: ReportRunRecord): Promise<ReportRunRecord> {
    const res = await this.pool.query<ReportRunRow>(
      `INSERT INTO control.report_runs (
        run_id, routine_id, domain_id, owner_user_id, trigger_kind, status, summary,
        snapshot_json, analysis_json, ai_mode, model, started_at, completed_at, duration_ms, error, delivery_json
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8::jsonb, $9::jsonb, $10, $11, $12::timestamptz, $13::timestamptz, $14, $15, $16::jsonb
      )
      RETURNING run_id, routine_id, domain_id, owner_user_id, trigger_kind, status, summary,
                snapshot_json, analysis_json, delivery_json, ai_mode, model, started_at, completed_at, duration_ms, error;`,
      [
        record.runId,
        record.routineId,
        record.domainId,
        record.ownerUserId,
        record.trigger,
        record.status,
        record.summary,
        record.snapshot === null ? null : JSON.stringify(record.snapshot),
        record.analysis === null ? null : JSON.stringify(record.analysis),
        record.aiMode,
        record.model,
        record.startedAt,
        record.completedAt,
        record.durationMs,
        record.error,
        record.delivery == null ? null : JSON.stringify(record.delivery),
      ],
    );
    return mapReportRunRow(res.rows[0]!);
  }

  async recordReportRoutineRun(
    record: ReportRunRecord,
    resolveNextRunAt: (latest: ReportRoutineRecord) => string | null,
    leaseGuard?: ReportLeaseFenceGuard,
  ): Promise<RecordReportRoutineRunResult> {
    return this.pool.withTransaction(async (tx) => {
      if (leaseGuard) {
        const leaseRes = await tx.query<{
          readonly owner_id: string;
          readonly status: ReportScheduleLeaseStatus;
          readonly fence_token?: number | string;
        }>(
          `SELECT owner_id, status, fence_token
           FROM control.report_schedule_leases
           WHERE lease_key = $1
           FOR UPDATE;`,
          [leaseGuard.leaseKey.trim()],
        );
        const leaseRow = leaseRes.rows[0];
        if (
          !leaseRow ||
          leaseRow.status !== 'acquired' ||
          leaseRow.owner_id !== leaseGuard.ownerId.trim() ||
          (leaseRow.fence_token !== undefined ? toNumber(leaseRow.fence_token) : 1) !==
            leaseGuard.fenceToken
        ) {
          return { recorded: false, routine: null, run: null };
        }
      }

      const existingRes = await tx.query<ReportRoutineRow>(
        `SELECT id, domain_id, owner_user_id, name, instruction, schedule_json, sources_json,
                destination, model, enabled, next_run_at, last_run_at, created_at, updated_at
         FROM control.report_routines
         WHERE id = $1
         FOR UPDATE;`,
        [record.routineId],
      );
      const existingRow = existingRes.rows[0];
      if (!existingRow) {
        return { recorded: false, routine: null, run: null };
      }
      const latest = mapReportRoutineRow(existingRow);
      if (latest.ownerUserId !== record.ownerUserId || latest.domainId !== record.domainId) {
        return { recorded: false, routine: null, run: null };
      }

      const runRes = await tx.query<ReportRunRow>(
        `INSERT INTO control.report_runs (
          run_id, routine_id, domain_id, owner_user_id, trigger_kind, status, summary,
          snapshot_json, analysis_json, ai_mode, model, started_at, completed_at, duration_ms, error, delivery_json
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8::jsonb, $9::jsonb, $10, $11, $12::timestamptz, $13::timestamptz, $14, $15, $16::jsonb
        )
        RETURNING run_id, routine_id, domain_id, owner_user_id, trigger_kind, status, summary,
                  snapshot_json, analysis_json, delivery_json, ai_mode, model, started_at, completed_at, duration_ms, error;`,
        [
          record.runId,
          record.routineId,
          record.domainId,
          record.ownerUserId,
          record.trigger,
          record.status,
          record.summary,
          record.snapshot === null ? null : JSON.stringify(record.snapshot),
          record.analysis === null ? null : JSON.stringify(record.analysis),
          record.aiMode,
          record.model,
          record.startedAt,
          record.completedAt,
          record.durationMs,
          record.error,
          record.delivery == null ? null : JSON.stringify(record.delivery),
        ],
      );

      const nextRunAt = resolveNextRunAt(latest);
      const now = new Date().toISOString();
      const routineRes = await tx.query<ReportRoutineRow>(
        `UPDATE control.report_routines
         SET last_run_at = $2::timestamptz,
             next_run_at = $3::timestamptz,
             updated_at = $4::timestamptz
         WHERE id = $1 AND owner_user_id = $5 AND domain_id = $6
         RETURNING id, domain_id, owner_user_id, name, instruction, schedule_json, sources_json,
                   destination, model, enabled, next_run_at, last_run_at, created_at, updated_at;`,
        [record.routineId, record.completedAt, nextRunAt, now, record.ownerUserId, record.domainId],
      );
      return {
        recorded: true,
        routine: routineRes.rows[0] ? mapReportRoutineRow(routineRes.rows[0]) : latest,
        run: mapReportRunRow(runRes.rows[0]!),
      };
    });
  }

  async advanceReportRoutineSchedule(
    ownerUserId: string,
    domainId: string,
    routineId: string,
    lastRunAt: string | null,
    resolveNextRunAt: (latest: ReportRoutineRecord) => string | null,
    expectedNextRunAt?: string | null,
  ): Promise<ReportRoutineRecord | null> {
    return this.pool.withTransaction(async (tx) => {
      const existingRes = await tx.query<ReportRoutineRow>(
        `SELECT id, domain_id, owner_user_id, name, instruction, schedule_json, sources_json,
                destination, model, enabled, next_run_at, last_run_at, created_at, updated_at
         FROM control.report_routines
         WHERE id = $1
         FOR UPDATE;`,
        [routineId],
      );
      const existingRow = existingRes.rows[0];
      if (!existingRow) {
        return null;
      }
      const latest = mapReportRoutineRow(existingRow);
      if (latest.ownerUserId !== ownerUserId || latest.domainId !== domainId) {
        return null;
      }
      if (expectedNextRunAt !== undefined && latest.nextRunAt !== expectedNextRunAt) {
        return null;
      }
      const nextRunAt = resolveNextRunAt(latest);
      const now = new Date().toISOString();
      const routineRes = await tx.query<ReportRoutineRow>(
        `UPDATE control.report_routines
         SET last_run_at = COALESCE($2::timestamptz, last_run_at),
             next_run_at = $3::timestamptz,
             updated_at = $4::timestamptz
         WHERE id = $1 AND owner_user_id = $5 AND domain_id = $6
         RETURNING id, domain_id, owner_user_id, name, instruction, schedule_json, sources_json,
                   destination, model, enabled, next_run_at, last_run_at, created_at, updated_at;`,
        [routineId, lastRunAt, nextRunAt, now, ownerUserId, domainId],
      );
      return routineRes.rows[0] ? mapReportRoutineRow(routineRes.rows[0]) : latest;
    });
  }

  async listReportRuns(filter: ReportRunListFilter): Promise<readonly ReportRunRecord[]> {
    const params: unknown[] = [filter.domainId, filter.ownerUserId];
    const clauses = ['domain_id = $1', 'owner_user_id = $2'];
    if (filter.routineId !== undefined) {
      params.push(filter.routineId);
      clauses.push(`routine_id = $${params.length}`);
    }
    let limitSql = '';
    if (filter.limit !== undefined) {
      params.push(Math.max(0, Math.floor(filter.limit)));
      limitSql = `LIMIT $${params.length}`;
    }
    const res = await this.pool.query<ReportRunRow>(
      `SELECT run_id, routine_id, domain_id, owner_user_id, trigger_kind, status, summary,
              snapshot_json, analysis_json, delivery_json, ai_mode, model, started_at, completed_at, duration_ms, error
       FROM control.report_runs
       WHERE ${clauses.join(' AND ')}
       ORDER BY started_at DESC, run_id DESC
       ${limitSql};`,
      params,
    );
    return res.rows.map(mapReportRunRow);
  }

  async getReportRun(runId: string): Promise<ReportRunRecord | null> {
    const res = await this.pool.query<ReportRunRow>(
      `SELECT run_id, routine_id, domain_id, owner_user_id, trigger_kind, status, summary,
              snapshot_json, analysis_json, delivery_json, ai_mode, model, started_at, completed_at, duration_ms, error
       FROM control.report_runs
       WHERE run_id = $1
       LIMIT 1;`,
      [runId],
    );
    const row = res.rows[0];
    return row ? mapReportRunRow(row) : null;
  }

  async tryAcquireReportLease(input: AcquireReportLeaseInput): Promise<AcquireReportLeaseResult> {
    const leaseKey = input.leaseKey.trim();
    const domainId = input.domainId.trim();
    const routineId = input.routineId.trim();
    const ownerId = input.ownerId.trim();
    const slotMs = Date.parse(input.scheduledSlot);
    if (!leaseKey || !domainId || !routineId || !ownerId || !Number.isFinite(slotMs)) {
      throw new Error(
        'tryAcquireReportLease requires non-empty leaseKey, domainId, routineId, ownerId, and valid scheduledSlot',
      );
    }
    if (!Number.isFinite(input.leaseTtlMs) || input.leaseTtlMs <= 0) {
      throw new Error('tryAcquireReportLease requires a positive finite leaseTtlMs');
    }

    const scheduledSlot = new Date(slotMs).toISOString();
    const ttlMs = Math.floor(input.leaseTtlMs);
    const hasExplicitNow =
      input.nowIso !== undefined && Number.isFinite(Date.parse(input.nowIso));

    const fetchExistingLease = async (): Promise<ReportScheduleLeaseRecord | null> => {
      const existingRes = await this.pool.query<ReportScheduleLeaseRow>(
        `SELECT lease_key, domain_id, routine_id, scheduled_slot, owner_id, fence_token,
                status, acquired_at, expires_at, completed_at, run_id, last_error, updated_at
         FROM control.report_schedule_leases
         WHERE lease_key = $1 OR (routine_id = $2 AND scheduled_slot = $3::timestamptz)
         LIMIT 1;`,
        [leaseKey, routineId, scheduledSlot],
      );
      return existingRes.rows[0] ? mapReportScheduleLeaseRow(existingRes.rows[0]) : null;
    };

    try {
      const res = hasExplicitNow
        ? await (async () => {
            const nowTimeMs = Date.parse(input.nowIso!);
            const nowIso = new Date(nowTimeMs).toISOString();
            const expiresAt = new Date(nowTimeMs + ttlMs).toISOString();
            return this.pool.query<ReportScheduleLeaseRow>(
              `INSERT INTO control.report_schedule_leases (
                lease_key, domain_id, routine_id, scheduled_slot, owner_id, fence_token,
                status, acquired_at, expires_at, completed_at, run_id, last_error, updated_at
              ) VALUES (
                $1, $2, $3, $4::timestamptz, $5, 1,
                'acquired', $6::timestamptz, $7::timestamptz, NULL, NULL, NULL, $6::timestamptz
              )
              ON CONFLICT (lease_key) DO UPDATE SET
                owner_id = EXCLUDED.owner_id,
                fence_token = control.report_schedule_leases.fence_token + 1,
                status = 'acquired',
                acquired_at = EXCLUDED.acquired_at,
                expires_at = EXCLUDED.expires_at,
                completed_at = NULL,
                run_id = NULL,
                last_error = NULL,
                updated_at = EXCLUDED.updated_at
              WHERE control.report_schedule_leases.status = 'acquired'
                AND control.report_schedule_leases.expires_at <= $6::timestamptz
                AND control.report_schedule_leases.domain_id = EXCLUDED.domain_id
                AND control.report_schedule_leases.routine_id = EXCLUDED.routine_id
                AND control.report_schedule_leases.scheduled_slot = EXCLUDED.scheduled_slot
              RETURNING lease_key, domain_id, routine_id, scheduled_slot, owner_id, fence_token,
                        status, acquired_at, expires_at, completed_at, run_id, last_error, updated_at;`,
              [leaseKey, domainId, routineId, scheduledSlot, ownerId, nowIso, expiresAt],
            );
          })()
        : await this.pool.query<ReportScheduleLeaseRow>(
            `INSERT INTO control.report_schedule_leases (
              lease_key, domain_id, routine_id, scheduled_slot, owner_id, fence_token,
              status, acquired_at, expires_at, completed_at, run_id, last_error, updated_at
            ) VALUES (
              $1, $2, $3, $4::timestamptz, $5, 1,
              'acquired', clock_timestamp(), clock_timestamp() + ($6::bigint * interval '1 millisecond'), NULL, NULL, NULL, clock_timestamp()
            )
            ON CONFLICT (lease_key) DO UPDATE SET
              owner_id = EXCLUDED.owner_id,
              fence_token = control.report_schedule_leases.fence_token + 1,
              status = 'acquired',
              acquired_at = clock_timestamp(),
              expires_at = clock_timestamp() + ($6::bigint * interval '1 millisecond'),
              completed_at = NULL,
              run_id = NULL,
              last_error = NULL,
              updated_at = clock_timestamp()
            WHERE control.report_schedule_leases.status = 'acquired'
              AND control.report_schedule_leases.expires_at <= clock_timestamp()
              AND control.report_schedule_leases.domain_id = EXCLUDED.domain_id
              AND control.report_schedule_leases.routine_id = EXCLUDED.routine_id
              AND control.report_schedule_leases.scheduled_slot = EXCLUDED.scheduled_slot
            RETURNING lease_key, domain_id, routine_id, scheduled_slot, owner_id, fence_token,
                      status, acquired_at, expires_at, completed_at, run_id, last_error, updated_at;`,
            [leaseKey, domainId, routineId, scheduledSlot, ownerId, ttlMs],
          );
      const row = res.rows[0];
      if (!row) {
        return { acquired: false, lease: await fetchExistingLease() };
      }
      return { acquired: true, lease: mapReportScheduleLeaseRow(row) };
    } catch (err) {
      const pgCode = (err as { readonly code?: string } | null)?.code;
      if (pgCode === '23505') {
        return { acquired: false, lease: await fetchExistingLease() };
      }
      throw err;
    }
  }

  async completeReportLease(
    input: CompleteReportLeaseInput,
  ): Promise<ReportScheduleLeaseRecord | null> {
    if (input.status !== 'completed' && input.status !== 'failed') {
      throw new Error(`Invalid completeReportLease status: ${String(input.status)}`);
    }
    const leaseKey = input.leaseKey.trim();
    const ownerId = input.ownerId.trim();
    if (!leaseKey || !ownerId) {
      return null;
    }
    const completedAt =
      input.completedAt !== undefined && Number.isFinite(Date.parse(input.completedAt))
        ? new Date(Date.parse(input.completedAt)).toISOString()
        : new Date().toISOString();
    const params: unknown[] = [
      leaseKey,
      ownerId,
      input.status,
      completedAt,
      input.runId ?? null,
      input.error ?? null,
    ];
    let fenceClause = '';
    if (input.fenceToken !== undefined) {
      params.push(input.fenceToken);
      fenceClause = ` AND fence_token = $${params.length}`;
    }
    const res = await this.pool.query<ReportScheduleLeaseRow>(
      `UPDATE control.report_schedule_leases
       SET status = $3,
           completed_at = $4::timestamptz,
           run_id = $5,
           last_error = $6,
           updated_at = $4::timestamptz
       WHERE lease_key = $1
         AND owner_id = $2
         AND status = 'acquired'${fenceClause}
       RETURNING lease_key, domain_id, routine_id, scheduled_slot, owner_id, fence_token,
                 status, acquired_at, expires_at, completed_at, run_id, last_error, updated_at;`,
      params,
    );
    const row = res.rows[0];
    return row ? mapReportScheduleLeaseRow(row) : null;
  }

  async releaseReportLease(
    leaseKey: string,
    ownerId: string,
    fenceToken?: number,
  ): Promise<boolean> {
    const trimmedKey = leaseKey.trim();
    const trimmedOwner = ownerId.trim();
    if (!trimmedKey || !trimmedOwner) {
      return false;
    }
    const params: unknown[] = [trimmedKey, trimmedOwner];
    let fenceClause = '';
    if (fenceToken !== undefined) {
      params.push(fenceToken);
      fenceClause = ` AND fence_token = $${params.length}`;
    }
    const res = await this.pool.query(
      `DELETE FROM control.report_schedule_leases
       WHERE lease_key = $1
         AND owner_id = $2
         AND status = 'acquired'${fenceClause};`,
      params,
    );
    return res.rowCount > 0;
  }

  async getReportLease(leaseKey: string): Promise<ReportScheduleLeaseRecord | null> {
    const trimmedKey = leaseKey.trim();
    if (!trimmedKey) {
      return null;
    }
    const res = await this.pool.query<ReportScheduleLeaseRow>(
      `SELECT lease_key, domain_id, routine_id, scheduled_slot, owner_id, fence_token,
              status, acquired_at, expires_at, completed_at, run_id, last_error, updated_at
       FROM control.report_schedule_leases
       WHERE lease_key = $1
       LIMIT 1;`,
      [trimmedKey],
    );
    const row = res.rows[0];
    return row ? mapReportScheduleLeaseRow(row) : null;
  }
}
