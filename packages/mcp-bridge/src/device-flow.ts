import { spawn } from 'node:child_process';
import { normalizeServerOrigin, type StoredOriginCredentials } from './credentials.ts';

export const DEFAULT_BRIDGE_CLIENT_ID = 'app-mcp-cli' as const;
export const LEGACY_BRIDGE_CLIENT_ID = 'bi-mcp-cli' as const;
export const DEFAULT_BRIDGE_SCOPE = 'mcp:read offline_access' as const;
export const DEFAULT_BRIDGE_WRITE_SCOPE = 'mcp:read mcp:write offline_access' as const;
export const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code' as const;

export function scopeIncludesWrite(scope?: string | null): boolean {
  if (typeof scope !== 'string') {
    return false;
  }
  return scope
    .trim()
    .split(/\s+/)
    .includes('mcp:write');
}

export function resolveBridgeRequestedScope(input: {
  readonly scope?: string;
  readonly allowWrite?: boolean;
}): string {
  const raw = input.scope?.trim();
  const base = raw && raw.length > 0 ? raw : DEFAULT_BRIDGE_SCOPE;
  if (!input.allowWrite) {
    return base;
  }
  const tokens = base.split(/\s+/).filter((t) => t.length > 0);
  if (!tokens.includes('mcp:write')) {
    const readIdx = tokens.indexOf('mcp:read');
    if (readIdx >= 0) {
      tokens.splice(readIdx + 1, 0, 'mcp:write');
    } else {
      tokens.unshift('mcp:write');
    }
  }
  return tokens.join(' ');
}

export interface DeviceAuthorizationPayload {
  readonly device_code: string;
  readonly user_code: string;
  readonly verification_uri: string;
  readonly verification_uri_complete: string;
  readonly expires_in: number;
  readonly interval: number;
  readonly scope: string;
}

export interface DeviceTokenSuccessPayload {
  readonly access_token: string;
  readonly token_type: 'Bearer';
  readonly expires_in: number;
  readonly scope: string;
  readonly refresh_token: string;
  readonly session_id?: string;
  readonly security_epoch?: number;
}

export type DeviceFlowErrorCode =
  | 'authorization_pending'
  | 'slow_down'
  | 'access_denied'
  | 'expired_token'
  | 'invalid_client'
  | 'invalid_grant'
  | 'invalid_request'
  | 'invalid_scope'
  | 'KILL_SWITCH_ACTIVE'
  | 'MCP_DISABLED'
  | 'LOGIN_NOT_ALLOWED'
  | 'network_error'
  | 'aborted'
  | 'protocol_error';

export class DeviceFlowError extends Error {
  readonly code: DeviceFlowErrorCode;
  readonly statusCode?: number;
  readonly reauthRequired: boolean;

  constructor(
    code: DeviceFlowErrorCode,
    message: string,
    options?: { readonly statusCode?: number; readonly reauthRequired?: boolean },
  ) {
    super(message);
    this.name = 'DeviceFlowError';
    this.code = code;
    this.statusCode = options?.statusCode;
    this.reauthRequired = options?.reauthRequired ?? false;
  }
}

export interface DeviceEndpointPaths {
  readonly deviceAuthorizationEndpoint?: string;
  readonly tokenEndpoint?: string;
  readonly revokeEndpoint?: string;
}

function resolveEndpointUrl(origin: string, endpointPath: string): string {
  const normalizedOrigin = normalizeServerOrigin(origin);
  if (endpointPath.startsWith('http://') || endpointPath.startsWith('https://')) {
    const parsed = new URL(endpointPath);
    if (parsed.origin !== normalizedOrigin) {
      throw new DeviceFlowError(
        'protocol_error',
        `Refusing cross-origin auth endpoint "${parsed.origin}" for server "${normalizedOrigin}"`,
      );
    }
    return parsed.href;
  }
  const normalizedPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  return `${normalizedOrigin}${normalizedPath}`;
}

async function readJsonObjectSafely(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await res.json();
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON error body
  }
  return null;
}

function extractServerError(
  status: number,
  body: Record<string, unknown> | null,
): { readonly code: DeviceFlowErrorCode; readonly message: string; readonly interval?: number } {
  const apiCode = typeof body?.code === 'string' ? body.code : undefined;
  const oauthError = typeof body?.error === 'string' ? body.error : undefined;
  const rawMessage =
    typeof body?.error_description === 'string'
      ? body.error_description
      : typeof body?.message === 'string'
        ? body.message
        : `HTTP ${status}`;
  const interval =
    typeof body?.interval === 'number' && Number.isFinite(body.interval) && body.interval > 0
      ? body.interval
      : undefined;

  if (apiCode === 'KILL_SWITCH_ACTIVE' || apiCode === 'MCP_DISABLED' || apiCode === 'LOGIN_NOT_ALLOWED') {
    return { code: apiCode, message: rawMessage, interval };
  }

  switch (oauthError) {
    case 'authorization_pending':
    case 'slow_down':
    case 'access_denied':
    case 'expired_token':
    case 'invalid_client':
    case 'invalid_grant':
    case 'invalid_request':
    case 'invalid_scope':
      return { code: oauthError, message: rawMessage, interval };
    default:
      return { code: 'protocol_error', message: rawMessage, interval };
  }
}

