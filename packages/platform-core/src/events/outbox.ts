import { randomUUID } from 'node:crypto';
import type {
  DomainSqlExecutor,
  EventOutboxRecord,
  EventOutboxStatus,
  PlatformEvent,
} from '@local-bi/contracts';
import type { PgSqlExecutor } from '../control-plane/pg-executor.ts';

export const PLATFORM_EVENTS_NOTIFY_CHANNEL = 'platform_events' as const;

export type OutboxTableName = 'control.event_outbox' | 'domain_oltp.event_outbox';

export interface EmitPlatformEventInput {
  readonly eventId?: string;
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
  readonly occurredAt?: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly maxAttempts?: number;
}

export interface EventOutboxEnqueueResult {
  readonly record: EventOutboxRecord;
  readonly deduplicated: boolean;
}

export type OutboxNotifyListener = (notificationPayload: string) => void;

export interface EventOutboxStore {
  readonly tableName: OutboxTableName;
  enqueue(input: EmitPlatformEventInput): Promise<EventOutboxEnqueueResult>;
  claimBatch(options: {
    readonly workerId: string;
    readonly limit: number;
    readonly nowMs?: number;
  }): Promise<readonly EventOutboxRecord[]>;
  markDispatched(outboxId: string, nowMs?: number): Promise<void>;
  markRetryOrDeadLetter(input: {
    readonly outboxId: string;
    readonly error: string;
    readonly nextAttemptAt: string;
    readonly deadLetter: boolean;
  }): Promise<EventOutboxRecord | null>;
  getByEventId(eventId: string): Promise<EventOutboxRecord | null>;
  listByStatus(status: EventOutboxStatus, limit?: number): Promise<readonly EventOutboxRecord[]>;
  onNotify?(listener: OutboxNotifyListener): () => void;
}

export function normalizePlatformEvent(
  input: EmitPlatformEventInput,
  nowMs: number = Date.now(),
): PlatformEvent {
  const eventType = input.eventType.trim();
  const domainId = input.domainId.trim();
  const source = input.source.trim();
  if (!eventType) {
    throw new Error('PlatformEvent.eventType must be a non-empty string');
  }
  if (!domainId) {
    throw new Error('PlatformEvent.domainId must be a non-empty string');
  }
  if (!source) {
    throw new Error('PlatformEvent.source must be a non-empty string');
  }

  const eventId = input.eventId?.trim() || `evt_${randomUUID().replace(/-/g, '')}`;
  const occurredAt = input.occurredAt?.trim() || new Date(nowMs).toISOString();

  const mergedMetadata: Record<string, unknown> = {
    ...(input.metadata ?? {}),
  };
  if (input.targetUserIds && input.targetUserIds.length > 0) {
    mergedMetadata.targetUserIds = Array.from(
      new Set(input.targetUserIds.map((u) => u.trim()).filter(Boolean)),
    );
  }
  if (input.dedupGroupKey) {
    mergedMetadata.dedupGroupKey = input.dedupGroupKey.trim();
  }
  if (input.correlationId) {
    mergedMetadata.correlationId = input.correlationId.trim();
  }
  if (input.causationId) {
    mergedMetadata.causationId = input.causationId.trim();
  }
  if (input.idempotencyKey) {
    mergedMetadata.idempotencyKey = input.idempotencyKey.trim();
  }

  return {
    eventId,
    eventType,
    domainId,
    source,
    aggregateType: input.aggregateType ?? null,
    aggregateId: input.aggregateId ?? null,
    actorUserId: input.actorUserId ?? null,
    ...(Array.isArray(mergedMetadata.targetUserIds)
      ? { targetUserIds: mergedMetadata.targetUserIds as readonly string[] }
      : {}),
    ...(typeof mergedMetadata.dedupGroupKey === 'string'
      ? { dedupGroupKey: mergedMetadata.dedupGroupKey }
      : {}),
    ...(typeof mergedMetadata.correlationId === 'string'
      ? { correlationId: mergedMetadata.correlationId }
      : {}),
    ...(typeof mergedMetadata.causationId === 'string'
      ? { causationId: mergedMetadata.causationId }
      : {}),
    ...(typeof mergedMetadata.idempotencyKey === 'string'
      ? { idempotencyKey: mergedMetadata.idempotencyKey }
      : {}),
    occurredAt,
    payload: { ...input.payload },
    metadata: mergedMetadata,
  };
}

