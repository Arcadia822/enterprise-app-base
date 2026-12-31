import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  AuthorizationPdp,
  AuthSessionView,
  CerbosPrincipal,
  DomainRouteHandler,
  DomainRouteMethod,
  DomainRouteOptions,
  DomainRouter,
  DomainSqlExecutor,
  DomainTypedRouteAuthz,
  DomainTypedRouteDefinition,
  EffectivePermissionsResponse,
  ErrorCode,
  PlatformCsrfCheckResult,
  PlatformRequestAuthMethod,
} from '@local-bi/contracts';
import { createLogger, resolveLogLevel, type Logger } from '@local-bi/logs';
import type { PlatformSession } from '../auth/session-store.ts';
import { CerbosUnavailableError } from '../cerbos/index.ts';
import type { ControlPlaneAuditLogger } from '../control-plane/audit.ts';
import { DomainDbAccessDeniedError } from './domain-db.ts';
import { PayloadTooLargeError, UnsupportedMediaTypeError } from './http-helpers.ts';
import { formatZodErrorMessage } from './http/typed-app.ts';
import {
  checkDataSourceActionWithPdp,
  createPlatformRequestContext,
  DomainRouteHttpError,
} from './request-context.ts';
import { resolveRuntimeEnv } from './runtime-env.ts';

export class DomainRouteShadowingError extends Error {
  readonly code = 'DOMAIN_ROUTE_SHADOW_REJECTED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'DomainRouteShadowingError';
  }
}

export const RESERVED_PLATFORM_ROUTE_PREFIXES: readonly string[] = [
  '/api/ai',
  '/api/auth',
  '/api/permissions',
  '/api/admin',
  '/api/saved-views',
  '/api/reports',
  '/api/mcp',
  '/mcp',
  '/api/health',
  '/healthz',
  '/readyz',
  '/api/status',
  '/api/telemetry',
  '/api/meta',
  '/api/datasets',
  '/api/slices',
  '/slices',
  '/s',
  '/api/analytics',
  '/api/directory',
  '/api/org',
  '/api/control',
  '/api/inbox',
  '/api/webhooks',
  '/agent-guide',
] as const;

const SAFE_HTTP_METHODS = new Set<string>(['GET', 'HEAD', 'OPTIONS']);
const VALID_METHODS = new Set<DomainRouteMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);
const PARAM_SEGMENT_RE = /^:([A-Za-z_][A-Za-z0-9_]*)$/;
const STATIC_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;

interface CompiledSegment {
  readonly kind: 'static' | 'param';
  readonly value: string;
}

interface RegisteredDomainRoute {
  readonly method: DomainRouteMethod;
  readonly subpath: string;
  readonly segments: readonly CompiledSegment[];
  readonly handler: DomainRouteHandler;
  readonly options: DomainRouteOptions;
}

function isReservedPlatformPath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase();
  return RESERVED_PLATFORM_ROUTE_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

const DOMAIN_ROUTE_PREFIX = '/api/domain';
const MULTI_DOMAIN_ROUTE_SEGMENT = ['api', 'domains'].join('/');
const MULTI_DOMAIN_ROUTE_PREFIX = `/${MULTI_DOMAIN_ROUTE_SEGMENT}`;

/**
 * Validates and normalizes a domain route pattern into a canonical subpath under
 * `/api/domain/<subpath>` and the domain-scoped namespace.
 * Strictly rejects any attempt to shadow reserved platform routes or other domains.
 */
