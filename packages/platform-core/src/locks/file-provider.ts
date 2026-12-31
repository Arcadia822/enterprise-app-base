import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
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

export interface FileLockManagerOptions {
  readonly lockDir: string;
  readonly holderId?: string;
  readonly defaultTtlMs?: number;
  readonly staleMutexMs?: number;
  readonly nowMs?: () => number;
}

function keyToFileHash(key: string): string {
  return createHash('sha256').update(key.trim(), 'utf8').digest('hex').slice(0, 32);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Atomic file-based lock & lease provider (`topologyScope: 'single-host'`).
 * Uses exclusive `O_CREAT | O_EXCL` (`'wx'`) lockfiles + atomic temp-file-write & rename
 * JSON lease state for cross-process mutual exclusion on a single host (Zero-Docker file mode).
 */
export class FileLockManager implements LockManager {
  readonly driver = 'file' as const;
  readonly topologyScope: LockTopologyScope = 'single-host';
  readonly holderId: string;
  private readonly lockDir: string;
  private readonly defaultTtlMs: number;
  private readonly staleMutexMs: number;
  private readonly nowMs: () => number;

  constructor(options: FileLockManagerOptions) {
    if (!options.lockDir || !options.lockDir.trim()) {
      throw new Error('FileLockManager requires a non-empty lockDir');
    }
    this.lockDir = options.lockDir.trim();
    this.holderId = options.holderId?.trim() || generateDefaultHolderId();
    this.defaultTtlMs = Math.max(100, Math.floor(options.defaultTtlMs ?? 60_000));
    this.staleMutexMs = Math.max(1_000, Math.floor(options.staleMutexMs ?? 30_000));
    this.nowMs = options.nowMs ?? (() => Date.now());
    mkdirSync(this.lockDir, { recursive: true });
  }

  private leaseFilePath(leaseKey: string): string {
    return join(this.lockDir, `lease-${keyToFileHash(leaseKey)}.json`);
  }

  private mutexFilePath(prefix: 'lease' | 'tx', key: string): string {
    return join(this.lockDir, `${prefix}-${keyToFileHash(key)}.lock`);
  }

  private tryCreateExclusiveLockFile(lockPath: string): boolean {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify({ holderId: this.holderId, pid: process.pid, ts: this.nowMs() }),
          'utf8',
        );
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      const code = (err as { readonly code?: string } | null)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
      // Clean up abandoned lockfiles older than staleMutexMs
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > this.staleMutexMs) {
          unlinkSync(lockPath);
          return this.tryCreateExclusiveLockFile(lockPath);
        }
      } catch {
        // Another process cleaned or modified the lockfile concurrently.
      }
      return false;
    }
  }

  private async withExclusiveLockFile<T>(
    lockPath: string,
    fn: () => Promise<T> | T,
    options: { readonly tryOnly?: boolean; readonly waitTimeoutMs?: number } = {},
  ): Promise<{ readonly acquired: true; readonly value: T } | { readonly acquired: false }> {
    mkdirSync(this.lockDir, { recursive: true });
    const deadline =
      options.waitTimeoutMs !== undefined ? Date.now() + Math.max(0, options.waitTimeoutMs) : null;

    while (!this.tryCreateExclusiveLockFile(lockPath)) {
      if (options.tryOnly) {
        return { acquired: false };
      }
      if (deadline !== null && Date.now() >= deadline) {
        return { acquired: false };
      }
      await sleepMs(10);
    }

    try {
      const value = await fn();
      return { acquired: true, value };
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        // Already removed.
      }
    }
  }

  private readLeaseRecord(leasePath: string): DistributedLeaseRecord | null {
    if (!existsSync(leasePath)) {
      return null;
    }
    try {
      const raw = JSON.parse(readFileSync(leasePath, 'utf8')) as Partial<DistributedLeaseRecord>;
      if (
        typeof raw.leaseKey !== 'string' ||
        typeof raw.holderId !== 'string' ||
        typeof raw.fenceToken !== 'number' ||
        typeof raw.leaseUntil !== 'string'
      ) {
        return null;
      }
      return {
        leaseKey: raw.leaseKey,
        holderId: raw.holderId,
        fenceToken: raw.fenceToken,
        leaseUntil: raw.leaseUntil,
        metadata:
          raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
            ? (raw.metadata as Readonly<Record<string, unknown>>)
            : {},
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : raw.leaseUntil,
      };
    } catch {
      return null;
    }
  }

  private writeLeaseRecordAtomic(leasePath: string, record: DistributedLeaseRecord): void {
    const tmpPath = `${leasePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, leasePath);
  }

  async tryAcquire(
    leaseKey: string,
    options: AcquireLeaseOptions = {},
  ): Promise<LeaseAcquireResult> {
    const key = leaseKey.trim();
    if (!key) {
      throw new Error('leaseKey must be a non-empty string');
    }
    const leasePath = this.leaseFilePath(key);
    const mutexPath = this.mutexFilePath('lease', key);
    const ttlMs = Math.max(100, Math.floor(options.ttlMs ?? this.defaultTtlMs));

    const outcome = await this.withExclusiveLockFile(
      mutexPath,
      () => {
        const now = this.nowMs();
        const existing = this.readLeaseRecord(leasePath);
        const existingUntilMs = existing ? Date.parse(existing.leaseUntil) : 0;

        if (
          existing &&
          Number.isFinite(existingUntilMs) &&
          existingUntilMs > now &&
          existing.holderId !== this.holderId
        ) {
          return {
            acquired: false as const,
            currentHolderId: existing.holderId,
            leaseUntil: existing.leaseUntil,
          };
        }

        const nextRecord: DistributedLeaseRecord = {
          leaseKey: key,
          holderId: this.holderId,
          fenceToken: existing ? existing.fenceToken + 1 : 1,
          leaseUntil: new Date(now + ttlMs).toISOString(),
          metadata: { ...(options.metadata ?? {}) },
          updatedAt: new Date(now).toISOString(),
        };
        this.writeLeaseRecordAtomic(leasePath, nextRecord);
        return { acquired: true as const, record: nextRecord };
      },
      { waitTimeoutMs: 5_000 },
    );

    if (!outcome.acquired) {
      return { acquired: false, currentHolderId: null, leaseUntil: null };
    }
    if (!outcome.value.acquired) {
      return outcome.value;
    }

    let current = outcome.value.record;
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
    const leasePath = this.leaseFilePath(key);
    const mutexPath = this.mutexFilePath('lease', key);

    const outcome = await this.withExclusiveLockFile(
      mutexPath,
      () => {
        const existing = this.readLeaseRecord(leasePath);
        if (!existing || existing.holderId !== this.holderId || existing.fenceToken !== fenceToken) {
          return null;
        }
        const now = this.nowMs();
        const updated: DistributedLeaseRecord = {
          ...existing,
          leaseUntil: new Date(now + Math.max(100, Math.floor(ttlMs))).toISOString(),
          updatedAt: new Date(now).toISOString(),
        };
        this.writeLeaseRecordAtomic(leasePath, updated);
        return updated;
      },
      { waitTimeoutMs: 5_000 },
    );

    return outcome.acquired ? outcome.value : null;
  }

  async release(leaseKey: string, fenceToken: number): Promise<boolean> {
    const key = leaseKey.trim();
    const leasePath = this.leaseFilePath(key);
    const mutexPath = this.mutexFilePath('lease', key);

    const outcome = await this.withExclusiveLockFile(
      mutexPath,
      () => {
        const existing = this.readLeaseRecord(leasePath);
        if (!existing || existing.holderId !== this.holderId || existing.fenceToken !== fenceToken) {
          return false;
        }
        const nowIso = new Date(this.nowMs()).toISOString();
        this.writeLeaseRecordAtomic(leasePath, {
          ...existing,
          leaseUntil: nowIso,
          updatedAt: nowIso,
        });
        return true;
      },
      { waitTimeoutMs: 5_000 },
    );

    return outcome.acquired && outcome.value;
  }

  async inspect(leaseKey: string): Promise<DistributedLeaseRecord | null> {
    return this.readLeaseRecord(this.leaseFilePath(leaseKey.trim()));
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
    const lockPath = this.mutexFilePath('tx', key);
    const outcome = await this.withExclusiveLockFile(lockPath, fn, {
      tryOnly: options.tryOnly,
      waitTimeoutMs: options.waitTimeoutMs,
    });
    if (!outcome.acquired) {
      return { acquired: false, reason: 'lock_busy' };
    }
    return { acquired: true, value: outcome.value };
  }
}
