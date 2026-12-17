import { createHash, createHmac } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type {
  ReportDeliveryAdapter,
  ReportDeliveryContext,
  ReportDeliveryPayload,
  ReportDeliveryResult,
  ReportDeliveryTarget,
  ReportDeliveryValidationResult,
} from '@local-bi/contracts';
import { redactReportSecrets } from './ai-synthesizer.ts';

const DEFAULT_DELIVERY_TIMEOUT_MS = 10_000;
const MIN_DELIVERY_TIMEOUT_MS = 50;
const MAX_DELIVERY_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BODY_BYTES = 64 * 1024;
const MAX_ERROR_BODY_PREVIEW_CHARS = 240;
const DEFAULT_FEISHU_OPEN_API_BASE_URL = 'https://open.feishu.cn';

const TRUSTED_FEISHU_WEBHOOK_HOSTS = new Set([
  'open.feishu.cn',
  'open.larksuite.com',
]);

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
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
];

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
]);

const SENSITIVE_HEADER_NAME_RE = /(?:auth|token|secret|key|cookie|sign|password|credential)/i;
const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function normalizeTimeoutMs(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_DELIVERY_TIMEOUT_MS;
  }
  return Math.min(MAX_DELIVERY_TIMEOUT_MS, Math.max(MIN_DELIVERY_TIMEOUT_MS, Math.floor(raw)));
}

function readEnvValue(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
): string | undefined {
  const raw = env?.[key];
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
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
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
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

  const left = doubleColonParts[0] ? doubleColonParts[0].split(':').filter((s) => s.length > 0) : [];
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

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const trimmed = rawIp.trim().replace(/^\[/, '').replace(/\]$/, '');
  const withoutZone = trimmed.split('%', 1)[0]!;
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
    // 2002::/16 6to4 (deprecated RFC 7526; can embed arbitrary IPv4)
    if (g0 === 0x2002) {
      return true;
    }
    // fc00::/7 unique local addresses (fc00..fdff)
    if ((g0 & 0xfe00) === 0xfc00) {
      return true;
    }
    // fe80::/10 link-local addresses (fe80..febf)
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
  return false;
}

export function isBlockedDeliveryHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().replace(/\.$/, '').toLowerCase();
  if (!host) {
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

const CAPABILITY_PATH_PREFIXES = [
  '/hook/',
  '/webhooks/',
  '/api/webhooks/',
  '/services/',
  '/incoming/',
] as const;

export function sanitizeDeliveryUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    let safePath = parsed.pathname;
    let maskedCapability = false;
    for (const prefix of CAPABILITY_PATH_PREFIXES) {
      const idx = safePath.toLowerCase().indexOf(prefix);
      if (idx >= 0) {
        safePath = `${safePath.slice(0, idx + prefix.length)}[REDACTED]`;
        maskedCapability = true;
        break;
      }
    }
    if (!maskedCapability) {
      const segments = safePath.split('/');
      safePath = segments
        .map((seg) => (seg.length >= 24 && /[0-9]/.test(seg) && /[a-zA-Z]/.test(seg) ? '[REDACTED]' : seg))
        .join('/');
    }
    const querySuffix = parsed.search ? '?[REDACTED]' : '';
    return `${parsed.protocol}//${parsed.host}${safePath}${querySuffix}`;
  } catch {
    return '[INVALID_URL]';
  }
}

function sanitizeDestinationForOutboundPayload(destination: string): string {
  const trimmed = destination.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return sanitizeDeliveryUrl(trimmed);
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx).trim();
    const rest = trimmed.slice(colonIdx + 1).trim();
    if (/^https?:\/\//i.test(rest)) {
      return `${prefix}:${sanitizeDeliveryUrl(rest)}`;
    }
  }
  return trimmed;
}

export function extractDeliveryUrlSecrets(
  rawUrl?: string,
  secret?: string,
  headers?: Readonly<Record<string, string>>,
): readonly string[] {
  const secrets: string[] = [];
  const trimmedUrl = rawUrl?.trim();
  if (trimmedUrl) {
    secrets.push(trimmedUrl);
    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.password) secrets.push(parsed.password);
      if (parsed.search && parsed.search.length > 1) {
        secrets.push(parsed.search.slice(1));
        for (const val of parsed.searchParams.values()) {
          const trimmedVal = val.trim();
          if (trimmedVal.length >= 4) {
            secrets.push(trimmedVal);
          }
        }
      }
      const lowerPath = parsed.pathname.toLowerCase();
      for (const prefix of CAPABILITY_PATH_PREFIXES) {
        const idx = lowerPath.indexOf(prefix);
        if (idx >= 0) {
          const tail = parsed.pathname.slice(idx + prefix.length);
          if (tail.length >= 4) {
            secrets.push(tail);
          }
          for (const seg of tail.split('/')) {
            const trimmedSeg = seg.trim();
            if (trimmedSeg.length >= 4) {
              secrets.push(trimmedSeg);
            }
          }
        }
      }
    } catch {
      // Ignore parse failure; raw URL already included.
    }
  }
  const trimmedSecret = secret?.trim();
  if (trimmedSecret) {
    secrets.push(trimmedSecret);
  }
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (SENSITIVE_HEADER_NAME_RE.test(k) && v.trim().length >= 4) {
        secrets.push(v.trim());
      }
    }
  }
  return Array.from(new Set(secrets));
}

export type ValidateDeliveryUrlResult =
  | { readonly ok: true; readonly url: URL; readonly sanitized: string }
  | { readonly ok: false; readonly reason: string };

export function validateDeliveryUrl(
  rawUrl: string,
  options?: {
    readonly allowPrivateNetworkUrls?: boolean;
    readonly requireHttps?: boolean;
    readonly disallowQueryOrHash?: boolean;
  },
): ValidateDeliveryUrlResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: 'Delivery URL must be a non-empty string' };
  }
  if (/[\r\n\0]/.test(trimmed)) {
    return { ok: false, reason: 'Delivery URL contains invalid control characters' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Delivery URL is not a valid URL' };
  }
  const requireHttps = options?.requireHttps === true && options?.allowPrivateNetworkUrls !== true;
  if (requireHttps) {
    if (parsed.protocol !== 'https:') {
      return {
        ok: false,
        reason: `Delivery URL must use https: scheme (got "${parsed.protocol}")`,
      };
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      ok: false,
      reason: `Unsupported delivery URL scheme "${parsed.protocol}" (expected http: or https:)`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: 'Delivery URL must not contain embedded user credentials',
    };
  }
  if (options?.disallowQueryOrHash === true && (parsed.search || parsed.hash)) {
    return {
      ok: false,
      reason: 'Base URL must not contain query parameters or fragments',
    };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: 'Delivery URL must include a hostname' };
  }
  if (options?.allowPrivateNetworkUrls !== true && isBlockedDeliveryHostname(parsed.hostname)) {
    return {
      ok: false,
      reason: `SSRF guard blocked private, loopback, link-local, or metadata host "${parsed.hostname}"`,
    };
  }
  return {
    ok: true,
    url: parsed,
    sanitized: sanitizeDeliveryUrl(parsed.toString()),
  };
}

