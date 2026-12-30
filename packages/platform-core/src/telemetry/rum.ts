export const RUM_ALLOWED_STAGES = [
  'ttfb',
  'fcp',
  'lcp',
  'js_ready',
  'authz',
  'manifest',
  'wasm_init',
  'wave1_ready',
  'first_usable',
  'cold_load',
] as const;

export type RumStage = (typeof RUM_ALLOWED_STAGES)[number];

export const RUM_MAX_BODY_BYTES = 4096;
export const RUM_MAX_DURATION_MS = 300_000;
export const RUM_MAX_METRICS_PER_BEACON = 16;
export const RUM_RATE_LIMIT_WINDOW_MS = 60_000;
export const RUM_RATE_LIMIT_MAX_PER_IP = 60;
export const RUM_RATE_LIMIT_MAX_BUCKETS = 4096;

const RUM_ALLOWED_STAGE_SET: ReadonlySet<string> = new Set(RUM_ALLOWED_STAGES);

/**
 * Built-in platform-only shell routes that are always domain-agnostic.
 * Downstream domains may supply additional routes via `allowedRoutes`.
 */
export const RUM_PLATFORM_ROUTES: ReadonlySet<string> = new Set([
  '/',
  '/permissions',
  '/docs',
  '/status',
  '/login',
  '/device',
]);

// Alphabetic kebab-case top-level SPA route segment (1..4 words, <= 32 chars after '/').
// Rejects phone numbers, hex UUIDs, numeric IDs, and digit-bearing entity slugs.
const SAFE_ALPHA_ROUTE_RE = /^\/[a-z]+(?:-[a-z]+){0,3}$/;
const MAX_NORMALIZED_ROUTE_LENGTH = 33;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_RAW_ROUTE_LENGTH = 512;

const BATCH_ALLOWED_KEYS: ReadonlySet<string> = new Set(['route', 'coldLoad', 'metrics']);
const SINGLE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'route',
  'coldLoad',
  'stage',
  'durationMs',
]);
const METRIC_ENTRY_ALLOWED_KEYS: ReadonlySet<string> = new Set(['stage', 'durationMs']);

export interface RumMetricEntry {
  readonly stage: RumStage;
  readonly durationMs: number;
}

export interface NormalizedRumPayload {
  readonly route: string;
  readonly coldLoad: boolean;
  readonly metrics: readonly RumMetricEntry[];
}

export interface RumNormalizeRouteOptions {
  /**
   * Optional explicit domain route allowlist (e.g. `['/overview', '/projects']`).
   * When provided, only `RUM_PLATFORM_ROUTES` plus normalized entries from this list
   * are emitted; all other routes collapse to `'/other'` for strictly bounded cardinality.
   */
  readonly allowedRoutes?: readonly string[] | ReadonlySet<string>;
}

export type RumPayloadValidationResult =
  | {
      readonly ok: true;
      readonly payload: NormalizedRumPayload;
    }
  | {
      readonly ok: false;
      readonly statusCode: 400 | 413;
      readonly reason: string;
    };

export interface RumTelemetryEvent extends NormalizedRumPayload {
  readonly domainId: string;
  readonly receivedAt: string;
}

export type OnRumTelemetryHook = (event: RumTelemetryEvent) => void | Promise<void>;

export interface RumRateLimiterOptions {
  readonly windowMs?: number;
  readonly maxRequests?: number;
  readonly maxBuckets?: number;
}

export type RumRateLimitDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSec: number };

export interface RumRateLimiter {
  consume(ipKey: string, nowMs: number): RumRateLimitDecision;
  size(): number;
  clear(): void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function roundDurationMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function extractTopLevelCandidate(rawRoute: string): string | null {
  const trimmed = rawRoute.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('\\')) {
    return null;
  }
  const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? '';
  if (!pathOnly.startsWith('/') || pathOnly.startsWith('//')) {
    return null;
  }
  if (pathOnly === '/') {
    return '/';
  }
  const firstSegment = pathOnly.slice(1).split('/', 1)[0] ?? '';
  if (!firstSegment) {
    return '/';
  }
  return `/${firstSegment}`;
}

