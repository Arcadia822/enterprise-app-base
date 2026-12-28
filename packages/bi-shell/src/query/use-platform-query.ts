import { useRef } from 'react';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type DefaultError,
  type QueryFunction,
  type QueryKey,
  type UseMutationOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';
import {
  useShellQueryContext,
  type ShellQueryRuntime,
} from './app-query-provider.tsx';
import {
  getMutationInvalidationKeys,
  invalidateQueryKeys,
  type PlatformMutationKind,
} from './invalidation-map.ts';
import {
  QueryHttpError,
  extractHttpStatus,
  isAbortError,
  isNonRetryableHttpStatus,
  normalizeAbortError,
  shouldRetryPlatformQuery,
} from './query-client.ts';

interface PolicyRevisionCarrier {
  readonly permHash?: unknown;
  readonly policyRevision?: unknown;
}

function extractPolicyRevision(
  data: unknown,
): { readonly permHash: string; readonly policyRevision: number } | null {
  if (!data || typeof data !== 'object') {
    return null;
  }
  const candidate = data as PolicyRevisionCarrier;
  if (
    typeof candidate.permHash === 'string' &&
    candidate.permHash.length > 0 &&
    typeof candidate.policyRevision === 'number' &&
    Number.isFinite(candidate.policyRevision) &&
    candidate.policyRevision >= 1
  ) {
    return {
      permHash: candidate.permHash,
      policyRevision: candidate.policyRevision,
    };
  }
  return null;
}

function combineAbortSignals(
  first?: AbortSignal | null,
  second?: AbortSignal | null,
): { readonly signal?: AbortSignal; readonly cleanup?: () => void } {
  if (!first && !second) {
    return {};
  }
  if (!first) {
    return { signal: second ?? undefined };
  }
  if (!second || first === second) {
    return { signal: first };
  }
  if (first.aborted) {
    return { signal: first };
  }
  if (second.aborted) {
    return { signal: second };
  }
  const controller = new AbortController();
  const onFirstAbort = () => {
    controller.abort(normalizeAbortError(first.reason, 'Request aborted'));
  };
  const onSecondAbort = () => {
    controller.abort(normalizeAbortError(second.reason, 'Session aborted'));
  };
  first.addEventListener('abort', onFirstAbort, { once: true });
  second.addEventListener('abort', onSecondAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      first.removeEventListener('abort', onFirstAbort);
      second.removeEventListener('abort', onSecondAbort);
    },
  };
}

/**
 * Resolves a control-plane endpoint path against the active shell runtime.
 * `runtime.fetchProtected` already prepends `apiBaseUrl` for relative paths,
 * so we only prepend `apiBaseUrl` when falling back to raw `fetchImpl` / `fetch`.
 */
export function resolvePlatformUrl(
  runtime: ShellQueryRuntime | null | undefined,
  path: string,
): string {
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  if (runtime?.fetchProtected) {
    return path;
  }
  const normalizedBase = runtime?.apiBaseUrl ? runtime.apiBaseUrl.trim().replace(/\/+$/, '') : '';
  if (!normalizedBase) {
    return path;
  }
  return path.startsWith('/') ? `${normalizedBase}${path}` : `${normalizedBase}/${path}`;
}

/**
 * Fetches a JSON control-plane / OLTP / metadata endpoint via `runtime.fetchProtected`
 * (falling back to `runtime.fetchImpl` or global `fetch`), raising `QueryHttpError`
 * on non-2xx responses and normalized `AbortError` on any cancellation so `QueryClient`
 * retry suppression works deterministically.
 */
