import { join } from 'node:path';
import type { DomainSqlExecutor, SecurityEpochState } from '@local-bi/contracts';
import {
  ControlPlaneAuditLogger,
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  type ControlPlaneStore,
} from '../../control-plane/index.ts';
import {
  createDomainDbExecutor,
  createDomainDbHandleFromUrl,
  type DomainDbHandle,
} from '../domain-db.ts';
import type {
  ControlPlaneRuntime,
  CreateControlPlaneRuntimeContext,
  RuntimeSyncCoordinator,
  RuntimeSyncParticipant,
  RuntimeSyncParticipantSummary,
} from './types.ts';

export const SYNC_PARTICIPANT_PRIORITY = {
  SESSION_CACHE: 10,
  ORG_DIRECTORY: 20,
  STORAGE_POINTER: 25,
  POLICIES: 30,
  DCDN_CACHE: 40,
} as const;

interface RegisteredSyncParticipant {
  readonly participant: RuntimeSyncParticipant;
  readonly order: number;
}

/**
 * L1 Control-Plane runtime module: resolves `ControlPlaneStore`, `ControlPlaneAuditLogger`,
 * least-privilege `domainDb` handle, and owns the ordered, single-flight `RuntimeSyncCoordinator`.
 *
 * Higher runtime layers (L1 storage, L2 org-directory/dcdn, L3 permissions, L4 auth) register
 * hydration/invalidation participants via `syncCoordinator.registerParticipant(...)` so this
 * module never imports upward across layers.
 */
