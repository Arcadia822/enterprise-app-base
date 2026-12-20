import type { IncomingMessage } from 'node:http';
import type { AuthJwtClaims, ErrorCode, McpJwtClaims } from '@local-bi/contracts';
import {
  getSessionCookieName,
  parseCookieHeader,
  verifySessionCookieValue,
} from './cookies.ts';
import { verifyAccessJwt, verifyMcpJwt } from './jwt.ts';
import { isGuestSession } from './guest-session.ts';
import type { PlatformSession, SessionStore } from './session-store.ts';

export interface AuthMiddlewareContext {
  readonly sessionStore: SessionStore;
  readonly sessionSecret: string;
  readonly cookieSecure: boolean;
  readonly nowMs?: number;
  readonly allowGuest?: boolean;
  readonly resolveGuestSession?: (
    sid: string,
    expSec: number,
    securityEpoch: number,
  ) => PlatformSession | null;
}

export type AuthMethod = 'cookie' | 'bearer' | 'both';

export type AuthenticateRequestResult =
  | {
      readonly ok: true;
      readonly session: PlatformSession;
      readonly authMethod: AuthMethod;
      readonly jwtClaims?: AuthJwtClaims;
    }
  | {
      readonly ok: false;
      readonly statusCode: 401 | 403;
      readonly code: ErrorCode;
      readonly message: string;
      readonly action?: 'PURGE_LOCAL_CACHE';
      readonly epochMismatch?: boolean;
      readonly session?: PlatformSession;
    };

export interface McpAuthMiddlewareContext {
  readonly sessionStore: SessionStore;
  readonly sessionSecret: string;
  readonly nowMs?: number;
}

export type AuthenticateMcpRequestResult =
  | {
      readonly ok: true;
      readonly session: PlatformSession;
      readonly jwtClaims: McpJwtClaims;
    }
  | {
      readonly ok: false;
      readonly statusCode: 401 | 403;
      readonly code: ErrorCode;
      readonly message: string;
      readonly action?: 'PURGE_LOCAL_CACHE';
      readonly epochMismatch?: boolean;
      readonly session?: PlatformSession;
    };

export type SameOriginCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

function readSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && value.length > 0) {
    return value[0];
  }
  return undefined;
}

function extractBearerToken(authorizationHeader?: string): {
  readonly present: boolean;
  readonly token?: string;
} {
  if (!authorizationHeader) {
    return { present: false };
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  if (!match) {
    return { present: true };
  }
  return { present: true, token: match[1] };
}

export function authenticateRequest(
  req: IncomingMessage,
  ctx: AuthMiddlewareContext,
): AuthenticateRequestResult {
  const nowMs = ctx.nowMs ?? Date.now();
  const cookies = parseCookieHeader(readSingleHeader(req, 'cookie'));
  const sessionCookieName = getSessionCookieName(ctx.cookieSecure);
  const rawSessionCookie = cookies[sessionCookieName];
  const cookiePresent = rawSessionCookie !== undefined && rawSessionCookie.length > 0;
  const cookieSessionId = cookiePresent
    ? verifySessionCookieValue(rawSessionCookie, ctx.sessionSecret)
    : null;

  if (cookiePresent && !cookieSessionId) {
    return {
      ok: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'Invalid session cookie',
    };
  }

  const bearer = extractBearerToken(readSingleHeader(req, 'authorization'));
  let jwtClaims: AuthJwtClaims | undefined;
  if (bearer.present) {
    if (!bearer.token) {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Malformed authorization header',
      };
    }
    const verified = verifyAccessJwt(bearer.token, ctx.sessionSecret, Math.floor(nowMs / 1000));
    if (!verified.ok) {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Invalid or expired access token',
      };
    }
    jwtClaims = verified.claims;
  }

  if (!cookieSessionId && !jwtClaims) {
    return {
      ok: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'Authentication required',
    };
  }

  if (cookieSessionId && jwtClaims && cookieSessionId !== jwtClaims.sid) {
    return {
      ok: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'Session credentials do not match',
    };
  }

  const sessionId = cookieSessionId ?? jwtClaims!.sid;
  const session = ctx.sessionStore.getSession(sessionId);
  if (!session) {
    return {
      ok: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'Session not found',
    };
  }

  if (isGuestSession(session)) {
    return {
      ok: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'Guest sessions are disabled',
    };
  }

  if (session.clientType === 'MCP') {
    return {
      ok: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'MCP session cannot authenticate web routes',
    };
  }

  if (session.status === 'revoked') {
    return {
      ok: false,
      statusCode: 403,
      code: 'SESSION_REVOKED',
      message: 'Session has been revoked',
      action: 'PURGE_LOCAL_CACHE',
      session,
    };
  }

  if (session.expiresAtMs <= nowMs) {
    return {
      ok: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'Session expired',
    };
  }

  if (
    session.securityEpoch !== ctx.sessionStore.currentSecurityEpoch ||
    (jwtClaims && jwtClaims.ep !== ctx.sessionStore.currentSecurityEpoch)
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'SESSION_REVOKED',
      message: 'Security epoch mismatch',
      action: 'PURGE_LOCAL_CACHE',
      epochMismatch: true,
      session,
    };
  }

  const authMethod: AuthMethod =
    cookieSessionId && jwtClaims ? 'both' : cookieSessionId ? 'cookie' : 'bearer';

  return {
    ok: true,
    session,
    authMethod,
    jwtClaims,
  };
}

