import {
  constants as cryptoConstants,
  createPublicKey,
  timingSafeEqual,
  verify as cryptoVerify,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import {
  normalizeAuthProviderId,
  type AuthProviderId,
  type AuthUserIdentity,
  type AuthorizeUrlParams,
  type PlatformRole,
} from '@local-bi/contracts';
import type {
  AuthCodeExchangeOptions,
  AuthExchangeResult,
  ServerIdentityOrgProvider,
} from './provider-types.ts';
import { parseHttpRedirectUri } from './request-origin.ts';
import type { SessionStore, UpstreamTokenRecord } from './session-store.ts';

export const DEFAULT_OIDC_SCOPES = 'openid profile email';
const DEFAULT_OIDC_UPSTREAM_EXPIRES_IN_SEC = 3600;
const DEFAULT_OIDC_CLOCK_SKEW_SEC = 60;
const DEFAULT_OIDC_JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_OIDC_DISCOVERY_CACHE_TTL_MS = 15 * 60 * 1000;
const ROOT_DEPT_ID = 'dept_root';

export type OidcTokenEndpointAuthMethod =
  | 'client_secret_post'
  | 'client_secret_basic'
  | 'none';

export type OidcAuthErrorCode =
  | 'OIDC_AUTH_CODE_REJECTED'
  | 'OIDC_TOKEN_INVALID'
  | 'OIDC_DISCOVERY_FAILED'
  | 'OIDC_USERINFO_FAILED';

export class OidcAuthError extends Error {
  readonly code: OidcAuthErrorCode;

  constructor(code: OidcAuthErrorCode, message: string) {
    super(message);
    this.name = 'OidcAuthError';
    this.code = code;
  }
}

export interface OidcProviderConfig {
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
  readonly scopes?: string;
  readonly subjectClaim?: string;
  readonly emailClaim?: string;
  readonly nameClaim?: string;
  readonly avatarClaim?: string;
  readonly departmentClaim?: string;
  readonly requireIdToken?: boolean;
  /** Require positive `email_verified === true` before trusting email claims (defaults to true, fail-closed). */
  readonly requireEmailVerified?: boolean;
  readonly adminSubjectIds?: readonly string[];
  readonly adminEmails?: readonly string[];
  readonly clockSkewSec?: number;
  readonly jwksCacheTtlMs?: number;
  readonly discoveryCacheTtlMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly isSynthetic?: boolean;
}

export interface OidcDiscoveryDocument {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly userinfo_endpoint?: string;
  readonly jwks_uri?: string;
}

export interface OidcIdentityProvider extends ServerIdentityOrgProvider {
  readonly providerId: AuthProviderId;
  readonly clientId: string;
  resolveDiscovery(forceRefresh?: boolean): Promise<ResolvedOidcEndpoints>;
  refreshUpstreamToken(
    sessionId: string,
    sessionStore: SessionStore,
    nowMs?: number,
  ): Promise<UpstreamTokenRecord>;
}

export interface ResolvedOidcEndpoints {
  readonly issuer?: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly userinfoEndpoint?: string;
  readonly jwksUri?: string;
}

interface OidcTokenResponse {
  readonly error?: string;
  readonly error_description?: string;
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly id_token?: string;
  readonly token_type?: string;
  readonly expires_in?: number | string;
}

interface JwkEntry extends JsonWebKey {
  readonly kid?: string;
  readonly use?: string;
  readonly alg?: string;
  readonly key_ops?: readonly string[];
}

interface JwksResponse {
  readonly keys?: readonly JwkEntry[];
}

interface ParsedJwt {
  readonly header: Readonly<Record<string, unknown>>;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly signingInput: string;
  readonly signature: Buffer;
}

interface CachedDiscovery {
  readonly endpoints: ResolvedOidcEndpoints;
  readonly expiresAtMs: number;
}

interface CachedJwks {
  readonly keys: readonly JwkEntry[];
  readonly expiresAtMs: number;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

function assertValidEndpointUrl(raw: string, fieldName: string): string {
  const trimmed = nonEmptyString(raw);
  if (!trimmed) {
    throw new Error(`OIDC provider configuration error: missing ${fieldName}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`OIDC provider configuration error: invalid ${fieldName}`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new Error(`OIDC provider configuration error: ${fieldName} must use http(s)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`OIDC provider configuration error: credentials are not allowed in ${fieldName}`);
  }
  return trimmed;
}

function validateOptionalEndpointUrl(
  raw: string | undefined,
  fieldName: string,
): string | undefined {
  const trimmed = nonEmptyString(raw);
  if (!trimmed) {
    return undefined;
  }
  return assertValidEndpointUrl(trimmed, fieldName);
}

export function normalizeOidcScopes(raw: string | undefined): string {
  const source = typeof raw === 'string' && raw.trim().length > 0 ? raw : DEFAULT_OIDC_SCOPES;
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of source.trim().split(/\s+/)) {
    if (token.length > 0 && !seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  }
  if (!seen.has('openid')) {
    tokens.unshift('openid');
  }
  return tokens.join(' ');
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function decodeBase64UrlJson(segment: string, label: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new OidcAuthError('OIDC_TOKEN_INVALID', `OIDC id_token ${label} is not valid base64url`);
  }
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new OidcAuthError('OIDC_TOKEN_INVALID', `OIDC id_token ${label} is malformed JSON`);
  }
}

function parseJwt(token: string): ParsedJwt {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token must be a 3-segment JWS');
  }
  const [headerSeg, payloadSeg, sigSeg] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(sigSeg)) {
    throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token signature is not valid base64url');
  }
  const header = decodeBase64UrlJson(headerSeg, 'header');
  const payload = decodeBase64UrlJson(payloadSeg, 'payload');
  const signature = Buffer.from(sigSeg, 'base64url');
  if (signature.length === 0) {
    throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token signature is empty');
  }
  return {
    header,
    payload,
    signingInput: `${headerSeg}.${payloadSeg}`,
    signature,
  };
}

