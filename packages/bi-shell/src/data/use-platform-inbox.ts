import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DomainShellNotificationsConfig,
  InboxItem,
  InboxItemResponse,
  InboxItemSeverity,
  InboxItemStatus,
  InboxListResponse,
  InboxReadAllResponse,
  ShellNotificationItem,
  ShellNotificationTone,
} from '@local-bi/contracts';

export interface PlatformInboxEventSourceLike {
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
  removeEventListener?(type: string, listener: (event: MessageEvent<string>) => void): void;
  close(): void;
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
}

export interface PlatformInboxClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly apiBaseUrl?: string;
}

export interface ListInboxQueryOptions {
  readonly status?: InboxItemStatus | 'all';
  readonly limit?: number;
  readonly offset?: number;
}

export interface UsePlatformInboxOptions extends PlatformInboxClientOptions {
  /** Whether to fetch and subscribe to inbox updates (default: true). */
  readonly enabled?: boolean;
  /** Filter inbox status on initial/refetch queries (default: 'all'). */
  readonly status?: InboxItemStatus | 'all';
  /** Maximum number of items requested per fetch (default: 50). */
  readonly limit?: number;
  /** Polling fallback interval in ms when SSE is unavailable or disconnected (default: 30000). */
  readonly pollIntervalMs?: number;
  /** Injectable EventSource factory for SSE subscription (defaults to `globalThis.EventSource`). */
  readonly eventSourceFactory?: (url: string, init?: EventSourceInit) => PlatformInboxEventSourceLike;
  /** Optional navigation callback invoked when clicking an inbox item with a relative route. */
  readonly onNavigate?: (routeOrPath: string) => void;
  /** Optional callback invoked after selecting an inbox item (in addition to marking read). */
  readonly onSelectItem?: (item: InboxItem, notification: ShellNotificationItem) => void;
  /** Optional callback wired to `DomainShellNotificationsConfig.onViewAll`. */
  readonly onViewAll?: () => void;
  readonly emptyLabel?: { readonly zh: string; readonly en: string };
  readonly viewAllLabel?: { readonly zh: string; readonly en: string };
}

export interface UsePlatformInboxResult extends DomainShellNotificationsConfig {
  readonly rawItems: readonly InboxItem[];
  readonly total: number;
  readonly error: string | null;
  readonly streamMode: 'idle' | 'sse' | 'polling';
  readonly refresh: () => Promise<void>;
  readonly markRead: (id: string) => Promise<InboxItem | null>;
  readonly markAllRead: () => Promise<number>;
  readonly archive: (id: string) => Promise<InboxItem | null>;
}

interface InboxSnapshot {
  readonly rawItems: readonly InboxItem[];
  readonly unreadCount: number;
  readonly total: number;
}

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_LIMIT = 50;
const EMPTY_SNAPSHOT: InboxSnapshot = {
  rawItems: [],
  unreadCount: 0,
  total: 0,
};

function resolveApiUrl(path: string, apiBaseUrl?: string): string {
  const base = apiBaseUrl?.trim().replace(/\/+$/, '') ?? '';
  return base ? `${base}${path}` : path;
}

async function parseJsonOrThrow<T>(response: Response, fallbackMessage: string): Promise<T> {
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const msg =
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as Record<string, unknown>).message === 'string'
        ? ((parsed as Record<string, unknown>).message as string)
        : `${fallbackMessage} (HTTP ${response.status})`;
    throw new Error(msg);
  }
  return parsed as T;
}

function mapSeverityToTone(severity: InboxItemSeverity): ShellNotificationTone {
  switch (severity) {
    case 'error':
      return 'danger';
    case 'warning':
      return 'warning';
    case 'success':
      return 'success';
    case 'info':
    default:
      return 'info';
  }
}

