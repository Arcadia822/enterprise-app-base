import type { IncomingMessage } from 'node:http';
import { createRoute, OpenAPIHono } from '@hono/zod-openapi';
import type {
  BatchHealthStatus,
  DomainObservabilitySpec,
  ModuleAvailabilityEntry,
  ModuleAvailabilityStatus,
  PlatformOverallStatus,
  PlatformStatusServiceSpec,
} from '@local-bi/contracts';
import {
  ApiErrorEnvelopeSchema,
  HealthzResponseSchema,
  PlatformStatusAuditsQuerySchema,
  PlatformStatusAuditsResponseSchema,
  PlatformStatusResponseSchema,
  ReadyzResponseSchema,
} from '@local-bi/contracts/schemas';
import { sanitizeObservabilityText } from '../../../lake/release-pointer.ts';
import type { PlatformServerRuntime } from '../../runtime.ts';
import {
  DAILY_SCHEDULE_WINDOW,
  MAX_ROLLBACK_REASON_LENGTH,
  readAuxiliarySafe,
  resolveRecordTimestampMs,
  sanitizeBatchAuditSummary,
  sanitizePointerHistoryEntry,
  sanitizeReleaseVersionSummary,
  sanitizeSchedulerRunSummary,
} from '../../sanitizers.ts';
import { authz } from '../authz-middleware.ts';
import { setValidationErrorCode } from '../compression.ts';
import { formatZodErrorMessage } from '../typed-app.ts';
import type { TypedPlatformEnv } from '../types.ts';
import { toIncomingMessageLike } from './runtime-authz.ts';

const DEFAULT_AVAILABILITY_SERVICES: readonly PlatformStatusServiceSpec[] = [
  {
    id: 'platform-api',
    nameZh: '平台 API 与服务网关',
    nameEn: 'Platform API & Gateway',
    detailZh: '核心业务接口与健康检查就绪状态',
    detailEn: 'Core application API and readiness endpoints',
    signalSource: 'api',
  },
  {
    id: 'platform-auth',
    nameZh: '身份认证与控制面',
    nameEn: 'Identity & Control Plane',
    detailZh: '单点登录、会话校验、权限与安全纪元状态',
    detailEn: 'SSO, session verification, RBAC & security epoch control plane',
    signalSource: 'auth',
  },
];

const PUBLIC_STATUS_CORS_HEADERS: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Accept',
  'Access-Control-Max-Age': '600',
};

function stripLatencyFieldsFromObservability(
  spec: DomainObservabilitySpec,
): DomainObservabilitySpec {
  return {
    ...spec,
    services: spec.services.map((svc) => ({
      id: svc.id,
      nameZh: svc.nameZh,
      nameEn: svc.nameEn,
      detailZh: svc.detailZh,
      detailEn: svc.detailEn,
      signalSource: svc.signalSource,
    })),
  };
}

function isCrossOriginWildcardStatusRequest(
  req: IncomingMessage,
  allowedOrigins: readonly string[],
): boolean {
  const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (!rawOrigin) return false;
  if (allowedOrigins.includes(rawOrigin)) return false;
  const host = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  if (host) {
    try {
      const parsed = new URL(rawOrigin);
      if (parsed.host === host) return false;
    } catch {
      return true;
    }
  }
  return true;
}

const healthzRoute = createRoute({
  method: 'get',
  path: '/healthz',
  tags: ['Health & Status'],
  summary: 'Liveness probe',
  middleware: [authz({ kind: 'public' })],
  responses: {
    200: {
      description: 'Service is alive',
      content: { 'application/json': { schema: HealthzResponseSchema } },
    },
  },
});

const apiHealthRoute = createRoute({
  method: 'get',
  path: '/api/health',
  tags: ['Health & Status'],
  summary: 'API liveness probe',
  middleware: [authz({ kind: 'public' })],
  responses: {
    200: {
      description: 'API service is alive',
      content: { 'application/json': { schema: HealthzResponseSchema } },
    },
  },
});

const readyzRoute = createRoute({
  method: 'get',
  path: '/readyz',
  tags: ['Health & Status'],
  summary: 'Kubernetes readiness probe',
  middleware: [authz({ kind: 'public' })],
  responses: {
    200: {
      description: 'Readiness status and active release pointer summary',
      content: { 'application/json': { schema: ReadyzResponseSchema } },
    },
  },
});

