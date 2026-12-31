import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { loadControlPlaneMigrations } from '../src/control-plane/pg-executor.ts';
import { loadDomainTripleMigrations } from '../src/data/triple-migrations.ts';
import {
  authDeviceCodeInsertSchema,
  authDeviceCodeSelectSchema,
  authOauthTransactionSelectSchema,
  authPermAuditLogInsertSchema,
  authPermAuditLogSelectSchema,
  authSecurityEpochInsertSchema,
  authSecurityEpochSelectSchema,
  authSessionInsertSchema,
  authSessionSelectSchema,
  cerbosPolicyInsertSchema,
  cerbosPolicySelectSchema,
  CONTROL_PLANE_APPEND_ONLY_TABLES,
  CONTROL_PLANE_PG_SCHEMAS,
  CONTROL_PLANE_SCHEMA_TABLES,
  CONTROL_PLANE_VALIDATORS,
  dailyReportArchiveSelectSchema,
  dataReleasePointerHistorySelectSchema,
  dataReleasePointerSelectSchema,
  entityTriplesInsertSchema,
  entityTriplesSelectSchema,
  etlBatchAuditSelectSchema,
  etlFieldBindingSelectSchema,
  lakeReleaseVersionInsertSchema,
  lakeReleaseVersionSelectSchema,
  loginAllowlistInsertSchema,
  loginAllowlistSelectSchema,
  orgDepartmentSelectSchema,
  orgUserInsertSchema,
  orgUserSelectSchema,
  permissionsPolicyConfigSelectSchema,
  reportRoutinesSelectSchema,
  reportRunsInsertSchema,
  reportRunsSelectSchema,
  reportScheduleLeasesInsertSchema,
  reportScheduleLeasesSelectSchema,
  savedViewsInsertSchema,
  savedViewsSelectSchema,
  schemaMigrationsSelectSchema,
  userRoleAssignmentsInsertSchema,
  userRoleAssignmentsSelectSchema,
  type AuthSecurityEpochRow,
  type SavedViewTableRow,
} from '../src/control-plane/schema/index.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const GENERATOR_SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'generate-migration.mjs');
const DEV_MIGRATE_SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'dev-db-migrate.mjs');

interface BaselineMigrationEntry {
  readonly scope: 'control' | 'domain';
  readonly version: string;
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

interface BaselineManifest {
  readonly schemaVersion: number;
  readonly algorithm: string;
  readonly encoding: string;
  readonly frozenCount: number;
  readonly policy: string;
  readonly migrations: readonly BaselineMigrationEntry[];
}

interface MigrationViolation {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

interface BaselineVerificationReport {
  readonly ok: boolean;
  readonly manifestPath: string;
  readonly frozenCount: number;
  readonly verifiedCount: number;
  readonly postBaselineCount: number;
  readonly violations: readonly MigrationViolation[];
}

interface GenerateMigrationResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly scope: 'control' | 'domain';
  readonly version: string;
  readonly fileName: string;
  readonly relativePath: string;
  readonly filePath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly baselineVerifiedCount: number;
  readonly sql: string;
}

interface GenerateMigrationModule {
  readonly BaselineChecksumError: new (
    message: string,
    violations?: readonly MigrationViolation[],
  ) => Error;
  readonly MigrationGeneratorError: new (message: string) => Error;
  readonly loadBaselineManifest: (repoRoot?: string) => BaselineManifest;
  readonly verifyBaselineChecksums: (repoRoot?: string) => BaselineVerificationReport;
  readonly auditAdditiveMigrationSql: (
    sql: string,
    scope: 'control' | 'domain',
    relPath?: string,
  ) => readonly MigrationViolation[];
  readonly generateAdditiveMigration: (options: {
    readonly repoRoot?: string;
    readonly scope?: 'control' | 'domain';
    readonly name: string;
    readonly tableName?: string;
    readonly dryRun?: boolean;
  }) => GenerateMigrationResult;
  readonly renderAdditiveMigrationTemplate: (options: {
    readonly scope: 'control' | 'domain';
    readonly version: string;
    readonly slug: string;
    readonly tableName?: string;
  }) => string;
}

interface DevMigrateModule {
  readonly loadAllMigrations: (repoRoot?: string) => readonly {
    readonly scope: 'control' | 'domain';
    readonly version: string;
    readonly fileName: string;
    readonly checksum: string;
  }[];
}

const generatorMod = (await import(
  pathToFileURL(GENERATOR_SCRIPT_PATH).href
)) as GenerateMigrationModule;
const devMigrateMod = (await import(
  pathToFileURL(DEV_MIGRATE_SCRIPT_PATH).href
)) as DevMigrateModule;

const {
  auditAdditiveMigrationSql,
  BaselineChecksumError,
  generateAdditiveMigration,
  loadBaselineManifest,
  MigrationGeneratorError,
  renderAdditiveMigrationTemplate,
  verifyBaselineChecksums,
} = generatorMod;
const { loadAllMigrations } = devMigrateMod;

function sha256File(absPath: string): { bytes: number; sha256: string } {
  const buf = readFileSync(absPath);
  return {
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

function createTempMigrationRepo(): string {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'cp-schema-migrations-'));
  cpSync(join(REPO_ROOT, 'db', 'migrations'), join(tmpRoot, 'db', 'migrations'), {
    recursive: true,
  });
  cpSync(join(REPO_ROOT, 'db', 'domain-migrations'), join(tmpRoot, 'db', 'domain-migrations'), {
    recursive: true,
  });
  return tmpRoot;
}

/**
 * Parses cumulative `CREATE TABLE IF NOT EXISTS <schema>.<table> (...)` and
 * `ALTER TABLE <schema>.<table> ADD COLUMN IF NOT EXISTS <col>` DDL from all frozen SQL files.
 */
function extractSqlTablesAndColumns(sqlFiles: readonly string[]): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();

  for (const rawSql of sqlFiles) {
    const sql = rawSql
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/--[^\r\n]*/g, '');

