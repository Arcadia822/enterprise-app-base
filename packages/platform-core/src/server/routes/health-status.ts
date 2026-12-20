import {
  BatchHealthStatus,
  DomainObservabilitySpec,
  EtlBatchAuditRecord,
  ModuleAvailabilityEntry,
  ModuleAvailabilityStatus,
  PlatformOverallStatus,
  PlatformStatusAuditsResponse,
  PlatformStatusResponse,
  PlatformStatusServiceSpec,
} from '@local-bi/contracts';

import {
  parseAgentGuideDocFilename,
  resolveAgentGuideOrigin,
} from '../../agent-guide/index.ts';

import {
  sanitizeObservabilityText,
} from '../../lake/release-pointer.ts';

import {
  sendError,
  sendJson,
} from '../http-helpers.ts';
import {
  DAILY_SCHEDULE_WINDOW,
  MAX_ROLLBACK_REASON_LENGTH,
  readAuxiliarySafe,
  resolveRecordTimestampMs,
  SAFE_GATE_NAME_RE,
  sanitizeBatchAuditSummary,
  sanitizePointerHistoryEntry,
  sanitizeReleaseVersionSummary,
  sanitizeSchedulerRunSummary,
  VALID_BATCH_AUDIT_STATUSES,
} from '../sanitizers.ts';
import type { PlatformRouteRequest } from './types.ts';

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

function applyPublicStatusCors(res: import('node:http').ServerResponse): void {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, OPTIONS');
  res.setHeader('access-control-allow-headers', 'Accept');
  res.setHeader('access-control-max-age', '600');
}

