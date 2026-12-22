import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CHUNK_RELOAD_GUARD_STORAGE_KEY,
  CHUNK_RELOAD_GUARD_TTL_MS,
  ErrorBoundary,
  ErrorFallback,
  createRootErrorHandlers,
  clearChunkReloadGuard,
  getErrorFallbackCopy,
  handleVitePreloadError,
  installHealthyBootGuardReset,
  installVitePreloadErrorRecovery,
  isChunkLoadError,
  readChunkReloadGuard,
  resolveErrorBoundaryLocale,
  shouldAutoReloadForChunkError,
  type ChunkReloadGuardStorage,
} from '../src/index.ts';
import {
  MemoryStorage,
  collectText,
  findByAttr,
  installMinimalDom,
  type MinimalDom,
} from './dom-harness.ts';

function stringifyLogArgs(args: readonly unknown[]): string {
  const seen = new WeakSet<object>();
  const normalize = (value: unknown): unknown => {
    if (value instanceof Error) {
      return { name: value.name, message: value.message, stack: value.stack };
    }
    if (Array.isArray(value)) {
      return value.map(normalize);
    }
    if (value !== null && typeof value === 'object') {
      if (seen.has(value)) return '[circular]';
      seen.add(value);
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        out[key] = normalize(entry);
      }
      return out;
    }
    return value;
  };
  return JSON.stringify(args.map(normalize));
}