function buildAllowedRouteSet(
  allowedRoutes?: readonly string[] | ReadonlySet<string>,
): ReadonlySet<string> | null {
  if (!allowedRoutes) {
    return null;
  }
  const normalized = new Set<string>(RUM_PLATFORM_ROUTES);
  for (const raw of allowedRoutes) {
    if (typeof raw !== 'string') {
      continue;
    }
    const candidate = extractTopLevelCandidate(raw);
    if (
      candidate &&
      candidate.length <= MAX_NORMALIZED_ROUTE_LENGTH &&
      (candidate === '/' || /^\/[a-z0-9-]{1,32}$/.test(candidate))
    ) {
      normalized.add(candidate);
    }
  }
  return normalized;
}

function validateMetricEntry(stage: unknown, durationMs: unknown): RumMetricEntry | null {
  if (typeof stage !== 'string' || !RUM_ALLOWED_STAGE_SET.has(stage)) {
    return null;
  }
  if (
    typeof durationMs !== 'number' ||
    !Number.isFinite(durationMs) ||
    durationMs < 0 ||
    durationMs > RUM_MAX_DURATION_MS
  ) {
    return null;
  }
  return {
    stage: stage as RumStage,
    durationMs: roundDurationMs(durationMs),
  };
}

/**
 * Strictly normalizes a raw client route string to a bounded, low-cardinality
 * top-level route segment. Strips ALL query strings, hashes, and dynamic entity
 * IDs so zero PII or high-cardinality identifiers can leak into telemetry.
 */
export function normalizeRumRoute(
  rawRoute: unknown,
  options?: RumNormalizeRouteOptions,
): string {
  if (typeof rawRoute !== 'string') {
    return '/other';
  }
  const candidate = extractTopLevelCandidate(rawRoute);
  if (!candidate) {
    return '/other';
  }
  if (RUM_PLATFORM_ROUTES.has(candidate)) {
    return candidate;
  }
  const explicitSet = buildAllowedRouteSet(options?.allowedRoutes);
  if (explicitSet) {
    return explicitSet.has(candidate) ? candidate : '/other';
  }
  if (
    candidate.length <= MAX_NORMALIZED_ROUTE_LENGTH &&
    SAFE_ALPHA_ROUTE_RE.test(candidate)
  ) {
    return candidate;
  }
  return '/other';
}

/**
 * Strictly parses and validates a raw Web RUM JSON beacon body.
 * Enforces max UTF-8 byte length (<= 4096), allowlisted keys only, valid stages,
 * bounded finite numeric durations (0..300000), and max 16 metrics per beacon.
 */
