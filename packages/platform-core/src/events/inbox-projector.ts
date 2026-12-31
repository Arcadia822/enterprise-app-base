import { randomUUID } from 'node:crypto';
import type {
  InboxItem,
  InboxItemSeverity,
  InboxItemStatus,
  PlatformEvent,
} from '@local-bi/contracts';
import type { PgSqlExecutor } from '../control-plane/pg-executor.ts';
import type { PlatformEventBus } from './bus.ts';
import type { SseHub } from './sse-hub.ts';

export interface UpsertInboxItemInput {
  readonly domainId: string;
  readonly userId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly title: string;
  readonly body: string;
  readonly severity?: InboxItemSeverity;
  readonly dedupGroupKey?: string | null;
  readonly actionUrl?: string | null;
  readonly resourceKind?: string | null;
  readonly resourceId?: string | null;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface ListInboxItemsOptions {
  readonly domainId: string;
  readonly userId: string;
  readonly status?: InboxItemStatus | 'all';
  readonly limit?: number;
  readonly offset?: number;
}

export interface ListInboxItemsResult {
  readonly items: readonly InboxItem[];
  readonly unreadCount: number;
  readonly total: number;
}

export interface InboxStore {
  upsertFromEvent(input: UpsertInboxItemInput): Promise<InboxItem>;
  listForUser(options: ListInboxItemsOptions): Promise<ListInboxItemsResult>;
  getById(domainId: string, userId: string, id: string): Promise<InboxItem | null>;
  markRead(domainId: string, userId: string, id: string): Promise<InboxItem | null>;
  markAllRead(domainId: string, userId: string): Promise<number>;
  archive(domainId: string, userId: string, id: string): Promise<InboxItem | null>;
}

export class InMemoryInboxStore implements InboxStore {
  private readonly itemsById = new Map<string, InboxItem>();
  private readonly nowMs: () => number;