export type ResolveHostnameFn = (hostname: string) => Promise<readonly string[]>;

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
  const bare = hostname.trim().replace(/^\[/, '').replace(/\]$/, '');
  const bareWithoutZone = bare.split('%', 1)[0]!;
  if (options?.allowPrivateNetworkUrls === true) {
    return { ok: true, addresses: isIP(bareWithoutZone) !== 0 ? [bareWithoutZone] : [] };
  }
  if (isBlockedDeliveryHostname(hostname)) {
    return {
      ok: false,
      reason: `SSRF guard blocked host "${hostname}"`,
    };
  }
  if (isIP(bareWithoutZone) !== 0) {
    return isPrivateOrReservedIp(bareWithoutZone)
      ? { ok: false, reason: `SSRF guard blocked private or reserved IP "${bareWithoutZone}"` }
      : { ok: true, addresses: [bareWithoutZone] };
  }
  const resolver = options?.resolveHostname ?? defaultResolveHostname;
  let addresses: readonly string[];
  try {
    addresses = await resolver(bare);
  } catch (err) {
    return {
      ok: false,
      reason: `DNS resolution failed for "${bare}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (addresses.length === 0) {
    return {
      ok: false,
      reason: `DNS resolution returned no addresses for "${bare}"`,
    };
  }
  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr)) {
      return {
        ok: false,
        reason: `SSRF guard blocked "${bare}" because it resolved to private/reserved IP`,
      };
    }
  }
  return { ok: true, addresses };
}

export function sanitizeDeliveryHeaders(
  headers?: Readonly<Record<string, string>>,
  reservedLowerNames?: ReadonlySet<string>,
):
  | { readonly ok: true; readonly headers: Record<string, string> }
  | { readonly ok: false; readonly reason: string } {
  const cleaned: Record<string, string> = {};
  if (!headers) {
    return { ok: true, headers: cleaned };
  }
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.trim();
    if (!name || !VALID_HEADER_NAME_RE.test(name)) {
      return { ok: false, reason: `Invalid custom header name "${rawName}"` };
    }
    const lower = name.toLowerCase();
    if (FORBIDDEN_CUSTOM_HEADER_NAMES.has(lower) || reservedLowerNames?.has(lower)) {
      return { ok: false, reason: `Forbidden custom header "${name}"` };
    }
    if (typeof rawValue !== 'string' || /[\r\n\0]/.test(rawValue)) {
      return { ok: false, reason: `Invalid header value for "${name}"` };
    }
    if (lower in cleaned) {
      return { ok: false, reason: `Duplicate case-insensitive custom header "${name}"` };
    }
    cleaned[lower] = rawValue;
  }
  return { ok: true, headers: cleaned };
}

export function computeWebhookSignature(
  secret: string,
  timestampSec: string,
  rawBody: string,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

export function signFeishuWebhook(timestampSec: string, secret: string): string {
  const stringToSign = `${timestampSec}\n${secret}`;
  return createHmac('sha256', stringToSign).update('').digest('base64');
}

export function buildFeishuReportInteractiveCard(
  payload: ReportDeliveryPayload,
): Readonly<Record<string, unknown>> {
  const title = payload.analysis?.title?.trim() || payload.routine.name;
  const summary = payload.analysis?.summary?.trim() || payload.summary;
  const highlights = payload.analysis?.highlights ?? [];
  const metrics = payload.snapshot?.metrics ?? [];

  const mdLines: string[] = [];
  if (summary) {
    mdLines.push(summary);
  }
  if (metrics.length > 0) {
    mdLines.push('');
    mdLines.push('**Key Metrics**');
    for (const metric of metrics.slice(0, 8)) {
      const label = metric.label.zh || metric.label.en || metric.key;
      mdLines.push(`- **${label}**: ${metric.formattedValue}`);
    }
  }
  if (highlights.length > 0) {
    mdLines.push('');
    mdLines.push('**Highlights**');
    for (const item of highlights.slice(0, 6)) {
      mdLines.push(`- ${item}`);
    }
  }

  const template = payload.status === 'failed' ? 'red' : 'blue';
  return {
    config: {
      wide_screen_mode: true,
    },
    header: {
      template,
      title: {
        tag: 'plain_text',
        content: title.slice(0, 120),
      },
    },
    elements: [
      {
        tag: 'markdown',
        content: mdLines.join('\n').slice(0, 4000) || payload.routine.name,
      },
      {
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: `Domain: ${payload.routine.domainId} | Version: ${payload.dataVersion} | Run: ${payload.runId}`,
          },
        ],
      },
    ],
  };
}

interface HttpPostTextResult {
  readonly ok: boolean;
  readonly status: number;
  readonly bodyText: string;
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    return text.slice(0, maxBytes);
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

async function postJsonPinnedSocket(input: {
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
  readonly pinnedAddresses?: readonly string[];
}): Promise<HttpPostTextResult> {
  const effectiveTimeoutMs = normalizeTimeoutMs(input.timeoutMs);
  const bodyBuf = Buffer.from(input.body, 'utf8');
  const isHttps = input.url.protocol === 'https:';
  const requestFn = isHttps ? httpsRequest : httpRequest;

  const pinnedAddr =
    input.pinnedAddresses && input.pinnedAddresses.length > 0 ? input.pinnedAddresses[0] : undefined;
  const pinnedFamily = pinnedAddr ? isIP(pinnedAddr) : 0;

  return new Promise<HttpPostTextResult>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, result?: HttpPostTextResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        reject(err);
      } else {
        resolve(result!);
      }
    };

    const req = requestFn(
      {
        protocol: input.url.protocol,
        hostname: input.url.hostname,
        port: input.url.port ? Number.parseInt(input.url.port, 10) : isHttps ? 443 : 80,
        path: `${input.url.pathname}${input.url.search}`,
        method: 'POST',
        headers: {
          ...input.headers,
          host: input.url.host,
          'content-length': String(bodyBuf.byteLength),
        },
        ...(isHttps ? { servername: input.url.hostname } : {}),
        ...(pinnedAddr && (pinnedFamily === 4 || pinnedFamily === 6)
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
                  cb(null, [{ address: pinnedAddr, family: pinnedFamily }]);
                } else {
                  cb(null, pinnedAddr, pinnedFamily);
                }
              },
            }
          : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish(new Error(`Redirect response (HTTP ${status}) blocked by delivery guard`));
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let truncated = false;
        res.on('data', (chunk: Buffer | string) => {
          if (truncated) return;
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
          const remaining = MAX_RESPONSE_BODY_BYTES - totalBytes;
          if (remaining <= 0) {
            truncated = true;
            res.destroy();
            finish(null, {
              ok: status >= 200 && status < 300,
              status,
              bodyText: Buffer.concat(chunks).toString('utf8'),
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
      const timeoutErr = new Error(`Delivery request timed out after ${effectiveTimeoutMs}ms`);
      req.destroy(timeoutErr);
      finish(timeoutErr);
    }, effectiveTimeoutMs);
    timer.unref?.();

    req.on('error', (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });
    req.end(bodyBuf);
  });
}

async function postJsonBounded(input: {
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
  readonly fetchImpl?: typeof fetch;
  readonly pinnedAddresses?: readonly string[];
}): Promise<HttpPostTextResult> {
  const effectiveTimeoutMs = normalizeTimeoutMs(input.timeoutMs);
  if (!input.fetchImpl) {
    return postJsonPinnedSocket({
      url: input.url,
      headers: input.headers,
      body: input.body,
      timeoutMs: effectiveTimeoutMs,
      ...(input.pinnedAddresses ? { pinnedAddresses: input.pinnedAddresses } : {}),
    });
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Delivery request timed out after ${effectiveTimeoutMs}ms`));
  }, effectiveTimeoutMs);
  timer.unref?.();
  try {
    const response = await input.fetchImpl(input.url.toString(), {
      method: 'POST',
      headers: input.headers,
      body: input.body,
      redirect: 'error',
      signal: controller.signal,
    });
    const bodyText = await readBoundedResponseText(response, MAX_RESPONSE_BODY_BYTES);
    if (timedOut) {
      throw new Error(`Delivery request timed out after ${effectiveTimeoutMs}ms`);
    }
    return {
      ok: response.ok,
      status: response.status,
      bodyText,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createWorkspaceReportDeliveryAdapter(): ReportDeliveryAdapter {
  return {
    id: 'workspace',
    displayName: 'Workspace Archive',
    validateTarget(): ReportDeliveryValidationResult {
      return { valid: true };
    },
    async deliver(
      _payload: ReportDeliveryPayload,
      target: ReportDeliveryTarget,
      ctx: ReportDeliveryContext,
    ): Promise<ReportDeliveryResult> {
      const nowFn = ctx.nowMs ?? (() => Date.now());
      return {
        channel: 'workspace',
        status: 'delivered',
        deliveredAt: new Date(nowFn()).toISOString(),
        messageId: null,
        endpointSanitized: target.recipient ?? 'workspace',
        error: null,
        details: {
          mode: 'archive',
          destination: target.recipient ?? 'workspace',
        },
      };
    },
  };
}

export interface WebhookReportDeliveryAdapterOptions {
  readonly defaultUrl?: string;
  readonly defaultSecret?: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly signatureHeader?: string;
  readonly timestampHeader?: string;
  readonly timeoutMs?: number;
  readonly allowPrivateNetworkUrls?: boolean;
  readonly resolveHostname?: ResolveHostnameFn;
}

function validateProtocolHeaderName(raw: string, fallback: string, label: string): string {
  const name = raw.trim().toLowerCase() || fallback;
  if (!VALID_HEADER_NAME_RE.test(name) || FORBIDDEN_CUSTOM_HEADER_NAMES.has(name)) {
    throw new Error(`Invalid ${label} header name: "${raw}"`);
  }
  return name;
}

export function createWebhookReportDeliveryAdapter(
  options: WebhookReportDeliveryAdapterOptions = {},
): ReportDeliveryAdapter {
  const signatureHeader = validateProtocolHeaderName(
    options.signatureHeader ?? '',
    'x-report-signature-256',
    'signatureHeader',
  );
  const timestampHeader = validateProtocolHeaderName(
    options.timestampHeader ?? '',
    'x-report-timestamp',
    'timestampHeader',
  );
  const reservedProtocolHeaders = new Set<string>([
    'content-type',
    'x-report-idempotency-key',
    signatureHeader,
    timestampHeader,
  ]);

  const resolveEndpoint = (
    target: ReportDeliveryTarget,
    env?: Readonly<Record<string, string | undefined>>,
  ): {
    readonly url?: string;
    readonly secret?: string;
    readonly fromCallerTargetUrl: boolean;
    readonly invalidRecipientError?: string;
  } => {
    const explicitUrl = target.url?.trim();
    if (explicitUrl) {
      return {
        url: explicitUrl,
        // Never attach global/default secret to a caller-supplied custom target.url.
        secret: target.secret?.trim() || undefined,
        fromCallerTargetUrl: true,
      };
    }
    if (target.recipient?.trim()) {
      return {
        fromCallerTargetUrl: false,
        invalidRecipientError:
          'Webhook target requires a valid http(s) URL (non-URL recipient is not permitted)',
      };
    }
    if (options.defaultUrl?.trim()) {
      return {
        url: options.defaultUrl.trim(),
        secret: target.secret?.trim() || options.defaultSecret?.trim() || undefined,
        fromCallerTargetUrl: false,
      };
    }
    const envUrl = readEnvValue(env, 'REPORT_WEBHOOK_URL');
    if (envUrl) {
      return {
        url: envUrl,
        secret: target.secret?.trim() || readEnvValue(env, 'REPORT_WEBHOOK_SECRET'),
        fromCallerTargetUrl: false,
      };
    }
    return { fromCallerTargetUrl: false };
  };

  return {
    id: 'webhook',
    displayName: 'Generic Webhook',
    validateTarget(
      target: ReportDeliveryTarget,
      ctx?: Pick<ReportDeliveryContext, 'env' | 'allowPrivateNetworkUrls'>,
    ): ReportDeliveryValidationResult {
      const endpoint = resolveEndpoint(target, ctx?.env);
      if (endpoint.invalidRecipientError) {
        return { valid: false, reason: endpoint.invalidRecipientError };
      }
      if (!endpoint.url) {
        return {
          valid: false,
          reason: 'Webhook target requires a URL (target.url or REPORT_WEBHOOK_URL)',
        };
      }
      const allowPrivate =
        ctx?.allowPrivateNetworkUrls ?? options.allowPrivateNetworkUrls ?? false;
      const urlCheck = validateDeliveryUrl(endpoint.url, { allowPrivateNetworkUrls: allowPrivate });
      if (!urlCheck.ok) {
        return { valid: false, reason: urlCheck.reason };
      }
      const defaultHeaderCheck = sanitizeDeliveryHeaders(
        options.defaultHeaders,
        reservedProtocolHeaders,
      );
      if (!defaultHeaderCheck.ok) {
        return { valid: false, reason: defaultHeaderCheck.reason };
      }
      const targetHeaderCheck = sanitizeDeliveryHeaders(target.headers, reservedProtocolHeaders);
      if (!targetHeaderCheck.ok) {
        return { valid: false, reason: targetHeaderCheck.reason };
      }
      return { valid: true };
    },
    async deliver(
      payload: ReportDeliveryPayload,
      target: ReportDeliveryTarget,
      ctx: ReportDeliveryContext,
    ): Promise<ReportDeliveryResult> {
      const nowFn = ctx.nowMs ?? (() => Date.now());
      const nowMs = nowFn();
      const deliveredAt = new Date(nowMs).toISOString();
      const allowPrivate =
        ctx.allowPrivateNetworkUrls ?? options.allowPrivateNetworkUrls ?? false;

      const endpoint = resolveEndpoint(target, ctx.env);
      const rawUrl = endpoint.url;
      const secret = endpoint.secret;
      const mergedRawHeaders = { ...(options.defaultHeaders ?? {}), ...(target.headers ?? {}) };
      const secretsToRedact = extractDeliveryUrlSecrets(rawUrl, secret, mergedRawHeaders);

      if (endpoint.invalidRecipientError) {
        return {
          channel: 'webhook',
          status: 'failed',
          deliveredAt,
          endpointSanitized: null,
          error: endpoint.invalidRecipientError,
        };
      }
      if (!rawUrl) {
        return {
          channel: 'webhook',
          status: 'failed',
          deliveredAt,
          endpointSanitized: null,
          error: 'Webhook target requires a URL (target.url or REPORT_WEBHOOK_URL)',
        };
      }

      const urlCheck = validateDeliveryUrl(rawUrl, { allowPrivateNetworkUrls: allowPrivate });
      if (!urlCheck.ok) {
        return {
          channel: 'webhook',
          status: 'failed',
          deliveredAt,
          endpointSanitized: sanitizeDeliveryUrl(rawUrl),
          error: redactReportSecrets(urlCheck.reason, secretsToRedact),
        };
      }

      const defaultHeaderCheck = sanitizeDeliveryHeaders(
        options.defaultHeaders,
        reservedProtocolHeaders,
      );
      if (!defaultHeaderCheck.ok) {
        return {
          channel: 'webhook',
          status: 'failed',
          deliveredAt,
          endpointSanitized: urlCheck.sanitized,
          error: redactReportSecrets(defaultHeaderCheck.reason, secretsToRedact),
        };
      }
      const targetHeaderCheck = sanitizeDeliveryHeaders(target.headers, reservedProtocolHeaders);
      if (!targetHeaderCheck.ok) {
        return {
          channel: 'webhook',
          status: 'failed',
          deliveredAt,
          endpointSanitized: urlCheck.sanitized,
          error: redactReportSecrets(targetHeaderCheck.reason, secretsToRedact),
        };
      }

      let pinnedAddresses: readonly string[] | undefined;
      if (!allowPrivate) {
        const resolver = ctx.resolveHostname ?? options.resolveHostname;
        const dnsCheck = await assertResolvedHostSafe(urlCheck.url.hostname, {
          allowPrivateNetworkUrls: allowPrivate,
          ...(resolver ? { resolveHostname: resolver } : {}),
        });
        if (!dnsCheck.ok) {
          return {
            channel: 'webhook',
            status: 'failed',
            deliveredAt,
            endpointSanitized: urlCheck.sanitized,
            error: redactReportSecrets(dnsCheck.reason, secretsToRedact),
          };
        }
        pinnedAddresses = dnsCheck.addresses;
      }

      const timestampSec = String(Math.floor(nowMs / 1000));
      const bodyObj = {
        event: 'report.delivered',
        idempotencyKey: ctx.idempotencyKey,
        domainId: ctx.domainId,
        runId: payload.runId,
        routine: {
          id: payload.routine.id,
          name: payload.routine.name,
          destination: sanitizeDestinationForOutboundPayload(payload.routine.destination),
          schedule: payload.routine.schedule,
        },
        trigger: payload.trigger,
        status: payload.status,
        dataVersion: payload.dataVersion,
        publishedAt: payload.publishedAt,
        startedAt: payload.startedAt,
        completedAt: payload.completedAt,
        summary: payload.summary,
        analysis: payload.analysis,
        snapshot: payload.snapshot,
      };
      const rawBody = JSON.stringify(bodyObj);

      const headers: Record<string, string> = {
        ...defaultHeaderCheck.headers,
        ...targetHeaderCheck.headers,
        'content-type': 'application/json; charset=utf-8',
        'x-report-idempotency-key': ctx.idempotencyKey,
        [timestampHeader]: timestampSec,
      };
      if (secret) {
        headers[signatureHeader] = computeWebhookSignature(secret, timestampSec, rawBody);
      }

      if (ctx.dryRun) {
        return {
          channel: 'webhook',
          status: 'skipped',
          deliveredAt,
          endpointSanitized: urlCheck.sanitized,
          messageId: null,
          error: null,
          details: {
            dryRun: true,
            signed: Boolean(secret),
          },
        };
      }

      const timeoutMs = normalizeTimeoutMs(ctx.timeoutMs ?? options.timeoutMs);
      try {
        const response = await postJsonBounded({
          url: urlCheck.url,
          headers,
          body: rawBody,
          timeoutMs,
          ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
          ...(pinnedAddresses ? { pinnedAddresses } : {}),
        });
        if (!response.ok) {
          const preview = redactReportSecrets(
            response.bodyText.slice(0, MAX_ERROR_BODY_PREVIEW_CHARS),
            secretsToRedact,
          );
          return {
            channel: 'webhook',
            status: 'failed',
            deliveredAt: new Date(nowFn()).toISOString(),
            statusCode: response.status,
            endpointSanitized: urlCheck.sanitized,
            error: `Webhook HTTP ${response.status} from ${urlCheck.sanitized}${preview ? `: ${preview}` : ''}`,
          };
        }
        let messageId: string | null = null;
        if (response.bodyText.trim().length > 0) {
          try {
            const parsed = JSON.parse(response.bodyText) as Record<string, unknown>;
            if (typeof parsed.messageId === 'string') {
              messageId = parsed.messageId;
            } else if (typeof parsed.id === 'string') {
              messageId = parsed.id;
            }
          } catch {
            // Non-JSON 2xx response is valid for generic webhooks.
          }
        }
        return {
          channel: 'webhook',
          status: 'delivered',
          deliveredAt: new Date(nowFn()).toISOString(),
          statusCode: response.status,
          messageId,
          endpointSanitized: urlCheck.sanitized,
          error: null,
          details: {
            signed: Boolean(secret),
          },
        };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        return {
          channel: 'webhook',
          status: 'failed',
          deliveredAt: new Date(nowFn()).toISOString(),
          endpointSanitized: urlCheck.sanitized,
          error: `Webhook delivery failed for ${urlCheck.sanitized}: ${redactReportSecrets(rawErr, secretsToRedact)}`,
        };
      }
    },
  };
}

export interface FeishuReportDeliveryAdapterOptions {
  readonly defaultWebhookUrl?: string;
  readonly defaultWebhookSecret?: string;
  readonly defaultReceiveId?: string;
  readonly defaultReceiveIdType?: string;
  readonly openApiBaseUrl?: string;
  readonly timeoutMs?: number;
  readonly allowPrivateNetworkUrls?: boolean;
  readonly allowCustomWebhookHosts?: boolean;
  readonly resolveHostname?: ResolveHostnameFn;
}

function buildFeishuImUuid(idempotencyKey: string): string {
  // Feishu IM send message uuid max length is 50 chars.
  const digest = createHash('sha256').update(idempotencyKey, 'utf8').digest('hex');
  return `rpt_${digest.slice(0, 44)}`;
}

function isTrustedFeishuWebhookUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return (
    url.protocol === 'https:' &&
    TRUSTED_FEISHU_WEBHOOK_HOSTS.has(host) &&
    url.pathname.startsWith('/open-apis/bot/v2/hook/')
  );
}

export function createFeishuReportDeliveryAdapter(
  options: FeishuReportDeliveryAdapterOptions = {},
): ReportDeliveryAdapter {
  const resolveWebhookEndpoint = (
    target: ReportDeliveryTarget,
    env?: Readonly<Record<string, string | undefined>>,
  ): {
    readonly url?: string;
    readonly secret?: string;
  } => {
    const explicitUrl = target.url?.trim();
    if (explicitUrl) {
      return {
        url: explicitUrl,
        // Never attach global/default Feishu bot secret to a caller-supplied URL.
        secret: target.secret?.trim() || undefined,
      };
    }
    // If an explicit IM recipient is specified without a webhook URL, NEVER hijack into default webhook!
    if (target.recipient?.trim()) {
      return {};
    }
    if (options.defaultWebhookUrl?.trim()) {
      return {
        url: options.defaultWebhookUrl.trim(),
        secret: target.secret?.trim() || options.defaultWebhookSecret?.trim() || undefined,
      };
    }
    const envReportFeishuUrl = readEnvValue(env, 'REPORT_FEISHU_WEBHOOK_URL');
    if (envReportFeishuUrl) {
      return {
        url: envReportFeishuUrl,
        secret: target.secret?.trim() || readEnvValue(env, 'REPORT_FEISHU_WEBHOOK_SECRET'),
      };
    }
    const envFeishuReportUrl = readEnvValue(env, 'FEISHU_REPORT_WEBHOOK_URL');
    if (envFeishuReportUrl) {
      return {
        url: envFeishuReportUrl,
        secret: target.secret?.trim() || readEnvValue(env, 'FEISHU_REPORT_WEBHOOK_SECRET'),
      };
    }
    return {};
  };

  const resolveImTarget = (
    target: ReportDeliveryTarget,
    env?: Readonly<Record<string, string | undefined>>,
  ): {
    readonly receiveId: string;
    readonly receiveIdType: string;
    readonly appId: string;
    readonly appSecret: string;
    readonly openApiBaseUrl: string;
  } | null => {
    const rawRecipient = target.recipient?.trim() || '';
    let parsedType: string | undefined;
    let parsedId: string | undefined;
    if (rawRecipient) {
      const colonIdx = rawRecipient.indexOf(':');
      if (colonIdx > 0) {
        const prefix = rawRecipient.slice(0, colonIdx).trim().toLowerCase();
        const rest = rawRecipient.slice(colonIdx + 1).trim();
        if (prefix === 'chat' || prefix === 'chat_id') {
          parsedType = 'chat_id';
          parsedId = rest;
        } else if (
          prefix === 'open_id' ||
          prefix === 'union_id' ||
          prefix === 'user_id' ||
          prefix === 'email'
        ) {
          parsedType = prefix;
          parsedId = rest;
        } else {
          parsedId = rawRecipient;
        }
      } else {
        parsedId = rawRecipient;
      }
    }
    const receiveId =
      parsedId || options.defaultReceiveId?.trim() || readEnvValue(env, 'REPORT_FEISHU_RECEIVE_ID');
    const appId = readEnvValue(env, 'FEISHU_APP_ID');
    const appSecret = readEnvValue(env, 'FEISHU_APP_SECRET');
    if (!receiveId || !appId || !appSecret) {
      return null;
    }
    const metaReceiveIdType =
      typeof target.metadata?.receiveIdType === 'string' && target.metadata.receiveIdType.trim()
        ? target.metadata.receiveIdType.trim()
        : undefined;
    const receiveIdType =
      parsedType ||
      metaReceiveIdType ||
      options.defaultReceiveIdType?.trim() ||
      readEnvValue(env, 'REPORT_FEISHU_RECEIVE_ID_TYPE') ||
      'chat_id';
    const openApiBaseUrl = (
      options.openApiBaseUrl?.trim() ||
      readEnvValue(env, 'FEISHU_OPEN_API_BASE_URL') ||
      DEFAULT_FEISHU_OPEN_API_BASE_URL
    ).replace(/\/+$/, '');
    return { receiveId, receiveIdType, appId, appSecret, openApiBaseUrl };
  };

  const validateFeishuWebhookUrl = (
    rawUrl: string,
    allowPrivate: boolean,
  ): ValidateDeliveryUrlResult => {
    const urlCheck = validateDeliveryUrl(rawUrl, {
      allowPrivateNetworkUrls: allowPrivate,
      requireHttps: !allowPrivate,
    });
    if (!urlCheck.ok) {
      return urlCheck;
    }
    if (
      !allowPrivate &&
      options.allowCustomWebhookHosts !== true &&
      !isTrustedFeishuWebhookUrl(urlCheck.url)
    ) {
      return {
        ok: false,
        reason:
          'Feishu webhook URL must target https://open.feishu.cn/open-apis/bot/v2/hook/... or https://open.larksuite.com/open-apis/bot/v2/hook/...',
      };
    }
    return urlCheck;
  };

  return {
    id: 'feishu',
    displayName: 'Feishu Bot & Interactive Card',
    validateTarget(
      target: ReportDeliveryTarget,
      ctx?: Pick<ReportDeliveryContext, 'env' | 'allowPrivateNetworkUrls'>,
    ): ReportDeliveryValidationResult {
      const allowPrivate =
        ctx?.allowPrivateNetworkUrls ?? options.allowPrivateNetworkUrls ?? false;
      const webhookEndpoint = resolveWebhookEndpoint(target, ctx?.env);
      if (webhookEndpoint.url) {
        const urlCheck = validateFeishuWebhookUrl(webhookEndpoint.url, allowPrivate);
        if (!urlCheck.ok) {
          return { valid: false, reason: urlCheck.reason };
        }
        return { valid: true };
      }
      const imTarget = resolveImTarget(target, ctx?.env);
      if (imTarget) {
        const baseCheck = validateDeliveryUrl(imTarget.openApiBaseUrl, {
          allowPrivateNetworkUrls: allowPrivate,
          requireHttps: true,
          disallowQueryOrHash: true,
        });
        if (!baseCheck.ok) {
          return { valid: false, reason: baseCheck.reason };
        }
        return { valid: true };
      }
      return {
        valid: false,
        reason:
          'Feishu delivery requires a webhook URL (target.url / REPORT_FEISHU_WEBHOOK_URL) or IM credentials (target.recipient / REPORT_FEISHU_RECEIVE_ID + FEISHU_APP_ID + FEISHU_APP_SECRET)',
      };
    },
    async deliver(
      payload: ReportDeliveryPayload,
      target: ReportDeliveryTarget,
      ctx: ReportDeliveryContext,
    ): Promise<ReportDeliveryResult> {
      const nowFn = ctx.nowMs ?? (() => Date.now());
      const nowMs = nowFn();
      const deliveredAt = new Date(nowMs).toISOString();
      const allowPrivate =
        ctx.allowPrivateNetworkUrls ?? options.allowPrivateNetworkUrls ?? false;
      const timeoutMs = normalizeTimeoutMs(ctx.timeoutMs ?? options.timeoutMs);

      const card = buildFeishuReportInteractiveCard(payload);
      const webhookEndpoint = resolveWebhookEndpoint(target, ctx.env);

      if (webhookEndpoint.url) {
        const webhookUrl = webhookEndpoint.url;
        const secret = webhookEndpoint.secret;
        const secretsToRedact = extractDeliveryUrlSecrets(webhookUrl, secret);
        const urlCheck = validateFeishuWebhookUrl(webhookUrl, allowPrivate);
        if (!urlCheck.ok) {
          return {
            channel: 'feishu',
            status: 'failed',
            deliveredAt,
            endpointSanitized: sanitizeDeliveryUrl(webhookUrl),
            error: redactReportSecrets(urlCheck.reason, secretsToRedact),
          };
        }

        let pinnedAddresses: readonly string[] | undefined;
        if (!allowPrivate) {
          const resolver = ctx.resolveHostname ?? options.resolveHostname;
          const dnsCheck = await assertResolvedHostSafe(urlCheck.url.hostname, {
            allowPrivateNetworkUrls: allowPrivate,
            ...(resolver ? { resolveHostname: resolver } : {}),
          });
          if (!dnsCheck.ok) {
            return {
              channel: 'feishu',
              status: 'failed',
              deliveredAt,
              endpointSanitized: urlCheck.sanitized,
              error: redactReportSecrets(dnsCheck.reason, secretsToRedact),
            };
          }
          pinnedAddresses = dnsCheck.addresses;
        }

        const body: Record<string, unknown> = {
          msg_type: 'interactive',
          card,
        };
        if (secret) {
          const timestampSec = String(Math.floor(nowMs / 1000));
          body.timestamp = timestampSec;
          body.sign = signFeishuWebhook(timestampSec, secret);
        }

        if (ctx.dryRun) {
          return {
            channel: 'feishu',
            status: 'skipped',
            deliveredAt,
            endpointSanitized: urlCheck.sanitized,
            messageId: null,
            error: null,
            details: {
              dryRun: true,
              mode: 'feishu_webhook',
              signed: Boolean(secret),
            },
          };
        }

        try {
          const response = await postJsonBounded({
            url: urlCheck.url,
            headers: {
              'content-type': 'application/json; charset=utf-8',
            },
            body: JSON.stringify(body),
            timeoutMs,
            ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
            ...(pinnedAddresses ? { pinnedAddresses } : {}),
          });
          if (!response.ok) {
            const preview = redactReportSecrets(
              response.bodyText.slice(0, MAX_ERROR_BODY_PREVIEW_CHARS),
              secretsToRedact,
            );
            return {
              channel: 'feishu',
              status: 'failed',
              deliveredAt: new Date(nowFn()).toISOString(),
              statusCode: response.status,
              endpointSanitized: urlCheck.sanitized,
              error: `Feishu webhook HTTP ${response.status} from ${urlCheck.sanitized}${preview ? `: ${preview}` : ''}`,
            };
          }

          let messageId: string | null = null;
          if (response.bodyText.trim().length > 0) {
            try {
              const parsed = JSON.parse(response.bodyText) as Record<string, unknown>;
              const code =
                typeof parsed.code === 'number'
                  ? parsed.code
                  : typeof parsed.StatusCode === 'number'
                    ? parsed.StatusCode
                    : 0;
              if (code !== 0) {
                const msg =
                  typeof parsed.msg === 'string'
                    ? parsed.msg
                    : typeof parsed.StatusMessage === 'string'
                      ? parsed.StatusMessage
                      : 'Feishu webhook rejected message';
                return {
                  channel: 'feishu',
                  status: 'failed',
                  deliveredAt: new Date(nowFn()).toISOString(),
                  statusCode: response.status,
                  endpointSanitized: urlCheck.sanitized,
                  error: redactReportSecrets(
                    `Feishu webhook error (code=${code}): ${msg}`,
                    secretsToRedact,
                  ),
                };
              }
              const data = parsed.data as Record<string, unknown> | undefined;
              if (typeof data?.message_id === 'string') {
                messageId = data.message_id;
              }
            } catch {
              // Ignore non-JSON 2xx response.
            }
          }

          return {
            channel: 'feishu',
            status: 'delivered',
            deliveredAt: new Date(nowFn()).toISOString(),
            statusCode: response.status,
            messageId,
            endpointSanitized: urlCheck.sanitized,
            error: null,
            details: {
              mode: 'feishu_webhook',
              signed: Boolean(secret),
            },
          };
        } catch (err) {
          const rawErr = err instanceof Error ? err.message : String(err);
          return {
            channel: 'feishu',
            status: 'failed',
            deliveredAt: new Date(nowFn()).toISOString(),
            endpointSanitized: urlCheck.sanitized,
            error: `Feishu webhook delivery failed for ${urlCheck.sanitized}: ${redactReportSecrets(rawErr, secretsToRedact)}`,
          };
        }
      }

      const imTarget = resolveImTarget(target, ctx.env);
      if (!imTarget) {
        return {
          channel: 'feishu',
          status: 'failed',
          deliveredAt,
          endpointSanitized: null,
          error:
            'Feishu delivery requires a webhook URL (target.url / REPORT_FEISHU_WEBHOOK_URL) or IM credentials (target.recipient / REPORT_FEISHU_RECEIVE_ID + FEISHU_APP_ID + FEISHU_APP_SECRET)',
        };
      }

      const baseCheck = validateDeliveryUrl(imTarget.openApiBaseUrl, {
        allowPrivateNetworkUrls: allowPrivate,
        requireHttps: true,
        disallowQueryOrHash: true,
      });
      if (!baseCheck.ok) {
        return {
          channel: 'feishu',
          status: 'failed',
          deliveredAt,
          endpointSanitized: sanitizeDeliveryUrl(imTarget.openApiBaseUrl),
          error: baseCheck.reason,
        };
      }

      let pinnedAddresses: readonly string[] | undefined;
      if (!allowPrivate) {
        const resolver = ctx.resolveHostname ?? options.resolveHostname;
        const dnsCheck = await assertResolvedHostSafe(baseCheck.url.hostname, {
          allowPrivateNetworkUrls: allowPrivate,
          ...(resolver ? { resolveHostname: resolver } : {}),
        });
        if (!dnsCheck.ok) {
          return {
            channel: 'feishu',
            status: 'failed',
            deliveredAt,
            endpointSanitized: baseCheck.sanitized,
            error: dnsCheck.reason,
          };
        }
        pinnedAddresses = dnsCheck.addresses;
      }

      const baseOriginPath = `${baseCheck.url.origin}${baseCheck.url.pathname.replace(/\/+$/, '')}/`;
      const tokenUrl = new URL('open-apis/auth/v3/tenant_access_token/internal', baseOriginPath);
      const sendUrl = new URL('open-apis/im/v1/messages', baseOriginPath);
      sendUrl.searchParams.set('receive_id_type', imTarget.receiveIdType);
      const sanitizedSendUrl = sanitizeDeliveryUrl(sendUrl.toString());

      if (ctx.dryRun) {
        return {
          channel: 'feishu',
          status: 'skipped',
          deliveredAt,
          endpointSanitized: sanitizedSendUrl,
          messageId: null,
          error: null,
          details: {
            dryRun: true,
            mode: 'feishu_im',
            receiveIdType: imTarget.receiveIdType,
          },
        };
      }

      const imSecrets: string[] = [imTarget.appSecret];
      const deadlineMs = Date.now() + timeoutMs;
      try {
        const tokenBudgetMs = Math.max(MIN_DELIVERY_TIMEOUT_MS, deadlineMs - Date.now());
        const tokenResp = await postJsonBounded({
          url: tokenUrl,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            app_id: imTarget.appId,
            app_secret: imTarget.appSecret,
          }),
          timeoutMs: tokenBudgetMs,
          ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
          ...(pinnedAddresses ? { pinnedAddresses } : {}),
        });
        let tokenJson: Record<string, unknown> | null = null;
        try {
          tokenJson = JSON.parse(tokenResp.bodyText) as Record<string, unknown>;
        } catch {
          tokenJson = null;
        }
        const tenantToken =
          tokenResp.ok && tokenJson?.code === 0 && typeof tokenJson.tenant_access_token === 'string'
            ? tokenJson.tenant_access_token
            : null;
        if (!tenantToken) {
          const msg = typeof tokenJson?.msg === 'string' ? tokenJson.msg : `HTTP ${tokenResp.status}`;
          return {
            channel: 'feishu',
            status: 'failed',
            deliveredAt: new Date(nowFn()).toISOString(),
            statusCode: tokenResp.status,
            endpointSanitized: sanitizedSendUrl,
            error: redactReportSecrets(`Failed to acquire Feishu tenant token: ${msg}`, imSecrets),
          };
        }

        imSecrets.push(tenantToken);
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          return {
            channel: 'feishu',
            status: 'failed',
            deliveredAt: new Date(nowFn()).toISOString(),
            endpointSanitized: sanitizedSendUrl,
            error: `Feishu IM delivery timed out after ${timeoutMs}ms`,
          };
        }
        const msgResp = await postJsonBounded({
          url: sendUrl,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            authorization: `Bearer ${tenantToken}`,
          },
          body: JSON.stringify({
            receive_id: imTarget.receiveId,
            msg_type: 'interactive',
            content: JSON.stringify(card),
            uuid: buildFeishuImUuid(ctx.idempotencyKey),
          }),
          timeoutMs: remainingMs,
          ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
          ...(pinnedAddresses ? { pinnedAddresses } : {}),
        });
        let msgJson: Record<string, unknown> | null = null;
        try {
          msgJson = JSON.parse(msgResp.bodyText) as Record<string, unknown>;
        } catch {
          msgJson = null;
        }
        if (!msgResp.ok || (msgJson && typeof msgJson.code === 'number' && msgJson.code !== 0)) {
          const msg = typeof msgJson?.msg === 'string' ? msgJson.msg : `HTTP ${msgResp.status}`;
          return {
            channel: 'feishu',
            status: 'failed',
            deliveredAt: new Date(nowFn()).toISOString(),
            statusCode: msgResp.status,
            endpointSanitized: sanitizedSendUrl,
            error: redactReportSecrets(`Feishu IM delivery failed: ${msg}`, imSecrets),
          };
        }
        const data = msgJson?.data as Record<string, unknown> | undefined;
        const messageId = typeof data?.message_id === 'string' ? data.message_id : null;
        return {
          channel: 'feishu',
          status: 'delivered',
          deliveredAt: new Date(nowFn()).toISOString(),
          statusCode: msgResp.status,
          messageId,
          endpointSanitized: sanitizedSendUrl,
          error: null,
          details: {
            mode: 'feishu_im',
            receiveIdType: imTarget.receiveIdType,
          },
        };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        return {
          channel: 'feishu',
          status: 'failed',
          deliveredAt: new Date(nowFn()).toISOString(),
          endpointSanitized: sanitizedSendUrl,
          error: `Feishu IM delivery failed: ${redactReportSecrets(rawErr, imSecrets)}`,
        };
      }
    },
  };
}

