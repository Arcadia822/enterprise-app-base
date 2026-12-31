import {
  DEFAULT_INTERACTIVE_MAX_ROWS,
  type DataChangeEvent,
  type DataEngine,
  type DataEngineCapabilities,
  type DataExecutionOptions,
  type DataMutationResult,
  type DataMutationSpec,
  type DataQuerySpec,
  type DataResult,
} from '@local-bi/contracts';
import { AnalyticsEngineError } from '../errors.ts';
import { evaluateDataQueryInMemory, InvertedTokenIndex } from './filter-eval.ts';

export interface InteractiveRemoteMutateResponse<TRecord = Record<string, unknown>> {
  readonly ok: boolean;
  readonly recordId?: string;
  readonly record?: TRecord | null;
  readonly version?: number;
  readonly conflict?: {
    readonly code: string;
    readonly expectedVersion?: number;
    readonly actualVersion?: number;
  };
}

export interface InteractiveRemoteStreamEvent {
  readonly dataset: string;
  readonly kind: 'upsert' | 'delete' | 'invalidate';
  readonly recordId?: string;
  readonly record?: Readonly<Record<string, unknown>>;
  readonly version?: number;
}

/**
 * Pluggable remote REST / SSE transport for `InteractiveDataEngine`.
 * Enables zero-WASM optimistic mutations backed by relational OLTP / REST APIs
 * and live SSE push updates.
 */
