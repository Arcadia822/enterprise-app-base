import { hashKey, partialMatchKey, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { platformQueryKeys } from './query-keys.ts';

export type PlatformMutationKind =
  | 'permissions.updateConfig'
  | 'permissions.mutateRole'
  | 'permissions.mutateRule'
  | 'permissions.mutateAllowlist'
  | 'permissions.assignUserRoles'
  | 'orgDirectory.reconcile'
  | 'savedViews.upsert'
  | 'savedViews.delete'
  | 'savedViews.reorder'
  | 'reports.mutateRoutine'
  | 'reports.runRoutine'
  | 'controlPlane.rollbackPointer';

export type MutationInvalidationResolver = (domainId: string) => readonly QueryKey[];

/**
 * Declarative post-mutation cache invalidation graph.
 * Every control-plane mutation kind maps deterministically to the QueryKey prefixes
 * that must be invalidated (stale-while-revalidate) upon mutation success.
 */
export const MUTATION_INVALIDATIONS: Readonly<
  Record<PlatformMutationKind, MutationInvalidationResolver>
> = Object.freeze({
  'permissions.updateConfig': () => [platformQueryKeys.permissions.all],
  'permissions.mutateRole': () => [platformQueryKeys.permissions.all],
  'permissions.mutateRule': () => [platformQueryKeys.permissions.all],
  'permissions.mutateAllowlist': () => [platformQueryKeys.permissions.all],
  'permissions.assignUserRoles': () => [platformQueryKeys.permissions.all],
  'orgDirectory.reconcile': () => [
    platformQueryKeys.orgDirectory.all,
    platformQueryKeys.permissions.all,
  ],
  'savedViews.upsert': () => [platformQueryKeys.savedViews.all],
  'savedViews.delete': () => [platformQueryKeys.savedViews.all],
  'savedViews.reorder': () => [platformQueryKeys.savedViews.all],
  'reports.mutateRoutine': (domainId) => [platformQueryKeys.reports.routines(domainId)],
  'reports.runRoutine': (domainId) => [
    platformQueryKeys.reports.routines(domainId),
    platformQueryKeys.reports.runs(domainId),
  ],
  'controlPlane.rollbackPointer': () => [platformQueryKeys.status.all],
});

export function getMutationInvalidationKeys(
  kind: PlatformMutationKind,
  domainId: string,
): readonly QueryKey[] {
  return MUTATION_INVALIDATIONS[kind](domainId);
}

/**
 * Deduplicates a list of QueryKeys (removing both exact `hashKey` duplicates and
 * keys subsumed by a shorter matching prefix) so parallel `invalidateQueries` calls
 * never cancel and restart each other's refetches.
 */
export function compactInvalidationKeys(keys: readonly QueryKey[]): readonly QueryKey[] {
  if (keys.length <= 1) {
    return keys;
  }
  const seen = new Set<string>();
  const deduped: QueryKey[] = [];
  for (const key of keys) {
    const hashed = hashKey(key);
    if (!seen.has(hashed)) {
      seen.add(hashed);
      deduped.push(key);
    }
  }
  return deduped.filter(
    (candidate, idx) =>
      !deduped.some(
        (prefix, prefixIdx) =>
          prefixIdx !== idx &&
          prefix.length <= candidate.length &&
          partialMatchKey(candidate, prefix) &&
          (prefix.length < candidate.length || !partialMatchKey(prefix, candidate)),
      ),
  );
}

/**
 * Deduplicates and compacts a list of QueryKeys and invalidates every minimal
 * query prefix via stale-while-revalidate.
 */
export async function invalidateQueryKeys(
  queryClient: QueryClient,
  keys: readonly QueryKey[],
): Promise<void> {
  const minimalKeys = compactInvalidationKeys(keys);
  if (minimalKeys.length === 0) {
    return;
  }
  await Promise.all(
    minimalKeys.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
  );
}

/**
 * Invalidates all declared QueryKeys for a `PlatformMutationKind` (plus optional extra keys).
 */
export async function invalidateForMutation(
  queryClient: QueryClient,
  kind: PlatformMutationKind,
  domainId: string,
  extraQueryKeys: readonly QueryKey[] = [],
): Promise<void> {
  const declaredKeys = getMutationInvalidationKeys(kind, domainId);
  await invalidateQueryKeys(queryClient, [...declaredKeys, ...extraQueryKeys]);
}