export interface RegisterReportDeliveryAdapterOptions {
  readonly aliases?: readonly string[];
  readonly overwrite?: boolean;
}

export class ReportDeliveryRegistry {
  private readonly adapters = new Map<string, ReportDeliveryAdapter>();
  private readonly aliases = new Map<string, string>();

  register(
    adapter: ReportDeliveryAdapter,
    options: RegisterReportDeliveryAdapterOptions = {},
  ): this {
    const id = adapter.id.trim().toLowerCase();
    if (!id) {
      throw new Error('ReportDeliveryAdapter requires a non-empty id');
    }
    const normalizedAliases = Array.from(
      new Set(
        (options.aliases ?? [])
          .map((a) => a.trim().toLowerCase())
          .filter((a) => a.length > 0 && a !== id),
      ),
    );
    if (!options.overwrite) {
      if (this.adapters.has(id) || this.aliases.has(id)) {
        throw new Error(`ReportDeliveryAdapter "${id}" is already registered`);
      }
      for (const alias of normalizedAliases) {
        if (this.adapters.has(alias) || this.aliases.has(alias)) {
          throw new Error(`ReportDeliveryAdapter alias "${alias}" collides with an existing channel`);
        }
      }
    }

    // Clear any prior alias colliding with this adapter id, and purge stale aliases of this adapter.
    this.aliases.delete(id);
    for (const [alias, targetId] of this.aliases.entries()) {
      if (targetId === id) {
        this.aliases.delete(alias);
      }
    }
    this.adapters.set(id, adapter);
    for (const alias of normalizedAliases) {
      if (this.adapters.has(alias)) {
        this.adapters.delete(alias);
      }
      this.aliases.set(alias, id);
    }
    return this;
  }

