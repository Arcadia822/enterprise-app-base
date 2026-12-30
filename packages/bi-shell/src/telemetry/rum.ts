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

export interface RumMetricEntry {
  readonly stage: RumStage;
  readonly durationMs: number;
}

export interface WebRumBeaconPayload {
  readonly route: string;
  readonly coldLoad: boolean;
  readonly metrics: readonly RumMetricEntry[];
}

export interface InitWebRumOptions {
  readonly endpoint?: string;
  readonly getRoute?: () => string;
  /** Optional explicit domain route allowlist for closed-cardinality route normalization. */
  readonly allowedRoutes?: readonly string[];
}

const DEFAULT_RUM_ENDPOINT = '/api/telemetry/rum';
const MAX_RUM_BODY_BYTES = 4096;
const MAX_RUM_DURATION_MS = 300_000;
const MAX_METRICS_PER_BEACON = 16;

const ALLOWED_STAGE_SET: ReadonlySet<string> = new Set(RUM_ALLOWED_STAGES);

const PLATFORM_RUM_ROUTES: ReadonlySet<string> = new Set([
  '/',
  '/permissions',
  '/docs',
  '/status',
  '/login',
  '/device',
]);

// Alphabetic kebab-case top-level SPA route segment (1..4 words, <= 32 chars after '/').
const SAFE_ALPHA_ROUTE_RE = /^\/[a-z]+(?:-[a-z]+){0,3}$/;
const MAX_NORMALIZED_ROUTE_LENGTH = 33;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

let initialized = false;
let currentEndpoint = DEFAULT_RUM_ENDPOINT;
let currentGetRoute: (() => string) | undefined;
let currentAllowedRoutes: ReadonlySet<string> | undefined;
let coldLoad = true;
const recordedStages = new Set<RumStage>();
const sentStages = new Set<RumStage>();
const pendingMetrics: RumMetricEntry[] = [];
let pendingLcpMs: number | null = null;
let paintObserverRef: PerformanceObserver | null = null;
let lcpObserverRef: PerformanceObserver | null = null;
let visibilityHandlerRef: (() => void) | null = null;
let pagehideHandlerRef: (() => void) | null = null;

function roundDurationMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function measureUtf8Bytes(text: string): number {
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length * 2;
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
): ReadonlySet<string> | undefined {
  if (!allowedRoutes) {
    return undefined;
  }
  const normalized = new Set<string>(PLATFORM_RUM_ROUTES);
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

/**
 * Normalizes a client-side route string to a bounded, low-cardinality top-level
 * path segment with zero query strings, hashes, or dynamic entity identifiers.
 */
export function normalizeClientRumRoute(
  rawRoute: unknown,
  allowedRoutes?: readonly string[] | ReadonlySet<string>,
): string {
  if (typeof rawRoute !== 'string') {
    return '/other';
  }
  const candidate = extractTopLevelCandidate(rawRoute);
  if (!candidate) {
    return '/other';
  }
  if (PLATFORM_RUM_ROUTES.has(candidate)) {
    return candidate;
  }
  const explicitSet = buildAllowedRouteSet(allowedRoutes);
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

function disconnectObserver(observer: PerformanceObserver | null): void {
  if (!observer) {
    return;
  }
  try {
    observer.disconnect();
  } catch {
    // Ignore disconnect errors in partial browser/test environments.
  }
}

function captureNavigationTtfb(): void {
  try {
    const entries = performance.getEntriesByType?.('navigation');
    const nav = Array.isArray(entries)
      ? (entries[0] as PerformanceNavigationTiming | undefined)
      : undefined;
    if (!nav || typeof nav.responseStart !== 'number' || !Number.isFinite(nav.responseStart)) {
      return;
    }
    const originStart =
      typeof nav.startTime === 'number' && Number.isFinite(nav.startTime) ? nav.startTime : 0;
    const ttfbMs = nav.responseStart - originStart;
    if (ttfbMs >= 0 && ttfbMs <= MAX_RUM_DURATION_MS) {
      recordRumStage('ttfb', ttfbMs);
    }
  } catch {
    // Ignore unsupported Navigation Timing APIs.
  }
}

function observePaintAndLcp(): void {
  if (typeof PerformanceObserver !== 'function') {
    return;
  }

  try {
    const paintObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name === 'first-contentful-paint') {
          recordRumStage('fcp', entry.startTime);
          disconnectObserver(paintObserver);
          if (paintObserverRef === paintObserver) {
            paintObserverRef = null;
          }
          break;
        }
      }
    });
    paintObserver.observe({ type: 'paint', buffered: true });
    paintObserverRef = paintObserver;
  } catch {
    // Ignore unsupported 'paint' PerformanceObserver.
  }

  try {
    const lcpObserver = new PerformanceObserver((list) => {
      const entries = list.getEntries();
      const latest = entries[entries.length - 1];
      if (
        latest &&
        typeof latest.startTime === 'number' &&
        Number.isFinite(latest.startTime) &&
        latest.startTime >= 0 &&
        latest.startTime <= MAX_RUM_DURATION_MS &&
        !recordedStages.has('lcp') &&
        !sentStages.has('lcp')
      ) {
        pendingLcpMs = roundDurationMs(latest.startTime);
      }
    });
    lcpObserver.observe({ type: 'largest-contentful-paint', buffered: true });
    lcpObserverRef = lcpObserver;
  } catch {
    // Ignore unsupported 'largest-contentful-paint' PerformanceObserver.
  }
}

