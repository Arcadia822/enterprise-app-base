import { randomUUID } from 'node:crypto';
import type {
  AuthUserIdentity,
  DataSourceAction,
  DataSourceFieldType,
  DomainMcpToolDef,
  DomainPermissionsCatalog,
  DomainRouter,
  DomainSqlExecutor,
  EffectiveDataSourcePermission,
  EffectivePermissionsResponse,
  McpToolExecutionContext,
  PlatformRequestContext,
  V3RlsDynamicOrgNodeInput,
  V3RlsSchemaColumnMap,
} from '@local-bi/contracts';
import { z } from 'zod';
export { z };
import { emitDomainEvent, type EventOutboxStore } from '../events/outbox.ts';
import {
  compileV3RlsSql,
  escapeV3RlsSqlLike,
  evaluateV3RlsRow,
  extractDynamicOrgNodesFromPrincipal,
  reindexV3RlsSqlPlaceholders,
} from '../permissions/index.ts';
import { formatZodErrorMessage } from '../server/http/typed-app.ts';
import { checkEffectiveDataSourceAction } from '../server/request-context.ts';

export const DOMAIN_ENTITY_TABLE_NAME_RE =
  /^(domain_[a-z0-9][a-z0-9_]{0,62})\.([a-z][a-z0-9_]{0,62})$/;
export const DOMAIN_ENTITY_IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
export const DOMAIN_ENTITY_KEY_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const DOMAIN_ENTITY_EVENT_PREFIX_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
export const DOMAIN_ENTITY_MCP_TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;

const FORBIDDEN_IDENTIFIERS = new Set(['__proto__', 'constructor', 'prototype']);

export type DomainEntityColumnType = 'text' | 'number' | 'boolean' | 'date' | 'json';
export type DomainEntityStorageMode = 'postgres' | 'memory';
export type DomainEntitySortDir = 'asc' | 'desc';

export type DomainEntityErrorCode =
  | 'RECORD_NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'VERSION_CONFLICT'
  | 'FORBIDDEN';

export class DomainEntityError extends Error {
  readonly statusCode: number;
  readonly code: DomainEntityErrorCode;

  constructor(statusCode: number, code: DomainEntityErrorCode, message: string) {
    super(message);
    this.name = 'DomainEntityError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface DomainEntityColumnDescriptor {
  /** PostgreSQL column name (snake_case identifier). */
  readonly name: string;
  /** Optional JS/Zod object property key if different from SQL `name` (defaults to `name`). */
  readonly prop?: string;
  readonly type: DomainEntityColumnType;
  readonly filterable?: boolean;
  readonly searchable?: boolean;
  readonly sortable?: boolean;
  readonly updatable?: boolean;
  /** Optional V3 permissions catalog field key mapped to this column for SQL + memory RLS. */
  readonly rlsField?: string;
  /** Optional explicit V3 RLS field type override (e.g. `'org_hierarchy'`, `'user_id'`, `'enum'`). */
  readonly rlsFieldType?: DataSourceFieldType;
}

export interface DomainEntityAuditColumns {
  readonly createdAt?: string | false;
  readonly updatedAt?: string | false;
  readonly createdBy?: string | false;
  readonly updatedBy?: string | false;
  readonly deletedAt?: string;
  readonly version?: string;
}

export interface DomainEntityMcpOptions {
  readonly enabled?: boolean;
  readonly toolPrefix?: string;
}

export interface DomainEntitySpec<
  TCreateInput extends Record<string, unknown> = Record<string, unknown>,
  TUpdateInput extends Record<string, unknown> = Record<string, unknown>,
  TRow extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly domainId: string;
  readonly entityKey: string;
  /** Fully-qualified PostgreSQL table in a `domain_*` schema (e.g. `domain_oltp.tasks`). */
  readonly tableName: string;
  readonly dataSourceKey: string;
  /** Primary key column name (defaults to `'id'`). */
  readonly idColumn?: string;
  readonly columns: readonly DomainEntityColumnDescriptor[];
  readonly createSchema: z.ZodType<TCreateInput, z.ZodTypeDef, unknown>;
  readonly updateSchema: z.ZodType<TUpdateInput, z.ZodTypeDef, unknown>;
  readonly rowSchema: z.ZodType<TRow, z.ZodTypeDef, unknown>;
  /** Soft delete via `deleted_at` column (defaults to `true`). */
  readonly softDelete?: boolean;
  /** Optimistic locking via `version` column returning `409 VERSION_CONFLICT` (defaults to `true`). */
  readonly optimisticLocking?: boolean;
  /**
   * Optional outbox event prefix (e.g. `'crm.account'`). When set, automatically emits
   * `<prefix>.created`, `<prefix>.updated`, `<prefix>.deleted` (and `<prefix>.restored`)
   * inside the same DB transaction via `emitDomainEvent`.
   */
  readonly outboxEventPrefix?: string;
  /** Optional MCP tool generation settings. */
  readonly mcp?: DomainEntityMcpOptions;
  /** Optional V3 permissions catalog for org hierarchy & field type metadata. */
  readonly permissionsCatalog?: DomainPermissionsCatalog;
  /** Optional system/audit column name overrides. */
  readonly auditColumns?: DomainEntityAuditColumns;
  /** Optional default sort column and direction. */
  readonly defaultSort?: { readonly field: string; readonly direction?: DomainEntitySortDir };
  /** Optional custom primary key ID generator. */
  readonly generateId?: () => string;
  /** Optional initial seed rows for Zero-Docker memory fallback mode. */
  readonly initialMemoryRows?: readonly Record<string, unknown>[];
  /** Optional EventOutboxStore used when running in Zero-Docker memory mode. */
  readonly memoryOutboxStore?: EventOutboxStore;
  /** Default list page size (defaults to `50`). */
  readonly defaultLimit?: number;
  /** Maximum list page size (defaults to `200`, capped at `1000`). */
  readonly maxLimit?: number;
  /** Optional OpenAPI tags for generated routes. */
  readonly openApiTags?: readonly string[];
}

export interface DomainEntityContext {
  readonly domainId?: string;
  readonly user: Pick<
    AuthUserIdentity,
    'userId' | 'departmentId' | 'ancestorDeptIds' | 'roles' | 'isGuest'
  > &
    Partial<AuthUserIdentity>;
  readonly isAdmin?: boolean;
  readonly effectivePermissions: EffectivePermissionsResponse;
  readonly domainDb?: DomainSqlExecutor | null;
  readonly outboxStore?: EventOutboxStore | null;
  readonly permissionsCatalog?: DomainPermissionsCatalog;
  readonly dynamicOrgNodes?: readonly V3RlsDynamicOrgNodeInput[];
  readonly nowMs?: () => number;
}

export interface DomainEntityListQuery {
  readonly filters?: Readonly<Record<string, unknown>>;
  readonly search?: string;
  readonly sortBy?: string;
  readonly sortDir?: DomainEntitySortDir;
  readonly limit?: number;
  readonly offset?: number;
  readonly includeDeleted?: boolean;
}

export interface DomainEntityListResult<TRow> {
  readonly items: readonly TRow[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly storageMode: DomainEntityStorageMode;
}

export interface DomainEntityDeleteResult {
  readonly deleted: true;
  readonly id: string;
  readonly version?: number;
}

export interface DomainEntityRepository<
  TCreateInput extends Record<string, unknown>,
  TUpdateInput extends Record<string, unknown>,
  TRow extends Record<string, unknown>,
> {
  list(ctx: DomainEntityContext, query?: DomainEntityListQuery): Promise<DomainEntityListResult<TRow>>;
  getById(
    ctx: DomainEntityContext,
    id: string,
    options?: { readonly includeDeleted?: boolean },
  ): Promise<TRow | null>;
  create(ctx: DomainEntityContext, input: TCreateInput | unknown): Promise<TRow>;
  update(
    ctx: DomainEntityContext,
    id: string,
    patch: TUpdateInput | unknown,
    expectedVersion?: number,
  ): Promise<TRow>;
  softDelete(
    ctx: DomainEntityContext,
    id: string,
    expectedVersion?: number,
  ): Promise<DomainEntityDeleteResult>;
  restore(ctx: DomainEntityContext, id: string): Promise<TRow>;
  /** Clears the Zero-Docker in-memory store (intended for tests). */
  clearMemoryStore(): void;
}

export interface DomainEntityDefinition<
  TCreateInput extends Record<string, unknown>,
  TUpdateInput extends Record<string, unknown>,
  TRow extends Record<string, unknown>,
> {
  readonly domainId: string;
  readonly entityKey: string;
  readonly tableName: string;
  readonly schemaName: string;
  readonly rawTableName: string;
  readonly dataSourceKey: string;
  readonly idColumn: string;
  readonly softDelete: boolean;
  readonly optimisticLocking: boolean;
  readonly outboxEventPrefix?: string;
  readonly columns: readonly DomainEntityColumnDescriptor[];
  readonly repository: DomainEntityRepository<TCreateInput, TUpdateInput, TRow>;
  registerRoutes(router: DomainRouter, basePath?: string): void;
  createMcpTools(): readonly DomainMcpToolDef[];
}

interface ResolvedColumn {
  readonly name: string;
  readonly prop: string;
  readonly type: DomainEntityColumnType;
  readonly filterable: boolean;
  readonly searchable: boolean;
  readonly sortable: boolean;
  readonly updatable: boolean;
  readonly rlsField?: string;
  readonly rlsFieldType?: DataSourceFieldType;
}

interface ResolvedAuditCols {
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly createdBy: string | null;
  readonly updatedBy: string | null;
  readonly deletedAt: string | null;
  readonly version: string | null;
}

interface CompiledRlsCheck {
  readonly allowed: boolean;
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly isAdminBypass: boolean;
  readonly rule?: EffectiveDataSourcePermission;
}

function quoteIdent(ident: string): string {
  return `"${ident}"`;
}

function assertSafeIdentifier(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    !DOMAIN_ENTITY_IDENT_RE.test(value) ||
    FORBIDDEN_IDENTIFIERS.has(value)
  ) {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      `Invalid ${label} "${String(value)}": must match ${DOMAIN_ENTITY_IDENT_RE.source}`,
    );
  }
  return value;
}

function assertSafePropKey(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value) ||
    FORBIDDEN_IDENTIFIERS.has(value)
  ) {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      `Invalid ${label} "${String(value)}": expected a safe identifier`,
    );
  }
  return value;
}

