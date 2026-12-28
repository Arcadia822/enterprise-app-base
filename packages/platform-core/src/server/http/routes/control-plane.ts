import { createRoute, OpenAPIHono } from '@hono/zod-openapi';
import type { BatchAuditStructuredSummary } from '@local-bi/contracts';
import {
  AdminBatchAuditsQuerySchema,
  AdminBatchAuditsResponseSchema,
  AdminReleasePointerStatusResponseSchema,
  AdminSchedulerStatusQuerySchema,
  AdminSchedulerStatusResponseSchema,
  ApiErrorEnvelopeSchema,
  ReleasePointerRollbackRequestSchema,
  ReleasePointerRollbackResponseSchema,
  RollbackDrillRequestSchema,
  RollbackDrillResponseSchema,
} from '@local-bi/contracts/schemas';
import {
  executeRollbackDrill,
  RollbackDrillConflictError,
  RollbackDrillValidationError,
} from '../../../control-plane/index.ts';
import {
  assertSafeIsoDate,
  assertSafeLakeIdentifier,
  ManifestIntegrityError,
  sanitizeObservabilityText,
} from '../../../lake/release-pointer.ts';
import type { PlatformServerRuntime } from '../../runtime.ts';
import { MAX_ROLLBACK_REASON_LENGTH } from '../../sanitizers.ts';
import { authz } from '../authz-middleware.ts';
import { enforceJsonBodyPolicy, setValidationErrorCode } from '../compression.ts';
import { formatZodErrorMessage, TypedHttpError } from '../typed-app.ts';
import type { TypedPlatformEnv } from '../types.ts';

const PROTECTED_SECURITY: Array<Record<string, string[]>> = [
  { bearerAuth: [] },
  { cookieAuth: [] },
];

