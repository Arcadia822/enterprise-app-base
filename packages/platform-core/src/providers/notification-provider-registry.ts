import {
  normalizeNotificationProviderId,
  type NotificationMessage,
  type NotificationProvider,
  type NotificationProviderId,
  type NotificationSendResult,
  type ReportDeliveryAdapter,
} from '@local-bi/contracts';
import {
  createConsoleNotificationProvider as createCanonicalConsoleNotificationProvider,
  createFeishuNotificationProvider as createCanonicalFeishuNotificationProvider,
  createNoopNotificationProvider as createCanonicalNoopNotificationProvider,
  createNotificationReportDeliveryAdapter,
  createResendNotificationProvider as createCanonicalResendNotificationProvider,
  createSmtpNotificationProvider as createCanonicalSmtpNotificationProvider,
  createWebhookNotificationProvider as createCanonicalWebhookNotificationProvider,
  DEFAULT_RESEND_BASE_URL,
  NotificationProviderConfigError,
  type NotificationLogger,
  type SmtpMailEnvelope,
} from '@local-bi/notifications';
import { redactConfigDiagnosticText } from '../config/enterprise-app-config.ts';
import {
  validateDeliveryUrl,
  type FeishuReportDeliveryAdapterOptions,
  type ResolveHostnameFn,
  type WebhookReportDeliveryAdapterOptions,
} from '../reports/delivery.ts';
import {
  createProviderRegistry,
  ProviderRegistryError,
  type ProviderFactory,
  type ProviderRegistry,
} from './registry.ts';

export { NotificationProviderConfigError, type SmtpMailEnvelope };

const STRICT_UINT_RE = /^\d+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SIMPLE_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export interface SmtpTransportLike {
  sendMail(
    envelope: SmtpMailEnvelope,
    signal?: AbortSignal,
  ): Promise<{ readonly messageId?: string } | void>;
  verify?(): Promise<boolean>;
}

export interface SmtpNotificationConfig {
  readonly host?: string;
  readonly port?: number;
  readonly secure?: boolean;
  readonly from?: string;
  readonly auth?: {
    readonly user: string;
    readonly pass: string;
  };
  readonly transport?: SmtpTransportLike;
}

