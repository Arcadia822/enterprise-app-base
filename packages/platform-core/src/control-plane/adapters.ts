import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  AdminReleasePointerStatusResponse,
  AuthUserIdentity,
  ControlReleasePointerRecord,
  DatasetTaxonomyManifest,
  EtlBatchAuditRecord,
  ObjectStorageDriver,
  OrgDirectoryDepartmentRecord,
  OrgDirectorySnapshot,
  OrgDirectoryUserRecord,
  OrgSyncCursor,
  PromoteReleasePointerInput,
  SecurityEpochState,
} from '@local-bi/contracts';
import {
  applySessionUserPatch,
  computeUserPermHash,
  type CreateSessionInput,
  type PlatformSession,
  type SessionStore,
  type SyncUserSessionsPatch,
  type UpstreamTokenRecord,
} from '../auth/session-store.ts';
import {
  normalizeStorageKey,
  type ObjectStorageAdapter,
} from '../lake/object-storage.ts';
import {
  assertSafeLakeIdentifier,
  assertValidTaxonomyManifestRef,
  compareBatchAuditsDesc,
  readManifestFromObjectStorage,
  readPointerFromObjectStorage,
  readTaxonomyFromObjectStorage,
  verifyReleaseVersionIntegrity,
  type FileReleasePointerStore,
  type ManifestIntegrityVerificationResult,
  type ReleaseManifestRecord,
  type ReleasePointerRecord,
  type VerifyVersionIntegrityOptions,
} from '../lake/release-pointer.ts';
import {
  InMemoryOrgDirectoryStore,
  type InMemoryOrgDirectoryStoreOptions,
  type OrgDirectoryStore,
} from '../org-sync/directory-store.ts';
import type { ControlPlaneStore, PersistedSessionRecord } from './store.ts';

class SerialWriteQueue {
  private tail: Promise<void> = Promise.resolve();
  private readonly pendingErrors: unknown[] = [];

  enqueue(op: () => Promise<void>): void {
    const next = this.tail.then(() => op());
    this.tail = next.catch((err) => {
      this.pendingErrors.push(err);
    });
  }

  async flush(): Promise<void> {
    while (true) {
      const currentTail = this.tail;
      await currentTail;
      if (this.tail === currentTail) {
        break;
      }
    }
    if (this.pendingErrors.length > 0) {
      const err = this.pendingErrors.shift()!;
      this.pendingErrors.length = 0;
      throw err;
    }
  }
}

function toPersistedSessionRecord(session: PlatformSession): PersistedSessionRecord {
  return {
    sessionId: session.sessionId,
    userId: session.user.userId,
    providerId: session.providerId,
    clientType: session.clientType ?? 'WEB',
    deviceCodeId: session.deviceCodeId ?? null,
    user: {
      ...session.user,
      ancestorDeptIds: [...session.user.ancestorDeptIds],
      roles: [...session.user.roles],
      ...(session.user.attributes !== undefined ? { attributes: { ...session.user.attributes } } : {}),
    },
    status: session.status,
    securityEpoch: session.securityEpoch,
    permVersion: session.permVersion,
    permHash: session.permHash,
    createdAtMs: session.createdAtMs,
    expiresAtMs: session.expiresAtMs,
  };
}

function toPlatformSession(record: PersistedSessionRecord): PlatformSession {
  return {
    sessionId: record.sessionId,
    providerId: record.providerId,
    clientType: record.clientType ?? 'WEB',
    deviceCodeId: record.deviceCodeId ?? null,
    user: {
      ...record.user,
      ancestorDeptIds: [...record.user.ancestorDeptIds],
      roles: [...record.user.roles],
      ...(record.user.attributes !== undefined ? { attributes: { ...record.user.attributes } } : {}),
    },
    status: record.status,
    securityEpoch: record.securityEpoch,
    permVersion: record.permVersion,
    permHash: record.permHash,
    createdAtMs: record.createdAtMs,
    expiresAtMs: record.expiresAtMs,
  };
}

export interface ControlPlaneSessionStoreBridgeOptions {
  readonly nowMs?: () => number;
}

export class ControlPlaneSessionStoreBridge implements SessionStore {
  private readonly controlPlane: ControlPlaneStore;
  private readonly nowMs?: () => number;
  private readonly writeQueue = new SerialWriteQueue();
  private securityEpochValue = 1;
  private policyRevisionValue = 1;
  private killSwitchActiveValue = false;
  private hydratedSessionRevisionValue = 0;
  private writeEpoch = 0;
  private readonly pendingLocalRevocations = new Set<string>();
  private readonly sessions = new Map<string, PlatformSession>();
  // Kept separate from PlatformSession so upstream secrets are never serialized in session views.
  private readonly upstreamVault = new Map<string, UpstreamTokenRecord>();

  constructor(
    controlPlane: ControlPlaneStore,
    options: ControlPlaneSessionStoreBridgeOptions = {},
  ) {
    this.controlPlane = controlPlane;
    this.nowMs = options.nowMs;
  }

  get currentSecurityEpoch(): number {
    return this.securityEpochValue;
  }

  get policyRevision(): number {
    return this.policyRevisionValue;
  }

  get killSwitchActive(): boolean {
    return this.killSwitchActiveValue;
  }

  get hydratedSessionRevision(): number {
    return this.hydratedSessionRevisionValue;
  }

