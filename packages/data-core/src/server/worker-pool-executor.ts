import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type {
  CompiledDuckDbWhere,
  ServerAnalyticsQueryExecutor,
  ServerAnalyticsQueryInput,
  ServerAnalyticsQueryOutput,
} from '@local-bi/contracts';
import { AnalyticsEngineError } from '../errors.ts';
import {
  buildFilteredTableStatementFromColumns,
  buildOrderBySqlForProjectedCols,
  createDuckDbNodeSlicePruner,
  resolveAllowedOptionalColumns,
  type DuckDbNodeSlicePrunerOptions,
  type PruneParquetBufferInput,
  type PruneParquetBufferResult,
  type QueryParquetRowsInput,
  type QueryParquetRowsResult,
  type ServerSlicePruner,
} from '../server-slice-pruner.ts';
import {
  compileServerTempTableAnalyticsPlan,
  finalizeServerAnalyticsOutput,
} from './analytics-query-executor.ts';

export interface WorkerPoolDataExecutorOptions extends DuckDbNodeSlicePrunerOptions {
  /** Number of worker threads in the DuckDB execution pool (default 2, capped to available cores). */
  readonly poolSize?: number;
  /** Prefer optional native `@duckdb/node-api` inside worker threads when installed (default true). */
  readonly preferNative?: boolean;
  /** `'worker_pool'` (default) runs DuckDB off the main event loop; `'inline'` forces in-process execution. */
  readonly executionMode?: 'worker_pool' | 'inline';
  /** Per-task timeout in milliseconds (default 30_000). */
  readonly taskTimeoutMs?: number;
}

export interface WorkerPoolStats {
  readonly mode: 'worker_pool' | 'inline';
  readonly poolSize: number;
  readonly activeWorkers: number;
  readonly completedTasks: number;
  readonly backendKind: 'native' | 'wasm' | 'unknown';
}

export interface ServerDataExecutor
  extends Omit<ServerSlicePruner, 'executeAnalyticsQuery'>,
    ServerAnalyticsQueryExecutor {
  getPoolStats(): WorkerPoolStats;
  dispose(): Promise<void>;
}

interface PendingRpc {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly onAbort?: () => void;
  readonly signal?: AbortSignal;
}

interface WorkerSlot {
  worker: Worker;
  inFlight: number;
  readonly pending: Map<number, PendingRpc>;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const err = new Error(
    typeof signal.reason === 'string' && signal.reason.trim().length > 0
      ? signal.reason
      : 'Server analytics operation aborted',
  );
  err.name = 'AbortError';
  throw err;
}

