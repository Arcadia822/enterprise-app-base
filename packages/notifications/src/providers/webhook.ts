import { createHmac } from 'node:crypto';
import {
  extractNotificationSecrets,
  redactNotificationSecrets,
  sanitizeNotificationUrl,
} from '../redaction.ts';
import {
  executeWithRetry,
  isAbortError,
  isRetryableHttpStatus,
  isRetryableNetworkError,
} from '../retry.ts';
import {
  assertResolvedHostSafe,
  hasControlChars,
  MAX_ERROR_BODY_PREVIEW_CHARS,
  normalizeNotificationTimeoutMs,
  requestHttpBounded,
  sanitizeNotificationHeaders,
  validateNotificationUrl,
  validateProtocolHeaderName,
} from '../ssrf.ts';
import type {
  NotificationConnectionStatus,
  NotificationMessage,
  NotificationProvider,
  NotificationRuntimeHooks,
  NotificationSendResult,
} from '../types.ts';

const DEFAULT_SIGNATURE_HEADER = 'x-notification-signature-256';
const DEFAULT_TIMESTAMP_HEADER = 'x-notification-timestamp';
const DEFAULT_IDEMPOTENCY_HEADER = 'x-notification-idempotency-key';

export interface WebhookNotificationProviderOptions extends NotificationRuntimeHooks {
  readonly defaultUrl?: string;
  readonly defaultSecret?: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly signatureHeader?: string;
  readonly timestampHeader?: string;
  readonly idempotencyHeader?: string;
  /** Enforce https: scheme. Defaults to `!allowPrivateNetworkUrls` (true for public endpoints). */
  readonly requireHttps?: boolean;
}

export function computeNotificationWebhookSignature(
  secret: string,
  timestampSec: string,
  rawBody: string,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

function isUrlLike(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim());
}

