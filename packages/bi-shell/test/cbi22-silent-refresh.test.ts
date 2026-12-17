import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AuthProvidersResponse,
  AuthRefreshResponse,
  AuthSessionResponse,
  AuthUserIdentity,
  BiDomainPlugin,
  BiShellRuntimeContext,
  HeartbeatResponse,
} from '@local-bi/contracts';
import { BiShellApp, createSingleFlightRefresher } from '../src/index.ts';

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

  snapshot(): Record<string, string> {
    return Object.fromEntries(this.store.entries());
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
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

interface DomHarness {
  localStorage: MemoryStorage;
  sessionStorage: MemoryStorage;
  document: MinimalDocument;
  createContainer: () => MinimalElement;
  triggerVisibilityWakeup: () => void;
  restore: () => void;
}

function installDomHarness(options: { localInitial?: Record<string, string> } = {}): DomHarness {
  const g = globalThis as Record<string, unknown>;
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, val: unknown) => {
    if (!savedGlobals.has(key)) {
      savedGlobals.set(key, key in g ? g[key] : undefined);
    }
    g[key] = val;
  };

  const localStorage = new MemoryStorage(options.localInitial);
  const sessionStorage = new MemoryStorage();
  const docListeners = new Map<string, Set<() => void>>();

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
    addEventListener(type, listener) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      docListeners.get(type)?.delete(listener);
    },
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
  setGlobal('caches', { keys: async () => [], delete: async () => true });
  setGlobal('navigator', {
    storage: {
      getDirectory: async () => ({
        async *keys() {},
        removeEntry: async () => {},
      }),
    },
  });
  setGlobal('indexedDB', {
    databases: async () => [],
    deleteDatabase: () => {
      const req = {
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  });

  return {
    localStorage,
    sessionStorage,
    document: doc,
    createContainer: () => {
      const div = makeEl('div');
      doc.body.appendChild(div);
      return div;
    },
    triggerVisibilityWakeup: () => {
      doc.visibilityState = 'visible';
      for (const listener of docListeners.get('visibilitychange') ?? []) {
        listener();
      }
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

function createTestPlugin(onRuntime: (rt: BiShellRuntimeContext) => void): BiDomainPlugin {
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

function readAuthHeader(input: RequestInfo | URL, init?: RequestInit): string | null {
  if (init?.headers) {
    const h = new Headers(init.headers);
    const val = h.get('Authorization');
    if (val) return val;
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input.headers.get('Authorization');
  }
  return null;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushEffects(delayMs = 0): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    }
    await flushEffects(5);
  }
}

describe('@local-bi/bi-shell CBI-22 silent refresh & single-flight deduplication', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  test('[intent: barrel index exports createSingleFlightRefresher]', () => {
    assert.equal(typeof createSingleFlightRefresher, 'function');
  });

  test('[intent: concurrent fetchProtected 401s (including Request with body) + visibilitychange wake-up share strictly 1 POST /api/auth/refresh and retry with the fresh token]', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.restore);

    let runtime: BiShellRuntimeContext | null = null;
    const plugin = createTestPlugin((rt) => {
      runtime = rt;
    });

    let activeToken = 'jwt-initial';
    let refreshCount = 0;
    let refreshGate = createDeferred<Response>();
    let interceptPostInitialBoot = false;
    const protectedLog: Array<{ url: string; auth: string | null; body: string | null }> = [];
    const heartbeatLog: Array<{ auth: string | null }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'http://127.0.0.1:3000').pathname;
      const auth = readAuthHeader(input, init);

      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
      }
      if (pathname === '/api/auth/session') {
        const body: AuthSessionResponse = {
          ok: true,
          user: SAMPLE_USER,
          session: {
            sessionId: 'sess_7d',
            providerId: 'mock',
            isSynthetic: true,
            securityEpoch: 7,
            permHash: 'ph-7',
            expiresAt: '2026-12-18T00:00:00.000Z',
          },
        };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      if (pathname === '/api/auth/refresh') {
        refreshCount += 1;
        if (!interceptPostInitialBoot) {
          const bootRefresh: AuthRefreshResponse = {
            ok: true,
            accessToken: 'jwt-initial',
            tokenType: 'Bearer',
            expiresIn: 300,
            user: SAMPLE_USER,
            securityEpoch: 7,
            permHash: 'ph-7',
          };
          return new Response(JSON.stringify(bootRefresh), { status: 200 });
        }
        return refreshGate.promise;
      }
      if (pathname === '/api/auth/heartbeat') {
        heartbeatLog.push({ auth });
        if (auth !== `Bearer ${activeToken}`) {
          return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
        }
        const hb: HeartbeatResponse = {
          ok: true,
          status: 'active',
          dataVersion: 'v1',
          permHash: 'ph-7',
          securityEpoch: 7,
        };
        return new Response(JSON.stringify(hb), { status: 200 });
      }
      if (pathname.startsWith('/api/query/') || pathname === '/api/datasets/manifest') {
        let bodyText: string | null = null;
        if (typeof Request !== 'undefined' && input instanceof Request) {
          bodyText = await input.text();
        } else if (typeof init?.body === 'string') {
          bodyText = init.body;
        }
        protectedLog.push({ url: pathname, auth, body: bodyText });
        if (auth !== `Bearer ${activeToken}`) {
          return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
        }
        return new Response(JSON.stringify({ ok: true, path: pathname, body: bodyText }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const container = harness.createContainer();
    let root: Root | null = null;
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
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
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    await waitUntil(() => runtime?.authPhase === 'authenticated' && heartbeatLog.length >= 1);
    assert.equal(refreshCount, 1);
    assert.equal(runtime!.getAccessToken(), 'jwt-initial');

    interceptPostInitialBoot = true;
    activeToken = 'jwt-refreshed-1';

    let p1!: Promise<Response>;
    let p2!: Promise<Response>;
    let p3!: Promise<Response>;
    await act(async () => {
      p1 = runtime!.fetchProtected!('/api/datasets/manifest');
      p2 = runtime!.fetchProtected!('/api/query/sales');
      p3 = runtime!.fetchProtected!(
        new Request('http://127.0.0.1:3000/api/query/post', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ metric: 'gmv' }),
        }),
      );
      harness.triggerVisibilityWakeup();
    });

    await waitUntil(() => refreshCount === 2 && heartbeatLog.length >= 2);
    await flushEffects();
    assert.equal(refreshCount, 2);

    const refreshedBody: AuthRefreshResponse = {
      ok: true,
      accessToken: 'jwt-refreshed-1',
      tokenType: 'Bearer',
      expiresIn: 300,
      user: SAMPLE_USER,
      securityEpoch: 7,
      permHash: 'ph-7',
    };
    let responses!: [Response, Response, Response];
    await act(async () => {
      refreshGate.resolve(new Response(JSON.stringify(refreshedBody), { status: 200 }));
      responses = await Promise.all([p1, p2, p3]);
    });
    const [r1, r2, r3] = responses;
    await waitUntil(() => heartbeatLog.length >= 3);

    assert.equal(refreshCount, 2);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.deepEqual(await r3.json(), {
      ok: true,
      path: '/api/query/post',
      body: JSON.stringify({ metric: 'gmv' }),
    });
    assert.equal(runtime!.getAccessToken(), 'jwt-refreshed-1');
    assert.equal(runtime!.authPhase, 'authenticated');
    assert.equal(runtime!.notice, null);

    const retriedEntries = protectedLog.filter((e) => e.auth === 'Bearer jwt-refreshed-1');
    assert.equal(retriedEntries.length, 3);
    assert.equal(heartbeatLog[heartbeatLog.length - 1]?.auth, 'Bearer jwt-refreshed-1');
  });

  test('[intent: fetchProtected 401 -> /api/auth/refresh 403 SESSION_REVOKED or KILL_SWITCH_ACTIVE triggers handleRevokeOrPurge(purged) and clears caches]', async () => {
    for (const scenario of [
      {
        name: 'SESSION_REVOKED',
        status: 403,
        body: { ok: false, code: 'SESSION_REVOKED', action: 'PURGE_LOCAL_CACHE' },
      },
      {
        name: 'KILL_SWITCH_ACTIVE',
        status: 503,
        body: { ok: false, code: 'KILL_SWITCH_ACTIVE', message: 'Halted' },
      },
    ]) {
      const harness = installDomHarness({
        localInitial: {
          'acme-bi:locale': 'zh',
          'acme-bi:sensitive-cache': 'secret-rows',
        },
      });
      cleanups.push(harness.restore);

      let runtime: BiShellRuntimeContext | null = null;
      const plugin = createTestPlugin((rt) => {
        runtime = rt;
      });

      let postBootRefresh = false;
      const fetchImpl: typeof fetch = async (input) => {
        const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
        if (pathname === '/api/auth/providers') {
          return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
        }
        if (pathname === '/api/auth/session') {
          const body: AuthSessionResponse = {
            ok: true,
            user: SAMPLE_USER,
            session: {
              sessionId: 'sess_7d',
              providerId: 'mock',
              isSynthetic: true,
              securityEpoch: 7,
              permHash: 'ph-7',
              expiresAt: '2026-12-18T00:00:00.000Z',
            },
          };
          return new Response(JSON.stringify(body), { status: 200 });
        }
        if (pathname === '/api/auth/refresh') {
          if (!postBootRefresh) {
            return new Response(
              JSON.stringify({
                ok: true,
                accessToken: 'jwt-initial',
                tokenType: 'Bearer',
                expiresIn: 300,
                user: SAMPLE_USER,
                securityEpoch: 7,
                permHash: 'ph-7',
              } satisfies AuthRefreshResponse),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify(scenario.body), { status: scenario.status });
        }
        if (pathname === '/api/auth/heartbeat') {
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
        if (pathname === '/api/datasets/manifest') {
          return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
        }
        throw new Error(`Unexpected URL: ${pathname}`);
      };

      const container = harness.createContainer();
      let root: Root | null = null;
      await act(async () => {
        root = createRoot(container as unknown as HTMLElement);
        root.render(
          React.createElement(BiShellApp, {
            plugin,
            auth: { enabled: true, heartbeatIntervalMs: 60_000, fetchImpl },
          }),
        );
      });
      cleanups.push(() => {
        act(() => {
          root?.unmount();
        });
      });

      await waitUntil(() => runtime?.authPhase === 'authenticated');
      let purgeHookCalled = false;
      runtime!.registerCachePurgeHook!(() => {
        purgeHookCalled = true;
      });

      postBootRefresh = true;
      let res!: Response;
      await act(async () => {
        res = await runtime!.fetchProtected!('/api/datasets/manifest');
      });

      assert.equal(res.status, 401, `${scenario.name}: returns initial 401 response after purge`);
      assert.equal(purgeHookCalled, true, `${scenario.name}: purge hook must run`);
      assert.equal(runtime!.authPhase, 'unauthenticated');
      assert.equal(runtime!.notice?.kind, 'purged');
      assert.deepEqual(harness.localStorage.snapshot(), { 'acme-bi:locale': 'zh' });
      await assert.rejects(() => runtime!.fetchProtected!('/api/datasets/manifest'));
    }
  });

  test('[intent: fetchProtected 401 -> /api/auth/refresh 401 triggers handleRevokeOrPurge(expired) and transitions to unauthenticated]', async () => {
    const harness = installDomHarness({
      localInitial: {
        'acme-bi:locale': 'en',
        'acme-bi:sensitive-cache': 'secret-rows',
      },
    });
    cleanups.push(harness.restore);

    let runtime: BiShellRuntimeContext | null = null;
    const plugin = createTestPlugin((rt) => {
      runtime = rt;
    });

    let postBootRefresh = false;
    const fetchImpl: typeof fetch = async (input) => {
      const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
      }
      if (pathname === '/api/auth/session') {
        return new Response(
          JSON.stringify({
            ok: true,
            user: SAMPLE_USER,
            session: {
              sessionId: 'sess_7d',
              providerId: 'mock',
              isSynthetic: true,
              securityEpoch: 7,
              permHash: 'ph-7',
              expiresAt: '2026-12-18T00:00:00.000Z',
            },
          } satisfies AuthSessionResponse),
          { status: 200 },
        );
      }
      if (pathname === '/api/auth/refresh') {
        if (!postBootRefresh) {
          return new Response(
            JSON.stringify({
              ok: true,
              accessToken: 'jwt-initial',
              tokenType: 'Bearer',
              expiresIn: 300,
              user: SAMPLE_USER,
              securityEpoch: 7,
              permHash: 'ph-7',
            } satisfies AuthRefreshResponse),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
      }
      if (pathname === '/api/auth/heartbeat') {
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
      if (pathname === '/api/datasets/manifest') {
        return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
      }
      throw new Error(`Unexpected URL: ${pathname}`);
    };

    const container = harness.createContainer();
    let root: Root | null = null;
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        React.createElement(BiShellApp, {
          plugin,
          auth: { enabled: true, heartbeatIntervalMs: 60_000, fetchImpl },
        }),
      );
    });
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    await waitUntil(() => runtime?.authPhase === 'authenticated');
    postBootRefresh = true;

    let res!: Response;
    await act(async () => {
      res = await runtime!.fetchProtected!('/api/datasets/manifest');
    });

    assert.equal(res.status, 401);
    assert.equal(runtime!.authPhase, 'unauthenticated');
    assert.equal(runtime!.notice?.kind, 'expired');
    assert.deepEqual(harness.localStorage.snapshot(), { 'acme-bi:locale': 'en' });
  });

  test('[intent: fetchProtected 401 -> /api/auth/refresh 200 with drifted permHash or securityEpoch triggers immediate purge and NEVER retries protected endpoint with drifted credentials]', async () => {
    for (const drift of [
      { label: 'permHash drift', securityEpoch: 7, permHash: 'ph-drifted' },
      { label: 'securityEpoch drift', securityEpoch: 8, permHash: 'ph-7' },
    ]) {
      const harness = installDomHarness({
        localInitial: {
          'acme-bi:locale': 'en',
          'acme-bi:sensitive-cache': 'secret-rows',
        },
      });
      cleanups.push(harness.restore);

      let runtime: BiShellRuntimeContext | null = null;
      const plugin = createTestPlugin((rt) => {
        runtime = rt;
      });

      let postBootRefresh = false;
      const protectedCalls: Array<string | null> = [];

      const fetchImpl: typeof fetch = async (input, init) => {
        const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
        const auth = readAuthHeader(input, init);
        if (pathname === '/api/auth/providers') {
          return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
        }
        if (pathname === '/api/auth/session') {
          return new Response(
            JSON.stringify({
              ok: true,
              user: SAMPLE_USER,
              session: {
                sessionId: 'sess_7d',
                providerId: 'mock',
                isSynthetic: true,
                securityEpoch: 7,
                permHash: 'ph-7',
                expiresAt: '2026-12-18T00:00:00.000Z',
              },
            } satisfies AuthSessionResponse),
            { status: 200 },
          );
        }
        if (pathname === '/api/auth/refresh') {
          if (!postBootRefresh) {
            return new Response(
              JSON.stringify({
                ok: true,
                accessToken: 'jwt-initial',
                tokenType: 'Bearer',
                expiresIn: 300,
                user: SAMPLE_USER,
                securityEpoch: 7,
                permHash: 'ph-7',
              } satisfies AuthRefreshResponse),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              ok: true,
              accessToken: 'jwt-drifted-never-use',
              tokenType: 'Bearer',
              expiresIn: 300,
              user: SAMPLE_USER,
              securityEpoch: drift.securityEpoch,
              permHash: drift.permHash,
            } satisfies AuthRefreshResponse),
            { status: 200 },
          );
        }
        if (pathname === '/api/auth/heartbeat') {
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
        if (pathname === '/api/datasets/manifest') {
          protectedCalls.push(auth);
          return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
        }
        throw new Error(`Unexpected URL: ${pathname}`);
      };

      const container = harness.createContainer();
      let root: Root | null = null;
      await act(async () => {
        root = createRoot(container as unknown as HTMLElement);
        root.render(
          React.createElement(BiShellApp, {
            plugin,
            auth: { enabled: true, heartbeatIntervalMs: 60_000, fetchImpl },
          }),
        );
      });
      cleanups.push(() => {
        act(() => {
          root?.unmount();
        });
      });

      await waitUntil(() => runtime?.authPhase === 'authenticated');
      postBootRefresh = true;

      let res!: Response;
      await act(async () => {
        res = await runtime!.fetchProtected!('/api/datasets/manifest');
      });

      assert.equal(res.status, 401, `${drift.label}: returns initial 401 without retrying`);
      assert.deepEqual(
        protectedCalls,
        ['Bearer jwt-initial'],
        `${drift.label}: must NOT retry protected endpoint with drifted token`,
      );
      assert.equal(runtime!.authPhase, 'unauthenticated');
      assert.equal(runtime!.notice?.kind, 'purged');
      assert.equal(runtime!.getAccessToken(), null);
      assert.deepEqual(harness.localStorage.snapshot(), { 'acme-bi:locale': 'en' });
    }
  });

  test('[intent: transient 503 during local backend restart on /api/auth/refresh (via fetchProtected or visibilitychange heartbeat) keeps user authenticated and recovers on next call]', async () => {
    const harness = installDomHarness({
      localInitial: { 'acme-bi:sensitive-cache': 'keep-during-restart' },
    });
    cleanups.push(harness.restore);

    let runtime: BiShellRuntimeContext | null = null;
    const plugin = createTestPlugin((rt) => {
      runtime = rt;
    });

    let refreshMode: 'boot' | 'outage_503' | 'recovered' = 'boot';
    let activeToken = 'jwt-initial';
    let heartbeatCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
      const auth = readAuthHeader(input, init);
      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
      }
      if (pathname === '/api/auth/session') {
        return new Response(
          JSON.stringify({
            ok: true,
            user: SAMPLE_USER,
            session: {
              sessionId: 'sess_7d',
              providerId: 'mock',
              isSynthetic: true,
              securityEpoch: 7,
              permHash: 'ph-7',
              expiresAt: '2026-12-18T00:00:00.000Z',
            },
          } satisfies AuthSessionResponse),
          { status: 200 },
        );
      }
      if (pathname === '/api/auth/refresh') {
        if (refreshMode === 'outage_503') {
          return new Response(JSON.stringify({ ok: false, message: 'Backend restarting' }), {
            status: 503,
          });
        }
        const token = refreshMode === 'boot' ? 'jwt-initial' : 'jwt-recovered';
        return new Response(
          JSON.stringify({
            ok: true,
            accessToken: token,
            tokenType: 'Bearer',
            expiresIn: 300,
            user: SAMPLE_USER,
            securityEpoch: 7,
            permHash: 'ph-7',
          } satisfies AuthRefreshResponse),
          { status: 200 },
        );
      }
      if (pathname === '/api/auth/heartbeat') {
        heartbeatCalls += 1;
        if (auth !== `Bearer ${activeToken}`) {
          return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
        }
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
      if (pathname === '/api/datasets/manifest') {
        if (auth !== `Bearer ${activeToken}`) {
          return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
        }
        return new Response(JSON.stringify({ ok: true, datasets: ['d1'] }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${pathname}`);
    };

    const container = harness.createContainer();
    let root: Root | null = null;
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        React.createElement(BiShellApp, {
          plugin,
          auth: { enabled: true, heartbeatIntervalMs: 60_000, fetchImpl },
        }),
      );
    });
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    await waitUntil(() => runtime?.authPhase === 'authenticated' && heartbeatCalls >= 1);

    activeToken = 'jwt-recovered';
    refreshMode = 'outage_503';

    let outageRes!: Response;
    await act(async () => {
      outageRes = await runtime!.fetchProtected!('/api/datasets/manifest');
    });
    assert.equal(outageRes.status, 401);
    assert.equal(runtime!.authPhase, 'authenticated');
    assert.equal(runtime!.notice, null);
    assert.equal(harness.localStorage.getItem('acme-bi:sensitive-cache'), 'keep-during-restart');

    const hbBeforeWake = heartbeatCalls;
    await act(async () => {
      harness.triggerVisibilityWakeup();
    });
    await waitUntil(() => heartbeatCalls > hbBeforeWake);
    await flushEffects();
    assert.equal(runtime!.authPhase, 'authenticated');
    assert.equal(runtime!.notice, null);

    refreshMode = 'recovered';
    let recoveredRes!: Response;
    await act(async () => {
      recoveredRes = await runtime!.fetchProtected!('/api/datasets/manifest');
    });
    assert.equal(recoveredRes.status, 200);
    assert.deepEqual(await recoveredRes.json(), { ok: true, datasets: ['d1'] });
    assert.equal(runtime!.getAccessToken(), 'jwt-recovered');
    assert.equal(runtime!.authPhase, 'authenticated');
  });

  test('[intent: fetchProtected with explicit caller Authorization header returning 401 does NOT trigger silent refresh or logout]', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.restore);

    let runtime: BiShellRuntimeContext | null = null;
    const plugin = createTestPlugin((rt) => {
      runtime = rt;
    });

    let refreshCount = 0;
    let capturedAuth: string | null = null;
    const fetchImpl: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
      }
      if (pathname === '/api/auth/session') {
        return new Response(
          JSON.stringify({
            ok: true,
            user: SAMPLE_USER,
            session: {
              sessionId: 'sess_7d',
              providerId: 'mock',
              isSynthetic: true,
              securityEpoch: 7,
              permHash: 'ph-7',
              expiresAt: '2026-12-18T00:00:00.000Z',
            },
          } satisfies AuthSessionResponse),
          { status: 200 },
        );
      }
      if (pathname === '/api/auth/refresh') {
        refreshCount += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            accessToken: 'jwt-initial',
            tokenType: 'Bearer',
            expiresIn: 300,
            user: SAMPLE_USER,
            securityEpoch: 7,
            permHash: 'ph-7',
          } satisfies AuthRefreshResponse),
          { status: 200 },
        );
      }
      if (pathname === '/api/auth/heartbeat') {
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
      if (pathname === '/api/custom-auth-endpoint') {
        capturedAuth = readAuthHeader(input, init);
        return new Response(JSON.stringify({ ok: false, code: 'CUSTOM_AUTH_FAILED' }), {
          status: 401,
        });
      }
      throw new Error(`Unexpected URL: ${pathname}`);
    };

    const container = harness.createContainer();
    let root: Root | null = null;
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        React.createElement(BiShellApp, {
          plugin,
          auth: { enabled: true, heartbeatIntervalMs: 60_000, fetchImpl },
        }),
      );
    });
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    await waitUntil(() => runtime?.authPhase === 'authenticated');
    assert.equal(refreshCount, 1);

    let res!: Response;
    await act(async () => {
      res = await runtime!.fetchProtected!('/api/custom-auth-endpoint', {
        headers: { Authorization: 'Bearer custom-caller-token' },
      });
    });

    assert.equal(res.status, 401);
    assert.equal(capturedAuth, 'Bearer custom-caller-token');
    assert.equal(refreshCount, 1);
    assert.equal(runtime!.authPhase, 'authenticated');
  });

  test('[intent: runHeartbeat cannot overwrite purged accessToken or user when concurrent fetchProtected single-flight refresh detects baseline drift first]', async () => {
    const harness = installDomHarness({
      localInitial: { 'acme-bi:locale': 'en', 'acme-bi:sensitive': 'secret' },
    });
    cleanups.push(harness.restore);

    let runtime: BiShellRuntimeContext | null = null;
    const plugin = createTestPlugin((rt) => {
      runtime = rt;
    });

    let postBoot = false;
    let refreshCount = 0;
    const refreshGate = createDeferred<Response>();
    const retriedHeartbeatGate = createDeferred<Response>();
    let retriedHeartbeatSeen = false;
    let heartbeatCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
      const auth = readAuthHeader(input, init);
      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
      }
      if (pathname === '/api/auth/session') {
        return new Response(
          JSON.stringify({
            ok: true,
            user: SAMPLE_USER,
            session: {
              sessionId: 'sess_7d',
              providerId: 'mock',
              isSynthetic: true,
              securityEpoch: 7,
              permHash: 'ph-7',
              expiresAt: '2026-12-18T00:00:00.000Z',
            },
          } satisfies AuthSessionResponse),
          { status: 200 },
        );
      }
      if (pathname === '/api/auth/refresh') {
        refreshCount += 1;
        if (!postBoot) {
          return new Response(
            JSON.stringify({
              ok: true,
              accessToken: 'jwt-initial',
              tokenType: 'Bearer',
              expiresIn: 300,
              user: SAMPLE_USER,
              securityEpoch: 7,
              permHash: 'ph-7',
            } satisfies AuthRefreshResponse),
            { status: 200 },
          );
        }
        return refreshGate.promise;
      }
      if (pathname === '/api/auth/heartbeat') {
        heartbeatCalls += 1;
        if (!postBoot && auth === 'Bearer jwt-initial') {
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
        if (auth === 'Bearer jwt-drifted') {
          retriedHeartbeatSeen = true;
          return retriedHeartbeatGate.promise;
        }
        return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
      }
      if (pathname === '/api/datasets/manifest') {
        return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
      }
      throw new Error(`Unexpected URL: ${pathname}`);
    };

    const container = harness.createContainer();
    let root: Root | null = null;
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        React.createElement(BiShellApp, {
          plugin,
          auth: { enabled: true, heartbeatIntervalMs: 60_000, fetchImpl },
        }),
      );
    });
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    await waitUntil(() => runtime?.authPhase === 'authenticated' && heartbeatCalls >= 1);
    postBoot = true;

    let protectedPromise!: Promise<Response>;
    await act(async () => {
      protectedPromise = runtime!.fetchProtected!('/api/datasets/manifest');
      harness.triggerVisibilityWakeup();
    });

    await waitUntil(() => refreshCount === 2 && heartbeatCalls >= 2);

    await act(async () => {
      refreshGate.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            accessToken: 'jwt-drifted',
            tokenType: 'Bearer',
            expiresIn: 300,
            user: { ...SAMPLE_USER, displayName: 'Drifted User' },
            securityEpoch: 7,
            permHash: 'ph-drifted',
          } satisfies AuthRefreshResponse),
          { status: 200 },
        ),
      );
      const protectedRes = await protectedPromise;
      assert.equal(protectedRes.status, 401);
    });

    assert.equal(runtime!.authPhase, 'unauthenticated');
    assert.equal(runtime!.notice?.kind, 'purged');
    assert.equal(runtime!.getAccessToken(), null);
    assert.equal(runtime!.user, null);

    await waitUntil(() => retriedHeartbeatSeen);
    await act(async () => {
      retriedHeartbeatGate.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            status: 'active',
            dataVersion: 'v1',
            permHash: 'ph-drifted',
            securityEpoch: 7,
          } satisfies HeartbeatResponse),
          { status: 200 },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(runtime!.authPhase, 'unauthenticated');
    assert.equal(runtime!.notice?.kind, 'purged');
    assert.equal(runtime!.getAccessToken(), null);
    assert.equal(runtime!.user, null);
  });

  test('[intent: mid-flight logout while runHeartbeat awaits silent refresh keeps session signed_out with null token and user]', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.restore);

    let runtime: BiShellRuntimeContext | null = null;
    const plugin = createTestPlugin((rt) => {
      runtime = rt;
    });

    let postBoot = false;
    let refreshCount = 0;
    let heartbeatCalls = 0;
    const refreshGate = createDeferred<Response>();

    const fetchImpl: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
      const auth = readAuthHeader(input, init);
      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
      }
      if (pathname === '/api/auth/session') {
        return new Response(
          JSON.stringify({
            ok: true,
            user: SAMPLE_USER,
            session: {
              sessionId: 'sess_7d',
              providerId: 'mock',
              isSynthetic: true,
              securityEpoch: 7,
              permHash: 'ph-7',
              expiresAt: '2026-12-18T00:00:00.000Z',
            },
          } satisfies AuthSessionResponse),
          { status: 200 },
        );
      }
      if (pathname === '/api/auth/refresh') {
        refreshCount += 1;
        if (!postBoot) {
          return new Response(
            JSON.stringify({
              ok: true,
              accessToken: 'jwt-initial',
              tokenType: 'Bearer',
              expiresIn: 300,
              user: SAMPLE_USER,
              securityEpoch: 7,
              permHash: 'ph-7',
            } satisfies AuthRefreshResponse),
            { status: 200 },
          );
        }
        return refreshGate.promise;
      }
      if (pathname === '/api/auth/heartbeat') {
        heartbeatCalls += 1;
        if (!postBoot && auth === 'Bearer jwt-initial') {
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
        return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
      }
      if (pathname === '/api/auth/logout') {
        return new Response(JSON.stringify({ ok: true, action: 'PURGE_LOCAL_CACHE' }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected URL: ${pathname}`);
    };

    const container = harness.createContainer();
    let root: Root | null = null;
    await act(async () => {
      root = createRoot(container as unknown as HTMLElement);
      root.render(
        React.createElement(BiShellApp, {
          plugin,
          auth: { enabled: true, heartbeatIntervalMs: 60_000, fetchImpl },
        }),
      );
    });
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    await waitUntil(() => runtime?.authPhase === 'authenticated' && heartbeatCalls >= 1);
    postBoot = true;

    await act(async () => {
      harness.triggerVisibilityWakeup();
    });
    await waitUntil(() => refreshCount === 2);

    await act(async () => {
      await runtime!.logout();
    });
    assert.equal(runtime!.authPhase, 'unauthenticated');
    assert.equal(runtime!.notice?.kind, 'signed_out');

    await act(async () => {
      refreshGate.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            accessToken: 'jwt-stale-after-logout',
            tokenType: 'Bearer',
            expiresIn: 300,
            user: SAMPLE_USER,
            securityEpoch: 7,
            permHash: 'ph-7',
          } satisfies AuthRefreshResponse),
          { status: 200 },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(runtime!.authPhase, 'unauthenticated');
    assert.equal(runtime!.notice?.kind, 'signed_out');
    assert.equal(runtime!.getAccessToken(), null);
    assert.equal(runtime!.user, null);
  });
});
