import { createRoute, OpenAPIHono } from '@hono/zod-openapi';
import {
  extractExternalIdentities,
  type DirectoryUserItem,
  type OrgChangeEvent,
  type OrgReconcileRequest,
  type OrgUserNode,
} from '@local-bi/contracts';
import {
  ApiErrorEnvelopeSchema,
  DirectoryUsersQuerySchema,
  DirectoryUsersResponseSchema,
  OrgDirectoryResponseSchema,
  OrgReconcileRequestSchema,
  OrgReconcileResponseSchema,
  OrgReconciliationReportSchema,
  OrgSyncEventsRequestSchema,
  OrgSyncEventsResponseSchema,
} from '@local-bi/contracts/schemas';
import { z } from 'zod';
import { isGuestSession } from '../../../auth/guest-session.ts';
import { OrgSyncError, type DepartmentHierarchyNode } from '../../../org-sync/index.ts';
import {
  computeWeakEtag,
  isFeishuProvider,
  isMockProvider,
  matchesIfNoneMatch,
} from '../../http-helpers.ts';
import type { PlatformServerRuntime } from '../../runtime.ts';
import {
  buildDirectorySearchEntryFromOrgUser,
  collectDeptNamesForUser,
  matchesDepartmentFilter,
  matchesKeywordFilter,
  MAX_DIRECTORY_SEARCH_LIMIT,
  nonEmptyDirectoryString,
  resolveDirectoryUserIsSynthetic,
  slimDirectoryUserItem,
  slimOrgDirectorySnapshotForHttp,
  type DirectorySearchEntry,
} from '../../sanitizers.ts';
import { authz } from '../authz-middleware.ts';
import { enforceJsonBodyPolicy, setValidationErrorCode } from '../compression.ts';
import { formatZodErrorMessage, TypedHttpError } from '../typed-app.ts';
import type { TypedPlatformEnv } from '../types.ts';

const NON_ADMIN_DIRECTORY_MAX_LIMIT = 50;
const ETAG_VARY_HEADER = 'Cookie, Authorization, Accept-Encoding';
const PROTECTED_SECURITY: Array<Record<string, string[]>> = [
  { bearerAuth: [] },
  { cookieAuth: [] },
];

const OrgReconcileCircuitOpenResponseSchema = z.object({
  ok: z.literal(false),
  code: z.literal('ORG_SYNC_CIRCUIT_OPEN'),
  message: z.string(),
  report: OrgReconciliationReportSchema,
});

