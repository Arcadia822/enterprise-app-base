/**
 * Zero-dependency, domain-agnostic reference DCDN edge worker.
 *
 * Implements same-origin path classification, SEA / MEA / HMT regional POP routing,
 * constant-time HMAC-SHA256 edge-signature verification for /slices/* routes,
 * securityEpoch & <=900s TTL enforcement, cookie/auth header stripping on edge routes,
 * RFC 9213 CDN-Cache-Control for immutable Parquet snapshots, strict no-store bypass
 * for /api/auth/* & dynamic APIs, canonical query-stripped cache key generation, and
 * fail-closed rejection.
 */

const MAX_SIGNATURE_TTL_SECONDS = 900;
const MIN_SECRET_BYTES = 32;
const HMAC_SHA256_DIGEST_BYTES = 32;
const HMAC_SHA256_BASE64URL_LENGTH = 43;
const MAX_PERM_HASH_LENGTH = 256;
const IMMUTABLE_PARQUET_EDGE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const MONTHLY_PARTITION_FILE_RE = /^month=(\d{4}-(?:0[1-9]|1[0-2])|__null__)\.parquet$/;
const STRICT_POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const UNSAFE_ROUTE_PATH_PATTERN = /(?:\.\.|%2e|%2f|\\|%5c|\0|%00|\/\/)/i;
const UNSAFE_SLICE_PATH_PATTERN = /(?:\.\.|%2e|%2f|\\|%5c|\0|%00|\/\/|\?|#)/i;
const SENSITIVE_REQUEST_HEADERS = new Set([
  'cookie',
  'cookie2',
  'authorization',
  'proxy-authorization',
  'x-session-token',
]);

export const REGIONAL_POP_TOPOLOGY = {
  SEA: {
    group: 'SEA',
    originShield: 'hmt-hkg',
    defaultPop: 'sea-sg',
    countryCodes: ['SG', 'MY', 'ID', 'TH', 'VN', 'PH', 'BN', 'KH', 'LA', 'MM'],
    pops: {
      'sea-sg': { city: 'Singapore', country: 'SG', tier: 'primary' },
      'sea-kul': { city: 'Kuala Lumpur', country: 'MY', tier: 'edge' },
      'sea-jkt': { city: 'Jakarta', country: 'ID', tier: 'edge' },
    },
  },
  MEA: {
    group: 'MEA',
    originShield: 'sea-sg',
    defaultPop: 'mea-dxb',
    countryCodes: ['AE', 'BH', 'SA', 'QA', 'OM', 'KW', 'EG', 'ZA', 'KE', 'NG', 'MA', 'IL', 'JO', 'TR'],
    pops: {
      'mea-dxb': { city: 'Dubai', country: 'AE', tier: 'primary' },
      'mea-bah': { city: 'Bahrain', country: 'BH', tier: 'edge' },
      'mea-fra': { city: 'Frankfurt Relay', country: 'DE', tier: 'relay' },
    },
  },
  HMT: {
    group: 'HMT',
    originShield: 'hmt-hkg',
    defaultPop: 'hmt-hkg',
    countryCodes: ['HK', 'MO', 'TW'],
    pops: {
      'hmt-hkg': { city: 'Hong Kong', country: 'HK', tier: 'primary' },
      'hmt-tpe': { city: 'Taipei', country: 'TW', tier: 'edge' },
    },
  },
  CN: {
    group: 'CN',
    originShield: 'cn-bj',
    defaultPop: 'cn-bj',
    countryCodes: ['CN'],
    pops: {
      'cn-bj': { city: 'Beijing', country: 'CN', tier: 'origin' },
    },
  },
};

const POP_CODE_INDEX = new Map();
const COUNTRY_CODE_INDEX = new Map();
for (const region of Object.values(REGIONAL_POP_TOPOLOGY)) {
  for (const [popCode, popMeta] of Object.entries(region.pops)) {
    POP_CODE_INDEX.set(popCode, {
      regionGroup: region.group,
      popCode,
      originShield: region.originShield,
      popTier: popMeta.tier,
    });
  }
  for (const countryCode of region.countryCodes) {
    const popCode =
      countryCode === 'MY'
        ? 'sea-kul'
        : countryCode === 'ID'
          ? 'sea-jkt'
          : countryCode === 'BH'
            ? 'mea-bah'
            : countryCode === 'TW'
              ? 'hmt-tpe'
              : region.defaultPop;
    COUNTRY_CODE_INDEX.set(countryCode, {
      regionGroup: region.group,
      popCode,
      originShield: region.originShield,
      popTier: region.pops[popCode].tier,
    });
  }
}

const DEFAULT_RULES = [
  {
    id: 'immutable-static',
    routeClass: 'immutable_static',
    pathPrefixes: ['/assets/'],
    methods: ['GET', 'HEAD'],
    originPool: 'edge_static',
    cacheControl: 'public, max-age=31536000, immutable',
    vary: 'Accept-Encoding',
    stripCookiesAndAuth: true,
    ignoreQueryForCacheKey: false,
    requireEdgeSignature: false,
  },
  {
    id: 'signed-slice',
    routeClass: 'signed_slice',
    pathPrefixes: ['/slices/v=', '/slices/'],
    methods: ['GET', 'HEAD'],
    originPool: 'edge_slice_object',
    cacheControl: 'public, max-age=60, s-maxage=86400, immutable',
    vary: 'Accept-Encoding',
    stripCookiesAndAuth: true,
    ignoreQueryForCacheKey: true,
    requireEdgeSignature: true,
  },
  {
    id: 'dynamic-api',
    routeClass: 'dynamic_api',
    pathPrefixes: ['/api/', '/mcp', '/agent-guide', '/agent-guide/', '/healthz', '/readyz'],
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    originPool: 'origin_api',
    cacheControl: 'private, no-store',
    vary: 'Origin, Cookie, Authorization',
    stripCookiesAndAuth: false,
    ignoreQueryForCacheKey: false,
    requireEdgeSignature: false,
  },
  {
    id: 'app-shell',
    routeClass: 'app_shell',
    pathPrefixes: ['/'],
    methods: ['GET', 'HEAD'],
    originPool: 'edge_static',
    cacheControl: 'no-cache, no-store, must-revalidate',
    vary: 'Accept-Encoding',
    stripCookiesAndAuth: true,
    ignoreQueryForCacheKey: false,
    requireEdgeSignature: false,
  },
];

function isTruthyFlag(value) {
  if (value === true) return true;
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function matchRouteRule(pathname) {
  let best = null;
  let bestLen = -1;
  for (const rule of DEFAULT_RULES) {
    for (const prefix of rule.pathPrefixes) {
      const matches =
        prefix === '/'
          ? pathname.startsWith('/')
          : prefix.endsWith('/') || prefix.endsWith('=')
            ? pathname.startsWith(prefix)
            : pathname === prefix || pathname.startsWith(`${prefix}/`);
      if (matches && prefix.length > bestLen) {
        best = rule;
        bestLen = prefix.length;
      }
    }
  }
  return best;
}

export function resolveRegionalPopRoute(headers) {
  const normalized = new Map();
  for (const [rawKey, rawVal] of toHeaderEntries(headers)) {
    const val = String(rawVal ?? '').trim();
    if (val && !CONTROL_CHAR_PATTERN.test(val)) {
      normalized.set(rawKey.toLowerCase(), val);
    }
  }

  const explicitRegion = (normalized.get('x-edge-region') ?? '').toLowerCase();
  if (explicitRegion) {
    const exactPop = POP_CODE_INDEX.get(explicitRegion);
    if (exactPop) {
      return { ...exactPop };
    }
    if (explicitRegion === 'sea' || explicitRegion.startsWith('sea-')) {
      return { ...POP_CODE_INDEX.get('sea-sg') };
    }
    if (explicitRegion === 'mea' || explicitRegion.startsWith('mea-')) {
      return { ...POP_CODE_INDEX.get('mea-dxb') };
    }
    if (explicitRegion === 'hmt' || explicitRegion.startsWith('hmt-')) {
      return { ...POP_CODE_INDEX.get('hmt-hkg') };
    }
    if (explicitRegion === 'cn' || explicitRegion.startsWith('cn-')) {
      return { ...POP_CODE_INDEX.get('cn-bj') };
    }
  }

  const countryHeader =
    normalized.get('cf-ipcountry') ??
    normalized.get('x-byteplus-geo-country') ??
    normalized.get('x-volc-geo-country') ??
    normalized.get('x-geo-country') ??
    '';
  const country = countryHeader.toUpperCase();
  if (country && COUNTRY_CODE_INDEX.has(country)) {
    return { ...COUNTRY_CODE_INDEX.get(country) };
  }

  return {
    regionGroup: 'GLOBAL',
    popCode: 'hmt-hkg',
    originShield: 'hmt-hkg',
    popTier: 'relay',
  };
}

export function parseEdgeSlicePathname(rawPath) {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    CONTROL_CHAR_PATTERN.test(rawPath) ||
    UNSAFE_SLICE_PATH_PATTERN.test(rawPath) ||
    !rawPath.startsWith('/slices/')
  ) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'Unsafe slice path rejected',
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
    };
  }

  const decodedSegments = [];
  for (const seg of rawSegments) {
    if (!seg) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Malformed slice path',
      };
    }
    let decoded;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Malformed percent-encoding in slice path',
      };
    }
    if (
      !decoded ||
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
      };
    }
    decodedSegments.push(decoded);
  }

  const first = decodedSegments[0];
  const second = decodedSegments[1];
  const rest = decodedSegments.slice(2);

  let pathStyle;
  let domainId;
  let dataVersion;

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
    };
  }

  if (
    !dataVersion ||
    dataVersion === 'uninitialized' ||
    !SAFE_SEGMENT_PATTERN.test(dataVersion) ||
    dataVersion === '.' ||
    dataVersion === '..' ||
    dataVersion.includes('=')
  ) {
    return {
      ok: false,
      statusCode: 404,
      code: 'SLICE_NOT_FOUND',
      message: 'Slice data version not found',
    };
  }

  for (let idx = 0; idx < rest.length; idx += 1) {
    const seg = rest[idx];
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
      };
    }
  }

  const artifactPath = rest.join('/');
  return {
    ok: true,
    pathStyle,
    domainId,
    dataVersion,
    artifactPath,
    canonicalPath: `/slices/v=${dataVersion}/${domainId}/${artifactPath}`,
  };
}

