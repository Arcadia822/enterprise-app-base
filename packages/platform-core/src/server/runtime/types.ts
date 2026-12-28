import type {
  AuthProviderId,
  AuthUserIdentity,
  CerbosPrincipal,
  DcdnRoutingPolicySpec,
  DcdnSlicePathStyle,
  DomainPermissionsCatalog,
  DomainSqlExecutor,
  EffectiveDataSourcePermission,
  EffectivePermissionsResponse,
  ErrorCode,
  McpStarterDataSourceDescriptor,
  OrgUserNode,
  SecurityEpochState,
} from '@local-bi/contracts';
import type { LogLevel, Logger } from '@local-bi/logs';
import type { AuthRuntimeConfig } from '../../auth/config.ts';
import type {
  EdgeSignatureMetricsCollector,
  SignedEdgeSliceUrl,
  VerifyEdgeSliceResult,
} from '../../auth/edge-signature.ts';
import type { ArbitraryOrgTree } from '../../auth/org-tree-engine.ts';
import type { PermissionsOrgLookup } from '../../auth/permissions-resolver.ts';
import type { ServerIdentityOrgProvider } from '../../auth/provider-types.ts';
import type { SessionStore } from '../../auth/session-store.ts';
import type { CerbosPlanInput, CompiledDuckDbWhere } from '../../cerbos/index.ts';
import type {
  ControlPlaneAuditLogger,
  ControlPlaneOrgDirectoryBridge,
  ControlPlaneReleasePointerAdapter,
  ControlPlaneStore,
} from '../../control-plane/index.ts';
import type { DcdnRuntimeConfig } from '../../dcdn/routing-policy.ts';
import type { ObjectStorageAdapter } from '../../lake/object-storage.ts';
import type {
  FileReleasePointerStore,
  ReleasePointerRecord,
} from '../../lake/release-pointer.ts';
import type {
  DepartmentHierarchyNode,
  OrgDirectoryStore,
  OrgSyncService,
  ResolvedDepartmentHierarchy,
} from '../../org-sync/index.ts';
import type { PrunedSliceCacheEntry } from '../sanitizers.ts';
import type {
  ApiDomainExtensionWithBackendSpi,
  PlatformControlPlaneOptions,
  PlatformDcdnOptions,
  PlatformDomainDbOptions,
  PlatformOrgSyncOptions,
  ServerSlicePruner,
} from '../types.ts';

/**
 * Shared leaf kernel passed into acyclic runtime modules (L0–L5).
 * Contains only immutable references and clock/logger primitives.
 */
export interface RuntimeKernel {
  readonly domainExtension: ApiDomainExtensionWithBackendSpi;
  readonly lakeRoot: string;
  readonly authConfig: AuthRuntimeConfig;
  readonly nowMs: () => number;
  readonly logger: Logger;
}

/**
 * Narrow callback injected into L3 (`permissions`) so policy mutations invalidate
 * derived caches (L2 `dcdn`) and push epoch/policy revision updates to sessions (L4 `auth`)
 * without creating any circular dependency across runtime layers.
 */
export type OnPolicyMutatedCallback = (nextEpoch: SecurityEpochState) => void | Promise<void>;

export interface PolicyMutationHooks {
  readonly onPolicyMutated?: OnPolicyMutatedCallback;
}

export interface RuntimeSyncHydrateContext {
  readonly epochState: SecurityEpochState;
  readonly getSecurityEpoch: () => Promise<SecurityEpochState>;
}

export interface RuntimeSyncEpochContext {
  readonly epochState: SecurityEpochState;
  readonly invalidateCaches: () => void;
}

/**
 * Inversion-of-control participant registered with `RuntimeSyncCoordinator` (L1)
 * by higher layers (L1 storage, L2 org-directory/dcdn, L3 permissions, L4 auth)
 * so startup hydration and multi-replica epoch synchronization execute in deterministic
 * priority order with zero reverse imports.
 *
 * Standard priority bands:
 * - 10: session cache invalidation (`sessionRevision`)
 * - 20: org directory hydration (`orgRevision`)
 * - 25: storage release pointer hydration
 * - 30: declarative permissions/policies reload (`policyRevision`)
 * - 40: derived edge/slice cache invalidation (`dcdn`)
 */
