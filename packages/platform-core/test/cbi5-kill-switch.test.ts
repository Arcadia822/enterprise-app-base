import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  AdminAuditLogsResponse,
  AdminSecurityEpochResponse,
  ApiDomainExtension,
  DatasetManifestResponse,
  HeartbeatResponse,
  SecurityEpochBumpResponse,
} from '@local-bi/contracts';
import {
  createPlatformServer,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  resolveAuthConfigFromEnv,
  signEdgeSliceUrl,
  verifySameOriginPost,
} from '../src/index.ts';

const TEST_SECRET = 'cbi5-kill-switch-test-session-secret-32b!';

const TEST_DOMAIN: ApiDomainExtension = {
  domainId: 'sample-domain',
  slices: [
    {
      name: 'monthly_cube',
      wave: 1,
      lakeArtifact: 'slices/monthly_cube.json',
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_summary',
      targetKind: 'ledger_row',
      orderBy: ['month DESC'],
    },
    {
      name: 'linked_slice',
      wave: 1,
      lakeArtifact: 'slices/linked_slice.json',
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_summary',
      targetKind: 'ledger_row',
      orderBy: ['month DESC'],
    },
    {
      name: 'escaped_slice',
      wave: 1,
      lakeArtifact: 'escaped/secret.json',
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_summary',
      targetKind: 'ledger_row',
      orderBy: ['month DESC'],
    },
  ],
  mcpTools: [
    {
      name: 'get_summary',
      description: 'Read summary slice',
      readOnly: true,
      sliceName: 'monthly_cube',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
  ],
  drilldownConfig: {
    lakeGlob: 'slices/*.parquet',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'month DESC',
  },
  columnWhitelists: {
    ledger_row: {
      dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
    },
  },
};

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function extractCookiePair(setCookies: readonly string[], name: string): string {
  const match = setCookies.find((item) => item.startsWith(`${name}=`));
  assert.ok(match, `Expected Set-Cookie header for ${name}`);
  return match.split(';', 1)[0]!;
}

function createLakeFixture(dataVersion = '2026-12-10-01'): {
  readonly rootDir: string;
  readonly lakeRoot: string;
  readonly outsideSecretFile: string;
} {
  const rootDir = mkdtempSync(join(tmpdir(), 'local-bi-cbi5-'));
  const lakeRoot = join(rootDir, 'lake-root');
  const domainDir = join(lakeRoot, 'sample-domain');
  const versionDir = join(domainDir, 'lake', `v=${dataVersion}`);
  const slicesDir = join(versionDir, 'slices');
  const outsideDir = join(rootDir, 'outside');

  mkdirSync(slicesDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const outsideSecretFile = join(outsideDir, 'secret.json');
  writeFileSync(outsideSecretFile, JSON.stringify({ secret: true }), 'utf-8');

  const sliceFile = join(slicesDir, 'monthly_cube.json');
  const slicePayload = JSON.stringify([{ month: '2026-12', amount: 42 }]);
  writeFileSync(sliceFile, slicePayload, 'utf-8');

  symlinkSync(outsideSecretFile, join(slicesDir, 'linked_slice.json'));
  symlinkSync(outsideDir, join(versionDir, 'escaped'));

  const manifestFile = join(versionDir, 'release-manifest.json');
  writeFileSync(
    manifestFile,
    JSON.stringify({
      domainId: 'sample-domain',
      version: dataVersion,
      generatedAt: '2026-12-10T10:00:00.000Z',
      artifacts: [
        {
          name: 'monthly_cube',
          path: 'slices/monthly_cube.json',
          format: 'json',
          rowCount: 1,
          byteSize: Buffer.byteLength(slicePayload, 'utf8'),
          sha256: createHash('sha256').update(slicePayload).digest('hex'),
        },
      ],
    }),
    'utf-8',
  );

  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId: 'sample-domain',
      activeVersion: dataVersion,
      previousVersion: null,
      switchedAt: '2026-12-10T10:00:00.000Z',
      manifestPath: `lake/v=${dataVersion}/release-manifest.json`,
    }),
    'utf-8',
  );

  return { rootDir, lakeRoot, outsideSecretFile };
}

async function rawGet(
  baseUrl: string,
  rawPathAndQuery: string,
  headers: Record<string, string> = {},
): Promise<{
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}> {
  const target = new URL(baseUrl);
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: rawPathAndQuery,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) =>
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk),
        );
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function withServer(
  options: {
    readonly lakeRoot?: string;
    readonly controlPlaneStore?: InMemoryControlPlaneStore;
    readonly orgStore?: InMemoryOrgDirectoryStore;
    readonly nowMs?: () => number;
    readonly allowSimulateRevoked?: boolean;
    readonly envOverrides?: Record<string, string>;
  },
  run: (ctx: {
    readonly baseUrl: string;
    readonly controlPlaneStore: InMemoryControlPlaneStore;
    readonly authConfig: ReturnType<typeof resolveAuthConfigFromEnv>;
  }) => Promise<void>,
): Promise<void> {
  const fixture = options.lakeRoot ? null : createLakeFixture();
  const lakeRoot = options.lakeRoot ?? fixture!.lakeRoot;
  const controlPlaneStore = options.controlPlaneStore ?? new InMemoryControlPlaneStore();
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_SESSION_SECRET: TEST_SECRET,
    AUTH_ALLOWED_ORIGINS: 'http://localhost:3000',
    EDGE_SIGNATURE_TTL_SECONDS: '300',
    ALLOW_SIMULATE_REVOKED: options.allowSimulateRevoked ? '1' : '0',
    ...options.envOverrides,
  });

  const server = createPlatformServer({
    domainExtension: TEST_DOMAIN,
    lakeRoot,
    auth: {
      config: authConfig,
      allowSimulateRevoked: options.allowSimulateRevoked,
      nowMs: options.nowMs,
    },
    ...(options.orgStore ? { orgSync: { store: options.orgStore } } : {}),
    controlPlane: { store: controlPlaneStore },
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    await run({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      controlPlaneStore,
      authConfig,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (fixture) {
      rmSync(fixture.rootDir, { recursive: true, force: true });
    }
  }
}

async function loginMock(
  baseUrl: string,
  personaId: string,
): Promise<{
  readonly status: number;
  readonly accessToken: string;
  readonly cookie: string;
  readonly permHash: string;
  readonly securityEpoch: number;
  readonly userId: string;
}> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personaId }),
  });
  const body = (await res.json()) as {
    accessToken?: string;
    permHash?: string;
    securityEpoch?: number;
    user?: { userId?: string };
  };
  const cookie =
    res.status === 200 ? extractCookiePair(res.headers.getSetCookie(), 'bi_sid') : '';
  return {
    status: res.status,
    accessToken: body.accessToken ?? '',
    cookie,
    permHash: body.permHash ?? '',
    securityEpoch: body.securityEpoch ?? 0,
    userId: body.user?.userId ?? '',
  };
}

