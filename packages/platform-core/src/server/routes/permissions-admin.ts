import { join } from 'node:path';

import {
  DEFAULT_FALLBACK_ROLE_ID,
  PLATFORM_ADMIN_ROLE_ID,
  normalizeAuthProviderId,
  type AdminAuditLogsResponse,
  type AdminPermissionsConfigResponse,
  type AdminPermissionsRoleMutationResponse,
  type AdminPermissionsRolesResponse,
  type AdminPermissionsRuleMutationResponse,
  type AdminPermissionsRulesResponse,
  type AdminPermissionsSimulateResponse,
  type AdminPermissionsUpdateResponse,
  AdminPoliciesResponse,
  AdminPolicyUpsertResponse,
  AdminSecurityEpochResponse,
  AuthUserIdentity,
  DeclarativeCerbosPolicy,
  EffectivePermissionsResponse,
  KillSwitchResponse,
  OrgDirectoryUserRecord,
  type PermissionRoleDefinition,
  type PermissionRuleV2,
  type PermissionsPolicyConfig,
  PlatformRole,
  SecurityEpochBumpResponse,
  StoredCerbosPolicyRecord,
} from '@local-bi/contracts';

import {
  GUEST_USER_ID,
  isGuestSession,
} from '../../auth/guest-session.ts';

import {
  verifySameOriginPost,
} from '../../auth/middleware.ts';

import {
  BUILTIN_ADMIN_ROLE,
  BUILTIN_DEFAULT_ROLE,
  buildUserIdAliases,
  cleanupDeletedRoleFromRules,
  createZeroLegacyDataSourcePolicies,
  createZeroLegacyPagePolicies,
  hasAssignedPlatformAdminRole,
  isReservedSuperAdminRoleIdOrName,
  removeLegacyPoliciesForMigratedRule,
  resolveEffectivePermissions,
  resolveEffectivePermissionsWithAttribution,
  resolveUserAliasEquivalenceGroup,
  resyncLegacyPoliciesIntoRules,
  validateDataSourcePoliciesUpdate,
  validateLoginAllowlistUpdate,
  validatePagePoliciesUpdate,
  validatePermissionRuleInput,
  validatePermissionRulesBulkInput,
  validateRoleCreateInput,
  validateRoleMembersAssignmentInput,
  validateRoleUpdateInput,
  validateUserRolesAssignmentInput,
  type PermissionsOrgLookup,
} from '../../auth/permissions-resolver.ts';

import {
  computeUserPermHash,
} from '../../auth/session-store.ts';
import {
  CerbosUnavailableError,
  InvalidPolicyDefinitionError,
  isInProcessDeclarativePolicyEngine,
  validateDeclarativePolicy,
} from '../../cerbos/index.ts';

import {
  isFeishuProvider,
  isMockProvider,
  readJsonBody,
  sendError,
  sendJson,
  sendJsonWithEtag,
  computeWeakEtag,
} from '../http-helpers.ts';
import {
  buildDirectoryUserIdentity,
  createOverlayOrgLookup,
  normalizeDirectoryUserToOrgShape,
  type PermissionsOrgDeptShape,
  type PermissionsOrgUserShape,
  resolveDirectoryUserIsSynthetic,
  type DirectoryFixtureUserNode,
} from '../sanitizers.ts';
import { isAllowlistEntryPinnedToProtectedAdmin } from './permissions-granular.ts';
import type { PlatformRouteRequest } from './types.ts';

