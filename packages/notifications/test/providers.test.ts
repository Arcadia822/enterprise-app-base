import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { describe, test } from 'node:test';
import {
  computeNotificationWebhookSignature,
  createConsoleNotificationProvider,
  createFeishuNotificationProvider,
  createNoopNotificationProvider,
  createResendNotificationProvider,
  createSmtpNotificationProvider,
  createWebhookNotificationProvider,
  signFeishuNotificationWebhook,
  type NotificationLogger,
  type SmtpMailEnvelope,
} from '../src/index.ts';

const PUBLIC_DNS = async () => ['93.184.216.34'] as const;
const NO_DELAY_SLEEP = async () => {};
const FIXED_WEBHOOK_NOW_MS = () => 1_700_000_000_000;

describe('noop & console notification providers', () => {
  test('noop provider succeeds with zero network I/O and respects AbortSignal', async () => {
    const provider = createNoopNotificationProvider({
      nowMs: () => Date.UTC(2026, 0, 1, 12, 0, 0),
      idGenerator: () => 'noop-fixed-1',
    });
    const res = await provider.send({
      to: ['ops@example.com'],
      subject: 'Hello',
      text: 'Body',
    });
    assert.equal(res.ok, true);
    assert.equal(res.providerId, 'noop');
    assert.equal(res.messageId, 'noop-fixed-1');
    assert.equal(res.sentAt, '2026-01-01T12:00:00.000Z');

    const ac = new AbortController();
    ac.abort();
    const aborted = await provider.send(
      { to: ['ops@example.com'], subject: 'Hello', text: 'Body' },
      ac.signal,
    );
    assert.equal(aborted.ok, false);
    assert.equal(aborted.errorCode, 'ABORTED');

    const verified = await provider.verifyConnection?.();
    assert.equal(verified?.ok, true);
  });

  test('console provider logs structured redacted fields and never exposes secrets or raw HTML', async () => {
    const entries: Array<{ message: string; fields?: Readonly<Record<string, unknown>> }> = [];
    const logger: NotificationLogger = {
      info(message, fields) {
        entries.push({ message, fields });
      },
      warn() {},
      error() {},
    };
    const provider = createConsoleNotificationProvider({
      logger,
      idGenerator: () => 'console-fixed-1',
    });

    const res = await provider.send({
      to: ['https://hooks.example.com/hook/super-secret-path-999?token=q12345'],
      subject: 'Alert with Bearer secretToken12345',
      text: 'Key re_abcdefgh12345678 leaked',
      html: '<p>Sensitive HTML body</p>',
      headers: { Authorization: 'Bearer headerSecret9876' },
      metadata: { apiKey: 'should-redact', env: 'dev' },
    });

    assert.equal(res.ok, true);
    assert.equal(entries.length, 1);
    const serialized = JSON.stringify(entries[0]);
    assert.equal(serialized.includes('super-secret-path-999'), false);
    assert.equal(serialized.includes('q12345'), false);
    assert.equal(serialized.includes('secretToken12345'), false);
    assert.equal(serialized.includes('re_abcdefgh12345678'), false);
    assert.equal(serialized.includes('headerSecret9876'), false);
    assert.equal(serialized.includes('should-redact'), false);
    assert.equal(serialized.includes('Sensitive HTML body'), false);
    assert.equal(entries[0]!.fields?.hasHtml, true);
  });
});

