#!/usr/bin/env node
/**
 * CNPG-Safe Additive Migration Generator & Frozen Baseline Checksum Verifier.
 *
 * Enforces two non-negotiable production invariants:
 *   1. Historical baseline migrations listed in `db/migrations/.baseline-checksums.json`
 *      (`db/migrations/0001..0012.sql` and `db/domain-migrations/0001..0002.sql`) are
 *      strictly immutable — even a 1-byte change or manifest entry removal fails closed
 *      to protect CNPG `control.schema_migrations` SHA-256 verification.
 *   2. Every new migration MUST be additive, sequential (`0013_*.sql` or `0003_*.sql`+),
 *      idempotent (`IF NOT EXISTS`), and carry least-privilege role grants (`app_control_rw`
 *      for control-plane or `app_domain_rw` for `domain_oltp`) without weakening append-only
 *      audit/release tables or using dynamic/destructive SQL.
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
export const MIGRATION_VERSION_RE = /^(?:domain:)?(\d{4})_([a-z][a-z0-9_]{1,63})$/;
export const QUALIFIED_TABLE_RE = /^(auth|cerbos_policies|control|domain_oltp)\.([a-z][a-z0-9_]{1,62})$/;

/**
 * Pinned frozen baseline floor — prevents silent manifest entry removal from
 * downgrading historical migrations into post-baseline migrations.
 */
export const PINNED_FROZEN_BASELINE = Object.freeze({
  control: Object.freeze({ minSeq: 1, maxSeq: 12, count: 12 }),
  domain: Object.freeze({ minSeq: 1, maxSeq: 2, count: 2 }),
  totalCount: 14,
});

const APPEND_ONLY_TABLES = [
  'auth.auth_perm_audit_log',
  'cerbos_policies.policy_revision',
  'control.lake_release_version',
  'control.data_release_pointer_history',
];

const IMMUTABLE_SCHEMAS = new Set(['auth', 'cerbos_policies', 'control']);

const RUNTIME_ROLES = [
  'app_control_rw',
  'app_domain_rw',
  'bi_analytics_ro',
  'bi_readonly',
  'etl_writer',
];

const ALLOWED_ROLES_BY_SCOPE = Object.freeze({
  control: new Set(['app_control_rw', 'etl_writer', 'bi_analytics_ro', 'bi_readonly', 'app_domain_rw']),
  domain: new Set(['app_domain_rw']),
});

const WRITE_PRIVILEGE_RE = /\b(?:INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER)\b/i;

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

/**
 * Lexer-aware SQL sanitizer & statement splitter:
 * - Preserves token boundaries by replacing comments (`--` and nested block comments) with spaces
 *   only when outside single-quoted literals, double-quoted identifiers, and dollar-quoted blocks.
 * - Extracts top-level statements split by `;` (including any trailing EOF statement without `;`).
 * - Also collects dollar-quoted `DO` block bodies so inner statements are audited equally.
 */
