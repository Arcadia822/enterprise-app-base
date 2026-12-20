import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import {
  normalizeAuthProviderId,
  type ApiErrorEnvelope,
  type AuthProviderId,
  type AuthSessionView,
  type ErrorCode,
  type Rfc8628ErrorCode,
  type Rfc8628ErrorResponse,
} from '@local-bi/contracts';
import { BUILTIN_AUTH_PROVIDER_IDS } from '../auth/provider-registry.ts';
import type { FeishuIdentityProvider } from '../auth/feishu-provider.ts';
import type {
  AuthenticateMcpRequestResult,
  AuthenticateRequestResult,
} from '../auth/middleware.ts';
import type { MockIdentityProvider } from '../auth/mock-provider.ts';
import type { ServerIdentityOrgProvider } from '../auth/provider-types.ts';
import type { PlatformSession } from '../auth/session-store.ts';

export const COMPRESSION_MIN_BYTES = 1024;
export const MAX_DEVICE_BODY_BYTES = 64 * 1024;
export const MAX_ADMIN_BODY_BYTES = 64 * 1024;
export const MAX_FEISHU_WEBHOOK_BODY_BYTES = 1024 * 1024;
export const PRUNED_SLICE_CACHE_MAX_ENTRIES = 256;
export const SESSION_BROWSER_LABEL_CACHE_MAX = 2048;

export const requestHeadersByResponse = new WeakMap<ServerResponse, IncomingMessage['headers']>();

export function negotiateResponseEncoding(
  acceptEncodingHeader: string | string[] | undefined,
): 'br' | 'gzip' | null {
  if (!acceptEncodingHeader) {
    return null;
  }
  const raw = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(',')
    : acceptEncodingHeader;
  if (!raw.trim()) {
    return null;
  }

  let brQ = -1;
  let gzipQ = -1;
  let wildcardQ = -1;

  for (const part of raw.split(',')) {
    const segments = part.trim().split(';');
    const coding = (segments[0] ?? '').trim().toLowerCase();
    if (!coding) {
      continue;
    }
    let q = 1;
    for (let i = 1; i < segments.length; i += 1) {
      const param = (segments[i] ?? '').trim();
      if (param.toLowerCase().startsWith('q=')) {
        const parsed = Number(param.slice(2).trim());
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
          q = parsed;
        } else {
          q = 0;
        }
      }
    }
    if (coding === 'br') {
      brQ = Math.max(brQ, q);
    } else if (coding === 'gzip' || coding === 'x-gzip') {
      gzipQ = Math.max(gzipQ, q);
    } else if (coding === '*') {
      wildcardQ = Math.max(wildcardQ, q);
    }
  }

  const effectiveBr = brQ >= 0 ? brQ : wildcardQ > 0 ? wildcardQ : 0;
  const effectiveGzip = gzipQ >= 0 ? gzipQ : wildcardQ > 0 ? wildcardQ : 0;

  if (effectiveBr <= 0 && effectiveGzip <= 0) {
    return null;
  }
  return effectiveBr >= effectiveGzip ? 'br' : 'gzip';
}

export function computeWeakEtag(seed: string): string {
  const digest = createHash('sha256').update(seed).digest('base64url').slice(0, 24);
  return `W/"${digest}"`;
}

function normalizeWeakEtagToken(token: string): string {
  const trimmed = token.trim();
  return trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2).trim() : trimmed;
}

export function matchesIfNoneMatch(
  ifNoneMatchHeader: string | string[] | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatchHeader) {
    return false;
  }
  const raw = Array.isArray(ifNoneMatchHeader)
    ? ifNoneMatchHeader.join(',')
    : ifNoneMatchHeader;
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed === '*') {
    return true;
  }
  const target = normalizeWeakEtagToken(etag);
  for (const candidate of trimmed.split(',')) {
    const clean = candidate.trim();
    if (!clean) {
      continue;
    }
    if (clean === '*' || normalizeWeakEtagToken(clean) === target) {
      return true;
    }
  }
  return false;
}

