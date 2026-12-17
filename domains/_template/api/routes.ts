import type { DomainRouteRegistrationContext, DomainRouter } from '@local-bi/contracts';
import {
  applyTemplateRecordPatch,
  buildCandidateTemplateRecord,
  canAccessTemplateRecordByV3Rls,
  filterTemplateRecordsByV3Rls,
  resolveTripleStorageMode,
  TripleStoreConflictError,
  validateCreateTemplateRecordInput,
  validateUpdateTemplateRecordInput,
  type TemplateRecordStore,
} from './records-store.ts';

function normalizeQueryString(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createTemplateRouteRegistrar(
  store: TemplateRecordStore,
): (router: DomainRouter, ctx: DomainRouteRegistrationContext) => void {
  return (router, _regCtx) => {
    router.get(
      '/records',
      async (_req, _res, ctx) => {
        const allRows = await store.list(ctx.domainDb);
        const rlsRows = filterTemplateRecordsByV3Rls(allRows, {
          isAdmin: ctx.isAdmin,
          effectivePermissions: ctx.effectivePermissions,
        });

        const orgUnitFilter = normalizeQueryString(ctx.url.searchParams.get('org_unit'));
        const categoryFilter = normalizeQueryString(ctx.url.searchParams.get('category'))?.toUpperCase();
        const statusFilter = normalizeQueryString(ctx.url.searchParams.get('status'))?.toUpperCase();
        const searchQuery = normalizeQueryString(ctx.url.searchParams.get('q'))?.toLowerCase();
        const rawLimit = Number(ctx.url.searchParams.get('limit') ?? '200');
        const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 500) : 200;

        const filtered = rlsRows.filter((row) => {
          if (orgUnitFilter && row.org_unit !== orgUnitFilter && row.attribution_dept !== orgUnitFilter) {
            return false;
          }
          if (categoryFilter && row.category !== categoryFilter) {
            return false;
          }
          if (statusFilter && row.status !== statusFilter) {
            return false;
          }
          if (searchQuery) {
            const haystack = `${row.id} ${row.title} ${row.org_unit} ${row.category} ${row.status} ${row.owner_name}`.toLowerCase();
            if (!haystack.includes(searchQuery)) {
              return false;
            }
          }
          return true;
        });

        ctx.sendJson(200, {
          ok: true,
          domainId: ctx.domainId,
          records: filtered.slice(0, limit),
          totalCount: filtered.length,
          rlsApplied: !(ctx.isAdmin || ctx.effectivePermissions.isAdmin),
          storageMode: resolveTripleStorageMode(ctx.domainDb),
        });
      },
      {
        requiredDataSourceAction: { dataSourceKey: 'work_items', action: 'read' },
        auditAction: 'TEMPLATE_RECORD_LIST',
        resourceKind: 'work_item',
      },
    );

    router.get(
      '/records/:id/triples',
      async (_req, _res, ctx) => {
        const id = ctx.params.id ?? '';
        const result = await store.getTriplesById(id, ctx.domainDb);
        if (!result) {
          ctx.sendError(404, 'SLICE_NOT_FOUND', `Record "${id}" not found`);
          return;
        }
        if (
          !canAccessTemplateRecordByV3Rls(result.record, {
            isAdmin: ctx.isAdmin,
            effectivePermissions: ctx.effectivePermissions,
          })
        ) {
          ctx.sendError(403, 'FORBIDDEN', 'Record is outside your V3 RLS data scope');
          return;
        }
        ctx.sendJson(200, {
          ok: true,
          domainId: ctx.domainId,
          entityType: store.entityType,
          subjectId: id,
          version: result.version,
          triples: result.triples,
          storageMode: resolveTripleStorageMode(ctx.domainDb),
        });
      },
      {
        requiredDataSourceAction: { dataSourceKey: 'work_items', action: 'read' },
        auditAction: 'TEMPLATE_RECORD_TRIPLES_GET',
        resourceKind: 'work_item',
      },
    );

    router.get(
      '/records/:id',
      async (_req, _res, ctx) => {
        const id = ctx.params.id ?? '';
        const record = await store.getById(id, ctx.domainDb);
        if (!record) {
          ctx.sendError(404, 'SLICE_NOT_FOUND', `Record "${id}" not found`);
          return;
        }
        if (
          !canAccessTemplateRecordByV3Rls(record, {
            isAdmin: ctx.isAdmin,
            effectivePermissions: ctx.effectivePermissions,
          })
        ) {
          ctx.sendError(403, 'FORBIDDEN', 'Record is outside your V3 RLS data scope');
          return;
        }
        ctx.sendJson(200, {
          ok: true,
          domainId: ctx.domainId,
          record,
          storageMode: resolveTripleStorageMode(ctx.domainDb),
        });
      },
      {
        requiredDataSourceAction: { dataSourceKey: 'work_items', action: 'read' },
        auditAction: 'TEMPLATE_RECORD_GET',
        resourceKind: 'work_item',
      },
    );

    router.post(
      '/records',
      async (_req, _res, ctx) => {
        let body: Record<string, unknown>;
        try {
          body = await ctx.readJsonBody();
        } catch {
          ctx.sendError(400, 'INVALID_ADMIN_REQUEST', 'Invalid JSON request body');
          return;
        }
        const validated = validateCreateTemplateRecordInput(body);
        if (!validated.ok) {
          ctx.sendError(400, 'INVALID_ADMIN_REQUEST', validated.message);
          return;
        }

        const candidate = buildCandidateTemplateRecord('PENDING', validated.data, {
          userId: ctx.user.userId,
          displayName: ctx.user.displayName,
        });
        if (
          !canAccessTemplateRecordByV3Rls(candidate, {
            isAdmin: ctx.isAdmin,
            effectivePermissions: ctx.effectivePermissions,
          })
        ) {
          ctx.sendError(403, 'FORBIDDEN', 'Target record org_unit/scope violates V3 RLS policy');
          return;
        }

        const created = await store.create(
          validated.data,
          { userId: ctx.user.userId, displayName: ctx.user.displayName },
          ctx.domainDb,
        );
        ctx.sendJson(201, {
          ok: true,
          domainId: ctx.domainId,
          record: created,
          storageMode: resolveTripleStorageMode(ctx.domainDb),
        });
      },
      {
        requiredDataSourceAction: { dataSourceKey: 'work_items', action: 'create' },
        auditAction: 'TEMPLATE_RECORD_CREATE',
        resourceKind: 'work_item',
      },
    );

    router.patch(
      '/records/:id',
      async (_req, _res, ctx) => {
        const id = ctx.params.id ?? '';
        const existing = await store.getById(id, ctx.domainDb);
        if (!existing) {
          ctx.sendError(404, 'SLICE_NOT_FOUND', `Record "${id}" not found`);
          return;
        }
        if (
          !canAccessTemplateRecordByV3Rls(existing, {
            isAdmin: ctx.isAdmin,
            effectivePermissions: ctx.effectivePermissions,
          })
        ) {
          ctx.sendError(403, 'FORBIDDEN', 'Record is outside your V3 RLS data scope');
          return;
        }

        let body: Record<string, unknown>;
        try {
          body = await ctx.readJsonBody();
        } catch {
          ctx.sendError(400, 'INVALID_ADMIN_REQUEST', 'Invalid JSON request body');
          return;
        }
        const validated = validateUpdateTemplateRecordInput(body);
        if (!validated.ok) {
          ctx.sendError(400, 'INVALID_ADMIN_REQUEST', validated.message);
          return;
        }

        const candidateNext = applyTemplateRecordPatch(existing, validated.data, ctx.user.userId);
        if (
          !canAccessTemplateRecordByV3Rls(candidateNext, {
            isAdmin: ctx.isAdmin,
            effectivePermissions: ctx.effectivePermissions,
          })
        ) {
          ctx.sendError(403, 'FORBIDDEN', 'Updated record org_unit/scope violates V3 RLS policy');
          return;
        }

        try {
          const updated = await store.update(id, validated.data, { userId: ctx.user.userId }, ctx.domainDb);
          if (!updated) {
            ctx.sendError(404, 'SLICE_NOT_FOUND', `Record "${id}" not found`);
            return;
          }
          ctx.sendJson(200, {
            ok: true,
            domainId: ctx.domainId,
            record: updated,
            storageMode: resolveTripleStorageMode(ctx.domainDb),
          });
        } catch (err) {
          if (err instanceof TripleStoreConflictError) {
            ctx.sendJson(409, {
              ok: false,
              code: err.code,
              message: err.message,
              expectedVersion: err.expectedVersion,
              actualVersion: err.actualVersion,
            });
            return;
          }
          throw err;
        }
      },
      {
        requiredDataSourceAction: { dataSourceKey: 'work_items', action: 'update' },
        auditAction: 'TEMPLATE_RECORD_UPDATE',
        resourceKind: 'work_item',
      },
    );

    router.delete(
      '/records/:id',
      async (_req, _res, ctx) => {
        const id = ctx.params.id ?? '';
        const existing = await store.getById(id, ctx.domainDb);
        if (!existing) {
          ctx.sendError(404, 'SLICE_NOT_FOUND', `Record "${id}" not found`);
          return;
        }
        if (
          !canAccessTemplateRecordByV3Rls(existing, {
            isAdmin: ctx.isAdmin,
            effectivePermissions: ctx.effectivePermissions,
          })
        ) {
          ctx.sendError(403, 'FORBIDDEN', 'Record is outside your V3 RLS data scope');
          return;
        }

        let expectedVersion: number | undefined;
        if (ctx.url.searchParams.has('expected_version')) {
          const rawExpectedVer = normalizeQueryString(ctx.url.searchParams.get('expected_version'));
          const parsed = rawExpectedVer !== undefined ? Number(rawExpectedVer) : Number.NaN;
          if (!Number.isSafeInteger(parsed) || parsed < 1) {
            ctx.sendError(400, 'INVALID_ADMIN_REQUEST', 'expected_version must be a positive integer');
            return;
          }
          expectedVersion = parsed;
        }

        try {
          const deleted = await store.delete(
            id,
            ctx.domainDb,
            expectedVersion !== undefined ? { expectedVersion } : undefined,
          );
          if (!deleted) {
            ctx.sendError(404, 'SLICE_NOT_FOUND', `Record "${id}" not found`);
            return;
          }
          ctx.sendJson(200, {
            ok: true,
            domainId: ctx.domainId,
            deletedId: id,
            storageMode: resolveTripleStorageMode(ctx.domainDb),
          });
        } catch (err) {
          if (err instanceof TripleStoreConflictError) {
            ctx.sendJson(409, {
              ok: false,
              code: err.code,
              message: err.message,
              expectedVersion: err.expectedVersion,
              actualVersion: err.actualVersion,
            });
            return;
          }
          throw err;
        }
      },
      {
        requiredDataSourceAction: { dataSourceKey: 'work_items', action: 'delete' },
        auditAction: 'TEMPLATE_RECORD_DELETE',
        resourceKind: 'work_item',
      },
    );
  };
}
