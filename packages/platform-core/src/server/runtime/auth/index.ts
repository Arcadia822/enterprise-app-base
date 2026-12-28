import type { IncomingMessage } from 'node:http';
import {
  normalizeAuthProviderId,
  type AuthProviderId,
  type AuthRefreshResponse,
  type AuthUserIdentity,
  type SecurityEpochState,
} from '@local-bi/contracts';
import type { AuthRuntimeConfig } from '../../../auth/config.ts';
import {
  formatSetCookie,
  getOauthTxCookieName,
  getSessionCookieName,
  signSessionCookieValue,
} from '../../../auth/cookies.ts';
import { createFeishuIdentityProvider } from '../../../auth/feishu-provider.ts';
import { signAccessJwt } from '../../../auth/jwt.ts';
import {
  createMockIdentityProvider,
  type MockAuthCustomization,
  type MockProviderOptions,
} from '../../../auth/mock-provider.ts';
import {
  ControlPlaneOAuthTransactionStore,
  type OAuthTransactionStore,
} from '../../../auth/oauth-state.ts';
import { defaultAuthProviderRegistry } from '../../../auth/provider-registry.ts';
import type { ServerIdentityOrgProvider } from '../../../auth/provider-types.ts';
import { resolveAllowedRequestOrigin } from '../../../auth/request-origin.ts';
import {
  computeUserPermHash,
  type PlatformSession,
  type SessionStore,
} from '../../../auth/session-store.ts';
import {
  ControlPlaneSessionStoreBridge,
  type ControlPlaneAuditLogger,
  type ControlPlaneStore,
} from '../../../control-plane/index.ts';
import type { SsoProviderRegistry } from '../../../providers/sso-provider-registry.ts';
import {
  extractBrowserLabel,
  SESSION_BROWSER_LABEL_CACHE_MAX,
} from '../../http-helpers.ts';
import type {
  ApiDomainExtensionWithBackendSpi,
  PlatformAuthOptions,
} from '../../types.ts';
import type { RuntimeSyncCoordinator } from '../types.ts';
import {
  createRequestAuthRuntime,
  toPlatformSessionFromPersisted,
  type AuthenticatedControlPlaneResult,
  type AuthenticatedDomainRouteContext,
  type AuthenticatedRequestContext,
  type AuthOrgDirectoryPort,
  type AuthPdpPort,
  type AuthPermissionsPort,
  type CreateRequestAuthContext,
  type RequestAuthRuntime,
  type VerifiedWebCredentials,
} from './request-auth.ts';

export {
  createRequestAuthRuntime,
  toPlatformSessionFromPersisted,
  type AuthenticatedControlPlaneResult,
  type AuthenticatedDomainRouteContext,
  type AuthenticatedRequestContext,
  type AuthOrgDirectoryPort,
  type AuthPdpPort,
  type AuthPermissionsPort,
  type CreateRequestAuthContext,
  type RequestAuthRuntime,
  type VerifiedWebCredentials,
};

const AUTH_SESSION_SYNC_PRIORITY = 10;

export function resolveEffectiveMockProviderOptions(
  authMock: MockProviderOptions | undefined,
  domainMockAuth: MockAuthCustomization | undefined,
): MockProviderOptions | undefined {
  if (!authMock && !domainMockAuth) {
    return undefined;
  }
  return {
    ...domainMockAuth,
    ...authMock,
  };
}

export interface CreateAuthCoreRuntimeContext {
  readonly domainExtension: ApiDomainExtensionWithBackendSpi;
  readonly authConfig: AuthRuntimeConfig;
  readonly authOptions?: PlatformAuthOptions;
  /**
   * Optional unified `SsoProviderRegistry` (1-line switchable registry from `providers/`).
   * When omitted, preserves legacy `options.providerRegistry ?? defaultAuthProviderRegistry`
   * resolution behavior with 100% compatibility.
   */
  readonly ssoProviderRegistry?: SsoProviderRegistry;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly nowMs: () => number;
  readonly syncCoordinator?: RuntimeSyncCoordinator;
}

