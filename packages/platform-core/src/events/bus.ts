import { randomUUID } from 'node:crypto';
import type { EventOutboxRecord, PlatformEvent } from '@local-bi/contracts';
import type { PgSqlExecutor } from '../control-plane/pg-executor.ts';
import { outboxRecordToPlatformEvent, type EventOutboxStore } from './outbox.ts';

/**
 * Matches an event type against a subscription pattern:
 * - `'*'` matches all event types
 * - `'orders.*'` matches `'orders.created'`, `'orders.item.updated'`, etc.
 * - `'webhook.received'` matches exact event type
 */
export function matchesEventPattern(eventType: string, pattern: string): boolean {
  const normalizedEvent = eventType.trim();
  const normalizedPattern = pattern.trim();
  if (!normalizedEvent || !normalizedPattern) {
    return false;
  }
  if (normalizedPattern === '*') {
    return true;
  }
  if (normalizedPattern.endsWith('.*')) {
    const prefix = normalizedPattern.slice(0, -1); // keep trailing '.'
    return normalizedEvent.startsWith(prefix);
  }
  if (normalizedPattern.endsWith('*')) {
    const prefix = normalizedPattern.slice(0, -1);
    return normalizedEvent.startsWith(prefix);
  }
  return normalizedEvent === normalizedPattern;
}

export function matchesAnyEventPattern(eventType: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesEventPattern(eventType, pattern));
}

export interface EventConsumerDedupStore {
  hasProcessed(consumerId: string, eventId: string): Promise<boolean>;
  /**
   * Atomically records `(consumerId, eventId)` as processed.
   * Returns `true` if newly inserted, `false` if already present.
   */
  markProcessed(consumerId: string, eventId: string, domainId: string): Promise<boolean>;
}

export class InMemoryEventConsumerDedupStore implements EventConsumerDedupStore {
  private readonly seen = new Map<string, string>();

  async hasProcessed(consumerId: string, eventId: string): Promise<boolean> {
    return this.seen.has(`${consumerId}::${eventId}`);
  }

  async markProcessed(consumerId: string, eventId: string, _domainId: string): Promise<boolean> {
    const key = `${consumerId}::${eventId}`;
    if (this.seen.has(key)) {
      return false;
    }
    this.seen.set(key, new Date().toISOString());
    return true;
  }
}

export class PostgresEventConsumerDedupStore implements EventConsumerDedupStore {
  private readonly executor: PgSqlExecutor;

  constructor(executor: PgSqlExecutor) {
    this.executor = executor;
  }

  async hasProcessed(consumerId: string, eventId: string): Promise<boolean> {
    const res = await this.executor.query<{ readonly exists_flag: number }>(
      `SELECT 1 AS exists_flag
       FROM control.event_consumer_dedup
       WHERE consumer_id = $1 AND event_id = $2
       LIMIT 1;`,
      [consumerId, eventId],
    );
    return res.rows.length > 0;
  }

  async markProcessed(consumerId: string, eventId: string, domainId: string): Promise<boolean> {
    const res = await this.executor.query<{ readonly event_id: string }>(
      `INSERT INTO control.event_consumer_dedup (consumer_id, event_id, domain_id, processed_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (consumer_id, event_id) DO NOTHING
       RETURNING event_id;`,
      [consumerId, eventId, domainId],
    );
    return res.rows.length > 0;
  }
}

export type PlatformEventHandler = (event: PlatformEvent) => Promise<void> | void;

export interface EventBusDispatchOutcome {
  readonly consumerId: string;
  readonly status: 'delivered' | 'deduplicated' | 'failed';
  readonly error?: string;
}

export interface EventBusPublishResult {
  readonly eventId: string;
  readonly outcomes: readonly EventBusDispatchOutcome[];
  readonly allSucceeded: boolean;
}

interface RegisteredSubscription {
  readonly consumerId: string;
  readonly patterns: readonly string[];
  readonly handler: PlatformEventHandler;
}

export class PlatformEventBus {
  private readonly dedupStore: EventConsumerDedupStore;
  private readonly subscriptions: RegisteredSubscription[] = [];

  constructor(options?: { readonly dedupStore?: EventConsumerDedupStore }) {
    this.dedupStore = options?.dedupStore ?? new InMemoryEventConsumerDedupStore();
  }

  getDedupStore(): EventConsumerDedupStore {
    return this.dedupStore;
  }

  subscribe(
    consumerId: string,
    patterns: string | readonly string[],
    handler: PlatformEventHandler,
  ): () => void {
    const normalizedId = consumerId.trim();
    if (!normalizedId) {
      throw new Error('PlatformEventBus consumerId must be non-empty');
    }
    const normalizedPatterns = (Array.isArray(patterns) ? patterns : [patterns])
      .map((p) => p.trim())
      .filter(Boolean);
    if (normalizedPatterns.length === 0) {
      throw new Error(`PlatformEventBus consumer "${normalizedId}" requires at least one pattern`);
    }

    const entry: RegisteredSubscription = {
      consumerId: normalizedId,
      patterns: normalizedPatterns,
      handler,
    };
    this.subscriptions.push(entry);

    return () => {
      const idx = this.subscriptions.indexOf(entry);
      if (idx >= 0) {
        this.subscriptions.splice(idx, 1);
      }
    };
  }

