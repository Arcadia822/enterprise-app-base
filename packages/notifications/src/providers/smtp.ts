import {
  isValidMailboxAddress,
  sanitizeEmailCustomHeaders,
  validateEmailRecipients,
  validateEmailSubject,
} from '../email-validation.ts';
import { extractNotificationSecrets, redactNotificationSecrets } from '../redaction.ts';
import { executeWithRetry, isAbortError, isRetryableNetworkError } from '../retry.ts';
import {
  assertResolvedHostSafe,
  createNormalizedAbortError,
  hasControlChars,
  isBlockedNotificationHostname,
  normalizeNotificationTimeoutMs,
} from '../ssrf.ts';
import type {
  NotificationConnectionStatus,
  NotificationMessage,
  NotificationProvider,
  NotificationRuntimeHooks,
  NotificationSendResult,
} from '../types.ts';

export interface ResolvedSmtpConfig {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly user?: string;
  readonly pass?: string;
  readonly from?: string;
  readonly resolvedAddresses?: readonly string[];
}

export interface SmtpMailEnvelope {
  readonly from: string;
  readonly to: readonly string[];
  readonly cc?: readonly string[];
  readonly bcc?: readonly string[];
  readonly replyTo?: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface SmtpSendMailResult {
  readonly messageId?: string;
  readonly accepted?: readonly string[];
  readonly rejected?: readonly string[];
}

export interface SmtpTransport {
  sendMail(
    envelope: SmtpMailEnvelope,
    signal?: AbortSignal,
  ): Promise<SmtpSendMailResult | void>;
  verify?(signal?: AbortSignal): Promise<boolean | void>;
  close?(): Promise<void> | void;
}

export type SmtpTransportFactory = (
  config: ResolvedSmtpConfig,
) => SmtpTransport | Promise<SmtpTransport>;

export interface SmtpNotificationProviderOptions extends NotificationRuntimeHooks {
  readonly url?: string;
  readonly host?: string;
  readonly port?: number;
  readonly secure?: boolean;
  readonly user?: string;
  readonly pass?: string;
  readonly auth?: {
    readonly user?: string;
    readonly pass?: string;
  };
  readonly from?: string;
  readonly transport?: SmtpTransport;
  readonly createTransport?: SmtpTransportFactory;
}

function parseSmtpConfig(
  options: SmtpNotificationProviderOptions,
):
  | { readonly ok: true; readonly config: ResolvedSmtpConfig }
  | { readonly ok: false; readonly reason: string } {
  const from = options.from?.trim() || undefined;
  const rawUrl = options.url?.trim();
  if (rawUrl) {
    if (hasControlChars(rawUrl)) {
      return { ok: false, reason: 'SMTP URL contains invalid control characters' };
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, reason: 'SMTP URL is not a valid URL' };
    }
    if (parsed.protocol !== 'smtp:' && parsed.protocol !== 'smtps:') {
      return {
        ok: false,
        reason: `Unsupported SMTP URL scheme "${parsed.protocol}" (expected smtp: or smtps:)`,
      };
    }
    const host = parsed.hostname.trim();
    if (!host) {
      return { ok: false, reason: 'SMTP URL must include a hostname' };
    }
    const secure = options.secure ?? parsed.protocol === 'smtps:';
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : secure ? 465 : 587;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, reason: 'SMTP port must be an integer between 1 and 65535' };
    }
    let user = (options.user ?? options.auth?.user)?.trim();
    let pass = (options.pass ?? options.auth?.pass)?.trim();
    if (!user && parsed.username) {
      try {
        user = decodeURIComponent(parsed.username);
      } catch {
        user = parsed.username;
      }
    }
    if (!pass && parsed.password) {
      try {
        pass = decodeURIComponent(parsed.password);
      } catch {
        pass = parsed.password;
      }
    }
    if ((user && hasControlChars(user)) || (pass && hasControlChars(pass))) {
      return { ok: false, reason: 'SMTP credentials contain invalid control characters' };
    }
    return {
      ok: true,
      config: {
        host,
        port,
        secure,
        ...(user ? { user } : {}),
        ...(pass ? { pass } : {}),
        ...(from ? { from } : {}),
      },
    };
  }

  const host = options.host?.trim();
  if (!host) {
    return { ok: false, reason: 'SMTP provider requires host (SMTP_HOST) or url (SMTP_URL)' };
  }
  if (hasControlChars(host) || /\s/.test(host)) {
    return { ok: false, reason: 'SMTP host contains invalid characters' };
  }
  const secure = options.secure === true;
  const port = options.port ?? (secure ? 465 : 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: 'SMTP port must be an integer between 1 and 65535' };
  }
  const user = (options.user ?? options.auth?.user)?.trim();
  const pass = (options.pass ?? options.auth?.pass)?.trim();
  if ((user && hasControlChars(user)) || (pass && hasControlChars(pass))) {
    return { ok: false, reason: 'SMTP credentials contain invalid control characters' };
  }
  return {
    ok: true,
    config: {
      host,
      port,
      secure,
      ...(user ? { user } : {}),
      ...(pass ? { pass } : {}),
      ...(from ? { from } : {}),
    },
  };
}

