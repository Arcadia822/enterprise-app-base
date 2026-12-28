export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export type ActiveLogLevel = Exclude<LogLevel, 'silent'>;

export interface LogEvent {
  readonly ts: string;
  readonly level: ActiveLogLevel;
  readonly event: string;
  readonly service?: string;
  readonly env?: string;
  readonly requestId?: string;
  readonly domainId?: string;
  readonly [key: string]: unknown;
}

export interface LogSink {
  write(entry: LogEvent): void;
}

export interface MemoryLogSink extends LogSink {
  readonly entries: readonly LogEvent[];
  clear(): void;
}

export interface CreateLoggerOptions {
  readonly level?: LogLevel;
  readonly service?: string;
  readonly env?: string;
  readonly requestId?: string;
  readonly domainId?: string;
  readonly bindings?: Readonly<Record<string, unknown>>;
  readonly sink?: LogSink;
  readonly now?: () => Date;
}

export interface Logger {
  readonly level: LogLevel;
  debug(event: string, fields?: Readonly<Record<string, unknown>>): void;
  info(event: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  error(event: string, fields?: Readonly<Record<string, unknown>>): void;
  child(bindings: Readonly<Record<string, unknown>>): Logger;
}
