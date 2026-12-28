import { z } from 'zod';
import type {
  ReportBilingualText,
  ReportDataSnapshot,
  ReportDeliveryChannelDescriptor,
  ReportDeliveryChannelsResponse,
  ReportDeliveryResult,
  ReportDeliveryStatus,
  ReportFallbackNotice,
  ReportRoutineDeleteResponse,
  ReportRoutineFrequency,
  ReportRoutineMutateResponse,
  ReportRoutineRecord,
  ReportRoutineRunResponse,
  ReportRoutineSchedule,
  ReportRoutinesListResponse,
  ReportRunAiMode,
  ReportRunAnalysis,
  ReportRunDetailResponse,
  ReportRunRecord,
  ReportRunsListResponse,
  ReportRunStatus,
  ReportRunTrigger,
  ReportSnapshotColumn,
  ReportSnapshotMetric,
  ReportSnapshotSection,
  ReportTickItemResult,
  ReportTickItemStatus,
  ReportTickSummary,
  UpsertReportRoutineInput,
} from '../reports.ts';
import {
  BilingualTextSchema,
  type AssertAssignable,
  type AssertTrue,
} from './common.schema.ts';

export const REPORT_ROUTINE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

export const ReportRoutineFrequencySchema = z.enum(['hourly', 'daily', 'weekdays', 'weekly']);
export const ReportRunStatusSchema = z.enum(['success', 'failed', 'skipped']);
export const ReportRunAiModeSchema = z.enum(['llm', 'structured_fallback']);
export const ReportRunTriggerSchema = z.enum(['manual', 'schedule']);
export const ReportDeliveryStatusSchema = z.enum(['delivered', 'skipped', 'failed']);
export const ReportTickItemStatusSchema = z.enum([
  'succeeded',
  'failed',
  'skipped_already_leased',
  'skipped_unauthorized',
  'deleted',
]);

export const ReportRoutineScheduleSchema = z.object({
  frequency: ReportRoutineFrequencySchema,
  time: z.string().regex(/^\d{2}:\d{2}$/, 'Schedule time must be in HH:MM format'),
  day: z.number().int().min(0).max(6).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
});

