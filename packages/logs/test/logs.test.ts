import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  createConsoleLogSink,
  createLogger,
  createMemoryLogSink,
  createNoopLogger,
  isSensitiveKey,
  REDACTED_VALUE,
  redactLogFields,
  redactString,
  resolveLogLevel,
} from '../src/index.ts';

describe('@local-bi/logs', () => {
  test('emits structured JSON events with ts, level, event, and metadata bindings', () => {
    const sink = createMemoryLogSink();
    const fixedDate = new Date('2026-12-28T12:00:00.000Z');
    const logger = createLogger({
      level: 'debug',
      service: 'api',
      env: 'preview',
      domainId: 'template-demo',
      requestId: 'req-001',
      sink,
      now: () => fixedDate,
    });

    logger.info('api_listening', { port: 3001, cookieSecure: true });

    assert.equal(sink.entries.length, 1);
    assert.deepEqual(sink.entries[0], {
      ts: '2026-12-28T12:00:00.000Z',
      level: 'info',
      event: 'api_listening',
      service: 'api',
      env: 'preview',
      domainId: 'template-demo',
      requestId: 'req-001',
      port: 3001,
      cookieSecure: true,
    });

    sink.clear();
    assert.equal(sink.entries.length, 0);
  });

  test('filters events below configured log level and supports silent/noop loggers', () => {
    const sink = createMemoryLogSink();
    const logger = createLogger({ level: 'warn', sink });

    logger.debug('dbg_evt');
    logger.info('info_evt');
    logger.warn('warn_evt', { code: 'W1' });
    logger.error('err_evt', { code: 'E1' });

    assert.deepEqual(
      sink.entries.map((entry) => [entry.level, entry.event]),
      [
        ['warn', 'warn_evt'],
        ['error', 'err_evt'],
      ],
    );

    const silentSink = createMemoryLogSink();
    const silentLogger = createLogger({ level: 'silent', sink: silentSink });
    silentLogger.error('never_emitted');
    assert.equal(silentSink.entries.length, 0);

    const noop = createNoopLogger();
    assert.equal(noop.level, 'silent');
    noop.error('noop_evt');
    noop.child({ requestId: 'r1' }).warn('noop_child');
  });

  test('resolveLogLevel parses case-insensitive values and falls back cleanly', () => {
    assert.equal(resolveLogLevel('DEBUG'), 'debug');
    assert.equal(resolveLogLevel('  Info '), 'info');
    assert.equal(resolveLogLevel('warn'), 'warn');
    assert.equal(resolveLogLevel('ERROR'), 'error');
    assert.equal(resolveLogLevel('silent'), 'silent');
    assert.equal(resolveLogLevel('invalid'), 'info');
    assert.equal(resolveLogLevel('', 'warn'), 'warn');
    assert.equal(resolveLogLevel(undefined, 'error'), 'error');
  });

  test('child loggers inherit and override bindings without mutating parent', () => {
    const sink = createMemoryLogSink();
    const root = createLogger({ service: 'platform-core', env: 'prod', sink });
    const reqLogger = root.child({ requestId: 'req-42', domainId: 'demo' });
    const subLogger = reqLogger.child({ requestId: 'req-99', route: '/healthz' });

    root.info('root_evt');
    reqLogger.info('req_evt');
    subLogger.info('sub_evt', { ts: 'spoofed', level: 'error', event: 'spoofed' });

    assert.equal(sink.entries.length, 3);
    assert.equal(sink.entries[0]?.requestId, undefined);
    assert.equal(sink.entries[1]?.requestId, 'req-42');
    assert.equal(sink.entries[1]?.domainId, 'demo');
    assert.equal(sink.entries[2]?.requestId, 'req-99');
    assert.equal(sink.entries[2]?.route, '/healthz');
    // Reserved envelope fields cannot be spoofed by caller fields.
    assert.equal(sink.entries[2]?.level, 'info');
    assert.equal(sink.entries[2]?.event, 'sub_evt');
    assert.notEqual(sink.entries[2]?.ts, 'spoofed');
  });

  test('mandatorily redacts secrets, tokens, passwords, cookies, DSNs, AK/SK, and ou_* open IDs', () => {
    const sink = createMemoryLogSink();
    const logger = createLogger({ service: 'api', sink });
    const syntheticOpenId = 'ou_' + 'a1b2c3d4'.repeat(4);
    const syntheticJwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const syntheticAk = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');

    logger.error('auth_failure', {
      token: 'tok_secret_value',
      accessToken: 'acc_secret_value',
      refresh_token: 'ref_secret_value',
      password: 'super-secret-password',
      dbPasswd: 'pg-secret-pw',
      sessionSecret: 'sess-secret-123',
      authorization: 'Bearer topsecretbearer999',
      cookie: 'bi_sid=secret-cookie-val',
      'set-cookie': 'bi_sid=another-secret; HttpOnly',
      sentryDsn: 'https://publickey@glitchtip.internal/1',
      apiKey: 'api_key_secret_val',
      accessKeyId: syntheticAk,
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      ak: 'raw-ak-val',
      sk: 'raw-sk-val',
      openId: syntheticOpenId,
      nested: {
        message: `PG postgres://admin:s3cr3t@10.0.0.1:5432/app_base failed for feishu:${syntheticOpenId}`,
        headerText: `Authorization: Bearer mysecrettoken123456 and jwt ${syntheticJwt} and ${syntheticAk}`,
        queryUrl: 'https://example.test/cb?code=1&token=leakme999&client_secret=hidden42',
        cookieHeader: 'cookie: bi_sid=rawsessioncookie123',
        // Safe operational fields must stay intact.
        cookieSecure: true,
        stagesMs: {
          feishu_token_exchange: 14.5,
          identity_exchange: 8.2,
        },
      },
      controlPlanePgUrl: 'postgres://app_control_rw:hunter2@127.0.0.1:5432/app_base',
    });

    assert.equal(sink.entries.length, 1);
    const entry = sink.entries[0]!;
    const serialized = JSON.stringify(entry);

    for (const secret of [
      'tok_secret_value',
      'acc_secret_value',
      'ref_secret_value',
      'super-secret-password',
      'pg-secret-pw',
      'sess-secret-123',
      'topsecretbearer999',
      'secret-cookie-val',
      'another-secret',
      'publickey@glitchtip',
      'api_key_secret_val',
      syntheticAk,
      'wJalrXUtnFEMI',
      'raw-ak-val',
      'raw-sk-val',
      syntheticOpenId,
      's3cr3t',
      'mysecrettoken123456',
      syntheticJwt,
      'leakme999',
      'hidden42',
      'rawsessioncookie123',
      'hunter2',
    ]) {
      assert.equal(serialized.includes(secret), false, `Expected secret to be redacted: ${secret}`);
    }

    assert.equal(entry.token, REDACTED_VALUE);
    assert.equal(entry.password, REDACTED_VALUE);
    assert.equal(entry.cookie, REDACTED_VALUE);
    assert.equal(entry['set-cookie'], REDACTED_VALUE);
    assert.equal(entry.sentryDsn, REDACTED_VALUE);
    assert.equal(entry.ak, REDACTED_VALUE);
    assert.equal(entry.sk, REDACTED_VALUE);
    assert.equal(entry.openId, REDACTED_VALUE);
    assert.equal(
      entry.controlPlanePgUrl,
      `postgres://${REDACTED_VALUE}@127.0.0.1:5432/app_base`,
    );

    const nested = entry.nested as Record<string, unknown>;
    assert.equal(nested.cookieSecure, true);
    assert.deepEqual(nested.stagesMs, {
      feishu_token_exchange: 14.5,
      identity_exchange: 8.2,
    });
    assert.ok(String(nested.message).includes(`ou_${REDACTED_VALUE}`));
    assert.ok(String(nested.message).includes(`postgres://${REDACTED_VALUE}@10.0.0.1:5432/app_base`));
  });

  test('isSensitiveKey distinguishes credentials from benign operational metadata', () => {
    for (const sensitive of [
      'token',
      'accessToken',
      'refresh_token',
      'password',
      'secret',
      'clientSecret',
      'authorization',
      'cookie',
      'set-cookie',
      'cookieHeader',
      'dsn',
      'sentryDsn',
      'apiKey',
      'accessKeyId',
      'secretAccessKey',
      'privateKey',
      'ak',
      'sk',
      'openId',
      'open_id',
    ]) {
      assert.equal(isSensitiveKey(sensitive), true, `Expected sensitive key: ${sensitive}`);
    }

    for (const benign of [
      'cookieSecure',
      'feishu_token_exchange',
      'tokenTtlSeconds',
      'lakeRoot',
      'taskId',
      'domainId',
      'requestId',
      'statusCode',
      'providerId',
    ]) {
      assert.equal(isSensitiveKey(benign), false, `Expected benign key: ${benign}`);
    }
  });

  test('handles circular references, Error objects, BigInt, Date, Map, Set, and binary buffers safely', () => {
    const cyclic: Record<string, unknown> = { name: 'node-a' };
    cyclic.self = cyclic;

    const rootCause = new Error('postgres://u:pw123@db.local:5432/bi');
    const err = new Error('upstream failed with Bearer secret_token_xyz', { cause: rootCause });
    (err as Error & { code?: string }).code = 'ECONNREFUSED';

    const redacted = redactLogFields({
      cyclic,
      err,
      count: 42n,
      when: new Date('2026-12-28T00:00:00.000Z'),
      tags: new Set(['alpha', 'token=shouldhide']),
      meta: new Map<string, unknown>([
        ['ok', 'yes'],
        ['secret', 'no'],
      ]),
      rawBytes: new Uint8Array([1, 2, 3, 4]),
    });

    assert.equal((redacted.cyclic as Record<string, unknown>).self, '[Circular]');
    assert.equal(redacted.count, '42');
    assert.equal(redacted.when, '2026-12-28T00:00:00.000Z');
    assert.equal(redacted.rawBytes, '[Binary:4B]');
    assert.deepEqual(redacted.meta, { ok: 'yes', secret: REDACTED_VALUE });
    assert.deepEqual(redacted.tags, ['alpha', `token=${REDACTED_VALUE}`]);

    const errObj = redacted.err as Record<string, unknown>;
    assert.equal(errObj.name, 'Error');
    assert.equal(errObj.code, 'ECONNREFUSED');
    assert.equal(String(errObj.message).includes('secret_token_xyz'), false);
    const causeObj = errObj.cause as Record<string, unknown>;
    assert.equal(String(causeObj.message).includes('pw123'), false);
  });

  test('redactString masks standalone URLs, Bearer headers, and open IDs cleanly', () => {
    const openId = 'ou_' + 'f0e1d2c3'.repeat(4);
    assert.equal(
      redactString(`postgresql://user:p@ss@localhost:5432/db ${openId}`),
      `postgresql://${REDACTED_VALUE}@localhost:5432/db ou_${REDACTED_VALUE}`,
    );
    assert.equal(redactString(''), '');
  });

  test('console sink dispatches to matching console methods as valid single-line JSON', () => {
    const captured: Array<{ method: string; line: string }> = [];
    const origDebug = console.debug;
    const origInfo = console.info;
    const origWarn = console.warn;
    const origError = console.error;

    console.debug = (...args: unknown[]) => captured.push({ method: 'debug', line: String(args[0]) });
    console.info = (...args: unknown[]) => captured.push({ method: 'info', line: String(args[0]) });
    console.warn = (...args: unknown[]) => captured.push({ method: 'warn', line: String(args[0]) });
    console.error = (...args: unknown[]) => captured.push({ method: 'error', line: String(args[0]) });

    try {
      const logger = createLogger({
        level: 'debug',
        service: 'test-svc',
        sink: createConsoleLogSink(),
      });
      logger.debug('d_evt');
      logger.info('i_evt', { token: 'hide-me' });
      logger.warn('w_evt');
      logger.error('e_evt');
    } finally {
      console.debug = origDebug;
      console.info = origInfo;
      console.warn = origWarn;
      console.error = origError;
    }

    assert.equal(captured.length, 4);
    assert.deepEqual(
      captured.map((c) => c.method),
      ['debug', 'info', 'warn', 'error'],
    );
    for (const item of captured) {
      const parsed = JSON.parse(item.line) as Record<string, unknown>;
      assert.equal(parsed.service, 'test-svc');
      assert.equal(item.line.includes('hide-me'), false);
    }
  });
});
