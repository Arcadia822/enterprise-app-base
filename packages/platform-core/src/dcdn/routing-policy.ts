import type {
  DcdnOriginPool,
  DcdnPathRule,
  DcdnRouteClass,
  DcdnRouteMatchResult,
  DcdnRoutingPolicySpec,
  DcdnSlicePathStyle,
  ErrorCode,
  ParsedEdgeSlicePath,
} from '@local-bi/contracts';

export const DCDN_MAX_EDGE_SIGNATURE_TTL_SECONDS = 900;

const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const STRICT_POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const UNSAFE_RAW_SLICE_PATH_PATTERN = /(?:\.\.|%2e|\\|%5c|\0|%00|\/\/|\?|#)/i;
const VALID_ROUTE_CLASSES = new Set<DcdnRouteClass>([
  'immutable_static',
  'signed_slice',
  'dynamic_api',
  'app_shell',
]);
const VALID_ORIGIN_POOLS = new Set<DcdnOriginPool>([
  'edge_static',
  'edge_slice_object',
  'origin_api',
]);
const VALID_SLICE_PATH_STYLES = new Set<DcdnSlicePathStyle>([
  'version_prefix',
  'domain_first',
]);
const READ_ONLY_METHODS = new Set(['GET', 'HEAD']);
const SENSITIVE_HEADER_NAMES = [
  'set-cookie',
  'cookie',
  'authorization',
  'proxy-authorization',
  'x-session-token',
] as const;

export interface DcdnRuntimeConfig {
  readonly enabled: boolean;
  readonly edgeSlicePathStyle: DcdnSlicePathStyle;
  readonly enforceActiveVersion: boolean;
}

export const DEFAULT_DCDN_ROUTING_POLICY: DcdnRoutingPolicySpec = {
  schemaVersion: 1,
  signatureMaxTtlSeconds: DCDN_MAX_EDGE_SIGNATURE_TTL_SECONDS,
  defaultSlicePathStyle: 'version_prefix',
  rules: [
    {
      id: 'immutable-static',
      routeClass: 'immutable_static',
      pathPrefixes: ['/assets/'],
      methods: ['GET', 'HEAD'],
      originPool: 'edge_static',
      headerPolicy: {
        cacheControl: 'public, max-age=31536000, immutable',
        vary: ['Accept-Encoding'],
        stripRequestCookies: true,
        stripRequestAuthorization: true,
        stripResponseSetCookie: true,
        ignoreQueryForCacheKey: false,
        requireEdgeSignature: false,
      },
    },
    {
      id: 'signed-slice',
      routeClass: 'signed_slice',
      pathPrefixes: ['/slices/v=', '/slices/'],
      methods: ['GET', 'HEAD'],
      originPool: 'edge_slice_object',
      headerPolicy: {
        cacheControl: 'public, max-age=60, s-maxage=86400, immutable',
        vary: ['Accept-Encoding'],
        stripRequestCookies: true,
        stripRequestAuthorization: true,
        stripResponseSetCookie: true,
        ignoreQueryForCacheKey: true,
        requireEdgeSignature: true,
      },
    },
    {
      id: 'dynamic-api',
      routeClass: 'dynamic_api',
      pathPrefixes: ['/api/', '/mcp', '/agent-guide/', '/healthz', '/readyz'],
      methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      originPool: 'origin_api',
      headerPolicy: {
        cacheControl: 'private, no-store',
        vary: ['Origin', 'Cookie', 'Authorization'],
        stripRequestCookies: false,
        stripRequestAuthorization: false,
        stripResponseSetCookie: false,
        ignoreQueryForCacheKey: false,
        requireEdgeSignature: false,
      },
    },
    {
      id: 'app-shell',
      routeClass: 'app_shell',
      pathPrefixes: ['/'],
      methods: ['GET', 'HEAD'],
      originPool: 'edge_static',
      headerPolicy: {
        cacheControl: 'no-cache, no-store, must-revalidate',
        vary: ['Accept-Encoding'],
        stripRequestCookies: true,
        stripRequestAuthorization: true,
        stripResponseSetCookie: true,
        ignoreQueryForCacheKey: false,
        requireEdgeSignature: false,
      },
    },
  ],
};

export interface DcdnPolicyValidationResult {
  readonly ok: boolean;
  readonly issues: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validateDcdnRoutingPolicy(spec: unknown): DcdnPolicyValidationResult {
  const issues: string[] = [];

  if (!isPlainRecord(spec)) {
    return { ok: false, issues: ['routing policy must be a plain object'] };
  }

  if (spec.schemaVersion !== 1) {
    issues.push('schemaVersion must equal 1');
  }

  if (
    typeof spec.signatureMaxTtlSeconds !== 'number' ||
    !Number.isInteger(spec.signatureMaxTtlSeconds) ||
    spec.signatureMaxTtlSeconds < 1 ||
    spec.signatureMaxTtlSeconds > DCDN_MAX_EDGE_SIGNATURE_TTL_SECONDS
  ) {
    issues.push(
      `signatureMaxTtlSeconds must be an integer in [1, ${DCDN_MAX_EDGE_SIGNATURE_TTL_SECONDS}]`,
    );
  }

  if (
    typeof spec.defaultSlicePathStyle !== 'string' ||
    !VALID_SLICE_PATH_STYLES.has(spec.defaultSlicePathStyle as DcdnSlicePathStyle)
  ) {
    issues.push('defaultSlicePathStyle must be "version_prefix" or "domain_first"');
  }

  if (!Array.isArray(spec.rules) || spec.rules.length === 0) {
    issues.push('rules must be a non-empty array');
    return { ok: false, issues };
  }

  const seenRuleIds = new Set<string>();
  spec.rules.forEach((rawRule, idx) => {
    const label = `rules[${idx}]`;
    if (!isPlainRecord(rawRule)) {
      issues.push(`${label} must be a plain object`);
      return;
    }

    if (typeof rawRule.id !== 'string' || rawRule.id.trim().length === 0) {
      issues.push(`${label}.id must be a non-empty string`);
    } else if (seenRuleIds.has(rawRule.id)) {
      issues.push(`duplicate rule id "${rawRule.id}"`);
    } else {
      seenRuleIds.add(rawRule.id);
    }

    const routeClass = rawRule.routeClass;
    if (typeof routeClass !== 'string' || !VALID_ROUTE_CLASSES.has(routeClass as DcdnRouteClass)) {
      issues.push(`${label}.routeClass must be a valid DcdnRouteClass`);
    }

    if (
      !Array.isArray(rawRule.pathPrefixes) ||
      rawRule.pathPrefixes.length === 0 ||
      rawRule.pathPrefixes.some((p) => typeof p !== 'string' || !p.startsWith('/'))
    ) {
      issues.push(`${label}.pathPrefixes must be a non-empty array of strings starting with "/"`);
    }

    if (
      !Array.isArray(rawRule.methods) ||
      rawRule.methods.length === 0 ||
      rawRule.methods.some((m) => typeof m !== 'string' || m.trim().length === 0)
    ) {
      issues.push(`${label}.methods must be a non-empty array of HTTP method names`);
    }

    if (
      typeof rawRule.originPool !== 'string' ||
      !VALID_ORIGIN_POOLS.has(rawRule.originPool as DcdnOriginPool)
    ) {
      issues.push(`${label}.originPool must be a valid DcdnOriginPool`);
    }

    if (!isPlainRecord(rawRule.headerPolicy)) {
      issues.push(`${label}.headerPolicy must be a plain object`);
      return;
    }

    const hp = rawRule.headerPolicy;
    if (typeof hp.cacheControl !== 'string' || hp.cacheControl.trim().length === 0) {
      issues.push(`${label}.headerPolicy.cacheControl must be a non-empty string`);
    }
    if (!Array.isArray(hp.vary) || hp.vary.some((v) => typeof v !== 'string' || v.trim() === '')) {
      issues.push(`${label}.headerPolicy.vary must be an array of non-empty strings`);
    }
    for (const boolKey of [
      'stripRequestCookies',
      'stripRequestAuthorization',
      'stripResponseSetCookie',
      'ignoreQueryForCacheKey',
      'requireEdgeSignature',
    ] as const) {
      if (typeof hp[boolKey] !== 'boolean') {
        issues.push(`${label}.headerPolicy.${boolKey} must be a boolean`);
      }
    }

    const cacheControlLower = typeof hp.cacheControl === 'string' ? hp.cacheControl.toLowerCase() : '';

    if (routeClass === 'signed_slice') {
      if (hp.requireEdgeSignature !== true) {
        issues.push(`${label} (signed_slice) MUST requireEdgeSignature === true`);
      }
      if (hp.stripRequestCookies !== true || hp.stripResponseSetCookie !== true) {
        issues.push(`${label} (signed_slice) MUST strip request cookies and response Set-Cookie`);
      }
      if (hp.stripRequestAuthorization !== true) {
        issues.push(`${label} (signed_slice) MUST strip request Authorization`);
      }
      if (hp.ignoreQueryForCacheKey !== true) {
        issues.push(`${label} (signed_slice) MUST set ignoreQueryForCacheKey === true`);
      }
      if (
        Array.isArray(rawRule.methods) &&
        rawRule.methods.some((m) => typeof m === 'string' && !READ_ONLY_METHODS.has(m.toUpperCase()))
      ) {
        issues.push(`${label} (signed_slice) MUST only allow GET/HEAD methods`);
      }
    } else if (routeClass === 'immutable_static') {
      if (hp.stripRequestCookies !== true || hp.stripResponseSetCookie !== true) {
        issues.push(`${label} (immutable_static) MUST strip request cookies and response Set-Cookie`);
      }
      if (hp.stripRequestAuthorization !== true) {
        issues.push(`${label} (immutable_static) MUST strip request Authorization`);
      }
    } else if (routeClass === 'dynamic_api') {
      if (/\bpublic\b/i.test(cacheControlLower)) {
        issues.push(`${label} (dynamic_api) MUST NOT be publicly cached`);
      }
      if (!cacheControlLower.includes('no-store')) {
        issues.push(`${label} (dynamic_api) MUST include no-store in cacheControl`);
      }
    } else if (routeClass === 'app_shell') {
      if (/\bpublic\b/i.test(cacheControlLower)) {
        issues.push(`${label} (app_shell) MUST NOT be publicly cached`);
      }
    }
  });

  return { ok: issues.length === 0, issues };
}

export function assertValidDcdnRoutingPolicy(spec: unknown): DcdnRoutingPolicySpec {
  const result = validateDcdnRoutingPolicy(spec);
  if (!result.ok) {
    throw new Error(`Invalid DCDN routing policy: ${result.issues.join('; ')}`);
  }
  return spec as DcdnRoutingPolicySpec;
}

export type ParseEdgeSlicePathResult =
  | ({ readonly ok: true } & ParsedEdgeSlicePath)
  | {
      readonly ok: false;
      readonly statusCode: 403 | 404;
      readonly code: ErrorCode;
      readonly message: string;
      readonly reason: string;
    };

export function parseEdgeSlicePath(rawPath: string): ParseEdgeSlicePathResult {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    CONTROL_CHAR_PATTERN.test(rawPath) ||
    UNSAFE_RAW_SLICE_PATH_PATTERN.test(rawPath) ||
    !rawPath.startsWith('/slices/')
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'Unsafe slice path rejected',
      reason: 'path_traversal_rejected',
    };
  }

  const suffix = rawPath.slice('/slices/'.length);
  const rawSegments = suffix.split('/');
  if (rawSegments.length < 3) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'Malformed slice path',
      reason: 'malformed_slice_path',
    };
  }

  const decodedSegments: string[] = [];
  for (const seg of rawSegments) {
    if (seg.length === 0) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Malformed slice path',
        reason: 'malformed_slice_path',
      };
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Malformed percent-encoding in slice path',
        reason: 'malformed_slice_path',
      };
    }
    if (
      decoded.length === 0 ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0') ||
      decoded.includes('?') ||
      decoded.includes('#') ||
      CONTROL_CHAR_PATTERN.test(decoded)
    ) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Unsafe decoded segment in slice path',
        reason: 'path_traversal_rejected',
      };
    }
    decodedSegments.push(decoded);
  }

  const first = decodedSegments[0]!;
  const second = decodedSegments[1]!;
  const rest = decodedSegments.slice(2);

  let pathStyle: DcdnSlicePathStyle;
  let domainId: string;
  let dataVersion: string;

  if (first.startsWith('v=')) {
    pathStyle = 'version_prefix';
    dataVersion = first.slice(2);
    domainId = second;
    if (domainId.startsWith('v=') || rest.some((seg) => seg.startsWith('v='))) {
      return {
        ok: false,
        statusCode: 403,
        code: 'EDGE_CROSS_VERSION_REJECTED',
        message: 'Duplicate or misplaced version prefix in slice path',
        reason: 'cross_version_path_smuggling',
      };
    }
  } else {
    pathStyle = 'domain_first';
    domainId = first;
    dataVersion = second;
    if (dataVersion.startsWith('v=') || rest.some((seg) => seg.startsWith('v='))) {
      return {
        ok: false,
        statusCode: 403,
        code: 'EDGE_CROSS_VERSION_REJECTED',
        message: 'Misplaced version prefix in domain-first slice path',
        reason: 'cross_version_path_smuggling',
      };
    }
  }

  if (
    !domainId ||
    !SAFE_SEGMENT_PATTERN.test(domainId) ||
    domainId === '.' ||
    domainId === '..' ||
    domainId.includes('=')
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'Invalid domain segment in slice path',
      reason: 'malformed_slice_path',
    };
  }

  if (dataVersion === 'uninitialized') {
    return {
      ok: false,
      statusCode: 404,
      code: 'SLICE_NOT_FOUND',
      message: 'Slice data version not found',
      reason: 'invalid_data_version',
    };
  }

  if (
    !dataVersion ||
    !SAFE_SEGMENT_PATTERN.test(dataVersion) ||
    dataVersion === '.' ||
    dataVersion === '..' ||
    dataVersion.includes('=')
  ) {
    return {
      ok: false,
      statusCode: 404,
      code: 'SLICE_NOT_FOUND',
      message: 'Invalid slice data version',
      reason: 'invalid_data_version',
    };
  }

  const MONTHLY_PARTITION_FILE_RE = /^month=(\d{4}-(?:0[1-9]|1[0-2])|__null__)\.parquet$/;
  for (let idx = 0; idx < rest.length; idx += 1) {
    const seg = rest[idx]!;
    const isAllowedPartitionLeaf =
      rest[0] === 'partitions' &&
      idx === rest.length - 1 &&
      MONTHLY_PARTITION_FILE_RE.test(seg);
    if ((!SAFE_SEGMENT_PATTERN.test(seg) && !isAllowedPartitionLeaf) || seg === '.' || seg === '..') {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Invalid artifact segment in slice path',
        reason: 'malformed_slice_path',
      };
    }
  }

  const artifactPath = rest.join('/');
  const canonicalPath = `/slices/v=${dataVersion}/${domainId}/${artifactPath}`;

  return {
    ok: true,
    pathStyle,
    domainId,
    dataVersion,
    artifactPath,
    canonicalPath,
  };
}

