import type {
  ReportDeliveryAdapter,
  ReportDeliveryContext,
  ReportDeliveryPayload,
  ReportDeliveryResult,
  ReportDeliveryTarget,
  ReportDeliveryValidationResult,
} from '@local-bi/contracts';
import {
  parseEmailRecipientString,
  sanitizeEmailCustomHeaders,
  validateEmailRecipients,
} from './email-validation.ts';
import { isTrustedFeishuNotificationWebhookUrl } from './providers/feishu.ts';
import {
  extractNotificationSecrets,
  redactNotificationSecrets,
  sanitizeNotificationUrl,
} from './redaction.ts';
import {
  hasControlChars,
  normalizeNotificationTimeoutMs,
  sanitizeNotificationHeaders,
  stripControlCharsForLog,
  validateNotificationUrl,
} from './ssrf.ts';
import type { NotificationChannel, NotificationMessage, NotificationProvider } from './types.ts';

const RESERVED_WEBHOOK_BRIDGE_HEADERS = new Set([
  'content-type',
  'x-notification-signature-256',
  'x-notification-timestamp',
  'x-notification-idempotency-key',
]);

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function readEnv(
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

function sanitizeDestinationText(destination: string): string {
  const trimmed = destination.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return sanitizeNotificationUrl(trimmed);
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx).trim();
    const rest = trimmed.slice(colonIdx + 1).trim();
    if (/^https?:\/\//i.test(rest)) {
      return `${prefix}:${sanitizeNotificationUrl(rest)}`;
    }
  }
  return redactNotificationSecrets(trimmed);
}

export function formatReportDeliveryAsNotification(
  payload: ReportDeliveryPayload,
): Pick<NotificationMessage, 'subject' | 'text' | 'html' | 'metadata'> {
  const title = stripControlCharsForLog(
    payload.analysis?.title?.trim() || payload.routine.name,
  ).trim();
  const summary = payload.analysis?.summary?.trim() || payload.summary;
  const highlights = payload.analysis?.highlights ?? [];
  const metrics = payload.snapshot?.metrics ?? [];

  const textLines: string[] = [title];
  if (summary) {
    textLines.push('', summary);
  }
  if (metrics.length > 0) {
    textLines.push('', 'Key Metrics:');
    for (const metric of metrics.slice(0, 12)) {
      const label = metric.label.zh || metric.label.en || metric.key;
      textLines.push(`- ${label}: ${metric.formattedValue}`);
    }
  }
  if (highlights.length > 0) {
    textLines.push('', 'Highlights:');
    for (const item of highlights.slice(0, 8)) {
      textLines.push(`- ${item}`);
    }
  }
  textLines.push(
    '',
    `Domain: ${payload.routine.domainId} | Version: ${payload.dataVersion} | Run: ${payload.runId}`,
  );

  const htmlParts: string[] = [
    `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; line-height: 1.5; color: #111827;">`,
    `<h2 style="margin: 0 0 12px 0;">${escapeHtml(title)}</h2>`,
  ];
  if (summary) {
    htmlParts.push(`<p style="margin: 0 0 16px 0;">${escapeHtml(summary)}</p>`);
  }
  if (metrics.length > 0) {
    htmlParts.push(`<h3 style="margin: 16px 0 8px 0;">Key Metrics</h3><ul>`);
    for (const metric of metrics.slice(0, 12)) {
      const label = metric.label.zh || metric.label.en || metric.key;
      htmlParts.push(
        `<li><strong>${escapeHtml(label)}</strong>: ${escapeHtml(metric.formattedValue)}</li>`,
      );
    }
    htmlParts.push('</ul>');
  }
  if (highlights.length > 0) {
    htmlParts.push(`<h3 style="margin: 16px 0 8px 0;">Highlights</h3><ul>`);
    for (const item of highlights.slice(0, 8)) {
      htmlParts.push(`<li>${escapeHtml(item)}</li>`);
    }
    htmlParts.push('</ul>');
  }
  htmlParts.push(
    `<p style="margin: 16px 0 0 0; font-size: 12px; color: #6b7280;">Domain: ${escapeHtml(payload.routine.domainId)} | Version: ${escapeHtml(payload.dataVersion)} | Run: ${escapeHtml(payload.runId)} | Destination: ${escapeHtml(sanitizeDestinationText(payload.routine.destination))}</p>`,
    '</div>',
  );

  return {
    subject: title.slice(0, 200),
    text: textLines.join('\n'),
    html: htmlParts.join(''),
    metadata: {
      domainId: payload.routine.domainId,
      routineId: payload.routine.id,
      runId: payload.runId,
      dataVersion: payload.dataVersion,
      status: payload.status,
      trigger: payload.trigger,
      severity: payload.status === 'failed' ? 'error' : 'info',
    },
  };
}

