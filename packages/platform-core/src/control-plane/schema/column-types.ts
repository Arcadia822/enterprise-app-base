import { customType } from 'drizzle-orm/pg-core';

/**
 * PostgreSQL `BYTEA` custom column definition for Drizzle ORM.
 * Uses `Uint8Array` (which includes Node.js `Buffer`) for strictly server-side binary payloads.
 */
export const bytea = customType<{
  data: Uint8Array;
  driverData: Buffer | Uint8Array;
}>({
  dataType() {
    return 'bytea';
  },
  toDriver(value: Uint8Array): Buffer {
    return Buffer.isBuffer(value) ? value : Buffer.from(value);
  },
  fromDriver(value: Buffer | Uint8Array): Uint8Array {
    return value instanceof Uint8Array ? value : Uint8Array.from(value);
  },
});

export const ORG_USER_STATUSES = ['active', 'inactive'] as const;
export type OrgUserStatus = (typeof ORG_USER_STATUSES)[number];

export const AUTH_CLIENT_TYPES = ['WEB', 'MCP'] as const;
export type AuthSessionClientType = (typeof AUTH_CLIENT_TYPES)[number];

export const AUTH_SESSION_STATUSES = ['active', 'revoked'] as const;
export type AuthSessionStatus = (typeof AUTH_SESSION_STATUSES)[number];

export const AUTH_DEVICE_CODE_STATUSES = [
  'PENDING',
  'APPROVED',
  'DENIED',
  'CONSUMED',
  'EXPIRED',
] as const;
export type AuthDeviceCodeStatus = (typeof AUTH_DEVICE_CODE_STATUSES)[number];

export const PERM_AUDIT_CHANNELS = [
  'WEB',
  'MCP',
  'AI_SIDEBAR',
  'REPORT_JOB',
  'ADMIN_API',
  'ORG_SYNC',
  'WORKFLOW',
  'WEBHOOK',
  'SERVICE_ACCOUNT',
  'AUTOMATION',
] as const;
export type PermAuditLogChannel = (typeof PERM_AUDIT_CHANNELS)[number];

export const PERM_AUDIT_DECISIONS = ['ALLOW', 'DENY', 'PURGE'] as const;
export type PermAuditLogDecision = (typeof PERM_AUDIT_DECISIONS)[number];

export const CERBOS_POLICY_REVISION_ACTIONS = ['INSERT', 'UPDATE', 'DELETE'] as const;
export type CerbosPolicyRevisionAction = (typeof CERBOS_POLICY_REVISION_ACTIONS)[number];

export const ETL_FIELD_CONTRACTS = ['CRITICAL', 'OPTIONAL'] as const;
export type EtlFieldContract = (typeof ETL_FIELD_CONTRACTS)[number];

export const ETL_BATCH_AUDIT_STATUSES = ['RUNNING', 'PASSED', 'FAILED', 'ROLLED_BACK'] as const;
export type EtlBatchAuditStatus = (typeof ETL_BATCH_AUDIT_STATUSES)[number];

export const DAILY_REPORT_TYPES = ['DAILY', 'MTD'] as const;
export type DailyReportType = (typeof DAILY_REPORT_TYPES)[number];

export const RELEASE_POINTER_ACTIONS = ['PROMOTE', 'ROLLBACK', 'BOOTSTRAP'] as const;
export type ReleasePointerHistoryAction = (typeof RELEASE_POINTER_ACTIONS)[number];

export const REPORT_RUN_TRIGGER_KINDS = ['manual', 'schedule'] as const;
export type ReportRunTriggerKind = (typeof REPORT_RUN_TRIGGER_KINDS)[number];

export const REPORT_RUN_STATUSES = ['success', 'failed', 'skipped'] as const;
export type ReportRunStatusValue = (typeof REPORT_RUN_STATUSES)[number];

export const REPORT_RUN_AI_MODES = ['llm', 'structured_fallback'] as const;
export type ReportRunAiModeValue = (typeof REPORT_RUN_AI_MODES)[number];

export const LOGIN_ALLOWLIST_ENTRY_TYPES = ['user_id', 'email', 'dept_id'] as const;
export type LoginAllowlistEntryTypeValue = (typeof LOGIN_ALLOWLIST_ENTRY_TYPES)[number];

export const REPORT_SCHEDULE_LEASE_STATUSES = ['acquired', 'completed', 'failed'] as const;
export type ReportScheduleLeaseStatusValue = (typeof REPORT_SCHEDULE_LEASE_STATUSES)[number];

export const ENTITY_TRIPLE_OBJECT_TYPES = ['text', 'num', 'bool', 'json', 'ref'] as const;
export type EntityTripleObjectType = (typeof ENTITY_TRIPLE_OBJECT_TYPES)[number];

export const EVENT_OUTBOX_STATUSES = [
  'pending',
  'processing',
  'dispatched',
  'dead_letter',
] as const;
export type EventOutboxStatusValue = (typeof EVENT_OUTBOX_STATUSES)[number];

export const INBOX_ITEM_SEVERITIES = ['info', 'success', 'warning', 'error'] as const;
export type InboxItemSeverityValue = (typeof INBOX_ITEM_SEVERITIES)[number];

export const INBOX_ITEM_STATUSES = ['unread', 'read', 'archived'] as const;
export type InboxItemStatusValue = (typeof INBOX_ITEM_STATUSES)[number];

export const WEBHOOK_INBOUND_AUTH_MODES = ['hmac_sha256', 'bearer'] as const;
export type WebhookInboundAuthModeValue = (typeof WEBHOOK_INBOUND_AUTH_MODES)[number];
