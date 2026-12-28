import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type AccountSessionItem,
  type AccountSessionKind,
  type AccountSessionRevokeResponse,
  type AccountSessionsResponse,
  AuthFeishuH5LoginResponse,
  AuthJwtClaims,
  AuthLogoutResponse,
  AuthMockLoginResponse,
  AuthPermissionsResponse,
  AuthProvidersResponse,
  AuthSessionResponse,
  FeishuH5LoginFlow,
  EffectivePermissionsResponse,
  HeartbeatResponse,
  type ErrorCode,
} from '@local-bi/contracts';

import {
  parseCookieHeader,
  verifySessionCookieValue,
} from '../../auth/cookies.ts';

import {
  FeishuAuthCodeRejectedError,
} from '../../auth/feishu-provider.ts';
import { verifyAndDecryptFeishuWebhook } from '../../auth/feishu-events.ts';

import {
  GUEST_USER_ID,
  isGuestSession,
} from '../../auth/guest-session.ts';
import { verifyAccessJwt } from '../../auth/jwt.ts';
import {
  verifySameOriginPost,
} from '../../auth/middleware.ts';
import { resolveRuntimeEnv } from '../runtime-env.ts';

import {
  deriveCodeChallengeS256,
  generateCodeVerifier,
  generateOidcNonce,
  sanitizeReturnTo,
} from '../../auth/oauth-state.ts';
import { OidcAuthError } from '../../auth/oidc-provider.ts';
import {
  hasAssignedPlatformAdminRole,
  resolveEffectivePermissions,
} from '../../auth/permissions-resolver.ts';
import {
  extractPrincipalDataSourcePermissions,
  hasActiveDataSourceExpressions,
  hasScopedDataSourcePolicy,
} from '../../auth/data-source-expression.ts';
import type {
  AuthCodeExchangeOptions,
  AuthExchangeResult,
  ServerIdentityOrgProvider,
} from '../../auth/provider-types.ts';
import {
  resolveOAuthRedirectUri,
} from '../../auth/request-origin.ts';

import {
  CerbosUnavailableError,
  V3PermissionsPdp,
  type CompiledDuckDbWhere,
} from '../../cerbos/index.ts';

import {
  ManifestIntegrityError,
} from '../../lake/release-pointer.ts';

import {
  OrgSyncError,
} from '../../org-sync/index.ts';
import {
  ensureProviderActive,
  extractBrowserLabel,
  formatMcpSessionLabel,
  isMockProvider,
  MAX_FEISHU_WEBHOOK_BODY_BYTES,
  parseAuthProviderParam,
  PayloadTooLargeError,
  readJsonBody,
  readRawTextBody,
  sendAuthFailure,
  sendError,
  sendJson,
  toSessionView,
} from '../http-helpers.ts';
import {
  isPlainDirectoryRecord,
  nonEmptyDirectoryString,
} from '../sanitizers.ts';
import type { PlatformRouteRequest } from './types.ts';

interface RedirectCallbackOutcome {
  readonly kind: 'redirect';
  readonly statusCode: number;
  readonly location: string;
  readonly setCookies: readonly string[];
  readonly headers?: Record<string, string | string[]>;
  readonly replayable?: boolean;
}

interface ErrorCallbackOutcome {
  readonly kind: 'error';
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly message: string;
  readonly action?: 'PURGE_LOCAL_CACHE' | 'REAUTHENTICATE' | 'RELOAD_POLICY';
  readonly headers?: Record<string, string | string[]>;
}

type CallbackOutcome = RedirectCallbackOutcome | ErrorCallbackOutcome;

interface CachedReplayOutcome {
  readonly outcome: RedirectCallbackOutcome;
  readonly expiresAtMs: number;
}

interface CallbackRouteState {
  readonly inFlight: Map<string, Promise<CallbackOutcome>>;
  readonly completed: Map<string, CachedReplayOutcome>;
}

const callbackRouteStates = new WeakMap<object, CallbackRouteState>();
const CALLBACK_REPLAY_TTL_MS = 60_000;
const CALLBACK_REPLAY_MAX_ENTRIES = 256;

function getCallbackRouteState(rt: object): CallbackRouteState {
  let state = callbackRouteStates.get(rt);
  if (!state) {
    state = { inFlight: new Map(), completed: new Map() };
    callbackRouteStates.set(rt, state);
  }
  return state;
}

function pruneCompletedCallbacks(state: CallbackRouteState, currentMs: number): void {
  for (const [key, cached] of state.completed) {
    if (cached.expiresAtMs <= currentMs) {
      state.completed.delete(key);
    }
  }
  while (state.completed.size >= CALLBACK_REPLAY_MAX_ENTRIES) {
    const oldestKey = state.completed.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    state.completed.delete(oldestKey);
  }
}

function rememberCompletedCallback(
  state: CallbackRouteState,
  key: string,
  outcome: RedirectCallbackOutcome,
  currentMs: number,
): void {
  pruneCompletedCallbacks(state, currentMs);
  state.completed.set(key, {
    outcome,
    expiresAtMs: currentMs + CALLBACK_REPLAY_TTL_MS,
  });
  while (state.completed.size > CALLBACK_REPLAY_MAX_ENTRIES) {
    const oldestKey = state.completed.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    state.completed.delete(oldestKey);
  }
}

function writeCallbackOutcome(res: ServerResponse, outcome: CallbackOutcome): void {
  if (outcome.kind === 'redirect') {
    const headers: Record<string, string | string[]> = {
      location: outcome.location,
      'cache-control': 'no-store',
      ...(outcome.headers ?? {}),
    };
    if (outcome.setCookies.length === 1) {
      headers['set-cookie'] = outcome.setCookies[0]!;
    } else if (outcome.setCookies.length > 1) {
      headers['set-cookie'] = [...outcome.setCookies];
    }
    res.writeHead(outcome.statusCode, headers);
    res.end();
    return;
  }
  sendError(res, outcome.statusCode, outcome.code, outcome.message, outcome.action, outcome.headers);
}

function isBrowserHtmlNavigation(req: IncomingMessage): boolean {
  const raw = req.headers.accept;
  const accept = Array.isArray(raw) ? raw.join(',') : raw;
  return typeof accept === 'string' && accept.toLowerCase().includes('text/html');
}

