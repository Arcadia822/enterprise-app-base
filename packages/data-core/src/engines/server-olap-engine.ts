import type {
  AnalyticsQueryApiResponse,
  CerbosPlanInput,
  DataEngine,
  DataEngineCapabilities,
  DataExecutionOptions,
  DataQuerySpec,
  DataResult,
} from '@local-bi/contracts';
import { AnalyticsEngineError } from '../errors.ts';

export interface ServerOlapDataEngineOptions {
  readonly endpoint?: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly planByDataset?: Readonly<Record<string, CerbosPlanInput>>;
}

function buildQueryUrl(endpoint: string | undefined, apiBaseUrl: string | undefined): string {
  const path = endpoint?.trim() || '/api/analytics/query';
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const base = apiBaseUrl?.trim().replace(/\/+$/, '') ?? '';
  if (!base || base === '/') {
    return path.startsWith('/') ? path : `/${path}`;
  }
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * Client-side adapter posting unified `DataQuerySpec` queries to server pushdown
 * endpoint `POST /api/analytics/query` (`scenario: 'large-olap'`).
 */
export class ServerOlapDataEngine implements DataEngine {
  readonly id = 'server-olap' as const;
  readonly capabilities: DataEngineCapabilities = {
    supportsMutations: false,
    supportsOptimisticUpdates: false,
    supportsOfflineCache: false,
    supportsGroupBy: true,
    supportsPivot: true,
    supportsFunnel: true,
    supportsTimeBucket: true,
    supportsCountDistinct: true,
    supportsBooleanFilters: true,
    supportsFullTextSearch: true,
    supportsCursorPagination: true,
    requiresWasm: false,
  };

  private readonly endpoint?: string;
  private readonly apiBaseUrl?: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly headers?: Readonly<Record<string, string>>;
  private readonly planByDataset: Readonly<Record<string, CerbosPlanInput>>;

  constructor(options: ServerOlapDataEngineOptions = {}) {
    this.endpoint = options.endpoint;
    this.apiBaseUrl = options.apiBaseUrl;
    this.fetchImpl = options.fetchImpl;
    this.headers = options.headers;
    this.planByDataset = options.planByDataset ?? {};
  }

  async query<TRow = Record<string, unknown>>(
    spec: DataQuerySpec,
    options?: DataExecutionOptions,
  ): Promise<DataResult<TRow>> {
    if (options?.signal?.aborted) {
      throw new AnalyticsEngineError('QUERY_ABORTED', 'Server OLAP query aborted');
    }
    const fetchFn = this.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      throw new AnalyticsEngineError(
        'SLICE_FETCH_FAILED',
        'ServerOlapDataEngine requires a fetch implementation',
      );
    }

    const startMs = performance.now();
    const url = buildQueryUrl(this.endpoint, this.apiBaseUrl);
    const plan = this.planByDataset[spec.dataset];

    const response = await fetchFn(url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/json',
        ...this.headers,
      },
      body: JSON.stringify({
        spec,
        ...(plan ? { plan } : {}),
      }),
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    if (response.status === 403) {
      return {
        rows: [],
        total: 0,
        columns: [],
        denied: true,
        truncated: false,
        engineId: this.id,
        scenario: 'large-olap',
        latencyMs: Math.max(0, performance.now() - startMs),
      };
    }

    if (response.status !== 200) {
      let detail = `HTTP ${response.status}`;
      try {
        const errBody = (await response.json()) as { readonly message?: string; readonly code?: string };
        if (errBody?.message) {
          detail = `${detail}: ${errBody.message}`;
        }
      } catch {}
      throw new AnalyticsEngineError(
        response.status === 400 ? 'INVALID_QUERY' : 'SLICE_FETCH_FAILED',
        `Server OLAP query failed (${detail})`,
      );
    }

    const body = (await response.json()) as Partial<AnalyticsQueryApiResponse<TRow>>;
    if (body.allowed === false) {
      return {
        rows: [],
        total: 0,
        columns: [],
        denied: true,
        truncated: false,
        engineId: this.id,
        scenario: 'large-olap',
        latencyMs: Math.max(0, performance.now() - startMs),
      };
    }

    const rows = Array.isArray(body.rows) ? body.rows : [];
    const total = typeof body.total === 'number' ? body.total : rows.length;
    const columns = Array.isArray(body.columns)
      ? body.columns
      : rows[0] && typeof rows[0] === 'object'
        ? Object.keys(rows[0] as Record<string, unknown>)
        : [];

    return {
      rows,
      total,
      columns,
      ...(typeof body.page === 'number' ? { page: body.page } : {}),
      ...(typeof body.pageSize === 'number' ? { pageSize: body.pageSize } : {}),
      ...(body.nextCursor !== undefined ? { nextCursor: body.nextCursor } : {}),
      truncated: Boolean(body.truncated),
      engineId: body.engineId ?? this.id,
      scenario: 'large-olap',
      latencyMs: typeof body.latencyMs === 'number' ? body.latencyMs : Math.max(0, performance.now() - startMs),
      ...(Array.isArray(body.funnelStages) ? { funnelStages: body.funnelStages } : {}),
    };
  }
}

export function createServerOlapDataEngine(
  options?: ServerOlapDataEngineOptions,
): ServerOlapDataEngine {
  return new ServerOlapDataEngine(options);
}
