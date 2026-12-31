import { createRoute, OpenAPIHono } from '@hono/zod-openapi';
import { ApiErrorEnvelopeSchema } from '@local-bi/contracts/schemas';
import { redactString } from '@local-bi/logs';
import type { MiddlewareHandler, Schema } from 'hono';
import { z } from 'zod';
import { getSessionCookieName } from '../../auth/cookies.ts';
import type { DomainOpenApiRouteDescriptor } from '../domain-router.ts';
import { resolveRuntimeEnv } from '../runtime-env.ts';
import { authz } from './authz-middleware.ts';
import type { TypedHttpAuthzRuntime, TypedPlatformEnv } from './types.ts';

const PUBLIC_OPENAPI_ENVS = new Set(['development', 'dev', 'preview']);
const PROTECTED_SECURITY: Array<Record<string, string[]>> = [
  { bearerAuth: [] },
  { cookieAuth: [] },
];
const BODY_CAPABLE_METHODS = new Set(['post', 'put', 'patch', 'delete']);
const SUPPORTED_OPENAPI_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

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
  /**
   * Domain `typedRoute` descriptors to merge into the unified OpenAPI 3.1 document.
   */
  readonly domainRouteDescriptors?: readonly DomainOpenApiRouteDescriptor[];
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

function isZodObjectSchema(candidate: unknown): candidate is z.AnyZodObject {
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    '_def' in candidate &&
    typeof (candidate as { shape?: unknown }).shape === 'object' &&
    (candidate as { shape?: unknown }).shape !== null
  );
}

function isZodSchema(candidate: unknown): candidate is z.ZodTypeAny {
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    typeof (candidate as { safeParse?: unknown }).safeParse === 'function'
  );
}

function buildFallbackOperation(descriptor: DomainOpenApiRouteDescriptor): Record<string, unknown> {
  const methodLower = descriptor.method.toLowerCase();
  const parameters = descriptor.pathParams.map((paramName) => ({
    name: paramName,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));

  const operation: Record<string, unknown> = {
    tags: [...descriptor.tags],
    summary: descriptor.summary,
    ...(descriptor.description ? { description: descriptor.description } : {}),
    security: PROTECTED_SECURITY,
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(BODY_CAPABLE_METHODS.has(methodLower) && descriptor.bodySchema
      ? {
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', additionalProperties: true },
              },
            },
          },
        }
      : {}),
    responses: {
      [String(descriptor.statusCode)]: {
        description: 'Domain route JSON response',
        content: {
          'application/json': {
            schema: { type: 'object', additionalProperties: true },
          },
        },
      },
      '400': { description: 'Validation error' },
      '401': { description: 'Authentication required' },
      '403': { description: 'Forbidden' },
    },
    'x-domain-id': descriptor.domainId,
    'x-authz-kind': descriptor.authz.kind,
  };
  return operation;
}

