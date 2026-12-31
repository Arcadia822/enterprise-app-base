import {
  CredentialsFileStore,
  normalizeServerOrigin,
  type StoredOriginCredentials,
} from './credentials.ts';
import {
  DEFAULT_BRIDGE_CLIENT_ID,
  DEFAULT_BRIDGE_SCOPE,
  DeviceFlowError,
  openBrowserUrl,
  pollDeviceToken,
  refreshDeviceToken,
  requestDeviceCode,
  revokeDeviceToken,
  scopeIncludesWrite,
  type DeviceAuthorizationPayload,
  type DeviceEndpointPaths,
} from './device-flow.ts';

export const DEFAULT_REFRESH_SKEW_MS = 60_000;

export interface TokenManagerOptions {
  readonly origin: string;
  readonly store: CredentialsFileStore;
  readonly clientId?: string;
  readonly scope?: string;
  readonly refreshSkewMs?: number;
  readonly endpoints?: DeviceEndpointPaths;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly nowMs?: () => number;
  readonly openBrowser?: (url: string) => boolean;
  readonly log?: (line: string) => void;
}

export interface PerformLoginOptions {
  readonly noOpen?: boolean;
  readonly signal?: AbortSignal;
  readonly endpoints?: DeviceEndpointPaths;
  readonly onDeviceCode?: (payload: DeviceAuthorizationPayload) => void;
}

export class TokenManager {
  readonly origin: string;
  readonly store: CredentialsFileStore;
  readonly clientId: string;
  readonly scope: string;
  private readonly refreshSkewMs: number;
  private readonly endpoints?: DeviceEndpointPaths;
  private readonly fetchImpl?: typeof fetch;
  private readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly nowMs: () => number;
  private readonly openBrowser: (url: string) => boolean;
  private readonly log: (line: string) => void;

  private cached: StoredOriginCredentials | null = null;
  private inFlightRefresh: Promise<StoredOriginCredentials | null> | null = null;
  private inFlightLogin: Promise<StoredOriginCredentials> | null = null;

  constructor(options: TokenManagerOptions) {
    this.origin = normalizeServerOrigin(options.origin);
    this.store = options.store;
    this.clientId = options.clientId?.trim() || DEFAULT_BRIDGE_CLIENT_ID;
    this.scope = options.scope?.trim() || DEFAULT_BRIDGE_SCOPE;
    this.refreshSkewMs = Math.max(0, options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS);
    this.endpoints = options.endpoints;
    this.fetchImpl = options.fetchImpl;
    this.sleep = options.sleep;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.openBrowser = options.openBrowser ?? openBrowserUrl;
    this.log = options.log ?? ((line: string) => {
      process.stderr.write(`${line}\n`);
    });
  }

  async loadStoredCredentials(): Promise<StoredOriginCredentials | null> {
    const fromDisk = await this.store.load(this.origin);
    this.cached = fromDisk;
    return fromDisk;
  }

  private isNearExpiry(creds: StoredOriginCredentials): boolean {
    return creds.expiresAtMs - this.nowMs() <= this.refreshSkewMs;
  }

  async getValidAccessToken(endpoints?: DeviceEndpointPaths): Promise<StoredOriginCredentials | null> {
    const current = this.cached ?? (await this.loadStoredCredentials());
    if (!current) {
      return null;
    }
    if (scopeIncludesWrite(this.scope) && !scopeIncludesWrite(current.scope)) {
      this.log(
        `Cached credentials for ${this.origin} only grant "${current.scope}" while "mcp:write" was requested; re-authentication required (run \`app-mcp-bridge login --url ${this.origin} --allow-write\`).`,
      );
      return null;
    }
    if (!this.isNearExpiry(current)) {
      return current;
    }
    return this.runSingleFlightRefresh(current.accessToken, endpoints);
  }

  async refreshAfterUnauthorized(
    failedAccessToken: string,
    endpoints?: DeviceEndpointPaths,
  ): Promise<StoredOriginCredentials | null> {
    return this.runSingleFlightRefresh(failedAccessToken, endpoints);
  }

