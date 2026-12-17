import {
  DEFAULT_SAVED_VIEW_DOMAIN_ID,
  type SavedViewDeleteResponse,
  type SavedViewReorderResponse,
  type SavedViewsListResponse,
  type SavedViewUpsertResponse,
} from '@local-bi/contracts';

import {
  isGuestSession,
} from '../../auth/guest-session.ts';

import {
  verifySameOriginPost,
} from '../../auth/middleware.ts';

import {
  SavedViewNotFoundError,
  SavedViewOwnershipError,
} from '../../control-plane/index.ts';

import {
  readJsonBody,
  sendError,
  sendJson,
} from '../http-helpers.ts';
import {
  hasUnsafeSavedViewObjectKeys,
  isValidSavedViewId,
  isValidSavedViewScope,
  SAVED_VIEW_MAX_NAME_LENGTH,
  SAVED_VIEW_MAX_REORDER_IDS,
} from '../sanitizers.ts';
import type { PlatformRouteRequest } from './types.ts';

export async function handleSavedViewRoutes(input: PlatformRouteRequest): Promise<boolean> {
  const { rt, req, res, method, path, parsedUrl } = input;
  const {
    domainExtension,
    authConfig,
    controlPlaneStore,
    requireAuth,
  } = rt;

  let fellThrough = false;
  const dispatch = async (): Promise<void> => {
    if (method === 'GET' && path === '/api/saved-views') {
      res.setHeader('Vary', 'Cookie, Authorization');
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }
      if (isGuestSession(authed.session)) {
        sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const rawScope = parsedUrl.searchParams.get('scope');
      let scope: string | undefined;
      if (rawScope !== null) {
        const trimmedScope = rawScope.trim();
        if (!trimmedScope || !isValidSavedViewScope(trimmedScope)) {
          sendError(
            res,
            400,
            'INVALID_SAVED_VIEW_REQUEST',
            'Invalid saved view scope parameter',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
        scope = trimmedScope;
      }

      const rawDomainId = parsedUrl.searchParams.get('domainId');
      if (rawDomainId !== null) {
        const trimmedDomainId = rawDomainId.trim();
        if (!trimmedDomainId || trimmedDomainId !== domainExtension.domainId) {
          sendError(
            res,
            403,
            'FORBIDDEN',
            'Saved view domainId does not match the active server domain',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
      }

      const activeSavedViewDomainId = domainExtension.domainId;
      const domainViews = await controlPlaneStore.listSavedViews(
        authed.session.user.userId,
        scope,
        activeSavedViewDomainId,
      );
      let views = domainViews;
      if (activeSavedViewDomainId !== DEFAULT_SAVED_VIEW_DOMAIN_ID) {
        const legacyDefaultViews = await controlPlaneStore.listSavedViews(
          authed.session.user.userId,
          scope,
          DEFAULT_SAVED_VIEW_DOMAIN_ID,
        );
        if (legacyDefaultViews.length > 0) {
          const existingIds = new Set(domainViews.map((v) => v.id));
          const merged = [
            ...domainViews,
            ...legacyDefaultViews.filter((v) => !existingIds.has(v.id)),
          ].sort((a, b) => {
            if (a.orderIndex !== b.orderIndex) return a.orderIndex - b.orderIndex;
            const createdCmp = a.createdAt.localeCompare(b.createdAt);
            if (createdCmp !== 0) return createdCmp;
            return a.id.localeCompare(b.id);
          });
          views = merged;
        }
      }
      const payload: SavedViewsListResponse = {
        ok: true,
        views,
      };
      sendJson(res, 200, payload, {
        'cache-control': 'no-store',
        vary: 'Cookie, Authorization',
      });
      return;
    }

    if (method === 'PUT' && path === '/api/saved-views/reorder') {
      res.setHeader('Vary', 'Cookie, Authorization');
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }
      if (isGuestSession(authed.session)) {
        sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_SAVED_VIEW_REQUEST', 'Invalid request body', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const scope = typeof body.scope === 'string' ? body.scope.trim() : '';
      if (!scope || !isValidSavedViewScope(scope)) {
        sendError(res, 400, 'INVALID_SAVED_VIEW_REQUEST', 'Invalid saved view scope', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      if (
        !Array.isArray(body.orderedIds) ||
        body.orderedIds.length > SAVED_VIEW_MAX_REORDER_IDS
      ) {
        sendError(
          res,
          400,
          'INVALID_SAVED_VIEW_REQUEST',
          'orderedIds must be an array of view IDs',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
        return;
      }

      const seenIds = new Set<string>();
      const orderedIds: string[] = [];
      for (const item of body.orderedIds) {
        if (typeof item !== 'string') {
          sendError(
            res,
            400,
            'INVALID_SAVED_VIEW_REQUEST',
            'orderedIds entries must be strings',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
        const trimmed = item.trim();
        if (!trimmed || !isValidSavedViewId(trimmed) || seenIds.has(trimmed)) {
          sendError(
            res,
            400,
            'INVALID_SAVED_VIEW_REQUEST',
            'orderedIds contains an invalid or duplicate view ID',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
        seenIds.add(trimmed);
        orderedIds.push(trimmed);
      }

      if (body.domainId !== undefined) {
        const requestedDomainId = typeof body.domainId === 'string' ? body.domainId.trim() : '';
        if (!requestedDomainId || requestedDomainId !== domainExtension.domainId) {
          sendError(
            res,
            403,
            'FORBIDDEN',
            'Saved view domainId does not match the active server domain',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
      }

      try {
        const activeSavedViewDomainId = domainExtension.domainId;
        if (activeSavedViewDomainId !== DEFAULT_SAVED_VIEW_DOMAIN_ID) {
          const [existingDomainViews, legacyDefaultViews] = await Promise.all([
            controlPlaneStore.listSavedViews(
              authed.session.user.userId,
              scope,
              activeSavedViewDomainId,
            ),
            controlPlaneStore.listSavedViews(
              authed.session.user.userId,
              scope,
              DEFAULT_SAVED_VIEW_DOMAIN_ID,
            ),
          ]);
          const existingDomainIds = new Set(existingDomainViews.map((v) => v.id));
          for (const legacyCandidate of legacyDefaultViews) {
            if (existingDomainIds.has(legacyCandidate.id)) {
              continue;
            }
            // Copy-on-write ALL legacy views in (userId, scope) so partial orderedIds never drop unlisted legacy views.
            await controlPlaneStore.upsertSavedView({
              id: legacyCandidate.id,
              domainId: activeSavedViewDomainId,
              userId: legacyCandidate.userId,
              scope: legacyCandidate.scope,
              name: legacyCandidate.name,
              config: legacyCandidate.config,
              orderIndex: legacyCandidate.orderIndex,
            });
          }
        }
        const views = await controlPlaneStore.reorderSavedViews(
          authed.session.user.userId,
          scope,
          orderedIds,
          activeSavedViewDomainId,
        );
        const payload: SavedViewReorderResponse = {
          ok: true,
          scope,
          views,
        };
        sendJson(res, 200, payload, {
          'cache-control': 'no-store',
          vary: 'Cookie, Authorization',
        });
      } catch (err) {
        if (err instanceof SavedViewOwnershipError) {
          sendError(
            res,
            403,
            'FORBIDDEN',
            'Cannot reorder saved views owned by another user',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
        if (err instanceof SavedViewNotFoundError) {
          sendError(res, 404, 'SAVED_VIEW_NOT_FOUND', err.message, undefined, {
            vary: 'Cookie, Authorization',
          });
          return;
        }
        sendError(
          res,
          400,
          'INVALID_SAVED_VIEW_REQUEST',
          err instanceof Error ? err.message : 'Invalid reorder request',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
      }
      return;
    }

    if ((method === 'PUT' || method === 'DELETE') && path.startsWith('/api/saved-views/')) {
      res.setHeader('Vary', 'Cookie, Authorization');
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }
      if (isGuestSession(authed.session)) {
        sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const rawIdSegment = path.slice('/api/saved-views/'.length);
      if (!rawIdSegment || rawIdSegment.includes('/')) {
        sendError(res, 400, 'INVALID_SAVED_VIEW_REQUEST', 'Invalid saved view ID', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      let viewId: string;
      try {
        viewId = decodeURIComponent(rawIdSegment).trim();
      } catch {
        sendError(res, 400, 'INVALID_SAVED_VIEW_REQUEST', 'Malformed saved view ID', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      if (!viewId || !isValidSavedViewId(viewId)) {
        sendError(res, 400, 'INVALID_SAVED_VIEW_REQUEST', 'Invalid saved view ID', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      if (method === 'DELETE') {
        const rawDomainId = parsedUrl.searchParams.get('domainId');
        if (rawDomainId !== null) {
          const trimmedDomainId = rawDomainId.trim();
          if (!trimmedDomainId || trimmedDomainId !== domainExtension.domainId) {
            sendError(
              res,
              403,
              'FORBIDDEN',
              'Saved view domainId does not match the active server domain',
              undefined,
              { vary: 'Cookie, Authorization' },
            );
            return;
          }
        }
        const activeSavedViewDomainId = domainExtension.domainId;
        let result = await controlPlaneStore.deleteSavedView(
          authed.session.user.userId,
          viewId,
          activeSavedViewDomainId,
        );
        if (activeSavedViewDomainId !== DEFAULT_SAVED_VIEW_DOMAIN_ID) {
          if (result.deleted) {
            // Also remove same-user legacy 'default' row so CoW-promoted views cannot resurrect on next GET.
            await controlPlaneStore.deleteSavedView(
              authed.session.user.userId,
              viewId,
              DEFAULT_SAVED_VIEW_DOMAIN_ID,
            );
          } else if (result.reason === 'not_found') {
            result = await controlPlaneStore.deleteSavedView(
              authed.session.user.userId,
              viewId,
              DEFAULT_SAVED_VIEW_DOMAIN_ID,
            );
          }
        }
        if (!result.deleted) {
          if (result.reason === 'forbidden') {
            sendError(
              res,
              403,
              'FORBIDDEN',
              'Cannot delete another user saved view',
              undefined,
              { vary: 'Cookie, Authorization' },
            );
            return;
          }
          sendError(res, 404, 'SAVED_VIEW_NOT_FOUND', 'Saved view not found', undefined, {
            vary: 'Cookie, Authorization',
          });
          return;
        }
        const payload: SavedViewDeleteResponse = {
          ok: true,
          id: viewId,
        };
        sendJson(res, 200, payload, {
          'cache-control': 'no-store',
          vary: 'Cookie, Authorization',
        });
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_SAVED_VIEW_REQUEST', 'Invalid request body', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const scope = typeof body.scope === 'string' ? body.scope.trim() : '';
      if (!scope || !isValidSavedViewScope(scope)) {
        sendError(res, 400, 'INVALID_SAVED_VIEW_REQUEST', 'Invalid saved view scope', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > SAVED_VIEW_MAX_NAME_LENGTH) {
        sendError(
          res,
          400,
          'INVALID_SAVED_VIEW_REQUEST',
          'Saved view name must be a non-empty string up to 120 characters',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
        return;
      }

      if (
        body.config === null ||
        typeof body.config !== 'object' ||
        Array.isArray(body.config) ||
        hasUnsafeSavedViewObjectKeys(body.config)
      ) {
        sendError(
          res,
          400,
          'INVALID_SAVED_VIEW_REQUEST',
          'Saved view config must be a safe JSON object',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
        return;
      }

      let orderIndex: number | undefined;
      if (body.orderIndex !== undefined) {
        if (
          typeof body.orderIndex !== 'number' ||
          !Number.isInteger(body.orderIndex) ||
          body.orderIndex < 0 ||
          body.orderIndex > 1_000_000
        ) {
          sendError(
            res,
            400,
            'INVALID_SAVED_VIEW_REQUEST',
            'orderIndex must be a non-negative integer',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
        orderIndex = body.orderIndex;
      }

      if (body.domainId !== undefined) {
        const requestedDomainId = typeof body.domainId === 'string' ? body.domainId.trim() : '';
        if (!requestedDomainId || requestedDomainId !== domainExtension.domainId) {
          sendError(
            res,
            403,
            'FORBIDDEN',
            'Saved view domainId does not match the active server domain',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
      }

      try {
        const view = await controlPlaneStore.upsertSavedView({
          id: viewId,
          domainId: domainExtension.domainId,
          userId: authed.session.user.userId,
          scope,
          name,
          config: body.config as Record<string, unknown>,
          ...(orderIndex !== undefined ? { orderIndex } : {}),
        });
        const payload: SavedViewUpsertResponse = {
          ok: true,
          view,
        };
        sendJson(res, 200, payload, {
          'cache-control': 'no-store',
          vary: 'Cookie, Authorization',
        });
      } catch (err) {
        if (err instanceof SavedViewOwnershipError) {
          sendError(
            res,
            403,
            'FORBIDDEN',
            'Cannot overwrite another user saved view',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
        sendError(
          res,
          400,
          'INVALID_SAVED_VIEW_REQUEST',
          err instanceof Error ? err.message : 'Failed to save view',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
      }
      return;
    }
    fellThrough = true;
  };

  await dispatch();
  return !fellThrough || res.headersSent || res.writableEnded;
}
