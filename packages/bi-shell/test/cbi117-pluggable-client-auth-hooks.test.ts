import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AuthProvidersResponse,
  AuthUserIdentity,
  BiDomainPlugin,
  BiShellRuntimeContext,
} from '@local-bi/contracts';
import { BiShellApp } from '../src/BiShellApp.tsx';
import { LoginPage } from '../src/pages/LoginPage.tsx';
import {
  clearClientAuthHooks,
  getRegisteredClientAuthHooks,
  registerClientAuthHook,
  type ClientAuthProviderHook,
} from '../src/auth/client-auth-hooks.ts';
import {
  createFeishuH5ClientAuthHook,
  FEISHU_H5_CLIENT_AUTH_HOOK_ID,
} from '../src/auth/feishu-h5-sso.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  key(i: number) {
    return Array.from(this.map.keys())[i] ?? null;
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
}

function installMinimalDom(options: {
  readonly href: string;
  readonly userAgent: string;
}) {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  const setGlobal = (k: string, v: unknown) => {
    if (!saved.has(k)) saved.set(k, k in g ? g[k] : undefined);
    g[k] = v;
  };

  class FakeIFrame {}
  const injectedScripts: Record<string, unknown>[] = [];
  let docObjRef: Record<string, unknown> | null = null;

  const makeNode = (tag: string): Record<string, unknown> => {
    const children: Record<string, unknown>[] = [];
    const attributes = new Map<string, string>();
    const listeners = new Map<string, Set<(ev?: unknown) => void>>();
    const node: Record<string, unknown> = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      children,
      parentNode: null,
      ownerDocument: docObjRef,
      textContent: '',
      style: {},
      attributes,
      listeners,
      appendChild(c: Record<string, unknown>) {
        c.parentNode = node;
        children.push(c);
        if (String(c.tagName) === 'SCRIPT') {
          injectedScripts.push(c);
        }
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
        attributes.set(k, String(v));
      },
      removeAttribute(k: string) {
        attributes.delete(k);
      },
      getAttribute(k: string) {
        return attributes.get(k) ?? null;
      },
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: (ev?: unknown) => void) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev: { type?: string }) {
        for (const fn of Array.from(listeners.get(ev?.type ?? 'click') ?? [])) {
          fn(ev);
        }
        return true;
      },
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
    createElementNS: (_ns: string, tag: string) => {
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
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  docObjRef = docObj;
  docObj.head = makeNode('head');
  docObj.body = makeNode('body');
  docObj.documentElement = makeNode('html');

  const parsed = new URL(options.href);
  const locationObj = {
    href: parsed.href,
    origin: parsed.origin,
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
    assign(nextUrl: string) {
      const resolved = new URL(nextUrl, parsed.origin);
      locationObj.href = resolved.href;
      locationObj.pathname = resolved.pathname;
      locationObj.search = resolved.search;
    },
  };

  const localStorage = new MemoryStorage();
  const sessionStorage = new MemoryStorage();
  const navigatorObj = { userAgent: options.userAgent };

  const winObj: Record<string, unknown> = {
    document: docObj,
    navigator: navigatorObj,
    HTMLIFrameElement: FakeIFrame,
    location: locationObj,
    localStorage,
    sessionStorage,
    history: { replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  docObj.defaultView = winObj;

  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setGlobal('window', winObj);
  setGlobal('document', docObj);
  setGlobal('navigator', navigatorObj);
  setGlobal('localStorage', localStorage);
  setGlobal('sessionStorage', sessionStorage);
  setGlobal('HTMLIFrameElement', FakeIFrame);

  return {
    container: makeNode('div'),
    injectedScripts,
    restore() {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

function createPlugin(onRuntime?: (rt: BiShellRuntimeContext) => void): BiDomainPlugin {
  return {
    domainId: 'generic-oidc-app',
    storagePrefix: 'generic_oidc',
    brand: { name: 'Generic BI', shortName: 'GBI', defaultLocale: 'en' },
    navigation: {
      defaultRoute: 'overview',
      items: [{ id: 'overview', menuCode: 'overview', label: { zh: '总览', en: 'Overview' }, order: 1 }],
    },
    getPageTitle: () => 'Generic BI',
    ...(onRuntime
      ? {
          renderApp: (rt: BiShellRuntimeContext) => {
            onRuntime(rt);
            return React.createElement('div', null, rt.authPhase);
          },
        }
      : {}),
  };
}

function collectText(node: Record<string, unknown>): string {
  if (node.nodeType === 3) return String(node.data ?? node.textContent ?? '');
  const children = (node.children as Record<string, unknown>[] | undefined) ?? [];
  if (children.length === 0) return String(node.textContent ?? '');
  return children.map(collectText).join('');
}

async function flush(rounds = 16): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('CBI-117: Pluggable Client Auth Provider Hooks (Decoupled Feishu H5 JSSDK)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    clearClientAuthHooks();
  });

  test('BiShellApp.tsx and LoginPage.tsx carry ZERO direct imports of feishu-h5-sso', () => {
    const biShellSrc = readFileSync(join(__dirname, '../src/BiShellApp.tsx'), 'utf8');
    const loginPageSrc = readFileSync(join(__dirname, '../src/pages/LoginPage.tsx'), 'utf8');
    assert.equal(biShellSrc.includes('feishu-h5-sso'), false, 'BiShellApp must not import feishu-h5-sso');
    assert.equal(loginPageSrc.includes('feishu-h5-sso'), false, 'LoginPage must not import feishu-h5-sso');
  });

  test('Non-Feishu app without registered hooks NEVER injects Feishu H5 JSSDK even in a Feishu WebView UA', async () => {
    clearClientAuthHooks();
    const dom = installMinimalDom({
      href: 'http://127.0.0.1:3000/dashboard',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Feishu/7.18.0',
    });
    cleanups.push(dom.restore);

    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'http://127.0.0.1:3000').pathname;
      calls.push(`${init?.method ?? 'GET'} ${pathname}`);
      if (pathname === '/api/auth/session') {
        return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', message: 'unauth' }), {
          status: 401,
        });
      }
      if (pathname === '/api/auth/providers') {
        const resp: AuthProvidersResponse = {
          ok: true,
          activeProvider: 'feishu',
          supportsMockLogin: false,
          guestEnabled: false,
          feishuAppId: 'cli_should_not_trigger',
        };
        return new Response(JSON.stringify(resp), { status: 200 });
      }
      throw new Error(`Unexpected request in decoupled non-Feishu app: ${pathname}`);
    };

    let latestRuntime: BiShellRuntimeContext | null = null;
    const root: Root = createRoot(dom.container as unknown as Element);
    cleanups.push(() => act(() => root.unmount()));

    await act(async () => {
      root.render(
        React.createElement(BiShellApp, {
          plugin: createPlugin((rt) => {
            latestRuntime = rt;
          }),
          auth: { fetchImpl },
        }),
      );
      await flush();
    });

    assert.equal(dom.injectedScripts.length, 0, 'Must NOT inject Feishu JSSDK without hook registration');
    assert.deepEqual(calls, ['GET /api/auth/session', 'GET /api/auth/providers']);
    assert.equal(latestRuntime!.authPhase, 'unauthenticated');
  });

  test('Pluggable custom OIDC ClientAuthProviderHook drives silent auth, logout/manual-login lifecycle, and custom notices', async () => {
    clearClientAuthHooks();
    const dom = installMinimalDom({
      href: 'http://127.0.0.1:3000/reports',
      userAgent: 'Mozilla/5.0 Chrome/126.0.0.0',
    });
    cleanups.push(dom.restore);

    let silentAttempts = 0;
    let logoutCalled = 0;
    let beforeManualCalled = 0;

    const oidcUser: AuthUserIdentity = {
      userId: 'oidc:u_silent_1',
      displayName: 'OIDC Silent User',
      email: 'silent@oidc.example',
      departmentId: 'dept_root',
      ancestorDeptIds: ['dept_root'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      externalProvider: 'oidc',
      externalSubjectId: 'u_silent_1',
      externalIdentities: { oidc: 'u_silent_1' },
    };

    const customOidcHook: ClientAuthProviderHook = {
      id: 'custom-oidc-silent',
      providerId: 'oidc',
      canAttemptSilentAuth: (ctx) => ctx.providers.activeProvider === 'oidc',
      async attemptSilentAuth() {
        silentAttempts += 1;
        return {
          status: 'authenticated',
          user: oidcUser,
          session: {
            sessionId: 'sess_oidc_silent_1',
            providerId: 'oidc',
            isSynthetic: false,
            securityEpoch: 1,
            permHash: 'ph_oidc_1',
            expiresAt: '2026-12-30T00:00:00.000Z',
          },
          accessToken: 'jwt_oidc_silent_1',
          tokenType: 'Bearer',
          expiresIn: 300,
        };
      },
      onExplicitLogout() {
        logoutCalled += 1;
      },
      onBeforeManualLogin() {
        beforeManualCalled += 1;
      },
      formatNotice(code, locale) {
        if (code === 'oidc_silent_timeout') {
          return {
            kind: 'auth_error',
            tone: 'warning',
            code,
            text: locale === 'zh' ? 'OIDC 静默登录超时' : 'OIDC silent auth timed out',
          };
        }
        return null;
      },
    };

    const unregister = registerClientAuthHook(customOidcHook);
    cleanups.push(unregister);

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'http://127.0.0.1:3000').pathname;
      if (pathname === '/api/auth/session') {
        return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', message: 'unauth' }), {
          status: 401,
        });
      }
      if (pathname === '/api/auth/providers') {
        return new Response(
          JSON.stringify({
            ok: true,
            activeProvider: 'oidc',
            providerDisplayName: 'Okta OIDC',
            supportsMockLogin: false,
            guestEnabled: false,
          } satisfies AuthProvidersResponse),
          { status: 200 },
        );
      }
      if (pathname === '/api/auth/logout') {
        return new Response(JSON.stringify({ ok: true, action: 'PURGE_LOCAL_CACHE' }), { status: 200 });
      }
      if (pathname === '/api/auth/heartbeat') {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 'active',
            dataVersion: 'v1',
            permHash: 'ph_oidc_1',
            securityEpoch: 1,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    };

    let latestRuntime: BiShellRuntimeContext | null = null;
    let navigatedUrl = '';
    const root: Root = createRoot(dom.container as unknown as Element);
    cleanups.push(() => act(() => root.unmount()));

    await act(async () => {
      root.render(
        React.createElement(BiShellApp, {
          plugin: createPlugin((rt) => {
            latestRuntime = rt;
          }),
          auth: {
            fetchImpl,
            onNavigate: (url) => {
              navigatedUrl = url;
            },
          },
        }),
      );
      await flush(24);
    });

    assert.equal(silentAttempts, 1);
    assert.equal(latestRuntime!.authPhase, 'authenticated');
    assert.equal(latestRuntime!.user?.userId, 'oidc:u_silent_1');
    assert.equal(latestRuntime!.session?.providerId, 'oidc');

    await act(async () => {
      await latestRuntime!.logout();
      await flush();
    });
    assert.ok(logoutCalled >= 1, 'onExplicitLogout hook should fire on logout');

    latestRuntime!.loginWithProvider({ provider: 'oidc', returnTo: '/reports' });
    assert.equal(beforeManualCalled, 1, 'onBeforeManualLogin hook should fire before manual SSO');
    assert.equal(navigatedUrl, '/api/auth/oidc/login?returnTo=%2Freports');
  });

  test('Explicit clientAuthHooks: [] isolates an app from globally registered Feishu hook, while LoginPage renders OIDC CTA', async () => {
    const unregisterFeishu = registerClientAuthHook(createFeishuH5ClientAuthHook());
    cleanups.push(unregisterFeishu);
    assert.ok(
      getRegisteredClientAuthHooks('feishu').some((h) => h.id === FEISHU_H5_CLIENT_AUTH_HOOK_ID),
    );

    const dom = installMinimalDom({
      href: 'http://127.0.0.1:3000/home',
      userAgent: 'Mozilla/5.0 Feishu/7.18.0',
    });
    cleanups.push(dom.restore);

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'http://127.0.0.1:3000').pathname;
      if (pathname === '/api/auth/session') {
        return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', message: 'unauth' }), {
          status: 401,
        });
      }
      if (pathname === '/api/auth/providers') {
        return new Response(
          JSON.stringify({
            ok: true,
            activeProvider: 'feishu',
            supportsMockLogin: false,
            feishuAppId: 'cli_isolated',
          } satisfies AuthProvidersResponse),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    };

    const root: Root = createRoot(dom.container as unknown as Element);
    cleanups.push(() => act(() => root.unmount()));

    await act(async () => {
      root.render(
        React.createElement(BiShellApp, {
          plugin: createPlugin(),
          auth: { fetchImpl, clientAuthHooks: [] },
        }),
      );
      await flush();
    });
    assert.equal(dom.injectedScripts.length, 0, 'clientAuthHooks: [] must prevent Feishu JSSDK injection');

    // Verify LoginPage renders OIDC providerDisplayName button cleanly
    let oidcLoginCalled = false;
    await act(async () => {
      root.render(
        React.createElement(LoginPage, {
          plugin: createPlugin(),
          locale: 'en',
          onToggleLocale: () => {},
          providers: {
            ok: true,
            activeProvider: 'oidc',
            providerDisplayName: 'Okta OIDC',
            supportsMockLogin: false,
          },
          postLoginPath: '/analytics',
          onLoginWithProvider: () => {
            oidcLoginCalled = true;
          },
          clientAuthHooks: [],
        }),
      );
      await flush();
    });
    const gateText = collectText(dom.container);
    assert.ok(gateText.includes('Okta OIDC'), `Unexpected LoginPage text: ${gateText}`);
    assert.equal(oidcLoginCalled, false);
  });
});
