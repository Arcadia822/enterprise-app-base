import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  ApiErrorEnvelope,
  AuthProvidersResponse,
  ColumnWhitelist,
  DomainCerbosPolicyBundle,
} from '@local-bi/contracts';
import { createDuckDbNodeSlicePruner } from '../../analytics-core/src/server-slice-pruner.ts';
import {
  buildCerbosPrincipal,
  computeUserPermHash,
  createMockIdentityProvider,
  createPlatformRequestHandler,
  GUEST_USER_ID,
  InMemoryOrgDirectoryStore,
  isGuestSession,
  OrgSyncService,
  resolveAuthConfigFromEnv,
  signSessionCookieValue,
  type PlatformSession,
} from '../src/index.ts';

const TEST_SECRET = 'cbi26-stateless-guest-auth-secret-at-least-32-bytes!';
const ORIGIN = 'http://127.0.0.1:3000';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function getSetCookies(headers: Headers): string[] {
  if (typeof (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function') {
    return (headers as unknown as { getSetCookie(): string[] }).getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

const GUEST_WHITELISTS: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    project_id: { col: 'project_code', duckdbType: 'VARCHAR' },
    user_id: { col: 'user_id', duckdbType: 'VARCHAR' },
    is_restricted: { col: 'is_restricted', duckdbType: 'BOOLEAN' },
    amount: { col: 'amount', duckdbType: 'DOUBLE' },
    biz_date: { col: 'biz_date', duckdbType: 'DATE' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
  monthly_cube: {
    attribution_dept: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
  },
};

const GUEST_POLICIES: DomainCerbosPolicyBundle = {
  domainId: 'demo-guest-bi',
  defaultMenus: [],
  policies: [
    {
      id: 'demo.guest.ledger_row',
      kind: 'resource',
      resource: 'ledger_row',
      version: 'default',
      layer: 'layer2_row',
      rules: [
        {
          id: 'deny-inactive',
          actions: ['*'],
          effect: 'EFFECT_DENY',
          roles: ['platform_admin', 'platform_user'],
          condition: {
            kind: 'not',
            of: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
          },
        },
      ],
    },
  ],
};

const DEMO_GUEST_EXTENSION: ApiDomainExtension = {
  domainId: 'demo-guest-bi',
  slices: [
    {
      name: 'monthly_cube',
      lakeArtifact: 'ads/monthly_cube.parquet',
      wave: 1,
      layer: 'layer1_summary',
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_agg_cube',
      targetKind: 'monthly_cube',
      orderBy: ['biz_month'],
    },
  ],
  columnWhitelists: GUEST_WHITELISTS,
  drilldownConfig: {
    lakeGlob: 'dwd/active_rows.parquet',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'biz_date DESC',
  },
  mcpTools: [],
  cerbos: GUEST_POLICIES,
};

async function createDuckDbHelper() {
  const require = createRequire(import.meta.url);
  const analyticsCorePkgDir = dirname(require.resolve('../../analytics-core/package.json'));
  const blockingEntry = require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs', {
    paths: [analyticsCorePkgDir],
  });
  const distDir = dirname(blockingEntry);
  const duckdbNode = (await import(blockingEntry)) as {
    VoidLogger: new () => unknown;
    NODE_RUNTIME: unknown;
    createDuckDB: (
      bundles: unknown,
      logger: unknown,
      runtime: unknown,
    ) => Promise<{
      instantiate(): Promise<void>;
      open(cfg: unknown): void;
      connect(): {
        query(sql: string): { toArray(): unknown[] };
        close(): void;
      };
      copyFileToBuffer(name: string): Uint8Array;
      dropFile(name: string): void;
    }>;
  };
  const db = await duckdbNode.createDuckDB(
    {
      mvp: {
        mainModule: join(distDir, 'duckdb-mvp.wasm'),
        mainWorker: join(distDir, 'duckdb-node-mvp.worker.cjs'),
      },
      eh: {
        mainModule: join(distDir, 'duckdb-eh.wasm'),
        mainWorker: join(distDir, 'duckdb-node-eh.worker.cjs'),
      },
    },
    new duckdbNode.VoidLogger(),
    duckdbNode.NODE_RUNTIME,
  );
  await db.instantiate();
  db.open({ query: { castBigIntToDouble: true } });
  return db;
}

async function seedParquetLakehouse(lakeRoot: string): Promise<void> {
  const db = await createDuckDbHelper();
  const scratchDir = mkdtempSync(join(tmpdir(), 'cbi26-guest-parquet-'));
  const parquetPath = join(scratchDir, 'seed_cube.parquet');
  const conn = db.connect();
  let cubeParquetBytes: Uint8Array;
  try {
    conn.query(
      "CREATE TEMP TABLE seed_cube AS SELECT * FROM (VALUES ('2026-12', 'dept_alpha', 1200::DOUBLE)) AS t(biz_month, attribution_dept, total_amount)",
    );
    conn.query(`COPY seed_cube TO '${parquetPath.replace(/'/g, "''")}' (FORMAT PARQUET)`);
    cubeParquetBytes = new Uint8Array(readFileSync(parquetPath));
  } finally {
    try {
      conn.close();
    } catch {
      // ignore
    }
    try {
      db.dropFile(parquetPath);
    } catch {}
    rmSync(scratchDir, { recursive: true, force: true });
  }

  const domainDir = join(lakeRoot, DEMO_GUEST_EXTENSION.domainId);
  const vDir = join(domainDir, 'lake', 'v=v1-cbi26');
  mkdirSync(join(vDir, 'ads'), { recursive: true });
  writeFileSync(join(vDir, 'ads', 'monthly_cube.parquet'), cubeParquetBytes);
  writeFileSync(
    join(vDir, 'release-manifest.json'),
    JSON.stringify({
      domainId: DEMO_GUEST_EXTENSION.domainId,
      dataVersion: 'v1-cbi26',
      generatedAt: '2026-12-12T00:00:00Z',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      artifacts: [
        {
          name: 'monthly_cube',
          path: 'ads/monthly_cube.parquet',
          format: 'parquet',
          rowCount: 1,
          byteSize: cubeParquetBytes.byteLength,
          sha256: sha256Hex(cubeParquetBytes),
        },
      ],
    }),
  );
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId: DEMO_GUEST_EXTENSION.domainId,
      activeVersion: 'v1-cbi26',
      previousVersion: null,
      switchedAt: '2026-12-12T00:00:00Z',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      manifestPath: 'lake/v=v1-cbi26/release-manifest.json',
    }),
  );
}

