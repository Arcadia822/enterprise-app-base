import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type AuthJwtClaims,
  type AuthorizationPdp,
  type AuthProviderId,
  type AuthSessionView,
  type AuthUserIdentity,
  type CerbosPrincipal,
  type DomainPermissionsCatalog,
  type EffectivePermissionsResponse,
  type PermissionsPolicyConfig,
  type PlatformRequestAuthMethod,
  type SecurityEpochState,
  type StatusViewerRole,
} from '@local-bi/contracts';
import type { AuthRuntimeConfig } from '../../../auth/config.ts';
import {
  parseCookieHeader,
  verifySessionCookieValue,
} from '../../../auth/cookies.ts';
import {
  GUEST_USER_ID,
  isGuestSession,
} from '../../../auth/guest-session.ts';
import { verifyAccessJwt } from '../../../auth/jwt.ts';
import {
  authenticateRequest,
  verifySameOriginPost,
  type AuthenticateRequestResult,
  type SameOriginCheckResult,
  type VerifySameOriginOptions,
} from '../../../auth/middleware.ts';
import {
  buildUserIdAliases,
  normalizePermissionsPolicyConfig,
  resolveEffectivePermissions,
  resolveUserAliasEquivalenceGroup,
  resolveUserAllowlistDeptTokens,
  type PermissionsOrgLookup,
} from '../../../auth/permissions-resolver.ts';
import {
  computeUserPermHash,
  type PlatformSession,
  type SessionStore,
} from '../../../auth/session-store.ts';
import { CerbosUnavailableError } from '../../../cerbos/index.ts';
import type {
  ControlPlaneAuditLogger,
  ControlPlaneSessionStoreBridge,
  ControlPlaneStore,
  PersistedSessionRecord,
} from '../../../control-plane/index.ts';
import {
  sendAuthFailure,
  sendError,
  toSessionView,
} from '../../http-helpers.ts';
import type { ApiDomainExtensionWithBackendSpi } from '../../types.ts';
import type { OrgDirectoryRuntime } from '../types.ts';

/**
 * Injected L3 permissions dependency port for L4 request authentication.
 * Keeps `server/runtime/auth/**` 100% decoupled from `server/runtime/permissions/**`
 * so concurrent layers build independently with zero circular imports.
 */
export interface AuthPermissionsPort {
  readonly hasCustomDefaultPermissionsHook: boolean;
  getPermissionsCatalog(): DomainPermissionsCatalog;
  createRuntimeDefaultPermissionsConfig(
    catalog: DomainPermissionsCatalog | undefined,
  ): PermissionsPolicyConfig;
  loadEffectivePermissionsConfig(): Promise<{
    readonly saved: PermissionsPolicyConfig | null;
    readonly config: PermissionsPolicyConfig;
  }>;
  isIdentityConfiguredAdmin(
    identity: AuthUserIdentity,
    orgLookup?: PermissionsOrgLookup,
  ): boolean;
  checkUserIsConfiguredAdmin(identity: AuthUserIdentity): boolean;
  checkLoginAllowedForUser(
    identity: AuthUserIdentity,
    config: PermissionsPolicyConfig | null,
  ): boolean;
  hasAssignedPlatformAdminRoleForIdentity(
    identity: AuthUserIdentity,
    orgLookup?: PermissionsOrgLookup,
    hasPersistedConfig?: boolean,
  ): Promise<boolean>;
  resolveIdentityWithRbacAdmin(identity: AuthUserIdentity): Promise<{
    readonly identity: AuthUserIdentity;
    readonly isAdmin: boolean;
    readonly isAssignedAdmin: boolean;
  }>;
  buildEffectivePrincipal(
    session: PlatformSession,
    options?: {
      readonly activeDrilldownDataSourceKey?: string;
      readonly preloadedPermissionsConfig?: PermissionsPolicyConfig;
      readonly policyRevision?: number;
    },
  ): Promise<
    | { readonly allowed: true; readonly principal: CerbosPrincipal }
    | { readonly allowed: false }
  >;
}

export type AuthOrgDirectoryPort = Pick<
  OrgDirectoryRuntime,
  'orgStore' | 'orgSyncService' | 'extractOrgUserIdentityInfo' | 'findOrgUserByIdentityTokens'
>;

export type AuthPdpPort = Pick<AuthorizationPdp, 'mode' | 'checkResources'>;

export interface VerifiedWebCredentials {
  readonly sessionId: string;
  readonly cookieSid: string | null;
  readonly jwtClaims?: AuthJwtClaims;
}

