import {
  ERROR_CODES,
  type AcquireReportLeaseInput,
  type AcquireReportLeaseResult,
  type AuthClientType,
  type AuthProviderId,
  type AuthUserIdentity,
  type CompleteReportLeaseInput,
  type ControlReleasePointerRecord,
  type DailyReportArchiveRecord,
  type DeviceCodeRecord,
  type EtlBatchAuditRecord,
  type EtlFieldBindingRecord,
  type LakeReleaseVersionRecord,
  type LoginAllowlistEntryRecord,
  type LoginAllowlistEntryType,
  type NewPermAuditLogEntry,
  type OrgDirectoryDepartmentRecord,
  type OrgDirectoryUserRecord,
  type OrgSyncCursor,
  type PermAuditChannel,
  type PermAuditLogRecord,
  type PermissionsPolicyConfig,
  type PromoteReleasePointerInput,
  type ReleasePointerHistoryRecord,
  type ReportLeaseFenceGuard,
  type ReportRoutineRecord,
  type ReportRunRecord,
  type ReportScheduleLeaseRecord,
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
import type { SyncUserSessionsPatch, UpstreamTokenRecord } from '../auth/session-store.ts';

export class ImmutableVersionConflictError extends Error {
  readonly code = ERROR_CODES.IMMUTABLE_VERSION_CONFLICT;

  constructor(domainId: string, dataVersion: string) {
    super(`Immutable lake release version already exists: ${domainId}/${dataVersion}`);
    this.name = 'ImmutableVersionConflictError';
  }
}

export class ReleasePointerConflictError extends Error {
  readonly code = ERROR_CODES.CONTROL_PLANE_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'ReleasePointerConflictError';
  }
}

export class SavedViewOwnershipError extends Error {
  readonly code = ERROR_CODES.FORBIDDEN;

  constructor(message = 'Saved view belongs to another user') {
    super(message);
    this.name = 'SavedViewOwnershipError';
  }
}

export class SavedViewNotFoundError extends Error {
  readonly code = ERROR_CODES.SAVED_VIEW_NOT_FOUND;

  constructor(message = 'Saved view not found') {
    super(message);
    this.name = 'SavedViewNotFoundError';
  }
}

export type DeleteSavedViewResult =
  | { readonly deleted: true }
  | { readonly deleted: false; readonly reason: 'not_found' | 'forbidden' };

export class ReportRoutineOwnershipError extends Error {
  readonly code = ERROR_CODES.FORBIDDEN;

  constructor(message = 'Report routine belongs to another user') {
    super(message);
    this.name = 'ReportRoutineOwnershipError';
  }
}

export class ReportRoutineNotFoundError extends Error {
  readonly code = ERROR_CODES.REPORT_ROUTINE_NOT_FOUND;

  constructor(message = 'Report routine not found') {
    super(message);
    this.name = 'ReportRoutineNotFoundError';
  }
}

export type DeleteReportRoutineResult =
  | { readonly deleted: true }
  | { readonly deleted: false; readonly reason: 'not_found' | 'forbidden' };

export interface ReportRunListFilter {
  readonly domainId: string;
  readonly ownerUserId: string;
  readonly routineId?: string;
  readonly limit?: number;
}

export interface RecordReportRoutineRunResult {
  readonly recorded: boolean;
  readonly routine: ReportRoutineRecord | null;
  readonly run: ReportRunRecord | null;
}

export interface PersistedSessionRecord {
  readonly sessionId: string;
  readonly userId: string;
  readonly providerId: AuthProviderId;
  readonly clientType?: AuthClientType;
  readonly deviceCodeId?: string | null;
  readonly user: AuthUserIdentity;
  readonly status: 'active' | 'revoked';
  readonly securityEpoch: number;
  readonly permVersion: number;
  readonly permHash: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly revokedAtMs?: number | null;
  readonly revokeReason?: string | null;
}

