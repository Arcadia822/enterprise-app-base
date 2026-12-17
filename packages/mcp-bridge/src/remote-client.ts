import { normalizeServerOrigin } from './credentials.ts';
import { DeviceFlowError, type DeviceEndpointPaths } from './device-flow.ts';
import type { TokenManager } from './token-manager.ts';

export const BRIDGE_MCP_PROTOCOL_VERSION = '2025-03-26' as const;

export interface DiscoveredDeviceAuth {
  readonly deviceAuthorizationEndpoint?: string;
  readonly tokenEndpoint?: string;
  readonly verificationUri?: string;
  readonly wwwAuthenticate?: string;
  readonly code?: string;
  readonly message?: string;
}

export type RemoteMcpCallResult =
  | {
      readonly kind: 'response';
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly kind: 'accepted';
    }
  | {
      readonly kind: 'unauthorized';
      readonly discovery: DiscoveredDeviceAuth;
    }
  | {
      readonly kind: 'forbidden';
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: 'http_error';
      readonly status: number;
      readonly message: string;
    };

export interface RemoteMcpProbeResult {
  readonly reachable: boolean;
  readonly authenticated: boolean;
  readonly status?: number;
  readonly code?: string;
  readonly message?: string;
  readonly discovery?: DiscoveredDeviceAuth;
}

function parseJsonObjectSafely(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON payload
  }
  return null;
}

function extractDiscovery(res: Response, body: Record<string, unknown> | null): DiscoveredDeviceAuth {
  const wwwAuthenticate = res.headers.get('www-authenticate') ?? undefined;
  return {
    ...(typeof body?.device_authorization_endpoint === 'string'
      ? { deviceAuthorizationEndpoint: body.device_authorization_endpoint }
      : {}),
    ...(typeof body?.token_endpoint === 'string'
      ? { tokenEndpoint: body.token_endpoint }
      : {}),
    ...(typeof body?.verification_uri === 'string'
      ? { verificationUri: body.verification_uri }
      : {}),
    ...(wwwAuthenticate ? { wwwAuthenticate } : {}),
    ...(typeof body?.code === 'string' ? { code: body.code } : {}),
    ...(typeof body?.message === 'string' ? { message: body.message } : {}),
  };
}

function discoveryToEndpoints(discovery: DiscoveredDeviceAuth): DeviceEndpointPaths {
  return {
    ...(discovery.deviceAuthorizationEndpoint
      ? { deviceAuthorizationEndpoint: discovery.deviceAuthorizationEndpoint }
      : {}),
    ...(discovery.tokenEndpoint ? { tokenEndpoint: discovery.tokenEndpoint } : {}),
  };
}

