import { randomUUID } from 'node:crypto';
import {
  normalizeNotificationProviderId,
  type NotificationMessage,
  type NotificationProvider,
  type NotificationProviderId,
  type NotificationSendResult,
  type ReportDeliveryAdapter,
  type ReportDeliveryContext,
  type ReportDeliveryPayload,
  type ReportDeliveryResult,
  type ReportDeliveryTarget,
  type ReportDeliveryValidationResult,
} from '@local-bi/contracts';
import { redactConfigDiagnosticText } from '../config/enterprise-app-config.ts';
import {
  assertResolvedHostSafe,
  createFeishuReportDeliveryAdapter,
  createWebhookReportDeliveryAdapter,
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

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 120_000;
const MAX_CONSOLE_PREVIEW_CHARS = 200;
const MAX_ERROR_BODY_CHARS = 240;
const MAX_RESPONSE_BODY_BYTES = 64 * 1024;
const DEFAULT_RESEND_BASE_URL = 'https://api.resend.com';
const SENSITIVE_META_KEY_RE = /(?:auth|token|secret|key|cookie|sign|password|passwd|credential|dsn)/i;
const SIMPLE_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const STRICT_UINT_RE = /^\d+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export class NotificationProviderConfigError extends Error {
  constructor(message: string) {
    super(redactConfigDiagnosticText(message));
    this.name = 'NotificationProviderConfigError';
  }
}

export interface SmtpMailEnvelope {
  readonly from: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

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

function clampTimeoutMs(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(raw)));
}

function redactWithExplicitSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return redactConfigDiagnosticText(out);
}

type ParseRecipientsResult =
  | { readonly ok: true; readonly recipients: readonly string[] }
  | { readonly ok: false; readonly errorCode: 'EMPTY_RECIPIENTS' | 'INVALID_RECIPIENTS'; readonly errorMessage: string };

function parseRecipientsStrict(
  to: readonly string[],
  allowEmpty = false,
): ParseRecipientsResult {
  if (!Array.isArray(to)) {
    return {
      ok: false,
      errorCode: 'INVALID_RECIPIENTS',
      errorMessage: 'Recipients must be an array of strings',
    };
  }
  const recipients: string[] = [];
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
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      recipients.push(trimmed);
    }
  }
  if (!allowEmpty && recipients.length === 0) {
    return {
      ok: false,
      errorCode: 'EMPTY_RECIPIENTS',
      errorMessage: 'At least one recipient is required',
    };
  }
  return { ok: true, recipients };
}

function sanitizeMetadataForLog(
  metadata: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!metadata) {
    return undefined;
  }
  const sanitized: Record<string, string> = {};
  for (const [key, val] of Object.entries(metadata)) {
    if (SENSITIVE_META_KEY_RE.test(key)) {
      sanitized[key] = '[REDACTED]';
    } else {
      sanitized[key] = redactConfigDiagnosticText(String(val)).slice(0, MAX_CONSOLE_PREVIEW_CHARS);
    }
  }
  return sanitized;
}