export type DeviceCodePollOutcome =
  | { readonly outcome: 'not_found' }
  | { readonly outcome: 'client_mismatch' }
  | { readonly outcome: 'authorization_pending'; readonly intervalSec: number }
  | { readonly outcome: 'slow_down'; readonly intervalSec: number }
  | { readonly outcome: 'expired_token' }
  | { readonly outcome: 'access_denied' }
  | { readonly outcome: 'already_consumed' }
  | { readonly outcome: 'consumed'; readonly record: DeviceCodeRecord };

export interface DeviceCodeDecisionResult {
  readonly updated: boolean;
  readonly record: DeviceCodeRecord | null;
  readonly reason?: 'not_found' | 'expired' | 'already_decided';
}

export interface TriggerKillSwitchInput {
  readonly actorUserId: string;
  readonly reason: string;
  readonly disableMcp?: boolean;
}

export interface TriggerKillSwitchResult extends SecurityEpochState {
  readonly revokedSessions: number;
}

export interface ClearKillSwitchInput {
  readonly actorUserId: string;
  readonly reason?: string;
  readonly enableMcp?: boolean;
}

export interface BumpSecurityEpochInput {
  readonly actorUserId: string;
  readonly reason: string;
  readonly revokeSessions?: boolean;
  readonly expireDeviceCodes?: boolean;
}

export interface BumpSecurityEpochResult extends SecurityEpochState {
  readonly previousEpoch: number;
  readonly revokedSessions: number;
  readonly expiredDeviceCodes: number;
}

export interface AuditLogFilter {
  readonly limit?: number;
  readonly actorUserId?: string;
  readonly targetUserId?: string;
  readonly eventAction?: string;
  readonly channel?: PermAuditChannel;
}

export interface DailyReportFilter {
  readonly domainId?: string;
  readonly reportDate?: string;
  readonly deptId?: string;
  readonly reportType?: 'DAILY' | 'MTD';
  readonly limit?: number;
}

export class LastAdminLockoutError extends Error {
  readonly code = 'LAST_ADMIN_LOCKOUT_FORBIDDEN' as const;

  constructor(message = 'Cannot remove the last remaining administrator') {
    super(message);
    this.name = 'LastAdminLockoutError';
  }
}

export interface LastAdminGuardInput {
  readonly adminRoleId: string;
  readonly activeProtectedAdminCount: number;
  readonly inactiveUserIdsLower?: readonly string[];
}

export interface UserRoleAssignmentLookupResult {
  readonly userId: string;
  readonly roleIds: readonly string[];
  readonly hasExplicitAssignment: boolean;
}

export interface SetUserRoleAssignmentInput {
  readonly domainId: string;
  readonly userId: string;
  readonly roleIds: readonly string[];
  readonly aliasUserIdsToClear?: readonly string[];
  readonly actorUserId: string;
  readonly reason?: string;
  readonly initialConfigIfMissing?: PermissionsPolicyConfig;
  readonly guardLastAdmin?: LastAdminGuardInput;
}

export interface SetUserRoleAssignmentResult {
  readonly userId: string;
  readonly roleIds: readonly string[];
  readonly epochState: SecurityEpochState;
}

export interface DeleteUserRoleAssignmentInput {
  readonly domainId: string;
  readonly userId: string;
  readonly aliasUserIdsToClear?: readonly string[];
  readonly actorUserId: string;
  readonly reason?: string;
  readonly initialConfigIfMissing?: PermissionsPolicyConfig;
  readonly guardLastAdmin?: LastAdminGuardInput;
}

export interface DeleteUserRoleAssignmentResult {
  readonly userId: string;
  readonly deleted: boolean;
  readonly epochState: SecurityEpochState;
}

export interface SavePermissionsPolicyMetadataInput {
  readonly domainId: string;
  readonly config: PermissionsPolicyConfig;
  readonly actorUserId: string;
  readonly reason?: string;
  readonly removedRoleId?: string;
}

export interface LoginAllowlistPageOptions {
  readonly entryType?: LoginAllowlistEntryType;
  readonly limit?: number;
  readonly offset?: number;
}