interface JwsVerifySpec {
  readonly algorithm: string | null;
  readonly keyType: 'RSA' | 'EC' | 'OKP';
  readonly padding?: number;
  readonly saltLength?: number;
  readonly dsaEncoding?: 'ieee-p1363';
  readonly allowedCrvs?: readonly string[];
}

const SUPPORTED_JWS_ALGS: Readonly<Record<string, JwsVerifySpec>> = {
  RS256: { algorithm: 'RSA-SHA256', keyType: 'RSA' },
  RS384: { algorithm: 'RSA-SHA384', keyType: 'RSA' },
  RS512: { algorithm: 'RSA-SHA512', keyType: 'RSA' },
  PS256: {
    algorithm: 'RSA-SHA256',
    keyType: 'RSA',
    padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
    saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
  },
  PS384: {
    algorithm: 'RSA-SHA384',
    keyType: 'RSA',
    padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
    saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
  },
  PS512: {
    algorithm: 'RSA-SHA512',
    keyType: 'RSA',
    padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
    saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
  },
  ES256: { algorithm: 'sha256', keyType: 'EC', dsaEncoding: 'ieee-p1363', allowedCrvs: ['P-256'] },
  ES384: { algorithm: 'sha384', keyType: 'EC', dsaEncoding: 'ieee-p1363', allowedCrvs: ['P-384'] },
  ES512: { algorithm: 'sha512', keyType: 'EC', dsaEncoding: 'ieee-p1363', allowedCrvs: ['P-521'] },
  EdDSA: { algorithm: null, keyType: 'OKP', allowedCrvs: ['Ed25519', 'Ed448'] },
};

function jwkMatchesHeader(
  jwk: JwkEntry,
  alg: string,
  kid: string | undefined,
  spec: JwsVerifySpec,
): boolean {
  if (jwk.kty !== spec.keyType) {
    return false;
  }
  if (spec.allowedCrvs) {
    if (typeof jwk.crv !== 'string' || !spec.allowedCrvs.includes(jwk.crv)) {
      return false;
    }
  }
  if (jwk.use !== undefined && jwk.use !== 'sig') {
    return false;
  }
  if (Array.isArray(jwk.key_ops) && !jwk.key_ops.includes('verify')) {
    return false;
  }
  if (jwk.alg !== undefined && jwk.alg !== alg) {
    return false;
  }
  if (kid !== undefined && jwk.kid !== kid) {
    return false;
  }
  return true;
}

function verifyJwtSignatureWithKey(
  parsed: ParsedJwt,
  alg: string,
  spec: JwsVerifySpec,
  jwk: JwkEntry,
): boolean {
  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    return false;
  }
  const data = Buffer.from(parsed.signingInput, 'utf8');
  try {
    if (alg === 'EdDSA') {
      return cryptoVerify(null, data, publicKey, parsed.signature);
    }
    return cryptoVerify(
      spec.algorithm,
      data,
      {
        key: publicKey,
        ...(spec.padding !== undefined ? { padding: spec.padding } : {}),
        ...(spec.saltLength !== undefined ? { saltLength: spec.saltLength } : {}),
        ...(spec.dsaEncoding !== undefined ? { dsaEncoding: spec.dsaEncoding } : {}),
      },
      parsed.signature,
    );
  } catch {
    return false;
  }
}

function parseExpiresInSec(raw: unknown): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim().length > 0
        ? Number(raw.trim())
        : Number.NaN;
  return Number.isFinite(num) && num > 0 ? num : DEFAULT_OIDC_UPSTREAM_EXPIRES_IN_SEC;
}

function readClaimString(
  claims: Readonly<Record<string, unknown>>,
  claimName: string,
): string | undefined {
  return nonEmptyString(claims[claimName]);
}

function isExplicitlyVerified(value: unknown): boolean {
  return value === true;
}

function isExplicitlyUnverified(value: unknown): boolean {
  if (value === false || value === 0) {
    return true;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'false' || normalized === '0';
  }
  return false;
}

