import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  QueryCoordinator,
  computeSha256Hex,
  createTieredSliceCache,
  type SliceCacheKey,
} from '@local-bi/analytics-core';
import {
  DEFAULT_FALLBACK_ROLE_ID,
  PLATFORM_ADMIN_ROLE_ID,
  type AdminPermissionsConfigResponse,
  type AuthLogoutResponse,
  type AuthProvidersResponse,
  type AuthRefreshResponse,
  type AuthSessionResponse,
  type AuthUserIdentity,
  type BiDomainPlugin,
  type BiShellRuntimeContext,
  type EffectivePermissionsResponse,
  type HeartbeatResponse,
  type OrgDirectorySnapshot,
} from '@local-bi/contracts';
import { ToastStackProvider } from '@local-bi/ui-kit/arc/toast-stack/toast-stack.tsx';
import { AppShellHost } from '../src/AppShell.tsx';
import { AppShellProvider } from '../src/AppShellContext.tsx';
import { BiShellApp } from '../src/BiShellApp.tsx';
import {
  AppPermissionsPage,
  clearPermissionsSwrCache,
} from '../src/pages/PermissionsPage.tsx';
import {
  QueryClient,
  createShellQueryClient,
  fetchPlatformJson,
  platformQueryKeys,
  usePlatformMutation,
  usePlatformQuery,
  useQueryClient,
} from '../src/query/index.ts';
import { createDomainStorage } from '../src/storage.ts';
import { collectText, installMinimalDom } from './dom-harness.ts';

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

async function flushTicks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    }
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });
  }
}

interface DomWalkNode {
  nodeType: number;
  children?: DomWalkNode[];
  getAttribute?: (name: string) => string | null;
}

function patchElementForWiringDom(el: Record<string, unknown>): Record<string, unknown> {
  if (typeof el.closest !== 'function') {
    el.closest = () => null;
  }
  if (typeof el.getBoundingClientRect !== 'function') {
    el.getBoundingClientRect = () => ({
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      width: 1200,
      height: 800,
      x: 0,
      y: 0,
    });
  }
  if (el.clientWidth === undefined) {
    el.clientWidth = 1200;
    el.clientHeight = 800;
    el.scrollWidth = 1200;
    el.scrollHeight = 800;
    el.scrollTop = 0;
    el.scrollLeft = 0;
  }
  return el;
}

function StubSvgElement(): void {}

function installWiringDom(initialUrl = '/overview') {
  const dom = installMinimalDom();
  const winLoc = (dom.window as { location?: { pathname: string; href: string; origin: string } })
    .location;
  if (winLoc) {
    winLoc.pathname = initialUrl;
    winLoc.href = `${winLoc.origin}${initialUrl}`;
  }
  const g = globalThis as Record<string, unknown>;
  const origResizeObserver = g.ResizeObserver;
  const origMutationObserver = g.MutationObserver;
  const origSvgElement = g.SVGElement;
  const docMutable = dom.document as unknown as {
    createElement: (tag: string) => Record<string, unknown>;
    createElementNS: (ns: string, tag: string) => Record<string, unknown>;
  };
  const origCreateElement = docMutable.createElement;
  const origCreateElementNS = docMutable.createElementNS;

  docMutable.createElement = (tag: string) => patchElementForWiringDom(origCreateElement(tag));
  docMutable.createElementNS = (ns: string, tag: string) =>
    patchElementForWiringDom(origCreateElementNS(ns, tag));

  class StubObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  g.ResizeObserver = StubObserver;
  g.MutationObserver = StubObserver;
  if (g.SVGElement === undefined) {
    g.SVGElement = StubSvgElement;
  }

  return {
    ...dom,
    cleanup() {
      if (origResizeObserver === undefined) delete g.ResizeObserver;
      else g.ResizeObserver = origResizeObserver;
      if (origMutationObserver === undefined) delete g.MutationObserver;
      else g.MutationObserver = origMutationObserver;
      if (origSvgElement === undefined) delete g.SVGElement;
      else g.SVGElement = origSvgElement;
      dom.cleanup();
    },
  };
}

function findByAttr(root: DomWalkNode, attr: string, value: string): DomWalkNode | null {
  if (root.nodeType === 1 && root.getAttribute?.(attr) === value) {
    return root;
  }
  for (const child of root.children ?? []) {
    const hit = findByAttr(child, attr, value);
    if (hit) return hit;
  }
  return null;
}

function findReactProps(el: unknown): Record<string, unknown> | undefined {
  if (!el || typeof el !== 'object') return undefined;
  const key = Object.keys(el as Record<string, unknown>).find((k) =>
    k.startsWith('__reactProps$'),
  );
  return key ? ((el as Record<string, unknown>)[key] as Record<string, unknown>) : undefined;
}

const PROVIDERS_RESP: AuthProvidersResponse = {
  ok: true,
  activeProvider: 'mock',
  supportsMockLogin: true,
  guestEnabled: false,
};

const MEMBER_USER: AuthUserIdentity = {
  userId: 'usr_wiring_member',
  displayName: 'Alex Member',
  email: 'alex@acme.test',
  departmentId: 'dept_ops',
  ancestorDeptIds: ['dept_root', 'dept_ops'],
  roles: ['platform_user'],
  activeSecurityEpoch: 3,
  permVersion: 1,
  isSynthetic: true,
};

const ADMIN_USER: AuthUserIdentity = {
  ...MEMBER_USER,
  userId: 'usr_wiring_admin',
  displayName: 'Pat Admin',
  email: 'pat@acme.test',
  roles: ['platform_admin'],
};