function createFakeEventTarget() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    addEventListener(type: string, fn: (event: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(event: { type: string; [key: string]: unknown }) {
      for (const fn of Array.from(listeners.get(event.type) ?? [])) {
        fn(event);
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('Problem 1: Root/route ErrorBoundary and vite:preloadError recovery', () => {
  const cleanups: Array<() => void> = [];
  let activeDom: MinimalDom | null = null;

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    activeDom?.cleanup();
    activeDom = null;
  });

  test('isChunkLoadError matches stale chunk/dynamic-import failures and rejects ordinary runtime errors', () => {
    const chunkErrors: unknown[] = [
      new Error('Failed to fetch dynamically imported module: https://example.test/assets/Page-old.js'),
      new Error('error loading dynamically imported module: https://example.test/assets/Page-old.js'),
      new Error('Importing a module script failed.'),
      new Error('Loading chunk 42 failed. (missing: https://example.test/assets/42-abc.js)'),
      Object.assign(new Error('boom'), { name: 'ChunkLoadError' }),
      new Error('Loading CSS chunk 17 failed.'),
      new Error('CSS chunk load failed'),
      new Error('Unable to preload CSS for /assets/page-123.css'),
      new Error('outer wrapper', {
        cause: new Error('Failed to fetch dynamically imported module: /assets/Lazy-1.js'),
      }),
      'Importing a module script failed.',
    ];
    for (const error of chunkErrors) {
      assert.equal(isChunkLoadError(error), true, `Expected chunk error: ${String(error)}`);
    }

    const nonChunkErrors: unknown[] = [
      new Error('Cannot read properties of undefined (reading map)'),
      new TypeError('Boom'),
      new Error('Failed to fetch /api/users'),
      new Error('Network request failed'),
      null,
      undefined,
      42,
      {},
      'plain string error',
    ];
    for (const error of nonChunkErrors) {
      assert.equal(isChunkLoadError(error), false, `Expected non-chunk error: ${String(error)}`);
    }
  });

  test('single-shot reload guard allows exactly one reload per TTL and clears cleanly', () => {
    const storage = new MemoryStorage();
    const now = 1_000_000;

    assert.equal(shouldAutoReloadForChunkError({ storage, nowMs: now }), true);
    assert.ok(readChunkReloadGuard({ storage, nowMs: now }));
    assert.equal(shouldAutoReloadForChunkError({ storage, nowMs: now + 100 }), false);
    assert.equal(shouldAutoReloadForChunkError({ storage, nowMs: now + 500 }), false);

    assert.equal(
      shouldAutoReloadForChunkError({ storage, nowMs: now + CHUNK_RELOAD_GUARD_TTL_MS + 1 }),
      true,
      'Expired marker must permit a new single-shot reload',
    );

    clearChunkReloadGuard(storage);
    assert.equal(readChunkReloadGuard({ storage, nowMs: now + CHUNK_RELOAD_GUARD_TTL_MS + 2 }), null);
    assert.equal(
      shouldAutoReloadForChunkError({ storage, nowMs: now + CHUNK_RELOAD_GUARD_TTL_MS + 2 }),
      true,
    );
  });

  test('reload guard fails safe when sessionStorage throws or is unavailable', () => {
    const throwingStorage: ChunkReloadGuardStorage = {
      getItem() {
        throw new Error('SecurityError: storage disabled');
      },
      setItem() {
        throw new Error('SecurityError: storage disabled');
      },
      removeItem() {
        throw new Error('SecurityError: storage disabled');
      },
    };

    assert.equal(shouldAutoReloadForChunkError({ storage: throwingStorage, nowMs: 1 }), false);
    assert.equal(shouldAutoReloadForChunkError({ storage: null, nowMs: 1 }), false);
    assert.doesNotThrow(() => clearChunkReloadGuard(throwingStorage));
    assert.equal(readChunkReloadGuard({ storage: throwingStorage, nowMs: 1 }), null);

    let reloadCalls = 0;
    let preventDefaultCalls = 0;
    const result = handleVitePreloadError(
      {
        payload: new Error('Failed to fetch dynamically imported module: /assets/x.js'),
        preventDefault() {
          preventDefaultCalls += 1;
        },
      },
      {
        storage: throwingStorage,
        reload() {
          reloadCalls += 1;
        },
        nowMs: () => 1,
      },
    );
    assert.equal(result, 'ignored');
    assert.equal(reloadCalls, 0);
    assert.equal(preventDefaultCalls, 0);
  });

  test('vite:preloadError listener reloads once on first stale chunk and does not loop on second hit', () => {
    const storage = new MemoryStorage();
    const target = createFakeEventTarget();
    let reloadCalls = 0;
    const cleanup = installVitePreloadErrorRecovery({
      target,
      storage,
      reload: () => {
        reloadCalls += 1;
      },
      nowMs: () => 2_000,
    });
    cleanups.push(cleanup);

    const first = {
      type: 'vite:preloadError',
      payload: new Error('Failed to fetch dynamically imported module: /assets/Page-old.js'),
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    target.dispatch(first);
    assert.equal(first.defaultPrevented, true, 'First stale chunk hit must preventDefault before reload');
    assert.equal(reloadCalls, 1);

    const second = {
      type: 'vite:preloadError',
      payload: new Error('Failed to fetch dynamically imported module: /assets/Page-old.js'),
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    target.dispatch(second);
    assert.equal(
      second.defaultPrevented,
      false,
      'Second hit must fall through to ErrorBoundary instead of calling preventDefault',
    );
    assert.equal(reloadCalls, 1, 'Second hit within guard TTL must not reload again');

    const nonChunk = {
      type: 'vite:preloadError',
      payload: new Error('Some unrelated failure'),
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    target.dispatch(nonChunk);
    assert.equal(reloadCalls, 1);
    assert.equal(nonChunk.defaultPrevented, false);

    cleanup();
    assert.equal(target.listenerCount('vite:preloadError'), 0);
  });

  test('healthy boot clears the single-shot guard after stable load', () => {
    const storage = new MemoryStorage();
    assert.equal(shouldAutoReloadForChunkError({ storage, nowMs: 5_000 }), true);
    assert.ok(storage.getItem(CHUNK_RELOAD_GUARD_STORAGE_KEY));

    const target = createFakeEventTarget();
    const cleanup = installHealthyBootGuardReset({ target, storage, resetDelayMs: 0 });
    cleanups.push(cleanup);
    assert.equal(target.listenerCount('load'), 1);
    target.dispatch({ type: 'load' });

    assert.equal(storage.getItem(CHUNK_RELOAD_GUARD_STORAGE_KEY), null);
    assert.equal(
      shouldAutoReloadForChunkError({ storage, nowMs: 6_000 }),
      true,
      'After healthy boot reset, a future release error can reload once again',
    );
  });

  test('ErrorBoundary root catches render crash with friendly copy and leaks no raw stack or details to DOM', async () => {
    activeDom = installMinimalDom({ lang: 'en' });
    const dom = activeDom;
    const root: Root = createRoot(
      dom.rootContainer as unknown as Element,
      createRootErrorHandlers(),
    );
    cleanups.push(() => act(() => root.unmount()));

    const originalConsoleError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    cleanups.push(() => {
      console.error = originalConsoleError;
    });

    const secretMessage = 'SECRET_TOKEN_abc123 internal-db-host';
    const thrown = new Error(secretMessage);
    thrown.stack = `Error: ${secretMessage}\n    at SecretComponent (https://internal.example/secret-file.ts:42:7)`;

    function Crash(): React.ReactElement {
      throw thrown;
    }

    await act(async () => {
      root.render(
        React.createElement(ErrorBoundary, {
          variant: 'root',
          defaultLocale: 'en',
          children: React.createElement(Crash),
        }),
      );
      await flush();
    });

    const text = collectText(dom.rootContainer);
    assert.match(text, /Something went wrong/);
    assert.match(text, /The app could not load properly/);
    assert.doesNotMatch(text, /SECRET_TOKEN_abc123/);
    assert.doesNotMatch(text, /secret-file\.ts/);
    assert.doesNotMatch(text, /at SecretComponent/);
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'error-boundary-reload').length, 1);
    assert.equal(
      findByAttr(dom.rootContainer, 'data-testid', 'error-boundary-retry').length,
      0,
      'Root boot crash exposes manual Reload; Retry is route-level only',
    );

    const structuredLogs = logged.filter(
      (args) => typeof args[0] === 'string' && args[0].includes('[bi-shell]'),
    );
    assert.equal(structuredLogs.length, 1);
    assert.equal(
      logged.length,
      1,
      'Only the sanitized ErrorBoundary structured log may reach console.error',
    );
    const payload = structuredLogs[0]![1] as Record<string, unknown>;
    assert.equal(payload.variant, 'root');
    assert.equal(payload.chunkLoadError, false);
    assert.equal(payload.name, 'Error');
    assert.equal('stack' in payload, false);
    assert.equal('componentStack' in payload, false);
    assert.equal('message' in payload, false, 'Raw error.message must never be logged');
    assert.equal('code' in payload, false, 'Arbitrary error codes must never be logged');
    const serializedAllLogs = stringifyLogArgs(logged);
    assert.equal(serializedAllLogs.includes('SECRET_TOKEN_abc123'), false);
    assert.equal(serializedAllLogs.includes('internal-db-host'), false);
    assert.equal(serializedAllLogs.includes('secret-file.ts'), false);
    assert.equal(
      serializedAllLogs.includes('at SecretComponent'),
      false,
      'React default raw caught-error logging must be suppressed',
    );
  });

  test('createRootErrorHandlers suppresses raw caught logs and sanitizes uncaught/recoverable logs', () => {
    const originalConsoleError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    cleanups.push(() => {
      console.error = originalConsoleError;
    });

    const handlers = createRootErrorHandlers();
    handlers.onCaughtError(new Error('SECRET_CAUGHT_TOKEN stack at secret'));
    assert.equal(logged.length, 0, 'Caught errors are logged only by ErrorBoundary.componentDidCatch');

    handlers.onUncaughtError(new Error('SECRET_UNCAUGHT_TOKEN internal-host'));
    handlers.onRecoverableError(new Error('SECRET_RECOVERABLE_TOKEN'));

    assert.equal(logged.length, 2);
    const payloads = logged.map((args) => args[1] as Record<string, unknown>);
    assert.equal(payloads[0]!.variant, 'uncaught');
    assert.equal(payloads[0]!.source, 'uncaught');
    assert.equal(payloads[1]!.source, 'recoverable');
    for (const payload of payloads) {
      assert.equal('message' in payload, false);
      assert.equal('stack' in payload, false);
    }
    const serialized = stringifyLogArgs(logged);
    assert.equal(serialized.includes('SECRET_CAUGHT_TOKEN'), false);
    assert.equal(serialized.includes('SECRET_UNCAUGHT_TOKEN'), false);
    assert.equal(serialized.includes('SECRET_RECOVERABLE_TOKEN'), false);
    assert.equal(serialized.includes('internal-host'), false);
  });

  test('route ErrorBoundary Retry resets boundary state and renders recovered content', async () => {
    activeDom = installMinimalDom();
    const dom = activeDom;
    const root: Root = createRoot(dom.rootContainer as unknown as Element);
    cleanups.push(() => act(() => root.unmount()));

    const originalConsoleError = console.error;
    console.error = () => {};
    cleanups.push(() => {
      console.error = originalConsoleError;
    });

    let shouldThrow = true;
    function FlakyView(): React.ReactElement {
      if (shouldThrow) {
        throw new Error('transient route failure');
      }
      return React.createElement('div', { 'data-testid': 'route-recovered' }, 'Recovered');
    }

    await act(async () => {
      root.render(
        React.createElement(ErrorBoundary, {
          variant: 'route',
          locale: 'en',
          children: React.createElement(FlakyView),
        }),
      );
      await flush();
    });

    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'error-boundary-fallback').length, 1);
    const retryBtn = findByAttr(dom.rootContainer, 'data-testid', 'error-boundary-retry')[0];
    assert.ok(retryBtn, 'Route runtime error must provide a Retry button');

    shouldThrow = false;
    await act(async () => {
      retryBtn.dispatchEvent({ type: 'click', bubbles: true });
      await flush();
    });

    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'route-recovered').length, 1);
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'error-boundary-fallback').length, 0);
  });

  test('route ErrorBoundary resets on resetKey change (navigation away from broken route)', async () => {
    activeDom = installMinimalDom();
    const dom = activeDom;
    const root: Root = createRoot(dom.rootContainer as unknown as Element);
    cleanups.push(() => act(() => root.unmount()));

    const originalConsoleError = console.error;
    console.error = () => {};
    cleanups.push(() => {
      console.error = originalConsoleError;
    });

    let mode: 'broken' | 'healthy' = 'broken';
    function RouteContent(): React.ReactElement {
      if (mode === 'broken') {
        throw new Error('broken route');
      }
      return React.createElement('div', { 'data-testid': 'healthy-route' }, 'Healthy route');
    }

    const renderAt = async (resetKey: string) => {
      await act(async () => {
        root.render(
          React.createElement(ErrorBoundary, {
            variant: 'route',
            locale: 'zh',
            resetKey,
            children: React.createElement(RouteContent),
          }),
        );
        await flush();
      });
    };

    await renderAt('route-a');
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'error-boundary-fallback').length, 1);
    assert.match(collectText(dom.rootContainer), /页面遇到了一点问题/);

    mode = 'healthy';
    await renderAt('route-b');
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'healthy-route').length, 1);
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'error-boundary-fallback').length, 0);
  });

  test('chunk-load error renders bilingual chunk-specific recovery UI and only auto-reloads once', async () => {
    activeDom = installMinimalDom();
    const dom = activeDom;
    const root: Root = createRoot(dom.rootContainer as unknown as Element);
    cleanups.push(() => act(() => root.unmount()));

    const originalConsoleError = console.error;
    console.error = () => {};
    cleanups.push(() => {
      console.error = originalConsoleError;
    });

    let reloadCalls = 0;
    const storage = new MemoryStorage();
    function ChunkCrash(): React.ReactElement {
      throw new Error('Failed to fetch dynamically imported module: /assets/LazyPage-old.js');
    }

    const renderCrash = async (key: string) => {
      await act(async () => {
        root.render(
          React.createElement(ErrorBoundary, {
            key,
            variant: 'route',
            locale: 'zh',
            storage,
            reloadPage: () => {
              reloadCalls += 1;
            },
            children: React.createElement(ChunkCrash),
          }),
        );
        await flush();
      });
    };

    await renderCrash('first');
    assert.equal(reloadCalls, 1, 'First chunk failure with fresh guard auto-reloads once');
    assert.ok(storage.getItem(CHUNK_RELOAD_GUARD_STORAGE_KEY));

    await renderCrash('second');
    assert.equal(reloadCalls, 1, 'Second chunk failure within TTL must not reload loop');
    const text = collectText(dom.rootContainer);
    assert.match(text, /页面资源已更新/);
    assert.match(text, /应用已发布新版本/);
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'error-boundary-reload').length, 1);
    assert.equal(
      findByAttr(dom.rootContainer, 'data-testid', 'error-boundary-retry').length,
      0,
      'Chunk errors fall through to the manual Reload fallback, not Retry',
    );
  });

  test('ErrorFallback supports bilingual zh/en copy and chunk-specific messaging', () => {
    const zhChunk = renderToStaticMarkup(
      React.createElement(ErrorFallback, {
        locale: 'zh',
        isChunkLoadError: true,
        onReload: () => {},
      }),
    );
    assert.match(zhChunk, /页面资源已更新/);
    assert.match(zhChunk, /应用已发布新版本/);
    assert.match(zhChunk, /刷新页面/);
    assert.match(zhChunk, /data-error-kind="chunk"/);
    assert.doesNotMatch(zhChunk, /重试/);

    const enChunk = renderToStaticMarkup(
      React.createElement(ErrorFallback, {
        locale: 'en',
        isChunkLoadError: true,
        onReload: () => {},
      }),
    );
    assert.match(enChunk, /A new version is available/);
    assert.match(enChunk, /The app has been updated/);
    assert.match(enChunk, /Reload page/);
    assert.doesNotMatch(enChunk, /Retry/);

    const zhRoute = renderToStaticMarkup(
      React.createElement(ErrorFallback, {
        locale: 'zh',
        variant: 'route',
        onReload: () => {},
        onRetry: () => {},
      }),
    );
    assert.match(zhRoute, /页面遇到了一点问题/);
    assert.match(zhRoute, /刷新页面/);
    assert.match(zhRoute, /重试/);
    assert.match(zhRoute, /data-error-kind="runtime"/);

    const enRoute = renderToStaticMarkup(
      React.createElement(ErrorFallback, {
        locale: 'en',
        variant: 'route',
        onReload: () => {},
        onRetry: () => {},
      }),
    );
    assert.match(enRoute, /Something went wrong/);
    assert.match(enRoute, /Reload page/);
    assert.match(enRoute, /Retry/);

    const zhRoot = renderToStaticMarkup(
      React.createElement(ErrorFallback, {
        locale: 'zh',
        variant: 'root',
        onReload: () => {},
      }),
    );
    assert.match(zhRoot, /应用遇到了一点问题/);
    assert.equal(zhRoot.includes('data-testid="error-boundary-retry"'), false);

    assert.notDeepEqual(
      getErrorFallbackCopy('zh', true, 'route'),
      getErrorFallbackCopy('zh', false, 'route'),
      'Chunk recovery copy must differ from generic runtime crash copy',
    );
  });

  test('resolveErrorBoundaryLocale respects explicit, stored, document lang, navigator, and safe fallbacks', () => {
    const storage = new MemoryStorage();
    storage.setItem('acme_ops:locale', 'en');
    assert.equal(
      resolveErrorBoundaryLocale({
        locale: 'zh',
        storagePrefix: 'acme_ops',
        storage,
      }),
      'zh',
      'Explicit locale wins',
    );
    assert.equal(
      resolveErrorBoundaryLocale({
        storagePrefix: 'acme_ops',
        storage,
        document: { documentElement: { lang: 'zh-CN' } },
        navigator: { language: 'zh-CN' },
      }),
      'en',
      'Stored active locale is preferred over document/navigator',
    );
    assert.equal(
      resolveErrorBoundaryLocale({
        storage: new MemoryStorage(),
        storagePrefix: 'acme_ops',
        document: { documentElement: { lang: 'zh-CN' } },
        navigator: { language: 'en-US' },
      }),
      'zh',
      'Document html lang is used when storage is empty',
    );
    assert.equal(
      resolveErrorBoundaryLocale({
        storage: new MemoryStorage(),
        document: { documentElement: { lang: '' } },
        navigator: { language: 'en-US', languages: ['en-US', 'zh-CN'] },
      }),
      'en',
      'Browser navigator language is the safe fallback',
    );
    assert.equal(
      resolveErrorBoundaryLocale({
        storage: {
          getItem() {
            throw new Error('blocked');
          },
        },
        storagePrefix: 'acme_ops',
        document: null,
        navigator: null,
        defaultLocale: 'en',
      }),
      'en',
      'Unknown/no hints fall back to brand defaultLocale',
    );
  });
});
