import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';
import type {
  DailyReportType,
  EtlBatchAuditStatus,
  EtlFieldContract,
  LoginAllowlistEntryTypeValue,
  ReleasePointerHistoryAction,
  ReportRunAiModeValue,
  ReportRunStatusValue,
  ReportRunTriggerKind,
  ReportScheduleLeaseStatusValue,
} from './column-types.ts';

export const controlSchema = pgSchema('control');

/**
 * Applied migration checksum ledger (`0001_extensions_and_schemas.sql`).
 */
export const schemaMigrations = controlSchema.table('schema_migrations', {
  version: text('version').primaryKey(),
  checksum: text('checksum').notNull(),
  applied_at: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Source-to-canonical ETL field bindings (`0003_cerbos_and_control.sql`).
 */
export const etlFieldBinding = controlSchema.table(
  'etl_field_binding',
  {
    domain_id: text('domain_id').notNull(),
    source_app_token: text('source_app_token').notNull(),
    source_table_id: text('source_table_id').notNull(),
    field_id: text('field_id').notNull(),
    field_key: text('field_key').notNull(),
    canonical_column: text('canonical_column').notNull(),
    field_type: smallint('field_type').notNull(),
    etl_contract: text('etl_contract').$type<EtlFieldContract>().notNull(),
    display_name: text('display_name').notNull().default(''),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.domain_id, table.source_app_token, table.source_table_id, table.field_id],
    }),
    check(
      'etl_field_binding_etl_contract_check',
      sql`${table.etl_contract} IN ('CRITICAL', 'OPTIONAL')`,
    ),
  ],
);

/**
 * Active lakehouse release pointer per domain
 * (`0003_cerbos_and_control.sql` + `0005_lake_release_history.sql`).
 */
export const dataReleasePointer = controlSchema.table('data_release_pointer', {
  domain_id: text('domain_id').primaryKey(),
  active_version: text('active_version').notNull(),
  previous_version: text('previous_version'),
  manifest_path: text('manifest_path').notNull(),
  switched_by: text('switched_by').notNull().default('SYSTEM'),
  switched_at: timestamp('switched_at', { withTimezone: true }).notNull().defaultNow(),
  manifest_sha256: text('manifest_sha256'),
  storage_backend: text('storage_backend').notNull().default('local'),
  storage_bucket: text('storage_bucket'),
  storage_prefix: text('storage_prefix').notNull().default(''),
  is_synthetic: boolean('is_synthetic').notNull().default(true),
  source_mode: text('source_mode').notNull().default('local-synthetic'),
  pointer_revision: bigint('pointer_revision', { mode: 'number' }).notNull().default(1),
  batch_id: text('batch_id'),
});

/**
 * ETL batch run audit records (`0003_cerbos_and_control.sql`).
 */
export const etlBatchAudit = controlSchema.table(
  'etl_batch_audit',
  {
    batch_id: text('batch_id').primaryKey(),
    domain_id: text('domain_id').notNull(),
    status: text('status').$type<EtlBatchAuditStatus>().notNull(),
    gate_summary: jsonb('gate_summary')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    row_counts: jsonb('row_counts')
      .$type<Record<string, number>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    started_at: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    completed_at: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_etl_batch_audit_domain_started').on(table.domain_id, table.started_at.desc()),
    check(
      'etl_batch_audit_status_check',
      sql`${table.status} IN ('RUNNING', 'PASSED', 'FAILED', 'ROLLED_BACK')`,
    ),
  ],
);

/**
 * Daily/MTD report archive per domain and department (`0003_cerbos_and_control.sql`).
 */
export const dailyReportArchive = controlSchema.table(
  'daily_report_archive',
  {
    report_id: bigserial('report_id', { mode: 'number' }).primaryKey(),
    domain_id: text('domain_id').notNull(),
    report_date: date('report_date').notNull(),
    dept_id: text('dept_id').notNull(),
    report_type: text('report_type').$type<DailyReportType>().notNull(),
    data_cutoff_date: date('data_cutoff_date').notNull(),
    is_fallback_yesterday: boolean('is_fallback_yesterday').notNull().default(false),
    metrics_json: jsonb('metrics_json')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    rendered_zh: text('rendered_zh').notNull().default(''),
    rendered_en: text('rendered_en').notNull().default(''),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('daily_report_archive_domain_id_report_date_dept_id_report_type_key').on(
      table.domain_id,
      table.report_date,
      table.dept_id,
      table.report_type,
    ),
    check('daily_report_archive_report_type_check', sql`${table.report_type} IN ('DAILY', 'MTD')`),
  ],
);