function decodeBase64Url(str) {
  if (!BASE64URL_PATTERN.test(str)) {
    return null;
  }
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function encodeBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function resolveSigningKeyBytes(env) {
  const explicit = env?.EDGE_SIGNING_KEY ?? env?.AUTH_EDGE_SIGNING_SECRET;
  if (explicit instanceof Uint8Array) {
    if (explicit.byteLength < MIN_SECRET_BYTES) {
      throw new Error(`EDGE_SIGNING_KEY must be at least ${MIN_SECRET_BYTES} bytes`);
    }
    return explicit;
  }
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    const bytes = new TextEncoder().encode(explicit.trim());
    if (bytes.byteLength < MIN_SECRET_BYTES) {
      throw new Error(`AUTH_EDGE_SIGNING_SECRET must be at least ${MIN_SECRET_BYTES} bytes`);
    }
    return bytes;
  }
  const sessionSecret = typeof env?.AUTH_SESSION_SECRET === 'string' ? env.AUTH_SESSION_SECRET.trim() : '';
  if (!sessionSecret) {
    return null;
  }
  const encoder = new TextEncoder();
  const baseKey = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(sessionSecret),
    'HKDF',
    false,
    ['deriveBits'],
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode('local-bi:edge-sig:v1'),
      info: encoder.encode('hmac-sha256-url-signing'),
    },
    baseKey,
    256,
  );
  return new Uint8Array(bits);
}

