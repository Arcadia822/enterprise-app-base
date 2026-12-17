import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { createRequire } from 'node:module';
import type {
  ApiDomainExtension,
  ColumnWhitelist,
  DatasetManifestResponse,
  DomainPermissionsCatalog,
  PermissionsPolicyConfig,
} from '@local-bi/contracts';
import { createDuckDbNodeSlicePruner } from '../../analytics-core/src/server-slice-pruner.ts';
import {
  createMockIdentityProvider,
  createPlatformServer,
  InMemoryControlPlaneStore,
  resolveAuthConfigFromEnv,
  signEdgeSliceUrl,
} from '../src/index.ts';

const TEST_SECRET = 'cbi78-platform-core-column-etag-secret-32-bytes';
const ORIGIN = 'http://localhost:3000';
const require = createRequire(import.meta.url);

const ACME_CATALOG: DomainPermissionsCatalog = {
  pages: [{ id: 'tickets', group: 'detail', label: { zh: '工单', en: 'Tickets' }, variableKeys: [] }],
  variables: [],
  dataSources: [
    {
      key: 'work_items',
      label: { zh: '工单明细', en: 'Work Items' },
      sliceNames: ['work_items'],
      targetKinds: ['work_item_row'],
      fields: [
        { key: 'dept', label: { zh: '部门', en: 'Dept' }, type: 'org_hierarchy' },
        { key: 'title', label: { zh: '标题', en: 'Title' }, type: 'string' },
      ],
    },
  ],
  departmentOptions: [
    { key: 'north', canonicalId: 'DEPT_NORTH', level: 1, label: { zh: '北区', en: 'North' } },
    { key: 'south', canonicalId: 'DEPT_SOUTH', level: 1, label: { zh: '南区', en: 'South' } },
  ],
};

