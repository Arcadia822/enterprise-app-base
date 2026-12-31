import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  type ReactNode,
} from 'react';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';
import type {
  DataChangeEvent,
  DataEngine,
  DataEngineRoutingPolicy,
  DataMutationResult,
  DataMutationSpec,
  DataQuerySpec,
  DataResult,
} from '@local-bi/contracts';
import {
  createDataEngineRouter,
  createInteractiveDataEngine,
  createServerOlapDataEngine,
} from '@local-bi/data-core';

const DataEngineContext = createContext<DataEngine | null>(null);

export const dataEngineQueryKeys = {
  all: ['data-core'] as const,
  dataset: (dataset: string) => ['data-core', 'dataset', dataset] as const,
  query: (spec: DataQuerySpec) => ['data-core', 'dataset', spec.dataset, spec] as const,
};

export interface DataEngineProviderProps {
  /**
   * Explicit `DataEngine` or `DataEngineRouter` instance.
   * When omitted, creates a default zero-WASM router backed by
   * `InteractiveDataEngine` + `ServerOlapDataEngine`.
   */
  readonly engine?: DataEngine;
  /** Optional routing policy used when creating the default router. */
  readonly routingPolicy?: DataEngineRoutingPolicy;
  /** Optional API base URL forwarded to the default `ServerOlapDataEngine`. */
  readonly apiBaseUrl?: string;
  /** Optional fetch implementation forwarded to the default `ServerOlapDataEngine`. */
  readonly fetchImpl?: typeof fetch;
  /** Optional dispose-on-unmount flag for caller-provided engines (default false; true for default engine). */
  readonly disposeOnUnmount?: boolean;
  readonly children?: ReactNode;
}

export function DataEngineProvider({
  engine: providedEngine,
  routingPolicy,
  apiBaseUrl,
  fetchImpl,
  disposeOnUnmount,
  children,
}: DataEngineProviderProps) {
  const createdDefault = useMemo<DataEngine | null>(() => {
    if (providedEngine) {
      return null;
    }
    return createDataEngineRouter({
      engines: [
        createInteractiveDataEngine(),
        createServerOlapDataEngine({
          ...(apiBaseUrl ? { apiBaseUrl } : {}),
          ...(fetchImpl ? { fetchImpl } : {}),
        }),
      ],
      ...(routingPolicy ? { policy: routingPolicy } : {}),
    });
  }, [providedEngine, routingPolicy, apiBaseUrl, fetchImpl]);

  const activeEngine = providedEngine ?? createdDefault!;
  const shouldDispose = disposeOnUnmount ?? !providedEngine;

  useEffect(() => {
    if (!shouldDispose) {
      return;
    }
    return () => {
      void activeEngine.dispose?.();
    };
  }, [activeEngine, shouldDispose]);

  return (
    <DataEngineContext.Provider value={activeEngine}>{children}</DataEngineContext.Provider>
  );
}

export function useOptionalDataEngine(): DataEngine | null {
  return useContext(DataEngineContext);
}

export function useDataEngine(): DataEngine {
  const engine = useContext(DataEngineContext);
  if (!engine) {
    throw new Error('useDataEngine must be used within a <DataEngineProvider>');
  }
  return engine;
}

export interface UseDataQueryOptions<TRow = Record<string, unknown>, TSelected = DataResult<TRow>>
  extends Omit<
    UseQueryOptions<DataResult<TRow>, Error, TSelected>,
    'queryKey' | 'queryFn'
  > {
  /** Override the `DataEngine` from context. */
  readonly engine?: DataEngine;
  /** Automatically subscribe to `engine.subscribe(spec.dataset)` and invalidate on mutations/sync (default true). */
  readonly subscribeToChanges?: boolean;
  /** Optional channel key forwarded to `DataEngine.query`. */
  readonly channel?: string;
}

export function useDataQuery<TRow = Record<string, unknown>, TSelected = DataResult<TRow>>(
  spec: DataQuerySpec,
  options?: UseDataQueryOptions<TRow, TSelected>,
): UseQueryResult<TSelected, Error> {
  const contextEngine = useOptionalDataEngine();
  const engine = options?.engine ?? contextEngine;
  if (!engine) {
    throw new Error('useDataQuery requires either <DataEngineProvider> or options.engine');
  }

  const queryClient = useQueryClient();
  const subscribeToChanges = options?.subscribeToChanges !== false;

  useEffect(() => {
    if (!subscribeToChanges || typeof engine.subscribe !== 'function') {
      return;
    }
    return engine.subscribe(spec.dataset, (_event: DataChangeEvent) => {
      void queryClient.invalidateQueries({
        queryKey: dataEngineQueryKeys.dataset(spec.dataset),
      });
    });
  }, [engine, queryClient, spec.dataset, subscribeToChanges]);

  const {
    engine: _ignoredEngine,
    subscribeToChanges: _ignoredSub,
    channel,
    ...queryOptions
  } = options ?? {};

  return useQuery<DataResult<TRow>, Error, TSelected>({
    queryKey: dataEngineQueryKeys.query(spec),
    queryFn: async ({ signal }) =>
      engine.query<TRow>(spec, {
        signal,
        ...(channel ? { channel } : {}),
      }),
    ...queryOptions,
  });
}

export interface UseDataMutationOptions<
  TRecord = Record<string, unknown>,
  TPayload = Record<string, unknown>,
> extends Omit<
    UseMutationOptions<DataMutationResult<TRecord>, Error, DataMutationSpec<TPayload>>,
    'mutationFn'
  > {
  /** Override the `DataEngine` from context. */
  readonly engine?: DataEngine;
  /** Automatically invalidate cached `useDataQuery` entries for `spec.dataset` when mutation settles (default true). */
  readonly invalidateDataset?: boolean;
}

export function useDataMutation<
  TRecord = Record<string, unknown>,
  TPayload = Record<string, unknown>,
>(
  options?: UseDataMutationOptions<TRecord, TPayload>,
): UseMutationResult<DataMutationResult<TRecord>, Error, DataMutationSpec<TPayload>> {
  const contextEngine = useOptionalDataEngine();
  const engine = options?.engine ?? contextEngine;
  if (!engine) {
    throw new Error('useDataMutation requires either <DataEngineProvider> or options.engine');
  }

  const queryClient = useQueryClient();
  const invalidateDataset = options?.invalidateDataset !== false;
  const {
    engine: _ignoredEngine,
    invalidateDataset: _ignoredInvalidate,
    onSettled,
    ...mutationOptions
  } = options ?? {};

  return useMutation<DataMutationResult<TRecord>, Error, DataMutationSpec<TPayload>>({
    mutationFn: async (spec) => {
      if (typeof engine.mutate !== 'function') {
        throw new Error(`Active DataEngine "${engine.id}" does not support mutations`);
      }
      return engine.mutate<TRecord, TPayload>(spec);
    },
    onSettled: async (data, error, variables, onMutateResult, context) => {
      if (invalidateDataset && variables?.dataset) {
        await queryClient.invalidateQueries({
          queryKey: dataEngineQueryKeys.dataset(variables.dataset),
        });
      }
      if (onSettled) {
        await onSettled(data, error, variables, onMutateResult, context);
      }
    },
    ...mutationOptions,
  });
}
