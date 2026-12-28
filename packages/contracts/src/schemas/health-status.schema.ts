import { z } from 'zod';
import type { DcdnSlicePathStyle } from '../dcdn.ts';
import type {
  BatchHealthStatus,
  BatchObservabilityFacet,
  BatchQualityGateThresholdSpec,
  DomainMetricExplanationSpec,
  DomainObservabilitySpec,
  ModuleAvailabilityEntry,
  ModuleAvailabilityStatus,
  PlatformOverallStatus,
  PlatformStatusAuditsResponse,
  PlatformStatusResponse,
  PlatformStatusServiceSpec,
  PlatformStatusSignalSource,
  SanitizedBatchAuditSummary,
  SanitizedBatchGateOutcome,
  SanitizedPointerHistoryEntry,
  SanitizedReleaseVersionSummary,
  SanitizedSchedulerRunSummary,
  StatusViewerRole,
  WarmupReceiptSummary,
  WarmupTierTelemetrySummary,
} from '../observability.ts';
import {
  AuthProviderIdSchema,
  BitableDataSourceModeSchema,
  ControlPlaneDriverSchema,
  ObjectStorageDriverSchema,
  type AssertAssignable,
  type AssertTrue,
} from './common.schema.ts';
import {
  BatchAuditStatusSchema,
  BatchGateSeveritySchema,
  BatchGateStageSchema,
  DailyScheduleWindowSpecSchema,
  ReleasePointerActionSchema,
  RollbackDrillReceiptSchema,
  SchedulerLedgerStatusSchema,
} from './control-plane.schema.ts';

export const HealthzResponseSchema = z.object({
  ok: z.literal(true),
  status: z.literal('ok'),
  domainId: z.string(),
  aiEnabled: z.boolean(),
  checkedAt: z.string(),
});

export const ReadyzResponseSchema = z.object({
  ok: z.literal(true),
  domainId: z.string(),
  activeVersion: z.string().nullable(),
  releaseExists: z.boolean(),
  storageBackend: ObjectStorageDriverSchema,
  pointerRevision: z.number().int().nullable(),
});

export const PlatformOverallStatusSchema = z.enum(['operational', 'degraded', 'outage']);
export const ModuleAvailabilityStatusSchema = z.enum([
  'operational',
  'degraded',
  'outage',
  'unknown',
]);
export const BatchHealthStatusSchema = z.enum([
  'healthy',
  'retained_fallback',
  'degraded',
  'running',
  'uninitialized',
]);
export const StatusViewerRoleSchema = z.enum(['anonymous', 'authenticated', 'platform_admin']);
export const PlatformStatusSignalSourceSchema = z.enum([
  'api',
  'batch',
  'release',
  'warmup',
  'auth',
]);
export const DcdnSlicePathStyleSchema = z.enum(['version_prefix', 'domain_first']);

export const PlatformStatusServiceSpecSchema = z.object({
  id: z.string(),
  nameZh: z.string(),
  nameEn: z.string(),
  detailZh: z.string(),
  detailEn: z.string(),
  signalSource: PlatformStatusSignalSourceSchema,
  slaTargetMs: z.number().optional(),
  baseLatencyMs: z.number().optional(),
  spread: z.number().optional(),
});

export const ModuleAvailabilityEntrySchema = z.object({
  id: z.string(),
  nameZh: z.string(),
  nameEn: z.string(),
  detailZh: z.string(),
  detailEn: z.string(),
  status: ModuleAvailabilityStatusSchema,
  signalSource: PlatformStatusSignalSourceSchema.optional(),
  checkedAt: z.string(),
  uptimePercent: z.number().optional(),
  history: z.array(ModuleAvailabilityStatusSchema).optional(),
});

export const DomainMetricExplanationSpecSchema = z.object({
  id: z.string(),
  titleZh: z.string(),
  titleEn: z.string(),
  descriptionZh: z.string(),
  descriptionEn: z.string(),
  thresholdLabelZh: z.string(),
  thresholdLabelEn: z.string(),
});

export const BatchQualityGateThresholdSpecSchema = z.object({
  id: z.string(),
  labelZh: z.string(),
  labelEn: z.string(),
  metric: z.string(),
  comparator: z.enum(['<=', '>=', '<', '>', '==']),
  value: z.number(),
  unit: z.string().optional(),
});

export const BatchObservabilityFacetSchema = z.object({
  rollbackSlaMs: z.number().optional(),
  batchWindow: z.string().optional(),
  killSwitchSlaMinutes: z.number().optional(),
  qualityGateThresholds: z.array(BatchQualityGateThresholdSpecSchema).optional(),
  gate3MaxDropRatio: z.number().optional(),
  gate3MaxSpikeMultiplier: z.number().optional(),
  gate4MinMappingRate: z.number().optional(),
  gate5MaxTolerance: z.number().optional(),
});