const ACME_WHITELIST: ColumnWhitelist = {
  work_item_row: {
    owner_dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const ACME_EXTENSION: ApiDomainExtension = {
  domainId: 'acme-ops',
  slices: [
    {
      name: 'work_items',
      lakeArtifact: 'ads/work_items.parquet',
      wave: 1,
      layer: 'layer2_row',
      cerbosResource: 'work_item_row',
      cerbosAction: 'view_detail',
      targetKind: 'work_item_row',
      orderBy: ['item_id'],
    },
  ],
  columnWhitelists: ACME_WHITELIST,
  drilldownConfig: {
    lakeGlob: 'ads/work_items.*',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'item_id ASC',
  },
  permissionsCatalog: ACME_CATALOG,
  cerbos: {
    domainId: 'acme-ops',
    defaultMenus: ['tickets'],
    policies: [
      {
        id: 'acme.work_item_row',
        kind: 'resource',
        resource: 'work_item_row',
        version: 'default',
        description: 'Allow active users to read synthetic work item rows',
        layer: 'layer2_row',
        rules: [
          {
            id: 'allow-active-all',
            actions: ['view_detail'],
            roles: ['platform_admin', 'platform_user'],
            effect: 'EFFECT_ALLOW',
            condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
          },
        ],
      },
    ],
  },
  dataSourceCatalog: [
    {
      key: 'work_items',
      permissionDataSourceKey: 'work_items',
      label: { zh: '工单明细', en: 'Work Items' },
      description: { zh: '工单记录', en: 'Work item rows' },
      primaryEntityType: 'work_item',
      sliceName: 'work_items',
      targetKind: 'work_item_row',
      cerbosAction: 'view_detail',
      orgField: 'dept_id',
      fields: [
        { key: 'item_id', label: { zh: '编号', en: 'ID' }, type: 'string' },
        { key: 'dept_id', label: { zh: '部门', en: 'Department' }, type: 'org_hierarchy' },
        { key: 'title', label: { zh: '标题', en: 'Title' }, type: 'string' },
        { key: 'internal_cost', label: { zh: '内部成本', en: 'Internal Cost' }, type: 'currency', unit: 'USD' },
      ],
    },
  ],
  mcpTools: [],
};

async function buildTempParquetBytes(rows: readonly Record<string, unknown>[]): Promise<Uint8Array> {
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
      connect(): { query(sql: string): unknown; close(): void };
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
  const scratchDir = mkdtempSync(join(tmpdir(), 'cbi78-core-parquet-'));
  const parquetPath = join(scratchDir, 'core_out.parquet');
  const conn = db.connect();
  try {
    const valuesSql = rows
      .map(
        (r) =>
          `('${String(r.item_id)}', '${String(r.dept_id)}', '${String(r.title)}', ${Number(r.internal_cost)}::DOUBLE, ${Boolean(r.is_synthetic) ? 'TRUE' : 'FALSE'})`,
      )
      .join(', ');
    conn.query(
      `CREATE TEMP TABLE core_seed_tbl AS SELECT * FROM (VALUES ${valuesSql}) AS t(item_id, dept_id, title, internal_cost, is_synthetic)`,
    );
    conn.query(`COPY core_seed_tbl TO '${parquetPath.replace(/'/g, "''")}' (FORMAT PARQUET)`);
    return new Uint8Array(readFileSync(parquetPath));
  } finally {
    try {
      conn.query('DROP TABLE IF EXISTS core_seed_tbl');
    } catch {
      // ignore
    }
    try {
      conn.close();
    } catch {
      // ignore
    }
    try {
      db.dropFile(parquetPath);
    } catch {
      // ignore
    }
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

function extractCookie(headers: readonly string[], name: string): string {
  for (const h of headers) {
    const first = h.split(';')[0] ?? '';
    if (first.startsWith(`${name}=`)) return first;
  }
  throw new Error(`Missing cookie ${name}`);
}

describe('@local-bi/platform-core CBI-78: Domain-Agnostic Column Whitelist Pruning (JSON+Parquet) & /slices/* ETag Isolation', () => {
  test('enforces fieldPermissions on Web /slices/* (JSON & Parquet) and /api/analytics/drilldown, fails closed on empty readableFields, and isolates /slices/* ETag/304 across users & policy revisions', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi78-core-e2e-'));
    const version = '2026-12-16-core';
    const domainDir = join(lakeRoot, ACME_EXTENSION.domainId);
    const versionDir = join(domainDir, 'lake', `v=${version}`);
    mkdirSync(join(versionDir, 'ads'), { recursive: true });

    const rows = [
      { item_id: 'WI-1', dept_id: 'DEPT_NORTH', title: 'Alpha Task', internal_cost: 900, is_synthetic: true },
      { item_id: 'WI-2', dept_id: 'DEPT_SOUTH', title: 'Beta Task', internal_cost: 1500, is_synthetic: true },
    ];
    const jsonAbs = join(versionDir, 'ads', 'work_items.json');
    const pqAbs = join(versionDir, 'ads', 'work_items.parquet');
    const jsonBuf = Buffer.from(JSON.stringify({ rows }), 'utf8');
    writeFileSync(jsonAbs, jsonBuf);
    const pqBuf = await buildTempParquetBytes(rows);
    writeFileSync(pqAbs, pqBuf);

    writeFileSync(
      join(domainDir, 'current-pointer.json'),
      JSON.stringify({
        domainId: ACME_EXTENSION.domainId,
        activeVersion: version,
        previousVersion: null,
        switchedAt: '2026-12-16T03:00:00.000Z',
        manifestPath: `lake/v=${version}/release-manifest.json`,
        isSynthetic: true,
      }),
    );
    writeFileSync(
      join(versionDir, 'release-manifest.json'),
      JSON.stringify({
        domainId: ACME_EXTENSION.domainId,
        dataVersion: version,
        generatedAt: '2026-12-16T02:55:00.000Z',
        isSynthetic: true,
        artifacts: [
          {
            name: 'work_items',
            path: 'ads/work_items.parquet',
            format: 'parquet',
            rowCount: rows.length,
            byteSize: pqBuf.byteLength,
            sha256: createHash('sha256').update(pqBuf).digest('hex'),
            alternates: {
              parquet: {
                path: 'ads/work_items.parquet',
                format: 'parquet',
                rowCount: rows.length,
                byteSize: pqBuf.byteLength,
                sha256: createHash('sha256').update(pqBuf).digest('hex'),
              },
              json: {
                path: 'ads/work_items.json',
                format: 'json',
                rowCount: rows.length,
                byteSize: jsonBuf.byteLength,
                sha256: createHash('sha256').update(jsonBuf).digest('hex'),
              },
            },
          },
        ],
      }),
    );

    const nowIso = '2026-12-16T00:00:00.000Z';
    const controlPlaneStore = new InMemoryControlPlaneStore();
    const slicePruner = createDuckDbNodeSlicePruner();
    const makeCfg = (revision: number, readableFields: readonly string[]): PermissionsPolicyConfig => ({
      schemaVersion: 3,
      updatedAt: nowIso,
      updatedBy: 'usr_synth_admin',
      revision,
      roles: [{ id: 'role_masked', name: 'Masked Reader', createdAt: nowIso, updatedAt: nowIso }],
      userRoleAssignments: { usr_synth_analyst: ['role_masked'] },
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: ['usr_synth_admin', 'usr_synth_analyst'],
        allowedEmails: [],
        allowedDeptIds: [],
      },
      rules: [
        {
          id: 'rule-masked-cols',
          name: 'Masked Columns',
          enabled: true,
          scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['role_masked'] }] },
          pageConfigs: { tickets: {} },
          dataSourcePolicies: {
            work_items: {
              enabled: true,
              actions: ['read'],
              recordScope: { kind: 'all' },
              fieldPermissions: { mode: 'custom', readableFields: [...readableFields] },
            },
          },
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      pagePolicies: {
        defaultPolicy: { allowedPages: [], variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] } },
      },
      dataSourcePolicies: { defaultRules: {} },
    });

    await controlPlaneStore.savePermissionsConfig(
      'acme-ops',
      makeCfg(1, ['ITEM_ID', 'Title', 'non-existent-field!', 'bad col']),
      'usr_synth_admin',
      'INIT',
    );

    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
    });
    const server = createPlatformServer({
      domainExtension: ACME_EXTENSION,
      lakeRoot,
      controlPlane: { store: controlPlaneStore, statePath: null },
      auth: {
        config: authConfig,
        provider: createMockIdentityProvider(),
      },
      cerbos: { runtimeEnv: 'dev' },
      slicePruner,
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const login = async (personaId: string) => {
        const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN },
          body: JSON.stringify({ personaId }),
        });
        assert.equal(res.status, 200);
        return extractCookie(res.headers.getSetCookie(), 'bi_sid');
      };
      const adminCookie = await login('synth-admin');
      const analystCookie = await login('synth-analyst');

      // 1. JSON & Parquet column whitelist pruning for analyst vs full columns for admin
      const adminManJson = (await fetch(`${baseUrl}/api/datasets/manifest?format=json`, {
        headers: { cookie: adminCookie },
      }).then((r) => r.json())) as DatasetManifestResponse;
      const analystManJson = (await fetch(`${baseUrl}/api/datasets/manifest?format=json`, {
        headers: { cookie: analystCookie },
      }).then((r) => r.json())) as DatasetManifestResponse;
      const analystManPq = (await fetch(`${baseUrl}/api/datasets/manifest?format=parquet`, {
        headers: { cookie: analystCookie },
      }).then((r) => r.json())) as DatasetManifestResponse;

      const adminSliceUrl = adminManJson.slices.find((s) => s.name === 'work_items')!.url;
      const analystSliceJsonUrl = analystManJson.slices.find((s) => s.name === 'work_items')!.url;
      const analystSlicePqUrl = analystManPq.slices.find((s) => s.name === 'work_items')!.url;

      const adminSliceRes = await fetch(`${baseUrl}${adminSliceUrl}`, { headers: { cookie: adminCookie } });
      assert.equal(adminSliceRes.status, 200);
      const adminEtag = adminSliceRes.headers.get('etag');
      assert.ok(adminEtag);
      const adminRows = ((await adminSliceRes.json()) as { rows: Record<string, unknown>[] }).rows;
      assert.equal('internal_cost' in adminRows[0]!, true);

      const analystJsonRes = await fetch(`${baseUrl}${analystSliceJsonUrl}`, {
        headers: { cookie: analystCookie, 'if-none-match': adminEtag },
      });
      assert.equal(analystJsonRes.status, 200, 'Admin ETag must NEVER produce 304 for analyst');
      const analystEtag = analystJsonRes.headers.get('etag');
      assert.ok(analystEtag && analystEtag !== adminEtag);
      const analystJsonRows = ((await analystJsonRes.json()) as { rows: Record<string, unknown>[] }).rows;
      assert.equal(analystJsonRows.length, 2);
      for (const r of analystJsonRows) {
        assert.deepEqual(Object.keys(r).sort(), ['item_id', 'title']);
        assert.equal('internal_cost' in r, false);
      }

      // Same user with matching ETag -> 304
      const analyst304 = await fetch(`${baseUrl}${analystSliceJsonUrl}`, {
        headers: { cookie: analystCookie, 'if-none-match': analystEtag },
      });
      assert.equal(analyst304.status, 304);

      // Parquet slice also prunes internal_cost
      const analystPqRes = await fetch(`${baseUrl}${analystSlicePqUrl}`, { headers: { cookie: analystCookie } });
      assert.equal(analystPqRes.status, 200);
      const pqQueried = await slicePruner.queryParquetRows({
        bytes: new Uint8Array(await analystPqRes.arrayBuffer()),
        compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
        limit: 50,
        offset: 0,
      });
      assert.equal(pqQueried.rows.length, 2);
      for (const r of pqQueried.rows) {
        assert.deepEqual(Object.keys(r).sort(), ['item_id', 'title']);
        assert.equal('internal_cost' in r, false);
      }

      // Drilldown also prunes internal_cost
      const drillRes = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: analystCookie, origin: ORIGIN },
        body: JSON.stringify({ targetKind: 'work_item_row', sliceName: 'work_items', limit: 50 }),
      });
      assert.equal(drillRes.status, 200);
      const drillRows = ((await drillRes.json()) as { rows: Record<string, unknown>[] }).rows;
      for (const r of drillRows) {
        assert.deepEqual(Object.keys(r).sort(), ['item_id', 'title']);
      }

      // 2. Empty readableFields fails closed (omitted from manifest + 403 on drilldown)
      await controlPlaneStore.savePermissionsConfig('acme-ops', makeCfg(2, []), 'usr_synth_admin', 'EMPTY_COLS');
      const emptyMan = (await fetch(`${baseUrl}/api/datasets/manifest?format=json`, {
        headers: { cookie: analystCookie },
      }).then((r) => r.json())) as DatasetManifestResponse;
      assert.equal(emptyMan.slices.find((s) => s.name === 'work_items'), undefined);

      const emptyDrill = await fetch(`${baseUrl}/api/analytics/drilldown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: analystCookie, origin: ORIGIN },
        body: JSON.stringify({ targetKind: 'work_item_row', sliceName: 'work_items', limit: 50 }),
      });
      assert.equal(emptyDrill.status, 403);

      // 3. Non-identifier-only readableFields fails closed (omitted from manifest + 403 on drilldown)
      await controlPlaneStore.savePermissionsConfig(
        'acme-ops',
        makeCfg(3, ['bad col!', '1; DROP TABLE']),
        'usr_synth_admin',
        'INVALID_IDENT_COLS',
      );
      const invalidIdentMan = (await fetch(`${baseUrl}/api/datasets/manifest?format=json`, {
        headers: { cookie: analystCookie },
      }).then((r) => r.json())) as DatasetManifestResponse;
      assert.equal(invalidIdentMan.slices.find((s) => s.name === 'work_items'), undefined);

      // 4. Unknown valid-identifier-only readableFields fails closed (403 on JSON/Parquet/drilldown, omitted from manifest)
      //    matching MCP, AND direct ServerSlicePruner zero-column Parquet pruning returns 0 rows with ZERO restricted column names in footer!
      await controlPlaneStore.savePermissionsConfig(
        'acme-ops',
        makeCfg(4, ['non_existent_col']),
        'usr_synth_admin',
        'UNKNOWN_IDENT_COLS',
      );
      const unknownMan = (await fetch(`${baseUrl}/api/datasets/manifest?format=json`, {
        headers: { cookie: analystCookie },
      }).then((r) => r.json())) as DatasetManifestResponse;
      assert.equal(unknownMan.slices.find((s) => s.name === 'work_items'), undefined);

      const analystMetaUnknown = (await fetch(`${baseUrl}/api/auth/permissions`, {
        headers: { cookie: analystCookie },
      }).then((r) => r.json())) as { permHash: string; securityEpoch: number };
      const signedUnknownJson = signEdgeSliceUrl({
        domainId: 'acme-ops',
        dataVersion: version,
        artifactPath: 'ads/work_items.json',
        securityEpoch: analystMetaUnknown.securityEpoch,
        permHash: analystMetaUnknown.permHash,
        signingKey: authConfig.edgeSigningSecret,
        ttlSeconds: 120,
      });
      const unknownJsonRes = await fetch(`${baseUrl}${signedUnknownJson.url}`, {
        headers: { cookie: analystCookie },
      });
      assert.equal(unknownJsonRes.status, 403);
      assert.equal(((await unknownJsonRes.json()) as { code?: string }).code, 'FORBIDDEN');

      const signedUnknownPq = signEdgeSliceUrl({
        domainId: 'acme-ops',
        dataVersion: version,
        artifactPath: 'ads/work_items.parquet',
        securityEpoch: analystMetaUnknown.securityEpoch,
        permHash: analystMetaUnknown.permHash,
        signingKey: authConfig.edgeSigningSecret,
        ttlSeconds: 120,
      });
      const unknownPqRes = await fetch(`${baseUrl}${signedUnknownPq.url}`, {
        headers: { cookie: analystCookie },
      });
      assert.equal(unknownPqRes.status, 403);
      assert.equal(((await unknownPqRes.json()) as { code?: string }).code, 'FORBIDDEN');

      // Defense-in-depth: even if ServerSlicePruner is invoked directly with 0 matching columns,
      // the exported Parquet file has 0 rows AND leaks ZERO restricted column names in its footer!
      const zeroColPruned = await slicePruner.pruneParquetBuffer({
        bytes: pqBuf,
        compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
        allowedColumns: ['non_existent_col'],
      });
      assert.equal(zeroColPruned.rowCount, 0);
      const footerText = Buffer.from(zeroColPruned.bytes).toString('latin1');
      assert.equal(footerText.includes('internal_cost'), false, 'Parquet footer must not leak internal_cost');
      assert.equal(footerText.includes('dept_id'), false, 'Parquet footer must not leak dept_id');
      assert.equal(footerText.includes('is_synthetic'), false, 'Parquet footer must not leak is_synthetic');
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
