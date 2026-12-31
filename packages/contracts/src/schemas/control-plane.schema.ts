import { z } from 'zod';
import type {
  AdminAuditLogsResponse,
  AdminBatchAuditsResponse,
  AdminReleasePointerStatusResponse,
  AdminSchedulerStatusResponse,
  AdminSecurityEpochResponse,
  BatchGateSeverity,
  BatchGateStage,
  BumpSecurityEpochRequest,
  ControlReleasePointerRecord,
  DailyReportFileEntry,
  DailyScheduleWindowSpec,
  EtlBatchAuditRecord,
  KillSwitchRequest,
  KillSwitchResponse,
  LakeReleaseVersionRecord,
  PermAuditChannel,
  PermAuditDecision,
  PermAuditLogRecord,
  ReleasePointerAction,
  ReleasePointerHistoryRecord,
  ReportScope,
  SchedulerLedgerRecord,
  SchedulerLedgerStatus,
  SecurityEpochBumpResponse,
  SecurityEpochState,
} from '../control-plane.ts';
import type {
  RollbackDrillReceipt,
  RollbackDrillRequest,
  RollbackDrillResponse,
} from '../observability.ts';
import {
  BitableDataSourceModeSchema,
  ObjectStorageDriverSchema,
  type AssertAssignable,
  type AssertTrue,
} from './common.schema.ts';

export const ReleasePointerActionSchema = z.enum(['PROMOTE', 'ROLLBACK', 'BOOTSTRAP']);
export const BatchGateStageSchema = z.enum(['pre_transform', 'post_transform']);
export const BatchGateSeveritySchema = z.enum(['blocking', 'warning']);
export const BatchAuditStatusSchema = z.enum(['RUNNING', 'PASSED', 'FAILED', 'ROLLED_BACK']);
export const SchedulerLedgerStatusSchema = z.enum(['RUNNING', 'SUCCEEDED', 'BLOCKED', 'FAILED']);
export const ReportScopeSchema = z.enum(['executive', 'department']);
export const PermAuditChannelSchema = z.enum([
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
]);
export const PermAuditDecisionSchema = z.enum(['ALLOW', 'DENY', 'PURGE']);

export const SecurityEpochStateSchema = z.object({
  globalEpoch: z.number().int(),
  mcpEnabled: z.boolean(),
  killSwitchActive: z.boolean(),
  policyRevision: z.number().int(),
  sessionRevision: z.number().int().optional(),
  orgRevision: z.number().int().optional(),
  triggeredBy: z.string().nullable(),
  reason: z.string().nullable(),
  updatedAt: z.string(),
});

export const ControlReleasePointerRecordSchema = z.object({
  domainId: z.string(),
  activeVersion: z.string(),
  previousVersion: z.string().nullable(),
  manifestPath: z.string(),
  switchedBy: z.string(),
  switchedAt: z.string(),
  manifestSha256: z.string().nullable().optional(),
  storageBackend: ObjectStorageDriverSchema.optional(),
  storageBucket: z.string().nullable().optional(),
  storagePrefix: z.string().optional(),
  isSynthetic: z.boolean().optional(),
  sourceMode: BitableDataSourceModeSchema.optional(),
  pointerRevision: z.number().int().optional(),
  batchId: z.string().nullable().optional(),
});

export const LakeReleaseVersionRecordSchema = z.object({
  domainId: z.string(),
  dataVersion: z.string(),
  manifestPath: z.string(),
  manifestSha256: z.string(),
  artifactCount: z.number().int().min(0),
  totalByteSize: z.number().int().min(0),
  storageBackend: ObjectStorageDriverSchema,
  storageBucket: z.string().nullable(),
  storagePrefix: z.string(),
  isSynthetic: z.boolean(),
  sourceMode: BitableDataSourceModeSchema,
  manifestJson: z.record(z.string(), z.unknown()),
  publishedBy: z.string(),
  publishedAt: z.string(),
  verifiedAt: z.string(),
});

