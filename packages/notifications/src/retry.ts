import type { NotificationRetryPolicy } from './types.ts';

export const DEFAULT_RETRY_MAX_ATTEMPTS = 1;
export const MAX_RETRY_ATTEMPTS = 5;
export const DEFAULT_RETRY_BASE_DELAY_MS = 250;
export const DEFAULT_RETRY_MAX_DELAY_MS = 5_000;
export const DEFAULT_RETRY_BACKOFF_FACTOR = 2;

export interface NormalizedRetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly backoffFactor: number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function defaultRetrySleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Notification retry aborted'),
    );
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err =
        signal?.reason instanceof Error ? signal.reason : new Error('Notification retry aborted');
      err.name = 'AbortError';
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function normalizeRetryPolicy(policy?: NotificationRetryPolicy): NormalizedRetryPolicy {
  const maxAttemptsRaw = policy?.maxAttempts;
  const maxAttempts =
    typeof maxAttemptsRaw === 'number' && Number.isFinite(maxAttemptsRaw)
      ? Math.min(MAX_RETRY_ATTEMPTS, Math.max(1, Math.floor(maxAttemptsRaw)))
      : DEFAULT_RETRY_MAX_ATTEMPTS;

  const baseRaw = policy?.baseDelayMs;
  const baseDelayMs =
    typeof baseRaw === 'number' && Number.isFinite(baseRaw)
      ? Math.min(30_000, Math.max(0, Math.floor(baseRaw)))
      : DEFAULT_RETRY_BASE_DELAY_MS;

  const maxRaw = policy?.maxDelayMs;
  const maxDelayMs =
    typeof maxRaw === 'number' && Number.isFinite(maxRaw)
      ? Math.min(60_000, Math.max(baseDelayMs, Math.floor(maxRaw)))
      : Math.max(baseDelayMs, DEFAULT_RETRY_MAX_DELAY_MS);

  const factorRaw = policy?.backoffFactor;
  const backoffFactor =
    typeof factorRaw === 'number' && Number.isFinite(factorRaw)
      ? Math.min(4, Math.max(1, factorRaw))
      : DEFAULT_RETRY_BACKOFF_FACTOR;

  return {
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    backoffFactor,
    sleep: policy?.sleep ?? defaultRetrySleep,
  };
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return err.name === 'AbortError';
}

export function isRetryableNetworkError(err: unknown): boolean {
  if (isAbortError(err)) {
    return false;
  }
  if (!(err instanceof Error)) {
    return false;
  }
  const msg = err.message.toLowerCase();
  if (msg.includes('redirect response') || msg.includes('ssrf guard')) {
    return false;
  }
  if (err.name === 'TimeoutError' || msg.includes('timed out') || msg.includes('timeout')) {
    return true;
  }
  const code = (err as NodeJS.ErrnoException).code;
  if (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'EAI_AGAIN' ||
    code === 'ENETUNREACH' ||
    code === 'EHOSTUNREACH'
  ) {
    return true;
  }
  return msg.includes('fetch failed') || msg.includes('socket hang up') || msg.includes('network');
}

export interface RetryAttemptOutcome<T> {
  readonly value: T;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
}

export async function executeWithRetry<T>(
  policy: NotificationRetryPolicy | undefined,
  signal: AbortSignal | undefined,
  attemptFn: (attempt: number) => Promise<RetryAttemptOutcome<T>>,
): Promise<{ readonly value: T; readonly attempts: number }> {
  const normalized = normalizeRetryPolicy(policy);
  let lastOutcome!: RetryAttemptOutcome<T>;
  let attempts = 0;

  for (let attempt = 1; attempt <= normalized.maxAttempts; attempt += 1) {
    attempts = attempt;
    lastOutcome = await attemptFn(attempt);
    if (!lastOutcome.retryable || attempt >= normalized.maxAttempts || signal?.aborted) {
      return { value: lastOutcome.value, attempts };
    }
    const expDelay = Math.round(
      normalized.baseDelayMs * Math.pow(normalized.backoffFactor, attempt - 1),
    );
    const desiredDelay =
      lastOutcome.retryAfterMs !== undefined
        ? Math.max(expDelay, lastOutcome.retryAfterMs)
        : expDelay;
    const clampedDelay = Math.min(normalized.maxDelayMs, Math.max(0, desiredDelay));
    try {
      await normalized.sleep(clampedDelay, signal);
    } catch {
      return { value: lastOutcome.value, attempts };
    }
  }

  return { value: lastOutcome.value, attempts };
}
