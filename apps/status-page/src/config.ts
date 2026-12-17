import type {
  StatusPageRuntimeConfig,
  StatusPageTargetSpec,
  StatusTargetProbeKind,
} from '@local-bi/contracts';

export type StatusConfigSource = 'window' | 'manifest' | 'env_api' | 'default';

export interface ResolvedStatusConfig {
  readonly source: StatusConfigSource;
  readonly config: StatusPageRuntimeConfig;
}

export interface LoadStatusConfigOptions {
  readonly windowConfig?: unknown;
  readonly configUrl?: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

declare global {
  interface Window {
    __STATUS_PAGE_CONFIG__?: unknown;
  }
}

export const DEFAULT_CONFIG_URL = '/status-config.json';
export const DEFAULT_REFRESH_INTERVAL_MS = 30_000;
const MIN_REFRESH_INTERVAL_MS = 5_000;
const MAX_REFRESH_INTERVAL_MS = 3_600_000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function sanitizeProbeUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('\\')) return null;
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeApiBaseUrl(rawUrl: unknown): string | null {
  const safe = sanitizeProbeUrl(rawUrl);
  if (!safe) return null;
  if (safe.includes('?') || safe.includes('#')) return null;
  return safe.replace(/\/+$/, '');
}

function joinBaseAndPath(base: string, path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const trimmedBase = base.trim().replace(/\/+$/, '');
  return trimmedBase ? `${trimmedBase}${normalizedPath}` : normalizedPath;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeTargetKind(value: unknown, url: string): StatusTargetProbeKind {
  if (value === 'platform_status' || value === 'http_health') {
    return value;
  }
  return /\/status(?:[?#]|$)/i.test(url) ? 'platform_status' : 'http_health';
}

function normalizeTarget(raw: unknown, index: number): StatusPageTargetSpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const url = sanitizeProbeUrl(record.url);
  if (!url) return null;

  const id = asNonEmptyString(record.id) ?? `target-${index + 1}`;
  const nameEn = asNonEmptyString(record.nameEn) ?? asNonEmptyString(record.nameZh) ?? id;
  const nameZh = asNonEmptyString(record.nameZh) ?? nameEn;
  const detailZh = asNonEmptyString(record.detailZh);
  const detailEn = asNonEmptyString(record.detailEn);
  const kind = normalizeTargetKind(record.kind, url);

  return {
    id,
    nameZh,
    nameEn,
    ...(detailZh ? { detailZh } : {}),
    ...(detailEn ? { detailEn } : {}),
    url,
    kind,
  };
}

export function normalizeRuntimeConfig(raw: unknown): StatusPageRuntimeConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.targets)) return null;

  const seenIds = new Set<string>();
  const targets: StatusPageTargetSpec[] = [];
  record.targets.forEach((item, index) => {
    const normalized = normalizeTarget(item, index);
    if (!normalized) return;
    let uniqueId = normalized.id;
    let suffix = 2;
    while (seenIds.has(uniqueId)) {
      uniqueId = `${normalized.id}-${suffix}`;
      suffix += 1;
    }
    seenIds.add(uniqueId);
    targets.push(uniqueId === normalized.id ? normalized : { ...normalized, id: uniqueId });
  });

  if (targets.length === 0) return null;

  const rawRefresh = record.refreshIntervalMs;
  let refreshIntervalMs = DEFAULT_REFRESH_INTERVAL_MS;
  if (typeof rawRefresh === 'number' && Number.isFinite(rawRefresh)) {
    refreshIntervalMs =
      rawRefresh <= 0
        ? 0
        : Math.min(MAX_REFRESH_INTERVAL_MS, Math.max(MIN_REFRESH_INTERVAL_MS, Math.round(rawRefresh)));
  }

  const defaultLocale = record.defaultLocale === 'en' ? 'en' : record.defaultLocale === 'zh' ? 'zh' : undefined;
  const brandName = asNonEmptyString(record.brandName);
  const titleZh = asNonEmptyString(record.titleZh);
  const titleEn = asNonEmptyString(record.titleEn);
  const subtitleZh = asNonEmptyString(record.subtitleZh);
  const subtitleEn = asNonEmptyString(record.subtitleEn);

  return {
    schemaVersion: 1,
    ...(brandName ? { brandName } : {}),
    ...(titleZh ? { titleZh } : {}),
    ...(titleEn ? { titleEn } : {}),
    ...(subtitleZh ? { subtitleZh } : {}),
    ...(subtitleEn ? { subtitleEn } : {}),
    refreshIntervalMs,
    ...(defaultLocale ? { defaultLocale } : {}),
    targets,
  };
}

