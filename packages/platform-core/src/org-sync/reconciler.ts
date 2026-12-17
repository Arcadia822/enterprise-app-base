import type {
  AuthUserIdentity,
  ErrorCode,
  IdentityOrgProvider,
  OrgChangeEvent,
  OrgCircuitBreakerStatus,
  OrgDepartmentNode,
  OrgDirectoryDepartmentRecord,
  OrgDirectoryUserRecord,
  OrgReconcileRequest,
  OrgReconciliationReport,
  OrgSyncCursor,
  OrgSyncEventReceipt,
  OrgSyncEventType,
  OrgUserAttributes,
  OrgUserNode,
  PlatformRole,
} from '@local-bi/contracts';
import {
  ERROR_CODES,
  extractExternalIdentities,
  normalizeExternalIdentities,
} from '@local-bi/contracts';
import type { SessionStore, SyncUserSessionsPatch } from '../auth/session-store.ts';
import { GUEST_USER_ID } from '../auth/guest-session.ts';
import type { OrgDirectoryStore } from './directory-store.ts';

const DEFAULT_CB_THRESHOLD_RATIO = 0.1;
const DEFAULT_CB_MIN_BASELINE = 10;
const DEFAULT_MAX_PULL_PAGES = 100;

const VALID_EVENT_TYPES = new Set<OrgSyncEventType>([
  'department.created',
  'department.updated',
  'department.deleted',
  'user.created',
  'user.updated',
  'user.deleted',
]);

export interface OrgSyncCircuitBreakerOptions {
  readonly thresholdRatio?: number;
  readonly minBaseline?: number;
}

export interface OrgSyncServiceOptions {
  readonly provider: IdentityOrgProvider;
  readonly store: OrgDirectoryStore;
  readonly sessionStore?: SessionStore;
  readonly circuitBreaker?: OrgSyncCircuitBreakerOptions;
  readonly nowMs?: () => number;
  readonly snapshotPath?: string;
}

export interface OrgSyncPullResult {
  readonly receipts: readonly OrgSyncEventReceipt[];
  readonly cursor: OrgSyncCursor | null;
}

export interface ResolvedEffectiveIdentityResult {
  readonly allowed: boolean;
  readonly identity: AuthUserIdentity;
  readonly reason?: 'user_inactive';
}

export class OrgSyncError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'OrgSyncError';
    this.code = code;
  }
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildReconciledUserAttributes(
  inAttrs: Record<string, unknown> | undefined,
  prevAttrs: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const prevFeishuUserId = nonEmptyString(prevAttrs?.feishuUserId);
  if (inAttrs === undefined) {
    return prevFeishuUserId !== undefined ? { feishuUserId: prevFeishuUserId } : undefined;
  }
  const nextAttrs: Record<string, unknown> = { ...inAttrs };
  if ('feishuUserId' in inAttrs) {
    const normalized = nonEmptyString(inAttrs.feishuUserId);
    if (normalized !== undefined) {
      nextAttrs.feishuUserId = normalized;
    } else {
      delete nextAttrs.feishuUserId;
    }
  } else if (prevFeishuUserId !== undefined) {
    nextAttrs.feishuUserId = prevFeishuUserId;
  }
  return nextAttrs;
}

function resolveDepartmentNameFromRecord(
  dept: OrgDirectoryDepartmentRecord | null | undefined,
): string | undefined {
  if (!dept || dept.isDeleted) {
    return undefined;
  }
  return nonEmptyString(dept.name);
}

function resolveAttributePatch(
  nextAttrs: Record<string, unknown> | undefined,
  prevAttrs: Record<string, unknown> | undefined,
  key: 'email' | 'avatarUrl' | 'feishuUserId',
): string | null | undefined {
  const nextVal = nonEmptyString(nextAttrs?.[key]);
  if (nextVal !== undefined) {
    return nextVal;
  }
  const hadPrev = nonEmptyString(prevAttrs?.[key]) !== undefined;
  return hadPrev ? null : undefined;
}

function buildSyncUserPatch(
  user: {
    readonly primaryDeptId: string;
    readonly ancestorDeptIds: readonly string[];
    readonly permVersion: number;
    readonly roles: readonly PlatformRole[];
    readonly displayName: string;
    readonly attributes?: Record<string, unknown>;
  },
  deptMap: ReadonlyMap<string, OrgDirectoryDepartmentRecord>,
  options?: {
    readonly prevAttrs?: Record<string, unknown>;
    readonly prevPrimaryDeptId?: string;
  },
): SyncUserSessionsPatch {
  const dept = deptMap.get(user.primaryDeptId);
  const activeDeptName = resolveDepartmentNameFromRecord(dept);
  const deptChanged =
    options?.prevPrimaryDeptId !== undefined && options.prevPrimaryDeptId !== user.primaryDeptId;
  const departmentName: string | null | undefined =
    activeDeptName !== undefined
      ? activeDeptName
      : dept?.isDeleted || deptChanged
        ? null
        : undefined;
  const email = resolveAttributePatch(user.attributes, options?.prevAttrs, 'email');
  const avatarUrl = resolveAttributePatch(user.attributes, options?.prevAttrs, 'avatarUrl');
  const feishuUserId = resolveAttributePatch(user.attributes, options?.prevAttrs, 'feishuUserId');
  return {
    departmentId: user.primaryDeptId,
    ...(departmentName !== undefined ? { departmentName } : {}),
    ancestorDeptIds: user.ancestorDeptIds,
    permVersion: user.permVersion,
    roles: user.roles,
    displayName: user.displayName,
    ...(email !== undefined ? { email } : {}),
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    ...(feishuUserId !== undefined ? { feishuUserId } : {}),
  };
}

function normalizeThresholdRatio(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved < 0 || resolved > 1) {
    throw new OrgSyncError(
      ERROR_CODES.INVALID_ORG_SYNC_EVENT,
      `Invalid circuitBreaker thresholdRatio: ${String(resolved)}`,
    );
  }
  return resolved;
}

function normalizeMinBaseline(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 0) {
    throw new OrgSyncError(
      ERROR_CODES.INVALID_ORG_SYNC_EVENT,
      `Invalid circuitBreaker minBaseline: ${String(resolved)}`,
    );
  }
  return resolved;
}

