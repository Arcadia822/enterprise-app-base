import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  ReportRoutineRecord,
  ReportRoutineRunResponse,
  ReportTickItemResult,
  ReportTickSummary,
} from '@local-bi/contracts';
import type { ControlPlaneStore } from '../control-plane/store.ts';
import { computeNextRunAtIso } from './schedule.ts';

export const DEFAULT_REPORT_SCHEDULER_INTERVAL_MS = 30_000;
export const DEFAULT_REPORT_LEASE_TTL_MS = 5 * 60_000;

export type ReportDueRoutineExecutionOutcome =
  | void
  | { readonly status: 'ok'; readonly response: ReportRoutineRunResponse }
  | { readonly status: 'deleted' }
  | { readonly status: 'lease_lost' }
  | { readonly status: 'skipped'; readonly reason: string };

export interface ReportDueRoutineExecutionContext {
  readonly leaseKey: string;
  readonly scheduledSlot: string;
  readonly ownerId: string;
  readonly fenceToken: number;
}

export interface RunReportScheduleTickOptions {
  readonly domainId: string;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly executeDueRoutine: (
    routine: ReportRoutineRecord,
    ctx: ReportDueRoutineExecutionContext,
  ) => Promise<ReportDueRoutineExecutionOutcome>;
  readonly ownerId?: string;
  readonly leaseTtlMs?: number;
  readonly nowMs?: () => number;
  readonly shouldStop?: () => boolean;
}

export interface ReportRoutineSchedulerOptions {
  readonly domainId: string;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly executeDueRoutine: (
    routine: ReportRoutineRecord,
    ctx: ReportDueRoutineExecutionContext,
  ) => Promise<ReportDueRoutineExecutionOutcome>;
  readonly intervalMs?: number;
  readonly leaseTtlMs?: number;
  readonly ownerId?: string;
  readonly nowMs?: () => number;
}

export interface ReportRoutineScheduler {
  start(): void;
  stop(): void;
  tick(): Promise<number>;
  tickWithSummary(): Promise<ReportTickSummary>;
  isRunning(): boolean;
}

export function buildReportLeaseKey(
  domainId: string,
  routineId: string,
  scheduledSlotIso: string,
): string {
  const parsed = Date.parse(scheduledSlotIso);
  const normalizedSlot = Number.isFinite(parsed)
    ? new Date(parsed).toISOString()
    : scheduledSlotIso.trim();
  return `${encodeURIComponent(domainId.trim())}:${encodeURIComponent(routineId.trim())}:${normalizedSlot}`;
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function resolveReportCronSecrets(options?: {
  readonly cronSecret?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): readonly string[] {
  if (options?.cronSecret !== undefined) {
    const trimmed = options.cronSecret.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  const env = options?.env ?? process.env;
  const secrets: string[] = [];
  for (const key of ['INTERNAL_CRON_SECRET', 'CRON_SECRET'] as const) {
    const raw = env[key];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0 && !secrets.includes(trimmed)) {
        secrets.push(trimmed);
      }
    }
  }
  return secrets;
}

export type ReportCronAuthResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 401 | 503;
      readonly code: 'AUTH_REQUIRED' | 'CONTROL_PLANE_UNAVAILABLE';
      readonly message: string;
    };

export function verifyReportCronAuthorization(
  authorizationHeader: string | readonly string[] | undefined,
  configuredSecrets: readonly string[],
): ReportCronAuthResult {
  const validSecrets = configuredSecrets.map((s) => s.trim()).filter((s) => s.length > 0);
  if (validSecrets.length === 0) {
    return {
      ok: false,
      status: 503,
      code: 'CONTROL_PLANE_UNAVAILABLE',
      message: 'Internal report cron secret is not configured',
    };
  }

  let rawHeader: string | undefined;
  if (Array.isArray(authorizationHeader)) {
    if (authorizationHeader.length !== 1) {
      return {
        ok: false,
        status: 401,
        code: 'AUTH_REQUIRED',
        message: 'Invalid cron authorization header',
      };
    }
    rawHeader = authorizationHeader[0];
  } else if (typeof authorizationHeader === 'string') {
    rawHeader = authorizationHeader;
  }

  if (typeof rawHeader !== 'string') {
    return {
      ok: false,
      status: 401,
      code: 'AUTH_REQUIRED',
      message: 'Missing cron bearer token',
    };
  }
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(rawHeader);
  if (!match || !match[1]) {
    return {
      ok: false,
      status: 401,
      code: 'AUTH_REQUIRED',
      message: 'Invalid cron authorization header format',
    };
  }

  const candidateDigest = sha256Digest(match[1]);
  let matched = false;
  for (const secret of validSecrets) {
    const expectedDigest = sha256Digest(secret);
    if (timingSafeEqual(candidateDigest, expectedDigest)) {
      matched = true;
    }
  }
  if (!matched) {
    return {
      ok: false,
      status: 401,
      code: 'AUTH_REQUIRED',
      message: 'Invalid cron bearer token',
    };
  }
  return { ok: true };
}

