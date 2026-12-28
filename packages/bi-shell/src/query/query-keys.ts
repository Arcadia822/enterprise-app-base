export interface AllowlistQueryKeyParams {
  readonly entryType?: string;
  readonly limit?: number;
  readonly offset?: number;
}

function normalizeAllowlistParams(params?: AllowlistQueryKeyParams): AllowlistQueryKeyParams {
  if (!params) {
    return {};
  }
  const normalized: { entryType?: string; limit?: number; offset?: number } = {};
  if (params.entryType !== undefined) {
    normalized.entryType = params.entryType;
  }
  if (params.limit !== undefined) {
    normalized.limit = params.limit;
  }
  if (params.offset !== undefined) {
    normalized.offset = params.offset;
  }
  return normalized;
}

/**
 * Strongly-typed hierarchical QueryKey factory for control-plane / OLTP / metadata endpoints.
 * Analytical BI slices remain in DuckDB-WASM (`@local-bi/analytics-core`) and are never cached here.
 */
export const platformQueryKeys = {
  all: ['platform'] as const,
  permissions: {
    all: ['platform', 'permissions'] as const,
    effective: (domainId: string, userId: string | null) =>
      ['platform', 'permissions', 'effective', domainId, userId] as const,
    adminConfig: (domainId: string) =>
      ['platform', 'permissions', 'admin-config', domainId] as const,
    allowlist: (domainId: string, params?: AllowlistQueryKeyParams) => {
      const normalized = normalizeAllowlistParams(params);
      return Object.keys(normalized).length > 0
        ? (['platform', 'permissions', 'allowlist', domainId, normalized] as const)
        : (['platform', 'permissions', 'allowlist', domainId] as const);
    },
    simulate: (domainId: string, targetUserId: string) =>
      ['platform', 'permissions', 'simulate', domainId, targetUserId] as const,
  },
  orgDirectory: {
    all: ['platform', 'org-directory'] as const,
    snapshot: (domainId: string) => ['platform', 'org-directory', 'snapshot', domainId] as const,
    users: (query: string) => ['platform', 'org-directory', 'users', query] as const,
  },
  savedViews: {
    all: ['platform', 'saved-views'] as const,
    list: (domainId: string, scope?: string) =>
      scope !== undefined
        ? (['platform', 'saved-views', 'list', domainId, scope] as const)
        : (['platform', 'saved-views', 'list', domainId] as const),
  },
  reports: {
    all: ['platform', 'reports'] as const,
    routines: (domainId: string) => ['platform', 'reports', 'routines', domainId] as const,
    runs: (domainId: string, routineId?: string) =>
      routineId !== undefined
        ? (['platform', 'reports', 'runs', domainId, routineId] as const)
        : (['platform', 'reports', 'runs', domainId] as const),
    channels: () => ['platform', 'reports', 'channels'] as const,
  },
  status: {
    all: ['platform', 'status'] as const,
    summary: () => ['platform', 'status', 'summary'] as const,
    audits: () => ['platform', 'status', 'audits'] as const,
  },
  domain: (domainId: string, resource: string, ...params: readonly unknown[]) =>
    ['domain', domainId, resource, ...params] as const,
} as const;
