import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  ApiDomainExtension,
  CerbosPrincipal,
  DomainPermissionsCatalog,
  DomainSqlExecutor,
  EffectiveDataSourcePermission,
  McpStarterDataSourceDescriptor,
  PermissionsPolicyConfig,
} from '@local-bi/contracts';
import {
  applyDomainTripleMigrations,
  assertDomainSqlAllowed,
  compileCerbosPlanToDuckDbWhere,
  ControlPlaneReleasePointerAdapter,
  createDefaultPermissionsConfig,
  createOidcIdentityProvider,
  createPlatformRequestHandler,
  DomainDbAccessDeniedError,
  FileReleasePointerStore,
  GUEST_USER_ID,
  InMemoryControlPlaneStore,
  InMemoryObjectStorageAdapter,
  InMemoryOrgDirectoryStore,
  isGuestSession,
  loadDomainTripleMigrations,
  PostgresControlPlaneStore,
  resolveAllowedColumnsForSlice,
  resolveAuthConfigFromEnv,
  verifySameOriginPost,
} from '../src/index.ts';
import * as guestSessionMod from '../src/auth/guest-session.ts';
import {
  splitSqlStatementsForDomainMigration,
  type TransactionalDomainSqlExecutor,
} from '../src/data/triple-migrations.ts';
import { readJsonBody, UnsupportedMediaTypeError } from '../src/server/http-helpers.ts';
import { createPlatformServerRuntime } from '../src/server/runtime.ts';
import { matchesKeywordFilter, slimDirectoryUserItem } from '../src/server/sanitizers.ts';
import { createVercelHandler, restoreVercelRequestUrl } from '../../../apps/api/src/vercel-handler.ts';
import { discoverApiDomainManifests } from '../../../apps/api/src/domain-registry.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../../..');
const TEST_SECRET = 'wavec-p2-auth-regression-secret-at-least-32-bytes!';
const ORIGIN = 'http://127.0.0.1:3000';

const bi = (text: string) => ({ zh: text, en: text });

function createMockJsonReq(
  bodyText: string,
  headers: Record<string, string | string[] | undefined>,
): IncomingMessage {
  const stream = Readable.from(bodyText.length > 0 ? [Buffer.from(bodyText, 'utf-8')] : []);
  return Object.assign(stream, { headers }) as unknown as IncomingMessage;
}

function makePrincipal(
  id = 'usr_member_1',
  roles: readonly ('platform_admin' | 'platform_user')[] = ['platform_user'],
): CerbosPrincipal {
  return {
    id,
    roles,
    attr: {
      env: 'ops-staging',
      status: 'active',
      is_synthetic: true,
      primary_dept_id: 'DEPT_A',
      dept_ids: ['DEPT_A'],
      ancestor_dept_ids: ['DEPT_A'],
      allowed_dept_ids: ['DEPT_A'],
      allowed_agg_dept_ids: ['DEPT_A'],
      allowed_menus: ['overview'],
      allowed_project_ids: [],
      delegated_user_ids: [],
      allow_detail_drilldown: true,
      detail_drilldown_scope: 'scoped',
      security_epoch: 1,
      perm_version: 1,
      perm_hash: 'ph-test',
      custom: {},
    },
  };
}

function extractCookiePair(setCookies: readonly string[], name: string): string {
  const prefix = `${name}=`;
  const match = setCookies.find((c) => c.startsWith(prefix));
  assert.ok(match, `Missing Set-Cookie ${name}`);
  return match.split(';', 1)[0]!;
}

async function startTestServer(
  handler: ReturnType<typeof createPlatformRequestHandler>,
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: async () => {
      await new Promise<void>((res) => server.close(() => res()));
      await handler.close?.();
    },
  };
}

function createSampleExtension(): ApiDomainExtension {
  return {
    domainId: 'wavec-p2-test',
    slices: [
      {
        name: 'summary_cube',
        lakeArtifact: 'ads/summary_cube.json',
        wave: 1,
        layer: 'layer1_summary',
        cerbosResource: 'agg_cube',
        cerbosAction: 'view_agg_cube',
        targetKind: 'agg_cube',
        orderBy: ['biz_month'],
      },
    ],
    columnWhitelists: {
      agg_cube: {
        biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
        dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
        is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
      },
    },
    permissionsCatalog: {
      pages: [
        { id: 'overview', group: 'overview', label: bi('Overview'), alwaysIncluded: true },
        { id: 'reports', group: 'overview', label: bi('Reports') },
      ],
      departmentOptions: [
        { key: 'dept_eng', canonicalId: 'dept_eng', level: 1, label: bi('Engineering'), aliases: ['DEPT_ENG', 'eng-bu'] },
        { key: 'dept_eng_sub', canonicalId: 'dept_eng_sub', level: 2, label: bi('Core Platform'), parentKey: 'dept_eng', aliases: ['DEPT_ENG_SUB'] },
      ],
      dataSources: [
        {
          key: 'records',
          label: bi('Records'),
          sliceNames: ['summary_cube'],
          targetKinds: ['agg_cube'],
          fields: [
            { key: 'biz_month', label: bi('Month'), type: 'string' },
            { key: 'dept_id', label: bi('Department'), type: 'org_hierarchy' },
          ],
        },
      ],
    },
    reportSnapshotProvider: {
      async computeSnapshot(ctx) {
        return {
          domainId: ctx.domainId,
          dataVersion: ctx.dataVersion,
          publishedAt: ctx.publishedAt,
          capturedAt: '2026-12-20T00:00:00.000Z',
          scopeSummary: { zh: '测试摘要', en: 'Test summary' },
          sourcesQueried: ['summary_cube'],
          rowCounts: { summary_cube: 1 },
          metrics: [],
          kpis: [],
          sections: [],
          anomalies: [],
          highlights: [],
        };
      },
    },
  };
}