export const ReleasePointerHistoryRecordSchema = z.object({
  historyId: z.number().int(),
  domainId: z.string(),
  action: ReleasePointerActionSchema,
  fromVersion: z.string().nullable(),
  toVersion: z.string(),
  manifestPath: z.string(),
  manifestSha256: z.string().nullable(),
  pointerRevision: z.number().int(),
  switchedBy: z.string(),
  reason: z.string(),
  switchedAt: z.string(),
});

export const EtlBatchAuditRecordSchema = z.object({
  batchId: z.string(),
  domainId: z.string(),
  status: BatchAuditStatusSchema,
  gateSummary: z.record(z.string(), z.unknown()),
  rowCounts: z.record(z.string(), z.number()),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
});

export const AdminReleasePointerStatusResponseSchema = z.object({
  ok: z.literal(true),
  domainId: z.string(),
  storageBackend: ObjectStorageDriverSchema,
  pointer: ControlReleasePointerRecordSchema.nullable(),
  activeManifest: z.record(z.string(), z.unknown()).nullable(),
  versions: z.array(LakeReleaseVersionRecordSchema),
  history: z.array(ReleasePointerHistoryRecordSchema),
  latestBatchAudit: EtlBatchAuditRecordSchema.nullable().optional(),
});

export const AdminBatchAuditsQuerySchema = z.object({
  limit: z
    .string()
    .trim()
    .regex(/^\d+$/, 'limit must be an integer between 1 and 200')
    .transform((v) => Number(v))
    .refine((n) => Number.isInteger(n) && n >= 1 && n <= 200, 'limit must be between 1 and 200')
    .optional(),
  status: BatchAuditStatusSchema.optional(),
});

export const AdminBatchAuditsResponseSchema = z.object({
  ok: z.literal(true),
  domainId: z.string(),
  activeVersion: z.string().nullable(),
  retainedFallbackActive: z.boolean(),
  latest: EtlBatchAuditRecordSchema.nullable(),
  audits: z.array(EtlBatchAuditRecordSchema),
});

export const DailyScheduleWindowSpecSchema = z.object({
  windowId: z.string(),
  timezone: z.string(),
  batchStartHhmm: z.string(),
  reportDispatchHhmm: z.string(),
});

export const SchedulerLedgerRecordSchema = z.object({
  idempotencyKey: z.string(),
  domainId: z.string(),
  bizDate: z.string(),
  windowId: z.string(),
  runId: z.string(),
  batchId: z.string().nullable(),
  dataVersion: z.string().nullable(),
  activeVersionAfter: z.string().nullable(),
  status: SchedulerLedgerStatusSchema,
  reportsDispatched: z.boolean(),
  reportTargetsSent: z.array(z.string()),
  reportTargetsFailed: z.array(z.string()),
  fallbackToRetained: z.boolean(),
  blockedStage: z.string().nullable(),
  error: z.string().nullable(),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
});

export const DailyReportFileEntrySchema = z.object({
  domainId: z.string(),
  reportDate: z.string(),
  targetKey: z.string(),
  reportScope: ReportScopeSchema,
  reportType: z.enum(['DAILY', 'MTD']),
  dataVersion: z.string(),
  dataCutoffDate: z.string(),
  isFallbackYesterday: z.boolean(),
  isSynthetic: z.boolean(),
  title: z.string(),
  summary: z.record(z.string(), z.unknown()),
  renderedZh: z.string(),
  renderedEn: z.string(),
  createdAt: z.string(),
});

export const AdminSchedulerStatusQuerySchema = z.object({
  limit: z
    .string()
    .trim()
    .regex(/^\d+$/, 'limit must be an integer between 1 and 100')
    .transform((v) => Number(v))
    .refine((n) => Number.isInteger(n) && n >= 1 && n <= 100, 'limit must be between 1 and 100')
    .optional(),
  reportDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'reportDate must be a valid YYYY-MM-DD date')
    .optional(),
});