export interface AuthenticatedControlPlaneResult {
  readonly auth: AuthenticateRequestResult;
  readonly epochState: SecurityEpochState;
}

export interface AuthenticatedRequestContext {
  readonly session: PlatformSession;
  readonly epochState: SecurityEpochState;
  readonly authMethod: PlatformRequestAuthMethod;
}

export interface AuthenticatedDomainRouteContext {
  readonly session: PlatformSession;
  readonly sessionView: AuthSessionView;
  readonly authMethod: PlatformRequestAuthMethod;
  readonly isAdmin: boolean;
  readonly effectivePermissions: EffectivePermissionsResponse;
  readonly principal?: CerbosPrincipal;
  readonly externalActionAllowMap?: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface CreateRequestAuthContext {
  readonly domainExtension: ApiDomainExtensionWithBackendSpi;
  readonly authConfig: AuthRuntimeConfig;
  readonly activeProviderId: AuthProviderId;
  readonly sessionCookieName: string;
  readonly nowMs: () => number;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly auditLogger: ControlPlaneAuditLogger;
  readonly sessionStore: SessionStore;
  readonly sessionBridge: ControlPlaneSessionStoreBridge | null;
  readonly orgDirectory: AuthOrgDirectoryPort;
  readonly permissions: AuthPermissionsPort;
  readonly pdp: AuthPdpPort;
  readonly ensureHydrated: () => Promise<void>;
  readonly syncControlPlaneEpoch: () => Promise<SecurityEpochState>;
  readonly buildClearSessionCookie: () => string;
  readonly buildClearOauthTxCookie: () => string;
}

export interface RequestAuthRuntime {
  verifyCsrfSameOrigin(
    req: IncomingMessage,
    options?: VerifySameOriginOptions,
  ): SameOriginCheckResult;
  authenticate(req: IncomingMessage): AuthenticateRequestResult;
  toPlatformSessionFromPersisted(record: PersistedSessionRecord): PlatformSession;
  extractVerifiedWebCredentials(
    req: IncomingMessage,
    nowSec: number,
  ): VerifiedWebCredentials | null;
  authenticateWithControlPlane(req: IncomingMessage): Promise<AuthenticatedControlPlaneResult>;
  enforceLoginAllowlistForSession(
    res: ServerResponse,
    session: PlatformSession,
    extraHeaders?: Record<string, string | string[]>,
  ): Promise<boolean>;
  requireAuth(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<AuthenticatedRequestContext | null>;
  resolveOptionalViewerRole(req: IncomingMessage): Promise<StatusViewerRole>;
  requireAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    resourceKind?: string,
  ): Promise<AuthenticatedRequestContext | null>;
  authenticateDomainRoute(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<AuthenticatedDomainRouteContext | null>;
}

export function toPlatformSessionFromPersisted(record: PersistedSessionRecord): PlatformSession {
  return {
    sessionId: record.sessionId,
    providerId: record.providerId,
    clientType: record.clientType ?? 'WEB',
    deviceCodeId: record.deviceCodeId ?? null,
    user: {
      ...record.user,
      ancestorDeptIds: [...record.user.ancestorDeptIds],
      roles: [...record.user.roles],
      ...(record.user.attributes !== undefined
        ? { attributes: { ...record.user.attributes } }
        : {}),
    },
    status: record.status,
    securityEpoch: record.securityEpoch,
    permVersion: record.permVersion,
    permHash: record.permHash,
    createdAtMs: record.createdAtMs,
    expiresAtMs: record.expiresAtMs,
  };
}

function safePathname(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost').pathname;
  } catch {
    return (rawUrl ?? '/').split('?')[0] || '/';
  }
}

/**
 * L4b Request Authentication & Security-Epoch Enforcement module.
 * Enforces signed cookie + JWT verification, multi-replica persisted session hydration,
 * security-epoch & kill-switch checks, CSRF same-origin validation, login allowlist
 * enforcement, platform-admin guards, and domain-route authz bridging.
 */
export function createRequestAuthRuntime(ctx: CreateRequestAuthContext): RequestAuthRuntime {
  const {
    domainExtension,
    authConfig,
    activeProviderId,
    sessionCookieName,
    nowMs,
    controlPlaneStore,
    auditLogger,
    sessionStore,
    sessionBridge,
    orgDirectory,
    permissions,
    pdp,
    ensureHydrated,
    syncControlPlaneEpoch,
    buildClearSessionCookie,
    buildClearOauthTxCookie,
  } = ctx;

  const {
    orgStore,
    orgSyncService,
    extractOrgUserIdentityInfo,
    findOrgUserByIdentityTokens,
  } = orgDirectory;

  function verifyCsrfSameOrigin(
    req: IncomingMessage,
    options?: VerifySameOriginOptions,
  ): SameOriginCheckResult {
    return verifySameOriginPost(req, authConfig.allowedOrigins, {
      cookieSecure: authConfig.cookieSecure,
      ...options,
    });
  }

  function authenticate(req: IncomingMessage): AuthenticateRequestResult {
    return authenticateRequest(req, {
      sessionStore,
      sessionSecret: authConfig.sessionSecret,
      cookieSecure: authConfig.cookieSecure,
      nowMs: nowMs(),
    });
  }

  function extractVerifiedWebCredentials(
    req: IncomingMessage,
    nowSec: number,
  ): VerifiedWebCredentials | null {
    const cookieHeader = req.headers.cookie;
    const rawCookieHeader = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
    const cookies = parseCookieHeader(rawCookieHeader);
    const rawCookie = cookies[sessionCookieName];
    const cookiePresent = rawCookie !== undefined && rawCookie.length > 0;
    const cookieSid = cookiePresent
      ? verifySessionCookieValue(rawCookie, authConfig.sessionSecret)
      : null;
    if (cookiePresent && !cookieSid) {
      return null;
    }

    let jwtClaims: AuthJwtClaims | undefined;
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
      if (!match?.[1]) {
        return null;
      }
      const verified = verifyAccessJwt(match[1], authConfig.sessionSecret, nowSec);
      if (!verified.ok) {
        return null;
      }
      jwtClaims = verified.claims;
    }

    if (!cookieSid && !jwtClaims) {
      return null;
    }
    if (cookieSid && jwtClaims && cookieSid !== jwtClaims.sid) {
      return null;
    }
    return {
      sessionId: cookieSid ?? jwtClaims!.sid,
      cookieSid,
      jwtClaims,
    };
  }

