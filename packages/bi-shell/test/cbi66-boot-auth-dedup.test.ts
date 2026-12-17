import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AuthLogoutResponse,
  AuthProvidersResponse,
  AuthSessionResponse,
  AuthUserIdentity,
  BiDomainPlugin,
  BiShellRuntimeContext,
  HeartbeatResponse,
} from '@local-bi/contracts';
import { BiShellApp } from '../src/BiShellApp.tsx';

const SAMPLE_USER: AuthUserIdentity = {
  userId: 'usr_cbi66_admin',
  displayName: 'CBI66 Admin',
  departmentId: 'dept_ops',
  ancestorDeptIds: ['dept_ops'],
  roles: ['platform_admin'],
  activeSecurityEpoch: 3,
  permVersion: 1,
  isSynthetic: true,
};

const PROVIDERS_RESP: AuthProvidersResponse = {
  ok: true,
  activeProvider: 'mock',
  supportsMockLogin: true,
  guestEnabled: false,
};

function installMinimalDom() {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  const setGlobal = (k: string, v: unknown) => {
    if (!saved.has(k)) saved.set(k, k in g ? g[k] : undefined);
    g[k] = v;
  };

  class MemoryStorage implements Storage {
    private m = new Map<string, string>();
    get length() { return this.m.size; }
    clear() { this.m.clear(); }
    getItem(k: string) { return this.m.get(k) ?? null; }
    key(i: number) { return Array.from(this.m.keys())[i] ?? null; }
    removeItem(k: string) { this.m.delete(k); }
    setItem(k: string, v: string) { this.m.set(k, v); }
  }

  class FakeIFrame {}
  const docListeners = new Map<string, Set<() => void>>();
  let docObjRef: Record<string, unknown> | null = null;
  const makeNode = (tag: string): Record<string, unknown> => {
    const children: Record<string, unknown>[] = [];
    const node: Record<string, unknown> = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      children,
      parentNode: null,
      ownerDocument: docObjRef,
      textContent: '',
      style: {},
      attributes: new Map<string, string>(),
      appendChild(c: Record<string, unknown>) {
        c.parentNode = node;
        children.push(c);
        return c;
      },
      removeChild(c: Record<string, unknown>) {
        const idx = children.indexOf(c);
        if (idx >= 0) children.splice(idx, 1);
        c.parentNode = null;
        return c;
      },
      insertBefore(c: Record<string, unknown>, ref: Record<string, unknown> | null) {
        c.parentNode = node;
        if (!ref) children.push(c);
        else {
          const idx = children.indexOf(ref);
          if (idx >= 0) children.splice(idx, 0, c);
          else children.push(c);
        }
        return c;
      },
      setAttribute(k: string, v: string) {
        (node.attributes as Map<string, string>).set(k, String(v));
      },
      removeAttribute(k: string) {
        (node.attributes as Map<string, string>).delete(k);
      },
      getAttribute(k: string) {
        return (node.attributes as Map<string, string>).get(k) ?? null;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    return node;
  };

  const docObj: Record<string, unknown> = {
    nodeType: 9,
    visibilityState: 'visible',
    defaultView: null,
    activeElement: null,
    createElement: (tag: string) => {
      const n = makeNode(tag);
      n.ownerDocument = docObj;
      return n;
    },
    createTextNode: (data: string) => ({
      nodeType: 3,
      data,
      textContent: data,
      parentNode: null,
      ownerDocument: docObj,
    }),
    createComment: (data: string) => ({
      nodeType: 8,
      data,
      parentNode: null,
      ownerDocument: docObj,
    }),
    addEventListener(type: string, fn: () => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      docListeners.get(type)?.delete(fn);
    },
  };
  docObjRef = docObj;
  docObj.body = makeNode('body');
  docObj.documentElement = makeNode('html');

  const winObj = {
    document: docObj,
    HTMLIFrameElement: FakeIFrame,
    location: {
      href: 'http://127.0.0.1:3000/permissions',
      origin: 'http://127.0.0.1:3000',
      pathname: '/permissions',
      search: '',
      hash: '',
      assign() {},
    },
    localStorage: new MemoryStorage(),
    sessionStorage: new MemoryStorage(),
    history: { replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
  docObj.defaultView = winObj;

  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setGlobal('window', winObj);
  setGlobal('document', docObj);
  setGlobal('localStorage', winObj.localStorage);
  setGlobal('sessionStorage', winObj.sessionStorage);
  setGlobal('HTMLIFrameElement', FakeIFrame);

  return {
    container: makeNode('div'),
    triggerVisibilityWakeup() {
      for (const fn of docListeners.get('visibilitychange') ?? []) {
        fn();
      }
    },
    restore() {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

function createPlugin(onRuntime: (rt: BiShellRuntimeContext) => void): BiDomainPlugin {
  return {
    domainId: 'acme',
    storagePrefix: 'acme_cbi66',
    brand: { name: 'Acme', shortName: 'AC', defaultLocale: 'en' },
    navigation: {
      defaultRoute: 'overview',
      items: [{ id: 'overview', menuCode: 'overview', label: { zh: '总览', en: 'Overview' }, order: 1 }],
    },
    search: { fieldAliases: {} },
    i18n: { formatEnumLabel: (_g, c) => c },
    sampleSummary: [],
    getPageTitle: () => 'Acme',
    renderApp: (rt) => {
      onRuntime(rt);
      return React.createElement('div', { 'data-phase': rt.authPhase }, rt.authPhase);
    },
  };
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('CBI-66 BiShellApp boot auth call deduplication', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  test('authenticated boot with session-minted accessToken fires ONLY /api/auth/session (0 providers, 0 refresh, 0 immediate heartbeat), lazily loads providers on logout, and still runs visibilitychange heartbeat', async () => {
    const dom = installMinimalDom();
    cleanups.push(dom.restore);

    const calls: string[] = [];
    let capturedProtectedAuth: string | null = null;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'http://127.0.0.1:3000').pathname;
      calls.push(`${init?.method ?? 'GET'} ${pathname}`);

      if (pathname === '/api/auth/session') {
        const body: AuthSessionResponse & {
          accessToken: string;
          tokenType: 'Bearer';
          expiresIn: number;
        } = {
          ok: true,
          user: SAMPLE_USER,
          session: {
            sessionId: 'sess_cbi66',
            providerId: 'mock',
            isSynthetic: true,
            securityEpoch: 3,
            permHash: 'ph-cbi66',
            expiresAt: '2026-12-20T00:00:00.000Z',
          },
          policyRevision: 2,
          accessToken: 'jwt-from-session',
          tokenType: 'Bearer',
          expiresIn: 300,
        };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
      }
      if (pathname === '/api/auth/heartbeat') {
        const hb: HeartbeatResponse = {
          ok: true,
          status: 'active',
          dataVersion: 'v1',
          permHash: 'ph-cbi66',
          securityEpoch: 3,
          policyRevision: 2,
        };
        return new Response(JSON.stringify(hb), { status: 200 });
      }
      if (pathname === '/api/protected-check') {
        capturedProtectedAuth = new Headers(init?.headers).get('authorization');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (pathname === '/api/auth/logout') {
        const out: AuthLogoutResponse = { ok: true, action: 'PURGE_LOCAL_CACHE' };
        return new Response(JSON.stringify(out), { status: 200 });
      }
      throw new Error(`Unexpected boot call: ${pathname}`);
    };

    let runtime = null as BiShellRuntimeContext | null;
    let root: Root | null = null;
    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        React.createElement(BiShellApp, {
          plugin: createPlugin((rt) => {
            runtime = rt;
          }),
          auth: { enabled: true, heartbeatIntervalMs: 120_000, fetchImpl },
        }),
      );
      await flush(12);
    });
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    assert.equal(runtime?.authPhase, 'authenticated');
    assert.equal(runtime?.getAccessToken(), 'jwt-from-session');
    assert.deepEqual(calls, ['GET /api/auth/session']);

    const checkRes = await runtime!.fetchProtected!('/api/protected-check');
    assert.equal(checkRes.status, 200);
    assert.equal(capturedProtectedAuth, 'Bearer jwt-from-session');

    await act(async () => {
      dom.triggerVisibilityWakeup();
      await flush(10);
    });
    assert.ok(calls.includes('GET /api/auth/heartbeat'));

    await act(async () => {
      await runtime!.logout();
      await flush(10);
    });
    assert.equal(runtime?.authPhase, 'unauthenticated');
    assert.equal(calls.filter((c) => c === 'GET /api/auth/providers').length, 1);
    assert.equal(runtime?.providers?.activeProvider, 'mock');
  });

  test('unauthenticated boot (401 on /api/auth/session) fetches /api/auth/providers for login gate', async () => {
    const dom = installMinimalDom();
    cleanups.push(dom.restore);

    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
      calls.push(`${init?.method ?? 'GET'} ${pathname}`);
      if (pathname === '/api/auth/session') {
        return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED' }), { status: 401 });
      }
      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
      }
      throw new Error(`Unexpected call: ${pathname}`);
    };

    let runtime = null as BiShellRuntimeContext | null;
    let root: Root | null = null;
    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        React.createElement(BiShellApp, {
          plugin: createPlugin((rt) => {
            runtime = rt;
          }),
          auth: { enabled: true, heartbeatIntervalMs: 120_000, fetchImpl },
        }),
      );
      await flush(12);
    });
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    assert.equal(runtime?.authPhase, 'unauthenticated');
    assert.deepEqual(calls, ['GET /api/auth/session', 'GET /api/auth/providers']);
    assert.equal(runtime?.providers?.activeProvider, 'mock');
  });
});