export class RemoteMcpClient {
  readonly origin: string;
  readonly endpointUrl: string;
  private readonly tokenManager: TokenManager;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    readonly origin: string;
    readonly tokenManager: TokenManager;
    readonly fetchImpl?: typeof fetch;
  }) {
    this.origin = normalizeServerOrigin(options.origin);
    this.endpointUrl = `${this.origin}/mcp`;
    this.tokenManager = options.tokenManager;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private async postJsonRpc(
    message: Record<string, unknown>,
    accessToken?: string,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      'mcp-protocol-version': BRIDGE_MCP_PROTOCOL_VERSION,
    };
    if (accessToken) {
      headers.authorization = `Bearer ${accessToken}`;
    }
    return this.fetchImpl(this.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
    });
  }

  async send(
    message: Record<string, unknown>,
    options?: { readonly skipDiscovery?: boolean },
  ): Promise<RemoteMcpCallResult> {
    let creds;
    try {
      creds = await this.tokenManager.getValidAccessToken();
    } catch (err) {
      if (
        err instanceof DeviceFlowError &&
        (err.code === 'KILL_SWITCH_ACTIVE' ||
          err.code === 'MCP_DISABLED' ||
          err.code === 'LOGIN_NOT_ALLOWED')
      ) {
        return { kind: 'forbidden', code: err.code, message: err.message };
      }
      throw err;
    }

    if (!creds) {
      const discovery = options?.skipDiscovery
        ? {
            deviceAuthorizationEndpoint: '/api/auth/device/code',
            tokenEndpoint: '/api/auth/device/token',
            verificationUri: '/device',
          }
        : await this.discoverUnauthorized();
      return { kind: 'unauthorized', discovery };
    }

    let res = await this.postJsonRpc(message, creds.accessToken);
    if (res.status === 401) {
      const firstBody = parseJsonObjectSafely(await res.text());
      const firstDiscovery = extractDiscovery(res, firstBody);
      let refreshed;
      try {
        refreshed = await this.tokenManager.refreshAfterUnauthorized(
          creds.accessToken,
          discoveryToEndpoints(firstDiscovery),
        );
      } catch (err) {
        if (
          err instanceof DeviceFlowError &&
          (err.code === 'KILL_SWITCH_ACTIVE' ||
            err.code === 'MCP_DISABLED' ||
            err.code === 'LOGIN_NOT_ALLOWED')
        ) {
          return { kind: 'forbidden', code: err.code, message: err.message };
        }
        throw err;
      }

      if (!refreshed) {
        return { kind: 'unauthorized', discovery: firstDiscovery };
      }
      res = await this.postJsonRpc(message, refreshed.accessToken);
      if (res.status === 401) {
        const retryBody = parseJsonObjectSafely(await res.text());
        return { kind: 'unauthorized', discovery: extractDiscovery(res, retryBody) };
      }
    }

    if (res.status === 202 || res.status === 204) {
      return { kind: 'accepted' };
    }

    const body = parseJsonObjectSafely(await res.text());
    if (res.status === 403) {
      return {
        kind: 'forbidden',
        code: typeof body?.code === 'string' ? body.code : 'FORBIDDEN',
        message: typeof body?.message === 'string' ? body.message : 'MCP access forbidden',
      };
    }

    if (body && body.jsonrpc === '2.0') {
      return { kind: 'response', payload: body };
    }

    if (!res.ok) {
      return {
        kind: 'http_error',
        status: res.status,
        message:
          typeof body?.message === 'string'
            ? body.message
            : `Remote MCP server returned HTTP ${res.status}`,
      };
    }

    return {
      kind: 'http_error',
      status: res.status,
      message: 'Remote MCP server returned a non-JSON-RPC response',
    };
  }

  async discoverUnauthorized(): Promise<DiscoveredDeviceAuth> {
    try {
      const res = await this.postJsonRpc({
        jsonrpc: '2.0',
        id: 'discovery-probe',
        method: 'ping',
      });
      const body = parseJsonObjectSafely(await res.text());
      return extractDiscovery(res, body);
    } catch {
      return {
        deviceAuthorizationEndpoint: '/api/auth/device/code',
        tokenEndpoint: '/api/auth/device/token',
        verificationUri: '/device',
      };
    }
  }

  async probeStatus(): Promise<RemoteMcpProbeResult> {
    try {
      const outcome = await this.send({
        jsonrpc: '2.0',
        id: 'status-ping',
        method: 'ping',
      });
      if (outcome.kind === 'response' && !('error' in outcome.payload)) {
        return { reachable: true, authenticated: true, status: 200 };
      }
      if (outcome.kind === 'unauthorized') {
        return {
          reachable: true,
          authenticated: false,
          status: 401,
          code: outcome.discovery.code ?? 'AUTH_REQUIRED',
          message: outcome.discovery.message ?? 'Authentication required',
          discovery: outcome.discovery,
        };
      }
      if (outcome.kind === 'forbidden') {
        return {
          reachable: true,
          authenticated: false,
          status: 403,
          code: outcome.code,
          message: outcome.message,
        };
      }
      if (outcome.kind === 'http_error') {
        return {
          reachable: true,
          authenticated: false,
          status: outcome.status,
          message: outcome.message,
        };
      }
      return { reachable: true, authenticated: true, status: 200 };
    } catch (err) {
      return {
        reachable: false,
        authenticated: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
