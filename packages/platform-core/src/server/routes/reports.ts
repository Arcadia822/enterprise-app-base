import { randomUUID } from 'node:crypto';

import {
  type ReportDeliveryChannelDescriptor,
  type ReportDeliveryChannelsResponse,
  type ReportRoutineDeleteResponse,
  type ReportRoutineMutateResponse,
  type ReportRoutinesListResponse,
  type ReportRunDetailResponse,
  type ReportRunsListResponse,
} from '@local-bi/contracts';

import {
  verifySameOriginPost,
} from '../../auth/middleware.ts';

import {
  ReportRoutineOwnershipError,
} from '../../control-plane/index.ts';

import {
  computeNextRunAtIso,
  normalizeReportSchedule,
  verifyReportCronAuthorization,
} from '../../reports/index.ts';

import {
  readJsonBody,
  sendError,
  sendJson,
} from '../http-helpers.ts';

import type { PlatformRouteRequest } from './types.ts';

export async function handleReportRoutes(input: PlatformRouteRequest): Promise<boolean> {
  const { rt, req, res, method, path, parsedUrl } = input;
  const {
    domainExtension,
    authConfig,
    nowMs,
    controlPlaneStore,
    requireReportsPageAccess,
    reportDeliveryRegistry,
    executeReportRoutineForOwner,
    runScheduledReportsTick,
    resolveReportCronSecretsForRuntime,
    requireAuth,
  } = rt;

  let fellThrough = false;
  const dispatch = async (): Promise<void> => {
    if (path === '/api/internal/reports/tick') {
      res.setHeader('Vary', 'Authorization');
      if (method !== 'POST' && method !== 'GET') {
        sendError(
          res,
          405,
          'INVALID_REPORT_ROUTINE_REQUEST',
          `Method ${method} not allowed; use GET or POST`,
          undefined,
          {
            allow: 'GET, POST',
            'cache-control': 'no-store',
            vary: 'Authorization',
          },
        );
        return;
      }
      const authResult = verifyReportCronAuthorization(
        req.headers.authorization,
        resolveReportCronSecretsForRuntime(),
      );
      if (!authResult.ok) {
        sendError(res, authResult.status, authResult.code, authResult.message, undefined, {
          'cache-control': 'no-store',
          vary: 'Authorization',
          ...(authResult.status === 401 ? { 'www-authenticate': 'Bearer' } : {}),
        });
        return;
      }

      const summary = await runScheduledReportsTick();
      sendJson(res, 200, summary, {
        'cache-control': 'no-store',
        vary: 'Authorization',
      });
      return;
    }

    if (method === 'GET' && path === '/api/reports/channels') {
      res.setHeader('Vary', 'Cookie, Authorization');
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }
      if (!(await requireReportsPageAccess(res, authed.session))) {
        return;
      }
      const channels: readonly ReportDeliveryChannelDescriptor[] = reportDeliveryRegistry
        .list()
        .map((adapter) => ({
          id: adapter.id,
          ...(adapter.displayName ? { displayName: adapter.displayName } : {}),
        }));
      const payload: ReportDeliveryChannelsResponse = {
        ok: true,
        channels,
      };
      sendJson(res, 200, payload, {
        'cache-control': 'no-store',
        vary: 'Cookie, Authorization',
      });
      return;
    }

    if (method === 'GET' && path === '/api/reports/routines') {
      res.setHeader('Vary', 'Cookie, Authorization');
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }
      if (!(await requireReportsPageAccess(res, authed.session))) {
        return;
      }
      const routines = await controlPlaneStore.listReportRoutines(
        domainExtension.domainId,
        authed.session.user.userId,
      );
      const deliveryChannels: readonly ReportDeliveryChannelDescriptor[] = reportDeliveryRegistry
        .list()
        .map((adapter) => ({
          id: adapter.id,
          ...(adapter.displayName ? { displayName: adapter.displayName } : {}),
        }));
      const payload: ReportRoutinesListResponse = {
        ok: true,
        routines,
        deliveryChannels,
      };
      sendJson(res, 200, payload, {
        'cache-control': 'no-store',
        vary: 'Cookie, Authorization',
      });
      return;
    }

    if (method === 'POST' && path === '/api/reports/routines') {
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
      if (!(await requireReportsPageAccess(res, authed.session))) {
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_REPORT_ROUTINE_REQUEST', 'Invalid request body', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
      const schedule = normalizeReportSchedule(body.schedule);
      if (!name || name.length > 120) {
        sendError(
          res,
          400,
          'INVALID_REPORT_ROUTINE_REQUEST',
          'Routine name must be a non-empty string up to 120 characters',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
        return;
      }
      if (!instruction || instruction.length > 4000) {
        sendError(
          res,
          400,
          'INVALID_REPORT_ROUTINE_REQUEST',
          'Routine instruction must be a non-empty string up to 4000 characters',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
        return;
      }
      if (!schedule) {
        sendError(
          res,
          400,
          'INVALID_REPORT_ROUTINE_REQUEST',
          'Invalid routine schedule',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
        return;
      }

      const rawSources = body.sources;
      let sources: string[] = [];
      if (rawSources !== undefined) {
        if (
          !Array.isArray(rawSources) ||
          rawSources.length > 20 ||
          !rawSources.every((s) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= 64)
        ) {
          sendError(
            res,
            400,
            'INVALID_REPORT_ROUTINE_REQUEST',
            'Routine sources must be an array of non-empty strings',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
        sources = Array.from(new Set(rawSources.map((s) => (s as string).trim())));
      }

      const destination =
        typeof body.destination === 'string' && body.destination.trim().length > 0
          ? body.destination.trim().slice(0, 512)
          : 'workspace';
      const model =
        typeof body.model === 'string' && body.model.trim().length > 0
          ? body.model.trim().slice(0, 120)
          : 'auto';
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        sendError(
          res,
          400,
          'INVALID_REPORT_ROUTINE_REQUEST',
          'Routine enabled flag must be a boolean',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
        return;
      }
      const enabled = body.enabled === undefined ? true : body.enabled;

      const rawId = typeof body.id === 'string' ? body.id.trim() : '';
      const routineId = rawId
        ? rawId
        : `rtn_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(routineId)) {
        sendError(
          res,
          400,
          'INVALID_REPORT_ROUTINE_REQUEST',
          'Invalid routine ID format',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
        return;
      }

      const existing = await controlPlaneStore.getReportRoutine(routineId);
      if (existing) {
        if (
          existing.ownerUserId !== authed.session.user.userId ||
          existing.domainId !== domainExtension.domainId
        ) {
          sendError(res, 403, 'FORBIDDEN', 'Routine ID belongs to another user', undefined, {
            vary: 'Cookie, Authorization',
          });
          return;
        }
      }

      const nextRunAt =
        typeof body.nextRunAt === 'string' && Number.isFinite(Date.parse(body.nextRunAt))
          ? new Date(Date.parse(body.nextRunAt)).toISOString()
          : computeNextRunAtIso(schedule, enabled, nowMs());

      try {
        const routine = await controlPlaneStore.upsertReportRoutine({
          id: routineId,
          domainId: domainExtension.domainId,
          ownerUserId: authed.session.user.userId,
          name,
          instruction,
          schedule,
          sources,
          destination,
          model,
          enabled,
          nextRunAt,
        });
        const payload: ReportRoutineMutateResponse = {
          ok: true,
          routine,
        };
        sendJson(res, 201, payload, {
          'cache-control': 'no-store',
          vary: 'Cookie, Authorization',
        });
      } catch (err) {
        if (err instanceof ReportRoutineOwnershipError) {
          sendError(res, 403, 'FORBIDDEN', 'Cannot overwrite another user routine', undefined, {
            vary: 'Cookie, Authorization',
          });
          return;
        }
        sendError(
          res,
          400,
          'INVALID_REPORT_ROUTINE_REQUEST',
          err instanceof Error ? err.message : 'Failed to create report routine',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
      }
      return;
    }

    if (
      method === 'POST' &&
      path.startsWith('/api/reports/routines/') &&
      path.endsWith('/run')
    ) {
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
      if (!(await requireReportsPageAccess(res, authed.session))) {
        return;
      }

      const rawIdSegment = path.slice('/api/reports/routines/'.length, -'/run'.length);
      if (!rawIdSegment || rawIdSegment.includes('/')) {
        sendError(res, 400, 'INVALID_REPORT_ROUTINE_REQUEST', 'Invalid routine ID', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }
      let routineId: string;
      try {
        routineId = decodeURIComponent(rawIdSegment).trim();
      } catch {
        sendError(res, 400, 'INVALID_REPORT_ROUTINE_REQUEST', 'Malformed routine ID', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }
      const existing = await controlPlaneStore.getReportRoutine(routineId);
      if (!existing || existing.domainId !== domainExtension.domainId) {
        sendError(res, 404, 'REPORT_ROUTINE_NOT_FOUND', 'Report routine not found', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }
      if (existing.ownerUserId !== authed.session.user.userId) {
        sendError(res, 403, 'FORBIDDEN', 'Cannot execute another user report routine', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      try {
        const outcome = await executeReportRoutineForOwner(existing, 'manual', authed.session);
        if (outcome.status === 'deleted') {
          sendError(res, 404, 'REPORT_ROUTINE_NOT_FOUND', 'Report routine no longer exists', undefined, {
            vary: 'Cookie, Authorization',
          });
          return;
        }
        if (outcome.status === 'skipped') {
          sendError(res, 403, 'FORBIDDEN', outcome.reason, undefined, {
            vary: 'Cookie, Authorization',
          });
          return;
        }
        if (outcome.status === 'lease_lost') {
          sendError(res, 409, 'INVALID_REPORT_ROUTINE_REQUEST', 'Routine execution lease lost', undefined, {
            vary: 'Cookie, Authorization',
          });
          return;
        }
        sendJson(res, 200, outcome.response, {
          'cache-control': 'no-store',
          vary: 'Cookie, Authorization',
        });
      } catch (err) {
        sendError(
          res,
          409,
          'INVALID_REPORT_ROUTINE_REQUEST',
          err instanceof Error ? err.message : 'Failed to execute routine',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
      }
      return;
    }

    if ((method === 'PUT' || method === 'DELETE') && path.startsWith('/api/reports/routines/')) {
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
      if (!(await requireReportsPageAccess(res, authed.session))) {
        return;
      }

      const rawIdSegment = path.slice('/api/reports/routines/'.length);
      if (!rawIdSegment || rawIdSegment.includes('/')) {
        sendError(res, 400, 'INVALID_REPORT_ROUTINE_REQUEST', 'Invalid routine ID', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }
      let routineId: string;
      try {
        routineId = decodeURIComponent(rawIdSegment).trim();
      } catch {
        sendError(res, 400, 'INVALID_REPORT_ROUTINE_REQUEST', 'Malformed routine ID', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }
      if (!routineId || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(routineId)) {
        sendError(res, 400, 'INVALID_REPORT_ROUTINE_REQUEST', 'Invalid routine ID', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      if (method === 'DELETE') {
        const result = await controlPlaneStore.deleteReportRoutine(
          authed.session.user.userId,
          domainExtension.domainId,
          routineId,
        );
        if (!result.deleted) {
          if (result.reason === 'forbidden') {
            sendError(
              res,
              403,
              'FORBIDDEN',
              'Cannot delete another user report routine',
              undefined,
              { vary: 'Cookie, Authorization' },
            );
            return;
          }
          sendError(res, 404, 'REPORT_ROUTINE_NOT_FOUND', 'Report routine not found', undefined, {
            vary: 'Cookie, Authorization',
          });
          return;
        }
        const payload: ReportRoutineDeleteResponse = {
          ok: true,
          id: routineId,
        };
        sendJson(res, 200, payload, {
          'cache-control': 'no-store',
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const existing = await controlPlaneStore.getReportRoutine(routineId);
      if (!existing || existing.domainId !== domainExtension.domainId) {
        sendError(res, 404, 'REPORT_ROUTINE_NOT_FOUND', 'Report routine not found', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }
      if (existing.ownerUserId !== authed.session.user.userId) {
        sendError(res, 403, 'FORBIDDEN', 'Cannot modify another user report routine', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendError(res, 400, 'INVALID_REPORT_ROUTINE_REQUEST', 'Invalid request body', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      const name =
        body.name !== undefined
          ? typeof body.name === 'string'
            ? body.name.trim()
            : ''
          : existing.name;
      if (!name || name.length > 120) {
        sendError(
          res,
          400,
          'INVALID_REPORT_ROUTINE_REQUEST',
          'Routine name must be a non-empty string up to 120 characters',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
        return;
      }

      const instruction =
        body.instruction !== undefined
          ? typeof body.instruction === 'string'
            ? body.instruction.trim()
            : ''
          : existing.instruction;
      if (!instruction || instruction.length > 4000) {
        sendError(
          res,
          400,
          'INVALID_REPORT_ROUTINE_REQUEST',
          'Routine instruction must be a non-empty string up to 4000 characters',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
        return;
      }

      const schedule =
        body.schedule !== undefined ? normalizeReportSchedule(body.schedule) : existing.schedule;
      if (!schedule) {
        sendError(res, 400, 'INVALID_REPORT_ROUTINE_REQUEST', 'Invalid routine schedule', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }

      let sources: readonly string[] = existing.sources;
      if (body.sources !== undefined) {
        if (
          !Array.isArray(body.sources) ||
          body.sources.length > 20 ||
          !body.sources.every((s) => typeof s === 'string' && s.trim().length > 0 && s.trim().length <= 64)
        ) {
          sendError(
            res,
            400,
            'INVALID_REPORT_ROUTINE_REQUEST',
            'Routine sources must be an array of non-empty strings',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
        sources = Array.from(new Set(body.sources.map((s) => (s as string).trim())));
      }

      const destination =
        body.destination !== undefined
          ? typeof body.destination === 'string' && body.destination.trim().length > 0
            ? body.destination.trim().slice(0, 512)
            : 'workspace'
          : existing.destination;
      const model =
        body.model !== undefined
          ? typeof body.model === 'string' && body.model.trim().length > 0
            ? body.model.trim().slice(0, 120)
            : 'auto'
          : existing.model;
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        sendError(
          res,
          400,
          'INVALID_REPORT_ROUTINE_REQUEST',
          'Routine enabled flag must be a boolean',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
        return;
      }
      const enabled = body.enabled !== undefined ? body.enabled : existing.enabled;

      const nextRunAt =
        typeof body.nextRunAt === 'string' && Number.isFinite(Date.parse(body.nextRunAt))
          ? new Date(Date.parse(body.nextRunAt)).toISOString()
          : computeNextRunAtIso(schedule, enabled, nowMs());

      try {
        const routine = await controlPlaneStore.upsertReportRoutine({
          id: routineId,
          domainId: domainExtension.domainId,
          ownerUserId: authed.session.user.userId,
          name,
          instruction,
          schedule,
          sources,
          destination,
          model,
          enabled,
          nextRunAt,
        });
        const payload: ReportRoutineMutateResponse = {
          ok: true,
          routine,
        };
        sendJson(res, 200, payload, {
          'cache-control': 'no-store',
          vary: 'Cookie, Authorization',
        });
      } catch (err) {
        if (err instanceof ReportRoutineOwnershipError) {
          sendError(res, 403, 'FORBIDDEN', 'Cannot modify another user report routine', undefined, {
            vary: 'Cookie, Authorization',
          });
          return;
        }
        sendError(
          res,
          400,
          'INVALID_REPORT_ROUTINE_REQUEST',
          err instanceof Error ? err.message : 'Failed to update report routine',
          undefined,
          { vary: 'Cookie, Authorization' },
        );
      }
      return;
    }

    if (method === 'GET' && path === '/api/reports/runs') {
      res.setHeader('Vary', 'Cookie, Authorization');
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }
      if (!(await requireReportsPageAccess(res, authed.session))) {
        return;
      }

      const rawRoutineId = parsedUrl.searchParams.get('routineId');
      let routineId: string | undefined;
      if (rawRoutineId !== null && rawRoutineId.trim().length > 0) {
        routineId = rawRoutineId.trim();
        const routine = await controlPlaneStore.getReportRoutine(routineId);
        if (
          routine &&
          (routine.ownerUserId !== authed.session.user.userId ||
            routine.domainId !== domainExtension.domainId)
        ) {
          sendError(res, 403, 'FORBIDDEN', 'Cannot inspect another user routine runs', undefined, {
            vary: 'Cookie, Authorization',
          });
          return;
        }
      }

      const rawLimit = parsedUrl.searchParams.get('limit');
      let limit = 100;
      if (rawLimit !== null && rawLimit.trim().length > 0) {
        const trimmedLimit = rawLimit.trim();
        const parsedLimit = /^\d+$/.test(trimmedLimit) ? Number.parseInt(trimmedLimit, 10) : Number.NaN;
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
          sendError(
            res,
            400,
            'INVALID_REPORT_ROUTINE_REQUEST',
            'limit must be an integer between 1 and 200',
            undefined,
            { vary: 'Cookie, Authorization' },
          );
          return;
        }
        limit = parsedLimit;
      }

      const runs = await controlPlaneStore.listReportRuns({
        domainId: domainExtension.domainId,
        ownerUserId: authed.session.user.userId,
        ...(routineId !== undefined ? { routineId } : {}),
        limit,
      });
      const payload: ReportRunsListResponse = {
        ok: true,
        runs,
      };
      sendJson(res, 200, payload, {
        'cache-control': 'no-store',
        vary: 'Cookie, Authorization',
      });
      return;
    }

    if (method === 'GET' && path.startsWith('/api/reports/runs/')) {
      res.setHeader('Vary', 'Cookie, Authorization');
      const authed = await requireAuth(req, res);
      if (!authed) {
        return;
      }
      if (!(await requireReportsPageAccess(res, authed.session))) {
        return;
      }

      const rawRunId = path.slice('/api/reports/runs/'.length);
      if (!rawRunId || rawRunId.includes('/')) {
        sendError(res, 400, 'INVALID_REPORT_ROUTINE_REQUEST', 'Invalid run ID', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }
      let runId: string;
      try {
        runId = decodeURIComponent(rawRunId).trim();
      } catch {
        sendError(res, 400, 'INVALID_REPORT_ROUTINE_REQUEST', 'Malformed run ID', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }
      const run = await controlPlaneStore.getReportRun(runId);
      if (!run || run.domainId !== domainExtension.domainId) {
        sendError(res, 404, 'REPORT_RUN_NOT_FOUND', 'Report run not found', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }
      if (run.ownerUserId !== authed.session.user.userId) {
        sendError(res, 403, 'FORBIDDEN', 'Cannot inspect another user report run', undefined, {
          vary: 'Cookie, Authorization',
        });
        return;
      }
      const payload: ReportRunDetailResponse = {
        ok: true,
        run,
      };
      sendJson(res, 200, payload, {
        'cache-control': 'no-store',
        vary: 'Cookie, Authorization',
      });
      return;
    }
    fellThrough = true;
  };

  await dispatch();
  return !fellThrough || res.headersSent || res.writableEnded;
}