export function assertSafeDomainEntityTableName(tableName: string): {
  readonly schema: string;
  readonly table: string;
  readonly qualifiedSql: string;
} {
  if (typeof tableName !== 'string') {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      'tableName must be a string in a domain_* schema',
    );
  }
  const match = DOMAIN_ENTITY_TABLE_NAME_RE.exec(tableName.trim());
  if (!match) {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      `Invalid tableName "${tableName}": must match ${DOMAIN_ENTITY_TABLE_NAME_RE.source} (only domain_* schemas are permitted)`,
    );
  }
  const schema = match[1]!;
  const table = match[2]!;
  return {
    schema,
    table,
    qualifiedSql: `${quoteIdent(schema)}.${quoteIdent(table)}`,
  };
}

function mapColumnTypeToRlsFieldType(colType: DomainEntityColumnType): DataSourceFieldType {
  switch (colType) {
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'date':
      return 'date';
    case 'text':
    case 'json':
    default:
      return 'string';
  }
}

function coerceScalarValue(
  raw: unknown,
  colType: DomainEntityColumnType,
  colName: string,
): unknown {
  if (raw === null) {
    return null;
  }
  if (colType === 'number') {
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) {
        throw new DomainEntityError(400, 'INVALID_REQUEST', `Filter "${colName}" must be a finite number`);
      }
      return raw;
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const parsed = Number(raw.trim());
      if (!Number.isFinite(parsed)) {
        throw new DomainEntityError(400, 'INVALID_REQUEST', `Filter "${colName}" must be a valid number`);
      }
      return parsed;
    }
    throw new DomainEntityError(400, 'INVALID_REQUEST', `Filter "${colName}" must be a number`);
  }
  if (colType === 'boolean') {
    if (typeof raw === 'boolean') {
      return raw;
    }
    if (typeof raw === 'string') {
      const lowered = raw.trim().toLowerCase();
      if (lowered === 'true' || lowered === '1') return true;
      if (lowered === 'false' || lowered === '0') return false;
    }
    throw new DomainEntityError(400, 'INVALID_REQUEST', `Filter "${colName}" must be a boolean`);
  }
  if (colType === 'date') {
    if (raw instanceof Date) {
      if (Number.isNaN(raw.getTime())) {
        throw new DomainEntityError(400, 'INVALID_REQUEST', `Filter "${colName}" must be a valid date`);
      }
      return raw.toISOString();
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
    throw new DomainEntityError(400, 'INVALID_REQUEST', `Filter "${colName}" must be a date string`);
  }
  if (colType === 'json') {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      `Direct equality filtering on json column "${colName}" is not supported`,
    );
  }
  if (typeof raw === 'string') {
    return raw;
  }
  if (typeof raw === 'number' || typeof raw === 'boolean') {
    return String(raw);
  }
  throw new DomainEntityError(400, 'INVALID_REQUEST', `Filter "${colName}" has an unsupported value`);
}

function serializeValueForPg(value: unknown, colType: DomainEntityColumnType): unknown {
  if (value === undefined || value === null) {
    return null;
  }
  if (colType === 'json') {
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  if (colType === 'date' && value instanceof Date) {
    return value.toISOString();
  }
  return value;
}

function normalizePgCell(value: unknown, colType?: DomainEntityColumnType): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (colType === 'number' && typeof value === 'string' && value.trim().length > 0) {
    const num = Number(value);
    if (Number.isFinite(num)) {
      return num;
    }
  }
  if (colType === 'json' && typeof value === 'string') {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }
  return value;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function validateId(id: string): string {
  if (typeof id !== 'string') {
    throw new DomainEntityError(400, 'INVALID_REQUEST', 'Record id must be a non-empty string');
  }
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 128 || hasControlChars(trimmed)) {
    throw new DomainEntityError(400, 'INVALID_REQUEST', 'Record id is invalid');
  }
  return trimmed;
}

function isEffectiveAdminContext(ctx: DomainEntityContext): boolean {
  const isGuest = ctx.user.isGuest === true || ctx.effectivePermissions.isGuest === true;
  return !isGuest && (ctx.isAdmin === true || ctx.effectivePermissions.isAdmin === true);
}

function resolveContextNowIso(ctx: DomainEntityContext): string {
  return new Date((ctx.nowMs ?? Date.now)()).toISOString();
}

function handleDomainEntityRouteError(ctx: PlatformRequestContext, err: unknown): void {
  if (err instanceof DomainEntityError) {
    ctx.sendJson(err.statusCode, {
      ok: false,
      code: err.code,
      message: err.message,
    });
    return;
  }
  throw err;
}

function validateExpectedVersion(expectedVersion: unknown): number | undefined {
  if (expectedVersion === undefined || expectedVersion === null) {
    return undefined;
  }
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isInteger(expectedVersion) ||
    expectedVersion < 1
  ) {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      'expectedVersion must be a positive integer',
    );
  }
  return expectedVersion;
}

function parseIfMatchHeader(rawHeader: string | string[] | undefined): number | undefined {
  if (rawHeader === undefined) {
    return undefined;
  }
  const first = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof first !== 'string') {
    return undefined;
  }
  const trimmed = first.trim();
  if (!trimmed || trimmed === '*') {
    return undefined;
  }
  const stripped = trimmed
    .replace(/^W\//i, '')
    .replace(/^"/, '')
    .replace(/"$/, '')
    .trim();
  if (!/^\d+$/.test(stripped)) {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      `Invalid If-Match version header "${trimmed}": expected a positive integer`,
    );
  }
  const parsed = Number(stripped);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      `Invalid If-Match version header "${trimmed}": expected a positive integer`,
    );
  }
  return parsed;
}

function isZodObjectWithExtend(
  schema: z.ZodTypeAny,
): schema is z.ZodObject<z.ZodRawShape> {
  return (
    schema !== null &&
    typeof schema === 'object' &&
    'shape' in schema &&
    typeof (schema as { extend?: unknown }).extend === 'function'
  );
}

function normalizeBasePath(rawBasePath: string | undefined, entityKey: string): string {
  const raw = rawBasePath?.trim() || `/${entityKey}`;
  const withLead = raw.startsWith('/') ? raw : `/${raw}`;
  return withLead.length > 1 && withLead.endsWith('/') ? withLead.slice(0, -1) : withLead;
}

function compareMemoryValues(a: unknown, b: unknown, dir: DomainEntitySortDir): number {
  const mult = dir === 'asc' ? 1 : -1;
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') {
    return (a - b) * mult;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return (Number(a) - Number(b)) * mult;
  }
  return String(a).localeCompare(String(b)) * mult;
}

function cloneRecord(rec: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(rec)) as Record<string, unknown>;
}

async function runInTransaction<T>(
  db: DomainSqlExecutor,
  fn: (tx: DomainSqlExecutor) => Promise<T>,
): Promise<T> {
  if (typeof db.withTransaction === 'function') {
    return db.withTransaction(fn);
  }
  return fn(db);
}

function buildFailClosedPermissionsForMcp(
  mcpCtx: McpToolExecutionContext,
): EffectivePermissionsResponse {
  if (mcpCtx.effectivePermissions) {
    return mcpCtx.effectivePermissions;
  }
  const isGuest = mcpCtx.principal.attr.custom?.isGuest === true;
  const isAdmin = !isGuest && mcpCtx.principal.roles.includes('platform_admin');
  return {
    ok: true,
    userId: mcpCtx.principal.id,
    isAdmin,
    isGuest,
    loginAllowed: true,
    policyRevision: 0,
    permHash: '',
    allowedPages: [],
    variables: {
      mode: isAdmin ? 'all' : 'manual',
      allowUnfilteredAll: isAdmin,
      allowedValues: isAdmin ? ['*'] : [],
    },
    dataSources: {},
  };
}

function buildEntityContextFromMcp(
  mcpCtx: McpToolExecutionContext,
  permissionsCatalog?: DomainPermissionsCatalog,
): DomainEntityContext {
  const isGuest = mcpCtx.principal.attr.custom?.isGuest === true;
  const isAdmin = !isGuest && mcpCtx.principal.roles.includes('platform_admin');
  const dynamicOrgNodes = extractDynamicOrgNodesFromPrincipal(mcpCtx.principal);
  return {
    domainId: mcpCtx.domainId,
    user: {
      userId: mcpCtx.principal.id,
      departmentId: mcpCtx.principal.attr.primary_dept_id,
      ancestorDeptIds: [...mcpCtx.principal.attr.ancestor_dept_ids],
      roles: [...mcpCtx.principal.roles],
      ...(isGuest ? { isGuest: true } : {}),
    },
    isAdmin,
    effectivePermissions: buildFailClosedPermissionsForMcp(mcpCtx),
    domainDb: mcpCtx.domainDb ?? null,
    ...(permissionsCatalog ? { permissionsCatalog } : {}),
    ...(dynamicOrgNodes.length > 0 ? { dynamicOrgNodes } : {}),
  };
}

/**
 * Declarative Drizzle/PostgreSQL relational CRUD factory for normalized business tables under
 * `domain_<id>` or `domain_oltp`, with automatic Zero-Docker in-memory fallback, SQL-pushed
 * V3 RLS predicates (`compileV3RlsSql`), soft delete, optimistic locking (`409 VERSION_CONFLICT`),
 * transactional Outbox events (`emitDomainEvent`), OpenAPI `router.typedRoute` wiring, and
 * optional read/write MCP tool generation.
 */
export function defineDomainEntity<
  TCreateInput extends Record<string, unknown>,
  TUpdateInput extends Record<string, unknown>,
  TRow extends Record<string, unknown>,
