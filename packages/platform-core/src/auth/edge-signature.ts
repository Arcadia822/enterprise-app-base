import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type {
  DcdnSlicePathStyle,
  EdgeSignatureMetricsSnapshot,
  EdgeSignatureVerificationMetric,
  ErrorCode,
} from '@local-bi/contracts';
import { parseEdgeSlicePath } from '../dcdn/routing-policy.ts';

export const DEFAULT_EDGE_SIGNATURE_TTL_SECONDS = 300;
export const MAX_EDGE_SIGNATURE_TTL_SECONDS = 900;
export const DEFAULT_POLICY_REVISION_LOOKBACK = 128;

const MIN_EDGE_SECRET_BYTES = 32;
const EDGE_HKDF_SALT = Buffer.from('local-bi:edge-sig:v1', 'utf8');
const EDGE_HKDF_INFO = Buffer.from('hmac-sha256-url-signing', 'utf8');
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const STRICT_POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export interface SignEdgeSliceUrlInput {
  readonly domainId: string;
  readonly dataVersion: string;
  readonly artifactPath: string;
  readonly securityEpoch: number;
  readonly permHash: string;
  readonly policyRevision?: number;
  readonly ttlSeconds: number;
  readonly signingKey: Buffer;
  readonly nowSec?: number;
  readonly pathStyle?: DcdnSlicePathStyle;
}

export interface SignedEdgeSliceUrl {
  readonly url: string;
  readonly expiresAtSec: number;
  readonly expiresAt: string;
}

export interface VerifyEdgeSliceSignatureInput {
  readonly domainId: string;
  readonly dataVersion: string;
  readonly artifactPath: string;
  readonly searchParams: URLSearchParams;
  readonly currentSecurityEpoch: number;
  readonly currentPolicyRevision?: number;
  readonly killSwitchActive: boolean;
  readonly signingKey: Buffer;
  readonly nowSec?: number;
  readonly maxTtlSeconds?: number;
}

export type VerifyEdgeSliceResult =
  | {
      readonly ok: true;
      readonly ep: number;
      readonly exp: number;
      readonly permHash: string;
      readonly pr?: number;
    }
  | {
      readonly ok: false;
      readonly statusCode: 403 | 409;
      readonly code: ErrorCode;
      readonly message: string;
      readonly action?: 'PURGE_LOCAL_CACHE' | 'RELOAD_POLICY';
      readonly reason: string;
    };

export function deriveEdgeSigningKey(
  sessionSecret: string,
  explicitEdgeSecret?: string,
): Buffer {
  const trimmedExplicit = explicitEdgeSecret?.trim() ?? '';
  if (trimmedExplicit.length > 0) {
    const keyBytes = Buffer.from(trimmedExplicit, 'utf8');
    if (keyBytes.length < MIN_EDGE_SECRET_BYTES) {
      throw new Error(
        `AUTH_EDGE_SIGNING_SECRET must be at least ${MIN_EDGE_SECRET_BYTES} bytes when provided`,
      );
    }
    return keyBytes;
  }

  if (!sessionSecret || sessionSecret.length === 0) {
    throw new Error('sessionSecret must not be empty when deriving edge signing key');
  }

  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(sessionSecret, 'utf8'),
      EDGE_HKDF_SALT,
      EDGE_HKDF_INFO,
      32,
    ),
  );
}

function assertValidDomainAndVersion(domainId: string, dataVersion: string): void {
  if (!domainId || !SAFE_SEGMENT_PATTERN.test(domainId) || domainId === '.' || domainId === '..') {
    throw new Error(`Invalid domainId for edge slice URL: ${domainId}`);
  }
  if (
    !dataVersion ||
    !SAFE_SEGMENT_PATTERN.test(dataVersion) ||
    dataVersion === '.' ||
    dataVersion === '..'
  ) {
    throw new Error(`Invalid dataVersion for edge slice URL: ${dataVersion}`);
  }
}

