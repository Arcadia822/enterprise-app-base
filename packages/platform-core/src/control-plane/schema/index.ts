/**
 * CNPG-Safe Single Source of Truth for PostgreSQL Control-Plane & Domain-OLTP Schemas.
 *
 * Strictly server-side (`@local-bi/platform-core/control-plane/schema`).
 * Historical baseline migrations (`db/migrations/0001..0012.sql` and
 * `db/domain-migrations/0001..0002.sql`) are frozen in `db/migrations/.baseline-checksums.json`.
 * All future changes MUST be additive sequential migrations generated via
 * `scripts/generate-migration.mjs`.
 */

import {
  authDeviceCode,
  authOauthTransaction,
  authPermAuditLog,
  authSchema,
  authSecurityEpoch,
  authSession,
  orgDepartment,
  orgEventDedup,
  orgSyncCursor,
  orgUser,
} from './auth.schema.ts';
import {
  cerbosAttrSchemaDefs,
  cerbosPoliciesSchema,
  cerbosPolicy,
  cerbosPolicyAncestor,
  cerbosPolicyRevision,
} from './cerbos.schema.ts';
import {
  distributedLeases,
  controlSchema,
  dailyReportArchive,
  dataReleasePointer,
  dataReleasePointerHistory,
  etlBatchAudit,
  etlFieldBinding,
  eventConsumerDedup,
  eventOutbox,
  inboxItems,
  lakeReleaseVersion,
  loginAllowlist,
  permissionsPolicyConfig,
  reportRoutines,
  reportRuns,
  reportScheduleLeases,
  savedViews,
  schemaMigrations,
  userRoleAssignments,
  webhookInboundEndpoints,
  webhookOutboundSubscriptions,
} from './control.schema.ts';
import { domainEventOutbox, domainOltpSchema, entityTriples } from './domain-oltp.schema.ts';

export * from './column-types.ts';
export * from './auth.schema.ts';
export * from './cerbos.schema.ts';
export * from './control.schema.ts';
export * from './domain-oltp.schema.ts';
export * from './validators.ts';

/**
 * All PostgreSQL namespaces modeled by the single-source schema registry.
 */
export const CONTROL_PLANE_PG_SCHEMAS = {
  auth: authSchema,
  cerbos_policies: cerbosPoliciesSchema,
  control: controlSchema,
  domain_oltp: domainOltpSchema,
} as const;

/**
 * Complete registry of all 35 PostgreSQL tables keyed by `<schema>.<table>`.
 */
export const CONTROL_PLANE_SCHEMA_TABLES = {
  'auth.org_department': orgDepartment,
  'auth.org_user': orgUser,
  'auth.org_sync_cursor': orgSyncCursor,
  'auth.org_event_dedup': orgEventDedup,
  'auth.auth_security_epoch': authSecurityEpoch,
  'auth.auth_session': authSession,
  'auth.auth_device_code': authDeviceCode,
  'auth.auth_perm_audit_log': authPermAuditLog,
  'auth.auth_oauth_transaction': authOauthTransaction,
  'cerbos_policies.policy': cerbosPolicy,
  'cerbos_policies.policy_ancestor': cerbosPolicyAncestor,
  'cerbos_policies.policy_revision': cerbosPolicyRevision,
  'cerbos_policies.attr_schema_defs': cerbosAttrSchemaDefs,
  'control.schema_migrations': schemaMigrations,
  'control.etl_field_binding': etlFieldBinding,
  'control.data_release_pointer': dataReleasePointer,
  'control.etl_batch_audit': etlBatchAudit,
  'control.daily_report_archive': dailyReportArchive,
  'control.lake_release_version': lakeReleaseVersion,
  'control.data_release_pointer_history': dataReleasePointerHistory,
  'control.permissions_policy_config': permissionsPolicyConfig,
  'control.saved_views': savedViews,
  'control.report_routines': reportRoutines,
  'control.report_runs': reportRuns,
  'control.user_role_assignments': userRoleAssignments,
  'control.login_allowlist': loginAllowlist,
  'control.report_schedule_leases': reportScheduleLeases,
  'control.distributed_leases': distributedLeases,
  'control.event_outbox': eventOutbox,
  'control.event_consumer_dedup': eventConsumerDedup,
  'control.inbox_items': inboxItems,
  'control.webhook_inbound_endpoints': webhookInboundEndpoints,
  'control.webhook_outbound_subscriptions': webhookOutboundSubscriptions,
  'domain_oltp.entity_triples': entityTriples,
  'domain_oltp.event_outbox': domainEventOutbox,
} as const;

export type ControlPlaneTableKey = keyof typeof CONTROL_PLANE_SCHEMA_TABLES;

/**
 * Tables that are strictly append-only / immutable for all runtime database roles
 * (`INSERT`/`SELECT` only; `UPDATE`, `DELETE`, `TRUNCATE` are revoked in `0004`/`0005`/`0010`).
 */
export const CONTROL_PLANE_APPEND_ONLY_TABLES: readonly ControlPlaneTableKey[] = [
  'auth.auth_perm_audit_log',
  'cerbos_policies.policy_revision',
  'control.lake_release_version',
  'control.data_release_pointer_history',
] as const;