const listDirectoryUsersRoute = createRoute({
  method: 'get',
  path: '/api/directory/users',
  tags: ['Org Directory'],
  summary: 'Search active directory users',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_ADMIN_REQUEST'),
    authz({ kind: 'authenticated', allowGuest: true }),
  ],
  request: {
    query: DirectoryUsersQuerySchema,
  },
  responses: {
    200: {
      description: 'Directory user search results',
      content: { 'application/json': { schema: DirectoryUsersResponseSchema } },
    },
    304: {
      description: 'Not Modified',
    },
    400: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Forbidden or kill-switch active',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const getOrgDirectoryRoute = createRoute({
  method: 'get',
  path: '/api/org/directory',
  tags: ['Org Directory'],
  summary: 'Export slimmed organization directory snapshot (admin only)',
  security: PROTECTED_SECURITY,
  middleware: [authz({ kind: 'admin', resourceKind: 'org_directory' })],
  responses: {
    200: {
      description: 'Organization directory snapshot',
      content: { 'application/json': { schema: OrgDirectoryResponseSchema } },
    },
    304: {
      description: 'Not Modified',
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const reconcileOrgDirectoryRoute = createRoute({
  method: 'post',
  path: '/api/org/sync/reconcile',
  tags: ['Org Directory'],
  summary: 'Run full organization directory reconciliation (admin only)',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_ORG_SYNC_EVENT'),
    authz({ kind: 'admin', resourceKind: 'org_directory' }),
    enforceJsonBodyPolicy({ errorCode: 'INVALID_ORG_SYNC_EVENT', allowEmpty: true }),
  ],
  request: {
    body: {
      required: false,
      content: { 'application/json': { schema: OrgReconcileRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Reconciliation report',
      content: { 'application/json': { schema: OrgReconcileResponseSchema } },
    },
    400: {
      description: 'Invalid reconcile request parameters',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Admin role required or CSRF rejected',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    409: {
      description: 'Organization sync circuit breaker tripped',
      content: { 'application/json': { schema: OrgReconcileCircuitOpenResponseSchema } },
    },
    503: {
      description: 'Organization sync unavailable',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const applyOrgSyncEventsRoute = createRoute({
  method: 'post',
  path: '/api/org/sync/events',
  tags: ['Org Directory'],
  summary: 'Apply incremental organization directory change events (admin only)',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_ORG_SYNC_EVENT'),
    authz({ kind: 'admin', resourceKind: 'org_directory' }),
    enforceJsonBodyPolicy({ errorCode: 'INVALID_ORG_SYNC_EVENT' }),
  ],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: OrgSyncEventsRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Event application receipts',
      content: { 'application/json': { schema: OrgSyncEventsResponseSchema } },
    },
    400: {
      description: 'Invalid org sync events payload',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Admin role required or CSRF rejected',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: 'Organization sync unavailable',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

export function createOrgDirectoryTypedRoutes(rt: PlatformServerRuntime) {
  const {
    domainExtension,
    nowMs,
    sessionBridge,
    provider,
    activeProviderId,
    orgStore,
    orgBridge,
    orgSyncService,
    clearPrunedSliceCache,
    resolveIdentityWithRbacAdmin,
  } = rt;

  return new OpenAPIHono<TypedPlatformEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        const code = c.get('validationErrorCode') ?? 'INVALID_ORG_SYNC_EVENT';
        return c.json(
          {
            ok: false as const,
            code,
            message: formatZodErrorMessage(result.error),
          },
          400,
          {
            'Cache-Control': 'no-store',
            Vary: 'Cookie, Authorization',
          },
        );
      }
      return undefined;
    },
  })
    .openapi(listDirectoryUsersRoute, async (c) => {
      const session = c.get('session')!;
      const epochState = c.get('epochState');

      if (epochState?.killSwitchActive) {
        throw new TypedHttpError(
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active',
          { action: 'PURGE_LOCAL_CACHE' },
        );
      }

      const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(session.user);
      if (!effectiveIdentity.allowed) {
        throw new TypedHttpError(
          403,
          'FORBIDDEN',
          'User account is inactive in organization directory',
        );
      }

      const rbacCaller = await resolveIdentityWithRbacAdmin(effectiveIdentity.identity);
      const isDirectoryAdmin = rbacCaller.isAdmin;

      const query = c.req.valid('query');
      const queryKeyword = nonEmptyDirectoryString(query.q ?? null)?.toLowerCase();
      const filterDepartmentId = nonEmptyDirectoryString(query.departmentId ?? null);

      let parsedLimit: number | undefined;
      if (query.limit !== undefined) {
        const maxAllowedLimit = isDirectoryAdmin
          ? MAX_DIRECTORY_SEARCH_LIMIT
          : NON_ADMIN_DIRECTORY_MAX_LIMIT;
        parsedLimit = Math.min(maxAllowedLimit, query.limit);
      } else if (!isDirectoryAdmin) {
        parsedLimit = NON_ADMIN_DIRECTORY_MAX_LIMIT;
      }

      const searchEntries: DirectorySearchEntry[] = [];
      let activeDeptMap = new Map<string, DepartmentHierarchyNode>();
      const isGuest = isGuestSession(session);
      const isSyntheticSession = Boolean(session.user.isSynthetic);
      const isolateToSyntheticFixtures =
        isGuest ||
        ((activeProviderId === 'feishu' || !isMockProvider(provider)) && isSyntheticSession);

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

        if (
          !resolved &&
          isFeishuProvider(provider) &&
          typeof provider.getOrgTreeMemberIndex === 'function'
        ) {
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
        queryKeyword !== undefined || filterDepartmentId !== undefined || query.limit !== undefined;
      const total = filtered.length;
      const slicedEntries = parsedLimit !== undefined ? filtered.slice(0, parsedLimit) : filtered;
      const users = slicedEntries.map((entry) =>
        slimDirectoryUserItem(entry.item, { includeSensitiveIdentifiers: isDirectoryAdmin }),
      );
      const isTruncatedForNonAdmin = !isDirectoryAdmin && total > users.length;

      const etag = computeWeakEtag(
        JSON.stringify({
          endpoint: 'directory_users',
          userId: session.user.userId,
          isDirectoryAdmin,
          policyRevision: epochState?.policyRevision ?? 1,
          securityEpoch: session.securityEpoch,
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

      if (matchesIfNoneMatch(c.req.header('if-none-match'), etag)) {
        return c.body(null, 304, {
          ETag: etag,
          'Cache-Control': 'private, no-store',
          Vary: ETAG_VARY_HEADER,
        });
      }

      return c.json(
        {
          ok: true as const,
          providerId: activeProviderId,
          generatedAt: new Date(nowMs()).toISOString(),
          users,
          ...(hasQueryParams
            ? { total: isDirectoryAdmin ? total : users.length, hasMore: total > users.length }
            : isTruncatedForNonAdmin
              ? { hasMore: true }
              : {}),
        } as any,
        200,
        {
          ETag: etag,
          'Cache-Control': 'private, no-store',
          Vary: ETAG_VARY_HEADER,
        },
      );
    })
    .openapi(getOrgDirectoryRoute, (c) => {
      const session = c.get('session')!;
      const epochState = c.get('epochState');

      const rawSnapshot = orgStore.exportSnapshot(provider.providerId, nowMs());
      const slimSnapshot = slimOrgDirectorySnapshotForHttp(rawSnapshot);
      const etag = computeWeakEtag(
        JSON.stringify({
          endpoint: 'org_directory',
          userId: session.user.userId,
          policyRevision: epochState?.policyRevision ?? 1,
          securityEpoch: session.securityEpoch,
          providerId: slimSnapshot.providerId,
          cursor: slimSnapshot.cursor,
          departments: slimSnapshot.departments,
          users: slimSnapshot.users,
        }),
      );

      if (matchesIfNoneMatch(c.req.header('if-none-match'), etag)) {
        return c.body(null, 304, {
          ETag: etag,
          'Cache-Control': 'private, no-store',
          Vary: ETAG_VARY_HEADER,
        });
      }

      return c.json(
        { ok: true as const, snapshot: slimSnapshot } as any,
        200,
        {
          ETag: etag,
          'Cache-Control': 'private, no-store',
          Vary: ETAG_VARY_HEADER,
        },
      );
    })
    .openapi(reconcileOrgDirectoryRoute, async (c) => {
      const body = c.req.valid('json') ?? {};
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
          return c.json(
            {
              ok: false as const,
              code: 'ORG_SYNC_CIRCUIT_OPEN' as const,
              message:
                'Organization sync circuit breaker tripped due to excessive pending deactivations',
              report,
            } as any,
            409,
            { 'Cache-Control': 'no-store' },
          );
        }
        await Promise.all([sessionBridge?.flush(), orgBridge?.flush()]);
        clearPrunedSliceCache();
        return c.json(
          { ok: true as const, report } as any,
          200,
          { 'Cache-Control': 'no-store' },
        );
      } catch (error) {
        if (error instanceof OrgSyncError) {
          const statusCode =
            error.code === 'INVALID_ORG_SYNC_EVENT'
              ? 400
              : error.code === 'ORG_SYNC_CIRCUIT_OPEN'
                ? 409
                : 503;
          throw new TypedHttpError(statusCode, error.code, error.message);
        }
        throw new TypedHttpError(
          503,
          'ORG_SYNC_UNAVAILABLE',
          'Organization directory reconciliation failed',
        );
      }
    })
    .openapi(applyOrgSyncEventsRoute, async (c) => {
      const body = c.req.valid('json');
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
        return c.json(
          {
            ok: true as const,
            receipts,
            departmentCount,
            activeUserCount,
            inactiveUserCount,
          } as any,
          200,
          { 'Cache-Control': 'no-store' },
        );
      } catch (error) {
        if (error instanceof OrgSyncError) {
          const statusCode = error.code === 'INVALID_ORG_SYNC_EVENT' ? 400 : 503;
          throw new TypedHttpError(statusCode, error.code, error.message);
        }
        throw new TypedHttpError(
          503,
          'ORG_SYNC_UNAVAILABLE',
          'Failed to apply organization sync events',
        );
      }
    });
}
