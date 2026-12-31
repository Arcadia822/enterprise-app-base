import { createRoute, OpenAPIHono } from '@hono/zod-openapi';
import {
  AdminWebhookSubscriptionDeleteResponseSchema,
  AdminWebhookSubscriptionResponseSchema,
  AdminWebhookSubscriptionsListResponseSchema,
  CreateWebhookOutboundSubscriptionRequestSchema,
  InboxItemResponseSchema,
  InboxListQuerySchema,
  InboxListResponseSchema,
  InboxReadAllResponseSchema,
  WebhookInboundAcceptedResponseSchema,
} from '@local-bi/contracts';
import { ApiErrorEnvelopeSchema } from '@local-bi/contracts/schemas';
import { z } from 'zod';
import {
  processInboundWebhookRequest,
  type PlatformEventsSubsystem,
} from '../../../events/index.ts';
import type { PlatformServerRuntime } from '../../runtime.ts';
import { authz } from '../authz-middleware.ts';
import { enforceJsonBodyPolicy, setValidationErrorCode } from '../compression.ts';
import { formatZodErrorMessage, TypedHttpError } from '../typed-app.ts';
import type { TypedPlatformEnv } from '../types.ts';

const PROTECTED_SECURITY: Array<Record<string, string[]>> = [
  { bearerAuth: [] },
  { cookieAuth: [] },
];

const MAX_WEBHOOK_INBOUND_BODY_BYTES = 256 * 1024;

const idParamSchema = z.object({
  id: z.string().trim().min(1).max(128),
});

const hookIdParamSchema = z.object({
  hookId: z.string().trim().min(1).max(128),
});

