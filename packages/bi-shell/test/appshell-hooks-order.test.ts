import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AuthUserIdentity,
  BiDomainPlugin,
  BiShellRuntimeContext,
  DomainNavItem,
  DomainShellConfig,
  DomainShellMobileBottomNavContext,
  EffectivePermissionsResponse,
} from '@local-bi/contracts';
import { createDomainStorage } from '../src/storage.ts';
import { navigateShellHistory } from '../src/routing/route-state.ts';

async function loadAppShellHost() {
  const mod = await import('../src/AppShell.tsx');
  return mod.AppShellHost;
}

interface MinimalDomNode {
  nodeType: number;
  tagName?: string;
  nodeName?: string;
  data?: string;
  children: MinimalDomNode[];
  parentNode: MinimalDomNode | null;
  style: Record<string, unknown> & {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
  };
  className: string;
  textContent: string;
  ownerDocument: Record<string, unknown> | null;
  attrs: Map<string, string>;
  firstChild: MinimalDomNode | null;
  appendChild(c: MinimalDomNode): MinimalDomNode;
  insertBefore(c: MinimalDomNode, ref: MinimalDomNode | null): MinimalDomNode;
  removeChild(c: MinimalDomNode): MinimalDomNode;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  removeAttribute(k: string): void;
  hasAttribute(k: string): boolean;
  addEventListener(): void;
  removeEventListener(): void;
  dispatchEvent(): boolean;
  contains(other: MinimalDomNode | null): boolean;
  closest(): null;
  focus(): void;
  blur(): void;
  getBoundingClientRect(): {
    top: number;
    left: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    x: number;
    y: number;
  };
}

function findByTestId(node: MinimalDomNode, testId: string): MinimalDomNode | null {
  if (node.attrs?.get('data-testid') === testId) {
    return node;
  }
  for (const child of node.children ?? []) {
    const found = findByTestId(child, testId);
    if (found) return found;
  }
  return null;
}