export interface LoginAllowlistPageResult {
  readonly entries: readonly LoginAllowlistEntryRecord[];
  readonly total: number;
}

export interface LoginAllowlistMatchCandidates {
  readonly userIds?: readonly string[];
  readonly emails?: readonly string[];
  readonly deptIds?: readonly string[];
}

export interface UpsertLoginAllowlistEntryInput {
  readonly domainId: string;
  readonly entryType: LoginAllowlistEntryType;
  readonly entryValue: string;
  readonly actorUserId: string;
  readonly reason?: string;
  readonly initialConfigIfMissing?: PermissionsPolicyConfig;
}

export interface UpsertLoginAllowlistEntryResult {
  readonly entry: LoginAllowlistEntryRecord;
  readonly created: boolean;
  readonly epochState: SecurityEpochState;
}

export interface DeleteLoginAllowlistEntryInput {
  readonly domainId: string;
  readonly entryType: LoginAllowlistEntryType;
  readonly entryValue: string;
  readonly actorUserId: string;
  readonly reason?: string;
  readonly initialConfigIfMissing?: PermissionsPolicyConfig;
}

export interface DeleteLoginAllowlistEntryResult {
  readonly entryType: LoginAllowlistEntryType;
  readonly entryValue: string;
  readonly deleted: boolean;
  readonly epochState: SecurityEpochState;
}

export interface ControlPlaneStore {
  getSecurityEpoch(): Promise<SecurityEpochState>;
  bumpSecurityEpoch(input: BumpSecurityEpochInput): Promise<BumpSecurityEpochResult>;
  triggerKillSwitch(input: TriggerKillSwitchInput): Promise<TriggerKillSwitchResult>;
  clearKillSwitch(input: ClearKillSwitchInput): Promise<SecurityEpochState>;
  bumpPolicyRevision(actorUserId: string, reason?: string): Promise<SecurityEpochState>;

  upsertDepartment(record: OrgDirectoryDepartmentRecord): Promise<void>;
  listDepartments(): Promise<readonly OrgDirectoryDepartmentRecord[]>;
  upsertUser(record: OrgDirectoryUserRecord): Promise<void>;
  getUser(userId: string): Promise<OrgDirectoryUserRecord | null>;
  getUserByExternalSubject(
    externalProvider: string,
    externalSubjectId: string,
  ): Promise<OrgDirectoryUserRecord | null>;
  listUsers(): Promise<readonly OrgDirectoryUserRecord[]>;
  getOrgCursor(providerId?: string): Promise<OrgSyncCursor | null>;
  setOrgCursor(cursor: OrgSyncCursor | null, providerId?: string): Promise<void>;
  hasProcessedOrgEvent(eventId: string): Promise<boolean>;
  recordProcessedOrgEvent(
    eventId: string,
    providerId?: string,
    eventType?: string,
  ): Promise<void>;
  listProcessedOrgEventIds(): Promise<readonly string[]>;

  createSession(session: PersistedSessionRecord): Promise<void>;
  extendSession(sessionId: string, expiresAtMs: number): Promise<boolean>;
  getSession(sessionId: string): Promise<PersistedSessionRecord | null>;
  getLatestUserSession(
    userId: string,
    clientType?: AuthClientType,
  ): Promise<PersistedSessionRecord | null>;
  listUserSessions(
    userId: string,
    clientType?: AuthClientType,
  ): Promise<readonly PersistedSessionRecord[]>;
  listActiveSessions(): Promise<readonly PersistedSessionRecord[]>;
  revokeSession(sessionId: string, reason?: string): Promise<boolean>;
  revokeUserSessions(userId: string, reason?: string): Promise<number>;
  revokeAllSessions(reason?: string): Promise<number>;
  syncUserSessions(
    userId: string,
    patch: SyncUserSessionsPatch,
    permHash: string,
  ): Promise<number>;
  setUpstreamTokens(sessionId: string, record: UpstreamTokenRecord): Promise<void>;
  getUpstreamTokens(sessionId: string): Promise<UpstreamTokenRecord | null>;
  compareAndSwapUpstreamTokens(
    sessionId: string,
    expectedVersion: number,
    nextRecord: UpstreamTokenRecord,
  ): Promise<boolean>;

