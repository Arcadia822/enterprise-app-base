import { randomBytes } from 'node:crypto';
import {
  normalizeAuthProviderId,
  type AuthProviderId,
  type ControlPlaneDriver,
} from '@local-bi/contracts';
import { resolveCerbosConfigFromEnv, type CerbosRuntimeConfig } from '../cerbos/config.ts';
import { resolveDcdnConfigFromEnv, type DcdnRuntimeConfig } from '../dcdn/routing-policy.ts';
import {
  resolveObjectStorageConfigFromEnv,
  type ObjectStorageRuntimeConfig,
} from '../lake/object-storage.ts';
import {
  DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
  deriveEdgeSigningKey,
  MAX_EDGE_SIGNATURE_TTL_SECONDS,
} from './edge-signature.ts';
import {
  DEFAULT_OIDC_SCOPES,
  normalizeOidcScopes,
  type OidcTokenEndpointAuthMethod,
} from './oidc-provider.ts';
import {
  BUILTIN_AUTH_PROVIDER_IDS,
  defaultAuthProviderRegistry,
  type AuthProviderRegistry,
} from './provider-registry.ts';
import { normalizeHttpOrigin, parseHttpRedirectUri } from './request-origin.ts';
import { resolveDomainDatabaseUrlFromEnv } from '../server/domain-db.ts';

export interface FeishuAuthRuntimeConfig {
  readonly appId: string;
  readonly appSecret: string;
  readonly redirectUri: string;
  readonly oauthScopes?: string;
  readonly accountsBaseUrl?: string;
  readonly openApiBaseUrl?: string;
  readonly adminSubjectIds: readonly string[];
  readonly adminEmails: readonly string[];
  readonly userIdType?: 'open_id' | 'union_id';
  readonly eventEncryptKey?: string;
  readonly eventVerificationToken?: string;
  readonly eventMaxTimestampSkewSec?: number;
  readonly httpTimeoutMs?: number;
  readonly contactEnrichmentTimeoutMs?: number;
  readonly orgTreeBackgroundPrewarm?: boolean;
}

export interface OrgSyncRuntimeConfig {
  readonly snapshotPath?: string;
  readonly circuitBreakerMaxRatio: number;
  readonly circuitBreakerMinBaseline: number;
  readonly reconcileIntervalMs: number;
  readonly autoReconcile?: boolean;
}

export interface ControlPlaneRuntimeConfig {
  readonly driver: ControlPlaneDriver;
  readonly pgUrl?: string;
  readonly migrationsDir?: string;
  readonly statePath?: string;
  readonly autoMigrate?: boolean;
}

export interface McpAuthRuntimeConfig {
  readonly allowedClientIds: readonly string[];
  readonly deviceCodeTtlSeconds: number;
  readonly devicePollIntervalSeconds: number;
  readonly jwtTtlSeconds: number;
  readonly sessionTtlSeconds: number;
  readonly verificationBaseUrl?: string;
  readonly maxRowsPerCall: number;
}

export interface OidcAuthRuntimeConfig {
  readonly providerId?: AuthProviderId;
  readonly displayName?: string;
  readonly issuer?: string;
  readonly authorizationEndpoint?: string;
  readonly tokenEndpoint?: string;
  readonly userinfoEndpoint?: string;
  readonly jwksUri?: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly tokenEndpointAuthMethod?: OidcTokenEndpointAuthMethod;
  readonly redirectUri: string;
  readonly scopes: string;
  readonly subjectClaim?: string;
  readonly emailClaim?: string;
  readonly nameClaim?: string;
  readonly avatarClaim?: string;
  readonly departmentClaim?: string;
  readonly requireIdToken?: boolean;
  readonly requireEmailVerified?: boolean;
  readonly adminSubjectIds: readonly string[];
  readonly adminEmails: readonly string[];
}