function normalizeHeadersRecord(
  headers?: Headers | Readonly<Record<string, string | string[] | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) {
    return out;
  }
  if (typeof (headers as Headers).forEach === 'function' && typeof (headers as Headers).get === 'function') {
    (headers as Headers).forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  for (const [key, value] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (value === undefined) {
      continue;
    }
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

function sanitizeForwardedHeaders(
  normalizedHeaders: Readonly<Record<string, string>>,
  rule: DcdnPathRule,
): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const [key, value] of Object.entries(normalizedHeaders)) {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie') {
      continue;
    }
    if (rule.headerPolicy.stripRequestCookies && (lower === 'cookie' || lower === 'cookie2')) {
      continue;
    }
    if (
      rule.headerPolicy.stripRequestAuthorization &&
      (lower === 'authorization' || lower === 'proxy-authorization' || lower === 'x-session-token')
    ) {
      continue;
    }
    forwarded[lower] = value;
  }
  return forwarded;
}

function matchDcdnPathRule(rawPath: string, policy: DcdnRoutingPolicySpec): DcdnPathRule | null {
  let bestRule: DcdnPathRule | null = null;
  let bestPrefixLen = -1;
  for (const rule of policy.rules) {
    for (const prefix of rule.pathPrefixes) {
      const matches =
        prefix === '/'
          ? rawPath.startsWith('/')
          : prefix.endsWith('/') || prefix.endsWith('=')
            ? rawPath.startsWith(prefix)
            : rawPath === prefix || rawPath.startsWith(`${prefix}/`);
      if (matches && prefix.length > bestPrefixLen) {
        bestRule = rule;
        bestPrefixLen = prefix.length;
      }
    }
  }
  return bestRule;
}

