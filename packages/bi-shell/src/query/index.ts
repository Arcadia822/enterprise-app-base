export {
  DEFAULT_QUERY_GC_TIME_MS,
  DEFAULT_QUERY_MAX_RETRIES,
  DEFAULT_QUERY_RETRY_DELAY_BASE_MS,
  DEFAULT_QUERY_RETRY_DELAY_MAX_MS,
  DEFAULT_QUERY_STALE_TIME_MS,
  NON_RETRYABLE_HTTP_STATUSES,
  QueryHttpError,
  createShellQueryClient,
  defaultPlatformRetryDelay,
  extractHttpStatus,
  isAbortError,
  isNonRetryableHttpStatus,
  normalizeAbortError,
  shouldRetryPlatformQuery,
  type QueryHttpErrorInit,
  type ShellQueryClientOptions,
} from './query-client.ts';

export { platformQueryKeys, type AllowlistQueryKeyParams } from './query-keys.ts';

export {
  MUTATION_INVALIDATIONS,
  compactInvalidationKeys,
  getMutationInvalidationKeys,
  invalidateForMutation,
  invalidateQueryKeys,
  type MutationInvalidationResolver,
  type PlatformMutationKind,
} from './invalidation-map.ts';

export {
  AppQueryProvider,
  scrubAndClearQueryClient,
  useShellQueryRuntime,
  type AppQueryProviderProps,
  type ShellQueryRuntime,
} from './app-query-provider.tsx';

export {
  fetchPlatformJson,
  resolvePlatformUrl,
  useInvalidatingMutation,
  usePlatformMutation,
  usePlatformQuery,
  type UseInvalidatingMutationOptions,
  type UsePlatformQueryOptions,
} from './use-platform-query.ts';

export {
  QueryClient,
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
  type QueryKey,
  type UseMutationOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';
