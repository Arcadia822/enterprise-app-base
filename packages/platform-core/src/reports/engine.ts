import { randomUUID } from 'node:crypto';
import type {
  ApiDomainExtension,
  CerbosPrincipal,
  EffectivePermissionsResponse,
  ReportDataSnapshot,
  ReportDeliveryPayload,
  ReportDeliveryResult,
  ReportDeliveryTarget,
  ReportLeaseFenceGuard,
  ReportRoutineRecord,
  ReportRunAiMode,
  ReportRunRecord,
  ReportRunTrigger,
  ReportSnapshotComputeContext,
  ReportSnapshotMetric,
} from '@local-bi/contracts';
import type { ControlPlaneStore } from '../control-plane/store.ts';
import {
  redactReportSecrets,
  resolveReportAiEnabledFlag,
  resolveReportAiProviderConfig,
  synthesizeReportAnalysis,
} from './ai-synthesizer.ts';
import {
  createDefaultReportDeliveryRegistry,
  type ReportDeliveryRegistry,
} from './delivery.ts';
import { computeNextRunAtIso } from './schedule.ts';

export interface ReportRoutineExecutionInput {
  readonly routine: ReportRoutineRecord;
  readonly trigger: ReportRunTrigger;
  readonly domainExtension: ApiDomainExtension;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly dataVersion: string;
  readonly publishedAt: string | null;
  readonly principal: CerbosPrincipal;
  readonly effectivePermissions: EffectivePermissionsResponse | null;
  readonly readAuthorizedDataSourceRows: ReportSnapshotComputeContext['readAuthorizedDataSourceRows'];
  readonly readAuthorizedSliceRows: ReportSnapshotComputeContext['readAuthorizedSliceRows'];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly deliveryRegistry?: ReportDeliveryRegistry;
  readonly deliveryTarget?: ReportDeliveryTarget;
  readonly deliveryEnv?: Readonly<Record<string, string | undefined>>;
  readonly deliveryFetchImpl?: typeof fetch;
  readonly deliveryResolveHostname?: (hostname: string) => Promise<readonly string[]>;
  readonly deliveryTimeoutMs?: number;
  readonly allowPrivateNetworkUrls?: boolean;
  readonly deliveryIdempotencyKey?: string;
  readonly leaseGuard?: ReportLeaseFenceGuard;
  readonly aiEnabled?: boolean;
  readonly nowMs?: () => number;
}

export interface ReportRoutineExecutionOutput {
  readonly routine: ReportRoutineRecord | null;
  readonly run: ReportRunRecord;
  readonly delivery?: ReportDeliveryResult | null;
  readonly leaseLost?: boolean;
  readonly recorded: boolean;
}

export async function buildGenericReportSnapshot(
  ctx: ReportSnapshotComputeContext,
  availableSourceKeys: readonly string[] = [],
): Promise<ReportDataSnapshot> {
  const capturedAt = new Date().toISOString();
  const expanded =
    ctx.routine.sources.length === 0 || ctx.routine.sources.includes('*')
      ? Array.from(new Set(availableSourceKeys))
      : ctx.routine.sources;
  const rowCounts: Record<string, number> = {};
  const queried: string[] = [];
  let totalRows = 0;

  for (const key of expanded) {
    if (!key || key === '*') continue;
    const res = await ctx.readAuthorizedDataSourceRows(key);
    if (res.authorized) {
      queried.push(key);
      rowCounts[key] = res.rows.length;
      totalRows += res.rows.length;
    }
  }

  const metrics: ReportSnapshotMetric[] = [
    {
      key: 'authorized_sources',
      label: { zh: '授权数据源数', en: 'Authorized Sources' },
      value: queried.length,
      formattedValue: String(queried.length),
      unit: 'count',
      tone: 'neutral',
    },
    {
      key: 'total_rows',
      label: { zh: '授权记录总数', en: 'Authorized Records' },
      value: totalRows,
      formattedValue: String(totalRows),
      unit: 'count',
      tone: totalRows > 0 ? 'positive' : 'neutral',
    },
  ];

  return {
    domainId: ctx.domainId,
    dataVersion: ctx.dataVersion,
    publishedAt: ctx.publishedAt,
    capturedAt,
    scopeSummary: {
      zh: `数据版本 ${ctx.dataVersion}`,
      en: `Data version ${ctx.dataVersion}`,
    },
    sourcesQueried: queried,
    rowCounts,
    metrics,
    sections: [],
  };
}