function normalizeDeptIds(primaryDeptId: string, deptIds: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  if (primaryDeptId) {
    seen.add(primaryDeptId);
    out.push(primaryDeptId);
  }
  for (const id of deptIds) {
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function normalizeRoles(
  incoming: readonly PlatformRole[] | undefined,
  fallback?: readonly PlatformRole[],
): readonly PlatformRole[] {
  if (incoming && incoming.length > 0) {
    return [...incoming];
  }
  if (fallback && fallback.length > 0) {
    return [...fallback];
  }
  return ['platform_user'];
}

function computeDeptAncestors(
  deptId: string,
  deptMap: ReadonlyMap<string, OrgDirectoryDepartmentRecord>,
): {
  readonly ancestorDeptIds: readonly string[];
  readonly unresolvedParent: boolean;
  readonly hasCycle: boolean;
} {
  const self = deptMap.get(deptId);
  if (!self) {
    return {
      ancestorDeptIds: [deptId],
      unresolvedParent: false,
      hasCycle: false,
    };
  }

  if (self.parentDeptId === null) {
    return {
      ancestorDeptIds: [deptId],
      unresolvedParent: false,
      hasCycle: false,
    };
  }

  const directParent = deptMap.get(self.parentDeptId);
  const unresolvedParent = !directParent;

  if (self.isDeleted) {
    return {
      ancestorDeptIds: [deptId],
      unresolvedParent,
      hasCycle: false,
    };
  }

  const chainReversed: string[] = [deptId];
  const visited = new Set<string>([deptId]);
  let currId: string | null = self.parentDeptId;
  let hasCycle = false;

  while (currId !== null) {
    if (visited.has(currId)) {
      hasCycle = true;
      break;
    }
    visited.add(currId);
    const parentNode = deptMap.get(currId);
    if (!parentNode || parentNode.isDeleted) {
      break;
    }
    chainReversed.push(currId);
    currId = parentNode.parentDeptId;
  }

  chainReversed.reverse();
  return {
    ancestorDeptIds: chainReversed,
    unresolvedParent,
    hasCycle,
  };
}

function computeUserAncestorDeptIds(
  primaryDeptId: string,
  deptIds: readonly string[],
  deptMap: ReadonlyMap<string, OrgDirectoryDepartmentRecord>,
): readonly string[] {
  const orderedDepts = normalizeDeptIds(primaryDeptId, deptIds);
  const seen = new Set<string>();
  const out: string[] = [];

  for (const deptId of orderedDepts) {
    const dept = deptMap.get(deptId);
    if (dept) {
      if (dept.isDeleted) {
        continue;
      }
      for (const ancId of dept.ancestorDeptIds) {
        if (!seen.has(ancId)) {
          seen.add(ancId);
          out.push(ancId);
        }
      }
    } else if (!seen.has(deptId)) {
      seen.add(deptId);
      out.push(deptId);
    }
  }

  return out;
}

function validateOrgChangeEvent(raw: unknown): raw is OrgChangeEvent {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return false;
  }
  const ev = raw as Partial<OrgChangeEvent>;
  if (typeof ev.eventId !== 'string' || ev.eventId.length === 0) {
    return false;
  }
  if (typeof ev.eventType !== 'string' || !VALID_EVENT_TYPES.has(ev.eventType as OrgSyncEventType)) {
    return false;
  }
  if (typeof ev.eventTs !== 'number' || !Number.isFinite(ev.eventTs)) {
    return false;
  }
  if (typeof ev.providerId !== 'string' || ev.providerId.length === 0) {
    return false;
  }
  if (typeof ev.isSynthetic !== 'boolean') {
    return false;
  }

  if (ev.eventType.startsWith('department.')) {
    const dept = ev.department;
    if (!dept || typeof dept !== 'object') {
      return false;
    }
    if (typeof dept.deptId !== 'string' || dept.deptId.length === 0) {
      return false;
    }
    if (dept.parentDeptId !== null && typeof dept.parentDeptId !== 'string') {
      return false;
    }
    if (typeof dept.name !== 'string') {
      return false;
    }
    return true;
  }

  const user = ev.user;
  if (!user || typeof user !== 'object') {
    return false;
  }
  if (typeof user.externalSubjectId !== 'string' || user.externalSubjectId.length === 0) {
    return false;
  }
  if (user.status !== 'active' && user.status !== 'inactive') {
    return false;
  }
  if (typeof user.displayName !== 'string' || typeof user.primaryDeptId !== 'string') {
    return false;
  }
  if (!Array.isArray(user.deptIds)) {
    return false;
  }
  return true;
}

export class OrgSyncService {
  private readonly provider: IdentityOrgProvider;
  private readonly store: OrgDirectoryStore;
  private readonly sessionStore?: SessionStore;
  private readonly thresholdRatio: number;
  private readonly minBaseline: number;
  private readonly nowMs: () => number;
  private readonly snapshotPath?: string;

  constructor(options: OrgSyncServiceOptions) {
    this.provider = options.provider;
    this.store = options.store;
    this.sessionStore = options.sessionStore;
    this.thresholdRatio = normalizeThresholdRatio(
      options.circuitBreaker?.thresholdRatio,
      DEFAULT_CB_THRESHOLD_RATIO,
    );
    this.minBaseline = normalizeMinBaseline(
      options.circuitBreaker?.minBaseline,
      DEFAULT_CB_MIN_BASELINE,
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.snapshotPath = options.snapshotPath;
  }

  resolveEffectiveIdentity(baseIdentity: AuthUserIdentity): ResolvedEffectiveIdentityResult {
    if (baseIdentity.isGuest === true || baseIdentity.userId === GUEST_USER_ID) {
      return {
        allowed: true,
        identity: {
          ...baseIdentity,
          roles: ['platform_user'],
          isGuest: true,
          ancestorDeptIds: [...baseIdentity.ancestorDeptIds],
        },
      };
    }

    let record = this.store.getUser(baseIdentity.userId);
    if (!record && baseIdentity.externalSubjectId) {
      const providerKey = baseIdentity.externalProvider ?? this.provider.providerId;
      record = this.store.getUserByExternalSubject(providerKey, baseIdentity.externalSubjectId);
    }
    if (!record && baseIdentity.externalIdentities) {
      for (const [providerKey, subjectVal] of Object.entries(baseIdentity.externalIdentities)) {
        const found = this.store.getUserByExternalSubject(providerKey, subjectVal);
        if (found) {
          record = found;
          break;
        }
      }
    }

    if (!record) {
      const deptName =
        resolveDepartmentNameFromRecord(
          baseIdentity.departmentId ? this.store.getDepartment(baseIdentity.departmentId) : null,
        ) ?? nonEmptyString(baseIdentity.departmentName);
      return {
        allowed: true,
        identity: {
          ...baseIdentity,
          ancestorDeptIds: [...baseIdentity.ancestorDeptIds],
          roles: [...baseIdentity.roles],
          ...(baseIdentity.attributes !== undefined
            ? { attributes: { ...baseIdentity.attributes } }
            : {}),
          ...(deptName !== undefined ? { departmentName: deptName } : {}),
        },
      };
    }

    if (record.status === 'inactive') {
      return {
        allowed: false,
        identity: baseIdentity,
        reason: 'user_inactive',
      };
    }

    const preserveHydratedDept =
      record.primaryDeptId === 'dept_root' &&
      Boolean(baseIdentity.departmentId) &&
      baseIdentity.departmentId !== 'dept_root';
    const effectiveDepartmentId = preserveHydratedDept
      ? baseIdentity.departmentId
      : record.primaryDeptId;
    const effectiveAncestorDeptIds = preserveHydratedDept
      ? [...baseIdentity.ancestorDeptIds]
      : [...record.ancestorDeptIds];
    const fallbackDeptName =
      effectiveDepartmentId === baseIdentity.departmentId
        ? nonEmptyString(baseIdentity.departmentName)
        : undefined;
    const resolvedDeptName =
      resolveDepartmentNameFromRecord(
        effectiveDepartmentId ? this.store.getDepartment(effectiveDepartmentId) : null,
      ) ?? fallbackDeptName;
    const resolvedEmail =
      nonEmptyString(record.attributes?.email) ?? nonEmptyString(baseIdentity.email);
    const resolvedAvatarUrl =
      nonEmptyString(record.attributes?.avatarUrl) ?? nonEmptyString(baseIdentity.avatarUrl);
    const resolvedFeishuUserId =
      nonEmptyString(record.attributes?.feishuUserId) ??
      nonEmptyString(baseIdentity.attributes?.feishuUserId);

    let effectiveRoles: readonly PlatformRole[] =
      record.roles.length > 0 ? [...record.roles] : [...baseIdentity.roles];
    // Only evaluate baseIdentity.email for admin promotion when baseIdentity already carries
    // a provider-verified platform_admin role, so unverified display-only email fallbacks
    // cannot escalate privileges through resolveEffectiveIdentity.
    const verifiedAdminEmail =
      nonEmptyString(record.attributes?.email) ??
      (baseIdentity.roles.includes('platform_admin') ? nonEmptyString(baseIdentity.email) : undefined);
    if (
      !effectiveRoles.includes('platform_admin') &&
      this.provider.isConfiguredAdmin?.({
        externalSubjectId: record.externalSubjectId,
        userId: record.userId,
        email: verifiedAdminEmail,
      })
    ) {
      effectiveRoles = ['platform_admin'];
    }

    const mergedExternalIdentities = extractExternalIdentities({
      userId: record.userId,
      externalProvider: record.externalProvider,
      externalSubjectId: record.externalSubjectId,
      externalIdentities: {
        ...(baseIdentity.externalIdentities ?? {}),
        ...(record.externalIdentities ?? {}),
      },
      attributes: {
        ...(baseIdentity.attributes ?? {}),
        ...(record.attributes ?? {}),
      },
    });

    const enriched: AuthUserIdentity = {
      ...baseIdentity,
      userId: record.userId,
      displayName: record.displayName || baseIdentity.displayName,
      departmentId: effectiveDepartmentId,
      ancestorDeptIds: effectiveAncestorDeptIds,
      roles: effectiveRoles,
      permVersion: record.permVersion,
      isSynthetic: record.isSynthetic,
      externalProvider: record.externalProvider,
      externalSubjectId: record.externalSubjectId,
      ...(mergedExternalIdentities ? { externalIdentities: mergedExternalIdentities } : {}),
    };
    if (resolvedDeptName !== undefined) {
      (enriched as { departmentName?: string }).departmentName = resolvedDeptName;
    } else {
      delete (enriched as { departmentName?: string }).departmentName;
    }
    if (resolvedEmail !== undefined) {
      (enriched as { email?: string }).email = resolvedEmail;
    } else {
      delete (enriched as { email?: string }).email;
    }
    if (resolvedAvatarUrl !== undefined) {
      (enriched as { avatarUrl?: string }).avatarUrl = resolvedAvatarUrl;
    } else {
      delete (enriched as { avatarUrl?: string }).avatarUrl;
    }
    if (resolvedFeishuUserId !== undefined) {
      (enriched as { attributes?: OrgUserAttributes }).attributes = {
        ...baseIdentity.attributes,
        feishuUserId: resolvedFeishuUserId,
      };
    } else if (baseIdentity.attributes !== undefined) {
      const nextAttrs = { ...baseIdentity.attributes };
      delete nextAttrs.feishuUserId;
      if (Object.keys(nextAttrs).length > 0) {
        (enriched as { attributes?: OrgUserAttributes }).attributes = nextAttrs;
      } else {
        delete (enriched as { attributes?: OrgUserAttributes }).attributes;
      }
    }

    return {
      allowed: true,
      identity: enriched,
    };
  }

  async applyEvent(event: OrgChangeEvent): Promise<OrgSyncEventReceipt> {
    const receipt = await this.applyEventInternal(event);
    if (receipt.applied && this.snapshotPath) {
      this.store.saveSnapshotAtomic(this.snapshotPath, this.provider.providerId, this.nowMs());
    }
    return receipt;
  }

  async applyEvents(events: readonly OrgChangeEvent[]): Promise<readonly OrgSyncEventReceipt[]> {
    const receipts: OrgSyncEventReceipt[] = [];
    let anyApplied = false;
    for (const event of events) {
      const receipt = await this.applyEventInternal(event);
      if (receipt.applied) {
        anyApplied = true;
      }
      receipts.push(receipt);
    }
    if (anyApplied && this.snapshotPath) {
      this.store.saveSnapshotAtomic(this.snapshotPath, this.provider.providerId, this.nowMs());
    }
    return receipts;
  }

  async applyRawEvents(rawEvents: readonly unknown[]): Promise<readonly OrgSyncEventReceipt[]> {
    const normalize = this.provider.normalizeOrgEvent;
    if (!normalize) {
      throw new OrgSyncError(
        ERROR_CODES.ORG_SYNC_UNAVAILABLE,
        `Provider "${this.provider.providerId}" does not support raw org event normalization`,
      );
    }

    const normalized: OrgChangeEvent[] = [];
    for (const raw of rawEvents) {
      let event: OrgChangeEvent;
      try {
        event = normalize(raw);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Malformed raw org sync event';
        throw new OrgSyncError(ERROR_CODES.INVALID_ORG_SYNC_EVENT, message);
      }
      if (!validateOrgChangeEvent(event)) {
        throw new OrgSyncError(
          ERROR_CODES.INVALID_ORG_SYNC_EVENT,
          'Normalized org sync event failed schema validation',
        );
      }
      normalized.push(event);
    }

    return this.applyEvents(normalized);
  }

  async pullIncrementalEvents(): Promise<OrgSyncPullResult> {
    const pullOrgEvents = this.provider.pullOrgEvents;
    if (!pullOrgEvents) {
      throw new OrgSyncError(
        ERROR_CODES.ORG_SYNC_UNAVAILABLE,
        `Provider "${this.provider.providerId}" does not support incremental org event pulling`,
      );
    }

    const initialCursor = this.store.getCursor();
    let cursorToken: string | undefined = initialCursor?.cursor ?? undefined;
    let watermarkTs = initialCursor?.watermarkTs ?? 0;
    const allReceipts: OrgSyncEventReceipt[] = [];
    const seenCursors = new Set<string>();
    let anyApplied = false;
    let cursorUpdated = false;

    for (let page = 0; page < DEFAULT_MAX_PULL_PAGES; page += 1) {
      const batch = await pullOrgEvents(cursorToken);
      for (const event of batch.events) {
        const receipt = await this.applyEventInternal(event);
        allReceipts.push(receipt);
        if (receipt.applied) {
          anyApplied = true;
        }
        if (typeof event.eventTs === 'number' && Number.isFinite(event.eventTs)) {
          watermarkTs = Math.max(watermarkTs, event.eventTs);
        }
      }

      const nextCursorToken = batch.nextCursor;
      const updatedCursor: OrgSyncCursor = {
        providerId: this.provider.providerId,
        cursor: nextCursorToken,
        watermarkTs,
        updatedAt: new Date(this.nowMs()).toISOString(),
      };
      this.store.setCursor(updatedCursor);
      cursorUpdated = true;

      if (!batch.hasMore) {
        break;
      }
      if (!nextCursorToken || nextCursorToken === cursorToken || seenCursors.has(nextCursorToken)) {
        break;
      }
      seenCursors.add(nextCursorToken);
      cursorToken = nextCursorToken;
    }

    if (this.snapshotPath && (anyApplied || cursorUpdated)) {
      this.store.saveSnapshotAtomic(this.snapshotPath, this.provider.providerId, this.nowMs());
    }

    return {
      receipts: allReceipts,
      cursor: this.store.getCursor(),
    };
  }

  async reconcileFull(options: OrgReconcileRequest = {}): Promise<OrgReconciliationReport> {
    if (!this.provider.supportsOrgSync || !this.provider.syncDepartments || !this.provider.syncUsers) {
      throw new OrgSyncError(
        ERROR_CODES.ORG_SYNC_UNAVAILABLE,
        `Provider "${this.provider.providerId}" does not support full org directory reconciliation`,
      );
    }

    const dryRun = options.dryRun ?? false;
    const forceCircuitOverride = options.forceCircuitOverride ?? false;
    const thresholdRatio = normalizeThresholdRatio(options.maxDeactivationRatio, this.thresholdRatio);
    const minBaseline = normalizeMinBaseline(options.minBaseline, this.minBaseline);
    const startedAtMs = this.nowMs();
    const startedAt = new Date(startedAtMs).toISOString();

    const [incomingDepts, incomingUsers] = await Promise.all([
      this.provider.syncDepartments(),
      this.provider.syncUsers(),
    ]);

    const reconcileTs = this.nowMs();
    const existingDeptsList = this.store.listDepartments();
    const existingUsersList = this.store.listUsers();
    const existingDepts = new Map<string, OrgDirectoryDepartmentRecord>(
      existingDeptsList.map((dept) => [dept.deptId, dept]),
    );
    const existingUsers = new Map<string, OrgDirectoryUserRecord>(
      existingUsersList.map((user) => [user.userId, user]),
    );
    const existingByExternal = new Map<string, OrgDirectoryUserRecord>();
    for (const user of existingUsersList) {
      existingByExternal.set(`${user.externalProvider}\u0000${user.externalSubjectId}`, user);
    }

    const stagedDepts = new Map<string, OrgDirectoryDepartmentRecord>();
    for (const [deptId, dept] of existingDepts.entries()) {
      stagedDepts.set(deptId, { ...dept, ancestorDeptIds: [...dept.ancestorDeptIds] });
    }

    const incomingDeptMap = new Map<string, OrgDepartmentNode>();
    for (const dept of incomingDepts) {
      incomingDeptMap.set(dept.deptId, dept);
    }

    let departmentsCreated = 0;
    let departmentsUpdated = 0;
    let departmentsDeleted = 0;
    const directlyMutatedDeptIds = new Set<string>();
    const deptNameChangedIds = new Set<string>();

    for (const inDept of incomingDeptMap.values()) {
      const prev = existingDepts.get(inDept.deptId);
      const isDeleted = inDept.isDeleted === true;
      const incomingDepartmentId = nonEmptyString(inDept.departmentId);
      if (
        (!isDeleted && (!prev || prev.isDeleted || prev.name !== inDept.name)) ||
        (isDeleted && prev && !prev.isDeleted)
      ) {
        deptNameChangedIds.add(inDept.deptId);
      }
      if (!prev) {
        departmentsCreated += 1;
        directlyMutatedDeptIds.add(inDept.deptId);
      } else if (isDeleted && !prev.isDeleted) {
        departmentsDeleted += 1;
        directlyMutatedDeptIds.add(inDept.deptId);
      } else if (
        prev.name !== inDept.name ||
        prev.parentDeptId !== inDept.parentDeptId ||
        prev.isDeleted !== isDeleted ||
        prev.externalId !== inDept.externalId ||
        nonEmptyString(prev.departmentId) !== incomingDepartmentId
      ) {
        departmentsUpdated += 1;
        directlyMutatedDeptIds.add(inDept.deptId);
      }

      stagedDepts.set(inDept.deptId, {
        deptId: inDept.deptId,
        parentDeptId: inDept.parentDeptId,
        name: inDept.name,
        ancestorDeptIds: prev ? [...prev.ancestorDeptIds] : [...inDept.ancestorDeptIds],
        ...(inDept.externalId !== undefined ? { externalId: inDept.externalId } : {}),
        ...(incomingDepartmentId !== undefined ? { departmentId: incomingDepartmentId } : {}),
        externalProvider: this.provider.providerId,
        isDeleted,
        lastEventTs: Math.max(prev?.lastEventTs ?? 0, reconcileTs),
        lastEventId: prev?.lastEventId ?? '',
        unresolvedParent: false,
      });
    }

    for (const prev of existingDepts.values()) {
      if (!incomingDeptMap.has(prev.deptId) && !prev.isDeleted) {
        departmentsDeleted += 1;
        directlyMutatedDeptIds.add(prev.deptId);
        deptNameChangedIds.add(prev.deptId);
        stagedDepts.set(prev.deptId, {
          ...prev,
          ancestorDeptIds: [prev.deptId],
          isDeleted: true,
          lastEventTs: Math.max(prev.lastEventTs, reconcileTs),
        });
      }
    }

    const cyclicDeptIds = new Set<string>();
    for (const [deptId, stagedDept] of stagedDepts.entries()) {
      const computed = computeDeptAncestors(deptId, stagedDepts);
      if (computed.hasCycle) {
        cyclicDeptIds.add(deptId);
      }
      const prev = existingDepts.get(deptId);
      const nextDept: OrgDirectoryDepartmentRecord = {
        ...stagedDept,
        ancestorDeptIds: [...computed.ancestorDeptIds],
        unresolvedParent: computed.unresolvedParent,
      };
      stagedDepts.set(deptId, nextDept);
      if (
        prev &&
        !directlyMutatedDeptIds.has(deptId) &&
        (!arraysEqual(prev.ancestorDeptIds, nextDept.ancestorDeptIds) ||
          prev.unresolvedParent !== nextDept.unresolvedParent)
      ) {
        departmentsUpdated += 1;
      }
    }

    const orphanedDeptIds = Array.from(stagedDepts.values())
      .filter((dept) => {
        if (dept.isDeleted) {
          return false;
        }
        if (cyclicDeptIds.has(dept.deptId)) {
          return true;
        }
        if (dept.parentDeptId === null) {
          return false;
        }
        const parent = stagedDepts.get(dept.parentDeptId);
        return !parent || parent.isDeleted;
      })
      .map((dept) => dept.deptId)
      .sort((a, b) => a.localeCompare(b));

    let baselineActiveCount = 0;
    for (const user of existingUsers.values()) {
      if (user.status === 'active') {
        baselineActiveCount += 1;
      }
    }

    const resolvedIncomingUsers = new Map<string, OrgUserNode>();
    for (const inUser of incomingUsers) {
      const providerKey = inUser.externalProvider || this.provider.providerId;
      const matched =
        existingUsers.get(inUser.userId) ??
        existingByExternal.get(`${providerKey}\u0000${inUser.externalSubjectId}`);
      const resolvedId = matched?.userId ?? inUser.userId;
      resolvedIncomingUsers.set(resolvedId, {
        ...inUser,
        userId: resolvedId,
        externalProvider: providerKey,
      });
    }

    let usersCreated = 0;
    let usersUpdated = 0;
    let usersDeactivated = 0;
    const pendingDeactivationIds: string[] = [];
    const stagedUsersToUpsert: OrgDirectoryUserRecord[] = [];
    const finalStagedUsers = new Map<string, OrgDirectoryUserRecord>();
    const usersToRevoke: string[] = [];
    const usersToSync: Array<{
      readonly user: OrgDirectoryUserRecord;
      readonly prevAttrs?: Record<string, unknown>;
      readonly prevPrimaryDeptId?: string;
    }> = [];

    for (const [resolvedUserId, inUser] of resolvedIncomingUsers.entries()) {
      const prev = existingUsers.get(resolvedUserId);
      const attrs = (inUser.attributes ?? {}) as OrgUserAttributes;
      const rawDeptIds = Array.isArray(attrs.deptIds)
        ? attrs.deptIds
        : prev
          ? prev.deptIds
          : [];
      const deptIds = normalizeDeptIds(inUser.primaryDeptId, rawDeptIds);
      const roles = normalizeRoles(
        Array.isArray(attrs.roles) ? attrs.roles : undefined,
        prev?.roles,
      );
      const isSynthetic =
        typeof attrs.isSynthetic === 'boolean'
          ? attrs.isSynthetic
          : (prev?.isSynthetic ?? false);
      const reconciledAttributes = buildReconciledUserAttributes(inUser.attributes, prev?.attributes);

      if (!prev) {
        usersCreated += 1;
        const nextAncestors =
          inUser.status === 'inactive'
            ? []
            : computeUserAncestorDeptIds(inUser.primaryDeptId, deptIds, stagedDepts);
        const permVersion =
          typeof attrs.permVersion === 'number' && Number.isFinite(attrs.permVersion)
            ? attrs.permVersion
            : 1;
        const createdExternalIdentities = normalizeExternalIdentities(inUser.externalIdentities);
        const createdRecord: OrgDirectoryUserRecord = {
          userId: resolvedUserId,
          displayName: inUser.displayName,
          primaryDeptId: inUser.primaryDeptId,
          status: inUser.status,
          externalProvider: inUser.externalProvider,
          externalSubjectId: inUser.externalSubjectId,
          ...(createdExternalIdentities ? { externalIdentities: createdExternalIdentities } : {}),
          ...(reconciledAttributes !== undefined ? { attributes: reconciledAttributes } : {}),
          ancestorDeptIds: nextAncestors,
          deptIds,
          roles,
          permVersion,
          isSynthetic,
          lastEventTs: reconcileTs,
          lastEventId: '',
        };
        stagedUsersToUpsert.push(createdRecord);
        finalStagedUsers.set(resolvedUserId, createdRecord);
        if (inUser.status === 'inactive') {
          usersDeactivated += 1;
          usersToRevoke.push(resolvedUserId);
        }
        continue;
      }

      if (prev.status === 'active' && inUser.status === 'inactive') {
        pendingDeactivationIds.push(resolvedUserId);
        usersDeactivated += 1;
        usersToRevoke.push(resolvedUserId);
        const deactivatedExternalIdentities = normalizeExternalIdentities(
          inUser.externalIdentities ?? prev.externalIdentities,
        );
        const deactivatedRecord: OrgDirectoryUserRecord = {
          ...prev,
          displayName: inUser.displayName || prev.displayName,
          primaryDeptId: inUser.primaryDeptId || prev.primaryDeptId,
          status: 'inactive',
          externalProvider: inUser.externalProvider,
          externalSubjectId: inUser.externalSubjectId,
          ...(deactivatedExternalIdentities
            ? { externalIdentities: deactivatedExternalIdentities }
            : {}),
          ...(reconciledAttributes !== undefined ? { attributes: reconciledAttributes } : {}),
          deptIds,
          roles,
          permVersion: prev.permVersion + 1,
          isSynthetic,
          lastEventTs: Math.max(prev.lastEventTs, reconcileTs),
        };
        stagedUsersToUpsert.push(deactivatedRecord);
        finalStagedUsers.set(resolvedUserId, deactivatedRecord);
        continue;
      }

      if (prev.status === 'inactive' && inUser.status === 'inactive') {
        const metadataChanged =
          prev.displayName !== inUser.displayName ||
          prev.primaryDeptId !== inUser.primaryDeptId ||
          !arraysEqual(prev.deptIds, deptIds) ||
          !arraysEqual(prev.roles, roles) ||
          prev.externalSubjectId !== inUser.externalSubjectId ||
          nonEmptyString(prev.attributes?.email) !== nonEmptyString(attrs.email) ||
          nonEmptyString(prev.attributes?.avatarUrl) !== nonEmptyString(attrs.avatarUrl) ||
          nonEmptyString(prev.attributes?.jobTitle) !== nonEmptyString(attrs.jobTitle) ||
          nonEmptyString(prev.attributes?.mobile) !== nonEmptyString(attrs.mobile) ||
          nonEmptyString(prev.attributes?.enName) !== nonEmptyString(attrs.enName) ||
          nonEmptyString(prev.attributes?.feishuUserId) !==
            nonEmptyString(reconciledAttributes?.feishuUserId);
        if (metadataChanged) {
          usersUpdated += 1;
          const updatedInactive: OrgDirectoryUserRecord = {
            ...prev,
            displayName: inUser.displayName,
            primaryDeptId: inUser.primaryDeptId,
            externalProvider: inUser.externalProvider,
            externalSubjectId: inUser.externalSubjectId,
            ...(reconciledAttributes !== undefined ? { attributes: reconciledAttributes } : {}),
            deptIds,
            roles,
            isSynthetic,
            lastEventTs: Math.max(prev.lastEventTs, reconcileTs),
          };
          stagedUsersToUpsert.push(updatedInactive);
          finalStagedUsers.set(resolvedUserId, updatedInactive);
        } else {
          finalStagedUsers.set(resolvedUserId, prev);
        }
        continue;
      }

      const nextAncestors = computeUserAncestorDeptIds(inUser.primaryDeptId, deptIds, stagedDepts);
      const changed =
        prev.status !== 'active' ||
        prev.displayName !== inUser.displayName ||
        prev.primaryDeptId !== inUser.primaryDeptId ||
        !arraysEqual(prev.deptIds, deptIds) ||
        !arraysEqual(prev.ancestorDeptIds, nextAncestors) ||
        !arraysEqual(prev.roles, roles) ||
        prev.externalSubjectId !== inUser.externalSubjectId;
      const profileChanged =
        nonEmptyString(prev.attributes?.email) !== nonEmptyString(attrs.email) ||
        nonEmptyString(prev.attributes?.avatarUrl) !== nonEmptyString(attrs.avatarUrl) ||
        nonEmptyString(prev.attributes?.jobTitle) !== nonEmptyString(attrs.jobTitle) ||
        nonEmptyString(prev.attributes?.mobile) !== nonEmptyString(attrs.mobile) ||
        nonEmptyString(prev.attributes?.enName) !== nonEmptyString(attrs.enName) ||
        nonEmptyString(prev.attributes?.feishuUserId) !==
          nonEmptyString(reconciledAttributes?.feishuUserId);
      const deptNameChanged = deptNameChangedIds.has(inUser.primaryDeptId);

      if (changed || profileChanged) {
        usersUpdated += 1;
        const nextPermVersion = changed ? prev.permVersion + 1 : prev.permVersion;
        const updatedActiveExternalIdentities = normalizeExternalIdentities(
          inUser.externalIdentities ?? prev.externalIdentities,
        );
        const updatedActive: OrgDirectoryUserRecord = {
          ...prev,
          displayName: inUser.displayName,
          primaryDeptId: inUser.primaryDeptId,
          status: 'active',
          externalProvider: inUser.externalProvider,
          externalSubjectId: inUser.externalSubjectId,
          ...(updatedActiveExternalIdentities
            ? { externalIdentities: updatedActiveExternalIdentities }
            : {}),
          ...(reconciledAttributes !== undefined ? { attributes: reconciledAttributes } : {}),
          ancestorDeptIds: nextAncestors,
          deptIds,
          roles,
          permVersion: nextPermVersion,
          isSynthetic,
          lastEventTs: Math.max(prev.lastEventTs, reconcileTs),
        };
        stagedUsersToUpsert.push(updatedActive);
        finalStagedUsers.set(resolvedUserId, updatedActive);
        usersToSync.push({
          user: updatedActive,
          prevAttrs: prev.attributes,
          prevPrimaryDeptId: prev.primaryDeptId,
        });
      } else {
        finalStagedUsers.set(resolvedUserId, prev);
        if (deptNameChanged) {
          usersToSync.push({
            user: prev,
            prevAttrs: prev.attributes,
            prevPrimaryDeptId: prev.primaryDeptId,
          });
        }
      }
    }

    for (const prev of existingUsers.values()) {
      if (resolvedIncomingUsers.has(prev.userId)) {
        continue;
      }
      if (prev.status === 'active') {
        pendingDeactivationIds.push(prev.userId);
        usersDeactivated += 1;
        usersToRevoke.push(prev.userId);
        const deactivatedMissing: OrgDirectoryUserRecord = {
          ...prev,
          status: 'inactive',
          permVersion: prev.permVersion + 1,
          lastEventTs: Math.max(prev.lastEventTs, reconcileTs),
        };
        stagedUsersToUpsert.push(deactivatedMissing);
        finalStagedUsers.set(prev.userId, deactivatedMissing);
      } else {
        finalStagedUsers.set(prev.userId, prev);
      }
    }

    const observedRatio =
      baselineActiveCount > 0 ? pendingDeactivationIds.length / baselineActiveCount : 0;
    const overThreshold = baselineActiveCount >= minBaseline && observedRatio > thresholdRatio;
    const tripped = overThreshold && !forceCircuitOverride;
    const overridden = overThreshold && forceCircuitOverride;

    const circuitBreaker: OrgCircuitBreakerStatus = {
      tripped,
      thresholdRatio,
      minBaseline,
      baselineActiveCount,
      pendingDeactivationCount: pendingDeactivationIds.length,
      observedRatio,
      overridden,
    };

    const orphanedUserIds = Array.from(finalStagedUsers.values())
      .filter((user) => {
        if (user.status !== 'active') {
          return false;
        }
        const primaryDept = stagedDepts.get(user.primaryDeptId);
        if (!primaryDept || primaryDept.isDeleted) {
          return true;
        }
        return user.deptIds.some((deptId) => {
          const dept = stagedDepts.get(deptId);
          return !dept || dept.isDeleted;
        });
      })
      .map((user) => user.userId)
      .sort((a, b) => a.localeCompare(b));

    const completedAtMs = this.nowMs();
    const completedAt = new Date(completedAtMs).toISOString();
    const prevCursor = this.store.getCursor();
    const currentCursor: OrgSyncCursor = prevCursor ?? {
      providerId: this.provider.providerId,
      cursor: null,
      watermarkTs: 0,
      updatedAt: completedAt,
    };

    if (tripped) {
      return {
        ok: false,
        providerId: this.provider.providerId,
        dryRun,
        applied: false,
        startedAt,
        completedAt,
        departmentsCreated,
        departmentsUpdated,
        departmentsDeleted,
        usersCreated,
        usersUpdated,
        usersDeactivated,
        sessionsRevoked: 0,
        sessionsSynced: 0,
        orphanedDeptIds,
        orphanedUserIds,
        circuitBreaker,
        cursor: currentCursor,
      };
    }

    if (dryRun) {
      return {
        ok: true,
        providerId: this.provider.providerId,
        dryRun: true,
        applied: false,
        startedAt,
        completedAt,
        departmentsCreated,
        departmentsUpdated,
        departmentsDeleted,
        usersCreated,
        usersUpdated,
        usersDeactivated,
        sessionsRevoked: 0,
        sessionsSynced: 0,
        orphanedDeptIds,
        orphanedUserIds,
        circuitBreaker,
        cursor: currentCursor,
      };
    }

    for (const dept of stagedDepts.values()) {
      this.store.upsertDepartment(dept);
    }
    for (const user of stagedUsersToUpsert) {
      this.store.upsertUser(user);
    }

    const nextCursor: OrgSyncCursor = {
      providerId: this.provider.providerId,
      cursor: prevCursor?.cursor ?? null,
      watermarkTs: Math.max(prevCursor?.watermarkTs ?? 0, reconcileTs),
      updatedAt: completedAt,
    };
    this.store.setCursor(nextCursor);

    let sessionsRevoked = 0;
    for (const userId of usersToRevoke) {
      sessionsRevoked += this.sessionStore?.revokeUserSessions(userId) ?? 0;
    }

    let sessionsSynced = 0;
    for (const entry of usersToSync) {
      sessionsSynced +=
        this.sessionStore?.syncUserSessions(
          entry.user.userId,
          buildSyncUserPatch(entry.user, stagedDepts, {
            prevAttrs: entry.prevAttrs,
            prevPrimaryDeptId: entry.prevPrimaryDeptId,
          }),
        ) ?? 0;
    }

    if (this.snapshotPath) {
      this.store.saveSnapshotAtomic(this.snapshotPath, this.provider.providerId, completedAtMs);
    }

    return {
      ok: true,
      providerId: this.provider.providerId,
      dryRun: false,
      applied: true,
      startedAt,
      completedAt,
      departmentsCreated,
      departmentsUpdated,
      departmentsDeleted,
      usersCreated,
      usersUpdated,
      usersDeactivated,
      sessionsRevoked,
      sessionsSynced,
      orphanedDeptIds,
      orphanedUserIds,
      circuitBreaker,
      cursor: nextCursor,
    };
  }

  private async applyEventInternal(event: OrgChangeEvent): Promise<OrgSyncEventReceipt> {
    const candidate: unknown = event;
    if (!validateOrgChangeEvent(candidate)) {
      const rawEvent =
        candidate !== null && typeof candidate === 'object'
          ? (candidate as { readonly eventId?: unknown; readonly eventType?: unknown })
          : undefined;
      return {
        eventId: typeof rawEvent?.eventId === 'string' ? rawEvent.eventId : '',
        eventType:
          typeof rawEvent?.eventType === 'string' &&
          VALID_EVENT_TYPES.has(rawEvent.eventType as OrgSyncEventType)
            ? (rawEvent.eventType as OrgSyncEventType)
            : 'user.updated',
        applied: false,
        reason: 'invalid_event',
        entityId: '',
        affectedUserIds: [],
        revokedSessions: 0,
        syncedSessions: 0,
      };
    }

    const preliminaryEntityId = event.eventType.startsWith('department.')
      ? event.department!.deptId
      : (event.user!.userId ||
          this.store.getUserByExternalSubject(event.providerId, event.user!.externalSubjectId)
            ?.userId ||
          `${event.providerId}:${event.user!.externalSubjectId}`);

    if (this.store.hasProcessedEvent(event.eventId)) {
      return {
        eventId: event.eventId,
        eventType: event.eventType,
        applied: false,
        reason: 'duplicate_event',
        entityId: preliminaryEntityId,
        affectedUserIds: [],
        revokedSessions: 0,
        syncedSessions: 0,
      };
    }

    if (event.eventType.startsWith('department.')) {
      return this.applyDepartmentEvent(event);
    }
    return this.applyUserEvent(event);
  }

  private applyDepartmentEvent(event: OrgChangeEvent): OrgSyncEventReceipt {
    const deptDelta = event.department!;
    const deptId = deptDelta.deptId;
    const existing = this.store.getDepartment(deptId);

    if (existing) {
      if (event.eventTs < existing.lastEventTs) {
        this.store.recordProcessedEvent(event.eventId);
        return {
          eventId: event.eventId,
          eventType: event.eventType,
          applied: false,
          reason: 'stale_event',
          entityId: deptId,
          affectedUserIds: [],
          revokedSessions: 0,
          syncedSessions: 0,
        };
      }
      if (event.eventTs === existing.lastEventTs && event.eventId <= existing.lastEventId) {
        this.store.recordProcessedEvent(event.eventId);
        return {
          eventId: event.eventId,
          eventType: event.eventType,
          applied: false,
          reason: 'stale_event',
          entityId: deptId,
          affectedUserIds: [],
          revokedSessions: 0,
          syncedSessions: 0,
        };
      }
    }

    const isDeletedTarget =
      event.eventType === 'department.deleted' || deptDelta.isDeleted === true;
    const nextParentId =
      event.eventType === 'department.deleted'
        ? (existing?.parentDeptId ?? deptDelta.parentDeptId)
        : deptDelta.parentDeptId;

    if (nextParentId !== null) {
      const visited = new Set<string>();
      let curr: string | null = nextParentId;
      while (curr !== null) {
        if (curr === deptId || visited.has(curr)) {
          this.store.recordProcessedEvent(event.eventId);
          return {
            eventId: event.eventId,
            eventType: event.eventType,
            applied: false,
            reason: 'cycle_rejected',
            entityId: deptId,
            affectedUserIds: [],
            revokedSessions: 0,
            syncedSessions: 0,
          };
        }
        visited.add(curr);
        const parentNode = this.store.getDepartment(curr);
        curr = parentNode ? parentNode.parentDeptId : null;
      }
    }

    const deptMap = new Map<string, OrgDirectoryDepartmentRecord>();
    for (const dept of this.store.listDepartments()) {
      deptMap.set(dept.deptId, dept);
    }

    const nextDepartmentId =
      'departmentId' in deptDelta
        ? nonEmptyString(deptDelta.departmentId)
        : nonEmptyString(existing?.departmentId);

    const updatedTarget: OrgDirectoryDepartmentRecord = {
      deptId,
      parentDeptId: nextParentId,
      name:
        event.eventType === 'department.deleted'
          ? deptDelta.name || existing?.name || deptId
          : deptDelta.name,
      ancestorDeptIds: existing ? [...existing.ancestorDeptIds] : [deptId],
      ...(deptDelta.externalId
        ? { externalId: deptDelta.externalId }
        : existing?.externalId !== undefined
          ? { externalId: existing.externalId }
          : {}),
      ...(nextDepartmentId !== undefined ? { departmentId: nextDepartmentId } : {}),
      externalProvider: event.providerId,
      isDeleted: isDeletedTarget,
      lastEventTs: event.eventTs,
      lastEventId: event.eventId,
      unresolvedParent: nextParentId !== null && !deptMap.has(nextParentId),
    };
    deptMap.set(deptId, updatedTarget);

    const childrenByParent = new Map<string, string[]>();
    for (const dept of deptMap.values()) {
      if (dept.parentDeptId !== null) {
        const list = childrenByParent.get(dept.parentDeptId);
        if (list) {
          list.push(dept.deptId);
        } else {
          childrenByParent.set(dept.parentDeptId, [dept.deptId]);
        }
      }
    }

    const queue: string[] = [deptId];
    const visitedSubtree = new Set<string>();
    const changedDeptIds = new Set<string>([deptId]);

    while (queue.length > 0) {
      const currId = queue.shift()!;
      if (visitedSubtree.has(currId)) {
        continue;
      }
      visitedSubtree.add(currId);

      const prevNode = deptMap.get(currId);
      if (!prevNode) {
        continue;
      }

      const computed = computeDeptAncestors(currId, deptMap);
      const nextNode: OrgDirectoryDepartmentRecord = {
        ...prevNode,
        ancestorDeptIds: [...computed.ancestorDeptIds],
        unresolvedParent: computed.unresolvedParent,
      };
      deptMap.set(currId, nextNode);
      this.store.upsertDepartment(nextNode);

      if (
        currId === deptId ||
        !arraysEqual(prevNode.ancestorDeptIds, nextNode.ancestorDeptIds) ||
        prevNode.unresolvedParent !== nextNode.unresolvedParent
      ) {
        changedDeptIds.add(currId);
      }

      const children = childrenByParent.get(currId);
      if (children) {
        for (const childId of children) {
          if (!visitedSubtree.has(childId)) {
            queue.push(childId);
          }
        }
      }
    }

    const affectedUserIds: string[] = [];
    let syncedSessions = 0;
    const targetDeptDisplayChanged =
      (!isDeletedTarget && (!existing || existing.isDeleted || existing.name !== updatedTarget.name)) ||
      (isDeletedTarget && existing !== null && !existing.isDeleted);

    for (const user of this.store.listUsers()) {
      if (user.status !== 'active') {
        continue;
      }
      const touchesModifiedDept =
        changedDeptIds.has(user.primaryDeptId) ||
        user.deptIds.some((dId) => changedDeptIds.has(dId));
      if (!touchesModifiedDept) {
        continue;
      }

      const nextAncestors = computeUserAncestorDeptIds(user.primaryDeptId, user.deptIds, deptMap);
      const ancestorsChanged = !arraysEqual(user.ancestorDeptIds, nextAncestors);
      const primaryDeptDisplayChanged = targetDeptDisplayChanged && user.primaryDeptId === deptId;
      if (!ancestorsChanged && !primaryDeptDisplayChanged) {
        continue;
      }

      if (ancestorsChanged) {
        const nextPermVersion = user.permVersion + 1;
        const updatedUser: OrgDirectoryUserRecord = {
          ...user,
          ancestorDeptIds: nextAncestors,
          permVersion: nextPermVersion,
        };
        this.store.upsertUser(updatedUser);
        affectedUserIds.push(user.userId);
        syncedSessions +=
          this.sessionStore?.syncUserSessions(
            user.userId,
            buildSyncUserPatch(updatedUser, deptMap, {
              prevAttrs: user.attributes,
              prevPrimaryDeptId: user.primaryDeptId,
            }),
          ) ?? 0;
      } else {
        affectedUserIds.push(user.userId);
        syncedSessions +=
          this.sessionStore?.syncUserSessions(
            user.userId,
            buildSyncUserPatch(user, deptMap, {
              prevAttrs: user.attributes,
              prevPrimaryDeptId: user.primaryDeptId,
            }),
          ) ?? 0;
      }
    }

    this.store.recordProcessedEvent(event.eventId);

    return {
      eventId: event.eventId,
      eventType: event.eventType,
      applied: true,
      reason: 'applied',
      entityId: deptId,
      affectedUserIds,
      revokedSessions: 0,
      syncedSessions,
    };
  }

  private async applyUserEvent(event: OrgChangeEvent): Promise<OrgSyncEventReceipt> {
    const userDelta = event.user!;
    const byExternal = this.store.getUserByExternalSubject(
      event.providerId,
      userDelta.externalSubjectId,
    );
    const resolvedUserId =
      userDelta.userId && userDelta.userId.length > 0
        ? userDelta.userId
        : (byExternal?.userId ?? `${event.providerId}:${userDelta.externalSubjectId}`);
    const existing = this.store.getUser(resolvedUserId) ?? byExternal;
    const entityId = existing?.userId ?? resolvedUserId;

    const incomingInactive =
      event.eventType === 'user.deleted' || userDelta.status === 'inactive';
    let nextStatus: 'active' | 'inactive' = incomingInactive ? 'inactive' : 'active';

    if (existing) {
      if (event.eventTs < existing.lastEventTs) {
        this.store.recordProcessedEvent(event.eventId);
        return {
          eventId: event.eventId,
          eventType: event.eventType,
          applied: false,
          reason: 'stale_event',
          entityId,
          affectedUserIds: [],
          revokedSessions: 0,
          syncedSessions: 0,
        };
      }

      if (event.eventTs === existing.lastEventTs) {
        const involvesInactive = incomingInactive || existing.status === 'inactive';
        if (involvesInactive) {
          let verifiedActive = false;
          if (this.provider.verifyUserActive) {
            try {
              verifiedActive = await this.provider.verifyUserActive(userDelta.externalSubjectId);
            } catch {
              verifiedActive = false;
            }
          }

          if (verifiedActive) {
            if (existing.status === 'active') {
              this.store.recordProcessedEvent(event.eventId);
              return {
                eventId: event.eventId,
                eventType: event.eventType,
                applied: false,
                reason: 'stale_event',
                entityId,
                affectedUserIds: [],
                revokedSessions: 0,
                syncedSessions: 0,
              };
            }
            if (incomingInactive) {
              if (event.eventId <= existing.lastEventId) {
                this.store.recordProcessedEvent(event.eventId);
                return {
                  eventId: event.eventId,
                  eventType: event.eventType,
                  applied: false,
                  reason: 'stale_event',
                  entityId,
                  affectedUserIds: [],
                  revokedSessions: 0,
                  syncedSessions: 0,
                };
              }
              nextStatus = 'inactive';
            } else {
              nextStatus = 'active';
            }
          } else {
            // Fail-safe inactive wins over active at identical ms; tie-break multiple inactive events by eventId.
            if (existing.status === 'inactive') {
              if (!incomingInactive || event.eventId <= existing.lastEventId) {
                this.store.recordProcessedEvent(event.eventId);
                return {
                  eventId: event.eventId,
                  eventType: event.eventType,
                  applied: false,
                  reason: 'stale_event',
                  entityId,
                  affectedUserIds: [],
                  revokedSessions: 0,
                  syncedSessions: 0,
                };
              }
            }
            nextStatus = 'inactive';
          }
        } else if (event.eventId <= existing.lastEventId) {
          this.store.recordProcessedEvent(event.eventId);
          return {
            eventId: event.eventId,
            eventType: event.eventType,
            applied: false,
            reason: 'stale_event',
            entityId,
            affectedUserIds: [],
            revokedSessions: 0,
            syncedSessions: 0,
          };
        }
      }
    }

    const deptMap = new Map<string, OrgDirectoryDepartmentRecord>();
    for (const dept of this.store.listDepartments()) {
      deptMap.set(dept.deptId, dept);
    }

    const displayName =
      userDelta.displayName || existing?.displayName || userDelta.externalSubjectId;
    const primaryDeptId = userDelta.primaryDeptId || existing?.primaryDeptId || '';
    const sourceDeptIds =
      userDelta.deptIds.length > 0
        ? userDelta.deptIds
        : (userDelta.attributes?.deptIds ?? existing?.deptIds ?? []);
    const deptIds = normalizeDeptIds(primaryDeptId, sourceDeptIds);
    const roles = normalizeRoles(userDelta.roles ?? userDelta.attributes?.roles, existing?.roles);
    const isSynthetic =
      userDelta.attributes?.isSynthetic ?? event.isSynthetic ?? existing?.isSynthetic ?? false;
    const nextAncestorDeptIds =
      nextStatus === 'inactive'
        ? (existing ? [...existing.ancestorDeptIds] : [])
        : computeUserAncestorDeptIds(primaryDeptId, deptIds, deptMap);

    const mergedAttributes = userDelta.attributes
      ? { ...existing?.attributes, ...userDelta.attributes }
      : existing?.attributes;
    if (mergedAttributes && userDelta.attributes) {
      if ('email' in userDelta.attributes && nonEmptyString(userDelta.attributes.email) === undefined) {
        delete mergedAttributes.email;
      }
      if (
        'avatarUrl' in userDelta.attributes &&
        nonEmptyString(userDelta.attributes.avatarUrl) === undefined
      ) {
        delete mergedAttributes.avatarUrl;
      }
      if (
        'jobTitle' in userDelta.attributes &&
        nonEmptyString(userDelta.attributes.jobTitle) === undefined
      ) {
        delete mergedAttributes.jobTitle;
      }
      if (
        'mobile' in userDelta.attributes &&
        nonEmptyString(userDelta.attributes.mobile) === undefined
      ) {
        delete mergedAttributes.mobile;
      }
      if (
        'enName' in userDelta.attributes &&
        nonEmptyString(userDelta.attributes.enName) === undefined
      ) {
        delete mergedAttributes.enName;
      }
      if ('feishuUserId' in userDelta.attributes) {
        const normalizedFeishuUserId = nonEmptyString(userDelta.attributes.feishuUserId);
        if (normalizedFeishuUserId !== undefined) {
          mergedAttributes.feishuUserId = normalizedFeishuUserId;
        } else {
          delete mergedAttributes.feishuUserId;
        }
      }
    }

    let nextPermVersion: number;
    let revokedSessions = 0;
    let syncedSessions = 0;

    if (nextStatus === 'inactive') {
      if (!existing) {
        nextPermVersion = 1;
        revokedSessions = this.sessionStore?.revokeUserSessions(entityId) ?? 0;
      } else if (existing.status === 'active') {
        nextPermVersion = existing.permVersion + 1;
        revokedSessions = this.sessionStore?.revokeUserSessions(entityId) ?? 0;
      } else {
        nextPermVersion = existing.permVersion;
      }
    } else if (!existing) {
      const initialPermVersion = userDelta.attributes?.permVersion;
      nextPermVersion =
        typeof initialPermVersion === 'number' && Number.isFinite(initialPermVersion)
          ? initialPermVersion
          : 1;
      syncedSessions =
        this.sessionStore?.syncUserSessions(
          entityId,
          buildSyncUserPatch(
            {
              primaryDeptId,
              ancestorDeptIds: nextAncestorDeptIds,
              permVersion: nextPermVersion,
              roles,
              displayName,
              attributes: mergedAttributes,
            },
            deptMap,
          ),
        ) ?? 0;
    } else {
      const changed =
        existing.status !== 'active' ||
        existing.primaryDeptId !== primaryDeptId ||
        !arraysEqual(existing.deptIds, deptIds) ||
        !arraysEqual(existing.ancestorDeptIds, nextAncestorDeptIds) ||
        !arraysEqual(existing.roles, roles) ||
        existing.displayName !== displayName;
      const profileChanged =
        nonEmptyString(existing.attributes?.email) !== nonEmptyString(mergedAttributes?.email) ||
        nonEmptyString(existing.attributes?.avatarUrl) !==
          nonEmptyString(mergedAttributes?.avatarUrl) ||
        nonEmptyString(existing.attributes?.jobTitle) !==
          nonEmptyString(mergedAttributes?.jobTitle) ||
        nonEmptyString(existing.attributes?.mobile) !==
          nonEmptyString(mergedAttributes?.mobile) ||
        nonEmptyString(existing.attributes?.enName) !==
          nonEmptyString(mergedAttributes?.enName) ||
        nonEmptyString(existing.attributes?.feishuUserId) !==
          nonEmptyString(mergedAttributes?.feishuUserId);
      nextPermVersion = changed ? existing.permVersion + 1 : existing.permVersion;
      if (changed || profileChanged) {
        syncedSessions =
          this.sessionStore?.syncUserSessions(
            entityId,
            buildSyncUserPatch(
              {
                primaryDeptId,
                ancestorDeptIds: nextAncestorDeptIds,
                permVersion: nextPermVersion,
                roles,
                displayName,
                attributes: mergedAttributes,
              },
              deptMap,
              {
                prevAttrs: existing.attributes,
                prevPrimaryDeptId: existing.primaryDeptId,
              },
            ),
          ) ?? 0;
      }
    }

    const nextExternalIdentities = normalizeExternalIdentities(
      userDelta.externalIdentities ?? existing?.externalIdentities,
    );
    const nextRecord: OrgDirectoryUserRecord = {
      userId: entityId,
      displayName,
      primaryDeptId,
      status: nextStatus,
      externalProvider: event.providerId,
      externalSubjectId: userDelta.externalSubjectId,
      ...(nextExternalIdentities ? { externalIdentities: nextExternalIdentities } : {}),
      ...(mergedAttributes !== undefined ? { attributes: mergedAttributes } : {}),
      ancestorDeptIds: nextAncestorDeptIds,
      deptIds,
      roles,
      permVersion: nextPermVersion,
      isSynthetic,
      lastEventTs: event.eventTs,
      lastEventId: event.eventId,
    };

    this.store.upsertUser(nextRecord);
    this.store.recordProcessedEvent(event.eventId);

    return {
      eventId: event.eventId,
      eventType: event.eventType,
      applied: true,
      reason: 'applied',
      entityId,
      affectedUserIds: [entityId],
      revokedSessions,
      syncedSessions,
    };
  }
}
