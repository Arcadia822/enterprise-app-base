import { join } from 'node:path';
import {
  extractExternalIdentities,
  normalizeAuthProviderId,
  type AuthUserIdentity,
  type DomainPermissionsCatalog,
} from '@local-bi/contracts';
import {
  buildArbitraryOrgTree,
  type ArbitraryOrgTree,
} from '../../auth/data-source-expression.ts';
import {
  buildUserIdAliases,
  resolveUserAliasEquivalenceGroup,
  type PermissionsOrgLookup,
} from '../../auth/permissions-resolver.ts';
import {
  ControlPlaneOrgDirectoryBridge,
  ControlPlaneSessionStoreBridge,
} from '../../control-plane/index.ts';
import {
  OrgSyncService,
  resolveDepartmentHierarchy,
  type DepartmentHierarchyNode,
  type OrgDirectoryStore,
  type ResolvedDepartmentHierarchy,
} from '../../org-sync/index.ts';
import {
  isPlainDirectoryRecord,
  nonEmptyDirectoryString,
} from '../sanitizers.ts';
import type {
  CreateOrgDirectoryRuntimeContext,
  OrgDirectoryRuntime,
  OrgUserIdentityInfo,
} from './types.ts';

const ORG_DIRECTORY_SYNC_PRIORITY = 20;

export function applyFeishuUserIdToIdentity(
  identity: AuthUserIdentity,
  feishuUserId: string | undefined,
): AuthUserIdentity {
  if (!feishuUserId) {
    return identity;
  }
  if (identity.attributes?.feishuUserId === feishuUserId) {
    return identity;
  }
  return {
    ...identity,
    attributes: {
      ...identity.attributes,
      feishuUserId,
    },
  };
}

/**
 * L2 Organization Directory runtime module: manages `OrgDirectoryStore`,
 * `ControlPlaneOrgDirectoryBridge`, `OrgSyncService`, identity/alias resolution,
 * Feishu user ID enrichment, org tree helpers, and single-flight background reconciliation.
 */
