import type {
  AuthorizationPdp,
  DeclarativeCerbosPolicy,
  DomainPermissionsCatalog,
} from '@local-bi/contracts';
import {
  createPlatformPolicyDecisionPoint,
  DEFAULT_PLATFORM_POLICIES,
  isInProcessDeclarativePolicyEngine,
  TwoLayerAuthorizer,
  V3PermissionsPdp,
  type CerbosRuntimeEnv,
  type CerbosService,
} from '../../../cerbos/index.ts';
import { isLayer2SliceDescriptor } from '../../sanitizers.ts';
import { SYNC_PARTICIPANT_PRIORITY } from '../control-plane.ts';
import {
  createAdminGuardrails,
  isAllowlistEntryPinnedToProtectedAdmin,
} from './admin-guardrails.ts';
import { createPermissionsPolicyService } from './policy-service.ts';
import type {
  CreatePermissionsRuntimeContext,
  PermissionsRuntime,
} from './types.ts';

export { createAdminGuardrails, isAllowlistEntryPinnedToProtectedAdmin } from './admin-guardrails.ts';
export { createPermissionsPolicyService } from './policy-service.ts';
export type {
  AdminGuardrailsRuntime,
  AdminRoleAssignmentGuardrailResult,
  BuildEffectivePrincipalOptions,
  BuildEffectivePrincipalResult,
  ConfiguredAdminLists,
  CreateAdminGuardrailsContext,
  CreatePermissionsPolicyServiceContext,
  CreatePermissionsRuntimeContext,
  EffectivePermissionsConfigResult,
  IdentityAdminCheckTarget,
  PermissionsPolicyServiceRuntime,
  PermissionsRuntime,
  ResolvedIdentityWithRbacAdmin,
  SavePermissionsConfigMutationInput,
  SavePermissionsConfigMutationResult,
  SimulateEffectivePermissionsInput,
  UpsertDeclarativePoliciesInput,
  UpsertDeclarativePoliciesResult,
} from './types.ts';

function uninitializedDefaultPermissionsConfig(): never {
  throw new Error('Permissions policy service not initialized');
}

/**
 * L3 Permissions runtime module: composes the fail-closed V3 / Cerbos PDP,
 * TwoLayerAuthorizer, admin/allowlist/last-admin guardrails, effective policy
 * persistence & principal builder, attribution simulator, declarative policy
 * hot-reload, and security-epoch mutation propagation.
 *
 * Strictly acyclic: imports only from L0–L2 runtime modules and core domain primitives.
 * Propagates policy/epoch mutations to L2 caches and L4 sessions via `onPolicyMutated`
 * and `syncCoordinator`.
 */