  async invalidateCacheForRevision(remoteSessionRevision: number): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const startWriteEpoch = this.writeEpoch;
      await this.flush();
      if (this.writeEpoch !== startWriteEpoch || this.pendingLocalRevocations.size > 0) {
        continue;
      }
      this.sessions.clear();
      this.upstreamVault.clear();
      this.hydratedSessionRevisionValue = Math.max(
        this.hydratedSessionRevisionValue,
        remoteSessionRevision,
      );
      return;
    }
  }

  async hydrate(): Promise<SecurityEpochState> {
    let lastEpochState!: SecurityEpochState;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const startWriteEpoch = this.writeEpoch;
      await this.flush();
      if (this.writeEpoch !== startWriteEpoch) {
        continue;
      }
      // Read epoch BEFORE listing active sessions so any concurrent commit after
      // epochState advances session_revision above hydratedSessionRevisionValue
      // and triggers a follow-up re-hydration (no read-skew miss).
      const epochState = await this.controlPlane.getSecurityEpoch();
      const activeSessions = await this.controlPlane.listActiveSessions();
      const nextSessions = new Map<string, PlatformSession>();
      const nextUpstreamVault = new Map<string, UpstreamTokenRecord>();

      const nextSecurityEpoch = Math.max(this.securityEpochValue, epochState.globalEpoch);
      const nextPolicyRevision = Math.max(this.policyRevisionValue, epochState.policyRevision);
      const currentNowMs = this.nowMs ? this.nowMs() : null;

      const eligible: PersistedSessionRecord[] = [];
      for (const persisted of activeSessions) {
        if (persisted.status !== 'active' || persisted.securityEpoch < nextSecurityEpoch) {
          continue;
        }
        if (currentNowMs !== null && persisted.expiresAtMs <= currentNowMs) {
          continue;
        }
        if (this.pendingLocalRevocations.has(persisted.sessionId)) {
          continue;
        }
        eligible.push(persisted);
      }

      const tokenEntries = await Promise.all(
        eligible.map(async (persisted) => {
          const tokens = await this.controlPlane.getUpstreamTokens(persisted.sessionId);
          return [persisted.sessionId, tokens] as const;
        }),
      );
      const tokensBySessionId = new Map(tokenEntries);

      for (const persisted of eligible) {
        if (this.pendingLocalRevocations.has(persisted.sessionId)) {
          continue;
        }
        const platformSession = toPlatformSession(persisted);
        platformSession.permHash = computeUserPermHash(
          platformSession.user,
          nextPolicyRevision,
        );
        nextSessions.set(persisted.sessionId, platformSession);
        const tokens = tokensBySessionId.get(persisted.sessionId);
        if (tokens) {
          nextUpstreamVault.set(persisted.sessionId, { ...tokens });
        }
      }

      lastEpochState = epochState;
      if (this.writeEpoch !== startWriteEpoch || this.pendingLocalRevocations.size > 0) {
        // Never overwrite dirty local state or resurrect an in-flight local revocation.
        continue;
      }

      this.sessions.clear();
      for (const [sid, session] of nextSessions.entries()) {
        this.sessions.set(sid, session);
      }
      this.upstreamVault.clear();
      for (const [sid, tokens] of nextUpstreamVault.entries()) {
        this.upstreamVault.set(sid, tokens);
      }
      this.securityEpochValue = nextSecurityEpoch;
      this.policyRevisionValue = nextPolicyRevision;
      this.killSwitchActiveValue = epochState.killSwitchActive;
      this.hydratedSessionRevisionValue = epochState.sessionRevision ?? 1;
      break;
    }

    return lastEpochState;
  }

  async hydrateSession(persisted: PersistedSessionRecord): Promise<PlatformSession> {
    const platformSession = toPlatformSession(persisted);
    if (
      persisted.status !== 'active' ||
      persisted.securityEpoch < this.securityEpochValue ||
      this.pendingLocalRevocations.has(persisted.sessionId)
    ) {
      platformSession.status = 'revoked';
      this.upstreamVault.delete(persisted.sessionId);
      this.sessions.set(persisted.sessionId, platformSession);
      return platformSession;
    }
    platformSession.permHash = computeUserPermHash(
      platformSession.user,
      this.policyRevisionValue,
    );
    this.sessions.set(persisted.sessionId, platformSession);
    const preTokens = this.upstreamVault.get(persisted.sessionId);
    const tokens = await this.controlPlane.getUpstreamTokens(persisted.sessionId);
    // Re-check live session state & monotonic tokenVersion after awaiting controlPlane so a
    // concurrent local revokeSession or MCP refresh_token CAS rotation is never rolled back.
    const liveSession = this.sessions.get(persisted.sessionId);
    if (
      this.pendingLocalRevocations.has(persisted.sessionId) ||
      !liveSession ||
      liveSession.status !== 'active'
    ) {
      return liveSession ?? { ...platformSession, status: 'revoked' };
    }
    const currentTokens = this.upstreamVault.get(persisted.sessionId);
    if (tokens) {
      if (!currentTokens || tokens.tokenVersion >= currentTokens.tokenVersion) {
        this.upstreamVault.set(persisted.sessionId, { ...tokens });
      }
    } else if (!currentTokens || currentTokens === preTokens) {
      this.upstreamVault.delete(persisted.sessionId);
    }
    return liveSession;
  }

  async hydrateSessionFromControlPlane(sessionId: string): Promise<PlatformSession | null> {
    await this.flush();
    const persisted = await this.controlPlane.getSession(sessionId);
    if (!persisted) {
      this.sessions.delete(sessionId);
      this.upstreamVault.delete(sessionId);
      return null;
    }
    return this.hydrateSession(persisted);
  }

  async flush(): Promise<void> {
    await this.writeQueue.flush();
  }

  async syncSnapshot(
    snapshot: OrgDirectorySnapshot,
    options: { readonly force?: boolean } = {},
  ): Promise<OrgSnapshotReconcileResult> {
    await this.flush();
    const result = await reconcileOrgSnapshotIntoControlPlane(this.controlPlane, snapshot, options);
    if (result.applied) {
      await this.hydrate();
    }
    return result;
  }

  applyKillSwitchState(state: SecurityEpochState): void {
    this.securityEpochValue = Math.max(this.securityEpochValue, state.globalEpoch);
    this.policyRevisionValue = Math.max(this.policyRevisionValue, state.policyRevision);
    this.killSwitchActiveValue = state.killSwitchActive;
    for (const [sessionId, session] of this.sessions.entries()) {
      // Only mark pre-epoch sessions revoked; active current-epoch sessions created during
      // an active kill switch (e.g. RBAC-assigned platform_admin) are evaluated by route auth
      // with full RBAC admin awareness rather than poisoned in-memory as revoked.
      if (session.securityEpoch < this.securityEpochValue) {
        session.status = 'revoked';
        this.upstreamVault.delete(sessionId);
      }
    }
  }

  /**
   * Passively applies a remote `policy_revision` observed from the control plane onto in-memory
   * cached sessions without enqueueing write-back `syncUserSessions` mutations to PostgreSQL.
   */
  applyRemotePolicyRevision(revision: number): number {
    if (!Number.isInteger(revision) || revision <= 0) {
      throw new Error('policyRevision must be a positive integer');
    }
    if (revision <= this.policyRevisionValue) {
      return this.policyRevisionValue;
    }
    this.policyRevisionValue = revision;
    for (const session of this.sessions.values()) {
      if (session.status === 'active') {
        session.permHash = computeUserPermHash(session.user, this.policyRevisionValue);
      }
    }
    return this.policyRevisionValue;
  }

  bumpSecurityEpoch(): number {
    this.securityEpochValue += 1;
    return this.securityEpochValue;
  }

  setPolicyRevision(revision: number): number {
    if (!Number.isInteger(revision) || revision <= 0) {
      throw new Error('policyRevision must be a positive integer');
    }
    this.policyRevisionValue = revision;
    const localUpdates = new Map<string, AuthUserIdentity>();
    for (const session of this.sessions.values()) {
      if (session.status === 'active') {
        session.permHash = computeUserPermHash(session.user, this.policyRevisionValue);
        localUpdates.set(session.user.userId, session.user);
      }
    }
    this.writeEpoch += 1;
    this.writeQueue.enqueue(async () => {
      const revBefore = (await this.controlPlane.getSecurityEpoch()).sessionRevision ?? 1;
      const remoteSessions = await this.controlPlane.listActiveSessions();
      const usersToSync = new Map<string, AuthUserIdentity>();
      // Prefer authoritative remote session snapshots so a stale local cache can never
      // roll back newer roles/departments/permVersion in the control plane.
      for (const remote of remoteSessions) {
        if (remote.status === 'active') {
          const existing = usersToSync.get(remote.userId);
          if (!existing || remote.user.permVersion >= existing.permVersion) {
            usersToSync.set(remote.userId, remote.user);
          }
        }
      }
      for (const [userId, localUser] of localUpdates.entries()) {
        if (!usersToSync.has(userId)) {
          usersToSync.set(userId, localUser);
        }
      }
      let expectedBumps = 0;
      for (const [userId, user] of usersToSync.entries()) {
        const nextHash = computeUserPermHash(user, revision);
        const updatedCount = await this.controlPlane.syncUserSessions(
          userId,
          {
            departmentId: user.departmentId,
            ...(user.departmentName !== undefined ? { departmentName: user.departmentName } : {}),
            ancestorDeptIds: [...user.ancestorDeptIds],
            permVersion: user.permVersion,
            roles: [...user.roles],
            displayName: user.displayName,
            ...(user.email !== undefined ? { email: user.email } : {}),
            ...(user.avatarUrl !== undefined ? { avatarUrl: user.avatarUrl } : {}),
            ...(typeof user.attributes?.feishuUserId === 'string' &&
            user.attributes.feishuUserId.trim().length > 0
              ? { feishuUserId: user.attributes.feishuUserId.trim() }
              : {}),
          },
          nextHash,
        );
        if (updatedCount > 0) {
          expectedBumps += 1;
        }
      }
      const revAfter = (await this.controlPlane.getSecurityEpoch()).sessionRevision ?? 1;
      if (
        revBefore === this.hydratedSessionRevisionValue &&
        revAfter === revBefore + expectedBumps
      ) {
        this.hydratedSessionRevisionValue = revAfter;
      }
    });
    return this.policyRevisionValue;
  }

  private enqueueSessionWrite(op: () => Promise<boolean>): void {
    this.writeEpoch += 1;
    this.writeQueue.enqueue(async () => {
      const revBefore = (await this.controlPlane.getSecurityEpoch()).sessionRevision ?? 1;
      const didBump = await op();
      const revAfter = (await this.controlPlane.getSecurityEpoch()).sessionRevision ?? 1;
      const expectedDelta = didBump ? 1 : 0;
      if (
        revBefore === this.hydratedSessionRevisionValue &&
        revAfter === revBefore + expectedDelta
      ) {
        this.hydratedSessionRevisionValue = revAfter;
      }
    });
  }

  createSession(input: CreateSessionInput): PlatformSession {
    const nowMs = input.nowMs ?? Date.now();
    const sessionId = randomUUID();
    const session: PlatformSession = {
      sessionId,
      providerId: input.providerId,
      clientType: input.clientType ?? 'WEB',
      deviceCodeId: input.deviceCodeId ?? null,
      user: {
        ...input.user,
        ancestorDeptIds: [...input.user.ancestorDeptIds],
        roles: [...input.user.roles],
        ...(input.user.attributes !== undefined ? { attributes: { ...input.user.attributes } } : {}),
      },
      status: 'active',
      securityEpoch: this.securityEpochValue,
      permVersion: input.user.permVersion,
      permHash: input.permHash ?? computeUserPermHash(input.user, this.policyRevisionValue),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + input.ttlMs,
    };
    this.sessions.set(sessionId, session);
    const persisted = toPersistedSessionRecord(session);
    this.enqueueSessionWrite(async () => {
      await this.controlPlane.createSession(persisted);
      return true;
    });
    return session;
  }

  getSession(sessionId: string): PlatformSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  extendSession(sessionId: string, expiresAtMs: number): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'active' || !Number.isFinite(expiresAtMs)) {
      return false;
    }
    const nextExpiresAtMs = Math.max(session.expiresAtMs, expiresAtMs);
    const changed = nextExpiresAtMs !== session.expiresAtMs;
    session.expiresAtMs = nextExpiresAtMs;
    this.enqueueSessionWrite(async () => {
      const updated = await this.controlPlane.extendSession(sessionId, nextExpiresAtMs);
      return updated && changed;
    });
    return true;
  }

  listActiveSessions(): readonly PlatformSession[] {
    const out: PlatformSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.status === 'active') {
        out.push(session);
      }
    }
    return out;
  }

  revokeSession(sessionId: string, reason?: string): boolean {
    this.upstreamVault.delete(sessionId);
    const session = this.sessions.get(sessionId);
    this.pendingLocalRevocations.add(sessionId);
    if (session) {
      session.status = 'revoked';
    }
    // Always propagate to controlPlane so sessions created on sibling instances are revoked too.
    this.enqueueSessionWrite(async () => {
      try {
        return await this.controlPlane.revokeSession(sessionId, reason);
      } finally {
        this.pendingLocalRevocations.delete(sessionId);
      }
    });
    return Boolean(session);
  }

  revokeUserSessions(userId: string): number {
    let count = 0;
    const revokedIds: string[] = [];
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.user.userId === userId && session.status !== 'revoked') {
        session.status = 'revoked';
        this.upstreamVault.delete(sessionId);
        this.pendingLocalRevocations.add(sessionId);
        revokedIds.push(sessionId);
        count += 1;
      }
    }
    // Always propagate to controlPlane so unhydrated/other-instance sessions (WEB and MCP) are revoked.
    this.enqueueSessionWrite(async () => {
      try {
        return (await this.controlPlane.revokeUserSessions(userId)) > 0;
      } finally {
        for (const sid of revokedIds) {
          this.pendingLocalRevocations.delete(sid);
        }
      }
    });
    return count;
  }

  syncUserSessions(userId: string, patch: SyncUserSessionsPatch): number {
    let count = 0;
    let latestPermHash = '';
    const revisionAtCall = this.policyRevisionValue;
    for (const session of this.sessions.values()) {
      if (session.user.userId === userId && session.status === 'active') {
        const updatedUser = applySessionUserPatch(session.user, patch);
        session.user = updatedUser;
        session.permVersion = patch.permVersion;
        session.permHash = computeUserPermHash(updatedUser, revisionAtCall);
        latestPermHash = session.permHash;
        count += 1;
      }
    }
    // Always propagate to controlPlane so unhydrated/multi-instance sessions stay in sync.
    this.enqueueSessionWrite(async () => {
      let resolvedPermHash = latestPermHash;
      if (!resolvedPermHash) {
        const remote = (await this.controlPlane.listActiveSessions()).find(
          (s) => s.userId === userId,
        );
        const orgUser = remote ? null : await this.controlPlane.getUser(userId);
        const baseUser: AuthUserIdentity = {
          userId,
          displayName: patch.displayName ?? remote?.user.displayName ?? orgUser?.displayName ?? userId,
          departmentId: patch.departmentId,
          ancestorDeptIds: [...patch.ancestorDeptIds],
          roles: [...(patch.roles ?? remote?.user.roles ?? orgUser?.roles ?? ['platform_user'])],
          activeSecurityEpoch: this.securityEpochValue,
          permVersion: patch.permVersion,
        };
        resolvedPermHash = computeUserPermHash(baseUser, revisionAtCall);
      }
      return (await this.controlPlane.syncUserSessions(userId, patch, resolvedPermHash)) > 0;
    });
    return count;
  }

  setUpstreamTokens(sessionId: string, record: UpstreamTokenRecord): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'active') {
      return;
    }
    const cloned = { ...record };
    this.upstreamVault.set(sessionId, cloned);
    this.enqueueSessionWrite(async () => {
      const persistedBefore = await this.controlPlane.getSession(sessionId);
      await this.controlPlane.setUpstreamTokens(sessionId, cloned);
      return Boolean(persistedBefore && persistedBefore.status === 'active');
    });
  }

  getUpstreamTokens(sessionId: string): UpstreamTokenRecord | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'active') {
      return null;
    }
    return this.upstreamVault.get(sessionId) ?? null;
  }

  compareAndSwapUpstreamTokens(
    sessionId: string,
    expectedVersion: number,
    nextRecord: UpstreamTokenRecord,
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'active') {
      return false;
    }
    const current = this.upstreamVault.get(sessionId);
    if (!current || current.tokenVersion !== expectedVersion) {
      return false;
    }

    const nextVersion =
      nextRecord.tokenVersion > expectedVersion
        ? nextRecord.tokenVersion
        : expectedVersion + 1;

    const updatedRecord: UpstreamTokenRecord = {
      accessToken: nextRecord.accessToken,
      ...(nextRecord.refreshToken !== undefined ? { refreshToken: nextRecord.refreshToken } : {}),
      expiresAtMs: nextRecord.expiresAtMs,
      tokenVersion: nextVersion,
    };
    this.upstreamVault.set(sessionId, updatedRecord);
    this.enqueueSessionWrite(async () => {
      const swapped = await this.controlPlane.compareAndSwapUpstreamTokens(
        sessionId,
        expectedVersion,
        updatedRecord,
      );
      if (!swapped) {
        throw new Error(`Upstream token CAS conflict in control plane store for session ${sessionId}`);
      }
      return true;
    });
    return true;
  }
}

