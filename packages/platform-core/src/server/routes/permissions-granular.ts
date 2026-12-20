import {
  PLATFORM_ADMIN_ROLE_ID,
  type AdminLoginAllowlistEntryDeleteResponse,
  AdminLoginAllowlistEntryMutationResponse,
  AdminLoginAllowlistEntryView,
  AdminLoginAllowlistListResponse,
  AdminUserRoleAssignmentResponse,
  AdminUserRoleDeleteResponse,
  LoginAllowlistEntryType,
  ProtectedAdminSummary,
} from '@local-bi/contracts';
import { verifySameOriginPost } from '../../auth/middleware.ts';
import {
  buildUserIdAliases,
  BUILTIN_ADMIN_ROLE,
  BUILTIN_DEFAULT_ROLE,
  resolveUserAliasEquivalenceGroup,
  validateUserRolesAssignmentInput,
} from '../../auth/permissions-resolver.ts';
import { extractNormalizedLoginAllowlistEntries } from '../../control-plane/permissions-normalization.ts';
import { LastAdminLockoutError } from '../../control-plane/store.ts';
import { readJsonBody, sendError, sendJson } from '../http-helpers.ts';
import type { PlatformRouteRequest } from './types.ts';

const VALID_ALLOWLIST_ENTRY_TYPES = new Set<LoginAllowlistEntryType>([
  'user_id',
  'email',
  'dept_id',
]);

function parseAllowlistEntryType(raw: unknown): LoginAllowlistEntryType | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (VALID_ALLOWLIST_ENTRY_TYPES.has(trimmed as LoginAllowlistEntryType)) {
    return trimmed as LoginAllowlistEntryType;
  }
  return null;
}

function matchUserRolesPath(path: string): string | null {
  const prefixes = ['/api/permissions/users/', '/api/admin/permissions/users/'];
  for (const prefix of prefixes) {
    if (path.startsWith(prefix) && path.endsWith('/roles')) {
      const segment = path.slice(prefix.length, -'/roles'.length);
      if (segment.length > 0 && !segment.includes('/')) {
        return segment;
      }
    }
  }
  return null;
}

function matchAllowlistCollectionPath(path: string): boolean {
  return path === '/api/permissions/allowlist' || path === '/api/admin/permissions/allowlist';
}

function matchAllowlistEntryPath(path: string): string | null {
  const prefixes = ['/api/permissions/allowlist/', '/api/admin/permissions/allowlist/'];
  for (const prefix of prefixes) {
    if (path.startsWith(prefix)) {
      const segment = path.slice(prefix.length);
      if (segment.length > 0 && !segment.includes('/')) {
        return segment;
      }
    }
  }
  return null;
}

export function isAllowlistEntryPinnedToProtectedAdmin(input: {
  readonly entryType: LoginAllowlistEntryType;
  readonly entryValue: string;
  readonly protectedAdmins: readonly ProtectedAdminSummary[];
  readonly isProtectedSuperAdmin: (candidateUserId: string) => boolean;
  readonly actorUserId: string;
  readonly actorEmail?: string;
  readonly resolvedAliases?: readonly string[];
}): boolean {
  const trimmed = input.entryValue.trim();
  const lower = trimmed.toLowerCase();
  if (!lower) {
    return false;
  }

  if (input.entryType === 'user_id') {
    if (input.isProtectedSuperAdmin(trimmed)) {
      return true;
    }
    const actorAliases = new Set(
      buildUserIdAliases(input.actorUserId).map((a) => a.toLowerCase()),
    );
    const candidateAliases = [
      ...buildUserIdAliases(trimmed),
      ...(input.resolvedAliases ?? []),
    ];
    for (const alias of candidateAliases) {
      if (input.isProtectedSuperAdmin(alias) || actorAliases.has(alias.toLowerCase())) {
        return true;
      }
    }
    return false;
  }

  if (input.entryType === 'email') {
    if (input.isProtectedSuperAdmin(lower)) {
      return true;
    }
    if (input.actorEmail && input.actorEmail.trim().toLowerCase() === lower) {
      return true;
    }
    return input.protectedAdmins.some(
      (admin) => typeof admin.email === 'string' && admin.email.trim().toLowerCase() === lower,
    );
  }

  return false;
}