/**
 * Immutable lakehouse release version registry (`0005_lake_release_history.sql`).
 * Runtime roles hold INSERT/SELECT only — NEVER UPDATE, DELETE, or TRUNCATE.
 */
export const lakeReleaseVersion = controlSchema.table(
  'lake_release_version',
  {
    domain_id: text('domain_id').notNull(),
    data_version: text('data_version').notNull(),
    manifest_path: text('manifest_path').notNull(),
    manifest_sha256: text('manifest_sha256').notNull(),
    artifact_count: integer('artifact_count').notNull(),
    total_byte_size: bigint('total_byte_size', { mode: 'number' }).notNull(),
    storage_backend: text('storage_backend').notNull().default('local'),
    storage_bucket: text('storage_bucket'),
    storage_prefix: text('storage_prefix').notNull().default(''),
    is_synthetic: boolean('is_synthetic').notNull().default(true),
    source_mode: text('source_mode').notNull().default('local-synthetic'),
    manifest_json: jsonb('manifest_json').$type<Record<string, unknown>>().notNull(),
    published_by: text('published_by').notNull().default('SYSTEM'),
    published_at: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
    verified_at: timestamp('verified_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.domain_id, table.data_version] }),
    index('idx_lake_release_version_domain_published').on(
      table.domain_id,
      table.published_at.desc(),
    ),
    check('lake_release_version_artifact_count_check', sql`${table.artifact_count} >= 0`),
    check('lake_release_version_total_byte_size_check', sql`${table.total_byte_size} >= 0`),
  ],
);

/**
 * Immutable release pointer transition history (`0005_lake_release_history.sql`).
 * Runtime roles hold INSERT/SELECT only — NEVER UPDATE, DELETE, or TRUNCATE.
 */
export const dataReleasePointerHistory = controlSchema.table(
  'data_release_pointer_history',
  {
    history_id: bigserial('history_id', { mode: 'number' }).primaryKey(),
    domain_id: text('domain_id').notNull(),
    action: text('action').$type<ReleasePointerHistoryAction>().notNull(),
    from_version: text('from_version'),
    to_version: text('to_version').notNull(),
    manifest_path: text('manifest_path').notNull(),
    manifest_sha256: text('manifest_sha256'),
    pointer_revision: bigint('pointer_revision', { mode: 'number' }).notNull(),
    switched_by: text('switched_by').notNull().default('SYSTEM'),
    reason: text('reason').notNull().default(''),
    switched_at: timestamp('switched_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_data_release_pointer_history_domain_switched').on(
      table.domain_id,
      table.switched_at.desc(),
      table.history_id.desc(),
    ),
    check(
      'data_release_pointer_history_action_check',
      sql`${table.action} IN ('PROMOTE', 'ROLLBACK', 'BOOTSTRAP')`,
    ),
  ],
);

/**
 * Domain-scoped dynamic permissions policy configuration (`0006_permissions_policy.sql`).
 */
export const permissionsPolicyConfig = controlSchema.table('permissions_policy_config', {
  domain_id: text('domain_id').primaryKey(),
  config_json: jsonb('config_json').$type<Record<string, unknown>>().notNull(),
  updated_by: text('updated_by'),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Domain- and user-scoped saved views with composite PK `(domain_id, id)`
 * (`0007_saved_views.sql` + `0010_roles_saved_views_domain_and_normalize_permissions.sql`).
 */
export const savedViews = controlSchema.table(
  'saved_views',
  {
    id: text('id').notNull(),
    domain_id: text('domain_id').notNull().default('default'),
    user_id: text('user_id').notNull(),
    scope: text('scope').notNull(),
    name: text('name').notNull(),
    config_json: jsonb('config_json').$type<Record<string, unknown>>().notNull(),
    order_index: integer('order_index').notNull().default(0),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'saved_views_pkey', columns: [table.domain_id, table.id] }),
    index('idx_saved_views_user_scope_order').on(
      table.user_id,
      table.scope,
      table.order_index.asc(),
      table.created_at.asc(),
    ),
    index('idx_saved_views_domain_user_scope_order').on(
      table.domain_id,
      table.user_id,
      table.scope,
      table.order_index.asc(),
      table.created_at.asc(),
    ),
  ],
);

/**
 * Scheduled report routines (`0008_report_routines.sql`).
 */
export const reportRoutines = controlSchema.table(
  'report_routines',
  {
    id: text('id').primaryKey(),
    domain_id: text('domain_id').notNull(),
    owner_user_id: text('owner_user_id').notNull(),
    name: text('name').notNull(),
    instruction: text('instruction').notNull(),
    schedule_json: jsonb('schedule_json').$type<Record<string, unknown>>().notNull(),
    sources_json: jsonb('sources_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    destination: text('destination').notNull().default('workspace'),
    model: text('model').notNull().default('auto'),
    enabled: boolean('enabled').notNull().default(true),
    next_run_at: timestamp('next_run_at', { withTimezone: true }),
    last_run_at: timestamp('last_run_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_report_routines_domain_owner_updated').on(
      table.domain_id,
      table.owner_user_id,
      table.updated_at.desc(),
    ),
    index('idx_report_routines_due')
      .on(table.domain_id, table.enabled, table.next_run_at.asc())
      .where(sql`${table.enabled} = TRUE AND ${table.next_run_at} IS NOT NULL`),
  ],
);

/**
 * Archived report routine execution runs
 * (`0008_report_routines.sql` + `0011_report_schedule_leases.sql`).
 */
export const reportRuns = controlSchema.table(
  'report_runs',
  {
    run_id: text('run_id').primaryKey(),
    routine_id: text('routine_id')
      .notNull()
      .references(() => reportRoutines.id, { onDelete: 'cascade' }),
    domain_id: text('domain_id').notNull(),
    owner_user_id: text('owner_user_id').notNull(),
    trigger_kind: text('trigger_kind').$type<ReportRunTriggerKind>().notNull(),
    status: text('status').$type<ReportRunStatusValue>().notNull(),
    summary: text('summary').notNull(),
    snapshot_json: jsonb('snapshot_json').$type<Record<string, unknown>>(),
    analysis_json: jsonb('analysis_json').$type<Record<string, unknown>>(),
    delivery_json: jsonb('delivery_json').$type<Record<string, unknown>>(),
    ai_mode: text('ai_mode').$type<ReportRunAiModeValue>().notNull(),
    model: text('model'),
    started_at: timestamp('started_at', { withTimezone: true }).notNull(),
    completed_at: timestamp('completed_at', { withTimezone: true }).notNull(),
    duration_ms: integer('duration_ms').notNull().default(0),
    error: text('error'),
  },
  (table) => [
    index('idx_report_runs_owner_routine_started').on(
      table.domain_id,
      table.owner_user_id,
      table.routine_id,
      table.started_at.desc(),
    ),
    index('idx_report_runs_owner_started').on(
      table.domain_id,
      table.owner_user_id,
      table.started_at.desc(),
    ),
    check('report_runs_trigger_kind_check', sql`${table.trigger_kind} IN ('manual', 'schedule')`),
    check('report_runs_status_check', sql`${table.status} IN ('success', 'failed', 'skipped')`),
    check(
      'report_runs_ai_mode_check',
      sql`${table.ai_mode} IN ('llm', 'structured_fallback')`,
    ),
  ],
);

/**
 * Normalized user-to-role assignments (`0010_roles_saved_views_domain_and_normalize_permissions.sql`).
 */
export const userRoleAssignments = controlSchema.table(
  'user_role_assignments',
  {
    domain_id: text('domain_id')
      .notNull()
      .references(() => permissionsPolicyConfig.domain_id, { onDelete: 'cascade' }),
    user_id: text('user_id').notNull(),
    role_id: text('role_id').notNull(),
    order_index: integer('order_index').notNull().default(0),
    assigned_by: text('assigned_by'),
    assigned_at: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.domain_id, table.user_id, table.role_id] }),
    index('idx_user_role_assignments_domain_role').on(table.domain_id, table.role_id, table.user_id),
    index('idx_user_role_assignments_user').on(table.user_id, table.domain_id),
    index('idx_user_role_assignments_domain_user_order').on(
      table.domain_id,
      table.user_id,
      table.order_index.asc(),
      table.role_id.asc(),
    ),
    check('user_role_assignments_user_id_check', sql`btrim(${table.user_id}) <> ''`),
    check('user_role_assignments_role_id_check', sql`btrim(${table.role_id}) <> ''`),
  ],
);