function hasSyntacticallyValidEdgeSignatureParams(searchParams: URLSearchParams): boolean {
  const expValues = searchParams.getAll('exp');
  const epValues = searchParams.getAll('ep');
  const phValues = searchParams.getAll('ph');
  const sigValues = searchParams.getAll('sig');
  if (
    expValues.length !== 1 ||
    epValues.length !== 1 ||
    phValues.length !== 1 ||
    sigValues.length !== 1
  ) {
    return false;
  }
  const exp = expValues[0]!;
  const ep = epValues[0]!;
  const ph = phValues[0]!;
  const sig = sigValues[0]!;
  return (
    STRICT_POSITIVE_INT_PATTERN.test(exp) &&
    STRICT_POSITIVE_INT_PATTERN.test(ep) &&
    ph.trim().length > 0 &&
    !CONTROL_CHAR_PATTERN.test(ph) &&
    BASE64URL_PATTERN.test(sig)
  );
}

export interface EvaluateDcdnRouteInput {
  readonly method: string;
  readonly rawUrl: string;
  readonly headers?: Headers | Readonly<Record<string, string | string[] | undefined>>;
  readonly expectedDataVersion?: string | null;
  readonly policy?: DcdnRoutingPolicySpec;
}

export function evaluateDcdnRoute(input: EvaluateDcdnRouteInput): DcdnRouteMatchResult {
  const activePolicy = input.policy ?? DEFAULT_DCDN_ROUTING_POLICY;
  const validation = validateDcdnRoutingPolicy(activePolicy);
  const normalizedIncoming = normalizeHeadersRecord(input.headers);
  if (!validation.ok) {
    return {
      allowed: false,
      statusCode: 500,
      code: 'DCDN_ROUTE_REJECTED',
      message: `Invalid DCDN routing policy: ${validation.issues[0] ?? 'unknown'}`,
      routeClass: 'dynamic_api',
      ruleId: 'invalid-policy',
      originPool: 'origin_api',
      forwardedHeaders: {},
      responseCacheControl: 'private, no-store',
      stripResponseSetCookie: true,
    };
  }

  const rawUrl = input.rawUrl;
  const qIndex = rawUrl.indexOf('?');
  const rawPathInput = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
  const rawQuery = qIndex >= 0 ? rawUrl.slice(qIndex + 1) : '';
  let pathname = rawPathInput;
  if (/^https?:\/\//i.test(rawPathInput)) {
    try {
      const parsed = new URL(rawUrl);
      const schemeEnd = rawPathInput.indexOf('://') + 3;
      const slashIdx = rawPathInput.indexOf('/', schemeEnd);
      const hashIdx = rawPathInput.indexOf('#', schemeEnd);
      const rawEnd = hashIdx >= 0 ? hashIdx : rawPathInput.length;
      pathname = slashIdx >= 0 && slashIdx < rawEnd ? rawPathInput.slice(slashIdx, rawEnd) : parsed.pathname;
    } catch {
      return {
        allowed: false,
        statusCode: 400,
        code: 'DCDN_ROUTE_REJECTED',
        message: 'Malformed URL in DCDN route evaluation',
        routeClass: 'dynamic_api',
        ruleId: 'malformed-url',
        originPool: 'origin_api',
        forwardedHeaders: {},
        responseCacheControl: 'private, no-store',
        stripResponseSetCookie: true,
      };
    }
  }

  const rule = matchDcdnPathRule(pathname, activePolicy);
  if (!rule) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'DCDN_ROUTE_REJECTED',
      message: 'No matching DCDN routing rule',
      routeClass: 'dynamic_api',
      ruleId: 'unmatched',
      originPool: 'origin_api',
      forwardedHeaders: {},
      responseCacheControl: 'private, no-store',
      stripResponseSetCookie: true,
    };
  }

  const forwardedHeaders = sanitizeForwardedHeaders(normalizedIncoming, rule);
  const method = input.method.toUpperCase();
  if (!rule.methods.some((m) => m.toUpperCase() === method)) {
    return {
      allowed: false,
      statusCode: 405,
      code: 'DCDN_ROUTE_REJECTED',
      message: `Method ${method} is not allowed for ${rule.routeClass} route`,
      routeClass: rule.routeClass,
      ruleId: rule.id,
      originPool: rule.originPool,
      forwardedHeaders,
      responseCacheControl: 'private, no-store',
      stripResponseSetCookie: rule.headerPolicy.stripResponseSetCookie,
    };
  }

  if (rule.routeClass === 'signed_slice') {
    const parsedSlice = parseEdgeSlicePath(pathname);
    if (!parsedSlice.ok) {
      return {
        allowed: false,
        statusCode: parsedSlice.statusCode,
        code: parsedSlice.code,
        message: parsedSlice.message,
        routeClass: 'signed_slice',
        ruleId: rule.id,
        originPool: rule.originPool,
        forwardedHeaders,
        responseCacheControl: 'private, no-store',
        stripResponseSetCookie: true,
      };
    }

    const searchParams = new URLSearchParams(rawQuery);
    if (rule.headerPolicy.requireEdgeSignature && !hasSyntacticallyValidEdgeSignatureParams(searchParams)) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'EDGE_SIGNATURE_INVALID',
        message: 'Missing or malformed edge slice signature parameters',
        routeClass: 'signed_slice',
        ruleId: rule.id,
        originPool: rule.originPool,
        parsedSlicePath: parsedSlice,
        forwardedHeaders,
        responseCacheControl: 'private, no-store',
        stripResponseSetCookie: true,
      };
    }

    if (
      input.expectedDataVersion !== undefined &&
      input.expectedDataVersion !== null &&
      input.expectedDataVersion.length > 0 &&
      parsedSlice.dataVersion !== input.expectedDataVersion
    ) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'EDGE_CROSS_VERSION_REJECTED',
        message: `Slice version "${parsedSlice.dataVersion}" does not match active version "${input.expectedDataVersion}"`,
        routeClass: 'signed_slice',
        ruleId: rule.id,
        originPool: rule.originPool,
        parsedSlicePath: parsedSlice,
        forwardedHeaders,
        responseCacheControl: 'private, no-store',
        stripResponseSetCookie: true,
      };
    }

    return {
      allowed: true,
      statusCode: 200,
      routeClass: 'signed_slice',
      ruleId: rule.id,
      originPool: rule.originPool,
      canonicalCacheKey: parsedSlice.canonicalPath,
      parsedSlicePath: parsedSlice,
      forwardedHeaders,
      responseCacheControl: rule.headerPolicy.cacheControl,
      stripResponseSetCookie: rule.headerPolicy.stripResponseSetCookie,
    };
  }

  const canonicalCacheKey =
    rule.routeClass === 'immutable_static'
      ? rule.headerPolicy.ignoreQueryForCacheKey || rawQuery.length === 0
        ? pathname
        : `${pathname}?${rawQuery}`
      : undefined;

  return {
    allowed: true,
    statusCode: 200,
    routeClass: rule.routeClass,
    ruleId: rule.id,
    originPool: rule.originPool,
    ...(canonicalCacheKey !== undefined ? { canonicalCacheKey } : {}),
    forwardedHeaders,
    responseCacheControl: rule.headerPolicy.cacheControl,
    stripResponseSetCookie: rule.headerPolicy.stripResponseSetCookie,
  };
}