export function createOrgDirectoryRuntime(
  ctx: CreateOrgDirectoryRuntimeContext,
): OrgDirectoryRuntime {
  const {
    lakeRoot,
    authConfig,
    orgSyncOptions,
    controlPlaneStore,
    provider,
    activeProviderId,
    sessionStore,
    directoryFixtureUsers,
    permissionsCatalog,
    nowMs,
    logger,
    syncCoordinator,
    onFlushSessions,
    onReconcileApplied,
  } = ctx;

  const explicitOrgSnapshotPath = orgSyncOptions?.snapshotPath ?? authConfig.orgSync.snapshotPath;
  // When the control plane is PostgreSQL-backed, ControlPlaneOrgDirectoryBridge persists
  // org departments/users/cursors directly to PostgreSQL. The local lake snapshot file is
  // only a legacy local-file bootstrap/cache and must NOT be written by default in PG mode.
  const controlPlaneIsPostgres = authConfig.controlPlane.driver === 'postgres';
  const orgSnapshotPath: string | undefined =
    explicitOrgSnapshotPath ??
    (controlPlaneIsPostgres ? undefined : join(lakeRoot, '_platform', 'org-directory.json'));

  const orgStore: OrgDirectoryStore =
    orgSyncOptions?.store ?? new ControlPlaneOrgDirectoryBridge(controlPlaneStore);
  const orgBridge = orgStore instanceof ControlPlaneOrgDirectoryBridge ? orgStore : null;

  if (
    orgSnapshotPath !== undefined &&
    !orgSyncOptions?.store &&
    !orgBridge &&
    orgStore.listDepartments().length === 0 &&
    orgStore.listUsers().length === 0
  ) {
    try {
      const startupSnapshot = orgStore.loadSnapshot(orgSnapshotPath);
      if (startupSnapshot) {
        orgStore.importSnapshot(startupSnapshot);
      }
    } catch (err) {
      logger.warn('org_snapshot_load_failed', {
        snapshotPath: orgSnapshotPath,
        error: err,
      });
    }
  }

  const orgSyncService =
    orgSyncOptions?.service ??
    new OrgSyncService({
      provider,
      store: orgStore,
      sessionStore,
      circuitBreaker: orgSyncOptions?.circuitBreaker ?? {
        thresholdRatio: authConfig.orgSync.circuitBreakerMaxRatio,
        minBaseline: authConfig.orgSync.circuitBreakerMinBaseline,
      },
      nowMs,
      snapshotPath: orgSnapshotPath,
    });

  function extractOrgUserIdentityInfo(user: {
    readonly userId: string;
    readonly externalProvider?: string;
    readonly externalSubjectId?: string;
    readonly externalIdentities?: Readonly<Record<string, string>>;
    readonly attributes?: Record<string, unknown>;
  }): OrgUserIdentityInfo {
    const attrs = isPlainDirectoryRecord(user.attributes) ? user.attributes : {};
    const externalIdentities = extractExternalIdentities({
      userId: user.userId,
      externalProvider: user.externalProvider,
      externalSubjectId: user.externalSubjectId,
      externalIdentities: user.externalIdentities,
      attributes: attrs,
    });
    const openId =
      nonEmptyDirectoryString(attrs.openId) ??
      nonEmptyDirectoryString(attrs.open_id) ??
      nonEmptyDirectoryString(externalIdentities?.feishu_open_id) ??
      (externalIdentities?.feishu?.startsWith('ou_') ? externalIdentities.feishu : undefined);
    const unionId =
      nonEmptyDirectoryString(attrs.unionId) ??
      nonEmptyDirectoryString(attrs.union_id) ??
      nonEmptyDirectoryString(externalIdentities?.feishu_union_id) ??
      (externalIdentities?.feishu?.startsWith('on_') ? externalIdentities.feishu : undefined);
    const email = nonEmptyDirectoryString(attrs.email);
    const avatarUrl =
      nonEmptyDirectoryString(attrs.avatarUrl) ?? nonEmptyDirectoryString(attrs.avatar_url);
    const jobTitle =
      nonEmptyDirectoryString(attrs.jobTitle) ?? nonEmptyDirectoryString(attrs.job_title);
    const attrRoles = Array.isArray(attrs.roles)
      ? attrs.roles.filter((r): r is string => typeof r === 'string')
      : [];
    const extIdTokens: string[] = [];
    if (externalIdentities) {
      for (const [providerKey, subjectVal] of Object.entries(externalIdentities)) {
        extIdTokens.push(subjectVal);
        extIdTokens.push(`${providerKey}:${subjectVal}`);
      }
    }
    const tokens = [user.userId, user.externalSubjectId, openId, unionId, ...extIdTokens]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .flatMap((v) => buildUserIdAliases(v, user.externalProvider ?? activeProviderId));
    return {
      attrs,
      externalIdentities,
      openId,
      unionId,
      email,
      avatarUrl,
      jobTitle,
      attrRoles,
      tokens,
    };
  }

  function findOrgUserByIdentityTokens(
    tokens: readonly string[],
    orgLookup: PermissionsOrgLookup = orgStore,
    providerHint?: string,
  ): ReturnType<PermissionsOrgLookup['getUser']> {
    const normalizedHint = normalizeAuthProviderId(providerHint);
    const tokenLower = new Set(tokens.map((t) => t.toLowerCase()));
    const explicitPairs: Array<{ readonly provider: string; readonly subject: string }> = [];
    const bareTokens: string[] = [];
    for (const raw of tokens) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const colonIdx = trimmed.indexOf(':');
      const prefix =
        !trimmed.includes('@') && colonIdx > 0 && colonIdx < trimmed.length - 1
          ? normalizeAuthProviderId(trimmed.slice(0, colonIdx))
          : null;
      if (prefix) {
        explicitPairs.push({ provider: prefix, subject: trimmed.slice(colonIdx + 1) });
      } else {
        bareTokens.push(trimmed);
      }
    }

    for (const tok of tokens) {
      const direct = orgLookup.getUser(tok);
      if (direct) {
        const directProvider = normalizeAuthProviderId(direct.externalProvider);
        const directIsBare = !tok.includes(':') && !tok.includes('@');
        if (
          !directIsBare ||
          !normalizedHint ||
          !directProvider ||
          directProvider === normalizedHint ||
          direct.externalIdentities?.[normalizedHint] !== undefined
        ) {
          return direct;
        }
      }
    }

    for (const pair of explicitPairs) {
      const byExt = orgLookup.getUserByExternalSubject?.(pair.provider, pair.subject) ?? null;
      if (byExt) {
        return byExt;
      }
    }

    const scopedProvider = normalizedHint ?? activeProviderId;
    for (const bare of bareTokens) {
      if (bare.includes('@')) continue;
      const byExt = orgLookup.getUserByExternalSubject?.(scopedProvider, bare) ?? null;
      if (byExt) {
        return byExt;
      }
    }

    if (typeof (orgLookup as { listUsers?: unknown }).listUsers === 'function') {
      for (const candidate of (orgLookup as OrgDirectoryStore).listUsers()) {
        const info = extractOrgUserIdentityInfo(candidate);
        const candProvider = normalizeAuthProviderId(candidate.externalProvider);
        const sameOrUnknownProvider =
          !normalizedHint || !candProvider || candProvider === normalizedHint;
        if (sameOrUnknownProvider) {
          if (info.tokens.some((tok) => tokenLower.has(tok.toLowerCase()))) {
            return candidate;
          }
          continue;
        }
        const matchedExplicit = explicitPairs.some(
          (pair) =>
            (candProvider === pair.provider && candidate.externalSubjectId === pair.subject) ||
            info.externalIdentities?.[pair.provider] === pair.subject ||
            candidate.userId.toLowerCase() === `${pair.provider}:${pair.subject}`.toLowerCase(),
        );
        if (matchedExplicit) {
          return candidate;
        }
      }
    }
    return null;
  }

  function expandUserTokensWithEmails(rawUserId: string): Set<string> {
    const tokens = new Set<string>();
    const trimmed = rawUserId.trim();
    if (!trimmed) {
      return tokens;
    }
    const group = resolveUserAliasEquivalenceGroup(trimmed, orgStore, directoryFixtureUsers);
    for (const alias of [trimmed, group.canonicalUserId, ...group.aliases]) {
      const lower = alias.trim().toLowerCase();
      if (lower) {
        tokens.add(lower);
      }
    }
    const candidateUsers = [...(orgStore?.listUsers?.() ?? []), ...(directoryFixtureUsers ?? [])];
    for (const user of candidateUsers) {
      const attrs = (user.attributes ?? {}) as Record<string, unknown>;
      const userEmail =
        typeof attrs.email === 'string' && attrs.email.trim()
          ? attrs.email.trim().toLowerCase()
          : '';
      const userTokens = [
        user.userId,
        user.externalSubjectId,
        typeof attrs.openId === 'string' ? attrs.openId : undefined,
        typeof attrs.open_id === 'string' ? attrs.open_id : undefined,
        typeof attrs.unionId === 'string' ? attrs.unionId : undefined,
        typeof attrs.union_id === 'string' ? attrs.union_id : undefined,
        userEmail || undefined,
      ]
        .map((v) => v?.trim().toLowerCase() ?? '')
        .filter(Boolean);
      const matched = userTokens.some(
        (tok) =>
          tokens.has(tok) ||
          (tok.startsWith('feishu:')
            ? tokens.has(tok.slice('feishu:'.length))
            : tokens.has(`feishu:${tok}`)),
      );
      if (matched) {
        for (const tok of userTokens) {
          tokens.add(tok);
          if (!tok.includes('@')) {
            if (tok.startsWith('feishu:')) {
              tokens.add(tok.slice('feishu:'.length));
            } else {
              tokens.add(`feishu:${tok}`);
            }
          }
        }
      }
    }
    return tokens;
  }

  async function enrichOrgUserFeishuUserIdOnLogin(
    effectiveIdentity: AuthUserIdentity,
    exchangedIdentity: AuthUserIdentity,
  ): Promise<AuthUserIdentity> {
    const incomingFeishuUserId =
      typeof exchangedIdentity.attributes?.feishuUserId === 'string' &&
      exchangedIdentity.attributes.feishuUserId.trim().length > 0
        ? exchangedIdentity.attributes.feishuUserId.trim()
        : undefined;
    if (!incomingFeishuUserId) {
      return effectiveIdentity;
    }
    try {
      const existingOrgUser =
        orgStore.getUser(effectiveIdentity.userId) ??
        (effectiveIdentity.externalSubjectId
          ? orgStore.getUserByExternalSubject(
              effectiveIdentity.externalProvider ?? provider.providerId,
              effectiveIdentity.externalSubjectId,
            )
          : null);
      if (!existingOrgUser) {
        return applyFeishuUserIdToIdentity(effectiveIdentity, incomingFeishuUserId);
      }
      const currentFeishuUserId =
        typeof existingOrgUser.attributes?.feishuUserId === 'string' &&
        existingOrgUser.attributes.feishuUserId.trim().length > 0
          ? existingOrgUser.attributes.feishuUserId.trim()
          : undefined;
      if (currentFeishuUserId !== incomingFeishuUserId) {
        orgStore.upsertUser({
          ...existingOrgUser,
          attributes: {
            ...existingOrgUser.attributes,
            feishuUserId: incomingFeishuUserId,
          },
        });
        await orgBridge?.flush();
        if (explicitOrgSnapshotPath) {
          orgStore.saveSnapshotAtomic(explicitOrgSnapshotPath, provider.providerId, nowMs());
        }
      }
      return applyFeishuUserIdToIdentity(effectiveIdentity, incomingFeishuUserId);
    } catch (err) {
      logger.warn('feishu_user_id_enrichment_failed', {
        error: err,
      });
      return effectiveIdentity;
    }
  }

  function buildOrgTree(options?: {
    readonly orgLookup?: PermissionsOrgLookup;
    readonly catalog?: DomainPermissionsCatalog;
  }): ArbitraryOrgTree {
    return buildArbitraryOrgTree({
      orgStore: options?.orgLookup ?? orgStore,
      ...(options?.catalog ?? permissionsCatalog
        ? { catalog: options?.catalog ?? permissionsCatalog }
        : {}),
    });
  }

  function resolveDepartmentPath(
    primaryDeptId: string,
    ancestorDeptIds?: readonly string[],
    departments?:
      | readonly DepartmentHierarchyNode[]
      | ReadonlyMap<string, DepartmentHierarchyNode>,
  ): ResolvedDepartmentHierarchy {
    return resolveDepartmentHierarchy(
      primaryDeptId,
      departments ?? orgStore.listDepartments(),
      ancestorDeptIds,
    );
  }

  const shouldAutoReconcile =
    activeProviderId !== 'mock' &&
    Boolean(provider.supportsOrgSync) &&
    (orgSyncOptions?.autoReconcile ?? authConfig.orgSync.autoReconcile ?? false);
  const reconcileIntervalMs = Math.max(
    0,
    Math.trunc(orgSyncOptions?.reconcileIntervalMs ?? authConfig.orgSync.reconcileIntervalMs),
  );

  // Closure-private single-flight reconciliation promise — never exposed by mutable reference.
  let inFlightBackgroundReconcile: Promise<void> | null = null;

  const flushSessions =
    onFlushSessions ??
    (sessionStore instanceof ControlPlaneSessionStoreBridge
      ? () => sessionStore.flush()
      : undefined);

  function triggerBackgroundReconcile(): Promise<void> {
    if (inFlightBackgroundReconcile) {
      return inFlightBackgroundReconcile;
    }
    const promise = (async () => {
      try {
        await syncCoordinator?.ensureHydrated();
        const report = await orgSyncService.reconcileFull();
        if (report.applied) {
          await Promise.all([flushSessions?.(), orgBridge?.flush()]);
          syncCoordinator?.invalidateCaches();
          onReconcileApplied?.();
        }
      } catch (err) {
        logger.warn('background_org_reconcile_failed', {
          error: err,
        });
      }
    })().finally(() => {
      if (inFlightBackgroundReconcile === promise) {
        inFlightBackgroundReconcile = null;
      }
    });
    inFlightBackgroundReconcile = promise;
    return promise;
  }

  if (syncCoordinator) {
    syncCoordinator.registerParticipant({
      id: 'org-directory',
      priority: ORG_DIRECTORY_SYNC_PRIORITY,
      onHydrate: async () => {
        if (!orgBridge) {
          return;
        }
        await orgBridge.hydrate();
        if (!orgSyncOptions?.store && orgSnapshotPath !== undefined) {
          try {
            const diskSnapshot = orgBridge.loadSnapshot(orgSnapshotPath);
            if (diskSnapshot) {
              await orgBridge.syncSnapshot(diskSnapshot);
            }
          } catch (err) {
            logger.warn('org_snapshot_reconcile_failed', {
              snapshotPath: orgSnapshotPath,
              error: err,
            });
          }
        }
      },
      needsSync: (epochState) =>
        Boolean(orgBridge && (epochState.orgRevision ?? 1) > orgBridge.hydratedOrgRevision),
      onSyncEpoch: async ({ invalidateCaches }) => {
        if (!orgBridge) {
          return;
        }
        await orgBridge.hydrate();
        invalidateCaches();
      },
    });
  }

  return {
    orgSnapshotPath,
    orgStore,
    orgBridge,
    orgSyncService,
    shouldAutoReconcile,
    reconcileIntervalMs,
    extractOrgUserIdentityInfo,
    findOrgUserByIdentityTokens,
    expandUserTokensWithEmails,
    applyFeishuUserIdToIdentity,
    enrichOrgUserFeishuUserIdOnLogin,
    buildOrgTree,
    resolveDepartmentPath,
    triggerBackgroundReconcile,
    isBackgroundReconcileInFlight: () => inFlightBackgroundReconcile !== null,
  };
}
