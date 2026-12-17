import { randomUUID } from 'node:crypto';
import type { RollbackDrillReceipt } from '@local-bi/contracts';
import {
  assertSafeLakeIdentifier,
  ManifestIntegrityError,
  sanitizeObservabilityText,
  type FileReleasePointerStore,
} from '../lake/release-pointer.ts';
import type { ControlPlaneReleasePointerAdapter } from './adapters.ts';
import type { ControlPlaneAuditLogger } from './audit.ts';

export class RollbackDrillValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RollbackDrillValidationError';
  }
}

export class RollbackDrillConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RollbackDrillConflictError';
  }
}

export interface ExecuteRollbackDrillInput {
  readonly domainId: string;
  readonly pointerAdapter: ControlPlaneReleasePointerAdapter;
  readonly filePointerStore?: FileReleasePointerStore;
  readonly auditLogger?: ControlPlaneAuditLogger;
  readonly actorUserId?: string;
  readonly actorScope?: 'system' | 'admin';
  readonly permHash?: string | null;
  readonly targetVersion?: string;
  readonly dryRun?: boolean;
  readonly reason?: string;
  readonly verifyBytes?: boolean;
  readonly slaMs?: number;
  readonly onPointerSwitched?: () => void | Promise<void>;
}

const MIN_SLA_MS = 10;
const MAX_SLA_MS = 60_000;
const MAX_ROLLBACK_REASON_LENGTH = 512;

function computeElapsedMs(startNs: bigint, endNs: bigint): number {
  return Math.round(Number(endNs - startNs) / 1e4) / 100;
}

