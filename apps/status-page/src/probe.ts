import type {
  ModuleAvailabilityEntry,
  ModuleAvailabilityStatus,
  PlatformStatusResponse,
  StatusPageRuntimeConfig,
  StatusPageTargetSpec,
} from '@local-bi/contracts';
import {
  deriveOverallStatus,
  normalizeAvailabilityStatus,
  type AvailabilityStatus,
  type Service,
} from '@local-bi/ui-kit/arc/blocks/uptime-status/uptime-data.ts';
import { sanitizeProbeUrl } from './config.ts';

export interface TargetProbeResult {
  readonly targetId: string;
  readonly reachable: boolean;
  readonly httpStatus: number | null;
  readonly checkedAt: string;
  readonly modules: readonly ModuleAvailabilityEntry[];
  readonly error?: string;
}

export interface StatusProbeSnapshot {
  readonly overallStatus: AvailabilityStatus;
  readonly checkedAt: string;
  readonly modules: readonly ModuleAvailabilityEntry[];
  readonly services: readonly Service[];
  readonly reachableTargets: number;
  readonly totalTargets: number;
  readonly targetResults: readonly TargetProbeResult[];
}

export interface ProbeOptions {
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

const URL_USERINFO_RE = /(https?|postgres(?:ql)?|redis):\/\/[^\s/@]+@/gi;
const WEBHOOK_URL_RE = /https?:\/\/[^\s"'<>]*(?:webhook|hook|bot)[^\s"'<>]*/gi;
const BEARER_TOKEN_RE = /Bearer\s+[A-Za-z0-9._-]+/gi;
const SECRET_KV_RE =
  /(^|[^A-Za-z0-9])([A-Za-z0-9_-]*(?:secret|token|password|passwd|api[_-]?key|signing[_-]?key|access[_-]?key|webhook(?:_url)?|credential|authorization|cookie|sig))(["']?\s*[:=]\s*["']?)([^\s"'&<>,}]+)/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function sanitizeStatusText(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .replace(URL_USERINFO_RE, '$1://[redacted]@')
    .replace(WEBHOOK_URL_RE, '[redacted-webhook]')
    .replace(BEARER_TOKEN_RE, 'Bearer [redacted]')
    .replace(SECRET_KV_RE, '$1$2$3[redacted]')
    .replace(EMAIL_RE, '[redacted-email]')
    .trim();
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseIsoOrFallback(value: unknown, fallbackIso: string): string {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) {
    return value;
  }
  return fallbackIso;
}

function normalizeHistory(raw: unknown): readonly ModuleAvailabilityStatus[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.map((item) => normalizeAvailabilityStatus(item));
}

function normalizeModuleEntry(
  raw: unknown,
  fallbackId: string,
  fallbackCheckedAt: string,
): ModuleAvailabilityEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = asNonEmptyString(rec.id) ?? fallbackId;
  const nameEn = sanitizeStatusText(asNonEmptyString(rec.nameEn) ?? asNonEmptyString(rec.nameZh) ?? id);
  const nameZh = sanitizeStatusText(asNonEmptyString(rec.nameZh) ?? nameEn);
  const detailEn = sanitizeStatusText(asNonEmptyString(rec.detailEn) ?? asNonEmptyString(rec.detailZh) ?? '');
  const detailZh = sanitizeStatusText(asNonEmptyString(rec.detailZh) ?? detailEn);
  const status = normalizeAvailabilityStatus(rec.status);
  const checkedAt = parseIsoOrFallback(rec.checkedAt, fallbackCheckedAt);
  const history = normalizeHistory(rec.history);
  const uptimePercent =
    typeof rec.uptimePercent === 'number' &&
    Number.isFinite(rec.uptimePercent) &&
    rec.uptimePercent >= 0 &&
    rec.uptimePercent <= 100
      ? rec.uptimePercent
      : undefined;

  return {
    id,
    nameZh,
    nameEn,
    detailZh,
    detailEn,
    status,
    checkedAt,
    ...(history ? { history } : {}),
    ...(uptimePercent !== undefined ? { uptimePercent } : {}),
  };
}

