import type { IncomingMessage } from 'node:http';
import {
  createRumRateLimiter,
  parseAndValidateRumPayload,
  RUM_MAX_BODY_BYTES,
  type RumRateLimiter,
  type RumTelemetryEvent,
} from '../../telemetry/rum.ts';
import {
  PayloadTooLargeError,
  readRawTextBody,
  sendError,
  sendJson,
} from '../http-helpers.ts';
import type { PlatformRouteRequest } from './types.ts';

const rumRateLimiterByRuntime = new WeakMap<object, RumRateLimiter>();

function getRumRateLimiter(rt: PlatformRouteRequest['rt']): RumRateLimiter {
  let limiter = rumRateLimiterByRuntime.get(rt);
  if (!limiter) {
    const telemetryOpts = rt.options.telemetry;
    limiter = createRumRateLimiter({
      ...(telemetryOpts?.rateLimitWindowMs !== undefined
        ? { windowMs: telemetryOpts.rateLimitWindowMs }
        : {}),
      ...(telemetryOpts?.rateLimitMaxPerIp !== undefined
        ? { maxRequests: telemetryOpts.rateLimitMaxPerIp }
        : {}),
      ...(telemetryOpts?.maxRateLimitBuckets !== undefined
        ? { maxBuckets: telemetryOpts.maxRateLimitBuckets }
        : {}),
    });
    rumRateLimiterByRuntime.set(rt, limiter);
  }
  return limiter;
}

function resolveClientIpKey(req: IncomingMessage): string {
  const raw = req.socket?.remoteAddress?.trim();
  if (!raw) {
    return 'unknown';
  }
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function readStrictSingleHeader(
  req: IncomingMessage,
  name: string,
): { readonly ok: true; readonly value?: string } | { readonly ok: false } {
  const lower = name.toLowerCase();
  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length >= 2) {
    let seen = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]?.toLowerCase() === lower) {
        seen += 1;
        if (seen > 1) {
          return { ok: false };
        }
      }
    }
  }
  const value = req.headers[lower];
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value === 'string') {
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    if (value.length > 1) {
      return { ok: false };
    }
    return { ok: true, value: value[0] };
  }
  return { ok: true, value: undefined };
}

function isOriginAllowedForRum(
  candidateOrigin: string,
  req: IncomingMessage,
  allowedOrigins: readonly string[],
  cookieSecure: boolean,
): boolean {
  if (allowedOrigins.includes(candidateOrigin)) {
    return true;
  }
  const hostResult = readStrictSingleHeader(req, 'host');
  if (!hostResult.ok) {
    return false;
  }
  const host = hostResult.value?.trim();
  if (!host || /[\s/\\]/.test(host)) {
    return false;
  }
  if (cookieSecure) {
    return candidateOrigin === `https://${host}`;
  }
  return candidateOrigin === `http://${host}` || candidateOrigin === `https://${host}`;
}

type RumOriginCheckResult =
  | { readonly ok: true; readonly corsOrigin?: string }
  | { readonly ok: false; readonly reason: string };

function verifyRumOrigin(
  req: IncomingMessage,
  allowedOrigins: readonly string[],
  cookieSecure: boolean,
): RumOriginCheckResult {
  const secFetchSiteResult = readStrictSingleHeader(req, 'sec-fetch-site');
  if (!secFetchSiteResult.ok) {
    return { ok: false, reason: 'duplicate_sec_fetch_site_header' };
  }
  const secFetchSite = secFetchSiteResult.value?.trim().toLowerCase();

  const originResult = readStrictSingleHeader(req, 'origin');
  if (!originResult.ok) {
    return { ok: false, reason: 'duplicate_origin_header' };
  }
  const originHeader = originResult.value?.trim();
  if (originHeader !== undefined) {
    if (!originHeader || originHeader === 'null') {
      return { ok: false, reason: 'opaque_origin_rejected' };
    }
    let parsedOrigin: string;
    try {
      parsedOrigin = new URL(originHeader).origin;
    } catch {
      return { ok: false, reason: 'invalid_origin_header' };
    }
    if (!isOriginAllowedForRum(parsedOrigin, req, allowedOrigins, cookieSecure)) {
      return { ok: false, reason: 'origin_mismatch' };
    }
    return {
      ok: true,
      ...(allowedOrigins.includes(parsedOrigin) ? { corsOrigin: parsedOrigin } : {}),
    };
  }

  if (secFetchSite === 'cross-site') {
    return { ok: false, reason: 'cross_site_fetch_rejected' };
  }

  const refererResult = readStrictSingleHeader(req, 'referer');
  if (!refererResult.ok) {
    return { ok: false, reason: 'duplicate_referer_header' };
  }
  const refererHeader = refererResult.value?.trim();
  if (refererHeader !== undefined) {
    let refererOrigin: string;
    try {
      refererOrigin = new URL(refererHeader).origin;
    } catch {
      return { ok: false, reason: 'invalid_referer_header' };
    }
    if (!isOriginAllowedForRum(refererOrigin, req, allowedOrigins, cookieSecure)) {
      return { ok: false, reason: 'referer_mismatch' };
    }
  }

  return { ok: true };
}

