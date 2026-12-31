import { createInsertSchema, createSelectSchema } from 'drizzle-zod';
import { z } from 'zod/v4';
import {
  authDeviceCode,
  authOauthTransaction,
  authPermAuditLog,
  authSecurityEpoch,
  authSession,
  orgDepartment,
  orgEventDedup,
  orgSyncCursor,
  orgUser,
} from './auth.schema.ts';
import {
  cerbosAttrSchemaDefs,
  cerbosPolicy,
  cerbosPolicyAncestor,
  cerbosPolicyRevision,
} from './cerbos.schema.ts';
import {
  AUTH_CLIENT_TYPES,
  AUTH_DEVICE_CODE_STATUSES,
  AUTH_SESSION_STATUSES,
  CERBOS_POLICY_REVISION_ACTIONS,
  DAILY_REPORT_TYPES,
  ENTITY_TRIPLE_OBJECT_TYPES,
  ETL_BATCH_AUDIT_STATUSES,
  ETL_FIELD_CONTRACTS,
  EVENT_OUTBOX_STATUSES,
  INBOX_ITEM_SEVERITIES,
  INBOX_ITEM_STATUSES,
  LOGIN_ALLOWLIST_ENTRY_TYPES,
  ORG_USER_STATUSES,
  PERM_AUDIT_CHANNELS,
  PERM_AUDIT_DECISIONS,
  RELEASE_POINTER_ACTIONS,
  REPORT_RUN_AI_MODES,
  REPORT_RUN_STATUSES,
  REPORT_RUN_TRIGGER_KINDS,
  REPORT_SCHEDULE_LEASE_STATUSES,
  WEBHOOK_INBOUND_AUTH_MODES,
} from './column-types.ts';
import {
  distributedLeases,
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
import { domainEventOutbox, entityTriples } from './domain-oltp.schema.ts';

/**
 * Structured JSON object validator for control-plane JSONB columns that store key-value maps
 * (all platform control-plane writers persist JSON objects into these columns).
 */
const jsonObjectSchema = z.record(z.string(), z.unknown());
const numberMapSchema = z.record(z.string(), z.number().finite());
const byteaSchema = z.instanceof(Uint8Array);
const PG_INT32_MAX = 2_147_483_647;

/**
 * Mirrors PostgreSQL `btrim(text)` (ASCII space-only trim, preserving tabs/newlines)
 * and `char_length(text)` (Unicode code-point count rather than UTF-16 code units).
 */
function pgBtrim(value: string): string {
  return value.replace(/^ +| +$/g, '');
}

function pgCharLength(value: string): number {
  return Array.from(value).length;
}

const nonBlankTextSchema = z.string().refine((v) => pgBtrim(v).length > 0, {
  message: 'Value must satisfy PostgreSQL btrim(value) <> \'\'',
});
const isoDateStringSchema = z.iso.date();
const tripleDomainOrEntitySlugSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const triplePredicateSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const tripleSubjectIdSchema = z.string().refine((v) => {
  const trimmedLen = pgCharLength(pgBtrim(v));
  return trimmedLen >= 1 && trimmedLen <= 128;
}, 'subject_id char_length(btrim(value)) must be between 1 and 128');

// ============================================================================
// auth schema validators
// ============================================================================

export const orgDepartmentSelectSchema = createSelectSchema(orgDepartment);
export const orgDepartmentInsertSchema = createInsertSchema(orgDepartment);

export const orgUserSelectSchema = createSelectSchema(orgUser, {
  status: z.enum(ORG_USER_STATUSES),
  attributes: jsonObjectSchema,
});
export const orgUserInsertSchema = createInsertSchema(orgUser, {
  status: z.enum(ORG_USER_STATUSES),
  attributes: jsonObjectSchema.optional(),
});

export const orgSyncCursorSelectSchema = createSelectSchema(orgSyncCursor);
export const orgSyncCursorInsertSchema = createInsertSchema(orgSyncCursor);

export const orgEventDedupSelectSchema = createSelectSchema(orgEventDedup);
export const orgEventDedupInsertSchema = createInsertSchema(orgEventDedup);

export const authSecurityEpochSelectSchema = createSelectSchema(authSecurityEpoch, {
  id: z.literal(1),
});
export const authSecurityEpochInsertSchema = createInsertSchema(authSecurityEpoch, {
  id: z.literal(1).optional(),
});

export const authSessionSelectSchema = createSelectSchema(authSession, {
  client_type: z.enum(AUTH_CLIENT_TYPES),
  status: z.enum(AUTH_SESSION_STATUSES),
  user_snapshot_json: jsonObjectSchema,
  upstream_tokens_enc: byteaSchema.nullable(),
});
export const authSessionInsertSchema = createInsertSchema(authSession, {
  client_type: z.enum(AUTH_CLIENT_TYPES).optional(),
  status: z.enum(AUTH_SESSION_STATUSES).optional(),
  user_snapshot_json: jsonObjectSchema,
  upstream_tokens_enc: byteaSchema.nullable().optional(),
});

export const authDeviceCodeSelectSchema = createSelectSchema(authDeviceCode, {
  status: z.enum(AUTH_DEVICE_CODE_STATUSES),
});
export const authDeviceCodeInsertSchema = createInsertSchema(authDeviceCode, {
  status: z.enum(AUTH_DEVICE_CODE_STATUSES),
});

export const authPermAuditLogSelectSchema = createSelectSchema(authPermAuditLog, {
  channel: z.enum(PERM_AUDIT_CHANNELS),
  decision: z.enum(PERM_AUDIT_DECISIONS),
  detail_json: jsonObjectSchema,
});
export const authPermAuditLogInsertSchema = createInsertSchema(authPermAuditLog, {
  channel: z.enum(PERM_AUDIT_CHANNELS),
  decision: z.enum(PERM_AUDIT_DECISIONS),
  detail_json: jsonObjectSchema.optional(),
});

export const authOauthTransactionSelectSchema = createSelectSchema(authOauthTransaction);
export const authOauthTransactionInsertSchema = createInsertSchema(authOauthTransaction);

// ============================================================================
// cerbos_policies schema validators
// ============================================================================

export const cerbosPolicySelectSchema = createSelectSchema(cerbosPolicy, {
  definition: byteaSchema,
  definition_json: jsonObjectSchema.nullable(),
});
export const cerbosPolicyInsertSchema = createInsertSchema(cerbosPolicy, {
  definition: byteaSchema,
  definition_json: jsonObjectSchema.nullable().optional(),
});

export const cerbosPolicyAncestorSelectSchema = createSelectSchema(cerbosPolicyAncestor);
export const cerbosPolicyAncestorInsertSchema = createInsertSchema(cerbosPolicyAncestor);

export const cerbosPolicyRevisionSelectSchema = createSelectSchema(cerbosPolicyRevision, {
  action: z.enum(CERBOS_POLICY_REVISION_ACTIONS),
  definition: byteaSchema.nullable(),
});
export const cerbosPolicyRevisionInsertSchema = createInsertSchema(cerbosPolicyRevision, {
  action: z.enum(CERBOS_POLICY_REVISION_ACTIONS),
  definition: byteaSchema.nullable().optional(),
});

export const cerbosAttrSchemaDefsSelectSchema = createSelectSchema(cerbosAttrSchemaDefs, {
  definition: jsonObjectSchema,
});
export const cerbosAttrSchemaDefsInsertSchema = createInsertSchema(cerbosAttrSchemaDefs, {
  definition: jsonObjectSchema,
});

// ============================================================================
// control schema validators
// ============================================================================

export const schemaMigrationsSelectSchema = createSelectSchema(schemaMigrations);
export const schemaMigrationsInsertSchema = createInsertSchema(schemaMigrations);

export const etlFieldBindingSelectSchema = createSelectSchema(etlFieldBinding, {
  etl_contract: z.enum(ETL_FIELD_CONTRACTS),
});
export const etlFieldBindingInsertSchema = createInsertSchema(etlFieldBinding, {
  etl_contract: z.enum(ETL_FIELD_CONTRACTS),
});

export const dataReleasePointerSelectSchema = createSelectSchema(dataReleasePointer);
export const dataReleasePointerInsertSchema = createInsertSchema(dataReleasePointer);

export const etlBatchAuditSelectSchema = createSelectSchema(etlBatchAudit, {
  status: z.enum(ETL_BATCH_AUDIT_STATUSES),
  gate_summary: jsonObjectSchema,
  row_counts: numberMapSchema,
});
export const etlBatchAuditInsertSchema = createInsertSchema(etlBatchAudit, {
  status: z.enum(ETL_BATCH_AUDIT_STATUSES),
  gate_summary: jsonObjectSchema.optional(),
  row_counts: numberMapSchema.optional(),
});

export const dailyReportArchiveSelectSchema = createSelectSchema(dailyReportArchive, {
  report_date: isoDateStringSchema,
  data_cutoff_date: isoDateStringSchema,
  report_type: z.enum(DAILY_REPORT_TYPES),
  metrics_json: jsonObjectSchema,
});
export const dailyReportArchiveInsertSchema = createInsertSchema(dailyReportArchive, {
  report_date: isoDateStringSchema,
  data_cutoff_date: isoDateStringSchema,
  report_type: z.enum(DAILY_REPORT_TYPES),
  metrics_json: jsonObjectSchema.optional(),
});

export const lakeReleaseVersionSelectSchema = createSelectSchema(lakeReleaseVersion, {
  artifact_count: z.number().int().min(0).max(PG_INT32_MAX),
  total_byte_size: z.number().int().min(0),
  manifest_json: jsonObjectSchema,
});
export const lakeReleaseVersionInsertSchema = createInsertSchema(lakeReleaseVersion, {
  artifact_count: z.number().int().min(0).max(PG_INT32_MAX),
  total_byte_size: z.number().int().min(0),
  manifest_json: jsonObjectSchema,
});

export const dataReleasePointerHistorySelectSchema = createSelectSchema(
  dataReleasePointerHistory,
  {
    action: z.enum(RELEASE_POINTER_ACTIONS),
  },
);
export const dataReleasePointerHistoryInsertSchema = createInsertSchema(
  dataReleasePointerHistory,
  {
    action: z.enum(RELEASE_POINTER_ACTIONS),
  },
);

export const permissionsPolicyConfigSelectSchema = createSelectSchema(permissionsPolicyConfig, {
  config_json: jsonObjectSchema,
});
export const permissionsPolicyConfigInsertSchema = createInsertSchema(permissionsPolicyConfig, {
  config_json: jsonObjectSchema,
});

export const savedViewsSelectSchema = createSelectSchema(savedViews, {
  config_json: jsonObjectSchema,
});
export const savedViewsInsertSchema = createInsertSchema(savedViews, {
  config_json: jsonObjectSchema,
});

export const reportRoutinesSelectSchema = createSelectSchema(reportRoutines, {
  schedule_json: jsonObjectSchema,
  sources_json: z.array(z.string()),
});
export const reportRoutinesInsertSchema = createInsertSchema(reportRoutines, {
  schedule_json: jsonObjectSchema,
  sources_json: z.array(z.string()).optional(),
});

export const reportRunsSelectSchema = createSelectSchema(reportRuns, {
  trigger_kind: z.enum(REPORT_RUN_TRIGGER_KINDS),
  status: z.enum(REPORT_RUN_STATUSES),
  snapshot_json: jsonObjectSchema.nullable(),
  analysis_json: jsonObjectSchema.nullable(),
  delivery_json: jsonObjectSchema.nullable(),
  ai_mode: z.enum(REPORT_RUN_AI_MODES),
});
export const reportRunsInsertSchema = createInsertSchema(reportRuns, {
  trigger_kind: z.enum(REPORT_RUN_TRIGGER_KINDS),
  status: z.enum(REPORT_RUN_STATUSES),
  snapshot_json: jsonObjectSchema.nullable().optional(),
  analysis_json: jsonObjectSchema.nullable().optional(),
  delivery_json: jsonObjectSchema.nullable().optional(),
  ai_mode: z.enum(REPORT_RUN_AI_MODES),
});

export const userRoleAssignmentsSelectSchema = createSelectSchema(userRoleAssignments, {
  user_id: nonBlankTextSchema,
  role_id: nonBlankTextSchema,
});
export const userRoleAssignmentsInsertSchema = createInsertSchema(userRoleAssignments, {
  user_id: nonBlankTextSchema,
  role_id: nonBlankTextSchema,
});

export const loginAllowlistSelectSchema = createSelectSchema(loginAllowlist, {
  entry_type: z.enum(LOGIN_ALLOWLIST_ENTRY_TYPES),
  entry_value: nonBlankTextSchema,
});
export const loginAllowlistInsertSchema = createInsertSchema(loginAllowlist, {
  entry_type: z.enum(LOGIN_ALLOWLIST_ENTRY_TYPES),
  entry_value: nonBlankTextSchema,
});

export const reportScheduleLeasesSelectSchema = createSelectSchema(reportScheduleLeases, {
  status: z.enum(REPORT_SCHEDULE_LEASE_STATUSES),
});
export const reportScheduleLeasesInsertSchema = createInsertSchema(reportScheduleLeases, {
  status: z.enum(REPORT_SCHEDULE_LEASE_STATUSES),
});

export const distributedLeasesSelectSchema = createSelectSchema(distributedLeases, {
  metadata: jsonObjectSchema,
});
export const distributedLeasesInsertSchema = createInsertSchema(distributedLeases, {
  metadata: jsonObjectSchema.optional(),
});

export const eventOutboxSelectSchema = createSelectSchema(eventOutbox, {
  payload_json: jsonObjectSchema,
  metadata_json: jsonObjectSchema,
  status: z.enum(EVENT_OUTBOX_STATUSES),
  attempts: z.number().int().min(0).max(PG_INT32_MAX),
  max_attempts: z.number().int().min(1).max(PG_INT32_MAX),
});
export const eventOutboxInsertSchema = createInsertSchema(eventOutbox, {
  payload_json: jsonObjectSchema.optional(),
  metadata_json: jsonObjectSchema.optional(),
  status: z.enum(EVENT_OUTBOX_STATUSES).optional(),
  attempts: z.number().int().min(0).max(PG_INT32_MAX).optional(),
  max_attempts: z.number().int().min(1).max(PG_INT32_MAX).optional(),
});

export const eventConsumerDedupSelectSchema = createSelectSchema(eventConsumerDedup);
export const eventConsumerDedupInsertSchema = createInsertSchema(eventConsumerDedup);

export const inboxItemsSelectSchema = createSelectSchema(inboxItems, {
  severity: z.enum(INBOX_ITEM_SEVERITIES),
  status: z.enum(INBOX_ITEM_STATUSES),
  occurrence_count: z.number().int().min(1).max(PG_INT32_MAX),
  payload_json: jsonObjectSchema,
});
export const inboxItemsInsertSchema = createInsertSchema(inboxItems, {
  severity: z.enum(INBOX_ITEM_SEVERITIES).optional(),
  status: z.enum(INBOX_ITEM_STATUSES).optional(),
  occurrence_count: z.number().int().min(1).max(PG_INT32_MAX).optional(),
  payload_json: jsonObjectSchema.optional(),
});

export const webhookInboundEndpointsSelectSchema = createSelectSchema(webhookInboundEndpoints, {
  auth_mode: z.enum(WEBHOOK_INBOUND_AUTH_MODES),
});
export const webhookInboundEndpointsInsertSchema = createInsertSchema(webhookInboundEndpoints, {
  auth_mode: z.enum(WEBHOOK_INBOUND_AUTH_MODES),
});

export const webhookOutboundSubscriptionsSelectSchema = createSelectSchema(
  webhookOutboundSubscriptions,
  {
    headers_json: z.record(z.string(), z.string()),
    max_retries: z.number().int().min(0).max(PG_INT32_MAX),
    timeout_ms: z.number().int().min(500).max(PG_INT32_MAX),
  },
);
export const webhookOutboundSubscriptionsInsertSchema = createInsertSchema(
  webhookOutboundSubscriptions,
  {
    headers_json: z.record(z.string(), z.string()).optional(),
    max_retries: z.number().int().min(0).max(PG_INT32_MAX).optional(),
    timeout_ms: z.number().int().min(500).max(PG_INT32_MAX).optional(),
  },
);

export const domainEventOutboxSelectSchema = createSelectSchema(domainEventOutbox, {
  payload_json: jsonObjectSchema,
  metadata_json: jsonObjectSchema,
  status: z.enum(EVENT_OUTBOX_STATUSES),
  attempts: z.number().int().min(0).max(PG_INT32_MAX),
  max_attempts: z.number().int().min(1).max(PG_INT32_MAX),
});
export const domainEventOutboxInsertSchema = createInsertSchema(domainEventOutbox, {
  payload_json: jsonObjectSchema.optional(),
  metadata_json: jsonObjectSchema.optional(),
  status: z.enum(EVENT_OUTBOX_STATUSES).optional(),
  attempts: z.number().int().min(0).max(PG_INT32_MAX).optional(),
  max_attempts: z.number().int().min(1).max(PG_INT32_MAX).optional(),
});

// ============================================================================
// domain_oltp schema validators (enforcing SQL discriminated-union CHECK)
// ============================================================================

/**
 * Enforces `domain_oltp.entity_triples` discriminated-union CHECK constraint:
 * exactly one of `object_{text,num,bool,json,ref}` is populated, matching `object_type`.
 *
 * Note on `object_json`: `node-postgres` deserializes both SQL `NULL` and JSONB `'null'`
 * to JS `null`, so `object_type: 'json'` requires a non-null JSON value at the app boundary.
 * Note on `object_num`: accepts any finite IEEE-754 double (`float8`, up to ~1.8e308),
 * intentionally rejecting `NaN`/`Infinity` at the API/application boundary.
 */
function validateEntityTripleDiscriminatedUnion(
  val: {
    readonly object_type: (typeof ENTITY_TRIPLE_OBJECT_TYPES)[number];
    readonly object_text?: string | null;
    readonly object_num?: number | null;
    readonly object_bool?: boolean | null;
    readonly object_json?: unknown;
    readonly object_ref?: string | null;
  },
  ctx: z.RefinementCtx,
): void {
  const present: Record<(typeof ENTITY_TRIPLE_OBJECT_TYPES)[number], boolean> = {
    text: val.object_text !== null && val.object_text !== undefined,
    num: val.object_num !== null && val.object_num !== undefined,
    bool: val.object_bool !== null && val.object_bool !== undefined,
    json: val.object_json !== null && val.object_json !== undefined,
    ref: val.object_ref !== null && val.object_ref !== undefined,
  };

  for (const kind of ENTITY_TRIPLE_OBJECT_TYPES) {
    const shouldBePresent = kind === val.object_type;
    if (shouldBePresent && !present[kind]) {
      ctx.addIssue({
        code: 'custom',
        path: [`object_${kind}`],
        message: `object_${kind} must be non-null when object_type is '${val.object_type}'`,
      });
    } else if (!shouldBePresent && present[kind]) {
      ctx.addIssue({
        code: 'custom',
        path: [`object_${kind}`],
        message: `object_${kind} must be null when object_type is '${val.object_type}'`,
      });
    }
  }
}

const baseEntityTriplesSelectSchema = createSelectSchema(entityTriples, {
  domain_id: tripleDomainOrEntitySlugSchema,
  entity_type: tripleDomainOrEntitySlugSchema,
  subject_id: tripleSubjectIdSchema,
  predicate: triplePredicateSchema,
  object_type: z.enum(ENTITY_TRIPLE_OBJECT_TYPES),
  object_num: z.number().finite().nullable(),
  object_json: z.unknown(),
  version: z.number().int().min(1).max(PG_INT32_MAX),
});

const baseEntityTriplesInsertSchema = createInsertSchema(entityTriples, {
  domain_id: tripleDomainOrEntitySlugSchema,
  entity_type: tripleDomainOrEntitySlugSchema,
  subject_id: tripleSubjectIdSchema,
  predicate: triplePredicateSchema,
  object_type: z.enum(ENTITY_TRIPLE_OBJECT_TYPES),
  object_num: z.number().finite().nullable().optional(),
  object_json: z.unknown().optional(),
  version: z.number().int().min(1).max(PG_INT32_MAX).optional(),
});

export const entityTriplesSelectSchema = baseEntityTriplesSelectSchema.superRefine(
  validateEntityTripleDiscriminatedUnion,
);

export const entityTriplesInsertSchema = baseEntityTriplesInsertSchema.superRefine(
  validateEntityTripleDiscriminatedUnion,
);

/**
 * Registry of all Drizzle-Zod select/insert validators keyed by `schema.table`.
 */
export const CONTROL_PLANE_VALIDATORS = {
  'auth.org_department': {
    select: orgDepartmentSelectSchema,
    insert: orgDepartmentInsertSchema,
  },
  'auth.org_user': {
    select: orgUserSelectSchema,
    insert: orgUserInsertSchema,
  },
  'auth.org_sync_cursor': {
    select: orgSyncCursorSelectSchema,
    insert: orgSyncCursorInsertSchema,
  },
  'auth.org_event_dedup': {
    select: orgEventDedupSelectSchema,
    insert: orgEventDedupInsertSchema,
  },
  'auth.auth_security_epoch': {
    select: authSecurityEpochSelectSchema,
    insert: authSecurityEpochInsertSchema,
  },
  'auth.auth_session': {
    select: authSessionSelectSchema,
    insert: authSessionInsertSchema,
  },
  'auth.auth_device_code': {
    select: authDeviceCodeSelectSchema,
    insert: authDeviceCodeInsertSchema,
  },
  'auth.auth_perm_audit_log': {
    select: authPermAuditLogSelectSchema,
    insert: authPermAuditLogInsertSchema,
  },
  'auth.auth_oauth_transaction': {
    select: authOauthTransactionSelectSchema,
    insert: authOauthTransactionInsertSchema,
  },
  'cerbos_policies.policy': {
    select: cerbosPolicySelectSchema,
    insert: cerbosPolicyInsertSchema,
  },
  'cerbos_policies.policy_ancestor': {
    select: cerbosPolicyAncestorSelectSchema,
    insert: cerbosPolicyAncestorInsertSchema,
  },
  'cerbos_policies.policy_revision': {
    select: cerbosPolicyRevisionSelectSchema,
    insert: cerbosPolicyRevisionInsertSchema,
  },
  'cerbos_policies.attr_schema_defs': {
    select: cerbosAttrSchemaDefsSelectSchema,
    insert: cerbosAttrSchemaDefsInsertSchema,
  },
  'control.schema_migrations': {
    select: schemaMigrationsSelectSchema,
    insert: schemaMigrationsInsertSchema,
  },
  'control.etl_field_binding': {
    select: etlFieldBindingSelectSchema,
    insert: etlFieldBindingInsertSchema,
  },
  'control.data_release_pointer': {
    select: dataReleasePointerSelectSchema,
    insert: dataReleasePointerInsertSchema,
  },
  'control.etl_batch_audit': {
    select: etlBatchAuditSelectSchema,
    insert: etlBatchAuditInsertSchema,
  },
  'control.daily_report_archive': {
    select: dailyReportArchiveSelectSchema,
    insert: dailyReportArchiveInsertSchema,
  },
  'control.lake_release_version': {
    select: lakeReleaseVersionSelectSchema,
    insert: lakeReleaseVersionInsertSchema,
  },
  'control.data_release_pointer_history': {
    select: dataReleasePointerHistorySelectSchema,
    insert: dataReleasePointerHistoryInsertSchema,
  },
  'control.permissions_policy_config': {
    select: permissionsPolicyConfigSelectSchema,
    insert: permissionsPolicyConfigInsertSchema,
  },
  'control.saved_views': {
    select: savedViewsSelectSchema,
    insert: savedViewsInsertSchema,
  },
  'control.report_routines': {
    select: reportRoutinesSelectSchema,
    insert: reportRoutinesInsertSchema,
  },
  'control.report_runs': {
    select: reportRunsSelectSchema,
    insert: reportRunsInsertSchema,
  },
  'control.user_role_assignments': {
    select: userRoleAssignmentsSelectSchema,
    insert: userRoleAssignmentsInsertSchema,
  },
  'control.login_allowlist': {
    select: loginAllowlistSelectSchema,
    insert: loginAllowlistInsertSchema,
  },
  'control.report_schedule_leases': {
    select: reportScheduleLeasesSelectSchema,
    insert: reportScheduleLeasesInsertSchema,
  },
  'control.distributed_leases': {
    select: distributedLeasesSelectSchema,
    insert: distributedLeasesInsertSchema,
  },
  'control.event_outbox': {
    select: eventOutboxSelectSchema,
    insert: eventOutboxInsertSchema,
  },
  'control.event_consumer_dedup': {
    select: eventConsumerDedupSelectSchema,
    insert: eventConsumerDedupInsertSchema,
  },
  'control.inbox_items': {
    select: inboxItemsSelectSchema,
    insert: inboxItemsInsertSchema,
  },
  'control.webhook_inbound_endpoints': {
    select: webhookInboundEndpointsSelectSchema,
    insert: webhookInboundEndpointsInsertSchema,
  },
  'control.webhook_outbound_subscriptions': {
    select: webhookOutboundSubscriptionsSelectSchema,
    insert: webhookOutboundSubscriptionsInsertSchema,
  },
  'domain_oltp.entity_triples': {
    select: entityTriplesSelectSchema,
    insert: entityTriplesInsertSchema,
  },
  'domain_oltp.event_outbox': {
    select: domainEventOutboxSelectSchema,
    insert: domainEventOutboxInsertSchema,
  },
} as const;
