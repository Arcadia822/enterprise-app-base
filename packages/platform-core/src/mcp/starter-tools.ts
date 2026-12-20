import type {
  ApiDomainExtension,
  CerbosPrincipal,
  DomainMcpToolDef,
  EffectiveDataSourcePermission,
  EffectivePermissionsResponse,
  McpStarterDashboardComputeContext,
  McpStarterDashboardProvider,
  McpStarterDataSourceDescriptor,
  McpStarterFieldDescriptor,
  McpStarterFieldType,
  McpStarterFunnelConfig,
  McpStarterMetricDescriptor,
  McpStarterViewDefinition,
  McpStarterViewFilter,
  McpStarterViewSort,
  McpStarterViewSummaryMetric,
  McpToolExecutionContext,
} from '@local-bi/contracts';
import type { PlatformSession } from '../auth/session-store.ts';
import {
  extractPrincipalDataSourcePermissions,
  hasActiveDataSourceExpressions,
} from '../auth/data-source-expression.ts';
import {
  buildArbitraryOrgTree,
  buildUserOrgGraph,
  resolveNodeKeysByOrgTreeMode,
  resolveUserOrgSelfNodes,
  type ArbitraryOrgTree,
} from '../auth/org-tree-engine.ts';
import {
  adaptCerbosServiceToPdp,
  filterRowsByCerbosPlan,
  type CerbosService,
  type TwoLayerAuthorizer,
} from '../cerbos/index.ts';
import type { OrgDirectoryStore } from '../org-sync/directory-store.ts';
import { filterRowsWithGenericDataSourcePermissions } from '../permissions/index.ts';

export const STARTER_MCP_TOOL_NAMES = [
  'get_workspace_context',
  'list_data_sources',
  'describe_data_source',
  'list_metrics',
  'query_records',
  'aggregate_table',
  'analyze_funnel',
  'list_views_and_dashboards',
  'get_dashboard_summary',
  'get_view_snapshot',
] as const;

export type StarterMcpToolName = (typeof STARTER_MCP_TOOL_NAMES)[number];

export const STARTER_MCP_TOOL_NAME_SET: ReadonlySet<string> = new Set(STARTER_MCP_TOOL_NAMES);

export const STARTER_DEFAULT_LIMIT = 50;
export const STARTER_HARD_MAX_LIMIT = 200;
export const STARTER_MAX_SCAN_ROWS = 30_000;
export const STARTER_MAX_FILTERS = 32;
export const STARTER_MAX_GROUP_BY = 2;
export const STARTER_MAX_METRICS = 12;

export class McpToolInputError extends Error {
  readonly code: string;

  constructor(message: string, code = 'INVALID_MCP_TOOL_INPUT') {
    super(message);
    this.name = 'McpToolInputError';
    this.code = code;
  }
}

export class McpToolAuthorizationError extends Error {
  readonly code = 'FORBIDDEN' as const;
  readonly reason: string;

  constructor(message: string, reason = 'policy_denied') {
    super(message);
    this.name = 'McpToolAuthorizationError';
    this.reason = reason;
  }
}

export interface StarterMcpRuntimeContext {
  readonly domainExtension: ApiDomainExtension;
  readonly session: PlatformSession;
  readonly orgStore: OrgDirectoryStore;
  readonly authorizer: TwoLayerAuthorizer;
  readonly cerbosService: CerbosService;
  readonly dataVersion: string;
  readonly publishedAt: string | null;
  readonly manifestGeneratedAt: string | null;
  readonly maxRows: number;
  readonly basePrincipal: CerbosPrincipal;
  readonly effectivePermissions: EffectivePermissionsResponse | null;
  readonly resolvePrincipalForDataSource: (
    dataSourceKey?: string,
  ) => Promise<CerbosPrincipal | null>;
  readonly readAllSliceRows: (sliceName: string) => Promise<readonly Record<string, unknown>[]>;
}

const STARTER_RUNTIME_SYMBOL = Symbol.for('local-bi.mcp.starterRuntime');

export interface StarterMcpExecutionContextInternal extends McpToolExecutionContext {
  readonly [STARTER_RUNTIME_SYMBOL]?: StarterMcpRuntimeContext;
}

export function attachStarterRuntimeContext(
  ctx: McpToolExecutionContext,
  runtime: StarterMcpRuntimeContext,
): StarterMcpExecutionContextInternal {
  return Object.defineProperty({ ...ctx }, STARTER_RUNTIME_SYMBOL, {
    value: runtime,
    enumerable: false,
    writable: false,
    configurable: false,
  }) as StarterMcpExecutionContextInternal;
}

function getStarterRuntime(ctx: McpToolExecutionContext): StarterMcpRuntimeContext {
  const runtime = (ctx as StarterMcpExecutionContextInternal)[STARTER_RUNTIME_SYMBOL];
  if (!runtime) {
    throw new Error('Starter MCP runtime context is unavailable');
  }
  return runtime;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function round2(value: number): number {
  return Number.isFinite(value) ? Math.round((value + Number.EPSILON) * 100) / 100 : 0;
}

function isPrincipalActive(principal: CerbosPrincipal): boolean {
  return principal.attr.status === 'active';
}

function isAdminPrincipal(principal: CerbosPrincipal): boolean {
  return Array.isArray(principal.roles) && principal.roles.includes('platform_admin');
}

function isGuestPrincipal(principal: CerbosPrincipal): boolean {
  return principal.attr.custom?.isGuest === true;
}

export function matchesSyntheticScope(
  row: Record<string, unknown>,
  principal: CerbosPrincipal,
): boolean {
  const hasOwnFlag = Object.hasOwn(row, 'is_synthetic') && row.is_synthetic !== undefined;
  if (hasOwnFlag) {
    return row.is_synthetic === principal.attr.is_synthetic;
  }

  const env = String(principal.attr.env ?? 'dev').trim().toLowerCase();
  const isProdEnv = env === 'prod' || env === 'production';
  return !isProdEnv && principal.attr.is_synthetic === true;
}

const DEFAULT_OPERATORS_BY_TYPE: Readonly<Record<McpStarterFieldType, readonly string[]>> = {
  string: ['eq', 'neq', 'in', 'not_in', 'contains'],
  enum: ['eq', 'neq', 'in', 'not_in', 'contains'],
  user: ['eq', 'neq', 'in', 'not_in', 'contains'],
  number: ['eq', 'neq', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte', 'between'],
  currency: ['eq', 'neq', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte', 'between'],
  date: ['eq', 'neq', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte', 'between'],
  boolean: ['eq', 'neq'],
  org_hierarchy: [
    'visitor_org',
    'org_matches_user',
    'org_exact',
    'org_subtree',
    'org_self_and_descendants',
    'eq',
    'neq',
    'in',
    'not_in',
  ],
};

function getSupportedOperators(field: McpStarterFieldDescriptor): readonly string[] {
  if (field.supportedOperators && field.supportedOperators.length > 0) {
    return field.supportedOperators;
  }
  return DEFAULT_OPERATORS_BY_TYPE[field.type];
}

function isFieldFilterable(field: McpStarterFieldDescriptor): boolean {
  return field.filterable !== false;
}

function isFieldSortable(field: McpStarterFieldDescriptor): boolean {
  return field.sortable !== false;
}

function isFieldGroupable(field: McpStarterFieldDescriptor): boolean {
  if (field.groupable !== undefined) {
    return field.groupable;
  }
  return field.type !== 'number' && field.type !== 'currency';
}

function isFieldAggregatable(field: McpStarterFieldDescriptor): boolean {
  if (field.aggregatable !== undefined) {
    return field.aggregatable;
  }
  return field.type === 'number' || field.type === 'currency';
}

function inferFieldTypeFromDuckDb(
  colKey: string,
  duckdbType: 'VARCHAR' | 'BOOLEAN' | 'DATE' | 'DOUBLE',
  orgHintKeys: ReadonlySet<string>,
): McpStarterFieldType {
  if (orgHintKeys.has(colKey)) {
    return 'org_hierarchy';
  }
  if (duckdbType === 'DOUBLE') return 'number';
  if (duckdbType === 'DATE') return 'date';
  if (duckdbType === 'BOOLEAN') return 'boolean';
  if (colKey.includes('date') || colKey.endsWith('_month')) return 'date';
  if (colKey.includes('dept') || colKey.includes('org_')) return 'org_hierarchy';
  if (colKey.endsWith('_user_id') || colKey === 'user_id' || colKey === 'assignee_id') return 'user';
  return 'string';
}

function synthesizeDataSourceForSlice(
  slice: NonNullable<ApiDomainExtension['slices']>[number],
  domainExtension: ApiDomainExtension,
  overrideDataSourceKey?: string,
): McpStarterDataSourceDescriptor {
  const permDsList = domainExtension.permissionsCatalog?.dataSources ?? [];
  const orgFieldKeys = new Set<string>();
  for (const ds of permDsList) {
    for (const f of ds.fields ?? []) {
      if (f.type === 'org_hierarchy') {
        orgFieldKeys.add(f.key);
      }
    }
  }
  const matchedPermDs =
    (overrideDataSourceKey ? permDsList.find((ds) => ds.key === overrideDataSourceKey) : undefined) ??
    permDsList.find((ds) => ds.sliceNames?.includes(slice.name)) ??
    permDsList.find((ds) => ds.targetKinds?.includes(slice.targetKind));
  const whitelist = (domainExtension.columnWhitelists ?? {})[slice.targetKind] ?? {};
  const fields: McpStarterFieldDescriptor[] = [];
  const seenCols = new Set<string>();

  for (const [aliasKey, spec] of Object.entries(whitelist)) {
    const colName = spec.col;
    if (colName === '_search_doc' || colName === 'is_synthetic' || seenCols.has(colName)) {
      continue;
    }
    seenCols.add(colName);
    const fieldType = inferFieldTypeFromDuckDb(colName, spec.duckdbType, orgFieldKeys);
    fields.push({
      key: colName,
      ...(aliasKey !== colName ? { aliases: [aliasKey] } : {}),
      label: { zh: colName, en: colName },
      type: fieldType,
    });
  }

  if (fields.length === 0) {
    fields.push({
      key: 'id',
      label: { zh: '记录标识', en: 'Record ID' },
      type: 'string',
    });
  }

  const dateField = fields.find((f) => f.type === 'date')?.key;
  const orgField = fields.find((f) => f.type === 'org_hierarchy')?.key;

  return {
    key: overrideDataSourceKey ?? slice.name,
    ...(overrideDataSourceKey
      ? { permissionDataSourceKey: overrideDataSourceKey }
      : matchedPermDs
        ? { permissionDataSourceKey: matchedPermDs.key }
        : {}),
    label: matchedPermDs?.label ?? { zh: slice.name, en: slice.name },
    description: matchedPermDs?.description ?? {
      zh: `切片数据源 ${slice.name}`,
      en: `Governed data source backed by slice ${slice.name}`,
    },
    primaryEntityType: slice.targetKind,
    sliceName: slice.name,
    targetKind: slice.targetKind,
    cerbosAction: slice.cerbosAction,
    ...(dateField ? { dateField } : {}),
    ...(orgField ? { orgField } : {}),
    fields,
  };
}

function synthesizeDataSourceCatalog(
  domainExtension: ApiDomainExtension,
): readonly McpStarterDataSourceDescriptor[] {
  return (domainExtension.slices ?? []).map((slice) => synthesizeDataSourceForSlice(slice, domainExtension));
}

function getEffectiveDataSourceCatalog(
  domainExtension: ApiDomainExtension,
): readonly McpStarterDataSourceDescriptor[] {
  if (domainExtension.dataSourceCatalog && domainExtension.dataSourceCatalog.length > 0) {
    return domainExtension.dataSourceCatalog;
  }
  return synthesizeDataSourceCatalog(domainExtension);
}

function readFieldRawValue(
  row: Record<string, unknown>,
  field: McpStarterFieldDescriptor,
): unknown {
  if (Object.hasOwn(row, field.key) && row[field.key] !== undefined && row[field.key] !== null) {
    return row[field.key];
  }
  for (const alias of field.aliases ?? []) {
    if (Object.hasOwn(row, alias) && row[alias] !== undefined && row[alias] !== null) {
      return row[alias];
    }
  }
  return row[field.key] ?? null;
}

function readRowOrgTokens(
  row: Record<string, unknown>,
  field: McpStarterFieldDescriptor,
  tree?: ArbitraryOrgTree,
): string[] {
  const pushUnique = (target: string[], raw: unknown): void => {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed && !target.includes(trimmed)) {
        target.push(trimmed);
      }
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (trimmed && !target.includes(trimmed)) {
            target.push(trimmed);
          }
        }
      }
    }
  };

  const parentTokens: string[] = [];
  pushUnique(parentTokens, row[field.key]);
  for (const alias of field.aliases ?? []) {
    pushUnique(parentTokens, row[alias]);
  }

  const parentKeySet = new Set<string>();
  const parentLowerSet = new Set<string>(parentTokens.map((t) => t.toLowerCase()));
  if (tree) {
    for (const pt of parentTokens) {
      for (const resolvedKey of resolveOrgTreeTokens(tree, pt)) {
        parentKeySet.add(resolvedKey);
        const node = tree.byKey.get(resolvedKey);
        if (node) {
          parentLowerSet.add(node.key.toLowerCase());
          for (const tok of node.tokens) {
            parentLowerSet.add(tok.toLowerCase());
          }
        }
      }
    }
  }

  const subTokens: string[] = [];
  if (field.orgSubNodeField) {
    const ignoredSubValues =
      field.orgSubNodeIgnoreValues && field.orgSubNodeIgnoreValues.length > 0
        ? new Set(field.orgSubNodeIgnoreValues.map((v) => v.trim().toLowerCase()).filter(Boolean))
        : null;
    const rawSub: string[] = [];
    pushUnique(rawSub, row[field.orgSubNodeField]);
    for (const tok of rawSub) {
      if (ignoredSubValues && ignoredSubValues.has(tok.toLowerCase())) continue;
      if (parentLowerSet.has(tok.toLowerCase())) continue;
      subTokens.push(tok);
    }
  }

  const pathSegments: string[] = [];
  let rawPathStr = '';
  if (field.orgPathField) {
    const rawPath = row[field.orgPathField];
    if (typeof rawPath === 'string' && rawPath.trim()) {
      rawPathStr = rawPath.trim();
      for (const seg of rawPathStr.split(/\/|::/).map((s) => s.trim()).filter(Boolean)) {
        pathSegments.push(seg);
      }
    } else if (Array.isArray(rawPath)) {
      for (const seg of rawPath) {
        if (typeof seg === 'string' && seg.trim()) {
          pathSegments.push(seg.trim());
        }
      }
      rawPathStr = pathSegments.join('/');
    }
  }

  // Leaf-most V3 org semantics: when an explicit org_unit_id or multi-segment path points to a
  // deeper sub-node (depth >= 3), emit that exact leaf node so exact(L2) never matches L3+ rows.
  const leafTokens: string[] = [];
  const rawOrgUnitId =
    typeof row.org_unit_id === 'string' && row.org_unit_id.trim() ? row.org_unit_id.trim() : '';
  if (rawOrgUnitId) {
    const unitKeys = tree ? resolveOrgTreeTokens(tree, rawOrgUnitId) : [];
    const unitMaxDepth = unitKeys.reduce(
      (max, k) => Math.max(max, tree?.byKey.get(k)?.depth ?? 0),
      0,
    );
    if (unitMaxDepth >= 3 || (unitMaxDepth >= 2 && subTokens.length === 0) || pathSegments.length >= 3) {
      pushUnique(leafTokens, rawOrgUnitId);
      if (rawPathStr) {
        pushUnique(leafTokens, rawPathStr);
      }
      return leafTokens;
    }
  }
  if (pathSegments.length >= 3) {
    const parentSeg = pathSegments[pathSegments.length - 2]!;
    const leafSeg = pathSegments[pathSegments.length - 1]!;
    pushUnique(leafTokens, `${parentSeg}::${leafSeg}`);
    if (rawPathStr) {
      pushUnique(leafTokens, rawPathStr);
    }
    if (tree) {
      const leafNodes = resolveOrgTreeTokens(tree, leafSeg)
        .map((k) => tree.byKey.get(k))
        .filter((n): n is NonNullable<typeof n> => Boolean(n));
      const parentSegKeys = new Set(resolveOrgTreeTokens(tree, parentSeg));
      const safeLeaf =
        leafNodes.length === 0 ||
        (leafNodes.length === 1 &&
          (!leafNodes[0]!.parentKey ||
            (parentSegKeys.size > 0 && parentSegKeys.has(leafNodes[0]!.parentKey))));
      if (safeLeaf) {
        pushUnique(leafTokens, leafSeg);
      }
    }
    return leafTokens;
  }

  // Leaf-most V3 org semantics: when a child sub-node or multi-segment path is present, emit
  // parent-qualified leaf tokens and omit parent-only L1 tokens so exact(L1) never matches L2 rows
  // and bare sub-node labels never collide across sibling business units.
  if (subTokens.length > 0) {
    const parentQualifiers = parentKeySet.size > 0 ? Array.from(parentKeySet) : parentTokens;
    for (const sub of subTokens) {
      if (sub.includes('::')) {
        pushUnique(leafTokens, sub);
      } else {
        for (const pq of parentQualifiers) {
          pushUnique(leafTokens, `${pq}::${sub}`);
        }
        if (tree) {
          const matchedNodes = resolveOrgTreeTokens(tree, sub)
            .map((k) => tree.byKey.get(k))
            .filter((n): n is NonNullable<typeof n> => Boolean(n));
          const safeBare =
            matchedNodes.length === 0 ||
            (parentKeySet.size > 0 &&
              matchedNodes.every((n) => Boolean(n.parentKey && parentKeySet.has(n.parentKey))));
          if (safeBare) {
            pushUnique(leafTokens, sub);
          }
        } else if (parentQualifiers.length === 0) {
          pushUnique(leafTokens, sub);
        }
      }
    }
    if (pathSegments.length >= 2 && rawPathStr) {
      pushUnique(leafTokens, rawPathStr);
    }
    return leafTokens;
  }

  if (pathSegments.length >= 2) {
    const parentSeg = pathSegments[pathSegments.length - 2]!;
    const leafSeg = pathSegments[pathSegments.length - 1]!;
    pushUnique(leafTokens, `${parentSeg}::${leafSeg}`);
    if (rawPathStr) {
      pushUnique(leafTokens, rawPathStr);
    }
    if (tree) {
      const leafNodes = resolveOrgTreeTokens(tree, leafSeg)
        .map((k) => tree.byKey.get(k))
        .filter((n): n is NonNullable<typeof n> => Boolean(n));
      const parentSegKeys = new Set(resolveOrgTreeTokens(tree, parentSeg));
      const safeLeaf =
        leafNodes.length === 0 ||
        (leafNodes.length === 1 &&
          (!leafNodes[0]!.parentKey ||
            (parentSegKeys.size > 0 && parentSegKeys.has(leafNodes[0]!.parentKey))));
      if (safeLeaf) {
        pushUnique(leafTokens, leafSeg);
      }
    }
    return leafTokens;
  }

  if (parentTokens.length > 0) {
    return parentTokens;
  }
  if (pathSegments.length === 1) {
    return [pathSegments[0]!];
  }
  return [];
}

