/**
 * Thin org-sync convenience helpers delegating to the general-purpose,
 * provider-pluggable `@local-bi/platform-core` locks module (`src/locks/`).
 */
export {
  assertLockTopologyCompatibility,
  computeAdvisoryLockId64,
  createDefaultLockProviderRegistry,
  createLockManager,
  defaultLockProviderRegistry,
  FileLockManager,
  LockProviderRegistry,
  LockTopologyIncompatibleError,
  MemoryLockManager,
  MemoryLockSharedState,
  ORG_SYNC_AUTO_RECONCILE_LEASE_KEY,
  PostgresLockManager,
  resolveDeploymentTopology,
  type AcquireLeaseOptions,
  type ActiveLeaseHandle,
  type CreateLockManagerOptions,
  type DeploymentTopology,
  type DistributedLeaseManager,
  type DistributedLeaseRecord,
  type FileLockManagerOptions,
  type LeaseAcquireResult,
  type LockManager,
  type LockProvider,
  type LockProviderFactory,
  type LockTopologyScope,
  type MemoryLockManagerOptions,
  type PostgresLockManagerOptions,
  type TransactionLockManager,
  type TransactionLockOptions,
  type TransactionLockResult,
  type WithLeaseOptions,
  type WithLeaseResult,
} from '../locks/index.ts';
import { ORG_SYNC_AUTO_RECONCILE_LEASE_KEY } from '../locks/index.ts';

export function buildOrgSyncAutoReconcileLeaseKey(
  domainId?: string,
  providerId?: string,
): string {
  if (!domainId && !providerId) {
    return ORG_SYNC_AUTO_RECONCILE_LEASE_KEY;
  }
  const normalizedDomain = domainId?.trim();
  const normalizedProvider = providerId?.trim();
  if (!normalizedDomain && !normalizedProvider) {
    return ORG_SYNC_AUTO_RECONCILE_LEASE_KEY;
  }
  return `${ORG_SYNC_AUTO_RECONCILE_LEASE_KEY}:${normalizedDomain || 'default'}:${normalizedProvider || 'default'}`;
}