export const DomainObservabilitySpecSchema = z.object({
  schemaVersion: z.literal(1),
  services: z.array(PlatformStatusServiceSpecSchema),
  metricExplanations: z.array(DomainMetricExplanationSpecSchema).optional(),
  alertThresholds: BatchObservabilityFacetSchema.optional(),
  batch: BatchObservabilityFacetSchema.optional(),
});

export const SanitizedBatchGateOutcomeSchema = z.object({
  gateName: z.string(),
  stage: BatchGateStageSchema,
  severity: BatchGateSeveritySchema,
  passed: z.boolean(),
  detail: z.string(),
  metrics: z.record(z.string(), z.union([z.number(), z.string(), z.boolean(), z.null()])),
});

export const SanitizedBatchAuditSummarySchema = z.object({
  batchId: z.string(),
  status: BatchAuditStatusSchema,
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  dataVersion: z.string().nullable(),
  isSynthetic: z.boolean(),
  sourceMode: BitableDataSourceModeSchema.nullable(),
  dryRun: z.boolean(),
  gatesPassed: z.boolean(),
  blockedStage: z.string().nullable(),
  retainedVersion: z.string().nullable(),
  fallbackToRetained: z.boolean(),
  rowCounts: z.record(z.string(), z.number()),
  gates: z.array(SanitizedBatchGateOutcomeSchema),
});

export const SanitizedSchedulerRunSummarySchema = z.object({
  runId: z.string(),
  bizDate: z.string(),
  windowId: z.string(),
  status: SchedulerLedgerStatusSchema,
  dataVersion: z.string().nullable(),
  activeVersionAfter: z.string().nullable(),
  reportsDispatched: z.boolean(),
  fallbackToRetained: z.boolean(),
  blockedStage: z.string().nullable(),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
});

export const SanitizedReleaseVersionSummarySchema = z.object({
  dataVersion: z.string(),
  publishedAt: z.string(),
  verifiedAt: z.string(),
  artifactCount: z.number().int().min(0),
  totalByteSize: z.number().int().min(0),
  storageBackend: ObjectStorageDriverSchema,
  isSynthetic: z.boolean(),
  sourceMode: BitableDataSourceModeSchema,
  manifestSha256: z.string(),
  isActive: z.boolean(),
});

export const SanitizedPointerHistoryEntrySchema = z.object({
  historyId: z.number().int(),
  action: ReleasePointerActionSchema,
  fromVersion: z.string().nullable(),
  toVersion: z.string(),
  pointerRevision: z.number().int(),
  actorScope: z.enum(['system', 'admin']),
  reason: z.string(),
  switchedAt: z.string(),
});

export const WarmupTierTelemetrySummarySchema = z.object({
  tier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  planned: z.number().int().min(0),
  succeeded: z.number().int().min(0),
  failed: z.number().int().min(0),
  skipped: z.number().int().min(0),
  durationMs: z.number().min(0),
});

export const WarmupReceiptSummarySchema = z.object({
  dataVersion: z.string(),
  ok: z.boolean(),
  dryRun: z.boolean(),
  skippedDuplicate: z.boolean(),
  edgeRegions: z.array(z.string()),
  totalPlanned: z.number().int().min(0),
  totalSucceeded: z.number().int().min(0),
  totalFailed: z.number().int().min(0),
  totalSkipped: z.number().int().min(0),
  durationMs: z.number().min(0),
  completedAt: z.string().nullable(),
  tierSummaries: z.array(WarmupTierTelemetrySummarySchema),
});