export interface AuthRuntimeConfig {
  readonly providerId: AuthProviderId;
  readonly allowGuest: boolean;
  readonly allowMockLogin?: boolean;
  readonly sessionSecret: string;
  readonly cookieSecure: boolean;
  readonly allowedOrigins: readonly string[];
  readonly allowSimulateRevoked: boolean;
  readonly jwtTtlSeconds: number;
  readonly sessionTtlSeconds: number;
  readonly edgeSignatureTtlSeconds: number;
  readonly edgeSigningSecret: Buffer;
  readonly adminSubjectIds?: readonly string[];
  readonly adminEmails?: readonly string[];
  readonly feishu?: FeishuAuthRuntimeConfig;
  readonly oidc?: OidcAuthRuntimeConfig;
  readonly orgSync: OrgSyncRuntimeConfig;
  readonly cerbos: CerbosRuntimeConfig;
  readonly controlPlane: ControlPlaneRuntimeConfig;
  readonly mcp: McpAuthRuntimeConfig;
  readonly objectStorage: ObjectStorageRuntimeConfig;
  readonly dcdn?: DcdnRuntimeConfig;
  readonly domainDatabaseUrl?: string;
}

export interface ResolveAuthConfigOptions {
  readonly registry?: AuthProviderRegistry;
}

const MIN_SECRET_BYTES = 32;
const DEFAULT_JWT_TTL_SECONDS = 300;
export const DEFAULT_SESSION_TTL_SECONDS = 604_800;
export const DEFAULT_FEISHU_OAUTH_SCOPES = '';
const DEFAULT_ORG_SYNC_CB_MAX_RATIO = 0.1;
const DEFAULT_ORG_SYNC_CB_MIN_BASELINE = 10;
const DEFAULT_ORG_SYNC_RECONCILE_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_FEISHU_EVENT_MAX_TIMESTAMP_SKEW_SEC = 300;
const DEFAULT_MCP_ALLOWED_CLIENT_IDS: readonly string[] = [
  'app-mcp-cli',
  'bi-mcp-cli',
  'claude-desktop-mcp',
  'local-mcp-agent',
];
const DEFAULT_MCP_DEVICE_CODE_TTL_SECONDS = 600;
const DEFAULT_MCP_DEVICE_POLL_INTERVAL_SECONDS = 5;
const DEFAULT_MCP_JWT_TTL_SECONDS = 900;
const DEFAULT_MCP_SESSION_TTL_SECONDS = 2_592_000;
const DEFAULT_MCP_MAX_ROWS_PER_CALL = 200;
const MAX_MCP_ROWS_PER_CALL = 1000;

function parseBooleanFlag(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function parseNonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const num = Number(raw.trim());
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`Invalid ${name}: expected a non-negative integer`);
  }
  return num;
}

function parseOptionalBooleanFlag(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') {
    return true;
  }
  if (normalized === '0' || normalized === 'false') {
    return false;
  }
  throw new Error(`Invalid ${name}: expected "true", "false", "1", or "0"`);
}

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

function parseUnitRatio(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const num = Number(raw.trim());
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    throw new Error(`Invalid ${name}: expected a number between 0 and 1`);
  }
  return num;
}

function parseFeishuUserIdType(raw: string | undefined): 'open_id' | 'union_id' {
  const normalized = (raw ?? 'union_id').trim().toLowerCase() || 'union_id';
  if (normalized !== 'open_id' && normalized !== 'union_id') {
    throw new Error(`Invalid FEISHU_USER_ID_TYPE "${normalized}": expected "open_id" or "union_id"`);
  }
  return normalized;
}

export function normalizeFeishuOAuthScopes(raw: string | undefined): string {
  if (typeof raw !== 'string') {
    return DEFAULT_FEISHU_OAUTH_SCOPES;
  }
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of raw.trim().split(/\s+/)) {
    if (token.length > 0 && !seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  }
  return tokens.length > 0 ? tokens.join(' ') : DEFAULT_FEISHU_OAUTH_SCOPES;
}