export function createControlPlaneRuntime(
  ctx: CreateControlPlaneRuntimeContext,
): ControlPlaneRuntime {
  const { authConfig, domainId, lakeRoot, nowMs, logger } = ctx;

  if (authConfig.controlPlane.driver === 'postgres' && !ctx.controlPlaneOptions?.store) {
    throw new Error(
      'CONTROL_PLANE_DRIVER=postgres requires options.controlPlane.store to be provided',
    );
  }

  let controlPlaneStore: ControlPlaneStore;
  if (ctx.controlPlaneOptions?.store) {
    controlPlaneStore = ctx.controlPlaneOptions.store;
  } else if (ctx.controlPlaneOptions?.statePath === null) {
    controlPlaneStore = new InMemoryControlPlaneStore({ nowMs });
  } else {
    const resolvedStatePath =
      ctx.controlPlaneOptions?.statePath ??
      authConfig.controlPlane.statePath ??
      (ctx.hasCustomSessionStore
        ? undefined
        : join(lakeRoot, '_platform', 'control-plane-state.json'));
    controlPlaneStore =
      resolvedStatePath !== undefined
        ? new FileControlPlaneStore({
            filePath: resolvedStatePath,
            nowMs,
            tokenEncryptionSecret: authConfig.sessionSecret,
          })
        : new InMemoryControlPlaneStore({ nowMs });
  }

  const auditLogger =
    ctx.controlPlaneOptions?.auditLogger ?? new ControlPlaneAuditLogger(controlPlaneStore);

  let domainDbHandle: DomainDbHandle | null = null;
  let domainDb: DomainSqlExecutor | null = null;
  if (ctx.domainDbOptions?.executor) {
    domainDb = createDomainDbExecutor({ executor: ctx.domainDbOptions.executor });
  } else {
    const domainDbUrl = ctx.domainDbOptions?.pgUrl?.trim() || authConfig.domainDatabaseUrl;
    if (domainDbUrl) {
      domainDbHandle = createDomainDbHandleFromUrl(domainDbUrl, {
        applicationName: `local-bi-domain:${domainId}`,
        ...(authConfig.controlPlane.pgUrl
          ? { controlPlanePgUrl: authConfig.controlPlane.pgUrl }
          : {}),
      });
      domainDb = domainDbHandle.executor;
    }
  }

  // Closure-private coordinator state — never exposed by mutable reference.
  const registered: RegisteredSyncParticipant[] = [];
  let registrationCounter = 0;
  let hydratePromise: Promise<void> | null = null;
  let hydrated = false;
  const inFlightByParticipantId = new Map<string, Promise<void>>();

  function getOrderedParticipants(): readonly RuntimeSyncParticipant[] {
    return [...registered]
      .sort((a, b) =>
        a.participant.priority !== b.participant.priority
          ? a.participant.priority - b.participant.priority
          : a.order - b.order,
      )
      .map((entry) => entry.participant);
  }

  function registerParticipant(participant: RuntimeSyncParticipant): () => void {
    const normalizedId = participant.id.trim();
    if (!normalizedId) {
      throw new Error('RuntimeSyncParticipant.id must be a non-empty string');
    }
    if (!Number.isFinite(participant.priority)) {
      throw new Error(`RuntimeSyncParticipant "${normalizedId}" priority must be a finite number`);
    }
    if (registered.some((entry) => entry.participant.id === normalizedId)) {
      throw new Error(`Duplicate RuntimeSyncParticipant id "${normalizedId}"`);
    }
    const entry: RegisteredSyncParticipant = {
      participant: { ...participant, id: normalizedId },
      order: registrationCounter++,
    };
    registered.push(entry);

    let removed = false;
    return () => {
      if (removed) {
        return;
      }
      removed = true;
      const idx = registered.indexOf(entry);
      if (idx >= 0) {
        registered.splice(idx, 1);
      }
    };
  }

  function listParticipants(): readonly RuntimeSyncParticipantSummary[] {
    return getOrderedParticipants().map((participant) => ({
      id: participant.id,
      priority: participant.priority,
    }));
  }

  function invalidateCaches(): void {
    for (const participant of getOrderedParticipants()) {
      if (!participant.onInvalidateCache) {
        continue;
      }
      try {
        participant.onInvalidateCache();
      } catch (err) {
        logger.warn('runtime_sync_cache_invalidation_failed', {
          participantId: participant.id,
          error: err,
        });
      }
    }
  }

  async function ensureHydrated(): Promise<void> {
    if (!hydratePromise) {
      hydratePromise = (async () => {
        const snapshot = getOrderedParticipants();
        const epochState = await controlPlaneStore.getSecurityEpoch();
        for (const participant of snapshot) {
          if (participant.onHydrate) {
            await participant.onHydrate({
              epochState,
              getSecurityEpoch: () => controlPlaneStore.getSecurityEpoch(),
            });
          }
        }
        hydrated = true;
      })().catch((err) => {
        hydratePromise = null;
        hydrated = false;
        throw err;
      });
    }
    await hydratePromise;
  }

  async function runSingleFlightSync(
    participant: RuntimeSyncParticipant,
    epochState: SecurityEpochState,
  ): Promise<void> {
    if (!participant.onSyncEpoch) {
      return;
    }
    const existing = inFlightByParticipantId.get(participant.id);
    if (existing) {
      await existing;
      return;
    }
    const flight = Promise.resolve(
      participant.onSyncEpoch({
        epochState,
        invalidateCaches,
      }),
    ).finally(() => {
      if (inFlightByParticipantId.get(participant.id) === flight) {
        inFlightByParticipantId.delete(participant.id);
      }
    });
    inFlightByParticipantId.set(participant.id, flight);
    await flight;
  }

  async function syncParticipantIfNeeded(
    participant: RuntimeSyncParticipant,
    currentEpoch: SecurityEpochState,
  ): Promise<SecurityEpochState> {
    if (!participant.onSyncEpoch) {
      return currentEpoch;
    }
    if (participant.needsSync && !participant.needsSync(currentEpoch)) {
      return currentEpoch;
    }
    await runSingleFlightSync(participant, currentEpoch);
    let latestEpoch = await controlPlaneStore.getSecurityEpoch();
    if (participant.needsSync && participant.needsSync(latestEpoch)) {
      await runSingleFlightSync(participant, latestEpoch);
      latestEpoch = await controlPlaneStore.getSecurityEpoch();
    }
    return latestEpoch;
  }

  async function syncControlPlaneEpoch(): Promise<SecurityEpochState> {
    await ensureHydrated();
    let epochState = await controlPlaneStore.getSecurityEpoch();
    const ordered = getOrderedParticipants();

    for (const participant of ordered) {
      epochState = await syncParticipantIfNeeded(participant, epochState);
    }

    for (const participant of ordered) {
      if (participant.recheckAfterSync) {
        epochState = await syncParticipantIfNeeded(participant, epochState);
      }
    }

    for (const participant of ordered) {
      if (participant.onApplyEpoch) {
        await participant.onApplyEpoch(epochState);
      }
    }

    return epochState;
  }

  const syncCoordinator: RuntimeSyncCoordinator = {
    registerParticipant,
    listParticipants,
    ensureHydrated,
    syncControlPlaneEpoch,
    invalidateCaches,
    isHydrated: () => hydrated,
  };

  async function close(): Promise<void> {
    await domainDbHandle?.close();
  }

  return {
    controlPlaneStore,
    auditLogger,
    domainDb,
    syncCoordinator,
    ensureHydrated,
    syncControlPlaneEpoch,
    close,
  };
}
