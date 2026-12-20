import { randomUUID } from 'node:crypto';

import {
  AuthUserIdentity,
  CerbosPrincipal,
  DeviceAuthorizationResponse,
  DeviceRevokeResponse,
  DeviceSessionsResponse,
  DeviceTokenResponse,
  DeviceVerifyDecisionResponse,
  DeviceVerifyLookupResponse,
  McpSessionSummary,
  McpToolDescriptorView,
  McpToolsListResponse,
} from '@local-bi/contracts';

import {
  generateDeviceCode,
  generateRefreshTokenSecret,
  generateUserCode,
  hashDeviceCode,
  hashRefreshTokenSecret,
  normalizeUserCode,
  parseCompositeRefreshToken,
  timingSafeHashEqual,
  validateAndNormalizeMcpScope,
} from '../../auth/device-grant.ts';

import {
  isGuestSession,
} from '../../auth/guest-session.ts';
import {
  signMcpJwt,
  verifyMcpJwt,
} from '../../auth/jwt.ts';
import {
  authenticateMcpRequest,
  verifySameOriginPost,
} from '../../auth/middleware.ts';

import {
  resolveDeviceVerificationBaseUrl,
} from '../../auth/request-origin.ts';

import {
  buildCerbosPrincipal,
  CerbosUnavailableError,
} from '../../cerbos/index.ts';

import {
  ManifestIntegrityError,
} from '../../lake/release-pointer.ts';
import {
  authorizeMcpTool,
  buildJsonRpcError,
  buildJsonRpcSuccess,
  buildMcpToolCallProtocolResult,
  executeMcpTool,
  findMatchingMcpDataSources,
  isPlainObject,
  JSON_RPC_ERROR_CODES,
  MCP_PROTOCOL_VERSION,
  McpReadOnlyViolationError,
  McpToolAuthorizationError,
  McpToolInputError,
  McpToolNotFoundError,
  negotiateMcpProtocolVersion,
  parseJsonRpcRequest,
  readJsonRpcBody,
  resolveMcpCorsHeaders,
  sendMcpNoContent,
  toMcpToolProtocolDescriptor,
} from '../../mcp/index.ts';

import {
  DomainDbAccessDeniedError,
} from '../domain-db.ts';
import {
  readDeviceRequestBody,
  readJsonBody,
  sendAuthFailure,
  sendError,
  sendJson,
  sendRfc8628Error,
} from '../http-helpers.ts';

import type { PlatformRouteRequest } from './types.ts';

const DEVICE_CODE_RATE_LIMIT_WINDOW_MS = 60_000;
const DEVICE_CODE_RATE_LIMIT_MAX_PER_IP = 15;
const DEVICE_CODE_MAX_PENDING_PER_IP = 10;
const DEVICE_CODE_MAX_PENDING_GLOBAL = 256;
const DEVICE_VERIFY_RATE_LIMIT_WINDOW_MS = 60_000;
const DEVICE_VERIFY_RATE_LIMIT_MAX_PER_USER = 20;
const MAX_THROTTLE_BUCKETS = 10_000;

interface PendingDeviceSlot {
  readonly ipKey: string;
  readonly expiresAtMs: number;
}

interface DeviceEndpointThrottleState {
  readonly codeRequestsByIp: Map<string, number[]>;
  readonly verifyRequestsByUser: Map<string, number[]>;
  readonly pendingByUserCode: Map<string, PendingDeviceSlot>;
}

const deviceThrottleStateByRuntime = new WeakMap<object, DeviceEndpointThrottleState>();

function getDeviceThrottleState(rt: object): DeviceEndpointThrottleState {
  let state = deviceThrottleStateByRuntime.get(rt);
  if (!state) {
    state = {
      codeRequestsByIp: new Map(),
      verifyRequestsByUser: new Map(),
      pendingByUserCode: new Map(),
    };
    deviceThrottleStateByRuntime.set(rt, state);
  }
  return state;
}

function resolveClientIpKey(req: PlatformRouteRequest['req']): string {
  const raw = req.socket?.remoteAddress?.trim();
  if (!raw) {
    return 'unknown';
  }
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function consumeSlidingWindowQuota(
  buckets: Map<string, number[]>,
  key: string,
  now: number,
  windowMs: number,
  maxRequests: number,
): { readonly allowed: true } | { readonly allowed: false; readonly retryAfterSec: number } {
  const cutoff = now - windowMs;
  const existing = buckets.get(key);
  const recent = existing ? existing.filter((ts) => ts > cutoff) : [];
  if (recent.length >= maxRequests) {
    const oldestTs = recent[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldestTs + windowMs - now) / 1000));
    buckets.set(key, recent);
    return { allowed: false, retryAfterSec };
  }
  if (!buckets.has(key) && buckets.size >= MAX_THROTTLE_BUCKETS) {
    for (const [bucketKey, timestamps] of buckets.entries()) {
      const pruned = timestamps.filter((ts) => ts > cutoff);
      if (pruned.length === 0) {
        buckets.delete(bucketKey);
      } else {
        buckets.set(bucketKey, pruned);
      }
      if (buckets.size < MAX_THROTTLE_BUCKETS) {
        break;
      }
    }
    if (buckets.size >= MAX_THROTTLE_BUCKETS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey !== undefined) {
        buckets.delete(oldestKey);
      }
    }
  }
  recent.push(now);
  buckets.set(key, recent);
  return { allowed: true };
}

function pruneExpiredPendingDeviceCodes(state: DeviceEndpointThrottleState, now: number): void {
  for (const [code, slot] of state.pendingByUserCode.entries()) {
    if (slot.expiresAtMs <= now) {
      state.pendingByUserCode.delete(code);
    }
  }
}

function countPendingDeviceCodesForIp(state: DeviceEndpointThrottleState, ipKey: string): number {
  let count = 0;
  for (const slot of state.pendingByUserCode.values()) {
    if (slot.ipKey === ipKey) {
      count += 1;
    }
  }
  return count;
}