export interface RuntimeSyncParticipant {
  readonly id: string;
  readonly priority: number;
  readonly onHydrate?: (ctx: RuntimeSyncHydrateContext) => Promise<void> | void;
  readonly needsSync?: (epochState: SecurityEpochState) => boolean;
  readonly onSyncEpoch?: (ctx: RuntimeSyncEpochContext) => Promise<void> | void;
  /**
   * When true, the coordinator runs a second `needsSync` / `onSyncEpoch` check after
   * all higher-priority participants finish syncing (e.g. re-checking `sessionRevision`
   * after compound org/policy mutations) and before `onApplyEpoch`.
   */
  readonly recheckAfterSync?: boolean;
  readonly onApplyEpoch?: (epochState: SecurityEpochState) => Promise<void> | void;
  readonly onInvalidateCache?: () => void;
}

export interface RuntimeSyncParticipantSummary {
  readonly id: string;
  readonly priority: number;
}

export interface RuntimeSyncCoordinator {
  registerParticipant(participant: RuntimeSyncParticipant): () => void;
  listParticipants(): readonly RuntimeSyncParticipantSummary[];
  ensureHydrated(): Promise<void>;
  syncControlPlaneEpoch(): Promise<SecurityEpochState>;
  invalidateCaches(): void;
  isHydrated(): boolean;
}

export interface ObservabilityMetricPoint {
  readonly name: string;
  readonly value: number;
  readonly timestampMs: number;
  readonly tags: Readonly<Record<string, string | number | boolean>>;
}

export interface SanitizedErrorTelemetry {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
}

export interface ObservabilityHealthSnapshot {
  readonly status: 'ok' | 'degraded';
  readonly domainId: string;
  readonly startedAt: string;
  readonly now: string;
  readonly uptimeMs: number;
  readonly metricsCount: number;
  readonly checks?: Readonly<Record<string, 'ok' | 'degraded' | 'unavailable'>>;
}

export interface CreateObservabilityRuntimeContext {
  readonly domainId: string;
  readonly logger?: Logger;
  readonly serviceName?: string;
  readonly logLevel?: string | LogLevel;
  readonly nowMs?: () => number;
  readonly maxBufferedMetrics?: number;
  readonly onMetric?: (point: ObservabilityMetricPoint) => void;
}

export interface ObservabilityRuntime {
  readonly logger: Logger;
  readonly nowMs: () => number;
  readonly serverStartedAtMs: number;
  emitMetric(
    name: string,
    value: number,
    tags?: Readonly<Record<string, string | number | boolean>>,
  ): void;
  getMetricsSnapshot(): readonly ObservabilityMetricPoint[];
  clearMetrics(): void;
  sanitizeError(error: unknown): SanitizedErrorTelemetry;
  logError(
    event: string,
    error: unknown,
    fields?: Readonly<Record<string, unknown>>,
  ): SanitizedErrorTelemetry;
  getHealthSnapshot(options?: {
    readonly status?: 'ok' | 'degraded';
    readonly checks?: Readonly<Record<string, 'ok' | 'degraded' | 'unavailable'>>;
  }): ObservabilityHealthSnapshot;
}

export interface CreateControlPlaneRuntimeContext {
  readonly domainId: string;
  readonly lakeRoot: string;
  readonly authConfig: AuthRuntimeConfig;
  readonly controlPlaneOptions?: PlatformControlPlaneOptions;
  readonly domainDbOptions?: PlatformDomainDbOptions;
  readonly hasCustomSessionStore?: boolean;
  readonly nowMs: () => number;
  readonly logger: Logger;
}

export interface ControlPlaneRuntime {
  readonly controlPlaneStore: ControlPlaneStore;
  readonly auditLogger: ControlPlaneAuditLogger;
  readonly domainDb: DomainSqlExecutor | null;
  readonly syncCoordinator: RuntimeSyncCoordinator;
  ensureHydrated(): Promise<void>;
  syncControlPlaneEpoch(): Promise<SecurityEpochState>;
  close(): Promise<void>;
}

export type ReadArtifactOutcome =
  | { readonly ok: true; readonly found: true; readonly bytes: Uint8Array }
  | { readonly ok: true; readonly found: false }
  | {
      readonly ok: false;
      readonly statusCode: 403 | 503;
      readonly code: ErrorCode;
      readonly reason: string;
      readonly message: string;
    };

export interface CreateStorageRuntimeContext {
  readonly domainId: string;
  readonly lakeRoot: string;
  readonly objectStorageConfig: AuthRuntimeConfig['objectStorage'];
  readonly objectStorage?: ObjectStorageAdapter;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly syncCoordinator?: RuntimeSyncCoordinator;
  readonly nowMs?: () => number;
}

