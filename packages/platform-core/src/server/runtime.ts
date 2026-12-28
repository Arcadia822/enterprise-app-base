import type { PartialEnterpriseAppFeatureFlags } from '@local-bi/contracts';
import { resolveAuthConfigFromEnv } from '../auth/config.ts';
import {
  resolveAiEnabledFromEnv,
  resolveEnterpriseAppConfig,
  resolvePlatformAiEnabled,
} from '../config/enterprise-app-config.ts';
import { defaultStorageProviderRegistry } from '../providers/storage-provider-registry.ts';
import { createAuthCoreRuntime, createAuthRuntime } from './runtime/auth/index.ts';
import { createControlPlaneRuntime } from './runtime/control-plane.ts';
import { createDcdnRuntime } from './runtime/dcdn.ts';
import { createMcpRuntime } from './runtime/mcp.ts';
import {
  createNotificationsRuntime,
  type NotificationsProviderWiringOptions,
} from './runtime/notifications.ts';
import { createObservabilityRuntime } from './runtime/observability.ts';
import { createOrgDirectoryRuntime } from './runtime/org-directory.ts';
import { createPermissionsRuntime } from './runtime/permissions/index.ts';
import { createStorageRuntime } from './runtime/storage.ts';
import type {
  ApiDomainExtensionWithBackendSpi,
  PlatformServerOptions,
} from './types.ts';

export { resolveAiEnabledFromEnv, resolvePlatformAiEnabled };

/**
 * L6 Thin Compatibility Facade: composes acyclic L0–L5 runtime modules
 * (`observability`, `control-plane`, `storage`, `org-directory`, `dcdn`,
 * `permissions`, `auth`, `mcp`, `notifications`) with declarative
 * `EnterpriseAppConfig` feature flags and `ProviderRegistry` wiring, while
 * preserving the 100% identical `PlatformServerRuntime` surface.
 */