export const AdminSchedulerStatusResponseSchema = z.object({
  ok: z.literal(true),
  domainId: z.string(),
  window: DailyScheduleWindowSpecSchema,
  activeVersion: z.string().nullable(),
  latestRun: SchedulerLedgerRecordSchema.nullable(),
  runs: z.array(SchedulerLedgerRecordSchema),
  availableReportDates: z.array(z.string()),
  selectedReportDate: z.string().nullable(),
  reports: z.array(DailyReportFileEntrySchema),
});

export const ReleasePointerRollbackRequestSchema = z.object({
  targetVersion: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/, 'targetVersion contains invalid characters')
    .optional(),
  reason: z.string().trim().max(512).optional(),
  verifyBytes: z.boolean().optional(),
  dryRun: z.boolean().optional(),
});

export const ReleasePointerRollbackResponseSchema = z.object({
  ok: z.literal(true),
  pointer: ControlReleasePointerRecordSchema,
  elapsedMs: z.number(),
  slaMs: z.number(),
  withinSla: z.boolean(),
  dryRun: z.boolean(),
});

export const RollbackDrillRequestSchema = z.object({
  targetVersion: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/, 'targetVersion contains invalid characters')
    .optional(),
  dryRun: z.boolean().optional(),
  reason: z.string().trim().max(512).optional(),
  verifyBytes: z.boolean().optional(),
  slaMs: z.number().finite().min(10).max(60_000).optional(),
});

export const RollbackDrillReceiptSchema = z.object({
  drillId: z.string(),
  domainId: z.string(),
  ok: z.boolean(),
  dryRun: z.boolean(),
  mutated: z.boolean(),
  fromVersion: z.string(),
  toVersion: z.string(),
  activeVersionAfter: z.string(),
  previousVersionAfter: z.string().nullable(),
  pointerRevisionAfter: z.number().int().nullable(),
  elapsedMs: z.number(),
  slaMs: z.number(),
  withinSla: z.boolean(),
  immutableArtifactsIntact: z.boolean(),
  fromManifestSha256: z.string().nullable(),
  toManifestSha256: z.string().nullable(),
  verifiedArtifacts: z.number().int().min(0),
  reason: z.string(),
  executedAt: z.string(),
  actorScope: z.enum(['system', 'admin']),
});

export const RollbackDrillResponseSchema = z.object({
  ok: z.literal(true),
  drill: RollbackDrillReceiptSchema,
});

export const KillSwitchRequestSchema = z.object({
  action: z.enum(['trigger', 'clear']),
  reason: z.string().trim().min(1).max(512),
  confirm: z.boolean(),
  disableMcp: z.boolean().optional(),
  enableMcp: z.boolean().optional(),
});

export const KillSwitchResponseSchema = z.object({
  ok: z.literal(true),
  securityEpoch: z.number().int(),
  killSwitchActive: z.boolean(),
  mcpEnabled: z.boolean(),
  policyRevision: z.number().int(),
  revokedSessions: z.number().int().min(0),
});

export const BumpSecurityEpochRequestSchema = z.object({
  reason: z.string().trim().min(1).max(512),
  confirm: z.boolean(),
});

export const AdminSecurityEpochResponseSchema = z.object({
  ok: z.literal(true),
  securityEpoch: z.number().int(),
  globalEpoch: z.number().int(),
  killSwitchActive: z.boolean(),
  mcpEnabled: z.boolean(),
  policyRevision: z.number().int(),
  triggeredBy: z.string().nullable(),
  reason: z.string().nullable(),
  updatedAt: z.string(),
});

export const SecurityEpochBumpResponseSchema = z.object({
  ok: z.literal(true),
  securityEpoch: z.number().int(),
  globalEpoch: z.number().int(),
  killSwitchActive: z.boolean(),
  mcpEnabled: z.boolean(),
  policyRevision: z.number().int(),
  revokedSessions: z.number().int().min(0),
  expiredDeviceCodes: z.number().int().min(0),
});