export interface OrgSnapshotReconcileResult {
  readonly applied: boolean;
  readonly reason: 'empty_store' | 'newer_snapshot' | 'forced' | 'store_up_to_date';
  readonly departmentCount: number;
  readonly userCount: number;
}

function parseIsoTimestampMs(raw: string | null | undefined): number {
  if (!raw) {
    return 0;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function computeMaxOrgEventTs(
  cursor: OrgSyncCursor | null | undefined,
  departments: readonly OrgDirectoryDepartmentRecord[],
  users: readonly OrgDirectoryUserRecord[],
): number {
  let maxTs = cursor?.watermarkTs ?? 0;
  for (const dept of departments) {
    if (dept.lastEventTs > maxTs) {
      maxTs = dept.lastEventTs;
    }
  }
  for (const user of users) {
    if (user.lastEventTs > maxTs) {
      maxTs = user.lastEventTs;
    }
  }
  return maxTs;
}

export async function reconcileOrgSnapshotIntoControlPlane(
  controlPlane: ControlPlaneStore,
  snapshot: OrgDirectorySnapshot,
  options: { readonly force?: boolean } = {},
): Promise<OrgSnapshotReconcileResult> {
  const [cpDepts, cpUsers, cpCursor] = await Promise.all([
    controlPlane.listDepartments(),
    controlPlane.listUsers(),
    controlPlane.getOrgCursor(snapshot.providerId),
  ]);

  const isEmpty = cpDepts.length === 0 && cpUsers.length === 0;
  let reason: OrgSnapshotReconcileResult['reason'] | null = null;

  if (options.force === true) {
    reason = 'forced';
  } else if (isEmpty) {
    reason = 'empty_store';
  } else {
    const snapshotWatermark = computeMaxOrgEventTs(
      snapshot.cursor,
      snapshot.departments,
      snapshot.users,
    );
    const storeWatermark = computeMaxOrgEventTs(cpCursor, cpDepts, cpUsers);
    const snapshotTsMs = Math.max(
      parseIsoTimestampMs(snapshot.cursor?.updatedAt),
      parseIsoTimestampMs(snapshot.generatedAt),
    );
    const storeTsMs = parseIsoTimestampMs(cpCursor?.updatedAt);

    if (
      snapshotWatermark > storeWatermark ||
      (snapshotWatermark === storeWatermark && snapshotTsMs > storeTsMs)
    ) {
      reason = 'newer_snapshot';
    }
  }

  if (reason === null) {
    return {
      applied: false,
      reason: 'store_up_to_date',
      departmentCount: cpDepts.length,
      userCount: cpUsers.length,
    };
  }

  for (const dept of snapshot.departments) {
    await controlPlane.upsertDepartment(dept);
  }
  for (const user of snapshot.users) {
    await controlPlane.upsertUser(user);
  }
  if (snapshot.cursor !== null) {
    await controlPlane.setOrgCursor(snapshot.cursor, snapshot.providerId);
  } else {
    await controlPlane.setOrgCursor(
      {
        providerId: snapshot.providerId,
        cursor: null,
        watermarkTs: computeMaxOrgEventTs(null, snapshot.departments, snapshot.users),
        updatedAt: snapshot.generatedAt,
      },
      snapshot.providerId,
    );
  }
  for (const eventId of snapshot.dedupEventIds) {
    await controlPlane.recordProcessedOrgEvent(eventId, snapshot.providerId, 'snapshot');
  }

  return {
    applied: true,
    reason,
    departmentCount: snapshot.departments.length,
    userCount: snapshot.users.length,
  };
}

export class ControlPlaneOrgDirectoryBridge implements OrgDirectoryStore {
  private readonly controlPlane: ControlPlaneStore;
  private readonly l1: InMemoryOrgDirectoryStore;
  private readonly writeQueue = new SerialWriteQueue();
  private hydratedOrgRevisionValue = 0;
  private writeEpoch = 0;

  constructor(
    controlPlane: ControlPlaneStore,
    options: InMemoryOrgDirectoryStoreOptions = {},
  ) {
    this.controlPlane = controlPlane;
    this.l1 = new InMemoryOrgDirectoryStore(options);
  }

  get hydratedOrgRevision(): number {
    return this.hydratedOrgRevisionValue;
  }

  async hydrate(): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const startWriteEpoch = this.writeEpoch;
      await this.flush();
      if (this.writeEpoch !== startWriteEpoch) {
        continue;
      }
      // Read epoch BEFORE org snapshot so any concurrent org mutation bumps org_revision
      // above hydratedOrgRevisionValue and triggers re-hydration on the next request.
      const epochState = await this.controlPlane.getSecurityEpoch();
      const [departments, users, cursor, dedupEventIds] = await Promise.all([
        this.controlPlane.listDepartments(),
        this.controlPlane.listUsers(),
        this.controlPlane.getOrgCursor(),
        this.controlPlane.listProcessedOrgEventIds(),
      ]);

      if (this.writeEpoch !== startWriteEpoch) {
        continue;
      }

      this.l1.importSnapshot({
        schemaVersion: 1,
        providerId:
          cursor?.providerId ??
          departments[0]?.externalProvider ??
          users[0]?.externalProvider ??
          'hydrated',
        generatedAt: new Date().toISOString(),
        cursor,
        departments,
        users,
        dedupEventIds,
      });
      this.hydratedOrgRevisionValue = epochState.orgRevision ?? 1;
      break;
    }
  }

  async flush(): Promise<void> {
    await this.writeQueue.flush();
  }

  async syncSnapshot(
    snapshot: OrgDirectorySnapshot,
    options: { readonly force?: boolean } = {},
  ): Promise<OrgSnapshotReconcileResult> {
    await this.flush();
    const result = await reconcileOrgSnapshotIntoControlPlane(this.controlPlane, snapshot, options);
    if (result.applied) {
      await this.hydrate();
    }
    return result;
  }

  getDepartment(deptId: string): OrgDirectoryDepartmentRecord | null {
    return this.l1.getDepartment(deptId);
  }

  listDepartments(): readonly OrgDirectoryDepartmentRecord[] {
    return this.l1.listDepartments();
  }

  upsertDepartment(record: OrgDirectoryDepartmentRecord): void {
    this.l1.upsertDepartment(record);
    this.writeEpoch += 1;
    const cloned: OrgDirectoryDepartmentRecord = {
      ...record,
      ancestorDeptIds: [...record.ancestorDeptIds],
    };
    this.writeQueue.enqueue(() => this.controlPlane.upsertDepartment(cloned));
  }

  getUser(userId: string): OrgDirectoryUserRecord | null {
    return this.l1.getUser(userId);
  }

  getUserByExternalSubject(
    externalProvider: string,
    externalSubjectId: string,
  ): OrgDirectoryUserRecord | null {
    return this.l1.getUserByExternalSubject(externalProvider, externalSubjectId);
  }

  listUsers(): readonly OrgDirectoryUserRecord[] {
    return this.l1.listUsers();
  }

  syncCachedUser(record: OrgDirectoryUserRecord): void {
    this.l1.upsertUser(record);
  }

  upsertUser(record: OrgDirectoryUserRecord): void {
    this.l1.upsertUser(record);
    this.writeEpoch += 1;
    const cloned: OrgDirectoryUserRecord = {
      ...record,
      ancestorDeptIds: [...record.ancestorDeptIds],
      deptIds: [...record.deptIds],
      roles: [...record.roles],
      ...(record.externalIdentities
        ? { externalIdentities: { ...record.externalIdentities } }
        : {}),
      ...(record.attributes ? { attributes: { ...record.attributes } } : {}),
    };
    this.writeQueue.enqueue(() => this.controlPlane.upsertUser(cloned));
  }

  hasProcessedEvent(eventId: string): boolean {
    return this.l1.hasProcessedEvent(eventId);
  }

  recordProcessedEvent(eventId: string): void {
    this.l1.recordProcessedEvent(eventId);
    const providerId = this.l1.getCursor()?.providerId ?? 'default';
    this.writeQueue.enqueue(() =>
      this.controlPlane.recordProcessedOrgEvent(eventId, providerId, 'org_event'),
    );
  }

  getCursor(): OrgSyncCursor | null {
    return this.l1.getCursor();
  }

  setCursor(cursor: OrgSyncCursor | null): void {
    this.l1.setCursor(cursor);
    const cloned = cursor ? { ...cursor } : null;
    this.writeQueue.enqueue(() => this.controlPlane.setOrgCursor(cloned));
  }

  exportSnapshot(providerId: string, nowMs?: number): OrgDirectorySnapshot {
    return this.l1.exportSnapshot(providerId, nowMs);
  }

  importSnapshot(snapshot: OrgDirectorySnapshot): void {
    this.l1.importSnapshot(snapshot);
    this.writeQueue.enqueue(async () => {
      for (const dept of snapshot.departments) {
        await this.controlPlane.upsertDepartment(dept);
      }
      for (const user of snapshot.users) {
        await this.controlPlane.upsertUser(user);
      }
      await this.controlPlane.setOrgCursor(snapshot.cursor, snapshot.providerId);
      for (const eventId of snapshot.dedupEventIds) {
        await this.controlPlane.recordProcessedOrgEvent(eventId, snapshot.providerId, 'snapshot');
      }
    });
  }

  saveSnapshotAtomic(
    filePath: string,
    providerId: string,
    nowMs?: number,
  ): OrgDirectorySnapshot {
    return this.l1.saveSnapshotAtomic(filePath, providerId, nowMs);
  }

  loadSnapshot(filePath: string): OrgDirectorySnapshot | null {
    return this.l1.loadSnapshot(filePath);
  }
}

