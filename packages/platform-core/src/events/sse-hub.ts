import { randomUUID } from 'node:crypto';
import { PLATFORM_EVENTS_NOTIFY_CHANNEL } from './outbox.ts';

export interface SseEventMessage {
  readonly id: string;
  readonly event: string;
  readonly data: unknown;
  readonly domainId: string;
  readonly userId: string | null;
  readonly createdAt: string;
}

export interface PgNotifyClientLike {
  query(sql: string, params?: readonly unknown[]): Promise<unknown>;
  on(event: 'notification', listener: (msg: { readonly channel: string; readonly payload?: string }) => void): unknown;
  removeListener?(
    event: 'notification',
    listener: (msg: { readonly channel: string; readonly payload?: string }) => void,
  ): unknown;
}

export interface SseHubOptions {
  readonly heartbeatIntervalMs?: number;
  readonly maxHistoryPerChannel?: number;
  readonly nowMs?: () => number;
}

interface SseClientEntry {
  readonly clientId: string;
  readonly domainId: string;
  readonly userId: string;
  readonly push: (chunk: Uint8Array) => void;
  readonly close: () => void;
}

const textEncoder = new TextEncoder();

export function formatSseFrame(input: {
  readonly id?: string;
  readonly event?: string;
  readonly data: unknown;
}): string {
  const lines: string[] = [];
  if (input.id) {
    lines.push(`id: ${input.id.replace(/[\r\n]/g, '')}`);
  }
  if (input.event) {
    lines.push(`event: ${input.event.replace(/[\r\n]/g, '')}`);
  }
  const serialized = typeof input.data === 'string' ? input.data : JSON.stringify(input.data);
  for (const dataLine of serialized.split(/\r?\n/)) {
    lines.push(`data: ${dataLine}`);
  }
  return `${lines.join('\n')}\n\n`;
}

export const DEFAULT_SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
  Vary: 'Cookie, Authorization',
});

/**
 * Multi-client Server-Sent Events (SSE) broadcaster supporting:
 * - Per-(domainId, userId) stream routing and broadcast delivery
 * - Bounded `Last-Event-ID` replay buffer on reconnect
 * - 25-second `: heartbeat` keep-alive comments (Nginx / proxy friendly with `X-Accel-Buffering: no`)
 * - Optional PostgreSQL `LISTEN platform_events` bridge for multi-replica fan-out
 */
export class SseHub {
  private readonly heartbeatIntervalMs: number;
  private readonly maxHistoryPerChannel: number;
  private readonly nowMs: () => number;
  private readonly clients = new Set<SseClientEntry>();
  private readonly historyByKey = new Map<string, SseEventMessage[]>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pgDetachFns: Array<() => void> = [];
  private closed = false;