function resolveOrgTreeTokens(tree: ArbitraryOrgTree, rawToken: string): string[] {
  const trimmed = rawToken.trim();
  if (!trimmed) return [];
  if (tree.byKey.has(trimmed)) {
    return [trimmed];
  }
  const byToken = tree.byToken.get(trimmed.toLowerCase());
  if (byToken && byToken.length > 0) {
    return byToken.map((n) => n.key);
  }
  const sep = trimmed.indexOf('::');
  if (sep > 0) {
    const head = trimmed.slice(0, sep).trim();
    const tail = trimmed.slice(sep + 2).trim();
    if (head && tail) {
      const headNodes = tree.byToken.get(head.toLowerCase()) ?? [];
      const headKeys = new Set(headNodes.map((n) => n.key));
      const tailNodes = tree.byToken.get(tail.toLowerCase()) ?? [];
      const scoped = tailNodes.filter((n) => n.parentKey && headKeys.has(n.parentKey));
      if (scoped.length > 0) {
        return scoped.map((n) => n.key);
      }
    }
  }
  return [];
}

function isOrgPathDescendant(candidateLower: string, targetLower: string): boolean {
  if (!candidateLower || !targetLower) return false;
  if (candidateLower === targetLower) return true;
  return (
    candidateLower.startsWith(`${targetLower}::`) ||
    candidateLower.startsWith(`${targetLower}/`) ||
    candidateLower.startsWith(`${targetLower}.`)
  );
}

function matchOrgTokensAgainstTargets(input: {
  readonly rowTokens: readonly string[];
  readonly targetTokens: readonly string[];
  readonly mode: 'exact' | 'self_and_descendants';
  readonly tree: ArbitraryOrgTree;
}): boolean {
  const { rowTokens, targetTokens, mode, tree } = input;
  if (rowTokens.length === 0 || targetTokens.length === 0) {
    return false;
  }

  const targetLowerSet = new Set(targetTokens.map((t) => t.trim().toLowerCase()).filter(Boolean));
  const targetKeys: string[] = [];
  for (const tok of targetTokens) {
    for (const key of resolveOrgTreeTokens(tree, tok)) {
      if (!targetKeys.includes(key)) {
        targetKeys.push(key);
      }
    }
  }

  if (mode === 'exact') {
    const targetKeySet = new Set(targetKeys);
    for (const rowTok of rowTokens) {
      const resolvedRowKeys = resolveOrgTreeTokens(tree, rowTok);
      if (resolvedRowKeys.length > 0 && targetKeySet.size > 0) {
        if (resolvedRowKeys.some((k) => targetKeySet.has(k))) {
          return true;
        }
      } else if (targetLowerSet.has(rowTok.trim().toLowerCase())) {
        return true;
      }
    }
    return false;
  }

  const expandedKeySet = new Set<string>(
    targetKeys.length > 0
      ? resolveNodeKeysByOrgTreeMode(tree, targetKeys, 'self_and_descendants').matchedKeys
      : [],
  );
  const expandedTokenLowerSet = new Set<string>(targetLowerSet);
  for (const key of expandedKeySet) {
    const node = tree.byKey.get(key);
    if (node) {
      expandedTokenLowerSet.add(node.key.toLowerCase());
      for (const tok of node.tokens) {
        expandedTokenLowerSet.add(tok.toLowerCase());
      }
    }
  }

  for (const rowTok of rowTokens) {
    const resolvedRowKeys = resolveOrgTreeTokens(tree, rowTok);
    if (resolvedRowKeys.length > 0 && expandedKeySet.size > 0) {
      if (resolvedRowKeys.some((k) => expandedKeySet.has(k))) {
        return true;
      }
    }
    const rowLower = rowTok.trim().toLowerCase();
    if (expandedTokenLowerSet.has(rowLower)) {
      return true;
    }
    for (const targetLower of expandedTokenLowerSet) {
      if (isOrgPathDescendant(rowLower, targetLower)) {
        return true;
      }
    }
  }

  return false;
}

function getEffectivePermissionsMap(
  runtime: StarterMcpRuntimeContext,
  principal: CerbosPrincipal,
): Readonly<Record<string, EffectiveDataSourcePermission>> | undefined {
  if (runtime.effectivePermissions?.dataSources) {
    return runtime.effectivePermissions.dataSources;
  }
  return extractPrincipalDataSourcePermissions(principal) ?? undefined;
}

function filterFieldsByColumnPermissions(
  fields: readonly McpStarterFieldDescriptor[],
  principal: CerbosPrincipal,
  dsPerm: EffectiveDataSourcePermission | undefined,
): readonly McpStarterFieldDescriptor[] {
  if (isAdminPrincipal(principal) || isGuestPrincipal(principal)) {
    return fields;
  }
  const fieldPerms = dsPerm?.fieldPermissions;
  if (!fieldPerms || fieldPerms.mode !== 'custom') {
    return fields;
  }
  const allowedLower = new Set(
    (fieldPerms.readableFields ?? []).map((f) => f.trim().toLowerCase()).filter(Boolean),
  );
  return fields.filter((field) => {
    if (allowedLower.has(field.key.toLowerCase())) {
      return true;
    }
    return (field.aliases ?? []).some((alias) => allowedLower.has(alias.toLowerCase()));
  });
}

interface AuthorizedDataSourceResult {
  readonly authorized: boolean;
  readonly reason?: string;
  readonly descriptor: McpStarterDataSourceDescriptor;
  readonly allowedFields: readonly McpStarterFieldDescriptor[];
  readonly rows: readonly Record<string, unknown>[];
  readonly principal: CerbosPrincipal | null;
  readonly dsPerm?: EffectiveDataSourcePermission;
}

async function resolveDataSourceAuthorization(
  ds: McpStarterDataSourceDescriptor,
  runtime: StarterMcpRuntimeContext,
  options: { readonly loadRows: boolean },
): Promise<AuthorizedDataSourceResult> {
  const permKey = ds.permissionDataSourceKey ?? ds.key;
  const dsPrincipal = await runtime.resolvePrincipalForDataSource(permKey);
  if (!dsPrincipal || !isPrincipalActive(dsPrincipal)) {
    return {
      authorized: false,
      reason: 'user_inactive',
      descriptor: ds,
      allowedFields: [],
      rows: [],
      principal: null,
    };
  }

  const isAdmin = isAdminPrincipal(dsPrincipal);
  const isGuest = isGuestPrincipal(dsPrincipal);
  const dsPerms = getEffectivePermissionsMap(runtime, dsPrincipal);
  const dsPerm = dsPerms?.[permKey];

  if (!isAdmin && !isGuest && dsPerms && Object.hasOwn(dsPerms, permKey)) {
    if (!dsPerm || dsPerm.allowed !== true || dsPerm.mode === 'denied') {
      return {
        authorized: false,
        reason: 'data_source_denied',
        descriptor: ds,
        allowedFields: [],
        rows: [],
        principal: dsPrincipal,
        dsPerm,
      };
    }
    if (
      Array.isArray(dsPerm.actions) &&
      dsPerm.actions.length > 0 &&
      !dsPerm.actions.includes('read')
    ) {
      return {
        authorized: false,
        reason: 'data_source_read_denied',
        descriptor: ds,
        allowedFields: [],
        rows: [],
        principal: dsPrincipal,
        dsPerm,
      };
    }
  }

  const hasCatalogDataSourceEntry = Boolean(
    runtime.domainExtension.permissionsCatalog?.dataSources?.some((item) => item.key === permKey),
  );
  if (runtime.cerbosService.mode === 'http' && hasCatalogDataSourceEntry) {
    const extReadCheck = await adaptCerbosServiceToPdp(
      runtime.cerbosService,
    ).checkDataSourceAction({
      principal: dsPrincipal,
      effectivePermissions: runtime.effectivePermissions,
      dataSourceKey: permKey,
      action: 'read',
      isAdmin,
    });
    if (!extReadCheck.allowed) {
      return {
        authorized: false,
        reason: 'data_source_read_denied',
        descriptor: ds,
        allowedFields: [],
        rows: [],
        principal: dsPrincipal,
        dsPerm,
      };
    }
  }

  if (
    ds.authorizeAccess &&
    !ds.authorizeAccess({
      principal: dsPrincipal,
      effectivePermissions: runtime.effectivePermissions,
    })
  ) {
    return {
      authorized: false,
      reason: 'data_source_denied',
      descriptor: ds,
      allowedFields: [],
      rows: [],
      principal: dsPrincipal,
      dsPerm,
    };
  }

  const slice = (runtime.domainExtension.slices ?? []).find((s) => s.name === ds.sliceName);
  const targetKind = ds.targetKind ?? slice?.targetKind;
  const cerbosAction = ds.cerbosAction ?? slice?.cerbosAction ?? 'view_detail';
  const hasLayer2Policy =
    targetKind !== undefined &&
    (Boolean(
      runtime.domainExtension.cerbos?.policies.some(
        (p) => p.resource === targetKind && p.layer === 'layer2_row',
      ),
    ) ||
      Boolean(
        runtime.domainExtension.permissionsCatalog?.dataSources?.some((d) =>
          d.targetKinds?.includes(targetKind),
        ),
      ));
  const isLayer1SummaryAction =
    cerbosAction === 'view_summary' ||
    cerbosAction === 'view_agg_cube' ||
    cerbosAction === 'view_calendar';
  const isLayer2 =
    slice?.layer === 'layer2_row' ||
    (!isLayer1SummaryAction &&
      hasLayer2Policy &&
      (slice?.layer !== 'layer1_summary' ||
        cerbosAction === 'view_detail' ||
        cerbosAction === 'drilldown_from_board'));

  let cerbosPlan:
    | Awaited<ReturnType<TwoLayerAuthorizer['evaluateDrilldownAuthz']>>['plan']
    | undefined = undefined;
  const domainColumnWhitelists = runtime.domainExtension.columnWhitelists ?? {};
  if (isLayer2 && targetKind !== undefined && Object.hasOwn(domainColumnWhitelists, targetKind)) {
    const authz = await runtime.authorizer.evaluateDrilldownAuthz(
      dsPrincipal,
      targetKind,
      domainColumnWhitelists,
      {
        isPublicDashboard: false,
        action: cerbosAction,
      },
    );
    if (!authz.allowed) {
      return {
        authorized: false,
        reason: authz.publicDrilldownBlocked ? 'public_drilldown_blocked' : 'policy_denied',
        descriptor: ds,
        allowedFields: [],
        rows: [],
        principal: dsPrincipal,
        dsPerm,
      };
    }
    cerbosPlan = authz.plan;
    const hasCatalogDataSource = Boolean(
      runtime.domainExtension.permissionsCatalog?.dataSources?.some((d) => d.key === permKey),
    );
    if (
      !isAdmin &&
      !isGuest &&
      hasActiveDataSourceExpressions(dsPerms, {
        activeDataSourceKey: permKey,
        catalog: runtime.domainExtension.permissionsCatalog,
        dataSourceCatalog: runtime.domainExtension.dataSourceCatalog,
        sliceName: ds.sliceName,
        targetKind,
        layer: 'layer2_row',
      }) &&
      !runtime.domainExtension.filterRowsByDataSourcePermissions &&
      !hasCatalogDataSource
    ) {
      return {
        authorized: false,
        reason: 'missing_expression_enforcer',
        descriptor: ds,
        allowedFields: [],
        rows: [],
        principal: dsPrincipal,
        dsPerm,
      };
    }
  } else {
    const check = await runtime.cerbosService.checkResources({
      principal: dsPrincipal,
      resource: {
        kind: slice?.cerbosResource ?? 'bi_dashboard',
        id: ds.key,
        attr: {
          menu_code: '*',
          is_public_dashboard: false,
          data_source: ds.key,
        },
      },
      actions: [cerbosAction],
    });
    if (check.actions[cerbosAction] !== 'EFFECT_ALLOW') {
      return {
        authorized: false,
        reason: 'policy_denied',
        descriptor: ds,
        allowedFields: [],
        rows: [],
        principal: dsPrincipal,
        dsPerm,
      };
    }
  }

  let allowedFields = filterFieldsByColumnPermissions(ds.fields, dsPrincipal, dsPerm);
  if (ds.filterAllowedFields) {
    allowedFields = ds.filterAllowedFields(allowedFields, {
      principal: dsPrincipal,
      effectivePermissions: runtime.effectivePermissions,
    });
  }
  if (allowedFields.length === 0) {
    return {
      authorized: false,
      reason: 'no_readable_fields',
      descriptor: ds,
      allowedFields: [],
      rows: [],
      principal: dsPrincipal,
      dsPerm,
    };
  }

  if (!options.loadRows) {
    return {
      authorized: true,
      descriptor: ds,
      allowedFields,
      rows: [],
      principal: dsPrincipal,
      dsPerm,
    };
  }

  let rawRows = await runtime.readAllSliceRows(ds.sliceName);
  if (rawRows.length === 0 && ds.fallbackSliceName) {
    rawRows = await runtime.readAllSliceRows(ds.fallbackSliceName);
  }

  let scoped = rawRows.filter((row) => {
    if (!matchesSyntheticScope(row, dsPrincipal)) {
      return false;
    }
    if (ds.rowPredicate && !ds.rowPredicate(row)) {
      return false;
    }
    return true;
  });

  if (isLayer2 && targetKind !== undefined && cerbosPlan !== undefined) {
    scoped = filterRowsByCerbosPlan(
      cerbosPlan,
      targetKind,
      domainColumnWhitelists,
      scoped,
      { maxDepth: 32, maxNodes: 512 },
    );
    if (!isAdmin && !isGuest && dsPerms) {
      if (runtime.domainExtension.filterRowsByDataSourcePermissions) {
        scoped = [
          ...runtime.domainExtension.filterRowsByDataSourcePermissions({
            targetKind,
            sliceName: ds.sliceName,
            activeDataSourceKey: permKey,
            principal: dsPrincipal,
            dataSourcePermissions: dsPerms,
            rows: scoped,
          }),
        ];
      } else if (
        runtime.domainExtension.permissionsCatalog?.dataSources?.some((d) => d.key === permKey)
      ) {
        scoped = [
          ...filterRowsWithGenericDataSourcePermissions({
            catalog: runtime.domainExtension.permissionsCatalog,
            columnWhitelists: domainColumnWhitelists,
            dataSourceCatalog: runtime.domainExtension.dataSourceCatalog,
            targetKind,
            sliceName: ds.sliceName,
            layer: 'layer2_row',
            activeDataSourceKey: permKey,
            principal: dsPrincipal,
            dataSourcePermissions: dsPerms,
            rows: scoped,
          }),
        ];
      } else if (
        dsPerm &&
        dsPerm.mode !== 'all' &&
        !dsPerm.allowedValues.includes('*')
      ) {
        const orgFieldDesc = ds.fields.find((f) => f.key === ds.orgField || f.type === 'org_hierarchy');
        if (orgFieldDesc) {
          const tree = buildArbitraryOrgTree({
            orgStore: runtime.orgStore,
            catalog: runtime.domainExtension.permissionsCatalog,
          });
          scoped = scoped.filter((row) =>
            matchOrgTokensAgainstTargets({
              rowTokens: readRowOrgTokens(row, orgFieldDesc, tree),
              targetTokens: dsPerm.allowedValues,
              mode: 'self_and_descendants',
              tree,
            }),
          );
        } else {
          scoped = [];
        }
      }
    }
  } else if (!isAdmin && !isGuest) {
    const orgFieldDesc = ds.fields.find((f) => f.key === ds.orgField || f.type === 'org_hierarchy');
    const tree = buildArbitraryOrgTree({
      orgStore: runtime.orgStore,
      catalog: runtime.domainExtension.permissionsCatalog,
    });
    const allowedAggDepts = Array.isArray(dsPrincipal.attr.allowed_agg_dept_ids)
      ? dsPrincipal.attr.allowed_agg_dept_ids
      : [];
    if (!allowedAggDepts.includes('*')) {
      if (orgFieldDesc) {
        scoped = scoped.filter((row) =>
          matchOrgTokensAgainstTargets({
            rowTokens: readRowOrgTokens(row, orgFieldDesc, tree),
            targetTokens: allowedAggDepts,
            mode: 'self_and_descendants',
            tree,
          }),
        );
      } else {
        scoped = [];
      }
    }
    if (dsPerm && dsPerm.mode !== 'all' && !dsPerm.allowedValues.includes('*')) {
      if (runtime.domainExtension.filterRowsByDataSourcePermissions && targetKind && dsPerms) {
        scoped = [
          ...runtime.domainExtension.filterRowsByDataSourcePermissions({
            targetKind,
            sliceName: ds.sliceName,
            activeDataSourceKey: permKey,
            principal: dsPrincipal,
            dataSourcePermissions: dsPerms,
            rows: scoped,
          }),
        ];
      } else if (
        dsPerms &&
        runtime.domainExtension.permissionsCatalog?.dataSources?.some((d) => d.key === permKey)
      ) {
        scoped = [
          ...filterRowsWithGenericDataSourcePermissions({
            catalog: runtime.domainExtension.permissionsCatalog,
            columnWhitelists: domainColumnWhitelists,
            dataSourceCatalog: runtime.domainExtension.dataSourceCatalog,
            targetKind: targetKind ?? ds.key,
            sliceName: ds.sliceName,
            layer: 'layer1_summary',
            activeDataSourceKey: permKey,
            principal: dsPrincipal,
            dataSourcePermissions: dsPerms,
            rows: scoped,
          }),
        ];
      } else if (orgFieldDesc) {
        scoped = scoped.filter((row) =>
          matchOrgTokensAgainstTargets({
            rowTokens: readRowOrgTokens(row, orgFieldDesc, tree),
            targetTokens: dsPerm.allowedValues,
            mode: 'self_and_descendants',
            tree,
          }),
        );
      } else {
        scoped = [];
      }
    }
    const globalVar = runtime.effectivePermissions?.variables;
    if (
      globalVar &&
      !globalVar.allowUnfilteredAll &&
      !globalVar.allowedValues.includes('*')
    ) {
      if (orgFieldDesc) {
        scoped = scoped.filter((row) =>
          matchOrgTokensAgainstTargets({
            rowTokens: readRowOrgTokens(row, orgFieldDesc, tree),
            targetTokens: globalVar.allowedValues,
            mode: 'self_and_descendants',
            tree,
          }),
        );
      } else {
        scoped = [];
      }
    }
  }

  if (ds.filterRowsByPrincipal) {
    scoped = [
      ...ds.filterRowsByPrincipal(scoped, {
        principal: dsPrincipal,
        effectivePermissions: runtime.effectivePermissions,
      }),
    ];
  }

  return {
    authorized: true,
    descriptor: ds,
    allowedFields,
    rows: scoped,
    principal: dsPrincipal,
    dsPerm,
  };
}

