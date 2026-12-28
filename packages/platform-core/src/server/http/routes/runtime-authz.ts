import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiErrorEnvelope, ErrorCode, StatusViewerRole } from '@local-bi/contracts';
import { isGuestSession } from '../../../auth/guest-session.ts';
import type { PlatformSession } from '../../../auth/session-store.ts';
import type { PlatformServerRuntime } from '../../runtime.ts';
import type { TypedHttpAuthFailure, TypedHttpAuthResult, TypedHttpAuthzRuntime } from '../types.ts';

function safePathnameFromUrl(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost').pathname;
  } catch {
    return (rawUrl ?? '/').split('?')[0] || '/';
  }
}

/**
 * Returns the real Node `IncomingMessage` when invoked via `createNodeHonoBridge`,
 * or synthesizes a minimal header carrier for direct Fetch `app.request(...)` calls.
 * Never fabricates a `Host` header from `request.url` so CSRF verification fails closed.
 */
export function toIncomingMessageLike(
  request: Request,
  incoming?: IncomingMessage,
): IncomingMessage {
  if (incoming) {
    return incoming;
  }
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  let pathnameAndSearch = '/';
  try {
    const parsed = new URL(request.url);
    pathnameAndSearch = `${parsed.pathname}${parsed.search}`;
  } catch {
    pathnameAndSearch = '/';
  }
  return {
    method: request.method,
    url: pathnameAndSearch,
    headers,
  } as unknown as IncomingMessage;
}

/**
 * Delegates login allowlist enforcement to `rt.enforceLoginAllowlistForSession` via a
 * lightweight response-capture shim so typed routes reuse 100% identical org-alias and
 * department-catalog allowlist logic with zero duplication or drift.
 */
async function checkLoginAllowlistViaRuntime(
  rt: PlatformServerRuntime,
  session: PlatformSession,
): Promise<TypedHttpAuthFailure | null> {
  let capturedStatus = 403;
  let capturedHeaders: Record<string, string | string[]> = {};
  let capturedBody = '';

  const captureTarget = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | string[]) {
      capturedHeaders[name.toLowerCase()] = value;
    },
    writeHead(statusCode: number, headers?: Record<string, string | string[]>) {
      capturedStatus = statusCode;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          capturedHeaders[k.toLowerCase()] = v;
        }
      }
      captureTarget.headersSent = true;
      return captureTarget;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        capturedBody += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
      captureTarget.writableEnded = true;
      return captureTarget;
    },
  };
  const captureRes = captureTarget as unknown as ServerResponse;

  const allowed = await rt.enforceLoginAllowlistForSession(captureRes, session);
  if (allowed) {
    return null;
  }

  let parsed: Partial<ApiErrorEnvelope> = {};
  try {
    parsed = JSON.parse(capturedBody) as Partial<ApiErrorEnvelope>;
  } catch {
    // Fall back to canonical fail-closed denial below.
  }

  const rawSetCookie = capturedHeaders['set-cookie'];
  const setCookies =
    typeof rawSetCookie === 'string'
      ? [rawSetCookie]
      : Array.isArray(rawSetCookie)
        ? rawSetCookie
        : undefined;

  const statusCode: 401 | 403 | 503 =
    capturedStatus === 401 || capturedStatus === 403 || capturedStatus === 503
      ? capturedStatus
      : 403;

  return {
    ok: false,
    statusCode,
    code: (parsed.code as ErrorCode | undefined) ?? 'LOGIN_NOT_ALLOWED',
    message: parsed.message ?? 'Your account is not in the permitted login allowlist',
    ...(parsed.action ? { action: parsed.action } : {}),
    ...(setCookies && setCookies.length > 0 ? { setCookies } : {}),
    alreadyAudited: true,
  };
}

/**
 * Adapts `PlatformServerRuntime` into the decoupled `TypedHttpAuthzRuntime` interface
 * consumed by declarative `authz(...)` middleware on typed Hono routes.
 */
