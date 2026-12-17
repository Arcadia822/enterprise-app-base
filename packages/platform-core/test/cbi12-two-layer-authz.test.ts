import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  AuthPermissionsResponse,
  AuthProvidersResponse,
  CerbosPlanInput,
  CerbosPrincipal,
  ColumnWhitelist,
  DatasetManifestResponse,
  DomainCerbosPolicyBundle,
  DrilldownResponse,
} from '@local-bi/contracts';
import { createDuckDbNodeSlicePruner } from '../../analytics-core/src/server-slice-pruner.ts';
import {
  compileCerbosPlanToDuckDbWhere,
  createMockIdentityProvider,
  createPlatformServer,
  DEFAULT_PLATFORM_POLICIES,
  evaluateCerbosPlanOnRow,
  filterRowsByCerbosPlan,
  InMemoryControlPlaneStore,
  intersectCerbosPlans,
  InvalidDrilldownFilterError,
  LocalCerbosPolicyEngine,
  resolveAuthConfigFromEnv,
  signEdgeSliceUrl,
  TwoLayerAuthorizer,
} from '../src/index.ts';

const TEST_SECRET = 'cbi12-two-layer-authz-secret-at-least-32-bytes';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

interface SyntheticLedgerRow extends Record<string, unknown> {
  readonly row_id: string;
  readonly attribution_dept: string;
  readonly project_code: string;
  readonly biz_date: string;
  readonly amount: number;
  readonly is_restricted: boolean;
  readonly is_synthetic: boolean;
}

const DEMO_WHITELISTS: ColumnWhitelist = {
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

const DEMO_POLICIES: DomainCerbosPolicyBundle = {
  domainId: 'demo-two-layer-bi',
  defaultMenus: ['overview', 'reports', 'projects'],
  policies: [
    {
      id: 'demo.ledger_row',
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
          id: 'allow-admin-synthetic',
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
          id: 'allow-user-dept-or-user',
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
                kind: 'any',
                of: [
                  {
                    kind: 'resource_attr_in_principal_list',
                    resourceAttr: 'owner_dept_id',
                    principalAttr: 'allowed_dept_ids',
                  },
                  {
                    kind: 'resource_attr_eq_principal_id',
                    resourceAttr: 'user_id',
                  },
                ],
              },
            ],
          },
        },
      ],
    },
  ],
};

const DEMO_EXTENSION: ApiDomainExtension = {
  domainId: 'demo-two-layer-bi',
  slices: [
    {
      name: 'monthly_cube',
      lakeArtifact: 'ads/monthly_cube.json',
      wave: 1,
      layer: 'layer1_summary',
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_agg_cube',
      targetKind: 'monthly_cube',
      orderBy: ['biz_month'],
    },
    {
      name: 'current_month_daily',
      lakeArtifact: 'ads/current_month_daily.json',
      wave: 1,
      layer: 'layer2_row',
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_detail',
      targetKind: 'ledger_row',
      orderBy: ['biz_date DESC'],
    },
    {
      name: 'latest_day_detail',
      lakeArtifact: 'dwd/active_rows.json',
      wave: 2,
      layer: 'layer2_row',
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_detail',
      targetKind: 'ledger_row',
      orderBy: ['biz_date DESC'],
      maxRowsHardLimit: 100,
    },
  ],
  columnWhitelists: DEMO_WHITELISTS,
  drilldownConfig: {
    lakeGlob: 'dwd/active_rows.json',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'biz_date DESC',
  },
  mcpTools: [],
  cerbos: DEMO_POLICIES,
  enrichPrincipal(principal: CerbosPrincipal): CerbosPrincipal {
    if (principal.attr.status !== 'active') {
      return principal;
    }
    if (principal.roles.includes('platform_admin')) {
      return {
        ...principal,
        attr: {
          ...principal.attr,
          allowed_agg_dept_ids: ['*'],
          allowed_dept_ids: ['*'],
          custom: { ...principal.attr.custom, allow_restricted: true },
        },
      };
    }
    return {
      ...principal,
      attr: {
        ...principal.attr,
        allowed_agg_dept_ids: ['*'],
      },
    };
  },
};

const SAMPLE_CUBE = [
  { biz_month: '2026-11', attribution_dept: 'dept_analytics', total_amount: 1000 },
  { biz_month: '2026-11', attribution_dept: 'dept_operations', total_amount: 2500 },
  { biz_month: '2026-11', attribution_dept: 'dept_platform', total_amount: 4000 },
];

