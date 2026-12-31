import { z } from 'zod';

/**
 * Canonical platform & domain event envelope for Event In/Out,
 * transactional outbox relay, internal event bus, and real-time Inbox/SSE projection.
 */
export interface PlatformEvent<
  TPayload extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly eventId: string;
  readonly eventType: string;
  readonly domainId: string;
  readonly source: string;
  readonly aggregateType?: string | null;
  readonly aggregateId?: string | null;
  readonly actorUserId?: string | null;
  readonly targetUserIds?: readonly string[];
  readonly dedupGroupKey?: string | null;
  readonly correlationId?: string | null;
  readonly causationId?: string | null;
  readonly idempotencyKey?: string | null;
  readonly occurredAt: string;
  readonly payload: TPayload;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type EventOutboxStatus = 'pending' | 'processing' | 'dispatched' | 'dead_letter';

export interface EventOutboxRecord {
  readonly outboxId: string;
  readonly eventId: string;
  readonly domainId: string;
  readonly eventType: string;
  readonly source: string;
  readonly aggregateType: string | null;
  readonly aggregateId: string | null;
  readonly actorUserId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly status: EventOutboxStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: string;
  readonly lockedAt: string | null;
  readonly lockedBy: string | null;
  readonly lastError: string | null;
  readonly occurredAt: string;
  readonly createdAt: string;
  readonly dispatchedAt: string | null;
}

export type InboxItemSeverity = 'info' | 'success' | 'warning' | 'error';
export type InboxItemStatus = 'unread' | 'read' | 'archived';

