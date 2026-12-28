#!/usr/bin/env node
/**
 * CNPG-Safe Additive Migration Generator & Frozen Baseline Checksum Verifier.
 *
 * Enforces two non-negotiable production invariants:
 *   1. Historical baseline migrations listed in `db/migrations/.baseline-checksums.json`
 *      (`db/migrations/0001..0012.sql` and `db/domain-migrations/0001..0002.sql`) are
 *      strictly immutable — even a 1-byte change fails closed to protect CNPG
 *      `control.schema_migrations` SHA-256 verification.
 *   2. Every new migration MUST be additive, sequential (`0013_*.sql` or `0003_*.sql`+),
 *      idempotent (`IF NOT EXISTS`), and carry least-privilege role grants (`app_control_rw`
 *      for control-plane or `app_domain_rw` for `domain_oltp`) without weakening append-only
 *      audit/release tables.
 *
 * Usage:
 *   node scripts/generate-migration.mjs --verify [--json] [--root <dir>]
 *   node scripts/generate-migration.mjs --name <slug> [--scope control|domain]
 *     [--table <schema.table>] [--dry-run] [--json] [--root <dir>]
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);

export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
export const BASELINE_MANIFEST_REL_PATH = 'db/migrations/.baseline-checksums.json';
export const DOMAIN_MIGRATION_VERSION_PREFIX = 'domain:';
export const MIGRATION_FILENAME_RE = /^(\d{4})_([a-z][a-z0-9_]{1,63})\.sql$/;
export const MIGRATION_SLUG_RE = /^[a-z][a-z0-9_]{1,63}$/;
export const QUALIFIED_TABLE_RE = /^(auth|cerbos_policies|control|domain_oltp)\.([a-z][a-z0-9_]{1,62})$/;

const APPEND_ONLY_TABLES = [
  'auth.auth_perm_audit_log',
  'cerbos_policies.policy_revision',
  'control.lake_release_version',
  'control.data_release_pointer_history',
];

const RUNTIME_ROLES = [
  'app_control_rw',
  'app_domain_rw',
  'bi_analytics_ro',
  'bi_readonly',
  'etl_writer',
];

export class BaselineChecksumError extends Error {
  constructor(message, violations = []) {
    super(message);
    this.name = 'BaselineChecksumError';
    this.violations = violations;
  }
}

export class MigrationGeneratorError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MigrationGeneratorError';
  }
}

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha256Hex(content) {
  if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
    return createHash('sha256').update(content).digest('hex');
  }
  return createHash('sha256').update(String(content), 'utf8').digest('hex');
}

function assertPathWithinRoot(canonicalRoot, targetPath, label) {
  const rel = path.relative(canonicalRoot, targetPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new BaselineChecksumError(`Refusing ${label} outside repository root: ${targetPath}`);
  }
}

function stripSqlComments(sql) {
  // Remove block comments (/* ... */) and line comments (-- ...) while preserving newlines.
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\r\n]*/g, '');
}

