import type { LogEvent, LogSink, MemoryLogSink } from './types.ts';

export function safeJsonStringify(entry: LogEvent): string {
  try {
    return JSON.stringify(entry);
  } catch {
    return JSON.stringify({
      ts: entry.ts,
      level: entry.level,
      event: entry.event,
      serializationError: true,
    });
  }
}

export function createConsoleLogSink(): LogSink {
  return {
    write(entry: LogEvent): void {
      const line = safeJsonStringify(entry);
      switch (entry.level) {
        case 'error':
          console.error(line);
          break;
        case 'warn':
          console.warn(line);
          break;
        case 'info':
          console.info(line);
          break;
        case 'debug':
          console.debug(line);
          break;
      }
    },
  };
}

export function createMemoryLogSink(): MemoryLogSink {
  const buffer: LogEvent[] = [];
  return {
    get entries(): readonly LogEvent[] {
      return buffer;
    },
    write(entry: LogEvent): void {
      buffer.push(entry);
    },
    clear(): void {
      buffer.length = 0;
    },
  };
}

export function createNoopLogSink(): LogSink {
  return {
    write(): void {
      // Intentionally silent.
    },
  };
}