function installMinimalDom(initialUrl = '/login') {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  const setG = (k: string, v: unknown) => {
    if (!saved.has(k)) saved.set(k, k in g ? g[k] : undefined);
    g[k] = v;
  };

  const winListeners = new Map<string, Set<(ev: unknown) => void>>();
  const docListeners = new Map<string, Set<(ev: unknown) => void>>();

  const makeEl = (tag: string): MinimalDomNode => {
    const children: MinimalDomNode[] = [];
    const attrs = new Map<string, string>();
    const styleObj: MinimalDomNode['style'] = {
      setProperty(name: string, value: string) {
        styleObj[name] = value;
      },
      removeProperty(name: string) {
        delete styleObj[name];
      },
    };
    const el: MinimalDomNode = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      nodeName: tag.toUpperCase(),
      children,
      parentNode: null,
      style: styleObj,
      className: '',
      textContent: '',
      ownerDocument: null,
      attrs,
      get firstChild() {
        return children[0] ?? null;
      },
      appendChild(c: MinimalDomNode) {
        c.parentNode = el;
        children.push(c);
        return c;
      },
      insertBefore(c: MinimalDomNode, ref: MinimalDomNode | null) {
        c.parentNode = el;
        const idx = ref ? children.indexOf(ref) : -1;
        if (idx >= 0) children.splice(idx, 0, c);
        else children.push(c);
        return c;
      },
      removeChild(c: MinimalDomNode) {
        const idx = children.indexOf(c);
        if (idx >= 0) children.splice(idx, 1);
        c.parentNode = null;
        return c;
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, String(v));
      },
      getAttribute(k: string) {
        return attrs.get(k) ?? null;
      },
      removeAttribute(k: string) {
        attrs.delete(k);
      },
      hasAttribute(k: string) {
        return attrs.has(k);
      },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true;
      },
      contains(other: MinimalDomNode | null) {
        let cur = other;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      closest() {
        return null;
      },
      focus() {},
      blur() {},
      getBoundingClientRect() {
        return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
      },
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
    createElement: (t: string) => {
      const e = makeEl(t);
      e.ownerDocument = doc;
      return e;
    },
    createElementNS: (_ns: string, t: string) => {
      const e = makeEl(t);
      e.ownerDocument = doc;
      return e;
    },
    createTextNode: (data: string) => ({
      nodeType: 3,
      data,
      textContent: data,
      children: [],
      parentNode: null,
      ownerDocument: doc,
      attrs: new Map<string, string>(),
    }),
    createComment: (data: string) => ({
      nodeType: 8,
      data,
      textContent: '',
      children: [],
      parentNode: null,
      ownerDocument: doc,
      attrs: new Map<string, string>(),
    }),
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let s = docListeners.get(type);
      if (!s) {
        s = new Set();
        docListeners.set(type, s);
      }
      s.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: { type?: string }) {
      for (const fn of [...(docListeners.get(ev.type ?? '') ?? [])]) fn(ev);
      return true;
    },
  };

  class MemoryStorage implements Storage {
    private m = new Map<string, string>();
    get length() {
      return this.m.size;
    }
    clear() {
      this.m.clear();
    }
    getItem(k: string) {
      return this.m.get(k) ?? null;
    }
    key(i: number) {
      return Array.from(this.m.keys())[i] ?? null;
    }
    removeItem(k: string) {
      this.m.delete(k);
    }
    setItem(k: string, v: string) {
      this.m.set(k, v);
    }
  }

  const parsedInit = new URL(initialUrl, 'http://127.0.0.1:3000');
  const locationObj = {
    href: parsedInit.href,
    pathname: parsedInit.pathname,
    search: parsedInit.search,
    hash: parsedInit.hash,
    origin: parsedInit.origin,
    assign() {},
    replace() {},
  };

  const updateUrl = (_state: unknown, _title: string, url?: string | URL | null) => {
    if (!url) return;
    const next = new URL(String(url), locationObj.origin);
    locationObj.href = next.href;
    locationObj.pathname = next.pathname;
    locationObj.search = next.search;
    locationObj.hash = next.hash;
  };

  const win: Record<string, unknown> = {
    document: doc,
    location: locationObj,
    localStorage: new MemoryStorage(),
    sessionStorage: new MemoryStorage(),
    history: {
      pushState: updateUrl,
      replaceState: updateUrl,
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let s = winListeners.get(type);
      if (!s) {
        s = new Set();
        winListeners.set(type, s);
      }
      s.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: { type?: string }) {
      for (const fn of [...(winListeners.get(ev.type ?? '') ?? [])]) fn(ev);
      return true;
    },
    HTMLIFrameElement: class {},
    HTMLElement: class {},
    Element: class {},
    Node: class {},
    SVGElement: class {},
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  };
  doc.defaultView = win;

  setG('window', win);
  setG('document', doc);
  setG('location', locationObj);
  setG('localStorage', win.localStorage);
  setG('sessionStorage', win.sessionStorage);
  setG('history', win.history);
  setG('HTMLElement', win.HTMLElement);
  setG('Element', win.Element);
  setG('Node', win.Node);
  setG('SVGElement', win.SVGElement);
  setG('ResizeObserver', win.ResizeObserver);
  setG('MutationObserver', win.MutationObserver);
  setG('IS_REACT_ACT_ENVIRONMENT', true);

  const container = makeEl('div');
  container.ownerDocument = doc;
  (doc.body as MinimalDomNode).appendChild(container);

  return {
    container,
    location: locationObj,
    restore() {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

const ADMIN_USER: AuthUserIdentity = {
  userId: 'usr_hooks_admin',
  displayName: 'Hook Tester',
  email: 'hooks@synth.local',
  departmentId: 'dept_eng',
  ancestorDeptIds: ['dept_root', 'dept_eng'],
  roles: ['platform_admin'],
  activeSecurityEpoch: 1,
  permVersion: 1,
  isSynthetic: true,
};

const MEMBER_USER: AuthUserIdentity = {
  ...ADMIN_USER,
  userId: 'usr_hooks_member',
  displayName: 'Hook Member',
  roles: ['platform_user'],
};

function makePlugin(shellOverrides?: Partial<DomainShellConfig>): BiDomainPlugin {
  return {
    domainId: 'hooks-order-test',
    storagePrefix: 'hooks_order_test',
    brand: {
      name: { zh: '测试工作台', en: 'Hooks Test Hub' },
      shortName: 'HTH',
      defaultLocale: 'en',
    },
    navigation: {
      defaultRoute: 'overview',
      items: [
        { id: 'reports', menuCode: 'reports', label: { zh: '报表', en: 'Reports' }, order: 3 },
        { id: 'overview', menuCode: 'overview', label: { zh: '概览', en: 'Overview' }, order: 1 },
        { id: 'tasks', menuCode: 'tasks', label: { zh: '任务', en: 'Tasks' }, order: 2 },
      ],
    },
    getPageTitle: ({ routeId }) => `Page ${routeId}`,
    shell: {
      renderLoginPage: () =>
        React.createElement('div', { 'data-testid': 'test-login-page' }, 'Login Page'),
      renderDeviceVerifyPage: () =>
        React.createElement('div', { 'data-testid': 'test-device-page' }, 'Device Verify Page'),
      renderStatusPage: () =>
        React.createElement('div', { 'data-testid': 'test-status-page' }, 'Status Page'),
      renderWorkspaceShell: ({ children }) =>
        React.createElement(
          'div',
          { 'data-testid': 'test-workspace-shell' },
          children as React.ReactNode,
        ),
      routes: [
        {
          id: 'overview',
          path: '/overview',
          render: () => React.createElement('div', { 'data-testid': 'route-overview' }, 'Overview'),
        },
        {
          id: 'tasks',
          path: '/tasks',
          render: () => React.createElement('div', { 'data-testid': 'route-tasks' }, 'Tasks'),
        },
        {
          id: 'reports',
          path: '/reports',
          render: () => React.createElement('div', { 'data-testid': 'route-reports' }, 'Reports'),
        },
      ],
      ...shellOverrides,
    },
  };
}

function makeRuntime(
  plugin: BiDomainPlugin,
  overrides?: Partial<BiShellRuntimeContext>,
): BiShellRuntimeContext {
  return {
    plugin,
    authEnabled: true,
    authPhase: 'unauthenticated',
    user: null,
    session: null,
    providers: null,
    loadingProviders: false,
    providersError: null,
    notice: null,
    signingOut: false,
    locale: 'en',
    setLocale: () => {},
    toggleLocale: () => {},
    privacyMask: false,
    setPrivacyMask: () => {},
    togglePrivacyMask: () => {},
    retryProviders: () => {},
    loginWithProvider: () => {},
    logout: async () => {},
    getAccessToken: () => null,
    storage: createDomainStorage(plugin.storagePrefix),
    ...overrides,
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitUntil timed out');
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

describe('AppShellRouterView React Rules-of-Hooks (#310) regression tests', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    let firstError: unknown;
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        fn();
      } catch (err) {
        if (firstError === undefined) {
          firstError = err;
        }
      }
    }
    if (firstError !== undefined) {
      throw firstError;
    }
  });

  test('transitions from /login (checking -> unauthenticated -> authenticated) to an authenticated business route without React #310 hook-order errors', async () => {
    const dom = installMinimalDom('/login');
    cleanups.push(dom.restore);
    const AppShellHost = await loadAppShellHost();

    const consoleErrors: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map((a) => String(a)).join(' '));
    };
    cleanups.push(() => {
      console.error = origConsoleError;
    });

    const plugin = makePlugin();
    let root: Root | null = null;
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    // 1. Initial checking state on /login (hits early return #2)
    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        React.createElement(AppShellHost, {
          plugin,
          runtime: makeRuntime(plugin, { authPhase: 'checking', user: null }),
        }),
      );
    });

    // 2. Unauthenticated login screen on /login (hits early return #3)
    await act(async () => {
      root!.render(
        React.createElement(AppShellHost, {
          plugin,
          runtime: makeRuntime(plugin, { authPhase: 'unauthenticated', user: null }),
        }),
      );
    });
    assert.ok(
      findByTestId(dom.container, 'test-login-page'),
      'Expected login page to render while unauthenticated on /login',
    );

    // 3. Authenticate on /login -> post-login effect redirects to /overview (exits early returns and renders workspace)
    await act(async () => {
      root!.render(
        React.createElement(AppShellHost, {
          plugin,
          runtime: makeRuntime(plugin, { authPhase: 'authenticated', user: ADMIN_USER }),
        }),
      );
    });

    await waitUntil(() => Boolean(findByTestId(dom.container, 'route-overview')));
    assert.equal(dom.location.pathname, '/overview');
    assert.ok(
      findByTestId(dom.container, 'route-overview'),
      'Expected authenticated business route to render after transitioning from /login',
    );
    assert.deepEqual(
      consoleErrors,
      [],
      `Unexpected console.error call(s): ${consoleErrors.join('\n')}`,
    );
  });

  test('transitions from /device and /status to an authenticated business route and back without React #310/#300 hook-order errors', async () => {
    const dom = installMinimalDom('/device?user_code=ABCD-1234');
    cleanups.push(dom.restore);
    const AppShellHost = await loadAppShellHost();

    const consoleErrors: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map((a) => String(a)).join(' '));
    };
    cleanups.push(() => {
      console.error = origConsoleError;
    });

    const plugin = makePlugin();
    const runtime = makeRuntime(plugin, { authPhase: 'authenticated', user: ADMIN_USER });
    let root: Root | null = null;
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    // 1. Mount directly on /device?user_code=ABCD-1234 (hits early return #4)
    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(React.createElement(AppShellHost, { plugin, runtime }));
    });
    assert.ok(
      findByTestId(dom.container, 'test-device-page'),
      'Expected device verify page to render on /device?user_code=...',
    );

    // 2. Navigate from /device -> /overview (authenticated business route)
    await act(async () => {
      navigateShellHistory('/overview');
    });
    await waitUntil(() => Boolean(findByTestId(dom.container, 'route-overview')));
    assert.ok(findByTestId(dom.container, 'route-overview'));

    // 3. Navigate from /overview -> /status (early return #1) -> /tasks (back to authenticated business route)
    await act(async () => {
      navigateShellHistory('/status');
    });
    await waitUntil(() => Boolean(findByTestId(dom.container, 'test-status-page')));

    await act(async () => {
      navigateShellHistory('/tasks');
    });
    await waitUntil(() => Boolean(findByTestId(dom.container, 'route-tasks')));

    assert.deepEqual(
      consoleErrors,
      [],
      `Unexpected console.error call(s): ${consoleErrors.join('\n')}`,
    );
  });

  test('preserves allowedMobileNavItems memoization stability and permission filtering when renderMobileBottomNav is provided', async () => {
    const dom = installMinimalDom('/login');
    cleanups.push(dom.restore);
    const AppShellHost = await loadAppShellHost();

    const consoleErrors: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map((a) => String(a)).join(' '));
    };
    cleanups.push(() => {
      console.error = origConsoleError;
    });

    const observedNavItems: Array<readonly DomainNavItem[]> = [];
    const observedContexts: DomainShellMobileBottomNavContext[] = [];

    const pluginWithMobileNav = makePlugin({
      renderWorkspaceShell: undefined,
      renderMobileBottomNav: (ctx) => {
        observedNavItems.push(ctx.navItems);
        observedContexts.push(ctx);
        return React.createElement(
          'nav',
          { 'data-testid': 'test-mobile-bottom-nav' },
          ctx.navItems.map((i) => i.id).join(','),
        );
      },
    });

    let allowedPagesResponse: readonly string[] = ['reports', 'overview'];
    const fetchProtected: typeof fetch = async (input) => {
      const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
      if (pathname === '/api/permissions/effective') {
        const body: EffectivePermissionsResponse = {
          ok: true,
          userId: MEMBER_USER.userId,
          isAdmin: false,
          isGuest: false,
          loginAllowed: true,
          permHash: 'ph-mobile-1',
          policyRevision: 1,
          allowedPages: [...allowedPagesResponse],
          variables: { mode: 'all', allowUnfilteredAll: true, allowedValues: [] },
          dataSources: {},
        };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    let root: Root | null = null;
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    // Start on /login unauthenticated
    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        React.createElement(AppShellHost, {
          plugin: pluginWithMobileNav,
          runtime: makeRuntime(pluginWithMobileNav, {
            authPhase: 'unauthenticated',
            user: null,
            fetchProtected,
          }),
        }),
      );
    });

    // Authenticate as restricted non-admin user -> redirects to /overview and fetches effective permissions
    await act(async () => {
      root!.render(
        React.createElement(AppShellHost, {
          plugin: pluginWithMobileNav,
          runtime: makeRuntime(pluginWithMobileNav, {
            authPhase: 'authenticated',
            user: MEMBER_USER,
            fetchProtected,
          }),
        }),
      );
    });

    await waitUntil(() => observedNavItems.length >= 1);
    assert.ok(
      findByTestId(dom.container, 'test-mobile-bottom-nav'),
      'Expected mobileBottomNav rendered by DefaultAppShellFrame',
    );
    const firstRenderNav = observedNavItems[observedNavItems.length - 1]!;
    assert.deepEqual(
      firstRenderNav.map((item) => item.id),
      ['overview', 'reports'],
      'Expected allowedMobileNavItems to be filtered by enforcedAllowedPages and sorted by order',
    );

    const countBeforeRouteChange = observedNavItems.length;
    // Trigger re-render via navigation to another allowed route (/reports) without changing permissions or plugin.navigation.items
    await act(async () => {
      navigateShellHistory('/reports');
    });
    await waitUntil(() => observedNavItems.length > countBeforeRouteChange);

    const secondRenderNav = observedNavItems[observedNavItems.length - 1]!;
    assert.equal(
      secondRenderNav,
      firstRenderNav,
      'Expected allowedMobileNavItems to preserve memoized array reference across unrelated re-renders',
    );
    assert.equal(observedContexts[observedContexts.length - 1]!.routeId, 'reports');

    // Trigger policy revision refresh that changes allowedPages -> memoized array must update
    const countBeforePolicyChange = observedNavItems.length;
    allowedPagesResponse = ['tasks', 'overview', 'reports'];
    await act(async () => {
      window.dispatchEvent(new Event('bi:policy-revision'));
    });
    await waitUntil(
      () =>
        observedNavItems.length > countBeforePolicyChange &&
        observedNavItems[observedNavItems.length - 1]!.length === 3,
    );
    const updatedNav = observedNavItems[observedNavItems.length - 1]!;
    assert.notEqual(updatedNav, firstRenderNav);
    assert.deepEqual(
      updatedNav.map((item) => item.id),
      ['overview', 'tasks', 'reports'],
    );
    assert.deepEqual(
      consoleErrors,
      [],
      `Unexpected console.error call(s): ${consoleErrors.join('\n')}`,
    );
  });
});
