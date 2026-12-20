import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  DEFAULT_SAVED_VIEW_DOMAIN_ID,
  isValidAuthProviderId,
  normalizeAuthProviderId,
  normalizeExternalIdentities,
  type AcquireReportLeaseInput,
  type AcquireReportLeaseResult,
  type AuthProviderId,
  type AuthUserIdentity,
  type CompleteReportLeaseInput,
  type DataSourceRule,
  type DeclarativeCerbosPolicy,
  type DeviceCodeRecord,
  type DeviceCodeStatus,
  type LoginAllowlistEntryRecord,
  type LoginAllowlistEntryType,
  type NewPermAuditLogEntry,
  type OrgDirectoryDepartmentRecord,
  type OrgDirectoryUserRecord,
  type OrgSyncCursor,
  type PagePolicyRule,
  type PermAuditChannel,
  type PermAuditDecision,
  type PermAuditLogRecord,
  type PermissionRoleDefinition,
  type PermissionRuleV2,
  type PermissionsPolicyConfig,
  type PlatformRole,
  type ReportDeliveryResult,
  type ReportDeliveryStatus,
  type ReportLeaseFenceGuard,
  type ReportRoutineFrequency,
  type ReportRoutineRecord,
  type ReportRunAiMode,
  type ReportRunRecord,
  type ReportRunStatus,
  type ReportRunTrigger,
  type ReportScheduleLeaseRecord,
  type ReportScheduleLeaseStatus,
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
import type { SyncUserSessionsPatch, UpstreamTokenRecord } from '../auth/session-store.ts';
import { normalizePermissionsPolicyConfig } from '../auth/permissions-resolver.ts';
import { validateDeclarativePolicy } from '../cerbos/engine.ts';
import { InMemoryControlPlaneStore, type InMemoryDurableState } from './memory-store.ts';
import type {
  BumpSecurityEpochInput,
  BumpSecurityEpochResult,
  ClearKillSwitchInput,
  DeleteLoginAllowlistEntryInput,
  DeleteLoginAllowlistEntryResult,
  DeleteReportRoutineResult,
  DeleteSavedViewResult,
  DeleteUserRoleAssignmentInput,
  DeleteUserRoleAssignmentResult,
  DeviceCodeDecisionResult,
  DeviceCodePollOutcome,
  PersistedSessionRecord,
  RecordReportRoutineRunResult,
  SavePermissionsPolicyMetadataInput,
  SetUserRoleAssignmentInput,
  SetUserRoleAssignmentResult,
  TriggerKillSwitchInput,
  TriggerKillSwitchResult,
  UpsertLoginAllowlistEntryInput,
  UpsertLoginAllowlistEntryResult,
} from './store.ts';

const PERSISTED_SCHEMA_VERSION = 1;
const MAX_PERSISTED_AUDIT_LOGS = 1000;
const MAX_PERSISTED_REPORT_LEASES = 500;
const MAX_PERSISTED_OAUTH_TRANSACTIONS = 4096;
const TOKEN_ENVELOPE_VERSION = 0x01;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;

export interface FileControlPlaneStoreOptions {
  readonly filePath: string;
  readonly nowMs?: () => number;
  readonly tokenEncryptionSecret?: string | Buffer;
}

interface PersistedControlPlaneJson {
  readonly schemaVersion: 1;
  readonly securityEpoch: SecurityEpochState;
  readonly sessions: readonly PersistedSessionRecord[];
  readonly upstreamTokensEnc?: Readonly<Record<string, string>>;
  readonly oauthTransactions?: readonly PersistedOAuthTransactionRecord[];
  readonly departments: readonly OrgDirectoryDepartmentRecord[];
  readonly users: readonly OrgDirectoryUserRecord[];
  readonly orgCursors: readonly OrgSyncCursor[];
  readonly latestCursorProviderId: string | null;
  readonly processedOrgEventIds: readonly string[];
  readonly deviceCodes: readonly DeviceCodeRecord[];
  readonly policies: readonly StoredCerbosPolicyRecord[];
  readonly permissionsConfigs?: Readonly<Record<string, PermissionsPolicyConfig>>;
  readonly userRoleAssignments?: readonly UserRoleAssignmentRecord[];
  readonly loginAllowlist?: readonly LoginAllowlistEntryRecord[];
  readonly savedViews?: readonly SavedViewRecord[];
  readonly reportRoutines?: readonly ReportRoutineRecord[];
  readonly reportRuns?: readonly ReportRunRecord[];
  readonly reportScheduleLeases?: readonly ReportScheduleLeaseRecord[];
  readonly auditLogs: readonly PermAuditLogRecord[];
}

const VALID_DEVICE_CODE_STATUSES = new Set<DeviceCodeStatus>([
  'PENDING',
  'APPROVED',
  'DENIED',
  'CONSUMED',
  'EXPIRED',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizePersistedAttributes(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const cloned: Record<string, unknown> = structuredClone(raw);
  if ('feishuUserId' in cloned) {
    const normalized = nonEmptyString(cloned.feishuUserId);
    if (normalized !== undefined) {
      cloned.feishuUserId = normalized;
    } else {
      delete cloned.feishuUserId;
    }
  }
  return cloned;
}

function deriveTokenEncryptionKey(secret?: string | Buffer): Buffer | null {
  if (secret === undefined || secret.length === 0) {
    return null;
  }
  return createHash('sha256').update(secret).digest();
}

function encryptUpstreamTokensBase64(record: UpstreamTokenRecord, key: Buffer): string {
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(record), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([TOKEN_ENVELOPE_VERSION]), iv, authTag, ciphertext]).toString(
    'base64',
  );
}

function decryptUpstreamTokensBase64(encoded: string, key: Buffer): UpstreamTokenRecord | null {
  let buf: Buffer;
  try {
    buf = Buffer.from(encoded, 'base64');
  } catch {
    return null;
  }
  const headerLen = 1 + AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES;
  if (buf.length < headerLen || buf[0] !== TOKEN_ENVELOPE_VERSION) {
    return null;
  }
  const iv = buf.subarray(1, 1 + AES_GCM_IV_BYTES);
  const authTag = buf.subarray(1 + AES_GCM_IV_BYTES, headerLen);
  const ciphertext = buf.subarray(headerLen);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed: unknown = JSON.parse(plaintext);
    if (
      !isPlainObject(parsed) ||
      typeof parsed.accessToken !== 'string' ||
      !isFiniteNumber(parsed.expiresAtMs) ||
      !isPositiveInt(parsed.tokenVersion) ||
      (parsed.refreshToken !== undefined && typeof parsed.refreshToken !== 'string')
    ) {
      return null;
    }
    return {
      accessToken: parsed.accessToken,
      ...(parsed.refreshToken !== undefined ? { refreshToken: parsed.refreshToken } : {}),
      expiresAtMs: parsed.expiresAtMs,
      tokenVersion: parsed.tokenVersion,
    };
  } catch {
    return null;
  }
}

function validateSecurityEpoch(raw: unknown): SecurityEpochState {
  if (
    !isPlainObject(raw) ||
    !isPositiveInt(raw.globalEpoch) ||
    typeof raw.mcpEnabled !== 'boolean' ||
    typeof raw.killSwitchActive !== 'boolean' ||
    !isPositiveInt(raw.policyRevision) ||
    (raw.sessionRevision !== undefined && !isPositiveInt(raw.sessionRevision)) ||
    (raw.orgRevision !== undefined && !isPositiveInt(raw.orgRevision)) ||
    !isNullableString(raw.triggeredBy) ||
    !isNullableString(raw.reason) ||
    typeof raw.updatedAt !== 'string'
  ) {
    throw new Error('Invalid persisted control-plane state: malformed securityEpoch');
  }
  return {
    globalEpoch: raw.globalEpoch,
    mcpEnabled: raw.mcpEnabled,
    killSwitchActive: raw.killSwitchActive,
    policyRevision: raw.policyRevision,
    sessionRevision: typeof raw.sessionRevision === 'number' ? raw.sessionRevision : 1,
    orgRevision: typeof raw.orgRevision === 'number' ? raw.orgRevision : 1,
    triggeredBy: raw.triggeredBy,
    reason: raw.reason,
    updatedAt: raw.updatedAt,
  };
}

function validateOAuthTransactionRecord(raw: unknown): PersistedOAuthTransactionRecord {
  if (
    !isPlainObject(raw) ||
    typeof raw.state !== 'string' ||
    raw.state.length === 0 ||
    !isValidAuthProviderId(raw.providerId) ||
    typeof raw.returnTo !== 'string' ||
    typeof raw.codeVerifier !== 'string' ||
    typeof raw.codeChallenge !== 'string' ||
    typeof raw.redirectUri !== 'string' ||
    (raw.nonce !== undefined && typeof raw.nonce !== 'string') ||
    (raw.personaId !== undefined && typeof raw.personaId !== 'string') ||
    typeof raw.bindTokenHash !== 'string' ||
    raw.bindTokenHash.length === 0 ||
    !isFiniteNumber(raw.createdAtMs) ||
    !isFiniteNumber(raw.expiresAtMs)
  ) {
    throw new Error('Invalid persisted control-plane state: malformed oauthTransaction record');
  }
  return {
    state: raw.state,
    providerId: raw.providerId,
    returnTo: raw.returnTo,
    codeVerifier: raw.codeVerifier,
    codeChallenge: raw.codeChallenge,
    redirectUri: raw.redirectUri,
    ...(raw.nonce !== undefined ? { nonce: raw.nonce } : {}),
    ...(raw.personaId !== undefined ? { personaId: raw.personaId } : {}),
    bindTokenHash: raw.bindTokenHash,
    createdAtMs: raw.createdAtMs,
    expiresAtMs: raw.expiresAtMs,
  };
}