export function outboxRecordToPlatformEvent(record: EventOutboxRecord): PlatformEvent {
  const meta = record.metadata ?? {};
  const targetUserIds = Array.isArray(meta.targetUserIds)
    ? meta.targetUserIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : undefined;
  return {
    eventId: record.eventId,
    eventType: record.eventType,
    domainId: record.domainId,
    source: record.source,
    aggregateType: record.aggregateType,
    aggregateId: record.aggregateId,
    actorUserId: record.actorUserId,
    ...(targetUserIds && targetUserIds.length > 0 ? { targetUserIds } : {}),
    ...(typeof meta.dedupGroupKey === 'string' ? { dedupGroupKey: meta.dedupGroupKey } : {}),
    ...(typeof meta.correlationId === 'string' ? { correlationId: meta.correlationId } : {}),
    ...(typeof meta.causationId === 'string' ? { causationId: meta.causationId } : {}),
    ...(typeof meta.idempotencyKey === 'string' ? { idempotencyKey: meta.idempotencyKey } : {}),
    occurredAt: record.occurredAt,
    payload: record.payload,
    metadata: meta,
  };
}

export class InMemoryEventOutboxStore implements EventOutboxStore {
  readonly tableName: OutboxTableName;
  private readonly recordsById = new Map<string, EventOutboxRecord>();
  private readonly idByEventId = new Map<string, string>();
  private readonly notifyListeners = new Set<OutboxNotifyListener>();
  private readonly nowMs: () => number;

