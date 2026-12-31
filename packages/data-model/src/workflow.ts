import { z } from 'zod';

/**
 * Four-object workflow and ticketing meta-model (`workflow.*`) contracts.
 *
 * 1. `WorkflowDefinition`: versioned DAG + field/enum schema (deprecate, never delete).
 * 2. `WorkflowWorkItem`: fixed indexed backbone + `fieldValues` JSONB + `cycle` + `version`.
 * 3. `WorkflowApprovalTask`: Inbox-projected approval task guarded by `withTransactionLock`.
 * 4. `WorkflowActivity`: same-transaction `fieldDiffs` + flow log with cycle-aware `idempotencyKey`.
 */

/** Enum option lifecycle: deprecate options instead of deleting them so historical rows remain valid. */
export type WorkflowEnumOptionStatus = 'active' | 'deprecated';
export const WorkflowEnumOptionStatusSchema = z.enum(['active', 'deprecated']);

export interface WorkflowFieldEnumOption {
  readonly value: string;
  readonly label: string;
  readonly status: WorkflowEnumOptionStatus;
}

export const WorkflowFieldEnumOptionSchema = z.object({
  value: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(256),
  status: WorkflowEnumOptionStatusSchema,
});

export type WorkflowFieldType =
  | 'text'
  | 'number'
  | 'boolean'
  | 'date'
  | 'enum'
  | 'multi_enum'
  | 'person_ref'
  | 'entity_ref'
  | 'json';

export const WorkflowFieldTypeSchema = z.enum([
  'text',
  'number',
  'boolean',
  'date',
  'enum',
  'multi_enum',
  'person_ref',
  'entity_ref',
  'json',
]);

export interface WorkflowFieldDefinition {
  readonly key: string;
  readonly label: string;
  readonly fieldType: WorkflowFieldType;
  readonly required: boolean;
  readonly status: WorkflowEnumOptionStatus;
  readonly enumOptions?: readonly WorkflowFieldEnumOption[];
  readonly targetEntityType?: string;
}

export const WorkflowFieldDefinitionSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  label: z.string().trim().min(1).max(256),
  fieldType: WorkflowFieldTypeSchema,
  required: z.boolean(),
  status: WorkflowEnumOptionStatusSchema,
  enumOptions: z.array(WorkflowFieldEnumOptionSchema).optional(),
  targetEntityType: z.string().trim().min(1).max(64).optional(),
});

export type WorkflowDefinitionStatus = 'draft' | 'published' | 'deprecated';
export const WorkflowDefinitionStatusSchema = z.enum(['draft', 'published', 'deprecated']);

/** Versioned workflow blueprint (`workflow.definitions`). */
export interface WorkflowDefinition {
  readonly definitionId: string;
  readonly domainId: string;
  readonly key: string;
  readonly version: number;
  readonly name: string;
  readonly status: WorkflowDefinitionStatus;
  readonly fields: readonly WorkflowFieldDefinition[];
  readonly graphJson: Readonly<Record<string, unknown>>;
  readonly allowedTables: readonly string[];
  readonly allowedActions: readonly string[];
  readonly createdBy: string;
  readonly createdAt: string;
  readonly publishedAt: string | null;
}

export const WorkflowDefinitionSchema = z.object({
  definitionId: z.string().trim().min(1).max(128),
  domainId: z.string().trim().min(1).max(64),
  key: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  version: z.number().int().min(1),
  name: z.string().trim().min(1).max(256),
  status: WorkflowDefinitionStatusSchema,
  fields: z.array(WorkflowFieldDefinitionSchema),
  graphJson: z.record(z.string(), z.unknown()),
  allowedTables: z.array(z.string().trim().min(1).max(128)),
  allowedActions: z.array(z.string().trim().min(1).max(128)),
  createdBy: z.string().trim().min(1).max(128),
  createdAt: z.string(),
  publishedAt: z.string().nullable(),
});

export type WorkflowWorkItemStatus =
  | 'draft'
  | 'submitted'
  | 'in_review'
  | 'returned'
  | 'approved'
  | 'rejected'
  | 'completed'
  | 'cancelled';

export const WorkflowWorkItemStatusSchema = z.enum([
  'draft',
  'submitted',
  'in_review',
  'returned',
  'approved',
  'rejected',
  'completed',
  'cancelled',
]);

/**
 * Work item or ticket backbone (`workflow.work_items`).
 *
 * Indexed columns serve queue, SLA, and assignee queries, while workflow form
 * fields live in `fieldValues` (JSONB). `cycle` increments on each return and
 * resubmission so step idempotency keys never collide across cycles.
 */