const SAMPLE_LEDGER_ROWS: readonly SyntheticLedgerRow[] = [
  {
    row_id: 'R1',
    attribution_dept: 'dept_analytics',
    project_code: 'PRJ-A1',
    biz_date: '2026-11-30',
    amount: 400,
    is_restricted: false,
    is_synthetic: true,
  },
  {
    row_id: 'R2',
    attribution_dept: 'dept_analytics',
    project_code: 'PRJ-A2',
    biz_date: '2026-11-30',
    amount: 600,
    is_restricted: true,
    is_synthetic: true,
  },
  {
    row_id: 'R3',
    attribution_dept: 'dept_operations',
    project_code: 'PRJ-O1',
    biz_date: '2026-11-30',
    amount: 2500,
    is_restricted: false,
    is_synthetic: true,
  },
  {
    row_id: 'R4',
    attribution_dept: 'dept_platform',
    project_code: 'PRJ-P1',
    biz_date: '2026-11-29',
    amount: 4000,
    is_restricted: false,
    is_synthetic: true,
  },
  {
    row_id: 'R5',
    attribution_dept: 'dept_analytics',
    project_code: 'PRJ-PROD',
    biz_date: '2026-11-28',
    amount: 9999,
    is_restricted: false,
    is_synthetic: false,
  },
];

async function createRealParquetBuffer(
  rows: readonly SyntheticLedgerRow[],
): Promise<Uint8Array> {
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
  const scratchDir = mkdtempSync(join(tmpdir(), 'cbi12-authz-parquet-'));
  const parquetPath = join(scratchDir, 'seed_ledger.parquet');
  const conn = db.connect();
  try {
    const valuesSql = rows
      .map((r) => {
        const restrictedSql =
          r.is_restricted === null || r.is_restricted === undefined
            ? 'CAST(NULL AS BOOLEAN)'
            : String(r.is_restricted);
        return `('${r.row_id}', '${r.attribution_dept}', '${r.project_code}', DATE '${r.biz_date}', ${r.amount}::DOUBLE, ${restrictedSql}, ${r.is_synthetic})`;
      })
      .join(', ');
    conn.query(
      `CREATE TEMP TABLE seed_ledger AS SELECT * FROM (VALUES ${valuesSql}) AS t(row_id, attribution_dept, project_code, biz_date, amount, is_restricted, is_synthetic)`,
    );
    conn.query(`COPY seed_ledger TO '${parquetPath.replace(/'/g, "''")}' (FORMAT PARQUET)`);
    return new Uint8Array(readFileSync(parquetPath));
  } finally {
    try {
      conn.query('DROP TABLE IF EXISTS seed_ledger');
    } catch {
    }
    try {
      conn.close();
    } catch {
    }
    try {
      db.dropFile(parquetPath);
    } catch {
    }
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

async function seedLakeFiles(lakeRoot: string, includeParquet = true): Promise<{
  readonly cubeBytes: Buffer;
  readonly ledgerJsonBytes: Buffer;
  readonly ledgerParquetBytes: Uint8Array | null;
}> {
  const domainDir = join(lakeRoot, DEMO_EXTENSION.domainId);
  const vDir = join(domainDir, 'lake', 'v=v1-cbi12');
  mkdirSync(join(vDir, 'ads'), { recursive: true });
  mkdirSync(join(vDir, 'dwd'), { recursive: true });

  const cubeBytes = Buffer.from(JSON.stringify(SAMPLE_CUBE), 'utf-8');
  const ledgerJsonBytes = Buffer.from(JSON.stringify(SAMPLE_LEDGER_ROWS), 'utf-8');
  const ledgerParquetBytes = includeParquet ? await createRealParquetBuffer(SAMPLE_LEDGER_ROWS) : null;

  writeFileSync(join(vDir, 'ads', 'monthly_cube.json'), cubeBytes);
  writeFileSync(join(vDir, 'ads', 'current_month_daily.json'), ledgerJsonBytes);
  writeFileSync(join(vDir, 'dwd', 'active_rows.json'), ledgerJsonBytes);
  if (ledgerParquetBytes) {
    writeFileSync(join(vDir, 'dwd', 'active_rows.parquet'), ledgerParquetBytes);
  }

  const artifacts: Record<string, unknown>[] = [
    {
      name: 'monthly_cube',
      path: 'ads/monthly_cube.json',
      format: 'json',
      rowCount: SAMPLE_CUBE.length,
      byteSize: cubeBytes.byteLength,
      sha256: sha256Hex(cubeBytes),
    },
    {
      name: 'current_month_daily',
      path: 'ads/current_month_daily.json',
      format: 'json',
      rowCount: SAMPLE_LEDGER_ROWS.length,
      byteSize: ledgerJsonBytes.byteLength,
      sha256: sha256Hex(ledgerJsonBytes),
    },
    {
      name: 'latest_day_detail',
      path: ledgerParquetBytes ? 'dwd/active_rows.parquet' : 'dwd/active_rows.json',
      format: ledgerParquetBytes ? 'parquet' : 'json',
      rowCount: SAMPLE_LEDGER_ROWS.length,
      byteSize: ledgerParquetBytes ? ledgerParquetBytes.byteLength : ledgerJsonBytes.byteLength,
      sha256: ledgerParquetBytes ? sha256Hex(ledgerParquetBytes) : sha256Hex(ledgerJsonBytes),
      ...(ledgerParquetBytes
        ? {
            alternates: {
              json: {
                path: 'dwd/active_rows.json',
                byteSize: ledgerJsonBytes.byteLength,
                sha256: sha256Hex(ledgerJsonBytes),
              },
            },
          }
        : {}),
    },
  ];

  writeFileSync(
    join(vDir, 'release-manifest.json'),
    JSON.stringify({
      domainId: DEMO_EXTENSION.domainId,
      dataVersion: 'v1-cbi12',
      generatedAt: '2026-12-10T10:00:00Z',
      artifacts,
    }),
  );
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId: DEMO_EXTENSION.domainId,
      activeVersion: 'v1-cbi12',
      previousVersion: null,
      switchedAt: '2026-12-10T10:00:00Z',
      manifestPath: 'lake/v=v1-cbi12/release-manifest.json',
    }),
  );

  return { cubeBytes, ledgerJsonBytes, ledgerParquetBytes };
}

