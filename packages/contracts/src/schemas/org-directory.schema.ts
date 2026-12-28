import { z } from 'zod';
import type {
  DirectoryUserItem,
  DirectoryUsersResponse,
  OrgChangeEvent,
  OrgCircuitBreakerStatus,
  OrgDepartmentDelta,
  OrgDirectoryDepartmentRecord,
  OrgDirectoryResponse,
  OrgDirectorySnapshot,
  OrgDirectoryUserRecord,
  OrgReconcileRequest,
  OrgReconcileResponse,
  OrgReconciliationReport,
  OrgSyncCursor,
  OrgSyncEventReason,
  OrgSyncEventReceipt,
  OrgSyncEventsRequest,
  OrgSyncEventsResponse,
  OrgSyncEventType,
  OrgUserDelta,
} from '../org-sync.ts';
import {
  AuthProviderIdSchema,
  ExternalIdentitiesMapSchema,
  PlatformRoleSchema,
  type AssertAssignable,
  type AssertTrue,
} from './common.schema.ts';

export const OrgSyncEventTypeSchema = z.enum([
  'department.created',
  'department.updated',
  'department.deleted',
  'user.created',
  'user.updated',
  'user.deleted',
]);

export const OrgSyncEventReasonSchema = z.enum([
  'applied',
  'duplicate_event',
  'stale_event',
  'cycle_rejected',
  'invalid_event',
]);

export const OrgUserAttributesSchema = z
  .object({
    deptIds: z.array(z.string()).optional(),
    ancestorDeptIds: z.array(z.string()).optional(),
    permVersion: z.number().int().optional(),
    roles: z.array(PlatformRoleSchema).optional(),
    isSynthetic: z.boolean().optional(),
    email: z.string().optional(),
    mobile: z.string().optional(),
    jobTitle: z.string().optional(),
    avatarUrl: z.string().optional(),
    externalIdentities: ExternalIdentitiesMapSchema.optional(),
    openId: z.string().optional(),
    unionId: z.string().optional(),
    open_id: z.string().optional(),
    union_id: z.string().optional(),
    feishuUserId: z.string().optional(),
  })
  .catchall(z.unknown());

export const OrgDepartmentDeltaSchema = z.object({
  deptId: z.string(),
  externalId: z.string(),
  departmentId: z.string().optional(),
  parentDeptId: z.string().nullable(),
  parentExternalId: z.string().nullable().optional(),
  name: z.string(),
  isDeleted: z.boolean().optional(),
  leaderExternalIds: z.array(z.string()).optional(),
});

export const OrgUserDeltaSchema = z.object({
  userId: z.string().optional(),
  externalSubjectId: z.string(),
  displayName: z.string(),
  primaryDeptId: z.string(),
  primaryDeptExternalId: z.string().optional(),
  deptIds: z.array(z.string()),
  status: z.enum(['active', 'inactive']),
  roles: z.array(PlatformRoleSchema).optional(),
  externalIdentities: ExternalIdentitiesMapSchema.optional(),
  attributes: OrgUserAttributesSchema.optional(),
});

export const OrgChangeEventSchema = z.object({
  eventId: z.string(),
  eventType: OrgSyncEventTypeSchema,
  eventTs: z.number(),
  providerId: z.string(),
  cursor: z.string().optional(),
  version: z.number().optional(),
  isSynthetic: z.boolean(),
  department: OrgDepartmentDeltaSchema.optional(),
  user: OrgUserDeltaSchema.optional(),
});

export const OrgSyncCursorSchema = z.object({
  providerId: z.string(),
  cursor: z.string().nullable(),
  watermarkTs: z.number(),
  updatedAt: z.string(),
});

export const OrgSyncEventReceiptSchema = z.object({
  eventId: z.string(),
  eventType: OrgSyncEventTypeSchema,
  applied: z.boolean(),
  reason: OrgSyncEventReasonSchema,
  entityId: z.string(),
  affectedUserIds: z.array(z.string()),
  revokedSessions: z.number().int().min(0),
  syncedSessions: z.number().int().min(0),
});

export const OrgCircuitBreakerStatusSchema = z.object({
  tripped: z.boolean(),
  thresholdRatio: z.number(),
  minBaseline: z.number().int(),
  baselineActiveCount: z.number().int(),
  pendingDeactivationCount: z.number().int(),
  observedRatio: z.number(),
  overridden: z.boolean(),
});

export const OrgReconciliationReportSchema = z.object({
  ok: z.boolean(),
  providerId: z.string(),
  dryRun: z.boolean(),
  applied: z.boolean(),
  startedAt: z.string(),
  completedAt: z.string(),
  departmentsCreated: z.number().int().min(0),
  departmentsUpdated: z.number().int().min(0),
  departmentsDeleted: z.number().int().min(0),
  usersCreated: z.number().int().min(0),
  usersUpdated: z.number().int().min(0),
  usersDeactivated: z.number().int().min(0),
  sessionsRevoked: z.number().int().min(0),
  sessionsSynced: z.number().int().min(0),
  orphanedDeptIds: z.array(z.string()),
  orphanedUserIds: z.array(z.string()),
  circuitBreaker: OrgCircuitBreakerStatusSchema,
  cursor: OrgSyncCursorSchema,
});

export const OrgDirectoryDepartmentRecordSchema = z.object({
  deptId: z.string(),
  parentDeptId: z.string().nullable(),
  name: z.string(),
  ancestorDeptIds: z.array(z.string()),
  externalId: z.string().optional(),
  departmentId: z.string().optional(),
  externalProvider: z.string(),
  isDeleted: z.boolean(),
  lastEventTs: z.number(),
  lastEventId: z.string(),
  unresolvedParent: z.boolean(),
});

