import { randomUUID } from 'node:crypto';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ApiErrorEnvelope, ErrorCode } from '@local-bi/contracts';
import {
  createLogger,
  redactString,
  resolveLogLevel,
  type Logger,
} from '@local-bi/logs';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ZodError } from 'zod';
import { CerbosUnavailableError } from '../../cerbos/engine.ts';
import { mergeVaryHeader } from '../http-helpers.ts';
import { resolveRuntimeEnv } from '../runtime-env.ts';
import type {
  TypedHttpAuthzRuntime,
  TypedPlatformBindings,
  TypedPlatformEnv,
  TypedPlatformVariables,
} from './types.ts';

export type { TypedPlatformBindings, TypedPlatformEnv, TypedPlatformVariables };

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export class TypedHttpError extends Error {
  readonly statusCode: ContentfulStatusCode;
  readonly code: ErrorCode;
  readonly action?: 'PURGE_LOCAL_CACHE' | 'REAUTHENTICATE' | 'RELOAD_POLICY';
  readonly policyRevision?: number;
  readonly permHash?: string;

  constructor(
    statusCode: ContentfulStatusCode,
    code: ErrorCode,
    message: string,
    options?: {
      readonly action?: 'PURGE_LOCAL_CACHE' | 'REAUTHENTICATE' | 'RELOAD_POLICY';
      readonly policyRevision?: number;
      readonly permHash?: string;
    },
  ) {
    super(message);
    this.name = 'TypedHttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.action = options?.action;
    this.policyRevision = options?.policyRevision;
    this.permHash = options?.permHash;
  }
}

export interface CreateTypedPlatformAppOptions {
  readonly domainId?: string;
  readonly logger?: Logger;
  readonly authzRuntime?: TypedHttpAuthzRuntime;
  readonly defaultValidationErrorCode?: ErrorCode;
  readonly runtimeEnv?: string;
  readonly defaultProtectedHeaders?: boolean;
}

