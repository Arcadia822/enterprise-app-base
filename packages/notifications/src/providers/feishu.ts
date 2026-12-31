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
  MAX_ERROR_BODY_PREVIEW_CHARS,
  normalizeNotificationTimeoutMs,
  requestHttpBounded,
  validateNotificationUrl,
  type ValidateNotificationUrlResult,
} from '../ssrf.ts';
import type {
  NotificationConnectionStatus,
  NotificationMessage,
  NotificationProvider,
  NotificationRuntimeHooks,
  NotificationSendResult,
} from '../types.ts';

const TRUSTED_FEISHU_WEBHOOK_HOSTS = new Set(['open.feishu.cn', 'open.larksuite.com']);
const RETRYABLE_FEISHU_CODES = new Set([11232, 99991400]);

export interface FeishuNotificationProviderOptions extends NotificationRuntimeHooks {
  readonly defaultWebhookUrl?: string;
  readonly defaultWebhookSecret?: string;
  readonly allowCustomWebhookHosts?: boolean;
}

export function isTrustedFeishuNotificationWebhookUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '' &&
    TRUSTED_FEISHU_WEBHOOK_HOSTS.has(url.hostname.toLowerCase()) &&
    /^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+$/.test(url.pathname)
  );
}

export function signFeishuNotificationWebhook(timestampSec: string, secret: string): string {
  const stringToSign = `${timestampSec}\n${secret}`;
  return createHmac('sha256', stringToSign).update('').digest('base64');
}

export function buildFeishuNotificationCard(
  message: NotificationMessage,
): Readonly<Record<string, unknown>> {
  const title = message.subject.trim().slice(0, 120) || 'Notification';
  const content = message.text.trim().slice(0, 4000) || title;
  const template = message.metadata?.severity === 'error' ? 'red' : 'blue';

  return {
    config: {
      wide_screen_mode: true,
    },
    header: {
      template,
      title: {
        tag: 'plain_text',
        content: title,
      },
    },
    elements: [
      {
        tag: 'markdown',
        content,
      },
    ],
  };
}

function parseFeishuResponseCode(
  rec: Record<string, unknown>,
):
  | { readonly valid: true; readonly code: number; readonly msg?: string }
  | { readonly valid: false } {
  const hasCode = Object.hasOwn(rec, 'code') && rec.code !== undefined;
  const hasStatusCode = Object.hasOwn(rec, 'StatusCode') && rec.StatusCode !== undefined;
  const rawCode = hasCode ? rec.code : hasStatusCode ? rec.StatusCode : undefined;

  if (rawCode === undefined) {
    return { valid: false };
  }
  let numericCode: number | null = null;
  if (typeof rawCode === 'number' && Number.isInteger(rawCode)) {
    numericCode = rawCode;
  } else if (typeof rawCode === 'string' && /^-?\d+$/.test(rawCode.trim())) {
    numericCode = Number.parseInt(rawCode.trim(), 10);
  }
  if (numericCode === null) {
    return { valid: false };
  }
  const msg =
    typeof rec.msg === 'string'
      ? rec.msg
      : typeof rec.StatusMessage === 'string'
        ? rec.StatusMessage
        : undefined;
  return { valid: true, code: numericCode, ...(msg ? { msg } : {}) };
}

