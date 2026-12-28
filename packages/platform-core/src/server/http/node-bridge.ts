import type { IncomingMessage, ServerResponse } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import type { ApiErrorEnvelope } from '@local-bi/contracts';
import type { Hono } from 'hono';
import { LinearRouter } from 'hono/router/linear-router';
import { RegExpRouter } from 'hono/router/reg-exp-router';
import { SmartRouter } from 'hono/router/smart-router';

export const DEFAULT_BYPASS_PREFIXES: readonly string[] = ['/slices/', '/mcp'] as const;

export interface CreateNodeHonoBridgeOptions {
  /**
   * Default hostname used when `Host` header is absent (e.g. HTTP/1.0 or unit tests).
   * Defaults to `'localhost'`.
   */
  readonly hostname?: string;
  /**
   * High-risk binary/streaming path prefixes that MUST always bypass the Web-Request
   * bridge and fall straight through to raw Node fast paths without inspecting bodies.
   * Defaults to `['/slices/', '/mcp']`.
   */
  readonly bypassPrefixes?: readonly string[];
}

export type NodeHonoBridge = (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<boolean>;

function isBypassedPathname(
  pathname: string,
  bypassPrefixes: readonly string[],
): boolean {
  for (const prefix of bypassPrefixes) {
    if (!prefix) {
      continue;
    }
    if (prefix.endsWith('/')) {
      if (pathname.startsWith(prefix)) {
        return true;
      }
    } else if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function buildConcreteRouteMatcher(
  routes: ReadonlyArray<{ readonly method: string; readonly path: string }>,
): SmartRouter<boolean> {
  const matcher = new SmartRouter<boolean>({
    routers: [new RegExpRouter<boolean>(), new LinearRouter<boolean>()],
  });
  const seen = new Set<string>();
  for (const route of routes) {
    const method = route.method.toUpperCase();
    // Skip wildcard/middleware registrations (`ALL`) so global `app.use('*', ...)` never
    // intercepts unmatched legacy routes or consumes their request body streams.
    if (method === 'ALL') {
      continue;
    }
    const key = `${method} ${route.path}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    matcher.add(method, route.path, true);
  }
  return matcher;
}

function extractPathname(rawUrl: string | undefined): string | null {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost').pathname;
  } catch {
    return null;
  }
}

/**
 * Ensures synthetic unit-test `IncomingMessage` streams that populate `req.headers`
 * without `req.rawHeaders` still pass headers cleanly through `@hono/node-server`.
 * Real Node HTTP `IncomingMessage` instances already carry populated `rawHeaders`.
 */
function ensureRawHeadersForBridge(req: IncomingMessage): void {
  const hasRawHeaders = Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0;
  if (hasRawHeaders) {
    return;
  }
  const synthesized: string[] = [];
  const headers = req.headers ?? {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') {
      synthesized.push(key, value);
    } else if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === 'string') {
          synthesized.push(key, entry);
        }
      }
    }
  }
  Object.defineProperty(req, 'rawHeaders', {
    value: synthesized,
    configurable: true,
    writable: true,
  });
}

function createBridgeErrorResponse(err: unknown): Response {
  const isRequestError = err instanceof Error && err.name === 'RequestError';
  const status = isRequestError ? 400 : 500;
  const envelope: ApiErrorEnvelope = {
    ok: false,
    code: isRequestError ? 'SCHEMA_CONTRACT_ERROR' : 'CONTROL_PLANE_UNAVAILABLE',
    message: isRequestError ? 'Malformed HTTP request' : 'Internal platform error',
  };
  return new Response(JSON.stringify(envelope), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

/**
 * Strangler-Fig Node HTTP bridge for mounting a typed `OpenAPIHono` app ahead of legacy
 * imperative handlers.
 *
 * Returns:
 * - `true` when `(req.method, pathname)` matched a concrete typed Hono route and the
 *   response was written via `@hono/node-server`.
 * - `false` when unmatched (or bypassed via `bypassPrefixes`), WITHOUT creating a Web
 *   `Request`, attaching stream listeners, or reading a single byte from `req`.
 */
export function createNodeHonoBridge(
  app: Hono<any, any, any>,
  options: CreateNodeHonoBridgeOptions = {},
): NodeHonoBridge {
  const hostname = options.hostname ?? 'localhost';
  const bypassPrefixes = options.bypassPrefixes ?? DEFAULT_BYPASS_PREFIXES;

  const listener = getRequestListener(app.fetch, {
    hostname,
    overrideGlobalObjects: false,
    errorHandler: (err) => createBridgeErrorResponse(err),
  });

  let cachedRouteCount = -1;
  let cachedMatcher: SmartRouter<boolean> = buildConcreteRouteMatcher([]);

  const matchesConcreteRoute = (method: string, pathname: string): boolean => {
    if (app.routes.length !== cachedRouteCount) {
      cachedMatcher = buildConcreteRouteMatcher(app.routes);
      cachedRouteCount = app.routes.length;
    }
    const upperMethod = method.toUpperCase();
    const direct = cachedMatcher.match(upperMethod, pathname);
    if (direct[0].length > 0) {
      return true;
    }
    if (upperMethod === 'HEAD') {
      const getMatch = cachedMatcher.match('GET', pathname);
      if (getMatch[0].length > 0) {
        return true;
      }
    }
    return false;
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const rawPath = (req.url ?? '/').split(/[?#]/, 1)[0] || '/';
    // Never let WHATWG URL dot-segment or backslash normalization rewrite raw traversal
    // paths (e.g. `/agent-guide/../healthz`, `/agent-guide/%2e%2e/healthz`, or
    // `/agent-guide\..\healthz`) onto a matched typed route; defer to legacy handling.
    if (
      rawPath.includes('\\') ||
      /%5c/i.test(rawPath) ||
      /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath)
    ) {
      return false;
    }
    const pathname = extractPathname(req.url);
    if (pathname === null) {
      return false;
    }
    if (
      isBypassedPathname(rawPath, bypassPrefixes) ||
      isBypassedPathname(pathname, bypassPrefixes)
    ) {
      return false;
    }
    const method = (req.method ?? 'GET').toUpperCase();
    if (!matchesConcreteRoute(method, pathname)) {
      return false;
    }

    ensureRawHeadersForBridge(req);
    await listener(req, res);
    return true;
  };
}