function validateSessionRecord(raw: unknown): PersistedSessionRecord {
  if (
    !isPlainObject(raw) ||
    typeof raw.sessionId !== 'string' ||
    raw.sessionId.length === 0 ||
    typeof raw.userId !== 'string' ||
    raw.userId.length === 0 ||
    !isValidAuthProviderId(raw.providerId) ||
    (raw.clientType !== undefined && raw.clientType !== 'WEB' && raw.clientType !== 'MCP') ||
    (raw.deviceCodeId !== undefined && !isNullableString(raw.deviceCodeId)) ||
    (raw.status !== 'active' && raw.status !== 'revoked') ||
    !isPositiveInt(raw.securityEpoch) ||
    !isNonNegativeInt(raw.permVersion) ||
    typeof raw.permHash !== 'string' ||
    !isFiniteNumber(raw.createdAtMs) ||
    !isFiniteNumber(raw.expiresAtMs) ||
    (raw.revokedAtMs !== undefined && raw.revokedAtMs !== null && !isFiniteNumber(raw.revokedAtMs)) ||
    (raw.revokeReason !== undefined && !isNullableString(raw.revokeReason)) ||
    !isPlainObject(raw.user)
  ) {
    throw new Error('Invalid persisted control-plane state: malformed session record');
  }
  const rawUser = raw.user;
  if (
    typeof rawUser.userId !== 'string' ||
    rawUser.userId.length === 0 ||
    raw.userId !== rawUser.userId ||
    typeof rawUser.displayName !== 'string' ||
    typeof rawUser.departmentId !== 'string' ||
    !isStringArray(rawUser.ancestorDeptIds) ||
    !isStringArray(rawUser.roles) ||
    !isPositiveInt(rawUser.activeSecurityEpoch) ||
    !isNonNegativeInt(rawUser.permVersion)
  ) {
    throw new Error('Invalid persisted control-plane state: malformed session record');
  }
  const normalizedProviderId = normalizeAuthProviderId(raw.providerId);
  if (!normalizedProviderId) {
    throw new Error('Invalid persisted control-plane state: malformed session record');
  }
  let normalizedUserExternalProvider: AuthProviderId | undefined;
  if (rawUser.externalProvider !== undefined) {
    const parsedExternalProvider = normalizeAuthProviderId(rawUser.externalProvider);
    if (!parsedExternalProvider) {
      throw new Error('Invalid persisted control-plane state: malformed session user externalProvider');
    }
    normalizedUserExternalProvider = parsedExternalProvider;
  }
  const user: AuthUserIdentity = {
    userId: rawUser.userId,
    displayName: rawUser.displayName,
    ...(typeof rawUser.email === 'string' ? { email: rawUser.email } : {}),
    ...(typeof rawUser.avatarUrl === 'string' ? { avatarUrl: rawUser.avatarUrl } : {}),
    departmentId: rawUser.departmentId,
    ...(typeof rawUser.departmentName === 'string' ? { departmentName: rawUser.departmentName } : {}),
    ancestorDeptIds: rawUser.ancestorDeptIds,
    roles: rawUser.roles as PlatformRole[],
    activeSecurityEpoch: rawUser.activeSecurityEpoch,
    permVersion: rawUser.permVersion,
    ...(typeof rawUser.isSynthetic === 'boolean' ? { isSynthetic: rawUser.isSynthetic } : {}),
    ...(typeof rawUser.isGuest === 'boolean' ? { isGuest: rawUser.isGuest } : {}),
    ...(normalizedUserExternalProvider !== undefined
      ? { externalProvider: normalizedUserExternalProvider }
      : {}),
    ...(typeof rawUser.externalSubjectId === 'string'
      ? { externalSubjectId: rawUser.externalSubjectId }
      : {}),
    ...(() => {
      const normalizedIds = normalizeExternalIdentities(rawUser.externalIdentities);
      return normalizedIds ? { externalIdentities: normalizedIds } : {};
    })(),
    ...(() => {
      if (!isPlainObject(rawUser.attributes)) {
        return {};
      }
      const normalized = normalizePersistedAttributes(rawUser.attributes);
      return Object.keys(normalized).length > 0 ? { attributes: normalized } : {};
    })(),
  };
  return {
    sessionId: raw.sessionId,
    userId: raw.userId,
    providerId: normalizedProviderId,
    ...(raw.clientType !== undefined ? { clientType: raw.clientType } : {}),
    ...(raw.deviceCodeId !== undefined ? { deviceCodeId: raw.deviceCodeId } : {}),
    user,
    status: raw.status,
    securityEpoch: raw.securityEpoch,
    permVersion: raw.permVersion,
    permHash: raw.permHash,
    createdAtMs: raw.createdAtMs,
    expiresAtMs: raw.expiresAtMs,
    ...(raw.revokedAtMs !== undefined ? { revokedAtMs: raw.revokedAtMs } : {}),
    ...(raw.revokeReason !== undefined ? { revokeReason: raw.revokeReason } : {}),
  };
}

function validateDepartmentRecord(raw: unknown): OrgDirectoryDepartmentRecord {
  if (
    !isPlainObject(raw) ||
    typeof raw.deptId !== 'string' ||
    typeof raw.externalProvider !== 'string' ||
    typeof raw.name !== 'string' ||
    !isNullableString(raw.parentDeptId) ||
    !isStringArray(raw.ancestorDeptIds) ||
    (raw.departmentId !== undefined && !isNullableString(raw.departmentId)) ||
    typeof raw.isDeleted !== 'boolean' ||
    typeof raw.unresolvedParent !== 'boolean' ||
    !isFiniteNumber(raw.lastEventTs) ||
    typeof raw.lastEventId !== 'string'
  ) {
    throw new Error('Invalid persisted control-plane state: malformed department record');
  }
  const externalProvider = normalizeAuthProviderId(raw.externalProvider);
  if (!externalProvider) {
    throw new Error('Invalid persisted control-plane state: malformed department externalProvider');
  }
  const departmentId = nonEmptyString(raw.departmentId);
  return {
    deptId: raw.deptId,
    externalProvider,
    ...(typeof raw.externalId === 'string' ? { externalId: raw.externalId } : {}),
    ...(departmentId !== undefined ? { departmentId } : {}),
    name: raw.name,
    parentDeptId: raw.parentDeptId,
    ancestorDeptIds: raw.ancestorDeptIds,
    isDeleted: raw.isDeleted,
    unresolvedParent: raw.unresolvedParent,
    lastEventTs: raw.lastEventTs,
    lastEventId: raw.lastEventId,
  };
}

function validateUserRecord(raw: unknown): OrgDirectoryUserRecord {
  if (
    !isPlainObject(raw) ||
    typeof raw.userId !== 'string' ||
    typeof raw.externalProvider !== 'string' ||
    typeof raw.externalSubjectId !== 'string' ||
    typeof raw.displayName !== 'string' ||
    typeof raw.primaryDeptId !== 'string' ||
    !isStringArray(raw.deptIds) ||
    !isStringArray(raw.ancestorDeptIds) ||
    (raw.status !== 'active' && raw.status !== 'inactive') ||
    !isStringArray(raw.roles) ||
    !isNonNegativeInt(raw.permVersion) ||
    typeof raw.isSynthetic !== 'boolean' ||
    !isFiniteNumber(raw.lastEventTs) ||
    typeof raw.lastEventId !== 'string'
  ) {
    throw new Error('Invalid persisted control-plane state: malformed user record');
  }
  const externalProvider = normalizeAuthProviderId(raw.externalProvider);
  if (!externalProvider) {
    throw new Error('Invalid persisted control-plane state: malformed user externalProvider');
  }
  return {
    userId: raw.userId,
    externalProvider,
    externalSubjectId: raw.externalSubjectId,
    ...(() => {
      const normalizedIds = normalizeExternalIdentities(raw.externalIdentities);
      return normalizedIds ? { externalIdentities: normalizedIds } : {};
    })(),
    displayName: raw.displayName,
    primaryDeptId: raw.primaryDeptId,
    deptIds: raw.deptIds,
    ancestorDeptIds: raw.ancestorDeptIds,
    status: raw.status,
    roles: raw.roles as PlatformRole[],
    ...(isPlainObject(raw.attributes)
      ? { attributes: normalizePersistedAttributes(raw.attributes) }
      : {}),
    permVersion: raw.permVersion,
    isSynthetic: raw.isSynthetic,
    lastEventTs: raw.lastEventTs,
    lastEventId: raw.lastEventId,
  };
}

function validateOrgCursor(raw: unknown): OrgSyncCursor {
  if (
    !isPlainObject(raw) ||
    typeof raw.providerId !== 'string' ||
    !isNullableString(raw.cursor) ||
    !isFiniteNumber(raw.watermarkTs) ||
    typeof raw.updatedAt !== 'string'
  ) {
    throw new Error('Invalid persisted control-plane state: malformed orgCursor record');
  }
  return {
    providerId: raw.providerId,
    cursor: raw.cursor,
    watermarkTs: raw.watermarkTs,
    updatedAt: raw.updatedAt,
  };
}

function validateDeviceCodeRecord(raw: unknown): DeviceCodeRecord {
  if (
    !isPlainObject(raw) ||
    typeof raw.deviceCodeId !== 'string' ||
    typeof raw.deviceCodeHash !== 'string' ||
    typeof raw.userCode !== 'string' ||
    typeof raw.clientId !== 'string' ||
    typeof raw.scope !== 'string' ||
    typeof raw.status !== 'string' ||
    !VALID_DEVICE_CODE_STATUSES.has(raw.status as DeviceCodeStatus) ||
    !isNullableString(raw.approvedUserId) ||
    !isFiniteNumber(raw.intervalSec) ||
    (raw.lastPolledAtMs !== null && !isFiniteNumber(raw.lastPolledAtMs)) ||
    !isFiniteNumber(raw.expiresAtMs) ||
    !isFiniteNumber(raw.createdAtMs)
  ) {
    throw new Error('Invalid persisted control-plane state: malformed deviceCode record');
  }
  return {
    deviceCodeId: raw.deviceCodeId,
    deviceCodeHash: raw.deviceCodeHash,
    userCode: raw.userCode,
    clientId: raw.clientId,
    scope: raw.scope,
    status: raw.status as DeviceCodeStatus,
    approvedUserId: raw.approvedUserId,
    intervalSec: raw.intervalSec,
    lastPolledAtMs: raw.lastPolledAtMs,
    expiresAtMs: raw.expiresAtMs,
    createdAtMs: raw.createdAtMs,
  };
}

function validatePolicyRecord(raw: unknown): StoredCerbosPolicyRecord {
  if (
    !isPlainObject(raw) ||
    typeof raw.id !== 'string' ||
    (raw.domainId !== undefined && !isNullableString(raw.domainId)) ||
    raw.kind !== 'resource' ||
    (raw.resource !== undefined && typeof raw.resource !== 'string') ||
    (raw.name !== undefined && typeof raw.name !== 'string') ||
    (typeof raw.resource !== 'string' && typeof raw.name !== 'string') ||
    typeof raw.version !== 'string' ||
    typeof raw.scope !== 'string' ||
    typeof raw.description !== 'string' ||
    typeof raw.disabled !== 'boolean' ||
    !isPlainObject(raw.policy) ||
    typeof raw.updatedAt !== 'string'
  ) {
    throw new Error('Invalid persisted control-plane state: malformed policy record');
  }
  let validatedPolicy: DeclarativeCerbosPolicy;
  try {
    validatedPolicy = validateDeclarativePolicy(raw.policy);
  } catch {
    throw new Error('Invalid persisted control-plane state: malformed embedded Cerbos policy');
  }
  const resource = (raw.resource ?? raw.name) as string;
  return {
    id: raw.id,
    domainId: (raw.domainId ?? null) as string | null,
    kind: raw.kind,
    resource,
    version: raw.version,
    scope: raw.scope,
    description: raw.description,
    disabled: raw.disabled,
    policy: validatedPolicy,
    updatedAt: raw.updatedAt,
  };
}

function validateAuditLogRecord(raw: unknown): PermAuditLogRecord {
  if (
    !isPlainObject(raw) ||
    !isPositiveInt(raw.auditId) ||
    typeof raw.occurredAt !== 'string' ||
    !isNullableString(raw.actorUserId) ||
    !isNullableString(raw.targetUserId) ||
    typeof raw.eventAction !== 'string' ||
    typeof raw.channel !== 'string' ||
    !isNullableString(raw.resourceKind) ||
    !isNullableString(raw.permHash) ||
    typeof raw.decision !== 'string' ||
    !isPlainObject(raw.detail)
  ) {
    throw new Error('Invalid persisted control-plane state: malformed auditLog record');
  }
  return {
    auditId: raw.auditId,
    occurredAt: raw.occurredAt,
    actorUserId: raw.actorUserId,
    targetUserId: raw.targetUserId,
    eventAction: raw.eventAction,
    channel: raw.channel as PermAuditChannel,
    resourceKind: raw.resourceKind,
    permHash: raw.permHash,
    decision: raw.decision as PermAuditDecision,
    detail: raw.detail,
  };
}

const VALID_PERSISTED_ORG_MODES = new Set([
  'l1',
  'l2',
  'self_and_descendants',
  'ancestors_self_and_descendants',
]);
const VALID_PERSISTED_PAGE_ORG_MODES = new Set([
  'self_and_descendants',
  'ancestors_self_and_descendants',
]);
const VALID_PERSISTED_ORG_TREE_MATCH_MODES = new Set([
  'exact',
  'self_and_descendants',
  'self_and_ancestors',
  'ancestors_self_and_descendants',
]);
const VALID_PERSISTED_DS_MODES = new Set(['all', 'org_bound', 'manual', 'expression', 'denied']);
const VALID_PERSISTED_OPERATORS = new Set([
  'eq',
  'neq',
  'in',
  'not_in',
  'contains',
  'not_contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_empty',
  'is_not_empty',
  'org_subtree_of',
  'equals_user_l1',
  'equals_user_l2',
]);
const VALID_PERSISTED_V3_CONDITION_OPERATORS = new Set([
  'eq',
  'neq',
  'in',
  'not_in',
  'contains',
  'not_contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_empty',
  'is_not_empty',
  'is_current_user',
  'org_matches_user',
  'org_exact',
  'org_self_and_descendants',
  'org_self_and_ancestors',
  'org_ancestors_self_and_descendants',
]);
const VALID_PERSISTED_USER_ATTRIBUTES = new Set([
  'user.userId',
  'user.openId',
  'user.email',
  'user.name',
  'user.l1Dept',
  'user.l2Dept',
  'user.orgSubtree',
]);