function normalizeVerificationUri(rawUri: string, origin: string, label: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new DeviceFlowError('protocol_error', `Malformed ${label} in device authorization response`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed, normalizeServerOrigin(origin));
  } catch {
    throw new DeviceFlowError('protocol_error', `Malformed ${label} in device authorization response`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DeviceFlowError(
      'protocol_error',
      `Unsupported ${label} protocol "${parsed.protocol}"; expected http: or https:`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new DeviceFlowError('protocol_error', `${label} must not contain embedded credentials`);
  }
  return parsed.href;
}

export async function requestDeviceCode(input: {
  readonly origin: string;
  readonly clientId?: string;
  readonly scope?: string;
  readonly endpoints?: DeviceEndpointPaths;
  readonly fetchImpl?: typeof fetch;
}): Promise<DeviceAuthorizationPayload> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const clientId = input.clientId?.trim() || DEFAULT_BRIDGE_CLIENT_ID;
  const scope = input.scope?.trim() || DEFAULT_BRIDGE_SCOPE;
  const url = resolveEndpointUrl(
    input.origin,
    input.endpoints?.deviceAuthorizationEndpoint ?? '/api/auth/device/code',
  );

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ client_id: clientId, scope }),
    });
  } catch (err) {
    throw new DeviceFlowError(
      'network_error',
      `Failed to contact device authorization endpoint: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const body = await readJsonObjectSafely(res);
  if (!res.ok || !body) {
    const extracted = extractServerError(res.status, body);
    throw new DeviceFlowError(extracted.code, extracted.message, { statusCode: res.status });
  }

  if (
    typeof body.device_code !== 'string' ||
    typeof body.user_code !== 'string' ||
    typeof body.verification_uri !== 'string' ||
    typeof body.expires_in !== 'number' ||
    typeof body.interval !== 'number'
  ) {
    throw new DeviceFlowError('protocol_error', 'Malformed device authorization response');
  }

  const verificationUri = normalizeVerificationUri(
    body.verification_uri,
    input.origin,
    'verification_uri',
  );
  const rawComplete =
    typeof body.verification_uri_complete === 'string' && body.verification_uri_complete.length > 0
      ? body.verification_uri_complete
      : `${verificationUri}?user_code=${encodeURIComponent(body.user_code)}`;
  const verificationUriComplete = normalizeVerificationUri(
    rawComplete,
    input.origin,
    'verification_uri_complete',
  );

  return {
    device_code: body.device_code,
    user_code: body.user_code,
    verification_uri: verificationUri,
    verification_uri_complete: verificationUriComplete,
    expires_in: body.expires_in,
    interval: Math.max(1, Math.floor(body.interval)),
    scope: typeof body.scope === 'string' && body.scope.length > 0 ? body.scope : scope,
  };
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DeviceFlowError('aborted', 'Device login aborted'));
  }
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(new DeviceFlowError('aborted', 'Device login aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function toStoredCredentials(
  payload: Record<string, unknown>,
  clientId: string,
  fallbackScope: string,
  currentMs: number,
): StoredOriginCredentials {
  if (
    typeof payload.access_token !== 'string' ||
    payload.access_token.length === 0 ||
    typeof payload.refresh_token !== 'string' ||
    payload.refresh_token.length === 0 ||
    typeof payload.expires_in !== 'number' ||
    !Number.isFinite(payload.expires_in) ||
    payload.expires_in <= 0
  ) {
    throw new DeviceFlowError('protocol_error', 'Malformed token response from server');
  }
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAtMs: currentMs + payload.expires_in * 1000,
    scope: typeof payload.scope === 'string' && payload.scope.length > 0 ? payload.scope : fallbackScope,
    clientId,
    ...(typeof payload.session_id === 'string' ? { sessionId: payload.session_id } : {}),
    ...(typeof payload.security_epoch === 'number'
      ? { securityEpoch: payload.security_epoch }
      : {}),
    updatedAt: new Date(currentMs).toISOString(),
  };
}

export async function pollDeviceToken(input: {
  readonly origin: string;
  readonly deviceCode: string;
  readonly clientId?: string;
  readonly scope?: string;
  readonly intervalSec: number;
  readonly expiresInSec: number;
  readonly endpoints?: DeviceEndpointPaths;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly nowMs?: () => number;
  readonly signal?: AbortSignal;
}): Promise<StoredOriginCredentials> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const sleep = input.sleep ?? defaultSleep;
  const nowMs = input.nowMs ?? (() => Date.now());
  const clientId = input.clientId?.trim() || DEFAULT_BRIDGE_CLIENT_ID;
  const fallbackScope = input.scope?.trim() || DEFAULT_BRIDGE_SCOPE;
  const url = resolveEndpointUrl(
    input.origin,
    input.endpoints?.tokenEndpoint ?? '/api/auth/device/token',
  );

  let currentIntervalSec = Math.max(1, Math.floor(input.intervalSec));
  const deadlineMs = nowMs() + Math.max(1, input.expiresInSec) * 1000;

  while (true) {
    if (input.signal?.aborted) {
      throw new DeviceFlowError('aborted', 'Device login aborted');
    }
    if (nowMs() >= deadlineMs) {
      throw new DeviceFlowError('expired_token', 'Device code expired before authorization completed');
    }

    const waitMs = Math.min(currentIntervalSec * 1000, Math.max(1, deadlineMs - nowMs()));
    await sleep(waitMs, input.signal);

    if (input.signal?.aborted) {
      throw new DeviceFlowError('aborted', 'Device login aborted');
    }
    if (nowMs() >= deadlineMs) {
      throw new DeviceFlowError('expired_token', 'Device code expired before authorization completed');
    }

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          grant_type: DEVICE_CODE_GRANT_TYPE,
          device_code: input.deviceCode,
          client_id: clientId,
        }),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (err) {
      if (input.signal?.aborted) {
        throw new DeviceFlowError('aborted', 'Device login aborted');
      }
      throw new DeviceFlowError(
        'network_error',
        `Device token poll failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const body = await readJsonObjectSafely(res);
    if (res.ok && body) {
      return toStoredCredentials(body, clientId, fallbackScope, nowMs());
    }

    const extracted = extractServerError(res.status, body);
    if (extracted.code === 'authorization_pending') {
      if (extracted.interval !== undefined && extracted.interval > currentIntervalSec) {
        currentIntervalSec = Math.floor(extracted.interval);
      }
      continue;
    }
    if (extracted.code === 'slow_down') {
      currentIntervalSec = Math.max(
        currentIntervalSec + 5,
        extracted.interval !== undefined ? Math.floor(extracted.interval) : currentIntervalSec + 5,
      );
      continue;
    }
    throw new DeviceFlowError(extracted.code, extracted.message, { statusCode: res.status });
  }
}