function deriveModulesFromPlatformStatus(
  target: StatusPageTargetSpec,
  payload: Partial<PlatformStatusResponse> & Record<string, unknown>,
  nowIso: string,
): { checkedAt: string; modules: ModuleAvailabilityEntry[] } {
  const checkedAt = parseIsoOrFallback(payload.checkedAt ?? payload.generatedAt, nowIso);

  if (Array.isArray(payload.modules) && payload.modules.length > 0) {
    const normalized = payload.modules
      .map((item, idx) => normalizeModuleEntry(item, `${target.id}-${idx + 1}`, checkedAt))
      .filter((item): item is ModuleAvailabilityEntry => item !== null);
    if (normalized.length > 0) {
      return { checkedAt, modules: normalized };
    }
  }

  const services = payload.domainObservability?.services;
  if (Array.isArray(services) && services.length > 0) {
    const overallStatus = normalizeAvailabilityStatus(payload.overallStatus);
    const batchStatus = payload.batchHealth?.status;
    const retainedFallback = Boolean(payload.batchHealth?.retainedFallbackActive);
    const releaseExists = payload.releasePointer?.releaseExists;
    const activeVersion = payload.releasePointer?.activeVersion ?? null;
    const warmupReceipt = payload.warmupTelemetry?.latestReceipt ?? null;
    const dcdnEnabled = Boolean(payload.warmupTelemetry?.dcdnEnabled);
    const killSwitchActive = Boolean(payload.controlPlaneHealth?.killSwitchActive);
    const securityEpoch = payload.controlPlaneHealth?.securityEpoch;

    const modules: ModuleAvailabilityEntry[] = services.map((svc) => {
      let status: ModuleAvailabilityStatus = 'operational';
      let detailZh = sanitizeStatusText(svc.detailZh);
      let detailEn = sanitizeStatusText(svc.detailEn);

      switch (svc.signalSource) {
        case 'api':
          status = overallStatus;
          break;
        case 'batch':
          if (batchStatus === 'uninitialized') {
            status = 'unknown';
          } else if (batchStatus === 'retained_fallback' || batchStatus === 'degraded') {
            status = 'degraded';
          } else {
            status = 'operational';
          }
          break;
        case 'release':
          if (releaseExists === false) {
            status = 'outage';
          } else if (retainedFallback) {
            status = 'degraded';
          } else {
            status = 'operational';
          }
          if (activeVersion) {
            detailZh = `${detailZh} · ${sanitizeStatusText(activeVersion)}`;
            detailEn = `${detailEn} · ${sanitizeStatusText(activeVersion)}`;
          }
          break;
        case 'warmup':
          if (warmupReceipt && !warmupReceipt.dryRun && (!warmupReceipt.ok || warmupReceipt.totalFailed > 0)) {
            status = 'degraded';
          } else if (dcdnEnabled && !warmupReceipt) {
            status = 'unknown';
          } else {
            status = 'operational';
          }
          break;
        case 'auth':
          status = killSwitchActive ? 'outage' : 'operational';
          if (typeof securityEpoch === 'number') {
            detailZh = `${detailZh} · Epoch #${securityEpoch}`;
            detailEn = `${detailEn} · Epoch #${securityEpoch}`;
          }
          break;
      }

      return {
        id: svc.id,
        nameZh: sanitizeStatusText(svc.nameZh),
        nameEn: sanitizeStatusText(svc.nameEn),
        detailZh,
        detailEn,
        status,
        signalSource: svc.signalSource,
        checkedAt,
      };
    });

    return { checkedAt, modules };
  }

  const inferredStatus =
    payload.overallStatus !== undefined
      ? normalizeAvailabilityStatus(payload.overallStatus)
      : payload.ok === true
        ? 'operational'
        : 'outage';

  return {
    checkedAt,
    modules: [
      {
        id: target.id,
        nameZh: sanitizeStatusText(target.nameZh),
        nameEn: sanitizeStatusText(target.nameEn),
        detailZh: sanitizeStatusText(target.detailZh ?? '模块状态接口响应正常'),
        detailEn: sanitizeStatusText(target.detailEn ?? 'Status endpoint responded'),
        status: inferredStatus,
        checkedAt,
      },
    ],
  };
}

function interpretHealthPayloadStatus(payload: unknown): ModuleAvailabilityStatus {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return 'operational';
  }
  const rec = payload as Record<string, unknown>;
  if (rec.ok === false) return 'outage';
  const rawStatus = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : '';
  if (rawStatus === 'outage' || rawStatus === 'error' || rawStatus === 'down' || rawStatus === 'unhealthy') {
    return 'outage';
  }
  if (rawStatus === 'degraded' || rawStatus === 'warn' || rawStatus === 'warning') {
    return 'degraded';
  }
  if (rawStatus === 'unknown') {
    return 'unknown';
  }
  return 'operational';
}

