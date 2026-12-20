import type { DomainSqlExecutor, DomainSqlQueryResult } from '@local-bi/contracts';
import type { PgPoolLike, PgSqlExecutor } from '../control-plane/pg-executor.ts';
import { createPgPoolExecutor, type CreatePgPoolExecutorOptions } from '../control-plane/pg-pool.ts';

export class DomainDbAccessDeniedError extends Error {
  readonly code = 'FORBIDDEN' as const;

  constructor(message: string) {
    super(message);
    this.name = 'DomainDbAccessDeniedError';
  }
}

const FORBIDDEN_SECRET_TABLES: readonly string[] = [
  'auth.auth_session',
  'auth.auth_device_code',
  'auth.auth_oauth_transaction',
  'auth.auth_security_epoch',
  'auth.auth_perm_audit_log',
  'auth.org_sync_cursor',
  'auth.org_event_dedup',
  'control.permissions_policy_config',
  'control.user_role_assignments',
  'control.login_allowlist',
  'control.saved_views',
  'control.report_routines',
  'control.report_runs',
  'control.report_schedule_leases',
  'control.etl_field_binding',
  'control.etl_batch_audit',
  'control.daily_report_archive',
  'control.data_release_pointer_history',
  'control.schema_migrations',
];

const FORBIDDEN_BARE_TABLE_NAMES: readonly string[] = Array.from(
  new Set([
    ...FORBIDDEN_SECRET_TABLES.map((entry) => entry.split('.')[1]!),
    'auth_refresh_token',
    'auth_login_audit',
    'auth_audit_log',
    'auth_oauth_state',
    'auth_pkce_state',
    'auth_credential',
  ]),
);

const DEFAULT_FORBIDDEN_CONTROL_ROLES: readonly string[] = ['app_control_rw'];

const PRIVILEGE_OR_SESSION_MUTATION_RE =
  /\b(?:set\s+(?:local\s+|session\s+)?(?:role|session\s+authorization|search_path|default_transaction_read_only|transaction_read_only)|reset\s+(?:role|session\s+authorization|search_path|all)|set_config\s*\()/i;

const CERBOS_SCHEMA_RE = /\bcerbos_policies\b/i;

const WRITE_OR_DDL_VERB_RE =
  /\b(?:insert|update|delete|merge|truncate|copy|alter|drop|create|grant|revoke|comment|security\s+label|lock|vacuum|reindex|cluster|do|call)\b/i;

const PLATFORM_SCHEMA_TOKEN_RE = /\b(?:auth|control|cerbos_policies)\b/i;

const READ_ONLY_LEADING_VERB_RE = /^(?:select|with|values|show|table)\b/i;

const READ_ONLY_FORBIDDEN_LOCK_OR_MUTATION_RE =
  /\b(?:insert|update|delete|merge|truncate|copy|alter|drop|create|grant|revoke|comment|security\s+label|lock|vacuum|reindex|cluster|do|call|set|reset|for\s+(?:no\s+key\s+)?update|for\s+(?:key\s+)?share)\b/i;

interface LexedSqlResult {
  readonly normalized: string;
  readonly hasUnicodeEscape: boolean;
  readonly hasUnterminatedToken: boolean;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Lexes PostgreSQL SQL respecting standard_conforming_strings = on:
 * - Standard single-quoted strings `'...'` treat `\` as a literal character (only `''` escapes `'`).
 * - Escape string literals `E'...'` / `e'...'` honor both `''` and `\.` escapes.
 * - Flags `U&'...'` / `U&"..."` Unicode escape syntax and unterminated tokens so callers fail closed.
 * - Strips comments and string literals while unwrapping double-quoted identifiers.
 */
function lexSqlForGuard(sql: string): LexedSqlResult {
  const out: string[] = [];
  const n = sql.length;
  let i = 0;
  let hasUnicodeEscape = false;
  let hasUnterminatedToken = false;

  while (i < n) {
    const ch = sql[i]!;

    // Single-line comment -- ...
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') {
        i += 1;
      }
      out.push(' ');
      continue;
    }

    // Block comment /* ... */ (supports PostgreSQL nesting)
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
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
        hasUnterminatedToken = true;
      }
      out.push(' ');
      continue;
    }

    // Unicode escape literal/identifier U&'...' or U&"..."
    if (
      (ch === 'u' || ch === 'U') &&
      sql[i + 1] === '&' &&
      (sql[i + 2] === '\'' || sql[i + 2] === '"') &&
      !isIdentChar(sql[i - 1])
    ) {
      hasUnicodeEscape = true;
      out.push(' U& ');
      i += 2;
      continue;
    }

    // PostgreSQL C-style escape string E'...' / e'...'
    if (
      (ch === 'e' || ch === 'E') &&
      sql[i + 1] === '\'' &&
      !isIdentChar(sql[i - 1])
    ) {
      i += 2;
      let closed = false;
      while (i < n) {
        if (sql[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (sql[i] === '\'' && sql[i + 1] === '\'') {
          i += 2;
          continue;
        }
        if (sql[i] === '\'') {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        hasUnterminatedToken = true;
      }
      out.push(" '' ");
      continue;
    }

    // Standard single-quoted string literal '...' (standard_conforming_strings = on: `\` is literal!)
    if (ch === '\'') {
      i += 1;
      let closed = false;
      while (i < n) {
        if (sql[i] === '\'' && sql[i + 1] === '\'') {
          i += 2;
          continue;
        }
        if (sql[i] === '\'') {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        hasUnterminatedToken = true;
      }
      out.push(" '' ");
      continue;
    }

    // Dollar-quoted string literal $tag$...$tag$
    if (ch === '$') {
      const rest = sql.slice(i);
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest);
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx >= 0) {
          i = endIdx + tag.length;
        } else {
          hasUnterminatedToken = true;
          i = n;
        }
        out.push(" '' ");
        continue;
      }
    }

    // Double-quoted identifier "schema"."table" -> unwrap quotes so guard sees schema.table
    if (ch === '"') {
      i += 1;
      let ident = '';
      let closed = false;
      while (i < n) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          ident += '"';
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i += 1;
          closed = true;
          break;
        }
        ident += sql[i];
        i += 1;
      }
      if (!closed) {
        hasUnterminatedToken = true;
      }
      out.push(` ${ident} `);
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return {
    normalized: out.join('').replace(/\s+/g, ' ').trim(),
    hasUnicodeEscape,
    hasUnterminatedToken,
  };
}

