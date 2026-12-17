import {
  type AdminBatchAuditsResponse,
  AdminSchedulerStatusResponse,
  BatchAuditStructuredSummary,
  EtlBatchAuditRecord,
  RollbackDrillResponse,
} from '@local-bi/contracts';

import {
  verifySameOriginPost,
} from '../../auth/middleware.ts';

import {
  executeRollbackDrill,
  RollbackDrillConflictError,
  RollbackDrillValidationError,
} from '../../control-plane/index.ts';

import {
  assertSafeIsoDate,
  assertSafeLakeIdentifier,
  ManifestIntegrityError,
  sanitizeObservabilityText,
} from '../../lake/release-pointer.ts';

import {
  readJsonBody,
  sendError,
  sendJson,
} from '../http-helpers.ts';
import {
  MAX_ROLLBACK_REASON_LENGTH,
  VALID_BATCH_AUDIT_STATUSES,
} from '../sanitizers.ts';
import type { PlatformRouteRequest } from './types.ts';

export async function handleControlPlaneRoutes(input: PlatformRouteRequest): Promise<boolean> {
  const { rt, req, res, method, path, parsedUrl } = input;
  const {
    domainExtension,
    authConfig,
    auditLogger,
    filePointerStore,
    pointerAdapter,
    clearPrunedSliceCache,
    requireAdmin,
  } = rt;

  let fellThrough = false;
  const dispatch = async (): Promise<void> => {
    if (method === 'GET' && path === '/api/control/release-pointer') {
      const authed = await requireAdmin(req, res, 'data_release_pointer');
      if (!authed) {
        return;
      }

      try {
        const snapshot = await pointerAdapter.getStatusSnapshot(domainExtension.domainId);
        sendJson(res, 200, snapshot);
      } catch {
        sendError(
          res,
          503,
          'OBJECT_STORAGE_UNAVAILABLE',
          'Failed to read control-plane release pointer status',
        );
      }
      return;
    }

    if (method === 'GET' && path === '/api/control/batch-audits') {
      const authed = await requireAdmin(req, res, 'etl_batch_audit');
      if (!authed) {
        return;
      }

      let limit = 50;
      const rawLimit = parsedUrl.searchParams.get('limit');
      if (rawLimit !== null) {
        const trimmedLimit = rawLimit.trim();
        const parsedLimit = /^\d+$/.test(trimmedLimit) ? Number(trimmedLimit) : Number.NaN;
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
          sendError(
            res,
            400,
            'INVALID_ADMIN_REQUEST',
            'limit must be an integer between 1 and 200',
          );
          return;
        }
        limit = parsedLimit;
      }

      let statusFilter: EtlBatchAuditRecord['status'] | null = null;
      const rawStatus = parsedUrl.searchParams.get('status');
      if (rawStatus !== null) {
        const trimmedStatus = rawStatus.trim();
        if (!VALID_BATCH_AUDIT_STATUSES.has(trimmedStatus as EtlBatchAuditRecord['status'])) {
          sendError(
            res,
            400,
            'INVALID_ADMIN_REQUEST',
            'status must be one of RUNNING, PASSED, FAILED, ROLLED_BACK',
          );
          return;
        }
        statusFilter = trimmedStatus as EtlBatchAuditRecord['status'];
      }

      try {
        const [pointer, allAudits] = await Promise.all([
          pointerAdapter.readPointerAsync(domainExtension.domainId),
          pointerAdapter.readBatchAuditsAsync(domainExtension.domainId, statusFilter ? 200 : limit),
        ]);
        const latest = allAudits[0] ?? null;
        const latestSummary = (latest?.gateSummary ?? null) as BatchAuditStructuredSummary | null;
        const retainedFallbackActive = Boolean(
          latest && latest.status === 'FAILED' && latestSummary?.fallbackToRetained === true,
        );
        const audits = statusFilter
          ? allAudits.filter((audit) => audit.status === statusFilter).slice(0, limit)
          : allAudits;
        const payload: AdminBatchAuditsResponse = {
          ok: true,
          domainId: domainExtension.domainId,
          activeVersion: pointer?.activeVersion ?? null,
          retainedFallbackActive,
          latest,
          audits,
        };
        sendJson(res, 200, payload);
      } catch {
        sendError(
          res,
          503,
          'CONTROL_PLANE_UNAVAILABLE',
          'Failed to read control-plane batch audits',
        );
      }
      return;
    }

    if (method === 'GET' && path === '/api/control/scheduler-status') {
      const authed = await requireAdmin(req, res, 'etl_batch_audit');
      if (!authed) {
        return;
      }

      let limit = 20;
      const rawLimit = parsedUrl.searchParams.get('limit');
      if (rawLimit !== null) {
        const trimmedLimit = rawLimit.trim();
        const parsedLimit = /^\d+$/.test(trimmedLimit) ? Number(trimmedLimit) : Number.NaN;
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
          sendError(
            res,
            400,
            'INVALID_ADMIN_REQUEST',
            'limit must be an integer between 1 and 100',
          );
          return;
        }
        limit = parsedLimit;
      }

      let requestedReportDate: string | null = null;
      const rawReportDate = parsedUrl.searchParams.get('reportDate');
      if (rawReportDate !== null) {
        try {
          requestedReportDate = assertSafeIsoDate(rawReportDate.trim(), 'reportDate');
        } catch {
          sendError(
            res,
            400,
            'INVALID_ADMIN_REQUEST',
            'reportDate must be a valid YYYY-MM-DD date',
          );
          return;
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
        const payload: AdminSchedulerStatusResponse = {
          ok: true,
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
        };
        sendJson(res, 200, payload);
      } catch {
        sendError(
          res,
          503,
          'CONTROL_PLANE_UNAVAILABLE',
          'Failed to read control-plane scheduler status',
        );
      }
      return;
    }

    if (method === 'POST' && path === '/api/control/release-pointer/rollback') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, { cookieSecure: authConfig.cookieSecure });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAdmin(req, res, 'data_release_pointer');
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

      if (
        body.targetVersion !== undefined &&
        (typeof body.targetVersion !== 'string' || body.targetVersion.trim().length === 0)
      ) {
        sendError(res, 400, 'CONTROL_PLANE_UNAVAILABLE', 'targetVersion must be a non-empty string');
        return;
      }
      if (body.reason !== undefined && typeof body.reason !== 'string') {
        sendError(res, 400, 'CONTROL_PLANE_UNAVAILABLE', 'reason must be a string');
        return;
      }
      if (body.verifyBytes !== undefined && typeof body.verifyBytes !== 'boolean') {
        sendError(res, 400, 'CONTROL_PLANE_UNAVAILABLE', 'verifyBytes must be a boolean');
        return;
      }
      if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
        sendError(res, 400, 'CONTROL_PLANE_UNAVAILABLE', 'dryRun must be a boolean');
        return;
      }
      const targetVersion =
        typeof body.targetVersion === 'string' ? body.targetVersion.trim() : undefined;
      if (targetVersion !== undefined) {
        try {
          assertSafeLakeIdentifier(targetVersion, 'targetVersion');
        } catch {
          sendError(
            res,
            400,
            'INVALID_ADMIN_REQUEST',
            'targetVersion contains invalid characters',
          );
          return;
        }
      }
      const rawReason = typeof body.reason === 'string' ? body.reason.trim() : undefined;
      if (rawReason !== undefined && rawReason.length > MAX_ROLLBACK_REASON_LENGTH) {
        sendError(
          res,
          400,
          'INVALID_ADMIN_REQUEST',
          `reason must not exceed ${MAX_ROLLBACK_REASON_LENGTH} characters`,
        );
        return;
      }
      const reason =
        rawReason !== undefined ? sanitizeObservabilityText(rawReason) : undefined;
      const verifyBytes = typeof body.verifyBytes === 'boolean' ? body.verifyBytes : undefined;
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
          sendJson(res, 200, {
            ok: true,
            pointer: current,
            elapsedMs,
            slaMs: 1000,
            withinSla: elapsedMs <= 1000,
            dryRun: true,
          });
          return;
        }

        const pointer = await pointerAdapter.rollbackPointer(
          domainExtension.domainId,
          targetVersion,
          authed.session.user.userId,
          {
            ...(reason !== undefined ? { reason } : {}),
            ...(verifyBytes !== undefined ? { verifyBytes } : {}),
          },
        );
        clearPrunedSliceCache();
        const elapsedMs = Math.round(Number(process.hrtime.bigint() - startNs) / 1e4) / 100;
        await auditLogger.logEvent({
          actorUserId: authed.session.user.userId,
          eventAction: 'RELEASE_POINTER_ROLLBACK',
          channel: 'ADMIN_API',
          resourceKind: 'data_release_pointer',
          permHash: authed.session.permHash,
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
        sendJson(res, 200, {
          ok: true,
          pointer,
          elapsedMs,
          slaMs: 1000,
          withinSla: elapsedMs <= 1000,
          dryRun: false,
        });
      } catch {
        sendError(
          res,
          409,
          'CONTROL_PLANE_UNAVAILABLE',
          'Release pointer rollback failed',
        );
      }
      return;
    }

    if (method === 'POST' && path === '/api/control/release-pointer/rollback-drill') {
      const originCheck = verifySameOriginPost(req, authConfig.allowedOrigins, {
        cookieSecure: authConfig.cookieSecure,
      });
      if (!originCheck.ok) {
        sendError(res, 403, 'INVALID_CSRF_ORIGIN', 'Cross-origin request rejected');
        return;
      }

      const authed = await requireAdmin(req, res, 'data_release_pointer');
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

      if (
        body.targetVersion !== undefined &&
        (typeof body.targetVersion !== 'string' || body.targetVersion.trim().length === 0)
      ) {
        sendError(res, 400, 'INVALID_ADMIN_REQUEST', 'targetVersion must be a non-empty string');
        return;
      }
      if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
        sendError(res, 400, 'INVALID_ADMIN_REQUEST', 'dryRun must be a boolean');
        return;
      }
      if (body.reason !== undefined && typeof body.reason !== 'string') {
        sendError(res, 400, 'INVALID_ADMIN_REQUEST', 'reason must be a string');
        return;
      }
      if (body.verifyBytes !== undefined && typeof body.verifyBytes !== 'boolean') {
        sendError(res, 400, 'INVALID_ADMIN_REQUEST', 'verifyBytes must be a boolean');
        return;
      }
      if (
        body.slaMs !== undefined &&
        (typeof body.slaMs !== 'number' ||
          !Number.isFinite(body.slaMs) ||
          body.slaMs < 10 ||
          body.slaMs > 60_000)
      ) {
        sendError(
          res,
          400,
          'INVALID_ADMIN_REQUEST',
          'slaMs must be a finite number between 10 and 60000',
        );
        return;
      }

      const targetVersion =
        typeof body.targetVersion === 'string' ? body.targetVersion.trim() : undefined;
      if (targetVersion !== undefined) {
        try {
          assertSafeLakeIdentifier(targetVersion, 'targetVersion');
        } catch {
          sendError(
            res,
            400,
            'INVALID_ADMIN_REQUEST',
            'targetVersion contains invalid characters',
          );
          return;
        }
      }
      const dryRun = body.dryRun === true;
      const rawReason = typeof body.reason === 'string' ? body.reason.trim() : undefined;
      if (rawReason !== undefined && rawReason.length > MAX_ROLLBACK_REASON_LENGTH) {
        sendError(
          res,
          400,
          'INVALID_ADMIN_REQUEST',
          `reason must not exceed ${MAX_ROLLBACK_REASON_LENGTH} characters`,
        );
        return;
      }
      const reason =
        rawReason !== undefined ? sanitizeObservabilityText(rawReason) : undefined;
      const verifyBytes = typeof body.verifyBytes === 'boolean' ? body.verifyBytes : undefined;
      const slaMs = typeof body.slaMs === 'number' ? body.slaMs : undefined;

      try {
        const drill = await executeRollbackDrill({
          domainId: domainExtension.domainId,
          pointerAdapter,
          filePointerStore,
          auditLogger,
          actorUserId: authed.session.user.userId,
          actorScope: 'admin',
          permHash: authed.session.permHash,
          targetVersion,
          dryRun,
          reason,
          verifyBytes,
          slaMs,
          onPointerSwitched: clearPrunedSliceCache,
        });
        const responsePayload: RollbackDrillResponse = { ok: true, drill };
        sendJson(res, 200, responsePayload);
      } catch (err) {
        if (err instanceof RollbackDrillValidationError) {
          sendError(
            res,
            400,
            'INVALID_ADMIN_REQUEST',
            sanitizeObservabilityText(err.message),
          );
          return;
        }
        if (
          err instanceof RollbackDrillConflictError ||
          err instanceof ManifestIntegrityError
        ) {
          sendError(
            res,
            409,
            'CONTROL_PLANE_UNAVAILABLE',
            sanitizeObservabilityText(err.message),
          );
          return;
        }
        sendError(
          res,
          409,
          'CONTROL_PLANE_UNAVAILABLE',
          'Release pointer rollback drill failed',
        );
      }
      return;
    }
    fellThrough = true;
  };

  await dispatch();
  return !fellThrough || res.headersSent || res.writableEnded;
}
