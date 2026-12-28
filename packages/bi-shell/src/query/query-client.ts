import { QueryClient, notifyManager, type DefaultOptions } from '@tanstack/react-query';

/**
 * Default cache timings for control-plane / OLTP / metadata JSON endpoints.
 * Analytical read-plane slices remain owned by DuckDB-WASM in `@local-bi/analytics-core`.
 */
export const DEFAULT_QUERY_STALE_TIME_MS = 30_000;
export const DEFAULT_QUERY_GC_TIME_MS = 5 * 60_000;
export const DEFAULT_QUERY_MAX_RETRIES = 2;
export const DEFAULT_QUERY_RETRY_DELAY_BASE_MS = 1_000;
export const DEFAULT_QUERY_RETRY_DELAY_MAX_MS = 10_000;

/**
 * Core HTTP status codes explicitly guaranteed to never trigger retries.
 * In addition, `isNonRetryableHttpStatus` suppresses retries for all deterministic
 * `4xx` responses except `408` (Request Timeout) and `429` (Too Many Requests),
 * preventing silent-refresh amplification loops and hammering denied/invalid routes.
 */
export const NON_RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  400, 401, 403, 404, 422,
]);

const RETRYABLE_CLIENT_STATUSES: ReadonlySet<number> = new Set([408, 429]);

export function isNonRetryableHttpStatus(status: number): boolean {
  if (NON_RETRYABLE_HTTP_STATUSES.has(status)) {
    return true;
  }
  return status >= 400 && status < 500 && !RETRYABLE_CLIENT_STATUSES.has(status);
}

export interface QueryHttpErrorInit {
  readonly status: number;
  readonly statusText?: string;
  readonly url?: string;
  readonly code?: string;
  readonly message?: string;
  readonly body?: unknown;
}

/**
 * Structured HTTP error thrown by control-plane JSON query/mutation helpers so
 * `QueryClient` retry logic can inspect status codes deterministically.
 */
export class QueryHttpError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly url?: string;
  readonly code?: string;
  readonly body?: unknown;

  constructor(init: QueryHttpErrorInit) {
    const resolvedMessage =
      typeof init.message === 'string' && init.message.trim().length > 0
        ? init.message
        : `HTTP ${init.status}${init.statusText ? ` ${init.statusText}` : ''}`;
    super(resolvedMessage);
    this.name = 'QueryHttpError';
    this.status = init.status;
    this.statusText = init.statusText ?? '';
    this.url = init.url;
    this.code = init.code;
    this.body = init.body;
  }
}

const HTTP_STATUS_MESSAGE_RE = /\bHTTP(?:\/\d(?:\.\d)?)?\s+([1-5]\d{2})\b/i;

function isValidHttpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;
}

/**
 * Returns true if `error` (or its causal chain) represents an AbortError / cancelled request.
 */
export function isAbortError(error: unknown, depth = 0): boolean {
  if (!error || depth > 4) {
    return false;
  }
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    return error.name === 'AbortError';
  }
  if (typeof error === 'object') {
    const record = error as { name?: unknown; code?: unknown; cause?: unknown };
    if (record.name === 'AbortError' || record.code === 'ABORT_ERR') {
      return true;
    }
    if (record.cause !== undefined && record.cause !== error) {
      return isAbortError(record.cause, depth + 1);
    }
  }
  return false;
}

/**
 * Normalizes any `AbortSignal.reason` (including plain strings or non-AbortError objects)
 * into a canonical `AbortError` so retry predicates never treat aborted requests as transient errors.
 */
export function normalizeAbortError(
  reason: unknown,
  fallbackMessage = 'Request aborted',
): Error {
  if (isAbortError(reason) && reason instanceof Error) {
    return reason;
  }
  const message =
    typeof reason === 'string' && reason.trim().length > 0
      ? reason
      : reason instanceof Error && reason.message.trim().length > 0
        ? reason.message
        : fallbackMessage;
  const err = new Error(message, reason !== undefined ? { cause: reason } : undefined);
  err.name = 'AbortError';
  return err;
}

/**
 * Extracts an HTTP status code from `QueryHttpError`, Response-like errors,
 * errors with `status` / `statusCode`, or canonical `HTTP <status>` error messages.
 */