export async function fetchPlatformJson<TData>(
  runtime: ShellQueryRuntime | null | undefined,
  path: string,
  init?: RequestInit,
): Promise<TData> {
  const fetchClient =
    runtime?.fetchProtected ??
    runtime?.fetchImpl ??
    (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined);

  if (!fetchClient) {
    throw new Error('No fetch implementation available for platform query');
  }

  const url = resolvePlatformUrl(runtime, path);
  const sessionSignal = runtime?.getSessionAbortSignal?.() ?? null;
  const { signal, cleanup } = combineAbortSignals(init?.signal ?? null, sessionSignal);

  if (signal?.aborted) {
    throw normalizeAbortError(signal.reason, 'Platform request aborted');
  }

  try {
    let res: Response;
    try {
      res = await fetchClient(url, {
        ...init,
        credentials: init?.credentials ?? 'include',
        signal,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw normalizeAbortError(signal.reason ?? err, 'Platform request aborted');
      }
      throw err;
    }

    if (signal?.aborted) {
      throw normalizeAbortError(signal.reason, 'Platform request aborted');
    }

    if (!res.ok) {
      let body: unknown;
      let code: string | undefined;
      let message: string | undefined;
      try {
        body = await res.json();
        if (body && typeof body === 'object') {
          const errObj = body as { code?: unknown; message?: unknown; error?: unknown };
          if (typeof errObj.code === 'string') {
            code = errObj.code;
          }
          if (typeof errObj.message === 'string') {
            message = errObj.message;
          } else if (typeof errObj.error === 'string') {
            message = errObj.error;
          }
        }
      } catch (parseErr) {
        if (signal?.aborted) {
          throw normalizeAbortError(signal.reason ?? parseErr, 'Platform request aborted');
        }
        // Non-JSON error body; keep status-derived fallback message.
      }
      if (signal?.aborted) {
        throw normalizeAbortError(signal.reason, 'Platform request aborted');
      }
      throw new QueryHttpError({
        status: res.status,
        statusText: res.statusText,
        url,
        code,
        message,
        body,
      });
    }

    if (
      res.status === 204 ||
      res.status === 205 ||
      res.headers?.get?.('content-length') === '0'
    ) {
      return undefined as TData;
    }

    try {
      const text = await res.text();
      if (signal?.aborted) {
        throw normalizeAbortError(signal.reason, 'Platform request aborted');
      }
      if (text.trim().length === 0) {
        return undefined as TData;
      }
      return JSON.parse(text) as TData;
    } catch (parseErr) {
      if (signal?.aborted) {
        throw normalizeAbortError(signal.reason ?? parseErr, 'Platform request aborted');
      }
      throw parseErr;
    }
  } finally {
    cleanup?.();
  }
}

export type UsePlatformQueryOptions<
  TQueryFnData = unknown,
  TError = DefaultError,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
> =
  | (Omit<UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>, 'queryFn'> & {
      /** Control-plane JSON endpoint path fetched through `runtime.fetchProtected`. */
      readonly path: string;
      readonly fetchInit?: Omit<RequestInit, 'signal'>;
      readonly runtime?: ShellQueryRuntime;
      readonly queryFn?: never;
    })
  | (UseQueryOptions<TQueryFnData, TError, TData, TQueryKey> & {
      readonly path?: undefined;
      readonly fetchInit?: never;
      readonly runtime?: ShellQueryRuntime;
    });

/**
 * Typed query hook for control-plane / OLTP / metadata JSON endpoints.
 * Automatically binds `runtime.fetchProtected` and TanStack Query's abort `signal`
 * when given a `path`, or delegates to a custom `queryFn`.
 */
export function usePlatformQuery<
  TQueryFnData = unknown,
  TError = DefaultError,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  options: UsePlatformQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
): UseQueryResult<TData, TError> {
  const queryClient = useQueryClient();
  const { runtime: contextRuntime, purged } = useShellQueryContext();
  const effectiveRuntime = options.runtime ?? contextRuntime;

  const clientDefaultRetry = queryClient.getDefaultOptions().queries?.retry;
  const guardedDefaultRetry: UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>['retry'] = (
    failureCount,
    error,
  ) => {
    if (isAbortError(error)) {
      return false;
    }
    const status = extractHttpStatus(error);
    if (status !== null && isNonRetryableHttpStatus(status)) {
      return false;
    }
    if (typeof clientDefaultRetry === 'function') {
      return clientDefaultRetry(failureCount, error as Error);
    }
    if (typeof clientDefaultRetry === 'number') {
      return failureCount < clientDefaultRetry;
    }
    if (typeof clientDefaultRetry === 'boolean') {
      return clientDefaultRetry;
    }
    return shouldRetryPlatformQuery(failureCount, error);
  };

  let resolvedOptions: UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>;
  if (typeof options.path === 'string') {
    const { path, fetchInit, runtime: _ignoredRuntime, ...rest } = options;
    const queryFn: QueryFunction<TQueryFnData, TQueryKey> = ({ signal }) =>
      fetchPlatformJson<TQueryFnData>(effectiveRuntime, path, {
        ...fetchInit,
        signal,
      });
    resolvedOptions = {
      ...rest,
      retry: rest.retry !== undefined ? rest.retry : guardedDefaultRetry,
      enabled: purged ? false : rest.enabled,
      queryFn,
    };
  } else {
    const { runtime: _ignoredRuntime, path: _ignoredPath, fetchInit: _ignoredInit, ...rest } =
      options;
    resolvedOptions = {
      ...rest,
      retry: rest.retry !== undefined ? rest.retry : guardedDefaultRetry,
      enabled: purged ? false : rest.enabled,
    };
  }

  return useQuery<TQueryFnData, TError, TData, TQueryKey>(resolvedOptions);
}