export function normalizeAndValidateDomainRouteSubpath(
  rawPattern: string,
  domainId: string,
): { readonly subpath: string; readonly segments: readonly CompiledSegment[] } {
  if (typeof rawPattern !== 'string' || rawPattern.trim().length === 0) {
    throw new DomainRouteShadowingError('Domain route pattern must be a non-empty string');
  }
  const trimmed = rawPattern.trim();
  if (/[\0\\?#\s]/.test(trimmed)) {
    throw new DomainRouteShadowingError(
      `Domain route pattern "${rawPattern}" contains forbidden characters`,
    );
  }
  if (trimmed.includes('//')) {
    throw new DomainRouteShadowingError(
      `Domain route pattern "${rawPattern}" must not contain empty path segments`,
    );
  }

  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const withoutTrailingSlash =
    withLeadingSlash.length > 1 && withLeadingSlash.endsWith('/')
      ? withLeadingSlash.slice(0, -1)
      : withLeadingSlash;

  if (isReservedPlatformPath(withoutTrailingSlash)) {
    throw new DomainRouteShadowingError(
      `Domain route "${rawPattern}" cannot shadow reserved platform route "${withoutTrailingSlash}"`,
    );
  }

  let subpath: string;
  const domainExactPrefix = `${MULTI_DOMAIN_ROUTE_PREFIX}/${domainId}`;
  if (withoutTrailingSlash === DOMAIN_ROUTE_PREFIX || withoutTrailingSlash === domainExactPrefix) {
    throw new DomainRouteShadowingError(
      `Domain route "${rawPattern}" must include a non-empty business subpath`,
    );
  } else if (withoutTrailingSlash.startsWith(`${DOMAIN_ROUTE_PREFIX}/`)) {
    subpath = withoutTrailingSlash.slice(DOMAIN_ROUTE_PREFIX.length);
  } else if (withoutTrailingSlash.startsWith(`${domainExactPrefix}/`)) {
    subpath = withoutTrailingSlash.slice(domainExactPrefix.length);
  } else if (withoutTrailingSlash.startsWith(`${MULTI_DOMAIN_ROUTE_PREFIX}/`)) {
    throw new DomainRouteShadowingError(
      `Domain "${domainId}" cannot register routes under another domain namespace: "${rawPattern}"`,
    );
  } else if (withoutTrailingSlash === '/api' || withoutTrailingSlash.startsWith('/api/')) {
    throw new DomainRouteShadowingError(
      `Domain route "${rawPattern}" cannot mount outside ${DOMAIN_ROUTE_PREFIX}/* or ${domainExactPrefix}/*`,
    );
  } else {
    subpath = withoutTrailingSlash;
  }

  if (subpath === '/' || subpath.length === 0) {
    throw new DomainRouteShadowingError(
      `Domain route "${rawPattern}" must include a non-empty business subpath`,
    );
  }

  const rawSegments = subpath.slice(1).split('/');
  const compiled: CompiledSegment[] = [];
  const seenParams = new Set<string>();

  for (const seg of rawSegments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new DomainRouteShadowingError(
        `Domain route "${rawPattern}" contains forbidden path segment "${seg}"`,
      );
    }
    const paramMatch = PARAM_SEGMENT_RE.exec(seg);
    if (paramMatch) {
      const paramName = paramMatch[1]!;
      if (seenParams.has(paramName)) {
        throw new DomainRouteShadowingError(
          `Domain route "${rawPattern}" has duplicate path parameter ":${paramName}"`,
        );
      }
      seenParams.add(paramName);
      compiled.push({ kind: 'param', value: paramName });
    } else if (STATIC_SEGMENT_RE.test(seg)) {
      compiled.push({ kind: 'static', value: seg });
    } else {
      throw new DomainRouteShadowingError(
        `Domain route "${rawPattern}" contains invalid segment "${seg}"`,
      );
    }
  }

  return { subpath, segments: compiled };
}

