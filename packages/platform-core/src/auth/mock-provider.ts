import { randomBytes } from 'node:crypto';
import type {
  AuthUserIdentity,
  AuthorizeUrlParams,
  MockPersonaSummary,
  OrgChangeEvent,
  OrgDepartmentDelta,
  OrgDepartmentNode,
  OrgSyncEventBatch,
  OrgSyncEventType,
  OrgUserAttributes,
  OrgUserDelta,
  OrgUserNode,
  PlatformRole,
} from '@local-bi/contracts';
import { deriveCodeChallengeS256 } from './oauth-state.ts';
import type { AuthExchangeResult, ServerIdentityOrgProvider } from './provider-types.ts';

interface MockPersonaRecord {
  readonly summary: MockPersonaSummary;
  readonly identity: AuthUserIdentity;
}

interface PendingMockAuthCode {
  readonly personaId: string;
  readonly codeChallenge: string;
  readonly redirectUri: string;
  readonly expiresAtMs: number;
}

const DEFAULT_PERSONA_ID = 'synth-analyst';
const MOCK_AUTH_CODE_TTL_MS = 300_000;

const SYNTHETIC_PERSONAS: readonly MockPersonaRecord[] = [
  {
    summary: {
      personaId: 'synth-analyst',
      userId: 'usr_synth_analyst',
      displayName: 'Alex Chen',
      avatarUrl: '/avatars/synth-analyst.svg',
      departmentId: 'dept_analytics',
      roles: ['platform_user'],
      isSynthetic: true,
      allowDetailDrilldown: true,
      scopeSummary: 'department_scoped',
    },
    identity: {
      userId: 'usr_synth_analyst',
      displayName: 'Alex Chen',
      email: 'alex.chen@synthetic.local',
      avatarUrl: '/avatars/synth-analyst.svg',
      departmentId: 'dept_analytics',
      departmentName: 'Analytics Department',
      ancestorDeptIds: ['dept_root', 'dept_analytics'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: true,
      externalProvider: 'mock',
      externalSubjectId: 'synth-analyst',
      externalIdentities: { mock: 'synth-analyst' },
    },
  },
  {
    summary: {
      personaId: 'synth-admin',
      userId: 'usr_synth_admin',
      displayName: 'Morgan Lee',
      avatarUrl: '/avatars/synth-admin.svg',
      departmentId: 'dept_platform',
      roles: ['platform_admin'],
      isSynthetic: true,
      allowDetailDrilldown: true,
      scopeSummary: 'full_access',
    },
    identity: {
      userId: 'usr_synth_admin',
      displayName: 'Morgan Lee',
      email: 'morgan.lee@synthetic.local',
      avatarUrl: '/avatars/synth-admin.svg',
      departmentId: 'dept_platform',
      departmentName: 'Platform Department',
      ancestorDeptIds: ['dept_root', 'dept_platform'],
      roles: ['platform_admin'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: true,
      externalProvider: 'mock',
      externalSubjectId: 'synth-admin',
      externalIdentities: { mock: 'synth-admin' },
    },
  },
  {
    summary: {
      personaId: 'synth-viewer',
      userId: 'usr_synth_viewer',
      displayName: 'Taylor Wu',
      avatarUrl: '/avatars/synth-viewer.svg',
      departmentId: 'dept_operations',
      roles: ['platform_user'],
      isSynthetic: true,
      allowDetailDrilldown: false,
      scopeSummary: 'summary_only',
    },
    identity: {
      userId: 'usr_synth_viewer',
      displayName: 'Taylor Wu',
      email: 'taylor.wu@synthetic.local',
      avatarUrl: '/avatars/synth-viewer.svg',
      departmentId: 'dept_operations',
      departmentName: 'Operations Department',
      ancestorDeptIds: ['dept_root', 'dept_operations'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: true,
      externalProvider: 'mock',
      externalSubjectId: 'synth-viewer',
      externalIdentities: { mock: 'synth-viewer' },
    },
  },
];

export const DEFAULT_MOCK_PERSONA_USER_IDS: readonly string[] = SYNTHETIC_PERSONAS.map(
  (entry) => entry.summary.userId,
);

const SYNTHETIC_DEPARTMENTS: readonly OrgDepartmentNode[] = [
  {
    deptId: 'dept_root',
    parentDeptId: null,
    name: 'Organization Root',
    ancestorDeptIds: ['dept_root'],
    externalId: 'mock_dept_root',
  },
  {
    deptId: 'dept_analytics',
    parentDeptId: 'dept_root',
    name: 'Analytics Department',
    ancestorDeptIds: ['dept_root', 'dept_analytics'],
    externalId: 'mock_dept_analytics',
  },
  {
    deptId: 'dept_platform',
    parentDeptId: 'dept_root',
    name: 'Platform Department',
    ancestorDeptIds: ['dept_root', 'dept_platform'],
    externalId: 'mock_dept_platform',
  },
  {
    deptId: 'dept_operations',
    parentDeptId: 'dept_root',
    name: 'Operations Department',
    ancestorDeptIds: ['dept_root', 'dept_operations'],
    externalId: 'mock_dept_operations',
  },
];

const DEFAULT_SYNTHETIC_USERS: readonly OrgUserNode[] = SYNTHETIC_PERSONAS.map(
  ({ summary, identity }) => ({
    userId: identity.userId,
    displayName: identity.displayName,
    primaryDeptId: identity.departmentId,
    status: 'active',
    externalProvider: 'mock',
    externalSubjectId: identity.externalSubjectId ?? identity.userId,
    ...(identity.externalIdentities ? { externalIdentities: { ...identity.externalIdentities } } : {}),
    attributes: {
      deptIds: [identity.departmentId],
      roles: [...identity.roles],
      isSynthetic: true,
      ...(summary.allowDetailDrilldown !== undefined
        ? { allowDetailDrilldown: summary.allowDetailDrilldown }
        : {}),
      ...(identity.email ? { email: identity.email } : {}),
      ...(identity.avatarUrl ? { avatarUrl: identity.avatarUrl } : {}),
    },
  }),
);

const VALID_ORG_SYNC_EVENT_TYPES = new Set<OrgSyncEventType>([
  'department.created',
  'department.updated',
  'department.deleted',
  'user.created',
  'user.updated',
  'user.deleted',
]);

const DEFAULT_MOCK_EVENT_PAGE_SIZE = 50;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneDepartmentNode(dept: OrgDepartmentNode): OrgDepartmentNode {
  const departmentId = nonEmptyString(dept.departmentId);
  return {
    deptId: dept.deptId,
    parentDeptId: dept.parentDeptId,
    name: dept.name,
    ancestorDeptIds: [...dept.ancestorDeptIds],
    ...(dept.externalId !== undefined ? { externalId: dept.externalId } : {}),
    ...(departmentId !== undefined ? { departmentId } : {}),
    ...(dept.isDeleted !== undefined ? { isDeleted: dept.isDeleted } : {}),
  };
}

function cloneUserNode(user: OrgUserNode): OrgUserNode {
  const rawAttrs = isPlainRecord(user.attributes) ? { ...user.attributes } : {};
  if (Array.isArray(rawAttrs.deptIds)) {
    rawAttrs.deptIds = [...rawAttrs.deptIds];
  }
  if (Array.isArray(rawAttrs.ancestorDeptIds)) {
    rawAttrs.ancestorDeptIds = [...rawAttrs.ancestorDeptIds];
  }
  if (Array.isArray(rawAttrs.roles)) {
    rawAttrs.roles = [...rawAttrs.roles];
  }
  rawAttrs.isSynthetic = true;

  return {
    userId: user.userId,
    displayName: user.displayName,
    primaryDeptId: user.primaryDeptId,
    status: user.status,
    externalProvider: user.externalProvider,
    externalSubjectId: user.externalSubjectId,
    ...(user.externalIdentities ? { externalIdentities: { ...user.externalIdentities } } : {}),
    attributes: rawAttrs,
  };
}

function cloneOrgChangeEvent(event: OrgChangeEvent): OrgChangeEvent {
  return {
    ...event,
    ...(event.department
      ? {
          department: {
            ...event.department,
            ...(event.department.leaderExternalIds
              ? { leaderExternalIds: [...event.department.leaderExternalIds] }
              : {}),
          },
        }
      : {}),
    ...(event.user
      ? {
          user: {
            ...event.user,
            deptIds: [...event.user.deptIds],
            ...(event.user.roles ? { roles: [...event.user.roles] } : {}),
            ...(event.user.attributes
              ? {
                  attributes: {
                    ...event.user.attributes,
                    ...(Array.isArray(event.user.attributes.deptIds)
                      ? { deptIds: [...event.user.attributes.deptIds] }
                      : {}),
                    ...(Array.isArray(event.user.attributes.ancestorDeptIds)
                      ? { ancestorDeptIds: [...event.user.attributes.ancestorDeptIds] }
                      : {}),
                    ...(Array.isArray(event.user.attributes.roles)
                      ? { roles: [...event.user.attributes.roles] }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}

function computeVerifiedAcyclicAncestors(
  deptId: string,
  byId: ReadonlyMap<string, OrgDepartmentNode>,
): readonly string[] {
  const visited = new Set<string>([deptId]);
  const reversedChain: string[] = [deptId];
  let curr = byId.get(deptId)?.parentDeptId ?? null;

  while (curr !== null) {
    if (visited.has(curr)) {
      break;
    }
    const parent = byId.get(curr);
    if (!parent) {
      break;
    }
    visited.add(curr);
    reversedChain.push(curr);
    curr = parent.parentDeptId;
  }

  return reversedChain.reverse();
}

export interface MockProviderOptions {
  readonly eventPageSize?: number;
  readonly initialDepartments?: readonly OrgDepartmentNode[];
  readonly initialUsers?: readonly OrgUserNode[];
  readonly initialEvents?: readonly OrgChangeEvent[];
}

export interface MockIdentityProvider extends ServerIdentityOrgProvider {
  resolvePersonaIdentity(personaId: string): AuthUserIdentity | null;
  setSyntheticDepartments(departments: readonly OrgDepartmentNode[]): void;
  setSyntheticUsers(users: readonly OrgUserNode[]): void;
  enqueueSyntheticEvents(...events: readonly OrgChangeEvent[]): void;
}

export function createMockIdentityProvider(
  options: MockProviderOptions = {},
): MockIdentityProvider {
  const eventPageSize = options.eventPageSize ?? DEFAULT_MOCK_EVENT_PAGE_SIZE;
  if (!Number.isInteger(eventPageSize) || eventPageSize <= 0) {
    throw new Error('MockProviderOptions.eventPageSize must be a positive integer');
  }

  const personaById = new Map<string, MockPersonaRecord>(
    SYNTHETIC_PERSONAS.map((entry) => [entry.summary.personaId, entry]),
  );
  const pendingCodes = new Map<string, PendingMockAuthCode>();
  let syntheticDepartments: OrgDepartmentNode[] = (
    options.initialDepartments ?? SYNTHETIC_DEPARTMENTS
  ).map(cloneDepartmentNode);
  let syntheticUsers: OrgUserNode[] = (options.initialUsers ?? DEFAULT_SYNTHETIC_USERS).map(
    cloneUserNode,
  );
  const queuedEvents: OrgChangeEvent[] = (options.initialEvents ?? []).map(cloneOrgChangeEvent);

  function listSyntheticPersonas(): readonly MockPersonaSummary[] {
    return SYNTHETIC_PERSONAS.map((entry) => entry.summary);
  }

  function resolvePersonaIdentity(personaId: string): AuthUserIdentity | null {
    const entry = personaById.get(personaId);
    return entry ? entry.identity : null;
  }

  function buildAuthorizeUrl(params: AuthorizeUrlParams): string {
    const personaId = params.personaId?.trim() || DEFAULT_PERSONA_ID;
    if (!personaById.has(personaId)) {
      throw new Error(`Unknown synthetic persona: ${personaId}`);
    }

    const nowMs = Date.now();
    for (const [key, item] of pendingCodes.entries()) {
      if (item.expiresAtMs <= nowMs) {
        pendingCodes.delete(key);
      }
    }

    const code = `mock_${randomBytes(24).toString('base64url')}`;
    pendingCodes.set(code, {
      personaId,
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      expiresAtMs: nowMs + MOCK_AUTH_CODE_TTL_MS,
    });

    const url = new URL(params.redirectUri);
    url.searchParams.set('code', code);
    url.searchParams.set('state', params.state);
    return url.toString();
  }

  async function exchangeAuthCode(
    code: string,
    redirectUri?: string,
    codeVerifier?: string,
  ): Promise<AuthUserIdentity> {
    const entry = pendingCodes.get(code);
    pendingCodes.delete(code);

    if (!entry || entry.expiresAtMs <= Date.now()) {
      throw new Error('Invalid or expired mock authorization code');
    }
    if (!redirectUri || entry.redirectUri !== redirectUri) {
      throw new Error('Mock authorization redirectUri mismatch');
    }
    if (entry.codeChallenge) {
      if (!codeVerifier || deriveCodeChallengeS256(codeVerifier) !== entry.codeChallenge) {
        throw new Error('PKCE code_verifier mismatch');
      }
    }

    const identity = resolvePersonaIdentity(entry.personaId);
    if (!identity) {
      throw new Error('Mock persona not found');
    }
    return identity;
  }

  async function exchangeAuthCodeForSession(
    code: string,
    redirectUri?: string,
    codeVerifier?: string,
  ): Promise<AuthExchangeResult> {
    const user = await exchangeAuthCode(code, redirectUri, codeVerifier);
    return { user };
  }

  function setSyntheticDepartments(departments: readonly OrgDepartmentNode[]): void {
    syntheticDepartments = departments.map(cloneDepartmentNode);
  }

  function setSyntheticUsers(users: readonly OrgUserNode[]): void {
    syntheticUsers = users.map(cloneUserNode);
  }

  function enqueueSyntheticEvents(...events: readonly OrgChangeEvent[]): void {
    for (const event of events) {
      queuedEvents.push(cloneOrgChangeEvent(event));
    }
  }

  async function syncDepartments(): Promise<readonly OrgDepartmentNode[]> {
    const byId = new Map<string, OrgDepartmentNode>();
    for (const dept of syntheticDepartments) {
      byId.set(dept.deptId, dept);
    }
    return syntheticDepartments.map((dept) => ({
      ...cloneDepartmentNode(dept),
      ancestorDeptIds: computeVerifiedAcyclicAncestors(dept.deptId, byId),
    }));
  }

  async function syncUsers(): Promise<readonly OrgUserNode[]> {
    return syntheticUsers.map(cloneUserNode);
  }

  async function pullOrgEvents(cursor?: string): Promise<OrgSyncEventBatch> {
    let offset = 0;
    if (cursor !== undefined && cursor !== '') {
      if (!/^\d+$/.test(cursor.trim())) {
        throw new Error(`Invalid mock org sync cursor: ${cursor}`);
      }
      offset = Number.parseInt(cursor.trim(), 10);
    }

    const start = Math.min(offset, queuedEvents.length);
    const slice = queuedEvents.slice(start, start + eventPageSize).map(cloneOrgChangeEvent);
    const nextOffset = start + slice.length;
    const hasMore = nextOffset < queuedEvents.length;

    return {
      events: slice,
      nextCursor: String(nextOffset),
      hasMore,
    };
  }

  function normalizeOrgEvent(rawEvent: unknown): OrgChangeEvent {
    if (!isPlainRecord(rawEvent)) {
      throw new Error('Malformed mock org event: expected object envelope');
    }

    const eventId = nonEmptyString(rawEvent.eventId);
    if (!eventId) {
      throw new Error('Malformed mock org event: missing eventId');
    }

    const rawType = nonEmptyString(rawEvent.eventType) as OrgSyncEventType | undefined;
    if (!rawType || !VALID_ORG_SYNC_EVENT_TYPES.has(rawType)) {
      throw new Error(`Unsupported mock org event type: ${String(rawEvent.eventType ?? '')}`);
    }

    const eventTs = rawEvent.eventTs;
    if (typeof eventTs !== 'number' || !Number.isFinite(eventTs) || eventTs < 0) {
      throw new Error('Malformed mock org event: invalid eventTs');
    }

    const cursor = nonEmptyString(rawEvent.cursor);
    const version =
      typeof rawEvent.version === 'number' && Number.isFinite(rawEvent.version)
        ? rawEvent.version
        : undefined;

    if (
      rawType === 'department.created' ||
      rawType === 'department.updated' ||
      rawType === 'department.deleted'
    ) {
      const dept = rawEvent.department;
      if (!isPlainRecord(dept)) {
        throw new Error('Malformed mock department event: missing department payload');
      }

      const deptId = nonEmptyString(dept.deptId);
      if (!deptId) {
        throw new Error('Malformed mock department event: missing deptId');
      }

      let parentDeptId: string | null;
      if (dept.parentDeptId === null) {
        parentDeptId = null;
      } else if (dept.parentDeptId === undefined) {
        parentDeptId = deptId === 'dept_root' ? null : 'dept_root';
      } else if (typeof dept.parentDeptId === 'string') {
        parentDeptId = nonEmptyString(dept.parentDeptId) ?? (deptId === 'dept_root' ? null : 'dept_root');
      } else {
        throw new Error('Malformed mock department event: invalid parentDeptId');
      }

      const name =
        nonEmptyString(dept.name) ?? (rawType === 'department.deleted' ? deptId : undefined);
      if (!name) {
        throw new Error('Malformed mock department event: missing name');
      }

      const externalId = nonEmptyString(dept.externalId) ?? deptId;
      const isDeleted =
        typeof dept.isDeleted === 'boolean' ? dept.isDeleted : rawType === 'department.deleted';
      const parentExternalId =
        dept.parentExternalId === null
          ? null
          : nonEmptyString(dept.parentExternalId);
      const leaderExternalIds = Array.isArray(dept.leaderExternalIds)
        ? dept.leaderExternalIds
            .map((id) => nonEmptyString(id))
            .filter((id): id is string => id !== undefined)
        : undefined;

      const department: OrgDepartmentDelta = {
        deptId,
        externalId,
        parentDeptId,
        ...(parentExternalId !== undefined ? { parentExternalId } : {}),
        name,
        isDeleted,
        ...(leaderExternalIds ? { leaderExternalIds } : {}),
      };

      return {
        eventId,
        eventType: rawType,
        eventTs,
        providerId: 'mock',
        ...(cursor !== undefined ? { cursor } : {}),
        ...(version !== undefined ? { version } : {}),
        isSynthetic: true,
        department,
      };
    }

    const user = rawEvent.user;
    if (!isPlainRecord(user)) {
      throw new Error('Malformed mock user event: missing user payload');
    }

    const externalSubjectId =
      nonEmptyString(user.externalSubjectId) ?? nonEmptyString(user.userId);
    if (!externalSubjectId) {
      throw new Error('Malformed mock user event: missing externalSubjectId');
    }

    const userId = nonEmptyString(user.userId) ?? externalSubjectId;
    const displayName = nonEmptyString(user.displayName) ?? externalSubjectId;

    const parsedDeptIds: string[] = [];
    if (Array.isArray(user.deptIds)) {
      const seen = new Set<string>();
      for (const rawId of user.deptIds) {
        const trimmed = nonEmptyString(rawId);
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          parsedDeptIds.push(trimmed);
        }
      }
    }

    const primaryDeptId = nonEmptyString(user.primaryDeptId) ?? parsedDeptIds[0] ?? 'dept_root';
    const deptIds = parsedDeptIds.length > 0 ? parsedDeptIds : [primaryDeptId];
    const primaryDeptExternalId = nonEmptyString(user.primaryDeptExternalId);

    let status: 'active' | 'inactive';
    if (rawType === 'user.deleted') {
      status = 'inactive';
    } else if (user.status === undefined) {
      status = 'active';
    } else if (user.status === 'active' || user.status === 'inactive') {
      status = user.status;
    } else {
      throw new Error('Malformed mock user event: invalid status');
    }

    const roles: readonly PlatformRole[] | undefined = Array.isArray(user.roles)
      ? user.roles.filter(
          (role): role is PlatformRole =>
            role === 'platform_admin' || role === 'platform_user',
        )
      : undefined;

    const rawAttrs = isPlainRecord(user.attributes) ? user.attributes : {};
    const attributes: OrgUserAttributes = {
      ...rawAttrs,
      deptIds: [...deptIds],
      ...(roles ? { roles: [...roles] } : {}),
      isSynthetic: true,
    };

    const userDelta: OrgUserDelta = {
      userId,
      externalSubjectId,
      displayName,
      primaryDeptId,
      ...(primaryDeptExternalId !== undefined ? { primaryDeptExternalId } : {}),
      deptIds,
      status,
      ...(roles ? { roles } : {}),
      attributes,
    };

    return {
      eventId,
      eventType: rawType,
      eventTs,
      providerId: 'mock',
      ...(cursor !== undefined ? { cursor } : {}),
      ...(version !== undefined ? { version } : {}),
      isSynthetic: true,
      user: userDelta,
    };
  }

  async function verifyUserActive(externalSubjectId: string): Promise<boolean> {
    const trimmed = nonEmptyString(externalSubjectId);
    if (!trimmed) {
      return false;
    }
    const found = syntheticUsers.find(
      (user) => user.externalSubjectId === trimmed || user.userId === trimmed,
    );
    return found ? found.status === 'active' : false;
  }

  return {
    providerId: 'mock',
    supportsSso: true,
    supportsOrgSync: true,
    listSyntheticPersonas,
    resolvePersonaIdentity,
    buildAuthorizeUrl,
    exchangeAuthCode,
    exchangeAuthCodeForSession,
    setSyntheticDepartments,
    setSyntheticUsers,
    enqueueSyntheticEvents,
    syncDepartments,
    syncUsers,
    pullOrgEvents,
    normalizeOrgEvent,
    verifyUserActive,
  };
}