export interface InboxItem {
  readonly id: string;
  readonly domainId: string;
  readonly userId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly title: string;
  readonly body: string;
  readonly severity: InboxItemSeverity;
  readonly status: InboxItemStatus;
  readonly dedupGroupKey: string | null;
  readonly occurrenceCount: number;
  readonly actionUrl: string | null;
  readonly resourceKind: string | null;
  readonly resourceId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly readAt: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type WebhookInboundAuthMode = 'hmac_sha256' | 'bearer';

export interface WebhookInboundEndpoint {
  readonly hookId: string;
  readonly domainId: string;
  readonly name: string;
  readonly description: string | null;
  readonly authMode: WebhookInboundAuthMode;
  readonly signatureHeader: string;
  readonly timestampHeader: string | null;
  readonly eventTypePrefix: string;
  readonly enabled: boolean;
  readonly allowedSourceIps: readonly string[];
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WebhookOutboundSubscription {
  readonly id: string;
  readonly domainId: string;
  readonly name: string;
  readonly targetUrl: string;
  readonly eventPatterns: readonly string[];
  readonly headers: Readonly<Record<string, string>>;
  readonly enabled: boolean;
  readonly maxRetries: number;
  readonly timeoutMs: number;
  readonly signingSecretPresent: boolean;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateWebhookOutboundSubscriptionRequest {
  readonly name: string;
  readonly targetUrl: string;
  readonly eventPatterns: readonly string[];
  readonly signingSecret: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly enabled?: boolean;
  readonly maxRetries?: number;
  readonly timeoutMs?: number;
}

export interface InboxListResponse {
  readonly ok: true;
  readonly items: readonly InboxItem[];
  readonly unreadCount: number;
  readonly total: number;
}

export interface InboxItemResponse {
  readonly ok: true;
  readonly item: InboxItem;
}

export interface InboxReadAllResponse {
  readonly ok: true;
  readonly updatedCount: number;
}

export interface WebhookInboundAcceptedResponse {
  readonly ok: true;
  readonly accepted: boolean;
  readonly deduplicated: boolean;
  readonly eventId: string;
  readonly outboxId?: string;
}

export interface AdminWebhookSubscriptionsListResponse {
  readonly ok: true;
  readonly subscriptions: readonly WebhookOutboundSubscription[];
}

export interface AdminWebhookSubscriptionResponse {
  readonly ok: true;
  readonly subscription: WebhookOutboundSubscription;
}

export interface AdminWebhookSubscriptionDeleteResponse {
  readonly ok: true;
  readonly id: string;
}

// ============================================================================
// Zod Schemas (shared by platform-core OpenAPI routes & clients)
// ============================================================================

export const EventOutboxStatusSchema = z.enum([
  'pending',
  'processing',
  'dispatched',
  'dead_letter',
]);

export const InboxItemSeveritySchema = z.enum(['info', 'success', 'warning', 'error']);
export const InboxItemStatusSchema = z.enum(['unread', 'read', 'archived']);
export const WebhookInboundAuthModeSchema = z.enum(['hmac_sha256', 'bearer']);

export const PlatformEventSchema = z.object({
  eventId: z.string().min(1).max(128),
  eventType: z.string().min(1).max(128),
  domainId: z.string().min(1).max(128),
  source: z.string().min(1).max(128),
  aggregateType: z.string().max(128).nullable().optional(),
  aggregateId: z.string().max(256).nullable().optional(),
  actorUserId: z.string().max(256).nullable().optional(),
  targetUserIds: z.array(z.string().min(1).max(256)).optional(),
  dedupGroupKey: z.string().max(256).nullable().optional(),
  correlationId: z.string().max(128).nullable().optional(),
  causationId: z.string().max(128).nullable().optional(),
  idempotencyKey: z.string().max(256).nullable().optional(),
  occurredAt: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const EventOutboxRecordSchema = z.object({
  outboxId: z.string(),
  eventId: z.string(),
  domainId: z.string(),
  eventType: z.string(),
  source: z.string(),
  aggregateType: z.string().nullable(),
  aggregateId: z.string().nullable(),
  actorUserId: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  metadata: z.record(z.string(), z.unknown()),
  status: EventOutboxStatusSchema,
  attempts: z.number().int().min(0),
  maxAttempts: z.number().int().min(1),
  nextAttemptAt: z.string(),
  lockedAt: z.string().nullable(),
  lockedBy: z.string().nullable(),
  lastError: z.string().nullable(),
  occurredAt: z.string(),
  createdAt: z.string(),
  dispatchedAt: z.string().nullable(),
});

export const InboxItemSchema = z.object({
  id: z.string(),
  domainId: z.string(),
  userId: z.string(),
  eventId: z.string(),
  eventType: z.string(),
  title: z.string(),
  body: z.string(),
  severity: InboxItemSeveritySchema,
  status: InboxItemStatusSchema,
  dedupGroupKey: z.string().nullable(),
  occurrenceCount: z.number().int().min(1),
  actionUrl: z.string().nullable(),
  resourceKind: z.string().nullable(),
  resourceId: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  readAt: z.string().nullable(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const WebhookInboundEndpointSchema = z.object({
  hookId: z.string(),
  domainId: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  authMode: WebhookInboundAuthModeSchema,
  signatureHeader: z.string(),
  timestampHeader: z.string().nullable(),
  eventTypePrefix: z.string(),
  enabled: z.boolean(),
  allowedSourceIps: z.array(z.string()),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const WebhookOutboundSubscriptionSchema = z.object({
  id: z.string(),
  domainId: z.string(),
  name: z.string(),
  targetUrl: z.string(),
  eventPatterns: z.array(z.string()),
  headers: z.record(z.string(), z.string()),
  enabled: z.boolean(),
  maxRetries: z.number().int().min(0),
  timeoutMs: z.number().int().min(500),
  signingSecretPresent: z.boolean(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const InboxListQuerySchema = z.object({
  status: z.enum(['unread', 'read', 'archived', 'all']).optional(),
  limit: z
    .string()
    .trim()
    .regex(/^\d+$/, 'limit must be an integer between 1 and 200')
    .transform((v) => Number(v))
    .refine((n) => Number.isInteger(n) && n >= 1 && n <= 200, 'limit must be between 1 and 200')
    .optional(),
  offset: z
    .string()
    .trim()
    .regex(/^\d+$/, 'offset must be a non-negative integer')
    .transform((v) => Number(v))
    .refine((n) => Number.isInteger(n) && n >= 0, 'offset must be non-negative')
    .optional(),
});

export const InboxListResponseSchema = z.object({
  ok: z.literal(true),
  items: z.array(InboxItemSchema),
  unreadCount: z.number().int().min(0),
  total: z.number().int().min(0),
});

export const InboxItemResponseSchema = z.object({
  ok: z.literal(true),
  item: InboxItemSchema,
});

export const InboxReadAllResponseSchema = z.object({
  ok: z.literal(true),
  updatedCount: z.number().int().min(0),
});

export const WebhookInboundAcceptedResponseSchema = z.object({
  ok: z.literal(true),
  accepted: z.boolean(),
  deduplicated: z.boolean(),
  eventId: z.string(),
  outboxId: z.string().optional(),
});

export const CreateWebhookOutboundSubscriptionRequestSchema = z.object({
  name: z.string().trim().min(1).max(128),
  targetUrl: z.string().trim().min(1).max(2048),
  eventPatterns: z.array(z.string().trim().min(1).max(128)).min(1).max(32),
  signingSecret: z.string().trim().min(8).max(512),
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional(),
  maxRetries: z.number().int().min(0).max(20).optional(),
  timeoutMs: z.number().int().min(500).max(60_000).optional(),
});

export const AdminWebhookSubscriptionsListResponseSchema = z.object({
  ok: z.literal(true),
  subscriptions: z.array(WebhookOutboundSubscriptionSchema),
});

export const AdminWebhookSubscriptionResponseSchema = z.object({
  ok: z.literal(true),
  subscription: WebhookOutboundSubscriptionSchema,
});

export const AdminWebhookSubscriptionDeleteResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string(),
});