function resolveAuthorizedPages(runtime: StarterMcpRuntimeContext): readonly {
  readonly id: string;
  readonly label: { readonly zh: string; readonly en: string };
  readonly group: string;
  readonly variableKeys: readonly string[];
}[] {
  const principal = runtime.basePrincipal;
  if (!isPrincipalActive(principal)) {
    return [];
  }
  const catalogPages = runtime.domainExtension.permissionsCatalog?.pages ?? [];
  const providerPages = runtime.domainExtension.dashboardProviders ?? [];
  const allPagesMap = new Map<
    string,
    {
      readonly id: string;
      readonly label: { readonly zh: string; readonly en: string };
      readonly group: string;
      readonly variableKeys: readonly string[];
    }
  >();

  for (const page of catalogPages) {
    allPagesMap.set(page.id, {
      id: page.id,
      label: page.label,
      group: page.group,
      variableKeys: page.variableKeys ?? [],
    });
  }
  for (const provider of providerPages) {
    if (!allPagesMap.has(provider.pageId)) {
      allPagesMap.set(provider.pageId, {
        id: provider.pageId,
        label: provider.title,
        group: 'overview',
        variableKeys: [],
      });
    }
  }

  const allPages = Array.from(allPagesMap.values());
  if (isAdminPrincipal(principal) || isGuestPrincipal(principal)) {
    return allPages;
  }

  if (runtime.effectivePermissions) {
    const allowedSet = new Set(runtime.effectivePermissions.allowedPages);
    return allPages.filter((p) => allowedSet.has(p.id));
  }

  const allowedMenus = Array.isArray(principal.attr.allowed_menus)
    ? principal.attr.allowed_menus
    : [];
  if (allowedMenus.includes('*')) {
    return allPages;
  }
  const menuSet = new Set(allowedMenus);
  return allPages.filter((p) => menuSet.has(p.id));
}

function isPageAuthorized(pageId: string, runtime: StarterMcpRuntimeContext): boolean {
  const principal = runtime.basePrincipal;
  if (!isPrincipalActive(principal)) {
    return false;
  }
  const authorizedPages = resolveAuthorizedPages(runtime);
  if (authorizedPages.some((p) => p.id === pageId)) {
    return true;
  }
  if (isAdminPrincipal(principal) || isGuestPrincipal(principal)) {
    const hasProvider = Boolean(
      runtime.domainExtension.dashboardProviders?.some((p) => p.pageId === pageId),
    );
    return hasProvider;
  }
  if (runtime.effectivePermissions) {
    return runtime.effectivePermissions.allowedPages.includes(pageId);
  }
  const allowedMenus = Array.isArray(principal.attr.allowed_menus)
    ? principal.attr.allowed_menus
    : [];
  return allowedMenus.includes('*') || allowedMenus.includes(pageId);
}

function isViewAuthorizedByDataSourcePerm(
  viewId: string,
  principal: CerbosPrincipal,
  dsPerm: EffectiveDataSourcePermission | undefined,
): boolean {
  if (isAdminPrincipal(principal) || isGuestPrincipal(principal)) {
    return true;
  }
  const viewPerms = dsPerm?.viewPermissions;
  if (!viewPerms || viewPerms.mode !== 'custom') {
    return true;
  }
  return (viewPerms.allowedViewIds ?? []).includes(viewId);
}

interface NormalizedFilter {
  readonly field: McpStarterFieldDescriptor;
  readonly operator: string;
  readonly values: readonly unknown[];
  readonly mode?: 'exact' | 'self_and_descendants';
}

function parseAndValidateFilters(
  rawFilters: unknown,
  allowedFieldMap: ReadonlyMap<string, McpStarterFieldDescriptor>,
): readonly NormalizedFilter[] {
  if (rawFilters === undefined) {
    return [];
  }
  if (!Array.isArray(rawFilters)) {
    throw new McpToolInputError('filters must be an array');
  }
  if (rawFilters.length > STARTER_MAX_FILTERS) {
    throw new McpToolInputError(`filters cannot exceed ${STARTER_MAX_FILTERS} entries`);
  }

  const out: NormalizedFilter[] = [];
  for (let i = 0; i < rawFilters.length; i += 1) {
    const raw = rawFilters[i];
    if (!isPlainObject(raw)) {
      throw new McpToolInputError(`filters[${i}] must be a plain object`);
    }
    if (!isNonEmptyString(raw.field)) {
      throw new McpToolInputError(`filters[${i}].field must be a non-empty string`);
    }
    const fieldName = raw.field.trim();
    const fieldDesc = allowedFieldMap.get(fieldName);
    if (!fieldDesc) {
      throw new McpToolInputError(
        `Unknown or unauthorized filter field "${fieldName}"`,
        'INVALID_FIELD',
      );
    }
    if (!isFieldFilterable(fieldDesc)) {
      throw new McpToolInputError(`Field "${fieldName}" is not filterable`, 'INVALID_FIELD');
    }
    if (!isNonEmptyString(raw.operator)) {
      throw new McpToolInputError(`filters[${i}].operator must be a non-empty string`);
    }
    const operator = raw.operator.trim();
    const supportedOps = getSupportedOperators(fieldDesc);
    if (!supportedOps.includes(operator)) {
      throw new McpToolInputError(
        `Operator "${operator}" is not allowed for field "${fieldName}" (type "${fieldDesc.type}")`,
        'INVALID_OPERATOR',
      );
    }

    if (operator === 'visitor_org' || operator === 'org_matches_user') {
      const rawMode =
        raw.mode ??
        (typeof raw.value === 'string' ? raw.value : undefined) ??
        (Array.isArray(raw.values) && typeof raw.values[0] === 'string'
          ? raw.values[0]
          : undefined) ??
        'self_and_descendants';
      if (rawMode !== 'exact' && rawMode !== 'self_and_descendants') {
        throw new McpToolInputError(
          `filters[${i}] org match mode must be "exact" or "self_and_descendants"`,
          'INVALID_OPERATOR',
        );
      }
      out.push({ field: fieldDesc, operator, values: [], mode: rawMode });
      continue;
    }

    const values: unknown[] = Array.isArray(raw.values)
      ? raw.values
      : raw.value !== undefined
        ? Array.isArray(raw.value)
          ? raw.value
          : [raw.value]
        : [];

    if (operator === 'between') {
      if (values.length !== 2 || values[0] === null || values[0] === undefined || values[1] === null || values[1] === undefined) {
        throw new McpToolInputError(
          `filters[${i}] operator "between" requires exactly 2 non-null values`,
        );
      }
    } else if (
      operator === 'in' ||
      operator === 'not_in' ||
      operator === 'org_exact' ||
      operator === 'org_subtree' ||
      operator === 'org_self_and_descendants'
    ) {
      if (values.length === 0) {
        throw new McpToolInputError(`filters[${i}] operator "${operator}" requires non-empty values`);
      }
    } else if (values.length !== 1) {
      throw new McpToolInputError(`filters[${i}] operator "${operator}" requires a single value`);
    }

    out.push({ field: fieldDesc, operator, values });
  }

  return out;
}

function toFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toComparableDate(raw: unknown): string | null {
  if (raw instanceof Date) {
    return raw.toISOString().slice(0, 10);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function compareScalar(
  left: unknown,
  right: unknown,
  fieldType: McpStarterFieldType,
): number | null {
  if (fieldType === 'number' || fieldType === 'currency') {
    const a = toFiniteNumber(left);
    const b = toFiniteNumber(right);
    if (a === null || b === null) return null;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (fieldType === 'date') {
    const a = toComparableDate(left);
    const b = toComparableDate(right);
    if (a === null || b === null) return null;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (fieldType === 'boolean') {
    const toBool = (v: unknown): boolean | null => {
      if (typeof v === 'boolean') return v;
      if (v === 'true') return true;
      if (v === 'false') return false;
      return null;
    };
    const a = toBool(left);
    const b = toBool(right);
    if (a === null || b === null) return null;
    return a === b ? 0 : a ? 1 : -1;
  }
  if (left === null || left === undefined || right === null || right === undefined) {
    return null;
  }
  const aStr = String(left).trim();
  const bStr = String(right).trim();
  return aStr < bStr ? -1 : aStr > bStr ? 1 : 0;
}

function matchesScalarEquality(
  rawCell: unknown,
  target: unknown,
  fieldType: McpStarterFieldType,
): boolean {
  if (Array.isArray(rawCell)) {
    return rawCell.some((item) => matchesScalarEquality(item, target, fieldType));
  }
  if (fieldType === 'number' || fieldType === 'currency') {
    const a = toFiniteNumber(rawCell);
    const b = toFiniteNumber(target);
    return a !== null && b !== null && a === b;
  }
  if (fieldType === 'boolean') {
    const norm = (v: unknown): boolean | null => {
      if (typeof v === 'boolean') return v;
      if (v === 'true') return true;
      if (v === 'false') return false;
      return null;
    };
    const a = norm(rawCell);
    const b = norm(target);
    return a !== null && b !== null && a === b;
  }
  if (rawCell === null || rawCell === undefined || target === null || target === undefined) {
    return false;
  }
  return String(rawCell).trim() === String(target).trim();
}

interface CallerOrgContext {
  readonly tree: ArbitraryOrgTree;
  readonly selfKeys: readonly string[];
  readonly onSyntheticRoot: boolean;
  readonly isAdmin: boolean;
}

function buildCallerOrgContext(runtime: StarterMcpRuntimeContext): CallerOrgContext {
  const graph = buildUserOrgGraph(runtime.session.user, runtime.orgStore);
  const tree = buildArbitraryOrgTree({
    graph,
    orgStore: runtime.orgStore,
    catalog: runtime.domainExtension.permissionsCatalog,
  });
  const resolved = resolveUserOrgSelfNodes(tree, runtime.session.user, graph);
  return {
    tree,
    selfKeys: resolved.selfKeys,
    onSyntheticRoot: resolved.onSyntheticRoot,
    isAdmin: isAdminPrincipal(runtime.basePrincipal),
  };
}

function applyNormalizedFilters(
  rows: readonly Record<string, unknown>[],
  filters: readonly NormalizedFilter[],
  orgCtx: CallerOrgContext,
): Record<string, unknown>[] {
  if (filters.length === 0) {
    return [...rows];
  }

  return rows.filter((row) => {
    for (const filter of filters) {
      const { field, operator, values, mode } = filter;
      if (operator === 'visitor_org' || operator === 'org_matches_user') {
        const matchMode = mode ?? 'self_and_descendants';
        if (orgCtx.selfKeys.length === 0) {
          if (orgCtx.onSyntheticRoot && orgCtx.isAdmin) {
            continue;
          }
          return false;
        }
        const rowTokens = readRowOrgTokens(row, field, orgCtx.tree);
        if (
          !matchOrgTokensAgainstTargets({
            rowTokens,
            targetTokens: orgCtx.selfKeys,
            mode: matchMode,
            tree: orgCtx.tree,
          })
        ) {
          return false;
        }
        continue;
      }

      if (operator === 'org_exact') {
        const targets = values.map((v) => String(v));
        const rowTokens = readRowOrgTokens(row, field, orgCtx.tree);
        if (
          !matchOrgTokensAgainstTargets({
            rowTokens,
            targetTokens: targets,
            mode: 'exact',
            tree: orgCtx.tree,
          })
        ) {
          return false;
        }
        continue;
      }

      if (operator === 'org_subtree' || operator === 'org_self_and_descendants') {
        const targets = values.map((v) => String(v));
        const rowTokens = readRowOrgTokens(row, field, orgCtx.tree);
        if (
          !matchOrgTokensAgainstTargets({
            rowTokens,
            targetTokens: targets,
            mode: 'self_and_descendants',
            tree: orgCtx.tree,
          })
        ) {
          return false;
        }
        continue;
      }

      const cell = readFieldRawValue(row, field);
      if (operator === 'eq') {
        if (field.type === 'org_hierarchy') {
          const rowTokens = readRowOrgTokens(row, field, orgCtx.tree);
          if (
            !matchOrgTokensAgainstTargets({
              rowTokens,
              targetTokens: [String(values[0])],
              mode: 'exact',
              tree: orgCtx.tree,
            })
          ) {
            return false;
          }
        } else if (!matchesScalarEquality(cell, values[0], field.type)) {
          return false;
        }
        continue;
      }

      if (operator === 'neq') {
        if (field.type === 'org_hierarchy') {
          const rowTokens = readRowOrgTokens(row, field, orgCtx.tree);
          if (
            matchOrgTokensAgainstTargets({
              rowTokens,
              targetTokens: [String(values[0])],
              mode: 'exact',
              tree: orgCtx.tree,
            })
          ) {
            return false;
          }
        } else if (matchesScalarEquality(cell, values[0], field.type)) {
          return false;
        }
        continue;
      }

      if (operator === 'in') {
        if (field.type === 'org_hierarchy') {
          const rowTokens = readRowOrgTokens(row, field, orgCtx.tree);
          if (
            !matchOrgTokensAgainstTargets({
              rowTokens,
              targetTokens: values.map((v) => String(v)),
              mode: 'exact',
              tree: orgCtx.tree,
            })
          ) {
            return false;
          }
        } else if (!values.some((v) => matchesScalarEquality(cell, v, field.type))) {
          return false;
        }
        continue;
      }

      if (operator === 'not_in') {
        if (field.type === 'org_hierarchy') {
          const rowTokens = readRowOrgTokens(row, field, orgCtx.tree);
          if (
            matchOrgTokensAgainstTargets({
              rowTokens,
              targetTokens: values.map((v) => String(v)),
              mode: 'exact',
              tree: orgCtx.tree,
            })
          ) {
            return false;
          }
        } else if (values.some((v) => matchesScalarEquality(cell, v, field.type))) {
          return false;
        }
        continue;
      }

      if (operator === 'contains') {
        const needle = String(values[0] ?? '').trim().toLowerCase();
        if (!needle) continue;
        const haystack =
          cell === null || cell === undefined
            ? ''
            : Array.isArray(cell)
              ? cell.map((v) => String(v)).join(' ').toLowerCase()
              : String(cell).toLowerCase();
        if (!haystack.includes(needle)) {
          return false;
        }
        continue;
      }

      if (operator === 'gt' || operator === 'gte' || operator === 'lt' || operator === 'lte') {
        const cmp = compareScalar(cell, values[0], field.type);
        if (cmp === null) return false;
        if (operator === 'gt' && !(cmp > 0)) return false;
        if (operator === 'gte' && !(cmp >= 0)) return false;
        if (operator === 'lt' && !(cmp < 0)) return false;
        if (operator === 'lte' && !(cmp <= 0)) return false;
        continue;
      }

      if (operator === 'between') {
        const cmpLow = compareScalar(cell, values[0], field.type);
        const cmpHigh = compareScalar(cell, values[1], field.type);
        if (cmpLow === null || cmpHigh === null || cmpLow < 0 || cmpHigh > 0) {
          return false;
        }
        continue;
      }

      return false;
    }
    return true;
  });
}

function parseAndValidateSort(
  rawSort: unknown,
  allowedFieldMap: ReadonlyMap<string, McpStarterFieldDescriptor>,
  defaultSort?: { readonly field: string; readonly direction: 'asc' | 'desc' },
): readonly { readonly field: McpStarterFieldDescriptor; readonly direction: 'asc' | 'desc' }[] {
  if (rawSort === undefined) {
    if (defaultSort) {
      const defField = allowedFieldMap.get(defaultSort.field);
      if (defField && isFieldSortable(defField)) {
        return [{ field: defField, direction: defaultSort.direction }];
      }
    }
    return [];
  }
  if (!Array.isArray(rawSort)) {
    throw new McpToolInputError('sort must be an array');
  }
  if (rawSort.length > 5) {
    throw new McpToolInputError('sort cannot exceed 5 items');
  }

  return rawSort.map((entry, idx) => {
    if (!isPlainObject(entry) || !isNonEmptyString(entry.field)) {
      throw new McpToolInputError(`sort[${idx}].field must be a non-empty string`);
    }
    const fieldName = entry.field.trim();
    const fieldDesc = allowedFieldMap.get(fieldName);
    if (!fieldDesc) {
      throw new McpToolInputError(
        `Unknown or unauthorized sort field "${fieldName}"`,
        'INVALID_FIELD',
      );
    }
    if (!isFieldSortable(fieldDesc)) {
      throw new McpToolInputError(`Field "${fieldName}" is not sortable`, 'INVALID_FIELD');
    }
    const direction = entry.direction ?? 'asc';
    if (direction !== 'asc' && direction !== 'desc') {
      throw new McpToolInputError(`sort[${idx}].direction must be "asc" or "desc"`);
    }
    return { field: fieldDesc, direction };
  });
}

function sortRows(
  rows: Record<string, unknown>[],
  sortSpecs: readonly { readonly field: McpStarterFieldDescriptor; readonly direction: 'asc' | 'desc' }[],
): Record<string, unknown>[] {
  if (sortSpecs.length === 0) {
    return rows;
  }
  return [...rows].sort((a, b) => {
    for (const spec of sortSpecs) {
      const av = readFieldRawValue(a, spec.field);
      const bv = readFieldRawValue(b, spec.field);
      const aMissing = av === null || av === undefined || av === '';
      const bMissing = bv === null || bv === undefined || bv === '';
      if (aMissing && bMissing) continue;
      if (aMissing) return 1;
      if (bMissing) return -1;
      const cmp = compareScalar(av, bv, spec.field.type);
      if (cmp !== null && cmp !== 0) {
        return spec.direction === 'desc' ? -cmp : cmp;
      }
    }
    return 0;
  });
}

function parseAndValidateColumns(
  rawColumns: unknown,
  allowedFields: readonly McpStarterFieldDescriptor[],
  defaultColumns?: readonly string[],
): readonly McpStarterFieldDescriptor[] {
  const allowedFieldMap = new Map(allowedFields.map((f) => [f.key, f]));
  if (rawColumns === undefined) {
    if (defaultColumns && defaultColumns.length > 0) {
      const selected = defaultColumns
        .map((c) => allowedFieldMap.get(c))
        .filter((f): f is McpStarterFieldDescriptor => Boolean(f));
      if (selected.length > 0) {
        return selected;
      }
    }
    return allowedFields;
  }
  if (!Array.isArray(rawColumns) || rawColumns.length === 0) {
    throw new McpToolInputError('columns must be a non-empty array of field names');
  }
  const seen = new Set<string>();
  const out: McpStarterFieldDescriptor[] = [];
  for (const col of rawColumns) {
    if (!isNonEmptyString(col)) {
      throw new McpToolInputError('columns entries must be non-empty strings');
    }
    const key = col.trim();
    const desc = allowedFieldMap.get(key);
    if (!desc) {
      throw new McpToolInputError(
        `Unknown or unauthorized column "${key}"`,
        'INVALID_FIELD',
      );
    }
    if (!seen.has(desc.key)) {
      seen.add(desc.key);
      out.push(desc);
    }
  }
  return out;
}

function projectRow(
  row: Record<string, unknown>,
  columns: readonly McpStarterFieldDescriptor[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const col of columns) {
    out[col.key] = readFieldRawValue(row, col);
  }
  return out;
}

function resolvePagination(
  rawLimit: unknown,
  rawOffset: unknown,
  serverMaxRows: number,
  defaultLimit = STARTER_DEFAULT_LIMIT,
): {
  readonly limit: number;
  readonly offset: number;
  readonly requestedLimit: number;
  readonly limitCapped: boolean;
} {
  const hardMax = Math.max(1, Math.min(STARTER_HARD_MAX_LIMIT, Math.floor(serverMaxRows)));
  let requestedLimit = defaultLimit;
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit) || !Number.isInteger(rawLimit) || rawLimit < 1) {
      throw new McpToolInputError('limit must be a positive integer');
    }
    requestedLimit = rawLimit;
  }
  let offset = 0;
  if (rawOffset !== undefined) {
    if (typeof rawOffset !== 'number' || !Number.isFinite(rawOffset) || !Number.isInteger(rawOffset) || rawOffset < 0) {
      throw new McpToolInputError('offset must be a non-negative integer');
    }
    offset = rawOffset;
  }
  const limit = Math.min(requestedLimit, hardMax);
  return {
    limit,
    offset,
    requestedLimit,
    limitCapped: requestedLimit > hardMax,
  };
}

type AggregationOp = 'count' | 'sum' | 'avg' | 'min' | 'max' | 'count_distinct';

interface NormalizedAggMetric {
  readonly op: AggregationOp;
  readonly field?: McpStarterFieldDescriptor;
  readonly alias: string;
}

const VALID_AGG_OPS = new Set<string>(['count', 'sum', 'avg', 'min', 'max', 'count_distinct']);
const RESERVED_METRIC_ALIASES = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  '_comparison',
]);

function parseAndValidateAggMetrics(
  rawMetrics: unknown,
  allowedFieldMap: ReadonlyMap<string, McpStarterFieldDescriptor>,
  groupKeySet?: ReadonlySet<string>,
): readonly NormalizedAggMetric[] {
  if (!Array.isArray(rawMetrics) || rawMetrics.length === 0) {
    throw new McpToolInputError('metrics must be a non-empty array');
  }
  if (rawMetrics.length > STARTER_MAX_METRICS) {
    throw new McpToolInputError(`metrics cannot exceed ${STARTER_MAX_METRICS} items`);
  }

  const seenAliases = new Set<string>();
  return rawMetrics.map((raw, idx): NormalizedAggMetric => {
    if (!isPlainObject(raw) || !isNonEmptyString(raw.op)) {
      throw new McpToolInputError(`metrics[${idx}].op must be a non-empty string`);
    }
    const op = raw.op.trim();
    if (!VALID_AGG_OPS.has(op)) {
      throw new McpToolInputError(`Unsupported aggregation operator "${op}"`, 'INVALID_OPERATOR');
    }
    const typedOp = op as AggregationOp;
    let fieldDesc: McpStarterFieldDescriptor | undefined;
    if (raw.field !== undefined) {
      if (!isNonEmptyString(raw.field)) {
        throw new McpToolInputError(`metrics[${idx}].field must be a non-empty string`);
      }
      const fieldKey = raw.field.trim();
      fieldDesc = allowedFieldMap.get(fieldKey);
      if (!fieldDesc) {
        throw new McpToolInputError(
          `Unknown or unauthorized metric field "${fieldKey}"`,
          'INVALID_FIELD',
        );
      }
    }
    if (typedOp !== 'count' && !fieldDesc) {
      throw new McpToolInputError(`metrics[${idx}] operator "${typedOp}" requires a field`);
    }
    if (
      (typedOp === 'sum' || typedOp === 'avg' || typedOp === 'min' || typedOp === 'max') &&
      fieldDesc &&
      !isFieldAggregatable(fieldDesc) &&
      fieldDesc.type !== 'date'
    ) {
      throw new McpToolInputError(
        `Field "${fieldDesc.key}" (type "${fieldDesc.type}") does not support "${typedOp}" aggregation`,
        'INVALID_OPERATOR',
      );
    }
    if ((typedOp === 'sum' || typedOp === 'avg') && fieldDesc && fieldDesc.type === 'date') {
      throw new McpToolInputError(
        `Field "${fieldDesc.key}" (type "date") does not support "${typedOp}" aggregation`,
        'INVALID_OPERATOR',
      );
    }

    const defaultAlias = fieldDesc ? `${typedOp}_${fieldDesc.key}` : typedOp;
    const alias = isNonEmptyString(raw.alias) ? raw.alias.trim() : defaultAlias;
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(alias)) {
      throw new McpToolInputError(`Invalid metric alias "${alias}"`);
    }
    if (RESERVED_METRIC_ALIASES.has(alias) || groupKeySet?.has(alias)) {
      throw new McpToolInputError(
        `Metric alias "${alias}" conflicts with a reserved key or groupBy dimension`,
      );
    }
    if (seenAliases.has(alias)) {
      throw new McpToolInputError(`Duplicate metric alias "${alias}"`);
    }
    seenAliases.add(alias);
    return { op: typedOp, ...(fieldDesc ? { field: fieldDesc } : {}), alias };
  });
}

function computeMetricValue(
  rows: readonly Record<string, unknown>[],
  metric: NormalizedAggMetric,
): number | string | null {
  if (metric.op === 'count') {
    if (!metric.field) {
      return rows.length;
    }
    let count = 0;
    for (const row of rows) {
      const val = readFieldRawValue(row, metric.field);
      if (val !== null && val !== undefined && val !== '') {
        count += 1;
      }
    }
    return count;
  }

  const field = metric.field!;
  if (metric.op === 'count_distinct') {
    const distinct = new Set<string>();
    for (const row of rows) {
      const val = readFieldRawValue(row, field);
      if (val !== null && val !== undefined && val !== '') {
        distinct.add(String(val).trim());
      }
    }
    return distinct.size;
  }

  if (field.type === 'date' && (metric.op === 'min' || metric.op === 'max')) {
    const dates: string[] = [];
    for (const row of rows) {
      const d = toComparableDate(readFieldRawValue(row, field));
      if (d !== null) dates.push(d);
    }
    if (dates.length === 0) return null;
    dates.sort();
    return metric.op === 'min' ? dates[0]! : dates[dates.length - 1]!;
  }

  const nums: number[] = [];
  for (const row of rows) {
    const num = toFiniteNumber(readFieldRawValue(row, field));
    if (num !== null) {
      nums.push(num);
    }
  }
  if (nums.length === 0) {
    return metric.op === 'sum' ? 0 : null;
  }
  if (metric.op === 'sum') {
    return round2(nums.reduce((acc, v) => acc + v, 0));
  }
  if (metric.op === 'avg') {
    return round2(nums.reduce((acc, v) => acc + v, 0) / nums.length);
  }
  if (metric.op === 'min') {
    return round2(Math.min(...nums));
  }
  return round2(Math.max(...nums));
}

function matchesDatePeriod(
  rawDate: unknown,
  period: { readonly start: string; readonly end: string },
): boolean {
  const dateStr = toComparableDate(rawDate);
  if (!dateStr) return false;
  const start = period.start.trim();
  const end = period.end.trim();
  const norm =
    start.length === 7 && end.length === 7 && dateStr.length >= 7
      ? dateStr.slice(0, 7)
      : dateStr;
  return norm >= start && norm <= end;
}

export interface EvaluateStarterFunnelInput {
  readonly rows: readonly Record<string, unknown>[];
  readonly stageField: McpStarterFieldDescriptor;
  readonly stages: readonly string[];
  readonly conversionMode: 'cumulative' | 'independent';
  readonly valueAggregation: 'count' | 'sum' | 'avg';
  readonly valueField?: McpStarterFieldDescriptor;
  readonly entityKeyField?: McpStarterFieldDescriptor;
  readonly segmentBy?: McpStarterFieldDescriptor;
}

export interface StarterFunnelStageSummary {
  readonly stage: string;
  readonly order: number;
  readonly count: number;
  readonly value: number;
  readonly stepConversionCountPct: number | null;
  readonly overallConversionCountPct: number | null;
  readonly stepConversionValuePct: number | null;
  readonly overallConversionValuePct: number | null;
  readonly dropOffCount: number;
  readonly dropOffValue: number;
}

export interface StarterFunnelSegmentSummary {
  readonly segment: string;
  readonly stages: readonly {
    readonly stage: string;
    readonly count: number;
    readonly value: number;
    readonly overallConversionCountPct: number | null;
  }[];
  readonly overallCountConversionPct: number | null;
  readonly overallValueConversionPct: number | null;
}

export interface StarterFunnelResult {
  readonly stages: readonly StarterFunnelStageSummary[];
  readonly summary: {
    readonly topStageCount: number;
    readonly finalStageCount: number;
    readonly topStageValue: number;
    readonly finalStageValue: number;
    readonly overallCountConversionPct: number | null;
    readonly overallValueConversionPct: number | null;
    readonly bottleneckStage: string | null;
    readonly bottleneckStepConversionPct: number | null;
  };
  readonly segments?: readonly StarterFunnelSegmentSummary[];
  readonly segmentsTruncated?: boolean;
}

function computeFunnelStageEntries(
  rows: readonly Record<string, unknown>[],
  valueAggregation: 'count' | 'sum' | 'avg',
  valueField?: McpStarterFieldDescriptor,
  entityKeyField?: McpStarterFieldDescriptor,
): { readonly count: number; readonly value: number } {
  if (entityKeyField) {
    const groups = new Map<string, Record<string, unknown>[]>();
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const rawKey = readFieldRawValue(row, entityKeyField);
      const bucket =
        rawKey !== null && rawKey !== undefined && String(rawKey).trim() !== ''
          ? `k:${String(rawKey).trim()}`
          : `r:${i}`;
      const list = groups.get(bucket);
      if (list) {
        list.push(row);
      } else {
        groups.set(bucket, [row]);
      }
    }
    const entityValues: number[] = [];
    for (const groupRows of groups.values()) {
      if (valueAggregation === 'count' || !valueField) {
        entityValues.push(1);
      } else {
        const nums = groupRows
          .map((r) => toFiniteNumber(readFieldRawValue(r, valueField)))
          .filter((n): n is number => n !== null);
        if (nums.length === 0) {
          entityValues.push(0);
        } else if (valueAggregation === 'avg') {
          entityValues.push(nums.reduce((acc, v) => acc + v, 0) / nums.length);
        } else {
          entityValues.push(nums.reduce((acc, v) => acc + v, 0));
        }
      }
    }
    const count = groups.size;
    if (valueAggregation === 'count' || !valueField) {
      return { count, value: count };
    }
    const sum = entityValues.reduce((acc, v) => acc + v, 0);
    return {
      count,
      value: round2(valueAggregation === 'avg' && count > 0 ? sum / count : sum),
    };
  }

  const count = rows.length;
  if (valueAggregation === 'count' || !valueField) {
    return { count, value: count };
  }
  const nums = rows
    .map((r) => toFiniteNumber(readFieldRawValue(r, valueField)))
    .filter((n): n is number => n !== null);
  const sum = nums.reduce((acc, v) => acc + v, 0);
  return {
    count,
    value: round2(valueAggregation === 'avg' && nums.length > 0 ? sum / nums.length : sum),
  };
}

