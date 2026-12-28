import { randomUUID } from 'node:crypto';
import {
  extractNotificationSecrets,
  redactNotificationSecrets,
  redactStructuredFields,
  sanitizeNotificationUrl,
} from '../redaction.ts';
import type {
  NotificationConnectionStatus,
  NotificationLogger,
  NotificationMessage,
  NotificationProvider,
  NotificationSendResult,
} from '../types.ts';

const MAX_TEXT_PREVIEW_CHARS = 240;

export interface ConsoleNotificationProviderOptions {
  readonly logger?: NotificationLogger;
  readonly nowMs?: () => number;
  readonly idGenerator?: () => string;
}

function createDefaultConsoleLogger(): NotificationLogger {
  return {
    info(message, fields) {
      console.info(JSON.stringify({ level: 'info', message, ...fields }));
    },
    warn(message, fields) {
      console.warn(JSON.stringify({ level: 'warn', message, ...fields }));
    },
    error(message, fields) {
      console.error(JSON.stringify({ level: 'error', message, ...fields }));
    },
  };
}

function sanitizeRecipientForLog(recipient: string, secrets: readonly string[]): string {
  const trimmed = recipient.trim();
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
  return redactNotificationSecrets(trimmed, secrets);
}

function extractRecipientUrlSecrets(recipient: string): readonly string[] {
  const trimmed = recipient.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return extractNotificationSecrets(trimmed);
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const rest = trimmed.slice(colonIdx + 1).trim();
    if (/^https?:\/\//i.test(rest)) {
      return extractNotificationSecrets(rest);
    }
  }
  return [];
}

export function createConsoleNotificationProvider(
  options: ConsoleNotificationProviderOptions = {},
): NotificationProvider {
  const logger = options.logger ?? createDefaultConsoleLogger();
  const nowFn = options.nowMs ?? (() => Date.now());
  const nextId = options.idGenerator ?? (() => `console-${randomUUID()}`);

  return {
    id: 'console',
    channel: 'console',
    async send(
      message: NotificationMessage,
      signal?: AbortSignal,
    ): Promise<NotificationSendResult> {
      const sentAt = new Date(nowFn()).toISOString();
      if (signal?.aborted) {
        return {
          ok: false,
          providerId: 'console',
          channel: 'console',
          attempts: 0,
          errorCode: 'ABORTED',
          errorMessage: 'Notification request aborted',
          sentAt,
        };
      }

      const headerSecrets = extractNotificationSecrets(undefined, undefined, message.headers);
      const urlSecrets = message.to.flatMap(extractRecipientUrlSecrets);
      const allSecrets = [...headerSecrets, ...urlSecrets];
      const messageId = nextId();

      // Redact BEFORE truncating so secrets straddling the preview boundary cannot leak a prefix.
      const redactedText = redactNotificationSecrets(message.text, allSecrets);
      const redactedIdem = message.idempotencyKey
        ? redactNotificationSecrets(message.idempotencyKey, allSecrets).slice(0, 64)
        : null;

      const rawFields = redactStructuredFields(
        {
          providerId: 'console',
          messageId,
          idempotencyKey: redactedIdem,
          from: message.from ? redactNotificationSecrets(message.from, allSecrets) : null,
          to: message.to.map((dest) => sanitizeRecipientForLog(dest, allSecrets)),
          subject: redactNotificationSecrets(message.subject, allSecrets),
          textPreview: redactedText.slice(0, MAX_TEXT_PREVIEW_CHARS),
          hasHtml: Boolean(message.html),
          templateId: message.templateId ?? null,
          metadata: message.metadata ?? null,
          sentAt,
        },
        allSecrets,
      );
      const fields: Readonly<Record<string, unknown>> =
        rawFields !== null && typeof rawFields === 'object' && !Array.isArray(rawFields)
          ? (rawFields as Readonly<Record<string, unknown>>)
          : { providerId: 'console', messageId, sentAt };

      logger.info('notification.console.sent', fields);

      return {
        ok: true,
        providerId: 'console',
        channel: 'console',
        messageId,
        attempts: 1,
        endpointSanitized: 'console',
        sentAt,
      };
    },
    async verifyConnection(): Promise<NotificationConnectionStatus> {
      return {
        ok: true,
        detail: 'Console notification provider ready',
      };
    },
  };
}