  async function finalizeAuthenticatedWebRequest(
    rawAuth: Extract<AuthenticateRequestResult, { readonly ok: true }>,
    epochState: SecurityEpochState,
  ): Promise<AuthenticatedControlPlaneResult> {
    const isGuest = isGuestSession(rawAuth.session);
    const effOrg = isGuest
      ? { allowed: true as const, identity: rawAuth.session.user }
      : orgSyncService.resolveEffectiveIdentity(rawAuth.session.user);
    if (!isGuest && !effOrg.allowed) {
      sessionStore.revokeUserSessions(rawAuth.session.user.userId);
      await controlPlaneStore.revokeUserSessions(
        rawAuth.session.user.userId,
        'ORG_USER_INACTIVE',
      );
      await sessionBridge?.flush();
      return {
        epochState,
        auth: {
          ok: false,
          statusCode: 403,
          code: 'SESSION_REVOKED',
          message: 'User account is inactive in organization directory',
          action: 'PURGE_LOCAL_CACHE',
          session: rawAuth.session,
        },
      };
    }
    const liveIdentity = effOrg.identity;
    const rbacResolved = isGuest
      ? { identity: rawAuth.session.user, isAdmin: false, isAssignedAdmin: false }
      : await permissions.resolveIdentityWithRbacAdmin(liveIdentity);
    const rbacRoleChanged =
      rbacResolved.isAdmin !== rawAuth.session.user.roles.includes('platform_admin');
    const permHashUser = rbacResolved.isAdmin ? rbacResolved.identity : liveIdentity;
    const permHash = isGuest
      ? rawAuth.session.permHash
      : rbacRoleChanged
        ? computeUserPermHash(permHashUser, epochState.policyRevision)
        : sessionStore.policyRevision === epochState.policyRevision
          ? rawAuth.session.permHash
          : computeUserPermHash(permHashUser, epochState.policyRevision);
    const auth: Extract<AuthenticateRequestResult, { readonly ok: true }> = {
      ...rawAuth,
      session: {
        ...rawAuth.session,
        user: {
          ...rawAuth.session.user,
          ancestorDeptIds: [...rawAuth.session.user.ancestorDeptIds],
          roles: [...rawAuth.session.user.roles],
        },
        permHash,
      },
    };
    if (epochState.killSwitchActive && !rbacResolved.isAdmin) {
      return {
        epochState,
        auth: {
          ok: false,
          statusCode: 403,
          code: 'KILL_SWITCH_ACTIVE',
          message: 'Emergency kill-switch is active',
          action: 'PURGE_LOCAL_CACHE',
          epochMismatch: true,
          session: auth.session,
        },
      };
    }
    return { auth, epochState };
  }