export interface ControlPlaneReleasePointerAdapterOptions {
  readonly objectStorage?: ObjectStorageAdapter;
}

export interface PromotePointerAdapterInput extends PromoteReleasePointerInput {
  readonly verifyIntegrity?: boolean;
  readonly verifyBytes?: boolean;
}

export interface RollbackPointerAdapterOptions {
  readonly reason?: string;
  readonly verifyIntegrity?: boolean;
  readonly verifyArtifacts?: boolean;
  readonly verifyBytes?: boolean;
  readonly expectedRevision?: number;
  readonly requireRegisteredVersion?: boolean;
}

export class ControlPlaneReleasePointerAdapter {
  private readonly fileStore: FileReleasePointerStore;
  private readonly controlPlane: ControlPlaneStore;
  private readonly objectStorage?: ObjectStorageAdapter;
  private readonly cache = new Map<string, ControlReleasePointerRecord>();
  private readonly manifestCache = new Map<string, ReleaseManifestRecord>();

  constructor(
    fileStore: FileReleasePointerStore,
    controlPlane: ControlPlaneStore,
    options: ControlPlaneReleasePointerAdapterOptions = {},
  ) {
    this.fileStore = fileStore;
    this.controlPlane = controlPlane;
    this.objectStorage = options.objectStorage;
  }

