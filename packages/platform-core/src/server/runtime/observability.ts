import {
  createLogger,
  isSensitiveKey,
  REDACTED_VALUE,
  redactString,
  resolveLogLevel,
} from '@local-bi/logs';
import type {
  CreateObservabilityRuntimeContext,
  ObservabilityHealthSnapshot,
  ObservabilityMetricPoint,
  ObservabilityRuntime,
  SanitizedErrorTelemetry,
} from './types.ts';

const DEFAULT_MAX_BUFFERED_METRICS = 512;
const MAX_METRIC_TAG_STRING_LEN = 256;

function sanitizeMetricTags(
  tags: Readonly<Record<string, string | number | boolean>> | undefined,
): Readonly<Record<string, string | number | boolean>> {
  if (!tags) {
    return Object.freeze({});
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [rawKey, rawVal] of Object.entries(tags)) {
    const key = rawKey.trim();
    if (!key) {
      continue;
    }
    if (isSensitiveKey(key)) {
      out[key] = REDACTED_VALUE;
      continue;
    }
    if (typeof rawVal === 'boolean') {
      out[key] = rawVal;
    } else if (typeof rawVal === 'number') {
      if (Number.isFinite(rawVal)) {
        out[key] = rawVal;
      }
    } else if (typeof rawVal === 'string') {
      const redacted = redactString(rawVal);
      out[key] =
        redacted.length > MAX_METRIC_TAG_STRING_LEN
          ? `${redacted.slice(0, MAX_METRIC_TAG_STRING_LEN)}...`
          : redacted;
    }
  }
  return Object.freeze(out);
}

function sanitizeErrorTelemetry(error: unknown): SanitizedErrorTelemetry {
  if (error instanceof Error) {
    const rawCode = (error as { readonly code?: unknown }).code;
    const code =
      typeof rawCode === 'string' && rawCode.trim().length > 0
        ? redactString(rawCode.trim())
        : undefined;
    return {
      name: error.name || 'Error',
      message: redactString(error.message || 'Unknown error'),
      ...(code !== undefined ? { code } : {}),
    };
  }
  if (typeof error === 'string') {
    return {
      name: 'Error',
      message: redactString(error),
    };
  }
  return {
    name: 'UnknownError',
    message: redactString(String(error)),
  };
}

/**
 * L0 Observability runtime module: structured logging via `@local-bi/logs`,
 * monotonic clock & startup timestamp, bounded redacted metrics buffer,
 * and sanitized error/health telemetry helpers.
 */
export function createObservabilityRuntime(
  ctx: CreateObservabilityRuntimeContext,
): ObservabilityRuntime {
  const logger =
    ctx.logger ??
    createLogger({
      service: ctx.serviceName ?? 'platform-core',
      domainId: ctx.domainId,
      level: resolveLogLevel(ctx.logLevel ?? process.env.LOG_LEVEL),
    });
  const nowMs = ctx.nowMs ?? (() => Date.now());
  const serverStartedAtMs = nowMs();
  const rawMaxBuffered = ctx.maxBufferedMetrics;
  const maxBufferedMetrics =
    typeof rawMaxBuffered === 'number' && Number.isFinite(rawMaxBuffered)
      ? Math.max(1, Math.trunc(rawMaxBuffered))
      : DEFAULT_MAX_BUFFERED_METRICS;

  // Strictly closure-private metrics buffer — never exposed by mutable reference.
  const metricsBuffer: ObservabilityMetricPoint[] = [];

  function emitMetric(
    name: string,
    value: number,
    tags?: Readonly<Record<string, string | number | boolean>>,
  ): void {
    const normalizedName = name.trim();
    if (!normalizedName || !Number.isFinite(value)) {
      return;
    }
    const point: ObservabilityMetricPoint = Object.freeze({
      name: normalizedName,
      value,
      timestampMs: nowMs(),
      tags: sanitizeMetricTags(tags),
    });
    if (metricsBuffer.length >= maxBufferedMetrics) {
      metricsBuffer.shift();
    }
    metricsBuffer.push(point);
    if (ctx.onMetric) {
      try {
        ctx.onMetric(point);
      } catch (err) {
        logger.warn('observability_metric_sink_failed', {
          metricName: normalizedName,
          error: err,
        });
      }
    }
  }

  function getMetricsSnapshot(): readonly ObservabilityMetricPoint[] {
    return metricsBuffer.map((point) => ({
      name: point.name,
      value: point.value,
      timestampMs: point.timestampMs,
      tags: { ...point.tags },
    }));
  }

  function clearMetrics(): void {
    metricsBuffer.length = 0;
  }

  function logError(
    event: string,
    error: unknown,
    fields?: Readonly<Record<string, unknown>>,
  ): SanitizedErrorTelemetry {
    const summary = sanitizeErrorTelemetry(error);
    logger.error(event, {
      ...fields,
      errorName: summary.name,
      ...(summary.code !== undefined ? { errorCode: summary.code } : {}),
      error,
    });
    return summary;
  }

  function getHealthSnapshot(options?: {
    readonly status?: 'ok' | 'degraded';
    readonly checks?: Readonly<Record<string, 'ok' | 'degraded' | 'unavailable'>>;
  }): ObservabilityHealthSnapshot {
    const currentMs = nowMs();
    const checks = options?.checks ? { ...options.checks } : undefined;
    const derivedDegraded =
      checks !== undefined &&
      Object.values(checks).some((state) => state === 'degraded' || state === 'unavailable');
    const status: 'ok' | 'degraded' =
      options?.status ?? (derivedDegraded ? 'degraded' : 'ok');
    return {
      status,
      domainId: ctx.domainId,
      startedAt: new Date(serverStartedAtMs).toISOString(),
      now: new Date(currentMs).toISOString(),
      uptimeMs: Math.max(0, currentMs - serverStartedAtMs),
      metricsCount: metricsBuffer.length,
      ...(checks !== undefined ? { checks } : {}),
    };
  }

  return {
    logger,
    nowMs,
    serverStartedAtMs,
    emitMetric,
    getMetricsSnapshot,
    clearMetrics,
    sanitizeError: sanitizeErrorTelemetry,
    logError,
    getHealthSnapshot,
  };
}