export const PlatformStatusResponseSchema = z.object({
  ok: z.literal(true),
  schemaVersion: z.literal(1),
  domainId: z.string(),
  generatedAt: z.string(),
  checkedAt: z.string().optional(),
  overallStatus: PlatformOverallStatusSchema,
  modules: z.array(ModuleAvailabilityEntrySchema).optional(),
  batchHealth: z.object({
    window: DailyScheduleWindowSpecSchema,
    status: BatchHealthStatusSchema,
    retainedFallbackActive: z.boolean(),
    latestBatch: SanitizedBatchAuditSummarySchema.nullable(),
    latestSchedulerRun: SanitizedSchedulerRunSummarySchema.nullable(),
    recentBatches: z.array(SanitizedBatchAuditSummarySchema),
  }),
  releasePointer: z.object({
    releaseExists: z.boolean(),
    storageBackend: ObjectStorageDriverSchema,
    activeVersion: z.string().nullable(),
    previousVersion: z.string().nullable(),
    pointerRevision: z.number().int().nullable(),
    switchedAt: z.string().nullable(),
    isSynthetic: z.boolean().nullable(),
    sourceMode: BitableDataSourceModeSchema.nullable(),
    manifestSha256: z.string().nullable(),
    artifactCount: z.number().int().min(0),
    availableVersions: z.array(SanitizedReleaseVersionSummarySchema),
    recentHistory: z.array(SanitizedPointerHistoryEntrySchema),
    latestRollbackDrill: RollbackDrillReceiptSchema.nullable(),
  }),
  warmupTelemetry: z.object({
    dcdnEnabled: z.boolean(),
    edgeSlicePathStyle: DcdnSlicePathStyleSchema,
    enforceActiveVersion: z.boolean(),
    latestReceipt: WarmupReceiptSummarySchema.nullable(),
    edgeSignatureMetrics: z.object({
      totalRequests: z.number().int().min(0),
      allowedRequests: z.number().int().min(0),
      deniedRequests: z.number().int().min(0),
    }),
  }),
  controlPlaneHealth: z.object({
    status: z.enum(['ok', 'kill_switch_active']),
    securityEpoch: z.number().int(),
    policyRevision: z.number().int(),
    killSwitchActive: z.boolean(),
    mcpEnabled: z.boolean(),
    updatedAt: z.string(),
    authProvider: AuthProviderIdSchema,
    controlPlaneDriver: ControlPlaneDriverSchema,
  }),
  diagnostics: z.object({
    uptimeSeconds: z.number().int().min(0),
    syntheticDataOnly: z.boolean(),
    redactedSecrets: z.literal(true),
    viewerRole: StatusViewerRoleSchema,
    canTriggerRollback: z.boolean(),
  }),
  domainObservability: DomainObservabilitySpecSchema.optional(),
});

export const PlatformStatusAuditsQuerySchema = z.object({
  limit: z
    .string()
    .trim()
    .regex(/^\d+$/, 'limit must be an integer between 1 and 100')
    .transform((v) => Number(v))
    .refine((n) => Number.isInteger(n) && n >= 1 && n <= 100, 'limit must be between 1 and 100')
    .optional(),
  status: BatchAuditStatusSchema.optional(),
  gate: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._-]{1,64}$/, 'gate must be a valid gate identifier')
    .optional(),
});

export const PlatformStatusAuditsResponseSchema = z.object({
  ok: z.literal(true),
  domainId: z.string(),
  activeVersion: z.string().nullable(),
  retainedFallbackActive: z.boolean(),
  totalReturned: z.number().int().min(0),
  audits: z.array(SanitizedBatchAuditSummarySchema),
});

export type HealthStatusSchemaTypeAssertions = [
  AssertTrue<AssertAssignable<z.infer<typeof PlatformOverallStatusSchema>, PlatformOverallStatus>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof ModuleAvailabilityStatusSchema>, ModuleAvailabilityStatus>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof BatchHealthStatusSchema>, BatchHealthStatus>>,
  AssertTrue<AssertAssignable<z.infer<typeof StatusViewerRoleSchema>, StatusViewerRole>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof PlatformStatusSignalSourceSchema>, PlatformStatusSignalSource>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof DcdnSlicePathStyleSchema>, DcdnSlicePathStyle>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof PlatformStatusServiceSpecSchema>, PlatformStatusServiceSpec>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof ModuleAvailabilityEntrySchema>, ModuleAvailabilityEntry>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof DomainMetricExplanationSpecSchema>, DomainMetricExplanationSpec>
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof BatchQualityGateThresholdSpecSchema>,
      BatchQualityGateThresholdSpec
    >
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof BatchObservabilityFacetSchema>, BatchObservabilityFacet>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof DomainObservabilitySpecSchema>, DomainObservabilitySpec>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof SanitizedBatchGateOutcomeSchema>, SanitizedBatchGateOutcome>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof SanitizedBatchAuditSummarySchema>, SanitizedBatchAuditSummary>
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof SanitizedSchedulerRunSummarySchema>,
      SanitizedSchedulerRunSummary
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof SanitizedReleaseVersionSummarySchema>,
      SanitizedReleaseVersionSummary
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof SanitizedPointerHistoryEntrySchema>,
      SanitizedPointerHistoryEntry
    >
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof WarmupTierTelemetrySummarySchema>, WarmupTierTelemetrySummary>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof WarmupReceiptSummarySchema>, WarmupReceiptSummary>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof PlatformStatusResponseSchema>, PlatformStatusResponse>
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof PlatformStatusAuditsResponseSchema>,
      PlatformStatusAuditsResponse
    >
  >,
];
