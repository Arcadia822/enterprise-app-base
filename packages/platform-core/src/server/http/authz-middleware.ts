import type { IncomingMessage } from 'node:http';
import type {
  AuthorizationPdp,
  DataSourceActionCheckResult,
  EffectiveDataSourcePermission,
  ErrorCode,
  StatusViewerRole,
} from '@local-bi/contracts';
import type { Context, MiddlewareHandler } from 'hono';
import { isGuestSession } from '../../auth/guest-session.ts';
import {
  verifySameOriginPost,
  type AuthMethod,
  type SameOriginCheckResult,
} from '../../auth/middleware.ts';
import { CerbosUnavailableError } from '../../cerbos/engine.ts';
import { mergeVaryHeader, toSessionView } from '../http-helpers.ts';
import {
  checkDataSourceActionWithPdp,
  checkEffectiveDataSourceAction,
} from '../request-context.ts';
import type {
  RouteAuthLevel,
  TypedHttpAuditEntry,
  TypedHttpAuthenticatedIdentity,
  TypedHttpAuthFailure,
  TypedHttpAuthResult,
  TypedHttpAuthzRuntime,
  TypedPlatformEnv,
} from './types.ts';

export type {
  RouteAuthLevel,
  TypedHttpAuditEntry,
  TypedHttpAuthenticatedIdentity,
  TypedHttpAuthFailure,
  TypedHttpAuthResult,
  TypedHttpAuthzRuntime,
};

const MUTATING_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SINGLE_VALUE_CSRF_HEADERS = ['sec-fetch-site', 'origin', 'referer', 'host'] as const;

function ensureMutableHeaders(c: Context<TypedPlatformEnv>): Headers {
  try {
    c.res.headers.set('x-mutable-probe', '1');
    c.res.headers.delete('x-mutable-probe');
    return c.res.headers;
  } catch {
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers: new Headers(c.res.headers),
    });
    return c.res.headers;
  }
}

function applyProtectedHeaders(headers: Headers): void {
  const mergedVary = mergeVaryHeader(
    mergeVaryHeader(headers.get('vary') ?? undefined, 'Cookie'),
    'Authorization',
  );
  headers.set('Vary', mergedVary);
  if (!headers.has('Cache-Control')) {
    headers.set('Cache-Control', 'no-store');
  }
}

function createProtectedErrorResponse(
  c: Context<TypedPlatformEnv>,
  statusCode: 401 | 403 | 503,
  code: ErrorCode,
  message: string,
  extra?: {
    readonly action?: 'PURGE_LOCAL_CACHE' | 'REAUTHENTICATE' | 'RELOAD_POLICY';
    readonly policyRevision?: number;
    readonly permHash?: string;
    readonly setCookies?: readonly string[];
  },
): Response {
  const envelope = {
    ok: false as const,
    code,
    message,
    ...(extra?.action ? { action: extra.action } : {}),
    ...(extra?.policyRevision !== undefined ? { policyRevision: extra.policyRevision } : {}),
    ...(extra?.permHash !== undefined ? { permHash: extra.permHash } : {}),
  };
  const res = c.json(envelope, statusCode);
  applyProtectedHeaders(res.headers);
  if (extra?.setCookies && extra.setCookies.length > 0) {
    for (const cookie of extra.setCookies) {
      res.headers.append('Set-Cookie', cookie);
    }
  }
  const requestId = c.get('requestId');
  if (requestId) {
    res.headers.set('X-Request-Id', requestId);
  }
  return res;
}

/**
 * Rejects duplicate security-sensitive CSRF headers before `verifySameOriginPost` runs.
 * Handles both Node `IncomingMessage.rawHeaders` (where Node may coalesce duplicates into
 * comma-separated strings in `req.headers`) and Fetch `Headers` (which always joins duplicates
 * with `", "`).
 */