describe('resend email notification provider', () => {
  test('delivers email with Idempotency-Key, retries transient 429/503, and verifies connection', async () => {
    const calls: Array<{
      url: string;
      method?: string;
      headers: Record<string, string>;
      body?: string;
    }> = [];
    const sleeps: number[] = [];
    let attempt = 0;

    const fakeFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url,
        method: init?.method,
        headers,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      if (init?.method === 'GET') {
        return new Response(JSON.stringify({ data: [{ id: 'dom_1' }] }), { status: 200 });
      }
      attempt += 1;
      if (attempt === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } });
      }
      if (attempt === 2) {
        return new Response('upstream unavailable', { status: 503 });
      }
      return new Response(JSON.stringify({ id: 'email_987' }), { status: 200 });
    }) as typeof fetch;

    const provider = createResendNotificationProvider({
      apiKey: 're_test_secret_1234567890',
      from: 'Platform Alerts <alerts@example.com>',
      fetchImpl: fakeFetch,
      resolveHostname: PUBLIC_DNS,
      retry: {
        maxAttempts: 3,
        baseDelayMs: 100,
        maxDelayMs: 2000,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    });

    const res = await provider.send({
      idempotencyKey: 'idem-001',
      to: ['alice@example.com'],
      cc: ['bob@example.com'],
      replyTo: 'support@example.com',
      subject: 'Daily Digest',
      text: 'Hello world',
      html: '<p>Hello world</p>',
      metadata: { source: 'scheduler' },
    });

    assert.equal(res.ok, true);
    assert.equal(res.messageId, 'email_987');
    assert.equal(res.attempts, 3);
    assert.deepEqual(sleeps, [1000, 200]);
    assert.equal(calls[0]!.url, 'https://api.resend.com/emails');
    assert.equal(calls[0]!.headers['idempotency-key'], 'idem-001');
    assert.equal(calls[0]!.headers.authorization, 'Bearer re_test_secret_1234567890');

    const verifyRes = await provider.verifyConnection?.();
    assert.equal(verifyRes?.ok, true);
  });

  test('fails closed on missing config, CRLF injection, SSRF baseUrl, and redacts API key in errors', async () => {
    const unconfigured = createResendNotificationProvider({});
    const missingRes = await unconfigured.send({
      to: ['alice@example.com'],
      subject: 'Test',
      text: 'Body',
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.errorCode, 'INVALID_CONFIG');

    const secretKey = 're_live_verysecretkey_99999';
    const provider = createResendNotificationProvider({
      apiKey: secretKey,
      from: 'alerts@example.com',
      resolveHostname: PUBLIC_DNS,
      fetchImpl: (async () =>
        new Response(`Invalid apiKey ${secretKey}`, { status: 401 })) as typeof fetch,
      retry: { maxAttempts: 3, sleep: NO_DELAY_SLEEP },
    });

    const crlfSubject = await provider.send({
      to: ['alice@example.com'],
      subject: 'Bad\r\nBcc: evil@example.com',
      text: 'Body',
    });
    assert.equal(crlfSubject.ok, false);
    assert.equal(crlfSubject.errorCode, 'INVALID_MESSAGE');

    const http401 = await provider.send({
      to: ['alice@example.com'],
      subject: 'Valid subject',
      text: 'Body',
    });
    assert.equal(http401.ok, false);
    assert.equal(http401.attempts, 1); // Never retries 401
    assert.equal(http401.errorMessage?.includes(secretKey), false);

    // Redact BEFORE truncating so secrets straddling 240-char preview boundary cannot leak a prefix
    const boundaryProvider = createResendNotificationProvider({
      apiKey: secretKey,
      from: 'alerts@example.com',
      resolveHostname: PUBLIC_DNS,
      fetchImpl: (async () =>
        new Response(`${'x'.repeat(232)}${secretKey}`, { status: 500 })) as typeof fetch,
    });
    const boundaryRes = await boundaryProvider.send({
      to: ['alice@example.com'],
      subject: 'Boundary test',
      text: 'Body',
    });
    assert.equal(boundaryRes.ok, false);
    assert.equal(boundaryRes.errorMessage?.includes('re_live_'), false);

    const ssrfProvider = createResendNotificationProvider({
      apiKey: secretKey,
      from: 'alerts@example.com',
      baseUrl: 'http://169.254.169.254/latest',
    });
    const ssrfRes = await ssrfProvider.send({
      to: ['alice@example.com'],
      subject: 'Valid',
      text: 'Body',
    });
    assert.equal(ssrfRes.ok, false);
    assert.equal(ssrfRes.errorCode, 'SSRF_BLOCKED');
  });
});