/**
 * Initializes the domain-agnostic, zero-PII Web RUM telemetry collector.
 * Safe no-op in SSR/non-browser environments and idempotent across repeated calls.
 */
export function initWebRum(options?: InitWebRumOptions): void {
  if (typeof window === 'undefined' || typeof performance === 'undefined') {
    return;
  }
  if (initialized) {
    return;
  }
  initialized = true;
  coldLoad = true;
  currentEndpoint =
    typeof options?.endpoint === 'string' && options.endpoint.trim().length > 0
      ? options.endpoint.trim()
      : DEFAULT_RUM_ENDPOINT;
  currentGetRoute = options?.getRoute;
  currentAllowedRoutes = buildAllowedRouteSet(options?.allowedRoutes);

  captureNavigationTtfb();
  observePaintAndLcp();

  if (typeof performance.now === 'function') {
    recordRumStage('js_ready', performance.now());
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushWebRum();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    visibilityHandlerRef = onVisibilityChange;
  }

  if (typeof window.addEventListener === 'function') {
    const onPageHide = () => {
      flushWebRum();
    };
    window.addEventListener('pagehide', onPageHide);
    pagehideHandlerRef = onPageHide;
  }
}

/**
 * Records a bounded, finite non-negative cold-load stage duration.
 * Deduplicates strictly once per stage per cold load and auto-flushes on `first_usable`.
 */
export function recordRumStage(stage: RumStage, durationMs: number): boolean {
  if (!ALLOWED_STAGE_SET.has(stage)) {
    return false;
  }
  if (
    typeof durationMs !== 'number' ||
    !Number.isFinite(durationMs) ||
    durationMs < 0 ||
    durationMs > MAX_RUM_DURATION_MS
  ) {
    return false;
  }
  if (recordedStages.has(stage)) {
    return false;
  }
  recordedStages.add(stage);
  if (stage === 'lcp') {
    pendingLcpMs = null;
    disconnectObserver(lcpObserverRef);
    lcpObserverRef = null;
  }
  pendingMetrics.push({
    stage,
    durationMs: roundDurationMs(durationMs),
  });

  if (stage === 'first_usable') {
    flushWebRum();
  }
  return true;
}

/**
 * Measures elapsed duration since `startTimeMs` (defaulting to document navigation start `0`)
 * via `performance.now()` and records it for the given RUM stage.
 */
export function measureRumStage(stage: RumStage, startTimeMs?: number): boolean {
  if (typeof performance === 'undefined' || typeof performance.now !== 'function') {
    return false;
  }
  const base = startTimeMs ?? 0;
  if (typeof base !== 'number' || !Number.isFinite(base) || base < 0) {
    return false;
  }
  return recordRumStage(stage, performance.now() - base);
}