function resolveOrgSyncConfig(env: Record<string, string | undefined>): OrgSyncRuntimeConfig {
  const autoReconcile = parseOptionalBooleanFlag(
    env.ORG_SYNC_AUTO_RECONCILE,
    'ORG_SYNC_AUTO_RECONCILE',
  );
  return {
    snapshotPath: env.ORG_SYNC_SNAPSHOT_PATH?.trim() || undefined,
    circuitBreakerMaxRatio: parseUnitRatio(
      env.ORG_SYNC_CB_MAX_RATIO,
      DEFAULT_ORG_SYNC_CB_MAX_RATIO,
      'ORG_SYNC_CB_MAX_RATIO',
    ),
    circuitBreakerMinBaseline: parsePositiveInt(
      env.ORG_SYNC_CB_MIN_BASELINE,
      DEFAULT_ORG_SYNC_CB_MIN_BASELINE,
      'ORG_SYNC_CB_MIN_BASELINE',
    ),
    reconcileIntervalMs: parseNonNegativeInt(
      env.ORG_SYNC_RECONCILE_INTERVAL_MS,
      DEFAULT_ORG_SYNC_RECONCILE_INTERVAL_MS,
      'ORG_SYNC_RECONCILE_INTERVAL_MS',
    ),
    ...(autoReconcile !== undefined ? { autoReconcile } : {}),
  };
}

function resolveControlPlaneConfig(
  env: Record<string, string | undefined>,
): ControlPlaneRuntimeConfig {
  const rawDriver = (env.CONTROL_PLANE_DRIVER ?? 'memory').trim().toLowerCase() || 'memory';
  if (rawDriver !== 'memory' && rawDriver !== 'file' && rawDriver !== 'postgres') {
    throw new Error(
      `Invalid CONTROL_PLANE_DRIVER "${rawDriver}": expected "memory", "file", or "postgres"`,
    );
  }
  const driver: ControlPlaneDriver = rawDriver;
  const rawPgUrl =
    env.CONTROL_PLANE_PG_URL?.trim() ||
    (driver === 'postgres' ? env.DATABASE_URL?.trim() : '') ||
    '';

  if (driver === 'postgres' && !rawPgUrl) {
    throw new Error('CONTROL_PLANE_DRIVER=postgres requires CONTROL_PLANE_PG_URL or DATABASE_URL');
  }

  let pgUrl: string | undefined;
  if (rawPgUrl.length > 0) {
    let parsed: URL;
    try {
      parsed = new URL(rawPgUrl);
    } catch {
      throw new Error(
        'Invalid CONTROL_PLANE_PG_URL: expected a valid postgres:// or postgresql:// URL',
      );
    }
    if ((parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') || !parsed.host) {
      throw new Error(
        'Invalid CONTROL_PLANE_PG_URL: protocol must be postgres:// or postgresql://',
      );
    }
    pgUrl = rawPgUrl;
  }

  const migrationsDir = env.CONTROL_PLANE_MIGRATIONS_DIR?.trim() || undefined;
  const rawStatePath = env.CONTROL_PLANE_STATE_PATH;
  if (rawStatePath !== undefined && rawStatePath.includes('\0')) {
    throw new Error('Invalid CONTROL_PLANE_STATE_PATH: NUL bytes are not allowed');
  }
  const statePath = rawStatePath?.trim() || undefined;
  const autoMigrate = parseOptionalBooleanFlag(
    env.CONTROL_PLANE_AUTO_MIGRATE,
    'CONTROL_PLANE_AUTO_MIGRATE',
  );
  return {
    driver,
    ...(pgUrl !== undefined ? { pgUrl } : {}),
    ...(migrationsDir !== undefined ? { migrationsDir } : {}),
    ...(statePath !== undefined ? { statePath } : {}),
    ...(autoMigrate !== undefined ? { autoMigrate } : {}),
  };
}

function parseAllowedOrigins(raw: string | undefined): readonly string[] {
  if (!raw || raw.trim() === '') {
    return [];
  }
  const seen = new Set<string>();
  const origins: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const normalized = normalizeHttpOrigin(trimmed);
    if (!normalized) {
      throw new Error(`Invalid entry in AUTH_ALLOWED_ORIGINS: ${trimmed}`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      origins.push(normalized);
    }
  }
  return origins;
}

function parseCsvList(raw: string | undefined): readonly string[] {
  if (!raw || raw.trim() === '') {
    return [];
  }
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseLowercaseCsvList(raw: string | undefined): readonly string[] {
  if (!raw || raw.trim() === '') {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const normalized = part.trim().toLowerCase();
    if (normalized.length > 0 && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function parseMcpAllowedClientIds(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw === '') {
    return [...DEFAULT_MCP_ALLOWED_CLIENT_IDS];
  }
  const seen = new Set<string>();
  const clientIds: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      throw new Error('Invalid MCP_ALLOWED_CLIENT_IDS: empty client ID entries are not allowed');
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      clientIds.push(trimmed);
    }
  }
  return clientIds;
}

function parseOptionalHttpUrl(raw: string | undefined, name: string): string | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${name}: expected a valid http(s) URL`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new Error(`Invalid ${name}: protocol must be http:// or https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${name}: credentials are not allowed in verification URL`);
  }
  return trimmed.replace(/\/+$/, '');
}