function parseSqlStatements(sql) {
  const statements = [];
  const doBlocks = [];
  let current = '';
  let i = 0;
  const len = sql.length;

  function readDollarTag(pos) {
    if (sql[pos] !== '$') return null;
    if (sql[pos + 1] === '$') return '$$';
    const match = /^\$([A-Za-z_][A-Za-z0-9_]*)\$/.exec(sql.slice(pos));
    return match ? match[0] : null;
  }

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // Line comment outside quotes
    if (ch === '-' && next === '-') {
      current += ' ';
      i += 2;
      while (i < len && sql[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Nested PostgreSQL block comment outside quotes
    if (ch === '/' && next === '*') {
      current += ' ';
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }

    // Single-quoted string literal ('...' with '' escapes)
    if (ch === "'") {
      let literal = "'";
      i += 1;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          literal += "''";
          i += 2;
        } else if (sql[i] === "'") {
          literal += "'";
          i += 1;
          break;
        } else {
          literal += sql[i];
          i += 1;
        }
      }
      current += literal;
      continue;
    }

    // Double-quoted identifier ("..." with "" escapes)
    if (ch === '"') {
      let ident = '"';
      i += 1;
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          ident += '""';
          i += 2;
        } else if (sql[i] === '"') {
          ident += '"';
          i += 1;
          break;
        } else {
          ident += sql[i];
          i += 1;
        }
      }
      current += ident;
      continue;
    }

    // Dollar-quoted block ($$...$$ or $tag$...$tag$)
    if (ch === '$') {
      const tag = readDollarTag(i);
      if (tag) {
        const bodyStart = i + tag.length;
        const bodyEnd = sql.indexOf(tag, bodyStart);
        if (bodyEnd === -1) {
          // Unterminated dollar-quote: keep remainder so audit fails closed.
          current += sql.slice(i);
          i = len;
          continue;
        }
        const body = sql.slice(bodyStart, bodyEnd);
        const beforeTrimmed = current.trimEnd();
        if (/\bDO(?:\s+LANGUAGE\s+[A-Za-z_][A-Za-z0-9_]*)?$/i.test(beforeTrimmed)) {
          doBlocks.push(body);
        }
        current += `${tag}${body}${tag}`;
        i = bodyEnd + tag.length;
        continue;
      }
    }

    // Top-level statement delimiter
    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
      current = '';
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  // Capture trailing EOF statement even without a trailing semicolon!
  const tail = current.trim();
  if (tail.length > 0) {
    statements.push(tail);
  }

  return { statements, doBlocks };
}

/**
 * Strip single-quoted string contents for keyword/identifier inspection while keeping
 * empty placeholders `''` so token boundaries are preserved and strings like `'--'`
 * or `'DROP TABLE'` don't distort SQL structure.
 */
