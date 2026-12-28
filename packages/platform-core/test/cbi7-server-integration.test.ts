import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  AdminReleasePointerStatusResponse,
  ApiDomainExtension,
  ColumnWhitelist,
  DatasetManifestResponse,
  DatasetTaxonomyManifest,
} from '@local-bi/contracts';
import {
  createPlatformServer,
  InMemoryControlPlaneStore,
  InMemoryObjectStorageAdapter,
  ManifestIntegrityError,
  resolveAuthConfigFromEnv,
  S3CompatibleObjectStorageAdapter,
  verifyReleaseVersionIntegrity,
  type ObjectStorageHttpFetch,
} from '../src/index.ts';

const DEMO_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const DEMO_EXTENSION: ApiDomainExtension = {
  domainId: 'demo-lake-bi',
  slices: [
    {
      name: 'monthly_cube',
      lakeArtifact: 'ads/monthly_cube.json',
      wave: 1,
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_agg_cube',
      targetKind: 'ledger_row',
      orderBy: ['biz_month'],
    },
    {
      name: 'project_board',
      lakeArtifact: 'ads/project_board.json',
      wave: 1,
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_project_board',
      targetKind: 'ledger_row',
      orderBy: ['project_id'],
    },
  ],
  columnWhitelists: DEMO_WHITELIST,
  drilldownConfig: {
    lakeGlob: 'dwd/active_rows.json',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'biz_date DESC',
  },
  mcpTools: [
    { name: 'query_demo_cube', description: 'Read demo cube', readOnly: true },
  ],
};

function makeParquetStubBytes(tag: string): Buffer {
  const body = Buffer.from(`footer:${tag}`, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length, 0);
  return Buffer.concat([Buffer.from('PAR1', 'ascii'), body, len, Buffer.from('PAR1', 'ascii')]);
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function seedImmutableVersionInStorage(
  storage: InMemoryObjectStorageAdapter,
  controlPlane: InMemoryControlPlaneStore,
  domainId: string,
  version: string,
  options: { readonly promote: boolean },
): Promise<{ readonly parquetBytes: Buffer; readonly jsonBytes: Buffer; readonly manifestSha256: string }> {
  const { promote } = options;
  const parquetBytes = makeParquetStubBytes(`${domainId}-${version}-cube`);
  const jsonBytes = Buffer.from(JSON.stringify([{ biz_month: '2026-12', version, is_synthetic: true }]), 'utf8');
  const boardParquet = makeParquetStubBytes(`${domainId}-${version}-board`);
  const boardJson = Buffer.from(JSON.stringify([{ project_id: 'P1', version, is_synthetic: true }]), 'utf8');

  await storage.putObject(`${domainId}/lake/v=${version}/ads/monthly_cube.parquet`, parquetBytes, {
    contentType: 'application/vnd.apache.parquet',
    ifNoneMatch: true,
  });
  await storage.putObject(`${domainId}/lake/v=${version}/ads/monthly_cube.json`, jsonBytes, {
    contentType: 'application/json; charset=utf-8',
    ifNoneMatch: true,
  });
  await storage.putObject(`${domainId}/lake/v=${version}/ads/project_board.parquet`, boardParquet, {
    contentType: 'application/vnd.apache.parquet',
    ifNoneMatch: true,
  });
  await storage.putObject(`${domainId}/lake/v=${version}/ads/project_board.json`, boardJson, {
    contentType: 'application/json; charset=utf-8',
    ifNoneMatch: true,
  });

  const manifestObj = {
    domainId,
    dataVersion: version,
    generatedAt: '2026-12-10T12:00:00.000Z',
    isSynthetic: true,
    sourceMode: 'local-synthetic',
    artifacts: [
      {
        name: 'monthly_cube',
        path: 'ads/monthly_cube.parquet',
        rowCount: 1,
        byteSize: parquetBytes.length,
        sha256: sha256Hex(parquetBytes),
        format: 'parquet',
        alternates: {
          json: {
            path: 'ads/monthly_cube.json',
            byteSize: jsonBytes.length,
            sha256: sha256Hex(jsonBytes),
          },
        },
      },
      {
        name: 'project_board',
        path: 'ads/project_board.parquet',
        rowCount: 1,
        byteSize: boardParquet.length,
        sha256: sha256Hex(boardParquet),
        format: 'parquet',
        alternates: {
          json: {
            path: 'ads/project_board.json',
            byteSize: boardJson.length,
            sha256: sha256Hex(boardJson),
          },
        },
      },
    ],
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifestObj, null, 2) + '\n', 'utf8');
  const manifestSha256 = sha256Hex(manifestBuf);
  await storage.putObject(`${domainId}/lake/v=${version}/release-manifest.json`, manifestBuf, {
    contentType: 'application/json; charset=utf-8',
    ifNoneMatch: true,
  });

  await controlPlane.registerLakeReleaseVersion({
    domainId,
    dataVersion: version,
    manifestPath: `lake/v=${version}/release-manifest.json`,
    manifestSha256,
    artifactCount: 2,
    totalByteSize: parquetBytes.length + jsonBytes.length + boardParquet.length + boardJson.length,
    storageBackend: storage.backendName,
    storageBucket: storage.bucketName,
    storagePrefix: storage.keyPrefix,
    isSynthetic: true,
    sourceMode: 'local-synthetic',
    manifestJson: manifestObj,
    publishedBy: 'etl-test',
    publishedAt: '2026-12-10T12:00:00.000Z',
    verifiedAt: '2026-12-10T12:00:00.000Z',
  });

  if (promote) {
    await controlPlane.promoteReleasePointer({
      domainId,
      targetVersion: version,
      manifestPath: `lake/v=${version}/release-manifest.json`,
      manifestSha256,
      storageBackend: storage.backendName,
      storageBucket: storage.bucketName,
      storagePrefix: storage.keyPrefix,
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      switchedBy: 'etl-test',
      reason: 'publish',
    });
  }

  return { parquetBytes, jsonBytes, manifestSha256 };
}

