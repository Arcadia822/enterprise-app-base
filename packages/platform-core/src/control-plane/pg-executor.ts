import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PgQueryResult<Row = Record<string, unknown>> {
  readonly rows: readonly Row[];
  readonly rowCount: number;
}

export interface PgSqlExecutor {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<Row>>;
}

export interface PgPoolLike extends PgSqlExecutor {
  withTransaction<T>(fn: (tx: PgSqlExecutor) => Promise<T>): Promise<T>;
  close?(): Promise<void>;
}

export interface ControlPlaneMigration {
  readonly version: string;
  readonly fileName: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface MigrationRunResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
  readonly total: number;
}

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(
  new URL('../../../../db/migrations', import.meta.url),
);

function computeSha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function loadControlPlaneMigrations(
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): readonly ControlPlaneMigration[] {
  if (!existsSync(migrationsDir)) {
    throw new Error(`Control-plane migrations directory does not exist: ${migrationsDir}`);
  }

  const fileNames = readdirSync(migrationsDir)
    .filter((name) => name.toLowerCase().endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  return fileNames.map((fileName) => {
    const sql = readFileSync(join(migrationsDir, fileName), 'utf8');
    return {
      version: fileName.replace(/\.sql$/i, ''),
      fileName,
      sql,
      checksum: computeSha256Hex(sql),
    };
  });
}

export async function runControlPlaneMigrations(
  pool: PgPoolLike,
  migrations?: readonly ControlPlaneMigration[],
): Promise<MigrationRunResult> {
  const resolved = migrations ?? loadControlPlaneMigrations();
  if (resolved.length === 0) {
    return { applied: [], skipped: [], total: 0 };
  }

  return pool.withTransaction(async (tx) => {
    await tx.query('CREATE SCHEMA IF NOT EXISTS control;');
    await tx.query(
      `CREATE TABLE IF NOT EXISTS control.schema_migrations (
        version TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );`,
    );

    const existing = await tx.query<{ readonly version: string; readonly checksum: string }>(
      'SELECT version, checksum FROM control.schema_migrations ORDER BY version ASC;',
    );

    const appliedChecksums = new Map<string, string>();
    for (const row of existing.rows) {
      appliedChecksums.set(row.version, row.checksum);
    }

    const applied: string[] = [];
    const skipped: string[] = [];

    for (const migration of resolved) {
      const recordedChecksum = appliedChecksums.get(migration.version);
      if (recordedChecksum !== undefined) {
        if (recordedChecksum !== migration.checksum) {
          throw new Error(
            `Migration checksum mismatch for ${migration.version}: expected ${recordedChecksum}, got ${migration.checksum}`,
          );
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

    return {
      applied,
      skipped,
      total: resolved.length,
    };
  });
}
