import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type {
  ApiDomainExtension,
  CerbosPlanInput,
  CerbosPrincipal,
  CompiledDuckDbWhere,
  DataSourceAction,
  DomainMcpToolDef,
  DomainPermissionDataSourceMeta,
  DomainSqlExecutor,
  EffectiveDataSourcePermission,
  EffectivePermissionsResponse,
  McpSliceQueryOptions,
  McpToolCallResult,
  McpToolExecutionContext,
} from '@local-bi/contracts';
import {
  hasMcpReadScope,
  hasMcpWriteScope,
  parseMcpScopeTokens,
} from '../auth/device-grant.ts';
import type { PlatformSession } from '../auth/session-store.ts';
import { createReadOnlyDomainDbExecutor } from '../server/domain-db.ts';
import { checkEffectiveDataSourceAction } from '../server/request-context.ts';
import {
  excludeRowColumns,
  extractPrincipalDataSourcePermissions,
  hasActiveDataSourceExpressions,
  hasScopedDataSourcePolicy,
  projectRowToAllowedColumns,
  resolveAllowedColumnsForSlice,
  type ResolvedSliceColumnPermissions,
} from '../auth/data-source-expression.ts';
import {
  compileGenericDataSourcePermissionsWhere,
  filterRowsWithGenericDataSourcePermissions,
  resolveMatchingCatalogDataSources,
} from '../permissions/index.ts';
import {
  adaptCerbosServiceToPdp,
  buildCerbosPrincipal,
  filterRowsByCerbosPlan,
  intersectCompiledWhere,
  V3PermissionsPdp,
  type CerbosRuntimeEnv,
  type CerbosService,
  type TwoLayerAuthorizer,
} from '../cerbos/index.ts';
import {
  normalizeStorageKey,
  ObjectNotFoundError,
  type ObjectStorageAdapter,
} from '../lake/object-storage.ts';
import {
  readManifestFromObjectStorage,
  verifyParquetMagicBytes,
  verifySliceBytesAgainstManifest,
  type ReleaseManifestRecord,
} from '../lake/release-pointer.ts';
import type { OrgDirectoryStore } from '../org-sync/directory-store.ts';
import {
  McpReadOnlyViolationError,
  type McpToolRegistry,
} from './registry.ts';
import {
  attachStarterRuntimeContext,
  matchesSyntheticScope,
  STARTER_MAX_SCAN_ROWS,
} from './starter-tools.ts';

export interface McpSlicePruner {
  queryParquetRows(input: {
    readonly bytes: Uint8Array;
    readonly compiledWhere: CompiledDuckDbWhere;
    readonly limit: number;
    readonly offset: number;
    readonly allowedColumns?: readonly string[];
    readonly excludedColumns?: readonly string[];
  }): Promise<{ readonly rows: readonly Record<string, unknown>[]; readonly totalCount: number }>;
  inspectParquetColumns?(bytes: Uint8Array): Promise<readonly string[]>;
}

export interface McpToolAuthorizationResult {
  readonly allowed: boolean;
  readonly resourceKind: string;
  readonly whereSql: string;
  readonly whereParams: readonly (string | number | boolean)[];
  readonly baseCompiledWhere?: CompiledDuckDbWhere;
  readonly reason?:
    | 'policy_denied'
    | 'public_drilldown_blocked'
    | 'mcp_write_scope_required'
    | 'mcp_read_scope_required';
  readonly plan?: CerbosPlanInput;
}