export function loadBaselineManifest(repoRoot = DEFAULT_REPO_ROOT) {
  const resolvedRoot = path.resolve(repoRoot);
  if (!existsSync(resolvedRoot)) {
    throw new BaselineChecksumError(`Repository root does not exist: ${resolvedRoot}`);
  }
  const canonicalRoot = realpathSync(resolvedRoot);
  const manifestPath = path.join(canonicalRoot, BASELINE_MANIFEST_REL_PATH);
  if (!existsSync(manifestPath)) {
    throw new BaselineChecksumError(`Frozen baseline manifest not found: ${manifestPath}`);
  }
  const manifestStat = lstatSync(manifestPath);
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new BaselineChecksumError(
      `Frozen baseline manifest must be a regular non-symlink file: ${manifestPath}`,
    );
  }
  assertPathWithinRoot(canonicalRoot, realpathSync(manifestPath), 'baseline manifest');

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new BaselineChecksumError(`Failed to parse baseline manifest JSON: ${msg}`);
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.schemaVersion !== 1 ||
    parsed.algorithm !== 'sha256' ||
    !Array.isArray(parsed.migrations) ||
    parsed.migrations.length === 0
  ) {
    throw new BaselineChecksumError(
      'Invalid baseline manifest structure (expected schemaVersion=1, algorithm="sha256", non-empty migrations array)',
    );
  }

  if (parsed.frozenCount !== parsed.migrations.length) {
    throw new BaselineChecksumError(
      `Baseline manifest frozenCount (${parsed.frozenCount}) does not match migrations.length (${parsed.migrations.length})`,
    );
  }

  const seenVersions = new Set();
  const seenPaths = new Set();
  for (const entry of parsed.migrations) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      (entry.scope !== 'control' && entry.scope !== 'domain') ||
      typeof entry.version !== 'string' ||
      typeof entry.path !== 'string' ||
      typeof entry.bytes !== 'number' ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes <= 0 ||
      typeof entry.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(entry.sha256)
    ) {
      throw new BaselineChecksumError(
        `Invalid baseline manifest entry: ${JSON.stringify(entry)}`,
      );
    }
    if (seenVersions.has(entry.version)) {
      throw new BaselineChecksumError(`Duplicate baseline migration version: ${entry.version}`);
    }
    if (seenPaths.has(entry.path)) {
      throw new BaselineChecksumError(`Duplicate baseline migration path: ${entry.path}`);
    }
    seenVersions.add(entry.version);
    seenPaths.add(entry.path);
  }

  return parsed;
}

/**
 * Audit a post-baseline additive SQL migration for CNPG safety and least-privilege grants.
 */