export async function handleGranularPermissionsRoutes(
  input: PlatformRouteRequest,
): Promise<boolean> {
  const { rt, req, res, method, path, rawUrlPath, parsedUrl } = input;
  const routePathForParamMatch = rawUrlPath && rawUrlPath.length > 0 ? rawUrlPath : path;
  const {
    domainExtension,
    authConfig,
    controlPlaneStore,
    auditLogger,
    sessionStore,
    sessionBridge,
    orgStore,
    clearPrunedSliceCache,
    getPermissionsCatalog,
    collectProtectedAdmins,
    buildProtectedSuperAdminPredicate,
    validateAdminRoleAssignmentGuardrails,
    loadEffectivePermissionsMetadata,
    syncControlPlaneEpoch,
    requireAdmin,
  } = rt;

  const collectInactiveUserIdsLower = (): readonly string[] => {
    const inactive = new Set<string>();
    for (const u of orgStore.listUsers()) {
      if (u.status !== 'active') {
        for (const alias of buildUserIdAliases(u.userId)) {
          inactive.add(alias.toLowerCase());
        }
        if (u.externalSubjectId) {
          for (const alias of buildUserIdAliases(u.externalSubjectId)) {
            inactive.add(alias.toLowerCase());
          }
        }
      }
    }
    for (const fu of domainExtension.directoryFixtures?.users ?? []) {
      const status = (fu as { readonly status?: string }).status;
      if (status && status !== 'active') {
        for (const alias of buildUserIdAliases(fu.userId)) {
          inactive.add(alias.toLowerCase());
        }
      }
    }
    return Array.from(inactive);
  };

  // Helper: build O(admins) currentAssignments map without scanning all N user_role_assignments rows
  const buildAdminAssignmentsSnapshot = async (
    targetAliases: readonly string[],
    isProtectedSuperAdmin: (candidateUserId: string) => boolean,
    defaultFallbackAssignments?: Readonly<Record<string, readonly string[]>> | null,
  ): Promise<Record<string, readonly string[]>> => {
    const adminUserIds = await controlPlaneStore.listRoleMemberUserIds(
      domainExtension.domainId,
      PLATFORM_ADMIN_ROLE_ID,
    );
    const snapshot: Record<string, readonly string[]> = {};
    for (const adminUid of adminUserIds) {
      if (!isProtectedSuperAdmin(adminUid)) {
        snapshot[adminUid] = [PLATFORM_ADMIN_ROLE_ID];
      }
    }
    if (defaultFallbackAssignments) {
      for (const [uid, roles] of Object.entries(defaultFallbackAssignments)) {
        if (
          roles.includes(PLATFORM_ADMIN_ROLE_ID) &&
          !Object.hasOwn(snapshot, uid) &&
          !isProtectedSuperAdmin(uid)
        ) {
          snapshot[uid] = [...roles];
        }
      }
    }
    for (const alias of targetAliases) {
      if (Object.hasOwn(snapshot, alias) || isProtectedSuperAdmin(alias)) {
        continue;
      }
      const lookup = await controlPlaneStore.getUserRoleAssignment(
        domainExtension.domainId,
        alias,
      );
      if (lookup.hasExplicitAssignment) {
        snapshot[alias] = lookup.roleIds;
      } else if (defaultFallbackAssignments) {
        const aliasLower = alias.toLowerCase();
        for (const [uid, roles] of Object.entries(defaultFallbackAssignments)) {
          if (uid.toLowerCase() === aliasLower) {
            snapshot[alias] = [...roles];
            break;
          }
        }
      }
    }
    return snapshot;
  };

  // 1. Single-member role assignment endpoints:
  //    GET / PUT / PATCH / DELETE /api/permissions/users/:userId/roles
  //    GET / PUT / PATCH / DELETE /api/admin/permissions/users/:userId/roles
  const rawUserIdSegment = matchUserRolesPath(routePathForParamMatch);
  if (rawUserIdSegment !== null) {
    let targetUserId: string;
    try {
      targetUserId = decodeURIComponent(rawUserIdSegment).trim();
    } catch {
      sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid userId encoding');
      return true;
    }
    if (!targetUserId || /[\u0000-\u001f\u007f]/.test(targetUserId)) {
      sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'userId must be non-empty and free of control characters');
      return true;
    }

    if (method === 'GET') {
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return true;
      }

      const { saved, config: metaConfig } = await loadEffectivePermissionsMetadata();
      const group = resolveUserAliasEquivalenceGroup(
        targetUserId,
        orgStore,
        domainExtension.directoryFixtures?.users,
      );
      let lookup = await controlPlaneStore.getUserRoleAssignment(
        domainExtension.domainId,
        group.canonicalUserId,
      );
      if (!lookup.hasExplicitAssignment) {
        for (const alias of group.aliases) {
          if (alias.toLowerCase() === group.canonicalUserId.toLowerCase()) {
            continue;
          }
          const aliasLookup = await controlPlaneStore.getUserRoleAssignment(
            domainExtension.domainId,
            alias,
          );
          if (aliasLookup.hasExplicitAssignment) {
            lookup = {
              userId: group.canonicalUserId,
              roleIds: aliasLookup.roleIds,
              hasExplicitAssignment: true,
            };
            break;
          }
        }
      }
      if (!lookup.hasExplicitAssignment && saved === null && metaConfig.userRoleAssignments) {
        const aliasLowerSet = new Set([
          group.canonicalUserId.toLowerCase(),
          ...group.aliases.map((a) => a.toLowerCase()),
        ]);
        for (const [uid, roleIds] of Object.entries(metaConfig.userRoleAssignments)) {
          if (aliasLowerSet.has(uid.toLowerCase())) {
            lookup = {
              userId: group.canonicalUserId,
              roleIds: [...roleIds],
              hasExplicitAssignment: true,
            };
            break;
          }
        }
      }
      const epochState = await syncControlPlaneEpoch();
      const payload: AdminUserRoleAssignmentResponse = {
        ok: true,
        policyRevision: epochState.policyRevision,
        userId: group.canonicalUserId,
        roleIds: lookup.roleIds,
        hasExplicitAssignment: lookup.hasExplicitAssignment,
      };
      sendJson(res, 200, payload);
      return true;
    }

    if (method === 'PUT' || method === 'PATCH') {
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return true;
      }
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
        requireOriginOrReferer: authed.authMethod !== 'bearer',
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return true;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
        return true;
      }

      if (!Array.isArray(body.roleIds)) {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'roleIds must be an array of role IDs');
        return true;
      }

      const { saved: savedMeta, config: metaConfig } = await loadEffectivePermissionsMetadata();
      const protectedAdmins = collectProtectedAdmins(authed.session.user);
      const isProtectedSuperAdmin = buildProtectedSuperAdminPredicate(protectedAdmins);

      const validated = validateUserRolesAssignmentInput(
        {
          userId: targetUserId,
          roleIds: body.roleIds,
        },
        {
          roles: metaConfig.roles ?? [BUILTIN_DEFAULT_ROLE, BUILTIN_ADMIN_ROLE],
          orgStore,
          catalog: getPermissionsCatalog(),
          extraDepartments: domainExtension.directoryFixtures?.departments,
          isProtectedSuperAdmin,
        },
      );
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
        return true;
      }

      const validatedRoleIds = validated.value[targetUserId] ?? [];
      const group = resolveUserAliasEquivalenceGroup(
        targetUserId,
        orgStore,
        domainExtension.directoryFixtures?.users,
      );
      const aliasLowerSet = new Set(group.aliases.map((a) => a.toLowerCase()));
      const currentAssignments = await buildAdminAssignmentsSnapshot(
        group.aliases,
        isProtectedSuperAdmin,
        savedMeta === null ? metaConfig.userRoleAssignments : null,
      );
      const nextAssignments: Record<string, readonly string[]> = { ...currentAssignments };
      for (const existingKey of Object.keys(nextAssignments)) {
        if (aliasLowerSet.has(existingKey.toLowerCase())) {
          delete nextAssignments[existingKey];
        }
      }
      nextAssignments[group.canonicalUserId] = [...validatedRoleIds];

      const guardrail = validateAdminRoleAssignmentGuardrails({
        actorIdentity: authed.session.user,
        currentAssignments,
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
        return true;
      }

      const inactiveUserIdsLower = collectInactiveUserIdsLower();
      let saved;
      try {
        saved = await controlPlaneStore.setUserRoleAssignment({
          domainId: domainExtension.domainId,
          userId: group.canonicalUserId,
          roleIds: validatedRoleIds,
          aliasUserIdsToClear: group.aliases,
          actorUserId: authed.session.user.userId,
          reason: 'PERMISSIONS_USER_ROLE_UPSERTED',
          initialConfigIfMissing: metaConfig,
          guardLastAdmin: {
            adminRoleId: PLATFORM_ADMIN_ROLE_ID,
            activeProtectedAdminCount: protectedAdmins.length,
            inactiveUserIdsLower,
          },
        });
      } catch (err) {
        if (err instanceof LastAdminLockoutError) {
          await auditLogger.logEvent({
            actorUserId: authed.session.user.userId,
            targetUserId: group.canonicalUserId,
            eventAction: 'PERMISSIONS_USER_ROLE_UPSERT_DENIED',
            channel: 'ADMIN_API',
            resourceKind: 'permissions_policy',
            permHash: authed.session.permHash,
            decision: 'DENY',
            detail: {
              domainId: domainExtension.domainId,
              userId: group.canonicalUserId,
              reason: 'last_admin_lockout_forbidden',
            },
          });
          sendJson(res, 400, {
            ok: false,
            code: err.code,
            message: err.message,
          });
          return true;
        }
        throw err;
      }
      sessionStore.setPolicyRevision?.(saved.epochState.policyRevision);
      await sessionBridge?.flush();
      clearPrunedSliceCache();

      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        targetUserId: group.canonicalUserId,
        eventAction: 'PERMISSIONS_USER_ROLE_UPSERTED',
        channel: 'ADMIN_API',
        resourceKind: 'permissions_policy',
        permHash: authed.session.permHash,
        decision: 'ALLOW',
        detail: {
          domainId: domainExtension.domainId,
          userId: group.canonicalUserId,
          roleIds: saved.roleIds,
          policyRevision: saved.epochState.policyRevision,
        },
      });

      const payload: AdminUserRoleAssignmentResponse = {
        ok: true,
        policyRevision: saved.epochState.policyRevision,
        userId: saved.userId,
        roleIds: saved.roleIds,
        hasExplicitAssignment: true,
      };
      sendJson(res, 200, payload);
      return true;
    }

    if (method === 'DELETE') {
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return true;
      }
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
        requireOriginOrReferer: authed.authMethod !== 'bearer',
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return true;
      }

      const protectedAdmins = collectProtectedAdmins(authed.session.user);
      const isProtectedSuperAdmin = buildProtectedSuperAdminPredicate(protectedAdmins);

      const group = resolveUserAliasEquivalenceGroup(
        targetUserId,
        orgStore,
        domainExtension.directoryFixtures?.users,
      );
      if (group.aliases.some((alias) => isProtectedSuperAdmin(alias))) {
        sendJson(res, 400, {
          ok: false,
          code: 'SUPER_ADMIN_ROLE_ASSIGNMENT_FORBIDDEN',
          message: 'Protected superadmin role assignments cannot be modified or deleted',
        });
        return true;
      }

      const { saved, config: metaConfig } = await loadEffectivePermissionsMetadata();
      const aliasLowerSet = new Set(group.aliases.map((a) => a.toLowerCase()));
      const currentAssignments = await buildAdminAssignmentsSnapshot(
        group.aliases,
        isProtectedSuperAdmin,
        saved === null ? metaConfig.userRoleAssignments : null,
      );
      const nextAssignments: Record<string, readonly string[]> = { ...currentAssignments };
      for (const existingKey of Object.keys(nextAssignments)) {
        if (aliasLowerSet.has(existingKey.toLowerCase())) {
          delete nextAssignments[existingKey];
        }
      }

      const guardrail = validateAdminRoleAssignmentGuardrails({
        actorIdentity: authed.session.user,
        currentAssignments,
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
        return true;
      }

      const inactiveUserIdsLower = collectInactiveUserIdsLower();
      let removed;
      try {
        removed = await controlPlaneStore.deleteUserRoleAssignment({
          domainId: domainExtension.domainId,
          userId: group.canonicalUserId,
          aliasUserIdsToClear: group.aliases,
          actorUserId: authed.session.user.userId,
          reason: 'PERMISSIONS_USER_ROLE_DELETED',
          ...(saved === null ? { initialConfigIfMissing: metaConfig } : {}),
          guardLastAdmin: {
            adminRoleId: PLATFORM_ADMIN_ROLE_ID,
            activeProtectedAdminCount: protectedAdmins.length,
            inactiveUserIdsLower,
          },
        });
      } catch (err) {
        if (err instanceof LastAdminLockoutError) {
          await auditLogger.logEvent({
            actorUserId: authed.session.user.userId,
            targetUserId: group.canonicalUserId,
            eventAction: 'PERMISSIONS_USER_ROLE_DELETE_DENIED',
            channel: 'ADMIN_API',
            resourceKind: 'permissions_policy',
            permHash: authed.session.permHash,
            decision: 'DENY',
            detail: {
              domainId: domainExtension.domainId,
              userId: group.canonicalUserId,
              reason: 'last_admin_lockout_forbidden',
            },
          });
          sendJson(res, 400, {
            ok: false,
            code: err.code,
            message: err.message,
          });
          return true;
        }
        throw err;
      }
      sessionStore.setPolicyRevision?.(removed.epochState.policyRevision);
      await sessionBridge?.flush();
      clearPrunedSliceCache();

      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        targetUserId: group.canonicalUserId,
        eventAction: 'PERMISSIONS_USER_ROLE_DELETED',
        channel: 'ADMIN_API',
        resourceKind: 'permissions_policy',
        permHash: authed.session.permHash,
        decision: 'ALLOW',
        detail: {
          domainId: domainExtension.domainId,
          userId: group.canonicalUserId,
          deleted: removed.deleted,
          policyRevision: removed.epochState.policyRevision,
        },
      });

      const payload: AdminUserRoleDeleteResponse = {
        ok: true,
        policyRevision: removed.epochState.policyRevision,
        userId: removed.userId,
        deleted: removed.deleted,
      };
      sendJson(res, 200, payload);
      return true;
    }

    return false;
  }

  // 2. Granular login allowlist collection endpoints:
  //    GET / POST / DELETE /api/permissions/allowlist
  //    GET / POST / DELETE /api/admin/permissions/allowlist
  if (matchAllowlistCollectionPath(path)) {
    if (method === 'GET') {
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return true;
      }

      const rawType = parsedUrl.searchParams.get('entryType');
      let filterType: LoginAllowlistEntryType | null = null;
      if (rawType !== null && rawType.trim().length > 0) {
        filterType = parseAllowlistEntryType(rawType);
        if (!filterType) {
          sendError(
            res,
            400,
            'INVALID_PERMISSIONS_CONFIG',
            'entryType must be one of: user_id, email, dept_id',
          );
          return true;
        }
      }

      const rawOffset = parsedUrl.searchParams.get('offset');
      const offset =
        rawOffset !== null && rawOffset.trim().length > 0 ? Number(rawOffset.trim()) : 0;
      if (!Number.isInteger(offset) || offset < 0) {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'offset must be a non-negative integer');
        return true;
      }

      const rawLimit = parsedUrl.searchParams.get('limit');
      const limit =
        rawLimit !== null && rawLimit.trim().length > 0 ? Number(rawLimit.trim()) : undefined;
      if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0 || limit > 1000)) {
        sendError(
          res,
          400,
          'INVALID_PERMISSIONS_CONFIG',
          'limit must be an integer between 1 and 1000',
        );
        return true;
      }

      const { saved, config: metaConfig } = await loadEffectivePermissionsMetadata();
      const page =
        saved === null
          ? (() => {
              const allEntries = extractNormalizedLoginAllowlistEntries(
                domainExtension.domainId,
                metaConfig,
                null,
                metaConfig.updatedAt,
              ).filter((entry) => (!filterType ? true : entry.entryType === filterType));
              const sliced =
                limit !== undefined
                  ? allEntries.slice(offset, offset + limit)
                  : allEntries.slice(offset);
              return { total: allEntries.length, entries: sliced };
            })()
          : await controlPlaneStore.listLoginAllowlistPage(domainExtension.domainId, {
              ...(filterType ? { entryType: filterType } : {}),
              offset,
              ...(limit !== undefined ? { limit } : {}),
            });
      const epochState = await syncControlPlaneEpoch();

      const entries: AdminLoginAllowlistEntryView[] = page.entries.map((entry) => ({
        entryType: entry.entryType,
        entryValue: entry.entryValue,
        createdBy: entry.createdBy,
        createdAt: entry.createdAt,
      }));
      const payload: AdminLoginAllowlistListResponse = {
        ok: true,
        policyRevision: epochState.policyRevision,
        total: page.total,
        entries,
      };
      sendJson(res, 200, payload);
      return true;
    }

    if (method === 'POST') {
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return true;
      }
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
        requireOriginOrReferer: authed.authMethod !== 'bearer',
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return true;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
        return true;
      }

      const entryType =
        body.entryType !== undefined
          ? parseAllowlistEntryType(body.entryType)
          : typeof body.userId === 'string'
            ? 'user_id'
            : typeof body.email === 'string'
              ? 'email'
              : typeof body.deptId === 'string'
                ? 'dept_id'
                : null;
      const rawValue =
        typeof body.entryValue === 'string'
          ? body.entryValue
          : entryType === 'user_id' && typeof body.userId === 'string'
            ? body.userId
            : entryType === 'email' && typeof body.email === 'string'
              ? body.email
              : entryType === 'dept_id' && typeof body.deptId === 'string'
                ? body.deptId
                : '';
      const entryValue = rawValue.trim();

      if (!entryType || !entryValue) {
        sendError(
          res,
          400,
          'INVALID_PERMISSIONS_CONFIG',
          'Allowlist entry requires valid entryType ("user_id" | "email" | "dept_id") and non-empty entryValue',
        );
        return true;
      }

      const { config: metaConfig } = await loadEffectivePermissionsMetadata();
      const saved = await controlPlaneStore.upsertLoginAllowlistEntry({
        domainId: domainExtension.domainId,
        entryType,
        entryValue,
        actorUserId: authed.session.user.userId,
        reason: 'PERMISSIONS_ALLOWLIST_ENTRY_UPSERTED',
        initialConfigIfMissing: metaConfig,
      });
      sessionStore.setPolicyRevision?.(saved.epochState.policyRevision);
      await sessionBridge?.flush();
      clearPrunedSliceCache();

      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        targetUserId: saved.entry.entryType === 'user_id' ? saved.entry.entryValue : null,
        eventAction: 'PERMISSIONS_ALLOWLIST_ENTRY_UPSERTED',
        channel: 'ADMIN_API',
        resourceKind: 'permissions_policy',
        permHash: authed.session.permHash,
        decision: 'ALLOW',
        detail: {
          domainId: domainExtension.domainId,
          entryType: saved.entry.entryType,
          entryValue: saved.entry.entryValue,
          created: saved.created,
          policyRevision: saved.epochState.policyRevision,
        },
      });

      const payload: AdminLoginAllowlistEntryMutationResponse = {
        ok: true,
        policyRevision: saved.epochState.policyRevision,
        entry: {
          entryType: saved.entry.entryType,
          entryValue: saved.entry.entryValue,
          createdBy: saved.entry.createdBy,
          createdAt: saved.entry.createdAt,
        },
        created: saved.created,
      };
      sendJson(res, saved.created ? 201 : 200, payload);
      return true;
    }

    if (method === 'DELETE') {
      const authed = await requireAdmin(req, res, 'permissions_policy');
      if (!authed) {
        return true;
      }
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
        requireOriginOrReferer: authed.authMethod !== 'bearer',
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return true;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid JSON request body');
        return true;
      }

      const entryType =
        body.entryType !== undefined
          ? parseAllowlistEntryType(body.entryType)
          : typeof body.userId === 'string'
            ? 'user_id'
            : typeof body.email === 'string'
              ? 'email'
              : typeof body.deptId === 'string'
                ? 'dept_id'
                : null;
      const rawValue =
        typeof body.entryValue === 'string'
          ? body.entryValue
          : entryType === 'user_id' && typeof body.userId === 'string'
            ? body.userId
            : entryType === 'email' && typeof body.email === 'string'
              ? body.email
              : entryType === 'dept_id' && typeof body.deptId === 'string'
                ? body.deptId
                : '';
      const entryValue = rawValue.trim();
      if (!entryType || !entryValue) {
        sendError(
          res,
          400,
          'INVALID_PERMISSIONS_CONFIG',
          'Delete allowlist entry requires valid entryType and non-empty entryValue',
        );
        return true;
      }

      const protectedAdmins = collectProtectedAdmins(authed.session.user);
      const isProtectedSuperAdmin = buildProtectedSuperAdminPredicate(protectedAdmins);
      const resolvedAliases =
        entryType === 'user_id'
          ? resolveUserAliasEquivalenceGroup(
              entryValue,
              orgStore,
              domainExtension.directoryFixtures?.users,
            ).aliases
          : undefined;
      if (
        isAllowlistEntryPinnedToProtectedAdmin({
          entryType,
          entryValue,
          protectedAdmins,
          isProtectedSuperAdmin,
          actorUserId: authed.session.user.userId,
          actorEmail: authed.session.user.email,
          resolvedAliases,
        })
      ) {
        await auditLogger.logEvent({
          actorUserId: authed.session.user.userId,
          targetUserId: entryType === 'user_id' ? entryValue : null,
          eventAction: 'PERMISSIONS_ALLOWLIST_ENTRY_DELETE_DENIED',
          channel: 'ADMIN_API',
          resourceKind: 'permissions_policy',
          permHash: authed.session.permHash,
          decision: 'DENY',
          detail: {
            domainId: domainExtension.domainId,
            entryType,
            entryValue,
            reason: 'super_admin_allowlist_pinned',
          },
        });
        sendError(
          res,
          400,
          'SUPER_ADMIN_ALLOWLIST_PINNED',
          'Protected superadmin cannot be removed from login allowlist',
        );
        return true;
      }

      const { config: metaConfig } = await loadEffectivePermissionsMetadata();
      const removed = await controlPlaneStore.deleteLoginAllowlistEntry({
        domainId: domainExtension.domainId,
        entryType,
        entryValue,
        actorUserId: authed.session.user.userId,
        reason: 'PERMISSIONS_ALLOWLIST_ENTRY_DELETED',
        initialConfigIfMissing: metaConfig,
      });
      sessionStore.setPolicyRevision?.(removed.epochState.policyRevision);
      await sessionBridge?.flush();
      clearPrunedSliceCache();

      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        targetUserId: removed.entryType === 'user_id' ? removed.entryValue : null,
        eventAction: 'PERMISSIONS_ALLOWLIST_ENTRY_DELETED',
        channel: 'ADMIN_API',
        resourceKind: 'permissions_policy',
        permHash: authed.session.permHash,
        decision: 'ALLOW',
        detail: {
          domainId: domainExtension.domainId,
          entryType: removed.entryType,
          entryValue: removed.entryValue,
          deleted: removed.deleted,
          policyRevision: removed.epochState.policyRevision,
        },
      });

      const payload: AdminLoginAllowlistEntryDeleteResponse = {
        ok: true,
        policyRevision: removed.epochState.policyRevision,
        entryType: removed.entryType,
        entryValue: removed.entryValue,
        deleted: removed.deleted,
      };
      sendJson(res, 200, payload);
      return true;
    }

    return false;
  }

  // 3. Single-entry login allowlist item endpoints:
  //    PUT / DELETE /api/permissions/allowlist/:entryValue
  //    PUT / DELETE /api/admin/permissions/allowlist/:entryValue
  const rawAllowlistSegment = matchAllowlistEntryPath(routePathForParamMatch);
  if (rawAllowlistSegment !== null && (method === 'PUT' || method === 'DELETE')) {
    const authed = await requireAdmin(req, res, 'permissions_policy');
    if (!authed) {
      return true;
    }
    const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
      cookieSecure: authConfig.cookieSecure,
      requireOriginOrReferer: authed.authMethod !== 'bearer',
    });
    if (!originCheck.ok) {
      sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
      return true;
    }

    let entryValue: string;
    try {
      entryValue = decodeURIComponent(rawAllowlistSegment).trim();
    } catch {
      sendError(res, 400, 'INVALID_PERMISSIONS_CONFIG', 'Invalid allowlist entry encoding');
      return true;
    }
    if (!entryValue || /[\u0000-\u001f\u007f]/.test(entryValue)) {
      sendError(
        res,
        400,
        'INVALID_PERMISSIONS_CONFIG',
        'Allowlist entry value must be non-empty and free of control characters',
      );
      return true;
    }

    const rawEntryType = parsedUrl.searchParams.get('entryType');
    const entryType: LoginAllowlistEntryType | null =
      rawEntryType !== null && rawEntryType.trim().length > 0
        ? parseAllowlistEntryType(rawEntryType)
        : 'user_id';
    if (!entryType) {
      sendError(
        res,
        400,
        'INVALID_PERMISSIONS_CONFIG',
        'entryType must be one of: user_id, email, dept_id',
      );
      return true;
    }

    if (method === 'PUT') {
      const { config: metaConfig } = await loadEffectivePermissionsMetadata();
      const saved = await controlPlaneStore.upsertLoginAllowlistEntry({
        domainId: domainExtension.domainId,
        entryType,
        entryValue,
        actorUserId: authed.session.user.userId,
        reason: 'PERMISSIONS_ALLOWLIST_ENTRY_UPSERTED',
        initialConfigIfMissing: metaConfig,
      });
      sessionStore.setPolicyRevision?.(saved.epochState.policyRevision);
      await sessionBridge?.flush();
      clearPrunedSliceCache();

      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        targetUserId: saved.entry.entryType === 'user_id' ? saved.entry.entryValue : null,
        eventAction: 'PERMISSIONS_ALLOWLIST_ENTRY_UPSERTED',
        channel: 'ADMIN_API',
        resourceKind: 'permissions_policy',
        permHash: authed.session.permHash,
        decision: 'ALLOW',
        detail: {
          domainId: domainExtension.domainId,
          entryType: saved.entry.entryType,
          entryValue: saved.entry.entryValue,
          created: saved.created,
          policyRevision: saved.epochState.policyRevision,
        },
      });

      const payload: AdminLoginAllowlistEntryMutationResponse = {
        ok: true,
        policyRevision: saved.epochState.policyRevision,
        entry: {
          entryType: saved.entry.entryType,
          entryValue: saved.entry.entryValue,
          createdBy: saved.entry.createdBy,
          createdAt: saved.entry.createdAt,
        },
        created: saved.created,
      };
      sendJson(res, 200, payload);
      return true;
    }

    // DELETE /api/permissions/allowlist/:entryValue
    const protectedAdmins = collectProtectedAdmins(authed.session.user);
    const isProtectedSuperAdmin = buildProtectedSuperAdminPredicate(protectedAdmins);
    const resolvedAliases =
      entryType === 'user_id'
        ? resolveUserAliasEquivalenceGroup(
            entryValue,
            orgStore,
            domainExtension.directoryFixtures?.users,
          ).aliases
        : undefined;
    if (
      isAllowlistEntryPinnedToProtectedAdmin({
        entryType,
        entryValue,
        protectedAdmins,
        isProtectedSuperAdmin,
        actorUserId: authed.session.user.userId,
        actorEmail: authed.session.user.email,
        resolvedAliases,
      })
    ) {
      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        targetUserId: entryType === 'user_id' ? entryValue : null,
        eventAction: 'PERMISSIONS_ALLOWLIST_ENTRY_DELETE_DENIED',
        channel: 'ADMIN_API',
        resourceKind: 'permissions_policy',
        permHash: authed.session.permHash,
        decision: 'DENY',
        detail: {
          domainId: domainExtension.domainId,
          entryType,
          entryValue,
          reason: 'super_admin_allowlist_pinned',
        },
      });
      sendError(
        res,
        400,
        'SUPER_ADMIN_ALLOWLIST_PINNED',
        'Protected superadmin cannot be removed from login allowlist',
      );
      return true;
    }

    const { config: metaConfig } = await loadEffectivePermissionsMetadata();
    const removed = await controlPlaneStore.deleteLoginAllowlistEntry({
      domainId: domainExtension.domainId,
      entryType,
      entryValue,
      actorUserId: authed.session.user.userId,
      reason: 'PERMISSIONS_ALLOWLIST_ENTRY_DELETED',
      initialConfigIfMissing: metaConfig,
    });
    sessionStore.setPolicyRevision?.(removed.epochState.policyRevision);
    await sessionBridge?.flush();
    clearPrunedSliceCache();

    await auditLogger.logEvent({
      actorUserId: authed.session.user.userId,
      targetUserId: removed.entryType === 'user_id' ? removed.entryValue : null,
      eventAction: 'PERMISSIONS_ALLOWLIST_ENTRY_DELETED',
      channel: 'ADMIN_API',
      resourceKind: 'permissions_policy',
      permHash: authed.session.permHash,
      decision: 'ALLOW',
      detail: {
        domainId: domainExtension.domainId,
        entryType: removed.entryType,
        entryValue: removed.entryValue,
        deleted: removed.deleted,
        policyRevision: removed.epochState.policyRevision,
      },
    });

    const payload: AdminLoginAllowlistEntryDeleteResponse = {
      ok: true,
      policyRevision: removed.epochState.policyRevision,
      entryType: removed.entryType,
      entryValue: removed.entryValue,
      deleted: removed.deleted,
    };
    sendJson(res, 200, payload);
    return true;
  }

  return false;
}