function assertSingleStatement(normalized: string): string {
  const withoutTrailingSemi = normalized.replace(/;\s*$/, '').trim();
  if (!withoutTrailingSemi) {
    throw new DomainDbAccessDeniedError('Domain SQL query must contain a non-empty statement');
  }
  if (withoutTrailingSemi.includes(';')) {
    throw new DomainDbAccessDeniedError(
      'Domain DB executor forbids multi-statement SQL batches (semicolon chaining)',
    );
  }
  return withoutTrailingSemi;
}

export function assertDomainSqlAllowed(sql: string): void {
  if (typeof sql !== 'string' || sql.trim().length === 0) {
    throw new DomainDbAccessDeniedError('Domain SQL query must be a non-empty string');
  }
  const lexed = lexSqlForGuard(sql);
  if (lexed.hasUnterminatedToken) {
    throw new DomainDbAccessDeniedError(
      'Domain DB executor rejected malformed SQL with unterminated quote or comment',
    );
  }
  if (lexed.hasUnicodeEscape) {
    throw new DomainDbAccessDeniedError(
      'Domain DB executor forbids PostgreSQL U& Unicode escape literals and identifiers',
    );
  }

  const normalized = assertSingleStatement(lexed.normalized);

  if (PRIVILEGE_OR_SESSION_MUTATION_RE.test(normalized)) {
    throw new DomainDbAccessDeniedError(
      'Domain DB executor forbids role, search_path, transaction mode, or session config mutations',
    );
  }

  if (CERBOS_SCHEMA_RE.test(normalized)) {
    throw new DomainDbAccessDeniedError(
      'Domain DB executor cannot access platform policy schema (cerbos_policies)',
    );
  }

  if (WRITE_OR_DDL_VERB_RE.test(normalized) && PLATFORM_SCHEMA_TOKEN_RE.test(normalized)) {
    throw new DomainDbAccessDeniedError(
      'Domain DB executor forbids write/DDL/privilege operations referencing platform auth/control schemas',
    );
  }

  const lowered = normalized.toLowerCase();
  for (const forbidden of FORBIDDEN_SECRET_TABLES) {
    const [schema, table] = forbidden.split('.');
    const pattern = new RegExp(`\\b${schema}\\s*\\.\\s*${table}\\b`, 'i');
    if (pattern.test(lowered)) {
      throw new DomainDbAccessDeniedError(
        `Domain DB executor cannot access control-plane table "${forbidden}"`,
      );
    }
  }

  for (const bareTable of FORBIDDEN_BARE_TABLE_NAMES) {
    const barePattern = new RegExp(`\\b${bareTable}\\b`, 'i');
    if (barePattern.test(lowered)) {
      throw new DomainDbAccessDeniedError(
        `Domain DB executor cannot access restricted platform table "${bareTable}"`,
      );
    }
  }
}

