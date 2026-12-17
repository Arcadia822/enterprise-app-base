import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AuthLogoutResponse,
  AuthProvidersResponse,
  AuthRefreshResponse,
  AuthSessionResponse,
  AuthUserIdentity,
  BiDomainPlugin,
  BiShellRuntimeContext,
  HeartbeatResponse,
} from '@local-bi/contracts';
import { BiShellApp } from '../src/BiShellApp.tsx';

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.store.set(k, v);
    }
  }

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
}

interface BroadcastRecord {
  readonly channelName: string;
  readonly senderId: number;
  readonly data: unknown;
}

class MockBroadcastChannelRegistry {
  private nextId = 1;
  private readonly channelsByName = new Map<string, Set<MockBroadcastChannel>>();
  readonly posted: BroadcastRecord[] = [];
  readonly created: MockBroadcastChannel[] = [];

  create(name: string): MockBroadcastChannel {
    const channel = new MockBroadcastChannel(this, this.nextId++, name);
    this.created.push(channel);
    let set = this.channelsByName.get(name);
    if (!set) {
      set = new Set();
      this.channelsByName.set(name, set);
    }
    set.add(channel);
    return channel;
  }

  deliver(sender: MockBroadcastChannel, data: unknown): void {
    this.posted.push({ channelName: sender.name, senderId: sender.id, data });
    const peers = this.channelsByName.get(sender.name);
    if (!peers) {
      return;
    }
    for (const peer of Array.from(peers)) {
      if (peer === sender || peer.closed) {
        continue;
      }
      peer.receive(data);
    }
  }

  unregister(channel: MockBroadcastChannel): void {
    this.channelsByName.get(channel.name)?.delete(channel);
  }

  get openCount(): number {
    let total = 0;
    for (const set of this.channelsByName.values()) {
      total += set.size;
    }
    return total;
  }
}

class MockBroadcastChannel {
  closed = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  private readonly listeners = new Map<string, Set<(event: { data: unknown }) => void>>();

  constructor(
    private readonly registry: MockBroadcastChannelRegistry,
    readonly id: number,
    readonly name: string,
  ) {}

  postMessage(data: unknown): void {
    if (this.closed) {
      throw new Error(`BroadcastChannel(${this.name}) is closed`);
    }
    this.registry.deliver(this, data);
  }

  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  receive(data: unknown): void {
    const event = { data };
    this.onmessage?.(event);
    for (const fn of this.listeners.get('message') ?? []) {
      fn(event);
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.listeners.clear();
    this.onmessage = null;
    this.registry.unregister(this);
  }
}

interface MinimalNode {
  nodeType: number;
  parentNode: MinimalElement | null;
  ownerDocument: MinimalDocument;
}

interface MinimalElement extends MinimalNode {
  tagName: string;
  namespaceURI: string;
  children: MinimalNode[];
  attributes: Map<string, string>;
  style: Record<string, string>;
  textContent: string;
  appendChild: <T extends MinimalNode>(child: T) => T;
  insertBefore: <T extends MinimalNode>(child: T, ref: MinimalNode | null) => T;
  removeChild: <T extends MinimalNode>(child: T) => T;
  setAttribute: (name: string, val: string) => void;
  getAttribute: (name: string) => string | null;
  removeAttribute: (name: string) => void;
  addEventListener: () => void;
  removeEventListener: () => void;
}

interface MinimalDocument {
  defaultView: Record<string, unknown> | null;
  nodeType: number;
  documentElement: MinimalElement;
  body: MinimalElement;
  head: MinimalElement;
  activeElement: MinimalElement | null;
  visibilityState: 'visible' | 'hidden';
  createElement: (tag: string) => MinimalElement;
  createElementNS: (ns: string, tag: string) => MinimalElement;
  createTextNode: (text: string) => MinimalNode & { data: string; textContent: string };
  createComment: (text: string) => MinimalNode & { data: string; textContent: string };
  addEventListener: () => void;
  removeEventListener: () => void;
}

interface DomHarness {
  localStorage: MemoryStorage;
  sessionStorage: MemoryStorage;
  opfsRemaining: Set<string>;
  idbDeleted: string[];
  eventLog: string[];
  broadcastRegistry: MockBroadcastChannelRegistry;
  createContainer: () => MinimalElement;
  restore: () => void;
}

function installDomHarness(options: {
  localInitial?: Record<string, string>;
  sessionInitial?: Record<string, string>;
  opfsNames?: string[];
  omitIndexedDbDatabasesApi?: boolean;
} = {}): DomHarness {
  const g = globalThis as Record<string, unknown>;
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, val: unknown) => {
    if (!savedGlobals.has(key)) {
      savedGlobals.set(key, key in g ? g[key] : undefined);
    }
    g[key] = val;
  };