function needsMcpV3FallbackRls(input: {
  readonly cerbosService: CerbosService;
  readonly targetKind: string;
  readonly principal: CerbosPrincipal;
  readonly dsPerms: Readonly<Record<string, EffectiveDataSourcePermission>> | null;
}): boolean {
  if (
    !(input.cerbosService instanceof V3PermissionsPdp) ||
    input.cerbosService.hasDeclarativePolicyForResource(input.targetKind)
  ) {
    return false;
  }
  if (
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

export function findMatchingMcpDataSources(
  tool: Pick<DomainMcpToolDef, 'dataSourceKey' | 'sliceName' | 'targetKind'>,
  domainExtension: Pick<ApiDomainExtension, 'permissionsCatalog'> &
    Partial<Pick<ApiDomainExtension, 'dataSourceCatalog' | 'slices'>>,
): readonly DomainPermissionDataSourceMeta[] {
  const dataSources = domainExtension.permissionsCatalog?.dataSources;
  if (!dataSources || dataSources.length === 0) {
    return [];
  }
  const trimmedKey = typeof tool.dataSourceKey === 'string' ? tool.dataSourceKey.trim() : '';
  if (trimmedKey) {
    const byKey = dataSources.find((ds) => ds.key === trimmedKey);
    if (byKey) {
      return [byKey];
    }
  }
  const inferredTargetKind =
    tool.targetKind ??
    (tool.sliceName !== undefined
      ? (() => {
          const sliceDesc = (domainExtension.slices ?? []).find((s) => s.name === tool.sliceName);
          return sliceDesc &&
            sliceDesc.targetKind &&
            sliceDesc.cerbosResource !== 'bi_dashboard' &&
            sliceDesc.layer !== 'layer1_summary'
            ? sliceDesc.targetKind
            : undefined;
        })()
      : undefined);
  if (!tool.sliceName && !inferredTargetKind) {
    return [];
  }
  return resolveMatchingCatalogDataSources({
    catalog: domainExtension.permissionsCatalog,
    dataSourceCatalog: domainExtension.dataSourceCatalog,
    ...(tool.sliceName !== undefined ? { sliceName: tool.sliceName } : {}),
    ...(inferredTargetKind !== undefined ? { targetKind: inferredTargetKind } : {}),
    layer: 'layer2_row',
  });
}

export function findMatchingMcpDataSource(
  tool: Pick<DomainMcpToolDef, 'dataSourceKey' | 'sliceName' | 'targetKind'>,
  domainExtension: Pick<ApiDomainExtension, 'permissionsCatalog'> &
    Partial<Pick<ApiDomainExtension, 'dataSourceCatalog' | 'slices'>>,
): DomainPermissionDataSourceMeta | undefined {
  return findMatchingMcpDataSources(tool, domainExtension)[0];
}

function resolveSingleActiveDataSourceKey(
  matched: readonly DomainPermissionDataSourceMeta[],
  explicitDataSourceKey?: string,
): string | undefined {
  const trimmed = typeof explicitDataSourceKey === 'string' ? explicitDataSourceKey.trim() : '';
  if (trimmed.length > 0) {
    return trimmed;
  }
  return matched.length === 1 ? matched[0]!.key : undefined;
}

function extractEffectivePermissionsFromPrincipal(
  principal: CerbosPrincipal,
): EffectivePermissionsResponse | null {
  const raw = principal.attr.custom?.__effectivePermissions;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  return raw as EffectivePermissionsResponse;
}

function applySliceColumnPermissions(
  rows: readonly Record<string, unknown>[],
  colPerms: ResolvedSliceColumnPermissions,
): readonly Record<string, unknown>[] {
  if (colPerms.denied) {
    return [];
  }
  let projected: readonly Record<string, unknown>[] = colPerms.allowedColumns
    ? rows
        .map((row) => projectRowToAllowedColumns(row, colPerms.allowedColumns!))
        .filter((row) => Object.keys(row).length > 0)
    : rows;
  if (colPerms.excludedColumns && colPerms.excludedColumns.length > 0) {
    projected = projected.map((row) => excludeRowColumns(row, colPerms.excludedColumns!));
  }
  return projected;
}

function isEffectiveDataSourcePermDenied(
  perm: EffectiveDataSourcePermission | undefined,
): boolean {
  return !perm || perm.allowed !== true || perm.enabled === false || perm.mode === 'denied';
}

export function isMcpToolDataSourceDenied(
  tool: Pick<DomainMcpToolDef, 'dataSourceKey' | 'sliceName' | 'targetKind'>,
  domainExtension: Pick<ApiDomainExtension, 'permissionsCatalog'> &
    Partial<Pick<ApiDomainExtension, 'dataSourceCatalog'>>,
  principal: CerbosPrincipal,
): boolean {
  const isAdmin = principal.roles.includes('platform_admin');
  const isGuest = principal.attr.custom?.isGuest === true;
  const dsPerms = principal.attr.custom?.dataSourcePermissions as
    | Readonly<Record<string, EffectiveDataSourcePermission>>
    | undefined;
  if (isAdmin || isGuest || !dsPerms || typeof dsPerms !== 'object') {
    return false;
  }
  const trimmedKey = typeof tool.dataSourceKey === 'string' ? tool.dataSourceKey.trim() : '';
  if (trimmedKey && isEffectiveDataSourcePermDenied(dsPerms[trimmedKey])) {
    return true;
  }
  const matchedSources = findMatchingMcpDataSources(tool, domainExtension);
  return (
    matchedSources.length > 0 &&
    matchedSources.every((ds) => isEffectiveDataSourcePermDenied(dsPerms[ds.key]))
  );
}

function shouldEnforceSyntheticScopeForSlice(params: {
  readonly domainExtension: ApiDomainExtension;
  readonly targetKind?: string;
  readonly rows: readonly Record<string, unknown>[];
}): boolean {
  const { domainExtension, targetKind, rows } = params;
  if (
    targetKind &&
    domainExtension.columnWhitelists?.[targetKind]?.is_synthetic !== undefined
  ) {
    return true;
  }
  return rows.some((row) => Object.hasOwn(row, 'is_synthetic') && row.is_synthetic !== undefined);
}

function resolveEffectiveMcpToolTargetKind(
  tool: DomainMcpToolDef,
  domainExtension: ApiDomainExtension,
): string | undefined {
  if (tool.targetKind !== undefined) {
    return tool.targetKind;
  }
  if (typeof tool.execute !== 'function' && tool.sliceName !== undefined) {
    const sliceDesc = (domainExtension.slices ?? []).find((s) => s.name === tool.sliceName);
    if (
      sliceDesc &&
      sliceDesc.targetKind &&
      sliceDesc.cerbosResource !== 'bi_dashboard' &&
      sliceDesc.layer !== 'layer1_summary'
    ) {
      return sliceDesc.targetKind;
    }
  }
  return undefined;
}

export async function authorizeMcpTool(input: {
  readonly tool: DomainMcpToolDef;
  readonly domainExtension: ApiDomainExtension;
  readonly principal: CerbosPrincipal;
  readonly authorizer: TwoLayerAuthorizer;
  readonly cerbosService: CerbosService;
  readonly tokenScope?: string;
  readonly effectivePermissions?: EffectivePermissionsResponse | null;
}): Promise<McpToolAuthorizationResult> {
  const {
    tool,
    domainExtension,
    principal,
    authorizer,
    cerbosService,
    tokenScope,
    effectivePermissions,
  } = input;
  const effectiveTargetKind = resolveEffectiveMcpToolTargetKind(tool, domainExtension);

  const isWriteTool = tool.readOnly === false;
  if (isWriteTool) {
    const writeResourceKind = tool.dataSourceKey ?? tool.targetKind ?? 'mcp_tool';
    if (!hasMcpWriteScope(tokenScope)) {
      return {
        allowed: false,
        resourceKind: writeResourceKind,
        whereSql: '1 = 0',
        whereParams: [],
        reason: 'mcp_write_scope_required',
      };
    }

    const dsKey = typeof tool.dataSourceKey === 'string' ? tool.dataSourceKey.trim() : '';
    const reqAction =
      typeof tool.requiredAction === 'string' ? tool.requiredAction.trim() : '';
    if (!dsKey || !reqAction || reqAction.toLowerCase() === 'read') {
      return {
        allowed: false,
        resourceKind: writeResourceKind,
        whereSql: '1 = 0',
        whereParams: [],
        reason: 'policy_denied',
      };
    }

    const isAdmin = principal.roles.includes('platform_admin');
    const actionCheck = await adaptCerbosServiceToPdp(cerbosService).checkDataSourceAction({
      principal,
      effectivePermissions,
      dataSourceKey: dsKey,
      action: reqAction as DataSourceAction,
      isAdmin,
    });
    if (!actionCheck.allowed) {
      return {
        allowed: false,
        resourceKind: writeResourceKind,
        whereSql: '1 = 0',
        whereParams: [],
        reason: 'policy_denied',
      };
    }

    if (tool.targetKind === undefined && tool.cerbosAction === undefined) {
      return {
        allowed: true,
        resourceKind: writeResourceKind,
        whereSql: '1 = 1',
        whereParams: [],
        plan: { kind: 'KIND_ALWAYS_ALLOWED' },
      };
    }
  } else {
    if (tokenScope !== undefined && !hasMcpReadScope(tokenScope)) {
      return {
        allowed: false,
        resourceKind: tool.dataSourceKey ?? tool.targetKind ?? 'bi_dashboard',
        whereSql: '1 = 0',
        whereParams: [],
        reason: 'mcp_read_scope_required',
      };
    }

    const readDsKey = typeof tool.dataSourceKey === 'string' ? tool.dataSourceKey.trim() : '';
    if (
      readDsKey &&
      (effectivePermissions !== undefined ||
        cerbosService.mode === 'http' ||
        cerbosService.mode === 'v3')
    ) {
      const isAdmin = principal.roles.includes('platform_admin');
      const readCheck = await adaptCerbosServiceToPdp(cerbosService).checkDataSourceAction({
        principal,
        effectivePermissions,
        dataSourceKey: readDsKey,
        action: 'read',
        isAdmin,
      });
      if (!readCheck.allowed) {
        return {
          allowed: false,
          resourceKind: readDsKey,
          whereSql: '1 = 0',
          whereParams: [],
          reason: 'policy_denied',
        };
      }
    }
  }

  if (isMcpToolDataSourceDenied(tool, domainExtension, principal)) {
    return {
      allowed: false,
      resourceKind: effectiveTargetKind ?? 'bi_dashboard',
      whereSql: '1 = 0',
      whereParams: [],
      reason: 'policy_denied',
    };
  }

  // Keep authorizeMcpTool consistent with executeMcpTool: read-only tools bound to a dataSourceKey
  // or sliceName whose column permissions resolve to zero readable fields fail closed here too,
  // so tools/list never advertises authorized:true for a tool that always fails closed on call.
  if (!isWriteTool) {
    const boundDsKey = typeof tool.dataSourceKey === 'string' ? tool.dataSourceKey.trim() : '';
    if (boundDsKey.length > 0 || tool.sliceName !== undefined) {
      const dsPermsForCols = extractPrincipalDataSourcePermissions(principal);
      const effectivePermsForCols =
        effectivePermissions ?? extractEffectivePermissionsFromPrincipal(principal);
      const matchedForCols = findMatchingMcpDataSources(tool, domainExtension);
      const activeDsKeyForCols = resolveSingleActiveDataSourceKey(
        matchedForCols,
        boundDsKey || undefined,
      );
      const colTargetKind =
        effectiveTargetKind ??
        (tool.sliceName !== undefined
          ? (domainExtension.slices ?? []).find((s) => s.name === tool.sliceName)?.targetKind
          : undefined);
      const colPermsCheck = resolveAllowedColumnsForSlice(dsPermsForCols, {
        ...(activeDsKeyForCols !== undefined ? { activeDataSourceKey: activeDsKeyForCols } : {}),
        catalog: domainExtension.permissionsCatalog,
        dataSourceCatalog: domainExtension.dataSourceCatalog,
        ...(tool.sliceName !== undefined ? { sliceName: tool.sliceName } : {}),
        ...(colTargetKind !== undefined ? { targetKind: colTargetKind } : {}),
        principal,
        effectivePermissions: effectivePermsForCols,
      });
      if (colPermsCheck.denied) {
        return {
          allowed: false,
          resourceKind: effectiveTargetKind ?? (boundDsKey || 'bi_dashboard'),
          whereSql: '1 = 0',
          whereParams: [],
          reason: 'policy_denied',
        };
      }
    }
  }

  if (effectiveTargetKind !== undefined) {
    const authz = await authorizer.evaluateDrilldownAuthz(
      principal,
      effectiveTargetKind,
      domainExtension.columnWhitelists ?? {},
      {
        isPublicDashboard: false,
        action: tool.cerbosAction ?? 'view_detail',
      },
    );
    if (!authz.allowed) {
      return {
        allowed: false,
        resourceKind: effectiveTargetKind,
        whereSql: '1 = 0',
        whereParams: [],
        reason: authz.publicDrilldownBlocked ? 'public_drilldown_blocked' : 'policy_denied',
      };
    }

    const basePlanWhere = authz.basePlanWhere ?? authz.compiledWhere;
    let effectiveWhere = authz.compiledWhere;
    const dsPerms = extractPrincipalDataSourcePermissions(principal);
    const matchedSources = findMatchingMcpDataSources(tool, domainExtension);
    const activeDataSourceKey = resolveSingleActiveDataSourceKey(
      matchedSources,
      tool.dataSourceKey,
    );
    const needsV3FallbackRls = needsMcpV3FallbackRls({
      cerbosService,
      targetKind: effectiveTargetKind,
      principal,
      dsPerms,
    });
    const hasActiveExpr =
      hasActiveDataSourceExpressions(dsPerms, {
        activeDataSourceKey,
        catalog: domainExtension.permissionsCatalog,
        dataSourceCatalog: domainExtension.dataSourceCatalog,
        sliceName: tool.sliceName,
        targetKind: effectiveTargetKind,
        layer: 'layer2_row',
      }) ||
      hasScopedDataSourcePolicy(dsPerms, {
        activeDataSourceKey,
        catalog: domainExtension.permissionsCatalog,
        dataSourceCatalog: domainExtension.dataSourceCatalog,
        sliceName: tool.sliceName,
        targetKind: effectiveTargetKind,
        layer: 'layer2_row',
        principal,
      }) ||
      needsV3FallbackRls;
    if (hasActiveExpr) {
      if (!dsPerms) {
        return {
          allowed: false,
          resourceKind: effectiveTargetKind,
          whereSql: '1 = 0',
          whereParams: [],
          reason: 'policy_denied',
        };
      }
      const exprWhere = domainExtension.compileDataSourcePermissionsWhere
        ? domainExtension.compileDataSourcePermissionsWhere({
            targetKind: effectiveTargetKind,
            ...(tool.sliceName !== undefined ? { sliceName: tool.sliceName } : {}),
            ...(activeDataSourceKey !== undefined ? { activeDataSourceKey } : {}),
            principal,
            dataSourcePermissions: dsPerms,
          })
        : compileGenericDataSourcePermissionsWhere({
            catalog: domainExtension.permissionsCatalog,
            columnWhitelists: domainExtension.columnWhitelists,
            dataSourceCatalog: domainExtension.dataSourceCatalog,
            targetKind: effectiveTargetKind,
            ...(tool.sliceName !== undefined ? { sliceName: tool.sliceName } : {}),
            layer: 'layer2_row',
            ...(activeDataSourceKey !== undefined ? { activeDataSourceKey } : {}),
            principal,
            dataSourcePermissions: dsPerms,
          });
      if (!exprWhere) {
        return {
          allowed: false,
          resourceKind: effectiveTargetKind,
          whereSql: '1 = 0',
          whereParams: [],
          reason: 'policy_denied',
        };
      }
      effectiveWhere = intersectCompiledWhere(basePlanWhere, exprWhere);
      if (!effectiveWhere.allowed || effectiveWhere.sql.trim() === '1 = 0') {
        return {
          allowed: false,
          resourceKind: effectiveTargetKind,
          whereSql: '1 = 0',
          whereParams: [],
          reason: 'policy_denied',
        };
      }
    }

    return {
      allowed: true,
      resourceKind: effectiveTargetKind,
      whereSql: effectiveWhere.sql,
      whereParams: effectiveWhere.params as readonly (string | number | boolean)[],
      baseCompiledWhere: basePlanWhere,
      plan: authz.plan,
    };
  }

  const action = tool.cerbosAction ?? 'view_summary';
  const check = await cerbosService.checkResources({
    principal,
    resource: {
      kind: 'bi_dashboard',
      id: tool.name,
      attr: {
        menu_code: '*',
        is_public_dashboard: false,
        tool_name: tool.name,
      },
    },
    actions: [action],
  });

  const allowed = check.actions[action] === 'EFFECT_ALLOW';
  return {
    allowed,
    resourceKind: 'bi_dashboard',
    whereSql: allowed ? '1 = 1' : '1 = 0',
    whereParams: [],
    plan: allowed ? { kind: 'KIND_ALWAYS_ALLOWED' } : { kind: 'KIND_ALWAYS_DENIED' },
    ...(allowed ? {} : { reason: 'policy_denied' }),
  };
}

function isContainedInDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(baseDir, targetPath);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function stripArtifactExtension(artifactPath: string): string {
  return artifactPath.replace(/\.(parquet|json)$/i, '');
}

function parseJsonRowsBuffer(bytes: Uint8Array): readonly Record<string, unknown>[] {
  const parsed: unknown = JSON.parse(Buffer.from(bytes).toString('utf-8'));
  const allRows: readonly unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed !== null &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { rows?: unknown }).rows)
      ? (parsed as { rows: unknown[] }).rows
      : [];
  return allRows as readonly Record<string, unknown>[];
}