export function mergeVaryHeader(existing: string | string[] | undefined, token: string): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const rawList = Array.isArray(existing) ? existing : existing ? [existing] : [];
  for (const item of rawList) {
    for (const part of item.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        parts.push(trimmed);
      }
    }
  }
  if (!seen.has(token.toLowerCase())) {
    parts.push(token);
  }
  return parts.join(', ');
}

export function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const body = JSON.stringify(payload);
  const rawBuf = Buffer.from(body, 'utf8');
  const headers: Record<string, string | string[]> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  };

  const hasExplicitEncoding = Object.keys(headers).some(
    (k) => k.toLowerCase() === 'content-encoding',
  );
  if (
    !hasExplicitEncoding &&
    statusCode !== 204 &&
    statusCode !== 304 &&
    rawBuf.byteLength >= COMPRESSION_MIN_BYTES
  ) {
    headers.vary = mergeVaryHeader(headers.vary ?? headers.Vary, 'Accept-Encoding');
    if ('Vary' in headers) {
      delete headers.Vary;
    }
    const reqHeaders = requestHeadersByResponse.get(res);
    const encoding = negotiateResponseEncoding(reqHeaders?.['accept-encoding']);
    if (encoding === 'br') {
      const compressed = brotliCompressSync(rawBuf, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        },
      });
      headers['content-encoding'] = 'br';
      headers['content-length'] = String(compressed.byteLength);
      res.writeHead(statusCode, headers);
      res.end(compressed);
      return;
    }
    if (encoding === 'gzip') {
      const compressed = gzipSync(rawBuf, { level: 6 });
      headers['content-encoding'] = 'gzip';
      headers['content-length'] = String(compressed.byteLength);
      res.writeHead(statusCode, headers);
      res.end(compressed);
      return;
    }
  }

  headers['content-length'] = String(rawBuf.byteLength);
  res.writeHead(statusCode, headers);
  res.end(rawBuf);
}

export function sendJsonWithEtag(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  etag: string,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const baseVary = mergeVaryHeader(
    mergeVaryHeader(
      mergeVaryHeader(extraHeaders?.vary ?? extraHeaders?.Vary, 'Cookie'),
      'Authorization',
    ),
    'Accept-Encoding',
  );
  if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
    const rawCacheControl =
      extraHeaders?.['cache-control'] ?? extraHeaders?.['Cache-Control'] ?? 'no-store';
    const cacheControl = Array.isArray(rawCacheControl)
      ? rawCacheControl.join(', ')
      : rawCacheControl;
    res.writeHead(304, {
      etag,
      'cache-control': cacheControl,
      vary: baseVary,
    });
    res.end();
    return;
  }
  const restExtra = extraHeaders ? { ...extraHeaders } : {};
  delete restExtra.Vary;
  sendJson(res, statusCode, payload, {
    ...restExtra,
    vary: baseVary,
    etag,
  });
}

export function sendError(
  res: ServerResponse,
  statusCode: number,
  code: ErrorCode,
  message: string,
  action?: 'PURGE_LOCAL_CACHE' | 'REAUTHENTICATE' | 'RELOAD_POLICY',
  extraHeaders?: Record<string, string | string[]>,
  extraFields?: { readonly policyRevision?: number; readonly permHash?: string },
): void {
  const envelope: ApiErrorEnvelope = {
    ok: false,
    code,
    message,
    ...(action ? { action } : {}),
    ...(extraFields?.policyRevision !== undefined
      ? { policyRevision: extraFields.policyRevision }
      : {}),
    ...(extraFields?.permHash !== undefined ? { permHash: extraFields.permHash } : {}),
  };
  sendJson(res, statusCode, envelope, extraHeaders);
}

