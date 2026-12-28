import { isFeatureEnabled } from '../../../config/enterprise-app-config.ts';
import type { PlatformServerRuntime } from '../../runtime.ts';
import { resolveRuntimeEnv } from '../../runtime-env.ts';
import { jsonCompressionMiddleware } from '../compression.ts';
import { registerOpenApiEndpoint } from '../openapi.ts';
import { createTypedPlatformApp } from '../typed-app.ts';
import { createControlPlaneTypedRoutes } from './control-plane.ts';
import { createHealthStatusTypedRoutes } from './health-status.ts';
import { createOrgDirectoryTypedRoutes } from './org-directory.ts';
import { createPlatformHttpAuthzRuntime } from './runtime-authz.ts';
import { createSavedViewsTypedRoutes } from './saved-views.ts';

export { createControlPlaneTypedRoutes } from './control-plane.ts';
export { createHealthStatusTypedRoutes } from './health-status.ts';
export { createOrgDirectoryTypedRoutes } from './org-directory.ts';
export { createPlatformHttpAuthzRuntime } from './runtime-authz.ts';
export { createSavedViewsTypedRoutes } from './saved-views.ts';

function composeAllPlatformTier1Routes(rt: PlatformServerRuntime) {
  return createTypedPlatformApp({
    domainId: rt.domainExtension.domainId,
    logger: rt.logger,
    authzRuntime: createPlatformHttpAuthzRuntime(rt),
  })
    .route('/', createHealthStatusTypedRoutes(rt))
    .route('/', createSavedViewsTypedRoutes(rt))
    .route('/', createOrgDirectoryTypedRoutes(rt))
    .route('/', createControlPlaneTypedRoutes(rt));
}

/**
 * Strongly-typed Hono RPC route union across all migrated Tier-1 platform routes.
 * Consume with `hc<PlatformApiRoutes>(baseUrl)` for end-to-end TypeScript RPC inference.
 */
export type PlatformApiRoutes = ReturnType<typeof composeAllPlatformTier1Routes>;

export interface CreatePlatformTypedApiAppOptions {
  /**
   * Optional explicit runtime environment override for OpenAPI endpoint gating.
   * Defaults to `resolveRuntimeEnv(rt.options.env ?? process.env)`.
   */
  readonly runtimeEnv?: string;
}

/**
 * Builds the progressive Strangler-Fig `OpenAPIHono` router mounting Tier-1 migrated JSON
 * routes (respecting `appConfig.features.savedViews` and `appConfig.features.orgDirectory`)
 * plus `GET /api/openapi.json` (fail-closed admin-only in production).
 */
export function createPlatformTypedApiApp(
  rt: PlatformServerRuntime,
  options: CreatePlatformTypedApiAppOptions = {},
) {
  const runtimeEnv =
    options.runtimeEnv ?? resolveRuntimeEnv(rt.options.env ?? process.env);
  const authzRuntime = createPlatformHttpAuthzRuntime(rt);

  const app = createTypedPlatformApp({
    domainId: rt.domainExtension.domainId,
    logger: rt.logger,
    authzRuntime,
    runtimeEnv,
  });

  app.use('*', jsonCompressionMiddleware());

  app.route('/', createHealthStatusTypedRoutes(rt));
  if (isFeatureEnabled(rt.appConfig, 'savedViews')) {
    app.route('/', createSavedViewsTypedRoutes(rt));
  }
  if (isFeatureEnabled(rt.appConfig, 'orgDirectory')) {
    app.route('/', createOrgDirectoryTypedRoutes(rt));
  }
  app.route('/', createControlPlaneTypedRoutes(rt));

  registerOpenApiEndpoint(app, {
    path: '/api/openapi.json',
    title: 'Enterprise Platform API',
    version: '1.0.0',
    runtimeEnv,
    cookieSecure: rt.authConfig.cookieSecure,
    authzRuntime,
  });

  return app;
}