export function mapInboxItemToShellNotification(item: InboxItem): ShellNotificationItem {
  const actionUrl = item.actionUrl?.trim() || undefined;
  const isRelativeRoute =
    actionUrl !== undefined && actionUrl.startsWith('/') && !actionUrl.startsWith('//');

  return {
    id: item.id,
    title: item.title,
    ...(item.body ? { description: item.body } : {}),
    timestamp: item.updatedAt || item.createdAt,
    read: item.status !== 'unread',
    tone: mapSeverityToTone(item.severity),
    category: item.eventType,
    ...(actionUrl ? { href: actionUrl } : {}),
    ...(isRelativeRoute ? { route: actionUrl } : {}),
  };
}

export function createPlatformInboxClient(options: PlatformInboxClientOptions = {}) {
  const fetcher: typeof fetch =
    options.fetchImpl ??
    ((input, init) =>
      globalThis.fetch(input, {
        credentials: 'include',
        ...init,
      }));
  const base = options.apiBaseUrl;

  return {
    streamUrl: resolveApiUrl('/api/inbox/stream', base),

    async list(query: ListInboxQueryOptions = {}): Promise<InboxListResponse> {
      const qs = new URLSearchParams();
      if (query.status) qs.set('status', query.status);
      if (query.limit !== undefined) qs.set('limit', String(query.limit));
      if (query.offset !== undefined) qs.set('offset', String(query.offset));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      const res = await fetcher(resolveApiUrl(`/api/inbox${suffix}`, base), {
        method: 'GET',
      });
      return parseJsonOrThrow<InboxListResponse>(res, 'Failed to load inbox items');
    },

    async markRead(id: string): Promise<InboxItem> {
      const res = await fetcher(
        resolveApiUrl(`/api/inbox/${encodeURIComponent(id)}/read`, base),
        { method: 'POST' },
      );
      const payload = await parseJsonOrThrow<InboxItemResponse>(
        res,
        'Failed to mark inbox item as read',
      );
      return payload.item;
    },

    async markAllRead(): Promise<number> {
      const res = await fetcher(resolveApiUrl('/api/inbox/read-all', base), {
        method: 'POST',
      });
      const payload = await parseJsonOrThrow<InboxReadAllResponse>(
        res,
        'Failed to mark all inbox items as read',
      );
      return payload.updatedCount;
    },

    async archive(id: string): Promise<InboxItem> {
      const res = await fetcher(
        resolveApiUrl(`/api/inbox/${encodeURIComponent(id)}/archive`, base),
        { method: 'POST' },
      );
      const payload = await parseJsonOrThrow<InboxItemResponse>(
        res,
        'Failed to archive inbox item',
      );
      return payload.item;
    },
  };
}

function upsertInboxItemInList(
  current: readonly InboxItem[],
  incoming: InboxItem,
  limit: number,
  statusFilter: InboxItemStatus | 'all',
): readonly InboxItem[] {
  const withoutExisting = current.filter((item) => item.id !== incoming.id);
  const matchesFilter =
    statusFilter === 'all' ? incoming.status !== 'archived' : incoming.status === statusFilter;
  if (!matchesFilter) {
    return withoutExisting;
  }
  const merged = [incoming, ...withoutExisting].sort((a, b) =>
    (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt),
  );
  return merged.slice(0, limit);
}

/**
 * React hook connecting `/api/inbox`, `/api/inbox/:id/read`, `/api/inbox/read-all`,
 * `/api/inbox/:id/archive`, and `/api/inbox/stream` (SSE with polling fallback) into
 * `DomainShellNotificationsConfig`.
 */
