import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { PgPoolLike, PgSqlExecutor } from '../control-plane/pg-executor.ts';

export type LockTopologyScope = 'single-process' | 'single-host' | 'multi-node';
export type DeploymentTopology = 'single-node' | 'multi-replica';

export const ORG_SYNC_AUTO_RECONCILE_LEASE_KEY = 'platform:org-sync:auto-reconcile' as const;

export class LockTopologyIncompatibleError extends Error {
  readonly code = 'LOCK_TOPOLOGY_INCOMPATIBLE' as const;
  readonly deploymentTopology: DeploymentTopology;
  readonly driver: string;
  readonly topologyScope: LockTopologyScope;

  constructor(input: {
    readonly deploymentTopology: DeploymentTopology;
    readonly driver: string;
    readonly topologyScope: LockTopologyScope;
  }) {
    super(
      `Lock provider "${input.driver}" (topologyScope="${input.topologyScope}") is incompatible with deployment topology "${input.deploymentTopology}". Multi-replica deployments require a multi-node lock provider (e.g. "postgres").`,
    );
    this.name = 'LockTopologyIncompatibleError';
    this.deploymentTopology = input.deploymentTopology;
    this.driver = input.driver;
    this.topologyScope = input.topologyScope;
  }
}

export function resolveDeploymentTopology(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DeploymentTopology {
  const raw = env.DEPLOYMENT_TOPOLOGY?.trim().toLowerCase();
  if (!raw || raw === 'single-node' || raw === 'single_node' || raw === 'single') {
    return 'single-node';
  }
  if (raw === 'multi-replica' || raw === 'multi_replica' || raw === 'multi-node') {
    return 'multi-replica';
  }
  throw new Error(
    `Invalid DEPLOYMENT_TOPOLOGY "${env.DEPLOYMENT_TOPOLOGY}": expected "single-node" or "multi-replica"`,
  );
}

/**
 * Fail-closed guard verifying that a lock provider's topology scope is safe for the
 * configured deployment topology.
 * - `'single-node'` permits `'single-process'`, `'single-host'`, and `'multi-node'`.
 * - `'multi-replica'` strictly requires `'multi-node'`.
 */
export function assertLockTopologyCompatibility(
  deploymentTopology: DeploymentTopology,
  provider: Pick<LockProvider, 'driver' | 'topologyScope'>,
): void {
  if (deploymentTopology === 'single-node') {
    return;
  }
  if (provider.topologyScope !== 'multi-node') {
    throw new LockTopologyIncompatibleError({
      deploymentTopology,
      driver: provider.driver,
      topologyScope: provider.topologyScope,
    });
  }
}

export interface LockProvider {
  readonly driver: string;
  readonly topologyScope: LockTopologyScope;
}

export interface DistributedLeaseRecord {
  readonly leaseKey: string;
  readonly holderId: string;
  readonly fenceToken: number;
  readonly leaseUntil: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly updatedAt: string;
}

export interface AcquireLeaseOptions {
  readonly ttlMs?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ActiveLeaseHandle {
  readonly leaseKey: string;
  readonly holderId: string;
  readonly fenceToken: number;
  readonly leaseUntil: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  renew(ttlMs?: number): Promise<boolean>;
  release(): Promise<boolean>;
}

export type LeaseAcquireResult =
  | {
      readonly acquired: true;
      readonly lease: ActiveLeaseHandle;
    }
  | {
      readonly acquired: false;
      readonly currentHolderId: string | null;
      readonly leaseUntil: string | null;
    };

export interface WithLeaseOptions {
  readonly ttlMs?: number;
  readonly renewIntervalMs?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /**
   * When `false`, a successful run keeps the lease held until `leaseUntil` (ideal for
   * periodic reconcile windows so staggered replicas skip duplicate runs in the same window).
   * Defaults to `true`.
   */
  readonly releaseOnSuccess?: boolean;
  /**
   * When `true` (default), releases the lease immediately on error so another replica can retry.
   */
  readonly releaseOnError?: boolean;
}

export type WithLeaseResult<T> =
  | {
      readonly executed: true;
      readonly value: T;
      readonly holderId: string;
      readonly fenceToken: number;
    }
  | {
      readonly executed: false;
      readonly reason: 'lease_held';
      readonly currentHolderId: string | null;
      readonly leaseUntil: string | null;
    };

export interface DistributedLeaseManager extends LockProvider {
  readonly holderId: string;
  tryAcquire(leaseKey: string, options?: AcquireLeaseOptions): Promise<LeaseAcquireResult>;
  renew(
    leaseKey: string,
    fenceToken: number,
    ttlMs?: number,
  ): Promise<DistributedLeaseRecord | null>;
  release(leaseKey: string, fenceToken: number): Promise<boolean>;
  inspect(leaseKey: string): Promise<DistributedLeaseRecord | null>;
  withLease<T>(
    leaseKey: string,
    fn: (lease: ActiveLeaseHandle) => Promise<T>,
    options?: WithLeaseOptions,
  ): Promise<WithLeaseResult<T>>;
}

export interface TransactionLockOptions {
  /**
   * When `true`, attempts non-blocking lock acquisition (`pg_try_advisory_xact_lock` / non-blocking
   * queue or file check) and returns `{ acquired: false }` immediately if held.
   * Defaults to `false` (blocking until acquired or `waitTimeoutMs` expires).
   */
  readonly tryOnly?: boolean;
  readonly waitTimeoutMs?: number;
}

export type TransactionLockResult<T> =
  | {
      readonly acquired: true;
      readonly value: T;
    }
  | {
      readonly acquired: false;
      readonly reason: 'lock_busy';
    };

export interface TransactionLockManager extends LockProvider {
  withTransactionLock<T>(
    lockKey: string,
    fn: (tx?: PgSqlExecutor) => Promise<T>,
    options?: TransactionLockOptions,
  ): Promise<TransactionLockResult<T>>;
}

export interface LockManager extends DistributedLeaseManager, TransactionLockManager {
  close?(): Promise<void> | void;
}

export interface CreateLockManagerOptions {
  readonly driver?: 'memory' | 'file' | 'postgres' | (string & {});
  readonly deploymentTopology?: DeploymentTopology;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly holderId?: string;
  readonly defaultTtlMs?: number;
  readonly nowMs?: () => number;
  /** Required for `postgres` driver (`PgPoolLike` preferred for full `withTransactionLock`). */
  readonly pgPool?: PgPoolLike;
  /** Alternative SQL executor for `postgres` driver when only lease operations are needed. */
  readonly pgExecutor?: PgSqlExecutor;
  /** Required directory path for `file` driver. */
  readonly lockDir?: string;
  /** Optional shared state map for `memory` driver (useful for simulating multiple replicas in tests). */
  readonly sharedMemoryState?: unknown;
  /** Optional extra provider-specific configuration for custom registered lock providers. */
  readonly providerConfig?: Readonly<Record<string, unknown>>;
}

export function generateDefaultHolderId(): string {
  return `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

export async function runWithManagedLease<T>(
  manager: DistributedLeaseManager,
  leaseKey: string,
  fn: (lease: ActiveLeaseHandle) => Promise<T>,
  defaultTtlMs: number,
  options: WithLeaseOptions = {},
): Promise<WithLeaseResult<T>> {
  const ttlMs = Math.max(100, Math.floor(options.ttlMs ?? defaultTtlMs));
  const releaseOnSuccess = options.releaseOnSuccess !== false;
  const releaseOnError = options.releaseOnError !== false;

  const acquired = await manager.tryAcquire(leaseKey, {
    ttlMs,
    ...(options.metadata ? { metadata: options.metadata } : {}),
  });
  if (!acquired.acquired) {
    return {
      executed: false,
      reason: 'lease_held',
      currentHolderId: acquired.currentHolderId,
      leaseUntil: acquired.leaseUntil,
    };
  }

  const { lease } = acquired;
  const renewEveryMs =
    options.renewIntervalMs !== undefined
      ? Math.max(0, Math.floor(options.renewIntervalMs))
      : Math.max(500, Math.floor(ttlMs / 3));

  let renewTimer: ReturnType<typeof setInterval> | null = null;
  if (renewEveryMs > 0 && renewEveryMs < ttlMs) {
    renewTimer = setInterval(() => {
      void lease.renew(ttlMs).catch(() => {});
    }, renewEveryMs);
    renewTimer.unref?.();
  }

  let succeeded = false;
  try {
    const value = await fn(lease);
    succeeded = true;
    return {
      executed: true,
      value,
      holderId: lease.holderId,
      fenceToken: lease.fenceToken,
    };
  } finally {
    if (renewTimer !== null) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    if ((succeeded && releaseOnSuccess) || (!succeeded && releaseOnError)) {
      await lease.release().catch(() => false);
    }
  }
}