describe('smtp email notification provider', () => {
  test('parses smtps:// DSN, retries transient 451 errors, redacts password, and verifies connection', async () => {
    const received: SmtpMailEnvelope[] = [];
    let sendCalls = 0;

    const provider = createSmtpNotificationProvider({
      url: 'smtps://mailer:SmtpSecretPass99!@smtp.example.com:465',
      from: 'alerts@example.com',
      resolveHostname: PUBLIC_DNS,
      retry: { maxAttempts: 3, baseDelayMs: 50, sleep: NO_DELAY_SLEEP },
      createTransport: (cfg) => {
        assert.equal(cfg.host, 'smtp.example.com');
        assert.equal(cfg.port, 465);
        assert.equal(cfg.secure, true);
        assert.equal(cfg.user, 'mailer');
        assert.equal(cfg.pass, 'SmtpSecretPass99!');
        return {
          async sendMail(envelope) {
            sendCalls += 1;
            received.push(envelope);
            if (sendCalls === 1) {
              const err = new Error(
                'Temporary failure for smtps://mailer:SmtpSecretPass99!@smtp.example.com:465',
              ) as Error & {
                responseCode?: number;
              };
              err.responseCode = 451;
              throw err;
            }
            return { messageId: '<msg-42@example.com>', accepted: [...envelope.to], rejected: [] };
          },
          async verify() {
            return true;
          },
        };
      },
    });

    const res = await provider.send({
      idempotencyKey: 'smtp-idem-1',
      to: ['user@example.com'],
      subject: 'SMTP Works',
      text: 'Plain text',
    });
    assert.equal(res.ok, true);
    assert.equal(res.messageId, '<msg-42@example.com>');
    assert.equal(res.attempts, 2);
    assert.equal(res.endpointSanitized, 'smtps://smtp.example.com:465');
    assert.equal(received[0]!.headers?.['x-idempotency-key'], 'smtp-idem-1');

    const verifyRes = await provider.verifyConnection?.();
    assert.equal(verifyRes?.ok, true);
  });

  test('blocks private SMTP hosts, rejects unconfigured transport, enforces timeout, and redacts credentials on failure', async () => {
    const ssrfSmtp = createSmtpNotificationProvider({
      host: '127.0.0.1',
      port: 25,
      from: 'alerts@example.com',
      transport: {
        async sendMail() {
          throw new Error('should not run');
        },
      },
    });
    const ssrfRes = await ssrfSmtp.send({
      to: ['user@example.com'],
      subject: 'Test',
      text: 'Body',
    });
    assert.equal(ssrfRes.ok, false);
    assert.equal(ssrfRes.errorCode, 'SSRF_BLOCKED');

    const ssrfVerify = await ssrfSmtp.verifyConnection?.();
    assert.equal(ssrfVerify?.ok, false);

    const noTransport = createSmtpNotificationProvider({
      host: 'smtp.example.com',
      from: 'alerts@example.com',
      resolveHostname: PUBLIC_DNS,
    });
    const noTransportRes = await noTransport.send({
      to: ['user@example.com'],
      subject: 'Test',
      text: 'Body',
    });
    assert.equal(noTransportRes.ok, false);
    assert.equal(noTransportRes.errorCode, 'SMTP_TRANSPORT_NOT_CONFIGURED');

    const failingSmtp = createSmtpNotificationProvider({
      url: 'smtp://user:MyUltraSecretPwd@smtp.example.com:587',
      from: 'alerts@example.com',
      resolveHostname: PUBLIC_DNS,
      timeoutMs: 60,
      transport: {
        async sendMail() {
          throw new Error('550 Auth failed for smtp://user:MyUltraSecretPwd@smtp.example.com:587');
        },
      },
    });
    const failRes = await failingSmtp.send({
      to: ['user@example.com'],
      subject: 'Test',
      text: 'Body',
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.errorMessage?.includes('MyUltraSecretPwd'), false);
    assert.equal(failRes.endpointSanitized, 'smtp://smtp.example.com:587');
  });
});

describe('webhook & feishu notification providers', () => {
  test('webhook signs defaultUrl with HMAC-SHA256, isolates secret from caller target URL, and delivers over pinned loopback when opted in', async () => {
    let seenBody = '';
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    const server: Server = createServer((req, res) => {
      seenHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seenBody = Buffer.concat(chunks).toString('utf8');
        res.statusCode = 200;
        res.end(JSON.stringify({ messageId: 'wh-123' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}/webhooks/cap-token-secret`;

    try {
      const secret = 'webhook-signing-secret-xyz';
      const provider = createWebhookNotificationProvider({
        defaultUrl: url,
        defaultSecret: secret,
        defaultHeaders: { 'x-api-key': 'global-default-api-key' },
        allowPrivateNetworkUrls: true,
        nowMs: FIXED_WEBHOOK_NOW_MS,
      });

      const res = await provider.send({
        idempotencyKey: 'wh-idem-1',
        to: ['ops-channel'],
        subject: 'Deployment Ready',
        text: 'Release v2 deployed',
      });

      assert.equal(res.ok, true);
      assert.equal(res.messageId, 'wh-123');
      assert.equal(res.endpointSanitized, `http://127.0.0.1:${addr.port}/webhooks/[REDACTED]`);
      const expectedSig = computeNotificationWebhookSignature(secret, '1700000000', seenBody);
      assert.equal(seenHeaders['x-notification-signature-256'], expectedSig);
      assert.equal(seenHeaders['x-notification-idempotency-key'], 'wh-idem-1');
      assert.equal(seenHeaders['x-api-key'], 'global-default-api-key');

      // Caller-supplied URL in message.to MUST NOT inherit defaultSecret or defaultHeaders.
      seenHeaders = {};
      const callerRes = await provider.send({
        to: [url],
        subject: 'Custom URL',
        text: 'Should be unsigned',
      });
      assert.equal(callerRes.ok, true);
      assert.equal(seenHeaders['x-notification-signature-256'], undefined);
      assert.equal(seenHeaders['x-api-key'], undefined);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('feishu provider enforces trusted host allowlist, signs payloads, and retries Feishu rate-limit code 11232', async () => {
    const secret = 'feishu-bot-secret-abc';
    const hookUrl = 'https://open.feishu.cn/open-apis/bot/v2/hook/secret-hook-token-999';
    let calls = 0;
    let lastBody: Record<string, unknown> = {};

    const provider = createFeishuNotificationProvider({
      defaultWebhookUrl: hookUrl,
      defaultWebhookSecret: secret,
      nowMs: () => 1_700_000_123_000,
      resolveHostname: PUBLIC_DNS,
      retry: { maxAttempts: 2, baseDelayMs: 10, sleep: NO_DELAY_SLEEP },
      fetchImpl: (async (_input, init) => {
        calls += 1;
        lastBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (calls === 1) {
          return new Response(JSON.stringify({ code: 11232, msg: 'frequency limited' }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_test_card_1' } }), {
          status: 200,
        });
      }) as typeof fetch,
    });

    const okRes = await provider.send({
      to: [],
      subject: 'Daily Report',
      text: '**All green**',
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.attempts, 2);
    assert.equal(okRes.messageId, 'om_test_card_1');
    assert.equal(
      okRes.endpointSanitized,
      'https://open.feishu.cn/open-apis/bot/v2/hook/[REDACTED]',
    );
    assert.equal(lastBody.timestamp, '1700000123');
    assert.equal(lastBody.sign, signFeishuNotificationWebhook('1700000123', secret));

    // Untrusted host and non-default port must be rejected by default.
    const untrustedRes = await provider.send({
      to: ['https://evil.example.com/open-apis/bot/v2/hook/abc'],
      subject: 'Evil',
      text: 'Blocked',
    });
    assert.equal(untrustedRes.ok, false);
    assert.equal(untrustedRes.errorCode, 'SSRF_BLOCKED');

    const badPortRes = await provider.send({
      to: ['https://open.feishu.cn:8443/open-apis/bot/v2/hook/abc'],
      subject: 'Bad port',
      text: 'Blocked',
    });
    assert.equal(badPortRes.ok, false);
    assert.equal(badPortRes.errorCode, 'SSRF_BLOCKED');

    // Mixed URL + non-URL recipients must be rejected instead of silently dropping non-URL entries.
    const mixedRes = await provider.send({
      to: [hookUrl, 'chat_id:oc_12345'],
      subject: 'Mixed',
      text: 'Blocked',
    });
    assert.equal(mixedRes.ok, false);
    assert.equal(mixedRes.errorCode, 'INVALID_TARGET');

    // Non-URL recipients must fail closed instead of silently hijacking defaultWebhookUrl.
    const nonUrlRes = await provider.send({
      to: ['chat_id:oc_12345'],
      subject: 'Misrouted',
      text: 'Blocked',
    });
    assert.equal(nonUrlRes.ok, false);
    assert.equal(nonUrlRes.errorCode, 'INVALID_TARGET');

    // String non-zero code or non-JSON 2xx from Feishu must NOT be treated as success.
    const badCodeFeishu = createFeishuNotificationProvider({
      defaultWebhookUrl: hookUrl,
      resolveHostname: PUBLIC_DNS,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ code: '19024', msg: 'bad token' }), {
          status: 200,
        })) as typeof fetch,
    });
    const badCodeRes = await badCodeFeishu.send({
      to: [],
      subject: 'String code',
      text: 'Body',
    });
    assert.equal(badCodeRes.ok, false);
    assert.equal(badCodeRes.errorCode, 'FEISHU_19024');

    // Non-http URL scheme and plaintext http:// in webhook must fail closed by default.
    const webhookWithDefault = createWebhookNotificationProvider({
      defaultUrl: 'https://hooks.example.com/webhooks/default',
      signatureHeader: 'x-custom-sig',
      resolveHostname: PUBLIC_DNS,
      fetchImpl: (async () => {
        throw new Error('fetch should not be called');
      }) as typeof fetch,
    });
    const ftpRes = await webhookWithDefault.send({
      to: ['ftp://evil.example.com/hook'],
      subject: 'Bad scheme',
      text: 'Blocked',
    });
    assert.equal(ftpRes.ok, false);
    assert.equal(ftpRes.errorCode, 'SSRF_BLOCKED');

    const plaintextHttpRes = await webhookWithDefault.send({
      to: ['http://hooks.example.com/hook'],
      subject: 'Plaintext HTTP',
      text: 'Blocked by default requireHttps',
    });
    assert.equal(plaintextHttpRes.ok, false);
    assert.equal(plaintextHttpRes.errorCode, 'SSRF_BLOCKED');

    // Default signature header remains reserved even when signatureHeader is customized.
    const spoofedSigHeader = await webhookWithDefault.send({
      to: [],
      subject: 'Header spoof',
      text: 'Blocked',
      headers: { 'x-notification-signature-256': 'sha256=forged' },
    });
    assert.equal(spoofedSigHeader.ok, false);
    assert.equal(spoofedSigHeader.errorCode, 'INVALID_HEADERS');
  });

  test('clamps maliciously large Retry-After headers to maxDelayMs', async () => {
    const sleeps: number[] = [];
    let attempt = 0;
    const provider = createResendNotificationProvider({
      apiKey: 're_retry_clamp_123456',
      from: 'alerts@example.com',
      resolveHostname: PUBLIC_DNS,
      fetchImpl: (async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response('slow down', { status: 429, headers: { 'retry-after': '99999' } });
        }
        return new Response(JSON.stringify({ id: 'ok-after-clamp' }), { status: 200 });
      }) as typeof fetch,
      retry: {
        maxAttempts: 2,
        baseDelayMs: 50,
        maxDelayMs: 500,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    });
    const res = await provider.send({
      to: ['ops@example.com'],
      subject: 'Clamp test',
      text: 'Body',
    });
    assert.equal(res.ok, true);
    assert.deepEqual(sleeps, [500]);
  });
});
