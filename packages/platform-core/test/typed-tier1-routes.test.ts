import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  ApiErrorEnvelope,
  ColumnWhitelist,
  DomainCerbosPolicyBundle,
  DomainPermissionsCatalog,
} from '@local-bi/contracts';
import type {
  AssertAssignable,
  AssertTrue,
} from '@local-bi/contracts/schemas';
import { hc, type InferResponseType } from 'hono/client';
import { z } from 'zod';
import { resolveAuthConfigFromEnv } from '../src/auth/config.ts';
import { InMemoryControlPlaneStore } from '../src/control-plane/index.ts';
import { LocalFilesystemObjectStorageAdapter } from '../src/lake/object-storage.ts';
import { InMemoryOrgDirectoryStore } from '../src/org-sync/index.ts';
import {
  createDomainRouter,
  createPlatformServer,
  DomainRouteShadowingError,
  type PlatformApiRoutes,
} from '../src/server/create-platform-server.ts';

const TEST_SECRET = 'w3-t4-tier1-hono-routes-secret-0123456789abcdef';
const ALLOWED_ORIGIN = 'http://127.0.0.1:3000';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const SAMPLE_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'tier1demo',
  defaultMenus: ['overview'],
  policies: [
    {
      id: 'tier1demo.bi_dashboard',
      kind: 'resource',
      resource: 'bi_dashboard',
      version: 'default',
      layer: 'layer1_summary',
      rules: [
        {
          id: 'allow-dashboard-all',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin', 'platform_user'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
      ],
    },
    {
      id: 'tier1demo.ledger_row',
      kind: 'resource',
      resource: 'ledger_row',
      version: 'default',
      layer: 'layer2_row',
      rules: [
        {
          id: 'allow-admin',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
        {
          id: 'allow-user',
          actions: ['view_detail', 'view_agg_cube'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
      ],
    },
  ],
};

const SAMPLE_PERMISSIONS_CATALOG: DomainPermissionsCatalog = {
  pages: [{ id: 'overview', group: 'overview', label: { zh: '概览', en: 'Overview' } }],
  departmentOptions: [],
  dataSources: [
    {
      key: 'orders',
      label: { zh: '订单', en: 'Orders' },
      supportedActions: ['read', 'create', 'update', 'delete'],
    },
    {
      key: 'secrets_ledger',
      label: { zh: '机密台账', en: 'Secrets Ledger' },
      supportedActions: ['read', 'create'],
    },
  ],
};

function createTestExtension(
  registerRoutes?: ApiDomainExtension['registerRoutes'],
): ApiDomainExtension {
  return {
    domainId: 'tier1demo',
    slices: [
      {
        name: 'summary_cube',
        lakeArtifact: 'ads/summary_cube.json',
        wave: 1,
        layer: 'layer1_summary',
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_agg_cube',
        targetKind: 'ledger_row',
        orderBy: ['biz_month'],
      },
    ],
    columnWhitelists: SAMPLE_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'ads/summary_cube.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'biz_month DESC',
    },
    mcpTools: [
      {
        name: 'query_summary',
        description: 'Query summary',
        readOnly: true,
        sliceName: 'summary_cube',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    cerbos: SAMPLE_CERBOS_BUNDLE,
    permissionsCatalog: SAMPLE_PERMISSIONS_CATALOG,
    ...(registerRoutes ? { registerRoutes } : {}),
  };
}

async function seedTwoLakeVersions(
  lakeRoot: string,
  domainId: string,
  controlPlane: InMemoryControlPlaneStore,
): Promise<void> {
  const storage = new LocalFilesystemObjectStorageAdapter(lakeRoot);
  for (const version of ['2026-12-10T000000Z_v1', '2026-12-11T000000Z_v2']) {
    const versionDir = join(lakeRoot, domainId, 'lake', `v=${version}`);
    mkdirSync(join(versionDir, 'ads'), { recursive: true });
    const sliceBytes = Buffer.from(
      JSON.stringify([{ biz_month: '2026-12', metric_value: version.endsWith('v2') ? 200 : 100 }]),
      'utf8',
    );
    const sliceKey = `${domainId}/lake/v=${version}/ads/summary_cube.json`;
    await storage.putObject(sliceKey, sliceBytes, { contentType: 'application/json' });
    const sliceSha = createHash('sha256').update(sliceBytes).digest('hex');

    const manifest = {
      domainId,
      dataVersion: version,
      generatedAt: '2026-12-11T00:00:00.000Z',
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
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    const manifestRelPath = `lake/v=${version}/release-manifest.json`;
    await storage.putObject(`${domainId}/${manifestRelPath}`, manifestBytes, {
      contentType: 'application/json',
    });
    const manifestSha = createHash('sha256').update(manifestBytes).digest('hex');

    await controlPlane.registerLakeReleaseVersion({
      domainId,
      dataVersion: version,
      manifestPath: manifestRelPath,
      manifestSha256: manifestSha,
      artifactCount: 1,
      totalByteSize: sliceBytes.byteLength,
      storageBackend: 'local',
      storageBucket: null,
      storagePrefix: '',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      manifestJson: manifest,
      publishedBy: 'tier1-test',
      publishedAt: '2026-12-11T00:00:00.000Z',
      verifiedAt: '2026-12-11T00:00:00.000Z',
    });
    await controlPlane.promoteReleasePointer({
      domainId,
      targetVersion: version,
      manifestPath: manifestRelPath,
      manifestSha256: manifestSha,
      storageBackend: 'local',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      switchedBy: 'tier1-test',
      reason: `seed-${version}`,
    });
  }
}

function extractCookiePair(setCookies: readonly string[], name: string): string {
  for (const header of setCookies) {
    const first = header.split(';', 1)[0]?.trim() ?? '';
    if (first.startsWith(`${name}=`)) {
      return first;
    }
  }
  throw new Error(`Cookie "${name}" not found`);
}

async function loginMockPersona(
  baseUrl: string,
  personaId: string,
): Promise<{ readonly cookie: string; readonly accessToken: string; readonly userId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: {
      origin: ALLOWED_ORIGIN,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200, `Mock login failed for ${personaId}`);
  const payload = (await res.json()) as {
    readonly ok: true;
    readonly accessToken: string;
    readonly user: { readonly userId: string };
  };
  const setCookies = res.headers.getSetCookie?.() ?? [];
  return {
    cookie: extractCookiePair(setCookies, 'bi_sid'),
    accessToken: payload.accessToken,
    userId: payload.user.userId,
  };
}

async function withPlatformServer(
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly features?: { readonly savedViews?: boolean; readonly orgDirectory?: boolean };
    readonly registerRoutes?: ApiDomainExtension['registerRoutes'];
  },
  fn: (ctx: {
    readonly baseUrl: string;
    readonly controlPlane: InMemoryControlPlaneStore;
    readonly orgStore: InMemoryOrgDirectoryStore;
  }) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'w3-t4-tier1-'));
  const clock = { nowMs: 1_765_840_000_000 };
  const controlPlane = new InMemoryControlPlaneStore({ nowMs: () => clock.nowMs });
  const orgStore = new InMemoryOrgDirectoryStore();
  const domainExtension = createTestExtension(options.registerRoutes);
  await seedTwoLakeVersions(lakeRoot, domainExtension.domainId, controlPlane);

  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_SESSION_SECRET: TEST_SECRET,
    AUTH_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
    AUTH_ALLOW_MOCK_IN_PROD: 'true',
  });

  const server = createPlatformServer({
    domainExtension,
    lakeRoot,
    env: options.env ?? { APP_ENV: 'development' },
    appConfig: options.features ? { features: options.features } : undefined,
    controlPlane: { store: controlPlane },
    orgSync: { store: orgStore, autoReconcile: false },
    auth: { config: authConfig, nowMs: () => clock.nowMs },
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
    throw new Error('Expected TCP port');
  }

  try {
    await fn({ baseUrl: `http://127.0.0.1:${addr.port}`, controlPlane, orgStore });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

describe('#13-W3-T4 Tier-1 Typed Hono Routes, OpenAPI, Feature Gating & Strangler-Fig Parity', () => {
  test('1. All 4 Tier-1 route groups preserve wire contracts, headers, authz, CSRF, and Zod validation', async () => {
    await withPlatformServer({ env: { APP_ENV: 'development' } }, async ({ baseUrl }) => {
      const admin = await loginMockPersona(baseUrl, 'synth-admin');
      const analyst = await loginMockPersona(baseUrl, 'synth-analyst');

      // --- Health & Status ---
      const preflight = await fetch(`${baseUrl}/api/status`, {
        method: 'OPTIONS',
        headers: { origin: 'https://external-monitor.example' },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
      assert.equal(preflight.headers.get('x-content-type-options'), 'nosniff');

      const healthz = await fetch(`${baseUrl}/healthz`, {
        headers: { 'x-request-id': 'req-tier1-healthz' },
      });
      assert.equal(healthz.status, 200);
      assert.equal(healthz.headers.get('access-control-allow-origin'), '*');
      assert.equal(healthz.headers.get('x-request-id'), 'req-tier1-healthz');
      assert.equal(healthz.headers.get('cache-control'), 'no-store');
      const healthzJson = (await healthz.json()) as {
        ok: boolean;
        status: string;
        domainId: string;
      };
      assert.equal(healthzJson.ok, true);
      assert.equal(healthzJson.status, 'ok');
      assert.equal(healthzJson.domainId, 'tier1demo');

      const readyz = await fetch(`${baseUrl}/readyz`);
      assert.equal(readyz.status, 200);
      const readyzJson = (await readyz.json()) as {
        ok: boolean;
        domainId: string;
        activeVersion: string | null;
        releaseExists: boolean;
        storageBackend: string;
        pointerRevision: number | null;
      };
      assert.equal(readyzJson.ok, true);
      assert.equal(readyzJson.domainId, 'tier1demo');
      assert.equal(readyzJson.activeVersion, '2026-12-11T000000Z_v2');
      assert.equal(readyzJson.releaseExists, true);
      assert.equal(readyzJson.storageBackend, 'local');

      // Wildcard cross-origin /api/status downgrades viewerRole to anonymous even with cookie
      const crossOriginStatus = await fetch(`${baseUrl}/api/status`, {
        headers: {
          origin: 'https://third-party-dashboard.example',
          cookie: admin.cookie,
        },
      });
      assert.equal(crossOriginStatus.status, 200);
      assert.equal(crossOriginStatus.headers.get('access-control-allow-origin'), '*');
      const crossOriginStatusJson = (await crossOriginStatus.json()) as {
        ok: boolean;
        diagnostics: { viewerRole: string; canTriggerRollback: boolean };
      };
      assert.equal(crossOriginStatusJson.diagnostics.viewerRole, 'anonymous');
      assert.equal(crossOriginStatusJson.diagnostics.canTriggerRollback, false);

      // Same-origin admin /api/status sees platform_admin
      const adminStatus = await fetch(`${baseUrl}/api/status`, {
        headers: { origin: ALLOWED_ORIGIN, cookie: admin.cookie },
      });
      assert.equal(adminStatus.status, 200);
      const adminStatusJson = (await adminStatus.json()) as {
        diagnostics: { viewerRole: string; canTriggerRollback: boolean };
      };
      assert.equal(adminStatusJson.diagnostics.viewerRole, 'platform_admin');
      assert.equal(adminStatusJson.diagnostics.canTriggerRollback, true);

      // /api/status/audits Zod validation
      const badAudits = await fetch(`${baseUrl}/api/status/audits?limit=999`);
      assert.equal(badAudits.status, 400);
      assert.equal(((await badAudits.json()) as ApiErrorEnvelope).code, 'INVALID_ADMIN_REQUEST');

      const okAudits = await fetch(`${baseUrl}/api/status/audits?limit=5`);
      assert.equal(okAudits.status, 200);

      // --- Saved Views ---
      const unauthViews = await fetch(`${baseUrl}/api/saved-views`);
      assert.equal(unauthViews.status, 401);

      const csrfDeniedView = await fetch(`${baseUrl}/api/saved-views/v_csrf`, {
        method: 'PUT',
        headers: {
          cookie: analyst.cookie,
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ scope: 'overview', name: 'Bad', config: {} }),
      });
      assert.equal(csrfDeniedView.status, 403);
      assert.equal(((await csrfDeniedView.json()) as ApiErrorEnvelope).code, 'INVALID_CSRF_ORIGIN');

      const wrongDomainView = await fetch(`${baseUrl}/api/saved-views?domainId=other-domain`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(wrongDomainView.status, 403);
      assert.equal(((await wrongDomainView.json()) as ApiErrorEnvelope).code, 'FORBIDDEN');

      const createdView = await fetch(`${baseUrl}/api/saved-views/v_tier1`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${analyst.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ scope: 'overview', name: 'My View', config: { tab: 'kpi' } }),
      });
      assert.equal(createdView.status, 200);
      assert.match(createdView.headers.get('vary') ?? '', /Cookie/);
      assert.match(createdView.headers.get('vary') ?? '', /Authorization/);

      const reorderViews = await fetch(`${baseUrl}/api/saved-views/reorder`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${analyst.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ scope: 'overview', orderedIds: ['v_tier1'] }),
      });
      assert.equal(reorderViews.status, 200);

      const deletedView = await fetch(`${baseUrl}/api/saved-views/v_tier1`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(deletedView.status, 200);

      // --- Org Directory ---
      const dirUsers = await fetch(`${baseUrl}/api/directory/users?limit=`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(dirUsers.status, 200);
      assert.equal(dirUsers.headers.get('cache-control'), 'private, no-store');
      const dirEtag = dirUsers.headers.get('etag');
      assert.ok(dirEtag && dirEtag.startsWith('W/"'));

      const dir304 = await fetch(`${baseUrl}/api/directory/users?limit=`, {
        headers: {
          authorization: `Bearer ${analyst.accessToken}`,
          'if-none-match': dirEtag,
        },
      });
      assert.equal(dir304.status, 304);

      const badDirLimit = await fetch(`${baseUrl}/api/directory/users?limit=0`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(badDirLimit.status, 400);
      assert.equal(((await badDirLimit.json()) as ApiErrorEnvelope).code, 'INVALID_ADMIN_REQUEST');

      const nonAdminOrg = await fetch(`${baseUrl}/api/org/directory`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(nonAdminOrg.status, 403);

      const adminOrg = await fetch(`${baseUrl}/api/org/directory`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(adminOrg.status, 200);
      assert.ok((adminOrg.headers.get('etag') ?? '').startsWith('W/"'));

      // Empty-body POST /api/org/sync/reconcile works identically to legacy readJsonBody
      const reconcileOk = await fetch(`${baseUrl}/api/org/sync/reconcile`, {
        method: 'POST',
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(reconcileOk.status, 200);

      const badSyncEvents = await fetch(`${baseUrl}/api/org/sync/events`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${admin.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ rawProviderEvents: false }),
      });
      assert.equal(badSyncEvents.status, 400);
      assert.equal(((await badSyncEvents.json()) as ApiErrorEnvelope).code, 'INVALID_ORG_SYNC_EVENT');

      // --- Control Plane ---
      const nonAdminControl = await fetch(`${baseUrl}/api/control/release-pointer`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(nonAdminControl.status, 403);

      const pointerRes = await fetch(`${baseUrl}/api/control/release-pointer`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(pointerRes.status, 200);

      const badDateSched = await fetch(
        `${baseUrl}/api/control/scheduler-status?reportDate=2026-02-31`,
        { headers: { authorization: `Bearer ${admin.accessToken}` } },
      );
      assert.equal(badDateSched.status, 400);
      assert.equal(((await badDateSched.json()) as ApiErrorEnvelope).code, 'INVALID_ADMIN_REQUEST');

      const dotDotRollback = await fetch(`${baseUrl}/api/control/release-pointer/rollback`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${admin.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ targetVersion: '..', dryRun: true }),
      });
      assert.equal(dotDotRollback.status, 400);
      assert.equal(((await dotDotRollback.json()) as ApiErrorEnvelope).code, 'INVALID_ADMIN_REQUEST');

      const dryRunRollback = await fetch(`${baseUrl}/api/control/release-pointer/rollback`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${admin.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ dryRun: true }),
      });
      assert.equal(dryRunRollback.status, 200);
      const dryRunJson = (await dryRunRollback.json()) as { ok: boolean; dryRun: boolean };
      assert.equal(dryRunJson.ok, true);
      assert.equal(dryRunJson.dryRun, true);

      const drillRes = await fetch(`${baseUrl}/api/control/release-pointer/rollback-drill`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${admin.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ dryRun: true, reason: 'tier1 smoke check' }),
      });
      assert.equal(drillRes.status, 200);
      const drillJson = (await drillRes.json()) as { ok: boolean; drill: { ok: boolean } };
      assert.equal(drillJson.ok, true);
      assert.equal(drillJson.drill.ok, true);
    });
  });

  test('2. GET /api/openapi.json exposes OpenAPI 3.1 Tier-1 paths in dev and fails closed (admin-only) in production', async () => {
    // Development: publicly accessible with all Tier-1 paths
    await withPlatformServer({ env: { APP_ENV: 'development' } }, async ({ baseUrl }) => {
      const res = await fetch(`${baseUrl}/api/openapi.json`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const doc = (await res.json()) as {
        openapi: string;
        paths: Record<string, unknown>;
        components?: { securitySchemes?: Record<string, unknown> };
      };
      assert.equal(doc.openapi, '3.1.0');
      assert.ok(doc.components?.securitySchemes?.bearerAuth);
      assert.ok(doc.components?.securitySchemes?.cookieAuth);

      const expectedPaths = [
        '/healthz',
        '/readyz',
        '/api/health',
        '/api/status',
        '/api/status/audits',
        '/api/saved-views',
        '/api/saved-views/reorder',
        '/api/saved-views/{id}',
        '/api/directory/users',
        '/api/org/directory',
        '/api/org/sync/reconcile',
        '/api/org/sync/events',
        '/api/control/release-pointer',
        '/api/control/batch-audits',
        '/api/control/scheduler-status',
        '/api/control/release-pointer/rollback',
        '/api/control/release-pointer/rollback-drill',
      ];
      for (const expectedPath of expectedPaths) {
        assert.ok(
          expectedPath in doc.paths,
          `Expected OpenAPI 3.1 path "${expectedPath}" to be registered`,
        );
      }

      // Verify hc<PlatformApiRoutes> compile-time & runtime RPC type inference
      const rpcClient = hc<PlatformApiRoutes>(baseUrl);
      type HealthzRes = InferResponseType<typeof rpcClient.healthz.$get, 200>;
      type ReadyzRes = InferResponseType<typeof rpcClient.readyz.$get, 200>;
      const _assertHealthz: AssertTrue<
        AssertAssignable<HealthzRes, { ok: true; status: 'ok'; domainId: string }>
      > = true;
      const _assertReadyz: AssertTrue<
        AssertAssignable<ReadyzRes, { ok: true; domainId: string; releaseExists: boolean }>
      > = true;
      assert.equal(_assertHealthz && _assertReadyz, true);

      const rpcHealth = await rpcClient.healthz.$get();
      assert.equal(rpcHealth.status, 200);
      const rpcHealthJson = await rpcHealth.json();
      assert.equal(rpcHealthJson.ok, true);
      assert.equal(rpcHealthJson.domainId, 'tier1demo');
    });

    // Production: fail-closed (401 anonymous, 403 non-admin, 200 admin)
    await withPlatformServer(
      { env: { APP_ENV: 'production' } },
      async ({ baseUrl, controlPlane }) => {
        const unauth = await fetch(`${baseUrl}/api/openapi.json`);
        assert.equal(unauth.status, 401);

        const analyst = await loginMockPersona(baseUrl, 'synth-analyst');
        const nonAdmin = await fetch(`${baseUrl}/api/openapi.json`, {
          headers: { authorization: `Bearer ${analyst.accessToken}` },
        });
        assert.equal(nonAdmin.status, 403);
        const audits = await controlPlane.listAuditLogs({ limit: 20 });
        assert.equal(
          audits.some(
            (entry) =>
              entry.eventAction === 'ADMIN_ACCESS_DENIED' &&
              entry.resourceKind === 'openapi_spec',
          ),
          true,
        );

        const admin = await loginMockPersona(baseUrl, 'synth-admin');
        const adminRes = await fetch(`${baseUrl}/api/openapi.json`, {
          headers: { authorization: `Bearer ${admin.accessToken}` },
        });
        assert.equal(adminRes.status, 200);
        assert.match(adminRes.headers.get('vary') ?? '', /Cookie/);
        assert.match(adminRes.headers.get('vary') ?? '', /Authorization/);
        const doc = (await adminRes.json()) as { openapi: string };
        assert.equal(doc.openapi, '3.1.0');
      },
    );
  });

  test('3. Feature-flag gating disables savedViews & orgDirectory routes and hides them from OpenAPI', async () => {
    await withPlatformServer(
      {
        env: { APP_ENV: 'development' },
        features: { savedViews: false, orgDirectory: false },
      },
      async ({ baseUrl }) => {
        const admin = await loginMockPersona(baseUrl, 'synth-admin');

        for (const disabledPath of [
          '/api/saved-views',
          '/api/directory/users',
          '/api/org/directory',
        ]) {
          const res = await fetch(`${baseUrl}${disabledPath}`, {
            headers: { authorization: `Bearer ${admin.accessToken}` },
          });
          assert.equal(res.status, 404, `Expected 404 for disabled route ${disabledPath}`);
        }

        const openapiRes = await fetch(`${baseUrl}/api/openapi.json`);
        assert.equal(openapiRes.status, 200);
        const doc = (await openapiRes.json()) as { paths: Record<string, unknown> };
        assert.equal('/api/saved-views' in doc.paths, false);
        assert.equal('/api/directory/users' in doc.paths, false);
        assert.equal('/api/org/directory' in doc.paths, false);
        // Health & control-plane routes remain active
        assert.equal('/healthz' in doc.paths, true);
        assert.equal('/api/control/release-pointer' in doc.paths, true);
      },
    );
  });

  test('4. DomainRouter.typedRoute validates Zod input/output, enforces authz & CSRF, rejects shadowing, and coexists with legacy routes', async () => {
    // Registration-time shadowing & invalid config checks
    const isolatedRouter = createDomainRouter('tier1demo');
    assert.throws(
      () =>
        isolatedRouter.typedRoute({
          method: 'GET',
          path: '/api/saved-views',
          handler: () => ({ ok: true }),
        }),
      DomainRouteShadowingError,
    );
    assert.throws(
      () =>
        isolatedRouter.typedRoute({
          method: 'POST',
          path: '/api/domain/bad-authz',
          authz: { kind: 'dataSource', dataSourceKey: '', action: 'read' },
          handler: () => ({ ok: true }),
        }),
      DomainRouteShadowingError,
    );

    await withPlatformServer(
      {
        env: { APP_ENV: 'development' },
        registerRoutes: (router) => {
          // Legacy imperative route remains 100% unchanged
          router.get('/legacy/ping', (_req, _res, ctx) => {
            ctx.sendJson(200, { ok: true, legacy: true, domainId: ctx.domainId });
          });

          // Typed route with params + query + body + output + authenticated authz
          router.typedRoute({
            method: 'POST',
            path: '/orders/:orderId/notes',
            statusCode: 201,
            authz: { kind: 'authenticated' },
            input: {
              params: z.object({ orderId: z.string().regex(/^ord_\d+$/) }),
              query: z.object({ notify: z.enum(['yes', 'no']).optional() }),
              body: z.object({
                title: z.string().trim().min(1).max(80),
                priority: z.enum(['low', 'high']),
              }),
            },
            output: z.object({
              ok: z.literal(true),
              orderId: z.string(),
              title: z.string(),
              priority: z.enum(['low', 'high']),
              notify: z.boolean(),
              author: z.string(),
            }),
            handler: ({ params, query, body }, ctx) => ({
              ok: true as const,
              orderId: params.orderId,
              title: body.title,
              priority: body.priority,
              notify: query.notify === 'yes',
              author: ctx.user.userId,
            }),
          });

          // Typed admin-only route
          router.typedRoute({
            method: 'GET',
            path: '/admin/summary',
            authz: { kind: 'admin' },
            output: z.object({ ok: z.literal(true), isAdmin: z.literal(true) }),
            handler: (_input, ctx) => ({ ok: true as const, isAdmin: ctx.isAdmin as true }),
          });

          // Typed dataSource-gated route
          router.typedRoute({
            method: 'POST',
            path: '/secrets/entries',
            authz: { kind: 'dataSource', dataSourceKey: 'secrets_ledger', action: 'create' },
            input: { body: z.object({ label: z.string().min(1) }) },
            output: z.object({ ok: z.literal(true), label: z.string() }),
            handler: ({ body }) => ({ ok: true as const, label: body.label }),
          });

          // Typed route whose handler returns an output violating the output schema
          router.typedRoute({
            method: 'GET',
            path: '/broken-output',
            authz: { kind: 'authenticated' },
            output: z.object({ ok: z.literal(true), count: z.number().int() }),
            handler: () => ({ ok: true, count: 'not-a-number' }) as unknown as {
              ok: true;
              count: number;
            },
          });
        },
      },
      async ({ baseUrl }) => {
        const admin = await loginMockPersona(baseUrl, 'synth-admin');
        const analyst = await loginMockPersona(baseUrl, 'synth-analyst');

        // Legacy route works identically
        const legacyRes = await fetch(`${baseUrl}/api/domain/legacy/ping`, {
          headers: { authorization: `Bearer ${analyst.accessToken}` },
        });
        assert.equal(legacyRes.status, 200);
        assert.deepEqual(await legacyRes.json(), {
          ok: true,
          legacy: true,
          domainId: 'tier1demo',
        });

        // Unauthenticated typed route -> 401
        const unauthRes = await fetch(`${baseUrl}/api/domain/orders/ord_42/notes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Note', priority: 'high' }),
        });
        assert.equal(unauthRes.status, 401);

        // Cookie auth without origin -> 403 INVALID_CSRF_ORIGIN
        const csrfRes = await fetch(`${baseUrl}/api/domain/orders/ord_42/notes`, {
          method: 'POST',
          headers: {
            cookie: analyst.cookie,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ title: 'Note', priority: 'high' }),
        });
        assert.equal(csrfRes.status, 403);
        assert.equal(((await csrfRes.json()) as ApiErrorEnvelope).code, 'INVALID_CSRF_ORIGIN');

        // Invalid params -> 400 SCHEMA_CONTRACT_ERROR
        const badParamRes = await fetch(`${baseUrl}/api/domain/orders/bad_id/notes`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${analyst.accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ title: 'Note', priority: 'high' }),
        });
        assert.equal(badParamRes.status, 400);
        assert.equal(((await badParamRes.json()) as ApiErrorEnvelope).code, 'SCHEMA_CONTRACT_ERROR');

        // Invalid body enum -> 400 SCHEMA_CONTRACT_ERROR without echoing secret enum value
        const badBodyRes = await fetch(`${baseUrl}/api/domain/orders/ord_42/notes`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${analyst.accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ title: 'Note', priority: 'SECRET_BAD_ENUM_12345' }),
        });
        assert.equal(badBodyRes.status, 400);
        const badBodyJson = (await badBodyRes.json()) as ApiErrorEnvelope;
        assert.equal(badBodyJson.code, 'SCHEMA_CONTRACT_ERROR');
        assert.equal(badBodyJson.message.includes('SECRET_BAD_ENUM_12345'), false);

        // Valid typed route request -> 201 + Vary/Cache-Control + validated payload
        const okRes = await fetch(`${baseUrl}/api/domain/orders/ord_42/notes?notify=yes`, {
          method: 'POST',
          headers: {
            cookie: analyst.cookie,
            origin: ALLOWED_ORIGIN,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ title: '  Follow up  ', priority: 'high' }),
        });
        assert.equal(okRes.status, 201);
        assert.equal(okRes.headers.get('cache-control'), 'no-store');
        assert.match(okRes.headers.get('vary') ?? '', /Cookie/);
        assert.match(okRes.headers.get('vary') ?? '', /Authorization/);
        assert.deepEqual(await okRes.json(), {
          ok: true,
          orderId: 'ord_42',
          title: 'Follow up',
          priority: 'high',
          notify: true,
          author: analyst.userId,
        });

        // Admin authz enforcement
        const nonAdminSummary = await fetch(`${baseUrl}/api/domain/admin/summary`, {
          headers: { authorization: `Bearer ${analyst.accessToken}` },
        });
        assert.equal(nonAdminSummary.status, 403);

        const adminSummary = await fetch(`${baseUrl}/api/domain/admin/summary`, {
          headers: { authorization: `Bearer ${admin.accessToken}` },
        });
        assert.equal(adminSummary.status, 200);
        assert.deepEqual(await adminSummary.json(), { ok: true, isAdmin: true });

        // DataSource authz enforcement (analyst denied by default zero-trust, admin allowed)
        const dsDenied = await fetch(`${baseUrl}/api/domain/secrets/entries`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${analyst.accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ label: 'Entry 1' }),
        });
        assert.equal(dsDenied.status, 403);

        const dsAllowed = await fetch(`${baseUrl}/api/domain/secrets/entries`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${admin.accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ label: 'Entry 1' }),
        });
        assert.equal(dsAllowed.status, 200);
        assert.deepEqual(await dsAllowed.json(), { ok: true, label: 'Entry 1' });

        // Broken output fails closed with 500 SCHEMA_CONTRACT_ERROR
        const brokenOutput = await fetch(`${baseUrl}/api/domain/broken-output`, {
          headers: { authorization: `Bearer ${analyst.accessToken}` },
        });
        assert.equal(brokenOutput.status, 500);
        assert.equal(
          ((await brokenOutput.json()) as ApiErrorEnvelope).code,
          'SCHEMA_CONTRACT_ERROR',
        );
      },
    );
  });

  test('5. Strangler-Fig fallthrough preserves /slices/*, /mcp, /agent-guide/*, and unmigrated POST body streams untouched', async () => {
    await withPlatformServer({ env: { APP_ENV: 'development' } }, async ({ baseUrl }) => {
      // Unmigrated POST /api/auth/mock/login reads body stream intact
      const admin = await loginMockPersona(baseUrl, 'synth-admin');

      // /slices/* served by legacy binary/JSON fast path (no Hono bridge interception)
      const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(manifestRes.status, 200);
      const manifestJson = (await manifestRes.json()) as {
        slices: Array<{ name: string; url: string }>;
      };
      const summarySliceUrl = manifestJson.slices.find((s) => s.name === 'summary_cube')?.url;
      assert.ok(summarySliceUrl && summarySliceUrl.startsWith('/slices/'));

      const sliceRes = await fetch(`${baseUrl}${summarySliceUrl}`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      assert.equal(sliceRes.status, 200);
      assert.equal(sliceRes.headers.get('x-request-id'), null);
      const sliceRows = (await sliceRes.json()) as Array<{ biz_month: string; metric_value: number }>;
      assert.equal(sliceRows.length, 1);
      assert.equal(sliceRows[0]?.metric_value, 200);

      // /agent-guide/* falls through untouched to legacy markdown handler
      const guideRes = await fetch(`${baseUrl}/agent-guide/mcp.md`);
      assert.equal(guideRes.status, 200);
      assert.equal(guideRes.headers.get('x-request-id'), null);
      assert.match(guideRes.headers.get('content-type') ?? '', /text\/markdown/);

      // /mcp Streamable HTTP POST bypasses bridge without draining request body
      const mcpRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(mcpRes.status, 401);
      assert.equal(mcpRes.headers.get('x-request-id'), null);

      // /api/auth/feishu/events raw-body webhook bypasses bridge without draining request body
      const feishuWebhookRes = await fetch(`${baseUrl}/api/auth/feishu/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'url_verification', challenge: 'probe' }),
      });
      assert.equal(feishuWebhookRes.headers.get('x-request-id'), null);

      // Unmigrated POST /api/admin/permissions/roles reads full JSON body intact
      const createRoleRes = await fetch(`${baseUrl}/api/admin/permissions/roles`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${admin.accessToken}`,
          origin: ALLOWED_ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'Strangler Fallthrough Role' }),
      });
      assert.equal(createRoleRes.status, 201);
      const roleJson = (await createRoleRes.json()) as { ok: boolean; role: { name: string } };
      assert.equal(roleJson.ok, true);
      assert.equal(roleJson.role.name, 'Strangler Fallthrough Role');
    });
  });

  test('6. CR Round 1 security regressions: OpenAPI env isolation, encoded dot-segment traversal, saved-views kill-switch/offboarding/redaction, and body policy', async () => {
    // P1 #1: Ambient process.env.APP_ENV='development' must NOT bypass production OpenAPI gating
    const prevAppEnv = process.env.APP_ENV;
    process.env.APP_ENV = 'development';
    try {
      await withPlatformServer({ env: { NODE_ENV: 'production' } }, async ({ baseUrl }) => {
        const res = await fetch(`${baseUrl}/api/openapi.json`);
        assert.equal(res.status, 401);
      });
    } finally {
      if (prevAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = prevAppEnv;
      }
    }

    // P1 #2: Encoded dot-segments and backslashes must NOT normalize onto /healthz in node-bridge
    await withPlatformServer({ env: { APP_ENV: 'development' } }, async ({ baseUrl, controlPlane, orgStore }) => {
      const http = await import('node:http');
      const rawGet = (rawPath: string) =>
        new Promise<{ statusCode: number; xRequestId: string | undefined }>((resolve, reject) => {
          const parsed = new URL(baseUrl);
          const req = http.request(
            {
              hostname: parsed.hostname,
              port: parsed.port,
              method: 'GET',
              path: rawPath,
            },
            (res) => {
              res.resume();
              res.on('end', () =>
                resolve({
                  statusCode: res.statusCode ?? 0,
                  xRequestId:
                    typeof res.headers['x-request-id'] === 'string'
                      ? res.headers['x-request-id']
                      : undefined,
                }),
              );
            },
          );
          req.on('error', reject);
          req.end();
        });

      for (const traversalPath of [
        '/agent-guide/../healthz',
        '/agent-guide/%2e%2e/healthz',
        '/agent-guide/.%2e/healthz',
        '/agent-guide/%2e./healthz',
        '/agent-guide%5c..%5chealthz',
      ]) {
        const res = await rawGet(traversalPath);
        assert.equal(res.statusCode, 404, `Expected 404 for traversal "${traversalPath}", got ${res.statusCode}`);
        assert.equal(res.xRequestId, undefined, `Bridge must not intercept "${traversalPath}"`);
      }

      // P2 #5: Empty body rejected when allowEmpty=false, and non-JSON Content-Type rejected
      const admin = await loginMockPersona(baseUrl, 'synth-admin');
      const emptyPut = await fetch(`${baseUrl}/api/saved-views/v_empty`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${admin.accessToken}`,
          'content-type': 'application/json',
        },
        body: '',
      });
      assert.equal(emptyPut.status, 400);
      assert.equal(((await emptyPut.json()) as ApiErrorEnvelope).code, 'INVALID_SAVED_VIEW_REQUEST');

      const badCtPut = await fetch(`${baseUrl}/api/saved-views/v_bad_ct`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${admin.accessToken}`,
          'content-type': 'text/plain',
        },
        body: '{"scope":"overview","name":"X","config":{}}',
      });
      assert.equal(badCtPut.status, 400);
      assert.equal(((await badCtPut.json()) as ApiErrorEnvelope).code, 'INVALID_SAVED_VIEW_REQUEST');

      // P1 #4: Unexpected store error must return 503 CONTROL_PLANE_UNAVAILABLE without leaking internal message
      const origUpsert = controlPlane.upsertSavedView.bind(controlPlane);
      controlPlane.upsertSavedView = async () => {
        throw new Error('pg_internal_secret_constraint_xyz_98765');
      };
      try {
        const failedUpsert = await fetch(`${baseUrl}/api/saved-views/v_err`, {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${admin.accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ scope: 'overview', name: 'Err', config: {} }),
        });
        assert.equal(failedUpsert.status, 503);
        const errBody = (await failedUpsert.json()) as ApiErrorEnvelope;
        assert.equal(errBody.code, 'CONTROL_PLANE_UNAVAILABLE');
        assert.equal(errBody.message.includes('pg_internal_secret_constraint_xyz_98765'), false);
      } finally {
        controlPlane.upsertSavedView = origUpsert;
      }

      // P1 #3: Deactivated org user & emergency kill-switch fail closed on /api/saved-views
      const analyst = await loginMockPersona(baseUrl, 'synth-analyst');
      orgStore.upsertUser({
        userId: analyst.userId,
        displayName: 'Inactive Analyst',
        primaryDeptId: 'dept_root',
        status: 'inactive',
        externalProvider: 'mock',
        externalSubjectId: analyst.userId,
        ancestorDeptIds: ['dept_root'],
        deptIds: ['dept_root'],
        roles: ['platform_user'],
        permVersion: 1,
        isSynthetic: true,
        lastEventTs: Date.now(),
        lastEventId: 'evt_inactive_saved_views',
      });
      const inactiveViewsRes = await fetch(`${baseUrl}/api/saved-views`, {
        headers: { cookie: analyst.cookie },
      });
      assert.equal(inactiveViewsRes.status, 403);
      const inactiveViewsBody = (await inactiveViewsRes.json()) as ApiErrorEnvelope;
      assert.equal(inactiveViewsBody.code, 'SESSION_REVOKED');
      assert.equal(inactiveViewsBody.action, 'PURGE_LOCAL_CACHE');

      // Trigger kill-switch and verify even a fresh admin session is blocked on /api/saved-views
      const ksRes = await fetch(`${baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: {
          cookie: admin.cookie,
          origin: ALLOWED_ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'trigger', confirm: true, reason: 'cr-r1-test' }),
      });
      assert.equal(ksRes.status, 200);
      const freshAdmin = await loginMockPersona(baseUrl, 'synth-admin');
      const ksViewsRes = await fetch(`${baseUrl}/api/saved-views`, {
        headers: { authorization: `Bearer ${freshAdmin.accessToken}` },
      });
      assert.equal(ksViewsRes.status, 403);
      const ksViewsBody = (await ksViewsRes.json()) as ApiErrorEnvelope;
      assert.equal(ksViewsBody.code, 'KILL_SWITCH_ACTIVE');
      assert.equal(ksViewsBody.action, 'PURGE_LOCAL_CACHE');
    });
  });
});
