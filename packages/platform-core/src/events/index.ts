import type { PgSqlExecutor } from '../control-plane/pg-executor.ts';
import type { ResolveHostnameFn } from '../reports/delivery.ts';
import {
  InMemoryEventConsumerDedupStore,
  OutboxRelay,
  PlatformEventBus,
  PostgresEventConsumerDedupStore,
  type EventConsumerDedupStore,
} from './bus.ts';
import {
  InMemoryInboxStore,
  PostgresInboxStore,
  registerInboxProjector,
  type InboxEventProjectorMapper,
  type InboxStore,
} from './inbox-projector.ts';
import {
  InMemoryEventOutboxStore,
  PostgresEventOutboxStore,
  type EventOutboxStore,
} from './outbox.ts';
import { SseHub } from './sse-hub.ts';
import {
  InMemoryWebhookInboundEndpointStore,
  InMemoryWebhookOutboundSubscriptionStore,
  PostgresWebhookInboundEndpointStore,
  PostgresWebhookOutboundSubscriptionStore,
  WebhookEgressDispatcher,
  type WebhookInboundEndpointStore,
  type WebhookOutboundSubscriptionStore,
} from './webhook-egress.ts';

export * from './outbox.ts';
export * from './bus.ts';
export * from './inbox-projector.ts';
export * from './sse-hub.ts';
export * from './webhook-egress.ts';

export interface PlatformEventsSubsystemOptions {
  readonly pgExecutor?: PgSqlExecutor;
  readonly domainOutboxStore?: EventOutboxStore;
  readonly outboxStore?: EventOutboxStore;
  readonly dedupStore?: EventConsumerDedupStore;
  readonly inboxStore?: InboxStore;
  readonly inboundEndpointStore?: WebhookInboundEndpointStore;
  readonly outboundSubscriptionStore?: WebhookOutboundSubscriptionStore;
  readonly sseHub?: SseHub;
  readonly inboxMapper?: InboxEventProjectorMapper;
  readonly fetchImpl?: typeof fetch;
  readonly resolveHostname?: ResolveHostnameFn;
  readonly allowPrivateNetworkUrls?: boolean;
  readonly heartbeatIntervalMs?: number;
  readonly relayPollIntervalMs?: number;
  readonly autoStartRelay?: boolean;
  readonly nowMs?: () => number;
}

export interface PlatformEventsSubsystem {
  readonly outboxStore: EventOutboxStore;
  readonly domainOutboxStore?: EventOutboxStore;
  readonly dedupStore: EventConsumerDedupStore;
  readonly bus: PlatformEventBus;
  readonly relay: OutboxRelay;
  readonly inboxStore: InboxStore;
  readonly sseHub: SseHub;
  readonly inboundEndpointStore: WebhookInboundEndpointStore;
  readonly outboundSubscriptionStore: WebhookOutboundSubscriptionStore;
  readonly webhookEgress: WebhookEgressDispatcher;
  close(): void;
}

/**
 * Composes the complete platform Event In / Out + Transactional Outbox + Event Bus +
 * Inbox Projector + SSE Hub subsystem with Zero-Docker in-memory defaults or PostgreSQL backing.
 */
export function createPlatformEventsSubsystem(
  options: PlatformEventsSubsystemOptions = {},
): PlatformEventsSubsystem {
  const nowMs = options.nowMs ?? (() => Date.now());
  const outboxStore =
    options.outboxStore ??
    (options.pgExecutor
      ? new PostgresEventOutboxStore(options.pgExecutor, {
          tableName: 'control.event_outbox',
          nowMs,
        })
      : new InMemoryEventOutboxStore({ tableName: 'control.event_outbox', nowMs }));

  const dedupStore =
    options.dedupStore ??
    (options.pgExecutor
      ? new PostgresEventConsumerDedupStore(options.pgExecutor)
      : new InMemoryEventConsumerDedupStore());

  const inboxStore =
    options.inboxStore ??
    (options.pgExecutor
      ? new PostgresInboxStore(options.pgExecutor, { nowMs })
      : new InMemoryInboxStore({ nowMs }));

  const inboundEndpointStore =
    options.inboundEndpointStore ??
    (options.pgExecutor
      ? new PostgresWebhookInboundEndpointStore(options.pgExecutor)
      : new InMemoryWebhookInboundEndpointStore({ nowMs }));

  const outboundSubscriptionStore =
    options.outboundSubscriptionStore ??
    (options.pgExecutor
      ? new PostgresWebhookOutboundSubscriptionStore(options.pgExecutor)
      : new InMemoryWebhookOutboundSubscriptionStore({ nowMs }));

  const sseHub =
    options.sseHub ??
    new SseHub({
      ...(options.heartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
        : {}),
      nowMs,
    });

  const bus = new PlatformEventBus({ dedupStore });
  const unsubInbox = registerInboxProjector(bus, {
    store: inboxStore,
    sseHub,
    ...(options.inboxMapper ? { mapper: options.inboxMapper } : {}),
  });

  const webhookEgress = new WebhookEgressDispatcher({
    subscriptionStore: outboundSubscriptionStore,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.resolveHostname ? { resolveHostname: options.resolveHostname } : {}),
    ...(options.allowPrivateNetworkUrls !== undefined
      ? { allowPrivateNetworkUrls: options.allowPrivateNetworkUrls }
      : {}),
    nowMs,
  });
  const unsubWebhook = webhookEgress.registerOnBus(bus);

  const outboxStores = options.domainOutboxStore
    ? [outboxStore, options.domainOutboxStore]
    : [outboxStore];
  const relay = new OutboxRelay({
    outboxStores,
    bus,
    ...(options.relayPollIntervalMs !== undefined
      ? { pollIntervalMs: options.relayPollIntervalMs }
      : {}),
    nowMs,
  });

  if (options.autoStartRelay) {
    relay.start();
  }

  return {
    outboxStore,
    ...(options.domainOutboxStore ? { domainOutboxStore: options.domainOutboxStore } : {}),
    dedupStore,
    bus,
    relay,
    inboxStore,
    sseHub,
    inboundEndpointStore,
    outboundSubscriptionStore,
    webhookEgress,
    close(): void {
      relay.stop();
      unsubInbox();
      unsubWebhook();
      sseHub.close();
    },
  };
}