function detectDuplicateCsrfHeaders(
  request: Request,
  incoming?: IncomingMessage,
): SameOriginCheckResult {
  if (incoming && Array.isArray(incoming.rawHeaders) && incoming.rawHeaders.length > 0) {
    const counts = new Map<string, number>();
    for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
      const name = incoming.rawHeaders[i]?.toLowerCase();
      if (!name) {
        continue;
      }
      if (
        name === 'sec-fetch-site' ||
        name === 'origin' ||
        name === 'referer' ||
        name === 'host'
      ) {
        const nextCount = (counts.get(name) ?? 0) + 1;
        counts.set(name, nextCount);
        if (nextCount > 1) {
          return { ok: false, reason: `duplicate_${name.replace(/-/g, '_')}_header` };
        }
      }
    }
  }

  for (const name of SINGLE_VALUE_CSRF_HEADERS) {
    if (incoming) {
      const raw = incoming.headers[name];
      if (Array.isArray(raw) && raw.length > 1) {
        return { ok: false, reason: `duplicate_${name.replace(/-/g, '_')}_header` };
      }
    }
    const headerVal = incoming
      ? typeof incoming.headers[name] === 'string'
        ? incoming.headers[name]
        : Array.isArray(incoming.headers[name])
          ? incoming.headers[name][0]
          : undefined
      : (request.headers.get(name) ?? undefined);

    if (headerVal !== undefined && name !== 'referer') {
      // `sec-fetch-site`, `origin`, and `host` must never contain commas or multi-token lists.
      if (headerVal.includes(',')) {
        return { ok: false, reason: `duplicate_${name.replace(/-/g, '_')}_header` };
      }
    }
  }

  return { ok: true };
}

/**
 * Builds an `IncomingMessage`-shaped header carrier for `verifySameOriginPost`.
 * NEVER falls back to `new URL(request.url).host` when the `Host` header is absent so
 * direct Fetch `Request` invocations fail closed unless `Origin`/`Referer` is explicitly
 * allowlisted in `allowedOrigins`.
 */
function toCsrfIncomingMessage(request: Request, incoming?: IncomingMessage): IncomingMessage {
  if (incoming) {
    return incoming;
  }
  const headers: Record<string, string | undefined> = {};
  const copyHeader = (name: string) => {
    const val = request.headers.get(name);
    if (val !== null) {
      headers[name] = val;
    }
  };
  copyHeader('sec-fetch-site');
  copyHeader('origin');
  copyHeader('referer');
  copyHeader('host');
  copyHeader('cookie');
  copyHeader('authorization');

  return { headers } as unknown as IncomingMessage;
}

function runCsrfVerification(
  runtime: TypedHttpAuthzRuntime,
  request: Request,
  incoming: IncomingMessage | undefined,
  authMethod: AuthMethod,
): SameOriginCheckResult {
  const duplicateCheck = detectDuplicateCsrfHeaders(request, incoming);
  if (!duplicateCheck.ok) {
    return duplicateCheck;
  }
  if (runtime.verifyCsrf) {
    return runtime.verifyCsrf({ request, incoming, authMethod });
  }
  const reqForCsrf = toCsrfIncomingMessage(request, incoming);
  return verifySameOriginPost(reqForCsrf, runtime.allowedOrigins ?? [], {
    cookieSecure: runtime.cookieSecure,
    requireOriginOrReferer: authMethod !== 'bearer',
  });
}

async function safeAuditLog(
  runtime: TypedHttpAuthzRuntime,
  c: Context<TypedPlatformEnv>,
  entry: TypedHttpAuditEntry,
): Promise<void> {
  if (!runtime.auditLog) {
    return;
  }
  try {
    await runtime.auditLog(entry);
  } catch (err) {
    c.get('logger')?.warn('typed_http_audit_log_failed', {
      eventAction: entry.eventAction,
      errorName: err instanceof Error ? err.name : 'UnknownError',
    });
  }
}

function isCerbosUnavailableError(err: unknown): boolean {
  if (err instanceof CerbosUnavailableError) {
    return true;
  }
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { readonly code?: unknown }).code === 'CERBOS_UNAVAILABLE'
  );
}

