import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  AdminAuditLogsResponse,
  AdminPoliciesResponse,
  AdminPolicyUpsertResponse,
  ApiDomainExtension,
  AuthPermissionsResponse,
  ColumnWhitelist,
  DatasetManifestResponse,
  DomainCerbosPolicyBundle,
  DrilldownResponse,
  HeartbeatResponse,
  KillSwitchResponse,
} from '@local-bi/contracts';
import {
  createPlatformServer,
  InMemoryControlPlaneStore,
  resolveAuthConfigFromEnv,
  type PlatformServerOptions,
} from '../src/index.ts';

const TEST_SECRET = 'cbi3-test-signing-secret-with-at-least-32-bytes-001';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    project_id: { col: 'project_id', duckdbType: 'VARCHAR' },
    is_restricted: { col: 'is_restricted', duckdbType: 'BOOLEAN' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
  monthly_cube: {
    attribution_dept: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
  },
  project_board_row: {
    owner_dept: { col: 'dept_name', duckdbType: 'VARCHAR' },
    project_id: { col: 'project_id', duckdbType: 'VARCHAR' },
  },
};

const SAMPLE_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'sample-bi',
  defaultMenus: ['overview', 'reports', 'projects'],
  policies: [
    {
      id: 'sample.ledger_row',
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
        {
          id: 'allow-admin-synthetic-match',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin'],
          condition: {
            kind: 'all',
            of: [
              { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
              {
                kind: 'resource_attr_eq_principal_attr',
                resourceAttr: 'is_synthetic',
                principalAttr: 'is_synthetic',
              },
            ],
          },
        },
        {
          id: 'deny-restricted-unless-granted',
          actions: ['view_detail', 'drilldown_from_board'],
          effect: 'EFFECT_DENY',
          roles: ['platform_user'],
          condition: {
            kind: 'all',
            of: [
              {
                kind: 'not',
                of: { kind: 'principal_custom_eq', key: 'allow_restricted', value: true },
              },
              { kind: 'resource_attr_eq', attr: 'is_restricted', value: true },
            ],
          },
        },
        {
          id: 'allow-user-dept-scope',
          actions: ['view_detail', 'drilldown_from_board'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: {
            kind: 'all',
            of: [
              { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
              {
                kind: 'resource_attr_eq_principal_attr',
                resourceAttr: 'is_synthetic',
                principalAttr: 'is_synthetic',
              },
              {
                kind: 'resource_attr_in_principal_list',
                resourceAttr: 'owner_dept_id',
                principalAttr: 'allowed_dept_ids',
              },
            ],
          },
        },
      ],
    },
    {
      id: 'sample.project_board_row',
      kind: 'resource',
      resource: 'project_board_row',
      version: 'default',
      layer: 'layer2_row',
      rules: [
        {
          id: 'allow-admin',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin'],
        },
        {
          id: 'allow-user-project-dept',
          actions: ['view_detail', 'drilldown_from_board'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: {
            kind: 'resource_attr_in_principal_list',
            resourceAttr: 'owner_dept',
            principalAttr: 'allowed_dept_ids',
          },
        },
      ],
    },
  ],
};

const SAMPLE_EXTENSION: ApiDomainExtension = {
  domainId: 'sample-bi',
  slices: [
    {
      name: 'monthly_cube',
      lakeArtifact: 'ads/monthly_cube.json',
      wave: 1,
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_agg_cube',
      targetKind: 'monthly_cube',
      orderBy: ['biz_month'],
    },
    {
      name: 'project_board',
      lakeArtifact: 'ads/project_board.json',
      wave: 1,
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_project_board',
      targetKind: 'project_board_row',
      orderBy: ['project_id'],
    },
    {
      name: 'latest_day_detail',
      lakeArtifact: 'dwd/active_rows.json',
      wave: 2,
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_detail',
      targetKind: 'ledger_row',
      orderBy: ['biz_date DESC'],
      maxRowsHardLimit: 1000,
    },
  ],
  columnWhitelists: SAMPLE_WHITELIST,
  drilldownConfig: {
    lakeGlob: 'dwd/active_rows.json',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'biz_date DESC',
  },
  mcpTools: [{ name: 'query_summary', description: 'Read summary cube', readOnly: true }],
  cerbos: SAMPLE_CERBOS_BUNDLE,
};

function seedLakeRelease(
  lakeRoot: string,
  domainId: string,
  version: string,
  previousVersion: string | null = null,
): void {
  const domainDir = join(lakeRoot, domainId);
  const vDir = join(domainDir, 'lake', `v=${version}`);
  mkdirSync(vDir, { recursive: true });
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId,
      activeVersion: version,
      previousVersion,
      switchedAt: '2026-12-10T10:00:00Z',
      manifestPath: `lake/v=${version}/release-manifest.json`,
    }),
  );
  writeFileSync(
    join(vDir, 'release-manifest.json'),
    JSON.stringify({
      domainId,
      dataVersion: version,
      generatedAt: '2026-12-10T10:00:00Z',
      artifacts: [
        {
          name: 'monthly_cube',
          path: 'ads/monthly_cube.json',
          rowCount: 12,
          byteSize: 1024,
          sha256: `sha-cube-${version}`,
          format: 'json',
        },
        {
          name: 'project_board',
          path: 'ads/project_board.json',
          rowCount: 5,
          byteSize: 512,
          sha256: `sha-proj-${version}`,
          format: 'json',
        },
      ],
    }),
  );
}