export function auditAdditiveMigrationSql(sql, scope, relPath = '<migration>') {
  const violations = [];
  const cleaned = stripSqlComments(sql);
  const trimmed = cleaned.trim();

  if (trimmed.length === 0) {
    violations.push({
      code: 'EMPTY_MIGRATION',
      path: relPath,
      message: 'Migration SQL contains no executable statements',
    });
    return violations;
  }

  // 1. Disallow destructive DDL in additive migrations.
  const destructivePatterns = [
    { re: /\bDROP\s+TABLE\b/i, label: 'DROP TABLE' },
    { re: /\bDROP\s+SCHEMA\b/i, label: 'DROP SCHEMA' },
    { re: /\bTRUNCATE\s+(?:TABLE\s+)?[a-z_]/i, label: 'TRUNCATE' },
  ];
  for (const { re, label } of destructivePatterns) {
    // Allow "REVOKE ... TRUNCATE ON" (which is a privilege revocation, not a TRUNCATE statement)
    if (label === 'TRUNCATE') {
      const withoutRevoke = cleaned.replace(/\bREVOKE\b[^;]*;/gi, '');
      if (re.test(withoutRevoke)) {
        violations.push({
          code: 'DESTRUCTIVE_DDL',
          path: relPath,
          message: `Additive migration must not contain destructive statement: ${label}`,
        });
      }
      continue;
    }
    if (re.test(cleaned)) {
      violations.push({
        code: 'DESTRUCTIVE_DDL',
        path: relPath,
        message: `Additive migration must not contain destructive statement: ${label}`,
      });
    }
  }

  // 2. Enforce idempotent DDL markers on CREATE TABLE / CREATE INDEX / ADD COLUMN.
  if (/\bCREATE\s+TABLE\b(?!\s+IF\s+NOT\s+EXISTS\b)/i.test(cleaned)) {
    violations.push({
      code: 'NON_IDEMPOTENT_DDL',
      path: relPath,
      message: 'CREATE TABLE must use IF NOT EXISTS for idempotent replay safety',
    });
  }
  if (/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b(?!\s+(?:CONCURRENTLY\s+)?IF\s+NOT\s+EXISTS\b)/i.test(cleaned)) {
    violations.push({
      code: 'NON_IDEMPOTENT_DDL',
      path: relPath,
      message: 'CREATE INDEX must use IF NOT EXISTS for idempotent replay safety',
    });
  }
  if (/\bADD\s+COLUMN\b(?!\s+IF\s+NOT\s+EXISTS\b)/i.test(cleaned)) {
    violations.push({
      code: 'NON_IDEMPOTENT_DDL',
      path: relPath,
      message: 'ALTER TABLE ... ADD COLUMN must use IF NOT EXISTS for idempotent replay safety',
    });
  }

  // 3. Disallow privilege escalation (SUPERUSER / BYPASSRLS / CREATEROLE / CREATEDB / GRANT ALL).
  if (/\b(?:SUPERUSER|BYPASSRLS|CREATEROLE|CREATEDB)\b/i.test(cleaned)) {
    violations.push({
      code: 'PRIVILEGE_ESCALATION',
      path: relPath,
      message: 'Migration must not grant SUPERUSER, BYPASSRLS, CREATEROLE, or CREATEDB',
    });
  }
  if (/\bGRANT\s+ALL(?:\s+PRIVILEGES)?\b/i.test(cleaned)) {
    violations.push({
      code: 'OVERBROAD_GRANT',
      path: relPath,
      message: 'Migration must not use GRANT ALL; enumerate explicit least-privilege grants',
    });
  }

  // 4. Preserve append-only / immutable tables (never GRANT UPDATE/DELETE/TRUNCATE).
  const grantStatements = cleaned.match(/\bGRANT\b[^;]*;/gi) || [];
  for (const stmt of grantStatements) {
    for (const immutableTable of APPEND_ONLY_TABLES) {
      const tableEscaped = immutableTable.replace('.', '\\.');
      const bareTable = immutableTable.split('.')[1];
      const touchesImmutable =
        new RegExp(`\\b${tableEscaped}\\b`, 'i').test(stmt) ||
        new RegExp(`\\b${bareTable}\\b`, 'i').test(stmt);
      if (touchesImmutable && /\b(?:UPDATE|DELETE|TRUNCATE)\b/i.test(stmt)) {
        violations.push({
          code: 'APPEND_ONLY_VIOLATION',
          path: relPath,
          message: `Must never GRANT UPDATE/DELETE/TRUNCATE on immutable table ${immutableTable}`,
        });
      }
    }
  }

  // 5. Require least-privilege grant section for the scope's runtime role.
  const expectedRole = scope === 'domain' ? 'app_domain_rw' : 'app_control_rw';
  const hasExpectedRoleGrant = grantStatements.some((stmt) =>
    new RegExp(`\\bTO\\s+[^;]*\\b${expectedRole}\\b`, 'i').test(stmt),
  );
  if (!hasExpectedRoleGrant) {
    violations.push({
      code: 'MISSING_LEAST_PRIVILEGE_GRANT',
      path: relPath,
      message: `Additive ${scope} migration must include an explicit least-privilege GRANT ... TO ${expectedRole}`,
    });
  }

  // 6. Enforce cross-scope role isolation: domain migrations must not grant to control/analytics roles,
  //    and control migrations must not grant write privileges to read-only or domain roles.
  const forbiddenWriteRoles =
    scope === 'domain'
      ? ['app_control_rw', 'bi_analytics_ro', 'bi_readonly', 'etl_writer', 'public']
      : ['app_domain_rw', 'bi_analytics_ro', 'bi_readonly', 'public'];
  for (const stmt of grantStatements) {
    const isWriteGrant = /\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\b/i.test(stmt);
    for (const forbiddenRole of forbiddenWriteRoles) {
      const targetsRole = new RegExp(`\\bTO\\s+[^;]*\\b${forbiddenRole}\\b`, 'i').test(stmt);
      if (targetsRole && (scope === 'domain' || isWriteGrant)) {
        violations.push({
          code: 'CROSS_ROLE_PRIVILEGE_LEAK',
          path: relPath,
          message: `Scope '${scope}' migration must not grant ${isWriteGrant ? 'write ' : ''}privileges to role '${forbiddenRole}'`,
        });
      }
    }
  }

  return violations;
}

