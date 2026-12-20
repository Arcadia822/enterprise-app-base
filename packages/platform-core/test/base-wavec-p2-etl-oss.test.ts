import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';
import {
  InMemoryObjectStorageAdapter,
  LocalFilesystemObjectStorageAdapter,
  normalizeStorageKey,
  ObjectStorageConfigError,
  ObjectStorageError,
  resolveObjectStorageConfigFromEnv,
  S3CompatibleObjectStorageAdapter,
  signSigV4Request,
  UnsafeStorageKeyError,
  type ObjectStorageHttpResponse,
} from '../src/lake/object-storage.ts';
import {
  ManifestIntegrityError,
  verifyReleaseVersionIntegrity,
} from '../src/lake/release-pointer.ts';

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('BASE-WAVEC-P2-ETL-OSS TypeScript regression tests', () => {
  test('CARBON-S2-011: SigV4 sorts query params and headers in strict ASCII code-point order', () => {
    const fixedNowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    // In localeCompare, '_' < '-' and 'a' < 'B' in many locales, violating AWS SigV4 ASCII order ('-'=45 < '_'=95, 'B'=66 < 'a'=97).
    const signed = signSigV4Request({
      method: 'GET',
      canonicalUri: '/test-bucket/',
      queryParams: [
        ['k_underscore', '1'],
        ['k-hyphen', '2'],
        ['a_lower', '3'],
        ['B_upper', '4'],
        ['dup', 'z_val'],
        ['dup', 'A_val'],
        ['dup', 'a-val'],
      ],
      headers: {
        host: 's3.us-east-1.amazonaws.com',
        'x-amz-meta-z_key': '1',
        'x-amz-meta-z-key': '2',
      },
      payloadSha256: sha256Hex(''),
      accessKeyId: 'AKIAASCII',
      secretAccessKey: 'SecretAsciiKey',
      region: 'us-east-1',
      service: 's3',
      protocol: 'aws4',
      nowMs: fixedNowMs,
    });

    assert.equal(
      signed.canonicalQuery,
      'B_upper=4&a_lower=3&dup=A_val&dup=a-val&dup=z_val&k-hyphen=2&k_underscore=1',
    );
    const lines = signed.canonicalRequest.split('\n');
    const signedHeadersLine = lines[lines.length - 2]!;
    assert.ok(
      signedHeadersLine.indexOf('x-amz-meta-z-key') <
        signedHeadersLine.indexOf('x-amz-meta-z_key'),
      `Expected '-' header before '_' header, got ${signedHeadersLine}`,
    );

    const kDate = createHmac('sha256', 'AWS4SecretAsciiKey').update('20261220', 'utf8').digest();
    const kRegion = createHmac('sha256', kDate).update('us-east-1', 'utf8').digest();
    const kService = createHmac('sha256', kRegion).update('s3', 'utf8').digest();
    const kSigning = createHmac('sha256', kService).update('aws4_request', 'utf8').digest();
    const expectedSig = createHmac('sha256', kSigning)
      .update(signed.stringToSign, 'utf8')
      .digest('hex');
    assert.equal(signed.signature, expectedSig);
  });

  test('CARBON-S2-011: strict bucketName validation prevents host injection and dotted HTTPS buckets fall back to path style', () => {
    const badBuckets = [
      '',
      'a',
      'ab',
      'UpperCaseBucket',
      'evil.com/injected',
      'evil@host',
      'evil:9000',
      'bad..dots',
      'bad.-dash',
      'bad-.dash',
      '-leading-dash',
      'trailing-dash-',
      '192.168.1.1',
      'a'.repeat(64),
    ];
    for (const badBucket of badBuckets) {
      assert.throws(
        () =>
          resolveObjectStorageConfigFromEnv({
            OBJECT_STORAGE_DRIVER: 's3',
            OBJECT_STORAGE_ENDPOINT: 'https://s3.us-east-1.amazonaws.com',
            OBJECT_STORAGE_BUCKET: badBucket,
            OBJECT_STORAGE_ACCESS_KEY_ID: 'ak',
            OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk',
          }),
        ObjectStorageConfigError,
        `Should reject bucket ${JSON.stringify(badBucket)}`,
      );
      assert.throws(
        () =>
          new S3CompatibleObjectStorageAdapter({
            driver: 's3',
            endpoint: 'https://s3.us-east-1.amazonaws.com',
            region: 'us-east-1',
            bucket: badBucket,
            prefix: '',
            accessKeyId: 'ak',
            secretAccessKey: 'sk',
            addressingStyle: 'auto',
            signingProtocol: 'aws4',
            allowInsecureHttp: false,
          }),
        ObjectStorageConfigError,
        `Adapter should reject bucket ${JSON.stringify(badBucket)}`,
      );
    }

    // Dotted bucket over HTTPS in auto mode must force path-style to avoid wildcard TLS mismatch.
    const dottedAdapter = new S3CompatibleObjectStorageAdapter({
      driver: 'tos',
      endpoint: 'https://tos-s3-cn-beijing.volces.com',
      region: 'cn-beijing',
      bucket: 'my.dotted.lake',
      prefix: '',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      addressingStyle: 'auto',
      signingProtocol: 'aws4',
      allowInsecureHttp: false,
    });
    assert.equal(dottedAdapter.addressingStyle, 'path');
  });

  test('CARBON-S2-011: fetch sets redirect=manual, AbortSignal timeout, cancels undrained bodies, and honors Retry-After', async () => {
    const seenInits: Array<{
      readonly redirect?: string;
      readonly hasSignal: boolean;
    }> = [];
    const sleeps: number[] = [];
    let cancelledBodies = 0;
    let callNum = 0;

    const makeBody = () => ({
      cancel: async () => {
        cancelledBodies += 1;
      },
    });

    const adapter = new S3CompatibleObjectStorageAdapter(
      {
        driver: 's3',
        endpoint: 'https://s3.us-east-1.amazonaws.com',
        region: 'us-east-1',
        bucket: 'retry-lake',
        prefix: '',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
        addressingStyle: 'auto',
        signingProtocol: 'aws4',
        allowInsecureHttp: false,
      },
      {
        maxRetries: 2,
        requestTimeoutMs: 5000,
        sleepMs: async (ms) => {
          sleeps.push(ms);
        },
        fetchImpl: async (_url, init): Promise<ObjectStorageHttpResponse> => {
          callNum += 1;
          seenInits.push({
            redirect: init.redirect,
            hasSignal: init.signal instanceof AbortSignal,
          });
          if (callNum === 1) {
            return {
              status: 429,
              headers: { 'retry-after': '2' },
              body: makeBody(),
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          }
          if (callNum === 2) {
            return {
              status: 503,
              headers: {},
              body: makeBody(),
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          }
          return {
            status: 200,
            headers: { 'content-length': '4', etag: '"e1"' },
            body: makeBody(),
            arrayBuffer: async () => Buffer.from('PAR1').buffer,
          };
        },
      },
    );

    const head = await adapter.headObject('dom/v1/slice.parquet');
    assert.ok(head !== null);
    assert.equal(seenInits.length, 3);
    for (const seen of seenInits) {
      assert.equal(seen.redirect, 'manual');
      assert.equal(seen.hasSignal, true);
    }
    assert.deepEqual(sleeps, [2000, 500]);
    // 2 retried responses + 1 final HEAD response body all cancelled.
    assert.equal(cancelledBodies, 3);
  });

  test('CARBON-S2-011: LocalFilesystemObjectStorageAdapter.listObjects paginates in exact code-point order without reading/hashing files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'base-wavec-local-list-'));
    try {
      const adapter = new LocalFilesystemObjectStorageAdapter(root);
      await adapter.putObject('a/z.json', '{"z":1}');
      await adapter.putObject('a-file.json', '{"dash":1}');
      await adapter.putObject('a_file.json', '{"under":1}');
      await adapter.putObject('b/other.json', '{"other":1}');

      // ASCII order: '-' (45) < '/' (47) < '_' (95) -> a-file.json < a/z.json < a_file.json.
      const page1 = await adapter.listObjects('', { maxKeys: 1 });
      assert.equal(page1.length, 1);
      assert.equal(page1[0]!.key, 'a-file.json');
      assert.equal(page1[0]!.etag, null);

      const page2 = await adapter.listObjects('', { maxKeys: 3 });
      assert.deepEqual(
        page2.map((item) => item.key),
        ['a-file.json', 'a/z.json', 'a_file.json'],
      );
      for (const item of page2) {
        assert.equal(item.etag, null);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('CARBON-S2-012: TS supports OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF with strict op:// validation and zero stderr leak', () => {
    const resolvedRefs: string[] = [];
    const cfg = resolveObjectStorageConfigFromEnv(
      {
        OBJECT_STORAGE_DRIVER: 's3',
        OBJECT_STORAGE_ENDPOINT: 'https://s3.us-east-1.amazonaws.com',
        OBJECT_STORAGE_BUCKET: 'op-ref-lake',
        OBJECT_STORAGE_ACCESS_KEY_ID: 'ak-op',
        OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF: 'op://prod/lake/secret_key',
      },
      {
        readOpSecret: (ref) => {
          resolvedRefs.push(ref);
          return '  resolved-secret-value  ';
        },
      },
    );
    assert.deepEqual(resolvedRefs, ['op://prod/lake/secret_key']);
    assert.equal(cfg.secretAccessKey, 'resolved-secret-value');

    // Direct secret takes precedence over OP_REF.
    let called = false;
    const directCfg = resolveObjectStorageConfigFromEnv(
      {
        OBJECT_STORAGE_DRIVER: 's3',
        OBJECT_STORAGE_ENDPOINT: 'https://s3.us-east-1.amazonaws.com',
        OBJECT_STORAGE_BUCKET: 'op-ref-lake',
        OBJECT_STORAGE_ACCESS_KEY_ID: 'ak-op',
        OBJECT_STORAGE_SECRET_ACCESS_KEY: 'direct-secret',
        OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF: 'op://prod/lake/secret_key',
      },
      {
        readOpSecret: () => {
          called = true;
          return 'should-not-run';
        },
      },
    );
    assert.equal(called, false);
    assert.equal(directCfg.secretAccessKey, 'direct-secret');

    // Rejects flag injection, missing op:// prefix, whitespace, and control chars.
    for (const badRef of [
      '--vault=evil',
      '-h',
      'https://example.com/secret',
      'op://',
      'op://vault/item with space',
      'op://vault/item\ninjected',
    ]) {
      assert.throws(
        () =>
          resolveObjectStorageConfigFromEnv(
            {
              OBJECT_STORAGE_DRIVER: 's3',
              OBJECT_STORAGE_ENDPOINT: 'https://s3.us-east-1.amazonaws.com',
              OBJECT_STORAGE_BUCKET: 'op-ref-lake',
              OBJECT_STORAGE_ACCESS_KEY_ID: 'ak-op',
              OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF: badRef,
            },
            {
              readOpSecret: () => 'never',
            },
          ),
        ObjectStorageConfigError,
        `Should reject OP_REF ${JSON.stringify(badRef)}`,
      );
    }
  });

  test('CARBON-S2-020: verifyReleaseVersionIntegrity rejects NaN/Infinity JSON artifacts', async () => {
    const storage = new InMemoryObjectStorageAdapter();
    const badJson = Buffer.from('[{"amount": NaN}]', 'utf8');
    const badSha = sha256Hex(badJson);
    await storage.putObject('demo/lake/v=v-nan/ads/cube.json', badJson);
    const manifest = {
      domainId: 'demo',
      dataVersion: 'v-nan',
      generatedAt: '2026-12-20T12:00:00+08:00',
      artifacts: [
        {
          name: 'cube',
          path: 'ads/cube.json',
          rowCount: 1,
          byteSize: badJson.length,
          sha256: badSha,
          format: 'json',
        },
      ],
    };
    await storage.putObject(
      'demo/lake/v=v-nan/release-manifest.json',
      JSON.stringify(manifest),
    );
    await assert.rejects(
      () => verifyReleaseVersionIntegrity(storage, 'demo', 'v-nan'),
      ManifestIntegrityError,
    );
  });

  test('CARBON-S2-021: TS parity for IPv6 brackets, prefix/basePath, encoded control chars, non-XML 200 listing, and tos/oss region resolution', async () => {
    // Encoded control chars (%0a/%0d) rejected; harmless literal "v1..2" accepted.
    assert.throws(() => normalizeStorageKey('dom/a%0ab.json'), UnsafeStorageKeyError);
    assert.throws(() => normalizeStorageKey('dom/a%0db.json'), UnsafeStorageKeyError);
    assert.throws(() => normalizeStorageKey(' dom/a.json'), UnsafeStorageKeyError);
    assert.equal(normalizeStorageKey('dom/v=1..2/cube.parquet'), 'dom/v=1..2/cube.parquet');

    // IPv6 endpoint preserves brackets in host header and URL.
    const seenUrls: string[] = [];
    const seenHosts: string[] = [];
    const ipv6Adapter = new S3CompatibleObjectStorageAdapter(
      {
        driver: 's3',
        endpoint: 'http://[::1]:9000/minio',
        region: 'us-east-1',
        bucket: 'ipv6-lake',
        prefix: '/prod/',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
        addressingStyle: 'auto',
        signingProtocol: 'aws4',
        allowInsecureHttp: true,
      },
      {
        fetchImpl: async (url, init) => {
          seenUrls.push(url);
          seenHosts.push(init.headers.host ?? '');
          return {
            status: 200,
            headers: {},
            arrayBuffer: async () => Buffer.from('<html>not xml</html>', 'utf8').buffer,
          };
        },
      },
    );
    assert.equal(ipv6Adapter.addressingStyle, 'path');
    assert.equal(ipv6Adapter.keyPrefix, 'prod');

    // Non-XML 200 OK proxy/HTML response MUST fail loud instead of returning [].
    await assert.rejects(() => ipv6Adapter.listObjects('dom/'), ObjectStorageError);
    assert.ok(seenUrls[0]!.startsWith('http://[::1]:9000/minio/ipv6-lake/?'));
    assert.equal(seenHosts[0], '[::1]:9000');

    // Endpoint base-path traversal rejected.
    assert.throws(
      () =>
        resolveObjectStorageConfigFromEnv({
          OBJECT_STORAGE_DRIVER: 's3',
          OBJECT_STORAGE_ENDPOINT: 'https://gw.example.com/minio/../admin',
          OBJECT_STORAGE_BUCKET: 'test-lake',
          OBJECT_STORAGE_ACCESS_KEY_ID: 'ak',
          OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk',
        }),
      ObjectStorageConfigError,
    );

    // Unset region on tos/oss infers from hostname or fails loud (no silent us-east-1 trap).
    const inferredOss = resolveObjectStorageConfigFromEnv({
      OBJECT_STORAGE_DRIVER: 'oss',
      OBJECT_STORAGE_ENDPOINT: 'https://oss-cn-hangzhou-internal.aliyuncs.com',
      OBJECT_STORAGE_BUCKET: 'oss-lake',
      OBJECT_STORAGE_ACCESS_KEY_ID: 'ak',
      OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk',
    });
    assert.equal(inferredOss.region, 'cn-hangzhou');

    const inferredTos = resolveObjectStorageConfigFromEnv({
      OBJECT_STORAGE_DRIVER: 'tos',
      OBJECT_STORAGE_ENDPOINT: 'https://tos-s3-ap-southeast-1.bytepluses.com',
      OBJECT_STORAGE_BUCKET: 'tos-lake',
      OBJECT_STORAGE_ACCESS_KEY_ID: 'ak',
      OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk',
    });
    assert.equal(inferredTos.region, 'ap-southeast-1');

    assert.throws(
      () =>
        resolveObjectStorageConfigFromEnv({
          OBJECT_STORAGE_DRIVER: 'tos',
          OBJECT_STORAGE_ENDPOINT: 'https://tos-s3.vpc.example.internal',
          OBJECT_STORAGE_BUCKET: 'tos-lake',
          OBJECT_STORAGE_ACCESS_KEY_ID: 'ak',
          OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk',
        }),
      ObjectStorageConfigError,
    );
  });

  test('CARBON-S2-025: putObject rejects metadata control chars, protects x-amz-meta-sha256, and redacts adapter credentials', async () => {
    let capturedHeaders: Record<string, string> = {};
    const adapter = new S3CompatibleObjectStorageAdapter(
      {
        driver: 's3',
        endpoint: 'https://s3.us-east-1.amazonaws.com',
        region: 'us-east-1',
        bucket: 'secure-lake',
        prefix: '',
        accessKeyId: 'AKIA_SUPER_SECRET_ID',
        secretAccessKey: 'TOP_SECRET_ACCESS_KEY_VALUE',
        sessionToken: 'TOP_SECRET_SESSION_TOKEN',
        addressingStyle: 'auto',
        signingProtocol: 'aws4',
        allowInsecureHttp: false,
      },
      {
        fetchImpl: async (_url, init) => {
          capturedHeaders = { ...init.headers };
          return {
            status: 200,
            headers: { etag: '"ok"' },
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        },
      },
    );

    // Credentials must not leak in Object.keys, JSON.stringify, or util.inspect.
    const serialized = `${JSON.stringify(adapter)} ${inspect(adapter)} ${Object.keys(adapter).join(',')}`;
    assert.ok(!serialized.includes('AKIA_SUPER_SECRET_ID'));
    assert.ok(!serialized.includes('TOP_SECRET_ACCESS_KEY_VALUE'));
    assert.ok(!serialized.includes('TOP_SECRET_SESSION_TOKEN'));

    // Metadata control chars / unsafe header keys rejected across all adapters.
    const mem = new InMemoryObjectStorageAdapter();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'base-wavec-meta-'));
    try {
      const local = new LocalFilesystemObjectStorageAdapter(tmpRoot);
      for (const target of [adapter, mem, local]) {
        await assert.rejects(
          () =>
            target.putObject('dom/a.json', '{}', {
              metadata: { bad: 'line1\r\nX-Injected: true' },
            }),
          ObjectStorageConfigError,
        );
        await assert.rejects(
          () =>
            target.putObject('dom/a.json', '{}', {
              metadata: { 'bad:key': 'ok' },
            }),
          ObjectStorageConfigError,
        );
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }

    // User metadata cannot clobber adapter-computed x-amz-meta-sha256.
    const body = Buffer.from('{"ok":true}', 'utf8');
    await adapter.putObject('dom/a.json', body, {
      metadata: {
        sha256: '0000000000000000000000000000000000000000000000000000000000000000',
        owner: 'etl',
      },
    });
    assert.equal(capturedHeaders['x-amz-meta-sha256'], sha256Hex(body));
    assert.equal(capturedHeaders['x-amz-meta-owner'], 'etl');
  });
});
