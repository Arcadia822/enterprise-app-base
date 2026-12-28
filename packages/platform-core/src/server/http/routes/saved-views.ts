import { createRoute, OpenAPIHono } from '@hono/zod-openapi';
import { DEFAULT_SAVED_VIEW_DOMAIN_ID } from '@local-bi/contracts';
import {
  ApiErrorEnvelopeSchema,
  SavedViewDeleteQuerySchema,
  SavedViewDeleteResponseSchema,
  SavedViewIdParamsSchema,
  SavedViewListQuerySchema,
  SavedViewReorderRequestSchema,
  SavedViewReorderResponseSchema,
  SavedViewsListResponseSchema,
  SavedViewUpsertResponseSchema,
  UpsertSavedViewBodySchema,
} from '@local-bi/contracts/schemas';
import {
  SavedViewNotFoundError,
  SavedViewOwnershipError,
} from '../../../control-plane/index.ts';
import type { PlatformServerRuntime } from '../../runtime.ts';
import { hasUnsafeSavedViewObjectKeys } from '../../sanitizers.ts';
import { authz } from '../authz-middleware.ts';
import { enforceJsonBodyPolicy, setValidationErrorCode } from '../compression.ts';
import { formatZodErrorMessage, TypedHttpError } from '../typed-app.ts';
import type { TypedPlatformEnv } from '../types.ts';

const PROTECTED_SECURITY: Array<Record<string, string[]>> = [
  { bearerAuth: [] },
  { cookieAuth: [] },
];

function assertSavedViewDomainMatches(
  requestedDomainId: string | undefined,
  activeDomainId: string,
): void {
  if (requestedDomainId === undefined) {
    return;
  }
  const trimmed = requestedDomainId.trim();
  if (!trimmed || trimmed !== activeDomainId) {
    throw new TypedHttpError(
      403,
      'FORBIDDEN',
      'Saved view domainId does not match the active server domain',
    );
  }
}

function assertNotKillSwitched(epochState: { readonly killSwitchActive?: boolean } | undefined): void {
  if (epochState?.killSwitchActive) {
    throw new TypedHttpError(
      403,
      'KILL_SWITCH_ACTIVE',
      'Emergency kill-switch is active',
      { action: 'PURGE_LOCAL_CACHE' },
    );
  }
}