export function createFeishuNotificationProvider(
  options: FeishuNotificationProviderOptions = {},
): NotificationProvider {
  const allowPrivate = options.allowPrivateNetworkUrls === true;
  const allowCustomHosts = options.allowCustomWebhookHosts === true;
  const timeoutMs = normalizeNotificationTimeoutMs(options.timeoutMs);
  const nowFn = options.nowMs ?? (() => Date.now());

  const validateFeishuUrl = (rawUrl: string): ValidateNotificationUrlResult => {
    const urlCheck = validateNotificationUrl(rawUrl, {
      allowPrivateNetworkUrls: allowPrivate,
      requireHttps: !allowPrivate,
    });
    if (!urlCheck.ok) {
      return urlCheck;
    }
    if (
      !allowPrivate &&
      !allowCustomHosts &&
      !isTrustedFeishuNotificationWebhookUrl(urlCheck.url)
    ) {
      return {
        ok: false,
        reason:
          'Feishu webhook URL must target https://open.feishu.cn/open-apis/bot/v2/hook/... or https://open.larksuite.com/open-apis/bot/v2/hook/...',
      };
    }
    return urlCheck;
  };

  const resolveEndpoint = (
    message: NotificationMessage,
  ): { readonly url?: string; readonly secret?: string; readonly error?: string } => {
    const trimmedTargets = message.to.map((t) => t.trim()).filter((t) => t.length > 0);
    const urlTargets = trimmedTargets.filter((t) => /^[a-z][a-z0-9+.-]*:\/\//i.test(t));
    const nonUrlTargets = trimmedTargets.filter((t) => !/^[a-z][a-z0-9+.-]*:\/\//i.test(t));

    if (nonUrlTargets.length > 0) {
      return {
        error:
          'Feishu webhook provider requires only an https:// webhook URL in message.to (non-URL recipients are not supported)',
      };
    }
    if (urlTargets.length > 1) {
      return {
        error: 'Feishu provider accepts at most one explicit webhook URL per message',
      };
    }
    if (urlTargets.length === 1) {
      return {
        url: urlTargets[0],
        // Never attach default webhook secret to a caller-supplied URL.
        secret: undefined,
      };
    }
    if (options.defaultWebhookUrl?.trim()) {
      return {
        url: options.defaultWebhookUrl.trim(),
        secret: options.defaultWebhookSecret?.trim() || undefined,
      };
    }
    return {
      error:
        'Feishu notification requires a webhook URL in message.to or defaultWebhookUrl (NOTIFICATION_FEISHU_WEBHOOK_URL)',
    };
  };

  return {
    id: 'feishu',
    channel: 'feishu',
    async send(
      message: NotificationMessage,
      signal?: AbortSignal,
    ): Promise<NotificationSendResult> {
      const sentAt = new Date(nowFn()).toISOString();
      if (signal?.aborted) {
        return {
          ok: false,
          providerId: 'feishu',
          channel: 'feishu',
          attempts: 0,
          errorCode: 'ABORTED',
          errorMessage: 'Notification request aborted',
          sentAt,
        };
      }

      const endpoint = resolveEndpoint(message);
      const secretsToRedact = extractNotificationSecrets(endpoint.url, endpoint.secret);
      if (endpoint.error || !endpoint.url) {
        return {
          ok: false,
          providerId: 'feishu',
          channel: 'feishu',
          attempts: 0,
          endpointSanitized: null,
          errorCode: 'INVALID_TARGET',
          errorMessage: redactNotificationSecrets(
            endpoint.error ?? 'Feishu webhook URL missing',
            secretsToRedact,
          ),
          sentAt,
        };
      }

      const urlCheck = validateFeishuUrl(endpoint.url);
      if (!urlCheck.ok) {
        return {
          ok: false,
          providerId: 'feishu',
          channel: 'feishu',
          attempts: 0,
          endpointSanitized: sanitizeNotificationUrl(endpoint.url),
          errorCode: 'SSRF_BLOCKED',
          errorMessage: redactNotificationSecrets(urlCheck.reason, secretsToRedact),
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
            providerId: 'feishu',
            channel: 'feishu',
            attempts: 0,
            endpointSanitized: urlCheck.sanitized,
            errorCode: 'SSRF_BLOCKED',
            errorMessage: redactNotificationSecrets(dnsCheck.reason, secretsToRedact),
            sentAt,
          };
        }
        pinnedAddresses = dnsCheck.addresses;
      }

      const card = buildFeishuNotificationCard(message);
      const { value, attempts } = await executeWithRetry<NotificationSendResult>(
        options.retry,
        signal,
        async () => {
          const body: Record<string, unknown> = {
            msg_type: 'interactive',
            card,
          };
          if (endpoint.secret) {
            const timestampSec = String(Math.floor(nowFn() / 1000));
            body.timestamp = timestampSec;
            body.sign = signFeishuNotificationWebhook(timestampSec, endpoint.secret);
          }

          try {
            const response = await requestHttpBounded({
              method: 'POST',
              url: urlCheck.url,
              headers: {
                'content-type': 'application/json; charset=utf-8',
              },
              body: JSON.stringify(body),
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
                  providerId: 'feishu',
                  channel: 'feishu',
                  statusCode: response.status,
                  endpointSanitized: urlCheck.sanitized,
                  errorCode: `HTTP_${response.status}`,
                  errorMessage: `Feishu webhook HTTP ${response.status} from ${urlCheck.sanitized}${preview ? `: ${preview}` : ''}`,
                  sentAt: new Date(nowFn()).toISOString(),
                },
              };
            }

            let messageId: string | undefined;
            const trimmedBody = response.bodyText.trim();
            if (trimmedBody.length > 0) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(trimmedBody);
              } catch {
                const preview = redactNotificationSecrets(trimmedBody, secretsToRedact).slice(
                  0,
                  MAX_ERROR_BODY_PREVIEW_CHARS,
                );
                return {
                  retryable: false,
                  value: {
                    ok: false,
                    providerId: 'feishu',
                    channel: 'feishu',
                    statusCode: response.status,
                    endpointSanitized: urlCheck.sanitized,
                    errorCode: 'FEISHU_INVALID_RESPONSE',
                    errorMessage: `Feishu webhook returned non-JSON 2xx body: ${preview}`,
                    sentAt: new Date(nowFn()).toISOString(),
                  },
                };
              }
              if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return {
                  retryable: false,
                  value: {
                    ok: false,
                    providerId: 'feishu',
                    channel: 'feishu',
                    statusCode: response.status,
                    endpointSanitized: urlCheck.sanitized,
                    errorCode: 'FEISHU_INVALID_RESPONSE',
                    errorMessage: 'Feishu webhook returned non-object JSON payload',
                    sentAt: new Date(nowFn()).toISOString(),
                  },
                };
              }
              const rec = parsed as Record<string, unknown>;
              const codeInfo = parseFeishuResponseCode(rec);
              if (!codeInfo.valid) {
                return {
                  retryable: false,
                  value: {
                    ok: false,
                    providerId: 'feishu',
                    channel: 'feishu',
                    statusCode: response.status,
                    endpointSanitized: urlCheck.sanitized,
                    errorCode: 'FEISHU_INVALID_RESPONSE',
                    errorMessage: 'Feishu webhook response missing valid numeric code/StatusCode',
                    sentAt: new Date(nowFn()).toISOString(),
                  },
                };
              }
              if (codeInfo.code !== 0) {
                return {
                  retryable: RETRYABLE_FEISHU_CODES.has(codeInfo.code),
                  value: {
                    ok: false,
                    providerId: 'feishu',
                    channel: 'feishu',
                    statusCode: response.status,
                    endpointSanitized: urlCheck.sanitized,
                    errorCode: `FEISHU_${codeInfo.code}`,
                    errorMessage: redactNotificationSecrets(
                      `Feishu webhook error (code=${codeInfo.code}): ${codeInfo.msg ?? 'Feishu webhook rejected message'}`,
                      secretsToRedact,
                    ),
                    sentAt: new Date(nowFn()).toISOString(),
                  },
                };
              }
              const data = rec.data;
              if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
                const rawMsgId = (data as Record<string, unknown>).message_id;
                if (typeof rawMsgId === 'string' && rawMsgId.trim()) {
                  messageId = rawMsgId.trim();
                }
              }
            }

            return {
              retryable: false,
              value: {
                ok: true,
                providerId: 'feishu',
                channel: 'feishu',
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
                providerId: 'feishu',
                channel: 'feishu',
                endpointSanitized: urlCheck.sanitized,
                errorCode: isAbortError(err) ? 'ABORTED' : 'NETWORK_ERROR',
                errorMessage: `Feishu webhook delivery failed for ${urlCheck.sanitized}: ${redactNotificationSecrets(rawErr, secretsToRedact)}`,
                sentAt: new Date(nowFn()).toISOString(),
              },
            };
          }
        },
      );

      return { ...value, attempts };
    },

    async verifyConnection(): Promise<NotificationConnectionStatus> {
      const defaultUrl = options.defaultWebhookUrl?.trim();
      if (!defaultUrl) {
        return { ok: false, detail: 'Feishu defaultWebhookUrl is not configured' };
      }
      const secretsToRedact = extractNotificationSecrets(defaultUrl, options.defaultWebhookSecret);
      const urlCheck = validateFeishuUrl(defaultUrl);
      if (!urlCheck.ok) {
        return { ok: false, detail: redactNotificationSecrets(urlCheck.reason, secretsToRedact) };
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
        detail: `Feishu webhook endpoint validated (${urlCheck.sanitized})`,
      };
    },
  };
}
