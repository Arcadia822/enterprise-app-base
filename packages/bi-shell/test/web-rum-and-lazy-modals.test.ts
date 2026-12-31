import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BiDomainPlugin, BiShellRuntimeContext } from '@local-bi/contracts';
import { resolveVendorChunk } from '../../../apps/web/vite.config.ts';
import {
  AppShellHost,
  AppSidebarFooter,
  AppSidebarFooterCollapsed,
  createDomainStorage,
  flushWebRum,
  initWebRum,
  measureRumStage,
  normalizeClientRumRoute,
  recordRumStage,
  resetWebRumForTests,
} from '../src/index.ts';

const BI_SHELL_SRC_DIR = resolve(import.meta.dirname, '../src');

interface MockObserverRecord {
  readonly type: string;
  readonly callback: (list: {
    getEntries: () => Array<{ name: string; startTime: number }>;
  }) => void;
  disconnected: boolean;
}

function installRumBrowserHarness(options?: {
  readonly pathname?: string;
  readonly ttfbMs?: number;
  readonly initialPerfNow?: number;
  readonly sendBeaconResult?: boolean | 'missing';
  readonly fetchMissing?: boolean;
}) {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  const setG = (key: string, value: unknown) => {
    if (!saved.has(key)) {
      saved.set(key, key in g ? g[key] : undefined);
    }
    if (value === undefined) {
      delete g[key];
    } else {
      g[key] = value;
    }
  };

  let perfNow = options?.initialPerfNow ?? 42.5;
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const observers: MockObserverRecord[] = [];
  const beaconCalls: Array<{ readonly url: string; readonly body: string; readonly type: string }> =
    [];
  const fetchCalls: Array<{
    readonly url: string;
    readonly init: RequestInit | undefined;
  }> = [];

  const mockWindow = {
    location: {
      pathname: options?.pathname ?? '/items/ITEM-2026-001',
    },
    addEventListener(type: string, fn: () => void) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(type: string) {
      for (const fn of winListeners.get(type) ?? []) fn();
    },
  };

  const mockDocument = {
    visibilityState: 'visible',
    addEventListener(type: string, fn: () => void) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchVisibility(nextState: 'visible' | 'hidden') {
      mockDocument.visibilityState = nextState;
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    },
  };

  const mockPerformance = {
    now: () => perfNow,
    getEntriesByType: (type: string) =>
      type === 'navigation' && options?.ttfbMs !== undefined
        ? [{ startTime: 0, responseStart: options.ttfbMs }]
        : [],
  };

  class MockPerformanceObserver {
    private record: MockObserverRecord | null = null;
    private readonly cb: MockObserverRecord['callback'];

    constructor(cb: MockObserverRecord['callback']) {
      this.cb = cb;
    }

    observe(opts: { type: string; buffered?: boolean }) {
      this.record = {
        type: opts.type,
        callback: this.cb,
        disconnected: false,
      };
      observers.push(this.record);
    }

    disconnect() {
      if (this.record) {
        this.record.disconnected = true;
      }
    }
  }

  const mockNavigator =
    options?.sendBeaconResult === 'missing'
      ? {}
      : {
          sendBeacon: (url: string, data: Blob | string) => {
            if (data instanceof Blob) {
              void data.text().then((txt) => {
                beaconCalls.push({ url, body: txt, type: data.type });
              });
            } else {
              beaconCalls.push({ url, body: String(data), type: 'text/plain' });
            }
            return options?.sendBeaconResult ?? true;
          },
        };

  setG('window', mockWindow);
  setG('document', mockDocument);
  setG('performance', mockPerformance);
  setG('PerformanceObserver', MockPerformanceObserver);
  setG('navigator', mockNavigator);
  setG(
    'fetch',
    options?.fetchMissing
      ? undefined
      : async (url: string, init?: RequestInit) => {
          fetchCalls.push({ url: String(url), init });
          return new Response(JSON.stringify({ ok: true }), { status: 202 });
        },
  );

  return {
    setPerfNow: (next: number) => {
      perfNow = next;
    },
    observers,
    beaconCalls,
    fetchCalls,
    window: mockWindow,
    document: mockDocument,
    winListeners,
    docListeners,
    restore: () => {
      resetWebRumForTests();
      for (const [key, value] of saved.entries()) {
        if (value === undefined) {
          delete g[key];
        } else {
          g[key] = value;
        }
      }
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

afterEach(() => {
  resetWebRumForTests();
});

describe('First-paint lazy modal splitting (AppShell + AppSidebarFooter + Vite chunks)', () => {
  test('AppShell.tsx, AppSidebarFooter.tsx, and vite.config.ts keep SettingsModal and AgentAccessDialog out of initial paint', () => {
    const appShellSource = readFileSync(resolve(BI_SHELL_SRC_DIR, 'AppShell.tsx'), 'utf-8');
    const footerSource = readFileSync(
      resolve(BI_SHELL_SRC_DIR, 'components/AppSidebarFooter.tsx'),
      'utf-8',
    );

    // Zero static value imports of SettingsModal or AgentAccessDialog
    assert.equal(
      /import\s*\{[^}]*\bAppSettingsModal\b[^}]*\}\s*from\s*['"]\.\/components\/SettingsModal\.tsx['"]/.test(
        appShellSource,
      ),
      false,
      'AppShell.tsx must not statically import AppSettingsModal',
    );
    assert.equal(
      /import\s*\{[^}]*\bAgentAccessDialog\b[^}]*\}\s*from\s*['"]\.\/AgentAccessDialog\.tsx['"]/.test(
        footerSource,
      ),
      false,
      'AppSidebarFooter.tsx must not statically import AgentAccessDialog',
    );

    // Must use React.lazy dynamic import + Suspense fallback={null} gated on open state
    assert.match(
      appShellSource,
      /const\s+LazyAppSettingsModal\s*=\s*lazy\(\(\)\s*=>[\s\S]*?import\(['"]\.\/components\/SettingsModal\.tsx['"]\)/,
    );
    assert.match(
      appShellSource,
      /\{settingsOpen\s*\|\|\s*hasOpenedSettings\s*\?\s*\(\s*<Suspense\s+fallback=\{null\}>\s*<LazyAppSettingsModal/,
    );
    assert.match(
      footerSource,
      /const\s+LazyAgentAccessDialog\s*=\s*lazy\(\(\)\s*=>[\s\S]*?import\(['"]\.\/AgentAccessDialog\.tsx['"]\)/,
    );
    assert.match(
      footerSource,
      /\{aiEnabled\s*&&\s*\(agentOpen\s*\|\|\s*hasOpenedAgentDialog\)\s*\?\s*\(\s*<Suspense\s+fallback=\{null\}>\s*<LazyAgentAccessDialog/,
    );

    // Vite manualChunks must NOT force SettingsModal or AgentAccessDialog into eager workbench-overlays
    assert.equal(
      resolveVendorChunk('/repo/packages/bi-shell/src/components/SettingsModal.tsx'),
      undefined,
    );
    assert.equal(
      resolveVendorChunk('/repo/packages/bi-shell/src/components/AgentAccessDialog.tsx'),
      undefined,
    );
  });

  test('AppShellHost and AppSidebarFooter render cleanly on cold load without mounting SettingsModal/AgentAccessDialog or fetching /api/auth/sessions', () => {
    const fetchedUrls: string[] = [];
    const plugin: BiDomainPlugin = {
      domainId: 'acme-demo',
      storagePrefix: 'acme_demo',
      brand: {
        name: 'Acme Workspace',
        shortName: 'AW',
        defaultLocale: 'en',
      },
      navigation: {
        defaultRoute: 'overview',
        items: [
          {
            id: 'overview',
            menuCode: 'overview',
            label: { zh: '总览', en: 'Overview' },
            order: 1,
          },
        ],
      },
      getPageTitle: ({ locale }) => (locale === 'zh' ? '总览' : 'Overview'),
    };
    const runtime: BiShellRuntimeContext = {
      plugin,
      locale: 'en',
      setLocale: () => {},
      toggleLocale: () => {},
      privacyMask: false,
      setPrivacyMask: () => {},
      togglePrivacyMask: () => {},
      authEnabled: true,
      authPhase: 'authenticated',
      user: {
        userId: 'u_admin',
        displayName: 'Alex Chen',
        email: 'alex@example.com',
        roles: ['platform_admin'],
        departmentId: 'dept_root',
        ancestorDeptIds: ['dept_root'],
        activeSecurityEpoch: 1,
        permVersion: 1,
      },
      session: {
        sessionId: 'sess_1',
        providerId: 'mock',
        isSynthetic: true,
        securityEpoch: 1,
        permHash: 'hash_1',
        expiresAt: '2026-12-31T00:00:00.000Z',
      },
      isGuest: false,
      providers: null,
      loadingProviders: false,
      providersError: null,
      notice: null,
      signingOut: false,
      retryProviders: () => {},
      loginWithProvider: () => {},
      logout: async () => {},
      getAccessToken: () => 'tok_1',
      getSessionAbortSignal: () => null,
      fetchProtected: async (input) => {
        fetchedUrls.push(String(input));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      fetchImpl: async (input) => {
        fetchedUrls.push(String(input));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      registerCachePurgeHook: () => () => {},
      storage: createDomainStorage(plugin.storagePrefix),
    };

    const shellHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin,
        runtime,
      }),
    );
    assert.ok(shellHtml.includes('data-domain-id="acme-demo"'));
    assert.equal(shellHtml.includes('role="dialog"'), false);
    assert.equal(
      fetchedUrls.some((u) => u.includes('/api/auth/sessions')),
      false,
      'Cold load must not eagerly fetch /api/auth/sessions for unmounted SettingsModal',
    );

    const expandedHtml = renderToStaticMarkup(
      React.createElement(AppSidebarFooter, {
        brandName: 'Acme Workspace',
        locale: 'en',
        onLocaleChange: () => {},
        user: { displayName: 'Alex Chen', email: 'alex@example.com' },
        appearance: 'light',
        onAppearanceChange: () => {},
        onOpenSettings: () => {},
        aiEnabled: true,
      }),
    );
    assert.ok(expandedHtml.includes('data-agent-access-banner=""'));
    assert.equal(expandedHtml.includes('role="dialog"'), false);

    const collapsedHtml = renderToStaticMarkup(
      React.createElement(AppSidebarFooterCollapsed, {
        brandName: 'Acme Workspace',
        locale: 'en',
        onOpenSettings: () => {},
        aiEnabled: true,
      }),
    );
    assert.ok(collapsedHtml.includes('data-agent-access-banner=""'));
    assert.equal(collapsedHtml.includes('role="dialog"'), false);
  });
});

describe('Domain-agnostic zero-PII Web RUM collector (bi-shell)', () => {
  test('is a safe no-op in SSR / non-browser environments', () => {
    const g = globalThis as Record<string, unknown>;
    const savedWindow = g.window;
    delete g.window;
    try {
      assert.doesNotThrow(() => initWebRum());
      assert.equal(flushWebRum('/overview'), false);
    } finally {
      if (savedWindow !== undefined) {
        g.window = savedWindow;
      }
    }
  });

  test('normalizeClientRumRoute strips query/IDs, rejects PII-like slugs, and honors explicit allowedRoutes', () => {
    assert.equal(normalizeClientRumRoute('/'), '/');
    assert.equal(normalizeClientRumRoute('/items/ITEM-999?secret=token#top'), '/items');
    assert.equal(normalizeClientRumRoute('/people/u_12345'), '/people');
    assert.equal(normalizeClientRumRoute('/docs/getting-started'), '/docs');
    assert.equal(normalizeClientRumRoute('/13800138000'), '/other');
    assert.equal(normalizeClientRumRoute('/550e8400e29b41d4a716446655440000'), '/other');
    assert.equal(normalizeClientRumRoute('/u-123456'), '/other');
    assert.equal(normalizeClientRumRoute('/user@example.com'), '/other');
    assert.equal(normalizeClientRumRoute('//evil.example/a'), '/other');
    assert.equal(normalizeClientRumRoute('/workspace-v2/id', ['/workspace-v2']), '/workspace-v2');
    assert.equal(normalizeClientRumRoute('/unlisted', ['/workspace-v2']), '/other');
  });

  test('initWebRum captures ttfb/fcp/lcp/js_ready, deduplicates stages, and sends zero-PII sendBeacon payload', async () => {
    const harness = installRumBrowserHarness({
      pathname: '/items/ITEM-2026-001?secret=xyz',
      ttfbMs: 55.4,
      initialPerfNow: 120.25,
    });
    try {
      initWebRum({ endpoint: '/api/telemetry/rum' });
      // Calling initWebRum again is strictly idempotent
      initWebRum({ endpoint: '/api/telemetry/rum' });
      assert.equal(harness.observers.length, 2);
      assert.equal(harness.docListeners.get('visibilitychange')?.size, 1);
      assert.equal(harness.winListeners.get('pagehide')?.size, 1);

      // Emit FCP and two LCP candidates (latest LCP wins before flush)
      const paintObs = harness.observers.find((o) => o.type === 'paint')!;
      const lcpObs = harness.observers.find((o) => o.type === 'largest-contentful-paint')!;
      paintObs.callback({
        getEntries: () => [{ name: 'first-contentful-paint', startTime: 240.6 }],
      });
      lcpObs.callback({ getEntries: () => [{ name: '', startTime: 410 }] });
      lcpObs.callback({ getEntries: () => [{ name: '', startTime: 515.8 }] });

      // Duplicate stage calls and out-of-range durations are ignored
      assert.equal(recordRumStage('authz', 180.2), true);
      assert.equal(recordRumStage('authz', 999), false);
      assert.equal(recordRumStage('manifest', -5), false);
      assert.equal(recordRumStage('manifest', Number.NaN), false);
      assert.equal(recordRumStage('manifest', 500_000), false);

      harness.setPerfNow(320.25);
      assert.equal(measureRumStage('manifest', 200.25), true);

      // first_usable triggers automatic flush via sendBeacon
      assert.equal(recordRumStage('first_usable', 650), true);
      await flushMicrotasks();

      assert.equal(harness.beaconCalls.length, 1);
      const sent = harness.beaconCalls[0]!;
      assert.equal(sent.url, '/api/telemetry/rum');
      assert.equal(sent.type.split(';')[0]?.trim().toLowerCase(), 'application/json');
      assert.ok(Buffer.byteLength(sent.body, 'utf8') <= 4096);

      const parsed = JSON.parse(sent.body) as {
        route: string;
        coldLoad: boolean;
        metrics: Array<{ stage: string; durationMs: number }>;
      };
      assert.deepEqual(Object.keys(parsed).sort(), ['coldLoad', 'metrics', 'route']);
      assert.equal(parsed.route, '/items');
      assert.equal(parsed.coldLoad, true);
      assert.equal(sent.body.includes('ITEM-2026-001'), false);
      assert.equal(sent.body.includes('secret=xyz'), false);
      assert.deepEqual(parsed.metrics, [
        { stage: 'ttfb', durationMs: 55.4 },
        { stage: 'js_ready', durationMs: 120.25 },
        { stage: 'fcp', durationMs: 240.6 },
        { stage: 'authz', durationMs: 180.2 },
        { stage: 'manifest', durationMs: 120 },
        { stage: 'first_usable', durationMs: 650 },
        { stage: 'lcp', durationMs: 515.8 },
      ]);

      // Subsequent flush with no new metrics is a no-op
      assert.equal(flushWebRum(), false);
      assert.equal(harness.beaconCalls.length, 1);
    } finally {
      harness.restore();
    }
  });

  test('auto-flushes on visibilitychange (hidden) and pagehide, falls back to fetch with credentials omit, and returns false when no transport exists', async () => {
    const harness = installRumBrowserHarness({
      pathname: '/overview',
      sendBeaconResult: false,
      initialPerfNow: 80,
    });
    try {
      initWebRum({ endpoint: '/api/telemetry/rum' });
      harness.document.dispatchVisibility('hidden');
      await flushMicrotasks();

      assert.equal(harness.fetchCalls.length, 1);
      const firstFetch = harness.fetchCalls[0]!;
      assert.equal(firstFetch.url, '/api/telemetry/rum');
      assert.equal(firstFetch.init?.method, 'POST');
      assert.equal(firstFetch.init?.keepalive, true);
      assert.equal(firstFetch.init?.credentials, 'omit');
      const body1 = JSON.parse(String(firstFetch.init?.body)) as {
        route: string;
        metrics: Array<{ stage: string; durationMs: number }>;
      };
      assert.equal(body1.route, '/overview');
      assert.deepEqual(body1.metrics, [{ stage: 'js_ready', durationMs: 80 }]);

      // Record another stage and flush on pagehide
      assert.equal(recordRumStage('wasm_init', 215), true);
      harness.window.dispatchEvent('pagehide');
      await flushMicrotasks();

      assert.equal(harness.fetchCalls.length, 2);
      const body2 = JSON.parse(String(harness.fetchCalls[1]!.init?.body)) as {
        metrics: Array<{ stage: string; durationMs: number }>;
      };
      assert.deepEqual(body2.metrics, [{ stage: 'wasm_init', durationMs: 215 }]);
    } finally {
      harness.restore();
    }

    // When neither sendBeacon nor fetch exists, flushWebRum returns false safely
    const noTransport = installRumBrowserHarness({
      pathname: '/overview',
      sendBeaconResult: 'missing',
      fetchMissing: true,
    });
    try {
      initWebRum({ endpoint: '/api/telemetry/rum' });
      assert.equal(flushWebRum(), false);
    } finally {
      noTransport.restore();
    }
  });
});