  private async runSingleFlightRefresh(
    triggerAccessToken: string,
    endpoints?: DeviceEndpointPaths,
  ): Promise<StoredOriginCredentials | null> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const task = (async (): Promise<StoredOriginCredentials | null> => {
      const latest = (await this.store.load(this.origin)) ?? this.cached;
      if (!latest) {
        this.cached = null;
        return null;
      }
      // Another caller already rotated credentials while this request was in flight.
      if (latest.accessToken !== triggerAccessToken && !this.isNearExpiry(latest)) {
        this.cached = latest;
        return latest;
      }

      try {
        const refreshed = await refreshDeviceToken({
          origin: this.origin,
          refreshToken: latest.refreshToken,
          clientId: latest.clientId || this.clientId,
          scope: latest.scope || this.scope,
          endpoints: endpoints ?? this.endpoints,
          fetchImpl: this.fetchImpl,
          nowMs: this.nowMs,
        });
        await this.store.save(this.origin, refreshed);
        this.cached = refreshed;
        return refreshed;
      } catch (err) {
        if (err instanceof DeviceFlowError) {
          if (err.reauthRequired) {
            this.cached = null;
            await this.store.remove(this.origin);
            return null;
          }
          throw err;
        }
        throw err;
      }
    })().finally(() => {
      if (this.inFlightRefresh === task) {
        this.inFlightRefresh = null;
      }
    });

    this.inFlightRefresh = task;
    return task;
  }

  async login(options?: PerformLoginOptions): Promise<StoredOriginCredentials> {
    if (this.inFlightLogin) {
      return this.inFlightLogin;
    }

    const task = (async (): Promise<StoredOriginCredentials> => {
      const effectiveEndpoints = options?.endpoints ?? this.endpoints;
      const authz = await requestDeviceCode({
        origin: this.origin,
        clientId: this.clientId,
        scope: this.scope,
        endpoints: effectiveEndpoints,
        fetchImpl: this.fetchImpl,
      });

      options?.onDeviceCode?.(authz);

      this.log('');
      this.log('MCP Device Authorization / 设备授权登录');
      this.log(`  Server:   ${this.origin}`);
      this.log(`  Code:     ${authz.user_code}`);
      this.log(`  URL:      ${authz.verification_uri_complete}`);
      this.log(`  Expires:  ${authz.expires_in}s`);
      this.log('');

      if (!options?.noOpen) {
        const opened = this.openBrowser(authz.verification_uri_complete);
        if (opened) {
          this.log('Opened authorization URL in your browser. Waiting for approval...');
        } else {
          this.log('Open the authorization URL above in your browser to approve this device.');
        }
      } else {
        this.log('Browser launch skipped (--no-open). Open the URL above to approve this device.');
      }

      const credentials = await pollDeviceToken({
        origin: this.origin,
        deviceCode: authz.device_code,
        clientId: this.clientId,
        scope: authz.scope,
        intervalSec: authz.interval,
        expiresInSec: authz.expires_in,
        endpoints: effectiveEndpoints,
        fetchImpl: this.fetchImpl,
        sleep: this.sleep,
        nowMs: this.nowMs,
        signal: options?.signal,
      });

      await this.store.save(this.origin, credentials);
      this.cached = credentials;
      this.log(`Authorization succeeded for ${this.origin} (scope: ${credentials.scope}).`);
      return credentials;
    })().finally(() => {
      if (this.inFlightLogin === task) {
        this.inFlightLogin = null;
      }
    });

    this.inFlightLogin = task;
    return task;
  }

  async logout(): Promise<{
    readonly hadLocalCredentials: boolean;
    readonly remoteRevoked: boolean;
    readonly remoteError?: string;
  }> {
    const existing = await this.store.load(this.origin);
    this.cached = null;
    if (!existing) {
      return { hadLocalCredentials: false, remoteRevoked: false };
    }

    let remoteRevoked = false;
    let remoteError: string | undefined;
    try {
      const result = await revokeDeviceToken({
        origin: this.origin,
        token: existing.refreshToken || existing.accessToken,
        clientId: existing.clientId || this.clientId,
        endpoints: this.endpoints,
        fetchImpl: this.fetchImpl,
      });
      remoteRevoked = result.revoked;
      if (!result.ok) {
        remoteError = `Remote revoke returned HTTP ${result.status}`;
      }
    } catch (err) {
      remoteError = err instanceof Error ? err.message : String(err);
    }

    await this.store.remove(this.origin);
    return {
      hadLocalCredentials: true,
      remoteRevoked,
      ...(remoteError !== undefined ? { remoteError } : {}),
    };
  }
}
