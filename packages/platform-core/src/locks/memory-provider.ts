import {
  generateDefaultHolderId,
  runWithManagedLease,
  type AcquireLeaseOptions,
  type ActiveLeaseHandle,
  type DistributedLeaseRecord,
  type LeaseAcquireResult,
  type LockManager,
  type LockTopologyScope,
  type TransactionLockOptions,
  type TransactionLockResult,
  type WithLeaseOptions,
  type WithLeaseResult,
} from './types.ts';

export class MemoryLockSharedState {
  readonly leases = new Map<string, DistributedLeaseRecord>();
  readonly activeTxLocks = new Set<string>();
  readonly txWaitQueues = new Map<string, Array<() => void>>();
}

export interface MemoryLockManagerOptions {
  readonly holderId?: string;
  readonly defaultTtlMs?: number;
  readonly nowMs?: () => number;
  readonly sharedState?: MemoryLockSharedState;
}

/**
 * In-process lock & lease provider (`topologyScope: 'single-process'`).
 * Provides monotonic `fenceToken` lease tracking + per-key async FIFO mutex queue
 * for zero-Docker development and unit tests. Multiple simulated replicas may share
 * a `MemoryLockSharedState` instance in tests.
 */
export class MemoryLockManager implements LockManager {
  readonly driver = 'memory' as const;
  readonly topologyScope: LockTopologyScope = 'single-process';
  readonly holderId: string;
  private readonly defaultTtlMs: number;
  private readonly nowMs: () => number;
  private readonly state: MemoryLockSharedState;

  constructor(options: MemoryLockManagerOptions = {}) {
    this.holderId = options.holderId?.trim() || generateDefaultHolderId();
    this.defaultTtlMs = Math.max(100, Math.floor(options.defaultTtlMs ?? 60_000));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.state = options.sharedState ?? new MemoryLockSharedState();
  }

  getSharedState(): MemoryLockSharedState {
    return this.state;
  }

  async tryAcquire(
    leaseKey: string,
    options: AcquireLeaseOptions = {},
  ): Promise<LeaseAcquireResult> {
    const key = leaseKey.trim();
    if (!key) {
      throw new Error('leaseKey must be a non-empty string');
    }
    const now = this.nowMs();
    const ttlMs = Math.max(100, Math.floor(options.ttlMs ?? this.defaultTtlMs));
    const existing = this.state.leases.get(key);
    const existingUntilMs = existing ? Date.parse(existing.leaseUntil) : 0;

    if (
      existing &&
      Number.isFinite(existingUntilMs) &&
      existingUntilMs > now &&
      existing.holderId !== this.holderId
    ) {
      return {
        acquired: false,
        currentHolderId: existing.holderId,
        leaseUntil: existing.leaseUntil,
      };
    }

    const record: DistributedLeaseRecord = {
      leaseKey: key,
      holderId: this.holderId,
      fenceToken: existing ? existing.fenceToken + 1 : 1,
      leaseUntil: new Date(now + ttlMs).toISOString(),
      metadata: { ...(options.metadata ?? {}) },
      updatedAt: new Date(now).toISOString(),
    };
    this.state.leases.set(key, record);

    let current = record;
    const lease: ActiveLeaseHandle = {
      leaseKey: current.leaseKey,
      holderId: current.holderId,
      fenceToken: current.fenceToken,
      get leaseUntil() {
        return current.leaseUntil;
      },
      metadata: current.metadata,
      renew: async (nextTtlMs?: number): Promise<boolean> => {
        const renewed = await this.renew(current.leaseKey, current.fenceToken, nextTtlMs ?? ttlMs);
        if (!renewed) {
          return false;
        }
        current = renewed;
        return true;
      },
      release: async (): Promise<boolean> => {
        return this.release(current.leaseKey, current.fenceToken);
      },
    };

    return { acquired: true, lease };
  }

  async renew(
    leaseKey: string,
    fenceToken: number,
    ttlMs: number = this.defaultTtlMs,
  ): Promise<DistributedLeaseRecord | null> {
    const key = leaseKey.trim();
    const existing = this.state.leases.get(key);
    if (!existing || existing.holderId !== this.holderId || existing.fenceToken !== fenceToken) {
      return null;
    }
    const now = this.nowMs();
    const updated: DistributedLeaseRecord = {
      ...existing,
      leaseUntil: new Date(now + Math.max(100, Math.floor(ttlMs))).toISOString(),
      updatedAt: new Date(now).toISOString(),
    };
    this.state.leases.set(key, updated);
    return updated;
  }

  async release(leaseKey: string, fenceToken: number): Promise<boolean> {
    const key = leaseKey.trim();
    const existing = this.state.leases.get(key);
    if (!existing || existing.holderId !== this.holderId || existing.fenceToken !== fenceToken) {
      return false;
    }
    const nowIso = new Date(this.nowMs()).toISOString();
    this.state.leases.set(key, {
      ...existing,
      leaseUntil: nowIso,
      updatedAt: nowIso,
    });
    return true;
  }

  async inspect(leaseKey: string): Promise<DistributedLeaseRecord | null> {
    return this.state.leases.get(leaseKey.trim()) ?? null;
  }

  async withLease<T>(
    leaseKey: string,
    fn: (lease: ActiveLeaseHandle) => Promise<T>,
    options?: WithLeaseOptions,
  ): Promise<WithLeaseResult<T>> {
    return runWithManagedLease(this, leaseKey, fn, this.defaultTtlMs, options);
  }

  async withTransactionLock<T>(
    lockKey: string,
    fn: () => Promise<T>,
    options: TransactionLockOptions = {},
  ): Promise<TransactionLockResult<T>> {
    const key = lockKey.trim();
    if (!key) {
      throw new Error('lockKey must be a non-empty string');
    }

    if (this.state.activeTxLocks.has(key)) {
      if (options.tryOnly) {
        return { acquired: false, reason: 'lock_busy' };
      }

      const waitTimeoutMs = options.waitTimeoutMs;
      const acquiredAfterWait = await new Promise<boolean>((resolve) => {
        const queue = this.state.txWaitQueues.get(key) ?? [];
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const wake = () => {
          if (settled) {
            return;
          }
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
          }
          resolve(true);
        };

        queue.push(wake);
        this.state.txWaitQueues.set(key, queue);

        if (waitTimeoutMs !== undefined && waitTimeoutMs >= 0) {
          timer = setTimeout(() => {
            if (settled) {
              return;
            }
            settled = true;
            const currentQueue = this.state.txWaitQueues.get(key);
            if (currentQueue) {
              const idx = currentQueue.indexOf(wake);
              if (idx >= 0) {
                currentQueue.splice(idx, 1);
              }
            }
            resolve(false);
          }, waitTimeoutMs);
          timer.unref?.();
        }
      });

      if (!acquiredAfterWait) {
        return { acquired: false, reason: 'lock_busy' };
      }
    } else {
      this.state.activeTxLocks.add(key);
    }

    try {
      const value = await fn();
      return { acquired: true, value };
    } finally {
      const queue = this.state.txWaitQueues.get(key);
      const next = queue?.shift();
      if (next) {
        // Keep activeTxLocks held and transfer ownership directly to next waiter in FIFO order.
        next();
      } else {
        this.state.txWaitQueues.delete(key);
        this.state.activeTxLocks.delete(key);
      }
    }
  }
}