export interface AuthCoreRuntime {
  readonly sessionStore: SessionStore;
  readonly sessionBridge: ControlPlaneSessionStoreBridge | null;
  readonly sessionBrowserLabelById: Map<string, string>;
  recordBrowserSessionLabel(
    sessionId: string,
    userAgentHeader: string | string[] | undefined,
  ): void;
  readonly oauthStore: OAuthTransactionStore;
  readonly allowSimulateRevoked: boolean;
  readonly provider: ServerIdentityOrgProvider;
  readonly knownAuthProviderIds: ReadonlySet<string>;
  readonly activeProviderId: AuthProviderId;
  readonly mockLoginAllowed: boolean;
  readonly sessionCookieName: string;
  readonly oauthTxCookieName: string;
  resolveFrontendOriginFromCallback(req: IncomingMessage, txRedirectUri: string): string;
  buildSessionSetCookie(sessionId: string, maxAgeSeconds?: number): string;
  buildClearSessionCookie(): string;
  buildOauthTxSetCookie(bindToken: string): string;
  buildClearOauthTxCookie(): string;
  mintRefreshPayload(
    session: PlatformSession,
    effectiveUser?: AuthUserIdentity,
    policyRevisionOverride?: number,
  ): AuthRefreshResponse;
  applyEpochToSessionStore(epochState: SecurityEpochState): void;
  syncSessionCacheRevision(currentEpoch: SecurityEpochState): Promise<SecurityEpochState>;
}

export interface CreateAuthRuntimeContext extends CreateAuthCoreRuntimeContext {
  /**
   * Optional pre-initialized core runtime (useful when the facade boots auth core
   * before L2 `org-directory` and L3 `permissions`, then completes L4 request auth).
   */
  readonly core?: AuthCoreRuntime;
  readonly auditLogger: ControlPlaneAuditLogger;
  readonly orgDirectory: AuthOrgDirectoryPort;
  readonly permissions: AuthPermissionsPort;
  readonly pdp: AuthPdpPort;
  readonly ensureHydrated?: () => Promise<void>;
  readonly syncControlPlaneEpoch?: () => Promise<SecurityEpochState>;
}

export interface AuthRuntime extends AuthCoreRuntime, RequestAuthRuntime {}

/**
 * L4a Auth Core runtime module: manages `SessionStore` / `ControlPlaneSessionStoreBridge`,
 * `OAuthTransactionStore`, SSO provider resolution (supporting both `SsoProviderRegistry` and
 * legacy `AuthProviderRegistry`), cookie security (`__Host-`, `HttpOnly`, `SameSite=Lax`, HMAC),
 * refresh JWT minting, security-epoch application, and L1 session cache revision invalidation.
 *
 * Designed with zero L2/L3 dependencies so the thin facade can initialize auth core first,
 * pass `provider`/`sessionStore` into L2 `org-directory`, and then compose L4b `request-auth`.
 */