  const localStorage = new MemoryStorage(options.localInitial);
  const sessionStorage = new MemoryStorage(options.sessionInitial);
  const opfsRemaining = new Set(options.opfsNames ?? []);
  const idbDeleted: string[] = [];
  const eventLog: string[] = [];
  const broadcastRegistry = new MockBroadcastChannelRegistry();

  const makeEl = (tag: string, ns = 'http://www.w3.org/1999/xhtml'): MinimalElement => {
    const el: MinimalElement = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      namespaceURI: ns,
      children: [],
      parentNode: null,
      attributes: new Map(),
      style: {},
      textContent: '',
      ownerDocument: doc,
      appendChild(child) {
        if (child.parentNode) {
          child.parentNode.removeChild(child);
        }
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (child.parentNode) {
          child.parentNode.removeChild(child);
        }
        child.parentNode = el;
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) {
          el.children.splice(idx, 0, child);
        } else {
          el.children.push(child);
        }
        return child;
      },
      removeChild(child) {
        const idx = el.children.indexOf(child);
        if (idx >= 0) {
          el.children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      setAttribute(name, val) {
        el.attributes.set(name, String(val));
      },
      getAttribute(name) {
        return el.attributes.get(name) ?? null;
      },
      removeAttribute(name) {
        el.attributes.delete(name);
      },
      addEventListener() {},
      removeEventListener() {},
    };
    return el;
  };

  const doc: MinimalDocument = {
    defaultView: null,
    nodeType: 9,
    documentElement: null as unknown as MinimalElement,
    body: null as unknown as MinimalElement,
    head: null as unknown as MinimalElement,
    activeElement: null,
    visibilityState: 'visible',
    createElement: (tag) => makeEl(tag),
    createElementNS: (ns, tag) => makeEl(tag, ns),
    createTextNode: (text) => ({
      nodeType: 3,
      textContent: String(text),
      data: String(text),
      parentNode: null,
      ownerDocument: doc,
    }),
    createComment: (text) => ({
      nodeType: 8,
      textContent: String(text),
      data: String(text),
      parentNode: null,
      ownerDocument: doc,
    }),
    addEventListener() {},
    removeEventListener() {},
  };

