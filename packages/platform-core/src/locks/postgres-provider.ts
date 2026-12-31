import { createHash } from 'node:crypto';
import type { PgPoolLike, PgSqlExecutor } from '../control-plane/pg-executor.ts';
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

interface PgDistributedLeaseRow {
  readonly lease_key: string;
  readonly holder_id: string;
  readonly fence_token: number | string;
  readonly lease_until: Date | string;
  readonly metadata: Record<string, unknown> | null;
  readonly updated_at: Date | string;
}

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function mapPgLeaseRow(row: PgDistributedLeaseRow): DistributedLeaseRecord {
  return {
    leaseKey: row.lease_key,
    holderId: row.holder_id,
    fenceToken: Number(row.fence_token),
    leaseUntil: toIsoString(row.lease_until),
    metadata: row.metadata ?? {},
    updatedAt: toIsoString(row.updated_at),
  };
}

/**
 * Deterministically hashes an arbitrary string lock key into a signed 64-bit integer string
 * suitable for PostgreSQL `pg_advisory_xact_lock(bigint)` / `pg_try_advisory_xact_lock(bigint)`.
 */
export function computeAdvisoryLockId64(lockKey: string): string {
  const digest = createHash('sha256').update(lockKey.trim(), 'utf8').digest();
  return digest.readBigInt64BE(0).toString();
}

export interface PostgresLockManagerOptions {
  readonly pool?: PgPoolLike;
  readonly executor?: PgSqlExecutor;
  readonly holderId?: string;
  readonly defaultTtlMs?: number;
  readonly nowMs?: () => number;
}

/**
 * Multi-node PostgreSQL lock & lease provider (`topologyScope: 'multi-node'`).
 * - Distributed leases: atomic `INSERT ... ON CONFLICT (lease_key) DO UPDATE` on
 *   `control.distributed_leases` with monotonic `fence_token`, TTL renewal, and fenced release.
 * - Transactional critical sections: `pg_advisory_xact_lock` / `pg_try_advisory_xact_lock`
 *   scoped strictly to the active PostgreSQL transaction (auto-released on COMMIT/ROLLBACK).
 */
export class PostgresLockManager implements LockManager {
  readonly driver = 'postgres' as const;
  readonly topologyScope: LockTopologyScope = 'multi-node';
  readonly holderId: string;
  private readonly pool?: PgPoolLike;
  private readonly executor: PgSqlExecutor;
  private readonly defaultTtlMs: number;
  private readonly nowMs: () => number;