export function createPlatformHttpAuthzRuntime(
  rt: PlatformServerRuntime,
): TypedHttpAuthzRuntime {
  return {
    allowedOrigins: rt.authConfig.allowedOrigins,
    cookieSecure: rt.authConfig.cookieSecure,
    pdp: rt.pdp,

    async resolveOptionalViewerRole({ request, incoming }): Promise<StatusViewerRole> {
      return rt.resolveOptionalViewerRole(toIncomingMessageLike(request, incoming));
    },

    verifyCsrf({ request, incoming, authMethod }) {
      const reqLike = toIncomingMessageLike(request, incoming);
      return rt.verifyCsrfSameOrigin(reqLike, {
        requireOriginOrReferer: authMethod !== 'bearer',
      });
    },

    async auditLog(entry) {
      await rt.auditLogger.logEvent({
        actorUserId: entry.actorUserId,
        eventAction: entry.eventAction,
        channel: entry.channel,
        resourceKind: entry.resourceKind,
        ...(entry.permHash !== undefined ? { permHash: entry.permHash } : {}),
        decision: entry.decision,
        detail: entry.detail ?? {},
      });
    },

    async authenticate({
      request,
      incoming,
      requireAdmin,
      resourceKind,
    }): Promise<TypedHttpAuthResult> {
      const reqLike = toIncomingMessageLike(request, incoming);
      const { auth, epochState } = await rt.authenticateWithControlPlane(reqLike);

      if (!auth.ok) {
        if (auth.code === 'SESSION_REVOKED') {
          return {
            ok: false,
            statusCode: auth.statusCode === 401 ? 401 : 403,
            code: 'SESSION_REVOKED',
            message: auth.message,
            action: 'PURGE_LOCAL_CACHE',
            setCookies: [rt.buildClearSessionCookie(), rt.buildClearOauthTxCookie()],
            alreadyAudited: true,
          };
        }
        return {
          ok: false,
          statusCode: auth.statusCode,
          code: auth.code,
          message: auth.message,
          ...(auth.action ? { action: auth.action } : {}),
          alreadyAudited: true,
        };
      }

      const allowlistFailure = await checkLoginAllowlistViaRuntime(rt, auth.session);
      if (allowlistFailure) {
        return allowlistFailure;
      }

      const effectiveResourceKind = resourceKind ?? 'auth_security_epoch';
      if (isGuestSession(auth.session)) {
        if (requireAdmin) {
          await rt.auditLogger.logEvent({
            actorUserId: auth.session.user.userId,
            eventAction: 'ADMIN_ACCESS_DENIED',
            channel: 'ADMIN_API',
            resourceKind: effectiveResourceKind,
            permHash: auth.session.permHash,
            decision: 'DENY',
            detail: {
              method: reqLike.method ?? 'GET',
              path: safePathnameFromUrl(reqLike.url),
              reason: 'guest_read_only',
              roles: auth.session.user.roles,
            },
          });
          return {
            ok: false,
            statusCode: 403,
            code: 'FORBIDDEN',
            message: 'Guest sessions are read-only',
            alreadyAudited: true,
          };
        }
        return {
          ok: true,
          session: auth.session,
          authMethod: auth.authMethod,
          isAdmin: false,
          policyRevision: epochState.policyRevision,
          epochState,
        };
      }

      const effectiveIdentity = rt.orgSyncService.resolveEffectiveIdentity(auth.session.user);
      if (!effectiveIdentity.allowed) {
        rt.sessionStore.revokeUserSessions(auth.session.user.userId);
        await rt.controlPlaneStore.revokeUserSessions(
          auth.session.user.userId,
          'ORG_USER_INACTIVE',
        );
        await rt.sessionBridge?.flush();
        if (requireAdmin) {
          await rt.auditLogger.logEvent({
            actorUserId: auth.session.user.userId,
            eventAction: 'ADMIN_ACCESS_DENIED',
            channel: 'ADMIN_API',
            resourceKind: effectiveResourceKind,
            permHash: auth.session.permHash,
            decision: 'DENY',
            detail: {
              method: reqLike.method ?? 'GET',
              path: safePathnameFromUrl(reqLike.url),
              reason: effectiveIdentity.reason ?? 'user_inactive',
              roles: auth.session.user.roles,
            },
          });
        }
        return {
          ok: false,
          statusCode: 403,
          code: 'SESSION_REVOKED',
          message: 'User account is inactive in organization directory',
          action: 'PURGE_LOCAL_CACHE',
          setCookies: [rt.buildClearSessionCookie(), rt.buildClearOauthTxCookie()],
          alreadyAudited: true,
        };
      }

      const resolvedAdmin = await rt.resolveIdentityWithRbacAdmin(effectiveIdentity.identity);
      if (requireAdmin && !resolvedAdmin.isAdmin) {
        await rt.auditLogger.logEvent({
          actorUserId: auth.session.user.userId,
          eventAction: 'ADMIN_ACCESS_DENIED',
          channel: 'ADMIN_API',
          resourceKind: effectiveResourceKind,
          permHash: auth.session.permHash,
          decision: 'DENY',
          detail: {
            method: reqLike.method ?? 'GET',
            path: safePathnameFromUrl(reqLike.url),
            reason: 'platform_admin_required',
            roles: effectiveIdentity.identity.roles,
          },
        });
        return {
          ok: false,
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Platform admin role required',
          alreadyAudited: true,
        };
      }

      return {
        ok: true,
        session: auth.session,
        authMethod: auth.authMethod,
        isAdmin: resolvedAdmin.isAdmin,
        policyRevision: epochState.policyRevision,
        epochState,
      };
    },
  };
}