function validateResendBaseUrl(
  rawUrl: string,
  allowInsecureHttp: boolean,
  allowPrivateNetworkUrls: boolean,
  label: string,
): { readonly baseUrl: string; readonly parsedUrl: URL } {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) {
    throw new NotificationProviderConfigError(
      `Invalid ${label}: contains whitespace or control chars`,
    );
  }
  const validated = validateDeliveryUrl(trimmed, {
    requireHttps: !allowInsecureHttp,
    allowPrivateNetworkUrls,
    disallowQueryOrHash: true,
  });
  if (!validated.ok) {
    throw new NotificationProviderConfigError(`Invalid ${label}: ${validated.reason}`);
  }
  if (!allowInsecureHttp && validated.url.protocol !== 'https:') {
    throw new NotificationProviderConfigError(`Invalid ${label}: expected https:// URL`);
  }
  return {
    baseUrl: trimmed,
    parsedUrl: validated.url,
  };
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text().catch(() => '');
    return text.slice(0, maxBytes);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let reachedEof = false;
  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const remaining = maxBytes - totalBytes;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        totalBytes += remaining;
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
    if (!reachedEof) {
      await reader.cancel().catch(() => {});
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function createAbortSignalWithTimeout(
  timeoutMs: number,
  outerSignal?: AbortSignal,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();

  if (outerSignal?.aborted) {
    controller.abort(outerSignal.reason ?? new Error('Notification request aborted'));
    return {
      signal: controller.signal,
      cleanup() {},
    };
  }

  const timer = setTimeout(() => {
    controller.abort(new Error(`Notification request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();

  const onOuterAbort = () => {
    clearTimeout(timer);
    controller.abort(outerSignal?.reason ?? new Error('Notification request aborted'));
  };

  if (outerSignal) {
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (outerSignal) {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }
    },
  };
}

function buildDeliveryPayloadFromNotification(
  message: NotificationMessage,
  nowIso: string,
  domainId: string,
): ReportDeliveryPayload {
  const runId = message.idempotencyKey ?? `notif-${randomUUID()}`;
  const routineId = message.templateId ?? 'notification';
  return {
    runId,
    routine: {
      id: routineId,
      domainId,
      ownerUserId: 'system',
      name: message.subject,
      instruction: message.subject,
      schedule: { frequency: 'daily', time: '00:00' },
      sources: [],
      destination: message.to[0] ?? 'notification',
      model: 'none',
      enabled: true,
      nextRunAt: null,
      lastRunAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    trigger: 'manual',
    status: 'success',
    dataVersion: 'notification',
    publishedAt: nowIso,
    startedAt: nowIso,
    completedAt: nowIso,
    summary: message.text,
    snapshot: null,
    analysis: {
      title: message.subject,
      summary: message.text,
      markdown: `**${message.subject}**\n\n${message.text}`,
      highlights: [],
      provider: null,
      model: null,
      aiMode: 'structured_fallback',
    },
  };
}

export function createNoopNotificationProvider(
  nowMs: () => number = () => Date.now(),
): NotificationProvider {
  return {
    id: 'noop',
    channel: 'noop',
    async send(message): Promise<NotificationSendResult> {
      const sentAt = new Date(nowMs()).toISOString();
      const parsed = parseRecipientsStrict(message.to);
      if (!parsed.ok) {
        return {
          ok: false,
          providerId: 'noop',
          errorCode: parsed.errorCode,
          errorMessage: parsed.errorMessage,
          sentAt,
        };
      }
      return {
        ok: true,
        providerId: 'noop',
        messageId: `noop-${randomUUID()}`,
        sentAt,
      };
    },
    async verifyConnection() {
      return { ok: true, detail: 'noop notification provider ready' };
    },
  };
}

export function createConsoleNotificationProvider(
  config: ConsoleNotificationConfig = {},
  nowMs: () => number = () => Date.now(),
): NotificationProvider {
  const sink =
    config.sink ??
    ((entry: Readonly<Record<string, unknown>>) => {
      console.info(JSON.stringify(entry));
    });

  return {
    id: 'console',
    channel: 'console',
    async send(message): Promise<NotificationSendResult> {
      const sentAt = new Date(nowMs()).toISOString();
      const parsed = parseRecipientsStrict(message.to);
      if (!parsed.ok) {
        return {
          ok: false,
          providerId: 'console',
          errorCode: parsed.errorCode,
          errorMessage: parsed.errorMessage,
          sentAt,
        };
      }
      const messageId = `console-${randomUUID()}`;
      sink({
        event: 'notification.console.sent',
        providerId: 'console',
        messageId,
        recipientCount: parsed.recipients.length,
        subject: redactConfigDiagnosticText(message.subject).slice(0, MAX_CONSOLE_PREVIEW_CHARS),
        textPreview: redactConfigDiagnosticText(message.text).slice(0, MAX_CONSOLE_PREVIEW_CHARS),
        ...(message.templateId
          ? {
              templateId: redactConfigDiagnosticText(message.templateId).slice(
                0,
                MAX_CONSOLE_PREVIEW_CHARS,
              ),
            }
          : {}),
        ...(message.metadata ? { metadata: sanitizeMetadataForLog(message.metadata) } : {}),
        sentAt,
      });
      return {
        ok: true,
        providerId: 'console',
        messageId,
        sentAt,
      };
    },
    async verifyConnection() {
      return { ok: true, detail: 'console notification provider ready' };
    },
  };
}

export function createResendNotificationProvider(
  config: NotificationProviderResolveConfig = {},
): NotificationProvider {
  const env = config.env;
  const resendCfg = config.resend;
  const nowMs = config.nowMs ?? (() => Date.now());
  const apiKey = resendCfg?.apiKey?.trim() || readTrimmedEnv(env, 'RESEND_API_KEY');
  const from = resendCfg?.from?.trim() || readTrimmedEnv(env, 'NOTIFICATION_FROM_EMAIL');
  const rawBaseUrl =
    resendCfg?.baseUrl?.trim() || readTrimmedEnv(env, 'RESEND_API_BASE_URL') || DEFAULT_RESEND_BASE_URL;
  const allowInsecureHttp = resendCfg?.allowInsecureHttp === true;
  const allowPrivateNetworkUrls = resendCfg?.allowPrivateNetworkUrls === true;
  const timeoutMs = clampTimeoutMs(resendCfg?.timeoutMs);
  const hasCustomFetch = resendCfg?.fetchImpl !== undefined;
  const fetchImpl = resendCfg?.fetchImpl ?? globalThis.fetch;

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
  const { baseUrl, parsedUrl } = validateResendBaseUrl(
    rawBaseUrl,
    allowInsecureHttp,
    allowPrivateNetworkUrls,
    'RESEND_API_BASE_URL',
  );

  return {
    id: 'resend',
    channel: 'email',
    async send(message, signal): Promise<NotificationSendResult> {
      const sentAt = new Date(nowMs()).toISOString();
      const parsedRecipients = parseRecipientsStrict(message.to);
      if (!parsedRecipients.ok) {
        return {
          ok: false,
          providerId: 'resend',
          errorCode: parsedRecipients.errorCode,
          errorMessage: parsedRecipients.errorMessage,
          sentAt,
        };
      }
      if (CONTROL_CHAR_RE.test(message.subject)) {
        return {
          ok: false,
          providerId: 'resend',
          errorCode: 'INVALID_MESSAGE',
          errorMessage: 'Subject contains forbidden control characters',
          sentAt,
        };
      }
      if (message.idempotencyKey !== undefined && CONTROL_CHAR_RE.test(message.idempotencyKey)) {
        return {
          ok: false,
          providerId: 'resend',
          errorCode: 'INVALID_MESSAGE',
          errorMessage: 'idempotencyKey contains forbidden control characters',
          sentAt,
        };
      }
      if (typeof fetchImpl !== 'function') {
        return {
          ok: false,
          providerId: 'resend',
          errorCode: 'FETCH_UNAVAILABLE',
          errorMessage: 'Fetch implementation is unavailable for resend provider',
          sentAt,
        };
      }

      if (signal?.aborted) {
        return {
          ok: false,
          providerId: 'resend',
          errorCode: 'REQUEST_ABORTED',
          errorMessage: 'Notification request aborted',
          sentAt,
        };
      }
      if (!allowPrivateNetworkUrls && (!hasCustomFetch || resendCfg?.resolveHostname !== undefined)) {
        const hostCheck = await assertResolvedHostSafe(parsedUrl.hostname, {
          allowPrivateNetworkUrls: false,
          ...(resendCfg?.resolveHostname !== undefined
            ? { resolveHostname: resendCfg.resolveHostname }
            : {}),
        });
        if (!hostCheck.ok) {
          return {
            ok: false,
            providerId: 'resend',
            errorCode: 'SSRF_BLOCKED',
            errorMessage: redactWithExplicitSecrets(hostCheck.reason, [apiKey]),
            sentAt,
          };
        }
      }

      const { signal: combinedSignal, cleanup } = createAbortSignalWithTimeout(timeoutMs, signal);
      try {
        const headers: Record<string, string> = {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        };
        if (message.idempotencyKey) {
          headers['idempotency-key'] = message.idempotencyKey;
        }
        const response = await fetchImpl(`${baseUrl}/emails`, {
          method: 'POST',
          headers,
          redirect: 'manual',
          body: JSON.stringify({
            from,
            to: parsedRecipients.recipients,
            subject: message.subject,
            text: message.text,
            ...(message.html !== undefined ? { html: message.html } : {}),
          }),
          signal: combinedSignal,
        });

        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel?.().catch(() => {});
          return {
            ok: false,
            providerId: 'resend',
            errorCode: 'REDIRECT_BLOCKED',
            errorMessage: `Resend API redirect (${response.status}) blocked for security`,
            sentAt,
          };
        }

        const rawBody = await readBoundedResponseText(response, MAX_RESPONSE_BODY_BYTES);
        if (!response.ok) {
          const redacted = redactWithExplicitSecrets(rawBody, [apiKey]).slice(
            0,
            MAX_ERROR_BODY_CHARS,
          );
          return {
            ok: false,
            providerId: 'resend',
            errorCode: `HTTP_${response.status}`,
            errorMessage: redacted
              ? `Resend API error (${response.status}): ${redacted}`
              : `Resend API error (${response.status})`,
            sentAt,
          };
        }

        let messageId: string | undefined;
        try {
          const parsed = JSON.parse(rawBody) as { id?: unknown };
          if (typeof parsed.id === 'string' && parsed.id.trim().length > 0) {
            messageId = parsed.id.trim();
          }
        } catch {
          // Non-JSON 2xx response still counts as accepted.
        }

        return {
          ok: true,
          providerId: 'resend',
          messageId: messageId ?? `resend-${randomUUID()}`,
          sentAt,
        };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          providerId: 'resend',
          errorCode: combinedSignal.aborted ? 'REQUEST_ABORTED' : 'NETWORK_ERROR',
          errorMessage: redactWithExplicitSecrets(rawErr, [apiKey]),
          sentAt,
        };
      } finally {
        cleanup();
      }
    },
    async verifyConnection() {
      return { ok: true, detail: `resend configured (${baseUrl})` };
    },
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

  const transport = smtpCfg.transport;

  return {
    id: 'smtp',
    channel: 'email',
    async send(message, signal): Promise<NotificationSendResult> {
      const sentAt = new Date(nowMs()).toISOString();
      const parsedRecipients = parseRecipientsStrict(message.to);
      if (!parsedRecipients.ok) {
        return {
          ok: false,
          providerId: 'smtp',
          errorCode: parsedRecipients.errorCode,
          errorMessage: parsedRecipients.errorMessage,
          sentAt,
        };
      }
      if (CONTROL_CHAR_RE.test(message.subject)) {
        return {
          ok: false,
          providerId: 'smtp',
          errorCode: 'INVALID_MESSAGE',
          errorMessage: 'Subject contains forbidden control characters',
          sentAt,
        };
      }
      if (message.idempotencyKey !== undefined && CONTROL_CHAR_RE.test(message.idempotencyKey)) {
        return {
          ok: false,
          providerId: 'smtp',
          errorCode: 'INVALID_MESSAGE',
          errorMessage: 'idempotencyKey contains forbidden control characters',
          sentAt,
        };
      }
      if (signal?.aborted) {
        return {
          ok: false,
          providerId: 'smtp',
          errorCode: 'REQUEST_ABORTED',
          errorMessage: 'Notification request aborted',
          sentAt,
        };
      }
      try {
        const result = await transport.sendMail(
          {
            from,
            to: parsedRecipients.recipients,
            subject: message.subject,
            text: message.text,
            ...(message.html !== undefined ? { html: message.html } : {}),
            ...(message.idempotencyKey
              ? { headers: { 'X-Idempotency-Key': message.idempotencyKey } }
              : {}),
          },
          signal,
        );
        return {
          ok: true,
          providerId: 'smtp',
          messageId: result?.messageId ?? `smtp-${randomUUID()}`,
          sentAt,
        };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          providerId: 'smtp',
          errorCode: 'SMTP_SEND_FAILED',
          errorMessage: redactWithExplicitSecrets(rawErr, [authPass]),
          sentAt,
        };
      }
    },
    async verifyConnection() {
      if (typeof transport.verify === 'function') {
        try {
          const ok = await transport.verify();
          return { ok, detail: ok ? `smtp verified (${host}:${port})` : 'smtp verification failed' };
        } catch (err) {
          const rawErr = err instanceof Error ? err.message : String(err);
          return { ok: false, detail: redactWithExplicitSecrets(rawErr, [authPass]) };
        }
      }
      return { ok: true, detail: `smtp configured (${host}:${port})` };
    },
  };
}

function createReportDeliveryBackedNotificationProvider(
  providerId: 'webhook' | 'feishu',
  adapter: ReportDeliveryAdapter,
  options: {
    readonly defaultUrl?: string;
    readonly secret?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly allowPrivateNetworkUrls?: boolean;
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
    readonly nowMs?: () => number;
  },
): NotificationProvider {
  const nowMs = options.nowMs ?? (() => Date.now());
  const timeoutMs = clampTimeoutMs(options.timeoutMs);

  return {
    id: providerId,
    channel: providerId,
    async send(message, signal): Promise<NotificationSendResult> {
      const sentAt = new Date(nowMs()).toISOString();
      if (signal?.aborted) {
        return {
          ok: false,
          providerId,
          errorCode: 'REQUEST_ABORTED',
          errorMessage: 'Notification request aborted',
          sentAt,
        };
      }

      const parsedRecipients = parseRecipientsStrict(message.to, true);
      if (!parsedRecipients.ok) {
        return {
          ok: false,
          providerId,
          errorCode: parsedRecipients.errorCode,
          errorMessage: parsedRecipients.errorMessage,
          sentAt,
        };
      }

      const urls =
        parsedRecipients.recipients.length > 0
          ? parsedRecipients.recipients
          : options.defaultUrl
            ? [options.defaultUrl]
            : [];

      if (urls.length === 0) {
        return {
          ok: false,
          providerId,
          errorCode: 'EMPTY_RECIPIENTS',
          errorMessage: `At least one ${providerId} target URL is required`,
          sentAt,
        };
      }

      const domainId = options.env?.APP_DOMAIN_ID?.trim() || 'platform';
      const payload = buildDeliveryPayloadFromNotification(message, sentAt, domainId);
      const deliveryCtx: ReportDeliveryContext = {
        domainId,
        idempotencyKey: payload.runId,
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        timeoutMs,
        allowPrivateNetworkUrls: options.allowPrivateNetworkUrls === true,
        nowMs,
      };

      for (const url of urls) {
        if (signal?.aborted) {
          return {
            ok: false,
            providerId,
            errorCode: 'REQUEST_ABORTED',
            errorMessage: 'Notification request aborted',
            sentAt,
          };
        }

        // Security invariant: NEVER forward global/default webhook secret or headers
        // to arbitrary caller-supplied URLs in message.to.
        const isConfiguredDefaultUrl = options.defaultUrl !== undefined && url === options.defaultUrl;
        const target: ReportDeliveryTarget = {
          channel: providerId,
          url,
          ...(isConfiguredDefaultUrl && options.secret ? { secret: options.secret } : {}),
          ...(isConfiguredDefaultUrl && options.headers ? { headers: options.headers } : {}),
        };
        const validation = adapter.validateTarget(target, {
          ...(options.env !== undefined ? { env: options.env } : {}),
          allowPrivateNetworkUrls: options.allowPrivateNetworkUrls === true,
        });
        if (!validation.valid) {
          return {
            ok: false,
            providerId,
            errorCode: 'INVALID_TARGET',
            errorMessage: redactWithExplicitSecrets(
              validation.reason ?? `Invalid ${providerId} delivery target`,
              [options.secret],
            ),
            sentAt,
          };
        }

        const result = await adapter.deliver(payload, target, deliveryCtx);
        if (result.status !== 'delivered') {
          return {
            ok: false,
            providerId,
            errorCode: 'DELIVERY_FAILED',
            errorMessage: redactWithExplicitSecrets(
              result.error ?? `${providerId} delivery failed`,
              [options.secret],
            ),
            sentAt,
          };
        }
      }

      return {
        ok: true,
        providerId,
        messageId: `${providerId}-${randomUUID()}`,
        sentAt,
      };
    },
    async verifyConnection() {
      return { ok: true, detail: `${providerId} notification provider ready` };
    },
  };
}

export interface NotificationReportDeliveryBridgeOptions {
  readonly id?: string;
  readonly displayName?: string;
  readonly defaultRecipients?: readonly string[];
  readonly nowMs?: () => number;
}

export function createReportDeliveryAdapterFromNotificationProvider(
  provider: NotificationProvider,
  options: NotificationReportDeliveryBridgeOptions = {},
): ReportDeliveryAdapter {
  const adapterId = options.id ?? provider.id;
  const displayName = options.displayName ?? `Notification (${provider.id})`;
  const defaultRecipients = options.defaultRecipients ?? [];

  const extractRecipientsStrict = (target: ReportDeliveryTarget): ParseRecipientsResult => {
    const raw = target.recipient ?? target.url;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      if (CONTROL_CHAR_RE.test(raw)) {
        return {
          ok: false,
          errorCode: 'INVALID_RECIPIENTS',
          errorMessage: `Notification delivery channel "${adapterId}" recipient contains forbidden control characters`,
        };
      }
      return parseRecipientsStrict(raw.split(','));
    }
    return parseRecipientsStrict(defaultRecipients);
  };

  const validateTarget = (target: ReportDeliveryTarget): ReportDeliveryValidationResult => {
    const parsed = extractRecipientsStrict(target);
    if (!parsed.ok) {
      return {
        valid: false,
        reason:
          parsed.errorCode === 'EMPTY_RECIPIENTS'
            ? `Notification delivery channel "${adapterId}" requires at least one recipient`
            : parsed.errorMessage,
      };
    }
    if (provider.channel === 'email') {
      const invalid = parsed.recipients.find((addr) => !SIMPLE_EMAIL_RE.test(addr));
      if (invalid) {
        return {
          valid: false,
          reason: `Invalid email recipient for notification channel "${adapterId}"`,
        };
      }
    }
    return { valid: true };
  };

  return {
    id: adapterId,
    displayName,
    validateTarget,
    async deliver(
      payload: ReportDeliveryPayload,
      target: ReportDeliveryTarget,
      ctx: ReportDeliveryContext,
    ): Promise<ReportDeliveryResult> {
      const nowFn = ctx.nowMs ?? options.nowMs ?? (() => Date.now());
      const validation = validateTarget(target);
      if (!validation.valid) {
        return {
          channel: adapterId,
          status: 'failed',
          deliveredAt: new Date(nowFn()).toISOString(),
          endpointSanitized: null,
          error: redactConfigDiagnosticText(
            validation.reason ?? `Invalid target for notification channel "${adapterId}"`,
          ),
        };
      }

      const parsedRecipients = extractRecipientsStrict(target);
      if (!parsedRecipients.ok) {
        return {
          channel: adapterId,
          status: 'failed',
          deliveredAt: new Date(nowFn()).toISOString(),
          endpointSanitized: null,
          error: parsedRecipients.errorMessage,
        };
      }

      if (ctx.dryRun === true) {
        return {
          channel: adapterId,
          status: 'skipped',
          deliveredAt: new Date(nowFn()).toISOString(),
          endpointSanitized: null,
          details: {
            dryRun: true,
            recipientCount: parsedRecipients.recipients.length,
          },
        };
      }

      const timeoutBridge =
        ctx.timeoutMs !== undefined
          ? createAbortSignalWithTimeout(clampTimeoutMs(ctx.timeoutMs))
          : undefined;
      try {
        const subject = payload.analysis?.title || payload.routine.name;
        const text = payload.analysis?.markdown || payload.summary;
        const result = await provider.send(
          {
            idempotencyKey: ctx.idempotencyKey || payload.runId,
            to: parsedRecipients.recipients,
            subject,
            text,
            metadata: {
              domainId: ctx.domainId || payload.routine.domainId,
              routineId: payload.routine.id,
              runId: payload.runId,
            },
          },
          timeoutBridge?.signal,
        );
        if (!result.ok) {
          return {
            channel: adapterId,
            status: 'failed',
            deliveredAt: result.sentAt,
            endpointSanitized: null,
            error: redactConfigDiagnosticText(
              result.errorMessage ?? `Notification provider "${provider.id}" failed`,
            ),
          };
        }
        return {
          channel: adapterId,
          status: 'delivered',
          deliveredAt: result.sentAt,
          messageId: result.messageId ?? null,
          endpointSanitized: null,
        };
      } catch (err) {
        return {
          channel: adapterId,
          status: 'failed',
          deliveredAt: new Date(nowFn()).toISOString(),
          endpointSanitized: null,
          error: redactConfigDiagnosticText(err instanceof Error ? err.message : String(err)),
        };
      } finally {
        timeoutBridge?.cleanup();
      }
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
      const adapter = createWebhookReportDeliveryAdapter(wh?.adapterOptions);
      return createReportDeliveryBackedNotificationProvider('webhook', adapter, {
        defaultUrl: wh?.url ?? readTrimmedEnv(config.env, 'NOTIFICATION_WEBHOOK_URL'),
        secret: wh?.secret ?? readTrimmedEnv(config.env, 'NOTIFICATION_WEBHOOK_SECRET'),
        headers: wh?.headers,
        env: config.env,
        allowPrivateNetworkUrls: wh?.allowPrivateNetworkUrls,
        timeoutMs: wh?.timeoutMs,
        fetchImpl: wh?.fetchImpl,
        nowMs: config.nowMs,
      });
    });
    registry.register('feishu', (config) => {
      const fs = config.feishu;
      const adapter = createFeishuReportDeliveryAdapter(fs?.adapterOptions);
      return createReportDeliveryBackedNotificationProvider('feishu', adapter, {
        defaultUrl: fs?.webhookUrl ?? readTrimmedEnv(config.env, 'NOTIFICATION_FEISHU_WEBHOOK_URL'),
        secret: fs?.secret ?? readTrimmedEnv(config.env, 'NOTIFICATION_FEISHU_WEBHOOK_SECRET'),
        env: config.env,
        allowPrivateNetworkUrls: fs?.allowPrivateNetworkUrls,
        timeoutMs: fs?.timeoutMs,
        fetchImpl: fs?.fetchImpl,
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
