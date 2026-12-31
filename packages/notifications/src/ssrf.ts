import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { sanitizeNotificationUrl } from './redaction.ts';
import type { ResolveHostnameFn } from './types.ts';

export const DEFAULT_NOTIFICATION_TIMEOUT_MS = 10_000;
export const MIN_NOTIFICATION_TIMEOUT_MS = 50;
export const MAX_NOTIFICATION_TIMEOUT_MS = 120_000;
export const MAX_NOTIFICATION_RESPONSE_BODY_BYTES = 64 * 1024;
export const MAX_ERROR_BODY_PREVIEW_CHARS = 240;

export function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function stripControlCharsForLog(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) {
      out += raw[i]!;
    }
  }
  return out;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'host.docker.internal',
  'gateway.docker.internal',
  'kubernetes.default',
  'kubernetes.default.svc',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
  '.svc',
  '.cluster.local',
] as const;

const FORBIDDEN_CUSTOM_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  '__proto__',
  'constructor',
  'prototype',
]);

const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function createNormalizedAbortError(signal?: AbortSignal, fallbackMessage?: string): Error {
  const reason = signal?.reason;
  const message =
    reason instanceof Error && reason.message
      ? reason.message
      : typeof reason === 'string' && reason.trim()
        ? reason
        : (fallbackMessage ?? 'Notification request aborted');
  const err = new Error(message, reason !== undefined ? { cause: reason } : undefined);
  err.name = 'AbortError';
  return err;
}

export function normalizeNotificationTimeoutMs(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_NOTIFICATION_TIMEOUT_MS;
  }
  return Math.min(
    MAX_NOTIFICATION_TIMEOUT_MS,
    Math.max(MIN_NOTIFICATION_TIMEOUT_MS, Math.floor(raw)),
  );
}

function normalizeIpLiteral(rawIp: string): string {
  return rawIp.trim().replace(/^\[/, '').replace(/\]$/, '').split('%', 1)[0]!;
}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      return null;
    }
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateOrReservedIpv4Octets(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified / current network
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
  return false;
}

function expandIpv6ToGroups(rawIp: string): readonly number[] | null {
  const withoutZone = rawIp.split('%', 1)[0]!.toLowerCase();
  let normalized = withoutZone;

  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4 = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!ipv4) {
      return null;
    }
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = normalized.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const left = doubleColonParts[0]
    ? doubleColonParts[0].split(':').filter((s) => s.length > 0)
    : [];
  const right =
    doubleColonParts.length === 2 && doubleColonParts[1]
      ? doubleColonParts[1].split(':').filter((s) => s.length > 0)
      : [];

  if (doubleColonParts.length === 1 && left.length !== 8) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 0) {
    return null;
  }

  const fullStrGroups =
    doubleColonParts.length === 2
      ? [...left, ...Array.from({ length: missing }, () => '0'), ...right]
      : left;
  if (fullStrGroups.length !== 8) {
    return null;
  }

  const groups: number[] = [];
  for (const g of fullStrGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) {
      return null;
    }
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

