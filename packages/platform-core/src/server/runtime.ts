import {
  createHash,
  randomUUID,
} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {
  join,
  sep,
} from 'node:path';

import {
  DEFAULT_FALLBACK_ROLE_ID,
  PLATFORM_ADMIN_ROLE_ID,
  extractExternalIdentities,
  normalizeAuthProviderId,
  AuthJwtClaims,
  AuthorizationPdp,
  AuthProviderId,
  AuthRefreshResponse,
  AuthSessionView,
  AuthUserIdentity,
  CerbosPrincipal,
  DeclarativeCerbosPolicy,
  DomainPermissionsCatalog,
  EffectiveDataSourcePermission,
  EffectivePermissionsResponse,
  ErrorCode,
  type McpStarterDataSourceDescriptor,
  type PermissionRuleV2,
  type PermissionsPolicyConfig,
  ProtectedAdminSummary,
  type ReportRoutineRecord,
  type ReportRoutineRunResponse,
  type ReportRunRecord,
  type ReportRunTrigger,
  SecurityEpochState,
  StatusViewerRole,
} from '@local-bi/contracts';
import { createLogger, resolveLogLevel } from '@local-bi/logs';
import { resolveAuthConfigFromEnv } from '../auth/config.ts';
import {
  formatSetCookie,
  getOauthTxCookieName,
  getSessionCookieName,
  parseCookieHeader,
  signSessionCookieValue,
  verifySessionCookieValue,
} from '../auth/cookies.ts';

import {
  DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
  deriveEdgeSigningKey,
  EdgeSignatureMetricsCollector,
} from '../auth/edge-signature.ts';
import {
  assertValidDcdnRoutingPolicy,
  DEFAULT_DCDN_ROUTING_POLICY,
  type DcdnRuntimeConfig,
} from '../dcdn/routing-policy.ts';
import {
  createFeishuIdentityProvider,
} from '../auth/feishu-provider.ts';
import {
  defaultAuthProviderRegistry,
} from '../auth/provider-registry.ts';

import {
  createAgentGuideRegistry,
} from '../agent-guide/index.ts';
import {
  GUEST_USER_ID,
  isGuestSession,
} from '../auth/guest-session.ts';
import {
  signAccessJwt,
  verifyAccessJwt,
  verifyMcpJwt,
} from '../auth/jwt.ts';
import {
  authenticateMcpRequest,
  authenticateRequest,
  type AuthenticateRequestResult,
} from '../auth/middleware.ts';
import {
  createMockIdentityProvider,
  type MockAuthCustomization,
  type MockProviderOptions,
} from '../auth/mock-provider.ts';
import {
  ControlPlaneOAuthTransactionStore,
} from '../auth/oauth-state.ts';
import {
  buildUserIdAliases,
  BUILTIN_ADMIN_ROLE,
  BUILTIN_DEFAULT_ROLE,
  collectRuleScopeUserTokens,
  createDefaultPermissionsConfig,
  hasAssignedPlatformAdminRole,
  isReservedSuperAdminRoleIdOrName,
  isUserAllowedToLogin,
  resolveUserAllowlistDeptTokens,
  normalizePermissionsPolicyConfig,
  resolveEffectivePermissions,
  resolveEffectivePermissionsWithAttribution,
  resolveUserAliasEquivalenceGroup,
  type PermissionsOrgLookup,
} from '../auth/permissions-resolver.ts';
import {
  buildArbitraryOrgTree,
  computeDataSourceExpressionsHash,
  excludeRowColumns,
  extractPrincipalDataSourcePermissions,
  hasActiveDataSourceExpressions,
  hasScopedDataSourcePolicy,
  projectRowToAllowedColumns,
} from '../auth/data-source-expression.ts';
import type { ServerIdentityOrgProvider } from '../auth/provider-types.ts';
import {
  resolveAllowedRequestOrigin,
} from '../auth/request-origin.ts';
import {
  computeUserPermHash,
  type PlatformSession,
  type SessionStore,
} from '../auth/session-store.ts';
import {
  buildCerbosPrincipal,
  CerbosUnavailableError,
  computeCompiledWhereHash,
  createPlatformPolicyDecisionPoint,
  DEFAULT_PLATFORM_POLICIES,
  filterRowsByCerbosPlan,
  intersectCompiledWhere,
  InvalidDrilldownFilterError,
  isInProcessDeclarativePolicyEngine,
  TwoLayerAuthorizer,
  V3PermissionsPdp,
  type CerbosPlanInput,
  type CerbosRuntimeEnv,
  type CerbosService,
  type CompiledDuckDbWhere,
} from '../cerbos/index.ts';
import {
  ControlPlaneAuditLogger,
  ControlPlaneOrgDirectoryBridge,
  ControlPlaneReleasePointerAdapter,
  ControlPlaneSessionStoreBridge,
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  type ControlPlaneStore,
  type PersistedSessionRecord,
} from '../control-plane/index.ts';
import {
  createStarterAuthorizedDataReader,
  STARTER_MAX_SCAN_ROWS,
} from '../mcp/starter-tools.ts';
import {
  computeNextRunAtIso,
  createDefaultReportDeliveryRegistry,
  createReportRoutineScheduler,
  executeReportRoutine,
  resolveReportCronSecrets,
  runReportScheduleTick,
  type ReportDeliveryRegistry,
  type ReportRoutineScheduler,
} from '../reports/index.ts';
import {
  createObjectStorageFromConfig,
  ObjectNotFoundError,
  UnsafeStorageKeyError,
  type ObjectStorageAdapter,
} from '../lake/object-storage.ts';
import {
  FileReleasePointerStore,
  ManifestIntegrityError,
  verifySliceBytesAgainstManifest,
} from '../lake/release-pointer.ts';
import {
  buildMcpUnauthorizedHeaders,
  buildMcpUnauthorizedPayload,
  createMcpToolRegistry,
  MCP_PROTOCOL_VERSION,
  resolveMcpServerInfo,
} from '../mcp/index.ts';
import {
  OrgSyncService,
  type OrgDirectoryStore,
} from '../org-sync/index.ts';
import {
  compileGenericDataSourcePermissionsWhere,
  filterRowsWithGenericDataSourcePermissions,
} from '../permissions/index.ts';
import type {
  DomainSqlExecutor,
  PlatformRequestAuthMethod,
} from '@local-bi/contracts';
import {
  createDomainDbExecutor,
  createDomainDbHandleFromUrl,
  type DomainDbHandle,
} from './domain-db.ts';
import {
  extractBrowserLabel,
  isMockProvider,
  PRUNED_SLICE_CACHE_MAX_ENTRIES,
  SESSION_BROWSER_LABEL_CACHE_MAX,
  sendAuthFailure,
  sendError,
  sendJson,
  toSessionView,
} from './http-helpers.ts';
import {
  isLayer2SliceDescriptor,
  isPlainDirectoryRecord,
  nonEmptyDirectoryString,
  parseJsonSliceRows,
  resolveManifestSliceArtifact,
  SlicePrunerUnavailableError,
  type PrunedSliceCacheEntry,
} from './sanitizers.ts';
import type {
  ApiDomainExtensionWithBackendSpi,
  PlatformServerOptions,
} from './types.ts';

function parseOptionalBooleanEnv(raw: string | undefined): boolean | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  return undefined;
}

export function resolveAiEnabledFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): boolean | undefined {
  const explicit = parseOptionalBooleanEnv(env.PLATFORM_AI_ENABLED);
  if (explicit !== undefined) {
    return explicit;
  }
  return parseOptionalBooleanEnv(env.AI_ENABLED);
}

export function resolvePlatformAiEnabled(options: PlatformServerOptions): boolean {
  if (typeof options.aiEnabled === 'boolean') {
    return options.aiEnabled;
  }
  const ext = options.domainExtension as ApiDomainExtensionWithBackendSpi;
  if (typeof ext.features?.aiEnabled === 'boolean') {
    return ext.features.aiEnabled;
  }
  if (typeof ext.features?.ai === 'boolean') {
    return ext.features.ai;
  }
  if (typeof ext.aiEnabled === 'boolean') {
    return ext.aiEnabled;
  }
  return true;
}

function resolveEffectiveMockProviderOptions(
  authMock: MockProviderOptions | undefined,
  domainMockAuth: MockAuthCustomization | undefined,
): MockProviderOptions | undefined {
  if (!authMock && !domainMockAuth) {
    return undefined;
  }
  return {
    ...(domainMockAuth ?? {}),
    ...(authMock ?? {}),
  };
}