export function usePlatformInbox(options: UsePlatformInboxOptions = {}): UsePlatformInboxResult {
  const {
    enabled = true,
    status = 'all',
    limit = DEFAULT_LIMIT,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    apiBaseUrl,
    fetchImpl,
    eventSourceFactory,
    onNavigate,
    onSelectItem,
    onViewAll,
    emptyLabel,
    viewAllLabel,
  } = options;

  const fetchImplRef = useRef(fetchImpl);
  fetchImplRef.current = fetchImpl;
  const eventSourceFactoryRef = useRef(eventSourceFactory);
  eventSourceFactoryRef.current = eventSourceFactory;

  const client = useMemo(
    () =>
      createPlatformInboxClient({
        apiBaseUrl,
        fetchImpl: (input, init) => {
          const custom = fetchImplRef.current;
          return custom
            ? custom(input, init)
            : globalThis.fetch(input, { credentials: 'include', ...init });
        },
      }),
    [apiBaseUrl],
  );

  const [snapshot, setSnapshot] = useState<InboxSnapshot>(EMPTY_SNAPSHOT);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const [streamMode, setStreamMode] = useState<'idle' | 'sse' | 'polling'>('idle');

  const rawItemsRef = useRef(snapshot.rawItems);
  rawItemsRef.current = snapshot.rawItems;
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const seq = ++requestSeqRef.current;
    try {
      const response = await client.list({ status, limit });
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setSnapshot({
        rawItems: response.items,
        unreadCount: Math.max(0, response.unreadCount),
        total: Math.max(0, response.total),
      });
      setError(null);
    } catch (err) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [client, enabled, limit, status]);

  const markRead = useCallback(
    async (id: string): Promise<InboxItem | null> => {
      const updated = await client.markRead(id);
      if (!mountedRef.current) return updated;
      setSnapshot((prev) => {
        const existing = prev.rawItems.find((item) => item.id === updated.id);
        const mapped = prev.rawItems.map((item) => (item.id === updated.id ? updated : item));
        const nextItems =
          status === 'unread' ? mapped.filter((item) => item.status === 'unread') : mapped;
        const deltaUnread =
          existing?.status === 'unread' && updated.status !== 'unread' ? -1 : 0;
        const deltaTotal =
          status === 'unread' && existing?.status === 'unread' && updated.status !== 'unread'
            ? -1
            : 0;
        return {
          rawItems: nextItems,
          unreadCount: Math.max(0, prev.unreadCount + deltaUnread),
          total: Math.max(0, prev.total + deltaTotal),
        };
      });
      return updated;
    },
    [client, status],
  );

  const markAllRead = useCallback(async (): Promise<number> => {
    const updatedCount = await client.markAllRead();
    if (!mountedRef.current) return updatedCount;
    const nowIso = new Date().toISOString();
    setSnapshot((prev) => ({
      rawItems:
        status === 'unread'
          ? []
          : prev.rawItems.map((item) =>
              item.status === 'unread'
                ? { ...item, status: 'read', readAt: item.readAt ?? nowIso, updatedAt: nowIso }
                : item,
            ),
      unreadCount: 0,
      total: status === 'unread' ? 0 : prev.total,
    }));
    return updatedCount;
  }, [client, status]);

  const archive = useCallback(
    async (id: string): Promise<InboxItem | null> => {
      const updated = await client.archive(id);
      if (!mountedRef.current) return updated;
      setSnapshot((prev) => {
        const existing = prev.rawItems.find((item) => item.id === updated.id);
        const nextItems =
          status === 'archived'
            ? upsertInboxItemInList(prev.rawItems, updated, limit, status)
            : prev.rawItems.filter((item) => item.id !== updated.id);
        const deltaUnread = existing?.status === 'unread' ? -1 : 0;
        const deltaTotal =
          status === 'archived' ? (existing ? 0 : 1) : existing ? -1 : 0;
        return {
          rawItems: nextItems,
          unreadCount: Math.max(0, prev.unreadCount + deltaUnread),
          total: Math.max(0, prev.total + deltaTotal),
        };
      });
      return updated;
    },
    [client, limit, status],
  );

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      setStreamMode('idle');
      return;
    }

    setLoading(true);
    void refresh();

    let pollTimer: ReturnType<typeof setInterval> | null = null;
    const startPolling = () => {
      if (pollTimer !== null || pollIntervalMs <= 0) return;
      if (mountedRef.current) {
        setStreamMode('polling');
      }
      pollTimer = setInterval(() => {
        void refresh();
      }, pollIntervalMs);
    };
    const stopPolling = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const createEs =
      eventSourceFactoryRef.current ??
      (typeof globalThis.EventSource === 'function'
        ? (url: string, init?: EventSourceInit) =>
            new globalThis.EventSource(url, init) as PlatformInboxEventSourceLike
        : null);

    let es: PlatformInboxEventSourceLike | null = null;
    const handleInboxEvent = (event: MessageEvent<string>) => {
      if (!mountedRef.current) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object' || typeof (parsed as InboxItem).id !== 'string') {
        return;
      }
      const incoming = parsed as InboxItem;
      setSnapshot((prev) => {
        const existing = prev.rawItems.find((item) => item.id === incoming.id);
        const wasUnread = existing?.status === 'unread';
        const isUnread = incoming.status === 'unread';
        const matchesFilter =
          status === 'all' ? incoming.status !== 'archived' : incoming.status === status;
        const nextItems = upsertInboxItemInList(prev.rawItems, incoming, limit, status);
        let nextUnread = prev.unreadCount;
        if (!existing && isUnread) {
          nextUnread += 1;
        } else if (existing && !wasUnread && isUnread) {
          nextUnread += 1;
        } else if (existing && wasUnread && !isUnread) {
          nextUnread = Math.max(0, nextUnread - 1);
        }
        let nextTotal = prev.total;
        if (!existing && matchesFilter) {
          nextTotal += 1;
        } else if (existing && !matchesFilter) {
          nextTotal = Math.max(0, nextTotal - 1);
        }
        return {
          rawItems: nextItems,
          unreadCount: nextUnread,
          total: nextTotal,
        };
      });
    };

    if (createEs) {
      try {
        es = createEs(client.streamUrl, { withCredentials: true });
        setStreamMode('sse');
        es.onopen = () => {
          if (!mountedRef.current) return;
          stopPolling();
          setStreamMode('sse');
        };
        es.onerror = () => {
          if (!mountedRef.current) return;
          // Fall back to polling while SSE is broken/reconnecting.
          startPolling();
        };
        es.addEventListener('inbox.item', handleInboxEvent);
      } catch {
        es = null;
        startPolling();
      }
    } else {
      startPolling();
    }

    return () => {
      stopPolling();
      if (es) {
        es.removeEventListener?.('inbox.item', handleInboxEvent);
        es.onopen = null;
        es.onerror = null;
        es.close();
      }
    };
  }, [client.streamUrl, enabled, limit, pollIntervalMs, refresh, status]);

  const items = useMemo(
    () => snapshot.rawItems.map(mapInboxItemToShellNotification),
    [snapshot.rawItems],
  );

  const onSelectNotification = useCallback(
    (notification: ShellNotificationItem) => {
      const raw = rawItemsRef.current.find((item) => item.id === notification.id);
      if (raw && raw.status === 'unread') {
        void markRead(raw.id).catch(() => {});
      }
      if (raw && onSelectItem) {
        onSelectItem(raw, notification);
        return;
      }
      if (notification.route && onNavigate) {
        onNavigate(notification.route);
      }
    },
    [markRead, onNavigate, onSelectItem],
  );

  const onMarkAllRead = useCallback(async (): Promise<void> => {
    await markAllRead();
  }, [markAllRead]);

  return useMemo(
    () => ({
      items,
      unreadCount: snapshot.unreadCount,
      loading,
      ...(emptyLabel ? { emptyLabel } : {}),
      ...(viewAllLabel ? { viewAllLabel } : {}),
      ...(onViewAll ? { onViewAll } : {}),
      onSelectNotification,
      onMarkAllRead,
      rawItems: snapshot.rawItems,
      total: snapshot.total,
      error,
      streamMode,
      refresh,
      markRead,
      markAllRead,
      archive,
    }),
    [
      archive,
      emptyLabel,
      error,
      items,
      loading,
      markAllRead,
      markRead,
      onMarkAllRead,
      onSelectNotification,
      onViewAll,
      refresh,
      snapshot.rawItems,
      snapshot.total,
      snapshot.unreadCount,
      streamMode,
      viewAllLabel,
    ],
  );
}