  constructor(options?: { readonly tableName?: OutboxTableName; readonly nowMs?: () => number }) {
    this.tableName = options?.tableName ?? 'control.event_outbox';
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  onNotify(listener: OutboxNotifyListener): () => void {
    this.notifyListeners.add(listener);
    return () => {
      this.notifyListeners.delete(listener);
    };
  }

  private emitNotify(record: EventOutboxRecord): void {
    const payload = JSON.stringify({
      outboxId: record.outboxId,
      eventId: record.eventId,
      domainId: record.domainId,
      eventType: record.eventType,
      tableName: this.tableName,
    });
    for (const listener of this.notifyListeners) {
      try {
        listener(payload);
      } catch {
        // Never allow listener errors to break transactional enqueue.
      }
    }
  }

  async enqueue(input: EmitPlatformEventInput): Promise<EventOutboxEnqueueResult> {
    const now = this.nowMs();
    const normalized = normalizePlatformEvent(input, now);
    const existingId = this.idByEventId.get(normalized.eventId);
    if (existingId) {
      const existing = this.recordsById.get(existingId);
      if (existing) {
        return { record: existing, deduplicated: true };
      }
    }

    const outboxId = `obx_${randomUUID().replace(/-/g, '')}`;
    const nowIso = new Date(now).toISOString();
    const maxAttempts =
      input.maxAttempts !== undefined && Number.isInteger(input.maxAttempts) && input.maxAttempts >= 1
        ? input.maxAttempts
        : 5;

    const record: EventOutboxRecord = {
      outboxId,
      eventId: normalized.eventId,
      domainId: normalized.domainId,
      eventType: normalized.eventType,
      source: normalized.source,
      aggregateType: normalized.aggregateType ?? null,
      aggregateId: normalized.aggregateId ?? null,
      actorUserId: normalized.actorUserId ?? null,
      payload: normalized.payload,
      metadata: normalized.metadata ?? {},
      status: 'pending',
      attempts: 0,
      maxAttempts,
      nextAttemptAt: nowIso,
      lockedAt: null,
      lockedBy: null,
      lastError: null,
      occurredAt: normalized.occurredAt,
      createdAt: nowIso,
      dispatchedAt: null,
    };

    this.recordsById.set(outboxId, record);
    this.idByEventId.set(normalized.eventId, outboxId);
    this.emitNotify(record);
    return { record, deduplicated: false };
  }

  async claimBatch(options: {
    readonly workerId: string;
    readonly limit: number;
    readonly nowMs?: number;
  }): Promise<readonly EventOutboxRecord[]> {
    const now = options.nowMs ?? this.nowMs();
    const nowIso = new Date(now).toISOString();
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit)));

    const candidates = Array.from(this.recordsById.values())
      .filter((r) => r.status === 'pending' && Date.parse(r.nextAttemptAt) <= now)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);

    const claimed: EventOutboxRecord[] = [];
    for (const candidate of candidates) {
      const updated: EventOutboxRecord = {
        ...candidate,
        status: 'processing',
        attempts: candidate.attempts + 1,
        lockedAt: nowIso,
        lockedBy: options.workerId,
      };
      this.recordsById.set(candidate.outboxId, updated);
      claimed.push(updated);
    }
    return claimed;
  }

  async markDispatched(outboxId: string, nowMs?: number): Promise<void> {
    const existing = this.recordsById.get(outboxId);
    if (!existing) {
      return;
    }
    const nowIso = new Date(nowMs ?? this.nowMs()).toISOString();
    this.recordsById.set(outboxId, {
      ...existing,
      status: 'dispatched',
      lockedAt: null,
      lockedBy: null,
      lastError: null,
      dispatchedAt: nowIso,
    });
  }

  async markRetryOrDeadLetter(input: {
    readonly outboxId: string;
    readonly error: string;
    readonly nextAttemptAt: string;
    readonly deadLetter: boolean;
  }): Promise<EventOutboxRecord | null> {
    const existing = this.recordsById.get(input.outboxId);
    if (!existing) {
      return null;
    }
    const updated: EventOutboxRecord = {
      ...existing,
      status: input.deadLetter ? 'dead_letter' : 'pending',
      lockedAt: null,
      lockedBy: null,
      lastError: input.error.slice(0, 1024),
      nextAttemptAt: input.nextAttemptAt,
    };
    this.recordsById.set(input.outboxId, updated);
    return updated;
  }

  async getByEventId(eventId: string): Promise<EventOutboxRecord | null> {
    const id = this.idByEventId.get(eventId);
    return id ? (this.recordsById.get(id) ?? null) : null;
  }

  async listByStatus(
    status: EventOutboxStatus,
    limit: number = 100,
  ): Promise<readonly EventOutboxRecord[]> {
    return Array.from(this.recordsById.values())
      .filter((r) => r.status === status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, Math.floor(limit)));
  }
}

interface PgOutboxRow {
  readonly outbox_id: string;
  readonly event_id: string;
  readonly domain_id: string;
  readonly event_type: string;
  readonly source: string;
  readonly aggregate_type: string | null;
  readonly aggregate_id: string | null;
  readonly actor_user_id: string | null;
  readonly payload_json: Record<string, unknown>;
  readonly metadata_json: Record<string, unknown>;
  readonly status: EventOutboxStatus;
  readonly attempts: number;
  readonly max_attempts: number;
  readonly next_attempt_at: Date | string;
  readonly locked_at: Date | string | null;
  readonly locked_by: string | null;
  readonly last_error: string | null;
  readonly occurred_at: Date | string;
  readonly created_at: Date | string;
  readonly dispatched_at: Date | string | null;
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : String(value);
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function mapPgOutboxRow(row: PgOutboxRow): EventOutboxRecord {
  return {
    outboxId: row.outbox_id,
    eventId: row.event_id,
    domainId: row.domain_id,
    eventType: row.event_type,
    source: row.source,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    actorUserId: row.actor_user_id,
    payload: row.payload_json ?? {},
    metadata: row.metadata_json ?? {},
    status: row.status,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAt: toIso(row.next_attempt_at),
    lockedAt: toIsoOrNull(row.locked_at),
    lockedBy: row.locked_by,
    lastError: row.last_error,
    occurredAt: toIso(row.occurred_at),
    createdAt: toIso(row.created_at),
    dispatchedAt: toIsoOrNull(row.dispatched_at),
  };
}

const ALLOWED_OUTBOX_TABLES = new Set<OutboxTableName>([
  'control.event_outbox',
  'domain_oltp.event_outbox',
]);

/**
 * PostgreSQL transactional outbox store using `FOR UPDATE SKIP LOCKED` for lock-free
 * multi-replica batch claiming and `pg_notify('platform_events', ...)` for near-instant wakeup.
 */
export class PostgresEventOutboxStore implements EventOutboxStore {
  readonly tableName: OutboxTableName;
  private readonly executor: PgSqlExecutor | DomainSqlExecutor;
  private readonly nowMs: () => number;
  private readonly emitPgNotify: boolean;

