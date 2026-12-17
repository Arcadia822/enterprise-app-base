import { randomBytes } from 'node:crypto';
import type { AuthProviderId, AuthUserIdentity } from '@local-bi/contracts';
import { computeUserPermHash, type PlatformSession } from './session-store.ts';

export const GUEST_USER_ID = 'guest:public';

const STATELESS_GUEST_SID_V2_PATTERN = /^guest_([1-9]\d*)_([1-9]\d*)_([0-9a-f]{16,64})$/;
const STATELESS_GUEST_SID_V1_PATTERN = /^guest_([1-9]\d*)_([0-9a-f]{16,64})$/;

export interface BuildStatelessGuestSessionInput {
  readonly sessionId: string;
  readonly expiresAtMs: number;
  readonly providerId: AuthProviderId;
  readonly securityEpoch: number;
  readonly isSynthetic: boolean;
  readonly permHash?: string;
  readonly policyRevision?: number;
  readonly createdAtMs?: number;
}

export function createGuestSessionId(expiresAtSec: number, securityEpoch = 1): string {
  if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= 0) {
    throw new Error('expiresAtSec must be a positive safe integer');
  }
  if (!Number.isSafeInteger(securityEpoch) || securityEpoch < 1) {
    throw new Error('securityEpoch must be a positive safe integer');
  }
  return `guest_${expiresAtSec}_${securityEpoch}_${randomBytes(16).toString('hex')}`;
}

export function parseStatelessGuestSessionId(
  sid: string,
): { readonly expiresAtSec: number; readonly securityEpoch: number } | null {
  if (typeof sid !== 'string') {
    return null;
  }
  const v2 = STATELESS_GUEST_SID_V2_PATTERN.exec(sid);
  if (v2) {
    const expiresAtSec = Number(v2[1]);
    const securityEpoch = Number(v2[2]);
    if (
      !Number.isSafeInteger(expiresAtSec) ||
      expiresAtSec <= 0 ||
      !Number.isSafeInteger(securityEpoch) ||
      securityEpoch < 1
    ) {
      return null;
    }
    return { expiresAtSec, securityEpoch };
  }
  const v1 = STATELESS_GUEST_SID_V1_PATTERN.exec(sid);
  if (v1) {
    const expiresAtSec = Number(v1[1]);
    if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= 0) {
      return null;
    }
    return { expiresAtSec, securityEpoch: 1 };
  }
  return null;
}

export function buildStatelessGuestSession(
  input: BuildStatelessGuestSessionInput,
): PlatformSession {
  const user: AuthUserIdentity = {
    userId: GUEST_USER_ID,
    displayName: '访客 / Guest',
    departmentId: 'dept_guest',
    departmentName: '只读访客',
    ancestorDeptIds: [],
    roles: ['platform_user'],
    activeSecurityEpoch: input.securityEpoch,
    permVersion: 1,
    isSynthetic: input.isSynthetic,
    isGuest: true,
  };
  const permHash = input.permHash ?? computeUserPermHash(user, input.policyRevision ?? 1);
  return {
    sessionId: input.sessionId,
    providerId: input.providerId,
    clientType: 'WEB',
    deviceCodeId: null,
    user,
    status: 'active',
    securityEpoch: input.securityEpoch,
    permVersion: 1,
    permHash,
    createdAtMs: input.createdAtMs ?? Date.now(),
    expiresAtMs: input.expiresAtMs,
  };
}

export function isGuestSession(session: PlatformSession | null | undefined): boolean {
  return Boolean(session?.user?.isGuest === true || session?.user?.userId === GUEST_USER_ID);
}
