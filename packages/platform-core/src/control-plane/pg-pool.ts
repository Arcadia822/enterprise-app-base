import { Pool, type PoolClient, type PoolConfig, type QueryResult } from 'pg';
import type { ControlPlaneDriver } from '@local-bi/contracts';
import type { ControlPlaneRuntimeConfig } from '../auth/config.ts';
import { FileControlPlaneStore } from './file-store.ts';
import { InMemoryControlPlaneStore } from './memory-store.ts';
import {
  loadControlPlaneMigrations,
  runControlPlaneMigrations,
  type MigrationRunResult,
  type PgPoolLike,
  type PgQueryResult,
  type PgSqlExecutor,
} from './pg-executor.ts';
import { PostgresControlPlaneStore } from './postgres-store.ts';
import type { ControlPlaneStore } from './store.ts';

export interface NodePgClientLike {
  query(text: string, values?: unknown[]): Promise<{ readonly rows: unknown[]; readonly rowCount: number | null }>;
  release(err?: Error | boolean): void;
}

export interface NodePgPoolLike {
  query(text: string, values?: unknown[]): Promise<{ readonly rows: unknown[]; readonly rowCount: number | null }>;
  connect(): Promise<NodePgClientLike>;
  end(): Promise<void>;
  on?(event: 'error', listener: (err: Error) => void): unknown;
}

export interface CreatePgPoolExecutorOptions {
  readonly connectionString: string;
  readonly max?: number;
  readonly idleTimeoutMillis?: number;
  readonly connectionTimeoutMillis?: number;
  readonly applicationName?: string;
  readonly ssl?: PoolConfig['ssl'];
  readonly poolFactory?: (config: PoolConfig) => NodePgPoolLike;
}

export interface PostgresReadinessOptions {
  readonly autoMigrate?: boolean;
  readonly migrationsDir?: string;
}

export interface PostgresReadinessResult {
  readonly ready: true;
  readonly migrationResult: MigrationRunResult | null;
  readonly securityEpochPresent: boolean;
  readonly appliedMigrationsCount: number;
}

export interface CreateControlPlaneStoreOptions {
  readonly config: ControlPlaneRuntimeConfig;
  readonly defaultStatePath?: string | null;
  readonly nowMs?: () => number;
  readonly tokenEncryptionSecret?: string | Buffer;
  readonly poolFactory?: (config: PoolConfig) => NodePgPoolLike;
  readonly pgPoolOptions?: Omit<CreatePgPoolExecutorOptions, 'connectionString' | 'poolFactory'>;
}

export interface ControlPlaneStoreHandle {
  readonly driver: ControlPlaneDriver;
  readonly store: ControlPlaneStore;
  readonly pool?: PgPoolLike;
  readonly statePath?: string | null;
  readonly redactedPgUrl?: string;
  ensureReady(): Promise<PostgresReadinessResult | null>;
  close(): Promise<void>;
}

const REQUIRED_CONTROL_PLANE_TABLES: readonly string[] = [
  'control.schema_migrations',
  'auth.auth_security_epoch',
  'auth.org_department',
  'auth.org_user',
  'auth.auth_session',
  'auth.auth_oauth_transaction',
  'control.permissions_policy_config',
  'control.user_role_assignments',
  'control.login_allowlist',
  'control.saved_views',
  'control.data_release_pointer',
];

export function redactPostgresUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      parsed.password = '***';
    }
    if (parsed.username) {
      parsed.username = '***';
    }
    return parsed.toString();
  } catch {
    return '[REDACTED_PG_URL]';
  }
}

function toPgQueryResult<Row>(
  result: Pick<QueryResult, 'rows' | 'rowCount'> | { readonly rows: unknown[]; readonly rowCount: number | null },
): PgQueryResult<Row> {
  const rows = Array.isArray(result.rows) ? (result.rows as readonly Row[]) : [];
  return {
    rows,
    rowCount: typeof result.rowCount === 'number' ? result.rowCount : rows.length,
  };
}