>(
  spec: DomainEntitySpec<TCreateInput, TUpdateInput, TRow>,
): DomainEntityDefinition<TCreateInput, TUpdateInput, TRow> {
  if (!spec || typeof spec !== 'object') {
    throw new DomainEntityError(400, 'INVALID_REQUEST', 'defineDomainEntity requires a spec object');
  }
  if (typeof spec.domainId !== 'string' || !DOMAIN_ENTITY_KEY_RE.test(spec.domainId)) {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      `Invalid domainId "${String(spec.domainId)}": must match ${DOMAIN_ENTITY_KEY_RE.source}`,
    );
  }
  if (typeof spec.entityKey !== 'string' || !DOMAIN_ENTITY_KEY_RE.test(spec.entityKey)) {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      `Invalid entityKey "${String(spec.entityKey)}": must match ${DOMAIN_ENTITY_KEY_RE.source}`,
    );
  }
  if (typeof spec.dataSourceKey !== 'string' || spec.dataSourceKey.trim().length === 0) {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      'dataSourceKey must be a non-empty string',
    );
  }

  const dataSourceKey = spec.dataSourceKey.trim();
  const { schema: schemaName, table: rawTableName, qualifiedSql } = assertSafeDomainEntityTableName(
    spec.tableName,
  );
  const idColumn = assertSafeIdentifier(spec.idColumn ?? 'id', 'idColumn');
  const softDelete = spec.softDelete !== false;
  const optimisticLocking = spec.optimisticLocking !== false;

  const outboxEventPrefix =
    spec.outboxEventPrefix !== undefined ? spec.outboxEventPrefix.trim() : undefined;
  if (outboxEventPrefix !== undefined && !DOMAIN_ENTITY_EVENT_PREFIX_RE.test(outboxEventPrefix)) {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      `Invalid outboxEventPrefix "${outboxEventPrefix}": must match ${DOMAIN_ENTITY_EVENT_PREFIX_RE.source}`,
    );
  }

  const auditCols: ResolvedAuditCols = {
    createdAt:
      spec.auditColumns?.createdAt === false
        ? null
        : assertSafeIdentifier(spec.auditColumns?.createdAt ?? 'created_at', 'auditColumns.createdAt'),
    updatedAt:
      spec.auditColumns?.updatedAt === false
        ? null
        : assertSafeIdentifier(spec.auditColumns?.updatedAt ?? 'updated_at', 'auditColumns.updatedAt'),
    createdBy:
      spec.auditColumns?.createdBy === false
        ? null
        : assertSafeIdentifier(spec.auditColumns?.createdBy ?? 'created_by', 'auditColumns.createdBy'),
    updatedBy:
      spec.auditColumns?.updatedBy === false
        ? null
        : assertSafeIdentifier(spec.auditColumns?.updatedBy ?? 'updated_by', 'auditColumns.updatedBy'),
    deletedAt: softDelete
      ? assertSafeIdentifier(spec.auditColumns?.deletedAt ?? 'deleted_at', 'auditColumns.deletedAt')
      : null,
    version: optimisticLocking
      ? assertSafeIdentifier(spec.auditColumns?.version ?? 'version', 'auditColumns.version')
      : null,
  };

  if (!Array.isArray(spec.columns) || spec.columns.length === 0) {
    throw new DomainEntityError(
      400,
      'INVALID_REQUEST',
      'defineDomainEntity requires at least one column descriptor',
    );
  }

  const hasExplicitUpdatableOptIn = spec.columns.some((c) => c.updatable === true);
  const systemColNames = new Set<string>(
    [
      idColumn,
      auditCols.createdAt,
      auditCols.updatedAt,
      auditCols.createdBy,
      auditCols.updatedBy,
      auditCols.deletedAt,
      auditCols.version,
    ].filter((v): v is string => v !== null),
  );

  const resolvedColumns: ResolvedColumn[] = [];
  const columnBySqlName = new Map<string, ResolvedColumn>();
  const columnByPropName = new Map<string, ResolvedColumn>();

  for (const rawCol of spec.columns) {
    const colName = assertSafeIdentifier(rawCol.name, 'column.name');
    const propName = assertSafePropKey(rawCol.prop ?? colName, 'column.prop');
    if (columnBySqlName.has(colName)) {
      throw new DomainEntityError(400, 'INVALID_REQUEST', `Duplicate column name "${colName}"`);
    }
    if (columnByPropName.has(propName)) {
      throw new DomainEntityError(400, 'INVALID_REQUEST', `Duplicate column prop "${propName}"`);
    }
    const isUpdatable =
      rawCol.updatable === false || systemColNames.has(colName)
        ? false
        : hasExplicitUpdatableOptIn
          ? rawCol.updatable === true
          : true;

    const resolved: ResolvedColumn = {
      name: colName,
      prop: propName,
      type: rawCol.type,
      filterable: rawCol.filterable === true,
      searchable: rawCol.searchable === true,
      sortable: rawCol.sortable === true,
      updatable: isUpdatable,
      ...(rawCol.rlsField?.trim() ? { rlsField: rawCol.rlsField.trim() } : {}),
      ...(rawCol.rlsFieldType ? { rlsFieldType: rawCol.rlsFieldType } : {}),
    };
    resolvedColumns.push(resolved);
    columnBySqlName.set(colName, resolved);
    columnByPropName.set(propName, resolved);
  }

  // Build V3 RLS column map and field types once from declared columns
  const schemaColsMutable: Record<string, string[]> = {};
  const baseFieldTypes = new Map<string, DataSourceFieldType>();
  for (const col of resolvedColumns) {
    const fieldType = col.rlsFieldType ?? mapColumnTypeToRlsFieldType(col.type);
    if (!Object.prototype.hasOwnProperty.call(schemaColsMutable, col.name)) {
      schemaColsMutable[col.name] = [col.name];
    }
    if (!baseFieldTypes.has(col.name)) {
      baseFieldTypes.set(col.name, fieldType);
    }
    if (col.rlsField) {
      const existing = schemaColsMutable[col.rlsField] ?? [];
      if (!existing.includes(col.name)) {
        existing.push(col.name);
      }
      schemaColsMutable[col.rlsField] = existing;
      if (col.rlsFieldType || !baseFieldTypes.has(col.rlsField)) {
        baseFieldTypes.set(col.rlsField, fieldType);
      }
    }
  }
  const schemaCols: V3RlsSchemaColumnMap = schemaColsMutable;

  const filterableColumns = new Map<string, ResolvedColumn>();
  for (const col of resolvedColumns) {
    if (col.filterable) {
      filterableColumns.set(col.name, col);
      filterableColumns.set(col.prop, col);
    }
  }
  const searchableColumns = resolvedColumns.filter((c) => c.searchable);

  const sortableSqlByKey = new Map<string, string>();
  sortableSqlByKey.set(idColumn, idColumn);
  if (auditCols.createdAt) sortableSqlByKey.set(auditCols.createdAt, auditCols.createdAt);
  if (auditCols.updatedAt) sortableSqlByKey.set(auditCols.updatedAt, auditCols.updatedAt);
  for (const col of resolvedColumns) {
    if (col.sortable) {
      sortableSqlByKey.set(col.name, col.name);
      sortableSqlByKey.set(col.prop, col.name);
    }
  }

  const defaultSortField = (() => {
    if (spec.defaultSort?.field) {
      const mapped = sortableSqlByKey.get(spec.defaultSort.field);
      if (!mapped) {
        throw new DomainEntityError(
          400,
          'INVALID_REQUEST',
          `defaultSort.field "${spec.defaultSort.field}" must reference a sortable column`,
        );
      }
      return mapped;
    }
    if (auditCols.updatedAt) return auditCols.updatedAt;
    if (auditCols.createdAt) return auditCols.createdAt;
    return idColumn;
  })();
  const defaultSortDir: DomainEntitySortDir = spec.defaultSort?.direction ?? 'desc';

  const maxLimit = Math.max(1, Math.min(1000, Math.floor(spec.maxLimit ?? 200)));
  const defaultLimit = Math.max(1, Math.min(maxLimit, Math.floor(spec.defaultLimit ?? 50)));
  const generateId =
    spec.generateId ?? (() => `${spec.entityKey}_${randomUUID().replace(/-/g, '')}`);

  // Zero-Docker memory fallback store (keyed by idColumn value)
  const memoryRows = new Map<string, Record<string, unknown>>();
  const seedMemoryRows = (): void => {
    memoryRows.clear();
    for (const rawSeed of spec.initialMemoryRows ?? []) {
      const cloned = cloneRecord(rawSeed);
      const idVal = cloned[idColumn];
      if (typeof idVal === 'string' && idVal.trim().length > 0) {
        memoryRows.set(idVal, cloned);
      }
    }
  };
  seedMemoryRows();

  const requireAction = (ctx: DomainEntityContext, action: DataSourceAction): void => {
    const check = checkEffectiveDataSourceAction({
      effectivePermissions: ctx.effectivePermissions,
      dataSourceKey,
      action,
      isAdmin: ctx.isAdmin === true,
      isGuest: ctx.user.isGuest === true,
    });
    if (!check.allowed) {
      throw new DomainEntityError(
        403,
        'FORBIDDEN',
        `Action "${action}" on data source "${dataSourceKey}" is denied (${check.reason ?? 'policy_denied'})`,
      );
    }
  };

  const resolveEffectiveFieldTypes = (
    catalog: DomainPermissionsCatalog | undefined,
  ): ReadonlyMap<string, DataSourceFieldType> => {
    if (!catalog) {
      return baseFieldTypes;
    }
    const merged = new Map(baseFieldTypes);
    const ds = catalog.dataSources?.find((entry) => entry.key === dataSourceKey);
    for (const field of ds?.fields ?? []) {
      merged.set(field.key, field.type);
      const mappedCols = schemaCols[field.key];
      for (const sqlCol of mappedCols ?? []) {
        const colDesc = columnBySqlName.get(sqlCol);
        if (!colDesc?.rlsFieldType) {
          merged.set(sqlCol, field.type);
        }
      }
    }
    return merged;
  };

  const compileRlsForContext = (ctx: DomainEntityContext): CompiledRlsCheck => {
    if (isEffectiveAdminContext(ctx)) {
      return {
        allowed: true,
        sql: '1 = 1',
        params: [],
        isAdminBypass: true,
      };
    }

    const dsMap = ctx.effectivePermissions?.dataSources;
    const rule =
      dsMap && Object.prototype.hasOwnProperty.call(dsMap, dataSourceKey)
        ? dsMap[dataSourceKey]
        : undefined;
    if (!rule || !rule.allowed || rule.enabled === false || rule.mode === 'denied') {
      return {
        allowed: false,
        sql: '1 = 0',
        params: [],
        isAdminBypass: false,
      };
    }

    const catalog = ctx.permissionsCatalog ?? spec.permissionsCatalog;
    const fieldTypes = resolveEffectiveFieldTypes(catalog);
    const compiled = compileV3RlsSql({
      rule,
      ...(catalog ? { catalog } : {}),
      dataSourceKey,
      schemaCols,
      fieldTypes,
      ...(ctx.dynamicOrgNodes ? { dynamicOrgNodes: ctx.dynamicOrgNodes } : {}),
      dialect: 'postgres',
      quoteIdentifiers: true,
    });

    if (!compiled.allowed || compiled.sql.trim() === '1 = 0') {
      return {
        allowed: false,
        sql: '1 = 0',
        params: [],
        isAdminBypass: false,
        rule,
      };
    }

    return {
      allowed: true,
      sql: compiled.sql,
      params: compiled.params,
      isAdminBypass: false,
      rule,
    };
  };

  const buildRlsRowView = (sqlRow: Readonly<Record<string, unknown>>): Record<string, unknown> => {
    const view: Record<string, unknown> = { ...sqlRow };
    for (const col of resolvedColumns) {
      const val =
        Object.prototype.hasOwnProperty.call(sqlRow, col.name)
          ? sqlRow[col.name]
          : sqlRow[col.prop];
      if (val !== undefined) {
        view[col.name] = val;
        if (col.prop !== col.name) {
          view[col.prop] = val;
        }
        if (col.rlsField && !Object.prototype.hasOwnProperty.call(view, col.rlsField)) {
          view[col.rlsField] = val;
        }
      }
    }
    return view;
  };

  const evaluateRowRls = (
    ctx: DomainEntityContext,
    rls: CompiledRlsCheck,
    sqlRow: Readonly<Record<string, unknown>>,
  ): boolean => {
    if (rls.isAdminBypass) {
      return true;
    }
    if (!rls.allowed || !rls.rule) {
      return false;
    }
    const catalog = ctx.permissionsCatalog ?? spec.permissionsCatalog;
    const fieldTypes = resolveEffectiveFieldTypes(catalog);
    return evaluateV3RlsRow({
      row: buildRlsRowView(sqlRow),
      rule: rls.rule,
      ...(catalog ? { catalog } : {}),
      dataSourceKey,
      schemaCols,
      fieldTypes,
      ...(ctx.dynamicOrgNodes ? { dynamicOrgNodes: ctx.dynamicOrgNodes } : {}),
    });
  };

  const sqlRowToEntity = (sqlRow: Readonly<Record<string, unknown>>): TRow => {
    const mapped: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(sqlRow)) {
      const col = columnBySqlName.get(key);
      if (col) {
        mapped[col.prop] = normalizePgCell(val, col.type);
      } else {
        mapped[key] = normalizePgCell(val);
      }
    }
    if (auditCols.version && typeof mapped[auditCols.version] === 'string') {
      const parsedVer = Number(mapped[auditCols.version]);
      if (Number.isFinite(parsedVer)) {
        mapped[auditCols.version] = parsedVer;
      }
    }
    const parsed = spec.rowSchema.safeParse(mapped);
    if (!parsed.success) {
      throw new DomainEntityError(
        500,
        'INVALID_REQUEST',
        `Entity "${spec.entityKey}" row failed rowSchema validation: ${formatZodErrorMessage(parsed.error)}`,
      );
    }
    return parsed.data;
  };

  const emitLifecycleEvent = async (
    target: DomainSqlExecutor | EventOutboxStore | null | undefined,
    ctx: DomainEntityContext,
    action: 'created' | 'updated' | 'deleted' | 'restored',
    aggregateId: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> => {
    if (!outboxEventPrefix || !target) {
      return;
    }
    await emitDomainEvent(target, {
      eventType: `${outboxEventPrefix}.${action}`,
      domainId: ctx.domainId ?? spec.domainId,
      source: `domain:${ctx.domainId ?? spec.domainId}`,
      aggregateType: spec.entityKey,
      aggregateId,
      actorUserId: ctx.user.userId,
      occurredAt: new Date((ctx.nowMs ?? Date.now)()).toISOString(),
      payload: {
        entityKey: spec.entityKey,
        tableName: spec.tableName,
        id: aggregateId,
        ...payload,
      },
    });
  };

  const repository: DomainEntityRepository<TCreateInput, TUpdateInput, TRow> = {
    async list(
      ctx: DomainEntityContext,
      query: DomainEntityListQuery = {},
    ): Promise<DomainEntityListResult<TRow>> {
      requireAction(ctx, 'read');

      const rawLimit = query.limit ?? defaultLimit;
      const rawOffset = query.offset ?? 0;
      if (!Number.isInteger(rawLimit) || rawLimit < 1) {
        throw new DomainEntityError(400, 'INVALID_REQUEST', 'limit must be a positive integer');
      }
      if (!Number.isInteger(rawOffset) || rawOffset < 0) {
        throw new DomainEntityError(
          400,
          'INVALID_REQUEST',
          'offset must be a non-negative integer',
        );
      }
      const limit = Math.min(rawLimit, maxLimit);
      const offset = rawOffset;

      const sortBySql = (() => {
        if (query.sortBy === undefined || query.sortBy.trim() === '') {
          return defaultSortField;
        }
        const trimmed = query.sortBy.trim();
        const mapped = sortableSqlByKey.get(trimmed);
        if (!mapped) {
          throw new DomainEntityError(
            400,
            'INVALID_REQUEST',
            `Column "${trimmed}" is not sortable on entity "${spec.entityKey}"`,
          );
        }
        return mapped;
      })();

      const sortDir: DomainEntitySortDir = (() => {
        if (query.sortDir === undefined) {
          return defaultSortDir;
        }
        const normalized = String(query.sortDir).trim().toLowerCase();
        if (normalized !== 'asc' && normalized !== 'desc') {
          throw new DomainEntityError(
            400,
            'INVALID_REQUEST',
            `Invalid sortDir "${String(query.sortDir)}": expected "asc" or "desc"`,
          );
        }
        return normalized;
      })();

      const normalizedFilters: Array<{
        readonly col: ResolvedColumn | { readonly name: string; readonly type: DomainEntityColumnType };
        readonly values: readonly unknown[];
        readonly isArray: boolean;
      }> = [];

      if (query.filters) {
        for (const [rawKey, rawVal] of Object.entries(query.filters)) {
          if (rawVal === undefined) continue;
          if (FORBIDDEN_IDENTIFIERS.has(rawKey)) {
            throw new DomainEntityError(400, 'INVALID_REQUEST', `Invalid filter key "${rawKey}"`);
          }
          const col =
            rawKey === idColumn
              ? { name: idColumn, type: 'text' as const }
              : filterableColumns.get(rawKey);
          if (!col) {
            throw new DomainEntityError(
              400,
              'INVALID_REQUEST',
              `Column "${rawKey}" is not filterable on entity "${spec.entityKey}"`,
            );
          }
          if (Array.isArray(rawVal)) {
            if (rawVal.length === 0) {
              continue;
            }
            const coerced = rawVal.map((item) => coerceScalarValue(item, col.type, rawKey));
            normalizedFilters.push({ col, values: coerced, isArray: true });
          } else {
            const coerced = coerceScalarValue(rawVal, col.type, rawKey);
            normalizedFilters.push({ col, values: [coerced], isArray: false });
          }
        }
      }

      const trimmedSearch = typeof query.search === 'string' ? query.search.trim() : '';
      if (trimmedSearch.length > 0 && searchableColumns.length === 0) {
        throw new DomainEntityError(
          400,
          'INVALID_REQUEST',
          `Entity "${spec.entityKey}" has no searchable columns`,
        );
      }

      const rls = compileRlsForContext(ctx);
      const storageMode: DomainEntityStorageMode = ctx.domainDb ? 'postgres' : 'memory';
      if (!rls.allowed) {
        return { items: [], total: 0, limit, offset, storageMode };
      }

      const includeDeleted = query.includeDeleted === true;

      if (ctx.domainDb) {
        const whereClauses: string[] = [];
        const params: unknown[] = [];

        if (auditCols.deletedAt && !includeDeleted) {
          whereClauses.push(`${quoteIdent(auditCols.deletedAt)} IS NULL`);
        }

        if (rls.sql.trim() !== '1 = 1') {
          whereClauses.push(`(${reindexV3RlsSqlPlaceholders(rls.sql, params.length)})`);
          params.push(...rls.params);
        }

        for (const filter of normalizedFilters) {
          const colSql = quoteIdent(filter.col.name);
          if (filter.isArray) {
            const placeholders: string[] = [];
            for (const val of filter.values) {
              params.push(val);
              placeholders.push(`$${params.length}`);
            }
            whereClauses.push(`${colSql} IN (${placeholders.join(', ')})`);
          } else {
            const val = filter.values[0];
            if (val === null) {
              whereClauses.push(`${colSql} IS NULL`);
            } else {
              params.push(val);
              whereClauses.push(`${colSql} = $${params.length}`);
            }
          }
        }

        if (trimmedSearch.length > 0) {
          params.push(`%${escapeV3RlsSqlLike(trimmedSearch)}%`);
          const searchParam = `$${params.length}`;
          const searchExprs = searchableColumns.map(
            (col) => `CAST(${quoteIdent(col.name)} AS TEXT) ILIKE ${searchParam} ESCAPE '\\'`,
          );
          whereClauses.push(`(${searchExprs.join(' OR ')})`);
        }

        const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
        const countRes = await ctx.domainDb.query<{ readonly total: number | string }>(
          `SELECT COUNT(*)::int AS total FROM ${qualifiedSql} ${whereSql}`,
          params,
        );
        const total = Number(countRes.rows[0]?.total ?? 0);

        const pageParams = [...params, limit, offset];
        const limitPlaceholder = `$${params.length + 1}`;
        const offsetPlaceholder = `$${params.length + 2}`;
        const orderDirectionSql = sortDir === 'asc' ? 'ASC' : 'DESC';

        const rowsRes = await ctx.domainDb.query<Record<string, unknown>>(
          `SELECT * FROM ${qualifiedSql} ${whereSql} ORDER BY ${quoteIdent(sortBySql)} ${orderDirectionSql} LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
          pageParams,
        );

        return {
          items: rowsRes.rows.map(sqlRowToEntity),
          total,
          limit,
          offset,
          storageMode: 'postgres',
        };
      }

      // Zero-Docker in-memory fallback with identical RLS + filter + search + sort + pagination semantics
      const matched: Record<string, unknown>[] = [];
      const searchLower = trimmedSearch.toLowerCase();

      for (const row of memoryRows.values()) {
        if (auditCols.deletedAt && !includeDeleted && row[auditCols.deletedAt] !== null && row[auditCols.deletedAt] !== undefined) {
          continue;
        }
        if (!evaluateRowRls(ctx, rls, row)) {
          continue;
        }

        let filterOk = true;
        for (const filter of normalizedFilters) {
          const rowVal = row[filter.col.name];
          if (filter.isArray) {
            if (!filter.values.some((v) => v === rowVal)) {
              filterOk = false;
              break;
            }
          } else {
            const target = filter.values[0];
            if (target === null) {
              if (rowVal !== null && rowVal !== undefined) {
                filterOk = false;
                break;
              }
            } else if (rowVal !== target) {
              filterOk = false;
              break;
            }
          }
        }
        if (!filterOk) continue;

        if (searchLower.length > 0) {
          const hit = searchableColumns.some((col) => {
            const val = row[col.name];
            return val !== null && val !== undefined && String(val).toLowerCase().includes(searchLower);
          });
          if (!hit) continue;
        }

        matched.push(row);
      }

      matched.sort((a, b) => compareMemoryValues(a[sortBySql], b[sortBySql], sortDir));
      const total = matched.length;
      const sliced = matched.slice(offset, offset + limit);

      return {
        items: sliced.map(sqlRowToEntity),
        total,
        limit,
        offset,
        storageMode: 'memory',
      };
    },

    async getById(
      ctx: DomainEntityContext,
      id: string,
      options?: { readonly includeDeleted?: boolean },
    ): Promise<TRow | null> {
      requireAction(ctx, 'read');
      const normalizedId = validateId(id);
      const rls = compileRlsForContext(ctx);
      if (!rls.allowed) {
        return null;
      }

      const includeDeleted = options?.includeDeleted === true;

      if (ctx.domainDb) {
        const params: unknown[] = [normalizedId];
        const whereClauses: string[] = [`${quoteIdent(idColumn)} = $1`];
        if (auditCols.deletedAt && !includeDeleted) {
          whereClauses.push(`${quoteIdent(auditCols.deletedAt)} IS NULL`);
        }
        if (rls.sql.trim() !== '1 = 1') {
          whereClauses.push(`(${reindexV3RlsSqlPlaceholders(rls.sql, params.length)})`);
          params.push(...rls.params);
        }
        const res = await ctx.domainDb.query<Record<string, unknown>>(
          `SELECT * FROM ${qualifiedSql} WHERE ${whereClauses.join(' AND ')} LIMIT 1`,
          params,
        );
        const row = res.rows[0];
        return row ? sqlRowToEntity(row) : null;
      }

      const existing = memoryRows.get(normalizedId);
      if (!existing) {
        return null;
      }
      if (
        auditCols.deletedAt &&
        !includeDeleted &&
        existing[auditCols.deletedAt] !== null &&
        existing[auditCols.deletedAt] !== undefined
      ) {
        return null;
      }
      if (!evaluateRowRls(ctx, rls, existing)) {
        return null;
      }
      return sqlRowToEntity(existing);
    },

    async create(ctx: DomainEntityContext, input: TCreateInput | unknown): Promise<TRow> {
      requireAction(ctx, 'create');
      const parsedInput = spec.createSchema.safeParse(input);
      if (!parsedInput.success) {
        throw new DomainEntityError(400, 'INVALID_REQUEST', formatZodErrorMessage(parsedInput.error));
      }

      const rls = compileRlsForContext(ctx);
      if (!rls.allowed) {
        throw new DomainEntityError(
          403,
          'FORBIDDEN',
          `Create on data source "${dataSourceKey}" is denied by row-level policy`,
        );
      }

      const nowIso = resolveContextNowIso(ctx);
      const dataObj = parsedInput.data as Record<string, unknown>;
      const providedId = dataObj[idColumn];
      const recordId =
        typeof providedId === 'string' && providedId.trim().length > 0
          ? validateId(providedId)
          : generateId();

      const insertSqlValues: Record<string, unknown> = {};
      const insertColTypes = new Map<string, DomainEntityColumnType>();
      insertSqlValues[idColumn] = recordId;

      for (const col of resolvedColumns) {
        const val = Object.prototype.hasOwnProperty.call(dataObj, col.prop)
          ? dataObj[col.prop]
          : Object.prototype.hasOwnProperty.call(dataObj, col.name)
            ? dataObj[col.name]
            : undefined;
        if (val !== undefined) {
          insertSqlValues[col.name] = val;
          insertColTypes.set(col.name, col.type);
        }
      }

      if (auditCols.version && !Object.prototype.hasOwnProperty.call(insertSqlValues, auditCols.version)) {
        insertSqlValues[auditCols.version] = 1;
      }
      if (auditCols.deletedAt && !Object.prototype.hasOwnProperty.call(insertSqlValues, auditCols.deletedAt)) {
        insertSqlValues[auditCols.deletedAt] = null;
      }
      if (auditCols.createdAt && !Object.prototype.hasOwnProperty.call(insertSqlValues, auditCols.createdAt)) {
        insertSqlValues[auditCols.createdAt] = nowIso;
      }
      if (auditCols.updatedAt && !Object.prototype.hasOwnProperty.call(insertSqlValues, auditCols.updatedAt)) {
        insertSqlValues[auditCols.updatedAt] = nowIso;
      }
      if (auditCols.createdBy && !Object.prototype.hasOwnProperty.call(insertSqlValues, auditCols.createdBy)) {
        insertSqlValues[auditCols.createdBy] = ctx.user.userId;
      }
      if (auditCols.updatedBy && !Object.prototype.hasOwnProperty.call(insertSqlValues, auditCols.updatedBy)) {
        insertSqlValues[auditCols.updatedBy] = ctx.user.userId;
      }

      // Enforce V3 RLS on the newly created record BEFORE inserting (prevents cross-scope writes)
      if (!evaluateRowRls(ctx, rls, insertSqlValues)) {
        throw new DomainEntityError(
          403,
          'FORBIDDEN',
          `Cannot create "${spec.entityKey}" record outside authorized row-level scope`,
        );
      }

      if (ctx.domainDb) {
        return runInTransaction(ctx.domainDb, async (tx) => {
          const colNames = Object.keys(insertSqlValues);
          const colSqlList = colNames.map(quoteIdent).join(', ');
          const params: unknown[] = [];
          const placeholders: string[] = [];

          for (const colName of colNames) {
            const colType = insertColTypes.get(colName);
            params.push(
              colType ? serializeValueForPg(insertSqlValues[colName], colType) : insertSqlValues[colName],
            );
            placeholders.push(colType === 'json' ? `$${params.length}::jsonb` : `$${params.length}`);
          }

          const res = await tx.query<Record<string, unknown>>(
            `INSERT INTO ${qualifiedSql} (${colSqlList}) VALUES (${placeholders.join(', ')}) RETURNING *`,
            params,
          );
          const insertedRow = res.rows[0];
          if (!insertedRow) {
            throw new DomainEntityError(
              500,
              'INVALID_REQUEST',
              `Insert into ${spec.tableName} did not return a row`,
            );
          }
          const entity = sqlRowToEntity(insertedRow);
          await emitLifecycleEvent(tx, ctx, 'created', recordId, { after: entity });
          return entity;
        });
      }

      if (memoryRows.has(recordId)) {
        throw new DomainEntityError(
          409,
          'VERSION_CONFLICT',
          `Record "${recordId}" already exists in "${spec.entityKey}"`,
        );
      }
      const entity = sqlRowToEntity(insertSqlValues);
      memoryRows.set(recordId, cloneRecord(insertSqlValues));
      await emitLifecycleEvent(ctx.outboxStore ?? spec.memoryOutboxStore, ctx, 'created', recordId, {
        after: entity,
      });
      return entity;
    },

    async update(
      ctx: DomainEntityContext,
      id: string,
      patch: TUpdateInput | unknown,
      expectedVersion?: number,
    ): Promise<TRow> {
      requireAction(ctx, 'update');
      const normalizedId = validateId(id);
      const validExpectedVersion = validateExpectedVersion(expectedVersion);

      const parsedPatch = spec.updateSchema.safeParse(patch);
      if (!parsedPatch.success) {
        throw new DomainEntityError(400, 'INVALID_REQUEST', formatZodErrorMessage(parsedPatch.error));
      }

      const patchObj = parsedPatch.data as Record<string, unknown>;
      const updates: Array<{ readonly col: ResolvedColumn; readonly value: unknown }> = [];

      for (const [rawKey, val] of Object.entries(patchObj)) {
        if (val === undefined) continue;
        if (FORBIDDEN_IDENTIFIERS.has(rawKey)) {
          throw new DomainEntityError(400, 'INVALID_REQUEST', `Invalid update key "${rawKey}"`);
        }
        const col = columnByPropName.get(rawKey) ?? columnBySqlName.get(rawKey);
        if (!col || !col.updatable) {
          throw new DomainEntityError(
            400,
            'INVALID_REQUEST',
            `Column "${rawKey}" is not updatable on entity "${spec.entityKey}"`,
          );
        }
        updates.push({ col, value: val });
      }

      if (updates.length === 0) {
        throw new DomainEntityError(
          400,
          'INVALID_REQUEST',
          'Update payload must include at least one updatable field',
        );
      }

      const rls = compileRlsForContext(ctx);
      if (!rls.allowed) {
        throw new DomainEntityError(404, 'RECORD_NOT_FOUND', `Record "${normalizedId}" not found`);
      }

      const nowIso = resolveContextNowIso(ctx);

      if (ctx.domainDb) {
        return runInTransaction(ctx.domainDb, async (tx) => {
          const setClauses: string[] = [];
          const params: unknown[] = [];

          for (const upd of updates) {
            params.push(serializeValueForPg(upd.value, upd.col.type));
            const placeholder = upd.col.type === 'json' ? `$${params.length}::jsonb` : `$${params.length}`;
            setClauses.push(`${quoteIdent(upd.col.name)} = ${placeholder}`);
          }
          if (auditCols.updatedAt) {
            params.push(nowIso);
            setClauses.push(`${quoteIdent(auditCols.updatedAt)} = $${params.length}`);
          }
          if (auditCols.updatedBy) {
            params.push(ctx.user.userId);
            setClauses.push(`${quoteIdent(auditCols.updatedBy)} = $${params.length}`);
          }
          if (auditCols.version) {
            setClauses.push(`${quoteIdent(auditCols.version)} = ${quoteIdent(auditCols.version)} + 1`);
          }

          params.push(normalizedId);
          const idPlaceholder = `$${params.length}`;
          const whereClauses: string[] = [`${quoteIdent(idColumn)} = ${idPlaceholder}`];

          if (auditCols.deletedAt) {
            whereClauses.push(`${quoteIdent(auditCols.deletedAt)} IS NULL`);
          }
          if (auditCols.version && validExpectedVersion !== undefined) {
            params.push(validExpectedVersion);
            whereClauses.push(`${quoteIdent(auditCols.version)} = $${params.length}`);
          }
          if (rls.sql.trim() !== '1 = 1') {
            whereClauses.push(`(${reindexV3RlsSqlPlaceholders(rls.sql, params.length)})`);
            params.push(...rls.params);
          }

          const res = await tx.query<Record<string, unknown>>(
            `UPDATE ${qualifiedSql} SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')} RETURNING *`,
            params,
          );

          const updatedRow = res.rows[0];
          if (!updatedRow) {
            if (auditCols.version && validExpectedVersion !== undefined) {
              const checkParams: unknown[] = [normalizedId];
              const checkWhere: string[] = [`${quoteIdent(idColumn)} = $1`];
              if (auditCols.deletedAt) {
                checkWhere.push(`${quoteIdent(auditCols.deletedAt)} IS NULL`);
              }
              if (rls.sql.trim() !== '1 = 1') {
                checkWhere.push(`(${reindexV3RlsSqlPlaceholders(rls.sql, checkParams.length)})`);
                checkParams.push(...rls.params);
              }
              const existsRes = await tx.query<Record<string, unknown>>(
                `SELECT ${quoteIdent(idColumn)}, ${quoteIdent(auditCols.version)} FROM ${qualifiedSql} WHERE ${checkWhere.join(' AND ')} LIMIT 1`,
                checkParams,
              );
              if (existsRes.rows.length > 0) {
                const actualVer = existsRes.rows[0]?.[auditCols.version];
                throw new DomainEntityError(
                  409,
                  'VERSION_CONFLICT',
                  `Version conflict on "${spec.entityKey}" record "${normalizedId}": expected ${validExpectedVersion}, actual ${String(actualVer)}`,
                );
              }
            }
            throw new DomainEntityError(
              404,
              'RECORD_NOT_FOUND',
              `Record "${normalizedId}" not found`,
            );
          }

          // Post-update RLS verification: rolls back transaction if caller attempted to move row out of RLS scope
          if (!evaluateRowRls(ctx, rls, updatedRow)) {
            throw new DomainEntityError(
              403,
              'FORBIDDEN',
              `Update on "${spec.entityKey}" record "${normalizedId}" violates row-level policy`,
            );
          }

          const entity = sqlRowToEntity(updatedRow);
          await emitLifecycleEvent(tx, ctx, 'updated', normalizedId, { after: entity });
          return entity;
        });
      }

      const existing = memoryRows.get(normalizedId);
      if (
        !existing ||
        (auditCols.deletedAt &&
          existing[auditCols.deletedAt] !== null &&
          existing[auditCols.deletedAt] !== undefined) ||
        !evaluateRowRls(ctx, rls, existing)
      ) {
        throw new DomainEntityError(404, 'RECORD_NOT_FOUND', `Record "${normalizedId}" not found`);
      }

      if (auditCols.version && validExpectedVersion !== undefined) {
        const currentVersion = Number(existing[auditCols.version] ?? 1);
        if (currentVersion !== validExpectedVersion) {
          throw new DomainEntityError(
            409,
            'VERSION_CONFLICT',
            `Version conflict on "${spec.entityKey}" record "${normalizedId}": expected ${validExpectedVersion}, actual ${currentVersion}`,
          );
        }
      }

      const nextRow: Record<string, unknown> = cloneRecord(existing);
      for (const upd of updates) {
        nextRow[upd.col.name] = upd.value;
      }
      if (auditCols.updatedAt) nextRow[auditCols.updatedAt] = nowIso;
      if (auditCols.updatedBy) nextRow[auditCols.updatedBy] = ctx.user.userId;
      if (auditCols.version) nextRow[auditCols.version] = Number(existing[auditCols.version] ?? 1) + 1;

      if (!evaluateRowRls(ctx, rls, nextRow)) {
        throw new DomainEntityError(
          403,
          'FORBIDDEN',
          `Update on "${spec.entityKey}" record "${normalizedId}" violates row-level policy`,
        );
      }

      const entity = sqlRowToEntity(nextRow);
      memoryRows.set(normalizedId, nextRow);
      await emitLifecycleEvent(ctx.outboxStore ?? spec.memoryOutboxStore, ctx, 'updated', normalizedId, {
        after: entity,
      });
      return entity;
    },

    async softDelete(
      ctx: DomainEntityContext,
      id: string,
      expectedVersion?: number,
    ): Promise<DomainEntityDeleteResult> {
      requireAction(ctx, 'delete');
      const normalizedId = validateId(id);
      const validExpectedVersion = validateExpectedVersion(expectedVersion);

      const rls = compileRlsForContext(ctx);
      if (!rls.allowed) {
        throw new DomainEntityError(404, 'RECORD_NOT_FOUND', `Record "${normalizedId}" not found`);
      }

      const nowIso = resolveContextNowIso(ctx);

      if (ctx.domainDb) {
        return runInTransaction(ctx.domainDb, async (tx) => {
          const params: unknown[] = [];
          const whereClauses: string[] = [];
          let sql: string;

          if (auditCols.deletedAt) {
            const setClauses: string[] = [];
            params.push(nowIso);
            const tsPlaceholder = `$${params.length}`;
            setClauses.push(`${quoteIdent(auditCols.deletedAt)} = ${tsPlaceholder}`);
            if (auditCols.updatedAt) {
              setClauses.push(`${quoteIdent(auditCols.updatedAt)} = ${tsPlaceholder}`);
            }
            if (auditCols.updatedBy) {
              params.push(ctx.user.userId);
              setClauses.push(`${quoteIdent(auditCols.updatedBy)} = $${params.length}`);
            }
            if (auditCols.version) {
              setClauses.push(`${quoteIdent(auditCols.version)} = ${quoteIdent(auditCols.version)} + 1`);
            }

            params.push(normalizedId);
            whereClauses.push(`${quoteIdent(idColumn)} = $${params.length}`);
            whereClauses.push(`${quoteIdent(auditCols.deletedAt)} IS NULL`);
            if (auditCols.version && validExpectedVersion !== undefined) {
              params.push(validExpectedVersion);
              whereClauses.push(`${quoteIdent(auditCols.version)} = $${params.length}`);
            }
            if (rls.sql.trim() !== '1 = 1') {
              whereClauses.push(`(${reindexV3RlsSqlPlaceholders(rls.sql, params.length)})`);
              params.push(...rls.params);
            }

            sql = `UPDATE ${qualifiedSql} SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')} RETURNING *`;
          } else {
            params.push(normalizedId);
            whereClauses.push(`${quoteIdent(idColumn)} = $${params.length}`);
            if (auditCols.version && validExpectedVersion !== undefined) {
              params.push(validExpectedVersion);
              whereClauses.push(`${quoteIdent(auditCols.version)} = $${params.length}`);
            }
            if (rls.sql.trim() !== '1 = 1') {
              whereClauses.push(`(${reindexV3RlsSqlPlaceholders(rls.sql, params.length)})`);
              params.push(...rls.params);
            }
            sql = `DELETE FROM ${qualifiedSql} WHERE ${whereClauses.join(' AND ')} RETURNING *`;
          }

          const res = await tx.query<Record<string, unknown>>(sql, params);
          const affectedRow = res.rows[0];
          if (!affectedRow) {
            if (auditCols.version && validExpectedVersion !== undefined) {
              const checkParams: unknown[] = [normalizedId];
              const checkWhere: string[] = [`${quoteIdent(idColumn)} = $1`];
              if (auditCols.deletedAt) {
                checkWhere.push(`${quoteIdent(auditCols.deletedAt)} IS NULL`);
              }
              if (rls.sql.trim() !== '1 = 1') {
                checkWhere.push(`(${reindexV3RlsSqlPlaceholders(rls.sql, checkParams.length)})`);
                checkParams.push(...rls.params);
              }
              const existsRes = await tx.query<Record<string, unknown>>(
                `SELECT ${quoteIdent(idColumn)}, ${quoteIdent(auditCols.version)} FROM ${qualifiedSql} WHERE ${checkWhere.join(' AND ')} LIMIT 1`,
                checkParams,
              );
              if (existsRes.rows.length > 0) {
                const actualVer = existsRes.rows[0]?.[auditCols.version];
                throw new DomainEntityError(
                  409,
                  'VERSION_CONFLICT',
                  `Version conflict deleting "${spec.entityKey}" record "${normalizedId}": expected ${validExpectedVersion}, actual ${String(actualVer)}`,
                );
              }
            }
            throw new DomainEntityError(
              404,
              'RECORD_NOT_FOUND',
              `Record "${normalizedId}" not found`,
            );
          }

          const nextVersion =
            auditCols.version && affectedRow[auditCols.version] !== undefined
              ? Number(affectedRow[auditCols.version])
              : undefined;
          await emitLifecycleEvent(tx, ctx, 'deleted', normalizedId, {
            softDeleted: Boolean(auditCols.deletedAt),
            ...(nextVersion !== undefined ? { version: nextVersion } : {}),
          });
          return {
            deleted: true,
            id: normalizedId,
            ...(nextVersion !== undefined ? { version: nextVersion } : {}),
          };
        });
      }

      const existing = memoryRows.get(normalizedId);
      if (
        !existing ||
        (auditCols.deletedAt &&
          existing[auditCols.deletedAt] !== null &&
          existing[auditCols.deletedAt] !== undefined) ||
        !evaluateRowRls(ctx, rls, existing)
      ) {
        throw new DomainEntityError(404, 'RECORD_NOT_FOUND', `Record "${normalizedId}" not found`);
      }

      if (auditCols.version && validExpectedVersion !== undefined) {
        const currentVersion = Number(existing[auditCols.version] ?? 1);
        if (currentVersion !== validExpectedVersion) {
          throw new DomainEntityError(
            409,
            'VERSION_CONFLICT',
            `Version conflict deleting "${spec.entityKey}" record "${normalizedId}": expected ${validExpectedVersion}, actual ${currentVersion}`,
          );
        }
      }

      let nextVersion: number | undefined;
      if (auditCols.deletedAt) {
        const nextRow = cloneRecord(existing);
        nextRow[auditCols.deletedAt] = nowIso;
        if (auditCols.updatedAt) nextRow[auditCols.updatedAt] = nowIso;
        if (auditCols.updatedBy) nextRow[auditCols.updatedBy] = ctx.user.userId;
        if (auditCols.version) {
          nextVersion = Number(existing[auditCols.version] ?? 1) + 1;
          nextRow[auditCols.version] = nextVersion;
        }
        memoryRows.set(normalizedId, nextRow);
      } else {
        memoryRows.delete(normalizedId);
      }

      await emitLifecycleEvent(ctx.outboxStore ?? spec.memoryOutboxStore, ctx, 'deleted', normalizedId, {
        softDeleted: Boolean(auditCols.deletedAt),
        ...(nextVersion !== undefined ? { version: nextVersion } : {}),
      });
      return {
        deleted: true,
        id: normalizedId,
        ...(nextVersion !== undefined ? { version: nextVersion } : {}),
      };
    },

    async restore(ctx: DomainEntityContext, id: string): Promise<TRow> {
      if (!auditCols.deletedAt) {
        throw new DomainEntityError(
          400,
          'INVALID_REQUEST',
          `Restore is not enabled on entity "${spec.entityKey}" (softDelete is disabled)`,
        );
      }
      requireAction(ctx, 'update');
      const normalizedId = validateId(id);

      const rls = compileRlsForContext(ctx);
      if (!rls.allowed) {
        throw new DomainEntityError(404, 'RECORD_NOT_FOUND', `Record "${normalizedId}" not found`);
      }

      const nowIso = resolveContextNowIso(ctx);

      if (ctx.domainDb) {
        return runInTransaction(ctx.domainDb, async (tx) => {
          const setClauses: string[] = [`${quoteIdent(auditCols.deletedAt!)} = NULL`];
          const params: unknown[] = [];

          if (auditCols.updatedAt) {
            params.push(nowIso);
            setClauses.push(`${quoteIdent(auditCols.updatedAt)} = $${params.length}`);
          }
          if (auditCols.updatedBy) {
            params.push(ctx.user.userId);
            setClauses.push(`${quoteIdent(auditCols.updatedBy)} = $${params.length}`);
          }
          if (auditCols.version) {
            setClauses.push(`${quoteIdent(auditCols.version)} = ${quoteIdent(auditCols.version)} + 1`);
          }

          params.push(normalizedId);
          const whereClauses: string[] = [
            `${quoteIdent(idColumn)} = $${params.length}`,
            `${quoteIdent(auditCols.deletedAt!)} IS NOT NULL`,
          ];
          if (rls.sql.trim() !== '1 = 1') {
            whereClauses.push(`(${reindexV3RlsSqlPlaceholders(rls.sql, params.length)})`);
            params.push(...rls.params);
          }

          const res = await tx.query<Record<string, unknown>>(
            `UPDATE ${qualifiedSql} SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')} RETURNING *`,
            params,
          );
          const restoredRow = res.rows[0];
          if (!restoredRow) {
            throw new DomainEntityError(
              404,
              'RECORD_NOT_FOUND',
              `Deleted record "${normalizedId}" not found`,
            );
          }
          const entity = sqlRowToEntity(restoredRow);
          await emitLifecycleEvent(tx, ctx, 'restored', normalizedId, { after: entity });
          return entity;
        });
      }

      const existing = memoryRows.get(normalizedId);
      if (
        !existing ||
        existing[auditCols.deletedAt] === null ||
        existing[auditCols.deletedAt] === undefined ||
        !evaluateRowRls(ctx, rls, existing)
      ) {
        throw new DomainEntityError(
          404,
          'RECORD_NOT_FOUND',
          `Deleted record "${normalizedId}" not found`,
        );
      }

      const nextRow = cloneRecord(existing);
      nextRow[auditCols.deletedAt] = null;
      if (auditCols.updatedAt) nextRow[auditCols.updatedAt] = nowIso;
      if (auditCols.updatedBy) nextRow[auditCols.updatedBy] = ctx.user.userId;
      if (auditCols.version) nextRow[auditCols.version] = Number(existing[auditCols.version] ?? 1) + 1;

      const entity = sqlRowToEntity(nextRow);
      memoryRows.set(normalizedId, nextRow);
      await emitLifecycleEvent(ctx.outboxStore ?? spec.memoryOutboxStore, ctx, 'restored', normalizedId, {
        after: entity,
      });
      return entity;
    },

    clearMemoryStore(): void {
      seedMemoryRows();
    },
  };

  const registerRoutes = (router: DomainRouter, basePath?: string): void => {
    const normalizedBase = normalizeBasePath(basePath, spec.entityKey);
    const resourceKind = `domain:${spec.domainId}:${spec.entityKey}`;
    const tags =
      spec.openApiTags && spec.openApiTags.length > 0
        ? [...spec.openApiTags]
        : [`Domain: ${spec.domainId}`];

    const idParamsSchema = z.object({
      id: z.string().trim().min(1).max(128),
    });

    const listQueryShape: Record<string, z.ZodTypeAny> = {
      search: z.string().optional(),
      sortBy: z.string().optional(),
      sortDir: z.string().optional(),
      limit: z.string().optional(),
      offset: z.string().optional(),
    };
    if (softDelete) {
      listQueryShape.includeDeleted = z.string().optional();
    }
    for (const col of resolvedColumns) {
      if (col.filterable) {
        listQueryShape[col.name] = z.string().optional();
        if (col.prop !== col.name) {
          listQueryShape[col.prop] = z.string().optional();
        }
      }
    }
    const listQuerySchema = z.object(listQueryShape).passthrough();

    const listResponseSchema = z.object({
      ok: z.literal(true),
      items: z.array(spec.rowSchema),
      total: z.number().int().nonnegative(),
      limit: z.number().int().positive(),
      offset: z.number().int().nonnegative(),
      storageMode: z.enum(['postgres', 'memory']),
    });

    const itemResponseSchema = z.object({
      ok: z.literal(true),
      item: spec.rowSchema,
    });

    const deleteQuerySchema = z.object({
      expectedVersion: z.string().optional(),
    });

    const deleteResponseSchema = z.object({
      ok: z.literal(true),
      deleted: z.literal(true),
      id: z.string(),
      version: z.number().int().positive().optional(),
    });

    const patchBodySchema: z.ZodTypeAny =
      optimisticLocking &&
      isZodObjectWithExtend(spec.updateSchema) &&
      !Object.prototype.hasOwnProperty.call(spec.updateSchema.shape, 'expectedVersion')
        ? spec.updateSchema.extend({
            expectedVersion: z.number().int().positive().optional(),
          })
        : spec.updateSchema;

    const RESERVED_LIST_QUERY_KEYS = new Set([
      'search',
      'sortBy',
      'sortDir',
      'limit',
      'offset',
      'includeDeleted',
    ]);

    const buildRouteContext = (ctx: PlatformRequestContext): DomainEntityContext => ({
      domainId: ctx.domainId,
      user: ctx.user,
      isAdmin: ctx.isAdmin,
      effectivePermissions: ctx.effectivePermissions,
      domainDb: ctx.domainDb,
      ...(spec.permissionsCatalog ? { permissionsCatalog: spec.permissionsCatalog } : {}),
    });

    // 1. GET <basePath>
    router.typedRoute({
      method: 'GET',
      path: normalizedBase,
      authz: { kind: 'dataSource', dataSourceKey, action: 'read' },
      auditAction: `${spec.entityKey}.list`,
      resourceKind,
      input: {
        query: listQuerySchema,
      },
      output: listResponseSchema,
      ...(tags.length > 0 ? ({ summary: `List ${spec.entityKey} records`, tags } as Record<string, unknown>) : {}),
      handler: async ({ query }, ctx) => {
        try {
          let limit: number | undefined;
          if (query.limit !== undefined && String(query.limit).trim() !== '') {
            const parsed = Number(query.limit);
            if (!Number.isInteger(parsed) || parsed < 1) {
              throw new DomainEntityError(400, 'INVALID_REQUEST', 'limit must be a positive integer');
            }
            limit = parsed;
          }

          let offset: number | undefined;
          if (query.offset !== undefined && String(query.offset).trim() !== '') {
            const parsed = Number(query.offset);
            if (!Number.isInteger(parsed) || parsed < 0) {
              throw new DomainEntityError(
                400,
                'INVALID_REQUEST',
                'offset must be a non-negative integer',
              );
            }
            offset = parsed;
          }

          const includeDeleted =
            softDelete &&
            typeof query.includeDeleted === 'string' &&
            (query.includeDeleted.toLowerCase() === 'true' || query.includeDeleted === '1');

          const filters: Record<string, unknown> = {};
          const seenFilterKeys = new Set<string>();
          for (const key of ctx.url.searchParams.keys()) {
            if (RESERVED_LIST_QUERY_KEYS.has(key) || seenFilterKeys.has(key)) {
              continue;
            }
            seenFilterKeys.add(key);
            const allValues = ctx.url.searchParams.getAll(key);
            filters[key] = allValues.length > 1 ? allValues : allValues[0];
          }

          const result = await repository.list(buildRouteContext(ctx), {
            ...(Object.keys(filters).length > 0 ? { filters } : {}),
            ...(typeof query.search === 'string' && query.search.trim().length > 0
              ? { search: query.search }
              : {}),
            ...(typeof query.sortBy === 'string' && query.sortBy.trim().length > 0
              ? { sortBy: query.sortBy }
              : {}),
            ...(typeof query.sortDir === 'string' && query.sortDir.trim().length > 0
              ? { sortDir: query.sortDir as DomainEntitySortDir }
              : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(offset !== undefined ? { offset } : {}),
            ...(includeDeleted ? { includeDeleted: true } : {}),
          });

          return { ok: true as const, ...result };
        } catch (err) {
          handleDomainEntityRouteError(ctx, err);
          return undefined as never;
        }
      },
    });

    // 2. GET <basePath>/:id
    router.typedRoute({
      method: 'GET',
      path: `${normalizedBase}/:id`,
      authz: { kind: 'dataSource', dataSourceKey, action: 'read' },
      auditAction: `${spec.entityKey}.get`,
      resourceKind,
      input: {
        params: idParamsSchema,
      },
      output: itemResponseSchema,
      ...(tags.length > 0 ? ({ summary: `Get ${spec.entityKey} record by id`, tags } as Record<string, unknown>) : {}),
      handler: async ({ params }, ctx) => {
        try {
          const item = await repository.getById(buildRouteContext(ctx), params.id);
          if (!item) {
            throw new DomainEntityError(
              404,
              'RECORD_NOT_FOUND',
              `Record "${params.id}" not found`,
            );
          }
          return { ok: true as const, item };
        } catch (err) {
          handleDomainEntityRouteError(ctx, err);
          return undefined as never;
        }
      },
    });

    // 3. POST <basePath>
    router.typedRoute({
      method: 'POST',
      path: normalizedBase,
      statusCode: 201,
      authz: { kind: 'dataSource', dataSourceKey, action: 'create' },
      auditAction: `${spec.entityKey}.create`,
      resourceKind,
      input: {
        body: spec.createSchema,
      },
      output: itemResponseSchema,
      ...(tags.length > 0 ? ({ summary: `Create ${spec.entityKey} record`, tags } as Record<string, unknown>) : {}),
      handler: async ({ body }, ctx) => {
        try {
          const item = await repository.create(buildRouteContext(ctx), body);
          return { ok: true as const, item };
        } catch (err) {
          handleDomainEntityRouteError(ctx, err);
          return undefined as never;
        }
      },
    });

    // 4. PATCH <basePath>/:id
    router.typedRoute({
      method: 'PATCH',
      path: `${normalizedBase}/:id`,
      authz: { kind: 'dataSource', dataSourceKey, action: 'update' },
      auditAction: `${spec.entityKey}.update`,
      resourceKind,
      input: {
        params: idParamsSchema,
        body: patchBodySchema,
      },
      output: itemResponseSchema,
      ...(tags.length > 0 ? ({ summary: `Update ${spec.entityKey} record`, tags } as Record<string, unknown>) : {}),
      handler: async ({ params, body }, ctx, { req }) => {
        try {
          const rawBody = (body ?? {}) as Record<string, unknown>;
          const bodyExpectedVersion =
            optimisticLocking &&
            Object.prototype.hasOwnProperty.call(rawBody, 'expectedVersion') &&
            !columnByPropName.has('expectedVersion') &&
            !columnBySqlName.has('expectedVersion')
              ? rawBody.expectedVersion
              : undefined;

          const headerExpectedVersion = optimisticLocking
            ? parseIfMatchHeader(req.headers['if-match'])
            : undefined;
          const expectedVersion =
            bodyExpectedVersion !== undefined
              ? validateExpectedVersion(bodyExpectedVersion)
              : headerExpectedVersion;

          const patchPayload: Record<string, unknown> = { ...rawBody };
          if (
            !columnByPropName.has('expectedVersion') &&
            !columnBySqlName.has('expectedVersion')
          ) {
            delete patchPayload.expectedVersion;
          }

          const item = await repository.update(
            buildRouteContext(ctx),
            params.id,
            patchPayload,
            expectedVersion,
          );
          return { ok: true as const, item };
        } catch (err) {
          handleDomainEntityRouteError(ctx, err);
          return undefined as never;
        }
      },
    });

    // 5. DELETE <basePath>/:id
    router.typedRoute({
      method: 'DELETE',
      path: `${normalizedBase}/:id`,
      authz: { kind: 'dataSource', dataSourceKey, action: 'delete' },
      auditAction: `${spec.entityKey}.delete`,
      resourceKind,
      input: {
        params: idParamsSchema,
        query: deleteQuerySchema,
      },
      output: deleteResponseSchema,
      ...(tags.length > 0 ? ({ summary: `Delete ${spec.entityKey} record`, tags } as Record<string, unknown>) : {}),
      handler: async ({ params, query }, ctx, { req }) => {
        try {
          let expectedVersion: number | undefined;
          if (optimisticLocking) {
            if (query.expectedVersion !== undefined && query.expectedVersion.trim() !== '') {
              const parsed = Number(query.expectedVersion.trim());
              expectedVersion = validateExpectedVersion(parsed);
            } else {
              expectedVersion = parseIfMatchHeader(req.headers['if-match']);
            }
          }
          const result = await repository.softDelete(
            buildRouteContext(ctx),
            params.id,
            expectedVersion,
          );
          return { ok: true as const, ...result };
        } catch (err) {
          handleDomainEntityRouteError(ctx, err);
          return undefined as never;
        }
      },
    });

    // 6. POST <basePath>/:id/restore (when softDelete is enabled)
    if (softDelete) {
      router.typedRoute({
        method: 'POST',
        path: `${normalizedBase}/:id/restore`,
        authz: { kind: 'dataSource', dataSourceKey, action: 'update' },
        auditAction: `${spec.entityKey}.restore`,
        resourceKind,
        input: {
          params: idParamsSchema,
        },
        output: itemResponseSchema,
        ...(tags.length > 0 ? ({ summary: `Restore soft-deleted ${spec.entityKey} record`, tags } as Record<string, unknown>) : {}),
        handler: async ({ params }, ctx) => {
          try {
            const item = await repository.restore(buildRouteContext(ctx), params.id);
            return { ok: true as const, item };
          } catch (err) {
            handleDomainEntityRouteError(ctx, err);
            return undefined as never;
          }
        },
      });
    }
  };

  const createMcpTools = (): readonly DomainMcpToolDef[] => {
    if (spec.mcp?.enabled === false) {
      return [];
    }

    const rawPrefix = (spec.mcp?.toolPrefix ?? spec.entityKey).trim().replace(/-/g, '_');
    const validateToolName = (suffix: string): string => {
      const full = `${rawPrefix}_${suffix}`;
      if (!DOMAIN_ENTITY_MCP_TOOL_NAME_RE.test(full)) {
        throw new DomainEntityError(
          400,
          'INVALID_REQUEST',
          `Invalid generated MCP tool name "${full}": must match ${DOMAIN_ENTITY_MCP_TOOL_NAME_RE.source}`,
        );
      }
      return full;
    };

    const filterPropSchema: Record<string, unknown> = {};
    for (const col of resolvedColumns) {
      if (col.filterable) {
        filterPropSchema[col.name] = {
          type:
            col.type === 'number'
              ? 'number'
              : col.type === 'boolean'
                ? 'boolean'
                : 'string',
        };
      }
    }

    const writablePropSchema: Record<string, unknown> = {};
    for (const col of resolvedColumns) {
      writablePropSchema[col.prop] = {
        type:
          col.type === 'number'
            ? 'number'
            : col.type === 'boolean'
              ? 'boolean'
              : col.type === 'json'
                ? 'object'
                : 'string',
      };
    }

    const tools: DomainMcpToolDef[] = [
      {
        name: validateToolName('list'),
        description: `List ${spec.entityKey} records with filters, search, sort, pagination, and V3 RLS`,
        readOnly: true,
        tier: 'domain',
        dataSourceKey,
        inputSchema: {
          type: 'object',
          properties: {
            filters: { type: 'object', properties: filterPropSchema, additionalProperties: true },
            search: { type: 'string' },
            sortBy: { type: 'string' },
            sortDir: { type: 'string', enum: ['asc', 'desc'] },
            limit: { type: 'integer', minimum: 1, maximum: maxLimit },
            offset: { type: 'integer', minimum: 0 },
          },
          additionalProperties: false,
        },
        execute: async (args, mcpCtx) => {
          const requestedLimit =
            typeof args.limit === 'number' && Number.isInteger(args.limit)
              ? args.limit
              : defaultLimit;
          const cappedLimit = Math.min(requestedLimit, Math.max(1, mcpCtx.maxRows), maxLimit);
          return repository.list(buildEntityContextFromMcp(mcpCtx, spec.permissionsCatalog), {
            ...(args.filters && typeof args.filters === 'object' && !Array.isArray(args.filters)
              ? { filters: args.filters as Record<string, unknown> }
              : {}),
            ...(typeof args.search === 'string' ? { search: args.search } : {}),
            ...(typeof args.sortBy === 'string' ? { sortBy: args.sortBy } : {}),
            ...(args.sortDir === 'asc' || args.sortDir === 'desc' ? { sortDir: args.sortDir } : {}),
            limit: cappedLimit,
            ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
          });
        },
      },
      {
        name: validateToolName('get'),
        description: `Get a single ${spec.entityKey} record by id under V3 RLS`,
        readOnly: true,
        tier: 'domain',
        dataSourceKey,
        inputSchema: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', minLength: 1 },
          },
          additionalProperties: false,
        },
        execute: async (args, mcpCtx) => {
          const id = typeof args.id === 'string' ? args.id : '';
          const item = await repository.getById(
            buildEntityContextFromMcp(mcpCtx, spec.permissionsCatalog),
            id,
          );
          if (!item) {
            throw new DomainEntityError(404, 'RECORD_NOT_FOUND', `Record "${id}" not found`);
          }
          return { item };
        },
      },
      {
        name: validateToolName('create'),
        description: `Create a new ${spec.entityKey} record`,
        readOnly: false,
        tier: 'domain',
        dataSourceKey,
        requiredAction: 'create',
        destructiveHint: false,
        idempotentHint: false,
        inputSchema: {
          type: 'object',
          properties: writablePropSchema,
          additionalProperties: true,
        },
        execute: async (args, mcpCtx) => {
          const item = await repository.create(
            buildEntityContextFromMcp(mcpCtx, spec.permissionsCatalog),
            args,
          );
          return { item };
        },
      },
      {
        name: validateToolName('update'),
        description: `Update an existing ${spec.entityKey} record with optional optimistic locking`,
        readOnly: false,
        tier: 'domain',
        dataSourceKey,
        requiredAction: 'update',
        destructiveHint: false,
        idempotentHint: false,
        inputSchema: {
          type: 'object',
          required: ['id', 'patch'],
          properties: {
            id: { type: 'string', minLength: 1 },
            patch: { type: 'object', properties: writablePropSchema, additionalProperties: true },
            ...(optimisticLocking ? { expectedVersion: { type: 'integer', minimum: 1 } } : {}),
          },
          additionalProperties: false,
        },
        execute: async (args, mcpCtx) => {
          const id = typeof args.id === 'string' ? args.id : '';
          const expectedVersion =
            typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined;
          const item = await repository.update(
            buildEntityContextFromMcp(mcpCtx, spec.permissionsCatalog),
            id,
            args.patch,
            expectedVersion,
          );
          return { item };
        },
      },
      {
        name: validateToolName('delete'),
        description: softDelete
          ? `Soft-delete a ${spec.entityKey} record`
          : `Delete a ${spec.entityKey} record`,
        readOnly: false,
        tier: 'domain',
        dataSourceKey,
        requiredAction: 'delete',
        destructiveHint: true,
        idempotentHint: false,
        inputSchema: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', minLength: 1 },
            ...(optimisticLocking ? { expectedVersion: { type: 'integer', minimum: 1 } } : {}),
          },
          additionalProperties: false,
        },
        execute: async (args, mcpCtx) => {
          const id = typeof args.id === 'string' ? args.id : '';
          const expectedVersion =
            typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined;
          return repository.softDelete(
            buildEntityContextFromMcp(mcpCtx, spec.permissionsCatalog),
            id,
            expectedVersion,
          );
        },
      },
    ];

    return tools;
  };

  return {
    domainId: spec.domainId,
    entityKey: spec.entityKey,
    tableName: spec.tableName.trim(),
    schemaName,
    rawTableName,
    dataSourceKey,
    idColumn,
    softDelete,
    optimisticLocking,
    ...(outboxEventPrefix ? { outboxEventPrefix } : {}),
    columns: spec.columns,
    repository,
    registerRoutes,
    createMcpTools,
  };
}
