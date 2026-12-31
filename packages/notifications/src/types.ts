export type NotificationChannel =
  | 'email'
  | 'webhook'
  | 'feishu'
  | 'console'
  | 'noop'
  | (string & {});

export type NotificationProviderId =
  | 'noop'
  | 'console'
  | 'smtp'
  | 'resend'
  | 'webhook'
  | 'feishu'
  | (string & {});

export interface NotificationMessage {
  readonly idempotencyKey?: string;
  readonly to: readonly string[];
  readonly from?: string;
  readonly replyTo?: string;
  readonly cc?: readonly string[];
  readonly bcc?: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly templateId?: string;
  readonly templateVars?: Readonly<Record<string, unknown>>;
}

export interface NotificationSendResult {
  readonly ok: boolean;
  readonly providerId: NotificationProviderId;
  readonly channel?: NotificationChannel;
  readonly messageId?: string;
  readonly statusCode?: number;
  readonly attempts?: number;
  readonly endpointSanitized?: string | null;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly sentAt: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface NotificationConnectionStatus {
  readonly ok: boolean;
  readonly detail?: string;
}

export interface NotificationProvider {
  readonly id: NotificationProviderId;
  readonly channel: NotificationChannel;
  send(message: NotificationMessage, signal?: AbortSignal): Promise<NotificationSendResult>;
  verifyConnection?(): Promise<NotificationConnectionStatus>;
}

/**
 * Structured logger interface compatible with `@local-bi/logs` Logger and custom sinks.
 */
export interface NotificationLogger {
  info(message: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(message: string, fields?: Readonly<Record<string, unknown>>): void;
  error(message: string, fields?: Readonly<Record<string, unknown>>): void;
}

export interface NotificationRetryPolicy {
  /** Maximum number of attempts including the initial try (clamped to [1, 5]). Default: 1. */
  readonly maxAttempts?: number;
  /** Base delay before first retry in milliseconds (clamped to [0, 30_000]). Default: 250. */
  readonly baseDelayMs?: number;
  /** Maximum delay between retries in milliseconds (clamped to [0, 60_000]). Default: 5_000. */
  readonly maxDelayMs?: number;
  /** Exponential multiplier (clamped to [1, 4]). Default: 2. */
  readonly backoffFactor?: number;
  /** Optional deterministic or custom sleep implementation for tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type ResolveHostnameFn = (hostname: string) => Promise<readonly string[]>;

export interface NotificationRuntimeHooks {
  readonly fetchImpl?: typeof fetch;
  readonly resolveHostname?: ResolveHostnameFn;
  readonly nowMs?: () => number;
  readonly timeoutMs?: number;
  readonly retry?: NotificationRetryPolicy;
  readonly allowPrivateNetworkUrls?: boolean;
}