export interface WorkflowWorkItem {
  readonly workItemId: string;
  readonly domainId: string;
  readonly workspaceId: string;
  readonly sequenceKey: string;
  readonly definitionId: string;
  readonly definitionVersion: number;
  readonly title: string;
  readonly status: WorkflowWorkItemStatus;
  readonly priority: 'low' | 'normal' | 'high' | 'urgent';
  readonly requesterPrincipalId: string;
  readonly assigneePrincipalId: string | null;
  readonly currentStepId: string | null;
  readonly cycle: number;
  readonly version: number;
  readonly slaDueAt: string | null;
  readonly fieldValues: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

export const WorkflowWorkItemSchema = z.object({
  workItemId: z.string().trim().min(1).max(128),
  domainId: z.string().trim().min(1).max(64),
  workspaceId: z.string().trim().min(1).max(128),
  sequenceKey: z.string().trim().min(1).max(64),
  definitionId: z.string().trim().min(1).max(128),
  definitionVersion: z.number().int().min(1),
  title: z.string().trim().min(1).max(256),
  status: WorkflowWorkItemStatusSchema,
  priority: z.enum(['low', 'normal', 'high', 'urgent']),
  requesterPrincipalId: z.string().trim().min(1).max(128),
  assigneePrincipalId: z.string().trim().min(1).max(128).nullable(),
  currentStepId: z.string().trim().min(1).max(128).nullable(),
  cycle: z.number().int().min(1),
  version: z.number().int().min(1),
  slaDueAt: z.string().nullable(),
  fieldValues: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  updatedAt: z.string(),
  closedAt: z.string().nullable(),
});

export type WorkflowApprovalDecision =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'returned'
  | 'delegated'
  | 'timed_out'
  | 'cancelled';

export const WorkflowApprovalDecisionSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'returned',
  'delegated',
  'timed_out',
  'cancelled',
]);

/** Approval task (`workflow.approval_tasks`) guarded under `withTransactionLock("ticket:<id>")`. */
export interface WorkflowApprovalTask {
  readonly approvalTaskId: string;
  readonly domainId: string;
  readonly workItemId: string;
  readonly cycle: number;
  readonly stepId: string;
  readonly assigneeExpression: string;
  readonly resolvedPrincipalId: string;
  readonly decision: WorkflowApprovalDecision;
  readonly comment: string | null;
  readonly dueAt: string | null;
  readonly decidedByPrincipalId: string | null;
  readonly decidedAt: string | null;
  readonly createdAt: string;
}

export const WorkflowApprovalTaskSchema = z.object({
  approvalTaskId: z.string().trim().min(1).max(128),
  domainId: z.string().trim().min(1).max(64),
  workItemId: z.string().trim().min(1).max(128),
  cycle: z.number().int().min(1),
  stepId: z.string().trim().min(1).max(128),
  assigneeExpression: z.string().trim().min(1).max(256),
  resolvedPrincipalId: z.string().trim().min(1).max(128),
  decision: WorkflowApprovalDecisionSchema,
  comment: z.string().max(4096).nullable(),
  dueAt: z.string().nullable(),
  decidedByPrincipalId: z.string().trim().min(1).max(128).nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
});

/** Single field mutation recorded inside a `WorkflowActivity` entry. */
export interface WorkflowFieldDiff {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

export const WorkflowFieldDiffSchema = z.object({
  field: z.string().trim().min(1).max(128),
  before: z.unknown(),
  after: z.unknown(),
});

/**
 * Same-transaction workflow timeline and field diff log (`workflow.activities`).
 *
 * Written in the same database transaction as `workflow.work_items`, shared
 * domain entity updates, and `domain_oltp.event_outbox`. `idempotencyKey` uses
 * the cycle-aware format `${ticketId}:${cycle}:${stepId}:${phase}`.
 */
export interface WorkflowActivity {
  readonly activityId: string;
  readonly domainId: string;
  readonly workItemId: string;
  readonly cycle: number;
  readonly stepId: string | null;
  readonly action: string;
  readonly actorPrincipalId: string;
  readonly idempotencyKey: string;
  readonly fieldDiffs: readonly WorkflowFieldDiff[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

export const WorkflowActivitySchema = z.object({
  activityId: z.string().trim().min(1).max(128),
  domainId: z.string().trim().min(1).max(64),
  workItemId: z.string().trim().min(1).max(128),
  cycle: z.number().int().min(1),
  stepId: z.string().trim().min(1).max(128).nullable(),
  action: z.string().trim().min(1).max(128),
  actorPrincipalId: z.string().trim().min(1).max(128),
  idempotencyKey: z.string().trim().min(1).max(256),
  fieldDiffs: z.array(WorkflowFieldDiffSchema),
  metadata: z.record(z.string(), z.unknown()),
  occurredAt: z.string(),
});
