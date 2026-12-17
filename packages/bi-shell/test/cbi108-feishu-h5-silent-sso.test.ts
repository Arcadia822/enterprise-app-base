import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AuthFeishuH5LoginResponse,
  AuthProvidersResponse,
  AuthSessionResponse,
  AuthUserIdentity,
  BiDomainPlugin,
  BiShellRuntimeContext,
} from '@local-bi/contracts';
import { BiShellApp } from '../src/BiShellApp.tsx';
import { clearClientAuthHooks } from '../src/auth/client-auth-hooks.ts';
import {
  DEFAULT_FEISHU_H5_SDK_URL,
  FEISHU_H5_EXPLICIT_LOGOUT_STORAGE_KEY,
  isFeishuClient,
  registerFeishuH5ClientAuthHook,
  type FeishuH5Sdk,
  type FeishuTtApi,
} from '../src/auth/feishu-h5-sso.ts';

const FEISHU_USER: AuthUserIdentity = {
  userId: 'feishu:on_h5_alice',
  displayName: 'Alice Chen',
  email: 'alice@example.com',
  departmentId: 'feishu_dept:od_eng',
  ancestorDeptIds: ['dept_root', 'feishu_dept:od_eng'],
  roles: ['platform_user'],
  activeSecurityEpoch: 1,
  permVersion: 1,
  isSynthetic: false,
  externalProvider: 'feishu',
  externalSubjectId: 'on_h5_alice',
};

const FEISHU_PROVIDERS_RESP: AuthProvidersResponse = {
  ok: true,
  activeProvider: 'feishu',
  supportsMockLogin: false,
  guestEnabled: false,
  feishuAppId: 'cli_cbi108_feishu_app',
};

interface FakeScriptNode {
  tagName: string;
  src: string;
  async: boolean;
  attributes: Map<string, string>;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  listeners: Map<string, Set<() => void>>;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  fireLoad(): void;
  fireError(): void;
}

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