  createOAuthTransaction(record: PersistedOAuthTransactionRecord, nowMs?: number): Promise<void>;
  consumeOAuthTransaction(
    state: string,
    bindTokenHash: string,
    nowMs?: number,
  ): Promise<OAuthTransaction | null>;

  createDeviceCode(record: DeviceCodeRecord): Promise<void>;
  getDeviceCodeByHash(deviceCodeHash: string): Promise<DeviceCodeRecord | null>;
  getDeviceCodeByUserCode(userCode: string): Promise<DeviceCodeRecord | null>;
  approveDeviceCode(
    userCode: string,
    approvedUserId: string,
    nowMs?: number,
  ): Promise<DeviceCodeDecisionResult>;
  denyDeviceCode(userCode: string, nowMs?: number): Promise<DeviceCodeDecisionResult>;
  pollDeviceCode(
    deviceCodeHash: string,
    clientId: string,
    nowMs?: number,
  ): Promise<DeviceCodePollOutcome>;

  upsertPolicy(
    policy: StoredCerbosPolicyRecord,
    actorUserId?: string,
  ): Promise<SecurityEpochState>;
  listPolicies(domainId?: string): Promise<readonly StoredCerbosPolicyRecord[]>;
  deletePolicy(id: string, actorUserId?: string): Promise<boolean>;

  getPermissionsConfig(domainId: string): Promise<PermissionsPolicyConfig | null>;
  getPermissionsPolicyMetadata(domainId: string): Promise<PermissionsPolicyConfig | null>;
  savePermissionsConfig(
    domainId: string,
    config: PermissionsPolicyConfig,
    actorUserId: string,
    reason?: string,
  ): Promise<{ readonly config: PermissionsPolicyConfig; readonly epochState: SecurityEpochState }>;
  savePermissionsPolicyMetadata(
    input: SavePermissionsPolicyMetadataInput,
  ): Promise<{ readonly config: PermissionsPolicyConfig; readonly epochState: SecurityEpochState }>;
  listUserRoleAssignments(domainId: string): Promise<readonly UserRoleAssignmentRecord[]>;
  listRoleMemberUserIds(domainId: string, roleId: string): Promise<readonly string[]>;
  listLoginAllowlistEntries(domainId: string): Promise<readonly LoginAllowlistEntryRecord[]>;
  listLoginAllowlistPage(
    domainId: string,
    options?: LoginAllowlistPageOptions,
  ): Promise<LoginAllowlistPageResult>;
  hasLoginAllowlistMatch(
    domainId: string,
    candidates: LoginAllowlistMatchCandidates,
  ): Promise<boolean>;
  getUserRoleAssignment(domainId: string, userId: string): Promise<UserRoleAssignmentLookupResult>;
  setUserRoleAssignment(input: SetUserRoleAssignmentInput): Promise<SetUserRoleAssignmentResult>;
  deleteUserRoleAssignment(
    input: DeleteUserRoleAssignmentInput,
  ): Promise<DeleteUserRoleAssignmentResult>;
  upsertLoginAllowlistEntry(
    input: UpsertLoginAllowlistEntryInput,
  ): Promise<UpsertLoginAllowlistEntryResult>;
  deleteLoginAllowlistEntry(
    input: DeleteLoginAllowlistEntryInput,
  ): Promise<DeleteLoginAllowlistEntryResult>;

