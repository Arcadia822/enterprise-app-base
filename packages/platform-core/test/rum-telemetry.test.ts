import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, test } from 'node:test';
import type { ApiDomainExtension } from '@local-bi/contracts';
import { createLogger, createMemoryLogSink, type LogEvent } from '@local-bi/logs';
import { restoreVercelRequestUrl } from '../../../apps/api/src/vercel-handler.ts';
import {
  createDomainRouter,
  createPlatformRequestHandler,
  createPlatformServer,
  createRumRateLimiter,
  DomainRouteShadowingError,
  normalizeRumRoute,
  parseAndValidateRumPayload,
  RESERVED_PLATFORM_ROUTE_PREFIXES,
  resolveAuthConfigFromEnv,
  RUM_ALLOWED_STAGES,
  RUM_MAX_BODY_BYTES,
  RUM_MAX_DURATION_MS,
  RUM_MAX_METRICS_PER_BEACON,
  RUM_PLATFORM_ROUTES,
  type RumTelemetryEvent,
} from '../src/index.ts';

const TEST_DOMAIN_EXTENSION: ApiDomainExtension = {
  domainId: 'test-rum-domain',
  slices: [],
};

async function startTestServer(options?: {
  readonly allowedOrigins?: readonly string[];
  readonly allowedRoutes?: readonly string[];
  readonly onRumTelemetry?: (event: RumTelemetryEvent) => void | Promise<void>;
  readonly rateLimitMaxPerIp?: number;
  readonly rateLimitWindowMs?: number;
  readonly maxRateLimitBuckets?: number;
  readonly nowMs?: () => number;
  readonly logEntries?: LogEvent[];
}) {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'rum-telemetry-test-'));
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_ALLOW_MOCK_LOGIN: 'true',
    AUTH_SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    ...(options?.allowedOrigins ? { AUTH_ALLOWED_ORIGINS: options.allowedOrigins.join(',') } : {}),
  });
  const memorySink = createMemoryLogSink();
  const logger = createLogger({
    service: 'platform-core-test',
    domainId: TEST_DOMAIN_EXTENSION.domainId,
    level: 'debug',
    sink: {
      write: (entry) => {
        memorySink.write(entry);
        options?.logEntries?.push(entry);
      },
    },
  });

  const server = createPlatformServer({
    domainExtension: TEST_DOMAIN_EXTENSION,
    lakeRoot,
    logger,
    auth: {
      config: authConfig,
      ...(options?.nowMs ? { nowMs: options.nowMs } : {}),
    },
    controlPlane: { statePath: null },
    ...(options?.onRumTelemetry ? { onRumTelemetry: options.onRumTelemetry } : {}),
    ...(options?.allowedRoutes !== undefined ||
    options?.rateLimitMaxPerIp !== undefined ||
    options?.rateLimitWindowMs !== undefined ||
    options?.maxRateLimitBuckets !== undefined
      ? {
          telemetry: {
            ...(options.allowedRoutes !== undefined
              ? { allowedRoutes: options.allowedRoutes }
              : {}),
            ...(options.rateLimitMaxPerIp !== undefined
              ? { rateLimitMaxPerIp: options.rateLimitMaxPerIp }
              : {}),
            ...(options.rateLimitWindowMs !== undefined
              ? { rateLimitWindowMs: options.rateLimitWindowMs }
              : {}),
            ...(options.maxRateLimitBuckets !== undefined
              ? { maxRateLimitBuckets: options.maxRateLimitBuckets }
              : {}),
          },
        }
      : {}),
  });

  await new Promise<void>((resolveReady) => {
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    port: addr.port,
    baseUrl,
    close: async () => {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(lakeRoot, { recursive: true, force: true });
    },
  };
}

function sendRawHttpPost(
  port: number,
  path: string,
  headers: Record<string, string | string[]>,
  body: string,
): Promise<{ readonly statusCode: number; readonly body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'content-length': String(Buffer.byteLength(body, 'utf8')),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectPromise);
    req.end(body);
  });
}