  doc.documentElement = makeEl('html');
  doc.head = makeEl('head');
  doc.body = makeEl('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const winObj: Record<string, unknown> = {
    HTMLIFrameElement: class {},
    HTMLElement: class {},
    Element: class {},
    Node: class {},
    location: {
      href: 'http://127.0.0.1:3000/overview',
      pathname: '/overview',
      search: '',
      hash: '',
      origin: 'http://127.0.0.1:3000',
    },
    localStorage,
    sessionStorage,
    document: doc,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = winObj;

  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setGlobal('window', winObj);
  setGlobal('document', doc);
  setGlobal('localStorage', localStorage);
  setGlobal('sessionStorage', sessionStorage);
  setGlobal('caches', {
    keys: async () => [],
    delete: async () => true,
  });
  setGlobal('navigator', {
    storage: {
      getDirectory: async () => ({
        async *keys() {
          for (const name of opfsRemaining) {
            yield name;
          }
        },
        removeEntry: async (name: string) => {
          eventLog.push(`opfs_remove:${name}`);
          opfsRemaining.delete(name);
        },
      }),
    },
  });
  setGlobal('indexedDB', {
    ...(options.omitIndexedDbDatabasesApi
      ? {}
      : { databases: async () => [{ name: 'local_bi_slice_cache' }] }),
    deleteDatabase: (name: string) => {
      eventLog.push(`idb_delete:${name}`);
      idbDeleted.push(name);
      const req = {
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
        req.onsuccess?.();
      });
      return req;
    },
  });
  setGlobal(
    'BroadcastChannel',
    class {
      private readonly inner: MockBroadcastChannel;
      constructor(name: string) {
        this.inner = broadcastRegistry.create(name);
      }
      get name(): string {
        return this.inner.name;
      }
      get onmessage() {
        return this.inner.onmessage;
      }
      set onmessage(fn: ((event: { data: unknown }) => void) | null) {
        this.inner.onmessage = fn;
      }
      postMessage(data: unknown): void {
        this.inner.postMessage(data);
      }
      addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
        this.inner.addEventListener(type, listener);
      }
      removeEventListener(type: string, listener: (event: { data: unknown }) => void): void {
        this.inner.removeEventListener(type, listener);
      }
      close(): void {
        this.inner.close();
      }
    },
  );

  return {
    localStorage,
    sessionStorage,
    opfsRemaining,
    idbDeleted,
    eventLog,
    broadcastRegistry,
    createContainer: () => {
      const div = makeEl('div');
      doc.body.appendChild(div);
      return div;
    },
    restore: () => {
      for (const [key, val] of savedGlobals.entries()) {
        if (val === undefined) {
          delete g[key];
        } else {
          g[key] = val;
        }
      }
    },
  };
}

const SAMPLE_USER: AuthUserIdentity = {
  userId: 'usr_synth_reader',
  displayName: 'Jordan Lee',
  departmentId: 'dept_finance',
  ancestorDeptIds: ['dept_root', 'dept_finance'],
  roles: ['platform_user'],
  activeSecurityEpoch: 7,
  permVersion: 1,
  isSynthetic: true,
};

const PROVIDERS_RESP: AuthProvidersResponse = {
  ok: true,
  activeProvider: 'mock',
  supportsMockLogin: true,
  mockPersonas: [
    {
      personaId: 'synth_reader',
      userId: 'usr_synth_reader',
      displayName: 'Jordan Lee',
      departmentId: 'dept_finance',
      roles: ['platform_user'],
      isSynthetic: true,
    },
  ],
};

function createGenericPlugin(onRuntime: (rt: BiShellRuntimeContext) => void): BiDomainPlugin {
  return {
    domainId: 'acme-bi',
    storagePrefix: 'acme-bi',
    brand: { name: 'Acme BI', shortName: 'AB', defaultLocale: 'en' },
    navigation: {
      defaultRoute: 'overview',
      items: [{ id: 'overview', menuCode: 'overview', label: { zh: '概览', en: 'Overview' }, order: 1 }],
    },
    search: { fieldAliases: {} },
    i18n: { formatEnumLabel: (_group, code) => code },
    sampleSummary: [],
    getPageTitle: () => 'Acme BI',
    renderApp: (runtime) => {
      onRuntime(runtime);
      return React.createElement('div', { 'data-phase': runtime.authPhase }, runtime.authPhase);
    },
  };
}

function createAuthFetch(onHeartbeat: () => Response): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url === '/api/auth/providers') {
      return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
    }
    if (url === '/api/auth/session') {
      const body: AuthSessionResponse = {
        ok: true,
        user: SAMPLE_USER,
        session: {
          sessionId: 'sess_7',
          providerId: 'mock',
          isSynthetic: true,
          securityEpoch: 7,
          permHash: 'ph-7',
          expiresAt: '2026-12-12T00:00:00.000Z',
        },
      };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (url === '/api/auth/refresh') {
      const body: AuthRefreshResponse = {
        ok: true,
        accessToken: 'jwt-7',
        tokenType: 'Bearer',
        expiresIn: 300,
        user: SAMPLE_USER,
        securityEpoch: 7,
        permHash: 'ph-7',
      };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (url === '/api/auth/heartbeat') {
      return onHeartbeat();
    }
    if (url === '/api/auth/logout') {
      const body: AuthLogoutResponse = {
        ok: true,
        action: 'PURGE_LOCAL_CACHE',
      };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
}

async function flushAsyncEffects(delayMs = 0): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, delayMs);
    });
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 1500,
  stepMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    }
    await flushAsyncEffects(stepMs);
  }
}