function evaluateSingleFunnelSeries(
  rows: readonly Record<string, unknown>[],
  input: Omit<EvaluateStarterFunnelInput, 'rows' | 'segmentBy'>,
): readonly StarterFunnelStageSummary[] {
  const { stageField, stages, conversionMode, valueAggregation, valueField, entityKeyField } = input;
  const stageIndexByNorm = new Map<string, number>();
  stages.forEach((s, idx) => {
    stageIndexByNorm.set(s.trim().toLowerCase(), idx);
  });

  const rowsByStage: Record<string, unknown>[][] = stages.map(() => []);
  for (const row of rows) {
    const rawStage = readFieldRawValue(row, stageField);
    if (rawStage === null || rawStage === undefined) continue;
    const norm = String(rawStage).trim().toLowerCase();
    const idx = stageIndexByNorm.get(norm);
    if (idx !== undefined) {
      rowsByStage[idx]!.push(row);
    }
  }

  const stageMetrics: { readonly stage: string; readonly count: number; readonly value: number }[] = [];
  for (let i = 0; i < stages.length; i += 1) {
    let stageRows: Record<string, unknown>[];
    if (conversionMode === 'cumulative') {
      const combined: Record<string, unknown>[] = [];
      const seen = new Set<Record<string, unknown>>();
      for (let j = i; j < stages.length; j += 1) {
        for (const r of rowsByStage[j]!) {
          if (!seen.has(r)) {
            seen.add(r);
            combined.push(r);
          }
        }
      }
      stageRows = combined;
    } else {
      stageRows = rowsByStage[i]!;
    }
    const computed = computeFunnelStageEntries(
      stageRows,
      valueAggregation,
      valueField,
      entityKeyField,
    );
    stageMetrics.push({
      stage: stages[i]!,
      count: computed.count,
      value: computed.value,
    });
  }

  const top = stageMetrics[0];
  return stageMetrics.map((curr, idx): StarterFunnelStageSummary => {
    const prev = idx > 0 ? stageMetrics[idx - 1] : undefined;
    const stepConversionCountPct =
      idx === 0
        ? curr.count > 0
          ? 100
          : null
        : prev && prev.count > 0
          ? round2((curr.count / prev.count) * 100)
          : null;
    const overallConversionCountPct =
      idx === 0
        ? curr.count > 0
          ? 100
          : null
        : top && top.count > 0
          ? round2((curr.count / top.count) * 100)
          : null;
    const stepConversionValuePct =
      idx === 0
        ? curr.value > 0
          ? 100
          : null
        : prev && prev.value > 0
          ? round2((curr.value / prev.value) * 100)
          : null;
    const overallConversionValuePct =
      idx === 0
        ? curr.value > 0
          ? 100
          : null
        : top && top.value > 0
          ? round2((curr.value / top.value) * 100)
          : null;

    return {
      stage: curr.stage,
      order: idx + 1,
      count: curr.count,
      value: curr.value,
      stepConversionCountPct,
      overallConversionCountPct,
      stepConversionValuePct,
      overallConversionValuePct,
      dropOffCount: idx > 0 && prev ? Math.max(0, prev.count - curr.count) : 0,
      dropOffValue: idx > 0 && prev ? round2(Math.max(0, prev.value - curr.value)) : 0,
    };
  });
}

export function evaluateStarterFunnel(input: EvaluateStarterFunnelInput): StarterFunnelResult {
  const stageSummaries = evaluateSingleFunnelSeries(input.rows, input);
  const top = stageSummaries[0];
  const finalStage = stageSummaries[stageSummaries.length - 1];

  let bottleneckStage: string | null = null;
  let bottleneckStepConversionPct: number | null = null;
  for (let i = 1; i < stageSummaries.length; i += 1) {
    const stage = stageSummaries[i]!;
    const rate =
      input.valueAggregation === 'count'
        ? stage.stepConversionCountPct
        : stage.stepConversionValuePct;
    if (rate !== null && (bottleneckStepConversionPct === null || rate < bottleneckStepConversionPct)) {
      bottleneckStepConversionPct = rate;
      bottleneckStage = stage.stage;
    }
  }

  let segments: StarterFunnelSegmentSummary[] | undefined;
  let segmentsTruncated: boolean | undefined;
  if (input.segmentBy) {
    const bySeg = new Map<string, Record<string, unknown>[]>();
    for (const row of input.rows) {
      const rawSeg = readFieldRawValue(row, input.segmentBy);
      const segKey =
        rawSeg !== null && rawSeg !== undefined && String(rawSeg).trim() !== ''
          ? String(rawSeg).trim()
          : '(unknown)';
      const bucket = bySeg.get(segKey);
      if (bucket) {
        bucket.push(row);
      } else {
        bySeg.set(segKey, [row]);
      }
    }
    const sortedEntries = Array.from(bySeg.entries()).sort(([a], [b]) => a.localeCompare(b));
    segmentsTruncated = sortedEntries.length > STARTER_HARD_MAX_LIMIT;
    segments = sortedEntries
      .slice(0, STARTER_HARD_MAX_LIMIT)
      .map(([segment, segRows]): StarterFunnelSegmentSummary => {
        const segStages = evaluateSingleFunnelSeries(segRows, input);
        const segTop = segStages[0];
        const segFinal = segStages[segStages.length - 1];
        return {
          segment,
          stages: segStages.map((s) => ({
            stage: s.stage,
            count: s.count,
            value: s.value,
            overallConversionCountPct: s.overallConversionCountPct,
          })),
          overallCountConversionPct:
            segTop && segFinal && segTop.count > 0
              ? round2((segFinal.count / segTop.count) * 100)
              : null,
          overallValueConversionPct:
            segTop && segFinal && segTop.value > 0
              ? round2((segFinal.value / segTop.value) * 100)
              : null,
        };
      });
  }

  return {
    stages: stageSummaries,
    summary: {
      topStageCount: top?.count ?? 0,
      finalStageCount: finalStage?.count ?? 0,
      topStageValue: top?.value ?? 0,
      finalStageValue: finalStage?.value ?? 0,
      overallCountConversionPct:
        top && finalStage && top.count > 0 ? round2((finalStage.count / top.count) * 100) : null,
      overallValueConversionPct:
        top && finalStage && top.value > 0 ? round2((finalStage.value / top.value) * 100) : null,
      bottleneckStage,
      bottleneckStepConversionPct,
    },
    ...(segments !== undefined ? { segments, segmentsTruncated: Boolean(segmentsTruncated) } : {}),
  };
}

const FILTER_ITEM_JSON_SCHEMA: Readonly<Record<string, unknown>> = {
  type: 'object',
  additionalProperties: false,
  required: ['field', 'operator'],
  properties: {
    field: { type: 'string', minLength: 1, description: 'Whitelisted field key' },
    operator: {
      type: 'string',
      enum: [
        'eq',
        'neq',
        'in',
        'not_in',
        'contains',
        'gt',
        'gte',
        'lt',
        'lte',
        'between',
        'visitor_org',
        'org_matches_user',
        'org_exact',
        'org_subtree',
        'org_self_and_descendants',
      ],
      description: 'Controlled structured filter operator',
    },
    value: { description: 'Single filter operand value (or [min, max] for between)' },
    values: { type: 'array', description: 'List of filter operand values' },
    mode: {
      type: 'string',
      enum: ['exact', 'self_and_descendants'],
      description: 'Match mode for visitor_org / org_matches_user',
    },
  },
};

async function resolveDataSourceOrThrow(
  dataSourceKey: unknown,
  runtime: StarterMcpRuntimeContext,
  options: { readonly loadRows: boolean },
): Promise<AuthorizedDataSourceResult> {
  if (!isNonEmptyString(dataSourceKey)) {
    throw new McpToolInputError('dataSource must be a non-empty string');
  }
  const key = dataSourceKey.trim();
  const catalog = getEffectiveDataSourceCatalog(runtime.domainExtension);
  const ds = catalog.find((item) => item.key === key);
  if (!ds) {
    throw new McpToolInputError(`Unknown data source "${key}"`, 'UNKNOWN_DATA_SOURCE');
  }
  const result = await resolveDataSourceAuthorization(ds, runtime, options);
  if (!result.authorized) {
    throw new McpToolAuthorizationError(
      `Caller is not authorized to access data source "${key}"`,
      result.reason ?? 'policy_denied',
    );
  }
  return result;
}

function checkPageVariableFilterCompliance(
  pageId: string,
  filters: Readonly<Record<string, unknown>>,
  runtime: StarterMcpRuntimeContext,
): void {
  if (isAdminPrincipal(runtime.basePrincipal) || isGuestPrincipal(runtime.basePrincipal)) {
    return;
  }
  const pageVars = runtime.effectivePermissions?.pageVariables?.[pageId];
  if (!pageVars) {
    return;
  }
  const catalogPage = runtime.domainExtension.permissionsCatalog?.pages.find((p) => p.id === pageId);
  const tree = buildArbitraryOrgTree({
    orgStore: runtime.orgStore,
    catalog: runtime.domainExtension.permissionsCatalog,
  });

  for (const [varKey, varPerm] of Object.entries(pageVars)) {
    if (varPerm.allowUnfilteredAll || varPerm.allowedValues.includes('*')) {
      continue;
    }
    const binding = catalogPage?.headerBindings?.find((b) => b.variableKey === varKey);
    const paramCandidates = [
      binding?.paramKey,
      varKey,
      'departmentScope',
      'orgUnitId',
    ].filter((k): k is string => Boolean(k));

    for (const paramKey of paramCandidates) {
      const requested = filters[paramKey];
      if (requested === undefined || requested === null || requested === '') {
        continue;
      }
      if (requested === 'all' || requested === '*') {
        throw new McpToolAuthorizationError(
          `Unfiltered scope "${String(requested)}" is not permitted on page "${pageId}" for variable "${varKey}"`,
          'page_variable_denied',
        );
      }
      const reqTokens = Array.isArray(requested)
        ? requested.map((v) => String(v))
        : [String(requested)];
      const isAuthorizedVal = reqTokens.every((tok) =>
        matchOrgTokensAgainstTargets({
          rowTokens: [tok],
          targetTokens: varPerm.allowedValues,
          mode: 'self_and_descendants',
          tree,
        }),
      );
      if (!isAuthorizedVal) {
        throw new McpToolAuthorizationError(
          `Requested filter value "${reqTokens.join(',')}" exceeds authorized scope for page "${pageId}"`,
          'page_variable_denied',
        );
      }
    }
  }
}

async function listAuthorizedDataSourcesInternal(
  runtime: StarterMcpRuntimeContext,
  loadRows: boolean,
): Promise<AuthorizedDataSourceResult[]> {
  const catalog = getEffectiveDataSourceCatalog(runtime.domainExtension);
  const authorized: AuthorizedDataSourceResult[] = [];
  for (const ds of catalog) {
    const res = await resolveDataSourceAuthorization(ds, runtime, { loadRows });
    if (res.authorized) {
      authorized.push(res);
    }
  }
  return authorized;
}

async function listAuthorizedViewsInternal(
  runtime: StarterMcpRuntimeContext,
  authorizedDataSourcesByKey: ReadonlyMap<string, AuthorizedDataSourceResult>,
): Promise<readonly McpStarterViewDefinition[]> {
  const provider = runtime.domainExtension.savedViewsProvider;
  if (!provider) {
    return [];
  }
  const allViews = await provider.listViews({
    domainId: runtime.domainExtension.domainId,
    principal: runtime.basePrincipal,
  });
  const allowed: McpStarterViewDefinition[] = [];
  for (const view of allViews) {
    if (!isPageAuthorized(view.pageId, runtime)) {
      continue;
    }
    const dsAuth = authorizedDataSourcesByKey.get(view.dataSource);
    if (!dsAuth || !dsAuth.authorized) {
      continue;
    }
    if (!isViewAuthorizedByDataSourcePerm(view.id, runtime.basePrincipal, dsAuth.dsPerm)) {
      continue;
    }
    allowed.push(view);
  }
  return allowed;
}