export function createAuthCoreRuntime(ctx: CreateAuthCoreRuntimeContext): AuthCoreRuntime {
  const {
    domainExtension,
    authConfig,
    authOptions,
    ssoProviderRegistry,
    controlPlaneStore,
    nowMs,
    syncCoordinator,
  } = ctx;

  const sessionStore: SessionStore =
    authOptions?.sessionStore ??
    new ControlPlaneSessionStoreBridge(controlPlaneStore, { nowMs });
  const sessionBridge =
    sessionStore instanceof ControlPlaneSessionStoreBridge ? sessionStore : null;

  const sessionBrowserLabelById = new Map<string, string>();
  const recordBrowserSessionLabel = (
    sessionId: string,
    userAgentHeader: string | string[] | undefined,
  ): void => {
    const label = extractBrowserLabel(userAgentHeader);
    if (label === '浏览器') {
      return;
    }
    if (sessionBrowserLabelById.size >= SESSION_BROWSER_LABEL_CACHE_MAX) {
      const oldestKey = sessionBrowserLabelById.keys().next().value;
      if (oldestKey !== undefined) {
        sessionBrowserLabelById.delete(oldestKey);
      }
    }
    sessionBrowserLabelById.set(sessionId, label);
  };

  const oauthStore: OAuthTransactionStore =
    authOptions?.oauthTransactionStore ??
    new ControlPlaneOAuthTransactionStore(controlPlaneStore);
  const allowSimulateRevoked =
    authOptions?.allowSimulateRevoked ?? authConfig.allowSimulateRevoked;

  const effectiveMockOptions = resolveEffectiveMockProviderOptions(
    authOptions?.mock,
    domainExtension.mockAuth,
  );

  const legacyProviderRegistry = authOptions?.providerRegistry ?? defaultAuthProviderRegistry;
  let provider: ServerIdentityOrgProvider;
  let registeredProviderIds: readonly string[];

  if (authOptions?.provider) {
    provider = authOptions.provider;
    registeredProviderIds = ssoProviderRegistry
      ? ssoProviderRegistry.listIds()
      : legacyProviderRegistry.listProviderIds();
  } else if (ssoProviderRegistry && !authOptions?.providerRegistry) {
    provider = ssoProviderRegistry.resolveFromAuthConfig(authConfig, effectiveMockOptions);
    registeredProviderIds = ssoProviderRegistry.listIds();
  } else {
    provider =
      authConfig.providerId === 'feishu' && authConfig.feishu
        ? createFeishuIdentityProvider(authConfig.feishu)
        : authConfig.providerId === 'mock' &&
            effectiveMockOptions !== undefined &&
            !authOptions?.providerRegistry
          ? createMockIdentityProvider(effectiveMockOptions)
          : legacyProviderRegistry.resolve(authConfig);
    registeredProviderIds = legacyProviderRegistry.listProviderIds();
  }

  const activeProviderId: AuthProviderId =
    normalizeAuthProviderId(provider.providerId) ?? provider.providerId;
  const knownAuthProviderIds = new Set<string>([...registeredProviderIds, activeProviderId]);
  const mockLoginAllowed = activeProviderId === 'mock' && authConfig.allowMockLogin !== false;

  const sessionCookieName = getSessionCookieName(authConfig.cookieSecure);
  const oauthTxCookieName = getOauthTxCookieName(authConfig.cookieSecure);

  const trustedRedirectOrigins = new Set<string>();
  for (const configuredUri of [authConfig.feishu?.redirectUri, authConfig.oidc?.redirectUri]) {
    if (typeof configuredUri === 'string' && configuredUri.trim()) {
      try {
        trustedRedirectOrigins.add(new URL(configuredUri).origin);
      } catch {
        // Ignore malformed optional configured redirect URIs.
      }
    }
  }

  function resolveFrontendOriginFromCallback(
    req: IncomingMessage,
    txRedirectUri: string,
  ): string {
    const originResult = resolveAllowedRequestOrigin({
      req,
      allowedOrigins: authConfig.allowedOrigins,
      cookieSecure: authConfig.cookieSecure,
    });
    if (originResult.ok && originResult.matchedOrigin) {
      return originResult.matchedOrigin;
    }
    try {
      const parsed = new URL(txRedirectUri);
      const schemeAllowed = authConfig.cookieSecure
        ? parsed.protocol === 'https:'
        : parsed.protocol === 'http:' || parsed.protocol === 'https:';
      const hasAllowlist =
        authConfig.allowedOrigins.length > 0 || trustedRedirectOrigins.size > 0;
      if (
        schemeAllowed &&
        ((!hasAllowlist && !authConfig.cookieSecure) ||
          authConfig.allowedOrigins.includes(parsed.origin) ||
          trustedRedirectOrigins.has(parsed.origin))
      ) {
        return parsed.origin;
      }
      return authConfig.allowedOrigins[0] ?? '';
    } catch {
      return authConfig.allowedOrigins[0] ?? '';
    }
  }

  function buildSessionSetCookie(
    sessionId: string,
    maxAgeSeconds = authConfig.sessionTtlSeconds,
  ): string {
    return formatSetCookie(
      sessionCookieName,
      signSessionCookieValue(sessionId, authConfig.sessionSecret),
      {
        httpOnly: true,
        secure: authConfig.cookieSecure,
        sameSite: 'Lax',
        path: '/',
        maxAge: maxAgeSeconds,
      },
    );
  }

  function buildClearSessionCookie(): string {
    return formatSetCookie(sessionCookieName, '', {
      httpOnly: true,
      secure: authConfig.cookieSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: 0,
    });
  }

  function buildOauthTxSetCookie(bindToken: string): string {
    return formatSetCookie(oauthTxCookieName, bindToken, {
      httpOnly: true,
      secure: authConfig.cookieSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: 300,
    });
  }

  function buildClearOauthTxCookie(): string {
    return formatSetCookie(oauthTxCookieName, '', {
      httpOnly: true,
      secure: authConfig.cookieSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: 0,
    });
  }

  function mintRefreshPayload(
    session: PlatformSession,
    effectiveUser?: AuthUserIdentity,
    policyRevisionOverride?: number,
  ): AuthRefreshResponse {
    const resolvedUser = effectiveUser ?? session.user;
    const resolvedPolicyRevision = policyRevisionOverride ?? sessionStore.policyRevision ?? 1;
    const currentSec = Math.floor(nowMs() / 1000);
    const accessToken = signAccessJwt(
      {
        sub: resolvedUser.userId,
        sid: session.sessionId,
        pv: resolvedUser.permVersion,
        ep: session.securityEpoch,
        roles: resolvedUser.roles,
        synth: Boolean(resolvedUser.isSynthetic),
      },
      authConfig.sessionSecret,
      authConfig.jwtTtlSeconds,
      currentSec,
    );
    const shouldRecomputePermHash =
      Boolean(effectiveUser) ||
      (policyRevisionOverride !== undefined &&
        sessionStore.policyRevision !== policyRevisionOverride);
    const permHash = shouldRecomputePermHash
      ? computeUserPermHash(resolvedUser, resolvedPolicyRevision)
      : session.permHash;
    return {
      ok: true,
      accessToken,
      tokenType: 'Bearer',
      expiresIn: authConfig.jwtTtlSeconds,
      user: resolvedUser,
      securityEpoch: session.securityEpoch,
      permHash,
      policyRevision: resolvedPolicyRevision,
    };
  }

  function applyEpochToSessionStore(epochState: SecurityEpochState): void {
    if (sessionBridge) {
      if (
        epochState.killSwitchActive !== sessionBridge.killSwitchActive ||
        epochState.globalEpoch > sessionBridge.currentSecurityEpoch
      ) {
        sessionBridge.applyKillSwitchState(epochState);
      }
      if (epochState.policyRevision !== sessionBridge.policyRevision) {
        sessionBridge.applyRemotePolicyRevision(epochState.policyRevision);
      }
      return;
    }

    while (sessionStore.currentSecurityEpoch < epochState.globalEpoch) {
      sessionStore.bumpSecurityEpoch();
    }
    if (
      sessionStore.policyRevision !== undefined &&
      sessionStore.policyRevision !== epochState.policyRevision
    ) {
      sessionStore.setPolicyRevision?.(epochState.policyRevision);
    }
  }

  // Closure-private single-flight session cache invalidation promise.
  let sessionRehydratePromise: Promise<void> | null = null;

  async function syncSessionCacheRevision(
    currentEpoch: SecurityEpochState,
  ): Promise<SecurityEpochState> {
    let epochState = currentEpoch;
    const remoteSessionRevision = epochState.sessionRevision ?? 1;
    if (sessionBridge && remoteSessionRevision > sessionBridge.hydratedSessionRevision) {
      if (!sessionRehydratePromise) {
        sessionRehydratePromise = sessionBridge
          .invalidateCacheForRevision(remoteSessionRevision)
          .finally(() => {
            sessionRehydratePromise = null;
          });
      }
      await sessionRehydratePromise;
      epochState = await controlPlaneStore.getSecurityEpoch();
      const latestSessionRevision = epochState.sessionRevision ?? 1;
      if (latestSessionRevision > sessionBridge.hydratedSessionRevision) {
        await sessionBridge.invalidateCacheForRevision(latestSessionRevision);
      }
    }
    return epochState;
  }

  if (syncCoordinator) {
    syncCoordinator.registerParticipant({
      id: 'auth-session',
      priority: AUTH_SESSION_SYNC_PRIORITY,
      recheckAfterSync: true,
      onHydrate: async () => {
        if (sessionBridge) {
          await sessionBridge.hydrate();
        }
      },
      needsSync: (epochState) =>
        Boolean(
          sessionBridge &&
            (epochState.sessionRevision ?? 1) > sessionBridge.hydratedSessionRevision,
        ),
      onSyncEpoch: async ({ epochState }) => {
        await syncSessionCacheRevision(epochState);
      },
      onApplyEpoch: (epochState) => {
        applyEpochToSessionStore(epochState);
      },
    });
  }

  return {
    sessionStore,
    sessionBridge,
    sessionBrowserLabelById,
    recordBrowserSessionLabel,
    oauthStore,
    allowSimulateRevoked,
    provider,
    knownAuthProviderIds,
    activeProviderId,
    mockLoginAllowed,
    sessionCookieName,
    oauthTxCookieName,
    resolveFrontendOriginFromCallback,
    buildSessionSetCookie,
    buildClearSessionCookie,
    buildOauthTxSetCookie,
    buildClearOauthTxCookie,
    mintRefreshPayload,
    applyEpochToSessionStore,
    syncSessionCacheRevision,
  };
}