    // Extract CREATE TABLE blocks by matching balanced parentheses.
    const createRe = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z_]+\.[a-z_]+)\s*\(/gi;
    let createMatch: RegExpExecArray | null;
    while ((createMatch = createRe.exec(sql)) !== null) {
      const tableKey = createMatch[1].toLowerCase();
      let depth = 1;
      let i = createRe.lastIndex;
      const start = i;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '(') depth += 1;
        else if (sql[i] === ')') depth -= 1;
        i += 1;
      }
      const body = sql.slice(start, i - 1);
      const colSet = tables.get(tableKey) ?? new Set<string>();
      tables.set(tableKey, colSet);

      // Split top-level comma-separated entries inside CREATE TABLE (...).
      let nested = 0;
      let itemStart = 0;
      const items: string[] = [];
      for (let j = 0; j < body.length; j += 1) {
        const ch = body[j];
        if (ch === '(') nested += 1;
        else if (ch === ')') nested -= 1;
        else if (ch === ',' && nested === 0) {
          items.push(body.slice(itemStart, j).trim());
          itemStart = j + 1;
        }
      }
      const tail = body.slice(itemStart).trim();
      if (tail) items.push(tail);

      for (const item of items) {
        if (/^(?:PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY|CONSTRAINT)\b/i.test(item)) {
          continue;
        }
        const colMatch = /^([a-z_][a-z0-9_]*)\s+/i.exec(item);
        if (colMatch) {
          colSet.add(colMatch[1].toLowerCase());
        }
      }
    }

    // Extract ALTER TABLE <schema>.<table> ADD COLUMN [IF NOT EXISTS] <col> ... (including multi-clause ALTERs)
    const alterRe = /ALTER\s+TABLE\s+([a-z_]+\.[a-z_]+)\s+([^;]+);/gi;
    let alterMatch: RegExpExecArray | null;
    while ((alterMatch = alterRe.exec(sql)) !== null) {
      const tableKey = alterMatch[1].toLowerCase();
      const clause = alterMatch[2];
      const addColRe = /ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)\b/gi;
      let colMatch: RegExpExecArray | null;
      while ((colMatch = addColRe.exec(clause)) !== null) {
        const colSet = tables.get(tableKey);
        assert.ok(colSet, `ALTER TABLE referenced unknown table ${tableKey}`);
        colSet.add(colMatch[1].toLowerCase());
      }
    }
  }

  return tables;
}