async function withCbi3Server(
  opts: Partial<PlatformServerOptions> & { readonly seedPreviousVersion?: string | null },
  fn: (baseUrl: string, store: InMemoryControlPlaneStore) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi3-int-'));
  try {
    if (opts.seedPreviousVersion) {
      seedLakeRelease(lakeRoot, SAMPLE_EXTENSION.domainId, opts.seedPreviousVersion, null);
    }
    seedLakeRelease(
      lakeRoot,
      SAMPLE_EXTENSION.domainId,
      'v2-active',
      opts.seedPreviousVersion ?? null,
    );

    const store = (opts.controlPlane?.store as InMemoryControlPlaneStore | undefined) ??
      new InMemoryControlPlaneStore();
    const config =
      opts.auth?.config ??
      resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: 'http://127.0.0.1:5173',
        COOKIE_SECURE: 'false',
      });

    const server = createPlatformServer({
      domainExtension: opts.domainExtension ?? SAMPLE_EXTENSION,
      lakeRoot,
      auth: {
        config,
        ...opts.auth,
      },
      orgSync: opts.orgSync,
      controlPlane: {
        store,
        ...opts.controlPlane,
      },
      cerbos: opts.cerbos ?? { config: config.cerbos },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Expected TCP port');
    }
    try {
      await fn(`http://127.0.0.1:${addr.port}`, store);
    } finally {
      server.close();
    }
  } finally {
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

async function loginMock(
  baseUrl: string,
  personaId: 'synth-analyst' | 'synth-admin' | 'synth-viewer',
): Promise<{
  readonly status: number;
  readonly accessToken: string;
  readonly permHash: string;
  readonly cookie: string;
  readonly body: Record<string, unknown>;
}> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personaId }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  const setCookies = res.headers.getSetCookie?.() ?? [];
  const sidCookie = setCookies.map((h) => h.split(';')[0] ?? '').find((p) => p.startsWith('bi_sid='));
  return {
    status: res.status,
    accessToken: typeof body.accessToken === 'string' ? body.accessToken : '',
    permHash: typeof body.permHash === 'string' ? body.permHash : '',
    cookie: sidCookie ?? '',
    body,
  };
}