  async function authenticateWithControlPlane(
    req: IncomingMessage,
  ): Promise<AuthenticatedControlPlaneResult> {
    let epochState = await syncControlPlaneEpoch();
    const rawAuth = authenticate(req);
    if (rawAuth.ok) {
      return finalizeAuthenticatedWebRequest(rawAuth, epochState);
    }

    const auth: AuthenticateRequestResult = rawAuth;
    if (!auth.ok && auth.statusCode === 403 && auth.code === 'SESSION_REVOKED' && epochState.killSwitchActive) {
      let isRbacOrConfiguredAdmin = false;
      if (auth.session?.user && !isGuestSession(auth.session)) {
        const effOrg = orgSyncService.resolveEffectiveIdentity(auth.session.user);
        if (effOrg.allowed) {
          const resolvedAdmin = await permissions.resolveIdentityWithRbacAdmin(effOrg.identity);
          isRbacOrConfiguredAdmin = resolvedAdmin.isAdmin;
        }
      }
      if (!isRbacOrConfiguredAdmin) {
        return {
          epochState,
          auth: {
            ...auth,
            code: 'KILL_SWITCH_ACTIVE',
            message: 'Emergency kill-switch is active',
            action: 'PURGE_LOCAL_CACHE',
          },
        };
      }
      return { auth, epochState };
    }

    if (!auth.ok && auth.statusCode === 401) {
      const creds = extractVerifiedWebCredentials(req, Math.floor(nowMs() / 1000));
      if (creds) {
        const revBefore = sessionBridge?.hydratedSessionRevision ?? 0;
        let persisted = await controlPlaneStore.getSession(creds.sessionId);
        if (
          persisted?.clientType === 'MCP' ||
          persisted?.user.isGuest === true ||
          persisted?.user.userId === GUEST_USER_ID
        ) {
          return { auth, epochState };
        }
        const persistedRevoked = persisted?.status === 'revoked';
        const persistedStale =
          persisted !== null && persisted.securityEpoch < epochState.globalEpoch;
        const jwtStale =
          creds.jwtClaims !== undefined && creds.jwtClaims.ep !== epochState.globalEpoch;

        if (persistedRevoked || persistedStale || jwtStale) {
          const epochMismatch = persistedStale || jwtStale;
          let isRbacOrConfiguredAdmin = false;
          if (epochState.killSwitchActive && persisted?.user) {
            const effOrg = orgSyncService.resolveEffectiveIdentity(persisted.user);
            if (effOrg.allowed) {
              const resolvedAdmin = await permissions.resolveIdentityWithRbacAdmin(effOrg.identity);
              isRbacOrConfiguredAdmin = resolvedAdmin.isAdmin;
            }
          }
          const killSwitchBlocks = epochState.killSwitchActive && !isRbacOrConfiguredAdmin;
          return {
            epochState,
            auth: {
              ok: false,
              statusCode: 403,
              code: killSwitchBlocks ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
              message: killSwitchBlocks
                ? 'Emergency kill-switch is active'
                : epochMismatch
                  ? 'Security epoch mismatch'
                  : 'Session has been revoked',
              action: 'PURGE_LOCAL_CACHE',
              epochMismatch,
              ...(persisted ? { session: toPlatformSessionFromPersisted(persisted) } : {}),
            },
          };
        }

        if (
          persisted &&
          persisted.status === 'active' &&
          persisted.securityEpoch === epochState.globalEpoch &&
          persisted.expiresAtMs > nowMs() &&
          sessionBridge
        ) {
          // Guard against TOCTOU L1 cache poisoning when another replica revokes the session
          // between `getSession` and `hydrateSession`.
          const epochRevBefore = epochState.sessionRevision ?? 1;
          const latestEpoch = await controlPlaneStore.getSecurityEpoch();
          const revAdvanced =
            sessionBridge.hydratedSessionRevision !== revBefore ||
            (latestEpoch.sessionRevision ?? 1) > epochRevBefore ||
            latestEpoch.globalEpoch !== epochState.globalEpoch ||
            latestEpoch.killSwitchActive !== epochState.killSwitchActive;
          if (revAdvanced) {
            epochState = await syncControlPlaneEpoch();
            persisted = await controlPlaneStore.getSession(creds.sessionId);
            if (
              !persisted ||
              persisted.clientType === 'MCP' ||
              persisted.user.isGuest === true ||
              persisted.user.userId === GUEST_USER_ID
            ) {
              return { auth, epochState };
            }
            const refreshedRevoked = persisted.status === 'revoked';
            const refreshedStale = persisted.securityEpoch < epochState.globalEpoch;
            const refreshedJwtStale =
              creds.jwtClaims !== undefined && creds.jwtClaims.ep !== epochState.globalEpoch;
            if (refreshedRevoked || refreshedStale || refreshedJwtStale) {
              let isAdmin = false;
              if (epochState.killSwitchActive) {
                const effOrg = orgSyncService.resolveEffectiveIdentity(persisted.user);
                if (effOrg.allowed) {
                  isAdmin = (await permissions.resolveIdentityWithRbacAdmin(effOrg.identity)).isAdmin;
                }
              }
              const killSwitchBlocks = epochState.killSwitchActive && !isAdmin;
              return {
                epochState,
                auth: {
                  ok: false,
                  statusCode: 403,
                  code: killSwitchBlocks ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
                  message: killSwitchBlocks
                    ? 'Emergency kill-switch is active'
                    : refreshedStale || refreshedJwtStale
                      ? 'Security epoch mismatch'
                      : 'Session has been revoked',
                  action: 'PURGE_LOCAL_CACHE',
                  epochMismatch: refreshedStale || refreshedJwtStale,
                  session: toPlatformSessionFromPersisted(persisted),
                },
              };
            }
            if (persisted.status !== 'active' || persisted.expiresAtMs <= nowMs()) {
              return { auth, epochState };
            }
          }

          const preHydrateBridgeRev = sessionBridge.hydratedSessionRevision;
          const preHydrateEpochRev = epochState.sessionRevision ?? 1;
          await sessionBridge.hydrateSession(persisted);
          const postHydrateEpoch = await controlPlaneStore.getSecurityEpoch();
          if (
            (postHydrateEpoch.sessionRevision ?? 1) > preHydrateEpochRev ||
            sessionBridge.hydratedSessionRevision !== preHydrateBridgeRev
          ) {
            await sessionBridge.invalidateCacheForRevision(
              postHydrateEpoch.sessionRevision ?? preHydrateEpochRev + 1,
            );
            epochState = postHydrateEpoch;
            return {
              epochState,
              auth: {
                ok: false,
                statusCode: 403,
                code: postHydrateEpoch.killSwitchActive ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
                message: postHydrateEpoch.killSwitchActive
                  ? 'Emergency kill-switch is active'
                  : 'Session has been revoked',
                action: 'PURGE_LOCAL_CACHE',
              },
            };
          }
          const reAuth = authenticate(req);
          if (reAuth.ok) {
            return finalizeAuthenticatedWebRequest(reAuth, epochState);
          }
          return { auth: reAuth, epochState };
        }
      }
    }

    return { auth, epochState };
  }