/**
 * Normalized login allowlist entries (`0010_roles_saved_views_domain_and_normalize_permissions.sql`).
 */
export const loginAllowlist = controlSchema.table(
  'login_allowlist',
  {
    domain_id: text('domain_id')
      .notNull()
      .references(() => permissionsPolicyConfig.domain_id, { onDelete: 'cascade' }),
    entry_type: text('entry_type').$type<LoginAllowlistEntryTypeValue>().notNull(),
    entry_value: text('entry_value').notNull(),
    created_by: text('created_by'),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.domain_id, table.entry_type, table.entry_value] }),
    index('idx_login_allowlist_domain_type').on(
      table.domain_id,
      table.entry_type,
      table.entry_value,
    ),
    check(
      'login_allowlist_entry_type_check',
      sql`${table.entry_type} IN ('user_id', 'email', 'dept_id')`,
    ),
    check('login_allowlist_entry_value_check', sql`btrim(${table.entry_value}) <> ''`),
  ],
);

/**
 * Distributed lease locks for scheduled report execution slots (`0011_report_schedule_leases.sql`).
 */
export const reportScheduleLeases = controlSchema.table(
  'report_schedule_leases',
  {
    lease_key: text('lease_key').primaryKey(),
    domain_id: text('domain_id').notNull(),
    routine_id: text('routine_id')
      .notNull()
      .references(() => reportRoutines.id, { onDelete: 'cascade' }),
    scheduled_slot: timestamp('scheduled_slot', { withTimezone: true }).notNull(),
    owner_id: text('owner_id').notNull(),
    fence_token: bigint('fence_token', { mode: 'number' }).notNull().default(1),
    status: text('status').$type<ReportScheduleLeaseStatusValue>().notNull(),
    acquired_at: timestamp('acquired_at', { withTimezone: true }).notNull().defaultNow(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    completed_at: timestamp('completed_at', { withTimezone: true }),
    run_id: text('run_id'),
    last_error: text('last_error'),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('report_schedule_leases_routine_id_scheduled_slot_key').on(
      table.routine_id,
      table.scheduled_slot,
    ),
    index('idx_report_schedule_leases_domain_slot').on(
      table.domain_id,
      table.scheduled_slot.desc(),
    ),
    index('idx_report_schedule_leases_status_expires').on(table.status, table.expires_at.asc()),
    check(
      'report_schedule_leases_status_check',
      sql`${table.status} IN ('acquired', 'completed', 'failed')`,
    ),
  ],
);

export type SchemaMigrationRow = typeof schemaMigrations.$inferSelect;
export type NewSchemaMigrationRow = typeof schemaMigrations.$inferInsert;
export type EtlFieldBindingRow = typeof etlFieldBinding.$inferSelect;
export type NewEtlFieldBindingRow = typeof etlFieldBinding.$inferInsert;
export type DataReleasePointerRow = typeof dataReleasePointer.$inferSelect;
export type NewDataReleasePointerRow = typeof dataReleasePointer.$inferInsert;
export type EtlBatchAuditRow = typeof etlBatchAudit.$inferSelect;
export type NewEtlBatchAuditRow = typeof etlBatchAudit.$inferInsert;
export type DailyReportArchiveRow = typeof dailyReportArchive.$inferSelect;
export type NewDailyReportArchiveRow = typeof dailyReportArchive.$inferInsert;
export type LakeReleaseVersionRow = typeof lakeReleaseVersion.$inferSelect;
export type NewLakeReleaseVersionRow = typeof lakeReleaseVersion.$inferInsert;
export type DataReleasePointerHistoryRow = typeof dataReleasePointerHistory.$inferSelect;
export type NewDataReleasePointerHistoryRow = typeof dataReleasePointerHistory.$inferInsert;
export type PermissionsPolicyConfigRow = typeof permissionsPolicyConfig.$inferSelect;
export type NewPermissionsPolicyConfigRow = typeof permissionsPolicyConfig.$inferInsert;
export type SavedViewTableRow = typeof savedViews.$inferSelect;
export type NewSavedViewTableRow = typeof savedViews.$inferInsert;
export type ReportRoutineTableRow = typeof reportRoutines.$inferSelect;
export type NewReportRoutineTableRow = typeof reportRoutines.$inferInsert;
export type ReportRunTableRow = typeof reportRuns.$inferSelect;
export type NewReportRunTableRow = typeof reportRuns.$inferInsert;
export type UserRoleAssignmentTableRow = typeof userRoleAssignments.$inferSelect;
export type NewUserRoleAssignmentTableRow = typeof userRoleAssignments.$inferInsert;
export type LoginAllowlistTableRow = typeof loginAllowlist.$inferSelect;
export type NewLoginAllowlistTableRow = typeof loginAllowlist.$inferInsert;
export type ReportScheduleLeaseTableRow = typeof reportScheduleLeases.$inferSelect;
export type NewReportScheduleLeaseTableRow = typeof reportScheduleLeases.$inferInsert;
