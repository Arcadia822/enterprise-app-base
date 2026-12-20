import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DomainSqlExecutor } from '@local-bi/contracts';

export interface DomainTripleMigration {
  readonly filename: string;
  readonly sql: string;
  readonly sha256: string;
}

export interface LoadDomainTripleMigrationsOptions {
  /** Opt in to returning `[]` when `migrationsDir` does not exist. Defaults to false (fail-closed). */
  readonly allowMissing?: boolean;
}

export interface ApplyDomainTripleMigrationsResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

const DEFAULT_DOMAIN_MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../db/domain-migrations',
);

const MIGRATION_FILENAME_RE = /^\d{4}_[a-z0-9_]+\.sql$/;

function isWithinCanonicalDir(targetPath: string, canonicalDir: string): boolean {
  return targetPath.startsWith(canonicalDir + sep);
}

function readDollarQuoteTag(sql: string, start: number): string | null {
  if (sql[start] !== '$') {
    return null;
  }
  if (sql[start + 1] === '$') {
    return '$$';
  }
  const firstTagChar = sql[start + 1];
  if (firstTagChar === undefined || !/[A-Za-z_]/.test(firstTagChar)) {
    return null;
  }
  let end = start + 2;
  while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end]!)) {
    end += 1;
  }
  if (sql[end] === '$') {
    return sql.slice(start, end + 1);
  }
  return null;
}

export function splitSqlStatementsForDomainMigration(sql: string): readonly string[] {
  const statements: string[] = [];
  let current = '';
  let inSingleQuote = false;
  let inEscapeSingleQuote = false;
  let inDoubleQuote = false;
  let dollarTag: string | null = null;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Inside PostgreSQL dollar-quoted body ($$ ... $$ or $tag$ ... $tag$)
    if (dollarTag !== null) {
      if (ch === '$' && sql.startsWith(dollarTag, i)) {
        current += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }

    // Inside single-quoted or C-style E'...' string literal
    if (inSingleQuote) {
      if (inEscapeSingleQuote && ch === '\\' && next !== undefined) {
        current += ch + next;
        i += 2;
        continue;
      }
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i += 2;
          continue;
        }
        inSingleQuote = false;
        inEscapeSingleQuote = false;
      }
      i += 1;
      continue;
    }

    // Inside double-quoted identifier
    if (inDoubleQuote) {
      current += ch;
      if (ch === '"') {
        if (next === '"') {
          current += next;
          i += 2;
          continue;
        }
        inDoubleQuote = false;
      }
      i += 1;
      continue;
    }

    // Single-line comment -- ...
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') {
        i += 1;
      }
      current += ' ';
      continue;
    }

    // Nested PostgreSQL block comment /* ... /* ... */ ... */
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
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
      if (depth > 0) {
        throw new Error('Unterminated block comment in domain migration SQL');
      }
      current += ' ';
      continue;
    }

    // PostgreSQL C-style escape string E'...' / e'...'
    if (
      (ch === 'E' || ch === 'e') &&
      next === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]!))
    ) {
      current += ch + next;
      inSingleQuote = true;
      inEscapeSingleQuote = true;
      i += 2;
      continue;
    }

    // Standard single-quoted string
    if (ch === "'") {
      current += ch;
      inSingleQuote = true;
      inEscapeSingleQuote = false;
      i += 1;
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      current += ch;
      inDoubleQuote = true;
      i += 1;
      continue;
    }

    // Dollar-quoted literal / DO block ($$ ... $$ or $tag$ ... $tag$)
    if (ch === '$') {
      const candidateTag = readDollarQuoteTag(sql, i);
      if (candidateTag !== null) {
        current += candidateTag;
        dollarTag = candidateTag;
        i += candidateTag.length;
        continue;
      }
    }

    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        statements.push(`${trimmed};`);
      }
      current = '';
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  if (inSingleQuote || inDoubleQuote || dollarTag !== null) {
    throw new Error('Unterminated quoted string or dollar-quoted block in domain migration SQL');
  }

  const trailing = current.trim();
  if (trailing.length > 0) {
    statements.push(`${trailing};`);
  }
  return statements;
}