async function computeHmacSha256(keyBytes, message) {
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sigBuf = await globalThis.crypto.subtle.sign(
    'HMAC',
    cryptoKey,
    new TextEncoder().encode(message),
  );
  return new Uint8Array(sigBuf);
}

function jsonErrorResponse(status, code, message, extra = {}, headers = {}) {
  return new Response(
    JSON.stringify({
      ok: false,
      code,
      message,
      ...extra,
    }),
    {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'private, no-store',
        'cdn-cache-control': 'no-store',
        pragma: 'no-cache',
        'x-content-type-options': 'nosniff',
        ...headers,
      },
    },
  );
}

function toHeaderEntries(headers) {
  if (!headers) return [];
  if (typeof headers.entries === 'function') {
    return Array.from(headers.entries());
  }
  return Object.entries(headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v)]);
}

function buildSanitizedRequestHeaders(headers, stripCookiesAndAuth) {
  const out = new Headers();
  let hadRequestAuthOrCookie = false;
  for (const [rawKey, rawVal] of toHeaderEntries(headers)) {
    const key = rawKey.toLowerCase();
    if (key === 'set-cookie') {
      continue;
    }
    if (SENSITIVE_REQUEST_HEADERS.has(key) && String(rawVal).trim().length > 0) {
      hadRequestAuthOrCookie = true;
      if (stripCookiesAndAuth) {
        continue;
      }
    }
    try {
      out.set(key, rawVal);
    } catch {
      // Drop malformed or non-ByteString incoming header values rather than crashing the edge worker.
    }
  }
  return { headers: out, hadRequestAuthOrCookie };
}

