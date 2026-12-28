import assert from 'node:assert/strict';
import { createServer, type RequestListener, type Server } from 'node:http';
import { describe, test } from 'node:test';
import {
  assertResolvedHostSafe,
  extractNotificationSecrets,
  isBlockedNotificationHostname,
  isPrivateOrReservedIp,
  isValidMailboxAddress,
  MAX_NOTIFICATION_RESPONSE_BODY_BYTES,
  parseEmailRecipientString,
  parseRetryAfterMs,
  redactNotificationSecrets,
  redactStructuredFields,
  requestHttpBounded,
  sanitizeNotificationHeaders,
  sanitizeNotificationUrl,
  validateNotificationUrl,
} from '../src/index.ts';

async function withLocalServer(
  handler: RequestListener,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('notifications SSRF guards & IP classification', () => {
  test('blocks private, loopback, link-local, CGNAT, multicast, and reserved IPv4 addresses', () => {
    const blocked = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.1.10',
      '198.18.0.1',
      '198.51.100.42',
      '203.0.113.7',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
    ];
    for (const ip of blocked) {
      assert.equal(isPrivateOrReservedIp(ip), true, `Expected IPv4 ${ip} to be blocked`);
    }

    const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '100.63.255.255', '172.32.0.1'];
    for (const ip of allowed) {
      assert.equal(isPrivateOrReservedIp(ip), false, `Expected public IPv4 ${ip} to be allowed`);
    }
    // Fail-closed for non-IP inputs
    assert.equal(isPrivateOrReservedIp('not-an-ip'), true);
    assert.equal(isPrivateOrReservedIp(''), true);
  });

  test('blocks private, loopback, IPv4-mapped, SIIT, NAT64, 6to4, Teredo, ULA, and link-local IPv6', () => {
    const blocked = [
      '::',
      '::1',
      '[::1]',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.8',
      '::ffff:0:10.0.0.8',
      '64:ff9b::127.0.0.1',
      '64:ff9b:1::1',
      '100::1',
      '2001:0::1',
      '2001:2::1',
      '2001:db8::1',
      '2001:10::1',
      '2001:20::1',
      '2002:7f00:1::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1%eth0',
      'fec0::1',
      'ff02::1',
    ];
    for (const ip of blocked) {
      assert.equal(isPrivateOrReservedIp(ip), true, `Expected IPv6 ${ip} to be blocked`);
    }

    const allowed = ['2606:2800:220:1:248:1893:25c8:1946', '::ffff:93.184.216.34'];
    for (const ip of allowed) {
      assert.equal(isPrivateOrReservedIp(ip), false, `Expected public IPv6 ${ip} to be allowed`);
    }
  });

  test('blocks internal/metadata hostnames and suffixes', () => {
    for (const host of [
      '',
      'localhost',
      'LOCALHOST.',
      'foo.localhost',
      'metadata.google.internal',
      'metadata.goog',
      'host.docker.internal',
      'service.local',
      'db.internal',
      'api.default.svc',
      'svc.cluster.local',
      '127.0.0.1',
      '[::1]',
    ]) {
      assert.equal(
        isBlockedNotificationHostname(host),
        true,
        `Expected host ${host} to be blocked`,
      );
    }
    assert.equal(isBlockedNotificationHostname('api.resend.com'), false);
    assert.equal(isBlockedNotificationHostname('open.feishu.cn'), false);
  });

  test('validateNotificationUrl rejects schemes, credentials, control chars, private hosts, and query/hash when disallowed', () => {
    assert.equal(validateNotificationUrl('').ok, false);
    assert.equal(validateNotificationUrl('https://example.com/\r\nX-Injected: 1').ok, false);
    assert.equal(validateNotificationUrl('file:///etc/passwd').ok, false);
    assert.equal(validateNotificationUrl('http://2130706433/hook').ok, false);
    assert.equal(validateNotificationUrl('http://0x7f000001/hook').ok, false);
    assert.equal(validateNotificationUrl('https://user:pass@example.com/hook').ok, false);
    assert.equal(validateNotificationUrl('http://127.0.0.1:8080/hook').ok, false);
    assert.equal(
      validateNotificationUrl('http://example.com/hook', { requireHttps: true }).ok,
      false,
    );
    assert.equal(
      validateNotificationUrl('https://api.resend.com/v1?foo=bar', { disallowQueryOrHash: true })
        .ok,
      false,
    );
    assert.equal(
      validateNotificationUrl('http://127.0.0.1:8080/hook', { allowPrivateNetworkUrls: true }).ok,
      true,
    );
    // Explicit requireHttps must NOT be silently downgraded by allowPrivateNetworkUrls
    assert.equal(
      validateNotificationUrl('http://127.0.0.1:8080/hook', {
        allowPrivateNetworkUrls: true,
        requireHttps: true,
      }).ok,
      false,
    );
  });

  test('assertResolvedHostSafe blocks DNS rebinding, dual-stack private IP, and returns normalized IPs', async () => {
    const privateResolved = await assertResolvedHostSafe('rebind.example.com', {
      resolveHostname: async () => ['93.184.216.34', '10.0.0.5'],
    });
    assert.equal(privateResolved.ok, false);

    const malformed = await assertResolvedHostSafe('weird.example.com', {
      resolveHostname: async () => ['not-an-ip'],
    });
    assert.equal(malformed.ok, false);

    const empty = await assertResolvedHostSafe('empty.example.com', {
      resolveHostname: async () => [],
    });
    assert.equal(empty.ok, false);

    const safe = await assertResolvedHostSafe('hooks.example.com', {
      resolveHostname: async () => [' 93.184.216.34 '],
    });
    assert.equal(safe.ok, true);
    if (safe.ok) {
      assert.deepEqual(safe.addresses, ['93.184.216.34']);
    }
  });

  test('sanitizeNotificationHeaders blocks forbidden, prototype, reserved, duplicate, and control-char headers', () => {
    assert.equal(sanitizeNotificationHeaders({ Host: 'evil.com' }).ok, false);
    assert.equal(sanitizeNotificationHeaders({ constructor: 'bad' }).ok, false);
    assert.equal(sanitizeNotificationHeaders({ 'X-Ansi': 'ok\x1b[31m' }).ok, false);
    assert.equal(
      sanitizeNotificationHeaders({ 'X-Custom': 'ok', 'X-Sig': 'bad' }, new Set(['x-sig'])).ok,
      false,
    );
    assert.equal(sanitizeNotificationHeaders({ 'X-Test': 'a', 'x-test': 'b' }).ok, false);
    assert.equal(sanitizeNotificationHeaders({ 'X-Test': 'ok\r\nEvil: 1' }).ok, false);

    const valid = sanitizeNotificationHeaders({ 'X-Trace-Id': 'trace-123' });
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.deepEqual(valid.headers, { 'x-trace-id': 'trace-123' });
    }
  });

  test('pinned socket HTTP transport requires pinnedAddresses for public hosts, blocks 3xx redirects, bounds response size, enforces timeouts, and honors AbortSignal', async () => {
    // Unpinned non-literal hostname must fail closed when allowPrivateNetworkUrls is not enabled
    await assert.rejects(
      () =>
        requestHttpBounded({
          method: 'POST',
          url: new URL('https://hooks.example.com/test'),
          headers: { 'content-type': 'application/json' },
          body: '{}',
          timeoutMs: 1000,
        }),
      /requires validated pinnedAddresses/,
    );

    await withLocalServer(
      (req, res) => {
        if (req.url === '/redirect') {
          res.statusCode = 302;
          res.setHeader('location', 'http://169.254.169.254/latest/meta-data');
          res.end();
          return;
        }
        if (req.url === '/huge') {
          res.statusCode = 200;
          res.end('A'.repeat(MAX_NOTIFICATION_RESPONSE_BODY_BYTES + 4096));
          return;
        }
        if (req.url === '/slow') {
          setTimeout(() => {
            res.statusCode = 200;
            res.end('late');
          }, 400);
          return;
        }
        res.statusCode = 200;
        res.setHeader('retry-after', '7');
        res.end('{"id":"ok-1"}');
      },
      async (baseUrl) => {
        await assert.rejects(
          () =>
            requestHttpBounded({
              method: 'POST',
              url: new URL(`${baseUrl}/redirect`),
              headers: { 'content-type': 'application/json' },
              body: '{}',
              timeoutMs: 1000,
              allowPrivateNetworkUrls: true,
            }),
          /Redirect response \(HTTP 302\) blocked/,
        );

        const huge = await requestHttpBounded({
          method: 'POST',
          url: new URL(`${baseUrl}/huge`),
          headers: { 'content-type': 'application/json' },
          body: '{}',
          timeoutMs: 2000,
          allowPrivateNetworkUrls: true,
        });
        assert.equal(huge.ok, true);
        assert.equal(huge.bodyText.length, MAX_NOTIFICATION_RESPONSE_BODY_BYTES);

        await assert.rejects(
          () =>
            requestHttpBounded({
              method: 'POST',
              url: new URL(`${baseUrl}/slow`),
              headers: { 'content-type': 'application/json' },
              body: '{}',
              timeoutMs: 60,
              allowPrivateNetworkUrls: true,
            }),
          /timed out/,
        );

        const ac = new AbortController();
        const originalReason = new Error('caller cancelled');
        ac.abort(originalReason);
        await assert.rejects(
          () =>
            requestHttpBounded({
              method: 'POST',
              url: new URL(`${baseUrl}/ok`),
              headers: { 'content-type': 'application/json' },
              body: '{}',
              timeoutMs: 1000,
              allowPrivateNetworkUrls: true,
              signal: ac.signal,
            }),
          /caller cancelled/,
        );
        // Must NOT mutate caller-owned signal.reason
        assert.equal(originalReason.name, 'Error');

        const okRes = await requestHttpBounded({
          method: 'POST',
          url: new URL(`${baseUrl}/ok`),
          headers: { 'content-type': 'application/json' },
          body: '{}',
          timeoutMs: 1000,
          allowPrivateNetworkUrls: true,
        });
        assert.equal(okRes.ok, true);
        assert.equal(okRes.retryAfterMs, 7000);
      },
    );
  });

  test('email recipient parser preserves quoted display names and rejects unquoted specials', () => {
    assert.deepEqual(
      parseEmailRecipientString(
        '"Doe, John" <john@example.com>, ops@example.com; lead@example.com',
      ),
      ['"Doe, John" <john@example.com>', 'ops@example.com', 'lead@example.com'],
    );
    assert.equal(isValidMailboxAddress('"Doe, John" <john@example.com>'), true);
    assert.equal(isValidMailboxAddress('Doe, John <john@example.com>'), false);
    assert.equal(isValidMailboxAddress('Alert\x1b <john@example.com>'), false);
  });

  test('parseRetryAfterMs handles delta seconds and HTTP-date values', () => {
    assert.equal(parseRetryAfterMs('12', 1000), 12_000);
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    assert.equal(parseRetryAfterMs('Thu, 01 Jan 2026 00:00:15 GMT', now), 15_000);
    assert.equal(parseRetryAfterMs('invalid', now), undefined);
  });
});