  private getEffectiveStorage(): ObjectStorageAdapter {
    return this.objectStorage ?? this.fileStore.asObjectStorageAdapter();
  }

  getStorageBackend(): ObjectStorageDriver {
    return this.objectStorage?.backendName ?? 'local';
  }

  private toControlPointer(
    fromFile: ReleasePointerRecord,
    switchedBy = 'FILE_SEED',
  ): ControlReleasePointerRecord {
    return {
      domainId: fromFile.domainId,
      activeVersion: fromFile.activeVersion,
      previousVersion: fromFile.previousVersion,
      manifestPath: fromFile.manifestPath,
      switchedBy,
      switchedAt: fromFile.switchedAt,
      ...(fromFile.manifestSha256 !== undefined ? { manifestSha256: fromFile.manifestSha256 } : {}),
      ...(fromFile.storageBackend !== undefined ? { storageBackend: fromFile.storageBackend } : {}),
      ...(fromFile.storageBucket !== undefined ? { storageBucket: fromFile.storageBucket } : {}),
      ...(fromFile.storagePrefix !== undefined ? { storagePrefix: fromFile.storagePrefix } : {}),
      ...(fromFile.isSynthetic !== undefined ? { isSynthetic: fromFile.isSynthetic } : {}),
      ...(fromFile.sourceMode !== undefined ? { sourceMode: fromFile.sourceMode } : {}),
      ...(fromFile.pointerRevision !== undefined ? { pointerRevision: fromFile.pointerRevision } : {}),
      ...(fromFile.batchId !== undefined ? { batchId: fromFile.batchId } : {}),
    };
  }

