import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { NotificationProvider, ReportDeliveryPayload } from '@local-bi/contracts';
import { resolveAuthConfigFromEnv } from '../src/auth/config.ts';
import type { ServerIdentityOrgProvider } from '../src/auth/provider-types.ts';
import { resolveEnterpriseAppConfig } from '../src/config/index.ts';
import { ObjectStorageConfigError, type ObjectStorageAdapter } from '../src/lake/object-storage.ts';
import {
  createEnterpriseProviderRegistries,
  createNotificationProviderRegistry,
  createProviderRegistry,
  createReportDeliveryAdapterFromNotificationProvider,
  createSsoProviderRegistry,
  createStorageProviderRegistry,
  NotificationProviderConfigError,
  ProviderRegistryError,
  validateAppConfigProvidersRegistered,
} from '../src/providers/index.ts';
import { createDefaultReportDeliveryRegistry } from '../src/reports/delivery.ts';

function createSampleReportPayload(): ReportDeliveryPayload {
  const nowIso = '2026-12-28T10:00:00.000Z';
  return {
    runId: 'run-2026-12-28-01',
    routine: {
      id: 'daily-kpi',
      domainId: 'template-demo',
      ownerUserId: 'u_ops',
      name: 'Daily KPI Summary',
      instruction: 'Summarize daily KPI movements',
      schedule: { frequency: 'daily', time: '09:00' },
      sources: ['kpi_summary'],
      destination: 'email:exec@example.com',
      model: 'auto',
      enabled: true,
      nextRunAt: null,
      lastRunAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    trigger: 'manual',
    status: 'success',
    dataVersion: 'v20261228',
    publishedAt: nowIso,
    startedAt: nowIso,
    completedAt: nowIso,
    summary: 'Revenue grew 12% WoW.',
    snapshot: null,
    analysis: {
      title: 'Daily KPI Summary',
      summary: 'Revenue grew 12% WoW.',
      markdown: '**Daily KPI Summary**: Revenue grew 12% WoW.',
      highlights: ['APAC led growth'],
      provider: null,
      model: null,
      aiMode: 'structured_fallback',
    },
  };
}

describe('Generic ProviderRegistry', () => {
  test('supports typed registration, overwrite control, stale disposer protection, and fail-closed lookup', () => {
    const registry = createProviderRegistry<string, { readonly label: string }, { readonly id: string; readonly label: string }>({
      domain: 'demo',
    });

    const disposeFirst = registry.register('Alpha', (cfg) => ({ id: 'alpha-v1', label: cfg.label }));
    assert.equal(registry.has('alpha'), true);
    assert.equal(registry.has('ALPHA'), true);
    assert.deepEqual(registry.listIds(), ['alpha']);
    assert.deepEqual(registry.resolve('alpha', { label: 'one' }), { id: 'alpha-v1', label: 'one' });

    assert.throws(
      () => registry.register('alpha', (cfg) => ({ id: 'dup', label: cfg.label }), { overwrite: false }),
      (err: unknown) =>
        err instanceof ProviderRegistryError && err.code === 'PROVIDER_ALREADY_REGISTERED',
    );

    // Overwrite default allows 1-line programmatic swaps; old disposer must not remove new factory.
    const disposeSecond = registry.register('alpha', (cfg) => ({ id: 'alpha-v2', label: cfg.label }));
    disposeFirst();
    assert.equal(registry.has('alpha'), true);
    assert.deepEqual(registry.resolve('alpha', { label: 'two' }), { id: 'alpha-v2', label: 'two' });

    disposeSecond();
    assert.equal(registry.has('alpha'), false);

    assert.throws(
      () => registry.resolve('missing', { label: 'x' }),
      (err: unknown) => err instanceof ProviderRegistryError && err.code === 'PROVIDER_NOT_FOUND',
    );
  });

  test('rejects prototype keys, unsafe IDs without echoing secrets, and empty factory results', () => {
    const registry = createProviderRegistry<string, Record<string, never>, { readonly ok: boolean }>({
      domain: 'secure',
    });

    for (const forbidden of ['__proto__', 'constructor', 'prototype', '', '   ', '../evil']) {
      assert.throws(
        () => registry.register(forbidden, () => ({ ok: true })),
        (err: unknown) => err instanceof ProviderRegistryError && err.code === 'INVALID_PROVIDER_ID',
      );
      assert.equal(registry.has(forbidden), false);
    }

    const secretInput = 'sk-secret-value-must-not-echo-999999';
    assert.throws(
      () => registry.resolve(`${secretInput} invalid`, {}),
      (err: unknown) => {
        assert.ok(err instanceof ProviderRegistryError);
        assert.equal(err.code, 'INVALID_PROVIDER_ID');
        assert.equal(err.message.includes(secretInput), false);
        return true;
      },
    );

    registry.register('broken', () => null as unknown as { readonly ok: boolean });
    assert.throws(
      () => registry.resolve('broken', {}),
      (err: unknown) =>
        err instanceof ProviderRegistryError && err.code === 'PROVIDER_FACTORY_INVALID_RESULT',
    );
  });
});

describe('SSO ProviderRegistry', () => {
  test('resolves built-in mock/oidc providers, fails closed on missing config, and supports 1-line custom swap', () => {
    const sso = createSsoProviderRegistry();
    assert.deepEqual(sso.listIds(), ['mock', 'feishu', 'oidc']);

    const mockAuthConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: 'a'.repeat(40),
    });
    const mockProvider = sso.resolveFromAuthConfig(mockAuthConfig);
    assert.equal(mockProvider.providerId, 'mock');

    assert.throws(
      () => sso.resolve('feishu', mockAuthConfig),
      /AUTH_PROVIDER=feishu requires feishu auth configuration/,
    );
    assert.throws(
      () => sso.resolve('oidc', mockAuthConfig),
      /AUTH_PROVIDER=oidc requires oidc auth configuration/,
    );

    const customOkta: ServerIdentityOrgProvider = {
      providerId: 'okta',
      displayName: 'Okta Enterprise SSO',
      supportsSso: true,
      supportsOrgSync: false,
      async exchangeAuthCodeForSession() {
        throw new Error('not called in unit test');
      },
    };
    sso.register('okta', () => customOkta);
    const resolvedOkta = sso.resolve('okta', mockAuthConfig);
    assert.equal(resolvedOkta.providerId, 'okta');

    const legacyBridge = sso.toAuthProviderRegistry();
    assert.equal(legacyBridge.has('okta'), true);
    assert.equal(legacyBridge.resolve({ ...mockAuthConfig, providerId: 'okta' }).providerId, 'okta');
  });
});