export function authenticateMcpRequest(
  req: IncomingMessage,
  ctx: McpAuthMiddlewareContext,
): AuthenticateMcpRequestResult {
  const nowMs = ctx.nowMs ?? Date.now();
  const bearer = extractBearerToken(readSingleHeader(req, 'authorization'));
  if (!bearer.present || !bearer.token) {
    return {
      ok: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'Bearer MCP access token required',
    };
  }

  const verified = verifyMcpJwt(bearer.token, ctx.sessionSecret, Math.floor(nowMs / 1000));
  if (!verified.ok) {
    return {
      ok: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'Invalid or expired MCP access token',
    };
  }

  const claims = verified.claims;
  const session = ctx.sessionStore.getSession(claims.sid);
  if (
    !session ||
    session.clientType !== 'MCP' ||
    session.user.userId !== claims.sub ||
    (session.deviceCodeId ?? '') !== claims.dcid
  ) {
    return {
      ok: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'MCP session not found or mismatched',
    };
  }

  if (session.status === 'revoked') {
    return {
      ok: false,
      statusCode: 403,
      code: 'SESSION_REVOKED',
      message: 'MCP session has been revoked',
      action: 'PURGE_LOCAL_CACHE',
      session,
    };
  }

  if (session.expiresAtMs <= nowMs) {
    return {
      ok: false,
      statusCode: 401,
      code: 'AUTH_REQUIRED',
      message: 'MCP session expired',
    };
  }

  if (
    session.securityEpoch !== ctx.sessionStore.currentSecurityEpoch ||
    claims.ep !== ctx.sessionStore.currentSecurityEpoch ||
    claims.ep !== session.securityEpoch
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'SESSION_REVOKED',
      message: 'Security epoch mismatch',
      action: 'PURGE_LOCAL_CACHE',
      epochMismatch: true,
      session,
    };
  }

  return {
    ok: true,
    session,
    jwtClaims: claims,
  };
}

function readStrictSingleHeader(
  req: IncomingMessage,
  name: string,
): { readonly ok: true; readonly value?: string } | { readonly ok: false } {
  const value = req.headers[name.toLowerCase()];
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

function isOriginAllowed(
  candidateOrigin: string,
  req: IncomingMessage,
  allowedOrigins: readonly string[],
  cookieSecure?: boolean,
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
  if (cookieSecure === true) {
    return candidateOrigin === `https://${host}`;
  }
  return candidateOrigin === `http://${host}` || candidateOrigin === `https://${host}`;
}

export interface VerifySameOriginOptions {
  readonly cookieSecure?: boolean;
  readonly requireOriginOrReferer?: boolean;
}

export function verifySameOriginPost(
  req: IncomingMessage,
  allowedOrigins: readonly string[] = [],
  options?: VerifySameOriginOptions,
): SameOriginCheckResult {
  const secFetchSiteResult = readStrictSingleHeader(req, 'sec-fetch-site');
  if (!secFetchSiteResult.ok) {
    return { ok: false, reason: 'duplicate_sec_fetch_site_header' };
  }
  const secFetchSite = secFetchSiteResult.value?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return { ok: false, reason: 'cross_site_fetch_rejected' };
  }

  const originResult = readStrictSingleHeader(req, 'origin');
  if (!originResult.ok) {
    return { ok: false, reason: 'duplicate_origin_header' };
  }
  const originHeader = originResult.value?.trim();
  if (originHeader !== undefined) {
    if (!originHeader || originHeader === 'null') {
      return { ok: false, reason: 'opaque_origin_rejected' };
    }
    try {
      const origin = new URL(originHeader).origin;
      if (!isOriginAllowed(origin, req, allowedOrigins, options?.cookieSecure)) {
        return { ok: false, reason: 'origin_mismatch' };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: 'invalid_origin_header' };
    }
  }

  const refererResult = readStrictSingleHeader(req, 'referer');
  if (!refererResult.ok) {
    return { ok: false, reason: 'duplicate_referer_header' };
  }
  const refererHeader = refererResult.value?.trim();
  if (refererHeader !== undefined) {
    try {
      const origin = new URL(refererHeader).origin;
      if (!isOriginAllowed(origin, req, allowedOrigins, options?.cookieSecure)) {
        return { ok: false, reason: 'referer_mismatch' };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: 'invalid_referer_header' };
    }
  }

  const hasCookieHeader =
    typeof req.headers.cookie === 'string' && req.headers.cookie.trim().length > 0;
  const rawAuthHeader =
    typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  const hasBearerAuth = /^Bearer\s+\S+/i.test(rawAuthHeader);
  const requireOriginOrReferer =
    options?.requireOriginOrReferer !== undefined
      ? options.requireOriginOrReferer
      : hasCookieHeader && !hasBearerAuth;

  if (requireOriginOrReferer) {
    return { ok: false, reason: 'missing_origin_and_referer' };
  }

  return { ok: true };
}