/**
 * Fail-closed IP classification predicate: returns true for private, loopback,
 * link-local, metadata, multicast, reserved, or unparseable/non-IP inputs.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const withoutZone = normalizeIpLiteral(rawIp);
  const family = isIP(withoutZone);
  if (family === 4) {
    const octets = parseIpv4Octets(withoutZone);
    return octets ? isPrivateOrReservedIpv4Octets(octets) : true;
  }
  if (family === 6) {
    const groups = expandIpv6ToGroups(withoutZone);
    if (!groups) {
      return true;
    }
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as readonly [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const embeddedLowIpv4 = (): readonly [number, number, number, number] => [
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ];
    const allZeroPrefix5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
    // :: (unspecified) and ::1 (loopback)
    if (allZeroPrefix5 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
      return true;
    }
    // ::ffff:0:0/96 IPv4-mapped IPv6
    if (allZeroPrefix5 && g5 === 0xffff) {
      return isPrivateOrReservedIpv4Octets(embeddedLowIpv4());
    }
    // ::ffff:0:0:0/96 RFC 2765 SIIT IPv4-translated
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
      return isPrivateOrReservedIpv4Octets(embeddedLowIpv4());
    }
    // ::/96 deprecated IPv4-compatible IPv6
    if (allZeroPrefix5 && g5 === 0 && (g6 !== 0 || g7 !== 0)) {
      return isPrivateOrReservedIpv4Octets(embeddedLowIpv4());
    }
    // 64:ff9b::/96 NAT64 well-known prefix
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateOrReservedIpv4Octets(embeddedLowIpv4());
    }
    // 64:ff9b:1::/48 RFC 8215 Local-Use NAT64
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
      return true;
    }
    // 100::/64 discard-only
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
      return true;
    }
    // 2001:0000::/32 Teredo
    if (g0 === 0x2001 && g1 === 0x0000) {
      return true;
    }
    // 2001:2::/48 benchmarking
    if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) {
      return true;
    }
    // 2001:db8::/32 documentation
    if (g0 === 0x2001 && g1 === 0x0db8) {
      return true;
    }
    // 2001:10::/28 ORCHID and 2001:20::/28 ORCHIDv2
    if (g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) {
      return true;
    }
    // 2002::/16 6to4
    if (g0 === 0x2002) {
      return true;
    }
    // fc00::/7 unique local addresses
    if ((g0 & 0xfe00) === 0xfc00) {
      return true;
    }
    // fe80::/10 link-local addresses
    if ((g0 & 0xffc0) === 0xfe80) {
      return true;
    }
    // fec0::/10 deprecated site-local
    if ((g0 & 0xffc0) === 0xfec0) {
      return true;
    }
    // ff00::/8 multicast
    if ((g0 & 0xff00) === 0xff00) {
      return true;
    }
    return false;
  }
  // Fail closed for non-IP input.
  return true;
}

export function isBlockedNotificationHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().replace(/\.+$/, '').toLowerCase();
  if (!host || hasControlChars(host)) {
    return true;
  }
  const bare = host.replace(/^\[/, '').replace(/\]$/, '');
  if (BLOCKED_HOSTNAMES.has(bare)) {
    return true;
  }
  for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
    if (bare.endsWith(suffix)) {
      return true;
    }
  }
  if (isIP(bare.split('%', 1)[0]!) !== 0) {
    return isPrivateOrReservedIp(bare);
  }
  return false;
}

export type ValidateNotificationUrlResult =
  | { readonly ok: true; readonly url: URL; readonly sanitized: string }
  | { readonly ok: false; readonly reason: string };

export function validateNotificationUrl(
  rawUrl: string,
  options?: {
    readonly allowPrivateNetworkUrls?: boolean;
    readonly requireHttps?: boolean;
    readonly disallowQueryOrHash?: boolean;
  },
): ValidateNotificationUrlResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: 'Notification URL must be a non-empty string' };
  }
  if (hasControlChars(trimmed)) {
    return { ok: false, reason: 'Notification URL contains invalid control characters' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Notification URL is not a valid URL' };
  }
  if (options?.requireHttps === true) {
    if (parsed.protocol !== 'https:') {
      return {
        ok: false,
        reason: `Notification URL must use https: scheme (got "${stripControlCharsForLog(parsed.protocol)}")`,
      };
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      ok: false,
      reason: `Unsupported notification URL scheme "${stripControlCharsForLog(parsed.protocol)}" (expected http: or https:)`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: 'Notification URL must not contain embedded user credentials',
    };
  }
  if (options?.disallowQueryOrHash === true && (parsed.search || parsed.hash)) {
    return {
      ok: false,
      reason: 'Base URL must not contain query parameters or fragments',
    };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: 'Notification URL must include a hostname' };
  }
  if (options?.allowPrivateNetworkUrls !== true && isBlockedNotificationHostname(parsed.hostname)) {
    return {
      ok: false,
      reason: `SSRF guard blocked private, loopback, link-local, or metadata host "${stripControlCharsForLog(parsed.hostname)}"`,
    };
  }
  return {
    ok: true,
    url: parsed,
    sanitized: sanitizeNotificationUrl(parsed.toString()),
  };
}

async function defaultResolveHostname(hostname: string): Promise<readonly string[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

export type AssertResolvedHostSafeResult =
  | { readonly ok: true; readonly addresses: readonly string[] }
  | { readonly ok: false; readonly reason: string };

export async function assertResolvedHostSafe(
  hostname: string,
  options?: {
    readonly allowPrivateNetworkUrls?: boolean;
    readonly resolveHostname?: ResolveHostnameFn;
  },
): Promise<AssertResolvedHostSafeResult> {
  const safeHostLabel = stripControlCharsForLog(hostname.trim());
  const bare = hostname.trim().replace(/^\[/, '').replace(/\]$/, '');
  const bareWithoutZone = bare.split('%', 1)[0]!;
  if (options?.allowPrivateNetworkUrls === true) {
    return { ok: true, addresses: isIP(bareWithoutZone) !== 0 ? [bareWithoutZone] : [] };
  }
  if (isBlockedNotificationHostname(hostname)) {
    return {
      ok: false,
      reason: `SSRF guard blocked host "${safeHostLabel}"`,
    };
  }
  if (isIP(bareWithoutZone) !== 0) {
    return isPrivateOrReservedIp(bareWithoutZone)
      ? { ok: false, reason: `SSRF guard blocked private or reserved IP "${safeHostLabel}"` }
      : { ok: true, addresses: [bareWithoutZone] };
  }
  const resolver = options?.resolveHostname ?? defaultResolveHostname;
  let addresses: readonly string[];
  try {
    addresses = await resolver(bare);
  } catch (err) {
    return {
      ok: false,
      reason: `DNS resolution failed for "${safeHostLabel}": ${stripControlCharsForLog(err instanceof Error ? err.message : String(err))}`,
    };
  }
  if (addresses.length === 0) {
    return {
      ok: false,
      reason: `DNS resolution returned no addresses for "${safeHostLabel}"`,
    };
  }
  const normalizedAddresses: string[] = [];
  for (const addr of addresses) {
    const cleanAddr = normalizeIpLiteral(addr);
    if (isIP(cleanAddr) === 0 || isPrivateOrReservedIp(cleanAddr)) {
      return {
        ok: false,
        reason: `SSRF guard blocked "${safeHostLabel}" because it resolved to private/reserved or invalid IP`,
      };
    }
    normalizedAddresses.push(cleanAddr);
  }
  return { ok: true, addresses: normalizedAddresses };
}

export function sanitizeNotificationHeaders(
  headers?: Readonly<Record<string, string>>,
  reservedLowerNames?: ReadonlySet<string>,
):
  | { readonly ok: true; readonly headers: Record<string, string> }
  | { readonly ok: false; readonly reason: string } {
  const cleaned: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!headers) {
    return { ok: true, headers: {} };
  }
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.trim();
    const safeName = stripControlCharsForLog(rawName);
    if (!name || hasControlChars(rawName) || !VALID_HEADER_NAME_RE.test(name)) {
      return { ok: false, reason: `Invalid custom header name "${safeName}"` };
    }
    const lower = name.toLowerCase();
    if (FORBIDDEN_CUSTOM_HEADER_NAMES.has(lower) || reservedLowerNames?.has(lower)) {
      return { ok: false, reason: `Forbidden custom header "${stripControlCharsForLog(name)}"` };
    }
    if (typeof rawValue !== 'string' || hasControlChars(rawValue)) {
      return { ok: false, reason: `Invalid header value for "${stripControlCharsForLog(name)}"` };
    }
    if (Object.hasOwn(cleaned, lower)) {
      return {
        ok: false,
        reason: `Duplicate case-insensitive custom header "${stripControlCharsForLog(name)}"`,
      };
    }
    cleaned[lower] = rawValue;
  }
  return { ok: true, headers: { ...cleaned } };
}

export function validateProtocolHeaderName(raw: string, fallback: string, label: string): string {
  const name = raw.trim().toLowerCase() || fallback;
  if (
    hasControlChars(raw) ||
    !VALID_HEADER_NAME_RE.test(name) ||
    FORBIDDEN_CUSTOM_HEADER_NAMES.has(name)
  ) {
    throw new Error(`Invalid ${label} header name: "${stripControlCharsForLog(raw)}"`);
  }
  return name;
}

export interface BoundedHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly bodyText: string;
  readonly retryAfterMs?: number;
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    return Math.max(0, targetMs - nowMs);
  }
  return undefined;
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    const buf = Buffer.from(text, 'utf8');
    return buf.byteLength > maxBytes ? buf.subarray(0, maxBytes).toString('utf8') : text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value && value.byteLength > 0) {
        const remaining = maxBytes - total;
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          break;
        }
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function validateAndResolvePinnedEntries(
  url: URL,
  pinnedAddresses: readonly string[] | undefined,
  allowPrivateNetworkUrls: boolean,
): readonly { readonly address: string; readonly family: 4 | 6 }[] {
  const bareHostname = normalizeIpLiteral(url.hostname);
  if (!allowPrivateNetworkUrls && isBlockedNotificationHostname(bareHostname)) {
    throw new Error(
      `SSRF guard blocked private, loopback, link-local, or metadata host "${stripControlCharsForLog(bareHostname)}"`,
    );
  }
  const hostFamily = isIP(bareHostname);

  const normalizedPinned: Array<{ readonly address: string; readonly family: 4 | 6 }> = [];
  for (const rawAddr of pinnedAddresses ?? []) {
    const clean = normalizeIpLiteral(rawAddr);
    const family = isIP(clean);
    if (family !== 4 && family !== 6) {
      throw new Error('SSRF guard rejected invalid pinned IP address');
    }
    if (!allowPrivateNetworkUrls && isPrivateOrReservedIp(clean)) {
      throw new Error('SSRF guard rejected private or reserved pinned IP address');
    }
    normalizedPinned.push({ address: clean, family });
  }

  if (normalizedPinned.length > 0) {
    return normalizedPinned;
  }

  if (hostFamily === 4 || hostFamily === 6) {
    if (!allowPrivateNetworkUrls && isPrivateOrReservedIp(bareHostname)) {
      throw new Error(
        `SSRF guard blocked private or reserved IP "${stripControlCharsForLog(bareHostname)}"`,
      );
    }
    return [{ address: bareHostname, family: hostFamily }];
  }

  if (!allowPrivateNetworkUrls) {
    throw new Error(
      `SSRF guard requires validated pinnedAddresses for non-literal host "${stripControlCharsForLog(bareHostname)}"`,
    );
  }

  return [];
}

async function requestPinnedSocket(input: {
  readonly method: 'GET' | 'POST';
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
  readonly pinnedAddresses?: readonly string[];
  readonly allowPrivateNetworkUrls?: boolean;
  readonly signal?: AbortSignal;
  readonly nowMs?: () => number;
}): Promise<BoundedHttpResponse> {
  if (input.signal?.aborted) {
    throw createNormalizedAbortError(input.signal);
  }

  if (input.url.protocol !== 'https:' && input.url.protocol !== 'http:') {
    throw new Error(
      `Unsupported notification URL scheme "${stripControlCharsForLog(input.url.protocol)}"`,
    );
  }

  const allowPrivate = input.allowPrivateNetworkUrls === true;
  const bareHostname = normalizeIpLiteral(input.url.hostname);
  if (!allowPrivate && isBlockedNotificationHostname(bareHostname)) {
    throw new Error(
      `SSRF guard blocked private, loopback, link-local, or metadata host "${stripControlCharsForLog(bareHostname)}"`,
    );
  }

  const headerCheck = sanitizeNotificationHeaders(input.headers);
  if (!headerCheck.ok) {
    throw new Error(headerCheck.reason);
  }

  const validPinned = validateAndResolvePinnedEntries(
    input.url,
    input.pinnedAddresses,
    allowPrivate,
  );
  const firstPinned = validPinned[0];

  const effectiveTimeoutMs = normalizeNotificationTimeoutMs(input.timeoutMs);
  const bodyBuf = input.body !== undefined ? Buffer.from(input.body, 'utf8') : undefined;
  const isHttps = input.url.protocol === 'https:';
  const requestFn = isHttps ? httpsRequest : httpRequest;

  return new Promise<BoundedHttpResponse>((resolve, reject) => {
    let settled = false;
    const onExternalAbort = () => {
      const abortErr = createNormalizedAbortError(input.signal);
      req.destroy(abortErr);
      finish(abortErr);
    };

    const finish = (err: Error | null, result?: BoundedHttpResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onExternalAbort);
      if (err) {
        reject(err);
      } else {
        resolve(result!);
      }
    };

    const reqHeaders: Record<string, string> = {
      ...headerCheck.headers,
      host: input.url.host,
    };
    if (bodyBuf !== undefined) {
      reqHeaders['content-length'] = String(bodyBuf.byteLength);
    }

    const req = requestFn(
      {
        // Never reuse global keep-alive sockets across requests so pinned DNS lookup is guaranteed.
        agent: false,
        protocol: input.url.protocol,
        hostname: bareHostname,
        port: input.url.port ? Number.parseInt(input.url.port, 10) : isHttps ? 443 : 80,
        path: `${input.url.pathname}${input.url.search}`,
        method: input.method,
        headers: reqHeaders,
        // RFC 6066 forbids IP literals in TLS SNI servername.
        ...(isHttps && isIP(bareHostname) === 0 ? { servername: bareHostname } : {}),
        ...(firstPinned
          ? {
              lookup: (
                _hostname: string,
                opts: unknown,
                cb: (
                  err: NodeJS.ErrnoException | null,
                  address: string | Array<{ address: string; family: number }>,
                  family?: number,
                ) => void,
              ) => {
                if (opts && typeof opts === 'object' && (opts as { all?: boolean }).all) {
                  cb(
                    null,
                    validPinned.map((entry) => ({
                      address: entry.address,
                      family: entry.family,
                    })),
                  );
                } else {
                  cb(null, firstPinned.address, firstPinned.family);
                }
              },
            }
          : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          req.destroy();
          finish(new Error(`Redirect response (HTTP ${status}) blocked by SSRF guard`));
          return;
        }
        const retryAfterRaw = res.headers['retry-after'];
        const retryAfterHeader = Array.isArray(retryAfterRaw) ? retryAfterRaw[0] : retryAfterRaw;
        const retryAfterMs = parseRetryAfterMs(retryAfterHeader, input.nowMs?.() ?? Date.now());

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let truncated = false;
        res.on('data', (chunk: Buffer | string) => {
          if (truncated) return;
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
          const remaining = MAX_NOTIFICATION_RESPONSE_BODY_BYTES - totalBytes;
          if (remaining <= 0) {
            truncated = true;
            res.destroy();
            finish(null, {
              ok: status >= 200 && status < 300,
              status,
              bodyText: Buffer.concat(chunks).toString('utf8'),
              ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            });
            return;
          }
          if (buf.byteLength > remaining) {
            chunks.push(buf.subarray(0, remaining));
            totalBytes += remaining;
            truncated = true;
            res.destroy();
            finish(null, {
              ok: status >= 200 && status < 300,
              status,
              bodyText: Buffer.concat(chunks).toString('utf8'),
              ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            });
            return;
          }
          chunks.push(buf);
          totalBytes += buf.byteLength;
        });
        res.on('end', () => {
          finish(null, {
            ok: status >= 200 && status < 300,
            status,
            bodyText: Buffer.concat(chunks).toString('utf8'),
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          });
        });
        res.on('error', (err) => {
          if (!truncated) {
            finish(err instanceof Error ? err : new Error(String(err)));
          }
        });
      },
    );

    const timer = setTimeout(() => {
      const timeoutErr = new Error(`Notification request timed out after ${effectiveTimeoutMs}ms`);
      timeoutErr.name = 'TimeoutError';
      req.destroy(timeoutErr);
      finish(timeoutErr);
    }, effectiveTimeoutMs);
    timer.unref?.();

    input.signal?.addEventListener('abort', onExternalAbort, { once: true });

    req.on('error', (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });
    if (bodyBuf !== undefined) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

/**
 * Execute a bounded HTTP/HTTPS request with mandatory SSRF DNS pinning on the
 * default Node socket transport (`agent: false` + pinned `lookup`).
 *
 * Note: when a custom `fetchImpl` hook is injected (primarily for deterministic
 * unit tests or edge runtimes with a pinned dispatcher), the caller is
 * responsible for socket-level DNS pinning inside `fetchImpl`; URL/scheme,
 * header sanitization, redirect blocking, response size caps, and timeouts are
 * still enforced here.
 */