  constructor(options: SseHubOptions = {}) {
    this.heartbeatIntervalMs = Math.max(
      100,
      Math.floor(options.heartbeatIntervalMs ?? 25_000),
    );
    this.maxHistoryPerChannel = Math.max(
      10,
      Math.min(2_000, Math.floor(options.maxHistoryPerChannel ?? 200)),
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private channelKey(domainId: string, userId: string | null): string {
    return `${domainId}::${userId ?? '*'}`;
  }

  private ensureHeartbeatRunning(): void {
    if (this.closed || this.heartbeatTimer !== null || this.clients.size === 0) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      const comment = textEncoder.encode(`: heartbeat ${new Date(this.nowMs()).toISOString()}\n\n`);
      for (const client of [...this.clients]) {
        try {
          client.push(comment);
        } catch {
          this.removeClient(client);
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeatIfIdle(): void {
    if (this.clients.size === 0 && this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private removeClient(client: SseClientEntry): void {
    this.clients.delete(client);
    this.stopHeartbeatIfIdle();
  }

  getActiveClientCount(): number {
    return this.clients.size;
  }

  publish(input: {
    readonly id?: string;
    readonly event: string;
    readonly data: unknown;
    readonly domainId: string;
    readonly userId: string | null;
  }): SseEventMessage {
    const message: SseEventMessage = {
      id: input.id?.trim() || `sse_${randomUUID().replace(/-/g, '')}`,
      event: input.event.trim() || 'message',
      data: input.data,
      domainId: input.domainId.trim(),
      userId: input.userId ? input.userId.trim() : null,
      createdAt: new Date(this.nowMs()).toISOString(),
    };

    const key = this.channelKey(message.domainId, message.userId);
    const list = this.historyByKey.get(key) ?? [];
    list.push(message);
    if (list.length > this.maxHistoryPerChannel) {
      list.splice(0, list.length - this.maxHistoryPerChannel);
    }
    this.historyByKey.set(key, list);

    const encoded = textEncoder.encode(
      formatSseFrame({ id: message.id, event: message.event, data: message.data }),
    );
    for (const client of [...this.clients]) {
      if (client.domainId !== message.domainId) {
        continue;
      }
      if (message.userId !== null && client.userId !== message.userId) {
        continue;
      }
      try {
        client.push(encoded);
      } catch {
        this.removeClient(client);
      }
    }

    return message;
  }

  getReplayEvents(
    domainId: string,
    userId: string,
    lastEventId: string | null | undefined,
  ): readonly SseEventMessage[] {
    const trimmedLastId = lastEventId?.trim();
    if (!trimmedLastId) {
      return [];
    }

    const userEvents = this.historyByKey.get(this.channelKey(domainId, userId)) ?? [];
    const broadcastEvents = this.historyByKey.get(this.channelKey(domainId, null)) ?? [];
    const combined = [...userEvents, ...broadcastEvents].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );

    const idx = combined.findIndex((evt) => evt.id === trimmedLastId);
    if (idx < 0) {
      return [];
    }
    return combined.slice(idx + 1);
  }

  createStreamResponse(options: {
    readonly domainId: string;
    readonly userId: string;
    readonly lastEventId?: string | null;
    readonly signal?: AbortSignal;
    readonly extraHeaders?: Readonly<Record<string, string>>;
  }): Response {
    const clientId = `sse_client_${randomUUID().slice(0, 8)}`;
    const replayEvents = this.getReplayEvents(
      options.domainId,
      options.userId,
      options.lastEventId,
    );

    let registeredClient: SseClientEntry | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const safeEnqueue = (chunk: Uint8Array) => {
          controller.enqueue(chunk);
        };
        const safeClose = () => {
          if (registeredClient) {
            this.removeClient(registeredClient);
            registeredClient = null;
          }
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        };

        // Initial connected comment so reverse proxies flush headers immediately.
        safeEnqueue(textEncoder.encode(`: connected ${clientId}\n\n`));

        for (const evt of replayEvents) {
          safeEnqueue(
            textEncoder.encode(
              formatSseFrame({ id: evt.id, event: evt.event, data: evt.data }),
            ),
          );
        }

        registeredClient = {
          clientId,
          domainId: options.domainId,
          userId: options.userId,
          push: safeEnqueue,
          close: safeClose,
        };
        this.clients.add(registeredClient);
        this.ensureHeartbeatRunning();

        if (options.signal) {
          if (options.signal.aborted) {
            safeClose();
          } else {
            options.signal.addEventListener('abort', safeClose, { once: true });
          }
        }
      },
      cancel: () => {
        if (registeredClient) {
          this.removeClient(registeredClient);
          registeredClient = null;
        }
      },
    });

    const headers = new Headers(DEFAULT_SSE_HEADERS);
    if (options.extraHeaders) {
      for (const [k, v] of Object.entries(options.extraHeaders)) {
        headers.set(k, v);
      }
    }

    return new Response(stream, {
      status: 200,
      headers,
    });
  }

  /**
   * Attaches a dedicated PostgreSQL LISTEN client to bridge cross-replica `NOTIFY platform_events`
   * notifications into local SSE subscribers and an optional wakeup callback.
   */
  async attachPgListener(
    client: PgNotifyClientLike,
    options?: {
      readonly channel?: string;
      readonly onPlatformNotification?: (payload: Record<string, unknown>) => void;
    },
  ): Promise<() => void> {
    const channel = options?.channel ?? PLATFORM_EVENTS_NOTIFY_CHANNEL;
    if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(channel)) {
      throw new Error(`Invalid PostgreSQL LISTEN channel: ${channel}`);
    }

    const listener = (msg: { readonly channel: string; readonly payload?: string }) => {
      if (msg.channel !== channel || !msg.payload) {
        return;
      }
      let parsed: Record<string, unknown>;
      try {
        const raw = JSON.parse(msg.payload) as unknown;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return;
        }
        parsed = raw as Record<string, unknown>;
      } catch {
        return;
      }

      options?.onPlatformNotification?.(parsed);

      if (typeof parsed.sseEvent === 'string' && typeof parsed.domainId === 'string') {
        this.publish({
          id: typeof parsed.sseId === 'string' ? parsed.sseId : undefined,
          event: parsed.sseEvent,
          domainId: parsed.domainId,
          userId: typeof parsed.userId === 'string' ? parsed.userId : null,
          data: parsed.data ?? parsed,
        });
      }
    };

    client.on('notification', listener);
    await client.query(`LISTEN ${channel};`);

    const detach = () => {
      client.removeListener?.('notification', listener);
    };
    this.pgDetachFns.push(detach);
    return detach;
  }

  close(): void {
    this.closed = true;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of [...this.clients]) {
      client.close();
    }
    this.clients.clear();
    while (this.pgDetachFns.length > 0) {
      const detach = this.pgDetachFns.pop();
      detach?.();
    }
  }
}