function buildSliceArtifactCandidates(
  slice: NonNullable<ApiDomainExtension['slices']>[number],
  manifest?: ReleaseManifestRecord | null,
): string[] {
  const candidates: string[] = [];
  const addCandidate = (p: string | undefined): void => {
    if (p && !candidates.includes(p)) {
      candidates.push(p);
    }
  };

  const artifacts = manifest?.artifacts ?? [];
  const sliceStem = stripArtifactExtension(slice.lakeArtifact);
  const preferParquet = slice.lakeArtifact.endsWith('.parquet');
  for (const item of artifacts) {
    if (
      item.name === slice.name ||
      item.path === slice.lakeArtifact ||
      stripArtifactExtension(item.path) === sliceStem
    ) {
      if (preferParquet) {
        addCandidate(item.alternates?.parquet?.path);
        if (item.format === 'parquet') {
          addCandidate(item.path);
        }
        addCandidate(item.alternates?.json?.path);
        if (item.format === 'json') {
          addCandidate(item.path);
        }
      } else {
        addCandidate(item.alternates?.json?.path);
        if (item.format === 'json') {
          addCandidate(item.path);
        }
        addCandidate(item.alternates?.parquet?.path);
        if (item.format === 'parquet') {
          addCandidate(item.path);
        }
      }
      addCandidate(item.path);
    }
  }

  addCandidate(slice.lakeArtifact);
  if (preferParquet) {
    addCandidate(`${sliceStem}.parquet`);
    addCandidate(`${sliceStem}.json`);
  } else {
    addCandidate(`${sliceStem}.json`);
    addCandidate(`${sliceStem}.parquet`);
  }
  return candidates;
}

export interface CreateSliceRowReaderInput {
  readonly lakeRoot: string;
  readonly domainExtension: ApiDomainExtension;
  readonly dataVersion: string;
  readonly maxRows: number;
  readonly objectStorage?: ObjectStorageAdapter;
  readonly slicePruner?: McpSlicePruner;
  readonly manifest?: ReleaseManifestRecord | null;
  readonly publishedAt?: string | null;
  readonly effectivePermissions?: EffectivePermissionsResponse | null;
  readonly resolvePrincipalForDataSource?: (
    dataSourceKey?: string,
  ) => Promise<CerbosPrincipal | null>;
}

interface ResolvedSliceArtifact {
  readonly relPath: string;
  readonly bytes: Uint8Array;
}