export async function executeReportRoutine(
  input: ReportRoutineExecutionInput,
): Promise<ReportRoutineExecutionOutput> {
  const nowFn = input.nowMs ?? (() => Date.now());
  const startedMs = nowFn();
  const startedAt = new Date(startedMs).toISOString();
  const runId = `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

  const snapshotCtx: ReportSnapshotComputeContext = {
    domainId: input.domainExtension.domainId,
    dataVersion: input.dataVersion,
    publishedAt: input.publishedAt,
    ownerUserId: input.routine.ownerUserId,
    principal: input.principal,
    effectivePermissions: input.effectivePermissions,
    routine: input.routine,
    readAuthorizedDataSourceRows: input.readAuthorizedDataSourceRows,
    readAuthorizedSliceRows: input.readAuthorizedSliceRows,
  };

  let snapshot: ReportDataSnapshot | null = null;
  const effectiveEnv = input.env ?? process.env;
  const aiEnabled = resolveReportAiEnabledFlag({
    explicitAiEnabled: input.aiEnabled,
    env: effectiveEnv,
    domainExtension: input.domainExtension as {
      readonly aiEnabled?: boolean;
      readonly features?: { readonly ai?: boolean; readonly aiEnabled?: boolean };
    },
  });
  const configuredProvider = aiEnabled
    ? resolveReportAiProviderConfig(effectiveEnv, input.routine.model)
    : null;
  const expectedAiMode: ReportRunAiMode = configuredProvider ? 'llm' : 'structured_fallback';

  const catalogSourceKeys = (input.domainExtension.dataSourceCatalog ?? []).map((ds) => ds.key);

  try {
    snapshot = input.domainExtension.reportSnapshotProvider
      ? await input.domainExtension.reportSnapshotProvider.computeSnapshot(snapshotCtx)
      : await buildGenericReportSnapshot(snapshotCtx, catalogSourceKeys);

    const analysis = await synthesizeReportAnalysis({
      routine: input.routine,
      snapshot,
      aiEnabled,
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    });

    const latestBeforeDelivery = await input.controlPlaneStore.getReportRoutine(input.routine.id);
    if (
      !latestBeforeDelivery ||
      latestBeforeDelivery.ownerUserId !== input.routine.ownerUserId ||
      latestBeforeDelivery.domainId !== input.routine.domainId
    ) {
      const completedMs = nowFn();
      const completedAt = new Date(completedMs).toISOString();
      const durationMs = Math.max(0, completedMs - startedMs);
      const unrecordedRun: ReportRunRecord = {
        runId,
        routineId: input.routine.id,
        domainId: input.routine.domainId,
        ownerUserId: input.routine.ownerUserId,
        trigger: input.trigger,
        status: 'skipped',
        summary: analysis.summary,
        snapshot,
        analysis,
        delivery: null,
        aiMode: analysis.aiMode,
        model: analysis.model,
        startedAt,
        completedAt,
        durationMs,
        error: null,
      };
      return {
        recorded: false,
        routine: null,
        run: unrecordedRun,
        delivery: null,
      };
    }

    if (input.leaseGuard) {
      const currentLease = await input.controlPlaneStore.getReportLease(input.leaseGuard.leaseKey);
      if (
        !currentLease ||
        currentLease.status !== 'acquired' ||
        currentLease.ownerId !== input.leaseGuard.ownerId ||
        currentLease.fenceToken !== input.leaseGuard.fenceToken
      ) {
        const completedMs = nowFn();
        const completedAt = new Date(completedMs).toISOString();
        const durationMs = Math.max(0, completedMs - startedMs);
        const abortedRun: ReportRunRecord = {
          runId,
          routineId: input.routine.id,
          domainId: input.routine.domainId,
          ownerUserId: input.routine.ownerUserId,
          trigger: input.trigger,
          status: 'skipped',
          summary: 'Lease ownership lost before delivery',
          snapshot,
          analysis,
          delivery: null,
          aiMode: analysis.aiMode,
          model: analysis.model,
          startedAt,
          completedAt,
          durationMs,
          error: 'Lease ownership lost before delivery',
        };
        return {
          recorded: false,
          routine: null,
          run: abortedRun,
          delivery: null,
          leaseLost: true,
        };
      }
    }

    const deliveryCheckedMs = nowFn();
    const deliveryCheckedAt = new Date(deliveryCheckedMs).toISOString();
    const deliveryRegistry = input.deliveryRegistry ?? createDefaultReportDeliveryRegistry();
    const deliveryPayload: ReportDeliveryPayload = {
      runId,
      routine: latestBeforeDelivery,
      trigger: input.trigger,
      status: 'success',
      dataVersion: input.dataVersion,
      publishedAt: input.publishedAt,
      startedAt,
      completedAt: deliveryCheckedAt,
      summary: analysis.summary,
      snapshot,
      analysis,
    };

    const effectiveDeliveryEnv = input.deliveryEnv ?? input.env;
    const effectiveDeliveryFetch = input.deliveryFetchImpl ?? input.fetchImpl;
    const deliveryResult = await deliveryRegistry.deliver(
      deliveryPayload,
      input.deliveryTarget ?? latestBeforeDelivery.destination,
      {
        domainId: input.routine.domainId,
        idempotencyKey:
          input.deliveryIdempotencyKey ??
          `${input.routine.domainId}:${input.routine.id}:${runId}`,
        ...(effectiveDeliveryEnv !== undefined ? { env: effectiveDeliveryEnv } : {}),
        ...(effectiveDeliveryFetch !== undefined ? { fetchImpl: effectiveDeliveryFetch } : {}),
        ...(input.deliveryResolveHostname !== undefined
          ? { resolveHostname: input.deliveryResolveHostname }
          : {}),
        ...(input.deliveryTimeoutMs !== undefined ? { timeoutMs: input.deliveryTimeoutMs } : {}),
        ...(input.allowPrivateNetworkUrls !== undefined
          ? { allowPrivateNetworkUrls: input.allowPrivateNetworkUrls }
          : {}),
        nowMs: nowFn,
      },
    );

    const completedMs = nowFn();
    const completedAt = new Date(completedMs).toISOString();
    const durationMs = Math.max(0, completedMs - startedMs);
    const deliveryFailed = deliveryResult.status === 'failed';
    const deliveryError = deliveryFailed
      ? deliveryResult.error || `Report delivery failed (${deliveryResult.channel})`
      : null;

    const runRecord: ReportRunRecord = {
      runId,
      routineId: input.routine.id,
      domainId: input.routine.domainId,
      ownerUserId: input.routine.ownerUserId,
      trigger: input.trigger,
      status: deliveryFailed ? 'failed' : 'success',
      summary: deliveryFailed ? `${analysis.summary} [Delivery failed: ${deliveryResult.channel}]` : analysis.summary,
      snapshot,
      analysis,
      delivery: deliveryResult,
      aiMode: analysis.aiMode,
      model: analysis.model,
      startedAt,
      completedAt,
      durationMs,
      error: deliveryError,
    };

    const persisted = await input.controlPlaneStore.recordReportRoutineRun(
      runRecord,
      (latest) => computeNextRunAtIso(latest.schedule, latest.enabled, completedMs),
      input.leaseGuard,
    );

    if (!persisted.recorded && input.leaseGuard) {
      const stillRoutine = await input.controlPlaneStore.getReportRoutine(input.routine.id);
      if (stillRoutine) {
        return {
          recorded: false,
          routine: null,
          run: runRecord,
          delivery: deliveryResult,
          leaseLost: true,
        };
      }
    }

    return {
      recorded: persisted.recorded,
      routine: persisted.routine,
      run: persisted.run ?? runRecord,
      delivery: deliveryResult,
    };
  } catch (err) {
    const completedMs = nowFn();
    const completedAt = new Date(completedMs).toISOString();
    const durationMs = Math.max(0, completedMs - startedMs);
    const rawError = err instanceof Error ? err.message : String(err);
    const errorMessage = redactReportSecrets(
      rawError,
      configuredProvider ? [configuredProvider.apiKey] : [],
    );

    const failedRun: ReportRunRecord = {
      runId,
      routineId: input.routine.id,
      domainId: input.routine.domainId,
      ownerUserId: input.routine.ownerUserId,
      trigger: input.trigger,
      status: 'failed',
      summary: errorMessage.slice(0, 140),
      snapshot,
      analysis: null,
      delivery: null,
      aiMode: expectedAiMode,
      model: configuredProvider?.model ?? null,
      startedAt,
      completedAt,
      durationMs,
      error: errorMessage,
    };

    const persisted = await input.controlPlaneStore.recordReportRoutineRun(
      failedRun,
      (latest) => computeNextRunAtIso(latest.schedule, latest.enabled, completedMs),
      input.leaseGuard,
    );

    if (!persisted.recorded && input.leaseGuard) {
      const stillRoutine = await input.controlPlaneStore.getReportRoutine(input.routine.id);
      if (stillRoutine) {
        return {
          recorded: false,
          routine: null,
          run: failedRun,
          delivery: null,
          leaseLost: true,
        };
      }
    }

    return {
      recorded: persisted.recorded,
      routine: persisted.routine,
      run: persisted.run ?? failedRun,
      delivery: null,
    };
  }
}
