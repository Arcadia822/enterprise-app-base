import { createHash } from 'node:crypto';
import type {
  CerbosPrincipal,
  DcdnSlicePathStyle,
  DomainPermissionsCatalog,
  EffectiveDataSourcePermission,
  EffectivePermissionsResponse,
  McpStarterDataSourceDescriptor,
  SecurityEpochState,
} from '@local-bi/contracts';
import {
  computeDataSourceExpressionsHash,
  excludeRowColumns,
  extractPrincipalDataSourcePermissions,
  hasActiveDataSourceExpressions,
  hasScopedDataSourcePolicy,
  projectRowToAllowedColumns,
} from '../../auth/data-source-expression.ts';
import {
  DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
  deriveEdgeSigningKey,
  EdgeSignatureMetricsCollector,
  signEdgeSliceUrl,
  verifyEdgeSliceSignature,
  type SignedEdgeSliceUrl,
  type VerifyEdgeSliceResult,
} from '../../auth/edge-signature.ts';
import {
  computeCompiledWhereHash,
  filterRowsByCerbosPlan,
  intersectCompiledWhere,
  InvalidDrilldownFilterError,
  type CerbosPlanInput,
  type CompiledDuckDbWhere,
} from '../../cerbos/index.ts';
import {
  assertValidDcdnRoutingPolicy,
  DEFAULT_DCDN_ROUTING_POLICY,
  type DcdnRuntimeConfig,
} from '../../dcdn/routing-policy.ts';
import {
  compileGenericDataSourcePermissionsWhere,
  filterRowsWithGenericDataSourcePermissions,
} from '../../permissions/index.ts';
import { PRUNED_SLICE_CACHE_MAX_ENTRIES } from '../http-helpers.ts';
import {
  parseJsonSliceRows,
  SlicePrunerUnavailableError,
  type PrunedSliceCacheEntry,
} from '../sanitizers.ts';
import type { CreateDcdnRuntimeContext, DcdnRuntime } from './types.ts';

const DCDN_CACHE_SYNC_PRIORITY = 40;
const EFFECTIVE_PERMISSIONS_CUSTOM_KEY = '__effectivePermissions';

export function isKillSwitchActive(
  epochState: Pick<SecurityEpochState, 'killSwitchActive'>,
): boolean {
  return epochState.killSwitchActive === true;
}