export interface UseInvalidatingMutationOptions<
  TData = unknown,
  TError = DefaultError,
  TVariables = void,
  TOnMutateResult = unknown,
> extends UseMutationOptions<TData, TError, TVariables, TOnMutateResult> {
  /** Declarative mutation kind looked up in `MUTATION_INVALIDATIONS`. */
  readonly mutationKind?: PlatformMutationKind;
  /** Domain identifier passed to `MUTATION_INVALIDATIONS` resolvers (defaults to `runtime.plugin.domainId`). */
  readonly domainId?: string;
  /** Optional explicit runtime override (defaults to `AppQueryProvider`'s runtime). */
  readonly runtime?: ShellQueryRuntime;
  /** Optional additional QueryKeys (static or computed from mutation result/variables) to invalidate. */
  readonly invalidateKeys?:
    | readonly QueryKey[]
    | ((data: TData, variables: TVariables) => readonly QueryKey[]);
  /**
   * When true (default), syncs `{ permHash, policyRevision }` returned by the mutation
   * into `runtime.syncPolicyRevision` before invalidating caches so `BiShellApp` does not
   * emit a duplicate `bi:policy-revision` refetch cycle.
   */
  readonly syncPolicyRevision?: boolean;
  /**
   * When true (default), awaits cache invalidations before resolving `mutateAsync`
   * and running the caller's `onSuccess`.
   */
  readonly awaitInvalidation?: boolean;
}

interface MutationSessionSnapshot {
  readonly userId: string | null;
  readonly domainId: string;
  readonly purgeEpoch: number;
  readonly sessionSignal: AbortSignal | null;
}

/**
 * Declarative mutation helper that:
 * 1. Captures the initiating user/domain/session/purge epoch on `onMutate` (per invocation via
 *    `WeakMap` keyed by `MutationFunctionContext`, preserving caller `onMutate` context
 *    unmodified) and bails out of `syncPolicyRevision`, invalidations, and `onSuccess`
 *    if logout, cache purge, or user switch occurs before the mutation settles
 * 2. Syncs `{ permHash, policyRevision }` (when returned) into `runtime.syncPolicyRevision`
 * 3. Invalidates every QueryKey declared in `MUTATION_INVALIDATIONS[mutationKind]` plus any `invalidateKeys`
 * 4. Runs caller-supplied `onSuccess`
 */
export function useInvalidatingMutation<
  TData = unknown,
  TError = DefaultError,
  TVariables = void,
  TOnMutateResult = unknown,