const listSavedViewsRoute = createRoute({
  method: 'get',
  path: '/api/saved-views',
  tags: ['Saved Views'],
  summary: 'List saved views for the authenticated user',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_SAVED_VIEW_REQUEST'),
    authz({ kind: 'authenticated', allowGuest: false }),
  ],
  request: {
    query: SavedViewListQuerySchema,
  },
  responses: {
    200: {
      description: 'List of saved views',
      content: { 'application/json': { schema: SavedViewsListResponseSchema } },
    },
    400: {
      description: 'Invalid request parameters',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Forbidden',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const reorderSavedViewsRoute = createRoute({
  method: 'put',
  path: '/api/saved-views/reorder',
  tags: ['Saved Views'],
  summary: 'Reorder saved views within a scope',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_SAVED_VIEW_REQUEST'),
    authz({ kind: 'authenticated', allowGuest: false }),
    enforceJsonBodyPolicy({ errorCode: 'INVALID_SAVED_VIEW_REQUEST' }),
  ],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: SavedViewReorderRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Reordered saved views',
      content: { 'application/json': { schema: SavedViewReorderResponseSchema } },
    },
    400: {
      description: 'Invalid reorder payload',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Forbidden or CSRF rejected',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    404: {
      description: 'Saved view not found',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const upsertSavedViewRoute = createRoute({
  method: 'put',
  path: '/api/saved-views/{id}',
  tags: ['Saved Views'],
  summary: 'Create or update a saved view',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_SAVED_VIEW_REQUEST'),
    authz({ kind: 'authenticated', allowGuest: false }),
    enforceJsonBodyPolicy({ errorCode: 'INVALID_SAVED_VIEW_REQUEST' }),
  ],
  request: {
    params: SavedViewIdParamsSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: UpsertSavedViewBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Upserted saved view',
      content: { 'application/json': { schema: SavedViewUpsertResponseSchema } },
    },
    400: {
      description: 'Invalid saved view payload',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Forbidden or ownership conflict',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const deleteSavedViewRoute = createRoute({
  method: 'delete',
  path: '/api/saved-views/{id}',
  tags: ['Saved Views'],
  summary: 'Delete a saved view',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_SAVED_VIEW_REQUEST'),
    authz({ kind: 'authenticated', allowGuest: false }),
  ],
  request: {
    params: SavedViewIdParamsSchema,
    query: SavedViewDeleteQuerySchema,
  },
  responses: {
    200: {
      description: 'Deleted saved view',
      content: { 'application/json': { schema: SavedViewDeleteResponseSchema } },
    },
    400: {
      description: 'Invalid saved view ID',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Forbidden or ownership conflict',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    404: {
      description: 'Saved view not found',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

export function createSavedViewsTypedRoutes(rt: PlatformServerRuntime) {
  const { domainExtension, controlPlaneStore } = rt;

  return new OpenAPIHono<TypedPlatformEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(
          {
            ok: false as const,
            code: 'INVALID_SAVED_VIEW_REQUEST' as const,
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
    .openapi(listSavedViewsRoute, async (c) => {
      assertNotKillSwitched(c.get('epochState'));
      const user = c.get('user')!;
      const query = c.req.valid('query');
      assertSavedViewDomainMatches(query.domainId, domainExtension.domainId);

      const activeSavedViewDomainId = domainExtension.domainId;
      const domainViews = await controlPlaneStore.listSavedViews(
        user.userId,
        query.scope,
        activeSavedViewDomainId,
      );
      let views = domainViews;
      if (activeSavedViewDomainId !== DEFAULT_SAVED_VIEW_DOMAIN_ID) {
        const legacyDefaultViews = await controlPlaneStore.listSavedViews(
          user.userId,
          query.scope,
          DEFAULT_SAVED_VIEW_DOMAIN_ID,
        );
        if (legacyDefaultViews.length > 0) {
          const existingIds = new Set(domainViews.map((v) => v.id));
          views = [
            ...domainViews,
            ...legacyDefaultViews.filter((v) => !existingIds.has(v.id)),
          ].sort((a, b) => {
            if (a.orderIndex !== b.orderIndex) return a.orderIndex - b.orderIndex;
            const createdCmp = a.createdAt.localeCompare(b.createdAt);
            if (createdCmp !== 0) return createdCmp;
            return a.id.localeCompare(b.id);
          });
        }
      }

      return c.json(
        { ok: true as const, views: [...views] },
        200,
        {
          'Cache-Control': 'no-store',
          Vary: 'Cookie, Authorization',
        },
      );
    })
    .openapi(reorderSavedViewsRoute, async (c) => {
      assertNotKillSwitched(c.get('epochState'));
      const user = c.get('user')!;
      const body = c.req.valid('json');
      assertSavedViewDomainMatches(body.domainId, domainExtension.domainId);

      try {
        const activeSavedViewDomainId = domainExtension.domainId;
        if (activeSavedViewDomainId !== DEFAULT_SAVED_VIEW_DOMAIN_ID) {
          const [existingDomainViews, legacyDefaultViews] = await Promise.all([
            controlPlaneStore.listSavedViews(user.userId, body.scope, activeSavedViewDomainId),
            controlPlaneStore.listSavedViews(
              user.userId,
              body.scope,
              DEFAULT_SAVED_VIEW_DOMAIN_ID,
            ),
          ]);
          const existingDomainIds = new Set(existingDomainViews.map((v) => v.id));
          for (const legacyCandidate of legacyDefaultViews) {
            if (existingDomainIds.has(legacyCandidate.id)) {
              continue;
            }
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
          user.userId,
          body.scope,
          body.orderedIds,
          activeSavedViewDomainId,
        );
        return c.json(
          { ok: true as const, scope: body.scope, views: [...views] },
          200,
          {
            'Cache-Control': 'no-store',
            Vary: 'Cookie, Authorization',
          },
        );
      } catch (err) {
        if (err instanceof SavedViewOwnershipError) {
          throw new TypedHttpError(
            403,
            'FORBIDDEN',
            'Cannot reorder saved views owned by another user',
          );
        }
        if (err instanceof SavedViewNotFoundError) {
          throw new TypedHttpError(404, 'SAVED_VIEW_NOT_FOUND', 'Saved view not found');
        }
        c.get('logger')?.error('saved_views_reorder_failed', {
          errorName: err instanceof Error ? err.name : 'UnknownError',
        });
        throw new TypedHttpError(
          503,
          'CONTROL_PLANE_UNAVAILABLE',
          'Failed to reorder saved views',
        );
      }
    })
    .openapi(upsertSavedViewRoute, async (c) => {
      assertNotKillSwitched(c.get('epochState'));
      const user = c.get('user')!;
      const { id: viewId } = c.req.valid('param');
      const body = c.req.valid('json');
      assertSavedViewDomainMatches(body.domainId, domainExtension.domainId);

      if (hasUnsafeSavedViewObjectKeys(body.config)) {
        throw new TypedHttpError(
          400,
          'INVALID_SAVED_VIEW_REQUEST',
          'Saved view config must be a safe JSON object',
        );
      }

      try {
        const view = await controlPlaneStore.upsertSavedView({
          id: viewId,
          domainId: domainExtension.domainId,
          userId: user.userId,
          scope: body.scope,
          name: body.name,
          config: body.config,
          ...(body.orderIndex !== undefined ? { orderIndex: body.orderIndex } : {}),
        });
        return c.json(
          { ok: true as const, view },
          200,
          {
            'Cache-Control': 'no-store',
            Vary: 'Cookie, Authorization',
          },
        );
      } catch (err) {
        if (err instanceof SavedViewOwnershipError) {
          throw new TypedHttpError(
            403,
            'FORBIDDEN',
            'Cannot overwrite another user saved view',
          );
        }
        c.get('logger')?.error('saved_views_upsert_failed', {
          errorName: err instanceof Error ? err.name : 'UnknownError',
        });
        throw new TypedHttpError(
          503,
          'CONTROL_PLANE_UNAVAILABLE',
          'Failed to persist saved view',
        );
      }
    })
    .openapi(deleteSavedViewRoute, async (c) => {
      assertNotKillSwitched(c.get('epochState'));
      const user = c.get('user')!;
      const { id: viewId } = c.req.valid('param');
      const query = c.req.valid('query');
      assertSavedViewDomainMatches(query.domainId, domainExtension.domainId);

      const activeSavedViewDomainId = domainExtension.domainId;
      let result = await controlPlaneStore.deleteSavedView(
        user.userId,
        viewId,
        activeSavedViewDomainId,
      );
      if (activeSavedViewDomainId !== DEFAULT_SAVED_VIEW_DOMAIN_ID) {
        if (result.deleted) {
          await controlPlaneStore.deleteSavedView(
            user.userId,
            viewId,
            DEFAULT_SAVED_VIEW_DOMAIN_ID,
          );
        } else if (result.reason === 'not_found') {
          result = await controlPlaneStore.deleteSavedView(
            user.userId,
            viewId,
            DEFAULT_SAVED_VIEW_DOMAIN_ID,
          );
        }
      }
      if (!result.deleted) {
        if (result.reason === 'forbidden') {
          throw new TypedHttpError(
            403,
            'FORBIDDEN',
            'Cannot delete another user saved view',
          );
        }
        throw new TypedHttpError(404, 'SAVED_VIEW_NOT_FOUND', 'Saved view not found');
      }

      return c.json(
        { ok: true as const, id: viewId },
        200,
        {
          'Cache-Control': 'no-store',
          Vary: 'Cookie, Authorization',
        },
      );
    });
}