export function createOidcIdentityProvider(config: OidcProviderConfig): OidcIdentityProvider {
  const normalizedProviderId = normalizeAuthProviderId(config.providerId ?? 'oidc');
  if (!normalizedProviderId) {
    throw new Error('OIDC provider configuration error: invalid providerId');
  }
  const providerId: AuthProviderId = normalizedProviderId;
  const normalizedClientId = nonEmptyString(config.clientId);
  if (!normalizedClientId) {
    throw new Error('OIDC provider configuration error: missing clientId');
  }
  const clientId: string = normalizedClientId;
  const clientSecret = nonEmptyString(config.clientSecret);
  const tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod =
    config.tokenEndpointAuthMethod ?? (clientSecret ? 'client_secret_post' : 'none');
  if (tokenEndpointAuthMethod !== 'none' && !clientSecret) {
    throw new Error(
      `OIDC provider configuration error: tokenEndpointAuthMethod="${tokenEndpointAuthMethod}" requires clientSecret`,
    );
  }

  const rawRedirectUri = nonEmptyString(config.redirectUri);
  const parsedRedirectUri = rawRedirectUri ? parseHttpRedirectUri(rawRedirectUri) : null;
  if (!parsedRedirectUri) {
    throw new Error('OIDC provider configuration error: invalid redirectUri');
  }
  const defaultRedirectUri = parsedRedirectUri;

  const configuredIssuer = validateOptionalEndpointUrl(config.issuer, 'issuer');
  const configuredAuthEndpoint = validateOptionalEndpointUrl(
    config.authorizationEndpoint,
    'authorizationEndpoint',
  );
  const configuredTokenEndpoint = validateOptionalEndpointUrl(
    config.tokenEndpoint,
    'tokenEndpoint',
  );
  const configuredUserinfoEndpoint = validateOptionalEndpointUrl(
    config.userinfoEndpoint,
    'userinfoEndpoint',
  );
  const configuredJwksUri = validateOptionalEndpointUrl(config.jwksUri, 'jwksUri');

  if (!configuredIssuer && (!configuredAuthEndpoint || !configuredTokenEndpoint)) {
    throw new Error(
      'OIDC provider configuration error: issuer or both authorizationEndpoint and tokenEndpoint are required',
    );
  }

  const displayName = nonEmptyString(config.displayName);
  const scopes = normalizeOidcScopes(config.scopes);
  const subjectClaim = nonEmptyString(config.subjectClaim) ?? 'sub';
  const emailClaim = nonEmptyString(config.emailClaim) ?? 'email';
  const nameClaim = nonEmptyString(config.nameClaim) ?? 'name';
  const avatarClaim = nonEmptyString(config.avatarClaim) ?? 'picture';
  const departmentClaim = nonEmptyString(config.departmentClaim);
  const requireIdToken = config.requireIdToken !== false;
  const requireEmailVerified = config.requireEmailVerified !== false;
  if (requireIdToken && !configuredIssuer) {
    throw new Error(
      'OIDC provider configuration error: issuer is required when requireIdToken is enabled',
    );
  }
  const clockSkewSec =
    typeof config.clockSkewSec === 'number' &&
    Number.isFinite(config.clockSkewSec) &&
    config.clockSkewSec >= 0
      ? config.clockSkewSec
      : DEFAULT_OIDC_CLOCK_SKEW_SEC;
  const jwksCacheTtlMs =
    typeof config.jwksCacheTtlMs === 'number' &&
    Number.isFinite(config.jwksCacheTtlMs) &&
    config.jwksCacheTtlMs >= 0
      ? config.jwksCacheTtlMs
      : DEFAULT_OIDC_JWKS_CACHE_TTL_MS;
  const discoveryCacheTtlMs =
    typeof config.discoveryCacheTtlMs === 'number' &&
    Number.isFinite(config.discoveryCacheTtlMs) &&
    config.discoveryCacheTtlMs >= 0
      ? config.discoveryCacheTtlMs
      : DEFAULT_OIDC_DISCOVERY_CACHE_TTL_MS;

  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const nowMs = config.nowMs ?? (() => Date.now());
  const isSynthetic = config.isSynthetic === true;

  const adminSubjects = new Set(
    (config.adminSubjectIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
  );
  const adminEmails = new Set(
    (config.adminEmails ?? [])
      .map((email) => email.trim().toLowerCase())
      .filter((email) => email.length > 0),
  );

  let cachedDiscovery: CachedDiscovery | null = null;
  let inFlightDiscovery: Promise<ResolvedOidcEndpoints> | null = null;
  let cachedJwks: CachedJwks | null = null;
  let inFlightJwks: Promise<readonly JwkEntry[]> | null = null;
  const inFlightRefreshes = new Map<string, Promise<UpstreamTokenRecord>>();

  const prefix = `${providerId}:`;

  function resolveRolesForUser(
    subjectCandidates: readonly unknown[],
    verifiedEmails: readonly unknown[] = [],
  ): readonly PlatformRole[] {
    for (const raw of subjectCandidates) {
      const id = nonEmptyString(raw);
      if (!id) {
        continue;
      }
      if (adminSubjects.has(id) || adminSubjects.has(`${prefix}${id}`)) {
        return ['platform_admin'];
      }
      if (id.startsWith(prefix) && adminSubjects.has(id.slice(prefix.length))) {
        return ['platform_admin'];
      }
    }
    for (const rawEmail of verifiedEmails) {
      const email = nonEmptyString(rawEmail)?.toLowerCase();
      if (email && adminEmails.has(email)) {
        return ['platform_admin'];
      }
    }
    return ['platform_user'];
  }

  function isConfiguredAdmin(identity: {
    readonly externalSubjectId?: string;
    readonly userId?: string;
    readonly email?: string;
  }): boolean {
    return resolveRolesForUser(
      [identity.externalSubjectId, identity.userId],
      [identity.email],
    ).includes('platform_admin');
  }

  function hasExplicitCoreEndpoints(): boolean {
    return Boolean(configuredAuthEndpoint && configuredTokenEndpoint);
  }

  async function resolveDiscovery(forceRefresh = false): Promise<ResolvedOidcEndpoints> {
    const needsDiscoveryFetch =
      Boolean(configuredIssuer) &&
      (!configuredAuthEndpoint ||
        !configuredTokenEndpoint ||
        (requireIdToken && !configuredJwksUri) ||
        (!configuredJwksUri && !configuredUserinfoEndpoint));

    if (!needsDiscoveryFetch && hasExplicitCoreEndpoints()) {
      return {
        ...(configuredIssuer ? { issuer: configuredIssuer } : {}),
        authorizationEndpoint: configuredAuthEndpoint!,
        tokenEndpoint: configuredTokenEndpoint!,
        ...(configuredUserinfoEndpoint ? { userinfoEndpoint: configuredUserinfoEndpoint } : {}),
        ...(configuredJwksUri ? { jwksUri: configuredJwksUri } : {}),
      };
    }

    const currentMs = nowMs();
    if (!forceRefresh && cachedDiscovery && cachedDiscovery.expiresAtMs > currentMs) {
      return cachedDiscovery.endpoints;
    }
    if (!forceRefresh && inFlightDiscovery) {
      return inFlightDiscovery;
    }

    const issuerBase = configuredIssuer;
    if (!issuerBase) {
      throw new OidcAuthError(
        'OIDC_DISCOVERY_FAILED',
        'OIDC issuer is required for OpenID Connect discovery',
      );
    }

    const discoveryUrl = `${stripTrailingSlashes(issuerBase)}/.well-known/openid-configuration`;
    const task = (async (): Promise<ResolvedOidcEndpoints> => {
      let res: Response;
      try {
        res = await fetchImpl(discoveryUrl, {
          method: 'GET',
          headers: { accept: 'application/json' },
        });
      } catch (err) {
        throw new OidcAuthError(
          'OIDC_DISCOVERY_FAILED',
          `OIDC discovery fetch failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!res.ok) {
        throw new OidcAuthError(
          'OIDC_DISCOVERY_FAILED',
          `OIDC discovery failed with HTTP ${res.status}`,
        );
      }
      let raw: unknown;
      try {
        raw = await res.json();
      } catch {
        throw new OidcAuthError('OIDC_DISCOVERY_FAILED', 'OIDC discovery returned malformed JSON');
      }
      if (!isPlainRecord(raw)) {
        throw new OidcAuthError('OIDC_DISCOVERY_FAILED', 'OIDC discovery document must be an object');
      }
      const doc = raw as Partial<OidcDiscoveryDocument>;
      const discoveredIssuer = validateOptionalEndpointUrl(doc.issuer, 'discovery.issuer');
      if (!discoveredIssuer) {
        throw new OidcAuthError('OIDC_DISCOVERY_FAILED', 'OIDC discovery document missing issuer');
      }
      if (stripTrailingSlashes(discoveredIssuer) !== stripTrailingSlashes(issuerBase)) {
        throw new OidcAuthError(
          'OIDC_DISCOVERY_FAILED',
          `OIDC discovery issuer mismatch: expected "${issuerBase}", got "${discoveredIssuer}"`,
        );
      }

      const authorizationEndpoint =
        configuredAuthEndpoint ??
        validateOptionalEndpointUrl(doc.authorization_endpoint, 'discovery.authorization_endpoint');
      const tokenEndpoint =
        configuredTokenEndpoint ??
        validateOptionalEndpointUrl(doc.token_endpoint, 'discovery.token_endpoint');
      const userinfoEndpoint =
        configuredUserinfoEndpoint ??
        validateOptionalEndpointUrl(doc.userinfo_endpoint, 'discovery.userinfo_endpoint');
      const jwksUri =
        configuredJwksUri ??
        validateOptionalEndpointUrl(doc.jwks_uri, 'discovery.jwks_uri');

      if (!authorizationEndpoint || !tokenEndpoint) {
        throw new OidcAuthError(
          'OIDC_DISCOVERY_FAILED',
          'OIDC discovery document missing authorization_endpoint or token_endpoint',
        );
      }

      const endpoints: ResolvedOidcEndpoints = {
        issuer: discoveredIssuer,
        authorizationEndpoint,
        tokenEndpoint,
        ...(userinfoEndpoint ? { userinfoEndpoint } : {}),
        ...(jwksUri ? { jwksUri } : {}),
      };

      if (discoveryCacheTtlMs > 0) {
        cachedDiscovery = {
          endpoints,
          expiresAtMs: nowMs() + discoveryCacheTtlMs,
        };
      }
      return endpoints;
    })().finally(() => {
      if (inFlightDiscovery === task) {
        inFlightDiscovery = null;
      }
    });

    inFlightDiscovery = task;
    return task;
  }

  function formatAuthorizeUrl(authorizationEndpoint: string, params: AuthorizeUrlParams): string {
    const url = new URL(authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', params.redirectUri || defaultRedirectUri);
    url.searchParams.set('scope', scopes);
    url.searchParams.set('state', params.state);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    if (params.nonce) {
      url.searchParams.set('nonce', params.nonce);
    }
    if (params.prompt) {
      url.searchParams.set('prompt', params.prompt);
    }
    return url.toString();
  }

  function buildAuthorizeUrl(params: AuthorizeUrlParams): string {
    const endpoint = configuredAuthEndpoint ?? cachedDiscovery?.endpoints.authorizationEndpoint;
    if (!endpoint) {
      throw new OidcAuthError(
        'OIDC_DISCOVERY_FAILED',
        'OIDC authorizationEndpoint is not yet resolved; use buildAuthorizeUrlAsync() or configure OIDC_AUTHORIZATION_ENDPOINT',
      );
    }
    return formatAuthorizeUrl(endpoint, params);
  }

  async function buildAuthorizeUrlAsync(params: AuthorizeUrlParams): Promise<string> {
    const endpoints = await resolveDiscovery();
    return formatAuthorizeUrl(endpoints.authorizationEndpoint, params);
  }

  async function fetchJwks(
    jwksUri: string,
    forceRefresh = false,
  ): Promise<{ readonly keys: readonly JwkEntry[]; readonly fromCache: boolean }> {
    const currentMs = nowMs();
    if (!forceRefresh && cachedJwks && cachedJwks.expiresAtMs > currentMs) {
      return { keys: cachedJwks.keys, fromCache: true };
    }
    if (!forceRefresh && inFlightJwks) {
      const keys = await inFlightJwks;
      return { keys, fromCache: false };
    }

    const task = (async (): Promise<readonly JwkEntry[]> => {
      let res: Response;
      try {
        res = await fetchImpl(jwksUri, {
          method: 'GET',
          headers: { accept: 'application/json' },
        });
      } catch (err) {
        throw new OidcAuthError(
          'OIDC_TOKEN_INVALID',
          `OIDC JWKS fetch failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!res.ok) {
        throw new OidcAuthError(
          'OIDC_TOKEN_INVALID',
          `OIDC JWKS request failed with HTTP ${res.status}`,
        );
      }
      let raw: unknown;
      try {
        raw = await res.json();
      } catch {
        throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC JWKS returned malformed JSON');
      }
      const parsed = raw as Partial<JwksResponse>;
      if (!isPlainRecord(parsed) || !Array.isArray(parsed.keys)) {
        throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC JWKS response missing keys array');
      }
      const keys = parsed.keys.filter((k): k is JwkEntry => isPlainRecord(k));
      if (jwksCacheTtlMs > 0) {
        cachedJwks = {
          keys,
          expiresAtMs: nowMs() + jwksCacheTtlMs,
        };
      }
      return keys;
    })().finally(() => {
      if (inFlightJwks === task) {
        inFlightJwks = null;
      }
    });

    inFlightJwks = task;
    const keys = await task;
    return { keys, fromCache: false };
  }

  async function verifyIdToken(
    idToken: string,
    endpoints: ResolvedOidcEndpoints,
    expectedNonce?: string,
  ): Promise<Readonly<Record<string, unknown>>> {
    if (!endpoints.jwksUri) {
      throw new OidcAuthError(
        'OIDC_TOKEN_INVALID',
        'OIDC jwks_uri is required to verify id_token signature',
      );
    }

    const parsed = parseJwt(idToken);
    const alg = nonEmptyString(parsed.header.alg);
    if (!alg || alg.toLowerCase() === 'none' || !Object.hasOwn(SUPPORTED_JWS_ALGS, alg)) {
      throw new OidcAuthError(
        'OIDC_TOKEN_INVALID',
        `Unsupported or disallowed OIDC id_token algorithm: ${alg ?? 'missing'}`,
      );
    }
    const spec = SUPPORTED_JWS_ALGS[alg]!;
    const kid = nonEmptyString(parsed.header.kid);

    const tryVerify = (keys: readonly JwkEntry[]): boolean => {
      const candidates = keys.filter((k) => jwkMatchesHeader(k, alg, kid, spec));
      for (const jwk of candidates) {
        if (verifyJwtSignatureWithKey(parsed, alg, spec, jwk)) {
          return true;
        }
      }
      return false;
    };

    const initialJwks = await fetchJwks(endpoints.jwksUri, false);
    let verified = tryVerify(initialJwks.keys);
    if (!verified && initialJwks.fromCache) {
      const refreshedJwks = await fetchJwks(endpoints.jwksUri, true);
      verified = tryVerify(refreshedJwks.keys);
    }
    if (!verified) {
      throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token signature verification failed');
    }

    const claims = parsed.payload;
    const nowSec = Math.floor(nowMs() / 1000);

    const expectedIssuer = endpoints.issuer ?? configuredIssuer;
    if (!expectedIssuer) {
      throw new OidcAuthError(
        'OIDC_TOKEN_INVALID',
        'OIDC issuer is required to verify id_token iss claim',
      );
    }
    const tokenIss = nonEmptyString(claims.iss);
    if (!tokenIss || stripTrailingSlashes(tokenIss) !== stripTrailingSlashes(expectedIssuer)) {
      throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token issuer (iss) mismatch');
    }

    const aud = claims.aud;
    let audMatches = false;
    let multiAud = false;
    if (typeof aud === 'string') {
      audMatches = aud === clientId;
    } else if (Array.isArray(aud)) {
      const audList = aud.filter((item): item is string => typeof item === 'string');
      audMatches = audList.includes(clientId);
      multiAud = audList.length > 1;
    }
    if (!audMatches) {
      throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token audience (aud) mismatch');
    }
    if (multiAud) {
      const azp = nonEmptyString(claims.azp);
      if (azp !== clientId) {
        throw new OidcAuthError(
          'OIDC_TOKEN_INVALID',
          'OIDC id_token authorized party (azp) must match client_id for multi-audience token',
        );
      }
    }

    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) {
      throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token missing valid exp claim');
    }
    if (claims.exp + clockSkewSec <= nowSec) {
      throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token has expired');
    }

    if (claims.nbf !== undefined) {
      if (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf)) {
        throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token has invalid nbf claim');
      }
      if (claims.nbf - clockSkewSec > nowSec) {
        throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token is not yet valid (nbf)');
      }
    }

    if (expectedNonce !== undefined) {
      const tokenNonce = nonEmptyString(claims.nonce);
      if (!tokenNonce || !safeEqualStrings(tokenNonce, expectedNonce)) {
        throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token nonce mismatch');
      }
    }

    const sub = nonEmptyString(claims.sub);
    if (!sub) {
      throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC id_token missing sub claim');
    }

    return claims;
  }

  async function fetchUserinfo(
    userinfoEndpoint: string,
    accessToken: string,
  ): Promise<Readonly<Record<string, unknown>>> {
    let res: Response;
    try {
      res = await fetchImpl(userinfoEndpoint, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: 'application/json',
        },
      });
    } catch (err) {
      throw new OidcAuthError(
        'OIDC_USERINFO_FAILED',
        `OIDC userinfo request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      throw new OidcAuthError(
        'OIDC_USERINFO_FAILED',
        `OIDC userinfo request failed with HTTP ${res.status}`,
      );
    }
    let raw: unknown;
    try {
      raw = await res.json();
    } catch {
      throw new OidcAuthError('OIDC_USERINFO_FAILED', 'OIDC userinfo returned malformed JSON');
    }
    if (!isPlainRecord(raw)) {
      throw new OidcAuthError('OIDC_USERINFO_FAILED', 'OIDC userinfo response must be an object');
    }
    return raw;
  }

  function buildTokenRequestInit(params: URLSearchParams): RequestInit {
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    if (tokenEndpointAuthMethod === 'client_secret_basic' && clientSecret) {
      const encoded = Buffer.from(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
        'utf8',
      ).toString('base64');
      headers.authorization = `Basic ${encoded}`;
    } else {
      params.set('client_id', clientId);
      if (tokenEndpointAuthMethod === 'client_secret_post' && clientSecret) {
        params.set('client_secret', clientSecret);
      }
    }
    return {
      method: 'POST',
      headers,
      body: params.toString(),
    };
  }

  async function exchangeAuthCodeForSession(
    code: string,
    redirectUri?: string,
    codeVerifier?: string,
    options?: AuthCodeExchangeOptions,
  ): Promise<AuthExchangeResult> {
    const trimmedCode = nonEmptyString(code);
    if (!trimmedCode) {
      throw new OidcAuthError('OIDC_AUTH_CODE_REJECTED', 'OIDC authorization code is required');
    }

    const endpoints = await resolveDiscovery();
    const effectiveRedirectUri = nonEmptyString(redirectUri) ?? defaultRedirectUri;

    const form = new URLSearchParams();
    form.set('grant_type', 'authorization_code');
    form.set('code', trimmedCode);
    form.set('redirect_uri', effectiveRedirectUri);
    if (codeVerifier) {
      form.set('code_verifier', codeVerifier);
    }

    let tokenRes: Response;
    try {
      tokenRes = await fetchImpl(endpoints.tokenEndpoint, buildTokenRequestInit(form));
    } catch (err) {
      throw new Error(
        `OIDC token exchange network failure: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!tokenRes.ok) {
      if (tokenRes.status === 400 || tokenRes.status === 401) {
        throw new OidcAuthError(
          'OIDC_AUTH_CODE_REJECTED',
          `OIDC token exchange rejected with HTTP ${tokenRes.status}`,
        );
      }
      throw new Error(`OIDC token exchange failed with HTTP ${tokenRes.status}`);
    }

    let rawToken: unknown;
    try {
      rawToken = await tokenRes.json();
    } catch {
      throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC token endpoint returned malformed JSON');
    }
    if (!isPlainRecord(rawToken)) {
      throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC token response must be an object');
    }
    const tokenPayload = rawToken as OidcTokenResponse;
    if (tokenPayload.error) {
      throw new OidcAuthError(
        'OIDC_AUTH_CODE_REJECTED',
        `OIDC token exchange error: ${tokenPayload.error}`,
      );
    }

    const accessToken = nonEmptyString(tokenPayload.access_token);
    const idToken = nonEmptyString(tokenPayload.id_token);
    const refreshToken = nonEmptyString(tokenPayload.refresh_token);
    const expiresInSec = parseExpiresInSec(tokenPayload.expires_in);

    if (!accessToken && !idToken) {
      throw new OidcAuthError(
        'OIDC_TOKEN_INVALID',
        'OIDC token response missing both access_token and id_token',
      );
    }

    if (requireIdToken && !idToken) {
      throw new OidcAuthError('OIDC_TOKEN_INVALID', 'OIDC token response missing required id_token');
    }

    let idTokenClaims: Readonly<Record<string, unknown>> | null = null;
    if (idToken) {
      idTokenClaims = await verifyIdToken(idToken, endpoints, options?.expectedNonce);
    }

    let userinfoClaims: Readonly<Record<string, unknown>> | null = null;
    if (endpoints.userinfoEndpoint && accessToken) {
      userinfoClaims = await fetchUserinfo(endpoints.userinfoEndpoint, accessToken);
      if (idTokenClaims) {
        const idSub = nonEmptyString(idTokenClaims.sub);
        const uiSub = nonEmptyString(userinfoClaims.sub);
        if (!uiSub || !idSub || uiSub !== idSub) {
          throw new OidcAuthError(
            'OIDC_USERINFO_FAILED',
            'OIDC userinfo response missing or mismatched sub claim',
          );
        }
      }
    }

    const mergedClaims: Record<string, unknown> = {
      ...(userinfoClaims ?? {}),
      ...(idTokenClaims ?? {}),
    };
    // Allow userinfo to fill optional profile claims absent from id_token without overriding verified sub.
    if (userinfoClaims && idTokenClaims) {
      for (const [key, val] of Object.entries(userinfoClaims)) {
        if (key === 'sub' || key === 'iss' || key === 'aud' || key === 'nonce') {
          continue;
        }
        if (mergedClaims[key] === undefined && val !== undefined) {
          mergedClaims[key] = val;
        }
      }
    }

    const subjectId =
      readClaimString(mergedClaims, subjectClaim) ?? readClaimString(mergedClaims, 'sub');
    if (!subjectId) {
      throw new OidcAuthError(
        'OIDC_TOKEN_INVALID',
        `OIDC claims missing subject identifier ("${subjectClaim}")`,
      );
    }

    const givenName = readClaimString(mergedClaims, 'given_name');
    const familyName = readClaimString(mergedClaims, 'family_name');
    const combinedName =
      givenName && familyName ? `${givenName} ${familyName}` : (givenName ?? familyName);
    const idTokenEmail = idTokenClaims ? readClaimString(idTokenClaims, emailClaim) : undefined;
    const userinfoEmail = userinfoClaims ? readClaimString(userinfoClaims, emailClaim) : undefined;
    const emailSource = idTokenEmail !== undefined ? idTokenClaims : userinfoClaims;
    const rawEmail = idTokenEmail ?? userinfoEmail;
    const anyExplicitlyUnverified =
      isExplicitlyUnverified(emailSource?.email_verified) ||
      isExplicitlyUnverified(idTokenClaims?.email_verified) ||
      isExplicitlyUnverified(userinfoClaims?.email_verified);
    const sameEmailAcrossSources =
      idTokenEmail !== undefined &&
      userinfoEmail !== undefined &&
      idTokenEmail.toLowerCase() === userinfoEmail.toLowerCase();
    const sourceExplicitlyVerified =
      isExplicitlyVerified(emailSource?.email_verified) ||
      (sameEmailAcrossSources &&
        (isExplicitlyVerified(idTokenClaims?.email_verified) ||
          isExplicitlyVerified(userinfoClaims?.email_verified))) ||
      (idTokenEmail === undefined && isExplicitlyVerified(userinfoClaims?.email_verified)) ||
      (userinfoEmail === undefined && isExplicitlyVerified(idTokenClaims?.email_verified));
    const emailVerified = anyExplicitlyUnverified
      ? false
      : requireEmailVerified
        ? sourceExplicitlyVerified
        : true;
    // Fail closed when email_verified is explicitly false/0/"false"/"0" OR missing (unless
    // requireEmailVerified=false opt-out is configured for legacy IdPs), preventing unverified
    // email claims from elevating to platform_admin, bypassing loginAllowlist, or spoofing RLS.
    const email = emailVerified ? rawEmail : undefined;
    const avatarUrl = readClaimString(mergedClaims, avatarClaim);
    const rawDept = departmentClaim ? readClaimString(mergedClaims, departmentClaim) : undefined;
    const departmentId = rawDept ?? ROOT_DEPT_ID;
    const ancestorDeptIds: readonly string[] =
      departmentId === ROOT_DEPT_ID ? [ROOT_DEPT_ID] : [ROOT_DEPT_ID, departmentId];
    const resolvedDisplayName =
      readClaimString(mergedClaims, nameClaim) ??
      readClaimString(mergedClaims, 'preferred_username') ??
      combinedName ??
      email ??
      subjectId;

    const roles = resolveRolesForUser(
      [subjectId, `${prefix}${subjectId}`],
      email ? [email] : [],
    );

    const user: AuthUserIdentity = {
      userId: `${prefix}${subjectId}`,
      displayName: resolvedDisplayName,
      ...(email !== undefined ? { email } : {}),
      ...(avatarUrl !== undefined ? { avatarUrl } : {}),
      departmentId,
      ancestorDeptIds,
      roles,
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic,
      externalProvider: providerId,
      externalSubjectId: subjectId,
      externalIdentities: {
        [providerId]: subjectId,
      },
      ...(!emailVerified ? { attributes: { emailVerified: false } } : {}),
    };

    return {
      user,
      ...(accessToken
        ? {
            upstreamTokens: {
              accessToken,
              ...(refreshToken !== undefined ? { refreshToken } : {}),
              expiresAtMs: nowMs() + expiresInSec * 1000,
            },
          }
        : {}),
    };
  }

  async function exchangeAuthCode(
    code: string,
    redirectUri?: string,
    codeVerifier?: string,
  ): Promise<AuthUserIdentity> {
    const result = await exchangeAuthCodeForSession(code, redirectUri, codeVerifier);
    return result.user;
  }

  async function executeSingleflightRefresh(
    sessionId: string,
    sessionStore: SessionStore,
    currentMs: number,
  ): Promise<UpstreamTokenRecord> {
    const session = sessionStore.getSession(sessionId);
    const current = sessionStore.getUpstreamTokens(sessionId);
    if (!session || session.status !== 'active' || !current?.refreshToken) {
      sessionStore.revokeSession(sessionId);
      throw new Error('Upstream refresh token unavailable for session');
    }

    const endpoints = await resolveDiscovery();
    const form = new URLSearchParams();
    form.set('grant_type', 'refresh_token');
    form.set('refresh_token', current.refreshToken);

    let tokenRes: Response;
    try {
      tokenRes = await fetchImpl(endpoints.tokenEndpoint, buildTokenRequestInit(form));
    } catch {
      sessionStore.revokeSession(sessionId);
      throw new Error('Upstream OIDC refresh request failed');
    }

    if (!tokenRes.ok) {
      sessionStore.revokeSession(sessionId);
      throw new Error(`Upstream OIDC refresh rejected with HTTP ${tokenRes.status}`);
    }

    let raw: unknown;
    try {
      raw = await tokenRes.json();
    } catch {
      sessionStore.revokeSession(sessionId);
      throw new Error('Upstream OIDC refresh returned malformed JSON');
    }
    const payload = (isPlainRecord(raw) ? raw : {}) as OidcTokenResponse;
    const accessToken = nonEmptyString(payload.access_token);
    if (payload.error || !accessToken) {
      sessionStore.revokeSession(sessionId);
      throw new Error('Upstream OIDC refresh token rejected');
    }

    const nextRecord: UpstreamTokenRecord = {
      accessToken,
      refreshToken: nonEmptyString(payload.refresh_token) ?? current.refreshToken,
      expiresAtMs: currentMs + parseExpiresInSec(payload.expires_in) * 1000,
      tokenVersion: current.tokenVersion + 1,
    };

    const swapped = sessionStore.compareAndSwapUpstreamTokens(
      sessionId,
      current.tokenVersion,
      nextRecord,
    );
    if (!swapped) {
      sessionStore.revokeSession(sessionId);
      throw new Error('Upstream OIDC token CAS failed');
    }
    return nextRecord;
  }

  function refreshUpstreamToken(
    sessionId: string,
    sessionStore: SessionStore,
    currentMs: number = nowMs(),
  ): Promise<UpstreamTokenRecord> {
    const existing = inFlightRefreshes.get(sessionId);
    if (existing) {
      return existing;
    }
    const task = executeSingleflightRefresh(sessionId, sessionStore, currentMs).finally(() => {
      if (inFlightRefreshes.get(sessionId) === task) {
        inFlightRefreshes.delete(sessionId);
      }
    });
    inFlightRefreshes.set(sessionId, task);
    return task;
  }

  return {
    providerId,
    ...(displayName !== undefined ? { displayName } : {}),
    redirectUri: defaultRedirectUri,
    clientId,
    supportsSso: true,
    supportsOrgSync: false,
    resolveDiscovery,
    buildAuthorizeUrl,
    buildAuthorizeUrlAsync,
    exchangeAuthCode,
    exchangeAuthCodeForSession,
    refreshUpstreamToken,
    isConfiguredAdmin,
  };
}