function toSafeBytes(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new AnalyticsEngineError('INVALID_QUERY', 'Parquet buffer must be a non-empty Uint8Array');
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const WORKER_SCRIPT_URL = new URL('./duckdb-worker-thread.mjs', import.meta.url);

/**
 * Off-main-thread Worker Thread execution pool for DuckDB Parquet pruning,
 * drilldown, and full SQL pushdown (`POST /api/analytics/query`).
 *
 * - Runs DuckDB inside dedicated `node:worker_threads` workers (preferring optional
 *   native `@duckdb/node-api` when installed, else DuckDB-WASM isolated off the
 *   main Node.js event loop).
 * - Automatically falls back to inline execution if Worker spawning is unavailable
 *   in a restricted runtime, guaranteeing zero regressions under `bun test` and Zero-Docker.
 */
export function createWorkerPoolDataExecutor(
  options: WorkerPoolDataExecutorOptions = {},
): ServerDataExecutor {
  const defaultPoolSize = Math.max(1, Math.min(2, typeof availableParallelism === 'function' ? availableParallelism() : 2));
  const poolSize = Math.max(1, Math.min(8, Math.floor(options.poolSize ?? defaultPoolSize)));
  const taskTimeoutMs = Math.max(1_000, Math.floor(options.taskTimeoutMs ?? 30_000));
  const preferNative = options.preferNative !== false;
  const requestedMode = options.executionMode ?? 'worker_pool';

  const workerScriptPath = fileURLToPath(WORKER_SCRIPT_URL);
  const canUseWorkers =
    requestedMode === 'worker_pool' &&
    typeof Worker === 'function' &&
    existsSync(workerScriptPath);

  let effectiveMode: 'worker_pool' | 'inline' = canUseWorkers ? 'worker_pool' : 'inline';
  let backendKind: 'native' | 'wasm' | 'unknown' = 'unknown';
  let completedTasks = 0;
  let rpcIdCounter = 0;
  let opCounter = 0;
  let disposed = false;

  const slots: WorkerSlot[] = [];
  let inlineFallback: (ServerSlicePruner & ServerAnalyticsQueryExecutor) | null = null;

  const getInlineFallback = (): ServerSlicePruner & ServerAnalyticsQueryExecutor => {
    if (!inlineFallback) {
      inlineFallback = createDuckDbNodeSlicePruner({
        ...(options.distDir ? { distDir: options.distDir } : {}),
        ...(options.tempRootDir ? { tempRootDir: options.tempRootDir } : {}),
      });
    }
    return inlineFallback;
  };

  const failSlotPending = (slot: WorkerSlot, reason: Error): void => {
    for (const [id, pending] of slot.pending.entries()) {
      clearTimeout(pending.timer);
      if (pending.signal && pending.onAbort) {
        pending.signal.removeEventListener('abort', pending.onAbort);
      }
      slot.pending.delete(id);
      pending.reject(reason);
    }
    slot.inFlight = 0;
  };

  const spawnWorkerSlot = (): WorkerSlot => {
    const worker = new Worker(WORKER_SCRIPT_URL, {
      workerData: {
        ...(options.distDir ? { distDir: path.resolve(options.distDir) } : {}),
        ...(options.tempRootDir ? { tempRootDir: path.resolve(options.tempRootDir) } : {}),
        preferNative,
      },
    });
    // Ensure idle pool workers never keep Node/Bun CLI or test processes alive on exit.
    worker.unref();

    const slot: WorkerSlot = {
      worker,
      inFlight: 0,
      pending: new Map(),
    };

    worker.on('message', (msg: {
      readonly id?: number;
      readonly ok?: boolean;
      readonly result?: Record<string, unknown>;
      readonly error?: { readonly name?: string; readonly message?: string; readonly code?: string };
    }) => {
      const id = msg?.id;
      if (typeof id !== 'number') return;
      const pending = slot.pending.get(id);
      if (!pending) return;
      slot.pending.delete(id);
      slot.inFlight = Math.max(0, slot.inFlight - 1);
      clearTimeout(pending.timer);
      if (pending.signal && pending.onAbort) {
        pending.signal.removeEventListener('abort', pending.onAbort);
      }

      if (msg.ok) {
        completedTasks += 1;
        const kind = msg.result?.backendKind;
        if (kind === 'native' || kind === 'wasm') {
          backendKind = kind;
        }
        pending.resolve(msg.result ?? {});
      } else {
        const errCode = msg.error?.code;
        const errMsg = msg.error?.message ?? 'DuckDB worker task failed';
        if (
          errCode === 'INVALID_QUERY' ||
          errCode === 'ENGINE_INIT_FAILED' ||
          errCode === 'QUERY_ABORTED'
        ) {
          pending.reject(new AnalyticsEngineError(errCode, errMsg));
        } else {
          pending.reject(new Error(errMsg));
        }
      }
    });

    const handleCrash = (err: Error): void => {
      const idx = slots.indexOf(slot);
      if (idx >= 0) {
        slots.splice(idx, 1);
      }
      failSlotPending(slot, err);
    };

    worker.on('error', (err) => {
      handleCrash(err instanceof Error ? err : new Error(String(err)));
    });
    worker.on('exit', (code) => {
      if (code !== 0 && slot.pending.size > 0) {
        handleCrash(new Error(`DuckDB worker exited unexpectedly with code ${code}`));
      } else {
        const idx = slots.indexOf(slot);
        if (idx >= 0) slots.splice(idx, 1);
      }
    });

    slots.push(slot);
    return slot;
  };

  const acquireSlot = (): WorkerSlot => {
    if (slots.length < poolSize) {
      const idle = slots.find((s) => s.inFlight === 0);
      if (idle) return idle;
      return spawnWorkerSlot();
    }
    let best = slots[0]!;
    for (const s of slots) {
      if (s.inFlight < best.inFlight) {
        best = s;
      }
    }
    return best;
  };

  const callWorker = async (
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    throwIfAborted(signal);
    if (disposed) {
      throw new AnalyticsEngineError('ENGINE_TERMINATED', 'Server data executor has been disposed');
    }

    let slot: WorkerSlot;
    try {
      slot = acquireSlot();
    } catch {
      effectiveMode = 'inline';
      throw new Error('__FALLBACK_INLINE__');
    }

    const id = ++rpcIdCounter;
    slot.inFlight += 1;

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!slot.pending.delete(id)) return;
        slot.inFlight = Math.max(0, slot.inFlight - 1);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        reject(new AnalyticsEngineError('QUERY_ABORTED', `DuckDB worker task timed out after ${taskTimeoutMs}ms`));
      }, taskTimeoutMs);
      timer.unref?.();

      const onAbort = signal
        ? () => {
            if (!slot.pending.delete(id)) return;
            slot.inFlight = Math.max(0, slot.inFlight - 1);
            clearTimeout(timer);
            const reason =
              signal.reason instanceof Error
                ? signal.reason
                : Object.assign(new Error('Server analytics operation aborted'), { name: 'AbortError' });
            reject(reason);
          }
        : undefined;

      if (signal && onAbort) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      slot.pending.set(id, { resolve, reject, timer, onAbort, signal });
      slot.worker.postMessage({ ...payload, id });
    });
  };

  const inspectColumnsViaWorker = async (
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<readonly string[]> => {
    const opId = `${++opCounter}_${randomUUID().replace(/-/g, '')}`;
    const res = await callWorker(
      { op: 'inspect', inFileName: `inspect_${opId}.parquet`, bytes },
      signal,
    );
    return Array.isArray(res.columns) ? (res.columns as string[]) : [];
  };

  const executor: ServerDataExecutor = {
    getPoolStats(): WorkerPoolStats {
      return {
        mode: effectiveMode,
        poolSize: effectiveMode === 'worker_pool' ? poolSize : 1,
        activeWorkers: slots.length,
        completedTasks,
        backendKind,
      };
    },

    async inspectParquetColumns(bytes: Uint8Array): Promise<readonly string[]> {
      const safeBytes = toSafeBytes(bytes);
      if (effectiveMode === 'inline') {
        return getInlineFallback().inspectParquetColumns!(safeBytes);
      }
      try {
        return await inspectColumnsViaWorker(safeBytes);
      } catch (err) {
        if (err instanceof Error && err.message === '__FALLBACK_INLINE__') {
          return getInlineFallback().inspectParquetColumns!(safeBytes);
        }
        throw err;
      }
    },

    async pruneParquetBuffer(input: PruneParquetBufferInput): Promise<PruneParquetBufferResult> {
      throwIfAborted(input.signal);
      const safeBytes = toSafeBytes(input.bytes);
      if (effectiveMode === 'inline') {
        return getInlineFallback().pruneParquetBuffer(input);
      }

      const allowedOptionalColumns = resolveAllowedOptionalColumns(input.optionalColumns);
      const opId = `${++opCounter}_${randomUUID().replace(/-/g, '')}`;
      const inFileName = `prune_in_${opId}.parquet`;
      const tempTableName = `tmp_prune_${opId}`;

      try {
        const effectiveWhere: CompiledDuckDbWhere = input.compiledWhere.allowed
          ? input.compiledWhere
          : { allowed: false, sql: '1 = 0', params: [] };

        if (
          effectiveWhere.sql.trim() === '1 = 1' &&
          effectiveWhere.params.length === 0 &&
          input.allowedColumns === undefined &&
          (input.excludedColumns === undefined || input.excludedColumns.length === 0) &&
          (input.valueRemaps === undefined || input.valueRemaps.length === 0)
        ) {
          const res = await callWorker(
            {
              op: 'prune',
              inFileName,
              bytes: safeBytes,
              passthroughCountSql: `SELECT COUNT(*)::DOUBLE AS row_count FROM read_parquet('${inFileName}')`,
            },
            input.signal,
          );
          return {
            bytes: res.bytes instanceof Uint8Array ? res.bytes : new Uint8Array(safeBytes),
            rowCount: Number(res.rowCount ?? 0),
          };
        }

        const existingCols = new Set(await inspectColumnsViaWorker(safeBytes, input.signal));
        const built = buildFilteredTableStatementFromColumns({
          existingCols,
          inFileName,
          tempTableName,
          compiledWhere: effectiveWhere,
          allowedOptionalColumns,
          ...(input.allowedColumns !== undefined ? { allowedColumns: input.allowedColumns } : {}),
          ...(input.excludedColumns !== undefined ? { excludedColumns: input.excludedColumns } : {}),
          ...(input.valueRemaps !== undefined && input.valueRemaps.length > 0
            ? { valueRemaps: input.valueRemaps }
            : {}),
        });

        const res = await callWorker(
          {
            op: 'prune',
            inFileName,
            tempTableName,
            bytes: safeBytes,
            createTempSql: built.sql,
            createTempParams: built.params,
          },
          input.signal,
        );
        return {
          bytes: res.bytes instanceof Uint8Array ? res.bytes : new Uint8Array(),
          rowCount: Number(res.rowCount ?? 0),
        };
      } catch (err) {
        if (err instanceof Error && err.message === '__FALLBACK_INLINE__') {
          return getInlineFallback().pruneParquetBuffer(input);
        }
        throw err;
      }
    },

    async queryParquetRows(input: QueryParquetRowsInput): Promise<QueryParquetRowsResult> {
      throwIfAborted(input.signal);
      const safeBytes = toSafeBytes(input.bytes);
      if (!input.compiledWhere.allowed || input.compiledWhere.sql.trim() === '1 = 0') {
        return { rows: [], totalCount: 0 };
      }
      if (effectiveMode === 'inline') {
        return getInlineFallback().queryParquetRows(input);
      }

      const allowedOptionalColumns = resolveAllowedOptionalColumns(input.optionalColumns);
      const limit = Number.isInteger(input.limit) && input.limit > 0 ? input.limit : 1;
      const offset = Number.isInteger(input.offset) && input.offset >= 0 ? input.offset : 0;
      const opId = `${++opCounter}_${randomUUID().replace(/-/g, '')}`;
      const inFileName = `query_in_${opId}.parquet`;
      const tempTableName = `tmp_query_${opId}`;

      try {
        const existingCols = new Set(await inspectColumnsViaWorker(safeBytes, input.signal));
        const built = buildFilteredTableStatementFromColumns({
          existingCols,
          inFileName,
          tempTableName,
          compiledWhere: input.compiledWhere,
          allowedOptionalColumns,
          ...(input.allowedColumns !== undefined ? { allowedColumns: input.allowedColumns } : {}),
          ...(input.excludedColumns !== undefined ? { excludedColumns: input.excludedColumns } : {}),
        });
        const orderBySql = buildOrderBySqlForProjectedCols(built.projectedCols, input.orderBy);

        const res = await callWorker(
          {
            op: 'query',
            inFileName,
            tempTableName,
            bytes: safeBytes,
            createTempSql: built.sql,
            createTempParams: built.params,
            countSql: `SELECT COUNT(*)::DOUBLE AS total_count FROM ${tempTableName}`,
            countParams: [],
            dataSql: `SELECT * FROM ${tempTableName} ${orderBySql} LIMIT ${limit} OFFSET ${offset}`,
            dataParams: [],
          },
          input.signal,
        );
        return {
          rows: Array.isArray(res.rows) ? (res.rows as Record<string, unknown>[]) : [],
          totalCount: Number(res.totalCount ?? 0),
        };
      } catch (err) {
        if (err instanceof Error && err.message === '__FALLBACK_INLINE__') {
          return getInlineFallback().queryParquetRows(input);
        }
        throw err;
      }
    },

    async executeAnalyticsQuery(
      input: ServerAnalyticsQueryInput,
    ): Promise<ServerAnalyticsQueryOutput> {
      throwIfAborted(input.signal);
      const startMs = performance.now();
      const safeBytes = toSafeBytes(input.bytes);

      if (!input.compiledWhere.allowed || input.compiledWhere.sql.trim() === '1 = 0') {
        return {
          rows: [],
          total: 0,
          columns: [],
          nextCursor: null,
          truncated: false,
          latencyMs: Math.max(0, performance.now() - startMs),
        };
      }

      if (effectiveMode === 'inline') {
        return getInlineFallback().executeAnalyticsQuery(input);
      }

      const allowedOptionalColumns = resolveAllowedOptionalColumns(input.optionalColumns);
      const opId = `${++opCounter}_${randomUUID().replace(/-/g, '')}`;
      const inFileName = `analytics_in_${opId}.parquet`;
      const tempTableName = `tmp_analytics_${opId}`;

      try {
        const existingCols = new Set(await inspectColumnsViaWorker(safeBytes, input.signal));
        const built = buildFilteredTableStatementFromColumns({
          existingCols,
          inFileName,
          tempTableName,
          compiledWhere: input.compiledWhere,
          allowedOptionalColumns,
          ...(input.allowedColumns !== undefined ? { allowedColumns: input.allowedColumns } : {}),
          ...(input.excludedColumns !== undefined ? { excludedColumns: input.excludedColumns } : {}),
        });

        if (built.projectedCols.size === 0) {
          return {
            rows: [],
            total: 0,
            columns: [],
            nextCursor: null,
            truncated: false,
            latencyMs: Math.max(0, performance.now() - startMs),
          };
        }

        const plan = compileServerTempTableAnalyticsPlan({
          tempTableName,
          spec: input.spec,
          projectedColumns: built.projectedCols,
        });

        if (!plan.allowed) {
          return {
            rows: [],
            total: 0,
            columns: [],
            nextCursor: null,
            truncated: false,
            latencyMs: Math.max(0, performance.now() - startMs),
          };
        }

        const res = await callWorker(
          {
            op: 'query',
            inFileName,
            tempTableName,
            bytes: safeBytes,
            createTempSql: built.sql,
            createTempParams: built.params,
            ...(plan.countSql ? { countSql: plan.countSql, countParams: plan.countParams ?? [] } : {}),
            dataSql: plan.dataSql,
            dataParams: plan.dataParams,
          },
          input.signal,
        );

        return finalizeServerAnalyticsOutput({
          plan,
          rows: Array.isArray(res.rows) ? (res.rows as Record<string, unknown>[]) : [],
          columns: Array.isArray(res.columns) ? (res.columns as string[]) : [],
          totalCount: Number(res.totalCount ?? 0),
          startMs,
        });
      } catch (err) {
        if (err instanceof Error && err.message === '__FALLBACK_INLINE__') {
          return getInlineFallback().executeAnalyticsQuery(input);
        }
        throw err;
      }
    },

    async dispose(): Promise<void> {
      disposed = true;
      const toTerminate = slots.splice(0, slots.length);
      for (const slot of toTerminate) {
        failSlotPending(slot, new AnalyticsEngineError('ENGINE_TERMINATED', 'Worker pool disposed'));
        try {
          await slot.worker.terminate();
        } catch {}
      }
    },
  };

  return executor;
}

export async function executeServerAnalyticsQuery(
  input: ServerAnalyticsQueryInput,
  executor?: ServerAnalyticsQueryExecutor,
): Promise<ServerAnalyticsQueryOutput> {
  const target = executor ?? createDuckDbNodeSlicePruner();
  return target.executeAnalyticsQuery(input);
}