export const ReportRoutineRecordSchema = z.object({
  id: z.string(),
  domainId: z.string(),
  ownerUserId: z.string(),
  name: z.string(),
  instruction: z.string(),
  schedule: ReportRoutineScheduleSchema,
  sources: z.array(z.string()),
  destination: z.string(),
  model: z.string(),
  enabled: z.boolean(),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const ReportRoutineMutateBodySchema = z.object({
  id: z.string().trim().regex(REPORT_ROUTINE_ID_PATTERN, 'Invalid routine ID format').optional(),
  name: z.string().trim().min(1).max(120),
  instruction: z.string().trim().min(1).max(4000),
  schedule: ReportRoutineScheduleSchema,
  sources: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  destination: z.string().trim().min(1).max(512).optional(),
  model: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  nextRunAt: z.string().nullable().optional(),
});

export const UpsertReportRoutineInputSchema = z.object({
  id: z.string().trim().regex(REPORT_ROUTINE_ID_PATTERN, 'Invalid routine ID format'),
  domainId: z.string().min(1),
  ownerUserId: z.string().min(1),
  name: z.string().trim().min(1).max(120),
  instruction: z.string().trim().min(1).max(4000),
  schedule: ReportRoutineScheduleSchema,
  sources: z.array(z.string().trim().min(1).max(64)).max(20),
  destination: z.string().trim().min(1).max(512),
  model: z.string().trim().min(1).max(120),
  enabled: z.boolean(),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable().optional(),
});

export const ReportSnapshotMetricSchema = z.object({
  key: z.string(),
  label: BilingualTextSchema,
  value: z.union([z.number(), z.string(), z.null()]),
  formattedValue: z.string(),
  unit: z.string().optional(),
  tone: z.enum(['neutral', 'positive', 'warning', 'danger']).optional(),
  detail: z.string().optional(),
});

export const ReportSnapshotColumnSchema = z.object({
  key: z.string(),
  label: BilingualTextSchema,
  align: z.enum(['left', 'right']).optional(),
});

export const ReportSnapshotSectionSchema = z.object({
  key: z.string(),
  title: BilingualTextSchema,
  columns: z.array(ReportSnapshotColumnSchema),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
});

export const ReportDataSnapshotSchema = z.object({
  domainId: z.string(),
  dataVersion: z.string(),
  publishedAt: z.string().nullable(),
  capturedAt: z.string(),
  scopeSummary: BilingualTextSchema,
  sourcesQueried: z.array(z.string()),
  rowCounts: z.record(z.string(), z.number()),
  metrics: z.array(ReportSnapshotMetricSchema),
  sections: z.array(ReportSnapshotSectionSchema),
  notes: z.array(z.string()).optional(),
});

export const ReportFallbackNoticeSchema = z.object({
  zh: z.string(),
  en: z.string(),
  envVars: z.array(z.string()),
});

export const ReportRunAnalysisSchema = z.object({
  title: z.string(),
  summary: z.string(),
  markdown: z.string(),
  highlights: z.array(z.string()),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  aiMode: ReportRunAiModeSchema,
  fallbackNotice: ReportFallbackNoticeSchema.optional(),
});

export const ReportDeliveryResultSchema = z.object({
  channel: z.string(),
  status: ReportDeliveryStatusSchema,
  deliveredAt: z.string(),
  statusCode: z.number().int().optional(),
  messageId: z.string().nullable().optional(),
  endpointSanitized: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const ReportRunRecordSchema = z.object({
  runId: z.string(),
  routineId: z.string(),
  domainId: z.string(),
  ownerUserId: z.string(),
  trigger: ReportRunTriggerSchema,
  status: ReportRunStatusSchema,
  summary: z.string(),
  snapshot: ReportDataSnapshotSchema.nullable(),
  analysis: ReportRunAnalysisSchema.nullable(),
  delivery: ReportDeliveryResultSchema.nullable().optional(),
  aiMode: ReportRunAiModeSchema,
  model: z.string().nullable(),
  startedAt: z.string(),
  completedAt: z.string(),
  durationMs: z.number().min(0),
  error: z.string().nullable(),
});

export const ReportDeliveryChannelDescriptorSchema = z.object({
  id: z.string(),
  displayName: z.string().optional(),
});

export const ReportDeliveryChannelsResponseSchema = z.object({
  ok: z.literal(true),
  channels: z.array(ReportDeliveryChannelDescriptorSchema),
});

export const ReportRoutinesListResponseSchema = z.object({
  ok: z.literal(true),
  routines: z.array(ReportRoutineRecordSchema),
  deliveryChannels: z.array(ReportDeliveryChannelDescriptorSchema).optional(),
});

export const ReportRoutineMutateResponseSchema = z.object({
  ok: z.literal(true),
  routine: ReportRoutineRecordSchema,
});

export const ReportRoutineDeleteResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string(),
});

export const ReportRoutineRunResponseSchema = z.object({
  ok: z.literal(true),
  routine: ReportRoutineRecordSchema,
  run: ReportRunRecordSchema,
});

export const ReportRunsListResponseSchema = z.object({
  ok: z.literal(true),
  runs: z.array(ReportRunRecordSchema),
});

export const ReportRunDetailResponseSchema = z.object({
  ok: z.literal(true),
  run: ReportRunRecordSchema,
});

export const ReportTickItemResultSchema = z.object({
  routineId: z.string(),
  scheduledSlot: z.string(),
  leaseKey: z.string(),
  status: ReportTickItemStatusSchema,
  runId: z.string().nullable().optional(),
  deliveryStatus: ReportDeliveryStatusSchema.nullable().optional(),
  error: z.string().nullable().optional(),
});

export const ReportTickSummarySchema = z.object({
  ok: z.literal(true),
  domainId: z.string(),
  ownerId: z.string(),
  tickedAt: z.string(),
  evaluated: z.number().int().min(0),
  acquired: z.number().int().min(0),
  skippedAlreadyLeased: z.number().int().min(0),
  succeeded: z.number().int().min(0),
  failed: z.number().int().min(0),
  results: z.array(ReportTickItemResultSchema),
});

export type ReportsSchemaTypeAssertions = [
  AssertTrue<AssertAssignable<z.infer<typeof BilingualTextSchema>, ReportBilingualText>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof ReportRoutineFrequencySchema>, ReportRoutineFrequency>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof ReportRoutineScheduleSchema>, ReportRoutineSchedule>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportRoutineRecordSchema>, ReportRoutineRecord>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof UpsertReportRoutineInputSchema>, UpsertReportRoutineInput>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof ReportRunStatusSchema>, ReportRunStatus>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportRunAiModeSchema>, ReportRunAiMode>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportRunTriggerSchema>, ReportRunTrigger>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportDeliveryStatusSchema>, ReportDeliveryStatus>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportTickItemStatusSchema>, ReportTickItemStatus>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportSnapshotMetricSchema>, ReportSnapshotMetric>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportSnapshotColumnSchema>, ReportSnapshotColumn>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportSnapshotSectionSchema>, ReportSnapshotSection>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportDataSnapshotSchema>, ReportDataSnapshot>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportFallbackNoticeSchema>, ReportFallbackNotice>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportRunAnalysisSchema>, ReportRunAnalysis>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportDeliveryResultSchema>, ReportDeliveryResult>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportRunRecordSchema>, ReportRunRecord>>,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof ReportDeliveryChannelDescriptorSchema>,
      ReportDeliveryChannelDescriptor
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof ReportDeliveryChannelsResponseSchema>,
      ReportDeliveryChannelsResponse
    >
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof ReportRoutinesListResponseSchema>, ReportRoutinesListResponse>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof ReportRoutineMutateResponseSchema>, ReportRoutineMutateResponse>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof ReportRoutineDeleteResponseSchema>, ReportRoutineDeleteResponse>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof ReportRoutineRunResponseSchema>, ReportRoutineRunResponse>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof ReportRunsListResponseSchema>, ReportRunsListResponse>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof ReportRunDetailResponseSchema>, ReportRunDetailResponse>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof ReportTickItemResultSchema>, ReportTickItemResult>>,
  AssertTrue<AssertAssignable<z.infer<typeof ReportTickSummarySchema>, ReportTickSummary>>,
];