export interface StorageRuntime {
  readonly filePointerStore: FileReleasePointerStore;
  readonly objectStorage: ObjectStorageAdapter | undefined;
  readonly pointerAdapter: ControlPlaneReleasePointerAdapter;
  readActivePointer(): Promise<ReleasePointerRecord | null>;
  getCachedActivePointer(): ReleasePointerRecord | null;
  invalidateActivePointerCache(): void;
  getResolvedActivePointerIsSynthetic(): boolean;
  setResolvedActivePointerIsSynthetic(val: boolean): void;
  verifyObjectStorageSliceAgainstManifest(
    reqDomainId: string,
    reqDataVersion: string,
    artifactRelPath: string,
    objectBytes: Uint8Array,
  ): Promise<void>;
  readLakeArtifactBytesIfExists(
    reqDomainId: string,
    reqDataVersion: string,
    artifactRelPath: string,
  ): Promise<ReadArtifactOutcome>;
  parseReportSliceJsonRows(bytes: Uint8Array): readonly Record<string, unknown>[];
}

export interface OrgUserIdentityInfo {
  readonly attrs: Record<string, unknown>;
  readonly externalIdentities: Readonly<Record<string, string>> | undefined;
  readonly openId: string | undefined;
  readonly unionId: string | undefined;
  readonly email: string | undefined;
  readonly avatarUrl: string | undefined;
  readonly jobTitle: string | undefined;
  readonly attrRoles: readonly string[];
  readonly tokens: readonly string[];
}

export interface CreateOrgDirectoryRuntimeContext {
  readonly lakeRoot: string;
  readonly authConfig: AuthRuntimeConfig;
  readonly orgSyncOptions?: PlatformOrgSyncOptions;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly provider: ServerIdentityOrgProvider;
  readonly activeProviderId: AuthProviderId;
  readonly sessionStore: SessionStore;
  readonly directoryFixtureUsers?: readonly OrgUserNode[];
  readonly permissionsCatalog?: DomainPermissionsCatalog;
  readonly nowMs: () => number;
  readonly logger: Logger;
  readonly syncCoordinator?: RuntimeSyncCoordinator;
  readonly onFlushSessions?: () => Promise<void> | void;
  readonly onReconcileApplied?: () => void;
}

export interface OrgDirectoryRuntime {
  readonly orgSnapshotPath: string | undefined;
  readonly orgStore: OrgDirectoryStore;
  readonly orgBridge: ControlPlaneOrgDirectoryBridge | null;
  readonly orgSyncService: OrgSyncService;
  readonly shouldAutoReconcile: boolean;
  readonly reconcileIntervalMs: number;
  extractOrgUserIdentityInfo(user: {
    readonly userId: string;
    readonly externalProvider?: string;
    readonly externalSubjectId?: string;
    readonly externalIdentities?: Readonly<Record<string, string>>;
    readonly attributes?: Record<string, unknown>;
  }): OrgUserIdentityInfo;
  findOrgUserByIdentityTokens(
    tokens: readonly string[],
    orgLookup?: PermissionsOrgLookup,
    providerHint?: string,
  ): ReturnType<PermissionsOrgLookup['getUser']>;
  expandUserTokensWithEmails(rawUserId: string): Set<string>;
  applyFeishuUserIdToIdentity(
    identity: AuthUserIdentity,
    feishuUserId: string | undefined,
  ): AuthUserIdentity;
  enrichOrgUserFeishuUserIdOnLogin(
    effectiveIdentity: AuthUserIdentity,
    exchangedIdentity: AuthUserIdentity,
  ): Promise<AuthUserIdentity>;
  buildOrgTree(options?: {
    readonly orgLookup?: PermissionsOrgLookup;
    readonly catalog?: DomainPermissionsCatalog;
  }): ArbitraryOrgTree;
  resolveDepartmentPath(
    primaryDeptId: string,
    ancestorDeptIds?: readonly string[],
    departments?:
      | readonly DepartmentHierarchyNode[]
      | ReadonlyMap<string, DepartmentHierarchyNode>,
  ): ResolvedDepartmentHierarchy;
  triggerBackgroundReconcile(): Promise<void>;
  isBackgroundReconcileInFlight(): boolean;
}

export interface CreateDcdnRuntimeContext {
  readonly domainExtension: ApiDomainExtensionWithBackendSpi;
  readonly authConfig: AuthRuntimeConfig;
  readonly dcdnOptions?: PlatformDcdnOptions;
  readonly slicePruner?: ServerSlicePruner;
  readonly nowMs: () => number;
  readonly getPermissionsCatalog?: () => DomainPermissionsCatalog;
  /**
   * Required fail-closed predicate returning `true` when the active PDP is the V3 PDP
   * and has no declarative policy for `targetKind`. Never defaults to fail-open.
   */
  readonly isV3PdpWithoutDeclarativePolicy: (targetKind: string) => boolean;
  readonly syncCoordinator?: RuntimeSyncCoordinator;
}