function validatePersistedPagePolicyRule(raw: unknown, label: string): asserts raw is PagePolicyRule {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  if (!isStringArray(raw.allowedPages)) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}.allowedPages`);
  }
  if (
    !isPlainObject(raw.variables) ||
    (raw.variables.mode !== 'all' &&
      raw.variables.mode !== 'org_bound' &&
      raw.variables.mode !== 'manual') ||
    typeof raw.variables.allowUnfilteredAll !== 'boolean' ||
    !isStringArray(raw.variables.manualValues) ||
    (raw.variables.orgBindingMode !== undefined &&
      (typeof raw.variables.orgBindingMode !== 'string' ||
        !VALID_PERSISTED_ORG_MODES.has(raw.variables.orgBindingMode)))
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}.variables`);
  }
}

function validatePersistedDataSourceExpression(raw: unknown, label: string): void {
  if (
    !isPlainObject(raw) ||
    (raw.combinator !== 'all' && raw.combinator !== 'any') ||
    !Array.isArray(raw.conditions)
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  for (let i = 0; i < raw.conditions.length; i += 1) {
    const cond = raw.conditions[i];
    if (
      !isPlainObject(cond) ||
      typeof cond.field !== 'string' ||
      cond.field.trim().length === 0 ||
      typeof cond.operator !== 'string' ||
      !VALID_PERSISTED_OPERATORS.has(cond.operator)
    ) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.conditions[${i}]`);
    }
    if (cond.valueSource !== undefined) {
      if (!isPlainObject(cond.valueSource)) {
        throw new Error(
          `Invalid persisted control-plane state: malformed ${label}.conditions[${i}].valueSource`,
        );
      }
      if (cond.valueSource.kind === 'user_attribute') {
        if (
          typeof cond.valueSource.attribute !== 'string' ||
          !VALID_PERSISTED_USER_ATTRIBUTES.has(cond.valueSource.attribute)
        ) {
          throw new Error(
            `Invalid persisted control-plane state: malformed ${label}.conditions[${i}].valueSource.attribute`,
          );
        }
      } else if (cond.valueSource.kind === 'literal') {
        if (!isStringArray(cond.valueSource.values)) {
          throw new Error(
            `Invalid persisted control-plane state: malformed ${label}.conditions[${i}].valueSource.values`,
          );
        }
      } else {
        throw new Error(
          `Invalid persisted control-plane state: malformed ${label}.conditions[${i}].valueSource.kind`,
        );
      }
    }
  }
}

function validatePersistedDataSourceConditionGroupV3(
  raw: unknown,
  label: string,
  depth = 1,
): void {
  if (
    !isPlainObject(raw) ||
    depth > 4 ||
    (raw.combinator !== 'and' && raw.combinator !== 'or') ||
    !Array.isArray(raw.conditions)
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  for (let i = 0; i < raw.conditions.length; i += 1) {
    const cond = raw.conditions[i];
    if (
      !isPlainObject(cond) ||
      typeof cond.field !== 'string' ||
      cond.field.trim().length === 0 ||
      typeof cond.operator !== 'string' ||
      !VALID_PERSISTED_V3_CONDITION_OPERATORS.has(cond.operator) ||
      (cond.orgTreeMode !== undefined &&
        (typeof cond.orgTreeMode !== 'string' ||
          !VALID_PERSISTED_ORG_TREE_MATCH_MODES.has(cond.orgTreeMode)))
    ) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.conditions[${i}]`);
    }
    if (cond.valueSource !== undefined) {
      if (!isPlainObject(cond.valueSource)) {
        throw new Error(
          `Invalid persisted control-plane state: malformed ${label}.conditions[${i}].valueSource`,
        );
      }
      const vs = cond.valueSource;
      if (vs.kind === 'current_user_org') {
        if (
          typeof vs.orgTreeMode !== 'string' ||
          !VALID_PERSISTED_ORG_TREE_MATCH_MODES.has(vs.orgTreeMode)
        ) {
          throw new Error(
            `Invalid persisted control-plane state: malformed ${label}.conditions[${i}].valueSource.orgTreeMode`,
          );
        }
      } else if (vs.kind === 'literal') {
        if (
          !isStringArray(vs.values) ||
          (vs.orgTreeMode !== undefined &&
            (typeof vs.orgTreeMode !== 'string' ||
              !VALID_PERSISTED_ORG_TREE_MATCH_MODES.has(vs.orgTreeMode)))
        ) {
          throw new Error(
            `Invalid persisted control-plane state: malformed ${label}.conditions[${i}].valueSource`,
          );
        }
      } else if (vs.kind === 'user_attribute') {
        if (
          typeof vs.attribute !== 'string' ||
          !VALID_PERSISTED_USER_ATTRIBUTES.has(vs.attribute) ||
          (vs.orgTreeMode !== undefined &&
            (typeof vs.orgTreeMode !== 'string' ||
              !VALID_PERSISTED_ORG_TREE_MATCH_MODES.has(vs.orgTreeMode)))
        ) {
          throw new Error(
            `Invalid persisted control-plane state: malformed ${label}.conditions[${i}].valueSource`,
          );
        }
      } else if (vs.kind !== 'current_user') {
        throw new Error(
          `Invalid persisted control-plane state: malformed ${label}.conditions[${i}].valueSource.kind`,
        );
      }
    }
  }
  if (raw.groups !== undefined) {
    if (!Array.isArray(raw.groups) || (raw.groups.length > 0 && depth >= 4)) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.groups`);
    }
    for (let i = 0; i < raw.groups.length; i += 1) {
      validatePersistedDataSourceConditionGroupV3(raw.groups[i], `${label}.groups[${i}]`, depth + 1);
    }
  }
}

function validatePersistedDataSourceRecordScopeV3(raw: unknown, label: string): void {
  if (!isPlainObject(raw) || typeof raw.kind !== 'string') {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  if (raw.kind === 'all') {
    return;
  }
  if (raw.kind === 'related_to_me') {
    if (
      raw.combinator !== undefined &&
      raw.combinator !== 'or' &&
      raw.combinator !== 'and'
    ) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.combinator`);
    }
    if (!Array.isArray(raw.targets)) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.targets`);
    }
    for (let i = 0; i < raw.targets.length; i += 1) {
      const target = raw.targets[i];
      if (!isPlainObject(target) || typeof target.field !== 'string' || target.field.trim().length === 0) {
        throw new Error(`Invalid persisted control-plane state: malformed ${label}.targets[${i}]`);
      }
      if (target.kind === 'user_field') {
        continue;
      }
      if (
        target.kind === 'org_field' &&
        typeof target.orgTreeMode === 'string' &&
        VALID_PERSISTED_ORG_TREE_MATCH_MODES.has(target.orgTreeMode)
      ) {
        continue;
      }
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.targets[${i}]`);
    }
    return;
  }
  if (raw.kind === 'conditions') {
    validatePersistedDataSourceConditionGroupV3(raw.conditionGroup, `${label}.conditionGroup`, 1);
    return;
  }
  throw new Error(`Invalid persisted control-plane state: malformed ${label}.kind`);
}