export async function requestHttpBounded(input: {
  readonly method: 'GET' | 'POST';
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
  readonly fetchImpl?: typeof fetch;
  readonly pinnedAddresses?: readonly string[];
  readonly allowPrivateNetworkUrls?: boolean;
  readonly signal?: AbortSignal;
  readonly nowMs?: () => number;
}): Promise<BoundedHttpResponse> {
  if (input.signal?.aborted) {
    throw createNormalizedAbortError(input.signal);
  }
  if (input.url.protocol !== 'https:' && input.url.protocol !== 'http:') {
    throw new Error(
      `Unsupported notification URL scheme "${stripControlCharsForLog(input.url.protocol)}"`,
    );
  }
  const allowPrivate = input.allowPrivateNetworkUrls === true;
  const headerCheck = sanitizeNotificationHeaders(input.headers);
  if (!headerCheck.ok) {
    throw new Error(headerCheck.reason);
  }

  const effectiveTimeoutMs = normalizeNotificationTimeoutMs(input.timeoutMs);
  if (!input.fetchImpl) {
    return requestPinnedSocket({
      method: input.method,
      url: input.url,
      headers: headerCheck.headers,
      timeoutMs: effectiveTimeoutMs,
      allowPrivateNetworkUrls: allowPrivate,
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.pinnedAddresses ? { pinnedAddresses: input.pinnedAddresses } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.nowMs ? { nowMs: input.nowMs } : {}),
    });
  }

  // Still enforce SSRF host/pin validation before invoking custom fetchImpl.
  validateAndResolvePinnedEntries(input.url, input.pinnedAddresses, allowPrivate);

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;

  try {
    return await new Promise<BoundedHttpResponse>((resolve, reject) => {
      let settled = false;
      const settle = (err: Error | null, res?: BoundedHttpResponse) => {
        if (settled) return;
        settled = true;
        if (err) {
          reject(err);
        } else {
          resolve(res!);
        }
      };

      onExternalAbort = () => {
        const abortErr = createNormalizedAbortError(input.signal);
        controller.abort(abortErr);
        settle(abortErr);
      };
      input.signal?.addEventListener('abort', onExternalAbort, { once: true });

      timer = setTimeout(() => {
        const timeoutErr = new Error(
          `Notification request timed out after ${effectiveTimeoutMs}ms`,
        );
        timeoutErr.name = 'TimeoutError';
        controller.abort(timeoutErr);
        settle(timeoutErr);
      }, effectiveTimeoutMs);
      timer.unref?.();

      void (async () => {
        try {
          const response = await input.fetchImpl!(input.url.toString(), {
            method: input.method,
            headers: headerCheck.headers,
            ...(input.body !== undefined ? { body: input.body } : {}),
            redirect: 'manual',
            signal: controller.signal,
          });
          if (response.status >= 300 && response.status < 400) {
            void response.body?.cancel().catch(() => {});
            settle(new Error(`Redirect response (HTTP ${response.status}) blocked by SSRF guard`));
            return;
          }
          const bodyText = await readBoundedResponseText(
            response,
            MAX_NOTIFICATION_RESPONSE_BODY_BYTES,
          );
          const retryAfterMs = parseRetryAfterMs(
            response.headers?.get?.('retry-after'),
            input.nowMs?.() ?? Date.now(),
          );
          settle(null, {
            ok: response.ok,
            status: response.status,
            bodyText,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          });
        } catch (err) {
          if (input.signal?.aborted) {
            settle(createNormalizedAbortError(input.signal));
          } else {
            settle(err instanceof Error ? err : new Error(String(err)));
          }
        }
      })();
    });
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onExternalAbort) {
      input.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