function formatSanitizedSmtpEndpoint(config: ResolvedSmtpConfig): string {
  return `${config.secure ? 'smtps' : 'smtp'}://${config.host}:${config.port}`;
}

async function runWithTimeoutAndAbort<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fn: (attemptSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal?.aborted) {
    throw createNormalizedAbortError(signal);
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;

  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const settle = (err: unknown, val?: T) => {
        if (settled) return;
        settled = true;
        if (err !== null && err !== undefined) {
          reject(err);
        } else {
          resolve(val as T);
        }
      };

      onExternalAbort = () => {
        const abortErr = createNormalizedAbortError(signal);
        controller.abort(abortErr);
        settle(abortErr);
      };
      signal?.addEventListener('abort', onExternalAbort, { once: true });

      timer = setTimeout(() => {
        const timeoutErr = new Error(`SMTP request timed out after ${timeoutMs}ms`);
        timeoutErr.name = 'TimeoutError';
        controller.abort(timeoutErr);
        settle(timeoutErr);
      }, timeoutMs);
      timer.unref?.();

      Promise.resolve(fn(controller.signal)).then(
        (val) => settle(null, val),
        (err) => settle(err),
      );
    });
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onExternalAbort) {
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}

function isRetryableSmtpError(err: unknown): boolean {
  if (isRetryableNetworkError(err)) {
    return true;
  }
  if (err && typeof err === 'object') {
    const responseCode = (err as { responseCode?: unknown }).responseCode;
    // RFC 5321 4xx transient negative completion replies (e.g. 421, 450, 451, 452)
    if (typeof responseCode === 'number' && responseCode >= 400 && responseCode < 500) {
      return true;
    }
  }
  return false;
}