export interface DomainRouterDispatchDeps {
  readonly domainId: string;
  readonly pdp?: AuthorizationPdp;
  readonly authenticate: (
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<{
    readonly session: PlatformSession;
    readonly sessionView: AuthSessionView;
    readonly authMethod: PlatformRequestAuthMethod;
    readonly isAdmin: boolean;
    readonly effectivePermissions: EffectivePermissionsResponse;
    readonly principal?: CerbosPrincipal;
    readonly externalActionAllowMap?: ReadonlyMap<string, ReadonlySet<string>>;
  } | null>;
  readonly verifyCsrf: (
    req: IncomingMessage,
    authMethod: PlatformRequestAuthMethod,
  ) => PlatformCsrfCheckResult;
  readonly auditLogger: ControlPlaneAuditLogger;
  readonly domainDb: DomainSqlExecutor | null;
  readonly logger?: Logger;
  readonly readJsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  readonly sendJson: (
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
  readonly sendError: (
    res: ServerResponse,
    statusCode: number,
    code: ErrorCode,
    message: string,
  ) => void;
}

export interface DomainOpenApiRouteDescriptor {
  readonly domainId: string;
  readonly method: DomainRouteMethod;
  readonly subpath: string;
  readonly fullPath: string;
  readonly openApiPath: string;
  readonly summary: string;
  readonly description?: string;
  readonly tags: readonly string[];
  readonly statusCode: number;
  readonly authz: DomainTypedRouteAuthz;
  readonly auditAction?: string;
  readonly resourceKind?: string;
  readonly pathParams: readonly string[];
  readonly paramsSchema?: unknown;
  readonly querySchema?: unknown;
  readonly bodySchema?: unknown;
  readonly responseSchema?: unknown;
}

export interface MountedDomainRouter extends DomainRouter {
  readonly routeCount: number;
  getOpenApiRouteDescriptors(): readonly DomainOpenApiRouteDescriptor[];
  dispatch(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    path: string,
    parsedUrl: URL,
    deps: DomainRouterDispatchDeps,
  ): Promise<boolean>;
}

function extractDomainRequestSubpath(path: string, domainId: string): string | null {
  const exactDomainBase = `${MULTI_DOMAIN_ROUTE_PREFIX}/${domainId}`;
  if (path.startsWith(`${DOMAIN_ROUTE_PREFIX}/`)) {
    return path.slice(DOMAIN_ROUTE_PREFIX.length);
  }
  if (path.startsWith(`${exactDomainBase}/`)) {
    return path.slice(exactDomainBase.length);
  }
  return null;
}

function matchRouteSegments(
  routeSegments: readonly CompiledSegment[],
  reqSegments: readonly string[],
): { readonly matched: true; readonly params: Record<string, string> } | { readonly matched: false; readonly invalidEncoding?: boolean } {
  if (routeSegments.length !== reqSegments.length) {
    return { matched: false };
  }
  const params: Record<string, string> = {};
  for (let i = 0; i < routeSegments.length; i += 1) {
    const expected = routeSegments[i]!;
    const rawActual = reqSegments[i]!;
    if (expected.kind === 'static') {
      if (rawActual !== expected.value) {
        return { matched: false };
      }
    } else {
      let decoded: string;
      try {
        decoded = decodeURIComponent(rawActual);
      } catch {
        return { matched: false, invalidEncoding: true };
      }
      if (!decoded || decoded === '.' || decoded === '..' || /[\0/\\]/.test(decoded)) {
        return { matched: false, invalidEncoding: true };
      }
      params[expected.value] = decoded;
    }
  }
  return { matched: true, params };
}

const FORBIDDEN_QUERY_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function extractSafeQueryObject(searchParams: URLSearchParams): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [key, value] of searchParams.entries()) {
    if (FORBIDDEN_QUERY_KEYS.has(key)) {
      continue;
    }
    if (!(key in out)) {
      out[key] = value;
    }
  }
  return out;
}