export function assertReadOnlyDomainSqlAllowed(sql: string): void {
  assertDomainSqlAllowed(sql);
  const lexed = lexSqlForGuard(sql);
  const normalized = assertSingleStatement(lexed.normalized);

  if (!READ_ONLY_LEADING_VERB_RE.test(normalized)) {
    throw new DomainDbAccessDeniedError(
      'Read-only domain DB channel only permits SELECT/WITH/VALUES/SHOW queries',
    );
  }
  if (READ_ONLY_FORBIDDEN_LOCK_OR_MUTATION_RE.test(normalized)) {
    throw new DomainDbAccessDeniedError(
      'Read-only domain DB channel forbids data mutations, DDL, or row-locking clauses',
    );
  }
}

const READ_ONLY_PG_QUERY_FN = Symbol('local_bi_read_only_pg_query');

interface ExecutorWithReadOnlyPgHook extends DomainSqlExecutor {
  readonly [READ_ONLY_PG_QUERY_FN]?: <Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ) => Promise<DomainSqlQueryResult<Row>>;
}

export function createReadOnlyDomainDbExecutor(
  executor: DomainSqlExecutor,
): DomainSqlExecutor {
  const hook = (executor as ExecutorWithReadOnlyPgHook)[READ_ONLY_PG_QUERY_FN];
  return {
    async query<Row = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<DomainSqlQueryResult<Row>> {
      assertReadOnlyDomainSqlAllowed(sql);
      if (typeof hook === 'function') {
        return hook<Row>(sql, params);
      }
      return executor.query<Row>(sql, params);
    },
  };
}

export interface VerifyDomainDbRoleIsolationOptions {
  readonly forbiddenRoles?: readonly string[];
}

export async function verifyDomainDbRoleIsolation(
  executor: PgSqlExecutor | PgPoolLike,
  options?: VerifyDomainDbRoleIsolationOptions,
): Promise<{ readonly currentUser: string; readonly isSuperuser: boolean }> {
  const forbidden = new Set(
    (options?.forbiddenRoles ?? DEFAULT_FORBIDDEN_CONTROL_ROLES).map((r) => r.trim().toLowerCase()),
  );
  const res = await executor.query<{
    readonly current_user?: string;
    readonly is_superuser?: boolean;
  }>(
    `SELECT current_user AS current_user,
            COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) AS is_superuser;`,
  );
  const row = res.rows[0];
  const currentUser = typeof row?.current_user === 'string' ? row.current_user.trim() : '';
  const isSuperuser = row?.is_superuser === true;

  if (!currentUser) {
    throw new DomainDbAccessDeniedError(
      'Domain DB role isolation check failed: could not determine current PostgreSQL role',
    );
  }
  if (isSuperuser) {
    throw new DomainDbAccessDeniedError(
      `Domain DB role isolation check failed: PostgreSQL role "${currentUser}" must not be a superuser`,
    );
  }
  if (forbidden.has(currentUser.toLowerCase())) {
    throw new DomainDbAccessDeniedError(
      `Domain DB role isolation check failed: PostgreSQL role "${currentUser}" is a forbidden control-plane role`,
    );
  }
  return { currentUser, isSuperuser };
}

export interface CreateDomainDbExecutorOptions {
  readonly executor: PgSqlExecutor | PgPoolLike | DomainSqlExecutor;
  readonly verifyRoleOnFirstUse?: boolean;
  readonly forbiddenRoles?: readonly string[];
}

