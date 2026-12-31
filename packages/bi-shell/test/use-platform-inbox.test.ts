import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { InboxItem } from '@local-bi/contracts';
import {
  createPlatformInboxClient,
  mapInboxItemToShellNotification,
  usePlatformInbox,
  type PlatformInboxEventSourceLike,
  type UsePlatformInboxResult,
} from '../src/data/index.ts';
import * as AppShellDataModule from '../../app-shell/src/data.ts';
import { installMinimalDom } from './dom-harness.ts';

async function flushTicks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function makeInboxItem(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    id: overrides.id ?? 'ibx-1',
    domainId: overrides.domainId ?? 'template-demo',
    userId: overrides.userId ?? 'u-1',
    eventId: overrides.eventId ?? 'evt-1',
    eventType: overrides.eventType ?? 'workflow.approved',
    title: overrides.title ?? 'Approval Completed',
    body: overrides.body ?? 'Deal #42 approved',
    severity: overrides.severity ?? 'success',
    status: overrides.status ?? 'unread',
    dedupGroupKey: overrides.dedupGroupKey ?? null,
    occurrenceCount: overrides.occurrenceCount ?? 1,
    actionUrl: overrides.actionUrl ?? '/deals/42',
    resourceKind: overrides.resourceKind ?? 'deal',
    resourceId: overrides.resourceId ?? '42',
    payload: overrides.payload ?? {},
    readAt: overrides.readAt ?? null,
    archivedAt: overrides.archivedAt ?? null,
    createdAt: overrides.createdAt ?? '2026-12-31T01:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-31T01:00:00.000Z',
  };
}

class MockEventSource implements PlatformInboxEventSourceLike {
  readonly url: string;
  readonly init?: EventSourceInit;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  private readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();

  constructor(url: string, init?: EventSourceInit) {
    this.url = url;
    this.init = init;
  }

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((fn) => fn !== listener),
    );
  }

  emit(type: string, data: unknown): void {
    const evt = { data: JSON.stringify(data) } as MessageEvent<string>;
    for (const listener of this.listeners.get(type) ?? []) {
      listener(evt);
    }
  }

  close(): void {
    this.closed = true;
  }
}

