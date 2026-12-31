import {
  createConsoleNotificationProvider,
  type ConsoleNotificationProviderOptions,
} from './providers/console.ts';
import {
  createFeishuNotificationProvider,
  type FeishuNotificationProviderOptions,
} from './providers/feishu.ts';
import {
  createNoopNotificationProvider,
  type NoopNotificationProviderOptions,
} from './providers/noop.ts';
import {
  createResendNotificationProvider,
  type ResendNotificationProviderOptions,
} from './providers/resend.ts';
import {
  createSmtpNotificationProvider,
  type SmtpNotificationProviderOptions,
} from './providers/smtp.ts';
import {
  createWebhookNotificationProvider,
  type WebhookNotificationProviderOptions,
} from './providers/webhook.ts';
import { extractNotificationSecrets, redactNotificationSecrets } from './redaction.ts';
import type {
  NotificationConnectionStatus,
  NotificationLogger,
  NotificationMessage,
  NotificationProvider,
  NotificationProviderId,
  NotificationRetryPolicy,
  NotificationRuntimeHooks,
  NotificationSendResult,
} from './types.ts';

export class NotificationProviderConfigError extends Error {
  constructor(message: string) {
    super(redactNotificationSecrets(message));
    this.name = 'NotificationProviderConfigError';
  }
}

export type NotificationProviderFactory<TConfig = NotificationProviderResolveConfig> = (
  config: TConfig,
) => NotificationProvider;

export interface NotificationProviderResolveConfig extends NotificationRuntimeHooks {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly logger?: NotificationLogger;
  readonly noop?: NoopNotificationProviderOptions;
  readonly console?: ConsoleNotificationProviderOptions;
  readonly resend?: ResendNotificationProviderOptions;
  readonly smtp?: SmtpNotificationProviderOptions;
  readonly webhook?: WebhookNotificationProviderOptions;
  readonly feishu?: FeishuNotificationProviderOptions;
  readonly custom?: Readonly<Record<string, unknown>>;
}

export interface RegisterNotificationProviderOptions {
  readonly overwrite?: boolean;
}

function normalizeProviderId(rawId: string): string {
  return rawId.trim().toLowerCase();
}

function readEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
): string | undefined {
  const val = env?.[key];
  if (typeof val !== 'string') {
    return undefined;
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseOptionalIntEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
): number | undefined {
  const raw = readEnv(env, key);
  if (!raw || !/^\d+$/.test(raw)) {
    return undefined;
  }
  const num = Number.parseInt(raw, 10);
  return Number.isSafeInteger(num) ? num : undefined;
}

function parseOptionalBoolEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
): boolean | undefined {
  const raw = readEnv(env, key)?.toLowerCase();
  if (!raw) {
    return undefined;
  }
  if (raw === 'true' || raw === '1' || raw === 'yes') {
    return true;
  }
  if (raw === 'false' || raw === '0' || raw === 'no') {
    return false;
  }
  throw new Error(`Invalid boolean value for ${key}: "${raw}" (expected true/false/1/0/yes/no)`);
}

function omitUndefined<T extends object>(obj: T | undefined): Partial<T> {
  if (!obj) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as Partial<T>;
}