function validatePersistedDataSourcePolicyV3(raw: Record<string, unknown>, label: string): void {
  if (typeof raw.enabled !== 'boolean' || !isStringArray(raw.actions)) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  validatePersistedDataSourceRecordScopeV3(raw.recordScope, `${label}.recordScope`);
  if (raw.actionRecordScopes !== undefined) {
    if (!isPlainObject(raw.actionRecordScopes)) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.actionRecordScopes`);
    }
    for (const [actionKey, scopeVal] of Object.entries(raw.actionRecordScopes)) {
      assertSafeRecordKey(actionKey, `${label}.actionRecordScopes`);
      if (scopeVal !== undefined) {
        validatePersistedDataSourceRecordScopeV3(
          scopeVal,
          `${label}.actionRecordScopes[${actionKey}]`,
        );
      }
    }
  }
  if (raw.fieldPermissions !== undefined) {
    if (
      !isPlainObject(raw.fieldPermissions) ||
      (raw.fieldPermissions.mode !== 'all' && raw.fieldPermissions.mode !== 'custom') ||
      (raw.fieldPermissions.readableFields !== undefined &&
        !isStringArray(raw.fieldPermissions.readableFields)) ||
      (raw.fieldPermissions.editableFields !== undefined &&
        !isStringArray(raw.fieldPermissions.editableFields))
    ) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.fieldPermissions`);
    }
  }
  if (raw.viewPermissions !== undefined) {
    if (
      !isPlainObject(raw.viewPermissions) ||
      (raw.viewPermissions.mode !== 'all' && raw.viewPermissions.mode !== 'custom') ||
      (raw.viewPermissions.allowedViewIds !== undefined &&
        !isStringArray(raw.viewPermissions.allowedViewIds)) ||
      (raw.viewPermissions.canManageViews !== undefined &&
        typeof raw.viewPermissions.canManageViews !== 'boolean')
    ) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.viewPermissions`);
    }
  }
}

function validatePersistedDataSourceRule(raw: unknown, label: string): asserts raw is DataSourceRule {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  if (typeof raw.enabled === 'boolean') {
    validatePersistedDataSourcePolicyV3(raw, label);
    return;
  }
  if (
    typeof raw.mode !== 'string' ||
    !VALID_PERSISTED_DS_MODES.has(raw.mode) ||
    (raw.manualValues !== undefined && !isStringArray(raw.manualValues)) ||
    (raw.orgBindingMode !== undefined &&
      (typeof raw.orgBindingMode !== 'string' ||
        !VALID_PERSISTED_ORG_MODES.has(raw.orgBindingMode)))
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  if (raw.expression !== undefined) {
    validatePersistedDataSourceExpression(raw.expression, `${label}.expression`);
  }
}

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_PERSISTED_RULE_DIMENSIONS = new Set(['role', 'user', 'org_unit']);
const VALID_PERSISTED_RULE_OPERATORS = new Set(['in', 'not_in']);
const VALID_PERSISTED_RULE_COMBINATORS = new Set(['and', 'or']);
const VALID_PERSISTED_PAGE_VAR_MODES_V2 = new Set(['all', 'dynamic', 'manual']);
const VALID_PERSISTED_DYNAMIC_BINDINGS = new Set([
  'user.l1Dept',
  'user.l2Dept',
  'user.orgSubtree',
  'user.orgAncestorsAndSubtree',
  'user.self',
  'user.email',
  'user.region',
]);
const VALID_PERSISTED_SOURCE_ORIGIN_KINDS = new Set([
  'role_rule',
  'user_override',
  'dept_rule',
  'default_policy',
]);

function assertSafeRecordKey(key: string, label: string): void {
  if (key.trim().length === 0 || FORBIDDEN_RECORD_KEYS.has(key)) {
    throw new Error(`Invalid persisted control-plane state: unsafe key "${key}" in ${label}`);
  }
}

function assertSafeJsonValue(value: unknown, label: string, depth = 0): void {
  if (depth > 32) {
    throw new Error(`Invalid persisted control-plane state: nesting too deep in ${label}`);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertSafeJsonValue(value[i], `${label}[${i}]`, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_RECORD_KEYS.has(key)) {
        throw new Error(`Invalid persisted control-plane state: unsafe key "${key}" in ${label}`);
      }
      assertSafeJsonValue(value[key], `${label}.${key}`, depth + 1);
    }
  }
}

const VALID_LOGIN_ALLOWLIST_ENTRY_TYPES = new Set<LoginAllowlistEntryType>([
  'user_id',
  'email',
  'dept_id',
]);

function validateUserRoleAssignmentRecord(raw: unknown, idx: number): UserRoleAssignmentRecord {
  const label = `userRoleAssignments[${idx}]`;
  if (
    !isPlainObject(raw) ||
    typeof raw.domainId !== 'string' ||
    raw.domainId.trim().length === 0 ||
    typeof raw.userId !== 'string' ||
    raw.userId.trim().length === 0 ||
    typeof raw.roleId !== 'string' ||
    raw.roleId.trim().length === 0 ||
    (raw.orderIndex !== undefined && !isNonNegativeInt(raw.orderIndex)) ||
    (raw.assignedBy !== null && raw.assignedBy !== undefined && typeof raw.assignedBy !== 'string') ||
    typeof raw.assignedAt !== 'string' ||
    raw.assignedAt.trim().length === 0
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  const domainId = raw.domainId.trim();
  const userId = raw.userId.trim();
  const roleId = raw.roleId.trim();
  assertSafeRecordKey(domainId, `${label}.domainId`);
  assertSafeRecordKey(userId, `${label}.userId`);
  assertSafeRecordKey(roleId, `${label}.roleId`);
  return {
    domainId,
    userId,
    roleId,
    ...(typeof raw.orderIndex === 'number' ? { orderIndex: raw.orderIndex } : {}),
    assignedBy: typeof raw.assignedBy === 'string' ? raw.assignedBy : null,
    assignedAt: raw.assignedAt,
  };
}

function validateLoginAllowlistEntryRecord(raw: unknown, idx: number): LoginAllowlistEntryRecord {
  const label = `loginAllowlist[${idx}]`;
  if (
    !isPlainObject(raw) ||
    typeof raw.domainId !== 'string' ||
    raw.domainId.trim().length === 0 ||
    typeof raw.entryType !== 'string' ||
    !VALID_LOGIN_ALLOWLIST_ENTRY_TYPES.has(raw.entryType as LoginAllowlistEntryType) ||
    typeof raw.entryValue !== 'string' ||
    raw.entryValue.trim().length === 0 ||
    (raw.createdBy !== null && raw.createdBy !== undefined && typeof raw.createdBy !== 'string') ||
    typeof raw.createdAt !== 'string' ||
    raw.createdAt.trim().length === 0
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  const domainId = raw.domainId.trim();
  const entryType = raw.entryType as LoginAllowlistEntryType;
  const entryValue = entryType === 'email' ? raw.entryValue.trim().toLowerCase() : raw.entryValue.trim();
  assertSafeRecordKey(domainId, `${label}.domainId`);
  return {
    domainId,
    entryType,
    entryValue,
    createdBy: typeof raw.createdBy === 'string' ? raw.createdBy : null,
    createdAt: raw.createdAt,
  };
}

function validateSavedViewRecord(raw: unknown, idx: number): SavedViewRecord {
  const label = `savedViews[${idx}]`;
  if (
    !isPlainObject(raw) ||
    typeof raw.id !== 'string' ||
    raw.id.trim().length === 0 ||
    (raw.domainId !== undefined && (typeof raw.domainId !== 'string' || raw.domainId.trim().length === 0)) ||
    typeof raw.userId !== 'string' ||
    raw.userId.trim().length === 0 ||
    typeof raw.scope !== 'string' ||
    raw.scope.trim().length === 0 ||
    typeof raw.name !== 'string' ||
    raw.name.trim().length === 0 ||
    !isPlainObject(raw.config) ||
    !isNonNegativeInt(raw.orderIndex) ||
    typeof raw.createdAt !== 'string' ||
    raw.createdAt.trim().length === 0 ||
    typeof raw.updatedAt !== 'string' ||
    raw.updatedAt.trim().length === 0
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  const domainId =
    typeof raw.domainId === 'string' && raw.domainId.trim().length > 0
      ? raw.domainId.trim()
      : DEFAULT_SAVED_VIEW_DOMAIN_ID;
  assertSafeRecordKey(raw.id, `${label}.id`);
  assertSafeRecordKey(domainId, `${label}.domainId`);
  assertSafeJsonValue(raw.config, `${label}.config`);
  return {
    id: raw.id.trim(),
    domainId,
    userId: raw.userId.trim(),
    scope: raw.scope.trim(),
    name: raw.name.trim(),
    config: structuredClone(raw.config),
    orderIndex: raw.orderIndex,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function validatePersistedRuleScopeGroup(raw: unknown, label: string, depth = 1): void {
  if (
    !isPlainObject(raw) ||
    depth > 3 ||
    typeof raw.combinator !== 'string' ||
    !VALID_PERSISTED_RULE_COMBINATORS.has(raw.combinator) ||
    !Array.isArray(raw.conditions)
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  for (let i = 0; i < raw.conditions.length; i += 1) {
    const cond = raw.conditions[i];
    if (
      !isPlainObject(cond) ||
      typeof cond.dimension !== 'string' ||
      !VALID_PERSISTED_RULE_DIMENSIONS.has(cond.dimension) ||
      typeof cond.operator !== 'string' ||
      !VALID_PERSISTED_RULE_OPERATORS.has(cond.operator) ||
      !isStringArray(cond.values)
    ) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.conditions[${i}]`);
    }
  }
  if (raw.groups !== undefined) {
    if (!Array.isArray(raw.groups) || (raw.groups.length > 0 && depth >= 3)) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.groups`);
    }
    for (let i = 0; i < raw.groups.length; i += 1) {
      validatePersistedRuleScopeGroup(raw.groups[i], `${label}.groups[${i}]`, depth + 1);
    }
  }
}

function validatePersistedPageVariableRuleV2(varRule: unknown, label: string): void {
  if (
    !isPlainObject(varRule) ||
    typeof varRule.mode !== 'string' ||
    !VALID_PERSISTED_PAGE_VAR_MODES_V2.has(varRule.mode) ||
    (varRule.allowUnfilteredAll !== undefined &&
      typeof varRule.allowUnfilteredAll !== 'boolean') ||
    (varRule.orgTreeMode !== undefined &&
      (typeof varRule.orgTreeMode !== 'string' ||
        !VALID_PERSISTED_PAGE_ORG_MODES.has(varRule.orgTreeMode))) ||
    (varRule.dynamicBinding !== undefined &&
      (typeof varRule.dynamicBinding !== 'string' ||
        !VALID_PERSISTED_DYNAMIC_BINDINGS.has(varRule.dynamicBinding))) ||
    (varRule.manualValues !== undefined && !isStringArray(varRule.manualValues))
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
}

function validatePersistedPermissionRuleV2(raw: unknown, label: string): asserts raw is PermissionRuleV2 {
  if (
    !isPlainObject(raw) ||
    typeof raw.id !== 'string' ||
    typeof raw.name !== 'string' ||
    (raw.description !== undefined && typeof raw.description !== 'string') ||
    typeof raw.enabled !== 'boolean' ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.updatedAt !== 'string' ||
    !isPlainObject(raw.pageConfigs) ||
    !isPlainObject(raw.dataSourcePolicies)
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  assertSafeRecordKey(raw.id, `${label}.id`);
  validatePersistedRuleScopeGroup(raw.scope, `${label}.scope`, 1);

  if (raw.globalVariants !== undefined) {
    if (!isPlainObject(raw.globalVariants)) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.globalVariants`);
    }
    for (const [varKey, varRule] of Object.entries(raw.globalVariants)) {
      assertSafeRecordKey(varKey, `${label}.globalVariants`);
      validatePersistedPageVariableRuleV2(varRule, `${label}.globalVariants[${varKey}]`);
    }
  }

  for (const [pageId, pageCfg] of Object.entries(raw.pageConfigs)) {
    assertSafeRecordKey(pageId, `${label}.pageConfigs`);
    if (!isPlainObject(pageCfg)) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.pageConfigs[${pageId}]`);
    }
    if (
      pageCfg.variantMode !== undefined &&
      pageCfg.variantMode !== 'inherit' &&
      pageCfg.variantMode !== 'override'
    ) {
      throw new Error(
        `Invalid persisted control-plane state: malformed ${label}.pageConfigs[${pageId}].variantMode`,
      );
    }
    if (pageCfg.variables !== undefined) {
      if (!isPlainObject(pageCfg.variables)) {
        throw new Error(
          `Invalid persisted control-plane state: malformed ${label}.pageConfigs[${pageId}].variables`,
        );
      }
      for (const [varKey, varRule] of Object.entries(pageCfg.variables)) {
        assertSafeRecordKey(varKey, `${label}.pageConfigs[${pageId}].variables`);
        validatePersistedPageVariableRuleV2(
          varRule,
          `${label}.pageConfigs[${pageId}].variables[${varKey}]`,
        );
      }
    }
  }

  for (const [dsKey, dsRule] of Object.entries(raw.dataSourcePolicies)) {
    assertSafeRecordKey(dsKey, `${label}.dataSourcePolicies`);
    if (dsRule !== undefined) {
      validatePersistedDataSourceRule(dsRule, `${label}.dataSourcePolicies[${dsKey}]`);
    }
  }

  if (raw.sourceOrigin !== undefined) {
    if (
      !isPlainObject(raw.sourceOrigin) ||
      typeof raw.sourceOrigin.kind !== 'string' ||
      !VALID_PERSISTED_SOURCE_ORIGIN_KINDS.has(raw.sourceOrigin.kind) ||
      (raw.sourceOrigin.key !== undefined && typeof raw.sourceOrigin.key !== 'string') ||
      (raw.sourceOrigin.label !== undefined && typeof raw.sourceOrigin.label !== 'string') ||
      (raw.sourceOrigin.catalogNormalized !== undefined &&
        typeof raw.sourceOrigin.catalogNormalized !== 'boolean')
    ) {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.sourceOrigin`);
    }
  }
}

