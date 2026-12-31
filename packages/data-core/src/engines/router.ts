import {
  DEFAULT_INTERACTIVE_MAX_ROWS,
  DEFAULT_LOCAL_MAX_ROWS,
  DEFAULT_LOCAL_WINDOW_DAYS,
  type DataChangeEvent,
  type DataEngine,
  type DataEngineCapabilities,
  type DataEngineId,
  type DataEngineRoutingPolicy,
  type DataExecutionOptions,
  type DataMutationResult,
  type DataMutationSpec,
  type DataQuerySpec,
  type DataResult,
  type ResolvedDataScenario,
} from '@local-bi/contracts';
import { AnalyticsEngineError } from '../errors.ts';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function countDateWindowDays(startDate?: string, endDate?: string): number | null {
  if (!startDate || !endDate) return null;
  if (!ISO_DATE_RE.test(startDate) || !ISO_DATE_RE.test(endDate)) return null;
  const s = new Date(`${startDate}T00:00:00Z`).getTime();
  const e = new Date(`${endDate}T00:00:00Z`).getTime();
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return Math.round(Math.abs(e - s) / 86_400_000) + 1;
}

function hasDatasetCapability(engine: DataEngine, dataset: string): boolean {
  const candidate = engine as DataEngine & { readonly hasDataset?: (d: string) => boolean };
  return typeof candidate.hasDataset === 'function' ? candidate.hasDataset(dataset) : false;
}

export interface DataEngineRouteDecision {
  readonly engineId: DataEngineId;
  readonly scenario: ResolvedDataScenario;
  readonly reason: string;
}

export interface DataEngineRouterOptions {
  readonly engines?: readonly DataEngine[];
  readonly policy?: DataEngineRoutingPolicy;
}

/**
 * Multi-engine router implementing `DataEngine`.
 * Dispatches queries and mutations across pluggable engines (`interactive`,
 * `local-olap`, `server-olap`, or custom domain engines) based on scenario,
 * dataset metadata, row/window thresholds, and write capabilities.
 */
export class DataEngineRouter implements DataEngine {
  readonly id = 'router' as const;

  private readonly engines = new Map<DataEngineId, DataEngine>();
  private readonly policy: DataEngineRoutingPolicy;

  constructor(options: DataEngineRouterOptions = {}) {
    this.policy = options.policy ?? {};
    for (const engine of options.engines ?? []) {
      this.registerEngine(engine);
    }
  }

  get capabilities(): DataEngineCapabilities {
    const all = Array.from(this.engines.values()).map((e) => e.capabilities);
    return {
      supportsMutations: all.some((c) => c.supportsMutations),
      supportsOptimisticUpdates: all.some((c) => c.supportsOptimisticUpdates),
      supportsOfflineCache: all.some((c) => c.supportsOfflineCache),
      supportsGroupBy: all.some((c) => c.supportsGroupBy),
      supportsPivot: all.some((c) => c.supportsPivot),
      supportsFunnel: all.some((c) => c.supportsFunnel),
      supportsTimeBucket: all.some((c) => c.supportsTimeBucket),
      supportsCountDistinct: all.some((c) => c.supportsCountDistinct),
      supportsBooleanFilters: all.some((c) => c.supportsBooleanFilters),
      supportsFullTextSearch: all.some((c) => c.supportsFullTextSearch),
      supportsCursorPagination: all.some((c) => c.supportsCursorPagination),
      requiresWasm: false,
    };
  }

  registerEngine(engine: DataEngine): void {
    this.engines.set(engine.id, engine);
  }

  unregisterEngine(engineId: DataEngineId): boolean {
    return this.engines.delete(engineId);
  }

  getEngine(engineId: DataEngineId): DataEngine | undefined {
    return this.engines.get(engineId);
  }

  listEngines(): readonly DataEngine[] {
    return Array.from(this.engines.values());
  }