/**
 * Flushes all newly recorded Web RUM stage metrics in a single compact, zero-PII
 * JSON beacon (<= 4096 bytes) via `navigator.sendBeacon` with `fetch(..., { keepalive: true, credentials: 'omit' })` fallback.
 */
export function flushWebRum(route?: string): boolean {
  if (typeof window === 'undefined') {
    return false;
  }

  if (pendingLcpMs !== null && !recordedStages.has('lcp') && !sentStages.has('lcp')) {
    recordedStages.add('lcp');
    pendingMetrics.push({
      stage: 'lcp',
      durationMs: pendingLcpMs,
    });
    pendingLcpMs = null;
    disconnectObserver(lcpObserverRef);
    lcpObserverRef = null;
  }

  if (pendingMetrics.length === 0) {
    return false;
  }

  let resolvedRawRoute: unknown = route;
  if (resolvedRawRoute === undefined && typeof currentGetRoute === 'function') {
    try {
      resolvedRawRoute = currentGetRoute();
    } catch {
      resolvedRawRoute = undefined;
    }
  }
  if (resolvedRawRoute === undefined) {
    resolvedRawRoute = window.location?.pathname ?? '/';
  }
  const normalizedRoute = normalizeClientRumRoute(resolvedRawRoute, currentAllowedRoutes);

  const batch = pendingMetrics.splice(0, MAX_METRICS_PER_BEACON);
  for (const entry of batch) {
    sentStages.add(entry.stage);
  }

  let metricsToSend: readonly RumMetricEntry[] = batch;
  let payload: WebRumBeaconPayload = {
    route: normalizedRoute,
    coldLoad,
    metrics: metricsToSend,
  };
  let json = JSON.stringify(payload);

  while (measureUtf8Bytes(json) > MAX_RUM_BODY_BYTES && metricsToSend.length > 1) {
    metricsToSend = metricsToSend.slice(0, -1);
    payload = {
      route: normalizedRoute,
      coldLoad,
      metrics: metricsToSend,
    };
    json = JSON.stringify(payload);
  }

  if (measureUtf8Bytes(json) > MAX_RUM_BODY_BYTES) {
    return false;
  }

  let dispatched = false;
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.sendBeacon === 'function' &&
    typeof Blob === 'function'
  ) {
    try {
      const blob = new Blob([json], { type: 'application/json' });
      dispatched = navigator.sendBeacon(currentEndpoint, blob);
    } catch {
      dispatched = false;
    }
  }

  if (!dispatched && typeof globalThis.fetch === 'function') {
    try {
      dispatched = true;
      void Promise.resolve(
        globalThis.fetch(currentEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: json,
          keepalive: true,
          credentials: 'omit',
        }),
      ).catch(() => undefined);
    } catch {
      dispatched = false;
    }
  }

  return dispatched;
}

/**
 * Resets module-level Web RUM collector state and disconnects observers/listeners.
 * Intended for deterministic unit testing.
 */
export function resetWebRumForTests(): void {
  disconnectObserver(paintObserverRef);
  disconnectObserver(lcpObserverRef);
  paintObserverRef = null;
  lcpObserverRef = null;

  if (
    visibilityHandlerRef &&
    typeof document !== 'undefined' &&
    typeof document.removeEventListener === 'function'
  ) {
    document.removeEventListener('visibilitychange', visibilityHandlerRef);
  }
  visibilityHandlerRef = null;

  if (
    pagehideHandlerRef &&
    typeof window !== 'undefined' &&
    typeof window.removeEventListener === 'function'
  ) {
    window.removeEventListener('pagehide', pagehideHandlerRef);
  }
  pagehideHandlerRef = null;

  initialized = false;
  currentEndpoint = DEFAULT_RUM_ENDPOINT;
  currentGetRoute = undefined;
  currentAllowedRoutes = undefined;
  coldLoad = true;
  recordedStages.clear();
  sentStages.clear();
  pendingMetrics.length = 0;
  pendingLcpMs = null;
}