export interface InteractiveRemoteTransport {
  fetchDataset?(
    dataset: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly Record<string, unknown>[]>;
  mutate?<TRecord = Record<string, unknown>, TPayload = Record<string, unknown>>(
    spec: DataMutationSpec<TPayload>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<InteractiveRemoteMutateResponse<TRecord>>;
  connectStream?(
    dataset: string,
    onEvent: (event: InteractiveRemoteStreamEvent) => void,
  ): () => void;
}

export interface InteractiveDataEngineOptions {
  readonly idField?: string;
  readonly versionField?: string;
  readonly searchFieldsByDataset?: Readonly<Record<string, readonly string[]>>;
  readonly initialDatasets?: Readonly<Record<string, readonly Record<string, unknown>[]>>;
  readonly transport?: InteractiveRemoteTransport;
  readonly maxRecommendedRows?: number;
  readonly idGenerator?: (dataset: string) => string;
}

interface DatasetBucket {
  readonly rows: Map<string, Record<string, unknown>>;
  readonly index: InvertedTokenIndex;
  readonly version: number;
  hydrated: boolean;
}

export class InteractiveDataEngine implements DataEngine {
  readonly id = 'interactive' as const;
  readonly capabilities: DataEngineCapabilities;

  private readonly idField: string;
  private readonly versionField: string;
  private readonly searchFieldsByDataset: Readonly<Record<string, readonly string[]>>;
  private readonly transport?: InteractiveRemoteTransport;
  private readonly idGenerator: (dataset: string) => string;
  private readonly datasets = new Map<string, DatasetBucket>();
  private readonly listeners = new Map<string, Set<(event: DataChangeEvent) => void>>();
  private readonly streamUnsubscribers = new Map<string, () => void>();
  private readonly idempotencyCache = new Map<string, DataMutationResult<Record<string, unknown>>>();
  private idSeq = 0;

  constructor(options: InteractiveDataEngineOptions = {}) {
    this.idField = options.idField ?? 'id';
    this.versionField = options.versionField ?? 'version';
    this.searchFieldsByDataset = options.searchFieldsByDataset ?? {};
    this.transport = options.transport;
    this.idGenerator =
      options.idGenerator ??
      ((dataset) => {
        this.idSeq += 1;
        return `${dataset}_${Date.now()}_${this.idSeq}`;
      });
    this.capabilities = {
      supportsMutations: true,
      supportsOptimisticUpdates: true,
      supportsOfflineCache: true,
      supportsGroupBy: true,
      supportsPivot: true,
      supportsFunnel: true,
      supportsTimeBucket: true,
      supportsCountDistinct: true,
      supportsBooleanFilters: true,
      supportsFullTextSearch: true,
      supportsCursorPagination: true,
      requiresWasm: false,
      maxRecommendedRows: options.maxRecommendedRows ?? DEFAULT_INTERACTIVE_MAX_ROWS,
    };

    if (options.initialDatasets) {
      for (const [dataset, rows] of Object.entries(options.initialDatasets)) {
        this.seedDataset(dataset, rows);
      }
    }
  }

  hasDataset(dataset: string): boolean {
    const bucket = this.datasets.get(dataset);
    return Boolean(bucket && (bucket.hydrated || bucket.rows.size > 0));
  }

  getDatasetSize(dataset: string): number {
    return this.datasets.get(dataset)?.rows.size ?? 0;
  }

  getDatasetRows<TRow = Record<string, unknown>>(dataset: string): readonly TRow[] {
    const bucket = this.datasets.get(dataset);
    if (!bucket) return [];
    return Array.from(bucket.rows.values()).map((r) => ({ ...r })) as unknown as TRow[];
  }

  seedDataset(dataset: string, rows: readonly Readonly<Record<string, unknown>>[]): void {
    const bucket = this.getOrCreateBucket(dataset);
    bucket.rows.clear();
    bucket.index.clear();
    const searchFields = this.searchFieldsByDataset[dataset];
    for (let i = 0; i < rows.length; i += 1) {
      const row = { ...rows[i]! };
      const id = this.extractRowId(row, dataset, i);
      row[this.idField] = id;
      if (typeof row[this.versionField] !== 'number') {
        row[this.versionField] = 1;
      }
      bucket.rows.set(id, row);
      bucket.index.indexRecord(id, row, searchFields);
    }
    bucket.hydrated = true;
    this.emitChange({
      dataset,
      kind: 'synced',
      timestamp: Date.now(),
    });
  }

  async syncFromRemote(dataset: string, signal?: AbortSignal): Promise<void> {
    if (!this.transport?.fetchDataset) {
      return;
    }
    const remoteRows = await this.transport.fetchDataset(dataset, { signal });
    this.seedDataset(dataset, remoteRows);
  }

  connectRealtime(dataset: string): () => void {
    if (!this.transport?.connectStream) {
      return () => {};
    }
    if (this.streamUnsubscribers.has(dataset)) {
      return this.streamUnsubscribers.get(dataset)!;
    }
    const unsub = this.transport.connectStream(dataset, (ev) => {
      const bucket = this.getOrCreateBucket(ev.dataset || dataset);
      const searchFields = this.searchFieldsByDataset[ev.dataset || dataset];
      if (ev.kind === 'upsert' && ev.record) {
        const id = ev.recordId ?? String(ev.record[this.idField] ?? '');
        if (!id) return;
        const nextRow = { ...ev.record, [this.idField]: id };
        if (ev.version !== undefined) {
          nextRow[this.versionField] = ev.version;
        }
        bucket.rows.set(id, nextRow);
        bucket.index.indexRecord(id, nextRow, searchFields);
        this.emitChange({
          dataset: ev.dataset || dataset,
          kind: 'synced',
          recordIds: [id],
          ...(ev.version !== undefined ? { version: ev.version } : {}),
          timestamp: Date.now(),
        });
      } else if (ev.kind === 'delete' && ev.recordId) {
        bucket.rows.delete(ev.recordId);
        bucket.index.removeRecord(ev.recordId);
        this.emitChange({
          dataset: ev.dataset || dataset,
          kind: 'synced',
          recordIds: [ev.recordId],
          timestamp: Date.now(),
        });
      } else if (ev.kind === 'invalidate') {
        void this.syncFromRemote(ev.dataset || dataset).catch(() => {});
        this.emitChange({
          dataset: ev.dataset || dataset,
          kind: 'invalidated',
          timestamp: Date.now(),
        });
      }
    });
    const cleanup = () => {
      this.streamUnsubscribers.delete(dataset);
      unsub();
    };
    this.streamUnsubscribers.set(dataset, cleanup);
    return cleanup;
  }

  async query<TRow = Record<string, unknown>>(
    spec: DataQuerySpec,
    options?: DataExecutionOptions,
  ): Promise<DataResult<TRow>> {
    if (options?.signal?.aborted) {
      throw new AnalyticsEngineError('QUERY_ABORTED', 'Interactive query aborted');
    }
    const startMs = performance.now();
    let bucket = this.datasets.get(spec.dataset);
    if ((!bucket || !bucket.hydrated) && this.transport?.fetchDataset) {
      await this.syncFromRemote(spec.dataset, options?.signal);
      bucket = this.datasets.get(spec.dataset);
    }

    const rows = bucket ? Array.from(bucket.rows.values()) : [];
    const evaluated = evaluateDataQueryInMemory<TRow>(rows, spec, {
      searchIndex: bucket?.index,
      idField: this.idField,
    });
    const latencyMs = Math.max(0, performance.now() - startMs);

    return {
      rows: evaluated.rows,
      total: evaluated.total,
      columns: evaluated.columns,
      ...(evaluated.page !== undefined ? { page: evaluated.page } : {}),
      ...(evaluated.pageSize !== undefined ? { pageSize: evaluated.pageSize } : {}),
      ...(evaluated.nextCursor !== undefined ? { nextCursor: evaluated.nextCursor } : {}),
      truncated: evaluated.truncated,
      engineId: this.id,
      scenario: 'interactive',
      latencyMs,
      ...(evaluated.funnelStages ? { funnelStages: evaluated.funnelStages } : {}),
    };
  }

  async mutate<TRecord = Record<string, unknown>, TPayload = Record<string, unknown>>(
    spec: DataMutationSpec<TPayload>,
    options?: DataExecutionOptions,
  ): Promise<DataMutationResult<TRecord>> {
    if (options?.signal?.aborted) {
      throw new AnalyticsEngineError('QUERY_ABORTED', 'Interactive mutation aborted');
    }
    const startMs = performance.now();

    if (spec.idempotencyKey) {
      const cacheKey = `${spec.dataset}:${spec.idempotencyKey}`;
      const cached = this.idempotencyCache.get(cacheKey);
      if (cached) {
        return cached as unknown as DataMutationResult<TRecord>;
      }
    }

    const bucket = this.getOrCreateBucket(spec.dataset);
    const searchFields = this.searchFieldsByDataset[spec.dataset];
    const optimistic = spec.optimistic !== false;
    const rawPayload =
      spec.payload && typeof spec.payload === 'object'
        ? (spec.payload as Record<string, unknown>)
        : {};

    const targetId =
      spec.recordId ??
      (typeof rawPayload[this.idField] === 'string' && rawPayload[this.idField]
        ? String(rawPayload[this.idField])
        : spec.op === 'create'
          ? this.idGenerator(spec.dataset)
          : undefined);

    if (!targetId) {
      throw new AnalyticsEngineError(
        'INVALID_QUERY',
        `Mutation "${spec.op}" on "${spec.dataset}" requires recordId`,
      );
    }

    const prevRow = bucket.rows.get(targetId);
    const prevSnapshot = prevRow ? { ...prevRow } : undefined;
    const actualVersion = prevRow && typeof prevRow[this.versionField] === 'number'
      ? Number(prevRow[this.versionField])
      : undefined;

    // Local optimistic concurrency guard before applying
    if (
      spec.op !== 'create' &&
      spec.expectedVersion !== undefined &&
      actualVersion !== undefined &&
      spec.expectedVersion !== actualVersion
    ) {
      return {
        ok: false,
        dataset: spec.dataset,
        op: spec.op,
        recordId: targetId,
        record: (prevSnapshot ?? null) as TRecord | null,
        version: actualVersion,
        engineId: this.id,
        optimistic: false,
        conflict: {
          code: 'VERSION_CONFLICT',
          expectedVersion: spec.expectedVersion,
          actualVersion,
        },
        latencyMs: Math.max(0, performance.now() - startMs),
      };
    }

    if (spec.op !== 'create' && !prevRow && !this.transport?.mutate) {
      return {
        ok: false,
        dataset: spec.dataset,
        op: spec.op,
        recordId: targetId,
        record: null,
        engineId: this.id,
        optimistic: false,
        latencyMs: Math.max(0, performance.now() - startMs),
      };
    }

    // Build optimistic local next state
    let nextRow: Record<string, unknown> | null = null;
    let nextVersion: number;
    if (spec.op === 'create') {
      nextVersion = 1;
      nextRow = {
        ...rawPayload,
        [this.idField]: targetId,
        [this.versionField]: nextVersion,
      };
    } else if (spec.op === 'update') {
      nextVersion = (actualVersion ?? 0) + 1;
      nextRow = {
        ...rawPayload,
        [this.idField]: targetId,
        [this.versionField]: nextVersion,
      };
    } else if (spec.op === 'patch') {
      nextVersion = (actualVersion ?? 0) + 1;
      nextRow = {
        ...prevSnapshot,
        ...rawPayload,
        [this.idField]: targetId,
        [this.versionField]: nextVersion,
      };
    } else {
      nextVersion = actualVersion ?? 1;
      nextRow = null;
    }

    const applyLocalState = (row: Record<string, unknown> | null, id: string): void => {
      if (row === null) {
        bucket.rows.delete(id);
        bucket.index.removeRecord(id);
      } else {
        bucket.rows.set(id, row);
        bucket.index.indexRecord(id, row, searchFields);
      }
      bucket.hydrated = true;
    };

    const rollbackLocalState = (): void => {
      if (prevSnapshot) {
        bucket.rows.set(targetId, prevSnapshot);
        bucket.index.indexRecord(targetId, prevSnapshot, searchFields);
      } else {
        bucket.rows.delete(targetId);
        bucket.index.removeRecord(targetId);
      }
      this.emitChange({
        dataset: spec.dataset,
        kind: 'mutated',
        recordIds: [targetId],
        ...(actualVersion !== undefined ? { version: actualVersion } : {}),
        timestamp: Date.now(),
      });
    };

    if (optimistic) {
      applyLocalState(nextRow, targetId);
      this.emitChange({
        dataset: spec.dataset,
        kind: 'mutated',
        recordIds: [targetId],
        version: nextVersion,
        timestamp: Date.now(),
      });
    }

    if (this.transport?.mutate) {
      try {
        const remote = await this.transport.mutate<TRecord, TPayload>(
          { ...spec, recordId: targetId },
          { signal: options?.signal },
        );
        if (!remote.ok) {
          if (optimistic) {
            rollbackLocalState();
          }
          return {
            ok: false,
            dataset: spec.dataset,
            op: spec.op,
            recordId: remote.recordId ?? targetId,
            record: remote.record ?? null,
            ...(remote.version !== undefined ? { version: remote.version } : {}),
            engineId: this.id,
            optimistic: false,
            ...(remote.conflict ? { conflict: remote.conflict } : {}),
            latencyMs: Math.max(0, performance.now() - startMs),
          };
        }

        const authoritativeId = remote.recordId ?? targetId;
        if (authoritativeId !== targetId && optimistic) {
          bucket.rows.delete(targetId);
          bucket.index.removeRecord(targetId);
        }
        const authoritativeRow =
          spec.op === 'delete'
            ? null
            : remote.record && typeof remote.record === 'object'
              ? {
                  ...(remote.record as Record<string, unknown>),
                  [this.idField]: authoritativeId,
                  ...(remote.version !== undefined ? { [this.versionField]: remote.version } : {}),
                }
              : nextRow;
        applyLocalState(authoritativeRow, authoritativeId);
        const authoritativeVersion =
          remote.version ??
          (authoritativeRow && typeof authoritativeRow[this.versionField] === 'number'
            ? Number(authoritativeRow[this.versionField])
            : nextVersion);

        this.emitChange({
          dataset: spec.dataset,
          kind: 'synced',
          recordIds: [authoritativeId],
          version: authoritativeVersion,
          timestamp: Date.now(),
        });

        const result: DataMutationResult<TRecord> = {
          ok: true,
          dataset: spec.dataset,
          op: spec.op,
          recordId: authoritativeId,
          record: (authoritativeRow ? { ...authoritativeRow } : null) as TRecord | null,
          version: authoritativeVersion,
          engineId: this.id,
          optimistic: false,
          latencyMs: Math.max(0, performance.now() - startMs),
        };
        if (spec.idempotencyKey) {
          this.idempotencyCache.set(
            `${spec.dataset}:${spec.idempotencyKey}`,
            result as DataMutationResult<Record<string, unknown>>,
          );
        }
        return result;
      } catch (err) {
        if (optimistic) {
          rollbackLocalState();
        }
        throw err;
      }
    }

    if (!optimistic) {
      applyLocalState(nextRow, targetId);
      this.emitChange({
        dataset: spec.dataset,
        kind: 'mutated',
        recordIds: [targetId],
        version: nextVersion,
        timestamp: Date.now(),
      });
    }

    const result: DataMutationResult<TRecord> = {
      ok: true,
      dataset: spec.dataset,
      op: spec.op,
      recordId: targetId,
      record: (nextRow ? { ...nextRow } : null) as TRecord | null,
      version: nextVersion,
      engineId: this.id,
      optimistic,
      latencyMs: Math.max(0, performance.now() - startMs),
    };
    if (spec.idempotencyKey) {
      this.idempotencyCache.set(
        `${spec.dataset}:${spec.idempotencyKey}`,
        result as DataMutationResult<Record<string, unknown>>,
      );
    }
    return result;
  }

  subscribe(dataset: string, listener: (event: DataChangeEvent) => void): () => void {
    let set = this.listeners.get(dataset);
    if (!set) {
      set = new Set();
      this.listeners.set(dataset, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.listeners.delete(dataset);
      }
    };
  }

  dispose(): void {
    for (const unsub of this.streamUnsubscribers.values()) {
      try {
        unsub();
      } catch {}
    }
    this.streamUnsubscribers.clear();
    this.listeners.clear();
    this.datasets.clear();
    this.idempotencyCache.clear();
  }

  private getOrCreateBucket(dataset: string): DatasetBucket {
    let bucket = this.datasets.get(dataset);
    if (!bucket) {
      bucket = {
        rows: new Map(),
        index: new InvertedTokenIndex(),
        version: 1,
        hydrated: false,
      };
      this.datasets.set(dataset, bucket);
    }
    return bucket;
  }

  private extractRowId(row: Readonly<Record<string, unknown>>, dataset: string, idx: number): string {
    const raw = row[this.idField];
    if (typeof raw === 'string' && raw.trim().length > 0) return raw;
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
    return `${dataset}_row_${idx}`;
  }

  private emitChange(event: DataChangeEvent): void {
    const set = this.listeners.get(event.dataset);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event);
      } catch {}
    }
  }
}

export function createInteractiveDataEngine(
  options?: InteractiveDataEngineOptions,
): InteractiveDataEngine {
  return new InteractiveDataEngine(options);
}