  async publish(event: PlatformEvent): Promise<EventBusPublishResult> {
    const outcomes: EventBusDispatchOutcome[] = [];

    for (const sub of [...this.subscriptions]) {
      if (!matchesAnyEventPattern(event.eventType, sub.patterns)) {
        continue;
      }

      const alreadyProcessed = await this.dedupStore.hasProcessed(sub.consumerId, event.eventId);
      if (alreadyProcessed) {
        outcomes.push({
          consumerId: sub.consumerId,
          status: 'deduplicated',
        });
        continue;
      }

      try {
        await sub.handler(event);
        await this.dedupStore.markProcessed(sub.consumerId, event.eventId, event.domainId);
        outcomes.push({
          consumerId: sub.consumerId,
          status: 'delivered',
        });
      } catch (err) {
        outcomes.push({
          consumerId: sub.consumerId,
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const allSucceeded = outcomes.every((o) => o.status !== 'failed');
    return {
      eventId: event.eventId,
      outcomes,
      allSucceeded,
    };
  }
}

export interface OutboxRelayOptions {
  readonly outboxStores: readonly EventOutboxStore[];
  readonly bus: PlatformEventBus;
  readonly workerId?: string;
  readonly batchSize?: number;
  readonly pollIntervalMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly nowMs?: () => number;
  readonly onDeadLetter?: (record: EventOutboxRecord, error: string) => void;
}

export interface OutboxRelayCycleReport {
  readonly claimed: number;
  readonly dispatched: number;
  readonly retried: number;
  readonly deadLettered: number;
}

/**
 * Polls one or more `EventOutboxStore` instances (`control.event_outbox` and/or
 * `domain_oltp.event_outbox`), dispatches claimed rows through `PlatformEventBus`,
 * and handles exponential backoff retries and dead-letter transitions.
 */
export class OutboxRelay {
  private readonly outboxStores: readonly EventOutboxStore[];
  private readonly bus: PlatformEventBus;
  private readonly workerId: string;
  private readonly batchSize: number;
  private readonly pollIntervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly nowMs: () => number;
  private readonly onDeadLetter?: (record: EventOutboxRecord, error: string) => void;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly unsubNotify: Array<() => void> = [];
  private inFlight: Promise<OutboxRelayCycleReport> | null = null;

  constructor(options: OutboxRelayOptions) {
    this.outboxStores = options.outboxStores;
    this.bus = options.bus;
    this.workerId = options.workerId?.trim() || `relay_${randomUUID().slice(0, 8)}`;
    this.batchSize = Math.max(1, Math.min(200, Math.floor(options.batchSize ?? 50)));
    this.pollIntervalMs = Math.max(50, Math.floor(options.pollIntervalMs ?? 2_000));
    this.baseBackoffMs = Math.max(50, Math.floor(options.baseBackoffMs ?? 1_000));
    this.maxBackoffMs = Math.max(this.baseBackoffMs, Math.floor(options.maxBackoffMs ?? 60_000));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onDeadLetter = options.onDeadLetter;
  }

  private computeBackoffMs(attempts: number): number {
    const exp = Math.max(0, attempts - 1);
    return Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** exp);
  }

  async relayOnce(): Promise<OutboxRelayCycleReport> {
    if (this.inFlight) {
      return this.inFlight;
    }

    const cycle = (async (): Promise<OutboxRelayCycleReport> => {
      let claimed = 0;
      let dispatched = 0;
      let retried = 0;
      let deadLettered = 0;

      for (const store of this.outboxStores) {
        const now = this.nowMs();
        const rows = await store.claimBatch({
          workerId: this.workerId,
          limit: this.batchSize,
          nowMs: now,
        });
        claimed += rows.length;

        for (const row of rows) {
          const event = outboxRecordToPlatformEvent(row);
          const result = await this.bus.publish(event);
          if (result.allSucceeded) {
            await store.markDispatched(row.outboxId, this.nowMs());
            dispatched += 1;
          } else {
            const failedErrors = result.outcomes
              .filter((o) => o.status === 'failed')
              .map((o) => `${o.consumerId}: ${o.error ?? 'unknown error'}`)
              .join('; ');
            const isDeadLetter = row.attempts >= row.maxAttempts;
            const nextAttemptAt = new Date(
              this.nowMs() + this.computeBackoffMs(row.attempts),
            ).toISOString();
            const updated = await store.markRetryOrDeadLetter({
              outboxId: row.outboxId,
              error: failedErrors || 'Event consumer dispatch failed',
              nextAttemptAt,
              deadLetter: isDeadLetter,
            });
            if (isDeadLetter) {
              deadLettered += 1;
              if (updated && this.onDeadLetter) {
                this.onDeadLetter(updated, failedErrors);
              }
            } else {
              retried += 1;
            }
          }
        }
      }

      return { claimed, dispatched, retried, deadLettered };
    })().finally(() => {
      if (this.inFlight === cycle) {
        this.inFlight = null;
      }
    });

    this.inFlight = cycle;
    return cycle;
  }

  start(): void {
    if (this.pollTimer !== null) {
      return;
    }
    for (const store of this.outboxStores) {
      if (store.onNotify) {
        this.unsubNotify.push(
          store.onNotify(() => {
            void this.relayOnce().catch(() => {});
          }),
        );
      }
    }
    this.pollTimer = setInterval(() => {
      void this.relayOnce().catch(() => {});
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  stop(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    while (this.unsubNotify.length > 0) {
      const fn = this.unsubNotify.pop();
      fn?.();
    }
  }
}
