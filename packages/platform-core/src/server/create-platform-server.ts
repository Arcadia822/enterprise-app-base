import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { EnterpriseAppFeatureFlagName } from '@local-bi/contracts';
import { verifySameOriginPost } from '../auth/middleware.ts';
import { isFeatureEnabled } from '../config/enterprise-app-config.ts';
import { createDomainRouter } from './domain-router.ts';
import { createNodeHonoBridge, DEFAULT_BYPASS_PREFIXES } from './http/node-bridge.ts';
import {
  createPlatformTypedApiApp,
  type PlatformApiRoutes,
} from './http/routes/index.ts';
import {
  computeWeakEtag,
  matchesIfNoneMatch,
  negotiateResponseEncoding,
  readJsonBody,
  requestHeadersByResponse,
  sendError,
  sendJson,
} from './http-helpers.ts';
import {
  createPlatformServerRuntime,
  resolveAiEnabledFromEnv,
  resolvePlatformAiEnabled,
} from './runtime.ts';
import { resolveRuntimeEnv } from './runtime-env.ts';
import {
  slimDirectoryUserItem,
  slimOrgDirectorySnapshotForHttp,
} from './sanitizers.ts';
import {
  handleAnalyticsDatasetRoutes,
  handleDomainMetaRoute,
} from './routes/analytics-datasets.ts';
import { handleAuthSessionRoutes } from './routes/auth-session.ts';
import { handleControlPlaneRoutes } from './routes/control-plane.ts';
import { handleHealthStatusRoutes } from './routes/health-status.ts';
import { handleMcpRoutes } from './routes/mcp.ts';
import { handleOrgDirectoryRoutes } from './routes/org-directory.ts';
import { handleGranularPermissionsRoutes } from './routes/permissions-granular.ts';
import { handlePermissionsAdminRoutes } from './routes/permissions-admin.ts';
import { handleReportRoutes } from './routes/reports.ts';
import { handleSavedViewRoutes } from './routes/saved-views.ts';
import { handleTelemetryRumRoutes } from './routes/telemetry-rum.ts';
import type { PlatformRouteRequest } from './routes/types.ts';
import type {
  ApiDomainExtensionWithBackendSpi,
  DomainDefaultPermissionsContext,
  DomainDefaultPermissionsFactory,
  PlatformAuthOptions,
  PlatformCerbosOptions,
  PlatformControlPlaneOptions,
  PlatformDcdnOptions,
  PlatformDomainBackendSpiHooks,
  PlatformDomainDbOptions,
  PlatformDomainFeatureFlags,
  PlatformMcpOptions,
  PlatformNotificationServiceLike,
  PlatformNotificationsOptions,
  PlatformOrgSyncOptions,
  PlatformReportsOptions,
  PlatformRequestHandler,
  PlatformServerOptions,
  PlatformTelemetryOptions,
  ServerSlicePruner,
} from './types.ts';