  getReleasePointer(domainId: string): Promise<ControlReleasePointerRecord | null>;
  upsertReleasePointer(pointer: ControlReleasePointerRecord): Promise<void>;
  registerLakeReleaseVersion(record: LakeReleaseVersionRecord): Promise<void>;
  getLakeReleaseVersion(
    domainId: string,
    dataVersion: string,
  ): Promise<LakeReleaseVersionRecord | null>;
  listLakeReleaseVersions(
    domainId: string,
    limit?: number,
  ): Promise<readonly LakeReleaseVersionRecord[]>;
  promoteReleasePointer(input: PromoteReleasePointerInput): Promise<ControlReleasePointerRecord>;
  rollbackReleasePointer(input: RollbackReleasePointerInput): Promise<ControlReleasePointerRecord>;
  listReleasePointerHistory(
    domainId: string,
    limit?: number,
  ): Promise<readonly ReleasePointerHistoryRecord[]>;
  upsertFieldBinding(binding: EtlFieldBindingRecord): Promise<void>;
  listFieldBindings(domainId?: string): Promise<readonly EtlFieldBindingRecord[]>;
  upsertBatchAudit(audit: EtlBatchAuditRecord): Promise<void>;
  listBatchAudits(domainId?: string, limit?: number): Promise<readonly EtlBatchAuditRecord[]>;
  upsertDailyReport(report: DailyReportArchiveRecord): Promise<DailyReportArchiveRecord>;
  listDailyReports(filter?: DailyReportFilter): Promise<readonly DailyReportArchiveRecord[]>;

  appendAuditLog(entry: NewPermAuditLogEntry): Promise<PermAuditLogRecord>;
  listAuditLogs(filter?: AuditLogFilter): Promise<readonly PermAuditLogRecord[]>;

  listSavedViews(
    userId: string,
    scope?: string,
    domainId?: string,
  ): Promise<readonly SavedViewRecord[]>;
  getSavedView(id: string, domainId?: string): Promise<SavedViewRecord | null>;
  upsertSavedView(input: UpsertSavedViewInput): Promise<SavedViewRecord>;
  deleteSavedView(
    userId: string,
    id: string,
    domainId?: string,
  ): Promise<DeleteSavedViewResult>;
  reorderSavedViews(
    userId: string,
    scope: string,
    orderedIds: readonly string[],
    domainId?: string,
  ): Promise<readonly SavedViewRecord[]>;

  listReportRoutines(domainId: string, ownerUserId: string): Promise<readonly ReportRoutineRecord[]>;
  listDueReportRoutines(domainId: string, nowIso: string): Promise<readonly ReportRoutineRecord[]>;
  getReportRoutine(id: string): Promise<ReportRoutineRecord | null>;
  upsertReportRoutine(input: UpsertReportRoutineInput): Promise<ReportRoutineRecord>;
  deleteReportRoutine(
    ownerUserId: string,
    domainId: string,
    id: string,
  ): Promise<DeleteReportRoutineResult>;
  createReportRun(record: ReportRunRecord): Promise<ReportRunRecord>;
  recordReportRoutineRun(
    record: ReportRunRecord,
    resolveNextRunAt: (latest: ReportRoutineRecord) => string | null,
    leaseGuard?: ReportLeaseFenceGuard,
  ): Promise<RecordReportRoutineRunResult>;
  advanceReportRoutineSchedule(
    ownerUserId: string,
    domainId: string,
    routineId: string,
    lastRunAt: string | null,
    resolveNextRunAt: (latest: ReportRoutineRecord) => string | null,
    expectedNextRunAt?: string | null,
  ): Promise<ReportRoutineRecord | null>;
  listReportRuns(filter: ReportRunListFilter): Promise<readonly ReportRunRecord[]>;
  getReportRun(runId: string): Promise<ReportRunRecord | null>;

  tryAcquireReportLease(input: AcquireReportLeaseInput): Promise<AcquireReportLeaseResult>;
  completeReportLease(input: CompleteReportLeaseInput): Promise<ReportScheduleLeaseRecord | null>;
  releaseReportLease(leaseKey: string, ownerId: string, fenceToken?: number): Promise<boolean>;
  getReportLease(leaseKey: string): Promise<ReportScheduleLeaseRecord | null>;
}
