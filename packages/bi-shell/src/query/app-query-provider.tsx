import {
  Fragment,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { QueryClientProvider, notifyManager, type QueryClient } from '@tanstack/react-query';
import type { BiShellRuntimeContext } from '@local-bi/contracts';
import { createShellQueryClient, type ShellQueryClientOptions } from './query-client.ts';
import { platformQueryKeys } from './query-keys.ts';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/**
 * Minimal subset of `BiShellRuntimeContext` consumed by the TanStack Query layer.
 * Full `BiShellRuntimeContext` values are directly assignable.
 */
export type ShellQueryRuntime = Pick<
  BiShellRuntimeContext,
  | 'registerCachePurgeHook'
  | 'syncPolicyRevision'
  | 'fetchProtected'
  | 'fetchImpl'
  | 'getSessionAbortSignal'
  | 'apiBaseUrl'
> & {
  readonly plugin?: Pick<BiShellRuntimeContext['plugin'], 'domainId'>;
  readonly user?: Pick<NonNullable<BiShellRuntimeContext['user']>, 'userId'> | null;
};

export interface ShellQueryContextValue {
  readonly mounted: boolean;
  readonly runtime: ShellQueryRuntime | null;
  readonly purged: boolean;
  readonly getPurgeEpoch: () => number;
  readonly getPolicyRevisionSeq: () => number;
}

const ShellQueryContext = createContext<ShellQueryContextValue>({
  mounted: false,
  runtime: null,
  purged: false,
  getPurgeEpoch: () => 0,
  getPolicyRevisionSeq: () => 0,
});

/** Tracks the last authenticated/anonymous userId that owned a caller-provided QueryClient. */
const lastOwnerByQueryClient = new WeakMap<QueryClient, string | null>();

export function useShellQueryRuntime(): ShellQueryRuntime | null {
  return useContext(ShellQueryContext).runtime;
}

/**
 * Internal hook exposing runtime, active purge-gate state, and monotonic cache-purge
 * epoch so queries suppress post-purge refetch storms and mutations detect session rotation.
 */
export function useShellQueryContext(): ShellQueryContextValue {
  return useContext(ShellQueryContext);
}

function scrubCachedQueryStates(queryClient: QueryClient): void {
  notifyManager.batch(() => {
    for (const query of queryClient.getQueryCache().getAll()) {
      query.setState({
        data: undefined,
        dataUpdatedAt: 0,
        error: null,
        errorUpdatedAt: 0,
        status: 'pending',
        fetchStatus: 'idle',
      });
    }
    queryClient.clear();
  });
}

/**
 * Cancels all in-flight queries, synchronously scrubs cached state across subscribed
 * `QueryObserver`s so still-mounted views immediately drop sensitive DOM content, and
 * clears both `QueryCache` and `MutationCache` before and (when `shouldContinue()` still
 * holds) after cancellation settles.
 */
export async function scrubAndClearQueryClient(
  queryClient: QueryClient,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  const cancelPromise = queryClient.cancelQueries();
  scrubCachedQueryStates(queryClient);
  await cancelPromise;
  if (shouldContinue()) {
    scrubCachedQueryStates(queryClient);
  }
}

export interface AppQueryProviderProps {
  readonly runtime?: ShellQueryRuntime;
  /** Optional caller-managed QueryClient (defaults to a lazily created `createShellQueryClient`). */
  readonly queryClient?: QueryClient;
  /** Options forwarded to `createShellQueryClient` when `queryClient` is not supplied. */
  readonly clientOptions?: ShellQueryClientOptions;
  readonly children?: ReactNode;
}

/**
 * Mounts TanStack Query for control-plane / OLTP / metadata server state while preserving
 * shell security and hot-reload invariants:
 * 1. Logout / revocation / cross-tab purge (`registerCachePurgeHook` & `bi:cache-purge`)
 *    cancels in-flight queries, scrubs subscribed observer snapshots so mounted DOM drops
 *    sensitive data immediately, gates `usePlatformQuery` against post-purge refetch storms,
 *    and clears cached state before & after abort settles (guarded by monotonic purge epoch).
 * 2. Any user identity transition (`user-a -> user-b`, `user-a -> null`, `null -> user-a`)
 *    stays 100% pure during render (React 19 concurrent/Suspense-safe), withholds child render
 *    for the transition frame, clears the prior user's cache in a commit effect, and mounts
 *    the new user under a fresh subtree epoch so zero cross-user data ever renders.
 * 3. `bi:policy-revision` events trigger zero-unmount stale-while-revalidate invalidation
 *    of `platformQueryKeys.permissions.all` (never `resetQueries`, `clear`, or remount).
 */
export function AppQueryProvider({
  runtime,
  queryClient: providedQueryClient,
  clientOptions,
  children,
}: AppQueryProviderProps) {
  // Always instantiate a fallback client so transitioning `queryClient` prop
  // from defined -> undefined never crashes.
  const [internalQueryClient] = useState<QueryClient>(() =>
    createShellQueryClient(clientOptions),
  );
  const activeQueryClient = providedQueryClient ?? internalQueryClient;

  // Cancel any pending GC timers owned by the internal QueryClient when unmounting.
  useEffect(() => {
    return () => {
      internalQueryClient.clear();
    };
  }, [internalQueryClient]);

  const currentUserId = runtime?.user?.userId ?? null;
  const purgeEpochRef = useRef<number>(0);
  const policyRevisionSeqRef = useRef<number>(0);
  const [purged, setPurged] = useState<boolean>(false);
  const [sessionScope, setSessionScope] = useState<{
    readonly userId: string | null;
    readonly epoch: number;
  }>(() => {
    // If a caller-provided QueryClient was previously owned by a different user,
    // start from that prior userId so the first frame withholds children and the
    // layout effect scrubs the client before mounting the new user's subtree.
    const previousOwner = lastOwnerByQueryClient.get(activeQueryClient);
    if (previousOwner !== undefined && previousOwner !== currentUserId) {
      return { userId: previousOwner, epoch: 0 };
    }
    return { userId: currentUserId, epoch: 0 };
  });

  const isUserTransitionPending = sessionScope.userId !== currentUserId;

  // Perform user-switch cache wipe in a layout effect after commit (never in render),
  // while withholding children during the pending transition frame so zero cross-user data renders.
  useIsomorphicLayoutEffect(() => {
    if (sessionScope.userId === currentUserId) {
      lastOwnerByQueryClient.set(activeQueryClient, currentUserId);
      return;
    }
    purgeEpochRef.current += 1;
    // Synchronously abort previous user's in-flight queries and clear the cache before
    // committing the new user's epoch (do NOT schedule a post-await clear that could race
    // with the newly mounted user's queries).
    void activeQueryClient.cancelQueries();
    scrubCachedQueryStates(activeQueryClient);
    lastOwnerByQueryClient.set(activeQueryClient, currentUserId);
    setPurged(false);
    setSessionScope((prev) => ({
      userId: currentUserId,
      epoch: prev.epoch + 1,
    }));
  }, [activeQueryClient, currentUserId, sessionScope.userId]);

  const getPurgeEpoch = useCallback(() => purgeEpochRef.current, []);
  const getPolicyRevisionSeq = useCallback(() => policyRevisionSeqRef.current, []);

  const purgeQueryCache = useCallback(async (): Promise<void> => {
    purgeEpochRef.current += 1;
    const epochAtPurge = purgeEpochRef.current;
    lastOwnerByQueryClient.delete(activeQueryClient);
    setPurged(true);
    await scrubAndClearQueryClient(
      activeQueryClient,
      () => purgeEpochRef.current === epochAtPurge,
    );
  }, [activeQueryClient]);

  // Wire logout & cross-tab purge hooks (both runtime callback and window event fallback).
  useEffect(() => {
    const unregister = runtime?.registerCachePurgeHook?.(purgeQueryCache);
    const hasWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    const onCachePurgeEvent = () => {
      void purgeQueryCache();
    };
    if (hasWindow) {
      window.addEventListener('bi:cache-purge', onCachePurgeEvent);
    }
    return () => {
      unregister?.();
      if (hasWindow) {
        window.removeEventListener('bi:cache-purge', onCachePurgeEvent);
      }
    };
  }, [purgeQueryCache, runtime]);

  // Zero-unmount SWR invalidation on `bi:policy-revision` events.
  // Bump `policyRevisionSeqRef` synchronously BEFORE `invalidateQueries` so queryFns
  // (e.g. ETag-aware admin config fetches) immediately see the new revision sequence
  // regardless of event listener registration order.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    const onPolicyRevision = () => {
      policyRevisionSeqRef.current += 1;
      void activeQueryClient.invalidateQueries({
        queryKey: platformQueryKeys.permissions.all,
      });
    };
    window.addEventListener('bi:policy-revision', onPolicyRevision);
    return () => {
      window.removeEventListener('bi:policy-revision', onPolicyRevision);
    };
  }, [activeQueryClient]);

  const contextValue = useMemo<ShellQueryContextValue>(
    () => ({
      mounted: true,
      runtime: runtime ?? null,
      purged,
      getPurgeEpoch,
      getPolicyRevisionSeq,
    }),
    [getPolicyRevisionSeq, getPurgeEpoch, purged, runtime],
  );

  return (
    <ShellQueryContext.Provider value={contextValue}>
      <QueryClientProvider client={activeQueryClient}>
        {isUserTransitionPending ? null : (
          <Fragment key={sessionScope.epoch}>{children}</Fragment>
        )}
      </QueryClientProvider>
    </ShellQueryContext.Provider>
  );
}
