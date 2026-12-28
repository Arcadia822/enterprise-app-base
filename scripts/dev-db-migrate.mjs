#!/usr/bin/env node
/**
 * Idempotent local PostgreSQL migration runner for the optional Docker dev stack.
 *
 * Applies `db/migrations/*.sql` (control-plane) followed by `db/domain-migrations/*.sql`
 * (domain OLTP, version prefix `domain:`) using the exact same `control.schema_migrations`
 * `(version, checksum)` SHA-256 contract as `scripts/cbictl-lib/db_ops.py` and
 * `packages/platform-core/src/control-plane/pg-executor.ts`.
 *
 * For loopback dev targets (`127.0.0.1`, `localhost`, `::1`), optionally provisions LOGIN
 * credentials for least-privilege runtime roles `app_control_rw` and `app_domain_rw` so
 * local `apps/api` runs under least-privilege roles without superuser access.
 *
 * Usage:
 *   node scripts/dev-db-migrate.mjs [--dry-run] [--json] [--url <pg-url>]
 *     [--skip-role-provision] [--allow-remote-role-provision] [--root <dir>]
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');
export const DOMAIN_MIGRATION_VERSION_PREFIX = 'domain:';

export const DEFAULT_DEV_PG_HOST = '127.0.0.1';
export const DEFAULT_DEV_PG_PORT = '5432';
export const DEFAULT_DEV_PG_DB = 'app_base';
export const DEFAULT_DEV_PG_ADMIN_USER = 'app_admin';
export const DEFAULT_DEV_PG_ADMIN_PASSWORD = 'local_dev_only_pg_admin';
export const DEFAULT_DEV_CONTROL_ROLE_PASSWORD = 'local_dev_only_control_rw';
export const DEFAULT_DEV_DOMAIN_ROLE_PASSWORD = 'local_dev_only_domain_rw';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const FORBIDDEN_PG_QUERY_OVERRIDES = new Set(['host', 'hostaddr', 'port', 'user', 'password']);
const SENSITIVE_PG_QUERY_KEY_RE = /(?:pass|secret|token|key|auth|user|cred)/i;

export class MigrationChecksumError extends Error {
  constructor(version, expectedChecksum, actualChecksum) {
    super(
      `Migration checksum mismatch for ${version}: expected ${expectedChecksum}, got ${actualChecksum}`,
    );
    this.name = 'MigrationChecksumError';
    this.version = version;
    this.expectedChecksum = expectedChecksum;
    this.actualChecksum = actualChecksum;
  }
}

export class RoleProvisionSafetyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RoleProvisionSafetyError';
  }
}

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha256Hex(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function buildDefaultLocalAdminPgUrl(env = process.env) {
  const host = (env.DEV_PG_HOST || DEFAULT_DEV_PG_HOST).trim();
  const port = (env.DEV_PG_PORT || DEFAULT_DEV_PG_PORT).trim();
  const db = (env.DEV_PG_DB || DEFAULT_DEV_PG_DB).trim();
  const user = (env.DEV_PG_ADMIN_USER || DEFAULT_DEV_PG_ADMIN_USER).trim();
  const password = env.DEV_PG_ADMIN_PASSWORD || DEFAULT_DEV_PG_ADMIN_PASSWORD;
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(db)}`;
}

export function redactPgUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username) {
      parsed.username = '***';
    }
    if (parsed.password) {
      parsed.password = '***';
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_PG_QUERY_KEY_RE.test(key)) {
        parsed.searchParams.set(key, '***');
      }
    }
    return parsed.toString();
  } catch {
    return '[REDACTED_PG_URL]';
  }
}

export function isLoopbackPgUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('PostgreSQL URL must be a valid postgres:// or postgresql:// URI');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('PostgreSQL URL must use postgres:// or postgresql:// scheme');
  }
  for (const key of parsed.searchParams.keys()) {
    const normalizedKey = key.trim().toLowerCase();
    if (FORBIDDEN_PG_QUERY_OVERRIDES.has(normalizedKey)) {
      throw new RoleProvisionSafetyError(
        `PostgreSQL URL query parameter "${key}" is forbidden (put connection target in URI authority, not query overrides)`,
      );
    }
  }
  const hostname = parsed.hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(hostname);
}

function loadSqlDir(dirPath, scope, versionPrefix) {
  if (!existsSync(dirPath)) {
    return [];
  }
  const dirStat = lstatSync(dirPath);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Migration directory must be a non-symlink directory: ${dirPath}`);
  }

  const fileNames = readdirSync(dirPath)
    .filter((name) => name.toLowerCase().endsWith('.sql'))
    .sort(compareCodePoints);

  const migrations = [];
  for (const fileName of fileNames) {
    const fullPath = path.join(dirPath, fileName);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink migration file: ${fullPath}`);
    }
    if (!stat.isFile()) {
      continue;
    }
    const sql = readFileSync(fullPath, 'utf8');
    const stem = fileName.replace(/\.sql$/i, '');
    migrations.push({
      scope,
      version: `${versionPrefix}${stem}`,
      fileName,
      filePath: fullPath,
      checksum: sha256Hex(sql),
      sql,
    });
  }
  return migrations;
}

export function loadAllMigrations(repoRoot = DEFAULT_REPO_ROOT) {
  const controlDir = path.join(repoRoot, 'db', 'migrations');
  if (!existsSync(controlDir)) {
    throw new Error(`Control-plane migrations directory does not exist: ${controlDir}`);
  }
  const controlMigrations = loadSqlDir(controlDir, 'control', '');
  const domainDir = path.join(repoRoot, 'db', 'domain-migrations');
  const domainMigrations = loadSqlDir(domainDir, 'domain', DOMAIN_MIGRATION_VERSION_PREFIX);
  return [...controlMigrations, ...domainMigrations];
}

export function parseMigrateArgs(argv, env = process.env) {
  let repoRoot = DEFAULT_REPO_ROOT;
  let pgUrl =
    (env.CONTROL_PLANE_ADMIN_PG_URL || '').trim() ||
    (env.MIGRATION_DATABASE_URL || '').trim() ||
    buildDefaultLocalAdminPgUrl(env);
  let dryRun = false;
  let json = false;
  let skipRoleProvision = false;
  let allowRemoteRoleProvision = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--skip-role-provision') {
      skipRoleProvision = true;
    } else if (arg === '--allow-remote-role-provision') {
      allowRemoteRoleProvision = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--url') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--url requires a postgres:// connection string');
      }
      pgUrl = next.trim();
    } else if (arg === '--root') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--root requires a repository directory path');
      }
      repoRoot = path.resolve(next);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    repoRoot,
    pgUrl,
    dryRun,
    json,
    skipRoleProvision,
    allowRemoteRoleProvision,
    help,
    controlRolePassword: env.DEV_PG_CONTROL_PASSWORD || DEFAULT_DEV_CONTROL_ROLE_PASSWORD,
    domainRolePassword: env.DEV_PG_DOMAIN_PASSWORD || DEFAULT_DEV_DOMAIN_ROLE_PASSWORD,
  };
}

function validateRolePassword(password, roleName) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new RoleProvisionSafetyError(`Password for role ${roleName} must be non-empty`);
  }
  if (/[\0\r\n]/.test(password)) {
    throw new RoleProvisionSafetyError(
      `Password for role ${roleName} must not contain NUL or newline characters`,
    );
  }
}

export async function provisionLocalDevRoles(tx, options = {}) {
  const {
    pgUrl,
    allowRemoteRoleProvision = false,
    controlRolePassword = DEFAULT_DEV_CONTROL_ROLE_PASSWORD,
    domainRolePassword = DEFAULT_DEV_DOMAIN_ROLE_PASSWORD,
  } = options;

  if (pgUrl && !isLoopbackPgUrl(pgUrl) && !allowRemoteRoleProvision) {
    throw new RoleProvisionSafetyError(
      'Refusing to provision local dev role passwords on a non-loopback PostgreSQL host ' +
        '(pass --skip-role-provision or --allow-remote-role-provision if intentional).',
    );
  }

  const roleSpecs = [
    { roleName: 'app_control_rw', password: controlRolePassword },
    { roleName: 'app_domain_rw', password: domainRolePassword },
  ];

  const provisionedRoles = [];
  for (const spec of roleSpecs) {
    validateRolePassword(spec.password, spec.roleName);
    const existsRes = await tx.query(
      'SELECT 1 AS ok FROM pg_roles WHERE rolname = $1;',
      [spec.roleName],
    );
    if (!existsRes.rows || existsRes.rows.length === 0) {
      continue;
    }
    // Transaction-local set_config + format('%I' / '%L') avoids interpolating credentials into SQL.
    await tx.query("SELECT set_config('app.dev_role_pw', $1, true);", [spec.password]);
    await tx.query(
      `DO $$
       BEGIN
         EXECUTE format(
           'ALTER ROLE %I WITH LOGIN PASSWORD %L',
           '${spec.roleName}',
           current_setting('app.dev_role_pw')
         );
       END
       $$;`,
    );
    await tx.query("SELECT set_config('app.dev_role_pw', '', true);");
    provisionedRoles.push(spec.roleName);
  }

  return provisionedRoles;
}

export async function runLocalMigrations(options) {
  const {
    repoRoot = DEFAULT_REPO_ROOT,
    migrations: explicitMigrations,
    executor,
    pgUrl,
    dryRun = false,
    skipRoleProvision = false,
    allowRemoteRoleProvision = false,
    controlRolePassword = DEFAULT_DEV_CONTROL_ROLE_PASSWORD,
    domainRolePassword = DEFAULT_DEV_DOMAIN_ROLE_PASSWORD,
  } = options;

  const migrations = explicitMigrations ?? loadAllMigrations(repoRoot);
  const redactedUrl = pgUrl ? redactPgUrl(pgUrl) : null;
  const loopback = pgUrl ? isLoopbackPgUrl(pgUrl) : true;

  if (!skipRoleProvision && !loopback && !allowRemoteRoleProvision) {
    throw new RoleProvisionSafetyError(
      'Refusing to provision local dev role passwords on a non-loopback PostgreSQL host ' +
        '(pass --skip-role-provision or --allow-remote-role-provision if intentional).',
    );
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      targetUrl: redactedUrl,
      loopback,
      total: migrations.length,
      controlCount: migrations.filter((m) => m.scope === 'control').length,
      domainCount: migrations.filter((m) => m.scope === 'domain').length,
      plannedMigrations: migrations.map((m) => ({
        scope: m.scope,
        version: m.version,
        fileName: m.fileName,
        checksum: m.checksum,
      })),
      applied: [],
      skipped: [],
      provisionedRoles: [],
      plannedRoleProvision: !skipRoleProvision ? ['app_control_rw', 'app_domain_rw'] : [],
    };
  }

  if (!executor || typeof executor.withTransaction !== 'function') {
    throw new Error('runLocalMigrations requires a PgPoolLike executor with withTransaction()');
  }

  return executor.withTransaction(async (tx) => {
    await tx.query('CREATE SCHEMA IF NOT EXISTS control;');
    await tx.query(
      `CREATE TABLE IF NOT EXISTS control.schema_migrations (
        version TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );`,
    );

    const existing = await tx.query(
      'SELECT version, checksum FROM control.schema_migrations ORDER BY version ASC;',
    );
    const appliedChecksums = new Map();
    for (const row of existing.rows || []) {
      appliedChecksums.set(row.version, row.checksum);
    }

    const applied = [];
    const skipped = [];

    for (const migration of migrations) {
      const recorded = appliedChecksums.get(migration.version);
      if (recorded !== undefined) {
        if (recorded !== migration.checksum) {
          throw new MigrationChecksumError(migration.version, recorded, migration.checksum);
        }
        skipped.push(migration.version);
        continue;
      }

      await tx.query(migration.sql);
      await tx.query(
        'INSERT INTO control.schema_migrations (version, checksum) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING;',
        [migration.version, migration.checksum],
      );
      applied.push(migration.version);
    }

    let provisionedRoles = [];
    if (!skipRoleProvision) {
      provisionedRoles = await provisionLocalDevRoles(tx, {
        pgUrl,
        allowRemoteRoleProvision,
        controlRolePassword,
        domainRolePassword,
      });
    }

    return {
      ok: true,
      dryRun: false,
      targetUrl: redactedUrl,
      loopback,
      total: migrations.length,
      controlCount: migrations.filter((m) => m.scope === 'control').length,
      domainCount: migrations.filter((m) => m.scope === 'domain').length,
      applied,
      skipped,
      provisionedRoles,
    };
  });
}

export function createNodePgExecutor(connectionString) {
  const req = createRequire(new URL('../packages/platform-core/package.json', import.meta.url));
  const { Pool } = req('pg');
  const pool = new Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 10_000,
    application_name: 'enterprise-app-base-dev-migrate',
  });

  return {
    async query(sql, params) {
      const res = await pool.query(sql, params ? [...params] : undefined);
      return {
        rows: Array.isArray(res.rows) ? res.rows : [],
        rowCount: typeof res.rowCount === 'number' ? res.rowCount : 0,
      };
    },
    async withTransaction(fn) {
      const client = await pool.connect();
      const tx = {
        async query(sql, params) {
          const res = await client.query(sql, params ? [...params] : undefined);
          return {
            rows: Array.isArray(res.rows) ? res.rows : [],
            rowCount: typeof res.rowCount === 'number' ? res.rowCount : 0,
          };
        },
      };
      let begun = false;
      let committed = false;
      let releaseErr;
      try {
        await client.query('BEGIN');
        begun = true;
        const result = await fn(tx);
        await client.query('COMMIT');
        committed = true;
        return result;
      } catch (err) {
        if (!begun) {
          releaseErr = err instanceof Error ? err : true;
        } else if (!committed) {
          try {
            await client.query('ROLLBACK');
          } catch (rbErr) {
            releaseErr = rbErr instanceof Error ? rbErr : true;
          }
        }
        throw err;
      } finally {
        client.release(releaseErr);
      }
    },
    async close() {
      await pool.end();
    },
  };
}

async function main() {
  const rawArgv = process.argv.slice(2);
  const wantsJson = rawArgv.includes('--json');
  let executor = null;
  try {
    const args = parseMigrateArgs(rawArgv, process.env);
    if (args.help) {
      console.log(
        'Usage: node scripts/dev-db-migrate.mjs [--dry-run] [--json] [--url <pg-url>] [--skip-role-provision] [--allow-remote-role-provision] [--root <dir>]',
      );
      process.exit(0);
    }

    if (!args.dryRun) {
      executor = createNodePgExecutor(args.pgUrl);
    }

    const report = await runLocalMigrations({
      repoRoot: args.repoRoot,
      executor,
      pgUrl: args.pgUrl,
      dryRun: args.dryRun,
      skipRoleProvision: args.skipRoleProvision,
      allowRemoteRoleProvision: args.allowRemoteRoleProvision,
      controlRolePassword: args.controlRolePassword,
      domainRolePassword: args.domainRolePassword,
    });

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report.dryRun) {
      console.log(
        `[dev-db-migrate] DRY-RUN: ${report.total} migrations (${report.controlCount} control, ${report.domainCount} domain) targeting ${report.targetUrl}`,
      );
    } else {
      console.log(
        `[dev-db-migrate] PASS: applied ${report.applied.length}, skipped ${report.skipped.length} (total ${report.total}), provisioned roles: ${report.provisionedRoles.join(', ') || 'none'}.`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      console.error(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(`[dev-db-migrate] ERROR: ${message}`);
    }
    process.exitCode = 1;
  } finally {
    if (executor && typeof executor.close === 'function') {
      await executor.close().catch(() => {});
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  await main();
}