  constructor(options: PostgresLockManagerOptions) {
    const resolvedExecutor = options.pool ?? options.executor;
    if (!resolvedExecutor) {
      throw new Error('PostgresLockManager requires a PgPoolLike or PgSqlExecutor');
    }
    this.pool = options.pool;
    this.executor = resolvedExecutor;
    this.holderId = options.holderId?.trim() || generateDefaultHolderId();
    this.defaultTtlMs = Math.max(100, Math.floor(options.defaultTtlMs ?? 60_000));
    this.nowMs = options.nowMs ?? (() => Date.now());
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
    const nowIso = new Date(now).toISOString();
    const leaseUntilIso = new Date(now + ttlMs).toISOString();
    const metadataJson = JSON.stringify(options.metadata ?? {});

    const acquiredRes = await this.executor.query<PgDistributedLeaseRow>(
      `INSERT INTO control.distributed_leases (
        lease_key,
        holder_id,
        fence_token,
        lease_until,
        metadata,
        updated_at
      )
      VALUES ($1, $2, 1, $3::timestamptz, $4::jsonb, $5::timestamptz)
      ON CONFLICT (lease_key) DO UPDATE
      SET holder_id = EXCLUDED.holder_id,
          fence_token = control.distributed_leases.fence_token + 1,
          lease_until = EXCLUDED.lease_until,
          metadata = EXCLUDED.metadata,
          updated_at = EXCLUDED.updated_at
      WHERE control.distributed_leases.lease_until <= $5::timestamptz
         OR control.distributed_leases.holder_id = EXCLUDED.holder_id
      RETURNING lease_key, holder_id, fence_token, lease_until, metadata, updated_at;`,
      [key, this.holderId, leaseUntilIso, metadataJson, nowIso],
    );

    const row = acquiredRes.rows[0];
    if (!row) {
      const currentRes = await this.executor.query<
        Pick<PgDistributedLeaseRow, 'holder_id' | 'lease_until'>
      >(
        `SELECT holder_id, lease_until
         FROM control.distributed_leases
         WHERE lease_key = $1
         LIMIT 1;`,
        [key],
      );
      const current = currentRes.rows[0];
      return {
        acquired: false,
        currentHolderId: current?.holder_id ?? null,
        leaseUntil: current ? toIsoString(current.lease_until) : null,
      };
    }

    let current = mapPgLeaseRow(row);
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
    const now = this.nowMs();
    const nowIso = new Date(now).toISOString();
    const leaseUntilIso = new Date(now + Math.max(100, Math.floor(ttlMs))).toISOString();
    const res = await this.executor.query<PgDistributedLeaseRow>(
      `UPDATE control.distributed_leases
       SET lease_until = $4::timestamptz,
           updated_at = $5::timestamptz
       WHERE lease_key = $1
         AND holder_id = $2
         AND fence_token = $3
       RETURNING lease_key, holder_id, fence_token, lease_until, metadata, updated_at;`,
      [leaseKey.trim(), this.holderId, fenceToken, leaseUntilIso, nowIso],
    );
    const row = res.rows[0];
    return row ? mapPgLeaseRow(row) : null;
  }

  async release(leaseKey: string, fenceToken: number): Promise<boolean> {
    const nowIso = new Date(this.nowMs()).toISOString();
    const res = await this.executor.query<{ readonly lease_key: string }>(
      `UPDATE control.distributed_leases
       SET lease_until = $4::timestamptz,
           updated_at = $4::timestamptz
       WHERE lease_key = $1
         AND holder_id = $2
         AND fence_token = $3
       RETURNING lease_key;`,
      [leaseKey.trim(), this.holderId, fenceToken, nowIso],
    );
    return res.rows.length > 0;
  }

  async inspect(leaseKey: string): Promise<DistributedLeaseRecord | null> {
    const res = await this.executor.query<PgDistributedLeaseRow>(
      `SELECT lease_key, holder_id, fence_token, lease_until, metadata, updated_at
       FROM control.distributed_leases
       WHERE lease_key = $1
       LIMIT 1;`,
      [leaseKey.trim()],
    );
    const row = res.rows[0];
    return row ? mapPgLeaseRow(row) : null;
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
    fn: (tx?: PgSqlExecutor) => Promise<T>,
    options: TransactionLockOptions = {},
  ): Promise<TransactionLockResult<T>> {
    const key = lockKey.trim();
    if (!key) {
      throw new Error('lockKey must be a non-empty string');
    }
    if (!this.pool) {
      throw new Error(
        'PostgresLockManager.withTransactionLock requires a PgPoolLike with transaction support',
      );
    }

    const advisoryId = computeAdvisoryLockId64(key);
    return this.pool.withTransaction(async (tx) => {
      if (options.tryOnly) {
        const lockRes = await tx.query<{ readonly acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired;',
          [advisoryId],
        );
        if (lockRes.rows[0]?.acquired !== true) {
          return { acquired: false as const, reason: 'lock_busy' as const };
        }
      } else {
        if (options.waitTimeoutMs !== undefined && Number.isFinite(options.waitTimeoutMs)) {
          const timeoutMs = Math.max(1, Math.floor(options.waitTimeoutMs));
          await tx.query('SELECT set_config($1, $2, true);', ['lock_timeout', `${timeoutMs}ms`]);
        }
        await tx.query('SELECT pg_advisory_xact_lock($1::bigint);', [advisoryId]);
      }

      const value = await fn(tx);
      return { acquired: true as const, value };
    });
  }
}