describe('Storage ProviderRegistry', () => {
  test('switches between memory, local, s3-compatible, and custom storage providers in 1 line', async () => {
    const storage = createStorageProviderRegistry();
    assert.deepEqual(storage.listIds(), ['local', 'memory', 's3', 'oss', 'tos']);

    const mem = storage.resolve('memory');
    assert.equal(mem.backendName, 'memory');
    await mem.putObject('slices/v1/kpi.json', '{"ok":true}');
    const fetched = await mem.getObject('slices/v1/kpi.json');
    assert.equal(fetched.toString('utf8'), '{"ok":true}');

    const tmpDir = mkdtempSync(join(tmpdir(), 'provider-registry-storage-'));
    try {
      const local = storage.resolveFromEnv({ OBJECT_STORAGE_DRIVER: 'local' }, { lakeRoot: tmpDir });
      assert.equal(local.backendName, 'local');
      await local.putObject('health/check.txt', 'ready');
      assert.equal((await local.getObject('health/check.txt')).toString('utf8'), 'ready');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    assert.throws(
      () => storage.resolve('s3', { env: {} }),
      (err: unknown) => err instanceof ObjectStorageConfigError,
    );
    assert.throws(
      () => storage.resolve('s3', { runtimeConfig: { bucket: 'test-bucket' } }),
      (err: unknown) => err instanceof ObjectStorageConfigError,
    );

    const fakeGcs: ObjectStorageAdapter = {
      backendName: 's3',
      bucketName: 'custom-gcs-bucket',
      keyPrefix: 'lake',
      async headObject() {
        return null;
      },
      async getObject() {
        return Buffer.from('gcs-data');
      },
      async putObject(key) {
        return {
          key,
          byteSize: 0,
          sha256: null,
          etag: null,
          contentType: null,
          lastModified: null,
        };
      },
      async listObjects() {
        return [];
      },
    };
    storage.register('gcs', () => fakeGcs);
    const resolvedGcs = storage.resolveFromEnv({ APP_PROVIDER_STORAGE: 'gcs' });
    assert.equal(resolvedGcs.bucketName, 'custom-gcs-bucket');
  });
});

describe('Notification ProviderRegistry & ReportDelivery bridge', () => {
  test('noop and console providers work offline and redact sensitive metadata', async () => {
    const notifications = createNotificationProviderRegistry();
    assert.deepEqual(notifications.listIds(), ['noop', 'console', 'resend', 'smtp', 'webhook', 'feishu']);

    const noop = notifications.resolveFromEnv({});
    assert.equal(noop.id, 'noop');
    const noopOk = await noop.send({
      to: ['ops@example.com'],
      subject: 'Hello',
      text: 'Body',
    });
    assert.equal(noopOk.ok, true);
    assert.ok(noopOk.messageId?.startsWith('noop-'));

    const noopEmpty = await noop.send({ to: [], subject: 'Hello', text: 'Body' });
    assert.equal(noopEmpty.ok, false);
    assert.equal(noopEmpty.errorCode, 'EMPTY_RECIPIENTS');

    const capturedLogs: Readonly<Record<string, unknown>>[] = [];
    const consoleProvider = notifications.resolve('console', {
      console: {
        sink: (entry) => capturedLogs.push(entry),
      },
    });
    const consoleResult = await consoleProvider.send({
      to: ['ops@example.com'],
      subject: 'Token sk-secret-subject-1234567890',
      text: 'Connect postgres://u:MyPass@db.local/app',
      metadata: {
        api_key: 'should-be-redacted',
        routine: 'daily-kpi',
      },
    });
    assert.equal(consoleResult.ok, true);
    assert.equal(capturedLogs.length, 1);
    const serialized = JSON.stringify(capturedLogs[0]);
    assert.equal(serialized.includes('sk-secret-subject-1234567890'), false);
    assert.equal(serialized.includes('MyPass'), false);
    assert.equal(serialized.includes('should-be-redacted'), false);
    assert.equal(serialized.includes('daily-kpi'), true);
  });

  test('resend provider validates config, sends via injected fetch, and redacts API key on failure', async () => {
    const notifications = createNotificationProviderRegistry();

    assert.throws(
      () => notifications.resolve('resend', { env: {} }),
      (err: unknown) => err instanceof NotificationProviderConfigError,
    );
    assert.throws(
      () =>
        notifications.resolve('resend', {
          resend: {
            apiKey: 're_test_1234567890',
            from: 'alerts@example.com',
            baseUrl: 'http://insecure.example.com',
          },
        }),
      (err: unknown) => err instanceof NotificationProviderConfigError,
    );

    const apiKey = 're_live_super_secret_token_987654';
    const seenRequests: { url: string; auth: string | null; idempotency: string | null }[] = [];
    const resendOkProvider = notifications.resolve('resend', {
      env: {
        RESEND_API_KEY: apiKey,
        NOTIFICATION_FROM_EMAIL: 'alerts@example.com',
      },
      resend: {
        fetchImpl: (async (input, init) => {
          const headers = new Headers(init?.headers);
          seenRequests.push({
            url: String(input),
            auth: headers.get('authorization'),
            idempotency: headers.get('idempotency-key'),
          });
          return new Response(JSON.stringify({ id: 'email_12345' }), { status: 200 });
        }) as typeof fetch,
      },
    });
    const sent = await resendOkProvider.send({
      idempotencyKey: 'idem-1',
      to: ['user@example.com'],
      subject: 'Alert',
      text: 'All green',
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.messageId, 'email_12345');
    assert.equal(seenRequests[0]?.url, 'https://api.resend.com/emails');
    assert.equal(seenRequests[0]?.auth, `Bearer ${apiKey}`);
    assert.equal(seenRequests[0]?.idempotency, 'idem-1');

    const resendFailProvider = notifications.resolve('resend', {
      resend: {
        apiKey,
        from: 'alerts@example.com',
        fetchImpl: (async () =>
          new Response(`Rejected key ${apiKey}`, { status: 401 })) as typeof fetch,
      },
    });
    const failed = await resendFailProvider.send({
      to: ['user@example.com'],
      subject: 'Alert',
      text: 'Fail test',
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.errorCode, 'HTTP_401');
    assert.equal(failed.errorMessage?.includes(apiKey), false);
  });

  test('smtp provider enforces config, delivers via injected transport, and redacts password on error', async () => {
    const notifications = createNotificationProviderRegistry();

    assert.throws(
      () => notifications.resolve('smtp', { env: { SMTP_HOST: 'smtp.example.com' } }),
      (err: unknown) => err instanceof NotificationProviderConfigError,
    );

    const smtpPass = 'ultra-secret-smtp-pass-999';
    const sentEnvelopes: unknown[] = [];
    const smtpOk = notifications.resolve('smtp', {
      smtp: {
        host: 'smtp.example.com',
        port: 587,
        from: 'noreply@example.com',
        auth: { user: 'mailer', pass: smtpPass },
        transport: {
          async sendMail(envelope) {
            sentEnvelopes.push(envelope);
            return { messageId: 'smtp-msg-1' };
          },
          async verify() {
            return true;
          },
        },
      },
    });

    const verifyRes = await smtpOk.verifyConnection?.();
    assert.equal(verifyRes?.ok, true);

    const sendRes = await smtpOk.send({
      to: ['team@example.com'],
      subject: 'Digest',
      text: 'Summary',
    });
    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.messageId, 'smtp-msg-1');
    assert.equal(sentEnvelopes.length, 1);

    const smtpFail = notifications.resolve('smtp', {
      smtp: {
        host: 'smtp.example.com',
        from: 'noreply@example.com',
        auth: { user: 'mailer', pass: smtpPass },
        transport: {
          async sendMail() {
            throw new Error(`AUTH failed for pass=${smtpPass}`);
          },
        },
      },
    });
    const failRes = await smtpFail.send({
      to: ['team@example.com'],
      subject: 'Digest',
      text: 'Summary',
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.errorCode, 'SMTP_SEND_FAILED');
    assert.equal(failRes.errorMessage?.includes(smtpPass), false);
  });

  test('webhook and feishu providers enforce SSRF / trusted host guards fail-closed', async () => {
    const notifications = createNotificationProviderRegistry();

    const webhook = notifications.resolve('webhook');
    const ssrfBlocked = await webhook.send({
      to: ['http://169.254.169.254/latest/meta-data/'],
      subject: 'SSRF Probe',
      text: 'Must fail closed',
    });
    assert.equal(ssrfBlocked.ok, false);
    assert.equal(ssrfBlocked.errorCode, 'INVALID_TARGET');

    const feishu = notifications.resolve('feishu');
    const untrustedFeishu = await feishu.send({
      to: ['https://evil.example.com/open-apis/bot/v2/hook/abc'],
      subject: 'Untrusted Hook',
      text: 'Must fail closed',
    });
    assert.equal(untrustedFeishu.ok, false);
    assert.equal(untrustedFeishu.errorCode, 'INVALID_TARGET');
  });

  test('bridges custom NotificationProvider into ReportDeliveryRegistry seamlessly', async () => {
    const notifications = createNotificationProviderRegistry();
    const sentMessages: string[] = [];
    const sesProvider: NotificationProvider = {
      id: 'ses',
      channel: 'email',
      async send(message) {
        sentMessages.push(`${message.to.join(',')}:${message.subject}`);
        return {
          ok: true,
          providerId: 'ses',
          messageId: 'ses-42',
          sentAt: '2026-12-28T10:00:00.000Z',
        };
      },
    };
    notifications.register('ses', () => sesProvider);

    const resolvedSes = notifications.resolveFromEnv({ NOTIFICATION_PROVIDER: 'ses' });
    const bridgeAdapter = createReportDeliveryAdapterFromNotificationProvider(resolvedSes, {
      id: 'email',
    });

    const reportRegistry = createDefaultReportDeliveryRegistry({
      customAdapters: [{ adapter: bridgeAdapter, aliases: ['ses'] }],
    });

    const badValidation = reportRegistry.validateDestination('email:not-an-email');
    assert.equal(badValidation.valid, false);

    const delivered = await reportRegistry.deliver(
      createSampleReportPayload(),
      'email:exec@example.com',
      {
        domainId: 'template-demo',
        idempotencyKey: 'run-2026-12-28-01',
      },
    );
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.channel, 'email');
    assert.equal(delivered.messageId, 'ses-42');
    assert.equal(sentMessages[0], 'exec@example.com:Daily KPI Summary');
  });
});

describe('EnterpriseProviderRegistries hub & readiness validation', () => {
  test('validates EnterpriseAppConfig providers against registered factories fail-closed', () => {
    const registries = createEnterpriseProviderRegistries();
    const { config } = resolveEnterpriseAppConfig({
      domainManifest: { domainId: 'hub-app' },
      env: {
        AUTH_PROVIDER: 'okta',
        OBJECT_STORAGE_DRIVER: 's3',
        NOTIFICATION_PROVIDER: 'ses',
      },
    });

    const missing = validateAppConfigProvidersRegistered(config, registries);
    assert.equal(missing.length, 2);
    assert.deepEqual(
      missing.map((issue) => issue.slot),
      ['sso', 'notifications'],
    );

    registries.sso.register('okta', () => ({
      providerId: 'okta',
      supportsSso: true,
      supportsOrgSync: false,
      async exchangeAuthCodeForSession() {
        throw new Error('stub');
      },
    }));
    registries.notifications.register('ses', () => ({
      id: 'ses',
      channel: 'email',
      async send() {
        return { ok: true, providerId: 'ses', sentAt: new Date().toISOString() };
      },
    }));

    const afterRegister = validateAppConfigProvidersRegistered(config, registries);
    assert.deepEqual(afterRegister, []);
  });
});