  constructor(
    executor: PgSqlExecutor | DomainSqlExecutor,
    options?: {
      readonly tableName?: OutboxTableName;
      readonly nowMs?: () => number;
      readonly emitPgNotify?: boolean;
    },
  ) {
    const tableName = options?.tableName ?? 'control.event_outbox';
    if (!ALLOWED_OUTBOX_TABLES.has(tableName)) {
      throw new Error(`Unsupported outbox table: ${String(tableName)}`);
    }
    this.tableName = tableName;
    this.executor = executor;
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.emitPgNotify = options?.emitPgNotify !== false;
  }

  async enqueue(input: EmitPlatformEventInput): Promise<EventOutboxEnqueueResult> {
    const now = this.nowMs();
    const normalized = normalizePlatformEvent(input, now);
    const outboxId = `obx_${randomUUID().replace(/-/g, '')}`;
    const nowIso = new Date(now).toISOString();
    const maxAttempts =
      input.maxAttempts !== undefined && Number.isInteger(input.maxAttempts) && input.maxAttempts >= 1
        ? input.maxAttempts
        : 5;

    const inserted = await this.executor.query<PgOutboxRow>(
      `INSERT INTO ${this.tableName} (
        outbox_id,
        event_id,
        domain_id,
        event_type,
        source,
        aggregate_type,
        aggregate_id,
        actor_user_id,
        payload_json,
        metadata_json,
        status,
        attempts,
        max_attempts,
        next_attempt_at,
        occurred_at,
        created_at
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        $9::jsonb, $10::jsonb, 'pending', 0, $11,
        $12::timestamptz, $13::timestamptz, $12::timestamptz
      )
      ON CONFLICT (event_id) DO NOTHING
      RETURNING *;`,
      [
        outboxId,
        normalized.eventId,
        normalized.domainId,
        normalized.eventType,
        normalized.source,
        normalized.aggregateType ?? null,
        normalized.aggregateId ?? null,
        normalized.actorUserId ?? null,
        JSON.stringify(normalized.payload),
        JSON.stringify(normalized.metadata ?? {}),
        maxAttempts,
        nowIso,
        normalized.occurredAt,
      ],
    );

    if (inserted.rows.length > 0) {
      const record = mapPgOutboxRow(inserted.rows[0]!);
      if (this.emitPgNotify) {
        const notifyPayload = JSON.stringify({
          outboxId: record.outboxId,
          eventId: record.eventId,
          domainId: record.domainId,
          eventType: record.eventType,
          tableName: this.tableName,
        });
        await this.executor.query('SELECT pg_notify($1, $2);', [
          PLATFORM_EVENTS_NOTIFY_CHANNEL,
          notifyPayload,
        ]);
      }
      return { record, deduplicated: false };
    }

    const existing = await this.getByEventId(normalized.eventId);
    if (!existing) {
      throw new Error(`Outbox conflict on event_id=${normalized.eventId} but row not found`);
    }
    return { record: existing, deduplicated: true };
  }