function maskSingleQuotedLiterals(stmt) {
  let out = '';
  let i = 0;
  while (i < stmt.length) {
    if (stmt[i] === "'") {
      out += "''";
      i += 1;
      while (i < stmt.length) {
        if (stmt[i] === "'" && stmt[i + 1] === "'") {
          i += 2;
        } else if (stmt[i] === "'") {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    out += stmt[i];
    i += 1;
  }
  return out;
}

/**
 * Normalize quoted SQL identifiers (`"auth"."auth_perm_audit_log"` -> `auth.auth_perm_audit_log`)
 * after masking string literals so identifier checks cannot be bypassed by quoting.
 */
function normalizeIdentifiers(stmt) {
  return maskSingleQuotedLiterals(stmt).replace(/"([^"]+)"/g, '$1');
}

/**
 * Extract individual SQL statements from inside a `DO $$ BEGIN ... END $$` body.
 */
function extractDoBlockStatements(body) {
  const { statements } = parseSqlStatements(body);
  const inner = [];
  for (const raw of statements) {
    // Strip leading PL/pgSQL control wrappers (BEGIN, IF ... THEN, ELSE, END IF, END)
    // to expose the underlying GRANT / REVOKE / DDL / EXECUTE statement.
    let s = raw.trim();
    let changed = true;
    while (changed) {
      changed = false;
      const stripped = s
        .replace(/^DECLARE\b[\s\S]*?\bBEGIN\b/i, '')
        .replace(/^BEGIN\b/i, '')
        .replace(/^IF\b[\s\S]*?\bTHEN\b/i, '')
        .replace(/^ELSIF\b[\s\S]*?\bTHEN\b/i, '')
        .replace(/^ELSE\b/i, '')
        .replace(/^END\s+IF\b/i, '')
        .replace(/^END\b/i, '')
        .trim();
      if (stripped !== s) {
        s = stripped;
        changed = true;
      }
    }
    if (s.length > 0) {
      inner.push(s);
    }
  }
  return inner;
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
    parsed.encoding !== 'utf-8' ||
    !Array.isArray(parsed.migrations) ||
    parsed.migrations.length === 0
  ) {
    throw new BaselineChecksumError(
      'Invalid baseline manifest structure (expected schemaVersion=1, algorithm="sha256", encoding="utf-8", non-empty migrations array)',
    );
  }

  if (parsed.frozenCount !== parsed.migrations.length) {
    throw new BaselineChecksumError(
      `Baseline manifest frozenCount (${parsed.frozenCount}) does not match migrations.length (${parsed.migrations.length})`,
    );
  }

  if (parsed.frozenCount !== PINNED_FROZEN_BASELINE.totalCount) {
    throw new BaselineChecksumError(
      `Baseline manifest frozenCount (${parsed.frozenCount}) must match pinned baseline total (${PINNED_FROZEN_BASELINE.totalCount})`,
    );
  }

  const seenVersions = new Set();
  const seenPaths = new Set();
  const seqsByScope = { control: new Set(), domain: new Set() };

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

    // Validate strict coherence between scope, version, and path
    if (entry.scope === 'control') {
      if (entry.version.startsWith(DOMAIN_MIGRATION_VERSION_PREFIX)) {
        throw new BaselineChecksumError(
          `Control baseline entry must not carry domain prefix: ${entry.version}`,
        );
      }
      const expectedPath = `db/migrations/${entry.version}.sql`;
      if (entry.path !== expectedPath) {
        throw new BaselineChecksumError(
          `Control baseline path mismatch for ${entry.version}: expected ${expectedPath}, got ${entry.path}`,
        );
      }
    } else {
      if (!entry.version.startsWith(DOMAIN_MIGRATION_VERSION_PREFIX)) {
        throw new BaselineChecksumError(
          `Domain baseline entry must carry "${DOMAIN_MIGRATION_VERSION_PREFIX}" prefix: ${entry.version}`,
        );
      }
      const stem = entry.version.slice(DOMAIN_MIGRATION_VERSION_PREFIX.length);
      const expectedPath = `db/domain-migrations/${stem}.sql`;
      if (entry.path !== expectedPath) {
        throw new BaselineChecksumError(
          `Domain baseline path mismatch for ${entry.version}: expected ${expectedPath}, got ${entry.path}`,
        );
      }
    }

    const fileName = path.basename(entry.path);
    const fnMatch = MIGRATION_FILENAME_RE.exec(fileName);
    if (!fnMatch) {
      throw new BaselineChecksumError(
        `Baseline entry filename must match NNNN_<snake_case_slug>.sql: ${entry.path}`,
      );
    }
    const seq = Number.parseInt(fnMatch[1], 10);
    if (seqsByScope[entry.scope].has(seq)) {
      throw new BaselineChecksumError(
        `Duplicate baseline sequence ${fnMatch[1]} in scope ${entry.scope}`,
      );
    }
    seqsByScope[entry.scope].add(seq);

    if (seenVersions.has(entry.version)) {
      throw new BaselineChecksumError(`Duplicate baseline migration version: ${entry.version}`);
    }
    if (seenPaths.has(entry.path)) {
      throw new BaselineChecksumError(`Duplicate baseline migration path: ${entry.path}`);
    }
    seenVersions.add(entry.version);
    seenPaths.add(entry.path);
  }

  // Enforce exact contiguous coverage of pinned frozen baseline ranges per scope.
  for (const scope of ['control', 'domain']) {
    const pinned = PINNED_FROZEN_BASELINE[scope];
    if (seqsByScope[scope].size !== pinned.count) {
      throw new BaselineChecksumError(
        `Baseline manifest scope '${scope}' has ${seqsByScope[scope].size} entries; expected pinned count ${pinned.count}`,
      );
    }
    for (let seq = pinned.minSeq; seq <= pinned.maxSeq; seq += 1) {
      if (!seqsByScope[scope].has(seq)) {
        throw new BaselineChecksumError(
          `Baseline manifest scope '${scope}' is missing pinned frozen sequence ${String(seq).padStart(4, '0')}`,
        );
      }
    }
  }

  return parsed;
}