function resolveMcpAuthConfig(env: Record<string, string | undefined>): McpAuthRuntimeConfig {
  const maxRowsPerCall = parsePositiveInt(
    env.MCP_MAX_ROWS_PER_CALL,
    DEFAULT_MCP_MAX_ROWS_PER_CALL,
    'MCP_MAX_ROWS_PER_CALL',
  );
  if (maxRowsPerCall > MAX_MCP_ROWS_PER_CALL) {
    throw new Error(
      `Invalid MCP_MAX_ROWS_PER_CALL: expected an integer <= ${MAX_MCP_ROWS_PER_CALL}`,
    );
  }
  const verificationBaseUrl = parseOptionalHttpUrl(
    env.MCP_VERIFICATION_BASE_URL,
    'MCP_VERIFICATION_BASE_URL',
  );
  return {
    allowedClientIds: parseMcpAllowedClientIds(env.MCP_ALLOWED_CLIENT_IDS),
    deviceCodeTtlSeconds: parsePositiveInt(
      env.MCP_DEVICE_CODE_TTL_SECONDS,
      DEFAULT_MCP_DEVICE_CODE_TTL_SECONDS,
      'MCP_DEVICE_CODE_TTL_SECONDS',
    ),
    devicePollIntervalSeconds: parsePositiveInt(
      env.MCP_DEVICE_POLL_INTERVAL_SECONDS,
      DEFAULT_MCP_DEVICE_POLL_INTERVAL_SECONDS,
      'MCP_DEVICE_POLL_INTERVAL_SECONDS',
    ),
    jwtTtlSeconds: parsePositiveInt(
      env.MCP_JWT_TTL_SECONDS,
      DEFAULT_MCP_JWT_TTL_SECONDS,
      'MCP_JWT_TTL_SECONDS',
    ),
    sessionTtlSeconds: parsePositiveInt(
      env.MCP_SESSION_TTL_SECONDS,
      DEFAULT_MCP_SESSION_TTL_SECONDS,
      'MCP_SESSION_TTL_SECONDS',
    ),
    ...(verificationBaseUrl !== undefined ? { verificationBaseUrl } : {}),
    maxRowsPerCall,
  };
}

function mergeUniqueCsvLists(...raws: readonly (string | undefined)[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of raws) {
    for (const item of parseCsvList(raw)) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function mergeUniqueLowercaseCsvLists(
  ...raws: readonly (string | undefined)[]
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of raws) {
    for (const item of parseLowercaseCsvList(raw)) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

export function resolvePlatformAdminSubjectIdsFromEnv(
  env: Record<string, string | undefined>,
): readonly string[] {
  return mergeUniqueCsvLists(
    env.PLATFORM_ADMIN_SUBJECT_IDS,
    env.FEISHU_ADMIN_SUBJECT_IDS,
    env.FEISHU_ADMIN_OPEN_IDS,
  );
}

export function resolvePlatformAdminEmailsFromEnv(
  env: Record<string, string | undefined>,
): readonly string[] {
  return mergeUniqueLowercaseCsvLists(
    env.PLATFORM_ADMIN_EMAILS,
    env.FEISHU_ADMIN_EMAILS,
  );
}

function parseOidcEndpointUrl(raw: string | undefined, name: string): string | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${name}: expected a valid http(s) URL`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new Error(`Invalid ${name}: protocol must be http:// or https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${name}: credentials are not allowed`);
  }
  return trimmed;
}

function parseOidcTokenEndpointAuthMethod(
  raw: string | undefined,
): OidcTokenEndpointAuthMethod | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized !== 'client_secret_post' &&
    normalized !== 'client_secret_basic' &&
    normalized !== 'none'
  ) {
    throw new Error(
      `Invalid OIDC_TOKEN_AUTH_METHOD "${normalized}": expected "client_secret_post", "client_secret_basic", or "none"`,
    );
  }
  return normalized;
}

