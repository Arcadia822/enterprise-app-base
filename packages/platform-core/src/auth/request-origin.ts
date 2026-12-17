import type { IncomingMessage } from 'node:http';
import type { AuthProviderId } from '@local-bi/contracts';

const DISALLOWED_ORIGIN_CHARS_PATTERN = /[\u0000-\u001f\u007f\s\\@?#]/;
const DISALLOWED_HOST_CHARS_PATTERN = /[\u0000-\u001f\u007f\s@/\\?#]/;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;
const DEFAULT_FEISHU_REDIRECT_URI = 'http://localhost:3000/api/auth/feishu/callback';

export type RequestOriginSource = 'origin' | 'x-forwarded-host' | 'host' | 'referer' | 'none';

export type OriginRejectionReason =
  | 'invalid_forwarded_proto'
  | 'scheme_downgrade_rejected'
  | 'invalid_origin_header'
  | 'origin_proto_mismatch'
  | 'origin_not_allowed'
  | 'invalid_forwarded_host'
  | 'invalid_host_header'
  | 'forwarded_host_not_allowed';

export type ResolveAllowedRequestOriginResult =
  | {
      readonly ok: true;
      readonly matchedOrigin: string | null;
      readonly source: RequestOriginSource;
      readonly loopbackHostOrigin: string | null;
      readonly proto: 'http' | 'https';
    }
  | {
      readonly ok: false;
      readonly reason: OriginRejectionReason;
    };

export interface ResolveAllowedRequestOriginInput {
  readonly req: IncomingMessage;
  readonly allowedOrigins: readonly string[];
  readonly cookieSecure: boolean;
}

export type ResolveOAuthRedirectUriResult =
  | {
      readonly ok: true;
      readonly redirectUri: string;
      readonly matchedOrigin: string | null;
      readonly source: Exclude<RequestOriginSource, 'none'> | 'fallback';
      readonly fallbackReason?: string;
    }
  | {
      readonly ok: false;
      readonly statusCode: 403;
      readonly code: 'INVALID_CSRF_ORIGIN';
      readonly reason: string;
    };

export interface ResolveOAuthRedirectUriInput {
  readonly req: IncomingMessage;
  readonly providerId: AuthProviderId;
  readonly allowedOrigins: readonly string[];
  readonly cookieSecure: boolean;
  readonly configuredRedirectUri?: string;
  /** @deprecated Prefer `configuredRedirectUri`. */
  readonly configuredFeishuRedirectUri?: string;
}

export type ResolveDeviceVerificationBaseUrlResult =
  | {
      readonly ok: true;
      readonly baseUrl: string;
      readonly source: Exclude<RequestOriginSource, 'none'> | 'configured' | 'fallback';
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface ResolveDeviceVerificationBaseUrlInput {
  readonly req: IncomingMessage;
  readonly allowedOrigins: readonly string[];
  readonly cookieSecure: boolean;
  readonly configuredBaseUrl?: string;
}

type StrictHeaderReadResult =
  | { readonly present: false }
  | { readonly present: true; readonly valid: false }
  | { readonly present: true; readonly valid: true; readonly value: string };

export function normalizeHttpOrigin(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0) {
    return null;
  }
  if (DISALLOWED_ORIGIN_CHARS_PATTERN.test(raw)) {
    return null;
  }
  if (!/^https?:\/\//i.test(raw)) {
    return null;
  }

  const withoutScheme = raw.replace(/^https?:\/\//i, '');
  const authority = withoutScheme.endsWith('/') ? withoutScheme.slice(0, -1) : withoutScheme;
  if (authority.length === 0 || authority.includes('/')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.hostname.length === 0 || parsed.origin === 'null') {
    return null;
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return null;
  }

  return parsed.origin;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function readStrictSingleHeader(
  req: IncomingMessage,
  headerName: string,
): StrictHeaderReadResult {
  const rawValue = req.headers[headerName.toLowerCase()];
  if (rawValue === undefined) {
    return { present: false };
  }

  let singleRaw: string;
  if (Array.isArray(rawValue)) {
    if (rawValue.length === 0) {
      return { present: false };
    }
    if (rawValue.length > 1) {
      return { present: true, valid: false };
    }
    singleRaw = rawValue[0] ?? '';
  } else if (typeof rawValue === 'string') {
    singleRaw = rawValue;
  } else {
    return { present: true, valid: false };
  }

  if (CONTROL_CHARS_PATTERN.test(singleRaw)) {
    return { present: true, valid: false };
  }
  const trimmed = singleRaw.trim();
  if (trimmed.length === 0 || trimmed.includes(',')) {
    return { present: true, valid: false };
  }

  return { present: true, valid: true, value: trimmed };
}

function readSingleRefererHeader(req: IncomingMessage): StrictHeaderReadResult {
  const rawValue = req.headers.referer;
  if (rawValue === undefined) {
    return { present: false };
  }

  let singleRaw: string;
  if (Array.isArray(rawValue)) {
    if (rawValue.length === 0) {
      return { present: false };
    }
    if (rawValue.length > 1) {
      return { present: true, valid: false };
    }
    singleRaw = rawValue[0] ?? '';
  } else if (typeof rawValue === 'string') {
    singleRaw = rawValue;
  } else {
    return { present: true, valid: false };
  }

  if (CONTROL_CHARS_PATTERN.test(singleRaw)) {
    return { present: true, valid: false };
  }
  const trimmed = singleRaw.trim();
  if (trimmed.length === 0) {
    return { present: true, valid: false };
  }

  return { present: true, valid: true, value: trimmed };
}

export function parseAuthorityHostToOrigin(
  rawHost: string,
  proto: 'http' | 'https',
): { readonly origin: string; readonly hostname: string } | null {
  if (typeof rawHost !== 'string' || rawHost.length === 0) {
    return null;
  }
  if (DISALLOWED_HOST_CHARS_PATTERN.test(rawHost)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(`${proto}://${rawHost}`);
  } catch {
    return null;
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.hostname.length === 0 || parsed.origin === 'null') {
    return null;
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return null;
  }

  const lowerRawHost = rawHost.toLowerCase();
  const defaultPort = proto === 'https' ? '443' : '80';
  const matchesHost =
    lowerRawHost === parsed.host ||
    (parsed.port === '' && lowerRawHost === `${parsed.hostname}:${defaultPort}`);

  if (!matchesHost) {
    return null;
  }

  return {
    origin: parsed.origin,
    hostname: parsed.hostname,
  };
}

export function resolveAllowedRequestOrigin(
  input: ResolveAllowedRequestOriginInput,
): ResolveAllowedRequestOriginResult {
  const { req, allowedOrigins, cookieSecure } = input;

  const allowedSet = new Set<string>();
  for (const entry of allowedOrigins) {
    const normalized = normalizeHttpOrigin(entry);
    if (!normalized) {
      continue;
    }
    if (cookieSecure && !normalized.startsWith('https://')) {
      continue;
    }
    allowedSet.add(normalized);
  }

  let proto: 'http' | 'https' = cookieSecure ? 'https' : 'http';
  let forwardedProtoExplicit = false;
  const xfProtoHeader = readStrictSingleHeader(req, 'x-forwarded-proto');
  if (xfProtoHeader.present) {
    if (!xfProtoHeader.valid) {
      return { ok: false, reason: 'invalid_forwarded_proto' };
    }
    const lowerProto = xfProtoHeader.value.toLowerCase();
    if (lowerProto !== 'http' && lowerProto !== 'https') {
      return { ok: false, reason: 'invalid_forwarded_proto' };
    }
    proto = lowerProto;
    forwardedProtoExplicit = true;
    if (cookieSecure && proto !== 'https') {
      return { ok: false, reason: 'scheme_downgrade_rejected' };
    }
  }

  const originHeader = readStrictSingleHeader(req, 'origin');
  if (originHeader.present) {
    if (!originHeader.valid) {
      return { ok: false, reason: 'invalid_origin_header' };
    }
    const normalizedOrigin = normalizeHttpOrigin(originHeader.value);
    if (!normalizedOrigin) {
      return { ok: false, reason: 'invalid_origin_header' };
    }
    if (cookieSecure && !normalizedOrigin.startsWith('https://')) {
      return { ok: false, reason: 'scheme_downgrade_rejected' };
    }
    if (forwardedProtoExplicit && !normalizedOrigin.startsWith(`${proto}://`)) {
      return { ok: false, reason: 'origin_proto_mismatch' };
    }
    if (allowedSet.has(normalizedOrigin)) {
      return {
        ok: true,
        matchedOrigin: normalizedOrigin,
        source: 'origin',
        loopbackHostOrigin: null,
        proto,
      };
    }
    return { ok: false, reason: 'origin_not_allowed' };
  }

  const hostHeader = readStrictSingleHeader(req, 'host');

  const xfHostHeader = readStrictSingleHeader(req, 'x-forwarded-host');
  if (xfHostHeader.present) {
    if (!xfHostHeader.valid) {
      return { ok: false, reason: 'invalid_forwarded_host' };
    }
    const xfParsed = parseAuthorityHostToOrigin(xfHostHeader.value, proto);
    if (!xfParsed) {
      return { ok: false, reason: 'invalid_forwarded_host' };
    }

    if (hostHeader.present) {
      if (!hostHeader.valid || !parseAuthorityHostToOrigin(hostHeader.value, proto)) {
        return { ok: false, reason: 'invalid_host_header' };
      }
    }

    if (allowedSet.has(xfParsed.origin)) {
      return {
        ok: true,
        matchedOrigin: xfParsed.origin,
        source: 'x-forwarded-host',
        loopbackHostOrigin: isLoopbackHostname(xfParsed.hostname) ? xfParsed.origin : null,
        proto,
      };
    }
    return { ok: false, reason: 'forwarded_host_not_allowed' };
  }

  let loopbackHostOrigin: string | null = null;
  if (hostHeader.present) {
    if (!hostHeader.valid) {
      return { ok: false, reason: 'invalid_host_header' };
    }
    const hostParsed = parseAuthorityHostToOrigin(hostHeader.value, proto);
    if (!hostParsed) {
      return { ok: false, reason: 'invalid_host_header' };
    }
    loopbackHostOrigin = isLoopbackHostname(hostParsed.hostname) ? hostParsed.origin : null;
    if (allowedSet.has(hostParsed.origin)) {
      return {
        ok: true,
        matchedOrigin: hostParsed.origin,
        source: 'host',
        loopbackHostOrigin,
        proto,
      };
    }
  }

  const refererHeader = readSingleRefererHeader(req);
  if (refererHeader.present && refererHeader.valid) {
    try {
      const parsedReferer = new URL(refererHeader.value);
      const isHttp = parsedReferer.protocol === 'http:' || parsedReferer.protocol === 'https:';
      const hasCreds = parsedReferer.username !== '' || parsedReferer.password !== '';
      const validScheme = !(cookieSecure && parsedReferer.protocol !== 'https:');
      const matchesForwardedProto =
        !forwardedProtoExplicit || parsedReferer.protocol === `${proto}:`;
      if (
        isHttp &&
        !hasCreds &&
        parsedReferer.origin !== 'null' &&
        validScheme &&
        matchesForwardedProto &&
        allowedSet.has(parsedReferer.origin)
      ) {
        return {
          ok: true,
          matchedOrigin: parsedReferer.origin,
          source: 'referer',
          loopbackHostOrigin,
          proto,
        };
      }
    } catch {
    }
  }

  return {
    ok: true,
    matchedOrigin: null,
    source: 'none',
    loopbackHostOrigin,
    proto,
  };
}

function buildValidatedCallbackUri(origin: string, providerId: AuthProviderId): string | null {
  const expectedPath = `/api/auth/${encodeURIComponent(providerId)}/callback`;
  try {
    const parsed = new URL(`${origin}${expectedPath}`);
    if (
      parsed.origin !== origin ||
      parsed.pathname !== expectedPath ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseHttpRedirectUri(raw: string): string | null {
  if (typeof raw !== 'string' || CONTROL_CHARS_PATTERN.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    if (parsed.hostname.length === 0 || parsed.origin === 'null') {
      return null;
    }
    if (parsed.search !== '' || parsed.hash !== '') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function resolveOAuthRedirectUri(
  input: ResolveOAuthRedirectUriInput,
): ResolveOAuthRedirectUriResult {
  const {
    req,
    providerId,
    allowedOrigins,
    cookieSecure,
    configuredRedirectUri,
    configuredFeishuRedirectUri,
  } = input;
  const resolved = resolveAllowedRequestOrigin({ req, allowedOrigins, cookieSecure });
  const parsedConfiguredUri =
    (configuredRedirectUri ? parseHttpRedirectUri(configuredRedirectUri) : null) ??
    (providerId === 'feishu' && configuredFeishuRedirectUri
      ? parseHttpRedirectUri(configuredFeishuRedirectUri)
      : null);

  if (providerId === 'feishu') {
    const fallbackFeishuUri = parsedConfiguredUri ?? DEFAULT_FEISHU_REDIRECT_URI;
    if (resolved.ok && resolved.matchedOrigin && resolved.source !== 'none') {
      const callbackUri = buildValidatedCallbackUri(resolved.matchedOrigin, 'feishu');
      if (callbackUri) {
        return {
          ok: true,
          redirectUri: callbackUri,
          matchedOrigin: resolved.matchedOrigin,
          source: resolved.source,
        };
      }
    }
    return {
      ok: true,
      redirectUri: fallbackFeishuUri,
      matchedOrigin: null,
      source: 'fallback',
      fallbackReason: resolved.ok ? 'origin_not_allowlisted' : resolved.reason,
    };
  }

  if (resolved.ok && resolved.matchedOrigin && resolved.source !== 'none') {
    const callbackUri = buildValidatedCallbackUri(resolved.matchedOrigin, providerId);
    if (callbackUri) {
      return {
        ok: true,
        redirectUri: callbackUri,
        matchedOrigin: resolved.matchedOrigin,
        source: resolved.source,
      };
    }
  }

  if (providerId !== 'mock' && parsedConfiguredUri) {
    return {
      ok: true,
      redirectUri: parsedConfiguredUri,
      matchedOrigin: null,
      source: 'fallback',
      fallbackReason: resolved.ok ? 'origin_not_allowlisted' : resolved.reason,
    };
  }

  if (resolved.ok && resolved.loopbackHostOrigin) {
    const callbackUri = buildValidatedCallbackUri(resolved.loopbackHostOrigin, providerId);
    if (callbackUri) {
      return {
        ok: true,
        redirectUri: callbackUri,
        matchedOrigin: null,
        source: 'fallback',
      };
    }
  }

  return {
    ok: false,
    statusCode: 403,
    code: 'INVALID_CSRF_ORIGIN',
    reason: resolved.ok ? 'origin_not_allowlisted' : resolved.reason,
  };
}

export function resolveDeviceVerificationBaseUrl(
  input: ResolveDeviceVerificationBaseUrlInput,
): ResolveDeviceVerificationBaseUrlResult {
  const trimmedConfigured = input.configuredBaseUrl?.trim();
  if (trimmedConfigured) {
    return {
      ok: true,
      baseUrl: trimmedConfigured,
      source: 'configured',
    };
  }

  const resolved = resolveAllowedRequestOrigin({
    req: input.req,
    allowedOrigins: input.allowedOrigins,
    cookieSecure: input.cookieSecure,
  });

  if (resolved.ok && resolved.matchedOrigin && resolved.source !== 'none') {
    return {
      ok: true,
      baseUrl: resolved.matchedOrigin,
      source: resolved.source,
    };
  }

  if (resolved.ok && resolved.loopbackHostOrigin) {
    return {
      ok: true,
      baseUrl: resolved.loopbackHostOrigin,
      source: 'fallback',
    };
  }

  return {
    ok: false,
    reason: resolved.ok ? 'origin_not_allowlisted' : resolved.reason,
  };
}