export function createPlatformServerRuntime(options: PlatformServerOptions) {
  const { domainExtension, lakeRoot } = options;
  const domainSpi = domainExtension as ApiDomainExtensionWithBackendSpi;
  const authConfig = options.auth?.config ?? resolveAuthConfigFromEnv({});
  const domainSlices = domainExtension.slices ?? [];
  const domainColumnWhitelists = domainExtension.columnWhitelists ?? {};

  // L0: Declarative EnterpriseAppConfig (explicit > env > domain > defaults)
  const explicitFeatures: PartialEnterpriseAppFeatureFlags = {
    ...(options.dcdn?.enabled !== undefined ? { dcdn: options.dcdn.enabled } : {}),
    ...options.appConfig?.features,
  };
  const resolvedAppConfig = resolveEnterpriseAppConfig({
    ...(options.appConfig !== undefined || Object.keys(explicitFeatures).length > 0
      ? {
          appConfig: {
            ...options.appConfig,
            ...(Object.keys(explicitFeatures).length > 0 ? { features: explicitFeatures } : {}),
          },
        }
      : {}),
    ...(options.aiEnabled !== undefined ? { aiEnabled: options.aiEnabled } : {}),
    env: options.env ?? {},
    domainExtension: domainSpi,
  });
  const appConfig = resolvedAppConfig.config;
  const aiEnabled = appConfig.features.ai;

  const shouldOverrideAuthProvider =
    options.appConfig?.providers?.sso !== undefined ||
    (resolvedAppConfig.sources.providers.sso.source !== 'default' &&
      options.auth?.config === undefined);
  const effectiveAuthConfig = shouldOverrideAuthProvider
    ? { ...authConfig, providerId: appConfig.providers.sso }
    : authConfig;

  // L0: Observability
  const observability = createObservabilityRuntime({
    domainId: domainExtension.domainId,
    logger: options.logger,
    nowMs: options.auth?.nowMs,
  });

  // L1: Control Plane & RuntimeSyncCoordinator
  const controlPlane = createControlPlaneRuntime({
    domainId: domainExtension.domainId,
    lakeRoot,
    authConfig: effectiveAuthConfig,
    controlPlaneOptions: options.controlPlane,
    domainDbOptions: options.domainDb,
    hasCustomSessionStore: Boolean(options.auth?.sessionStore),
    nowMs: observability.nowMs,
    logger: observability.logger,
  });

  // L1: Storage (with optional StorageProviderRegistry resolution)
  let resolvedObjectStorage = options.objectStorage;
  if (!resolvedObjectStorage) {
    const storageRegistry = options.providers?.storage;
    const storageFromAppConfig = resolvedAppConfig.sources.providers.storage.source !== 'default';
    const targetStorageDriver = storageFromAppConfig
      ? appConfig.providers.storage
      : effectiveAuthConfig.objectStorage.driver;
    const matchingRuntimeConfig =
      effectiveAuthConfig.objectStorage.driver === targetStorageDriver
        ? effectiveAuthConfig.objectStorage
        : undefined;
    if (storageRegistry) {
      resolvedObjectStorage = storageRegistry.resolve(targetStorageDriver, {
        ...(matchingRuntimeConfig !== undefined ? { runtimeConfig: matchingRuntimeConfig } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        deps: { lakeRoot },
      });
    } else if (
      storageFromAppConfig &&
      appConfig.providers.storage !== 'local' &&
      effectiveAuthConfig.objectStorage.driver === 'local'
    ) {
      resolvedObjectStorage = defaultStorageProviderRegistry.resolve(appConfig.providers.storage, {
        ...(matchingRuntimeConfig !== undefined ? { runtimeConfig: matchingRuntimeConfig } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        deps: { lakeRoot },
      });
    }
  }

  const storage = createStorageRuntime({
    domainId: domainExtension.domainId,
    lakeRoot,
    objectStorageConfig: effectiveAuthConfig.objectStorage,
    objectStorage: resolvedObjectStorage,
    controlPlaneStore: controlPlane.controlPlaneStore,
    syncCoordinator: controlPlane.syncCoordinator,
    nowMs: observability.nowMs,
  });

  // L4a: Auth Core (priority-10 auth-session sync participant; zero L2/L3 deps)
  const authCore = createAuthCoreRuntime({
    domainExtension: domainSpi,
    authConfig: effectiveAuthConfig,
    authOptions: options.auth,
    ssoProviderRegistry: options.providers?.sso,
    controlPlaneStore: controlPlane.controlPlaneStore,
    nowMs: observability.nowMs,
    syncCoordinator: controlPlane.syncCoordinator,
  });

  // L2: Org Directory (priority-20 org-directory sync participant)
  const orgDirectory = createOrgDirectoryRuntime({
    lakeRoot,
    authConfig: effectiveAuthConfig,
    orgSyncOptions: options.orgSync,
    controlPlaneStore: controlPlane.controlPlaneStore,
    provider: authCore.provider,
    activeProviderId: authCore.activeProviderId,
    sessionStore: authCore.sessionStore,
    directoryFixtureUsers: domainExtension.directoryFixtures?.users,
    permissionsCatalog: domainExtension.permissionsCatalog,
    nowMs: observability.nowMs,
    logger: observability.logger,
    syncCoordinator: controlPlane.syncCoordinator,
  });

  // L3: Permissions (priority-30 policies sync participant; invalidates L2 cache + applies session epoch via callback)
  let clearSliceCache: () => void = () => {};
  const permissions = createPermissionsRuntime({
    domainExtension: domainSpi,
    authConfig: effectiveAuthConfig,
    cerbosOptions: options.cerbos,
    createDefaultPermissionsConfig: options.createDefaultPermissionsConfig,
    controlPlaneStore: controlPlane.controlPlaneStore,
    auditLogger: controlPlane.auditLogger,
    orgDirectory,
    provider: authCore.provider,
    activeProviderId: authCore.activeProviderId,
    nowMs: observability.nowMs,
    syncCoordinator: controlPlane.syncCoordinator,
    onPolicyMutated: (nextEpoch) => {
      clearSliceCache();
      authCore.applyEpochToSessionStore(nextEpoch);
    },
  });

  // L2: DCDN & Edge Slice Pruning (priority-40 dcdn-cache invalidation participant)
  const effectiveDcdnOptions =
    resolvedAppConfig.sources.features.dcdn.source !== 'default'
      ? { ...options.dcdn, enabled: appConfig.features.dcdn }
      : options.dcdn;
  const dcdn = createDcdnRuntime({
    domainExtension: domainSpi,
    authConfig: effectiveAuthConfig,
    dcdnOptions: effectiveDcdnOptions,
    slicePruner: options.slicePruner,
    nowMs: observability.nowMs,
    getPermissionsCatalog: permissions.getPermissionsCatalog,
    isV3PdpWithoutDeclarativePolicy: permissions.isV3PdpWithoutDeclarativePolicy,
    syncCoordinator: controlPlane.syncCoordinator,
  });
  clearSliceCache = dcdn.clearPrunedSliceCache;

  // L4: Auth Request Pipeline
  const auth = createAuthRuntime({
    core: authCore,
    domainExtension: domainSpi,
    authConfig: effectiveAuthConfig,
    authOptions: options.auth,
    ssoProviderRegistry: options.providers?.sso,
    controlPlaneStore: controlPlane.controlPlaneStore,
    auditLogger: controlPlane.auditLogger,
    orgDirectory,
    permissions,
    pdp: permissions.pdp,
    nowMs: observability.nowMs,
    syncCoordinator: controlPlane.syncCoordinator,
    ensureHydrated: controlPlane.ensureHydrated,
    syncControlPlaneEpoch: controlPlane.syncControlPlaneEpoch,
  });

  // L5: MCP & Agent Guide
  const mcp = createMcpRuntime({
    domainExtension: domainSpi,
    authConfig: effectiveAuthConfig,
    mcpOptions: options.mcp,
    aiEnabled,
    nowMs: observability.nowMs,
    controlPlaneStore: controlPlane.controlPlaneStore,
    sessionStore: auth.sessionStore,
    sessionBridge: auth.sessionBridge,
    syncControlPlaneEpoch: controlPlane.syncControlPlaneEpoch,
    enforceLoginAllowlistForSession: auth.enforceLoginAllowlistForSession,
  });

  // L5: Notifications & Scheduled Reports
  const notifFromAppConfig = resolvedAppConfig.sources.providers.notifications.source !== 'default';
  const notificationsOptions: NotificationsProviderWiringOptions | undefined =
    options.notifications !== undefined ||
    options.providers?.notifications !== undefined ||
    notifFromAppConfig
      ? {
          ...options.notifications,
          notificationProviderRegistry:
            options.notifications?.notificationProviderRegistry ?? options.providers?.notifications,
          notificationProviderId:
            options.notifications?.notificationProviderId ??
            (notifFromAppConfig ? appConfig.providers.notifications : undefined),
          notificationEnv: options.notifications?.notificationEnv ?? options.env,
        }
      : undefined;

  const notificationsEnabled =
    resolvedAppConfig.sources.features.notifications.source === 'default'
      ? true
      : appConfig.features.notifications;

  const notifications = createNotificationsRuntime({
    domainExtension: domainSpi,
    authConfig: effectiveAuthConfig,
    reportsOptions: options.reports,
    notificationsOptions,
    aiEnabled,
    reportsEnabled: appConfig.features.reports,
    notificationsEnabled,
    slicePruner: options.slicePruner,
    nowMs: observability.nowMs,
    hasExplicitNowMs: options.auth?.nowMs !== undefined,
    logger: observability.logger,
    controlPlaneStore: controlPlane.controlPlaneStore,
    storage,
    orgDirectory,
    permissions,
    ensureHydrated: controlPlane.ensureHydrated,
    syncControlPlaneEpoch: controlPlane.syncControlPlaneEpoch,
  });

  return {
    options,
    domainExtension,
    appConfig,
    appConfigSources: resolvedAppConfig.sources,
    appConfigDiagnostics: resolvedAppConfig.diagnostics,
    aiEnabled,
    lakeRoot,
    domainSlices,
    domainColumnWhitelists,
    authConfig: effectiveAuthConfig,
    observability,
    nowMs: observability.nowMs,
    serverStartedAtMs: observability.serverStartedAtMs,
    logger: observability.logger,
    ...controlPlane,
    ...storage,
    ...orgDirectory,
    ...dcdn,
    ...permissions,
    ...auth,
    ...mcp,
    ...notifications,
    close: async () => {
      await controlPlane.close();
    },
  };
}

export type PlatformServerRuntime = ReturnType<typeof createPlatformServerRuntime>;