function scanScopeSqlFiles(canonicalRoot, scope) {
  const relDir = scope === 'domain' ? 'db/domain-migrations' : 'db/migrations';
  const dirPath = path.join(canonicalRoot, relDir);
  if (!existsSync(dirPath)) {
    return { relDir, dirPath, files: [], violations: [] };
  }
  const dirStat = lstatSync(dirPath);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return {
      relDir,
      dirPath,
      files: [],
      violations: [
        {
          code: 'INVALID_MIGRATION_DIR',
          path: relDir,
          message: `Migration directory must be a non-symlink directory: ${relDir}`,
        },
      ],
    };
  }

  const violations = [];
  const files = [];
  const seenSeq = new Map();
  const names = readdirSync(dirPath)
    .filter((name) => name.toLowerCase().endsWith('.sql'))
    .toSorted(compareCodePoints);

  let prevSeq = 0;
  for (const fileName of names) {
    const relPath = `${relDir}/${fileName}`;
    const fullPath = path.join(dirPath, fileName);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      violations.push({
        code: 'SYMLINK_MIGRATION',
        path: relPath,
        message: `Refusing non-regular or symlink migration file: ${relPath}`,
      });
      continue;
    }

    const match = MIGRATION_FILENAME_RE.exec(fileName);
    if (!match) {
      violations.push({
        code: 'INVALID_FILENAME',
        path: relPath,
        message: `Migration filename must match NNNN_<snake_case_slug>.sql: ${fileName}`,
      });
      continue;
    }

    const seq = Number.parseInt(match[1], 10);
    if (seenSeq.has(seq)) {
      violations.push({
        code: 'DUPLICATE_SEQUENCE',
        path: relPath,
        message: `Duplicate sequence number ${match[1]} in ${relDir} (collides with ${seenSeq.get(seq)})`,
      });
    } else if (seq !== prevSeq + 1) {
      violations.push({
        code: 'NON_SEQUENTIAL_NUMBERING',
        path: relPath,
        message: `Expected sequence ${String(prevSeq + 1).padStart(4, '0')} in ${relDir}, found ${match[1]}`,
      });
    }
    seenSeq.set(seq, fileName);
    prevSeq = seq;

    const rawBytes = readFileSync(fullPath);
    const prefix = scope === 'domain' ? DOMAIN_MIGRATION_VERSION_PREFIX : '';
    const stem = fileName.replace(/\.sql$/i, '');
    files.push({
      scope,
      seq,
      fileName,
      relPath,
      fullPath,
      version: `${prefix}${stem}`,
      bytes: rawBytes.length,
      sha256: sha256Hex(rawBytes),
      sql: rawBytes.toString('utf8'),
    });
  }

  return { relDir, dirPath, files, violations };
}

/**
 * Verify every frozen baseline migration byte-for-byte against `db/migrations/.baseline-checksums.json`,
 * verify strictly sequential migration numbering, and audit any post-baseline additive migrations.
 */