function resolveSharedHooksFromConfig(
  config: NotificationProviderResolveConfig,
): NotificationRuntimeHooks {
  const env = config.env;
  const timeoutMs = config.timeoutMs ?? parseOptionalIntEnv(env, 'NOTIFICATION_TIMEOUT_MS');
  const maxAttemptsEnv = parseOptionalIntEnv(env, 'NOTIFICATION_RETRY_MAX_ATTEMPTS');
  const baseDelayEnv = parseOptionalIntEnv(env, 'NOTIFICATION_RETRY_BASE_DELAY_MS');
  const retry: NotificationRetryPolicy | undefined =
    config.retry ??
    (maxAttemptsEnv !== undefined || baseDelayEnv !== undefined
      ? {
          ...(maxAttemptsEnv !== undefined ? { maxAttempts: maxAttemptsEnv } : {}),
          ...(baseDelayEnv !== undefined ? { baseDelayMs: baseDelayEnv } : {}),
        }
      : undefined);

  return {
    ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
    ...(config.resolveHostname ? { resolveHostname: config.resolveHostname } : {}),
    ...(config.nowMs ? { nowMs: config.nowMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(retry ? { retry } : {}),
    ...(config.allowPrivateNetworkUrls !== undefined
      ? { allowPrivateNetworkUrls: config.allowPrivateNetworkUrls }
      : {}),
  };
}

export class NotificationProviderRegistry {
  private readonly factories = new Map<
    string,
    NotificationProviderFactory<NotificationProviderResolveConfig>
  >();

  register(
    id: NotificationProviderId,
    factory: NotificationProviderFactory<NotificationProviderResolveConfig>,
    options: RegisterNotificationProviderOptions = {},
  ): () => void {
    const normalized = normalizeProviderId(id);
    if (!normalized) {
      throw new Error('NotificationProviderRegistry requires a non-empty provider id');
    }
    if (!options.overwrite && this.factories.has(normalized)) {
      throw new Error(`Notification provider "${normalized}" is already registered`);
    }
    this.factories.set(normalized, factory);
    return () => {
      if (this.factories.get(normalized) === factory) {
        this.factories.delete(normalized);
      }
    };
  }

  unregister(id: NotificationProviderId): boolean {
    return this.factories.delete(normalizeProviderId(id));
  }

  has(id: string): boolean {
    return this.factories.has(normalizeProviderId(id));
  }

  listIds(): readonly NotificationProviderId[] {
    return Array.from(this.factories.keys());
  }

  resolve(
    id: NotificationProviderId,
    config: NotificationProviderResolveConfig = {},
  ): NotificationProvider {
    const normalized = normalizeProviderId(id);
    const factory = this.factories.get(normalized);
    if (!factory) {
      const available = this.listIds().join(', ') || '(none)';
      throw new Error(`Unknown notification provider "${id}". Registered providers: ${available}`);
    }
    return factory(config);
  }
}

export function createDefaultNotificationProviderRegistry(): NotificationProviderRegistry {
  const registry = new NotificationProviderRegistry();

  registry.register('noop', (config) => {
    const hooks = resolveSharedHooksFromConfig(config);
    return createNoopNotificationProvider({
      ...(hooks.nowMs ? { nowMs: hooks.nowMs } : {}),
      ...omitUndefined(config.noop),
    });
  });

  registry.register('console', (config) => {
    const hooks = resolveSharedHooksFromConfig(config);
    return createConsoleNotificationProvider({
      ...(hooks.nowMs ? { nowMs: hooks.nowMs } : {}),
      ...(config.logger ? { logger: config.logger } : {}),
      ...omitUndefined(config.console),
    });
  });

  registry.register('resend', (config) => {
    const hooks = resolveSharedHooksFromConfig(config);
    const env = config.env;
    return createResendNotificationProvider({
      ...hooks,
      ...(readEnv(env, 'RESEND_API_KEY') ? { apiKey: readEnv(env, 'RESEND_API_KEY') } : {}),
      ...(readEnv(env, 'NOTIFICATION_FROM_EMAIL')
        ? { from: readEnv(env, 'NOTIFICATION_FROM_EMAIL') }
        : {}),
      ...(readEnv(env, 'RESEND_API_BASE_URL') ?? readEnv(env, 'RESEND_BASE_URL')
        ? { baseUrl: readEnv(env, 'RESEND_API_BASE_URL') ?? readEnv(env, 'RESEND_BASE_URL') }
        : {}),
      ...omitUndefined(config.resend),
    });
  });

  registry.register('smtp', (config) => {
    const hooks = resolveSharedHooksFromConfig(config);
    const env = config.env;
    const portEnv = parseOptionalIntEnv(env, 'SMTP_PORT');
    const secureEnv = parseOptionalBoolEnv(env, 'SMTP_SECURE');
    const fromEnv = readEnv(env, 'NOTIFICATION_FROM_EMAIL') ?? readEnv(env, 'SMTP_FROM');
    return createSmtpNotificationProvider({
      ...hooks,
      ...(readEnv(env, 'SMTP_URL') ? { url: readEnv(env, 'SMTP_URL') } : {}),
      ...(readEnv(env, 'SMTP_HOST') ? { host: readEnv(env, 'SMTP_HOST') } : {}),
      ...(portEnv !== undefined ? { port: portEnv } : {}),
      ...(secureEnv !== undefined ? { secure: secureEnv } : {}),
      ...(readEnv(env, 'SMTP_USER') ? { user: readEnv(env, 'SMTP_USER') } : {}),
      ...(readEnv(env, 'SMTP_PASS') ? { pass: readEnv(env, 'SMTP_PASS') } : {}),
      ...(fromEnv ? { from: fromEnv } : {}),
      ...omitUndefined(config.smtp),
    });
  });

  registry.register('webhook', (config) => {
    const hooks = resolveSharedHooksFromConfig(config);
    const env = config.env;
    const defaultUrl =
      readEnv(env, 'NOTIFICATION_WEBHOOK_URL') ?? readEnv(env, 'REPORT_WEBHOOK_URL');
    const defaultSecret =
      readEnv(env, 'NOTIFICATION_WEBHOOK_SECRET') ?? readEnv(env, 'REPORT_WEBHOOK_SECRET');
    return createWebhookNotificationProvider({
      ...hooks,
      ...(defaultUrl ? { defaultUrl } : {}),
      ...(defaultSecret ? { defaultSecret } : {}),
      ...omitUndefined(config.webhook),
    });
  });

  registry.register('feishu', (config) => {
    const hooks = resolveSharedHooksFromConfig(config);
    const env = config.env;
    const defaultWebhookUrl =
      readEnv(env, 'NOTIFICATION_FEISHU_WEBHOOK_URL') ??
      readEnv(env, 'REPORT_FEISHU_WEBHOOK_URL') ??
      readEnv(env, 'FEISHU_REPORT_WEBHOOK_URL');
    const defaultWebhookSecret =
      readEnv(env, 'NOTIFICATION_FEISHU_WEBHOOK_SECRET') ??
      readEnv(env, 'REPORT_FEISHU_WEBHOOK_SECRET') ??
      readEnv(env, 'FEISHU_REPORT_WEBHOOK_SECRET');
    return createFeishuNotificationProvider({
      ...hooks,
      ...(defaultWebhookUrl ? { defaultWebhookUrl } : {}),
      ...(defaultWebhookSecret ? { defaultWebhookSecret } : {}),
      ...omitUndefined(config.feishu),
    });
  });

  return registry;
}

export interface ResolveNotificationProviderOptions extends NotificationProviderResolveConfig {
  readonly providerId?: NotificationProviderId;
  readonly registry?: NotificationProviderRegistry;
}

export function resolveNotificationProviderFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: Omit<ResolveNotificationProviderOptions, 'env'> = {},
): NotificationProvider {
  const registry = options.registry ?? createDefaultNotificationProviderRegistry();
  const providerId = options.providerId?.trim() || readEnv(env, 'NOTIFICATION_PROVIDER') || 'noop';
  return registry.resolve(providerId, {
    ...options,
    env,
  });
}

export interface NotificationServiceOptions {
  readonly provider: NotificationProvider;
  readonly defaultFrom?: string;
  readonly logger?: NotificationLogger;
  readonly extraSecretsToRedact?: readonly string[];
}

export class NotificationService {
  readonly provider: NotificationProvider;
  private readonly defaultFrom?: string;
  private readonly logger?: NotificationLogger;
  private readonly extraSecrets: readonly string[];

  constructor(options: NotificationServiceOptions) {
    this.provider = options.provider;
    this.defaultFrom = options.defaultFrom?.trim() || undefined;
    this.logger = options.logger;
    this.extraSecrets = options.extraSecretsToRedact ?? [];
  }

  get providerId(): NotificationProviderId {
    return this.provider.id;
  }

  async send(message: NotificationMessage, signal?: AbortSignal): Promise<NotificationSendResult> {
    const effectiveMessage: NotificationMessage =
      !message.from && this.defaultFrom ? { ...message, from: this.defaultFrom } : message;

    const messageSecrets = [
      ...this.extraSecrets,
      ...extractNotificationSecrets(undefined, undefined, effectiveMessage.headers),
      ...effectiveMessage.to.flatMap((dest) =>
        /^https?:\/\//i.test(dest.trim()) ? extractNotificationSecrets(dest) : [],
      ),
    ];

    try {
      const result = await this.provider.send(effectiveMessage, signal);
      if (!result.ok) {
        this.logger?.warn('notification.send.failed', {
          providerId: result.providerId,
          channel: result.channel ?? this.provider.channel,
          errorCode: result.errorCode ?? null,
          statusCode: result.statusCode ?? null,
          attempts: result.attempts ?? 1,
          endpointSanitized: result.endpointSanitized ?? null,
        });
      }
      return result;
    } catch (err) {
      const rawErr = err instanceof Error ? err.message : String(err);
      const redacted = redactNotificationSecrets(rawErr, messageSecrets);
      this.logger?.error('notification.send.exception', {
        providerId: this.provider.id,
        channel: this.provider.channel,
        error: redacted,
      });
      return {
        ok: false,
        providerId: this.provider.id,
        channel: this.provider.channel,
        attempts: 1,
        errorCode: 'PROVIDER_EXCEPTION',
        errorMessage: redacted,
        sentAt: new Date().toISOString(),
      };
    }
  }

  async verifyConnection(): Promise<NotificationConnectionStatus> {
    if (!this.provider.verifyConnection) {
      return {
        ok: true,
        detail: `Provider "${this.provider.id}" does not implement verifyConnection`,
      };
    }
    try {
      return await this.provider.verifyConnection();
    } catch (err) {
      const rawErr = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        detail: redactNotificationSecrets(rawErr, this.extraSecrets),
      };
    }
  }
}
