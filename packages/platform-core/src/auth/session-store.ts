import { createHash, randomUUID } from 'node:crypto';
import type {
  AuthClientType,
  AuthProviderId,
  AuthUserIdentity,
  PlatformRole,
} from '@local-bi/contracts';
import { computeCanonicalPermHash } from '../cerbos/perm-hash.ts';

export interface UpstreamTokenRecord {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs: number;
  readonly tokenVersion: number;
}

export interface PlatformSession {
  readonly sessionId: string;
  readonly providerId: AuthProviderId;
  readonly clientType?: AuthClientType;
  readonly deviceCodeId?: string | null;
  user: AuthUserIdentity;
  status: 'active' | 'revoked';
  readonly securityEpoch: number;
  permVersion: number;
  permHash: string;
  readonly createdAtMs: number;
  expiresAtMs: number;
}

export interface SyncUserSessionsPatch {
  readonly departmentId: string;
  readonly departmentName?: string | null;
  readonly ancestorDeptIds: readonly string[];
  readonly permVersion: number;
  readonly roles?: readonly PlatformRole[];
  readonly displayName?: string;
  readonly email?: string | null;
  readonly avatarUrl?: string | null;
  readonly feishuUserId?: string | null;
}

type MutableAuthUserIdentity = {
  -readonly [K in keyof AuthUserIdentity]: AuthUserIdentity[K];
};

function applyOptionalStringField(
  target: MutableAuthUserIdentity,
  key: 'departmentName' | 'email' | 'avatarUrl',
  value: string | null | undefined,
): void {
  if (value === null) {
    delete target[key];
  } else if (value !== undefined) {
    target[key] = value;
  }
}

export function applySessionUserPatch(
  base: AuthUserIdentity,
  patch: SyncUserSessionsPatch,
): AuthUserIdentity {
  const clonedAttributes =
    base.attributes !== undefined ? { ...base.attributes } : undefined;
  const updatedUser: MutableAuthUserIdentity = {
    ...base,
    departmentId: patch.departmentId,
    ancestorDeptIds: [...patch.ancestorDeptIds],
    permVersion: patch.permVersion,
    ...(patch.roles ? { roles: [...patch.roles] } : {}),
    ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
    ...(clonedAttributes !== undefined ? { attributes: clonedAttributes } : {}),
  };
  const resolvedDeptNamePatch =
    patch.departmentName === undefined && patch.departmentId !== base.departmentId
      ? null
      : patch.departmentName;
  applyOptionalStringField(updatedUser, 'departmentName', resolvedDeptNamePatch);
  applyOptionalStringField(updatedUser, 'email', patch.email);
  applyOptionalStringField(updatedUser, 'avatarUrl', patch.avatarUrl);
  if (patch.feishuUserId !== undefined) {
    const trimmedFeishuUserId =
      typeof patch.feishuUserId === 'string' && patch.feishuUserId.trim().length > 0
        ? patch.feishuUserId.trim()
        : null;
    if (trimmedFeishuUserId === null) {
      if (updatedUser.attributes !== undefined) {
        const nextAttrs = { ...updatedUser.attributes };
        delete nextAttrs.feishuUserId;
        if (Object.keys(nextAttrs).length > 0) {
          updatedUser.attributes = nextAttrs;
        } else {
          delete updatedUser.attributes;
        }
      }
    } else {
      updatedUser.attributes = {
        ...updatedUser.attributes,
        feishuUserId: trimmedFeishuUserId,
      };
    }
  }
  return updatedUser;
}

export interface CreateSessionInput {
  readonly providerId: AuthProviderId;
  readonly clientType?: AuthClientType;
  readonly deviceCodeId?: string | null;
  readonly user: AuthUserIdentity;
  readonly ttlMs: number;
  readonly permHash?: string;
  readonly nowMs?: number;
}