export function sendAuthFailure(
  res: ServerResponse,
  failure:
    | Extract<AuthenticateRequestResult, { readonly ok: false }>
    | Extract<AuthenticateMcpRequestResult, { readonly ok: false }>,
): void {
  sendError(res, failure.statusCode, failure.code, failure.message, failure.action);
}

export function sendRfc8628Error(
  res: ServerResponse,
  statusCode: number,
  error: Rfc8628ErrorCode,
  errorDescription: string,
  interval?: number,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const payload: Rfc8628ErrorResponse = {
    error,
    error_description: errorDescription,
    ...(interval !== undefined ? { interval } : {}),
  };
  sendJson(res, statusCode, payload, extraHeaders);
}

const MCP_CLIENT_LABEL_MAP: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  'claude-code-mcp': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  'claude-desktop-mcp': 'Claude Desktop',
  cursor: 'Cursor',
  'cursor-mcp': 'Cursor',
  workbuddy: 'Workbuddy',
  'workbuddy-mcp': 'Workbuddy',
  'bi-mcp-cli': 'AI 助手',
  'local-mcp-agent': 'AI 助手',
};

export function extractBrowserLabel(userAgentHeader: string | string[] | undefined): string {
  const raw = Array.isArray(userAgentHeader) ? userAgentHeader[0] : userAgentHeader;
  if (!raw || typeof raw !== 'string') {
    return '浏览器';
  }
  if (/\b(?:Edg|EdgA|EdgiOS)\//i.test(raw)) return 'Edge';
  if (/\b(?:Firefox|FxiOS)\//i.test(raw)) return 'Firefox';
  if (/\b(?:Chrome|CriOS)\//i.test(raw) && !/\bOPR\//i.test(raw)) return 'Chrome';
  if (/\bSafari\//i.test(raw) && !/\b(?:Chrome|CriOS|Chromium|Edg)\//i.test(raw)) return 'Safari';
  return '浏览器';
}

export function formatMcpSessionLabel(clientId: string | null | undefined): string {
  const key = clientId?.trim().toLowerCase();
  if (!key) {
    return 'AI 助手';
  }
  return MCP_CLIENT_LABEL_MAP[key] ?? 'AI 助手';
}

export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

export class UnsupportedMediaTypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedMediaTypeError';
  }
}

function parseSingleContentTypeMediaType(
  rawHeader: string | string[] | undefined,
): { readonly present: boolean; readonly mediaType: string | null } {
  if (rawHeader === undefined) {
    return { present: false, mediaType: null };
  }
  if (Array.isArray(rawHeader)) {
    return { present: true, mediaType: null };
  }
  const trimmed = rawHeader.trim();
  if (!trimmed) {
    return { present: false, mediaType: null };
  }
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return { present: true, mediaType: mediaType || null };
}

function isJsonMediaType(mediaType: string | null): boolean {
  return mediaType !== null && (mediaType === 'application/json' || mediaType.endsWith('+json'));
}

export async function readDeviceRequestBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const ct = parseSingleContentTypeMediaType(req.headers['content-type']);
  if (
    ct.present &&
    ct.mediaType !== 'application/x-www-form-urlencoded' &&
    !isJsonMediaType(ct.mediaType)
  ) {
    throw new UnsupportedMediaTypeError(
      'Device request Content-Type must be application/x-www-form-urlencoded or application/json',
    );
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let overflow = false;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_DEVICE_BODY_BYTES) {
      overflow = true;
      continue;
    }
    chunks.push(buf);
  }
  if (overflow) {
    throw new PayloadTooLargeError('Request body exceeds 64 KiB limit');
  }
  const text = Buffer.concat(chunks).toString('utf-8').trim();
  if (!text) {
    return {};
  }
  if (!ct.present) {
    throw new UnsupportedMediaTypeError(
      'Content-Type header is required for non-empty device request bodies',
    );
  }
  if (ct.mediaType === 'application/x-www-form-urlencoded') {
    const params = new URLSearchParams(text);
    const parsed: Record<string, unknown> = {};
    for (const [key, value] of params.entries()) {
      parsed[key] = value;
    }
    return parsed;
  }
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export function readRawTextBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const rawContentLength = req.headers['content-length'];
  const contentLengthStr = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
  if (contentLengthStr !== undefined) {
    const declaredLength = Number(contentLengthStr.trim());
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.pause();
      return Promise.reject(
        new PayloadTooLargeError(`Request body exceeds ${maxBytes} bytes limit`),
      );
    }
  }

  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        cleanup();
        req.pause();
        reject(new PayloadTooLargeError(`Request body exceeds ${maxBytes} bytes limit`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf-8'));
    };

    const onError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onAborted = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error('Request aborted'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_ADMIN_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const ct = parseSingleContentTypeMediaType(req.headers['content-type']);
  if (ct.present && !isJsonMediaType(ct.mediaType)) {
    throw new UnsupportedMediaTypeError('Content-Type must be application/json');
  }
  const effectiveLimit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : MAX_ADMIN_BODY_BYTES;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let overflow = false;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > effectiveLimit) {
      overflow = true;
      continue;
    }
    chunks.push(buf);
  }
  if (overflow) {
    throw new PayloadTooLargeError(`Request body exceeds ${effectiveLimit} bytes limit`);
  }
  const text = Buffer.concat(chunks).toString('utf-8').trim();
  if (!text) {
    return {};
  }
  if (!ct.present) {
    throw new UnsupportedMediaTypeError(
      'Content-Type: application/json is required for JSON request bodies',
    );
  }
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export function toSessionView(session: PlatformSession): AuthSessionView {
  return {
    sessionId: session.sessionId,
    providerId: session.providerId,
    isSynthetic: Boolean(session.user.isSynthetic),
    ...(session.user.isGuest ? { isGuest: true } : {}),
    securityEpoch: session.securityEpoch,
    permHash: session.permHash,
    expiresAt: new Date(session.expiresAtMs).toISOString(),
  };
}

