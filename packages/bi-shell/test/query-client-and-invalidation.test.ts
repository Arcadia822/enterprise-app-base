import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  AppQueryProvider,
  MUTATION_INVALIDATIONS,
  QueryHttpError,
  compactInvalidationKeys,
  createShellQueryClient,
  extractHttpStatus,
  fetchPlatformJson,
  getMutationInvalidationKeys,
  invalidateForMutation,
  isAbortError,
  normalizeAbortError,
  platformQueryKeys,
  resolvePlatformUrl,
  shouldRetryPlatformQuery,
  useInvalidatingMutation,
  usePlatformQuery,
  type PlatformMutationKind,
  type ShellQueryRuntime,
} from '../src/query/index.ts';
import * as AppShellQueryModule from '../../app-shell/src/query.ts';
import { collectText, installMinimalDom } from './dom-harness.ts';

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

describe('TanStack Query server-state layer (@local-bi/bi-shell/query)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function mountWithDom(element: React.ReactElement): {
    readonly root: Root;
    readonly dom: ReturnType<typeof installMinimalDom>;
    readonly rerender: (next: React.ReactElement) => Promise<void>;
  } {
    const dom = installMinimalDom();
    const root = createRoot(dom.rootContainer as unknown as Element);
    cleanups.push(async () => {
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    });

    const rerender = async (next: React.ReactElement) => {
      await act(async () => {
        root.render(next);
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };

    void act(() => {
      root.render(element);
    });

    return { root, dom, rerender };
  }

  test('disables query retries on deterministic 4xx (400/401/403/404/409/422) and AbortError while allowing bounded 408/429/5xx retries', async () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      assert.equal(
        shouldRetryPlatformQuery(0, new QueryHttpError({ status })),
        false,
        `QueryHttpError(${status}) must not retry`,
      );
      assert.equal(
        shouldRetryPlatformQuery(0, Object.assign(new Error('fail'), { status })),
        false,
        `Error with .status=${status} must not retry`,
      );
      assert.equal(
        shouldRetryPlatformQuery(0, { statusCode: status }),
        false,
        `Object with .statusCode=${status} must not retry`,
      );
      assert.equal(
        shouldRetryPlatformQuery(0, { response: { status } }),
        false,
        `Object with .response.status=${status} must not retry`,
      );
      assert.equal(
        shouldRetryPlatformQuery(0, new Error(`Permissions fetch failed: HTTP ${status}`)),
        false,
        `Prefixed Error with HTTP ${status} must not retry`,
      );
      assert.equal(
        shouldRetryPlatformQuery(0, new Error(`failed with HTTP/1.1 ${status}`)),
        false,
        `HTTP/1.1 ${status} message must not retry`,
      );
      assert.equal(extractHttpStatus(new QueryHttpError({ status })), status);
    }

    const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const domAbortErr = new DOMException('Request aborted', 'AbortError');
    const codeAbortErr = Object.assign(new Error('Cancelled'), { code: 'ABORT_ERR' });
    const wrappedAbortErr = new Error('Outer failure', { cause: abortErr });
    const normalizedStringAbort = normalizeAbortError('logout');
    const normalizedPlainErrorAbort = normalizeAbortError(new Error('Session revoked'));
    for (const err of [
      abortErr,
      domAbortErr,
      codeAbortErr,
      wrappedAbortErr,
      normalizedStringAbort,
      normalizedPlainErrorAbort,
    ]) {
      assert.equal(isAbortError(err), true);
      assert.equal(shouldRetryPlatformQuery(0, err), false);
    }

    // Transient 408, 429, 5xx, and network errors retry up to maxRetries
    assert.equal(shouldRetryPlatformQuery(0, new QueryHttpError({ status: 408 }), 2), true);
    assert.equal(shouldRetryPlatformQuery(0, new QueryHttpError({ status: 429 }), 2), true);
    assert.equal(shouldRetryPlatformQuery(0, new QueryHttpError({ status: 503 }), 2), true);
    assert.equal(shouldRetryPlatformQuery(1, new QueryHttpError({ status: 503 }), 2), true);
    assert.equal(shouldRetryPlatformQuery(2, new QueryHttpError({ status: 503 }), 2), false);
    assert.equal(shouldRetryPlatformQuery(0, new TypeError('Failed to fetch'), 1), true);
    assert.equal(shouldRetryPlatformQuery(1, new TypeError('Failed to fetch'), 1), false);

    // Live QueryClient execution: 400, 401, 403, 404, 422, AbortError execute queryFn strictly once
    const client = createShellQueryClient({ retryDelay: 0, maxRetries: 2 });
    cleanups.push(() => client.clear());

    for (const scenario of [
      { key: 'err-400', err: new QueryHttpError({ status: 400, code: 'BAD_REQUEST' }) },
      { key: 'err-401', err: new QueryHttpError({ status: 401, code: 'UNAUTHORIZED' }) },
      { key: 'err-403', err: new QueryHttpError({ status: 403, code: 'FORBIDDEN' }) },
      { key: 'err-404', err: new QueryHttpError({ status: 404, code: 'NOT_FOUND' }) },
      { key: 'err-422', err: new QueryHttpError({ status: 422, code: 'UNPROCESSABLE' }) },
      { key: 'err-abort', err: abortErr },
    ]) {
      let calls = 0;
      await assert.rejects(
        () =>
          client.fetchQuery({
            queryKey: ['test', scenario.key],
            queryFn: async () => {
              calls += 1;
              throw scenario.err;
            },
          }),
        (thrown: unknown) => thrown === scenario.err,
      );
      assert.equal(calls, 1, `${scenario.key} must not retry`);
    }

    // Abort during 503 error-body parsing must normalize to AbortError and never retry
    let bodyAbortCalls = 0;
    const bodyAbortController = new AbortController();
    await assert.rejects(
      () =>
        client.fetchQuery({
          queryKey: ['test', 'abort-during-503-body'],
          queryFn: () =>
            fetchPlatformJson(
              {
                getSessionAbortSignal: () => bodyAbortController.signal,
                fetchImpl: async () =>
                  ({
                    ok: false,
                    status: 503,
                    statusText: 'Service Unavailable',
                    headers: new Headers(),
                    json: async () => {
                      bodyAbortController.abort('logout');
                      throw new Error('stream closed');
                    },
                  }) as unknown as Response,
              },
              '/api/status',
            ).finally(() => {
              bodyAbortCalls += 1;
            }),
        }),
      (thrown: unknown) => isAbortError(thrown),
    );
    assert.equal(bodyAbortCalls, 1, 'abort during 503 error body parsing must not retry');

    // Transient 503 retries and recovers on attempt 2
    let transientCalls = 0;
    const recovered = await client.fetchQuery({
      queryKey: ['test', 'transient-503'],
      queryFn: async () => {
        transientCalls += 1;
        if (transientCalls === 1) {
          throw new QueryHttpError({ status: 503, message: 'Temporarily unavailable' });
        }
        return { ok: true, attempt: transientCalls };
      },
    });
    assert.deepEqual(recovered, { ok: true, attempt: 2 });
    assert.equal(transientCalls, 2);

    // Mutations default to retry: false
    assert.equal(client.getDefaultOptions().mutations?.retry, false);
  });

  test('MUTATION_INVALIDATIONS maps every control-plane mutation kind and compacts prefix-subsumed keys', async () => {
    const domainId = 'demo-domain';
    const expectedEntries: Record<PlatformMutationKind, readonly (readonly unknown[])[]> = {
      'permissions.updateConfig': [platformQueryKeys.permissions.all],
      'permissions.mutateRole': [platformQueryKeys.permissions.all],
      'permissions.mutateRule': [platformQueryKeys.permissions.all],
      'permissions.mutateAllowlist': [platformQueryKeys.permissions.all],
      'permissions.assignUserRoles': [platformQueryKeys.permissions.all],
      'orgDirectory.reconcile': [
        platformQueryKeys.orgDirectory.all,
        platformQueryKeys.permissions.all,
      ],
      'savedViews.upsert': [platformQueryKeys.savedViews.all],
      'savedViews.delete': [platformQueryKeys.savedViews.all],
      'savedViews.reorder': [platformQueryKeys.savedViews.all],
      'reports.mutateRoutine': [platformQueryKeys.reports.routines(domainId)],
      'reports.runRoutine': [
        platformQueryKeys.reports.routines(domainId),
        platformQueryKeys.reports.runs(domainId),
      ],
      'controlPlane.rollbackPointer': [platformQueryKeys.status.all],
    };

    const kinds = Object.keys(MUTATION_INVALIDATIONS) as PlatformMutationKind[];
    assert.equal(kinds.length, Object.keys(expectedEntries).length);
    assert.deepEqual(new Set(kinds), new Set(Object.keys(expectedEntries)));

    for (const kind of kinds) {
      assert.deepEqual(getMutationInvalidationKeys(kind, domainId), expectedEntries[kind]);
    }

    // Prefix compaction drops keys subsumed by a shorter matching prefix
    const compacted = compactInvalidationKeys([
      platformQueryKeys.permissions.effective(domainId, 'u-1'),
      platformQueryKeys.permissions.all,
      platformQueryKeys.permissions.adminConfig(domainId),
      platformQueryKeys.status.summary(),
      platformQueryKeys.status.summary(),
    ]);
    assert.deepEqual(compacted, [
      platformQueryKeys.permissions.all,
      platformQueryKeys.status.summary(),
    ]);

    // Allowlist key normalization omits undefined optional keys cleanly and stays prefix-compatible
    assert.deepEqual(
      platformQueryKeys.permissions.allowlist(domainId, { entryType: undefined }),
      platformQueryKeys.permissions.allowlist(domainId),
    );
    assert.deepEqual(
      platformQueryKeys.permissions.allowlist(domainId, { entryType: 'user', limit: 20 }),
      ['platform', 'permissions', 'allowlist', domainId, { entryType: 'user', limit: 20 }],
    );
    assert.deepEqual(platformQueryKeys.savedViews.list(domainId), [
      'platform',
      'saved-views',
      'list',
      domainId,
    ]);
    assert.deepEqual(platformQueryKeys.savedViews.list(domainId, 'team'), [
      'platform',
      'saved-views',
      'list',
      domainId,
      'team',
    ]);
    assert.deepEqual(platformQueryKeys.domain(domainId, 'orders', 'open'), [
      'domain',
      domainId,
      'orders',
      'open',
    ]);

    // invalidateForMutation marks matching queries stale and leaves unrelated keys fresh
    const client = createShellQueryClient({ staleTime: 60_000 });
    cleanups.push(() => client.clear());

    client.setQueryData(platformQueryKeys.reports.routines(domainId), [{ id: 'r1' }]);
    client.setQueryData(platformQueryKeys.reports.runs(domainId, 'r1'), [{ id: 'run1' }]);
    client.setQueryData(platformQueryKeys.status.summary(), { ok: true });

    await invalidateForMutation(client, 'reports.runRoutine', domainId);

    assert.equal(
      client.getQueryState(platformQueryKeys.reports.routines(domainId))?.isInvalidated,
      true,
    );
    assert.equal(
      client.getQueryState(platformQueryKeys.reports.runs(domainId, 'r1'))?.isInvalidated,
      true,
    );
    assert.equal(
      client.getQueryState(platformQueryKeys.status.summary())?.isInvalidated,
      false,
    );
  });

  test('useInvalidatingMutation syncs policyRevision before invalidation and drops late completions after purge/user-switch', async () => {
    const queryClient = createShellQueryClient({ staleTime: 60_000, retryDelay: 0 });
    cleanups.push(() => queryClient.clear());

    const events: string[] = [];
    const purgeHooks = new Set<() => Promise<void> | void>();
    let permFetches = 0;
    let orgFetches = 0;
    let statusFetches = 0;

    const runtime: ShellQueryRuntime = {
      plugin: { domainId: 'demo' },
      user: { userId: 'u-admin' },
      registerCachePurgeHook: (hook) => {
        purgeHooks.add(hook);
        return () => purgeHooks.delete(hook);
      },
      syncPolicyRevision: (permHash, policyRevision) => {
        events.push(`sync:${permHash}:${policyRevision}`);
      },
      fetchProtected: async (input) => {
        const url = String(input);
        if (url === '/api/permissions/effective') {
          permFetches += 1;
          events.push(`fetch:perm:${permFetches}`);
          return jsonResponse({
            allowedPages: permFetches === 1 ? ['overview'] : ['overview', 'admin'],
          });
        }
        if (url === '/api/org/directory') {
          orgFetches += 1;
          events.push(`fetch:org:${orgFetches}`);
          return jsonResponse({ count: orgFetches });
        }
        if (url === '/api/status') {
          statusFetches += 1;
          events.push(`fetch:status:${statusFetches}`);
          return jsonResponse({ healthy: true });
        }
        return jsonResponse({ ok: false, code: 'NOT_FOUND' }, 404);
      },
    };

    let triggerReconcile: (() => Promise<unknown>) | null = null;
    let triggerLateMutation: (() => Promise<unknown>) | null = null;
    let resolveLateMutation:
      | ((val: { ok: boolean; permHash: string; policyRevision: number }) => void)
      | null = null;
    let onSuccessSawUpdated = false;
    let lateOnSuccessCalled = false;

    function Harness() {
      const permQ = usePlatformQuery<{ allowedPages: string[] }>({
        queryKey: platformQueryKeys.permissions.effective('demo', 'u-admin'),
        path: '/api/permissions/effective',
      });
      const orgQ = usePlatformQuery<{ count: number }>({
        queryKey: platformQueryKeys.orgDirectory.snapshot('demo'),
        path: '/api/org/directory',
      });
      const statusQ = usePlatformQuery<{ healthy: boolean }>({
        queryKey: platformQueryKeys.status.summary(),
        path: '/api/status',
      });
      const reconcile = useInvalidatingMutation<
        { ok: boolean; permHash: string; policyRevision: number },
        Error,
        void,
        { token: string }
      >({
        mutationKind: 'orgDirectory.reconcile',
        invalidateKeys: [platformQueryKeys.domain('demo', 'custom-org-summary')],
        onMutate: () => ({ token: 'ctx-ok' }),
        mutationFn: async () => {
          events.push('mutate:reconcile');
          return { ok: true, permHash: 'hash-rev-3', policyRevision: 3 };
        },
        onSuccess: (_data, _vars, ctx) => {
          assert.deepEqual(ctx, { token: 'ctx-ok' }, 'caller onMutate context must remain unmodified');
          events.push('userOnSuccess');
          onSuccessSawUpdated = permFetches >= 2 && orgFetches >= 2;
        },
      });
      const lateMutation = useInvalidatingMutation<
        { ok: boolean; permHash: string; policyRevision: number },
        Error,
        void
      >({
        mutationKind: 'permissions.updateConfig',
        mutationFn: () =>
          new Promise((resolve) => {
            resolveLateMutation = resolve;
          }),
        onSuccess: () => {
          lateOnSuccessCalled = true;
        },
      });
      triggerReconcile = () => reconcile.mutateAsync();
      triggerLateMutation = () => lateMutation.mutateAsync();

      return React.createElement(
        'div',
        null,
        `perm:${permQ.data?.allowedPages.join(',') ?? 'loading'}|org:${orgQ.data?.count ?? 'loading'}|status:${statusQ.data?.healthy ? 'ok' : 'loading'}`,
      );
    }

    queryClient.setQueryData(platformQueryKeys.domain('demo', 'custom-org-summary'), {
      stale: false,
    });

    const { dom } = mountWithDom(
      React.createElement(AppQueryProvider, { runtime, queryClient }, React.createElement(Harness)),
    );
    await act(async () => {
      await flushMicrotasks();
    });

    assert.equal(collectText(dom.rootContainer), 'perm:overview|org:1|status:ok');
    assert.equal(permFetches, 1);
    assert.equal(orgFetches, 1);
    assert.equal(statusFetches, 1);

    await act(async () => {
      await triggerReconcile!();
      await flushMicrotasks();
    });

    assert.equal(collectText(dom.rootContainer), 'perm:overview,admin|org:2|status:ok');
    assert.equal(permFetches, 2);
    assert.equal(orgFetches, 2);
    assert.equal(statusFetches, 1, 'unrelated status query must not be invalidated');
    assert.equal(
      queryClient.getQueryState(platformQueryKeys.domain('demo', 'custom-org-summary'))
        ?.isInvalidated,
      true,
      'extra invalidateKeys must also be invalidated',
    );
    assert.equal(onSuccessSawUpdated, true, 'awaitInvalidation should settle before user onSuccess');

    const syncIdx = events.indexOf('sync:hash-rev-3:3');
    const secondPermIdx = events.indexOf('fetch:perm:2');
    const userOnSuccessIdx = events.indexOf('userOnSuccess');
    assert.ok(syncIdx > -1, 'syncPolicyRevision must be called');
    assert.ok(syncIdx < secondPermIdx, 'syncPolicyRevision must run before invalidated refetches');
    assert.ok(secondPermIdx < userOnSuccessIdx, 'invalidations must finish before user onSuccess');

    // Start a mutation, trigger logout cache purge before it resolves, then resolve late:
    // MUST NOT sync stale policyRevision, MUST NOT invalidate, MUST NOT invoke stale onSuccess.
    let latePromise!: Promise<unknown>;
    await act(async () => {
      latePromise = triggerLateMutation!();
      await flushMicrotasks(2);
    });
    const [purgeHook] = Array.from(purgeHooks);
    await act(async () => {
      await purgeHook!();
      resolveLateMutation!({ ok: true, permHash: 'stale-hash-99', policyRevision: 99 });
      await latePromise;
      await flushMicrotasks();
    });
    assert.equal(
      events.includes('sync:stale-hash-99:99'),
      false,
      'late-resolving mutation after purge must not corrupt policyRevision baseline',
    );
    assert.equal(lateOnSuccessCalled, false, 'late-resolving mutation after purge must not run onSuccess');
  });

  test('logout & cross-tab registerCachePurgeHook scrubs mounted DOM immediately, and synchronous user-switch prevents cross-user render flash & self-cancellation', async () => {
    const queryClient = createShellQueryClient({ staleTime: 60_000, retryDelay: 0 });
    cleanups.push(() => queryClient.clear());

    const purgeHooks = new Set<() => Promise<void> | void>();
    let inFlightSignal: AbortSignal | null = null;
    let resolveInFlight: ((value: Response) => void) | null = null;
    const activeUserFetches: string[] = [];

    const makeRuntime = (userId: string | null): ShellQueryRuntime => ({
      plugin: { domainId: 'demo' },
      user: userId ? { userId } : null,
      registerCachePurgeHook: (hook) => {
        purgeHooks.add(hook);
        return () => {
          purgeHooks.delete(hook);
        };
      },
      fetchProtected: async (input, init) => {
        const url = String(input);
        if (url === '/api/slow-sensitive') {
          inFlightSignal = init?.signal ?? null;
          return new Promise<Response>((resolve) => {
            resolveInFlight = resolve;
          });
        }
        if (url === '/api/org/directory') {
          activeUserFetches.push(`org:${userId ?? 'anon'}`);
          return jsonResponse({ org: `org-for-${userId ?? 'anon'}` });
        }
        return jsonResponse({ secret: `data-for-${userId ?? 'anon'}` });
      },
    });

    const sensitiveKey = platformQueryKeys.permissions.effective('demo', 'user-a');
    const unscopedOrgKey = platformQueryKeys.orgDirectory.snapshot('demo');
    const slowKey = platformQueryKeys.savedViews.list('demo');

    const observedOrgRendersByUser: Array<{ readonly user: string | null; readonly org: string }> = [];

    function Consumer({
      labelUser,
      fetchSlow,
    }: {
      readonly labelUser: string | null;
      readonly fetchSlow: boolean;
    }) {
      const sensitiveQ = usePlatformQuery<{ secret: string }>({
        queryKey: sensitiveKey,
        path: '/api/permissions/effective',
      });
      const orgQ = usePlatformQuery<{ org: string }>({
        queryKey: unscopedOrgKey,
        path: '/api/org/directory',
      });
      usePlatformQuery({
        queryKey: slowKey,
        path: '/api/slow-sensitive',
        enabled: fetchSlow,
      });
      observedOrgRendersByUser.push({ user: labelUser, org: orgQ.data?.org ?? 'empty' });
      return React.createElement(
        'div',
        null,
        `${sensitiveQ.data?.secret ?? 'empty'}|${orgQ.data?.org ?? 'empty'}`,
      );
    }

    const { dom, rerender } = mountWithDom(
      React.createElement(
        AppQueryProvider,
        { runtime: makeRuntime('user-a'), queryClient },
        React.createElement(Consumer, { labelUser: 'user-a', fetchSlow: true }),
      ),
    );
    await act(async () => {
      await flushMicrotasks();
    });

    assert.equal(purgeHooks.size, 1, 'AppQueryProvider must register a cache purge hook');
    assert.equal(collectText(dom.rootContainer), 'data-for-user-a|org-for-user-a');
    assert.deepEqual(queryClient.getQueryData(sensitiveKey), { secret: 'data-for-user-a' });
    assert.ok(inFlightSignal, 'slow in-flight query should have started with AbortSignal');
    assert.equal((inFlightSignal as AbortSignal).aborted, false);

    // 1. Simulate logout / cross-tab purge while Consumer is STILL MOUNTED and backend
    //    cookie has NOT yet been revoked (sessionBlocked remains false):
    //    Mounted DOM must drop sensitive data immediately, in-flight query must abort,
    //    and purged gate must prevent ANY post-purge refetch storm or cache re-population!
    const fetchesBeforePurge = activeUserFetches.length;
    const [registeredHook] = Array.from(purgeHooks);
    let purgePromise!: Promise<void> | void;
    await act(async () => {
      purgePromise = registeredHook!();
      assert.equal(queryClient.getQueryData(sensitiveKey), undefined);
      assert.equal(queryClient.getQueryCache().getAll().length, 0);
      assert.equal(
        (inFlightSignal as AbortSignal).aborted,
        true,
        'in-flight query AbortSignal must be aborted synchronously on purge',
      );
      resolveInFlight?.(jsonResponse({ leaked: true }));
      await purgePromise;
      await flushMicrotasks();
    });

    assert.equal(
      collectText(dom.rootContainer),
      'empty|empty',
      'mounted DOM must scrub purged sensitive data immediately without waiting for unmount',
    );
    assert.equal(
      activeUserFetches.length,
      fetchesBeforePurge,
      'purged state must suppress post-purge refetch storms on still-mounted queries',
    );
    assert.equal(queryClient.getQueryData(sensitiveKey), undefined);
    assert.equal(queryClient.getQueryData(unscopedOrgKey), undefined);
    assert.equal(queryClient.getQueryData(slowKey), undefined);

    // 2. Active-consumer user-a -> user-b switch on a USER-UNSCOPED key (orgDirectory.snapshot):
    //    First transition through null -> user-a so user-a has populated cache, then switch directly to user-b.
    await rerender(
      React.createElement(
        AppQueryProvider,
        { runtime: makeRuntime(null), queryClient },
        React.createElement('div', null, 'signed-out'),
      ),
    );
    await rerender(
      React.createElement(
        AppQueryProvider,
        { runtime: makeRuntime('user-a'), queryClient },
        React.createElement(Consumer, { labelUser: 'user-a', fetchSlow: false }),
      ),
    );
    assert.equal(collectText(dom.rootContainer), 'data-for-user-a|org-for-user-a');

    observedOrgRendersByUser.length = 0;
    await rerender(
      React.createElement(
        AppQueryProvider,
        { runtime: makeRuntime('user-b'), queryClient },
        React.createElement(Consumer, { labelUser: 'user-b', fetchSlow: false }),
      ),
    );

    // Verify user-b NEVER rendered user-a's org data in ANY render pass
    assert.equal(
      observedOrgRendersByUser.some((r) => r.user === 'user-b' && r.org === 'org-for-user-a'),
      false,
      'user-b must NEVER observe user-a cached data during render on user-unscoped keys',
    );
    assert.equal(
      collectText(dom.rootContainer),
      'data-for-user-b|org-for-user-b',
      'user-b queries must complete cleanly without being self-cancelled',
    );

    // 3. Standalone bi:cache-purge event wipes cache, and queryClient prop defined -> undefined does not crash
    await rerender(
      React.createElement(
        AppQueryProvider,
        { runtime: makeRuntime('user-b'), queryClient },
        React.createElement('div', null, 'idle'),
      ),
    );
    queryClient.setQueryData(unscopedOrgKey, { org: 'cached-before-event' });
    await act(async () => {
      (dom.window as { dispatchEvent: (ev: Event) => boolean }).dispatchEvent(
        new Event('bi:cache-purge'),
      );
      await flushMicrotasks();
    });
    assert.equal(queryClient.getQueryData(unscopedOrgKey), undefined);

    // Transition queryClient prop from defined -> undefined safely
    await rerender(
      React.createElement(
        AppQueryProvider,
        { runtime: makeRuntime('user-b') },
        React.createElement('div', null, 'fallback-client-ok'),
      ),
    );
    assert.equal(collectText(dom.rootContainer), 'fallback-client-ok');
  });

  test('bi:policy-revision triggers zero-unmount SWR invalidation of permissions queries only', async () => {
    const queryClient = createShellQueryClient({ staleTime: 60_000, retryDelay: 0 });
    cleanups.push(() => queryClient.clear());

    let permFetchCount = 0;
    let statusFetchCount = 0;
    let resolveSecondPermFetch: ((res: Response) => void) | null = null;
    let mountCount = 0;
    let latestState: {
      readonly data?: { allowedPages: string[] };
      readonly isFetching: boolean;
    } = { isFetching: false };

    const runtime: ShellQueryRuntime = {
      plugin: { domainId: 'demo' },
      user: { userId: 'u-1' },
      fetchProtected: async (input) => {
        const url = String(input);
        if (url === '/api/permissions/effective') {
          permFetchCount += 1;
          if (permFetchCount === 1) {
            return jsonResponse({ allowedPages: ['overview'] });
          }
          return new Promise<Response>((resolve) => {
            resolveSecondPermFetch = resolve;
          });
        }
        if (url === '/api/status') {
          statusFetchCount += 1;
          return jsonResponse({ status: 'ok' });
        }
        return jsonResponse({}, 404);
      },
    };

    function StatefulPermissionView() {
      const [localDraft] = useState('unsaved-filter-state');
      useEffect(() => {
        mountCount += 1;
      }, []);

      const permQ = usePlatformQuery<{ allowedPages: string[] }>({
        queryKey: platformQueryKeys.permissions.effective('demo', 'u-1'),
        path: '/api/permissions/effective',
      });
      const statusQ = usePlatformQuery<{ status: string }>({
        queryKey: platformQueryKeys.status.summary(),
        path: '/api/status',
      });

      latestState = { data: permQ.data, isFetching: permQ.isFetching };

      return React.createElement(
        'div',
        null,
        `draft:${localDraft}|pages:${permQ.data?.allowedPages.join(',') ?? 'NONE'}|status:${statusQ.data?.status ?? 'NONE'}`,
      );
    }

    const { dom } = mountWithDom(
      React.createElement(
        AppQueryProvider,
        { runtime, queryClient },
        React.createElement(StatefulPermissionView),
      ),
    );
    await act(async () => {
      await flushMicrotasks();
    });

    assert.equal(mountCount, 1);
    assert.equal(permFetchCount, 1);
    assert.equal(statusFetchCount, 1);
    assert.equal(
      collectText(dom.rootContainer),
      'draft:unsaved-filter-state|pages:overview|status:ok',
    );

    // Fire bi:policy-revision -> background SWR refetch starts while previous data stays mounted
    await act(async () => {
      (dom.window as { dispatchEvent: (ev: Event) => boolean }).dispatchEvent(
        new CustomEvent('bi:policy-revision', {
          detail: { permHash: 'hash-2', policyRevision: 2 },
        }),
      );
      await flushMicrotasks();
    });

    assert.equal(mountCount, 1, 'view must NEVER unmount on bi:policy-revision');
    assert.equal(permFetchCount, 2, 'permissions query must refetch in background');
    assert.equal(statusFetchCount, 1, 'non-permission status query must not refetch');
    assert.equal(latestState.isFetching, true, 'permissions query should be refetching in background');
    assert.deepEqual(
      latestState.data,
      { allowedPages: ['overview'] },
      'stale permissions data must remain visible during SWR refetch (no resetQueries)',
    );
    assert.equal(
      collectText(dom.rootContainer),
      'draft:unsaved-filter-state|pages:overview|status:ok',
    );

    // Complete background refetch -> updates cleanly in place without remounting
    await act(async () => {
      resolveSecondPermFetch!(jsonResponse({ allowedPages: ['overview', 'reports'] }));
      await flushMicrotasks();
    });

    assert.equal(mountCount, 1, 'view must remain mounted after SWR refetch completes');
    assert.equal(latestState.isFetching, false);
    assert.equal(
      collectText(dom.rootContainer),
      'draft:unsaved-filter-state|pages:overview,reports|status:ok',
    );
  });

  test('fetchPlatformJson resolves URLs, handles 204/205/empty bodies, normalizes non-AbortError session aborts even with fetchProtected, and app-shell re-exports match', async () => {
    assert.equal(
      resolvePlatformUrl({ fetchProtected: fetch, apiBaseUrl: 'https://api.example.test' }, '/api/status'),
      '/api/status',
    );
    assert.equal(
      resolvePlatformUrl({ apiBaseUrl: 'https://api.example.test/' }, '/api/status'),
      'https://api.example.test/api/status',
    );
    assert.equal(
      resolvePlatformUrl({ apiBaseUrl: '/' }, '/api/status'),
      '/api/status',
    );
    assert.equal(
      resolvePlatformUrl({ apiBaseUrl: 'https://api.example.test' }, 'https://other.example.test/x'),
      'https://other.example.test/x',
    );

    // Error envelope parsing
    await assert.rejects(
      () =>
        fetchPlatformJson(
          {
            fetchImpl: async () =>
              jsonResponse({ ok: false, code: 'FORBIDDEN', message: 'Access denied' }, 403, 'Forbidden'),
          },
          '/api/admin/permissions',
        ),
      (err: unknown) => {
        assert.ok(err instanceof QueryHttpError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'FORBIDDEN');
        assert.equal(err.message, 'Access denied');
        return true;
      },
    );

    // 204, 205, and empty 200 (content-length: 0) all return undefined cleanly
    for (const res of [
      new Response(null, { status: 204 }),
      new Response(null, { status: 205 }),
      new Response('', { status: 200, headers: { 'content-length': '0' } }),
    ]) {
      const result = await fetchPlatformJson({ fetchImpl: async () => res }, '/api/empty');
      assert.equal(result, undefined);
    }

    // Pre-aborted session signal with plain string reason normalizes to AbortError
    // and short-circuits EVEN WHEN fetchProtected is provided
    const controller = new AbortController();
    controller.abort('logout');
    let fetchProtectedInvoked = false;
    await assert.rejects(
      () =>
        fetchPlatformJson(
          {
            getSessionAbortSignal: () => controller.signal,
            fetchProtected: async () => {
              fetchProtectedInvoked = true;
              return jsonResponse({ ok: true });
            },
          },
          '/api/status',
        ),
      (err: unknown) => isAbortError(err),
    );
    assert.equal(fetchProtectedInvoked, false);

    // Subpath re-export parity in @local-bi/app-shell/query
    assert.equal(AppShellQueryModule.AppQueryProvider, AppQueryProvider);
    assert.equal(AppShellQueryModule.createShellQueryClient, createShellQueryClient);
    assert.equal(AppShellQueryModule.MUTATION_INVALIDATIONS, MUTATION_INVALIDATIONS);
    assert.equal(AppShellQueryModule.platformQueryKeys, platformQueryKeys);
    assert.equal(AppShellQueryModule.useInvalidatingMutation, useInvalidatingMutation);
    assert.equal(AppShellQueryModule.usePlatformQuery, usePlatformQuery);
  });
});