export function parseAndValidateRumPayload(
  rawBody: string,
  options?: RumNormalizeRouteOptions,
): RumPayloadValidationResult {
  if (typeof rawBody !== 'string') {
    return { ok: false, statusCode: 400, reason: 'RUM payload must be a string' };
  }
  if (Buffer.byteLength(rawBody, 'utf8') > RUM_MAX_BODY_BYTES) {
    return {
      ok: false,
      statusCode: 413,
      reason: `RUM payload exceeds ${RUM_MAX_BODY_BYTES} bytes limit`,
    };
  }
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return { ok: false, statusCode: 400, reason: 'RUM payload must not be empty' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, statusCode: 400, reason: 'RUM payload must be valid JSON' };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, statusCode: 400, reason: 'RUM payload must be a JSON object' };
  }

  const hasMetrics = hasOwn(parsed, 'metrics');
  const hasStage = hasOwn(parsed, 'stage');
  const hasDuration = hasOwn(parsed, 'durationMs');

  if (hasMetrics && (hasStage || hasDuration)) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'RUM payload cannot combine batch "metrics" with single "stage"/"durationMs"',
    };
  }
  if (!hasMetrics && !(hasStage && hasDuration)) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'RUM payload must include either "metrics" or both "stage" and "durationMs"',
    };
  }

  const allowedKeys = hasMetrics ? BATCH_ALLOWED_KEYS : SINGLE_ALLOWED_KEYS;
  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) {
      return {
        ok: false,
        statusCode: 400,
        reason: `Unknown field "${key}" in RUM payload`,
      };
    }
  }

  let route = '/';
  if (hasOwn(parsed, 'route')) {
    if (typeof parsed.route !== 'string' || parsed.route.length > MAX_RAW_ROUTE_LENGTH) {
      return { ok: false, statusCode: 400, reason: 'RUM "route" must be a bounded string' };
    }
    route = normalizeRumRoute(parsed.route, options);
  }

  let coldLoad = true;
  if (hasOwn(parsed, 'coldLoad')) {
    if (typeof parsed.coldLoad !== 'boolean') {
      return { ok: false, statusCode: 400, reason: 'RUM "coldLoad" must be a boolean' };
    }
    coldLoad = parsed.coldLoad;
  }

  const metrics: RumMetricEntry[] = [];
  if (hasMetrics) {
    const rawMetrics = parsed.metrics;
    if (
      !Array.isArray(rawMetrics) ||
      rawMetrics.length === 0 ||
      rawMetrics.length > RUM_MAX_METRICS_PER_BEACON
    ) {
      return {
        ok: false,
        statusCode: 400,
        reason: `RUM "metrics" must be an array of 1 to ${RUM_MAX_METRICS_PER_BEACON} entries`,
      };
    }
    for (const item of rawMetrics) {
      if (!isPlainRecord(item)) {
        return { ok: false, statusCode: 400, reason: 'Each RUM metric entry must be an object' };
      }
      const itemKeys = Object.keys(item);
      if (itemKeys.length !== 2 || !hasOwn(item, 'stage') || !hasOwn(item, 'durationMs')) {
        return {
          ok: false,
          statusCode: 400,
          reason: 'Each RUM metric entry must contain only "stage" and "durationMs"',
        };
      }
      for (const key of itemKeys) {
        if (!METRIC_ENTRY_ALLOWED_KEYS.has(key)) {
          return {
            ok: false,
            statusCode: 400,
            reason: `Unknown field "${key}" in RUM metric entry`,
          };
        }
      }
      const validated = validateMetricEntry(item.stage, item.durationMs);
      if (!validated) {
        return {
          ok: false,
          statusCode: 400,
          reason: 'Invalid RUM metric stage or out-of-range durationMs',
        };
      }
      metrics.push(validated);
    }
  } else {
    const validated = validateMetricEntry(parsed.stage, parsed.durationMs);
    if (!validated) {
      return {
        ok: false,
        statusCode: 400,
        reason: 'Invalid RUM metric stage or out-of-range durationMs',
      };
    }
    metrics.push(validated);
  }

  return {
    ok: true,
    payload: {
      route,
      coldLoad,
      metrics,
    },
  };
}

/**
 * Lightweight bounded per-IP sliding-window rate limiter for public RUM beacon ingestion.
 * Maintains buckets in LRU order so cap eviction is strictly O(1) under IP-spray attacks.
 */
export function createRumRateLimiter(options: RumRateLimiterOptions = {}): RumRateLimiter {
  const windowMs =
    typeof options.windowMs === 'number' && Number.isFinite(options.windowMs) && options.windowMs > 0
      ? Math.floor(options.windowMs)
      : RUM_RATE_LIMIT_WINDOW_MS;
  const maxRequests =
    typeof options.maxRequests === 'number' &&
    Number.isFinite(options.maxRequests) &&
    options.maxRequests > 0
      ? Math.floor(options.maxRequests)
      : RUM_RATE_LIMIT_MAX_PER_IP;
  const maxBuckets =
    typeof options.maxBuckets === 'number' &&
    Number.isFinite(options.maxBuckets) &&
    options.maxBuckets > 0
      ? Math.floor(options.maxBuckets)
      : RUM_RATE_LIMIT_MAX_BUCKETS;

  const buckets = new Map<string, number[]>();

  return {
    consume(ipKey: string, nowMs: number): RumRateLimitDecision {
      const key = ipKey.trim() || 'unknown';
      const cutoff = nowMs - windowMs;
      const existing = buckets.get(key);
      const recent = existing ? existing.filter((ts) => ts > cutoff) : [];

      if (recent.length >= maxRequests) {
        const oldestTs = recent[0] ?? nowMs;
        const retryAfterSec = Math.max(1, Math.ceil((oldestTs + windowMs - nowMs) / 1000));
        buckets.delete(key);
        buckets.set(key, recent);
        return { allowed: false, retryAfterSec };
      }

      if (!buckets.has(key) && buckets.size >= maxBuckets) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) {
          buckets.delete(oldestKey);
        }
      }

      recent.push(nowMs);
      buckets.delete(key);
      buckets.set(key, recent);
      return { allowed: true };
    },
    size(): number {
      return buckets.size;
    },
    clear(): void {
      buckets.clear();
    },
  };
}