describe('BASE-WAVEC-P2-AUTH regression suite (CARBON-S2-008/009/010/014/016/017/018/019/022/024/026)', () => {
  test('CARBON-S2-008 & CARBON-S2-009: shared-slice intersection, _search_doc exclusion, structural column preservation, catalog legacyKeys, and explicit denial precedence', () => {
    const mcpCatalog: Array<
      McpStarterDataSourceDescriptor & { readonly structuralColumns?: readonly string[] }
    > = [
      {
        key: 'expenses',
        permissionDataSourceKey: 'expenses',
        label: bi('Expenses'),
        description: bi('Operating expenses'),
        primaryEntityType: 'expense',
        sliceName: 'expenses_ledger',
        additionalSliceNames: ['shared_ledger'],
        sliceFieldExclusionMap: {
          dwd_expense_fact: {
            amount: ['amount_cny', 'operating_cost_cny'],
            operator: ['operator_name'],
          },
        },
        targetKind: 'ledger_row',
        structuralColumns: ['approval_kind', 'status_kind'],
        fields: [
          { key: 'record_id', label: bi('ID'), type: 'string' },
          {
            key: 'dept_name',
            aliases: ['attribution_dept'],
            orgSubNodeField: 'sub_dept_name',
            orgPathField: 'dept_path',
            label: bi('Dept'),
            type: 'org_hierarchy',
          },
          { key: 'amount', label: bi('Amount'), type: 'currency' },
          { key: 'operator', label: bi('Operator'), type: 'user' },
        ],
      },
      {
        key: 'labor_cost',
        permissionDataSourceKey: 'labor_cost',
        label: bi('Labor Cost'),
        description: bi('Payroll cost'),
        primaryEntityType: 'labor',
        sliceName: 'shared_ledger',
        sliceFieldExclusionMap: {
          dwd_expense_fact: {
            amount: ['amount_cny', 'labor_salary_cny'],
            operator: ['operator_name'],
          },
        },
        targetKind: 'ledger_row',
        fields: [
          { key: 'record_id', label: bi('ID'), type: 'string' },
          { key: 'amount', label: bi('Amount'), type: 'currency' },
          { key: 'operator', label: bi('Operator'), type: 'user' },
        ],
      },
      {
        key: 'hooked_labor_summary',
        permissionDataSourceKey: 'labor_cost',
        label: bi('Hooked Summary'),
        description: bi('Summary with filterAllowedFields hook'),
        primaryEntityType: 'summary',
        sliceName: 'hooked_cube',
        fields: [
          { key: 'month', label: bi('Month'), type: 'string' },
          { key: 'exp_labor', label: bi('Labor'), type: 'currency' },
        ],
        filterAllowedFields: (fields) => fields.filter((f) => f.key !== 'exp_labor'),
      },
    ];

    const catalog: DomainPermissionsCatalog = {
      pages: [{ id: 'overview', group: 'overview', label: bi('Overview') }],
      departmentOptions: [],
      dataSources: [
        {
          key: 'expenses',
          label: bi('Expenses'),
          sliceNames: ['expenses_ledger', 'shared_ledger', 'dwd_expense_fact'],
          targetKinds: ['ledger_row'],
          fields: [
            { key: 'record_id', label: bi('ID'), type: 'string' },
            { key: 'dept', legacyKeys: ['dept_name', 'attribution_dept'], label: bi('Dept'), type: 'org_hierarchy' },
            { key: 'amount', label: bi('Amount'), type: 'number' },
            { key: 'operator', label: bi('Operator'), type: 'string' },
          ],
        },
        {
          key: 'labor_cost',
          label: bi('Labor Cost'),
          sliceNames: ['shared_ledger', 'dwd_expense_fact', 'hooked_cube'],
          targetKinds: ['ledger_row'],
          fields: [
            { key: 'record_id', label: bi('ID'), type: 'string' },
            { key: 'amount', label: bi('Amount'), type: 'number' },
            { key: 'operator', label: bi('Operator'), type: 'string' },
          ],
        },
      ],
    };

    const allPerm: EffectiveDataSourcePermission = {
      allowed: true,
      mode: 'all',
      allowedValues: ['*'],
      fieldPermissions: { mode: 'all' },
    };
    const customPerm = (readableFields: string[]): EffectiveDataSourcePermission => ({
      allowed: true,
      mode: 'all',
      allowedValues: ['*'],
      fieldPermissions: { mode: 'custom', readableFields },
    });
    const deniedPerm: EffectiveDataSourcePermission = {
      allowed: false,
      mode: 'denied',
      allowedValues: [],
    };

    // 1. Shared sliceFieldExclusionMap: expenses=all, labor_cost=custom(record_id) MUST exclude shared amount_cny, operator_name, labor_salary_cny AND _search_doc
    const dwdMixed = resolveAllowedColumnsForSlice(
      { expenses: allPerm, labor_cost: customPerm(['record_id']) },
      { sliceName: 'dwd_expense_fact', catalog, dataSourceCatalog: mcpCatalog, principal: makePrincipal() },
    );
    assert.equal(dwdMixed.restricted, true);
    assert.equal(dwdMixed.denied, false);
    assert.deepEqual(
      [...(dwdMixed.excludedColumns ?? [])].sort(),
      ['_search_doc', 'amount_cny', 'labor_salary_cny', 'operator_name'],
    );

    // 2. Same-schema shared slice (`shared_ledger`): expenses=all + labor_cost=custom(['record_id']) MUST NOT bypass labor_cost restriction
    const sameSchemaMixed = resolveAllowedColumnsForSlice(
      { expenses: allPerm, labor_cost: customPerm(['record_id']) },
      { sliceName: 'shared_ledger', catalog, dataSourceCatalog: mcpCatalog, principal: makePrincipal() },
    );
    assert.equal(sameSchemaMixed.restricted, true);
    assert.equal(sameSchemaMixed.denied, false);
    assert.ok(sameSchemaMixed.allowedColumns?.includes('record_id'));
    assert.equal(sameSchemaMixed.allowedColumns?.includes('amount'), false);
    assert.equal(sameSchemaMixed.allowedColumns?.includes('operator'), false);
    assert.equal(sameSchemaMixed.allowedColumns?.includes('_search_doc'), false);

    // 3. Same-schema custom + custom intersects (never unions) readable fields
    const sameSchemaBothCustom = resolveAllowedColumnsForSlice(
      {
        expenses: customPerm(['record_id', 'amount', '_search_doc']),
        labor_cost: customPerm(['record_id']),
      },
      { sliceName: 'shared_ledger', catalog, dataSourceCatalog: mcpCatalog, principal: makePrincipal() },
    );
    assert.equal(sameSchemaBothCustom.restricted, true);
    assert.ok(sameSchemaBothCustom.allowedColumns?.includes('record_id'));
    assert.equal(sameSchemaBothCustom.allowedColumns?.includes('amount'), false);
    assert.equal(sameSchemaBothCustom.allowedColumns?.includes('_search_doc'), false);

    // 4. Custom whitelist matches catalog legacyKey 'dept' -> dept_name, attribution_dept, sub_dept_name, dept_path
    // AND preserves descriptor structuralColumns (`approval_kind`, `status_kind`) + caller structuralColumns (`row_kind`)
    const legacyDeptWhitelist = resolveAllowedColumnsForSlice(
      { expenses: customPerm(['record_id', 'dept']) },
      {
        sliceName: 'expenses_ledger',
        catalog,
        dataSourceCatalog: mcpCatalog,
        principal: makePrincipal(),
        structuralColumns: ['row_kind', 'amount'], // omitted governed field 'amount' must NOT be smuggled via structuralColumns
      },
    );
    assert.equal(legacyDeptWhitelist.restricted, true);
    assert.equal(legacyDeptWhitelist.denied, false);
    for (const expectedCol of [
      'record_id',
      'dept_name',
      'attribution_dept',
      'sub_dept_name',
      'dept_path',
      'approval_kind',
      'status_kind',
      'row_kind',
    ]) {
      assert.ok(
        legacyDeptWhitelist.allowedColumns?.includes(expectedCol),
        `Expected ${expectedCol} to be preserved in custom whitelist`,
      );
    }
    assert.equal(legacyDeptWhitelist.allowedColumns?.includes('amount'), false);
    assert.equal(legacyDeptWhitelist.allowedColumns?.includes('_search_doc'), false);

    // 5. Explicit denial precedence on hook-bearing descriptor: denied labor_cost overrides filterAllowedFields hook!
    const hookDenied = resolveAllowedColumnsForSlice(
      { labor_cost: deniedPerm },
      {
        sliceName: 'hooked_cube',
        catalog,
        dataSourceCatalog: mcpCatalog,
        principal: makePrincipal(),
        effectivePermissions: {
          ok: true,
          policyRevision: 1,
          permHash: 'h1',
          isAdmin: false,
          isGuest: false,
          allowedPages: ['*'],
          dataSources: { labor_cost: deniedPerm },
        } as never,
      },
    );
    assert.deepEqual(hookDenied, {
      restricted: true,
      denied: true,
      allowedColumns: [],
      excludedColumns: null,
    });
  });

  test('CARBON-S2-010: compileCerbosPlanToDuckDbWhere parenthesizes NOT and NULL-guards negated list_contains', () => {
    const whitelist = {
      ledger_row: {
        user_id: { col: 'user_id', duckdbType: 'VARCHAR' as const },
        dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' as const },
      },
    };

    const directNotIn = compileCerbosPlanToDuckDbWhere(
      {
        kind: 'KIND_CONDITIONAL',
        condition: {
          expression: {
            operator: 'not',
            operands: [
              {
                expression: {
                  operator: 'in',
                  operands: [
                    { variable: 'request.resource.attr.user_id' },
                    { value: ['u_blocked_1', 'u_blocked_2'] },
                  ],
                },
              },
            ],
          },
        },
      },
      'ledger_row',
      whitelist,
    );
    assert.equal(directNotIn.allowed, true);
    assert.equal(
      directNotIn.sql,
      '(user_id IS NOT NULL AND NOT (list_contains($1::VARCHAR[], user_id)))',
    );
    assert.deepEqual(directNotIn.params, [['u_blocked_1', 'u_blocked_2']]);

    const nestedNotOrIn = compileCerbosPlanToDuckDbWhere(
      {
        kind: 'KIND_CONDITIONAL',
        condition: {
          expression: {
            operator: 'not',
            operands: [
              {
                expression: {
                  operator: 'or',
                  operands: [
                    {
                      expression: {
                        operator: 'in',
                        operands: [
                          { variable: 'request.resource.attr.user_id' },
                          { value: ['u1'] },
                        ],
                      },
                    },
                    {
                      expression: {
                        operator: 'eq',
                        operands: [
                          { variable: 'request.resource.attr.dept_id' },
                          { value: 'dept_x' },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
      'ledger_row',
      whitelist,
    );
    assert.equal(nestedNotOrIn.allowed, true);
    assert.match(nestedNotOrIn.sql, /CASE WHEN user_id IS NULL THEN NULL ELSE list_contains\(\$1::VARCHAR\[\], user_id\) END/);
  });

  test('CARBON-S2-014: ControlPlaneReleasePointerAdapter.promotePointer syncs current-pointer.json and compensates on storage sync failure', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'wavec-s2-014-'));
    try {
      const store = new InMemoryControlPlaneStore();
      const memStorage = new InMemoryObjectStorageAdapter({ bucket: 'test-bucket' });
      const fileStore = new FileReleasePointerStore(tmp);
      const adapter = new ControlPlaneReleasePointerAdapter(fileStore, store, {
        objectStorage: memStorage,
      });

      const writeVersion = async (version: string) => {
        const parquetBytes = Buffer.from(`PAR1-${version}-PAR1`, 'ascii');
        const parquetSha = createHash('sha256').update(parquetBytes).digest('hex');
        await memStorage.putObject(`dom-a/lake/v=${version}/ads/summary.parquet`, parquetBytes);
        const manifest = {
          domainId: 'dom-a',
          dataVersion: version,
          generatedAt: '2026-12-20T00:00:00.000Z',
          isSynthetic: true,
          sourceMode: 'local-synthetic',
          artifacts: [
            {
              name: 'summary',
              path: 'ads/summary.parquet',
              format: 'parquet',
              rowCount: 1,
              byteSize: parquetBytes.byteLength,
              sha256: parquetSha,
            },
          ],
        };
        const manifestStr = JSON.stringify(manifest);
        const manifestSha = createHash('sha256').update(manifestStr, 'utf8').digest('hex');
        await memStorage.putObject(`dom-a/lake/v=${version}/release-manifest.json`, manifestStr);
        await store.registerLakeReleaseVersion({
          domainId: 'dom-a',
          dataVersion: version,
          manifestPath: `lake/v=${version}/release-manifest.json`,
          manifestSha256: manifestSha,
          storageBackend: 'memory',
          storageBucket: 'test-bucket',
          storagePrefix: '',
          isSynthetic: true,
          sourceMode: 'local-synthetic',
          manifestJson: manifest,
          artifactCount: 1,
          totalByteSize: parquetBytes.byteLength,
          publishedBy: 'ci',
          publishedAt: '2026-12-20T00:00:00.000Z',
          verifiedAt: '2026-12-20T00:00:00.000Z',
        });
      };

      await writeVersion('v1');
      await writeVersion('v2');

      const p1 = await adapter.promotePointer({
        domainId: 'dom-a',
        targetVersion: 'v1',
        manifestPath: 'lake/v=v1/release-manifest.json',
        switchedBy: 'cli',
      });
      assert.equal(p1.activeVersion, 'v1');
      const rawPtr1 = await memStorage.getObject('dom-a/current-pointer.json');
      const parsedPtr1 = JSON.parse(rawPtr1.toString('utf8')) as { activeVersion: string };
      assert.equal(parsedPtr1.activeVersion, 'v1', 'promotePointer must sync current-pointer.json');

      // Inject failure on current-pointer.json write during v2 promotion -> must compensate control-plane back to v1!
      const origPut = memStorage.putObject.bind(memStorage);
      memStorage.putObject = async (key, body, opts) => {
        if (key.endsWith('current-pointer.json')) {
          throw new Error('simulated object storage outage');
        }
        return origPut(key, body, opts);
      };

      await assert.rejects(
        () =>
          adapter.promotePointer({
            domainId: 'dom-a',
            targetVersion: 'v2',
            manifestPath: 'lake/v=v2/release-manifest.json',
            switchedBy: 'cli',
          }),
        /simulated object storage outage/,
      );

      const persistedAfterFailure = await store.getReleasePointer('dom-a');
      assert.equal(
        persistedAfterFailure?.activeVersion,
        'v1',
        'Control-plane pointer must compensate back to v1 when current-pointer.json sync fails',
      );
      const storageAfterFailure = JSON.parse(
        (await memStorage.getObject('dom-a/current-pointer.json')).toString('utf8'),
      ) as { activeVersion: string };
      assert.equal(storageAfterFailure.activeVersion, 'v1');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('CARBON-S2-016: FORBIDDEN_SECRET_TABLES blocks control.report_schedule_leases and triple-migrations hardens loading & idempotent apply', async () => {
    assert.throws(
      () => assertDomainSqlAllowed('SELECT * FROM control.report_schedule_leases'),
      DomainDbAccessDeniedError,
    );
    assert.throws(
      () => assertDomainSqlAllowed('SELECT * FROM report_schedule_leases'),
      DomainDbAccessDeniedError,
    );

    const tmp = mkdtempSync(join(tmpdir(), 'wavec-s2-016-'));
    try {
      const missingDir = join(tmp, 'does-not-exist');
      assert.throws(() => loadDomainTripleMigrations(missingDir), /not found/i);
      assert.deepEqual(loadDomainTripleMigrations(missingDir, { allowMissing: true }), []);

      const badNameDir = join(tmp, 'bad-name');
      mkdirSync(badNameDir, { recursive: true });
      writeFileSync(join(badNameDir, 'bad-file.sql'), 'CREATE SCHEMA IF NOT EXISTS domain_oltp;');
      assert.throws(() => loadDomainTripleMigrations(badNameDir), /Invalid domain migration filename/);

      const emptyDir = join(tmp, 'empty-sql');
      mkdirSync(emptyDir, { recursive: true });
      writeFileSync(join(emptyDir, '0001_empty.sql'), '   \n  ');
      assert.throws(() => loadDomainTripleMigrations(emptyDir), /is empty/i);

      const escapeDir = join(tmp, 'escape');
      const outsideFile = join(tmp, 'outside.sql');
      mkdirSync(escapeDir, { recursive: true });
      writeFileSync(outsideFile, 'SELECT 1;');
      symlinkSync(outsideFile, join(escapeDir, '0001_escaped.sql'));
      assert.throws(() => loadDomainTripleMigrations(escapeDir), /outside migrations directory/i);

      // Idempotent apply + checksum mismatch detection
      const validDir = join(tmp, 'valid');
      mkdirSync(validDir, { recursive: true });
      writeFileSync(
        join(validDir, '0001_init.sql'),
        'CREATE SCHEMA IF NOT EXISTS domain_oltp;\nCREATE TABLE IF NOT EXISTS domain_oltp.sample (id TEXT);',
      );
      const migrations = loadDomainTripleMigrations(validDir);
      assert.equal(migrations.length, 1);
      assert.equal(migrations[0]!.sha256.length, 64);

      const appliedTable = new Map<string, string>();
      const executedSql: string[] = [];
      const fakeExecutor: DomainSqlExecutor = {
        async query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
          executedSql.push(sql);
          if (/SELECT filename, sha256 FROM domain_oltp\.domain_schema_migrations/i.test(sql)) {
            return {
              rows: Array.from(appliedTable.entries()).map(([filename, sha256]) => ({
                filename,
                sha256,
              })) as unknown as readonly Row[],
              rowCount: appliedTable.size,
            };
          }
          if (/INSERT INTO domain_oltp\.domain_schema_migrations/i.test(sql)) {
            appliedTable.set(String(params?.[0]), String(params?.[1]));
          }
          return { rows: [], rowCount: 0 };
        },
      };

      const firstRun = await applyDomainTripleMigrations(fakeExecutor, { migrationsDir: validDir });
      assert.deepEqual(firstRun, { applied: ['0001_init.sql'], skipped: [] });

      const secondRun = await applyDomainTripleMigrations(fakeExecutor, { migrationsDir: validDir });
      assert.deepEqual(secondRun, { applied: [], skipped: ['0001_init.sql'] });

      writeFileSync(join(validDir, '0001_init.sql'), 'CREATE SCHEMA IF NOT EXISTS domain_oltp; -- tampered');
      await assert.rejects(
        () => applyDomainTripleMigrations(fakeExecutor, { migrationsDir: validDir }),
        /checksum mismatch/i,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('CARBON-S2-017: non-admin /api/directory/users blocks mobile/email search-oracle, strips union_id, and caps roster enumeration', async () => {
    // Unit-level fail-closed defaults on sanitizers
    const sampleEntry = {
      item: {
        userId: 'u_pii_1',
        name: 'Lin Mei',
        open_id: 'ou_lin',
        union_id: 'on_secret_union',
        externalIdentities: { feishu_open_id: 'ou_lin', feishu_union_id: 'on_secret_union' },
        primaryDeptId: 'dept_eng',
        departmentPath: ['Engineering'],
        isSynthetic: true,
      },
      ancestorDeptIds: ['dept_root', 'dept_eng'],
      deptNames: ['Engineering'],
      searchEmail: 'secret.lin@corp.example',
      searchMobile: '13800138999',
    };
    assert.equal(matchesKeywordFilter(sampleEntry, '13800138'), false);
    assert.equal(matchesKeywordFilter(sampleEntry, 'secret.lin@'), false);
    assert.equal(matchesKeywordFilter(sampleEntry, 'lin mei'), true);
    assert.equal(matchesKeywordFilter(sampleEntry, '13800138', { allowPiiSearch: true }), true);
    assert.equal(matchesKeywordFilter(sampleEntry, 'secret.lin@', { allowPiiSearch: true }), true);

    const nonAdminItem = slimDirectoryUserItem(sampleEntry.item);
    assert.equal(nonAdminItem.union_id, undefined);
    assert.equal(nonAdminItem.externalIdentities?.feishu_union_id, undefined);
    const adminItem = slimDirectoryUserItem(sampleEntry.item, { includeSensitiveIdentifiers: true });
    assert.equal(adminItem.union_id, 'on_secret_union');
    assert.equal(adminItem.externalIdentities?.feishu_union_id, 'on_secret_union');

    // Live HTTP test with >60 users
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-s2-017-'));
    const extraUsers = Array.from({ length: 65 }, (_, i) => ({
      userId: `usr_roster_${String(i).padStart(3, '0')}`,
      displayName: `Roster Employee ${i}`,
      primaryDeptId: 'dept_eng',
      status: 'active' as const,
      externalProvider: 'mock' as const,
      externalSubjectId: `ou_roster_${i}`,
      isSynthetic: true,
      attributes: {
        open_id: `ou_roster_${i}`,
        union_id: `on_roster_${i}`,
        email: `private.emp.${i}@secret.example`,
        mobile: `1390000${String(1000 + i)}`,
      },
    }));

    const ext: ApiDomainExtension = {
      ...createSampleExtension(),
      directoryFixtures: {
        departments: [{ deptId: 'dept_eng', name: 'Engineering', parentDeptId: null, ancestorDeptIds: [] }],
        users: extraUsers,
      },
    };
    const handler = createPlatformRequestHandler({
      domainExtension: ext,
      lakeRoot,
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          AUTH_ALLOWED_ORIGINS: ORIGIN,
        }),
      },
      controlPlane: { statePath: null },
    });
    const srv = await startTestServer(handler);
    try {
      const loginAs = async (personaId: string) => {
        const res = await fetch(`${srv.baseUrl}/api/auth/mock/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN },
          body: JSON.stringify({ personaId }),
        });
        assert.equal(res.status, 200);
        return extractCookiePair(res.headers.getSetCookie(), 'bi_sid');
      };
      const analystCookie = await loginAs('synth-analyst');
      const adminCookie = await loginAs('synth-admin');

      // 1. Non-admin search by redacted mobile & email returns 0 hits
      for (const probe of ['13900001005', 'private.emp.5@secret']) {
        const res = await fetch(
          `${srv.baseUrl}/api/directory/users?q=${encodeURIComponent(probe)}`,
          { headers: { cookie: analystCookie } },
        );
        assert.equal(res.status, 200);
        const body = (await res.json()) as { users: Array<{ userId: string }> };
        assert.equal(body.users.length, 0, `Non-admin must NOT match redacted PII probe "${probe}"`);
      }

      // 2. Admin CAN search by mobile/email and sees union_id
      const adminMobileRes = await fetch(
        `${srv.baseUrl}/api/directory/users?q=${encodeURIComponent('13900001005')}`,
        { headers: { cookie: adminCookie } },
      );
      assert.equal(adminMobileRes.status, 200);
      const adminMobileBody = (await adminMobileRes.json()) as {
        users: Array<{ userId: string; union_id?: string }>;
      };
      assert.equal(adminMobileBody.users.length, 1);
      assert.equal(adminMobileBody.users[0]!.userId, 'usr_roster_005');
      assert.equal(adminMobileBody.users[0]!.union_id, 'on_roster_5');

      // 3. Non-admin full roster dump is capped at 50 and strips union_id
      const nonAdminRoster = await fetch(`${srv.baseUrl}/api/directory/users?limit=500`, {
        headers: { cookie: analystCookie },
      });
      assert.equal(nonAdminRoster.status, 200);
      const nonAdminBody = (await nonAdminRoster.json()) as {
        users: Array<{ userId: string; union_id?: string }>;
        hasMore?: boolean;
      };
      assert.equal(nonAdminBody.users.length, 50);
      assert.equal(nonAdminBody.hasMore, true);
      assert.ok(nonAdminBody.users.every((u) => u.union_id === undefined));

      // 4. Admin receives full roster (>60 users)
      const adminRoster = await fetch(`${srv.baseUrl}/api/directory/users`, {
        headers: { cookie: adminCookie },
      });
      assert.equal(adminRoster.status, 200);
      const adminBody = (await adminRoster.json()) as { users: Array<{ userId: string }> };
      assert.ok(adminBody.users.length >= 65);
    } finally {
      await srv.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('CARBON-S2-018: OIDC email_verified fails closed when missing, allowedDeptIds parity holds across login & requests, and RBAC platform_admin works under kill-switch', async () => {
    // Part A: OIDC email_verified fail-closed when missing/non-boolean, with opt-out flag
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k-ev', use: 'sig', alg: 'RS256' };
    const signIdToken = (claims: Record<string, unknown>): string => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k-ev' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
      const sig = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${payload}`), rsa.privateKey).toString('base64url');
      return `${header}.${payload}.${sig}`;
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const makeOidcFetch = (idClaims: Record<string, unknown>): typeof fetch => {
      const idToken = signIdToken({
        iss: 'https://idp.example',
        aud: 'client-1',
        sub: 'sub-ev',
        iat: nowSec - 10,
        exp: nowSec + 300,
        ...idClaims,
      });
      return (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/jwks')) {
          return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
        }
        if (url.endsWith('/token')) {
          return new Response(JSON.stringify({ access_token: 'at-1', id_token: idToken }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;
    };

    // Missing email_verified -> fail closed (email stripped, NOT promoted to platform_admin)
    const strictOidc = createOidcIdentityProvider({
      issuer: 'https://idp.example',
      authorizationEndpoint: 'https://idp.example/auth',
      tokenEndpoint: 'https://idp.example/token',
      jwksUri: 'https://idp.example/jwks',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'https://app.example/api/auth/oidc/callback',
      adminEmails: ['boss@corp.example'],
      fetchImpl: makeOidcFetch({ email: 'boss@corp.example' }),
    });
    const missingEv = await strictOidc.exchangeAuthCodeForSession('code-1');
    assert.equal(missingEv.user.email, undefined);
    assert.equal(missingEv.user.roles.includes('platform_admin'), false);
    assert.equal(missingEv.user.attributes?.emailVerified, false);

    // String "true" is NOT boolean true -> fail closed
    const stringTrueOidc = createOidcIdentityProvider({
      issuer: 'https://idp.example',
      authorizationEndpoint: 'https://idp.example/auth',
      tokenEndpoint: 'https://idp.example/token',
      jwksUri: 'https://idp.example/jwks',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'https://app.example/api/auth/oidc/callback',
      adminEmails: ['boss@corp.example'],
      fetchImpl: makeOidcFetch({ email: 'boss@corp.example', email_verified: 'true' }),
    });
    const stringTrueRes = await stringTrueOidc.exchangeAuthCodeForSession('code-2');
    assert.equal(stringTrueRes.user.email, undefined);
    assert.equal(stringTrueRes.user.roles.includes('platform_admin'), false);

    // Explicit opt-out via env OIDC_REQUIRE_EMAIL_VERIFIED=false allows missing email_verified
    const optOutConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'oidc',
      AUTH_SESSION_SECRET: TEST_SECRET,
      OIDC_ISSUER: 'https://idp.example',
      OIDC_CLIENT_ID: 'client-1',
      OIDC_CLIENT_SECRET: 'secret-1',
      OIDC_REDIRECT_URI: 'https://app.example/api/auth/oidc/callback',
      OIDC_REQUIRE_EMAIL_VERIFIED: 'false',
    });
    assert.equal(optOutConfig.oidc?.requireEmailVerified, false);
    const optOutOidc = createOidcIdentityProvider({
      ...optOutConfig.oidc!,
      authorizationEndpoint: 'https://idp.example/auth',
      tokenEndpoint: 'https://idp.example/token',
      jwksUri: 'https://idp.example/jwks',
      adminEmails: ['boss@corp.example'],
      fetchImpl: makeOidcFetch({ email: 'boss@corp.example' }),
    });
    const optOutRes = await optOutOidc.exchangeAuthCodeForSession('code-3');
    assert.equal(optOutRes.user.email, 'boss@corp.example');
    assert.equal(optOutRes.user.roles.includes('platform_admin'), true);

    // Part B: Case-insensitive dept_id in PostgresControlPlaneStore & InMemoryControlPlaneStore
    const capturedSql: string[] = [];
    const capturedParams: unknown[][] = [];
    const pgStore = new PostgresControlPlaneStore(
      {
        async query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
          capturedSql.push(sql);
          capturedParams.push([...(params ?? [])]);
          return { rows: [{ matched: 1 }] as unknown as readonly Row[], rowCount: 1 };
        },
        async withTransaction<T>(fn: (tx: never) => Promise<T>) {
          return fn(null as never);
        },
      },
      { tokenEncryptionSecret: TEST_SECRET },
    );
    const pgMatched = await pgStore.hasLoginAllowlistMatch('dom-1', { deptIds: ['DEPT_ENG'] });
    assert.equal(pgMatched, true);
    assert.match(capturedSql[0]!, /lower\(entry_value\)\s*=\s*ANY\(\$4::text\[\]\)/i);
    assert.deepEqual(capturedParams[0]![3], ['dept_eng']);

    // Part C: Secondary-department ancestor allowlist parity across login & subsequent request,
    // AND RBAC-assigned platform_admin report execution under active kill-switch
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-s2-018-'));
    const controlPlaneStore = new InMemoryControlPlaneStore();
    const orgStore = new InMemoryOrgDirectoryStore();
    orgStore.upsertDepartment({
      deptId: 'dept_primary_unlisted',
      name: 'Unlisted Primary',
      parentDeptId: null,
      ancestorDeptIds: [],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'evt-dept-1',
      unresolvedParent: false,
    });
    orgStore.upsertDepartment({
      deptId: 'dept_eng',
      name: 'Engineering',
      parentDeptId: null,
      ancestorDeptIds: [],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'evt-dept-2',
      unresolvedParent: false,
    });
    orgStore.upsertDepartment({
      deptId: 'dept_eng_sub',
      name: 'Core Platform',
      parentDeptId: 'dept_eng',
      ancestorDeptIds: ['dept_eng'],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'evt-dept-3',
      unresolvedParent: false,
    });
    // usr_synth_analyst has primaryDeptId=dept_primary_unlisted, secondary dept=dept_eng_sub (child of dept_eng!)
    orgStore.upsertUser({
      userId: 'usr_synth_analyst',
      displayName: 'Alex Chen',
      primaryDeptId: 'dept_primary_unlisted',
      deptIds: ['dept_primary_unlisted', 'dept_eng_sub'],
      ancestorDeptIds: ['dept_primary_unlisted'],
      status: 'active',
      externalProvider: 'mock',
      externalSubjectId: 'synth-analyst',
      roles: ['platform_user'],
      permVersion: 1,
      isSynthetic: true,
      lastEventTs: 1,
      lastEventId: 'evt-user-1',
    });
    orgStore.upsertUser({
      userId: 'usr_synth_viewer',
      displayName: 'RBAC Promoted Admin',
      primaryDeptId: 'dept_eng',
      deptIds: ['dept_eng'],
      ancestorDeptIds: ['dept_eng'],
      status: 'active',
      externalProvider: 'mock',
      externalSubjectId: 'synth-viewer',
      roles: ['platform_user'],
      permVersion: 1,
      isSynthetic: true,
      lastEventTs: 1,
      lastEventId: 'evt-user-2',
    });

    const baseCfg = createDefaultPermissionsConfig(createSampleExtension().permissionsCatalog);
    const policyCfg: PermissionsPolicyConfig = {
      ...baseCfg,
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: [],
        allowedEmails: [],
        // Mixed-case parent of secondary department!
        allowedDeptIds: ['DEPT_ENG'],
      },
      userRoleAssignments: {
        usr_synth_viewer: ['platform_admin'],
      },
    };
    await controlPlaneStore.savePermissionsConfig(
      'wavec-p2-test',
      policyCfg,
      'usr_synth_admin',
      'seed allowlist and rbac admin',
    );

    const handler = createPlatformRequestHandler({
      domainExtension: createSampleExtension(),
      lakeRoot,
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          AUTH_ALLOWED_ORIGINS: ORIGIN,
        }),
      },
      orgSync: { store: orgStore },
      controlPlane: { store: controlPlaneStore },
      reports: { aiEnv: {} },
    });
    const srv = await startTestServer(handler);
    try {
      // Secondary-dept ancestor allowlist succeeds at login AND on subsequent /api/auth/session request
      const analystLogin = await fetch(`${srv.baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ personaId: 'synth-analyst' }),
      });
      assert.equal(analystLogin.status, 200);
      const analystCookie = extractCookiePair(analystLogin.headers.getSetCookie(), 'bi_sid');
      const sessionRes = await fetch(`${srv.baseUrl}/api/auth/session`, {
        headers: { cookie: analystCookie },
      });
      assert.equal(
        sessionRes.status,
        200,
        'User allowed via secondary-dept ancestor DEPT_ENG must NOT get 403 LOGIN_NOT_ALLOWED on subsequent requests',
      );

      // RBAC-assigned platform_admin (usr_synth_viewer) creates routine, kill-switch triggers,
      // RBAC admin re-authenticates and runs report routine -> MUST execute (not skipped by kill-switch)!
      const rbacLogin = await fetch(`${srv.baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ personaId: 'synth-viewer' }),
      });
      assert.equal(rbacLogin.status, 200);
      const rbacCookie = extractCookiePair(rbacLogin.headers.getSetCookie(), 'bi_sid');

      const createRoutineRes = await fetch(`${srv.baseUrl}/api/reports/routines`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: rbacCookie },
        body: JSON.stringify({
          name: 'Kill-Switch Admin Routine',
          instruction: 'Daily summary check',
          enabled: true,
          schedule: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
        }),
      });
      assert.equal(createRoutineRes.status, 201);
      const createdRoutine = (await createRoutineRes.json()) as { routine: { id: string } };

      const triggerKs = await fetch(`${srv.baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: rbacCookie },
        body: JSON.stringify({ action: 'trigger', confirm: true, reason: 'wavec-s2-018-test' }),
      });
      assert.equal(triggerKs.status, 200);

      const rbacLoginUnderKs = await fetch(`${srv.baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ personaId: 'synth-viewer' }),
      });
      assert.equal(rbacLoginUnderKs.status, 200);
      const rbacCookieUnderKs = extractCookiePair(rbacLoginUnderKs.headers.getSetCookie(), 'bi_sid');

      const runRes = await fetch(
        `${srv.baseUrl}/api/reports/routines/${encodeURIComponent(createdRoutine.routine.id)}/run`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: rbacCookieUnderKs },
          body: JSON.stringify({}),
        },
      );
      assert.equal(runRes.status, 200);
      const runBody = (await runRes.json()) as { run?: { status: string; error?: string } };
      assert.equal(
        runBody.run?.status,
        'success',
        `Expected RBAC-assigned platform_admin report run to succeed under kill-switch, got: ${JSON.stringify(runBody)}`,
      );
    } finally {
      await srv.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('CARBON-S2-019: restoreVercelRequestUrl preserves %2F/%5C params, granular allowlist handles %2F, and DOMAIN_INIT_ERROR hides internal paths with no-store', async () => {
    assert.equal(
      restoreVercelRequestUrl('/api/index?__path=/api/permissions/allowlist/dept%2Fsub&entryType=dept_id'),
      '/api/permissions/allowlist/dept%2Fsub?entryType=dept_id',
    );
    assert.equal(
      restoreVercelRequestUrl('/api/index?__path=/api/permissions/allowlist/corp%5Cteam&entryType=dept_id'),
      '/api/permissions/allowlist/corp%5Cteam?entryType=dept_id',
    );
    assert.equal(
      restoreVercelRequestUrl('/api/index?__path=api%2Fpermissions%2Fallowlist%2Fdept%252Fsub&entryType=dept_id'),
      '/api/permissions/allowlist/dept%2Fsub?entryType=dept_id',
    );

    // End-to-end granular allowlist PUT & DELETE with %2F segment + control-char rejection
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-s2-019-'));
    const handler = createPlatformRequestHandler({
      domainExtension: createSampleExtension(),
      lakeRoot,
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          AUTH_ALLOWED_ORIGINS: ORIGIN,
        }),
      },
      controlPlane: { statePath: null },
    });
    const srv = await startTestServer(handler);
    try {
      const adminLogin = await fetch(`${srv.baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ personaId: 'synth-admin' }),
      });
      const adminCookie = extractCookiePair(adminLogin.headers.getSetCookie(), 'bi_sid');

      const restoredUrl = restoreVercelRequestUrl(
        '/api/index?__path=/api/permissions/allowlist/dept%2Fsub&entryType=dept_id',
      );
      const putRes = await fetch(`${srv.baseUrl}${restoredUrl}`, {
        method: 'PUT',
        headers: { origin: ORIGIN, cookie: adminCookie },
      });
      assert.equal(putRes.status, 200);
      const putBody = (await putRes.json()) as { entry: { entryType: string; entryValue: string } };
      assert.equal(putBody.entry.entryType, 'dept_id');
      assert.equal(putBody.entry.entryValue, 'dept/sub');

      const delRes = await fetch(`${srv.baseUrl}${restoredUrl}`, {
        method: 'DELETE',
        headers: { origin: ORIGIN, cookie: adminCookie },
      });
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as { deleted: boolean; entryValue: string };
      assert.equal(delBody.deleted, true);
      assert.equal(delBody.entryValue, 'dept/sub');

      // Control characters rejected with 400
      const badCtrlRes = await fetch(
        `${srv.baseUrl}/api/permissions/allowlist/dept%0Aevil?entryType=dept_id`,
        {
          method: 'PUT',
          headers: { origin: ORIGIN, cookie: adminCookie },
        },
      );
      assert.equal(badCtrlRes.status, 400);
    } finally {
      await srv.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }

    // DOMAIN_INIT_ERROR hides internal filesystem paths & sets Cache-Control: no-store
    const brokenDomainsDir = mkdtempSync(join(tmpdir(), 'wavec-s2-019-dom-'));
    try {
      const domDir = join(brokenDomainsDir, 'broken-init');
      mkdirSync(join(domDir, 'api'), { recursive: true });
      writeFileSync(
        join(domDir, 'domain.manifest.json'),
        JSON.stringify({ domainId: 'broken-init', displayName: { zh: 'Broken', en: 'Broken' } }),
      );
      writeFileSync(
        join(domDir, 'api', 'index.ts'),
        `throw new Error('SECRET_INTERNAL_PATH /var/task/private/boot.ts failed');\n`,
      );

      const vercelHandler = createVercelHandler({
        domainId: 'broken-init',
        env: {
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          BI_DOMAINS_DIR: brokenDomainsDir,
          OBJECT_STORAGE_DRIVER: 'local',
        },
        lakeRoot: join(brokenDomainsDir, 'lake'),
      });
      const vSrv = await startTestServer(vercelHandler);
      try {
        const res = await fetch(`${vSrv.baseUrl}/api/healthz`);
        assert.equal(res.status, 500);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const text = await res.text();
        assert.equal(text.includes('/var/task'), false, 'DOMAIN_INIT_ERROR must not leak internal paths');
        assert.equal(text.includes('SECRET_INTERNAL_PATH'), false);
        const body = JSON.parse(text) as { code: string; message: string };
        assert.equal(body.code, 'DOMAIN_INIT_ERROR');
        assert.equal(body.message, 'Failed to initialize domain handler');
      } finally {
        await vSrv.close();
      }
    } finally {
      rmSync(brokenDomainsDir, { recursive: true, force: true });
    }
  });

  test('CARBON-S2-022: discoverApiDomainManifests fails loud on malformed or schema-invalid domain.manifest.json', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'wavec-s2-022-'));
    try {
      const cases: Array<{ readonly dir: string; readonly content: string; readonly match: RegExp }> = [
        { dir: 'malformed-json', content: '{invalid-json', match: /Malformed domain manifest JSON/i },
        { dir: 'array-root', content: '[]', match: /root value must be a JSON object/i },
        { dir: 'missing-id', content: '{}', match: /missing string "domainId"/i },
        { dir: 'invalid-id', content: JSON.stringify({ domainId: 'INVALID_UPPER!' }), match: /invalid domainId/i },
      ];
      for (const c of cases) {
        const root = join(tmp, c.dir);
        mkdirSync(join(root, 'dom', 'api'), { recursive: true });
        writeFileSync(join(root, 'dom', 'domain.manifest.json'), c.content);
        writeFileSync(join(root, 'dom', 'api', 'index.ts'), 'export const ext = {};\n');
        assert.throws(() => discoverApiDomainManifests(root), c.match);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('CARBON-S2-024: cookie CSRF requireOriginOrReferer default, Content-Type enforcement in readJsonBody, and RFC 8628 device throttling', async () => {
    // 1. verifySameOriginPost defaults requireOriginOrReferer=true for cookie-authenticated mutations
    const cookieNoOrigin = verifySameOriginPost(
      { headers: { host: 'app.example', cookie: 'bi_sid=signed' } } as unknown as IncomingMessage,
      ['https://app.example'],
      { cookieSecure: true },
    );
    assert.equal(cookieNoOrigin.ok, false);
    assert.equal(cookieNoOrigin.reason, 'missing_origin_and_referer');

    const bearerNoOrigin = verifySameOriginPost(
      {
        headers: {
          host: 'app.example',
          cookie: 'bi_sid=signed',
          authorization: 'Bearer jwt-token',
        },
      } as unknown as IncomingMessage,
      ['https://app.example'],
      { cookieSecure: true },
    );
    assert.equal(bearerNoOrigin.ok, true);

    // 2. readJsonBody Content-Type enforcement
    await assert.rejects(
      () => readJsonBody(createMockJsonReq('{"a":1}', { 'content-type': 'text/plain' })),
      UnsupportedMediaTypeError,
    );
    await assert.rejects(
      () => readJsonBody(createMockJsonReq('{"a":1}', {})),
      UnsupportedMediaTypeError,
    );
    assert.deepEqual(await readJsonBody(createMockJsonReq('', {})), {});
    assert.deepEqual(
      await readJsonBody(createMockJsonReq('{"ok":true}', { 'content-type': 'application/json; charset=utf-8' })),
      { ok: true },
    );
    assert.deepEqual(
      await readJsonBody(createMockJsonReq('{"ok":true}', { 'content-type': 'application/merge-patch+json' })),
      { ok: true },
    );

    // 3. Live server: cookie CSRF rejection without Origin + RFC 8628 pending cap & per-IP/per-user rate limits
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-s2-024-'));
    let mockClockMs = 1_770_000_000_000;
    const handler = createPlatformRequestHandler({
      domainExtension: createSampleExtension(),
      lakeRoot,
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          AUTH_ALLOWED_ORIGINS: ORIGIN,
        }),
        nowMs: () => mockClockMs,
      },
      controlPlane: { statePath: null },
    });
    const srv = await startTestServer(handler);
    try {
      const adminLogin = await fetch(`${srv.baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ personaId: 'synth-admin' }),
      });
      const adminCookie = extractCookiePair(adminLogin.headers.getSetCookie(), 'bi_sid');

      // Cookie-authenticated POST /api/admin/policies without Origin -> 403 INVALID_CSRF_ORIGIN
      const csrfPolicies = await fetch(`${srv.baseUrl}/api/admin/policies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ policies: [] }),
      });
      assert.equal(csrfPolicies.status, 403);
      assert.equal(((await csrfPolicies.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

      // Non-JSON Content-Type on POST /api/admin/policies -> rejected (400)
      const textPlainPolicies = await fetch(`${srv.baseUrl}/api/admin/policies`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', origin: ORIGIN, cookie: adminCookie },
        body: JSON.stringify({ policies: [] }),
      });
      assert.equal(textPlainPolicies.status, 400);

      // RFC 8628 pending-code cap: 10 pending codes allowed, 11th returns 429 slow_down with Retry-After
      const issuedUserCodes: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        const res = await fetch(`${srv.baseUrl}/api/auth/device/code`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read' }),
        });
        assert.equal(res.status, 200, `Expected pending code #${i + 1} to succeed`);
        const data = (await res.json()) as { user_code: string };
        issuedUserCodes.push(data.user_code);
      }
      const eleventhPending = await fetch(`${srv.baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read' }),
      });
      assert.equal(eleventhPending.status, 429);
      assert.ok(Number(eleventhPending.headers.get('retry-after')) >= 1);
      assert.equal(((await eleventhPending.json()) as { error: string }).error, 'slow_down');

      // Approve one pending code (frees a pending slot), verify CSRF on device/verify without Origin -> 403
      const csrfVerify = await fetch(`${srv.baseUrl}/api/auth/device/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ user_code: issuedUserCodes[0], decision: 'approve' }),
      });
      assert.equal(csrfVerify.status, 403);

      // Per-user GET /api/auth/device/verify rate limit: 20 allowed, 21st returns 429 + Retry-After
      for (let i = 0; i < 20; i += 1) {
        const vRes = await fetch(
          `${srv.baseUrl}/api/auth/device/verify?user_code=${encodeURIComponent(issuedUserCodes[0]!)}`,
          { headers: { cookie: adminCookie } },
        );
        assert.equal(vRes.status, 200, `Expected verify #${i + 1} to succeed`);
      }
      const twentyFirstVerify = await fetch(
        `${srv.baseUrl}/api/auth/device/verify?user_code=${encodeURIComponent(issuedUserCodes[0]!)}`,
        { headers: { cookie: adminCookie } },
      );
      assert.equal(twentyFirstVerify.status, 429);
      assert.ok(Number(twentyFirstVerify.headers.get('retry-after')) >= 1);

      // After advancing clock past 60s window, verify quota resets cleanly
      mockClockMs += 61_000;
      const afterReset = await fetch(
        `${srv.baseUrl}/api/auth/device/verify?user_code=${encodeURIComponent(issuedUserCodes[0]!)}`,
        { headers: { cookie: adminCookie } },
      );
      assert.equal(afterReset.status, 200);
    } finally {
      await srv.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('CARBON-S2-026: unused DeviceApprovalGate.tsx, SsoLoginGate.tsx, and dead guest-session builders are removed', () => {
    assert.equal(
      existsSync(join(REPO_ROOT, 'packages/bi-shell/src/auth/DeviceApprovalGate.tsx')),
      false,
      'DeviceApprovalGate.tsx must be deleted',
    );
    assert.equal(
      existsSync(join(REPO_ROOT, 'packages/bi-shell/src/auth/SsoLoginGate.tsx')),
      false,
      'SsoLoginGate.tsx must be deleted',
    );
    const shellBarrel = readFileSync(join(REPO_ROOT, 'packages/bi-shell/src/shell.ts'), 'utf8');
    assert.equal(shellBarrel.includes('DeviceApprovalGate'), false);
    assert.equal(shellBarrel.includes('SsoLoginGate'), false);

    assert.equal(GUEST_USER_ID, 'guest:public');
    assert.equal(typeof isGuestSession, 'function');
    assert.equal('createGuestSessionId' in guestSessionMod, false);
    assert.equal('parseStatelessGuestSessionId' in guestSessionMod, false);
    assert.equal('buildStatelessGuestSession' in guestSessionMod, false);
  });

  test('CR-R1 MAJOR-1: splitSqlStatementsForDomainMigration handles dollar-quoting, E-strings, nested comments, and applyDomainTripleMigrations runs atomically', async () => {
    const complexSql = [
      '/* outer /* nested ; comment */ still comment */',
      `DO $$ BEGIN GRANT USAGE ON SCHEMA domain_oltp TO app_domain_rw; END $$;`,
      `CREATE FUNCTION domain_oltp.fn_sample() RETURNS text LANGUAGE plpgsql AS $fn_body$`,
      `BEGIN`,
      `  RETURN E'semi\\';colon''end';`,
      `END;`,
      `$fn_body$;`,
      `CREATE TABLE domain_oltp.sample_ok (id text PRIMARY KEY);`,
    ].join('\n');

    const stmts = splitSqlStatementsForDomainMigration(complexSql);
    assert.equal(stmts.length, 3);
    assert.match(stmts[0]!, /DO \$\$ BEGIN GRANT USAGE ON SCHEMA domain_oltp TO app_domain_rw; END \$\$/);
    assert.match(stmts[1]!, /\$fn_body\$/);
    assert.match(stmts[1]!, /E'semi\\';colon''end'/);
    assert.match(stmts[2]!, /CREATE TABLE domain_oltp\.sample_ok/);

    // Fail-closed on unterminated dollar-quoted block, string literal, or nested block comment
    assert.throws(
      () => splitSqlStatementsForDomainMigration('DO $$ BEGIN SELECT 1; END;'),
      /Unterminated quoted string or dollar-quoted block/,
    );
    assert.throws(
      () => splitSqlStatementsForDomainMigration("SELECT 'unterminated"),
      /Unterminated quoted string or dollar-quoted block/,
    );
    assert.throws(
      () => splitSqlStatementsForDomainMigration('/* outer /* inner */ SELECT 1;'),
      /Unterminated block comment/,
    );

    // Path A: Executor with withTransaction wraps statements + migration record atomically
    const txEvents: string[] = [];
    let withTxCalls = 0;
    const txExecutor: TransactionalDomainSqlExecutor = {
      async query<Row = Record<string, unknown>>(sql: string) {
        txEvents.push(`outer:${sql.trim().slice(0, 40)}`);
        if (/SELECT filename, sha256 FROM domain_oltp\.domain_schema_migrations/i.test(sql)) {
          return { rows: [] as readonly Row[], rowCount: 0 };
        }
        return { rows: [] as readonly Row[], rowCount: 0 };
      },
      async withTransaction<T>(fn: (tx: DomainSqlExecutor) => Promise<T>): Promise<T> {
        withTxCalls += 1;
        txEvents.push('tx:begin');
        try {
          const result = await fn({
            async query<Row = Record<string, unknown>>(sql: string) {
              txEvents.push(`tx:${sql.trim().slice(0, 40)}`);
              return { rows: [] as readonly Row[], rowCount: 0 };
            },
          });
          txEvents.push('tx:commit');
          return result;
        } catch (err) {
          txEvents.push('tx:rollback');
          throw err;
        }
      },
    };
    const appliedWithTx = await applyDomainTripleMigrations(txExecutor, {
      migrations: [
        {
          filename: '001_init.sql',
          sql: complexSql,
          sha256: createHash('sha256').update(complexSql, 'utf8').digest('hex'),
        },
      ],
    });
    assert.deepEqual(appliedWithTx.applied, ['001_init.sql']);
    assert.equal(withTxCalls, 1);
    assert.ok(txEvents.includes('tx:begin'));
    assert.ok(txEvents.includes('tx:commit'));
    assert.ok(txEvents.some((e) => e.startsWith('tx:INSERT INTO domain_oltp.domain_schema_mi')));

    // Path B: Fallback BEGIN / ROLLBACK when a statement fails mid-migration (no partial apply recorded)
    const fallbackLog: string[] = [];
    const failingFallbackExecutor: TransactionalDomainSqlExecutor = {
      async query<Row = Record<string, unknown>>(sql: string) {
        const trimmed = sql.trim();
        fallbackLog.push(trimmed);
        if (/SELECT filename, sha256 FROM domain_oltp\.domain_schema_migrations/i.test(trimmed)) {
          return { rows: [] as readonly Row[], rowCount: 0 };
        }
        if (/FAIL_SECOND_STMT/i.test(trimmed)) {
          throw new Error('simulated second statement failure');
        }
        return { rows: [] as readonly Row[], rowCount: 0 };
      },
    };
    const twoStmtSql =
      'CREATE TABLE domain_oltp.step1 (id int);\nCREATE TABLE domain_oltp.FAIL_SECOND_STMT (id int);';
    await assert.rejects(
      () =>
        applyDomainTripleMigrations(failingFallbackExecutor, {
          migrations: [
            {
              filename: '002_partial_fail.sql',
              sql: twoStmtSql,
              sha256: createHash('sha256').update(twoStmtSql, 'utf8').digest('hex'),
            },
          ],
        }),
      /simulated second statement failure/,
    );
    assert.ok(fallbackLog.includes('BEGIN;'));
    assert.ok(fallbackLog.includes('ROLLBACK;'));
    assert.equal(fallbackLog.includes('COMMIT;'), false);
    assert.equal(
      fallbackLog.some((s) => /INSERT INTO domain_oltp\.domain_schema_migrations/i.test(s)),
      false,
    );
  });

  test('CR-R1 MAJOR-2: findDataSourceCatalogHookForSlice discovers and composes hooks even when permissionDataSourceKey is set', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-cr1-major2-'));
    try {
      const baseExt = createSampleExtension();
      const dualHookExt: ApiDomainExtension = {
        ...baseExt,
        dataSourceCatalog: [
          {
            key: 'ds_hook_a',
            permissionDataSourceKey: 'records',
            label: bi('Hook A'),
            description: bi('Primary descriptor with permissionDataSourceKey and hooks'),
            primaryEntityType: 'record',
            sliceName: 'summary_cube',
            targetKind: 'agg_cube',
            fields: [
              { key: 'biz_month', label: bi('Month'), type: 'string' },
              { key: 'dept_id', label: bi('Dept'), type: 'string' },
              { key: 'secret_col', label: bi('Secret'), type: 'string' },
            ],
            authorizeAccess: ({ principal }) => principal.id !== 'usr_blocked_by_a',
            filterRowsByPrincipal: (rows) => rows.filter((r) => r.dept_id !== 'SECRET_DEPT'),
            filterAllowedFields: (fields) => fields.filter((f) => f.key !== 'secret_col'),
            getParquetValueRemaps: () => [
              { column: 'dept_id', matchValues: ['RAW_A'], replacement: 'MASK_A' },
            ],
          },
          {
            key: 'ds_hook_b',
            permissionDataSourceKey: 'records',
            label: bi('Hook B'),
            description: bi('Secondary sibling hook on same slice'),
            primaryEntityType: 'record',
            sliceName: 'summary_cube',
            targetKind: 'agg_cube',
            fields: [
              { key: 'biz_month', label: bi('Month'), type: 'string' },
              { key: 'dept_id', label: bi('Dept'), type: 'string' },
            ],
            authorizeAccess: ({ principal }) => principal.id !== 'usr_blocked_by_b',
            filterRowsByPrincipal: (rows) => rows.filter((r) => r.biz_month !== '2099-99'),
            filterAllowedFields: (fields) => fields.filter((f) => f.key !== 'dept_id'),
            getParquetValueRemaps: () => [
              { column: 'dept_id', matchValues: ['RAW_B'], replacement: 'MASK_B' },
            ],
          },
        ],
      };

      const rt = createPlatformServerRuntime({
        domainExtension: dualHookExt,
        lakeRoot,
        auth: {
          config: resolveAuthConfigFromEnv({
            AUTH_PROVIDER: 'mock',
            AUTH_SESSION_SECRET: TEST_SECRET,
            AUTH_ALLOWED_ORIGINS: ORIGIN,
          }),
        },
        controlPlane: { statePath: null },
      });

      const composed = rt.findDataSourceCatalogHookForSlice('summary_cube');
      assert.ok(composed, 'Descriptor carrying both permissionDataSourceKey and hooks MUST be discovered');

      // authorizeAccess is logical AND across all matching hook descriptors
      assert.equal(
        composed.authorizeAccess?.({ principal: makePrincipal('usr_ok'), effectivePermissions: null }),
        true,
      );
      assert.equal(
        composed.authorizeAccess?.({ principal: makePrincipal('usr_blocked_by_a'), effectivePermissions: null }),
        false,
      );
      assert.equal(
        composed.authorizeAccess?.({ principal: makePrincipal('usr_blocked_by_b'), effectivePermissions: null }),
        false,
      );

      // filterRowsByPrincipal pipes sequentially through both hooks
      const filteredRows = composed.filterRowsByPrincipal?.(
        [
          { biz_month: '2026-01', dept_id: 'DEPT_A' },
          { biz_month: '2026-01', dept_id: 'SECRET_DEPT' },
          { biz_month: '2099-99', dept_id: 'DEPT_A' },
        ],
        { principal: makePrincipal('usr_ok'), effectivePermissions: null },
      );
      assert.deepEqual(filteredRows, [{ biz_month: '2026-01', dept_id: 'DEPT_A' }]);

      // filterAllowedFields intersects sequentially across both hooks
      const filteredFields = composed.filterAllowedFields?.(
        [
          { key: 'biz_month', label: bi('Month'), type: 'string' },
          { key: 'dept_id', label: bi('Dept'), type: 'string' },
          { key: 'secret_col', label: bi('Secret'), type: 'string' },
        ],
        { principal: makePrincipal('usr_ok'), effectivePermissions: null },
      );
      assert.deepEqual(
        filteredFields?.map((f) => f.key),
        ['biz_month'],
      );

      // getParquetValueRemaps concatenates remaps from all matching hooks
      const remaps = composed.getParquetValueRemaps?.({
        principal: makePrincipal('usr_ok'),
        effectivePermissions: null,
      });
      assert.deepEqual(remaps, [
        { column: 'dept_id', matchValues: ['RAW_A'], replacement: 'MASK_A' },
        { column: 'dept_id', matchValues: ['RAW_B'], replacement: 'MASK_B' },
      ]);
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('CR-R1 MINOR-1: compileCerbosPlanToDuckDbWhere preserves NULL semantics & column reference for empty IN under compound negation', () => {
    const whitelist = {
      ledger_row: {
        user_id: { col: 'user_id', duckdbType: 'VARCHAR' as const },
        dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' as const },
      },
    };
    const compiled = compileCerbosPlanToDuckDbWhere(
      {
        kind: 'KIND_CONDITIONAL',
        condition: {
          expression: {
            operator: 'not',
            operands: [
              {
                expression: {
                  operator: 'or',
                  operands: [
                    {
                      expression: {
                        operator: 'in',
                        operands: [{ variable: 'request.resource.attr.user_id' }, { value: [] }],
                      },
                    },
                    {
                      expression: {
                        operator: 'eq',
                        operands: [{ variable: 'request.resource.attr.dept_id' }, { value: 'FIN' }],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
      'ledger_row',
      whitelist,
    );
    assert.equal(compiled.allowed, true);
    assert.match(
      compiled.sql,
      /\(CASE WHEN user_id IS NULL THEN NULL ELSE \(1 = 0\) END\)/,
      `Expected NULL-preserving empty-IN under compound NOT, got: ${compiled.sql}`,
    );

    // Positive (non-negated) empty IN remains compact (1 = 0)
    const positiveEmpty = compileCerbosPlanToDuckDbWhere(
      {
        kind: 'KIND_CONDITIONAL',
        condition: {
          expression: {
            operator: 'in',
            operands: [{ variable: 'request.resource.attr.user_id' }, { value: [] }],
          },
        },
      },
      'ledger_row',
      whitelist,
    );
    assert.equal(positiveEmpty.sql, '(1 = 0)');
  });

  test('CR-R1 MINOR-2: verifySameOriginPost handles string[] cookie and authorization headers consistently', () => {
    const arrayCookieNoOrigin = verifySameOriginPost(
      { headers: { host: 'app.example', cookie: ['bi_sid=signed', 'theme=dark'] } } as unknown as IncomingMessage,
      ['https://app.example'],
      { cookieSecure: true },
    );
    assert.equal(arrayCookieNoOrigin.ok, false);
    assert.equal(arrayCookieNoOrigin.reason, 'missing_origin_and_referer');

    const arrayBearerOverridesCookie = verifySameOriginPost(
      {
        headers: {
          host: 'app.example',
          cookie: ['bi_sid=signed'],
          authorization: ['Bearer jwt-token'],
        },
      } as unknown as IncomingMessage,
      ['https://app.example'],
      { cookieSecure: true },
    );
    assert.equal(arrayBearerOverridesCookie.ok, true);
  });

  test('CR-R1 MINOR-3: ControlPlaneReleasePointerAdapter compensates initial v1 promotion when current-pointer.json mirror write fails', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'wavec-cr1-minor3-'));
    try {
      const store = new InMemoryControlPlaneStore();
      const memStorage = new InMemoryObjectStorageAdapter({ bucket: 'test-bucket' });
      const fileStore = new FileReleasePointerStore(tmpDir);
      const adapter = new ControlPlaneReleasePointerAdapter(fileStore, store, {
        objectStorage: memStorage,
      });

      const parquetBytes = Buffer.from('PAR1-init-v1-PAR1');
      const parquetSha = createHash('sha256').update(parquetBytes).digest('hex');
      await memStorage.putObject('dom-init/lake/v=v1/ads/summary.parquet', parquetBytes);
      const manifest = {
        domainId: 'dom-init',
        dataVersion: 'v1',
        generatedAt: '2026-12-20T00:00:00.000Z',
        isSynthetic: true,
        sourceMode: 'local-synthetic',
        artifacts: [
          {
            name: 'summary',
            path: 'ads/summary.parquet',
            format: 'parquet',
            rowCount: 1,
            byteSize: parquetBytes.byteLength,
            sha256: parquetSha,
          },
        ],
      };
      const manifestStr = JSON.stringify(manifest);
      const manifestSha = createHash('sha256').update(manifestStr, 'utf8').digest('hex');
      await memStorage.putObject('dom-init/lake/v=v1/release-manifest.json', manifestStr);
      await store.registerLakeReleaseVersion({
        domainId: 'dom-init',
        dataVersion: 'v1',
        manifestPath: 'lake/v=v1/release-manifest.json',
        manifestSha256: manifestSha,
        storageBackend: 'memory',
        storageBucket: 'test-bucket',
        storagePrefix: '',
        isSynthetic: true,
        sourceMode: 'local-synthetic',
        manifestJson: manifest,
        artifactCount: 1,
        totalByteSize: parquetBytes.byteLength,
        publishedBy: 'ci',
        publishedAt: '2026-12-20T00:00:00.000Z',
        verifiedAt: '2026-12-20T00:00:00.000Z',
      });

      // Inject failure on initial v1 current-pointer.json write
      let failPointerWrite = true;
      const origPut = memStorage.putObject.bind(memStorage);
      memStorage.putObject = async (key, body, opts) => {
        if (failPointerWrite && key.endsWith('current-pointer.json')) {
          throw new Error('initial mirror write outage');
        }
        return origPut(key, body, opts);
      };

      await assert.rejects(
        () =>
          adapter.promotePointer({
            domainId: 'dom-init',
            targetVersion: 'v1',
            manifestPath: 'lake/v=v1/release-manifest.json',
            switchedBy: 'cli',
          }),
        /initial mirror write outage/,
      );

      // Postgres pointer MUST be compensated to uninitialized (no unmirrored active v1 split-brain)
      const persistedAfterFail = await store.getReleasePointer('dom-init');
      assert.equal(persistedAfterFail?.activeVersion, 'uninitialized');
      assert.equal(persistedAfterFail?.manifestPath, '');

      // Retrying after outage clears succeeds cleanly
      failPointerWrite = false;
      const promoted = await adapter.promotePointer({
        domainId: 'dom-init',
        targetVersion: 'v1',
        manifestPath: 'lake/v=v1/release-manifest.json',
        switchedBy: 'cli',
      });
      assert.equal(promoted.activeVersion, 'v1');
      const rawPtr = await memStorage.getObject('dom-init/current-pointer.json');
      assert.equal((JSON.parse(rawPtr.toString('utf8')) as { activeVersion: string }).activeVersion, 'v1');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
