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

function safeAssignFields(
  target: Record<string, unknown>,
  source: Readonly<Record<string, unknown>>,
): void {
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return;
  }
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    try {
      const val = source[key];
      if (val !== undefined) {
        target[key] = val;
      }
    } catch {
      target[key] = '[Unreadable]';
    }
  }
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
      safeAssignFields(merged, fields);
    }

    const redacted = redactLogFields(merged);
    delete redacted.ts;
    delete redacted.level;
    delete redacted.event;

    let ts: string;
    try {
      ts = now().toISOString();
    } catch {
      ts = new Date().toISOString();
    }

    const entry: LogEvent = {
      ts,
      level: msgLevel,
      event: redactString(event),
      ...redacted,
    };

    try {
      sink.write(entry);
    } catch {
      // Logging must never crash host request or background handlers.
    }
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
      safeAssignFields(nextBindings, bindings);
      return createLoggerInternal(level, nextBindings, sink, now);
    },
  };
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const sink = options.sink ?? createConsoleLogSink();
  const now = options.now ?? (() => new Date());

  const baseBindings: Record<string, unknown> = {};
  if (options.bindings) {
    safeAssignFields(baseBindings, options.bindings);
  }
  if (options.service !== undefined) {
    baseBindings.service = options.service;
  }
  if (options.env !== undefined) {
    baseBindings.env = options.env;
  }
  if (options.requestId !== undefined) {
    baseBindings.requestId = options.requestId;
  }
  if (options.domainId !== undefined) {
    baseBindings.domainId = options.domainId;
  }

  return createLoggerInternal(level, baseBindings, sink, now);
}

export function createNoopLogger(): Logger {
  return createLoggerInternal('silent', {}, createNoopLogSink(), () => new Date());
}