export function verifyBaselineChecksums(repoRoot = DEFAULT_REPO_ROOT) {
  const canonicalRoot = realpathSync(path.resolve(repoRoot));
  const manifest = loadBaselineManifest(canonicalRoot);
  const violations = [];
  const verified = [];

  const frozenByPath = new Map();
  const maxFrozenSeqByScope = { control: 0, domain: 0 };

  for (const entry of manifest.migrations) {
    frozenByPath.set(entry.path, entry);
    const fullPath = path.join(canonicalRoot, entry.path);
    assertPathWithinRoot(canonicalRoot, fullPath, `baseline entry ${entry.path}`);

    if (!existsSync(fullPath)) {
      violations.push({
        code: 'MISSING_FROZEN_MIGRATION',
        path: entry.path,
        version: entry.version,
        message: `Frozen baseline migration is missing: ${entry.path}`,
      });
      continue;
    }

    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      violations.push({
        code: 'SYMLINK_FROZEN_MIGRATION',
        path: entry.path,
        version: entry.version,
        message: `Frozen baseline migration must be a regular non-symlink file: ${entry.path}`,
      });
      continue;
    }

    assertPathWithinRoot(canonicalRoot, realpathSync(fullPath), `baseline entry ${entry.path}`);
    const rawBytes = readFileSync(fullPath);
    const actualSha256 = sha256Hex(rawBytes);

    if (rawBytes.length !== entry.bytes || actualSha256 !== entry.sha256) {
      violations.push({
        code: 'CHECKSUM_MISMATCH',
        path: entry.path,
        version: entry.version,
        expectedSha256: entry.sha256,
        actualSha256,
        expectedBytes: entry.bytes,
        actualBytes: rawBytes.length,
        message:
          `Frozen baseline migration modified (${entry.path}): ` +
          `expected sha256=${entry.sha256} (${entry.bytes}B), ` +
          `got sha256=${actualSha256} (${rawBytes.length}B)`,
      });
      continue;
    }

    const fileName = path.basename(entry.path);
    const match = MIGRATION_FILENAME_RE.exec(fileName);
    if (match) {
      const seq = Number.parseInt(match[1], 10);
      if (seq > maxFrozenSeqByScope[entry.scope]) {
        maxFrozenSeqByScope[entry.scope] = seq;
      }
    }

    verified.push({
      scope: entry.scope,
      version: entry.version,
      path: entry.path,
      bytes: rawBytes.length,
      sha256: actualSha256,
    });
  }

  let postBaselineCount = 0;
  for (const scope of ['control', 'domain']) {
    const scan = scanScopeSqlFiles(canonicalRoot, scope);
    violations.push(...scan.violations);
    for (const file of scan.files) {
      if (frozenByPath.has(file.relPath)) {
        continue;
      }
      if (file.seq <= maxFrozenSeqByScope[scope]) {
        violations.push({
          code: 'UNFROZEN_HISTORICAL_SEQUENCE',
          path: file.relPath,
          message: `Migration ${file.relPath} has sequence <= frozen baseline (${maxFrozenSeqByScope[scope]})`,
        });
        continue;
      }
      postBaselineCount += 1;
      violations.push(...auditAdditiveMigrationSql(file.sql, scope, file.relPath));
    }
  }

  return {
    ok: violations.length === 0,
    manifestPath: BASELINE_MANIFEST_REL_PATH,
    frozenCount: manifest.frozenCount,
    verifiedCount: verified.length,
    postBaselineCount,
    maxFrozenSeqByScope,
    violations,
    verified,
  };
}

export function computeNextMigrationTarget(repoRoot, options) {
  const { scope = 'control', name } = options || {};
  if (scope !== 'control' && scope !== 'domain') {
    throw new MigrationGeneratorError(`Invalid --scope "${scope}": expected "control" or "domain"`);
  }
  if (typeof name !== 'string' || !MIGRATION_SLUG_RE.test(name)) {
    throw new MigrationGeneratorError(
      `Invalid migration --name "${name}": must match ^[a-z][a-z0-9_]{1,63}$ (lowercase snake_case)`,
    );
  }

  const canonicalRoot = realpathSync(path.resolve(repoRoot));
  const scan = scanScopeSqlFiles(canonicalRoot, scope);
  if (scan.violations.length > 0) {
    throw new MigrationGeneratorError(
      `Cannot compute next sequence due to migration directory errors: ${scan.violations.map((v) => v.message).join('; ')}`,
    );
  }

  const maxSeq = scan.files.reduce((acc, f) => (f.seq > acc ? f.seq : acc), 0);
  const nextSeq = maxSeq + 1;
  if (nextSeq > 9999) {
    throw new MigrationGeneratorError(`Migration sequence overflow in ${scan.relDir}: ${nextSeq}`);
  }

  const paddedSeq = String(nextSeq).padStart(4, '0');
  const fileName = `${paddedSeq}_${name}.sql`;
  const relativePath = `${scan.relDir}/${fileName}`;
  const fullPath = path.join(scan.dirPath, fileName);
  const versionPrefix = scope === 'domain' ? DOMAIN_MIGRATION_VERSION_PREFIX : '';

  return {
    scope,
    seq: nextSeq,
    paddedSeq,
    slug: name,
    fileName,
    version: `${versionPrefix}${paddedSeq}_${name}`,
    relativePath,
    fullPath,
  };
}