function isCrossOriginWildcardStatusRequest(
  req: import('node:http').IncomingMessage,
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

export async function handleHealthStatusRoutes(input: PlatformRouteRequest): Promise<boolean> {
  const { rt, req, res, method, path, parsedUrl, rawUrl, rawUrlPath } = input;
  const {
    options,
    domainExtension,
    authConfig,
    agentGuideRegistry,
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

  let fellThrough = false;
  const dispatch = async (): Promise<void> => {
      if (
        rt.aiEnabled &&
        (rawUrlPath === '/agent-guide' || rawUrlPath.startsWith('/agent-guide/'))
      ) {
        const docFilename = parseAgentGuideDocFilename(rawUrl);
        if (!docFilename || !agentGuideRegistry.has(docFilename)) {
          res.writeHead(404, {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          res.end(method === 'HEAD' ? undefined : 'Agent guide document not found\n');
          return;
        }
        if (method !== 'GET' && method !== 'HEAD') {
          res.writeHead(405, {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            allow: 'GET, HEAD',
          });
          res.end('Method not allowed\n');
          return;
        }
        const guideOrigin = resolveAgentGuideOrigin({
          req,
          allowedOrigins: authConfig.allowedOrigins,
          cookieSecure: authConfig.cookieSecure,
          configuredBaseUrl: authConfig.mcp.verificationBaseUrl,
        });
        const markdown = agentGuideRegistry.render(docFilename, guideOrigin);
        if (markdown === null) {
          res.writeHead(404, {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          res.end(method === 'HEAD' ? undefined : 'Agent guide document not found\n');
          return;
        }
        const bodyBuf = Buffer.from(markdown, 'utf8');
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'cache-control': 'public, max-age=300',
          'x-content-type-options': 'nosniff',
          'content-length': String(bodyBuf.byteLength),
          vary: 'Host, X-Forwarded-Host, X-Forwarded-Proto',
        });
        res.end(method === 'HEAD' ? undefined : bodyBuf);
        return;
      }

      if (
        method === 'OPTIONS' &&
        (path === '/healthz' || path === '/api/health' || path === '/api/status')
      ) {
        applyPublicStatusCors(res);
        res.writeHead(204, {
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end();
        return;
      }

      if (method === 'GET' && (path === '/healthz' || path === '/api/health')) {
        applyPublicStatusCors(res);
        sendJson(res, 200, {
          ok: true,
          status: 'ok',
          domainId: domainExtension.domainId,
          aiEnabled: rt.aiEnabled,
          checkedAt: new Date(nowMs()).toISOString(),
        });
        return;
      }

      if (method === 'GET' && path === '/readyz') {
        await ensureHydrated();
        const pointer = await readActivePointer();
        sendJson(res, 200, {
          ok: true,
          domainId: domainExtension.domainId,
          activeVersion: pointer?.activeVersion ?? null,
          releaseExists: pointer !== null,
          storageBackend: pointer?.storageBackend ?? pointerAdapter.getStorageBackend(),
          pointerRevision: pointer?.pointerRevision ?? null,
        });
        return;
      }

      if (method === 'GET' && path === '/api/status') {
        applyPublicStatusCors(res);
        const crossOriginWildcard = isCrossOriginWildcardStatusRequest(
          req,
          authConfig.allowedOrigins,
        );
        const [resolvedViewerRole, epochState] = await Promise.all([
          crossOriginWildcard ? Promise.resolve('anonymous' as const) : resolveOptionalViewerRole(req),
          syncControlPlaneEpoch(),
        ]);
        const viewerRole = resolvedViewerRole;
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

        const payload: PlatformStatusResponse = {
          ok: true,
          schemaVersion: 1,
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
            status: epochState.killSwitchActive ? 'kill_switch_active' : 'ok',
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
            redactedSecrets: true,
            viewerRole,
            canTriggerRollback: viewerRole === 'platform_admin',
          },
          ...(sanitizedDomainObservability
            ? { domainObservability: sanitizedDomainObservability }
            : {}),
        };
        sendJson(res, 200, payload);
        return;
      }

      if (method === 'GET' && path === '/api/status/audits') {
        let limit = 20;
        const rawLimit = parsedUrl.searchParams.get('limit');
        if (rawLimit !== null) {
          const trimmedLimit = rawLimit.trim();
          const parsedLimit = /^\d+$/.test(trimmedLimit) ? Number(trimmedLimit) : Number.NaN;
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
            sendError(
              res,
              400,
              'INVALID_ADMIN_REQUEST',
              'limit must be an integer between 1 and 100',
            );
            return;
          }
          limit = parsedLimit;
        }

        let statusFilter: EtlBatchAuditRecord['status'] | null = null;
        const rawStatus = parsedUrl.searchParams.get('status');
        if (rawStatus !== null) {
          const trimmedStatus = rawStatus.trim();
          if (!VALID_BATCH_AUDIT_STATUSES.has(trimmedStatus as EtlBatchAuditRecord['status'])) {
            sendError(
              res,
              400,
              'INVALID_ADMIN_REQUEST',
              'status must be one of RUNNING, PASSED, FAILED, ROLLED_BACK',
            );
            return;
          }
          statusFilter = trimmedStatus as EtlBatchAuditRecord['status'];
        }

        let gateFilter: string | null = null;
        const rawGate = parsedUrl.searchParams.get('gate');
        if (rawGate !== null) {
          const trimmedGate = rawGate.trim();
          if (!SAFE_GATE_NAME_RE.test(trimmedGate)) {
            sendError(
              res,
              400,
              'INVALID_ADMIN_REQUEST',
              'gate must be a valid gate identifier',
            );
            return;
          }
          gateFilter = trimmedGate;
        }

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

        const payload: PlatformStatusAuditsResponse = {
          ok: true,
          domainId: domainExtension.domainId,
          activeVersion: pointer?.activeVersion ?? null,
          retainedFallbackActive,
          totalReturned: filtered.length,
          audits: filtered,
        };
        sendJson(res, 200, payload);
        return;
      }
    fellThrough = true;
  };

  await dispatch();
  return !fellThrough || res.headersSent || res.writableEnded;
}