function createSliceArtifactResolver(input: CreateSliceRowReaderInput): (
  sliceName: string,
) => Promise<ResolvedSliceArtifact | null> {
  const { lakeRoot, domainExtension, dataVersion, objectStorage, manifest } = input;
  const sliceMap = new Map((domainExtension.slices ?? []).map((s) => [s.name, s]));
  const resolvedCache = new Map<string, Promise<ResolvedSliceArtifact | null>>();
  let manifestPromise: Promise<ReleaseManifestRecord | null> | null = null;

  const getObjectStorageManifest = (): Promise<ReleaseManifestRecord | null> => {
    if (manifest !== undefined) {
      return Promise.resolve(manifest);
    }
    if (!manifestPromise) {
      manifestPromise = readManifestFromObjectStorage(
        objectStorage!,
        domainExtension.domainId,
        dataVersion,
      );
    }
    return manifestPromise;
  };

  const resolveUncached = async (sliceName: string): Promise<ResolvedSliceArtifact | null> => {
    const slice = sliceMap.get(sliceName);
    if (!slice) {
      throw new Error(`Unknown slice "${sliceName}"`);
    }
    if (!dataVersion || dataVersion === 'uninitialized' || /[/\\\0]|\.\./.test(dataVersion)) {
      return null;
    }

    const versionDir = resolve(join(lakeRoot, domainExtension.domainId, 'lake', `v=${dataVersion}`));
    const primaryTargetPath = resolve(versionDir, slice.lakeArtifact);
    if (!isContainedInDir(versionDir, primaryTargetPath)) {
      throw new McpReadOnlyViolationError(
        `Slice artifact path "${slice.lakeArtifact}" escapes versioned lake directory`,
      );
    }

    const effectiveManifest = objectStorage ? await getObjectStorageManifest() : manifest;
    const candidates = buildSliceArtifactCandidates(slice, effectiveManifest);

    for (const candidateRelPath of candidates) {
      const candidateTargetPath = resolve(versionDir, candidateRelPath);
      if (!isContainedInDir(versionDir, candidateTargetPath)) {
        throw new McpReadOnlyViolationError(
          `Slice artifact path "${candidateRelPath}" escapes versioned lake directory`,
        );
      }

      if (objectStorage) {
        const key = normalizeStorageKey(
          `${domainExtension.domainId}/lake/v=${dataVersion}/${candidateRelPath}`,
        );
        let bytes: Buffer;
        try {
          bytes = await objectStorage.getObject(key);
        } catch (err) {
          if (err instanceof ObjectNotFoundError) {
            continue;
          }
          throw err;
        }
        verifySliceBytesAgainstManifest({
          domainId: domainExtension.domainId,
          dataVersion,
          manifest: effectiveManifest,
          artifactRelPath: candidateRelPath,
          bytes,
        });
        return { relPath: candidateRelPath, bytes };
      }

      if (!existsSync(versionDir)) {
        return null;
      }
      let targetStat;
      try {
        targetStat = lstatSync(candidateTargetPath);
      } catch {
        continue;
      }
      const realVersionDir = realpathSync(versionDir);
      let realTargetPath: string;
      try {
        realTargetPath = realpathSync(candidateTargetPath);
      } catch {
        if (targetStat.isSymbolicLink()) {
          throw new McpReadOnlyViolationError(
            `Slice artifact symlink "${candidateRelPath}" escapes versioned lake directory`,
          );
        }
        continue;
      }
      if (!isContainedInDir(realVersionDir, realTargetPath)) {
        throw new McpReadOnlyViolationError(
          `Slice artifact symlink "${candidateRelPath}" escapes versioned lake directory`,
        );
      }
      const bytes = await readFile(realTargetPath);
      if (candidateRelPath.endsWith('.parquet')) {
        verifyParquetMagicBytes(bytes, candidateRelPath);
      }
      return { relPath: candidateRelPath, bytes };
    }

    return null;
  };

  return (sliceName: string): Promise<ResolvedSliceArtifact | null> => {
    const cached = resolvedCache.get(sliceName);
    if (cached) {
      return cached;
    }
    const pending = resolveUncached(sliceName).catch((err) => {
      resolvedCache.delete(sliceName);
      throw err;
    });
    resolvedCache.set(sliceName, pending);
    return pending;
  };
}

function normalizePagination(
  options: McpSliceQueryOptions | undefined,
  maxRows: number,
): { readonly offset: number; readonly limit: number } {
  const offset =
    typeof options?.offset === 'number' && Number.isFinite(options.offset) && options.offset > 0
      ? Math.floor(options.offset)
      : 0;
  const requestedLimit =
    typeof options?.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.max(1, Math.floor(options.limit))
      : maxRows;
  return {
    offset,
    limit: Math.min(requestedLimit, maxRows),
  };
}

const PARQUET_MEMO_MAX_ROWS = 30_000;

function createSliceRowReaderWithResolver(
  input: Pick<CreateSliceRowReaderInput, 'maxRows' | 'slicePruner'>,
  resolveArtifact: (sliceName: string) => Promise<ResolvedSliceArtifact | null>,
): (sliceName: string, options?: McpSliceQueryOptions) => Promise<readonly Record<string, unknown>[]> {
  const { maxRows, slicePruner } = input;
  const parsedJsonRowsCache = new Map<string, readonly Record<string, unknown>[]>();
  const parquetCallCounts = new Map<string, number>();
  const parquetAllRowsCache = new Map<string, Promise<readonly Record<string, unknown>[]>>();

  return async (
    sliceName: string,
    options?: McpSliceQueryOptions,
  ): Promise<readonly Record<string, unknown>[]> => {
    const resolved = await resolveArtifact(sliceName);
    if (!resolved) {
      return [];
    }

    const { offset, limit } = normalizePagination(options, maxRows);
    if (resolved.relPath.endsWith('.parquet')) {
      if (!slicePruner) {
        throw new Error(`Parquet slice "${sliceName}" requires slicePruner to be configured`);
      }

      const cachedAllPromise = parquetAllRowsCache.get(sliceName);
      if (cachedAllPromise) {
        const cachedAll = await cachedAllPromise;
        if (offset + limit <= cachedAll.length || cachedAll.length < PARQUET_MEMO_MAX_ROWS) {
          return cachedAll.slice(offset, offset + limit);
        }
      }

      const nextCount = (parquetCallCounts.get(sliceName) ?? 0) + 1;
      parquetCallCounts.set(sliceName, nextCount);

      if (nextCount === 1) {
        const queried = await slicePruner.queryParquetRows({
          bytes: resolved.bytes,
          compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
          limit,
          offset,
        });
        if (offset === 0 && queried.rows.length >= queried.totalCount) {
          parquetAllRowsCache.set(sliceName, Promise.resolve(queried.rows));
        }
        return queried.rows;
      }

      if (!parquetAllRowsCache.has(sliceName) && offset + limit <= PARQUET_MEMO_MAX_ROWS) {
        const loadAllPromise = slicePruner
          .queryParquetRows({
            bytes: resolved.bytes,
            compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
            limit: PARQUET_MEMO_MAX_ROWS,
            offset: 0,
          })
          .then((res) => res.rows);
        parquetAllRowsCache.set(sliceName, loadAllPromise);
        const allRows = await loadAllPromise;
        if (offset + limit <= allRows.length || allRows.length < PARQUET_MEMO_MAX_ROWS) {
          return allRows.slice(offset, offset + limit);
        }
      }

      const queried = await slicePruner.queryParquetRows({
        bytes: resolved.bytes,
        compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
        limit,
        offset,
      });
      return queried.rows;
    }

    let allRows = parsedJsonRowsCache.get(sliceName);
    if (!allRows) {
      allRows = parseJsonRowsBuffer(resolved.bytes);
      parsedJsonRowsCache.set(sliceName, allRows);
    }
    return allRows.slice(offset, offset + limit);
  };
}

export function createSliceRowReader(
  input: CreateSliceRowReaderInput,
): (sliceName: string, options?: McpSliceQueryOptions) => Promise<readonly Record<string, unknown>[]> {
  const resolveArtifact = createSliceArtifactResolver(input);
  return createSliceRowReaderWithResolver(input, resolveArtifact);
}

export interface ExecuteMcpToolInput {
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly registry: McpToolRegistry;
  readonly domainExtension: ApiDomainExtension;
  readonly session: PlatformSession;
  readonly orgStore: OrgDirectoryStore;
  readonly cerbosRuntimeEnv: CerbosRuntimeEnv;
  readonly authorizer: TwoLayerAuthorizer;
  readonly cerbosService: CerbosService;
  readonly lakeRoot: string;
  readonly dataVersion: string;
  readonly maxRows: number;
  readonly principalOverride?: CerbosPrincipal;
  readonly objectStorage?: ObjectStorageAdapter;
  readonly slicePruner?: McpSlicePruner;
  readonly manifest?: ReleaseManifestRecord | null;
  readonly publishedAt?: string | null;
  readonly effectivePermissions?: EffectivePermissionsResponse | null;
  readonly tokenScope?: string;
  readonly domainDb?: DomainSqlExecutor | null;
  readonly resolvePrincipalForDataSource?: (
    dataSourceKey?: string,
  ) => Promise<CerbosPrincipal | null>;
}

export type ExecuteMcpToolOutcome =
  | {
      readonly allowed: true;
      readonly resourceKind: string;
      readonly result: McpToolCallResult;
    }
  | {
      readonly allowed: false;
      readonly resourceKind: string;
      readonly reason:
        | 'user_inactive'
        | 'policy_denied'
        | 'public_drilldown_blocked'
        | 'mcp_write_scope_required'
        | 'mcp_read_scope_required';
    };

