import {
  extractExternalIdentities,
  DirectoryUserItem,
  DirectoryUsersResponse,
  OrgChangeEvent,
  OrgDirectoryResponse,
  OrgReconcileRequest,
  OrgReconcileResponse,
  OrgSyncEventsResponse,
  OrgUserNode,
} from '@local-bi/contracts';

import {
  isGuestSession,
} from '../../auth/guest-session.ts';

import {
  verifySameOriginPost,
} from '../../auth/middleware.ts';

import {
  OrgSyncError,
  type DepartmentHierarchyNode,
} from '../../org-sync/index.ts';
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
  buildDirectorySearchEntryFromOrgUser,
  matchesDepartmentFilter,
  matchesKeywordFilter,
  MAX_DIRECTORY_SEARCH_LIMIT,
  nonEmptyDirectoryString,
  slimDirectoryUserItem,
  slimOrgDirectorySnapshotForHttp,
  type DirectorySearchEntry,
  collectDeptNamesForUser,
  resolveDirectoryUserIsSynthetic,
} from '../sanitizers.ts';
import type { PlatformRouteRequest } from './types.ts';

const NON_ADMIN_DIRECTORY_MAX_LIMIT = 50;

export async function handleOrgDirectoryRoutes(input: PlatformRouteRequest): Promise<boolean> {
  const { rt, req, res, method, path, parsedUrl } = input;
  const {
    domainExtension,
    authConfig,
    nowMs,
    sessionBridge,
    provider,
    activeProviderId,
    orgStore,
    orgBridge,
    orgSyncService,
    clearPrunedSliceCache,
    requireAuth,
    requireAdmin,
    resolveIdentityWithRbacAdmin,
  } = rt;

  let fellThrough = false;
  const dispatch = async (): Promise<void> => {
    if (method === 'GET' && path === '/api/directory/users') {
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }

      if (authed.epochState.killSwitchActive) {
        sendError(
          res,
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active',
          'PURGE_LOCAL_CACHE',
        );
        return;
      }

      const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(authed.session.user);
      if (!effectiveIdentity.allowed) {
        sendError(res, 403, 'FORBIDDEN', 'User account is inactive in organization directory');
        return;
      }

      const rbacCaller = await resolveIdentityWithRbacAdmin(effectiveIdentity.identity);
      const isDirectoryAdmin = rbacCaller.isAdmin;

      const rawQuery = parsedUrl.searchParams.get('q');
      const queryKeyword = nonEmptyDirectoryString(rawQuery)?.toLowerCase();
      const rawDepartmentId = parsedUrl.searchParams.get('departmentId');
      const filterDepartmentId = nonEmptyDirectoryString(rawDepartmentId);
      const rawLimit = parsedUrl.searchParams.get('limit');
      let parsedLimit: number | undefined;
      if (rawLimit !== null && rawLimit.trim() !== '') {
        const trimmedLimit = rawLimit.trim();
        const numericLimit = /^\d+$/.test(trimmedLimit) ? Number(trimmedLimit) : Number.NaN;
        if (!Number.isInteger(numericLimit) || numericLimit < 1) {
          sendError(res, 400, 'INVALID_ADMIN_REQUEST', 'limit must be a positive integer');
          return;
        }
        const maxAllowedLimit = isDirectoryAdmin
          ? MAX_DIRECTORY_SEARCH_LIMIT
          : NON_ADMIN_DIRECTORY_MAX_LIMIT;
        parsedLimit = Math.min(maxAllowedLimit, numericLimit);
      } else if (!isDirectoryAdmin) {
        // Prevent unbounded full-company roster dumps by non-admin callers.
        parsedLimit = NON_ADMIN_DIRECTORY_MAX_LIMIT;
      }

      const searchEntries: DirectorySearchEntry[] = [];
      let activeDeptMap = new Map<string, DepartmentHierarchyNode>();
      const isGuest = isGuestSession(authed.session);
      const isSyntheticSession = Boolean(authed.session.user.isSynthetic);
      const isolateToSyntheticFixtures =
        isGuest || ((activeProviderId === 'feishu' || !isMockProvider(provider)) && isSyntheticSession);

      if (isolateToSyntheticFixtures) {
        const deptMap = new Map<string, DepartmentHierarchyNode>();
        for (const dept of domainExtension.directoryFixtures?.departments ?? []) {
          if (dept.isDeleted) {
            deptMap.delete(dept.deptId);
          } else {
            deptMap.set(dept.deptId, dept);
          }
        }
        activeDeptMap = deptMap;
        const fixtureUsers = new Map<
          string,
          OrgUserNode & {
            readonly ancestorDeptIds?: readonly string[];
            readonly deptIds?: readonly string[];
            readonly isSynthetic?: boolean;
          }
        >();
        for (const user of domainExtension.directoryFixtures?.users ?? []) {
          fixtureUsers.set(user.userId, user);
        }
        for (const user of fixtureUsers.values()) {
          if (user.status !== 'active') {
            continue;
          }
          if (!resolveDirectoryUserIsSynthetic(user, true)) {
            continue;
          }
          searchEntries.push(buildDirectorySearchEntryFromOrgUser(user, deptMap, true, false));
        }
      } else if (activeProviderId === 'feishu') {
        const orgDeptMap = new Map<string, DepartmentHierarchyNode>();
        for (const dept of orgStore.listDepartments()) {
          if (!dept.isDeleted) {
            orgDeptMap.set(dept.deptId, dept);
          }
        }
        activeDeptMap = orgDeptMap;

        const orgUsers = orgStore.listUsers();
        const isOrgStoreReconciled = orgStore.getCursor() !== null && orgUsers.length > 0;
        let resolved = false;

        if (isOrgStoreReconciled) {
          resolved = true;
          for (const user of orgUsers) {
            if (user.status !== 'active') {
              continue;
            }
            searchEntries.push(buildDirectorySearchEntryFromOrgUser(user, orgDeptMap, false, true));
          }
        }

        if (!resolved && isFeishuProvider(provider) && typeof provider.getOrgTreeMemberIndex === 'function') {
          try {
            const index = await provider.getOrgTreeMemberIndex();
            if (index && index.size > 0) {
              resolved = true;
              const seenUserIds = new Set<string>();
              for (const entry of index.values()) {
                if (entry.status === 'inactive') {
                  continue;
                }
                const rawFallbackId = entry.unionId || entry.userId;
                const userId = entry.openId
                  ? `feishu:${entry.openId}`
                  : rawFallbackId
                    ? rawFallbackId.startsWith('feishu:')
                      ? rawFallbackId
                      : `feishu:${rawFallbackId}`
                    : undefined;
                if (!userId || seenUserIds.has(userId)) {
                  continue;
                }
                seenUserIds.add(userId);
                const deptIds =
                  entry.deptIds && entry.deptIds.length > 0
                    ? entry.deptIds
                    : [entry.primaryDeptId];
                const itemExternalIdentities = extractExternalIdentities({
                  userId,
                  externalProvider: 'feishu',
                  externalSubjectId: entry.openId ?? entry.unionId ?? entry.userId,
                  openId: entry.openId,
                  unionId: entry.unionId,
                  attributes: entry.userId ? { feishuUserId: entry.userId } : undefined,
                });
                const item: DirectoryUserItem = {
                  userId,
                  ...(itemExternalIdentities ? { externalIdentities: itemExternalIdentities } : {}),
                  ...(entry.openId ? { open_id: entry.openId } : {}),
                  ...(entry.unionId ? { union_id: entry.unionId } : {}),
                  name: entry.name ?? userId,
                  ...(entry.jobTitle ? { jobTitle: entry.jobTitle } : {}),
                  ...(entry.avatarUrl ? { avatarUrl: entry.avatarUrl } : {}),
                  primaryDeptId: entry.primaryDeptId,
                  deptIds,
                  ...(entry.primaryL1DeptId ? { l1DeptId: entry.primaryL1DeptId } : {}),
                  ...(entry.primaryL1DeptName ? { l1DeptName: entry.primaryL1DeptName } : {}),
                  ...(entry.primaryL2DeptId ? { l2DeptId: entry.primaryL2DeptId } : {}),
                  ...(entry.primaryL2DeptName ? { l2DeptName: entry.primaryL2DeptName } : {}),
                  departmentPath: entry.departmentPath,
                  isSynthetic: false,
                };
                searchEntries.push({
                  item,
                  ancestorDeptIds: entry.ancestorDeptIds,
                  deptNames: collectDeptNamesForUser(item, orgDeptMap),
                  ...(entry.email ? { searchEmail: entry.email } : {}),
                  ...(entry.mobile ? { searchMobile: entry.mobile } : {}),
                  ...(entry.enName ? { searchEnName: entry.enName } : {}),
                });
              }
            }
          } catch (err) {
            rt.logger.warn('directory_users_feishu_index_failed', {
              route: '/api/directory/users',
              fallback: 'orgStore',
              error: err,
            });
          }
        }

        if (!resolved) {
          for (const user of orgUsers) {
            if (user.status !== 'active') {
              continue;
            }
            searchEntries.push(buildDirectorySearchEntryFromOrgUser(user, orgDeptMap, false, true));
          }
        }
      } else if (activeProviderId === 'mock' || isMockProvider(provider)) {
        const deptMap = new Map<string, DepartmentHierarchyNode>();
        const userMap = new Map<
          string,
          OrgUserNode & {
            readonly ancestorDeptIds?: readonly string[];
            readonly deptIds?: readonly string[];
            readonly isSynthetic?: boolean;
          }
        >();

        if (typeof provider.syncDepartments === 'function') {
          try {
            const syncedDepts = await provider.syncDepartments();
            for (const dept of syncedDepts) {
              if (!dept.isDeleted) {
                deptMap.set(dept.deptId, dept);
              }
            }
          } catch (err) {
            rt.logger.warn('directory_users_sync_departments_failed', {
              route: '/api/directory/users',
              fallback: 'orgStore/fixtures',
              error: err,
            });
          }
        }
        for (const dept of orgStore.listDepartments()) {
          if (dept.isDeleted) {
            deptMap.delete(dept.deptId);
          } else {
            deptMap.set(dept.deptId, dept);
          }
        }
        for (const dept of domainExtension.directoryFixtures?.departments ?? []) {
          if (dept.isDeleted) {
            deptMap.delete(dept.deptId);
          } else {
            deptMap.set(dept.deptId, dept);
          }
        }
        activeDeptMap = deptMap;

        if (typeof provider.syncUsers === 'function') {
          try {
            const syncedUsers = await provider.syncUsers();
            for (const user of syncedUsers) {
              userMap.set(user.userId, user);
            }
          } catch (err) {
            rt.logger.warn('directory_users_sync_users_failed', {
              route: '/api/directory/users',
              fallback: 'orgStore/fixtures',
              error: err,
            });
          }
        }
        for (const user of orgStore.listUsers()) {
          if (isSyntheticSession && !resolveDirectoryUserIsSynthetic(user, true)) {
            continue;
          }
          userMap.set(user.userId, user);
        }
        for (const user of domainExtension.directoryFixtures?.users ?? []) {
          if (isSyntheticSession && !resolveDirectoryUserIsSynthetic(user, true)) {
            continue;
          }
          userMap.set(user.userId, user);
        }

        for (const user of userMap.values()) {
          if (user.status !== 'active') {
            continue;
          }
          const entry = buildDirectorySearchEntryFromOrgUser(user, deptMap, true, false);
          if (isSyntheticSession && !entry.item.isSynthetic) {
            continue;
          }
          searchEntries.push(entry);
        }
      } else {
        const deptMap = new Map<string, DepartmentHierarchyNode>();
        const userMap = new Map<
          string,
          OrgUserNode & {
            readonly ancestorDeptIds?: readonly string[];
            readonly deptIds?: readonly string[];
            readonly isSynthetic?: boolean;
          }
        >();

        if (typeof provider.syncDepartments === 'function') {
          try {
            const syncedDepts = await provider.syncDepartments();
            for (const dept of syncedDepts) {
              if (!dept.isDeleted) {
                deptMap.set(dept.deptId, dept);
              }
            }
          } catch (err) {
            rt.logger.warn('directory_users_sync_departments_failed', {
              route: '/api/directory/users',
              fallback: 'orgStore',
              error: err,
            });
          }
        }
        for (const dept of orgStore.listDepartments()) {
          if (dept.isDeleted) {
            deptMap.delete(dept.deptId);
          } else {
            deptMap.set(dept.deptId, dept);
          }
        }
        activeDeptMap = deptMap;

        if (typeof provider.syncUsers === 'function') {
          try {
            const syncedUsers = await provider.syncUsers();
            for (const user of syncedUsers) {
              userMap.set(user.userId, user);
            }
          } catch (err) {
            rt.logger.warn('directory_users_sync_users_failed', {
              route: '/api/directory/users',
              fallback: 'orgStore',
              error: err,
            });
          }
        }
        for (const user of orgStore.listUsers()) {
          userMap.set(user.userId, user);
        }

        for (const user of userMap.values()) {
          if (user.status !== 'active') {
            continue;
          }
          searchEntries.push(buildDirectorySearchEntryFromOrgUser(user, deptMap, false, false));
        }
      }

      let filtered = searchEntries;
      if (filterDepartmentId) {
        filtered = filtered.filter((entry) =>
          matchesDepartmentFilter(entry, filterDepartmentId, activeDeptMap),
        );
      }
      if (queryKeyword) {
        filtered = filtered.filter((entry) =>
          matchesKeywordFilter(entry, queryKeyword, { allowPiiSearch: isDirectoryAdmin }),
        );
      }

      const hasQueryParams =
        queryKeyword !== undefined || filterDepartmentId !== undefined || (rawLimit !== null && rawLimit.trim() !== '');
      const total = filtered.length;
      const slicedEntries = parsedLimit !== undefined ? filtered.slice(0, parsedLimit) : filtered;
      const users = slicedEntries.map((entry) =>
        slimDirectoryUserItem(entry.item, { includeSensitiveIdentifiers: isDirectoryAdmin }),
      );
      const isTruncatedForNonAdmin = !isDirectoryAdmin && total > users.length;

      const etag = computeWeakEtag(
        JSON.stringify({
          endpoint: 'directory_users',
          userId: authed.session.user.userId,
          isDirectoryAdmin,
          policyRevision: authed.epochState.policyRevision,
          securityEpoch: authed.session.securityEpoch,
          providerId: activeProviderId,
          isolateToSyntheticFixtures,
          cursor: orgStore.getCursor(),
          q: queryKeyword ?? '',
          departmentId: filterDepartmentId ?? '',
          limit: parsedLimit ?? null,
          total: isDirectoryAdmin ? total : users.length,
          hasMore: total > users.length,
          users,
        }),
      );
      const payload: DirectoryUsersResponse = {
        ok: true,
        providerId: activeProviderId,
        generatedAt: new Date(nowMs()).toISOString(),
        users,
        ...(hasQueryParams
          ? { total: isDirectoryAdmin ? total : users.length, hasMore: total > users.length }
          : isTruncatedForNonAdmin
            ? { hasMore: true }
            : {}),
      };
      sendJsonWithEtag(req, res, 200, payload, etag, { 'cache-control': 'private, no-store' });
      return;
    }

    if (method === 'GET' && path === '/api/org/directory') {
      const authed = await requireAdmin(req, res, 'org_directory');
      if (!authed) {
        return;
      }

      const rawSnapshot = orgStore.exportSnapshot(provider.providerId, nowMs());
      const slimSnapshot = slimOrgDirectorySnapshotForHttp(rawSnapshot);
      const etag = computeWeakEtag(
        JSON.stringify({
          endpoint: 'org_directory',
          userId: authed.session.user.userId,
          policyRevision: authed.epochState.policyRevision,
          securityEpoch: authed.session.securityEpoch,
          providerId: slimSnapshot.providerId,
          cursor: slimSnapshot.cursor,
          departments: slimSnapshot.departments,
          users: slimSnapshot.users,
        }),
      );
      const payload: OrgDirectoryResponse = {
        ok: true,
        snapshot: slimSnapshot,
      };
      sendJsonWithEtag(req, res, 200, payload, etag, { 'cache-control': 'private, no-store' });
      return;
    }

    if (method === 'POST' && path === '/api/org/sync/reconcile') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAdmin(req, res, 'org_directory');
      if (!authed) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_ORG_SYNC_EVENT', 'Invalid JSON request body');
        return;
      }

      if (
        (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') ||
        (body.forceCircuitOverride !== undefined && typeof body.forceCircuitOverride !== 'boolean') ||
        (body.maxDeactivationRatio !== undefined && typeof body.maxDeactivationRatio !== 'number') ||
        (body.minBaseline !== undefined && typeof body.minBaseline !== 'number')
      ) {
        sendError(res, 400, 'INVALID_ORG_SYNC_EVENT', 'Invalid reconcile request parameters');
        return;
      }

      const reconcileReq: OrgReconcileRequest = {
        ...(body.dryRun !== undefined ? { dryRun: body.dryRun } : {}),
        ...(body.forceCircuitOverride !== undefined
          ? { forceCircuitOverride: body.forceCircuitOverride }
          : {}),
        ...(body.maxDeactivationRatio !== undefined
          ? { maxDeactivationRatio: body.maxDeactivationRatio }
          : {}),
        ...(body.minBaseline !== undefined ? { minBaseline: body.minBaseline } : {}),
      };

      try {
        const report = await orgSyncService.reconcileFull(reconcileReq);
        if (report.circuitBreaker.tripped) {
          sendJson(res, 409, {
            ok: false,
            code: 'ORG_SYNC_CIRCUIT_OPEN',
            message: 'Organization sync circuit breaker tripped due to excessive pending deactivations',
            report,
          });
          return;
        }
        await Promise.all([sessionBridge?.flush(), orgBridge?.flush()]);
        clearPrunedSliceCache();
        const payload: OrgReconcileResponse = {
          ok: true,
          report,
        };
        sendJson(res, 200, payload);
      } catch (error) {
        if (error instanceof OrgSyncError) {
          const statusCode =
            error.code === 'INVALID_ORG_SYNC_EVENT'
              ? 400
              : error.code === 'ORG_SYNC_CIRCUIT_OPEN'
                ? 409
                : 503;
          sendError(res, statusCode, error.code, error.message);
          return;
        }
        sendError(res, 503, 'ORG_SYNC_UNAVAILABLE', 'Organization directory reconciliation failed');
      }
      return;
    }

    if (method === 'POST' && path === '/api/org/sync/events') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAdmin(req, res, 'org_directory');
      if (!authed) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_ORG_SYNC_EVENT', 'Invalid JSON request body');
        return;
      }

      if (!Array.isArray(body.events)) {
        sendError(res, 400, 'INVALID_ORG_SYNC_EVENT', 'Request body must include an events array');
        return;
      }

      try {
        const receipts =
          body.rawProviderEvents === true
            ? await orgSyncService.applyRawEvents(body.events)
            : await orgSyncService.applyEvents(body.events as readonly OrgChangeEvent[]);

        const users = orgStore.listUsers();
        let activeUserCount = 0;
        let inactiveUserCount = 0;
        for (const user of users) {
          if (user.status === 'active') {
            activeUserCount += 1;
          } else {
            inactiveUserCount += 1;
          }
        }
        const departmentCount = orgStore.listDepartments().filter((d) => !d.isDeleted).length;

        await Promise.all([sessionBridge?.flush(), orgBridge?.flush()]);
        clearPrunedSliceCache();
        const payload: OrgSyncEventsResponse = {
          ok: true,
          receipts,
          departmentCount,
          activeUserCount,
          inactiveUserCount,
        };
        sendJson(res, 200, payload);
      } catch (error) {
        if (error instanceof OrgSyncError) {
          const statusCode = error.code === 'INVALID_ORG_SYNC_EVENT' ? 400 : 503;
          sendError(res, statusCode, error.code, error.message);
          return;
        }
        sendError(res, 503, 'ORG_SYNC_UNAVAILABLE', 'Failed to apply organization sync events');
      }
      return;
    }
    fellThrough = true;
  };

  await dispatch();
  return !fellThrough || res.headersSent || res.writableEnded;
}