export function resolveAuthConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  options?: ResolveAuthConfigOptions,
): AuthRuntimeConfig {
  const rawProvider = (env.AUTH_PROVIDER ?? 'mock').trim().toLowerCase() || 'mock';
  const normalizedProvider = normalizeAuthProviderId(rawProvider);
  const registry = options?.registry ?? defaultAuthProviderRegistry;
  if (
    !normalizedProvider ||
    (!BUILTIN_AUTH_PROVIDER_IDS.has(normalizedProvider) && !registry.has(normalizedProvider))
  ) {
    throw new Error(
      `Unsupported AUTH_PROVIDER "${rawProvider}": expected "mock", "feishu", "oidc", or a registered provider`,
    );
  }
  const providerId: AuthProviderId = normalizedProvider;
  const nodeEnv = (env.NODE_ENV ?? 'development').trim().toLowerCase();
  const rawSecret = env.AUTH_SESSION_SECRET?.trim() ?? '';
  const secretBytes = Buffer.byteLength(rawSecret, 'utf8');
  const cerbos = resolveCerbosConfigFromEnv(env);
  const controlPlane = resolveControlPlaneConfig(env);
  const mcp = resolveMcpAuthConfig(env);
  const objectStorage = resolveObjectStorageConfigFromEnv(env);
  const dcdn = resolveDcdnConfigFromEnv(env);
  const domainDatabaseUrl = resolveDomainDatabaseUrlFromEnv(env);
  const adminSubjectIds = resolvePlatformAdminSubjectIdsFromEnv(env);
  const adminEmails = resolvePlatformAdminEmailsFromEnv(env);
  const edgeSignatureTtlSeconds = parsePositiveInt(
    env.EDGE_SIGNATURE_TTL_SECONDS,
    DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
    'EDGE_SIGNATURE_TTL_SECONDS',
  );
  if (edgeSignatureTtlSeconds > MAX_EDGE_SIGNATURE_TTL_SECONDS) {
    throw new Error(
      `Invalid EDGE_SIGNATURE_TTL_SECONDS: expected an integer <= ${MAX_EDGE_SIGNATURE_TTL_SECONDS}`,
    );
  }
  const rawEdgeSecret = env.AUTH_EDGE_SIGNING_SECRET?.trim() ?? '';

  if (providerId === 'feishu') {
    const appId = env.FEISHU_APP_ID?.trim() ?? '';
    const appSecret = env.FEISHU_APP_SECRET?.trim() ?? '';
    if (!appId) {
      throw new Error('AUTH_PROVIDER=feishu requires non-empty FEISHU_APP_ID');
    }
    if (!appSecret) {
      throw new Error('AUTH_PROVIDER=feishu requires non-empty FEISHU_APP_SECRET');
    }
    if (secretBytes < MIN_SECRET_BYTES) {
      throw new Error(
        `AUTH_PROVIDER=feishu requires AUTH_SESSION_SECRET of at least ${MIN_SECRET_BYTES} bytes`,
      );
    }

    const redirectUri =
      env.FEISHU_REDIRECT_URI !== undefined
        ? env.FEISHU_REDIRECT_URI.trim()
        : 'http://localhost:3000/api/auth/feishu/callback';
    if (!redirectUri) {
      throw new Error('AUTH_PROVIDER=feishu requires non-empty FEISHU_REDIRECT_URI');
    }
    if (!parseHttpRedirectUri(redirectUri)) {
      throw new Error('Invalid FEISHU_REDIRECT_URI: expected a valid http(s) URL without credentials, query, or fragment');
    }

    return {
      providerId,
      allowGuest: false,
      allowMockLogin: false,
      sessionSecret: rawSecret,
      cookieSecure: parseBooleanFlag(env.COOKIE_SECURE),
      allowedOrigins: parseAllowedOrigins(env.AUTH_ALLOWED_ORIGINS),
      allowSimulateRevoked: parseBooleanFlag(env.ALLOW_SIMULATE_REVOKED),
      jwtTtlSeconds: parsePositiveInt(
        env.AUTH_JWT_TTL_SECONDS,
        DEFAULT_JWT_TTL_SECONDS,
        'AUTH_JWT_TTL_SECONDS',
      ),
      sessionTtlSeconds: parsePositiveInt(
        env.AUTH_SESSION_TTL_SECONDS,
        DEFAULT_SESSION_TTL_SECONDS,
        'AUTH_SESSION_TTL_SECONDS',
      ),
      edgeSignatureTtlSeconds,
      edgeSigningSecret: deriveEdgeSigningKey(rawSecret, rawEdgeSecret || undefined),
      adminSubjectIds,
      adminEmails,
      feishu: {
        appId,
        appSecret,
        redirectUri,
        oauthScopes: normalizeFeishuOAuthScopes(env.FEISHU_OAUTH_SCOPES),
        accountsBaseUrl: env.FEISHU_ACCOUNTS_BASE_URL?.trim() || undefined,
        openApiBaseUrl: env.FEISHU_OPEN_API_BASE_URL?.trim() || undefined,
        adminSubjectIds,
        adminEmails,
        userIdType: parseFeishuUserIdType(env.FEISHU_USER_ID_TYPE),
        httpTimeoutMs: parsePositiveInt(
          env.FEISHU_HTTP_TIMEOUT_MS,
          6000,
          'FEISHU_HTTP_TIMEOUT_MS',
        ),
        contactEnrichmentTimeoutMs: parsePositiveInt(
          env.FEISHU_CONTACT_ENRICHMENT_TIMEOUT_MS,
          3000,
          'FEISHU_CONTACT_ENRICHMENT_TIMEOUT_MS',
        ),
        orgTreeBackgroundPrewarm:
          parseOptionalBooleanFlag(
            env.FEISHU_ORG_TREE_BACKGROUND_PREWARM,
            'FEISHU_ORG_TREE_BACKGROUND_PREWARM',
          ) ?? true,
        ...(env.FEISHU_EVENT_ENCRYPT_KEY?.trim()
          ? { eventEncryptKey: env.FEISHU_EVENT_ENCRYPT_KEY.trim() }
          : {}),
        ...(env.FEISHU_EVENT_VERIFICATION_TOKEN?.trim()
          ? { eventVerificationToken: env.FEISHU_EVENT_VERIFICATION_TOKEN.trim() }
          : {}),
        eventMaxTimestampSkewSec: parsePositiveInt(
          env.FEISHU_EVENT_MAX_TIMESTAMP_SKEW_SEC,
          DEFAULT_FEISHU_EVENT_MAX_TIMESTAMP_SKEW_SEC,
          'FEISHU_EVENT_MAX_TIMESTAMP_SKEW_SEC',
        ),
      },
      orgSync: resolveOrgSyncConfig(env),
      cerbos,
      controlPlane,
      mcp,
      objectStorage,
      dcdn,
      ...(domainDatabaseUrl !== undefined ? { domainDatabaseUrl } : {}),
    };
  }

  if (providerId === 'oidc') {
    const clientId = env.OIDC_CLIENT_ID?.trim() ?? '';
    const clientSecret = env.OIDC_CLIENT_SECRET?.trim() || undefined;
    if (!clientId) {
      throw new Error('AUTH_PROVIDER=oidc requires non-empty OIDC_CLIENT_ID');
    }
    if (secretBytes < MIN_SECRET_BYTES) {
      throw new Error(
        `AUTH_PROVIDER=oidc requires AUTH_SESSION_SECRET of at least ${MIN_SECRET_BYTES} bytes`,
      );
    }

    const issuer = parseOidcEndpointUrl(env.OIDC_ISSUER, 'OIDC_ISSUER');
    const authorizationEndpoint = parseOidcEndpointUrl(
      env.OIDC_AUTHORIZATION_ENDPOINT,
      'OIDC_AUTHORIZATION_ENDPOINT',
    );
    const tokenEndpoint = parseOidcEndpointUrl(env.OIDC_TOKEN_ENDPOINT, 'OIDC_TOKEN_ENDPOINT');
    const userinfoEndpoint = parseOidcEndpointUrl(
      env.OIDC_USERINFO_ENDPOINT,
      'OIDC_USERINFO_ENDPOINT',
    );
    const jwksUri = parseOidcEndpointUrl(env.OIDC_JWKS_URI, 'OIDC_JWKS_URI');

    const requireIdToken = parseOptionalBooleanFlag(
      env.OIDC_REQUIRE_ID_TOKEN,
      'OIDC_REQUIRE_ID_TOKEN',
    );
    const requireEmailVerified = parseOptionalBooleanFlag(
      env.OIDC_REQUIRE_EMAIL_VERIFIED,
      'OIDC_REQUIRE_EMAIL_VERIFIED',
    );
    const effectiveRequireIdToken = requireIdToken !== false;

    if (!issuer && effectiveRequireIdToken) {
      throw new Error(
        'AUTH_PROVIDER=oidc requires OIDC_ISSUER when OIDC_REQUIRE_ID_TOKEN is enabled (set OIDC_REQUIRE_ID_TOKEN=false to opt out)',
      );
    }
    if (!issuer && (!authorizationEndpoint || !tokenEndpoint)) {
      throw new Error(
        'AUTH_PROVIDER=oidc requires OIDC_ISSUER or both OIDC_AUTHORIZATION_ENDPOINT and OIDC_TOKEN_ENDPOINT',
      );
    }

    const redirectUri =
      env.OIDC_REDIRECT_URI !== undefined
        ? env.OIDC_REDIRECT_URI.trim()
        : 'http://localhost:3000/api/auth/oidc/callback';
    if (!redirectUri) {
      throw new Error('AUTH_PROVIDER=oidc requires non-empty OIDC_REDIRECT_URI');
    }
    if (!parseHttpRedirectUri(redirectUri)) {
      throw new Error(
        'Invalid OIDC_REDIRECT_URI: expected a valid http(s) URL without credentials, query, or fragment',
      );
    }

    const tokenEndpointAuthMethod = parseOidcTokenEndpointAuthMethod(env.OIDC_TOKEN_AUTH_METHOD);

    return {
      providerId,
      allowGuest: false,
      allowMockLogin: false,
      sessionSecret: rawSecret,
      cookieSecure: parseBooleanFlag(env.COOKIE_SECURE),
      allowedOrigins: parseAllowedOrigins(env.AUTH_ALLOWED_ORIGINS),
      allowSimulateRevoked: parseBooleanFlag(env.ALLOW_SIMULATE_REVOKED),
      jwtTtlSeconds: parsePositiveInt(
        env.AUTH_JWT_TTL_SECONDS,
        DEFAULT_JWT_TTL_SECONDS,
        'AUTH_JWT_TTL_SECONDS',
      ),
      sessionTtlSeconds: parsePositiveInt(
        env.AUTH_SESSION_TTL_SECONDS,
        DEFAULT_SESSION_TTL_SECONDS,
        'AUTH_SESSION_TTL_SECONDS',
      ),
      edgeSignatureTtlSeconds,
      edgeSigningSecret: deriveEdgeSigningKey(rawSecret, rawEdgeSecret || undefined),
      adminSubjectIds,
      adminEmails,
      oidc: {
        providerId,
        ...(env.OIDC_DISPLAY_NAME?.trim() ? { displayName: env.OIDC_DISPLAY_NAME.trim() } : {}),
        ...(issuer ? { issuer } : {}),
        ...(authorizationEndpoint ? { authorizationEndpoint } : {}),
        ...(tokenEndpoint ? { tokenEndpoint } : {}),
        ...(userinfoEndpoint ? { userinfoEndpoint } : {}),
        ...(jwksUri ? { jwksUri } : {}),
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
        redirectUri,
        scopes: normalizeOidcScopes(env.OIDC_SCOPES ?? DEFAULT_OIDC_SCOPES),
        ...(env.OIDC_SUBJECT_CLAIM?.trim() ? { subjectClaim: env.OIDC_SUBJECT_CLAIM.trim() } : {}),
        ...(env.OIDC_EMAIL_CLAIM?.trim() ? { emailClaim: env.OIDC_EMAIL_CLAIM.trim() } : {}),
        ...(env.OIDC_NAME_CLAIM?.trim() ? { nameClaim: env.OIDC_NAME_CLAIM.trim() } : {}),
        ...(env.OIDC_AVATAR_CLAIM?.trim() ? { avatarClaim: env.OIDC_AVATAR_CLAIM.trim() } : {}),
        ...(env.OIDC_DEPARTMENT_CLAIM?.trim()
          ? { departmentClaim: env.OIDC_DEPARTMENT_CLAIM.trim() }
          : {}),
        ...(requireIdToken !== undefined ? { requireIdToken } : {}),
        ...(requireEmailVerified !== undefined ? { requireEmailVerified } : {}),
        adminSubjectIds,
        adminEmails,
      },
      orgSync: resolveOrgSyncConfig(env),
      cerbos,
      controlPlane,
      mcp,
      objectStorage,
      dcdn,
      ...(domainDatabaseUrl !== undefined ? { domainDatabaseUrl } : {}),
    };
  }

  if (providerId !== 'mock' && secretBytes < MIN_SECRET_BYTES) {
    throw new Error(
      `AUTH_PROVIDER=${providerId} requires AUTH_SESSION_SECRET of at least ${MIN_SECRET_BYTES} bytes`,
    );
  }

  if (nodeEnv === 'production' && secretBytes < MIN_SECRET_BYTES) {
    throw new Error(
      `NODE_ENV=production requires AUTH_SESSION_SECRET of at least ${MIN_SECRET_BYTES} bytes`,
    );
  }
  if (rawSecret.length > 0 && secretBytes < MIN_SECRET_BYTES) {
    throw new Error(
      `AUTH_SESSION_SECRET must be at least ${MIN_SECRET_BYTES} bytes when provided`,
    );
  }

  const sessionSecret = rawSecret || randomBytes(32).toString('base64url');
  const isProdOrVercel = nodeEnv === 'production' || parseBooleanFlag(env.VERCEL);
  const rawAllowMockLogin = env.AUTH_ALLOW_MOCK_LOGIN?.trim();
  const allowMockLogin =
    providerId !== 'mock'
      ? false
      : rawAllowMockLogin !== undefined && rawAllowMockLogin.length > 0
        ? parseBooleanFlag(rawAllowMockLogin)
        : !isProdOrVercel;

  return {
    providerId,
    allowGuest: false,
    allowMockLogin,
    sessionSecret,
    cookieSecure: parseBooleanFlag(env.COOKIE_SECURE),
    allowedOrigins: parseAllowedOrigins(env.AUTH_ALLOWED_ORIGINS),
    allowSimulateRevoked: parseBooleanFlag(env.ALLOW_SIMULATE_REVOKED),
    jwtTtlSeconds: parsePositiveInt(
      env.AUTH_JWT_TTL_SECONDS,
      DEFAULT_JWT_TTL_SECONDS,
      'AUTH_JWT_TTL_SECONDS',
    ),
    sessionTtlSeconds: parsePositiveInt(
      env.AUTH_SESSION_TTL_SECONDS,
      DEFAULT_SESSION_TTL_SECONDS,
      'AUTH_SESSION_TTL_SECONDS',
    ),
    edgeSignatureTtlSeconds,
    edgeSigningSecret: deriveEdgeSigningKey(sessionSecret, rawEdgeSecret || undefined),
    adminSubjectIds,
    adminEmails,
    orgSync: resolveOrgSyncConfig(env),
    cerbos,
    controlPlane,
    mcp,
    objectStorage,
    dcdn,
    ...(domainDatabaseUrl !== undefined ? { domainDatabaseUrl } : {}),
  };
}