function isSupportedRumContentType(req: IncomingMessage): boolean {
  const headerResult = readStrictSingleHeader(req, 'content-type');
  if (!headerResult.ok) {
    return false;
  }
  const raw = headerResult.value?.trim();
  if (!raw) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json' || mediaType === 'text/plain';
}

export async function handleTelemetryRumRoutes(input: PlatformRouteRequest): Promise<boolean> {
  const { rt, req, res, method, path } = input;
  if (path !== '/api/telemetry/rum') {
    return false;
  }

  const originCheck = verifyRumOrigin(
    req,
    rt.authConfig.allowedOrigins,
    rt.authConfig.cookieSecure,
  );

  if (method === 'OPTIONS') {
    if (!originCheck.ok) {
      sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Untrusted origin rejected');
      return true;
    }
    const headers: Record<string, string> = {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      allow: 'POST, OPTIONS',
      ...(originCheck.corsOrigin
        ? {
            'access-control-allow-origin': originCheck.corsOrigin,
            'access-control-allow-methods': 'POST, OPTIONS',
            'access-control-allow-headers': 'Content-Type',
            'access-control-max-age': '600',
            vary: 'Origin',
          }
        : {}),
    };
    res.writeHead(204, headers);
    res.end();
    return true;
  }

  if (method !== 'POST') {
    sendError(
      res,
      405,
      'FORBIDDEN',
      `Method ${method} not allowed on /api/telemetry/rum`,
      undefined,
      { allow: 'POST, OPTIONS' },
    );
    return true;
  }

  if (!originCheck.ok) {
    sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Untrusted origin rejected');
    return true;
  }

  const corsHeaders: Record<string, string> = originCheck.corsOrigin
    ? {
        'access-control-allow-origin': originCheck.corsOrigin,
        vary: 'Origin',
      }
    : {};

  const rateLimiter = getRumRateLimiter(rt);
  const quota = rateLimiter.consume(resolveClientIpKey(req), rt.nowMs());
  if (!quota.allowed) {
    sendError(
      res,
      429,
      'INVALID_ADMIN_REQUEST',
      'Too many RUM telemetry requests; please retry later',
      undefined,
      {
        ...corsHeaders,
        'retry-after': String(quota.retryAfterSec),
      },
    );
    return true;
  }

  if (!isSupportedRumContentType(req)) {
    sendError(
      res,
      415,
      'SCHEMA_CONTRACT_ERROR',
      'Content-Type must be application/json or text/plain',
      undefined,
      corsHeaders,
    );
    return true;
  }

  let rawBody: string;
  try {
    rawBody = await readRawTextBody(req, RUM_MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendError(
        res,
        413,
        'SCHEMA_CONTRACT_ERROR',
        `RUM payload exceeds ${RUM_MAX_BODY_BYTES} bytes limit`,
        undefined,
        {
          ...corsHeaders,
          connection: 'close',
        },
      );
      return true;
    }
    sendError(
      res,
      400,
      'SCHEMA_CONTRACT_ERROR',
      'Failed to read RUM request body',
      undefined,
      corsHeaders,
    );
    return true;
  }

  const allowedRoutes = rt.options.telemetry?.allowedRoutes;
  const validation = parseAndValidateRumPayload(
    rawBody,
    allowedRoutes ? { allowedRoutes } : undefined,
  );
  if (!validation.ok) {
    sendError(
      res,
      validation.statusCode,
      'SCHEMA_CONTRACT_ERROR',
      validation.reason,
      undefined,
      corsHeaders,
    );
    return true;
  }

  const event: RumTelemetryEvent = {
    domainId: rt.domainExtension.domainId,
    route: validation.payload.route,
    coldLoad: validation.payload.coldLoad,
    metrics: validation.payload.metrics,
    receivedAt: new Date(rt.nowMs()).toISOString(),
  };

  rt.logger.debug('web_rum_telemetry', {
    domainId: event.domainId,
    route: event.route,
    coldLoad: event.coldLoad,
    metrics: event.metrics,
  });

  const onRumTelemetry = rt.options.onRumTelemetry ?? rt.options.telemetry?.onRumTelemetry;
  if (typeof onRumTelemetry === 'function') {
    try {
      await onRumTelemetry(event);
    } catch (err) {
      rt.logger.debug('web_rum_hook_error', {
        domainId: event.domainId,
        errorName: err instanceof Error ? err.name : 'UnknownError',
      });
    }
  }

  sendJson(
    res,
    202,
    {
      ok: true,
      accepted: event.metrics.length,
    },
    corsHeaders,
  );
  return true;
}