function compileDomainDescriptorToOpenApiOperation(
  descriptor: DomainOpenApiRouteDescriptor,
): Record<string, unknown> {
  const methodLower = descriptor.method.toLowerCase();
  if (!SUPPORTED_OPENAPI_METHODS.has(methodLower)) {
    return buildFallbackOperation(descriptor);
  }

  try {
    const scratchApp = new OpenAPIHono();

    let paramsSchema: z.AnyZodObject | undefined;
    if (isZodObjectSchema(descriptor.paramsSchema)) {
      paramsSchema = descriptor.paramsSchema;
    } else if (descriptor.pathParams.length > 0) {
      const shape: Record<string, z.ZodTypeAny> = {};
      for (const p of descriptor.pathParams) {
        shape[p] = z.string();
      }
      paramsSchema = z.object(shape);
    }

    const querySchema = isZodObjectSchema(descriptor.querySchema)
      ? descriptor.querySchema
      : undefined;

    const bodySchema =
      BODY_CAPABLE_METHODS.has(methodLower) && isZodSchema(descriptor.bodySchema)
        ? descriptor.bodySchema
        : undefined;

    const responseSchema = isZodSchema(descriptor.responseSchema)
      ? descriptor.responseSchema
      : z.record(z.string(), z.unknown());

    const requestSpec: Record<string, unknown> = {};
    if (paramsSchema) {
      requestSpec.params = paramsSchema;
    }
    if (querySchema) {
      requestSpec.query = querySchema;
    }
    if (bodySchema) {
      requestSpec.body = {
        required: true,
        content: {
          'application/json': {
            schema: bodySchema,
          },
        },
      };
    }

    const routeConfig = createRoute({
      method: methodLower as 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head' | 'options',
      path: descriptor.openApiPath,
      tags: [...descriptor.tags],
      summary: descriptor.summary,
      ...(descriptor.description ? { description: descriptor.description } : {}),
      security: PROTECTED_SECURITY,
      ...(Object.keys(requestSpec).length > 0 ? { request: requestSpec as any } : {}),
      responses: {
        [descriptor.statusCode]: {
          description: 'Domain route response',
          content: {
            'application/json': {
              schema: responseSchema,
            },
          },
        },
        400: {
          description: 'Validation error',
          content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
        },
        401: {
          description: 'Authentication required',
          content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
        },
        403: {
          description: 'Forbidden',
          content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
        },
      },
    });

    scratchApp.openAPIRegistry.registerPath(routeConfig);
    const miniDoc = scratchApp.getOpenAPI31Document({
      openapi: '3.1.0',
      info: { title: 'Domain Scratch', version: '1.0.0' },
    }) as { paths?: Record<string, Record<string, Record<string, unknown>>> };

    const compiledOp = miniDoc.paths?.[descriptor.openApiPath]?.[methodLower];
    if (!compiledOp) {
      return buildFallbackOperation(descriptor);
    }
    return {
      ...compiledOp,
      'x-domain-id': descriptor.domainId,
      'x-authz-kind': descriptor.authz.kind,
    };
  } catch {
    return buildFallbackOperation(descriptor);
  }
}

export function mergeDomainRouteDescriptorsIntoOpenApi(
  document: Record<string, unknown>,
  descriptors: readonly DomainOpenApiRouteDescriptor[] | undefined,
): Record<string, unknown> {
  if (!descriptors || descriptors.length === 0) {
    return document;
  }

  const existingPaths =
    document.paths && typeof document.paths === 'object' && !Array.isArray(document.paths)
      ? ({ ...(document.paths as Record<string, Record<string, unknown>>) } as Record<
          string,
          Record<string, unknown>
        >)
      : ({} as Record<string, Record<string, unknown>>);

  for (const descriptor of descriptors) {
    const methodLower = descriptor.method.toLowerCase();
    const pathEntry = existingPaths[descriptor.openApiPath]
      ? { ...existingPaths[descriptor.openApiPath] }
      : {};
    if (pathEntry[methodLower] === undefined) {
      pathEntry[methodLower] = compileDomainDescriptorToOpenApiOperation(descriptor);
      existingPaths[descriptor.openApiPath] = pathEntry;
    }
  }

  return {
    ...document,
    paths: existingPaths,
  };
}

/**
 * Registers standard security scheme metadata (zero secret values) and generates a
 * sanitized OpenAPI 3.1 JSON document from the `OpenAPIHono` registry, merged with
 * any registered domain `typedRoute` descriptors.
 */
export function buildOpenApi31Document(
  app: OpenAPIHono<any, any, any>,
  options: Pick<
    OpenApiDocumentOptions,
    'title' | 'version' | 'description' | 'servers' | 'cookieSecure' | 'domainRouteDescriptors'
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

  const merged = mergeDomainRouteDescriptorsIntoOpenApi(
    rawDocument as unknown as Record<string, unknown>,
    options.domainRouteDescriptors,
  );

  return sanitizeOpenApiStrings(merged) as Record<string, unknown>;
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