/**
 * Unified L4 Auth runtime module: composes L4a auth core (sessions, OAuth, SSO provider,
 * cookies, security-epoch sync) with L4b request authentication & authorization guards.
 */
export function createAuthRuntime(ctx: CreateAuthRuntimeContext): AuthRuntime {
  const core = ctx.core ?? createAuthCoreRuntime(ctx);

  let fallbackHydratePromise: Promise<void> | null = null;
  let fallbackHydrated = false;
  const ensureHydrated =
    ctx.ensureHydrated ??
    (ctx.syncCoordinator
      ? () => ctx.syncCoordinator!.ensureHydrated()
      : async () => {
          if (fallbackHydrated || !core.sessionBridge) {
            return;
          }
          if (!fallbackHydratePromise) {
            fallbackHydratePromise = core.sessionBridge
              .hydrate()
              .then(() => {
                fallbackHydrated = true;
              })
              .catch((err) => {
                fallbackHydrated = false;
                throw err;
              })
              .finally(() => {
                fallbackHydratePromise = null;
              });
          }
          await fallbackHydratePromise;
        });

  const syncControlPlaneEpoch =
    ctx.syncControlPlaneEpoch ??
    (ctx.syncCoordinator
      ? () => ctx.syncCoordinator!.syncControlPlaneEpoch()
      : async () => {
          await ensureHydrated();
          const current = await ctx.controlPlaneStore.getSecurityEpoch();
          const synced = await core.syncSessionCacheRevision(current);
          core.applyEpochToSessionStore(synced);
          return synced;
        });

  const requestAuth = createRequestAuthRuntime({
    domainExtension: ctx.domainExtension,
    authConfig: ctx.authConfig,
    activeProviderId: core.activeProviderId,
    sessionCookieName: core.sessionCookieName,
    nowMs: ctx.nowMs,
    controlPlaneStore: ctx.controlPlaneStore,
    auditLogger: ctx.auditLogger,
    sessionStore: core.sessionStore,
    sessionBridge: core.sessionBridge,
    orgDirectory: ctx.orgDirectory,
    permissions: ctx.permissions,
    pdp: ctx.pdp,
    ensureHydrated,
    syncControlPlaneEpoch,
    buildClearSessionCookie: core.buildClearSessionCookie,
    buildClearOauthTxCookie: core.buildClearOauthTxCookie,
  });

  return {
    ...core,
    ...requestAuth,
  };
}