export interface BuildEdgeSliceResponseHeadersInput {
  readonly cacheableAtEdge: boolean;
  readonly hasRequestAuthOrCookie: boolean;
  readonly isError: boolean;
  readonly policy?: DcdnRoutingPolicySpec;
  readonly dataVersion?: string;
  readonly canonicalCacheKey?: string;
}

export function buildEdgeSliceResponseHeaders(
  input: BuildEdgeSliceResponseHeadersInput,
): Record<string, string> {
  const activePolicy = input.policy ?? DEFAULT_DCDN_ROUTING_POLICY;
  const signedSliceRule = activePolicy.rules.find((r) => r.routeClass === 'signed_slice');
  const headers: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'x-dcdn-route-class': 'signed_slice',
  };

  if (input.canonicalCacheKey) {
    headers['x-dcdn-cache-key'] = input.canonicalCacheKey;
  }
  if (input.dataVersion) {
    headers['x-dcdn-data-version'] = input.dataVersion;
  }

  if (input.isError || input.hasRequestAuthOrCookie || !input.cacheableAtEdge || !signedSliceRule) {
    headers['cache-control'] = 'private, no-store';
    headers['x-dcdn-cache-policy'] = 'bypass-private';
    return headers;
  }

  headers['cache-control'] = signedSliceRule.headerPolicy.cacheControl;
  if (signedSliceRule.headerPolicy.vary.length > 0) {
    headers.vary = signedSliceRule.headerPolicy.vary.join(', ');
  }
  headers['x-dcdn-cache-policy'] = 'edge-immutable';
  return headers;
}

