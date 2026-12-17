import type { IncomingMessage } from 'node:http';
import { normalizeHttpOrigin, parseAuthorityHostToOrigin } from '../auth/request-origin.ts';

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
// Restrict rendered origins to canonical ASCII HTTP(S) authorities to prevent Markdown/header injection.
const SAFE_GUIDE_ORIGIN_RE = /^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[0-9]{1,5})?$/i;
const FALLBACK_ORIGIN_PLACEHOLDER = 'https://<your-bi-origin>';

export interface ResolveAgentGuideOriginInput {
  readonly req: IncomingMessage;
  readonly allowedOrigins?: readonly string[];
  readonly cookieSecure?: boolean;
  readonly configuredBaseUrl?: string;
}

function readSingleHeaderValue(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name.toLowerCase()];
  if (raw === undefined) {
    return null;
  }
  let single: string;
  if (Array.isArray(raw)) {
    if (raw.length !== 1) {
      return null;
    }
    single = raw[0] ?? '';
  } else if (typeof raw === 'string') {
    single = raw;
  } else {
    return null;
  }
  if (CONTROL_CHARS_RE.test(single)) {
    return null;
  }
  const trimmed = single.trim();
  if (trimmed.length === 0 || trimmed.includes(',')) {
    return null;
  }
  return trimmed;
}

function parseSafeOriginFromHost(rawHost: string | null, proto: 'http' | 'https'): string | null {
  if (!rawHost) {
    return null;
  }
  const parsed = parseAuthorityHostToOrigin(rawHost, proto);
  if (!parsed || !SAFE_GUIDE_ORIGIN_RE.test(parsed.origin)) {
    return null;
  }
  return parsed.origin;
}

function normalizeSafeConfiguredOrigin(raw: string | undefined, requireHttps: boolean): string | null {
  if (!raw) {
    return null;
  }
  const normalized = normalizeHttpOrigin(raw.trim());
  if (!normalized || !SAFE_GUIDE_ORIGIN_RE.test(normalized)) {
    return null;
  }
  if (requireHttps && !normalized.startsWith('https://')) {
    return null;
  }
  return normalized;
}

export function resolveAgentGuideOrigin(input: ResolveAgentGuideOriginInput): string {
  const cookieSecure = input.cookieSecure === true;
  const socketEncrypted =
    (input.req.socket as { readonly encrypted?: boolean } | undefined)?.encrypted === true;

  let proto: 'http' | 'https' = cookieSecure || socketEncrypted ? 'https' : 'http';
  const rawXfProto = readSingleHeaderValue(input.req, 'x-forwarded-proto');
  if (rawXfProto !== null) {
    const lowerProto = rawXfProto.toLowerCase();
    if (lowerProto === 'https') {
      proto = 'https';
    } else if (lowerProto === 'http' && !cookieSecure) {
      proto = 'http';
    }
  }

  const xfOrigin = parseSafeOriginFromHost(
    readSingleHeaderValue(input.req, 'x-forwarded-host'),
    proto,
  );
  const hostOrigin = parseSafeOriginFromHost(readSingleHeaderValue(input.req, 'host'), proto);
  const configuredOrigin = normalizeSafeConfiguredOrigin(input.configuredBaseUrl, cookieSecure);

  const hasAllowlist = (input.allowedOrigins?.length ?? 0) > 0;
  const allowedSet = new Set<string>();
  for (const entry of input.allowedOrigins ?? []) {
    const normalized = normalizeSafeConfiguredOrigin(entry, cookieSecure);
    if (normalized) {
      allowedSet.add(normalized);
    }
  }
  if (hasAllowlist && configuredOrigin) {
    allowedSet.add(configuredOrigin);
  }

  if (hasAllowlist) {
    if (xfOrigin && allowedSet.has(xfOrigin)) {
      return xfOrigin;
    }
    if (hostOrigin && allowedSet.has(hostOrigin)) {
      return hostOrigin;
    }
    if (configuredOrigin) {
      return configuredOrigin;
    }
    return allowedSet.values().next().value ?? FALLBACK_ORIGIN_PLACEHOLDER;
  }

  if (xfOrigin) {
    return xfOrigin;
  }
  if (hostOrigin) {
    return hostOrigin;
  }
  if (configuredOrigin) {
    return configuredOrigin;
  }
  return FALLBACK_ORIGIN_PLACEHOLDER;
}