export const PermAuditLogRecordSchema = z.object({
  auditId: z.number().int(),
  occurredAt: z.string(),
  actorUserId: z.string().nullable(),
  targetUserId: z.string().nullable(),
  eventAction: z.string(),
  channel: PermAuditChannelSchema,
  resourceKind: z.string().nullable(),
  permHash: z.string().nullable(),
  decision: PermAuditDecisionSchema,
  detail: z.record(z.string(), z.unknown()),
});

export const AdminAuditLogsResponseSchema = z.object({
  ok: z.literal(true),
  entries: z.array(PermAuditLogRecordSchema),
});

export type ControlPlaneSchemaTypeAssertions = [
  AssertTrue<AssertAssignable<z.infer<typeof ReleasePointerActionSchema>, ReleasePointerAction>>,
  AssertTrue<AssertAssignable<z.infer<typeof BatchGateStageSchema>, BatchGateStage>>,
  AssertTrue<AssertAssignable<z.infer<typeof BatchGateSeveritySchema>, BatchGateSeverity>>,
  AssertTrue<AssertAssignable<z.infer<typeof SchedulerLedgerStatusSchema>, SchedulerLedgerStatus>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportScopeSchema>, ReportScope>>,
  AssertTrue<AssertAssignable<z.infer<typeof PermAuditChannelSchema>, PermAuditChannel>>,
  AssertTrue<AssertAssignable<z.infer<typeof PermAuditDecisionSchema>, PermAuditDecision>>,
  AssertTrue<AssertAssignable<z.infer<typeof SecurityEpochStateSchema>, SecurityEpochState>>,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof ControlReleasePointerRecordSchema>,
      ControlReleasePointerRecord
    >
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof LakeReleaseVersionRecordSchema>, LakeReleaseVersionRecord>
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof ReleasePointerHistoryRecordSchema>,
      ReleasePointerHistoryRecord
    >
  >,
  AssertTrue<AssertAssignable<z.infer<typeof EtlBatchAuditRecordSchema>, EtlBatchAuditRecord>>,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof AdminReleasePointerStatusResponseSchema>,
      AdminReleasePointerStatusResponse
    >
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof AdminBatchAuditsResponseSchema>, AdminBatchAuditsResponse>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof DailyScheduleWindowSpecSchema>, DailyScheduleWindowSpec>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof SchedulerLedgerRecordSchema>, SchedulerLedgerRecord>>,
  AssertTrue<AssertAssignable<z.infer<typeof DailyReportFileEntrySchema>, DailyReportFileEntry>>,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof AdminSchedulerStatusResponseSchema>,
      AdminSchedulerStatusResponse
    >
  >,
  AssertTrue<AssertAssignable<z.infer<typeof RollbackDrillRequestSchema>, RollbackDrillRequest>>,
  AssertTrue<AssertAssignable<z.infer<typeof RollbackDrillReceiptSchema>, RollbackDrillReceipt>>,
  AssertTrue<AssertAssignable<z.infer<typeof RollbackDrillResponseSchema>, RollbackDrillResponse>>,
  AssertTrue<AssertAssignable<z.infer<typeof KillSwitchRequestSchema>, KillSwitchRequest>>,
  AssertTrue<AssertAssignable<z.infer<typeof KillSwitchResponseSchema>, KillSwitchResponse>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof BumpSecurityEpochRequestSchema>, BumpSecurityEpochRequest>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof AdminSecurityEpochResponseSchema>, AdminSecurityEpochResponse>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof SecurityEpochBumpResponseSchema>, SecurityEpochBumpResponse>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof PermAuditLogRecordSchema>, PermAuditLogRecord>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof AdminAuditLogsResponseSchema>, AdminAuditLogsResponse>
  >,
];