async function loginMock(
  baseUrl: string,
  personaId: 'synth-admin' | 'synth-analyst' | 'synth-viewer',
): Promise<{
  readonly accessToken: string;
  readonly cookie: string;
  readonly permHash: string;
}> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { accessToken: string; permHash: string };
  const setCookies = res.headers.getSetCookie?.() ?? [];
  const cookie = setCookies.map((c) => c.split(';')[0] ?? '').find((c) => c.startsWith('bi_sid='));
  assert.ok(cookie);
  return { accessToken: body.accessToken, cookie, permHash: body.permHash };
}

describe('@local-bi/platform-core CBI-12 Two-Layer AuthZ & Server Pruning', () => {
  test('Pure-JS plan-row-filter evaluates all operators, handles missing optional columns, and intersects without widening', () => {
    const condPlan: CerbosPlanInput = {
      kind: 'KIND_CONDITIONAL',
      condition: {
        expression: {
          operator: 'and',
          operands: [
            {
              expression: {
                operator: 'eq',
                operands: [{ variable: 'request.resource.attr.is_synthetic' }, { value: true }],
              },
            },
            {
              expression: {
                operator: 'not',
                operands: [
                  {
                    expression: {
                      operator: 'eq',
                      operands: [
                        { variable: 'request.resource.attr.is_restricted' },
                        { value: true },
                      ],
                    },
                  },
                ],
              },
            },
            {
              expression: {
                operator: 'or',
                operands: [
                  {
                    expression: {
                      operator: 'in',
                      operands: [
                        { variable: 'request.resource.attr.owner_dept_id' },
                        { value: ['dept_analytics'] },
                      ],
                    },
                  },
                  {
                    expression: {
                      operator: 'eq',
                      operands: [
                        { variable: 'request.resource.attr.user_id' },
                        { value: 'usr_synth_analyst' },
                      ],
                    },
                  },
                ],
              },
            },
            {
              expression: {
                operator: 'gte',
                operands: [{ variable: 'request.resource.attr.amount' }, { value: 100 }],
              },
            },
            {
              expression: {
                operator: 'lt',
                operands: [{ variable: 'request.resource.attr.amount' }, { value: 1000 }],
              },
            },
          ],
        },
      },
    };

    const filtered = filterRowsByCerbosPlan(condPlan, 'ledger_row', DEMO_WHITELISTS, SAMPLE_LEDGER_ROWS);
    assert.deepEqual(
      filtered.map((r) => r.row_id),
      ['R1'],
    );
    assert.equal(
      evaluateCerbosPlanOnRow({ kind: 'ALWAYS_ALLOWED' }, 'ledger_row', DEMO_WHITELISTS, SAMPLE_LEDGER_ROWS[0]),
      true,
    );
    assert.deepEqual(
      filterRowsByCerbosPlan({ kind: 'ALWAYS_DENIED' }, 'ledger_row', DEMO_WHITELISTS, SAMPLE_LEDGER_ROWS),
      [],
    );

    const intersectedSame = intersectCerbosPlans(condPlan, { kind: 'KIND_ALWAYS_ALLOWED' });
    assert.deepEqual(
      filterRowsByCerbosPlan(intersectedSame, 'ledger_row', DEMO_WHITELISTS, SAMPLE_LEDGER_ROWS).map(
        (r) => r.row_id,
      ),
      ['R1'],
    );

    const widenClient: CerbosPlanInput = {
      kind: 'KIND_CONDITIONAL',
      condition: {
        expression: {
          operator: 'eq',
          operands: [
            { variable: 'request.resource.attr.owner_dept_id' },
            { value: 'dept_operations' },
          ],
        },
      },
    };
    const intersectedNarrow = intersectCerbosPlans(condPlan, widenClient);
    assert.deepEqual(
      filterRowsByCerbosPlan(
        intersectedNarrow,
        'ledger_row',
        DEMO_WHITELISTS,
        SAMPLE_LEDGER_ROWS,
      ),
      [],
    );

    assert.throws(
      () =>
        evaluateCerbosPlanOnRow(
          { kind: 'ALWAYS_ALLOWED' },
          '__proto__',
          DEMO_WHITELISTS,
          SAMPLE_LEDGER_ROWS[0],
        ),
      InvalidDrilldownFilterError,
    );
    assert.throws(
      () =>
        filterRowsByCerbosPlan(
          {
            kind: 'CONDITIONAL',
            condition: {
              expression: {
                operator: 'eq',
                operands: [{ variable: 'request.resource.attr.secret_col' }, { value: 'x' }],
              },
            },
          },
          'ledger_row',
          DEMO_WHITELISTS,
          SAMPLE_LEDGER_ROWS,
        ),
      InvalidDrilldownFilterError,
    );
  });

  test('Mock personas and TwoLayerAuthorizer enforce Layer 1 vs Layer 2 classification and detailDrilldownScope', async () => {
    const provider = createMockIdentityProvider();
    const personas = provider.listSyntheticPersonas!();
    const viewerSummary = personas.find((p) => p.personaId === 'synth-viewer')!;
    const analystSummary = personas.find((p) => p.personaId === 'synth-analyst')!;
    const adminSummary = personas.find((p) => p.personaId === 'synth-admin')!;

    assert.equal(viewerSummary.allowDetailDrilldown, false);
    assert.equal(viewerSummary.scopeSummary, 'summary_only');
    assert.equal(analystSummary.allowDetailDrilldown, true);
    assert.equal(analystSummary.scopeSummary, 'department_scoped');
    assert.equal(adminSummary.allowDetailDrilldown, true);
    assert.equal(adminSummary.scopeSummary, 'full_access');

    const syncedUsers = await provider.syncUsers!();
    const syncedViewer = syncedUsers.find((u) => u.userId === 'usr_synth_viewer');
    assert.equal(syncedViewer?.attributes?.allowDetailDrilldown, false);

    const engine = new LocalCerbosPolicyEngine([
      ...DEFAULT_PLATFORM_POLICIES,
      ...DEMO_POLICIES.policies,
    ]);
    const authorizer = new TwoLayerAuthorizer(engine);
    const viewerPrincipal: CerbosPrincipal = {
      id: 'usr_synth_viewer',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        env: 'dev',
        is_synthetic: true,
        primary_dept_id: 'dept_operations',
        dept_ids: ['dept_operations'],
        ancestor_dept_ids: ['dept_root', 'dept_operations'],
        allowed_dept_ids: ['dept_operations'],
        allowed_agg_dept_ids: ['*'],
        allowed_menus: ['overview'],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: false,
        perm_version: 1,
        security_epoch: 1,
        custom: {},
      },
    };
    const authz = await authorizer.evaluateManifestAuthz(
      viewerPrincipal,
      DEMO_EXTENSION.slices!,
      DEMO_WHITELISTS,
      DEMO_POLICIES.defaultMenus,
    );
    const daily = authz.slices.find((s) => s.name === 'current_month_daily')!;
    assert.equal(daily.layer, 'layer2_row');
    assert.equal(daily.allowed, false);
    assert.equal(authz.layer1.detailDrilldownScope, 'denied');
    assert.deepEqual(authz.layer1.allowedDetailDeptIds, []);
  });

  test('HTTP Server enforces I-LAYER1-CONSERVATION, I-AUTHZ-FAIL-CLOSED, I-ZERO-WIRE-LEAKAGE (.json + .parquet), and I-SQL-WHITELIST-NONWIDEN', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi12-http-'));
    const store = new InMemoryControlPlaneStore();
    const pruner = createDuckDbNodeSlicePruner();
    const seeded = await seedLakeFiles(lakeRoot, true);
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: 'http://127.0.0.1:5173',
      COOKIE_SECURE: 'false',
    });

    const server = createPlatformServer({
      domainExtension: DEMO_EXTENSION,
      lakeRoot,
      slicePruner: pruner,
      auth: { config: authConfig },
      controlPlane: { store },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const providers = (await fetch(`${baseUrl}/api/auth/providers`).then((r) =>
        r.json(),
      )) as AuthProvidersResponse;
      assert.equal(
        providers.mockPersonas?.find((p) => p.personaId === 'synth-viewer')?.allowDetailDrilldown,
        false,
      );

      const admin = await loginMock(baseUrl, 'synth-admin');
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const viewer = await loginMock(baseUrl, 'synth-viewer');

      const [adminPerms, analystPerms, viewerPerms] = (await Promise.all([
        fetch(`${baseUrl}/api/auth/permissions`, {
          headers: { authorization: `Bearer ${admin.accessToken}` },
        }).then((r) => r.json()),
        fetch(`${baseUrl}/api/auth/permissions`, {
          headers: { authorization: `Bearer ${analyst.accessToken}` },
        }).then((r) => r.json()),
        fetch(`${baseUrl}/api/auth/permissions`, {
          headers: { authorization: `Bearer ${viewer.accessToken}` },
        }).then((r) => r.json()),
      ])) as [AuthPermissionsResponse, AuthPermissionsResponse, AuthPermissionsResponse];

      assert.equal(adminPerms.layer1.detailDrilldownScope, 'all');
      assert.deepEqual(adminPerms.layer1.allowedDetailDeptIds, ['*']);
      assert.equal(analystPerms.layer1.detailDrilldownScope, 'scoped');
      assert.deepEqual(analystPerms.layer1.allowedDetailDeptIds, ['dept_analytics']);
      assert.equal(viewerPerms.layer1.detailDrilldownScope, 'denied');
      assert.deepEqual(viewerPerms.layer1.allowedDetailDeptIds, []);

      const [adminManifest, analystManifest, viewerManifest] = (await Promise.all([
        fetch(`${baseUrl}/api/datasets/manifest`, {
          headers: { authorization: `Bearer ${admin.accessToken}` },
        }).then((r) => r.json()),
        fetch(`${baseUrl}/api/datasets/manifest`, {
          headers: { authorization: `Bearer ${analyst.accessToken}` },
        }).then((r) => r.json()),
        fetch(`${baseUrl}/api/datasets/manifest`, {
          headers: { authorization: `Bearer ${viewer.accessToken}` },
        }).then((r) => r.json()),
      ])) as [DatasetManifestResponse, DatasetManifestResponse, DatasetManifestResponse];

      for (const m of [adminManifest, analystManifest, viewerManifest]) {
        const cube = m.slices.find((s) => s.name === 'monthly_cube')!;
        assert.ok(cube);
        assert.equal(cube.sha256, sha256Hex(seeded.cubeBytes));
        assert.equal(cube.rowCount, SAMPLE_CUBE.length);
        const cubeRes = await fetch(`${baseUrl}${cube.url}`);
        assert.equal(cubeRes.status, 200);
        assert.deepEqual(await cubeRes.json(), SAMPLE_CUBE);
      }

      assert.deepEqual(
        viewerManifest.slices.map((s) => s.name),
        ['monthly_cube'],
      );
      const viewerForgedLayer2 = signEdgeSliceUrl({
        domainId: DEMO_EXTENSION.domainId,
        dataVersion: 'v1-cbi12',
        artifactPath: 'dwd/active_rows.parquet',
        securityEpoch: 1,
        permHash: viewer.permHash,
        ttlSeconds: 300,
        signingKey: authConfig.edgeSigningSecret,
      });
      assert.equal((await fetch(`${baseUrl}${viewerForgedLayer2.url}`)).status, 403);
      assert.equal(
        (
          await fetch(`${baseUrl}${viewerForgedLayer2.url}`, {
            headers: { authorization: `Bearer ${viewer.accessToken}` },
          })
        ).status,
        403,
      );

      const viewerDrillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${viewer.accessToken}`,
        },
        body: JSON.stringify({ targetKind: 'ledger_row' }),
      });
      assert.equal(viewerDrillRes.status, 403);
      const viewerDrillBody = (await viewerDrillRes.json()) as { code: string; whereSql: string };
      assert.equal(viewerDrillBody.code, 'FORBIDDEN');
      assert.equal(viewerDrillBody.whereSql, '1 = 0');

      const pubDrillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({ targetKind: 'ledger_row', isPublicDashboard: true }),
      });
      assert.equal(pubDrillRes.status, 403);
      assert.equal(((await pubDrillRes.json()) as { code: string }).code, 'PUBLIC_DRILLDOWN_DISABLED');

      const analystDaily = analystManifest.slices.find((s) => s.name === 'current_month_daily')!;
      assert.ok(analystDaily);
      assert.equal(analystDaily.format, 'json');
      assert.equal(analystDaily.rowCount, 1);
      const analystDailyRes = await fetch(`${baseUrl}${analystDaily.url}`);
      assert.equal(analystDailyRes.status, 200);
      const analystDailyBytes = new Uint8Array(await analystDailyRes.arrayBuffer());
      assert.equal(sha256Hex(analystDailyBytes), analystDaily.sha256);
      const analystDailyRows = JSON.parse(Buffer.from(analystDailyBytes).toString('utf-8')) as SyntheticLedgerRow[];
      assert.deepEqual(
        analystDailyRows.map((r) => r.row_id),
        ['R1'],
      );

      const analystParquet = analystManifest.slices.find((s) => s.name === 'latest_day_detail')!;
      assert.ok(analystParquet);
      assert.equal(analystParquet.format, 'parquet');
      assert.equal(analystParquet.rowCount, 1);
      const analystParquetRes = await fetch(`${baseUrl}${analystParquet.url}`);
      assert.equal(analystParquetRes.status, 200);
      const analystParquetBytes = new Uint8Array(await analystParquetRes.arrayBuffer());
      assert.equal(sha256Hex(analystParquetBytes), analystParquet.sha256);
      assert.equal(Buffer.from(analystParquetBytes.subarray(0, 4)).toString('ascii'), 'PAR1');

      const decodedAnalystRows = await pruner.queryParquetRows({
        bytes: analystParquetBytes,
        compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
        limit: 100,
        offset: 0,
      });
      assert.equal(decodedAnalystRows.totalCount, 1);
      assert.deepEqual(
        decodedAnalystRows.rows.map((r) => r.row_id),
        ['R1'],
      );

      const adminParquet = adminManifest.slices.find((s) => s.name === 'latest_day_detail')!;
      assert.equal(adminParquet.rowCount, 4);

      const analystDrill = (await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({
          sliceName: 'latest_day_detail',
          limit: 50,
          offset: 0,
        }),
      }).then((r) => r.json())) as DrilldownResponse;
      assert.equal(analystDrill.ok, true);
      assert.equal(analystDrill.scopeMode, 'scoped');
      assert.equal(analystDrill.totalCount, 1);
      assert.equal(analystDrill.truncated, false);
      assert.deepEqual(
        (analystDrill.rows as SyntheticLedgerRow[]).map((r) => r.row_id),
        ['R1'],
      );

      const adminDrillPage = (await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({
          sliceName: 'latest_day_detail',
          limit: 2,
          offset: 1,
        }),
      }).then((r) => r.json())) as DrilldownResponse;
      assert.equal(adminDrillPage.scopeMode, 'all');
      assert.equal(adminDrillPage.totalCount, 4);
      assert.equal(adminDrillPage.rows.length, 2);
      assert.equal(adminDrillPage.truncated, true);

      const analystJsonDrill = (await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({
          sliceName: 'current_month_daily',
          limit: 50,
          offset: 0,
        }),
      }).then((r) => r.json())) as DrilldownResponse;
      assert.equal(analystJsonDrill.totalCount, 1);
      assert.deepEqual(
        (analystJsonDrill.rows as SyntheticLedgerRow[]).map((r) => r.row_id),
        ['R1'],
      );

      const nonWidenRes = (await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({
          sliceName: 'latest_day_detail',
          plan: {
            kind: 'KIND_CONDITIONAL',
            condition: {
              expression: {
                operator: 'eq',
                operands: [
                  { variable: 'request.resource.attr.owner_dept_id' },
                  { value: 'dept_operations' },
                ],
              },
            },
          },
        }),
      }).then((r) => r.json())) as DrilldownResponse;
      assert.equal(nonWidenRes.ok, true);
      assert.equal(nonWidenRes.totalCount, 0);
      assert.deepEqual(nonWidenRes.rows, []);

      const badColRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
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
                operands: [{ variable: 'request.resource.attr.unlisted_col' }, { value: '1; DROP TABLE x' }],
              },
            },
          },
        }),
      });
      assert.equal(badColRes.status, 400);
      assert.equal(((await badColRes.json()) as { code: string }).code, 'INVALID_DRILLDOWN_FILTER');

      const badKindRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analyst.accessToken}`,
        },
        body: JSON.stringify({ targetKind: 'unknown_kind' }),
      });
      assert.equal(badKindRes.status, 400);
      assert.equal(((await badKindRes.json()) as { code: string }).code, 'INVALID_DRILLDOWN_FILTER');

      const layer1SliceDrillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({ sliceName: 'monthly_cube' }),
      });
      assert.equal(layer1SliceDrillRes.status, 400);
      assert.equal(
        ((await layer1SliceDrillRes.json()) as { code: string }).code,
        'INVALID_DRILLDOWN_FILTER',
      );

      const mismatchSliceDrillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${admin.accessToken}`,
        },
        body: JSON.stringify({ sliceName: 'latest_day_detail', targetKind: 'monthly_cube' }),
      });
      assert.equal(mismatchSliceDrillRes.status, 400);
      assert.equal(
        ((await mismatchSliceDrillRes.json()) as { code: string }).code,
        'INVALID_DRILLDOWN_FILTER',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('Fails closed with 503 SLICE_PRUNER_UNAVAILABLE when Parquet Layer 2 slice needs pruning without slicePruner', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi12-no-pruner-'));
    const store = new InMemoryControlPlaneStore();
    await seedLakeFiles(lakeRoot, true);
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    });

    const server = createPlatformServer({
      domainExtension: DEMO_EXTENSION,
      lakeRoot,
      auth: { config: authConfig },
      controlPlane: { store },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      });
      assert.equal(manifestRes.status, 503);
      assert.equal(((await manifestRes.json()) as { code: string }).code, 'SLICE_PRUNER_UNAVAILABLE');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('3-valued NOT(NULL) JS-vs-Parquet differential parity and shared-artifact whereHash cache isolation', async () => {
    const pruner = createDuckDbNodeSlicePruner();
    const nullableRows = [
      ...SAMPLE_LEDGER_ROWS,
      {
        row_id: 'R6_NULL',
        attribution_dept: 'dept_analytics',
        project_code: 'PRJ-NULL',
        biz_date: '2026-11-30',
        amount: 333,
        is_restricted: null as unknown as boolean,
        is_synthetic: true,
      },
    ] as SyntheticLedgerRow[];

    const denyNullablePlan: CerbosPlanInput = {
      kind: 'KIND_CONDITIONAL',
      condition: {
        expression: {
          operator: 'and',
          operands: [
            {
              expression: {
                operator: 'eq',
                operands: [{ variable: 'request.resource.attr.is_synthetic' }, { value: true }],
              },
            },
            {
              expression: {
                operator: 'not',
                operands: [
                  {
                    expression: {
                      operator: 'eq',
                      operands: [
                        { variable: 'request.resource.attr.is_restricted' },
                        { value: true },
                      ],
                    },
                  },
                ],
              },
            },
            {
              expression: {
                operator: 'or',
                operands: [
                  {
                    expression: {
                      operator: 'in',
                      operands: [
                        { variable: 'request.resource.attr.owner_dept_id' },
                        { value: ['dept_analytics'] },
                      ],
                    },
                  },
                  {
                    expression: {
                      operator: 'eq',
                      operands: [
                        { variable: 'request.resource.attr.user_id' },
                        { value: 'usr_synth_analyst' },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    };

    const parquetBytes = await createRealParquetBuffer(nullableRows);
    const compiled = compileCerbosPlanToDuckDbWhere(
      denyNullablePlan,
      'ledger_row',
      DEMO_WHITELISTS,
    );
    const duckRes = await pruner.queryParquetRows({
      bytes: parquetBytes,
      compiledWhere: compiled,
      limit: 50,
      offset: 0,
    });
    const jsRes = filterRowsByCerbosPlan(
      denyNullablePlan,
      'ledger_row',
      DEMO_WHITELISTS,
      nullableRows,
    );

    assert.deepEqual(
      jsRes.map((r) => r.row_id),
      duckRes.rows.map((r) => r.row_id),
    );
    assert.deepEqual(
      jsRes.map((r) => r.row_id),
      ['R1'],
    );

    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi12-shared-cache-'));
    const store = new InMemoryControlPlaneStore();
    await seedLakeFiles(lakeRoot, false);
    const sharedExt: ApiDomainExtension = {
      ...DEMO_EXTENSION,
      slices: [
        ...DEMO_EXTENSION.slices!,
        {
          name: 'peer_shared_detail',
          lakeArtifact: 'dwd/active_rows.json',
          wave: 2,
          layer: 'layer2_row',
          cerbosResource: 'bi_dashboard',
          cerbosAction: 'view_detail',
          targetKind: 'ledger_row',
          orderBy: ['biz_date DESC'],
        },
      ],
    };
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      COOKIE_SECURE: 'false',
    });
    const server = createPlatformServer({
      domainExtension: sharedExt,
      lakeRoot,
      slicePruner: pruner,
      auth: { config: authConfig },
      controlPlane: { store },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const analyst = await loginMock(baseUrl, 'synth-analyst');
      const m1 = (await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${analyst.accessToken}` },
      }).then((r) => r.json())) as DatasetManifestResponse;
      const s1 = m1.slices.find((s) => s.name === 'latest_day_detail')!;
      assert.equal(s1.rowCount, 1);
      const fetched1 = await fetch(`${baseUrl}${s1.url}`);
      assert.equal(fetched1.status, 200);
      assert.equal(((await fetched1.json()) as SyntheticLedgerRow[]).length, 1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('Tier 1 property test (seed 0x51a9c120, 220 trials): Layer 1 invariant & zero unauthorized row leakage', async () => {
    const SEED = 0x51a9c120;
    const TRIALS = 220;
    const rand = createPrng(SEED);
    const depts = ['dept_analytics', 'dept_operations', 'dept_platform'] as const;
    const engine = new LocalCerbosPolicyEngine([
      ...DEFAULT_PLATFORM_POLICIES,
      ...DEMO_POLICIES.policies,
    ]);
    const authorizer = new TwoLayerAuthorizer(engine);

    for (let trial = 0; trial < TRIALS; trial += 1) {
      const isAdmin = rand() > 0.75;
      const allowDrilldown = rand() > 0.25;
      const allowRestricted = rand() > 0.6;
      const principalSynthetic = rand() > 0.15;
      const allowedDepts = isAdmin
        ? ['*']
        : depts.filter(() => rand() > 0.45);

      const principal: CerbosPrincipal = {
        id: `usr_pbt_${trial}`,
        roles: [isAdmin ? 'platform_admin' : 'platform_user'],
        attr: {
          status: 'active',
          env: 'dev',
          is_synthetic: principalSynthetic,
          primary_dept_id: allowedDepts[0] ?? 'dept_none',
          dept_ids: allowedDepts,
          ancestor_dept_ids: ['dept_root'],
          allowed_dept_ids: allowedDepts,
          allowed_agg_dept_ids: ['*'],
          allowed_menus: ['overview'],
          delegated_user_ids: [],
          allowed_project_ids: [],
          allow_detail_drilldown: allowDrilldown,
          perm_version: 1,
          security_epoch: 1,
          custom: allowRestricted ? { allow_restricted: true } : {},
        },
      };

      const rows: SyntheticLedgerRow[] = Array.from({ length: 12 }, (_, idx) => {
        const restrictedRoll = rand();
        return {
          row_id: `T${trial}_${idx}`,
          attribution_dept: depts[Math.floor(rand() * depts.length)]!,
          project_code: `PRJ-${idx}`,
          biz_date: '2026-11-30',
          amount: Math.floor(rand() * 1000) + 1,
          is_restricted: (
            restrictedRoll > 0.7
              ? true
              : restrictedRoll > 0.2
                ? false
                : null
          ) as unknown as boolean,
          is_synthetic: rand() > 0.25,
        };
      });

      const targetDept = depts[Math.floor(rand() * depts.length)]!;
      const clientPlan: CerbosPlanInput =
        rand() > 0.5
          ? { kind: 'KIND_ALWAYS_ALLOWED' }
          : {
              kind: 'KIND_CONDITIONAL',
              condition: {
                expression: {
                  operator: 'eq',
                  operands: [
                    { variable: 'request.resource.attr.owner_dept_id' },
                    { value: targetDept },
                  ],
                },
              },
            };

      const manifestAuthz = await authorizer.evaluateManifestAuthz(
        principal,
        DEMO_EXTENSION.slices!,
        DEMO_WHITELISTS,
        DEMO_POLICIES.defaultMenus,
      );
      const layer1Cube = manifestAuthz.slices.find((s) => s.name === 'monthly_cube')!;
      assert.equal(layer1Cube.allowed, true);
      assert.equal(layer1Cube.compiledWhere.sql, '1 = 1');

      const drillAuthz = await authorizer.evaluateDrilldownAuthz(
        principal,
        'ledger_row',
        DEMO_WHITELISTS,
        { clientPlan },
      );

      const combinedPlan = intersectCerbosPlans(drillAuthz.plan, clientPlan);
      const outputRows = drillAuthz.allowed
        ? filterRowsByCerbosPlan(combinedPlan, 'ledger_row', DEMO_WHITELISTS, rows)
        : [];

      const expectedRows = rows.filter((row) => {
        if (!allowDrilldown && !isAdmin) {
          return false;
        }
        if (row.is_synthetic !== principalSynthetic) {
          return false;
        }
        if (!isAdmin && !allowRestricted && row.is_restricted !== false) {
          return false;
        }
        if (!isAdmin && !allowedDepts.includes(row.attribution_dept)) {
          return false;
        }
        if (clientPlan.kind === 'KIND_CONDITIONAL' && row.attribution_dept !== targetDept) {
          return false;
        }
        return true;
      });

      assert.deepEqual(
        outputRows.map((r) => r.row_id),
        expectedRows.map((r) => r.row_id),
      );
    }
  });
});