export function loadDomainTripleMigrations(
  migrationsDir: string = DEFAULT_DOMAIN_MIGRATIONS_DIR,
  options?: LoadDomainTripleMigrationsOptions,
): readonly DomainTripleMigration[] {
  if (!existsSync(migrationsDir)) {
    if (options?.allowMissing === true) {
      return [];
    }
    throw new Error(`Domain migrations directory not found: ${migrationsDir}`);
  }

  const canonicalDir = realpathSync(migrationsDir);
  if (!statSync(canonicalDir).isDirectory()) {
    throw new Error(`Domain migrations path is not a directory: ${migrationsDir}`);
  }

  const entries = readdirSync(canonicalDir)
    .filter((name) => name.endsWith('.sql'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const migrations: DomainTripleMigration[] = [];
  for (const filename of entries) {
    if (!MIGRATION_FILENAME_RE.test(filename)) {
      throw new Error(
        `Invalid domain migration filename "${filename}": expected NNNN_snake_case.sql`,
      );
    }
    const rawPath = join(canonicalDir, filename);
    const canonicalFile = realpathSync(rawPath);
    if (!isWithinCanonicalDir(canonicalFile, canonicalDir)) {
      throw new Error(
        `Domain migration "${filename}" resolves outside migrations directory "${canonicalDir}"`,
      );
    }
    if (!statSync(canonicalFile).isFile()) {
      throw new Error(`Domain migration "${filename}" is not a regular file`);
    }
    const sql = readFileSync(canonicalFile, 'utf-8');
    if (sql.trim().length === 0) {
      throw new Error(`Domain migration "${filename}" is empty`);
    }
    const sha256 = createHash('sha256').update(sql, 'utf8').digest('hex');
    migrations.push({ filename, sql, sha256 });
  }

  return migrations;
}

export type TransactionalDomainSqlExecutor = DomainSqlExecutor & {
  readonly withTransaction?: <T>(fn: (tx: DomainSqlExecutor) => Promise<T>) => Promise<T>;
};

async function runMigrationAtomically(
  executor: TransactionalDomainSqlExecutor,
  fn: (tx: DomainSqlExecutor) => Promise<void>,
): Promise<void> {
  if (typeof executor.withTransaction === 'function') {
    await executor.withTransaction(fn);
    return;
  }
  await executor.query('BEGIN;');
  try {
    await fn(executor);
    await executor.query('COMMIT;');
  } catch (err) {
    try {
      await executor.query('ROLLBACK;');
    } catch {
      // Preserve original migration failure.
    }
    throw err;
  }
}

export async function applyDomainTripleMigrations(
  executor: TransactionalDomainSqlExecutor,
  options?: {
    readonly migrationsDir?: string;
    readonly migrations?: readonly DomainTripleMigration[];
  },
): Promise<ApplyDomainTripleMigrationsResult> {
  const migrations =
    options?.migrations ?? loadDomainTripleMigrations(options?.migrationsDir);
  if (migrations.length === 0) {
    throw new Error('No domain triple migrations found to apply');
  }

  await executor.query('CREATE SCHEMA IF NOT EXISTS domain_oltp;');
  await executor.query(
    `CREATE TABLE IF NOT EXISTS domain_oltp.domain_schema_migrations (
       filename TEXT PRIMARY KEY,
       sha256 TEXT NOT NULL,
       applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
     );`,
  );

  const existingRes = await executor.query<{
    readonly filename: string;
    readonly sha256: string;
  }>('SELECT filename, sha256 FROM domain_oltp.domain_schema_migrations ORDER BY filename ASC;');
  const existingByFile = new Map(existingRes.rows.map((r) => [r.filename, r.sha256]));

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const migration of migrations) {
    const recordedSha = existingByFile.get(migration.filename);
    if (recordedSha !== undefined) {
      if (recordedSha !== migration.sha256) {
        throw new Error(
          `Domain migration checksum mismatch for "${migration.filename}": recorded=${recordedSha}, current=${migration.sha256}`,
        );
      }
      skipped.push(migration.filename);
      continue;
    }

    const statements = splitSqlStatementsForDomainMigration(migration.sql);
    if (statements.length === 0) {
      throw new Error(`Domain migration "${migration.filename}" contains no SQL statements`);
    }
    await runMigrationAtomically(executor, async (tx) => {
      for (const stmt of statements) {
        await tx.query(stmt);
      }
      await tx.query(
        `INSERT INTO domain_oltp.domain_schema_migrations (filename, sha256)
         VALUES ($1, $2)
         ON CONFLICT (filename) DO NOTHING;`,
        [migration.filename, migration.sha256],
      );
    });
    applied.push(migration.filename);
  }

  return { applied, skipped };
}