export function createStarterMcpTools(): readonly DomainMcpToolDef[] {
  const tools: DomainMcpToolDef[] = [
    {
      name: 'get_workspace_context',
      description:
        'Return caller identity, roles, visible organization subtree, active lakehouse version & freshness, and authorized pages and data sources',
      readOnly: true,
      tier: 'starter',
      cerbosAction: 'view_summary',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      async execute(_args, ctx) {
        const runtime = getStarterRuntime(ctx);
        const principal = runtime.basePrincipal;
        const orgCtx = buildCallerOrgContext(runtime);
        const visibleOrgKeys =
          orgCtx.isAdmin || isGuestPrincipal(principal)
            ? Array.from(orgCtx.tree.byKey.keys())
            : orgCtx.selfKeys.length > 0
              ? resolveNodeKeysByOrgTreeMode(orgCtx.tree, orgCtx.selfKeys, 'self_and_descendants')
                  .matchedKeys
              : [];

        const visibleOrgSubtree = visibleOrgKeys
          .map((key) => orgCtx.tree.byKey.get(key))
          .filter((n): n is NonNullable<typeof n> => Boolean(n))
          .map((n) => ({
            key: n.key,
            canonicalId: n.canonicalId,
            label: n.label,
            depth: n.depth,
            ...(n.parentKey ? { parentKey: n.parentKey } : {}),
          }));

        const authorizedPages = resolveAuthorizedPages(runtime);
        const authorizedDataSources = await listAuthorizedDataSourcesInternal(runtime, false);
        const dsMap = new Map(authorizedDataSources.map((d) => [d.descriptor.key, d]));
        const authorizedDsKeys = new Set(dsMap.keys());
        const authorizedMetrics = (runtime.domainExtension.metricCatalog ?? []).filter(
          (m) =>
            m.dataSources.length > 0 &&
            m.dataSources.every((dsKey) => authorizedDsKeys.has(dsKey)),
        );
        const authorizedViews = await listAuthorizedViewsInternal(runtime, dsMap);

        const primaryDept = runtime.orgStore.getDepartment(runtime.session.user.departmentId);

        return {
          domainId: runtime.domainExtension.domainId,
          caller: {
            userId: runtime.session.user.userId,
            name: runtime.session.user.displayName,
            email: runtime.session.user.email ?? null,
            roles: [...principal.roles],
            isAdmin: isAdminPrincipal(principal),
            isGuest: isGuestPrincipal(principal),
            orgNode: {
              deptId: runtime.session.user.departmentId,
              name: primaryDept?.name ?? runtime.session.user.departmentName ?? runtime.session.user.departmentId,
              ancestorDeptIds: [...runtime.session.user.ancestorDeptIds],
            },
            visibleOrgSubtree,
          },
          lakehouse: {
            activeVersion: runtime.dataVersion,
            publishedAt: runtime.publishedAt,
            manifestGeneratedAt: runtime.manifestGeneratedAt,
            isSynthetic: principal.attr.is_synthetic,
          },
          authorizedSummary: {
            pageCount: authorizedPages.length,
            pages: authorizedPages.map((p) => ({
              id: p.id,
              label: p.label,
              group: p.group,
            })),
            dataSourceCount: authorizedDataSources.length,
            dataSources: authorizedDataSources.map((d) => ({
              key: d.descriptor.key,
              label: d.descriptor.label,
              primaryEntityType: d.descriptor.primaryEntityType,
            })),
            metricCount: authorizedMetrics.length,
            viewCount: authorizedViews.length,
          },
        };
      },
    },
    {
      name: 'list_data_sources',
      description:
        'List all governed data sources the authenticated caller is authorized to read, with RLS-scoped row counts and slice metadata',
      readOnly: true,
      tier: 'starter',
      cerbosAction: 'view_summary',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          includeRowCounts: {
            type: 'boolean',
            description: 'Include RLS-scoped visible row count for each authorized data source (default true)',
          },
        },
      },
      async execute(args, ctx) {
        const runtime = getStarterRuntime(ctx);
        if (args.includeRowCounts !== undefined && typeof args.includeRowCounts !== 'boolean') {
          throw new McpToolInputError('includeRowCounts must be a boolean');
        }
        const includeRowCounts = args.includeRowCounts !== false;
        const authorized = await listAuthorizedDataSourcesInternal(runtime, includeRowCounts);

        return {
          domainId: runtime.domainExtension.domainId,
          dataVersion: runtime.dataVersion,
          totalCount: authorized.length,
          dataSources: authorized.map((entry) => ({
            key: entry.descriptor.key,
            label: entry.descriptor.label,
            description: entry.descriptor.description,
            primaryEntityType: entry.descriptor.primaryEntityType,
            sliceName: entry.descriptor.sliceName,
            fieldCount: entry.allowedFields.length,
            ...(entry.descriptor.dateField ? { dateField: entry.descriptor.dateField } : {}),
            ...(entry.descriptor.orgField ? { orgField: entry.descriptor.orgField } : {}),
            ...(includeRowCounts ? { rowCount: entry.rows.length } : {}),
          })),
        };
      },
    },
    {
      name: 'describe_data_source',
      description:
        'Describe the column-whitelist pruned schema, field types, enum candidate values, and supported filter operators for an authorized data source',
      readOnly: true,
      tier: 'starter',
      cerbosAction: 'view_summary',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dataSource'],
        properties: {
          dataSource: {
            type: 'string',
            minLength: 1,
            description: 'Authorized data source key',
          },
          includeSampleValues: {
            type: 'boolean',
            description: 'When true, derive enum candidates from RLS-scoped rows if not statically declared (default true)',
          },
        },
      },
      async execute(args, ctx) {
        const runtime = getStarterRuntime(ctx);
        if (args.includeSampleValues !== undefined && typeof args.includeSampleValues !== 'boolean') {
          throw new McpToolInputError('includeSampleValues must be a boolean');
        }
        const includeSampleValues = args.includeSampleValues !== false;
        const dsAuth = await resolveDataSourceOrThrow(args.dataSource, runtime, {
          loadRows: includeSampleValues,
        });

        const fields = dsAuth.allowedFields.map((field) => {
          let enumOptions = field.enumOptions;
          if (
            (!enumOptions || enumOptions.length === 0) &&
            field.type === 'enum' &&
            includeSampleValues
          ) {
            const seen = new Set<string>();
            for (const row of dsAuth.rows) {
              const raw = readFieldRawValue(row, field);
              if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
                seen.add(String(raw).trim());
                if (seen.size >= 50) break;
              }
            }
            enumOptions = Array.from(seen)
              .sort()
              .map((value) => ({ value, label: { zh: value, en: value } }));
          }

          return {
            key: field.key,
            label: field.label,
            ...(field.description ? { description: field.description } : {}),
            type: field.type,
            ...(field.unit ? { unit: field.unit } : {}),
            filterable: isFieldFilterable(field),
            sortable: isFieldSortable(field),
            groupable: isFieldGroupable(field),
            aggregatable: isFieldAggregatable(field),
            supportedOperators: [...getSupportedOperators(field)],
            ...(field.type === 'org_hierarchy'
              ? { orgUserMatchModes: ['exact', 'self_and_descendants'] }
              : {}),
            ...(enumOptions && enumOptions.length > 0 ? { enumOptions } : {}),
          };
        });

        return {
          domainId: runtime.domainExtension.domainId,
          dataVersion: runtime.dataVersion,
          dataSource: {
            key: dsAuth.descriptor.key,
            label: dsAuth.descriptor.label,
            description: dsAuth.descriptor.description,
            primaryEntityType: dsAuth.descriptor.primaryEntityType,
            sliceName: dsAuth.descriptor.sliceName,
            ...(dsAuth.descriptor.defaultSort ? { defaultSort: dsAuth.descriptor.defaultSort } : {}),
            ...(dsAuth.descriptor.dateField ? { dateField: dsAuth.descriptor.dateField } : {}),
            ...(dsAuth.descriptor.orgField ? { orgField: dsAuth.descriptor.orgField } : {}),
            ...(includeSampleValues ? { visibleRowCount: dsAuth.rows.length } : {}),
          },
          fields,
        };
      },
    },
    {
      name: 'list_metrics',
      description:
        'Return the governed metric glossary filtered strictly to metrics whose underlying data sources the caller is authorized to read',
      readOnly: true,
      tier: 'starter',
      cerbosAction: 'view_summary',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dataSource: {
            type: 'string',
            minLength: 1,
            description: 'Optional filter to metrics backed by a specific authorized data source',
          },
          category: {
            type: 'string',
            minLength: 1,
            description: 'Optional metric category filter',
          },
        },
      },
      async execute(args, ctx) {
        const runtime = getStarterRuntime(ctx);
        let filterDsKey: string | undefined;
        if (args.dataSource !== undefined) {
          const dsAuth = await resolveDataSourceOrThrow(args.dataSource, runtime, { loadRows: false });
          filterDsKey = dsAuth.descriptor.key;
        }
        let filterCategory: string | undefined;
        if (args.category !== undefined) {
          if (!isNonEmptyString(args.category)) {
            throw new McpToolInputError('category must be a non-empty string');
          }
          filterCategory = args.category.trim();
        }

        const authorizedDataSources = await listAuthorizedDataSourcesInternal(runtime, false);
        const authorizedDsKeys = new Set(authorizedDataSources.map((d) => d.descriptor.key));

        const metrics = (runtime.domainExtension.metricCatalog ?? [])
          .filter((metric: McpStarterMetricDescriptor) => {
            if (metric.dataSources.length === 0) {
              return false;
            }
            if (!metric.dataSources.every((dsKey) => authorizedDsKeys.has(dsKey))) {
              return false;
            }
            if (filterDsKey !== undefined && !metric.dataSources.includes(filterDsKey)) {
              return false;
            }
            if (filterCategory !== undefined && metric.category !== filterCategory) {
              return false;
            }
            return true;
          })
          .map((metric) => ({
            key: metric.key,
            name: metric.name,
            description: metric.description,
            formula: metric.formula,
            ...(metric.unit ? { unit: metric.unit } : {}),
            dataSources: [...metric.dataSources],
            ...(metric.dimensions ? { dimensions: [...metric.dimensions] } : {}),
            ...(metric.category ? { category: metric.category } : {}),
          }));

        return {
          domainId: runtime.domainExtension.domainId,
          dataVersion: runtime.dataVersion,
          totalCount: metrics.length,
          metrics,
        };
      },
    },
    {
      name: 'query_records',
      description:
        'Run a controlled, RLS-enforced paginated query over an authorized data source with structured filters (including org_hierarchy operators), sorting, and column-whitelist projection',
      readOnly: true,
      tier: 'starter',
      cerbosAction: 'view_summary',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dataSource'],
        properties: {
          dataSource: { type: 'string', minLength: 1, description: 'Authorized data source key' },
          filters: {
            type: 'array',
            maxItems: STARTER_MAX_FILTERS,
            items: FILTER_ITEM_JSON_SCHEMA,
          },
          columns: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', minLength: 1 },
            description: 'Whitelisted columns to project',
          },
          sort: {
            type: 'array',
            maxItems: 5,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['field'],
              properties: {
                field: { type: 'string', minLength: 1 },
                direction: { type: 'string', enum: ['asc', 'desc'] },
              },
            },
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description: `Maximum rows to return (default ${STARTER_DEFAULT_LIMIT}, hard max ${STARTER_HARD_MAX_LIMIT})`,
          },
          offset: {
            type: 'integer',
            minimum: 0,
            description: 'Pagination row offset (default 0)',
          },
        },
      },
      async execute(args, ctx) {
        const runtime = getStarterRuntime(ctx);
        const dsAuth = await resolveDataSourceOrThrow(args.dataSource, runtime, { loadRows: true });
        const allowedFieldMap = new Map(dsAuth.allowedFields.map((f) => [f.key, f]));

        const filters = parseAndValidateFilters(args.filters, allowedFieldMap);
        const columns = parseAndValidateColumns(
          args.columns,
          dsAuth.allowedFields,
          dsAuth.descriptor.defaultColumns,
        );
        const sortSpecs = parseAndValidateSort(
          args.sort,
          allowedFieldMap,
          dsAuth.descriptor.defaultSort,
        );
        const pagination = resolvePagination(args.limit, args.offset, runtime.maxRows);

        const orgCtx = buildCallerOrgContext(runtime);
        const filteredRows = applyNormalizedFilters(dsAuth.rows, filters, orgCtx);
        const sortedRows = sortRows(filteredRows, sortSpecs);
        const totalCount = sortedRows.length;
        const pageRows = sortedRows
          .slice(pagination.offset, pagination.offset + pagination.limit)
          .map((row) => projectRow(row, columns));

        return {
          domainId: runtime.domainExtension.domainId,
          dataSource: dsAuth.descriptor.key,
          dataVersion: runtime.dataVersion,
          columns: columns.map((c) => c.key),
          rows: pageRows,
          rowCount: pageRows.length,
          totalCount,
          limit: pagination.limit,
          requestedLimit: pagination.requestedLimit,
          limitCapped: pagination.limitCapped,
          offset: pagination.offset,
          truncated: pagination.offset + pageRows.length < totalCount || pagination.limitCapped,
          appliedFilters: filters.map((f) => ({
            field: f.field.key,
            operator: f.operator,
            ...(f.mode ? { mode: f.mode } : {}),
            ...(f.values.length > 0 ? { values: f.values } : {}),
          })),
          appliedSort: sortSpecs.map((s) => ({ field: s.field.key, direction: s.direction })),
        };
      },
    },
    {
      name: 'aggregate_table',
      description:
        'Run an RLS-enforced generic group/pivot aggregation (0-2 dimensions, count/sum/avg/min/max/count_distinct, TopN cap, and optional period comparison)',
      readOnly: true,
      tier: 'starter',
      cerbosAction: 'view_summary',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dataSource', 'metrics'],
        properties: {
          dataSource: { type: 'string', minLength: 1 },
          filters: {
            type: 'array',
            maxItems: STARTER_MAX_FILTERS,
            items: FILTER_ITEM_JSON_SCHEMA,
          },
          groupBy: {
            type: 'array',
            maxItems: STARTER_MAX_GROUP_BY,
            items: { type: 'string', minLength: 1 },
            description: '0 to 2 groupable dimensions',
          },
          metrics: {
            type: 'array',
            minItems: 1,
            maxItems: STARTER_MAX_METRICS,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['op'],
              properties: {
                op: { type: 'string', enum: ['count', 'sum', 'avg', 'min', 'max', 'count_distinct'] },
                field: { type: 'string', minLength: 1 },
                alias: { type: 'string', minLength: 1 },
              },
            },
          },
          sort: {
            type: 'object',
            additionalProperties: false,
            required: ['field'],
            properties: {
              field: { type: 'string', minLength: 1 },
              direction: { type: 'string', enum: ['asc', 'desc'] },
            },
          },
          topN: {
            type: 'integer',
            minimum: 1,
            description: `TopN group cap (default ${STARTER_DEFAULT_LIMIT}, hard max ${STARTER_HARD_MAX_LIMIT})`,
          },
          periodComparison: {
            type: 'object',
            additionalProperties: false,
            required: ['dateField', 'basePeriod', 'comparePeriod'],
            properties: {
              dateField: { type: 'string', minLength: 1 },
              basePeriod: {
                type: 'object',
                additionalProperties: false,
                required: ['start', 'end'],
                properties: {
                  start: { type: 'string', minLength: 1 },
                  end: { type: 'string', minLength: 1 },
                },
              },
              comparePeriod: {
                type: 'object',
                additionalProperties: false,
                required: ['start', 'end'],
                properties: {
                  start: { type: 'string', minLength: 1 },
                  end: { type: 'string', minLength: 1 },
                },
              },
            },
          },
        },
      },
      async execute(args, ctx) {
        const runtime = getStarterRuntime(ctx);
        const dsAuth = await resolveDataSourceOrThrow(args.dataSource, runtime, { loadRows: true });
        const allowedFieldMap = new Map(dsAuth.allowedFields.map((f) => [f.key, f]));

        const filters = parseAndValidateFilters(args.filters, allowedFieldMap);
        const rawGroupBy = args.groupBy ?? [];
        if (!Array.isArray(rawGroupBy)) {
          throw new McpToolInputError('groupBy must be an array');
        }
        if (rawGroupBy.length > STARTER_MAX_GROUP_BY) {
          throw new McpToolInputError(`groupBy supports at most ${STARTER_MAX_GROUP_BY} dimensions`);
        }
        const groupFields: McpStarterFieldDescriptor[] = [];
        const seenGroups = new Set<string>();
        for (const dim of rawGroupBy) {
          if (!isNonEmptyString(dim)) {
            throw new McpToolInputError('groupBy entries must be non-empty strings');
          }
          const key = dim.trim();
          const desc = allowedFieldMap.get(key);
          if (!desc) {
            throw new McpToolInputError(
              `Unknown or unauthorized groupBy field "${key}"`,
              'INVALID_FIELD',
            );
          }
          if (!isFieldGroupable(desc)) {
            throw new McpToolInputError(`Field "${key}" is not groupable`, 'INVALID_FIELD');
          }
          if (!seenGroups.has(desc.key)) {
            seenGroups.add(desc.key);
            groupFields.push(desc);
          }
        }

        const groupKeySet = new Set(groupFields.map((g) => g.key));
        const metrics = parseAndValidateAggMetrics(args.metrics, allowedFieldMap, groupKeySet);
        const metricAliasSet = new Set(metrics.map((m) => m.alias));

        let sortField = metrics[0]!.alias;
        let sortDirection: 'asc' | 'desc' = 'desc';
        if (args.sort !== undefined) {
          if (!isPlainObject(args.sort) || !isNonEmptyString(args.sort.field)) {
            throw new McpToolInputError('sort.field must be a non-empty string');
          }
          const reqSortField = args.sort.field.trim();
          if (!metricAliasSet.has(reqSortField) && !groupKeySet.has(reqSortField)) {
            throw new McpToolInputError(
              `sort.field "${reqSortField}" must reference a groupBy dimension or metric alias`,
              'INVALID_FIELD',
            );
          }
          sortField = reqSortField;
          if (args.sort.direction !== undefined) {
            if (args.sort.direction !== 'asc' && args.sort.direction !== 'desc') {
              throw new McpToolInputError('sort.direction must be "asc" or "desc"');
            }
            sortDirection = args.sort.direction;
          }
        }

        const topNPagination = resolvePagination(args.topN, 0, runtime.maxRows);

        let periodConfig:
          | {
              readonly dateField: McpStarterFieldDescriptor;
              readonly basePeriod: { readonly start: string; readonly end: string };
              readonly comparePeriod: { readonly start: string; readonly end: string };
            }
          | undefined;
        if (args.periodComparison !== undefined) {
          if (!isPlainObject(args.periodComparison)) {
            throw new McpToolInputError('periodComparison must be an object');
          }
          if (!isNonEmptyString(args.periodComparison.dateField)) {
            throw new McpToolInputError('periodComparison.dateField must be a non-empty string');
          }
          const dfKey = args.periodComparison.dateField.trim();
          const dfDesc = allowedFieldMap.get(dfKey);
          if (!dfDesc || dfDesc.type !== 'date') {
            throw new McpToolInputError(
              `periodComparison.dateField "${dfKey}" must be an authorized date field`,
              'INVALID_FIELD',
            );
          }
          const parsePeriod = (raw: unknown, label: string): { readonly start: string; readonly end: string } => {
            if (!isPlainObject(raw) || !isNonEmptyString(raw.start) || !isNonEmptyString(raw.end)) {
              throw new McpToolInputError(`${label} must have non-empty start and end strings`);
            }
            const start = raw.start.trim();
            const end = raw.end.trim();
            if (start > end) {
              throw new McpToolInputError(`${label}.start must be <= ${label}.end`);
            }
            return { start, end };
          };
          periodConfig = {
            dateField: dfDesc,
            basePeriod: parsePeriod(args.periodComparison.basePeriod, 'periodComparison.basePeriod'),
            comparePeriod: parsePeriod(
              args.periodComparison.comparePeriod,
              'periodComparison.comparePeriod',
            ),
          };
        }

        const orgCtx = buildCallerOrgContext(runtime);
        const filteredRows = applyNormalizedFilters(dsAuth.rows, filters, orgCtx);

        const groupRows = (
          inputRows: readonly Record<string, unknown>[],
        ): Map<string, { readonly dims: Record<string, unknown>; readonly rows: Record<string, unknown>[] }> => {
          const map = new Map<
            string,
            { readonly dims: Record<string, unknown>; readonly rows: Record<string, unknown>[] }
          >();
          if (groupFields.length === 0) {
            map.set('__all__', { dims: {}, rows: [...inputRows] });
            return map;
          }
          for (const row of inputRows) {
            const dims: Record<string, unknown> = {};
            const keyParts: string[] = [];
            for (const g of groupFields) {
              const val = readFieldRawValue(row, g);
              const normalized =
                val === null || val === undefined || String(val).trim() === ''
                  ? null
                  : val;
              dims[g.key] = normalized;
              keyParts.push(normalized === null ? '\0null' : String(normalized));
            }
            const compositeKey = keyParts.join('\x1f');
            const existing = map.get(compositeKey);
            if (existing) {
              existing.rows.push(row);
            } else {
              map.set(compositeKey, { dims, rows: [row] });
            }
          }
          return map;
        };

        const sortAggRows = (rowsToSort: Record<string, unknown>[]): Record<string, unknown>[] => {
          return [...rowsToSort].sort((a, b) => {
            const av = a[sortField];
            const bv = b[sortField];
            const aNum = toFiniteNumber(av);
            const bNum = toFiniteNumber(bv);
            if (aNum !== null && bNum !== null && aNum !== bNum) {
              return sortDirection === 'desc' ? bNum - aNum : aNum - bNum;
            }
            const aStr = av === null || av === undefined ? '' : String(av);
            const bStr = bv === null || bv === undefined ? '' : String(bv);
            const cmp = aStr.localeCompare(bStr);
            return sortDirection === 'desc' ? -cmp : cmp;
          });
        };

        if (!periodConfig) {
          const grouped = groupRows(filteredRows);
          const allResultRows: Record<string, unknown>[] = [];
          for (const entry of grouped.values()) {
            const rowObj: Record<string, unknown> = { ...entry.dims };
            for (const metric of metrics) {
              rowObj[metric.alias] = computeMetricValue(entry.rows, metric);
            }
            allResultRows.push(rowObj);
          }
          const sorted = sortAggRows(allResultRows);
          const sliced = sorted.slice(0, topNPagination.limit);
          const totals: Record<string, unknown> = {};
          for (const metric of metrics) {
            totals[metric.alias] = computeMetricValue(filteredRows, metric);
          }

          return {
            domainId: runtime.domainExtension.domainId,
            dataSource: dsAuth.descriptor.key,
            dataVersion: runtime.dataVersion,
            groupBy: groupFields.map((g) => g.key),
            metrics: metrics.map((m) => ({
              op: m.op,
              ...(m.field ? { field: m.field.key } : {}),
              alias: m.alias,
            })),
            rows: sliced,
            totals,
            totalGroups: sorted.length,
            topN: topNPagination.limit,
            truncated: sorted.length > sliced.length || topNPagination.limitCapped,
          };
        }

        const baseRows = filteredRows.filter((r) =>
          matchesDatePeriod(readFieldRawValue(r, periodConfig.dateField), periodConfig.basePeriod),
        );
        const compareRows = filteredRows.filter((r) =>
          matchesDatePeriod(
            readFieldRawValue(r, periodConfig.dateField),
            periodConfig.comparePeriod,
          ),
        );
        const baseGrouped = groupRows(baseRows);
        const compareGrouped = groupRows(compareRows);
        const allGroupKeys = new Set<string>([...baseGrouped.keys(), ...compareGrouped.keys()]);

        const allComparisonRows: Record<string, unknown>[] = [];
        for (const groupKey of allGroupKeys) {
          const baseEntry = baseGrouped.get(groupKey);
          const compareEntry = compareGrouped.get(groupKey);
          const dims = baseEntry?.dims ?? compareEntry?.dims ?? {};
          const rowObj: Record<string, unknown> = { ...dims };
          const comparison: Record<
            string,
            {
              readonly base: number | string | null;
              readonly compare: number | string | null;
              readonly delta: number | null;
              readonly deltaPct: number | null;
            }
          > = {};

          for (const metric of metrics) {
            const baseVal = computeMetricValue(baseEntry?.rows ?? [], metric);
            const compareVal = computeMetricValue(compareEntry?.rows ?? [], metric);
            rowObj[metric.alias] = baseVal;
            const baseNum = toFiniteNumber(baseVal);
            const compareNum = toFiniteNumber(compareVal);
            const delta =
              baseNum !== null && compareNum !== null ? round2(baseNum - compareNum) : null;
            const deltaPct =
              delta !== null && compareNum !== null && compareNum !== 0
                ? round2((delta / Math.abs(compareNum)) * 100)
                : null;
            comparison[metric.alias] = {
              base: baseVal,
              compare: compareVal,
              delta,
              deltaPct,
            };
          }
          rowObj._comparison = comparison;
          allComparisonRows.push(rowObj);
        }

        const sorted = sortAggRows(allComparisonRows);
        const sliced = sorted.slice(0, topNPagination.limit);

        const totals: Record<string, unknown> = {};
        for (const metric of metrics) {
          const baseVal = computeMetricValue(baseRows, metric);
          const compareVal = computeMetricValue(compareRows, metric);
          const baseNum = toFiniteNumber(baseVal);
          const compareNum = toFiniteNumber(compareVal);
          const delta =
            baseNum !== null && compareNum !== null ? round2(baseNum - compareNum) : null;
          const deltaPct =
            delta !== null && compareNum !== null && compareNum !== 0
              ? round2((delta / Math.abs(compareNum)) * 100)
              : null;
          totals[metric.alias] = {
            base: baseVal,
            compare: compareVal,
            delta,
            deltaPct,
          };
        }

        return {
          domainId: runtime.domainExtension.domainId,
          dataSource: dsAuth.descriptor.key,
          dataVersion: runtime.dataVersion,
          groupBy: groupFields.map((g) => g.key),
          metrics: metrics.map((m) => ({
            op: m.op,
            ...(m.field ? { field: m.field.key } : {}),
            alias: m.alias,
          })),
          periodComparison: {
            dateField: periodConfig.dateField.key,
            basePeriod: periodConfig.basePeriod,
            comparePeriod: periodConfig.comparePeriod,
            baseRowCount: baseRows.length,
            compareRowCount: compareRows.length,
          },
          rows: sliced,
          totals,
          totalGroups: sorted.length,
          topN: topNPagination.limit,
          truncated: sorted.length > sliced.length || topNPagination.limitCapped,
        };
      },
    },
    {
      name: 'analyze_funnel',
      description:
        'Run an RLS-enforced generic funnel analysis with ordered stages, cumulative or independent conversion mode, optional value aggregation (count/sum/avg), and optional segmentBy breakdown',
      readOnly: true,
      tier: 'starter',
      cerbosAction: 'view_summary',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          presetId: { type: 'string', minLength: 1, description: 'Optional declared funnel preset ID' },
          dataSource: { type: 'string', minLength: 1, description: 'Authorized data source key' },
          stageField: { type: 'string', minLength: 1, description: 'Field identifying record stage' },
          stages: {
            type: 'array',
            minItems: 2,
            maxItems: 20,
            items: { type: 'string', minLength: 1 },
            description: 'Ordered stage values from top of funnel to final stage',
          },
          conversionMode: {
            type: 'string',
            enum: ['cumulative', 'independent'],
            description: 'Conversion progression mode (default cumulative)',
          },
          valueField: {
            type: 'string',
            minLength: 1,
            description: 'Optional numeric/currency field for sum/avg aggregation',
          },
          valueAggregation: {
            type: 'string',
            enum: ['count', 'sum', 'avg'],
            description: 'Stage value aggregation mode (default count)',
          },
          entityKeyField: {
            type: 'string',
            minLength: 1,
            description: 'Optional entity identifier field for deduplicating entities per stage',
          },
          segmentBy: {
            type: 'string',
            minLength: 1,
            description: 'Optional authorized dimension for segmented funnel breakdown',
          },
          filters: {
            type: 'array',
            maxItems: STARTER_MAX_FILTERS,
            items: FILTER_ITEM_JSON_SCHEMA,
          },
        },
      },
      async execute(args, ctx) {
        const runtime = getStarterRuntime(ctx);

        let preset: McpStarterFunnelConfig | undefined;
        if (args.presetId !== undefined) {
          if (!isNonEmptyString(args.presetId)) {
            throw new McpToolInputError('presetId must be a non-empty string');
          }
          const presetId = args.presetId.trim();
          preset = runtime.domainExtension.funnelConfigs?.find((cfg) => cfg.id === presetId);
          if (!preset) {
            throw new McpToolInputError(`Unknown funnel preset "${presetId}"`, 'UNKNOWN_FUNNEL_PRESET');
          }
          if (preset.pageId && !isPageAuthorized(preset.pageId, runtime)) {
            throw new McpToolAuthorizationError(
              `Caller is not authorized to access funnel page "${preset.pageId}"`,
              'page_denied',
            );
          }
        }

        const dataSourceKey = args.dataSource ?? preset?.dataSource;
        const dsAuth = await resolveDataSourceOrThrow(dataSourceKey, runtime, { loadRows: true });
        const allowedFieldMap = new Map(dsAuth.allowedFields.map((f) => [f.key, f]));

        const stageFieldKey = args.stageField ?? preset?.stageField;
        if (!isNonEmptyString(stageFieldKey)) {
          throw new McpToolInputError('stageField must be a non-empty string');
        }
        const stageField = allowedFieldMap.get(stageFieldKey.trim());
        if (!stageField) {
          throw new McpToolInputError(
            `Unknown or unauthorized stageField "${stageFieldKey.trim()}"`,
            'INVALID_FIELD',
          );
        }

        const rawStages = args.stages ?? preset?.stages;
        if (
          !Array.isArray(rawStages) ||
          rawStages.length < 2 ||
          rawStages.length > 20 ||
          rawStages.some((s) => !isNonEmptyString(s))
        ) {
          throw new McpToolInputError('stages must be an array of 2 to 20 non-empty strings');
        }
        const stages = rawStages.map((s) => s.trim());

        const rawConversionMode = args.conversionMode ?? preset?.conversionMode ?? 'cumulative';
        if (rawConversionMode !== 'cumulative' && rawConversionMode !== 'independent') {
          throw new McpToolInputError('conversionMode must be "cumulative" or "independent"');
        }

        const rawValueAgg = args.valueAggregation ?? preset?.valueAggregation ?? 'count';
        if (rawValueAgg !== 'count' && rawValueAgg !== 'sum' && rawValueAgg !== 'avg') {
          throw new McpToolInputError('valueAggregation must be "count", "sum", or "avg"');
        }

        let valueField: McpStarterFieldDescriptor | undefined;
        const rawValueField = args.valueField ?? preset?.valueField;
        if (rawValueField !== undefined) {
          if (!isNonEmptyString(rawValueField)) {
            throw new McpToolInputError('valueField must be a non-empty string');
          }
          valueField = allowedFieldMap.get(rawValueField.trim());
          if (!valueField) {
            throw new McpToolInputError(
              `Unknown or unauthorized valueField "${rawValueField.trim()}"`,
              'INVALID_FIELD',
            );
          }
          if (!isFieldAggregatable(valueField)) {
            throw new McpToolInputError(
              `Field "${valueField.key}" is not numeric/aggregatable`,
              'INVALID_FIELD',
            );
          }
        }
        if ((rawValueAgg === 'sum' || rawValueAgg === 'avg') && !valueField) {
          throw new McpToolInputError(`valueAggregation "${rawValueAgg}" requires valueField`);
        }

        let entityKeyField: McpStarterFieldDescriptor | undefined;
        const rawEntityKeyField = args.entityKeyField ?? preset?.entityKeyField;
        if (rawEntityKeyField !== undefined) {
          if (!isNonEmptyString(rawEntityKeyField)) {
            throw new McpToolInputError('entityKeyField must be a non-empty string');
          }
          entityKeyField = allowedFieldMap.get(rawEntityKeyField.trim());
          if (!entityKeyField) {
            throw new McpToolInputError(
              `Unknown or unauthorized entityKeyField "${rawEntityKeyField.trim()}"`,
              'INVALID_FIELD',
            );
          }
        }

        let segmentBy: McpStarterFieldDescriptor | undefined;
        const rawSegmentBy = args.segmentBy ?? preset?.defaultSegmentBy;
        if (rawSegmentBy !== undefined) {
          if (!isNonEmptyString(rawSegmentBy)) {
            throw new McpToolInputError('segmentBy must be a non-empty string');
          }
          segmentBy = allowedFieldMap.get(rawSegmentBy.trim());
          if (!segmentBy) {
            throw new McpToolInputError(
              `Unknown or unauthorized segmentBy field "${rawSegmentBy.trim()}"`,
              'INVALID_FIELD',
            );
          }
          if (!isFieldGroupable(segmentBy)) {
            throw new McpToolInputError(
              `Field "${segmentBy.key}" cannot be used for segmentBy`,
              'INVALID_FIELD',
            );
          }
        }

        const filters = parseAndValidateFilters(args.filters, allowedFieldMap);
        const orgCtx = buildCallerOrgContext(runtime);
        const filteredRows = applyNormalizedFilters(dsAuth.rows, filters, orgCtx);

        const evaluated = evaluateStarterFunnel({
          rows: filteredRows,
          stageField,
          stages,
          conversionMode: rawConversionMode,
          valueAggregation: rawValueAgg,
          ...(valueField ? { valueField } : {}),
          ...(entityKeyField ? { entityKeyField } : {}),
          ...(segmentBy ? { segmentBy } : {}),
        });

        return {
          domainId: runtime.domainExtension.domainId,
          dataSource: dsAuth.descriptor.key,
          dataVersion: runtime.dataVersion,
          ...(preset ? { presetId: preset.id } : {}),
          stageField: stageField.key,
          conversionMode: rawConversionMode,
          valueAggregation: rawValueAgg,
          ...(valueField ? { valueField: valueField.key } : {}),
          ...(entityKeyField ? { entityKeyField: entityKeyField.key } : {}),
          ...(segmentBy ? { segmentBy: segmentBy.key } : {}),
          ...evaluated,
        };
      },
    },
    {
      name: 'list_views_and_dashboards',
      description:
        'List all dashboard pages and built-in/saved views the caller has page-level and data-source permission to access',
      readOnly: true,
      tier: 'starter',
      cerbosAction: 'view_summary',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pageId: {
            type: 'string',
            minLength: 1,
            description: 'Optional authorized page ID filter',
          },
          kind: {
            type: 'string',
            enum: ['all', 'dashboards', 'views'],
            description: 'Return dashboards, views, or all (default all)',
          },
        },
      },
      async execute(args, ctx) {
        const runtime = getStarterRuntime(ctx);
        const kind = args.kind ?? 'all';
        if (kind !== 'all' && kind !== 'dashboards' && kind !== 'views') {
          throw new McpToolInputError('kind must be "all", "dashboards", or "views"');
        }
        let filterPageId: string | undefined;
        if (args.pageId !== undefined) {
          if (!isNonEmptyString(args.pageId)) {
            throw new McpToolInputError('pageId must be a non-empty string');
          }
          filterPageId = args.pageId.trim();
          if (!isPageAuthorized(filterPageId, runtime)) {
            throw new McpToolAuthorizationError(
              `Caller is not authorized to access page "${filterPageId}"`,
              'page_denied',
            );
          }
        }

        const providerByPage = new Map<string, McpStarterDashboardProvider>(
          (runtime.domainExtension.dashboardProviders ?? []).map((p) => [p.pageId, p]),
        );

        const authorizedPages = resolveAuthorizedPages(runtime).filter(
          (p) => filterPageId === undefined || p.id === filterPageId,
        );

        const dashboards =
          kind === 'views'
            ? []
            : authorizedPages.map((p) => {
                const provider = providerByPage.get(p.id);
                return {
                  pageId: p.id,
                  label: p.label,
                  group: p.group,
                  hasSummaryProvider: Boolean(provider),
                  ...(provider?.description ? { description: provider.description } : {}),
                  variableKeys: [...p.variableKeys],
                };
              });

        let views: readonly {
          readonly id: string;
          readonly name: { readonly zh: string; readonly en: string };
          readonly description?: { readonly zh: string; readonly en: string };
          readonly kind: 'preset' | 'saved';
          readonly pageId: string;
          readonly dataSource: string;
          readonly columns?: readonly string[];
          readonly defaultLimit?: number;
        }[] = [];

        if (kind !== 'dashboards') {
          const authorizedDs = await listAuthorizedDataSourcesInternal(runtime, false);
          const dsMap = new Map(authorizedDs.map((d) => [d.descriptor.key, d]));
          const rawViews = await listAuthorizedViewsInternal(runtime, dsMap);
          views = rawViews
            .filter((v) => filterPageId === undefined || v.pageId === filterPageId)
            .map((v) => ({
              id: v.id,
              name: v.name,
              ...(v.description ? { description: v.description } : {}),
              kind: v.kind,
              pageId: v.pageId,
              dataSource: v.dataSource,
              ...(v.columns ? { columns: [...v.columns] } : {}),
              ...(v.defaultLimit ? { defaultLimit: v.defaultLimit } : {}),
            }));
        }

        return {
          domainId: runtime.domainExtension.domainId,
          dataVersion: runtime.dataVersion,
          dashboards,
          views,
          totalDashboards: dashboards.length,
          totalViews: views.length,
        };
      },
    },
    {
      name: 'get_dashboard_summary',
      description:
        'Return live RLS-scoped core KPIs, summary cards, and dimension breakdowns for an authorized dashboard page with parity to Web dashboards',
      readOnly: true,
      tier: 'starter',
      cerbosAction: 'view_summary',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pageId'],
        properties: {
          pageId: {
            type: 'string',
            minLength: 1,
            description: 'Authorized dashboard page ID',
          },
          filters: {
            type: 'object',
            description: 'Optional dashboard filter parameters (e.g. departmentScope, month, startDate, endDate)',
          },
        },
      },
      async execute(args, ctx) {
        const runtime = getStarterRuntime(ctx);
        if (!isNonEmptyString(args.pageId)) {
          throw new McpToolInputError('pageId must be a non-empty string');
        }
        const pageId = args.pageId.trim();
        if (!isPageAuthorized(pageId, runtime)) {
          throw new McpToolAuthorizationError(
            `Caller is not authorized to access dashboard page "${pageId}"`,
            'page_denied',
          );
        }

        if (args.filters !== undefined && !isPlainObject(args.filters)) {
          throw new McpToolInputError('filters must be a plain object');
        }
        const rawFilters = (args.filters as Readonly<Record<string, unknown>> | undefined) ?? {};
        checkPageVariableFilterCompliance(pageId, rawFilters, runtime);

        const provider = runtime.domainExtension.dashboardProviders?.find(
          (p) => p.pageId === pageId,
        );
        if (!provider) {
          throw new McpToolInputError(
            `Dashboard summary provider is not registered for page "${pageId}"`,
            'DASHBOARD_NOT_FOUND',
          );
        }

        const catalog = getEffectiveDataSourceCatalog(runtime.domainExtension);
        const catalogByKey = new Map(catalog.map((ds) => [ds.key, ds]));

        if (provider.requiredDataSources && provider.requiredDataSources.length > 0) {
          for (const reqDsKey of provider.requiredDataSources) {
            const reqDs = catalogByKey.get(reqDsKey);
            if (!reqDs) {
              throw new McpToolAuthorizationError(
                `Required data source "${reqDsKey}" for dashboard "${pageId}" is not available`,
                'data_source_denied',
              );
            }
            const reqAuth = await resolveDataSourceAuthorization(reqDs, runtime, { loadRows: false });
            if (!reqAuth.authorized) {
              throw new McpToolAuthorizationError(
                `Caller is not authorized to access required data source "${reqDsKey}" for dashboard "${pageId}"`,
                reqAuth.reason ?? 'data_source_denied',
              );
            }
          }
        }

        const restrictedPageOrgScopes: readonly (readonly string[])[] = (() => {
          if (isAdminPrincipal(runtime.basePrincipal) || isGuestPrincipal(runtime.basePrincipal)) {
            return [];
          }
          const pageVars = runtime.effectivePermissions?.pageVariables?.[pageId];
          if (!pageVars) {
            return [];
          }
          const catalogVarsByKey = new Map(
            (runtime.domainExtension.permissionsCatalog?.variables ?? []).map((v) => [v.key, v]),
          );
          const scopes: (readonly string[])[] = [];
          for (const [varKey, varPerm] of Object.entries(pageVars)) {
            const varMeta = catalogVarsByKey.get(varKey);
            if (varMeta && varMeta.kind !== 'org_hierarchy') {
              continue;
            }
            if (!varPerm.allowUnfilteredAll && !varPerm.allowedValues.includes('*')) {
              scopes.push(varPerm.allowedValues);
            }
          }
          return scopes;
        })();

        const pageOrgTree =
          restrictedPageOrgScopes.length > 0
            ? buildArbitraryOrgTree({
                orgStore: runtime.orgStore,
                catalog: runtime.domainExtension.permissionsCatalog,
              })
            : null;

        const applyPageOrgScopes = (
          ds: McpStarterDataSourceDescriptor,
          rows: readonly Record<string, unknown>[],
        ): readonly Record<string, unknown>[] => {
          if (restrictedPageOrgScopes.length === 0 || !pageOrgTree) {
            return rows;
          }
          const orgFieldDesc = ds.fields.find(
            (f) => f.key === ds.orgField || f.type === 'org_hierarchy',
          );
          if (!orgFieldDesc) {
            return [];
          }
          let out = rows;
          for (const allowedValues of restrictedPageOrgScopes) {
            if (allowedValues.length === 0) {
              return [];
            }
            out = out.filter((row) =>
              matchOrgTokensAgainstTargets({
                rowTokens: readRowOrgTokens(row, orgFieldDesc, pageOrgTree),
                targetTokens: allowedValues,
                mode: 'self_and_descendants',
                tree: pageOrgTree,
              }),
            );
          }
          return out;
        };

        const dsRowCache = new Map<
          string,
          Promise<{ readonly authorized: boolean; readonly rows: readonly Record<string, unknown>[] }>
        >();

        const readAuthorizedDataSourceRows = async (
          dataSourceKey: string,
        ): Promise<{ readonly authorized: boolean; readonly rows: readonly Record<string, unknown>[] }> => {
          const cached = dsRowCache.get(dataSourceKey);
          if (cached) return cached;
          const pending = (async () => {
            const ds = catalogByKey.get(dataSourceKey);
            if (!ds) {
              return { authorized: false, rows: [] };
            }
            const authRes = await resolveDataSourceAuthorization(ds, runtime, { loadRows: true });
            if (!authRes.authorized) {
              return { authorized: false, rows: [] };
            }
            const scopedRows = applyPageOrgScopes(ds, authRes.rows);
            return {
              authorized: true,
              rows: scopedRows.map((row) => projectRow(row, authRes.allowedFields)),
            };
          })();
          dsRowCache.set(dataSourceKey, pending);
          return pending;
        };

        const readAuthorizedSliceRows = async (
          sliceName: string,
          opts?: { readonly dataSourceKey?: string },
        ): Promise<{ readonly authorized: boolean; readonly rows: readonly Record<string, unknown>[] }> => {
          const matchingDs = opts?.dataSourceKey
            ? catalogByKey.get(opts.dataSourceKey)
            : catalog.find((d) => d.sliceName === sliceName);
          if (matchingDs && matchingDs.sliceName === sliceName && !matchingDs.rowPredicate) {
            return readAuthorizedDataSourceRows(matchingDs.key);
          }
          const slice = (runtime.domainExtension.slices ?? []).find((s) => s.name === sliceName);
          if (!slice) {
            return { authorized: false, rows: [] };
          }
          const synthDs = synthesizeDataSourceForSlice(
            slice,
            runtime.domainExtension,
            opts?.dataSourceKey,
          );
          const authRes = await resolveDataSourceAuthorization(synthDs, runtime, { loadRows: true });
          if (!authRes.authorized) {
            return { authorized: false, rows: [] };
          }
          const scopedRows = applyPageOrgScopes(synthDs, authRes.rows);
          return {
            authorized: true,
            rows: scopedRows.map((row) => projectRow(row, authRes.allowedFields)),
          };
        };

        const computeCtx: McpStarterDashboardComputeContext = {
          domainId: runtime.domainExtension.domainId,
          dataVersion: runtime.dataVersion,
          publishedAt: runtime.publishedAt,
          principal: runtime.basePrincipal,
          effectivePermissions: runtime.effectivePermissions,
          readAuthorizedDataSourceRows,
          readAuthorizedSliceRows,
        };

        return provider.computeSummary(rawFilters, computeCtx);
      },
    },
    {
      name: 'get_view_snapshot',
      description:
        'Return a structured summary and top-N projected rows for a preset/saved view or structured view definition, enforcing both page-level and data-source row/column permissions',
      readOnly: true,
      tier: 'starter',
      cerbosAction: 'view_summary',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          viewId: { type: 'string', minLength: 1, description: 'Registered preset or saved view ID' },
          pageId: {
            type: 'string',
            minLength: 1,
            description: 'Authorized page ID (required when viewId is omitted)',
          },
          dataSource: {
            type: 'string',
            minLength: 1,
            description: 'Authorized data source key (required when viewId is omitted)',
          },
          filters: {
            type: 'array',
            maxItems: STARTER_MAX_FILTERS,
            items: FILTER_ITEM_JSON_SCHEMA,
          },
          columns: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', minLength: 1 },
          },
          sort: {
            type: 'array',
            maxItems: 5,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['field'],
              properties: {
                field: { type: 'string', minLength: 1 },
                direction: { type: 'string', enum: ['asc', 'desc'] },
              },
            },
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description: `Top-N rows cap (default ${STARTER_DEFAULT_LIMIT}, hard max ${STARTER_HARD_MAX_LIMIT})`,
          },
        },
      },
      async execute(args, ctx) {
        const runtime = getStarterRuntime(ctx);

        let viewDef: McpStarterViewDefinition | undefined;
        let pageId: string;
        let dataSourceKey: string;

        if (args.viewId !== undefined) {
          if (!isNonEmptyString(args.viewId)) {
            throw new McpToolInputError('viewId must be a non-empty string');
          }
          const viewId = args.viewId.trim();
          const allViews = runtime.domainExtension.savedViewsProvider
            ? await runtime.domainExtension.savedViewsProvider.listViews({
                domainId: runtime.domainExtension.domainId,
                principal: runtime.basePrincipal,
              })
            : [];
          viewDef = allViews.find((v) => v.id === viewId);
          if (!viewDef) {
            throw new McpToolInputError(`Unknown view "${viewId}"`, 'UNKNOWN_VIEW');
          }
          pageId = viewDef.pageId;
          dataSourceKey = viewDef.dataSource;
        } else {
          if (!isNonEmptyString(args.pageId) || !isNonEmptyString(args.dataSource)) {
            throw new McpToolInputError(
              'Provide either viewId, or both pageId and dataSource for a structured view snapshot',
            );
          }
          pageId = args.pageId.trim();
          dataSourceKey = args.dataSource.trim();
        }

        if (!isPageAuthorized(pageId, runtime)) {
          throw new McpToolAuthorizationError(
            `Caller is not authorized to access page "${pageId}"`,
            'page_denied',
          );
        }

        const dsAuth = await resolveDataSourceOrThrow(dataSourceKey, runtime, { loadRows: true });
        if (viewDef && !isViewAuthorizedByDataSourcePerm(viewDef.id, runtime.basePrincipal, dsAuth.dsPerm)) {
          throw new McpToolAuthorizationError(
            `Caller is not authorized to access view "${viewDef.id}"`,
            'view_denied',
          );
        }

        const allowedFieldMap = new Map(dsAuth.allowedFields.map((f) => [f.key, f]));

        const baseViewFilters: readonly McpStarterViewFilter[] = viewDef?.filters ?? [];
        const extraFilters: readonly unknown[] =
          args.filters === undefined
            ? []
            : Array.isArray(args.filters)
              ? args.filters
              : (() => {
                  throw new McpToolInputError('filters must be an array');
                })();
        const combinedFilters = parseAndValidateFilters(
          [...baseViewFilters, ...extraFilters],
          allowedFieldMap,
        );

        let columns: readonly McpStarterFieldDescriptor[];
        if (args.columns !== undefined) {
          columns = parseAndValidateColumns(args.columns, dsAuth.allowedFields);
        } else if (viewDef?.columns && viewDef.columns.length > 0) {
          const prunedViewCols = viewDef.columns
            .map((c) => allowedFieldMap.get(c))
            .filter((f): f is McpStarterFieldDescriptor => Boolean(f));
          columns = prunedViewCols.length > 0 ? prunedViewCols : dsAuth.allowedFields;
        } else {
          columns = parseAndValidateColumns(
            undefined,
            dsAuth.allowedFields,
            dsAuth.descriptor.defaultColumns,
          );
        }

        const rawSort: readonly McpStarterViewSort[] | unknown =
          args.sort !== undefined ? args.sort : viewDef?.sort;
        const sortSpecs = parseAndValidateSort(
          rawSort,
          allowedFieldMap,
          dsAuth.descriptor.defaultSort,
        );
        const pagination = resolvePagination(
          args.limit,
          0,
          runtime.maxRows,
          viewDef?.defaultLimit ?? STARTER_DEFAULT_LIMIT,
        );

        const orgCtx = buildCallerOrgContext(runtime);
        const filteredRows = applyNormalizedFilters(dsAuth.rows, combinedFilters, orgCtx);
        const sortedRows = sortRows(filteredRows, sortSpecs);
        const totalCount = sortedRows.length;
        const topRows = sortedRows
          .slice(0, pagination.limit)
          .map((row) => projectRow(row, columns));

        const summary: Record<string, unknown> = {
          totalCount,
        };
        const declaredMetrics: readonly McpStarterViewSummaryMetric[] =
          viewDef?.summaryMetrics ?? [];
        if (declaredMetrics.length > 0) {
          for (const sm of declaredMetrics) {
            if (sm.field && !allowedFieldMap.has(sm.field)) {
              continue;
            }
            const fieldDesc = sm.field ? allowedFieldMap.get(sm.field) : undefined;
            summary[sm.alias] = computeMetricValue(sortedRows, {
              op: sm.op,
              ...(fieldDesc ? { field: fieldDesc } : {}),
              alias: sm.alias,
            });
          }
        } else {
          for (const col of columns) {
            if (isFieldAggregatable(col)) {
              summary[`sum_${col.key}`] = computeMetricValue(sortedRows, {
                op: 'sum',
                field: col,
                alias: `sum_${col.key}`,
              });
            }
          }
        }

        return {
          domainId: runtime.domainExtension.domainId,
          dataVersion: runtime.dataVersion,
          ...(viewDef ? { viewId: viewDef.id, viewName: viewDef.name, kind: viewDef.kind } : { kind: 'adhoc' as const }),
          pageId,
          dataSource: dsAuth.descriptor.key,
          columns: columns.map((c) => c.key),
          summary,
          rows: topRows,
          rowCount: topRows.length,
          totalCount,
          limit: pagination.limit,
          truncated: topRows.length < totalCount || pagination.limitCapped,
          appliedFilters: combinedFilters.map((f) => ({
            field: f.field.key,
            operator: f.operator,
            ...(f.mode ? { mode: f.mode } : {}),
            ...(f.values.length > 0 ? { values: f.values } : {}),
          })),
        };
      },
    },
  ];

  return Object.freeze(tools.map((tool) => Object.freeze(tool)));
}