export async function handlePermissionsAdminRoutes(input: PlatformRouteRequest): Promise<boolean> {
  const { rt, req, res, method, path, parsedUrl } = input;
  const {
    domainExtension,
    authConfig,
    nowMs,
    controlPlaneStore,
    auditLogger,
    sessionStore,
    sessionBridge,
    provider,
    activeProviderId,
    orgStore,
    orgSyncService,
    cerbosService,
    dcdnConfig,
    dcdnPolicy,
    dcdnMetrics,
    clearPrunedSliceCache,
    getPermissionsCatalog,
    collectProtectedAdmins,
    buildProtectedSuperAdminPredicate,
    stripProtectedSuperAdminRoleAssignments,
    validateAdminRoleAssignmentGuardrails,
    loadEffectivePermissionsConfig,
    savePermissionsConfigMutation,
    applyEpochToSessionStore,
    syncControlPlaneEpoch,
    requireAuth,
    requireAdmin,
    checkUserIsConfiguredAdmin,
    initialPolicies,
    isIdentityConfiguredAdmin,
    buildCurrentAdminUserPredicate,
    collectAllowedLegacyScopeUserTokens,
  } = rt;

  let fellThrough = false;
  const dispatch = async (): Promise<void> => {
    if (method === 'GET' && path === '/api/permissions/effective') {
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }

      const catalog = getPermissionsCatalog();
      const { config } = await loadEffectivePermissionsConfig();
      const latestEpoch = await syncControlPlaneEpoch();
      const isGuest = isGuestSession(authed.session);
      const effectiveIdentity = isGuest
        ? { allowed: true as const, identity: authed.session.user }
        : orgSyncService.resolveEffectiveIdentity(authed.session.user);
      if (!effectiveIdentity.allowed) {
        sendError(
          res,
          403,
          'SESSION_REVOKED',
          'User account is inactive in organization directory',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      const identity = effectiveIdentity.identity;
      const isConfiguredAdmin = !isGuest && checkUserIsConfiguredAdmin(identity);
      const isAssignedAdmin =
        !isGuest && hasAssignedPlatformAdminRole({ identity, config, orgStore });
      const isAdmin =
        !isGuest &&
        (identity.roles.includes('platform_admin') || isConfiguredAdmin || isAssignedAdmin);
      const effectiveIdentityForPermHash: AuthUserIdentity =
        isAdmin && !identity.roles.includes('platform_admin')
          ? { ...identity, roles: ['platform_admin'] }
          : identity;
      const effectivePermHash = isGuest
        ? authed.session.permHash
        : isAssignedAdmin && !authed.session.user.roles.includes('platform_admin')
          ? computeUserPermHash(effectiveIdentityForPermHash, latestEpoch.policyRevision)
          : latestEpoch.policyRevision === authed.epochState.policyRevision
            ? authed.session.permHash
            : computeUserPermHash(effectiveIdentityForPermHash, latestEpoch.policyRevision);
      const payload: EffectivePermissionsResponse = resolveEffectivePermissions({
        identity,
        config,
        catalog,
        orgStore,
        isAdmin,
        isGuest,
        permHash: effectivePermHash,
        policyRevision: latestEpoch.policyRevision,
        isConfiguredAdmin,
      });
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && path === '/api/admin/policies') {
      const authed = await requireAdmin(req, res, 'cerbos_policy');
      if (!authed) {
        return;
      }

      const domainPolicyIds = new Set(
        (domainExtension.cerbos?.policies ?? []).map((p) => p.id),
      );
      const activeEnginePolicies = isInProcessDeclarativePolicyEngine(cerbosService)
        ? cerbosService.listPolicies()
        : initialPolicies;

      const byId = new Map<string, StoredCerbosPolicyRecord>();
      for (const policy of activeEnginePolicies) {
        byId.set(policy.id, {
          id: policy.id,
          domainId: domainPolicyIds.has(policy.id) ? domainExtension.domainId : null,
          kind: policy.kind,
          resource: policy.resource,
          version: policy.version,
          scope: policy.scope ?? '',
          description: policy.description ?? '',
          disabled: Boolean(policy.disabled),
          policy,
          updatedAt: authed.epochState.updatedAt,
        });
      }
      const storedPolicies = await controlPlaneStore.listPolicies();
      for (const stored of storedPolicies) {
        byId.set(stored.id, stored);
      }

      const policies = Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
      const payload: AdminPoliciesResponse = {
        ok: true,
        policyRevision: authed.epochState.policyRevision,
        policies,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST' && path === '/api/admin/policies') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAdmin(req, res, 'cerbos_policy');
      if (!authed) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_POLICY_DEFINITION', 'Invalid JSON request body');
        return;
      }

      if (!Array.isArray(body.policies) || body.policies.length === 0) {
        sendError(
          res,
          400,
          'INVALID_POLICY_DEFINITION',
          'Request body must include a non-empty policies array',
        );
        return;
      }

      let validatedPolicies: DeclarativeCerbosPolicy[];
      try {
        validatedPolicies = body.policies.map((item) => validateDeclarativePolicy(item));
      } catch (error) {
        sendError(
          res,
          400,
          'INVALID_POLICY_DEFINITION',
          error instanceof Error ? error.message : 'Invalid declarative policy definition',
        );
        return;
      }

      let latestEpoch = authed.epochState;
      const updatedAt = new Date(nowMs()).toISOString();

      const persistPolicies = async (): Promise<void> => {
        for (const policy of validatedPolicies) {
          latestEpoch = await controlPlaneStore.upsertPolicy(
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
            authed.session.user.userId,
          );
        }
      };

      if (isInProcessDeclarativePolicyEngine(cerbosService)) {
        // Persist first so a control-plane DB failure never leaves the in-memory engine diverged.
        const previousPolicies = cerbosService.listPolicies();
        try {
          await persistPolicies();
        } catch {
          sendError(res, 503, 'CONTROL_PLANE_UNAVAILABLE', 'Failed to persist policy updates');
          return;
        }
        try {
          await cerbosService.upsertPolicies(validatedPolicies);
        } catch (error) {
          cerbosService.replacePolicies(previousPolicies);
          if (error instanceof InvalidPolicyDefinitionError) {
            sendError(res, 400, 'INVALID_POLICY_DEFINITION', error.message);
            return;
          }
          sendError(res, 503, 'CERBOS_UNAVAILABLE', 'Failed to apply policy updates');
          return;
        }
      } else {
        try {
          await cerbosService.upsertPolicies(validatedPolicies);
        } catch (error) {
          if (error instanceof CerbosUnavailableError) {
            sendError(res, 503, 'CERBOS_UNAVAILABLE', error.message);
            return;
          }
          if (error instanceof InvalidPolicyDefinitionError) {
            sendError(res, 400, 'INVALID_POLICY_DEFINITION', error.message);
            return;
          }
          throw error;
        }
        try {
          await persistPolicies();
        } catch {
          sendError(res, 503, 'CONTROL_PLANE_UNAVAILABLE', 'Failed to persist policy updates');
          return;
        }
      }

      sessionStore.setPolicyRevision?.(latestEpoch.policyRevision);
      clearPrunedSliceCache();
      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        eventAction: 'POLICY_UPSERT',
        channel: 'ADMIN_API',
        resourceKind: validatedPolicies.map((p) => p.resource).join(','),
        permHash: authed.session.permHash,
        decision: 'ALLOW',
        detail: {
          policyIds: validatedPolicies.map((p) => p.id),
          policyRevision: latestEpoch.policyRevision,
          count: validatedPolicies.length,
        },
      });

      const payload: AdminPolicyUpsertResponse = {
        ok: true,
        policyRevision: latestEpoch.policyRevision,
        count: validatedPolicies.length,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && path === '/api/admin/permissions/config') {
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return;
      }

      const catalog = getPermissionsCatalog();
      const { config: rawConfig } = await loadEffectivePermissionsConfig();
      const protectedAdmins = collectProtectedAdmins(authed.session.user);
      const config = stripProtectedSuperAdminRoleAssignments(rawConfig, protectedAdmins);
      const epochState = await syncControlPlaneEpoch();
      const payload: AdminPermissionsConfigResponse = {
        ok: true,
        policyRevision: epochState.policyRevision,
        config,
        catalog,
        protectedAdmins,
        envAdminSubjectIds: [...(authConfig.feishu?.adminSubjectIds ?? [])],
        envAdminEmails: [...(authConfig.feishu?.adminEmails ?? [])],
        currentAdminUserId: authed.session.user.userId,
      };
      const etag = computeWeakEtag(
        JSON.stringify({
          endpoint: 'admin_permissions_config',
          policyRevision: epochState.policyRevision,
          securityEpoch: authed.session.securityEpoch,
          config,
          catalog,
          protectedAdmins,
          envAdminSubjectIds: payload.envAdminSubjectIds,
          envAdminEmails: payload.envAdminEmails,
          currentAdminUserId: payload.currentAdminUserId,
        }),
      );
      sendJsonWithEtag(req, res, 200, payload, etag, { 'cache-control': 'private, no-store' });
      return;
    }

    if (method === 'GET' && path === '/api/admin/permissions/simulate') {
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return;
      }

      const targetUserId = parsedUrl.searchParams.get('userId')?.trim() ?? '';
      if (!targetUserId) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SIMULATE_TARGET',
          message: 'Query parameter userId is required',
        });
        return;
      }

      const targetColonIdx = targetUserId.indexOf(':');
      const targetExplicitProvider =
        !targetUserId.includes('@') && targetColonIdx > 0 && targetColonIdx < targetUserId.length - 1
          ? normalizeAuthProviderId(targetUserId.slice(0, targetColonIdx))
          : null;
      const targetCandidates = new Set<string>(
        buildUserIdAliases(targetUserId, targetExplicitProvider ?? activeProviderId),
      );
      const matchesTargetToken = (value: unknown, tokenProvider?: string): boolean => {
        if (typeof value !== 'string') {
          return false;
        }
        const trimmed = value.trim();
        if (!trimmed) {
          return false;
        }
        const normalizedTokenProvider = normalizeAuthProviderId(tokenProvider);
        if (
          targetExplicitProvider &&
          normalizedTokenProvider &&
          normalizedTokenProvider !== targetExplicitProvider
        ) {
          return trimmed.toLowerCase() === targetUserId.toLowerCase();
        }
        if (targetCandidates.has(trimmed)) {
          return true;
        }
        for (const alias of buildUserIdAliases(trimmed, tokenProvider ?? activeProviderId)) {
          if (targetCandidates.has(alias)) {
            return true;
          }
        }
        return false;
      };

      const isSyntheticSession = Boolean(authed.session.user.isSynthetic);
      const isolateToSyntheticFixtures =
        (activeProviderId === 'feishu' || !isMockProvider(provider)) && isSyntheticSession;

      let baseIdentity: AuthUserIdentity | null = null;
      let matchedInactive = false;
      let simOrgLookup: PermissionsOrgLookup = orgStore;

      const buildFixtureOverlay = (onlySynthetic: boolean) => {
        const deptMap = new Map<string, PermissionsOrgDeptShape>();
        for (const dept of domainExtension.directoryFixtures?.departments ?? []) {
          if (dept.isDeleted) {
            deptMap.delete(dept.deptId);
          } else {
            deptMap.set(dept.deptId, dept);
          }
        }
        const rawUsers = new Map<string, DirectoryFixtureUserNode>();
        for (const user of domainExtension.directoryFixtures?.users ?? []) {
          if (onlySynthetic && !resolveDirectoryUserIsSynthetic(user, true)) {
            continue;
          }
          rawUsers.set(user.userId, user);
        }
        const activeUserShapes = new Map<
          string,
          PermissionsOrgUserShape & { readonly displayName: string; readonly roles: readonly PlatformRole[] }
        >();
        const inactiveUserIds = new Set<string>();
        const allUserShapes: Array<{
          readonly raw: DirectoryFixtureUserNode;
          readonly shape: PermissionsOrgUserShape & {
            readonly displayName: string;
            readonly roles: readonly PlatformRole[];
          };
        }> = [];
        for (const raw of rawUsers.values()) {
          const shape = normalizeDirectoryUserToOrgShape(raw, deptMap);
          allUserShapes.push({ raw, shape });
          if (shape.status === 'active') {
            activeUserShapes.set(shape.userId, shape);
          } else {
            inactiveUserIds.add(shape.userId);
          }
        }
        return { deptMap, activeUserShapes, inactiveUserIds, allUserShapes };
      };

      const findInFixtureUsers = (
        allUserShapes: ReadonlyArray<{
          readonly raw: DirectoryFixtureUserNode;
          readonly shape: PermissionsOrgUserShape & {
            readonly displayName: string;
            readonly roles: readonly PlatformRole[];
          };
        }>,
      ) => {
        let inactiveHit = false;
        for (const entry of allUserShapes) {
          const attrs = entry.shape.attributes ?? {};
          const matched =
            matchesTargetToken(entry.shape.userId) ||
            matchesTargetToken(entry.shape.externalSubjectId) ||
            matchesTargetToken(attrs.openId) ||
            matchesTargetToken(attrs.open_id) ||
            matchesTargetToken(attrs.unionId) ||
            matchesTargetToken(attrs.union_id);
          if (!matched) {
            continue;
          }
          if (entry.shape.status === 'active') {
            return { user: entry, inactive: false };
          }
          inactiveHit = true;
        }
        return { user: null, inactive: inactiveHit };
      };

      if (isolateToSyntheticFixtures) {
        const { deptMap, activeUserShapes, allUserShapes } = buildFixtureOverlay(true);
        simOrgLookup = createOverlayOrgLookup(deptMap, activeUserShapes);
        const fixtureMatch = findInFixtureUsers(allUserShapes);
        if (fixtureMatch.user) {
          const { raw, shape } = fixtureMatch.user;
          baseIdentity = buildDirectoryUserIdentity(
            shape,
            deptMap,
            authed.epochState.globalEpoch,
            raw.permVersion ?? 1,
            true,
          );
        } else if (fixtureMatch.inactive) {
          matchedInactive = true;
        } else if (
          matchesTargetToken(authed.session.user.userId) ||
          matchesTargetToken(authed.session.user.externalSubjectId)
        ) {
          baseIdentity = authed.session.user;
        }
      } else {
        const directOrgUser = orgStore.getUser(targetUserId);
        let matchedOrgUser: OrgDirectoryUserRecord | null =
          directOrgUser && directOrgUser.status === 'active' ? directOrgUser : null;
        if (directOrgUser && directOrgUser.status !== 'active') {
          matchedInactive = true;
        }
        if (!matchedOrgUser && !matchedInactive) {
          let inactiveMatch: OrgDirectoryUserRecord | null = null;
          for (const orgUser of orgStore.listUsers()) {
            const attrs = (orgUser.attributes ?? {}) as Record<string, unknown>;
            const attrEmailLower =
              typeof attrs.email === 'string' && attrs.email.trim()
                ? attrs.email.trim().toLowerCase()
                : '';
            const extIdentitiesMatch = orgUser.externalIdentities
              ? Object.entries(orgUser.externalIdentities).some(
                  ([k, v]) => matchesTargetToken(`${k}:${v}`, k) || matchesTargetToken(v, k),
                )
              : false;
            const matched =
              matchesTargetToken(orgUser.userId, orgUser.externalProvider) ||
              matchesTargetToken(orgUser.externalSubjectId, orgUser.externalProvider) ||
              extIdentitiesMatch ||
              matchesTargetToken(attrs.openId, 'feishu') ||
              matchesTargetToken(attrs.open_id, 'feishu') ||
              matchesTargetToken(attrs.unionId, 'feishu') ||
              matchesTargetToken(attrs.union_id, 'feishu') ||
              (attrEmailLower.length > 0 && attrEmailLower === targetUserId.toLowerCase());
            if (!matched) {
              continue;
            }
            if (orgUser.status === 'active') {
              matchedOrgUser = orgUser;
              break;
            }
            if (!inactiveMatch) {
              inactiveMatch = orgUser;
            }
          }
          if (!matchedOrgUser && inactiveMatch) {
            matchedInactive = true;
          }
        }

        if (matchedOrgUser) {
          const attrs = (matchedOrgUser.attributes ?? {}) as Record<string, unknown>;
          const attrEmail =
            typeof attrs.email === 'string' && attrs.email.trim() ? attrs.email.trim() : undefined;
          const attrAvatarUrl =
            typeof attrs.avatarUrl === 'string' && attrs.avatarUrl.trim()
              ? attrs.avatarUrl.trim()
              : undefined;
          baseIdentity = {
            userId: matchedOrgUser.userId,
            displayName: matchedOrgUser.displayName,
            ...(attrEmail ? { email: attrEmail } : {}),
            ...(attrAvatarUrl ? { avatarUrl: attrAvatarUrl } : {}),
            departmentId: matchedOrgUser.primaryDeptId,
            ancestorDeptIds: [...matchedOrgUser.ancestorDeptIds],
            roles: matchedOrgUser.roles.length > 0 ? [...matchedOrgUser.roles] : ['platform_user'],
            activeSecurityEpoch: authed.epochState.globalEpoch,
            permVersion: matchedOrgUser.permVersion,
            isSynthetic: matchedOrgUser.isSynthetic,
            externalProvider: matchedOrgUser.externalProvider,
            externalSubjectId: matchedOrgUser.externalSubjectId,
            ...(matchedOrgUser.externalIdentities
              ? { externalIdentities: { ...matchedOrgUser.externalIdentities } }
              : {}),
          };
        }

        if (
          !matchedInactive &&
          !baseIdentity &&
          activeProviderId !== 'feishu' &&
          isMockProvider(provider) &&
          provider.listSyntheticPersonas
        ) {
          for (const persona of provider.listSyntheticPersonas()) {
            const personaIdentity = provider.resolvePersonaIdentity(persona.personaId);
            if (!personaIdentity) {
              continue;
            }
            if (
              matchesTargetToken(persona.userId) ||
              matchesTargetToken(persona.personaId) ||
              matchesTargetToken(personaIdentity.userId) ||
              matchesTargetToken(personaIdentity.externalSubjectId)
            ) {
              baseIdentity = personaIdentity;
              break;
            }
          }
        }

        if (!matchedInactive && !baseIdentity) {
          for (const candidateKey of targetCandidates) {
            const latestSession =
              (await controlPlaneStore.getLatestUserSession(candidateKey, 'WEB')) ??
              (await controlPlaneStore.getLatestUserSession(candidateKey));
            if (
              latestSession?.user &&
              latestSession.user.isGuest !== true &&
              latestSession.user.userId !== GUEST_USER_ID
            ) {
              baseIdentity = latestSession.user;
              break;
            }
          }
        }

        if (
          !matchedInactive &&
          !baseIdentity &&
          (matchesTargetToken(authed.session.user.userId) ||
            matchesTargetToken(authed.session.user.externalSubjectId))
        ) {
          baseIdentity = authed.session.user;
        }

        if (activeProviderId === 'mock' || isMockProvider(provider)) {
          const { deptMap, activeUserShapes, allUserShapes } = buildFixtureOverlay(false);
          simOrgLookup = createOverlayOrgLookup(deptMap, activeUserShapes, orgStore);
          if (!matchedInactive && !baseIdentity) {
            const fixtureMatch = findInFixtureUsers(allUserShapes);
            if (fixtureMatch.user) {
              const { raw, shape } = fixtureMatch.user;
              baseIdentity = buildDirectoryUserIdentity(
                shape,
                deptMap,
                authed.epochState.globalEpoch,
                raw.permVersion ?? 1,
                resolveDirectoryUserIsSynthetic(raw, true),
              );
            } else if (fixtureMatch.inactive) {
              matchedInactive = true;
            }
          }
        } else if (
          !matchedInactive &&
          !baseIdentity &&
          isFeishuProvider(provider) &&
          typeof provider.getOrgTreeMemberIndex === 'function'
        ) {
          try {
            const index = await provider.getOrgTreeMemberIndex();
            let inactiveFeishuHit = false;
            for (const entry of index.values()) {
              const rawFallbackId = entry.unionId || entry.userId;
              const derivedUserId = entry.openId
                ? `feishu:${entry.openId}`
                : rawFallbackId
                  ? rawFallbackId.startsWith('feishu:')
                    ? rawFallbackId
                    : `feishu:${rawFallbackId}`
                  : undefined;
              const matched =
                matchesTargetToken(derivedUserId) ||
                matchesTargetToken(entry.openId) ||
                matchesTargetToken(entry.unionId) ||
                matchesTargetToken(entry.userId);
              if (!matched) {
                continue;
              }
              if (entry.status === 'inactive') {
                inactiveFeishuHit = true;
                continue;
              }
              const resolvedUserId = derivedUserId ?? targetUserId;
              const deptIds =
                entry.deptIds && entry.deptIds.length > 0 ? entry.deptIds : [entry.primaryDeptId];
              const deptName =
                orgStore.getDepartment(entry.primaryDeptId)?.name ??
                (entry.departmentPath.length > 0
                  ? entry.departmentPath[entry.departmentPath.length - 1]
                  : undefined);
              const externalSubjectId = entry.unionId || entry.openId || entry.userId || resolvedUserId;
              baseIdentity = {
                userId: resolvedUserId,
                displayName: entry.name ?? resolvedUserId,
                ...(entry.email ? { email: entry.email } : {}),
                ...(entry.avatarUrl ? { avatarUrl: entry.avatarUrl } : {}),
                departmentId: entry.primaryDeptId,
                ...(deptName ? { departmentName: deptName } : {}),
                ancestorDeptIds: [...entry.ancestorDeptIds],
                roles: ['platform_user'],
                activeSecurityEpoch: authed.epochState.globalEpoch,
                permVersion: 1,
                isSynthetic: false,
                externalProvider: 'feishu',
                externalSubjectId,
              };
              const overlayUsers = new Map<string, PermissionsOrgUserShape>([
                [
                  resolvedUserId,
                  {
                    userId: resolvedUserId,
                    primaryDeptId: entry.primaryDeptId,
                    deptIds: [...deptIds],
                    ancestorDeptIds: [...entry.ancestorDeptIds],
                    externalProvider: 'feishu',
                    externalSubjectId,
                    status: 'active',
                    attributes: {
                      ...(entry.openId ? { openId: entry.openId, open_id: entry.openId } : {}),
                      ...(entry.unionId ? { unionId: entry.unionId, union_id: entry.unionId } : {}),
                      ...(entry.email ? { email: entry.email } : {}),
                    },
                  },
                ],
              ]);
              simOrgLookup = createOverlayOrgLookup(new Map(), overlayUsers, orgStore);
              break;
            }
            if (!baseIdentity && inactiveFeishuHit) {
              matchedInactive = true;
            }
          } catch (err) {
            rt.logger.warn('permissions_simulate_feishu_index_failed', {
              route: '/api/admin/permissions/simulate',
              error: err,
            });
          }
        }
      }

      if (!matchedInactive && !baseIdentity && !isolateToSyntheticFixtures) {
        const protectedAdmins = collectProtectedAdmins(authed.session.user);
        const matchedProtectedAdmin = protectedAdmins.find(
          (admin) =>
            matchesTargetToken(admin.userId) ||
            matchesTargetToken(admin.externalSubjectId) ||
            matchesTargetToken(admin.openId) ||
            matchesTargetToken(admin.unionId) ||
            (typeof admin.email === 'string' &&
              admin.email.trim().toLowerCase() === targetUserId.toLowerCase()),
        );
        if (matchedProtectedAdmin) {
          baseIdentity = {
            userId: matchedProtectedAdmin.userId,
            displayName: matchedProtectedAdmin.name,
            ...(matchedProtectedAdmin.email ? { email: matchedProtectedAdmin.email } : {}),
            ...(matchedProtectedAdmin.avatarUrl
              ? { avatarUrl: matchedProtectedAdmin.avatarUrl }
              : {}),
            departmentId: matchedProtectedAdmin.primaryDeptId ?? '',
            ancestorDeptIds: [],
            roles: ['platform_admin'],
            activeSecurityEpoch: authed.epochState.globalEpoch,
            permVersion: 1,
            isSynthetic: false,
            externalProvider: activeProviderId,
            externalSubjectId:
              matchedProtectedAdmin.externalSubjectId ?? matchedProtectedAdmin.userId,
          };
        }
      }

      if (matchedInactive || !baseIdentity) {
        sendJson(res, 404, {
          ok: false,
          code: 'USER_NOT_FOUND',
          message: matchedInactive
            ? `User "${targetUserId}" not found or inactive`
            : `User "${targetUserId}" not found`,
        });
        return;
      }

      let resolvedIdentity: AuthUserIdentity;
      if (isolateToSyntheticFixtures) {
        resolvedIdentity = baseIdentity;
      } else {
        const effectiveResult = orgSyncService.resolveEffectiveIdentity(baseIdentity);
        if (!effectiveResult.allowed) {
          sendJson(res, 404, {
            ok: false,
            code: 'USER_NOT_FOUND',
            message: `User "${targetUserId}" not found or inactive`,
          });
          return;
        }
        resolvedIdentity = effectiveResult.identity;
      }

      const catalog = getPermissionsCatalog();
      const { config } = await loadEffectivePermissionsConfig();
      const isConfiguredAdmin = isIdentityConfiguredAdmin(resolvedIdentity, simOrgLookup);
      const isAssignedAdmin = hasAssignedPlatformAdminRole({
        identity: resolvedIdentity,
        config,
        orgStore: simOrgLookup,
      });
      const isTargetAdmin =
        resolvedIdentity.roles.includes('platform_admin') ||
        isConfiguredAdmin ||
        isAssignedAdmin;

      const simulation = resolveEffectivePermissionsWithAttribution({
        identity: resolvedIdentity,
        config,
        catalog,
        orgStore: simOrgLookup,
        policyRevision: authed.epochState.policyRevision,
        isAdmin: isTargetAdmin,
        isGuest: false,
        isConfiguredAdmin,
      });

      const payload: AdminPermissionsSimulateResponse = {
        ok: true,
        simulation,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'PUT' && path === '/api/admin/permissions/login-allowlist') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
        return;
      }

      const validated = validateLoginAllowlistUpdate(body);
      if (!validated.ok) {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', validated.message);
        return;
      }

      const { config: currentConfig } = await loadEffectivePermissionsConfig();

      // Reject removal of any pinned protected superadmin userId/email already present in allowlist
      const protectedAdmins = collectProtectedAdmins(authed.session.user);
      const isProtectedSuperAdmin = buildProtectedSuperAdminPredicate(protectedAdmins);
      const nextUserIdsLower = new Set(
        validated.value.allowedUserIds.map((u) => u.trim().toLowerCase()),
      );
      const nextEmailsLower = new Set(
        validated.value.allowedEmails.map((e) => e.trim().toLowerCase()),
      );
      const removedPinnedUserId = (currentConfig.loginAllowlist?.allowedUserIds ?? []).find(
        (existingUid) => {
          const trimmed = existingUid.trim();
          if (!trimmed || nextUserIdsLower.has(trimmed.toLowerCase())) {
            return false;
          }
          const resolvedAliases = resolveUserAliasEquivalenceGroup(
            trimmed,
            orgStore,
            domainExtension.directoryFixtures?.users,
          ).aliases;
          return isAllowlistEntryPinnedToProtectedAdmin({
            entryType: 'user_id',
            entryValue: trimmed,
            protectedAdmins,
            isProtectedSuperAdmin,
            actorUserId: authed.session.user.userId,
            actorEmail: authed.session.user.email,
            resolvedAliases,
          });
        },
      );
      const removedPinnedEmail = (currentConfig.loginAllowlist?.allowedEmails ?? []).find(
        (existingEmail) => {
          const trimmed = existingEmail.trim();
          if (!trimmed || nextEmailsLower.has(trimmed.toLowerCase())) {
            return false;
          }
          return isAllowlistEntryPinnedToProtectedAdmin({
            entryType: 'email',
            entryValue: trimmed,
            protectedAdmins,
            isProtectedSuperAdmin,
            actorUserId: authed.session.user.userId,
            actorEmail: authed.session.user.email,
          });
        },
      );
      if (removedPinnedUserId || removedPinnedEmail) {
        await auditLogger.logEvent({
          actorUserId: authed.session.user.userId,
          targetUserId: removedPinnedUserId ?? null,
          eventAction: 'PERMISSIONS_ALLOWLIST_UPDATE_DENIED',
          channel: 'ADMIN_API',
          resourceKind: 'permissions_policy',
          permHash: authed.session.permHash,
          decision: 'DENY',
          detail: {
            domainId: domainExtension.domainId,
            reason: 'super_admin_allowlist_pinned',
            ...(removedPinnedUserId ? { entryType: 'user_id', entryValue: removedPinnedUserId } : {}),
            ...(removedPinnedEmail ? { entryType: 'email', entryValue: removedPinnedEmail } : {}),
          },
        });
        sendError(
          res,
          400,
          'SUPER_ADMIN_ALLOWLIST_PINNED',
          'Protected superadmin cannot be removed from login allowlist',
        );
        return;
      }

      const nextConfig: PermissionsPolicyConfig = {
        ...currentConfig,
        schemaVersion: 3,
        updatedAt: new Date(nowMs()).toISOString(),
        updatedBy: authed.session.user.userId,
        loginAllowlist: validated.value,
      };

      const saved = await controlPlaneStore.savePermissionsConfig(
        domainExtension.domainId,
        nextConfig,
        authed.session.user.userId,
        'PERMISSIONS_ALLOWLIST_UPDATED',
      );
      sessionStore.setPolicyRevision?.(saved.epochState.policyRevision);
      await sessionBridge?.flush();
      clearPrunedSliceCache();

      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        eventAction: 'PERMISSIONS_ALLOWLIST_UPDATED',
        channel: 'ADMIN_API',
        resourceKind: 'permissions_policy',
        permHash: authed.session.permHash,
        decision: 'ALLOW',
        detail: {
          mode: validated.value.mode,
          allowedUserIdsCount: validated.value.allowedUserIds.length,
          allowedEmailsCount: validated.value.allowedEmails.length,
          allowedDeptIdsCount: validated.value.allowedDeptIds.length,
          policyRevision: saved.epochState.policyRevision,
        },
      });

      const payload: AdminPermissionsUpdateResponse = {
        ok: true,
        policyRevision: saved.epochState.policyRevision,
        config: saved.config,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'PUT' && path === '/api/admin/permissions/pages') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
        return;
      }

      const catalog = getPermissionsCatalog();
      const { config: currentConfig } = await loadEffectivePermissionsConfig();
      const validRoleIds = new Set(
        (currentConfig.roles ?? [])
          .filter((r) => !r.isBuiltin && r.id !== DEFAULT_FALLBACK_ROLE_ID)
          .map((r) => r.id),
      );
      const validated = validatePagePoliciesUpdate(body, catalog, validRoleIds);
      if (!validated.ok) {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', validated.message);
        return;
      }

      const nowIso = new Date(nowMs()).toISOString();
      const nextBase: PermissionsPolicyConfig = {
        ...currentConfig,
        schemaVersion: 3,
        updatedAt: nowIso,
        updatedBy: authed.session.user.userId,
        pagePolicies: validated.value,
      };
      const nextConfig: PermissionsPolicyConfig = {
        ...nextBase,
        rules: resyncLegacyPoliciesIntoRules(nextBase, currentConfig.rules, catalog),
      };

      const saved = await savePermissionsConfigMutation({
        nextConfig,
        authed,
        eventAction: 'PERMISSIONS_PAGES_UPDATED',
        metadataOnly: true,
        detail: {
          roleRuleCount: Object.keys(validated.value.roleRules ?? {}).length,
          deptRuleCount: Object.keys(validated.value.deptRules ?? {}).length,
          userOverrideCount: Object.keys(validated.value.userOverrides ?? {}).length,
        },
      });

      const payload: AdminPermissionsUpdateResponse = {
        ok: true,
        policyRevision: saved.epochState.policyRevision,
        config: saved.config,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'PUT' && path === '/api/admin/permissions/data-sources') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
        return;
      }

      const catalog = getPermissionsCatalog();
      const { config: currentConfig } = await loadEffectivePermissionsConfig();
      const validRoleIds = new Set(
        (currentConfig.roles ?? [])
          .filter((r) => !r.isBuiltin && r.id !== DEFAULT_FALLBACK_ROLE_ID)
          .map((r) => r.id),
      );
      const validated = validateDataSourcePoliciesUpdate(body, catalog, validRoleIds);
      if (!validated.ok) {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', validated.message);
        return;
      }

      const nowIso = new Date(nowMs()).toISOString();
      const nextBase: PermissionsPolicyConfig = {
        ...currentConfig,
        schemaVersion: 3,
        updatedAt: nowIso,
        updatedBy: authed.session.user.userId,
        dataSourcePolicies: validated.value,
      };
      const nextConfig: PermissionsPolicyConfig = {
        ...nextBase,
        rules: resyncLegacyPoliciesIntoRules(nextBase, currentConfig.rules, catalog),
      };

      const saved = await savePermissionsConfigMutation({
        nextConfig,
        authed,
        eventAction: 'PERMISSIONS_DATASOURCES_UPDATED',
        metadataOnly: true,
        detail: {
          roleRuleCount: Object.keys(validated.value.roleRules ?? {}).length,
          deptRuleCount: Object.keys(validated.value.deptRules ?? {}).length,
          userOverrideCount: Object.keys(validated.value.userOverrides ?? {}).length,
        },
      });

      const payload: AdminPermissionsUpdateResponse = {
        ok: true,
        policyRevision: saved.epochState.policyRevision,
        config: saved.config,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && path === '/api/admin/permissions/roles') {
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return;
      }
      const { config: rawConfig } = await loadEffectivePermissionsConfig();
      const protectedAdmins = collectProtectedAdmins(authed.session.user);
      const config = stripProtectedSuperAdminRoleAssignments(rawConfig, protectedAdmins);
      const epochState = await syncControlPlaneEpoch();
      const payload: AdminPermissionsRolesResponse = {
        ok: true,
        policyRevision: epochState.policyRevision,
        roles: (config.roles ?? [BUILTIN_DEFAULT_ROLE, BUILTIN_ADMIN_ROLE]).filter(
          (r) =>
            r.id === DEFAULT_FALLBACK_ROLE_ID ||
            r.id === PLATFORM_ADMIN_ROLE_ID ||
            !isReservedSuperAdminRoleIdOrName(r.id, r.name),
        ),
        userRoleAssignments: config.userRoleAssignments ?? {},
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST' && path === '/api/admin/permissions/roles') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
        return;
      }

      const { config: currentConfig } = await loadEffectivePermissionsConfig();
      const existingRoles = currentConfig.roles ?? [BUILTIN_DEFAULT_ROLE];
      const validated = validateRoleCreateInput(body, existingRoles);
      if (!validated.ok) {
        if (validated.code === 'SUPER_ADMIN_ROLE_FORBIDDEN') {
          sendJson(res, 400, {
            ok: false,
            code: 'SUPER_ADMIN_ROLE_FORBIDDEN',
            message: validated.message,
          });
        } else {
          sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', validated.message);
        }
        return;
      }

      const nowIso = new Date(nowMs()).toISOString();
      const newRole: PermissionRoleDefinition = {
        id: validated.value.id,
        name: validated.value.name,
        ...(validated.value.description !== undefined
          ? { description: validated.value.description }
          : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const nextConfig: PermissionsPolicyConfig = {
        ...currentConfig,
        schemaVersion: 3,
        updatedAt: nowIso,
        updatedBy: authed.session.user.userId,
        roles: [...existingRoles, newRole],
      };

      const saved = await savePermissionsConfigMutation({
        nextConfig,
        authed,
        eventAction: 'PERMISSIONS_ROLE_CREATED',
        metadataOnly: true,
        detail: {
          roleId: newRole.id,
          roleName: newRole.name,
        },
      });

      const payload: AdminPermissionsRoleMutationResponse = {
        ok: true,
        policyRevision: saved.epochState.policyRevision,
        role: newRole,
        config: saved.config,
      };
      sendJson(res, 201, payload);
      return;
    }

    if (method === 'PUT' && path === '/api/admin/permissions/user-roles') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
        return;
      }

      const { config: rawConfig } = await loadEffectivePermissionsConfig();
      const protectedAdmins = collectProtectedAdmins(authed.session.user);
      const currentConfig = stripProtectedSuperAdminRoleAssignments(rawConfig, protectedAdmins);
      const isProtectedSuperAdmin = buildProtectedSuperAdminPredicate(protectedAdmins);
      const validated = validateUserRolesAssignmentInput(body, {
        roles: currentConfig.roles ?? [BUILTIN_DEFAULT_ROLE, BUILTIN_ADMIN_ROLE],
        orgStore,
        catalog: getPermissionsCatalog(),
        extraDepartments: domainExtension.directoryFixtures?.departments,
        isProtectedSuperAdmin,
      });
      if (!validated.ok) {
        if (
          validated.code === 'ORG_UNIT_ROLE_ASSIGNMENT_FORBIDDEN' ||
          validated.code === 'BUILTIN_ROLE_PROTECTED' ||
          validated.code === 'SUPER_ADMIN_ROLE_ASSIGNMENT_FORBIDDEN'
        ) {
          sendJson(res, 400, {
            ok: false,
            code: validated.code,
            message: validated.message,
          });
        } else {
          sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', validated.message);
        }
        return;
      }

      const nextAssignments: Record<string, readonly string[]> = {
        ...(currentConfig.userRoleAssignments ?? {}),
      };
      for (const [targetUserId, roleIds] of Object.entries(validated.value)) {
        const group = resolveUserAliasEquivalenceGroup(
          targetUserId,
          orgStore,
          domainExtension.directoryFixtures?.users,
        );
        const aliasLowerSet = new Set(group.aliases.map((a) => a.toLowerCase()));
        for (const existingKey of Object.keys(nextAssignments)) {
          if (aliasLowerSet.has(existingKey.toLowerCase())) {
            delete nextAssignments[existingKey];
          }
        }
        nextAssignments[group.canonicalUserId] = [...roleIds];
      }

      const guardrail = validateAdminRoleAssignmentGuardrails({
        actorIdentity: authed.session.user,
        currentAssignments: currentConfig.userRoleAssignments ?? {},
        nextAssignments,
        protectedAdmins,
        isProtectedSuperAdmin,
      });
      if (!guardrail.ok) {
        sendJson(res, 400, {
          ok: false,
          code: guardrail.code,
          message: guardrail.message,
        });
        return;
      }

      const nowIso = new Date(nowMs()).toISOString();
      const nextConfig: PermissionsPolicyConfig = {
        ...currentConfig,
        schemaVersion: 3,
        updatedAt: nowIso,
        updatedBy: authed.session.user.userId,
        userRoleAssignments: nextAssignments,
      };

      const saved = await savePermissionsConfigMutation({
        nextConfig,
        authed,
        eventAction: 'PERMISSIONS_USER_ROLES_UPDATED',
        detail: {
          updatedUsersCount: Object.keys(validated.value).length,
        },
      });

      const payload: AdminPermissionsRoleMutationResponse = {
        ok: true,
        policyRevision: saved.epochState.policyRevision,
        config: saved.config,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (path.startsWith('/api/admin/permissions/roles/')) {
      const restPath = path.slice('/api/admin/permissions/roles/'.length);
      const isMembersRoute = method === 'PUT' && restPath.endsWith('/members');
      const rawRoleIdSegment = isMembersRoute
        ? restPath.slice(0, -'/members'.length)
        : restPath;

      if (rawRoleIdSegment.length > 0 && !rawRoleIdSegment.includes('/')) {
        let targetRoleId: string;
        try {
          targetRoleId = decodeURIComponent(rawRoleIdSegment).trim();
        } catch {
          sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid roleId encoding');
          return;
        }
        if (!targetRoleId) {
          sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'roleId must be non-empty');
          return;
        }

        if (isMembersRoute) {
          const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
            cookieSecure: authConfig.cookieSecure,
          });
          if (!originCheck.ok) {
            sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
            return;
          }
          const authed = await requireAdmin(req, res, 'permissions_policy');
          if (!authed) {
            return;
          }
          const { config: rawConfig } = await loadEffectivePermissionsConfig();
          const protectedAdmins = collectProtectedAdmins(authed.session.user);
          const currentConfig = stripProtectedSuperAdminRoleAssignments(rawConfig, protectedAdmins);
          const existingRoles = currentConfig.roles ?? [BUILTIN_DEFAULT_ROLE, BUILTIN_ADMIN_ROLE];
          const targetRole = existingRoles.find((r) => r.id === targetRoleId);
          if (
            targetRoleId === DEFAULT_FALLBACK_ROLE_ID ||
            (targetRole?.isBuiltin && targetRoleId !== PLATFORM_ADMIN_ROLE_ID)
          ) {
            sendJson(res, 400, {
              ok: false,
              code: 'BUILTIN_ROLE_PROTECTED',
              message: 'Built-in fallback role members cannot be edited manually',
            });
            return;
          }
          if (!targetRole) {
            sendJson(res, 404, {
              ok: false,
              code: 'ROLE_NOT_FOUND',
              message: `Role "${targetRoleId}" not found`,
            });
            return;
          }

          let body: Record<string, unknown>;
          try {
            body = await readJsonBody(req);
          } catch {
            sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
            return;
          }

          const isProtectedSuperAdmin = buildProtectedSuperAdminPredicate(protectedAdmins);
          const validated = validateRoleMembersAssignmentInput(body, {
            roles: existingRoles,
            orgStore,
            catalog: getPermissionsCatalog(),
            extraDepartments: domainExtension.directoryFixtures?.departments,
            isProtectedSuperAdmin,
          });
          if (!validated.ok) {
            if (
              validated.code === 'ORG_UNIT_ROLE_ASSIGNMENT_FORBIDDEN' ||
              validated.code === 'SUPER_ADMIN_ROLE_ASSIGNMENT_FORBIDDEN'
            ) {
              sendJson(res, 400, {
                ok: false,
                code: validated.code,
                message: validated.message,
              });
            } else {
              sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', validated.message);
            }
            return;
          }

          const consolidatedAssignments = new Map<string, string[]>();
          for (const [existingUserId, roleIds] of Object.entries(
            currentConfig.userRoleAssignments ?? {},
          )) {
            const group = resolveUserAliasEquivalenceGroup(
              existingUserId,
              orgStore,
              domainExtension.directoryFixtures?.users,
            );
            const existingRolesList = consolidatedAssignments.get(group.canonicalUserId) ?? [];
            for (const roleId of roleIds) {
              if (!existingRolesList.includes(roleId)) {
                existingRolesList.push(roleId);
              }
            }
            consolidatedAssignments.set(group.canonicalUserId, existingRolesList);
          }

          const memberSet = new Set<string>();
          for (const rawMemberId of validated.value.userIds) {
            const group = resolveUserAliasEquivalenceGroup(
              rawMemberId,
              orgStore,
              domainExtension.directoryFixtures?.users,
            );
            memberSet.add(group.canonicalUserId);
          }

          const nextAssignments: Record<string, readonly string[]> = {};
          for (const [canonicalId, roleIds] of consolidatedAssignments.entries()) {
            const hadTargetRole = roleIds.includes(targetRoleId);
            const filtered = roleIds.filter((id) => id !== targetRoleId);
            if (memberSet.has(canonicalId)) {
              if (!filtered.includes(targetRoleId)) {
                filtered.push(targetRoleId);
              }
              memberSet.delete(canonicalId);
            }
            if (filtered.length > 0 || !hadTargetRole) {
              nextAssignments[canonicalId] = filtered;
            }
          }
          for (const newUserId of memberSet) {
            nextAssignments[newUserId] = [targetRoleId];
          }

          if (targetRoleId === PLATFORM_ADMIN_ROLE_ID) {
            const guardrail = validateAdminRoleAssignmentGuardrails({
              actorIdentity: authed.session.user,
              currentAssignments: currentConfig.userRoleAssignments ?? {},
              nextAssignments,
              protectedAdmins,
              isProtectedSuperAdmin,
            });
            if (!guardrail.ok) {
              sendJson(res, 400, {
                ok: false,
                code: guardrail.code,
                message: guardrail.message,
              });
              return;
            }
          }

          const nowIso = new Date(nowMs()).toISOString();
          const nextConfig: PermissionsPolicyConfig = {
            ...currentConfig,
            schemaVersion: 3,
            updatedAt: nowIso,
            updatedBy: authed.session.user.userId,
            userRoleAssignments: nextAssignments,
          };

          const saved = await savePermissionsConfigMutation({
            nextConfig,
            authed,
            eventAction: 'PERMISSIONS_ROLE_MEMBERS_UPDATED',
            detail: {
              roleId: targetRoleId,
              memberCount: validated.value.userIds.length,
            },
          });

          const payload: AdminPermissionsRoleMutationResponse = {
            ok: true,
            policyRevision: saved.epochState.policyRevision,
            roleId: targetRoleId,
            userIds: validated.value.userIds,
            config: saved.config,
          };
          sendJson(res, 200, payload);
          return;
        }

        if (method === 'PUT') {
          const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
            cookieSecure: authConfig.cookieSecure,
          });
          if (!originCheck.ok) {
            sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
            return;
          }
          const authed = await requireAdmin(req, res, 'permissions_policy');
          if (!authed) {
            return;
          }
          let body: Record<string, unknown>;
          try {
            body = await readJsonBody(req);
          } catch {
            sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
            return;
          }

          const { config: currentConfig } = await loadEffectivePermissionsConfig();
          const existingRoles = currentConfig.roles ?? [BUILTIN_DEFAULT_ROLE];
          const validated = validateRoleUpdateInput(body, targetRoleId, existingRoles);
          if (!validated.ok) {
            if (validated.code === 'BUILTIN_ROLE_PROTECTED') {
              sendJson(res, 400, {
                ok: false,
                code: 'BUILTIN_ROLE_PROTECTED',
                message: validated.message,
              });
            } else if (validated.code === 'SUPER_ADMIN_ROLE_FORBIDDEN') {
              sendJson(res, 400, {
                ok: false,
                code: 'SUPER_ADMIN_ROLE_FORBIDDEN',
                message: validated.message,
              });
            } else if (validated.code === 'ROLE_NOT_FOUND') {
              sendJson(res, 404, {
                ok: false,
                code: 'ROLE_NOT_FOUND',
                message: validated.message,
              });
            } else {
              sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', validated.message);
            }
            return;
          }

          const nowIso = new Date(nowMs()).toISOString();
          let updatedRole: PermissionRoleDefinition | undefined;
          const nextRoles = existingRoles.map((role) => {
            if (role.id !== targetRoleId) {
              return role;
            }
            const { description: _prevDescription, ...restRole } = role;
            updatedRole = {
              ...restRole,
              name: validated.value.name,
              ...(validated.value.description !== undefined
                ? { description: validated.value.description }
                : {}),
              updatedAt: nowIso,
            };
            return updatedRole;
          });

          const nextRules = (currentConfig.rules ?? []).map((rule) => {
            if (
              rule.sourceOrigin?.kind === 'role_rule' &&
              rule.sourceOrigin.key === targetRoleId &&
              updatedRole
            ) {
              return {
                ...rule,
                name: updatedRole.name,
                updatedAt: nowIso,
                sourceOrigin: {
                  ...rule.sourceOrigin,
                  label: updatedRole.name,
                },
              };
            }
            return rule;
          });

          const nextConfig: PermissionsPolicyConfig = {
            ...currentConfig,
            schemaVersion: 3,
            updatedAt: nowIso,
            updatedBy: authed.session.user.userId,
            roles: nextRoles,
            rules: nextRules,
          };

          const saved = await savePermissionsConfigMutation({
            nextConfig,
            authed,
            eventAction: 'PERMISSIONS_ROLE_UPDATED',
            metadataOnly: true,
            detail: {
              roleId: targetRoleId,
              roleName: updatedRole?.name,
            },
          });

          const payload: AdminPermissionsRoleMutationResponse = {
            ok: true,
            policyRevision: saved.epochState.policyRevision,
            ...(updatedRole ? { role: updatedRole } : {}),
            config: saved.config,
          };
          sendJson(res, 200, payload);
          return;
        }

        if (method === 'DELETE') {
          const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
            cookieSecure: authConfig.cookieSecure,
          });
          if (!originCheck.ok) {
            sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
            return;
          }
          const authed = await requireAdmin(req, res, 'permissions_policy');
          if (!authed) {
            return;
          }
          const { config: currentConfig } = await loadEffectivePermissionsConfig();
          const existingRoles = currentConfig.roles ?? [BUILTIN_DEFAULT_ROLE, BUILTIN_ADMIN_ROLE];
          const targetRole = existingRoles.find((r) => r.id === targetRoleId);
          if (
            targetRoleId === DEFAULT_FALLBACK_ROLE_ID ||
            targetRoleId === PLATFORM_ADMIN_ROLE_ID ||
            targetRole?.isBuiltin
          ) {
            sendJson(res, 400, {
              ok: false,
              code: 'BUILTIN_ROLE_PROTECTED',
              message:
                targetRoleId === PLATFORM_ADMIN_ROLE_ID
                  ? 'Built-in admin role cannot be deleted'
                  : 'Built-in fallback role cannot be deleted',
            });
            return;
          }
          if (!targetRole) {
            sendJson(res, 404, {
              ok: false,
              code: 'ROLE_NOT_FOUND',
              message: `Role "${targetRoleId}" not found`,
            });
            return;
          }

          const nextRoles = existingRoles.filter((r) => r.id !== targetRoleId);
          const nextAssignments: Record<string, readonly string[]> = {};
          for (const [userId, roleIds] of Object.entries(
            currentConfig.userRoleAssignments ?? {},
          )) {
            const hadTargetRole = roleIds.includes(targetRoleId);
            const remaining = roleIds.filter((id) => id !== targetRoleId);
            if (remaining.length > 0 || !hadTargetRole) {
              nextAssignments[userId] = remaining;
            }
          }
          const nextPageRoleRules = { ...(currentConfig.pagePolicies.roleRules ?? {}) };
          delete nextPageRoleRules[targetRoleId];
          const nextDsRoleRules = { ...(currentConfig.dataSourcePolicies.roleRules ?? {}) };
          delete nextDsRoleRules[targetRoleId];

          const nextRules = cleanupDeletedRoleFromRules(currentConfig.rules, targetRoleId);

          const nowIso = new Date(nowMs()).toISOString();
          const nextConfig: PermissionsPolicyConfig = {
            ...currentConfig,
            schemaVersion: 3,
            updatedAt: nowIso,
            updatedBy: authed.session.user.userId,
            roles: nextRoles,
            userRoleAssignments: nextAssignments,
            rules: nextRules,
            pagePolicies: {
              ...currentConfig.pagePolicies,
              roleRules: nextPageRoleRules,
            },
            dataSourcePolicies: {
              ...currentConfig.dataSourcePolicies,
              roleRules: nextDsRoleRules,
            },
          };

          const saved = await savePermissionsConfigMutation({
            nextConfig,
            authed,
            eventAction: 'PERMISSIONS_ROLE_DELETED',
            metadataOnly: true,
            removedRoleId: targetRoleId,
            detail: {
              deletedRoleId: targetRoleId,
            },
          });

          const payload: AdminPermissionsRoleMutationResponse = {
            ok: true,
            policyRevision: saved.epochState.policyRevision,
            deletedRoleId: targetRoleId,
            config: saved.config,
          };
          sendJson(res, 200, payload);
          return;
        }
      }
    }

    if (method === 'GET' && path === '/api/admin/permissions/rules') {
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return;
      }
      const { config } = await loadEffectivePermissionsConfig();
      const epochState = await syncControlPlaneEpoch();
      const payload: AdminPermissionsRulesResponse = {
        ok: true,
        policyRevision: epochState.policyRevision,
        rules: config.rules ?? [],
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST' && path === '/api/admin/permissions/rules') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
        return;
      }

      const catalog = getPermissionsCatalog();
      const { config: currentConfig } = await loadEffectivePermissionsConfig();
      const protectedAdmins = collectProtectedAdmins(authed.session.user);
      const isCurrentAdminUser = buildCurrentAdminUserPredicate(currentConfig, protectedAdmins);
      const validRoleIds = new Set<string>([
        DEFAULT_FALLBACK_ROLE_ID,
        ...(currentConfig.roles ?? [])
          .filter((r) => r.id !== PLATFORM_ADMIN_ROLE_ID)
          .map((r) => r.id),
      ]);
      const existingRules = currentConfig.rules ?? [];
      const existingRuleIds = new Set(existingRules.map((r) => r.id));
      const validated = validatePermissionRuleInput(body, {
        catalog,
        validRoleIds,
        existingRuleIds,
        isCurrentAdminUser,
      });
      if (!validated.ok) {
        if (
          validated.code === 'SUPER_ADMIN_ROLE_FORBIDDEN' ||
          validated.code === 'ADMIN_RULE_SCOPE_FORBIDDEN'
        ) {
          sendJson(res, 400, {
            ok: false,
            code: validated.code,
            message: validated.message,
          });
        } else {
          sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', validated.message);
        }
        return;
      }

      const nowIso = new Date(nowMs()).toISOString();
      const newRule: PermissionRuleV2 = {
        ...validated.value,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const nextRules = [...existingRules, newRule];
      const nextConfig: PermissionsPolicyConfig = {
        ...currentConfig,
        schemaVersion: 3,
        updatedAt: nowIso,
        updatedBy: authed.session.user.userId,
        rules: nextRules,
      };

      const saved = await savePermissionsConfigMutation({
        nextConfig,
        authed,
        eventAction: 'PERMISSIONS_RULE_CREATED',
        metadataOnly: true,
        detail: {
          ruleId: newRule.id,
          ruleName: newRule.name,
          enabled: newRule.enabled,
        },
      });

      const payload: AdminPermissionsRuleMutationResponse = {
        ok: true,
        policyRevision: saved.epochState.policyRevision,
        rule: newRule,
        rules: saved.config.rules ?? [],
        config: saved.config,
      };
      sendJson(res, 201, payload);
      return;
    }

    if (method === 'PUT' && path === '/api/admin/permissions/rules') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
        return;
      }

      const catalog = getPermissionsCatalog();
      const { config: currentConfig } = await loadEffectivePermissionsConfig();
      const protectedAdmins = collectProtectedAdmins(authed.session.user);
      const isCurrentAdminUser = buildCurrentAdminUserPredicate(currentConfig, protectedAdmins);
      const existingById = new Map((currentConfig.rules ?? []).map((r) => [r.id, r]));
      const validRoleIds = new Set<string>([
        DEFAULT_FALLBACK_ROLE_ID,
        ...(currentConfig.roles ?? [])
          .filter((r) => r.id !== PLATFORM_ADMIN_ROLE_ID)
          .map((r) => r.id),
      ]);
      const validated = validatePermissionRulesBulkInput(body, {
        catalog,
        validRoleIds,
        isCurrentAdminUser,
        resolveExistingAllowedScopeUsers: (ruleId) =>
          ruleId ? collectAllowedLegacyScopeUserTokens(existingById.get(ruleId)) : undefined,
      });
      if (!validated.ok) {
        if (
          validated.code === 'SUPER_ADMIN_ROLE_FORBIDDEN' ||
          validated.code === 'ADMIN_RULE_SCOPE_FORBIDDEN'
        ) {
          sendJson(res, 400, {
            ok: false,
            code: validated.code,
            message: validated.message,
          });
        } else {
          sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', validated.message);
        }
        return;
      }

      const nowIso = new Date(nowMs()).toISOString();
      const nextRules: PermissionRuleV2[] = validated.value.map((item) => {
        const prev = existingById.get(item.id);
        return {
          ...item,
          createdAt: prev?.createdAt ?? nowIso,
          updatedAt: nowIso,
        };
      });

      const nextConfig: PermissionsPolicyConfig = {
        ...currentConfig,
        schemaVersion: 3,
        updatedAt: nowIso,
        updatedBy: authed.session.user.userId,
        rules: nextRules,
        pagePolicies: createZeroLegacyPagePolicies(),
        dataSourcePolicies: createZeroLegacyDataSourcePolicies(catalog),
      };

      const saved = await savePermissionsConfigMutation({
        nextConfig,
        authed,
        eventAction: 'PERMISSIONS_RULES_REPLACED',
        metadataOnly: true,
        detail: {
          ruleCount: nextRules.length,
        },
      });

      const payload: AdminPermissionsRuleMutationResponse = {
        ok: true,
        policyRevision: saved.epochState.policyRevision,
        rules: saved.config.rules ?? [],
        config: saved.config,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (path.startsWith('/api/admin/permissions/rules/')) {
      const rawRuleIdSegment = path.slice('/api/admin/permissions/rules/'.length);
      if (rawRuleIdSegment.length > 0 && !rawRuleIdSegment.includes('/')) {
        let targetRuleId: string;
        try {
          targetRuleId = decodeURIComponent(rawRuleIdSegment).trim();
        } catch {
          sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid ruleId encoding');
          return;
        }
        if (!targetRuleId) {
          sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'ruleId must be non-empty');
          return;
        }

        if (method === 'PUT') {
          const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
            cookieSecure: authConfig.cookieSecure,
          });
          if (!originCheck.ok) {
            sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
            return;
          }
          const authed = await requireAdmin(req, res, 'permissions_policy');
          if (!authed) {
            return;
          }
          let body: Record<string, unknown>;
          try {
            body = await readJsonBody(req);
          } catch {
            sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
            return;
          }

          const catalog = getPermissionsCatalog();
          const { config: currentConfig } = await loadEffectivePermissionsConfig();
          const existingRules = currentConfig.rules ?? [];
          const existingRule = existingRules.find((r) => r.id === targetRuleId);
          if (!existingRule) {
            sendJson(res, 404, {
              ok: false,
              code: 'RULE_NOT_FOUND',
              message: `Rule "${targetRuleId}" not found`,
            });
            return;
          }

          const protectedAdmins = collectProtectedAdmins(authed.session.user);
          const isCurrentAdminUser = buildCurrentAdminUserPredicate(currentConfig, protectedAdmins);
          const existingAllowedScopeUsers = collectAllowedLegacyScopeUserTokens(existingRule);
          const validRoleIds = new Set<string>([
            DEFAULT_FALLBACK_ROLE_ID,
            ...(currentConfig.roles ?? [])
              .filter((r) => r.id !== PLATFORM_ADMIN_ROLE_ID)
              .map((r) => r.id),
          ]);
          const validated = validatePermissionRuleInput(body, {
            catalog,
            validRoleIds,
            fixedRuleId: targetRuleId,
            isCurrentAdminUser,
            existingAllowedScopeUsers,
          });
          if (!validated.ok) {
            if (
              validated.code === 'SUPER_ADMIN_ROLE_FORBIDDEN' ||
              validated.code === 'ADMIN_RULE_SCOPE_FORBIDDEN'
            ) {
              sendJson(res, 400, {
                ok: false,
                code: validated.code,
                message: validated.message,
              });
            } else {
              sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', validated.message);
            }
            return;
          }

          const nowIso = new Date(nowMs()).toISOString();
          const updatedRule: PermissionRuleV2 = {
            ...validated.value,
            createdAt: existingRule.createdAt,
            updatedAt: nowIso,
          };
          const nextRules = existingRules.map((r) => (r.id === targetRuleId ? updatedRule : r));
          const cleanedLegacy = removeLegacyPoliciesForMigratedRule(
            currentConfig,
            existingRule,
            nextRules.length,
            catalog,
          );

          const nextConfig: PermissionsPolicyConfig = {
            ...currentConfig,
            schemaVersion: 3,
            updatedAt: nowIso,
            updatedBy: authed.session.user.userId,
            rules: nextRules,
            pagePolicies: cleanedLegacy.pagePolicies,
            dataSourcePolicies: cleanedLegacy.dataSourcePolicies,
          };

          const saved = await savePermissionsConfigMutation({
            nextConfig,
            authed,
            eventAction: 'PERMISSIONS_RULE_UPDATED',
            metadataOnly: true,
            detail: {
              ruleId: updatedRule.id,
              ruleName: updatedRule.name,
              enabled: updatedRule.enabled,
            },
          });

          const payload: AdminPermissionsRuleMutationResponse = {
            ok: true,
            policyRevision: saved.epochState.policyRevision,
            rule: updatedRule,
            rules: saved.config.rules ?? [],
            config: saved.config,
          };
          sendJson(res, 200, payload);
          return;
        }

        if (method === 'DELETE') {
          const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
            cookieSecure: authConfig.cookieSecure,
          });
          if (!originCheck.ok) {
            sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
            return;
          }
          const authed = await requireAdmin(req, res, 'permissions_policy');
          if (!authed) {
            return;
          }

          const catalog = getPermissionsCatalog();
          const { config: currentConfig } = await loadEffectivePermissionsConfig();
          const existingRules = currentConfig.rules ?? [];
          const existingRule = existingRules.find((r) => r.id === targetRuleId);
          if (!existingRule) {
            sendJson(res, 404, {
              ok: false,
              code: 'RULE_NOT_FOUND',
              message: `Rule "${targetRuleId}" not found`,
            });
            return;
          }

          const nowIso = new Date(nowMs()).toISOString();
          const nextRules = existingRules.filter((r) => r.id !== targetRuleId);
          const cleanedLegacy = removeLegacyPoliciesForMigratedRule(
            currentConfig,
            existingRule,
            nextRules.length,
            catalog,
          );

          const nextConfig: PermissionsPolicyConfig = {
            ...currentConfig,
            schemaVersion: 3,
            updatedAt: nowIso,
            updatedBy: authed.session.user.userId,
            rules: nextRules,
            pagePolicies: cleanedLegacy.pagePolicies,
            dataSourcePolicies: cleanedLegacy.dataSourcePolicies,
          };

          const saved = await savePermissionsConfigMutation({
            nextConfig,
            authed,
            eventAction: 'PERMISSIONS_RULE_DELETED',
            metadataOnly: true,
            detail: {
              deletedRuleId: targetRuleId,
              ruleName: existingRule.name,
            },
          });

          const payload: AdminPermissionsRuleMutationResponse = {
            ok: true,
            policyRevision: saved.epochState.policyRevision,
            deletedRuleId: targetRuleId,
            rules: saved.config.rules ?? [],
            config: saved.config,
          };
          sendJson(res, 200, payload);
          return;
        }
      }
    }

    if (method === 'GET' && path === '/api/admin/security-epoch') {
      const authed = await requireAdmin(req, res, 'auth_security_epoch');
      if (!authed) {
        return;
      }
      const epochState = await syncControlPlaneEpoch();
      const payload: AdminSecurityEpochResponse = {
        ok: true,
        securityEpoch: epochState.globalEpoch,
        globalEpoch: epochState.globalEpoch,
        killSwitchActive: epochState.killSwitchActive,
        mcpEnabled: rt.aiEnabled ? epochState.mcpEnabled : false,
        policyRevision: epochState.policyRevision,
        triggeredBy: epochState.triggeredBy,
        reason: epochState.reason,
        updatedAt: epochState.updatedAt,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST' && path === '/api/admin/security-epoch/bump') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAdmin(req, res, 'auth_security_epoch');
      if (!authed) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_ADMIN_REQUEST', 'Invalid JSON request body');
        return;
      }

      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (body.confirm !== true || reason.length === 0) {
        sendError(
          res,
          400,
          'INVALID_ADMIN_REQUEST',
          'Security epoch bump requires non-empty reason and confirm: true',
        );
        return;
      }

      await sessionBridge?.flush();
      const result = await controlPlaneStore.bumpSecurityEpoch({
        actorUserId: authed.session.user.userId,
        reason,
      });
      applyEpochToSessionStore(result);
      const payload: SecurityEpochBumpResponse = {
        ok: true,
        securityEpoch: result.globalEpoch,
        globalEpoch: result.globalEpoch,
        killSwitchActive: result.killSwitchActive,
        mcpEnabled: rt.aiEnabled ? result.mcpEnabled : false,
        policyRevision: result.policyRevision,
        revokedSessions: result.revokedSessions,
        expiredDeviceCodes: result.expiredDeviceCodes,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST' && path === '/api/admin/kill-switch') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAdmin(req, res, 'auth_security_epoch');
      if (!authed) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'CONTROL_PLANE_UNAVAILABLE', 'Invalid JSON request body');
        return;
      }

      const action = body.action;
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (
        (action !== 'trigger' && action !== 'clear') ||
        body.confirm !== true ||
        reason.length === 0 ||
        (body.disableMcp !== undefined && typeof body.disableMcp !== 'boolean') ||
        (body.enableMcp !== undefined && typeof body.enableMcp !== 'boolean')
      ) {
        sendError(
          res,
          400,
          'CONTROL_PLANE_UNAVAILABLE',
          'Kill-switch request requires action ("trigger" | "clear"), non-empty reason, and confirm: true',
        );
        return;
      }

      if (action === 'trigger') {
        await sessionBridge?.flush();
        const result = await controlPlaneStore.triggerKillSwitch({
          actorUserId: authed.session.user.userId,
          reason,
          ...(body.disableMcp !== undefined ? { disableMcp: body.disableMcp } : {}),
        });
        applyEpochToSessionStore(result);
        const payload: KillSwitchResponse = {
          ok: true,
          securityEpoch: result.globalEpoch,
          killSwitchActive: result.killSwitchActive,
          mcpEnabled: rt.aiEnabled ? result.mcpEnabled : false,
          policyRevision: result.policyRevision,
          revokedSessions: result.revokedSessions,
        };
        sendJson(res, 200, payload);
        return;
      }

      const result = await controlPlaneStore.clearKillSwitch({
        actorUserId: authed.session.user.userId,
        reason,
        ...(body.enableMcp !== undefined ? { enableMcp: body.enableMcp } : {}),
      });
      applyEpochToSessionStore(result);
      const payload: KillSwitchResponse = {
        ok: true,
        securityEpoch: result.globalEpoch,
        killSwitchActive: result.killSwitchActive,
        mcpEnabled: rt.aiEnabled ? result.mcpEnabled : false,
        policyRevision: result.policyRevision,
        revokedSessions: 0,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && path === '/api/admin/audit-logs') {
      const authed = await requireAdmin(req, res, 'auth_perm_audit_log');
      if (!authed) {
        return;
      }

      const rawLimit = parsedUrl.searchParams.get('limit');
      let limit = 100;
      if (rawLimit !== null && rawLimit.trim() !== '') {
        const parsedLimit = Number(rawLimit.trim());
        if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
          limit = Math.min(parsedLimit, 500);
        }
      }
      const actorUserId = parsedUrl.searchParams.get('actorUserId')?.trim() || undefined;
      const eventAction = parsedUrl.searchParams.get('eventAction')?.trim() || undefined;

      const entries = await auditLogger.list({
        limit,
        ...(actorUserId !== undefined ? { actorUserId } : {}),
        ...(eventAction !== undefined ? { eventAction } : {}),
      });
      const payload: AdminAuditLogsResponse = {
        ok: true,
        entries,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && path === '/api/admin/dcdn/status') {
      const authed = await requireAdmin(req, res, 'dcdn_routing_status');
      if (!authed) {
        return;
      }

      sendJson(res, 200, {
        ok: true,
        dcdn: {
          enabled: dcdnConfig.enabled,
          edgeSlicePathStyle: dcdnConfig.edgeSlicePathStyle,
          enforceActiveVersion: dcdnConfig.enforceActiveVersion,
        },
        policy: {
          schemaVersion: dcdnPolicy.schemaVersion,
          signatureMaxTtlSeconds: dcdnPolicy.signatureMaxTtlSeconds,
          defaultSlicePathStyle: dcdnPolicy.defaultSlicePathStyle,
          ruleCount: dcdnPolicy.rules.length,
          rules: dcdnPolicy.rules.map((rule) => ({
            id: rule.id,
            routeClass: rule.routeClass,
            pathPrefixes: rule.pathPrefixes,
            originPool: rule.originPool,
            cacheControl: rule.headerPolicy.cacheControl,
            requireEdgeSignature: rule.headerPolicy.requireEdgeSignature,
          })),
        },
        metrics: dcdnMetrics.snapshot(),
      });
      return;
    }
    fellThrough = true;
  };

  await dispatch();
  return !fellThrough || res.headersSent || res.writableEnded;
}