export async function probeStatusTarget(
  target: StatusPageTargetSpec,
  options: ProbeOptions = {},
): Promise<TargetProbeResult> {
  const nowIso = (options.now ? options.now() : new Date()).toISOString();
  const safeUrl = sanitizeProbeUrl(target.url);
  if (!safeUrl) {
    return {
      targetId: target.id,
      reachable: false,
      httpStatus: null,
      checkedAt: nowIso,
      error: 'Invalid probe target URL',
      modules: [
        {
          id: target.id,
          nameZh: sanitizeStatusText(target.nameZh),
          nameEn: sanitizeStatusText(target.nameEn),
          detailZh: '探针目标地址配置无效',
          detailEn: 'Invalid probe target URL configuration',
          status: 'unknown',
          checkedAt: nowIso,
        },
      ],
    };
  }

  const fetcher = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetcher !== 'function') {
    return {
      targetId: target.id,
      reachable: false,
      httpStatus: null,
      checkedAt: nowIso,
      error: 'Fetch API unavailable',
      modules: [
        {
          id: target.id,
          nameZh: sanitizeStatusText(target.nameZh),
          nameEn: sanitizeStatusText(target.nameEn),
          detailZh: '当前运行环境不支持网络探测',
          detailEn: 'Network probing unavailable in current runtime',
          status: 'unknown',
          checkedAt: nowIso,
        },
      ],
    };
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 8_000;
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetcher(safeUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      credentials: 'omit',
      signal: controller.signal,
    });

    if (!response.ok) {
      const failureStatus: ModuleAvailabilityStatus = response.status === 429 ? 'degraded' : 'outage';
      return {
        targetId: target.id,
        reachable: false,
        httpStatus: response.status,
        checkedAt: nowIso,
        error: `HTTP ${response.status}`,
        modules: [
          {
            id: target.id,
            nameZh: sanitizeStatusText(target.nameZh),
            nameEn: sanitizeStatusText(target.nameEn),
            detailZh: `${sanitizeStatusText(target.detailZh ?? target.nameZh)} · HTTP ${response.status}`,
            detailEn: `${sanitizeStatusText(target.detailEn ?? target.nameEn)} · HTTP ${response.status}`,
            status: failureStatus,
            checkedAt: nowIso,
          },
        ],
      };
    }

    const contentType = (response.headers?.get('content-type') ?? '').toLowerCase();
    const rawBody = await response.text();
    const trimmedBody = rawBody.trim();
    const looksLikeHtml =
      contentType.includes('text/html') ||
      contentType.includes('application/xhtml') ||
      /^<!doctype\s+html/i.test(trimmedBody) ||
      /^<html[\s>]/i.test(trimmedBody);

    if (looksLikeHtml) {
      return {
        targetId: target.id,
        reachable: false,
        httpStatus: response.status,
        checkedAt: nowIso,
        error: 'Unexpected HTML response (endpoint misconfigured or SPA fallback)',
        modules: [
          {
            id: target.id,
            nameZh: sanitizeStatusText(target.nameZh),
            nameEn: sanitizeStatusText(target.nameEn),
            detailZh: `${sanitizeStatusText(target.detailZh ?? target.nameZh)} · 返回非状态 HTML 页面`,
            detailEn: `${sanitizeStatusText(target.detailEn ?? target.nameEn)} · Unexpected HTML response`,
            status: 'outage',
            checkedAt: nowIso,
          },
        ],
      };
    }

    let jsonBody: unknown = null;
    let jsonParseFailed = false;
    const expectsJson =
      target.kind === 'platform_status' ||
      contentType.includes('json') ||
      trimmedBody.startsWith('{') ||
      trimmedBody.startsWith('[');

    if (expectsJson && trimmedBody.length > 0) {
      try {
        jsonBody = JSON.parse(trimmedBody);
      } catch {
        jsonParseFailed = true;
      }
    }

    if (target.kind === 'platform_status') {
      if (jsonParseFailed || !jsonBody || typeof jsonBody !== 'object' || Array.isArray(jsonBody)) {
        return {
          targetId: target.id,
          reachable: false,
          httpStatus: response.status,
          checkedAt: nowIso,
          error: 'Invalid JSON status payload',
          modules: [
            {
              id: target.id,
              nameZh: sanitizeStatusText(target.nameZh),
              nameEn: sanitizeStatusText(target.nameEn),
              detailZh: `${sanitizeStatusText(target.detailZh ?? target.nameZh)} · 状态响应格式无效`,
              detailEn: `${sanitizeStatusText(target.detailEn ?? target.nameEn)} · Invalid status JSON payload`,
              status: 'outage',
              checkedAt: nowIso,
            },
          ],
        };
      }
      const derived = deriveModulesFromPlatformStatus(
        target,
        jsonBody as Partial<PlatformStatusResponse> & Record<string, unknown>,
        nowIso,
      );
      return {
        targetId: target.id,
        reachable: true,
        httpStatus: response.status,
        checkedAt: derived.checkedAt,
        modules: derived.modules,
      };
    }

    if (jsonParseFailed) {
      return {
        targetId: target.id,
        reachable: false,
        httpStatus: response.status,
        checkedAt: nowIso,
        error: 'Malformed JSON health response',
        modules: [
          {
            id: target.id,
            nameZh: sanitizeStatusText(target.nameZh),
            nameEn: sanitizeStatusText(target.nameEn),
            detailZh: `${sanitizeStatusText(target.detailZh ?? target.nameZh)} · 健康响应 JSON 解析失败`,
            detailEn: `${sanitizeStatusText(target.detailEn ?? target.nameEn)} · Malformed JSON health payload`,
            status: 'outage',
            checkedAt: nowIso,
          },
        ],
      };
    }

    if (
      jsonBody !== null &&
      typeof jsonBody === 'object' &&
      !Array.isArray(jsonBody) &&
      ('modules' in jsonBody || 'overallStatus' in jsonBody)
    ) {
      const derived = deriveModulesFromPlatformStatus(
        target,
        jsonBody as Partial<PlatformStatusResponse> & Record<string, unknown>,
        nowIso,
      );
      return {
        targetId: target.id,
        reachable: true,
        httpStatus: response.status,
        checkedAt: derived.checkedAt,
        modules: derived.modules,
      };
    }

    const healthStatus = interpretHealthPayloadStatus(jsonBody);
    const bodyCheckedAt =
      jsonBody && typeof jsonBody === 'object' && !Array.isArray(jsonBody)
        ? parseIsoOrFallback((jsonBody as Record<string, unknown>).checkedAt, nowIso)
        : nowIso;

    return {
      targetId: target.id,
      reachable: true,
      httpStatus: response.status,
      checkedAt: bodyCheckedAt,
      modules: [
        {
          id: target.id,
          nameZh: sanitizeStatusText(target.nameZh),
          nameEn: sanitizeStatusText(target.nameEn),
          detailZh: sanitizeStatusText(target.detailZh ?? '健康探针响应正常'),
          detailEn: sanitizeStatusText(target.detailEn ?? 'Health endpoint operational'),
          status: healthStatus,
          checkedAt: bodyCheckedAt,
        },
      ],
    };
  } catch (err) {
    const isAbortedByCaller = Boolean(options.signal?.aborted);
    if (isAbortedByCaller) {
      throw err;
    }
    const reason = sanitizeStatusText(
      err instanceof Error && err.name === 'AbortError'
        ? 'Probe timeout'
        : err instanceof Error
          ? err.message
          : 'Endpoint unreachable',
    );
    return {
      targetId: target.id,
      reachable: false,
      httpStatus: null,
      checkedAt: nowIso,
      error: reason,
      modules: [
        {
          id: target.id,
          nameZh: sanitizeStatusText(target.nameZh),
          nameEn: sanitizeStatusText(target.nameEn),
          detailZh: `${sanitizeStatusText(target.detailZh ?? target.nameZh)} · 探针不可达（${reason}）`,
          detailEn: `${sanitizeStatusText(target.detailEn ?? target.nameEn)} · Unreachable (${reason})`,
          status: 'outage',
          checkedAt: nowIso,
        },
      ],
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onParentAbort);
  }
}