export function resolveRequestId(rawHeader: string | null | undefined): string {
  if (typeof rawHeader === 'string') {
    const trimmed = rawHeader.trim();
    if (SAFE_REQUEST_ID_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return `req_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function formatZodErrorMessage(error: ZodError): string {
  const parts = error.issues.slice(0, 5).map((issue) => {
    const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    let detail = issue.message;
    // Never echo raw untrusted input values back from enum/literal issues.
    if (issue.code === 'invalid_enum_value') {
      detail = `Expected one of ${issue.options.join(', ')}`;
    } else if (issue.code === 'invalid_literal') {
      detail = 'Invalid literal value';
    }
    return `${path}${detail}`;
  });
  const combined = parts.length > 0 ? parts.join('; ') : 'Request validation failed';
  return redactString(combined).slice(0, 512);
}

function ensureMutableResponseHeaders(c: { res: Response }): Headers {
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

function applyProtectedDefaultHeaders(headers: Headers, isPublic: boolean): void {
  if (isPublic) {
    return;
  }
  const mergedVary = mergeVaryHeader(
    mergeVaryHeader(headers.get('vary') ?? undefined, 'Cookie'),
    'Authorization',
  );
  headers.set('Vary', mergedVary);
  if (!headers.has('Cache-Control')) {
    headers.set('Cache-Control', 'no-store');
  }
}

function mapHttpExceptionStatusToCode(
  status: number,
  validationCode: ErrorCode,
): ErrorCode {
  if (status === 400 || status === 415 || status === 422) {
    return validationCode;
  }
  if (status === 401) {
    return 'AUTH_REQUIRED';
  }
  if (status === 403) {
    return 'FORBIDDEN';
  }
  if (status === 404) {
    return 'SLICE_NOT_FOUND';
  }
  if (status === 413) {
    return 'INVALID_ADMIN_REQUEST';
  }
  return 'CONTROL_PLANE_UNAVAILABLE';
}

function toContentfulStatus(status: number): ContentfulStatusCode {
  if (status >= 400 && status <= 599) {
    return status as ContentfulStatusCode;
  }
  return 500;
}

/**
 * Factory creating a canonical `OpenAPIHono` instance pre-configured with:
 * - Request ID propagation (`X-Request-Id`) and bound `@local-bi/logs` child logger
 * - Canonical `400` `ApiErrorEnvelope` mapping for `ZodError`
 * - Secret-redacting global error handler (`onError`)
 * - `Vary: Cookie, Authorization` and `Cache-Control: no-store` defaults on protected JSON routes
 */
export function createTypedPlatformApp(
  options: CreateTypedPlatformAppOptions = {},
): OpenAPIHono<TypedPlatformEnv> {
  const defaultValidationErrorCode: ErrorCode =
    options.defaultValidationErrorCode ?? 'SCHEMA_CONTRACT_ERROR';
  const runtimeEnv = options.runtimeEnv ?? resolveRuntimeEnv(process.env);
  const defaultProtectedHeaders = options.defaultProtectedHeaders !== false;
  const baseLogger =
    options.logger ??
    createLogger({
      service: 'platform-core',
      ...(options.domainId ? { domainId: options.domainId } : {}),
      env: runtimeEnv,
      level: resolveLogLevel(process.env.LOG_LEVEL),
    });

  const app = new OpenAPIHono<TypedPlatformEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        const code = c.get('validationErrorCode') ?? defaultValidationErrorCode;
        const envelope: ApiErrorEnvelope = {
          ok: false,
          code,
          message: formatZodErrorMessage(result.error),
        };
        const res = c.json(envelope, 400);
        const requestId = c.get('requestId');
        if (requestId) {
          res.headers.set('X-Request-Id', requestId);
        }
        res.headers.set('Cache-Control', 'no-store');
        applyProtectedDefaultHeaders(
          res.headers,
          c.get('authLevel') === 'public' || !defaultProtectedHeaders,
        );
        return res;
      }
      return undefined;
    },
  });

  app.use('*', async (c, next) => {
    const requestId = resolveRequestId(c.req.header('x-request-id'));
    const reqLogger = baseLogger.child({
      requestId,
      method: c.req.method,
      path: c.req.path,
      ...(options.domainId ? { domainId: options.domainId } : {}),
    });

    c.set('requestId', requestId);
    c.set('logger', reqLogger);
    if (options.authzRuntime) {
      c.set('authzRuntime', options.authzRuntime);
    }

    await next();

    const headers = ensureMutableResponseHeaders(c);
    headers.set('X-Request-Id', requestId);
    if (defaultProtectedHeaders && c.get('authLevel') !== 'public') {
      const contentType = headers.get('content-type') ?? '';
      if (contentType.includes('application/json') || c.get('authLevel') !== undefined) {
        applyProtectedDefaultHeaders(headers, false);
      }
    }
  });

  app.onError((err, c) => {
    const requestId = c.get('requestId') ?? resolveRequestId(c.req.header('x-request-id'));
    const reqLogger = c.get('logger') ?? baseLogger;
    const isPublic = c.get('authLevel') === 'public' || !defaultProtectedHeaders;
    const validationCode = c.get('validationErrorCode') ?? defaultValidationErrorCode;

    const finalize = (res: Response): Response => {
      res.headers.set('X-Request-Id', requestId);
      res.headers.set('Cache-Control', 'no-store');
      applyProtectedDefaultHeaders(res.headers, isPublic);
      return res;
    };

    if (err instanceof ZodError) {
      const envelope: ApiErrorEnvelope = {
        ok: false,
        code: validationCode,
        message: formatZodErrorMessage(err),
      };
      return finalize(c.json(envelope, 400));
    }

    if (err instanceof TypedHttpError) {
      const envelope: ApiErrorEnvelope = {
        ok: false,
        code: err.code,
        message: redactString(err.message),
        ...(err.action ? { action: err.action } : {}),
        ...(err.policyRevision !== undefined ? { policyRevision: err.policyRevision } : {}),
        ...(err.permHash !== undefined ? { permHash: err.permHash } : {}),
      };
      return finalize(c.json(envelope, err.statusCode));
    }

    if (
      err instanceof CerbosUnavailableError ||
      (err !== null &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { readonly code?: unknown }).code === 'CERBOS_UNAVAILABLE')
    ) {
      reqLogger.error('typed_http_pdp_unavailable', {
        env: runtimeEnv,
        requestId,
        method: c.req.method,
        path: c.req.path,
        errorName: err instanceof Error ? err.name : 'CerbosUnavailableError',
      });
      const envelope: ApiErrorEnvelope = {
        ok: false,
        code: 'CERBOS_UNAVAILABLE',
        message: 'Authorization PDP is temporarily unavailable',
      };
      return finalize(c.json(envelope, 503));
    }

    if (err instanceof HTTPException) {
      const status = toContentfulStatus(err.status);
      const code = mapHttpExceptionStatusToCode(status, validationCode);
      const message =
        status === 400
          ? 'Invalid request payload'
          : status >= 500
            ? 'Internal platform error'
            : redactString(err.message || 'Request failed');
      const envelope: ApiErrorEnvelope = {
        ok: false,
        code,
        message,
      };
      return finalize(c.json(envelope, status));
    }

    reqLogger.error('typed_http_unhandled_error', {
      env: runtimeEnv,
      requestId,
      method: c.req.method,
      path: c.req.path,
      errorName: err instanceof Error ? err.name : 'UnknownError',
      errorMessage: redactString(err instanceof Error ? err.message : String(err)),
    });

    const envelope: ApiErrorEnvelope = {
      ok: false,
      code: 'CONTROL_PLANE_UNAVAILABLE',
      message: 'Internal platform error',
    };
    return finalize(c.json(envelope, 500));
  });

  return app;
}