  unregister(channelId: string): boolean {
    const key = channelId.trim().toLowerCase();
    const resolvedId = this.aliases.get(key) ?? key;
    const removed = this.adapters.delete(resolvedId);
    if (removed) {
      for (const [alias, targetId] of this.aliases.entries()) {
        if (targetId === resolvedId) {
          this.aliases.delete(alias);
        }
      }
    }
    return removed;
  }

  resolveChannelId(channelId: string): string {
    const normalized = channelId.trim().toLowerCase();
    if (this.adapters.has(normalized)) {
      return normalized;
    }
    return this.aliases.get(normalized) ?? normalized;
  }

  get(channelId: string): ReportDeliveryAdapter | undefined {
    const resolved = this.resolveChannelId(channelId);
    return this.adapters.get(resolved);
  }

  has(channelId: string): boolean {
    return this.get(channelId) !== undefined;
  }

  list(): readonly ReportDeliveryAdapter[] {
    return Array.from(this.adapters.values());
  }

  resolveTarget(destination: string): ReportDeliveryTarget {
    const trimmed = destination.trim();
    if (!trimmed) {
      return { channel: 'workspace', recipient: 'workspace' };
    }

    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        if (isTrustedFeishuWebhookUrl(parsed)) {
          return { channel: 'feishu', url: trimmed };
        }
      } catch {
        // Fall through to webhook adapter validation.
      }
      return { channel: 'webhook', url: trimmed };
    }

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx > 0) {
      const prefix = trimmed.slice(0, colonIdx).trim().toLowerCase();
      const rest = trimmed.slice(colonIdx + 1).trim();
      const resolvedChannel = this.resolveChannelId(prefix);
      if (this.adapters.has(resolvedChannel)) {
        if (/^https?:\/\//i.test(rest)) {
          return { channel: resolvedChannel, url: rest };
        }
        return {
          channel: resolvedChannel,
          ...(rest ? { recipient: rest } : {}),
        };
      }
      // Unregistered colon-containing labels (e.g. legacy CBI-92 labels like "Daily Digest: APAC")
      // remain compatible with workspace archive delivery.
      return { channel: 'workspace', recipient: trimmed };
    }

    const lower = trimmed.toLowerCase();
    const resolvedChannel = this.resolveChannelId(lower);
    if (this.adapters.has(resolvedChannel)) {
      return {
        channel: resolvedChannel,
        ...(resolvedChannel === 'workspace' ? { recipient: trimmed } : {}),
      };
    }

    return { channel: 'workspace', recipient: trimmed };
  }

  validateDestination(
    destination: string,
    ctx?: Pick<ReportDeliveryContext, 'env' | 'allowPrivateNetworkUrls'>,
  ): ReportDeliveryValidationResult {
    const target = this.resolveTarget(destination);
    const adapter = this.get(target.channel);
    if (!adapter) {
      return {
        valid: false,
        reason: `No report delivery adapter registered for channel "${target.channel}"`,
      };
    }
    try {
      return adapter.validateTarget(target, ctx);
    } catch (err) {
      const secrets = extractDeliveryUrlSecrets(target.url, target.secret, target.headers);
      return {
        valid: false,
        reason: redactReportSecrets(err instanceof Error ? err.message : String(err), secrets),
      };
    }
  }

  async deliver(
    payload: ReportDeliveryPayload,
    targetOrDestination: ReportDeliveryTarget | string,
    ctx: ReportDeliveryContext,
  ): Promise<ReportDeliveryResult> {
    const nowFn = ctx.nowMs ?? (() => Date.now());
    const target =
      typeof targetOrDestination === 'string'
        ? this.resolveTarget(targetOrDestination)
        : {
            ...targetOrDestination,
            channel: this.resolveChannelId(targetOrDestination.channel),
          };
    const adapter = this.get(target.channel);
    if (!adapter) {
      return {
        channel: target.channel,
        status: 'failed',
        deliveredAt: new Date(nowFn()).toISOString(),
        endpointSanitized: target.url ? sanitizeDeliveryUrl(target.url) : null,
        error: `No report delivery adapter registered for channel "${target.channel}"`,
      };
    }
    const secrets = extractDeliveryUrlSecrets(target.url, target.secret, target.headers);
    try {
      const validation = adapter.validateTarget(target, {
        ...(ctx.env !== undefined ? { env: ctx.env } : {}),
        ...(ctx.allowPrivateNetworkUrls !== undefined
          ? { allowPrivateNetworkUrls: ctx.allowPrivateNetworkUrls }
          : {}),
      });
      if (!validation.valid) {
        return {
          channel: adapter.id,
          status: 'failed',
          deliveredAt: new Date(nowFn()).toISOString(),
          endpointSanitized: target.url ? sanitizeDeliveryUrl(target.url) : null,
          error: redactReportSecrets(
            validation.reason ?? `Invalid delivery target for channel "${adapter.id}"`,
            secrets,
          ),
        };
      }
      return await adapter.deliver(payload, target, ctx);
    } catch (err) {
      const rawErr = err instanceof Error ? err.message : String(err);
      return {
        channel: adapter.id,
        status: 'failed',
        deliveredAt: new Date(nowFn()).toISOString(),
        endpointSanitized: target.url ? sanitizeDeliveryUrl(target.url) : null,
        error: redactReportSecrets(rawErr, secrets),
      };
    }
  }
}