export async function executeRollbackDrill(
  input: ExecuteRollbackDrillInput,
): Promise<RollbackDrillReceipt> {
  assertSafeLakeIdentifier(input.domainId, 'domainId');

  const slaMs = input.slaMs ?? 1000;
  if (typeof slaMs !== 'number' || !Number.isFinite(slaMs) || slaMs < MIN_SLA_MS || slaMs > MAX_SLA_MS) {
    throw new RollbackDrillValidationError(
      `slaMs must be a finite number between ${MIN_SLA_MS} and ${MAX_SLA_MS}`,
    );
  }

  const trimmedTarget = input.targetVersion?.trim();
  if (trimmedTarget !== undefined && trimmedTarget.length > 0) {
    try {
      assertSafeLakeIdentifier(trimmedTarget, 'targetVersion');
    } catch {
      throw new RollbackDrillValidationError('Invalid targetVersion identifier');
    }
  }

  const dryRun = Boolean(input.dryRun ?? false);
  const verifyBytes = Boolean(input.verifyBytes ?? false);
  const actorUserId = input.actorUserId?.trim() || 'SYSTEM';
  const actorScope: 'system' | 'admin' =
    input.actorScope ?? (actorUserId === 'SYSTEM' ? 'system' : 'admin');
  const rawReason = input.reason?.trim() || (dryRun ? 'rollback-drill-dry-run' : 'rollback-drill');
  const reason = sanitizeObservabilityText(rawReason).slice(0, MAX_ROLLBACK_REASON_LENGTH);

  const startNs = process.hrtime.bigint();

  const current =
    (await input.pointerAdapter.hydrate(input.domainId)) ??
    (await input.pointerAdapter.readPointerAsync(input.domainId));
  if (!current || current.activeVersion === 'uninitialized') {
    throw new RollbackDrillConflictError(
      `No active release pointer found for domain: ${input.domainId}`,
    );
  }

  const fromVersion = current.activeVersion;
  const toVersion = trimmedTarget || current.previousVersion;
  if (!toVersion) {
    throw new RollbackDrillConflictError(
      `No rollback target version available for domain: ${input.domainId}`,
    );
  }
  try {
    assertSafeLakeIdentifier(toVersion, 'targetVersion');
  } catch {
    throw new RollbackDrillValidationError('Invalid targetVersion identifier');
  }
  if (toVersion === fromVersion) {
    throw new RollbackDrillConflictError(
      `Rollback target version "${toVersion}" must differ from active version "${fromVersion}"`,
    );
  }

  const toVerified = await input.pointerAdapter.verifyVersionIntegrity(input.domainId, toVersion, {
    verifyArtifacts: true,
    verifyBytes,
  });

  let fromManifestSha256: string | null = null;
  const verifiedArtifacts = toVerified.verifiedArtifacts;
  const existingFromManifest = await input.pointerAdapter.readActiveManifestAsync(input.domainId);
  if (existingFromManifest !== null) {
    const fromVerified = await input.pointerAdapter.verifyVersionIntegrity(
      input.domainId,
      fromVersion,
      {
        verifyArtifacts: true,
        verifyBytes,
      },
    );
    fromManifestSha256 = fromVerified.manifestSha256;
  }

  const drillId = `drill-${randomUUID()}`;
  const executedAt = new Date().toISOString();

  if (dryRun) {
    const elapsedMs = computeElapsedMs(startNs, process.hrtime.bigint());
    return {
      drillId,
      domainId: input.domainId,
      ok: true,
      dryRun: true,
      mutated: false,
      fromVersion,
      toVersion,
      activeVersionAfter: current.activeVersion,
      previousVersionAfter: current.previousVersion ?? null,
      pointerRevisionAfter: current.pointerRevision ?? null,
      elapsedMs,
      slaMs,
      withinSla: elapsedMs <= slaMs,
      immutableArtifactsIntact: true,
      fromManifestSha256,
      toManifestSha256: toVerified.manifestSha256,
      verifiedArtifacts,
      reason,
      executedAt,
      actorScope,
    };
  }

  const switched = await input.pointerAdapter.rollbackPointer(
    input.domainId,
    toVersion,
    actorUserId,
    {
      reason,
      verifyBytes,
    },
  );
  if (input.onPointerSwitched) {
    await input.onPointerSwitched();
  }

  const readBack = await input.pointerAdapter.readPointerAsync(input.domainId);
  if (!readBack || readBack.activeVersion !== toVersion) {
    throw new RollbackDrillConflictError(
      `Release pointer read-back verification failed: expected "${toVersion}", got "${readBack?.activeVersion ?? 'null'}"`,
    );
  }

  const toAfter = await input.pointerAdapter.verifyVersionIntegrity(input.domainId, toVersion, {
    verifyArtifacts: true,
    verifyBytes,
    expectedManifestSha256: toVerified.manifestSha256,
  });
  let fromIntact = true;
  if (fromManifestSha256 !== null) {
    const fromAfter = await input.pointerAdapter.verifyVersionIntegrity(
      input.domainId,
      fromVersion,
      {
        verifyArtifacts: true,
        verifyBytes,
        expectedManifestSha256: fromManifestSha256,
      },
    );
    fromIntact = fromAfter.manifestSha256 === fromManifestSha256;
  }
  const immutableArtifactsIntact =
    fromIntact && toAfter.manifestSha256 === toVerified.manifestSha256;

  const elapsedMs = computeElapsedMs(startNs, process.hrtime.bigint());
  const withinSla = elapsedMs <= slaMs;

  const receipt: RollbackDrillReceipt = {
    drillId,
    domainId: input.domainId,
    ok: immutableArtifactsIntact,
    dryRun: false,
    mutated: true,
    fromVersion,
    toVersion,
    activeVersionAfter: readBack.activeVersion,
    previousVersionAfter: readBack.previousVersion ?? null,
    pointerRevisionAfter: readBack.pointerRevision ?? switched.pointerRevision ?? null,
    elapsedMs,
    slaMs,
    withinSla,
    immutableArtifactsIntact,
    fromManifestSha256,
    toManifestSha256: toVerified.manifestSha256,
    verifiedArtifacts,
    reason,
    executedAt,
    actorScope,
  };

  if (input.auditLogger) {
    await input.auditLogger.logEvent({
      actorUserId,
      eventAction: 'RELEASE_POINTER_ROLLBACK_DRILL',
      channel: 'ADMIN_API',
      resourceKind: 'data_release_pointer',
      permHash: input.permHash ?? null,
      decision: 'ALLOW',
      detail: {
        drillId: receipt.drillId,
        domainId: receipt.domainId,
        fromVersion: receipt.fromVersion,
        toVersion: receipt.toVersion,
        activeVersionAfter: receipt.activeVersionAfter,
        pointerRevisionAfter: receipt.pointerRevisionAfter,
        elapsedMs: receipt.elapsedMs,
        slaMs: receipt.slaMs,
        withinSla: receipt.withinSla,
        immutableArtifactsIntact: receipt.immutableArtifactsIntact,
        reason: receipt.reason,
      },
    });
  }

  if (input.filePointerStore) {
    try {
      input.filePointerStore.appendRollbackDrill(input.domainId, receipt);
    } catch (err) {
      if (err instanceof ManifestIntegrityError) {
        throw err;
      }
    }
  }

  return receipt;
}
