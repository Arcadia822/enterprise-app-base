import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  createDefaultNotificationProviderRegistry,
  NotificationProviderRegistry,
  NotificationService,
  resolveNotificationProviderFromEnv,
  type NotificationLogger,
  type NotificationProvider,
} from '../src/index.ts';

describe('NotificationProviderRegistry & env switching', () => {
  test('supports 1-line custom provider registration, overwrite, and unregister safety', async () => {
    const registry = createDefaultNotificationProviderRegistry();
    const ids = [...registry.listIds()];
    // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib targets ES2022
    ids.sort();
    assert.deepEqual(ids, ['console', 'feishu', 'noop', 'resend', 'smtp', 'webhook']);

    const customProvider: NotificationProvider = {
      id: 'ses',
      channel: 'email',
      async send() {
        return {
          ok: true,
          providerId: 'ses',
          channel: 'email',
          messageId: 'ses-1',
          sentAt: new Date(0).toISOString(),
        };
      },
    };

    const dispose = registry.register('ses', () => customProvider);
    assert.equal(registry.has('SES'), true);
    const resolved = registry.resolve('ses');
    assert.equal(resolved.id, 'ses');

    // Duplicate without overwrite throws
    assert.throws(() => registry.register('ses', () => customProvider), /already registered/);

    // Overwrite replaces factory; previous dispose handle must not remove newer factory
    registry.register('ses', () => ({ ...customProvider, id: 'ses-v2' }), { overwrite: true });
    dispose();
    assert.equal(registry.has('ses'), true);
    assert.equal(registry.resolve('ses').id, 'ses-v2');

    assert.equal(registry.unregister('ses'), true);
    assert.equal(registry.has('ses'), false);
    assert.throws(() => registry.resolve('ses'), /Unknown notification provider/);
  });

  test('resolveNotificationProviderFromEnv defaults to noop and switches cleanly via NOTIFICATION_PROVIDER', () => {
    const defaultProvider = resolveNotificationProviderFromEnv({});
    assert.equal(defaultProvider.id, 'noop');

    const consoleProvider = resolveNotificationProviderFromEnv({
      NOTIFICATION_PROVIDER: 'console',
    });
    assert.equal(consoleProvider.id, 'console');

    const resendProvider = resolveNotificationProviderFromEnv({
      NOTIFICATION_PROVIDER: 'resend',
      RESEND_API_KEY: 're_env_secret_123456',
      NOTIFICATION_FROM_EMAIL: 'noreply@example.com',
    });
    assert.equal(resendProvider.id, 'resend');
    assert.equal(resendProvider.channel, 'email');

    const smtpProvider = resolveNotificationProviderFromEnv({
      NOTIFICATION_PROVIDER: 'smtp',
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: '587',
      SMTP_SECURE: 'false',
    });
    assert.equal(smtpProvider.id, 'smtp');

    const webhookProvider = resolveNotificationProviderFromEnv({
      NOTIFICATION_PROVIDER: 'webhook',
      NOTIFICATION_WEBHOOK_URL: 'https://hooks.example.com/webhooks/abc',
    });
    assert.equal(webhookProvider.id, 'webhook');

    const feishuProvider = resolveNotificationProviderFromEnv({
      NOTIFICATION_PROVIDER: 'feishu',
      NOTIFICATION_FEISHU_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
    });
    assert.equal(feishuProvider.id, 'feishu');

    assert.throws(
      () => resolveNotificationProviderFromEnv({ NOTIFICATION_PROVIDER: 'nonexistent' }),
      /Unknown notification provider/,
    );

    assert.throws(
      () =>
        resolveNotificationProviderFromEnv({
          NOTIFICATION_PROVIDER: 'smtp',
          SMTP_HOST: 'smtp.example.com',
          SMTP_SECURE: 'ture',
        }),
      /Invalid boolean value for SMTP_SECURE/,
    );
  });

  test('NotificationService injects defaultFrom, logs warnings, and catches/redacts provider throws', async () => {
    const logs: Array<{
      level: string;
      message: string;
      fields?: Readonly<Record<string, unknown>>;
    }> = [];
    const logger: NotificationLogger = {
      info(message, fields) {
        logs.push({ level: 'info', message, fields });
      },
      warn(message, fields) {
        logs.push({ level: 'warn', message, fields });
      },
      error(message, fields) {
        logs.push({ level: 'error', message, fields });
      },
    };

    let seenFrom: string | undefined;
    const service = new NotificationService({
      defaultFrom: 'system@example.com',
      logger,
      provider: {
        id: 'mock-throw',
        channel: 'email',
        async send(msg) {
          seenFrom = msg.from;
          throw new Error('Crash with Bearer secretTokenXYZ999');
        },
        async verifyConnection() {
          throw new Error('Verify crash with sk-secretkey99999999');
        },
      },
    });

    const res = await service.send({
      to: ['user@example.com'],
      subject: 'Hello',
      text: 'World',
    });
    assert.equal(seenFrom, 'system@example.com');
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'PROVIDER_EXCEPTION');
    assert.equal(res.errorMessage?.includes('secretTokenXYZ999'), false);
    assert.equal(
      logs.some((l) => l.level === 'error'),
      true,
    );

    const verify = await service.verifyConnection();
    assert.equal(verify.ok, false);
    assert.equal(verify.detail?.includes('sk-secretkey99999999'), false);
  });

  test('NotificationProviderRegistry rejects empty provider id', () => {
    const registry = new NotificationProviderRegistry();
    assert.throws(
      () =>
        registry.register('   ', () => ({
          id: 'noop',
          channel: 'noop',
          async send() {
            return { ok: true, providerId: 'noop', sentAt: new Date(0).toISOString() };
          },
        })),
      /non-empty provider id/,
    );
  });
});