export function renderAdditiveMigrationTemplate({ scope, version, slug, tableName }) {
  const defaultTable =
    scope === 'domain' ? `domain_oltp.${slug}` : `control.${slug}`;
  const targetTable = tableName || defaultTable;

  if (!QUALIFIED_TABLE_RE.test(targetTable)) {
    throw new MigrationGeneratorError(
      `Invalid --table "${targetTable}": expected <schema>.<table> within auth|cerbos_policies|control|domain_oltp`,
    );
  }
  if (scope === 'domain' && !targetTable.startsWith('domain_oltp.')) {
    throw new MigrationGeneratorError(
      `Domain-scope migration table must belong to schema domain_oltp (got "${targetTable}")`,
    );
  }
  if (scope === 'control' && targetTable.startsWith('domain_oltp.')) {
    throw new MigrationGeneratorError(
      `Control-scope migration table must belong to auth, cerbos_policies, or control (got "${targetTable}")`,
    );
  }

  const primaryRole = scope === 'domain' ? 'app_domain_rw' : 'app_control_rw';
  const revokedRoles = RUNTIME_ROLES.filter((role) => role !== primaryRole);
  const revokeBlocks = revokedRoles
    .map(
      (role) =>
        `  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN\n` +
        `    REVOKE ALL PRIVILEGES ON ${targetTable} FROM ${role};\n` +
        `  END IF;`,
    )
    .join('\n');

  const schemaSourceHint =
    scope === 'domain'
      ? 'packages/platform-core/src/control-plane/schema/domain-oltp.schema.ts'
      : 'packages/platform-core/src/control-plane/schema/';

  return [
    `-- Additive CNPG-safe migration: ${version}`,
    `-- Single Source of Truth: ${schemaSourceHint}`,
    `-- Rules: Strictly additive & idempotent (IF NOT EXISTS). Never edit once applied.`,
    ``,
    `CREATE TABLE IF NOT EXISTS ${targetTable} (`,
    `  id TEXT PRIMARY KEY,`,
    `  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),`,
    `  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
    `);`,
    ``,
    `-- Least-privilege runtime role grants (never grant superuser or weaken append-only tables).`,
    `REVOKE ALL PRIVILEGES ON ${targetTable} FROM PUBLIC;`,
    ``,
    `DO $$`,
    `BEGIN`,
    `  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${primaryRole}') THEN`,
    `    GRANT SELECT, INSERT, UPDATE, DELETE ON ${targetTable} TO ${primaryRole};`,
    `  END IF;`,
    revokeBlocks,
    `END`,
    `$$;`,
    ``,
  ].join('\n');
}

export function generateAdditiveMigration(options) {
  const {
    repoRoot = DEFAULT_REPO_ROOT,
    scope = 'control',
    name,
    tableName,
    dryRun = false,
  } = options || {};

  // Fail closed if any frozen baseline migration has drifted.
  const verification = verifyBaselineChecksums(repoRoot);
  if (!verification.ok) {
    throw new BaselineChecksumError(
      `Refusing to generate migration: baseline checksum or safety check failed (${verification.violations.length} violation(s))`,
      verification.violations,
    );
  }

  const target = computeNextMigrationTarget(repoRoot, { scope, name });
  if (existsSync(target.fullPath)) {
    throw new MigrationGeneratorError(
      `Refusing to overwrite existing migration file: ${target.relativePath}`,
    );
  }

  const sql = renderAdditiveMigrationTemplate({
    scope: target.scope,
    version: target.version,
    slug: target.slug,
    tableName,
  });

  const auditViolations = auditAdditiveMigrationSql(sql, target.scope, target.relativePath);
  if (auditViolations.length > 0) {
    throw new MigrationGeneratorError(
      `Generated migration failed safety audit: ${auditViolations.map((v) => v.message).join('; ')}`,
    );
  }

  const buf = Buffer.from(sql, 'utf8');
  if (!dryRun) {
    writeFileSync(target.fullPath, buf, { flag: 'wx' });
  }

  return {
    ok: true,
    dryRun,
    scope: target.scope,
    version: target.version,
    fileName: target.fileName,
    relativePath: target.relativePath,
    filePath: target.fullPath,
    bytes: buf.length,
    sha256: sha256Hex(buf),
    baselineVerifiedCount: verification.verifiedCount,
    sql,
  };
}