describe('usePlatformInbox (@local-bi/bi-shell/data & @local-bi/app-shell/data)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test('app-shell/data re-exports usePlatformInbox helpers', () => {
    assert.equal(AppShellDataModule.usePlatformInbox, usePlatformInbox);
    assert.equal(AppShellDataModule.createPlatformInboxClient, createPlatformInboxClient);
    assert.equal(AppShellDataModule.mapInboxItemToShellNotification, mapInboxItemToShellNotification);
  });

  test('connects list, SSE live push, polling fallback, read, read-all, and archive endpoints', async () => {
    const dom = installMinimalDom();
    const root: Root = createRoot(dom.rootContainer as unknown as Element);

    const store = new Map<string, InboxItem>([
      ['ibx-1', makeInboxItem({ id: 'ibx-1', severity: 'error', title: 'Alert 1' })],
      [
        'ibx-2',
        makeInboxItem({
          id: 'ibx-2',
          status: 'read',
          severity: 'info',
          title: 'Info 2',
          actionUrl: 'https://example.com/report',
          updatedAt: '2026-12-31T00:30:00.000Z',
        }),
      ],
    ]);
    const calls: string[] = [];
    const navigated: string[] = [];
    const createdEs: MockEventSource[] = [];

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);

      if (method === 'GET' && url.startsWith('/api/inbox')) {
        const items = [...store.values()].filter((i) => i.status !== 'archived');
        return new Response(
          JSON.stringify({
            ok: true,
            items,
            unreadCount: items.filter((i) => i.status === 'unread').length,
            total: items.length,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      const readMatch = url.match(/^\/api\/inbox\/([^/]+)\/read$/);
      if (method === 'POST' && readMatch) {
        const id = decodeURIComponent(readMatch[1]!);
        const existing = store.get(id)!;
        const updated: InboxItem = { ...existing, status: 'read', readAt: '2026-12-31T02:00:00.000Z' };
        store.set(id, updated);
        return new Response(JSON.stringify({ ok: true, item: updated }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'POST' && url === '/api/inbox/read-all') {
        let count = 0;
        for (const [id, item] of store.entries()) {
          if (item.status === 'unread') {
            store.set(id, { ...item, status: 'read', readAt: '2026-12-31T02:05:00.000Z' });
            count += 1;
          }
        }
        return new Response(JSON.stringify({ ok: true, updatedCount: count }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      const archiveMatch = url.match(/^\/api\/inbox\/([^/]+)\/archive$/);
      if (method === 'POST' && archiveMatch) {
        const id = decodeURIComponent(archiveMatch[1]!);
        const existing = store.get(id)!;
        const updated: InboxItem = {
          ...existing,
          status: 'archived',
          archivedAt: '2026-12-31T02:10:00.000Z',
        };
        store.set(id, updated);
        return new Response(JSON.stringify({ ok: true, item: updated }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ ok: false, message: 'Not found' }), { status: 404 });
    }) as typeof fetch;

    let latest!: UsePlatformInboxResult;
    function Harness() {
      latest = usePlatformInbox({
        fetchImpl,
        pollIntervalMs: 60_000,
        eventSourceFactory: (url, init) => {
          const es = new MockEventSource(url, init);
          createdEs.push(es);
          return es;
        },
        onNavigate: (route) => navigated.push(route),
      });
      return null;
    }

    cleanups.push(async () => {
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    });

    await act(async () => {
      root.render(React.createElement(Harness));
      await flushTicks();
    });

    const mockEs = createdEs[0]!;
    assert.equal(mockEs.url, '/api/inbox/stream');
    assert.equal(mockEs.init?.withCredentials, true);
    assert.equal(latest.streamMode, 'sse');
    assert.equal(latest.unreadCount, 1);
    assert.equal(latest.total, 2);
    assert.equal(latest.items[0]?.tone, 'danger');
    assert.equal(latest.items[0]?.route, '/deals/42');
    assert.equal(latest.items[1]?.route, undefined);
    assert.equal(latest.items[1]?.href, 'https://example.com/report');

    // Burst SSE push: 2 new unread items
    await act(async () => {
      mockEs!.emit(
        'inbox.item',
        makeInboxItem({
          id: 'ibx-3',
          title: 'Warning 3',
          severity: 'warning',
          updatedAt: '2026-12-31T01:30:00.000Z',
        }),
      );
      mockEs!.emit(
        'inbox.item',
        makeInboxItem({
          id: 'ibx-4',
          title: 'Success 4',
          severity: 'success',
          updatedAt: '2026-12-31T01:45:00.000Z',
        }),
      );
      await flushTicks();
    });
    assert.equal(latest.total, 4);
    assert.equal(latest.unreadCount, 3);
    assert.equal(latest.items[0]?.id, 'ibx-4');

    // SSE error falls back to polling; onopen restores sse mode
    await act(async () => {
      mockEs!.onerror?.(new Event('error'));
      await flushTicks();
    });
    assert.equal(latest.streamMode, 'polling');
    await act(async () => {
      mockEs!.onopen?.(new Event('open'));
      await flushTicks();
    });
    assert.equal(latest.streamMode, 'sse');

    // Selecting unread notification marks read & navigates
    await act(async () => {
      latest.onSelectNotification?.(latest.items.find((i) => i.id === 'ibx-1')!);
      await flushTicks();
    });
    assert.ok(calls.includes('POST /api/inbox/ibx-1/read'));
    assert.deepEqual(navigated, ['/deals/42']);
    assert.equal(latest.unreadCount, 2);

    // Mark all read
    await act(async () => {
      await latest.onMarkAllRead?.();
      await flushTicks();
    });
    assert.ok(calls.includes('POST /api/inbox/read-all'));
    assert.equal(latest.unreadCount, 0);

    // Archive item
    await act(async () => {
      await latest.archive('ibx-2');
      await flushTicks();
    });
    assert.ok(calls.includes('POST /api/inbox/ibx-2/archive'));
    assert.equal(latest.items.some((i) => i.id === 'ibx-2'), false);
    assert.equal(latest.total, 3);
  });
});