export interface NotificationReportDeliveryAdapterOptions {
  readonly id?: string;
  readonly displayName?: string;
  readonly channel?: NotificationChannel;
  readonly provider?: NotificationProvider;
  readonly resolveProvider?: (ctx: ReportDeliveryContext) => NotificationProvider;
  readonly defaultRecipients?: readonly string[];
  readonly defaultUrl?: string;
  readonly from?: string;
  readonly allowPrivateNetworkUrls?: boolean;
  readonly requireHttps?: boolean;
  readonly allowCustomWebhookHosts?: boolean;
  readonly formatPayload?: (
    payload: ReportDeliveryPayload,
    target: ReportDeliveryTarget,
    ctx: ReportDeliveryContext,
  ) => Pick<NotificationMessage, 'subject' | 'text' | 'html' | 'metadata'>;
}

export function createNotificationReportDeliveryAdapter(
  options: NotificationReportDeliveryAdapterOptions,
): ReportDeliveryAdapter {
  if (!options.provider && !options.resolveProvider) {
    throw new Error(
      'createNotificationReportDeliveryAdapter requires either provider or resolveProvider',
    );
  }

  const channel: NotificationChannel = options.channel ?? options.provider?.channel ?? 'email';
  const adapterId =
    options.id?.trim().toLowerCase() ||
    (channel === 'email' ? 'email' : options.provider?.id || channel);
  const displayName =
    options.displayName ??
    (channel === 'email'
      ? 'Email Notification'
      : `Notification (${options.provider?.id ?? adapterId})`);
  const formatter = options.formatPayload ?? formatReportDeliveryAsNotification;

  const resolveEmailTargets = (
    target: ReportDeliveryTarget,
    env?: Readonly<Record<string, string | undefined>>,
  ): readonly string[] => {
    if (target.recipient?.trim()) {
      return parseEmailRecipientString(target.recipient);
    }
    if (options.defaultRecipients && options.defaultRecipients.length > 0) {
      return options.defaultRecipients;
    }
    const envRecipients =
      readEnv(env, 'REPORT_EMAIL_TO') ?? readEnv(env, 'NOTIFICATION_DEFAULT_TO');
    if (envRecipients) {
      return parseEmailRecipientString(envRecipients);
    }
    return [];
  };

  const resolveUrlTarget = (
    target: ReportDeliveryTarget,
    env?: Readonly<Record<string, string | undefined>>,
  ): { readonly url?: string; readonly invalidRecipientError?: string } => {
    if (target.url?.trim()) {
      return { url: target.url.trim() };
    }
    if (target.recipient?.trim()) {
      return {
        invalidRecipientError:
          'Webhook/Feishu notification target requires a valid http(s) URL (non-URL recipient is not permitted)',
      };
    }
    if (options.defaultUrl?.trim()) {
      return { url: options.defaultUrl.trim() };
    }
    const envUrl =
      channel === 'feishu'
        ? (readEnv(env, 'NOTIFICATION_FEISHU_WEBHOOK_URL') ??
          readEnv(env, 'REPORT_FEISHU_WEBHOOK_URL') ??
          readEnv(env, 'FEISHU_REPORT_WEBHOOK_URL'))
        : (readEnv(env, 'NOTIFICATION_WEBHOOK_URL') ?? readEnv(env, 'REPORT_WEBHOOK_URL'));
    if (envUrl) {
      return { url: envUrl };
    }
    return {};
  };

  const validateTarget = (
    target: ReportDeliveryTarget,
    ctx?: Pick<ReportDeliveryContext, 'env' | 'allowPrivateNetworkUrls'>,
  ): ReportDeliveryValidationResult => {
    const allowPrivate = ctx?.allowPrivateNetworkUrls ?? options.allowPrivateNetworkUrls ?? false;

    if (channel === 'email') {
      if (target.url?.trim()) {
        return {
          valid: false,
          reason: 'Email report delivery target does not accept a URL; provide recipient email(s)',
        };
      }
      const recipients = resolveEmailTargets(target, ctx?.env);
      const check = validateEmailRecipients(recipients, 'to', { required: true });
      if (!check.ok) {
        return { valid: false, reason: check.reason };
      }
      const headerCheck = sanitizeEmailCustomHeaders(target.headers);
      if (!headerCheck.ok) {
        return { valid: false, reason: headerCheck.reason };
      }
      return { valid: true };
    }

    if (channel === 'webhook' || channel === 'feishu') {
      // Fail closed if caller requests per-target signing secret that generic NotificationMessage cannot carry.
      if (target.secret?.trim()) {
        return {
          valid: false,
          reason:
            'Per-target secret signing is not supported by generic NotificationProvider bridge; configure provider defaultSecret or use a dedicated webhook/Feishu ReportDeliveryAdapter',
        };
      }
      const resolved = resolveUrlTarget(target, ctx?.env);
      if (resolved.invalidRecipientError) {
        return { valid: false, reason: resolved.invalidRecipientError };
      }
      if (!resolved.url) {
        return {
          valid: false,
          reason: `Notification channel "${adapterId}" requires a target URL`,
        };
      }
      const requireHttps = options.requireHttps ?? !allowPrivate;
      const urlCheck = validateNotificationUrl(resolved.url, {
        allowPrivateNetworkUrls: allowPrivate,
        requireHttps,
      });
      if (!urlCheck.ok) {
        return { valid: false, reason: urlCheck.reason };
      }
      if (
        channel === 'feishu' &&
        !allowPrivate &&
        options.allowCustomWebhookHosts !== true &&
        !isTrustedFeishuNotificationWebhookUrl(urlCheck.url)
      ) {
        return {
          valid: false,
          reason:
            'Feishu webhook URL must target https://open.feishu.cn/open-apis/bot/v2/hook/... or https://open.larksuite.com/open-apis/bot/v2/hook/...',
        };
      }
      const headerCheck = sanitizeNotificationHeaders(
        target.headers,
        RESERVED_WEBHOOK_BRIDGE_HEADERS,
      );
      if (!headerCheck.ok) {
        return { valid: false, reason: headerCheck.reason };
      }
      return { valid: true };
    }

    if (target.recipient && hasControlChars(target.recipient)) {
      return {
        valid: false,
        reason: 'Delivery recipient contains invalid control characters',
      };
    }
    const headerCheck = sanitizeNotificationHeaders(target.headers);
    if (!headerCheck.ok) {
      return { valid: false, reason: headerCheck.reason };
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
      const nowFn = ctx.nowMs ?? (() => Date.now());
      const deliveredAt = new Date(nowFn()).toISOString();
      const secretsToRedact = extractNotificationSecrets(target.url, target.secret, target.headers);

      const validation = validateTarget(target, {
        ...(ctx.env !== undefined ? { env: ctx.env } : {}),
        ...(ctx.allowPrivateNetworkUrls !== undefined
          ? { allowPrivateNetworkUrls: ctx.allowPrivateNetworkUrls }
          : {}),
      });
      if (!validation.valid) {
        return {
          channel: adapterId,
          status: 'failed',
          deliveredAt,
          endpointSanitized: target.url ? sanitizeNotificationUrl(target.url) : null,
          error: redactNotificationSecrets(
            validation.reason ?? `Invalid delivery target for channel "${adapterId}"`,
            secretsToRedact,
          ),
        };
      }

      let to: readonly string[];
      let endpointSanitized: string | null = null;
      if (channel === 'email') {
        to = resolveEmailTargets(target, ctx.env);
        // Never expose raw recipient PII in endpointSanitized.
        endpointSanitized = `email:${to.length} recipient${to.length === 1 ? '' : 's'}`;
      } else if (channel === 'webhook' || channel === 'feishu') {
        const resolved = resolveUrlTarget(target, ctx.env);
        // Only pass explicit target.url in message.to so defaultUrl+defaultSecret stays isolated.
        to = target.url?.trim() ? [target.url.trim()] : [];
        endpointSanitized = resolved.url ? sanitizeNotificationUrl(resolved.url) : null;
      } else {
        to = target.recipient?.trim() ? [target.recipient.trim()] : [adapterId];
        endpointSanitized = adapterId;
      }

      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        const provider = options.resolveProvider ? options.resolveProvider(ctx) : options.provider!;

        if (ctx.dryRun) {
          return {
            channel: adapterId,
            status: 'skipped',
            deliveredAt,
            messageId: null,
            endpointSanitized,
            error: null,
            details: {
              dryRun: true,
              providerId: provider.id,
              recipientCount: to.length,
            },
          };
        }

        const formatted = formatter(payload, target, ctx);
        const sanitizedTargetHeaders =
          channel === 'email'
            ? sanitizeEmailCustomHeaders(target.headers)
            : channel === 'webhook' || channel === 'feishu'
              ? sanitizeNotificationHeaders(target.headers, RESERVED_WEBHOOK_BRIDGE_HEADERS)
              : sanitizeNotificationHeaders(target.headers);

        const message: NotificationMessage = {
          idempotencyKey: ctx.idempotencyKey,
          to,
          ...(options.from ? { from: options.from } : {}),
          subject: formatted.subject,
          text: formatted.text,
          ...(formatted.html !== undefined ? { html: formatted.html } : {}),
          ...(sanitizedTargetHeaders.ok && Object.keys(sanitizedTargetHeaders.headers).length > 0
            ? { headers: sanitizedTargetHeaders.headers }
            : {}),
          ...(formatted.metadata ? { metadata: formatted.metadata } : {}),
        };

        if (ctx.timeoutMs !== undefined) {
          const effectiveTimeoutMs = normalizeNotificationTimeoutMs(ctx.timeoutMs);
          timer = setTimeout(() => {
            const timeoutErr = new Error(`Report delivery timed out after ${effectiveTimeoutMs}ms`);
            timeoutErr.name = 'TimeoutError';
            controller.abort(timeoutErr);
          }, effectiveTimeoutMs);
          timer.unref?.();
        }

        const result = await provider.send(message, controller.signal);
        const finalEndpoint = result.endpointSanitized ?? endpointSanitized;
        if (!result.ok) {
          return {
            channel: adapterId,
            status: 'failed',
            deliveredAt: new Date(nowFn()).toISOString(),
            ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
            messageId: result.messageId ?? null,
            endpointSanitized: finalEndpoint,
            error: redactNotificationSecrets(
              result.errorMessage ?? `Notification provider "${provider.id}" failed`,
              secretsToRedact,
            ),
            details: {
              providerId: result.providerId,
              ...(result.errorCode ? { errorCode: result.errorCode } : {}),
              ...(result.attempts !== undefined ? { attempts: result.attempts } : {}),
            },
          };
        }

        return {
          channel: adapterId,
          status: 'delivered',
          deliveredAt: new Date(nowFn()).toISOString(),
          ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
          messageId: result.messageId ?? null,
          endpointSanitized: finalEndpoint,
          error: null,
          details: {
            ...result.details,
            providerId: result.providerId,
            recipientCount: to.length,
            ...(result.attempts !== undefined ? { attempts: result.attempts } : {}),
          },
        };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        return {
          channel: adapterId,
          status: 'failed',
          deliveredAt: new Date(nowFn()).toISOString(),
          messageId: null,
          endpointSanitized,
          error: redactNotificationSecrets(rawErr, secretsToRedact),
        };
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    },
  };
}