describe('@local-bi/bi-shell purge hooks & cross-tab propagation', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  test('[intent: BiShellApp exposes registerCachePurgeHook, runs async purge hooks strictly before OPFS/IDB deletion on PURGE_LOCAL_CACHE heartbeat, deletes known slice DB even without indexedDB.databases(), and preserves UI preferences]', async () => {
    const harness = installDomHarness({
      localInitial: {
        'acme-bi:locale': 'zh',
        'acme-bi:theme': 'dark',
        'acme-bi:appearance-v3': '{"appearance":"dark"}',
        'acme-bi:accent': 'blue',
        'acme-bi:slice-index': 'sensitive-metadata',
      },
      sessionInitial: {
        'acme-bi:temp-query': 'sensitive-session',
      },
      opfsNames: ['slice_01.parquet'],
      omitIndexedDbDatabasesApi: true,
    });
    cleanups.push(harness.restore);

    let runtime = null as BiShellRuntimeContext | null;
    const plugin = createGenericPlugin((rt) => {
      runtime = rt;
    });

    let heartbeatCount = 0;
    const fetchImpl = createAuthFetch(() => {
      heartbeatCount += 1;
      if (heartbeatCount === 1) {
        const okHb: HeartbeatResponse = {
          ok: true,
          status: 'active',
          dataVersion: 'v1',
          permHash: 'ph-7',
          securityEpoch: 7,
        };
        return new Response(JSON.stringify(okHb), { status: 200 });
      }
      const purgeHb: HeartbeatResponse = {
        ok: false,
        status: 'revoked',
        dataVersion: 'v1',
        permHash: 'ph-7',
        securityEpoch: 8,
        action: 'PURGE_LOCAL_CACHE',
      };
      return new Response(JSON.stringify(purgeHb), { status: 403 });
    });

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(harness.createContainer() as unknown as Element);
      cleanups.push(() => {
        act(() => {
          root?.unmount();
        });
      });
      root.render(
        React.createElement(BiShellApp, {
          plugin,
          auth: {
            enabled: true,
            heartbeatIntervalMs: 30,
            fetchImpl,
          },
        }),
      );
    });

    await waitUntil(() => runtime?.authPhase === 'authenticated');
    assert.ok(runtime);
    assert.equal(runtime!.authPhase, 'authenticated');
    assert.equal(typeof runtime!.registerCachePurgeHook, 'function');

    const unregister = runtime!.registerCachePurgeHook!(async () => {
      harness.eventLog.push('hook_start');
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 10);
      });
      harness.eventLog.push('hook_done');
    });
    assert.equal(typeof unregister, 'function');

    await waitUntil(
      () =>
        runtime?.authPhase === 'unauthenticated' &&
        harness.eventLog.includes('hook_done') &&
        harness.idbDeleted.includes('local_bi_slice_cache') &&
        harness.opfsRemaining.size === 0,
    );

    assert.equal(runtime!.authPhase, 'unauthenticated');
    assert.equal(runtime!.notice?.kind, 'purged');

    const hookStartIdx = harness.eventLog.indexOf('hook_start');
    const hookDoneIdx = harness.eventLog.indexOf('hook_done');
    const opfsIdx = harness.eventLog.indexOf('opfs_remove:slice_01.parquet');
    const idbIdx = harness.eventLog.indexOf('idb_delete:local_bi_slice_cache');

    assert.ok(hookStartIdx >= 0, 'hook_start must be logged');
    assert.ok(hookDoneIdx > hookStartIdx, 'hook_done must follow hook_start');
    assert.ok(opfsIdx > hookDoneIdx, 'OPFS removal must happen strictly after hook_done');
    assert.ok(idbIdx > hookDoneIdx, 'IDB deletion must happen strictly after hook_done');
    assert.ok(harness.idbDeleted.includes('local_bi_slice_cache'));
    assert.equal(harness.opfsRemaining.size, 0);

    assert.equal(harness.localStorage.getItem('acme-bi:slice-index'), null);
    assert.equal(harness.sessionStorage.getItem('acme-bi:temp-query'), null);
    assert.equal(harness.localStorage.getItem('acme-bi:locale'), 'zh');
    assert.equal(harness.localStorage.getItem('acme-bi:theme'), 'dark');
    assert.equal(harness.localStorage.getItem('acme-bi:appearance-v3'), '{"appearance":"dark"}');
    assert.equal(harness.localStorage.getItem('acme-bi:accent'), 'blue');
  });

  test('[intent: registerCachePurgeHook executes active hooks before OPFS/IDB deletion on logout and skips unsubscribed hooks]', async () => {
    const harness = installDomHarness({
      localInitial: {
        'acme-bi:locale': 'en',
        'acme-bi:theme': 'light',
        'acme-bi:appearance-v3': '{"appearance":"light"}',
        'acme-bi:accent': 'emerald',
        'acme-bi:cached-rows': 'secret',
      },
      opfsNames: ['cube.parquet'],
      omitIndexedDbDatabasesApi: true,
    });
    cleanups.push(harness.restore);

    let runtime = null as BiShellRuntimeContext | null;
    const plugin = createGenericPlugin((rt) => {
      runtime = rt;
    });

    const fetchImpl = createAuthFetch(() => {
      const okHb: HeartbeatResponse = {
        ok: true,
        status: 'active',
        dataVersion: 'v1',
        permHash: 'ph-7',
        securityEpoch: 7,
      };
      return new Response(JSON.stringify(okHb), { status: 200 });
    });

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(harness.createContainer() as unknown as Element);
      cleanups.push(() => {
        act(() => {
          root?.unmount();
        });
      });
      root.render(
        React.createElement(BiShellApp, {
          plugin,
          auth: {
            enabled: true,
            heartbeatIntervalMs: 60_000,
            fetchImpl,
          },
        }),
      );
    });

    await waitUntil(() => runtime?.authPhase === 'authenticated');
    assert.equal(runtime!.authPhase, 'authenticated');

    const unsubRemoved = runtime!.registerCachePurgeHook!(() => {
      harness.eventLog.push('unsubscribed_hook_should_not_run');
    });
    unsubRemoved();

    runtime!.registerCachePurgeHook!(async () => {
      harness.eventLog.push('hook_start');
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
      harness.eventLog.push('hook_done');
    });

    await act(async () => {
      await runtime!.logout();
    });

    assert.equal(runtime!.authPhase, 'unauthenticated');
    assert.equal(runtime!.notice?.kind, 'signed_out');
    assert.equal(harness.eventLog.includes('unsubscribed_hook_should_not_run'), false);

    const hookDoneIdx = harness.eventLog.indexOf('hook_done');
    const opfsIdx = harness.eventLog.indexOf('opfs_remove:cube.parquet');
    const idbIdx = harness.eventLog.indexOf('idb_delete:local_bi_slice_cache');
    assert.ok(hookDoneIdx >= 1);
    assert.ok(opfsIdx > hookDoneIdx);
    assert.ok(idbIdx > hookDoneIdx);

    assert.equal(harness.localStorage.getItem('acme-bi:cached-rows'), null);
    assert.equal(harness.localStorage.getItem('acme-bi:locale'), 'en');
    assert.equal(harness.localStorage.getItem('acme-bi:theme'), 'light');
    assert.equal(harness.localStorage.getItem('acme-bi:appearance-v3'), '{"appearance":"light"}');
    assert.equal(harness.localStorage.getItem('acme-bi:accent'), 'emerald');
  });

  test('[intent: cross-tab BroadcastChannel purge signal triggers local purge hooks in sibling authenticated instance without re-broadcast loops and closes channels on phase transition]', async () => {
    const harness = installDomHarness({
      localInitial: {
        'acme-bi:locale': 'zh',
        'acme-bi:theme': 'dark',
        'acme-bi:appearance-v3': '{"appearance":"dark"}',
        'acme-bi:accent': 'amber',
        'acme-bi:query-cache': 'secret-tab-data',
      },
      opfsNames: ['shared_slice.parquet'],
      omitIndexedDbDatabasesApi: true,
    });
    cleanups.push(harness.restore);

    let runtimeA: BiShellRuntimeContext | null = null;
    let runtimeB: BiShellRuntimeContext | null = null;

    let tabAMode: 'ok' | 'purged' = 'ok';
    const fetchA = createAuthFetch(() => {
      if (tabAMode === 'ok') {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 'active',
            dataVersion: 'v1',
            permHash: 'ph-7',
            securityEpoch: 7,
          } satisfies HeartbeatResponse),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          ok: false,
          status: 'revoked',
          dataVersion: 'v1',
          permHash: 'ph-7',
          securityEpoch: 8,
          action: 'PURGE_LOCAL_CACHE',
        } satisfies HeartbeatResponse),
        { status: 403 },
      );
    });

    const fetchB = createAuthFetch(() => {
      return new Response(
        JSON.stringify({
          ok: true,
          status: 'active',
          dataVersion: 'v1',
          permHash: 'ph-7',
          securityEpoch: 7,
        } satisfies HeartbeatResponse),
        { status: 200 },
      );
    });

    let rootA: Root | null = null;
    let rootB: Root | null = null;
    await act(async () => {
      rootA = createRoot(harness.createContainer() as unknown as Element);
      rootB = createRoot(harness.createContainer() as unknown as Element);
      cleanups.push(() => {
        act(() => {
          rootA?.unmount();
          rootB?.unmount();
        });
      });
      rootA.render(
        React.createElement(BiShellApp, {
          plugin: createGenericPlugin((rt) => {
            runtimeA = rt;
          }),
          auth: {
            enabled: true,
            heartbeatIntervalMs: 30,
            fetchImpl: fetchA,
          },
        }),
      );
      rootB.render(
        React.createElement(BiShellApp, {
          plugin: createGenericPlugin((rt) => {
            runtimeB = rt;
          }),
          auth: {
            enabled: true,
            heartbeatIntervalMs: 60_000,
            fetchImpl: fetchB,
          },
        }),
      );
    });

    await waitUntil(
      () =>
        runtimeA?.authPhase === 'authenticated' &&
        runtimeB?.authPhase === 'authenticated' &&
        harness.broadcastRegistry.openCount === 2,
    );
    assert.equal(runtimeA!.authPhase, 'authenticated');
    assert.equal(runtimeB!.authPhase, 'authenticated');
    assert.equal(harness.broadcastRegistry.openCount, 2);

    runtimeB!.registerCachePurgeHook!(async () => {
      harness.eventLog.push('tabB_hook_start');
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
      harness.eventLog.push('tabB_hook_done');
    });

    tabAMode = 'purged';
    await waitUntil(
      () =>
        runtimeA?.authPhase === 'unauthenticated' &&
        runtimeB?.authPhase === 'unauthenticated' &&
        harness.broadcastRegistry.openCount === 0 &&
        harness.eventLog.includes('tabB_hook_done') &&
        harness.idbDeleted.includes('local_bi_slice_cache') &&
        harness.opfsRemaining.size === 0,
    );

    assert.equal(harness.broadcastRegistry.posted.length, 1);
    assert.equal(harness.broadcastRegistry.posted[0]?.channelName, 'bi_purge:acme-bi');
    assert.equal(
      (harness.broadcastRegistry.posted[0]?.data as { type?: string })?.type,
      'PURGE_LOCAL_CACHE',
    );

    assert.equal(runtimeA!.authPhase, 'unauthenticated');
    assert.equal(runtimeB!.authPhase, 'unauthenticated');
    assert.equal(runtimeB!.notice?.kind, 'purged');
    assert.equal(harness.broadcastRegistry.openCount, 0);

    const hookStartIdx = harness.eventLog.indexOf('tabB_hook_start');
    const hookDoneIdx = harness.eventLog.indexOf('tabB_hook_done');
    assert.ok(hookStartIdx >= 0);
    assert.ok(hookDoneIdx > hookStartIdx);
    assert.ok(harness.idbDeleted.includes('local_bi_slice_cache'));
    assert.equal(harness.opfsRemaining.size, 0);

    assert.equal(harness.localStorage.getItem('acme-bi:query-cache'), null);
    assert.equal(harness.localStorage.getItem('acme-bi:locale'), 'zh');
    assert.equal(harness.localStorage.getItem('acme-bi:theme'), 'dark');
    assert.equal(harness.localStorage.getItem('acme-bi:appearance-v3'), '{"appearance":"dark"}');
    assert.equal(harness.localStorage.getItem('acme-bi:accent'), 'amber');
  });

  test('[intent: React StrictMode child-before-parent remount with authEnabled=false exposes a non-aborted session signal and still fails closed after logout]', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.restore);

    const signalAbortedInChildEffect: Array<boolean | null> = [];
    const protectedFetchStatuses: number[] = [];
    let latestRuntime: BiShellRuntimeContext | null = null;

    function StrictChildProbe({ runtime }: { readonly runtime: BiShellRuntimeContext }) {
      React.useEffect(() => {
        const sig = runtime.getSessionAbortSignal?.() ?? null;
        signalAbortedInChildEffect.push(sig ? sig.aborted : null);
        let cancelled = false;
        void runtime
          .fetchProtected?.('/api/protected/probe')
          .then((res) => {
            if (!cancelled) {
              protectedFetchStatuses.push(res.status);
            }
          })
          .catch(() => {
            if (!cancelled) {
              protectedFetchStatuses.push(-1);
            }
          });
        return () => {
          cancelled = true;
        };
      }, [runtime]);

      return React.createElement('div', { 'data-strict-probe': runtime.authPhase }, runtime.authPhase);
    }

    const plugin: BiDomainPlugin = {
      domainId: 'acme-bi',
      storagePrefix: 'acme-bi',
      brand: { name: 'Acme BI', shortName: 'AB', defaultLocale: 'en' },
      navigation: {
        defaultRoute: 'overview',
        items: [{ id: 'overview', menuCode: 'overview', label: { zh: '概览', en: 'Overview' }, order: 1 }],
      },
      search: { fieldAliases: {} },
      i18n: { formatEnumLabel: (_group, code) => code },
      sampleSummary: [],
      getPageTitle: () => 'Acme BI',
      renderApp: (runtime) => {
        latestRuntime = runtime;
        return React.createElement(StrictChildProbe, { runtime });
      },
    };

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === '/api/protected/probe') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === '/api/auth/logout') {
        return new Response(JSON.stringify({ ok: true, action: 'PURGE_LOCAL_CACHE' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(harness.createContainer() as unknown as Element);
      cleanups.push(() => {
        act(() => {
          root?.unmount();
        });
      });
      root.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(BiShellApp, {
            plugin,
            auth: {
              enabled: false,
              fetchImpl,
            },
          }),
        ),
      );
    });

    await waitUntil(() => protectedFetchStatuses.length >= 1);

    assert.ok(signalAbortedInChildEffect.length >= 2, 'StrictMode must invoke child useEffect twice');
    assert.deepEqual(
      signalAbortedInChildEffect,
      signalAbortedInChildEffect.map(() => false),
    );
    assert.equal(latestRuntime!.getSessionAbortSignal!()?.aborted, false);
    assert.ok(protectedFetchStatuses.every((status) => status === 200));

    await act(async () => {
      await latestRuntime!.logout();
    });
    assert.equal(latestRuntime!.getSessionAbortSignal!()?.aborted, true);
    await assert.rejects(
      () => latestRuntime!.fetchProtected!('/api/protected/probe'),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
  });
});