describe('Zero-PII Web RUM Telemetry (platform-core)', () => {
  test('normalizeRumRoute keeps platform routes domain-agnostic, strips query/IDs, rejects PII/high-cardinality slugs, and honors explicit allowedRoutes', () => {
    // Built-in platform routes stay strictly domain-agnostic
    for (const platformRoute of ['/', '/permissions', '/docs', '/status', '/login', '/device']) {
      assert.ok(RUM_PLATFORM_ROUTES.has(platformRoute));
      assert.equal(normalizeRumRoute(platformRoute), platformRoute);
    }

    assert.equal(normalizeRumRoute('/?token=secret#section'), '/');
    assert.equal(normalizeRumRoute('/overview'), '/overview');
    assert.equal(normalizeRumRoute('/items/ITEM-2026-001?secret=abc#tab'), '/items');
    assert.equal(normalizeRumRoute('/people/u_12345'), '/people');
    assert.equal(normalizeRumRoute('/docs/getting-started'), '/docs');
    assert.equal(normalizeRumRoute('/custom-view/record-999'), '/custom-view');

    // High-cardinality / PII / digit-bearing / non-path inputs normalize to /other
    assert.equal(normalizeRumRoute('/13800138000'), '/other');
    assert.equal(normalizeRumRoute('/550e8400e29b41d4a716446655440000'), '/other');
    assert.equal(normalizeRumRoute('/550e8400-e29b-41d4-a716-446655440000'), '/other');
    assert.equal(normalizeRumRoute('/u-123456'), '/other');
    assert.equal(normalizeRumRoute('/user@example.com/settings'), '/other');
    assert.equal(normalizeRumRoute('//evil.example/items'), '/other');
    assert.equal(normalizeRumRoute('https://evil.example/items'), '/other');
    assert.equal(normalizeRumRoute('/../etc/passwd'), '/other');
    assert.equal(normalizeRumRoute('/items\\secret'), '/other');
    assert.equal(normalizeRumRoute('/items\n/foo'), '/other');
    assert.equal(normalizeRumRoute(''), '/other');
    assert.equal(normalizeRumRoute(null), '/other');
    assert.equal(normalizeRumRoute(42), '/other');

    // Explicit allowedRoutes strictly closes route cardinality
    assert.equal(
      normalizeRumRoute('/workspace-v2/id-1', { allowedRoutes: ['/workspace-v2'] }),
      '/workspace-v2',
    );
    assert.equal(
      normalizeRumRoute('/unlisted-route', { allowedRoutes: ['/workspace-v2'] }),
      '/other',
    );
    assert.equal(normalizeRumRoute('/status', { allowedRoutes: ['/workspace-v2'] }), '/status');
  });

  test('parseAndValidateRumPayload enforces strict allowlisted schema, bounds, and 4096 B limit', () => {
    const single = parseAndValidateRumPayload(
      JSON.stringify({
        route: '/items/ITEM-999?secret=abc',
        coldLoad: true,
        stage: 'first_usable',
        durationMs: 1245.678,
      }),
    );
    assert.equal(single.ok, true);
    if (single.ok) {
      assert.equal(single.payload.route, '/items');
      assert.equal(single.payload.coldLoad, true);
      assert.deepEqual(single.payload.metrics, [{ stage: 'first_usable', durationMs: 1245.68 }]);
    }

    const batch = parseAndValidateRumPayload(
      JSON.stringify({
        route: '/people/u_12345',
        coldLoad: false,
        metrics: [
          { stage: 'ttfb', durationMs: 42 },
          { stage: 'fcp', durationMs: 180.5 },
          { stage: 'authz', durationMs: 95 },
        ],
      }),
    );
    assert.equal(batch.ok, true);
    if (batch.ok) {
      assert.equal(batch.payload.route, '/people');
      assert.equal(batch.payload.coldLoad, false);
      assert.equal(batch.payload.metrics.length, 3);
    }

    // Reject unknown top-level keys (PII / prototype pollution)
    const unknownTop = parseAndValidateRumPayload(
      JSON.stringify({
        route: '/overview',
        stage: 'fcp',
        durationMs: 100,
        userId: 'u_123',
      }),
    );
    assert.equal(unknownTop.ok, false);
    if (!unknownTop.ok) assert.equal(unknownTop.statusCode, 400);

    const protoKey = parseAndValidateRumPayload(
      '{"__proto__":{"polluted":true},"stage":"fcp","durationMs":10}',
    );
    assert.equal(protoKey.ok, false);
    if (!protoKey.ok) assert.equal(protoKey.statusCode, 400);

    // Reject unknown metric entry keys
    const unknownMetricKey = parseAndValidateRumPayload(
      JSON.stringify({
        route: '/overview',
        metrics: [{ stage: 'fcp', durationMs: 120, email: 'a@b.example' }],
      }),
    );
    assert.equal(unknownMetricKey.ok, false);
    if (!unknownMetricKey.ok) assert.equal(unknownMetricKey.statusCode, 400);

    // Reject unknown stage
    const unknownStage = parseAndValidateRumPayload(
      JSON.stringify({ route: '/overview', stage: 'arbitrary_stage', durationMs: 50 }),
    );
    assert.equal(unknownStage.ok, false);
    if (!unknownStage.ok) assert.equal(unknownStage.statusCode, 400);

    // Reject negative / out-of-range durationMs
    for (const badDuration of [-1, -0.01, RUM_MAX_DURATION_MS + 1, '100', null]) {
      const res = parseAndValidateRumPayload(
        JSON.stringify({ route: '/overview', stage: 'fcp', durationMs: badDuration }),
      );
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.statusCode, 400);
    }

    // Reject > 16 metrics and empty metrics
    const emptyMetrics = parseAndValidateRumPayload(JSON.stringify({ route: '/', metrics: [] }));
    assert.equal(emptyMetrics.ok, false);
    if (!emptyMetrics.ok) assert.equal(emptyMetrics.statusCode, 400);

    const tooManyMetrics = parseAndValidateRumPayload(
      JSON.stringify({
        route: '/',
        metrics: Array.from({ length: RUM_MAX_METRICS_PER_BEACON + 1 }, (_, i) => ({
          stage: RUM_ALLOWED_STAGES[i % RUM_ALLOWED_STAGES.length],
          durationMs: i * 10,
        })),
      }),
    );
    assert.equal(tooManyMetrics.ok, false);
    if (!tooManyMetrics.ok) assert.equal(tooManyMetrics.statusCode, 400);

    // Reject oversized body (> 4096 bytes)
    const oversized = JSON.stringify({
      route: `/${'a'.repeat(RUM_MAX_BODY_BYTES + 32)}`,
      stage: 'fcp',
      durationMs: 100,
    });
    const oversizedRes = parseAndValidateRumPayload(oversized);
    assert.equal(oversizedRes.ok, false);
    if (!oversizedRes.ok) assert.equal(oversizedRes.statusCode, 413);
  });

  test('createRumRateLimiter enforces burst window and O(1) LRU caps bucket map size', () => {
    const limiter = createRumRateLimiter({
      windowMs: 60_000,
      maxRequests: 3,
      maxBuckets: 4,
    });

    assert.deepEqual(limiter.consume('10.0.0.1', 1000), { allowed: true });
    assert.deepEqual(limiter.consume('10.0.0.1', 2000), { allowed: true });
    assert.deepEqual(limiter.consume('10.0.0.1', 3000), { allowed: true });
    const blocked = limiter.consume('10.0.0.1', 4000);
    assert.equal(blocked.allowed, false);
    if (!blocked.allowed) {
      assert.ok(blocked.retryAfterSec >= 1);
    }

    // Window rolls forward -> allowed again
    assert.deepEqual(limiter.consume('10.0.0.1', 62_000), { allowed: true });

    // IP spray does not grow map beyond maxBuckets
    for (let i = 0; i < 20; i += 1) {
      limiter.consume(`192.0.2.${i}`, 62_000 + i);
      assert.ok(limiter.size() <= 4, `expected bucket count <= 4, got ${limiter.size()}`);
    }
  });

  test('POST /api/telemetry/rum accepts unauthenticated JSON & text/plain beacons, normalizes routes, logs zero-PII debug, and isolates hook errors', async () => {
    const receivedEvents: RumTelemetryEvent[] = [];
    const logEntries: LogEvent[] = [];
    const srv = await startTestServer({
      onRumTelemetry: (event) => {
        receivedEvents.push(event);
      },
      logEntries,
    });

    try {
      // 1. Single metric payload with dynamic entity route + query secret (application/json)
      const res1 = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          route: '/items/ITEM-999?secret=abc#panel',
          coldLoad: true,
          stage: 'first_usable',
          durationMs: 842.3,
        }),
      });
      assert.equal(res1.status, 202);
      assert.deepEqual(await res1.json(), { ok: true, accepted: 1 });

      // 2. Batch metric payload with text/plain (sendBeacon string mode)
      const res2 = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: JSON.stringify({
          route: '/people/u_12345',
          coldLoad: true,
          metrics: [
            { stage: 'ttfb', durationMs: 38 },
            { stage: 'fcp', durationMs: 210 },
            { stage: 'authz', durationMs: 112.5 },
          ],
        }),
      });
      assert.equal(res2.status, 202);
      assert.deepEqual(await res2.json(), { ok: true, accepted: 3 });

      assert.equal(receivedEvents.length, 2);
      assert.equal(receivedEvents[0]!.route, '/items');
      assert.equal(receivedEvents[0]!.domainId, TEST_DOMAIN_EXTENSION.domainId);
      assert.deepEqual(receivedEvents[0]!.metrics, [{ stage: 'first_usable', durationMs: 842.3 }]);
      assert.equal(receivedEvents[1]!.route, '/people');
      assert.deepEqual(receivedEvents[1]!.metrics, [
        { stage: 'ttfb', durationMs: 38 },
        { stage: 'fcp', durationMs: 210 },
        { stage: 'authz', durationMs: 112.5 },
      ]);

      // Verify debug logs contain ZERO PII, entity IDs, query params, or IP addresses
      const rumLogs = logEntries.filter((e) => e.event === 'web_rum_telemetry');
      assert.equal(rumLogs.length, 2);
      for (const entry of rumLogs) {
        assert.equal(entry.level, 'debug');
        const serialized = JSON.stringify(entry);
        assert.equal(serialized.includes('ITEM-999'), false);
        assert.equal(serialized.includes('secret=abc'), false);
        assert.equal(serialized.includes('u_12345'), false);
        assert.equal(serialized.includes('127.0.0.1'), false);
      }
    } finally {
      await srv.close();
    }

    // Throwing onRumTelemetry hook must be isolated and still return 202
    const throwingSrv = await startTestServer({
      onRumTelemetry: () => {
        throw new Error('sink failure');
      },
    });
    try {
      const res = await fetch(`${throwingSrv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ route: '/overview', stage: 'fcp', durationMs: 90 }),
      });
      assert.equal(res.status, 202);
      assert.deepEqual(await res.json(), { ok: true, accepted: 1 });
    } finally {
      await throwingSrv.close();
    }
  });

  test('POST /api/telemetry/rum rejects malformed payloads (400), oversized bodies (413), missing/unsupported content-type (415), and wrong method (405)', async () => {
    const srv = await startTestServer();
    try {
      const badKey = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          route: '/overview',
          stage: 'fcp',
          durationMs: 120,
          email: 'user@example.com',
        }),
      });
      assert.equal(badKey.status, 400);

      const badRange = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          route: '/overview',
          stage: 'fcp',
          durationMs: 999_999,
        }),
      });
      assert.equal(badRange.status, 400);

      const badStage = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          route: '/overview',
          stage: 'unknown_stage',
          durationMs: 100,
        }),
      });
      assert.equal(badStage.status, 400);

      const tooMany = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          route: '/overview',
          metrics: Array.from({ length: 17 }, () => ({ stage: 'fcp', durationMs: 10 })),
        }),
      });
      assert.equal(tooMany.status, 400);

      const oversizedBody = JSON.stringify({
        route: `/${'x'.repeat(5000)}`,
        stage: 'fcp',
        durationMs: 10,
      });
      const oversized = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversizedBody,
      });
      assert.equal(oversized.status, 413);

      const wrongCt = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: { 'content-type': 'application/xml' },
        body: '<rum/>',
      });
      assert.equal(wrongCt.status, 415);

      // Missing Content-Type must be rejected with 415
      const missingCt = await sendRawHttpPost(
        srv.port,
        '/api/telemetry/rum',
        {},
        JSON.stringify({ route: '/overview', stage: 'fcp', durationMs: 10 }),
      );
      assert.equal(missingCt.statusCode, 415);

      // Duplicate Content-Type header rejected with 415
      const dupCt = await sendRawHttpPost(
        srv.port,
        '/api/telemetry/rum',
        { 'content-type': ['application/json', 'text/plain'] },
        JSON.stringify({ route: '/overview', stage: 'fcp', durationMs: 10 }),
      );
      assert.equal(dupCt.statusCode, 415);

      const wrongMethod = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'GET',
      });
      assert.equal(wrongMethod.status, 405);
    } finally {
      await srv.close();
    }
  });

  test('POST/OPTIONS /api/telemetry/rum enforces origin/referer/sec-fetch-site checks, duplicate header denial, and non-spoofable per-IP rate limiting (429)', async () => {
    let now = 1_700_000_000_000;
    const srv = await startTestServer({
      allowedOrigins: ['https://trusted.example.com'],
      rateLimitMaxPerIp: 3,
      rateLimitWindowMs: 60_000,
      nowMs: () => now,
    });

    try {
      const validBody = JSON.stringify({
        route: '/overview',
        stage: 'fcp',
        durationMs: 150,
      });

      // OPTIONS preflight checks: allowed cross-origin, same-origin, and untrusted
      const preflightAllowed = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'OPTIONS',
        headers: { origin: 'https://trusted.example.com' },
      });
      assert.equal(preflightAllowed.status, 204);
      assert.equal(
        preflightAllowed.headers.get('access-control-allow-origin'),
        'https://trusted.example.com',
      );
      assert.equal(preflightAllowed.headers.get('access-control-allow-methods'), 'POST, OPTIONS');

      const preflightSameOrigin = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'OPTIONS',
        headers: { origin: srv.baseUrl },
      });
      assert.equal(preflightSameOrigin.status, 204);
      assert.equal(preflightSameOrigin.headers.get('access-control-allow-origin'), null);

      const preflightEvil = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example.net' },
      });
      assert.equal(preflightEvil.status, 403);

      // Untrusted cross-origin, opaque origin, cross-site Sec-Fetch-Site, untrusted Referer, and duplicate Origin all rejected BEFORE consuming rate quota
      const untrusted = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example.net',
        },
        body: validBody,
      });
      assert.equal(untrusted.status, 403);

      const opaque = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'null',
        },
        body: validBody,
      });
      assert.equal(opaque.status, 403);

      const crossSite = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'sec-fetch-site': 'cross-site',
        },
        body: validBody,
      });
      assert.equal(crossSite.status, 403);

      const badReferer = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          referer: 'https://evil.example.net/page',
        },
        body: validBody,
      });
      assert.equal(badReferer.status, 403);

      const dupOrigin = await sendRawHttpPost(
        srv.port,
        '/api/telemetry/rum',
        {
          'content-type': 'application/json',
          origin: [srv.baseUrl, 'https://evil.example.net'],
        },
        validBody,
      );
      assert.equal(dupOrigin.statusCode, 403);

      // Configured allowed origin accepted with ACAO header (quota #1)
      const trusted = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://trusted.example.com',
        },
        body: validBody,
      });
      assert.equal(trusted.status, 202);
      assert.equal(
        trusted.headers.get('access-control-allow-origin'),
        'https://trusted.example.com',
      );

      // Same-origin accepted (consumes quota #2 and #3)
      for (let i = 0; i < 2; i += 1) {
        const okRes = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: srv.baseUrl,
          },
          body: validBody,
        });
        assert.equal(okRes.status, 202);
      }

      // Spoofing X-Forwarded-For does NOT bypass per-IP rate limiting (still 429)
      const spoofed = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: srv.baseUrl,
          'x-forwarded-for': '203.0.113.99',
        },
        body: validBody,
      });
      assert.equal(spoofed.status, 429);
      assert.ok(Number(spoofed.headers.get('retry-after')) >= 1);

      // After sliding window passes, requests succeed again
      now += 61_000;
      const recovered = await fetch(`${srv.baseUrl}/api/telemetry/rum`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: srv.baseUrl,
        },
        body: validBody,
      });
      assert.equal(recovered.status, 202);
    } finally {
      await srv.close();
    }
  });

  test('Vercel request handler path rewrite reaches POST /api/telemetry/rum cleanly', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'rum-vercel-test-'));
    const captured: RumTelemetryEvent[] = [];
    const handler = createPlatformRequestHandler({
      domainExtension: TEST_DOMAIN_EXTENSION,
      lakeRoot,
      controlPlane: { statePath: null },
      onRumTelemetry: (event) => {
        captured.push(event);
      },
    });

    try {
      const restoredUrl = restoreVercelRequestUrl('/api?__path=api%2Ftelemetry%2Frum');
      assert.equal(restoredUrl, '/api/telemetry/rum');

      const body = JSON.stringify({
        route: '/docs/intro',
        stage: 'first_usable',
        durationMs: 312,
      });
      const req = Readable.from([Buffer.from(body, 'utf8')]) as unknown as IncomingMessage;
      req.method = 'POST';
      req.url = restoredUrl;
      req.headers = {
        host: 'app.example.com',
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body, 'utf8')),
      };
      (req as unknown as { socket: { remoteAddress: string } }).socket = {
        remoteAddress: '198.51.100.10',
      };

      let statusCode = 0;
      const responseChunks: Buffer[] = [];
      const mockRes = {
        headersSent: false,
        writableEnded: false,
        setHeader() {},
        writeHead(code: number) {
          statusCode = code;
          mockRes.headersSent = true;
          return mockRes;
        },
        end(chunk?: Buffer | string) {
          if (chunk) {
            responseChunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
          }
          mockRes.writableEnded = true;
        },
      };
      const res = mockRes as unknown as ServerResponse;

      await handler(req, res);
      assert.equal(statusCode, 202);
      assert.deepEqual(JSON.parse(Buffer.concat(responseChunks).toString('utf8')), {
        ok: true,
        accepted: 1,
      });
      assert.equal(captured.length, 1);
      assert.equal(captured[0]!.route, '/docs');
    } finally {
      await handler.close?.();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('/api/telemetry is reserved and cannot be shadowed by domain routes', () => {
    assert.ok(RESERVED_PLATFORM_ROUTE_PREFIXES.includes('/api/telemetry'));
    const router = createDomainRouter('test-rum-domain');
    assert.throws(
      () =>
        router.post('/api/telemetry/rum', async () => {
          // unreachable
        }),
      DomainRouteShadowingError,
    );
  });
});