export interface DcdnRuntime {
  readonly edgeSignatureTtlSeconds: number;
  readonly edgeSigningKey: Buffer;
  readonly dcdnConfig: DcdnRuntimeConfig;
  readonly dcdnPolicy: DcdnRoutingPolicySpec;
  readonly dcdnMetrics: EdgeSignatureMetricsCollector;
  readonly sliceSecurityHeaders: Readonly<Record<string, string>>;
  signSliceUrl(input: {
    readonly dataVersion: string;
    readonly artifactPath: string;
    readonly securityEpoch: number;
    readonly permHash: string;
    readonly policyRevision?: number;
    readonly ttlSeconds?: number;
    readonly pathStyle?: DcdnSlicePathStyle;
  }): SignedEdgeSliceUrl;
  verifySliceSignature(input: {
    readonly dataVersion: string;
    readonly artifactPath: string;
    readonly searchParams: URLSearchParams;
    readonly epochState: Pick<
      SecurityEpochState,
      'globalEpoch' | 'policyRevision' | 'killSwitchActive'
    >;
    readonly method?: string;
    readonly pathStyle?: DcdnSlicePathStyle | 'unknown';
    readonly recordMetric?: boolean;
  }): VerifyEdgeSliceResult;
  isKillSwitchActive(epochState: Pick<SecurityEpochState, 'killSwitchActive'>): boolean;
  shouldBypassEdgeCache(input: {
    readonly epochState: Pick<SecurityEpochState, 'killSwitchActive'>;
    readonly isConditionalSlice?: boolean;
    readonly bypassRequested?: boolean;
  }): boolean;
  buildSliceSecurityHeaders(extraHeaders?: Readonly<Record<string, string>>): Record<string, string>;
  computeEffectiveSliceWhereHash(
    compiledWhere: CompiledDuckDbWhere,
    dataSourceExpressionsHash?: string,
  ): string;
  computeSlicePolicyHash(input: {
    readonly dsPerms: Readonly<Record<string, EffectiveDataSourcePermission>> | null | undefined;
    readonly hasActiveExpr: boolean;
    readonly allowedColumns?: readonly string[] | null;
    readonly excludedColumns?: readonly string[] | null;
    readonly hasHookFilter: boolean;
    readonly effectivePermissions?: EffectivePermissionsResponse | null;
  }): string | undefined;
  getPrunedSliceCache(
    baseKey: string,
    policyRevision: number,
    expectedWhereHash?: string,
  ): PrunedSliceCacheEntry | null;
  setPrunedSliceCache(baseKey: string, entry: PrunedSliceCacheEntry): void;
  clearPrunedSliceCache(): void;
  getPrunedSliceCacheSize(): number;
  extractInternalEffectivePermissions(
    principal?: CerbosPrincipal,
  ): EffectivePermissionsResponse | null;
  findDataSourceCatalogHookForSlice(
    sliceName?: string,
  ): McpStarterDataSourceDescriptor | undefined;
  needsV3RlsWithoutDeclarativePolicy(input: {
    readonly targetKind: string;
    readonly principal?: CerbosPrincipal;
    readonly dsPerms: Readonly<Record<string, EffectiveDataSourcePermission>> | null;
  }): boolean;
  compileEffectiveWhereWithDataSourceExpressions(input: {
    readonly baseWhere: CompiledDuckDbWhere;
    readonly targetKind: string;
    readonly sliceName?: string;
    readonly layer?: 'layer1_summary' | 'layer2_row';
    readonly activeDataSourceKey?: string;
    readonly principal: CerbosPrincipal;
    readonly availableColumns?: readonly string[];
    readonly forceDomainCompile?: boolean;
  }): CompiledDuckDbWhere;
  filterJsonRowsWithDataSourceExpressions(input: {
    readonly rows: readonly Record<string, unknown>[];
    readonly targetKind: string;
    readonly sliceName?: string;
    readonly layer?: 'layer1_summary' | 'layer2_row';
    readonly activeDataSourceKey?: string;
    readonly principal?: CerbosPrincipal;
    readonly dataSourcePermissions?: Readonly<Record<string, EffectiveDataSourcePermission>>;
  }): Record<string, unknown>[];
  pruneConditionalSliceBytes(input: {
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
  }>;
}