export function createSmtpNotificationProvider(
  options: SmtpNotificationProviderOptions = {},
): NotificationProvider {
  const allowPrivate = options.allowPrivateNetworkUrls === true;
  const timeoutMs = normalizeNotificationTimeoutMs(options.timeoutMs);
  const nowFn = options.nowMs ?? (() => Date.now());
  let cachedTransport: SmtpTransport | undefined = options.transport;

  const resolveTransport = async (config: ResolvedSmtpConfig): Promise<SmtpTransport | null> => {
    if (cachedTransport) {
      return cachedTransport;
    }
    if (options.createTransport) {
      cachedTransport = await options.createTransport(config);
      return cachedTransport;
    }
    return null;
  };

  return {
    id: 'smtp',
    channel: 'email',
    async send(
      message: NotificationMessage,
      signal?: AbortSignal,
    ): Promise<NotificationSendResult> {
      const sentAt = new Date(nowFn()).toISOString();
      const parsedConfig = parseSmtpConfig(options);
      const baseSecrets = [
        ...extractNotificationSecrets(options.url, options.pass ?? options.auth?.pass, message.headers),
        ...(parsedConfig.ok && parsedConfig.config.pass ? [parsedConfig.config.pass] : []),
      ];

      if (signal?.aborted) {
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          errorCode: 'ABORTED',
          errorMessage: 'Notification request aborted',
          sentAt,
        };
      }

      if (!parsedConfig.ok) {
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          errorCode: 'INVALID_CONFIG',
          errorMessage: redactNotificationSecrets(parsedConfig.reason, baseSecrets),
          sentAt,
        };
      }

      const config = parsedConfig.config;
      const endpointSanitized = formatSanitizedSmtpEndpoint(config);

      if (!allowPrivate && isBlockedNotificationHostname(config.host)) {
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          endpointSanitized,
          errorCode: 'SSRF_BLOCKED',
          errorMessage: `SSRF guard blocked private, loopback, link-local, or metadata SMTP host "${config.host}"`,
          sentAt,
        };
      }

      const from = (message.from?.trim() || config.from || '').trim();
      if (!from || !isValidMailboxAddress(from)) {
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          endpointSanitized,
          errorCode: 'INVALID_CONFIG',
          errorMessage: 'SMTP provider requires a valid "from" address (NOTIFICATION_FROM_EMAIL)',
          sentAt,
        };
      }

      const toCheck = validateEmailRecipients(message.to, 'to', { required: true });
      if (!toCheck.ok) {
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          endpointSanitized,
          errorCode: 'INVALID_RECIPIENT',
          errorMessage: redactNotificationSecrets(toCheck.reason, baseSecrets),
          sentAt,
        };
      }
      const ccCheck = validateEmailRecipients(message.cc, 'cc');
      if (!ccCheck.ok) {
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          endpointSanitized,
          errorCode: 'INVALID_RECIPIENT',
          errorMessage: redactNotificationSecrets(ccCheck.reason, baseSecrets),
          sentAt,
        };
      }
      const bccCheck = validateEmailRecipients(message.bcc, 'bcc');
      if (!bccCheck.ok) {
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          endpointSanitized,
          errorCode: 'INVALID_RECIPIENT',
          errorMessage: redactNotificationSecrets(bccCheck.reason, baseSecrets),
          sentAt,
        };
      }
      if (message.replyTo && !isValidMailboxAddress(message.replyTo)) {
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          endpointSanitized,
          errorCode: 'INVALID_RECIPIENT',
          errorMessage: 'Invalid email address in replyTo',
          sentAt,
        };
      }

      const subjectCheck = validateEmailSubject(message.subject);
      if (!subjectCheck.ok) {
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          endpointSanitized,
          errorCode: 'INVALID_MESSAGE',
          errorMessage: subjectCheck.reason,
          sentAt,
        };
      }

      const headerCheck = sanitizeEmailCustomHeaders(message.headers);
      if (!headerCheck.ok) {
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          endpointSanitized,
          errorCode: 'INVALID_HEADERS',
          errorMessage: redactNotificationSecrets(headerCheck.reason, baseSecrets),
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
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          endpointSanitized,
          errorCode: 'INVALID_MESSAGE',
          errorMessage: 'Invalid idempotencyKey header value',
          sentAt,
        };
      }

      let resolvedAddresses: readonly string[] | undefined;
      if (!allowPrivate) {
        const dnsCheck = await assertResolvedHostSafe(config.host, {
          allowPrivateNetworkUrls: allowPrivate,
          ...(options.resolveHostname ? { resolveHostname: options.resolveHostname } : {}),
        });
        if (!dnsCheck.ok) {
          return {
            ok: false,
            providerId: 'smtp',
            channel: 'email',
            attempts: 0,
            endpointSanitized,
            errorCode: 'SSRF_BLOCKED',
            errorMessage: redactNotificationSecrets(dnsCheck.reason, baseSecrets),
            sentAt,
          };
        }
        resolvedAddresses = dnsCheck.addresses;
      }

      const effectiveConfig: ResolvedSmtpConfig = resolvedAddresses
        ? { ...config, resolvedAddresses }
        : config;

      let transport: SmtpTransport | null;
      try {
        transport = await resolveTransport(effectiveConfig);
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          endpointSanitized,
          errorCode: 'SMTP_TRANSPORT_ERROR',
          errorMessage: `Failed to initialize SMTP transport: ${redactNotificationSecrets(rawErr, baseSecrets)}`,
          sentAt,
        };
      }

      if (!transport) {
        return {
          ok: false,
          providerId: 'smtp',
          channel: 'email',
          attempts: 0,
          endpointSanitized,
          errorCode: 'SMTP_TRANSPORT_NOT_CONFIGURED',
          errorMessage:
            'SMTP provider requires an injected transport or createTransport factory (e.g. nodemailer adapter)',
          sentAt,
        };
      }

      const envelopeHeaders: Record<string, string> = { ...headerCheck.headers };
      if (message.idempotencyKey) {
        envelopeHeaders['x-idempotency-key'] = message.idempotencyKey;
      }

      const envelope: SmtpMailEnvelope = {
        from,
        to: toCheck.addresses,
        subject: subjectCheck.subject,
        text: message.text,
        ...(message.html !== undefined ? { html: message.html } : {}),
        ...(ccCheck.addresses.length > 0 ? { cc: ccCheck.addresses } : {}),
        ...(bccCheck.addresses.length > 0 ? { bcc: bccCheck.addresses } : {}),
        ...(message.replyTo ? { replyTo: message.replyTo.trim() } : {}),
        ...(Object.keys(envelopeHeaders).length > 0 ? { headers: envelopeHeaders } : {}),
      };

      const { value, attempts } = await executeWithRetry<NotificationSendResult>(
        options.retry,
        signal,
        async () => {
          try {
            const sendRes =
              (await runWithTimeoutAndAbort(timeoutMs, signal, (attemptSignal) =>
                transport.sendMail(envelope, attemptSignal),
              )) ?? {};
            const rejected = sendRes.rejected ?? [];
            if (rejected.length > 0 && (sendRes.accepted?.length ?? 0) === 0) {
              return {
                retryable: false,
                value: {
                  ok: false,
                  providerId: 'smtp',
                  channel: 'email',
                  endpointSanitized,
                  errorCode: 'SMTP_REJECTED',
                  errorMessage: `SMTP server rejected all recipients (${rejected.length})`,
                  sentAt: new Date(nowFn()).toISOString(),
                },
              };
            }
            return {
              retryable: false,
              value: {
                ok: true,
                providerId: 'smtp',
                channel: 'email',
                ...(sendRes.messageId ? { messageId: sendRes.messageId } : {}),
                endpointSanitized,
                sentAt: new Date(nowFn()).toISOString(),
                ...(rejected.length > 0
                  ? { details: { partiallyRejectedCount: rejected.length } }
                  : {}),
              },
            };
          } catch (err) {
            const rawErr = err instanceof Error ? err.message : String(err);
            return {
              retryable: isRetryableSmtpError(err),
              value: {
                ok: false,
                providerId: 'smtp',
                channel: 'email',
                endpointSanitized,
                errorCode: isAbortError(err) ? 'ABORTED' : 'SMTP_SEND_FAILED',
                errorMessage: `SMTP delivery failed for ${endpointSanitized}: ${redactNotificationSecrets(rawErr, baseSecrets)}`,
                sentAt: new Date(nowFn()).toISOString(),
              },
            };
          }
        },
      );

      return { ...value, attempts };
    },

    async verifyConnection(): Promise<NotificationConnectionStatus> {
      const parsedConfig = parseSmtpConfig(options);
      const baseSecrets = [
        ...extractNotificationSecrets(options.url, options.pass ?? options.auth?.pass),
        ...(parsedConfig.ok && parsedConfig.config.pass ? [parsedConfig.config.pass] : []),
      ];
      if (!parsedConfig.ok) {
        return { ok: false, detail: redactNotificationSecrets(parsedConfig.reason, baseSecrets) };
      }
      const config = parsedConfig.config;
      const endpointSanitized = formatSanitizedSmtpEndpoint(config);

      if (!allowPrivate && isBlockedNotificationHostname(config.host)) {
        return {
          ok: false,
          detail: `SSRF guard blocked private, loopback, link-local, or metadata SMTP host "${config.host}"`,
        };
      }

      let resolvedAddresses: readonly string[] | undefined;
      if (!allowPrivate) {
        const dnsCheck = await assertResolvedHostSafe(config.host, {
          allowPrivateNetworkUrls: allowPrivate,
          ...(options.resolveHostname ? { resolveHostname: options.resolveHostname } : {}),
        });
        if (!dnsCheck.ok) {
          return { ok: false, detail: redactNotificationSecrets(dnsCheck.reason, baseSecrets) };
        }
        resolvedAddresses = dnsCheck.addresses;
      }

      const effectiveConfig: ResolvedSmtpConfig = resolvedAddresses
        ? { ...config, resolvedAddresses }
        : config;

      try {
        const transport = await resolveTransport(effectiveConfig);
        if (!transport) {
          return {
            ok: false,
            detail:
              'SMTP provider requires an injected transport or createTransport factory to verify connection',
          };
        }
        if (transport.verify) {
          const verified = await runWithTimeoutAndAbort(timeoutMs, undefined, (attemptSignal) =>
            transport.verify!(attemptSignal),
          );
          if (verified === false) {
            return {
              ok: false,
              detail: `SMTP verification returned false for ${endpointSanitized}`,
            };
          }
        }
        return { ok: true, detail: `SMTP transport ready for ${endpointSanitized}` };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          detail: `SMTP verification failed for ${endpointSanitized}: ${redactNotificationSecrets(rawErr, baseSecrets)}`,
        };
      }
    },
  };
}