describe('Frozen baseline migration checksums (.baseline-checksums.json)', () => {
  test('matches every frozen control-plane and domain migration byte-for-byte', () => {
    const manifest = loadBaselineManifest(REPO_ROOT);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.algorithm, 'sha256');
    assert.equal(manifest.frozenCount, 14);
    assert.equal(manifest.migrations.length, 14);

    const controlEntries = manifest.migrations.filter((m) => m.scope === 'control');
    const domainEntries = manifest.migrations.filter((m) => m.scope === 'domain');
    assert.equal(controlEntries.length, 12);
    assert.equal(domainEntries.length, 2);

    for (const entry of manifest.migrations) {
      const absPath = join(REPO_ROOT, entry.path);
      assert.ok(existsSync(absPath), `Missing frozen migration: ${entry.path}`);
      const stat = lstatSync(absPath);
      assert.equal(stat.isSymbolicLink(), false, `Frozen migration must not be a symlink: ${entry.path}`);
      assert.equal(stat.isFile(), true);

      const actual = sha256File(absPath);
      assert.equal(actual.bytes, entry.bytes, `Byte size drift in ${entry.path}`);
      assert.equal(actual.sha256, entry.sha256, `SHA-256 drift in ${entry.path}`);
    }

    // Cross-check against all repository migration loaders for 100% checksum consistency.
    const pgControlMigrations = loadControlPlaneMigrations(join(REPO_ROOT, 'db', 'migrations'));
    const domainTripleMigrations = loadDomainTripleMigrations(
      join(REPO_ROOT, 'db', 'domain-migrations'),
    );
    const devAllMigrations = loadAllMigrations(REPO_ROOT);

    assert.equal(pgControlMigrations.length, 13);
    assert.equal(domainTripleMigrations.length, 3);
    assert.equal(devAllMigrations.length, 16);

    for (let i = 0; i < controlEntries.length; i += 1) {
      assert.equal(pgControlMigrations[i].version, controlEntries[i].version);
      assert.equal(pgControlMigrations[i].checksum, controlEntries[i].sha256);
      assert.equal(devAllMigrations[i].version, controlEntries[i].version);
      assert.equal(devAllMigrations[i].checksum, controlEntries[i].sha256);
    }

    for (let i = 0; i < domainEntries.length; i += 1) {
      assert.equal(`domain:${domainTripleMigrations[i].filename.replace(/\.sql$/, '')}`, domainEntries[i].version);
      assert.equal(domainTripleMigrations[i].sha256, domainEntries[i].sha256);
      assert.equal(devAllMigrations[pgControlMigrations.length + i].version, domainEntries[i].version);
      assert.equal(devAllMigrations[pgControlMigrations.length + i].checksum, domainEntries[i].sha256);
    }

    const report = verifyBaselineChecksums(REPO_ROOT);
    assert.equal(report.ok, true, `Unexpected violations: ${JSON.stringify(report.violations)}`);
    assert.equal(report.verifiedCount, 14);
    assert.equal(report.postBaselineCount, 2);

    // Verify CLI --verify --json exits 0 and reports 14/14 verified
    const cliProc = spawnSync(
      process.execPath,
      [GENERATOR_SCRIPT_PATH, '--verify', '--json', '--root', REPO_ROOT],
      { encoding: 'utf8' },
    );
    assert.equal(cliProc.status, 0, cliProc.stderr);
    const cliReport = JSON.parse(cliProc.stdout) as BaselineVerificationReport;
    assert.equal(cliReport.ok, true);
    assert.equal(cliReport.verifiedCount, 14);
  });

  test('fails closed on 1-byte mutation, deletion, or symlink substitution of a frozen migration', () => {
    const tmpRoot = createTempMigrationRepo();
    try {
      // 1-byte edit in control migration
      const targetControl = join(tmpRoot, 'db', 'migrations', '0001_extensions_and_schemas.sql');
      const originalSql = readFileSync(targetControl, 'utf8');
      writeFileSync(targetControl, `${originalSql}\n`, 'utf8');

      const driftReport = verifyBaselineChecksums(tmpRoot);
      assert.equal(driftReport.ok, false);
      assert.ok(driftReport.violations.some((v) => v.code === 'CHECKSUM_MISMATCH'));

      assert.throws(
        () =>
          generateAdditiveMigration({
            repoRoot: tmpRoot,
            scope: 'control',
            name: 'blocked_by_drift',
            dryRun: true,
          }),
        BaselineChecksumError,
      );

      // Restore control migration and mutate domain migration by 1 byte
      writeFileSync(targetControl, originalSql, 'utf8');
      const targetDomain = join(tmpRoot, 'db', 'domain-migrations', '0001_domain_triples.sql');
      const originalDomainSql = readFileSync(targetDomain, 'utf8');
      writeFileSync(targetDomain, `${originalDomainSql} `, 'utf8');

      const domainDriftReport = verifyBaselineChecksums(tmpRoot);
      assert.equal(domainDriftReport.ok, false);
      assert.ok(
        domainDriftReport.violations.some(
          (v) => v.code === 'CHECKSUM_MISMATCH' && v.path === 'db/domain-migrations/0001_domain_triples.sql',
        ),
      );

      // Delete domain migration -> MISSING_FROZEN_MIGRATION
      unlinkSync(targetDomain);
      const missingReport = verifyBaselineChecksums(tmpRoot);
      assert.equal(missingReport.ok, false);
      assert.ok(missingReport.violations.some((v) => v.code === 'MISSING_FROZEN_MIGRATION'));

      // Replace with symlink -> SYMLINK_FROZEN_MIGRATION
      const decoyPath = join(tmpRoot, 'decoy.sql');
      writeFileSync(decoyPath, originalDomainSql, 'utf8');
      symlinkSync(decoyPath, targetDomain);
      const symlinkReport = verifyBaselineChecksums(tmpRoot);
      assert.equal(symlinkReport.ok, false);
      assert.ok(symlinkReport.violations.some((v) => v.code === 'SYMLINK_FROZEN_MIGRATION'));

      // Restore domain file, then drop 0012 from manifest & decrement frozenCount -> MUST fail closed (P1-2)
      unlinkSync(targetDomain);
      writeFileSync(targetDomain, originalDomainSql, 'utf8');
      const manifestPath = join(tmpRoot, 'db', 'migrations', '.baseline-checksums.json');
      const tampered = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        frozenCount: number;
        migrations: BaselineMigrationEntry[];
      };
      tampered.migrations = tampered.migrations.filter(
        (m) => m.version !== '0012_multi_replica_state_sync',
      );
      tampered.frozenCount = tampered.migrations.length;
      writeFileSync(manifestPath, JSON.stringify(tampered, null, 2), 'utf8');
      assert.throws(() => verifyBaselineChecksums(tmpRoot), BaselineChecksumError);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Single-source Drizzle schema parity with SQL migrations 0001..0013 + domain 0001..0003', () => {
  test('matches every schema, table, column, composite PK, and FK cascade 1:1', () => {
    const pgControlMigrations = loadControlPlaneMigrations(join(REPO_ROOT, 'db', 'migrations'));
    const domainTripleMigrations = loadDomainTripleMigrations(
      join(REPO_ROOT, 'db', 'domain-migrations'),
    );
    const sqlContents = [
      ...pgControlMigrations.map((m) => m.sql),
      ...domainTripleMigrations.map((m) => m.sql),
    ];
    const sqlTables = extractSqlTablesAndColumns(sqlContents);

    // 4 schemas: auth, cerbos_policies, control, domain_oltp
    assert.deepEqual(
      new Set(Object.keys(CONTROL_PLANE_PG_SCHEMAS)),
      new Set(['auth', 'cerbos_policies', 'control', 'domain_oltp']),
    );

    const drizzleTableKeys = new Set(Object.keys(CONTROL_PLANE_SCHEMA_TABLES));
    const sqlTableKeys = new Set(sqlTables.keys());
    assert.equal(drizzleTableKeys.size, 35);
    assert.deepEqual(
      drizzleTableKeys,
      sqlTableKeys,
      'Drizzle schema table set must match cumulative SQL DDL 1:1',
    );

    // Validator registry must cover every single table 1:1.
    assert.deepEqual(new Set(Object.keys(CONTROL_PLANE_VALIDATORS)), drizzleTableKeys);

    // Verify exact column parity for all 28 tables.
    for (const [tableKey, drizzleTable] of Object.entries(CONTROL_PLANE_SCHEMA_TABLES)) {
      const cfg = getTableConfig(drizzleTable);
      const expectedSchema = tableKey.split('.')[0];
      const expectedName = tableKey.split('.')[1];
      assert.equal(cfg.schema, expectedSchema, `Schema mismatch for ${tableKey}`);
      assert.equal(cfg.name, expectedName, `Table name mismatch for ${tableKey}`);

      const drizzleCols = new Set(cfg.columns.map((c) => c.name));
      const sqlCols = new Set(sqlTables.get(tableKey) ?? []);
      assert.deepEqual(
        drizzleCols,
        sqlCols,
        `Column mismatch for ${tableKey} (Drizzle vs cumulative SQL DDL)`,
      );
    }

    // Verify critical composite PKs (including 0010 saved_views (domain_id, id)).
    const savedViewsCfg = getTableConfig(CONTROL_PLANE_SCHEMA_TABLES['control.saved_views']);
    assert.equal(savedViewsCfg.primaryKeys.length, 1);
    assert.deepEqual(
      savedViewsCfg.primaryKeys[0].columns.map((c) => c.name),
      ['domain_id', 'id'],
    );

    const entityTriplesCfg = getTableConfig(CONTROL_PLANE_SCHEMA_TABLES['domain_oltp.entity_triples']);
    assert.equal(entityTriplesCfg.primaryKeys.length, 1);
    assert.deepEqual(
      entityTriplesCfg.primaryKeys[0].columns.map((c) => c.name),
      ['domain_id', 'entity_type', 'subject_id', 'predicate'],
    );

    // Verify ON DELETE CASCADE foreign keys.
    const fkTables = [
      'cerbos_policies.policy_ancestor',
      'control.report_runs',
      'control.user_role_assignments',
      'control.login_allowlist',
      'control.report_schedule_leases',
    ] as const;
    for (const tableKey of fkTables) {
      const cfg = getTableConfig(CONTROL_PLANE_SCHEMA_TABLES[tableKey]);
      assert.ok(cfg.foreignKeys.length >= 1, `Expected foreign key on ${tableKey}`);
      for (const fk of cfg.foreignKeys) {
        assert.equal(fk.onDelete, 'cascade', `Expected ON DELETE CASCADE on ${tableKey}`);
      }
    }

    // Verify append-only / immutable registry.
    assert.deepEqual(CONTROL_PLANE_APPEND_ONLY_TABLES, [
      'auth.auth_perm_audit_log',
      'cerbos_policies.policy_revision',
      'control.lake_release_version',
      'control.data_release_pointer_history',
    ]);
  });
});

describe('Drizzle-Zod / Zod schema round-trip validation and CHECK constraint enforcement', () => {
  const now = new Date('2026-12-28T12:00:00.000Z');
  const later = new Date('2026-12-29T12:00:00.000Z');

  test('validates select and insert round-trips across auth, cerbos_policies, control, and domain_oltp', () => {
    const dept = orgDepartmentSelectSchema.parse({
      dept_id: 'dept_root',
      external_provider: 'oidc',
      external_id: 'ext_root',
      department_id: 'tenant_dept_01',
      dept_name: 'Engineering',
      parent_dept_id: null,
      ancestor_ids: ['dept_root'],
      leader_user_ids: ['u_lead'],
      is_deleted: false,
      unresolved_parent: false,
      last_event_ts: 1700000000,
      last_event_id: 'evt_1',
      updated_at: now,
    });
    assert.equal(dept.department_id, 'tenant_dept_01');

    const user = orgUserSelectSchema.parse({
      user_id: 'u_1',
      external_provider: 'oidc',
      external_subject_id: 'sub_1',
      display_name: 'Alice',
      primary_dept_id: 'dept_root',
      dept_ids: ['dept_root'],
      ancestor_dept_ids: ['dept_root'],
      status: 'active',
      roles: ['platform_user'],
      attributes: { email: 'alice@example.com' },
      perm_version: 2,
      is_synthetic: false,
      last_event_ts: 1700000001,
      last_event_id: 'evt_2',
      resigned_at: null,
      updated_at: now,
    });
    assert.equal(user.status, 'active');

    const epoch: AuthSecurityEpochRow = authSecurityEpochSelectSchema.parse({
      id: 1,
      global_epoch: 3,
      mcp_enabled: true,
      kill_switch_active: false,
      policy_revision: 7,
      session_revision: 11,
      org_revision: 5,
      triggered_by: 'u_admin',
      reason: 'routine rotation',
      updated_at: now,
    });
    assert.equal(epoch.session_revision, 11);
    assert.equal(epoch.org_revision, 5);

    const encrypted = new Uint8Array([1, 2, 3, 4]);
    const session = authSessionSelectSchema.parse({
      session_id: 'sess_1',
      user_id: 'u_1',
      provider_id: 'oidc',
      client_type: 'WEB',
      device_code_id: null,
      status: 'active',
      user_snapshot_json: { userId: 'u_1', displayName: 'Alice' },
      upstream_tokens_enc: encrypted,
      upstream_token_version: 1,
      security_epoch: 3,
      perm_version: 2,
      perm_hash: 'abc123',
      expires_at: later,
      revoked_at: null,
      revoke_reason: null,
      last_seen_at: now,
      created_at: now,
    });
    assert.deepEqual(session.upstream_tokens_enc, encrypted);

    const oauthTx = authOauthTransactionSelectSchema.parse({
      state: 'state_123',
      provider_id: 'oidc',
      return_to: '/dashboard',
      code_verifier: 'verifier_xyz',
      code_challenge: 'challenge_xyz',
      redirect_uri: 'https://app.example.com/api/auth/callback',
      nonce: 'nonce_1',
      persona_id: null,
      bind_token_hash: 'sha256_hash',
      created_at: now,
      expires_at: later,
    });
    assert.equal(oauthTx.state, 'state_123');

    const policy = cerbosPolicySelectSchema.parse({
      id: 42,
      policy_key: 'resource.dashboard.v1',
      domain_id: 'template-demo',
      kind: 'resource',
      name: 'dashboard',
      version: 'default',
      scope: '',
      description: 'Default dashboard access policy',
      disabled: false,
      definition: Buffer.from('{"apiVersion":"api.cerbos.dev/v1"}'),
      definition_json: { apiVersion: 'api.cerbos.dev/v1' },
      updated_at: now,
    });
    assert.equal(policy.policy_key, 'resource.dashboard.v1');

    const savedView: SavedViewTableRow = savedViewsSelectSchema.parse({
      id: 'sv_1',
      domain_id: 'template-demo',
      user_id: 'u_1',
      scope: 'overview',
      name: 'My Q4 View',
      config_json: { filters: { region: 'apac' } },
      order_index: 0,
      created_at: now,
      updated_at: now,
    });
    assert.equal(savedView.domain_id, 'template-demo');

    const savedViewInsert = savedViewsInsertSchema.parse({
      id: 'sv_2',
      user_id: 'u_1',
      scope: 'overview',
      name: 'Minimal View',
      config_json: {},
    });
    assert.equal(savedViewInsert.id, 'sv_2');

    // Verify all remaining control-plane validators accept canonical rows
    schemaMigrationsSelectSchema.parse({
      version: '0001_extensions_and_schemas',
      checksum: '6d955bc4788623d999044d48da460056c1a1d003337925f250853811a6d6a748',
      applied_at: now,
    });
    etlFieldBindingSelectSchema.parse({
      domain_id: 'template-demo',
      source_app_token: 'app_tok',
      source_table_id: 'tbl_1',
      field_id: 'fld_1',
      field_key: 'revenue',
      canonical_column: 'revenue_amt',
      field_type: 2,
      etl_contract: 'CRITICAL',
      display_name: 'Revenue',
      updated_at: now,
    });
    dataReleasePointerSelectSchema.parse({
      domain_id: 'template-demo',
      active_version: 'v20261228',
      previous_version: null,
      manifest_path: 'releases/v20261228/manifest.json',
      switched_by: 'SYSTEM',
      switched_at: now,
      manifest_sha256: '0'.repeat(64),
      storage_backend: 'local',
      storage_bucket: null,
      storage_prefix: '',
      is_synthetic: true,
      source_mode: 'local-synthetic',
      pointer_revision: 1,
      batch_id: 'batch_1',
    });
    etlBatchAuditSelectSchema.parse({
      batch_id: 'batch_1',
      domain_id: 'template-demo',
      status: 'PASSED',
      gate_summary: { gatesPassed: true },
      row_counts: { ledger: 1200 },
      started_at: now,
      completed_at: later,
    });
    dailyReportArchiveSelectSchema.parse({
      report_id: 1,
      domain_id: 'template-demo',
      report_date: '2026-12-28',
      dept_id: 'dept_root',
      report_type: 'DAILY',
      data_cutoff_date: '2026-12-27',
      is_fallback_yesterday: false,
      metrics_json: { total: 42 },
      rendered_zh: '日报',
      rendered_en: 'Daily Report',
      created_at: now,
    });
    lakeReleaseVersionSelectSchema.parse({
      domain_id: 'template-demo',
      data_version: 'v20261228',
      manifest_path: 'releases/v20261228/manifest.json',
      manifest_sha256: 'a'.repeat(64),
      artifact_count: 5,
      total_byte_size: 102400,
      storage_backend: 'local',
      storage_bucket: null,
      storage_prefix: '',
      is_synthetic: true,
      source_mode: 'local-synthetic',
      manifest_json: { files: [] },
      published_by: 'SYSTEM',
      published_at: now,
      verified_at: now,
    });
    dataReleasePointerHistorySelectSchema.parse({
      history_id: 1,
      domain_id: 'template-demo',
      action: 'PROMOTE',
      from_version: null,
      to_version: 'v20261228',
      manifest_path: 'releases/v20261228/manifest.json',
      manifest_sha256: 'a'.repeat(64),
      pointer_revision: 1,
      switched_by: 'SYSTEM',
      reason: 'initial publish',
      switched_at: now,
    });
    permissionsPolicyConfigSelectSchema.parse({
      domain_id: 'template-demo',
      config_json: { schemaVersion: 3 },
      updated_by: 'u_admin',
      updated_at: now,
    });
    reportRoutinesSelectSchema.parse({
      id: 'rt_1',
      domain_id: 'template-demo',
      owner_user_id: 'u_1',
      name: 'Morning Digest',
      instruction: 'Summarize KPIs',
      schedule_json: { cron: '0 9 * * *' },
      sources_json: ['summary_cube'],
      destination: 'workspace',
      model: 'auto',
      enabled: true,
      next_run_at: later,
      last_run_at: null,
      created_at: now,
      updated_at: now,
    });
    reportRunsSelectSchema.parse({
      run_id: 'run_1',
      routine_id: 'rt_1',
      domain_id: 'template-demo',
      owner_user_id: 'u_1',
      trigger_kind: 'schedule',
      status: 'success',
      summary: 'All KPIs healthy',
      snapshot_json: { kpi: 100 },
      analysis_json: { note: 'ok' },
      delivery_json: { channel: 'workspace', delivered: true },
      ai_mode: 'structured_fallback',
      model: null,
      started_at: now,
      completed_at: later,
      duration_ms: 420,
      error: null,
    });
    userRoleAssignmentsSelectSchema.parse({
      domain_id: 'template-demo',
      user_id: 'u_1',
      role_id: 'platform_admin',
      order_index: 0,
      assigned_by: 'u_root',
      assigned_at: now,
    });
    loginAllowlistSelectSchema.parse({
      domain_id: 'template-demo',
      entry_type: 'email',
      entry_value: 'alice@example.com',
      created_by: 'u_root',
      created_at: now,
    });
    reportScheduleLeasesSelectSchema.parse({
      lease_key: 'rt_1:2026-12-28T09:00:00Z',
      domain_id: 'template-demo',
      routine_id: 'rt_1',
      scheduled_slot: now,
      owner_id: 'pod-1',
      fence_token: 1,
      status: 'acquired',
      acquired_at: now,
      expires_at: later,
      completed_at: null,
      run_id: null,
      last_error: null,
      updated_at: now,
    });
    authDeviceCodeSelectSchema.parse({
      device_code_id: 'dc_1',
      device_code_hash: 'hash_1',
      user_code: 'ABCD-1234',
      client_id: 'mcp-cli',
      scope: 'read',
      status: 'PENDING',
      approved_user_id: null,
      interval_sec: 5,
      last_polled_at: null,
      expires_at: later,
      created_at: now,
    });
    authPermAuditLogSelectSchema.parse({
      audit_id: 1,
      occurred_at: now,
      actor_user_id: 'u_admin',
      target_user_id: 'u_1',
      event_action: 'role.assign',
      channel: 'ADMIN_API',
      resource_kind: 'permissions',
      perm_hash: 'hash_abc',
      decision: 'ALLOW',
      detail_json: { roleId: 'platform_admin' },
    });

    // All 5 valid discriminated-union variants of domain_oltp.entity_triples
    const validTriples = [
      { object_type: 'text' as const, object_text: 'hello', object_num: null, object_bool: null, object_json: null, object_ref: null },
      { object_type: 'num' as const, object_text: null, object_num: 3.14, object_bool: null, object_json: null, object_ref: null },
      { object_type: 'bool' as const, object_text: null, object_num: null, object_bool: true, object_json: null, object_ref: null },
      { object_type: 'json' as const, object_text: null, object_num: null, object_bool: null, object_json: { nested: [1, 2] }, object_ref: null },
      { object_type: 'ref' as const, object_text: null, object_num: null, object_bool: null, object_json: null, object_ref: 'entity:42' },
    ];
    for (const variant of validTriples) {
      const parsed = entityTriplesSelectSchema.parse({
        domain_id: 'template_demo',
        entity_type: 'customer_account',
        subject_id: 'subj-001',
        predicate: 'attr_value',
        ...variant,
        version: 1,
        created_at: now,
        updated_at: now,
        updated_by: 'u_1',
      });
      assert.equal(parsed.object_type, variant.object_type);
    }
  });

  test('rejects inputs violating PostgreSQL CHECK constraints and discriminated unions', () => {
    assert.equal(authSecurityEpochInsertSchema.safeParse({ id: 2 }).success, false);
    assert.equal(
      orgUserInsertSchema.safeParse({
        user_id: 'u_bad',
        external_provider: 'oidc',
        external_subject_id: 'sub_bad',
        display_name: 'Bad',
        primary_dept_id: 'd1',
        status: 'suspended',
      }).success,
      false,
    );
    assert.equal(
      authSessionInsertSchema.safeParse({
        session_id: 's_bad',
        user_id: 'u_1',
        provider_id: 'oidc',
        client_type: 'CLI',
        user_snapshot_json: {},
        security_epoch: 1,
        perm_version: 1,
        perm_hash: 'h',
        expires_at: later,
      }).success,
      false,
    );
    assert.equal(
      authDeviceCodeInsertSchema.safeParse({
        device_code_id: 'dc_bad',
        device_code_hash: 'h',
        user_code: 'CODE',
        client_id: 'c',
        scope: 's',
        status: 'INVALID',
        expires_at: later,
      }).success,
      false,
    );
    assert.equal(
      authPermAuditLogInsertSchema.safeParse({
        event_action: 'test',
        channel: 'UNKNOWN_CHANNEL',
        decision: 'ALLOW',
      }).success,
      false,
    );
    assert.equal(
      cerbosPolicyInsertSchema.safeParse({
        id: 1,
        policy_key: 'k',
        kind: 'resource',
        name: 'n',
        definition: 'not-bytes',
      }).success,
      false,
    );
    assert.equal(
      lakeReleaseVersionInsertSchema.safeParse({
        domain_id: 'd',
        data_version: 'v1',
        manifest_path: 'm',
        manifest_sha256: 's',
        artifact_count: -1,
        total_byte_size: 100,
        manifest_json: {},
      }).success,
      false,
    );
    assert.equal(
      userRoleAssignmentsInsertSchema.safeParse({
        domain_id: 'd',
        user_id: '   ',
        role_id: 'admin',
      }).success,
      false,
    );
    assert.equal(
      loginAllowlistInsertSchema.safeParse({
        domain_id: 'd',
        entry_type: 'phone',
        entry_value: '12345',
      }).success,
      false,
    );
    assert.equal(
      reportRunsInsertSchema.safeParse({
        run_id: 'r1',
        routine_id: 'rt1',
        domain_id: 'd',
        owner_user_id: 'u1',
        trigger_kind: 'cron',
        status: 'success',
        summary: 's',
        ai_mode: 'llm',
        started_at: now,
        completed_at: later,
      }).success,
      false,
    );
    assert.equal(
      reportScheduleLeasesInsertSchema.safeParse({
        lease_key: 'lk',
        domain_id: 'd',
        routine_id: 'rt1',
        scheduled_slot: now,
        owner_id: 'o',
        status: 'released',
        expires_at: later,
      }).success,
      false,
    );

    // Entity triple discriminated-union violations:
    // 1. Missing active column for object_type = 'text'
    assert.equal(
      entityTriplesInsertSchema.safeParse({
        domain_id: 'template_demo',
        entity_type: 'item',
        subject_id: 's1',
        predicate: 'label',
        object_type: 'text',
        object_text: null,
      }).success,
      false,
    );
    // 2. Two value columns populated simultaneously
    assert.equal(
      entityTriplesInsertSchema.safeParse({
        domain_id: 'template_demo',
        entity_type: 'item',
        subject_id: 's1',
        predicate: 'label',
        object_type: 'text',
        object_text: 'ok',
        object_num: 99,
      }).success,
      false,
    );
    // 3. Invalid domain_id regex / version < 1
    assert.equal(
      entityTriplesInsertSchema.safeParse({
        domain_id: 'INVALID DOMAIN!',
        entity_type: 'item',
        subject_id: 's1',
        predicate: 'label',
        object_type: 'text',
        object_text: 'ok',
        version: 0,
      }).success,
      false,
    );

    // 4. Calendar date validation (P2-1): reject impossible dates, accept leap day
    assert.equal(
      dailyReportArchiveSelectSchema.safeParse({
        report_id: 1,
        domain_id: 'template-demo',
        report_date: '2026-02-30',
        dept_id: 'dept_root',
        report_type: 'DAILY',
        data_cutoff_date: '2026-12-27',
        is_fallback_yesterday: false,
        metrics_json: {},
        rendered_zh: '',
        rendered_en: '',
        created_at: now,
      }).success,
      false,
    );
    assert.equal(
      dailyReportArchiveSelectSchema.safeParse({
        report_id: 1,
        domain_id: 'template-demo',
        report_date: '2024-02-29',
        dept_id: 'dept_root',
        report_type: 'DAILY',
        data_cutoff_date: '2024-02-28',
        is_fallback_yesterday: false,
        metrics_json: {},
        rendered_zh: '',
        rendered_en: '',
        created_at: now,
      }).success,
      true,
    );

    // 5. PostgreSQL char_length(btrim(...)) Unicode code-point & ASCII space semantics (P2-2)
    assert.equal(
      entityTriplesInsertSchema.safeParse({
        domain_id: 'template_demo',
        entity_type: 'item',
        subject_id: '🚀'.repeat(128), // 128 Unicode code points (256 UTF-16 code units)
        predicate: 'label',
        object_type: 'text',
        object_text: 'ok',
      }).success,
      true,
    );
    assert.equal(
      entityTriplesInsertSchema.safeParse({
        domain_id: 'template_demo',
        entity_type: 'item',
        subject_id: '🚀'.repeat(129),
        predicate: 'label',
        object_type: 'text',
        object_text: 'ok',
      }).success,
      false,
    );

    // 6. DOUBLE PRECISION finite range (P2-3): accept 1e20, reject NaN/Infinity
    assert.equal(
      entityTriplesInsertSchema.safeParse({
        domain_id: 'template_demo',
        entity_type: 'item',
        subject_id: 's1',
        predicate: 'metric',
        object_type: 'num',
        object_num: 1e20,
      }).success,
      true,
    );
    assert.equal(
      entityTriplesInsertSchema.safeParse({
        domain_id: 'template_demo',
        entity_type: 'item',
        subject_id: 's1',
        predicate: 'metric',
        object_type: 'num',
        object_num: Number.POSITIVE_INFINITY,
      }).success,
      false,
    );

    // 7. PostgreSQL INTEGER 32-bit upper bound enforcement (P2-5)
    assert.equal(
      lakeReleaseVersionInsertSchema.safeParse({
        domain_id: 'd',
        data_version: 'v1',
        manifest_path: 'm',
        manifest_sha256: 's',
        artifact_count: 3_000_000_000,
        total_byte_size: 100,
        manifest_json: {},
      }).success,
      false,
    );
    assert.equal(
      entityTriplesInsertSchema.safeParse({
        domain_id: 'template_demo',
        entity_type: 'item',
        subject_id: 's1',
        predicate: 'label',
        object_type: 'text',
        object_text: 'ok',
        version: 3_000_000_000,
      }).success,
      false,
    );
  });
});

describe('Additive migration generator & least-privilege safety audit (scripts/generate-migration.mjs)', () => {
  test('generates sequential additive control and domain migrations without altering frozen files', () => {
    const tmpRoot = createTempMigrationRepo();
    try {
      // Dry-run emits nothing on disk
      const dryRunResult = generateAdditiveMigration({
        repoRoot: tmpRoot,
        scope: 'control',
        name: 'dry_run_preview',
        dryRun: true,
      });
      assert.equal(dryRunResult.ok, true);
      assert.equal(dryRunResult.relativePath, 'db/migrations/0014_dry_run_preview.sql');
      assert.equal(existsSync(dryRunResult.filePath), false);

      // Control-plane additive migration 0014
      const controlResult = generateAdditiveMigration({
        repoRoot: tmpRoot,
        scope: 'control',
        name: 'audit_export_jobs',
      });
      assert.equal(controlResult.ok, true);
      assert.equal(controlResult.version, '0014_audit_export_jobs');
      assert.equal(controlResult.relativePath, 'db/migrations/0014_audit_export_jobs.sql');
      assert.ok(existsSync(controlResult.filePath));
      assert.match(controlResult.sql, /CREATE TABLE IF NOT EXISTS control\.audit_export_jobs/);
      assert.match(
        controlResult.sql,
        /GRANT SELECT, INSERT, UPDATE, DELETE ON control\.audit_export_jobs TO app_control_rw;/,
      );
      assert.match(
        controlResult.sql,
        /REVOKE ALL PRIVILEGES ON control\.audit_export_jobs FROM app_domain_rw;/,
      );

      // Domain OLTP additive migration 0004
      const domainResult = generateAdditiveMigration({
        repoRoot: tmpRoot,
        scope: 'domain',
        name: 'entity_tags',
      });
      assert.equal(domainResult.ok, true);
      assert.equal(domainResult.version, 'domain:0004_entity_tags');
      assert.equal(domainResult.relativePath, 'db/domain-migrations/0004_entity_tags.sql');
      assert.ok(existsSync(domainResult.filePath));
      assert.match(domainResult.sql, /CREATE TABLE IF NOT EXISTS domain_oltp\.entity_tags/);
      assert.match(
        domainResult.sql,
        /GRANT SELECT, INSERT, UPDATE, DELETE ON domain_oltp\.entity_tags TO app_domain_rw;/,
      );
      assert.match(
        domainResult.sql,
        /REVOKE ALL PRIVILEGES ON domain_oltp\.entity_tags FROM app_control_rw;/,
      );

      // Full verifier passes with 14 frozen + 4 audited post-baseline migrations
      const postReport = verifyBaselineChecksums(tmpRoot);
      assert.equal(postReport.ok, true, JSON.stringify(postReport.violations));
      assert.equal(postReport.verifiedCount, 14);
      assert.equal(postReport.postBaselineCount, 4);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('rejects invalid slugs, scope/table mismatches, and unsafe additive migration SQL', () => {
    const tmpRoot = createTempMigrationRepo();
    try {
      for (const badName of ['../escape', 'UpperCase', 'bad-dash', '9leading_digit', 'a']) {
        assert.throws(
          () => generateAdditiveMigration({ repoRoot: tmpRoot, name: badName, dryRun: true }),
          MigrationGeneratorError,
        );
      }

      assert.throws(
        () =>
          generateAdditiveMigration({
            repoRoot: tmpRoot,
            scope: 'domain',
            name: 'bad_scope_table',
            tableName: 'control.forbidden_table',
            dryRun: true,
          }),
        MigrationGeneratorError,
      );

      assert.throws(
        () =>
          generateAdditiveMigration({
            repoRoot: tmpRoot,
            scope: 'control',
            name: 'bad_scope_table',
            tableName: 'domain_oltp.forbidden_table',
            dryRun: true,
          }),
        MigrationGeneratorError,
      );

      // Unsafe SQL audit checks
      const auditViolationsDestructive = auditAdditiveMigrationSql(
        'DROP TABLE control.saved_views; GRANT SELECT ON control.saved_views TO app_control_rw;',
        'control',
      );
      assert.ok(auditViolationsDestructive.some((v) => v.code === 'DESTRUCTIVE_DDL'));

      const auditViolationsNonIdempotent = auditAdditiveMigrationSql(
        'CREATE TABLE control.foo (id TEXT PRIMARY KEY); GRANT SELECT ON control.foo TO app_control_rw;',
        'control',
      );
      assert.ok(auditViolationsNonIdempotent.some((v) => v.code === 'NON_IDEMPOTENT_DDL'));

      const auditViolationsAppendOnly = auditAdditiveMigrationSql(
        'GRANT SELECT, UPDATE, DELETE ON auth.auth_perm_audit_log TO app_control_rw;',
        'control',
      );
      assert.ok(auditViolationsAppendOnly.some((v) => v.code === 'APPEND_ONLY_VIOLATION'));

      const auditViolationsMissingGrant = auditAdditiveMigrationSql(
        'CREATE TABLE IF NOT EXISTS control.foo (id TEXT PRIMARY KEY);',
        'control',
      );
      assert.ok(auditViolationsMissingGrant.some((v) => v.code === 'MISSING_LEAST_PRIVILEGE_GRANT'));

      const auditViolationsCrossRole = auditAdditiveMigrationSql(
        'CREATE TABLE IF NOT EXISTS domain_oltp.ext (id TEXT PRIMARY KEY); GRANT SELECT ON domain_oltp.ext TO app_domain_rw; GRANT SELECT ON domain_oltp.ext TO app_control_rw;',
        'domain',
      );
      assert.ok(auditViolationsCrossRole.some((v) => v.code === 'CROSS_ROLE_PRIVILEGE_LEAK'));

      // Regression tests for CR Round 1 P1-1 bypass vectors:
      // (a) Semicolon-less trailing EOF GRANT on append-only table
      const eofGrantBypass = auditAdditiveMigrationSql(
        'CREATE TABLE IF NOT EXISTS control.foo (id TEXT PRIMARY KEY); GRANT SELECT ON control.foo TO app_control_rw; GRANT UPDATE ON auth.auth_perm_audit_log TO app_control_rw',
        'control',
      );
      assert.ok(eofGrantBypass.some((v) => v.code === 'APPEND_ONLY_VIOLATION'));

      // (b) GRANT UPDATE ON ALL TABLES IN SCHEMA
      const allTablesBypass = auditAdditiveMigrationSql(
        'GRANT UPDATE ON ALL TABLES IN SCHEMA auth TO app_control_rw;',
        'control',
      );
      assert.ok(allTablesBypass.some((v) => v.code === 'OVERBROAD_GRANT'));

      // (c) Comment token-gluing & quoted identifiers
      const commentGlueBypass = auditAdditiveMigrationSql(
        'DROP/*x*/TABLE control.saved_views; TRUNCATE "auth"."auth_perm_audit_log"; GRANT SELECT ON control.foo TO app_control_rw;',
        'control',
      );
      assert.ok(commentGlueBypass.filter((v) => v.code === 'DESTRUCTIVE_DDL').length >= 2);

      // (d) Line-comment sequence inside SQL string literal followed by DROP TABLE
      const stringCommentBypass = auditAdditiveMigrationSql(
        "CREATE TABLE IF NOT EXISTS control.foo (a TEXT DEFAULT ('--')); DROP TABLE control.saved_views; GRANT SELECT ON control.foo TO app_control_rw;",
        'control',
      );
      assert.ok(stringCommentBypass.some((v) => v.code === 'DESTRUCTIVE_DDL'));

      // (e) Role membership grant & WITH GRANT OPTION
      const roleMemberBypass = auditAdditiveMigrationSql(
        'GRANT app_control_rw TO PUBLIC; GRANT SELECT ON control.foo TO app_control_rw WITH GRANT OPTION;',
        'control',
      );
      assert.ok(roleMemberBypass.some((v) => v.code === 'ROLE_MEMBERSHIP_GRANT_FORBIDDEN'));
      assert.ok(roleMemberBypass.some((v) => v.code === 'PRIVILEGE_ESCALATION'));

      // (f) Dynamic SQL inside DO block & ALTER TABLE DROP COLUMN
      const dynamicDoBypass = auditAdditiveMigrationSql(
        "DO $$ BEGIN EXECUTE 'DROP ' || 'TABLE control.saved_views'; END $$; ALTER TABLE auth.org_user DROP COLUMN attributes; GRANT SELECT ON control.foo TO app_control_rw;",
        'control',
      );
      assert.ok(dynamicDoBypass.some((v) => v.code === 'DYNAMIC_SQL_FORBIDDEN'));
      assert.ok(dynamicDoBypass.some((v) => v.code === 'DESTRUCTIVE_DDL'));

      // (g) BIGSERIAL column without sequence GRANT USAGE
      const serialMissingSeqGrant = auditAdditiveMigrationSql(
        'CREATE TABLE IF NOT EXISTS control.foo (id BIGSERIAL PRIMARY KEY); GRANT SELECT, INSERT ON control.foo TO app_control_rw;',
        'control',
      );
      assert.ok(serialMissingSeqGrant.some((v) => v.code === 'MISSING_SEQUENCE_GRANT'));

      // (h) Schema-only GRANT USAGE is insufficient & arbitrary role (postgres) rejected
      const schemaOnlyGrant = auditAdditiveMigrationSql(
        'GRANT USAGE ON SCHEMA control TO app_control_rw; GRANT SELECT ON control.foo TO postgres;',
        'control',
      );
      assert.ok(schemaOnlyGrant.some((v) => v.code === 'MISSING_LEAST_PRIVILEGE_GRANT'));
      assert.ok(schemaOnlyGrant.some((v) => v.code === 'CROSS_ROLE_PRIVILEGE_LEAK'));

      // (i) Direct template renderer rejects newline injection in version/slug (P2-6)
      assert.throws(
        () =>
          renderAdditiveMigrationTemplate({
            scope: 'control',
            version: '0013_ok\nDROP TABLE control.saved_views;',
            slug: 'ok_slug',
          }),
        MigrationGeneratorError,
      );

      // (j) Paired CHECK constraint widening is allowed; unpaired or non-CHECK DROP CONSTRAINT is rejected
      const pairedCheckWidening = auditAdditiveMigrationSql(
        `ALTER TABLE auth.auth_perm_audit_log DROP CONSTRAINT IF EXISTS auth_perm_audit_log_channel_check;
         ALTER TABLE auth.auth_perm_audit_log ADD CONSTRAINT auth_perm_audit_log_channel_check CHECK (channel IN ('WEB', 'WEBHOOK'));
         CREATE TABLE IF NOT EXISTS control.foo (id TEXT PRIMARY KEY);
         GRANT SELECT ON control.foo TO app_control_rw;`,
        'control',
      );
      assert.equal(pairedCheckWidening.length, 0, JSON.stringify(pairedCheckWidening));

      const unpairedDropConstraint = auditAdditiveMigrationSql(
        `ALTER TABLE auth.auth_perm_audit_log DROP CONSTRAINT IF EXISTS auth_perm_audit_log_channel_check;
         CREATE TABLE IF NOT EXISTS control.foo (id TEXT PRIMARY KEY);
         GRANT SELECT ON control.foo TO app_control_rw;`,
        'control',
      );
      assert.ok(unpairedDropConstraint.some((v) => v.code === 'DESTRUCTIVE_DDL'));

      const nonCheckDropConstraint = auditAdditiveMigrationSql(
        `ALTER TABLE auth.org_user DROP CONSTRAINT IF EXISTS org_user_external_provider_external_subject_id_key;
         ALTER TABLE auth.org_user ADD CONSTRAINT org_user_external_provider_external_subject_id_key UNIQUE (external_provider, external_subject_id);
         CREATE TABLE IF NOT EXISTS control.foo (id TEXT PRIMARY KEY);
         GRANT SELECT ON control.foo TO app_control_rw;`,
        'control',
      );
      assert.ok(nonCheckDropConstraint.some((v) => v.code === 'DESTRUCTIVE_DDL'));

      // Writing an unsafe post-baseline 0014 migration causes verifyBaselineChecksums to fail closed
      writeFileSync(
        join(tmpRoot, 'db', 'migrations', '0014_unsafe_audit_mutation.sql'),
        'GRANT DELETE ON auth.auth_perm_audit_log TO app_control_rw;\n',
        'utf8',
      );
      const unsafeReport = verifyBaselineChecksums(tmpRoot);
      assert.equal(unsafeReport.ok, false);
      assert.ok(unsafeReport.violations.some((v) => v.code === 'APPEND_ONLY_VIOLATION'));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Server-side schema isolation', () => {
  test('browser/UI packages never depend on drizzle-orm or drizzle-zod', () => {
    const clientPackagePaths = [
      'packages/bi-shell/package.json',
      'packages/app-shell/package.json',
      'packages/ui-kit/package.json',
      'apps/web/package.json',
    ];
    for (const rel of clientPackagePaths) {
      const pkg = JSON.parse(readFileSync(join(REPO_ROOT, rel), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      assert.equal('drizzle-orm' in allDeps, false, `${rel} must not depend on drizzle-orm`);
      assert.equal('drizzle-zod' in allDeps, false, `${rel} must not depend on drizzle-zod`);
    }
  });
});