describe('@local-bi/platform-core CBI-5 Emergency Kill-Switch & Edge Security', () => {
  test('Admin security-epoch routes enforce RBAC + audit, rotate epoch atomically, and survive restart with 403 PURGE_LOCAL_CACHE fallback', async () => {
    const sharedControlPlane = new InMemoryControlPlaneStore();
    const fixture = createLakeFixture();

    try {
      let analystCookie = '';
      let analystJwt = '';
      let adminCookie = '';

      await withServer({ lakeRoot: fixture.lakeRoot, controlPlaneStore: sharedControlPlane }, async ({ baseUrl }) => {
        const unauthEpoch = await fetch(`${baseUrl}/api/admin/security-epoch`);
        assert.equal(unauthEpoch.status, 401);

        const analyst = await loginMock(baseUrl, 'synth-analyst');
        const admin = await loginMock(baseUrl, 'synth-admin');
        analystCookie = analyst.cookie;
        analystJwt = analyst.accessToken;
        adminCookie = admin.cookie;

        const userGetEpoch = await fetch(`${baseUrl}/api/admin/security-epoch`, {
          headers: { authorization: `Bearer ${analyst.accessToken}` },
        });
        assert.equal(userGetEpoch.status, 403);

        const userBumpEpoch = await fetch(`${baseUrl}/api/admin/security-epoch/bump`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${analyst.accessToken}`,
          },
          body: JSON.stringify({ reason: 'unauthorized', confirm: true }),
        });
        assert.equal(userBumpEpoch.status, 403);

        const userKillSwitch = await fetch(`${baseUrl}/api/admin/kill-switch`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${analyst.accessToken}`,
          },
          body: JSON.stringify({ action: 'trigger', reason: 'unauthorized', confirm: true }),
        });
        assert.equal(userKillSwitch.status, 403);

        const crossOriginBump = await fetch(`${baseUrl}/api/admin/security-epoch/bump`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://evil.example',
            cookie: admin.cookie,
          },
          body: JSON.stringify({ reason: 'csrf', confirm: true }),
        });
        assert.equal(crossOriginBump.status, 403);
        assert.equal(((await crossOriginBump.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

        const badConfirm = await fetch(`${baseUrl}/api/admin/security-epoch/bump`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
          body: JSON.stringify({ reason: 'ok', confirm: false }),
        });
        assert.equal(badConfirm.status, 400);
        assert.equal(((await badConfirm.json()) as { code: string }).code, 'INVALID_ADMIN_REQUEST');

        const badReason = await fetch(`${baseUrl}/api/admin/security-epoch/bump`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
          body: JSON.stringify({ reason: '   ', confirm: true }),
        });
        assert.equal(badReason.status, 400);
        assert.equal(((await badReason.json()) as { code: string }).code, 'INVALID_ADMIN_REQUEST');

        const initialRes = await fetch(`${baseUrl}/api/admin/security-epoch`, {
          headers: { cookie: admin.cookie },
        });
        assert.equal(initialRes.status, 200);
        const initialBody = (await initialRes.json()) as AdminSecurityEpochResponse;
        assert.equal(initialBody.securityEpoch, 1);
        assert.equal(initialBody.globalEpoch, 1);
        assert.equal(initialBody.killSwitchActive, false);
        assert.equal(initialBody.mcpEnabled, true);

        const bumpRes = await fetch(`${baseUrl}/api/admin/security-epoch/bump`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
          body: JSON.stringify({ reason: 'emergency-key-rotation', confirm: true }),
        });
        assert.equal(bumpRes.status, 200);
        const bumpBody = (await bumpRes.json()) as SecurityEpochBumpResponse;
        assert.equal(bumpBody.ok, true);
        assert.equal(bumpBody.securityEpoch, 2);
        assert.equal(bumpBody.globalEpoch, 2);
        assert.equal(bumpBody.killSwitchActive, false);
        assert.equal(bumpBody.mcpEnabled, true);
        assert.ok(bumpBody.revokedSessions >= 2);

        const adminEpoch2 = await loginMock(baseUrl, 'synth-admin');
        assert.equal(adminEpoch2.status, 200);
        assert.equal(adminEpoch2.securityEpoch, 2);

        const epochAfter = (await fetch(`${baseUrl}/api/admin/security-epoch`, {
          headers: { cookie: adminEpoch2.cookie },
        }).then((r) => r.json())) as AdminSecurityEpochResponse;
        assert.equal(epochAfter.securityEpoch, 2);
        assert.equal(epochAfter.reason, 'emergency-key-rotation');

        const logs = (await fetch(`${baseUrl}/api/admin/audit-logs`, {
          headers: { cookie: adminEpoch2.cookie },
        }).then((r) => r.json())) as AdminAuditLogsResponse;

        const deniedAdminLogs = logs.entries.filter((e) => e.eventAction === 'ADMIN_ACCESS_DENIED');
        assert.equal(deniedAdminLogs.length, 3);
        for (const entry of deniedAdminLogs) {
          assert.equal(entry.channel, 'ADMIN_API');
          assert.equal(entry.decision, 'DENY');
        }
        assert.ok(
          logs.entries.some(
            (e) =>
              e.eventAction === 'SECURITY_EPOCH_BUMPED' &&
              e.channel === 'ADMIN_API' &&
              e.decision === 'PURGE',
          ),
        );
      });

      await withServer({ lakeRoot: fixture.lakeRoot, controlPlaneStore: sharedControlPlane }, async ({ baseUrl }) => {
        const manifestCookieAfterRestart = await fetch(`${baseUrl}/api/datasets/manifest`, {
          headers: { cookie: analystCookie },
        });
        assert.equal(manifestCookieAfterRestart.status, 403);
        const manifestErr = (await manifestCookieAfterRestart.json()) as {
          code: string;
          action?: string;
        };
        assert.equal(manifestErr.code, 'SESSION_REVOKED');
        assert.equal(manifestErr.action, 'PURGE_LOCAL_CACHE');

        const manifestJwtAfterRestart = await fetch(`${baseUrl}/api/datasets/manifest`, {
          headers: { authorization: `Bearer ${analystJwt}` },
        });
        assert.equal(manifestJwtAfterRestart.status, 403);
        assert.equal(((await manifestJwtAfterRestart.json()) as { action?: string }).action, 'PURGE_LOCAL_CACHE');

        const refreshAfterRestart = await fetch(`${baseUrl}/api/auth/refresh`, {
          method: 'POST',
          headers: { origin: baseUrl, cookie: adminCookie },
        });
        assert.equal(refreshAfterRestart.status, 403);
        const refreshBody = (await refreshAfterRestart.json()) as { code: string; action?: string };
        assert.equal(refreshBody.code, 'SESSION_REVOKED');
        assert.equal(refreshBody.action, 'PURGE_LOCAL_CACHE');
        const refreshClear = refreshAfterRestart.headers
          .getSetCookie()
          .find((c) => c.startsWith('bi_sid='));
        assert.ok(refreshClear?.includes('Max-Age=0'));

        const hbAfterRestart = await fetch(`${baseUrl}/api/auth/heartbeat`, {
          headers: { cookie: analystCookie, authorization: `Bearer ${analystJwt}` },
        });
        assert.equal(hbAfterRestart.status, 403);
        const hbBody = (await hbAfterRestart.json()) as HeartbeatResponse;
        assert.equal(hbBody.action, 'PURGE_LOCAL_CACHE');
        const hbClear = hbAfterRestart.headers
          .getSetCookie()
          .find((c) => c.startsWith('bi_sid='));
        assert.ok(hbClear?.includes('Max-Age=0'));
      });
    } finally {
      rmSync(fixture.rootDir, { recursive: true, force: true });
    }
  });

  test('GET /slices/* enforces signed URLs, TTL, epoch rotation, kill-switch preemption, path/symlink containment, and SLICE_ACCESS_DENIED audit logs', async () => {
    let clockMs = Date.UTC(2026, 11, 10, 12, 0, 0);

    await withServer({ nowMs: () => clockMs }, async ({ baseUrl, authConfig }) => {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(manifestRes.status, 200);
      const manifest = (await manifestRes.json()) as DatasetManifestResponse;
      assert.equal(manifest.securityEpoch, 1);
      const sliceItem = manifest.slices.find((s) => s.name === 'monthly_cube');
      assert.ok(sliceItem);
      assert.ok(sliceItem.expiresAt);

      const okNoCookie = await fetch(`${baseUrl}${sliceItem.url}`);
      assert.equal(okNoCookie.status, 200);
      assert.equal(okNoCookie.headers.get('cache-control'), 'private, no-store');
      assert.equal(okNoCookie.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(okNoCookie.headers.get('content-type'), 'application/json; charset=utf-8');
      const rows = (await okNoCookie.json()) as Array<{ month: string; amount: number }>;
      assert.deepEqual(rows, [{ month: '2026-12', amount: 42 }]);

      const okWithAuth = await fetch(`${baseUrl}${sliceItem.url}`, {
        headers: { cookie: analyst.cookie },
      });
      assert.equal(okWithAuth.status, 200);

      const wrongUserAuth = await fetch(`${baseUrl}${sliceItem.url}`, {
        headers: { cookie: admin.cookie },
      });
      assert.equal(wrongUserAuth.status, 403);
      const wrongUserBody = (await wrongUserAuth.json()) as { code: string; action?: string };
      assert.equal(wrongUserBody.code, 'SESSION_REVOKED');
      assert.equal(wrongUserBody.action, 'PURGE_LOCAL_CACHE');

      const tamperedUrl = sliceItem.url.replace('sig=', 'sig=tampered');
      const tamperedRes = await fetch(`${baseUrl}${tamperedUrl}`);
      assert.equal(tamperedRes.status, 403);
      assert.equal(((await tamperedRes.json()) as { code: string }).code, 'EDGE_SIGNATURE_INVALID');

      const rawTraversal1 = await rawGet(
        baseUrl,
        '/slices/sample-domain/2026-12-10-01/slices/../../../outside/secret.json',
      );
      assert.equal(rawTraversal1.status, 403);
      assert.equal(JSON.parse(rawTraversal1.body).code, 'FORBIDDEN');

      const rawTraversalNormalized = await rawGet(
        baseUrl,
        '/slices/sample-domain/2026-12-10-01/slices/../../outside/secret.json',
      );
      assert.ok(
        rawTraversalNormalized.status === 403 || rawTraversalNormalized.status === 404,
      );

      const rawTraversal2 = await rawGet(
        baseUrl,
        '/slices/sample-domain/2026-12-10-01/slices/%2e%2e/secret.json',
      );
      assert.ok(rawTraversal2.status === 403 || rawTraversal2.status === 404);

      const rawEncodedSlash = await rawGet(
        baseUrl,
        '/slices/sample-domain/2026-12-10-01/slices%2f%2e%2e%2fsecret.json',
      );
      assert.equal(rawEncodedSlash.status, 403);
      assert.equal(JSON.parse(rawEncodedSlash.body).code, 'FORBIDDEN');

      const rawBackslash = await rawGet(
        baseUrl,
        '/slices/sample-domain/2026-12-10-01/slices%5c..%5csecret.json',
      );
      assert.equal(rawBackslash.status, 403);

      const wrongDomain = await fetch(
        `${baseUrl}/slices/other-domain/2026-12-10-01/slices/monthly_cube.json`,
      );
      assert.equal(wrongDomain.status, 403);
      assert.equal(((await wrongDomain.json()) as { code: string }).code, 'DOMAIN_NOT_REGISTERED');

      const unregisteredArtifact = await fetch(
        `${baseUrl}/slices/sample-domain/2026-12-10-01/slices/not_registered.json`,
      );
      assert.equal(unregisteredArtifact.status, 404);
      assert.equal(((await unregisteredArtifact.json()) as { code: string }).code, 'SLICE_NOT_FOUND');

      const uninitializedVer = await fetch(
        `${baseUrl}/slices/sample-domain/uninitialized/slices/monthly_cube.json`,
      );
      assert.equal(uninitializedVer.status, 404);

      const linkedSliceItem = manifest.slices.find((s) => s.name === 'linked_slice');
      assert.ok(linkedSliceItem);
      const symlinkFileRes = await fetch(`${baseUrl}${linkedSliceItem.url}`);
      assert.equal(symlinkFileRes.status, 403);
      assert.equal(((await symlinkFileRes.json()) as { code: string }).code, 'FORBIDDEN');

      const escapedSliceItem = manifest.slices.find((s) => s.name === 'escaped_slice');
      assert.ok(escapedSliceItem);
      const symlinkDirRes = await fetch(`${baseUrl}${escapedSliceItem.url}`);
      assert.equal(symlinkDirRes.status, 403);
      assert.equal(((await symlinkDirRes.json()) as { code: string }).code, 'FORBIDDEN');

      clockMs += 301 * 1000;
      const expiredRes = await fetch(`${baseUrl}${sliceItem.url}`);
      assert.equal(expiredRes.status, 403);
      assert.equal(((await expiredRes.json()) as { code: string }).code, 'EDGE_SIGNATURE_EXPIRED');

      const freshEpoch1 = signEdgeSliceUrl({
        domainId: 'sample-domain',
        dataVersion: '2026-12-10-01',
        artifactPath: 'slices/monthly_cube.json',
        securityEpoch: 1,
        permHash: analyst.permHash,
        ttlSeconds: 300,
        signingKey: authConfig.edgeSigningSecret,
        nowSec: Math.floor(clockMs / 1000),
      });
      assert.equal((await fetch(`${baseUrl}${freshEpoch1.url}`)).status, 200);

      const bumpRes = await fetch(`${baseUrl}/api/admin/security-epoch/bump`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
        body: JSON.stringify({ reason: 'edge-invalidation-test', confirm: true }),
      });
      assert.equal(bumpRes.status, 200);

      const afterBumpSlice = await fetch(`${baseUrl}${freshEpoch1.url}`);
      assert.equal(afterBumpSlice.status, 403);
      const afterBumpBody = (await afterBumpSlice.json()) as { code: string; action?: string };
      assert.equal(afterBumpBody.code, 'SESSION_REVOKED');
      assert.equal(afterBumpBody.action, 'PURGE_LOCAL_CACHE');

      const adminEpoch2 = await loginMock(baseUrl, 'synth-admin');
      const ksTrigger = await fetch(`${baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminEpoch2.cookie },
        body: JSON.stringify({ action: 'trigger', reason: 'halt-edge', confirm: true }),
      });
      assert.equal(ksTrigger.status, 200);

      const adminEpoch3 = await loginMock(baseUrl, 'synth-admin');
      assert.equal(adminEpoch3.status, 200);
      assert.equal(adminEpoch3.securityEpoch, 3);

      const manifestHaltedForAdmin = await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { cookie: adminEpoch3.cookie },
      });
      assert.equal(manifestHaltedForAdmin.status, 403);
      assert.equal(
        ((await manifestHaltedForAdmin.json()) as { code: string }).code,
        'KILL_SWITCH_ACTIVE',
      );

      const signedEpoch3 = signEdgeSliceUrl({
        domainId: 'sample-domain',
        dataVersion: '2026-12-10-01',
        artifactPath: 'slices/monthly_cube.json',
        securityEpoch: 3,
        permHash: adminEpoch3.permHash,
        ttlSeconds: 300,
        signingKey: authConfig.edgeSigningSecret,
        nowSec: Math.floor(clockMs / 1000),
      });
      const sliceWhileKilled = await fetch(`${baseUrl}${signedEpoch3.url}`);
      assert.equal(sliceWhileKilled.status, 403);
      assert.equal(sliceWhileKilled.headers.get('cache-control'), 'private, no-store');
      const sliceKilledBody = (await sliceWhileKilled.json()) as { code: string; action?: string };
      assert.equal(sliceKilledBody.code, 'KILL_SWITCH_ACTIVE');
      assert.equal(sliceKilledBody.action, 'PURGE_LOCAL_CACHE');

      const logs = (await fetch(`${baseUrl}/api/admin/audit-logs?eventAction=SLICE_ACCESS_DENIED`, {
        headers: { cookie: adminEpoch3.cookie },
      }).then((r) => r.json())) as AdminAuditLogsResponse;
      assert.ok(logs.entries.length >= 10);
      for (const entry of logs.entries) {
        assert.equal(entry.decision, 'DENY');
        assert.equal(entry.resourceKind, 'lake_slice');
      }
    });
  });

  test('GET /api/auth/heartbeat purges and clears cookies on stale epoch, revoked session, kill-switch, and inactive org user while keeping ?simulateRevoked=1 non-destructive', async () => {
    const orgStore = new InMemoryOrgDirectoryStore();
    await withServer({ allowSimulateRevoked: true, orgStore }, async ({ baseUrl, controlPlaneStore }) => {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');
      assert.equal(analyst.status, 200);
      assert.equal(admin.status, 200);

      const simRes = await fetch(`${baseUrl}/api/auth/heartbeat?simulateRevoked=1`, {
        headers: { cookie: analyst.cookie },
      });
      assert.equal(simRes.status, 403);
      const simBody = (await simRes.json()) as HeartbeatResponse;
      assert.equal(simBody.status, 'revoked');
      assert.equal(simBody.action, 'PURGE_LOCAL_CACHE');
      assert.equal(simRes.headers.getSetCookie().length, 0);

      const stillActive = await fetch(`${baseUrl}/api/auth/heartbeat`, {
        headers: { cookie: analyst.cookie },
      });
      assert.equal(stillActive.status, 200);

      const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { cookie: analyst.cookie },
      });
      assert.equal(manifestRes.status, 200);
      const manifest = (await manifestRes.json()) as DatasetManifestResponse;
      const sliceUrl = manifest.slices[0]!.url;

      const nowEpochMs = Date.now();
      orgStore.upsertUser({
        userId: analyst.userId,
        externalProvider: 'mock',
        externalSubjectId: analyst.userId,
        displayName: 'Analyst',
        primaryDeptId: 'dept_analytics',
        deptIds: ['dept_analytics'],
        ancestorDeptIds: [],
        status: 'inactive',
        roles: ['platform_user'],
        permVersion: 2,
        isSynthetic: true,
        lastEventTs: nowEpochMs,
        lastEventId: 'evt-offboard-analyst-1',
      });

      const inactiveSliceRes = await fetch(`${baseUrl}${sliceUrl}`, {
        headers: { cookie: analyst.cookie },
      });
      assert.equal(inactiveSliceRes.status, 403);
      assert.equal(((await inactiveSliceRes.json()) as { code: string }).code, 'SESSION_REVOKED');

      const viewer = await loginMock(baseUrl, 'synth-viewer');
      assert.equal(viewer.status, 200);
      orgStore.upsertUser({
        userId: viewer.userId,
        externalProvider: 'mock',
        externalSubjectId: viewer.userId,
        displayName: 'Viewer',
        primaryDeptId: 'dept_finance',
        deptIds: ['dept_finance'],
        ancestorDeptIds: [],
        status: 'inactive',
        roles: ['platform_user'],
        permVersion: 2,
        isSynthetic: true,
        lastEventTs: nowEpochMs,
        lastEventId: 'evt-offboard-viewer-1',
      });
      const inactiveRefresh = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: { origin: baseUrl, cookie: viewer.cookie },
      });
      assert.equal(inactiveRefresh.status, 403);
      assert.equal(((await inactiveRefresh.json()) as { action?: string }).action, 'PURGE_LOCAL_CACHE');
      assert.ok(
        inactiveRefresh.headers.getSetCookie().some((c) => c.startsWith('bi_sid=') && c.includes('Max-Age=0')),
      );

      const analyst2 = await loginMock(baseUrl, 'synth-analyst');
      assert.equal(analyst2.status, 403);

      orgStore.upsertUser({
        userId: admin.userId,
        externalProvider: 'mock',
        externalSubjectId: admin.userId,
        displayName: 'Admin',
        primaryDeptId: 'dept_exec',
        deptIds: ['dept_exec'],
        ancestorDeptIds: [],
        status: 'inactive',
        roles: ['platform_admin'],
        permVersion: 2,
        isSynthetic: true,
        lastEventTs: nowEpochMs,
        lastEventId: 'evt-offboard-admin-1',
      });

      const inactiveAdminRes = await fetch(`${baseUrl}/api/admin/security-epoch`, {
        headers: { cookie: admin.cookie },
      });
      assert.equal(inactiveAdminRes.status, 403);
      assert.equal(((await inactiveAdminRes.json()) as { code: string }).code, 'SESSION_REVOKED');

      const adminHbAfter = await fetch(`${baseUrl}/api/auth/heartbeat`, {
        headers: { cookie: admin.cookie },
      });
      assert.equal(adminHbAfter.status, 403);
      assert.equal(((await adminHbAfter.json()) as HeartbeatResponse).action, 'PURGE_LOCAL_CACHE');
      assert.ok(
        adminHbAfter.headers.getSetCookie().some((c) => c.startsWith('bi_sid=') && c.includes('Max-Age=0')),
      );

      const purgeLogs = await controlPlaneStore.listAuditLogs({ eventAction: 'HEARTBEAT_PURGE' });
      assert.ok(purgeLogs.length >= 1);
      assert.equal(purgeLogs[0]?.decision, 'PURGE');
    });
  });

  test('Post-restart MCP fallback returns 403 PURGE_LOCAL_CACHE, verifySameOriginPost enforces cookieSecure/duplicate headers, and pre-sig slice denials log permHash=null', async () => {
    const dupOriginCheck = verifySameOriginPost({
      headers: {
        host: 'bi.internal.example',
        origin: ['https://bi.internal.example', 'https://evil.example'],
      },
    } as never);
    assert.equal(dupOriginCheck.ok, false);

    const httpOnSecureCheck = verifySameOriginPost(
      {
        headers: {
          host: 'bi.internal.example',
          origin: 'http://bi.internal.example',
        },
      } as never,
      [],
      { cookieSecure: true },
    );
    assert.equal(httpOnSecureCheck.ok, false);

    const httpsOnSecureCheck = verifySameOriginPost(
      {
        headers: {
          host: 'bi.internal.example',
          origin: 'https://bi.internal.example',
        },
      } as never,
      [],
      { cookieSecure: true },
    );
    assert.equal(httpsOnSecureCheck.ok, true);

    const sharedControlPlane = new InMemoryControlPlaneStore();
    const fixture = createLakeFixture();
    try {
      let mcpAccessToken = '';
      await withServer({ lakeRoot: fixture.lakeRoot, controlPlaneStore: sharedControlPlane }, async ({ baseUrl }) => {
        const analyst = await loginMock(baseUrl, 'synth-analyst');
        const admin = await loginMock(baseUrl, 'synth-admin');

        const dcRes = await fetch(`${baseUrl}/api/auth/device/code`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read' }),
        });
        const dc = (await dcRes.json()) as { device_code: string; user_code: string };
        await fetch(`${baseUrl}/api/auth/device/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: analyst.cookie },
          body: JSON.stringify({ user_code: dc.user_code, decision: 'approve' }),
        });
        const tokRes = await fetch(`${baseUrl}/api/auth/device/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: dc.device_code,
            client_id: 'bi-mcp-cli',
          }),
        });
        mcpAccessToken = ((await tokRes.json()) as { access_token: string }).access_token;

        const badSlice = await fetch(
          `${baseUrl}/slices/sample-domain/2026-12-10-01/slices/unregistered.json?ph=untrusted-attacker-ph`,
        );
        assert.equal(badSlice.status, 404);
        const sliceDenials = await sharedControlPlane.listAuditLogs({
          eventAction: 'SLICE_ACCESS_DENIED',
        });
        assert.equal(sliceDenials[0]?.permHash, null);

        const bump = await fetch(`${baseUrl}/api/admin/security-epoch/bump`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
          body: JSON.stringify({ reason: 'mcp-restart-test', confirm: true }),
        });
        assert.equal(bump.status, 200);
      });

      await withServer({ lakeRoot: fixture.lakeRoot, controlPlaneStore: sharedControlPlane }, async ({ baseUrl }) => {
        const mcpAfterRestart = await fetch(`${baseUrl}/api/mcp/tools`, {
          headers: { authorization: `Bearer ${mcpAccessToken}` },
        });
        assert.equal(mcpAfterRestart.status, 403);
        const body = (await mcpAfterRestart.json()) as { code: string; action?: string };
        assert.equal(body.code, 'SESSION_REVOKED');
        assert.equal(body.action, 'PURGE_LOCAL_CACHE');

        const admin2 = await loginMock(baseUrl, 'synth-admin');
        await fetch(`${baseUrl}/api/admin/kill-switch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin2.cookie },
          body: JSON.stringify({ action: 'trigger', reason: 'mcp-ks-restart', confirm: true }),
        });

        const mcpKilledRestart = await fetch(`${baseUrl}/api/mcp/tools`, {
          headers: { authorization: `Bearer ${mcpAccessToken}` },
        });
        assert.equal(mcpKilledRestart.status, 403);
        const killedBody = (await mcpKilledRestart.json()) as { code: string; action?: string };
        assert.equal(killedBody.code, 'KILL_SWITCH_ACTIVE');
        assert.equal(killedBody.action, 'PURGE_LOCAL_CACHE');
      });
    } finally {
      rmSync(fixture.rootDir, { recursive: true, force: true });
    }
  });

  test('PBT-A (seed 0xc5a10001): Invariant 1 — epoch/session/device atomicity holds across 50 randomized lifecycle steps including APPROVED codes and MCP tokens', async () => {
    const rng = createSeededRng(0xc5a10001);
    await withServer({}, async ({ baseUrl, controlPlaneStore }) => {
      let expectedEpoch = 1;
      let expectedKillSwitch = false;
      let admin = await loginMock(baseUrl, 'synth-admin');
      assert.equal(admin.status, 200);

      const issuedWebTokens: Array<{ readonly token: string; readonly epoch: number }> = [];
      const issuedMcpGrants: Array<{
        readonly accessToken: string;
        readonly refreshToken: string;
        readonly epoch: number;
      }> = [];
      const issuedDeviceCodes: Array<{ readonly code: string; readonly epoch: number }> = [];

      for (let step = 0; step < 50; step += 1) {
        const roll = rng();

        if (roll < 0.34) {
          const userLogin = await loginMock(baseUrl, 'synth-analyst');
          if (expectedKillSwitch) {
            assert.equal(userLogin.status, 403);
          } else {
            assert.equal(userLogin.status, 200);
            assert.equal(userLogin.securityEpoch, expectedEpoch);
            issuedWebTokens.push({ token: userLogin.accessToken, epoch: expectedEpoch });
          }
          const dcRes = await fetch(`${baseUrl}/api/auth/device/code`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read' }),
          });
          if (expectedKillSwitch) {
            assert.equal(dcRes.status, 403);
          } else {
            assert.equal(dcRes.status, 200);
            const dcBody = (await dcRes.json()) as { device_code: string; user_code: string };
            const subRoll = rng();
            if (subRoll < 0.33) {
              issuedDeviceCodes.push({ code: dcBody.device_code, epoch: expectedEpoch });
            } else if (subRoll < 0.66) {
              const appRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', origin: baseUrl, cookie: userLogin.cookie },
                body: JSON.stringify({ user_code: dcBody.user_code, decision: 'approve' }),
              });
              assert.equal(appRes.status, 200);
              issuedDeviceCodes.push({ code: dcBody.device_code, epoch: expectedEpoch });
            } else {
              const appRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', origin: baseUrl, cookie: userLogin.cookie },
                body: JSON.stringify({ user_code: dcBody.user_code, decision: 'approve' }),
              });
              assert.equal(appRes.status, 200);
              const tokRes = await fetch(`${baseUrl}/api/auth/device/token`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                  device_code: dcBody.device_code,
                  client_id: 'bi-mcp-cli',
                }),
              });
              assert.equal(tokRes.status, 200);
              const tokBody = (await tokRes.json()) as {
                access_token: string;
                refresh_token: string;
                security_epoch: number;
              };
              assert.equal(tokBody.security_epoch, expectedEpoch);
              issuedMcpGrants.push({
                accessToken: tokBody.access_token,
                refreshToken: tokBody.refresh_token,
                epoch: expectedEpoch,
              });
            }
          }
        } else if (roll < 0.58) {
          const bumpRes = await fetch(`${baseUrl}/api/admin/security-epoch/bump`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
            body: JSON.stringify({ reason: `pbt-bump-${step}`, confirm: true }),
          });
          assert.equal(bumpRes.status, 200);
          const bumpBody = (await bumpRes.json()) as SecurityEpochBumpResponse;
          expectedEpoch += 1;
          assert.equal(bumpBody.securityEpoch, expectedEpoch);
          assert.equal(bumpBody.killSwitchActive, expectedKillSwitch);
          assert.equal((await controlPlaneStore.listActiveSessions()).length, 0);

          admin = await loginMock(baseUrl, 'synth-admin');
          assert.equal(admin.status, 200);
          assert.equal(admin.securityEpoch, expectedEpoch);
        } else if (roll < 0.82) {
          const ksRes = await fetch(`${baseUrl}/api/admin/kill-switch`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
            body: JSON.stringify({ action: 'trigger', reason: `pbt-ks-${step}`, confirm: true }),
          });
          assert.equal(ksRes.status, 200);
          expectedEpoch += 1;
          expectedKillSwitch = true;
          assert.equal((await controlPlaneStore.listActiveSessions()).length, 0);

          admin = await loginMock(baseUrl, 'synth-admin');
          assert.equal(admin.status, 200);
          assert.equal(admin.securityEpoch, expectedEpoch);
        } else {
          const clearRes = await fetch(`${baseUrl}/api/admin/kill-switch`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
            body: JSON.stringify({
              action: 'clear',
              reason: `pbt-clear-${step}`,
              confirm: true,
              enableMcp: true,
            }),
          });
          assert.equal(clearRes.status, 200);
          expectedKillSwitch = false;
        }

        for (const item of issuedWebTokens.filter((t) => t.epoch < expectedEpoch)) {
          const hb = await fetch(`${baseUrl}/api/auth/heartbeat`, {
            headers: { authorization: `Bearer ${item.token}` },
          });
          assert.equal(hb.status, 403);
          assert.equal(((await hb.json()) as HeartbeatResponse).action, 'PURGE_LOCAL_CACHE');
        }

        for (const grant of issuedMcpGrants.filter((g) => g.epoch < expectedEpoch)) {
          const mcpRes = await fetch(`${baseUrl}/api/mcp/tools`, {
            headers: { authorization: `Bearer ${grant.accessToken}` },
          });
          assert.equal(mcpRes.status, 403);
          assert.equal(((await mcpRes.json()) as { action?: string }).action, 'PURGE_LOCAL_CACHE');

          if (!expectedKillSwitch) {
            const refRes = await fetch(`${baseUrl}/api/auth/device/token`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                grant_type: 'refresh_token',
                client_id: 'bi-mcp-cli',
                refresh_token: grant.refreshToken,
              }),
            });
            assert.equal(refRes.status, 400);
            assert.equal(((await refRes.json()) as { error: string }).error, 'invalid_grant');
          }
        }

        if (!expectedKillSwitch) {
          for (const dc of issuedDeviceCodes.filter((d) => d.epoch < expectedEpoch)) {
            const poll = await fetch(`${baseUrl}/api/auth/device/token`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                device_code: dc.code,
                client_id: 'bi-mcp-cli',
              }),
            });
            assert.equal(poll.status, 400);
            assert.equal(((await poll.json()) as { error: string }).error, 'expired_token');
          }
        }
      }
    });
  });

  test('PBT-C (seed 0xc5a10002): Invariant 2 — admin routes fail closed across 60 randomized route/credential/role trials with ADMIN_ACCESS_DENIED audit', async () => {
    const rng = createSeededRng(0xc5a10002);
    await withServer({}, async ({ baseUrl, controlPlaneStore }) => {
      let analyst = await loginMock(baseUrl, 'synth-analyst');
      let viewer = await loginMock(baseUrl, 'synth-viewer');
      let admin = await loginMock(baseUrl, 'synth-admin');

      const dcRes = await fetch(`${baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read' }),
      });
      const dc = (await dcRes.json()) as { device_code: string; user_code: string };
      await fetch(`${baseUrl}/api/auth/device/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
        body: JSON.stringify({ user_code: dc.user_code, decision: 'approve' }),
      });
      const tokRes = await fetch(`${baseUrl}/api/auth/device/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: dc.device_code,
          client_id: 'bi-mcp-cli',
        }),
      });
      const adminMcpJwt = ((await tokRes.json()) as { access_token: string }).access_token;

      const endpoints = [
        { method: 'GET', path: '/api/admin/security-epoch', body: undefined },
        {
          method: 'POST',
          path: '/api/admin/security-epoch/bump',
          body: { reason: 'pbt2-bump', confirm: true },
        },
        {
          method: 'POST',
          path: '/api/admin/kill-switch',
          body: { action: 'clear', reason: 'pbt2-clear', confirm: true },
        },
      ] as const;

      for (let i = 0; i < 60; i += 1) {
        const creds = [
          { kind: 'none', headers: {} as Record<string, string>, isNonAdminWeb: false, isMcp: false },
          {
            kind: 'analyst-cookie',
            headers: { cookie: analyst.cookie },
            isNonAdminWeb: true,
            isMcp: false,
          },
          {
            kind: 'analyst-jwt',
            headers: { authorization: `Bearer ${analyst.accessToken}` },
            isNonAdminWeb: true,
            isMcp: false,
          },
          {
            kind: 'viewer-cookie',
            headers: { cookie: viewer.cookie },
            isNonAdminWeb: true,
            isMcp: false,
          },
          {
            kind: 'admin-mcp-jwt',
            headers: { authorization: `Bearer ${adminMcpJwt}` },
            isNonAdminWeb: false,
            isMcp: true,
          },
          {
            kind: 'admin-cookie',
            headers: { cookie: admin.cookie },
            isNonAdminWeb: false,
            isMcp: false,
          },
        ] as const;

        const ep = endpoints[Math.floor(rng() * endpoints.length)]!;
        const cred = creds[Math.floor(rng() * creds.length)]!;
        const deniedBefore = (
          await controlPlaneStore.listAuditLogs({ eventAction: 'ADMIN_ACCESS_DENIED' })
        ).length;

        const res = await fetch(`${baseUrl}${ep.path}`, {
          method: ep.method,
          headers: {
            ...(ep.body ? { 'content-type': 'application/json' } : {}),
            ...(ep.method !== 'GET' ? { origin: baseUrl } : {}),
            ...cred.headers,
          },
          ...(ep.body ? { body: JSON.stringify(ep.body) } : {}),
        });

        const deniedAfter = (
          await controlPlaneStore.listAuditLogs({ eventAction: 'ADMIN_ACCESS_DENIED' })
        ).length;

        if (cred.kind === 'none' || cred.isMcp) {
          assert.equal(res.status, 401);
          assert.equal(deniedAfter, deniedBefore);
        } else if (cred.isNonAdminWeb) {
          assert.equal(res.status, 403);
          const body = (await res.json()) as { code: string };
          assert.equal(body.code, 'FORBIDDEN');
          assert.equal(deniedAfter, deniedBefore + 1);
          const latestDenied = (
            await controlPlaneStore.listAuditLogs({ eventAction: 'ADMIN_ACCESS_DENIED' })
          )[0]!;
          assert.equal(latestDenied.channel, 'ADMIN_API');
          assert.equal(latestDenied.decision, 'DENY');
        } else {
          assert.equal(res.status, 200);
          assert.equal(deniedAfter, deniedBefore);
          if (ep.path === '/api/admin/security-epoch/bump') {
            admin = await loginMock(baseUrl, 'synth-admin');
            analyst = await loginMock(baseUrl, 'synth-analyst');
            viewer = await loginMock(baseUrl, 'synth-viewer');
          }
        }
      }
    });
  });

  test('PBT-D (seed 0xc5a10004): Invariant 4 — killSwitchActive preempts manifest signing and all /slices/* requests across 40 seeded trials', async () => {
    const rng = createSeededRng(0xc5a10004);
    await withServer({}, async ({ baseUrl, controlPlaneStore, authConfig }) => {
      let admin = await loginMock(baseUrl, 'synth-admin');
      let currentEpoch = 1;

      const slicePaths = [
        'valid',
        '/slices/other-domain/2026-12-10-01/slices/monthly_cube.json',
        '/slices/sample-domain/uninitialized/slices/monthly_cube.json',
        '/slices/sample-domain/2026-12-10-01/slices/not_registered.json',
        '/slices/sample-domain/2026-12-10-01/slices/%2e%2e/secret.json',
      ] as const;

      for (let i = 0; i < 40; i += 1) {
        const activateKill = rng() < 0.65;
        if (activateKill) {
          await fetch(`${baseUrl}/api/admin/kill-switch`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
            body: JSON.stringify({ action: 'trigger', reason: `pbt4-ks-${i}`, confirm: true }),
          });
          currentEpoch += 1;
          admin = await loginMock(baseUrl, 'synth-admin');
        } else {
          await fetch(`${baseUrl}/api/admin/kill-switch`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
            body: JSON.stringify({
              action: 'clear',
              reason: `pbt4-clr-${i}`,
              confirm: true,
              enableMcp: true,
            }),
          });
        }

        const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest`, {
          headers: { cookie: admin.cookie },
        });
        if (activateKill) {
          assert.equal(manifestRes.status, 403);
          assert.equal(((await manifestRes.json()) as { code: string }).code, 'KILL_SWITCH_ACTIVE');
        } else {
          assert.equal(manifestRes.status, 200);
        }

        const signedValid = signEdgeSliceUrl({
          domainId: 'sample-domain',
          dataVersion: '2026-12-10-01',
          artifactPath: 'slices/monthly_cube.json',
          securityEpoch: currentEpoch,
          permHash: admin.permHash,
          ttlSeconds: 300,
          signingKey: authConfig.edgeSigningSecret,
        });

        const pick = slicePaths[Math.floor(rng() * slicePaths.length)]!;
        const targetPath = pick === 'valid' ? signedValid.url : pick;
        const denialsBefore = (
          await controlPlaneStore.listAuditLogs({ eventAction: 'SLICE_ACCESS_DENIED' })
        ).length;

        const sliceRes = await rawGet(baseUrl, targetPath);
        const denialsAfter = (
          await controlPlaneStore.listAuditLogs({ eventAction: 'SLICE_ACCESS_DENIED' })
        ).length;

        if (activateKill) {
          assert.equal(sliceRes.status, 403);
          assert.equal(sliceRes.headers['cache-control'], 'private, no-store');
          assert.equal(JSON.parse(sliceRes.body).code, 'KILL_SWITCH_ACTIVE');
          assert.equal(denialsAfter, denialsBefore + 1);
          const latest = (
            await controlPlaneStore.listAuditLogs({ eventAction: 'SLICE_ACCESS_DENIED' })
          )[0]!;
          assert.equal(latest.decision, 'DENY');
        } else if (pick === 'valid') {
          assert.equal(sliceRes.status, 200);
          assert.equal(denialsAfter, denialsBefore);
        } else {
          assert.ok(sliceRes.status === 403 || sliceRes.status === 404);
          assert.equal(denialsAfter, denialsBefore + 1);
        }
      }
    });
  });

  test('PBT-E (seed 0xc5a10005): Invariant 5 — adversarial path/symlink containment rejects all unsafe /slices/* requests across 50 seeded trials', async () => {
    const rng = createSeededRng(0xc5a10005);
    await withServer({}, async ({ baseUrl, controlPlaneStore, authConfig }) => {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const nowSec = Math.floor(Date.now() / 1000);

      const signedLinked = signEdgeSliceUrl({
        domainId: 'sample-domain',
        dataVersion: '2026-12-10-01',
        artifactPath: 'slices/linked_slice.json',
        securityEpoch: 1,
        permHash: analyst.permHash,
        ttlSeconds: 300,
        signingKey: authConfig.edgeSigningSecret,
        nowSec,
      }).url;
      const signedEscaped = signEdgeSliceUrl({
        domainId: 'sample-domain',
        dataVersion: '2026-12-10-01',
        artifactPath: 'escaped/secret.json',
        securityEpoch: 1,
        permHash: analyst.permHash,
        ttlSeconds: 300,
        signingKey: authConfig.edgeSigningSecret,
        nowSec,
      }).url;
      const signedValid = signEdgeSliceUrl({
        domainId: 'sample-domain',
        dataVersion: '2026-12-10-01',
        artifactPath: 'slices/monthly_cube.json',
        securityEpoch: 1,
        permHash: analyst.permHash,
        ttlSeconds: 300,
        signingKey: authConfig.edgeSigningSecret,
        nowSec,
      }).url;

      const query = signedValid.slice(signedValid.indexOf('?'));
      const candidates = [
        { path: signedLinked, expectOk: false },
        { path: signedEscaped, expectOk: false },
        { path: `/slices/sample-domain/2026-12-10-01/slices/../../../secret.json${query}`, expectOk: false },
        { path: `/slices/sample-domain/2026-12-10-01/slices%2f%2e%2e%2fsecret.json${query}`, expectOk: false },
        { path: `/slices/sample-domain/2026-12-10-01/slices%5c..%5csecret.json${query}`, expectOk: false },
        { path: `/slices/sample-domain/2026-12-10-01//slices/monthly_cube.json${query}`, expectOk: false },
        { path: `/slices/sample-domain/2026-12-10-01/slices%00/monthly_cube.json${query}`, expectOk: false },
        { path: `/slices/wrong-domain/2026-12-10-01/slices/monthly_cube.json${query}`, expectOk: false },
        { path: `/slices/sample-domain/uninitialized/slices/monthly_cube.json${query}`, expectOk: false },
        { path: `/slices/sample-domain/2026-12-10-01/slices/unlisted.json${query}`, expectOk: false },
        { path: signedValid, expectOk: true },
      ] as const;

      for (let i = 0; i < 50; i += 1) {
        const pick = candidates[Math.floor(rng() * candidates.length)]!;
        const denialsBefore = (
          await controlPlaneStore.listAuditLogs({ eventAction: 'SLICE_ACCESS_DENIED' })
        ).length;
        const res = await rawGet(baseUrl, pick.path);
        const denialsAfter = (
          await controlPlaneStore.listAuditLogs({ eventAction: 'SLICE_ACCESS_DENIED' })
        ).length;

        if (pick.expectOk) {
          assert.equal(res.status, 200);
          assert.equal(denialsAfter, denialsBefore);
        } else {
          assert.ok(res.status === 403 || res.status === 404);
          assert.equal(denialsAfter, denialsBefore + 1);
          const latest = (
            await controlPlaneStore.listAuditLogs({ eventAction: 'SLICE_ACCESS_DENIED' })
          )[0]!;
          assert.equal(latest.decision, 'DENY');
        }
      }
    });
  });

  test('PBT-B (seed 0xc5a10006): Invariant 6 — heartbeat purge vs simulateRevoked=1 holds across 45 seeded scenarios', async () => {
    const rng = createSeededRng(0xc5a10006);
    const orgStore = new InMemoryOrgDirectoryStore();
    await withServer({ allowSimulateRevoked: true, orgStore }, async ({ baseUrl, controlPlaneStore }) => {
      const admin = await loginMock(baseUrl, 'synth-admin');
      let currentAdminCookie = admin.cookie;

      for (let i = 0; i < 45; i += 1) {
        orgStore.upsertUser({
          userId: 'usr_synth_analyst',
          externalProvider: 'mock',
          externalSubjectId: 'usr_synth_analyst',
          displayName: 'Alex Chen',
          primaryDeptId: 'dept_analytics',
          deptIds: ['dept_analytics'],
          ancestorDeptIds: [],
          status: 'active',
          roles: ['platform_user'],
          permVersion: 1,
          isSynthetic: true,
          lastEventTs: 1_800_000_000_000 + i * 10,
          lastEventId: `pbt6-act-${i}`,
        });

        const user = await loginMock(baseUrl, 'synth-analyst');
        assert.equal(user.status, 200);

        const logsBefore = (
          await controlPlaneStore.listAuditLogs({ eventAction: 'HEARTBEAT_PURGE' })
        ).length;
        const scenario = Math.floor(rng() * 6);

        if (scenario === 0) {
          const res = await fetch(`${baseUrl}/api/auth/heartbeat?simulateRevoked=1`, {
            headers: { cookie: user.cookie },
          });
          assert.equal(res.status, 403);
          const body = (await res.json()) as HeartbeatResponse;
          assert.equal(body.action, 'PURGE_LOCAL_CACHE');
          assert.equal(res.headers.getSetCookie().length, 0);
          const logsAfter = (
            await controlPlaneStore.listAuditLogs({ eventAction: 'HEARTBEAT_PURGE' })
          ).length;
          assert.equal(logsAfter, logsBefore);

          const followUp = await fetch(`${baseUrl}/api/auth/heartbeat`, {
            headers: { cookie: user.cookie },
          });
          assert.equal(followUp.status, 200);
        } else if (scenario === 1) {
          await fetch(`${baseUrl}/api/admin/security-epoch/bump`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: currentAdminCookie },
            body: JSON.stringify({ reason: `hb-pbt-${i}`, confirm: true }),
          });
          currentAdminCookie = (await loginMock(baseUrl, 'synth-admin')).cookie;

          const res = await fetch(`${baseUrl}/api/auth/heartbeat`, {
            headers: { cookie: user.cookie },
          });
          assert.equal(res.status, 403);
          const body = (await res.json()) as HeartbeatResponse;
          assert.equal(body.action, 'PURGE_LOCAL_CACHE');
          const cookies = res.headers.getSetCookie();
          assert.ok(cookies.some((c) => c.startsWith('bi_sid=') && c.includes('Max-Age=0')));
          assert.equal(
            (await controlPlaneStore.listAuditLogs({ eventAction: 'HEARTBEAT_PURGE' })).length,
            logsBefore + 1,
          );
        } else if (scenario === 2) {
          await fetch(`${baseUrl}/api/auth/logout`, {
            method: 'POST',
            headers: { origin: baseUrl, cookie: user.cookie },
          });
          const res = await fetch(`${baseUrl}/api/auth/heartbeat`, {
            headers: { cookie: user.cookie },
          });
          assert.equal(res.status, 403);
          const body = (await res.json()) as HeartbeatResponse;
          assert.equal(body.status, 'revoked');
          assert.equal(body.action, 'PURGE_LOCAL_CACHE');
          const cookies = res.headers.getSetCookie();
          assert.ok(cookies.some((c) => c.startsWith('bi_sid=') && c.includes('Max-Age=0')));
          assert.equal(
            (await controlPlaneStore.listAuditLogs({ eventAction: 'HEARTBEAT_PURGE' })).length,
            logsBefore + 1,
          );
        } else if (scenario === 3) {
          await fetch(`${baseUrl}/api/admin/kill-switch`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: currentAdminCookie },
            body: JSON.stringify({ action: 'trigger', reason: `hb-ks-${i}`, confirm: true }),
          });
          currentAdminCookie = (await loginMock(baseUrl, 'synth-admin')).cookie;

          const res = await fetch(`${baseUrl}/api/auth/heartbeat`, {
            headers: { cookie: user.cookie },
          });
          assert.equal(res.status, 403);
          const body = (await res.json()) as HeartbeatResponse;
          assert.equal(body.action, 'PURGE_LOCAL_CACHE');
          const cookies = res.headers.getSetCookie();
          assert.ok(cookies.some((c) => c.startsWith('bi_sid=') && c.includes('Max-Age=0')));
          assert.equal(
            (await controlPlaneStore.listAuditLogs({ eventAction: 'HEARTBEAT_PURGE' })).length,
            logsBefore + 1,
          );

          await fetch(`${baseUrl}/api/admin/kill-switch`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: currentAdminCookie },
            body: JSON.stringify({
              action: 'clear',
              reason: `hb-clear-${i}`,
              confirm: true,
              enableMcp: true,
            }),
          });
        } else if (scenario === 4) {
          orgStore.upsertUser({
            userId: user.userId,
            externalProvider: 'mock',
            externalSubjectId: user.userId,
            displayName: 'Alex Chen',
            primaryDeptId: 'dept_analytics',
            deptIds: ['dept_analytics'],
            ancestorDeptIds: [],
            status: 'inactive',
            roles: ['platform_user'],
            permVersion: 2,
            isSynthetic: true,
            lastEventTs: 1_800_000_000_000 + i * 10 + 1,
            lastEventId: `pbt6-inact-${i}`,
          });

          const res = await fetch(`${baseUrl}/api/auth/heartbeat`, {
            headers: { cookie: user.cookie },
          });
          assert.equal(res.status, 403);
          const body = (await res.json()) as HeartbeatResponse;
          assert.equal(body.status, 'revoked');
          assert.equal(body.action, 'PURGE_LOCAL_CACHE');
          assert.ok(res.headers.getSetCookie().some((c) => c.startsWith('bi_sid=') && c.includes('Max-Age=0')));
          assert.equal(
            (await controlPlaneStore.listAuditLogs({ eventAction: 'HEARTBEAT_PURGE' })).length,
            logsBefore + 1,
          );

          const afterManifest = await fetch(`${baseUrl}/api/datasets/manifest`, {
            headers: { authorization: `Bearer ${user.accessToken}` },
          });
          assert.equal(afterManifest.status, 403);
        } else {
          await fetch(`${baseUrl}/api/admin/security-epoch/bump`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: currentAdminCookie },
            body: JSON.stringify({ reason: `hb-jwt-pbt-${i}`, confirm: true }),
          });
          currentAdminCookie = (await loginMock(baseUrl, 'synth-admin')).cookie;

          const res = await fetch(`${baseUrl}/api/auth/heartbeat`, {
            headers: { authorization: `Bearer ${user.accessToken}` },
          });
          assert.equal(res.status, 403);
          const body = (await res.json()) as HeartbeatResponse;
          assert.equal(body.status, 'epoch_mismatch');
          assert.equal(body.action, 'PURGE_LOCAL_CACHE');
          assert.ok(res.headers.getSetCookie().some((c) => c.startsWith('bi_sid=') && c.includes('Max-Age=0')));
          assert.equal(
            (await controlPlaneStore.listAuditLogs({ eventAction: 'HEARTBEAT_PURGE' })).length,
            logsBefore + 1,
          );
        }
      }
    });
  });
});