function populateAuthContext(
  c: Context<TypedPlatformEnv>,
  levelKind: RouteAuthLevel['kind'],
  authResult: TypedHttpAuthenticatedIdentity,
  resolvedIsAdmin: boolean,
  isGuest: boolean,
): void {
  c.set('authLevel', levelKind);
  c.set('session', authResult.session);
  c.set('sessionView', authResult.sessionView ?? toSessionView(authResult.session));
  c.set('user', authResult.session.user);
  c.set('authMethod', authResult.authMethod);
  c.set('isAdmin', resolvedIsAdmin);
  if (authResult.principal !== undefined) {
    c.set('principal', authResult.principal);
  }
  if (authResult.epochState !== undefined) {
    c.set('epochState', authResult.epochState);
  }
  c.set('effectivePermissions', authResult.effectivePermissions ?? null);
  c.set('viewerRole', isGuest ? 'anonymous' : resolvedIsAdmin ? 'platform_admin' : 'authenticated');
}

/**
 * Declarative authorization middleware for typed Hono routes.
 * Enforces fail-closed authentication, guest isolation, strict CSRF origin verification
 * on mutating non-Bearer requests, admin role checks, and PDP data-source action checks.
 */
export function authz(
  level: RouteAuthLevel,
  runtimeOverride?: TypedHttpAuthzRuntime,
): MiddlewareHandler<TypedPlatformEnv> {
  return async (c, next) => {
    const runtime = runtimeOverride ?? c.get('authzRuntime');
    const incoming = c.env?.incoming;

    if (level.kind === 'public') {
      c.set('authLevel', 'public');
      let viewerRole: StatusViewerRole = 'anonymous';
      if (runtime?.resolveOptionalViewerRole) {
        try {
          viewerRole = await runtime.resolveOptionalViewerRole({
            request: c.req.raw,
            incoming,
          });
        } catch {
          viewerRole = 'anonymous';
        }
      }
      c.set('viewerRole', viewerRole);
      await next();
      return;
    }

    c.set('authLevel', level.kind);

    if (!runtime) {
      return createProtectedErrorResponse(
        c,
        503,
        'CONTROL_PLANE_UNAVAILABLE',
        'Authorization runtime is not configured',
      );
    }

    const method = c.req.method.toUpperCase();
    const isMutating = MUTATING_HTTP_METHODS.has(method);

    if (level.kind === 'authenticated') {
      const authResult = await runtime.authenticate({
        request: c.req.raw,
        incoming,
        allowGuest: level.allowGuest === true,
      });
      if (!authResult.ok) {
        return createProtectedErrorResponse(
          c,
          authResult.statusCode,
          authResult.code,
          authResult.message,
          {
            action: authResult.action,
            policyRevision: authResult.policyRevision,
            permHash: authResult.permHash,
            setCookies: authResult.setCookies,
          },
        );
      }

      const guest = isGuestSession(authResult.session);
      if (guest && level.allowGuest !== true) {
        return createProtectedErrorResponse(
          c,
          403,
          'FORBIDDEN',
          'Guest sessions are not permitted on this endpoint',
        );
      }

      if (isMutating && level.skipCsrf !== true) {
        const csrf = runCsrfVerification(runtime, c.req.raw, incoming, authResult.authMethod);
        if (!csrf.ok) {
          await safeAuditLog(runtime, c, {
            actorUserId: authResult.session.user.userId,
            eventAction: 'HTTP_CSRF_DENIED',
            channel: 'WEB',
            resourceKind: c.req.path,
            permHash: authResult.session.permHash,
            decision: 'DENY',
            detail: { method, path: c.req.path, reason: csrf.reason },
          });
          return createProtectedErrorResponse(
            c,
            403,
            'INVALID_CSRF_ORIGIN',
            'Cross-origin request rejected',
          );
        }
      }

      const isAdmin =
        !guest &&
        (authResult.isAdmin !== undefined
          ? authResult.isAdmin
          : authResult.session.user.roles.includes('platform_admin'));
      populateAuthContext(c, 'authenticated', authResult, isAdmin, guest);
      await next();
      applyProtectedHeaders(ensureMutableHeaders(c));
      return;
    }

    if (level.kind === 'admin') {
      const resourceKind = level.resourceKind ?? c.req.path;
      const authResult = await runtime.authenticate({
        request: c.req.raw,
        incoming,
        requireAdmin: true,
        allowGuest: false,
        resourceKind,
      });
      if (!authResult.ok) {
        if (authResult.statusCode === 403 && authResult.alreadyAudited !== true) {
          await safeAuditLog(runtime, c, {
            actorUserId: null,
            eventAction: 'ADMIN_ACCESS_DENIED',
            channel: 'ADMIN_API',
            resourceKind,
            permHash: authResult.permHash ?? null,
            decision: 'DENY',
            detail: { method, path: c.req.path, code: authResult.code },
          });
        }
        return createProtectedErrorResponse(
          c,
          authResult.statusCode,
          authResult.code,
          authResult.message,
          {
            action: authResult.action,
            policyRevision: authResult.policyRevision,
            permHash: authResult.permHash,
            setCookies: authResult.setCookies,
          },
        );
      }

      const guest = isGuestSession(authResult.session);
      const isAdmin =
        !guest &&
        (authResult.isAdmin !== undefined
          ? authResult.isAdmin
          : authResult.session.user.roles.includes('platform_admin'));

      if (!isAdmin) {
        await safeAuditLog(runtime, c, {
          actorUserId: authResult.session.user.userId,
          eventAction: 'ADMIN_ACCESS_DENIED',
          channel: 'ADMIN_API',
          resourceKind,
          permHash: authResult.session.permHash,
          decision: 'DENY',
          detail: {
            method,
            path: c.req.path,
            reason: guest ? 'guest_session' : 'missing_platform_admin_role',
          },
        });
        return createProtectedErrorResponse(c, 403, 'FORBIDDEN', 'Platform admin role required');
      }

      if (isMutating && level.skipCsrf !== true) {
        const csrf = runCsrfVerification(runtime, c.req.raw, incoming, authResult.authMethod);
        if (!csrf.ok) {
          await safeAuditLog(runtime, c, {
            actorUserId: authResult.session.user.userId,
            eventAction: 'ADMIN_CSRF_DENIED',
            channel: 'ADMIN_API',
            resourceKind,
            permHash: authResult.session.permHash,
            decision: 'DENY',
            detail: { method, path: c.req.path, reason: csrf.reason },
          });
          return createProtectedErrorResponse(
            c,
            403,
            'INVALID_CSRF_ORIGIN',
            'Cross-origin request rejected',
          );
        }
      }

      populateAuthContext(c, 'admin', authResult, true, false);
      await next();
      applyProtectedHeaders(ensureMutableHeaders(c));
      return;
    }

    // level.kind === 'dataSource'
    const resourceKind = level.resourceKind ?? level.dataSourceKey;
    const authResult = await runtime.authenticate({
      request: c.req.raw,
      incoming,
      allowGuest: level.allowGuest === true,
      resourceKind,
    });
    if (!authResult.ok) {
      return createProtectedErrorResponse(
        c,
        authResult.statusCode,
        authResult.code,
        authResult.message,
        {
          action: authResult.action,
          policyRevision: authResult.policyRevision,
          permHash: authResult.permHash,
          setCookies: authResult.setCookies,
        },
      );
    }

    const guest = isGuestSession(authResult.session);
    if (guest && level.allowGuest !== true) {
      await safeAuditLog(runtime, c, {
        actorUserId: authResult.session.user.userId,
        eventAction: 'DATA_SOURCE_ACCESS_DENIED',
        channel: 'WEB',
        resourceKind,
        permHash: authResult.session.permHash,
        decision: 'DENY',
        detail: {
          method,
          path: c.req.path,
          dataSourceKey: level.dataSourceKey,
          action: level.action,
          reason: 'guest_session',
        },
      });
      return createProtectedErrorResponse(
        c,
        403,
        'FORBIDDEN',
        'Guest sessions are not permitted on this endpoint',
      );
    }

    if (isMutating && level.skipCsrf !== true) {
      const csrf = runCsrfVerification(runtime, c.req.raw, incoming, authResult.authMethod);
      if (!csrf.ok) {
        await safeAuditLog(runtime, c, {
          actorUserId: authResult.session.user.userId,
          eventAction: 'DATA_SOURCE_CSRF_DENIED',
          channel: 'WEB',
          resourceKind,
          permHash: authResult.session.permHash,
          decision: 'DENY',
          detail: {
            method,
            path: c.req.path,
            dataSourceKey: level.dataSourceKey,
            action: level.action,
            reason: csrf.reason,
          },
        });
        return createProtectedErrorResponse(
          c,
          403,
          'INVALID_CSRF_ORIGIN',
          'Cross-origin request rejected',
        );
      }
    }

    const isAdmin =
      !guest &&
      (authResult.isAdmin !== undefined
        ? authResult.isAdmin
        : authResult.session.user.roles.includes('platform_admin'));

    const normalizedKey = level.dataSourceKey.trim();
    const normalizedAction = level.action.trim().toLowerCase();

    let decision: DataSourceActionCheckResult;
    try {
      if (!normalizedKey || !normalizedAction) {
        decision = {
          allowed: false,
          dataSourceKey: normalizedKey,
          action: normalizedAction,
          reason: 'invalid_input',
        };
      } else if (guest && normalizedAction !== 'read') {
        decision = {
          allowed: false,
          dataSourceKey: normalizedKey,
          action: normalizedAction,
          reason: 'action_not_permitted',
        };
      } else if (
        authResult.externalActionAllowMap &&
        !authResult.externalActionAllowMap.get(normalizedKey)?.has(normalizedAction)
      ) {
        decision = {
          allowed: false,
          dataSourceKey: normalizedKey,
          action: normalizedAction,
          reason: 'action_not_permitted',
        };
      } else if (runtime.pdp) {
        decision = await checkDataSourceActionWithPdp({
          pdp: runtime.pdp as AuthorizationPdp,
          ...(authResult.principal !== undefined ? { principal: authResult.principal } : {}),
          effectivePermissions: authResult.effectivePermissions,
          dataSourceKey: normalizedKey,
          action: normalizedAction,
          isAdmin,
        });
      } else {
        decision = checkEffectiveDataSourceAction({
          effectivePermissions: authResult.effectivePermissions,
          dataSourceKey: normalizedKey,
          action: normalizedAction,
          isAdmin,
          isGuest: guest,
          ...(authResult.externalActionAllowMap
            ? { externalActionAllowMap: authResult.externalActionAllowMap }
            : {}),
        });
      }
    } catch (err) {
      if (isCerbosUnavailableError(err)) {
        await safeAuditLog(runtime, c, {
          actorUserId: authResult.session.user.userId,
          eventAction: 'DATA_SOURCE_PDP_UNAVAILABLE',
          channel: 'WEB',
          resourceKind,
          permHash: authResult.session.permHash,
          decision: 'DENY',
          detail: {
            method,
            path: c.req.path,
            dataSourceKey: normalizedKey,
            action: normalizedAction,
            code: 'CERBOS_UNAVAILABLE',
          },
        });
        return createProtectedErrorResponse(
          c,
          503,
          'CERBOS_UNAVAILABLE',
          'Authorization PDP is temporarily unavailable',
        );
      }
      throw err;
    }

    if (!decision.allowed) {
      await safeAuditLog(runtime, c, {
        actorUserId: authResult.session.user.userId,
        eventAction: 'DATA_SOURCE_ACCESS_DENIED',
        channel: 'WEB',
        resourceKind,
        permHash: authResult.session.permHash,
        decision: 'DENY',
        detail: {
          method,
          path: c.req.path,
          dataSourceKey: normalizedKey,
          action: normalizedAction,
          reason: decision.reason ?? 'policy_denied',
        },
      });
      return createProtectedErrorResponse(
        c,
        403,
        'FORBIDDEN',
        `Action "${normalizedAction || level.action}" on data source "${normalizedKey || level.dataSourceKey}" is denied`,
      );
    }

    populateAuthContext(c, 'dataSource', authResult, isAdmin, guest);
    c.set('dataSourceDecision', decision);
    if (decision.permission !== undefined) {
      c.set('dataSourcePermission', decision.permission as EffectiveDataSourcePermission);
    }
    await next();
    applyProtectedHeaders(ensureMutableHeaders(c));
  };
}