export function createPermissionsRuntime(
  ctx: CreatePermissionsRuntimeContext,
): PermissionsRuntime {
  const {
    domainExtension,
    authConfig,
    cerbosOptions,
    controlPlaneStore,
    auditLogger,
    orgDirectory,
    provider,
    activeProviderId,
    nowMs,
    syncCoordinator,
    onPolicyMutated,
  } = ctx;

  const customDefaultPermissionsFactory =
    ctx.createDefaultPermissionsConfig ??
    (typeof domainExtension.createDefaultPermissionsConfig === 'function'
      ? domainExtension.createDefaultPermissionsConfig
      : undefined);
  const hasCustomDefaultPermissionsHook = typeof customDefaultPermissionsFactory === 'function';
  const domainSlices = domainExtension.slices ?? [];
  const domainColumnWhitelists = domainExtension.columnWhitelists ?? {};

  const cerbosConfig = cerbosOptions?.config ?? authConfig.cerbos;
  const hasDomainPermissionsCatalog = Boolean(
    domainExtension.permissionsCatalog &&
      (domainExtension.permissionsCatalog.pages.length > 0 ||
        domainExtension.permissionsCatalog.dataSources.length > 0),
  );
  const defaultMenus: readonly string[] | undefined =
    domainExtension.cerbos?.defaultMenus ??
    (domainExtension.permissionsCatalog?.pages.length
      ? domainExtension.permissionsCatalog.pages.map((p) => p.id)
      : undefined);
  const pdpActive = Boolean(
    cerbosOptions?.service ||
      cerbosOptions?.config ||
      domainExtension.cerbos ||
      hasDomainPermissionsCatalog ||
      hasCustomDefaultPermissionsHook ||
      domainSlices.some(isLayer2SliceDescriptor) ||
      Boolean(domainExtension.dataSourceCatalog?.length) ||
      cerbosConfig.externalCerbosEnabled ||
      cerbosConfig.mode === 'http',
  );
  const cerbosActive = pdpActive;
  const cerbosRuntimeEnv: CerbosRuntimeEnv =
    cerbosOptions?.runtimeEnv ?? cerbosConfig.runtimeEnv;
  const initialPolicies: readonly DeclarativeCerbosPolicy[] = [
    ...DEFAULT_PLATFORM_POLICIES,
    ...(domainExtension.cerbos?.policies ?? []),
  ];
  const pdp: AuthorizationPdp = createPlatformPolicyDecisionPoint({
    config: cerbosConfig,
    ...(cerbosOptions?.service ? { service: cerbosOptions.service } : {}),
    catalog: domainExtension.permissionsCatalog,
    slices: domainSlices,
    dataSourceCatalog: domainExtension.dataSourceCatalog,
    columnWhitelists: domainColumnWhitelists,
    declarativePolicies: initialPolicies,
    defaultMenus,
  });
  const cerbosService: CerbosService = cerbosOptions?.service ?? pdp;
  const authorizer = pdpActive ? new TwoLayerAuthorizer(cerbosService) : null;
  const permissionsAuthorizer = authorizer ?? new TwoLayerAuthorizer(cerbosService);

  function getPermissionsCatalog(): DomainPermissionsCatalog {
    return (
      domainExtension.permissionsCatalog ?? {
        pages: [],
        departmentOptions: [],
        dataSources: [],
      }
    );
  }

  function isV3PdpWithoutDeclarativePolicy(targetKind: string): boolean {
    return pdp instanceof V3PermissionsPdp && !pdp.hasDeclarativePolicyForResource(targetKind);
  }

  const ensureHydrated = async (): Promise<void> => {
    if (syncCoordinator) {
      await syncCoordinator.ensureHydrated();
    }
  };

  // Lazy binding so admin-guardrails and policy-service share pure functions without circular imports.
  let createDefaultConfigFn: (catalog?: DomainPermissionsCatalog) => ReturnType<
    ReturnType<typeof createPermissionsPolicyService>['createRuntimeDefaultPermissionsConfig']
  > = uninitializedDefaultPermissionsConfig;

  const adminGuardrails = createAdminGuardrails({
    domainExtension,
    authConfig,
    controlPlaneStore,
    orgDirectory,
    provider,
    activeProviderId,
    hasCustomDefaultPermissionsHook,
    getPermissionsCatalog,
    createRuntimeDefaultPermissionsConfig: (catalog) => createDefaultConfigFn(catalog),
    ensureHydrated,
  });

  const policyService = createPermissionsPolicyService({
    domainExtension,
    controlPlaneStore,
    auditLogger,
    orgDirectory,
    provider,
    activeProviderId,
    nowMs,
    hasDomainPermissionsCatalog,
    defaultMenus,
    cerbosRuntimeEnv,
    initialPolicies,
    pdp,
    cerbosService,
    customDefaultPermissionsFactory,
    getPermissionsCatalog,
    isIdentityConfiguredAdmin: adminGuardrails.isIdentityConfiguredAdmin,
    checkUserIsConfiguredAdmin: adminGuardrails.checkUserIsConfiguredAdmin,
    syncCoordinator,
    onPolicyMutated,
  });

  createDefaultConfigFn = policyService.createRuntimeDefaultPermissionsConfig;

  if (syncCoordinator) {
    syncCoordinator.registerParticipant({
      id: 'permissions-policies',
      priority: SYNC_PARTICIPANT_PRIORITY.POLICIES,
      onHydrate: async ({ getSecurityEpoch }) => {
        const startupEpoch = await getSecurityEpoch();
        const storedPolicies = await controlPlaneStore.listPolicies();
        if (storedPolicies.length > 0 && isInProcessDeclarativePolicyEngine(cerbosService)) {
          cerbosService.replacePolicies(
            policyService.buildMergedDeclarativePolicies(storedPolicies),
          );
        }
        policyService.setHydratedPolicyRevision(startupEpoch.policyRevision);
      },
      needsSync: (epochState) =>
        epochState.policyRevision > policyService.getHydratedPolicyRevision(),
      onSyncEpoch: async ({ invalidateCaches }) => {
        await policyService.reloadDeclarativePoliciesFromControlPlane();
        invalidateCaches();
      },
    });
  }

  return {
    hasCustomDefaultPermissionsHook,
    cerbosConfig,
    hasDomainPermissionsCatalog,
    defaultMenus,
    pdpActive,
    cerbosActive,
    cerbosRuntimeEnv,
    initialPolicies,
    pdp,
    cerbosService,
    authorizer,
    permissionsAuthorizer,
    getPermissionsCatalog,
    isV3PdpWithoutDeclarativePolicy,
    collectConfiguredAdminLists: adminGuardrails.collectConfiguredAdminLists,
    isIdentityConfiguredAdmin: adminGuardrails.isIdentityConfiguredAdmin,
    checkUserIsConfiguredAdmin: adminGuardrails.checkUserIsConfiguredAdmin,
    checkLoginAllowedForUser: adminGuardrails.checkLoginAllowedForUser,
    collectProtectedAdmins: adminGuardrails.collectProtectedAdmins,
    buildProtectedSuperAdminPredicate: adminGuardrails.buildProtectedSuperAdminPredicate,
    stripProtectedSuperAdminRoleAssignments:
      adminGuardrails.stripProtectedSuperAdminRoleAssignments,
    hasAssignedPlatformAdminRoleForIdentity:
      adminGuardrails.hasAssignedPlatformAdminRoleForIdentity,
    resolveIdentityWithRbacAdmin: adminGuardrails.resolveIdentityWithRbacAdmin,
    buildCurrentAdminUserPredicate: adminGuardrails.buildCurrentAdminUserPredicate,
    collectAllowedLegacyScopeUserTokens: adminGuardrails.collectAllowedLegacyScopeUserTokens,
    validateAdminRoleAssignmentGuardrails: adminGuardrails.validateAdminRoleAssignmentGuardrails,
    isAllowlistEntryPinnedToProtectedAdmin,
    createRuntimeDefaultPermissionsConfig: policyService.createRuntimeDefaultPermissionsConfig,
    loadEffectivePermissionsConfig: policyService.loadEffectivePermissionsConfig,
    loadEffectivePermissionsMetadata: policyService.loadEffectivePermissionsMetadata,
    savePermissionsConfigMutation: policyService.savePermissionsConfigMutation,
    loadLoginEnforcementConfig: policyService.loadLoginEnforcementConfig,
    buildEffectivePrincipal: policyService.buildEffectivePrincipal,
    resolveMcpEffectivePermissions: policyService.resolveMcpEffectivePermissions,
    simulateEffectivePermissions: policyService.simulateEffectivePermissions,
    buildMergedDeclarativePolicies: policyService.buildMergedDeclarativePolicies,
    reloadDeclarativePoliciesFromControlPlane:
      policyService.reloadDeclarativePoliciesFromControlPlane,
    upsertDeclarativePolicies: policyService.upsertDeclarativePolicies,
    bumpSecurityEpoch: policyService.bumpSecurityEpoch,
    getHydratedPolicyRevision: policyService.getHydratedPolicyRevision,
  };
}
