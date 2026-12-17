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
  PlatformRole,
} from '@local-bi/contracts';
import { BiShellApp } from '../src/BiShellApp.tsx';

function installMinimalDom() {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  const setG = (k: string, v: unknown) => {
    if (!saved.has(k)) saved.set(k, k in g ? g[k] : undefined);
    g[k] = v;
  };
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();
  const docListeners = new Map<string, Set<(ev: unknown) => void>>();

  const makeEl = (tag: string): Record<string, unknown> => {
    const children: Array<Record<string, unknown>> = [];
    const attrs = new Map<string, string>();
    const el: Record<string, unknown> = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      nodeName: tag.toUpperCase(),
      children,
      parentNode: null,
      style: {},
      className: '',
      textContent: '',
      ownerDocument: null,
      get firstChild() { return children[0] ?? null; },
      appendChild(c: Record<string, unknown>) { c.parentNode = el; children.push(c); return c; },
      insertBefore(c: Record<string, unknown>, ref: Record<string, unknown> | null) {
        c.parentNode = el;
        const i = ref ? children.indexOf(ref) : -1;
        if (i >= 0) children.splice(i, 0, c);
        else children.push(c);
        return c;
      },
      removeChild(c: Record<string, unknown>) {
        const i = children.indexOf(c);
        if (i >= 0) children.splice(i, 1);
        c.parentNode = null;
        return c;
      },
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      removeAttribute(k: string) { attrs.delete(k); },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
    };
    return el;
  };

  const doc: Record<string, unknown> = {
    nodeType: 9,
    visibilityState: 'visible',
    title: '',
    documentElement: makeEl('html'),
    head: makeEl('head'),
    body: makeEl('body'),
    createElement: (t: string) => { const e = makeEl(t); e.ownerDocument = doc; return e; },
    createElementNS: (_ns: string, t: string) => { const e = makeEl(t); e.ownerDocument = doc; return e; },
    createTextNode: (data: string) => ({ nodeType: 3, data, textContent: data, parentNode: null, ownerDocument: doc }),
    createComment: (data: string) => ({ nodeType: 8, data, textContent: '', parentNode: null, ownerDocument: doc }),
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let s = docListeners.get(type);
      if (!s) { s = new Set(); docListeners.set(type, s); }
      s.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) { docListeners.get(type)?.delete(fn); },
    dispatchEvent(ev: { type?: string }) {
      for (const fn of [...(docListeners.get(ev.type ?? '') ?? [])]) fn(ev);
      return true;
    },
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

  const locationObj = {
    href: 'http://127.0.0.1:3000/',
    pathname: '/',
    search: '',
    hash: '',
    origin: 'http://127.0.0.1:3000',
    assign() {},
    replace() {},
  };

  const win: Record<string, unknown> = {
    document: doc,
    location: locationObj,
    localStorage: new MemoryStorage(),
    sessionStorage: new MemoryStorage(),
    history: { pushState() {}, replaceState() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let s = winListeners.get(type);
      if (!s) { s = new Set(); winListeners.set(type, s); }
      s.add(fn);
    },
    HTMLIFrameElement: class {},
    HTMLElement: class {},
    Element: class {},
    Node: class {},
    removeEventListener(type: string, fn: (ev: unknown) => void) { winListeners.get(type)?.delete(fn); },
    dispatchEvent(ev: { type?: string }) {
      for (const fn of [...(winListeners.get(ev.type ?? '') ?? [])]) fn(ev);
      return true;
    },
  };
  doc.defaultView = win;

  setG('window', win);
  setG('document', doc);
  setG('location', locationObj);
  setG('localStorage', win.localStorage);
  setG('sessionStorage', win.sessionStorage);
  setG('history', win.history);
  setG('CustomEvent', class { type: string; detail: unknown; constructor(t: string, init?: { detail?: unknown }) { this.type = t; this.detail = init?.detail; } });
  setG('IS_REACT_ACT_ENVIRONMENT', true);

  const container = makeEl('div');
  container.ownerDocument = doc;
  (doc.body as { appendChild: (c: unknown) => void }).appendChild(container);

  return {
    container,
    triggerVisibilityWakeup() {
      (doc.dispatchEvent as (ev: { type: string }) => void)({ type: 'visibilitychange' });
    },
    restore() {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitUntil timed out');
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
}

const PROVIDERS_RESP: AuthProvidersResponse = {
  ok: true,
  activeProvider: 'mock',
  supportsMockLogin: true,
  guestEnabled: false,
};

describe('CBI-91 BiShellApp policy hot-reload refreshes runtime.user.roles', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  test('Heartbeat policyRevision advance and 409 POLICY_REVISION_STALE refresh currentUser roles across live promotion and revocation', async () => {
    const harness = installMinimalDom();
    cleanups.push(harness.restore);

    let runtime = null as BiShellRuntimeContext | null;
    const plugin: BiDomainPlugin = {
      domainId: 'test-cbi91',
      storagePrefix: 'test_cbi91',
      brand: { name: 'Test BI', shortName: 'TBI', defaultLocale: 'en', disclaimer: { zh: '', en: '' } },
      navigation: { defaultRoute: 'home', items: [] },
      search: { fieldAliases: {} },
      i18n: { formatEnumLabel: (_g, c) => c },
      sampleSummary: [],
      getPageTitle: () => 'Test BI',
      renderApp: (rt) => {
        runtime = rt;
        return React.createElement('div', null, rt.user?.roles.join(',') ?? 'none');
      },
    };

    let currentPolicyRevision = 1;
    let currentPermHash = 'ph-user-r1';
    let currentRoles: readonly PlatformRole[] = ['platform_user'];
    const baseUser: AuthUserIdentity = {
      userId: 'usr_alice',
      displayName: 'Alice',
      email: 'alice@synth.local',
      departmentId: 'dept_alpha',
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: true,
    };

    const fetchImpl: typeof fetch = async (input) => {
      const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(PROVIDERS_RESP), { status: 200 });
      }
      if (pathname === '/api/auth/session') {
        return new Response(
          JSON.stringify({
            ok: true,
            user: { ...baseUser, roles: [...currentRoles] },
            session: {
              sessionId: 'sess-alice',
              providerId: 'mock',
              isSynthetic: true,
              securityEpoch: 1,
              permHash: currentPermHash,
              expiresAt: '2099-12-31T00:00:00.000Z',
            },
            policyRevision: currentPolicyRevision,
          } satisfies AuthSessionResponse),
          { status: 200 },
        );
      }
      if (pathname === '/api/auth/refresh') {
        return new Response(
          JSON.stringify({
            ok: true,
            accessToken: `jwt-r${currentPolicyRevision}`,
            tokenType: 'Bearer',
            expiresIn: 900,
            user: { ...baseUser, roles: [...currentRoles] },
            securityEpoch: 1,
            permHash: currentPermHash,
            policyRevision: currentPolicyRevision,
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
            permHash: currentPermHash,
            securityEpoch: 1,
            policyRevision: currentPolicyRevision,
          } satisfies HeartbeatResponse),
          { status: 200 },
        );
      }
      if (pathname === '/slices/orders.json') {
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'POLICY_REVISION_STALE',
            action: 'RELOAD_POLICY',
            message: 'stale',
            permHash: currentPermHash,
            policyRevision: currentPolicyRevision,
          }),
          { status: 409 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(harness.container as unknown as HTMLElement);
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
    assert.deepEqual(runtime!.user?.roles, ['platform_user']);

    currentPolicyRevision = 2;
    currentPermHash = 'ph-admin-r2';
    currentRoles = ['platform_admin'];
    await act(async () => {
      harness.triggerVisibilityWakeup();
    });
    await waitUntil(() => Boolean(runtime?.user?.roles.includes('platform_admin')));
    assert.deepEqual(runtime!.user?.roles, ['platform_admin']);

    currentPolicyRevision = 3;
    currentPermHash = 'ph-user-r3';
    currentRoles = ['platform_user'];
    await act(async () => {
      const res = await runtime!.fetchProtected!('/slices/orders.json');
      assert.equal(res.status, 409);
    });
    await waitUntil(() => !runtime?.user?.roles.includes('platform_admin'));
    assert.deepEqual(runtime!.user?.roles, ['platform_user']);
  });
});
