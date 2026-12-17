import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SetCookieOptions {
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
  readonly sameSite?: 'Lax' | 'Strict' | 'None';
  readonly path?: string;
  readonly maxAge?: number;
}

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export function parseCookieHeader(header?: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) {
    return out;
  }

  const pairs = header.split(';');
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = pair.slice(0, eqIndex).trim();
    if (!name) {
      continue;
    }
    const rawValue = pair.slice(eqIndex + 1).trim();
    try {
      out[name] = decodeURIComponent(rawValue);
    } catch {
      out[name] = rawValue;
    }
  }
  return out;
}

export function formatSetCookie(name: string, value: string, options: SetCookieOptions): string {
  const parts = [`${name}=${value}`];
  if (options.path) {
    parts.push(`Path=${options.path}`);
  }
  if (options.maxAge !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  }
  if (options.httpOnly) {
    parts.push('HttpOnly');
  }
  if (options.secure) {
    parts.push('Secure');
  }
  if (options.sameSite) {
    parts.push(`SameSite=${options.sameSite}`);
  }
  return parts.join('; ');
}

export function getSessionCookieName(secure: boolean): string {
  return secure ? '__Host-bi_sid' : 'bi_sid';
}

export function getOauthTxCookieName(secure: boolean): string {
  return secure ? '__Host-bi_oauth_tx' : 'bi_oauth_tx';
}

export function signSessionCookieValue(sessionId: string, secret: string): string {
  if (!sessionId || sessionId.includes('.')) {
    throw new Error('Session ID must be non-empty and must not contain dots');
  }
  if (!secret) {
    throw new Error('Cookie signing secret must not be empty');
  }
  const hmac = createHmac('sha256', secret).update(sessionId, 'utf8').digest('base64url');
  return `${sessionId}.${hmac}`;
}

export function verifySessionCookieValue(raw: string | undefined | null, secret: string): string | null {
  if (typeof raw !== 'string' || !secret) {
    return null;
  }
  const dotIndex = raw.indexOf('.');
  if (dotIndex <= 0 || dotIndex !== raw.lastIndexOf('.')) {
    return null;
  }
  const sessionId = raw.slice(0, dotIndex);
  const sig = raw.slice(dotIndex + 1);
  if (!sessionId || !sig || !BASE64URL_PATTERN.test(sig)) {
    return null;
  }

  const expectedDigest = createHmac('sha256', secret).update(sessionId, 'utf8').digest();
  const actualDigest = Buffer.from(sig, 'base64url');
  if (actualDigest.length !== expectedDigest.length || !timingSafeEqual(actualDigest, expectedDigest)) {
    return null;
  }
  if (actualDigest.toString('base64url') !== sig) {
    return null;
  }

  return sessionId;
}
