import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import type {
  ApiDomainExtension,
  DatasetTaxonomyManifest,
  OrgDepartmentNode,
  OrgUserNode,
} from '@local-bi/contracts';
import {
  computeWeakEtag,
  createPlatformServer,
  matchesIfNoneMatch,
  negotiateResponseEncoding,
  slimDirectoryUserItem,
  slimOrgDirectorySnapshotForHttp,
} from '../src/server/create-platform-server.ts';
import { createMockIdentityProvider } from '../src/auth/mock-provider.ts';
import { resolveAuthConfigFromEnv } from '../src/auth/config.ts';
import { InMemoryControlPlaneStore } from '../src/control-plane/index.ts';
import { InMemoryOrgDirectoryStore } from '../src/org-sync/index.ts';

interface RawHttpResult {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly rawBody: Buffer;
}

function rawHttpRequest(
  baseUrl: string,
  path: string,
  options?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const target = new URL(path, baseUrl);
    const req = http.request(
      target,
      {
        method: options?.method ?? 'GET',
        headers: options?.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            rawBody: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (options?.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function decodeBody(res: RawHttpResult): string {
  const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
  if (enc === 'br') {
    return brotliDecompressSync(res.rawBody).toString('utf8');
  }
  if (enc === 'gzip') {
    return gunzipSync(res.rawBody).toString('utf8');
  }
  return res.rawBody.toString('utf8');
}

function buildSyntheticOrgFixture(userCount: number): {
  readonly departments: OrgDepartmentNode[];
  readonly users: OrgUserNode[];
} {
  const departments: OrgDepartmentNode[] = [
    {
      deptId: 'dept_root',
      parentDeptId: null,
      name: 'Acme Synthetic Corp',
      ancestorDeptIds: [],
      externalId: 'od_root',
    },
  ];
  for (let d = 1; d <= 18; d += 1) {
    departments.push({
      deptId: `dept_unit_${d}`,
      parentDeptId: 'dept_root',
      name: `Business Unit ${d}`,
      ancestorDeptIds: ['dept_root'],
      externalId: `od_unit_${d}`,
    });
  }
  const users: OrgUserNode[] = [];
  for (let i = 1; i <= userCount; i += 1) {
    const unitNum = ((i - 1) % 18) + 1;
    const deptId = `dept_unit_${unitNum}`;
    const ancestors = ['dept_root', deptId];
    users.push({
      userId: `usr_synth_${String(i).padStart(4, '0')}`,
      displayName: `Synthetic Member ${i}`,
      primaryDeptId: deptId,
      status: 'active',
      externalProvider: 'mock',
      externalSubjectId: `sub_synth_${i}`,
      attributes: {
        email: `member${i}@synthetic.local`,
        jobTitle: i % 3 === 0 ? 'Senior Analyst' : 'Project Manager',
        avatarUrl: `https://s1-imfile.feishucdn.com/static-resource/v1/v3_00${i}~c5_240x240.jpeg`,
        deptIds: [deptId],
        ancestorDeptIds: ancestors,
        emptyField: '',
        nullField: null,
        emptyTags: [],
      },
    });
  }
  return { departments, users };
}

async function createTempLakeWithTaxonomy(
  domainId: string,
  controlPlane: InMemoryControlPlaneStore,
): Promise<{
  readonly lakeRoot: string;
  readonly cleanup: () => void;
}> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi66-lake-'));
  const version = '2026-12-15T000000Z_cbi66';
  const releaseDir = join(lakeRoot, domainId, 'lake', `v=${version}`);
  const adsDir = join(releaseDir, 'ads');
  mkdirSync(adsDir, { recursive: true });
  mkdirSync(join(lakeRoot, '_platform'), { recursive: true });

  const sliceBytes = Buffer.from(JSON.stringify([{ month: '2026-12', inflow: 1000 }]), 'utf8');
  const slicePath = join(adsDir, 'summary_cube.json');
  writeFileSync(slicePath, sliceBytes);
  const sliceSha = createHash('sha256').update(sliceBytes).digest('hex');

  const taxonomy: DatasetTaxonomyManifest = {
    schemaVersion: 1,
    domainId,
    dataVersion: version,
    generatedAt: '2026-12-15T00:00:00.000Z',
    isSynthetic: true,
    sourceMode: 'local-synthetic',
    departments: Array.from({ length: 24 }, (_, idx) => ({
      key: `unit_${idx + 1}`,
      code: `U${idx + 1}`,
      canonicalId: `dept_unit_${idx + 1}`,
      labelZh: `合成事业部 ${idx + 1}`,
      labelEn: `Synthetic Unit ${idx + 1}`,
      canonicalLabelZh: `合成事业部 ${idx + 1}`,
      kind: 'business_unit' as const,
      aliases: [`unit_${idx + 1}`, `dept_unit_${idx + 1}`],
    })),
    enums: {},
    temporal: {
      availableMonths: ['2026-12'],
      availableDates: ['2026-12-15'],
      earliestMonth: '2026-12',
      latestMonth: '2026-12',
      earliestBizDate: '2026-12-15',
      latestBizDate: '2026-12-15',
    },
    slices: [
      {
        name: 'summary_cube',
        path: 'ads/summary_cube.json',
        format: 'json',
        rowCount: 1,
        byteSize: sliceBytes.byteLength,
        sha256: sliceSha,
      },
    ],
  };
  const taxBytes = Buffer.from(JSON.stringify(taxonomy), 'utf8');
  writeFileSync(join(releaseDir, 'dataset-taxonomy.json'), taxBytes);
  const taxSha = createHash('sha256').update(taxBytes).digest('hex');

  const manifest = {
    domainId,
    dataVersion: version,
    generatedAt: '2026-12-15T00:00:00.000Z',
    isSynthetic: true,
    sourceMode: 'local-synthetic' as const,
    artifacts: [
      {
        name: 'summary_cube',
        path: 'ads/summary_cube.json',
        format: 'json' as const,
        rowCount: 1,
        byteSize: sliceBytes.byteLength,
        sha256: sliceSha,
      },
    ],
    taxonomyManifest: {
      path: 'dataset-taxonomy.json',
      byteSize: taxBytes.byteLength,
      sha256: taxSha,
    },
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  writeFileSync(join(releaseDir, 'release-manifest.json'), manifestBytes);
  const manifestSha = createHash('sha256').update(manifestBytes).digest('hex');

  await controlPlane.registerLakeReleaseVersion({
    domainId,
    dataVersion: version,
    manifestPath: `lake/v=${version}/release-manifest.json`,
    manifestSha256: manifestSha,
    artifactCount: 1,
    totalByteSize: sliceBytes.byteLength,
    storageBackend: 'local',
    storageBucket: null,
    storagePrefix: '',
    isSynthetic: true,
    sourceMode: 'local-synthetic',
    manifestJson: manifest,
    publishedBy: 'cbi66-test',
    publishedAt: '2026-12-15T00:00:00.000Z',
    verifiedAt: '2026-12-15T00:00:00.000Z',
  });
  await controlPlane.promoteReleasePointer({
    domainId,
    targetVersion: version,
    manifestPath: `lake/v=${version}/release-manifest.json`,
    manifestSha256: manifestSha,
    storageBackend: 'local',
    isSynthetic: true,
    sourceMode: 'local-synthetic',
    switchedBy: 'cbi66-test',
    reason: 'cbi66-test-init',
  });

  return {
    lakeRoot,
    cleanup: () => rmSync(lakeRoot, { recursive: true, force: true }),
  };
}

describe('CBI-66 platform-core HTTP compression, ETag/304, payload slimming & boot auth dedup', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  test('pure helpers: negotiateResponseEncoding, matchesIfNoneMatch, computeWeakEtag, slimOrgDirectorySnapshotForHttp & slimDirectoryUserItem', () => {
    assert.equal(negotiateResponseEncoding(undefined), null);
    assert.equal(negotiateResponseEncoding('identity'), null);
    assert.equal(negotiateResponseEncoding('gzip, deflate'), 'gzip');
    assert.equal(negotiateResponseEncoding('gzip, deflate, br'), 'br');
    assert.equal(negotiateResponseEncoding('br;q=0, gzip;q=1'), 'gzip');
    assert.equal(negotiateResponseEncoding('br;q=0.5, gzip;q=0.9'), 'gzip');
    assert.equal(negotiateResponseEncoding('br;q=0.9, gzip;q=0.5'), 'br');
    assert.equal(negotiateResponseEncoding('br;q=0, gzip;q=0'), null);
    assert.equal(negotiateResponseEncoding('*'), 'br');

    const tag = computeWeakEtag('seed-v1');
    assert.ok(tag.startsWith('W/"') && tag.endsWith('"'));
    assert.equal(tag, computeWeakEtag('seed-v1'));
    assert.notEqual(tag, computeWeakEtag('seed-v2'));

    assert.equal(matchesIfNoneMatch(tag, tag), true);
    assert.equal(matchesIfNoneMatch(tag.slice(2), tag), true);
    assert.equal(matchesIfNoneMatch(`"other", ${tag}`, tag), true);
    assert.equal(matchesIfNoneMatch('*', tag), true);
    assert.equal(matchesIfNoneMatch('"mismatch"', tag), false);
    assert.equal(matchesIfNoneMatch(undefined, tag), false);

    const slimmed = slimOrgDirectorySnapshotForHttp({
      schemaVersion: 1,
      providerId: 'mock',
      generatedAt: '2026-12-15T00:00:00.000Z',
      cursor: {
        providerId: 'mock',
        cursor: 'cur-1',
        watermarkTs: 1000,
        updatedAt: '2026-12-15T00:00:00.000Z',
      },
      departments: [
        {
          deptId: 'd1',
          parentDeptId: null,
          name: 'Dept 1',
          ancestorDeptIds: [],
          externalId: 'ext_d1',
          externalProvider: 'mock',
          isDeleted: false,
          lastEventTs: 1,
          lastEventId: 'e1',
          unresolvedParent: false,
        },
      ],
      users: [
        {
          userId: 'u1',
          displayName: 'Alice',
          primaryDeptId: 'd1',
          status: 'active',
          externalProvider: 'mock',
          externalSubjectId: 'sub_1',
          ancestorDeptIds: ['d1'],
          deptIds: ['d1'],
          roles: ['platform_user'],
          permVersion: 1,
          isSynthetic: true,
          lastEventTs: 1,
          lastEventId: 'e2',
          attributes: {
            email: 'alice@synthetic.local',
            deptIds: ['d1'],
            ancestorDeptIds: ['d1'],
            blank: '   ',
            missing: null,
          },
        },
      ],
      dedupEventIds: ['evt_1', 'evt_2', 'evt_3'],
    });
    assert.deepEqual(slimmed.dedupEventIds, []);
    assert.equal('attributes' in slimmed.departments[0]!, false);
    assert.deepEqual(slimmed.users[0]?.attributes, { email: 'alice@synthetic.local' });

    const slimUser = slimDirectoryUserItem({
      userId: 'u1',
      open_id: '   ',
      name: 'Alice',
      jobTitle: '',
      avatarUrl: 'https://example.invalid/a.png',
      primaryDeptId: 'd1',
      deptIds: ['d1'],
      departmentPath: ['Dept 1'],
      isSynthetic: true,
    });
    assert.equal('open_id' in slimUser, false);
    assert.equal('jobTitle' in slimUser, false);
    assert.equal(slimUser.avatarUrl, 'https://example.invalid/a.png');
    assert.deepEqual(slimUser.deptIds, ['d1']);
  });

  test('HTTP E2E: gzip/brotli cuts org & directory payloads >80%, ETag/304 works & invalidates on all 5 endpoints, and session/permissions deduplicate boot auth', async () => {
    const domainId = 'acme-perf';
    let currentMs = Date.parse('2026-12-15T09:00:00.000Z');
    const controlPlane = new InMemoryControlPlaneStore({ nowMs: () => currentMs });
    const lake = await createTempLakeWithTaxonomy(domainId, controlPlane);
    cleanups.push(lake.cleanup);

    const { departments, users } = buildSyntheticOrgFixture(360);
    const provider = createMockIdentityProvider({
      initialDepartments: departments,
      initialUsers: users,
    });
    const orgStore = new InMemoryOrgDirectoryStore();
    for (const dept of departments) {
      orgStore.upsertDepartment({
        ...dept,
        externalProvider: 'mock',
        isDeleted: false,
        lastEventTs: 1000,
        lastEventId: `init_${dept.deptId}`,
        unresolvedParent: false,
      });
    }
    for (const user of users) {
      orgStore.upsertUser({
        ...user,
        ancestorDeptIds: ['dept_root', user.primaryDeptId],
        deptIds: [user.primaryDeptId],
        roles: ['platform_user'],
        permVersion: 1,
        isSynthetic: true,
        lastEventTs: 1000,
        lastEventId: `init_${user.userId}`,
      });
    }
    for (let e = 0; e < 250; e += 1) {
      orgStore.recordProcessedEvent(`evt_webhook_history_${e}_${'x'.repeat(32)}`);
    }
    orgStore.setCursor({
      providerId: 'mock',
      cursor: 'cur-initial',
      watermarkTs: 1000,
      updatedAt: '2026-12-15T00:00:00.000Z',
    });

    const domainExtension: ApiDomainExtension = {
      domainId,
      slices: [
        {
          name: 'summary_cube',
          lakeArtifact: 'ads/summary_cube.json',
          wave: 1,
          layer: 'layer1_summary',
          cerbosResource: 'bi_dashboard',
          cerbosAction: 'view_agg_cube',
          targetKind: 'monthly_cube',
          orderBy: ['month'],
        },
      ],
      columnWhitelists: {
        summary_cube: {
          month: { col: 'month', duckdbType: 'VARCHAR' },
          inflow: { col: 'inflow', duckdbType: 'DOUBLE' },
        },
      },
      drilldownConfig: {
        lakeGlob: 'ads/summary_cube.json',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'month DESC',
      },
      mcpTools: [],
      directoryFixtures: { departments, users },
    };

    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: 'cbi66-test-secret-0123456789abcdef',
      AUTH_ALLOW_MOCK_IN_PROD: 'true',
      AUTH_COOKIE_SECURE: 'false',
    });

    const server = createPlatformServer({
      domainExtension,
      lakeRoot: lake.lakeRoot,
      auth: { config: authConfig, provider, nowMs: () => currentMs },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: controlPlane },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const loginRes = await rawHttpRequest(baseUrl, '/api/auth/mock/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl,
      },
      body: JSON.stringify({ personaId: 'synth-admin' }),
    });
    assert.equal(loginRes.statusCode, 200);
    const setCookieHeader = loginRes.headers['set-cookie'];
    const cookieStr = Array.isArray(setCookieHeader)
      ? setCookieHeader.map((c) => c.split(';')[0]).join('; ')
      : String(setCookieHeader ?? '').split(';')[0]!;
    assert.ok(cookieStr.includes('='));

    const healthRes = await rawHttpRequest(baseUrl, '/healthz', {
      headers: { 'accept-encoding': 'br, gzip' },
    });
    assert.equal(healthRes.statusCode, 200);
    assert.equal(healthRes.headers['content-encoding'], undefined);

    const sessionRes = await rawHttpRequest(baseUrl, '/api/auth/session', {
      headers: { cookie: cookieStr },
    });
    assert.equal(sessionRes.statusCode, 200);
    const sessionJson = JSON.parse(decodeBody(sessionRes)) as {
      ok: boolean;
      accessToken?: string;
      tokenType?: string;
      expiresIn?: number;
      policyRevision?: number;
    };
    assert.equal(sessionJson.ok, true);
    assert.equal(typeof sessionJson.accessToken, 'string');
    assert.ok(sessionJson.accessToken!.length > 20);
    assert.equal(sessionJson.tokenType, 'Bearer');
    assert.ok(typeof sessionJson.expiresIn === 'number' && sessionJson.expiresIn > 0);

    const permRes = await rawHttpRequest(baseUrl, '/api/auth/permissions', {
      headers: { authorization: `Bearer ${sessionJson.accessToken}` },
    });
    assert.equal(permRes.statusCode, 200);
    const permJson = JSON.parse(decodeBody(permRes)) as {
      ok: boolean;
      effectivePermissions?: { ok: boolean; isAdmin: boolean; policyRevision: number };
    };
    assert.equal(permJson.ok, true);
    assert.equal(permJson.effectivePermissions?.ok, true);
    assert.equal(permJson.effectivePermissions?.isAdmin, true);

    const authHeaders = {
      cookie: cookieStr,
      authorization: `Bearer ${sessionJson.accessToken}`,
    };

    const orgRaw = await rawHttpRequest(baseUrl, '/api/org/directory', {
      headers: { ...authHeaders, 'accept-encoding': 'identity' },
    });
    assert.equal(orgRaw.statusCode, 200);
    assert.equal(orgRaw.headers['content-encoding'], undefined);
    assert.ok(String(orgRaw.headers.vary ?? '').toLowerCase().includes('accept-encoding'));
    const orgEtag = String(orgRaw.headers.etag ?? '');
    assert.ok(orgEtag.startsWith('W/"'));

    const orgGzip = await rawHttpRequest(baseUrl, '/api/org/directory', {
      headers: { ...authHeaders, 'accept-encoding': 'gzip' },
    });
    assert.equal(orgGzip.statusCode, 200);
    assert.equal(orgGzip.headers['content-encoding'], 'gzip');
    assert.equal(orgGzip.headers.etag, orgEtag);

    const orgBr = await rawHttpRequest(baseUrl, '/api/org/directory', {
      headers: { ...authHeaders, 'accept-encoding': 'br, gzip' },
    });
    assert.equal(orgBr.statusCode, 200);
    assert.equal(orgBr.headers['content-encoding'], 'br');
    assert.equal(orgBr.headers.etag, orgEtag);

    const orgGzipRatio = 1 - orgGzip.rawBody.byteLength / orgRaw.rawBody.byteLength;
    const orgBrRatio = 1 - orgBr.rawBody.byteLength / orgRaw.rawBody.byteLength;
    assert.ok(
      orgGzipRatio >= 0.8,
      `Expected /api/org/directory gzip reduction >= 80%, got ${(orgGzipRatio * 100).toFixed(1)}% (${orgRaw.rawBody.byteLength} -> ${orgGzip.rawBody.byteLength})`,
    );
    assert.ok(
      orgBrRatio >= 0.85,
      `Expected /api/org/directory brotli reduction >= 85%, got ${(orgBrRatio * 100).toFixed(1)}% (${orgRaw.rawBody.byteLength} -> ${orgBr.rawBody.byteLength})`,
    );

    const parsedOrg = JSON.parse(decodeBody(orgBr)) as {
      ok: boolean;
      snapshot: { users: OrgUserNode[]; dedupEventIds: string[] };
    };
    assert.equal(parsedOrg.ok, true);
    assert.equal(parsedOrg.snapshot.users.length, 360);
    assert.deepEqual(parsedOrg.snapshot.dedupEventIds, []);

    currentMs += 10_000;
    const org304 = await rawHttpRequest(baseUrl, '/api/org/directory', {
      headers: { ...authHeaders, 'accept-encoding': 'br, gzip', 'if-none-match': orgEtag },
    });
    assert.equal(org304.statusCode, 304);
    assert.equal(org304.rawBody.byteLength, 0);
    assert.equal(org304.headers.etag, orgEtag);

    orgStore.setCursor({
      providerId: 'mock',
      cursor: 'cur-mutated-2',
      watermarkTs: 2000,
      updatedAt: '2026-12-15T09:05:00.000Z',
    });
    const orgAfterMut = await rawHttpRequest(baseUrl, '/api/org/directory', {
      headers: { ...authHeaders, 'accept-encoding': 'br', 'if-none-match': orgEtag },
    });
    assert.equal(orgAfterMut.statusCode, 200);
    assert.notEqual(orgAfterMut.headers.etag, orgEtag);

    const dirRaw = await rawHttpRequest(baseUrl, '/api/directory/users', {
      headers: { ...authHeaders, 'accept-encoding': 'identity' },
    });
    assert.equal(dirRaw.statusCode, 200);
    assert.equal(dirRaw.headers['cache-control'], 'private, no-store');
    const dirEtag = String(dirRaw.headers.etag ?? '');
    assert.ok(dirEtag.startsWith('W/"'));

    const dirBr = await rawHttpRequest(baseUrl, '/api/directory/users', {
      headers: { ...authHeaders, 'accept-encoding': 'br, gzip' },
    });
    assert.equal(dirBr.statusCode, 200);
    assert.equal(dirBr.headers['content-encoding'], 'br');
    const dirBrRatio = 1 - dirBr.rawBody.byteLength / dirRaw.rawBody.byteLength;
    assert.ok(
      dirBrRatio >= 0.85,
      `Expected /api/directory/users brotli reduction >= 85%, got ${(dirBrRatio * 100).toFixed(1)}% (${dirRaw.rawBody.byteLength} -> ${dirBr.rawBody.byteLength})`,
    );

    const dir304 = await rawHttpRequest(baseUrl, '/api/directory/users', {
      headers: { ...authHeaders, 'if-none-match': dirEtag },
    });
    assert.equal(dir304.statusCode, 304);
    assert.equal(dir304.rawBody.byteLength, 0);

    const dirQuery = await rawHttpRequest(baseUrl, '/api/directory/users?q=Member%201&limit=5', {
      headers: { ...authHeaders, 'if-none-match': dirEtag },
    });
    assert.equal(dirQuery.statusCode, 200);
    assert.notEqual(dirQuery.headers.etag, dirEtag);

    const cfg1 = await rawHttpRequest(baseUrl, '/api/admin/permissions/config', {
      headers: { ...authHeaders, 'accept-encoding': 'br, gzip' },
    });
    assert.equal(cfg1.statusCode, 200);
    const cfgEtag = String(cfg1.headers.etag ?? '');
    assert.ok(cfgEtag.startsWith('W/"'));

    const cfg304 = await rawHttpRequest(baseUrl, '/api/admin/permissions/config', {
      headers: { ...authHeaders, 'if-none-match': cfgEtag },
    });
    assert.equal(cfg304.statusCode, 304);
    assert.equal(cfg304.rawBody.byteLength, 0);

    const putRole = await rawHttpRequest(baseUrl, '/api/admin/permissions/roles', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ name: 'Analyst CBI66' }),
    });
    assert.equal(putRole.statusCode, 201);

    const cfgAfterMut = await rawHttpRequest(baseUrl, '/api/admin/permissions/config', {
      headers: { ...authHeaders, 'if-none-match': cfgEtag },
    });
    assert.equal(cfgAfterMut.statusCode, 200);
    assert.notEqual(cfgAfterMut.headers.etag, cfgEtag);

    const tax1 = await rawHttpRequest(baseUrl, '/api/datasets/taxonomy', {
      headers: { ...authHeaders, 'accept-encoding': 'gzip' },
    });
    assert.equal(tax1.statusCode, 200);
    assert.equal(tax1.headers['cache-control'], 'no-store');
    assert.equal(tax1.headers['content-encoding'], 'gzip');
    const taxEtag = String(tax1.headers.etag ?? '');
    assert.ok(taxEtag.startsWith('W/"'));

    const tax304 = await rawHttpRequest(baseUrl, '/api/datasets/taxonomy', {
      headers: { ...authHeaders, 'if-none-match': taxEtag },
    });
    assert.equal(tax304.statusCode, 304);
    assert.equal(tax304.rawBody.byteLength, 0);
    assert.equal(tax304.headers['cache-control'], 'no-store');

    const man1 = await rawHttpRequest(baseUrl, '/api/datasets/manifest', {
      headers: { ...authHeaders, 'accept-encoding': 'br, gzip' },
    });
    assert.equal(man1.statusCode, 200);
    const manEtag = String(man1.headers.etag ?? '');
    assert.ok(manEtag.startsWith('W/"'));

    const man304 = await rawHttpRequest(baseUrl, '/api/datasets/manifest', {
      headers: { ...authHeaders, 'if-none-match': manEtag },
    });
    assert.equal(man304.statusCode, 304);
    assert.equal(man304.rawBody.byteLength, 0);

    const allowAnalystRes = await rawHttpRequest(baseUrl, '/api/admin/permissions/login-allowlist', {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({
        mode: 'allowlist',
        allowedUserIds: ['usr_synth_analyst'],
        allowedEmails: [],
        allowedDeptIds: [],
      }),
    });
    assert.equal(allowAnalystRes.statusCode, 200);

    const analystLogin = await rawHttpRequest(baseUrl, '/api/auth/mock/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ personaId: 'synth-analyst' }),
    });
    assert.equal(analystLogin.statusCode, 200);
    const analystLoginJson = JSON.parse(decodeBody(analystLogin)) as {
      accessToken: string;
      user: {
        userId: string;
        displayName: string;
        departmentId: string;
        externalProvider?: string;
        externalSubjectId?: string;
      };
    };
    orgStore.upsertUser({
      userId: 'usr_org_alias_inactive',
      displayName: analystLoginJson.user.displayName,
      primaryDeptId: analystLoginJson.user.departmentId,
      status: 'inactive',
      externalProvider: analystLoginJson.user.externalProvider ?? 'mock',
      externalSubjectId: analystLoginJson.user.externalSubjectId ?? analystLoginJson.user.userId,
      ancestorDeptIds: ['dept_root'],
      deptIds: [analystLoginJson.user.departmentId],
      roles: ['platform_user'],
      permVersion: 1,
      isSynthetic: true,
      lastEventTs: 3000,
      lastEventId: 'evt_deactivate_analyst',
    });
    const deactivatedPermRes = await rawHttpRequest(baseUrl, '/api/auth/permissions', {
      headers: { authorization: `Bearer ${analystLoginJson.accessToken}` },
    });
    assert.equal(deactivatedPermRes.statusCode, 403);
    const deactivatedPermJson = JSON.parse(decodeBody(deactivatedPermRes)) as {
      ok: boolean;
      code: string;
      action?: string;
    };
    assert.equal(deactivatedPermJson.ok, false);
    assert.equal(deactivatedPermJson.code, 'SESSION_REVOKED');
    assert.equal(deactivatedPermJson.action, 'PURGE_LOCAL_CACHE');

    const varyLower = String(orgRaw.headers.vary ?? '').toLowerCase();
    assert.ok(varyLower.includes('cookie'), `Expected Vary to include Cookie, got ${orgRaw.headers.vary}`);
    assert.ok(varyLower.includes('authorization'), `Expected Vary to include Authorization, got ${orgRaw.headers.vary}`);
    assert.ok(varyLower.includes('accept-encoding'), `Expected Vary to include Accept-Encoding, got ${orgRaw.headers.vary}`);
    assert.equal(orgRaw.headers['cache-control'], 'private, no-store');
    assert.equal(cfg1.headers['cache-control'], 'private, no-store');

    const smallDir200 = await rawHttpRequest(
      baseUrl,
      '/api/directory/users?q=__nonexistent_cbi69_probe__&limit=5',
      { headers: authHeaders },
    );
    assert.equal(smallDir200.statusCode, 200);
    assert.ok(smallDir200.rawBody.byteLength < 1024, 'Expected sub-1KB ETag 200 payload');
    const smallVaryLower = String(smallDir200.headers.vary ?? '').toLowerCase();
    assert.ok(smallVaryLower.includes('cookie'), `Sub-1KB 200 Vary missing Cookie: ${smallDir200.headers.vary}`);
    assert.ok(smallVaryLower.includes('authorization'), `Sub-1KB 200 Vary missing Authorization: ${smallDir200.headers.vary}`);
    assert.ok(smallVaryLower.includes('accept-encoding'), `Sub-1KB 200 Vary missing Accept-Encoding: ${smallDir200.headers.vary}`);

    const allowViewerRes = await rawHttpRequest(baseUrl, '/api/admin/permissions/login-allowlist', {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({
        mode: 'allowlist',
        allowedUserIds: ['usr_synth_viewer'],
        allowedEmails: [],
        allowedDeptIds: [],
      }),
    });
    assert.equal(allowViewerRes.statusCode, 200);

    const viewerLogin = await rawHttpRequest(baseUrl, '/api/auth/mock/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ personaId: 'synth-viewer' }),
    });
    assert.equal(viewerLogin.statusCode, 200);
    const viewerJson = JSON.parse(decodeBody(viewerLogin)) as { accessToken: string };
    const viewerAuthHeaders = { authorization: `Bearer ${viewerJson.accessToken}` };

    const adminMan = await rawHttpRequest(baseUrl, '/api/datasets/manifest', { headers: authHeaders });
    assert.equal(adminMan.statusCode, 200);
    const adminManEtag = String(adminMan.headers.etag ?? '');
    const viewerManWithAdminEtag = await rawHttpRequest(baseUrl, '/api/datasets/manifest', {
      headers: { ...viewerAuthHeaders, 'if-none-match': adminManEtag },
    });
    assert.equal(viewerManWithAdminEtag.statusCode, 200);
    assert.notEqual(viewerManWithAdminEtag.headers.etag, adminManEtag);

    const adminTax = await rawHttpRequest(baseUrl, '/api/datasets/taxonomy', { headers: authHeaders });
    assert.equal(adminTax.statusCode, 200);
    const adminTaxEtag = String(adminTax.headers.etag ?? '');
    const viewerTaxWithAdminEtag = await rawHttpRequest(baseUrl, '/api/datasets/taxonomy', {
      headers: { ...viewerAuthHeaders, 'if-none-match': adminTaxEtag },
    });
    assert.equal(viewerTaxWithAdminEtag.statusCode, 200);
    assert.notEqual(viewerTaxWithAdminEtag.headers.etag, adminTaxEtag);

    const adminDir = await rawHttpRequest(baseUrl, '/api/directory/users', { headers: authHeaders });
    assert.equal(adminDir.statusCode, 200);
    const adminDirEtag = String(adminDir.headers.etag ?? '');
    const viewerDirWithAdminEtag = await rawHttpRequest(baseUrl, '/api/directory/users', {
      headers: { ...viewerAuthHeaders, 'if-none-match': adminDirEtag },
    });
    assert.equal(viewerDirWithAdminEtag.statusCode, 200);
    assert.notEqual(viewerDirWithAdminEtag.headers.etag, adminDirEtag);

    const orgBeforeRev = await rawHttpRequest(baseUrl, '/api/org/directory', { headers: authHeaders });
    assert.equal(orgBeforeRev.statusCode, 200);
    const orgBeforeRevEtag = String(orgBeforeRev.headers.etag ?? '');

    const bumpRoleRes = await rawHttpRequest(baseUrl, '/api/admin/permissions/roles', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ name: 'Analyst CBI69 Policy Bump' }),
    });
    assert.equal(bumpRoleRes.statusCode, 201);

    const taxAfterRev = await rawHttpRequest(baseUrl, '/api/datasets/taxonomy', {
      headers: { ...authHeaders, 'if-none-match': adminTaxEtag },
    });
    assert.equal(taxAfterRev.statusCode, 200);
    assert.notEqual(taxAfterRev.headers.etag, adminTaxEtag);

    const orgAfterRev = await rawHttpRequest(baseUrl, '/api/org/directory', {
      headers: { ...authHeaders, 'if-none-match': orgBeforeRevEtag },
    });
    assert.equal(orgAfterRev.statusCode, 200);
    assert.notEqual(orgAfterRev.headers.etag, orgBeforeRevEtag);
  });

  test('CBI-70 cross-user & policyRevision ETag/304 isolation + gzip/brotli 304 invariants + sigWindow rollover', async () => {
    const domainId = 'acme-isolation';
    let currentMs = Date.parse('2026-12-15T10:00:00.000Z');
    const controlPlane = new InMemoryControlPlaneStore({ nowMs: () => currentMs });
    const lake = await createTempLakeWithTaxonomy(domainId, controlPlane);
    cleanups.push(lake.cleanup);

    const { departments, users } = buildSyntheticOrgFixture(60);
    const provider = createMockIdentityProvider({
      initialDepartments: departments,
      initialUsers: users,
    });
    const orgStore = new InMemoryOrgDirectoryStore();
    for (const dept of departments) {
      orgStore.upsertDepartment({
        ...dept,
        externalProvider: 'mock',
        isDeleted: false,
        lastEventTs: 1000,
        lastEventId: `iso_${dept.deptId}`,
        unresolvedParent: false,
      });
    }
    for (const user of users) {
      orgStore.upsertUser({
        ...user,
        ancestorDeptIds: ['dept_root', user.primaryDeptId],
        deptIds: [user.primaryDeptId],
        roles: ['platform_user'],
        permVersion: 1,
        isSynthetic: true,
        lastEventTs: 1000,
        lastEventId: `iso_${user.userId}`,
      });
    }
    orgStore.upsertUser({
      userId: 'usr_synth_viewer',
      displayName: 'Taylor Wu',
      primaryDeptId: 'dept_unit_2',
      status: 'active',
      externalProvider: 'mock',
      externalSubjectId: 'synth-viewer',
      ancestorDeptIds: ['dept_root', 'dept_unit_2'],
      deptIds: ['dept_unit_2'],
      roles: ['platform_admin'],
      permVersion: 1,
      isSynthetic: true,
      lastEventTs: 1000,
      lastEventId: 'iso_admin_b',
      attributes: { email: 'taylor.wu@synthetic.local' },
    });

    const domainExtension: ApiDomainExtension = {
      domainId,
      slices: [
        {
          name: 'summary_cube',
          lakeArtifact: 'ads/summary_cube.json',
          wave: 1,
          layer: 'layer1_summary',
          cerbosResource: 'bi_dashboard',
          cerbosAction: 'view_agg_cube',
          targetKind: 'monthly_cube',
          orderBy: ['month'],
        },
      ],
      columnWhitelists: {
        summary_cube: {
          month: { col: 'month', duckdbType: 'VARCHAR' },
          inflow: { col: 'inflow', duckdbType: 'DOUBLE' },
        },
      },
      drilldownConfig: {
        lakeGlob: 'ads/summary_cube.json',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'month DESC',
      },
      mcpTools: [],
      directoryFixtures: { departments, users },
    };

    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: 'cbi70-isolation-secret-0123456789abcdef',
      AUTH_ALLOW_MOCK_IN_PROD: 'true',
      AUTH_COOKIE_SECURE: 'false',
      FEISHU_ADMIN_SUBJECT_IDS: 'usr_synth_admin,usr_synth_viewer',
      EDGE_SIGNATURE_TTL_SECONDS: '120',
    });

    const server = createPlatformServer({
      domainExtension,
      lakeRoot: lake.lakeRoot,
      auth: { config: authConfig, provider, nowMs: () => currentMs },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: controlPlane },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const loginAs = async (personaId: string) => {
      const res = await rawHttpRequest(baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ personaId }),
      });
      assert.equal(res.statusCode, 200, `Login failed for ${personaId}: ${decodeBody(res)}`);
      const body = JSON.parse(decodeBody(res)) as { accessToken: string; user: { userId: string } };
      return {
        userId: body.user.userId,
        auth: { authorization: `Bearer ${body.accessToken}` },
      };
    };

    const adminA = await loginAs('synth-admin');
    const allowRes = await rawHttpRequest(baseUrl, '/api/admin/permissions/login-allowlist', {
      method: 'PUT',
      headers: { ...adminA.auth, 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({
        mode: 'allowlist',
        allowedUserIds: ['usr_synth_analyst', 'usr_synth_viewer'],
        allowedEmails: [],
        allowedDeptIds: [],
      }),
    });
    assert.equal(allowRes.statusCode, 200);

    const adminB = await loginAs('synth-viewer');
    const analyst = await loginAs('synth-analyst');

    const cfgA = await rawHttpRequest(baseUrl, '/api/admin/permissions/config', {
      headers: { ...adminA.auth, 'accept-encoding': 'br, gzip' },
    });
    assert.equal(cfgA.statusCode, 200);
    const etagCfgA = String(cfgA.headers.etag ?? '');
    assert.ok(etagCfgA.startsWith('W/"'));
    assert.equal((JSON.parse(decodeBody(cfgA)) as { currentAdminUserId: string }).currentAdminUserId, adminA.userId);

    const cfgBWithAEtag = await rawHttpRequest(baseUrl, '/api/admin/permissions/config', {
      headers: { ...adminB.auth, 'accept-encoding': 'gzip', 'if-none-match': etagCfgA },
    });
    assert.equal(cfgBWithAEtag.statusCode, 200, 'Admin B must NEVER receive 304 for Admin A ETag');
    const etagCfgB = String(cfgBWithAEtag.headers.etag ?? '');
    assert.notEqual(etagCfgB, etagCfgA);
    assert.equal((JSON.parse(decodeBody(cfgBWithAEtag)) as { currentAdminUserId: string }).currentAdminUserId, adminB.userId);

    const analystCfg = await rawHttpRequest(baseUrl, '/api/admin/permissions/config', {
      headers: { ...analyst.auth, 'if-none-match': etagCfgA },
    });
    assert.equal(analystCfg.statusCode, 403, 'Non-admin must fail closed with 403 even with a matching admin ETag');

    const orgA = await rawHttpRequest(baseUrl, '/api/org/directory', {
      headers: { ...adminA.auth, 'accept-encoding': 'gzip' },
    });
    assert.equal(orgA.statusCode, 200);
    const orgAEtag = String(orgA.headers.etag ?? '');
    const analystOrg = await rawHttpRequest(baseUrl, '/api/org/directory', {
      headers: { ...analyst.auth, 'if-none-match': orgAEtag },
    });
    assert.equal(analystOrg.statusCode, 403, 'Non-admin must fail closed with 403 on /api/org/directory');

    for (const acceptEnc of ['br, gzip', 'gzip'] as const) {
      const res304 = await rawHttpRequest(baseUrl, '/api/org/directory', {
        headers: { ...adminA.auth, 'accept-encoding': acceptEnc, 'if-none-match': orgAEtag },
      });
      assert.equal(res304.statusCode, 304);
      assert.equal(res304.rawBody.byteLength, 0);
      assert.equal(res304.headers.etag, orgAEtag);
      assert.equal(res304.headers['content-encoding'], undefined);
      assert.ok(String(res304.headers.vary ?? '').toLowerCase().includes('accept-encoding'));
    }

    const manAdminA = await rawHttpRequest(baseUrl, '/api/datasets/manifest', {
      headers: { ...adminA.auth, 'accept-encoding': 'br, gzip' },
    });
    assert.equal(manAdminA.statusCode, 200);
    const manAdminAEtag = String(manAdminA.headers.etag ?? '');
    const manAdminABody = JSON.parse(decodeBody(manAdminA)) as { permHash: string; policyRevision: number };

    const manAnalyst = await rawHttpRequest(baseUrl, '/api/datasets/manifest', {
      headers: { ...analyst.auth, 'accept-encoding': 'gzip', 'if-none-match': manAdminAEtag },
    });
    assert.equal(manAnalyst.statusCode, 200, 'Analyst must NEVER receive 304 for Admin manifest ETag');
    const manAnalystEtag = String(manAnalyst.headers.etag ?? '');
    const manAnalystBody = JSON.parse(decodeBody(manAnalyst)) as { permHash: string; policyRevision: number };
    assert.notEqual(manAnalystEtag, manAdminAEtag);
    assert.notEqual(manAnalystBody.permHash, manAdminABody.permHash);

    const manAnalyst304 = await rawHttpRequest(baseUrl, '/api/datasets/manifest', {
      headers: { ...analyst.auth, 'accept-encoding': 'br, gzip', 'if-none-match': manAnalystEtag },
    });
    assert.equal(manAnalyst304.statusCode, 304);
    assert.equal(manAnalyst304.rawBody.byteLength, 0);

    const createRoleRes = await rawHttpRequest(baseUrl, '/api/admin/permissions/roles', {
      method: 'POST',
      headers: { ...adminA.auth, 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ name: 'CBI70 Isolation Role' }),
    });
    assert.equal(createRoleRes.statusCode, 201);

    const manAnalystAfterBump = await rawHttpRequest(baseUrl, '/api/datasets/manifest', {
      headers: { ...analyst.auth, 'accept-encoding': 'gzip', 'if-none-match': manAnalystEtag },
    });
    assert.equal(manAnalystAfterBump.statusCode, 200, 'policyRevision bump must invalidate /api/datasets/manifest ETag');
    const manAnalystEtag2 = String(manAnalystAfterBump.headers.etag ?? '');
    const manAnalystBody2 = JSON.parse(decodeBody(manAnalystAfterBump)) as { policyRevision: number };
    assert.notEqual(manAnalystEtag2, manAnalystEtag);
    assert.ok(manAnalystBody2.policyRevision > manAnalystBody.policyRevision);

    const cfgBAfterBump = await rawHttpRequest(baseUrl, '/api/admin/permissions/config', {
      headers: { ...adminB.auth, 'if-none-match': etagCfgB },
    });
    assert.equal(cfgBAfterBump.statusCode, 200, 'policyRevision bump by Admin A must invalidate Admin B config ETag');
    assert.notEqual(cfgBAfterBump.headers.etag, etagCfgB);

    currentMs += 65_000;
    const manAfterSigWindow = await rawHttpRequest(baseUrl, '/api/datasets/manifest', {
      headers: { ...analyst.auth, 'accept-encoding': 'br, gzip', 'if-none-match': manAnalystEtag2 },
    });
    assert.equal(manAfterSigWindow.statusCode, 200, 'sigWindow rollover must invalidate /api/datasets/manifest ETag');
    assert.notEqual(manAfterSigWindow.headers.etag, manAnalystEtag2);
  });
});
