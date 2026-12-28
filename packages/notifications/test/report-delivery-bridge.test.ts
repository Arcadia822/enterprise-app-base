import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ReportDeliveryPayload } from '@local-bi/contracts';
import {
  createFeishuNotificationProvider,
  createNoopNotificationProvider,
  createNotificationReportDeliveryAdapter,
  createResendNotificationProvider,
  createWebhookNotificationProvider,
  formatReportDeliveryAsNotification,
  type NotificationMessage,
  type NotificationProvider,
} from '../src/index.ts';

function createSampleReportPayload(
  overrides: Partial<ReportDeliveryPayload> = {},
): ReportDeliveryPayload {
  return {
    runId: 'run-001',
    routine: {
      id: 'rt-001',
      domainId: 'template-demo',
      ownerUserId: 'user-1',
      name: 'Weekly Ops <Summary>',
      instruction: 'Summarize weekly KPIs',
      schedule: { frequency: 'weekly', time: '09:00', day: 1 },
      sources: ['summary_cube'],
      destination: 'https://hooks.example.com/hook/secret-destination-token',
      model: 'auto',
      enabled: true,
      nextRunAt: '2026-01-08T09:00:00.000Z',
      lastRunAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    trigger: 'schedule',
    status: 'success',
    dataVersion: 'v2026.01.01',
    publishedAt: '2026-01-01T08:00:00.000Z',
    startedAt: '2026-01-01T09:00:00.000Z',
    completedAt: '2026-01-01T09:00:05.000Z',
    summary: 'All KPIs healthy',
    snapshot: {
      domainId: 'template-demo',
      dataVersion: 'v2026.01.01',
      publishedAt: '2026-01-01T08:00:00.000Z',
      capturedAt: '2026-01-01T09:00:01.000Z',
      scopeSummary: { zh: '全量', en: 'All' },
      sourcesQueried: ['summary_cube'],
      rowCounts: { summary_cube: 12 },
      metrics: [
        {
          key: 'active_accounts',
          label: { zh: '活跃账户', en: 'Active Accounts' },
          value: 42,
          formattedValue: '42',
        },
      ],
      sections: [],
    },
    analysis: {
      title: 'Weekly Ops <script>alert(1)</script>',
      summary: 'Summary with <b>tags</b>',
      markdown: '- Bullet 1',
      highlights: ['Highlight <img src=x onerror=alert(1)>'],
      provider: null,
      model: null,
      aiMode: 'structured_fallback',
    },
    ...overrides,
  };
}

describe('ReportDeliveryAdapter bridge', () => {
  test('formatReportDeliveryAsNotification escapes HTML and sanitizes webhook destination', () => {
    const formatted = formatReportDeliveryAsNotification(createSampleReportPayload());
    assert.equal(formatted.html?.includes('<script>'), false);
    assert.equal(formatted.html?.includes('&lt;script&gt;'), true);
    assert.equal(formatted.html?.includes('secret-destination-token'), false);
    assert.equal(formatted.html?.includes('/hook/[REDACTED]'), true);
    assert.equal(formatted.text.includes('活跃账户: 42'), true);
  });

  test('bridges email NotificationProvider to ReportDeliveryAdapter with validation, dryRun, delivery, and timeout', async () => {
    const sentMessages: NotificationMessage[] = [];
    const resend = createResendNotificationProvider({
      apiKey: 're_bridge_secret_123456',
      from: 'reports@example.com',
      resolveHostname: async () => ['93.184.216.34'],
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sentMessages.push({
          to: body.to as string[],
          subject: String(body.subject),
          text: String(body.text),
          html: typeof body.html === 'string' ? body.html : undefined,
        });
        return new Response(JSON.stringify({ id: 'resend-rpt-1' }), { status: 200 });
      }) as typeof fetch,
    });

    const adapter = createNotificationReportDeliveryAdapter({
      provider: resend,
    });
    assert.equal(adapter.id, 'email');

    // Validation checks
    assert.equal(adapter.validateTarget({ channel: 'email' }).valid, false);
    assert.equal(
      adapter.validateTarget({ channel: 'email', recipient: 'not-an-email' }).valid,
      false,
    );
    assert.equal(
      adapter.validateTarget({ channel: 'email', url: 'https://example.com' }).valid,
      false,
    );
    assert.equal(
      adapter.validateTarget(
        { channel: 'email' },
        { env: { REPORT_EMAIL_TO: 'ops@example.com, lead@example.com' } },
      ).valid,
      true,
    );

    // Dry run must NOT invoke provider.send and must NOT leak raw recipient PII in endpointSanitized
    const dryRes = await adapter.deliver(
      createSampleReportPayload(),
      { channel: 'email', recipient: 'ops@example.com' },
      {
        domainId: 'template-demo',
        idempotencyKey: 'rpt-idem-1',
        dryRun: true,
        nowMs: () => Date.UTC(2026, 0, 1, 9, 0, 0),
      },
    );
    assert.equal(dryRes.status, 'skipped');
    assert.equal(dryRes.endpointSanitized, 'email:1 recipient');
    assert.equal(sentMessages.length, 0);

    // Real delivery
    const liveRes = await adapter.deliver(
      createSampleReportPayload(),
      { channel: 'email', recipient: 'ops@example.com; lead@example.com' },
      {
        domainId: 'template-demo',
        idempotencyKey: 'rpt-idem-2',
        nowMs: () => Date.UTC(2026, 0, 1, 9, 0, 5),
      },
    );
    assert.equal(liveRes.status, 'delivered');
    assert.equal(liveRes.messageId, 'resend-rpt-1');
    assert.equal(liveRes.endpointSanitized, 'https://api.resend.com/emails');
    assert.equal(liveRes.details?.recipientCount, 2);
    assert.equal(sentMessages.length, 1);
    assert.deepEqual(sentMessages[0]!.to, ['ops@example.com', 'lead@example.com']);
  });

  test('enforces SSRF guards on webhook/feishu bridge targets and redacts secrets on thrown exceptions', async () => {
    const webhookAdapter = createNotificationReportDeliveryAdapter({
      provider: createWebhookNotificationProvider({
        defaultUrl: 'https://hooks.example.com/webhooks/default-cap',
        defaultSecret: 'default-secret-should-not-leak',
      }),
    });

    assert.equal(
      webhookAdapter.validateTarget({ channel: 'webhook', url: 'http://127.0.0.1:8080/hook' })
        .valid,
      false,
    );
    assert.equal(
      webhookAdapter.validateTarget({ channel: 'webhook', url: 'http://hooks.example.com/hook' })
        .valid,
      false,
    );
    assert.equal(
      webhookAdapter.validateTarget({
        channel: 'webhook',
        url: 'https://hooks.example.com/webhooks/abc',
        secret: 'per-target-secret-not-supported',
      }).valid,
      false,
    );
    assert.equal(
      webhookAdapter.validateTarget({ channel: 'webhook', recipient: 'not-a-url' }).valid,
      false,
    );
    assert.equal(
      webhookAdapter.validateTarget({
        channel: 'webhook',
        url: 'https://hooks.example.com/webhooks/abc',
      }).valid,
      true,
    );

    const feishuAdapter = createNotificationReportDeliveryAdapter({
      provider: createFeishuNotificationProvider(),
    });
    assert.equal(
      feishuAdapter.validateTarget({
        channel: 'feishu',
        url: 'https://evil.example.com/open-apis/bot/v2/hook/abc',
      }).valid,
      false,
    );
    assert.equal(
      feishuAdapter.validateTarget({
        channel: 'feishu',
        url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc123456',
      }).valid,
      true,
    );

    const throwingProvider: NotificationProvider = {
      id: 'webhook',
      channel: 'webhook',
      async send() {
        throw new Error(
          'Network failure calling https://hooks.example.com/webhooks/cap-secret-123 with secret-token-999',
        );
      },
    };
    const throwingAdapter = createNotificationReportDeliveryAdapter({
      provider: throwingProvider,
    });
    const failed = await throwingAdapter.deliver(
      createSampleReportPayload(),
      {
        channel: 'webhook',
        url: 'https://hooks.example.com/webhooks/cap-secret-123',
        headers: { 'x-api-key': 'secret-token-999' },
      },
      {
        domainId: 'template-demo',
        idempotencyKey: 'idem-fail-1',
      },
    );
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error?.includes('cap-secret-123'), false);
    assert.equal(failed.error?.includes('secret-token-999'), false);
    assert.equal(failed.endpointSanitized, 'https://hooks.example.com/webhooks/[REDACTED]');

    // resolveProvider throwing must return failed ReportDeliveryResult rather than rejecting.
    const failingResolveAdapter = createNotificationReportDeliveryAdapter({
      id: 'broken-resolver',
      channel: 'noop',
      resolveProvider() {
        throw new Error('Provider init failed with re_secret_key_999999');
      },
    });
    const resolvedFail = await failingResolveAdapter.deliver(
      createSampleReportPayload(),
      { channel: 'broken-resolver' },
      { domainId: 'template-demo', idempotencyKey: 'idem-res-fail' },
    );
    assert.equal(resolvedFail.status, 'failed');
    assert.equal(resolvedFail.error?.includes('re_secret_key_999999'), false);
  });

  test('supports dynamic resolveProvider and noop channel', async () => {
    const adapter = createNotificationReportDeliveryAdapter({
      id: 'noop-bridge',
      channel: 'noop',
      resolveProvider: (ctx) => createNoopNotificationProvider({ nowMs: ctx.nowMs }),
    });
    const res = await adapter.deliver(
      createSampleReportPayload(),
      { channel: 'noop-bridge', recipient: 'audit-sink' },
      {
        domainId: 'template-demo',
        idempotencyKey: 'noop-idem-1',
        nowMs: () => Date.UTC(2026, 0, 1, 10, 0, 0),
      },
    );
    assert.equal(res.status, 'delivered');
    assert.equal(res.channel, 'noop-bridge');
    assert.ok(res.messageId?.startsWith('noop-'));
  });
});