export function createPgPoolExecutor(options: CreatePgPoolExecutorOptions): PgPoolLike {
  const connectionString = options.connectionString.trim();
  if (!connectionString) {
    throw new Error('createPgPoolExecutor requires a non-empty connectionString');
  }

  const poolConfig: PoolConfig = {
    connectionString,
    max: options.max ?? 10,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
    application_name: options.applicationName ?? 'local-bi-control-plane',
    ...(options.ssl !== undefined ? { ssl: options.ssl } : {}),
  };

  const pool: NodePgPoolLike = options.poolFactory
    ? options.poolFactory(poolConfig)
    : (new Pool(poolConfig) as unknown as NodePgPoolLike);

  pool.on?.('error', (err: Error) => {
    console.warn(
      `[platform-core] PostgreSQL idle pool client error (${redactPostgresUrl(connectionString)}): ${err?.message ?? String(err)}`,
    );
  });

  return {
    async query<Row = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<PgQueryResult<Row>> {
      const res = await pool.query(sql, params ? [...params] : undefined);
      return toPgQueryResult<Row>(res);
    },

    async withTransaction<T>(fn: (tx: PgSqlExecutor) => Promise<T>): Promise<T> {
      const client: NodePgClientLike = await pool.connect();
      const txExecutor: PgSqlExecutor = {
        async query<Row = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<PgQueryResult<Row>> {
          const res = await client.query(sql, params ? [...params] : undefined);
          return toPgQueryResult<Row>(res);
        },
      };

      let committed = false;
      let begun = false;
      let releaseErr: Error | boolean | undefined;
      try {
        await client.query('BEGIN');
        begun = true;
        const value = await fn(txExecutor);
        await client.query('COMMIT');
        committed = true;
        return value;
      } catch (err) {
        if (!begun) {
          releaseErr = err instanceof Error ? err : true;
        } else if (!committed) {
          try {
            await client.query('ROLLBACK');
          } catch (rbErr) {
            // Destroy poisoned client instead of returning aborted/broken connection to idle pool.
            releaseErr = rbErr instanceof Error ? rbErr : true;
          }
        }
        throw err;
      } finally {
        client.release(releaseErr);
      }
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };
}

export async function verifyPostgresControlPlaneReadiness(
  pool: PgPoolLike,
  options: PostgresReadinessOptions = {},
): Promise<PostgresReadinessResult> {
  await pool.query('SELECT 1 AS ok;');

  let migrationResult: MigrationRunResult | null = null;
  if (options.autoMigrate === true) {
    const migrations = loadControlPlaneMigrations(options.migrationsDir);
    try {
      migrationResult = await runControlPlaneMigrations(pool, migrations);
    } catch (err) {
      const pgCode =
        err !== null && typeof err === 'object' && 'code' in err
          ? String((err as { readonly code?: unknown }).code)
          : '';
      if (pgCode === '42501') {
        throw new Error(
          'CONTROL_PLANE_AUTO_MIGRATE=true failed with PostgreSQL insufficient_privilege (42501): ' +
            'DDL migrations require a schema-owner/migration role rather than least-privilege app_control_rw. ' +
            'Apply db/migrations/*.sql out-of-band and disable CONTROL_PLANE_AUTO_MIGRATE for runtime roles.',
        );
      }
      throw err;
    }
  }

  const missingTables: string[] = [];
  for (const tableName of REQUIRED_CONTROL_PLANE_TABLES) {
    const res = await pool.query<{ readonly rel: string | null }>(
      'SELECT to_regclass($1) AS rel;',
      [tableName],
    );
    if (!res.rows[0]?.rel) {
      missingTables.push(tableName);
    }
  }
  if (missingTables.length > 0) {
    throw new Error(
      `PostgreSQL control-plane schema is not ready (missing tables: ${missingTables.join(', ')}). Apply db/migrations/*.sql or set CONTROL_PLANE_AUTO_MIGRATE=true.`,
    );
  }

  const epochRes = await pool.query<{ readonly id: number | string }>(
    'SELECT id FROM auth.auth_security_epoch WHERE id = 1 LIMIT 1;',
  );
  if (!epochRes.rows[0]) {
    throw new Error(
      'PostgreSQL control-plane schema is missing auth.auth_security_epoch seed row (id = 1). Apply db/migrations/*.sql first.',
    );
  }

  const migCountRes = await pool.query<{ readonly cnt: number | string }>(
    'SELECT COUNT(*) AS cnt FROM control.schema_migrations;',
  );
  const appliedMigrationsCount = Number(migCountRes.rows[0]?.cnt ?? 0);

  return {
    ready: true,
    migrationResult,
    securityEpochPresent: true,
    appliedMigrationsCount: Number.isFinite(appliedMigrationsCount) ? appliedMigrationsCount : 0,
  };
}

export function createControlPlaneStoreFromConfig(
  options: CreateControlPlaneStoreOptions,
): ControlPlaneStoreHandle {
  const { config } = options;

  if (config.driver === 'postgres') {
    const pgUrl = config.pgUrl?.trim();
    if (!pgUrl) {
      throw new Error('CONTROL_PLANE_DRIVER=postgres requires CONTROL_PLANE_PG_URL or DATABASE_URL');
    }
    const pool = createPgPoolExecutor({
      connectionString: pgUrl,
      ...options.pgPoolOptions,
      ...(options.poolFactory ? { poolFactory: options.poolFactory } : {}),
    });
    const store = new PostgresControlPlaneStore(pool, {
      ...(options.tokenEncryptionSecret !== undefined
        ? { tokenEncryptionSecret: options.tokenEncryptionSecret }
        : {}),
    });

    let readinessPromise: Promise<PostgresReadinessResult> | null = null;
    const ensureReady = (): Promise<PostgresReadinessResult> => {
      if (!readinessPromise) {
        readinessPromise = verifyPostgresControlPlaneReadiness(pool, {
          autoMigrate: config.autoMigrate === true,
          ...(config.migrationsDir ? { migrationsDir: config.migrationsDir } : {}),
        }).catch((err) => {
          readinessPromise = null;
          throw err;
        });
      }
      return readinessPromise;
    };

    return {
      driver: 'postgres',
      store,
      pool,
      redactedPgUrl: redactPostgresUrl(pgUrl),
      ensureReady,
      async close(): Promise<void> {
        await pool.close?.();
      },
    };
  }

  const resolvedStatePath =
    config.driver === 'file'
      ? (config.statePath ?? options.defaultStatePath ?? undefined)
      : options.defaultStatePath === null
        ? null
        : (config.statePath ?? options.defaultStatePath ?? null);

  if (config.driver === 'file' && !resolvedStatePath) {
    throw new Error('CONTROL_PLANE_DRIVER=file requires CONTROL_PLANE_STATE_PATH or defaultStatePath');
  }

  const store: ControlPlaneStore =
    typeof resolvedStatePath === 'string' && resolvedStatePath.trim().length > 0
      ? new FileControlPlaneStore({
          filePath: resolvedStatePath,
          ...(options.nowMs ? { nowMs: options.nowMs } : {}),
          ...(options.tokenEncryptionSecret !== undefined
            ? { tokenEncryptionSecret: options.tokenEncryptionSecret }
            : {}),
        })
      : new InMemoryControlPlaneStore({
          ...(options.nowMs ? { nowMs: options.nowMs } : {}),
        });

  return {
    driver: config.driver,
    store,
    statePath: resolvedStatePath ?? null,
    async ensureReady(): Promise<null> {
      return null;
    },
    async close(): Promise<void> {},
  };
}

export type { PoolClient, PoolConfig };