export function findCookieAuthLeakageViolations(
  headers: Headers | Readonly<Record<string, string | string[] | undefined>>,
): readonly string[] {
  const normalized = normalizeHeadersRecord(headers);
  const violations: string[] = [];

  for (const forbidden of SENSITIVE_HEADER_NAMES) {
    const val = normalized[forbidden];
    if (val !== undefined && val.trim().length > 0) {
      violations.push(`forbidden header "${forbidden}" leaked`);
    }
  }

  const cacheControl = normalized['cache-control'] ?? '';
  if (/\bpublic\b/i.test(cacheControl)) {
    const hasAuthOrCookie = SENSITIVE_HEADER_NAMES.some((name) => {
      const val = normalized[name];
      return val !== undefined && val.trim().length > 0;
    });
    if (hasAuthOrCookie) {
      violations.push('public cache-control coexists with cookie/auth header');
    }
  }

  return violations;
}

export function assertNoCookieAuthLeakage(
  headers: Headers | Readonly<Record<string, string | string[] | undefined>>,
): void {
  const violations = findCookieAuthLeakageViolations(headers);
  if (violations.length > 0) {
    throw new Error(`Cookie/auth leakage violation: ${violations.join('; ')}`);
  }
}

function parseDcdnBoolean(raw: string | undefined, defaultValue: boolean, name: string): boolean {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') {
    return true;
  }
  if (normalized === '0' || normalized === 'false') {
    return false;
  }
  throw new Error(`Invalid ${name}: expected boolean ("true"/"false"/"1"/"0")`);
}

export function resolveDcdnConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DcdnRuntimeConfig {
  const enabled = parseDcdnBoolean(env.DCDN_EDGE_CACHE_ENABLED, false, 'DCDN_EDGE_CACHE_ENABLED');
  const enforceActiveVersion = parseDcdnBoolean(
    env.DCDN_ENFORCE_ACTIVE_VERSION,
    false,
    'DCDN_ENFORCE_ACTIVE_VERSION',
  );
  const rawStyle = env.DCDN_SLICE_PATH_STYLE?.trim();
  let edgeSlicePathStyle: DcdnSlicePathStyle = 'domain_first';
  if (rawStyle && rawStyle.length > 0) {
    if (!VALID_SLICE_PATH_STYLES.has(rawStyle as DcdnSlicePathStyle)) {
      throw new Error(
        `Invalid DCDN_SLICE_PATH_STYLE "${rawStyle}": expected "domain_first" or "version_prefix"`,
      );
    }
    edgeSlicePathStyle = rawStyle as DcdnSlicePathStyle;
  }

  return {
    enabled,
    edgeSlicePathStyle,
    enforceActiveVersion,
  };
}