function mapTypedRouteAuthzToOptions(
  authzSpec: DomainTypedRouteAuthz | undefined,
  auditAction?: string,
  resourceKind?: string,
): DomainRouteOptions {
  const base: {
    requireAdmin?: boolean;
    requiredDataSourceAction?: DomainRouteOptions['requiredDataSourceAction'];
    auditAction?: string;
    resourceKind?: string;
  } = {
    ...(auditAction ? { auditAction } : {}),
    ...(resourceKind ? { resourceKind } : {}),
  };

  if (authzSpec === undefined || authzSpec.kind === 'authenticated') {
    return base;
  }
  if (authzSpec.kind === 'admin') {
    base.requireAdmin = true;
    return base;
  }
  if (authzSpec.kind === 'dataSource') {
    if (
      typeof authzSpec.dataSourceKey !== 'string' ||
      authzSpec.dataSourceKey.trim().length === 0 ||
      typeof authzSpec.action !== 'string' ||
      authzSpec.action.trim().length === 0
    ) {
      throw new DomainRouteShadowingError(
        'Domain typedRoute dataSource authz requires non-empty dataSourceKey and action',
      );
    }
    base.requiredDataSourceAction = {
      dataSourceKey: authzSpec.dataSourceKey.trim(),
      action: authzSpec.action.trim(),
    };
    return base;
  }

  throw new DomainRouteShadowingError(
    `Unsupported domain typedRoute authz kind "${String((authzSpec as { kind?: unknown }).kind)}"`,
  );
}