export function computeEffectiveSliceWhereHash(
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

export function computeSlicePolicyHash(input: {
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

export function extractInternalEffectivePermissions(
  principal?: CerbosPrincipal,
): EffectivePermissionsResponse | null {
  const raw = principal?.attr.custom?.[EFFECTIVE_PERMISSIONS_CUSTOM_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  return raw as EffectivePermissionsResponse;
}

/**
 * L2 DCDN & Edge Slice Runtime module: manages edge URL signing/verification,
 * security epoch & kill-switch / cache-bypass guards, closure-private LRU pruned-slice cache,
 * and V3 RLS / data-source-expression slice pruning.
 */
export function createDcdnRuntime(ctx: CreateDcdnRuntimeContext): DcdnRuntime {
  const { domainExtension, authConfig, dcdnOptions, slicePruner, nowMs, syncCoordinator } = ctx;
  const domainColumnWhitelists = domainExtension.columnWhitelists ?? {};

  const getPermissionsCatalog: () => DomainPermissionsCatalog =
    ctx.getPermissionsCatalog ??
    (() =>
      domainExtension.permissionsCatalog ?? {
        pages: [],
        departmentOptions: [],
        dataSources: [],
      });

  if (typeof ctx.isV3PdpWithoutDeclarativePolicy !== 'function') {
    throw new Error(
      'createDcdnRuntime requires isV3PdpWithoutDeclarativePolicy predicate to preserve fail-closed V3 RLS semantics',
    );
  }
  const isV3PdpWithoutDeclarativePolicy = ctx.isV3PdpWithoutDeclarativePolicy;

  const edgeSignatureTtlSeconds =
    authConfig.edgeSignatureTtlSeconds ?? DEFAULT_EDGE_SIGNATURE_TTL_SECONDS;
  const edgeSigningKey =
    authConfig.edgeSigningSecret ?? deriveEdgeSigningKey(authConfig.sessionSecret);
  const dcdnConfig: DcdnRuntimeConfig = Object.freeze({
    enabled: dcdnOptions?.enabled ?? authConfig.dcdn?.enabled ?? false,
    edgeSlicePathStyle:
      dcdnOptions?.edgeSlicePathStyle ?? authConfig.dcdn?.edgeSlicePathStyle ?? 'domain_first',
    enforceActiveVersion:
      dcdnOptions?.enforceActiveVersion ?? authConfig.dcdn?.enforceActiveVersion ?? false,
  });
  const dcdnPolicy = assertValidDcdnRoutingPolicy(
    dcdnOptions?.policy ?? DEFAULT_DCDN_ROUTING_POLICY,
  );
  const dcdnMetrics = dcdnOptions?.metrics ?? new EdgeSignatureMetricsCollector();
  const sliceSecurityHeaders: Readonly<Record<string, string>> = Object.freeze({
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  });

  // Closure-private LRU slice cache — never exposed by mutable reference.
  const prunedSliceCache = new Map<string, PrunedSliceCacheEntry>();
  const latestCacheKeyByArtifact = new Map<string, string>();

  function signSliceUrl(input: {
    readonly dataVersion: string;
    readonly artifactPath: string;
    readonly securityEpoch: number;
    readonly permHash: string;
    readonly policyRevision?: number;
    readonly ttlSeconds?: number;
    readonly pathStyle?: DcdnSlicePathStyle;
  }): SignedEdgeSliceUrl {
    return signEdgeSliceUrl({
      domainId: domainExtension.domainId,
      dataVersion: input.dataVersion,
      artifactPath: input.artifactPath,
      securityEpoch: input.securityEpoch,
      permHash: input.permHash,
      ...(input.policyRevision !== undefined ? { policyRevision: input.policyRevision } : {}),
      ttlSeconds: input.ttlSeconds ?? edgeSignatureTtlSeconds,
      signingKey: edgeSigningKey,
      nowSec: Math.floor(nowMs() / 1000),
      pathStyle: input.pathStyle ?? dcdnConfig.edgeSlicePathStyle,
    });
  }

  function verifySliceSignature(input: {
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
  }): VerifyEdgeSliceResult {
    const result = verifyEdgeSliceSignature({
      domainId: domainExtension.domainId,
      dataVersion: input.dataVersion,
      artifactPath: input.artifactPath,
      searchParams: input.searchParams,
      currentSecurityEpoch: input.epochState.globalEpoch,
      currentPolicyRevision: input.epochState.policyRevision,
      killSwitchActive: input.epochState.killSwitchActive,
      signingKey: edgeSigningKey,
      nowSec: Math.floor(nowMs() / 1000),
      maxTtlSeconds: dcdnPolicy.signatureMaxTtlSeconds,
    });
    if (input.recordMetric !== false) {
      dcdnMetrics.record({
        timestampMs: nowMs(),
        method: input.method ?? 'GET',
        pathStyle: input.pathStyle ?? dcdnConfig.edgeSlicePathStyle,
        domainId: domainExtension.domainId,
        dataVersion: input.dataVersion,
        artifactPath: input.artifactPath,
        outcome: result.ok ? 'allow' : 'deny',
        ...(result.ok ? {} : { code: result.code }),
        reason: result.ok ? 'signature_verified' : result.reason,
      });
    }
    return result;
  }

  function shouldBypassEdgeCache(input: {
    readonly epochState: Pick<SecurityEpochState, 'killSwitchActive'>;
    readonly isConditionalSlice?: boolean;
    readonly bypassRequested?: boolean;
  }): boolean {
    return (
      !dcdnConfig.enabled ||
      input.epochState.killSwitchActive === true ||
      input.isConditionalSlice === true ||
      input.bypassRequested === true
    );
  }

  function buildSliceSecurityHeaders(
    extraHeaders?: Readonly<Record<string, string>>,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    if (extraHeaders) {
      for (const [key, value] of Object.entries(extraHeaders)) {
        const lower = key.toLowerCase();
        if (lower === 'cache-control' || lower === 'x-content-type-options') {
          continue;
        }
        out[key] = value;
      }
    }
    return {
      ...out,
      ...sliceSecurityHeaders,
    };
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

  function getPrunedSliceCacheSize(): number {
    return prunedSliceCache.size;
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
      .filter(
        (fn): fn is NonNullable<McpStarterDataSourceDescriptor['authorizeAccess']> =>
          typeof fn === 'function',
      );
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
            authorizeAccess: (accessCtx) => authorizeHooks.every((fn) => fn(accessCtx)),
          }
        : {}),
      ...(rowFilterHooks.length > 0
        ? {
            filterRowsByPrincipal: (rows, filterCtx) => {
              let current = rows;
              for (const fn of rowFilterHooks) {
                current = fn(current, filterCtx);
              }
              return current;
            },
          }
        : {}),
      ...(fieldFilterHooks.length > 0
        ? {
            filterAllowedFields: (fields, filterCtx) => {
              let current = fields;
              for (const fn of fieldFilterHooks) {
                current = fn(current, filterCtx);
              }
              return current;
            },
          }
        : {}),
      ...(remapHooks.length > 0
        ? {
            getParquetValueRemaps: (remapCtx) => remapHooks.flatMap((fn) => [...fn(remapCtx)]),
          }
        : {}),
    };
  }

  function needsV3RlsWithoutDeclarativePolicy(input: {
    readonly targetKind: string;
    readonly principal?: CerbosPrincipal;
    readonly dsPerms: Readonly<Record<string, EffectiveDataSourcePermission>> | null;
  }): boolean {
    if (!isV3PdpWithoutDeclarativePolicy(input.targetKind)) {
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
          if (!slicePruner) {
            throw new SlicePrunerUnavailableError(
              'Parquet slice pruning requires ServerSlicePruner to be configured',
            );
          }
          const pruned = await slicePruner.pruneParquetBuffer({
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
      if (!slicePruner) {
        throw new SlicePrunerUnavailableError(
          'Parquet slice pruning requires ServerSlicePruner to be configured',
        );
      }
      try {
        let parquetWhere = input.compiledWhere;
        if (
          input.principal &&
          typeof slicePruner.inspectParquetColumns === 'function' &&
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
          const availableColumns = await slicePruner.inspectParquetColumns(input.rawBytes);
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
        const pruned = await slicePruner.pruneParquetBuffer({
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

  if (syncCoordinator) {
    syncCoordinator.registerParticipant({
      id: 'dcdn-cache',
      priority: DCDN_CACHE_SYNC_PRIORITY,
      onInvalidateCache: clearPrunedSliceCache,
    });
  }

  return {
    edgeSignatureTtlSeconds,
    edgeSigningKey,
    dcdnConfig,
    dcdnPolicy,
    dcdnMetrics,
    sliceSecurityHeaders,
    signSliceUrl,
    verifySliceSignature,
    isKillSwitchActive,
    shouldBypassEdgeCache,
    buildSliceSecurityHeaders,
    computeEffectiveSliceWhereHash,
    computeSlicePolicyHash,
    getPrunedSliceCache,
    setPrunedSliceCache,
    clearPrunedSliceCache,
    getPrunedSliceCacheSize,
    extractInternalEffectivePermissions,
    findDataSourceCatalogHookForSlice,
    needsV3RlsWithoutDeclarativePolicy,
    compileEffectiveWhereWithDataSourceExpressions,
    filterJsonRowsWithDataSourceExpressions,
    pruneConditionalSliceBytes,
  };
}