describe('notifications secret redaction & URL sanitization', () => {
  test('sanitizeNotificationUrl redacts capability paths, high-entropy tokens, queries, and credentials', () => {
    assert.equal(
      sanitizeNotificationUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc123secret456'),
      'https://open.feishu.cn/open-apis/bot/v2/hook/[REDACTED]',
    );
    assert.equal(
      sanitizeNotificationUrl('https://hooks.example.com/webhooks/my-secret-id?token=xyz'),
      'https://hooks.example.com/webhooks/[REDACTED]?[REDACTED]',
    );
    assert.equal(
      sanitizeNotificationUrl('https://user:pass@example.com/v1/abcd1234efgh5678ijkl9012'),
      'https://example.com/v1/[REDACTED]',
    );
    assert.equal(sanitizeNotificationUrl('not a url'), '[INVALID_URL]');
  });

  test('redactNotificationSecrets scrubs API keys, Bearer/Basic tokens, DSNs, query secrets, and explicit secrets', () => {
    const raw =
      'Failed calling smtps://mailer:s3cr3tPass@smtp.example.com:465 with Bearer eyJhbGciOiJIUzI1NiJ9 and key re_1234567890abcdef and ?token=tok999 and custom=my-explicit-secret';
    const redacted = redactNotificationSecrets(raw, ['my-explicit-secret']);
    assert.equal(redacted.includes('s3cr3tPass'), false);
    assert.equal(redacted.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.equal(redacted.includes('re_1234567890abcdef'), false);
    assert.equal(redacted.includes('tok999'), false);
    assert.equal(redacted.includes('my-explicit-secret'), false);
    assert.equal(redacted.includes('smtps://[REDACTED]:[REDACTED]@smtp.example.com:465'), true);
  });

  test('extractNotificationSecrets & redactStructuredFields scrub nested objects and handle cycles', () => {
    const secrets = extractNotificationSecrets(
      'https://hooks.example.com/hook/cap-token-9876?api_key=qsecret123',
      'hmac-secret-1234',
      { 'X-Api-Key': 'hdr-secret-5555', 'X-Trace': 'trace-1' },
    );
    assert.ok(secrets.includes('cap-token-9876'));
    assert.ok(secrets.includes('qsecret123'));
    assert.ok(secrets.includes('hmac-secret-1234'));
    assert.ok(secrets.includes('hdr-secret-5555'));

    const sharedLeaf = { label: 'shared-ok' };
    const cyclic: Record<string, unknown> = {
      password: 'top-secret-password',
      jwt: 'secret-jwt-value',
      assigned: 'keep-benign-word',
      compass: 'north',
      createdAt: new Date(Date.UTC(2026, 0, 1)),
      refA: sharedLeaf,
      refB: sharedLeaf,
      nested: { note: 'leaked hmac-secret-1234 here' },
    };
    cyclic.self = cyclic;
    const out = redactStructuredFields(cyclic, secrets) as Record<string, unknown>;
    assert.equal(out.password, '[REDACTED]');
    assert.equal(out.jwt, '[REDACTED]');
    assert.equal(out.assigned, 'keep-benign-word');
    assert.equal(out.compass, 'north');
    assert.equal(out.createdAt, '2026-01-01T00:00:00.000Z');
    assert.deepEqual(out.refA, { label: 'shared-ok' });
    assert.deepEqual(out.refB, { label: 'shared-ok' });
    assert.equal((out.nested as Record<string, unknown>).note, 'leaked [REDACTED] here');
    assert.equal(out.self, '[CIRCULAR]');
  });
});
