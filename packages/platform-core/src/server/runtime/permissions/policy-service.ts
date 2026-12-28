import type {
  DeclarativeCerbosPolicy,
  DomainPermissionsCatalog,
  EffectivePermissionsResponse,
  PermissionsPolicyConfig,
  SecurityEpochState,
  SimulatedEffectivePermissions,
  StoredCerbosPolicyRecord,
} from '@local-bi/contracts';
import { GUEST_USER_ID, isGuestSession } from '../../../auth/guest-session.ts';
import {
  createDefaultPermissionsConfig,
  hasAssignedPlatformAdminRole,
  normalizePermissionsPolicyConfig,
  resolveEffectivePermissions,
  resolveEffectivePermissionsWithAttribution,
} from '../../../auth/permissions-resolver.ts';
import type { PlatformSession } from '../../../auth/session-store.ts';
import {
  buildCerbosPrincipal,
  isInProcessDeclarativePolicyEngine,
  validateDeclarativePolicy,
  V3PermissionsPdp,
} from '../../../cerbos/index.ts';
import type {
  BumpSecurityEpochInput,
  BumpSecurityEpochResult,
} from '../../../control-plane/index.ts';
import { isMockProvider } from '../../http-helpers.ts';
import { isLayer2SliceDescriptor } from '../../sanitizers.ts';
import type {
  BuildEffectivePrincipalOptions,
  BuildEffectivePrincipalResult,
  CreatePermissionsPolicyServiceContext,
  EffectivePermissionsConfigResult,
  PermissionsPolicyServiceRuntime,
  ReloadDeclarativePoliciesOptions,
  SavePermissionsConfigMutationInput,
  SavePermissionsConfigMutationResult,
  SimulateEffectivePermissionsInput,
  UpsertDeclarativePoliciesInput,
  UpsertDeclarativePoliciesResult,
} from './types.ts';

/**
 * L3b Permissions Policy Service submodule:
 * effective config/metadata persistence, fail-closed V3 principal construction,
 * MCP effective permissions, attribution simulator, declarative policy merge/hot-reload,
 * security epoch bumps, and `onPolicyMutated` callback propagation.
 */