function assertValidArtifactPath(artifactPath: string): string[] {
  if (
    !artifactPath ||
    artifactPath.startsWith('/') ||
    artifactPath.endsWith('/') ||
    artifactPath.includes('\\') ||
    artifactPath.includes('//') ||
    CONTROL_CHAR_PATTERN.test(artifactPath)
  ) {
    throw new Error(`Invalid artifactPath for edge slice URL: ${artifactPath}`);
  }
  const segments = artifactPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Unsafe artifactPath segment for edge slice URL: ${artifactPath}`);
    }
  }
  return segments;
}

function buildCanonicalEdgePayload(input: {
  readonly domainId: string;
  readonly dataVersion: string;
  readonly artifactPath: string;
  readonly ep: number;
  readonly exp: number;
  readonly permHash: string;
  readonly pr?: number;
}): string {
  const fields = [
    'v1',
    input.domainId,
    input.dataVersion,
    input.artifactPath,
    String(input.ep),
    String(input.exp),
    input.permHash,
  ];
  if (input.pr !== undefined) {
    fields.push(String(input.pr));
  }
  return fields.join('\n');
}

export function isStalePolicyRevisionPermHash(input: {
  readonly candidatePermHash: string;
  readonly currentPolicyRevision: number;
  readonly signedPolicyRevision?: number;
  readonly computePermHashForRevision: (policyRevision: number) => string;
  readonly maxLookback?: number;
}): boolean {
  const {
    candidatePermHash,
    currentPolicyRevision,
    signedPolicyRevision,
    computePermHashForRevision,
  } = input;
  if (!Number.isInteger(currentPolicyRevision) || currentPolicyRevision <= 1) {
    return false;
  }
  if (signedPolicyRevision !== undefined) {
    if (
      !Number.isInteger(signedPolicyRevision) ||
      signedPolicyRevision < 1 ||
      signedPolicyRevision >= currentPolicyRevision
    ) {
      return false;
    }
    return computePermHashForRevision(signedPolicyRevision) === candidatePermHash;
  }
  const lookback = Math.max(
    1,
    Math.trunc(input.maxLookback ?? DEFAULT_POLICY_REVISION_LOOKBACK),
  );
  const minRevision = Math.max(1, currentPolicyRevision - lookback);
  for (let rev = currentPolicyRevision - 1; rev >= minRevision; rev -= 1) {
    if (computePermHashForRevision(rev) === candidatePermHash) {
      return true;
    }
  }
  return false;
}

export function signEdgeSliceUrl(input: SignEdgeSliceUrlInput): SignedEdgeSliceUrl {
  assertValidDomainAndVersion(input.domainId, input.dataVersion);
  const segments = assertValidArtifactPath(input.artifactPath);

  if (!Number.isInteger(input.securityEpoch) || input.securityEpoch < 1) {
    throw new Error(`Invalid securityEpoch for edge slice URL: ${String(input.securityEpoch)}`);
  }
  if (!input.permHash || input.permHash.trim().length === 0 || CONTROL_CHAR_PATTERN.test(input.permHash)) {
    throw new Error('permHash must be a non-empty string without control characters when signing edge slice URL');
  }
  if (
    input.policyRevision !== undefined &&
    (!Number.isInteger(input.policyRevision) || input.policyRevision < 1)
  ) {
    throw new Error(
      `Invalid policyRevision for edge slice URL: ${String(input.policyRevision)}`,
    );
  }
  if (
    !Number.isInteger(input.ttlSeconds) ||
    input.ttlSeconds < 1 ||
    input.ttlSeconds > MAX_EDGE_SIGNATURE_TTL_SECONDS
  ) {
    throw new Error(
      `Invalid ttlSeconds for edge slice URL: expected integer in [1, ${MAX_EDGE_SIGNATURE_TTL_SECONDS}]`,
    );
  }
  if (!Buffer.isBuffer(input.signingKey) || input.signingKey.length < MIN_EDGE_SECRET_BYTES) {
    throw new Error(`signingKey must be a Buffer of at least ${MIN_EDGE_SECRET_BYTES} bytes`);
  }

  const nowSec = Math.floor(input.nowSec ?? Date.now() / 1000);
  const expiresAtSec = nowSec + input.ttlSeconds;
  const canonical = buildCanonicalEdgePayload({
    domainId: input.domainId,
    dataVersion: input.dataVersion,
    artifactPath: input.artifactPath,
    ep: input.securityEpoch,
    exp: expiresAtSec,
    permHash: input.permHash,
    ...(input.policyRevision !== undefined ? { pr: input.policyRevision } : {}),
  });
  const sig = createHmac('sha256', input.signingKey).update(canonical, 'utf8').digest('base64url');
  const encodedArtifact = segments.map((seg) => encodeURIComponent(seg)).join('/');
  const pathPrefix =
    input.pathStyle === 'version_prefix'
      ? `/slices/v=${encodeURIComponent(input.dataVersion)}/${encodeURIComponent(input.domainId)}`
      : `/slices/${encodeURIComponent(input.domainId)}/${encodeURIComponent(input.dataVersion)}`;
  const prQuery = input.policyRevision !== undefined ? `&pr=${input.policyRevision}` : '';
  const url = `${pathPrefix}/${encodedArtifact}?exp=${expiresAtSec}&ep=${input.securityEpoch}&ph=${encodeURIComponent(
    input.permHash,
  )}${prQuery}&sig=${sig}`;

  return {
    url,
    expiresAtSec,
    expiresAt: new Date(expiresAtSec * 1000).toISOString(),
  };
}

export function verifyEdgeSliceSignature(
  input: VerifyEdgeSliceSignatureInput,
): VerifyEdgeSliceResult {
  if (input.killSwitchActive) {
    return {
      ok: false,
      statusCode: 403,
      code: 'KILL_SWITCH_ACTIVE',
      message: 'Emergency kill-switch is active',
      action: 'PURGE_LOCAL_CACHE',
      reason: 'kill_switch_active',
    };
  }

  if (
    CONTROL_CHAR_PATTERN.test(input.domainId) ||
    CONTROL_CHAR_PATTERN.test(input.dataVersion) ||
    CONTROL_CHAR_PATTERN.test(input.artifactPath)
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'EDGE_SIGNATURE_INVALID',
      message: 'Unsafe control characters in edge slice path',
      reason: 'control_char_rejected',
    };
  }

  const expValues = input.searchParams.getAll('exp');
  const epValues = input.searchParams.getAll('ep');
  const phValues = input.searchParams.getAll('ph');
  const prValues = input.searchParams.getAll('pr');
  const sigValues = input.searchParams.getAll('sig');

  if (
    expValues.length !== 1 ||
    epValues.length !== 1 ||
    phValues.length !== 1 ||
    prValues.length > 1 ||
    sigValues.length !== 1
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'EDGE_SIGNATURE_INVALID',
      message: 'Missing or duplicate edge slice signature parameters',
      reason: 'missing_or_duplicate_params',
    };
  }

  const rawExp = expValues[0]!;
  const rawEp = epValues[0]!;
  const permHash = phValues[0]!;
  const rawPr = prValues.length === 1 ? prValues[0]! : undefined;
  const sig = sigValues[0]!;

  if (
    !rawExp ||
    !rawEp ||
    !permHash ||
    permHash.trim().length === 0 ||
    CONTROL_CHAR_PATTERN.test(permHash) ||
    !sig ||
    !STRICT_POSITIVE_INT_PATTERN.test(rawExp) ||
    !STRICT_POSITIVE_INT_PATTERN.test(rawEp) ||
    (rawPr !== undefined && !STRICT_POSITIVE_INT_PATTERN.test(rawPr)) ||
    !BASE64URL_PATTERN.test(sig)
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'EDGE_SIGNATURE_INVALID',
      message: 'Missing or malformed edge slice signature parameters',
      reason: 'missing_or_malformed_params',
    };
  }

  const exp = Number(rawExp);
  const ep = Number(rawEp);
  const pr = rawPr !== undefined ? Number(rawPr) : undefined;
  if (
    !Number.isSafeInteger(exp) ||
    exp <= 0 ||
    !Number.isSafeInteger(ep) ||
    ep < 1 ||
    (pr !== undefined && (!Number.isSafeInteger(pr) || pr < 1))
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'EDGE_SIGNATURE_INVALID',
      message: 'Invalid edge slice epoch or expiration claim',
      reason: 'invalid_numeric_claims',
    };
  }

  const canonical = buildCanonicalEdgePayload({
    domainId: input.domainId,
    dataVersion: input.dataVersion,
    artifactPath: input.artifactPath,
    ep,
    exp,
    permHash,
    ...(pr !== undefined ? { pr } : {}),
  });
  const expectedDigest = createHmac('sha256', input.signingKey)
    .update(canonical, 'utf8')
    .digest();
  const actualDigest = Buffer.from(sig, 'base64url');

  if (
    actualDigest.length !== expectedDigest.length ||
    !timingSafeEqual(actualDigest, expectedDigest) ||
    actualDigest.toString('base64url') !== sig
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'EDGE_SIGNATURE_INVALID',
      message: 'Invalid edge slice signature',
      reason: 'invalid_signature',
    };
  }

  if (ep !== input.currentSecurityEpoch) {
    return {
      ok: false,
      statusCode: 403,
      code: 'SESSION_REVOKED',
      message: 'Edge slice signature security epoch mismatch',
      action: 'PURGE_LOCAL_CACHE',
      reason: 'epoch_mismatch',
    };
  }

  const nowSec = Math.floor(input.nowSec ?? Date.now() / 1000);
  const effectiveMaxTtl = Math.min(
    input.maxTtlSeconds ?? MAX_EDGE_SIGNATURE_TTL_SECONDS,
    MAX_EDGE_SIGNATURE_TTL_SECONDS,
  );
  const remainingSec = exp - nowSec;
  if (remainingSec <= 0 || remainingSec > effectiveMaxTtl) {
    return {
      ok: false,
      statusCode: 403,
      code: 'EDGE_SIGNATURE_EXPIRED',
      message: 'Edge slice signature has expired or exceeds maximum TTL',
      reason: 'ttl_expired_or_excessive',
    };
  }

  if (
    pr !== undefined &&
    input.currentPolicyRevision !== undefined &&
    pr < input.currentPolicyRevision
  ) {
    return {
      ok: false,
      statusCode: 409,
      code: 'POLICY_REVISION_STALE',
      message: 'Edge slice signature belongs to a superseded policy revision',
      action: 'RELOAD_POLICY',
      reason: 'policy_revision_stale',
    };
  }

  return {
    ok: true,
    ep,
    exp,
    permHash,
    ...(pr !== undefined ? { pr } : {}),
  };
}

export class EdgeSignatureMetricsCollector {
  private readonly maxRecentEvents: number;
  private totalRequests = 0;
  private allowedRequests = 0;
  private deniedRequests = 0;
  private readonly deniedByCode = new Map<string, number>();
  private readonly deniedByReason = new Map<string, number>();
  private readonly byPathStyle = new Map<string, number>();
  private readonly recentEvents: EdgeSignatureVerificationMetric[] = [];

  constructor(options?: { readonly maxRecentEvents?: number }) {
    this.maxRecentEvents = Math.max(1, options?.maxRecentEvents ?? 100);
  }

  record(metric: EdgeSignatureVerificationMetric): void {
    this.totalRequests += 1;
    this.byPathStyle.set(metric.pathStyle, (this.byPathStyle.get(metric.pathStyle) ?? 0) + 1);
    if (metric.outcome === 'allow') {
      this.allowedRequests += 1;
    } else {
      this.deniedRequests += 1;
      if (metric.code) {
        this.deniedByCode.set(metric.code, (this.deniedByCode.get(metric.code) ?? 0) + 1);
      }
      if (metric.reason) {
        this.deniedByReason.set(metric.reason, (this.deniedByReason.get(metric.reason) ?? 0) + 1);
      }
    }
    this.recentEvents.push(metric);
    if (this.recentEvents.length > this.maxRecentEvents) {
      this.recentEvents.shift();
    }
  }

  snapshot(): EdgeSignatureMetricsSnapshot {
    return {
      totalRequests: this.totalRequests,
      allowedRequests: this.allowedRequests,
      deniedRequests: this.deniedRequests,
      deniedByCode: Object.fromEntries(this.deniedByCode.entries()),
      deniedByReason: Object.fromEntries(this.deniedByReason.entries()),
      byPathStyle: Object.fromEntries(this.byPathStyle.entries()),
      recentEvents: [...this.recentEvents],
    };
  }

  reset(): void {
    this.totalRequests = 0;
    this.allowedRequests = 0;
    this.deniedRequests = 0;
    this.deniedByCode.clear();
    this.deniedByReason.clear();
    this.byPathStyle.clear();
    this.recentEvents.length = 0;
  }
}

export interface VerifyEdgeSliceRequestInput {
  readonly method: string;
  readonly rawUrl: string;
  readonly currentSecurityEpoch: number;
  readonly currentPolicyRevision?: number;
  readonly killSwitchActive: boolean;
  readonly signingKey: Buffer;
  readonly expectedDomainId?: string;
  readonly expectedDataVersion?: string | null;
  readonly registeredArtifacts?: ReadonlySet<string>;
  readonly nowSec?: number;
  readonly maxTtlSeconds?: number;
  readonly metrics?: EdgeSignatureMetricsCollector;
  readonly onAudit?: (event: EdgeSignatureVerificationMetric) => void | Promise<void>;
}

export type VerifyEdgeSliceRequestResult =
  | {
      readonly ok: true;
      readonly domainId: string;
      readonly dataVersion: string;
      readonly artifactPath: string;
      readonly pathStyle: DcdnSlicePathStyle;
      readonly canonicalPath: string;
      readonly ep: number;
      readonly exp: number;
      readonly permHash: string;
      readonly pr?: number;
    }
  | {
      readonly ok: false;
      readonly statusCode: 403 | 404 | 405 | 409;
      readonly code: ErrorCode;
      readonly message: string;
      readonly action?: 'PURGE_LOCAL_CACHE' | 'RELOAD_POLICY';
      readonly reason: string;
      readonly domainId: string | null;
      readonly dataVersion: string | null;
      readonly artifactPath: string | null;
      readonly pathStyle: DcdnSlicePathStyle | 'unknown';
    };

function splitRawUrlForVerification(rawUrl: string): {
  readonly rawPath: string;
  readonly searchParams: URLSearchParams;
} {
  if (/^https?:\/\//i.test(rawUrl)) {
    const parsed = new URL(rawUrl);
    const schemeEnd = rawUrl.indexOf('://') + 3;
    const qIdx = rawUrl.indexOf('?', schemeEnd);
    const hIdx = rawUrl.indexOf('#', schemeEnd);
    let endIdx = rawUrl.length;
    if (qIdx >= 0 && qIdx < endIdx) endIdx = qIdx;
    if (hIdx >= 0 && hIdx < endIdx) endIdx = hIdx;
    const slashIdx = rawUrl.indexOf('/', schemeEnd);
    const rawPath = slashIdx >= 0 && slashIdx < endIdx ? rawUrl.slice(slashIdx, endIdx) : parsed.pathname;
    return {
      rawPath,
      searchParams: parsed.searchParams,
    };
  }
  const qIndex = rawUrl.indexOf('?');
  const rawPath = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
  const rawQuery = qIndex >= 0 ? rawUrl.slice(qIndex + 1) : '';
  return {
    rawPath,
    searchParams: new URLSearchParams(rawQuery),
  };
}

export async function verifyEdgeSliceRequest(
  input: VerifyEdgeSliceRequestInput,
): Promise<VerifyEdgeSliceRequestResult> {
  const method = input.method.toUpperCase();
  const timestampMs = (input.nowSec ?? Math.floor(Date.now() / 1000)) * 1000;
  let rawPath = input.rawUrl;
  let searchParams = new URLSearchParams();
  try {
    const split = splitRawUrlForVerification(input.rawUrl);
    rawPath = split.rawPath;
    searchParams = split.searchParams;
  } catch {
    const denyMetric: EdgeSignatureVerificationMetric = {
      timestampMs,
      method,
      pathStyle: 'unknown',
      domainId: null,
      dataVersion: null,
      artifactPath: null,
      outcome: 'deny',
      code: 'FORBIDDEN',
      reason: 'malformed_slice_url',
    };
    input.metrics?.record(denyMetric);
    await input.onAudit?.(denyMetric);
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'Malformed slice URL',
      reason: 'malformed_slice_url',
      domainId: null,
      dataVersion: null,
      artifactPath: null,
      pathStyle: 'unknown',
    };
  }

  const emitDeny = async (params: {
    readonly statusCode: 403 | 404 | 405 | 409;
    readonly code: ErrorCode;
    readonly message: string;
    readonly reason: string;
    readonly action?: 'PURGE_LOCAL_CACHE' | 'RELOAD_POLICY';
    readonly domainId: string | null;
    readonly dataVersion: string | null;
    readonly artifactPath: string | null;
    readonly pathStyle: DcdnSlicePathStyle | 'unknown';
  }): Promise<VerifyEdgeSliceRequestResult> => {
    const metric: EdgeSignatureVerificationMetric = {
      timestampMs,
      method,
      pathStyle: params.pathStyle,
      domainId: params.domainId,
      dataVersion: params.dataVersion,
      artifactPath: params.artifactPath,
      outcome: 'deny',
      code: params.code,
      reason: params.reason,
      cachePolicy: 'bypass-private',
    };
    input.metrics?.record(metric);
    await input.onAudit?.(metric);
    return {
      ok: false,
      statusCode: params.statusCode,
      code: params.code,
      message: params.message,
      ...(params.action ? { action: params.action } : {}),
      reason: params.reason,
      domainId: params.domainId,
      dataVersion: params.dataVersion,
      artifactPath: params.artifactPath,
      pathStyle: params.pathStyle,
    };
  };

  if (input.killSwitchActive) {
    return emitDeny({
      statusCode: 403,
      code: 'KILL_SWITCH_ACTIVE',
      message: 'Emergency kill-switch is active',
      action: 'PURGE_LOCAL_CACHE',
      reason: 'kill_switch_active',
      domainId: null,
      dataVersion: null,
      artifactPath: rawPath,
      pathStyle: 'unknown',
    });
  }

  if (method !== 'GET' && method !== 'HEAD') {
    return emitDeny({
      statusCode: 405,
      code: 'DCDN_ROUTE_REJECTED',
      message: `Method ${method} is not allowed for slice routes`,
      reason: 'method_not_allowed',
      domainId: null,
      dataVersion: null,
      artifactPath: rawPath,
      pathStyle: 'unknown',
    });
  }

  const parsed = parseEdgeSlicePath(rawPath);
  if (!parsed.ok) {
    return emitDeny({
      statusCode: parsed.statusCode,
      code: parsed.code,
      message: parsed.message,
      reason: parsed.reason,
      domainId: null,
      dataVersion: null,
      artifactPath: rawPath,
      pathStyle: 'unknown',
    });
  }

  if (input.expectedDomainId !== undefined && parsed.domainId !== input.expectedDomainId) {
    return emitDeny({
      statusCode: 403,
      code: 'DOMAIN_NOT_REGISTERED',
      message: `Domain "${parsed.domainId}" is not registered on this server`,
      reason: 'domain_not_registered',
      domainId: parsed.domainId,
      dataVersion: parsed.dataVersion,
      artifactPath: parsed.artifactPath,
      pathStyle: parsed.pathStyle,
    });
  }

  if (
    input.expectedDataVersion !== undefined &&
    input.expectedDataVersion !== null &&
    input.expectedDataVersion.length > 0 &&
    parsed.dataVersion !== input.expectedDataVersion
  ) {
    return emitDeny({
      statusCode: 403,
      code: 'EDGE_CROSS_VERSION_REJECTED',
      message: `Slice version "${parsed.dataVersion}" does not match active version "${input.expectedDataVersion}"`,
      reason: 'cross_version_rejected',
      domainId: parsed.domainId,
      dataVersion: parsed.dataVersion,
      artifactPath: parsed.artifactPath,
      pathStyle: parsed.pathStyle,
    });
  }

  if (
    input.registeredArtifacts !== undefined &&
    !input.registeredArtifacts.has(parsed.artifactPath)
  ) {
    return emitDeny({
      statusCode: 404,
      code: 'SLICE_NOT_FOUND',
      message: 'Slice artifact is not registered',
      reason: 'unregistered_slice_artifact',
      domainId: parsed.domainId,
      dataVersion: parsed.dataVersion,
      artifactPath: parsed.artifactPath,
      pathStyle: parsed.pathStyle,
    });
  }

  const sigResult = verifyEdgeSliceSignature({
    domainId: parsed.domainId,
    dataVersion: parsed.dataVersion,
    artifactPath: parsed.artifactPath,
    searchParams,
    currentSecurityEpoch: input.currentSecurityEpoch,
    ...(input.currentPolicyRevision !== undefined
      ? { currentPolicyRevision: input.currentPolicyRevision }
      : {}),
    killSwitchActive: input.killSwitchActive,
    signingKey: input.signingKey,
    nowSec: input.nowSec,
    maxTtlSeconds: input.maxTtlSeconds,
  });

  if (!sigResult.ok) {
    return emitDeny({
      statusCode: sigResult.statusCode,
      code: sigResult.code,
      message: sigResult.message,
      ...(sigResult.action ? { action: sigResult.action } : {}),
      reason: sigResult.reason,
      domainId: parsed.domainId,
      dataVersion: parsed.dataVersion,
      artifactPath: parsed.artifactPath,
      pathStyle: parsed.pathStyle,
    });
  }

  const allowMetric: EdgeSignatureVerificationMetric = {
    timestampMs,
    method,
    pathStyle: parsed.pathStyle,
    domainId: parsed.domainId,
    dataVersion: parsed.dataVersion,
    artifactPath: parsed.artifactPath,
    outcome: 'allow',
  };
  input.metrics?.record(allowMetric);
  await input.onAudit?.(allowMetric);

  return {
    ok: true,
    domainId: parsed.domainId,
    dataVersion: parsed.dataVersion,
    artifactPath: parsed.artifactPath,
    pathStyle: parsed.pathStyle,
    canonicalPath: parsed.canonicalPath,
    ep: sigResult.ep,
    exp: sigResult.exp,
    permHash: sigResult.permHash,
    ...(sigResult.pr !== undefined ? { pr: sigResult.pr } : {}),
  };
}

export interface EdgeSignatureMiddlewareOptions {
  readonly signingKey: Buffer;
  readonly getSecurityEpoch: () => number | Promise<number>;
  readonly getPolicyRevision?: () => number | undefined | Promise<number | undefined>;
  readonly isKillSwitchActive: () => boolean | Promise<boolean>;
  readonly expectedDomainId?: string;
  readonly getExpectedDataVersion?: () => string | null | undefined | Promise<string | null | undefined>;
  readonly registeredArtifacts?: ReadonlySet<string>;
  readonly maxTtlSeconds?: number;
  readonly metrics?: EdgeSignatureMetricsCollector;
  readonly onAudit?: (event: EdgeSignatureVerificationMetric) => void | Promise<void>;
}

export function createEdgeSignatureMiddleware(
  options: EdgeSignatureMiddlewareOptions,
): (req: {
  readonly method: string;
  readonly rawUrl: string;
  readonly nowSec?: number;
}) => Promise<VerifyEdgeSliceRequestResult> {
  return async (req) => {
    const [currentSecurityEpoch, currentPolicyRevision, killSwitchActive, expectedDataVersion] =
      await Promise.all([
        options.getSecurityEpoch(),
        options.getPolicyRevision ? options.getPolicyRevision() : undefined,
        options.isKillSwitchActive(),
        options.getExpectedDataVersion ? options.getExpectedDataVersion() : undefined,
      ]);
    return verifyEdgeSliceRequest({
      method: req.method,
      rawUrl: req.rawUrl,
      currentSecurityEpoch,
      ...(currentPolicyRevision !== undefined ? { currentPolicyRevision } : {}),
      killSwitchActive,
      signingKey: options.signingKey,
      expectedDomainId: options.expectedDomainId,
      expectedDataVersion,
      registeredArtifacts: options.registeredArtifacts,
      nowSec: req.nowSec,
      maxTtlSeconds: options.maxTtlSeconds,
      metrics: options.metrics,
      onAudit: options.onAudit,
    });
  };
}