export function createDefaultRuntimeConfig(apiBaseUrl?: string): StatusPageRuntimeConfig {
  const safeBase = sanitizeApiBaseUrl(apiBaseUrl) ?? '';
  return {
    schemaVersion: 1,
    brandName: 'Platform',
    titleZh: '平台服务状态',
    titleEn: 'Platform Status',
    subtitleZh: '核心模块实时可用性状态',
    subtitleEn: 'Live module availability status',
    refreshIntervalMs: DEFAULT_REFRESH_INTERVAL_MS,
    targets: [
      {
        id: 'platform-status',
        nameZh: '核心状态服务',
        nameEn: 'Platform Status API',
        detailZh: '模块可用性聚合状态接口 (/api/status)',
        detailEn: 'Aggregated module availability endpoint (/api/status)',
        url: joinBaseAndPath(safeBase, '/api/status'),
        kind: 'platform_status',
      },
      {
        id: 'api-health',
        nameZh: '服务健康探针',
        nameEn: 'API Health Probe',
        detailZh: '基础服务存活探针 (/api/health)',
        detailEn: 'Service liveness probe (/api/health)',
        url: joinBaseAndPath(safeBase, '/api/health'),
        kind: 'http_health',
      },
    ],
  };
}

function readViteEnvString(key: 'VITE_STATUS_CONFIG_URL' | 'VITE_STATUS_API_URL'): string | undefined {
  const env = (import.meta as { env?: Record<string, unknown> }).env;
  const val = env?.[key];
  return asNonEmptyString(val);
}

export async function loadRuntimeStatusConfig(
  options: LoadStatusConfigOptions = {},
): Promise<ResolvedStatusConfig> {
  const injectedWindowConfig =
    options.windowConfig !== undefined
      ? options.windowConfig
      : typeof window !== 'undefined'
        ? window.__STATUS_PAGE_CONFIG__
        : undefined;

  const normalizedWindow = normalizeRuntimeConfig(injectedWindowConfig);
  if (normalizedWindow) {
    return { source: 'window', config: normalizedWindow };
  }

  const rawConfigUrl = options.configUrl ?? readViteEnvString('VITE_STATUS_CONFIG_URL') ?? DEFAULT_CONFIG_URL;
  const safeConfigUrl = sanitizeProbeUrl(rawConfigUrl);
  const fetcher = options.fetchImpl ?? globalThis.fetch;

  if (safeConfigUrl && typeof fetcher === 'function') {
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? 4_000;
    const onParentAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetcher(safeConfigUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.ok) {
        const contentType = response.headers?.get('content-type') ?? '';
        if (!contentType || contentType.toLowerCase().includes('json')) {
          const parsed: unknown = await response.json().catch(() => null);
          const normalizedManifest = normalizeRuntimeConfig(parsed);
          if (normalizedManifest) {
            return { source: 'manifest', config: normalizedManifest };
          }
        }
      }
    } catch {
      // Fall through cleanly when manifest is absent or unreachable.
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  const rawApiBase = options.apiBaseUrl ?? readViteEnvString('VITE_STATUS_API_URL');
  const safeApiBase = sanitizeApiBaseUrl(rawApiBase);
  if (safeApiBase) {
    return {
      source: 'env_api',
      config: createDefaultRuntimeConfig(safeApiBase),
    };
  }

  return {
    source: 'default',
    config: createDefaultRuntimeConfig(),
  };
}