  private resolveScenarioEngine(
    scenario: ResolvedDataScenario,
    reasonPrefix: string,
  ): DataEngineRouteDecision {
    const preferredOrder: readonly DataEngineId[] =
      scenario === 'interactive'
        ? ['interactive', 'local-olap', 'server-olap']
        : scenario === 'charting'
          ? ['local-olap', 'server-olap', 'interactive']
          : ['server-olap', 'local-olap', 'interactive'];

    for (const id of preferredOrder) {
      if (this.engines.has(id)) {
        return {
          engineId: id,
          scenario,
          reason: id === preferredOrder[0] ? reasonPrefix : `${reasonPrefix}_fallback_${id}`,
        };
      }
    }

    const first = this.engines.keys().next().value;
    if (first !== undefined) {
      return { engineId: first, scenario, reason: `${reasonPrefix}_first_registered` };
    }

    throw new AnalyticsEngineError(
      'ENGINE_INIT_FAILED',
      `No DataEngine registered to handle scenario "${scenario}"`,
    );
  }

  explainQueryRoute(spec: DataQuerySpec): DataEngineRouteDecision {
    const override = this.policy.datasetOverrides?.[spec.dataset];

    // 1. Explicit engine preference (hint or dataset override)
    const explicitEngineId = spec.hints?.preferEngine ?? override?.engineId;
    if (explicitEngineId && this.engines.has(explicitEngineId)) {
      const scenario: ResolvedDataScenario =
        spec.scenario && spec.scenario !== 'auto'
          ? spec.scenario
          : explicitEngineId === 'interactive'
            ? 'interactive'
            : explicitEngineId === 'server-olap'
              ? 'large-olap'
              : 'charting';
      return { engineId: explicitEngineId, scenario, reason: 'explicit_engine_override' };
    }

    // 2. Explicit non-auto scenario
    const requestedScenario = spec.scenario ?? override?.scenario ?? 'auto';
    if (requestedScenario !== 'auto') {
      return this.resolveScenarioEngine(requestedScenario, `explicit_scenario_${requestedScenario}`);
    }

    // 3. Auto routing by thresholds, dataset mutability, and query shape
    const interactiveMaxRows = this.policy.interactiveMaxRows ?? DEFAULT_INTERACTIVE_MAX_ROWS;
    const localOlapMaxRows =
      spec.hints?.localMaxRows ?? this.policy.localOlapMaxRows ?? DEFAULT_LOCAL_MAX_ROWS;
    const localOlapWindowDays =
      spec.hints?.localWindowDays ?? this.policy.localOlapWindowDays ?? DEFAULT_LOCAL_WINDOW_DAYS;
    const estimatedRows = spec.hints?.estimatedRows ?? override?.estimatedRows;
    const isMutable = spec.hints?.mutable ?? override?.mutable ?? false;
    const windowDays = countDateWindowDays(spec.dateRange?.startDate, spec.dateRange?.endDate);

    // 3a. Large-data pushdown checks
    if (estimatedRows !== undefined && estimatedRows > localOlapMaxRows) {
      return this.resolveScenarioEngine('large-olap', 'estimated_rows_exceeds_local_olap');
    }
    if (windowDays !== null && windowDays > localOlapWindowDays) {
      return this.resolveScenarioEngine('large-olap', 'date_window_exceeds_local_olap');
    }

    // 3b. Mutable / small interactive dataset check (zero WASM cold start)
    const interactiveEngine = this.engines.get('interactive');
    const interactiveOwnsDataset = Boolean(
      interactiveEngine && hasDatasetCapability(interactiveEngine, spec.dataset),
    );
    const isAnalyticalShape = Boolean(
      spec.pivot ||
        spec.funnel ||
        spec.timeBucket ||
        (spec.groupBy && spec.groupBy.length > 0) ||
        (spec.aggregations && spec.aggregations.length > 0),
    );

    if (
      interactiveEngine &&
      (isMutable || interactiveOwnsDataset) &&
      (estimatedRows === undefined || estimatedRows <= interactiveMaxRows) &&
      (!isAnalyticalShape || interactiveOwnsDataset)
    ) {
      return {
        engineId: interactiveEngine.id,
        scenario: 'interactive',
        reason: isMutable ? 'mutable_dataset_interactive' : 'warm_interactive_dataset',
      };
    }

    // 3c. Charting / analytical OLAP queries -> local-olap
    if (isAnalyticalShape && this.engines.has('local-olap')) {
      return {
        engineId: 'local-olap',
        scenario: 'charting',
        reason: 'analytical_query_shape_local_olap',
      };
    }

    // 3d. Small estimated dataset -> interactive
    if (
      interactiveEngine &&
      estimatedRows !== undefined &&
      estimatedRows <= interactiveMaxRows
    ) {
      return {
        engineId: interactiveEngine.id,
        scenario: 'interactive',
        reason: 'small_dataset_interactive',
      };
    }

    // 3e. Fallback to configured defaultReadScenario or local-olap -> interactive -> server-olap
    const defaultScenario = this.policy.defaultReadScenario ?? (this.engines.has('local-olap') ? 'charting' : this.engines.has('interactive') ? 'interactive' : 'large-olap');
    return this.resolveScenarioEngine(defaultScenario, 'default_read_scenario');
  }