function makeAdminConfig(
  policyRevision: number,
  ruleEnabled: boolean,
): AdminPermissionsConfigResponse {
  return {
    ok: true,
    policyRevision,
    currentAdminUserId: ADMIN_USER.userId,
    catalog: {
      pages: [
        {
          id: 'overview',
          group: 'overview',
          label: { zh: '概览', en: 'Overview' },
          alwaysIncluded: true,
        },
        {
          id: 'orders',
          group: 'analytics',
          label: { zh: '订单', en: 'Orders' },
        },
      ],
      dataSources: [
        {
          key: 'orders_ds',
          label: { zh: '订单数据源', en: 'Orders Dataset' },
        },
      ],
      variables: [],
      departmentOptions: [],
    },
    config: {
      schemaVersion: 3,
      revision: policyRevision,
      updatedAt: '2026-06-01T00:00:00.000Z',
      updatedBy: ADMIN_USER.userId,
      pagePolicies: {
        defaultPolicy: {
          allowedPages: ['overview'],
          variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
        },
      },
      dataSourcePolicies: { defaultRules: {} },
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: [ADMIN_USER.userId, MEMBER_USER.userId],
        allowedEmails: [],
        allowedDeptIds: [],
      },
      roles: [
        {
          id: PLATFORM_ADMIN_ROLE_ID,
          name: '管理员',
          description: '',
          isBuiltin: true,
          createdAt: '',
          updatedAt: '',
        },
        {
          id: DEFAULT_FALLBACK_ROLE_ID,
          name: '成员',
          description: '',
          isBuiltin: true,
          createdAt: '',
          updatedAt: '',
        },
      ],
      userRoleAssignments: {},
      rules: [
        {
          id: 'rule_ops_orders',
          name: '运营订单规则',
          enabled: ruleEnabled,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
          },
          pageConfigs: {
            overview: { variantMode: 'inherit', variables: {} },
            orders: { variantMode: 'inherit', variables: {} },
          },
          dataSourcePolicies: {
            orders_ds: { enabled: true, actions: ['read'], recordScope: { kind: 'all' } },
          },
          createdAt: '2026-06-01T00:00:00.000Z',
          updatedAt: `2026-06-01T00:00:0${policyRevision}.000Z`,
        },
      ],
    },
    protectedAdmins: [
      {
        userId: ADMIN_USER.userId,
        name: ADMIN_USER.displayName,
        email: ADMIN_USER.email ?? null,
        isEnvAdmin: true,
      },
    ],
  };
}

const ORG_SNAPSHOT: OrgDirectorySnapshot = {
  schemaVersion: 1,
  providerId: 'mock',
  generatedAt: '2026-06-01T00:00:00.000Z',
  cursor: {
    providerId: 'mock',
    cursor: 'cur_1',
    watermarkTs: 1,
    updatedAt: '2026-06-01T00:00:00.000Z',
  },
  departments: [
    {
      deptId: 'dept_ops',
      externalId: 'dept_ops',
      name: '运营部',
      parentDeptId: null,
      ancestorDeptIds: ['dept_ops'],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'ev_1',
      unresolvedParent: false,
    },
  ],
  users: [
    {
      userId: ADMIN_USER.userId,
      externalProvider: 'mock',
      externalSubjectId: ADMIN_USER.userId,
      displayName: ADMIN_USER.displayName,
      primaryDeptId: 'dept_ops',
      deptIds: ['dept_ops'],
      ancestorDeptIds: ['dept_ops'],
      status: 'active',
      roles: ['platform_admin'],
      permVersion: 1,
      isSynthetic: true,
      lastEventTs: 1,
      lastEventId: 'ev_1',
      attributes: { email: ADMIN_USER.email },
    },
  ],
  dedupEventIds: [],
};