  async hydrate(domainId: string): Promise<ControlReleasePointerRecord | null> {
    const persisted = await this.controlPlane.getReleasePointer(domainId);
    if (persisted) {
      this.cache.set(domainId, { ...persisted });
      return { ...persisted };
    }

    if (this.objectStorage) {
      const fromStorage = await readPointerFromObjectStorage(this.objectStorage, domainId);
      if (fromStorage) {
        const seeded = this.toControlPointer(fromStorage, 'STORAGE_SEED');
        this.cache.set(domainId, seeded);
        return { ...seeded };
      }
    }

    const fromFile = this.fileStore.readPointer(domainId);
    if (!fromFile) {
      return null;
    }

    const seeded = this.toControlPointer(fromFile, 'FILE_SEED');
    this.cache.set(domainId, seeded);
    return { ...seeded };
  }

  readPointer(domainId: string): ReleasePointerRecord | null {
    const cached = this.cache.get(domainId);
    if (cached) {
      return {
        domainId: cached.domainId,
        activeVersion: cached.activeVersion,
        previousVersion: cached.previousVersion,
        switchedAt: cached.switchedAt,
        manifestPath: cached.manifestPath,
        ...(cached.manifestSha256 !== undefined ? { manifestSha256: cached.manifestSha256 } : {}),
        ...(cached.storageBackend !== undefined ? { storageBackend: cached.storageBackend } : {}),
        ...(cached.storageBucket !== undefined ? { storageBucket: cached.storageBucket } : {}),
        ...(cached.storagePrefix !== undefined ? { storagePrefix: cached.storagePrefix } : {}),
        ...(cached.isSynthetic !== undefined ? { isSynthetic: cached.isSynthetic } : {}),
        ...(cached.sourceMode !== undefined ? { sourceMode: cached.sourceMode } : {}),
        ...(cached.pointerRevision !== undefined ? { pointerRevision: cached.pointerRevision } : {}),
        ...(cached.batchId !== undefined ? { batchId: cached.batchId } : {}),
      };
    }
    return this.fileStore.readPointer(domainId);
  }

  readActiveManifest(domainId: string): ReleaseManifestRecord | null {
    const pointer = this.readPointer(domainId);
    if (!pointer) {
      return null;
    }
    const domainDir = dirname(this.fileStore.getPointerPath(domainId));
    const manifestFile = join(
      domainDir,
      'lake',
      `v=${pointer.activeVersion}`,
      'release-manifest.json',
    );
    if (existsSync(manifestFile)) {
      const raw = readFileSync(manifestFile, 'utf-8');
      const parsed = JSON.parse(raw) as ReleaseManifestRecord;
      this.manifestCache.set(`${domainId}\u0000${pointer.activeVersion}`, parsed);
      return parsed;
    }
    return this.manifestCache.get(`${domainId}\u0000${pointer.activeVersion}`) ?? null;
  }