  async function enforceLoginAllowlistForSession(
    res: ServerResponse,
    session: PlatformSession,
    extraHeaders?: Record<string, string | string[]>,
  ): Promise<boolean> {
    if (isGuestSession(session)) {
      return true;
    }
    await ensureHydrated();
    const isMcpSession = session.clientType === 'MCP';
    const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(session.user);
    if (!effectiveIdentity.allowed) {
      sessionStore.revokeUserSessions(session.user.userId);
      await controlPlaneStore.revokeUserSessions(session.user.userId, 'ORG_USER_INACTIVE');
      await sessionBridge?.flush();
      await auditLogger.logEvent({
        actorUserId: session.user.userId,
        eventAction: 'LOGIN_ALLOWLIST_DENIED',
        channel: isMcpSession ? 'MCP' : 'WEB',
        resourceKind: 'auth_org_status',
        permHash: session.permHash,
        decision: 'DENY',
        detail: { reason: effectiveIdentity.reason ?? 'user_inactive' },
      });
      sendError(
        res,
        403,
        'SESSION_REVOKED',
        'User account is inactive in organization directory',
        'PURGE_LOCAL_CACHE',
        extraHeaders ??
          (isMcpSession
            ? undefined
            : { 'set-cookie': [buildClearSessionCookie(), buildClearOauthTxCookie()] }),
      );
      return false;
    }
    const identity = effectiveIdentity.identity;

    const rawMeta = await controlPlaneStore.getPermissionsPolicyMetadata(domainExtension.domainId);
    const catalog = permissions.getPermissionsCatalog();
    const enforcementMeta = rawMeta
      ? normalizePermissionsPolicyConfig(rawMeta, catalog)
      : domainExtension.permissionsCatalog || permissions.hasCustomDefaultPermissionsHook
        ? permissions.createRuntimeDefaultPermissionsConfig(domainExtension.permissionsCatalog)
        : null;
    if (!enforcementMeta) {
      return true;
    }

    // Fast-path O(1) allowlist evaluation using live org/configured/assigned admin status
    // (never trusting stale session role snapshots when an org user was demoted).
    const resolvedAdmin = await permissions.resolveIdentityWithRbacAdmin(identity);
    if (
      resolvedAdmin.isAdmin ||
      permissions.isIdentityConfiguredAdmin(identity, orgStore) ||
      (await permissions.hasAssignedPlatformAdminRoleForIdentity(
        identity,
        orgStore,
        rawMeta !== null,
      ))
    ) {
      return true;
    }

    const identityProvider = identity.externalProvider ?? activeProviderId;
    const allowFixtureUsers = activeProviderId === 'mock' || identity.isSynthetic === true;
    const userIds = new Set<string>();
    const emails = new Set<string>();
    const deptIds = new Set<string>();
    const addUserTokens = (raw: string | undefined, tokenProvider?: string): void => {
      if (!raw || !raw.trim()) return;
      for (const alias of buildUserIdAliases(raw.trim(), tokenProvider ?? identityProvider)) {
        userIds.add(alias);
      }
    };
    addUserTokens(identity.userId);
    addUserTokens(identity.externalSubjectId);
    if (identity.externalIdentities) {
      for (const [providerKey, subjectVal] of Object.entries(identity.externalIdentities)) {
        addUserTokens(`${providerKey}:${subjectVal}`, providerKey);
        addUserTokens(subjectVal, providerKey);
      }
    }
    if (identity.email?.trim()) {
      emails.add(identity.email.trim().toLowerCase());
    }
    if (identity.departmentId?.trim()) {
      deptIds.add(identity.departmentId.trim());
    }
    for (const anc of identity.ancestorDeptIds ?? []) {
      if (anc.trim()) deptIds.add(anc.trim());
    }
    const group = resolveUserAliasEquivalenceGroup(
      identity.userId,
      orgStore,
      allowFixtureUsers ? domainExtension.directoryFixtures?.users : undefined,
      identityProvider,
    );
    addUserTokens(group.canonicalUserId);
    for (const alias of group.aliases) {
      addUserTokens(alias);
    }
    const matchedOrg = findOrgUserByIdentityTokens(Array.from(userIds), orgStore, identityProvider);
    if (matchedOrg) {
      const info = extractOrgUserIdentityInfo(matchedOrg);
      for (const tok of info.tokens) {
        addUserTokens(tok, matchedOrg.externalProvider ?? identityProvider);
      }
      if (info.email) emails.add(info.email.toLowerCase());
      if (matchedOrg.primaryDeptId) deptIds.add(matchedOrg.primaryDeptId);
      for (const d of matchedOrg.deptIds) deptIds.add(d);
      for (const d of matchedOrg.ancestorDeptIds) deptIds.add(d);
    }
    // Include full org-graph dept rule keys (primary + secondary department ancestors and catalog keys)
    // to maintain 100% parity with login-time `isUserAllowedToLogin`.
    for (const deptToken of resolveUserAllowlistDeptTokens(identity, orgStore, catalog)) {
      if (deptToken.trim()) {
        deptIds.add(deptToken.trim());
      }
    }
    // Include department catalog aliases/externalIds matching the user's departments
    for (const deptId of Array.from(deptIds)) {
      const deptRec = orgStore.getDepartment?.(deptId);
      if (deptRec?.departmentId) deptIds.add(deptRec.departmentId);
      if (deptRec?.externalId) deptIds.add(deptRec.externalId);
      if (deptRec?.deptId) deptIds.add(deptRec.deptId);
    }

    const matchedInStore = await controlPlaneStore.hasLoginAllowlistMatch(
      domainExtension.domainId,
      {
        userIds: Array.from(userIds),
        emails: Array.from(emails),
        deptIds: Array.from(deptIds),
      },
    );
    if (matchedInStore) {
      return true;
    }

    // Preserve fallback when no config has been saved yet and default catalog defines static entries
    if (!rawMeta && permissions.checkLoginAllowedForUser(identity, enforcementMeta)) {
      return true;
    }

    sessionStore.revokeUserSessions(session.user.userId);
    await controlPlaneStore.revokeUserSessions(session.user.userId, 'LOGIN_ALLOWLIST_EXCLUDED');
    await sessionBridge?.flush();
    await auditLogger.logEvent({
      actorUserId: session.user.userId,
      eventAction: 'LOGIN_ALLOWLIST_DENIED',
      channel: isMcpSession ? 'MCP' : 'WEB',
      resourceKind: 'auth_login_allowlist',
      permHash: session.permHash,
      decision: 'DENY',
      detail: { reason: 'excluded_by_login_allowlist' },
    });
    sendError(
      res,
      403,
      'LOGIN_NOT_ALLOWED',
      'Your account is not in the permitted login allowlist',
      'PURGE_LOCAL_CACHE',
      extraHeaders ??
        (isMcpSession
          ? undefined
          : { 'set-cookie': [buildClearSessionCookie(), buildClearOauthTxCookie()] }),
    );
    return false;
  }