describe('#13-W3-T5 AppQueryProvider wiring in BiShellApp, AppShellContext, AppShell & PermissionsPage', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearPermissionsSwrCache();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test('BiShellApp mounts AppQueryProvider automatically and logout/revocation purges BOTH DuckDB-WASM and TanStack Query caches', async () => {
    const dom = installWiringDom('/overview');
    cleanups.push(dom.cleanup);

    // Track IndexedDB / OPFS purge ordering alongside DuckDB & TanStack Query caches
    const g = globalThis as Record<string, unknown>;
    const origIndexedDb = g.indexedDB;
    const origCaches = g.caches;
    const idbDeleted: string[] = [];
    const purgeOrder: string[] = [];

    g.caches = { keys: async () => [], delete: async () => true };
    g.indexedDB = {
      databases: async () => [{ name: 'local_bi_slice_cache' }],
      deleteDatabase: (name: string) => {
        purgeOrder.push(`idb:${name}`);
        idbDeleted.push(name);
        const req = {
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onblocked: null as (() => void) | null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };
    cleanups.push(() => {
      if (origIndexedDb === undefined) delete g.indexedDB;
      else g.indexedDB = origIndexedDb;
      if (origCaches === undefined) delete g.caches;
      else g.caches = origCaches;
    });

    const queryClient = createShellQueryClient({ staleTime: 60_000, retryDelay: 0 });
    cleanups.push(() => queryClient.clear());

    let capturedRuntime: BiShellRuntimeContext | null = null;
    let latestAuthPhase: BiShellRuntimeContext['authPhase'] = 'checking';
    let capturedQueryClient: QueryClient | null = null;
    const realSliceCache = createTieredSliceCache({ preferredTier: 'memory' });
    const realCoordinator = new QueryCoordinator();
    const sliceKey: SliceCacheKey = {
      domainId: 'acme-wiring',
      dataVersion: 'v1',
      permHash: 'ph-admin-3',
      sliceName: 'ods_orders_2026',
      format: 'parquet',
    };
    const sliceBytes = new Uint8Array([80, 65, 82, 49]);
    const sliceSha = await computeSha256Hex(sliceBytes);
    await realSliceCache.put(sliceKey, sliceBytes, sliceSha);
    const initialGen = realCoordinator.currentGeneration();
    let mode: 'active' | 'revoked' = 'active';

    const fetchImpl: typeof fetch = async (input) => {
      const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
      if (pathname === '/api/auth/providers') {
        return jsonResponse(PROVIDERS_RESP);
      }
      if (pathname === '/api/auth/session') {
        const body: AuthSessionResponse = {
          ok: true,
          user: ADMIN_USER,
          session: {
            sessionId: 'sess_wiring_1',
            providerId: 'mock',
            isSynthetic: true,
            securityEpoch: 3,
            permHash: 'ph-admin-3',
            expiresAt: '2099-12-31T00:00:00.000Z',
          },
          policyRevision: 1,
        };
        return jsonResponse(body);
      }
      if (pathname === '/api/auth/refresh') {
        const body: AuthRefreshResponse = {
          ok: true,
          accessToken: 'jwt-wiring-1',
          tokenType: 'Bearer',
          expiresIn: 900,
          user: ADMIN_USER,
          securityEpoch: 3,
          permHash: 'ph-admin-3',
          policyRevision: 1,
        };
        return jsonResponse(body);
      }
      if (pathname === '/api/auth/heartbeat') {
        if (mode === 'active') {
          const hb: HeartbeatResponse = {
            ok: true,
            status: 'active',
            dataVersion: 'v1',
            permHash: 'ph-admin-3',
            securityEpoch: 3,
            policyRevision: 1,
          };
          return jsonResponse(hb);
        }
        const hb: HeartbeatResponse = {
          ok: false,
          status: 'revoked',
          dataVersion: 'v1',
          permHash: 'ph-admin-3',
          securityEpoch: 4,
          action: 'PURGE_LOCAL_CACHE',
        };
        return jsonResponse(hb, 403);
      }
      if (pathname === '/api/auth/logout') {
        const body: AuthLogoutResponse = { ok: true, action: 'PURGE_LOCAL_CACHE' };
        return jsonResponse(body);
      }
      if (pathname === '/api/saved-views') {
        return jsonResponse({ ok: true, views: [{ id: 'sv_secret_1', name: 'Secret Board' }] });
      }
      return jsonResponse({ ok: true });
    };

    function DomainOverviewProbe({ runtime }: { readonly runtime: BiShellRuntimeContext }) {
      const qc = useQueryClient();
      capturedQueryClient = qc;
      capturedRuntime = runtime;

      useEffect(() => {
        const unregister = runtime.registerCachePurgeHook?.(async () => {
          purgeOrder.push('duckdb:start');
          realCoordinator.invalidate();
          await realSliceCache.purgeAll();
          purgeOrder.push('duckdb:purged');
        });
        return () => {
          unregister?.();
        };
      }, [runtime]);

      const savedViewsQ = usePlatformQuery<{ views: Array<{ name: string }> }>({
        queryKey: platformQueryKeys.savedViews.list('acme-wiring'),
        path: '/api/saved-views',
        enabled: runtime.authPhase === 'authenticated',
      });

      return React.createElement(
        'div',
        { 'data-testid': 'probe-overview' },
        savedViewsQ.data?.views[0]?.name ?? 'empty-views',
      );
    }

    const plugin: BiDomainPlugin = {
      domainId: 'acme-wiring',
      storagePrefix: 'acme_wiring',
      brand: { name: 'Acme Wiring', shortName: 'AW', defaultLocale: 'en' },
      navigation: {
        defaultRoute: 'overview',
        items: [
          { id: 'overview', menuCode: 'overview', label: { zh: '概览', en: 'Overview' }, order: 1 },
        ],
      },
      getPageTitle: () => 'Overview',
      shell: {
        renderProviders: ({ runtime, children }) => {
          latestAuthPhase = runtime.authPhase;
          return children;
        },
        renderLoginPage: () => React.createElement('div', { 'data-testid': 'wiring-login' }, 'Login'),
        renderWorkspaceShell: ({ children }) =>
          React.createElement('div', { 'data-testid': 'ws' }, children as React.ReactNode),
        routes: [
          {
            id: 'overview',
            path: '/overview',
            render: ({ runtime }) => React.createElement(DomainOverviewProbe, { runtime }),
          },
        ],
      },
    };

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(dom.rootContainer as unknown as Element);
      root.render(
        React.createElement(BiShellApp, {
          plugin,
          queryClient,
          auth: { enabled: true, heartbeatIntervalMs: 60_000, fetchImpl },
        }),
      );
      await flushTicks();
    });
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount();
      });
    });

    await waitUntil(
      () =>
        capturedRuntime?.authPhase === 'authenticated' &&
        collectText(dom.rootContainer).includes('Secret Board'),
    );

    assert.equal(capturedQueryClient, queryClient, 'AppShellProvider must expose shell QueryClient');
    assert.ok(
      queryClient.getQueryData(platformQueryKeys.savedViews.list('acme-wiring')),
      'Saved views must be cached in TanStack Query',
    );
    assert.ok(
      await realSliceCache.get(sliceKey, sliceSha),
      'Analytics-core SliceCacheStore must hold cached Parquet slice before logout',
    );

    // Trigger logout -> MUST purge BOTH DuckDB-WASM hook AND TanStack Query cache before IDB deletion
    await act(async () => {
      await capturedRuntime!.logout();
      await flushTicks();
    });

    assert.equal(latestAuthPhase, 'unauthenticated');
    assert.ok(
      findByAttr(dom.rootContainer as unknown as DomWalkNode, 'data-testid', 'wiring-login'),
      'Expected shell to transition to login view after logout',
    );
    assert.equal(
      await realSliceCache.get(sliceKey, sliceSha),
      null,
      'Analytics-core SliceCacheStore must be purged on logout',
    );
    assert.ok(
      realCoordinator.currentGeneration() > initialGen,
      'Analytics-core QueryCoordinator must be invalidated on logout',
    );
    assert.equal(
      queryClient.getQueryData(platformQueryKeys.savedViews.list('acme-wiring')),
      undefined,
      'TanStack Query cache must be purged on logout',
    );
    assert.equal(
      queryClient.getQueryCache().getAll().every((q) => q.state.data === undefined && q.state.fetchStatus === 'idle'),
      true,
      'No cached query data or in-flight fetches may remain after logout',
    );
    assert.ok(idbDeleted.includes('local_bi_slice_cache'));
    assert.ok(
      purgeOrder.indexOf('duckdb:start') >= 0 &&
        purgeOrder.indexOf('duckdb:purged') > purgeOrder.indexOf('duckdb:start') &&
        purgeOrder.indexOf('duckdb:purged') < purgeOrder.lastIndexOf('idb:local_bi_slice_cache'),
      'DuckDB purge hook must complete before BiShellApp final IDB deletion',
    );

    // Also verify heartbeat revocation (PURGE_LOCAL_CACHE) purges BOTH DuckDB-WASM and TanStack Query caches
    await act(async () => {
      root?.unmount();
      root = null;
    });
    mode = 'active';
    await realSliceCache.put(sliceKey, sliceBytes, sliceSha);
    const revGenBefore = realCoordinator.currentGeneration();
    purgeOrder.length = 0;
    idbDeleted.length = 0;
    const revQueryClient = createShellQueryClient({ staleTime: 60_000, retryDelay: 0 });
    cleanups.push(() => revQueryClient.clear());
    const revContainer = (dom.document as { createElement: (t: string) => unknown }).createElement('div');
    (dom.document as { body: { appendChild: (c: unknown) => void } }).body.appendChild(revContainer);
    let revRoot: Root | null = null;
    await act(async () => {
      revRoot = createRoot(revContainer as Element);
      revRoot.render(
        React.createElement(BiShellApp, {
          plugin,
          queryClient: revQueryClient,
          auth: { enabled: true, heartbeatIntervalMs: 25, fetchImpl },
        }),
      );
      await flushTicks();
    });
    cleanups.push(async () => {
      await act(async () => {
        revRoot?.unmount();
      });
    });

    await waitUntil(() =>
      collectText(revContainer as Parameters<typeof collectText>[0]).includes('Secret Board'),
    );
    assert.ok(revQueryClient.getQueryData(platformQueryKeys.savedViews.list('acme-wiring')));
    assert.ok(await realSliceCache.get(sliceKey, sliceSha));

    // Flip heartbeat to 403 revoked PURGE_LOCAL_CACHE -> BOTH DuckDB and TanStack Query caches purge
    mode = 'revoked';
    await waitUntil(
      () =>
        latestAuthPhase === 'unauthenticated' &&
        realCoordinator.currentGeneration() > revGenBefore &&
        revQueryClient.getQueryData(platformQueryKeys.savedViews.list('acme-wiring')) === undefined &&
        revQueryClient
          .getQueryCache()
          .getAll()
          .every((q) => q.state.data === undefined && q.state.fetchStatus === 'idle') &&
        idbDeleted.includes('local_bi_slice_cache'),
    );
    assert.equal(await realSliceCache.get(sliceKey, sliceSha), null);
    assert.equal(revQueryClient.getQueryData(platformQueryKeys.savedViews.list('acme-wiring')), undefined);
  });

  test('bi:policy-revision triggers zero-unmount SWR invalidation in AppShellHost without unmounting active domain view', async () => {
    const dom = installWiringDom('/overview');
    cleanups.push(dom.cleanup);

    const queryClient = createShellQueryClient({ staleTime: 60_000, retryDelay: 0 });
    cleanups.push(() => queryClient.clear());

    let mountCount = 0;
    let effectiveFetchCount = 0;
    let resolveSecondEffective: ((res: Response) => void) | null = null;
    const observedAllowedPages: Array<readonly string[] | null> = [];

    const fetchProtected: typeof fetch = async (input) => {
      const pathname = new URL(String(input), 'http://127.0.0.1:3000').pathname;
      if (pathname === '/api/permissions/effective') {
        effectiveFetchCount += 1;
        if (effectiveFetchCount === 1) {
          const body: EffectivePermissionsResponse = {
            ok: true,
            userId: MEMBER_USER.userId,
            isAdmin: false,
            isGuest: false,
            loginAllowed: true,
            permHash: 'ph-swr-1',
            policyRevision: 1,
            allowedPages: ['overview'],
            variables: { mode: 'all', allowUnfilteredAll: true, allowedValues: [] },
            dataSources: {},
          };
          return jsonResponse(body);
        }
        return new Promise<Response>((resolve) => {
          resolveSecondEffective = resolve;
        });
      }
      return jsonResponse({ ok: true });
    };

    function StatefulOverviewPage() {
      const [draft] = useState('unsaved-filter-draft');
      useEffect(() => {
        mountCount += 1;
      }, []);
      return React.createElement('div', { 'data-testid': 'stateful-overview' }, `draft:${draft}`);
    }

    const plugin: BiDomainPlugin = {
      domainId: 'swr-shell-test',
      storagePrefix: 'swr_shell_test',
      brand: { name: 'SWR Shell', shortName: 'SS', defaultLocale: 'en' },
      navigation: {
        defaultRoute: 'overview',
        items: [
          { id: 'overview', menuCode: 'overview', label: { zh: '概览', en: 'Overview' }, order: 1 },
          { id: 'orders', menuCode: 'orders', label: { zh: '订单', en: 'Orders' }, order: 2 },
        ],
      },
      getPageTitle: ({ routeId }) => routeId,
      shell: {
        renderMobileBottomNav: (ctx) => {
          observedAllowedPages.push(ctx.allowedPages);
          return React.createElement(
            'nav',
            { 'data-testid': 'mobile-nav' },
            ctx.navItems.map((i) => i.id).join(','),
          );
        },
        routes: [
          {
            id: 'overview',
            path: '/overview',
            render: () => React.createElement(StatefulOverviewPage),
          },
          {
            id: 'orders',
            path: '/orders',
            render: () => React.createElement('div', null, 'Orders'),
          },
        ],
      },
    };

    const runtime: BiShellRuntimeContext = {
      plugin,
      authEnabled: true,
      authPhase: 'authenticated',
      user: MEMBER_USER,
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
      fetchProtected,
      storage: createDomainStorage(plugin.storagePrefix),
    };

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(dom.rootContainer as unknown as Element);
      root.render(React.createElement(AppShellHost, { plugin, runtime, queryClient }));
      await flushTicks();
    });
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount();
      });
    });

    await waitUntil(() => collectText(dom.rootContainer).includes('draft:unsaved-filter-draft'));
    assert.equal(mountCount, 1);
    assert.equal(effectiveFetchCount, 1);
    assert.deepEqual(observedAllowedPages[observedAllowedPages.length - 1], ['overview']);

    // Dispatch bi:policy-revision -> background SWR refetch starts while StatefulOverviewPage stays mounted!
    await act(async () => {
      (dom.window as { dispatchEvent: (ev: Event) => boolean }).dispatchEvent(
        new CustomEvent('bi:policy-revision', {
          detail: { permHash: 'ph-swr-2', policyRevision: 2 },
        }),
      );
      await flushTicks();
    });

    assert.equal(effectiveFetchCount, 2, 'bi:policy-revision must trigger SWR refetch');
    assert.equal(mountCount, 1, 'active domain page must NEVER unmount during SWR refetch');
    assert.ok(
      collectText(dom.rootContainer).includes('draft:unsaved-filter-draft'),
      'local component draft must remain mounted during SWR refetch',
    );

    // Settle background refetch with expanded permissions -> updates nav in place with zero remount
    await act(async () => {
      resolveSecondEffective!(
        jsonResponse({
          ok: true,
          userId: MEMBER_USER.userId,
          isAdmin: false,
          isGuest: false,
          loginAllowed: true,
          permHash: 'ph-swr-2',
          policyRevision: 2,
          allowedPages: ['overview', 'orders'],
          variables: { mode: 'all', allowUnfilteredAll: true, allowedValues: [] },
          dataSources: {},
        } satisfies EffectivePermissionsResponse),
      );
      await flushTicks();
    });

    await waitUntil(
      () =>
        Array.isArray(observedAllowedPages[observedAllowedPages.length - 1]) &&
        observedAllowedPages[observedAllowedPages.length - 1]!.length === 2,
    );
    assert.equal(mountCount, 1, 'active domain page must NEVER unmount after SWR refetch completes');
    assert.deepEqual(observedAllowedPages[observedAllowedPages.length - 1], ['overview', 'orders']);
  });

  test('useShellEffectivePermissions fails closed on 401/403 with strictly 1 fetch (zero refresh storms)', async () => {
    for (const statusCode of [401, 403]) {
      const dom = installWiringDom('/overview');
      cleanups.push(dom.cleanup);

      const queryClient = createShellQueryClient({ retryDelay: 0, maxRetries: 2 });
      cleanups.push(() => queryClient.clear());

      let fetchCount = 0;
      const fetchProtected: typeof fetch = async () => {
        fetchCount += 1;
        return jsonResponse({ ok: false, code: statusCode === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN' }, statusCode);
      };

      const plugin: BiDomainPlugin = {
        domainId: `storm-guard-${statusCode}`,
        storagePrefix: `storm_guard_${statusCode}`,
        brand: { name: 'Storm Guard', shortName: 'SG', defaultLocale: 'en' },
        navigation: {
          defaultRoute: 'overview',
          items: [
            { id: 'overview', menuCode: 'overview', label: { zh: '概览', en: 'Overview' }, order: 1 },
          ],
        },
        getPageTitle: () => 'Overview',
        shell: {
          renderWorkspaceShell: ({ children }) =>
            React.createElement('div', null, children as React.ReactNode),
          routes: [
            {
              id: 'overview',
              path: '/overview',
              render: () => React.createElement('div', { 'data-testid': 'secret-overview' }, 'Secret'),
            },
          ],
        },
      };

      const runtime: BiShellRuntimeContext = {
        plugin,
        authEnabled: true,
        authPhase: 'authenticated',
        user: MEMBER_USER,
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
        fetchProtected,
        storage: createDomainStorage(plugin.storagePrefix),
      };

      let root: Root | null = null;
      await act(async () => {
        root = createRoot(dom.rootContainer as unknown as Element);
        root.render(React.createElement(AppShellHost, { plugin, runtime, queryClient }));
        await flushTicks(10);
      });
      cleanups.push(async () => {
        await act(async () => {
          root?.unmount();
        });
      });

      await waitUntil(() =>
        Boolean(findByAttr(dom.rootContainer as unknown as DomWalkNode, 'data-testid', 'shell-no-page-access')),
      );
      assert.equal(fetchCount, 1, `HTTP ${statusCode} must never trigger retry/refresh storms`);
      assert.equal(
        findByAttr(dom.rootContainer as unknown as DomWalkNode, 'data-testid', 'secret-overview'),
        null,
        `HTTP ${statusCode} must fail closed and never render protected route`,
      );
    }
  });

  test('PermissionsPage uses TanStack Query keys + usePlatformMutation to sync policyRevision and invalidate permissions queries', async () => {
    const dom = installWiringDom('/permissions');
    cleanups.push(dom.cleanup);

    const queryClient = createShellQueryClient({ staleTime: 60_000, retryDelay: 0 });
    cleanups.push(() => queryClient.clear());

    let currentRev = 7;
    let currentRuleEnabled = true;
    let effectiveFetches = 0;
    const syncedRevisions: Array<{ permHash: string; policyRevision: number }> = [];

    const fetchProtected: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'http://127.0.0.1:3000').pathname;
      const method = (init?.method ?? 'GET').toUpperCase();

      if (pathname === '/api/admin/permissions/config' && method === 'GET') {
        return jsonResponse(makeAdminConfig(currentRev, currentRuleEnabled), 200, {
          ETag: `"rev-${currentRev}"`,
        });
      }
      if (pathname === '/api/org/directory' && method === 'GET') {
        return jsonResponse({ ok: true, snapshot: ORG_SNAPSHOT });
      }
      if (pathname === '/api/permissions/effective' && method === 'GET') {
        effectiveFetches += 1;
        return jsonResponse({
          ok: true,
          userId: ADMIN_USER.userId,
          isAdmin: true,
          isGuest: false,
          loginAllowed: true,
          permHash: `ph-rev-${currentRev}`,
          policyRevision: currentRev,
          allowedPages: ['*'],
          variables: { mode: 'all', allowUnfilteredAll: true, allowedValues: [] },
          dataSources: {},
        } satisfies EffectivePermissionsResponse);
      }
      if (pathname === '/api/admin/permissions/rules/rule_ops_orders' && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { enabled?: boolean };
        currentRuleEnabled = Boolean(body.enabled);
        currentRev += 1;
        const updated = makeAdminConfig(currentRev, currentRuleEnabled);
        return jsonResponse({
          ok: true,
          config: updated.config,
          policyRevision: currentRev,
          permHash: `ph-rev-${currentRev}`,
        });
      }
      return jsonResponse({ ok: true });
    };

    const plugin: BiDomainPlugin = {
      domainId: 'perm-query-test',
      storagePrefix: 'perm_query_test',
      brand: { name: 'Perm Query', shortName: 'PQ', defaultLocale: 'zh' },
      navigation: {
        defaultRoute: 'overview',
        items: [
          { id: 'overview', menuCode: 'overview', label: { zh: '概览', en: 'Overview' }, order: 1 },
        ],
      },
      getPageTitle: () => 'Permissions',
    };

    const runtime: BiShellRuntimeContext = {
      plugin,
      authEnabled: true,
      authPhase: 'authenticated',
      user: ADMIN_USER,
      session: {
        sessionId: 'sess_perm_1',
        providerId: 'mock',
        isSynthetic: true,
        securityEpoch: 3,
        permHash: 'ph-rev-7',
        expiresAt: '2099-12-31T00:00:00.000Z',
      },
      providers: null,
      loadingProviders: false,
      providersError: null,
      notice: null,
      signingOut: false,
      locale: 'zh',
      setLocale: () => {},
      toggleLocale: () => {},
      privacyMask: false,
      setPrivacyMask: () => {},
      togglePrivacyMask: () => {},
      retryProviders: () => {},
      loginWithProvider: () => {},
      logout: async () => {},
      getAccessToken: () => null,
      fetchProtected,
      syncPolicyRevision: (permHash, policyRevision) => {
        syncedRevisions.push({ permHash, policyRevision });
      },
      storage: createDomainStorage(plugin.storagePrefix),
    };

    // Mount an active effective-permissions subscriber alongside AppPermissionsPage
    // to verify MUTATION_INVALIDATIONS['permissions.mutateRule'] invalidates platformQueryKeys.permissions.all.
    function EffectiveObserver() {
      const q = usePlatformQuery<EffectivePermissionsResponse>({
        queryKey: platformQueryKeys.permissions.effective(plugin.domainId, ADMIN_USER.userId),
        path: '/api/permissions/effective',
      });
      return React.createElement(
        'span',
        { 'data-testid': 'effective-rev' },
        String(q.data?.policyRevision ?? 'loading'),
      );
    }

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(dom.rootContainer as unknown as Element);
      root.render(
        React.createElement(
          ToastStackProvider,
          null,
          React.createElement(AppShellProvider, {
            plugin,
            runtime,
            queryClient,
            shell: { manageAppearance: false },
            children: React.createElement(
              React.Fragment,
              null,
              React.createElement(EffectiveObserver),
              React.createElement(AppPermissionsPage, {
                isAdmin: true,
                defaultTab: 'rules',
              }),
            ),
          }),
        ),
      );
      await flushTicks(10);
    });
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount();
      });
    });

    await waitUntil(() => collectText(dom.rootContainer).includes('运营订单规则'));
    assert.ok(
      queryClient.getQueryData(platformQueryKeys.permissions.adminConfig(plugin.domainId)),
      'PermissionsPage must populate platformQueryKeys.permissions.adminConfig in QueryClient',
    );
    assert.ok(
      queryClient.getQueryData(platformQueryKeys.orgDirectory.snapshot(plugin.domainId)),
      'PermissionsPage must populate platformQueryKeys.orgDirectory.snapshot in QueryClient',
    );
    assert.equal(effectiveFetches, 1);

    // Toggle rule off -> invokes usePlatformMutation('permissions.mutateRule')
    const toggleEl = findByAttr(
      dom.rootContainer as unknown as DomWalkNode,
      'data-testid',
      'toggle-rule-enabled-rule_ops_orders',
    );
    assert.ok(toggleEl, 'Expected rule enable switch to be rendered');

    await act(async () => {
      const props = findReactProps(toggleEl);
      const clickHandler = props?.onClick as ((ev: unknown) => void) | undefined;
      assert.equal(typeof clickHandler, 'function', 'Switch must expose onClick handler');
      clickHandler!({
        preventDefault() {},
        stopPropagation() {},
        isPropagationStopped: () => false,
        target: toggleEl,
        currentTarget: toggleEl,
      });
      await flushTicks(12);
    });

    await waitUntil(() => effectiveFetches >= 2 && syncedRevisions.length === 1);
    assert.deepEqual(syncedRevisions, [{ permHash: 'ph-rev-8', policyRevision: 8 }]);
    assert.equal(currentRuleEnabled, false, 'PUT /api/admin/permissions/rules/:id must persist toggle');
    assert.equal(
      findByAttr(
        dom.rootContainer as unknown as DomWalkNode,
        'data-testid',
        'unified-rule-row-rule_ops_orders',
      )?.getAttribute?.('data-disabled'),
      'true',
      'Rule row must reflect disabled state immediately after mutation',
    );
    const revEl = findByAttr(
      dom.rootContainer as unknown as DomWalkNode,
      'data-testid',
      'effective-rev',
    );
    assert.equal(
      collectText(revEl as unknown as Parameters<typeof collectText>[0]),
      '8',
      'Invalidated effective permissions subscriber must reflect policyRevision 8',
    );
  });

  test('BiShellApp with plugin.renderApp avoids double-nesting AppQueryProvider when plugin renders AppShellProvider', async () => {
    const dom = installWiringDom('/overview');
    cleanups.push(dom.cleanup);

    const queryClient = createShellQueryClient({ staleTime: 60_000, retryDelay: 0 });
    cleanups.push(() => queryClient.clear());

    let innerClient: QueryClient | null = null;
    let outerClient: QueryClient | null = null;

    function InnerProbe() {
      innerClient = useQueryClient();
      return React.createElement('div', { 'data-testid': 'inner-probe' }, 'inner-ok');
    }

    function CustomApp({ runtime }: { readonly runtime: BiShellRuntimeContext }) {
      outerClient = useQueryClient();
      // Shallow-clone runtime to verify AppShellProvider still reuses the enclosing
      // AppQueryProvider and caller-provided QueryClient.
      const clonedRuntime: BiShellRuntimeContext = { ...runtime };
      return React.createElement(AppShellProvider, {
        plugin: runtime.plugin,
        runtime: clonedRuntime,
        shell: { manageAppearance: false },
        children: React.createElement(InnerProbe),
      });
    }

    const plugin: BiDomainPlugin = {
      domainId: 'legacy-render-app',
      storagePrefix: 'legacy_render_app',
      brand: { name: 'Legacy App', shortName: 'LA', defaultLocale: 'en' },
      navigation: { defaultRoute: 'overview', items: [] },
      getPageTitle: () => 'Legacy',
      renderApp: (runtime) => React.createElement(CustomApp, { runtime }),
    };

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(dom.rootContainer as unknown as Element);
      root.render(
        React.createElement(BiShellApp, {
          plugin,
          queryClient,
          auth: { enabled: false },
        }),
      );
      await flushTicks();
    });
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount();
      });
    });

    await waitUntil(() => collectText(dom.rootContainer).includes('inner-ok'));
    assert.equal(outerClient, queryClient);
    assert.equal(innerClient, queryClient, 'AppShellProvider must reuse enclosing same-runtime QueryClient');
  });

  test('CR-R1 regressions: raw QueryClientProvider isolation, ETag-free bi:policy-revision refresh, reused QueryClient cross-user scrub, analytics-core cache purge, 401/403 retry guard, and SSR', async () => {
    // 1. SSR renderToStaticMarkup of AppShellProvider + AppPermissionsPage works cleanly
    const ssrPlugin: BiDomainPlugin = {
      domainId: 'ssr-test',
      storagePrefix: 'ssr_test',
      brand: { name: 'SSR Test', shortName: 'ST', defaultLocale: 'zh' },
      navigation: { defaultRoute: 'overview', items: [] },
      getPageTitle: () => 'SSR',
    };
    const ssrRuntime: BiShellRuntimeContext = {
      plugin: ssrPlugin,
      authEnabled: false,
      authPhase: 'authenticated',
      user: MEMBER_USER,
      session: null,
      providers: null,
      loadingProviders: false,
      providersError: null,
      notice: null,
      signingOut: false,
      locale: 'zh',
      setLocale: () => {},
      toggleLocale: () => {},
      privacyMask: false,
      setPrivacyMask: () => {},
      togglePrivacyMask: () => {},
      retryProviders: () => {},
      loginWithProvider: () => {},
      logout: async () => {},
      getAccessToken: () => null,
      storage: createDomainStorage(ssrPlugin.storagePrefix),
    };
    const ssrHtml = renderToStaticMarkup(
      React.createElement(
        ToastStackProvider,
        null,
        React.createElement(AppShellProvider, {
          plugin: ssrPlugin,
          runtime: ssrRuntime,
          shell: { manageAppearance: false },
          children: React.createElement(AppPermissionsPage, {
            isAdmin: false,
            effectivePermissions: {
              ok: true,
              userId: MEMBER_USER.userId,
              isAdmin: false,
              isGuest: false,
              loginAllowed: true,
              permHash: 'ph-ssr',
              policyRevision: 1,
              allowedPages: ['overview'],
              variables: { mode: 'all', allowUnfilteredAll: true, allowedValues: [] },
              dataSources: {},
            },
          }),
        }),
      ),
    );
    assert.match(ssrHtml, /data-testid="permissions-non-admin-notice"/);

    // 2. AppPermissionsPage mounted under a PLAIN raw QueryClientProvider still gets full
    //    AppQueryProvider isolation AND never sends stale If-None-Match on bi:policy-revision!
    const dom = installWiringDom('/permissions');
    cleanups.push(dom.cleanup);

    const rawHostClient = new QueryClient({
      defaultOptions: {
        queries: { retry: 3, retryDelay: 0 },
        mutations: { retry: 3, retryDelay: 0 },
      },
    });
    cleanups.push(() => rawHostClient.clear());
    rawHostClient.setQueryData(['host', 'unrelated'], { preserved: true });

    let serverRev = 1;
    let serverRuleName = '初始策略规则';
    let receivedStaleEtagAfterPolicyEvent = false;
    let policyEventDispatched = false;

    const rawPermFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(url, 'http://127.0.0.1:3000').pathname;
      const headers = new Headers(init?.headers);
      if (pathname === '/api/admin/permissions/config') {
        const inm = headers.get('if-none-match');
        if (policyEventDispatched && inm === '"rev-1"') {
          receivedStaleEtagAfterPolicyEvent = true;
          return new Response(null, { status: 304 });
        }
        const cfg = makeAdminConfig(serverRev, true);
        const patchedCfg: AdminPermissionsConfigResponse = {
          ...cfg,
          config: {
            ...cfg.config,
            rules: (cfg.config.rules ?? []).map((r) => ({ ...r, name: serverRuleName })),
          },
        };
        return jsonResponse(patchedCfg, 200, { ETag: `"rev-${serverRev}"` });
      }
      if (pathname === '/api/org/directory') {
        return jsonResponse({ ok: true, snapshot: ORG_SNAPSHOT });
      }
      return jsonResponse({ ok: true });
    };

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(dom.rootContainer as unknown as Element);
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: rawHostClient },
          React.createElement(
            ToastStackProvider,
            null,
            React.createElement(AppPermissionsPage, {
              domainId: 'raw-host-domain',
              isAdmin: true,
              authUser: ADMIN_USER,
              fetchProtected: rawPermFetch,
              defaultTab: 'rules',
            }),
          ),
        ),
      );
      await flushTicks(10);
    });
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount();
      });
    });

    await waitUntil(() => collectText(dom.rootContainer).includes('初始策略规则'));

    // Fire bi:policy-revision -> PermissionsPage must refetch WITHOUT stale If-None-Match
    // and update in place without clobbering rawHostClient's unrelated cache!
    serverRev = 2;
    serverRuleName = '热更新策略规则';
    policyEventDispatched = true;
    await act(async () => {
      (dom.window as { dispatchEvent: (ev: Event) => boolean }).dispatchEvent(
        new CustomEvent('bi:policy-revision', { detail: { permHash: 'ph-2', policyRevision: 2 } }),
      );
      await flushTicks(12);
    });

    await waitUntil(() => collectText(dom.rootContainer).includes('热更新策略规则'));
    assert.equal(
      receivedStaleEtagAfterPolicyEvent,
      false,
      'bi:policy-revision refetch must NOT send pre-revision If-None-Match ETag',
    );
    assert.deepEqual(
      rawHostClient.getQueryData(['host', 'unrelated']),
      { preserved: true },
      'PermissionsPage isolation must not clobber unrelated raw host QueryClient data',
    );

    // 3. Reused caller-managed QueryClient across AppShellProvider mounts for DIFFERENT users
    //    (without explicit logout) must scrub user-a's cached data before mounting user-b!
    const sharedClient = createShellQueryClient({ staleTime: 60_000, retryDelay: 0 });
    cleanups.push(() => sharedClient.clear());

    const userA: AuthUserIdentity = { ...ADMIN_USER, userId: 'usr_cross_a', displayName: 'User A' };
    const userB: AuthUserIdentity = { ...ADMIN_USER, userId: 'usr_cross_b', displayName: 'User B' };
    const observedForUserB: string[] = [];

    function SharedOrgProbe({ label }: { readonly label: string }) {
      const q = usePlatformQuery<{ org: string }>({
        queryKey: platformQueryKeys.orgDirectory.snapshot('shared-domain'),
        path: '/api/org/directory',
      });
      if (label === 'B') {
        observedForUserB.push(q.data?.org ?? 'empty');
      }
      return React.createElement('div', null, `${label}:${q.data?.org ?? 'empty'}`);
    }

    const makeRuntimeFor = (user: AuthUserIdentity, label: string): BiShellRuntimeContext => ({
      ...ssrRuntime,
      plugin: { ...ssrPlugin, domainId: 'shared-domain' },
      authEnabled: true,
      authPhase: 'authenticated',
      user,
      registerCachePurgeHook: (hook) => {
        const listener = () => {
          void hook();
        };
        (dom.window as { addEventListener: (t: string, f: () => void) => void }).addEventListener(
          'test:purge',
          listener,
        );
        return () => {
          (
            dom.window as { removeEventListener: (t: string, f: () => void) => void }
          ).removeEventListener('test:purge', listener);
        };
      },
      fetchProtected: async () => jsonResponse({ org: `org-${label}` }),
    });

    const crossContainer = (
      dom.document as unknown as { createElement: (t: string) => Element }
    ).createElement('div');
    (dom.document as unknown as { body: { appendChild: (c: Element) => void } }).body.appendChild(
      crossContainer,
    );
    let crossRoot: Root | null = null;
    await act(async () => {
      crossRoot = createRoot(crossContainer);
      crossRoot.render(
        React.createElement(AppShellProvider, {
          plugin: { ...ssrPlugin, domainId: 'shared-domain' },
          runtime: makeRuntimeFor(userA, 'A'),
          queryClient: sharedClient,
          shell: { manageAppearance: false },
          children: React.createElement(SharedOrgProbe, { label: 'A' }),
        }),
      );
      await flushTicks();
    });
    await waitUntil(() =>
      collectText(crossContainer as unknown as Parameters<typeof collectText>[0]).includes('A:org-A'),
    );

    // Unmount User A WITHOUT logout, then mount User B reusing the EXACT same sharedClient!
    await act(async () => {
      crossRoot!.unmount();
    });
    const crossContainerB = (
      dom.document as unknown as { createElement: (t: string) => Element }
    ).createElement('div');
    (dom.document as unknown as { body: { appendChild: (c: Element) => void } }).body.appendChild(
      crossContainerB,
    );
    let crossRootB: Root | null = null;
    await act(async () => {
      crossRootB = createRoot(crossContainerB);
      crossRootB.render(
        React.createElement(AppShellProvider, {
          plugin: { ...ssrPlugin, domainId: 'shared-domain' },
          runtime: makeRuntimeFor(userB, 'B'),
          queryClient: sharedClient,
          shell: { manageAppearance: false },
          children: React.createElement(SharedOrgProbe, { label: 'B' }),
        }),
      );
      await flushTicks();
    });
    cleanups.push(async () => {
      await act(async () => {
        crossRootB?.unmount();
      });
    });

    await waitUntil(() =>
      collectText(crossContainerB as unknown as Parameters<typeof collectText>[0]).includes('B:org-B'),
    );
    assert.equal(
      observedForUserB.includes('org-A'),
      false,
      'User B reusing a caller-managed QueryClient must NEVER observe User A cached data',
    );

    // 4. Caller-managed QueryClient with aggressive global retry: 3 STILL never retries 401/403
    //    in usePlatformQuery OR usePlatformMutation!
    let stormQueryCalls = 0;
    let stormMutationCalls = 0;
    let runStormMutation: (() => Promise<unknown>) | null = null;

    function StormProbe() {
      usePlatformQuery({
        queryKey: platformQueryKeys.permissions.effective('storm', 'u1'),
        path: '/api/permissions/effective',
      });
      const mut = usePlatformMutation({
        mutationKind: 'permissions.updateConfig',
        mutationFn: () =>
          fetchPlatformJson(
            {
              fetchProtected: async () => {
                stormMutationCalls += 1;
                return jsonResponse({ ok: false, code: 'FORBIDDEN' }, 403);
              },
            },
            '/api/admin/permissions/login-allowlist',
            { method: 'PUT', body: '{}' },
          ),
      });
      runStormMutation = () => mut.mutateAsync();
      return React.createElement('div', null, 'storm-probe');
    }

    const stormContainer = (
      dom.document as unknown as { createElement: (t: string) => Element }
    ).createElement('div');
    (dom.document as unknown as { body: { appendChild: (c: Element) => void } }).body.appendChild(
      stormContainer,
    );
    let stormRoot: Root | null = null;
    await act(async () => {
      stormRoot = createRoot(stormContainer);
      stormRoot.render(
        React.createElement(AppShellProvider, {
          plugin: { ...ssrPlugin, domainId: 'storm' },
          runtime: {
            ...ssrRuntime,
            plugin: { ...ssrPlugin, domainId: 'storm' },
            user: { ...MEMBER_USER, userId: 'u1' },
            fetchProtected: async () => {
              stormQueryCalls += 1;
              return jsonResponse({ ok: false, code: 'UNAUTHORIZED' }, 401);
            },
          },
          queryClient: rawHostClient,
          shell: { manageAppearance: false },
          children: React.createElement(StormProbe),
        }),
      );
      await flushTicks(8);
    });
    cleanups.push(async () => {
      await act(async () => {
        stormRoot?.unmount();
      });
    });

    await act(async () => {
      await assert.rejects(() => runStormMutation!());
      await flushTicks(6);
    });
    assert.equal(stormQueryCalls, 1, '401 query must execute strictly once even with host retry: 3');
    assert.equal(stormMutationCalls, 1, '403 mutation must execute strictly once even with host retry: 3');
  });
});