  async readPointerAsync(domainId: string): Promise<ControlReleasePointerRecord | null> {
    const persisted = await this.controlPlane.getReleasePointer(domainId);
    if (persisted) {
      this.cache.set(domainId, { ...persisted });
      return { ...persisted };
    }
    return this.hydrate(domainId);
  }

  async readManifestForVersionAsync(
    domainId: string,
    dataVersion: string,
  ): Promise<ReleaseManifestRecord | null> {
    assertSafeLakeIdentifier(domainId, 'domainId');
    assertSafeLakeIdentifier(dataVersion, 'dataVersion');
    if (dataVersion === 'uninitialized') {
      return null;
    }
    if (this.objectStorage) {
      const fromStorage = await readManifestFromObjectStorage(
        this.objectStorage,
        domainId,
        dataVersion,
      );
      if (fromStorage) {
        this.manifestCache.set(`${domainId}\u0000${dataVersion}`, fromStorage);
        return fromStorage;
      }
    }
    const fromFile = this.fileStore.readManifestForVersion(domainId, dataVersion);
    if (fromFile) {
      this.manifestCache.set(`${domainId}\u0000${dataVersion}`, fromFile);
    }
    return fromFile;
  }

  async readActiveManifestAsync(domainId: string): Promise<ReleaseManifestRecord | null> {
    const pointer = await this.readPointerAsync(domainId);
    if (!pointer) {
      return null;
    }
    return this.readManifestForVersionAsync(domainId, pointer.activeVersion);
  }

  async readActiveTaxonomyAsync(domainId: string): Promise<DatasetTaxonomyManifest | null> {
    const pointer = await this.readPointerAsync(domainId);
    if (!pointer) {
      return null;
    }
    const manifest = await this.readManifestForVersionAsync(domainId, pointer.activeVersion);
    if (!manifest || manifest.taxonomyManifest === undefined) {
      return null;
    }
    const expectedTaxonomyMeta = assertValidTaxonomyManifestRef(manifest.taxonomyManifest);
    const taxonomy = this.objectStorage
      ? await readTaxonomyFromObjectStorage(
          this.objectStorage,
          domainId,
          pointer.activeVersion,
          expectedTaxonomyMeta,
        )
      : this.fileStore.readTaxonomyForVersion(
          domainId,
          pointer.activeVersion,
          expectedTaxonomyMeta,
        );
    if (!taxonomy) {
      return null;
    }
    return {
      ...taxonomy,
      storageBackend: pointer.storageBackend ?? this.getStorageBackend(),
    };
  }

  async readSliceObjectAsync(
    domainId: string,
    dataVersion: string,
    artifactPath: string,
  ): Promise<Buffer> {
    assertSafeLakeIdentifier(domainId, 'domainId');
    assertSafeLakeIdentifier(dataVersion, 'dataVersion');
    const relPath = normalizeStorageKey(artifactPath);
    const key = normalizeStorageKey(`${domainId}/lake/v=${dataVersion}/${relPath}`);
    return this.getEffectiveStorage().getObject(key);
  }

  async verifyVersionIntegrity(
    domainId: string,
    dataVersion: string,
    options: VerifyVersionIntegrityOptions = {},
  ): Promise<ManifestIntegrityVerificationResult> {
    return verifyReleaseVersionIntegrity(
      this.getEffectiveStorage(),
      domainId,
      dataVersion,
      options,
    );
  }

  private async syncPointerMirrorToStorage(
    domainId: string,
    updated: ControlReleasePointerRecord,
    previousPointer: ControlReleasePointerRecord | null,
    actorUserId: string,
    hasFilePointer: boolean,
  ): Promise<void> {
    const domainDirExists = existsSync(dirname(this.fileStore.getPointerPath(domainId)));
    if (!this.objectStorage && !hasFilePointer && !domainDirExists) {
      return;
    }
    const pointerKey = normalizeStorageKey(`${domainId}/current-pointer.json`);
    const pointerPayload = `${JSON.stringify(updated, null, 2)}\n`;
    try {
      await this.getEffectiveStorage().putObject(pointerKey, pointerPayload, {
        contentType: 'application/json; charset=utf-8',
        ifNoneMatch: false,
      });
    } catch (storageError) {
      // Compensate control-plane state if syncing current-pointer.json fails so
      // control-plane Postgres and lakehouse object storage never diverge (split-brain).
      try {
        if (previousPointer) {
          await this.controlPlane.rollbackReleasePointer({
            domainId,
            targetVersion: previousPointer.activeVersion,
            ...(previousPointer.manifestSha256 !== undefined
              ? { manifestSha256: previousPointer.manifestSha256 }
              : {}),
            switchedBy: actorUserId,
            reason: `COMPENSATE_POINTER_STORAGE_SYNC_FAILURE: ${storageError instanceof Error ? storageError.message : String(storageError)}`,
            ...(updated.pointerRevision !== undefined
              ? { expectedRevision: updated.pointerRevision }
              : {}),
          });
          const restored = await this.controlPlane.getReleasePointer(domainId);
          if (restored) {
            this.cache.set(domainId, { ...restored });
          } else {
            this.cache.delete(domainId);
          }
        } else {
          await this.controlPlane.upsertReleasePointer({
            ...updated,
            activeVersion: 'uninitialized',
            previousVersion: null,
            manifestPath: '',
            manifestSha256: null,
            switchedBy: actorUserId,
            switchedAt: new Date().toISOString(),
          });
          this.cache.delete(domainId);
        }
      } catch (compensationError) {
        this.cache.delete(domainId);
        throw new Error(
          `Failed to sync current-pointer.json after control-plane pointer update AND compensation failed: storage=${storageError instanceof Error ? storageError.message : String(storageError)}; compensation=${compensationError instanceof Error ? compensationError.message : String(compensationError)}`,
        );
      }
      throw storageError;
    }
  }

  async switchPointer(
    pointer: ControlReleasePointerRecord,
  ): Promise<ControlReleasePointerRecord> {
    const previousPointer = await this.controlPlane.getReleasePointer(pointer.domainId);
    const hasFilePointer = this.fileStore.readPointer(pointer.domainId) !== null;
    await this.controlPlane.upsertReleasePointer(pointer);
    const cloned = { ...pointer };
    this.cache.set(pointer.domainId, cloned);
    await this.syncPointerMirrorToStorage(
      pointer.domainId,
      cloned,
      previousPointer,
      pointer.switchedBy,
      hasFilePointer,
    );
    return { ...cloned };
  }