export function extractHttpStatus(error: unknown, depth = 0): number | null {
  if (!error || depth > 2) {
    return null;
  }
  if (error instanceof QueryHttpError) {
    return isValidHttpStatus(error.status) ? error.status : null;
  }
  if (typeof error === 'object') {
    const record = error as {
      status?: unknown;
      statusCode?: unknown;
      response?: { status?: unknown };
      cause?: unknown;
      message?: unknown;
    };
    if (isValidHttpStatus(record.status)) {
      return record.status;
    }
    if (isValidHttpStatus(record.statusCode)) {
      return record.statusCode;
    }
    if (record.response && typeof record.response === 'object') {
      if (isValidHttpStatus(record.response.status)) {
        return record.response.status;
      }
    }
    if (record.cause !== undefined && record.cause !== error) {
      const fromCause = extractHttpStatus(record.cause, depth + 1);
      if (fromCause !== null) {
        return fromCause;
      }
    }
    if (typeof record.message === 'string') {
      const match = HTTP_STATUS_MESSAGE_RE.exec(record.message);
      if (match && match[1]) {
        const parsed = Number.parseInt(match[1], 10);
        if (isValidHttpStatus(parsed)) {
          return parsed;
        }
      }
    }
  }
  return null;
}

/**
 * Shared retry predicate for shell control-plane queries.
 * Immediately suppresses retries on `AbortError` and deterministic `4xx` statuses
 * (including `400`, `401`, `403`, `404`, `422`), while allowing bounded retries on
 * transient network, `408`/`429`, or `5xx` errors.
 */
export function shouldRetryPlatformQuery(
  failureCount: number,
  error: unknown,
  maxRetries: number = DEFAULT_QUERY_MAX_RETRIES,
): boolean {
  if (maxRetries <= 0 || failureCount >= maxRetries) {
    return false;
  }
  if (isAbortError(error)) {
    return false;
  }
  const status = extractHttpStatus(error);
  if (status !== null && isNonRetryableHttpStatus(status)) {
    return false;
  }
  return true;
}

export interface ShellQueryClientOptions {
  readonly staleTime?: number;
  readonly gcTime?: number;
  readonly maxRetries?: number;
  readonly retryDelay?: number | ((attemptIndex: number, error: Error) => number);
  readonly refetchOnWindowFocus?: boolean;
  readonly refetchOnReconnect?: boolean;
  readonly mutationRetry?: DefaultOptions['mutations'] extends { retry?: infer R } ? R : false;
  /**
   * Configure TanStack Query's notification scheduler to use `queueMicrotask` (default `true`),
   * matching React 19 automatic batching and avoiding macrotask timer lag inside React `act()`.
   * Set to `false` when a host application manages `notifyManager.setScheduler(...)` itself.
   */
  readonly useMicrotaskScheduler?: boolean;
}

export function defaultPlatformRetryDelay(attemptIndex: number): number {
  return Math.min(
    DEFAULT_QUERY_RETRY_DELAY_BASE_MS * 2 ** attemptIndex,
    DEFAULT_QUERY_RETRY_DELAY_MAX_MS,
  );
}

let microtaskNotifySchedulerConfigured = false;

function ensureMicrotaskNotifyScheduler(): void {
  if (!microtaskNotifySchedulerConfigured && typeof queueMicrotask === 'function') {
    microtaskNotifySchedulerConfigured = true;
    notifyManager.setScheduler((cb) => {
      queueMicrotask(cb);
    });
  }
}

/**
 * Factory creating a `QueryClient` tuned for control-plane / OLTP / metadata JSON endpoints:
 * - Never retries `AbortError` or deterministic `4xx` (`400`/`401`/`403`/`404`/`422`/etc.)
 * - Disables mutation auto-retries by default to prevent duplicate side effects
 * - Disables aggressive window-focus refetching so heartbeat/policy-revision owns freshness
 */
export function createShellQueryClient(options: ShellQueryClientOptions = {}): QueryClient {
  if (options.useMicrotaskScheduler !== false) {
    ensureMicrotaskNotifyScheduler();
  }
  const maxRetries = options.maxRetries ?? DEFAULT_QUERY_MAX_RETRIES;
  const retryDelay = options.retryDelay ?? defaultPlatformRetryDelay;

  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: options.staleTime ?? DEFAULT_QUERY_STALE_TIME_MS,
        gcTime: options.gcTime ?? DEFAULT_QUERY_GC_TIME_MS,
        refetchOnWindowFocus: options.refetchOnWindowFocus ?? false,
        refetchOnReconnect: options.refetchOnReconnect ?? true,
        retry: (failureCount, error) => shouldRetryPlatformQuery(failureCount, error, maxRetries),
        retryDelay,
      },
      mutations: {
        retry: options.mutationRetry ?? false,
      },
    },
  });
}