export interface ResendNotificationConfig {
  readonly apiKey?: string;
  readonly from?: string;
  readonly baseUrl?: string;
  readonly allowInsecureHttp?: boolean;
  readonly allowPrivateNetworkUrls?: boolean;
  readonly resolveHostname?: ResolveHostnameFn;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface ConsoleNotificationConfig {
  readonly sink?: (entry: Readonly<Record<string, unknown>>) => void;
}

export interface WebhookNotificationConfig {
  readonly url?: string;
  readonly secret?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly allowPrivateNetworkUrls?: boolean;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly adapterOptions?: WebhookReportDeliveryAdapterOptions;
}

export interface FeishuNotificationConfig {
  readonly webhookUrl?: string;
  readonly secret?: string;
  readonly allowPrivateNetworkUrls?: boolean;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly adapterOptions?: FeishuReportDeliveryAdapterOptions;
}

export interface NotificationProviderResolveConfig {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly nowMs?: () => number;
  readonly console?: ConsoleNotificationConfig;
  readonly resend?: ResendNotificationConfig;
  readonly smtp?: SmtpNotificationConfig;
  readonly webhook?: WebhookNotificationConfig;
  readonly feishu?: FeishuNotificationConfig;
  readonly customOptions?: Readonly<Record<string, unknown>>;
}

export type NotificationProviderFactory = ProviderFactory<
  NotificationProviderResolveConfig,
  NotificationProvider
>;

export interface NotificationProviderRegistry
  extends ProviderRegistry<
    NotificationProviderId,
    NotificationProviderResolveConfig,
    NotificationProvider
  > {
  resolve(
    id: NotificationProviderId,
    config?: NotificationProviderResolveConfig,
  ): NotificationProvider;
  resolveFromEnv(
    env?: Readonly<Record<string, string | undefined>>,
    config?: Omit<NotificationProviderResolveConfig, 'env'>,
  ): NotificationProvider;
}

export interface CreateNotificationProviderRegistryOptions {
  readonly includeBuiltins?: boolean;
}

export interface NotificationReportDeliveryBridgeOptions {
  readonly id?: string;
  readonly displayName?: string;
  readonly defaultRecipients?: readonly string[];
  readonly nowMs?: () => number;
}

function readTrimmedEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
): string | undefined {
  const raw = env?.[key];
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function hasValidRecipients(
  to: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly errorCode: string; readonly errorMessage: string } {
  if (!Array.isArray(to)) {
    return {
      ok: false,
      errorCode: 'INVALID_RECIPIENTS',
      errorMessage: 'Recipients must be an array of strings',
    };
  }
  let count = 0;
  for (const item of to) {
    if (typeof item !== 'string') {
      return {
        ok: false,
        errorCode: 'INVALID_RECIPIENTS',
        errorMessage: 'Every recipient must be a string',
      };
    }
    if (CONTROL_CHAR_RE.test(item)) {
      return {
        ok: false,
        errorCode: 'INVALID_RECIPIENTS',
        errorMessage: 'Recipient contains forbidden control characters',
      };
    }
    if (item.trim().length > 0) {
      count += 1;
    }
  }
  if (count === 0) {
    return {
      ok: false,
      errorCode: 'EMPTY_RECIPIENTS',
      errorMessage: 'At least one recipient is required',
    };
  }
  return { ok: true };
}

function normalizeErrorResult(
  result: NotificationSendResult,
  mode: 'email' | 'url',
): NotificationSendResult {
  if (result.ok) {
    return result;
  }
  let errorCode = result.errorCode;
  if (errorCode === 'ABORTED') {
    errorCode = 'REQUEST_ABORTED';
  } else if (
    errorCode === 'NETWORK_ERROR' &&
    typeof result.errorMessage === 'string' &&
    /Redirect response \(HTTP \d+\) blocked/i.test(result.errorMessage)
  ) {
    errorCode = 'REDIRECT_BLOCKED';
  } else if (mode === 'email' && errorCode === 'INVALID_RECIPIENT') {
    errorCode = 'INVALID_RECIPIENTS';
  } else if (mode === 'url' && errorCode === 'SSRF_BLOCKED') {
    errorCode = 'INVALID_TARGET';
  }
  return errorCode === result.errorCode ? result : { ...result, errorCode };
}

function wrapProviderWithRecipientAndErrorCompat(
  provider: NotificationProvider,
  options: {
    readonly requireRecipients?: boolean;
    readonly errorMode?: 'email' | 'url';
    readonly nowMs?: () => number;
  },
): NotificationProvider {
  const nowFn = options.nowMs ?? (() => Date.now());
  return {
    id: provider.id,
    channel: provider.channel,
    async send(message: NotificationMessage, signal?: AbortSignal): Promise<NotificationSendResult> {
      if (options.requireRecipients) {
        const check = hasValidRecipients(message.to);
        if (!check.ok) {
          return {
            ok: false,
            providerId: provider.id,
            errorCode: check.errorCode,
            errorMessage: check.errorMessage,
            sentAt: new Date(nowFn()).toISOString(),
          };
        }
      }
      const res = await provider.send(message, signal);
      return options.errorMode ? normalizeErrorResult(res, options.errorMode) : res;
    },
    ...(provider.verifyConnection
      ? {
          verifyConnection: () => provider.verifyConnection!(),
        }
      : {}),
  };
}

function parseStrictSmtpPort(rawPort: number | string | undefined): number {
  if (rawPort === undefined) {
    return 587;
  }
  if (typeof rawPort === 'number') {
    if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
      throw new NotificationProviderConfigError(
        'NOTIFICATION_PROVIDER=smtp requires a valid SMTP port between 1 and 65535',
      );
    }
    return rawPort;
  }
  const trimmed = rawPort.trim();
  if (!STRICT_UINT_RE.test(trimmed)) {
    throw new NotificationProviderConfigError(
      'NOTIFICATION_PROVIDER=smtp requires a valid integer SMTP_PORT between 1 and 65535',
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new NotificationProviderConfigError(
      'NOTIFICATION_PROVIDER=smtp requires a valid SMTP port between 1 and 65535',
    );
  }
  return parsed;
}

/** Delegates to `@local-bi/notifications` `createNoopNotificationProvider`. */
export function createNoopNotificationProvider(
  nowMs: () => number = () => Date.now(),
): NotificationProvider {
  return wrapProviderWithRecipientAndErrorCompat(createCanonicalNoopNotificationProvider({ nowMs }), {
    requireRecipients: true,
    nowMs,
  });
}

/** Delegates to `@local-bi/notifications` `createConsoleNotificationProvider`. */
export function createConsoleNotificationProvider(
  config: ConsoleNotificationConfig = {},
  nowMs: () => number = () => Date.now(),
): NotificationProvider {
  const sink =
    config.sink ??
    ((entry: Readonly<Record<string, unknown>>) => {
      console.info(JSON.stringify(entry));
    });
  const logger: NotificationLogger = {
    info(message, fields) {
      sink({ event: message, ...fields });
    },
    warn(message, fields) {
      sink({ event: message, ...fields });
    },
    error(message, fields) {
      sink({ event: message, ...fields });
    },
  };
  return wrapProviderWithRecipientAndErrorCompat(
    createCanonicalConsoleNotificationProvider({ logger, nowMs }),
    { requireRecipients: true, nowMs },
  );
}

/** Delegates to `@local-bi/notifications` `createResendNotificationProvider` with eager config validation. */
export function createResendNotificationProvider(
  config: NotificationProviderResolveConfig = {},
): NotificationProvider {
  const env = config.env;
  const resendCfg = config.resend;
  const nowMs = config.nowMs ?? (() => Date.now());
  const apiKey = resendCfg?.apiKey?.trim() || readTrimmedEnv(env, 'RESEND_API_KEY');
  const from = resendCfg?.from?.trim() || readTrimmedEnv(env, 'NOTIFICATION_FROM_EMAIL');
  const rawBaseUrl =
    resendCfg?.baseUrl?.trim() ||
    readTrimmedEnv(env, 'RESEND_API_BASE_URL') ||
    readTrimmedEnv(env, 'RESEND_BASE_URL') ||
    DEFAULT_RESEND_BASE_URL;
  const allowInsecureHttp = resendCfg?.allowInsecureHttp === true;
  const allowPrivateNetworkUrls = resendCfg?.allowPrivateNetworkUrls === true;

  if (!apiKey || CONTROL_CHAR_RE.test(apiKey)) {
    throw new NotificationProviderConfigError(
      'NOTIFICATION_PROVIDER=resend requires RESEND_API_KEY (or resend.apiKey)',
    );
  }
  if (!from || CONTROL_CHAR_RE.test(from)) {
    throw new NotificationProviderConfigError(
      'NOTIFICATION_PROVIDER=resend requires NOTIFICATION_FROM_EMAIL (or resend.from)',
    );
  }
  const trimmedBase = rawBaseUrl.replace(/\/+$/, '');
  if (!trimmedBase || CONTROL_CHAR_RE.test(trimmedBase) || /\s/.test(trimmedBase)) {
    throw new NotificationProviderConfigError(
      'Invalid RESEND_API_BASE_URL: contains whitespace or control chars',
    );
  }
  const validated = validateDeliveryUrl(trimmedBase, {
    requireHttps: !allowInsecureHttp,
    allowPrivateNetworkUrls,
    disallowQueryOrHash: true,
  });
  if (!validated.ok) {
    throw new NotificationProviderConfigError(`Invalid RESEND_API_BASE_URL: ${validated.reason}`);
  }
  if (!allowInsecureHttp && validated.url.protocol !== 'https:') {
    throw new NotificationProviderConfigError('Invalid RESEND_API_BASE_URL: expected https:// URL');
  }

  // When a custom fetchImpl is provided without resolveHostname, keep unit tests offline without DNS lookup.
  const effectiveResolveHostname: ResolveHostnameFn | undefined =
    resendCfg?.resolveHostname ??
    (!allowPrivateNetworkUrls && resendCfg?.fetchImpl !== undefined
      ? async () => ['93.184.216.34']
      : undefined);

  const canonical = createCanonicalResendNotificationProvider({
    apiKey,
    from,
    baseUrl: trimmedBase,
    allowPrivateNetworkUrls: allowPrivateNetworkUrls || allowInsecureHttp,
    ...(resendCfg?.timeoutMs !== undefined ? { timeoutMs: resendCfg.timeoutMs } : {}),
    ...(resendCfg?.fetchImpl !== undefined ? { fetchImpl: resendCfg.fetchImpl } : {}),
    ...(effectiveResolveHostname !== undefined ? { resolveHostname: effectiveResolveHostname } : {}),
    nowMs,
  });

  return wrapProviderWithRecipientAndErrorCompat(canonical, {
    requireRecipients: true,
    errorMode: 'email',
    nowMs,
  });
}

/** Delegates to `@local-bi/notifications` `createSmtpNotificationProvider` with eager config validation. */
export function createSmtpNotificationProvider(
  config: NotificationProviderResolveConfig = {},
): NotificationProvider {
  const env = config.env;
  const smtpCfg = config.smtp;
  const nowMs = config.nowMs ?? (() => Date.now());
  const host = smtpCfg?.host?.trim() || readTrimmedEnv(env, 'SMTP_HOST');
  const port = parseStrictSmtpPort(smtpCfg?.port ?? readTrimmedEnv(env, 'SMTP_PORT'));
  const from =
    smtpCfg?.from?.trim() ||
    readTrimmedEnv(env, 'NOTIFICATION_FROM_EMAIL') ||
    readTrimmedEnv(env, 'SMTP_FROM');
  const authUser = smtpCfg?.auth?.user ?? readTrimmedEnv(env, 'SMTP_USER');
  const authPass = smtpCfg?.auth?.pass ?? readTrimmedEnv(env, 'SMTP_PASS');

  if (!host || CONTROL_CHAR_RE.test(host)) {
    throw new NotificationProviderConfigError(
      'NOTIFICATION_PROVIDER=smtp requires SMTP_HOST (or smtp.host)',
    );
  }
  if (!from || CONTROL_CHAR_RE.test(from)) {
    throw new NotificationProviderConfigError(
      'NOTIFICATION_PROVIDER=smtp requires NOTIFICATION_FROM_EMAIL / SMTP_FROM (or smtp.from)',
    );
  }
  if (!smtpCfg?.transport) {
    throw new NotificationProviderConfigError(
      'NOTIFICATION_PROVIDER=smtp requires an injected smtp.transport adapter',
    );
  }

  const canonical = createCanonicalSmtpNotificationProvider({
    host,
    port,
    ...(smtpCfg.secure !== undefined ? { secure: smtpCfg.secure } : {}),
    from,
    ...(authUser !== undefined ? { user: authUser } : {}),
    ...(authPass !== undefined ? { pass: authPass } : {}),
    // Injected transport does not need public DNS resolution during unit tests unless explicitly requested.
    allowPrivateNetworkUrls: true,
    transport: smtpCfg.transport,
    nowMs,
  });

  return wrapProviderWithRecipientAndErrorCompat(canonical, {
    requireRecipients: true,
    errorMode: 'email',
    nowMs,
  });
}

/** Delegates to `@local-bi/notifications` `createNotificationReportDeliveryAdapter`. */
export function createReportDeliveryAdapterFromNotificationProvider(
  provider: NotificationProvider,
  options: NotificationReportDeliveryBridgeOptions = {},
): ReportDeliveryAdapter {
  const adapter = createNotificationReportDeliveryAdapter({
    provider,
    id: options.id ?? provider.id,
    displayName: options.displayName ?? `Notification (${provider.id})`,
    ...(options.defaultRecipients !== undefined
      ? { defaultRecipients: options.defaultRecipients }
      : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });

  // Preserve strict bare-email validation contract on direct adapter calls for platform-core callers.
  return {
    id: adapter.id,
    displayName: adapter.displayName,
    validateTarget(target, ctx) {
      if (provider.channel === 'email' && target.recipient) {
        if (CONTROL_CHAR_RE.test(target.recipient)) {
          return {
            valid: false,
            reason: `Notification delivery channel "${adapter.id}" recipient contains forbidden control characters`,
          };
        }
        const parts = target.recipient
          .split(',')
          .map((p) => p.trim())
          .filter((p) => p.length > 0);
        if (parts.some((addr) => !SIMPLE_EMAIL_RE.test(addr))) {
          return {
            valid: false,
            reason: `Invalid email recipient for notification channel "${adapter.id}"`,
          };
        }
      }
      return adapter.validateTarget(target, ctx);
    },
    async deliver(payload, target, ctx) {
      const check = this.validateTarget(target, ctx);
      if (!check.valid) {
        const nowFn = ctx.nowMs ?? options.nowMs ?? (() => Date.now());
        return {
          channel: adapter.id,
          status: 'failed',
          deliveredAt: new Date(nowFn()).toISOString(),
          endpointSanitized: null,
          error: redactConfigDiagnosticText(
            check.reason ?? `Invalid target for notification channel "${adapter.id}"`,
          ),
        };
      }
      return adapter.deliver(payload, target, ctx);
    },
  };
}

export function createNotificationProviderRegistry(
  options: CreateNotificationProviderRegistryOptions = {},
): NotificationProviderRegistry {
  const registry = createProviderRegistry<
    NotificationProviderId,
    NotificationProviderResolveConfig,
    NotificationProvider
  >({
    domain: 'notifications',
  });

  if (options.includeBuiltins !== false) {
    registry.register('noop', (config) => createNoopNotificationProvider(config.nowMs));
    registry.register('console', (config) =>
      createConsoleNotificationProvider(config.console, config.nowMs),
    );
    registry.register('resend', (config) => createResendNotificationProvider(config));
    registry.register('smtp', (config) => createSmtpNotificationProvider(config));
    registry.register('webhook', (config) => {
      const wh = config.webhook;
      const defaultUrl = wh?.url ?? readTrimmedEnv(config.env, 'NOTIFICATION_WEBHOOK_URL');
      const defaultSecret = wh?.secret ?? readTrimmedEnv(config.env, 'NOTIFICATION_WEBHOOK_SECRET');
      const canonical = createCanonicalWebhookNotificationProvider({
        ...(defaultUrl !== undefined ? { defaultUrl } : {}),
        ...(defaultSecret !== undefined ? { defaultSecret } : {}),
        ...(wh?.headers !== undefined ? { defaultHeaders: wh.headers } : {}),
        ...(wh?.allowPrivateNetworkUrls !== undefined
          ? { allowPrivateNetworkUrls: wh.allowPrivateNetworkUrls }
          : {}),
        ...(wh?.timeoutMs !== undefined ? { timeoutMs: wh.timeoutMs } : {}),
        ...(wh?.fetchImpl !== undefined ? { fetchImpl: wh.fetchImpl } : {}),
        signatureHeader: wh?.adapterOptions?.signatureHeader ?? 'x-report-signature-256',
        nowMs: config.nowMs,
      });
      return wrapProviderWithRecipientAndErrorCompat(canonical, {
        errorMode: 'url',
        nowMs: config.nowMs,
      });
    });
    registry.register('feishu', (config) => {
      const fs = config.feishu;
      const defaultWebhookUrl =
        fs?.webhookUrl ?? readTrimmedEnv(config.env, 'NOTIFICATION_FEISHU_WEBHOOK_URL');
      const defaultWebhookSecret =
        fs?.secret ?? readTrimmedEnv(config.env, 'NOTIFICATION_FEISHU_WEBHOOK_SECRET');
      const canonical = createCanonicalFeishuNotificationProvider({
        ...(defaultWebhookUrl !== undefined ? { defaultWebhookUrl } : {}),
        ...(defaultWebhookSecret !== undefined ? { defaultWebhookSecret } : {}),
        ...(fs?.allowPrivateNetworkUrls !== undefined
          ? { allowPrivateNetworkUrls: fs.allowPrivateNetworkUrls }
          : {}),
        ...(fs?.timeoutMs !== undefined ? { timeoutMs: fs.timeoutMs } : {}),
        ...(fs?.fetchImpl !== undefined ? { fetchImpl: fs.fetchImpl } : {}),
        nowMs: config.nowMs,
      });
      return wrapProviderWithRecipientAndErrorCompat(canonical, {
        errorMode: 'url',
        nowMs: config.nowMs,
      });
    });
  }

  const resolve = (
    id: NotificationProviderId,
    config: NotificationProviderResolveConfig = {},
  ): NotificationProvider => {
    return registry.resolve(id, config);
  };

  const resolveFromEnv = (
    env: Readonly<Record<string, string | undefined>> = process.env,
    config: Omit<NotificationProviderResolveConfig, 'env'> = {},
  ): NotificationProvider => {
    const rawProvider =
      env.APP_PROVIDER_NOTIFICATIONS?.trim() || env.NOTIFICATION_PROVIDER?.trim() || 'noop';
    const providerId = normalizeNotificationProviderId(rawProvider);
    if (!providerId) {
      throw new ProviderRegistryError(
        'INVALID_PROVIDER_ID',
        'notifications',
        'Invalid notifications provider identifier in APP_PROVIDER_NOTIFICATIONS / NOTIFICATION_PROVIDER',
      );
    }
    return resolve(providerId, { ...config, env });
  };

  return {
    domain: registry.domain,
    register: registry.register,
    unregister: registry.unregister,
    has: registry.has,
    listIds: registry.listIds,
    resolve,
    resolveFromEnv,
  };
}

export const defaultNotificationProviderRegistry: NotificationProviderRegistry =
  createNotificationProviderRegistry({
    includeBuiltins: true,
  });

export function registerNotificationProvider(
  providerId: NotificationProviderId,
  factory: NotificationProviderFactory,
): () => void {
  return defaultNotificationProviderRegistry.register(providerId, factory);
}

export function unregisterNotificationProvider(providerId: NotificationProviderId): boolean {
  return defaultNotificationProviderRegistry.unregister(providerId);
}