const statusRoute = createRoute({
  method: 'get',
  path: '/api/status',
  tags: ['Health & Status'],
  summary: 'Platform observability & release status',
  middleware: [authz({ kind: 'public' })],
  responses: {
    200: {
      description: 'Aggregated platform health, batch, release pointer, warmup, and control plane status',
      content: { 'application/json': { schema: PlatformStatusResponseSchema } },
    },
  },
});

const statusAuditsRoute = createRoute({
  method: 'get',
  path: '/api/status/audits',
  tags: ['Health & Status'],
  summary: 'Sanitized recent ETL batch audits',
  middleware: [
    setValidationErrorCode('INVALID_ADMIN_REQUEST'),
    authz({ kind: 'public' }),
  ],
  request: {
    query: PlatformStatusAuditsQuerySchema,
  },
  responses: {
    200: {
      description: 'Sanitized batch audit summaries',
      content: { 'application/json': { schema: PlatformStatusAuditsResponseSchema } },
    },
    400: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

export function createHealthStatusTypedRoutes(rt: PlatformServerRuntime) {
  const {
    domainExtension,
    authConfig,
    nowMs,
    serverStartedAtMs,
    filePointerStore,
    pointerAdapter,
    activeProviderId,
    dcdnConfig,
    dcdnMetrics,
    readActivePointer,
    ensureHydrated,
    syncControlPlaneEpoch,
    resolveOptionalViewerRole,
  } = rt;

  const app = new OpenAPIHono<TypedPlatformEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(
          {
            ok: false as const,
            code: 'INVALID_ADMIN_REQUEST' as const,
            message: formatZodErrorMessage(result.error),
          },
          400,
          { 'Cache-Control': 'no-store' },
        );
      }
      return undefined;
    },
  });

  for (const corsPath of ['/healthz', '/api/health', '/api/status'] as const) {
    app.options(corsPath, authz({ kind: 'public' }), (c) =>
      c.body(null, 204, {
        ...PUBLIC_STATUS_CORS_HEADERS,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      }),
    );
  }

  return app
    .openapi(healthzRoute, (c) =>
      c.json(
        {
          ok: true as const,
          status: 'ok' as const,
          domainId: domainExtension.domainId,
          aiEnabled: rt.aiEnabled,
          checkedAt: new Date(nowMs()).toISOString(),
        },
        200,
        {
          ...PUBLIC_STATUS_CORS_HEADERS,
          'Cache-Control': 'no-store',
        },
      ),
    )
    .openapi(apiHealthRoute, (c) =>
      c.json(
        {
          ok: true as const,
          status: 'ok' as const,
          domainId: domainExtension.domainId,
          aiEnabled: rt.aiEnabled,
          checkedAt: new Date(nowMs()).toISOString(),
        },
        200,
        {
          ...PUBLIC_STATUS_CORS_HEADERS,
          'Cache-Control': 'no-store',
        },
      ),
    )
    .openapi(readyzRoute, async (c) => {
      await ensureHydrated();
      const pointer = await readActivePointer();
      return c.json(
        {
          ok: true as const,
          domainId: domainExtension.domainId,
          activeVersion: pointer?.activeVersion ?? null,
          releaseExists: pointer !== null,
          storageBackend: pointer?.storageBackend ?? pointerAdapter.getStorageBackend(),
          pointerRevision: pointer?.pointerRevision ?? null,
        },
        200,
        { 'Cache-Control': 'no-store' },
      );
    })
    .openapi(statusRoute, async (c) => {
      const reqLike = toIncomingMessageLike(c.req.raw, c.env?.incoming);
      const crossOriginWildcard = isCrossOriginWildcardStatusRequest(
        reqLike,
        authConfig.allowedOrigins,
      );
      const [viewerRole, epochState] = await Promise.all([
        crossOriginWildcard
          ? Promise.resolve('anonymous' as const)
          : resolveOptionalViewerRole(reqLike),
        syncControlPlaneEpoch(),
      ]);

      const [pointerSnapshot, rawAudits] = await Promise.all([
        pointerAdapter.getStatusSnapshot(domainExtension.domainId),
        pointerAdapter.readBatchAuditsAsync(domainExtension.domainId, 20),
      ]);
      const schedulerRuns = readAuxiliarySafe(() =>
        filePointerStore.readSchedulerLedger(domainExtension.domainId, 10),
      );
      const warmupReceipts = readAuxiliarySafe(() =>
        filePointerStore.readWarmupReceipts(domainExtension.domainId, 20),
      );
      const rawLatestDrill =
        readAuxiliarySafe(() =>
          filePointerStore.readRollbackDrills(domainExtension.domainId, 1),
        )[0] ?? null;
      const latestRollbackDrill = rawLatestDrill
        ? {
            ...rawLatestDrill,
            reason: sanitizeObservabilityText(rawLatestDrill.reason).slice(
              0,
              MAX_ROLLBACK_REASON_LENGTH,
            ),
          }
        : null;

      const pointer = pointerSnapshot.pointer;
      rt.setResolvedActivePointerIsSynthetic(pointer?.isSynthetic ?? true);
      const releaseExists = pointer !== null;
      const activeVersion = pointer?.activeVersion ?? null;
      const recentBatches = rawAudits.map(sanitizeBatchAuditSummary);
      const latestBatch = recentBatches[0] ?? null;
      const sanitizedRuns = schedulerRuns.map(sanitizeSchedulerRunSummary);
      const latestSchedulerRun = sanitizedRuns[0] ?? null;

      const batchTs = latestBatch
        ? resolveRecordTimestampMs(latestBatch.completedAt, latestBatch.startedAt)
        : Number.NEGATIVE_INFINITY;
      const schedTs = latestSchedulerRun
        ? resolveRecordTimestampMs(latestSchedulerRun.completedAt, latestSchedulerRun.startedAt)
        : Number.NEGATIVE_INFINITY;

      let retainedFallbackActive = false;
      let batchHealthStatus: BatchHealthStatus = 'uninitialized';

      if (latestBatch === null && latestSchedulerRun === null) {
        retainedFallbackActive = false;
        batchHealthStatus = 'uninitialized';
      } else if (batchTs > schedTs && latestBatch !== null) {
        if (latestBatch.status === 'PASSED') {
          retainedFallbackActive = false;
          batchHealthStatus = 'healthy';
        } else if (latestBatch.status === 'RUNNING') {
          retainedFallbackActive = false;
          batchHealthStatus = 'running';
        } else {
          retainedFallbackActive = latestBatch.fallbackToRetained;
          batchHealthStatus = retainedFallbackActive ? 'retained_fallback' : 'degraded';
        }
      } else if (schedTs > batchTs && latestSchedulerRun !== null) {
        if (latestSchedulerRun.status === 'SUCCEEDED') {
          retainedFallbackActive = false;
          batchHealthStatus = 'healthy';
        } else if (latestSchedulerRun.status === 'RUNNING') {
          retainedFallbackActive = false;
          batchHealthStatus = 'running';
        } else {
          retainedFallbackActive = latestSchedulerRun.fallbackToRetained;
          batchHealthStatus = retainedFallbackActive ? 'retained_fallback' : 'degraded';
        }
      } else {
        retainedFallbackActive = Boolean(
          (latestBatch &&
            (latestBatch.status === 'FAILED' || latestBatch.status === 'ROLLED_BACK') &&
            latestBatch.fallbackToRetained) ||
            (latestSchedulerRun &&
              (latestSchedulerRun.status === 'BLOCKED' ||
                latestSchedulerRun.status === 'FAILED') &&
              latestSchedulerRun.fallbackToRetained),
        );
        if (retainedFallbackActive) {
          batchHealthStatus = 'retained_fallback';
        } else if (
          latestBatch?.status === 'RUNNING' ||
          latestSchedulerRun?.status === 'RUNNING'
        ) {
          batchHealthStatus = 'running';
        } else if (
          latestBatch?.status === 'FAILED' ||
          latestBatch?.status === 'ROLLED_BACK' ||
          latestSchedulerRun?.status === 'FAILED' ||
          latestSchedulerRun?.status === 'BLOCKED'
        ) {
          batchHealthStatus = 'degraded';
        } else {
          batchHealthStatus = 'healthy';
        }
      }

      const latestWarmupReceipt =
        (activeVersion ? warmupReceipts.find((r) => r.dataVersion === activeVersion) : undefined) ??
        warmupReceipts[0] ??
        null;

      let overallStatus: PlatformOverallStatus;
      if (epochState.killSwitchActive || !releaseExists) {
        overallStatus = 'outage';
      } else if (
        retainedFallbackActive ||
        batchHealthStatus === 'degraded' ||
        (latestWarmupReceipt !== null &&
          !latestWarmupReceipt.dryRun &&
          (!latestWarmupReceipt.ok || latestWarmupReceipt.totalFailed > 0))
      ) {
        overallStatus = 'degraded';
      } else {
        overallStatus = 'operational';
      }

      const activeManifestArtifacts = (
        pointerSnapshot.activeManifest as { readonly artifacts?: unknown } | null
      )?.artifacts;
      const matchingVersion = activeVersion
        ? pointerSnapshot.versions.find((v) => v.dataVersion === activeVersion)
        : undefined;
      const artifactCount = Array.isArray(activeManifestArtifacts)
        ? activeManifestArtifacts.length
        : (matchingVersion?.artifactCount ?? 0);

      const availableVersions = pointerSnapshot.versions.map((v) =>
        sanitizeReleaseVersionSummary(v, activeVersion),
      );
      const recentHistory = pointerSnapshot.history
        .slice(0, 20)
        .map(sanitizePointerHistoryEntry);

      const dcdnMetricsSnap = dcdnMetrics.snapshot();
      const syntheticFlags: boolean[] = [];
      if (pointer?.isSynthetic !== undefined) {
        syntheticFlags.push(Boolean(pointer.isSynthetic));
      }
      if (latestBatch !== null) {
        syntheticFlags.push(latestBatch.isSynthetic);
      }
      if (availableVersions.length > 0) {
        syntheticFlags.push(availableVersions.every((v) => v.isSynthetic));
      }
      const syntheticDataOnly =
        syntheticFlags.length === 0 ? true : syntheticFlags.every(Boolean);

      const checkedAt = new Date(nowMs()).toISOString();
      const sanitizedDomainObservability = domainExtension.observability
        ? stripLatencyFieldsFromObservability(domainExtension.observability)
        : undefined;
      const serviceSpecs =
        sanitizedDomainObservability && sanitizedDomainObservability.services.length > 0
          ? sanitizedDomainObservability.services
          : DEFAULT_AVAILABILITY_SERVICES;
      const modules: ModuleAvailabilityEntry[] = serviceSpecs.map((svc) => {
        let moduleStatus: ModuleAvailabilityStatus = 'operational';
        let detailZh = svc.detailZh;
        let detailEn = svc.detailEn;

        switch (svc.signalSource) {
          case 'api':
            moduleStatus = overallStatus;
            detailZh = `${svc.detailZh} · ${
              moduleStatus === 'operational'
                ? '运行正常'
                : moduleStatus === 'degraded'
                  ? '部分降级'
                  : '服务不可用'
            }`;
            detailEn = `${svc.detailEn} · ${moduleStatus}`;
            break;
          case 'batch':
            if (batchHealthStatus === 'uninitialized') {
              moduleStatus = 'unknown';
            } else if (
              batchHealthStatus === 'retained_fallback' ||
              batchHealthStatus === 'degraded'
            ) {
              moduleStatus = 'degraded';
            } else {
              moduleStatus = 'operational';
            }
            detailZh = `${svc.detailZh} · 批次 ${batchHealthStatus}`;
            detailEn = `${svc.detailEn} · Batch ${batchHealthStatus}`;
            break;
          case 'release':
            if (!releaseExists) {
              moduleStatus = 'outage';
            } else if (retainedFallbackActive) {
              moduleStatus = 'degraded';
            } else {
              moduleStatus = 'operational';
            }
            detailZh = `${svc.detailZh} · 当前版本 ${activeVersion ?? '未发布'}`;
            detailEn = `${svc.detailEn} · Active ${activeVersion ?? 'uninitialized'}`;
            break;
          case 'warmup':
            if (
              latestWarmupReceipt &&
              !latestWarmupReceipt.dryRun &&
              (!latestWarmupReceipt.ok || latestWarmupReceipt.totalFailed > 0)
            ) {
              moduleStatus = 'degraded';
            } else if (dcdnConfig.enabled && !latestWarmupReceipt) {
              moduleStatus = 'unknown';
            } else {
              moduleStatus = 'operational';
            }
            if (latestWarmupReceipt) {
              detailZh = `${svc.detailZh} · 预热 ${latestWarmupReceipt.totalSucceeded}/${latestWarmupReceipt.totalPlanned}`;
              detailEn = `${svc.detailEn} · Warmup ${latestWarmupReceipt.totalSucceeded}/${latestWarmupReceipt.totalPlanned}`;
            }
            break;
          case 'auth':
            moduleStatus = epochState.killSwitchActive ? 'outage' : 'operational';
            detailZh = `${svc.detailZh} · Epoch #${epochState.globalEpoch}${epochState.killSwitchActive ? '（止损已触发）' : ''}`;
            detailEn = `${svc.detailEn} · Epoch #${epochState.globalEpoch}${epochState.killSwitchActive ? ' (Kill-Switch Active)' : ''}`;
            break;
        }

        return {
          id: svc.id,
          nameZh: svc.nameZh,
          nameEn: svc.nameEn,
          detailZh,
          detailEn,
          status: moduleStatus,
          signalSource: svc.signalSource,
          checkedAt,
        };
      });

      const payload = {
        ok: true as const,
        schemaVersion: 1 as const,
        domainId: domainExtension.domainId,
        generatedAt: checkedAt,
        checkedAt,
        overallStatus,
        modules,
        batchHealth: {
          window: DAILY_SCHEDULE_WINDOW,
          status: batchHealthStatus,
          retainedFallbackActive,
          latestBatch,
          latestSchedulerRun,
          recentBatches,
        },
        releasePointer: {
          releaseExists: pointer !== null,
          storageBackend: pointerSnapshot.storageBackend,
          activeVersion,
          previousVersion: pointer?.previousVersion ?? null,
          pointerRevision: pointer?.pointerRevision ?? null,
          switchedAt: pointer?.switchedAt ?? null,
          isSynthetic: pointer?.isSynthetic ?? null,
          sourceMode: pointer?.sourceMode ?? null,
          manifestSha256: pointer?.manifestSha256 ?? null,
          artifactCount,
          availableVersions,
          recentHistory,
          latestRollbackDrill,
        },
        warmupTelemetry: {
          dcdnEnabled: dcdnConfig.enabled,
          edgeSlicePathStyle: dcdnConfig.edgeSlicePathStyle,
          enforceActiveVersion: dcdnConfig.enforceActiveVersion,
          latestReceipt: latestWarmupReceipt,
          edgeSignatureMetrics: {
            totalRequests: dcdnMetricsSnap.totalRequests,
            allowedRequests: dcdnMetricsSnap.allowedRequests,
            deniedRequests: dcdnMetricsSnap.deniedRequests,
          },
        },
        controlPlaneHealth: {
          status: (epochState.killSwitchActive ? 'kill_switch_active' : 'ok') as
            | 'ok'
            | 'kill_switch_active',
          securityEpoch: epochState.globalEpoch,
          policyRevision: epochState.policyRevision,
          killSwitchActive: epochState.killSwitchActive,
          mcpEnabled: rt.aiEnabled ? epochState.mcpEnabled : false,
          updatedAt: epochState.updatedAt,
          authProvider: activeProviderId,
          controlPlaneDriver: authConfig.controlPlane.driver,
        },
        diagnostics: {
          uptimeSeconds: Math.max(0, Math.floor((nowMs() - serverStartedAtMs) / 1000)),
          syntheticDataOnly,
          redactedSecrets: true as const,
          viewerRole,
          canTriggerRollback: viewerRole === 'platform_admin',
        },
        ...(sanitizedDomainObservability
          ? { domainObservability: sanitizedDomainObservability }
          : {}),
      };

      return c.json(payload as any, 200, {
        ...PUBLIC_STATUS_CORS_HEADERS,
        'Cache-Control': 'no-store',
      });
    })
    .openapi(statusAuditsRoute, async (c) => {
      const query = c.req.valid('query');
      const limit = query.limit ?? 20;
      const statusFilter = query.status ?? null;
      const gateFilter = query.gate ?? null;

      await ensureHydrated();
      const [pointer, rawAudits] = await Promise.all([
        readActivePointer(),
        pointerAdapter.readBatchAuditsAsync(
          domainExtension.domainId,
          statusFilter || gateFilter ? 200 : limit,
        ),
      ]);
      const sanitizedAll = rawAudits.map(sanitizeBatchAuditSummary);
      const latest = sanitizedAll[0] ?? null;
      const retainedFallbackActive = Boolean(
        latest &&
          (latest.status === 'FAILED' || latest.status === 'ROLLED_BACK') &&
          latest.fallbackToRetained,
      );
      const filtered = sanitizedAll
        .filter((audit) => {
          if (statusFilter && audit.status !== statusFilter) {
            return false;
          }
          if (gateFilter && !audit.gates.some((g) => g.gateName === gateFilter)) {
            return false;
          }
          return true;
        })
        .slice(0, limit);

      return c.json(
        {
          ok: true as const,
          domainId: domainExtension.domainId,
          activeVersion: pointer?.activeVersion ?? null,
          retainedFallbackActive,
          totalReturned: filtered.length,
          audits: filtered.map((audit) => ({
            ...audit,
            gates: [...audit.gates],
          })),
        },
        200,
        { 'Cache-Control': 'no-store' },
      );
    });
}