function extractRawPathname(rawUrl, parsedUrl) {
  const hashIdxAll = rawUrl.indexOf('#');
  const withoutHash = hashIdxAll >= 0 ? rawUrl.slice(0, hashIdxAll) : rawUrl;
  const qIndex = withoutHash.indexOf('?');
  const rawPathPart = qIndex >= 0 ? withoutHash.slice(0, qIndex) : withoutHash;
  if (!/^https?:\/\//i.test(rawPathPart)) {
    return rawPathPart;
  }
  const schemeEnd = rawPathPart.indexOf('://') + 3;
  const slashIdx = rawPathPart.indexOf('/', schemeEnd);
  return slashIdx >= 0 ? rawPathPart.slice(slashIdx) : parsedUrl.pathname;
}

export async function handleEdgeRequest(request, env = {}) {
  const method = String(request?.method ?? 'GET').toUpperCase();
  const rawUrl = String(request?.url ?? '/');

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl, 'http://edge.local');
  } catch {
    return jsonErrorResponse(400, 'DCDN_ROUTE_REJECTED', 'Malformed request URL');
  }

  const rawPathname = extractRawPathname(rawUrl, parsedUrl);
  const popRoute = resolveRegionalPopRoute(request?.headers);
  const regionHeaders = {
    'x-dcdn-region-group': popRoute.regionGroup,
    'x-dcdn-pop': popRoute.popCode,
    'x-dcdn-origin-shield': popRoute.originShield,
  };

  const rule = matchRouteRule(rawPathname);
  const normalizedRule = matchRouteRule(parsedUrl.pathname);
  if (!rule || !normalizedRule || rule.routeClass !== normalizedRule.routeClass) {
    return jsonErrorResponse(
      403,
      'DCDN_ROUTE_REJECTED',
      'No matching or consistent DCDN routing rule',
      {},
      { ...regionHeaders, 'x-dcdn-cache-policy': 'bypass-private' },
    );
  }

  if (
    rule.routeClass !== 'signed_slice' &&
    (CONTROL_CHAR_PATTERN.test(rawPathname) || UNSAFE_ROUTE_PATH_PATTERN.test(rawPathname))
  ) {
    return jsonErrorResponse(
      403,
      'DCDN_ROUTE_REJECTED',
      'Unsafe path traversal or encoded separator rejected',
      {},
      { ...regionHeaders, 'x-dcdn-route-class': rule.routeClass, 'x-dcdn-cache-policy': 'bypass-private' },
    );
  }

  if (!rule.methods.includes(method)) {
    return jsonErrorResponse(
      405,
      'DCDN_ROUTE_REJECTED',
      `Method ${method} is not allowed on ${rule.routeClass} route`,
      {},
      regionHeaders,
    );
  }

  const { headers: forwardedHeaders, hadRequestAuthOrCookie } = buildSanitizedRequestHeaders(
    request?.headers,
    rule.stripCookiesAndAuth,
  );

  let canonicalCacheKey = rule.ignoreQueryForCacheKey
    ? rawPathname
    : `${rawPathname}${parsedUrl.search}`;
  let parsedSlice = null;

  if (rule.routeClass === 'signed_slice') {
    if (isTruthyFlag(env.KILL_SWITCH_ACTIVE)) {
      return jsonErrorResponse(
        403,
        'KILL_SWITCH_ACTIVE',
        'Emergency kill-switch is active',
        { action: 'PURGE_LOCAL_CACHE' },
        { ...regionHeaders, 'x-dcdn-route-class': 'signed_slice', 'x-dcdn-cache-policy': 'bypass-private' },
      );
    }

    parsedSlice = parseEdgeSlicePathname(rawPathname);
    if (!parsedSlice.ok) {
      return jsonErrorResponse(
        parsedSlice.statusCode,
        parsedSlice.code,
        parsedSlice.message,
        {},
        { ...regionHeaders, 'x-dcdn-route-class': 'signed_slice', 'x-dcdn-cache-policy': 'bypass-private' },
      );
    }

    const activeDataVersion =
      typeof env.ACTIVE_DATA_VERSION === 'string' && env.ACTIVE_DATA_VERSION.trim().length > 0
        ? env.ACTIVE_DATA_VERSION.trim()
        : null;
    if (activeDataVersion && parsedSlice.dataVersion !== activeDataVersion) {
      return jsonErrorResponse(
        403,
        'EDGE_CROSS_VERSION_REJECTED',
        `Slice version "${parsedSlice.dataVersion}" does not match active version "${activeDataVersion}"`,
        {},
        {
          ...regionHeaders,
          'x-dcdn-route-class': 'signed_slice',
          'x-dcdn-cache-policy': 'bypass-private',
          'x-dcdn-data-version': parsedSlice.dataVersion,
        },
      );
    }

    const searchParams = parsedUrl.searchParams;
    const expVals = searchParams.getAll('exp');
    const epVals = searchParams.getAll('ep');
    const phVals = searchParams.getAll('ph');
    const sigVals = searchParams.getAll('sig');

    if (
      expVals.length !== 1 ||
      epVals.length !== 1 ||
      phVals.length !== 1 ||
      sigVals.length !== 1
    ) {
      return jsonErrorResponse(
        403,
        'EDGE_SIGNATURE_INVALID',
        'Missing or duplicate edge slice signature parameters',
        {},
        { ...regionHeaders, 'x-dcdn-route-class': 'signed_slice', 'x-dcdn-cache-policy': 'bypass-private' },
      );
    }

    const rawExp = expVals[0];
    const rawEp = epVals[0];
    const permHash = phVals[0];
    const sig = sigVals[0];

    if (
      !STRICT_POSITIVE_INT_PATTERN.test(rawExp) ||
      !STRICT_POSITIVE_INT_PATTERN.test(rawEp) ||
      !permHash ||
      permHash.trim().length === 0 ||
      permHash.length > MAX_PERM_HASH_LENGTH ||
      CONTROL_CHAR_PATTERN.test(permHash) ||
      sig.length !== HMAC_SHA256_BASE64URL_LENGTH ||
      !BASE64URL_PATTERN.test(sig)
    ) {
      return jsonErrorResponse(
        403,
        'EDGE_SIGNATURE_INVALID',
        'Missing or malformed edge slice signature parameters',
        {},
        { ...regionHeaders, 'x-dcdn-route-class': 'signed_slice', 'x-dcdn-cache-policy': 'bypass-private' },
      );
    }

    const exp = Number(rawExp);
    const ep = Number(rawEp);
    if (!Number.isSafeInteger(exp) || !Number.isSafeInteger(ep)) {
      return jsonErrorResponse(
        403,
        'EDGE_SIGNATURE_INVALID',
        'Edge slice signature numeric claims out of safe range',
        {},
        { ...regionHeaders, 'x-dcdn-route-class': 'signed_slice', 'x-dcdn-cache-policy': 'bypass-private' },
      );
    }

    let signingKeyBytes;
    try {
      signingKeyBytes = await resolveSigningKeyBytes(env);
    } catch {
      signingKeyBytes = null;
    }
    if (!signingKeyBytes) {
      return jsonErrorResponse(
        403,
        'EDGE_SIGNATURE_INVALID',
        'Edge signing key is not configured',
        {},
        { ...regionHeaders, 'x-dcdn-route-class': 'signed_slice', 'x-dcdn-cache-policy': 'bypass-private' },
      );
    }

    const canonicalPayload = [
      'v1',
      parsedSlice.domainId,
      parsedSlice.dataVersion,
      parsedSlice.artifactPath,
      String(ep),
      String(exp),
      permHash,
    ].join('\n');

    const expectedDigest = await computeHmacSha256(signingKeyBytes, canonicalPayload);
    const actualDigest = decodeBase64Url(sig);
    if (
      !actualDigest ||
      actualDigest.length !== HMAC_SHA256_DIGEST_BYTES ||
      !constantTimeEqual(actualDigest, expectedDigest) ||
      encodeBase64Url(actualDigest) !== sig
    ) {
      return jsonErrorResponse(
        403,
        'EDGE_SIGNATURE_INVALID',
        'Invalid edge slice signature',
        {},
        { ...regionHeaders, 'x-dcdn-route-class': 'signed_slice', 'x-dcdn-cache-policy': 'bypass-private' },
      );
    }

    const currentEpoch = Number(env.CURRENT_SECURITY_EPOCH ?? 1);
    if (!Number.isSafeInteger(currentEpoch) || ep !== currentEpoch) {
      return jsonErrorResponse(
        403,
        'SESSION_REVOKED',
        'Edge slice signature security epoch mismatch',
        { action: 'PURGE_LOCAL_CACHE' },
        { ...regionHeaders, 'x-dcdn-route-class': 'signed_slice', 'x-dcdn-cache-policy': 'bypass-private' },
      );
    }

    const nowSec =
      typeof env.nowSec === 'function'
        ? Math.floor(env.nowSec())
        : typeof env.nowSec === 'number'
          ? Math.floor(env.nowSec)
          : Math.floor(Date.now() / 1000);
    const configuredMaxTtl = Number(env.MAX_SIGNATURE_TTL_SECONDS ?? MAX_SIGNATURE_TTL_SECONDS);
    const effectiveMaxTtl = Math.min(
      Number.isFinite(configuredMaxTtl) && configuredMaxTtl > 0
        ? configuredMaxTtl
        : MAX_SIGNATURE_TTL_SECONDS,
      MAX_SIGNATURE_TTL_SECONDS,
    );
    const remainingSec = exp - nowSec;
    if (remainingSec <= 0 || remainingSec > effectiveMaxTtl) {
      return jsonErrorResponse(
        403,
        'EDGE_SIGNATURE_EXPIRED',
        'Edge slice signature has expired or exceeds maximum TTL',
        {},
        { ...regionHeaders, 'x-dcdn-route-class': 'signed_slice', 'x-dcdn-cache-policy': 'bypass-private' },
      );
    }

    canonicalCacheKey = parsedSlice.canonicalPath;
  }

  const isParquetSlice =
    parsedSlice !== null && parsedSlice.artifactPath.toLowerCase().endsWith('.parquet');

  forwardedHeaders.set('x-dcdn-route-class', rule.routeClass);
  forwardedHeaders.set('x-dcdn-origin-pool', rule.originPool);
  forwardedHeaders.set('x-dcdn-region-group', popRoute.regionGroup);
  forwardedHeaders.set('x-dcdn-pop', popRoute.popCode);
  forwardedHeaders.set('x-dcdn-origin-shield', popRoute.originShield);
  if (rule.routeClass === 'signed_slice' || rule.routeClass === 'immutable_static') {
    forwardedHeaders.set('x-dcdn-cache-key', canonicalCacheKey);
  } else {
    forwardedHeaders.delete('x-dcdn-cache-key');
  }

  if (typeof env.upstreamFetch === 'function') {
    const upstreamResponse = await env.upstreamFetch(parsedUrl.toString(), {
      method,
      headers: forwardedHeaders,
    });
    const outHeaders = new Headers(upstreamResponse.headers);
    if (rule.stripCookiesAndAuth) {
      outHeaders.delete('set-cookie');
      outHeaders.delete('authorization');
      outHeaders.delete('proxy-authorization');
      outHeaders.delete('x-session-token');
    }
    outHeaders.set('x-content-type-options', 'nosniff');
    outHeaders.set('x-dcdn-route-class', rule.routeClass);
    outHeaders.set('x-dcdn-region-group', popRoute.regionGroup);
    outHeaders.set('x-dcdn-pop', popRoute.popCode);
    outHeaders.set('x-dcdn-origin-shield', popRoute.originShield);
    if (parsedSlice) {
      outHeaders.set('x-dcdn-cache-key', canonicalCacheKey);
      outHeaders.set('x-dcdn-data-version', parsedSlice.dataVersion);
    }

    const upstreamCacheControl = (upstreamResponse.headers.get('cache-control') ?? '').toLowerCase();
    const forcePrivateBypass =
      rule.routeClass === 'dynamic_api' ||
      !upstreamResponse.ok ||
      (rule.routeClass === 'signed_slice' &&
        (hadRequestAuthOrCookie ||
          upstreamCacheControl.includes('private') ||
          upstreamCacheControl.includes('no-store')));

    if (forcePrivateBypass) {
      outHeaders.set('cache-control', 'private, no-store');
      outHeaders.set('cdn-cache-control', 'no-store');
      outHeaders.set('pragma', 'no-cache');
      outHeaders.set('vary', rule.vary);
      outHeaders.set('x-dcdn-cache-policy', 'bypass-private');
    } else {
      outHeaders.set('cache-control', rule.cacheControl);
      outHeaders.set('vary', rule.vary);
      if (rule.routeClass === 'signed_slice') {
        outHeaders.set('x-dcdn-cache-policy', 'edge-immutable');
        if (isParquetSlice) {
          outHeaders.set('cdn-cache-control', IMMUTABLE_PARQUET_EDGE_CACHE_CONTROL);
        } else {
          outHeaders.delete('cdn-cache-control');
        }
      } else if (rule.routeClass === 'immutable_static') {
        outHeaders.set('cdn-cache-control', rule.cacheControl);
      } else {
        outHeaders.set('cdn-cache-control', 'no-store');
      }
    }

    return new Response(method === 'HEAD' ? null : upstreamResponse.body, {
      status: upstreamResponse.status,
      headers: outHeaders,
    });
  }

  const outHeaders = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'x-dcdn-route-class': rule.routeClass,
    'x-dcdn-origin-pool': rule.originPool,
    'x-dcdn-region-group': popRoute.regionGroup,
    'x-dcdn-pop': popRoute.popCode,
    'x-dcdn-origin-shield': popRoute.originShield,
    vary: rule.vary,
  });

  if (rule.routeClass === 'signed_slice') {
    outHeaders.set('x-dcdn-cache-key', canonicalCacheKey);
    outHeaders.set('x-dcdn-data-version', parsedSlice.dataVersion);
    if (hadRequestAuthOrCookie) {
      outHeaders.set('cache-control', 'private, no-store');
      outHeaders.set('cdn-cache-control', 'no-store');
      outHeaders.set('pragma', 'no-cache');
      outHeaders.set('x-dcdn-cache-policy', 'bypass-private');
    } else {
      outHeaders.set('cache-control', rule.cacheControl);
      outHeaders.set('x-dcdn-cache-policy', 'edge-immutable');
      if (isParquetSlice) {
        outHeaders.set('cdn-cache-control', IMMUTABLE_PARQUET_EDGE_CACHE_CONTROL);
      }
    }
  } else if (rule.routeClass === 'dynamic_api') {
    outHeaders.set('cache-control', 'private, no-store');
    outHeaders.set('cdn-cache-control', 'no-store');
    outHeaders.set('pragma', 'no-cache');
    outHeaders.set('x-dcdn-cache-policy', 'bypass-private');
  } else if (rule.routeClass === 'immutable_static') {
    outHeaders.set('cache-control', rule.cacheControl);
    outHeaders.set('cdn-cache-control', rule.cacheControl);
  } else {
    outHeaders.set('cache-control', rule.cacheControl);
    outHeaders.set('cdn-cache-control', 'no-store');
  }

  const forwardedHeaderObj = {};
  forwardedHeaders.forEach((v, k) => {
    forwardedHeaderObj[k] = v;
  });

  const payload = JSON.stringify({
    ok: true,
    routeClass: rule.routeClass,
    ruleId: rule.id,
    originPool: rule.originPool,
    regionGroup: popRoute.regionGroup,
    popCode: popRoute.popCode,
    originShield: popRoute.originShield,
    canonicalCacheKey,
    forwardedHeaders: forwardedHeaderObj,
  });

  return new Response(method === 'HEAD' ? null : payload, {
    status: 200,
    headers: outHeaders,
  });
}

export default {
  fetch: handleEdgeRequest,
};