  async promotePointer(
    input: PromotePointerAdapterInput,
  ): Promise<ControlReleasePointerRecord> {
    const previousPersisted = await this.controlPlane.getReleasePointer(input.domainId);
    const hasFilePointer = this.fileStore.readPointer(input.domainId) !== null;

    let manifestSha256 = input.manifestSha256;
    let isSynthetic = input.isSynthetic;
    let sourceMode = input.sourceMode;

    if (input.verifyIntegrity !== false) {
      const verified = await this.verifyVersionIntegrity(input.domainId, input.targetVersion, {
        verifyBytes: input.verifyBytes ?? true,
        ...(input.manifestSha256 ? { expectedManifestSha256: input.manifestSha256 } : {}),
      });
      manifestSha256 = manifestSha256 ?? verified.manifestSha256;
      isSynthetic = isSynthetic ?? verified.manifest.isSynthetic;
      sourceMode = sourceMode ?? verified.manifest.sourceMode;
      this.manifestCache.set(`${input.domainId}\u0000${input.targetVersion}`, verified.manifest);
    }

    const updated = await this.controlPlane.promoteReleasePointer({
      ...input,
      ...(manifestSha256 !== undefined ? { manifestSha256 } : {}),
      ...(isSynthetic !== undefined ? { isSynthetic } : {}),
      ...(sourceMode !== undefined ? { sourceMode } : {}),
      storageBackend: input.storageBackend ?? this.getStorageBackend(),
      storageBucket:
        input.storageBucket !== undefined
          ? input.storageBucket
          : (this.objectStorage?.bucketName ?? null),
      storagePrefix: input.storagePrefix ?? this.objectStorage?.keyPrefix ?? '',
    });
    this.cache.set(input.domainId, { ...updated });
    await this.syncPointerMirrorToStorage(
      input.domainId,
      updated,
      previousPersisted,
      input.switchedBy,
      hasFilePointer,
    );
    return { ...updated };
  }

  async rollbackPointer(
    domainId: string,
    targetVersion?: string,
    actorUserId = 'SYSTEM',
    options: RollbackPointerAdapterOptions = {},
  ): Promise<ControlReleasePointerRecord> {
    const persisted = await this.controlPlane.getReleasePointer(domainId);
    const cached = this.cache.get(domainId);
    const filePointer = this.fileStore.readPointer(domainId);
    const storagePointer =
      !persisted && !cached && !filePointer && this.objectStorage
        ? await readPointerFromObjectStorage(this.objectStorage, domainId)
        : null;

    const current =
      persisted ??
      cached ??
      (filePointer
        ? this.toControlPointer(filePointer, 'FILE_SEED')
        : storagePointer
          ? this.toControlPointer(storagePointer, 'STORAGE_SEED')
          : null);

    if (!current) {
      throw new Error(`No release pointer found for domain: ${domainId}`);
    }

    const resolvedTarget = targetVersion?.trim() || current.previousVersion;
    if (!resolvedTarget) {
      throw new Error(`No rollback target version available for domain: ${domainId}`);
    }

    let verifiedManifestSha256: string | undefined;
    if (options.verifyIntegrity !== false) {
      const registeredTarget = await this.controlPlane.getLakeReleaseVersion(
        domainId,
        resolvedTarget,
      );
      const shouldVerifyArtifacts =
        options.verifyArtifacts ??
        (options.verifyBytes === true || registeredTarget !== null || Boolean(this.objectStorage));
      const verified = await this.verifyVersionIntegrity(domainId, resolvedTarget, {
        verifyArtifacts: shouldVerifyArtifacts,
        verifyBytes: options.verifyBytes ?? false,
        ...(registeredTarget?.manifestSha256
          ? { expectedManifestSha256: registeredTarget.manifestSha256 }
          : {}),
      });
      verifiedManifestSha256 = verified.manifestSha256;
      this.manifestCache.set(`${domainId}\u0000${resolvedTarget}`, verified.manifest);
    }

    if (!persisted) {
      await this.controlPlane.upsertReleasePointer(current);
    }

    const updated = await this.controlPlane.rollbackReleasePointer({
      domainId,
      targetVersion: resolvedTarget,
      ...(verifiedManifestSha256 !== undefined ? { manifestSha256: verifiedManifestSha256 } : {}),
      switchedBy: actorUserId,
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      ...(options.expectedRevision !== undefined
        ? { expectedRevision: options.expectedRevision }
        : {}),
      ...(options.requireRegisteredVersion !== undefined
        ? { requireRegisteredVersion: options.requireRegisteredVersion }
        : {}),
    });
    this.cache.set(domainId, { ...updated });

    await this.syncPointerMirrorToStorage(
      domainId,
      updated,
      current,
      actorUserId,
      filePointer !== null,
    );
    return { ...updated };
  }

  async readBatchAuditsAsync(
    domainId: string,
    limit = 50,
  ): Promise<readonly EtlBatchAuditRecord[]> {
    assertSafeLakeIdentifier(domainId, 'domainId');
    if (!Number.isInteger(limit) || limit <= 0) {
      return [];
    }
    const cpAudits = await this.controlPlane.listBatchAudits(domainId, limit);
    if (cpAudits.length > 0) {
      return [...cpAudits].sort(compareBatchAuditsDesc).slice(0, limit);
    }
    return this.fileStore.readBatchAudits(domainId, limit);
  }

  async getStatusSnapshot(domainId: string): Promise<AdminReleasePointerStatusResponse> {
    const [pointer, activeManifest, cpVersions, cpHistory, batchAudits] = await Promise.all([
      this.readPointerAsync(domainId),
      this.readActiveManifestAsync(domainId),
      this.controlPlane.listLakeReleaseVersions(domainId),
      this.controlPlane.listReleasePointerHistory(domainId),
      this.readBatchAuditsAsync(domainId, 1),
    ]);

    const versions =
      cpVersions.length > 0 ? cpVersions : this.fileStore.readVersionRegistry(domainId);
    const history =
      cpHistory.length > 0 ? cpHistory : this.fileStore.readPointerHistory(domainId);

    return {
      ok: true,
      domainId,
      storageBackend: pointer?.storageBackend ?? this.getStorageBackend(),
      pointer,
      activeManifest: (activeManifest as Readonly<Record<string, unknown>> | null) ?? null,
      versions,
      history,
      latestBatchAudit: batchAudits[0] ?? null,
    };
  }
}