  constructor(options?: { readonly nowMs?: () => number }) {
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  async upsertFromEvent(input: UpsertInboxItemInput): Promise<InboxItem> {
    const nowIso = new Date(this.nowMs()).toISOString();
    const dedupKey = input.dedupGroupKey?.trim() || null;

    if (dedupKey) {
      for (const existing of this.itemsById.values()) {
        if (
          existing.domainId === input.domainId &&
          existing.userId === input.userId &&
          existing.dedupGroupKey === dedupKey &&
          existing.status !== 'archived'
        ) {
          const coalesced: InboxItem = {
            ...existing,
            eventId: input.eventId,
            eventType: input.eventType,
            title: input.title,
            body: input.body,
            severity: input.severity ?? existing.severity,
            status: 'unread',
            occurrenceCount: existing.occurrenceCount + 1,
            actionUrl: input.actionUrl ?? existing.actionUrl,
            resourceKind: input.resourceKind ?? existing.resourceKind,
            resourceId: input.resourceId ?? existing.resourceId,
            payload: input.payload ?? existing.payload,
            readAt: null,
            updatedAt: nowIso,
          };
          this.itemsById.set(existing.id, coalesced);
          return coalesced;
        }
      }
    }

    const item: InboxItem = {
      id: `ibx_${randomUUID().replace(/-/g, '')}`,
      domainId: input.domainId,
      userId: input.userId,
      eventId: input.eventId,
      eventType: input.eventType,
      title: input.title,
      body: input.body,
      severity: input.severity ?? 'info',
      status: 'unread',
      dedupGroupKey: dedupKey,
      occurrenceCount: 1,
      actionUrl: input.actionUrl ?? null,
      resourceKind: input.resourceKind ?? null,
      resourceId: input.resourceId ?? null,
      payload: input.payload ?? {},
      readAt: null,
      archivedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.itemsById.set(item.id, item);
    return item;
  }

  async listForUser(options: ListInboxItemsOptions): Promise<ListInboxItemsResult> {
    const allForUser = Array.from(this.itemsById.values())
      .filter((item) => item.domainId === options.domainId && item.userId === options.userId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const unreadCount = allForUser.filter((item) => item.status === 'unread').length;
    const filtered =
      !options.status || options.status === 'all'
        ? allForUser.filter((item) => item.status !== 'archived')
        : allForUser.filter((item) => item.status === options.status);

    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));

    return {
      items: filtered.slice(offset, offset + limit),
      unreadCount,
      total: filtered.length,
    };
  }

  async getById(domainId: string, userId: string, id: string): Promise<InboxItem | null> {
    const item = this.itemsById.get(id);
    if (!item || item.domainId !== domainId || item.userId !== userId) {
      return null;
    }
    return item;
  }

  async markRead(domainId: string, userId: string, id: string): Promise<InboxItem | null> {
    const item = await this.getById(domainId, userId, id);
    if (!item) {
      return null;
    }
    if (item.status === 'archived') {
      return item;
    }
    const nowIso = new Date(this.nowMs()).toISOString();
    const updated: InboxItem = {
      ...item,
      status: 'read',
      readAt: item.readAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.itemsById.set(id, updated);
    return updated;
  }

  async markAllRead(domainId: string, userId: string): Promise<number> {
    const nowIso = new Date(this.nowMs()).toISOString();
    let count = 0;
    for (const [id, item] of this.itemsById.entries()) {
      if (item.domainId === domainId && item.userId === userId && item.status === 'unread') {
        this.itemsById.set(id, {
          ...item,
          status: 'read',
          readAt: nowIso,
          updatedAt: nowIso,
        });
        count += 1;
      }
    }
    return count;
  }

  async archive(domainId: string, userId: string, id: string): Promise<InboxItem | null> {
    const item = await this.getById(domainId, userId, id);
    if (!item) {
      return null;
    }
    const nowIso = new Date(this.nowMs()).toISOString();
    const updated: InboxItem = {
      ...item,
      status: 'archived',
      archivedAt: item.archivedAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.itemsById.set(id, updated);
    return updated;
  }
}

interface PgInboxItemRow {
  readonly id: string;
  readonly domain_id: string;
  readonly user_id: string;
  readonly event_id: string;
  readonly event_type: string;
  readonly title: string;
  readonly body: string;
  readonly severity: InboxItemSeverity;
  readonly status: InboxItemStatus;
  readonly dedup_group_key: string | null;
  readonly occurrence_count: number;
  readonly action_url: string | null;
  readonly resource_kind: string | null;
  readonly resource_id: string | null;
  readonly payload_json: Record<string, unknown>;
  readonly read_at: Date | string | null;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function toIsoOrNull(val: Date | string | null | undefined): string | null {
  if (val === null || val === undefined) {
    return null;
  }
  return val instanceof Date ? val.toISOString() : String(val);
}

function mapPgInboxRow(row: PgInboxItemRow): InboxItem {
  return {
    id: row.id,
    domainId: row.domain_id,
    userId: row.user_id,
    eventId: row.event_id,
    eventType: row.event_type,
    title: row.title,
    body: row.body,
    severity: row.severity,
    status: row.status,
    dedupGroupKey: row.dedup_group_key,
    occurrenceCount: Number(row.occurrence_count),
    actionUrl: row.action_url,
    resourceKind: row.resource_kind,
    resourceId: row.resource_id,
    payload: row.payload_json ?? {},
    readAt: toIsoOrNull(row.read_at),
    archivedAt: toIsoOrNull(row.archived_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

/**
 * PostgreSQL-backed Inbox store targeting `control.inbox_items`, supporting atomic
 * `dedup_group_key` coalescing via the active partial unique index.
 */
export class PostgresInboxStore implements InboxStore {
  private readonly executor: PgSqlExecutor;
  private readonly nowMs: () => number;

  constructor(executor: PgSqlExecutor, options?: { readonly nowMs?: () => number }) {
    this.executor = executor;
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  async upsertFromEvent(input: UpsertInboxItemInput): Promise<InboxItem> {
    const id = `ibx_${randomUUID().replace(/-/g, '')}`;
    const nowIso = new Date(this.nowMs()).toISOString();
    const dedupKey = input.dedupGroupKey?.trim() || null;

    if (dedupKey) {
      const res = await this.executor.query<PgInboxItemRow>(
        `INSERT INTO control.inbox_items (
          id, domain_id, user_id, event_id, event_type, title, body, severity, status,
          dedup_group_key, occurrence_count, action_url, resource_kind, resource_id,
          payload_json, created_at, updated_at
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, 'unread',
          $9, 1, $10, $11, $12, $13::jsonb, $14::timestamptz, $14::timestamptz
        )
        ON CONFLICT (domain_id, user_id, dedup_group_key)
          WHERE dedup_group_key IS NOT NULL AND status <> 'archived'
        DO UPDATE SET
          event_id = EXCLUDED.event_id,
          event_type = EXCLUDED.event_type,
          title = EXCLUDED.title,
          body = EXCLUDED.body,
          severity = EXCLUDED.severity,
          status = 'unread',
          occurrence_count = control.inbox_items.occurrence_count + 1,
          action_url = COALESCE(EXCLUDED.action_url, control.inbox_items.action_url),
          resource_kind = COALESCE(EXCLUDED.resource_kind, control.inbox_items.resource_kind),
          resource_id = COALESCE(EXCLUDED.resource_id, control.inbox_items.resource_id),
          payload_json = EXCLUDED.payload_json,
          read_at = NULL,
          updated_at = EXCLUDED.updated_at
        RETURNING *;`,
        [
          id,
          input.domainId,
          input.userId,
          input.eventId,
          input.eventType,
          input.title,
          input.body,
          input.severity ?? 'info',
          dedupKey,
          input.actionUrl ?? null,
          input.resourceKind ?? null,
          input.resourceId ?? null,
          JSON.stringify(input.payload ?? {}),
          nowIso,
        ],
      );
      return mapPgInboxRow(res.rows[0]!);
    }

    const res = await this.executor.query<PgInboxItemRow>(
      `INSERT INTO control.inbox_items (
        id, domain_id, user_id, event_id, event_type, title, body, severity, status,
        dedup_group_key, occurrence_count, action_url, resource_kind, resource_id,
        payload_json, created_at, updated_at
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, 'unread',
        NULL, 1, $9, $10, $11, $12::jsonb, $13::timestamptz, $13::timestamptz
      )
      RETURNING *;`,
      [
        id,
        input.domainId,
        input.userId,
        input.eventId,
        input.eventType,
        input.title,
        input.body,
        input.severity ?? 'info',
        input.actionUrl ?? null,
        input.resourceKind ?? null,
        input.resourceId ?? null,
        JSON.stringify(input.payload ?? {}),
        nowIso,
      ],
    );
    return mapPgInboxRow(res.rows[0]!);
  }

  async listForUser(options: ListInboxItemsOptions): Promise<ListInboxItemsResult> {
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const statusFilter = options.status ?? 'all';

    const whereStatus =
      statusFilter === 'all' ? "AND status <> 'archived'" : 'AND status = $3';
    const queryParams =
      statusFilter === 'all'
        ? [options.domainId, options.userId, limit, offset]
        : [options.domainId, options.userId, statusFilter, limit, offset];
    const limitParam = statusFilter === 'all' ? '$3' : '$4';
    const offsetParam = statusFilter === 'all' ? '$4' : '$5';

    const [rowsRes, countRes, unreadRes] = await Promise.all([
      this.executor.query<PgInboxItemRow>(
        `SELECT * FROM control.inbox_items
         WHERE domain_id = $1 AND user_id = $2 ${whereStatus}
         ORDER BY updated_at DESC
         LIMIT ${limitParam} OFFSET ${offsetParam};`,
        queryParams,
      ),
      this.executor.query<{ readonly cnt: number | string }>(
        `SELECT COUNT(*) AS cnt FROM control.inbox_items
         WHERE domain_id = $1 AND user_id = $2 ${whereStatus};`,
        statusFilter === 'all'
          ? [options.domainId, options.userId]
          : [options.domainId, options.userId, statusFilter],
      ),
      this.executor.query<{ readonly cnt: number | string }>(
        `SELECT COUNT(*) AS cnt FROM control.inbox_items
         WHERE domain_id = $1 AND user_id = $2 AND status = 'unread';`,
        [options.domainId, options.userId],
      ),
    ]);

    return {
      items: rowsRes.rows.map(mapPgInboxRow),
      total: Number(countRes.rows[0]?.cnt ?? 0),
      unreadCount: Number(unreadRes.rows[0]?.cnt ?? 0),
    };
  }

  async getById(domainId: string, userId: string, id: string): Promise<InboxItem | null> {
    const res = await this.executor.query<PgInboxItemRow>(
      `SELECT * FROM control.inbox_items
       WHERE id = $1 AND domain_id = $2 AND user_id = $3
       LIMIT 1;`,
      [id, domainId, userId],
    );
    const row = res.rows[0];
    return row ? mapPgInboxRow(row) : null;
  }

  async markRead(domainId: string, userId: string, id: string): Promise<InboxItem | null> {
    const nowIso = new Date(this.nowMs()).toISOString();
    const res = await this.executor.query<PgInboxItemRow>(
      `UPDATE control.inbox_items
       SET status = CASE WHEN status = 'archived' THEN 'archived' ELSE 'read' END,
           read_at = COALESCE(read_at, $4::timestamptz),
           updated_at = $4::timestamptz
       WHERE id = $1 AND domain_id = $2 AND user_id = $3
       RETURNING *;`,
      [id, domainId, userId, nowIso],
    );
    const row = res.rows[0];
    return row ? mapPgInboxRow(row) : null;
  }

  async markAllRead(domainId: string, userId: string): Promise<number> {
    const nowIso = new Date(this.nowMs()).toISOString();
    const res = await this.executor.query<{ readonly id: string }>(
      `UPDATE control.inbox_items
       SET status = 'read',
           read_at = $3::timestamptz,
           updated_at = $3::timestamptz
       WHERE domain_id = $1 AND user_id = $2 AND status = 'unread'
       RETURNING id;`,
      [domainId, userId, nowIso],
    );
    return res.rows.length;
  }

  async archive(domainId: string, userId: string, id: string): Promise<InboxItem | null> {
    const nowIso = new Date(this.nowMs()).toISOString();
    const res = await this.executor.query<PgInboxItemRow>(
      `UPDATE control.inbox_items
       SET status = 'archived',
           archived_at = COALESCE(archived_at, $4::timestamptz),
           updated_at = $4::timestamptz
       WHERE id = $1 AND domain_id = $2 AND user_id = $3
       RETURNING *;`,
      [id, domainId, userId, nowIso],
    );
    const row = res.rows[0];
    return row ? mapPgInboxRow(row) : null;
  }
}

export interface InboxProjectionDescriptor {
  readonly userIds: readonly string[];
  readonly title: string;
  readonly body: string;
  readonly severity?: InboxItemSeverity;
  readonly dedupGroupKey?: string | null;
  readonly actionUrl?: string | null;
  readonly resourceKind?: string | null;
  readonly resourceId?: string | null;
}

export type InboxEventProjectorMapper = (
  event: PlatformEvent,
) => InboxProjectionDescriptor | null;

function isValidSeverity(value: unknown): value is InboxItemSeverity {
  return value === 'info' || value === 'success' || value === 'warning' || value === 'error';
}

export function defaultInboxEventMapper(event: PlatformEvent): InboxProjectionDescriptor | null {
  const payload = event.payload ?? {};
  const payloadTargets = Array.isArray(payload.targetUserIds)
    ? payload.targetUserIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : typeof payload.userId === 'string' && payload.userId.trim().length > 0
      ? [payload.userId.trim()]
      : [];

  const userIds = Array.from(
    new Set([...(event.targetUserIds ?? []), ...payloadTargets].map((u) => u.trim()).filter(Boolean)),
  );
  if (userIds.length === 0) {
    return null;
  }

  const title =
    typeof payload.title === 'string' && payload.title.trim().length > 0
      ? payload.title.trim()
      : event.eventType;
  const body =
    typeof payload.body === 'string'
      ? payload.body
      : typeof payload.message === 'string'
        ? payload.message
        : '';
  const severity: InboxItemSeverity = isValidSeverity(payload.severity) ? payload.severity : 'info';
  const dedupGroupKey =
    event.dedupGroupKey ??
    (typeof payload.dedupGroupKey === 'string' && payload.dedupGroupKey.trim().length > 0
      ? payload.dedupGroupKey.trim()
      : null);
  const actionUrl =
    typeof payload.actionUrl === 'string' && payload.actionUrl.trim().length > 0
      ? payload.actionUrl.trim()
      : null;

  return {
    userIds,
    title,
    body,
    severity,
    dedupGroupKey,
    actionUrl,
    resourceKind:
      event.aggregateType ??
      (typeof payload.resourceKind === 'string' ? payload.resourceKind : null),
    resourceId:
      event.aggregateId ??
      (typeof payload.resourceId === 'string' ? payload.resourceId : null),
  };
}

export interface CreateInboxProjectorOptions {
  readonly store: InboxStore;
  readonly sseHub?: SseHub;
  readonly consumerId?: string;
  readonly patterns?: readonly string[];
  readonly mapper?: InboxEventProjectorMapper;
}

/**
 * Projects matching `PlatformEvent`s into per-user `InboxItem`s (with `dedup_group_key`
 * coalescing) and broadcasts live updates over `SseHub`.
 */
export function registerInboxProjector(
  bus: PlatformEventBus,
  options: CreateInboxProjectorOptions,
): () => void {
  const consumerId = options.consumerId ?? 'platform.inbox-projector';
  const patterns = options.patterns ?? ['*'];
  const mapper = options.mapper ?? defaultInboxEventMapper;

  return bus.subscribe(consumerId, patterns, async (event) => {
    const projection = mapper(event);
    if (!projection || projection.userIds.length === 0) {
      return;
    }

    for (const userId of projection.userIds) {
      const item = await options.store.upsertFromEvent({
        domainId: event.domainId,
        userId,
        eventId: event.eventId,
        eventType: event.eventType,
        title: projection.title,
        body: projection.body,
        severity: projection.severity,
        dedupGroupKey: projection.dedupGroupKey,
        actionUrl: projection.actionUrl,
        resourceKind: projection.resourceKind,
        resourceId: projection.resourceId,
        payload: event.payload,
      });

      options.sseHub?.publish({
        id: `${event.eventId}:${item.id}`,
        event: 'inbox.item',
        domainId: item.domainId,
        userId: item.userId,
        data: item,
      });
    }
  });
}