export const OrgDirectoryUserRecordSchema = z.object({
  userId: z.string(),
  displayName: z.string(),
  primaryDeptId: z.string(),
  status: z.enum(['active', 'inactive']),
  externalProvider: AuthProviderIdSchema,
  externalSubjectId: z.string(),
  externalIdentities: ExternalIdentitiesMapSchema.optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  ancestorDeptIds: z.array(z.string()),
  deptIds: z.array(z.string()),
  roles: z.array(PlatformRoleSchema),
  permVersion: z.number().int(),
  isSynthetic: z.boolean(),
  lastEventTs: z.number(),
  lastEventId: z.string(),
});

export const OrgDirectorySnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  providerId: z.string(),
  generatedAt: z.string(),
  cursor: OrgSyncCursorSchema.nullable(),
  departments: z.array(OrgDirectoryDepartmentRecordSchema),
  users: z.array(OrgDirectoryUserRecordSchema),
  dedupEventIds: z.array(z.string()),
});

export const OrgDirectoryResponseSchema = z.object({
  ok: z.literal(true),
  snapshot: OrgDirectorySnapshotSchema,
});

export const OrgReconcileRequestSchema = z.object({
  dryRun: z.boolean().optional(),
  forceCircuitOverride: z.boolean().optional(),
  maxDeactivationRatio: z.number().min(0).max(1).optional(),
  minBaseline: z.number().int().min(0).optional(),
});

export const OrgReconcileResponseSchema = z.object({
  ok: z.literal(true),
  report: OrgReconciliationReportSchema,
});

export const OrgSyncEventsRequestSchema = z.object({
  events: z.array(z.unknown()),
  rawProviderEvents: z.boolean().optional(),
});

export const OrgSyncEventsResponseSchema = z.object({
  ok: z.literal(true),
  receipts: z.array(OrgSyncEventReceiptSchema),
  departmentCount: z.number().int().min(0),
  activeUserCount: z.number().int().min(0),
  inactiveUserCount: z.number().int().min(0),
});

export const DirectoryUsersQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  departmentId: z.string().trim().max(128).optional(),
  limit: z
    .string()
    .trim()
    .refine(
      (v) => v === '' || (/^\d+$/.test(v) && Number.isInteger(Number(v)) && Number(v) >= 1),
      'limit must be a positive integer',
    )
    .transform((v) => (v === '' ? undefined : Number(v)))
    .optional(),
});

export const DirectoryUserItemSchema = z.object({
  userId: z.string(),
  externalIdentities: ExternalIdentitiesMapSchema.optional(),
  open_id: z.string().optional(),
  union_id: z.string().optional(),
  name: z.string(),
  email: z.string().optional(),
  jobTitle: z.string().optional(),
  avatarUrl: z.string().optional(),
  primaryDeptId: z.string(),
  deptIds: z.array(z.string()).optional(),
  l1DeptId: z.string().optional(),
  l1DeptName: z.string().optional(),
  l2DeptId: z.string().optional(),
  l2DeptName: z.string().optional(),
  departmentPath: z.array(z.string()),
  isSynthetic: z.boolean(),
});

export const DirectoryUsersResponseSchema = z.object({
  ok: z.literal(true),
  providerId: z.string(),
  generatedAt: z.string(),
  users: z.array(DirectoryUserItemSchema),
  total: z.number().int().min(0).optional(),
  hasMore: z.boolean().optional(),
});

export type OrgDirectorySchemaTypeAssertions = [
  AssertTrue<AssertAssignable<z.infer<typeof OrgSyncEventTypeSchema>, OrgSyncEventType>>,
  AssertTrue<AssertAssignable<z.infer<typeof OrgSyncEventReasonSchema>, OrgSyncEventReason>>,
  AssertTrue<AssertAssignable<z.infer<typeof OrgDepartmentDeltaSchema>, OrgDepartmentDelta>>,
  AssertTrue<AssertAssignable<z.infer<typeof OrgUserDeltaSchema>, OrgUserDelta>>,
  AssertTrue<AssertAssignable<z.infer<typeof OrgChangeEventSchema>, OrgChangeEvent>>,
  AssertTrue<AssertAssignable<z.infer<typeof OrgSyncCursorSchema>, OrgSyncCursor>>,
  AssertTrue<AssertAssignable<z.infer<typeof OrgSyncEventReceiptSchema>, OrgSyncEventReceipt>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof OrgCircuitBreakerStatusSchema>, OrgCircuitBreakerStatus>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof OrgReconciliationReportSchema>, OrgReconciliationReport>
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof OrgDirectoryDepartmentRecordSchema>,
      OrgDirectoryDepartmentRecord
    >
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof OrgDirectoryUserRecordSchema>, OrgDirectoryUserRecord>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof OrgDirectorySnapshotSchema>, OrgDirectorySnapshot>>,
  AssertTrue<AssertAssignable<z.infer<typeof OrgDirectoryResponseSchema>, OrgDirectoryResponse>>,
  AssertTrue<AssertAssignable<z.infer<typeof OrgReconcileRequestSchema>, OrgReconcileRequest>>,
  AssertTrue<AssertAssignable<z.infer<typeof OrgReconcileResponseSchema>, OrgReconcileResponse>>,
  AssertTrue<AssertAssignable<z.infer<typeof OrgSyncEventsRequestSchema>, OrgSyncEventsRequest>>,
  AssertTrue<AssertAssignable<z.infer<typeof OrgSyncEventsResponseSchema>, OrgSyncEventsResponse>>,
  AssertTrue<AssertAssignable<z.infer<typeof DirectoryUserItemSchema>, DirectoryUserItem>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof DirectoryUsersResponseSchema>, DirectoryUsersResponse>
  >,
];
