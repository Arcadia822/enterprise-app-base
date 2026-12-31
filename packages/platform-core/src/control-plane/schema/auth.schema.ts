import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import {
  type AuthDeviceCodeStatus,
  type AuthSessionClientType,
  type AuthSessionStatus,
  bytea,
  type OrgUserStatus,
  type PermAuditLogChannel,
  type PermAuditLogDecision,
} from './column-types.ts';

export const authSchema = pgSchema('auth');

/**
 * Organization directory departments (`0002_auth_and_org.sql` + `0009_org_department_tenant_id.sql`).
 * Intentionally has no self-FK so out-of-order org sync events may record `unresolved_parent = TRUE`.
 */
export const orgDepartment = authSchema.table(
  'org_department',
  {
    dept_id: text('dept_id').primaryKey(),
    external_provider: text('external_provider').notNull(),
    external_id: text('external_id'),
    department_id: text('department_id'),
    dept_name: text('dept_name').notNull(),
    parent_dept_id: text('parent_dept_id'),
    ancestor_ids: text('ancestor_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    leader_user_ids: text('leader_user_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    is_deleted: boolean('is_deleted').notNull().default(false),
    unresolved_parent: boolean('unresolved_parent').notNull().default(false),
    last_event_ts: bigint('last_event_ts', { mode: 'number' }).notNull().default(0),
    last_event_id: text('last_event_id').notNull().default(''),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_org_department_ancestor_ids').using('gin', table.ancestor_ids),
    uniqueIndex('idx_org_department_ext_unique')
      .on(table.external_provider, table.external_id)
      .where(sql`${table.external_id} IS NOT NULL`),
    index('idx_org_department_parent_active')
      .on(table.parent_dept_id)
      .where(sql`${table.is_deleted} = FALSE`),
    index('idx_org_department_provider_department_id')
      .on(table.external_provider, table.department_id)
      .where(sql`${table.department_id} IS NOT NULL`),
  ],
);

/**
 * Organization directory users (`0002_auth_and_org.sql`).
 */
export const orgUser = authSchema.table(
  'org_user',
  {
    user_id: text('user_id').primaryKey(),
    external_provider: text('external_provider').notNull(),
    external_subject_id: text('external_subject_id').notNull(),
    display_name: text('display_name').notNull(),
    primary_dept_id: text('primary_dept_id').notNull(),
    dept_ids: text('dept_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    ancestor_dept_ids: text('ancestor_dept_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    status: text('status').$type<OrgUserStatus>().notNull(),
    roles: text('roles')
      .array()
      .notNull()
      .default(sql`ARRAY['platform_user']::text[]`),
    attributes: jsonb('attributes')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    perm_version: bigint('perm_version', { mode: 'number' }).notNull().default(1),
    is_synthetic: boolean('is_synthetic').notNull().default(false),
    last_event_ts: bigint('last_event_ts', { mode: 'number' }).notNull().default(0),
    last_event_id: text('last_event_id').notNull().default(''),
    resigned_at: timestamp('resigned_at', { withTimezone: true }),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('org_user_external_provider_external_subject_id_key').on(
      table.external_provider,
      table.external_subject_id,
    ),
    index('idx_org_user_dept_ids').using('gin', table.dept_ids),
    index('idx_org_user_ancestor_dept_ids').using('gin', table.ancestor_dept_ids),
    check('org_user_status_check', sql`${table.status} IN ('active', 'inactive')`),
  ],
);

/**
 * Incremental org-sync watermark cursor (`0002_auth_and_org.sql`).
 */
export const orgSyncCursor = authSchema.table('org_sync_cursor', {
  provider_id: text('provider_id').primaryKey(),
  cursor: text('cursor'),
  watermark_ts: bigint('watermark_ts', { mode: 'number' }).notNull().default(0),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Organization webhook/event deduplication table (`0002_auth_and_org.sql`).
 */
export const orgEventDedup = authSchema.table('org_event_dedup', {
  event_id: text('event_id').primaryKey(),
  provider_id: text('provider_id').notNull(),
  event_type: text('event_type').notNull(),
  received_at: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Singleton global security epoch & multi-replica state sync counters
 * (`0002_auth_and_org.sql` + `0012_multi_replica_state_sync.sql`).
 */
export const authSecurityEpoch = authSchema.table(
  'auth_security_epoch',
  {
    id: smallint('id').primaryKey().default(1),
    global_epoch: bigint('global_epoch', { mode: 'number' }).notNull().default(1),
    mcp_enabled: boolean('mcp_enabled').notNull().default(true),
    kill_switch_active: boolean('kill_switch_active').notNull().default(false),
    policy_revision: bigint('policy_revision', { mode: 'number' }).notNull().default(1),
    session_revision: bigint('session_revision', { mode: 'number' }).notNull().default(1),
    org_revision: bigint('org_revision', { mode: 'number' }).notNull().default(1),
    triggered_by: text('triggered_by'),
    reason: text('reason'),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check('auth_security_epoch_id_check', sql`${table.id} = 1`)],
);

/**
 * Active and revoked platform sessions (`0002_auth_and_org.sql`).
 * Intentionally has no hard FK to `org_user` so SSO/synthetic logins succeed before directory sync.
 */
export const authSession = authSchema.table(
  'auth_session',
  {
    session_id: text('session_id').primaryKey(),
    user_id: text('user_id').notNull(),
    provider_id: text('provider_id').notNull(),
    client_type: text('client_type').$type<AuthSessionClientType>().notNull().default('WEB'),
    device_code_id: text('device_code_id'),
    status: text('status').$type<AuthSessionStatus>().notNull().default('active'),
    user_snapshot_json: jsonb('user_snapshot_json').$type<Record<string, unknown>>().notNull(),
    upstream_tokens_enc: bytea('upstream_tokens_enc'),
    upstream_token_version: integer('upstream_token_version').notNull().default(1),
    security_epoch: bigint('security_epoch', { mode: 'number' }).notNull(),
    perm_version: bigint('perm_version', { mode: 'number' }).notNull(),
    perm_hash: text('perm_hash').notNull(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    revoked_at: timestamp('revoked_at', { withTimezone: true }),
    revoke_reason: text('revoke_reason'),
    last_seen_at: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_auth_session_active_user')
      .on(table.user_id)
      .where(sql`${table.status} = 'active'`),
    check('auth_session_client_type_check', sql`${table.client_type} IN ('WEB', 'MCP')`),
    check('auth_session_status_check', sql`${table.status} IN ('active', 'revoked')`),
  ],
);

/**
 * OAuth 2.0 device authorization grant records (`0002_auth_and_org.sql`).
 */
export const authDeviceCode = authSchema.table(
  'auth_device_code',
  {
    device_code_id: text('device_code_id').primaryKey(),
    device_code_hash: text('device_code_hash').notNull().unique(),
    user_code: text('user_code').notNull().unique(),
    client_id: text('client_id').notNull(),
    scope: text('scope').notNull(),
    status: text('status').$type<AuthDeviceCodeStatus>().notNull(),
    approved_user_id: text('approved_user_id'),
    interval_sec: integer('interval_sec').notNull().default(5),
    last_polled_at: timestamp('last_polled_at', { withTimezone: true }),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'auth_device_code_status_check',
      sql`${table.status} IN ('PENDING', 'APPROVED', 'DENIED', 'CONSUMED', 'EXPIRED')`,
    ),
  ],
);

/**
 * Strictly append-only permission and security audit log (`0002_auth_and_org.sql`).
 * Runtime roles hold INSERT/SELECT only — NEVER UPDATE, DELETE, or TRUNCATE.
 */
export const authPermAuditLog = authSchema.table(
  'auth_perm_audit_log',
  {
    audit_id: bigserial('audit_id', { mode: 'number' }).primaryKey(),
    occurred_at: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    actor_user_id: text('actor_user_id'),
    target_user_id: text('target_user_id'),
    event_action: text('event_action').notNull(),
    channel: text('channel').$type<PermAuditLogChannel>().notNull(),
    resource_kind: text('resource_kind'),
    perm_hash: text('perm_hash'),
    decision: text('decision').$type<PermAuditLogDecision>().notNull(),
    detail_json: jsonb('detail_json')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (table) => [
    index('idx_auth_perm_audit_log_time_actor').on(table.occurred_at.desc(), table.actor_user_id),
    check(
      'auth_perm_audit_log_channel_check',
      sql`${table.channel} IN ('WEB', 'MCP', 'AI_SIDEBAR', 'REPORT_JOB', 'ADMIN_API', 'ORG_SYNC', 'WORKFLOW', 'WEBHOOK', 'SERVICE_ACCOUNT', 'AUTOMATION')`,
    ),
    check(
      'auth_perm_audit_log_decision_check',
      sql`${table.decision} IN ('ALLOW', 'DENY', 'PURGE')`,
    ),
  ],
);

/**
 * Multi-replica OAuth/OIDC PKCE transaction store (`0012_multi_replica_state_sync.sql`).
 */
export const authOauthTransaction = authSchema.table(
  'auth_oauth_transaction',
  {
    state: text('state').primaryKey(),
    provider_id: text('provider_id').notNull(),
    return_to: text('return_to').notNull(),
    code_verifier: text('code_verifier').notNull(),
    code_challenge: text('code_challenge').notNull(),
    redirect_uri: text('redirect_uri').notNull(),
    nonce: text('nonce'),
    persona_id: text('persona_id'),
    bind_token_hash: text('bind_token_hash').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('idx_auth_oauth_transaction_expires_at').on(table.expires_at.asc())],
);

export type OrgDepartmentRow = typeof orgDepartment.$inferSelect;
export type NewOrgDepartmentRow = typeof orgDepartment.$inferInsert;
export type OrgUserRow = typeof orgUser.$inferSelect;
export type NewOrgUserRow = typeof orgUser.$inferInsert;
export type OrgSyncCursorRow = typeof orgSyncCursor.$inferSelect;
export type NewOrgSyncCursorRow = typeof orgSyncCursor.$inferInsert;
export type OrgEventDedupRow = typeof orgEventDedup.$inferSelect;
export type NewOrgEventDedupRow = typeof orgEventDedup.$inferInsert;
export type AuthSecurityEpochRow = typeof authSecurityEpoch.$inferSelect;
export type NewAuthSecurityEpochRow = typeof authSecurityEpoch.$inferInsert;
export type AuthSessionRow = typeof authSession.$inferSelect;
export type NewAuthSessionRow = typeof authSession.$inferInsert;
export type AuthDeviceCodeRow = typeof authDeviceCode.$inferSelect;
export type NewAuthDeviceCodeRow = typeof authDeviceCode.$inferInsert;
export type AuthPermAuditLogRow = typeof authPermAuditLog.$inferSelect;
export type NewAuthPermAuditLogRow = typeof authPermAuditLog.$inferInsert;
export type AuthOauthTransactionRow = typeof authOauthTransaction.$inferSelect;
export type NewAuthOauthTransactionRow = typeof authOauthTransaction.$inferInsert;
