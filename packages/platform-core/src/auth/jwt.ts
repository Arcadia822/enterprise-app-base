import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AuthJwtClaims, McpJwtClaims, PlatformRole } from '@local-bi/contracts';
import { validateAndNormalizeMcpScope } from './device-grant.ts';

export const ACCESS_JWT_ISSUER = 'local-bi-auth' as const;
export const ACCESS_JWT_AUDIENCE = 'bi-web' as const;
export const MCP_JWT_AUDIENCE = 'bi-mcp' as const;

export interface SignAccessJwtInput {
  readonly sub: string;
  readonly sid: string;
  readonly pv: number;
  readonly ep: number;
  readonly roles: readonly PlatformRole[];
  readonly synth: boolean;
}

export interface SignMcpJwtInput {
  readonly sub: string;
  readonly sid: string;
  readonly pv: number;
  readonly ep: number;
  readonly roles: readonly PlatformRole[];
  readonly synth: boolean;
  readonly scope: string;
  readonly client_id: string;
  readonly dcid: string;
}

export type VerifyAccessJwtResult =
  | { readonly ok: true; readonly claims: AuthJwtClaims }
  | { readonly ok: false; readonly reason: string };

export type VerifyMcpJwtResult =
  | { readonly ok: true; readonly claims: McpJwtClaims }
  | { readonly ok: false; readonly reason: string };

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function isValidRole(value: unknown): value is PlatformRole {
  return value === 'platform_admin' || value === 'platform_user';
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  if (!BASE64URL_PATTERN.test(segment)) {
    return null;
  }
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function signAccessJwt(
  claimsInput: SignAccessJwtInput,
  secret: string,
  ttlSeconds: number,
  nowSec?: number,
): string {
  if (!secret) {
    throw new Error('JWT signing secret must not be empty');
  }
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('JWT ttlSeconds must be a positive finite number');
  }

  const iat = Math.floor(nowSec ?? Date.now() / 1000);
  const exp = iat + Math.floor(ttlSeconds);

  const header = {
    alg: 'HS256',
    typ: 'JWT',
  } as const;

  const payload: AuthJwtClaims = {
    sub: claimsInput.sub,
    sid: claimsInput.sid,
    pv: claimsInput.pv,
    ep: claimsInput.ep,
    roles: [...claimsInput.roles],
    synth: Boolean(claimsInput.synth),
    iss: ACCESS_JWT_ISSUER,
    aud: ACCESS_JWT_AUDIENCE,
    iat,
    exp,
    jti: randomUUID(),
  };

  const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = createHmac('sha256', secret).update(signingInput, 'utf8').digest('base64url');

  return `${signingInput}.${signature}`;
}

export function verifyAccessJwt(
  token: string,
  secret: string,
  nowSec?: number,
): VerifyAccessJwtResult {
  if (typeof token !== 'string' || !secret) {
    return { ok: false, reason: 'malformed_token' };
  }

  const segments = token.split('.');
  if (segments.length !== 3) {
    return { ok: false, reason: 'malformed_token' };
  }

  const [headerSeg, payloadSeg, sigSeg] = segments;
  if (!headerSeg || !payloadSeg || !sigSeg) {
    return { ok: false, reason: 'malformed_token' };
  }

  if (!BASE64URL_PATTERN.test(headerSeg) || !BASE64URL_PATTERN.test(payloadSeg) || !BASE64URL_PATTERN.test(sigSeg)) {
    return { ok: false, reason: 'malformed_token' };
  }

  const header = decodeJsonSegment(headerSeg);
  if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') {
    return { ok: false, reason: 'invalid_header' };
  }

  const signingInput = `${headerSeg}.${payloadSeg}`;
  const expectedDigest = createHmac('sha256', secret).update(signingInput, 'utf8').digest();
  const actualDigest = Buffer.from(sigSeg, 'base64url');

  if (actualDigest.length !== expectedDigest.length || !timingSafeEqual(actualDigest, expectedDigest)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  if (actualDigest.toString('base64url') !== sigSeg) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const payload = decodeJsonSegment(payloadSeg);
  if (!payload) {
    return { ok: false, reason: 'invalid_claims' };
  }

  const {
    sub,
    sid,
    pv,
    ep,
    roles,
    synth,
    iss,
    aud,
    iat,
    exp,
    jti,
  } = payload;

  if (
    iss !== ACCESS_JWT_ISSUER ||
    aud !== ACCESS_JWT_AUDIENCE ||
    typeof sub !== 'string' ||
    sub.length === 0 ||
    typeof sid !== 'string' ||
    sid.length === 0 ||
    typeof jti !== 'string' ||
    jti.length === 0 ||
    typeof pv !== 'number' ||
    !Number.isInteger(pv) ||
    pv < 0 ||
    typeof ep !== 'number' ||
    !Number.isInteger(ep) ||
    ep < 1 ||
    typeof synth !== 'boolean' ||
    !Array.isArray(roles) ||
    !roles.every(isValidRole) ||
    typeof iat !== 'number' ||
    !Number.isFinite(iat) ||
    typeof exp !== 'number' ||
    !Number.isFinite(exp) ||
    iat > exp
  ) {
    return { ok: false, reason: 'invalid_claims' };
  }

  const currentSec = Math.floor(nowSec ?? Date.now() / 1000);
  if (exp <= currentSec) {
    return { ok: false, reason: 'token_expired' };
  }

  return {
    ok: true,
    claims: {
      sub,
      sid,
      pv,
      ep,
      roles: [...roles],
      synth,
      iss,
      aud,
      iat,
      exp,
      jti,
    },
  };
}