export function createPlatformServerRuntime(options: PlatformServerOptions) {
  const { domainExtension, lakeRoot } = options;
  const logger =
    options.logger ??
    createLogger({
      service: 'platform-core',
      domainId: domainExtension.domainId,
      level: resolveLogLevel(process.env.LOG_LEVEL),
    });
  const domainSpi = domainExtension as ApiDomainExtensionWithBackendSpi;
  const aiEnabled = resolvePlatformAiEnabled(options);
  const customDefaultPermissionsFactory =
    options.createDefaultPermissionsConfig ??
    (typeof domainSpi.createDefaultPermissionsConfig === 'function'
      ? domainSpi.createDefaultPermissionsConfig
      : undefined);
  const hasCustomDefaultPermissionsHook = typeof customDefaultPermissionsFactory === 'function';
  const domainSlices = domainExtension.slices ?? [];
  const domainColumnWhitelists = domainExtension.columnWhitelists ?? {};
  const domainMcpTools = domainExtension.mcpTools ?? [];
  const mcpRegistry = createMcpToolRegistry(domainExtension);
  const mcpServerInfo = resolveMcpServerInfo({
    configuredName: options.mcp?.serverName,
    configuredVersion: options.mcp?.serverVersion,
    domainServerInfo: domainExtension.mcpServerInfo,
  });
  const authConfig = options.auth?.config ?? resolveAuthConfigFromEnv({});
  const defaultAgentGuideClientId = authConfig.mcp.allowedClientIds.includes('bi-mcp-cli')
    ? 'bi-mcp-cli'
    : (authConfig.mcp.allowedClientIds[0] ?? 'bi-mcp-cli');
  const agentGuideRegistry = createAgentGuideRegistry({
    domainExtension,
    mcpServerInfo,
    defaultClientId: defaultAgentGuideClientId,
  });
  if (authConfig.controlPlane.driver === 'postgres' && !options.controlPlane?.store) {
    throw new Error(
      'CONTROL_PLANE_DRIVER=postgres requires options.controlPlane.store to be provided',
    );
  }

  const nowMs = options.auth?.nowMs ?? (() => Date.now());
  const serverStartedAtMs = nowMs();

  let controlPlaneStore: ControlPlaneStore;
  if (options.controlPlane?.store) {
    controlPlaneStore = options.controlPlane.store;
  } else if (options.controlPlane?.statePath === null) {
    controlPlaneStore = new InMemoryControlPlaneStore({ nowMs });
  } else {
    const resolvedStatePath =
      options.controlPlane?.statePath ??
      authConfig.controlPlane.statePath ??
      (options.auth?.sessionStore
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
    options.controlPlane?.auditLogger ?? new ControlPlaneAuditLogger(controlPlaneStore);

  const filePointerStore = new FileReleasePointerStore(lakeRoot);
  const objectStorage: ObjectStorageAdapter | undefined =
    options.objectStorage ??
    (authConfig.objectStorage.driver !== 'local' || authConfig.objectStorage.prefix.length > 0
      ? createObjectStorageFromConfig(authConfig.objectStorage, { lakeRoot })
      : undefined);
  const pointerAdapter = new ControlPlaneReleasePointerAdapter(
    filePointerStore,
    controlPlaneStore,
    objectStorage ? { objectStorage } : {},
  );

  const sessionStore: SessionStore =
    options.auth?.sessionStore ??
    new ControlPlaneSessionStoreBridge(controlPlaneStore, { nowMs });
  const sessionBridge =
    sessionStore instanceof ControlPlaneSessionStoreBridge ? sessionStore : null;
  const sessionBrowserLabelById = new Map<string, string>();
  const recordBrowserSessionLabel = (
    sessionId: string,
    userAgentHeader: string | string[] | undefined,
  ): void => {
    const label = extractBrowserLabel(userAgentHeader);
    if (label === '浏览器') {
      return;
    }
    if (sessionBrowserLabelById.size >= SESSION_BROWSER_LABEL_CACHE_MAX) {
      const oldestKey = sessionBrowserLabelById.keys().next().value;
      if (oldestKey !== undefined) {
        sessionBrowserLabelById.delete(oldestKey);
      }
    }
    sessionBrowserLabelById.set(sessionId, label);
  };
  const oauthStore =
    options.auth?.oauthTransactionStore ??
    new ControlPlaneOAuthTransactionStore(controlPlaneStore);
  const allowSimulateRevoked =
    options.auth?.allowSimulateRevoked ?? authConfig.allowSimulateRevoked;

  const providerRegistry = options.auth?.providerRegistry ?? defaultAuthProviderRegistry;
  const effectiveMockOptions = resolveEffectiveMockProviderOptions(
    options.auth?.mock,
    domainSpi.mockAuth,
  );
  const provider: ServerIdentityOrgProvider =
    options.auth?.provider ??
    (authConfig.providerId === 'feishu' && authConfig.feishu
      ? createFeishuIdentityProvider(authConfig.feishu)
      : authConfig.providerId === 'mock' &&
          effectiveMockOptions !== undefined &&
          !options.auth?.providerRegistry
        ? createMockIdentityProvider(effectiveMockOptions)
        : providerRegistry.resolve(authConfig));

  const activeProviderId: AuthProviderId =
    normalizeAuthProviderId(provider.providerId) ?? provider.providerId;
  const knownAuthProviderIds = new Set<string>([
    ...providerRegistry.listProviderIds(),
    activeProviderId,
  ]);
  const mockLoginAllowed = activeProviderId === 'mock' && authConfig.allowMockLogin !== false;

  const explicitOrgSnapshotPath =
    options.orgSync?.snapshotPath ?? authConfig.orgSync.snapshotPath;
  // When the control plane is PostgreSQL-backed, ControlPlaneOrgDirectoryBridge persists
  // org departments/users/cursors directly to PostgreSQL. The local lake snapshot file is
  // only a legacy local-file bootstrap/cache and must NOT be written by default in PG mode
  // (container /app is often read-only/non-writable for non-root; writing there would fail
  // background reconciliation with EACCES). Explicit snapshotPath overrides remain honored.
  const controlPlaneIsPostgres = authConfig.controlPlane.driver === 'postgres';
  const orgSnapshotPath: string | undefined =
    explicitOrgSnapshotPath ??
    (controlPlaneIsPostgres ? undefined : join(lakeRoot, '_platform', 'org-directory.json'));

  const orgStore: OrgDirectoryStore =
    options.orgSync?.store ?? new ControlPlaneOrgDirectoryBridge(controlPlaneStore);
  const orgBridge =
    orgStore instanceof ControlPlaneOrgDirectoryBridge ? orgStore : null;

  if (
    orgSnapshotPath !== undefined &&
    !options.orgSync?.store &&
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
    options.orgSync?.service ??
    new OrgSyncService({
      provider,
      store: orgStore,
      sessionStore,
      circuitBreaker: options.orgSync?.circuitBreaker ?? {
        thresholdRatio: authConfig.orgSync.circuitBreakerMaxRatio,
        minBaseline: authConfig.orgSync.circuitBreakerMinBaseline,
      },
      nowMs,
      snapshotPath: orgSnapshotPath,
    });

  const cerbosConfig = options.cerbos?.config ?? authConfig.cerbos;
  const hasDomainPermissionsCatalog = Boolean(
    domainExtension.permissionsCatalog &&
      (domainExtension.permissionsCatalog.pages.length > 0 ||
        domainExtension.permissionsCatalog.dataSources.length > 0),
  );
  const defaultMenus: readonly string[] | undefined =
    domainExtension.cerbos?.defaultMenus ??
    (domainExtension.permissionsCatalog?.pages.length
      ? domainExtension.permissionsCatalog.pages.map((p) => p.id)
      : undefined);
  const pdpActive = Boolean(
    options.cerbos?.service ||
      options.cerbos?.config ||
      domainExtension.cerbos ||
      hasDomainPermissionsCatalog ||
      hasCustomDefaultPermissionsHook ||
      domainSlices.some(isLayer2SliceDescriptor) ||
      Boolean(domainExtension.dataSourceCatalog?.length) ||
      cerbosConfig.externalCerbosEnabled ||
      cerbosConfig.mode === 'http',
  );
  const cerbosActive = pdpActive;
  const cerbosRuntimeEnv: CerbosRuntimeEnv =
    options.cerbos?.runtimeEnv ?? cerbosConfig.runtimeEnv;
  const initialPolicies: readonly DeclarativeCerbosPolicy[] = [
    ...DEFAULT_PLATFORM_POLICIES,
    ...(domainExtension.cerbos?.policies ?? []),
  ];
  const pdp: AuthorizationPdp = createPlatformPolicyDecisionPoint({
    config: cerbosConfig,
    ...(options.cerbos?.service ? { service: options.cerbos.service } : {}),
    catalog: domainExtension.permissionsCatalog,
    slices: domainSlices,
    dataSourceCatalog: domainExtension.dataSourceCatalog,
    columnWhitelists: domainColumnWhitelists,
    declarativePolicies: initialPolicies,
    defaultMenus,
  });
  const cerbosService: CerbosService = options.cerbos?.service ?? pdp;
  const authorizer = pdpActive ? new TwoLayerAuthorizer(cerbosService) : null;
  const permissionsAuthorizer = authorizer ?? new TwoLayerAuthorizer(cerbosService);

  const sessionCookieName = getSessionCookieName(authConfig.cookieSecure);
  const oauthTxCookieName = getOauthTxCookieName(authConfig.cookieSecure);
  const edgeSignatureTtlSeconds =
    authConfig.edgeSignatureTtlSeconds ?? DEFAULT_EDGE_SIGNATURE_TTL_SECONDS;
  const edgeSigningKey =
    authConfig.edgeSigningSecret ?? deriveEdgeSigningKey(authConfig.sessionSecret);
  const dcdnConfig: DcdnRuntimeConfig = {
    enabled: options.dcdn?.enabled ?? authConfig.dcdn?.enabled ?? false,
    edgeSlicePathStyle:
      options.dcdn?.edgeSlicePathStyle ?? authConfig.dcdn?.edgeSlicePathStyle ?? 'domain_first',
    enforceActiveVersion:
      options.dcdn?.enforceActiveVersion ?? authConfig.dcdn?.enforceActiveVersion ?? false,
  };
  const dcdnPolicy = assertValidDcdnRoutingPolicy(
    options.dcdn?.policy ?? DEFAULT_DCDN_ROUTING_POLICY,
  );
  const dcdnMetrics = options.dcdn?.metrics ?? new EdgeSignatureMetricsCollector();
  const sliceSecurityHeaders: Record<string, string> = {
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  };
  const prunedSliceCache = new Map<string, PrunedSliceCacheEntry>();
  const latestCacheKeyByArtifact = new Map<string, string>();

  function computeEffectiveSliceWhereHash(
    compiledWhere: CompiledDuckDbWhere,
    dataSourceExpressionsHash?: string,
  ): string {
    const baseHash = computeCompiledWhereHash(compiledWhere);
    if (!dataSourceExpressionsHash) {
      return baseHash;
    }
    return createHash('sha256')
      .update(`${baseHash}:${dataSourceExpressionsHash}`, 'utf8')
      .digest('hex')
      .slice(0, 16);
  }

  function computeSlicePolicyHash(input: {
    readonly dsPerms: Readonly<Record<string, EffectiveDataSourcePermission>> | null | undefined;
    readonly hasActiveExpr: boolean;
    readonly allowedColumns?: readonly string[] | null;
    readonly excludedColumns?: readonly string[] | null;
    readonly hasHookFilter: boolean;
    readonly effectivePermissions?: EffectivePermissionsResponse | null;
  }): string | undefined {
    if (
      !input.hasActiveExpr &&
      !input.allowedColumns &&
      !(input.excludedColumns && input.excludedColumns.length > 0) &&
      !input.hasHookFilter
    ) {
      return undefined;
    }
    const parts: Record<string, unknown> = {};
    if (input.hasActiveExpr || input.hasHookFilter) {
      parts.ds = computeDataSourceExpressionsHash(input.dsPerms);
    }
    if (input.allowedColumns) {
      parts.cols = [...input.allowedColumns].sort();
    }
    if (input.excludedColumns && input.excludedColumns.length > 0) {
      parts.exclCols = [...input.excludedColumns].sort();
    }
    if (input.hasHookFilter && input.effectivePermissions) {
      parts.pages = [...input.effectivePermissions.allowedPages].sort();
      parts.vars = input.effectivePermissions.variables;
      parts.pageVars = input.effectivePermissions.pageVariables ?? null;
    }
    return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex').slice(0, 16);
  }

  function getPrunedSliceCache(
    baseKey: string,
    policyRevision: number,
    expectedWhereHash?: string,
  ): PrunedSliceCacheEntry | null {
    const fullKey = expectedWhereHash
      ? `${baseKey}:${expectedWhereHash}`
      : latestCacheKeyByArtifact.get(baseKey);
    if (!fullKey) {
      return null;
    }
    const entry = prunedSliceCache.get(fullKey);
    if (!entry) {
      if (!expectedWhereHash) {
        latestCacheKeyByArtifact.delete(baseKey);
      }
      return null;
    }
    if (
      entry.expiresAtMs <= nowMs() ||
      entry.policyRevision !== policyRevision ||
      (expectedWhereHash !== undefined && entry.whereHash !== expectedWhereHash) ||
      entry.whereHash !==
        computeEffectiveSliceWhereHash(entry.compiledWhere, entry.dataSourceExpressionsHash)
    ) {
      prunedSliceCache.delete(fullKey);
      if (latestCacheKeyByArtifact.get(baseKey) === fullKey) {
        latestCacheKeyByArtifact.delete(baseKey);
      }
      return null;
    }
    prunedSliceCache.delete(fullKey);
    prunedSliceCache.set(fullKey, entry);
    return entry;
  }

  function setPrunedSliceCache(baseKey: string, entry: PrunedSliceCacheEntry): void {
    const fullKey = `${baseKey}:${entry.whereHash}`;
    if (prunedSliceCache.has(fullKey)) {
      prunedSliceCache.delete(fullKey);
    }
    while (prunedSliceCache.size >= PRUNED_SLICE_CACHE_MAX_ENTRIES) {
      const oldestKey = prunedSliceCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      prunedSliceCache.delete(oldestKey);
    }
    prunedSliceCache.set(fullKey, entry);
    if (latestCacheKeyByArtifact.size >= PRUNED_SLICE_CACHE_MAX_ENTRIES) {
      const oldestBase = latestCacheKeyByArtifact.keys().next().value;
      if (oldestBase !== undefined) {
        latestCacheKeyByArtifact.delete(oldestBase);
      }
    }
    latestCacheKeyByArtifact.set(baseKey, fullKey);
  }

  function clearPrunedSliceCache(): void {
    prunedSliceCache.clear();
    latestCacheKeyByArtifact.clear();
  }

  function getPermissionsCatalog(): DomainPermissionsCatalog {
    return (
      domainExtension.permissionsCatalog ?? {
        pages: [],
        departmentOptions: [],
        dataSources: [],
      }
    );
  }

  function extractOrgUserIdentityInfo(user: {
    readonly userId: string;
    readonly externalProvider?: string;
    readonly externalSubjectId?: string;
    readonly externalIdentities?: Readonly<Record<string, string>>;
    readonly attributes?: Record<string, unknown>;
  }) {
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

  function collectConfiguredAdminLists(): {
    readonly adminSubjectIds: readonly string[];
    readonly adminEmails: readonly string[];
  } {
    const subjects = new Set<string>();
    const emails = new Set<string>();
    for (const list of [
      authConfig.adminSubjectIds,
      authConfig.feishu?.adminSubjectIds,
      authConfig.oidc?.adminSubjectIds,
    ]) {
      for (const raw of list ?? []) {
        const trimmed = raw.trim();
        if (trimmed) subjects.add(trimmed);
      }
    }
    for (const list of [
      authConfig.adminEmails,
      authConfig.feishu?.adminEmails,
      authConfig.oidc?.adminEmails,
    ]) {
      for (const raw of list ?? []) {
        const trimmed = raw.trim().toLowerCase();
        if (trimmed) emails.add(trimmed);
      }
    }
    return {
      adminSubjectIds: Array.from(subjects),
      adminEmails: Array.from(emails),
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

  function isIdentityConfiguredAdmin(
    identity: {
      readonly externalProvider?: string;
      readonly externalSubjectId?: string;
      readonly externalIdentities?: Readonly<Record<string, string>>;
      readonly userId?: string;
      readonly openId?: string;
      readonly unionId?: string;
      readonly email?: string | null;
    },
    orgLookup: PermissionsOrgLookup = orgStore,
  ): boolean {
    const extIds = extractExternalIdentities({
      userId: identity.userId,
      externalProvider: identity.externalProvider,
      externalSubjectId: identity.externalSubjectId,
      externalIdentities: identity.externalIdentities,
      openId: identity.openId,
      unionId: identity.unionId,
    });
    const extTokens: string[] = [];
    if (extIds) {
      for (const [providerKey, subjectVal] of Object.entries(extIds)) {
        extTokens.push(subjectVal);
        extTokens.push(`${providerKey}:${subjectVal}`);
      }
    }
    const rawSeedTokens = [
      identity.userId,
      identity.externalSubjectId,
      identity.openId,
      identity.unionId,
      ...extTokens,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const seedTokens = rawSeedTokens.flatMap((v) =>
      buildUserIdAliases(v, identity.externalProvider ?? activeProviderId),
    );

    const matchedOrgUser = findOrgUserByIdentityTokens(
      seedTokens,
      orgLookup,
      identity.externalProvider ?? activeProviderId,
    );
    const orgInfo = matchedOrgUser ? extractOrgUserIdentityInfo(matchedOrgUser) : null;
    const allTokens = Array.from(new Set([...seedTokens, ...(orgInfo?.tokens ?? [])]));
    const allEmails = Array.from(
      new Set(
        [identity.email, orgInfo?.email]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((e) => e.trim()),
      ),
    );

    const configured = collectConfiguredAdminLists();
    const adminSubjects = new Set(configured.adminSubjectIds);
    const adminEmails = new Set(configured.adminEmails);

    for (const email of allEmails) {
      if (adminEmails.has(email.toLowerCase())) {
        return true;
      }
    }
    for (const tok of allTokens) {
      if (adminSubjects.has(tok)) {
        return true;
      }
    }

    if (provider.isConfiguredAdmin) {
      if (
        provider.isConfiguredAdmin({
          externalSubjectId: identity.externalSubjectId ?? matchedOrgUser?.externalSubjectId,
          userId: identity.userId ?? matchedOrgUser?.userId,
          email: allEmails[0],
        })
      ) {
        return true;
      }
      for (const email of allEmails) {
        if (provider.isConfiguredAdmin({ email })) {
          return true;
        }
      }
      for (const tok of allTokens) {
        if (
          provider.isConfiguredAdmin({
            userId: tok,
            externalSubjectId: tok,
            email: allEmails[0],
          })
        ) {
          return true;
        }
      }
    }

    return false;
  }

  function checkUserIsConfiguredAdmin(
    identity: {
      readonly externalSubjectId?: string;
      readonly userId?: string;
      readonly openId?: string;
      readonly unionId?: string;
      readonly email?: string | null;
    },
    orgLookup: PermissionsOrgLookup = orgStore,
  ): boolean {
    return isIdentityConfiguredAdmin(identity, orgLookup);
  }

  function checkLoginAllowedForUser(
    identity: AuthUserIdentity,
    config: PermissionsPolicyConfig | null,
  ): boolean {
    if (!config) {
      return true;
    }
    return isUserAllowedToLogin({
      identity,
      allowlist: config.loginAllowlist,
      orgStore,
      catalog: getPermissionsCatalog(),
      isConfiguredAdmin: isIdentityConfiguredAdmin(identity, orgStore),
      isAssignedAdmin: hasAssignedPlatformAdminRole({ identity, config, orgStore }),
      isGuest: false,
    });
  }

  function resolveFrontendOriginFromCallback(
    req: IncomingMessage,
    txRedirectUri: string,
  ): string {
    const originResult = resolveAllowedRequestOrigin({
      req,
      allowedOrigins: authConfig.allowedOrigins,
      cookieSecure: authConfig.cookieSecure,
    });
    if (originResult.ok && originResult.matchedOrigin) {
      return originResult.matchedOrigin;
    }
    try {
      return new URL(txRedirectUri).origin;
    } catch {
      return authConfig.allowedOrigins[0] ?? '';
    }
  }

  function collectProtectedAdmins(currentUser?: AuthUserIdentity): ProtectedAdminSummary[] {
    const byUserId = new Map<string, ProtectedAdminSummary>();
    const matchedTokensLower = new Set<string>();
    const matchedEmailsLower = new Set<string>();
    const inactiveTokensLower = new Set<string>();
    const inactiveEmailsLower = new Set<string>();

    const recordTokensAndEmail = (entry: ProtectedAdminSummary): void => {
      const rawTokens = [entry.userId, entry.externalSubjectId, entry.openId, entry.unionId];
      for (const raw of rawTokens) {
        if (!raw) continue;
        for (const alias of buildUserIdAliases(raw)) {
          matchedTokensLower.add(alias.toLowerCase());
        }
      }
      if (entry.email && entry.email.trim()) {
        matchedEmailsLower.add(entry.email.trim().toLowerCase());
      }
    };

    const mergeAdminSummary = (next: ProtectedAdminSummary): void => {
      const nextTokens = [next.userId, next.externalSubjectId, next.openId, next.unionId]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .flatMap((v) => buildUserIdAliases(v))
        .map((v) => v.toLowerCase());
      const existing =
        byUserId.get(next.userId) ??
        Array.from(byUserId.values()).find((item) => {
          const itemTokens = new Set(
            [item.userId, item.externalSubjectId, item.openId, item.unionId]
              .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
              .flatMap((v) => buildUserIdAliases(v))
              .map((v) => v.toLowerCase()),
          );
          return nextTokens.some((t) => itemTokens.has(t));
        });
      if (!existing) {
        byUserId.set(next.userId, next);
        recordTokensAndEmail(next);
        return;
      }
      const merged: ProtectedAdminSummary = {
        ...existing,
        email: existing.email ?? next.email,
        externalSubjectId: existing.externalSubjectId ?? next.externalSubjectId,
        openId: existing.openId ?? next.openId,
        unionId: existing.unionId ?? next.unionId,
        primaryDeptId: existing.primaryDeptId ?? next.primaryDeptId,
        deptIds: existing.deptIds ?? next.deptIds,
        avatarUrl: existing.avatarUrl ?? next.avatarUrl,
        jobTitle: existing.jobTitle ?? next.jobTitle,
        isEnvAdmin: Boolean(existing.isEnvAdmin || next.isEnvAdmin),
      };
      byUserId.set(existing.userId, merged);
      recordTokensAndEmail(merged);
    };

    for (const user of orgStore.listUsers()) {
      const info = extractOrgUserIdentityInfo(user);
      if (user.status !== 'active') {
        const rawInactiveTokens = [user.userId, user.externalSubjectId, info.openId, info.unionId];
        for (const raw of rawInactiveTokens) {
          if (!raw) continue;
          for (const alias of buildUserIdAliases(raw)) {
            inactiveTokensLower.add(alias.toLowerCase());
          }
        }
        if (info.email && info.email.trim()) {
          inactiveEmailsLower.add(info.email.trim().toLowerCase());
        }
        continue;
      }
      const isRoleAdmin =
        user.roles.includes('platform_admin') || info.attrRoles.includes('platform_admin');
      const isEnvAdmin = isIdentityConfiguredAdmin(
        {
          userId: user.userId,
          externalSubjectId: user.externalSubjectId,
          openId: info.openId,
          unionId: info.unionId,
          email: info.email ?? null,
        },
        orgStore,
      );
      if (isRoleAdmin || isEnvAdmin) {
        const deptIds =
          user.deptIds && user.deptIds.length > 0
            ? [...user.deptIds]
            : user.primaryDeptId
              ? [user.primaryDeptId]
              : undefined;
        mergeAdminSummary({
          userId: user.userId,
          name: user.displayName,
          email: info.email ?? null,
          ...(user.externalSubjectId ? { externalSubjectId: user.externalSubjectId } : {}),
          ...(info.openId ? { openId: info.openId } : {}),
          ...(info.unionId ? { unionId: info.unionId } : {}),
          ...(user.primaryDeptId ? { primaryDeptId: user.primaryDeptId } : {}),
          ...(deptIds && deptIds.length > 0 ? { deptIds } : {}),
          ...(info.avatarUrl ? { avatarUrl: info.avatarUrl } : {}),
          ...(info.jobTitle ? { jobTitle: info.jobTitle } : {}),
          isEnvAdmin,
        });
      }
    }

    if (isMockProvider(provider) && provider.listSyntheticPersonas) {
      for (const persona of provider.listSyntheticPersonas()) {
        const identity = provider.resolvePersonaIdentity(persona.personaId);
        if (!identity) {
          continue;
        }
        const matchedOrg = findOrgUserByIdentityTokens(
          [identity.userId, identity.externalSubjectId]
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .flatMap((v) => buildUserIdAliases(v)),
          orgStore,
        );
        const orgInfo = matchedOrg ? extractOrgUserIdentityInfo(matchedOrg) : null;
        const isEnvAdmin = isIdentityConfiguredAdmin(identity, orgStore);
        if (identity.roles.includes('platform_admin') || isEnvAdmin) {
          const primaryDeptId = matchedOrg?.primaryDeptId || identity.departmentId || undefined;
          const deptIds =
            matchedOrg?.deptIds && matchedOrg.deptIds.length > 0
              ? [...matchedOrg.deptIds]
              : primaryDeptId
                ? [primaryDeptId]
                : undefined;
          mergeAdminSummary({
            userId: identity.userId,
            name: identity.displayName,
            email: identity.email ?? orgInfo?.email ?? null,
            ...(identity.externalSubjectId || matchedOrg?.externalSubjectId
              ? { externalSubjectId: identity.externalSubjectId ?? matchedOrg?.externalSubjectId }
              : {}),
            ...(orgInfo?.openId ? { openId: orgInfo.openId } : {}),
            ...(orgInfo?.unionId ? { unionId: orgInfo.unionId } : {}),
            ...(primaryDeptId ? { primaryDeptId } : {}),
            ...(deptIds && deptIds.length > 0 ? { deptIds } : {}),
            ...(identity.avatarUrl || orgInfo?.avatarUrl
              ? { avatarUrl: identity.avatarUrl ?? orgInfo?.avatarUrl }
              : {}),
            ...(orgInfo?.jobTitle ? { jobTitle: orgInfo.jobTitle } : {}),
            isEnvAdmin,
          });
        }
      }
    }

    if (currentUser) {
      const matchedOrg = findOrgUserByIdentityTokens(
        [currentUser.userId, currentUser.externalSubjectId]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .flatMap((v) => buildUserIdAliases(v)),
        orgStore,
      );
      const orgInfo = matchedOrg ? extractOrgUserIdentityInfo(matchedOrg) : null;
      const isEnvAdmin = isIdentityConfiguredAdmin(currentUser, orgStore);
      if (currentUser.roles.includes('platform_admin') || isEnvAdmin) {
        const primaryDeptId = matchedOrg?.primaryDeptId || currentUser.departmentId || undefined;
        const deptIds =
          matchedOrg?.deptIds && matchedOrg.deptIds.length > 0
            ? [...matchedOrg.deptIds]
            : primaryDeptId
              ? [primaryDeptId]
              : undefined;
        mergeAdminSummary({
          userId: currentUser.userId,
          name: currentUser.displayName,
          email: currentUser.email ?? orgInfo?.email ?? null,
          ...(currentUser.externalSubjectId || matchedOrg?.externalSubjectId
            ? { externalSubjectId: currentUser.externalSubjectId ?? matchedOrg?.externalSubjectId }
            : {}),
          ...(orgInfo?.openId ? { openId: orgInfo.openId } : {}),
          ...(orgInfo?.unionId ? { unionId: orgInfo.unionId } : {}),
          ...(primaryDeptId ? { primaryDeptId } : {}),
          ...(deptIds && deptIds.length > 0 ? { deptIds } : {}),
          ...(currentUser.avatarUrl || orgInfo?.avatarUrl
            ? { avatarUrl: currentUser.avatarUrl ?? orgInfo?.avatarUrl }
            : {}),
          ...(orgInfo?.jobTitle ? { jobTitle: orgInfo.jobTitle } : {}),
          isEnvAdmin,
        });
      }
    }

    const configuredAdmins = collectConfiguredAdminLists();
    for (const rawSub of configuredAdmins.adminSubjectIds) {
      const sub = rawSub.trim();
      if (!sub) {
        continue;
      }
      const aliases = buildUserIdAliases(sub, activeProviderId);
      if (
        aliases.some(
          (alias) =>
            matchedTokensLower.has(alias.toLowerCase()) ||
            inactiveTokensLower.has(alias.toLowerCase()),
        )
      ) {
        continue;
      }
      const colonIdx = sub.indexOf(':');
      const stripped =
        colonIdx > 0 && colonIdx < sub.length - 1 ? sub.slice(colonIdx + 1) : sub;
      mergeAdminSummary({
        userId: sub,
        name: stripped,
        email: null,
        externalSubjectId: stripped,
        ...(stripped.startsWith('ou_') ? { openId: stripped } : {}),
        ...(stripped.startsWith('on_') ? { unionId: stripped } : {}),
        isEnvAdmin: true,
      });
    }

    for (const rawEmail of configuredAdmins.adminEmails) {
      const email = rawEmail.trim().toLowerCase();
      if (!email || matchedEmailsLower.has(email) || inactiveEmailsLower.has(email)) {
        continue;
      }
      mergeAdminSummary({
        userId: email,
        name: email,
        email,
        isEnvAdmin: true,
      });
    }

    return Array.from(byUserId.values()).sort((a, b) => a.userId.localeCompare(b.userId));
  }

  function buildProtectedSuperAdminPredicate(
    protectedAdmins: readonly ProtectedAdminSummary[] = collectProtectedAdmins(),
  ): (userId: string) => boolean {
    const protectedTokenLower = new Set<string>();
    const protectedEmailLower = new Set<string>();

    const addToken = (raw: string | undefined): void => {
      if (!raw || !raw.trim()) return;
      for (const alias of buildUserIdAliases(raw)) {
        protectedTokenLower.add(alias.toLowerCase());
      }
    };
    const addEmail = (raw: string | null | undefined): void => {
      const norm = raw?.trim().toLowerCase();
      if (norm) {
        protectedEmailLower.add(norm);
      }
    };

    for (const admin of protectedAdmins) {
      addToken(admin.userId);
      addToken(admin.externalSubjectId);
      addToken(admin.openId);
      addToken(admin.unionId);
      addEmail(admin.email);
    }
    const configuredAdmins = collectConfiguredAdminLists();
    for (const sub of configuredAdmins.adminSubjectIds) {
      addToken(sub);
    }
    for (const email of configuredAdmins.adminEmails) {
      addEmail(email);
    }

    for (const user of orgStore.listUsers()) {
      const info = extractOrgUserIdentityInfo(user);
      const isRoleAdmin =
        user.roles.includes('platform_admin') || info.attrRoles.includes('platform_admin');
      const isEnvAdmin = isIdentityConfiguredAdmin(
        {
          userId: user.userId,
          externalSubjectId: user.externalSubjectId,
          openId: info.openId,
          unionId: info.unionId,
          email: info.email ?? null,
        },
        orgStore,
      );
      if (isRoleAdmin || isEnvAdmin) {
        for (const tok of info.tokens) addToken(tok);
        addEmail(info.email);
      }
    }

    for (const fixtureUser of domainExtension.directoryFixtures?.users ?? []) {
      const info = extractOrgUserIdentityInfo(fixtureUser);
      const rawRoles = (fixtureUser as { readonly roles?: readonly string[] }).roles ?? [];
      const isRoleAdmin =
        rawRoles.includes('platform_admin') || info.attrRoles.includes('platform_admin');
      const isEnvAdmin = isIdentityConfiguredAdmin(
        {
          userId: fixtureUser.userId,
          externalSubjectId: fixtureUser.externalSubjectId,
          openId: info.openId,
          unionId: info.unionId,
          email: info.email ?? null,
        },
        orgStore,
      );
      if (isRoleAdmin || isEnvAdmin) {
        for (const tok of info.tokens) addToken(tok);
        addEmail(info.email);
      }
    }

    return (rawUserId: string): boolean => {
      const trimmed = rawUserId.trim();
      if (!trimmed) {
        return false;
      }
      const group = resolveUserAliasEquivalenceGroup(
        trimmed,
        orgStore,
        domainExtension.directoryFixtures?.users,
      );
      const candidates = [trimmed, group.canonicalUserId, ...group.aliases];
      for (const candidate of candidates) {
        const lower = candidate.toLowerCase();
        if (protectedTokenLower.has(lower) || protectedEmailLower.has(lower)) {
          return true;
        }
        if (isIdentityConfiguredAdmin({ userId: candidate, externalSubjectId: candidate }, orgStore)) {
          return true;
        }
      }
      return false;
    };
  }

  function stripProtectedSuperAdminRoleAssignments(
    config: PermissionsPolicyConfig,
    protectedAdmins?: readonly ProtectedAdminSummary[],
  ): PermissionsPolicyConfig {
    const rawAssignments = config.userRoleAssignments ?? {};
    const keys = Object.keys(rawAssignments);
    const isProtected = buildProtectedSuperAdminPredicate(protectedAdmins);
    const cleanedAssignments: Record<string, readonly string[]> = {};
    let changed = false;
    for (const key of keys) {
      if (isProtected(key)) {
        changed = true;
        continue;
      }
      const rawRoleIds = rawAssignments[key] ?? [];
      const roleIds = rawRoleIds.filter(
        (id) => id === PLATFORM_ADMIN_ROLE_ID || !isReservedSuperAdminRoleIdOrName(id),
      );
      if (roleIds.length !== rawRoleIds.length) {
        changed = true;
      }
      cleanedAssignments[key] = roleIds;
    }
    const rawRoles = config.roles ?? [BUILTIN_DEFAULT_ROLE, BUILTIN_ADMIN_ROLE];
    const cleanedRoles = rawRoles.filter(
      (r) =>
        r.id === DEFAULT_FALLBACK_ROLE_ID ||
        r.id === PLATFORM_ADMIN_ROLE_ID ||
        !isReservedSuperAdminRoleIdOrName(r.id, r.name),
    );
    if (!changed && cleanedRoles.length === rawRoles.length) {
      return config;
    }
    return {
      ...config,
      roles: cleanedRoles,
      userRoleAssignments: cleanedAssignments,
    };
  }

  async function hasAssignedPlatformAdminRoleForIdentity(
    identity: AuthUserIdentity,
    lookup: PermissionsOrgLookup = orgStore,
    hasSavedPolicyRow?: boolean,
  ): Promise<boolean> {
    if (identity.isGuest === true || identity.userId === GUEST_USER_ID) {
      return false;
    }
    const identityProvider = identity.externalProvider ?? activeProviderId;
    const allowFixtureUsers = activeProviderId === 'mock' || identity.isSynthetic === true;
    const candidateAliases = new Set<string>();
    const addAliases = (raw: string | undefined, tokenProvider?: string): void => {
      if (!raw || !raw.trim()) return;
      for (const alias of buildUserIdAliases(raw.trim(), tokenProvider ?? identityProvider)) {
        candidateAliases.add(alias);
      }
    };
    addAliases(identity.userId);
    addAliases(identity.externalSubjectId);
    if (identity.externalIdentities) {
      for (const [providerKey, subjectVal] of Object.entries(identity.externalIdentities)) {
        addAliases(`${providerKey}:${subjectVal}`, providerKey);
        addAliases(subjectVal, providerKey);
      }
    }
    const group = resolveUserAliasEquivalenceGroup(
      identity.userId,
      orgStore,
      allowFixtureUsers ? domainExtension.directoryFixtures?.users : undefined,
      identityProvider,
    );
    addAliases(group.canonicalUserId);
    for (const alias of group.aliases) {
      addAliases(alias);
    }
    const matchedOrg = findOrgUserByIdentityTokens(
      Array.from(candidateAliases),
      lookup,
      identityProvider,
    );
    if (matchedOrg) {
      const info = extractOrgUserIdentityInfo(matchedOrg);
      for (const tok of info.tokens) {
        addAliases(tok, matchedOrg.externalProvider ?? identityProvider);
      }
    }
    for (const candidate of candidateAliases) {
      const assignment = await controlPlaneStore.getUserRoleAssignment(
        domainExtension.domainId,
        candidate,
      );
      if (assignment.hasExplicitAssignment && assignment.roleIds.includes(PLATFORM_ADMIN_ROLE_ID)) {
        return true;
      }
    }
    if (hasCustomDefaultPermissionsHook && hasSavedPolicyRow !== true) {
      const rawMeta = await controlPlaneStore.getPermissionsPolicyMetadata(
        domainExtension.domainId,
      );
      if (!rawMeta) {
        const defaultConfig = createRuntimeDefaultPermissionsConfig(getPermissionsCatalog());
        if (hasAssignedPlatformAdminRole({ identity, config: defaultConfig, orgStore: lookup })) {
          return true;
        }
      }
    }
    return false;
  }

  async function resolveIdentityWithRbacAdmin(
    baseIdentity: AuthUserIdentity,
    options?: {
      readonly preloadedConfig?: PermissionsPolicyConfig | null;
      readonly orgLookup?: PermissionsOrgLookup;
    },
  ): Promise<{
    readonly identity: AuthUserIdentity;
    readonly isEnvAdmin: boolean;
    readonly isAssignedAdmin: boolean;
    readonly isAdmin: boolean;
    readonly config: PermissionsPolicyConfig | null;
  }> {
    const lookup = options?.orgLookup ?? orgStore;
    const isGuest = baseIdentity.isGuest === true || baseIdentity.userId === GUEST_USER_ID;
    const isEnvAdmin = !isGuest && isIdentityConfiguredAdmin(baseIdentity, lookup);

    let config: PermissionsPolicyConfig | null = null;
    let isAssignedAdmin = false;
    if (options?.preloadedConfig !== undefined) {
      config = options.preloadedConfig;
      isAssignedAdmin =
        !isGuest &&
        hasAssignedPlatformAdminRole({
          identity: baseIdentity,
          config,
          orgStore: lookup,
        });
    } else if (!isGuest && !isEnvAdmin && !baseIdentity.roles.includes('platform_admin')) {
      await ensureHydrated();
      isAssignedAdmin = await hasAssignedPlatformAdminRoleForIdentity(baseIdentity, lookup);
    }

    const isAdmin =
      !isGuest &&
      (baseIdentity.roles.includes('platform_admin') || isEnvAdmin || isAssignedAdmin);
    const identity: AuthUserIdentity =
      isAdmin && !baseIdentity.roles.includes('platform_admin')
        ? {
            ...baseIdentity,
            roles: ['platform_admin'],
          }
        : baseIdentity;
    return { identity, isEnvAdmin, isAssignedAdmin, isAdmin, config };
  }

  function expandUserTokensWithEmails(rawUserId: string): Set<string> {
    const tokens = new Set<string>();
    const trimmed = rawUserId.trim();
    if (!trimmed) {
      return tokens;
    }
    const group = resolveUserAliasEquivalenceGroup(
      trimmed,
      orgStore,
      domainExtension.directoryFixtures?.users,
    );
    for (const alias of [trimmed, group.canonicalUserId, ...group.aliases]) {
      const lower = alias.trim().toLowerCase();
      if (lower) {
        tokens.add(lower);
      }
    }
    const candidateUsers = [
      ...(orgStore?.listUsers?.() ?? []),
      ...(domainExtension.directoryFixtures?.users ?? []),
    ];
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

  function buildCurrentAdminUserPredicate(
    config: PermissionsPolicyConfig,
    protectedAdmins?: readonly ProtectedAdminSummary[],
  ): (userId: string) => boolean {
    const isProtected = buildProtectedSuperAdminPredicate(protectedAdmins);
    const assignedAdminTokensLower = new Set<string>();
    for (const [rawUserId, roleIds] of Object.entries(config.userRoleAssignments ?? {})) {
      if (!Array.isArray(roleIds) || !roleIds.includes(PLATFORM_ADMIN_ROLE_ID)) {
        continue;
      }
      for (const tok of expandUserTokensWithEmails(rawUserId)) {
        assignedAdminTokensLower.add(tok);
      }
    }
    return (rawUserId: string): boolean => {
      const trimmed = rawUserId.trim();
      if (!trimmed) {
        return false;
      }
      if (isProtected(trimmed)) {
        return true;
      }
      for (const candidate of expandUserTokensWithEmails(trimmed)) {
        if (assignedAdminTokensLower.has(candidate)) {
          return true;
        }
      }
      return false;
    };
  }

  function collectAllowedLegacyScopeUserTokens(
    rule: PermissionRuleV2 | undefined,
  ): ReadonlySet<string> | undefined {
    if (!rule) {
      return undefined;
    }
    const rawTokens = collectRuleScopeUserTokens(rule.scope);
    if (rawTokens.length === 0) {
      return undefined;
    }
    const expanded = new Set<string>();
    for (const tok of rawTokens) {
      for (const alias of expandUserTokensWithEmails(tok)) {
        expanded.add(alias);
      }
    }
    return expanded;
  }

  function validateAdminRoleAssignmentGuardrails(input: {
    readonly actorIdentity: AuthUserIdentity;
    readonly currentAssignments: Readonly<Record<string, readonly string[]>>;
    readonly nextAssignments: Readonly<Record<string, readonly string[]>>;
    readonly protectedAdmins: readonly ProtectedAdminSummary[];
    readonly isProtectedSuperAdmin: (userId: string) => boolean;
  }):
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly code: 'ADMIN_SELF_DEMOTION_FORBIDDEN' | 'LAST_ADMIN_LOCKOUT_FORBIDDEN';
        readonly message: string;
      } {
    const actorSeedTokens = [
      input.actorIdentity.userId,
      input.actorIdentity.externalSubjectId,
      input.actorIdentity.email,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const actorAliasesLower = new Set<string>();
    for (const seed of actorSeedTokens) {
      for (const tok of expandUserTokensWithEmails(seed)) {
        actorAliasesLower.add(tok);
      }
    }
    const actorIsProtected = Array.from(actorAliasesLower).some((tok) =>
      input.isProtectedSuperAdmin(tok),
    );
    if (!actorIsProtected) {
      const matchesActorKey = (assignmentKey: string): boolean => {
        for (const tok of expandUserTokensWithEmails(assignmentKey)) {
          if (actorAliasesLower.has(tok)) {
            return true;
          }
        }
        return false;
      };
      const hadPlatformAdmin = Object.entries(input.currentAssignments).some(
        ([key, roles]) => roles.includes(PLATFORM_ADMIN_ROLE_ID) && matchesActorKey(key),
      );
      const keepsPlatformAdmin = Object.entries(input.nextAssignments).some(
        ([key, roles]) => roles.includes(PLATFORM_ADMIN_ROLE_ID) && matchesActorKey(key),
      );
      if (hadPlatformAdmin && !keepsPlatformAdmin) {
        return {
          ok: false,
          code: 'ADMIN_SELF_DEMOTION_FORBIDDEN',
          message:
            'Cannot revoke your own platform_admin role; another administrator must perform this change',
        };
      }
    }

    const knownUsers = [
      ...(orgStore?.listUsers?.() ?? []),
      ...(domainExtension.directoryFixtures?.users ?? []),
    ];
    const hasDirectory = knownUsers.length > 0;
    const findDirectoryUserForKey = (rawKey: string) => {
      const keyTokens = expandUserTokensWithEmails(rawKey);
      for (const user of knownUsers) {
        const attrs = (user.attributes ?? {}) as Record<string, unknown>;
        const userEmail =
          typeof attrs.email === 'string' && attrs.email.trim()
            ? attrs.email.trim().toLowerCase()
            : '';
        const candidates = [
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
        if (
          candidates.some(
            (c) =>
              keyTokens.has(c) ||
              (!c.includes('@') &&
                (c.startsWith('feishu:')
                  ? keyTokens.has(c.slice('feishu:'.length))
                  : keyTokens.has(`feishu:${c}`))),
          )
        ) {
          return user;
        }
      }
      return null;
    };

    let remainingAdminCount = input.protectedAdmins.length;
    const countedCanonicalIds = new Set<string>();
    for (const [rawUserId, roleIds] of Object.entries(input.nextAssignments)) {
      if (!roleIds.includes(PLATFORM_ADMIN_ROLE_ID)) {
        continue;
      }
      const group = resolveUserAliasEquivalenceGroup(
        rawUserId,
        orgStore,
        domainExtension.directoryFixtures?.users,
      );
      const canonicalLower = group.canonicalUserId.toLowerCase();
      if (countedCanonicalIds.has(canonicalLower)) {
        continue;
      }
      const matchedUser = findDirectoryUserForKey(rawUserId);
      if (matchedUser) {
        if (matchedUser.status !== 'active') {
          continue;
        }
      } else if (hasDirectory) {
        const matchesLiveActor = Array.from(expandUserTokensWithEmails(rawUserId)).some((tok) =>
          actorAliasesLower.has(tok),
        );
        if (!matchesLiveActor) {
          continue;
        }
      }
      countedCanonicalIds.add(canonicalLower);
      remainingAdminCount += 1;
    }

    if (remainingAdminCount === 0) {
      return {
        ok: false,
        code: 'LAST_ADMIN_LOCKOUT_FORBIDDEN',
        message: 'Cannot remove the last remaining administrator',
      };
    }

    return { ok: true };
  }

  function createRuntimeDefaultPermissionsConfig(
    catalog?: DomainPermissionsCatalog,
  ): PermissionsPolicyConfig {
    const defaultMockAllowedUserIds = isMockProvider(provider)
      ? provider
          .listSyntheticPersonas?.()
          .filter((persona) => !persona.roles.includes('platform_admin'))
          .map((persona) => persona.userId)
      : undefined;
    if (customDefaultPermissionsFactory) {
      const customConfig = customDefaultPermissionsFactory(catalog, {
        authProvider: activeProviderId,
        defaultMockAllowedUserIds,
      });
      return normalizePermissionsPolicyConfig(customConfig, catalog);
    }
    return createDefaultPermissionsConfig(catalog, {
      authProvider: activeProviderId,
      defaultMockAllowedUserIds,
    });
  }

  async function loadEffectivePermissionsConfig(): Promise<{
    readonly saved: PermissionsPolicyConfig | null;
    readonly config: PermissionsPolicyConfig;
  }> {
    await ensureHydrated();
    const catalog = getPermissionsCatalog();
    const rawSaved = await controlPlaneStore.getPermissionsConfig(domainExtension.domainId);
    const saved = rawSaved ? normalizePermissionsPolicyConfig(rawSaved, catalog) : null;
    return {
      saved,
      config: saved ?? createRuntimeDefaultPermissionsConfig(catalog),
    };
  }

  async function loadEffectivePermissionsMetadata(): Promise<{
    readonly saved: PermissionsPolicyConfig | null;
    readonly config: PermissionsPolicyConfig;
  }> {
    await ensureHydrated();
    const catalog = getPermissionsCatalog();
    const rawSaved = await controlPlaneStore.getPermissionsPolicyMetadata(domainExtension.domainId);
    const saved = rawSaved ? normalizePermissionsPolicyConfig(rawSaved, catalog) : null;
    return {
      saved,
      config: saved ?? createRuntimeDefaultPermissionsConfig(catalog),
    };
  }

  async function savePermissionsConfigMutation(input: {
    readonly nextConfig: PermissionsPolicyConfig;
    readonly authed: { readonly session: PlatformSession };
    readonly eventAction: string;
    readonly detail: Record<string, unknown>;
    readonly metadataOnly?: boolean;
    readonly removedRoleId?: string;
  }) {
    const saved = input.metadataOnly
      ? await controlPlaneStore.savePermissionsPolicyMetadata({
          domainId: domainExtension.domainId,
          config: input.nextConfig,
          actorUserId: input.authed.session.user.userId,
          reason: input.eventAction,
          ...(input.removedRoleId !== undefined ? { removedRoleId: input.removedRoleId } : {}),
        })
      : await controlPlaneStore.savePermissionsConfig(
          domainExtension.domainId,
          input.nextConfig,
          input.authed.session.user.userId,
          input.eventAction,
        );
    sessionStore.setPolicyRevision?.(saved.epochState.policyRevision);
    await sessionBridge?.flush();
    clearPrunedSliceCache();

    await auditLogger.logEvent({
      actorUserId: input.authed.session.user.userId,
      eventAction: input.eventAction,
      channel: 'ADMIN_API',
      resourceKind: 'permissions_policy',
      permHash: input.authed.session.permHash,
      decision: 'ALLOW',
      detail: {
        ...input.detail,
        policyRevision: saved.epochState.policyRevision,
      },
    });
    return saved;
  }

  async function loadLoginEnforcementConfig(): Promise<PermissionsPolicyConfig | null> {
    await ensureHydrated();
    const saved = await controlPlaneStore.getPermissionsConfig(domainExtension.domainId);
    if (saved) {
      return normalizePermissionsPolicyConfig(saved, domainExtension.permissionsCatalog);
    }
    if (domainExtension.permissionsCatalog || hasCustomDefaultPermissionsHook) {
      return createRuntimeDefaultPermissionsConfig(domainExtension.permissionsCatalog);
    }
    return null;
  }

  async function buildEffectivePrincipal(
    session: PlatformSession,
    options?: {
      readonly activeDrilldownDataSourceKey?: string;
      readonly preloadedPermissionsConfig?: PermissionsPolicyConfig | null;
      readonly policyRevision?: number;
    },
  ): Promise<{
    readonly allowed: boolean;
    readonly principal: CerbosPrincipal;
    readonly reason?: 'user_inactive';
  }> {
    const built = buildCerbosPrincipal({
      session,
      orgStore,
      runtimeEnv: cerbosRuntimeEnv,
      defaultMenus,
    });
    if (!built.allowed) {
      return built;
    }
    let principal = built.principal;
    if (isMockProvider(provider) && orgStore.getUser(session.user.userId) === null) {
      const persona = provider
        .listSyntheticPersonas?.()
        .find((p) => p.userId === session.user.userId);
      if (persona?.allowDetailDrilldown === false) {
        principal = {
          ...principal,
          attr: {
            ...principal.attr,
            allow_detail_drilldown: false,
          },
        };
      }
    }

    const isGuest = isGuestSession(session);
    const effectiveIdentity = isGuest
      ? { allowed: true as const, identity: session.user }
      : orgSyncService.resolveEffectiveIdentity(session.user);
    const identity = effectiveIdentity.allowed ? effectiveIdentity.identity : session.user;
    const catalog = getPermissionsCatalog();
    const savedConfig = !isGuest
      ? options?.preloadedPermissionsConfig !== undefined
        ? options.preloadedPermissionsConfig
        : await (async () => {
            const rawSavedConfig = await controlPlaneStore.getPermissionsConfig(
              domainExtension.domainId,
            );
            return rawSavedConfig
              ? normalizePermissionsPolicyConfig(rawSavedConfig, catalog)
              : null;
          })()
      : null;
    const effectiveConfigForV3 =
      savedConfig ??
      (hasCustomDefaultPermissionsHook || (!domainExtension.cerbos && hasDomainPermissionsCatalog)
        ? createRuntimeDefaultPermissionsConfig(catalog)
        : null);
    const isConfiguredAdmin = !isGuest && checkUserIsConfiguredAdmin(identity);
    const isAssignedAdmin =
      !isGuest &&
      hasAssignedPlatformAdminRole({
        identity,
        config: savedConfig ?? (hasCustomDefaultPermissionsHook ? effectiveConfigForV3 : null),
        orgStore,
      });
    if ((isConfiguredAdmin || isAssignedAdmin) && principal.attr.status === 'active') {
      const nextCustom = { ...(principal.attr.custom ?? {}) };
      delete nextCustom.allowDetailDrilldown;
      principal = {
        ...principal,
        roles: ['platform_admin'],
        attr: {
          ...principal.attr,
          allowed_agg_dept_ids: ['*'],
          allowed_dept_ids: ['*'],
          allowed_menus: ['*'],
          allow_detail_drilldown: true,
          custom: nextCustom,
        },
      };
    }
    const isAdmin =
      !isGuest && (principal.roles.includes('platform_admin') || isConfiguredAdmin || isAssignedAdmin);
    if (!isGuest && !isAdmin) {
      if (effectiveConfigForV3) {
        const effectivePolicyRevision =
          options?.policyRevision ?? (await controlPlaneStore.getSecurityEpoch()).policyRevision;
        const effectivePerms = resolveEffectivePermissions({
          identity,
          config: effectiveConfigForV3,
          catalog,
          orgStore,
          isAdmin: false,
          isGuest: false,
          permHash: session.permHash,
          policyRevision: effectivePolicyRevision,
          isConfiguredAdmin: false,
        });
        const configuredRules = effectiveConfigForV3.rules ?? [];
        const hasAnyCatalogTargetWithoutDeclarativePolicy =
          pdp instanceof V3PermissionsPdp &&
          (catalog.dataSources.some((ds) =>
            (ds.targetKinds ?? []).some((tk) => !pdp.hasDeclarativePolicyForResource(tk)),
          ) ||
            domainSlices.some(
              (s) =>
                isLayer2SliceDescriptor(s) && !pdp.hasDeclarativePolicyForResource(s.targetKind),
            ));
        let enforceV3DataSourcePolicy =
          !domainExtension.cerbos ||
          hasAnyCatalogTargetWithoutDeclarativePolicy ||
          configuredRules.length === 0 ||
          configuredRules.some((rule) => !rule.sourceOrigin);
        if (!enforceV3DataSourcePolicy) {
          const simulation = resolveEffectivePermissionsWithAttribution({
            identity,
            config: effectiveConfigForV3,
            catalog,
            orgStore,
            isAdmin: false,
            isGuest: false,
            policyRevision: effectivePolicyRevision,
            isConfiguredAdmin: false,
          });
          enforceV3DataSourcePolicy = (simulation.matchedRules ?? []).length === 0;
        }
        const runtimeOrgTree = buildArbitraryOrgTree({ orgStore, catalog });
        const orgTreeNodes = Array.from(runtimeOrgTree.byKey.values(), (node) => ({
          key: node.key,
          canonicalId: node.canonicalId,
          ...(node.parentKey ? { parentKey: node.parentKey } : {}),
          depth: node.depth,
          isCatalogNode: node.isCatalogNode,
          tokens: [...node.tokens],
        }));
        principal = {
          ...principal,
          attr: {
            ...principal.attr,
            ...(!domainExtension.cerbos || hasCustomDefaultPermissionsHook
              ? { allowed_menus: [...effectivePerms.allowedPages] }
              : {}),
            custom: {
              ...principal.attr.custom,
              dataSourcePermissions: effectivePerms.dataSources,
              orgTreeNodes,
              __effectivePermissions: effectivePerms,
              __hasV3Rules: enforceV3DataSourcePolicy,
              ...(options?.activeDrilldownDataSourceKey
                ? { activeDrilldownDataSourceKey: options.activeDrilldownDataSourceKey }
                : {}),
            },
          },
        };
      }
    }

    if (domainExtension.enrichPrincipal) {
      principal = domainExtension.enrichPrincipal(principal);
    }
    return { ...built, principal };
  }

  async function resolveMcpEffectivePermissions(
    session: PlatformSession,
  ): Promise<EffectivePermissionsResponse | null> {
    const catalog = getPermissionsCatalog();
    const rawSavedConfig = await controlPlaneStore.getPermissionsConfig(domainExtension.domainId);
    const savedConfig = rawSavedConfig
      ? normalizePermissionsPolicyConfig(rawSavedConfig, catalog)
      : hasCustomDefaultPermissionsHook || (!domainExtension.cerbos && hasDomainPermissionsCatalog)
        ? createRuntimeDefaultPermissionsConfig(catalog)
        : null;
    if (!savedConfig) {
      return null;
    }
    const isGuest = isGuestSession(session);
    const effectiveIdentity = isGuest
      ? { allowed: true as const, identity: session.user }
      : orgSyncService.resolveEffectiveIdentity(session.user);
    if (!effectiveIdentity.allowed) {
      return null;
    }
    const identity = effectiveIdentity.identity;
    const isConfiguredAdmin = !isGuest && checkUserIsConfiguredAdmin(identity);
    const isAssignedAdmin =
      !isGuest && hasAssignedPlatformAdminRole({ identity, config: savedConfig, orgStore });
    const isAdmin =
      !isGuest &&
      (identity.roles.includes('platform_admin') || isConfiguredAdmin || isAssignedAdmin);
    const epochState = await controlPlaneStore.getSecurityEpoch();
    return resolveEffectivePermissions({
      identity,
      config: savedConfig,
      catalog,
      orgStore,
      isAdmin,
      isGuest,
      permHash: session.permHash,
      policyRevision: epochState.policyRevision,
      isConfiguredAdmin,
    });
  }

  type ReadArtifactOutcome =
    | { readonly ok: true; readonly found: true; readonly bytes: Uint8Array }
    | { readonly ok: true; readonly found: false }
    | {
        readonly ok: false;
        readonly statusCode: 403 | 503;
        readonly code: ErrorCode;
        readonly reason: string;
        readonly message: string;
      };

  async function verifyObjectStorageSliceAgainstManifest(
    reqDomainId: string,
    reqDataVersion: string,
    artifactRelPath: string,
    objectBytes: Uint8Array,
  ): Promise<void> {
    const targetManifest = await pointerAdapter.readManifestForVersionAsync(
      reqDomainId,
      reqDataVersion,
    );
    verifySliceBytesAgainstManifest({
      domainId: reqDomainId,
      dataVersion: reqDataVersion,
      manifest: targetManifest,
      artifactRelPath,
      bytes: objectBytes,
    });
  }

  async function readLakeArtifactBytesIfExists(
    reqDomainId: string,
    reqDataVersion: string,
    artifactRelPath: string,
  ): Promise<ReadArtifactOutcome> {
    if (reqDataVersion === 'uninitialized') {
      return { ok: true, found: false };
    }
    if (objectStorage) {
      try {
        const objectBytes = await pointerAdapter.readSliceObjectAsync(
          reqDomainId,
          reqDataVersion,
          artifactRelPath,
        );
        await verifyObjectStorageSliceAgainstManifest(
          reqDomainId,
          reqDataVersion,
          artifactRelPath,
          objectBytes,
        );
        return { ok: true, found: true, bytes: objectBytes };
      } catch (error) {
        if (error instanceof ObjectNotFoundError) {
          return { ok: true, found: false };
        }
        if (error instanceof ManifestIntegrityError) {
          return {
            ok: false,
            statusCode: 503,
            code: 'MANIFEST_INTEGRITY_ERROR',
            reason: 'slice_integrity_mismatch',
            message: error.message,
          };
        }
        if (error instanceof UnsafeStorageKeyError) {
          return {
            ok: false,
            statusCode: 403,
            code: 'FORBIDDEN',
            reason: 'unsafe_storage_key',
            message: 'Unsafe slice storage key rejected',
          };
        }
        return {
          ok: false,
          statusCode: 503,
          code: 'OBJECT_STORAGE_UNAVAILABLE',
          reason: 'object_storage_error',
          message: 'Object storage failed to fetch slice artifact',
        };
      }
    }

    const rawVersionDir = join(lakeRoot, domainExtension.domainId, 'lake', `v=${reqDataVersion}`);
    if (!existsSync(rawVersionDir)) {
      return { ok: true, found: false };
    }

    let versionDirStat;
    try {
      versionDirStat = lstatSync(rawVersionDir);
    } catch {
      return { ok: true, found: false };
    }
    if (versionDirStat.isSymbolicLink() || !versionDirStat.isDirectory()) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        reason: 'version_dir_symlink_rejected',
        message: 'Symlink slice directory rejected',
      };
    }

    const baseDir = realpathSync(rawVersionDir);
    const artifactParts = artifactRelPath.split('/');
    let curPath = baseDir;
    for (let idx = 0; idx < artifactParts.length; idx += 1) {
      curPath = join(curPath, artifactParts[idx]!);
      let entryStat;
      try {
        entryStat = lstatSync(curPath);
      } catch {
        return { ok: true, found: false };
      }
      if (entryStat.isSymbolicLink()) {
        return {
          ok: false,
          statusCode: 403,
          code: 'FORBIDDEN',
          reason: 'symlink_rejected',
          message: 'Symlink slice path rejected',
        };
      }
      if (idx === artifactParts.length - 1 && !entryStat.isFile()) {
        return {
          ok: false,
          statusCode: 403,
          code: 'FORBIDDEN',
          reason: 'not_a_regular_file',
          message: 'Slice artifact must be a regular file',
        };
      }
    }

    const resolvedTarget = realpathSync(curPath);
    if (!resolvedTarget.startsWith(baseDir + sep)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN',
        reason: 'realpath_escape_rejected',
        message: 'Slice path escapes version directory',
      };
    }

    const fileBytes = await readFile(resolvedTarget);
    return { ok: true, found: true, bytes: fileBytes };
  }

  function parseReportSliceJsonRows(bytes: Uint8Array): readonly Record<string, unknown>[] {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
      const rawRows = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).rows)
          ? ((parsed as Record<string, unknown>).rows as unknown[])
          : [];
      return rawRows.filter(
        (item): item is Record<string, unknown> =>
          item !== null && typeof item === 'object' && !Array.isArray(item),
      );
    } catch {
      return [];
    }
  }

  const hasReportsPageDeclared = Boolean(
    domainExtension.permissionsCatalog?.pages.some((p) => p.id === 'reports'),
  );

  async function resolveLiveReportIdentity(
    rawIdentity: AuthUserIdentity,
  ): Promise<{ readonly allowed: true; readonly identity: AuthUserIdentity } | { readonly allowed: false }> {
    await ensureHydrated();
    const persistedOrgUser = await controlPlaneStore.getUser(rawIdentity.userId);
    if (persistedOrgUser) {
      if (orgBridge) {
        orgBridge.syncCachedUser(persistedOrgUser);
      } else {
        orgStore.upsertUser(persistedOrgUser);
      }
      if (persistedOrgUser.status !== 'active') {
        return { allowed: false };
      }
    }
    const resolved = orgSyncService.resolveEffectiveIdentity(rawIdentity);
    if (!resolved.allowed) {
      return { allowed: false };
    }
    if (persistedOrgUser) {
      const persistedEmail =
        typeof persistedOrgUser.attributes?.email === 'string' &&
        persistedOrgUser.attributes.email.trim().length > 0
          ? persistedOrgUser.attributes.email.trim()
          : resolved.identity.email;
      return {
        allowed: true,
        identity: {
          ...resolved.identity,
          roles: [...persistedOrgUser.roles],
          departmentId: persistedOrgUser.primaryDeptId,
          ancestorDeptIds: [...persistedOrgUser.ancestorDeptIds],
          permVersion: persistedOrgUser.permVersion,
          ...(persistedEmail !== undefined ? { email: persistedEmail } : {}),
        },
      };
    }
    return { allowed: true, identity: resolved.identity };
  }

  async function resolveEffectivePermissionsForReportAccess(
    liveIdentity: AuthUserIdentity,
    session: PlatformSession,
    epochState: SecurityEpochState,
  ): Promise<EffectivePermissionsResponse | null> {
    const { saved, config } = await loadEffectivePermissionsConfig();
    if (!saved && !hasReportsPageDeclared && !hasCustomDefaultPermissionsHook) {
      return null;
    }
    const catalog = getPermissionsCatalog();
    const isConfiguredAdmin = checkUserIsConfiguredAdmin(liveIdentity);
    const isAssignedAdmin = hasAssignedPlatformAdminRole({
      identity: liveIdentity,
      config,
      orgStore,
    });
    const isAdmin =
      liveIdentity.roles.includes('platform_admin') || isConfiguredAdmin || isAssignedAdmin;
    return resolveEffectivePermissions({
      identity: liveIdentity,
      config,
      catalog,
      orgStore,
      isAdmin,
      isGuest: false,
      permHash: session.permHash,
      policyRevision: epochState.policyRevision,
      isConfiguredAdmin,
    });
  }

  function isReportsPagePermitted(
    liveIdentity: AuthUserIdentity,
    effectivePermissions: EffectivePermissionsResponse | null,
  ): boolean {
    if (!hasReportsPageDeclared) {
      return true;
    }
    if (
      liveIdentity.roles.includes('platform_admin') ||
      checkUserIsConfiguredAdmin(liveIdentity)
    ) {
      return true;
    }
    if (!effectivePermissions) {
      return false;
    }
    if (effectivePermissions.isAdmin) {
      return true;
    }
    return (
      effectivePermissions.allowedPages.includes('*') ||
      effectivePermissions.allowedPages.includes('reports')
    );
  }

  async function requireReportsPageAccess(
    res: ServerResponse,
    session: PlatformSession,
  ): Promise<boolean> {
    if (isGuestSession(session)) {
      sendError(res, 403, 'FORBIDDEN', 'Guest sessions cannot access reports', undefined, {
        vary: 'Cookie, Authorization',
      });
      return false;
    }
    const live = await resolveLiveReportIdentity(session.user);
    if (!live.allowed) {
      sendError(
        res,
        403,
        'SESSION_REVOKED',
        'User account is inactive in organization directory',
        'PURGE_LOCAL_CACHE',
        { vary: 'Cookie, Authorization' },
      );
      return false;
    }
    const epochState = await controlPlaneStore.getSecurityEpoch();
    const effectivePermissions = await resolveEffectivePermissionsForReportAccess(
      live.identity,
      session,
      epochState,
    );
    if (!isReportsPagePermitted(live.identity, effectivePermissions)) {
      sendError(res, 403, 'FORBIDDEN', 'Reports page access is not permitted', undefined, {
        vary: 'Cookie, Authorization',
      });
      return false;
    }
    return true;
  }

  async function resolveOwnerSessionForReport(
    ownerUserId: string,
    epochState: SecurityEpochState,
    explicitSession?: PlatformSession,
  ): Promise<PlatformSession | null> {
    const now = nowMs();
    if (explicitSession && explicitSession.user.userId === ownerUserId) {
      if (
        isGuestSession(explicitSession) ||
        explicitSession.expiresAtMs <= now ||
        explicitSession.securityEpoch !== epochState.globalEpoch
      ) {
        return null;
      }
      return explicitSession;
    }
    const persisted = await controlPlaneStore.getLatestUserSession(ownerUserId);
    if (
      persisted &&
      persisted.status === 'active' &&
      !isGuestSession(persisted) &&
      persisted.expiresAtMs > now &&
      persisted.securityEpoch === epochState.globalEpoch
    ) {
      return {
        sessionId: persisted.sessionId,
        providerId: persisted.providerId,
        user: persisted.user,
        securityEpoch: persisted.securityEpoch,
        permVersion: persisted.permVersion,
        permHash: persisted.permHash,
        createdAtMs: persisted.createdAtMs,
        expiresAtMs: persisted.expiresAtMs,
        status: 'active',
      };
    }
    const persistedOrgUser = await controlPlaneStore.getUser(ownerUserId);
    if (persistedOrgUser) {
      if (orgBridge) {
        orgBridge.syncCachedUser(persistedOrgUser);
      } else {
        orgStore.upsertUser(persistedOrgUser);
      }
    }
    const orgUser = persistedOrgUser ?? orgStore.getUser(ownerUserId);
    if (!orgUser || orgUser.status !== 'active') {
      return null;
    }
    const rawEmail =
      typeof orgUser.attributes?.email === 'string' && orgUser.attributes.email.trim().length > 0
        ? orgUser.attributes.email.trim()
        : undefined;
    const userIdentity: AuthUserIdentity = {
      userId: orgUser.userId,
      displayName: orgUser.displayName,
      ...(rawEmail !== undefined ? { email: rawEmail } : {}),
      departmentId: orgUser.primaryDeptId,
      ancestorDeptIds: [...orgUser.ancestorDeptIds],
      roles: [...orgUser.roles],
      activeSecurityEpoch: epochState.globalEpoch,
      permVersion: orgUser.permVersion,
      isSynthetic: orgUser.isSynthetic,
      externalProvider: orgUser.externalProvider,
      externalSubjectId: orgUser.externalSubjectId,
    };
    return {
      sessionId: `report_sched_${ownerUserId}`,
      providerId: authConfig.providerId,
      user: userIdentity,
      securityEpoch: epochState.globalEpoch,
      permVersion: orgUser.permVersion,
      permHash: computeUserPermHash(userIdentity),
      createdAtMs: now,
      expiresAtMs: now + 60_000,
      status: 'active',
    };
  }

  const reportDeliveryRegistry: ReportDeliveryRegistry =
    options.reports?.deliveryRegistry ??
    createDefaultReportDeliveryRegistry({
      ...(options.reports?.deliveryAdapters
        ? { customAdapters: options.reports.deliveryAdapters }
        : {}),
      ...(options.reports?.allowPrivateNetworkDeliveryUrls !== undefined
        ? {
            webhook: { allowPrivateNetworkUrls: options.reports.allowPrivateNetworkDeliveryUrls },
            feishu: { allowPrivateNetworkUrls: options.reports.allowPrivateNetworkDeliveryUrls },
          }
        : {}),
    });
  if (options.reports?.deliveryRegistry && options.reports.deliveryAdapters) {
    for (const adapter of options.reports.deliveryAdapters) {
      reportDeliveryRegistry.register(adapter, { overwrite: true });
    }
  }
  const reportSchedulerOwnerId =
    options.reports?.schedulerOwnerId?.trim() ||
    `inst_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

  const inFlightManualReportRuns = new Set<string>();

  async function executeReportRoutineForOwner(
    routine: ReportRoutineRecord,
    trigger: ReportRunTrigger,
    explicitSession?: PlatformSession,
    executionMeta?: {
      readonly deliveryIdempotencyKey?: string;
      readonly leaseGuard?: {
        readonly leaseKey: string;
        readonly ownerId: string;
        readonly fenceToken: number;
      };
    },
  ): Promise<
    | { readonly status: 'ok'; readonly response: ReportRoutineRunResponse }
    | { readonly status: 'deleted' }
    | { readonly status: 'lease_lost' }
    | { readonly status: 'skipped'; readonly reason: string }
  > {
    if (inFlightManualReportRuns.has(routine.id)) {
      throw new Error('Routine is already running');
    }
    inFlightManualReportRuns.add(routine.id);
    try {
      await ensureHydrated();

      const recordRejectedRun = async (
        reason: string,
        persistRunRecord: boolean,
      ): Promise<
        | { readonly status: 'ok'; readonly response: ReportRoutineRunResponse }
        | { readonly status: 'deleted' }
        | { readonly status: 'skipped'; readonly reason: string }
      > => {
        const completedMs = nowMs();
        const nowIso = new Date(completedMs).toISOString();
        if (!persistRunRecord) {
          await controlPlaneStore.advanceReportRoutineSchedule(
            routine.ownerUserId,
            routine.domainId,
            routine.id,
            null,
            (latest) => computeNextRunAtIso(latest.schedule, latest.enabled, completedMs),
          );
          return { status: 'skipped', reason };
        }
        const failedRun: ReportRunRecord = {
          runId: `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
          routineId: routine.id,
          domainId: routine.domainId,
          ownerUserId: routine.ownerUserId,
          trigger,
          status: 'failed',
          summary: reason,
          snapshot: null,
          analysis: null,
          aiMode: 'structured_fallback',
          model: null,
          startedAt: nowIso,
          completedAt: nowIso,
          durationMs: 0,
          error: reason,
        };
        const recorded = await controlPlaneStore.recordReportRoutineRun(failedRun, (latest) =>
          computeNextRunAtIso(latest.schedule, latest.enabled, completedMs),
        );
        if (!recorded.recorded || !recorded.routine || !recorded.run) {
          return { status: 'deleted' };
        }
        return {
          status: 'ok',
          response: { ok: true, routine: recorded.routine, run: recorded.run },
        };
      };

      const epochState = await controlPlaneStore.getSecurityEpoch();
      const ownerSession = await resolveOwnerSessionForReport(
        routine.ownerUserId,
        epochState,
        explicitSession,
      );
      if (!ownerSession) {
        return await recordRejectedRun(
          'Owner account is inactive or unavailable',
          trigger === 'manual',
        );
      }

      const live = await resolveLiveReportIdentity(ownerSession.user);
      if (!live.allowed) {
        return await recordRejectedRun('Owner account is inactive or unavailable', false);
      }
      const rbacLive = await resolveIdentityWithRbacAdmin(live.identity);
      const liveIdentity = rbacLive.isAdmin ? rbacLive.identity : live.identity;
      const liveSession: PlatformSession = {
        ...ownerSession,
        user: liveIdentity,
      };
      if (epochState.killSwitchActive && !rbacLive.isAdmin) {
        return await recordRejectedRun(
          'Emergency kill-switch is active; routine execution skipped',
          false,
        );
      }

      const enforcementConfig = await loadLoginEnforcementConfig();
      if (!checkLoginAllowedForUser(liveIdentity, enforcementConfig)) {
        return await recordRejectedRun(
          'Owner account is not permitted to access this workspace',
          false,
        );
      }

      const builtPrincipal = await buildEffectivePrincipal(liveSession);
      if (!builtPrincipal.allowed) {
        return await recordRejectedRun('Owner principal is not authorized', false);
      }

      const effectivePermissions = await resolveEffectivePermissionsForReportAccess(
        liveIdentity,
        liveSession,
        epochState,
      );
      if (!isReportsPagePermitted(liveIdentity, effectivePermissions)) {
        return await recordRejectedRun('Reports page access is not permitted', false);
      }

      const pointer = await pointerAdapter.readPointerAsync(domainExtension.domainId);
      const dataVersion = pointer?.activeVersion ?? 'uninitialized';
      const manifest =
        dataVersion !== 'uninitialized'
          ? await pointerAdapter.readManifestForVersionAsync(domainExtension.domainId, dataVersion)
          : null;
      const publishedAt = pointer?.switchedAt ?? manifest?.generatedAt ?? null;

      const readAllSliceRows = async (
        sliceName: string,
      ): Promise<readonly Record<string, unknown>[]> => {
        if (dataVersion === 'uninitialized') {
          return [];
        }
        const desc = domainSlices.find((s) => s.name === sliceName);
        if (!desc) {
          return [];
        }
        const manifestArtifact = manifest?.artifacts?.find(
          (artifact) => artifact.name === sliceName || artifact.path === desc.lakeArtifact,
        );
        const jsonAlt = resolveManifestSliceArtifact(desc, manifestArtifact, 'json');
        const primary = resolveManifestSliceArtifact(desc, manifestArtifact, null);
        const preferred =
          !options.slicePruner && primary.format === 'parquet' ? jsonAlt : primary;
        const candidates = [preferred.artifactPath];
        if (preferred.artifactPath.endsWith('.parquet')) {
          candidates.push(`${preferred.artifactPath.slice(0, -8)}.json`);
        } else if (preferred.artifactPath.endsWith('.json')) {
          candidates.push(`${preferred.artifactPath.slice(0, -5)}.parquet`);
        }

        for (const artifactPath of candidates) {
          const outcome = await readLakeArtifactBytesIfExists(
            domainExtension.domainId,
            dataVersion,
            artifactPath,
          );
          if (!outcome.ok || !outcome.found) {
            continue;
          }
          if (artifactPath.endsWith('.parquet')) {
            if (!options.slicePruner) {
              continue;
            }
            const queried = await options.slicePruner.queryParquetRows({
              bytes: outcome.bytes,
              compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
              limit: STARTER_MAX_SCAN_ROWS,
              offset: 0,
            });
            return queried.rows;
          }
          const rows = parseReportSliceJsonRows(outcome.bytes);
          return rows.length <= STARTER_MAX_SCAN_ROWS
            ? rows
            : rows.slice(0, STARTER_MAX_SCAN_ROWS);
        }
        return [];
      };

      const resolvePrincipalForDataSource = async (
        dataSourceKey?: string,
      ): Promise<CerbosPrincipal | null> => {
        const res = await buildEffectivePrincipal(liveSession, {
          ...(dataSourceKey ? { activeDrilldownDataSourceKey: dataSourceKey } : {}),
        });
        return res.allowed ? res.principal : null;
      };

      const reader = createStarterAuthorizedDataReader({
        domainExtension,
        session: liveSession,
        orgStore,
        authorizer: permissionsAuthorizer,
        cerbosService,
        dataVersion,
        publishedAt,
        manifestGeneratedAt: manifest?.generatedAt ?? null,
        maxRows: STARTER_MAX_SCAN_ROWS,
        basePrincipal: builtPrincipal.principal,
        effectivePermissions,
        resolvePrincipalForDataSource,
        readAllSliceRows,
      });

      const result = await executeReportRoutine({
        routine,
        trigger,
        domainExtension,
        controlPlaneStore,
        dataVersion,
        publishedAt,
        principal: builtPrincipal.principal,
        effectivePermissions,
        readAuthorizedDataSourceRows: reader.readAuthorizedDataSourceRows,
        readAuthorizedSliceRows: reader.readAuthorizedSliceRows,
        aiEnabled,
        ...(options.reports?.aiEnv !== undefined ? { env: options.reports.aiEnv } : {}),
        ...(options.reports?.aiFetchImpl !== undefined
          ? { fetchImpl: options.reports.aiFetchImpl }
          : {}),
        deliveryRegistry: reportDeliveryRegistry,
        ...(options.reports?.deliveryEnv !== undefined
          ? { deliveryEnv: options.reports.deliveryEnv }
          : {}),
        ...(options.reports?.deliveryFetchImpl !== undefined
          ? { deliveryFetchImpl: options.reports.deliveryFetchImpl }
          : {}),
        ...(options.reports?.deliveryTimeoutMs !== undefined
          ? { deliveryTimeoutMs: options.reports.deliveryTimeoutMs }
          : {}),
        ...(options.reports?.allowPrivateNetworkDeliveryUrls !== undefined
          ? { allowPrivateNetworkUrls: options.reports.allowPrivateNetworkDeliveryUrls }
          : {}),
        ...(executionMeta?.deliveryIdempotencyKey !== undefined
          ? { deliveryIdempotencyKey: executionMeta.deliveryIdempotencyKey }
          : {}),
        ...(executionMeta?.leaseGuard !== undefined
          ? { leaseGuard: executionMeta.leaseGuard }
          : {}),
        nowMs,
      });

      if (result.leaseLost) {
        return { status: 'lease_lost' };
      }
      if (!result.recorded || !result.routine) {
        return { status: 'deleted' };
      }
      return {
        status: 'ok',
        response: {
          ok: true,
          routine: result.routine,
          run: result.run,
        },
      };
    } finally {
      inFlightManualReportRuns.delete(routine.id);
    }
  }

  const resolveReportCronSecretsForRuntime = (): readonly string[] =>
    resolveReportCronSecrets({
      ...(options.reports?.cronSecret !== undefined
        ? { cronSecret: options.reports.cronSecret }
        : {}),
      ...(options.reports?.cronEnv !== undefined ? { env: options.reports.cronEnv } : {}),
    });

  const hasExplicitNowMs = options.auth?.nowMs !== undefined;

  const runScheduledReportsTick = async () => {
    await ensureHydrated();
    const tickOwnerId = `${reportSchedulerOwnerId}:${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    return runReportScheduleTick({
      domainId: domainExtension.domainId,
      controlPlaneStore,
      ownerId: tickOwnerId,
      ...(options.reports?.leaseTtlMs !== undefined
        ? { leaseTtlMs: options.reports.leaseTtlMs }
        : {}),
      ...(hasExplicitNowMs ? { nowMs } : {}),
      executeDueRoutine: async (routine, ctx) =>
        executeReportRoutineForOwner(routine, 'schedule', undefined, {
          deliveryIdempotencyKey: ctx.leaseKey,
          leaseGuard: {
            leaseKey: ctx.leaseKey,
            ownerId: ctx.ownerId,
            fenceToken: ctx.fenceToken,
          },
        }),
    });
  };

  const reportScheduler: ReportRoutineScheduler | null =
    options.reports?.schedulerEnabled === false
      ? null
      : createReportRoutineScheduler({
          domainId: domainExtension.domainId,
          controlPlaneStore,
          intervalMs: options.reports?.schedulerIntervalMs,
          ...(options.reports?.leaseTtlMs !== undefined
            ? { leaseTtlMs: options.reports.leaseTtlMs }
            : {}),
          ownerId: reportSchedulerOwnerId,
          ...(hasExplicitNowMs ? { nowMs } : {}),
          executeDueRoutine: async (routine, ctx) =>
            executeReportRoutineForOwner(routine, 'schedule', undefined, {
              deliveryIdempotencyKey: ctx.leaseKey,
              leaseGuard: {
                leaseKey: ctx.leaseKey,
                ownerId: ctx.ownerId,
                fenceToken: ctx.fenceToken,
              },
            }),
        });

  function extractInternalEffectivePermissions(
    principal?: CerbosPrincipal,
  ): EffectivePermissionsResponse | null {
    const raw = principal?.attr.custom?.__effectivePermissions;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    return raw as EffectivePermissionsResponse;
  }

  function findDataSourceCatalogHookForSlice(
    sliceName?: string,
  ): McpStarterDataSourceDescriptor | undefined {
    if (!sliceName || !domainExtension.dataSourceCatalog) {
      return undefined;
    }
    const matched = domainExtension.dataSourceCatalog.filter(
      (ds) =>
        (ds.sliceName === sliceName ||
          ds.fallbackSliceName === sliceName ||
          Boolean(ds.additionalSliceNames?.includes(sliceName))) &&
        (typeof ds.authorizeAccess === 'function' ||
          typeof ds.filterRowsByPrincipal === 'function' ||
          typeof ds.filterAllowedFields === 'function' ||
          typeof ds.getParquetValueRemaps === 'function'),
    );
    if (matched.length === 0) {
      return undefined;
    }
    if (matched.length === 1) {
      return matched[0];
    }
    const base = matched[0]!;
    const authorizeHooks = matched
      .map((d) => d.authorizeAccess)
      .filter((fn): fn is NonNullable<McpStarterDataSourceDescriptor['authorizeAccess']> => typeof fn === 'function');
    const rowFilterHooks = matched
      .map((d) => d.filterRowsByPrincipal)
      .filter(
        (fn): fn is NonNullable<McpStarterDataSourceDescriptor['filterRowsByPrincipal']> =>
          typeof fn === 'function',
      );
    const fieldFilterHooks = matched
      .map((d) => d.filterAllowedFields)
      .filter(
        (fn): fn is NonNullable<McpStarterDataSourceDescriptor['filterAllowedFields']> =>
          typeof fn === 'function',
      );
    const remapHooks = matched
      .map((d) => d.getParquetValueRemaps)
      .filter(
        (fn): fn is NonNullable<McpStarterDataSourceDescriptor['getParquetValueRemaps']> =>
          typeof fn === 'function',
      );
    return {
      ...base,
      ...(authorizeHooks.length > 0
        ? {
            authorizeAccess: (ctx) => authorizeHooks.every((fn) => fn(ctx)),
          }
        : {}),
      ...(rowFilterHooks.length > 0
        ? {
            filterRowsByPrincipal: (rows, ctx) => {
              let current = rows;
              for (const fn of rowFilterHooks) {
                current = fn(current, ctx);
              }
              return current;
            },
          }
        : {}),
      ...(fieldFilterHooks.length > 0
        ? {
            filterAllowedFields: (fields, ctx) => {
              let current = fields;
              for (const fn of fieldFilterHooks) {
                current = fn(current, ctx);
              }
              return current;
            },
          }
        : {}),
      ...(remapHooks.length > 0
        ? {
            getParquetValueRemaps: (ctx) => remapHooks.flatMap((fn) => [...fn(ctx)]),
          }
        : {}),
    };
  }

  function needsV3RlsWithoutDeclarativePolicy(input: {
    readonly targetKind: string;
    readonly principal?: CerbosPrincipal;
    readonly dsPerms: Readonly<Record<string, EffectiveDataSourcePermission>> | null;
  }): boolean {
    if (!(pdp instanceof V3PermissionsPdp) || pdp.hasDeclarativePolicyForResource(input.targetKind)) {
      return false;
    }
    if (
      !input.principal ||
      input.principal.roles.includes('platform_admin') ||
      input.principal.attr.custom?.isGuest === true
    ) {
      return false;
    }
    if (!input.dsPerms || Object.keys(input.dsPerms).length === 0) {
      return true;
    }
    return Object.values(input.dsPerms).some(
      (perm) =>
        !perm ||
        !perm.allowed ||
        perm.enabled === false ||
        perm.mode === 'denied' ||
        perm.mode === 'expression' ||
        ((perm.mode === 'org_bound' || perm.mode === 'manual') &&
          !perm.allowedValues.includes('*')),
    );
  }

  function compileEffectiveWhereWithDataSourceExpressions(input: {
    readonly baseWhere: CompiledDuckDbWhere;
    readonly targetKind: string;
    readonly sliceName?: string;
    readonly layer?: 'layer1_summary' | 'layer2_row';
    readonly activeDataSourceKey?: string;
    readonly principal: CerbosPrincipal;
    readonly availableColumns?: readonly string[];
    readonly forceDomainCompile?: boolean;
  }): CompiledDuckDbWhere {
    const dsPerms = extractPrincipalDataSourcePermissions(input.principal);
    const hasScopedPolicy =
      hasActiveDataSourceExpressions(dsPerms, {
        activeDataSourceKey: input.activeDataSourceKey,
        catalog: getPermissionsCatalog(),
        dataSourceCatalog: domainExtension.dataSourceCatalog,
        sliceName: input.sliceName,
        targetKind: input.targetKind,
        layer: input.layer,
      }) ||
      hasScopedDataSourcePolicy(dsPerms, {
        activeDataSourceKey: input.activeDataSourceKey,
        catalog: getPermissionsCatalog(),
        dataSourceCatalog: domainExtension.dataSourceCatalog,
        sliceName: input.sliceName,
        targetKind: input.targetKind,
        layer: input.layer,
        principal: input.principal,
      }) ||
      needsV3RlsWithoutDeclarativePolicy({
        targetKind: input.targetKind,
        principal: input.principal,
        dsPerms,
      });
    if (!hasScopedPolicy && !input.forceDomainCompile) {
      return input.baseWhere;
    }
    if (!dsPerms) {
      return hasScopedPolicy ? { allowed: false, sql: '1 = 0', params: [] } : input.baseWhere;
    }
    if (!domainExtension.compileDataSourcePermissionsWhere && !hasScopedPolicy) {
      return input.baseWhere;
    }
    const exprWhere = domainExtension.compileDataSourcePermissionsWhere
      ? domainExtension.compileDataSourcePermissionsWhere({
          targetKind: input.targetKind,
          ...(input.sliceName !== undefined ? { sliceName: input.sliceName } : {}),
          ...(input.activeDataSourceKey !== undefined
            ? { activeDataSourceKey: input.activeDataSourceKey }
            : {}),
          principal: input.principal,
          dataSourcePermissions: dsPerms,
          ...(input.availableColumns !== undefined
            ? { availableColumns: input.availableColumns }
            : {}),
        })
      : compileGenericDataSourcePermissionsWhere({
          catalog: getPermissionsCatalog(),
          columnWhitelists: domainColumnWhitelists,
          dataSourceCatalog: domainExtension.dataSourceCatalog,
          targetKind: input.targetKind,
          ...(input.sliceName !== undefined ? { sliceName: input.sliceName } : {}),
          ...(input.layer !== undefined ? { layer: input.layer } : {}),
          ...(input.activeDataSourceKey !== undefined
            ? { activeDataSourceKey: input.activeDataSourceKey }
            : {}),
          principal: input.principal,
          dataSourcePermissions: dsPerms,
          ...(input.availableColumns !== undefined
            ? { availableColumns: input.availableColumns }
            : {}),
        });
    if (!exprWhere) {
      return { allowed: false, sql: '1 = 0', params: [] };
    }
    return intersectCompiledWhere(input.baseWhere, exprWhere);
  }

  function filterJsonRowsWithDataSourceExpressions(input: {
    readonly rows: readonly Record<string, unknown>[];
    readonly targetKind: string;
    readonly sliceName?: string;
    readonly layer?: 'layer1_summary' | 'layer2_row';
    readonly activeDataSourceKey?: string;
    readonly principal?: CerbosPrincipal;
    readonly dataSourcePermissions?: Readonly<Record<string, EffectiveDataSourcePermission>>;
  }): Record<string, unknown>[] {
    const dsPerms =
      input.dataSourcePermissions ??
      (input.principal ? extractPrincipalDataSourcePermissions(input.principal) : null);
    const hasScopedPolicy =
      hasActiveDataSourceExpressions(dsPerms, {
        activeDataSourceKey: input.activeDataSourceKey,
        catalog: getPermissionsCatalog(),
        dataSourceCatalog: domainExtension.dataSourceCatalog,
        sliceName: input.sliceName,
        targetKind: input.targetKind,
        layer: input.layer,
      }) ||
      hasScopedDataSourcePolicy(dsPerms, {
        activeDataSourceKey: input.activeDataSourceKey,
        catalog: getPermissionsCatalog(),
        dataSourceCatalog: domainExtension.dataSourceCatalog,
        sliceName: input.sliceName,
        targetKind: input.targetKind,
        layer: input.layer,
        principal: input.principal,
      }) ||
      needsV3RlsWithoutDeclarativePolicy({
        targetKind: input.targetKind,
        principal: input.principal,
        dsPerms,
      });
    if (!hasScopedPolicy) {
      return [...input.rows];
    }
    if (!input.principal || !dsPerms) {
      return [];
    }
    if (domainExtension.filterRowsByDataSourcePermissions) {
      return [
        ...domainExtension.filterRowsByDataSourcePermissions({
          targetKind: input.targetKind,
          ...(input.sliceName !== undefined ? { sliceName: input.sliceName } : {}),
          ...(input.activeDataSourceKey !== undefined
            ? { activeDataSourceKey: input.activeDataSourceKey }
            : {}),
          principal: input.principal,
          dataSourcePermissions: dsPerms,
          rows: input.rows,
        }),
      ];
    }
    return [
      ...filterRowsWithGenericDataSourcePermissions({
        catalog: getPermissionsCatalog(),
        columnWhitelists: domainColumnWhitelists,
        dataSourceCatalog: domainExtension.dataSourceCatalog,
        targetKind: input.targetKind,
        ...(input.sliceName !== undefined ? { sliceName: input.sliceName } : {}),
        ...(input.layer !== undefined ? { layer: input.layer } : {}),
        ...(input.activeDataSourceKey !== undefined
          ? { activeDataSourceKey: input.activeDataSourceKey }
          : {}),
        principal: input.principal,
        dataSourcePermissions: dsPerms,
        rows: input.rows,
      }),
    ];
  }

  async function pruneConditionalSliceBytes(input: {
    readonly artifactPath: string;
    readonly rawBytes: Uint8Array;
    readonly targetKind: string;
    readonly plan: CerbosPlanInput;
    readonly compiledWhere: CompiledDuckDbWhere;
    readonly baseCerbosWhere?: CompiledDuckDbWhere;
    readonly viewName?: string;
    readonly principal?: CerbosPrincipal;
    readonly sliceName?: string;
    readonly layer?: 'layer1_summary' | 'layer2_row';
    readonly activeDataSourceKey?: string;
    readonly dataSourcePermissions?: Readonly<Record<string, EffectiveDataSourcePermission>>;
    readonly allowedColumns?: readonly string[] | null;
    readonly excludedColumns?: readonly string[] | null;
    readonly effectivePermissions?: EffectivePermissionsResponse | null;
  }): Promise<{
    readonly bytes: Uint8Array;
    readonly rowCount: number;
    readonly byteSize: number;
    readonly sha256: string;
  }> {
    const effectiveSliceName = input.sliceName ?? input.viewName;
    const effectivePerms =
      input.effectivePermissions ?? extractInternalEffectivePermissions(input.principal);
    const catalogHookDs =
      effectivePerms &&
      input.principal &&
      !input.principal.roles.includes('platform_admin') &&
      input.principal.attr.custom?.isGuest !== true
        ? findDataSourceCatalogHookForSlice(effectiveSliceName)
        : undefined;

    if (catalogHookDs?.authorizeAccess && input.principal) {
      if (
        !catalogHookDs.authorizeAccess({
          principal: input.principal,
          effectivePermissions: effectivePerms,
        })
      ) {
        if (input.artifactPath.endsWith('.parquet')) {
          if (!options.slicePruner) {
            throw new SlicePrunerUnavailableError(
              'Parquet slice pruning requires ServerSlicePruner to be configured',
            );
          }
          const pruned = await options.slicePruner.pruneParquetBuffer({
            bytes: input.rawBytes,
            compiledWhere: { allowed: true, sql: '1 = 0', params: [] },
            viewName: input.viewName,
            ...(input.allowedColumns ? { allowedColumns: input.allowedColumns } : {}),
            ...(input.excludedColumns && input.excludedColumns.length > 0
              ? { excludedColumns: input.excludedColumns }
              : {}),
          });
          const sha256 = createHash('sha256').update(pruned.bytes).digest('hex');
          return {
            bytes: pruned.bytes,
            rowCount: 0,
            byteSize: pruned.bytes.byteLength,
            sha256,
          };
        }
        const parsedEmpty = parseJsonSliceRows(input.rawBytes);
        const outBytes = parsedEmpty.wrapResult([]);
        const sha256 = createHash('sha256').update(outBytes).digest('hex');
        return {
          bytes: outBytes,
          rowCount: 0,
          byteSize: outBytes.byteLength,
          sha256,
        };
      }
    }

    if (input.artifactPath.endsWith('.parquet')) {
      if (!options.slicePruner) {
        throw new SlicePrunerUnavailableError(
          'Parquet slice pruning requires ServerSlicePruner to be configured',
        );
      }
      try {
        let parquetWhere = input.compiledWhere;
        if (
          input.principal &&
          typeof options.slicePruner.inspectParquetColumns === 'function' &&
          (hasActiveDataSourceExpressions(
            input.dataSourcePermissions ?? extractPrincipalDataSourcePermissions(input.principal),
            {
              activeDataSourceKey: input.activeDataSourceKey,
              catalog: getPermissionsCatalog(),
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              sliceName: effectiveSliceName,
              targetKind: input.targetKind,
              layer: input.layer,
            },
          ) ||
            hasScopedDataSourcePolicy(
              input.dataSourcePermissions ?? extractPrincipalDataSourcePermissions(input.principal),
              {
                activeDataSourceKey: input.activeDataSourceKey,
                catalog: getPermissionsCatalog(),
                dataSourceCatalog: domainExtension.dataSourceCatalog,
                sliceName: effectiveSliceName,
                targetKind: input.targetKind,
                layer: input.layer,
                principal: input.principal,
              },
            ) ||
            (input.layer === 'layer2_row' &&
              needsV3RlsWithoutDeclarativePolicy({
                targetKind: input.targetKind,
                principal: input.principal,
                dsPerms:
                  input.dataSourcePermissions ??
                  extractPrincipalDataSourcePermissions(input.principal),
              })) ||
            Boolean(catalogHookDs?.filterRowsByPrincipal))
        ) {
          const availableColumns = await options.slicePruner.inspectParquetColumns(input.rawBytes);
          parquetWhere = compileEffectiveWhereWithDataSourceExpressions({
            baseWhere: input.baseCerbosWhere ?? { allowed: true, sql: '1 = 1', params: [] },
            targetKind: input.targetKind,
            sliceName: effectiveSliceName,
            layer: input.layer,
            activeDataSourceKey: input.activeDataSourceKey,
            principal: input.principal,
            availableColumns,
            forceDomainCompile: Boolean(catalogHookDs?.filterRowsByPrincipal),
          });
        }
        const valueRemaps =
          catalogHookDs?.getParquetValueRemaps && input.principal
            ? catalogHookDs.getParquetValueRemaps({
                principal: input.principal,
                effectivePermissions: effectivePerms,
              })
            : [];
        const pruned = await options.slicePruner.pruneParquetBuffer({
          bytes: input.rawBytes,
          compiledWhere: parquetWhere,
          viewName: input.viewName,
          ...(input.allowedColumns ? { allowedColumns: input.allowedColumns } : {}),
          ...(input.excludedColumns && input.excludedColumns.length > 0
            ? { excludedColumns: input.excludedColumns }
            : {}),
          ...(valueRemaps.length > 0 ? { valueRemaps } : {}),
        });
        const sha256 = createHash('sha256').update(pruned.bytes).digest('hex');
        return {
          bytes: pruned.bytes,
          rowCount: pruned.rowCount,
          byteSize: pruned.bytes.byteLength,
          sha256,
        };
      } catch (error) {
        if (
          error instanceof SlicePrunerUnavailableError ||
          error instanceof InvalidDrilldownFilterError
        ) {
          throw error;
        }
        throw new SlicePrunerUnavailableError('Failed to prune Parquet slice artifact');
      }
    }

    let parsedSlice: ReturnType<typeof parseJsonSliceRows>;
    try {
      parsedSlice = parseJsonSliceRows(input.rawBytes);
    } catch (error) {
      if (error instanceof InvalidDrilldownFilterError) {
        throw error;
      }
      throw new SlicePrunerUnavailableError('Failed to parse JSON slice artifact for pruning');
    }
    const cerbosFiltered = filterRowsByCerbosPlan(
      input.plan,
      input.targetKind,
      domainColumnWhitelists,
      parsedSlice.rows,
      { maxDepth: 32, maxNodes: 512 },
    );
    let filtered = filterJsonRowsWithDataSourceExpressions({
      rows: cerbosFiltered,
      targetKind: input.targetKind,
      sliceName: effectiveSliceName,
      layer: input.layer,
      activeDataSourceKey: input.activeDataSourceKey,
      principal: input.principal,
      dataSourcePermissions: input.dataSourcePermissions,
    });
    if (catalogHookDs?.filterRowsByPrincipal && input.principal) {
      filtered = [
        ...catalogHookDs.filterRowsByPrincipal(filtered, {
          principal: input.principal,
          effectivePermissions: effectivePerms,
        }),
      ];
    }
    if (input.allowedColumns) {
      filtered = filtered
        .map((row) => projectRowToAllowedColumns(row, input.allowedColumns!))
        .filter((row) => Object.keys(row).length > 0);
    }
    if (input.excludedColumns && input.excludedColumns.length > 0) {
      filtered = filtered.map((row) => excludeRowColumns(row, input.excludedColumns!));
    }
    const outBytes = parsedSlice.wrapResult(filtered);
    const sha256 = createHash('sha256').update(outBytes).digest('hex');
    return {
      bytes: outBytes,
      rowCount: filtered.length,
      byteSize: outBytes.byteLength,
      sha256,
    };
  }

  function buildSessionSetCookie(sessionId: string, maxAgeSeconds = authConfig.sessionTtlSeconds): string {
    return formatSetCookie(
      sessionCookieName,
      signSessionCookieValue(sessionId, authConfig.sessionSecret),
      {
        httpOnly: true,
        secure: authConfig.cookieSecure,
        sameSite: 'Lax',
        path: '/',
        maxAge: maxAgeSeconds,
      },
    );
  }

  function buildClearSessionCookie(): string {
    return formatSetCookie(sessionCookieName, '', {
      httpOnly: true,
      secure: authConfig.cookieSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: 0,
    });
  }

  function buildOauthTxSetCookie(bindToken: string): string {
    return formatSetCookie(oauthTxCookieName, bindToken, {
      httpOnly: true,
      secure: authConfig.cookieSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: 300,
    });
  }

  function buildClearOauthTxCookie(): string {
    return formatSetCookie(oauthTxCookieName, '', {
      httpOnly: true,
      secure: authConfig.cookieSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: 0,
    });
  }

  function mintRefreshPayload(
    session: PlatformSession,
    effectiveUser?: AuthUserIdentity,
    policyRevisionOverride?: number,
  ): AuthRefreshResponse {
    const resolvedUser = effectiveUser ?? session.user;
    const resolvedPolicyRevision =
      policyRevisionOverride ?? sessionStore.policyRevision ?? 1;
    const currentSec = Math.floor(nowMs() / 1000);
    const accessToken = signAccessJwt(
      {
        sub: resolvedUser.userId,
        sid: session.sessionId,
        pv: resolvedUser.permVersion,
        ep: session.securityEpoch,
        roles: resolvedUser.roles,
        synth: Boolean(resolvedUser.isSynthetic),
      },
      authConfig.sessionSecret,
      authConfig.jwtTtlSeconds,
      currentSec,
    );
    const shouldRecomputePermHash =
      Boolean(effectiveUser) ||
      (policyRevisionOverride !== undefined &&
        sessionStore.policyRevision !== policyRevisionOverride);
    const permHash = shouldRecomputePermHash
      ? computeUserPermHash(resolvedUser, resolvedPolicyRevision)
      : session.permHash;
    return {
      ok: true,
      accessToken,
      tokenType: 'Bearer',
      expiresIn: authConfig.jwtTtlSeconds,
      user: resolvedUser,
      securityEpoch: session.securityEpoch,
      permHash,
      policyRevision: resolvedPolicyRevision,
    };
  }

  let hydratePromise: Promise<void> | null = null;
  let resolvedActivePointerIsSynthetic = true;

  async function readActivePointer() {
    const pointer = await pointerAdapter.readPointerAsync(domainExtension.domainId);
    resolvedActivePointerIsSynthetic = pointer?.isSynthetic ?? true;
    return pointer;
  }

  async function ensureHydrated(): Promise<void> {
    if (!hydratePromise) {
      hydratePromise = (async () => {
        if (sessionBridge) {
          await sessionBridge.hydrate();
        }
        if (orgBridge) {
          await orgBridge.hydrate();
          if (!options.orgSync?.store && orgSnapshotPath !== undefined) {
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
        }
        await pointerAdapter.hydrate(domainExtension.domainId);
        await readActivePointer();
        const startupEpoch = await controlPlaneStore.getSecurityEpoch();
        const storedPolicies = await controlPlaneStore.listPolicies();
        if (storedPolicies.length > 0 && isInProcessDeclarativePolicyEngine(cerbosService)) {
          cerbosService.replacePolicies(buildMergedDeclarativePolicies(storedPolicies));
        }
        hydratedPolicyRevision = startupEpoch.policyRevision;
      })().catch((err) => {
        hydratePromise = null;
        throw err;
      });
    }
    await hydratePromise;
  }

  function buildMergedDeclarativePolicies(
    storedPolicies: Awaited<ReturnType<ControlPlaneStore['listPolicies']>>,
  ): readonly DeclarativeCerbosPolicy[] {
    const merged = new Map<string, DeclarativeCerbosPolicy>();
    for (const basePolicy of initialPolicies) {
      merged.set(basePolicy.id, basePolicy);
    }
    for (const stored of storedPolicies) {
      if (stored.domainId !== null && stored.domainId !== domainExtension.domainId) {
        continue;
      }
      const normalized: DeclarativeCerbosPolicy = {
        ...stored.policy,
        disabled: stored.disabled || Boolean(stored.policy.disabled),
      };
      merged.set(normalized.id, normalized);
    }
    return Array.from(merged.values());
  }

  function applyEpochToSessionStore(epochState: SecurityEpochState): void {
    if (sessionBridge) {
      if (
        epochState.killSwitchActive !== sessionBridge.killSwitchActive ||
        epochState.globalEpoch > sessionBridge.currentSecurityEpoch
      ) {
        sessionBridge.applyKillSwitchState(epochState);
      }
      if (epochState.policyRevision !== sessionBridge.policyRevision) {
        sessionBridge.applyRemotePolicyRevision(epochState.policyRevision);
      }
      return;
    }

    while (sessionStore.currentSecurityEpoch < epochState.globalEpoch) {
      sessionStore.bumpSecurityEpoch();
    }
    if (
      sessionStore.policyRevision !== undefined &&
      sessionStore.policyRevision !== epochState.policyRevision
    ) {
      sessionStore.setPolicyRevision?.(epochState.policyRevision);
    }
  }

  let hydratedPolicyRevision = 0;
  let sessionRehydratePromise: Promise<void> | null = null;
  let orgRehydratePromise: Promise<void> | null = null;
  let policyRehydratePromise: Promise<void> | null = null;

  async function reloadDeclarativePoliciesFromControlPlane(): Promise<void> {
    const epochBefore = await controlPlaneStore.getSecurityEpoch();
    if (isInProcessDeclarativePolicyEngine(cerbosService)) {
      const storedPolicies = await controlPlaneStore.listPolicies();
      // Atomic single synchronous replacePolicies avoids any transient permissive microtask window.
      cerbosService.replacePolicies(buildMergedDeclarativePolicies(storedPolicies));
    }
    hydratedPolicyRevision = epochBefore.policyRevision;
    clearPrunedSliceCache();
  }

  async function syncSessionCacheRevision(
    currentEpoch: SecurityEpochState,
  ): Promise<SecurityEpochState> {
    let epochState = currentEpoch;
    const remoteSessionRevision = epochState.sessionRevision ?? 1;
    if (sessionBridge && remoteSessionRevision > sessionBridge.hydratedSessionRevision) {
      if (!sessionRehydratePromise) {
        sessionRehydratePromise = sessionBridge
          .invalidateCacheForRevision(remoteSessionRevision)
          .finally(() => {
            sessionRehydratePromise = null;
          });
      }
      await sessionRehydratePromise;
      epochState = await controlPlaneStore.getSecurityEpoch();
      const latestSessionRevision = epochState.sessionRevision ?? 1;
      if (latestSessionRevision > sessionBridge.hydratedSessionRevision) {
        await sessionBridge.invalidateCacheForRevision(latestSessionRevision);
      }
    }
    return epochState;
  }

  async function syncControlPlaneEpoch(): Promise<SecurityEpochState> {
    await ensureHydrated();
    let epochState = await controlPlaneStore.getSecurityEpoch();

    // Evict stale L1 session cache BEFORE applying epoch/policy revision so passive replicas
    // never reuse pre-revocation or pre-demotion cached sessions (O(1) invalidation + per-session hydration).
    epochState = await syncSessionCacheRevision(epochState);

    const remoteOrgRevision = epochState.orgRevision ?? 1;
    if (orgBridge && remoteOrgRevision > orgBridge.hydratedOrgRevision) {
      if (!orgRehydratePromise) {
        orgRehydratePromise = orgBridge
          .hydrate()
          .then(() => {
            clearPrunedSliceCache();
          })
          .finally(() => {
            orgRehydratePromise = null;
          });
      }
      await orgRehydratePromise;
      const latestEpoch = await controlPlaneStore.getSecurityEpoch();
      if ((latestEpoch.orgRevision ?? 1) > orgBridge.hydratedOrgRevision) {
        await orgBridge.hydrate();
        clearPrunedSliceCache();
      }
      epochState = latestEpoch;
    }

    if (epochState.policyRevision > hydratedPolicyRevision) {
      if (!policyRehydratePromise) {
        policyRehydratePromise = reloadDeclarativePoliciesFromControlPlane().finally(() => {
          policyRehydratePromise = null;
        });
      }
      await policyRehydratePromise;
      const latestEpoch = await controlPlaneStore.getSecurityEpoch();
      if (latestEpoch.policyRevision > hydratedPolicyRevision) {
        await reloadDeclarativePoliciesFromControlPlane();
      }
      epochState = latestEpoch;
    }

    // Re-check sessionRevision in case a compound org/policy mutation bumped session_revision
    // while orgBridge or declarative policies were reloading.
    epochState = await syncSessionCacheRevision(epochState);

    applyEpochToSessionStore(epochState);
    return epochState;
  }

  function applyFeishuUserIdToIdentity(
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
        const explicitSnapshotPath =
          options.orgSync?.snapshotPath ?? authConfig.orgSync.snapshotPath;
        if (explicitSnapshotPath) {
          orgStore.saveSnapshotAtomic(explicitSnapshotPath, provider.providerId, nowMs());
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

  function authenticate(req: IncomingMessage): AuthenticateRequestResult {
    return authenticateRequest(req, {
      sessionStore,
      sessionSecret: authConfig.sessionSecret,
      cookieSecure: authConfig.cookieSecure,
      nowMs: nowMs(),
    });
  }

  function toPlatformSessionFromPersisted(record: PersistedSessionRecord): PlatformSession {
    return {
      sessionId: record.sessionId,
      providerId: record.providerId,
      clientType: record.clientType ?? 'WEB',
      deviceCodeId: record.deviceCodeId ?? null,
      user: {
        ...record.user,
        ancestorDeptIds: [...record.user.ancestorDeptIds],
        roles: [...record.user.roles],
        ...(record.user.attributes !== undefined
          ? { attributes: { ...record.user.attributes } }
          : {}),
      },
      status: record.status,
      securityEpoch: record.securityEpoch,
      permVersion: record.permVersion,
      permHash: record.permHash,
      createdAtMs: record.createdAtMs,
      expiresAtMs: record.expiresAtMs,
    };
  }

  function extractVerifiedWebCredentials(
    req: IncomingMessage,
    nowSec: number,
  ): {
    readonly sessionId: string;
    readonly cookieSid: string | null;
    readonly jwtClaims?: AuthJwtClaims;
  } | null {
    const cookies = parseCookieHeader(req.headers.cookie);
    const rawCookie = cookies[sessionCookieName];
    const cookiePresent = rawCookie !== undefined && rawCookie.length > 0;
    const cookieSid = cookiePresent
      ? verifySessionCookieValue(rawCookie, authConfig.sessionSecret)
      : null;
    if (cookiePresent && !cookieSid) {
      return null;
    }

    let jwtClaims: AuthJwtClaims | undefined;
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
      if (!match?.[1]) {
        return null;
      }
      const verified = verifyAccessJwt(match[1], authConfig.sessionSecret, nowSec);
      if (!verified.ok) {
        return null;
      }
      jwtClaims = verified.claims;
    }

    if (!cookieSid && !jwtClaims) {
      return null;
    }
    if (cookieSid && jwtClaims && cookieSid !== jwtClaims.sid) {
      return null;
    }
    return {
      sessionId: cookieSid ?? jwtClaims!.sid,
      cookieSid,
      jwtClaims,
    };
  }

  async function finalizeAuthenticatedWebRequest(
    rawAuth: Extract<AuthenticateRequestResult, { readonly ok: true }>,
    epochState: SecurityEpochState,
  ): Promise<{
    readonly auth: AuthenticateRequestResult;
    readonly epochState: SecurityEpochState;
  }> {
    const isGuest = isGuestSession(rawAuth.session);
    const effOrg = isGuest
      ? { allowed: true as const, identity: rawAuth.session.user }
      : orgSyncService.resolveEffectiveIdentity(rawAuth.session.user);
    const rbacResolved = isGuest
      ? { identity: rawAuth.session.user, isAdmin: false, isAssignedAdmin: false }
      : await resolveIdentityWithRbacAdmin(effOrg.allowed ? effOrg.identity : rawAuth.session.user);
    const baseIdentityForPermHash = effOrg.allowed ? effOrg.identity : rawAuth.session.user;
    const rbacRoleChanged =
      rbacResolved.isAdmin !== rawAuth.session.user.roles.includes('platform_admin');
    const permHashUser = rbacResolved.isAdmin
      ? rbacResolved.identity
      : baseIdentityForPermHash;
    const permHash = isGuest
      ? rawAuth.session.permHash
      : rbacRoleChanged
        ? computeUserPermHash(permHashUser, epochState.policyRevision)
        : sessionStore.policyRevision === epochState.policyRevision
          ? rawAuth.session.permHash
          : computeUserPermHash(permHashUser, epochState.policyRevision);
    const auth: Extract<AuthenticateRequestResult, { readonly ok: true }> = {
      ...rawAuth,
      session: {
        ...rawAuth.session,
        user: {
          ...rawAuth.session.user,
          ancestorDeptIds: [...rawAuth.session.user.ancestorDeptIds],
          roles: [...rawAuth.session.user.roles],
        },
        permHash,
      },
    };
    if (epochState.killSwitchActive && !rbacResolved.isAdmin) {
      return {
        epochState,
        auth: {
          ok: false,
          statusCode: 403,
          code: 'KILL_SWITCH_ACTIVE',
          message: 'Emergency kill-switch is active',
          action: 'PURGE_LOCAL_CACHE',
          epochMismatch: true,
          session: auth.session,
        },
      };
    }
    return { auth, epochState };
  }

  async function authenticateWithControlPlane(req: IncomingMessage): Promise<{
    readonly auth: AuthenticateRequestResult;
    readonly epochState: SecurityEpochState;
  }> {
    const epochState = await syncControlPlaneEpoch();
    const rawAuth = authenticate(req);
    if (rawAuth.ok) {
      return finalizeAuthenticatedWebRequest(rawAuth, epochState);
    }

    const auth: AuthenticateRequestResult = rawAuth;
    if (!auth.ok && auth.statusCode === 401) {
      const creds = extractVerifiedWebCredentials(req, Math.floor(nowMs() / 1000));
      if (creds) {
        const persisted = await controlPlaneStore.getSession(creds.sessionId);
        if (
          persisted?.clientType === 'MCP' ||
          persisted?.user.isGuest === true ||
          persisted?.user.userId === GUEST_USER_ID
        ) {
          return { auth, epochState };
        }
        const persistedRevoked = persisted?.status === 'revoked';
        const persistedStale =
          persisted !== null && persisted.securityEpoch < epochState.globalEpoch;
        const jwtStale =
          creds.jwtClaims !== undefined && creds.jwtClaims.ep !== epochState.globalEpoch;

        if (persistedRevoked || persistedStale || jwtStale) {
          const epochMismatch = persistedStale || jwtStale;
          const roles = persisted?.user.roles ?? creds.jwtClaims?.roles ?? [];
          let isRbacOrConfiguredAdmin = roles.includes('platform_admin');
          if (epochState.killSwitchActive && !isRbacOrConfiguredAdmin && persisted?.user) {
            const resolvedAdmin = await resolveIdentityWithRbacAdmin(persisted.user);
            isRbacOrConfiguredAdmin = resolvedAdmin.isAdmin;
          }
          const killSwitchBlocks = epochState.killSwitchActive && !isRbacOrConfiguredAdmin;
          return {
            epochState,
            auth: {
              ok: false,
              statusCode: 403,
              code: killSwitchBlocks ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
              message: killSwitchBlocks
                ? 'Emergency kill-switch is active'
                : epochMismatch
                  ? 'Security epoch mismatch'
                  : 'Session has been revoked',
              action: 'PURGE_LOCAL_CACHE',
              epochMismatch,
              ...(persisted ? { session: toPlatformSessionFromPersisted(persisted) } : {}),
            },
          };
        }

        if (
          persisted &&
          persisted.status === 'active' &&
          persisted.securityEpoch === epochState.globalEpoch &&
          persisted.expiresAtMs > nowMs() &&
          sessionBridge
        ) {
          await sessionBridge.hydrateSession(persisted);
          const reAuth = authenticate(req);
          if (reAuth.ok) {
            return finalizeAuthenticatedWebRequest(reAuth, epochState);
          }
          return { auth: reAuth, epochState };
        }
      }
    }

    return { auth, epochState };
  }

  async function enforceLoginAllowlistForSession(
    res: ServerResponse,
    session: PlatformSession,
    extraHeaders?: Record<string, string | string[]>,
  ): Promise<boolean> {
    if (isGuestSession(session)) {
      return true;
    }
    await ensureHydrated();
    const rawMeta = await controlPlaneStore.getPermissionsPolicyMetadata(domainExtension.domainId);
    const catalog = getPermissionsCatalog();
    const enforcementMeta = rawMeta
      ? normalizePermissionsPolicyConfig(rawMeta, catalog)
      : domainExtension.permissionsCatalog || hasCustomDefaultPermissionsHook
        ? createRuntimeDefaultPermissionsConfig(domainExtension.permissionsCatalog)
        : null;
    if (!enforcementMeta) {
      return true;
    }
    const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(session.user);
    const identity = effectiveIdentity.allowed ? effectiveIdentity.identity : session.user;

    // Fast-path O(1) allowlist evaluation without hydrating all N rows of user_role_assignments / login_allowlist
    if (
      identity.roles.includes('platform_admin') ||
      isIdentityConfiguredAdmin(identity, orgStore) ||
      (await hasAssignedPlatformAdminRoleForIdentity(identity, orgStore, rawMeta !== null))
    ) {
      return true;
    }

    const identityProvider = identity.externalProvider ?? activeProviderId;
    const allowFixtureUsers = activeProviderId === 'mock' || identity.isSynthetic === true;
    const userIds = new Set<string>();
    const emails = new Set<string>();
    const deptIds = new Set<string>();
    const addUserTokens = (raw: string | undefined, tokenProvider?: string): void => {
      if (!raw || !raw.trim()) return;
      for (const alias of buildUserIdAliases(raw.trim(), tokenProvider ?? identityProvider)) {
        userIds.add(alias);
      }
    };
    addUserTokens(identity.userId);
    addUserTokens(identity.externalSubjectId);
    if (identity.externalIdentities) {
      for (const [providerKey, subjectVal] of Object.entries(identity.externalIdentities)) {
        addUserTokens(`${providerKey}:${subjectVal}`, providerKey);
        addUserTokens(subjectVal, providerKey);
      }
    }
    if (identity.email?.trim()) {
      emails.add(identity.email.trim().toLowerCase());
    }
    if (identity.departmentId?.trim()) {
      deptIds.add(identity.departmentId.trim());
    }
    for (const anc of identity.ancestorDeptIds ?? []) {
      if (anc.trim()) deptIds.add(anc.trim());
    }
    const group = resolveUserAliasEquivalenceGroup(
      identity.userId,
      orgStore,
      allowFixtureUsers ? domainExtension.directoryFixtures?.users : undefined,
      identityProvider,
    );
    addUserTokens(group.canonicalUserId);
    for (const alias of group.aliases) {
      addUserTokens(alias);
    }
    const matchedOrg = findOrgUserByIdentityTokens(
      Array.from(userIds),
      orgStore,
      identityProvider,
    );
    if (matchedOrg) {
      const info = extractOrgUserIdentityInfo(matchedOrg);
      for (const tok of info.tokens) {
        addUserTokens(tok, matchedOrg.externalProvider ?? identityProvider);
      }
      if (info.email) emails.add(info.email.toLowerCase());
      if (matchedOrg.primaryDeptId) deptIds.add(matchedOrg.primaryDeptId);
      for (const d of matchedOrg.deptIds) deptIds.add(d);
      for (const d of matchedOrg.ancestorDeptIds) deptIds.add(d);
    }
    // Include full org-graph dept rule keys (primary + secondary department ancestors and catalog keys)
    // to maintain 100% parity with login-time `isUserAllowedToLogin`.
    for (const deptToken of resolveUserAllowlistDeptTokens(identity, orgStore, catalog)) {
      if (deptToken.trim()) {
        deptIds.add(deptToken.trim());
      }
    }
    // Include department catalog aliases/externalIds matching the user's departments
    for (const deptId of Array.from(deptIds)) {
      const deptRec = orgStore.getDepartment?.(deptId);
      if (deptRec?.departmentId) deptIds.add(deptRec.departmentId);
      if (deptRec?.externalId) deptIds.add(deptRec.externalId);
      if (deptRec?.deptId) deptIds.add(deptRec.deptId);
    }

    const matchedInStore = await controlPlaneStore.hasLoginAllowlistMatch(
      domainExtension.domainId,
      {
        userIds: Array.from(userIds),
        emails: Array.from(emails),
        deptIds: Array.from(deptIds),
      },
    );
    if (matchedInStore) {
      return true;
    }

    // Preserve fallback when no config has been saved yet and default catalog defines static entries
    if (!rawMeta && checkLoginAllowedForUser(identity, enforcementMeta)) {
      return true;
    }

    sessionStore.revokeUserSessions(session.user.userId);
    await controlPlaneStore.revokeUserSessions(session.user.userId, 'LOGIN_ALLOWLIST_EXCLUDED');
    await sessionBridge?.flush();
    await auditLogger.logEvent({
      actorUserId: session.user.userId,
      eventAction: 'LOGIN_ALLOWLIST_DENIED',
      channel: 'WEB',
      resourceKind: 'auth_login_allowlist',
      permHash: session.permHash,
      decision: 'DENY',
      detail: { reason: 'excluded_by_login_allowlist' },
    });
    sendError(
      res,
      403,
      'LOGIN_NOT_ALLOWED',
      'Your account is not in the permitted login allowlist',
      'PURGE_LOCAL_CACHE',
      extraHeaders ?? { 'set-cookie': [buildClearSessionCookie(), buildClearOauthTxCookie()] },
    );
    return false;
  }

  async function requireAuth(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<{
    readonly session: PlatformSession;
    readonly epochState: SecurityEpochState;
    readonly authMethod: PlatformRequestAuthMethod;
  } | null> {
    const { auth, epochState } = await authenticateWithControlPlane(req);
    if (!auth.ok) {
      if (epochState.killSwitchActive && auth.code === 'SESSION_REVOKED') {
        sendError(
          res,
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active',
          'PURGE_LOCAL_CACHE',
        );
        return null;
      }
      sendAuthFailure(res, auth);
      return null;
    }
    if (!(await enforceLoginAllowlistForSession(res, auth.session))) {
      return null;
    }
    return { session: auth.session, epochState, authMethod: auth.authMethod };
  }

  async function resolveOptionalViewerRole(req: IncomingMessage): Promise<StatusViewerRole> {
    try {
      const { auth, epochState } = await authenticateWithControlPlane(req);
      if (!auth.ok) {
        return 'anonymous';
      }
      const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(auth.session.user);
      if (!effectiveIdentity.allowed) {
        return 'anonymous';
      }
      const resolvedAdmin = await resolveIdentityWithRbacAdmin(effectiveIdentity.identity);
      const isPlatformAdmin = resolvedAdmin.isAdmin;
      if (epochState.killSwitchActive && !isPlatformAdmin) {
        return 'anonymous';
      }
      return isPlatformAdmin ? 'platform_admin' : 'authenticated';
    } catch {
      return 'anonymous';
    }
  }

  async function requireAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    resourceKind = 'auth_security_epoch',
  ): Promise<{
    readonly session: PlatformSession;
    readonly epochState: SecurityEpochState;
    readonly authMethod: PlatformRequestAuthMethod;
  } | null> {
    const authed = await requireAuth(req, res);
    if (!authed) {
      return null;
    }
    if (isGuestSession(authed.session)) {
      const requestPath = new URL(req.url ?? '/', 'http://localhost').pathname;
      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        eventAction: 'ADMIN_ACCESS_DENIED',
        channel: 'ADMIN_API',
        resourceKind,
        permHash: authed.session.permHash,
        decision: 'DENY',
        detail: {
          method: req.method ?? 'GET',
          path: requestPath,
          reason: 'guest_read_only',
          roles: authed.session.user.roles,
        },
      });
      sendError(res, 403, 'FORBIDDEN', 'Guest sessions are read-only');
      return null;
    }
    const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(authed.session.user);
    if (!effectiveIdentity.allowed) {
      const requestPath = new URL(req.url ?? '/', 'http://localhost').pathname;
      sessionStore.revokeUserSessions(authed.session.user.userId);
      await controlPlaneStore.revokeUserSessions(
        authed.session.user.userId,
        'ORG_USER_INACTIVE',
      );
      await sessionBridge?.flush();
      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        eventAction: 'ADMIN_ACCESS_DENIED',
        channel: 'ADMIN_API',
        resourceKind,
        permHash: authed.session.permHash,
        decision: 'DENY',
        detail: {
          method: req.method ?? 'GET',
          path: requestPath,
          reason: effectiveIdentity.reason ?? 'user_inactive',
          roles: authed.session.user.roles,
        },
      });
      sendError(
        res,
        403,
        'SESSION_REVOKED',
        'User account is inactive in organization directory',
        'PURGE_LOCAL_CACHE',
      );
      return null;
    }
    const resolvedAdmin = await resolveIdentityWithRbacAdmin(effectiveIdentity.identity);
    const isPlatformAdmin = resolvedAdmin.isAdmin;
    if (!isPlatformAdmin) {
      const requestPath = new URL(req.url ?? '/', 'http://localhost').pathname;
      await auditLogger.logEvent({
        actorUserId: authed.session.user.userId,
        eventAction: 'ADMIN_ACCESS_DENIED',
        channel: 'ADMIN_API',
        resourceKind,
        permHash: authed.session.permHash,
        decision: 'DENY',
        detail: {
          method: req.method ?? 'GET',
          path: requestPath,
          reason: 'platform_admin_required',
          roles: effectiveIdentity.identity.roles,
        },
      });
      sendError(res, 403, 'FORBIDDEN', 'Platform admin role required');
      return null;
    }
    return authed;
  }

  function ensureMcpRuntimeAvailable(
    res: ServerResponse,
    epochState: SecurityEpochState,
    includeOAuthAccessDenied = false,
  ): boolean {
    if (epochState.killSwitchActive) {
      if (includeOAuthAccessDenied) {
        sendJson(res, 403, {
          ok: false,
          code: 'KILL_SWITCH_ACTIVE',
          message: 'Emergency kill-switch is active',
          error: 'access_denied',
          error_description: 'Emergency kill-switch is active',
          action: 'PURGE_LOCAL_CACHE',
        });
      } else {
        sendError(
          res,
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active',
          'PURGE_LOCAL_CACHE',
        );
      }
      return false;
    }
    if (!aiEnabled || !epochState.mcpEnabled) {
      if (includeOAuthAccessDenied) {
        sendJson(res, 403, {
          ok: false,
          code: 'MCP_DISABLED',
          message: 'MCP access is disabled',
          error: 'access_denied',
          error_description: 'MCP access is disabled',
        });
      } else {
        sendError(res, 403, 'MCP_DISABLED', 'MCP access is disabled');
      }
      return false;
    }
    return true;
  }

  async function requireMcpAuth(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<{
    readonly session: PlatformSession;
    readonly epochState: SecurityEpochState;
    readonly scope: string;
    readonly clientId: string;
    readonly dcid: string;
  } | null> {
    const epochState = await syncControlPlaneEpoch();
    let auth = authenticateMcpRequest(req, {
      sessionStore,
      sessionSecret: authConfig.sessionSecret,
      nowMs: nowMs(),
    });
    if (!auth.ok) {
      if (auth.statusCode === 401 && typeof req.headers.authorization === 'string') {
        const bearerMatch = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization.trim());
        if (bearerMatch?.[1]) {
          const verifiedMcp = verifyMcpJwt(
            bearerMatch[1],
            authConfig.sessionSecret,
            Math.floor(nowMs() / 1000),
          );
          if (verifiedMcp.ok) {
            const claims = verifiedMcp.claims;
            const persisted = await controlPlaneStore.getSession(claims.sid);
            const persistedMatches =
              persisted !== null &&
              persisted.clientType === 'MCP' &&
              persisted.userId === claims.sub &&
              (persisted.deviceCodeId ?? '') === claims.dcid;
            const persistedRevoked = persistedMatches && persisted.status === 'revoked';
            const persistedStale =
              persistedMatches && persisted.securityEpoch < epochState.globalEpoch;
            const jwtStale = claims.ep !== epochState.globalEpoch;

            if (persistedRevoked || persistedStale || jwtStale || epochState.killSwitchActive) {
              sendError(
                res,
                403,
                epochState.killSwitchActive ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
                epochState.killSwitchActive
                  ? 'Emergency kill-switch is active'
                  : persistedStale || jwtStale
                    ? 'Security epoch mismatch'
                    : 'MCP session has been revoked',
                'PURGE_LOCAL_CACHE',
              );
              return null;
            }
            if (
              persistedMatches &&
              persisted.status === 'active' &&
              persisted.securityEpoch === epochState.globalEpoch &&
              persisted.expiresAtMs > nowMs() &&
              sessionBridge
            ) {
              await sessionBridge.hydrateSession(persisted);
              auth = authenticateMcpRequest(req, {
                sessionStore,
                sessionSecret: authConfig.sessionSecret,
                nowMs: nowMs(),
              });
            }
          }
        }
      }
      if (!auth.ok) {
        if (epochState.killSwitchActive && auth.code === 'SESSION_REVOKED') {
          sendError(
            res,
            403,
            'KILL_SWITCH_ACTIVE',
            'Emergency kill-switch is active',
            'PURGE_LOCAL_CACHE',
          );
          return null;
        }
        sendAuthFailure(res, auth);
        return null;
      }
    }
    if (!ensureMcpRuntimeAvailable(res, epochState)) {
      return null;
    }
    if (!(await enforceLoginAllowlistForSession(res, auth.session))) {
      return null;
    }
    return {
      session: auth.session,
      epochState,
      scope: auth.jwtClaims.scope,
      clientId: auth.jwtClaims.client_id,
      dcid: auth.jwtClaims.dcid,
    };
  }

  async function requireMcpStreamableHttpAuth(
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<{
    readonly session: PlatformSession;
    readonly epochState: SecurityEpochState;
    readonly scope: string;
    readonly clientId: string;
    readonly dcid: string;
  } | null> {
    const epochState = await syncControlPlaneEpoch();
    const hasAuthHeader =
      typeof req.headers.authorization === 'string' && req.headers.authorization.trim().length > 0;
    let auth = authenticateMcpRequest(req, {
      sessionStore,
      sessionSecret: authConfig.sessionSecret,
      nowMs: nowMs(),
    });
    if (!auth.ok) {
      let code: 'AUTH_REQUIRED' | 'SESSION_REVOKED' =
        auth.code === 'SESSION_REVOKED' ? 'SESSION_REVOKED' : 'AUTH_REQUIRED';
      let message = auth.message;

      if (auth.statusCode === 401 && typeof req.headers.authorization === 'string') {
        const bearerMatch = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization.trim());
        if (bearerMatch?.[1]) {
          const verifiedMcp = verifyMcpJwt(
            bearerMatch[1],
            authConfig.sessionSecret,
            Math.floor(nowMs() / 1000),
          );
          if (verifiedMcp.ok) {
            const claims = verifiedMcp.claims;
            const persisted = await controlPlaneStore.getSession(claims.sid);
            const persistedMatches =
              persisted !== null &&
              persisted.clientType === 'MCP' &&
              persisted.userId === claims.sub &&
              (persisted.deviceCodeId ?? '') === claims.dcid;
            const persistedRevoked = persistedMatches && persisted.status === 'revoked';
            const persistedStale =
              persistedMatches && persisted.securityEpoch < epochState.globalEpoch;
            const jwtStale = claims.ep !== epochState.globalEpoch;

            if (epochState.killSwitchActive && (persistedRevoked || persistedStale || jwtStale || persistedMatches)) {
              sendError(
                res,
                403,
                'KILL_SWITCH_ACTIVE',
                'Emergency kill-switch is active',
                'PURGE_LOCAL_CACHE',
                { ...corsHeaders, 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
              );
              return null;
            }
            if (persistedRevoked || persistedStale || jwtStale) {
              code = 'SESSION_REVOKED';
              message =
                persistedStale || jwtStale
                  ? 'Security epoch mismatch'
                  : 'MCP session has been revoked';
            } else if (
              persistedMatches &&
              persisted.status === 'active' &&
              persisted.securityEpoch === epochState.globalEpoch &&
              persisted.expiresAtMs > nowMs() &&
              sessionBridge
            ) {
              await sessionBridge.hydrateSession(persisted);
              auth = authenticateMcpRequest(req, {
                sessionStore,
                sessionSecret: authConfig.sessionSecret,
                nowMs: nowMs(),
              });
            }
          }
        }
      }

      if (!auth.ok) {
        if (epochState.killSwitchActive && auth.code === 'SESSION_REVOKED') {
          sendError(
            res,
            403,
            'KILL_SWITCH_ACTIVE',
            'Emergency kill-switch is active',
            'PURGE_LOCAL_CACHE',
            { ...corsHeaders, 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
          );
          return null;
        }

        sendJson(
          res,
          401,
          buildMcpUnauthorizedPayload({ code, message }),
          buildMcpUnauthorizedHeaders({
            hasAuthorizationHeader: hasAuthHeader,
            errorDescription: message,
            corsHeaders,
          }),
        );
        return null;
      }
    }

    if (epochState.killSwitchActive) {
      sendError(
        res,
        403,
        'KILL_SWITCH_ACTIVE',
        'Emergency kill-switch is active',
        'PURGE_LOCAL_CACHE',
        { ...corsHeaders, 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
      );
      return null;
    }
    if (!aiEnabled || !epochState.mcpEnabled) {
      sendError(
        res,
        403,
        'MCP_DISABLED',
        'MCP access is disabled',
        undefined,
        { ...corsHeaders, 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
      );
      return null;
    }
    if (!(await enforceLoginAllowlistForSession(res, auth.session, { ...corsHeaders, 'mcp-protocol-version': MCP_PROTOCOL_VERSION }))) {
      return null;
    }
    return {
      session: auth.session,
      epochState,
      scope: auth.jwtClaims.scope,
      clientId: auth.jwtClaims.client_id,
      dcid: auth.jwtClaims.dcid,
    };
  }

  function parseMcpClientMetadata(rawAccessTokenField: string): {
    readonly clientId: string;
    readonly scope: string;
  } | null {
    try {
      const parsed: unknown = JSON.parse(rawAccessTokenField);
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        typeof (parsed as { clientId?: unknown }).clientId === 'string' &&
        typeof (parsed as { scope?: unknown }).scope === 'string'
      ) {
        return {
          clientId: (parsed as { clientId: string }).clientId,
          scope: (parsed as { scope: string }).scope,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  const shouldAutoReconcile =
    activeProviderId !== 'mock' &&
    Boolean(provider.supportsOrgSync) &&
    (options.orgSync?.autoReconcile ?? authConfig.orgSync.autoReconcile ?? false);
  const reconcileIntervalMs = Math.max(
    0,
    Math.trunc(options.orgSync?.reconcileIntervalMs ?? authConfig.orgSync.reconcileIntervalMs),
  );
  let inFlightBackgroundReconcile: Promise<void> | null = null;

  function triggerBackgroundReconcile(): Promise<void> {
    if (inFlightBackgroundReconcile) {
      return inFlightBackgroundReconcile;
    }
    const promise = (async () => {
      try {
        await ensureHydrated();
        const report = await orgSyncService.reconcileFull();
        if (report.applied) {
          await Promise.all([sessionBridge?.flush(), orgBridge?.flush()]);
          clearPrunedSliceCache();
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

  let domainDbHandle: DomainDbHandle | null = null;
  let domainDb: DomainSqlExecutor | null = null;
  if (options.domainDb?.executor) {
    domainDb = createDomainDbExecutor({ executor: options.domainDb.executor });
  } else {
    const domainDbUrl = options.domainDb?.pgUrl?.trim() || authConfig.domainDatabaseUrl;
    if (domainDbUrl) {
      domainDbHandle = createDomainDbHandleFromUrl(domainDbUrl, {
        applicationName: `local-bi-domain:${domainExtension.domainId}`,
        ...(authConfig.controlPlane.pgUrl
          ? { controlPlanePgUrl: authConfig.controlPlane.pgUrl }
          : {}),
      });
      domainDb = domainDbHandle.executor;
    }
  }

  async function authenticateDomainRoute(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<{
    readonly session: PlatformSession;
    readonly sessionView: AuthSessionView;
    readonly authMethod: PlatformRequestAuthMethod;
    readonly isAdmin: boolean;
    readonly effectivePermissions: EffectivePermissionsResponse;
    readonly principal?: CerbosPrincipal;
    readonly externalActionAllowMap?: ReadonlyMap<string, ReadonlySet<string>>;
  } | null> {
    const { auth, epochState } = await authenticateWithControlPlane(req);
    if (!auth.ok) {
      if (epochState.killSwitchActive && auth.code === 'SESSION_REVOKED') {
        sendError(
          res,
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active',
          'PURGE_LOCAL_CACHE',
        );
        return null;
      }
      sendAuthFailure(res, auth);
      return null;
    }
    if (!(await enforceLoginAllowlistForSession(res, auth.session))) {
      return null;
    }
    const effectiveIdentity = orgSyncService.resolveEffectiveIdentity(auth.session.user);
    if (!effectiveIdentity.allowed) {
      sendError(res, 403, 'FORBIDDEN', 'User account is inactive in organization directory');
      return null;
    }
    const resolvedAdmin = await resolveIdentityWithRbacAdmin(effectiveIdentity.identity);
    const { config: permConfig } = await loadEffectivePermissionsConfig();
    const catalog = getPermissionsCatalog();
    const effectivePermissions = resolveEffectivePermissions({
      identity: resolvedAdmin.identity,
      config: permConfig,
      catalog,
      orgStore,
      isAdmin: resolvedAdmin.isAdmin,
      isGuest: isGuestSession(auth.session),
      permHash: auth.session.permHash,
      policyRevision: epochState.policyRevision,
      isConfiguredAdmin: checkUserIsConfiguredAdmin(resolvedAdmin.identity),
    });
    let principal: CerbosPrincipal | undefined;
    let externalActionAllowMap: ReadonlyMap<string, ReadonlySet<string>> | undefined;
    if (pdp.mode === 'http') {
      const built = await buildEffectivePrincipal(auth.session, {
        preloadedPermissionsConfig: permConfig,
        policyRevision: epochState.policyRevision,
      });
      if (!built.allowed) {
        sendError(res, 403, 'FORBIDDEN', 'User account is inactive in organization directory');
        return null;
      }
      principal = built.principal;
      try {
        const check = await pdp.checkResources({
          principal: built.principal,
          resource: {
            kind: 'bi_dashboard',
            id: domainExtension.domainId,
            attr: { is_public_dashboard: false, domain_id: domainExtension.domainId },
          },
          actions: ['view_summary'],
        });
        if (check.actions.view_summary !== 'EFFECT_ALLOW') {
          sendError(res, 403, 'FORBIDDEN', 'Domain route access denied by external Cerbos PDP');
          return null;
        }
        const allowMap = new Map<string, Set<string>>();
        const standardActions = ['read', 'write', 'create', 'update', 'delete', 'export'];
        for (const ds of catalog.dataSources) {
          const actionsToCheck = Array.from(
            new Set([
              ...standardActions,
              ...(ds.supportedActions ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean),
            ]),
          );
          const dsCheck = await pdp.checkResources({
            principal: built.principal,
            resource: {
              kind: 'data_source',
              id: ds.key,
              attr: { data_source_key: ds.key },
            },
            actions: actionsToCheck,
          });
          const allowedSet = new Set<string>();
          for (const action of actionsToCheck) {
            if (dsCheck.actions[action] === 'EFFECT_ALLOW') {
              allowedSet.add(action);
            }
          }
          allowMap.set(ds.key, allowedSet);
        }
        externalActionAllowMap = allowMap;
      } catch (error) {
        if (error instanceof CerbosUnavailableError) {
          sendError(res, 503, 'CERBOS_UNAVAILABLE', error.message);
          return null;
        }
        throw error;
      }
    }
    return {
      session: auth.session,
      sessionView: toSessionView(auth.session),
      authMethod: auth.authMethod,
      isAdmin: resolvedAdmin.isAdmin,
      effectivePermissions,
      ...(principal ? { principal } : {}),
      ...(externalActionAllowMap ? { externalActionAllowMap } : {}),
    };
  }

  async function close(): Promise<void> {
    await domainDbHandle?.close();
  }

  return {
    options,
    domainExtension,
    aiEnabled,
    hasCustomDefaultPermissionsHook,
    lakeRoot,
    domainSlices,
    domainColumnWhitelists,
    domainMcpTools,
    mcpRegistry,
    mcpServerInfo,
    authConfig,
    defaultAgentGuideClientId,
    agentGuideRegistry,
    nowMs,
    serverStartedAtMs,
    controlPlaneStore,
    auditLogger,
    filePointerStore,
    objectStorage,
    pointerAdapter,
    sessionStore,
    sessionBridge,
    sessionBrowserLabelById,
    recordBrowserSessionLabel,
    oauthStore,
    allowSimulateRevoked,
    provider,
    knownAuthProviderIds,
    activeProviderId,
    mockLoginAllowed,
    orgSnapshotPath,
    orgStore,
    orgBridge,
    orgSyncService,
    cerbosConfig,
    hasDomainPermissionsCatalog,
    defaultMenus,
    pdpActive,
    cerbosActive,
    cerbosRuntimeEnv,
    initialPolicies,
    pdp,
    cerbosService,
    authorizer,
    permissionsAuthorizer,
    sessionCookieName,
    oauthTxCookieName,
    edgeSignatureTtlSeconds,
    edgeSigningKey,
    dcdnConfig,
    dcdnPolicy,
    dcdnMetrics,
    sliceSecurityHeaders,
    prunedSliceCache,
    latestCacheKeyByArtifact,
    domainDb,
    logger,
    close,
    computeEffectiveSliceWhereHash,
    computeSlicePolicyHash,
    getPrunedSliceCache,
    setPrunedSliceCache,
    clearPrunedSliceCache,
    getPermissionsCatalog,
    extractOrgUserIdentityInfo,
    findOrgUserByIdentityTokens,
    isIdentityConfiguredAdmin,
    checkUserIsConfiguredAdmin,
    checkLoginAllowedForUser,
    resolveFrontendOriginFromCallback,
    collectProtectedAdmins,
    buildProtectedSuperAdminPredicate,
    stripProtectedSuperAdminRoleAssignments,
    resolveIdentityWithRbacAdmin,
    expandUserTokensWithEmails,
    buildCurrentAdminUserPredicate,
    collectAllowedLegacyScopeUserTokens,
    validateAdminRoleAssignmentGuardrails,
    createRuntimeDefaultPermissionsConfig,
    loadEffectivePermissionsConfig,
    loadEffectivePermissionsMetadata,
    savePermissionsConfigMutation,
    loadLoginEnforcementConfig,
    buildEffectivePrincipal,
    resolveMcpEffectivePermissions,
    verifyObjectStorageSliceAgainstManifest,
    readLakeArtifactBytesIfExists,
    parseReportSliceJsonRows,
    hasReportsPageDeclared,
    resolveLiveReportIdentity,
    resolveEffectivePermissionsForReportAccess,
    isReportsPagePermitted,
    requireReportsPageAccess,
    resolveOwnerSessionForReport,
    inFlightManualReportRuns,
    reportDeliveryRegistry,
    executeReportRoutineForOwner,
    runScheduledReportsTick,
    resolveReportCronSecretsForRuntime,
    reportScheduler,
    extractInternalEffectivePermissions,
    findDataSourceCatalogHookForSlice,
    compileEffectiveWhereWithDataSourceExpressions,
    filterJsonRowsWithDataSourceExpressions,
    pruneConditionalSliceBytes,
    buildSessionSetCookie,
    buildClearSessionCookie,
    buildOauthTxSetCookie,
    buildClearOauthTxCookie,
    mintRefreshPayload,
    getResolvedActivePointerIsSynthetic: () => resolvedActivePointerIsSynthetic,
    setResolvedActivePointerIsSynthetic: (val: boolean) => {
      resolvedActivePointerIsSynthetic = val;
    },
    readActivePointer,
    ensureHydrated,
    applyEpochToSessionStore,
    syncControlPlaneEpoch,
    applyFeishuUserIdToIdentity,
    enrichOrgUserFeishuUserIdOnLogin,
    authenticate,
    toPlatformSessionFromPersisted,
    extractVerifiedWebCredentials,
    authenticateWithControlPlane,
    enforceLoginAllowlistForSession,
    requireAuth,
    resolveOptionalViewerRole,
    requireAdmin,
    authenticateDomainRoute,
    ensureMcpRuntimeAvailable,
    requireMcpAuth,
    requireMcpStreamableHttpAuth,
    parseMcpClientMetadata,
    shouldAutoReconcile,
    reconcileIntervalMs,
    triggerBackgroundReconcile,
  };
}

export type PlatformServerRuntime = ReturnType<typeof createPlatformServerRuntime>;