const listInboxRoute = createRoute({
  method: 'get',
  path: '/api/inbox',
  tags: ['Inbox'],
  summary: 'List inbox items for the authenticated user',
  security: PROTECTED_SECURITY,
  middleware: [authz({ kind: 'authenticated' })],
  request: {
    query: InboxListQuerySchema,
  },
  responses: {
    200: {
      description: 'Paginated inbox items with unread count',
      content: { 'application/json': { schema: InboxListResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const readAllInboxRoute = createRoute({
  method: 'post',
  path: '/api/inbox/read-all',
  tags: ['Inbox'],
  summary: 'Mark all unread inbox items as read for the authenticated user',
  security: PROTECTED_SECURITY,
  middleware: [authz({ kind: 'authenticated' })],
  responses: {
    200: {
      description: 'Count of inbox items marked as read',
      content: { 'application/json': { schema: InboxReadAllResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'CSRF rejected or forbidden',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const readInboxItemRoute = createRoute({
  method: 'post',
  path: '/api/inbox/{id}/read',
  tags: ['Inbox'],
  summary: 'Mark a specific inbox item as read',
  security: PROTECTED_SECURITY,
  middleware: [authz({ kind: 'authenticated' })],
  request: {
    params: idParamSchema,
  },
  responses: {
    200: {
      description: 'Updated inbox item',
      content: { 'application/json': { schema: InboxItemResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    404: {
      description: 'Inbox item not found',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const archiveInboxItemRoute = createRoute({
  method: 'post',
  path: '/api/inbox/{id}/archive',
  tags: ['Inbox'],
  summary: 'Archive a specific inbox item',
  security: PROTECTED_SECURITY,
  middleware: [authz({ kind: 'authenticated' })],
  request: {
    params: idParamSchema,
  },
  responses: {
    200: {
      description: 'Archived inbox item',
      content: { 'application/json': { schema: InboxItemResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    404: {
      description: 'Inbox item not found',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const streamInboxRoute = createRoute({
  method: 'get',
  path: '/api/inbox/stream',
  tags: ['Inbox'],
  summary: 'Subscribe to real-time inbox Server-Sent Events (SSE) stream',
  security: PROTECTED_SECURITY,
  middleware: [authz({ kind: 'authenticated' })],
  responses: {
    200: {
      description: 'Server-Sent Events stream (`text/event-stream`)',
      content: {
        'text/event-stream': {
          schema: z.string(),
        },
      },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const rawWebhookBodyByRequest = new WeakMap<Request, string>();

const captureRawWebhookBody = async (
  c: {
    readonly req: {
      readonly raw: Request;
      readonly bodyCache: Record<string, unknown>;
    };
  },
  next: () => Promise<void>,
): Promise<void> => {
  const rawBody = await readBoundedText(c.req.raw, MAX_WEBHOOK_INBOUND_BODY_BYTES);
  rawWebhookBodyByRequest.set(c.req.raw, rawBody);
  // Populate Hono's internal text cache so @hono/zod-openapi never re-reads the locked stream.
  const bodyCache = c.req.bodyCache as unknown as { text?: Promise<string> };
  bodyCache.text = Promise.resolve(rawBody.trim() ? rawBody : '{}');
  await next();
};

const inboundWebhookRoute = createRoute({
  method: 'post',
  path: '/api/webhooks/in/{hookId}',
  tags: ['Webhooks'],
  summary: 'Receive an authenticated inbound webhook and enqueue it into the platform outbox',
  middleware: [authz({ kind: 'public' }), captureRawWebhookBody as any],
  request: {
    params: hookIdParamSchema,
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z.record(z.string(), z.unknown()),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Duplicate webhook delivery deduplicated idempotently',
      content: { 'application/json': { schema: WebhookInboundAcceptedResponseSchema } },
    },
    202: {
      description: 'Webhook verified and enqueued into outbox',
      content: { 'application/json': { schema: WebhookInboundAcceptedResponseSchema } },
    },
    400: {
      description: 'Invalid webhook payload',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: 'Webhook signature or bearer verification failed',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    404: {
      description: 'Webhook endpoint not found or disabled',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const listWebhookSubscriptionsRoute = createRoute({
  method: 'get',
  path: '/api/admin/webhooks/subscriptions',
  tags: ['Webhooks Admin'],
  summary: 'List outbound webhook subscriptions for the active domain (admin only)',
  security: PROTECTED_SECURITY,
  middleware: [authz({ kind: 'admin', resourceKind: 'webhook_outbound_subscriptions' })],
  responses: {
    200: {
      description: 'Outbound webhook subscriptions (secrets redacted)',
      content: { 'application/json': { schema: AdminWebhookSubscriptionsListResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Platform admin role required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const createWebhookSubscriptionRoute = createRoute({
  method: 'post',
  path: '/api/admin/webhooks/subscriptions',
  tags: ['Webhooks Admin'],
  summary: 'Create an outbound webhook subscription (admin only)',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_ADMIN_REQUEST'),
    authz({ kind: 'admin', resourceKind: 'webhook_outbound_subscriptions' }),
    enforceJsonBodyPolicy({ errorCode: 'INVALID_ADMIN_REQUEST', allowEmpty: false }),
  ],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: CreateWebhookOutboundSubscriptionRequestSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Created outbound webhook subscription',
      content: { 'application/json': { schema: AdminWebhookSubscriptionResponseSchema } },
    },
    400: {
      description: 'Invalid subscription configuration or SSRF-blocked target URL',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Platform admin role required or CSRF rejected',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const deleteWebhookSubscriptionRoute = createRoute({
  method: 'delete',
  path: '/api/admin/webhooks/subscriptions/{id}',
  tags: ['Webhooks Admin'],
  summary: 'Delete an outbound webhook subscription (admin only)',
  security: PROTECTED_SECURITY,
  middleware: [authz({ kind: 'admin', resourceKind: 'webhook_outbound_subscriptions' })],
  request: {
    params: idParamSchema,
  },
  responses: {
    200: {
      description: 'Deleted outbound webhook subscription',
      content: { 'application/json': { schema: AdminWebhookSubscriptionDeleteResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Platform admin role required or CSRF rejected',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    404: {
      description: 'Subscription not found',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

async function readBoundedText(req: Request, maxBytes: number): Promise<string> {
  if (!req.body) {
    return req.text();
  }
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new TypedHttpError(
          400,
          'INVALID_ADMIN_REQUEST',
          `Webhook body exceeds ${maxBytes} bytes limit`,
        );
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export function createEventsTypedRoutes(
  rt: PlatformServerRuntime,
  events: PlatformEventsSubsystem,
) {
  const domainId = rt.domainExtension.domainId;

  return new OpenAPIHono<TypedPlatformEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(
          {
            ok: false as const,
            code: c.get('validationErrorCode') ?? ('SCHEMA_CONTRACT_ERROR' as const),
            message: formatZodErrorMessage(result.error),
          },
          400,
          {
            'Cache-Control': 'no-store',
            Vary: 'Cookie, Authorization',
          },
        );
      }
      return undefined;
    },
  })
    .openapi(listInboxRoute, async (c) => {
      const user = c.get('user')!;
      const query = c.req.valid('query');
      const result = await events.inboxStore.listForUser({
        domainId,
        userId: user.userId,
        status: query.status ?? 'all',
        limit: query.limit ?? 50,
        offset: query.offset ?? 0,
      });
      return c.json(
        {
          ok: true as const,
          items: result.items as any,
          unreadCount: result.unreadCount,
          total: result.total,
        },
        200,
      );
    })
    .openapi(readAllInboxRoute, async (c) => {
      const user = c.get('user')!;
      const updatedCount = await events.inboxStore.markAllRead(domainId, user.userId);
      return c.json({ ok: true as const, updatedCount }, 200);
    })
    .openapi(readInboxItemRoute, async (c) => {
      const user = c.get('user')!;
      const { id } = c.req.valid('param');
      const updated = await events.inboxStore.markRead(domainId, user.userId, id);
      if (!updated) {
        throw new TypedHttpError(404, 'SLICE_NOT_FOUND', `Inbox item "${id}" not found`);
      }
      return c.json({ ok: true as const, item: updated as any }, 200);
    })
    .openapi(archiveInboxItemRoute, async (c) => {
      const user = c.get('user')!;
      const { id } = c.req.valid('param');
      const updated = await events.inboxStore.archive(domainId, user.userId, id);
      if (!updated) {
        throw new TypedHttpError(404, 'SLICE_NOT_FOUND', `Inbox item "${id}" not found`);
      }
      return c.json({ ok: true as const, item: updated as any }, 200);
    })
    .openapi(streamInboxRoute, (c) => {
      const user = c.get('user')!;
      const lastEventId =
        c.req.header('last-event-id') ?? c.req.query('lastEventId') ?? undefined;
      return events.sseHub.createStreamResponse({
        domainId,
        userId: user.userId,
        lastEventId,
        signal: c.req.raw.signal,
      }) as any;
    })
    .openapi(inboundWebhookRoute, async (c) => {
      const { hookId } = c.req.valid('param');
      const rawBody =
        rawWebhookBodyByRequest.get(c.req.raw) ??
        (await readBoundedText(c.req.raw, MAX_WEBHOOK_INBOUND_BODY_BYTES));
      const headers: Record<string, string | undefined> = {};
      c.req.raw.headers.forEach((val, key) => {
        headers[key.toLowerCase()] = val;
      });

      const result = await processInboundWebhookRequest({
        hookId,
        rawBody,
        headers,
        endpointStore: events.inboundEndpointStore,
        dedupStore: events.dedupStore,
        outboxStore: events.outboxStore,
        nowMs: rt.nowMs(),
      });

      if (!result.ok) {
        await rt.auditLogger.logEvent({
          actorUserId: null,
          eventAction: 'WEBHOOK_INBOUND_REJECTED',
          channel: 'WEBHOOK',
          resourceKind: `webhook_in:${hookId}`,
          decision: 'DENY',
          detail: {
            hookId,
            statusCode: result.statusCode,
            reason: result.reason,
          },
        });
        const code =
          result.statusCode === 401
            ? 'AUTH_REQUIRED'
            : result.statusCode === 404
              ? 'SLICE_NOT_FOUND'
              : 'SCHEMA_CONTRACT_ERROR';
        throw new TypedHttpError(result.statusCode, code, result.reason);
      }

      await rt.auditLogger.logEvent({
        actorUserId: null,
        eventAction: result.deduplicated ? 'WEBHOOK_INBOUND_DEDUPLICATED' : 'WEBHOOK_INBOUND_ACCEPTED',
        channel: 'WEBHOOK',
        resourceKind: `webhook_in:${hookId}`,
        decision: 'ALLOW',
        detail: {
          hookId,
          eventId: result.eventId,
          deduplicated: result.deduplicated,
          ...(result.outboxId ? { outboxId: result.outboxId } : {}),
        },
      });

      if (!result.deduplicated) {
        // Trigger immediate non-blocking relay cycle so inbox/SSE/egress react promptly.
        await events.relay.relayOnce().catch(() => {});
      }

      const status = result.deduplicated ? 200 : 202;
      return c.json(
        {
          ok: true as const,
          accepted: result.accepted,
          deduplicated: result.deduplicated,
          eventId: result.eventId,
          ...(result.outboxId ? { outboxId: result.outboxId } : {}),
        },
        status,
      );
    })
    .openapi(listWebhookSubscriptionsRoute, async (c) => {
      const subscriptions = await events.outboundSubscriptionStore.list(domainId);
      return c.json({ ok: true as const, subscriptions: subscriptions as any }, 200);
    })
    .openapi(createWebhookSubscriptionRoute, async (c) => {
      const session = c.get('session')!;
      const body = c.req.valid('json');
      const urlCheck = events.webhookEgress.validateTargetUrl(body.targetUrl);
      if (!urlCheck.ok) {
        throw new TypedHttpError(400, 'INVALID_ADMIN_REQUEST', urlCheck.reason);
      }
      const subscription = await events.outboundSubscriptionStore.create(
        domainId,
        body,
        session.user.userId,
      );
      await rt.auditLogger.logEvent({
        actorUserId: session.user.userId,
        eventAction: 'WEBHOOK_SUBSCRIPTION_CREATED',
        channel: 'ADMIN_API',
        resourceKind: 'webhook_outbound_subscriptions',
        permHash: session.permHash,
        decision: 'ALLOW',
        detail: {
          subscriptionId: subscription.id,
          name: subscription.name,
          eventPatterns: subscription.eventPatterns,
        },
      });
      return c.json({ ok: true as const, subscription: subscription as any }, 201);
    })
    .openapi(deleteWebhookSubscriptionRoute, async (c) => {
      const session = c.get('session')!;
      const { id } = c.req.valid('param');
      const deleted = await events.outboundSubscriptionStore.delete(domainId, id);
      if (!deleted) {
        throw new TypedHttpError(404, 'SLICE_NOT_FOUND', `Webhook subscription "${id}" not found`);
      }
      await rt.auditLogger.logEvent({
        actorUserId: session.user.userId,
        eventAction: 'WEBHOOK_SUBSCRIPTION_DELETED',
        channel: 'ADMIN_API',
        resourceKind: 'webhook_outbound_subscriptions',
        permHash: session.permHash,
        decision: 'ALLOW',
        detail: { subscriptionId: id },
      });
      return c.json({ ok: true as const, id }, 200);
    });
}