export function modulesToServices(modules: readonly ModuleAvailabilityEntry[]): Service[] {
  return modules.map((mod) => ({
    id: mod.id,
    nameZh: mod.nameZh,
    nameEn: mod.nameEn,
    detailZh: mod.detailZh,
    detailEn: mod.detailEn,
    status: mod.status,
    ...(mod.history ? { history: mod.history } : {}),
    ...(mod.uptimePercent !== undefined ? { uptimePercent: mod.uptimePercent } : {}),
    ...(mod.checkedAt ? { checkedAt: mod.checkedAt } : {}),
  }));
}

export async function probeAllTargets(
  config: StatusPageRuntimeConfig,
  options: ProbeOptions = {},
): Promise<StatusProbeSnapshot> {
  const nowIso = (options.now ? options.now() : new Date()).toISOString();
  const targetResults = await Promise.all(
    config.targets.map((target) => probeStatusTarget(target, options)),
  );

  const seenIds = new Set<string>();
  const modules: ModuleAvailabilityEntry[] = [];

  for (const result of targetResults) {
    for (const mod of result.modules) {
      let id = mod.id;
      if (seenIds.has(id)) {
        id = `${result.targetId}:${mod.id}`;
      }
      let suffix = 2;
      while (seenIds.has(id)) {
        id = `${result.targetId}:${mod.id}-${suffix}`;
        suffix += 1;
      }
      seenIds.add(id);
      modules.push(id === mod.id ? mod : { ...mod, id });
    }
  }

  let latestMs = Number.NEGATIVE_INFINITY;
  let checkedAt = nowIso;
  for (const result of targetResults) {
    const ts = Date.parse(result.checkedAt);
    if (Number.isFinite(ts) && ts > latestMs) {
      latestMs = ts;
      checkedAt = result.checkedAt;
    }
  }

  const services = modulesToServices(modules);
  const overallStatus = deriveOverallStatus(services);
  const reachableTargets = targetResults.filter((r) => r.reachable).length;

  return {
    overallStatus,
    checkedAt,
    modules,
    services,
    reachableTargets,
    totalTargets: config.targets.length,
    targetResults,
  };
}