async function startPlatformHttpServer(options: {
  readonly lakeRoot: string;
  readonly env: Record<string, string | undefined>;
}) {
  const authConfig = resolveAuthConfigFromEnv(options.env);
  const pruner = createDuckDbNodeSlicePruner();
  const handler = createPlatformRequestHandler({
    domainExtension: DEMO_GUEST_EXTENSION,
    lakeRoot: options.lakeRoot,
    slicePruner: pruner,
    auth: { config: authConfig },
    cerbos: { config: authConfig.cerbos },
    controlPlane: { statePath: null },
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    authConfig,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('CBI-26/CBI-93 Guest Auth Removal & Production Posture', () => {
  test('Guest session helpers and principal builder remain bounded while HTTP auth permanently disables guest access', () => {
    const expSec = 1_800_000_000;
    const sid = `guest_${expSec}_1_0123456789abcdef0123456789abcdef`;
    const guestUser = {
      userId: GUEST_USER_ID,
      displayName: 'Guest',
      departmentId: 'dept_guest',
      departmentName: 'Guest',
      ancestorDeptIds: [] as readonly string[],
      roles: ['platform_user'] as const,
      activeSecurityEpoch: 2,
      permVersion: 1,
      isSynthetic: true,
      isGuest: true,
    };
    const session: PlatformSession = {
      sessionId: sid,
      providerId: 'feishu',
      clientType: 'WEB',
      deviceCodeId: null,
      user: guestUser,
      status: 'active',
      securityEpoch: 2,
      permVersion: 1,
      permHash: computeUserPermHash(guestUser, 1),
      createdAtMs: Date.now(),
      expiresAtMs: expSec * 1000,
    };
    assert.equal(isGuestSession(session), true);
    assert.equal(session.user.userId, GUEST_USER_ID);
    assert.deepEqual(session.user.roles, ['platform_user']);

    const orgStore = new InMemoryOrgDirectoryStore();
    const orgSync = new OrgSyncService({
      provider: createMockIdentityProvider(),
      store: orgStore,
    });
    const resolved = orgSync.resolveEffectiveIdentity({
      ...session.user,
      roles: ['platform_admin'],
    });
    assert.deepEqual(resolved.identity.roles, ['platform_user']);

    const built = buildCerbosPrincipal({
      session: {
        ...session,
        user: { ...session.user, roles: ['platform_admin'] },
      },
      orgStore,
    });
    assert.deepEqual(built.principal.roles, ['platform_user']);
  });

  test('Guest login is permanently disabled even with AUTH_ALLOW_GUEST=true and production fails closed on mock login', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi26-disabled-'));
    await seedParquetLakehouse(lakeRoot);

    const prodServer = await startPlatformHttpServer({
      lakeRoot,
      env: {
        NODE_ENV: 'production',
        AUTH_PROVIDER: 'mock',
        AUTH_ALLOW_GUEST: 'true',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
      },
    });
    assert.equal(prodServer.authConfig.allowMockLogin, false);
    assert.equal(prodServer.authConfig.allowGuest, false);

    try {
      const providers = (await fetch(`${prodServer.baseUrl}/api/auth/providers`).then((r) =>
        r.json(),
      )) as AuthProvidersResponse;
      assert.equal(providers.ok, true);
      assert.equal(providers.supportsMockLogin, false);
      assert.equal(providers.guestEnabled, false);
      assert.equal(providers.mockPersonas, undefined);

      const mockPostRes = await fetch(`${prodServer.baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ personaId: 'synth-admin' }),
      });
      assert.equal(mockPostRes.status, 403);
      assert.equal(((await mockPostRes.json()) as ApiErrorEnvelope).code, 'MOCK_LOGIN_DISABLED');

      for (const path of ['/api/auth/guest', '/api/auth/guest/login']) {
        const postRes = await fetch(`${prodServer.baseUrl}${path}`, {
          method: 'POST',
          headers: { origin: ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(postRes.status, 403);
        assert.equal(((await postRes.json()) as ApiErrorEnvelope).code, 'FORBIDDEN');
        assert.equal(getSetCookies(postRes.headers).length, 0);

        const getRes = await fetch(`${prodServer.baseUrl}${path}?returnTo=/overview`, {
          redirect: 'manual',
        });
        assert.equal(getRes.status, 403);
        assert.equal(((await getRes.json()) as ApiErrorEnvelope).code, 'FORBIDDEN');
        assert.equal(getSetCookies(getRes.headers).length, 0);
      }

      const forgedGuestSid = `guest_${Math.floor(Date.now() / 1000) + 3600}_1_fedcba9876543210fedcba9876543210`;
      const forgedCookie = `bi_sid=${signSessionCookieValue(forgedGuestSid, TEST_SECRET)}`;
      const sessionRes = await fetch(`${prodServer.baseUrl}/api/auth/session`, {
        headers: { cookie: forgedCookie },
      });
      assert.equal(sessionRes.status, 401);
      assert.equal(((await sessionRes.json()) as ApiErrorEnvelope).code, 'AUTH_REQUIRED');
    } finally {
      await prodServer.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