  function sendSessionRevokedWithCookieClear(
    res: ServerResponse,
    message: string,
    statusCode: 401 | 403 = 403,
  ): void {
    sendError(res, statusCode, 'SESSION_REVOKED', message, 'PURGE_LOCAL_CACHE', {
      'set-cookie': [buildClearSessionCookie(), buildClearOauthTxCookie()],
    });
  }

  async function requireAuth(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<AuthenticatedRequestContext | null> {
    const { auth, epochState } = await authenticateWithControlPlane(req);
    if (!auth.ok) {
      if (auth.code === 'SESSION_REVOKED') {
        sendSessionRevokedWithCookieClear(
          res,
          auth.message,
          auth.statusCode === 401 ? 401 : 403,
        );
        return null;
      }
      sendAuthFailure(res, auth);
      return null;
    }
    if (!(await enforceLoginAllowlistForSession(res, auth.session))) {
      return null;
    }
    return { session: auth.session, epochState, authMethod: auth.authMethod };
  }

  async function resolveOptionalViewerRole(req: IncomingMessage): Promise<StatusViewerRole> {
    try {
      const { auth, epochState } = await authenticateWithControlPlane(req);
      if (!auth.ok) {
        return 'anonymous';
      }
      const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(auth.session.user);
      if (!effectiveIdentity.allowed) {
        return 'anonymous';
      }
      const resolvedAdmin = await permissions.resolveIdentityWithRbacAdmin(
        effectiveIdentity.identity,
      );
      const isPlatformAdmin = resolvedAdmin.isAdmin;
      if (epochState.killSwitchActive && !isPlatformAdmin) {
        return 'anonymous';
      }
      return isPlatformAdmin ? 'platform_admin' : 'authenticated';
    } catch {
      return 'anonymous';
    }
  }

  async function requireAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    resourceKind = 'auth_security_epoch',
  ): Promise<AuthenticatedRequestContext | null> {
    const authed = await requireAuth(req, res);
    if (!authed) {
      return null;
    }
    if (isGuestSession(authed.session)) {
      const requestPath = safePathname(req.url);
      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        eventAction: 'ADMIN_ACCESS_DENIED',
        channel: 'ADMIN_API',
        resourceKind,
        permHash: authed.session.permHash,
        decision: 'DENY',
        detail: {
          method: req.method ?? 'GET',
          path: requestPath,
          reason: 'guest_read_only',
          roles: authed.session.user.roles,
        },
      });
      sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only');
      return null;
    }
    const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(authed.session.user);
    if (!effectiveIdentity.allowed) {
      const requestPath = safePathname(req.url);
      sessionStore.revokeUserSessions(authed.session.user.userId);
      await controlPlaneStore.revokeUserSessions(
        authed.session.user.userId,
        'ORG_USER_INACTIVE',
      );
      await sessionBridge?.flush();
      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        eventAction: 'ADMIN_ACCESS_DENIED',
        channel: 'ADMIN_API',
        resourceKind,
        permHash: authed.session.permHash,
        decision: 'DENY',
        detail: {
          method: req.method ?? 'GET',
          path: requestPath,
          reason: effectiveIdentity.reason ?? 'user_inactive',
          roles: authed.session.user.roles,
        },
      });
      sendSessionRevokedWithCookieClear(res, 'User account is inactive in organization directory');
      return null;
    }
    const resolvedAdmin = await permissions.resolveIdentityWithRbacAdmin(
      effectiveIdentity.identity,
    );
    const isPlatformAdmin = resolvedAdmin.isAdmin;
    if (!isPlatformAdmin) {
      const requestPath = safePathname(req.url);
      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        eventAction: 'ADMIN_ACCESS_DENIED',
        channel: 'ADMIN_API',
        resourceKind,
        permHash: authed.session.permHash,
        decision: 'DENY',
        detail: {
          method: req.method ?? 'GET',
          path: requestPath,
          reason: 'platform_admin_required',
          roles: effectiveIdentity.identity.roles,
        },
      });
      sendError(res, 403, 'FORBIDDEN', 'Platform admin role required');
      return null;
    }
    return authed;
  }

  async function authenticateDomainRoute(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<AuthenticatedDomainRouteContext | null> {
    const { auth, epochState } = await authenticateWithControlPlane(req);
    if (!auth.ok) {
      if (auth.code === 'SESSION_REVOKED') {
        sendSessionRevokedWithCookieClear(
          res,
          auth.message,
          auth.statusCode === 401 ? 401 : 403,
        );
        return null;
      }
      sendAuthFailure(res, auth);
      return null;
    }
    if (!(await enforceLoginAllowlistForSession(res, auth.session))) {
      return null;
    }
    const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(auth.session.user);
    if (!effectiveIdentity.allowed) {
      sendSessionRevokedWithCookieClear(res, 'User account is inactive in organization directory');
      return null;
    }
    const resolvedAdmin = await permissions.resolveIdentityWithRbacAdmin(
      effectiveIdentity.identity,
    );
    const { config: permConfig } = await permissions.loadEffectivePermissionsConfig();
    const catalog = permissions.getPermissionsCatalog();
    const effectivePermissions = resolveEffectivePermissions({
      identity: resolvedAdmin.identity,
      config: permConfig,
      catalog,
      orgStore,
      isAdmin: resolvedAdmin.isAdmin,
      isGuest: isGuestSession(auth.session),
      permHash: auth.session.permHash,
      policyRevision: epochState.policyRevision,
      isConfiguredAdmin: permissions.checkUserIsConfiguredAdmin(resolvedAdmin.identity),
    });
    let principal: CerbosPrincipal | undefined;
    let externalActionAllowMap: ReadonlyMap<string, ReadonlySet<string>> | undefined;
    if (pdp.mode === 'http') {
      const built = await permissions.buildEffectivePrincipal(auth.session, {
        preloadedPermissionsConfig: permConfig,
        policyRevision: epochState.policyRevision,
      });
      if (!built.allowed) {
        sendSessionRevokedWithCookieClear(res, 'User account is inactive in organization directory');
        return null;
      }
      principal = built.principal;
      try {
        const check = await pdp.checkResources({
          principal: built.principal,
          resource: {
            kind: 'bi_dashboard',
            id: domainExtension.domainId,
            attr: { is_public_dashboard: false, domain_id: domainExtension.domainId },
          },
          actions: ['view_summary'],
        });
        if (check.actions.view_summary !== 'EFFECT_ALLOW') {
          sendError(res, 403, 'FORBIDDEN', 'Domain route access denied by external Cerbos PDP');
          return null;
        }
        const allowMap = new Map<string, Set<string>>();
        const standardActions = ['read', 'write', 'create', 'update', 'delete', 'export'];
        for (const ds of catalog.dataSources) {
          const actionsToCheck = Array.from(
            new Set([
              ...standardActions,
              ...(ds.supportedActions ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean),
            ]),
          );
          const dsCheck = await pdp.checkResources({
            principal: built.principal,
            resource: {
              kind: 'data_source',
              id: ds.key,
              attr: { data_source_key: ds.key },
            },
            actions: actionsToCheck,
          });
          const allowedSet = new Set<string>();
          for (const action of actionsToCheck) {
            if (dsCheck.actions[action] === 'EFFECT_ALLOW') {
              allowedSet.add(action);
            }
          }
          allowMap.set(ds.key, allowedSet);
        }
        externalActionAllowMap = allowMap;
      } catch (error) {
        if (error instanceof CerbosUnavailableError) {
          sendError(res, 503, 'CERBOS_UNAVAILABLE', error.message);
          return null;
        }
        throw error;
      }
    }
    return {
      session: auth.session,
      sessionView: toSessionView(auth.session),
      authMethod: auth.authMethod,
      isAdmin: resolvedAdmin.isAdmin,
      effectivePermissions,
      ...(principal ? { principal } : {}),
      ...(externalActionAllowMap ? { externalActionAllowMap } : {}),
    };
  }

  return {
    verifyCsrfSameOrigin,
    authenticate,
    toPlatformSessionFromPersisted,
    extractVerifiedWebCredentials,
    authenticateWithControlPlane,
    enforceLoginAllowlistForSession,
    requireAuth,
    resolveOptionalViewerRole,
    requireAdmin,
    authenticateDomainRoute,
  };
}
