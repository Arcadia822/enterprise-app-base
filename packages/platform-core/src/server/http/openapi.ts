import type { OpenAPIHono } from '@hono/zod-openapi';
import { redactString } from '@local-bi/logs';
import type { MiddlewareHandler, Schema } from 'hono';
import { getSessionCookieName } from '../../auth/cookies.ts';
import { resolveRuntimeEnv } from '../runtime-env.ts';
import { authz } from './authz-middleware.ts';
import type { TypedHttpAuthzRuntime, TypedPlatformEnv } from './types.ts';

const PUBLIC_OPENAPI_ENVS = new Set(['development', 'dev', 'preview']);

export interface OpenApiDocumentOptions {
  readonly path?: string;
  readonly title?: string;
  readonly version?: string;
  readonly description?: string;
  readonly servers?: readonly { readonly url: string; readonly description?: string }[];
  readonly cookieSecure?: boolean;
  /**
   * Runtime environment name used for fail-closed gating.
   * Only `'development'`, `'dev'`, and `'preview'` allow unauthenticated access;
   * `'production'` and any other/unknown value require authenticated `platform_admin`.
   */
  readonly runtimeEnv?: string;
  /**
   * Force authenticated `platform_admin` gating regardless of `runtimeEnv`.
   */
  readonly alwaysRequireAdmin?: boolean;
  /**
   * Optional explicit authz runtime override when app-level `authzRuntime` is not set.
   */
  readonly authzRuntime?: TypedHttpAuthzRuntime;
}

export function isOpenApiPubliclyAccessibleEnv(runtimeEnv: string | undefined): boolean {
  if (!runtimeEnv) {
    return false;
  }
  return PUBLIC_OPENAPI_ENVS.has(runtimeEnv.trim().toLowerCase());
}

function sanitizeOpenApiStrings(value: unknown, activeAncestors = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (activeAncestors.has(value)) {
    return undefined;
  }
  activeAncestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeOpenApiStrings(item, activeAncestors));
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) {
        out[key] = sanitizeOpenApiStrings(entry, activeAncestors);
      }
    }
    return out;
  } finally {
    activeAncestors.delete(value);
  }
}

function ensureSecuritySchemesRegistered(
  app: OpenAPIHono<any, any, any>,
  cookieSecure: boolean,
): void {
  const existing = new Set(
    app.openAPIRegistry.definitions
      .filter((def) => def.type === 'component' && def.componentType === 'securitySchemes')
      .map((def) => (def.type === 'component' ? def.name : '')),
  );
  if (!existing.has('bearerAuth')) {
    app.openAPIRegistry.registerComponent('securitySchemes', 'bearerAuth', {
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
  }
  if (!existing.has('cookieAuth')) {
    app.openAPIRegistry.registerComponent('securitySchemes', 'cookieAuth', {
      type: 'apiKey',
      in: 'cookie',
      name: getSessionCookieName(cookieSecure),
    });
  }
}

/**
 * Registers standard security scheme metadata (zero secret values) and generates a
 * sanitized OpenAPI 3.1 JSON document from the `OpenAPIHono` registry.
 */
export function buildOpenApi31Document(
  app: OpenAPIHono<any, any, any>,
  options: Pick<
    OpenApiDocumentOptions,
    'title' | 'version' | 'description' | 'servers' | 'cookieSecure'
  > = {},
): Record<string, unknown> {
  ensureSecuritySchemesRegistered(app, options.cookieSecure === true);

  const rawDocument = app.getOpenAPI31Document({
    openapi: '3.1.0',
    info: {
      title: options.title ?? 'Enterprise Platform API',
      version: options.version ?? '1.0.0',
      ...(options.description ? { description: options.description } : {}),
    },
    ...(options.servers && options.servers.length > 0
      ? { servers: options.servers.map((s) => ({ ...s })) }
      : {}),
  });

  return sanitizeOpenApiStrings(rawDocument) as Record<string, unknown>;
}

/**
 * Mounts `GET /api/openapi.json` (or custom `options.path`) returning the auto-generated
 * OpenAPI 3.1 specification.
 *
 * Security posture (fail-closed):
 * - In `development` / `preview` (unless `alwaysRequireAdmin: true`): accessible via `public` authz.
 * - In `production` or any unrecognized environment: gated behind `authz({ kind: 'admin' })`,
 *   returning `401` for unauthenticated callers and `403` for non-admin callers.
 */
export function registerOpenApiEndpoint<
  S extends Schema = Record<string, never>,
  BasePath extends string = '/',
>(
  app: OpenAPIHono<TypedPlatformEnv, S, BasePath>,
  options: OpenApiDocumentOptions = {},
): OpenAPIHono<TypedPlatformEnv, S, BasePath> {
  const endpointPath = options.path ?? '/api/openapi.json';
  const effectiveEnv = options.runtimeEnv ?? resolveRuntimeEnv(process.env);
  const requireAdmin =
    options.alwaysRequireAdmin === true || !isOpenApiPubliclyAccessibleEnv(effectiveEnv);

  ensureSecuritySchemesRegistered(app, options.cookieSecure === true);

  const gateMiddleware: MiddlewareHandler<TypedPlatformEnv> = requireAdmin
    ? authz({ kind: 'admin', resourceKind: 'openapi_spec' }, options.authzRuntime)
    : authz({ kind: 'public' }, options.authzRuntime);

  app.get(endpointPath, gateMiddleware, (c) => {
    const document = buildOpenApi31Document(app, options);
    const res = c.json(document, 200);
    res.headers.set('Cache-Control', 'no-store');
    if (requireAdmin) {
      res.headers.set('Vary', 'Cookie, Authorization');
    }
    return res;
  });

  return app;
}
