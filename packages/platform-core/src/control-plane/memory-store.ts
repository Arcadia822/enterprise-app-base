import {
  DEFAULT_SAVED_VIEW_DOMAIN_ID,
  normalizeExternalIdentities,
  type AcquireReportLeaseInput,
  type AcquireReportLeaseResult,
  type AuthClientType,
  type AuthUserIdentity,
  type CompleteReportLeaseInput,
  type ControlReleasePointerRecord,
  type DailyReportArchiveRecord,
  type DeclarativeCerbosPolicy,
  type DeviceCodeRecord,
  type EtlBatchAuditRecord,
  type EtlFieldBindingRecord,
  type LakeReleaseVersionRecord,
  type LoginAllowlistEntryRecord,
  type NewPermAuditLogEntry,
  type OrgDirectoryDepartmentRecord,
  type OrgDirectoryUserRecord,
  type OrgSyncCursor,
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
import { timingSafeEqual } from 'node:crypto';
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
import {
  ImmutableVersionConflictError,
  LastAdminLockoutError,
  ReleasePointerConflictError,
  ReportRoutineOwnershipError,
  SavedViewNotFoundError,
  SavedViewOwnershipError,
  type AuditLogFilter,
  type BumpSecurityEpochInput,
  type BumpSecurityEpochResult,
  type RecordReportRoutineRunResult,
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

export interface InMemoryDurableState {
  readonly securityEpoch: SecurityEpochState;
  readonly sessions: readonly PersistedSessionRecord[];
  readonly upstreamTokens: ReadonlyArray<readonly [string, UpstreamTokenRecord]>;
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
  readonly nextAuditId?: number;
}

function cloneUnknown<T>(value: T): T {
  return structuredClone(value);
}

function cloneEpochState(state: SecurityEpochState): SecurityEpochState {
  return { ...state };
}

function cloneDepartment(dept: OrgDirectoryDepartmentRecord): OrgDirectoryDepartmentRecord {
  const departmentId =
    typeof dept.departmentId === 'string' && dept.departmentId.trim().length > 0
      ? dept.departmentId.trim()
      : undefined;
  const { departmentId: _rawDepartmentId, ...rest } = dept;
  return {
    ...rest,
    ...(departmentId !== undefined ? { departmentId } : {}),
    ancestorDeptIds: [...dept.ancestorDeptIds],
  };
}

function normalizeUserAttributes(
  attributes: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (attributes === undefined) {
    return undefined;
  }
  const cloned = cloneUnknown(attributes);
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

function normalizeAuthUserAttributes(
  attributes: AuthUserIdentity['attributes'],
): AuthUserIdentity['attributes'] {
  const normalized = normalizeUserAttributes(attributes);
  if (normalized === undefined || Object.keys(normalized).length === 0) {
    return undefined;
  }
  return normalized;
}

function cloneUser(user: OrgDirectoryUserRecord): OrgDirectoryUserRecord {
  const normalizedAttributes = normalizeUserAttributes(user.attributes);
  const normalizedExternalIdentities = normalizeExternalIdentities(user.externalIdentities);
  const { attributes: _origAttrs, externalIdentities: _origExtIds, ...rest } = user;
  return {
    ...rest,
    ancestorDeptIds: [...user.ancestorDeptIds],
    deptIds: [...user.deptIds],
    roles: [...user.roles],
    ...(normalizedExternalIdentities !== undefined
      ? { externalIdentities: normalizedExternalIdentities }
      : {}),
    ...(normalizedAttributes !== undefined ? { attributes: normalizedAttributes } : {}),
  };
}

function cloneCursor(cursor: OrgSyncCursor | null): OrgSyncCursor | null {
  return cursor ? { ...cursor } : null;
}

function cloneAuthUser(user: AuthUserIdentity): AuthUserIdentity {
  const normalizedAttributes = normalizeAuthUserAttributes(user.attributes);
  const normalizedExternalIdentities = normalizeExternalIdentities(user.externalIdentities);
  const { attributes: _origAttrs, externalIdentities: _origExtIds, ...rest } = user;
  return {
    ...rest,
    ancestorDeptIds: [...user.ancestorDeptIds],
    roles: [...user.roles],
    ...(normalizedExternalIdentities !== undefined
      ? { externalIdentities: normalizedExternalIdentities }
      : {}),
    ...(normalizedAttributes !== undefined ? { attributes: normalizedAttributes } : {}),
  };
}

function cloneSession(session: PersistedSessionRecord): PersistedSessionRecord {
  return {
    ...session,
    clientType: session.clientType ?? 'WEB',
    deviceCodeId: session.deviceCodeId ?? null,
    user: cloneAuthUser(session.user),
  };
}

function cloneDeviceCode(record: DeviceCodeRecord): DeviceCodeRecord {
  return { ...record };
}

function cloneUpstreamTokens(tokens: UpstreamTokenRecord): UpstreamTokenRecord {
  return { ...tokens };
}

function clonePolicy(policy: StoredCerbosPolicyRecord): StoredCerbosPolicyRecord {
  return {
    ...policy,
    policy: cloneUnknown<DeclarativeCerbosPolicy>(policy.policy),
  };
}

function clonePermissionsConfig(config: PermissionsPolicyConfig): PermissionsPolicyConfig {
  return normalizePermissionsPolicyConfig(config);
}

function cloneReleasePointer(pointer: ControlReleasePointerRecord): ControlReleasePointerRecord {
  return { ...pointer };
}

function cloneLakeVersion(version: LakeReleaseVersionRecord): LakeReleaseVersionRecord {
  return {
    ...version,
    manifestJson: cloneUnknown(version.manifestJson),
  };
}

function cloneReleasePointerHistory(
  entry: ReleasePointerHistoryRecord,
): ReleasePointerHistoryRecord {
  return { ...entry };
}

function makeLakeVersionKey(domainId: string, dataVersion: string): string {
  return `${domainId}\u0000${dataVersion}`;
}

function normalizeMemoryLimit(limit: number | undefined): number | undefined {
  if (limit === undefined) {
    return undefined;
  }
  if (!Number.isFinite(limit)) {
    throw new Error(`Invalid query limit: ${String(limit)}`);
  }
  return Math.floor(Math.max(0, limit));
}

function cloneFieldBinding(binding: EtlFieldBindingRecord): EtlFieldBindingRecord {
  return { ...binding };
}

function cloneBatchAudit(audit: EtlBatchAuditRecord): EtlBatchAuditRecord {
  return {
    ...audit,
    gateSummary: cloneUnknown(audit.gateSummary),
    rowCounts: { ...audit.rowCounts },
  };
}

function cloneDailyReport(report: DailyReportArchiveRecord): DailyReportArchiveRecord {
  return {
    ...report,
    metrics: cloneUnknown(report.metrics),
  };
}

function cloneAuditRecord(record: PermAuditLogRecord): PermAuditLogRecord {
  return {
    ...record,
    detail: cloneUnknown(record.detail),
  };
}

function normalizeSavedViewDomainId(domainId: string | undefined): string {
  const trimmed = domainId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_SAVED_VIEW_DOMAIN_ID;
}

function makeSavedViewKey(domainId: string | undefined, id: string): string {
  return `${normalizeSavedViewDomainId(domainId)}\u0000${id}`;
}

function cloneSavedView(record: SavedViewRecord): SavedViewRecord {
  return {
    ...record,
    domainId: normalizeSavedViewDomainId(record.domainId),
    config: cloneUnknown(record.config),
  };
}

function compareSavedViews(a: SavedViewRecord, b: SavedViewRecord): number {
  if (a.orderIndex !== b.orderIndex) {
    return a.orderIndex - b.orderIndex;
  }
  const createdCmp = a.createdAt.localeCompare(b.createdAt);
  if (createdCmp !== 0) {
    return createdCmp;
  }
  return a.id.localeCompare(b.id);
}

function makeExternalSubjectKey(externalProvider: string, externalSubjectId: string): string {
  return `${externalProvider.trim().toLowerCase()}\u0000${externalSubjectId}`;
}

function collectExternalSubjectKeys(user: OrgDirectoryUserRecord): string[] {
  const keys = new Set<string>();
  if (user.externalProvider && user.externalSubjectId) {
    keys.add(makeExternalSubjectKey(user.externalProvider, user.externalSubjectId));
  }
  if (user.externalIdentities) {
    for (const [providerKey, subjectVal] of Object.entries(user.externalIdentities)) {
      if (providerKey && subjectVal) {
        keys.add(makeExternalSubjectKey(providerKey, subjectVal));
      }
    }
  }
  return Array.from(keys);
}

function makeFieldBindingKey(binding: EtlFieldBindingRecord): string {
  return [
    binding.domainId,
    binding.sourceAppToken,
    binding.sourceTableId,
    binding.fieldId,
  ].join('\u0000');
}

function makeDailyReportKey(
  domainId: string,
  reportDate: string,
  deptId: string,
  reportType: 'DAILY' | 'MTD',
): string {
  return [domainId, reportDate, deptId, reportType].join('\u0000');
}

export class InMemoryControlPlaneStore implements ControlPlaneStore {
  private securityEpoch: SecurityEpochState;
  private readonly departments = new Map<string, OrgDirectoryDepartmentRecord>();
  private readonly users = new Map<string, OrgDirectoryUserRecord>();
  private readonly externalSubjectIndex = new Map<string, string>();
  private readonly orgCursors = new Map<string, OrgSyncCursor>();
  private latestCursorProviderId: string | null = null;
  private readonly processedOrgEvents = new Set<string>();

  private readonly sessions = new Map<string, PersistedSessionRecord>();
  private readonly upstreamTokens = new Map<string, UpstreamTokenRecord>();
  private readonly oauthTransactions = new Map<string, PersistedOAuthTransactionRecord>();
  private readonly deviceCodes = new Map<string, DeviceCodeRecord>();
  private readonly deviceCodeHashIndex = new Map<string, string>();
  private readonly userCodeIndex = new Map<string, string>();

  private readonly policies = new Map<string, StoredCerbosPolicyRecord>();
  private readonly permissionsConfigs = new Map<string, PermissionsPolicyConfig>();
  private readonly userRoleAssignments = new Map<string, UserRoleAssignmentRecord[]>();
  private readonly loginAllowlistEntries = new Map<string, LoginAllowlistEntryRecord[]>();
  private readonly savedViews = new Map<string, SavedViewRecord>();
  private readonly reportRoutines = new Map<string, ReportRoutineRecord>();
  private readonly reportRuns = new Map<string, ReportRunRecord>();
  private readonly reportScheduleLeases = new Map<string, ReportScheduleLeaseRecord>();
  private readonly releasePointers = new Map<string, ControlReleasePointerRecord>();
  private readonly lakeVersions = new Map<string, LakeReleaseVersionRecord>();
  private readonly releasePointerHistory: ReleasePointerHistoryRecord[] = [];
  private nextPointerHistoryId = 1;
  private readonly fieldBindings = new Map<string, EtlFieldBindingRecord>();
  private readonly batchAudits = new Map<string, EtlBatchAuditRecord>();
  private readonly dailyReports = new Map<string, DailyReportArchiveRecord>();
  private nextReportId = 1;

  private readonly auditLogs: PermAuditLogRecord[] = [];
  private nextAuditId = 1;

  private readonly nowIso: () => string;
  private readonly nowMs: () => number;

  constructor(options: { readonly nowMs?: () => number } = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.nowIso = () => new Date(this.nowMs()).toISOString();
    this.securityEpoch = {
      globalEpoch: 1,
      mcpEnabled: true,
      killSwitchActive: false,
      policyRevision: 1,
      sessionRevision: 1,
      orgRevision: 1,
      triggeredBy: null,
      reason: null,
      updatedAt: this.nowIso(),
    };
  }

  private bumpSessionRevisionInPlace(): void {
    this.securityEpoch = {
      ...this.securityEpoch,
      sessionRevision: (this.securityEpoch.sessionRevision ?? 1) + 1,
      updatedAt: this.nowIso(),
    };
  }

  private bumpOrgRevisionInPlace(): void {
    this.securityEpoch = {
      ...this.securityEpoch,
      orgRevision: (this.securityEpoch.orgRevision ?? 1) + 1,
      updatedAt: this.nowIso(),
    };
  }

  async getSecurityEpoch(): Promise<SecurityEpochState> {
    return cloneEpochState(this.securityEpoch);
  }

  private revokeAllActiveSessions(nowMs: number, revokeReason: string): number {
    let revokedSessions = 0;
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.status === 'active') {
        this.sessions.set(sessionId, {
          ...session,
          status: 'revoked',
          revokedAtMs: nowMs,
          revokeReason,
        });
        this.upstreamTokens.delete(sessionId);
        revokedSessions += 1;
      }
    }
    return revokedSessions;
  }

  private expireAllPendingOrApprovedDeviceCodes(): number {
    let expiredDeviceCodes = 0;
    for (const [deviceCodeId, record] of this.deviceCodes.entries()) {
      if (record.status === 'PENDING' || record.status === 'APPROVED') {
        this.deviceCodes.set(deviceCodeId, {
          ...record,
          status: 'EXPIRED',
          approvedUserId: null,
        });
        expiredDeviceCodes += 1;
      }
    }
    return expiredDeviceCodes;
  }

  async bumpSecurityEpoch(input: BumpSecurityEpochInput): Promise<BumpSecurityEpochResult> {
    const reason = input.reason.trim();
    if (!reason) {
      throw new Error('bumpSecurityEpoch requires a non-empty reason');
    }

    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const previousEpoch = this.securityEpoch.globalEpoch;
    const nextEpoch = previousEpoch + 1;

    const revokedSessions =
      input.revokeSessions !== false
        ? this.revokeAllActiveSessions(nowMs, 'SECURITY_EPOCH_BUMPED')
        : 0;
    const expiredDeviceCodes =
      input.expireDeviceCodes !== false ? this.expireAllPendingOrApprovedDeviceCodes() : 0;

    this.securityEpoch = {
      globalEpoch: nextEpoch,
      mcpEnabled: this.securityEpoch.mcpEnabled,
      killSwitchActive: this.securityEpoch.killSwitchActive,
      policyRevision: this.securityEpoch.policyRevision,
      sessionRevision: (this.securityEpoch.sessionRevision ?? 1) + 1,
      orgRevision: this.securityEpoch.orgRevision ?? 1,
      triggeredBy: input.actorUserId,
      reason,
      updatedAt: nowIso,
    };

    this.appendAuditLogSync({
      actorUserId: input.actorUserId,
      eventAction: 'SECURITY_EPOCH_BUMPED',
      channel: 'ADMIN_API',
      resourceKind: 'auth_security_epoch',
      decision: 'PURGE',
      occurredAt: nowIso,
      detail: {
        reason,
        previousEpoch,
        globalEpoch: nextEpoch,
        killSwitchActive: this.securityEpoch.killSwitchActive,
        mcpEnabled: this.securityEpoch.mcpEnabled,
        revokedSessions,
        expiredDeviceCodes,
      },
    });

    return {
      ...cloneEpochState(this.securityEpoch),
      previousEpoch,
      revokedSessions,
      expiredDeviceCodes,
    };
  }

  async triggerKillSwitch(input: TriggerKillSwitchInput): Promise<TriggerKillSwitchResult> {
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const nextEpoch = this.securityEpoch.globalEpoch + 1;
    const nextMcpEnabled = input.disableMcp === false ? this.securityEpoch.mcpEnabled : false;

    const revokedSessions = this.revokeAllActiveSessions(nowMs, 'KILL_SWITCH_TRIGGERED');
    const expiredDeviceCodes = this.expireAllPendingOrApprovedDeviceCodes();

    this.securityEpoch = {
      globalEpoch: nextEpoch,
      mcpEnabled: nextMcpEnabled,
      killSwitchActive: true,
      policyRevision: this.securityEpoch.policyRevision,
      sessionRevision: (this.securityEpoch.sessionRevision ?? 1) + 1,
      orgRevision: this.securityEpoch.orgRevision ?? 1,
      triggeredBy: input.actorUserId,
      reason: input.reason,
      updatedAt: nowIso,
    };

    this.appendAuditLogSync({
      actorUserId: input.actorUserId,
      eventAction: 'KILL_SWITCH_TRIGGERED',
      channel: 'ADMIN_API',
      resourceKind: 'auth_security_epoch',
      decision: 'PURGE',
      occurredAt: nowIso,
      detail: {
        reason: input.reason,
        globalEpoch: nextEpoch,
        mcpEnabled: nextMcpEnabled,
        revokedSessions,
        expiredDeviceCodes,
      },
    });

    return {
      ...cloneEpochState(this.securityEpoch),
      revokedSessions,
    };
  }

  async clearKillSwitch(input: ClearKillSwitchInput): Promise<SecurityEpochState> {
    const nowIso = this.nowIso();
    const nextMcpEnabled = input.enableMcp === true ? true : this.securityEpoch.mcpEnabled;
    const reason = input.reason ?? 'cleared';

    this.securityEpoch = {
      ...this.securityEpoch,
      mcpEnabled: nextMcpEnabled,
      killSwitchActive: false,
      sessionRevision: (this.securityEpoch.sessionRevision ?? 1) + 1,
      triggeredBy: input.actorUserId,
      reason,
      updatedAt: nowIso,
    };

    this.appendAuditLogSync({
      actorUserId: input.actorUserId,
      eventAction: 'KILL_SWITCH_CLEARED',
      channel: 'ADMIN_API',
      resourceKind: 'auth_security_epoch',
      decision: 'ALLOW',
      occurredAt: nowIso,
      detail: {
        reason,
        globalEpoch: this.securityEpoch.globalEpoch,
        mcpEnabled: nextMcpEnabled,
      },
    });

    return cloneEpochState(this.securityEpoch);
  }

  async bumpPolicyRevision(actorUserId: string, reason?: string): Promise<SecurityEpochState> {
    this.securityEpoch = {
      ...this.securityEpoch,
      policyRevision: this.securityEpoch.policyRevision + 1,
      triggeredBy: actorUserId,
      ...(reason !== undefined ? { reason } : {}),
      updatedAt: this.nowIso(),
    };
    return cloneEpochState(this.securityEpoch);
  }

  async upsertDepartment(record: OrgDirectoryDepartmentRecord): Promise<void> {
    this.departments.set(record.deptId, cloneDepartment(record));
    this.bumpOrgRevisionInPlace();
  }

  async listDepartments(): Promise<readonly OrgDirectoryDepartmentRecord[]> {
    return Array.from(this.departments.values(), (dept) => cloneDepartment(dept)).sort((a, b) =>
      a.deptId.localeCompare(b.deptId),
    );
  }

  async upsertUser(record: OrgDirectoryUserRecord): Promise<void> {
    const previous = this.users.get(record.userId);
    const cloned = cloneUser(record);
    const nextKeys = new Set(collectExternalSubjectKeys(cloned));
    if (previous) {
      for (const prevKey of collectExternalSubjectKeys(previous)) {
        if (!nextKeys.has(prevKey) && this.externalSubjectIndex.get(prevKey) === record.userId) {
          this.externalSubjectIndex.delete(prevKey);
        }
      }
    }
    this.users.set(cloned.userId, cloned);
    for (const key of nextKeys) {
      this.externalSubjectIndex.set(key, cloned.userId);
    }
    this.bumpOrgRevisionInPlace();
  }

  async getUser(userId: string): Promise<OrgDirectoryUserRecord | null> {
    const found = this.users.get(userId);
    return found ? cloneUser(found) : null;
  }

  async getUserByExternalSubject(
    externalProvider: string,
    externalSubjectId: string,
  ): Promise<OrgDirectoryUserRecord | null> {
    const userId = this.externalSubjectIndex.get(
      makeExternalSubjectKey(externalProvider, externalSubjectId),
    );
    if (!userId) {
      return null;
    }
    return this.getUser(userId);
  }

  async listUsers(): Promise<readonly OrgDirectoryUserRecord[]> {
    return Array.from(this.users.values(), (user) => cloneUser(user)).sort((a, b) =>
      a.userId.localeCompare(b.userId),
    );
  }

  async getOrgCursor(providerId?: string): Promise<OrgSyncCursor | null> {
    if (providerId !== undefined) {
      return cloneCursor(this.orgCursors.get(providerId) ?? null);
    }
    if (this.latestCursorProviderId !== null) {
      return cloneCursor(this.orgCursors.get(this.latestCursorProviderId) ?? null);
    }
    const first = this.orgCursors.values().next().value ?? null;
    return cloneCursor(first);
  }

  async setOrgCursor(cursor: OrgSyncCursor | null, providerId?: string): Promise<void> {
    if (cursor === null) {
      if (providerId !== undefined) {
        this.orgCursors.delete(providerId);
        if (this.latestCursorProviderId === providerId) {
          this.latestCursorProviderId = null;
        }
      } else {
        this.orgCursors.clear();
        this.latestCursorProviderId = null;
      }
      return;
    }
    const cloned = { ...cursor };
    this.orgCursors.set(cloned.providerId, cloned);
    this.latestCursorProviderId = cloned.providerId;
  }

  async hasProcessedOrgEvent(eventId: string): Promise<boolean> {
    return this.processedOrgEvents.has(eventId);
  }

  async recordProcessedOrgEvent(
    eventId: string,
    _providerId?: string,
    _eventType?: string,
  ): Promise<void> {
    if (eventId) {
      this.processedOrgEvents.add(eventId);
    }
  }

  async listProcessedOrgEventIds(): Promise<readonly string[]> {
    return Array.from(this.processedOrgEvents);
  }

  async createSession(session: PersistedSessionRecord): Promise<void> {
    this.sessions.set(session.sessionId, cloneSession(session));
    this.bumpSessionRevisionInPlace();
  }

  async extendSession(sessionId: string, expiresAtMs: number): Promise<boolean> {
    const existing = this.sessions.get(sessionId);
    if (!existing || existing.status !== 'active' || !Number.isFinite(expiresAtMs)) {
      return false;
    }
    const nextExpiresAtMs = Math.max(existing.expiresAtMs, expiresAtMs);
    if (nextExpiresAtMs !== existing.expiresAtMs) {
      this.sessions.set(sessionId, {
        ...existing,
        expiresAtMs: nextExpiresAtMs,
      });
      this.bumpSessionRevisionInPlace();
    }
    return true;
  }

  async getSession(sessionId: string): Promise<PersistedSessionRecord | null> {
    const found = this.sessions.get(sessionId);
    return found ? cloneSession(found) : null;
  }

  async getLatestUserSession(
    userId: string,
    clientType?: AuthClientType,
  ): Promise<PersistedSessionRecord | null> {
    const sessions = await this.listUserSessions(userId, clientType);
    return sessions[0] ?? null;
  }

  async listUserSessions(
    userId: string,
    clientType?: AuthClientType,
  ): Promise<readonly PersistedSessionRecord[]> {
    const out: PersistedSessionRecord[] = [];
    for (const session of this.sessions.values()) {
      if (session.userId !== userId) continue;
      if (clientType !== undefined && (session.clientType ?? 'WEB') !== clientType) continue;
      out.push(cloneSession(session));
    }
    out.sort((a, b) => b.createdAtMs - a.createdAtMs || b.sessionId.localeCompare(a.sessionId));
    return out;
  }

  async listActiveSessions(): Promise<readonly PersistedSessionRecord[]> {
    const out: PersistedSessionRecord[] = [];
    for (const session of this.sessions.values()) {
      if (session.status === 'active') {
        out.push(cloneSession(session));
      }
    }
    return out;
  }

  async revokeSession(sessionId: string, reason?: string): Promise<boolean> {
    this.upstreamTokens.delete(sessionId);
    const existing = this.sessions.get(sessionId);
    if (!existing) {
      return false;
    }
    this.sessions.set(sessionId, {
      ...existing,
      status: 'revoked',
      revokedAtMs: existing.revokedAtMs ?? this.nowMs(),
      revokeReason: reason ?? existing.revokeReason ?? null,
    });
    this.bumpSessionRevisionInPlace();
    return true;
  }

  async revokeUserSessions(userId: string, reason?: string): Promise<number> {
    let count = 0;
    const nowMs = this.nowMs();
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.userId === userId && session.status === 'active') {
        this.sessions.set(sessionId, {
          ...session,
          status: 'revoked',
          revokedAtMs: nowMs,
          revokeReason: reason ?? null,
        });
        this.upstreamTokens.delete(sessionId);
        count += 1;
      }
    }
    if (count > 0) {
      this.bumpSessionRevisionInPlace();
    }
    return count;
  }

  async revokeAllSessions(reason?: string): Promise<number> {
    let count = 0;
    const nowMs = this.nowMs();
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.status === 'active') {
        this.sessions.set(sessionId, {
          ...session,
          status: 'revoked',
          revokedAtMs: nowMs,
          revokeReason: reason ?? null,
        });
        this.upstreamTokens.delete(sessionId);
        count += 1;
      }
    }
    if (count > 0) {
      this.bumpSessionRevisionInPlace();
    }
    return count;
  }

  async syncUserSessions(
    userId: string,
    patch: SyncUserSessionsPatch,
    permHash: string,
  ): Promise<number> {
    let count = 0;
    for (const [sessionId, session] of this.sessions.entries()) {
      if (
        session.userId === userId &&
        session.status === 'active' &&
        session.permVersion <= patch.permVersion
      ) {
        const updatedUser = applySessionUserPatch(session.user, patch);
        this.sessions.set(sessionId, {
          ...session,
          user: updatedUser,
          permVersion: patch.permVersion,
          permHash,
        });
        count += 1;
      }
    }
    if (count > 0) {
      this.bumpSessionRevisionInPlace();
    }
    return count;
  }

  async setUpstreamTokens(sessionId: string, record: UpstreamTokenRecord): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'active') {
      return;
    }
    this.upstreamTokens.set(sessionId, cloneUpstreamTokens(record));
    this.bumpSessionRevisionInPlace();
  }

  async getUpstreamTokens(sessionId: string): Promise<UpstreamTokenRecord | null> {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'active') {
      return null;
    }
    const found = this.upstreamTokens.get(sessionId);
    return found ? cloneUpstreamTokens(found) : null;
  }

  async compareAndSwapUpstreamTokens(
    sessionId: string,
    expectedVersion: number,
    nextRecord: UpstreamTokenRecord,
  ): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'active') {
      return false;
    }
    const current = this.upstreamTokens.get(sessionId);
    if (!current || current.tokenVersion !== expectedVersion) {
      return false;
    }
    const nextVersion =
      nextRecord.tokenVersion > expectedVersion
        ? nextRecord.tokenVersion
        : expectedVersion + 1;

    this.upstreamTokens.set(sessionId, {
      accessToken: nextRecord.accessToken,
      ...(nextRecord.refreshToken !== undefined
        ? { refreshToken: nextRecord.refreshToken }
        : {}),
      expiresAtMs: nextRecord.expiresAtMs,
      tokenVersion: nextVersion,
    });
    this.bumpSessionRevisionInPlace();
    return true;
  }

  private static readonly MAX_OAUTH_TRANSACTIONS = 4096;

  async createOAuthTransaction(
    record: PersistedOAuthTransactionRecord,
    nowMs: number = this.nowMs(),
  ): Promise<void> {
    for (const [key, existing] of this.oauthTransactions.entries()) {
      if (existing.expiresAtMs <= nowMs) {
        this.oauthTransactions.delete(key);
      }
    }
    while (this.oauthTransactions.size >= InMemoryControlPlaneStore.MAX_OAUTH_TRANSACTIONS) {
      const oldestKey = this.oauthTransactions.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.oauthTransactions.delete(oldestKey);
    }
    this.oauthTransactions.set(record.state, { ...record });
  }

  async consumeOAuthTransaction(
    state: string,
    bindTokenHash: string,
    nowMs: number = this.nowMs(),
  ): Promise<OAuthTransaction | null> {
    if (!state || !bindTokenHash) {
      return null;
    }
    const existing = this.oauthTransactions.get(state);
    if (!existing) {
      return null;
    }
    if (existing.expiresAtMs <= nowMs) {
      this.oauthTransactions.delete(state);
      return null;
    }
    const expectedBuf = Buffer.from(existing.bindTokenHash, 'utf8');
    const actualBuf = Buffer.from(bindTokenHash, 'utf8');
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      return null;
    }
    this.oauthTransactions.delete(state);
    return {
      state: existing.state,
      providerId: existing.providerId,
      returnTo: existing.returnTo,
      codeVerifier: existing.codeVerifier,
      codeChallenge: existing.codeChallenge,
      redirectUri: existing.redirectUri,
      ...(existing.nonce !== undefined ? { nonce: existing.nonce } : {}),
      ...(existing.personaId !== undefined ? { personaId: existing.personaId } : {}),
      createdAtMs: existing.createdAtMs,
      expiresAtMs: existing.expiresAtMs,
    };
  }

  async createDeviceCode(record: DeviceCodeRecord): Promise<void> {
    if (
      this.deviceCodes.has(record.deviceCodeId) ||
      this.deviceCodeHashIndex.has(record.deviceCodeHash) ||
      this.userCodeIndex.has(record.userCode)
    ) {
      throw new Error('Duplicate device code');
    }
    const cloned = cloneDeviceCode(record);
    this.deviceCodes.set(cloned.deviceCodeId, cloned);
    this.deviceCodeHashIndex.set(cloned.deviceCodeHash, cloned.deviceCodeId);
    this.userCodeIndex.set(cloned.userCode, cloned.deviceCodeId);
  }

  async getDeviceCodeByHash(deviceCodeHash: string): Promise<DeviceCodeRecord | null> {
    const id = this.deviceCodeHashIndex.get(deviceCodeHash);
    if (!id) {
      return null;
    }
    const found = this.deviceCodes.get(id);
    return found ? cloneDeviceCode(found) : null;
  }

  async getDeviceCodeByUserCode(userCode: string): Promise<DeviceCodeRecord | null> {
    const id = this.userCodeIndex.get(userCode);
    if (!id) {
      return null;
    }
    const found = this.deviceCodes.get(id);
    return found ? cloneDeviceCode(found) : null;
  }

  private decideDeviceCode(
    userCode: string,
    decision: 'approve' | 'deny',
    approvedUserId: string | null,
    nowMs?: number,
  ): DeviceCodeDecisionResult {
    const id = this.userCodeIndex.get(userCode);
    const existing = id ? this.deviceCodes.get(id) : undefined;
    if (!existing) {
      return { updated: false, record: null, reason: 'not_found' };
    }
    if (existing.status === 'EXPIRED') {
      return { updated: false, record: cloneDeviceCode(existing), reason: 'expired' };
    }
    if (existing.status !== 'PENDING') {
      return { updated: false, record: cloneDeviceCode(existing), reason: 'already_decided' };
    }
    const now = nowMs ?? this.nowMs();
    if (existing.expiresAtMs <= now) {
      const expired: DeviceCodeRecord = { ...existing, status: 'EXPIRED' };
      this.deviceCodes.set(existing.deviceCodeId, expired);
      return { updated: false, record: cloneDeviceCode(expired), reason: 'expired' };
    }
    const next: DeviceCodeRecord =
      decision === 'approve'
        ? { ...existing, status: 'APPROVED', approvedUserId }
        : { ...existing, status: 'DENIED', approvedUserId: null };
    this.deviceCodes.set(existing.deviceCodeId, next);
    return { updated: true, record: cloneDeviceCode(next) };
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
    const id = this.deviceCodeHashIndex.get(deviceCodeHash);
    const existing = id ? this.deviceCodes.get(id) : undefined;
    if (!existing) {
      return { outcome: 'not_found' };
    }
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
    const now = nowMs ?? this.nowMs();
    if (existing.expiresAtMs <= now) {
      this.deviceCodes.set(existing.deviceCodeId, {
        ...existing,
        status: 'EXPIRED',
      });
      return { outcome: 'expired_token' };
    }
    if (existing.status === 'PENDING') {
      if (
        existing.lastPolledAtMs !== null &&
        now - existing.lastPolledAtMs < existing.intervalSec * 1000
      ) {
        const nextInterval = existing.intervalSec + 5;
        this.deviceCodes.set(existing.deviceCodeId, {
          ...existing,
          intervalSec: nextInterval,
          lastPolledAtMs: now,
        });
        return { outcome: 'slow_down', intervalSec: nextInterval };
      }
      this.deviceCodes.set(existing.deviceCodeId, {
        ...existing,
        lastPolledAtMs: now,
      });
      return { outcome: 'authorization_pending', intervalSec: existing.intervalSec };
    }
    const consumed: DeviceCodeRecord = {
      ...existing,
      status: 'CONSUMED',
      lastPolledAtMs: now,
    };
    this.deviceCodes.set(existing.deviceCodeId, consumed);
    return { outcome: 'consumed', record: cloneDeviceCode(consumed) };
  }

  async upsertPolicy(
    policy: StoredCerbosPolicyRecord,
    actorUserId?: string,
  ): Promise<SecurityEpochState> {
    this.policies.set(policy.id, clonePolicy(policy));
    this.securityEpoch = {
      ...this.securityEpoch,
      policyRevision: this.securityEpoch.policyRevision + 1,
      ...(actorUserId !== undefined ? { triggeredBy: actorUserId } : {}),
      updatedAt: this.nowIso(),
    };
    return cloneEpochState(this.securityEpoch);
  }

  async listPolicies(domainId?: string): Promise<readonly StoredCerbosPolicyRecord[]> {
    const out: StoredCerbosPolicyRecord[] = [];
    for (const policy of this.policies.values()) {
      if (domainId === undefined || policy.domainId === domainId) {
        out.push(clonePolicy(policy));
      }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  async deletePolicy(id: string, actorUserId?: string): Promise<boolean> {
    const deleted = this.policies.delete(id);
    if (deleted) {
      this.securityEpoch = {
        ...this.securityEpoch,
        policyRevision: this.securityEpoch.policyRevision + 1,
        ...(actorUserId !== undefined ? { triggeredBy: actorUserId } : {}),
        updatedAt: this.nowIso(),
      };
    }
    return deleted;
  }

  async getPermissionsConfig(domainId: string): Promise<PermissionsPolicyConfig | null> {
    const found = this.permissionsConfigs.get(domainId);
    if (!found) {
      return null;
    }
    const assignmentRows = this.userRoleAssignments.get(domainId) ?? [];
    const allowlistRows = this.loginAllowlistEntries.get(domainId) ?? [];
    return clonePermissionsConfig(
      hydratePermissionsConfigFromNormalizedRows(found, assignmentRows, allowlistRows),
    );
  }

  async getPermissionsPolicyMetadata(domainId: string): Promise<PermissionsPolicyConfig | null> {
    const found = this.permissionsConfigs.get(domainId.trim());
    if (!found) {
      return null;
    }
    return clonePermissionsConfig(buildSlimPermissionsConfigBlob(found));
  }

  async savePermissionsPolicyMetadata(
    input: SavePermissionsPolicyMetadataInput,
  ): Promise<{ readonly config: PermissionsPolicyConfig; readonly epochState: SecurityEpochState }> {
    const domainId = input.domainId.trim();
    const updatedAt = this.nowIso();
    const nextRevision = this.securityEpoch.policyRevision + 1;
    this.securityEpoch = {
      ...this.securityEpoch,
      policyRevision: nextRevision,
      triggeredBy: input.actorUserId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      updatedAt,
    };

    const existingBase = this.ensureNormalizedPermissionsDomain(
      domainId,
      input.actorUserId,
      updatedAt,
      input.config,
    );

    let effectiveConfig = input.config;
    if (
      Array.isArray(input.config.rules) &&
      JSON.stringify(input.config.rules) === JSON.stringify(existingBase.rules ?? []) &&
      (JSON.stringify(input.config.pagePolicies) !== JSON.stringify(existingBase.pagePolicies) ||
        JSON.stringify(input.config.dataSourcePolicies) !==
          JSON.stringify(existingBase.dataSourcePolicies))
    ) {
      effectiveConfig = {
        ...input.config,
        schemaVersion: 3,
        rules: resyncLegacyPoliciesIntoRules(input.config, existingBase.rules),
      };
    }

    // Preserve live CBI-61 explicit-empty [] markers from current slim blob so concurrent
    // granular role mutations are never clobbered by metadata/rule/role/page saves.
    const preservedEmptyMarkers: Record<string, readonly string[]> = {};
    if (existingBase.userRoleAssignments) {
      for (const [key, val] of Object.entries(existingBase.userRoleAssignments)) {
        if (Array.isArray(val) && val.length === 0) {
          Object.defineProperty(preservedEmptyMarkers, key, {
            value: [],
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }
    }

    const slimMeta = buildSlimPermissionsConfigBlob(
      clonePermissionsConfig({
        ...effectiveConfig,
        revision: nextRevision,
        updatedAt,
        updatedBy: input.actorUserId,
        userRoleAssignments: preservedEmptyMarkers,
      }),
    );
    this.permissionsConfigs.set(domainId, slimMeta);

    if (input.removedRoleId) {
      const removedRoleId = input.removedRoleId.trim();
      const existingRows = this.userRoleAssignments.get(domainId) ?? [];
      const filteredRows = existingRows.filter((row) => row.roleId !== removedRoleId);
      if (filteredRows.length > 0) {
        this.userRoleAssignments.set(domainId, filteredRows);
      } else {
        this.userRoleAssignments.delete(domainId);
      }
    }

    const assignmentRows = this.userRoleAssignments.get(domainId) ?? [];
    const allowlistRows = this.loginAllowlistEntries.get(domainId) ?? [];
    const hydrated = hydratePermissionsConfigFromNormalizedRows(
      slimMeta,
      assignmentRows,
      allowlistRows,
    );
    return {
      config: clonePermissionsConfig(hydrated),
      epochState: cloneEpochState(this.securityEpoch),
    };
  }

  async savePermissionsConfig(
    domainId: string,
    config: PermissionsPolicyConfig,
    actorUserId: string,
    reason?: string,
  ): Promise<{ readonly config: PermissionsPolicyConfig; readonly epochState: SecurityEpochState }> {
    const updatedAt = this.nowIso();
    const nextRevision = this.securityEpoch.policyRevision + 1;
    this.securityEpoch = {
      ...this.securityEpoch,
      policyRevision: nextRevision,
      triggeredBy: actorUserId,
      ...(reason !== undefined ? { reason } : {}),
      updatedAt,
    };
    const prev = await this.getPermissionsConfig(domainId);
    let effectiveConfig = config;
    if (
      prev &&
      Array.isArray(config.rules) &&
      JSON.stringify(config.rules) === JSON.stringify(prev.rules ?? []) &&
      (JSON.stringify(config.pagePolicies) !== JSON.stringify(prev.pagePolicies) ||
        JSON.stringify(config.dataSourcePolicies) !== JSON.stringify(prev.dataSourcePolicies))
    ) {
      effectiveConfig = {
        ...config,
        schemaVersion: 3,
        rules: resyncLegacyPoliciesIntoRules(config, prev.rules),
      };
    }
    const stored = clonePermissionsConfig({
      ...effectiveConfig,
      revision: nextRevision,
      updatedAt,
      updatedBy: actorUserId,
    });
    const normalizedAssignments = extractNormalizedUserRoleAssignments(
      domainId,
      stored,
      actorUserId,
      updatedAt,
    );
    const normalizedAllowlist = extractNormalizedLoginAllowlistEntries(
      domainId,
      stored,
      actorUserId,
      updatedAt,
    );
    const slimBlob = buildSlimPermissionsConfigBlob(stored);
    this.permissionsConfigs.set(domainId, slimBlob);
    if (normalizedAssignments.length > 0) {
      this.userRoleAssignments.set(domainId, normalizedAssignments);
    } else {
      this.userRoleAssignments.delete(domainId);
    }
    if (normalizedAllowlist.length > 0) {
      this.loginAllowlistEntries.set(domainId, normalizedAllowlist);
    } else {
      this.loginAllowlistEntries.delete(domainId);
    }
    const hydrated = hydratePermissionsConfigFromNormalizedRows(
      slimBlob,
      normalizedAssignments,
      normalizedAllowlist,
    );
    return {
      config: clonePermissionsConfig(hydrated),
      epochState: cloneEpochState(this.securityEpoch),
    };
  }

  async listUserRoleAssignments(domainId: string): Promise<readonly UserRoleAssignmentRecord[]> {
    const normalizedDomainId = domainId.trim();
    const direct = this.userRoleAssignments.get(normalizedDomainId);
    if (direct && direct.length > 0) {
      return direct.map((row) => ({ ...row }));
    }
    const base = this.permissionsConfigs.get(normalizedDomainId);
    if (!base) {
      return [];
    }
    return extractNormalizedUserRoleAssignments(
      normalizedDomainId,
      base,
      base.updatedBy ?? null,
      base.updatedAt,
    );
  }

  async listRoleMemberUserIds(domainId: string, roleId: string): Promise<readonly string[]> {
    const normalizedRoleId = roleId.trim();
    const rows = await this.listUserRoleAssignments(domainId);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const row of rows) {
      if (row.roleId === normalizedRoleId && !seen.has(row.userId)) {
        seen.add(row.userId);
        out.push(row.userId);
      }
    }
    return out.sort((a, b) => a.localeCompare(b));
  }

  async listLoginAllowlistEntries(domainId: string): Promise<readonly LoginAllowlistEntryRecord[]> {
    const normalizedDomainId = domainId.trim();
    const direct = this.loginAllowlistEntries.get(normalizedDomainId);
    if (direct && direct.length > 0) {
      return direct.map((row) => ({ ...row }));
    }
    const base = this.permissionsConfigs.get(normalizedDomainId);
    if (!base) {
      return [];
    }
    return extractNormalizedLoginAllowlistEntries(
      normalizedDomainId,
      base,
      base.updatedBy ?? null,
      base.updatedAt,
    );
  }

  async listLoginAllowlistPage(
    domainId: string,
    options?: LoginAllowlistPageOptions,
  ): Promise<LoginAllowlistPageResult> {
    const all = await this.listLoginAllowlistEntries(domainId);
    const filtered = options?.entryType
      ? all.filter((entry) => entry.entryType === options.entryType)
      : all;
    const offset = Math.max(0, options?.offset ?? 0);
    const entries =
      options?.limit !== undefined
        ? filtered.slice(offset, offset + options.limit)
        : filtered.slice(offset);
    return {
      entries,
      total: filtered.length,
    };
  }

  async hasLoginAllowlistMatch(
    domainId: string,
    candidates: LoginAllowlistMatchCandidates,
  ): Promise<boolean> {
    const all = await this.listLoginAllowlistEntries(domainId);
    if (all.length === 0) {
      return false;
    }
    const userIdLower = new Set(
      (candidates.userIds ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean),
    );
    const emailLower = new Set(
      (candidates.emails ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean),
    );
    const deptLower = new Set(
      (candidates.deptIds ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean),
    );
    for (const entry of all) {
      if (entry.entryType === 'user_id' && userIdLower.has(entry.entryValue.trim().toLowerCase())) {
        return true;
      }
      if (entry.entryType === 'email' && emailLower.has(entry.entryValue.trim().toLowerCase())) {
        return true;
      }
      if (entry.entryType === 'dept_id' && deptLower.has(entry.entryValue.trim().toLowerCase())) {
        return true;
      }
    }
    return false;
  }

  private ensureNormalizedPermissionsDomain(
    domainId: string,
    actorUserId: string,
    updatedAt: string,
    initialConfigIfMissing?: PermissionsPolicyConfig,
  ): PermissionsPolicyConfig {
    let base = this.permissionsConfigs.get(domainId);
    if (!base) {
      const seed = initialConfigIfMissing ?? createDefaultPermissionsConfig();
      const normalizedSeed = clonePermissionsConfig({
        ...seed,
        updatedAt,
        updatedBy: actorUserId,
      });
      const seedAssignments = extractNormalizedUserRoleAssignments(
        domainId,
        normalizedSeed,
        actorUserId,
        updatedAt,
      );
      const seedAllowlist = extractNormalizedLoginAllowlistEntries(
        domainId,
        normalizedSeed,
        actorUserId,
        updatedAt,
      );
      base = buildSlimPermissionsConfigBlob(normalizedSeed);
      this.permissionsConfigs.set(domainId, base);
      if (seedAssignments.length > 0 && !this.userRoleAssignments.has(domainId)) {
        this.userRoleAssignments.set(domainId, seedAssignments);
      }
      if (seedAllowlist.length > 0 && !this.loginAllowlistEntries.has(domainId)) {
        this.loginAllowlistEntries.set(domainId, seedAllowlist);
      }
      return base;
    }

    // Migrate any un-slimmed legacy blob into normalized maps once without losing existing entries
    const legacyAssignments = extractNormalizedUserRoleAssignments(
      domainId,
      base,
      base.updatedBy ?? null,
      base.updatedAt,
    );
    const legacyAllowlist = extractNormalizedLoginAllowlistEntries(
      domainId,
      base,
      base.updatedBy ?? null,
      base.updatedAt,
    );
    if (legacyAssignments.length > 0 || legacyAllowlist.length > 0) {
      if (!this.userRoleAssignments.has(domainId) && legacyAssignments.length > 0) {
        this.userRoleAssignments.set(domainId, legacyAssignments);
      }
      if (!this.loginAllowlistEntries.has(domainId) && legacyAllowlist.length > 0) {
        this.loginAllowlistEntries.set(domainId, legacyAllowlist);
      }
      base = buildSlimPermissionsConfigBlob(base);
      this.permissionsConfigs.set(domainId, base);
    }
    return base;
  }

  async getUserRoleAssignment(
    domainId: string,
    userId: string,
  ): Promise<UserRoleAssignmentLookupResult> {
    const normalizedDomainId = domainId.trim();
    const normalizedUserId = userId.trim();
    const loweredTarget = normalizedUserId.toLowerCase();
    const rows = await this.listUserRoleAssignments(normalizedDomainId);
    const exactRows = rows.filter((r) => r.userId === normalizedUserId);
    const matchedRows = (
      exactRows.length > 0
        ? exactRows
        : rows.filter((r) => r.userId.toLowerCase() === loweredTarget)
    ).sort(
      (a, b) =>
        (a.orderIndex ?? 0) - (b.orderIndex ?? 0) || a.roleId.localeCompare(b.roleId),
    );
    if (matchedRows.length > 0) {
      return {
        userId: normalizedUserId,
        roleIds: matchedRows.map((r) => r.roleId),
        hasExplicitAssignment: true,
      };
    }
    const base = this.permissionsConfigs.get(normalizedDomainId);
    let hasExplicitEmpty = false;
    if (base?.userRoleAssignments) {
      for (const [key, val] of Object.entries(base.userRoleAssignments)) {
        if (key.toLowerCase() === loweredTarget && Array.isArray(val) && val.length === 0) {
          hasExplicitEmpty = true;
          break;
        }
      }
    }
    return {
      userId: normalizedUserId,
      roleIds: [],
      hasExplicitAssignment: hasExplicitEmpty,
    };
  }

  async setUserRoleAssignment(
    input: SetUserRoleAssignmentInput,
  ): Promise<SetUserRoleAssignmentResult> {
    const domainId = input.domainId.trim();
    const userId = input.userId.trim();
    const updatedAt = this.nowIso();

    const base = this.ensureNormalizedPermissionsDomain(
      domainId,
      input.actorUserId,
      updatedAt,
      input.initialConfigIfMissing,
    );

    const clearSet = new Set<string>([
      userId,
      ...(input.aliasUserIdsToClear ?? []).map((a) => a.trim()).filter((a) => a.length > 0),
    ]);
    const clearLowerSet = new Set<string>(Array.from(clearSet, (u) => u.toLowerCase()));

    const dedupedRoleIds: string[] = [];
    const seenRoles = new Set<string>();
    for (const rawRole of input.roleIds) {
      const trimmed = typeof rawRole === 'string' ? rawRole.trim() : '';
      if (trimmed && !seenRoles.has(trimmed)) {
        seenRoles.add(trimmed);
        dedupedRoleIds.push(trimmed);
      }
    }

    const existingRows = this.userRoleAssignments.get(domainId) ?? [];
    const keptRows = existingRows.filter(
      (row) => !clearSet.has(row.userId) && !clearLowerSet.has(row.userId.toLowerCase()),
    );
    const nextUserRows: UserRoleAssignmentRecord[] = dedupedRoleIds.map((roleId, idx) => ({
      domainId,
      userId,
      roleId,
      orderIndex: idx,
      assignedBy: input.actorUserId,
      assignedAt: updatedAt,
    }));
    const mergedRows = [...keptRows, ...nextUserRows].sort(
      (a, b) =>
        a.userId.localeCompare(b.userId) ||
        (a.orderIndex ?? 0) - (b.orderIndex ?? 0) ||
        a.roleId.localeCompare(b.roleId),
    );

    // Atomic last-admin lockout check before committing mutation (prevents TOCTOU races)
    if (input.guardLastAdmin && input.guardLastAdmin.activeProtectedAdminCount === 0) {
      const inactiveSet = new Set(
        (input.guardLastAdmin.inactiveUserIdsLower ?? []).map((u) => u.toLowerCase()),
      );
      const remainingAdmins = new Set<string>();
      for (const row of mergedRows) {
        if (
          row.roleId === input.guardLastAdmin.adminRoleId &&
          !inactiveSet.has(row.userId.toLowerCase())
        ) {
          remainingAdmins.add(row.userId.toLowerCase());
        }
      }
      if (remainingAdmins.size === 0) {
        throw new LastAdminLockoutError();
      }
    }

    const nextRevision = this.securityEpoch.policyRevision + 1;
    this.securityEpoch = {
      ...this.securityEpoch,
      policyRevision: nextRevision,
      triggeredBy: input.actorUserId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      updatedAt,
    };

    if (mergedRows.length > 0) {
      this.userRoleAssignments.set(domainId, mergedRows);
    } else {
      this.userRoleAssignments.delete(domainId);
    }

    // Update ONLY explicit-empty [] markers on the slim base blob
    const nextEmptyMarkers: Record<string, readonly string[]> = {};
    if (base.userRoleAssignments) {
      for (const [key, val] of Object.entries(base.userRoleAssignments)) {
        if (
          Array.isArray(val) &&
          val.length === 0 &&
          !clearSet.has(key) &&
          !clearLowerSet.has(key.toLowerCase())
        ) {
          Object.defineProperty(nextEmptyMarkers, key, {
            value: [],
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }
    }
    if (dedupedRoleIds.length === 0) {
      Object.defineProperty(nextEmptyMarkers, userId, {
        value: [],
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }

    this.permissionsConfigs.set(domainId, {
      ...base,
      revision: nextRevision,
      updatedAt,
      updatedBy: input.actorUserId,
      userRoleAssignments: nextEmptyMarkers,
    });

    return {
      userId,
      roleIds: dedupedRoleIds,
      epochState: cloneEpochState(this.securityEpoch),
    };
  }

  async deleteUserRoleAssignment(
    input: DeleteUserRoleAssignmentInput,
  ): Promise<DeleteUserRoleAssignmentResult> {
    const domainId = input.domainId.trim();
    const userId = input.userId.trim();
    const updatedAt = this.nowIso();

    const clearSet = new Set<string>([
      userId,
      ...(input.aliasUserIdsToClear ?? []).map((a) => a.trim()).filter((a) => a.length > 0),
    ]);
    const clearLowerSet = new Set<string>(Array.from(clearSet, (u) => u.toLowerCase()));

    const base = this.permissionsConfigs.get(domainId);
    const prevConfig = base;
    const prevRoleRows = this.userRoleAssignments.get(domainId);
    const prevAllowlistRows = this.loginAllowlistEntries.get(domainId);
    if (base || input.initialConfigIfMissing) {
      this.ensureNormalizedPermissionsDomain(
        domainId,
        input.actorUserId,
        updatedAt,
        input.initialConfigIfMissing,
      );
    }

    const existingRows = this.userRoleAssignments.get(domainId) ?? [];
    const keptRows = existingRows.filter(
      (row) => !clearSet.has(row.userId) && !clearLowerSet.has(row.userId.toLowerCase()),
    );
    const removedRowCount = existingRows.length - keptRows.length;

    // Atomic last-admin lockout check before committing deletion
    if (input.guardLastAdmin && input.guardLastAdmin.activeProtectedAdminCount === 0) {
      const inactiveSet = new Set(
        (input.guardLastAdmin.inactiveUserIdsLower ?? []).map((u) => u.toLowerCase()),
      );
      const remainingAdmins = new Set<string>();
      for (const row of keptRows) {
        if (
          row.roleId === input.guardLastAdmin.adminRoleId &&
          !inactiveSet.has(row.userId.toLowerCase())
        ) {
          remainingAdmins.add(row.userId.toLowerCase());
        }
      }
      if (remainingAdmins.size === 0) {
        if (prevConfig === undefined) {
          this.permissionsConfigs.delete(domainId);
        } else {
          this.permissionsConfigs.set(domainId, prevConfig);
        }
        if (prevRoleRows === undefined) {
          this.userRoleAssignments.delete(domainId);
        } else {
          this.userRoleAssignments.set(domainId, prevRoleRows);
        }
        if (prevAllowlistRows === undefined) {
          this.loginAllowlistEntries.delete(domainId);
        } else {
          this.loginAllowlistEntries.set(domainId, prevAllowlistRows);
        }
        throw new LastAdminLockoutError();
      }
    }

    let removedEmptyMarker = false;
    const currentBase = this.permissionsConfigs.get(domainId);
    const nextEmptyMarkers: Record<string, readonly string[]> = {};
    if (currentBase?.userRoleAssignments) {
      for (const [key, val] of Object.entries(currentBase.userRoleAssignments)) {
        if (clearSet.has(key) || clearLowerSet.has(key.toLowerCase())) {
          removedEmptyMarker = true;
          continue;
        }
        if (Array.isArray(val) && val.length === 0) {
          Object.defineProperty(nextEmptyMarkers, key, {
            value: [],
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }
    }

    const deleted = removedRowCount > 0 || removedEmptyMarker;
    const nextRevision = this.securityEpoch.policyRevision + 1;
    this.securityEpoch = {
      ...this.securityEpoch,
      policyRevision: nextRevision,
      triggeredBy: input.actorUserId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      updatedAt,
    };

    if (keptRows.length > 0) {
      this.userRoleAssignments.set(domainId, keptRows);
    } else {
      this.userRoleAssignments.delete(domainId);
    }
    if (currentBase) {
      this.permissionsConfigs.set(domainId, {
        ...currentBase,
        revision: nextRevision,
        updatedAt,
        updatedBy: input.actorUserId,
        userRoleAssignments: nextEmptyMarkers,
      });
    }

    return {
      userId,
      deleted,
      epochState: cloneEpochState(this.securityEpoch),
    };
  }

  async upsertLoginAllowlistEntry(
    input: UpsertLoginAllowlistEntryInput,
  ): Promise<UpsertLoginAllowlistEntryResult> {
    const domainId = input.domainId.trim();
    const entryType = input.entryType;
    const trimmedValue = input.entryValue.trim();
    const normalizedValue = entryType === 'email' ? trimmedValue.toLowerCase() : trimmedValue;
    const updatedAt = this.nowIso();
    const nextRevision = this.securityEpoch.policyRevision + 1;
    this.securityEpoch = {
      ...this.securityEpoch,
      policyRevision: nextRevision,
      triggeredBy: input.actorUserId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      updatedAt,
    };

    this.ensureNormalizedPermissionsDomain(
      domainId,
      input.actorUserId,
      updatedAt,
      input.initialConfigIfMissing,
    );

    const existing = this.loginAllowlistEntries.get(domainId) ?? [];
    const idx = existing.findIndex(
      (row) => row.entryType === entryType && row.entryValue === normalizedValue,
    );
    const entry: LoginAllowlistEntryRecord = {
      domainId,
      entryType,
      entryValue: normalizedValue,
      createdBy: input.actorUserId,
      createdAt: updatedAt,
    };
    const next = [...existing];
    let created = false;
    if (idx >= 0) {
      next[idx] = entry;
    } else {
      next.push(entry);
      created = true;
    }
    next.sort(
      (a, b) =>
        a.entryType.localeCompare(b.entryType) ||
        a.entryValue.localeCompare(b.entryValue),
    );
    this.loginAllowlistEntries.set(domainId, next);

    return {
      entry: { ...entry },
      created,
      epochState: cloneEpochState(this.securityEpoch),
    };
  }

  async deleteLoginAllowlistEntry(
    input: DeleteLoginAllowlistEntryInput,
  ): Promise<DeleteLoginAllowlistEntryResult> {
    const domainId = input.domainId.trim();
    const entryType = input.entryType;
    const trimmedValue = input.entryValue.trim();
    const normalizedValue = entryType === 'email' ? trimmedValue.toLowerCase() : trimmedValue;
    const updatedAt = this.nowIso();

    if (this.permissionsConfigs.has(domainId)) {
      this.ensureNormalizedPermissionsDomain(domainId, input.actorUserId, updatedAt);
    } else if (input.initialConfigIfMissing) {
      this.ensureNormalizedPermissionsDomain(
        domainId,
        input.actorUserId,
        updatedAt,
        input.initialConfigIfMissing,
      );
    }

    const existing = this.loginAllowlistEntries.get(domainId) ?? [];
    const kept = existing.filter(
      (row) => !(row.entryType === entryType && row.entryValue === normalizedValue),
    );
    const deleted = kept.length !== existing.length;

    const nextRevision = this.securityEpoch.policyRevision + 1;
    this.securityEpoch = {
      ...this.securityEpoch,
      policyRevision: nextRevision,
      triggeredBy: input.actorUserId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      updatedAt,
    };

    if (kept.length > 0) {
      this.loginAllowlistEntries.set(domainId, kept);
    } else {
      this.loginAllowlistEntries.delete(domainId);
    }

    return {
      entryType,
      entryValue: normalizedValue,
      deleted,
      epochState: cloneEpochState(this.securityEpoch),
    };
  }

  async getReleasePointer(domainId: string): Promise<ControlReleasePointerRecord | null> {
    const found = this.releasePointers.get(domainId);
    return found ? cloneReleasePointer(found) : null;
  }

  async upsertReleasePointer(pointer: ControlReleasePointerRecord): Promise<void> {
    this.releasePointers.set(pointer.domainId, cloneReleasePointer(pointer));
  }

  async registerLakeReleaseVersion(record: LakeReleaseVersionRecord): Promise<void> {
    const key = makeLakeVersionKey(record.domainId, record.dataVersion);
    if (this.lakeVersions.has(key)) {
      throw new ImmutableVersionConflictError(record.domainId, record.dataVersion);
    }
    this.lakeVersions.set(key, cloneLakeVersion(record));
  }

  async getLakeReleaseVersion(
    domainId: string,
    dataVersion: string,
  ): Promise<LakeReleaseVersionRecord | null> {
    const found = this.lakeVersions.get(makeLakeVersionKey(domainId, dataVersion));
    return found ? cloneLakeVersion(found) : null;
  }

  async listLakeReleaseVersions(
    domainId: string,
    limit?: number,
  ): Promise<readonly LakeReleaseVersionRecord[]> {
    const normalizedLimit = normalizeMemoryLimit(limit);
    const out: LakeReleaseVersionRecord[] = [];
    for (const version of this.lakeVersions.values()) {
      if (version.domainId === domainId) {
        out.push(cloneLakeVersion(version));
      }
    }
    out.sort(
      (a, b) =>
        b.publishedAt.localeCompare(a.publishedAt) ||
        b.dataVersion.localeCompare(a.dataVersion),
    );
    return normalizedLimit !== undefined ? out.slice(0, normalizedLimit) : out;
  }

  async promoteReleasePointer(
    input: PromoteReleasePointerInput,
  ): Promise<ControlReleasePointerRecord> {
    const existing = this.releasePointers.get(input.domainId) ?? null;
    const currentRevision = existing?.pointerRevision ?? 0;
    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      throw new ReleasePointerConflictError(
        `Release pointer revision conflict for ${input.domainId}: expected ${input.expectedRevision}, got ${currentRevision}`,
      );
    }

    const previousVersion = existing
      ? existing.activeVersion === input.targetVersion
        ? existing.previousVersion
        : existing.activeVersion
      : null;
    const nextRevision = existing ? currentRevision + 1 : 1;
    const registered = this.lakeVersions.get(
      makeLakeVersionKey(input.domainId, input.targetVersion),
    );
    const switchedAt = this.nowIso();
    const manifestSha256 =
      input.manifestSha256 !== undefined
        ? input.manifestSha256
        : (registered?.manifestSha256 ?? null);

    const nextPointer: ControlReleasePointerRecord = {
      domainId: input.domainId,
      activeVersion: input.targetVersion,
      previousVersion,
      manifestPath: input.manifestPath,
      switchedBy: input.switchedBy,
      switchedAt,
      manifestSha256,
      storageBackend:
        input.storageBackend ??
        registered?.storageBackend ??
        existing?.storageBackend ??
        'local',
      storageBucket:
        input.storageBucket !== undefined
          ? input.storageBucket
          : (registered?.storageBucket ?? existing?.storageBucket ?? null),
      storagePrefix:
        input.storagePrefix ?? registered?.storagePrefix ?? existing?.storagePrefix ?? '',
      isSynthetic:
        input.isSynthetic ?? registered?.isSynthetic ?? existing?.isSynthetic ?? true,
      sourceMode:
        input.sourceMode ??
        registered?.sourceMode ??
        existing?.sourceMode ??
        'local-synthetic',
      pointerRevision: nextRevision,
      batchId: input.batchId !== undefined ? input.batchId : null,
    };

    this.releasePointers.set(input.domainId, cloneReleasePointer(nextPointer));
    this.releasePointerHistory.push({
      historyId: this.nextPointerHistoryId++,
      domainId: input.domainId,
      action: 'PROMOTE',
      fromVersion: existing?.activeVersion ?? null,
      toVersion: input.targetVersion,
      manifestPath: input.manifestPath,
      manifestSha256,
      pointerRevision: nextRevision,
      switchedBy: input.switchedBy,
      reason: input.reason ?? '',
      switchedAt,
    });

    return cloneReleasePointer(nextPointer);
  }

  async rollbackReleasePointer(
    input: RollbackReleasePointerInput,
  ): Promise<ControlReleasePointerRecord> {
    const existing = this.releasePointers.get(input.domainId);
    if (!existing) {
      throw new Error(`No release pointer found for domain: ${input.domainId}`);
    }
    const currentRevision = existing.pointerRevision ?? 0;
    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      throw new ReleasePointerConflictError(
        `Release pointer revision conflict for ${input.domainId}: expected ${input.expectedRevision}, got ${currentRevision}`,
      );
    }

    const targetVersion = input.targetVersion?.trim() || existing.previousVersion;
    if (!targetVersion) {
      throw new Error(`No rollback target version available for domain: ${input.domainId}`);
    }

    const registered = this.lakeVersions.get(makeLakeVersionKey(input.domainId, targetVersion));
    if (input.requireRegisteredVersion && !registered) {
      throw new Error(
        `Rollback target version ${targetVersion} is not registered for domain: ${input.domainId}`,
      );
    }

    const nextRevision = currentRevision + 1;
    const switchedAt = this.nowIso();
    const manifestPath =
      registered?.manifestPath ?? `lake/v=${targetVersion}/release-manifest.json`;
    const manifestSha256 = registered?.manifestSha256 ?? input.manifestSha256 ?? null;

    const nextPointer: ControlReleasePointerRecord = {
      domainId: input.domainId,
      activeVersion: targetVersion,
      previousVersion: existing.activeVersion,
      manifestPath,
      switchedBy: input.switchedBy,
      switchedAt,
      manifestSha256,
      storageBackend: registered?.storageBackend ?? existing.storageBackend ?? 'local',
      storageBucket:
        registered !== undefined
          ? registered.storageBucket
          : (existing.storageBucket ?? null),
      storagePrefix: registered?.storagePrefix ?? existing.storagePrefix ?? '',
      isSynthetic: registered?.isSynthetic ?? existing.isSynthetic ?? true,
      sourceMode: registered?.sourceMode ?? existing.sourceMode ?? 'local-synthetic',
      pointerRevision: nextRevision,
      batchId: null,
    };

    this.releasePointers.set(input.domainId, cloneReleasePointer(nextPointer));
    this.releasePointerHistory.push({
      historyId: this.nextPointerHistoryId++,
      domainId: input.domainId,
      action: 'ROLLBACK',
      fromVersion: existing.activeVersion,
      toVersion: targetVersion,
      manifestPath,
      manifestSha256,
      pointerRevision: nextRevision,
      switchedBy: input.switchedBy,
      reason: input.reason ?? '',
      switchedAt,
    });

    return cloneReleasePointer(nextPointer);
  }

  async listReleasePointerHistory(
    domainId: string,
    limit?: number,
  ): Promise<readonly ReleasePointerHistoryRecord[]> {
    const normalizedLimit = normalizeMemoryLimit(limit);
    const out: ReleasePointerHistoryRecord[] = [];
    for (let i = this.releasePointerHistory.length - 1; i >= 0; i -= 1) {
      const item = this.releasePointerHistory[i]!;
      if (item.domainId !== domainId) {
        continue;
      }
      out.push(cloneReleasePointerHistory(item));
      if (normalizedLimit !== undefined && out.length >= normalizedLimit) {
        break;
      }
    }
    return out;
  }

  async upsertFieldBinding(binding: EtlFieldBindingRecord): Promise<void> {
    this.fieldBindings.set(makeFieldBindingKey(binding), cloneFieldBinding(binding));
  }

  async listFieldBindings(domainId?: string): Promise<readonly EtlFieldBindingRecord[]> {
    const out: EtlFieldBindingRecord[] = [];
    for (const binding of this.fieldBindings.values()) {
      if (domainId === undefined || binding.domainId === domainId) {
        out.push(cloneFieldBinding(binding));
      }
    }
    return out.sort((a, b) => makeFieldBindingKey(a).localeCompare(makeFieldBindingKey(b)));
  }

  async upsertBatchAudit(audit: EtlBatchAuditRecord): Promise<void> {
    this.batchAudits.set(audit.batchId, cloneBatchAudit(audit));
  }

  async listBatchAudits(
    domainId?: string,
    limit?: number,
  ): Promise<readonly EtlBatchAuditRecord[]> {
    const out: EtlBatchAuditRecord[] = [];
    for (const audit of this.batchAudits.values()) {
      if (domainId === undefined || audit.domainId === domainId) {
        out.push(cloneBatchAudit(audit));
      }
    }
    out.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.batchId.localeCompare(a.batchId));
    return limit !== undefined ? out.slice(0, Math.max(0, limit)) : out;
  }

  async upsertDailyReport(report: DailyReportArchiveRecord): Promise<DailyReportArchiveRecord> {
    const key = makeDailyReportKey(
      report.domainId,
      report.reportDate,
      report.deptId,
      report.reportType,
    );
    const existing = this.dailyReports.get(key);
    const assignedId = existing?.reportId ?? report.reportId ?? this.nextReportId++;
    const stored: DailyReportArchiveRecord = {
      ...cloneDailyReport(report),
      reportId: assignedId,
    };
    this.dailyReports.set(key, stored);
    return cloneDailyReport(stored);
  }

  async listDailyReports(
    filter: DailyReportFilter = {},
  ): Promise<readonly DailyReportArchiveRecord[]> {
    const out: DailyReportArchiveRecord[] = [];
    for (const report of this.dailyReports.values()) {
      if (filter.domainId !== undefined && report.domainId !== filter.domainId) continue;
      if (filter.reportDate !== undefined && report.reportDate !== filter.reportDate) continue;
      if (filter.deptId !== undefined && report.deptId !== filter.deptId) continue;
      if (filter.reportType !== undefined && report.reportType !== filter.reportType) continue;
      out.push(cloneDailyReport(report));
    }
    out.sort(
      (a, b) =>
        b.reportDate.localeCompare(a.reportDate) ||
        (b.reportId ?? 0) - (a.reportId ?? 0),
    );
    return filter.limit !== undefined ? out.slice(0, Math.max(0, filter.limit)) : out;
  }

  protected appendAuditLogSync(entry: NewPermAuditLogEntry): PermAuditLogRecord {
    const record: PermAuditLogRecord = {
      auditId: this.nextAuditId++,
      occurredAt: entry.occurredAt ?? this.nowIso(),
      actorUserId: entry.actorUserId ?? null,
      targetUserId: entry.targetUserId ?? null,
      eventAction: entry.eventAction,
      channel: entry.channel,
      resourceKind: entry.resourceKind ?? null,
      permHash: entry.permHash ?? null,
      decision: entry.decision,
      detail: cloneUnknown(entry.detail ?? {}),
    };
    this.auditLogs.push(record);
    return cloneAuditRecord(record);
  }

  async appendAuditLog(entry: NewPermAuditLogEntry): Promise<PermAuditLogRecord> {
    return this.appendAuditLogSync(entry);
  }

  protected exportDurableState(): InMemoryDurableState {
    const upstreamTokens: Array<readonly [string, UpstreamTokenRecord]> = [];
    for (const [sessionId, tokens] of this.upstreamTokens.entries()) {
      const session = this.sessions.get(sessionId);
      if (session && session.status === 'active') {
        upstreamTokens.push([sessionId, cloneUpstreamTokens(tokens)]);
      }
    }
    return {
      securityEpoch: cloneEpochState(this.securityEpoch),
      sessions: Array.from(this.sessions.values(), (session) => cloneSession(session)),
      upstreamTokens,
      oauthTransactions: Array.from(this.oauthTransactions.values(), (tx) => ({ ...tx })),
      departments: Array.from(this.departments.values(), (dept) => cloneDepartment(dept)),
      users: Array.from(this.users.values(), (user) => cloneUser(user)),
      orgCursors: Array.from(this.orgCursors.values(), (cursor) => ({ ...cursor })),
      latestCursorProviderId: this.latestCursorProviderId,
      processedOrgEventIds: Array.from(this.processedOrgEvents),
      deviceCodes: Array.from(this.deviceCodes.values(), (code) => cloneDeviceCode(code)),
      policies: Array.from(this.policies.values(), (policy) => clonePolicy(policy)),
      permissionsConfigs: Object.fromEntries(
        Array.from(this.permissionsConfigs.entries(), ([domainId, cfg]) => [
          domainId,
          buildSlimPermissionsConfigBlob(clonePermissionsConfig(cfg)),
        ]),
      ),
      userRoleAssignments: Array.from(this.userRoleAssignments.values())
        .flat()
        .map((row) => ({ ...row }))
        .sort(
          (a, b) =>
            a.domainId.localeCompare(b.domainId) ||
            a.userId.localeCompare(b.userId) ||
            (a.orderIndex ?? 0) - (b.orderIndex ?? 0) ||
            a.roleId.localeCompare(b.roleId),
        ),
      loginAllowlist: Array.from(this.loginAllowlistEntries.values())
        .flat()
        .map((row) => ({ ...row }))
        .sort(
          (a, b) =>
            a.domainId.localeCompare(b.domainId) ||
            a.entryType.localeCompare(b.entryType) ||
            a.entryValue.localeCompare(b.entryValue),
        ),
      savedViews: Array.from(this.savedViews.values(), (view) => cloneSavedView(view)).sort(
        (a, b) =>
          normalizeSavedViewDomainId(a.domainId).localeCompare(
            normalizeSavedViewDomainId(b.domainId),
          ) ||
          a.userId.localeCompare(b.userId) ||
          a.scope.localeCompare(b.scope) ||
          compareSavedViews(a, b),
      ),
      reportRoutines: Array.from(this.reportRoutines.values(), (routine) =>
        cloneUnknown(routine),
      ).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)),
      reportRuns: Array.from(this.reportRuns.values(), (run) => cloneUnknown(run)).sort(
        (a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId),
      ),
      reportScheduleLeases: Array.from(this.reportScheduleLeases.values(), (lease) =>
        cloneUnknown(lease),
      ).sort((a, b) => b.scheduledSlot.localeCompare(a.scheduledSlot) || a.leaseKey.localeCompare(b.leaseKey)),
      auditLogs: this.auditLogs.map((entry) => cloneAuditRecord(entry)),
      nextAuditId: this.nextAuditId,
    };
  }

  protected importDurableState(state: InMemoryDurableState): void {
    this.securityEpoch = {
      ...cloneEpochState(state.securityEpoch),
      sessionRevision: state.securityEpoch.sessionRevision ?? 1,
      orgRevision: state.securityEpoch.orgRevision ?? 1,
    };

    this.sessions.clear();
    for (const session of state.sessions) {
      this.sessions.set(session.sessionId, cloneSession(session));
    }

    this.upstreamTokens.clear();
    for (const [sessionId, tokens] of state.upstreamTokens) {
      const session = this.sessions.get(sessionId);
      if (session && session.status === 'active') {
        this.upstreamTokens.set(sessionId, cloneUpstreamTokens(tokens));
      }
    }

    this.oauthTransactions.clear();
    for (const tx of state.oauthTransactions ?? []) {
      this.oauthTransactions.set(tx.state, { ...tx });
    }

    this.departments.clear();
    for (const dept of state.departments) {
      this.departments.set(dept.deptId, cloneDepartment(dept));
    }

    this.users.clear();
    this.externalSubjectIndex.clear();
    for (const user of state.users) {
      const cloned = cloneUser(user);
      this.users.set(cloned.userId, cloned);
      for (const key of collectExternalSubjectKeys(cloned)) {
        this.externalSubjectIndex.set(key, cloned.userId);
      }
    }

    this.orgCursors.clear();
    for (const cursor of state.orgCursors) {
      this.orgCursors.set(cursor.providerId, { ...cursor });
    }
    this.latestCursorProviderId = state.latestCursorProviderId;

    this.processedOrgEvents.clear();
    for (const eventId of state.processedOrgEventIds) {
      if (eventId) {
        this.processedOrgEvents.add(eventId);
      }
    }

    this.deviceCodes.clear();
    this.deviceCodeHashIndex.clear();
    this.userCodeIndex.clear();
    for (const code of state.deviceCodes) {
      const cloned = cloneDeviceCode(code);
      this.deviceCodes.set(cloned.deviceCodeId, cloned);
      this.deviceCodeHashIndex.set(cloned.deviceCodeHash, cloned.deviceCodeId);
      this.userCodeIndex.set(cloned.userCode, cloned.deviceCodeId);
    }

    this.policies.clear();
    for (const policy of state.policies) {
      this.policies.set(policy.id, clonePolicy(policy));
    }

    this.permissionsConfigs.clear();
    this.userRoleAssignments.clear();
    this.loginAllowlistEntries.clear();
    const hasNormalizedAssignmentsField = state.userRoleAssignments !== undefined;
    const hasNormalizedAllowlistField = state.loginAllowlist !== undefined;
    if (state.userRoleAssignments) {
      for (const row of state.userRoleAssignments) {
        const list = this.userRoleAssignments.get(row.domainId) ?? [];
        list.push({ ...row });
        this.userRoleAssignments.set(row.domainId, list);
      }
    }
    if (state.loginAllowlist) {
      for (const row of state.loginAllowlist) {
        const list = this.loginAllowlistEntries.get(row.domainId) ?? [];
        list.push({ ...row });
        this.loginAllowlistEntries.set(row.domainId, list);
      }
    }
    if (state.permissionsConfigs) {
      for (const [domainId, cfg] of Object.entries(state.permissionsConfigs)) {
        const cloned = clonePermissionsConfig(cfg);
        if (!hasNormalizedAssignmentsField && !this.userRoleAssignments.has(domainId)) {
          const extracted = extractNormalizedUserRoleAssignments(
            domainId,
            cloned,
            cloned.updatedBy ?? null,
            cloned.updatedAt,
          );
          if (extracted.length > 0) {
            this.userRoleAssignments.set(domainId, extracted);
          }
        }
        if (!hasNormalizedAllowlistField && !this.loginAllowlistEntries.has(domainId)) {
          const extracted = extractNormalizedLoginAllowlistEntries(
            domainId,
            cloned,
            cloned.updatedBy ?? null,
            cloned.updatedAt,
          );
          if (extracted.length > 0) {
            this.loginAllowlistEntries.set(domainId, extracted);
          }
        }
        this.permissionsConfigs.set(domainId, buildSlimPermissionsConfigBlob(cloned));
      }
    }

    this.savedViews.clear();
    if (state.savedViews) {
      for (const view of state.savedViews) {
        const cloned = cloneSavedView(view);
        this.savedViews.set(makeSavedViewKey(cloned.domainId, cloned.id), cloned);
      }
    }

    this.reportRoutines.clear();
    if (state.reportRoutines) {
      for (const routine of state.reportRoutines) {
        this.reportRoutines.set(routine.id, cloneUnknown(routine));
      }
    }

    this.reportRuns.clear();
    if (state.reportRuns) {
      for (const run of state.reportRuns) {
        this.reportRuns.set(run.runId, cloneUnknown(run));
      }
    }

    this.reportScheduleLeases.clear();
    if (state.reportScheduleLeases) {
      for (const lease of state.reportScheduleLeases) {
        this.reportScheduleLeases.set(lease.leaseKey, cloneUnknown(lease));
      }
    }

    this.auditLogs.length = 0;
    let maxAuditId = 0;
    for (const entry of state.auditLogs) {
      const cloned = cloneAuditRecord(entry);
      this.auditLogs.push(cloned);
      if (cloned.auditId > maxAuditId) {
        maxAuditId = cloned.auditId;
      }
    }
    this.nextAuditId = Math.max(state.nextAuditId ?? 1, maxAuditId + 1);
  }

  async listAuditLogs(filter: AuditLogFilter = {}): Promise<readonly PermAuditLogRecord[]> {
    const matches: PermAuditLogRecord[] = [];
    for (let i = this.auditLogs.length - 1; i >= 0; i -= 1) {
      const entry = this.auditLogs[i]!;
      if (filter.actorUserId !== undefined && entry.actorUserId !== filter.actorUserId) continue;
      if (filter.targetUserId !== undefined && entry.targetUserId !== filter.targetUserId) continue;
      if (filter.eventAction !== undefined && entry.eventAction !== filter.eventAction) continue;
      if (filter.channel !== undefined && entry.channel !== filter.channel) continue;
      matches.push(cloneAuditRecord(entry));
      if (filter.limit !== undefined && matches.length >= Math.max(0, filter.limit)) {
        break;
      }
    }
    return matches;
  }

  async listSavedViews(
    userId: string,
    scope?: string,
    domainId?: string,
  ): Promise<readonly SavedViewRecord[]> {
    const filterDomainId =
      domainId !== undefined ? normalizeSavedViewDomainId(domainId) : undefined;
    const out: SavedViewRecord[] = [];
    for (const view of this.savedViews.values()) {
      if (view.userId !== userId) continue;
      if (scope !== undefined && view.scope !== scope) continue;
      if (
        filterDomainId !== undefined &&
        normalizeSavedViewDomainId(view.domainId) !== filterDomainId
      ) {
        continue;
      }
      out.push(cloneSavedView(view));
    }
    return out.sort(compareSavedViews);
  }

  private findSavedViewEntry(
    id: string,
    domainId?: string,
  ): { readonly key: string; readonly record: SavedViewRecord } | null {
    if (domainId !== undefined) {
      const key = makeSavedViewKey(domainId, id);
      const found = this.savedViews.get(key);
      return found ? { key, record: found } : null;
    }
    const defaultKey = makeSavedViewKey(DEFAULT_SAVED_VIEW_DOMAIN_ID, id);
    const defaultFound = this.savedViews.get(defaultKey);
    if (defaultFound) {
      return { key: defaultKey, record: defaultFound };
    }
    for (const [key, view] of this.savedViews.entries()) {
      if (view.id === id) {
        return { key, record: view };
      }
    }
    return null;
  }

  async getSavedView(id: string, domainId?: string): Promise<SavedViewRecord | null> {
    const found = this.findSavedViewEntry(id, domainId);
    return found ? cloneSavedView(found.record) : null;
  }

  async upsertSavedView(input: UpsertSavedViewInput): Promise<SavedViewRecord> {
    const id = input.id.trim();
    const userId = input.userId.trim();
    const scope = input.scope.trim();
    const name = input.name.trim();
    const domainId = normalizeSavedViewDomainId(input.domainId);
    if (!id || !userId || !scope || !name) {
      throw new Error('upsertSavedView requires non-empty id, userId, scope, and name');
    }

    const key = makeSavedViewKey(domainId, id);
    const existing = this.savedViews.get(key);
    if (existing && existing.userId !== userId) {
      throw new SavedViewOwnershipError();
    }

    let orderIndex: number;
    if (input.orderIndex !== undefined) {
      if (!Number.isInteger(input.orderIndex) || input.orderIndex < 0) {
        throw new Error('upsertSavedView orderIndex must be a non-negative integer');
      }
      orderIndex = input.orderIndex;
    } else if (existing && existing.scope === scope) {
      orderIndex = existing.orderIndex;
    } else {
      let maxOrder = -1;
      for (const view of this.savedViews.values()) {
        if (
          normalizeSavedViewDomainId(view.domainId) === domainId &&
          view.userId === userId &&
          view.scope === scope &&
          view.id !== id
        ) {
          if (view.orderIndex > maxOrder) {
            maxOrder = view.orderIndex;
          }
        }
      }
      orderIndex = maxOrder + 1;
    }

    const now = this.nowIso();
    const record: SavedViewRecord = {
      id,
      domainId,
      userId,
      scope,
      name,
      config: cloneUnknown(input.config),
      orderIndex,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    this.savedViews.set(key, record);
    return cloneSavedView(record);
  }

  async deleteSavedView(
    userId: string,
    id: string,
    domainId?: string,
  ): Promise<DeleteSavedViewResult> {
    const found = this.findSavedViewEntry(id, domainId);
    if (!found) {
      return { deleted: false, reason: 'not_found' };
    }
    if (found.record.userId !== userId) {
      return { deleted: false, reason: 'forbidden' };
    }
    this.savedViews.delete(found.key);
    return { deleted: true };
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
      domainId !== undefined ? normalizeSavedViewDomainId(domainId) : undefined;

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

    const resolvedKeyById = new Map<string, string>();
    for (const id of normalizedIds) {
      const found = this.findSavedViewEntry(id, filterDomainId);
      if (!found) {
        throw new SavedViewNotFoundError(
          filterDomainId !== undefined
            ? `Saved view not found in domain "${filterDomainId}": ${id}`
            : `Saved view not found: ${id}`,
        );
      }
      if (found.record.userId !== userId) {
        throw new SavedViewOwnershipError();
      }
      if (found.record.scope !== normalizedScope) {
        throw new SavedViewNotFoundError(`Saved view not found in scope "${normalizedScope}": ${id}`);
      }
      resolvedKeyById.set(id, found.key);
    }

    const currentInScope = Array.from(this.savedViews.entries())
      .filter(
        ([, view]) =>
          view.userId === userId &&
          view.scope === normalizedScope &&
          (filterDomainId === undefined ||
            normalizeSavedViewDomainId(view.domainId) === filterDomainId),
      )
      .sort(([, a], [, b]) => compareSavedViews(a, b));

    const orderedKeys = normalizedIds.map((id) => resolvedKeyById.get(id)!);
    const orderedKeySet = new Set(orderedKeys);
    const remainingKeys = currentInScope
      .map(([key]) => key)
      .filter((key) => !orderedKeySet.has(key));

    const finalOrderKeys = [...orderedKeys, ...remainingKeys];
    const now = this.nowIso();
    const updatedViews: SavedViewRecord[] = [];
    for (let idx = 0; idx < finalOrderKeys.length; idx += 1) {
      const key = finalOrderKeys[idx]!;
      const existing = this.savedViews.get(key)!;
      const nextRecord: SavedViewRecord =
        existing.orderIndex === idx
          ? existing
          : {
              ...existing,
              orderIndex: idx,
              updatedAt: now,
            };
      this.savedViews.set(key, nextRecord);
      updatedViews.push(cloneSavedView(nextRecord));
    }

    return updatedViews;
  }

  async listReportRoutines(
    domainId: string,
    ownerUserId: string,
  ): Promise<readonly ReportRoutineRecord[]> {
    const out: ReportRoutineRecord[] = [];
    for (const routine of this.reportRoutines.values()) {
      if (routine.domainId !== domainId || routine.ownerUserId !== ownerUserId) continue;
      out.push(cloneUnknown(routine));
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }

  async listDueReportRoutines(
    domainId: string,
    nowIso: string,
  ): Promise<readonly ReportRoutineRecord[]> {
    const nowTime = Date.parse(nowIso);
    const out: ReportRoutineRecord[] = [];
    for (const routine of this.reportRoutines.values()) {
      if (routine.domainId !== domainId || !routine.enabled || !routine.nextRunAt) continue;
      const nextTime = Date.parse(routine.nextRunAt);
      if (Number.isFinite(nextTime) && Number.isFinite(nowTime) && nextTime <= nowTime) {
        out.push(cloneUnknown(routine));
      }
    }
    return out.sort(
      (a, b) =>
        (a.nextRunAt ?? '').localeCompare(b.nextRunAt ?? '') || a.id.localeCompare(b.id),
    );
  }

  async getReportRoutine(id: string): Promise<ReportRoutineRecord | null> {
    const found = this.reportRoutines.get(id);
    return found ? cloneUnknown(found) : null;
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

    const existing = this.reportRoutines.get(id);
    if (existing && (existing.ownerUserId !== ownerUserId || existing.domainId !== domainId)) {
      throw new ReportRoutineOwnershipError();
    }

    const now = this.nowIso();
    const record: ReportRoutineRecord = {
      id,
      domainId,
      ownerUserId,
      name,
      instruction,
      schedule: cloneUnknown(input.schedule),
      sources: [...input.sources],
      destination: input.destination.trim() || 'workspace',
      model: input.model.trim() || 'auto',
      enabled: Boolean(input.enabled),
      nextRunAt: input.nextRunAt ?? null,
      lastRunAt: input.lastRunAt !== undefined ? input.lastRunAt : (existing?.lastRunAt ?? null),
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    this.reportRoutines.set(id, record);
    return cloneUnknown(record);
  }

  async deleteReportRoutine(
    ownerUserId: string,
    domainId: string,
    id: string,
  ): Promise<DeleteReportRoutineResult> {
    const existing = this.reportRoutines.get(id);
    if (!existing) {
      return { deleted: false, reason: 'not_found' };
    }
    if (existing.ownerUserId !== ownerUserId || existing.domainId !== domainId) {
      return { deleted: false, reason: 'forbidden' };
    }
    this.reportRoutines.delete(id);
    for (const [runId, run] of this.reportRuns.entries()) {
      if (run.routineId === id) {
        this.reportRuns.delete(runId);
      }
    }
    for (const [leaseKey, lease] of this.reportScheduleLeases.entries()) {
      if (lease.routineId === id) {
        this.reportScheduleLeases.delete(leaseKey);
      }
    }
    return { deleted: true };
  }

  async createReportRun(record: ReportRunRecord): Promise<ReportRunRecord> {
    const runId = record.runId.trim();
    if (!runId || !record.routineId.trim() || !record.domainId.trim() || !record.ownerUserId.trim()) {
      throw new Error('createReportRun requires non-empty runId, routineId, domainId, and ownerUserId');
    }
    const stored = cloneUnknown(record);
    this.reportRuns.set(runId, stored);
    return cloneUnknown(stored);
  }

  async recordReportRoutineRun(
    record: ReportRunRecord,
    resolveNextRunAt: (latest: ReportRoutineRecord) => string | null,
    leaseGuard?: ReportLeaseFenceGuard,
  ): Promise<RecordReportRoutineRunResult> {
    const runId = record.runId.trim();
    if (!runId || !record.routineId.trim() || !record.domainId.trim() || !record.ownerUserId.trim()) {
      throw new Error('recordReportRoutineRun requires non-empty runId, routineId, domainId, and ownerUserId');
    }
    if (leaseGuard) {
      const lease = this.reportScheduleLeases.get(leaseGuard.leaseKey.trim());
      if (
        !lease ||
        lease.status !== 'acquired' ||
        lease.ownerId !== leaseGuard.ownerId.trim() ||
        lease.fenceToken !== leaseGuard.fenceToken
      ) {
        return { recorded: false, routine: null, run: null };
      }
    }
    const latest = this.reportRoutines.get(record.routineId);
    if (
      !latest ||
      latest.ownerUserId !== record.ownerUserId ||
      latest.domainId !== record.domainId
    ) {
      return { recorded: false, routine: null, run: null };
    }
    const storedRun = cloneUnknown(record);
    this.reportRuns.set(runId, storedRun);
    const updatedRoutine: ReportRoutineRecord = {
      ...latest,
      lastRunAt: record.completedAt,
      nextRunAt: resolveNextRunAt(cloneUnknown(latest)),
      updatedAt: this.nowIso(),
    };
    this.reportRoutines.set(latest.id, updatedRoutine);
    return {
      recorded: true,
      routine: cloneUnknown(updatedRoutine),
      run: cloneUnknown(storedRun),
    };
  }

  async advanceReportRoutineSchedule(
    ownerUserId: string,
    domainId: string,
    routineId: string,
    lastRunAt: string | null,
    resolveNextRunAt: (latest: ReportRoutineRecord) => string | null,
    expectedNextRunAt?: string | null,
  ): Promise<ReportRoutineRecord | null> {
    const latest = this.reportRoutines.get(routineId);
    if (!latest || latest.ownerUserId !== ownerUserId || latest.domainId !== domainId) {
      return null;
    }
    if (expectedNextRunAt !== undefined && latest.nextRunAt !== expectedNextRunAt) {
      return null;
    }
    const updatedRoutine: ReportRoutineRecord = {
      ...latest,
      ...(lastRunAt !== null ? { lastRunAt } : {}),
      nextRunAt: resolveNextRunAt(cloneUnknown(latest)),
      updatedAt: this.nowIso(),
    };
    this.reportRoutines.set(latest.id, updatedRoutine);
    return cloneUnknown(updatedRoutine);
  }

  async listReportRuns(filter: ReportRunListFilter): Promise<readonly ReportRunRecord[]> {
    const out: ReportRunRecord[] = [];
    for (const run of this.reportRuns.values()) {
      if (run.domainId !== filter.domainId || run.ownerUserId !== filter.ownerUserId) continue;
      if (filter.routineId !== undefined && run.routineId !== filter.routineId) continue;
      out.push(cloneUnknown(run));
    }
    out.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId));
    if (filter.limit !== undefined) {
      return out.slice(0, Math.max(0, filter.limit));
    }
    return out;
  }

  async getReportRun(runId: string): Promise<ReportRunRecord | null> {
    const found = this.reportRuns.get(runId);
    return found ? cloneUnknown(found) : null;
  }

  private pruneTerminalReportLeases(maxTotal = 500): void {
    if (this.reportScheduleLeases.size <= maxTotal) {
      return;
    }
    const evictable: ReportScheduleLeaseRecord[] = [];
    for (const lease of this.reportScheduleLeases.values()) {
      if (lease.status === 'acquired') {
        continue;
      }
      const routine = this.reportRoutines.get(lease.routineId);
      if (routine?.nextRunAt) {
        const nextMs = Date.parse(routine.nextRunAt);
        const slotMs = Date.parse(lease.scheduledSlot);
        if (Number.isFinite(nextMs) && Number.isFinite(slotMs) && slotMs >= nextMs) {
          continue;
        }
      }
      evictable.push(lease);
    }
    evictable.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.leaseKey.localeCompare(b.leaseKey));
    const excess = this.reportScheduleLeases.size - maxTotal;
    for (let i = 0; i < Math.min(excess, evictable.length); i += 1) {
      this.reportScheduleLeases.delete(evictable[i]!.leaseKey);
    }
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

    const routine = this.reportRoutines.get(routineId);
    if (!routine || routine.domainId !== domainId) {
      const fkErr = new Error(`Report routine not found for lease acquisition: ${routineId}`) as Error & {
        code: string;
      };
      fkErr.code = '23503';
      throw fkErr;
    }

    const scheduledSlot = new Date(slotMs).toISOString();
    const parsedNowMs = input.nowIso !== undefined ? Date.parse(input.nowIso) : this.nowMs();
    const nowTimeMs = Number.isFinite(parsedNowMs) ? parsedNowMs : this.nowMs();
    const nowIso = new Date(nowTimeMs).toISOString();
    const expiresAt = new Date(nowTimeMs + Math.floor(input.leaseTtlMs)).toISOString();

    for (const [existingKey, existingLease] of this.reportScheduleLeases.entries()) {
      if (
        existingKey !== leaseKey &&
        existingLease.routineId === routineId &&
        existingLease.scheduledSlot === scheduledSlot
      ) {
        return { acquired: false, lease: cloneUnknown(existingLease) };
      }
    }

    const existing = this.reportScheduleLeases.get(leaseKey);
    let nextFenceToken = 1;
    if (existing) {
      const tupleMatches =
        existing.domainId === domainId &&
        existing.routineId === routineId &&
        existing.scheduledSlot === scheduledSlot;
      const existingExpiresMs = Date.parse(existing.expiresAt);
      const canTakeOver =
        tupleMatches &&
        existing.status === 'acquired' &&
        Number.isFinite(existingExpiresMs) &&
        existingExpiresMs <= nowTimeMs;
      if (!canTakeOver) {
        return { acquired: false, lease: cloneUnknown(existing) };
      }
      nextFenceToken = existing.fenceToken + 1;
    }

    const record: ReportScheduleLeaseRecord = {
      leaseKey,
      domainId,
      routineId,
      scheduledSlot,
      ownerId,
      fenceToken: nextFenceToken,
      status: 'acquired',
      acquiredAt: nowIso,
      expiresAt,
      completedAt: null,
      runId: null,
      lastError: null,
      updatedAt: nowIso,
    };
    this.reportScheduleLeases.set(leaseKey, record);
    this.pruneTerminalReportLeases();
    return { acquired: true, lease: cloneUnknown(record) };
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
    const existing = this.reportScheduleLeases.get(leaseKey);
    if (
      !existing ||
      existing.ownerId !== ownerId ||
      existing.status !== 'acquired' ||
      (input.fenceToken !== undefined && existing.fenceToken !== input.fenceToken)
    ) {
      return null;
    }
    const completedAt =
      input.completedAt !== undefined && Number.isFinite(Date.parse(input.completedAt))
        ? new Date(Date.parse(input.completedAt)).toISOString()
        : this.nowIso();
    const updated: ReportScheduleLeaseRecord = {
      ...existing,
      status: input.status,
      completedAt,
      runId: input.runId ?? null,
      lastError: input.error ?? null,
      updatedAt: completedAt,
    };
    this.reportScheduleLeases.set(leaseKey, updated);
    this.pruneTerminalReportLeases();
    return cloneUnknown(updated);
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
    const existing = this.reportScheduleLeases.get(trimmedKey);
    if (
      !existing ||
      existing.ownerId !== trimmedOwner ||
      existing.status !== 'acquired' ||
      (fenceToken !== undefined && existing.fenceToken !== fenceToken)
    ) {
      return false;
    }
    this.reportScheduleLeases.delete(trimmedKey);
    return true;
  }

  async getReportLease(leaseKey: string): Promise<ReportScheduleLeaseRecord | null> {
    const found = this.reportScheduleLeases.get(leaseKey.trim());
    return found ? cloneUnknown(found) : null;
  }
}
