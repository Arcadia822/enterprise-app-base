import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const ALLOWED_MCP_SCOPES = [
  'mcp:read',
  'mcp:write',
  'bi:read',
  'mcp:query',
  'offline_access',
] as const;

export const REQUIRED_MCP_READ_SCOPES = [
  'mcp:read',
  'bi:read',
  'mcp:query',
] as const;

export const MCP_WRITE_SCOPE = 'mcp:write' as const;

export const DEFAULT_MCP_SCOPE = 'mcp:read' as const;

export const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' as const;
const USER_CODE_PATTERN = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
const ALLOWED_SCOPE_SET = new Set<string>(ALLOWED_MCP_SCOPES);
const REQUIRED_READ_SCOPE_SET = new Set<string>(REQUIRED_MCP_READ_SCOPES);

export function parseMcpScopeTokens(scope?: string): readonly string[] {
  if (typeof scope !== 'string') {
    return [];
  }
  const trimmed = scope.trim();
  if (!trimmed) {
    return [];
  }
  return trimmed.split(/\s+/).filter((token) => token.length > 0);
}

export function hasMcpReadScope(scope?: string): boolean {
  return parseMcpScopeTokens(scope).some((token) => REQUIRED_READ_SCOPE_SET.has(token));
}

export function hasMcpWriteScope(scope?: string): boolean {
  return parseMcpScopeTokens(scope).includes(MCP_WRITE_SCOPE);
}

export type ValidateMcpScopeResult =
  | { readonly ok: true; readonly scope: string }
  | { readonly ok: false; readonly reason: string };

export function validateAndNormalizeMcpScope(rawScope?: string): ValidateMcpScopeResult {
  if (rawScope === undefined) {
    return { ok: true, scope: DEFAULT_MCP_SCOPE };
  }
  if (typeof rawScope !== 'string') {
    return { ok: false, reason: 'Scope must be a string' };
  }
  const trimmed = rawScope.trim();
  if (trimmed.length === 0) {
    return { ok: true, scope: DEFAULT_MCP_SCOPE };
  }

  const tokens = trimmed.split(/\s+/);
  const seen = new Set<string>();
  const normalized: string[] = [];
  let hasCapabilityScope = false;

  for (const token of tokens) {
    if (!ALLOWED_SCOPE_SET.has(token)) {
      return {
        ok: false,
        reason: `Unsupported MCP scope "${token}"; permitted scopes are (${ALLOWED_MCP_SCOPES.join(', ')})`,
      };
    }
    if (REQUIRED_READ_SCOPE_SET.has(token) || token === MCP_WRITE_SCOPE) {
      hasCapabilityScope = true;
    }
    if (!seen.has(token)) {
      seen.add(token);
      normalized.push(token);
    }
  }

  if (!hasCapabilityScope) {
    return {
      ok: false,
      reason: `MCP scope must include at least one capability scope (${[...REQUIRED_MCP_READ_SCOPES, MCP_WRITE_SCOPE].join(', ')})`,
    };
  }

  return { ok: true, scope: normalized.join(' ') };
}

export function generateDeviceCode(): string {
  return randomBytes(32).toString('base64url');
}

export function hashDeviceCode(rawDeviceCode: string): string {
  return createHash('sha256').update(rawDeviceCode, 'utf8').digest('hex');
}

export function generateUserCode(): string {
  let raw = '';
  for (let i = 0; i < 8; i += 1) {
    raw += USER_CODE_ALPHABET[randomInt(0, USER_CODE_ALPHABET.length)];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export function normalizeUserCode(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const cleaned = raw.replace(/[\s-]+/g, '').toUpperCase();
  if (!USER_CODE_PATTERN.test(cleaned)) {
    return null;
  }
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

export function generateRefreshTokenSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function hashRefreshTokenSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export interface ParsedCompositeRefreshToken {
  readonly sessionId: string;
  readonly secret: string;
}

export function parseCompositeRefreshToken(raw: string): ParsedCompositeRefreshToken | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return null;
  }
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) {
    return null;
  }
  if (trimmed.indexOf('.', dotIdx + 1) !== -1) {
    return null;
  }
  const sessionId = trimmed.slice(0, dotIdx);
  const secret = trimmed.slice(dotIdx + 1);
  if (!sessionId || !secret) {
    return null;
  }
  return { sessionId, secret };
}

export function timingSafeHashEqual(hexA: string, hexB: string): boolean {
  if (
    typeof hexA !== 'string' ||
    typeof hexB !== 'string' ||
    hexA.length === 0 ||
    hexA.length !== hexB.length
  ) {
    return false;
  }
  const bufA = Buffer.from(hexA, 'utf8');
  const bufB = Buffer.from(hexB, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}