function validatePermissionsConfigRecord(raw: unknown, domainId: string): PermissionsPolicyConfig {
  if (
    !isPlainObject(raw) ||
    (raw.schemaVersion !== 1 && raw.schemaVersion !== 2 && raw.schemaVersion !== 3) ||
    typeof raw.updatedAt !== 'string' ||
    !isNullableString(raw.updatedBy) ||
    !isPositiveInt(raw.revision)
  ) {
    throw new Error(
      `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}]`,
    );
  }

  let validatedRoles: PermissionRoleDefinition[] | undefined;
  if (raw.roles !== undefined) {
    if (!Array.isArray(raw.roles)) {
      throw new Error(
        `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}].roles`,
      );
    }
    validatedRoles = [];
    const seenRoleIds = new Set<string>();
    for (let i = 0; i < raw.roles.length; i += 1) {
      const role = raw.roles[i];
      if (
        !isPlainObject(role) ||
        typeof role.id !== 'string' ||
        typeof role.name !== 'string' ||
        (role.description !== undefined && typeof role.description !== 'string') ||
        (role.isBuiltin !== undefined && typeof role.isBuiltin !== 'boolean') ||
        typeof role.createdAt !== 'string' ||
        typeof role.updatedAt !== 'string'
      ) {
        throw new Error(
          `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}].roles[${i}]`,
        );
      }
      assertSafeRecordKey(role.id, `permissionsConfigs[${domainId}].roles[${i}].id`);
      if (seenRoleIds.has(role.id)) {
        throw new Error(
          `Invalid persisted control-plane state: duplicate role id "${role.id}" in permissionsConfigs[${domainId}].roles`,
        );
      }
      seenRoleIds.add(role.id);
      validatedRoles.push({
        id: role.id,
        name: role.name,
        ...(role.description !== undefined ? { description: role.description } : {}),
        ...(role.isBuiltin !== undefined ? { isBuiltin: role.isBuiltin } : {}),
        createdAt: role.createdAt,
        updatedAt: role.updatedAt,
      });
    }
  }

  let validatedUserRoleAssignments: Record<string, string[]> | undefined;
  if (raw.userRoleAssignments !== undefined) {
    if (!isPlainObject(raw.userRoleAssignments)) {
      throw new Error(
        `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}].userRoleAssignments`,
      );
    }
    validatedUserRoleAssignments = {};
    for (const [userId, roleIds] of Object.entries(raw.userRoleAssignments)) {
      assertSafeRecordKey(userId, `permissionsConfigs[${domainId}].userRoleAssignments`);
      if (!isStringArray(roleIds)) {
        throw new Error(
          `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}].userRoleAssignments[${userId}]`,
        );
      }
      validatedUserRoleAssignments[userId] = roleIds;
    }
  }

  const allowlist = raw.loginAllowlist;
  if (
    !isPlainObject(allowlist) ||
    (allowlist.mode !== 'all_org' && allowlist.mode !== 'allowlist') ||
    !isStringArray(allowlist.allowedUserIds) ||
    !isStringArray(allowlist.allowedEmails) ||
    !isStringArray(allowlist.allowedDeptIds)
  ) {
    throw new Error(
      `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}].loginAllowlist`,
    );
  }

  let validatedRules: PermissionRuleV2[] | undefined;
  if (raw.rules !== undefined) {
    if (!Array.isArray(raw.rules)) {
      throw new Error(
        `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}].rules`,
      );
    }
    validatedRules = [];
    const seenRuleIds = new Set<string>();
    for (let i = 0; i < raw.rules.length; i += 1) {
      const ruleEntry: unknown = raw.rules[i];
      validatePersistedPermissionRuleV2(
        ruleEntry,
        `permissionsConfigs[${domainId}].rules[${i}]`,
      );
      if (seenRuleIds.has(ruleEntry.id)) {
        throw new Error(
          `Invalid persisted control-plane state: duplicate rule id "${ruleEntry.id}" in permissionsConfigs[${domainId}].rules`,
        );
      }
      seenRuleIds.add(ruleEntry.id);
      validatedRules.push(ruleEntry);
    }
  }

  const pagePolicies = raw.pagePolicies;
  if (
    !isPlainObject(pagePolicies) ||
    (pagePolicies.roleRules !== undefined && !isPlainObject(pagePolicies.roleRules)) ||
    (pagePolicies.deptRules !== undefined && !isPlainObject(pagePolicies.deptRules)) ||
    (pagePolicies.userOverrides !== undefined && !isPlainObject(pagePolicies.userOverrides))
  ) {
    throw new Error(
      `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}].pagePolicies`,
    );
  }
  const defaultPagePolicy: unknown = pagePolicies.defaultPolicy;
  validatePersistedPagePolicyRule(
    defaultPagePolicy,
    `permissionsConfigs[${domainId}].pagePolicies.defaultPolicy`,
  );
  const validatedPageRoleRules: Record<string, PagePolicyRule> | undefined = isPlainObject(
    pagePolicies.roleRules,
  )
    ? {}
    : undefined;
  if (validatedPageRoleRules && isPlainObject(pagePolicies.roleRules)) {
    for (const [k, v] of Object.entries(pagePolicies.roleRules)) {
      assertSafeRecordKey(k, `permissionsConfigs[${domainId}].pagePolicies.roleRules`);
      validatePersistedPagePolicyRule(
        v,
        `permissionsConfigs[${domainId}].pagePolicies.roleRules[${k}]`,
      );
      validatedPageRoleRules[k] = v;
    }
  }
  const validatedPageDeptRules: Record<string, PagePolicyRule> = {};
  if (isPlainObject(pagePolicies.deptRules)) {
    for (const [k, v] of Object.entries(pagePolicies.deptRules)) {
      assertSafeRecordKey(k, `permissionsConfigs[${domainId}].pagePolicies.deptRules`);
      validatePersistedPagePolicyRule(
        v,
        `permissionsConfigs[${domainId}].pagePolicies.deptRules[${k}]`,
      );
      validatedPageDeptRules[k] = v;
    }
  }
  const validatedPageUserOverrides: Record<string, PagePolicyRule> = {};
  if (isPlainObject(pagePolicies.userOverrides)) {
    for (const [k, v] of Object.entries(pagePolicies.userOverrides)) {
      assertSafeRecordKey(k, `permissionsConfigs[${domainId}].pagePolicies.userOverrides`);
      validatePersistedPagePolicyRule(
        v,
        `permissionsConfigs[${domainId}].pagePolicies.userOverrides[${k}]`,
      );
      validatedPageUserOverrides[k] = v;
    }
  }

  const dsPolicies = raw.dataSourcePolicies;
  if (
    !isPlainObject(dsPolicies) ||
    !isPlainObject(dsPolicies.defaultRules) ||
    (dsPolicies.roleRules !== undefined && !isPlainObject(dsPolicies.roleRules)) ||
    (dsPolicies.deptRules !== undefined && !isPlainObject(dsPolicies.deptRules)) ||
    (dsPolicies.userOverrides !== undefined && !isPlainObject(dsPolicies.userOverrides))
  ) {
    throw new Error(
      `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}].dataSourcePolicies`,
    );
  }
  const validatedDsDefaultRules: Record<string, DataSourceRule> = {};
  for (const [k, v] of Object.entries(dsPolicies.defaultRules)) {
    assertSafeRecordKey(k, `permissionsConfigs[${domainId}].dataSourcePolicies.defaultRules`);
    validatePersistedDataSourceRule(
      v,
      `permissionsConfigs[${domainId}].dataSourcePolicies.defaultRules[${k}]`,
    );
    validatedDsDefaultRules[k] = v;
  }
  const validatedDsRoleRules: Record<string, Record<string, DataSourceRule>> | undefined =
    isPlainObject(dsPolicies.roleRules) ? {} : undefined;
  if (validatedDsRoleRules && isPlainObject(dsPolicies.roleRules)) {
    for (const [scopeKey, ruleMap] of Object.entries(dsPolicies.roleRules)) {
      assertSafeRecordKey(scopeKey, `permissionsConfigs[${domainId}].dataSourcePolicies.roleRules`);
      if (!isPlainObject(ruleMap)) {
        throw new Error(
          `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}].dataSourcePolicies.roleRules[${scopeKey}]`,
        );
      }
      const typedMap: Record<string, DataSourceRule> = {};
      for (const [dsKey, rule] of Object.entries(ruleMap)) {
        assertSafeRecordKey(
          dsKey,
          `permissionsConfigs[${domainId}].dataSourcePolicies.roleRules[${scopeKey}]`,
        );
        if (rule !== undefined) {
          validatePersistedDataSourceRule(
            rule,
            `permissionsConfigs[${domainId}].dataSourcePolicies.roleRules[${scopeKey}][${dsKey}]`,
          );
          typedMap[dsKey] = rule;
        }
      }
      validatedDsRoleRules[scopeKey] = typedMap;
    }
  }
  const validatedDsDeptRules: Record<string, Record<string, DataSourceRule>> = {};
  if (isPlainObject(dsPolicies.deptRules)) {
    for (const [scopeKey, ruleMap] of Object.entries(dsPolicies.deptRules)) {
      assertSafeRecordKey(scopeKey, `permissionsConfigs[${domainId}].dataSourcePolicies.deptRules`);
      if (!isPlainObject(ruleMap)) {
        throw new Error(
          `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}].dataSourcePolicies.deptRules[${scopeKey}]`,
        );
      }
      const typedMap: Record<string, DataSourceRule> = {};
      for (const [dsKey, rule] of Object.entries(ruleMap)) {
        assertSafeRecordKey(
          dsKey,
          `permissionsConfigs[${domainId}].dataSourcePolicies.deptRules[${scopeKey}]`,
        );
        if (rule !== undefined) {
          validatePersistedDataSourceRule(
            rule,
            `permissionsConfigs[${domainId}].dataSourcePolicies.deptRules[${scopeKey}][${dsKey}]`,
          );
          typedMap[dsKey] = rule;
        }
      }
      validatedDsDeptRules[scopeKey] = typedMap;
    }
  }
  const validatedDsUserOverrides: Record<string, Record<string, DataSourceRule>> = {};
  if (isPlainObject(dsPolicies.userOverrides)) {
    for (const [scopeKey, ruleMap] of Object.entries(dsPolicies.userOverrides)) {
      assertSafeRecordKey(
        scopeKey,
        `permissionsConfigs[${domainId}].dataSourcePolicies.userOverrides`,
      );
      if (!isPlainObject(ruleMap)) {
        throw new Error(
          `Invalid persisted control-plane state: malformed permissionsConfigs[${domainId}].dataSourcePolicies.userOverrides[${scopeKey}]`,
        );
      }
      const typedMap: Record<string, DataSourceRule> = {};
      for (const [dsKey, rule] of Object.entries(ruleMap)) {
        assertSafeRecordKey(
          dsKey,
          `permissionsConfigs[${domainId}].dataSourcePolicies.userOverrides[${scopeKey}]`,
        );
        if (rule !== undefined) {
          validatePersistedDataSourceRule(
            rule,
            `permissionsConfigs[${domainId}].dataSourcePolicies.userOverrides[${scopeKey}][${dsKey}]`,
          );
          typedMap[dsKey] = rule;
        }
      }
      validatedDsUserOverrides[scopeKey] = typedMap;
    }
  }
  return normalizePermissionsPolicyConfig({
    schemaVersion: raw.schemaVersion,
    updatedAt: raw.updatedAt,
    updatedBy: raw.updatedBy,
    revision: raw.revision,
    ...(validatedRoles !== undefined ? { roles: validatedRoles } : {}),
    ...(validatedUserRoleAssignments !== undefined
      ? { userRoleAssignments: validatedUserRoleAssignments }
      : {}),
    ...(validatedRules !== undefined ? { rules: validatedRules } : {}),
    loginAllowlist: {
      allowedUserIds: [...allowlist.allowedUserIds],
      allowedEmails: [...allowlist.allowedEmails],
      allowedDeptIds: [...allowlist.allowedDeptIds],
      mode: 'allowlist',
    },
    pagePolicies: {
      defaultPolicy: defaultPagePolicy,
      ...(validatedPageRoleRules !== undefined ? { roleRules: validatedPageRoleRules } : {}),
      deptRules: validatedPageDeptRules,
      userOverrides: validatedPageUserOverrides,
    },
    dataSourcePolicies: {
      defaultRules: validatedDsDefaultRules,
      ...(validatedDsRoleRules !== undefined ? { roleRules: validatedDsRoleRules } : {}),
      deptRules: validatedDsDeptRules,
      userOverrides: validatedDsUserOverrides,
    },
  });
}

const VALID_REPORT_FREQUENCIES = new Set<ReportRoutineFrequency>([
  'hourly',
  'daily',
  'weekdays',
  'weekly',
]);
const VALID_REPORT_TRIGGERS = new Set<ReportRunTrigger>(['manual', 'schedule']);
const VALID_REPORT_STATUSES = new Set<ReportRunStatus>(['success', 'failed', 'skipped']);
const VALID_REPORT_AI_MODES = new Set<ReportRunAiMode>(['llm', 'structured_fallback']);
const VALID_REPORT_DELIVERY_STATUSES = new Set<ReportDeliveryStatus>(['delivered', 'skipped', 'failed']);
const VALID_REPORT_LEASE_STATUSES = new Set<ReportScheduleLeaseStatus>([
  'acquired',
  'completed',
  'failed',
]);