export async function refreshDeviceToken(input: {
  readonly origin: string;
  readonly refreshToken: string;
  readonly clientId: string;
  readonly scope: string;
  readonly endpoints?: DeviceEndpointPaths;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
}): Promise<StoredOriginCredentials> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const nowMs = input.nowMs ?? (() => Date.now());
  const url = resolveEndpointUrl(
    input.origin,
    input.endpoints?.tokenEndpoint ?? '/api/auth/device/token',
  );

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: input.refreshToken,
        client_id: input.clientId,
      }),
    });
  } catch (err) {
    throw new DeviceFlowError(
      'network_error',
      `Failed to refresh access token: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const body = await readJsonObjectSafely(res);
  if (res.ok && body) {
    return toStoredCredentials(body, input.clientId, input.scope, nowMs());
  }

  const extracted = extractServerError(res.status, body);
  const reauthRequired =
    extracted.code === 'invalid_grant' ||
    extracted.code === 'access_denied' ||
    extracted.code === 'invalid_client' ||
    res.status === 401;
  throw new DeviceFlowError(extracted.code, extracted.message, {
    statusCode: res.status,
    reauthRequired,
  });
}

export async function revokeDeviceToken(input: {
  readonly origin: string;
  readonly token: string;
  readonly clientId: string;
  readonly endpoints?: DeviceEndpointPaths;
  readonly fetchImpl?: typeof fetch;
}): Promise<{ readonly ok: boolean; readonly revoked: boolean; readonly status: number }> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const url = resolveEndpointUrl(
    input.origin,
    input.endpoints?.revokeEndpoint ?? '/api/auth/device/revoke',
  );

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      token: input.token,
      client_id: input.clientId,
    }),
  });
  const body = await readJsonObjectSafely(res);
  return {
    ok: res.ok && body?.ok === true,
    revoked: body?.revoked === true,
    status: res.status,
  };
}

export interface BrowserLaunchCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export function buildBrowserLaunchCommand(
  rawUrl: string,
  platform: NodeJS.Platform = process.platform,
): BrowserLaunchCommand | null {
  if (typeof rawUrl !== 'string' || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  const safeHref = parsed.href;
  if (platform === 'darwin') {
    return { command: 'open', args: [safeHref] };
  }
  if (platform === 'win32') {
    // Use rundll32 instead of cmd.exe so query metacharacters (&, |, %) are never shell-parsed.
    return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', safeHref] };
  }
  return { command: 'xdg-open', args: [safeHref] };
}

export function openBrowserUrl(rawUrl: string): boolean {
  const launch = buildBrowserLaunchCommand(rawUrl, process.platform);
  if (!launch) {
    return false;
  }

  try {
    const child = spawn(launch.command, [...launch.args], {
      stdio: 'ignore',
      detached: true,
      shell: false,
    });
    child.on('error', () => {
      // Browser launcher unavailable in headless environment; user can open printed URL manually
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