export function createDomainRouter(domainId: string): MountedDomainRouter {
  const routes: RegisteredDomainRoute[] = [];
  const registeredKeys = new Set<string>();
  const openApiDescriptors: DomainOpenApiRouteDescriptor[] = [];

  const registerRoute = (
    method: DomainRouteMethod,
    pattern: string,
    handler: DomainRouteHandler,
    options: DomainRouteOptions = {},
  ): { readonly method: DomainRouteMethod; readonly subpath: string; readonly segments: readonly CompiledSegment[] } => {
    const normalizedMethod = method.toUpperCase() as DomainRouteMethod;
    if (!VALID_METHODS.has(normalizedMethod)) {
      throw new DomainRouteShadowingError(`Unsupported domain route HTTP method "${String(method)}"`);
    }
    if (typeof handler !== 'function') {
      throw new DomainRouteShadowingError('Domain route handler must be a function');
    }
    const { subpath, segments } = normalizeAndValidateDomainRouteSubpath(pattern, domainId);
    const dedupKey = `${normalizedMethod} ${segments.map((s) => (s.kind === 'param' ? ':*' : s.value)).join('/')}`;
    if (registeredKeys.has(dedupKey)) {
      throw new DomainRouteShadowingError(
        `Duplicate domain route registration for ${normalizedMethod} ${subpath}`,
      );
    }
    registeredKeys.add(dedupKey);
    routes.push({
      method: normalizedMethod,
      subpath,
      segments,
      handler,
      options,
    });
    return { method: normalizedMethod, subpath, segments };
  };

  return {
    get routeCount(): number {
      return routes.length;
    },
    getOpenApiRouteDescriptors(): readonly DomainOpenApiRouteDescriptor[] {
      return [...openApiDescriptors];
    },
    route: (method, pattern, handler, options) => {
      registerRoute(method, pattern, handler, options);
    },
    get: (pattern, handler, options) => {
      registerRoute('GET', pattern, handler, options);
    },
    post: (pattern, handler, options) => {
      registerRoute('POST', pattern, handler, options);
    },
    put: (pattern, handler, options) => {
      registerRoute('PUT', pattern, handler, options);
    },
    patch: (pattern, handler, options) => {
      registerRoute('PATCH', pattern, handler, options);
    },
    delete: (pattern, handler, options) => {
      registerRoute('DELETE', pattern, handler, options);
    },
    typedRoute<
      TParams = Readonly<Record<string, string>>,
      TQuery = Readonly<Record<string, string>>,
      TBody = unknown,
      TOutput = unknown,
    >(definition: DomainTypedRouteDefinition<TParams, TQuery, TBody, TOutput>): void {
      if (!definition || typeof definition !== 'object') {
        throw new DomainRouteShadowingError('Domain typedRoute definition must be an object');
      }
      if (typeof definition.handler !== 'function') {
        throw new DomainRouteShadowingError('Domain typedRoute handler must be a function');
      }
      if (
        definition.statusCode !== undefined &&
        (!Number.isInteger(definition.statusCode) ||
          definition.statusCode < 200 ||
          definition.statusCode > 599)
      ) {
        throw new DomainRouteShadowingError(
          `Invalid domain typedRoute statusCode "${String(definition.statusCode)}"`,
        );
      }

      const routeOptions = mapTypedRouteAuthzToOptions(
        definition.authz,
        definition.auditAction,
        definition.resourceKind,
      );

      const wrappedHandler: DomainRouteHandler = async (req, res, ctx) => {
        let parsedParams = ctx.params as unknown as TParams;
        if (definition.input?.params) {
          const result = definition.input.params.safeParse(ctx.params);
          if (!result.success) {
            throw new DomainRouteHttpError(
              400,
              'SCHEMA_CONTRACT_ERROR',
              formatZodErrorMessage(result.error),
            );
          }
          parsedParams = result.data;
        }

        const rawQuery = extractSafeQueryObject(ctx.url.searchParams);
        let parsedQuery = rawQuery as unknown as TQuery;
        if (definition.input?.query) {
          const result = definition.input.query.safeParse(rawQuery);
          if (!result.success) {
            throw new DomainRouteHttpError(
              400,
              'SCHEMA_CONTRACT_ERROR',
              formatZodErrorMessage(result.error),
            );
          }
          parsedQuery = result.data;
        }

        let parsedBody = undefined as unknown as TBody;
        if (definition.input?.body) {
          let rawBody: Record<string, unknown>;
          try {
            rawBody = await ctx.readJsonBody(definition.input.maxBodyBytes);
          } catch (err) {
            if (err instanceof PayloadTooLargeError) {
              throw err;
            }
            if (err instanceof UnsupportedMediaTypeError) {
              throw new DomainRouteHttpError(400, 'SCHEMA_CONTRACT_ERROR', err.message);
            }
            throw new DomainRouteHttpError(
              400,
              'SCHEMA_CONTRACT_ERROR',
              'Invalid JSON request body',
            );
          }
          const result = definition.input.body.safeParse(rawBody);
          if (!result.success) {
            throw new DomainRouteHttpError(
              400,
              'SCHEMA_CONTRACT_ERROR',
              formatZodErrorMessage(result.error),
            );
          }
          parsedBody = result.data;
        }

        const output = await definition.handler(
          {
            params: parsedParams,
            query: parsedQuery,
            body: parsedBody,
          },
          ctx,
          { req, res },
        );

        if (res.headersSent || res.writableEnded) {
          return;
        }

        let payload: unknown = output;
        if (definition.output) {
          const validatedOutput = definition.output.safeParse(output);
          if (!validatedOutput.success) {
            throw new DomainRouteHttpError(
              500,
              'SCHEMA_CONTRACT_ERROR',
              'Domain route response failed output schema validation',
            );
          }
          payload = validatedOutput.data;
        }

        ctx.sendJson(definition.statusCode ?? 200, payload, {
          Vary: 'Cookie, Authorization',
        });
      };

      const registered = registerRoute(definition.method, definition.path, wrappedHandler, routeOptions);

      const openApiSubpath = registered.segments
        .map((seg) => (seg.kind === 'param' ? `{${seg.value}}` : seg.value))
        .join('/');
      const pathParams = registered.segments
        .filter((seg) => seg.kind === 'param')
        .map((seg) => seg.value);
      const extMeta = definition as unknown as {
        readonly summary?: unknown;
        readonly description?: unknown;
        readonly tags?: unknown;
      };
      const summary =
        typeof extMeta.summary === 'string' && extMeta.summary.trim().length > 0
          ? extMeta.summary.trim()
          : `${registered.method} ${DOMAIN_ROUTE_PREFIX}${registered.subpath}`;
      const description =
        typeof extMeta.description === 'string' && extMeta.description.trim().length > 0
          ? extMeta.description.trim()
          : undefined;
      const tags =
        Array.isArray(extMeta.tags) &&
        extMeta.tags.every((t): t is string => typeof t === 'string' && t.trim().length > 0) &&
        extMeta.tags.length > 0
          ? extMeta.tags.map((t) => t.trim())
          : [`Domain: ${domainId}`];

      openApiDescriptors.push({
        domainId,
        method: registered.method,
        subpath: registered.subpath,
        fullPath: `${DOMAIN_ROUTE_PREFIX}${registered.subpath}`,
        openApiPath: `${DOMAIN_ROUTE_PREFIX}/${openApiSubpath}`,
        summary,
        ...(description ? { description } : {}),
        tags,
        statusCode: definition.statusCode ?? 200,
        authz: definition.authz ?? { kind: 'authenticated' },
        ...(definition.auditAction ? { auditAction: definition.auditAction } : {}),
        ...(definition.resourceKind ? { resourceKind: definition.resourceKind } : {}),
        pathParams,
        ...(definition.input?.params ? { paramsSchema: definition.input.params } : {}),
        ...(definition.input?.query ? { querySchema: definition.input.query } : {}),
        ...(definition.input?.body ? { bodySchema: definition.input.body } : {}),
        ...(definition.output ? { responseSchema: definition.output } : {}),
      });
    },

    async dispatch(req, res, method, path, parsedUrl, deps): Promise<boolean> {
      if (routes.length === 0) {
        return false;
      }
      const subpath = extractDomainRequestSubpath(path, deps.domainId);
      if (!subpath) {
        return false;
      }

      const trimmedSubpath =
        subpath.length > 1 && subpath.endsWith('/') ? subpath.slice(0, -1) : subpath;
      const reqSegments = trimmedSubpath.slice(1).split('/');
      if (reqSegments.some((s) => s.length === 0 || s === '.' || s === '..')) {
        deps.sendError(res, 400, 'INVALID_ADMIN_REQUEST', 'Invalid domain route path');
        return true;
      }

      const upperMethod = method.toUpperCase();
      let matchedRoute: RegisteredDomainRoute | null = null;
      let matchedParams: Record<string, string> = {};
      const allowedMethodsForPath = new Set<DomainRouteMethod>();
      let sawInvalidEncoding = false;

      // Prefer exact static matches before parameterized routes
      const sortedCandidates = [...routes].sort((a, b) => {
        const aParams = a.segments.filter((s) => s.kind === 'param').length;
        const bParams = b.segments.filter((s) => s.kind === 'param').length;
        return aParams - bParams;
      });

      for (const route of sortedCandidates) {
        const m = matchRouteSegments(route.segments, reqSegments);
        if (m.matched) {
          allowedMethodsForPath.add(route.method);
          if (!matchedRoute && route.method === upperMethod) {
            matchedRoute = route;
            matchedParams = m.params;
          }
        } else if (m.invalidEncoding) {
          sawInvalidEncoding = true;
        }
      }

      if (!matchedRoute) {
        if (sawInvalidEncoding) {
          deps.sendError(res, 400, 'INVALID_ADMIN_REQUEST', 'Malformed path parameter encoding');
          return true;
        }
        if (allowedMethodsForPath.size > 0) {
          // Authenticate before disclosing that the path exists under a different HTTP method
          const authed = await deps.authenticate(req, res);
          if (!authed) {
            return true;
          }
          const allowHeader = Array.from(allowedMethodsForPath).sort().join(', ');
          deps.sendJson(
            res,
            405,
            {
              ok: false,
              code: 'FORBIDDEN',
              message: `Method ${upperMethod} not allowed on ${path}`,
            },
            { Allow: allowHeader },
          );
          return true;
        }
        return false;
      }

      // 1. Authenticate (fail-closed)
      const authed = await deps.authenticate(req, res);
      if (!authed) {
        return true;
      }

      // 2. Enforce CSRF on state-mutating methods automatically
      const verifyCsrf = (): PlatformCsrfCheckResult => deps.verifyCsrf(req, authed.authMethod);
      if (!SAFE_HTTP_METHODS.has(upperMethod)) {
        const csrf = verifyCsrf();
        if (!csrf.ok) {
          await deps.auditLogger.logEvent({
            actorUserId: authed.session.user.userId,
            eventAction: matchedRoute.options.auditAction ?? 'DOMAIN_ROUTE_DENIED',
            channel: 'WEB',
            resourceKind: matchedRoute.options.resourceKind ?? `domain:${deps.domainId}`,
            permHash: authed.session.permHash,
            decision: 'DENY',
            detail: {
              domainId: deps.domainId,
              method: upperMethod,
              path,
              reason: csrf.reason,
            },
          });
          deps.sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
          return true;
        }
      }

      // 3. Build PlatformRequestContext
      const ctx = createPlatformRequestContext({
        domainId: deps.domainId,
        req,
        res,
        method: upperMethod,
        path,
        url: parsedUrl,
        params: matchedParams,
        session: authed.session,
        sessionView: authed.sessionView,
        authMethod: authed.authMethod,
        isAdmin: authed.isAdmin,
        effectivePermissions: authed.effectivePermissions,
        ...(authed.externalActionAllowMap
          ? { externalActionAllowMap: authed.externalActionAllowMap }
          : {}),
        auditLogger: deps.auditLogger,
        verifyCsrf,
        domainDb: deps.domainDb,
        readJsonBody: deps.readJsonBody,
        sendJson: deps.sendJson,
        sendError: deps.sendError,
      });

      // 4. Enforce declarative route authorization options
      try {
        if (matchedRoute.options.requireAdmin && !ctx.isAdmin) {
          throw new DomainRouteHttpError(403, 'FORBIDDEN', 'Platform admin role required');
        }
        if (matchedRoute.options.requiredDataSourceAction) {
          if (deps.pdp && deps.pdp.mode === 'http') {
            const pdpRes = await checkDataSourceActionWithPdp({
              pdp: deps.pdp,
              ...(authed.principal ? { principal: authed.principal } : {}),
              effectivePermissions: authed.effectivePermissions,
              dataSourceKey: matchedRoute.options.requiredDataSourceAction.dataSourceKey,
              action: matchedRoute.options.requiredDataSourceAction.action,
              isAdmin: authed.isAdmin,
            });
            if (!pdpRes.allowed) {
              throw new DomainRouteHttpError(
                403,
                'FORBIDDEN',
                `Action "${pdpRes.action || matchedRoute.options.requiredDataSourceAction.action}" on data source "${pdpRes.dataSourceKey || matchedRoute.options.requiredDataSourceAction.dataSourceKey}" is denied (${pdpRes.reason ?? 'policy_denied'})`,
              );
            }
          } else {
            ctx.requireDataSourceAction(
              matchedRoute.options.requiredDataSourceAction.dataSourceKey,
              matchedRoute.options.requiredDataSourceAction.action,
            );
          }
        }

        await matchedRoute.handler(req, res, ctx);

        if (!res.writableEnded) {
          await ctx.auditLog({
            eventAction: matchedRoute.options.auditAction ?? 'DOMAIN_ROUTE_ERROR',
            resourceKind: matchedRoute.options.resourceKind ?? `domain:${deps.domainId}`,
            decision: 'DENY',
            detail: {
              statusCode: res.headersSent ? res.statusCode : 500,
              reason: 'domain_route_did_not_end_response',
              params: matchedParams,
            },
          });
          if (!res.headersSent) {
            deps.sendError(res, 500, 'CONTROL_PLANE_UNAVAILABLE', 'Domain route did not write a response');
          } else {
            res.end();
          }
          return true;
        }

        if (!SAFE_HTTP_METHODS.has(upperMethod) || matchedRoute.options.auditAction) {
          await ctx.auditLog({
            eventAction: matchedRoute.options.auditAction ?? 'DOMAIN_ROUTE_CALL',
            resourceKind: matchedRoute.options.resourceKind ?? `domain:${deps.domainId}`,
            decision: res.statusCode >= 400 ? 'DENY' : 'ALLOW',
            detail: {
              statusCode: res.statusCode,
              params: matchedParams,
            },
          });
        }
      } catch (err) {
        if (err instanceof CerbosUnavailableError) {
          await ctx.auditLog({
            eventAction: matchedRoute.options.auditAction ?? 'DOMAIN_ROUTE_DENIED',
            resourceKind: matchedRoute.options.resourceKind ?? `domain:${deps.domainId}`,
            decision: 'DENY',
            detail: {
              statusCode: 503,
              code: 'CERBOS_UNAVAILABLE',
              reason: err.message,
            },
          });
          if (!res.headersSent) {
            deps.sendError(res, 503, 'CERBOS_UNAVAILABLE', err.message);
          } else if (!res.writableEnded) {
            res.end();
          }
          return true;
        }
        if (err instanceof DomainRouteHttpError) {
          await ctx.auditLog({
            eventAction: matchedRoute.options.auditAction ?? 'DOMAIN_ROUTE_DENIED',
            resourceKind: matchedRoute.options.resourceKind ?? `domain:${deps.domainId}`,
            decision: 'DENY',
            detail: {
              statusCode: err.statusCode,
              code: err.code,
              reason: err.message,
            },
          });
          if (!res.headersSent) {
            deps.sendError(res, err.statusCode, err.code, err.message);
          } else if (!res.writableEnded) {
            res.end();
          }
          return true;
        }
        if (err instanceof DomainDbAccessDeniedError) {
          await ctx.auditLog({
            eventAction: matchedRoute.options.auditAction ?? 'DOMAIN_DB_ACCESS_DENIED',
            resourceKind: matchedRoute.options.resourceKind ?? `domain:${deps.domainId}`,
            decision: 'DENY',
            detail: {
              statusCode: 403,
              code: err.code,
              reason: err.message,
            },
          });
          if (!res.headersSent) {
            deps.sendError(res, 403, 'FORBIDDEN', err.message);
          } else if (!res.writableEnded) {
            res.end();
          }
          return true;
        }
        if (
          err !== null &&
          typeof err === 'object' &&
          'name' in err &&
          (err as { readonly name?: unknown }).name === 'PayloadTooLargeError'
        ) {
          if (!res.headersSent) {
            deps.sendError(res, 413, 'INVALID_ADMIN_REQUEST', 'Request body exceeds size limit');
          } else if (!res.writableEnded) {
            res.end();
          }
          return true;
        }
        const routeLogger =
          deps.logger ??
          createLogger({
            service: 'platform-core',
            domainId: deps.domainId,
            level: resolveLogLevel(process.env.LOG_LEVEL),
          });
        const rawReqId = req.headers['x-request-id'];
        const candidateReqId = Array.isArray(rawReqId) ? rawReqId[0] : rawReqId;
        const requestId =
          typeof candidateReqId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(candidateReqId.trim())
            ? candidateReqId.trim()
            : undefined;
        routeLogger.error('domain_route_error', {
          env: resolveRuntimeEnv(process.env),
          ...(requestId ? { requestId } : {}),
          domainId: deps.domainId,
          method,
          route: matchedRoute.subpath,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        });
        await ctx.auditLog({
          eventAction: matchedRoute.options.auditAction ?? 'DOMAIN_ROUTE_ERROR',
          resourceKind: matchedRoute.options.resourceKind ?? `domain:${deps.domainId}`,
          decision: 'DENY',
          detail: {
            statusCode: 500,
            reason: err instanceof Error ? err.message : 'Internal domain route error',
          },
        });
        if (!res.headersSent) {
          deps.sendError(res, 500, 'CONTROL_PLANE_UNAVAILABLE', 'Internal domain route error');
        } else if (!res.writableEnded) {
          res.end();
        }
      }

      return true;
    },
  };
}