export function createDomainDbExecutor(
  options: CreateDomainDbExecutorOptions,
): DomainSqlExecutor {
  const base = options.executor;
  let roleVerificationPromise: Promise<void> | null = null;

  const ensureRoleVerified = async (): Promise<void> => {
    if (!options.verifyRoleOnFirstUse) {
      return;
    }
    if (!roleVerificationPromise) {
      roleVerificationPromise = verifyDomainDbRoleIsolation(base, {
        forbiddenRoles: options.forbiddenRoles,
      })
        .then(() => undefined)
        .catch((err) => {
          if (!(err instanceof DomainDbAccessDeniedError)) {
            roleVerificationPromise = null;
          }
          throw err;
        });
    }
    await roleVerificationPromise;
  };

  const wrapExecutor = (target: PgSqlExecutor | DomainSqlExecutor): DomainSqlExecutor => ({
    async query<Row = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<DomainSqlQueryResult<Row>> {
      assertDomainSqlAllowed(sql);
      return target.query<Row>(sql, params);
    },
  });

  const wrapped: ExecutorWithReadOnlyPgHook = {
    async query<Row = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<DomainSqlQueryResult<Row>> {
      assertDomainSqlAllowed(sql);
      await ensureRoleVerified();
      return base.query<Row>(sql, params);
    },
    ...(typeof (base as PgPoolLike).withTransaction === 'function'
      ? {
          async withTransaction<T>(fn: (tx: DomainSqlExecutor) => Promise<T>): Promise<T> {
            await ensureRoleVerified();
            return (base as PgPoolLike).withTransaction(async (tx) => fn(wrapExecutor(tx)));
          },
          async [READ_ONLY_PG_QUERY_FN]<Row = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ): Promise<DomainSqlQueryResult<Row>> {
            assertReadOnlyDomainSqlAllowed(sql);
            await ensureRoleVerified();
            return (base as PgPoolLike).withTransaction(async (tx) => {
              await tx.query('SET LOCAL transaction_read_only = on');
              return tx.query<Row>(sql, params);
            });
          },
        }
      : {}),
  };

  return wrapped;
}

export interface DomainDbHandle {
  readonly executor: DomainSqlExecutor;
  readonly pool?: PgPoolLike;
  close(): Promise<void>;
}

export function resolveDomainDatabaseUrlFromEnv(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const raw = env.APP_DOMAIN_DATABASE_URL?.trim() || '';
  if (!raw) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      'Invalid APP_DOMAIN_DATABASE_URL: expected a valid postgres:// or postgresql:// URL',
    );
  }
  if ((parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') || !parsed.host) {
    throw new Error(
      'Invalid APP_DOMAIN_DATABASE_URL: protocol must be postgres:// or postgresql://',
    );
  }
  return raw;
}

function normalizePgUrlForComparison(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.protocol}//${parsed.username}:${parsed.password}@${parsed.host}${parsed.pathname}`.toLowerCase();
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

export interface CreateDomainDbHandleFromUrlOptions
  extends Omit<CreatePgPoolExecutorOptions, 'connectionString'> {
  readonly controlPlanePgUrl?: string;
  readonly forbiddenRoles?: readonly string[];
  readonly verifyRoleOnFirstUse?: boolean;
}

export function createDomainDbHandleFromUrl(
  connectionString: string,
  options?: CreateDomainDbHandleFromUrlOptions,
): DomainDbHandle {
  if (
    options?.controlPlanePgUrl &&
    normalizePgUrlForComparison(connectionString) ===
      normalizePgUrlForComparison(options.controlPlanePgUrl)
  ) {
    throw new DomainDbAccessDeniedError(
      'APP_DOMAIN_DATABASE_URL must use a distinct least-privilege PostgreSQL role and must not match CONTROL_PLANE_PG_URL',
    );
  }

  const { controlPlanePgUrl: _cp, forbiddenRoles, verifyRoleOnFirstUse, ...poolOpts } = options ?? {};
  const pool = createPgPoolExecutor({
    connectionString,
    applicationName: poolOpts.applicationName ?? 'local-bi-domain-oltp',
    ...poolOpts,
  });
  const executor = createDomainDbExecutor({
    executor: pool,
    verifyRoleOnFirstUse: verifyRoleOnFirstUse ?? true,
    forbiddenRoles,
  });
  return {
    executor,
    pool,
    async close(): Promise<void> {
      await pool.close?.();
    },
  };
}