const PAIRED_DROP_CHECK_CONSTRAINT_RE =
  /^ALTER\s+TABLE\s+(?:ONLY\s+)?([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)\s+DROP\s+CONSTRAINT\s+IF\s+EXISTS\s+([a-z_][a-z0-9_]*)$/i;
const PAIRED_ADD_CHECK_CONSTRAINT_RE =
  /^ALTER\s+TABLE\s+(?:ONLY\s+)?([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)\s+ADD\s+CONSTRAINT\s+([a-z_][a-z0-9_]*)\s+CHECK\s*\(/i;

function auditSingleSqlStatement(rawStmt, scope, relPath, violations, tracker, pairedCheckWideningKeys) {
  const norm = normalizeIdentifiers(rawStmt).trim();
  if (norm.length === 0) return;

  // 1. Disallow dynamic SQL & SECURITY DEFINER (fail closed against obfuscated DDL/grants).
  if (/\bEXECUTE\b/i.test(norm) || /\bFORMAT\s*\(/i.test(norm)) {
    violations.push({
      code: 'DYNAMIC_SQL_FORBIDDEN',
      path: relPath,
      message: 'Additive migration must not execute dynamic SQL (EXECUTE / format())',
    });
  }
  if (/\bSECURITY\s+DEFINER\b/i.test(norm)) {
    violations.push({
      code: 'PRIVILEGE_ESCALATION',
      path: relPath,
      message: 'Additive migration must not define SECURITY DEFINER functions',
    });
  }

  // 2. Disallow destructive DDL/DML statements.
  const dropCheckMatch = PAIRED_DROP_CHECK_CONSTRAINT_RE.exec(norm);
  const isPairedCheckWideningDrop =
    dropCheckMatch !== null &&
    pairedCheckWideningKeys.has(
      `${dropCheckMatch[1].toLowerCase()}::${dropCheckMatch[2].toLowerCase()}`,
    );

  const destructivePatterns = [
    { re: /\bDROP\s+(?:TABLE|SCHEMA|INDEX|VIEW|MATERIALIZED\s+VIEW|ROLE|TYPE|FUNCTION|SEQUENCE|TRIGGER)\b/i, label: 'DROP object' },
    { re: /\bALTER\s+TABLE\b[\s\S]*?\bDROP\s+(?:COLUMN|CONSTRAINT)\b/i, label: 'ALTER TABLE ... DROP' },
    { re: /\bALTER\s+TABLE\b[\s\S]*?\bALTER\s+(?:COLUMN\s+)?[a-z_][a-z0-9_]*\s+(?:SET\s+DATA\s+)?TYPE\b/i, label: 'ALTER COLUMN TYPE' },
    { re: /\bRENAME\s+(?:TO|COLUMN)\b/i, label: 'RENAME' },
    { re: /^DELETE\s+FROM\b/i, label: 'DELETE FROM' },
    { re: /^UPDATE\s+[a-z_]/i, label: 'UPDATE' },
  ];
  for (const { re, label } of destructivePatterns) {
    if (label === 'ALTER TABLE ... DROP' && isPairedCheckWideningDrop) {
      continue;
    }
    if (re.test(norm)) {
      violations.push({
        code: 'DESTRUCTIVE_DDL',
        path: relPath,
        message: `Additive migration must not contain destructive statement: ${label}`,
      });
    }
  }
  if (/^TRUNCATE\b/i.test(norm)) {
    violations.push({
      code: 'DESTRUCTIVE_DDL',
      path: relPath,
      message: 'Additive migration must not contain destructive statement: TRUNCATE',
    });
  }

  // 3. Enforce idempotent DDL markers.
  if (/^CREATE\s+TABLE\b(?!\s+IF\s+NOT\s+EXISTS\b)/i.test(norm)) {
    violations.push({
      code: 'NON_IDEMPOTENT_DDL',
      path: relPath,
      message: 'CREATE TABLE must use IF NOT EXISTS for idempotent replay safety',
    });
  }
  if (/^CREATE\s+(?:UNIQUE\s+)?INDEX\b(?!\s+(?:CONCURRENTLY\s+)?IF\s+NOT\s+EXISTS\b)/i.test(norm)) {
    violations.push({
      code: 'NON_IDEMPOTENT_DDL',
      path: relPath,
      message: 'CREATE INDEX must use IF NOT EXISTS for idempotent replay safety',
    });
  }
  if (/^CREATE\s+SCHEMA\b(?!\s+IF\s+NOT\s+EXISTS\b)/i.test(norm)) {
    violations.push({
      code: 'NON_IDEMPOTENT_DDL',
      path: relPath,
      message: 'CREATE SCHEMA must use IF NOT EXISTS for idempotent replay safety',
    });
  }
  if (/^CREATE\s+SEQUENCE\b(?!\s+IF\s+NOT\s+EXISTS\b)/i.test(norm)) {
    violations.push({
      code: 'NON_IDEMPOTENT_DDL',
      path: relPath,
      message: 'CREATE SEQUENCE must use IF NOT EXISTS for idempotent replay safety',
    });
  }
  if (/^CREATE\s+(?:VIEW|FUNCTION)\b/i.test(norm)) {
    violations.push({
      code: 'NON_IDEMPOTENT_DDL',
      path: relPath,
      message: 'CREATE VIEW/FUNCTION must use CREATE OR REPLACE for idempotent replay safety',
    });
  }
  if (/\bADD\s+COLUMN\b(?!\s+IF\s+NOT\s+EXISTS\b)/i.test(norm)) {
    violations.push({
      code: 'NON_IDEMPOTENT_DDL',
      path: relPath,
      message: 'ALTER TABLE ... ADD COLUMN must use IF NOT EXISTS for idempotent replay safety',
    });
  }

  // Track SERIAL/BIGSERIAL/SMALLSERIAL columns so we can verify sequence grants.
  if (/^CREATE\s+TABLE\b/i.test(norm) && /\b(?:SMALLSERIAL|BIGSERIAL|SERIAL)\b/i.test(norm)) {
    tracker.hasSerialColumn = true;
  }

  // 4. Disallow privilege escalation keywords.
  if (/\b(?:SUPERUSER|BYPASSRLS|CREATEROLE|CREATEDB)\b/i.test(norm)) {
    violations.push({
      code: 'PRIVILEGE_ESCALATION',
      path: relPath,
      message: 'Migration must not grant SUPERUSER, BYPASSRLS, CREATEROLE, or CREATEDB',
    });
  }

  // 5. Strict GRANT auditing (including trailing EOF statements and DO-block inner grants).
  if (/^GRANT\b/i.test(norm)) {
    if (/\bGRANT\s+ALL(?:\s+PRIVILEGES)?\b/i.test(norm)) {
      violations.push({
        code: 'OVERBROAD_GRANT',
        path: relPath,
        message: 'Migration must not use GRANT ALL; enumerate explicit least-privilege grants',
      });
    }
    if (/\bWITH\s+(?:GRANT|ADMIN)\s+OPTION\b/i.test(norm)) {
      violations.push({
        code: 'PRIVILEGE_ESCALATION',
        path: relPath,
        message: 'Migration must not use WITH GRANT OPTION or WITH ADMIN OPTION',
      });
    }

    // Disallow role-membership grants (`GRANT <role> TO <grantee>` without `ON`).
    const grantMatch = /^GRANT\s+([\s\S]+?)\s+ON\s+([\s\S]+?)\s+TO\s+([\s\S]+)$/i.exec(norm);
    if (!grantMatch) {
      violations.push({
        code: 'ROLE_MEMBERSHIP_GRANT_FORBIDDEN',
        path: relPath,
        message: 'Role membership grants (GRANT <role> TO ...) are forbidden in additive migrations',
      });
      return;
    }

    const privList = grantMatch[1];
    const targetExpr = grantMatch[2];
    const granteeExpr = grantMatch[3];
    const isWriteGrant = WRITE_PRIVILEGE_RE.test(privList);
    const isSchemaGrant = /^SCHEMA\b/i.test(targetExpr);
    const isSequenceGrant = /^(?:ALL\s+SEQUENCES\s+IN\s+SCHEMA|SEQUENCE)\b/i.test(targetExpr);

    // Disallow `ON ALL TABLES IN SCHEMA` write grants (would bypass append-only table protections).
    const allTablesMatch = /^ALL\s+TABLES\s+IN\s+SCHEMA\s+([\s\S]+)$/i.exec(targetExpr);
    if (allTablesMatch) {
      const schemaTokens = allTablesMatch[1]
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (isWriteGrant || schemaTokens.some((s) => IMMUTABLE_SCHEMAS.has(s) && isWriteGrant)) {
        violations.push({
          code: 'OVERBROAD_GRANT',
          path: relPath,
          message:
            'Must not use GRANT ... ON ALL TABLES IN SCHEMA with write privileges (bypasses append-only table protections)',
        });
      }
    }

    // Preserve append-only / immutable tables (never GRANT UPDATE/DELETE/TRUNCATE).
    const hasImmutableMutate = /\b(?:UPDATE|DELETE|TRUNCATE)\b/i.test(privList);
    if (hasImmutableMutate) {
      for (const immutableTable of APPEND_ONLY_TABLES) {
        const tableEscaped = immutableTable.replace('.', '\\.');
        const bareTable = immutableTable.split('.')[1];
        const touchesImmutable =
          new RegExp(`\\b${tableEscaped}\\b`, 'i').test(targetExpr) ||
          new RegExp(`\\b${bareTable}\\b`, 'i').test(targetExpr);
        if (touchesImmutable) {
          violations.push({
            code: 'APPEND_ONLY_VIOLATION',
            path: relPath,
            message: `Must never GRANT UPDATE/DELETE/TRUNCATE on immutable table ${immutableTable}`,
          });
        }
      }
    }

    // Parse grantees strictly against scope allowlist (reject PUBLIC and unknown roles like postgres).
    const grantees = granteeExpr
      .split(',')
      .map((r) => r.trim().toLowerCase())
      .filter(Boolean);
    const allowedRoles = ALLOWED_ROLES_BY_SCOPE[scope];
    const expectedPrimaryRole = scope === 'domain' ? 'app_domain_rw' : 'app_control_rw';

    for (const grantee of grantees) {
      if (!allowedRoles.has(grantee)) {
        violations.push({
          code: 'CROSS_ROLE_PRIVILEGE_LEAK',
          path: relPath,
          message: `Scope '${scope}' migration must not grant privileges to role '${grantee}'`,
        });
        continue;
      }

      if (scope === 'control' && isWriteGrant && grantee !== 'app_control_rw' && grantee !== 'etl_writer') {
        violations.push({
          code: 'CROSS_ROLE_PRIVILEGE_LEAK',
          path: relPath,
          message: `Scope 'control' migration must not grant write privileges to role '${grantee}'`,
        });
      }

      if (grantee === expectedPrimaryRole) {
        if (!isSchemaGrant) {
          tracker.hasPrimaryObjectGrant = true;
        }
        if (isSequenceGrant && /\bUSAGE\b/i.test(privList)) {
          tracker.hasPrimarySequenceGrant = true;
        }
      }
    }
  }
}

/**
 * Audit a post-baseline additive SQL migration for CNPG safety and least-privilege grants.
 */
export function auditAdditiveMigrationSql(sql, scope, relPath = '<migration>') {
  const violations = [];
  const { statements, doBlocks } = parseSqlStatements(sql);

  if (statements.length === 0) {
    violations.push({
      code: 'EMPTY_MIGRATION',
      path: relPath,
      message: 'Migration SQL contains no executable statements',
    });
    return violations;
  }

  const tracker = {
    hasPrimaryObjectGrant: false,
    hasSerialColumn: false,
    hasPrimarySequenceGrant: false,
  };

  const auditableStatements = [];
  for (const stmt of statements) {
    // Top-level DO blocks are audited statement-by-statement below so nested grants/DDL are checked accurately.
    if (/^DO\b/i.test(stmt)) {
      continue;
    }
    auditableStatements.push(stmt);
  }
  for (const body of doBlocks) {
    auditableStatements.push(...extractDoBlockStatements(body));
  }

  const pairedCheckWideningKeys = new Set();
  for (const stmt of auditableStatements) {
    const norm = normalizeIdentifiers(stmt).trim();
    const addMatch = PAIRED_ADD_CHECK_CONSTRAINT_RE.exec(norm);
    if (addMatch) {
      pairedCheckWideningKeys.add(`${addMatch[1].toLowerCase()}::${addMatch[2].toLowerCase()}`);
    }
  }

  for (const stmt of auditableStatements) {
    auditSingleSqlStatement(stmt, scope, relPath, violations, tracker, pairedCheckWideningKeys);
  }

  const expectedRole = scope === 'domain' ? 'app_domain_rw' : 'app_control_rw';
  if (!tracker.hasPrimaryObjectGrant) {
    violations.push({
      code: 'MISSING_LEAST_PRIVILEGE_GRANT',
      path: relPath,
      message: `Additive ${scope} migration must include an explicit table/sequence GRANT ... TO ${expectedRole}`,
    });
  }

  if (tracker.hasSerialColumn && !tracker.hasPrimarySequenceGrant) {
    violations.push({
      code: 'MISSING_SEQUENCE_GRANT',
      path: relPath,
      message: `Migration defines a SERIAL/BIGSERIAL column and must GRANT USAGE ON SEQUENCE ... TO ${expectedRole}`,
    });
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
  const maxFrozenSeqByScope = {
    control: PINNED_FROZEN_BASELINE.control.maxSeq,
    domain: PINNED_FROZEN_BASELINE.domain.maxSeq,
  };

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
  if (scope !== 'control' && scope !== 'domain') {
    throw new MigrationGeneratorError(`Invalid scope "${scope}": expected "control" or "domain"`);
  }
  if (typeof slug !== 'string' || !MIGRATION_SLUG_RE.test(slug)) {
    throw new MigrationGeneratorError(
      `Invalid slug "${slug}": must match ^[a-z][a-z0-9_]{1,63}$`,
    );
  }
  if (typeof version !== 'string' || !MIGRATION_VERSION_RE.test(version)) {
    throw new MigrationGeneratorError(
      `Invalid version "${version}": must match ^(?:domain:)?\\d{4}_[a-z][a-z0-9_]{1,63}$`,
    );
  }
  if (scope === 'domain' && !version.startsWith(DOMAIN_MIGRATION_VERSION_PREFIX)) {
    throw new MigrationGeneratorError(
      `Domain-scope version must start with "${DOMAIN_MIGRATION_VERSION_PREFIX}" (got "${version}")`,
    );
  }
  if (scope === 'control' && version.startsWith(DOMAIN_MIGRATION_VERSION_PREFIX)) {
    throw new MigrationGeneratorError(
      `Control-scope version must not start with "${DOMAIN_MIGRATION_VERSION_PREFIX}" (got "${version}")`,
    );
  }

  const defaultTable = scope === 'domain' ? `domain_oltp.${slug}` : `control.${slug}`;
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