export type CustomReportDeliveryAdapterEntry =
  | ReportDeliveryAdapter
  | {
      readonly adapter: ReportDeliveryAdapter;
      readonly aliases?: readonly string[];
    };

export interface CreateDefaultReportDeliveryRegistryOptions {
  readonly webhook?: WebhookReportDeliveryAdapterOptions;
  readonly feishu?: FeishuReportDeliveryAdapterOptions;
  readonly customAdapters?: readonly CustomReportDeliveryAdapterEntry[];
}

export function createDefaultReportDeliveryRegistry(
  options: CreateDefaultReportDeliveryRegistryOptions = {},
): ReportDeliveryRegistry {
  const registry = new ReportDeliveryRegistry();
  registry.register(createWorkspaceReportDeliveryAdapter(), {
    aliases: ['executive-digest', 'archive'],
  });
  registry.register(createWebhookReportDeliveryAdapter(options.webhook));
  registry.register(createFeishuReportDeliveryAdapter(options.feishu), {
    aliases: ['feishu_webhook'],
  });
  if (options.customAdapters) {
    for (const entry of options.customAdapters) {
      if ('adapter' in entry) {
        registry.register(entry.adapter, {
          ...(entry.aliases ? { aliases: entry.aliases } : {}),
          overwrite: true,
        });
      } else {
        registry.register(entry, { overwrite: true });
      }
    }
  }
  return registry;
}