export function isMockProvider(provider: ServerIdentityOrgProvider): provider is MockIdentityProvider {
  return provider.providerId === 'mock' && 'resolvePersonaIdentity' in provider;
}

export function isFeishuProvider(provider: ServerIdentityOrgProvider): provider is FeishuIdentityProvider {
  return provider.providerId === 'feishu' && 'getOrgTreeMemberIndex' in provider;
}

export function parseAuthProviderParam(
  rawSegment: string,
  knownProviderIds?: ReadonlySet<string>,
): AuthProviderId | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  const normalized = normalizeAuthProviderId(decoded);
  if (!normalized || normalized !== decoded) {
    return null;
  }
  if (BUILTIN_AUTH_PROVIDER_IDS.has(normalized) || knownProviderIds?.has(normalized)) {
    return normalized;
  }
  return null;
}

export function ensureProviderActive(
  res: ServerResponse,
  targetProvider: AuthProviderId,
  activeProviderId: AuthProviderId,
  extraHeaders?: Record<string, string | string[]>,
  mockLoginAllowed = true,
): boolean {
  if (targetProvider === 'mock' && (activeProviderId !== 'mock' || !mockLoginAllowed)) {
    sendError(
      res,
      403,
      'MOCK_LOGIN_DISABLED',
      activeProviderId !== 'mock'
        ? 'Mock login is disabled when non-mock provider is active'
        : 'Mock login is disabled in this environment',
      undefined,
      extraHeaders,
    );
    return false;
  }
  if (targetProvider !== activeProviderId) {
    const label = targetProvider === 'feishu' ? 'Feishu' : `Auth provider "${targetProvider}"`;
    sendError(
      res,
      503,
      'AUTH_PROVIDER_UNAVAILABLE',
      `${label} is not active`,
      undefined,
      extraHeaders,
    );
    return false;
  }
  return true;
}