export {
  computeWeakEtag,
  matchesIfNoneMatch,
  negotiateResponseEncoding,
  resolveAiEnabledFromEnv,
  resolvePlatformAiEnabled,
  resolveRuntimeEnv,
  slimDirectoryUserItem,
  slimOrgDirectorySnapshotForHttp,
};
export {
  assertDomainSqlAllowed,
  assertReadOnlyDomainSqlAllowed,
  createDomainDbExecutor,
  createDomainDbHandleFromUrl,
  createReadOnlyDomainDbExecutor,
  DomainDbAccessDeniedError,
  resolveDomainDatabaseUrlFromEnv,
  verifyDomainDbRoleIsolation,
  type CreateDomainDbExecutorOptions,
  type CreateDomainDbHandleFromUrlOptions,
  type DomainDbHandle,
  type VerifyDomainDbRoleIsolationOptions,
} from './domain-db.ts';
export {
  checkEffectiveDataSourceAction,
  createPlatformRequestContext,
  DomainRouteHttpError,
  type CreatePlatformRequestContextInput,
} from './request-context.ts';
export {
  createDomainRouter,
  DomainRouteShadowingError,
  normalizeAndValidateDomainRouteSubpath,
  RESERVED_PLATFORM_ROUTE_PREFIXES,
  type DomainRouterDispatchDeps,
  type MountedDomainRouter,
} from './domain-router.ts';
export {
  createPlatformTypedApiApp,
  type PlatformApiRoutes,
} from './http/routes/index.ts';
export type {
  ApiDomainExtensionWithBackendSpi,
  DomainDefaultPermissionsContext,
  DomainDefaultPermissionsFactory,
  PlatformAuthOptions,
  PlatformCerbosOptions,
  PlatformControlPlaneOptions,
  PlatformDcdnOptions,
  PlatformDomainBackendSpiHooks,
  PlatformDomainDbOptions,
  PlatformDomainFeatureFlags,
  PlatformMcpOptions,
  PlatformNotificationServiceLike,
  PlatformNotificationsOptions,
  PlatformOrgSyncOptions,
  PlatformReportsOptions,
  PlatformRequestHandler,
  PlatformServerOptions,
  PlatformTelemetryOptions,
  ServerSlicePruner,
};

interface PlatformRouteRegistration {
  readonly handler: (input: PlatformRouteRequest) => Promise<boolean>;
  readonly requiredFeature?: EnterpriseAppFeatureFlagName;
}

const PLATFORM_ROUTE_REGISTRATIONS: readonly PlatformRouteRegistration[] = [
  { handler: handleHealthStatusRoutes },
  { handler: handleTelemetryRumRoutes },
  { handler: handleAuthSessionRoutes },
  { handler: handleDomainMetaRoute },
  { handler: handleSavedViewRoutes, requiredFeature: 'savedViews' },
  { handler: handleReportRoutes, requiredFeature: 'reports' },
  { handler: handleMcpRoutes, requiredFeature: 'ai' },
  { handler: handleOrgDirectoryRoutes, requiredFeature: 'orgDirectory' },
  { handler: handleGranularPermissionsRoutes, requiredFeature: 'permissions' },
  { handler: handlePermissionsAdminRoutes, requiredFeature: 'permissions' },
  { handler: handleControlPlaneRoutes },
  { handler: handleAnalyticsDatasetRoutes, requiredFeature: 'analytics' },
];

const PLATFORM_BRIDGE_BYPASS_PREFIXES: readonly string[] = [
  ...DEFAULT_BYPASS_PREFIXES,
  '/api/auth/feishu/events',
  '/agent-guide',
] as const;