export async function executeMcpTool(input: ExecuteMcpToolInput): Promise<ExecuteMcpToolOutcome> {
  const {
    toolName,
    args,
    registry,
    domainExtension,
    session,
    orgStore,
    cerbosRuntimeEnv,
    authorizer,
    cerbosService,
    lakeRoot,
    dataVersion,
    maxRows,
    objectStorage,
    slicePruner,
    manifest,
  } = input;

  const tool = registry.verifyLiveReadOnly(toolName, domainExtension);

  const built = input.principalOverride
    ? { allowed: true as const, principal: input.principalOverride }
    : buildCerbosPrincipal({
        session,
        orgStore,
        runtimeEnv: cerbosRuntimeEnv,
        defaultMenus:
        domainExtension.cerbos?.defaultMenus ??
        (domainExtension.permissionsCatalog?.pages.length
          ? domainExtension.permissionsCatalog.pages.map((p) => p.id)
          : undefined),
      });
  if (!built.allowed) {
    return {
      allowed: false,
      resourceKind: tool.targetKind ?? 'bi_dashboard',
      reason: 'user_inactive',
    };
  }

  const authz = await authorizeMcpTool({
    tool,
    domainExtension,
    principal: built.principal,
    authorizer,
    cerbosService,
    ...(input.tokenScope !== undefined ? { tokenScope: input.tokenScope } : {}),
    ...(input.effectivePermissions !== undefined
      ? { effectivePermissions: input.effectivePermissions }
      : {}),
  });

  if (!authz.allowed) {
    return {
      allowed: false,
      resourceKind: authz.resourceKind,
      reason: authz.reason ?? 'policy_denied',
    };
  }

  const readerInput: CreateSliceRowReaderInput = {
    lakeRoot,
    domainExtension,
    dataVersion,
    maxRows,
    ...(objectStorage ? { objectStorage } : {}),
    ...(slicePruner ? { slicePruner } : {}),
    ...(manifest !== undefined ? { manifest } : {}),
  };
  const resolveArtifact = createSliceArtifactResolver(readerInput);
  const baseReadSliceRows = createSliceRowReaderWithResolver(readerInput, resolveArtifact);

  const dsPerms = extractPrincipalDataSourcePermissions(built.principal);
  const effectivePermissionsForColPerms =
    input.effectivePermissions ?? extractEffectivePermissionsFromPrincipal(built.principal);
  const sliceByName = new Map((domainExtension.slices ?? []).map((s) => [s.name, s]));
  const toolDsKey = typeof tool.dataSourceKey === 'string' ? tool.dataSourceKey.trim() : '';
  const rawRowLookup = new WeakMap<Record<string, unknown>, Record<string, unknown>>();
  const rowSliceNameLookup = new WeakMap<Record<string, unknown>, string>();

  const resolveColumnPermsForSlice = (params: {
    readonly sliceName?: string;
    readonly targetKind?: string;
    readonly explicitDataSourceKey?: string;
  }): ResolvedSliceColumnPermissions => {
    const matched = findMatchingMcpDataSources(
      {
        ...(params.explicitDataSourceKey ? { dataSourceKey: params.explicitDataSourceKey } : {}),
        ...(params.sliceName !== undefined ? { sliceName: params.sliceName } : {}),
        ...(params.targetKind !== undefined ? { targetKind: params.targetKind } : {}),
      },
      domainExtension,
    );
    const activeDataSourceKey = resolveSingleActiveDataSourceKey(
      matched,
      params.explicitDataSourceKey,
    );
    return resolveAllowedColumnsForSlice(dsPerms, {
      ...(activeDataSourceKey !== undefined ? { activeDataSourceKey } : {}),
      catalog: domainExtension.permissionsCatalog,
      dataSourceCatalog: domainExtension.dataSourceCatalog,
      ...(params.sliceName !== undefined ? { sliceName: params.sliceName } : {}),
      ...(params.targetKind !== undefined ? { targetKind: params.targetKind } : {}),
      principal: built.principal,
      effectivePermissions: effectivePermissionsForColPerms,
    });
  };

  const projectedSliceCache = new Map<string, Promise<readonly Record<string, unknown>[]>>();

  const readSliceRows: McpToolExecutionContext['readSliceRows'] = async (sliceName, options) => {
    const sliceDesc = sliceByName.get(sliceName);
    const colPerms = resolveColumnPermsForSlice({
      sliceName,
      targetKind: sliceDesc?.targetKind,
      explicitDataSourceKey:
        sliceName === tool.sliceName && toolDsKey.length > 0 ? toolDsKey : undefined,
    });
    if (colPerms.denied) {
      return [];
    }
    const hasProjection =
      Boolean(colPerms.allowedColumns) ||
      Boolean(colPerms.excludedColumns && colPerms.excludedColumns.length > 0);
    if (!hasProjection) {
      const rawRows = await baseReadSliceRows(sliceName, options);
      for (const row of rawRows) {
        rowSliceNameLookup.set(row, sliceName);
      }
      return rawRows;
    }

    // Filter unconditionally through matchesSyntheticScope and project BEFORE paginating
    // so skipped rows never skew offset/limit or prematurely terminate multi-page scans.
    let allProjectedPromise = projectedSliceCache.get(sliceName);
    if (!allProjectedPromise) {
      allProjectedPromise = (async (): Promise<readonly Record<string, unknown>[]> => {
        const resolved = await resolveArtifact(sliceName);
        if (!resolved) {
          return [];
        }
        let allRawRows: readonly Record<string, unknown>[];
        if (resolved.relPath.endsWith('.parquet')) {
          if (!slicePruner) {
            throw new Error(`Parquet slice "${sliceName}" requires slicePruner to be configured`);
          }
          const queried = await slicePruner.queryParquetRows({
            bytes: resolved.bytes,
            compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
            limit: PARQUET_MEMO_MAX_ROWS,
            offset: 0,
          });
          allRawRows = queried.rows;
        } else {
          allRawRows = parseJsonRowsBuffer(resolved.bytes);
        }

        const enforceSyntheticScope = shouldEnforceSyntheticScopeForSlice({
          domainExtension,
          targetKind: sliceDesc?.targetKind,
          rows: allRawRows,
        });
        let candidateRawRows: readonly Record<string, unknown>[] = enforceSyntheticScope
          ? allRawRows.filter((rawRow) => matchesSyntheticScope(rawRow, built.principal))
          : allRawRows;
        const sliceTargetKind = sliceDesc?.targetKind;
        const sliceLayer: 'layer1_summary' | 'layer2_row' = sliceDesc?.layer ?? 'layer2_row';
        const isSliceAdminOrGuest =
          built.principal.roles.includes('platform_admin') ||
          built.principal.attr.custom?.isGuest === true;
        const effectiveSliceDsPerms =
          dsPerms ?? (!isSliceAdminOrGuest ? effectivePermissionsForColPerms?.dataSources ?? null : null);
        if (sliceTargetKind) {
          // If this is a layer2_row slice with a declarative Cerbos policy (or external Cerbos),
          // evaluate the Cerbos row plan on unpruned rows BEFORE projecting away columns.
          const hasDeclarativeSlicePolicy =
            !(cerbosService instanceof V3PermissionsPdp) ||
            cerbosService.hasDeclarativePolicyForResource(sliceTargetKind);
          if (sliceLayer === 'layer2_row' && hasDeclarativeSlicePolicy) {
            const sliceCerbosAuthz = await authorizer.evaluateDrilldownAuthz(
              built.principal,
              sliceTargetKind,
              domainExtension.columnWhitelists ?? {},
              {
                isPublicDashboard: false,
                action: sliceDesc?.cerbosAction ?? tool.cerbosAction ?? 'view_detail',
              },
            );
            if (!sliceCerbosAuthz.allowed) {
              return [];
            }
            candidateRawRows = filterRowsByCerbosPlan(
              sliceCerbosAuthz.plan,
              sliceTargetKind,
              domainExtension.columnWhitelists ?? {},
              candidateRawRows,
              { maxDepth: 32, maxNodes: 512 },
            );
          }

          const sliceMatched = findMatchingMcpDataSources(
            {
              ...(sliceName === tool.sliceName && toolDsKey.length > 0
                ? { dataSourceKey: toolDsKey }
                : {}),
              sliceName,
              targetKind: sliceTargetKind,
            },
            domainExtension,
          );
          const sliceActiveDsKey = resolveSingleActiveDataSourceKey(
            sliceMatched,
            sliceName === tool.sliceName && toolDsKey.length > 0 ? toolDsKey : undefined,
          );
          const hasScopedMatchedSlicePerm =
            !isSliceAdminOrGuest &&
            Boolean(effectiveSliceDsPerms) &&
            sliceMatched.length > 0 &&
            sliceMatched.some((ds) => {
              const perm = effectiveSliceDsPerms![ds.key];
              return (
                !perm ||
                !perm.allowed ||
                perm.enabled === false ||
                perm.mode === 'denied' ||
                perm.mode === 'expression' ||
                ((perm.mode === 'org_bound' || perm.mode === 'manual') &&
                  !perm.allowedValues.includes('*'))
              );
            });
          if (
            hasScopedMatchedSlicePerm ||
            hasActiveDataSourceExpressions(effectiveSliceDsPerms, {
              activeDataSourceKey: sliceActiveDsKey,
              catalog: domainExtension.permissionsCatalog,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              sliceName,
              targetKind: sliceTargetKind,
              layer: sliceLayer,
            }) ||
            hasScopedDataSourcePolicy(effectiveSliceDsPerms, {
              activeDataSourceKey: sliceActiveDsKey,
              catalog: domainExtension.permissionsCatalog,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              sliceName,
              targetKind: sliceTargetKind,
              layer: sliceLayer,
              principal: built.principal,
            }) ||
            needsMcpV3FallbackRls({
              cerbosService,
              targetKind: sliceTargetKind,
              principal: built.principal,
              dsPerms: effectiveSliceDsPerms,
            })
          ) {
            candidateRawRows = !effectiveSliceDsPerms
              ? []
              : domainExtension.filterRowsByDataSourcePermissions
                ? domainExtension.filterRowsByDataSourcePermissions({
                    targetKind: sliceTargetKind,
                    sliceName,
                    ...(sliceActiveDsKey !== undefined
                      ? { activeDataSourceKey: sliceActiveDsKey }
                      : {}),
                    principal: built.principal,
                    dataSourcePermissions: effectiveSliceDsPerms,
                    rows: candidateRawRows,
                  })
                : filterRowsWithGenericDataSourcePermissions({
                    catalog: domainExtension.permissionsCatalog,
                    columnWhitelists: domainExtension.columnWhitelists,
                    dataSourceCatalog: domainExtension.dataSourceCatalog,
                    targetKind: sliceTargetKind,
                    sliceName,
                    layer: sliceLayer,
                    ...(sliceActiveDsKey !== undefined
                      ? { activeDataSourceKey: sliceActiveDsKey }
                      : {}),
                    principal: built.principal,
                    dataSourcePermissions: effectiveSliceDsPerms,
                    rows: candidateRawRows,
                  });
          }
        }
        const projectedRows: Record<string, unknown>[] = [];
        for (const rawRow of candidateRawRows) {
          let projected = colPerms.allowedColumns
            ? projectRowToAllowedColumns(rawRow, colPerms.allowedColumns)
            : rawRow;
          if (colPerms.allowedColumns && Object.keys(projected).length === 0) {
            continue;
          }
          if (colPerms.excludedColumns && colPerms.excludedColumns.length > 0) {
            projected = excludeRowColumns(projected, colPerms.excludedColumns);
          }
          rawRowLookup.set(projected, rawRow);
          rowSliceNameLookup.set(projected, sliceName);
          projectedRows.push(projected);
        }
        return projectedRows;
      })();
      projectedSliceCache.set(sliceName, allProjectedPromise);
    }
    const allProjected = await allProjectedPromise;
    const page = normalizePagination(options, maxRows);
    return allProjected.slice(page.offset, page.offset + page.limit);
  };

  const filterRowsForTargetKind: NonNullable<McpToolExecutionContext['filterRowsForTargetKind']> = async (
    targetKind,
    rows,
    filterOptions,
  ) => {
    const targetAuthz = await authorizer.evaluateDrilldownAuthz(
      built.principal,
      targetKind,
      domainExtension.columnWhitelists ?? {},
      {
        isPublicDashboard: filterOptions?.isPublicDashboard ?? false,
        action: filterOptions?.action ?? 'view_detail',
      },
    );
    if (!targetAuthz.allowed) {
      return [];
    }
    let inferredSliceName: string | undefined;
    let sliceNameConsistent = rows.length > 0;
    const sourceRows: Record<string, unknown>[] = [];
    for (const row of rows) {
      const sliceForRow = rowSliceNameLookup.get(row);
      if (sliceForRow === undefined) {
        sliceNameConsistent = false;
      } else if (inferredSliceName === undefined) {
        inferredSliceName = sliceForRow;
      } else if (inferredSliceName !== sliceForRow) {
        sliceNameConsistent = false;
      }
      sourceRows.push(rawRowLookup.get(row) ?? row);
    }
    const effectiveSliceName = sliceNameConsistent ? inferredSliceName : undefined;
    const targetMatchedSources = findMatchingMcpDataSources(
      {
        ...(effectiveSliceName !== undefined ? { sliceName: effectiveSliceName } : {}),
        targetKind,
      },
      domainExtension,
    );
    const targetActiveDataSourceKey = resolveSingleActiveDataSourceKey(targetMatchedSources);
    const targetColPerms = resolveAllowedColumnsForSlice(dsPerms, {
      ...(targetActiveDataSourceKey !== undefined
        ? { activeDataSourceKey: targetActiveDataSourceKey }
        : {}),
      catalog: domainExtension.permissionsCatalog,
      dataSourceCatalog: domainExtension.dataSourceCatalog,
      ...(effectiveSliceName !== undefined ? { sliceName: effectiveSliceName } : {}),
      targetKind,
      principal: built.principal,
      effectivePermissions: effectivePermissionsForColPerms,
    });
    if (targetColPerms.denied) {
      return [];
    }

    const enforceTargetSyntheticScope = shouldEnforceSyntheticScopeForSlice({
      domainExtension,
      targetKind,
      rows: sourceRows,
    });
    const syntheticSafeSourceRows = enforceTargetSyntheticScope
      ? sourceRows.filter((row) => matchesSyntheticScope(row, built.principal))
      : sourceRows;
    let filtered = filterRowsByCerbosPlan(
      targetAuthz.plan,
      targetKind,
      domainExtension.columnWhitelists ?? {},
      syntheticSafeSourceRows,
      { maxDepth: 32, maxNodes: 512 },
    );
    if (
      hasActiveDataSourceExpressions(dsPerms, {
        activeDataSourceKey: targetActiveDataSourceKey,
        catalog: domainExtension.permissionsCatalog,
        dataSourceCatalog: domainExtension.dataSourceCatalog,
        ...(effectiveSliceName !== undefined ? { sliceName: effectiveSliceName } : {}),
        targetKind,
        layer: 'layer2_row',
      }) ||
      hasScopedDataSourcePolicy(dsPerms, {
        activeDataSourceKey: targetActiveDataSourceKey,
        catalog: domainExtension.permissionsCatalog,
        dataSourceCatalog: domainExtension.dataSourceCatalog,
        ...(effectiveSliceName !== undefined ? { sliceName: effectiveSliceName } : {}),
        targetKind,
        layer: 'layer2_row',
        principal: built.principal,
      }) ||
      needsMcpV3FallbackRls({
        cerbosService,
        targetKind,
        principal: built.principal,
        dsPerms,
      })
    ) {
      filtered = !dsPerms
        ? []
        : domainExtension.filterRowsByDataSourcePermissions
          ? [...domainExtension.filterRowsByDataSourcePermissions({
              targetKind,
              ...(effectiveSliceName !== undefined ? { sliceName: effectiveSliceName } : {}),
              ...(targetActiveDataSourceKey !== undefined
                ? { activeDataSourceKey: targetActiveDataSourceKey }
                : {}),
              principal: built.principal,
              dataSourcePermissions: dsPerms,
              rows: filtered,
            })]
          : [...filterRowsWithGenericDataSourcePermissions({
              catalog: domainExtension.permissionsCatalog,
              columnWhitelists: domainExtension.columnWhitelists,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              targetKind,
              ...(effectiveSliceName !== undefined ? { sliceName: effectiveSliceName } : {}),
              layer: 'layer2_row',
              ...(targetActiveDataSourceKey !== undefined
                ? { activeDataSourceKey: targetActiveDataSourceKey }
                : {}),
              principal: built.principal,
              dataSourcePermissions: dsPerms,
              rows: filtered,
            })];
    }
    return applySliceColumnPermissions(filtered, targetColPerms);
  };

  const grantedScopes = parseMcpScopeTokens(input.tokenScope);
  const isAdminPrincipal = built.principal.roles.includes('platform_admin');
  const isGuestPrincipal = built.principal.attr.custom?.isGuest === true;
  let externalActionAllowMap: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  if (cerbosService.mode === 'http' && typeof tool.execute === 'function') {
    const allowMap = new Map<string, Set<string>>();
    const standardActions = ['read', 'write', 'create', 'update', 'delete', 'export'];
    const catalogDataSources = domainExtension.permissionsCatalog?.dataSources ?? [];
    for (const ds of catalogDataSources) {
      const actionsToCheck = Array.from(
        new Set([
          ...standardActions,
          ...(ds.supportedActions ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean),
        ]),
      );
      const dsCheck = await cerbosService.checkResources({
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
  }
  const scopedDomainDb: DomainSqlExecutor | null = (() => {
    if (!input.domainDb) {
      return null;
    }
    if (tool.readOnly === false) {
      // Write tools have already passed mcp:write scope + V3 DataSourceAction authorization above.
      return hasMcpWriteScope(input.tokenScope) ? input.domainDb : null;
    }
    // Read-only tools NEVER receive the writable domainDb handle. They only receive a read-only
    // guarded executor when they explicitly declare a dataSourceKey and pass V3 'read' authz.
    if (!toolDsKey) {
      return null;
    }
    const canReadDs = checkEffectiveDataSourceAction({
      effectivePermissions: input.effectivePermissions ?? null,
      dataSourceKey: toolDsKey,
      action: 'read',
      isAdmin: isAdminPrincipal,
      isGuest: isGuestPrincipal,
      ...(externalActionAllowMap ? { externalActionAllowMap } : {}),
    });
    if (!canReadDs.allowed) {
      return null;
    }
    return createReadOnlyDomainDbExecutor(input.domainDb);
  })();

  const baseExecCtx: McpToolExecutionContext = {
    domainId: domainExtension.domainId,
    dataVersion,
    principal: built.principal,
    whereSql: authz.whereSql,
    whereParams: authz.whereParams,
    maxRows,
    grantedScopes,
    effectivePermissions: input.effectivePermissions ?? null,
    domainDb: scopedDomainDb,
    checkDataSourceAction: (dataSourceKey, action) =>
      checkEffectiveDataSourceAction({
        effectivePermissions: input.effectivePermissions ?? null,
        dataSourceKey,
        action,
        isAdmin: isAdminPrincipal,
        isGuest: isGuestPrincipal,
        ...(externalActionAllowMap ? { externalActionAllowMap } : {}),
      }),
    readSliceRows,
    filterRowsForTargetKind,
  };

  const readAllSliceRows = async (
    sliceName: string,
  ): Promise<readonly Record<string, unknown>[]> => {
    const resolved = await resolveArtifact(sliceName);
    if (!resolved) {
      return [];
    }
    if (resolved.relPath.endsWith('.parquet')) {
      if (!slicePruner) {
        throw new Error(`Parquet slice "${sliceName}" requires slicePruner to be configured`);
      }
      const queried = await slicePruner.queryParquetRows({
        bytes: resolved.bytes,
        compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
        limit: STARTER_MAX_SCAN_ROWS,
        offset: 0,
      });
      return queried.rows;
    }
    const parsed = parseJsonRowsBuffer(resolved.bytes);
    return parsed.length <= STARTER_MAX_SCAN_ROWS
      ? parsed
      : parsed.slice(0, STARTER_MAX_SCAN_ROWS);
  };

  const principalByDsCache = new Map<string, Promise<CerbosPrincipal | null>>();
  const resolvePrincipalForDataSource = (
    dataSourceKey?: string,
  ): Promise<CerbosPrincipal | null> => {
    const cacheKey = dataSourceKey ?? '';
    const cached = principalByDsCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    const pending = (async (): Promise<CerbosPrincipal | null> => {
      if (input.resolvePrincipalForDataSource) {
        return input.resolvePrincipalForDataSource(dataSourceKey);
      }
      if (!dataSourceKey) {
        return built.principal;
      }
      if (domainExtension.enrichPrincipal) {
        const cloned: CerbosPrincipal = {
          ...built.principal,
          attr: {
            ...built.principal.attr,
            custom: {
              ...built.principal.attr.custom,
              activeDrilldownDataSourceKey: dataSourceKey,
            },
          },
        };
        return domainExtension.enrichPrincipal(cloned);
      }
      return built.principal;
    })();
    principalByDsCache.set(cacheKey, pending);
    return pending;
  };

  const execCtx = attachStarterRuntimeContext(baseExecCtx, {
    domainExtension,
    session,
    orgStore,
    authorizer,
    cerbosService,
    dataVersion,
    publishedAt: input.publishedAt ?? manifest?.generatedAt ?? null,
    manifestGeneratedAt: manifest?.generatedAt ?? null,
    maxRows,
    basePrincipal: built.principal,
    effectivePermissions: input.effectivePermissions ?? null,
    resolvePrincipalForDataSource,
    readAllSliceRows,
  });

  let data: unknown;
  if (typeof tool.execute === 'function') {
    if (tool.readOnly !== false && (toolDsKey.length > 0 || tool.sliceName !== undefined)) {
      const preExecColPerms = resolveColumnPermsForSlice({
        explicitDataSourceKey: toolDsKey || undefined,
        ...(tool.sliceName !== undefined ? { sliceName: tool.sliceName } : {}),
        ...(tool.targetKind !== undefined
          ? { targetKind: tool.targetKind }
          : tool.sliceName !== undefined && sliceByName.get(tool.sliceName)?.targetKind !== undefined
            ? { targetKind: sliceByName.get(tool.sliceName)!.targetKind }
            : {}),
      });
      if (preExecColPerms.denied) {
        return {
          allowed: false,
          resourceKind: authz.resourceKind,
          reason: 'policy_denied',
        };
      }
    }
    data = await tool.execute(args, execCtx);
  } else if (tool.sliceName !== undefined) {
    const limit = typeof args.limit === 'number' ? args.limit : undefined;
    const offset = typeof args.offset === 'number' ? args.offset : undefined;
    const toolSliceDesc = sliceByName.get(tool.sliceName);
    const toolMatchedSources = findMatchingMcpDataSources(tool, domainExtension);
    const toolActiveDataSourceKey = resolveSingleActiveDataSourceKey(
      toolMatchedSources,
      toolDsKey || undefined,
    );
    const toolColPerms = resolveAllowedColumnsForSlice(dsPerms, {
      ...(toolActiveDataSourceKey !== undefined
        ? { activeDataSourceKey: toolActiveDataSourceKey }
        : {}),
      catalog: domainExtension.permissionsCatalog,
      dataSourceCatalog: domainExtension.dataSourceCatalog,
      sliceName: tool.sliceName,
      targetKind: tool.targetKind ?? toolSliceDesc?.targetKind,
      principal: built.principal,
      effectivePermissions: effectivePermissionsForColPerms,
    });
    if (toolColPerms.denied) {
      return {
        allowed: false,
        resourceKind: authz.resourceKind,
        reason: 'policy_denied',
      };
    }

    const effectiveDeclarativeTargetKind = resolveEffectiveMcpToolTargetKind(
      tool,
      domainExtension,
    );
    let rows: readonly Record<string, unknown>[];
    if (effectiveDeclarativeTargetKind !== undefined) {
      if (authz.plan === undefined) {
        return {
          allowed: false,
          resourceKind: authz.resourceKind,
          reason: 'policy_denied',
        };
      }
      const resolved = await resolveArtifact(tool.sliceName);
      if (!resolved) {
        rows = [];
      } else {
        const page = normalizePagination({ limit, offset }, maxRows);
        if (resolved.relPath.endsWith('.parquet')) {
          if (!slicePruner) {
            throw new Error(
              `Parquet slice "${tool.sliceName}" requires slicePruner to be configured`,
            );
          }
          let parquetWhere: CompiledDuckDbWhere = {
            allowed: true,
            sql: authz.whereSql,
            params: authz.whereParams,
          };
          const hasActiveExpr =
            hasActiveDataSourceExpressions(dsPerms, {
              activeDataSourceKey: toolActiveDataSourceKey,
              catalog: domainExtension.permissionsCatalog,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              sliceName: tool.sliceName,
              targetKind: effectiveDeclarativeTargetKind,
              layer: 'layer2_row',
            }) ||
            hasScopedDataSourcePolicy(dsPerms, {
              activeDataSourceKey: toolActiveDataSourceKey,
              catalog: domainExtension.permissionsCatalog,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              sliceName: tool.sliceName,
              targetKind: effectiveDeclarativeTargetKind,
              layer: 'layer2_row',
              principal: built.principal,
            }) ||
            needsMcpV3FallbackRls({
              cerbosService,
              targetKind: effectiveDeclarativeTargetKind,
              principal: built.principal,
              dsPerms,
            });
          if (hasActiveExpr && typeof slicePruner.inspectParquetColumns === 'function') {
            if (!dsPerms) {
              parquetWhere = { allowed: false, sql: '1 = 0', params: [] };
            } else {
              const availableColumns = await slicePruner.inspectParquetColumns(resolved.bytes);
              const adaptedExprWhere = domainExtension.compileDataSourcePermissionsWhere
                ? domainExtension.compileDataSourcePermissionsWhere({
                    targetKind: effectiveDeclarativeTargetKind,
                    ...(tool.sliceName !== undefined ? { sliceName: tool.sliceName } : {}),
                    ...(toolActiveDataSourceKey !== undefined
                      ? { activeDataSourceKey: toolActiveDataSourceKey }
                      : {}),
                    principal: built.principal,
                    dataSourcePermissions: dsPerms,
                    availableColumns,
                  })
                : compileGenericDataSourcePermissionsWhere({
                    catalog: domainExtension.permissionsCatalog,
                    columnWhitelists: domainExtension.columnWhitelists,
                    dataSourceCatalog: domainExtension.dataSourceCatalog,
                    targetKind: effectiveDeclarativeTargetKind,
                    ...(tool.sliceName !== undefined ? { sliceName: tool.sliceName } : {}),
                    layer: 'layer2_row',
                    ...(toolActiveDataSourceKey !== undefined
                      ? { activeDataSourceKey: toolActiveDataSourceKey }
                      : {}),
                    principal: built.principal,
                    dataSourcePermissions: dsPerms,
                    availableColumns,
                  });
              if (!adaptedExprWhere || !adaptedExprWhere.allowed || adaptedExprWhere.sql.trim() === '1 = 0') {
                parquetWhere = { allowed: false, sql: '1 = 0', params: [] };
              } else {
                const baseWhere = authz.baseCompiledWhere ?? {
                  allowed: true,
                  sql: '1 = 1',
                  params: [],
                };
                parquetWhere = intersectCompiledWhere(baseWhere, adaptedExprWhere);
              }
            }
          }
          if (!parquetWhere.allowed || parquetWhere.sql.trim() === '1 = 0') {
            rows = [];
          } else {
            const syntheticWhitelistCol =
              domainExtension.columnWhitelists?.[effectiveDeclarativeTargetKind]?.is_synthetic?.col;
            if (
              syntheticWhitelistCol &&
              cerbosService instanceof V3PermissionsPdp &&
              !cerbosService.hasDeclarativePolicyForResource(effectiveDeclarativeTargetKind)
            ) {
              parquetWhere = intersectCompiledWhere(parquetWhere, {
                allowed: true,
                sql: `${syntheticWhitelistCol} = $1`,
                params: [built.principal.attr.is_synthetic],
              });
            }
            const queried = await slicePruner.queryParquetRows({
              bytes: resolved.bytes,
              compiledWhere: parquetWhere,
              limit: page.limit,
              offset: page.offset,
              ...(toolColPerms.allowedColumns
                ? { allowedColumns: toolColPerms.allowedColumns }
                : {}),
              ...(toolColPerms.excludedColumns && toolColPerms.excludedColumns.length > 0
                ? { excludedColumns: toolColPerms.excludedColumns }
                : {}),
            });
            const syntheticSafeParquetRows = queried.rows.filter(
              (r) => !Object.hasOwn(r, 'is_synthetic') || matchesSyntheticScope(r, built.principal),
            );
            rows = applySliceColumnPermissions(syntheticSafeParquetRows, toolColPerms);
          }
        } else {
          const parsedAllRows = parseJsonRowsBuffer(resolved.bytes);
          const enforceDeclarativeSyntheticScope = shouldEnforceSyntheticScopeForSlice({
            domainExtension,
            targetKind: effectiveDeclarativeTargetKind,
            rows: parsedAllRows,
          });
          const allRows = enforceDeclarativeSyntheticScope
            ? parsedAllRows.filter((row) => matchesSyntheticScope(row, built.principal))
            : parsedAllRows;
          let filtered: readonly Record<string, unknown>[] = filterRowsByCerbosPlan(
            authz.plan,
            effectiveDeclarativeTargetKind,
            domainExtension.columnWhitelists ?? {},
            allRows,
            { maxDepth: 32, maxNodes: 512 },
          );
          if (
            hasActiveDataSourceExpressions(dsPerms, {
              activeDataSourceKey: toolActiveDataSourceKey,
              catalog: domainExtension.permissionsCatalog,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              sliceName: tool.sliceName,
              targetKind: effectiveDeclarativeTargetKind,
              layer: 'layer2_row',
            }) ||
            hasScopedDataSourcePolicy(dsPerms, {
              activeDataSourceKey: toolActiveDataSourceKey,
              catalog: domainExtension.permissionsCatalog,
              dataSourceCatalog: domainExtension.dataSourceCatalog,
              sliceName: tool.sliceName,
              targetKind: effectiveDeclarativeTargetKind,
              layer: 'layer2_row',
              principal: built.principal,
            }) ||
            needsMcpV3FallbackRls({
              cerbosService,
              targetKind: effectiveDeclarativeTargetKind,
              principal: built.principal,
              dsPerms,
            })
          ) {
            filtered = !dsPerms
              ? []
              : domainExtension.filterRowsByDataSourcePermissions
                ? domainExtension.filterRowsByDataSourcePermissions({
                    targetKind: effectiveDeclarativeTargetKind,
                    ...(tool.sliceName !== undefined ? { sliceName: tool.sliceName } : {}),
                    ...(toolActiveDataSourceKey !== undefined
                      ? { activeDataSourceKey: toolActiveDataSourceKey }
                      : {}),
                    principal: built.principal,
                    dataSourcePermissions: dsPerms,
                    rows: filtered,
                  })
                : filterRowsWithGenericDataSourcePermissions({
                    catalog: domainExtension.permissionsCatalog,
                    columnWhitelists: domainExtension.columnWhitelists,
                    dataSourceCatalog: domainExtension.dataSourceCatalog,
                    targetKind: effectiveDeclarativeTargetKind,
                    ...(tool.sliceName !== undefined ? { sliceName: tool.sliceName } : {}),
                    layer: 'layer2_row',
                    ...(toolActiveDataSourceKey !== undefined
                      ? { activeDataSourceKey: toolActiveDataSourceKey }
                      : {}),
                    principal: built.principal,
                    dataSourcePermissions: dsPerms,
                    rows: filtered,
                  });
          }
          const projected = applySliceColumnPermissions(filtered, toolColPerms);
          rows = projected.slice(page.offset, page.offset + page.limit);
        }
      }
    } else {
      rows = await readSliceRows(tool.sliceName, { limit, offset });
    }
    data = {
      slice: tool.sliceName,
      rows,
    };
  } else {
    data = {
      name: tool.name,
      description: tool.description,
      readOnly: tool.readOnly !== false,
    };
  }

  return {
    allowed: true,
    resourceKind: authz.resourceKind,
    result: {
      ok: true,
      domainId: domainExtension.domainId,
      tool: tool.name,
      readOnly: tool.readOnly !== false,
      tier: tool.tier ?? 'domain',
      dataVersion,
      securityEpoch: session.securityEpoch,
      permHash: session.permHash,
      ...(tool.targetKind !== undefined ? { whereSql: authz.whereSql } : {}),
      data,
    },
  };
}