export function parseGeneratorArgs(argv) {
  let repoRoot = DEFAULT_REPO_ROOT;
  let verifyOnly = false;
  let name = null;
  let scope = 'control';
  let tableName = null;
  let dryRun = false;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verify' || arg === 'verify') {
      verifyOnly = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--name') {
      const next = argv[++i];
      if (!next) {
        throw new MigrationGeneratorError('--name requires a snake_case slug');
      }
      name = next.trim();
    } else if (arg === '--scope') {
      const next = argv[++i];
      if (!next) {
        throw new MigrationGeneratorError('--scope requires "control" or "domain"');
      }
      scope = next.trim();
    } else if (arg === '--table') {
      const next = argv[++i];
      if (!next) {
        throw new MigrationGeneratorError('--table requires <schema>.<table>');
      }
      tableName = next.trim();
    } else if (arg === '--root') {
      const next = argv[++i];
      if (!next) {
        throw new MigrationGeneratorError('--root requires a directory path');
      }
      repoRoot = path.resolve(next);
    } else {
      throw new MigrationGeneratorError(`Unknown argument: ${arg}`);
    }
  }

  if (!name && !help) {
    verifyOnly = true;
  }

  return {
    repoRoot,
    verifyOnly,
    name,
    scope,
    tableName,
    dryRun,
    json,
    help,
  };
}

function main() {
  const rawArgv = process.argv.slice(2);
  const wantsJson = rawArgv.includes('--json');

  try {
    const args = parseGeneratorArgs(rawArgv);
    if (args.help) {
      console.log(
        [
          'Usage:',
          '  node scripts/generate-migration.mjs --verify [--json] [--root <dir>]',
          '  node scripts/generate-migration.mjs --name <slug> [--scope control|domain] [--table <schema.table>] [--dry-run] [--json] [--root <dir>]',
        ].join('\n'),
      );
      process.exit(0);
    }

    if (args.verifyOnly) {
      const report = verifyBaselineChecksums(args.repoRoot);
      if (args.json) {
        console.log(JSON.stringify(report, null, 2));
      } else if (report.ok) {
        console.log(
          `[generate-migration] VERIFY PASS: ${report.verifiedCount}/${report.frozenCount} frozen baseline migrations verified byte-for-byte (${report.postBaselineCount} post-baseline audited).`,
        );
      } else {
        console.error(
          `[generate-migration] VERIFY FAIL: ${report.violations.length} violation(s):`,
        );
        for (const v of report.violations) {
          console.error(`  - [${v.code}] ${v.path}: ${v.message}`);
        }
      }
      process.exit(report.ok ? 0 : 1);
    }

    const result = generateAdditiveMigration({
      repoRoot: args.repoRoot,
      scope: args.scope,
      name: args.name,
      tableName: args.tableName,
      dryRun: args.dryRun,
    });

    if (args.json) {
      const { sql: _omittedSql, ...summary } = result;
      console.log(JSON.stringify(summary, null, 2));
    } else if (result.dryRun) {
      console.log(
        `[generate-migration] DRY-RUN PASS: would emit ${result.relativePath} (${result.bytes}B, sha256=${result.sha256}) after verifying ${result.baselineVerifiedCount} frozen migrations.`,
      );
    } else {
      console.log(
        `[generate-migration] PASS: generated ${result.relativePath} (${result.bytes}B, sha256=${result.sha256}) after verifying ${result.baselineVerifiedCount} frozen migrations.`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const violations = err instanceof BaselineChecksumError ? err.violations : undefined;
    if (wantsJson) {
      console.error(JSON.stringify({ ok: false, error: message, violations }, null, 2));
    } else {
      console.error(`[generate-migration] ERROR: ${message}`);
      if (Array.isArray(violations)) {
        for (const v of violations) {
          console.error(`  - [${v.code}] ${v.path}: ${v.message}`);
        }
      }
    }
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  main();
}
