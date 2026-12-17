import type { AuthorizationPdpMode, CerbosAdapterMode } from '@local-bi/contracts';

export type CerbosRuntimeEnv = 'dev' | 'ops-staging' | 'production';

export interface CerbosRuntimeConfig {
  /** Normalized `CERBOS_MODE` value (`'v3'` by default; `'http'` ONLY when explicitly opted in). */
  readonly mode: CerbosAdapterMode;
  /** Effective platform PDP mode: `'v3'` (built-in default) or `'http'` (external Cerbos adapter). */
  readonly pdpMode: AuthorizationPdpMode;
  /** True ONLY when `CERBOS_MODE=http` is explicitly configured. */
  readonly externalCerbosEnabled: boolean;
  /** Normalized external Cerbos HTTP base URL (from `CERBOS_HTTP_URL` or legacy `CERBOS_ENDPOINT`). */
  readonly endpoint?: string;
  /** Canonical alias for `endpoint` populated when `CERBOS_HTTP_URL` or `CERBOS_ENDPOINT` is set. */
  readonly httpUrl?: string;
  readonly timeoutMs: number;
  readonly runtimeEnv: CerbosRuntimeEnv;
  readonly hasAdminCredentials: boolean;
  // Closure hides Basic Auth credentials from JSON.stringify and structured logging.
  readonly getAdminAuthHeader: () => string | undefined;
}

const DEFAULT_TIMEOUT_MS = 2000;
const VALID_MODES = new Set<CerbosAdapterMode>(['v3', 'disabled', 'local', 'http']);
const VALID_RUNTIME_ENVS = new Set<CerbosRuntimeEnv>(['dev', 'ops-staging', 'production']);

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const num = Number(raw.trim());
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid ${name}: expected a positive integer`);
  }
  return num;
}

function normalizeHttpEndpoint(raw: string, envVarName: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ${envVarName}: must be a valid http(s) URL`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new Error(`Invalid ${envVarName}: protocol must be http or https`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function resolveCerbosConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): CerbosRuntimeConfig {
  const rawMode = (env.CERBOS_MODE ?? 'v3').trim().toLowerCase() || 'v3';
  if (!VALID_MODES.has(rawMode as CerbosAdapterMode)) {
    throw new Error(
      `Invalid CERBOS_MODE "${rawMode}": expected "v3", "disabled", "http", or legacy "local"`,
    );
  }
  const mode = rawMode as CerbosAdapterMode;
  const externalCerbosEnabled = mode === 'http';
  const pdpMode: AuthorizationPdpMode = externalCerbosEnabled ? 'http' : 'v3';

  const rawEnv = (env.CERBOS_RUNTIME_ENV ?? 'dev').trim().toLowerCase() || 'dev';
  if (!VALID_RUNTIME_ENVS.has(rawEnv as CerbosRuntimeEnv)) {
    throw new Error(
      `Invalid CERBOS_RUNTIME_ENV "${rawEnv}": expected "dev", "ops-staging", or "production"`,
    );
  }
  const runtimeEnv = rawEnv as CerbosRuntimeEnv;

  const timeoutMs = parsePositiveInt(env.CERBOS_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 'CERBOS_TIMEOUT_MS');

  const rawHttpUrl = env.CERBOS_HTTP_URL?.trim() ?? '';
  const rawLegacyEndpoint = env.CERBOS_ENDPOINT?.trim() ?? '';
  let endpoint: string | undefined;
  if (rawHttpUrl.length > 0) {
    endpoint = normalizeHttpEndpoint(rawHttpUrl, 'CERBOS_HTTP_URL');
    if (rawLegacyEndpoint.length > 0) {
      // Validate legacy alias too so malformed URLs never hide silently.
      normalizeHttpEndpoint(rawLegacyEndpoint, 'CERBOS_ENDPOINT');
    }
  } else if (rawLegacyEndpoint.length > 0) {
    endpoint = normalizeHttpEndpoint(rawLegacyEndpoint, 'CERBOS_ENDPOINT');
  } else if (externalCerbosEnabled) {
    throw new Error(
      'Missing CERBOS_HTTP_URL (or legacy CERBOS_ENDPOINT): required when CERBOS_MODE=http',
    );
  }

  const adminUser = env.CERBOS_ADMIN_USER?.trim() ?? '';
  const adminPass = env.CERBOS_ADMIN_PASS ?? '';
  if ((adminUser.length > 0 && adminPass.length === 0) || (adminUser.length === 0 && adminPass.length > 0)) {
    throw new Error('Both CERBOS_ADMIN_USER and CERBOS_ADMIN_PASS must be provided together');
  }

  const hasAdminCredentials = adminUser.length > 0 && adminPass.length > 0;
  const cachedAuthHeader = hasAdminCredentials
    ? `Basic ${Buffer.from(`${adminUser}:${adminPass}`, 'utf8').toString('base64')}`
    : undefined;

  return {
    mode,
    pdpMode,
    externalCerbosEnabled,
    ...(endpoint !== undefined ? { endpoint, httpUrl: endpoint } : {}),
    timeoutMs,
    runtimeEnv,
    hasAdminCredentials,
    getAdminAuthHeader: () => cachedAuthHeader,
  };
}
