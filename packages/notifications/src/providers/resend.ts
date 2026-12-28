import {
  isValidMailboxAddress,
  sanitizeEmailCustomHeaders,
  validateEmailRecipients,
  validateEmailSubject,
} from '../email-validation.ts';
import { extractNotificationSecrets, redactNotificationSecrets } from '../redaction.ts';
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
  validateNotificationUrl,
} from '../ssrf.ts';
import type {
  NotificationConnectionStatus,
  NotificationMessage,
  NotificationProvider,
  NotificationRuntimeHooks,
  NotificationSendResult,
} from '../types.ts';

export const DEFAULT_RESEND_BASE_URL = 'https://api.resend.com';

export interface ResendNotificationProviderOptions extends NotificationRuntimeHooks {
  readonly apiKey?: string;
  readonly from?: string;
  readonly baseUrl?: string;
}

function isSafeIdempotencyKey(key: string): boolean {
  return key.length > 0 && key.length <= 256 && !hasControlChars(key);
}

export function createResendNotificationProvider(
  options: ResendNotificationProviderOptions = {},
): NotificationProvider {
  const apiKey = options.apiKey?.trim();
  const defaultFrom = options.from?.trim();
  const rawBaseUrl = (options.baseUrl?.trim() || DEFAULT_RESEND_BASE_URL).replace(/\/+$/, '');
  const allowPrivate = options.allowPrivateNetworkUrls === true;
  const timeoutMs = normalizeNotificationTimeoutMs(options.timeoutMs);
  const nowFn = options.nowMs ?? (() => Date.now());

  const resolveEndpointUrl = (pathSegment: string) => {
    const baseCheck = validateNotificationUrl(rawBaseUrl, {
      allowPrivateNetworkUrls: allowPrivate,
      requireHttps: !allowPrivate,
      disallowQueryOrHash: true,
    });
    if (!baseCheck.ok) {
      return baseCheck;
    }
    const baseOriginPath = `${baseCheck.url.origin}${baseCheck.url.pathname.replace(/\/+$/, '')}/`;
    const targetUrl = new URL(pathSegment.replace(/^\/+/, ''), baseOriginPath);
    return {
      ok: true as const,
      url: targetUrl,
      sanitized: `${baseCheck.url.origin}${targetUrl.pathname}`,
    };
  };

  return {
    id: 'resend',
    channel: 'email',
    async send(
      message: NotificationMessage,
      signal?: AbortSignal,
    ): Promise<NotificationSendResult> {
      const sentAt = new Date(nowFn()).toISOString();
      const secretsToRedact = extractNotificationSecrets(undefined, apiKey, message.headers);

      if (signal?.aborted) {
        return {
          ok: false,
          providerId: 'resend',
          channel: 'email',
          attempts: 0,
          errorCode: 'ABORTED',
          errorMessage: 'Notification request aborted',
          sentAt,
        };
      }
      if (!apiKey || hasControlChars(apiKey)) {
        return {
          ok: false,
          providerId: 'resend',
          channel: 'email',
          attempts: 0,
          errorCode: 'INVALID_CONFIG',
          errorMessage: 'Resend provider requires a valid apiKey (RESEND_API_KEY)',
          sentAt,
        };
      }

      const from = (message.from?.trim() || defaultFrom || '').trim();
      if (!from || !isValidMailboxAddress(from)) {
        return {
          ok: false,
          providerId: 'resend',
          channel: 'email',
          attempts: 0,
          errorCode: 'INVALID_CONFIG',
          errorMessage: 'Resend provider requires a valid "from" address (NOTIFICATION_FROM_EMAIL)',
          sentAt,
        };
      }

      const toCheck = validateEmailRecipients(message.to, 'to', { required: true });
      if (!toCheck.ok) {
        return {
          ok: false,
          providerId: 'resend',
          channel: 'email',
          attempts: 0,
          errorCode: 'INVALID_RECIPIENT',
          errorMessage: redactNotificationSecrets(toCheck.reason, secretsToRedact),
          sentAt,
        };
      }
      const ccCheck = validateEmailRecipients(message.cc, 'cc');
      if (!ccCheck.ok) {
        return {
          ok: false,
          providerId: 'resend',
          channel: 'email',
          attempts: 0,
          errorCode: 'INVALID_RECIPIENT',
          errorMessage: redactNotificationSecrets(ccCheck.reason, secretsToRedact),
          sentAt,
        };
      }
      const bccCheck = validateEmailRecipients(message.bcc, 'bcc');
      if (!bccCheck.ok) {
        return {
          ok: false,
          providerId: 'resend',
          channel: 'email',
          attempts: 0,
          errorCode: 'INVALID_RECIPIENT',
          errorMessage: redactNotificationSecrets(bccCheck.reason, secretsToRedact),
          sentAt,
        };
      }
      if (message.replyTo && !isValidMailboxAddress(message.replyTo)) {
        return {
          ok: false,
          providerId: 'resend',
          channel: 'email',
          attempts: 0,
          errorCode: 'INVALID_RECIPIENT',
          errorMessage: 'Invalid email address in replyTo',
          sentAt,
        };
      }

      const subjectCheck = validateEmailSubject(message.subject);
      if (!subjectCheck.ok) {
        return {
          ok: false,
          providerId: 'resend',
          channel: 'email',
          attempts: 0,
          errorCode: 'INVALID_MESSAGE',
          errorMessage: subjectCheck.reason,
          sentAt,
        };
      }

      const headerCheck = sanitizeEmailCustomHeaders(message.headers);
      if (!headerCheck.ok) {
        return {
          ok: false,
          providerId: 'resend',
          channel: 'email',
          attempts: 0,
          errorCode: 'INVALID_HEADERS',
          errorMessage: redactNotificationSecrets(headerCheck.reason, secretsToRedact),
          sentAt,
        };
      }

      if (message.idempotencyKey !== undefined && !isSafeIdempotencyKey(message.idempotencyKey)) {
        return {
          ok: false,
          providerId: 'resend',
          channel: 'email',
          attempts: 0,
          errorCode: 'INVALID_MESSAGE',
          errorMessage: 'Invalid idempotencyKey header value',
          sentAt,
        };
      }

      const endpoint = resolveEndpointUrl('/emails');
      if (!endpoint.ok) {
        return {
          ok: false,
          providerId: 'resend',
          channel: 'email',
          attempts: 0,
          errorCode: 'SSRF_BLOCKED',
          errorMessage: redactNotificationSecrets(endpoint.reason, secretsToRedact),
          sentAt,
        };
      }

      let pinnedAddresses: readonly string[] | undefined;
      if (!allowPrivate) {
        const dnsCheck = await assertResolvedHostSafe(endpoint.url.hostname, {
          allowPrivateNetworkUrls: allowPrivate,
          ...(options.resolveHostname ? { resolveHostname: options.resolveHostname } : {}),
        });
        if (!dnsCheck.ok) {
          return {
            ok: false,
            providerId: 'resend',
            channel: 'email',
            attempts: 0,
            endpointSanitized: endpoint.sanitized,
            errorCode: 'SSRF_BLOCKED',
            errorMessage: redactNotificationSecrets(dnsCheck.reason, secretsToRedact),
            sentAt,
          };
        }
        pinnedAddresses = dnsCheck.addresses;
      }

      const payload: Record<string, unknown> = {
        from,
        to: toCheck.addresses,
        subject: subjectCheck.subject,
        text: message.text,
      };
      if (message.html !== undefined) {
        payload.html = message.html;
      }
      if (ccCheck.addresses.length > 0) {
        payload.cc = ccCheck.addresses;
      }
      if (bccCheck.addresses.length > 0) {
        payload.bcc = bccCheck.addresses;
      }
      if (message.replyTo) {
        payload.reply_to = message.replyTo.trim();
      }
      if (Object.keys(headerCheck.headers).length > 0) {
        payload.headers = headerCheck.headers;
      }
      if (message.metadata && Object.keys(message.metadata).length > 0) {
        payload.tags = Object.entries(message.metadata)
          .slice(0, 16)
          .map(([name, value]) => ({ name, value }));
      }

      const requestHeaders: Record<string, string> = {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${apiKey}`,
      };
      if (message.idempotencyKey) {
        requestHeaders['idempotency-key'] = message.idempotencyKey;
      }

      const rawBody = JSON.stringify(payload);
      const { value, attempts } = await executeWithRetry<NotificationSendResult>(
        options.retry,
        signal,
        async () => {
          try {
            const response = await requestHttpBounded({
              method: 'POST',
              url: endpoint.url,
              headers: requestHeaders,
              body: rawBody,
              timeoutMs,
              allowPrivateNetworkUrls: allowPrivate,
              ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
              ...(pinnedAddresses ? { pinnedAddresses } : {}),
              ...(signal ? { signal } : {}),
              nowMs: nowFn,
            });
            if (!response.ok) {
              // Redact before truncating so secrets straddling the preview boundary cannot leak.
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
                  providerId: 'resend',
                  channel: 'email',
                  statusCode: response.status,
                  endpointSanitized: endpoint.sanitized,
                  errorCode: `HTTP_${response.status}`,
                  errorMessage: `Resend HTTP ${response.status} from ${endpoint.sanitized}${preview ? `: ${preview}` : ''}`,
                  sentAt: new Date(nowFn()).toISOString(),
                },
              };
            }

            let messageId: string | undefined;
            if (response.bodyText.trim().length > 0) {
              try {
                const parsed: unknown = JSON.parse(response.bodyText);
                if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  const idVal = (parsed as Record<string, unknown>).id;
                  if (typeof idVal === 'string' && idVal.trim().length > 0) {
                    messageId = idVal.trim();
                  }
                }
              } catch {
                // Non-JSON 2xx response tolerated.
              }
            }

            return {
              retryable: false,
              value: {
                ok: true,
                providerId: 'resend',
                channel: 'email',
                statusCode: response.status,
                ...(messageId ? { messageId } : {}),
                endpointSanitized: endpoint.sanitized,
                sentAt: new Date(nowFn()).toISOString(),
              },
            };
          } catch (err) {
            const rawErr = err instanceof Error ? err.message : String(err);
            return {
              retryable: isRetryableNetworkError(err),
              value: {
                ok: false,
                providerId: 'resend',
                channel: 'email',
                endpointSanitized: endpoint.sanitized,
                errorCode: isAbortError(err) ? 'ABORTED' : 'NETWORK_ERROR',
                errorMessage: `Resend delivery failed for ${endpoint.sanitized}: ${redactNotificationSecrets(rawErr, secretsToRedact)}`,
                sentAt: new Date(nowFn()).toISOString(),
              },
            };
          }
        },
      );

      return { ...value, attempts };
    },

    async verifyConnection(): Promise<NotificationConnectionStatus> {
      const secretsToRedact = extractNotificationSecrets(undefined, apiKey);
      if (!apiKey || hasControlChars(apiKey)) {
        return { ok: false, detail: 'Resend apiKey (RESEND_API_KEY) is missing or invalid' };
      }
      if (!defaultFrom || !isValidMailboxAddress(defaultFrom)) {
        return {
          ok: false,
          detail: 'Resend default "from" address (NOTIFICATION_FROM_EMAIL) is missing or invalid',
        };
      }
      const endpoint = resolveEndpointUrl('/domains');
      if (!endpoint.ok) {
        return { ok: false, detail: redactNotificationSecrets(endpoint.reason, secretsToRedact) };
      }
      let pinnedAddresses: readonly string[] | undefined;
      if (!allowPrivate) {
        const dnsCheck = await assertResolvedHostSafe(endpoint.url.hostname, {
          allowPrivateNetworkUrls: allowPrivate,
          ...(options.resolveHostname ? { resolveHostname: options.resolveHostname } : {}),
        });
        if (!dnsCheck.ok) {
          return {
            ok: false,
            detail: redactNotificationSecrets(dnsCheck.reason, secretsToRedact),
          };
        }
        pinnedAddresses = dnsCheck.addresses;
      }
      try {
        const resp = await requestHttpBounded({
          method: 'GET',
          url: endpoint.url,
          headers: {
            authorization: `Bearer ${apiKey}`,
          },
          timeoutMs,
          allowPrivateNetworkUrls: allowPrivate,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(pinnedAddresses ? { pinnedAddresses } : {}),
          nowMs: nowFn,
        });
        if (!resp.ok) {
          const preview = redactNotificationSecrets(resp.bodyText, secretsToRedact).slice(
            0,
            MAX_ERROR_BODY_PREVIEW_CHARS,
          );
          return {
            ok: false,
            detail: `Resend verification failed (HTTP ${resp.status})${preview ? `: ${preview}` : ''}`,
          };
        }
        return { ok: true, detail: `Resend API reachable at ${endpoint.sanitized}` };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          detail: `Resend verification failed: ${redactNotificationSecrets(rawErr, secretsToRedact)}`,
        };
      }
    },
  };
}