export async function runReportScheduleTick(
  options: RunReportScheduleTickOptions,
): Promise<ReportTickSummary> {
  const hasCustomClock = options.nowMs !== undefined;
  const nowFn = options.nowMs ?? (() => Date.now());
  const tickedAt = new Date(nowFn()).toISOString();
  const ownerId =
    options.ownerId?.trim() || `sched_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const leaseTtlMs = Math.max(10, Math.floor(options.leaseTtlMs ?? DEFAULT_REPORT_LEASE_TTL_MS));

  const due = await options.controlPlaneStore.listDueReportRoutines(options.domainId, tickedAt);
  const results: ReportTickItemResult[] = [];
  let evaluated = 0;
  let acquired = 0;
  let skippedAlreadyLeased = 0;
  let succeeded = 0;
  let failed = 0;

  for (const routine of due) {
    if (options.shouldStop?.()) {
      break;
    }
    if (!routine.nextRunAt) {
      continue;
    }
    evaluated += 1;
    const slotMs = Date.parse(routine.nextRunAt);
    const scheduledSlot = Number.isFinite(slotMs)
      ? new Date(slotMs).toISOString()
      : routine.nextRunAt;
    const leaseKey = buildReportLeaseKey(options.domainId, routine.id, scheduledSlot);

    let leaseResult: Awaited<ReturnType<ControlPlaneStore['tryAcquireReportLease']>>;
    try {
      leaseResult = await options.controlPlaneStore.tryAcquireReportLease({
        leaseKey,
        domainId: options.domainId,
        routineId: routine.id,
        scheduledSlot,
        ownerId,
        leaseTtlMs,
        ...(hasCustomClock ? { nowIso: new Date(nowFn()).toISOString() } : {}),
      });
    } catch (err) {
      const pgCode = (err as { readonly code?: string } | null)?.code;
      if (pgCode === '23503') {
        results.push({
          routineId: routine.id,
          scheduledSlot,
          leaseKey,
          status: 'deleted',
        });
        continue;
      }
      failed += 1;
      results.push({
        routineId: routine.id,
        scheduledSlot,
        leaseKey,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (!leaseResult.acquired || !leaseResult.lease) {
      // Self-heal stale routine.nextRunAt if the slot's lease already reached a terminal state,
      // preventing permanent absorbing deadlocks while still skipping duplicate execution.
      if (
        leaseResult.lease &&
        (leaseResult.lease.status === 'completed' || leaseResult.lease.status === 'failed') &&
        routine.nextRunAt === scheduledSlot
      ) {
        const advanceFromMs = Math.max(nowFn(), Number.isFinite(slotMs) ? slotMs : nowFn());
        await options.controlPlaneStore
          .advanceReportRoutineSchedule(
            routine.ownerUserId,
            routine.domainId,
            routine.id,
            null,
            (latest) => computeNextRunAtIso(latest.schedule, latest.enabled, advanceFromMs),
            scheduledSlot,
          )
          .catch(() => null);
      }
      skippedAlreadyLeased += 1;
      results.push({
        routineId: routine.id,
        scheduledSlot,
        leaseKey,
        status: 'skipped_already_leased',
      });
      continue;
    }

    const fenceToken = leaseResult.lease.fenceToken;
    acquired += 1;

    let outcome: ReportDueRoutineExecutionOutcome;
    try {
      outcome = await options.executeDueRoutine(routine, {
        leaseKey,
        scheduledSlot,
        ownerId,
        fenceToken,
      });
    } catch (err) {
      // Only release lease if executeDueRoutine threw before completing execution.
      await options.controlPlaneStore
        .releaseReportLease(leaseKey, ownerId, fenceToken)
        .catch(() => false);
      failed += 1;
      results.push({
        routineId: routine.id,
        scheduledSlot,
        leaseKey,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (outcome !== undefined && outcome.status === 'deleted') {
      await options.controlPlaneStore
        .releaseReportLease(leaseKey, ownerId, fenceToken)
        .catch(() => false);
      results.push({
        routineId: routine.id,
        scheduledSlot,
        leaseKey,
        status: 'deleted',
      });
      continue;
    }

    if (outcome !== undefined && outcome.status === 'lease_lost') {
      skippedAlreadyLeased += 1;
      results.push({
        routineId: routine.id,
        scheduledSlot,
        leaseKey,
        status: 'skipped_already_leased',
        error: 'Lease ownership lost before completion',
      });
      continue;
    }

    // Complete the lease OUTSIDE the executeDueRoutine try/catch so a transient lease
    // persistence error never deletes the lease lock after the report was already delivered.
    try {
      if (outcome === undefined) {
        const completed = await options.controlPlaneStore.completeReportLease({
          leaseKey,
          ownerId,
          fenceToken,
          status: 'completed',
          completedAt: new Date(nowFn()).toISOString(),
        });
        if (!completed) {
          skippedAlreadyLeased += 1;
          results.push({
            routineId: routine.id,
            scheduledSlot,
            leaseKey,
            status: 'skipped_already_leased',
            error: 'Lease ownership lost before completion',
          });
          continue;
        }
        succeeded += 1;
        results.push({
          routineId: routine.id,
          scheduledSlot,
          leaseKey,
          status: 'succeeded',
        });
      } else if (outcome.status === 'skipped') {
        const completed = await options.controlPlaneStore.completeReportLease({
          leaseKey,
          ownerId,
          fenceToken,
          status: 'completed',
          completedAt: new Date(nowFn()).toISOString(),
          error: outcome.reason,
        });
        if (!completed) {
          skippedAlreadyLeased += 1;
          results.push({
            routineId: routine.id,
            scheduledSlot,
            leaseKey,
            status: 'skipped_already_leased',
            error: 'Lease ownership lost before completion',
          });
          continue;
        }
        results.push({
          routineId: routine.id,
          scheduledSlot,
          leaseKey,
          status: 'skipped_unauthorized',
          error: outcome.reason,
        });
      } else if (outcome.response.run.status === 'failed') {
        const completed = await options.controlPlaneStore.completeReportLease({
          leaseKey,
          ownerId,
          fenceToken,
          status: 'failed',
          completedAt: new Date(nowFn()).toISOString(),
          runId: outcome.response.run.runId,
          error: outcome.response.run.error,
        });
        if (!completed) {
          skippedAlreadyLeased += 1;
          results.push({
            routineId: routine.id,
            scheduledSlot,
            leaseKey,
            status: 'skipped_already_leased',
            error: 'Lease ownership lost before completion',
          });
          continue;
        }
        failed += 1;
        results.push({
          routineId: routine.id,
          scheduledSlot,
          leaseKey,
          status: 'failed',
          runId: outcome.response.run.runId,
          deliveryStatus: outcome.response.run.delivery?.status ?? null,
          error: outcome.response.run.error,
        });
      } else {
        const completed = await options.controlPlaneStore.completeReportLease({
          leaseKey,
          ownerId,
          fenceToken,
          status: 'completed',
          completedAt: new Date(nowFn()).toISOString(),
          runId: outcome.response.run.runId,
        });
        if (!completed) {
          skippedAlreadyLeased += 1;
          results.push({
            routineId: routine.id,
            scheduledSlot,
            leaseKey,
            status: 'skipped_already_leased',
            error: 'Lease ownership lost before completion',
          });
          continue;
        }
        succeeded += 1;
        results.push({
          routineId: routine.id,
          scheduledSlot,
          leaseKey,
          status: 'succeeded',
          runId: outcome.response.run.runId,
          deliveryStatus: outcome.response.run.delivery?.status ?? null,
        });
      }
    } catch (err) {
      failed += 1;
      results.push({
        routineId: routine.id,
        scheduledSlot,
        leaseKey,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    ok: true,
    domainId: options.domainId,
    ownerId,
    tickedAt,
    evaluated,
    acquired,
    skippedAlreadyLeased,
    succeeded,
    failed,
    results,
  };
}

export function createReportRoutineScheduler(
  options: ReportRoutineSchedulerOptions,
): ReportRoutineScheduler {
  const intervalMs = Math.max(50, options.intervalMs ?? DEFAULT_REPORT_SCHEDULER_INTERVAL_MS);
  const hasCustomClock = options.nowMs !== undefined;
  const nowMs = options.nowMs ?? (() => Date.now());
  const baseOwnerId =
    options.ownerId?.trim() || `sched_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let ticking = false;

  const tickWithSummary = async (): Promise<ReportTickSummary> => {
    const tickedAt = new Date(nowMs()).toISOString();
    if (stopped || ticking) {
      return {
        ok: true,
        domainId: options.domainId,
        ownerId: baseOwnerId,
        tickedAt,
        evaluated: 0,
        acquired: 0,
        skippedAlreadyLeased: 0,
        succeeded: 0,
        failed: 0,
        results: [],
      };
    }
    ticking = true;
    try {
      const tickOwnerId = `${baseOwnerId}:${randomUUID().replace(/-/g, '').slice(0, 8)}`;
      return await runReportScheduleTick({
        domainId: options.domainId,
        controlPlaneStore: options.controlPlaneStore,
        executeDueRoutine: options.executeDueRoutine,
        ownerId: tickOwnerId,
        ...(options.leaseTtlMs !== undefined ? { leaseTtlMs: options.leaseTtlMs } : {}),
        ...(hasCustomClock ? { nowMs } : {}),
        shouldStop: () => stopped,
      });
    } finally {
      ticking = false;
    }
  };

  const tick = async (): Promise<number> => {
    const summary = await tickWithSummary();
    return summary.results.filter(
      (r) =>
        r.status === 'succeeded' ||
        r.status === 'skipped_unauthorized' ||
        (r.status === 'failed' && r.runId != null),
    ).length;
  };

  return {
    start() {
      if (stopped || timer !== null) {
        return;
      }
      timer = setInterval(() => {
        if (!stopped) {
          void tick();
        }
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
    tick,
    tickWithSummary,
    isRunning() {
      return !stopped && timer !== null;
    },
  };
}