>(
  options: UseInvalidatingMutationOptions<TData, TError, TVariables, TOnMutateResult>,
): UseMutationResult<TData, TError, TVariables, TOnMutateResult> {
  const queryClient = useQueryClient();
  const { runtime: contextRuntime, purged, getPurgeEpoch } = useShellQueryContext();
  const {
    mutationKind,
    domainId,
    runtime,
    invalidateKeys,
    syncPolicyRevision = true,
    awaitInvalidation = true,
    onMutate,
    onSuccess,
    ...mutationOptions
  } = options;

  const effectiveRuntime = runtime ?? contextRuntime;
  const snapshotsRef = useRef(new WeakMap<object, MutationSessionSnapshot>());
  const latestGuardRef = useRef({
    runtime: effectiveRuntime,
    userId: effectiveRuntime?.user?.userId ?? null,
    purged,
    getPurgeEpoch,
  });
  latestGuardRef.current = {
    runtime: effectiveRuntime,
    userId: effectiveRuntime?.user?.userId ?? null,
    purged,
    getPurgeEpoch,
  };

  const isSessionStale = (snapshot?: MutationSessionSnapshot): boolean => {
    const latest = latestGuardRef.current;
    if (latest.purged) {
      return true;
    }
    if (latest.runtime?.getSessionAbortSignal?.()?.aborted) {
      return true;
    }
    if (!snapshot) {
      return false;
    }
    if (snapshot.sessionSignal?.aborted) {
      return true;
    }
    if (snapshot.purgeEpoch !== latest.getPurgeEpoch()) {
      return true;
    }
    if (snapshot.userId !== latest.userId) {
      return true;
    }
    return false;
  };

  return useMutation<TData, TError, TVariables, TOnMutateResult>({
    ...mutationOptions,
    // Always default to `retry: false` even when running under a caller-managed QueryClient
    // with custom global mutation defaults, preventing 401/403 retry amplification.
    retry: mutationOptions.retry ?? false,
    onMutate: async (variables, context) => {
      const latest = latestGuardRef.current;
      snapshotsRef.current.set(context, {
        userId: latest.userId,
        domainId: domainId ?? latest.runtime?.plugin?.domainId ?? 'default',
        purgeEpoch: latest.getPurgeEpoch(),
        sessionSignal: latest.runtime?.getSessionAbortSignal?.() ?? null,
      });
      if (onMutate) {
        return await onMutate(variables, context);
      }
      return undefined as TOnMutateResult;
    },
    onSuccess: async (data, variables, onMutateResult, context) => {
      const snapshot = snapshotsRef.current.get(context);
      if (isSessionStale(snapshot)) {
        return;
      }

      const activeRuntime = latestGuardRef.current.runtime;
      if (syncPolicyRevision) {
        const revision = extractPolicyRevision(data);
        if (revision) {
          activeRuntime?.syncPolicyRevision?.(revision.permHash, revision.policyRevision);
        }
      }

      const resolvedDomainId =
        snapshot?.domainId ?? domainId ?? activeRuntime?.plugin?.domainId ?? 'default';
      const declaredKeys = mutationKind
        ? getMutationInvalidationKeys(mutationKind, resolvedDomainId)
        : [];
      const extraKeys =
        typeof invalidateKeys === 'function'
          ? invalidateKeys(data, variables)
          : (invalidateKeys ?? []);
      const allKeys = [...declaredKeys, ...extraKeys];

      if (allKeys.length > 0) {
        const invalidationPromise = invalidateQueryKeys(queryClient, allKeys);
        if (awaitInvalidation) {
          await invalidationPromise;
        } else {
          void invalidationPromise;
        }
      }

      if (isSessionStale(snapshot)) {
        return;
      }

      if (onSuccess) {
        await onSuccess(data, variables, onMutateResult, context);
      }
    },
  });
}

/** Alias matching blueprint naming for declarative invalidating mutations. */
export const usePlatformMutation = useInvalidatingMutation;
