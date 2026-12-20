import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { resolveAuthConfigFromEnv } from '../src/auth/config.ts';
import {
  createObjectStorageFromConfig,
  InMemoryObjectStorageAdapter,
  LocalFilesystemObjectStorageAdapter,
  normalizeStorageKey,
  ObjectAlreadyExistsError,
  ObjectNotFoundError,
  ObjectStorageConfigError,
  ObjectStorageError,
  resolveObjectStorageConfigFromEnv,
  S3CompatibleObjectStorageAdapter,
  UnsafeStorageKeyError,
  type ObjectStorageHttpFetch,
} from '../src/lake/object-storage.ts';

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function independentVerifySigV4(input: {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: Uint8Array;
  readonly secretAccessKey: string;
  readonly protocol: 'aws4' | 'oss4';
  readonly canonicalUriOverride?: string;
}): { readonly signatureMatch: boolean; readonly canonicalRequest: string } {
  const parsed = new URL(input.url);
  const auth = input.headers.authorization ?? '';
  const prefix = input.protocol === 'oss4' ? 'OSS4-HMAC-SHA256' : 'AWS4-HMAC-SHA256';
  assert.ok(auth.startsWith(`${prefix} `), `Expected ${prefix} prefix in Authorization: ${auth}`);

  const headerFieldName = input.protocol === 'oss4' ? 'AdditionalHeaders' : 'SignedHeaders';
  const credMatch = new RegExp(
    `Credential=([^,]+),\\s*${headerFieldName}=([^,]*),\\s*Signature=([0-9a-f]+)`,
  ).exec(auth);
  assert.ok(credMatch, `Malformed ${input.protocol} Authorization header: ${auth}`);
  const scope = credMatch[1]!.split('/').slice(1).join('/');
  const headerListRaw = credMatch[2]!;
  const headerList = headerListRaw.length > 0 ? headerListRaw.split(';') : [];
  const providedSignature = credMatch[3]!;

  if (input.protocol === 'oss4') {
    for (const h of headerList) {
      assert.ok(
        !h.startsWith('x-oss-'),
        `OSS4 AdditionalHeaders must exclude x-oss-* headers, found: ${h}`,
      );
    }
  }

  const dateHeader = input.protocol === 'oss4' ? 'x-oss-date' : 'x-amz-date';
  const shaHeader = input.protocol === 'oss4' ? 'x-oss-content-sha256' : 'x-amz-content-sha256';
  const isoDate = input.headers[dateHeader]!;
  const payloadSha = input.headers[shaHeader]!;

  const expectedPayloadSha = sha256Hex(input.body ? Buffer.from(input.body) : '');
  assert.equal(payloadSha, expectedPayloadSha);

  const canonicalHeaderNames =
    input.protocol === 'oss4'
      ? Object.keys(input.headers)
          .filter((k) => k !== 'authorization')
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      : headerList;
  const canonicalHeaders = canonicalHeaderNames
    .map((h) => `${h}:${input.headers[h]!.trim().replace(/\s+/g, ' ')}\n`)
    .join('');

  const queryPairs = Array.from(parsed.searchParams.entries())
    .map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)] as const)
    .sort(([ka, va], [kb, vb]) => (ka < kb ? -1 : ka > kb ? 1 : va < vb ? -1 : va > vb ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const canonicalUri = input.canonicalUriOverride ?? parsed.pathname;
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri,
    queryPairs,
    canonicalHeaders,
    headerListRaw,
    payloadSha,
  ].join('\n');

  const stringToSign = [prefix, isoDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const [dateStamp, region, service, terminator] = scope.split('/');
  const keyRoot =
    input.protocol === 'oss4'
      ? `aliyun_v4${input.secretAccessKey}`
      : `AWS4${input.secretAccessKey}`;
  const kDate = createHmac('sha256', keyRoot).update(dateStamp!, 'utf8').digest();
  const kRegion = createHmac('sha256', kDate).update(region!, 'utf8').digest();
  const kService = createHmac('sha256', kRegion).update(service!, 'utf8').digest();
  const kSigning = createHmac('sha256', kService).update(terminator!, 'utf8').digest();
  const expectedSig = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  return {
    signatureMatch: expectedSig === providedSignature,
    canonicalRequest,
  };
}

describe('@local-bi/platform-core ObjectStorageAdapter', () => {
  test('PBT (seed 0x7051a11): rejects >= 220 generated unsafe storage keys across all adapters', async () => {
    const rng = createPrng(0x7051a11);
    const segmentUnsafeTokens = ['..', '.', '\\', '\0', '\n', '\r', '\t', '%2e%2e', '%2E%2E', '%2f', '%5c', '%00', '//'];
    const inlineUnsafeTokens = ['\\', '\0', '\n', '\r', '\t', '%2e%2e', '%2E%2E', '%2f', '%5c', '%00', '//'];
    const safeSegments = ['domain', 'lake', 'v=2026-12-10-01', 'ads', 'slice.parquet'];

    const tempRoot = mkdtempSync(join(tmpdir(), 'cbi7-key-pbt-'));
    try {
      const adapters = [
        new InMemoryObjectStorageAdapter({ prefix: 'pbt' }),
        new LocalFilesystemObjectStorageAdapter(tempRoot, { prefix: 'pbt' }),
        new S3CompatibleObjectStorageAdapter(
          {
            driver: 's3',
            endpoint: 'https://s3.us-east-1.amazonaws.com',
            region: 'us-east-1',
            bucket: 'lake-bucket',
            prefix: 'pbt',
            accessKeyId: 'ak',
            secretAccessKey: 'sk',
            addressingStyle: 'auto',
            signingProtocol: 'aws4',
            allowInsecureHttp: false,
          },
          {
            fetchImpl: async () => {
              throw new Error('fetch must not be called for unsafe keys');
            },
          },
        ),
      ];

      const fixedUnsafe = [
        '',
        '/',
        'domain/',
        '/domain/file.json',
        'domain//file.json',
        '..',
        '../secret.json',
        'domain/../secret.json',
        'domain/./file.json',
        'domain\\file.json',
        'domain/file\0.json',
        'domain/%2e%2e/file.json',
      ];

      const unsafeKeys: string[] = [...fixedUnsafe];
      for (let i = 0; i < 220; i += 1) {
        const tok = segmentUnsafeTokens[Math.floor(rng() * segmentUnsafeTokens.length)]!;
        const inlineTok = inlineUnsafeTokens[Math.floor(rng() * inlineUnsafeTokens.length)]!;
        const segA = safeSegments[Math.floor(rng() * safeSegments.length)]!;
        const segB = safeSegments[Math.floor(rng() * safeSegments.length)]!;
        const mode = Math.floor(rng() * 5);
        if (mode === 0) {
          unsafeKeys.push(`${segA}/${tok}/${segB}`);
        } else if (mode === 1) {
          unsafeKeys.push(`/${segA}/${segB}`);
        } else if (mode === 2) {
          unsafeKeys.push(`${segA}/${segB}/`);
        } else if (mode === 3) {
          unsafeKeys.push(`${segA}${inlineTok}${segB}`);
        } else {
          unsafeKeys.push(`${tok}/${segA}`);
        }
      }

      assert.ok(unsafeKeys.length >= 220);

      for (const badKey of unsafeKeys) {
        assert.throws(() => normalizeStorageKey(badKey), UnsafeStorageKeyError);
        for (const adapter of adapters) {
          await assert.rejects(() => adapter.headObject(badKey), UnsafeStorageKeyError);
          await assert.rejects(() => adapter.getObject(badKey), UnsafeStorageKeyError);
          await assert.rejects(() => adapter.putObject(badKey, 'x'), UnsafeStorageKeyError);
        }
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('InMemoryObjectStorageAdapter handles put/head/get/list, ifNoneMatch, and failOnPut', async () => {
    let putAttempts = 0;
    const store = new InMemoryObjectStorageAdapter({
      bucket: 'mem-lake',
      prefix: 'env/prod',
      nowMs: () => Date.UTC(2026, 11, 10, 12, 0, 0),
      failOnPut: (key, attempt) => {
        putAttempts = attempt;
        if (key.endsWith('boom.parquet')) {
          return new ObjectStorageError('injected put failure');
        }
        return null;
      },
    });

    const payload = Buffer.from('PAR1testPAR1', 'ascii');
    const head = await store.putObject('dom-a/lake/v=v1/ads/cube.parquet', payload, {
      contentType: 'application/vnd.apache.parquet',
      ifNoneMatch: true,
    });
    assert.equal(head.key, 'dom-a/lake/v=v1/ads/cube.parquet');
    assert.equal(head.byteSize, payload.length);
    assert.equal(head.sha256, sha256Hex(payload));

    await assert.rejects(
      () => store.putObject('dom-a/lake/v=v1/ads/cube.parquet', payload, { ifNoneMatch: true }),
      ObjectAlreadyExistsError,
    );
    await assert.rejects(
      () => store.putObject('dom-a/lake/v=v1/ads/boom.parquet', payload),
      ObjectStorageError,
    );
    assert.ok(putAttempts >= 3);

    const fetched = await store.getObject('dom-a/lake/v=v1/ads/cube.parquet');
    assert.deepEqual(fetched, payload);
    assert.equal(await store.headObject('dom-a/lake/v=v1/missing.json'), null);
    await assert.rejects(
      () => store.getObject('dom-a/lake/v=v1/missing.json'),
      ObjectNotFoundError,
    );

    await store.putObject('dom-a/lake/v=v1/release-manifest.json', '{"ok":true}');
    const listed = await store.listObjects('dom-a/lake/v=v1/');
    assert.deepEqual(
      listed.map((i) => i.key),
      ['dom-a/lake/v=v1/ads/cube.parquet', 'dom-a/lake/v=v1/release-manifest.json'],
    );
    for (const item of listed) {
      const roundtrip = await store.getObject(item.key);
      assert.equal(roundtrip.length, item.byteSize);
    }
  });

  test('LocalFilesystemObjectStorageAdapter enforces symlink containment and atomic wx exclusion', async () => {
    const tempBase = mkdtempSync(join(tmpdir(), 'cbi7-localfs-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'cbi7-outside-'));
    try {
      writeFileSync(join(outsideDir, 'secret.txt'), 'secret-data');
      const adapter = new LocalFilesystemObjectStorageAdapter(tempBase, { prefix: 'lake' });

      const data = Buffer.from('{"version":"v1"}', 'utf8');
      const head = await adapter.putObject('dom-1/lake/v=v1/release-manifest.json', data, {
        ifNoneMatch: true,
      });
      assert.equal(head.sha256, sha256Hex(data));
      assert.deepEqual(
        await adapter.getObject('dom-1/lake/v=v1/release-manifest.json'),
        data,
      );

      await assert.rejects(
        () =>
          adapter.putObject('dom-1/lake/v=v1/release-manifest.json', '{"version":"tampered"}', {
            ifNoneMatch: true,
          }),
        ObjectAlreadyExistsError,
      );
      assert.deepEqual(
        await adapter.getObject('dom-1/lake/v=v1/release-manifest.json'),
        data,
      );

      const linkDir = join(tempBase, 'lake', 'dom-1', 'lake', 'v=v2');
      mkdirSync(linkDir, { recursive: true });
      symlinkSync(join(outsideDir, 'secret.txt'), join(linkDir, 'escape.json'));

      await assert.rejects(
        () => adapter.getObject('dom-1/lake/v=v2/escape.json'),
        UnsafeStorageKeyError,
      );
      await assert.rejects(
        () => adapter.headObject('dom-1/lake/v=v2/escape.json'),
        UnsafeStorageKeyError,
      );
      await assert.rejects(
        () => adapter.putObject('dom-1/lake/v=v2/escape.json', 'x'),
        UnsafeStorageKeyError,
      );
      await assert.rejects(
        () => adapter.listObjects('dom-1/lake/v=v2/'),
        UnsafeStorageKeyError,
      );

      symlinkSync(outsideDir, join(tempBase, 'lake', 'dom-1', 'escape-dir'));
      await assert.rejects(
        () => adapter.getObject('dom-1/escape-dir/secret.txt'),
        UnsafeStorageKeyError,
      );
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('S3CompatibleObjectStorageAdapter signs aws4/oss4 accurately, retries transient failures, and parses ListObjectsV2', async () => {
    const fixedNowMs = Date.UTC(2026, 11, 10, 14, 30, 45);
    const seenRequests: Array<{
      readonly url: string;
      readonly method: string;
      readonly headers: Record<string, string>;
      readonly body?: Uint8Array;
    }> = [];

    const ossFetch: ObjectStorageHttpFetch = async (url, init) => {
      seenRequests.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (init.method === 'PUT' && seenRequests.length === 1) {
        return {
          status: 503,
          headers: {},
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      if (init.method === 'PUT') {
        return {
          status: 200,
          headers: { etag: '"oss-etag-1"' },
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      if (init.method === 'HEAD') {
        return {
          status: 200,
          headers: {
            'content-length': '12',
            'x-oss-meta-sha256': sha256Hex('PAR1bodyPAR1'),
            etag: '"oss-etag-1"',
          },
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      if (init.method === 'GET' && url.includes('list-type=2')) {
        const page = url.includes('continuation-token=tok2') ? 2 : 1;
        const xml =
          page === 1
            ? `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok2</NextContinuationToken><Contents><Key>pfx/dom/a%26b.parquet</Key><Size>12</Size><ETag>"e1"</ETag><LastModified>2026-12-10T14:30:45Z</LastModified></Contents></ListBucketResult>`
            : `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>pfx/dom/c.json</Key><Size>4</Size><ETag>"e2"</ETag><LastModified>2026-12-10T14:30:46Z</LastModified></Contents></ListBucketResult>`;
        return {
          status: 200,
          headers: {},
          arrayBuffer: async () => Buffer.from(xml, 'utf8').buffer,
        };
      }
      return {
        status: 404,
        headers: {},
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };

    const ossAdapter = new S3CompatibleObjectStorageAdapter(
      {
        driver: 'oss',
        endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
        region: 'cn-hangzhou',
        bucket: 'lake-prod',
        prefix: 'pfx',
        accessKeyId: 'oss-ak-1',
        secretAccessKey: 'oss-sk-1',
        sessionToken: 'sts-tok-1',
        addressingStyle: 'auto',
        signingProtocol: 'oss4',
        signingService: 'oss',
        allowInsecureHttp: false,
      },
      {
        fetchImpl: ossFetch,
        nowMs: () => fixedNowMs,
        sleepMs: async () => {},
        maxRetries: 2,
      },
    );
    assert.equal(ossAdapter.addressingStyle, 'virtual-hosted');

    const putRes = await ossAdapter.putObject('dom/cube.parquet', 'PAR1bodyPAR1', {
      ifNoneMatch: true,
    });
    assert.equal(putRes.etag, '"oss-etag-1"');
    assert.equal(seenRequests.length, 2);

    const putReq = seenRequests[1]!;
    assert.equal(
      putReq.url,
      'https://lake-prod.oss-cn-hangzhou.aliyuncs.com/pfx/dom/cube.parquet',
    );
    assert.equal(putReq.headers['x-oss-date'], '20261210T143045Z');
    assert.equal(putReq.headers['x-oss-security-token'], 'sts-tok-1');
    assert.equal(putReq.headers['if-none-match'], '*');
    const ossVerified = independentVerifySigV4({
      method: 'PUT',
      url: putReq.url,
      headers: putReq.headers,
      body: putReq.body,
      secretAccessKey: 'oss-sk-1',
      protocol: 'oss4',
      canonicalUriOverride: '/lake-prod/pfx/dom/cube.parquet',
    });
    assert.equal(ossVerified.signatureMatch, true);

    const headRes = await ossAdapter.headObject('dom/cube.parquet');
    assert.equal(headRes?.byteSize, 12);
    assert.equal(headRes?.sha256, sha256Hex('PAR1bodyPAR1'));

    const listed = await ossAdapter.listObjects('dom/');
    assert.deepEqual(
      listed.map((i) => [i.key, i.byteSize]),
      [
        ['dom/a%26b.parquet', 12],
        ['dom/c.json', 4],
      ],
    );
    const listReq = seenRequests[3]!;
    const listVerified = independentVerifySigV4({
      method: 'GET',
      url: listReq.url,
      headers: listReq.headers,
      secretAccessKey: 'oss-sk-1',
      protocol: 'oss4',
      canonicalUriOverride: '/lake-prod/',
    });
    assert.equal(listVerified.signatureMatch, true);

    const tosRequests: Array<{ url: string; headers: Record<string, string>; body?: Uint8Array }> = [];
    const tosAdapter = new S3CompatibleObjectStorageAdapter(
      {
        driver: 'tos',
        endpoint: 'https://tos-s3-cn-beijing.volces.com',
        region: 'cn-beijing',
        bucket: 'tos-lake',
        prefix: '',
        accessKeyId: 'tos-ak',
        secretAccessKey: 'tos-sk',
        addressingStyle: 'auto',
        signingProtocol: 'aws4',
        signingService: 's3',
        allowInsecureHttp: false,
      },
      {
        nowMs: () => fixedNowMs,
        sleepMs: async () => {},
        fetchImpl: async (url, init) => {
          tosRequests.push({ url, headers: init.headers, body: init.body });
          if (init.method === 'PUT') {
            return {
              status: 412,
              headers: {},
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          }
          return {
            status: 404,
            headers: {},
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        },
      },
    );
    assert.equal(tosAdapter.addressingStyle, 'virtual-hosted');
    assert.equal(tosAdapter.signingService, 's3');
    await assert.rejects(
      () => tosAdapter.putObject('dom/v1/manifest.json', '{}', { ifNoneMatch: true }),
      ObjectAlreadyExistsError,
    );
    assert.ok(
      tosRequests[0]!.headers.authorization?.includes('/cn-beijing/s3/aws4_request'),
      `Expected AWS4 s3 scope for tos-s3 endpoint: ${tosRequests[0]!.headers.authorization}`,
    );
    assert.equal(
      independentVerifySigV4({
        method: 'PUT',
        url: tosRequests[0]!.url,
        headers: tosRequests[0]!.headers,
        body: tosRequests[0]!.body,
        secretAccessKey: 'tos-sk',
        protocol: 'aws4',
      }).signatureMatch,
      true,
    );
    await assert.rejects(
      () => tosAdapter.getObject('dom/v1/missing.json'),
      ObjectNotFoundError,
    );

    const minioRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    const minioAdapter = new S3CompatibleObjectStorageAdapter(
      {
        driver: 's3',
        endpoint: 'http://127.0.0.1:9000',
        region: 'us-east-1',
        bucket: 'local-bucket',
        prefix: '',
        accessKeyId: 'minio-ak',
        secretAccessKey: 'minio-sk',
        addressingStyle: 'auto',
        signingProtocol: 'aws4',
        signingService: 's3',
        allowInsecureHttp: true,
      },
      {
        nowMs: () => fixedNowMs,
        fetchImpl: async (url, init) => {
          minioRequests.push({ url, headers: init.headers });
          return {
            status: 200,
            headers: {},
            arrayBuffer: async () => Buffer.from('ok', 'utf8').buffer,
          };
        },
      },
    );
    assert.equal(minioAdapter.addressingStyle, 'path');
    const minioBuf = await minioAdapter.getObject('dom/v1/a.json');
    assert.equal(minioBuf.toString('utf8'), 'ok');
    assert.equal(minioRequests[0]!.url, 'http://127.0.0.1:9000/local-bucket/dom/v1/a.json');
    assert.equal(minioRequests[0]!.headers.host, '127.0.0.1:9000');
    assert.equal(
      independentVerifySigV4({
        method: 'GET',
        url: minioRequests[0]!.url,
        headers: minioRequests[0]!.headers,
        secretAccessKey: 'minio-sk',
        protocol: 'aws4',
      }).signatureMatch,
      true,
    );

    const nsAdapter = new S3CompatibleObjectStorageAdapter(
      {
        driver: 's3',
        endpoint: 'http://127.0.0.1:9000',
        region: 'us-east-1',
        bucket: 'ns-bucket',
        prefix: 'wh',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
        addressingStyle: 'path',
        signingProtocol: 'aws4',
        signingService: 's3',
        allowInsecureHttp: true,
      },
      {
        nowMs: () => fixedNowMs,
        fetchImpl: async () => ({
          status: 200,
          headers: { 'content-type': 'application/xml' },
          arrayBuffer: async () =>
            Buffer.from(
              '<s3:ListBucketResult><s3:IsTruncated>false</s3:IsTruncated>' +
                '<s3:Contents><s3:Key>wh/dom/a&amp;lt;b.parquet</s3:Key><s3:Size>42</s3:Size></s3:Contents>' +
                '</s3:ListBucketResult>',
              'utf8',
            ).buffer,
        }),
      },
    );
    const nsListed = await nsAdapter.listObjects('dom/');
    assert.equal(nsListed.length, 1);
    assert.equal(nsListed[0]!.key, 'dom/a&lt;b.parquet');
    assert.equal(nsListed[0]!.byteSize, 42);
  });

  test('resolveObjectStorageConfigFromEnv and resolveAuthConfigFromEnv default safely to local and fail closed on invalid settings', () => {
    const defaultAuth = resolveAuthConfigFromEnv({});
    assert.equal(defaultAuth.objectStorage.driver, 'local');
    assert.equal(defaultAuth.objectStorage.region, 'us-east-1');
    assert.equal(defaultAuth.objectStorage.addressingStyle, 'auto');
    assert.equal(defaultAuth.objectStorage.signingProtocol, 'aws4');

    const ossCfg = resolveObjectStorageConfigFromEnv({
      OBJECT_STORAGE_DRIVER: 'oss',
      OBJECT_STORAGE_ENDPOINT: 'https://oss-cn-shanghai.aliyuncs.com',
      OBJECT_STORAGE_REGION: 'cn-shanghai',
      OBJECT_STORAGE_BUCKET: 'my-bucket',
      OBJECT_STORAGE_PREFIX: '/lake-root/',
      OBJECT_STORAGE_ACCESS_KEY_ID: 'ak-1',
      OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk-1',
    });
    assert.equal(ossCfg.driver, 'oss');
    assert.equal(ossCfg.signingProtocol, 'oss4');
    assert.equal(ossCfg.signingService, 'oss');
    assert.equal(ossCfg.prefix, 'lake-root');

    const memAdapter = createObjectStorageFromConfig(
      resolveObjectStorageConfigFromEnv({ OBJECT_STORAGE_DRIVER: 'memory' }),
    );
    assert.equal(memAdapter.backendName, 'memory');

    assert.throws(
      () => resolveObjectStorageConfigFromEnv({ OBJECT_STORAGE_DRIVER: 'gcs' }),
      ObjectStorageConfigError,
    );
    assert.throws(
      () =>
        resolveObjectStorageConfigFromEnv({
          OBJECT_STORAGE_DRIVER: 's3',
          OBJECT_STORAGE_ENDPOINT: 'http://127.0.0.1:9000',
          OBJECT_STORAGE_BUCKET: 'test-bkt',
          OBJECT_STORAGE_ACCESS_KEY_ID: 'ak',
          OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk',
        }),
      ObjectStorageConfigError,
    );
    assert.throws(
      () =>
        resolveObjectStorageConfigFromEnv({
          OBJECT_STORAGE_DRIVER: 'tos',
          OBJECT_STORAGE_ENDPOINT: 'https://tos-s3-cn-beijing.volces.com',
          OBJECT_STORAGE_BUCKET: 'test-bkt',
        }),
      ObjectStorageConfigError,
    );

    // CARBON-S2-007: Non-S3 native Volcengine/BytePlus TOS endpoints fail closed with actionable guidance.
    const nativeTosHosts = [
      'tos-cn-beijing.volces.com',
      'tos-cn-beijing.ivolces.com',
      'tos-ap-southeast-1.bytepluses.com',
      'tos-ap-southeast-1.bytepluses.com.cn',
      'tos-cn-beijing.vpc.example.internal',
      'tos-ap-southeast-1.vpc.example.internal',
      'tos.volces.com',
      'my-bucket.tos-cn-beijing.volces.com',
    ];
    for (const nativeHost of nativeTosHosts) {
      for (const drv of ['tos', 's3'] as const) {
        assert.throws(
          () =>
            resolveObjectStorageConfigFromEnv({
              OBJECT_STORAGE_DRIVER: drv,
              OBJECT_STORAGE_ENDPOINT: `https://${nativeHost}`,
              OBJECT_STORAGE_REGION: 'cn-beijing',
              OBJECT_STORAGE_BUCKET: 'tos-lake',
              OBJECT_STORAGE_ACCESS_KEY_ID: 'ak-tos',
              OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk-tos',
            }),
          (err: unknown) =>
            err instanceof ObjectStorageConfigError &&
            err.message.includes('tos-s3-') &&
            err.message.includes('OBJECT_STORAGE_SIGNING_SERVICE=s3'),
          `resolveObjectStorageConfigFromEnv(${drv}) should reject native TOS host ${nativeHost}`,
        );
        assert.throws(
          () =>
            new S3CompatibleObjectStorageAdapter({
              driver: drv,
              endpoint: `https://${nativeHost}`,
              region: 'cn-beijing',
              bucket: 'tos-lake',
              prefix: '',
              accessKeyId: 'ak-tos',
              secretAccessKey: 'sk-tos',
              addressingStyle: 'auto',
              signingProtocol: 'aws4',
              allowInsecureHttp: false,
            }),
          ObjectStorageConfigError,
          `S3CompatibleObjectStorageAdapter(${drv}) should reject native TOS host ${nativeHost}`,
        );
      }
    }

    // Explicit signingService="tos" with aws4 fails closed even on tos-s3-* endpoints.
    assert.throws(
      () =>
        resolveObjectStorageConfigFromEnv({
          OBJECT_STORAGE_DRIVER: 'tos',
          OBJECT_STORAGE_ENDPOINT: 'https://tos-s3-cn-beijing.volces.com',
          OBJECT_STORAGE_REGION: 'cn-beijing',
          OBJECT_STORAGE_BUCKET: 'tos-lake',
          OBJECT_STORAGE_SIGNING_PROTOCOL: 'aws4',
          OBJECT_STORAGE_SIGNING_SERVICE: 'tos',
          OBJECT_STORAGE_ACCESS_KEY_ID: 'ak-tos',
          OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk-tos',
        }),
      ObjectStorageConfigError,
    );
    assert.throws(
      () =>
        new S3CompatibleObjectStorageAdapter({
          driver: 'tos',
          endpoint: 'https://tos-s3-cn-beijing.volces.com',
          region: 'cn-beijing',
          bucket: 'tos-lake',
          prefix: '',
          accessKeyId: 'ak-tos',
          secretAccessKey: 'sk-tos',
          addressingStyle: 'auto',
          signingProtocol: 'aws4',
          signingService: 'tos',
          allowInsecureHttp: false,
        }),
      ObjectStorageConfigError,
    );

    for (const endpointHost of [
      'tos-s3-cn-beijing.volces.com',
      'tos-s3-cn-beijing.bytepluses.com.cn',
      'tos-s3-cn-beijing.ivolces.com',
      'tos-s3-ap-southeast-1.bytepluses.com',
      'tos-s3-cn-beijing.vpc.example.internal',
    ]) {
      const tosS3Cfg = resolveObjectStorageConfigFromEnv({
        OBJECT_STORAGE_DRIVER: 'tos',
        OBJECT_STORAGE_ENDPOINT: `https://${endpointHost}`,
        OBJECT_STORAGE_REGION: 'cn-beijing',
        OBJECT_STORAGE_BUCKET: 'tos-lake',
        OBJECT_STORAGE_ACCESS_KEY_ID: 'ak-tos',
        OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk-tos',
      });
      assert.equal(tosS3Cfg.addressingStyle, 'auto');
      assert.equal(
        tosS3Cfg.signingService,
        's3',
        `Expected default signingService=s3 for ${endpointHost}`,
      );
      const tosS3Adapter = createObjectStorageFromConfig(tosS3Cfg) as S3CompatibleObjectStorageAdapter;
      assert.equal(
        tosS3Adapter.addressingStyle,
        'virtual-hosted',
        `Expected auto addressingStyle=virtual-hosted for ${endpointHost}`,
      );
      assert.equal(tosS3Adapter.signingService, 's3');

      const directAdapter = new S3CompatibleObjectStorageAdapter({
        driver: 'tos',
        endpoint: `https://${endpointHost}`,
        region: 'cn-beijing',
        bucket: 'tos-lake',
        prefix: '',
        accessKeyId: 'ak-tos',
        secretAccessKey: 'sk-tos',
        addressingStyle: 'auto',
        signingProtocol: 'aws4',
        allowInsecureHttp: false,
      });
      assert.equal(directAdapter.addressingStyle, 'virtual-hosted');
      assert.equal(directAdapter.signingService, 's3');
    }

    // Localhost/IP/custom-port TOS mocks still resolve to path style under auto addressing
    const localTosAdapter = new S3CompatibleObjectStorageAdapter({
      driver: 'tos',
      endpoint: 'http://127.0.0.1:9000',
      region: 'cn-beijing',
      bucket: 'tos-lake',
      prefix: '',
      accessKeyId: 'ak-tos',
      secretAccessKey: 'sk-tos',
      addressingStyle: 'auto',
      signingProtocol: 'aws4',
      allowInsecureHttp: true,
    });
    assert.equal(localTosAdapter.addressingStyle, 'path');

    // Generic S3 driver auto-detects BytePlus public endpoints and VPC tos-s3-* endpoints as virtual-hosted,
    // while keeping custom-port mocks and generic internal S3 hosts path-style
    for (const s3TosHost of [
      'tos-s3-ap-southeast-1.bytepluses.com',
      'tos-s3-ap-southeast-1.vpc.example.internal',
      'tos-s3.vpc.example.internal',
    ]) {
      const s3TosCfg = resolveObjectStorageConfigFromEnv({
        OBJECT_STORAGE_DRIVER: 's3',
        OBJECT_STORAGE_ENDPOINT: `https://${s3TosHost}`,
        OBJECT_STORAGE_REGION: 'ap-southeast-1',
        OBJECT_STORAGE_BUCKET: 's3-lake',
        OBJECT_STORAGE_ACCESS_KEY_ID: 'ak-s3',
        OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk-s3',
      });
      const s3TosAdapter = createObjectStorageFromConfig(s3TosCfg) as S3CompatibleObjectStorageAdapter;
      assert.equal(
        s3TosAdapter.addressingStyle,
        'virtual-hosted',
        `Expected driver=s3 auto addressingStyle=virtual-hosted for ${s3TosHost}`,
      );
      assert.equal(s3TosAdapter.signingService, 's3');
    }

    const customPortTosS3Adapter = new S3CompatibleObjectStorageAdapter({
      driver: 's3',
      endpoint: 'https://tos-s3-ap-southeast-1.vpc.example.internal:9443',
      region: 'ap-southeast-1',
      bucket: 's3-lake',
      prefix: '',
      accessKeyId: 'ak-s3',
      secretAccessKey: 'sk-s3',
      addressingStyle: 'auto',
      signingProtocol: 'aws4',
      allowInsecureHttp: false,
    });
    assert.equal(customPortTosS3Adapter.addressingStyle, 'path');

    const customInternalS3Adapter = new S3CompatibleObjectStorageAdapter({
      driver: 's3',
      endpoint: 'https://s3.vpc.example.internal',
      region: 'us-east-1',
      bucket: 's3-lake',
      prefix: '',
      accessKeyId: 'ak-s3',
      secretAccessKey: 'sk-s3',
      addressingStyle: 'auto',
      signingProtocol: 'aws4',
      allowInsecureHttp: false,
    });
    assert.equal(customInternalS3Adapter.addressingStyle, 'path');
  });

  test('S3CompatibleObjectStorageAdapter decodes numeric XML entities, enforces endpoint hardening, resolves local path-style, and guards pagination loops', async () => {
    const fixedNowMs = Date.UTC(2026, 11, 11, 10, 0, 0);

    const minioXmlAdapter = new S3CompatibleObjectStorageAdapter(
      {
        driver: 's3',
        endpoint: 'http://localhost:9000',
        region: 'us-east-1',
        bucket: 'local-bi',
        prefix: 'wh',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
        addressingStyle: 'auto',
        signingProtocol: 'aws4',
        signingService: 's3',
        allowInsecureHttp: true,
      },
      {
        nowMs: () => fixedNowMs,
        fetchImpl: async () => ({
          status: 200,
          headers: { 'content-type': 'application/xml' },
          arrayBuffer: async () =>
            Buffer.from(
              '<ListBucketResult><IsTruncated>false</IsTruncated>' +
                '<Contents><Key>wh/dom/quote&#x22;&#39;&amp;#34;.json</Key><Size>15</Size>' +
                '<ETag>&#34;d41d8cd98f00b204e9800998ecf8427e&#34;</ETag></Contents>' +
                '</ListBucketResult>',
              'utf8',
            ).buffer,
        }),
      },
    );
    assert.equal(minioXmlAdapter.addressingStyle, 'path');
    const xmlItems = await minioXmlAdapter.listObjects('dom/');
    assert.equal(xmlItems.length, 1);
    assert.equal(xmlItems[0]!.key, `dom/quote"'&#34;.json`);
    assert.equal(xmlItems[0]!.etag, '"d41d8cd98f00b204e9800998ecf8427e"');

    const pathEndpoints = [
      'http://localhost:9000',
      'http://minio.localhost:9000',
      'http://127.0.0.1:9000',
      'http://[::1]:9000',
      'https://s3.us-east-1.amazonaws.com:8443',
    ];
    for (const endpoint of pathEndpoints) {
      const adapter = new S3CompatibleObjectStorageAdapter({
        driver: 's3',
        endpoint,
        region: 'us-east-1',
        bucket: 'test-bucket',
        prefix: '',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
        addressingStyle: 'auto',
        signingProtocol: 'aws4',
        allowInsecureHttp: true,
      });
      assert.equal(adapter.addressingStyle, 'path', `Expected path style for ${endpoint}`);
    }

    const envCfgYes = resolveObjectStorageConfigFromEnv({
      OBJECT_STORAGE_DRIVER: 's3',
      OBJECT_STORAGE_ENDPOINT: 'http://127.0.0.1:9000',
      OBJECT_STORAGE_BUCKET: 'local-bi',
      OBJECT_STORAGE_ACCESS_KEY_ID: 'ak',
      OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk',
      OBJECT_STORAGE_ALLOW_INSECURE_HTTP: 'yes',
    });
    assert.equal(envCfgYes.allowInsecureHttp, true);

    const badEndpoints = [
      'http://user:pass@127.0.0.1:9000',
      'https://@s3.us-east-1.amazonaws.com',
      'https://s3.us-east-1.amazonaws.com?foo=bar',
      'https://s3.us-east-1.amazonaws.com?',
      'https://s3.us-east-1.amazonaws.com#frag',
      'https://s3.us-east-1.amazonaws.com#',
      'https://s3.us-east-1.amazonaws.com/bad path',
      'https://s3.us-east-1.amazonaws.com/bad\\path',
      'https://s3.us-east-1.amazonaws.com/bad\u0000path',
    ];
    for (const badEndpoint of badEndpoints) {
      assert.throws(
        () =>
          resolveObjectStorageConfigFromEnv({
            OBJECT_STORAGE_DRIVER: 's3',
            OBJECT_STORAGE_ENDPOINT: badEndpoint,
            OBJECT_STORAGE_BUCKET: 'test-bkt',
            OBJECT_STORAGE_ACCESS_KEY_ID: 'ak',
            OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk',
            OBJECT_STORAGE_ALLOW_INSECURE_HTTP: 'true',
          }),
        ObjectStorageConfigError,
        `resolveObjectStorageConfigFromEnv should reject ${JSON.stringify(badEndpoint)}`,
      );
      assert.throws(
        () =>
          new S3CompatibleObjectStorageAdapter({
            driver: 's3',
            endpoint: badEndpoint,
            region: 'us-east-1',
            bucket: 'test-bkt',
            prefix: '',
            accessKeyId: 'ak',
            secretAccessKey: 'sk',
            addressingStyle: 'path',
            signingProtocol: 'aws4',
            allowInsecureHttp: true,
          }),
        ObjectStorageConfigError,
        `S3CompatibleObjectStorageAdapter should reject ${JSON.stringify(badEndpoint)}`,
      );
    }

    assert.throws(
      () =>
        new S3CompatibleObjectStorageAdapter({
          driver: 's3',
          endpoint: 'http://127.0.0.1:9000',
          region: 'us-east-1',
          bucket: 'test-bkt',
          prefix: '',
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
          addressingStyle: 'path',
          signingProtocol: 'aws4',
          allowInsecureHttp: false,
        }),
      ObjectStorageConfigError,
    );

    const loopAdapter = new S3CompatibleObjectStorageAdapter(
      {
        driver: 's3',
        endpoint: 'http://127.0.0.1:9000',
        region: 'us-east-1',
        bucket: 'test-bkt',
        prefix: '',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
        addressingStyle: 'path',
        signingProtocol: 'aws4',
        allowInsecureHttp: true,
      },
      {
        nowMs: () => fixedNowMs,
        fetchImpl: async () => ({
          status: 200,
          headers: {},
          arrayBuffer: async () =>
            Buffer.from(
              '<ListBucketResult><IsTruncated>true</IsTruncated>' +
                '<NextContinuationToken>stuck-token</NextContinuationToken>' +
                '<Contents><Key>dom/a.json</Key><Size>2</Size></Contents>' +
                '</ListBucketResult>',
              'utf8',
            ).buffer,
        }),
      },
    );
    await assert.rejects(() => loopAdapter.listObjects('dom/'), ObjectStorageError);
  });

  test('OSS4 and S3 path-style listObjects sign matching /<bucket>/ requestPath and canonicalUri (CARBON-S2-007)', async () => {
    const fixedNowMs = Date.UTC(2026, 11, 15, 8, 0, 0);

    for (const spec of [
      {
        label: 'oss4-path-style',
        driver: 'oss' as const,
        endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
        region: 'cn-hangzhou',
        bucket: 'lake-oss',
        signingProtocol: 'oss4' as const,
        signingService: 'oss',
        allowInsecureHttp: false,
      },
      {
        label: 's3-aws4-path-style',
        driver: 's3' as const,
        endpoint: 'http://127.0.0.1:9000',
        region: 'us-east-1',
        bucket: 'lake-s3',
        signingProtocol: 'aws4' as const,
        signingService: 's3',
        allowInsecureHttp: true,
      },
    ]) {
      const seen: Array<{ url: string; headers: Record<string, string> }> = [];
      const adapter = new S3CompatibleObjectStorageAdapter(
        {
          driver: spec.driver,
          endpoint: spec.endpoint,
          region: spec.region,
          bucket: spec.bucket,
          prefix: 'pfx',
          accessKeyId: 'ak-path',
          secretAccessKey: 'sk-path',
          addressingStyle: 'path',
          signingProtocol: spec.signingProtocol,
          signingService: spec.signingService,
          allowInsecureHttp: spec.allowInsecureHttp,
        },
        {
          nowMs: () => fixedNowMs,
          fetchImpl: async (url, init) => {
            seen.push({ url, headers: init.headers });
            return {
              status: 200,
              headers: { 'content-type': 'application/xml' },
              arrayBuffer: async () =>
                Buffer.from(
                  '<ListBucketResult><IsTruncated>false</IsTruncated>' +
                    '<Contents><Key>pfx/dom/v1/slice.parquet</Key><Size>16</Size></Contents>' +
                    '</ListBucketResult>',
                  'utf8',
                ).buffer,
            };
          },
        },
      );

      assert.equal(adapter.addressingStyle, 'path', spec.label);
      const listed = await adapter.listObjects('dom/');
      assert.equal(listed.length, 1, spec.label);
      assert.equal(listed[0]!.key, 'dom/v1/slice.parquet', spec.label);
      assert.equal(seen.length, 1, spec.label);

      const parsedUrl = new URL(seen[0]!.url);
      assert.equal(parsedUrl.pathname, `/${spec.bucket}/`, `${spec.label} requestPath must end with /`);
      const verified = independentVerifySigV4({
        method: 'GET',
        url: seen[0]!.url,
        headers: seen[0]!.headers,
        secretAccessKey: 'sk-path',
        protocol: spec.signingProtocol,
      });
      assert.equal(
        verified.canonicalRequest.split('\n')[1],
        `/${spec.bucket}/`,
        `${spec.label} canonicalUri must match requestPath /${spec.bucket}/`,
      );
      assert.equal(verified.signatureMatch, true, `${spec.label} signature must verify cleanly`);
    }
  });
});