async function loginMock(baseUrl: string, persona: string): Promise<{ readonly accessToken: string }> {
  const loginRes = await fetch(
    `${baseUrl}/api/auth/mock/login?persona=${encodeURIComponent(persona)}&returnTo=/overview`,
    { redirect: 'manual' },
  );
  const cookies: string[] = [];
  const collectCookies = (res: Response) => {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const entry of raw) {
      const pair = entry.split(';')[0];
      if (pair) cookies.push(pair);
    }
  };
  collectCookies(loginRes);
  const cbLoc = loginRes.headers.get('location')!;
  const cbUrl = cbLoc.startsWith('http') ? cbLoc : `${baseUrl}${cbLoc}`;
  const cbRes = await fetch(cbUrl, {
    redirect: 'manual',
    headers: { cookie: cookies.join('; ') },
  });
  collectCookies(cbRes);
  const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
    method: 'POST',
    headers: { cookie: cookies.join('; '), origin: baseUrl },
  });
  assert.equal(refreshRes.status, 200);
  const refreshBody = (await refreshRes.json()) as { readonly accessToken: string };
  return { accessToken: refreshBody.accessToken };
}

describe('CBI-7 Platform Server ObjectStorage & Control-Plane Pointer E2E', () => {
  test('serves Parquet & JSON slices from ObjectStorageAdapter and supports admin status + fast atomic rollback', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi7-server-e2e-'));
    const storage = new InMemoryObjectStorageAdapter({ bucket: 'test-lake-bucket', prefix: 'lakehouse' });
    const controlPlane = new InMemoryControlPlaneStore();

    const v1 = await seedImmutableVersionInStorage(storage, controlPlane, DEMO_EXTENSION.domainId, 'v1-init', {
      promote: true,
    });
    const v2 = await seedImmutableVersionInStorage(storage, controlPlane, DEMO_EXTENSION.domainId, 'v2-next', {
      promote: true,
    });

    const server = createPlatformServer({
      domainExtension: DEMO_EXTENSION,
      lakeRoot: tmpRoot,
      objectStorage: storage,
      controlPlane: { store: controlPlane },
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: 'test-session-secret-with-at-least-32-bytes-length',
          COOKIE_SECURE: 'false',
        }),
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const readyRes = await fetch(`${baseUrl}/readyz`);
      assert.equal(readyRes.status, 200);
      const readyBody = (await readyRes.json()) as {
        ok: boolean;
        activeVersion: string;
        releaseExists: boolean;
        storageBackend: string;
        pointerRevision: number;
      };
      assert.equal(readyBody.ok, true);
      assert.equal(readyBody.activeVersion, 'v2-next');
      assert.equal(readyBody.releaseExists, true);
      assert.equal(readyBody.storageBackend, 'memory');
      assert.equal(readyBody.pointerRevision, 2);

      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(manifestRes.status, 200);
      const manifest = (await manifestRes.json()) as DatasetManifestResponse;
      assert.equal(manifest.dataVersion, 'v2-next');
      assert.equal(manifest.storageBackend, 'memory');
      assert.equal(manifest.isSynthetic, true);
      assert.equal(manifest.sourceMode, 'local-synthetic');
      const cubeSlice = manifest.slices.find((s) => s.name === 'monthly_cube');
      assert.ok(cubeSlice);
      assert.equal(cubeSlice.format, 'parquet');
      assert.equal(cubeSlice.sha256, sha256Hex(v2.parquetBytes));
      assert.match(cubeSlice.url, /\/slices\/demo-lake-bi\/v2-next\/ads\/monthly_cube\.parquet\?/);

      const parquetRes = await fetch(`${baseUrl}${cubeSlice.url}`);
      assert.equal(parquetRes.status, 200);
      assert.equal(parquetRes.headers.get('content-type'), 'application/vnd.apache.parquet');
      const fetchedParquet = Buffer.from(await parquetRes.arrayBuffer());
      assert.equal(fetchedParquet.subarray(0, 4).toString('ascii'), 'PAR1');
      assert.equal(sha256Hex(fetchedParquet), sha256Hex(v2.parquetBytes));

      const jsonManifestRes = await fetch(`${baseUrl}/api/datasets/manifest?format=json`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(jsonManifestRes.status, 200);
      const jsonManifest = (await jsonManifestRes.json()) as DatasetManifestResponse;
      const jsonCube = jsonManifest.slices.find((s) => s.name === 'monthly_cube');
      assert.ok(jsonCube);
      assert.equal(jsonCube.format, 'json');
      assert.equal(jsonCube.sha256, sha256Hex(v2.jsonBytes));
      const jsonSliceRes = await fetch(`${baseUrl}${jsonCube.url}`);
      assert.equal(jsonSliceRes.status, 200);
      assert.equal(jsonSliceRes.headers.get('content-type'), 'application/json; charset=utf-8');
      assert.deepEqual(await jsonSliceRes.json(), JSON.parse(v2.jsonBytes.toString('utf8')));

      const badFmtRes = await fetch(`${baseUrl}/api/datasets/manifest?format=csv`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(badFmtRes.status, 400);

      const nonAdminStatus = await fetch(`${baseUrl}/api/control/release-pointer`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(nonAdminStatus.status, 403);

      const adminStatusRes = await fetch(`${baseUrl}/api/control/release-pointer`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(adminStatusRes.status, 200);
      const adminStatus = (await adminStatusRes.json()) as AdminReleasePointerStatusResponse;
      assert.equal(adminStatus.ok, true);
      assert.equal(adminStatus.storageBackend, 'memory');
      assert.equal(adminStatus.pointer?.activeVersion, 'v2-next');
      assert.equal(adminStatus.pointer?.previousVersion, 'v1-init');
      assert.equal(adminStatus.versions.length, 2);
      assert.equal(adminStatus.history.length, 2);

      const startMs = performance.now();
      const rbRes = await fetch(`${baseUrl}/api/control/release-pointer/rollback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({ reason: 'api-e2e-rollback', verifyBytes: true }),
      });
      const elapsedMs = performance.now() - startMs;
      assert.equal(rbRes.status, 200);
      assert.ok(elapsedMs <= 1000, `Expected rollback <= 1000ms, got ${elapsedMs}ms`);
      const rbBody = (await rbRes.json()) as {
        ok: boolean;
        pointer: { activeVersion: string; previousVersion: string; pointerRevision: number };
      };
      assert.equal(rbBody.pointer.activeVersion, 'v1-init');
      assert.equal(rbBody.pointer.previousVersion, 'v2-next');
      assert.equal(rbBody.pointer.pointerRevision, 3);

      const manifestAfter = (await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      }).then((r) => r.json())) as DatasetManifestResponse;
      assert.equal(manifestAfter.dataVersion, 'v1-init');
      const v1Slice = manifestAfter.slices.find((s) => s.name === 'monthly_cube')!;
      const v1Fetched = Buffer.from(await (await fetch(`${baseUrl}${v1Slice.url}`)).arrayBuffer());
      assert.equal(sha256Hex(v1Fetched), sha256Hex(v1.parquetBytes));

      const v2StillThere = await storage.getObject('demo-lake-bi/lake/v=v2-next/ads/monthly_cube.parquet');
      assert.equal(sha256Hex(v2StillThere), sha256Hex(v2.parquetBytes));
      const persistedPtrBuf = await storage.getObject('demo-lake-bi/current-pointer.json');
      const persistedPtr = JSON.parse(persistedPtrBuf.toString('utf8')) as {
        activeVersion: string;
        previousVersion: string;
        manifestSha256: string;
        pointerRevision: number;
      };
      assert.equal(persistedPtr.activeVersion, 'v1-init');
      assert.equal(persistedPtr.previousVersion, 'v2-next');
      assert.equal(persistedPtr.manifestSha256, v1.manifestSha256);
      assert.equal(persistedPtr.pointerRevision, 3);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('resolves aliased SliceDescriptor lakeArtifact paths by stem on /api/datasets/manifest?format=parquet', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi10-alias-manifest-'));
    const storage = new InMemoryObjectStorageAdapter({ bucket: 'test-lake-bucket', prefix: 'lakehouse' });
    const controlPlaneStore = new InMemoryControlPlaneStore();
    const v1 = await seedImmutableVersionInStorage(storage, controlPlaneStore, DEMO_EXTENSION.domainId, 'v1-alias', {
      promote: true,
    });

    const aliasedExt: ApiDomainExtension = {
      ...DEMO_EXTENSION,
      slices: [
        ...DEMO_EXTENSION.slices!,
        {
          name: 'aliased_detail',
          lakeArtifact: 'ads/monthly_cube.json',
          wave: 2,
          cerbosResource: 'bi_dashboard',
          cerbosAction: 'view_detail',
          targetKind: 'ledger_row',
          orderBy: ['biz_month'],
        },
      ],
    };

    const server = createPlatformServer({
      domainExtension: aliasedExt,
      lakeRoot: tmpRoot,
      objectStorage: storage,
      controlPlane: { store: controlPlaneStore },
      auth: {
        config: resolveAuthConfigFromEnv({
          BI_AUTH_PROVIDER: 'mock',
          BI_ENV: 'dev',
          BI_ALLOW_MOCK_AUTH_IN_DEV: 'true',
          AUTH_JWT_SIGNING_KEY: 'test-jwt-key-0123456789abcdef',
          AUTH_COOKIE_SIGNING_KEY: 'test-cookie-key-0123456789abcdef',
          EDGE_SLICE_SIGNING_KEY: 'test-edge-key-0123456789abcdef',
        }),
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
      const admin = await loginMock(baseUrl, 'synth-admin');
      const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest?format=parquet`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(manifestRes.status, 200);
      const manifest = (await manifestRes.json()) as DatasetManifestResponse;
      const aliased = manifest.slices.find((s) => s.name === 'aliased_detail');
      assert.ok(aliased, 'Expected aliased_detail in manifest');
      assert.equal(aliased.format, 'parquet');
      assert.equal(aliased.sha256, sha256Hex(v1.parquetBytes));
      assert.equal(aliased.rowCount, 1);
      assert.ok(aliased.url.includes('/ads/monthly_cube.parquet?'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('serves verified DatasetTaxonomyManifest over /api/datasets/taxonomy and fails closed on tampered S3 taxonomy or slice bytes', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi20-taxonomy-s3-'));
    const s3Objects = new Map<string, { readonly body: Buffer; readonly contentType: string }>();

    const s3Fetch: ObjectStorageHttpFetch = async (url, init) => {
      const parsed = new URL(url);
      const bucketPrefix = '/local-bi-bucket/';
      assert.ok(
        parsed.pathname.startsWith(bucketPrefix),
        `Expected path-style URL starting with ${bucketPrefix}, got ${parsed.pathname}`,
      );
      const fullKey = decodeURIComponent(parsed.pathname.slice(bucketPrefix.length));

      if (init.method === 'PUT') {
        if (init.headers['if-none-match'] === '*' && s3Objects.has(fullKey)) {
          return {
            status: 412,
            headers: {},
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        }
        const buf = init.body ? Buffer.from(init.body) : Buffer.alloc(0);
        s3Objects.set(fullKey, {
          body: buf,
          contentType: init.headers['content-type'] ?? 'application/octet-stream',
        });
        return {
          status: 200,
          headers: { etag: `"${sha256Hex(buf)}"` },
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }

      if (init.method === 'HEAD') {
        const hit = s3Objects.get(fullKey);
        if (!hit) {
          return { status: 404, headers: {}, arrayBuffer: async () => new ArrayBuffer(0) };
        }
        return {
          status: 200,
          headers: {
            'content-length': String(hit.body.length),
            'content-type': hit.contentType,
            etag: `"${sha256Hex(hit.body)}"`,
          },
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }

      if (init.method === 'GET') {
        const hit = s3Objects.get(fullKey);
        if (!hit) {
          return { status: 404, headers: {}, arrayBuffer: async () => new ArrayBuffer(0) };
        }
        return {
          status: 200,
          headers: {
            'content-length': String(hit.body.length),
            'content-type': hit.contentType,
            etag: `"${sha256Hex(hit.body)}"`,
          },
          arrayBuffer: async () => Uint8Array.from(hit.body).buffer,
        };
      }

      return { status: 405, headers: {}, arrayBuffer: async () => new ArrayBuffer(0) };
    };

    const s3Adapter = new S3CompatibleObjectStorageAdapter(
      {
        driver: 's3',
        endpoint: 'http://127.0.0.1:9000',
        region: 'us-east-1',
        bucket: 'local-bi-bucket',
        prefix: 'wh',
        accessKeyId: 'minio-ak',
        secretAccessKey: 'minio-sk',
        addressingStyle: 'auto',
        signingProtocol: 'aws4',
        signingService: 's3',
        allowInsecureHttp: true,
      },
      { fetchImpl: s3Fetch },
    );

    const controlPlane = new InMemoryControlPlaneStore();
    const domainId = DEMO_EXTENSION.domainId;
    const v1 = '20261211-01';
    const cubeParquet = makeParquetStubBytes('s3-v1-cube');
    const cubeJson = Buffer.from(JSON.stringify([{ biz_month: '2026-12', is_synthetic: true }]), 'utf8');
    const boardParquet = makeParquetStubBytes('s3-v1-board');

    await s3Adapter.putObject(`${domainId}/lake/v=${v1}/ads/monthly_cube.parquet`, cubeParquet, {
      contentType: 'application/vnd.apache.parquet',
      ifNoneMatch: true,
    });
    await s3Adapter.putObject(`${domainId}/lake/v=${v1}/ads/monthly_cube.json`, cubeJson, {
      contentType: 'application/json; charset=utf-8',
      ifNoneMatch: true,
    });
    await s3Adapter.putObject(`${domainId}/lake/v=${v1}/ads/project_board.parquet`, boardParquet, {
      contentType: 'application/vnd.apache.parquet',
      ifNoneMatch: true,
    });

    const manifestV1Obj = {
      domainId,
      dataVersion: v1,
      generatedAt: '2026-12-11T09:00:00.000Z',
      isSynthetic: true,
      sourceMode: 'local-synthetic' as const,
      artifacts: [
        {
          name: 'monthly_cube',
          path: 'ads/monthly_cube.parquet',
          rowCount: 1,
          byteSize: cubeParquet.length,
          sha256: sha256Hex(cubeParquet),
          format: 'parquet' as const,
          alternates: {
            json: {
              path: 'ads/monthly_cube.json',
              byteSize: cubeJson.length,
              sha256: sha256Hex(cubeJson),
            },
          },
        },
        {
          name: 'project_board',
          path: 'ads/project_board.parquet',
          rowCount: 1,
          byteSize: boardParquet.length,
          sha256: sha256Hex(boardParquet),
          format: 'parquet' as const,
        },
      ],
    };
    const manifestV1Buf = Buffer.from(JSON.stringify(manifestV1Obj), 'utf8');
    await s3Adapter.putObject(`${domainId}/lake/v=${v1}/release-manifest.json`, manifestV1Buf, {
      contentType: 'application/json; charset=utf-8',
      ifNoneMatch: true,
    });
    await controlPlane.registerLakeReleaseVersion({
      domainId,
      dataVersion: v1,
      manifestPath: `lake/v=${v1}/release-manifest.json`,
      manifestSha256: sha256Hex(manifestV1Buf),
      artifactCount: 2,
      totalByteSize: cubeParquet.length + cubeJson.length + boardParquet.length,
      storageBackend: 's3',
      storageBucket: 'local-bi-bucket',
      storagePrefix: 'wh',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      manifestJson: manifestV1Obj,
      publishedBy: 'etl-test',
      publishedAt: '2026-12-11T09:00:00.000Z',
      verifiedAt: '2026-12-11T09:00:00.000Z',
    });
    await controlPlane.promoteReleasePointer({
      domainId,
      targetVersion: v1,
      manifestPath: `lake/v=${v1}/release-manifest.json`,
      manifestSha256: sha256Hex(manifestV1Buf),
      storageBackend: 's3',
      storageBucket: 'local-bi-bucket',
      storagePrefix: 'wh',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      switchedBy: 'etl-test',
      reason: 'publish-v1',
    });

    const server = createPlatformServer({
      domainExtension: DEMO_EXTENSION,
      lakeRoot: tmpRoot,
      objectStorage: s3Adapter,
      controlPlane: { store: controlPlane },
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: 'test-session-secret-with-at-least-32-bytes-length',
          COOKIE_SECURE: 'false',
        }),
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const unauthTax = await fetch(`${baseUrl}/api/datasets/taxonomy`);
      assert.equal(unauthTax.status, 401);

      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const missingTax = await fetch(`${baseUrl}/api/datasets/taxonomy`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(missingTax.status, 404);
      const missingBody = (await missingTax.json()) as { ok: false; code: string };
      assert.equal(missingBody.code, 'SLICE_NOT_FOUND');

      const v2 = '20261211-02';
      await s3Adapter.putObject(`${domainId}/lake/v=${v2}/ads/monthly_cube.parquet`, cubeParquet, {
        contentType: 'application/vnd.apache.parquet',
        ifNoneMatch: true,
      });
      await s3Adapter.putObject(`${domainId}/lake/v=${v2}/ads/monthly_cube.json`, cubeJson, {
        contentType: 'application/json; charset=utf-8',
        ifNoneMatch: true,
      });
      await s3Adapter.putObject(`${domainId}/lake/v=${v2}/ads/project_board.parquet`, boardParquet, {
        contentType: 'application/vnd.apache.parquet',
        ifNoneMatch: true,
      });

      const taxonomyObj: DatasetTaxonomyManifest = {
        schemaVersion: 1,
        domainId,
        dataVersion: v2,
        generatedAt: '2026-12-11T10:00:00.000Z',
        isSynthetic: true,
        sourceMode: 'local-synthetic',
        departments: [
          {
            key: 'dept_alpha',
            code: 'DEPT_ALPHA',
            labelZh: '阿尔法部',
            labelEn: 'Alpha Dept',
            kind: 'business_unit',
            recordCount: 12,
          },
        ],
        enums: {
          projectPhases: [
            {
              key: 'active',
              code: 'ACTIVE',
              labelZh: '进行中',
              labelEn: 'Active',
              count: 4,
            },
          ],
        },
        temporal: {
          availableMonths: ['2026-12'],
          availableDates: ['2026-12-11'],
          earliestMonth: '2026-12',
          latestMonth: '2026-12',
          earliestBizDate: '2026-12-11',
          latestBizDate: '2026-12-11',
        },
        slices: [
          {
            name: 'monthly_cube',
            path: 'ads/monthly_cube.parquet',
            format: 'parquet',
            rowCount: 1,
            byteSize: cubeParquet.length,
            sha256: sha256Hex(cubeParquet),
            alternates: {
              json: {
                path: 'ads/monthly_cube.json',
                byteSize: cubeJson.length,
                sha256: sha256Hex(cubeJson),
              },
            },
          },
        ],
      };
      const taxonomyBuf = Buffer.from(JSON.stringify(taxonomyObj), 'utf8');
      const taxonomySha256 = sha256Hex(taxonomyBuf);
      await s3Adapter.putObject(`${domainId}/lake/v=${v2}/dataset-taxonomy.json`, taxonomyBuf, {
        contentType: 'application/json; charset=utf-8',
        ifNoneMatch: true,
      });

      const manifestV2Obj = {
        domainId,
        dataVersion: v2,
        generatedAt: '2026-12-11T10:00:00.000Z',
        isSynthetic: true,
        sourceMode: 'local-synthetic' as const,
        taxonomyManifest: {
          path: 'dataset-taxonomy.json',
          byteSize: taxonomyBuf.length,
          sha256: taxonomySha256,
        },
        artifacts: manifestV1Obj.artifacts,
      };
      const manifestV2Buf = Buffer.from(JSON.stringify(manifestV2Obj), 'utf8');
      await s3Adapter.putObject(`${domainId}/lake/v=${v2}/release-manifest.json`, manifestV2Buf, {
        contentType: 'application/json; charset=utf-8',
        ifNoneMatch: true,
      });

      const integrityOk = await verifyReleaseVersionIntegrity(s3Adapter, domainId, v2, {
        verifyBytes: true,
      });
      assert.equal(integrityOk.ok, true);

      await controlPlane.registerLakeReleaseVersion({
        domainId,
        dataVersion: v2,
        manifestPath: `lake/v=${v2}/release-manifest.json`,
        manifestSha256: sha256Hex(manifestV2Buf),
        artifactCount: 2,
        totalByteSize: cubeParquet.length + cubeJson.length + boardParquet.length,
        storageBackend: 's3',
        storageBucket: 'local-bi-bucket',
        storagePrefix: 'wh',
        isSynthetic: true,
        sourceMode: 'local-synthetic',
        manifestJson: manifestV2Obj,
        publishedBy: 'etl-test',
        publishedAt: '2026-12-11T10:00:00.000Z',
        verifiedAt: '2026-12-11T10:00:00.000Z',
      });
      await controlPlane.promoteReleasePointer({
        domainId,
        targetVersion: v2,
        manifestPath: `lake/v=${v2}/release-manifest.json`,
        manifestSha256: sha256Hex(manifestV2Buf),
        storageBackend: 's3',
        storageBucket: 'local-bi-bucket',
        storagePrefix: 'wh',
        isSynthetic: true,
        sourceMode: 'local-synthetic',
        switchedBy: 'etl-test',
        reason: 'publish-v2',
      });

      const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(manifestRes.status, 200);
      const manifestBody = (await manifestRes.json()) as DatasetManifestResponse;
      assert.equal(manifestBody.taxonomyUrl, '/api/datasets/taxonomy');
      assert.equal(manifestBody.taxonomySha256, taxonomySha256);

      const taxRes = await fetch(`${baseUrl}/api/datasets/taxonomy`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(taxRes.status, 200);
      assert.equal(taxRes.headers.get('cache-control'), 'no-store');
      const taxBody = (await taxRes.json()) as DatasetTaxonomyManifest;
      assert.equal(taxBody.dataVersion, v2);
      assert.equal(taxBody.storageBackend, 's3');
      assert.equal(taxBody.departments[0]?.code, 'DEPT_ALPHA');
      assert.equal(taxBody.enums.projectPhases?.[0]?.code, 'ACTIVE');

      const taxAuditLogs = await controlPlane.listAuditLogs({ eventAction: 'TAXONOMY_READ' });
      assert.equal(taxAuditLogs.length, 1);
      assert.equal(taxAuditLogs[0]?.decision, 'ALLOW');

      const cubeSlice = manifestBody.slices.find((s) => s.name === 'monthly_cube')!;
      const sliceOkRes = await fetch(`${baseUrl}${cubeSlice.url}`);
      assert.equal(sliceOkRes.status, 200);
      const sliceOkBytes = Buffer.from(await sliceOkRes.arrayBuffer());
      assert.equal(sha256Hex(sliceOkBytes), sha256Hex(cubeParquet));

      const tamperedCube = Buffer.from('CORRUPTED_BYTES_NOT_PARQUET', 'utf8');
      s3Objects.set(`wh/${domainId}/lake/v=${v2}/ads/monthly_cube.parquet`, {
        body: tamperedCube,
        contentType: 'application/vnd.apache.parquet',
      });
      const sliceTamperedRes = await fetch(`${baseUrl}${cubeSlice.url}`);
      assert.equal(sliceTamperedRes.status, 503);
      const sliceTamperedBody = (await sliceTamperedRes.json()) as { ok: false; code: string };
      assert.equal(sliceTamperedBody.code, 'MANIFEST_INTEGRITY_ERROR');

      const tamperedTaxText = taxonomyBuf.toString('utf8').replace('DEPT_ALPHA', 'DEPT_OMEGA');
      const tamperedTax = Buffer.from(tamperedTaxText, 'utf8');
      assert.equal(tamperedTax.length, taxonomyBuf.length);
      s3Objects.set(`wh/${domainId}/lake/v=${v2}/dataset-taxonomy.json`, {
        body: tamperedTax,
        contentType: 'application/json; charset=utf-8',
      });
      const taxTamperedRes = await fetch(`${baseUrl}/api/datasets/taxonomy`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(taxTamperedRes.status, 503);
      const taxTamperedBody = (await taxTamperedRes.json()) as { ok: false; code: string };
      assert.equal(taxTamperedBody.code, 'MANIFEST_INTEGRITY_ERROR');

      await assert.rejects(
        () => verifyReleaseVersionIntegrity(s3Adapter, domainId, v2, { verifyBytes: true }),
        ManifestIntegrityError,
      );

      s3Objects.delete(`wh/${domainId}/lake/v=${v2}/dataset-taxonomy.json`);
      const taxDeletedRes = await fetch(`${baseUrl}/api/datasets/taxonomy`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(taxDeletedRes.status, 503);
      const taxDeletedBody = (await taxDeletedRes.json()) as { ok: false; code: string };
      assert.equal(taxDeletedBody.code, 'MANIFEST_INTEGRITY_ERROR');

      s3Objects.set(`wh/${domainId}/lake/v=${v2}/dataset-taxonomy.json`, {
        body: taxonomyBuf,
        contentType: 'application/json; charset=utf-8',
      });
      s3Objects.set(`wh/${domainId}/lake/v=${v2}/ads/monthly_cube.parquet`, {
        body: cubeParquet,
        contentType: 'application/vnd.apache.parquet',
      });
      const parsedManifestV2 = JSON.parse(manifestV2Buf.toString('utf8')) as Record<string, unknown>;
      const malformedTaxManifest = Buffer.from(
        JSON.stringify({
          ...parsedManifestV2,
          taxonomyManifest: { path: 'dataset-taxonomy.json' },
        }),
        'utf8',
      );
      s3Objects.set(`wh/${domainId}/lake/v=${v2}/release-manifest.json`, {
        body: malformedTaxManifest,
        contentType: 'application/json; charset=utf-8',
      });
      const taxMalformedRes = await fetch(`${baseUrl}/api/datasets/taxonomy`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(taxMalformedRes.status, 503);
      const taxMalformedBody = (await taxMalformedRes.json()) as { ok: false; code: string };
      assert.equal(taxMalformedBody.code, 'MANIFEST_INTEGRITY_ERROR');

      s3Objects.set(`wh/${domainId}/lake/v=${v2}/release-manifest.json`, {
        body: Buffer.from('{corrupted-json', 'utf8'),
        contentType: 'application/json; charset=utf-8',
      });
      const taxCorruptManifestRes = await fetch(`${baseUrl}/api/datasets/taxonomy`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(taxCorruptManifestRes.status, 503);
      const taxCorruptManifestBody = (await taxCorruptManifestRes.json()) as {
        ok: false;
        code: string;
      };
      assert.equal(taxCorruptManifestBody.code, 'MANIFEST_INTEGRITY_ERROR');

      const sliceCorruptManifestRes = await fetch(`${baseUrl}${cubeSlice.url}`);
      assert.equal(sliceCorruptManifestRes.status, 503);
      const sliceCorruptManifestBody = (await sliceCorruptManifestRes.json()) as {
        ok: false;
        code: string;
      };
      assert.equal(sliceCorruptManifestBody.code, 'MANIFEST_INTEGRITY_ERROR');

      s3Objects.delete(`wh/${domainId}/lake/v=${v2}/release-manifest.json`);
      const sliceMissingManifestRes = await fetch(`${baseUrl}${cubeSlice.url}`);
      assert.equal(sliceMissingManifestRes.status, 503);
      const sliceMissingManifestBody = (await sliceMissingManifestRes.json()) as {
        ok: false;
        code: string;
      };
      assert.equal(sliceMissingManifestBody.code, 'MANIFEST_INTEGRITY_ERROR');

      s3Objects.set(`wh/${domainId}/lake/v=${v2}/release-manifest.json`, {
        body: manifestV2Buf,
        contentType: 'application/json; charset=utf-8',
      });

      const ksTriggerRes = await fetch(`${baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
          origin: baseUrl,
        },
        body: JSON.stringify({
          action: 'trigger',
          confirm: true,
          reason: 'taxonomy-kill-switch-test',
        }),
      });
      assert.equal(ksTriggerRes.status, 200);

      // Non-admin receives explicit KILL_SWITCH_ACTIVE; admin's stale pre-kill-switch token receives SESSION_REVOKED,
      // and a refreshed admin session at the new epoch still hits KILL_SWITCH_ACTIVE on dataset taxonomy reads.
      const ksAnalystRes = await fetch(`${baseUrl}/api/datasets/taxonomy`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(ksAnalystRes.status, 403);
      const ksAnalystBody = (await ksAnalystRes.json()) as {
        ok: false;
        code: string;
        action?: string;
      };
      assert.equal(ksAnalystBody.code, 'KILL_SWITCH_ACTIVE');
      assert.equal(ksAnalystBody.action, 'PURGE_LOCAL_CACHE');

      const ksStaleAdminRes = await fetch(`${baseUrl}/api/datasets/taxonomy`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(ksStaleAdminRes.status, 403);
      const ksStaleAdminBody = (await ksStaleAdminRes.json()) as {
        ok: false;
        code: string;
        action?: string;
      };
      assert.equal(ksStaleAdminBody.code, 'SESSION_REVOKED');
      assert.equal(ksStaleAdminBody.action, 'PURGE_LOCAL_CACHE');

      const freshAdmin = await loginMock(baseUrl, 'synth-admin');
      const ksFreshAdminRes = await fetch(`${baseUrl}/api/datasets/taxonomy`, {
        headers: { authorization: `Bearer ${freshAdmin.accessToken}` },
      });
      assert.equal(ksFreshAdminRes.status, 403);
      const ksFreshAdminBody = (await ksFreshAdminRes.json()) as {
        ok: false;
        code: string;
        action?: string;
      };
      assert.equal(ksFreshAdminBody.code, 'KILL_SWITCH_ACTIVE');
      assert.equal(ksFreshAdminBody.action, 'PURGE_LOCAL_CACHE');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