function buildPlatformRuntimeAndHandler(options: PlatformServerOptions) {
  const rt = createPlatformServerRuntime(options);
  const typedApiApp = createPlatformTypedApiApp(rt);
  const typedApiBridge = createNodeHonoBridge(typedApiApp, {
    bypassPrefixes: PLATFORM_BRIDGE_BYPASS_PREFIXES,
  });
  const activeRouteHandlers = PLATFORM_ROUTE_REGISTRATIONS
    .filter(
      (entry) =>
        entry.requiredFeature === undefined || isFeatureEnabled(rt.appConfig, entry.requiredFeature),
    )
    .map((entry) => entry.handler);
  const domainRouter = createDomainRouter(rt.domainExtension.domainId);
  if (typeof rt.domainExtension.registerRoutes === 'function') {
    rt.domainExtension.registerRoutes(domainRouter, {
      domainId: rt.domainExtension.domainId,
      domainDbAvailable: rt.domainDb !== null,
    });
  }

  const handler: PlatformRequestHandler = async (req: IncomingMessage, res: ServerResponse) => {
    requestHeadersByResponse.set(res, req.headers);
    try {
      const method = req.method ?? 'GET';
      const rawUrl = req.url ?? '/';
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl, 'http://localhost');
      } catch {
        sendError(res, 400, 'SLICE_NOT_FOUND', 'Malformed request URL');
        return;
      }
      const path = parsedUrl.pathname;
      const rawUrlPath = rawUrl.split(/[?#]/, 1)[0] ?? '';

      if (await typedApiBridge(req, res)) {
        return;
      }

      const routeInput = {
        rt,
        req,
        res,
        method,
        path,
        parsedUrl,
        rawUrl,
        rawUrlPath,
      };

      for (const routeHandler of activeRouteHandlers) {
        if (await routeHandler(routeInput)) {
          return;
        }
      }

      if (domainRouter.routeCount > 0) {
        const handledByDomain = await domainRouter.dispatch(
          req,
          res,
          method,
          path,
          parsedUrl,
          {
            domainId: rt.domainExtension.domainId,
            pdp: rt.pdp,
            authenticate: (r, s) => rt.authenticateDomainRoute(r, s),
            verifyCsrf: (r, authMethod) =>
              verifySameOriginPost(r, rt.authConfig.allowedOrigins, {
                cookieSecure: rt.authConfig.cookieSecure,
                requireOriginOrReferer: authMethod !== 'bearer',
              }),
            auditLogger: rt.auditLogger,
            domainDb: rt.domainDb,
            logger: rt.logger,
            readJsonBody,
            sendJson,
            sendError,
          },
        );
        if (handledByDomain) {
          return;
        }
      }

      sendError(res, 404, 'SLICE_NOT_FOUND', `Route ${method} ${path} not found`);
    } catch (err) {
      const rawPath = (req.url ?? '/').split(/[?#]/, 1)[0] ?? '/';
      const segments = rawPath.split('/').filter(Boolean);
      const routeGroup = segments.length > 0 ? `/${segments.slice(0, 2).join('/')}` : '/';
      const rawReqId = req.headers['x-request-id'];
      const candidateReqId = Array.isArray(rawReqId) ? rawReqId[0] : rawReqId;
      const requestId =
        typeof candidateReqId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(candidateReqId.trim())
          ? candidateReqId.trim()
          : undefined;
      rt.logger.error('platform_unhandled_error', {
        env: resolveRuntimeEnv(process.env),
        ...(requestId ? { requestId } : {}),
        method: req.method ?? 'GET',
        routeGroup,
        errorName: err instanceof Error ? err.name : 'UnknownError',
      });
      if (!res.headersSent) {
        sendError(res, 503, 'CONTROL_PLANE_UNAVAILABLE', 'Internal platform error');
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };

  return { rt, handler };
}

export function createPlatformServer(options: PlatformServerOptions): Server {
  const { rt, handler } = buildPlatformRuntimeAndHandler(options);
  const server = createServer(handler);

  if (rt.shouldAutoReconcile) {
    let closed = false;
    let intervalTimer: ReturnType<typeof setInterval> | null = null;
    const runSafe = () => {
      if (closed) {
        return;
      }
      void rt.triggerBackgroundReconcile();
    };
    server.once('listening', () => {
      if (closed) {
        return;
      }
      runSafe();
      if (rt.reconcileIntervalMs > 0) {
        intervalTimer = setInterval(runSafe, rt.reconcileIntervalMs);
        intervalTimer.unref?.();
      }
    });
    server.once('close', () => {
      closed = true;
      if (intervalTimer !== null) {
        clearInterval(intervalTimer);
        intervalTimer = null;
      }
    });
  }

  if (rt.appConfig.features.reports && rt.reportScheduler) {
    const scheduler = rt.reportScheduler;
    let schedulerClosed = false;
    server.once('listening', () => {
      if (!schedulerClosed) {
        scheduler.start();
      }
    });
    server.once('close', () => {
      schedulerClosed = true;
      scheduler.stop();
    });
  }

  server.once('close', () => {
    void rt.close();
  });

  return server;
}

export function createPlatformRequestHandler(options: PlatformServerOptions): PlatformRequestHandler {
  const { rt, handler } = buildPlatformRuntimeAndHandler(options);
  handler.close = () => rt.close();
  return handler;
}