const getReleasePointerRoute = createRoute({
  method: 'get',
  path: '/api/control/release-pointer',
  tags: ['Control Plane'],
  summary: 'Read control-plane release pointer status (admin only)',
  security: PROTECTED_SECURITY,
  middleware: [authz({ kind: 'admin', resourceKind: 'data_release_pointer' })],
  responses: {
    200: {
      description: 'Release pointer status snapshot',
      content: { 'application/json': { schema: AdminReleasePointerStatusResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: 'Object storage unavailable',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const getBatchAuditsRoute = createRoute({
  method: 'get',
  path: '/api/control/batch-audits',
  tags: ['Control Plane'],
  summary: 'Read control-plane ETL batch audits (admin only)',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_ADMIN_REQUEST'),
    authz({ kind: 'admin', resourceKind: 'etl_batch_audit' }),
  ],
  request: {
    query: AdminBatchAuditsQuerySchema,
  },
  responses: {
    200: {
      description: 'Control-plane batch audits',
      content: { 'application/json': { schema: AdminBatchAuditsResponseSchema } },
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
      description: 'Admin role required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: 'Control plane unavailable',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const getSchedulerStatusRoute = createRoute({
  method: 'get',
  path: '/api/control/scheduler-status',
  tags: ['Control Plane'],
  summary: 'Read daily scheduler ledger and report visibility (admin only)',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_ADMIN_REQUEST'),
    authz({ kind: 'admin', resourceKind: 'etl_batch_audit' }),
  ],
  request: {
    query: AdminSchedulerStatusQuerySchema,
  },
  responses: {
    200: {
      description: 'Scheduler status and daily reports',
      content: { 'application/json': { schema: AdminSchedulerStatusResponseSchema } },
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
      description: 'Admin role required',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: 'Control plane unavailable',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const rollbackReleasePointerRoute = createRoute({
  method: 'post',
  path: '/api/control/release-pointer/rollback',
  tags: ['Control Plane'],
  summary: 'Roll back active release pointer (admin only)',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_ADMIN_REQUEST'),
    authz({ kind: 'admin', resourceKind: 'data_release_pointer' }),
    enforceJsonBodyPolicy({ errorCode: 'INVALID_ADMIN_REQUEST', allowEmpty: true }),
  ],
  request: {
    body: {
      required: false,
      content: { 'application/json': { schema: ReleasePointerRollbackRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Rollback completed or dry-run verified',
      content: { 'application/json': { schema: ReleasePointerRollbackResponseSchema } },
    },
    400: {
      description: 'Invalid rollback request',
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
      description: 'Rollback conflict or integrity failure',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const rollbackDrillRoute = createRoute({
  method: 'post',
  path: '/api/control/release-pointer/rollback-drill',
  tags: ['Control Plane'],
  summary: 'Execute a release pointer rollback drill (admin only)',
  security: PROTECTED_SECURITY,
  middleware: [
    setValidationErrorCode('INVALID_ADMIN_REQUEST'),
    authz({ kind: 'admin', resourceKind: 'data_release_pointer' }),
    enforceJsonBodyPolicy({ errorCode: 'INVALID_ADMIN_REQUEST', allowEmpty: true }),
  ],
  request: {
    body: {
      required: false,
      content: { 'application/json': { schema: RollbackDrillRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Rollback drill receipt',
      content: { 'application/json': { schema: RollbackDrillResponseSchema } },
    },
    400: {
      description: 'Invalid rollback drill request',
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
      description: 'Rollback drill conflict or integrity failure',
      content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

export function createControlPlaneTypedRoutes(rt: PlatformServerRuntime) {
  const {
    domainExtension,
    auditLogger,
    filePointerStore,
    pointerAdapter,
    clearPrunedSliceCache,
  } = rt;

  return new OpenAPIHono<TypedPlatformEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(
          {
            ok: false as const,
            code: 'INVALID_ADMIN_REQUEST' as const,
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
    .openapi(getReleasePointerRoute, async (c) => {
      try {
        const snapshot = await pointerAdapter.getStatusSnapshot(domainExtension.domainId);
        return c.json(snapshot as any, 200, { 'Cache-Control': 'no-store' });
      } catch {
        throw new TypedHttpError(
          503,
          'OBJECT_STORAGE_UNAVAILABLE',
          'Failed to read control-plane release pointer status',
        );
      }
    })
    .openapi(getBatchAuditsRoute, async (c) => {
      const query = c.req.valid('query');
      const limit = query.limit ?? 50;
      const statusFilter = query.status ?? null;

      try {
        const [pointer, allAudits] = await Promise.all([
          pointerAdapter.readPointerAsync(domainExtension.domainId),
          pointerAdapter.readBatchAuditsAsync(
            domainExtension.domainId,
            statusFilter ? 200 : limit,
          ),
        ]);
        const latest = allAudits[0] ?? null;
        const latestSummary = (latest?.gateSummary ?? null) as BatchAuditStructuredSummary | null;
        const retainedFallbackActive = Boolean(
          latest && latest.status === 'FAILED' && latestSummary?.fallbackToRetained === true,
        );
        const audits = statusFilter
          ? allAudits.filter((audit) => audit.status === statusFilter).slice(0, limit)
          : allAudits;
        return c.json(
          {
            ok: true as const,
            domainId: domainExtension.domainId,
            activeVersion: pointer?.activeVersion ?? null,
            retainedFallbackActive,
            latest,
            audits,
          } as any,
          200,
          { 'Cache-Control': 'no-store' },
        );
      } catch {
        throw new TypedHttpError(
          503,
          'CONTROL_PLANE_UNAVAILABLE',
          'Failed to read control-plane batch audits',
        );
      }
    })
    .openapi(getSchedulerStatusRoute, async (c) => {
      const query = c.req.valid('query');
      const limit = query.limit ?? 20;

      let requestedReportDate: string | null = null;
      if (query.reportDate !== undefined) {
        try {
          requestedReportDate = assertSafeIsoDate(query.reportDate, 'reportDate');
        } catch {
          throw new TypedHttpError(
            400,
            'INVALID_ADMIN_REQUEST',
            'reportDate must be a valid YYYY-MM-DD date',
          );
        }
      }

      try {
        const pointer = await pointerAdapter.readPointerAsync(domainExtension.domainId);
        const runs = filePointerStore.readSchedulerLedger(domainExtension.domainId, limit);
        const availableReportDates = filePointerStore.listDailyReportDates(
          domainExtension.domainId,
          30,
        );
        const selectedReportDate = requestedReportDate ?? availableReportDates[0] ?? null;
        const reports = selectedReportDate
          ? filePointerStore.readDailyReports(domainExtension.domainId, selectedReportDate)
          : [];
        return c.json(
          {
            ok: true as const,
            domainId: domainExtension.domainId,
            window: {
              windowId: '1900',
              timezone: 'Asia/Shanghai',
              batchStartHhmm: '19:00',
              reportDispatchHhmm: '19:00',
            },
            activeVersion: pointer?.activeVersion ?? null,
            latestRun: runs[0] ?? null,
            runs,
            availableReportDates,
            selectedReportDate,
            reports,
          } as any,
          200,
          { 'Cache-Control': 'no-store' },
        );
      } catch {
        throw new TypedHttpError(
          503,
          'CONTROL_PLANE_UNAVAILABLE',
          'Failed to read control-plane scheduler status',
        );
      }
    })
    .openapi(rollbackReleasePointerRoute, async (c) => {
      const session = c.get('session')!;
      const body = c.req.valid('json') ?? {};

      const targetVersion = body.targetVersion;
      if (targetVersion !== undefined) {
        try {
          assertSafeLakeIdentifier(targetVersion, 'targetVersion');
        } catch {
          throw new TypedHttpError(
            400,
            'INVALID_ADMIN_REQUEST',
            'targetVersion contains invalid characters',
          );
        }
      }

      const rawReason = body.reason;
      if (rawReason !== undefined && rawReason.length > MAX_ROLLBACK_REASON_LENGTH) {
        throw new TypedHttpError(
          400,
          'INVALID_ADMIN_REQUEST',
          `reason must not exceed ${MAX_ROLLBACK_REASON_LENGTH} characters`,
        );
      }
      const reason = rawReason !== undefined ? sanitizeObservabilityText(rawReason) : undefined;
      const verifyBytes = body.verifyBytes;
      const dryRun = body.dryRun === true;

      try {
        const startNs = process.hrtime.bigint();
        await pointerAdapter.hydrate(domainExtension.domainId);

        if (dryRun) {
          const current = await pointerAdapter.readPointerAsync(domainExtension.domainId);
          if (!current) {
            throw new RollbackDrillConflictError(
              `No active release pointer found for domain: ${domainExtension.domainId}`,
            );
          }
          const resolvedTarget = targetVersion || current.previousVersion;
          if (!resolvedTarget || resolvedTarget === current.activeVersion) {
            throw new RollbackDrillConflictError(
              `No valid rollback target available for domain: ${domainExtension.domainId}`,
            );
          }
          await pointerAdapter.verifyVersionIntegrity(domainExtension.domainId, resolvedTarget, {
            verifyArtifacts: true,
            verifyBytes: verifyBytes ?? false,
          });
          const elapsedMs = Math.round(Number(process.hrtime.bigint() - startNs) / 1e4) / 100;
          return c.json(
            {
              ok: true as const,
              pointer: current,
              elapsedMs,
              slaMs: 1000,
              withinSla: elapsedMs <= 1000,
              dryRun: true,
            } as any,
            200,
            { 'Cache-Control': 'no-store' },
          );
        }

        const pointer = await pointerAdapter.rollbackPointer(
          domainExtension.domainId,
          targetVersion,
          session.user.userId,
          {
            ...(reason !== undefined ? { reason } : {}),
            ...(verifyBytes !== undefined ? { verifyBytes } : {}),
          },
        );
        clearPrunedSliceCache();
        const elapsedMs = Math.round(Number(process.hrtime.bigint() - startNs) / 1e4) / 100;
        await auditLogger.logEvent({
          actorUserId: session.user.userId,
          eventAction: 'RELEASE_POINTER_ROLLBACK',
          channel: 'ADMIN_API',
          resourceKind: 'data_release_pointer',
          permHash: session.permHash,
          decision: 'ALLOW',
          detail: {
            domainId: pointer.domainId,
            activeVersion: pointer.activeVersion,
            previousVersion: pointer.previousVersion,
            elapsedMs,
            slaMs: 1000,
            withinSla: elapsedMs <= 1000,
            ...(pointer.pointerRevision !== undefined
              ? { pointerRevision: pointer.pointerRevision }
              : {}),
            ...(reason ? { reason } : {}),
          },
        });
        return c.json(
          {
            ok: true as const,
            pointer,
            elapsedMs,
            slaMs: 1000,
            withinSla: elapsedMs <= 1000,
            dryRun: false,
          } as any,
          200,
          { 'Cache-Control': 'no-store' },
        );
      } catch {
        throw new TypedHttpError(
          409,
          'CONTROL_PLANE_UNAVAILABLE',
          'Release pointer rollback failed',
        );
      }
    })
    .openapi(rollbackDrillRoute, async (c) => {
      const session = c.get('session')!;
      const body = c.req.valid('json') ?? {};

      const targetVersion = body.targetVersion;
      if (targetVersion !== undefined) {
        try {
          assertSafeLakeIdentifier(targetVersion, 'targetVersion');
        } catch {
          throw new TypedHttpError(
            400,
            'INVALID_ADMIN_REQUEST',
            'targetVersion contains invalid characters',
          );
        }
      }

      const rawReason = body.reason;
      if (rawReason !== undefined && rawReason.length > MAX_ROLLBACK_REASON_LENGTH) {
        throw new TypedHttpError(
          400,
          'INVALID_ADMIN_REQUEST',
          `reason must not exceed ${MAX_ROLLBACK_REASON_LENGTH} characters`,
        );
      }
      const reason = rawReason !== undefined ? sanitizeObservabilityText(rawReason) : undefined;

      try {
        const drill = await executeRollbackDrill({
          domainId: domainExtension.domainId,
          pointerAdapter,
          filePointerStore,
          auditLogger,
          actorUserId: session.user.userId,
          actorScope: 'admin',
          permHash: session.permHash,
          targetVersion,
          dryRun: body.dryRun === true,
          reason,
          verifyBytes: body.verifyBytes,
          slaMs: body.slaMs,
          onPointerSwitched: clearPrunedSliceCache,
        });
        return c.json({ ok: true as const, drill } as any, 200, { 'Cache-Control': 'no-store' });
      } catch (err) {
        if (err instanceof RollbackDrillValidationError) {
          throw new TypedHttpError(
            400,
            'INVALID_ADMIN_REQUEST',
            sanitizeObservabilityText(err.message),
          );
        }
        if (
          err instanceof RollbackDrillConflictError ||
          err instanceof ManifestIntegrityError
        ) {
          throw new TypedHttpError(
            409,
            'CONTROL_PLANE_UNAVAILABLE',
            sanitizeObservabilityText(err.message),
          );
        }
        throw new TypedHttpError(
          409,
          'CONTROL_PLANE_UNAVAILABLE',
          'Release pointer rollback drill failed',
        );
      }
    });
}