  async claimBatch(options: {
    readonly workerId: string;
    readonly limit: number;
    readonly nowMs?: number;
  }): Promise<readonly EventOutboxRecord[]> {
    const nowIso = new Date(options.nowMs ?? this.nowMs()).toISOString();
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit)));

    const res = await this.executor.query<PgOutboxRow>(
      `WITH claimed AS (
        SELECT outbox_id
        FROM ${this.tableName}
        WHERE status = 'pending'
          AND next_attempt_at <= $1::timestamptz
        ORDER BY created_at ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED
      )
      UPDATE ${this.tableName} AS o
      SET status = 'processing',
          attempts = o.attempts + 1,
          locked_at = $1::timestamptz,
          locked_by = $3
      FROM claimed
      WHERE o.outbox_id = claimed.outbox_id
      RETURNING o.*;`,
      [nowIso, limit, options.workerId],
    );

    return res.rows.map(mapPgOutboxRow);
  }

  async markDispatched(outboxId: string, nowMs?: number): Promise<void> {
    const nowIso = new Date(nowMs ?? this.nowMs()).toISOString();
    await this.executor.query(
      `UPDATE ${this.tableName}
       SET status = 'dispatched',
           locked_at = NULL,
           locked_by = NULL,
           last_error = NULL,
           dispatched_at = $2::timestamptz
       WHERE outbox_id = $1;`,
      [outboxId, nowIso],
    );
  }

  async markRetryOrDeadLetter(input: {
    readonly outboxId: string;
    readonly error: string;
    readonly nextAttemptAt: string;
    readonly deadLetter: boolean;
  }): Promise<EventOutboxRecord | null> {
    const nextStatus: EventOutboxStatus = input.deadLetter ? 'dead_letter' : 'pending';
    const res = await this.executor.query<PgOutboxRow>(
      `UPDATE ${this.tableName}
       SET status = $2,
           locked_at = NULL,
           locked_by = NULL,
           last_error = $3,
           next_attempt_at = $4::timestamptz
       WHERE outbox_id = $1
       RETURNING *;`,
      [input.outboxId, nextStatus, input.error.slice(0, 1024), input.nextAttemptAt],
    );
    const row = res.rows[0];
    return row ? mapPgOutboxRow(row) : null;
  }

  async getByEventId(eventId: string): Promise<EventOutboxRecord | null> {
    const res = await this.executor.query<PgOutboxRow>(
      `SELECT * FROM ${this.tableName} WHERE event_id = $1 LIMIT 1;`,
      [eventId],
    );
    const row = res.rows[0];
    return row ? mapPgOutboxRow(row) : null;
  }

  async listByStatus(
    status: EventOutboxStatus,
    limit: number = 100,
  ): Promise<readonly EventOutboxRecord[]> {
    const res = await this.executor.query<PgOutboxRow>(
      `SELECT * FROM ${this.tableName}
       WHERE status = $1
       ORDER BY created_at DESC
       LIMIT $2;`,
      [status, Math.max(1, Math.min(500, Math.floor(limit)))],
    );
    return res.rows.map(mapPgOutboxRow);
  }
}

function isEventOutboxStore(value: unknown): value is EventOutboxStore {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as EventOutboxStore).enqueue === 'function' &&
    typeof (value as EventOutboxStore).claimBatch === 'function'
  );
}

/**
 * Enqueues a domain event inside the caller's `domain_oltp` transaction (`domain_oltp.event_outbox`),
 * ensuring business state mutations and event publication commit or roll back atomically.
 * Also accepts an `EventOutboxStore` directly for Zero-Docker development and tests.
 */
export async function emitDomainEvent(
  txOrStore: DomainSqlExecutor | PgSqlExecutor | EventOutboxStore,
  event: EmitPlatformEventInput,
): Promise<EventOutboxEnqueueResult> {
  if (isEventOutboxStore(txOrStore)) {
    return txOrStore.enqueue(event);
  }
  const pgOutbox = new PostgresEventOutboxStore(txOrStore, {
    tableName: 'domain_oltp.event_outbox',
  });
  return pgOutbox.enqueue(event);
}

/**
 * Enqueues a platform event into the control-plane outbox (`control.event_outbox`).
 */
export async function emitPlatformEvent(
  outboxStore: EventOutboxStore,
  event: EmitPlatformEventInput,
): Promise<EventOutboxEnqueueResult> {
  return outboxStore.enqueue(event);
}