describe('@local-bi/platform-core CBI-3 Integration', () => {
  test('resolveAuthConfigFromEnv parses controlPlane & cerbos configs and fails closed on invalid inputs', () => {
    const defaultCfg = resolveAuthConfigFromEnv({});
    assert.equal(defaultCfg.controlPlane.driver, 'memory');
    assert.equal(defaultCfg.controlPlane.pgUrl, undefined);
    assert.equal(defaultCfg.cerbos.mode, 'v3');
    assert.equal(defaultCfg.cerbos.pdpMode, 'v3');
    assert.equal(defaultCfg.cerbos.externalCerbosEnabled, false);

    const pgCfg = resolveAuthConfigFromEnv({
      CONTROL_PLANE_DRIVER: 'postgres',
      CONTROL_PLANE_PG_URL: 'postgresql://user:pass@127.0.0.1:5432/bi_control',
      CERBOS_MODE: 'http',
      CERBOS_ENDPOINT: 'http://127.0.0.1:3592',
      CERBOS_RUNTIME_ENV: 'ops-staging',
    });
    assert.equal(pgCfg.controlPlane.driver, 'postgres');
    assert.equal(pgCfg.controlPlane.pgUrl, 'postgresql://user:pass@127.0.0.1:5432/bi_control');
    assert.equal(pgCfg.cerbos.mode, 'http');
    assert.equal(pgCfg.cerbos.endpoint, 'http://127.0.0.1:3592');
    assert.equal(pgCfg.cerbos.runtimeEnv, 'ops-staging');

    assert.throws(
      () => resolveAuthConfigFromEnv({ CONTROL_PLANE_DRIVER: 'sqlite' }),
      /Invalid CONTROL_PLANE_DRIVER/,
    );
    assert.throws(
      () => resolveAuthConfigFromEnv({ CONTROL_PLANE_DRIVER: 'postgres' }),
      /CONTROL_PLANE_PG_URL/,
    );
    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          CONTROL_PLANE_DRIVER: 'postgres',
          CONTROL_PLANE_PG_URL: 'http://not-postgres:5432/db',
        }),
      /postgres:\/\//,
    );
  });

  test('GET /api/auth/permissions differentiates platform_user vs platform_admin scopes', async () => {
    await withCbi3Server({}, async (baseUrl) => {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      assert.equal(analyst.status, 200);
      const analystPerms = (await fetch(`${baseUrl}/api/auth/permissions`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      }).then((r) => r.json())) as AuthPermissionsResponse;

      assert.equal(analystPerms.ok, true);
      assert.equal(analystPerms.principalId, 'usr_synth_analyst');
      assert.deepEqual(analystPerms.roles, ['platform_user']);
      assert.deepEqual(analystPerms.layer1.allowedMenus, ['overview', 'reports', 'projects']);
      assert.deepEqual(analystPerms.layer1.allowedAggDeptIds, ['dept_analytics']);
      assert.equal(analystPerms.layer1.canDrilldownFromBoard, true);
      assert.equal(analystPerms.layer2.ledger_row?.allowed, true);
      assert.ok(analystPerms.layer2.ledger_row?.sql.includes('attribution_dept'));
      assert.ok(analystPerms.layer2.ledger_row?.sql.includes('is_synthetic'));
      assert.equal(analystPerms.slices.length, 3);

      const admin = await loginMock(baseUrl, 'synth-admin');
      assert.equal(admin.status, 200);
      const adminPerms = (await fetch(`${baseUrl}/api/auth/permissions`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      }).then((r) => r.json())) as AuthPermissionsResponse;

      assert.equal(adminPerms.principalId, 'usr_synth_admin');
      assert.deepEqual(adminPerms.roles, ['platform_admin']);
      assert.deepEqual(adminPerms.layer1.allowedMenus, ['overview', 'reports', 'projects']);
      assert.deepEqual(adminPerms.layer1.allowedAggDeptIds, ['*']);
      assert.equal(adminPerms.layer2.ledger_row?.allowed, true);
      assert.equal(adminPerms.layer2.ledger_row?.sql, 'is_synthetic = $1');
      assert.deepEqual(adminPerms.layer2.ledger_row?.params, [true]);
    });
  });

  test('Layer 2 row restriction never mutates Layer 1 manifest slices or allowedAggDeptIds', async () => {
    await withCbi3Server({}, async (baseUrl) => {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const manifestBefore = (await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      }).then((r) => r.json())) as DatasetManifestResponse;
      assert.equal(manifestBefore.permHash, analyst.permHash);
      assert.equal(manifestBefore.securityEpoch, 1);
      assert.ok(manifestBefore.slices[0]?.url.startsWith('/slices/sample-bi/v2-active/'));
      assert.ok(manifestBefore.slices[0]?.url.includes('sig='));
      assert.ok(typeof manifestBefore.slices[0]?.expiresAt === 'string');
      assert.deepEqual(
        manifestBefore.slices.map((s) => s.name),
        ['monthly_cube', 'project_board', 'latest_day_detail'],
      );
      assert.deepEqual(manifestBefore.uiPermissions?.allowedAggDeptIds, ['dept_analytics']);

      const upsertRes = await fetch(`${baseUrl}/api/admin/policies`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({
          policies: [
            {
              id: 'sample.ledger_row',
              kind: 'resource',
              resource: 'ledger_row',
              version: 'v2',
              layer: 'layer2_row',
              rules: [
                {
                  id: 'deny-users',
                  actions: ['*'],
                  effect: 'EFFECT_DENY',
                  roles: ['platform_user'],
                },
                {
                  id: 'allow-admin',
                  actions: ['*'],
                  effect: 'EFFECT_ALLOW',
                  roles: ['platform_admin'],
                },
              ],
            },
          ],
        }),
      });
      assert.equal(upsertRes.status, 200);

      const manifestAfter = (await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      }).then((r) => r.json())) as DatasetManifestResponse;

      assert.deepEqual(
        manifestAfter.slices.map((s) => s.name),
        ['monthly_cube', 'project_board'],
      );
      assert.deepEqual(manifestAfter.uiPermissions?.allowedAggDeptIds, ['dept_analytics']);
      assert.deepEqual(manifestAfter.uiPermissions?.allowedMenus, [
        'overview',
        'reports',
        'projects',
      ]);

      const deniedDrill = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({ targetKind: 'ledger_row' }),
      });
      assert.equal(deniedDrill.status, 403);
      const deniedBody = (await deniedDrill.json()) as {
        code: string;
        whereSql: string;
        params: unknown[];
      };
      assert.equal(deniedBody.code, 'FORBIDDEN');
      assert.equal(deniedBody.whereSql, '1 = 0');
      assert.deepEqual(deniedBody.params, []);
    });
  });

  test('POST /api/analytics/drilldown enforces public dashboard denial, non-widening intersection, and whitelist validation', async () => {
    await withCbi3Server({}, async (baseUrl, store) => {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const pubRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({ targetKind: 'ledger_row', isPublicDashboard: true }),
      });
      assert.equal(pubRes.status, 403);
      const pubBody = (await pubRes.json()) as { code: string };
      assert.equal(pubBody.code, 'PUBLIC_DRILLDOWN_DISABLED');

      const widenAttempt = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({
          targetKind: 'ledger_row',
          plan: { kind: 'KIND_ALWAYS_ALLOWED' },
        }),
      });
      assert.equal(widenAttempt.status, 200);
      const widenBody = (await widenAttempt.json()) as DrilldownResponse;
      assert.equal(widenBody.ok, true);
      assert.equal(widenBody.layer, 'layer2_row');
      assert.notEqual(widenBody.whereSql.trim(), '1 = 1');
      assert.ok(widenBody.whereSql.includes('attribution_dept'));
      assert.ok(widenBody.params.some((p) => Array.isArray(p) && p.includes('dept_analytics')));

      const badCol = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({
          targetKind: 'ledger_row',
          plan: {
            kind: 'KIND_CONDITIONAL',
            condition: {
              expression: {
                operator: 'eq',
                operands: [{ variable: 'request.resource.attr.secret_col' }, { value: 'x' }],
              },
            },
          },
        }),
      });
      assert.equal(badCol.status, 400);
      assert.equal(((await badCol.json()) as { code: string }).code, 'INVALID_DRILLDOWN_FILTER');

      const badKind = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({ targetKind: 'unknown_table' }),
      });
      assert.equal(badKind.status, 400);
      assert.equal(((await badKind.json()) as { code: string }).code, 'INVALID_DRILLDOWN_FILTER');

      const badJson = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: '{not-json',
      });
      assert.equal(badJson.status, 400);
      assert.equal(((await badJson.json()) as { code: string }).code, 'INVALID_DRILLDOWN_FILTER');

      const auditLogs = await store.listAuditLogs({ eventAction: 'DRILLDOWN_DENIED' });
      assert.ok(auditLogs.length >= 1);
    });
  });

  test('HTTP Cerbos PDP failure fails closed with 503 CERBOS_UNAVAILABLE', async () => {
    const failingPdp = createServer((_req, res) => {
      res.statusCode = 502;
      res.end('bad gateway');
    });
    await new Promise<void>((resolve) => failingPdp.listen(0, '127.0.0.1', () => resolve()));
    const pdpAddr = failingPdp.address();
    if (!pdpAddr || typeof pdpAddr === 'string') {
      failingPdp.close();
      throw new Error('Expected TCP port');
    }

    try {
      const cfg = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
        CERBOS_MODE: 'http',
        CERBOS_ENDPOINT: `http://127.0.0.1:${pdpAddr.port}`,
        CERBOS_TIMEOUT_MS: '500',
      });

      await withCbi3Server({ auth: { config: cfg }, cerbos: { config: cfg.cerbos } }, async (baseUrl) => {
        const analyst = await loginMock(baseUrl, 'synth-analyst');
        assert.equal(analyst.status, 200);

        for (const req of [
          fetch(`${baseUrl}/api/auth/permissions`, {
            headers: { authorization: `Bearer ${analyst.accessToken}` },
          }),
          fetch(`${baseUrl}/api/datasets/manifest`, {
            headers: { authorization: `Bearer ${analyst.accessToken}` },
          }),
          fetch(`${baseUrl}/api/analytics/drilldown`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${analyst.accessToken}`,
            },
            body: JSON.stringify({ targetKind: 'ledger_row' }),
          }),
        ]) {
          const res = await req;
          assert.equal(res.status, 503);
          assert.equal(((await res.json()) as { code: string }).code, 'CERBOS_UNAVAILABLE');
        }
      });
    } finally {
      failingPdp.close();
    }
  });

  test('/api/admin/policies enforces RBAC/CSRF/validation and drifts active session permHash', async () => {
    await withCbi3Server({}, async (baseUrl) => {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const userGet = await fetch(`${baseUrl}/api/admin/policies`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(userGet.status, 403);
      const userPost = await fetch(`${baseUrl}/api/admin/policies`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({ policies: [] }),
      });
      assert.equal(userPost.status, 403);

      const csrfRes = await fetch(`${baseUrl}/api/admin/policies`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({ policies: [] }),
      });
      assert.equal(csrfRes.status, 403);
      assert.equal(((await csrfRes.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

      const badPolicyRes = await fetch(`${baseUrl}/api/admin/policies`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({
          policies: [{ id: 'bad', kind: 'resource', resource: 'x', version: '1', layer: 'invalid', rules: [] }],
        }),
      });
      assert.equal(badPolicyRes.status, 400);
      assert.equal(
        ((await badPolicyRes.json()) as { code: string }).code,
        'INVALID_POLICY_DEFINITION',
      );

      const listBefore = (await fetch(`${baseUrl}/api/admin/policies`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      }).then((r) => r.json())) as AdminPoliciesResponse;
      assert.equal(listBefore.ok, true);
      assert.equal(listBefore.policyRevision, 1);
      assert.ok(listBefore.policies.length >= 3);

      const hbBefore = (await fetch(`${baseUrl}/api/auth/heartbeat`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      }).then((r) => r.json())) as HeartbeatResponse;
      assert.equal(hbBefore.ok, true);

      const upsertBody = (await fetch(`${baseUrl}/api/admin/policies`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({
          policies: [
            {
              id: 'sample.project_board_row',
              kind: 'resource',
              resource: 'project_board_row',
              version: 'v2',
              description: 'Updated project board scope',
              layer: 'layer2_row',
              rules: [
                {
                  id: 'allow-admin',
                  actions: ['*'],
                  effect: 'EFFECT_ALLOW',
                  roles: ['platform_admin'],
                },
                {
                  id: 'allow-user',
                  actions: ['view_detail', 'drilldown_from_board'],
                  effect: 'EFFECT_ALLOW',
                  roles: ['platform_user'],
                  condition: {
                    kind: 'resource_attr_in_principal_list',
                    resourceAttr: 'owner_dept',
                    principalAttr: 'allowed_dept_ids',
                  },
                },
              ],
            },
          ],
        }),
      }).then((r) => r.json())) as AdminPolicyUpsertResponse;
      assert.equal(upsertBody.ok, true);
      assert.equal(upsertBody.count, 1);
      assert.equal(upsertBody.policyRevision, 2);

      const hbAfter = (await fetch(`${baseUrl}/api/auth/heartbeat`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      }).then((r) => r.json())) as HeartbeatResponse;
      assert.equal(hbAfter.ok, true);
      assert.notEqual(hbAfter.permHash, hbBefore.permHash);

      const logsBody = (await fetch(`${baseUrl}/api/admin/audit-logs?eventAction=POLICY_UPSERT`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      }).then((r) => r.json())) as AdminAuditLogsResponse;
      assert.equal(logsBody.ok, true);
      assert.equal(logsBody.entries.length, 1);
      assert.equal(logsBody.entries[0]?.actorUserId, 'usr_synth_admin');
    });
  });

  test('/api/admin/kill-switch revokes sessions, blocks non-admin logins, allows admin re-login to clear, and logs audit trail', async () => {
    await withCbi3Server({}, async (baseUrl) => {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const userTrigger = await fetch(`${baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({ action: 'trigger', reason: 'unauthorized', confirm: true }),
      });
      assert.equal(userTrigger.status, 403);

      const badTrigger = await fetch(`${baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({ action: 'trigger', reason: 'missing confirm', confirm: false }),
      });
      assert.equal(badTrigger.status, 400);

      const triggerRes = await fetch(`${baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({ action: 'trigger', reason: 'security drill', confirm: true }),
      });
      assert.equal(triggerRes.status, 200);
      const triggerBody = (await triggerRes.json()) as KillSwitchResponse;
      assert.equal(triggerBody.ok, true);
      assert.equal(triggerBody.securityEpoch, 2);
      assert.equal(triggerBody.killSwitchActive, true);
      assert.equal(triggerBody.mcpEnabled, false);
      assert.ok(triggerBody.revokedSessions >= 2);

      const hbBlocked = await fetch(`${baseUrl}/api/auth/heartbeat`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(hbBlocked.status, 403);
      const hbBlockedBody = (await hbBlocked.json()) as HeartbeatResponse;
      assert.equal(hbBlockedBody.ok, false);
      assert.equal(hbBlockedBody.status, 'epoch_mismatch');
      assert.equal(hbBlockedBody.action, 'PURGE_LOCAL_CACHE');
      assert.equal(hbBlockedBody.securityEpoch, 2);

      const manifestBlocked = await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(manifestBlocked.status, 403);
      const manifestBlockedBody = (await manifestBlocked.json()) as {
        code: string;
        action?: string;
      };
      assert.equal(manifestBlockedBody.code, 'KILL_SWITCH_ACTIVE');
      assert.equal(manifestBlockedBody.action, 'PURGE_LOCAL_CACHE');

      const blockedUserLogin = await loginMock(baseUrl, 'synth-analyst');
      assert.equal(blockedUserLogin.status, 403);
      assert.equal(blockedUserLogin.body.code, 'KILL_SWITCH_ACTIVE');
      assert.equal(blockedUserLogin.body.action, 'PURGE_LOCAL_CACHE');

      const adminRelogin = await loginMock(baseUrl, 'synth-admin');
      assert.equal(adminRelogin.status, 200);

      const clearRes = await fetch(`${baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${adminRelogin.accessToken}`,
        },
        body: JSON.stringify({
          action: 'clear',
          reason: 'drill complete',
          confirm: true,
          enableMcp: true,
        }),
      });
      assert.equal(clearRes.status, 200);
      const clearBody = (await clearRes.json()) as KillSwitchResponse;
      assert.equal(clearBody.ok, true);
      assert.equal(clearBody.securityEpoch, 2);
      assert.equal(clearBody.killSwitchActive, false);
      assert.equal(clearBody.mcpEnabled, true);

      const analystAfterClear = await loginMock(baseUrl, 'synth-analyst');
      assert.equal(analystAfterClear.status, 200);

      const auditLogs = (await fetch(`${baseUrl}/api/admin/audit-logs`, {
        headers: { authorization: `Bearer ${adminRelogin.accessToken}` },
      }).then((r) => r.json())) as AdminAuditLogsResponse;
      const actions = auditLogs.entries.map((e) => e.eventAction);
      assert.ok(actions.includes('KILL_SWITCH_TRIGGERED'));
      assert.ok(actions.includes('KILL_SWITCH_CLEARED'));
      const deniedEntry = auditLogs.entries.find((e) => e.eventAction === 'ADMIN_ACCESS_DENIED');
      assert.ok(deniedEntry, 'Expected ADMIN_ACCESS_DENIED audit record');
      assert.equal(deniedEntry.channel, 'ADMIN_API');
      assert.equal(deniedEntry.decision, 'DENY');
    });
  });

  test('/api/control/release-pointer/rollback enforces RBAC and rolls back active pointer version', async () => {
    await withCbi3Server({ seedPreviousVersion: null }, async (baseUrl) => {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const userRb = await fetch(`${baseUrl}/api/control/release-pointer/rollback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: '{}',
      });
      assert.equal(userRb.status, 403);

      const noPrevRb = await fetch(`${baseUrl}/api/control/release-pointer/rollback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: '{}',
      });
      assert.equal(noPrevRb.status, 409);
      const noPrevBody = (await noPrevRb.json()) as { message: string };
      assert.equal(noPrevBody.message, 'Release pointer rollback failed');
    });

    await withCbi3Server({ seedPreviousVersion: 'v1-stable' }, async (baseUrl) => {
      const admin = await loginMock(baseUrl, 'synth-admin');

      const readyBefore = (await fetch(`${baseUrl}/readyz`).then((r) => r.json())) as {
        activeVersion: string;
      };
      assert.equal(readyBefore.activeVersion, 'v2-active');

      const rbRes = await fetch(`${baseUrl}/api/control/release-pointer/rollback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: '{}',
      });
      assert.equal(rbRes.status, 200);
      const rbBody = (await rbRes.json()) as {
        ok: boolean;
        pointer: { activeVersion: string; previousVersion: string };
      };
      assert.equal(rbBody.ok, true);
      assert.equal(rbBody.pointer.activeVersion, 'v1-stable');
      assert.equal(rbBody.pointer.previousVersion, 'v2-active');

      const readyAfter = (await fetch(`${baseUrl}/readyz`).then((r) => r.json())) as {
        activeVersion: string;
      };
      assert.equal(readyAfter.activeVersion, 'v1-stable');

      const manifestAfter = (await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      }).then((r) => r.json())) as DatasetManifestResponse;
      assert.equal(manifestAfter.dataVersion, 'v1-stable');

      const auditLogs = (await fetch(
        `${baseUrl}/api/admin/audit-logs?eventAction=RELEASE_POINTER_ROLLBACK`,
        { headers: { authorization: `Bearer ${admin.accessToken}` } },
      ).then((r) => r.json())) as AdminAuditLogsResponse;
      assert.equal(auditLogs.entries.length, 1);
    });
  });

  test('cold-start login hydrates control-plane org directory before resolving identity', async () => {
    const preSeededStore = new InMemoryControlPlaneStore();
    await preSeededStore.upsertDepartment({
      deptId: 'dept_root',
      externalProvider: 'mock',
      name: 'Root',
      parentDeptId: null,
      ancestorDeptIds: ['dept_root'],
      isDeleted: false,
      unresolvedParent: false,
      lastEventTs: 100,
      lastEventId: 'evt-init-root',
    });
    await preSeededStore.upsertDepartment({
      deptId: 'dept_hydrated_custom',
      externalProvider: 'mock',
      name: 'Hydrated Custom Dept',
      parentDeptId: 'dept_root',
      ancestorDeptIds: ['dept_root', 'dept_hydrated_custom'],
      isDeleted: false,
      unresolvedParent: false,
      lastEventTs: 101,
      lastEventId: 'evt-init-dept',
    });
    await preSeededStore.upsertUser({
      userId: 'usr_synth_viewer',
      externalProvider: 'mock',
      externalSubjectId: 'synth-viewer',
      displayName: 'Taylor Wu',
      primaryDeptId: 'dept_root',
      deptIds: ['dept_root'],
      ancestorDeptIds: ['dept_root'],
      status: 'inactive',
      roles: ['platform_user'],
      permVersion: 2,
      isSynthetic: true,
      lastEventTs: 102,
      lastEventId: 'evt-offboard-viewer',
    });
    await preSeededStore.upsertUser({
      userId: 'usr_synth_analyst',
      externalProvider: 'mock',
      externalSubjectId: 'synth-analyst',
      displayName: 'Alex Chen',
      primaryDeptId: 'dept_hydrated_custom',
      deptIds: ['dept_hydrated_custom'],
      ancestorDeptIds: ['dept_root', 'dept_hydrated_custom'],
      status: 'active',
      roles: ['platform_user'],
      permVersion: 3,
      isSynthetic: true,
      lastEventTs: 103,
      lastEventId: 'evt-move-analyst',
    });

    await withCbi3Server({ controlPlane: { store: preSeededStore } }, async (baseUrl) => {
      const loginRes = await fetch(
        `${baseUrl}/api/auth/mock/login?persona=synth-viewer&returnTo=/overview`,
        { redirect: 'manual' },
      );
      assert.equal(loginRes.status, 302);
      const txCookie = (loginRes.headers.getSetCookie?.() ?? [])
        .map((h) => h.split(';')[0] ?? '')
        .find((p) => p.startsWith('bi_oauth_tx='));
      assert.ok(txCookie);
      const callbackUrl = loginRes.headers.get('location');
      assert.ok(callbackUrl);
      const cbRes = await fetch(callbackUrl, {
        headers: { cookie: txCookie },
        redirect: 'manual',
      });
      assert.equal(cbRes.status, 403);
      assert.equal(((await cbRes.json()) as { code: string }).code, 'SESSION_REVOKED');

      const viewerMock = await loginMock(baseUrl, 'synth-viewer');
      assert.equal(viewerMock.status, 403);
      assert.equal(viewerMock.body.code, 'SESSION_REVOKED');

      const analystMock = await loginMock(baseUrl, 'synth-analyst');
      assert.equal(analystMock.status, 200);
      const userObj = analystMock.body.user as { departmentId: string; permVersion: number };
      assert.equal(userObj.departmentId, 'dept_hydrated_custom');
      assert.equal(userObj.permVersion, 3);
    });
  });

  test('CERBOS_MODE=http via auth config enforces fail-closed 503 even without domainExtension.cerbos', async () => {
    const failingPdp = createServer((_req, res) => {
      res.statusCode = 503;
      res.end('unavailable');
    });
    await new Promise<void>((resolve) => failingPdp.listen(0, '127.0.0.1', () => resolve()));
    const pdpAddr = failingPdp.address();
    if (!pdpAddr || typeof pdpAddr === 'string') {
      failingPdp.close();
      throw new Error('Expected TCP port');
    }

    try {
      const cfg = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
        CERBOS_MODE: 'http',
        CERBOS_ENDPOINT: `http://127.0.0.1:${pdpAddr.port}`,
        CERBOS_TIMEOUT_MS: '500',
      });
      const extWithoutCerbos: ApiDomainExtension = {
        domainId: SAMPLE_EXTENSION.domainId,
        slices: SAMPLE_EXTENSION.slices,
        columnWhitelists: SAMPLE_EXTENSION.columnWhitelists,
        drilldownConfig: SAMPLE_EXTENSION.drilldownConfig,
        mcpTools: SAMPLE_EXTENSION.mcpTools,
      };

      const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi3-http-only-'));
      try {
        seedLakeRelease(lakeRoot, SAMPLE_EXTENSION.domainId, 'v2-active', null);
        const server = createPlatformServer({
          domainExtension: extWithoutCerbos,
          lakeRoot,
          auth: { config: cfg },
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          server.close();
          throw new Error('Expected TCP port');
        }
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        try {
          const analyst = await loginMock(baseUrl, 'synth-analyst');
          assert.equal(analyst.status, 200);

          const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest`, {
            headers: { authorization: `Bearer ${analyst.accessToken}` },
          });
          assert.equal(manifestRes.status, 503);
          assert.equal(((await manifestRes.json()) as { code: string }).code, 'CERBOS_UNAVAILABLE');

          const drillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${analyst.accessToken}`,
            },
            body: JSON.stringify({ targetKind: 'ledger_row' }),
          });
          assert.equal(drillRes.status, 503);
          assert.equal(((await drillRes.json()) as { code: string }).code, 'CERBOS_UNAVAILABLE');
        } finally {
          server.close();
        }
      } finally {
        rmSync(lakeRoot, { recursive: true, force: true });
      }
    } finally {
      failingPdp.close();
    }
  });

  test('createPlatformServer throws when CONTROL_PLANE_DRIVER=postgres without options.controlPlane.store', () => {
    const pgConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      CONTROL_PLANE_DRIVER: 'postgres',
      CONTROL_PLANE_PG_URL: 'postgresql://user:pass@127.0.0.1:5432/bi_control',
    });
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi3-pg-failclosed-'));
    try {
      assert.throws(
        () =>
          createPlatformServer({
            domainExtension: SAMPLE_EXTENSION,
            lakeRoot,
            auth: { config: pgConfig },
          }),
        /CONTROL_PLANE_DRIVER=postgres requires options\.controlPlane\.store/,
      );
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('POST /api/admin/policies stays atomic on store failure and POST /api/analytics/drilldown enforces CSRF', async () => {
    const baseStore = new InMemoryControlPlaneStore();
    const failingUpsertStore = new Proxy(baseStore, {
      get(target, prop, receiver) {
        if (prop === 'upsertPolicy') {
          return async () => {
            throw new Error('simulated PG write error');
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    await withCbi3Server({ controlPlane: { store: failingUpsertStore } }, async (baseUrl) => {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const admin = await loginMock(baseUrl, 'synth-admin');

      const csrfDrill = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({ targetKind: 'ledger_row' }),
      });
      assert.equal(csrfDrill.status, 403);
      assert.equal(((await csrfDrill.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

      const failUpsert = await fetch(`${baseUrl}/api/admin/policies`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({
          policies: [
            {
              id: 'sample.ledger_row',
              kind: 'resource',
              resource: 'ledger_row',
              version: 'v99',
              layer: 'layer2_row',
              rules: [
                {
                  id: 'deny-all',
                  actions: ['*'],
                  effect: 'EFFECT_DENY',
                  roles: ['platform_user', 'platform_admin'],
                },
              ],
            },
          ],
        }),
      });
      assert.equal(failUpsert.status, 503);
      assert.equal(((await failUpsert.json()) as { code: string }).code, 'CONTROL_PLANE_UNAVAILABLE');

      const drillAfter = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({ targetKind: 'ledger_row' }),
      });
      assert.equal(drillAfter.status, 200);
      assert.equal(((await drillAfter.json()) as DrilldownResponse).allowed, true);
    });
  });
});