function installTestDom(options: {
  readonly href: string;
  readonly userAgent: string;
  readonly sessionStorage?: MemoryStorage;
  readonly h5sdk?: FeishuH5Sdk;
  readonly tt?: FeishuTtApi;
  readonly onScriptInjected?: (script: FakeScriptNode, win: Record<string, unknown>) => void;
}) {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  const setGlobal = (k: string, v: unknown) => {
    if (!saved.has(k)) saved.set(k, k in g ? g[k] : undefined);
    g[k] = v;
  };

  class FakeIFrame {}
  const injectedScripts: FakeScriptNode[] = [];
  let docObjRef: Record<string, unknown> | null = null;
  let winObjRef: Record<string, unknown> | null = null;

  const makeNode = (tag: string): Record<string, unknown> => {
    const children: Record<string, unknown>[] = [];
    const listeners = new Map<string, Set<() => void>>();
    const attributes = new Map<string, string>();
    const node: Record<string, unknown> = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      children,
      parentNode: null,
      ownerDocument: docObjRef,
      textContent: '',
      style: {},
      src: '',
      async: false,
      onload: null as (() => void) | null,
      onerror: null as (() => void) | null,
      attributes,
      listeners,
      appendChild(c: Record<string, unknown>) {
        c.parentNode = node;
        children.push(c);
        if (String(c.tagName) === 'SCRIPT') {
          const fakeScript = c as unknown as FakeScriptNode;
          injectedScripts.push(fakeScript);
          options.onScriptInjected?.(fakeScript, winObjRef!);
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
      addEventListener(type: string, fn: () => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        listeners.get(type)?.delete(fn);
      },
      fireLoad() {
        const onload = node.onload as (() => void) | null;
        onload?.();
        for (const fn of Array.from(listeners.get('load') ?? [])) {
          fn();
        }
      },
      fireError() {
        const onerror = node.onerror as (() => void) | null;
        onerror?.();
        for (const fn of Array.from(listeners.get('error') ?? [])) {
          fn();
        }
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
    querySelector: (selector: string) => {
      if (selector === 'script[data-feishu-h5-sdk="true"]') {
        return (
          injectedScripts.find((s) => s.getAttribute('data-feishu-h5-sdk') === 'true') ?? null
        );
      }
      return null;
    },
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
      locationObj.origin = resolved.origin;
      locationObj.pathname = resolved.pathname;
      locationObj.search = resolved.search;
      locationObj.hash = resolved.hash;
    },
  };

  const historyCalls: string[] = [];
  const localStorage = new MemoryStorage();
  const sessionStorage = options.sessionStorage ?? new MemoryStorage();
  const navigatorObj = { userAgent: options.userAgent };

  const winObj: Record<string, unknown> = {
    document: docObj,
    navigator: navigatorObj,
    HTMLIFrameElement: FakeIFrame,
    location: locationObj,
    localStorage,
    sessionStorage,
    history: {
      replaceState(_state: unknown, _title: string, url?: string | URL | null) {
        if (url != null) {
          const next = new URL(String(url), locationObj.origin);
          locationObj.href = next.href;
          locationObj.pathname = next.pathname;
          locationObj.search = next.search;
          locationObj.hash = next.hash;
          historyCalls.push(`${next.pathname}${next.search}`);
        }
      },
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    ...(options.h5sdk !== undefined ? { h5sdk: options.h5sdk } : {}),
    ...(options.tt !== undefined ? { tt: options.tt } : {}),
  };
  winObjRef = winObj;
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
    win: winObj,
    location: locationObj,
    sessionStorage,
    injectedScripts,
    historyCalls,
    restore() {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

function createTestPlugin(onRuntime: (rt: BiShellRuntimeContext) => void): BiDomainPlugin {
  return {
    domainId: 'acme',
    storagePrefix: 'acme_cbi108',
    brand: { name: 'Acme BI', shortName: 'AC', defaultLocale: 'zh' },
    navigation: {
      defaultRoute: 'overview',
      items: [{ id: 'overview', menuCode: 'overview', label: { zh: '总览', en: 'Overview' }, order: 1 }],
    },
    search: { fieldAliases: {} },
    i18n: { formatEnumLabel: (_g, c) => c },
    sampleSummary: [],
    getPageTitle: () => 'Acme BI',
    renderApp: (rt) => {
      onRuntime(rt);
      return React.createElement('div', { 'data-phase': rt.authPhase }, rt.authPhase);
    },
  };
}

async function flush(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('CBI-108 Frontend: Platform-Generic Feishu H5 Silent SSO', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    clearClientAuthHooks();
    const unregister = registerFeishuH5ClientAuthHook();
    cleanups.push(unregister);
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    clearClientAuthHooks();
  });

  test('isFeishuClient detects Feishu/Lark UA or window.h5sdk and returns false for normal browsers', () => {
    assert.equal(
      isFeishuClient({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Lark/7.12.0',
        win: {},
      }),
      true,
    );
    assert.equal(
      isFeishuClient({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Feishu/7.10.2',
        win: {},
      }),
      true,
    );
    assert.equal(
      isFeishuClient({
        userAgent: 'Mozilla/5.0 Chrome/126.0.0.0 Safari/537.36',
        win: { h5sdk: { ready: () => {} } },
      }),
      true,
    );
    assert.equal(
      isFeishuClient({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
        win: {},
      }),
      false,
    );
  });

  test('normal non-Feishu browser NEVER injects Feishu JSSDK and never calls /api/auth/feishu/h5-login', async () => {
    const dom = installTestDom({
      href: 'http://127.0.0.1:3000/projects?stage=delivery',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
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
        return new Response(JSON.stringify(FEISHU_PROVIDERS_RESP), { status: 200 });
      }
      throw new Error(`Unexpected fetch in normal browser: ${pathname}`);
    };

    let latestRuntime: BiShellRuntimeContext | null = null;
    const root: Root = createRoot(dom.container as unknown as Element);
    cleanups.push(() => {
      act(() => root.unmount());
    });

    await act(async () => {
      root.render(
        React.createElement(BiShellApp, {
          plugin: createTestPlugin((rt) => {
            latestRuntime = rt;
          }),
          auth: { fetchImpl },
        }),
      );
      await flush();
    });

    assert.equal(dom.injectedScripts.length, 0, 'External browser must never inject JSSDK');
    assert.equal(calls.includes('POST /api/auth/feishu/h5-login'), false);
    assert.equal(latestRuntime!.authPhase, 'unauthenticated');
  });

  test('Feishu WebView dynamically injects JSSDK, uses tt.requestAccess, authenticates silently, and preserves target route + query string', async () => {
    let capturedRequestAccessAppId = '';
    let capturedRequestAccessScopes: readonly string[] | undefined;
    let h5LoginHeaders: Record<string, string> = {};
    let h5LoginBody: Record<string, unknown> = {};
    let authenticated = false;

    const dom = installTestDom({
      href: 'http://127.0.0.1:3000/projects?stage=delivery&owner=alice',
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Feishu/7.18.0',
      onScriptInjected: (script, win) => {
        win.h5sdk = {
          ready(cb: () => void) {
            cb();
          },
        };
        win.tt = {
          requestAccess(params: {
            appID: string;
            scopeList: readonly string[];
            success?: (r: { code: string }) => void;
          }) {
            capturedRequestAccessAppId = params.appID;
            capturedRequestAccessScopes = params.scopeList;
            params.success?.({ code: 'feishu_h5_access_code_1' });
          },
        };
        queueMicrotask(() => script.fireLoad());
      },
    });
    cleanups.push(dom.restore);

    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'http://127.0.0.1:3000').pathname;
      calls.push(`${init?.method ?? 'GET'} ${pathname}`);

      if (pathname === '/api/auth/session') {
        if (!authenticated) {
          return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', message: 'unauth' }), {
            status: 401,
          });
        }
        const sessionPayload: AuthSessionResponse & {
          accessToken: string;
          tokenType: 'Bearer';
          expiresIn: number;
        } = {
          ok: true,
          user: FEISHU_USER,
          session: {
            sessionId: 'sess_h5_1',
            providerId: 'feishu',
            clientType: 'WEB',
            isSynthetic: false,
            securityEpoch: 1,
            permHash: 'ph_h5_1',
            expiresAt: '2026-12-20T00:00:00.000Z',
          },
          policyRevision: 1,
          accessToken: 'jwt_h5_1',
          tokenType: 'Bearer',
          expiresIn: 300,
        };
        return new Response(JSON.stringify(sessionPayload), { status: 200 });
      }
      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(FEISHU_PROVIDERS_RESP), { status: 200 });
      }
      if (pathname === '/api/auth/feishu/h5-login') {
        const headers = new Headers(init?.headers);
        h5LoginHeaders = Object.fromEntries(headers.entries());
        h5LoginBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        authenticated = true;
        const resp: AuthFeishuH5LoginResponse = {
          ok: true,
          user: FEISHU_USER,
        };
        return new Response(JSON.stringify(resp), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    };

    let latestRuntime: BiShellRuntimeContext | null = null;
    const root: Root = createRoot(dom.container as unknown as Element);
    cleanups.push(() => {
      act(() => root.unmount());
    });

    await act(async () => {
      root.render(
        React.createElement(BiShellApp, {
          plugin: createTestPlugin((rt) => {
            latestRuntime = rt;
          }),
          auth: { fetchImpl },
        }),
      );
      await flush(20);
    });

    assert.equal(dom.injectedScripts.length, 1);
    assert.equal(dom.injectedScripts[0]?.src, DEFAULT_FEISHU_H5_SDK_URL);
    assert.equal(capturedRequestAccessAppId, 'cli_cbi108_feishu_app');
    assert.deepEqual(capturedRequestAccessScopes, []);
    assert.equal(h5LoginHeaders['x-requested-with'], 'XMLHttpRequest');
    assert.equal(h5LoginBody.code, 'feishu_h5_access_code_1');
    assert.equal(h5LoginBody.flow, 'requestAccess');

    assert.equal(latestRuntime!.authPhase, 'authenticated');
    assert.equal(latestRuntime!.user?.userId, 'feishu:on_h5_alice');
    assert.equal(dom.location.pathname, '/projects');
    assert.equal(dom.location.search, '?stage=delivery&owner=alice');
    assert.deepEqual(calls, [
      'GET /api/auth/session',
      'GET /api/auth/providers',
      'POST /api/auth/feishu/h5-login',
      'GET /api/auth/session',
    ]);
  });

  test('Feishu WebView falls back to tt.requestAuthCode on errno=103 and when tt.requestAccess is absent', async () => {
    for (const mode of ['errno_103', 'absent'] as const) {
      let capturedAuthCodeAppId = '';
      let capturedFlow = '';
      let authenticated = false;

      const dom = installTestDom({
        href: 'http://127.0.0.1:3000/overview-today?range=7d',
        userAgent: 'Mozilla/5.0 Lark/6.9.0',
        h5sdk: {
          ready(cb) {
            cb();
          },
        },
        tt:
          mode === 'errno_103'
            ? {
                requestAccess(params) {
                  params.fail?.({ errno: 103, errString: 'API not supported' });
                },
                requestAuthCode(params) {
                  capturedAuthCodeAppId = params.appId;
                  params.success?.({ code: 'legacy_code_103' });
                },
              }
            : {
                requestAuthCode(params) {
                  capturedAuthCodeAppId = params.appId;
                  params.success?.({ code: 'legacy_code_absent' });
                },
              },
      });
      cleanups.push(dom.restore);

      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const pathname = new URL(url, 'http://127.0.0.1:3000').pathname;
        if (pathname === '/api/auth/session') {
          if (!authenticated) {
            return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', message: 'unauth' }), {
              status: 401,
            });
          }
          return new Response(
            JSON.stringify({
              ok: true,
              user: FEISHU_USER,
              session: {
                sessionId: `sess_${mode}`,
                providerId: 'feishu',
                clientType: 'WEB',
                isSynthetic: false,
                securityEpoch: 1,
                permHash: 'ph_1',
                expiresAt: '2026-12-20T00:00:00.000Z',
              },
              accessToken: 'jwt_legacy',
              tokenType: 'Bearer',
              expiresIn: 300,
            }),
            { status: 200 },
          );
        }
        if (pathname === '/api/auth/providers') {
          return new Response(JSON.stringify(FEISHU_PROVIDERS_RESP), { status: 200 });
        }
        if (pathname === '/api/auth/feishu/h5-login') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { flow?: string };
          capturedFlow = body.flow ?? '';
          authenticated = true;
          return new Response(JSON.stringify({ ok: true, user: FEISHU_USER }), { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${pathname}`);
      };

      let latestRuntime: BiShellRuntimeContext | null = null;
      const root: Root = createRoot(dom.container as unknown as Element);
      cleanups.push(() => {
        act(() => root.unmount());
      });

      await act(async () => {
        root.render(
          React.createElement(BiShellApp, {
            plugin: createTestPlugin((rt) => {
              latestRuntime = rt;
            }),
            auth: { fetchImpl },
          }),
        );
        await flush(20);
      });

      assert.equal(dom.injectedScripts.length, 0, 'Pre-existing window.h5sdk skips script injection');
      assert.equal(capturedAuthCodeAppId, 'cli_cbi108_feishu_app');
      assert.equal(capturedFlow, 'requestAuthCode');
      assert.equal(latestRuntime!.authPhase, 'authenticated');
      assert.equal(dom.location.pathname, '/overview-today');
      assert.equal(dom.location.search, '?range=7d');
    }
  });

  test('403 LOGIN_NOT_ALLOWED stops cleanly after 1 attempt with zero infinite loop', async () => {
    let requestAccessCalls = 0;
    let h5LoginCalls = 0;

    const dom = installTestDom({
      href: 'http://127.0.0.1:3000/projects?owner=bob',
      userAgent: 'Mozilla/5.0 Feishu/7.18.0',
      h5sdk: {
        ready(cb) {
          cb();
        },
      },
      tt: {
        requestAccess(params) {
          requestAccessCalls += 1;
          params.success?.({ code: 'blocked_code' });
        },
      },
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
        return new Response(JSON.stringify(FEISHU_PROVIDERS_RESP), { status: 200 });
      }
      if (pathname === '/api/auth/feishu/h5-login') {
        h5LoginCalls += 1;
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'LOGIN_NOT_ALLOWED',
            message: 'Not in allowlist',
            action: 'PURGE_LOCAL_CACHE',
          }),
          { status: 403 },
        );
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    };

    let latestRuntime: BiShellRuntimeContext | null = null;
    const root: Root = createRoot(dom.container as unknown as Element);
    cleanups.push(() => {
      act(() => root.unmount());
    });

    await act(async () => {
      root.render(
        React.createElement(BiShellApp, {
          plugin: createTestPlugin((rt) => {
            latestRuntime = rt;
          }),
          auth: { fetchImpl },
        }),
      );
      await flush(20);
    });

    assert.equal(requestAccessCalls, 1);
    assert.equal(h5LoginCalls, 1);
    assert.equal(latestRuntime!.authPhase, 'unauthenticated');
    assert.equal(latestRuntime!.notice?.code, 'login_not_allowed');
    assert.equal(dom.location.pathname, '/login');
    assert.equal(dom.location.search, '?auth_error=login_not_allowed');

    // Trigger retryProviders() -> MUST NOT retry silent SSO!
    await act(async () => {
      latestRuntime!.retryProviders();
      await flush(20);
    });
    assert.equal(requestAccessCalls, 1, 'Must never retry silent SSO after LOGIN_NOT_ALLOWED');
    assert.equal(h5LoginCalls, 1);
  });

  test('explicit logout sets sessionStorage flag preventing silent SSO on reload until manual login clears it', async () => {
    const sharedSessionStorage = new MemoryStorage();
    let requestAccessCalls = 0;
    let navigatedUrl = '';

    // 1) Authenticated user explicitly logs out
    const dom1 = installTestDom({
      href: 'http://127.0.0.1:3000/overview-today',
      userAgent: 'Mozilla/5.0 Feishu/7.18.0',
      sessionStorage: sharedSessionStorage,
      h5sdk: { ready: (cb) => cb() },
      tt: {
        requestAccess(params) {
          requestAccessCalls += 1;
          params.success?.({ code: 'should_not_run' });
        },
      },
    });
    cleanups.push(dom1.restore);

    const fetchAuthed: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'http://127.0.0.1:3000').pathname;
      if (pathname === '/api/auth/session') {
        return new Response(
          JSON.stringify({
            ok: true,
            user: FEISHU_USER,
            session: {
              sessionId: 'sess_logout_1',
              providerId: 'feishu',
              clientType: 'WEB',
              isSynthetic: false,
              securityEpoch: 1,
              permHash: 'ph_1',
              expiresAt: '2026-12-20T00:00:00.000Z',
            },
            accessToken: 'jwt_1',
            tokenType: 'Bearer',
            expiresIn: 300,
          }),
          { status: 200 },
        );
      }
      if (pathname === '/api/auth/logout') {
        return new Response(JSON.stringify({ ok: true, action: 'PURGE_LOCAL_CACHE' }), { status: 200 });
      }
      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(FEISHU_PROVIDERS_RESP), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    };

    let rt1: BiShellRuntimeContext | null = null;
    const root1: Root = createRoot(dom1.container as unknown as Element);
    await act(async () => {
      root1.render(
        React.createElement(BiShellApp, {
          plugin: createTestPlugin((rt) => {
            rt1 = rt;
          }),
          auth: { fetchImpl: fetchAuthed },
        }),
      );
      await flush(16);
    });
    assert.equal(rt1!.authPhase, 'authenticated');

    await act(async () => {
      await rt1!.logout();
      await flush(16);
    });
    assert.equal(sharedSessionStorage.getItem(FEISHU_H5_EXPLICIT_LOGOUT_STORAGE_KEY), '1');
    act(() => root1.unmount());
    dom1.restore();

    // 2) Simulated page reload (fresh window, same sessionStorage): silent SSO must be skipped
    const dom2 = installTestDom({
      href: 'http://127.0.0.1:3000/overview-today',
      userAgent: 'Mozilla/5.0 Feishu/7.18.0',
      sessionStorage: sharedSessionStorage,
      h5sdk: { ready: (cb) => cb() },
      tt: {
        requestAccess(params) {
          requestAccessCalls += 1;
          params.success?.({ code: 'should_not_run' });
        },
      },
    });
    cleanups.push(dom2.restore);

    const fetchUnauthed: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'http://127.0.0.1:3000').pathname;
      if (pathname === '/api/auth/session') {
        return new Response(JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', message: 'unauth' }), {
          status: 401,
        });
      }
      if (pathname === '/api/auth/providers') {
        return new Response(JSON.stringify(FEISHU_PROVIDERS_RESP), { status: 200 });
      }
      throw new Error(`Unexpected fetch after explicit logout: ${pathname}`);
    };

    let rt2: BiShellRuntimeContext | null = null;
    const root2: Root = createRoot(dom2.container as unknown as Element);
    cleanups.push(() => {
      act(() => root2.unmount());
    });

    await act(async () => {
      root2.render(
        React.createElement(BiShellApp, {
          plugin: createTestPlugin((rt) => {
            rt2 = rt;
          }),
          auth: {
            fetchImpl: fetchUnauthed,
            onNavigate: (url) => {
              navigatedUrl = url;
            },
          },
        }),
      );
      await flush(20);
    });

    assert.equal(requestAccessCalls, 0, 'Silent SSO must NOT run after explicit logout');
    assert.equal(rt2!.authPhase, 'unauthenticated');

    // 3) Manual login clears the sessionStorage flag
    rt2!.loginWithProvider({ provider: 'feishu', returnTo: '/overview-today' });
    assert.equal(sharedSessionStorage.getItem(FEISHU_H5_EXPLICIT_LOGOUT_STORAGE_KEY), null);
    assert.equal(navigatedUrl, '/api/auth/feishu/login?returnTo=%2Foverview-today');
  });

  test('JSSDK timeout halts cleanly after 1 attempt with warning notice and zero retry loop', async () => {
    let sdkInjectedCount = 0;

    const dom = installTestDom({
      href: 'http://127.0.0.1:3000/projects?tab=active',
      userAgent: 'Mozilla/5.0 Feishu/7.18.0',
      onScriptInjected: () => {
        sdkInjectedCount += 1;
        // Deliberately never fires load -> triggers timeout
      },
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
        return new Response(JSON.stringify(FEISHU_PROVIDERS_RESP), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    };

    let latestRuntime: BiShellRuntimeContext | null = null;
    const root: Root = createRoot(dom.container as unknown as Element);
    cleanups.push(() => {
      act(() => root.unmount());
    });

    await act(async () => {
      root.render(
        React.createElement(BiShellApp, {
          plugin: createTestPlugin((rt) => {
            latestRuntime = rt;
          }),
          auth: {
            fetchImpl,
            feishuH5Sso: {
              sdkUrl: 'https://custom-cdn.example.com/feishu-h5-sdk.js',
              timeoutMs: 35,
            },
          },
        }),
      );
      await flush(16);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
      await flush(16);
    });

    assert.equal(sdkInjectedCount, 1);
    assert.equal(dom.injectedScripts[0]?.src, 'https://custom-cdn.example.com/feishu-h5-sdk.js');
    assert.equal(latestRuntime!.authPhase, 'unauthenticated');
    assert.equal(latestRuntime!.notice?.code, 'feishu_h5_sso_timeout');
    assert.equal(latestRuntime!.notice?.tone, 'warning');

    // Retry must NOT inject JSSDK a second time
    await act(async () => {
      latestRuntime!.retryProviders();
      await new Promise((r) => setTimeout(r, 60));
      await flush(16);
    });
    assert.equal(sdkInjectedCount, 1, 'Timeout must halt silent SSO after 1 attempt per page load');
  });
});
