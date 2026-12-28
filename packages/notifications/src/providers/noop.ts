import { randomUUID } from 'node:crypto';
import type {
  NotificationConnectionStatus,
  NotificationMessage,
  NotificationProvider,
  NotificationSendResult,
} from '../types.ts';

export interface NoopNotificationProviderOptions {
  readonly nowMs?: () => number;
  readonly idGenerator?: () => string;
}

export function createNoopNotificationProvider(
  options: NoopNotificationProviderOptions = {},
): NotificationProvider {
  const nowFn = options.nowMs ?? (() => Date.now());
  const nextId = options.idGenerator ?? (() => `noop-${randomUUID()}`);

  return {
    id: 'noop',
    channel: 'noop',
    async send(
      _message: NotificationMessage,
      signal?: AbortSignal,
    ): Promise<NotificationSendResult> {
      const sentAt = new Date(nowFn()).toISOString();
      if (signal?.aborted) {
        return {
          ok: false,
          providerId: 'noop',
          channel: 'noop',
          attempts: 0,
          errorCode: 'ABORTED',
          errorMessage: 'Notification request aborted',
          sentAt,
        };
      }
      return {
        ok: true,
        providerId: 'noop',
        channel: 'noop',
        messageId: nextId(),
        attempts: 1,
        endpointSanitized: 'noop',
        sentAt,
      };
    },
    async verifyConnection(): Promise<NotificationConnectionStatus> {
      return {
        ok: true,
        detail: 'Noop notification provider ready (zero network I/O)',
      };
    },
  };
}