export async function handleAuthSessionRoutes(input: PlatformRouteRequest): Promise<boolean> {
  const { rt, req, res, method, path, parsedUrl } = input;
  const {
    domainExtension,
    domainSlices,
    domainColumnWhitelists,
    authConfig,
    nowMs,
    controlPlaneStore,
    auditLogger,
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
    orgStore,
    orgBridge,
    orgSyncService,
    defaultMenus,
    cerbosService,
    permissionsAuthorizer,
    sessionCookieName,
    oauthTxCookieName,
    clearPrunedSliceCache,
    getPermissionsCatalog,
    checkLoginAllowedForUser,
    resolveFrontendOriginFromCallback,
    resolveIdentityWithRbacAdmin,
    loadEffectivePermissionsConfig,
    loadLoginEnforcementConfig,
    buildEffectivePrincipal,
    extractInternalEffectivePermissions,
    findDataSourceCatalogHookForSlice,
    compileEffectiveWhereWithDataSourceExpressions,
    buildSessionSetCookie,
    buildClearSessionCookie,
    buildOauthTxSetCookie,
    buildClearOauthTxCookie,
    mintRefreshPayload,
    readActivePointer,
    ensureHydrated,
    syncControlPlaneEpoch,
    applyFeishuUserIdToIdentity,
    enrichOrgUserFeishuUserIdOnLogin,
    authenticateWithControlPlane,
    enforceLoginAllowlistForSession,
    requireAuth,
    parseMcpClientMetadata,
    checkUserIsConfiguredAdmin,
  } = rt;

  let fellThrough = false;
  const dispatch = async (): Promise<void> => {
    if (method === 'POST' && path === '/api/auth/feishu/events') {
      if (activeProviderId !== 'feishu') {
        sendError(res, 403, 'AUTH_PROVIDER_UNAVAILABLE', 'Feishu provider is not active');
        return;
      }

      let rawBody: string;
      try {
        rawBody = await readRawTextBody(req, MAX_FEISHU_WEBHOOK_BODY_BYTES);
      } catch (error) {
        res.once('finish', () => {
          req.destroy();
        });
        if (error instanceof PayloadTooLargeError) {
          sendError(
            res,
            413,
            'INVALID_ORG_SYNC_EVENT',
            'Webhook request body exceeds 1 MiB limit',
            undefined,
            { connection: 'close' },
          );
          return;
        }
        sendError(
          res,
          400,
          'INVALID_ORG_SYNC_EVENT',
          'Failed to read webhook request body',
          undefined,
          { connection: 'close' },
        );
        return;
      }

      const verification = verifyAndDecryptFeishuWebhook({
        rawBody,
        headers: req.headers,
        config: {
          eventEncryptKey: authConfig.feishu?.eventEncryptKey,
          eventVerificationToken: authConfig.feishu?.eventVerificationToken,
          eventMaxTimestampSkewSec: authConfig.feishu?.eventMaxTimestampSkewSec,
        },
        nowMs: nowMs(),
      });
      if (!verification.ok) {
        sendError(res, verification.statusCode, verification.code, verification.message);
        return;
      }

      const payload = verification.payload;
      if (payload.type === 'url_verification') {
        const challenge = nonEmptyDirectoryString(payload.challenge);
        if (!challenge) {
          sendError(res, 400, 'INVALID_ORG_SYNC_EVENT', 'Missing url_verification challenge');
          return;
        }
        sendJson(res, 200, { challenge });
        return;
      }

      const header = isPlainDirectoryRecord(payload.header) ? payload.header : null;
      const eventType = header ? nonEmptyDirectoryString(header.event_type) : undefined;
      if (!eventType) {
        sendError(res, 400, 'INVALID_ORG_SYNC_EVENT', 'Missing Feishu event header.event_type');
        return;
      }

      if (!eventType.startsWith('contact.user.') && !eventType.startsWith('contact.department.')) {
        sendJson(res, 200, { ok: true, receipts: [] });
        return;
      }

      try {
        await ensureHydrated();
        const receipts = await orgSyncService.applyRawEvents([payload]);
        await Promise.all([sessionBridge?.flush(), orgBridge?.flush()]);
        clearPrunedSliceCache();
        sendJson(res, 200, { ok: true, receipts });
      } catch (error) {
        if (error instanceof OrgSyncError) {
          const statusCode = error.code === 'INVALID_ORG_SYNC_EVENT' ? 400 : 503;
          sendError(res, statusCode, error.code, error.message);
          return;
        }
        sendError(res, 503, 'ORG_SYNC_UNAVAILABLE', 'Failed to apply Feishu webhook event');
      }
      return;
    }

    if (method === 'GET' && path === '/api/auth/providers') {
      const feishuAppId =
        activeProviderId === 'feishu'
          ? (authConfig.feishu?.appId?.trim() ||
            ('appId' in provider && typeof (provider as { readonly appId?: unknown }).appId === 'string'
              ? (provider as { readonly appId: string }).appId.trim()
              : '') ||
            undefined)
          : undefined;
      const providerDisplayName =
        typeof provider.displayName === 'string' && provider.displayName.trim().length > 0
          ? provider.displayName.trim()
          : undefined;
      const payload: AuthProvidersResponse =
        activeProviderId === 'mock'
          ? {
              ok: true,
              activeProvider: 'mock',
              supportsMockLogin: mockLoginAllowed,
              guestEnabled: false,
              ...(mockLoginAllowed
                ? { mockPersonas: provider.listSyntheticPersonas?.() ?? [] }
                : {}),
            }
          : {
              ok: true,
              activeProvider: activeProviderId,
              ...(providerDisplayName ? { providerDisplayName } : {}),
              supportsMockLogin: false,
              guestEnabled: false,
              ...(feishuAppId ? { feishuAppId } : {}),
            };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST' && path === '/api/auth/feishu/h5-login') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
        requireOriginOrReferer: true,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin or missing origin request rejected');
        return;
      }

      const rawXRequestedWith = req.headers['x-requested-with'];
      const xRequestedWith =
        typeof rawXRequestedWith === 'string'
          ? rawXRequestedWith.trim()
          : Array.isArray(rawXRequestedWith) &&
              rawXRequestedWith.length === 1 &&
              typeof rawXRequestedWith[0] === 'string'
            ? rawXRequestedWith[0].trim()
            : '';
      if (!xRequestedWith) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Missing required X-Requested-With header');
        return;
      }

      if (!ensureProviderActive(res, 'feishu', activeProviderId, undefined, mockLoginAllowed)) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'AUTH_REQUIRED', 'Invalid JSON request body');
        return;
      }

      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!code || code.length > 2048 || /[\u0000-\u001f\u007f]/.test(code)) {
        sendError(res, 400, 'AUTH_REQUIRED', 'Authorization code is required');
        return;
      }

      let flow: FeishuH5LoginFlow | undefined;
      if (body.flow !== undefined) {
        if (body.flow !== 'requestAccess' && body.flow !== 'requestAuthCode') {
          sendError(res, 400, 'AUTH_REQUIRED', 'Invalid Feishu H5 login flow');
          return;
        }
        flow = body.flow;
      }

      const exchangeOptions: AuthCodeExchangeOptions =
        flow === 'requestAuthCode'
          ? { flow: 'requestAuthCode' }
          : flow === 'requestAccess'
            ? { flow: 'requestAccess', allowOidcFallback: false }
            : { allowOidcFallback: true };

      let exchangeResult: Awaited<ReturnType<ServerIdentityOrgProvider['exchangeAuthCodeForSession']>> | null;
      try {
        exchangeResult =
          typeof provider.exchangeAuthCodeForSession === 'function'
            ? await provider.exchangeAuthCodeForSession(code, undefined, undefined, exchangeOptions)
            : provider.exchangeAuthCode
              ? { user: await provider.exchangeAuthCode(code, undefined, undefined) }
              : null;
      } catch (err) {
        const isRejectedCode = err instanceof FeishuAuthCodeRejectedError;
        await auditLogger.logEvent({
          actorUserId: 'anonymous',
          eventAction: 'AUTH_LOGIN_DENIED',
          channel: 'WEB',
          resourceKind: 'auth_feishu_h5_sso',
          permHash: null,
          decision: 'DENY',
          detail: {
            providerId: 'feishu',
            via: 'feishu_h5_sso',
            ...(flow ? { flow } : {}),
            reason: isRejectedCode ? 'invalid_auth_code' : 'upstream_unavailable',
          },
        });
        if (isRejectedCode) {
          sendError(res, 401, 'AUTH_REQUIRED', 'Invalid or expired Feishu authorization code');
        } else {
          sendError(res, 503, 'AUTH_PROVIDER_UNAVAILABLE', 'Identity provider authentication failed');
        }
        return;
      }

      if (!exchangeResult) {
        sendError(res, 503, 'AUTH_PROVIDER_UNAVAILABLE', 'Identity provider cannot exchange code');
        return;
      }

      const epochState = await syncControlPlaneEpoch();
      const resolvedIdentity = orgSyncService.resolveEffectiveIdentity(exchangeResult.user);
      if (!resolvedIdentity.allowed) {
        await auditLogger.logEvent({
          actorUserId: exchangeResult.user.userId,
          eventAction: 'AUTH_LOGIN_DENIED',
          channel: 'WEB',
          resourceKind: 'auth_feishu_h5_sso',
          permHash: null,
          decision: 'DENY',
          detail: {
            providerId: 'feishu',
            via: 'feishu_h5_sso',
            ...(flow ? { flow } : {}),
            reason: 'org_user_inactive',
          },
        });
        sendError(
          res,
          403,
          'SESSION_REVOKED',
          'User account is inactive in organization directory',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      const enforcementConfig = await loadLoginEnforcementConfig();
      const resolvedLoginAdmin = await resolveIdentityWithRbacAdmin(resolvedIdentity.identity, {
        preloadedConfig: enforcementConfig,
      });
      if (epochState.killSwitchActive && !resolvedLoginAdmin.isAdmin) {
        await auditLogger.logEvent({
          actorUserId: resolvedIdentity.identity.userId,
          eventAction: 'AUTH_LOGIN_DENIED',
          channel: 'WEB',
          resourceKind: 'auth_feishu_h5_sso',
          permHash: null,
          decision: 'DENY',
          detail: {
            providerId: 'feishu',
            via: 'feishu_h5_sso',
            ...(flow ? { flow } : {}),
            reason: 'kill_switch_active',
          },
        });
        sendError(
          res,
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active; non-admin login is temporarily disabled',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      if (enforcementConfig && !checkLoginAllowedForUser(resolvedIdentity.identity, enforcementConfig)) {
        await auditLogger.logEvent({
          actorUserId: resolvedIdentity.identity.userId,
          eventAction: 'AUTH_LOGIN_DENIED',
          channel: 'WEB',
          resourceKind: 'auth_login_allowlist',
          permHash: null,
          decision: 'DENY',
          detail: {
            providerId: 'feishu',
            via: 'feishu_h5_sso',
            ...(flow ? { flow } : {}),
            reason: 'excluded_by_login_allowlist',
          },
        });
        sendError(
          res,
          403,
          'LOGIN_NOT_ALLOWED',
          'Your account is not in the permitted login allowlist',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      const currentTimeMs = nowMs();
      const enrichedLoginIdentity = await enrichOrgUserFeishuUserIdOnLogin(
        resolvedIdentity.identity,
        exchangeResult.user,
      );
      const session = sessionStore.createSession({
        providerId: 'feishu',
        clientType: 'WEB',
        user: enrichedLoginIdentity,
        ttlMs: authConfig.sessionTtlSeconds * 1000,
        nowMs: currentTimeMs,
      });
      recordBrowserSessionLabel(session.sessionId, req.headers['user-agent']);

      if (exchangeResult.upstreamTokens) {
        sessionStore.setUpstreamTokens(session.sessionId, {
          ...exchangeResult.upstreamTokens,
          tokenVersion: 1,
        });
      }

      await sessionBridge?.flush();

      const effectiveUser = applyFeishuUserIdToIdentity(
        resolvedLoginAdmin.identity,
        enrichedLoginIdentity.attributes?.feishuUserId,
      );
      const refreshPayload = mintRefreshPayload(
        session,
        resolvedLoginAdmin.isAdmin ? effectiveUser : undefined,
        epochState.policyRevision,
      );

      await auditLogger.logEvent({
        actorUserId: effectiveUser.userId,
        eventAction: 'AUTH_LOGIN_SUCCESS',
        channel: 'WEB',
        resourceKind: 'auth_feishu_h5_sso',
        permHash: refreshPayload.permHash,
        decision: 'ALLOW',
        detail: {
          providerId: 'feishu',
          via: 'feishu_h5_sso',
          ...(flow ? { flow } : {}),
          sessionId: session.sessionId,
        },
      });

      const response: AuthFeishuH5LoginResponse = {
        ok: true,
        user: effectiveUser,
        session: {
          ...toSessionView(session),
          permHash: refreshPayload.permHash,
        },
        accessToken: refreshPayload.accessToken,
        tokenType: refreshPayload.tokenType,
        expiresIn: refreshPayload.expiresIn,
        securityEpoch: refreshPayload.securityEpoch,
        permHash: refreshPayload.permHash,
        policyRevision: refreshPayload.policyRevision,
      };

      sendJson(res, 200, response, {
        'set-cookie': buildSessionSetCookie(session.sessionId),
      });
      return;
    }

    if (path === '/api/auth/guest' || path === '/api/auth/guest/login') {
      sendError(res, 403, 'FORBIDDEN', 'Guest login is disabled');
      return;
    }

    const authLoginMatch =
      method === 'GET' ? /^\/api\/auth\/([^/]+)\/login$/.exec(path) : null;
    if (authLoginMatch) {
      const targetProvider = parseAuthProviderParam(authLoginMatch[1]!, knownAuthProviderIds);
      if (!targetProvider) {
        sendError(res, 404, 'SLICE_NOT_FOUND', `Route ${method} ${path} not found`);
        return;
      }
      if (!ensureProviderActive(res, targetProvider, activeProviderId, undefined, mockLoginAllowed)) {
        return;
      }
      if (!provider.buildAuthorizeUrl && !provider.buildAuthorizeUrlAsync) {
        sendError(res, 503, 'AUTH_PROVIDER_UNAVAILABLE', 'Identity provider cannot initiate login');
        return;
      }

      const returnTo = sanitizeReturnTo(parsedUrl.searchParams.get('returnTo'));
      const personaId =
        targetProvider === 'mock'
          ? parsedUrl.searchParams.get('persona')?.trim() || undefined
          : undefined;
      const rawPrompt = parsedUrl.searchParams.get('prompt');
      const promptParam: 'consent' | 'login' | 'select_account' | undefined =
        targetProvider !== 'mock' &&
        (rawPrompt === 'consent' || rawPrompt === 'login' || rawPrompt === 'select_account')
          ? rawPrompt
          : undefined;
      if (
        targetProvider === 'mock' &&
        personaId &&
        isMockProvider(provider) &&
        !provider.resolvePersonaIdentity(personaId)
      ) {
        sendError(res, 400, 'AUTH_REQUIRED', 'Unknown synthetic persona');
        return;
      }

      const configuredRedirectUri =
        targetProvider === 'feishu'
          ? (authConfig.feishu?.redirectUri ?? provider.redirectUri)
          : targetProvider === 'oidc'
            ? (authConfig.oidc?.redirectUri ?? provider.redirectUri)
            : provider.redirectUri;
      const resolvedRedirect = resolveOAuthRedirectUri({
        req,
        providerId: targetProvider,
        allowedOrigins: authConfig.allowedOrigins,
        cookieSecure: authConfig.cookieSecure,
        configuredRedirectUri,
        configuredFeishuRedirectUri: authConfig.feishu?.redirectUri,
      });
      if (!resolvedRedirect.ok) {
        sendError(res, resolvedRedirect.statusCode, resolvedRedirect.code, 'Request origin rejected');
        return;
      }
      const redirectUri = resolvedRedirect.redirectUri;

      const codeVerifier = generateCodeVerifier();
      const codeChallenge = deriveCodeChallengeS256(codeVerifier);
      const nonce = targetProvider !== 'mock' ? generateOidcNonce() : undefined;
      const tx = await oauthStore.create({
        providerId: targetProvider,
        returnTo,
        codeVerifier,
        codeChallenge,
        redirectUri,
        ...(nonce !== undefined ? { nonce } : {}),
        personaId,
        nowMs: nowMs(),
      });

      let authorizeUrl: string;
      try {
        const authParams = {
          state: tx.state,
          codeChallenge,
          redirectUri,
          ...(nonce !== undefined ? { nonce } : {}),
          personaId,
          ...(promptParam ? { prompt: promptParam } : {}),
        };
        authorizeUrl = provider.buildAuthorizeUrlAsync
          ? await provider.buildAuthorizeUrlAsync(authParams)
          : provider.buildAuthorizeUrl!(authParams);
      } catch {
        await oauthStore.consume(tx.state, tx.bindToken, nowMs());
        sendError(res, 503, 'AUTH_PROVIDER_UNAVAILABLE', 'Failed to construct authorization URL');
        return;
      }

      res.writeHead(302, {
        location: authorizeUrl,
        'set-cookie': buildOauthTxSetCookie(tx.bindToken),
        'cache-control': 'no-store',
      });
      res.end();
      return;
    }

    const authCallbackMatch =
      method === 'GET' ? /^\/api\/auth\/([^/]+)\/callback$/.exec(path) : null;
    if (authCallbackMatch) {
      const targetProvider = parseAuthProviderParam(authCallbackMatch[1]!, knownAuthProviderIds);
      if (!targetProvider) {
        sendError(res, 404, 'SLICE_NOT_FOUND', `Route ${method} ${path} not found`);
        return;
      }

      const clearTxCookie = buildClearOauthTxCookie();
      const clearTxHeader = { 'set-cookie': clearTxCookie };
      if (!ensureProviderActive(res, targetProvider, activeProviderId, clearTxHeader, mockLoginAllowed)) {
        return;
      }

      const cookies = parseCookieHeader(req.headers.cookie);
      const bindToken = cookies[oauthTxCookieName] ?? '';
      const state = parsedUrl.searchParams.get('state') ?? '';
      const errorParam = parsedUrl.searchParams.get('error');

      const executeCallback = async (): Promise<CallbackOutcome> => {
        const callbackStartedAt = nowMs();
        const stageRecords: Array<readonly [string, number]> = [];
        let timingEmitted = false;
        const recordStage = (stage: string, startedAtMs: number): void => {
          stageRecords.push([stage, Math.max(0, nowMs() - startedAtMs)]);
        };
        const formatMs = (ms: number): string =>
          Number.isFinite(ms) ? Math.max(0, ms).toFixed(1) : '0.0';
        const resolveBrowserFrontendOrigin = (fallbackRedirectUri?: string): string =>
          resolveFrontendOriginFromCallback(
            req,
            fallbackRedirectUri ??
              authConfig.feishu?.redirectUri ??
              authConfig.oidc?.redirectUri ??
              authConfig.allowedOrigins[0] ??
              '',
          );
        const buildHeaders = (
          base?: Record<string, string | string[]>,
        ): Record<string, string | string[]> => {
          const totalMs = Math.max(0, nowMs() - callbackStartedAt);
          const serverTiming = [...stageRecords, ['total', totalMs] as const]
            .map(([stage, ms]) => `${stage};dur=${formatMs(ms)}`)
            .join(', ');
          return { ...(base ?? {}), 'server-timing': serverTiming };
        };
        const emitTiming = (outcomeLabel: string): void => {
          if (timingEmitted) {
            return;
          }
          timingEmitted = true;
          const totalMs = Math.max(0, nowMs() - callbackStartedAt);
          const stagesMs: Record<string, number> = {};
          for (const [stage, ms] of stageRecords) {
            stagesMs[stage] = Number(formatMs(ms));
          }
          console.info(
            JSON.stringify({
              event: 'auth_callback_timing',
              env: resolveRuntimeEnv(process.env),
              provider: targetProvider,
              outcome: outcomeLabel,
              stagesMs,
              totalMs: Number(formatMs(totalMs)),
            }),
          );
        };
        const errorOutcome = (
          statusCode: number,
          code: ErrorCode,
          message: string,
          action?: 'PURGE_LOCAL_CACHE' | 'REAUTHENTICATE' | 'RELOAD_POLICY',
        ): CallbackOutcome => ({
          kind: 'error',
          statusCode,
          code,
          message,
          ...(action ? { action } : {}),
          headers: buildHeaders(clearTxHeader),
        });
        const invalidStateOutcome = async (
          reason: 'invalid_oauth_state' | 'missing_oauth_params',
        ): Promise<CallbackOutcome> => {
          emitTiming(reason);
          if (isBrowserHtmlNavigation(req)) {
            let hasActiveSession = false;
            if (parseCookieHeader(req.headers.cookie)[sessionCookieName]) {
              try {
                const authed = await authenticateWithControlPlane(req);
                hasActiveSession = authed.auth.ok && !isGuestSession(authed.auth.session);
              } catch {
                hasActiveSession = false;
              }
            }
            const frontendOrigin = resolveBrowserFrontendOrigin();
            return {
              kind: 'redirect',
              statusCode: 302,
              location: hasActiveSession
                ? `${frontendOrigin}/`
                : `${frontendOrigin}/login?auth_error=login_incomplete`,
              setCookies: [clearTxCookie],
              headers: buildHeaders(),
            };
          }
          return {
            kind: 'error',
            statusCode: 400,
            code: 'INVALID_OAUTH_STATE',
            message:
              reason === 'missing_oauth_params'
                ? 'Missing OAuth callback parameters'
                : 'Invalid or expired OAuth state',
            headers: buildHeaders(clearTxHeader),
          };
        };
        const browserFriendlyRedirect = (
          location: string,
          outcomeLabel: string,
        ): CallbackOutcome => {
          emitTiming(outcomeLabel);
          return {
            kind: 'redirect',
            statusCode: 302,
            location,
            setCookies: [clearTxCookie],
            headers: buildHeaders(),
          };
        };

        if (errorParam !== null) {
          const txStartedAt = nowMs();
          const tx = await oauthStore.consume(state, bindToken, nowMs());
          recordStage('oauth_state', txStartedAt);
          if (!tx || tx.providerId !== targetProvider) {
            return await invalidStateOutcome('invalid_oauth_state');
          }
          const safeError = errorParam.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'oauth_error';
          emitTiming('oauth_error');
          return {
            kind: 'redirect',
            statusCode: 302,
            location: `/?auth_error=${encodeURIComponent(safeError)}`,
            setCookies: [clearTxCookie],
            headers: buildHeaders(),
          };
        }

        const code = parsedUrl.searchParams.get('code') ?? '';
        if (!code || !state || !bindToken) {
          return await invalidStateOutcome('missing_oauth_params');
        }

        const txStartedAt = nowMs();
        const tx = await oauthStore.consume(state, bindToken, nowMs());
        recordStage('oauth_state', txStartedAt);
        if (!tx || tx.providerId !== targetProvider) {
          return await invalidStateOutcome('invalid_oauth_state');
        }

        try {
          const exchangeStartedAt = nowMs();
          const exchangeOptions: AuthCodeExchangeOptions = {
            ...(tx.nonce !== undefined ? { expectedNonce: tx.nonce } : {}),
            timing: {
              record: (stage: string, durationMs: number) => {
                stageRecords.push([stage, Math.max(0, durationMs)]);
              },
            },
          };
          const exchangePromise = (async (): Promise<AuthExchangeResult | null> => {
            if (typeof provider.exchangeAuthCodeForSession === 'function') {
              return provider.exchangeAuthCodeForSession(
                code,
                tx.redirectUri,
                tx.codeVerifier,
                exchangeOptions,
              );
            }
            if (provider.exchangeAuthCode) {
              return {
                user: await provider.exchangeAuthCode(code, tx.redirectUri, tx.codeVerifier),
              };
            }
            return null;
          })();
          let exchangeResult: AuthExchangeResult | null;
          try {
            exchangeResult = await exchangePromise;
          } finally {
            recordStage('identity_exchange', exchangeStartedAt);
          }

          if (!exchangeResult) {
            emitTiming('provider_unavailable');
            return errorOutcome(
              503,
              'AUTH_PROVIDER_UNAVAILABLE',
              'Identity provider cannot exchange code',
            );
          }

          const epochStartedAt = nowMs();
          const epochState = await syncControlPlaneEpoch();
          recordStage('control_plane_epoch', epochStartedAt);

          const orgStartedAt = nowMs();
          const resolvedIdentity = orgSyncService.resolveEffectiveIdentity(exchangeResult.user);
          recordStage('org_resolve', orgStartedAt);
          if (!resolvedIdentity.allowed) {
            emitTiming('org_user_inactive');
            return errorOutcome(
              403,
              'SESSION_REVOKED',
              'User account is inactive in organization directory',
              'PURGE_LOCAL_CACHE',
            );
          }

          const enforcementStartedAt = nowMs();
          const enforcementConfig = await loadLoginEnforcementConfig();
          recordStage('enforcement_config', enforcementStartedAt);

          const rbacStartedAt = nowMs();
          const resolvedLoginAdmin = await resolveIdentityWithRbacAdmin(resolvedIdentity.identity, {
            preloadedConfig: enforcementConfig,
          });
          recordStage('rbac_resolve', rbacStartedAt);
          if (epochState.killSwitchActive && !resolvedLoginAdmin.isAdmin) {
            emitTiming('kill_switch_active');
            return errorOutcome(
              403,
              'KILL_SWITCH_ACTIVE',
              'Emergency kill-switch is active; non-admin login is temporarily disabled',
              'PURGE_LOCAL_CACHE',
            );
          }

          const allowlistStartedAt = nowMs();
          const allowlistAllowed =
            !enforcementConfig ||
            checkLoginAllowedForUser(resolvedIdentity.identity, enforcementConfig);
          recordStage('allowlist_check', allowlistStartedAt);
          if (!allowlistAllowed) {
            await auditLogger.logEvent({
              actorUserId: resolvedIdentity.identity.userId,
              eventAction: 'LOGIN_ALLOWLIST_DENIED',
              channel: 'WEB',
              resourceKind: 'auth_login_allowlist',
              permHash: null,
              decision: 'DENY',
              detail: {
                providerId: tx.providerId,
                reason: 'excluded_by_login_allowlist',
              },
            });
            emitTiming('login_not_allowed');
            const frontendOrigin = resolveFrontendOriginFromCallback(req, tx.redirectUri);
            return {
              kind: 'redirect',
              statusCode: 302,
              location: `${frontendOrigin}/login?auth_error=login_not_allowed`,
              setCookies: [clearTxCookie],
              headers: buildHeaders(),
            };
          }

          const currentTimeMs = nowMs();
          const enrichStartedAt = nowMs();
          const enrichedCallbackIdentity =
            tx.providerId === 'feishu'
              ? await enrichOrgUserFeishuUserIdOnLogin(
                  resolvedIdentity.identity,
                  exchangeResult.user,
                )
              : resolvedIdentity.identity;
          recordStage('identity_enrich', enrichStartedAt);

          const sessionStartedAt = nowMs();
          const session = sessionStore.createSession({
            providerId: tx.providerId,
            user: enrichedCallbackIdentity,
            ttlMs: authConfig.sessionTtlSeconds * 1000,
            nowMs: currentTimeMs,
          });
          recordBrowserSessionLabel(session.sessionId, req.headers['user-agent']);

          if (exchangeResult.upstreamTokens) {
            sessionStore.setUpstreamTokens(session.sessionId, {
              ...exchangeResult.upstreamTokens,
              tokenVersion: 1,
            });
          }
          recordStage('session_create', sessionStartedAt);

          const persistStartedAt = nowMs();
          await sessionBridge?.flush();
          recordStage('session_persist', persistStartedAt);

          emitTiming('success');
          return {
            kind: 'redirect',
            statusCode: 302,
            location: sanitizeReturnTo(tx.returnTo),
            setCookies: [buildSessionSetCookie(session.sessionId), clearTxCookie],
            headers: buildHeaders(),
            replayable: true,
          };
        } catch (err) {
          if (
            err instanceof OidcAuthError &&
            (err.code === 'OIDC_TOKEN_INVALID' || err.code === 'OIDC_AUTH_CODE_REJECTED')
          ) {
            if (isBrowserHtmlNavigation(req)) {
              const frontendOrigin = resolveFrontendOriginFromCallback(req, tx.redirectUri);
              return browserFriendlyRedirect(
                `${frontendOrigin}/login?auth_error=login_incomplete`,
                'code_rejected',
              );
            }
            emitTiming('code_rejected');
            return errorOutcome(
              401,
              'AUTH_REQUIRED',
              'Identity provider token or authorization code rejected',
            );
          }
          if (err instanceof FeishuAuthCodeRejectedError) {
            if (isBrowserHtmlNavigation(req)) {
              const frontendOrigin = resolveFrontendOriginFromCallback(req, tx.redirectUri);
              return browserFriendlyRedirect(
                `${frontendOrigin}/login?auth_error=login_incomplete`,
                'code_rejected',
              );
            }
            emitTiming('code_rejected');
            return errorOutcome(
              503,
              'AUTH_PROVIDER_UNAVAILABLE',
              'Identity provider authentication failed',
            );
          }
          if (isBrowserHtmlNavigation(req)) {
            const frontendOrigin = resolveFrontendOriginFromCallback(req, tx.redirectUri);
            return browserFriendlyRedirect(
              `${frontendOrigin}/login?auth_error=sso_unavailable`,
              'upstream_error',
            );
          }
          emitTiming('upstream_error');
          return errorOutcome(
            503,
            'AUTH_PROVIDER_UNAVAILABLE',
            'Identity provider authentication failed',
          );
        }
      };

      // Same-replica idempotency: coalesce concurrent duplicate callbacks and short-TTL
      // replay of the exact completed response for the same state + bind cookie. OAuth state
      // remains single-use (consumed by oauthStore before any exchange).
      const replayKey =
        state && bindToken
          ? createHash('sha256')
              .update(`${targetProvider}\n${state}\n${bindToken}`)
              .digest('hex')
          : '';
      const callbackState = getCallbackRouteState(rt);
      if (replayKey) {
        const inFlight = callbackState.inFlight.get(replayKey);
        if (inFlight) {
          writeCallbackOutcome(res, await inFlight);
          return;
        }
        const cached = callbackState.completed.get(replayKey);
        if (cached) {
          if (cached.expiresAtMs > nowMs()) {
            writeCallbackOutcome(res, cached.outcome);
            return;
          }
          callbackState.completed.delete(replayKey);
        }
      }
      let settleInFlight: ((outcome: CallbackOutcome) => void) | undefined;
      const inFlightPromise = replayKey
        ? new Promise<CallbackOutcome>((resolve) => {
            settleInFlight = resolve;
          })
        : undefined;
      if (replayKey && inFlightPromise) {
        callbackState.inFlight.set(replayKey, inFlightPromise);
      }
      let outcome: CallbackOutcome;
      try {
        outcome = await executeCallback();
      } catch {
        outcome = {
          kind: 'error',
          statusCode: 503,
          code: 'AUTH_PROVIDER_UNAVAILABLE',
          message: 'Identity provider authentication failed',
          headers: clearTxHeader,
        };
      }
      if (replayKey && outcome.kind === 'redirect' && outcome.replayable) {
        rememberCompletedCallback(callbackState, replayKey, outcome, nowMs());
      }
      settleInFlight?.(outcome);
      if (replayKey) {
        callbackState.inFlight.delete(replayKey);
      }
      writeCallbackOutcome(res, outcome);
      return;
    }

    if (method === 'POST' && path === '/api/auth/mock/login') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      if (activeProviderId !== 'mock' || !mockLoginAllowed || !isMockProvider(provider)) {
        sendError(
          res,
          403,
          'MOCK_LOGIN_DISABLED',
          activeProviderId !== 'mock'
            ? 'Mock login is disabled when non-mock provider is active'
            : 'Mock login is disabled in this environment',
        );
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'AUTH_REQUIRED', 'Invalid JSON request body');
        return;
      }

      const personaId = typeof body.personaId === 'string' ? body.personaId.trim() : '';
      const identity = personaId ? provider.resolvePersonaIdentity(personaId) : null;
      if (!identity) {
        sendError(res, 400, 'AUTH_REQUIRED', 'Unknown synthetic persona');
        return;
      }

      const epochState = await syncControlPlaneEpoch();
      const resolvedIdentity = orgSyncService.resolveEffectiveIdentity(identity);
      if (!resolvedIdentity.allowed) {
        sendError(
          res,
          403,
          'SESSION_REVOKED',
          'User account is inactive in organization directory',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      const enforcementConfig = await loadLoginEnforcementConfig();
      const resolvedLoginAdmin = await resolveIdentityWithRbacAdmin(resolvedIdentity.identity, {
        preloadedConfig: enforcementConfig,
      });
      if (epochState.killSwitchActive && !resolvedLoginAdmin.isAdmin) {
        sendError(
          res,
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active; non-admin login is temporarily disabled',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      if (enforcementConfig && !checkLoginAllowedForUser(resolvedIdentity.identity, enforcementConfig)) {
        await auditLogger.logEvent({
          actorUserId: resolvedIdentity.identity.userId,
          eventAction: 'LOGIN_ALLOWLIST_DENIED',
          channel: 'WEB',
          resourceKind: 'auth_login_allowlist',
          permHash: null,
          decision: 'DENY',
          detail: {
            providerId: 'mock',
            personaId,
            reason: 'excluded_by_login_allowlist',
          },
        });
        sendError(
          res,
          403,
          'LOGIN_NOT_ALLOWED',
          'Your account is not in the permitted login allowlist',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      const session = sessionStore.createSession({
        providerId: 'mock',
        user: resolvedIdentity.identity,
        ttlMs: authConfig.sessionTtlSeconds * 1000,
        nowMs: nowMs(),
      });
      recordBrowserSessionLabel(session.sessionId, req.headers['user-agent']);

      await sessionBridge?.flush();

      const refreshPayload = mintRefreshPayload(
        session,
        resolvedLoginAdmin.isAssignedAdmin ? resolvedLoginAdmin.identity : undefined,
        epochState.policyRevision,
      );
      const response: AuthMockLoginResponse = {
        ...refreshPayload,
        session: {
          ...toSessionView(session),
          permHash: refreshPayload.permHash,
        },
        returnTo: sanitizeReturnTo(typeof body.returnTo === 'string' ? body.returnTo : '/'),
      };

      sendJson(res, 200, response, {
        'set-cookie': buildSessionSetCookie(session.sessionId),
      });
      return;
    }

    if (method === 'POST' && path === '/api/auth/logout') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      await ensureHydrated();

      const sidsToRevoke = new Set<string>();
      const cookies = parseCookieHeader(req.headers.cookie);
      const cookieSid = verifySessionCookieValue(
        cookies[sessionCookieName],
        authConfig.sessionSecret,
      );
      if (cookieSid) {
        sidsToRevoke.add(cookieSid);
      }

      const authHeader = req.headers.authorization;
      if (typeof authHeader === 'string') {
        const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
        if (match?.[1]) {
          const verified = verifyAccessJwt(
            match[1],
            authConfig.sessionSecret,
            Math.floor(nowMs() / 1000),
          );
          if (verified.ok) {
            sidsToRevoke.add(verified.claims.sid);
          }
        }
      }

      const unhydratedOrDirectSids: string[] = [];
      for (const sid of sidsToRevoke) {
        sessionBrowserLabelById.delete(sid);
        const revokedInMem = sessionStore.revokeSession(sid, 'USER_LOGOUT');
        if (!revokedInMem || !sessionBridge) {
          unhydratedOrDirectSids.push(sid);
        }
      }
      await sessionBridge?.flush();
      for (const sid of unhydratedOrDirectSids) {
        await controlPlaneStore.revokeSession(sid, 'USER_LOGOUT');
      }

      const payload: AuthLogoutResponse = {
        ok: true,
        action: 'PURGE_LOCAL_CACHE',
      };
      sendJson(res, 200, payload, {
        'set-cookie': [buildClearSessionCookie(), buildClearOauthTxCookie()],
      });
      return;
    }

    if (method === 'GET' && path === '/api/auth/session') {
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }

      const effective = orgSyncService.resolveEffectiveIdentity(authed.session.user);
      if (!effective.allowed) {
        sessionStore.revokeUserSessions(authed.session.user.userId);
        await controlPlaneStore.revokeUserSessions(
          authed.session.user.userId,
          'ORG_USER_INACTIVE',
        );
        await sessionBridge?.flush();
        sendError(
          res,
          403,
          'SESSION_REVOKED',
          'User account is inactive in organization directory',
          'PURGE_LOCAL_CACHE',
          { 'set-cookie': [buildClearSessionCookie(), buildClearOauthTxCookie()] },
        );
        return;
      }

      const isGuest = isGuestSession(authed.session);
      const rbacResolved = isGuest
        ? { identity: effective.identity }
        : await resolveIdentityWithRbacAdmin(effective.identity);
      const refreshed = mintRefreshPayload(
        authed.session,
        isGuest ? undefined : rbacResolved.identity,
        authed.epochState.policyRevision,
      );
      const sessionView = toSessionView(authed.session);
      const payload: AuthSessionResponse & {
        readonly accessToken: string;
        readonly tokenType: 'Bearer';
        readonly expiresIn: number;
      } = {
        ok: true,
        user: rbacResolved.identity,
        session: isGuest
          ? sessionView
          : {
              ...sessionView,
              permHash: refreshed.permHash,
            },
        policyRevision: authed.epochState.policyRevision,
        accessToken: refreshed.accessToken,
        tokenType: refreshed.tokenType,
        expiresIn: refreshed.expiresIn,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && path === '/api/auth/sessions') {
      res.setHeader('Vary', 'Cookie, Authorization');
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }
      if (isGuestSession(authed.session)) {
        sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const effective = orgSyncService.resolveEffectiveIdentity(authed.session.user);
      if (!effective.allowed) {
        sessionStore.revokeUserSessions(authed.session.user.userId);
        await controlPlaneStore.revokeUserSessions(
          authed.session.user.userId,
          'ORG_USER_INACTIVE',
        );
        await sessionBridge?.flush();
        sendError(
          res,
          403,
          'SESSION_REVOKED',
          'User account is inactive in organization directory',
          'PURGE_LOCAL_CACHE',
          {
            vary: 'Cookie, Authorization',
            'set-cookie': [buildClearSessionCookie(), buildClearOauthTxCookie()],
          },
        );
        return;
      }

      await sessionBridge?.flush();
      const currentTimeMs = nowMs();
      const currentEpoch = authed.epochState.globalEpoch;
      const currentSessionId = authed.session.sessionId;
      const userId = authed.session.user.userId;

      interface SessionCandidate {
        readonly sessionId: string;
        readonly clientType: 'WEB' | 'MCP';
        readonly status: 'active' | 'revoked';
        readonly isGuest: boolean;
        readonly securityEpoch: number;
        readonly createdAtMs: number;
        readonly expiresAtMs: number;
      }

      const candidates = new Map<string, SessionCandidate>();
      const persisted = await controlPlaneStore.listUserSessions(userId);
      for (const record of persisted) {
        const live = sessionStore.getSession(record.sessionId);
        candidates.set(record.sessionId, {
          sessionId: record.sessionId,
          clientType: live?.clientType ?? record.clientType ?? 'WEB',
          status: live?.status === 'revoked' || record.status === 'revoked' ? 'revoked' : 'active',
          isGuest: Boolean(live?.user.isGuest ?? record.user.isGuest),
          securityEpoch: live?.securityEpoch ?? record.securityEpoch,
          createdAtMs: live?.createdAtMs ?? record.createdAtMs,
          expiresAtMs: Math.max(live?.expiresAtMs ?? 0, record.expiresAtMs),
        });
      }

      if (typeof sessionStore.listActiveSessions === 'function') {
        for (const live of sessionStore.listActiveSessions()) {
          if (live.user.userId !== userId) {
            continue;
          }
          if (!candidates.has(live.sessionId)) {
            candidates.set(live.sessionId, {
              sessionId: live.sessionId,
              clientType: live.clientType ?? 'WEB',
              status: live.status,
              isGuest: Boolean(live.user.isGuest),
              securityEpoch: live.securityEpoch,
              createdAtMs: live.createdAtMs,
              expiresAtMs: live.expiresAtMs,
            });
          }
        }
      }

      const activeEntries: Array<{
        readonly item: AccountSessionItem;
        readonly createdAtMs: number;
      }> = [];

      for (const entry of candidates.values()) {
        if (
          entry.status !== 'active' ||
          entry.isGuest ||
          entry.expiresAtMs <= currentTimeMs ||
          entry.securityEpoch < currentEpoch
        ) {
          continue;
        }
        const kind: AccountSessionKind = entry.clientType === 'MCP' ? 'mcp' : 'browser';
        if (kind === 'mcp' && !rt.aiEnabled) {
          continue;
        }
        const isCurrent = entry.sessionId === currentSessionId;
        let label: string;
        if (kind === 'mcp') {
          const upstream =
            sessionStore.getUpstreamTokens(entry.sessionId) ??
            (await controlPlaneStore.getUpstreamTokens(entry.sessionId));
          const meta = upstream ? parseMcpClientMetadata(upstream.accessToken) : null;
          label = formatMcpSessionLabel(meta?.clientId);
        } else {
          label =
            sessionBrowserLabelById.get(entry.sessionId) ??
            (isCurrent ? extractBrowserLabel(req.headers['user-agent']) : '浏览器');
        }
        activeEntries.push({
          createdAtMs: entry.createdAtMs,
          item: {
            sessionId: entry.sessionId,
            kind,
            label,
            isCurrent,
            createdAt: new Date(entry.createdAtMs).toISOString(),
            expiresAt: new Date(entry.expiresAtMs).toISOString(),
          },
        });
      }

      activeEntries.sort((a, b) => {
        if (a.item.isCurrent !== b.item.isCurrent) {
          return a.item.isCurrent ? -1 : 1;
        }
        if (b.createdAtMs !== a.createdAtMs) {
          return b.createdAtMs - a.createdAtMs;
        }
        return b.item.sessionId.localeCompare(a.item.sessionId);
      });

      const payload: AccountSessionsResponse = {
        ok: true,
        sessions: activeEntries.map((entry) => entry.item),
      };
      sendJson(res, 200, payload, { vary: 'Cookie, Authorization' });
      return;
    }

    if (method === 'POST' && path === '/api/auth/sessions/revoke') {
      res.setHeader('Vary', 'Cookie, Authorization');
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }
      if (isGuestSession(authed.session)) {
        sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_SESSION_REQUEST', 'Invalid request body', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const targetSessionId =
        typeof body.sessionId === 'string' && body.sessionId.trim().length > 0
          ? body.sessionId.trim()
          : '';
      if (!targetSessionId) {
        sendError(res, 400, 'INVALID_SESSION_REQUEST', 'Missing sessionId', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      await sessionBridge?.flush();
      const inMem = sessionStore.getSession(targetSessionId);
      const persisted = inMem ? null : await controlPlaneStore.getSession(targetSessionId);
      if (!inMem && !persisted) {
        sendError(res, 404, 'SESSION_NOT_FOUND', 'Session not found', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const targetUserId = inMem?.user.userId ?? persisted?.userId;
      if (!targetUserId || targetUserId !== authed.session.user.userId) {
        await auditLogger.logEvent({
          actorUserId: authed.session.user.userId,
          targetUserId: targetUserId ?? null,
          eventAction: 'SESSION_REVOKE_DENIED',
          channel: 'WEB',
          resourceKind: 'auth_session',
          permHash: authed.session.permHash,
          decision: 'DENY',
          detail: { sessionId: targetSessionId, reason: 'ownership_mismatch' },
        });
        sendError(res, 403, 'FORBIDDEN', 'Cannot revoke another user session', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const currentTimeMs = nowMs();
      const targetStatus = inMem?.status ?? persisted?.status;
      const targetExpiresAtMs = inMem?.expiresAtMs ?? persisted?.expiresAtMs ?? 0;
      const targetSecurityEpoch = inMem?.securityEpoch ?? persisted?.securityEpoch ?? 0;
      if (
        targetStatus !== 'active' ||
        targetExpiresAtMs <= currentTimeMs ||
        targetSecurityEpoch < authed.epochState.globalEpoch
      ) {
        sendError(res, 404, 'SESSION_NOT_FOUND', 'Session is not active', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const targetClientType = inMem?.clientType ?? persisted?.clientType ?? 'WEB';
      const revokedCurrent = targetSessionId === authed.session.sessionId;

      const memRevoked = sessionStore.revokeSession(targetSessionId, 'USER_REVOKED');
      await sessionBridge?.flush();
      if (!memRevoked || !sessionBridge) {
        await controlPlaneStore.revokeSession(targetSessionId, 'USER_REVOKED');
      }
      sessionBrowserLabelById.delete(targetSessionId);

      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        targetUserId,
        eventAction: targetClientType === 'MCP' ? 'MCP_SESSION_REVOKED' : 'WEB_SESSION_REVOKED',
        channel: targetClientType === 'MCP' ? 'MCP' : 'WEB',
        resourceKind: targetClientType === 'MCP' ? 'mcp_session' : 'web_session',
        permHash: authed.session.permHash,
        decision: 'ALLOW',
        detail: {
          sessionId: targetSessionId,
          kind: targetClientType === 'MCP' ? 'mcp' : 'browser',
          revokedCurrent,
          via: 'account_settings',
        },
      });

      const payload: AccountSessionRevokeResponse = {
        ok: true,
        revokedCurrent,
      };
      sendJson(
        res,
        200,
        payload,
        revokedCurrent
          ? {
              vary: 'Cookie, Authorization',
              'set-cookie': [buildClearSessionCookie(), buildClearOauthTxCookie()],
            }
          : { vary: 'Cookie, Authorization' },
      );
      return;
    }

    if (method === 'POST' && path === '/api/auth/refresh') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const epochState = await syncControlPlaneEpoch();
      const currentTimeMs = nowMs();
      const cookies = parseCookieHeader(req.headers.cookie);
      const rawCookie = cookies[sessionCookieName];
      const cookieSid = verifySessionCookieValue(rawCookie, authConfig.sessionSecret);
      if (!cookieSid) {
        sendError(res, 401, 'AUTH_REQUIRED', 'Valid session cookie required for token refresh');
        return;
      }

      let jwtClaims: AuthJwtClaims | undefined;
      const authHeader = req.headers.authorization;
      if (typeof authHeader === 'string') {
        const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
        if (match?.[1]) {
          const verified = verifyAccessJwt(
            match[1],
            authConfig.sessionSecret,
            Math.floor(currentTimeMs / 1000),
          );
          if (verified.ok) {
            if (verified.claims.sid !== cookieSid) {
              sendError(res, 401, 'AUTH_REQUIRED', 'Session credentials do not match');
              return;
            }
            jwtClaims = verified.claims;
          }
        }
      }

      const clearCookieHeaders: Record<string, string[]> = {
        'set-cookie': [buildClearSessionCookie(), buildClearOauthTxCookie()],
      };

      let session = sessionStore.getSession(cookieSid);
      if (!session) {
        const persisted = await controlPlaneStore.getSession(cookieSid);
        if (
          persisted?.clientType === 'MCP' ||
          persisted?.user.isGuest === true ||
          persisted?.user.userId === GUEST_USER_ID
        ) {
          sendError(res, 401, 'AUTH_REQUIRED', 'Session not found', undefined, clearCookieHeaders);
          return;
        }
        const persistedRevoked = persisted?.status === 'revoked';
        const persistedStale =
          persisted !== null && persisted.securityEpoch < epochState.globalEpoch;
        const jwtStale =
          jwtClaims !== undefined && jwtClaims.ep !== epochState.globalEpoch;

        if (persistedRevoked || persistedStale || jwtStale) {
          sendError(
            res,
            403,
            epochState.killSwitchActive ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
            persistedStale || jwtStale ? 'Security epoch mismatch' : 'Session has been revoked',
            'PURGE_LOCAL_CACHE',
            clearCookieHeaders,
          );
          return;
        }

        if (persisted && persisted.status === 'active') {
          if (persisted.expiresAtMs <= currentTimeMs) {
            sendError(res, 401, 'AUTH_REQUIRED', 'Session expired');
            return;
          }
          if (persisted.securityEpoch !== epochState.globalEpoch) {
            sendError(
              res,
              403,
              epochState.killSwitchActive ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
              'Security epoch mismatch',
              'PURGE_LOCAL_CACHE',
              clearCookieHeaders,
            );
            return;
          }
          if (sessionBridge) {
            session = await sessionBridge.hydrateSession(persisted);
          } else {
            sendError(res, 401, 'AUTH_REQUIRED', 'Session not found');
            return;
          }
        } else {
          sendError(res, 401, 'AUTH_REQUIRED', 'Session not found');
          return;
        }
      }
      if (session.clientType === 'MCP' || isGuestSession(session)) {
        sendError(res, 401, 'AUTH_REQUIRED', 'Session not found', undefined, clearCookieHeaders);
        return;
      }
      if (session.status === 'revoked') {
        sendError(
          res,
          403,
          epochState.killSwitchActive ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
          'Session has been revoked',
          'PURGE_LOCAL_CACHE',
          clearCookieHeaders,
        );
        return;
      }
      if (session.expiresAtMs <= currentTimeMs) {
        sendError(res, 401, 'AUTH_REQUIRED', 'Session expired');
        return;
      }
      if (
        session.securityEpoch !== sessionStore.currentSecurityEpoch ||
        (jwtClaims !== undefined && jwtClaims.ep !== sessionStore.currentSecurityEpoch)
      ) {
        sendError(
          res,
          403,
          epochState.killSwitchActive ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
          'Security epoch mismatch',
          'PURGE_LOCAL_CACHE',
          clearCookieHeaders,
        );
        return;
      }
      const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(session.user);
      if (!effectiveIdentity.allowed) {
        sessionStore.revokeUserSessions(session.user.userId);
        await controlPlaneStore.revokeUserSessions(session.user.userId, 'ORG_USER_INACTIVE');
        await sessionBridge?.flush();
        sendError(
          res,
          403,
          'SESSION_REVOKED',
          'User account is inactive in organization directory',
          'PURGE_LOCAL_CACHE',
          clearCookieHeaders,
        );
        return;
      }
      const rbacRefresh = await resolveIdentityWithRbacAdmin(effectiveIdentity.identity);
      if (epochState.killSwitchActive && !rbacRefresh.isAdmin) {
        sendError(
          res,
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active',
          'PURGE_LOCAL_CACHE',
          clearCookieHeaders,
        );
        return;
      }
      if (!(await enforceLoginAllowlistForSession(res, session, clearCookieHeaders))) {
        return;
      }

      const nextExpiresAtMs = currentTimeMs + authConfig.sessionTtlSeconds * 1000;
      const cookieMaxAgeSec = isGuestSession(session)
        ? Math.max(1, Math.floor((session.expiresAtMs - currentTimeMs) / 1000))
        : authConfig.sessionTtlSeconds;
      if (!isGuestSession(session)) {
        sessionStore.extendSession(session.sessionId, nextExpiresAtMs);
        await sessionBridge?.flush();
      }

      sendJson(
        res,
        200,
        mintRefreshPayload(session, rbacRefresh.identity, epochState.policyRevision),
        {
          'set-cookie': buildSessionSetCookie(session.sessionId, cookieMaxAgeSec),
        },
      );
      return;
    }

    if (method === 'GET' && path === '/api/auth/heartbeat') {
      const { auth, epochState } = await authenticateWithControlPlane(req);
      const pointer = await readActivePointer();
      const dataVersion = pointer?.activeVersion ?? 'uninitialized';
      const effectiveEpoch = Math.max(epochState.globalEpoch, sessionStore.currentSecurityEpoch);

      const sendHeartbeatPurge = async (input: {
        readonly status: 'epoch_mismatch' | 'revoked';
        readonly reason: string;
        readonly permHash: string;
        readonly actorUserId: string | null;
        readonly sessionId: string | null;
        readonly sessionEpoch: number | null;
      }): Promise<void> => {
        await auditLogger.logEvent({
          actorUserId: input.actorUserId,
          eventAction: 'HEARTBEAT_PURGE',
          channel: 'WEB',
          resourceKind: 'auth_session',
          permHash: input.permHash === 'revoked' ? null : input.permHash,
          decision: 'PURGE',
          detail: {
            reason: input.reason,
            sessionId: input.sessionId,
            sessionEpoch: input.sessionEpoch,
            currentEpoch: effectiveEpoch,
          },
        });
        const purgePayload: HeartbeatResponse = {
          ok: false,
          status: input.status,
          dataVersion,
          permHash: input.permHash,
          securityEpoch: effectiveEpoch,
          action: 'PURGE_LOCAL_CACHE',
        };
        sendJson(res, 403, purgePayload, {
          'set-cookie': [buildClearSessionCookie(), buildClearOauthTxCookie()],
        });
      };

      if (!auth.ok) {
        const isEpochMismatch =
          Boolean(auth.epochMismatch) ||
          (auth.session !== undefined && auth.session.securityEpoch !== effectiveEpoch) ||
          (epochState.killSwitchActive && auth.code === 'SESSION_REVOKED');

        if (isEpochMismatch || auth.code === 'SESSION_REVOKED' || auth.code === 'KILL_SWITCH_ACTIVE') {
          if (auth.session && auth.session.status === 'active') {
            sessionStore.revokeSession(auth.session.sessionId);
            await controlPlaneStore.revokeSession(
              auth.session.sessionId,
              epochState.killSwitchActive ? 'KILL_SWITCH_ACTIVE' : 'HEARTBEAT_PURGE',
            );
            await sessionBridge?.flush();
          }
          await sendHeartbeatPurge({
            status: isEpochMismatch ? 'epoch_mismatch' : 'revoked',
            reason: epochState.killSwitchActive
              ? 'kill_switch_active'
              : isEpochMismatch
                ? 'epoch_mismatch'
                : 'session_revoked',
            permHash: isEpochMismatch ? (auth.session?.permHash ?? 'revoked') : 'revoked',
            actorUserId: auth.session?.user.userId ?? null,
            sessionId: auth.session?.sessionId ?? null,
            sessionEpoch: auth.session?.securityEpoch ?? null,
          });
          return;
        }
        sendAuthFailure(res, auth);
        return;
      }

      const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(auth.session.user);
      if (!effectiveIdentity.allowed) {
        sessionStore.revokeUserSessions(auth.session.user.userId);
        await controlPlaneStore.revokeUserSessions(
          auth.session.user.userId,
          'ORG_USER_INACTIVE',
        );
        await sessionBridge?.flush();
        await sendHeartbeatPurge({
          status: 'revoked',
          reason: effectiveIdentity.reason ?? 'user_inactive',
          permHash: 'revoked',
          actorUserId: auth.session.user.userId,
          sessionId: auth.session.sessionId,
          sessionEpoch: auth.session.securityEpoch,
        });
        return;
      }
      if (
        !(await enforceLoginAllowlistForSession(res, auth.session, {
          'set-cookie': [buildClearSessionCookie(), buildClearOauthTxCookie()],
        }))
      ) {
        return;
      }

      if (isGuestSession(auth.session) && parsedUrl.searchParams.get('simulateRevoked') === '1') {
        sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only');
        return;
      }

      const simulateRevoked =
        allowSimulateRevoked && parsedUrl.searchParams.get('simulateRevoked') === '1';
      if (simulateRevoked) {
        const revokedPayload: HeartbeatResponse = {
          ok: false,
          status: 'revoked',
          dataVersion,
          permHash: 'revoked',
          securityEpoch: effectiveEpoch,
          action: 'PURGE_LOCAL_CACHE',
        };
        sendJson(res, 403, revokedPayload);
        return;
      }

      const activePayload: HeartbeatResponse = {
        ok: true,
        status: 'active',
        dataVersion,
        permHash: auth.session.permHash,
        securityEpoch: auth.session.securityEpoch,
        policyRevision: epochState.policyRevision,
      };
      sendJson(res, 200, activePayload);
      return;
    }

    if (method === 'POST' && path === '/api/auth/simulate-revoked') {
      const { auth } = await authenticateWithControlPlane(req);
      if (auth.ok && isGuestSession(auth.session)) {
        sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only');
        return;
      }
      sendError(res, 404, 'SLICE_NOT_FOUND', `Route ${method} ${path} not found`);
      return;
    }

    if (method === 'GET' && path === '/api/auth/permissions') {
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }

      const isGuest = isGuestSession(authed.session);
      const effIdentityResult = isGuest
        ? { allowed: true as const, identity: authed.session.user }
        : orgSyncService.resolveEffectiveIdentity(authed.session.user);
      if (!effIdentityResult.allowed) {
        sendError(
          res,
          403,
          'SESSION_REVOKED',
          'User account is inactive in organization directory',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      const consistentPolicyRevision = authed.epochState.policyRevision;
      const { config: effectivePermsConfig, saved: savedPermsConfig } =
        await loadEffectivePermissionsConfig();

      const built = await buildEffectivePrincipal(authed.session, {
        preloadedPermissionsConfig: savedPermsConfig,
        policyRevision: consistentPolicyRevision,
      });
      if (!built.allowed) {
        sendError(
          res,
          403,
          'SESSION_REVOKED',
          'User account is inactive in organization directory',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      try {
        const authzResult = await permissionsAuthorizer.evaluateManifestAuthz(
          built.principal,
          domainSlices,
          domainColumnWhitelists,
          defaultMenus,
        );
        const catalog = getPermissionsCatalog();
        const dsPerms = extractPrincipalDataSourcePermissions(built.principal);

        const nextLayer2: Record<string, CompiledDuckDbWhere> = {};
        let anyLayer2ActiveExpr = false;
        for (const [targetKind, compiledWhere] of Object.entries(authzResult.layer2)) {
          const alreadyV3Compiled =
            cerbosService instanceof V3PermissionsPdp &&
            !cerbosService.hasDeclarativePolicyForResource(targetKind);
          const hasExpr = hasActiveDataSourceExpressions(dsPerms, {
            catalog,
            dataSourceCatalog: domainExtension.dataSourceCatalog,
            targetKind,
            layer: 'layer2_row',
          });
          if (hasExpr && !alreadyV3Compiled) {
            anyLayer2ActiveExpr = true;
            const intersected = compileEffectiveWhereWithDataSourceExpressions({
              baseWhere: compiledWhere,
              targetKind,
              layer: 'layer2_row',
              principal: built.principal,
            });
            nextLayer2[targetKind] =
              !intersected.allowed || intersected.sql.trim() === '1 = 0'
                ? { allowed: false, sql: '1 = 0', params: [] }
                : intersected;
          } else {
            if (hasExpr) {
              anyLayer2ActiveExpr = true;
            }
            nextLayer2[targetKind] = compiledWhere;
          }
        }

        const effectivePermsForAuth = extractInternalEffectivePermissions(built.principal);
        const isManagedNonAdminForAuth =
          Boolean(effectivePermsForAuth) &&
          !built.principal.roles.includes('platform_admin') &&
          built.principal.attr.custom?.isGuest !== true;

        const nextSlices = authzResult.slices.map((slice) => {
          const hasExpr = hasActiveDataSourceExpressions(dsPerms, {
            catalog,
            dataSourceCatalog: domainExtension.dataSourceCatalog,
            sliceName: slice.name,
            targetKind: slice.targetKind,
            layer: slice.layer,
          });
          const hasScoped = hasScopedDataSourcePolicy(dsPerms, {
            catalog,
            dataSourceCatalog: domainExtension.dataSourceCatalog,
            sliceName: slice.name,
            targetKind: slice.targetKind,
            layer: slice.layer,
            principal: built.principal,
          });
          const catalogHookDs = isManagedNonAdminForAuth
            ? findDataSourceCatalogHookForSlice(slice.name)
            : undefined;
          const catalogHookDenied =
            Boolean(catalogHookDs?.authorizeAccess) &&
            !catalogHookDs!.authorizeAccess!({
              principal: built.principal,
              effectivePermissions: effectivePermsForAuth,
            });
          const hasHookFilter = Boolean(catalogHookDs?.filterRowsByPrincipal) || catalogHookDenied;

          if (!hasExpr && !hasScoped && !hasHookFilter) {
            return slice;
          }
          if (slice.layer === 'layer2_row') {
            anyLayer2ActiveExpr = true;
          }
          if (catalogHookDenied) {
            return {
              ...slice,
              allowed: false,
              compiledWhere: { allowed: false, sql: '1 = 0', params: [] },
            };
          }
          const baseSliceWhere = authzResult.baseSliceWheres?.[slice.name] ?? slice.compiledWhere;
          const intersected = compileEffectiveWhereWithDataSourceExpressions({
            baseWhere: baseSliceWhere,
            targetKind: slice.targetKind,
            sliceName: slice.name,
            layer: slice.layer,
            principal: built.principal,
            forceDomainCompile: hasHookFilter,
          });
          const allowed = slice.allowed && intersected.allowed && intersected.sql.trim() !== '1 = 0';
          return {
            ...slice,
            allowed,
            compiledWhere: allowed ? intersected : { allowed: false, sql: '1 = 0', params: [] },
          };
        });

        let nextLayer1 = authzResult.layer1;
        if (
          !anyLayer2ActiveExpr &&
          hasActiveDataSourceExpressions(dsPerms, {
            catalog,
            dataSourceCatalog: domainExtension.dataSourceCatalog,
            layer: 'layer2_row',
          })
        ) {
          anyLayer2ActiveExpr = true;
        }
        if (anyLayer2ActiveExpr) {
          const layer2Entries = Object.values(nextLayer2);
          const anyLayer2SliceAllowed = nextSlices.some(
            (s) =>
              s.layer === 'layer2_row' &&
              s.allowed &&
              s.compiledWhere.allowed &&
              s.compiledWhere.sql.trim() !== '1 = 0',
          );
          const allLayer2Denied =
            !anyLayer2SliceAllowed &&
            layer2Entries.length > 0 &&
            layer2Entries.every((w) => !w.allowed || w.sql.trim() === '1 = 0');
          if (allLayer2Denied) {
            nextLayer1 = { ...nextLayer1, detailDrilldownScope: 'denied' };
          } else if (nextLayer1.detailDrilldownScope === 'all') {
            nextLayer1 = { ...nextLayer1, detailDrilldownScope: 'scoped' };
          }
        }

        // Re-verify org active status fail-closed after async authz evaluation and bind both
        // layer1/layer2/slices and embedded effectivePermissions to a single consistent policyRevision.
        const postAuthzIdentity = isGuest
          ? { allowed: true as const, identity: authed.session.user }
          : orgSyncService.resolveEffectiveIdentity(authed.session.user);
        if (!postAuthzIdentity.allowed) {
          sendError(
            res,
            403,
            'SESSION_REVOKED',
            'User account is inactive in organization directory',
            'PURGE_LOCAL_CACHE',
          );
          return;
        }
        const resolvedIdentity = postAuthzIdentity.identity;
        const isConfiguredAdmin = !isGuest && checkUserIsConfiguredAdmin(resolvedIdentity);
        const isAssignedAdmin =
          !isGuest &&
          hasAssignedPlatformAdminRole({
            identity: resolvedIdentity,
            config: effectivePermsConfig,
            orgStore,
          });
        const isAdmin =
          !isGuest &&
          (resolvedIdentity.roles.includes('platform_admin') ||
            isConfiguredAdmin ||
            isAssignedAdmin);
        const effectivePermissionsPayload: EffectivePermissionsResponse =
          resolveEffectivePermissions({
            identity: resolvedIdentity,
            config: effectivePermsConfig,
            catalog,
            orgStore,
            isAdmin,
            isGuest,
            permHash: authed.session.permHash,
            policyRevision: consistentPolicyRevision,
            isConfiguredAdmin,
          });

        const payload: AuthPermissionsResponse & {
          readonly effectivePermissions: EffectivePermissionsResponse;
        } = {
          ok: true,
          principalId: built.principal.id,
          roles: built.principal.roles,
          permHash: authed.session.permHash,
          permVersion: authed.session.permVersion,
          securityEpoch: authed.session.securityEpoch,
          policyRevision: consistentPolicyRevision,
          layer1: nextLayer1,
          layer2: nextLayer2,
          slices: nextSlices,
          effectivePermissions: effectivePermissionsPayload,
        };
        sendJson(res, 200, payload);
      } catch (error) {
        if (error instanceof CerbosUnavailableError) {
          sendError(res, 503, 'CERBOS_UNAVAILABLE', error.message);
          return;
        }
        if (error instanceof ManifestIntegrityError) {
          sendError(res, 503, 'MANIFEST_INTEGRITY_ERROR', error.message);
          return;
        }
        throw error;
      }
      return;
    }
    fellThrough = true;
  };

  await dispatch();
  return !fellThrough || res.headersSent || res.writableEnded;
}