export async function handleMcpRoutes(input: PlatformRouteRequest): Promise<boolean> {
  const { rt, req, res, method, path, parsedUrl } = input;
  if (!rt.aiEnabled) {
    return false;
  }
  const {
    options,
    domainExtension,
    lakeRoot,
    mcpRegistry,
    mcpServerInfo,
    authConfig,
    nowMs,
    controlPlaneStore,
    auditLogger,
    objectStorage,
    pointerAdapter,
    sessionStore,
    sessionBridge,
    activeProviderId,
    orgStore,
    orgSyncService,
    defaultMenus,
    cerbosRuntimeEnv,
    cerbosService,
    authorizer,
    permissionsAuthorizer,
    domainDb,
    checkLoginAllowedForUser,
    resolveIdentityWithRbacAdmin,
    loadLoginEnforcementConfig,
    buildEffectivePrincipal,
    resolveMcpEffectivePermissions,
    syncControlPlaneEpoch,
    requireAuth,
    ensureMcpRuntimeAvailable,
    requireMcpAuth,
    requireMcpStreamableHttpAuth,
    parseMcpClientMetadata,
  } = rt;

  const deviceThrottle = getDeviceThrottleState(rt);
  let fellThrough = false;
  const dispatch = async (): Promise<void> => {
    if (method === 'POST' && path === '/api/auth/device/code') {
      const epochState = await syncControlPlaneEpoch();
      if (!ensureMcpRuntimeAvailable(res, epochState)) {
        return;
      }

      const throttleNowMs = nowMs();
      const clientIpKey = resolveClientIpKey(req);
      const rateQuota = consumeSlidingWindowQuota(
        deviceThrottle.codeRequestsByIp,
        clientIpKey,
        throttleNowMs,
        DEVICE_CODE_RATE_LIMIT_WINDOW_MS,
        DEVICE_CODE_RATE_LIMIT_MAX_PER_IP,
      );
      if (!rateQuota.allowed) {
        sendRfc8628Error(
          res,
          429,
          'slow_down',
          'Too many device authorization requests from this client; please retry later',
          rateQuota.retryAfterSec,
          { 'retry-after': String(rateQuota.retryAfterSec) },
        );
        return;
      }

      pruneExpiredPendingDeviceCodes(deviceThrottle, throttleNowMs);
      if (
        countPendingDeviceCodesForIp(deviceThrottle, clientIpKey) >= DEVICE_CODE_MAX_PENDING_PER_IP ||
        deviceThrottle.pendingByUserCode.size >= DEVICE_CODE_MAX_PENDING_GLOBAL
      ) {
        const retryAfterSec = Math.max(1, authConfig.mcp.devicePollIntervalSeconds);
        sendRfc8628Error(
          res,
          429,
          'slow_down',
          'Too many pending device authorization codes; please complete or wait for existing codes to expire',
          retryAfterSec,
          { 'retry-after': String(retryAfterSec) },
        );
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readDeviceRequestBody(req);
      } catch {
        sendRfc8628Error(res, 400, 'invalid_request', 'Invalid device authorization request body');
        return;
      }

      const clientId = typeof body.client_id === 'string' ? body.client_id.trim() : '';
      if (!clientId) {
        sendRfc8628Error(res, 400, 'invalid_request', 'Missing required client_id');
        return;
      }
      if (!authConfig.mcp.allowedClientIds.includes(clientId)) {
        sendRfc8628Error(res, 400, 'invalid_client', `Client "${clientId}" is not authorized`);
        return;
      }

      if (body.scope !== undefined && typeof body.scope !== 'string') {
        sendRfc8628Error(res, 400, 'invalid_scope', 'Scope must be a space-delimited string');
        return;
      }
      const scopeCheck = validateAndNormalizeMcpScope(body.scope as string | undefined);
      if (!scopeCheck.ok) {
        sendRfc8628Error(res, 400, 'invalid_scope', scopeCheck.reason);
        return;
      }

      const verificationOrigin = resolveDeviceVerificationBaseUrl({
        req,
        allowedOrigins: authConfig.allowedOrigins,
        cookieSecure: authConfig.cookieSecure,
        configuredBaseUrl: authConfig.mcp.verificationBaseUrl,
      });
      if (!verificationOrigin.ok) {
        sendRfc8628Error(
          res,
          400,
          'invalid_request',
          'Request origin is not allowed for device verification URI',
        );
        return;
      }

      let userCode = generateUserCode();
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const collision = await controlPlaneStore.getDeviceCodeByUserCode(userCode);
        if (!collision) {
          break;
        }
        userCode = generateUserCode();
      }

      const rawDeviceCode = generateDeviceCode();
      const deviceCodeHash = hashDeviceCode(rawDeviceCode);
      const deviceCodeId = randomUUID();
      const currentMs = nowMs();
      const expiresIn = authConfig.mcp.deviceCodeTtlSeconds;
      const interval = authConfig.mcp.devicePollIntervalSeconds;

      await controlPlaneStore.createDeviceCode({
        deviceCodeId,
        deviceCodeHash,
        userCode,
        clientId,
        scope: scopeCheck.scope,
        status: 'PENDING',
        approvedUserId: null,
        intervalSec: interval,
        lastPolledAtMs: null,
        expiresAtMs: currentMs + expiresIn * 1000,
        createdAtMs: currentMs,
      });
      deviceThrottle.pendingByUserCode.set(userCode, {
        ipKey: clientIpKey,
        expiresAtMs: currentMs + expiresIn * 1000,
      });

      const verificationUri = `${verificationOrigin.baseUrl}/device`;
      const verificationUriComplete = `${verificationUri}?user_code=${encodeURIComponent(userCode)}`;

      const payload: DeviceAuthorizationResponse = {
        device_code: rawDeviceCode,
        user_code: userCode,
        verification_uri: verificationUri,
        verification_uri_complete: verificationUriComplete,
        expires_in: expiresIn,
        interval,
        scope: scopeCheck.scope,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && path === '/api/auth/device/verify') {
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }
      if (isGuestSession(authed.session)) {
        sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only');
        return;
      }
      if (!ensureMcpRuntimeAvailable(res, authed.epochState)) {
        return;
      }

      const verifyQuota = consumeSlidingWindowQuota(
        deviceThrottle.verifyRequestsByUser,
        authed.session.user.userId,
        nowMs(),
        DEVICE_VERIFY_RATE_LIMIT_WINDOW_MS,
        DEVICE_VERIFY_RATE_LIMIT_MAX_PER_USER,
      );
      if (!verifyQuota.allowed) {
        sendError(
          res,
          429,
          'INVALID_DEVICE_REQUEST',
          'Too many device verification requests; please retry later',
          undefined,
          { 'retry-after': String(verifyQuota.retryAfterSec) },
        );
        return;
      }

      const rawUserCode = parsedUrl.searchParams.get('user_code') ?? '';
      const normalizedCode = normalizeUserCode(rawUserCode);
      if (!normalizedCode) {
        sendError(res, 400, 'INVALID_DEVICE_REQUEST', 'Invalid user_code format');
        return;
      }

      const record = await controlPlaneStore.getDeviceCodeByUserCode(normalizedCode);
      if (!record) {
        sendError(res, 404, 'DEVICE_CODE_NOT_FOUND', 'Device code not found');
        return;
      }

      const currentMs = nowMs();
      if (record.status === 'EXPIRED' || record.expiresAtMs <= currentMs) {
        sendError(res, 410, 'DEVICE_CODE_EXPIRED', 'Device code has expired');
        return;
      }
      if (record.status !== 'PENDING') {
        sendError(res, 409, 'DEVICE_CODE_ALREADY_USED', 'Device code has already been decided');
        return;
      }

      const payload: DeviceVerifyLookupResponse = {
        ok: true,
        userCode: record.userCode,
        clientId: record.clientId,
        scope: record.scope,
        status: record.status,
        expiresIn: Math.max(0, Math.ceil((record.expiresAtMs - currentMs) / 1000)),
        activeProvider: activeProviderId,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST' && path === '/api/auth/device/verify') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }
      if (isGuestSession(authed.session)) {
        sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only');
        return;
      }
      if (!ensureMcpRuntimeAvailable(res, authed.epochState)) {
        return;
      }

      const verifyPostQuota = consumeSlidingWindowQuota(
        deviceThrottle.verifyRequestsByUser,
        authed.session.user.userId,
        nowMs(),
        DEVICE_VERIFY_RATE_LIMIT_WINDOW_MS,
        DEVICE_VERIFY_RATE_LIMIT_MAX_PER_USER,
      );
      if (!verifyPostQuota.allowed) {
        sendError(
          res,
          429,
          'INVALID_DEVICE_REQUEST',
          'Too many device verification requests; please retry later',
          undefined,
          { 'retry-after': String(verifyPostQuota.retryAfterSec) },
        );
        return;
      }

      const builtPrincipal = buildCerbosPrincipal({
        session: authed.session,
        orgStore,
        runtimeEnv: cerbosRuntimeEnv,
        defaultMenus,
      });
      if (!builtPrincipal.allowed) {
        sendError(res, 403, 'FORBIDDEN', 'User account is inactive in organization directory');
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_DEVICE_REQUEST', 'Invalid JSON request body');
        return;
      }

      const rawUserCode = typeof body.user_code === 'string' ? body.user_code : '';
      const normalizedCode = normalizeUserCode(rawUserCode);
      const decision = body.decision;
      if (!normalizedCode || (decision !== 'approve' && decision !== 'deny')) {
        sendError(
          res,
          400,
          'INVALID_DEVICE_REQUEST',
          'Device verification requires valid user_code and decision ("approve" | "deny")',
        );
        return;
      }

      const currentMs = nowMs();
      const result =
        decision === 'approve'
          ? await controlPlaneStore.approveDeviceCode(
              normalizedCode,
              authed.session.user.userId,
              currentMs,
            )
          : await controlPlaneStore.denyDeviceCode(normalizedCode, currentMs);

      if (!result.updated || !result.record) {
        if (result.reason === 'expired') {
          deviceThrottle.pendingByUserCode.delete(normalizedCode);
          sendError(res, 410, 'DEVICE_CODE_EXPIRED', 'Device code has expired');
          return;
        }
        if (result.reason === 'already_decided') {
          deviceThrottle.pendingByUserCode.delete(normalizedCode);
          sendError(res, 409, 'DEVICE_CODE_ALREADY_USED', 'Device code has already been decided');
          return;
        }
        sendError(res, 404, 'DEVICE_CODE_NOT_FOUND', 'Device code not found');
        return;
      }
      deviceThrottle.pendingByUserCode.delete(result.record.userCode);

      if (decision === 'approve') {
        await sessionBridge?.flush();
      }

      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        eventAction: decision === 'approve' ? 'DEVICE_CODE_APPROVED' : 'DEVICE_CODE_DENIED',
        channel: 'WEB',
        resourceKind: 'mcp_device_code',
        permHash: authed.session.permHash,
        decision: decision === 'approve' ? 'ALLOW' : 'DENY',
        detail: {
          deviceCodeId: result.record.deviceCodeId,
          clientId: result.record.clientId,
          scope: result.record.scope,
          userCode: result.record.userCode,
        },
      });

      const payload: DeviceVerifyDecisionResponse = {
        ok: true,
        userCode: result.record.userCode,
        status: decision === 'approve' ? 'APPROVED' : 'DENIED',
        clientId: result.record.clientId,
        scope: result.record.scope,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST' && path === '/api/auth/device/token') {
      const epochState = await syncControlPlaneEpoch();
      if (!ensureMcpRuntimeAvailable(res, epochState, true)) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readDeviceRequestBody(req);
      } catch {
        sendRfc8628Error(res, 400, 'invalid_request', 'Invalid token request body');
        return;
      }

      const grantType = typeof body.grant_type === 'string' ? body.grant_type.trim() : '';
      const clientId = typeof body.client_id === 'string' ? body.client_id.trim() : '';
      if (!grantType || !clientId) {
        sendRfc8628Error(res, 400, 'invalid_request', 'Missing required grant_type or client_id');
        return;
      }
      if (!authConfig.mcp.allowedClientIds.includes(clientId)) {
        sendRfc8628Error(res, 400, 'invalid_client', `Client "${clientId}" is not authorized`);
        return;
      }

      const currentMs = nowMs();

      if (grantType === 'urn:ietf:params:oauth:grant-type:device_code') {
        const rawDeviceCode = typeof body.device_code === 'string' ? body.device_code.trim() : '';
        if (!rawDeviceCode) {
          sendRfc8628Error(res, 400, 'invalid_request', 'Missing required device_code');
          return;
        }

        const deviceCodeHash = hashDeviceCode(rawDeviceCode);
        const pollOutcome = await controlPlaneStore.pollDeviceCode(
          deviceCodeHash,
          clientId,
          currentMs,
        );

        switch (pollOutcome.outcome) {
          case 'not_found':
            sendRfc8628Error(res, 400, 'invalid_grant', 'Device code not found');
            return;
          case 'client_mismatch':
            sendRfc8628Error(res, 400, 'invalid_client', 'Client ID mismatch for device code');
            return;
          case 'already_consumed':
            sendRfc8628Error(res, 400, 'invalid_grant', 'Device code has already been consumed');
            return;
          case 'access_denied':
            sendRfc8628Error(res, 400, 'access_denied', 'User denied device authorization');
            return;
          case 'expired_token':
            sendRfc8628Error(res, 400, 'expired_token', 'Device code has expired');
            return;
          case 'authorization_pending':
            sendRfc8628Error(
              res,
              400,
              'authorization_pending',
              'Authorization is pending user confirmation',
              pollOutcome.intervalSec,
            );
            return;
          case 'slow_down':
            sendRfc8628Error(
              res,
              400,
              'slow_down',
              'Polling too frequently; slow down',
              pollOutcome.intervalSec,
            );
            return;
          case 'consumed':
            break;
        }

        const record = pollOutcome.record;
        deviceThrottle.pendingByUserCode.delete(record.userCode);
        const approvedUserId = record.approvedUserId;
        if (!approvedUserId) {
          sendRfc8628Error(res, 400, 'access_denied', 'Approved user missing for device code');
          return;
        }

        const orgUser = orgStore.getUser(approvedUserId);
        if (orgUser && orgUser.status === 'inactive') {
          await auditLogger.logEvent({
            actorUserId: approvedUserId,
            eventAction: 'MCP_TOKEN_DENIED',
            channel: 'MCP',
            resourceKind: 'mcp_session',
            decision: 'DENY',
            detail: { reason: 'user_inactive', clientId, deviceCodeId: record.deviceCodeId },
          });
          sendRfc8628Error(
            res,
            400,
            'access_denied',
            'User account is inactive in organization directory',
          );
          return;
        }

        const latestWebSession =
          (await controlPlaneStore.getLatestUserSession(approvedUserId, 'WEB')) ??
          (await controlPlaneStore.getLatestUserSession(approvedUserId));

        let baseIdentity: AuthUserIdentity | null = latestWebSession?.user ?? null;
        if (!baseIdentity && orgUser) {
          baseIdentity = {
            userId: orgUser.userId,
            displayName: orgUser.displayName,
            departmentId: orgUser.primaryDeptId,
            ancestorDeptIds: [...orgUser.ancestorDeptIds],
            roles: orgUser.roles.length > 0 ? [...orgUser.roles] : ['platform_user'],
            activeSecurityEpoch: epochState.globalEpoch,
            permVersion: orgUser.permVersion,
            isSynthetic: orgUser.isSynthetic,
            externalProvider: orgUser.externalProvider,
            externalSubjectId: orgUser.externalSubjectId,
          };
        }

        if (!baseIdentity) {
          sendRfc8628Error(res, 400, 'access_denied', 'Unable to resolve approved user identity');
          return;
        }

        const resolvedIdentity = orgSyncService.resolveEffectiveIdentity(baseIdentity);
        if (!resolvedIdentity.allowed) {
          await auditLogger.logEvent({
            actorUserId: approvedUserId,
            eventAction: 'MCP_TOKEN_DENIED',
            channel: 'MCP',
            resourceKind: 'mcp_session',
            decision: 'DENY',
            detail: { reason: 'user_inactive', clientId, deviceCodeId: record.deviceCodeId },
          });
          sendRfc8628Error(
            res,
            400,
            'access_denied',
            'User account is inactive in organization directory',
          );
          return;
        }

        const enforcementConfig = await loadLoginEnforcementConfig();
        if (enforcementConfig && !checkLoginAllowedForUser(resolvedIdentity.identity, enforcementConfig)) {
          sessionStore.revokeUserSessions(approvedUserId);
          await controlPlaneStore.revokeUserSessions(approvedUserId, 'LOGIN_ALLOWLIST_EXCLUDED');
          await sessionBridge?.flush();
          await auditLogger.logEvent({
            actorUserId: approvedUserId,
            eventAction: 'LOGIN_ALLOWLIST_DENIED',
            channel: 'MCP',
            resourceKind: 'auth_login_allowlist',
            decision: 'DENY',
            detail: { reason: 'excluded_by_login_allowlist', grantType: 'device_code', clientId },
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

        const freshEpoch = await syncControlPlaneEpoch();
        if (!ensureMcpRuntimeAvailable(res, freshEpoch, true)) {
          return;
        }
        if (freshEpoch.globalEpoch !== epochState.globalEpoch) {
          sendRfc8628Error(
            res,
            400,
            'expired_token',
            'Device code expired due to security epoch rotation',
          );
          return;
        }

        const mcpSession = sessionStore.createSession({
          providerId: latestWebSession?.providerId ?? activeProviderId,
          clientType: 'MCP',
          deviceCodeId: record.deviceCodeId,
          user: resolvedIdentity.identity,
          ttlMs: authConfig.mcp.sessionTtlSeconds * 1000,
          nowMs: currentMs,
        });

        const refreshSecret = generateRefreshTokenSecret();
        const refreshSecretHash = hashRefreshTokenSecret(refreshSecret);
        sessionStore.setUpstreamTokens(mcpSession.sessionId, {
          accessToken: JSON.stringify({ clientId, scope: record.scope }),
          refreshToken: refreshSecretHash,
          expiresAtMs: mcpSession.expiresAtMs,
          tokenVersion: 1,
        });
        await sessionBridge?.flush();

        const accessToken = signMcpJwt(
          {
            sub: mcpSession.user.userId,
            sid: mcpSession.sessionId,
            pv: mcpSession.permVersion,
            ep: mcpSession.securityEpoch,
            roles: mcpSession.user.roles,
            synth: Boolean(mcpSession.user.isSynthetic),
            scope: record.scope,
            client_id: clientId,
            dcid: record.deviceCodeId,
          },
          authConfig.sessionSecret,
          authConfig.mcp.jwtTtlSeconds,
          Math.floor(currentMs / 1000),
        );

        await auditLogger.logEvent({
          actorUserId: mcpSession.user.userId,
          eventAction: 'MCP_TOKEN_ISSUED',
          channel: 'MCP',
          resourceKind: 'mcp_session',
          permHash: mcpSession.permHash,
          decision: 'ALLOW',
          detail: {
            sessionId: mcpSession.sessionId,
            clientId,
            scope: record.scope,
            deviceCodeId: record.deviceCodeId,
            securityEpoch: mcpSession.securityEpoch,
          },
        });

        const payload: DeviceTokenResponse = {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: authConfig.mcp.jwtTtlSeconds,
          scope: record.scope,
          refresh_token: `${mcpSession.sessionId}.${refreshSecret}`,
          session_id: mcpSession.sessionId,
          security_epoch: mcpSession.securityEpoch,
        };
        sendJson(res, 200, payload);
        return;
      }

      if (grantType === 'refresh_token') {
        const rawRefreshToken = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : '';
        if (!rawRefreshToken) {
          sendRfc8628Error(res, 400, 'invalid_request', 'Missing required refresh_token');
          return;
        }

        const parsedRefresh = parseCompositeRefreshToken(rawRefreshToken);
        if (!parsedRefresh) {
          sendRfc8628Error(res, 400, 'invalid_grant', 'Malformed refresh_token');
          return;
        }

        let session = sessionStore.getSession(parsedRefresh.sessionId);
        if (!session && sessionBridge) {
          session = await sessionBridge.hydrateSessionFromControlPlane(parsedRefresh.sessionId);
        }
        if (!session || session.clientType !== 'MCP') {
          sendRfc8628Error(res, 400, 'invalid_grant', 'MCP session not found');
          return;
        }

        if (session.status === 'revoked') {
          sendRfc8628Error(res, 400, 'invalid_grant', 'MCP session has been revoked');
          return;
        }

        if (session.expiresAtMs <= currentMs) {
          sendRfc8628Error(res, 400, 'invalid_grant', 'MCP session has expired');
          return;
        }

        if (session.securityEpoch !== sessionStore.currentSecurityEpoch) {
          sendRfc8628Error(res, 400, 'invalid_grant', 'MCP session security epoch is stale');
          return;
        }

        const resolvedIdentity = orgSyncService.resolveEffectiveIdentity(session.user);
        if (!resolvedIdentity.allowed) {
          sessionStore.revokeSession(session.sessionId);
          await sessionBridge?.flush();
          await auditLogger.logEvent({
            actorUserId: session.user.userId,
            eventAction: 'MCP_REFRESH_DENIED',
            channel: 'MCP',
            resourceKind: 'mcp_session',
            permHash: session.permHash,
            decision: 'DENY',
            detail: { sessionId: session.sessionId, reason: 'user_inactive', clientId },
          });
          sendRfc8628Error(
            res,
            400,
            'access_denied',
            'User account is inactive in organization directory',
          );
          return;
        }

        const enforcementConfig = await loadLoginEnforcementConfig();
        if (enforcementConfig && !checkLoginAllowedForUser(resolvedIdentity.identity, enforcementConfig)) {
          sessionStore.revokeUserSessions(session.user.userId);
          await controlPlaneStore.revokeUserSessions(session.user.userId, 'LOGIN_ALLOWLIST_EXCLUDED');
          await sessionBridge?.flush();
          await auditLogger.logEvent({
            actorUserId: session.user.userId,
            eventAction: 'LOGIN_ALLOWLIST_DENIED',
            channel: 'MCP',
            resourceKind: 'auth_login_allowlist',
            permHash: session.permHash,
            decision: 'DENY',
            detail: { reason: 'excluded_by_login_allowlist', grantType: 'refresh_token', clientId },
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

        let currentTokens = sessionStore.getUpstreamTokens(session.sessionId);
        if (!currentTokens && sessionBridge) {
          await sessionBridge.hydrateSessionFromControlPlane(session.sessionId);
          currentTokens = sessionStore.getUpstreamTokens(session.sessionId);
        }
        if (!currentTokens || !currentTokens.refreshToken) {
          sendRfc8628Error(res, 400, 'invalid_grant', 'Refresh token state unavailable');
          return;
        }

        const meta = parseMcpClientMetadata(currentTokens.accessToken);
        if (!meta) {
          sendRfc8628Error(res, 400, 'invalid_grant', 'Invalid MCP token metadata');
          return;
        }
        if (meta.clientId !== clientId) {
          sendRfc8628Error(res, 400, 'invalid_client', 'Client ID mismatch for refresh token');
          return;
        }

        const incomingHash = hashRefreshTokenSecret(parsedRefresh.secret);
        if (!timingSafeHashEqual(incomingHash, currentTokens.refreshToken)) {
          sessionStore.revokeSession(session.sessionId);
          await sessionBridge?.flush();
          await auditLogger.logEvent({
            actorUserId: session.user.userId,
            eventAction: 'MCP_REFRESH_REUSE_DETECTED',
            channel: 'MCP',
            resourceKind: 'mcp_session',
            permHash: session.permHash,
            decision: 'DENY',
            detail: { sessionId: session.sessionId, clientId },
          });
          sendRfc8628Error(
            res,
            400,
            'invalid_grant',
            'Refresh token invalid or already rotated; session revoked',
          );
          return;
        }

        if (!session.deviceCodeId) {
          sessionStore.revokeSession(session.sessionId);
          await sessionBridge?.flush();
          sendRfc8628Error(res, 400, 'invalid_grant', 'MCP session missing device code binding');
          return;
        }

        const nextRefreshSecret = generateRefreshTokenSecret();
        const nextRefreshHash = hashRefreshTokenSecret(nextRefreshSecret);
        const swapped = sessionStore.compareAndSwapUpstreamTokens(
          session.sessionId,
          currentTokens.tokenVersion,
          {
            accessToken: currentTokens.accessToken,
            refreshToken: nextRefreshHash,
            expiresAtMs: session.expiresAtMs,
            tokenVersion: currentTokens.tokenVersion + 1,
          },
        );
        if (!swapped) {
          sessionStore.revokeSession(session.sessionId);
          await sessionBridge?.flush();
          sendRfc8628Error(res, 400, 'invalid_grant', 'Refresh token rotation conflict');
          return;
        }
        try {
          await sessionBridge?.flush();
        } catch {
          sessionStore.revokeSession(session.sessionId, 'MCP_REFRESH_CAS_CONFLICT');
          await controlPlaneStore.revokeSession(session.sessionId, 'MCP_REFRESH_CAS_CONFLICT');
          await sessionBridge?.flush().catch(() => {});
          sendRfc8628Error(res, 400, 'invalid_grant', 'Refresh token rotation conflict');
          return;
        }

        const accessToken = signMcpJwt(
          {
            sub: resolvedIdentity.identity.userId,
            sid: session.sessionId,
            pv: resolvedIdentity.identity.permVersion,
            ep: session.securityEpoch,
            roles: resolvedIdentity.identity.roles,
            synth: Boolean(resolvedIdentity.identity.isSynthetic),
            scope: meta.scope,
            client_id: clientId,
            dcid: session.deviceCodeId,
          },
          authConfig.sessionSecret,
          authConfig.mcp.jwtTtlSeconds,
          Math.floor(currentMs / 1000),
        );

        await auditLogger.logEvent({
          actorUserId: session.user.userId,
          eventAction: 'MCP_TOKEN_REFRESHED',
          channel: 'MCP',
          resourceKind: 'mcp_session',
          permHash: session.permHash,
          decision: 'ALLOW',
          detail: {
            sessionId: session.sessionId,
            clientId,
            scope: meta.scope,
            tokenVersion: currentTokens.tokenVersion + 1,
            securityEpoch: session.securityEpoch,
          },
        });

        const payload: DeviceTokenResponse = {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: authConfig.mcp.jwtTtlSeconds,
          scope: meta.scope,
          refresh_token: `${session.sessionId}.${nextRefreshSecret}`,
          session_id: session.sessionId,
          security_epoch: session.securityEpoch,
        };
        sendJson(res, 200, payload);
        return;
      }

      sendRfc8628Error(res, 400, 'invalid_request', `Unsupported grant_type "${grantType}"`);
      return;
    }

    if (method === 'POST' && path === '/api/auth/device/revoke') {
      await syncControlPlaneEpoch();

      let body: Record<string, unknown>;
      try {
        body = await readDeviceRequestBody(req);
      } catch {
        sendError(res, 400, 'INVALID_DEVICE_REQUEST', 'Invalid revoke request body');
        return;
      }

      const bodySessionId =
        typeof body.session_id === 'string' && body.session_id.trim().length > 0
          ? body.session_id.trim()
          : undefined;
      const bodyToken =
        typeof body.token === 'string' && body.token.trim().length > 0
          ? body.token.trim()
          : undefined;
      const bodyClientId =
        typeof body.client_id === 'string' && body.client_id.trim().length > 0
          ? body.client_id.trim()
          : undefined;

      if (bodySessionId !== undefined || (bodyToken === undefined && req.headers.cookie)) {
        const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
        if (!originCheck.ok) {
          sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
          return;
        }

        const authed = await requireAuth(req, res);
        if (!authed) {
          return;
        }
        if (isGuestSession(authed.session)) {
          sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only');
          return;
        }

        if (!bodySessionId) {
          sendError(res, 400, 'INVALID_DEVICE_REQUEST', 'Missing session_id');
          return;
        }

        const inMem = sessionStore.getSession(bodySessionId);
        const persisted = inMem ? null : await controlPlaneStore.getSession(bodySessionId);
        const targetUserId = inMem?.user.userId ?? persisted?.userId;
        const targetClientType = inMem?.clientType ?? persisted?.clientType ?? 'WEB';

        if (!targetUserId || targetClientType !== 'MCP') {
          const payload: DeviceRevokeResponse = { ok: true, revoked: false };
          sendJson(res, 200, payload);
          return;
        }

        const revokeActorResolved = await resolveIdentityWithRbacAdmin(authed.session.user);
        const isAdmin = revokeActorResolved.isAdmin;
        if (targetUserId !== authed.session.user.userId && !isAdmin) {
          sendError(res, 403, 'FORBIDDEN', 'Cannot revoke another user MCP session');
          return;
        }

        const memRevoked = sessionStore.revokeSession(bodySessionId, 'USER_REVOKED');
        await sessionBridge?.flush();
        const cpRevoked =
          !memRevoked || !sessionBridge
            ? await controlPlaneStore.revokeSession(bodySessionId, 'USER_REVOKED')
            : false;
        const revoked = memRevoked || cpRevoked;

        if (revoked) {
          await auditLogger.logEvent({
            actorUserId: authed.session.user.userId,
            targetUserId,
            eventAction: 'MCP_SESSION_REVOKED',
            channel: 'MCP',
            resourceKind: 'mcp_session',
            permHash: authed.session.permHash,
            decision: 'ALLOW',
            detail: { sessionId: bodySessionId, via: 'web' },
          });
        }

        const payload: DeviceRevokeResponse = {
          ok: true,
          revoked,
          sessionId: bodySessionId,
        };
        sendJson(res, 200, payload);
        return;
      }

      if (bodyToken !== undefined) {
        let targetSessionId: string | undefined;
        let actorUserId: string | null = null;
        const verifiedJwt = verifyMcpJwt(
          bodyToken,
          authConfig.sessionSecret,
          Math.floor(nowMs() / 1000),
        );
        if (verifiedJwt.ok) {
          if (!bodyClientId || verifiedJwt.claims.client_id === bodyClientId) {
            targetSessionId = verifiedJwt.claims.sid;
            actorUserId = verifiedJwt.claims.sub;
          }
        } else {
          const parsedRefresh = parseCompositeRefreshToken(bodyToken);
          if (parsedRefresh) {
            let candidate = sessionStore.getSession(parsedRefresh.sessionId);
            if (!candidate && sessionBridge) {
              candidate = await sessionBridge.hydrateSessionFromControlPlane(
                parsedRefresh.sessionId,
              );
            }
            let upstream = candidate
              ? sessionStore.getUpstreamTokens(parsedRefresh.sessionId)
              : null;
            if (candidate && !upstream && sessionBridge) {
              await sessionBridge.hydrateSessionFromControlPlane(parsedRefresh.sessionId);
              upstream = sessionStore.getUpstreamTokens(parsedRefresh.sessionId);
            }
            const meta = upstream ? parseMcpClientMetadata(upstream.accessToken) : null;
            if (
              candidate &&
              candidate.clientType === 'MCP' &&
              upstream?.refreshToken &&
              timingSafeHashEqual(hashRefreshTokenSecret(parsedRefresh.secret), upstream.refreshToken) &&
              (!bodyClientId || meta?.clientId === bodyClientId)
            ) {
              targetSessionId = candidate.sessionId;
              actorUserId = candidate.user.userId;
            }
          }
        }

        if (!targetSessionId) {
          const payload: DeviceRevokeResponse = { ok: true, revoked: false };
          sendJson(res, 200, payload);
          return;
        }

        const memRevoked = sessionStore.revokeSession(targetSessionId, 'CLIENT_REVOKED');
        await sessionBridge?.flush();
        const cpRevoked =
          !memRevoked || !sessionBridge
            ? await controlPlaneStore.revokeSession(targetSessionId, 'CLIENT_REVOKED')
            : false;
        const revoked = memRevoked || cpRevoked;

        if (revoked) {
          await auditLogger.logEvent({
            actorUserId,
            eventAction: 'MCP_SESSION_REVOKED',
            channel: 'MCP',
            resourceKind: 'mcp_session',
            decision: 'ALLOW',
            detail: { sessionId: targetSessionId, via: 'token' },
          });
        }

        const payload: DeviceRevokeResponse = {
          ok: true,
          revoked,
          sessionId: targetSessionId,
        };
        sendJson(res, 200, payload);
        return;
      }

      let mcpAuth = authenticateMcpRequest(req, {
        sessionStore,
        sessionSecret: authConfig.sessionSecret,
        nowMs: nowMs(),
      });
      if (!mcpAuth.ok && mcpAuth.statusCode === 401 && sessionBridge && typeof req.headers.authorization === 'string') {
        const bearerMatch = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization.trim());
        if (bearerMatch?.[1]) {
          const verifiedMcp = verifyMcpJwt(
            bearerMatch[1],
            authConfig.sessionSecret,
            Math.floor(nowMs() / 1000),
          );
          if (verifiedMcp.ok) {
            const claims = verifiedMcp.claims;
            const persisted = await controlPlaneStore.getSession(claims.sid);
            if (
              persisted &&
              persisted.clientType === 'MCP' &&
              persisted.userId === claims.sub &&
              (persisted.deviceCodeId ?? '') === claims.dcid &&
              persisted.status === 'active' &&
              persisted.securityEpoch === sessionStore.currentSecurityEpoch &&
              persisted.expiresAtMs > nowMs()
            ) {
              await sessionBridge.hydrateSession(persisted);
              mcpAuth = authenticateMcpRequest(req, {
                sessionStore,
                sessionSecret: authConfig.sessionSecret,
                nowMs: nowMs(),
              });
            }
          }
        }
      }
      if (!mcpAuth.ok) {
        sendAuthFailure(res, mcpAuth);
        return;
      }

      const memRevoked = sessionStore.revokeSession(mcpAuth.session.sessionId, 'CLIENT_REVOKED');
      await sessionBridge?.flush();
      const cpRevoked =
        !memRevoked || !sessionBridge
          ? await controlPlaneStore.revokeSession(mcpAuth.session.sessionId, 'CLIENT_REVOKED')
          : false;
      const revoked = memRevoked || cpRevoked;

      await auditLogger.logEvent({
        actorUserId: mcpAuth.session.user.userId,
        eventAction: 'MCP_SESSION_REVOKED',
        channel: 'MCP',
        resourceKind: 'mcp_session',
        permHash: mcpAuth.session.permHash,
        decision: 'ALLOW',
        detail: { sessionId: mcpAuth.session.sessionId, via: 'bearer' },
      });

      const payload: DeviceRevokeResponse = {
        ok: true,
        revoked,
        sessionId: mcpAuth.session.sessionId,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && path === '/api/auth/device/sessions') {
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }

      await sessionBridge?.flush();
      const persisted = await controlPlaneStore.listUserSessions(authed.session.user.userId, 'MCP');
      const sessions: McpSessionSummary[] = persisted.map((record) => {
        const live = sessionStore.getSession(record.sessionId);
        const status: 'active' | 'revoked' =
          live?.status === 'revoked' || record.status === 'revoked' ? 'revoked' : 'active';
        return {
          sessionId: record.sessionId,
          userId: record.userId,
          providerId: record.providerId,
          deviceCodeId: record.deviceCodeId ?? null,
          status,
          securityEpoch: record.securityEpoch,
          createdAt: new Date(record.createdAtMs).toISOString(),
          expiresAt: new Date(record.expiresAtMs).toISOString(),
        };
      });

      const payload: DeviceSessionsResponse = {
        ok: true,
        sessions,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && path === '/api/mcp/tools') {
      const mcpAuthed = await requireMcpAuth(req, res);
      if (!mcpAuthed) {
        return;
      }

      const baseBuilt = await buildEffectivePrincipal(mcpAuthed.session);
      if (!baseBuilt.allowed) {
        await auditLogger.logEvent({
          actorUserId: mcpAuthed.session.user.userId,
          eventAction: 'MCP_TOOLS_LISTED',
          channel: 'MCP',
          resourceKind: 'mcp_tool',
          permHash: mcpAuthed.session.permHash,
          decision: 'DENY',
          detail: { reason: 'user_inactive' },
        });
        sendError(res, 403, 'FORBIDDEN', 'User account is inactive in organization directory');
        return;
      }

      const principalByDsKey = new Map<string, CerbosPrincipal>([['', baseBuilt.principal]]);
      const effectivePermissions = await resolveMcpEffectivePermissions(mcpAuthed.session);
      const registeredTools = mcpRegistry.list();
      const toolViews: McpToolDescriptorView[] = [];
      try {
        for (const tool of registeredTools) {
          mcpRegistry.verifyLiveReadOnly(tool.name, domainExtension);
          const matchedMcpSources = findMatchingMcpDataSources(tool, domainExtension);
          const explicitDsKey = tool.dataSourceKey?.trim() || '';
          const resolvedDsKey =
            explicitDsKey || (matchedMcpSources.length === 1 ? matchedMcpSources[0]!.key : '');
          let toolPrincipal = principalByDsKey.get(resolvedDsKey);
          if (!toolPrincipal) {
            const dsBuilt = await buildEffectivePrincipal(mcpAuthed.session, {
              activeDrilldownDataSourceKey: resolvedDsKey || undefined,
            });
            if (!dsBuilt.allowed) {
              await auditLogger.logEvent({
                actorUserId: mcpAuthed.session.user.userId,
                eventAction: 'MCP_TOOLS_LISTED',
                channel: 'MCP',
                resourceKind: 'mcp_tool',
                permHash: mcpAuthed.session.permHash,
                decision: 'DENY',
                detail: { reason: 'user_inactive' },
              });
              sendError(res, 403, 'FORBIDDEN', 'User account is inactive in organization directory');
              return;
            }
            toolPrincipal = dsBuilt.principal;
            principalByDsKey.set(resolvedDsKey, toolPrincipal);
          }
          const authz = await authorizeMcpTool({
            tool,
            domainExtension,
            principal: toolPrincipal,
            authorizer: permissionsAuthorizer,
            cerbosService,
            tokenScope: mcpAuthed.scope,
            effectivePermissions,
          });
          const isReadOnly = tool.readOnly !== false;
          toolViews.push({
            name: tool.name,
            description: tool.description,
            readOnly: isReadOnly,
            tier: tool.tier ?? 'domain',
            requiredScope: isReadOnly ? 'mcp:read' : 'mcp:write',
            ...(tool.targetKind !== undefined ? { targetKind: tool.targetKind } : {}),
            ...(tool.sliceName !== undefined ? { sliceName: tool.sliceName } : {}),
            ...(tool.dataSourceKey !== undefined ? { dataSourceKey: tool.dataSourceKey } : {}),
            ...(tool.requiredAction !== undefined ? { requiredAction: tool.requiredAction } : {}),
            ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
            authorized: authz.allowed,
          });
        }
      } catch (error) {
        if (error instanceof McpReadOnlyViolationError) {
          await auditLogger.logEvent({
            actorUserId: mcpAuthed.session.user.userId,
            eventAction: 'MCP_TOOLS_LISTED',
            channel: 'MCP',
            resourceKind: 'mcp_tool',
            permHash: mcpAuthed.session.permHash,
            decision: 'DENY',
            detail: { reason: 'mcp_readonly_violation', message: error.message },
          });
          sendError(res, 403, 'MCP_READONLY_VIOLATION', error.message);
          return;
        }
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

      const pointer = await pointerAdapter.readPointerAsync(domainExtension.domainId);
      const dataVersion = pointer?.activeVersion ?? 'uninitialized';

      await auditLogger.logEvent({
        actorUserId: mcpAuthed.session.user.userId,
        eventAction: 'MCP_TOOLS_LISTED',
        channel: 'MCP',
        resourceKind: 'mcp_tool',
        permHash: mcpAuthed.session.permHash,
        decision: 'ALLOW',
        detail: {
          domainId: domainExtension.domainId,
          toolCount: toolViews.length,
          clientId: mcpAuthed.clientId,
        },
      });

      const payload: McpToolsListResponse = {
        ok: true,
        domainId: domainExtension.domainId,
        dataVersion,
        securityEpoch: mcpAuthed.session.securityEpoch,
        permHash: mcpAuthed.session.permHash,
        tools: toolViews,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST' && path === '/api/mcp/tools/call') {
      const mcpAuthed = await requireMcpAuth(req, res);
      if (!mcpAuthed) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_DEVICE_REQUEST', 'Invalid JSON request body');
        return;
      }

      const toolName = typeof body.name === 'string' ? body.name.trim() : '';
      if (!toolName) {
        sendError(res, 400, 'INVALID_DEVICE_REQUEST', 'Missing required tool name');
        return;
      }
      if (
        body.arguments !== undefined &&
        (body.arguments === null ||
          typeof body.arguments !== 'object' ||
          Array.isArray(body.arguments))
      ) {
        sendError(res, 400, 'INVALID_DEVICE_REQUEST', 'Tool arguments must be a JSON object');
        return;
      }
      const toolArgs = (body.arguments as Readonly<Record<string, unknown>> | undefined) ?? {};

      const pointer = await pointerAdapter.readPointerAsync(domainExtension.domainId);
      const dataVersion = pointer?.activeVersion ?? 'uninitialized';

      try {
        const toolDef = mcpRegistry.get(toolName);
        const matchedMcpSources = toolDef
          ? findMatchingMcpDataSources(toolDef, domainExtension)
          : [];
        const explicitDsKey = toolDef?.dataSourceKey?.trim() || '';
        const resolvedDsKey =
          explicitDsKey ||
          (matchedMcpSources.length === 1 ? matchedMcpSources[0]!.key : undefined);
        const builtPrincipal = await buildEffectivePrincipal(mcpAuthed.session, {
          activeDrilldownDataSourceKey: resolvedDsKey,
        });
        if (!builtPrincipal.allowed) {
          await auditLogger.logEvent({
            actorUserId: mcpAuthed.session.user.userId,
            eventAction: 'MCP_TOOL_CALL',
            channel: 'MCP',
            resourceKind: toolDef?.targetKind ?? 'mcp_tool',
            permHash: mcpAuthed.session.permHash,
            decision: 'DENY',
            detail: { toolName, reason: 'user_inactive', clientId: mcpAuthed.clientId },
          });
          sendError(res, 403, 'FORBIDDEN', 'User account is inactive in organization directory');
          return;
        }
        const manifest =
          dataVersion !== 'uninitialized'
            ? await pointerAdapter.readManifestForVersionAsync(domainExtension.domainId, dataVersion)
            : null;
        const effectivePermissions = await resolveMcpEffectivePermissions(mcpAuthed.session);
        const outcome = await executeMcpTool({
          toolName,
          args: toolArgs,
          registry: mcpRegistry,
          domainExtension,
          session: mcpAuthed.session,
          orgStore,
          cerbosRuntimeEnv,
          authorizer: permissionsAuthorizer,
          cerbosService,
          lakeRoot,
          dataVersion,
          maxRows: authConfig.mcp.maxRowsPerCall,
          principalOverride: builtPrincipal.principal,
          ...(objectStorage ? { objectStorage } : {}),
          ...(options.slicePruner ? { slicePruner: options.slicePruner } : {}),
          manifest,
          publishedAt: pointer?.switchedAt ?? manifest?.generatedAt ?? null,
          effectivePermissions,
          tokenScope: mcpAuthed.scope,
          domainDb,
          resolvePrincipalForDataSource: async (dsKey?: string) => {
            const dsBuilt = await buildEffectivePrincipal(mcpAuthed.session, {
              ...(dsKey ? { activeDrilldownDataSourceKey: dsKey } : {}),
            });
            return dsBuilt.allowed ? dsBuilt.principal : null;
          },
        });

        if (!outcome.allowed) {
          await auditLogger.logEvent({
            actorUserId: mcpAuthed.session.user.userId,
            eventAction: 'MCP_TOOL_CALL',
            channel: 'MCP',
            resourceKind: outcome.resourceKind,
            permHash: mcpAuthed.session.permHash,
            decision: 'DENY',
            detail: {
              domainId: domainExtension.domainId,
              toolName,
              readOnly: toolDef?.readOnly !== false,
              ...(toolDef?.dataSourceKey ? { dataSourceKey: toolDef.dataSourceKey } : {}),
              ...(toolDef?.requiredAction ? { requiredAction: toolDef.requiredAction } : {}),
              reason: outcome.reason,
              clientId: mcpAuthed.clientId,
            },
          });
          if (outcome.reason === 'mcp_write_scope_required') {
            sendError(
              res,
              403,
              'MCP_WRITE_SCOPE_REQUIRED',
              `MCP tool "${toolName}" requires the "mcp:write" scope`,
            );
            return;
          }
          sendError(res, 403, 'FORBIDDEN', 'MCP tool call denied by authorization policy');
          return;
        }

        await auditLogger.logEvent({
          actorUserId: mcpAuthed.session.user.userId,
          eventAction: 'MCP_TOOL_CALL',
          channel: 'MCP',
          resourceKind: outcome.resourceKind,
          permHash: mcpAuthed.session.permHash,
          decision: 'ALLOW',
          detail: {
            domainId: domainExtension.domainId,
            toolName,
            readOnly: outcome.result.readOnly,
            ...(toolDef?.dataSourceKey ? { dataSourceKey: toolDef.dataSourceKey } : {}),
            ...(toolDef?.requiredAction ? { requiredAction: toolDef.requiredAction } : {}),
            clientId: mcpAuthed.clientId,
            dataVersion,
            ...(outcome.result.whereSql ? { whereSql: outcome.result.whereSql } : {}),
          },
        });
        sendJson(res, 200, outcome.result);
        return;
      } catch (error) {
        if (error instanceof DomainDbAccessDeniedError) {
          await auditLogger.logEvent({
            actorUserId: mcpAuthed.session.user.userId,
            eventAction: 'MCP_TOOL_CALL',
            channel: 'MCP',
            resourceKind: 'mcp_tool',
            permHash: mcpAuthed.session.permHash,
            decision: 'DENY',
            detail: {
              domainId: domainExtension.domainId,
              toolName,
              reason: 'domain_db_access_denied',
              message: error.message,
              clientId: mcpAuthed.clientId,
            },
          });
          sendError(res, 403, 'FORBIDDEN', error.message);
          return;
        }
        if (error instanceof McpToolNotFoundError) {
          await auditLogger.logEvent({
            actorUserId: mcpAuthed.session.user.userId,
            eventAction: 'MCP_TOOL_CALL',
            channel: 'MCP',
            resourceKind: 'mcp_tool',
            permHash: mcpAuthed.session.permHash,
            decision: 'DENY',
            detail: { toolName, reason: 'not_found', clientId: mcpAuthed.clientId },
          });
          sendError(res, 404, 'MCP_TOOL_NOT_FOUND', error.message);
          return;
        }
        if (error instanceof McpToolAuthorizationError) {
          await auditLogger.logEvent({
            actorUserId: mcpAuthed.session.user.userId,
            eventAction: 'MCP_TOOL_CALL',
            channel: 'MCP',
            resourceKind: 'mcp_tool',
            permHash: mcpAuthed.session.permHash,
            decision: 'DENY',
            detail: { toolName, reason: error.reason, clientId: mcpAuthed.clientId },
          });
          sendError(res, 403, 'FORBIDDEN', error.message);
          return;
        }
        if (error instanceof McpToolInputError) {
          await auditLogger.logEvent({
            actorUserId: mcpAuthed.session.user.userId,
            eventAction: 'MCP_TOOL_CALL',
            channel: 'MCP',
            resourceKind: 'mcp_tool',
            permHash: mcpAuthed.session.permHash,
            decision: 'DENY',
            detail: { toolName, reason: error.code, clientId: mcpAuthed.clientId },
          });
          sendError(res, 400, 'INVALID_DEVICE_REQUEST', error.message);
          return;
        }
        if (error instanceof McpReadOnlyViolationError) {
          await auditLogger.logEvent({
            actorUserId: mcpAuthed.session.user.userId,
            eventAction: 'MCP_TOOL_CALL',
            channel: 'MCP',
            resourceKind: 'mcp_tool',
            permHash: mcpAuthed.session.permHash,
            decision: 'DENY',
            detail: { toolName, reason: 'mcp_readonly_violation', clientId: mcpAuthed.clientId },
          });
          sendError(res, 403, 'MCP_READONLY_VIOLATION', error.message);
          return;
        }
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
    }

    if (path === '/mcp') {
      const cors = resolveMcpCorsHeaders(req, authConfig.allowedOrigins, authConfig.cookieSecure);
      if (!cors.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin MCP request rejected');
        return;
      }

      const mcpHeaders: Record<string, string> = {
        ...cors.headers,
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      };

      if (method === 'OPTIONS') {
        sendMcpNoContent(res, 204, {
          ...cors.headers,
          allow: 'POST, GET, DELETE, OPTIONS',
        });
        return;
      }

      if (method === 'GET') {
        sendJson(
          res,
          405,
          {
            ok: false,
            code: 'METHOD_NOT_ALLOWED',
            message: 'SSE streaming on GET /mcp is not supported; use POST /mcp for JSON-RPC requests',
          },
          { ...mcpHeaders, allow: 'POST, OPTIONS' },
        );
        return;
      }

      if (method === 'DELETE') {
        sendJson(
          res,
          405,
          {
            ok: false,
            code: 'METHOD_NOT_ALLOWED',
            message: 'Stateless Streamable HTTP mode does not maintain server-side MCP sessions',
          },
          { ...mcpHeaders, allow: 'POST, OPTIONS' },
        );
        return;
      }

      if (method !== 'POST') {
        sendJson(
          res,
          405,
          {
            ok: false,
            code: 'METHOD_NOT_ALLOWED',
            message: `Method ${method} not allowed on /mcp`,
          },
          { ...mcpHeaders, allow: 'POST, OPTIONS' },
        );
        return;
      }

      const mcpAuthed = await requireMcpStreamableHttpAuth(req, res, cors.headers);
      if (!mcpAuthed) {
        return;
      }

      const rawBody = await readJsonRpcBody(req);
      if (!rawBody.ok) {
        if (rawBody.reason === 'too_large') {
          sendJson(
            res,
            413,
            buildJsonRpcError(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'JSON-RPC payload exceeds size limit'),
            mcpHeaders,
          );
          return;
        }
        sendJson(
          res,
          400,
          buildJsonRpcError(null, JSON_RPC_ERROR_CODES.PARSE_ERROR, 'Invalid JSON payload'),
          mcpHeaders,
        );
        return;
      }

      const parsedRpc = parseJsonRpcRequest(rawBody.value);
      if (!parsedRpc.ok) {
        sendJson(res, 400, parsedRpc.response, mcpHeaders);
        return;
      }

      const { request: rpcReq, isNotification } = parsedRpc;

      if (isNotification) {
        sendMcpNoContent(res, 202, cors.headers);
        return;
      }

      const responseId = rpcReq.id ?? null;

      if (rpcReq.method === 'initialize') {
        const requestedVersion = isPlainObject(rpcReq.params)
          ? rpcReq.params.protocolVersion
          : undefined;
        const protocolVersion = negotiateMcpProtocolVersion(requestedVersion);
        sendJson(
          res,
          200,
          buildJsonRpcSuccess(responseId, {
            protocolVersion,
            capabilities: {
              tools: {},
            },
            serverInfo: mcpServerInfo,
          }),
          {
            ...cors.headers,
            'mcp-protocol-version': protocolVersion,
          },
        );
        return;
      }

      if (rpcReq.method === 'ping') {
        sendJson(res, 200, buildJsonRpcSuccess(responseId, {}), mcpHeaders);
        return;
      }

      if (rpcReq.method === 'tools/list') {
        const baseBuilt = await buildEffectivePrincipal(mcpAuthed.session);
        if (!baseBuilt.allowed) {
          await auditLogger.logEvent({
            actorUserId: mcpAuthed.session.user.userId,
            eventAction: 'MCP_TOOLS_LISTED',
            channel: 'MCP',
            resourceKind: 'mcp_tool',
            permHash: mcpAuthed.session.permHash,
            decision: 'DENY',
            detail: { reason: 'user_inactive', transport: 'streamable_http', clientId: mcpAuthed.clientId },
          });
          sendJson(
            res,
            200,
            buildJsonRpcError(
              responseId,
              JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
              'User account is inactive in organization directory',
              { code: 'FORBIDDEN' },
            ),
            mcpHeaders,
          );
          return;
        }

        const principalByDsKey = new Map<string, CerbosPrincipal>([['', baseBuilt.principal]]);
        const effectivePermissions = await resolveMcpEffectivePermissions(mcpAuthed.session);
        const registeredTools = mcpRegistry.list();
        const visibleTools: ReturnType<typeof toMcpToolProtocolDescriptor>[] = [];
        try {
          for (const tool of registeredTools) {
            mcpRegistry.verifyLiveReadOnly(tool.name, domainExtension);
            const matchedMcpSources = findMatchingMcpDataSources(tool, domainExtension);
            const explicitDsKey = tool.dataSourceKey?.trim() || '';
            const resolvedDsKey =
              explicitDsKey || (matchedMcpSources.length === 1 ? matchedMcpSources[0]!.key : '');
            let toolPrincipal = principalByDsKey.get(resolvedDsKey);
            if (!toolPrincipal) {
              const dsBuilt = await buildEffectivePrincipal(mcpAuthed.session, {
                activeDrilldownDataSourceKey: resolvedDsKey || undefined,
              });
              if (!dsBuilt.allowed) {
                await auditLogger.logEvent({
                  actorUserId: mcpAuthed.session.user.userId,
                  eventAction: 'MCP_TOOLS_LISTED',
                  channel: 'MCP',
                  resourceKind: 'mcp_tool',
                  permHash: mcpAuthed.session.permHash,
                  decision: 'DENY',
                  detail: { reason: 'user_inactive', transport: 'streamable_http', clientId: mcpAuthed.clientId },
                });
                sendJson(
                  res,
                  200,
                  buildJsonRpcError(
                    responseId,
                    JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
                    'User account is inactive in organization directory',
                    { code: 'FORBIDDEN' },
                  ),
                  mcpHeaders,
                );
                return;
              }
              toolPrincipal = dsBuilt.principal;
              principalByDsKey.set(resolvedDsKey, toolPrincipal);
            }
            const authz = await authorizeMcpTool({
              tool,
              domainExtension,
              principal: toolPrincipal,
              authorizer: permissionsAuthorizer,
              cerbosService,
              tokenScope: mcpAuthed.scope,
              effectivePermissions,
            });
            if (authz.allowed) {
              visibleTools.push(toMcpToolProtocolDescriptor(tool));
            }
          }
        } catch (error) {
          if (error instanceof McpReadOnlyViolationError) {
            await auditLogger.logEvent({
              actorUserId: mcpAuthed.session.user.userId,
              eventAction: 'MCP_TOOLS_LISTED',
              channel: 'MCP',
              resourceKind: 'mcp_tool',
              permHash: mcpAuthed.session.permHash,
              decision: 'DENY',
              detail: {
                reason: 'mcp_readonly_violation',
                message: error.message,
                transport: 'streamable_http',
                clientId: mcpAuthed.clientId,
              },
            });
            sendJson(
              res,
              200,
              buildJsonRpcError(responseId, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, error.message, {
                code: 'MCP_READONLY_VIOLATION',
              }),
              mcpHeaders,
            );
            return;
          }
          if (error instanceof CerbosUnavailableError) {
            sendJson(
              res,
              200,
              buildJsonRpcError(responseId, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, error.message, {
                code: 'CERBOS_UNAVAILABLE',
              }),
              mcpHeaders,
            );
            return;
          }
          if (error instanceof ManifestIntegrityError) {
            sendJson(
              res,
              200,
              buildJsonRpcError(responseId, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, error.message, {
                code: 'MANIFEST_INTEGRITY_ERROR',
              }),
              mcpHeaders,
            );
            return;
          }
          throw error;
        }

        await auditLogger.logEvent({
          actorUserId: mcpAuthed.session.user.userId,
          eventAction: 'MCP_TOOLS_LISTED',
          channel: 'MCP',
          resourceKind: 'mcp_tool',
          permHash: mcpAuthed.session.permHash,
          decision: 'ALLOW',
          detail: {
            domainId: domainExtension.domainId,
            toolCount: visibleTools.length,
            clientId: mcpAuthed.clientId,
            transport: 'streamable_http',
          },
        });

        sendJson(
          res,
          200,
          buildJsonRpcSuccess(responseId, {
            tools: visibleTools,
          }),
          mcpHeaders,
        );
        return;
      }

      if (rpcReq.method === 'tools/call') {
        if (!isPlainObject(rpcReq.params)) {
          sendJson(
            res,
            200,
            buildJsonRpcError(
              responseId,
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              'tools/call requires an object params payload',
            ),
            mcpHeaders,
          );
          return;
        }
        const toolName =
          typeof rpcReq.params.name === 'string' ? rpcReq.params.name.trim() : '';
        if (!toolName) {
          sendJson(
            res,
            200,
            buildJsonRpcError(
              responseId,
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              'Missing required tool name',
            ),
            mcpHeaders,
          );
          return;
        }
        if (
          rpcReq.params.arguments !== undefined &&
          !isPlainObject(rpcReq.params.arguments)
        ) {
          sendJson(
            res,
            200,
            buildJsonRpcError(
              responseId,
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              'Tool arguments must be a JSON object',
            ),
            mcpHeaders,
          );
          return;
        }
        const toolArgs =
          (rpcReq.params.arguments as Readonly<Record<string, unknown>> | undefined) ?? {};

        const pointer = await pointerAdapter.readPointerAsync(domainExtension.domainId);
        const dataVersion = pointer?.activeVersion ?? 'uninitialized';

        try {
          const toolDef = mcpRegistry.get(toolName);
          const matchedMcpSources = toolDef
            ? findMatchingMcpDataSources(toolDef, domainExtension)
            : [];
          const explicitDsKey = toolDef?.dataSourceKey?.trim() || '';
          const resolvedDsKey =
            explicitDsKey ||
            (matchedMcpSources.length === 1 ? matchedMcpSources[0]!.key : undefined);
          const builtPrincipal = await buildEffectivePrincipal(mcpAuthed.session, {
            activeDrilldownDataSourceKey: resolvedDsKey,
          });
          if (!builtPrincipal.allowed) {
            await auditLogger.logEvent({
              actorUserId: mcpAuthed.session.user.userId,
              eventAction: 'MCP_TOOL_CALL',
              channel: 'MCP',
              resourceKind: toolDef?.targetKind ?? 'mcp_tool',
              permHash: mcpAuthed.session.permHash,
              decision: 'DENY',
              detail: {
                toolName,
                reason: 'user_inactive',
                clientId: mcpAuthed.clientId,
                transport: 'streamable_http',
              },
            });
            sendJson(
              res,
              200,
              buildJsonRpcSuccess(
                responseId,
                buildMcpToolCallProtocolResult(
                  {
                    ok: false,
                    code: 'FORBIDDEN',
                    message: 'User account is inactive in organization directory',
                  },
                  true,
                ),
              ),
              mcpHeaders,
            );
            return;
          }
          const manifest =
            dataVersion !== 'uninitialized'
              ? await pointerAdapter.readManifestForVersionAsync(domainExtension.domainId, dataVersion)
              : null;
          const effectivePermissions = await resolveMcpEffectivePermissions(mcpAuthed.session);
          const outcome = await executeMcpTool({
            toolName,
            args: toolArgs,
            registry: mcpRegistry,
            domainExtension,
            session: mcpAuthed.session,
            orgStore,
            cerbosRuntimeEnv,
            authorizer: permissionsAuthorizer,
            cerbosService,
            lakeRoot,
            dataVersion,
            maxRows: authConfig.mcp.maxRowsPerCall,
            principalOverride: builtPrincipal.principal,
            ...(objectStorage ? { objectStorage } : {}),
            ...(options.slicePruner ? { slicePruner: options.slicePruner } : {}),
            manifest,
            publishedAt: pointer?.switchedAt ?? manifest?.generatedAt ?? null,
            effectivePermissions,
            tokenScope: mcpAuthed.scope,
            domainDb,
            resolvePrincipalForDataSource: async (dsKey?: string) => {
              const dsBuilt = await buildEffectivePrincipal(mcpAuthed.session, {
                ...(dsKey ? { activeDrilldownDataSourceKey: dsKey } : {}),
              });
              return dsBuilt.allowed ? dsBuilt.principal : null;
            },
          });

          if (!outcome.allowed) {
            const denyCode =
              outcome.reason === 'mcp_write_scope_required'
                ? 'MCP_WRITE_SCOPE_REQUIRED'
                : 'FORBIDDEN';
            const denyMessage =
              outcome.reason === 'mcp_write_scope_required'
                ? `MCP tool "${toolName}" requires the "mcp:write" scope`
                : 'MCP tool call denied by authorization policy';
            await auditLogger.logEvent({
              actorUserId: mcpAuthed.session.user.userId,
              eventAction: 'MCP_TOOL_CALL',
              channel: 'MCP',
              resourceKind: outcome.resourceKind,
              permHash: mcpAuthed.session.permHash,
              decision: 'DENY',
              detail: {
                domainId: domainExtension.domainId,
                toolName,
                readOnly: toolDef?.readOnly !== false,
                ...(toolDef?.dataSourceKey ? { dataSourceKey: toolDef.dataSourceKey } : {}),
                ...(toolDef?.requiredAction ? { requiredAction: toolDef.requiredAction } : {}),
                reason: outcome.reason,
                clientId: mcpAuthed.clientId,
                transport: 'streamable_http',
              },
            });
            sendJson(
              res,
              200,
              buildJsonRpcSuccess(
                responseId,
                buildMcpToolCallProtocolResult(
                  {
                    ok: false,
                    code: denyCode,
                    reason: outcome.reason,
                    message: denyMessage,
                  },
                  true,
                ),
              ),
              mcpHeaders,
            );
            return;
          }

          await auditLogger.logEvent({
            actorUserId: mcpAuthed.session.user.userId,
            eventAction: 'MCP_TOOL_CALL',
            channel: 'MCP',
            resourceKind: outcome.resourceKind,
            permHash: mcpAuthed.session.permHash,
            decision: 'ALLOW',
            detail: {
              domainId: domainExtension.domainId,
              toolName,
              readOnly: outcome.result.readOnly,
              ...(toolDef?.dataSourceKey ? { dataSourceKey: toolDef.dataSourceKey } : {}),
              ...(toolDef?.requiredAction ? { requiredAction: toolDef.requiredAction } : {}),
              clientId: mcpAuthed.clientId,
              dataVersion,
              transport: 'streamable_http',
              ...(outcome.result.whereSql ? { whereSql: outcome.result.whereSql } : {}),
            },
          });

          sendJson(
            res,
            200,
            buildJsonRpcSuccess(responseId, buildMcpToolCallProtocolResult(outcome.result, false)),
            mcpHeaders,
          );
          return;
        } catch (error) {
          if (error instanceof DomainDbAccessDeniedError) {
            await auditLogger.logEvent({
              actorUserId: mcpAuthed.session.user.userId,
              eventAction: 'MCP_TOOL_CALL',
              channel: 'MCP',
              resourceKind: 'mcp_tool',
              permHash: mcpAuthed.session.permHash,
              decision: 'DENY',
              detail: {
                domainId: domainExtension.domainId,
                toolName,
                reason: 'domain_db_access_denied',
                message: error.message,
                clientId: mcpAuthed.clientId,
                transport: 'streamable_http',
              },
            });
            sendJson(
              res,
              200,
              buildJsonRpcSuccess(
                responseId,
                buildMcpToolCallProtocolResult(
                  {
                    ok: false,
                    code: 'FORBIDDEN',
                    message: error.message,
                  },
                  true,
                ),
              ),
              mcpHeaders,
            );
            return;
          }
          if (error instanceof McpToolNotFoundError) {
            await auditLogger.logEvent({
              actorUserId: mcpAuthed.session.user.userId,
              eventAction: 'MCP_TOOL_CALL',
              channel: 'MCP',
              resourceKind: 'mcp_tool',
              permHash: mcpAuthed.session.permHash,
              decision: 'DENY',
              detail: {
                toolName,
                reason: 'not_found',
                clientId: mcpAuthed.clientId,
                transport: 'streamable_http',
              },
            });
            sendJson(
              res,
              200,
              buildJsonRpcError(responseId, JSON_RPC_ERROR_CODES.INVALID_PARAMS, error.message, {
                code: 'MCP_TOOL_NOT_FOUND',
              }),
              mcpHeaders,
            );
            return;
          }
          if (error instanceof McpToolAuthorizationError) {
            await auditLogger.logEvent({
              actorUserId: mcpAuthed.session.user.userId,
              eventAction: 'MCP_TOOL_CALL',
              channel: 'MCP',
              resourceKind: 'mcp_tool',
              permHash: mcpAuthed.session.permHash,
              decision: 'DENY',
              detail: {
                toolName,
                reason: error.reason,
                clientId: mcpAuthed.clientId,
                transport: 'streamable_http',
              },
            });
            sendJson(
              res,
              200,
              buildJsonRpcSuccess(
                responseId,
                buildMcpToolCallProtocolResult(
                  {
                    ok: false,
                    code: 'FORBIDDEN',
                    reason: error.reason,
                    message: error.message,
                  },
                  true,
                ),
              ),
              mcpHeaders,
            );
            return;
          }
          if (error instanceof McpToolInputError) {
            await auditLogger.logEvent({
              actorUserId: mcpAuthed.session.user.userId,
              eventAction: 'MCP_TOOL_CALL',
              channel: 'MCP',
              resourceKind: 'mcp_tool',
              permHash: mcpAuthed.session.permHash,
              decision: 'DENY',
              detail: {
                toolName,
                reason: error.code,
                clientId: mcpAuthed.clientId,
                transport: 'streamable_http',
              },
            });
            sendJson(
              res,
              200,
              buildJsonRpcSuccess(
                responseId,
                buildMcpToolCallProtocolResult(
                  {
                    ok: false,
                    code: error.code,
                    message: error.message,
                  },
                  true,
                ),
              ),
              mcpHeaders,
            );
            return;
          }
          if (error instanceof McpReadOnlyViolationError) {
            await auditLogger.logEvent({
              actorUserId: mcpAuthed.session.user.userId,
              eventAction: 'MCP_TOOL_CALL',
              channel: 'MCP',
              resourceKind: 'mcp_tool',
              permHash: mcpAuthed.session.permHash,
              decision: 'DENY',
              detail: {
                toolName,
                reason: 'mcp_readonly_violation',
                clientId: mcpAuthed.clientId,
                transport: 'streamable_http',
              },
            });
            sendJson(
              res,
              200,
              buildJsonRpcSuccess(
                responseId,
                buildMcpToolCallProtocolResult(
                  {
                    ok: false,
                    code: 'MCP_READONLY_VIOLATION',
                    message: error.message,
                  },
                  true,
                ),
              ),
              mcpHeaders,
            );
            return;
          }
          if (error instanceof CerbosUnavailableError) {
            sendJson(
              res,
              200,
              buildJsonRpcError(responseId, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, error.message, {
                code: 'CERBOS_UNAVAILABLE',
              }),
              mcpHeaders,
            );
            return;
          }
          if (error instanceof ManifestIntegrityError) {
            sendJson(
              res,
              200,
              buildJsonRpcError(responseId, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, error.message, {
                code: 'MANIFEST_INTEGRITY_ERROR',
              }),
              mcpHeaders,
            );
            return;
          }
          throw error;
        }
      }

      sendJson(
        res,
        200,
        buildJsonRpcError(
          responseId,
          JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
          `Method "${rpcReq.method}" not found`,
        ),
        mcpHeaders,
      );
      return;
    }
    fellThrough = true;
  };

  await dispatch();
  return !fellThrough || res.headersSent || res.writableEnded;
}