  explainMutationRoute<TPayload = Record<string, unknown>>(
    spec: DataMutationSpec<TPayload>,
  ): DataEngineRouteDecision {
    const override = this.policy.datasetOverrides?.[spec.dataset];
    if (override?.engineId) {
      const target = this.engines.get(override.engineId);
      if (target && target.capabilities.supportsMutations && typeof target.mutate === 'function') {
        return {
          engineId: target.id,
          scenario: 'interactive',
          reason: 'dataset_override_mutation_engine',
        };
      }
    }

    const interactive = this.engines.get('interactive');
    if (
      interactive &&
      interactive.capabilities.supportsMutations &&
      typeof interactive.mutate === 'function'
    ) {
      return {
        engineId: interactive.id,
        scenario: 'interactive',
        reason: 'mutation_requires_writable_engine',
      };
    }

    for (const engine of this.engines.values()) {
      if (engine.capabilities.supportsMutations && typeof engine.mutate === 'function') {
        return {
          engineId: engine.id,
          scenario: 'interactive',
          reason: 'first_writable_engine',
        };
      }
    }

    throw new AnalyticsEngineError(
      'INVALID_QUERY',
      `No registered DataEngine supports mutations for dataset "${spec.dataset}"`,
    );
  }

  async query<TRow = Record<string, unknown>>(
    spec: DataQuerySpec,
    options?: DataExecutionOptions,
  ): Promise<DataResult<TRow>> {
    const decision = this.explainQueryRoute(spec);
    const engine = this.engines.get(decision.engineId);
    if (!engine) {
      throw new AnalyticsEngineError(
        'ENGINE_INIT_FAILED',
        `Resolved DataEngine "${decision.engineId}" is not registered`,
      );
    }
    const result = await engine.query<TRow>(spec, options);
    return {
      ...result,
      meta: {
        ...result.meta,
        routeReason: decision.reason,
        routedScenario: decision.scenario,
      },
    };
  }

  async mutate<TRecord = Record<string, unknown>, TPayload = Record<string, unknown>>(
    spec: DataMutationSpec<TPayload>,
    options?: DataExecutionOptions,
  ): Promise<DataMutationResult<TRecord>> {
    const decision = this.explainMutationRoute(spec);
    const engine = this.engines.get(decision.engineId);
    if (!engine || typeof engine.mutate !== 'function') {
      throw new AnalyticsEngineError(
        'INVALID_QUERY',
        `Resolved DataEngine "${decision.engineId}" does not implement mutate()`,
      );
    }
    return engine.mutate<TRecord, TPayload>(spec, options);
  }

  subscribe(dataset: string, listener: (event: DataChangeEvent) => void): () => void {
    const unsubs: Array<() => void> = [];
    for (const engine of this.engines.values()) {
      if (typeof engine.subscribe === 'function') {
        unsubs.push(engine.subscribe(dataset, listener));
      }
    }
    return () => {
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {}
      }
    };
  }

  async dispose(): Promise<void> {
    for (const engine of this.engines.values()) {
      if (typeof engine.dispose === 'function') {
        await engine.dispose();
      }
    }
    this.engines.clear();
  }
}

export function createDataEngineRouter(options?: DataEngineRouterOptions): DataEngineRouter {
  return new DataEngineRouter(options);
}