export interface SessionStore {
  readonly currentSecurityEpoch: number;
  readonly policyRevision?: number;
  bumpSecurityEpoch(): number;
  setPolicyRevision?(revision: number): number;
  createSession(input: CreateSessionInput): PlatformSession;
  getSession(sessionId: string): PlatformSession | null;
  listActiveSessions?(): readonly PlatformSession[];
  extendSession(sessionId: string, expiresAtMs: number): boolean;
  revokeSession(sessionId: string, reason?: string): boolean;
  revokeUserSessions(userId: string): number;
  syncUserSessions(userId: string, patch: SyncUserSessionsPatch): number;
  setUpstreamTokens(sessionId: string, record: UpstreamTokenRecord): void;
  getUpstreamTokens(sessionId: string): UpstreamTokenRecord | null;
  compareAndSwapUpstreamTokens(
    sessionId: string,
    expectedVersion: number,
    nextRecord: UpstreamTokenRecord,
  ): boolean;
}

export function computeUserPermHash(user: AuthUserIdentity, policyRevision = 1): string {
  if (policyRevision === 1) {
    const legacyCanonical = JSON.stringify({
      userId: user.userId,
      departmentId: user.departmentId,
      ancestorDeptIds: [...user.ancestorDeptIds],
      roles: [...user.roles],
      permVersion: user.permVersion,
    });
    return createHash('sha256').update(legacyCanonical, 'utf8').digest('hex').slice(0, 16);
  }
  return computeCanonicalPermHash({
    userId: user.userId,
    departmentId: user.departmentId,
    ancestorDeptIds: user.ancestorDeptIds,
    roles: user.roles,
    permVersion: user.permVersion,
    policyRevision,
  });
}

export class InMemorySessionStore implements SessionStore {
  private securityEpochValue = 1;
  private policyRevisionValue = 1;
  private readonly sessions = new Map<string, PlatformSession>();
  // Kept strictly separate from PlatformSession so upstream secrets are never serialized.
  private readonly upstreamVault = new Map<string, UpstreamTokenRecord>();

  get currentSecurityEpoch(): number {
    return this.securityEpochValue;
  }

  get policyRevision(): number {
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
    for (const session of this.sessions.values()) {
      if (session.status === 'active') {
        session.permHash = computeUserPermHash(session.user, this.policyRevisionValue);
      }
    }
    return this.policyRevisionValue;
  }

  createSession(input: CreateSessionInput): PlatformSession {
    const nowMs = input.nowMs ?? Date.now();
    const sessionId = randomUUID();
    const session: PlatformSession = {
      sessionId,
      providerId: input.providerId,
      clientType: input.clientType ?? 'WEB',
      deviceCodeId: input.deviceCodeId ?? null,
      user: input.user,
      status: 'active',
      securityEpoch: this.securityEpochValue,
      permVersion: input.user.permVersion,
      permHash: input.permHash ?? computeUserPermHash(input.user, this.policyRevisionValue),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + input.ttlMs,
    };
    this.sessions.set(sessionId, session);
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
    session.expiresAtMs = Math.max(session.expiresAtMs, expiresAtMs);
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

  revokeSession(sessionId: string, _reason?: string): boolean {
    this.upstreamVault.delete(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }
    session.status = 'revoked';
    return true;
  }

  revokeUserSessions(userId: string): number {
    let count = 0;
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.user.userId === userId && session.status !== 'revoked') {
        session.status = 'revoked';
        this.upstreamVault.delete(sessionId);
        count += 1;
      }
    }
    return count;
  }

  syncUserSessions(userId: string, patch: SyncUserSessionsPatch): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.user.userId === userId && session.status === 'active') {
        const updatedUser = applySessionUserPatch(session.user, patch);
        session.user = updatedUser;
        session.permVersion = patch.permVersion;
        session.permHash = computeUserPermHash(updatedUser, this.policyRevisionValue);
        count += 1;
      }
    }
    return count;
  }

  setUpstreamTokens(sessionId: string, record: UpstreamTokenRecord): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.status !== 'active') {
      return;
    }
    this.upstreamVault.set(sessionId, { ...record });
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

    this.upstreamVault.set(sessionId, {
      accessToken: nextRecord.accessToken,
      refreshToken: nextRecord.refreshToken,
      expiresAtMs: nextRecord.expiresAtMs,
      tokenVersion: nextVersion,
    });
    return true;
  }
}
