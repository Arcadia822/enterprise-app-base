import { redactLogFields, redactString } from './redact.ts';
import { createConsoleLogSink, createNoopLogSink } from './sinks.ts';
import type {
  ActiveLogLevel,
  CreateLoggerOptions,
  LogEvent,
  Logger,
  LogLevel,
  LogSink,
} from './types.ts';

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 50,
};

export function resolveLogLevel(raw?: string | null, fallback: LogLevel = 'info'): LogLevel {
  if (!raw) {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === 'debug' ||
    normalized === 'info' ||
    normalized === 'warn' ||
    normalized === 'error' ||
    normalized === 'silent'
  ) {
    return normalized;
  }
  return fallback;
}

function createLoggerInternal(
  level: LogLevel,
  baseBindings: Readonly<Record<string, unknown>>,
  sink: LogSink,
  now: () => Date,
): Logger {
  const minRank = LEVEL_RANK[level];

  const emit = (msgLevel: ActiveLogLevel, event: string, fields?: Readonly<Record<string, unknown>>): void => {
    if (LEVEL_RANK[msgLevel] < minRank) {
      return;
    }

    const merged: Record<string, unknown> = { ...baseBindings };
    if (fields) {
      for (const key of Object.keys(fields)) {
        const val = fields[key];
        if (val !== undefined) {
          merged[key] = val;
        }
      }
    }

    const redacted = redactLogFields(merged);
    delete redacted.ts;
    delete redacted.level;
    delete redacted.event;

    const entry: LogEvent = {
      ts: now().toISOString(),
      level: msgLevel,
      event: redactString(event),
      ...redacted,
    };

    sink.write(entry);
  };

  return {
    level,
    debug(event, fields) {
      emit('debug', event, fields);
    },
    info(event, fields) {
      emit('info', event, fields);
    },
    warn(event, fields) {
      emit('warn', event, fields);
    },
    error(event, fields) {
      emit('error', event, fields);
    },
    child(bindings) {
      const nextBindings: Record<string, unknown> = { ...baseBindings };
      for (const key of Object.keys(bindings)) {
        const val = bindings[key];
        if (val !== undefined) {
          nextBindings[key] = val;
        }
      }
      return createLoggerInternal(level, nextBindings, sink, now);
    },
  };
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const sink = options.sink ?? createConsoleLogSink();
  const now = options.now ?? (() => new Date());

  const baseBindings: Record<string, unknown> = {
    ...options.bindings,
    ...(options.service !== undefined ? { service: options.service } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
    ...(options.domainId !== undefined ? { domainId: options.domainId } : {}),
  };

  return createLoggerInternal(level, baseBindings, sink, now);
}

export function createNoopLogger(): Logger {
  return createLoggerInternal('silent', {}, createNoopLogSink(), () => new Date());
}