export function createPermissionsPolicyService(
  ctx: CreatePermissionsPolicyServiceContext,
): PermissionsPolicyServiceRuntime {
  const {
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
    isIdentityConfiguredAdmin,
    checkUserIsConfiguredAdmin,
    syncCoordinator,
    onPolicyMutated,
  } = ctx;

  const { orgStore, orgSyncService } = orgDirectory;
  const domainSlices = domainExtension.slices ?? [];
  const hasCustomDefaultPermissionsHook = typeof customDefaultPermissionsFactory === 'function';

  // Closure-private policy revision cursor & engine mutation queue — never exposed by mutable reference.
  let hydratedPolicyRevision = 0;
  let policyEngineQueue: Promise<void> = Promise.resolve();

  function runSerializedPolicyEngineOp<T>(op: () => Promise<T>): Promise<T> {
    const result = policyEngineQueue.then(op, op);
    policyEngineQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function ensureHydrated(): Promise<void> {
    if (syncCoordinator) {
      await syncCoordinator.ensureHydrated();
    }
  }

  function createRuntimeDefaultPermissionsConfig(
    catalog?: DomainPermissionsCatalog,
  ): PermissionsPolicyConfig {
    const defaultMockAllowedUserIds = isMockProvider(provider)
      ? provider
          .listSyntheticPersonas?.()
          .filter((persona) => !persona.roles.includes('platform_admin'))
          .map((persona) => persona.userId)
      : undefined;
    if (customDefaultPermissionsFactory) {
      const customConfig = customDefaultPermissionsFactory(catalog, {
        authProvider: activeProviderId,
        defaultMockAllowedUserIds,
      });
      return normalizePermissionsPolicyConfig(customConfig, catalog);
    }
    return createDefaultPermissionsConfig(catalog, {
      authProvider: activeProviderId,
      defaultMockAllowedUserIds,
    });
  }

  async function loadEffectivePermissionsConfig(): Promise<EffectivePermissionsConfigResult> {
    await ensureHydrated();
    const catalog = getPermissionsCatalog();
    const rawSaved = await controlPlaneStore.getPermissionsConfig(domainExtension.domainId);
    const saved = rawSaved ? normalizePermissionsPolicyConfig(rawSaved, catalog) : null;
    return {
      saved,
      config: saved ?? createRuntimeDefaultPermissionsConfig(catalog),
    };
  }

  async function loadEffectivePermissionsMetadata(): Promise<EffectivePermissionsConfigResult> {
    await ensureHydrated();
    const catalog = getPermissionsCatalog();
    const rawSaved = await controlPlaneStore.getPermissionsPolicyMetadata(domainExtension.domainId);
    const saved = rawSaved ? normalizePermissionsPolicyConfig(rawSaved, catalog) : null;
    return {
      saved,
      config: saved ?? createRuntimeDefaultPermissionsConfig(catalog),
    };
  }

  async function savePermissionsConfigMutation(
    input: SavePermissionsConfigMutationInput,
  ): Promise<SavePermissionsConfigMutationResult> {
    const saved = input.metadataOnly
      ? await controlPlaneStore.savePermissionsPolicyMetadata({
          domainId: domainExtension.domainId,
          config: input.nextConfig,
          actorUserId: input.authed.session.user.userId,
          reason: input.eventAction,
          ...(input.removedRoleId !== undefined ? { removedRoleId: input.removedRoleId } : {}),
        })
      : await controlPlaneStore.savePermissionsConfig(
          domainExtension.domainId,
          input.nextConfig,
          input.authed.session.user.userId,
          input.eventAction,
        );

    syncCoordinator?.invalidateCaches();
    await onPolicyMutated?.(saved.epochState);

    await auditLogger.logEvent({
      actorUserId: input.authed.session.user.userId,
      eventAction: input.eventAction,
      channel: 'ADMIN_API',
      resourceKind: 'permissions_policy',
      permHash: input.authed.session.permHash,
      decision: 'ALLOW',
      detail: {
        ...input.detail,
        policyRevision: saved.epochState.policyRevision,
      },
    });
    return saved;
  }

  async function loadLoginEnforcementConfig(): Promise<PermissionsPolicyConfig | null> {
    await ensureHydrated();
    const saved = await controlPlaneStore.getPermissionsConfig(domainExtension.domainId);
    if (saved) {
      return normalizePermissionsPolicyConfig(saved, domainExtension.permissionsCatalog);
    }
    if (domainExtension.permissionsCatalog || hasCustomDefaultPermissionsHook) {
      return createRuntimeDefaultPermissionsConfig(domainExtension.permissionsCatalog);
    }
    return null;
  }

  async function buildEffectivePrincipal(
    session: PlatformSession,
    options?: BuildEffectivePrincipalOptions,
  ): Promise<BuildEffectivePrincipalResult> {
    await ensureHydrated();
    const built = buildCerbosPrincipal({
      session,
      orgStore,
      runtimeEnv: cerbosRuntimeEnv,
      defaultMenus,
    });
    if (!built.allowed) {
      return built;
    }
    let principal = built.principal;
    if (isMockProvider(provider) && orgStore.getUser(session.user.userId) === null) {
      const persona = provider
        .listSyntheticPersonas?.()
        .find((p) => p.userId === session.user.userId);
      if (persona?.allowDetailDrilldown === false) {
        principal = {
          ...principal,
          attr: {
            ...principal.attr,
            allow_detail_drilldown: false,
          },
        };
      }
    }

    const isGuest = isGuestSession(session);
    const effectiveIdentity = isGuest
      ? { allowed: true as const, identity: session.user }
      : orgSyncService.resolveEffectiveIdentity(session.user);
    if (!effectiveIdentity.allowed) {
      return {
        allowed: false,
        principal: {
          ...principal,
          attr: {
            ...principal.attr,
            status: 'inactive',
          },
        },
        reason: 'user_inactive',
      };
    }
    const identity = effectiveIdentity.identity;
    const catalog = getPermissionsCatalog();
    const savedConfig = !isGuest
      ? options?.preloadedPermissionsConfig !== undefined
        ? options.preloadedPermissionsConfig
        : await (async () => {
            const rawSavedConfig = await controlPlaneStore.getPermissionsConfig(
              domainExtension.domainId,
            );
            return rawSavedConfig
              ? normalizePermissionsPolicyConfig(rawSavedConfig, catalog)
              : null;
          })()
      : null;
    const effectiveConfigForV3 =
      savedConfig ??
      (hasCustomDefaultPermissionsHook || (!domainExtension.cerbos && hasDomainPermissionsCatalog)
        ? createRuntimeDefaultPermissionsConfig(catalog)
        : null);
    const isConfiguredAdmin = !isGuest && checkUserIsConfiguredAdmin(identity);
    const isAssignedAdmin =
      !isGuest &&
      hasAssignedPlatformAdminRole({
        identity,
        config: savedConfig ?? (hasCustomDefaultPermissionsHook ? effectiveConfigForV3 : null),
        orgStore,
      });
    if ((isConfiguredAdmin || isAssignedAdmin) && principal.attr.status === 'active') {
      const nextCustom = { ...principal.attr.custom };
      delete nextCustom.allowDetailDrilldown;
      principal = {
        ...principal,
        roles: ['platform_admin'],
        attr: {
          ...principal.attr,
          allowed_agg_dept_ids: ['*'],
          allowed_dept_ids: ['*'],
          allowed_menus: ['*'],
          allow_detail_drilldown: true,
          custom: nextCustom,
        },
      };
    }
    const isAdmin =
      !isGuest &&
      (principal.roles.includes('platform_admin') || isConfiguredAdmin || isAssignedAdmin);
    if (!isGuest && !isAdmin) {
      if (effectiveConfigForV3) {
        const effectivePolicyRevision =
          options?.policyRevision ?? (await controlPlaneStore.getSecurityEpoch()).policyRevision;
        const effectivePerms = resolveEffectivePermissions({
          identity,
          config: effectiveConfigForV3,
          catalog,
          orgStore,
          isAdmin: false,
          isGuest: false,
          permHash: session.permHash,
          policyRevision: effectivePolicyRevision,
          isConfiguredAdmin: false,
        });
        const configuredRules = effectiveConfigForV3.rules ?? [];
        const hasAnyCatalogTargetWithoutDeclarativePolicy =
          pdp instanceof V3PermissionsPdp &&
          (catalog.dataSources.some((ds) =>
            (ds.targetKinds ?? []).some((tk) => !pdp.hasDeclarativePolicyForResource(tk)),
          ) ||
            domainSlices.some(
              (s) =>
                isLayer2SliceDescriptor(s) && !pdp.hasDeclarativePolicyForResource(s.targetKind),
            ));
        let enforceV3DataSourcePolicy =
          !domainExtension.cerbos ||
          hasAnyCatalogTargetWithoutDeclarativePolicy ||
          configuredRules.length === 0 ||
          configuredRules.some((rule) => !rule.sourceOrigin);
        if (!enforceV3DataSourcePolicy) {
          const simulation = resolveEffectivePermissionsWithAttribution({
            identity,
            config: effectiveConfigForV3,
            catalog,
            orgStore,
            isAdmin: false,
            isGuest: false,
            policyRevision: effectivePolicyRevision,
            isConfiguredAdmin: false,
          });
          enforceV3DataSourcePolicy = (simulation.matchedRules ?? []).length === 0;
        }
        const runtimeOrgTree = orgDirectory.buildOrgTree({ orgLookup: orgStore, catalog });
        const orgTreeNodes = Array.from(runtimeOrgTree.byKey.values(), (node) => ({
          key: node.key,
          canonicalId: node.canonicalId,
          ...(node.parentKey ? { parentKey: node.parentKey } : {}),
          depth: node.depth,
          isCatalogNode: node.isCatalogNode,
          tokens: [...node.tokens],
        }));
        principal = {
          ...principal,
          attr: {
            ...principal.attr,
            ...(!domainExtension.cerbos || hasCustomDefaultPermissionsHook
              ? { allowed_menus: [...effectivePerms.allowedPages] }
              : {}),
            custom: {
              ...principal.attr.custom,
              dataSourcePermissions: effectivePerms.dataSources,
              orgTreeNodes,
              __effectivePermissions: effectivePerms,
              __hasV3Rules: enforceV3DataSourcePolicy,
              ...(options?.activeDrilldownDataSourceKey
                ? { activeDrilldownDataSourceKey: options.activeDrilldownDataSourceKey }
                : {}),
            },
          },
        };
      }
    }

    if (domainExtension.enrichPrincipal) {
      principal = domainExtension.enrichPrincipal(principal);
    }
    return { ...built, principal };
  }

  async function resolveMcpEffectivePermissions(
    session: PlatformSession,
  ): Promise<EffectivePermissionsResponse | null> {
    await ensureHydrated();
    const catalog = getPermissionsCatalog();
    const rawSavedConfig = await controlPlaneStore.getPermissionsConfig(domainExtension.domainId);
    const savedConfig = rawSavedConfig
      ? normalizePermissionsPolicyConfig(rawSavedConfig, catalog)
      : hasCustomDefaultPermissionsHook || (!domainExtension.cerbos && hasDomainPermissionsCatalog)
        ? createRuntimeDefaultPermissionsConfig(catalog)
        : null;
    if (!savedConfig) {
      return null;
    }
    const isGuest = isGuestSession(session);
    const effectiveIdentity = isGuest
      ? { allowed: true as const, identity: session.user }
      : orgSyncService.resolveEffectiveIdentity(session.user);
    if (!effectiveIdentity.allowed) {
      return null;
    }
    const identity = effectiveIdentity.identity;
    const isConfiguredAdmin = !isGuest && checkUserIsConfiguredAdmin(identity);
    const isAssignedAdmin =
      !isGuest && hasAssignedPlatformAdminRole({ identity, config: savedConfig, orgStore });
    const isAdmin =
      !isGuest &&
      (identity.roles.includes('platform_admin') || isConfiguredAdmin || isAssignedAdmin);
    const epochState = await controlPlaneStore.getSecurityEpoch();
    return resolveEffectivePermissions({
      identity,
      config: savedConfig,
      catalog,
      orgStore,
      isAdmin,
      isGuest,
      permHash: session.permHash,
      policyRevision: epochState.policyRevision,
      isConfiguredAdmin,
    });
  }

  async function simulateEffectivePermissions(
    input: SimulateEffectivePermissionsInput,
  ): Promise<SimulatedEffectivePermissions> {
    const catalog = getPermissionsCatalog();
    const lookup = input.orgLookup ?? orgStore;
    const config = input.preloadedConfig ?? (await loadEffectivePermissionsConfig()).config;
    const policyRevision =
      input.policyRevision ?? (await controlPlaneStore.getSecurityEpoch()).policyRevision;
    const isGuest =
      input.isGuest === true ||
      input.identity.isGuest === true ||
      input.identity.userId === GUEST_USER_ID;
    const isConfiguredAdmin = !isGuest && isIdentityConfiguredAdmin(input.identity, lookup);
    const isAssignedAdmin =
      !isGuest &&
      hasAssignedPlatformAdminRole({
        identity: input.identity,
        config,
        orgStore: lookup,
      });
    const isTargetAdmin =
      !isGuest &&
      (input.identity.roles.includes('platform_admin') || isConfiguredAdmin || isAssignedAdmin);

    return resolveEffectivePermissionsWithAttribution({
      identity: input.identity,
      config,
      catalog,
      orgStore: lookup,
      policyRevision,
      isAdmin: isTargetAdmin,
      isGuest,
      isConfiguredAdmin,
    });
  }

  function buildMergedDeclarativePolicies(
    storedPolicies: readonly StoredCerbosPolicyRecord[],
  ): readonly DeclarativeCerbosPolicy[] {
    const merged = new Map<string, DeclarativeCerbosPolicy>();
    for (const basePolicy of initialPolicies) {
      merged.set(basePolicy.id, basePolicy);
    }
    for (const stored of storedPolicies) {
      if (stored.domainId !== null && stored.domainId !== domainExtension.domainId) {
        continue;
      }
      const normalized: DeclarativeCerbosPolicy = {
        ...stored.policy,
        disabled: stored.disabled || Boolean(stored.policy.disabled),
      };
      merged.set(normalized.id, normalized);
    }
    return Array.from(merged.values());
  }

  async function hydrateDeclarativePolicies(
    getSecurityEpoch: () => Promise<SecurityEpochState>,
  ): Promise<void> {
    await runSerializedPolicyEngineOp(async () => {
      const startupEpoch = await getSecurityEpoch();
      if (startupEpoch.policyRevision < hydratedPolicyRevision) {
        return;
      }
      const storedPolicies = await controlPlaneStore.listPolicies();
      if (storedPolicies.length > 0 && isInProcessDeclarativePolicyEngine(cerbosService)) {
        cerbosService.replacePolicies(buildMergedDeclarativePolicies(storedPolicies));
      }
      hydratedPolicyRevision = Math.max(hydratedPolicyRevision, startupEpoch.policyRevision);
    });
  }

  async function reloadDeclarativePoliciesFromControlPlane(
    options?: ReloadDeclarativePoliciesOptions,
  ): Promise<SecurityEpochState> {
    const epochResult = await runSerializedPolicyEngineOp(async () => {
      const epochBefore = await controlPlaneStore.getSecurityEpoch();
      if (epochBefore.policyRevision < hydratedPolicyRevision) {
        return epochBefore;
      }
      if (isInProcessDeclarativePolicyEngine(cerbosService)) {
        const storedPolicies = await controlPlaneStore.listPolicies();
        // Atomic single synchronous replacePolicies avoids any transient permissive microtask window.
        cerbosService.replacePolicies(buildMergedDeclarativePolicies(storedPolicies));
      }
      hydratedPolicyRevision = Math.max(hydratedPolicyRevision, epochBefore.policyRevision);
      return epochBefore;
    });
    if (options?.invalidateCaches !== false) {
      syncCoordinator?.invalidateCaches();
    }
    return epochResult;
  }

  async function upsertDeclarativePolicies(
    input: UpsertDeclarativePoliciesInput,
  ): Promise<UpsertDeclarativePoliciesResult> {
    const validatedPolicies: DeclarativeCerbosPolicy[] = [];
    for (const policy of input.policies) {
      validatedPolicies.push(validateDeclarativePolicy(policy));
    }
    if (validatedPolicies.length === 0) {
      const epochState = await controlPlaneStore.getSecurityEpoch();
      return { policies: [], epochState };
    }

    const updatedAt = new Date(nowMs()).toISOString();
    const latestEpoch = await runSerializedPolicyEngineOp(async () => {
      let currentEpoch = await controlPlaneStore.getSecurityEpoch();

      const persistPolicies = async (): Promise<void> => {
        for (const policy of validatedPolicies) {
          currentEpoch = await controlPlaneStore.upsertPolicy(
            {
              id: policy.id,
              domainId: domainExtension.domainId,
              kind: policy.kind,
              resource: policy.resource,
              version: policy.version,
              scope: policy.scope ?? '',
              description: policy.description ?? '',
              disabled: Boolean(policy.disabled),
              policy,
              updatedAt,
            },
            input.actorUserId,
          );
        }
      };

      if (isInProcessDeclarativePolicyEngine(cerbosService)) {
        // Persist first, then atomically replace from the full stored policy set so any
        // intermediate policies written by peer replicas are never skipped when advancing
        // hydratedPolicyRevision, and reconcile on error so memory matches committed DB state.
        try {
          await persistPolicies();
          const storedPolicies = await controlPlaneStore.listPolicies();
          cerbosService.replacePolicies(buildMergedDeclarativePolicies(storedPolicies));
        } catch (error) {
          try {
            const committedPolicies = await controlPlaneStore.listPolicies();
            cerbosService.replacePolicies(buildMergedDeclarativePolicies(committedPolicies));
          } catch {
            // Preserve the original failure when best-effort reconciliation also fails.
          }
          throw error;
        }
      } else {
        await cerbosService.upsertPolicies(validatedPolicies);
        await persistPolicies();
      }

      hydratedPolicyRevision = Math.max(hydratedPolicyRevision, currentEpoch.policyRevision);
      return currentEpoch;
    });

    syncCoordinator?.invalidateCaches();
    await onPolicyMutated?.(latestEpoch);

    if (input.audit !== false) {
      await auditLogger.logEvent({
        actorUserId: input.actorUserId,
        eventAction: 'cerbos_policy_upsert',
        channel: 'ADMIN_API',
        resourceKind: 'cerbos_policy',
        ...(input.permHash !== undefined ? { permHash: input.permHash } : {}),
        decision: 'ALLOW',
        detail: {
          policyIds: validatedPolicies.map((p) => p.id),
          policyRevision: latestEpoch.policyRevision,
        },
      });
    }

    return {
      policies: validatedPolicies,
      epochState: latestEpoch,
    };
  }

  async function bumpSecurityEpoch(
    input: BumpSecurityEpochInput,
  ): Promise<BumpSecurityEpochResult> {
    const result = await controlPlaneStore.bumpSecurityEpoch(input);
    syncCoordinator?.invalidateCaches();
    await onPolicyMutated?.(result);
    return result;
  }

  return {
    createRuntimeDefaultPermissionsConfig,
    loadEffectivePermissionsConfig,
    loadEffectivePermissionsMetadata,
    savePermissionsConfigMutation,
    loadLoginEnforcementConfig,
    buildEffectivePrincipal,
    resolveMcpEffectivePermissions,
    simulateEffectivePermissions,
    buildMergedDeclarativePolicies,
    hydrateDeclarativePolicies,
    reloadDeclarativePoliciesFromControlPlane,
    upsertDeclarativePolicies,
    bumpSecurityEpoch,
    getHydratedPolicyRevision: () => hydratedPolicyRevision,
  };
}