function validateReportRoutineRecord(raw: unknown, index: number): ReportRoutineRecord {
  const label = `reportRoutines[${index}]`;
  if (
    !isPlainObject(raw) ||
    typeof raw.id !== 'string' ||
    raw.id.trim().length === 0 ||
    typeof raw.domainId !== 'string' ||
    raw.domainId.trim().length === 0 ||
    typeof raw.ownerUserId !== 'string' ||
    raw.ownerUserId.trim().length === 0 ||
    typeof raw.name !== 'string' ||
    raw.name.trim().length === 0 ||
    typeof raw.instruction !== 'string' ||
    raw.instruction.trim().length === 0 ||
    !isPlainObject(raw.schedule) ||
    typeof raw.schedule.frequency !== 'string' ||
    !VALID_REPORT_FREQUENCIES.has(raw.schedule.frequency as ReportRoutineFrequency) ||
    typeof raw.schedule.time !== 'string' ||
    (raw.schedule.day !== undefined && !isNonNegativeInt(raw.schedule.day)) ||
    (raw.schedule.timezone !== undefined && typeof raw.schedule.timezone !== 'string') ||
    !isStringArray(raw.sources) ||
    typeof raw.destination !== 'string' ||
    typeof raw.model !== 'string' ||
    typeof raw.enabled !== 'boolean' ||
    !isNullableString(raw.nextRunAt) ||
    !isNullableString(raw.lastRunAt) ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.updatedAt !== 'string'
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  return {
    id: raw.id,
    domainId: raw.domainId,
    ownerUserId: raw.ownerUserId,
    name: raw.name,
    instruction: raw.instruction,
    schedule: {
      frequency: raw.schedule.frequency as ReportRoutineFrequency,
      time: raw.schedule.time,
      ...(raw.schedule.day !== undefined ? { day: raw.schedule.day } : {}),
      ...(raw.schedule.timezone !== undefined ? { timezone: raw.schedule.timezone } : {}),
    },
    sources: [...raw.sources],
    destination: raw.destination,
    model: raw.model,
    enabled: raw.enabled,
    nextRunAt: raw.nextRunAt,
    lastRunAt: raw.lastRunAt,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function validateReportRunRecord(raw: unknown, index: number): ReportRunRecord {
  const label = `reportRuns[${index}]`;
  if (
    !isPlainObject(raw) ||
    typeof raw.runId !== 'string' ||
    raw.runId.trim().length === 0 ||
    typeof raw.routineId !== 'string' ||
    raw.routineId.trim().length === 0 ||
    typeof raw.domainId !== 'string' ||
    raw.domainId.trim().length === 0 ||
    typeof raw.ownerUserId !== 'string' ||
    raw.ownerUserId.trim().length === 0 ||
    typeof raw.trigger !== 'string' ||
    !VALID_REPORT_TRIGGERS.has(raw.trigger as ReportRunTrigger) ||
    typeof raw.status !== 'string' ||
    !VALID_REPORT_STATUSES.has(raw.status as ReportRunStatus) ||
    typeof raw.summary !== 'string' ||
    (raw.snapshot !== null && !isPlainObject(raw.snapshot)) ||
    (raw.analysis !== null && !isPlainObject(raw.analysis)) ||
    typeof raw.aiMode !== 'string' ||
    !VALID_REPORT_AI_MODES.has(raw.aiMode as ReportRunAiMode) ||
    !isNullableString(raw.model) ||
    typeof raw.startedAt !== 'string' ||
    typeof raw.completedAt !== 'string' ||
    !isNonNegativeInt(raw.durationMs) ||
    !isNullableString(raw.error)
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  if (raw.snapshot !== null) {
    assertSafeJsonValue(raw.snapshot, `${label}.snapshot`);
  }
  if (raw.analysis !== null) {
    assertSafeJsonValue(raw.analysis, `${label}.analysis`);
  }
  let delivery: ReportDeliveryResult | null | undefined;
  if (raw.delivery !== undefined) {
    if (raw.delivery === null) {
      delivery = null;
    } else if (
      isPlainObject(raw.delivery) &&
      typeof raw.delivery.channel === 'string' &&
      raw.delivery.channel.trim().length > 0 &&
      typeof raw.delivery.status === 'string' &&
      VALID_REPORT_DELIVERY_STATUSES.has(raw.delivery.status as ReportDeliveryStatus) &&
      typeof raw.delivery.deliveredAt === 'string' &&
      Number.isFinite(Date.parse(raw.delivery.deliveredAt))
    ) {
      assertSafeJsonValue(raw.delivery, `${label}.delivery`);
      delivery = raw.delivery as unknown as ReportDeliveryResult;
    } else {
      throw new Error(`Invalid persisted control-plane state: malformed ${label}.delivery`);
    }
  }
  return {
    runId: raw.runId,
    routineId: raw.routineId,
    domainId: raw.domainId,
    ownerUserId: raw.ownerUserId,
    trigger: raw.trigger as ReportRunTrigger,
    status: raw.status as ReportRunStatus,
    summary: raw.summary,
    snapshot: raw.snapshot as ReportRunRecord['snapshot'],
    analysis: raw.analysis as ReportRunRecord['analysis'],
    ...(delivery !== undefined ? { delivery } : {}),
    aiMode: raw.aiMode as ReportRunAiMode,
    model: raw.model,
    startedAt: raw.startedAt,
    completedAt: raw.completedAt,
    durationMs: raw.durationMs,
    error: raw.error,
  };
}

function validateReportScheduleLeaseRecord(
  raw: unknown,
  index: number,
): ReportScheduleLeaseRecord {
  const label = `reportScheduleLeases[${index}]`;
  if (
    !isPlainObject(raw) ||
    typeof raw.leaseKey !== 'string' ||
    raw.leaseKey.trim().length === 0 ||
    typeof raw.domainId !== 'string' ||
    raw.domainId.trim().length === 0 ||
    typeof raw.routineId !== 'string' ||
    raw.routineId.trim().length === 0 ||
    typeof raw.scheduledSlot !== 'string' ||
    !Number.isFinite(Date.parse(raw.scheduledSlot)) ||
    typeof raw.ownerId !== 'string' ||
    raw.ownerId.trim().length === 0 ||
    (raw.fenceToken !== undefined && !isPositiveInt(raw.fenceToken)) ||
    typeof raw.status !== 'string' ||
    !VALID_REPORT_LEASE_STATUSES.has(raw.status as ReportScheduleLeaseStatus) ||
    typeof raw.acquiredAt !== 'string' ||
    !Number.isFinite(Date.parse(raw.acquiredAt)) ||
    typeof raw.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(raw.expiresAt)) ||
    !isNullableString(raw.completedAt) ||
    (raw.completedAt !== null && !Number.isFinite(Date.parse(raw.completedAt))) ||
    !isNullableString(raw.runId) ||
    !isNullableString(raw.lastError) ||
    typeof raw.updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(raw.updatedAt))
  ) {
    throw new Error(`Invalid persisted control-plane state: malformed ${label}`);
  }
  return {
    leaseKey: raw.leaseKey,
    domainId: raw.domainId,
    routineId: raw.routineId,
    scheduledSlot: new Date(Date.parse(raw.scheduledSlot)).toISOString(),
    ownerId: raw.ownerId,
    fenceToken: raw.fenceToken ?? 1,
    status: raw.status as ReportScheduleLeaseStatus,
    acquiredAt: new Date(Date.parse(raw.acquiredAt)).toISOString(),
    expiresAt: new Date(Date.parse(raw.expiresAt)).toISOString(),
    completedAt: raw.completedAt !== null ? new Date(Date.parse(raw.completedAt)).toISOString() : null,
    runId: raw.runId,
    lastError: raw.lastError,
    updatedAt: new Date(Date.parse(raw.updatedAt)).toISOString(),
  };
}

function assertUniqueKeys<T>(
  items: readonly T[],
  getKey: (item: T) => string,
  label: string,
): void {
  const seen = new Set<string>();
  for (const item of items) {
    const key = getKey(item);
    if (seen.has(key)) {
      throw new Error(`Invalid persisted control-plane state: duplicate ${label} (${key})`);
    }
    seen.add(key);
  }
}

function parseAndValidatePersistedState(
  rawText: string,
  tokenEncryptionKey: Buffer | null,
): InMemoryDurableState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid persisted control-plane state JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error('Invalid persisted control-plane state: expected top-level JSON object');
  }
  if (parsed.schemaVersion !== PERSISTED_SCHEMA_VERSION) {
    throw new Error(
      `Invalid persisted control-plane state: unsupported schemaVersion ${String(parsed.schemaVersion)}`,
    );
  }

  const securityEpoch = validateSecurityEpoch(parsed.securityEpoch);

  if (!Array.isArray(parsed.sessions)) {
    throw new Error('Invalid persisted control-plane state: sessions must be an array');
  }
  const sessions = parsed.sessions.map(validateSessionRecord);
  assertUniqueKeys(sessions, (s) => s.sessionId, 'sessionId');

  const oauthTransactions: PersistedOAuthTransactionRecord[] = [];
  if (parsed.oauthTransactions !== undefined) {
    if (!Array.isArray(parsed.oauthTransactions)) {
      throw new Error('Invalid persisted control-plane state: oauthTransactions must be an array');
    }
    for (const item of parsed.oauthTransactions) {
      oauthTransactions.push(validateOAuthTransactionRecord(item));
    }
    assertUniqueKeys(oauthTransactions, (tx) => tx.state, 'oauthTransaction.state');
  }

  if (!Array.isArray(parsed.departments)) {
    throw new Error('Invalid persisted control-plane state: departments must be an array');
  }
  const departments = parsed.departments.map(validateDepartmentRecord);
  assertUniqueKeys(departments, (d) => d.deptId, 'deptId');

  if (!Array.isArray(parsed.users)) {
    throw new Error('Invalid persisted control-plane state: users must be an array');
  }
  const users = parsed.users.map(validateUserRecord);
  assertUniqueKeys(users, (u) => u.userId, 'userId');

  if (!Array.isArray(parsed.orgCursors)) {
    throw new Error('Invalid persisted control-plane state: orgCursors must be an array');
  }
  const orgCursors = parsed.orgCursors.map(validateOrgCursor);

  if (!isNullableString(parsed.latestCursorProviderId)) {
    throw new Error(
      'Invalid persisted control-plane state: latestCursorProviderId must be string or null',
    );
  }

  if (!isStringArray(parsed.processedOrgEventIds)) {
    throw new Error(
      'Invalid persisted control-plane state: processedOrgEventIds must be an array of strings',
    );
  }

  if (!Array.isArray(parsed.deviceCodes)) {
    throw new Error('Invalid persisted control-plane state: deviceCodes must be an array');
  }
  const deviceCodes = parsed.deviceCodes.map(validateDeviceCodeRecord);
  assertUniqueKeys(deviceCodes, (c) => c.deviceCodeId, 'deviceCodeId');
  assertUniqueKeys(deviceCodes, (c) => c.deviceCodeHash, 'deviceCodeHash');
  assertUniqueKeys(deviceCodes, (c) => c.userCode, 'userCode');

  if (!Array.isArray(parsed.policies)) {
    throw new Error('Invalid persisted control-plane state: policies must be an array');
  }
  const policies = parsed.policies.map(validatePolicyRecord);
  assertUniqueKeys(policies, (p) => p.id, 'policy id');

  if (!Array.isArray(parsed.auditLogs)) {
    throw new Error('Invalid persisted control-plane state: auditLogs must be an array');
  }
  const auditLogs = parsed.auditLogs.map(validateAuditLogRecord);

  const permissionsConfigs: Record<string, PermissionsPolicyConfig> = {};
  if (parsed.permissionsConfigs !== undefined) {
    if (!isPlainObject(parsed.permissionsConfigs)) {
      throw new Error('Invalid persisted control-plane state: permissionsConfigs must be an object');
    }
    for (const [domainId, rawCfg] of Object.entries(parsed.permissionsConfigs)) {
      assertSafeRecordKey(domainId, 'permissionsConfigs');
      Object.defineProperty(permissionsConfigs, domainId, {
        value: validatePermissionsConfigRecord(rawCfg, domainId),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  const hasUserRoleAssignmentsField = parsed.userRoleAssignments !== undefined;
  const userRoleAssignments: UserRoleAssignmentRecord[] = [];
  if (hasUserRoleAssignmentsField) {
    if (!Array.isArray(parsed.userRoleAssignments)) {
      throw new Error('Invalid persisted control-plane state: userRoleAssignments must be an array');
    }
    for (let i = 0; i < parsed.userRoleAssignments.length; i += 1) {
      userRoleAssignments.push(validateUserRoleAssignmentRecord(parsed.userRoleAssignments[i], i));
    }
    assertUniqueKeys(
      userRoleAssignments,
      (row) => `${row.domainId}\u0000${row.userId}\u0000${row.roleId}`,
      'userRoleAssignment key',
    );
  }

  const hasLoginAllowlistField = parsed.loginAllowlist !== undefined;
  const loginAllowlist: LoginAllowlistEntryRecord[] = [];
  if (hasLoginAllowlistField) {
    if (!Array.isArray(parsed.loginAllowlist)) {
      throw new Error('Invalid persisted control-plane state: loginAllowlist must be an array');
    }
    for (let i = 0; i < parsed.loginAllowlist.length; i += 1) {
      loginAllowlist.push(validateLoginAllowlistEntryRecord(parsed.loginAllowlist[i], i));
    }
    assertUniqueKeys(
      loginAllowlist,
      (row) => `${row.domainId}\u0000${row.entryType}\u0000${row.entryValue}`,
      'loginAllowlist key',
    );
  }

  const savedViews: SavedViewRecord[] = [];
  if (parsed.savedViews !== undefined) {
    if (!Array.isArray(parsed.savedViews)) {
      throw new Error('Invalid persisted control-plane state: savedViews must be an array');
    }
    for (let i = 0; i < parsed.savedViews.length; i += 1) {
      savedViews.push(validateSavedViewRecord(parsed.savedViews[i], i));
    }
    assertUniqueKeys(
      savedViews,
      (v) => `${v.domainId ?? DEFAULT_SAVED_VIEW_DOMAIN_ID}\u0000${v.id}`,
      'savedView (domainId, id)',
    );
  }

  const reportRoutines: ReportRoutineRecord[] = [];
  if (parsed.reportRoutines !== undefined) {
    if (!Array.isArray(parsed.reportRoutines)) {
      throw new Error('Invalid persisted control-plane state: reportRoutines must be an array');
    }
    for (let i = 0; i < parsed.reportRoutines.length; i += 1) {
      reportRoutines.push(validateReportRoutineRecord(parsed.reportRoutines[i], i));
    }
    assertUniqueKeys(reportRoutines, (r) => r.id, 'reportRoutine id');
  }

  const reportRuns: ReportRunRecord[] = [];
  if (parsed.reportRuns !== undefined) {
    if (!Array.isArray(parsed.reportRuns)) {
      throw new Error('Invalid persisted control-plane state: reportRuns must be an array');
    }
    for (let i = 0; i < parsed.reportRuns.length; i += 1) {
      reportRuns.push(validateReportRunRecord(parsed.reportRuns[i], i));
    }
    assertUniqueKeys(reportRuns, (r) => r.runId, 'reportRun runId');
  }

  const reportScheduleLeases: ReportScheduleLeaseRecord[] = [];
  if (parsed.reportScheduleLeases !== undefined) {
    if (!Array.isArray(parsed.reportScheduleLeases)) {
      throw new Error('Invalid persisted control-plane state: reportScheduleLeases must be an array');
    }
    const routineDomainById = new Map(reportRoutines.map((r) => [r.id, r.domainId]));
    for (let i = 0; i < parsed.reportScheduleLeases.length; i += 1) {
      const lease = validateReportScheduleLeaseRecord(parsed.reportScheduleLeases[i], i);
      if (routineDomainById.get(lease.routineId) === lease.domainId) {
        reportScheduleLeases.push(lease);
      }
    }
    assertUniqueKeys(reportScheduleLeases, (l) => l.leaseKey, 'reportScheduleLease leaseKey');
    assertUniqueKeys(
      reportScheduleLeases,
      (l) => `${l.routineId}\u0000${l.scheduledSlot}`,
      'reportScheduleLease (routineId, scheduledSlot)',
    );
  }

  const upstreamTokens: Array<readonly [string, UpstreamTokenRecord]> = [];
  if (parsed.upstreamTokensEnc !== undefined) {
    if (!isPlainObject(parsed.upstreamTokensEnc)) {
      throw new Error(
        'Invalid persisted control-plane state: upstreamTokensEnc must be an object',
      );
    }
    const activeSessionIds = new Set(
      sessions.filter((s) => s.status === 'active').map((s) => s.sessionId),
    );
    for (const [sessionId, value] of Object.entries(parsed.upstreamTokensEnc)) {
      if (typeof value !== 'string') {
        throw new Error(
          'Invalid persisted control-plane state: upstreamTokensEnc entries must be strings',
        );
      }
      if (!tokenEncryptionKey || !activeSessionIds.has(sessionId)) {
        continue;
      }
      const decrypted = decryptUpstreamTokensBase64(value, tokenEncryptionKey);
      if (decrypted) {
        upstreamTokens.push([sessionId, decrypted]);
      }
    }
  }

  return {
    securityEpoch,
    sessions,
    upstreamTokens,
    ...(oauthTransactions.length > 0 ? { oauthTransactions } : {}),
    departments,
    users,
    orgCursors,
    latestCursorProviderId: parsed.latestCursorProviderId,
    processedOrgEventIds: parsed.processedOrgEventIds,
    deviceCodes,
    policies,
    ...(Object.keys(permissionsConfigs).length > 0 ? { permissionsConfigs } : {}),
    ...(hasUserRoleAssignmentsField ? { userRoleAssignments } : {}),
    ...(hasLoginAllowlistField ? { loginAllowlist } : {}),
    ...(savedViews.length > 0 ? { savedViews } : {}),
    ...(reportRoutines.length > 0 ? { reportRoutines } : {}),
    ...(reportRuns.length > 0 ? { reportRuns } : {}),
    ...(reportScheduleLeases.length > 0 ? { reportScheduleLeases } : {}),
    auditLogs,
  };
}

function assertRegularFileTargetIfExists(targetPath: string, label: string): boolean {
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return false;
    }
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink ${label}: ${targetPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Refusing non-regular file ${label}: ${targetPath}`);
  }
  return true;
}

function writeAllSync(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) {
      throw new Error('Short write while persisting control-plane state');
    }
    offset += written;
  }
}

export class FileControlPlaneStore extends InMemoryControlPlaneStore {
  readonly filePath: string;
  private readonly tokenEncryptionKey: Buffer | null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: FileControlPlaneStoreOptions) {
    super(options.nowMs ? { nowMs: options.nowMs } : {});
    if (
      typeof options.filePath !== 'string' ||
      options.filePath.includes('\0') ||
      options.filePath.trim().length === 0
    ) {
      throw new Error('FileControlPlaneStore requires a valid non-empty filePath without NUL bytes');
    }
    this.filePath = resolve(options.filePath.trim());
    this.tokenEncryptionKey = deriveTokenEncryptionKey(options.tokenEncryptionSecret);
    this.loadFromDiskIfExists();
  }

  private loadFromDiskIfExists(): void {
    const exists = assertRegularFileTargetIfExists(this.filePath, 'control-plane state file');
    if (!exists) {
      return;
    }
    const rawText = readFileSync(this.filePath, 'utf8');
    const validated = parseAndValidatePersistedState(rawText, this.tokenEncryptionKey);
    this.importDurableState(validated);
  }

  private buildPersistedJson(): PersistedControlPlaneJson {
    const durable = this.exportDurableState();
    let upstreamTokensEnc: Record<string, string> | undefined;
    if (this.tokenEncryptionKey !== null && durable.upstreamTokens.length > 0) {
      upstreamTokensEnc = {};
      for (const [sessionId, record] of durable.upstreamTokens) {
        upstreamTokensEnc[sessionId] = encryptUpstreamTokensBase64(
          record,
          this.tokenEncryptionKey,
        );
      }
    }

    return {
      schemaVersion: PERSISTED_SCHEMA_VERSION,
      securityEpoch: durable.securityEpoch,
      sessions: durable.sessions,
      ...(upstreamTokensEnc !== undefined ? { upstreamTokensEnc } : {}),
      ...(durable.oauthTransactions && durable.oauthTransactions.length > 0
        ? {
            oauthTransactions:
              durable.oauthTransactions.length > MAX_PERSISTED_OAUTH_TRANSACTIONS
                ? durable.oauthTransactions.slice(-MAX_PERSISTED_OAUTH_TRANSACTIONS)
                : durable.oauthTransactions,
          }
        : {}),
      departments: durable.departments,
      users: durable.users,
      orgCursors: durable.orgCursors,
      latestCursorProviderId: durable.latestCursorProviderId,
      processedOrgEventIds: durable.processedOrgEventIds,
      deviceCodes: durable.deviceCodes,
      policies: durable.policies,
      ...(durable.permissionsConfigs && Object.keys(durable.permissionsConfigs).length > 0
        ? {
            permissionsConfigs: durable.permissionsConfigs,
            userRoleAssignments: durable.userRoleAssignments ?? [],
            loginAllowlist: durable.loginAllowlist ?? [],
          }
        : {
            ...(durable.userRoleAssignments && durable.userRoleAssignments.length > 0
              ? { userRoleAssignments: durable.userRoleAssignments }
              : {}),
            ...(durable.loginAllowlist && durable.loginAllowlist.length > 0
              ? { loginAllowlist: durable.loginAllowlist }
              : {}),
          }),
      ...(durable.savedViews && durable.savedViews.length > 0
        ? { savedViews: durable.savedViews }
        : {}),
      ...(durable.reportRoutines && durable.reportRoutines.length > 0
        ? { reportRoutines: durable.reportRoutines }
        : {}),
      ...(durable.reportRuns && durable.reportRuns.length > 0
        ? { reportRuns: durable.reportRuns }
        : {}),
      ...(durable.reportScheduleLeases && durable.reportScheduleLeases.length > 0
        ? { reportScheduleLeases: durable.reportScheduleLeases.slice(0, MAX_PERSISTED_REPORT_LEASES) }
        : {}),
      auditLogs: durable.auditLogs.slice(-MAX_PERSISTED_AUDIT_LOGS),
    };
  }

  private persistStateSync(): void {
    const targetDir = dirname(this.filePath);
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const dirStat = lstatSync(targetDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Refusing control-plane state directory symlink/non-directory: ${targetDir}`);
    }
    if (basename(targetDir) === '_platform') {
      chmodSync(targetDir, 0o700);
    }

    assertRegularFileTargetIfExists(this.filePath, 'control-plane state file');

    const payload = Buffer.from(`${JSON.stringify(this.buildPersistedJson(), null, 2)}\n`, 'utf8');
    const tmpPath = join(
      targetDir,
      `.${basename(this.filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
    );

    let fd: number | null = null;
    try {
      const openFlags =
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
      fd = openSync(tmpPath, openFlags, 0o600);
      const tmpStat = lstatSync(tmpPath);
      if (tmpStat.isSymbolicLink() || !tmpStat.isFile()) {
        throw new Error(`Refusing symlink temp control-plane state file: ${tmpPath}`);
      }
      writeAllSync(fd, payload);
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      chmodSync(tmpPath, 0o600);
      assertRegularFileTargetIfExists(this.filePath, 'control-plane state file');
      renameSync(tmpPath, this.filePath);
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
        }
      }
      try {
        unlinkSync(tmpPath);
      } catch {
      }
      throw err;
    }
  }

  private runPersistedMutation<T>(
    fn: () => Promise<T>,
    shouldPersist: (result: T) => boolean = () => true,
  ): Promise<T> {
    const run = async (): Promise<T> => {
      const rollbackSnapshot = this.exportDurableState();
      try {
        const result = await fn();
        if (shouldPersist(result)) {
          this.persistStateSync();
        }
        return result;
      } catch (err) {
        this.importDurableState(rollbackSnapshot);
        throw err;
      }
    };
    const task = this.writeChain.then(run, run);
    this.writeChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  override bumpSecurityEpoch(input: BumpSecurityEpochInput): Promise<BumpSecurityEpochResult> {
    return this.runPersistedMutation(() => super.bumpSecurityEpoch(input));
  }

  override triggerKillSwitch(input: TriggerKillSwitchInput): Promise<TriggerKillSwitchResult> {
    return this.runPersistedMutation(() => super.triggerKillSwitch(input));
  }

  override clearKillSwitch(input: ClearKillSwitchInput): Promise<SecurityEpochState> {
    return this.runPersistedMutation(() => super.clearKillSwitch(input));
  }

  override bumpPolicyRevision(actorUserId: string, reason?: string): Promise<SecurityEpochState> {
    return this.runPersistedMutation(() => super.bumpPolicyRevision(actorUserId, reason));
  }

  override upsertDepartment(record: OrgDirectoryDepartmentRecord): Promise<void> {
    return this.runPersistedMutation(() => super.upsertDepartment(record));
  }

  override upsertUser(record: OrgDirectoryUserRecord): Promise<void> {
    return this.runPersistedMutation(() => super.upsertUser(record));
  }

  override setOrgCursor(cursor: OrgSyncCursor | null, providerId?: string): Promise<void> {
    return this.runPersistedMutation(() => super.setOrgCursor(cursor, providerId));
  }

  override recordProcessedOrgEvent(
    eventId: string,
    providerId?: string,
    eventType?: string,
  ): Promise<void> {
    return this.runPersistedMutation(
      () => super.recordProcessedOrgEvent(eventId, providerId, eventType),
      () => Boolean(eventId),
    );
  }

  override createSession(session: PersistedSessionRecord): Promise<void> {
    return this.runPersistedMutation(() => super.createSession(session));
  }

  override extendSession(sessionId: string, expiresAtMs: number): Promise<boolean> {
    return this.runPersistedMutation(async () => {
      const before = await super.getSession(sessionId);
      const updated = await super.extendSession(sessionId, expiresAtMs);
      const after = updated ? await super.getSession(sessionId) : null;
      return {
        updated,
        changed: Boolean(updated && before && after && after.expiresAtMs !== before.expiresAtMs),
      };
    }, (res) => res.changed).then((res) => res.updated);
  }

  override revokeSession(sessionId: string, reason?: string): Promise<boolean> {
    return this.runPersistedMutation(
      () => super.revokeSession(sessionId, reason),
      (revoked) => revoked,
    );
  }

  override revokeUserSessions(userId: string, reason?: string): Promise<number> {
    return this.runPersistedMutation(
      () => super.revokeUserSessions(userId, reason),
      (count) => count > 0,
    );
  }

  override revokeAllSessions(reason?: string): Promise<number> {
    return this.runPersistedMutation(
      () => super.revokeAllSessions(reason),
      (count) => count > 0,
    );
  }

  override syncUserSessions(
    userId: string,
    patch: SyncUserSessionsPatch,
    permHash: string,
  ): Promise<number> {
    return this.runPersistedMutation(
      () => super.syncUserSessions(userId, patch, permHash),
      (count) => count > 0,
    );
  }

  override setUpstreamTokens(sessionId: string, record: UpstreamTokenRecord): Promise<void> {
    return this.runPersistedMutation(async () => {
      const session = await super.getSession(sessionId);
      await super.setUpstreamTokens(sessionId, record);
      return Boolean(session && session.status === 'active');
    }, (persisted) => persisted).then(() => undefined);
  }

  override compareAndSwapUpstreamTokens(
    sessionId: string,
    expectedVersion: number,
    nextRecord: UpstreamTokenRecord,
  ): Promise<boolean> {
    return this.runPersistedMutation(
      () => super.compareAndSwapUpstreamTokens(sessionId, expectedVersion, nextRecord),
      (swapped) => swapped,
    );
  }

  override createOAuthTransaction(
    record: PersistedOAuthTransactionRecord,
    nowMs?: number,
  ): Promise<void> {
    return this.runPersistedMutation(() => super.createOAuthTransaction(record, nowMs));
  }

  override consumeOAuthTransaction(
    state: string,
    bindTokenHash: string,
    nowMs?: number,
  ): Promise<OAuthTransaction | null> {
    return this.runPersistedMutation(
      () => super.consumeOAuthTransaction(state, bindTokenHash, nowMs),
      (consumed) => consumed !== null,
    );
  }

  override createDeviceCode(record: DeviceCodeRecord): Promise<void> {
    return this.runPersistedMutation(() => super.createDeviceCode(record));
  }

  override approveDeviceCode(
    userCode: string,
    approvedUserId: string,
    nowMs?: number,
  ): Promise<DeviceCodeDecisionResult> {
    return this.runPersistedMutation(
      () => super.approveDeviceCode(userCode, approvedUserId, nowMs),
      (res) => res.updated || res.reason === 'expired',
    );
  }

  override denyDeviceCode(userCode: string, nowMs?: number): Promise<DeviceCodeDecisionResult> {
    return this.runPersistedMutation(
      () => super.denyDeviceCode(userCode, nowMs),
      (res) => res.updated || res.reason === 'expired',
    );
  }

  override pollDeviceCode(
    deviceCodeHash: string,
    clientId: string,
    nowMs?: number,
  ): Promise<DeviceCodePollOutcome> {
    return this.runPersistedMutation(
      () => super.pollDeviceCode(deviceCodeHash, clientId, nowMs),
      (res) =>
        res.outcome === 'authorization_pending' ||
        res.outcome === 'slow_down' ||
        res.outcome === 'consumed' ||
        res.outcome === 'expired_token',
    );
  }

  override upsertPolicy(
    policy: StoredCerbosPolicyRecord,
    actorUserId?: string,
  ): Promise<SecurityEpochState> {
    return this.runPersistedMutation(() => super.upsertPolicy(policy, actorUserId));
  }

  override deletePolicy(id: string, actorUserId?: string): Promise<boolean> {
    return this.runPersistedMutation(
      () => super.deletePolicy(id, actorUserId),
      (deleted) => deleted,
    );
  }

  override savePermissionsConfig(
    domainId: string,
    config: PermissionsPolicyConfig,
    actorUserId: string,
    reason?: string,
  ): Promise<{ readonly config: PermissionsPolicyConfig; readonly epochState: SecurityEpochState }> {
    return this.runPersistedMutation(() =>
      super.savePermissionsConfig(domainId, config, actorUserId, reason),
    );
  }

  override savePermissionsPolicyMetadata(
    input: SavePermissionsPolicyMetadataInput,
  ): Promise<{ readonly config: PermissionsPolicyConfig; readonly epochState: SecurityEpochState }> {
    return this.runPersistedMutation(() => super.savePermissionsPolicyMetadata(input));
  }

  override setUserRoleAssignment(
    input: SetUserRoleAssignmentInput,
  ): Promise<SetUserRoleAssignmentResult> {
    return this.runPersistedMutation(() => super.setUserRoleAssignment(input));
  }

  override deleteUserRoleAssignment(
    input: DeleteUserRoleAssignmentInput,
  ): Promise<DeleteUserRoleAssignmentResult> {
    return this.runPersistedMutation(() => super.deleteUserRoleAssignment(input));
  }

  override upsertLoginAllowlistEntry(
    input: UpsertLoginAllowlistEntryInput,
  ): Promise<UpsertLoginAllowlistEntryResult> {
    return this.runPersistedMutation(() => super.upsertLoginAllowlistEntry(input));
  }

  override deleteLoginAllowlistEntry(
    input: DeleteLoginAllowlistEntryInput,
  ): Promise<DeleteLoginAllowlistEntryResult> {
    return this.runPersistedMutation(() => super.deleteLoginAllowlistEntry(input));
  }

  override appendAuditLog(entry: NewPermAuditLogEntry): Promise<PermAuditLogRecord> {
    return this.runPersistedMutation(() => super.appendAuditLog(entry));
  }

  override upsertSavedView(input: UpsertSavedViewInput): Promise<SavedViewRecord> {
    return this.runPersistedMutation(() => super.upsertSavedView(input));
  }

  override deleteSavedView(
    userId: string,
    id: string,
    domainId?: string,
  ): Promise<DeleteSavedViewResult> {
    return this.runPersistedMutation(
      () => super.deleteSavedView(userId, id, domainId),
      (res) => res.deleted,
    );
  }

  override reorderSavedViews(
    userId: string,
    scope: string,
    orderedIds: readonly string[],
    domainId?: string,
  ): Promise<readonly SavedViewRecord[]> {
    return this.runPersistedMutation(() =>
      super.reorderSavedViews(userId, scope, orderedIds, domainId),
    );
  }

  override upsertReportRoutine(input: UpsertReportRoutineInput): Promise<ReportRoutineRecord> {
    return this.runPersistedMutation(() => super.upsertReportRoutine(input));
  }

  override deleteReportRoutine(
    ownerUserId: string,
    domainId: string,
    id: string,
  ): Promise<DeleteReportRoutineResult> {
    return this.runPersistedMutation(
      () => super.deleteReportRoutine(ownerUserId, domainId, id),
      (res) => res.deleted,
    );
  }

  override createReportRun(record: ReportRunRecord): Promise<ReportRunRecord> {
    return this.runPersistedMutation(() => super.createReportRun(record));
  }

  override recordReportRoutineRun(
    record: ReportRunRecord,
    resolveNextRunAt: (latest: ReportRoutineRecord) => string | null,
    leaseGuard?: ReportLeaseFenceGuard,
  ): Promise<RecordReportRoutineRunResult> {
    return this.runPersistedMutation(
      () => super.recordReportRoutineRun(record, resolveNextRunAt, leaseGuard),
      (res) => res.recorded,
    );
  }

  override advanceReportRoutineSchedule(
    ownerUserId: string,
    domainId: string,
    routineId: string,
    lastRunAt: string | null,
    resolveNextRunAt: (latest: ReportRoutineRecord) => string | null,
    expectedNextRunAt?: string | null,
  ): Promise<ReportRoutineRecord | null> {
    return this.runPersistedMutation(
      () =>
        super.advanceReportRoutineSchedule(
          ownerUserId,
          domainId,
          routineId,
          lastRunAt,
          resolveNextRunAt,
          expectedNextRunAt,
        ),
      (res) => res !== null,
    );
  }

  override tryAcquireReportLease(input: AcquireReportLeaseInput): Promise<AcquireReportLeaseResult> {
    return this.runPersistedMutation(
      () => super.tryAcquireReportLease(input),
      (res) => res.acquired,
    );
  }

  override completeReportLease(
    input: CompleteReportLeaseInput,
  ): Promise<ReportScheduleLeaseRecord | null> {
    return this.runPersistedMutation(
      () => super.completeReportLease(input),
      (res) => res !== null,
    );
  }

  override releaseReportLease(
    leaseKey: string,
    ownerId: string,
    fenceToken?: number,
  ): Promise<boolean> {
    return this.runPersistedMutation(
      () => super.releaseReportLease(leaseKey, ownerId, fenceToken),
      (released) => released,
    );
  }
}
