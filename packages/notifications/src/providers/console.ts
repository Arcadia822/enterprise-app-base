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

function sanitizeRecipientForLog(recipient: string): string {
  const trimmed = recipient.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return sanitizeNotificationUrl(trimmed);
  }
  return redactNotificationSecrets(trimmed);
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
      const urlSecrets = message.to.flatMap((dest) =>
        /^https?:\/\//i.test(dest.trim()) ? extractNotificationSecrets(dest) : [],
      );
      const allSecrets = [...headerSecrets, ...urlSecrets];
      const messageId = nextId();

      const fields = redactStructuredFields(
        {
          providerId: 'console',
          messageId,
          idempotencyKey: message.idempotencyKey ?? null,
          from: message.from ?? null,
          to: message.to.map(sanitizeRecipientForLog),
          subject: redactNotificationSecrets(message.subject, allSecrets),
          textPreview: redactNotificationSecrets(
            message.text.slice(0, MAX_TEXT_PREVIEW_CHARS),
            allSecrets,
          ),
          hasHtml: Boolean(message.html),
          templateId: message.templateId ?? null,
          metadata: message.metadata ?? null,
          sentAt,
        },
        allSecrets,
      ) as Readonly<Record<string, unknown>>;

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