export function createStarterAuthorizedDataReader(runtime: StarterMcpRuntimeContext): {
  readonly readAuthorizedDataSourceRows: (dataSourceKey: string) => Promise<{
    readonly authorized: boolean;
    readonly rows: readonly Record<string, unknown>[];
  }>;
  readonly readAuthorizedSliceRows: (
    sliceName: string,
    opts?: { readonly dataSourceKey?: string },
  ) => Promise<{
    readonly authorized: boolean;
    readonly rows: readonly Record<string, unknown>[];
  }>;
} {
  const catalog = getEffectiveDataSourceCatalog(runtime.domainExtension);
  const catalogByKey = new Map(catalog.map((ds) => [ds.key, ds]));
  const dsRowCache = new Map<
    string,
    Promise<{ readonly authorized: boolean; readonly rows: readonly Record<string, unknown>[] }>
  >();

  const readAuthorizedDataSourceRows = async (
    dataSourceKey: string,
  ): Promise<{ readonly authorized: boolean; readonly rows: readonly Record<string, unknown>[] }> => {
    const cached = dsRowCache.get(dataSourceKey);
    if (cached) return cached;
    const pending = (async () => {
      const ds = catalogByKey.get(dataSourceKey);
      if (!ds) {
        return { authorized: false, rows: [] };
      }
      const authRes = await resolveDataSourceAuthorization(ds, runtime, { loadRows: true });
      if (!authRes.authorized) {
        return { authorized: false, rows: [] };
      }
      return {
        authorized: true,
        rows: authRes.rows.map((row) => projectRow(row, authRes.allowedFields)),
      };
    })();
    dsRowCache.set(dataSourceKey, pending);
    return pending;
  };

  const readAuthorizedSliceRows = async (
    sliceName: string,
    opts?: { readonly dataSourceKey?: string },
  ): Promise<{ readonly authorized: boolean; readonly rows: readonly Record<string, unknown>[] }> => {
    const matchingDs = opts?.dataSourceKey
      ? catalogByKey.get(opts.dataSourceKey)
      : catalog.find((d) => d.sliceName === sliceName);
    if (matchingDs && matchingDs.sliceName === sliceName && !matchingDs.rowPredicate) {
      return readAuthorizedDataSourceRows(matchingDs.key);
    }
    const slice = (runtime.domainExtension.slices ?? []).find((s) => s.name === sliceName);
    if (!slice) {
      return { authorized: false, rows: [] };
    }
    const synthDs = synthesizeDataSourceForSlice(
      slice,
      runtime.domainExtension,
      opts?.dataSourceKey,
    );
    const authRes = await resolveDataSourceAuthorization(synthDs, runtime, { loadRows: true });
    if (!authRes.authorized) {
      return { authorized: false, rows: [] };
    }
    return {
      authorized: true,
      rows: authRes.rows.map((row) => projectRow(row, authRes.allowedFields)),
    };
  };

  return {
    readAuthorizedDataSourceRows,
    readAuthorizedSliceRows,
  };
}