export function createWebhookNotificationProvider(
  options: WebhookNotificationProviderOptions = {},
): NotificationProvider {
  const signatureHeader = validateProtocolHeaderName(
    options.signatureHeader ?? '',
    DEFAULT_SIGNATURE_HEADER,
    'signatureHeader',
  );
  const timestampHeader = validateProtocolHeaderName(
    options.timestampHeader ?? '',
    DEFAULT_TIMESTAMP_HEADER,
    'timestampHeader',
  );
  const idempotencyHeader = validateProtocolHeaderName(
    options.idempotencyHeader ?? '',
    DEFAULT_IDEMPOTENCY_HEADER,
    'idempotencyHeader',
  );
  // Reserve BOTH configured and default protocol headers to prevent spoofing when customized.
  const reservedProtocolHeaders = new Set<string>([
    'content-type',
    DEFAULT_SIGNATURE_HEADER,
    DEFAULT_TIMESTAMP_HEADER,
    DEFAULT_IDEMPOTENCY_HEADER,
    signatureHeader,
    timestampHeader,
    idempotencyHeader,
  ]);

  const allowPrivate = options.allowPrivateNetworkUrls === true;
  const requireHttps = options.requireHttps ?? !allowPrivate;
  const timeoutMs = normalizeNotificationTimeoutMs(options.timeoutMs);
  const nowFn = options.nowMs ?? (() => Date.now());

  const resolveEndpoint = (
    message: NotificationMessage,
  ): {
    readonly url?: string;
    readonly secret?: string;
    readonly useDefaultHeaders: boolean;
    readonly recipients: readonly string[];
    readonly error?: string;
  } => {
    const trimmedTargets = message.to.map((t) => t.trim()).filter((t) => t.length > 0);
    const urlTargets = trimmedTargets.filter(isUrlLike);

    if (urlTargets.length > 1) {
      return {
        useDefaultHeaders: false,
        recipients: [],
        error: 'Webhook provider accepts at most one explicit target URL per message',
      };
    }
    if (urlTargets.length === 1) {
      return {
        url: urlTargets[0],
        // Never attach global defaultSecret or defaultHeaders to a caller-supplied URL in message.to.
        secret: undefined,
        useDefaultHeaders: false,
        recipients: trimmedTargets.filter((t) => !isUrlLike(t)),
      };
    }
    if (options.defaultUrl?.trim()) {
      return {
        url: options.defaultUrl.trim(),
        secret: options.defaultSecret?.trim() || undefined,
        useDefaultHeaders: true,
        recipients: trimmedTargets,
      };
    }
    return {
      useDefaultHeaders: false,
      recipients: trimmedTargets,
      error: 'Webhook notification requires a target http(s) URL in message.to or defaultUrl',
    };
  };

  return {
    id: 'webhook',
    channel: 'webhook',
    async send(
      message: NotificationMessage,
      signal?: AbortSignal,
    ): Promise<NotificationSendResult> {
      const nowMs = nowFn();
      const sentAt = new Date(nowMs).toISOString();

      if (signal?.aborted) {
        return {
          ok: false,
          providerId: 'webhook',
          channel: 'webhook',
          attempts: 0,
          errorCode: 'ABORTED',
          errorMessage: 'Notification request aborted',
          sentAt,
        };
      }

      const endpoint = resolveEndpoint(message);
      const effectiveDefaultHeaders = endpoint.useDefaultHeaders
        ? options.defaultHeaders
        : undefined;
      const mergedRawHeaders = {
        ...effectiveDefaultHeaders,
        ...message.headers,
      };
      const secretsToRedact = extractNotificationSecrets(
        endpoint.url,
        endpoint.secret,
        mergedRawHeaders,
      );

      if (endpoint.error || !endpoint.url) {
        return {
          ok: false,
          providerId: 'webhook',
          channel: 'webhook',
          attempts: 0,
          endpointSanitized: null,
          errorCode: 'INVALID_TARGET',
          errorMessage: redactNotificationSecrets(
            endpoint.error ?? 'Webhook target URL missing',
            secretsToRedact,
          ),
          sentAt,
        };
      }

      const urlCheck = validateNotificationUrl(endpoint.url, {
        allowPrivateNetworkUrls: allowPrivate,
        requireHttps,
      });
      if (!urlCheck.ok) {
        return {
          ok: false,
          providerId: 'webhook',
          channel: 'webhook',
          attempts: 0,
          endpointSanitized: sanitizeNotificationUrl(endpoint.url),
          errorCode: 'SSRF_BLOCKED',
          errorMessage: redactNotificationSecrets(urlCheck.reason, secretsToRedact),
          sentAt,
        };
      }

      const defaultHeaderCheck = sanitizeNotificationHeaders(
        effectiveDefaultHeaders,
        reservedProtocolHeaders,
      );
      if (!defaultHeaderCheck.ok) {
        return {
          ok: false,
          providerId: 'webhook',
          channel: 'webhook',
          attempts: 0,
          endpointSanitized: urlCheck.sanitized,
          errorCode: 'INVALID_HEADERS',
          errorMessage: redactNotificationSecrets(defaultHeaderCheck.reason, secretsToRedact),
          sentAt,
        };
      }

      const messageHeaderCheck = sanitizeNotificationHeaders(
        message.headers,
        reservedProtocolHeaders,
      );
      if (!messageHeaderCheck.ok) {
        return {
          ok: false,
          providerId: 'webhook',
          channel: 'webhook',
          attempts: 0,
          endpointSanitized: urlCheck.sanitized,
          errorCode: 'INVALID_HEADERS',
          errorMessage: redactNotificationSecrets(messageHeaderCheck.reason, secretsToRedact),
          sentAt,
        };
      }

      if (
        message.idempotencyKey !== undefined &&
        (message.idempotencyKey.length === 0 ||
          message.idempotencyKey.length > 256 ||
          hasControlChars(message.idempotencyKey))
      ) {
        return {
          ok: false,
          providerId: 'webhook',
          channel: 'webhook',
          attempts: 0,
          endpointSanitized: urlCheck.sanitized,
          errorCode: 'INVALID_MESSAGE',
          errorMessage: 'Invalid idempotencyKey header value',
          sentAt,
        };
      }

      let pinnedAddresses: readonly string[] | undefined;
      if (!allowPrivate) {
        const dnsCheck = await assertResolvedHostSafe(urlCheck.url.hostname, {
          allowPrivateNetworkUrls: allowPrivate,
          ...(options.resolveHostname ? { resolveHostname: options.resolveHostname } : {}),
        });
        if (!dnsCheck.ok) {
          return {
            ok: false,
            providerId: 'webhook',
            channel: 'webhook',
            attempts: 0,
            endpointSanitized: urlCheck.sanitized,
            errorCode: 'SSRF_BLOCKED',
            errorMessage: redactNotificationSecrets(dnsCheck.reason, secretsToRedact),
            sentAt,
          };
        }
        pinnedAddresses = dnsCheck.addresses;
      }

      const bodyObj: Record<string, unknown> = {
        event: 'notification.sent',
        ...(message.idempotencyKey ? { idempotencyKey: message.idempotencyKey } : {}),
        ...(message.from ? { from: message.from } : {}),
        ...(endpoint.recipients.length > 0 ? { recipients: endpoint.recipients } : {}),
        subject: message.subject,
        text: message.text,
        ...(message.html !== undefined ? { html: message.html } : {}),
        ...(message.templateId ? { templateId: message.templateId } : {}),
        ...(message.templateVars ? { templateVars: message.templateVars } : {}),
        ...(message.metadata ? { metadata: message.metadata } : {}),
        sentAt,
      };
      const rawBody = JSON.stringify(bodyObj);

      const { value, attempts } = await executeWithRetry<NotificationSendResult>(
        options.retry,
        signal,
        async () => {
          const attemptNowMs = nowFn();
          const timestampSec = String(Math.floor(attemptNowMs / 1000));
          const headers: Record<string, string> = {
            ...defaultHeaderCheck.headers,
            ...messageHeaderCheck.headers,
            'content-type': 'application/json; charset=utf-8',
            [timestampHeader]: timestampSec,
          };
          if (message.idempotencyKey) {
            headers[idempotencyHeader] = message.idempotencyKey;
          }
          if (endpoint.secret) {
            headers[signatureHeader] = computeNotificationWebhookSignature(
              endpoint.secret,
              timestampSec,
              rawBody,
            );
          }

          try {
            const response = await requestHttpBounded({
              method: 'POST',
              url: urlCheck.url,
              headers,
              body: rawBody,
              timeoutMs,
              allowPrivateNetworkUrls: allowPrivate,
              ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
              ...(pinnedAddresses ? { pinnedAddresses } : {}),
              ...(signal ? { signal } : {}),
              nowMs: nowFn,
            });
            if (!response.ok) {
              const preview = redactNotificationSecrets(response.bodyText, secretsToRedact).slice(
                0,
                MAX_ERROR_BODY_PREVIEW_CHARS,
              );
              return {
                retryable: isRetryableHttpStatus(response.status),
                ...(response.retryAfterMs !== undefined
                  ? { retryAfterMs: response.retryAfterMs }
                  : {}),
                value: {
                  ok: false,
                  providerId: 'webhook',
                  channel: 'webhook',
                  statusCode: response.status,
                  endpointSanitized: urlCheck.sanitized,
                  errorCode: `HTTP_${response.status}`,
                  errorMessage: `Webhook HTTP ${response.status} from ${urlCheck.sanitized}${preview ? `: ${preview}` : ''}`,
                  sentAt: new Date(nowFn()).toISOString(),
                },
              };
            }

            let messageId: string | undefined;
            if (response.bodyText.trim().length > 0) {
              try {
                const parsed: unknown = JSON.parse(response.bodyText);
                if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  const rec = parsed as Record<string, unknown>;
                  if (typeof rec.messageId === 'string' && rec.messageId.trim()) {
                    messageId = rec.messageId.trim();
                  } else if (typeof rec.id === 'string' && rec.id.trim()) {
                    messageId = rec.id.trim();
                  }
                }
              } catch {
                // Non-JSON 2xx response is valid for generic webhooks.
              }
            }

            return {
              retryable: false,
              value: {
                ok: true,
                providerId: 'webhook',
                channel: 'webhook',
                statusCode: response.status,
                ...(messageId ? { messageId } : {}),
                endpointSanitized: urlCheck.sanitized,
                sentAt: new Date(nowFn()).toISOString(),
                details: { signed: Boolean(endpoint.secret) },
              },
            };
          } catch (err) {
            const rawErr = err instanceof Error ? err.message : String(err);
            return {
              retryable: isRetryableNetworkError(err),
              value: {
                ok: false,
                providerId: 'webhook',
                channel: 'webhook',
                endpointSanitized: urlCheck.sanitized,
                errorCode: isAbortError(err) ? 'ABORTED' : 'NETWORK_ERROR',
                errorMessage: `Webhook delivery failed for ${urlCheck.sanitized}: ${redactNotificationSecrets(rawErr, secretsToRedact)}`,
                sentAt: new Date(nowFn()).toISOString(),
              },
            };
          }
        },
      );

      return { ...value, attempts };
    },

    async verifyConnection(): Promise<NotificationConnectionStatus> {
      const defaultUrl = options.defaultUrl?.trim();
      if (!defaultUrl) {
        return { ok: false, detail: 'Webhook defaultUrl is not configured' };
      }
      const secretsToRedact = extractNotificationSecrets(
        defaultUrl,
        options.defaultSecret,
        options.defaultHeaders,
      );
      const urlCheck = validateNotificationUrl(defaultUrl, {
        allowPrivateNetworkUrls: allowPrivate,
        requireHttps,
      });
      if (!urlCheck.ok) {
        return { ok: false, detail: redactNotificationSecrets(urlCheck.reason, secretsToRedact) };
      }
      const headerCheck = sanitizeNotificationHeaders(
        options.defaultHeaders,
        reservedProtocolHeaders,
      );
      if (!headerCheck.ok) {
        return {
          ok: false,
          detail: redactNotificationSecrets(headerCheck.reason, secretsToRedact),
        };
      }
      if (!allowPrivate) {
        const dnsCheck = await assertResolvedHostSafe(urlCheck.url.hostname, {
          allowPrivateNetworkUrls: allowPrivate,
          ...(options.resolveHostname ? { resolveHostname: options.resolveHostname } : {}),
        });
        if (!dnsCheck.ok) {
          return { ok: false, detail: redactNotificationSecrets(dnsCheck.reason, secretsToRedact) };
        }
      }
      return {
        ok: true,
        detail: `Webhook endpoint validated (${urlCheck.sanitized})`,
      };
    },
  };
}