export function signMcpJwt(
  claimsInput: SignMcpJwtInput,
  secret: string,
  ttlSeconds: number,
  nowSec?: number,
): string {
  if (!secret) {
    throw new Error('JWT signing secret must not be empty');
  }
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('JWT ttlSeconds must be a positive finite number');
  }
  if (!claimsInput.sub || !claimsInput.sid || !claimsInput.client_id || !claimsInput.dcid) {
    throw new Error('MCP JWT requires non-empty sub, sid, client_id, and dcid');
  }
  if (typeof claimsInput.scope !== 'string' || claimsInput.scope.trim().length === 0) {
    throw new Error('MCP JWT requires non-empty scope');
  }
  const normalizedScope = validateAndNormalizeMcpScope(claimsInput.scope);
  if (!normalizedScope.ok) {
    throw new Error(normalizedScope.reason);
  }

  const iat = Math.floor(nowSec ?? Date.now() / 1000);
  const exp = iat + Math.floor(ttlSeconds);

  const header = {
    alg: 'HS256',
    typ: 'JWT',
  } as const;

  const payload: McpJwtClaims = {
    sub: claimsInput.sub,
    sid: claimsInput.sid,
    pv: claimsInput.pv,
    ep: claimsInput.ep,
    roles: [...claimsInput.roles],
    synth: Boolean(claimsInput.synth),
    iss: ACCESS_JWT_ISSUER,
    aud: MCP_JWT_AUDIENCE,
    scope: normalizedScope.scope,
    client_id: claimsInput.client_id,
    dcid: claimsInput.dcid,
    iat,
    exp,
    jti: randomUUID(),
  };

  const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = createHmac('sha256', secret).update(signingInput, 'utf8').digest('base64url');

  return `${signingInput}.${signature}`;
}

export function verifyMcpJwt(
  token: string,
  secret: string,
  nowSec?: number,
): VerifyMcpJwtResult {
  if (typeof token !== 'string' || !secret) {
    return { ok: false, reason: 'malformed_token' };
  }

  const segments = token.split('.');
  if (segments.length !== 3) {
    return { ok: false, reason: 'malformed_token' };
  }

  const [headerSeg, payloadSeg, sigSeg] = segments;
  if (!headerSeg || !payloadSeg || !sigSeg) {
    return { ok: false, reason: 'malformed_token' };
  }

  if (!BASE64URL_PATTERN.test(headerSeg) || !BASE64URL_PATTERN.test(payloadSeg) || !BASE64URL_PATTERN.test(sigSeg)) {
    return { ok: false, reason: 'malformed_token' };
  }

  const header = decodeJsonSegment(headerSeg);
  if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') {
    return { ok: false, reason: 'invalid_header' };
  }

  const signingInput = `${headerSeg}.${payloadSeg}`;
  const expectedDigest = createHmac('sha256', secret).update(signingInput, 'utf8').digest();
  const actualDigest = Buffer.from(sigSeg, 'base64url');

  if (actualDigest.length !== expectedDigest.length || !timingSafeEqual(actualDigest, expectedDigest)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  if (actualDigest.toString('base64url') !== sigSeg) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const payload = decodeJsonSegment(payloadSeg);
  if (!payload) {
    return { ok: false, reason: 'invalid_claims' };
  }

  const {
    sub,
    sid,
    pv,
    ep,
    roles,
    synth,
    iss,
    aud,
    scope,
    client_id,
    dcid,
    iat,
    exp,
    jti,
  } = payload;

  if (
    iss !== ACCESS_JWT_ISSUER ||
    aud !== MCP_JWT_AUDIENCE ||
    typeof sub !== 'string' ||
    sub.length === 0 ||
    typeof sid !== 'string' ||
    sid.length === 0 ||
    typeof jti !== 'string' ||
    jti.length === 0 ||
    typeof client_id !== 'string' ||
    client_id.length === 0 ||
    typeof dcid !== 'string' ||
    dcid.length === 0 ||
    typeof scope !== 'string' ||
    scope.trim().length === 0 ||
    typeof pv !== 'number' ||
    !Number.isInteger(pv) ||
    pv < 0 ||
    typeof ep !== 'number' ||
    !Number.isInteger(ep) ||
    ep < 1 ||
    typeof synth !== 'boolean' ||
    !Array.isArray(roles) ||
    !roles.every(isValidRole) ||
    typeof iat !== 'number' ||
    !Number.isFinite(iat) ||
    typeof exp !== 'number' ||
    !Number.isFinite(exp) ||
    iat > exp
  ) {
    return { ok: false, reason: 'invalid_claims' };
  }

  const scopeCheck = validateAndNormalizeMcpScope(scope);
  if (!scopeCheck.ok) {
    return { ok: false, reason: 'invalid_scope' };
  }

  const currentSec = Math.floor(nowSec ?? Date.now() / 1000);
  if (exp <= currentSec) {
    return { ok: false, reason: 'token_expired' };
  }

  return {
    ok: true,
    claims: {
      sub,
      sid,
      pv,
      ep,
      roles: [...roles],
      synth,
      iss,
      aud,
      scope: scopeCheck.scope,
      client_id,
      dcid,
      iat,
      exp,
      jti,
    },
  };
}
