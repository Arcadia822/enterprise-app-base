import type {
  OrgFieldGroupMeta,
  OrgHierarchyFieldNode,
  TableColumnSchema,
  TableDataset,
} from "../../../lib/table-schema";
import {
  buildFilterEvaluationContextFromSchema,
  buildOrgHierarchyIndex,
  filterRowsByConditions,
  normalizeFilterCellValues,
  type ActiveFilterCondition,
  type FilterEvaluationContext,
  type OrgHierarchyIndex,
} from "../../../lib/filter-evaluator";

export type FunnelCountMode = "distinct_entity" | "row_count";
export type FunnelValueAgg = "sum" | "avg" | "none";
export type FunnelProgressionMode = "independent" | "cumulative_from_previous";
export type FunnelMetricBasis = "count" | "value";
export type FunnelBreakdownOrgLevel = 1 | 2 | 3;

export const DEFAULT_FUNNEL_BREAKDOWN_ORG_LEVEL: FunnelBreakdownOrgLevel = 1;
export const DEFAULT_UNSPLIT_ORG_GROUP_LABEL = "直属 / 未拆分";

const ORG_UNSPLIT_KEY_PREFIX = "__org_unsplit__:";
const ORG_UNATTRIBUTED_KEY_SUFFIX = "unattributed";
const ORG_PARENT_KEY_SEGMENT = "parent:";
const ORG_PATH_SPLIT_RE = /\s*(?:::|\/|>|→)\s*/;

export interface FunnelStageRule {
  readonly id: string;
  readonly label: string;
  readonly labelZh?: string;
  readonly labelEn?: string;
  readonly shortLabel?: string;
  readonly shortLabelZh?: string;
  readonly shortLabelEn?: string;
  readonly description?: string;
  readonly descriptionZh?: string;
  readonly descriptionEn?: string;
  readonly tableId?: string;
  readonly conditions: readonly ActiveFilterCondition[];
  readonly entityKeyField?: string | null;
  readonly valueField?: string | null;
  readonly secondaryValueField?: string | null;
  readonly tone?: string;
  readonly enabled?: boolean;
}

export interface FunnelSecondaryRatioSpec {
  readonly fromStageId: string;
  readonly toStageId: string;
  readonly basis: FunnelMetricBasis;
  readonly labelZh?: string;
  readonly labelEn?: string;
}

export interface FunnelConfig {
  readonly tableId: string;
  readonly stageField?: string | null;
  readonly entityKeyField: string | null;
  readonly countMode: FunnelCountMode;
  readonly valueField: string | null;
  readonly secondaryValueField?: string | null;
  readonly valueAgg: FunnelValueAgg;
  readonly progressionMode: FunnelProgressionMode;
  readonly stages: readonly FunnelStageRule[];
  readonly breakdownDimension: string | null;
  readonly breakdownOrgLevel?: FunnelBreakdownOrgLevel;
  readonly unsplitOrgGroupLabel?: string;
  readonly breakdownExcludeValues?: readonly string[];
  readonly globalFilters: readonly ActiveFilterCondition[];
  readonly metricBasis: FunnelMetricBasis;
  readonly secondaryRatio?: FunnelSecondaryRatioSpec | null;
  readonly drilldownColumns?: readonly string[];
}

export interface FunnelStageResult {
  readonly stage: FunnelStageRule;
  readonly stageId: string;
  readonly label: string;
  readonly tableId: string;
  readonly count: number;
  readonly value: number;
  readonly secondaryValue: number;
  readonly stepConversionCountPct: number | null;
  readonly stepConversionValuePct: number | null;
  readonly overallConversionCountPct: number | null;
  readonly overallConversionValuePct: number | null;
  readonly dropOffCount: number;
  readonly dropOffValue: number;
  readonly rows: readonly Record<string, unknown>[];
  readonly entityKeys: readonly string[];
  readonly accessDenied: boolean;
}

export interface FunnelBreakdownStageCell {
  readonly stageId: string;
  readonly count: number;
  readonly value: number;
  readonly secondaryValue: number;
  readonly rows?: readonly Record<string, unknown>[];
  readonly accessDenied: boolean;
}

export interface FunnelOrgBreakdownGroupMeta {
  /** Requested org hierarchy grouping depth (1, 2, or 3). */
  readonly level: FunnelBreakdownOrgLevel;
  /** True when this bucket represents a Direct / Unsplit conservation bucket. */
  readonly isUnsplit: boolean;
  /** Canonical org node ID at the requested depth, or null for Direct / Unsplit buckets. */
  readonly nodeId: string | null;
  /** Nearest resolved parent/ancestor org node ID, or null for L1 nodes and unattributed rows. */
  readonly parentNodeId: string | null;
  /** Ordered resolved org node IDs from L1 down to this bucket's deepest resolved node. */
  readonly ancestorPath: readonly string[];
  /** Depth (0..3) of the deepest resolved org node for rows in this bucket (0 = unattributed). */
  readonly resolvedDepth: 0 | 1 | 2 | 3;
}

export interface ResolvedFunnelOrgBreakdownGroup {
  readonly value: string;
  readonly label: string;
  readonly rawKey: string;
  readonly orgGroup: FunnelOrgBreakdownGroupMeta;
}

export interface ParsedFunnelOrgUnsplitGroupKey {
  readonly level: FunnelBreakdownOrgLevel;
  readonly isUnattributed: boolean;
  readonly ancestorPath: readonly string[];
  readonly parentNodeId: string | null;
}

export interface ResolveOrgBreakdownGroupOptions {
  readonly breakdownDimension: string;
  readonly column?: TableColumnSchema;
  readonly orgFieldGroup?: OrgFieldGroupMeta;
  readonly orgNodes?: readonly OrgHierarchyFieldNode[];
  readonly breakdownOrgLevel?: FunnelBreakdownOrgLevel;
  readonly unsplitOrgGroupLabel?: string;
  readonly locale?: string;
  readonly filterContext?: FilterEvaluationContext;
}

export interface FunnelBreakdownRow {
  readonly value: string;
  readonly label: string;
  readonly rawKey?: string;
  readonly orgGroup?: FunnelOrgBreakdownGroupMeta;
  readonly stages: readonly FunnelBreakdownStageCell[];
  readonly overallCountRatePct: number | null;
  readonly overallValueRatePct: number | null;
  readonly secondaryRatioPct: number | null;
}

export interface FunnelEvaluationResult {
  readonly stages: readonly FunnelStageResult[];
  readonly topStage: FunnelStageResult | null;
  readonly finalStage: FunnelStageResult | null;
  readonly overallCountRatePct: number | null;
  readonly overallValueRatePct: number | null;
  readonly bottleneckStage: FunnelStageResult | null;
  readonly secondaryRatioPct: number | null;
  readonly breakdown: readonly FunnelBreakdownRow[];
}

export interface EvaluateFunnelOptions {
  readonly stageAccessDeniedById?: Readonly<Record<string, boolean>>;
  readonly locale?: string;
  readonly filterContext?: FilterEvaluationContext;
  readonly viewerOrgNodeIds?: readonly string[];
}

interface StageUnitEntry {
  readonly row: Record<string, unknown>;
  readonly entityKey: string | null;
  readonly primaryValue: number;
  readonly secondaryValue: number;
}

interface InternalStageEval {
  readonly stage: FunnelStageRule;
  readonly label: string;
  readonly tableId: string;
  readonly accessDenied: boolean;
  readonly matchedRows: readonly Record<string, unknown>[];
  readonly entityKeyField: string | null;
  readonly valueField: string | null;
  readonly secondaryValueField: string | null;
  readonly entries: readonly StageUnitEntry[];
  readonly count: number;
  readonly value: number;
  readonly secondaryValue: number;
  readonly entityKeys: readonly string[];
  readonly entityKeySet: ReadonlySet<string>;
}

function toFiniteNumber(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function readEntityKey(row: Record<string, unknown>, field: string | null): string | null {
  if (!field) return null;
  const raw = row[field];
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  return text ? text : null;
}

function resolveStageLabel(stage: FunnelStageRule, locale?: string): string {
  if (locale?.toLowerCase().startsWith("zh")) {
    return stage.labelZh || stage.label || stage.labelEn || stage.id;
  }
  if (locale) {
    return stage.labelEn || stage.label || stage.labelZh || stage.id;
  }
  return stage.label || stage.labelEn || stage.labelZh || stage.id;
}

function aggregateMetric(values: readonly number[], agg: FunnelValueAgg): number {
  if (agg === "none" || !values.length) return 0;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return agg === "avg" ? sum / values.length : sum;
}

function computeSecondaryRatio(
  getCell: (stageId: string) => { count: number; value: number; accessDenied: boolean } | undefined,
  spec: FunnelSecondaryRatioSpec | null | undefined,
): number | null {
  if (!spec) return null;
  const from = getCell(spec.fromStageId);
  const to = getCell(spec.toStageId);
  if (!from || !to || from.accessDenied || to.accessDenied) return null;
  const denom = spec.basis === "value" ? from.value : from.count;
  const num = spec.basis === "value" ? to.value : to.count;
  return denom > 0 ? (num / denom) * 100 : null;
}

export function normalizeFunnelBreakdownOrgLevel(level: unknown): FunnelBreakdownOrgLevel {
  if (level === 2 || level === "2") return 2;
  if (level === 3 || level === "3") return 3;
  return DEFAULT_FUNNEL_BREAKDOWN_ORG_LEVEL;
}

function resolveUnsplitOrgGroupLabel(raw?: string): string {
  if (typeof raw === "string" && raw.trim()) {
    return raw.trim();
  }
  return DEFAULT_UNSPLIT_ORG_GROUP_LABEL;
}

function formatUnsplitUnattributedKey(level: FunnelBreakdownOrgLevel): string {
  return `${ORG_UNSPLIT_KEY_PREFIX}L${level}:${ORG_UNATTRIBUTED_KEY_SUFFIX}`;
}

function formatUnsplitParentKey(
  level: FunnelBreakdownOrgLevel,
  ancestorPath: readonly string[],
): string {
  if (ancestorPath.length === 0) {
    return formatUnsplitUnattributedKey(level);
  }
  const encoded = ancestorPath.map((segment) => encodeURIComponent(segment)).join("/");
  return `${ORG_UNSPLIT_KEY_PREFIX}L${level}:${ORG_PARENT_KEY_SEGMENT}${encoded}`;
}

export function isFunnelOrgUnsplitGroupKey(key: string): boolean {
  return parseFunnelOrgUnsplitGroupKey(key) !== null;
}

export function parseFunnelOrgUnsplitGroupKey(
  key: string,
): ParsedFunnelOrgUnsplitGroupKey | null {
  if (!key.startsWith(ORG_UNSPLIT_KEY_PREFIX)) return null;
  const rest = key.slice(ORG_UNSPLIT_KEY_PREFIX.length);
  const match = /^L([123]):(.+)$/.exec(rest);
  if (!match) return null;
  const level = Number(match[1]) as FunnelBreakdownOrgLevel;
  const payload = match[2]!;
  if (payload === ORG_UNATTRIBUTED_KEY_SUFFIX) {
    return {
      level,
      isUnattributed: true,
      ancestorPath: [],
      parentNodeId: null,
    };
  }
  if (!payload.startsWith(ORG_PARENT_KEY_SEGMENT)) return null;
  const encodedPath = payload.slice(ORG_PARENT_KEY_SEGMENT.length);
  if (!encodedPath) return null;
  const parts = encodedPath.split("/");
  const ancestorPath: string[] = [];
  for (const part of parts) {
    if (!part) return null;
    try {
      const decoded = decodeURIComponent(part);
      if (!decoded) return null;
      ancestorPath.push(decoded);
    } catch {
      return null;
    }
  }
  if (ancestorPath.length === 0 || ancestorPath.length >= level) return null;
  return {
    level,
    isUnattributed: false,
    ancestorPath,
    parentNodeId: ancestorPath[ancestorPath.length - 1] ?? null,
  };
}

interface OrgChainSegment {
  readonly id: string;
  readonly label: string;
  readonly canonical: boolean;
}

interface ResolvedOrgRowLevels {
  readonly l1: OrgChainSegment | null;
  readonly l2: OrgChainSegment | null;
  readonly l3: OrgChainSegment | null;
}

interface InternalResolvedOrgGroup extends ResolvedFunnelOrgBreakdownGroup {
  readonly ancestorLabels: readonly string[];
}

interface PreparedOrgBreakdownResolver {
  readonly breakdownDimension: string;
  readonly column?: TableColumnSchema;
  readonly orgFieldGroup?: OrgFieldGroupMeta;
  readonly orgNodes: readonly OrgHierarchyFieldNode[];
  readonly orgIndex: OrgHierarchyIndex | null;
  readonly idLowerToId: ReadonlyMap<string, string>;
  readonly parentOf: ReadonlyMap<string, string | null>;
  readonly nodeOrderById: ReadonlyMap<string, number>;
  readonly level: FunnelBreakdownOrgLevel;
  readonly unsplitLabel: string;
  readonly locale?: string;
}

function getLocalizedOrgNodeLabel(node: OrgHierarchyFieldNode, locale?: string): string {
  if (locale?.toLowerCase().startsWith("zh")) {
    return node.labelZh || node.label || node.labelEn || node.id;
  }
  if (locale) {
    return node.labelEn || node.label || node.labelZh || node.id;
  }
  return node.label || node.labelEn || node.labelZh || node.id;
}

function buildAcyclicOrgParentMap(
  nodes: readonly OrgHierarchyFieldNode[],
): {
  readonly idLowerToId: Map<string, string>;
  readonly parentOf: Map<string, string | null>;
  readonly nodeOrderById: Map<string, number>;
} {
  const uniqueIds: string[] = [];
  const idLowerToId = new Map<string, string>();
  const nodeById = new Map<string, OrgHierarchyFieldNode>();
  const nodeOrderById = new Map<string, number>();

  for (const node of nodes) {
    const id = node.id?.trim();
    if (!id || nodeById.has(id)) continue;
    nodeOrderById.set(id, uniqueIds.length);
    uniqueIds.push(id);
    nodeById.set(id, node);
    idLowerToId.set(id.toLowerCase(), id);
  }

  const parentOf = new Map<string, string | null>();
  for (const id of uniqueIds) {
    const node = nodeById.get(id)!;
    const rawParent = typeof node.parentId === "string" ? node.parentId.trim() : "";
    if (!rawParent) {
      parentOf.set(id, null);
      continue;
    }
    const canonicalParent = idLowerToId.get(rawParent.toLowerCase());
    if (!canonicalParent || canonicalParent === id) {
      parentOf.set(id, null);
    } else {
      parentOf.set(id, canonicalParent);
    }
  }

  // Break cycles deterministically by promoting the earliest input-order node in each cycle to root.
  const resolved = new Set<string>();
  for (const id of uniqueIds) {
    if (resolved.has(id)) continue;
    const walkPath: string[] = [];
    const walkIndex = new Map<string, number>();
    let current: string | null = id;

    while (current !== null && !resolved.has(current)) {
      const seenAt = walkIndex.get(current);
      if (seenAt !== undefined) {
        const cycleSlice = walkPath.slice(seenAt);
        let breakId = cycleSlice[0]!;
        let minOrder = nodeOrderById.get(breakId) ?? Number.MAX_SAFE_INTEGER;
        for (let i = 1; i < cycleSlice.length; i += 1) {
          const candidateId = cycleSlice[i]!;
          const candidateOrder = nodeOrderById.get(candidateId) ?? Number.MAX_SAFE_INTEGER;
          if (candidateOrder < minOrder) {
            minOrder = candidateOrder;
            breakId = candidateId;
          }
        }
        parentOf.set(breakId, null);
        break;
      }
      walkIndex.set(current, walkPath.length);
      walkPath.push(current);
      current = parentOf.get(current) ?? null;
    }

    for (const visitedId of walkPath) {
      resolved.add(visitedId);
    }
  }

  return { idLowerToId, parentOf, nodeOrderById };
}

function createPreparedOrgBreakdownResolver(
  options: ResolveOrgBreakdownGroupOptions,
): PreparedOrgBreakdownResolver {
  const { breakdownDimension, column, locale, filterContext } = options;
  const orgFieldGroup =
    options.orgFieldGroup ??
    column?.orgFieldGroup ??
    filterContext?.org?.orgFieldGroupsByField?.[breakdownDimension] ??
    filterContext?.orgFieldGroupsByField?.[breakdownDimension];

  const orgNodes: readonly OrgHierarchyFieldNode[] =
    options.orgNodes && options.orgNodes.length > 0
      ? options.orgNodes
      : orgFieldGroup?.nodes && orgFieldGroup.nodes.length > 0
        ? orgFieldGroup.nodes
        : filterContext?.org?.orgNodes && filterContext.org.orgNodes.length > 0
          ? filterContext.org.orgNodes
          : filterContext?.orgNodes && filterContext.orgNodes.length > 0
            ? filterContext.orgNodes
            : [];

  const orgIndex = orgNodes.length > 0 ? buildOrgHierarchyIndex(orgNodes) : null;
  const { idLowerToId, parentOf, nodeOrderById } = buildAcyclicOrgParentMap(orgNodes);

  return {
    breakdownDimension,
    column,
    orgFieldGroup,
    orgNodes,
    orgIndex,
    idLowerToId,
    parentOf,
    nodeOrderById,
    level: normalizeFunnelBreakdownOrgLevel(options.breakdownOrgLevel),
    unsplitLabel: resolveUnsplitOrgGroupLabel(options.unsplitOrgGroupLabel),
    locale,
  };
}

function formatFallbackSegmentLabel(
  rawToken: string,
  resolver: PreparedOrgBreakdownResolver,
  explicitLabel?: string | null,
): string {
  if (explicitLabel && explicitLabel.trim()) {
    return explicitLabel.trim();
  }
  if (resolver.column?.formatValue) {
    return resolver.column.formatValue(rawToken, resolver.locale);
  }
  return rawToken;
}

function getCanonicalNodeChain(
  canonicalNodeId: string,
  resolver: PreparedOrgBreakdownResolver,
): OrgChainSegment[] {
  const { orgIndex, parentOf, idLowerToId, locale } = resolver;
  if (!orgIndex) return [];
  const startNode = orgIndex.byId.get(canonicalNodeId);
  if (!startNode) return [];

  const chain: OrgChainSegment[] = [];
  const visited = new Set<string>();
  let currentId: string | null = startNode.id;

  while (currentId !== null && !visited.has(currentId)) {
    const node = orgIndex.byId.get(currentId);
    if (!node) break;
    visited.add(currentId);
    chain.unshift({
      id: node.id,
      label: getLocalizedOrgNodeLabel(node, locale),
      canonical: true,
    });
    currentId = parentOf.get(currentId) ?? null;
  }

  if (chain.length === 1 && Array.isArray(startNode.path) && startNode.path.length >= 2) {
    const pathChain: OrgChainSegment[] = [];
    for (const rawSeg of startNode.path) {
      const seg = rawSeg.trim();
      if (!seg) continue;
      const resolvedId = idLowerToId.get(seg.toLowerCase());
      const resolvedNode = resolvedId ? orgIndex.byId.get(resolvedId) : undefined;
      if (resolvedNode) {
        pathChain.push({
          id: resolvedNode.id,
          label: getLocalizedOrgNodeLabel(resolvedNode, locale),
          canonical: true,
        });
      } else {
        const directMatches = orgIndex.resolveTokenToIds(seg);
        if (directMatches.length === 1) {
          const matchedNode = orgIndex.byId.get(directMatches[0]!)!;
          pathChain.push({
            id: matchedNode.id,
            label: getLocalizedOrgNodeLabel(matchedNode, locale),
            canonical: true,
          });
        } else {
          pathChain.push({
            id: seg,
            label: formatFallbackSegmentLabel(seg, resolver),
            canonical: false,
          });
        }
      }
    }
    if (pathChain.length >= 2) {
      const lastSeg = pathChain[pathChain.length - 1];
      if (!lastSeg || lastSeg.id !== startNode.id) {
        pathChain.push({
          id: startNode.id,
          label: getLocalizedOrgNodeLabel(startNode, locale),
          canonical: true,
        });
      }
      return pathChain;
    }
  }

  return chain;
}

function resolveTokenToCanonicalId(
  rawToken: string,
  parentTokens: readonly string[],
  resolver: PreparedOrgBreakdownResolver,
  disambiguationHints?: readonly string[],
): string | null {
  const { orgIndex, idLowerToId, parentOf } = resolver;
  if (!orgIndex) return null;
  const trimmed = rawToken.trim();
  if (!trimmed) return null;

  const normalizedParents = parentTokens.map((t) => t.trim()).filter(Boolean);
  const parentCanonicalIds = new Set<string>();
  for (const parentTok of normalizedParents) {
    const exactParent = idLowerToId.get(parentTok.toLowerCase());
    if (exactParent) {
      parentCanonicalIds.add(exactParent);
    } else {
      for (const resolvedParent of orgIndex.resolveTokenToIds(parentTok)) {
        parentCanonicalIds.add(resolvedParent);
      }
    }
  }

  // 1. Try parent-composed canonical tokens first (matches filter-evaluator conventions).
  if (normalizedParents.length > 0) {
    const parentCandidates = new Set<string>([...normalizedParents, ...parentCanonicalIds]);
    for (const pCandidate of parentCandidates) {
      for (const composed of [
        `${pCandidate}::${trimmed}`,
        `${pCandidate}/${trimmed}`,
        `${pCandidate}.${trimmed}`,
      ]) {
        const hit = orgIndex.resolveTokenToIds(composed);
        if (hit.length === 1) return hit[0]!;
      }
    }
    // Fail closed when explicit parent token(s) were supplied but did not resolve in orgNodes,
    // preventing unscoped child lookups from hijacking an unrelated org branch.
    if (parentCanonicalIds.size === 0) {
      return null;
    }
  }

  // 2. Direct token resolution.
  const exactId = idLowerToId.get(trimmed.toLowerCase());
  const candidates = exactId ? [exactId] : orgIndex.resolveTokenToIds(trimmed);
  if (candidates.length === 0) return null;

  if (parentCanonicalIds.size > 0) {
    const directChildren = candidates.filter((id) => {
      const p = parentOf.get(id);
      return Boolean(p && parentCanonicalIds.has(p));
    });
    if (directChildren.length === 1) return directChildren[0]!;

    const allowedSubtree = orgIndex.expandSelfAndDescendants([...parentCanonicalIds]);
    const strictDescendants = candidates.filter(
      (id) => allowedSubtree.has(id) && !parentCanonicalIds.has(id),
    );
    if (strictDescendants.length === 1) return strictDescendants[0]!;

    // Allow self-match when row redundantly repeats its parent token so caller can deduplicate.
    const selfMatches = candidates.filter((id) => parentCanonicalIds.has(id));
    if (selfMatches.length === 1) return selfMatches[0]!;

    return null;
  }

  if (candidates.length === 1) return candidates[0]!;

  // 3. Disambiguate multiple candidates with optional parent/path/label hints.
  if (disambiguationHints && disambiguationHints.length > 0) {
    const hintIds = new Set<string>();
    for (const hint of disambiguationHints) {
      for (const hId of orgIndex.resolveTokenToIds(hint)) {
        hintIds.add(hId);
      }
    }
    if (hintIds.size > 0) {
      const directParentMatch = candidates.filter((id) => {
        const p = parentOf.get(id);
        return Boolean(p && hintIds.has(p));
      });
      if (directParentMatch.length === 1) return directParentMatch[0]!;
      const hintSubtree = orgIndex.expandSelfAndDescendants([...hintIds]);
      const subtreeMatch = candidates.filter((id) => hintSubtree.has(id) && !hintIds.has(id));
      if (subtreeMatch.length === 1) return subtreeMatch[0]!;
    }
  }

  return null;
}

function extractPathSegments(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) {
    return normalizeFilterCellValues(raw);
  }
  const text = normalizeFilterCellValues(raw)[0] ?? "";
  if (!text) return [];
  return text
    .split(ORG_PATH_SPLIT_RE)
    .map((part) => part.trim())
    .filter(Boolean);
}

function isRedundantSegment(rawToken: string, prev: OrgChainSegment | null): boolean {
  if (!prev) return false;
  const lower = rawToken.trim().toLowerCase();
  return lower === prev.id.toLowerCase() || lower === prev.label.toLowerCase();
}

function resolveChainFromPathTokens(
  rawSegments: readonly string[],
  resolver: PreparedOrgBreakdownResolver,
  fullRawText?: string,
): OrgChainSegment[] {
  if (fullRawText) {
    const fullMatch = resolveTokenToCanonicalId(fullRawText, [], resolver);
    if (fullMatch) {
      return getCanonicalNodeChain(fullMatch, resolver);
    }
  }

  const chain: OrgChainSegment[] = [];
  for (const rawSeg of rawSegments) {
    const prev = chain.length > 0 ? chain[chain.length - 1]! : null;
    if (isRedundantSegment(rawSeg, prev)) continue;

    const parentTokens = prev ? [prev.id] : [];
    const canonicalId = resolveTokenToCanonicalId(rawSeg, parentTokens, resolver);
    if (canonicalId) {
      if (prev && canonicalId === prev.id) continue;
      const canonicalChain = getCanonicalNodeChain(canonicalId, resolver);
      if (canonicalChain.length > chain.length) {
        chain.length = 0;
        chain.push(...canonicalChain);
      } else {
        const node = resolver.orgIndex!.byId.get(canonicalId)!;
        chain.push({
          id: node.id,
          label: getLocalizedOrgNodeLabel(node, resolver.locale),
          canonical: true,
        });
      }
    } else {
      const id = prev ? `${prev.id}::${rawSeg}` : rawSeg;
      chain.push({
        id,
        label: formatFallbackSegmentLabel(rawSeg, resolver),
        canonical: false,
      });
    }
  }

  return chain;
}

function levelsFromChain(chain: readonly OrgChainSegment[]): ResolvedOrgRowLevels {
  return {
    l1: chain[0] ?? null,
    l2: chain[1] ?? null,
    l3: chain[2] ?? null,
  };
}

function resolveRowOrgLevels(
  row: Readonly<Record<string, unknown>>,
  resolver: PreparedOrgBreakdownResolver,
): ResolvedOrgRowLevels {
  const { orgFieldGroup, breakdownDimension } = resolver;

  // Mode 1: Explicit level columns (l1Field / l2Field / l3Field) declared on orgFieldGroup.
  if (orgFieldGroup?.l1Field || orgFieldGroup?.l2Field || orgFieldGroup?.l3Field) {
    const l1SourceField = orgFieldGroup.l1Field ?? orgFieldGroup.nodeIdField;
    const l2SourceField = orgFieldGroup.l2Field ?? orgFieldGroup.subNodeField;
    const l3SourceField = orgFieldGroup.l3Field;

    const rawL1 = normalizeFilterCellValues(row[l1SourceField])[0] ?? null;
    const rawL2 = l2SourceField ? (normalizeFilterCellValues(row[l2SourceField])[0] ?? null) : null;
    const rawL3 = l3SourceField ? (normalizeFilterCellValues(row[l3SourceField])[0] ?? null) : null;
    const labelFallback = orgFieldGroup.labelField
      ? (normalizeFilterCellValues(row[orgFieldGroup.labelField])[0] ?? null)
      : null;

    if (rawL1 || rawL2 || rawL3) {
      let l1: OrgChainSegment | null = null;
      let l2: OrgChainSegment | null = null;
      let l3: OrgChainSegment | null = null;

      if (rawL1) {
        const c1 = resolveTokenToCanonicalId(rawL1, [], resolver);
        if (c1) {
          const ch1 = getCanonicalNodeChain(c1, resolver);
          l1 = ch1[0] ?? null;
          if (!rawL2 && ch1[1]) l2 = ch1[1];
          if (!rawL3 && ch1[2]) l3 = ch1[2];
        } else {
          l1 = {
            id: rawL1,
            label: formatFallbackSegmentLabel(
              rawL1,
              resolver,
              !rawL2 && !rawL3 ? labelFallback : null,
            ),
            canonical: false,
          };
        }
      }

      if (rawL2 && !isRedundantSegment(rawL2, l1)) {
        const c2 = resolveTokenToCanonicalId(rawL2, l1 ? [l1.id] : [], resolver);
        if (c2) {
          if (!l1 || c2 !== l1.id) {
            const ch2 = getCanonicalNodeChain(c2, resolver);
            if (ch2.length >= 2) {
              l1 = l1 ?? ch2[0] ?? null;
              l2 = ch2[1] ?? null;
              if (!rawL3 && ch2[2]) l3 = ch2[2];
            } else {
              l2 = ch2[0] ?? null;
            }
          }
        } else {
          l2 = {
            id: l1 ? `${l1.id}::${rawL2}` : rawL2,
            label: formatFallbackSegmentLabel(rawL2, resolver),
            canonical: false,
          };
        }
      }

      if (rawL3 && !isRedundantSegment(rawL3, l2 ?? l1)) {
        const parentForL3 = l2 ? [l2.id] : l1 ? [l1.id] : [];
        const c3 = resolveTokenToCanonicalId(rawL3, parentForL3, resolver);
        if (c3) {
          if ((!l2 || c3 !== l2.id) && (l2 || !l1 || c3 !== l1.id)) {
            const ch3 = getCanonicalNodeChain(c3, resolver);
            if (ch3.length >= 3) {
              l1 = l1 ?? ch3[0] ?? null;
              l2 = l2 ?? ch3[1] ?? null;
              l3 = ch3[2] ?? null;
            } else if (ch3.length === 2) {
              l1 = l1 ?? ch3[0] ?? null;
              l3 = ch3[1] ?? null;
            } else {
              l3 = ch3[0] ?? null;
            }
          }
        } else {
          const prefix = l2 ? l2.id : l1 ? l1.id : "";
          l3 = {
            id: prefix ? `${prefix}::${rawL3}` : rawL3,
            label: formatFallbackSegmentLabel(rawL3, resolver),
            canonical: false,
          };
        }
      }

      return { l1, l2, l3 };
    }
  }

  // Mode 2: Standard OrgFieldGroupMeta (nodeIdField + subNodeField + pathField + parentField + labelField + nodes).
  const nodeIdTokens = orgFieldGroup
    ? normalizeFilterCellValues(row[orgFieldGroup.nodeIdField])
    : [];
  const subTokens = orgFieldGroup?.subNodeField
    ? normalizeFilterCellValues(row[orgFieldGroup.subNodeField])
    : [];
  const rawPathCell = orgFieldGroup?.pathField ? row[orgFieldGroup.pathField] : undefined;
  const pathSegments = orgFieldGroup?.pathField ? extractPathSegments(rawPathCell) : [];
  const parentToken = orgFieldGroup?.parentField
    ? (normalizeFilterCellValues(row[orgFieldGroup.parentField])[0] ?? null)
    : null;
  const labelToken = orgFieldGroup?.labelField
    ? (normalizeFilterCellValues(row[orgFieldGroup.labelField])[0] ?? null)
    : null;

  const disambiguationHints = [
    ...(parentToken ? [parentToken] : []),
    ...pathSegments,
  ];

  // 2a. subNodeField present: resolve sub-node scoped under nodeIdField first.
  if (subTokens.length > 0) {
    const subToken = subTokens[0]!;
    const resolvedSubId = resolveTokenToCanonicalId(
      subToken,
      nodeIdTokens,
      resolver,
      disambiguationHints,
    );
    if (resolvedSubId) {
      return levelsFromChain(getCanonicalNodeChain(resolvedSubId, resolver));
    }

    // Fallback when subNode is not in orgIndex (or orgIndex is empty): resolve parent chain, then append subToken.
    let baseChain: OrgChainSegment[] = [];
    if (nodeIdTokens.length > 0) {
      const nodeTok = nodeIdTokens[0]!;
      const resolvedNodeId = resolveTokenToCanonicalId(nodeTok, [], resolver, disambiguationHints);
      if (resolvedNodeId) {
        baseChain = getCanonicalNodeChain(resolvedNodeId, resolver);
      } else if (pathSegments.length >= 2) {
        baseChain = resolveChainFromPathTokens(
          pathSegments,
          resolver,
          typeof rawPathCell === "string" ? rawPathCell : undefined,
        );
      } else {
        baseChain = [
          {
            id: nodeTok,
            label: formatFallbackSegmentLabel(nodeTok, resolver, labelToken),
            canonical: false,
          },
        ];
      }
    } else if (pathSegments.length > 0) {
      baseChain = resolveChainFromPathTokens(
        pathSegments,
        resolver,
        typeof rawPathCell === "string" ? rawPathCell : undefined,
      );
    }

    if (baseChain.length > 0) {
      const last = baseChain[baseChain.length - 1]!;
      if (!isRedundantSegment(subToken, last)) {
        baseChain = [
          ...baseChain,
          {
            id: `${last.id}::${subToken}`,
            label: formatFallbackSegmentLabel(subToken, resolver),
            canonical: false,
          },
        ];
      }
      return levelsFromChain(baseChain);
    }

    const directSubId = resolveTokenToCanonicalId(subToken, [], resolver, disambiguationHints);
    if (directSubId) {
      return levelsFromChain(getCanonicalNodeChain(directSubId, resolver));
    }
    return levelsFromChain([
      {
        id: subToken,
        label: formatFallbackSegmentLabel(subToken, resolver),
        canonical: false,
      },
    ]);
  }

  // 2b. nodeIdField present without subNodeField.
  if (nodeIdTokens.length > 0) {
    const nodeTok = nodeIdTokens[0]!;
    const explicitParents =
      parentToken && parentToken.toLowerCase() !== nodeTok.toLowerCase()
        ? [parentToken]
        : [];
    const resolvedNodeId = resolveTokenToCanonicalId(
      nodeTok,
      explicitParents,
      resolver,
      disambiguationHints,
    );
    if (resolvedNodeId) {
      return levelsFromChain(getCanonicalNodeChain(resolvedNodeId, resolver));
    }

    if (pathSegments.length >= 2) {
      return levelsFromChain(
        resolveChainFromPathTokens(
          pathSegments,
          resolver,
          typeof rawPathCell === "string" ? rawPathCell : undefined,
        ),
      );
    }

    if (parentToken && parentToken.toLowerCase() !== nodeTok.toLowerCase()) {
      const resolvedParentId = resolveTokenToCanonicalId(parentToken, [], resolver);
      const parentChain: OrgChainSegment[] = resolvedParentId
        ? getCanonicalNodeChain(resolvedParentId, resolver)
        : [
            {
              id: parentToken,
              label: formatFallbackSegmentLabel(parentToken, resolver),
              canonical: false,
            },
          ];
      const lastParent = parentChain[parentChain.length - 1]!;
      return levelsFromChain([
        ...parentChain,
        {
          id: `${lastParent.id}::${nodeTok}`,
          label: formatFallbackSegmentLabel(nodeTok, resolver, labelToken),
          canonical: false,
        },
      ]);
    }

    return levelsFromChain([
      {
        id: nodeTok,
        label: formatFallbackSegmentLabel(nodeTok, resolver, labelToken),
        canonical: false,
      },
    ]);
  }

  // 2c. pathField present.
  if (pathSegments.length > 0) {
    return levelsFromChain(
      resolveChainFromPathTokens(
        pathSegments,
        resolver,
        typeof rawPathCell === "string" ? rawPathCell : undefined,
      ),
    );
  }

  // 2d. labelField present.
  if (labelToken) {
    const resolvedLabelId = resolveTokenToCanonicalId(labelToken, [], resolver, disambiguationHints);
    if (resolvedLabelId) {
      return levelsFromChain(getCanonicalNodeChain(resolvedLabelId, resolver));
    }
    return levelsFromChain([
      {
        id: labelToken,
        label: labelToken,
        canonical: false,
      },
    ]);
  }

  // 2e. Fallback directly to row[breakdownDimension].
  const rawFallback = row[breakdownDimension];
  if (Array.isArray(rawFallback)) {
    const arrTokens = normalizeFilterCellValues(rawFallback);
    if (arrTokens.length > 0) {
      return levelsFromChain(resolveChainFromPathTokens(arrTokens, resolver));
    }
    return { l1: null, l2: null, l3: null };
  }

  const fallbackToken = normalizeFilterCellValues(rawFallback)[0] ?? null;
  if (fallbackToken) {
    const resolvedId = resolveTokenToCanonicalId(fallbackToken, [], resolver, disambiguationHints);
    if (resolvedId) {
      return levelsFromChain(getCanonicalNodeChain(resolvedId, resolver));
    }
    return levelsFromChain([
      {
        id: fallbackToken,
        label: formatFallbackSegmentLabel(fallbackToken, resolver),
        canonical: false,
      },
    ]);
  }

  return { l1: null, l2: null, l3: null };
}

function resolveRowOrgGroupWithPrepared(
  row: Readonly<Record<string, unknown>>,
  resolver: PreparedOrgBreakdownResolver,
): InternalResolvedOrgGroup {
  const { level, unsplitLabel } = resolver;
  const levels = resolveRowOrgLevels(row, resolver);

  if (level === 1) {
    if (levels.l1) {
      return {
        value: levels.l1.id,
        label: levels.l1.label,
        rawKey: levels.l1.id,
        ancestorLabels: [levels.l1.label],
        orgGroup: {
          level: 1,
          isUnsplit: false,
          nodeId: levels.l1.id,
          parentNodeId: null,
          ancestorPath: [levels.l1.id],
          resolvedDepth: 1,
        },
      };
    }
    const key = formatUnsplitUnattributedKey(1);
    return {
      value: key,
      label: unsplitLabel,
      rawKey: key,
      ancestorLabels: [],
      orgGroup: {
        level: 1,
        isUnsplit: true,
        nodeId: null,
        parentNodeId: null,
        ancestorPath: [],
        resolvedDepth: 0,
      },
    };
  }

  if (level === 2) {
    if (levels.l2) {
      const ancestorPath = levels.l1 ? [levels.l1.id, levels.l2.id] : [levels.l2.id];
      const ancestorLabels = levels.l1 ? [levels.l1.label, levels.l2.label] : [levels.l2.label];
      return {
        value: levels.l2.id,
        label: levels.l2.label,
        rawKey: levels.l2.id,
        ancestorLabels,
        orgGroup: {
          level: 2,
          isUnsplit: false,
          nodeId: levels.l2.id,
          parentNodeId: levels.l1?.id ?? null,
          ancestorPath,
          resolvedDepth: 2,
        },
      };
    }
    if (levels.l1) {
      const ancestorPath = [levels.l1.id];
      const key = formatUnsplitParentKey(2, ancestorPath);
      return {
        value: key,
        label: `${levels.l1.label} · ${unsplitLabel}`,
        rawKey: key,
        ancestorLabels: [levels.l1.label],
        orgGroup: {
          level: 2,
          isUnsplit: true,
          nodeId: null,
          parentNodeId: levels.l1.id,
          ancestorPath,
          resolvedDepth: 1,
        },
      };
    }
    const key = formatUnsplitUnattributedKey(2);
    return {
      value: key,
      label: unsplitLabel,
      rawKey: key,
      ancestorLabels: [],
      orgGroup: {
        level: 2,
        isUnsplit: true,
        nodeId: null,
        parentNodeId: null,
        ancestorPath: [],
        resolvedDepth: 0,
      },
    };
  }

  // level === 3
  if (levels.l3) {
    const ancestorPath: string[] = [];
    const ancestorLabels: string[] = [];
    if (levels.l1) {
      ancestorPath.push(levels.l1.id);
      ancestorLabels.push(levels.l1.label);
    }
    if (levels.l2) {
      ancestorPath.push(levels.l2.id);
      ancestorLabels.push(levels.l2.label);
    }
    ancestorPath.push(levels.l3.id);
    ancestorLabels.push(levels.l3.label);
    return {
      value: levels.l3.id,
      label: levels.l3.label,
      rawKey: levels.l3.id,
      ancestorLabels,
      orgGroup: {
        level: 3,
        isUnsplit: false,
        nodeId: levels.l3.id,
        parentNodeId: levels.l2?.id ?? levels.l1?.id ?? null,
        ancestorPath,
        resolvedDepth: 3,
      },
    };
  }

  if (levels.l2) {
    const ancestorPath = levels.l1 ? [levels.l1.id, levels.l2.id] : [levels.l2.id];
    const ancestorLabels = levels.l1 ? [levels.l1.label, levels.l2.label] : [levels.l2.label];
    const key = formatUnsplitParentKey(3, ancestorPath);
    return {
      value: key,
      label: `${levels.l2.label} · ${unsplitLabel}`,
      rawKey: key,
      ancestorLabels,
      orgGroup: {
        level: 3,
        isUnsplit: true,
        nodeId: null,
        parentNodeId: levels.l2.id,
        ancestorPath,
        resolvedDepth: 2,
      },
    };
  }

  if (levels.l1) {
    const ancestorPath = [levels.l1.id];
    const key = formatUnsplitParentKey(3, ancestorPath);
    return {
      value: key,
      label: `${levels.l1.label} · ${unsplitLabel}`,
      rawKey: key,
      ancestorLabels: [levels.l1.label],
      orgGroup: {
        level: 3,
        isUnsplit: true,
        nodeId: null,
        parentNodeId: levels.l1.id,
        ancestorPath,
        resolvedDepth: 1,
      },
    };
  }

  const key = formatUnsplitUnattributedKey(3);
  return {
    value: key,
    label: unsplitLabel,
    rawKey: key,
    ancestorLabels: [],
    orgGroup: {
      level: 3,
      isUnsplit: true,
      nodeId: null,
      parentNodeId: null,
      ancestorPath: [],
      resolvedDepth: 0,
    },
  };
}

/**
 * Resolves a single row into its deterministic `org_hierarchy` funnel breakdown bucket
 * at the requested depth (`1 | 2 | 3`), routing shallow or missing-org rows into an
 * explicit Direct / Unsplit conservation bucket so `Σgroups === total` always holds.
 */
export function resolveRowOrgHierarchyBreakdownGroup(
  row: Readonly<Record<string, unknown>>,
  options: ResolveOrgBreakdownGroupOptions,
): ResolvedFunnelOrgBreakdownGroup {
  const prepared = createPreparedOrgBreakdownResolver(options);
  const { value, label, rawKey, orgGroup } = resolveRowOrgGroupWithPrepared(row, prepared);
  return { value, label, rawKey, orgGroup };
}

/**
 * Row-level drilldown predicate: returns `true` iff `row` belongs to the exact
 * `org_hierarchy` breakdown group (L1, L2, L3, parent-qualified Direct / Unsplit,
 * or unattributed Direct / Unsplit) identified by `targetGroupOrKey`.
 */
export function matchesFunnelOrgBreakdownGroup(
  row: Readonly<Record<string, unknown>>,
  targetGroupOrKey:
    | string
    | Pick<FunnelBreakdownRow, "value" | "orgGroup">
    | Pick<ResolvedFunnelOrgBreakdownGroup, "value" | "orgGroup">,
  options: ResolveOrgBreakdownGroupOptions,
): boolean {
  const targetKey = typeof targetGroupOrKey === "string" ? targetGroupOrKey : targetGroupOrKey.value;
  const inferredLevel =
    options.breakdownOrgLevel ??
    (typeof targetGroupOrKey === "string"
      ? parseFunnelOrgUnsplitGroupKey(targetGroupOrKey)?.level
      : targetGroupOrKey.orgGroup?.level);
  const prepared = createPreparedOrgBreakdownResolver({
    ...options,
    ...(inferredLevel !== undefined ? { breakdownOrgLevel: inferredLevel } : {}),
  });
  return resolveRowOrgGroupWithPrepared(row, prepared).value === targetKey;
}

/**
 * Filters a list of rows to those matching an exact `org_hierarchy` breakdown bucket
 * (for DrilldownModal / bar-click reconciliation).
 */
export function filterRowsByFunnelOrgBreakdownGroup<
  TRow extends Readonly<Record<string, unknown>>,
>(
  rows: readonly TRow[],
  targetGroupOrKey:
    | string
    | Pick<FunnelBreakdownRow, "value" | "orgGroup">
    | Pick<ResolvedFunnelOrgBreakdownGroup, "value" | "orgGroup">,
  options: ResolveOrgBreakdownGroupOptions,
): TRow[] {
  const targetKey = typeof targetGroupOrKey === "string" ? targetGroupOrKey : targetGroupOrKey.value;
  const inferredLevel =
    options.breakdownOrgLevel ??
    (typeof targetGroupOrKey === "string"
      ? parseFunnelOrgUnsplitGroupKey(targetGroupOrKey)?.level
      : targetGroupOrKey.orgGroup?.level);
  const prepared = createPreparedOrgBreakdownResolver({
    ...options,
    ...(inferredLevel !== undefined ? { breakdownOrgLevel: inferredLevel } : {}),
  });
  return rows.filter((row) => resolveRowOrgGroupWithPrepared(row, prepared).value === targetKey);
}

function buildStageUnitEntries(params: {
  readonly rows: readonly Record<string, unknown>[];
  readonly countMode: FunnelCountMode;
  readonly valueAgg: FunnelValueAgg;
  readonly entityKeyField: string | null;
  readonly valueField: string | null;
  readonly secondaryValueField: string | null;
}): {
  readonly entries: StageUnitEntry[];
  readonly entityKeySet: Set<string>;
} {
  const { rows, countMode, valueAgg, entityKeyField, valueField, secondaryValueField } = params;
  const entries: StageUnitEntry[] = [];
  const entityKeySet = new Set<string>();

  if (countMode === "distinct_entity" && entityKeyField) {
    const groups = new Map<string, { rows: Record<string, unknown>[]; nonEmptyKey: string | null }>();
    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx]!;
      const entityKey = readEntityKey(row, entityKeyField);
      const bucketKey = entityKey !== null ? `k:${entityKey}` : `r:${idx}`;
      if (entityKey !== null) entityKeySet.add(entityKey);
      const existing = groups.get(bucketKey);
      if (existing) {
        existing.rows.push(row);
      } else {
        groups.set(bucketKey, { rows: [row], nonEmptyKey: entityKey });
      }
    }

    for (const group of groups.values()) {
      const primaryVals =
        valueAgg !== "none" && valueField
          ? group.rows.map((r) => toFiniteNumber(r[valueField]))
          : [];
      const secondaryVals =
        valueAgg !== "none" && secondaryValueField
          ? group.rows.map((r) => toFiniteNumber(r[secondaryValueField]))
          : [];
      const primaryValue = aggregateMetric(primaryVals, valueAgg);
      const secondaryValue = aggregateMetric(secondaryVals, valueAgg);

      let entryRow = group.rows[0]!;
      if (group.rows.length > 1) {
        const cloned: Record<string, unknown> = { ...entryRow };
        if (valueField && valueAgg !== "none") {
          cloned[valueField] = primaryValue;
        }
        if (secondaryValueField && valueAgg !== "none") {
          cloned[secondaryValueField] = secondaryValue;
        }
        entryRow = cloned;
      }

      entries.push({
        row: entryRow,
        entityKey: group.nonEmptyKey,
        primaryValue,
        secondaryValue,
      });
    }
  } else {
    for (const row of rows) {
      const entityKey = readEntityKey(row, entityKeyField);
      if (entityKey !== null) entityKeySet.add(entityKey);
      entries.push({
        row,
        entityKey,
        primaryValue: valueAgg !== "none" && valueField ? toFiniteNumber(row[valueField]) : 0,
        secondaryValue:
          valueAgg !== "none" && secondaryValueField ? toFiniteNumber(row[secondaryValueField]) : 0,
      });
    }
  }

  return { entries, entityKeySet };
}

export function evaluateFunnel(
  tablesById: Readonly<Record<string, TableDataset>>,
  config: FunnelConfig,
  options?: EvaluateFunnelOptions,
): FunnelEvaluationResult {
  const tableCount = Object.keys(tablesById).length;
  const activeStages = config.stages.filter((stage) => stage.enabled !== false);

  interface RawStagePrep {
    readonly stage: FunnelStageRule;
    readonly label: string;
    readonly tableId: string;
    readonly accessDenied: boolean;
    readonly rawMatchedRows: readonly Record<string, unknown>[];
    readonly entityKeyField: string | null;
    readonly valueField: string | null;
    readonly secondaryValueField: string | null;
  }

  const rawPreps: RawStagePrep[] = activeStages.map((stage) => {
    const tableId = stage.tableId || config.tableId;
    const dataset = tablesById[tableId];
    const accessDenied = Boolean(options?.stageAccessDeniedById?.[stage.id] ?? dataset?.accessDenied);
    const label = resolveStageLabel(stage, options?.locale);

    if (accessDenied || !dataset) {
      return {
        stage,
        label,
        tableId,
        accessDenied: true,
        rawMatchedRows: [],
        entityKeyField: null,
        valueField: null,
        secondaryValueField: null,
      };
    }

    const schemaIds = new Set(dataset.schema.map((col) => col.id));
    const applicableGlobalFilters =
      tableCount <= 1
        ? config.globalFilters
        : config.globalFilters.filter((cond) => schemaIds.has(cond.field));

    const schemaFilterContext = buildFilterEvaluationContextFromSchema(dataset.schema, {
      viewerOrgNodeIds:
        options?.viewerOrgNodeIds ??
        options?.filterContext?.org?.viewerOrgNodeIds ??
        options?.filterContext?.viewerOrgNodeIds,
      orgNodes:
        options?.filterContext?.org?.orgNodes ?? options?.filterContext?.orgNodes,
    });
    const mergedOrgFieldGroups = {
      ...(schemaFilterContext.orgFieldGroupsByField ?? {}),
      ...(options?.filterContext?.orgFieldGroupsByField ?? {}),
      ...(options?.filterContext?.org?.orgFieldGroupsByField ?? {}),
    };
    const stageFilterContext: FilterEvaluationContext = {
      ...schemaFilterContext,
      ...(Object.keys(mergedOrgFieldGroups).length > 0
        ? { orgFieldGroupsByField: mergedOrgFieldGroups }
        : {}),
    };

    const globalFiltered = filterRowsByConditions(
      dataset.rows,
      applicableGlobalFilters,
      undefined,
      stageFilterContext,
    );
    const rawMatchedRows = filterRowsByConditions(
      globalFiltered,
      stage.conditions,
      undefined,
      stageFilterContext,
    );

    const entityKeyField =
      config.countMode === "row_count"
        ? null
        : stage.entityKeyField !== undefined
          ? stage.entityKeyField
          : (config.entityKeyField ?? dataset.defaultEntityKey ?? null);
    const valueField =
      stage.valueField !== undefined
        ? stage.valueField
        : (config.valueField ?? dataset.defaultValueField ?? null);
    const secondaryValueField =
      stage.secondaryValueField !== undefined
        ? stage.secondaryValueField
        : (config.secondaryValueField ?? null);

    return {
      stage,
      label,
      tableId,
      accessDenied: false,
      rawMatchedRows,
      entityKeyField,
      valueField,
      secondaryValueField,
    };
  });

  const internalStages: InternalStageEval[] = [];

  for (let i = 0; i < rawPreps.length; i += 1) {
    const prep = rawPreps[i]!;
    if (prep.accessDenied) {
      internalStages.push({
        stage: prep.stage,
        label: prep.label,
        tableId: prep.tableId,
        accessDenied: true,
        matchedRows: [],
        entityKeyField: null,
        valueField: null,
        secondaryValueField: null,
        entries: [],
        count: 0,
        value: 0,
        secondaryValue: 0,
        entityKeys: [],
        entityKeySet: new Set(),
      });
      continue;
    }

    let matchedRows: readonly Record<string, unknown>[] = prep.rawMatchedRows;

    if (config.progressionMode === "cumulative_from_previous") {
      if (config.countMode === "distinct_entity" && prep.entityKeyField) {
        if (i > 0) {
          const prev = internalStages[i - 1]!;
          const prevSet = prev.entityKeySet;
          matchedRows = matchedRows.filter((row) => {
            const key = readEntityKey(row, prep.entityKeyField);
            return key !== null && prevSet.has(key);
          });
        }
      } else {
        // Row-based single-stage-field cumulative mode: a record currently at stage j >= i
        // has passed through stage i, so stage i aggregates the deduplicated union of stages i..n-1.
        const seen = new Set<Record<string, unknown>>();
        const cumulative: Record<string, unknown>[] = [];
        for (let j = i; j < rawPreps.length; j += 1) {
          const later = rawPreps[j]!;
          if (later.accessDenied || later.tableId !== prep.tableId) continue;
          for (const row of later.rawMatchedRows) {
            if (!seen.has(row)) {
              seen.add(row);
              cumulative.push(row);
            }
          }
        }
        matchedRows = cumulative;
      }
    }

    const { entries, entityKeySet } = buildStageUnitEntries({
      rows: matchedRows,
      countMode: config.countMode,
      valueAgg: config.valueAgg,
      entityKeyField: prep.entityKeyField,
      valueField: prep.valueField,
      secondaryValueField: prep.secondaryValueField,
    });

    const count = entries.length;
    const value = aggregateMetric(
      entries.map((e) => e.primaryValue),
      config.valueAgg,
    );
    const secondaryValue = aggregateMetric(
      entries.map((e) => e.secondaryValue),
      config.valueAgg,
    );

    internalStages.push({
      stage: prep.stage,
      label: prep.label,
      tableId: prep.tableId,
      accessDenied: false,
      matchedRows,
      entityKeyField: prep.entityKeyField,
      valueField: prep.valueField,
      secondaryValueField: prep.secondaryValueField,
      entries,
      count,
      value,
      secondaryValue,
      entityKeys: [...entityKeySet],
      entityKeySet,
    });
  }

  const topInternal = internalStages[0] ?? null;
  const stages: FunnelStageResult[] = internalStages.map((curr, idx) => {
    if (curr.accessDenied) {
      return {
        stage: curr.stage,
        stageId: curr.stage.id,
        label: curr.label,
        tableId: curr.tableId,
        count: 0,
        value: 0,
        secondaryValue: 0,
        stepConversionCountPct: null,
        stepConversionValuePct: null,
        overallConversionCountPct: null,
        overallConversionValuePct: null,
        dropOffCount: 0,
        dropOffValue: 0,
        rows: [],
        entityKeys: [],
        accessDenied: true,
      };
    }

    const prev = idx > 0 ? internalStages[idx - 1]! : null;
    const stepConversionCountPct =
      idx === 0
        ? curr.count > 0
          ? 100
          : null
        : prev && !prev.accessDenied && prev.count > 0
          ? (curr.count / prev.count) * 100
          : null;
    const stepConversionValuePct =
      idx === 0
        ? curr.value > 0
          ? 100
          : null
        : prev && !prev.accessDenied && prev.value > 0
          ? (curr.value / prev.value) * 100
          : null;
    const overallConversionCountPct =
      idx === 0
        ? curr.count > 0
          ? 100
          : null
        : topInternal && !topInternal.accessDenied && topInternal.count > 0
          ? (curr.count / topInternal.count) * 100
          : null;
    const overallConversionValuePct =
      idx === 0
        ? curr.value > 0
          ? 100
          : null
        : topInternal && !topInternal.accessDenied && topInternal.value > 0
          ? (curr.value / topInternal.value) * 100
          : null;
    const dropOffCount =
      idx > 0 && prev && !prev.accessDenied ? Math.max(0, prev.count - curr.count) : 0;
    const dropOffValue =
      idx > 0 && prev && !prev.accessDenied ? Math.max(0, prev.value - curr.value) : 0;

    return {
      stage: curr.stage,
      stageId: curr.stage.id,
      label: curr.label,
      tableId: curr.tableId,
      count: curr.count,
      value: curr.value,
      secondaryValue: curr.secondaryValue,
      stepConversionCountPct,
      stepConversionValuePct,
      overallConversionCountPct,
      overallConversionValuePct,
      dropOffCount,
      dropOffValue,
      rows: curr.entries.map((e) => e.row),
      entityKeys: curr.entityKeys,
      accessDenied: false,
    };
  });

  const topStage = stages[0] ?? null;
  const finalStage = stages.length ? stages[stages.length - 1]! : null;
  const overallCountRatePct =
    topStage && finalStage && !topStage.accessDenied && !finalStage.accessDenied && topStage.count > 0
      ? (finalStage.count / topStage.count) * 100
      : null;
  const overallValueRatePct =
    topStage && finalStage && !topStage.accessDenied && !finalStage.accessDenied && topStage.value > 0
      ? (finalStage.value / topStage.value) * 100
      : null;

  let bottleneckStage: FunnelStageResult | null = null;
  let lowestStepRate = Infinity;
  for (let i = 1; i < stages.length; i += 1) {
    const candidate = stages[i]!;
    if (candidate.accessDenied) continue;
    const rate =
      config.metricBasis === "value"
        ? candidate.stepConversionValuePct
        : candidate.stepConversionCountPct;
    if (rate !== null && Number.isFinite(rate) && rate < lowestStepRate) {
      lowestStepRate = rate;
      bottleneckStage = candidate;
    }
  }

  const stageById = new Map(stages.map((s) => [s.stageId, s]));
  const secondaryRatioPct = computeSecondaryRatio(
    (id) => stageById.get(id),
    config.secondaryRatio,
  );

  const breakdown: FunnelBreakdownRow[] = [];
  const breakdownDim = config.breakdownDimension;
  if (breakdownDim) {
    const excludeSet = new Set(config.breakdownExcludeValues ?? []);
    const primaryTable = tablesById[config.tableId];
    const primaryBreakdownCol: TableColumnSchema | undefined = primaryTable?.schema.find(
      (col) => col.id === breakdownDim,
    );
    const contextOrgFieldGroup =
      options?.filterContext?.org?.orgFieldGroupsByField?.[breakdownDim] ??
      options?.filterContext?.orgFieldGroupsByField?.[breakdownDim];

    let detectedOrgBreakdownCol: TableColumnSchema | undefined =
      primaryBreakdownCol && (primaryBreakdownCol.type === "org_hierarchy" || primaryBreakdownCol.orgFieldGroup)
        ? primaryBreakdownCol
        : undefined;
    if (!detectedOrgBreakdownCol) {
      for (const internal of internalStages) {
        if (internal.accessDenied) continue;
        const stageCol = tablesById[internal.tableId]?.schema.find((col) => col.id === breakdownDim);
        if (stageCol && (stageCol.type === "org_hierarchy" || stageCol.orgFieldGroup)) {
          detectedOrgBreakdownCol = stageCol;
          break;
        }
      }
    }

    const isOrgHierarchyBreakdown = Boolean(detectedOrgBreakdownCol || contextOrgFieldGroup);

    if (isOrgHierarchyBreakdown) {
      const targetLevel = normalizeFunnelBreakdownOrgLevel(config.breakdownOrgLevel);
      const unsplitLabel = resolveUnsplitOrgGroupLabel(config.unsplitOrgGroupLabel);
      const compareLocale = options?.locale?.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
      const fallbackOrgFieldGroup =
        detectedOrgBreakdownCol?.orgFieldGroup ?? contextOrgFieldGroup;
      const fallbackOrgNodes =
        fallbackOrgFieldGroup?.nodes ??
        options?.filterContext?.org?.orgNodes ??
        options?.filterContext?.orgNodes;

      const resolverByTableId = new Map<string, PreparedOrgBreakdownResolver>();
      const getStageResolver = (tableId: string): PreparedOrgBreakdownResolver => {
        const cached = resolverByTableId.get(tableId);
        if (cached) return cached;
        const stageTable = tablesById[tableId];
        const stageCol =
          stageTable?.schema.find((col) => col.id === breakdownDim) ?? detectedOrgBreakdownCol;
        const mergedOrgFieldGroup = stageCol?.orgFieldGroup ?? fallbackOrgFieldGroup;
        const mergedOrgNodes =
          mergedOrgFieldGroup?.nodes && mergedOrgFieldGroup.nodes.length > 0
            ? mergedOrgFieldGroup.nodes
            : fallbackOrgNodes;
        const created = createPreparedOrgBreakdownResolver({
          breakdownDimension: breakdownDim,
          column: stageCol,
          orgFieldGroup: mergedOrgFieldGroup,
          orgNodes: mergedOrgNodes,
          breakdownOrgLevel: targetLevel,
          unsplitOrgGroupLabel: unsplitLabel,
          locale: options?.locale,
          filterContext: options?.filterContext,
        });
        resolverByTableId.set(tableId, created);
        return created;
      };

      const groupMetaByKey = new Map<string, InternalResolvedOrgGroup>();
      const stageBucketsByStageIndex: Map<string, StageUnitEntry[]>[] = internalStages.map(
        (internal) => {
          const buckets = new Map<string, StageUnitEntry[]>();
          if (internal.accessDenied) return buckets;
          const resolver = getStageResolver(internal.tableId);
          for (const entry of internal.entries) {
            const resolved = resolveRowOrgGroupWithPrepared(entry.row, resolver);
            if (
              excludeSet.size > 0 &&
              (excludeSet.has(resolved.value) ||
                excludeSet.has(resolved.label) ||
                (resolved.orgGroup.nodeId !== null && excludeSet.has(resolved.orgGroup.nodeId)))
            ) {
              continue;
            }
            if (!groupMetaByKey.has(resolved.value)) {
              groupMetaByKey.set(resolved.value, resolved);
            }
            const bucket = buckets.get(resolved.value);
            if (bucket) {
              bucket.push(entry);
            } else {
              buckets.set(resolved.value, [entry]);
            }
          }
          return buckets;
        },
      );

      // Disambiguate display labels when distinct org branches share the same short label.
      const labelCounts = new Map<string, number>();
      for (const meta of groupMetaByKey.values()) {
        labelCounts.set(meta.label, (labelCounts.get(meta.label) ?? 0) + 1);
      }

      const displayLabelByKey = new Map<string, string>();
      for (const [key, meta] of groupMetaByKey.entries()) {
        if ((labelCounts.get(meta.label) ?? 0) > 1 && meta.ancestorLabels.length >= 2) {
          const fullPathLabel = meta.ancestorLabels.join(" / ");
          displayLabelByKey.set(
            key,
            meta.orgGroup.isUnsplit ? `${fullPathLabel} · ${unsplitLabel}` : fullPathLabel,
          );
        } else {
          displayLabelByKey.set(key, meta.label);
        }
      }

      const primaryResolver = getStageResolver(config.tableId);
      const valueOrder = (detectedOrgBreakdownCol ?? primaryBreakdownCol)?.valueOrder ?? [];
      const valueOrderRank = new Map<string, number>();
      valueOrder.forEach((v, idx) => valueOrderRank.set(v, idx));

      const getBucketRank = (meta: InternalResolvedOrgGroup): number => {
        const directRank = valueOrderRank.get(meta.value);
        if (directRank !== undefined) return directRank;
        const labelRank = valueOrderRank.get(meta.label);
        if (labelRank !== undefined) return labelRank;
        if (meta.orgGroup.nodeId !== null) {
          const nodeOrder = primaryResolver.nodeOrderById.get(meta.orgGroup.nodeId);
          if (nodeOrder !== undefined) return valueOrder.length + nodeOrder;
        }
        if (meta.orgGroup.parentNodeId !== null) {
          const parentOrder = primaryResolver.nodeOrderById.get(meta.orgGroup.parentNodeId);
          if (parentOrder !== undefined) return valueOrder.length + parentOrder;
        }
        return Number.MAX_SAFE_INTEGER;
      };

      // oxlint-disable-next-line unicorn/no-array-sort -- package tsconfig targets ES2022 without Array#toSorted
      const orderedGroupKeys = [...groupMetaByKey.keys()].sort((aKey, bKey) => {
        const aMeta = groupMetaByKey.get(aKey)!;
        const bMeta = groupMetaByKey.get(bKey)!;
        // 1. Resolved org nodes first, then parent-qualified unsplit, then unattributed last.
        const aTier = !aMeta.orgGroup.isUnsplit ? 0 : aMeta.orgGroup.resolvedDepth > 0 ? 1 : 2;
        const bTier = !bMeta.orgGroup.isUnsplit ? 0 : bMeta.orgGroup.resolvedDepth > 0 ? 1 : 2;
        if (aTier !== bTier) return aTier - bTier;

        // 2. Deeper parent-qualified unsplit buckets before shallower ones (e.g. L2 unsplit before L1 unsplit at L3).
        if (aTier === 1 && aMeta.orgGroup.resolvedDepth !== bMeta.orgGroup.resolvedDepth) {
          return bMeta.orgGroup.resolvedDepth - aMeta.orgGroup.resolvedDepth;
        }

        // 3. Schema valueOrder / orgNodes declaration order.
        const aRank = getBucketRank(aMeta);
        const bRank = getBucketRank(bMeta);
        if (aRank !== bRank) return aRank - bRank;

        // 4. Deterministic locale-aware label order, then key tie-break.
        const aLabel = displayLabelByKey.get(aKey) ?? aMeta.label;
        const bLabel = displayLabelByKey.get(bKey) ?? bMeta.label;
        const cmp = aLabel.localeCompare(bLabel, compareLocale);
        return cmp !== 0 ? cmp : aKey.localeCompare(bKey, "en");
      });

      for (const groupKey of orderedGroupKeys) {
        const meta = groupMetaByKey.get(groupKey)!;
        const rowStageCells: FunnelBreakdownStageCell[] = internalStages.map((internal, stageIdx) => {
          if (internal.accessDenied) {
            return {
              stageId: internal.stage.id,
              count: 0,
              value: 0,
              secondaryValue: 0,
              rows: [],
              accessDenied: true,
            };
          }
          const matching = stageBucketsByStageIndex[stageIdx]!.get(groupKey) ?? [];
          return {
            stageId: internal.stage.id,
            count: matching.length,
            value: aggregateMetric(
              matching.map((m) => m.primaryValue),
              config.valueAgg,
            ),
            secondaryValue: aggregateMetric(
              matching.map((m) => m.secondaryValue),
              config.valueAgg,
            ),
            rows: matching.map((m) => m.row),
            accessDenied: false,
          };
        });

        const firstCell = rowStageCells[0] ?? null;
        const lastCell = rowStageCells.length ? rowStageCells[rowStageCells.length - 1]! : null;
        const rowCountRate =
          firstCell && lastCell && !firstCell.accessDenied && !lastCell.accessDenied && firstCell.count > 0
            ? (lastCell.count / firstCell.count) * 100
            : null;
        const rowValueRate =
          firstCell && lastCell && !firstCell.accessDenied && !lastCell.accessDenied && firstCell.value > 0
            ? (lastCell.value / firstCell.value) * 100
            : null;
        const cellByStageId = new Map(rowStageCells.map((c) => [c.stageId, c]));
        const rowSecondaryRatio = computeSecondaryRatio(
          (id) => cellByStageId.get(id),
          config.secondaryRatio,
        );

        breakdown.push({
          value: meta.value,
          label: displayLabelByKey.get(groupKey) ?? meta.label,
          rawKey: meta.rawKey,
          orgGroup: meta.orgGroup,
          stages: rowStageCells,
          overallCountRatePct: rowCountRate,
          overallValueRatePct: rowValueRate,
          secondaryRatioPct: rowSecondaryRatio,
        });
      }
    } else {
      const distinctValues = new Set<string>();
      const rawKeyByValue = new Map<string, string>();
      const rawKeyField = `${breakdownDim}Key`;

      for (const internal of internalStages) {
        if (internal.accessDenied) continue;
        for (const row of internal.matchedRows) {
          const tokens = normalizeFilterCellValues(row[breakdownDim]);
          for (const token of tokens) {
            if (excludeSet.has(token)) continue;
            distinctValues.add(token);
            if (!rawKeyByValue.has(token)) {
              const rawKey = row[rawKeyField];
              if (typeof rawKey === "string" && rawKey.trim()) {
                rawKeyByValue.set(token, rawKey.trim());
              }
            }
          }
        }
      }

      const breakdownCol: TableColumnSchema | undefined = primaryBreakdownCol;
      const compareLocale = options?.locale?.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
      const order = breakdownCol?.valueOrder ?? [];
      const orderSet = new Set(order);
      const known = order.filter((v) => distinctValues.has(v));
      const rest = [...distinctValues]
        .filter((v) => !orderSet.has(v))
        .sort((a, b) => a.localeCompare(b, compareLocale));
      const orderedBreakdownValues = [...known, ...rest];

      for (const dimVal of orderedBreakdownValues) {
        const rowStageCells: FunnelBreakdownStageCell[] = internalStages.map((internal) => {
          if (internal.accessDenied) {
            return {
              stageId: internal.stage.id,
              count: 0,
              value: 0,
              secondaryValue: 0,
              rows: [],
              accessDenied: true,
            };
          }
          const bucketedRows = internal.matchedRows.filter((row) =>
            normalizeFilterCellValues(row[breakdownDim]).includes(dimVal),
          );
          const { entries: matching } = buildStageUnitEntries({
            rows: bucketedRows,
            countMode: config.countMode,
            valueAgg: config.valueAgg,
            entityKeyField: internal.entityKeyField,
            valueField: internal.valueField,
            secondaryValueField: internal.secondaryValueField,
          });
          return {
            stageId: internal.stage.id,
            count: matching.length,
            value: aggregateMetric(
              matching.map((m) => m.primaryValue),
              config.valueAgg,
            ),
            secondaryValue: aggregateMetric(
              matching.map((m) => m.secondaryValue),
              config.valueAgg,
            ),
            rows: matching.map((m) => m.row),
            accessDenied: false,
          };
        });

        const firstCell = rowStageCells[0] ?? null;
        const lastCell = rowStageCells.length ? rowStageCells[rowStageCells.length - 1]! : null;
        const rowCountRate =
          firstCell && lastCell && !firstCell.accessDenied && !lastCell.accessDenied && firstCell.count > 0
            ? (lastCell.count / firstCell.count) * 100
            : null;
        const rowValueRate =
          firstCell && lastCell && !firstCell.accessDenied && !lastCell.accessDenied && firstCell.value > 0
            ? (lastCell.value / firstCell.value) * 100
            : null;
        const cellByStageId = new Map(rowStageCells.map((c) => [c.stageId, c]));
        const rowSecondaryRatio = computeSecondaryRatio(
          (id) => cellByStageId.get(id),
          config.secondaryRatio,
        );
        const label = breakdownCol?.formatValue
          ? breakdownCol.formatValue(dimVal, options?.locale)
          : dimVal;
        const rawKey = rawKeyByValue.get(dimVal);

        breakdown.push({
          value: dimVal,
          label,
          ...(rawKey !== undefined ? { rawKey } : {}),
          stages: rowStageCells,
          overallCountRatePct: rowCountRate,
          overallValueRatePct: rowValueRate,
          secondaryRatioPct: rowSecondaryRatio,
        });
      }
    }
  }

  return {
    stages,
    topStage,
    finalStage,
    overallCountRatePct,
    overallValueRatePct,
    bottleneckStage,
    secondaryRatioPct,
    breakdown,
  };
}

export interface BuildStagesOptions {
  maxStages?: number;
  locale?: string;
}

export function buildStagesFromDimension(
  table: TableDataset,
  dimensionId: string,
  options?: BuildStagesOptions,
): FunnelStageRule[] {
  const maxStages = options?.maxStages ?? 12;
  const locale = options?.locale;
  const compareLocale = locale?.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  const col = table.schema.find((c) => c.id === dimensionId);

  const distinct = new Set<string>();
  for (const row of table.rows) {
    for (const token of normalizeFilterCellValues(row[dimensionId])) {
      distinct.add(token);
    }
  }
  if (!distinct.size && col?.values) {
    for (const v of col.values) distinct.add(v);
  }

  const order = col?.valueOrder ?? [];
  const orderSet = new Set(order);
  const known = order.filter((v) => distinct.has(v));
  const rest = [...distinct]
    .filter((v) => !orderSet.has(v))
    .sort((a, b) => a.localeCompare(b, compareLocale));
  const values = [...known, ...rest].slice(0, maxStages);

  return values.map((val, idx) => ({
    id: `stage-${dimensionId}-${idx}`,
    label: col?.formatValue ? col.formatValue(val, locale) : val,
    tableId: table.id,
    conditions: [{ field: dimensionId, operator: "in", values: [val] }],
    enabled: true,
  }));
}

export function deriveDefaultFunnelConfig(
  table: TableDataset,
  locale?: string,
): FunnelConfig {
  const defaultEntityColId =
    table.defaultEntityKey ??
    table.schema.find((col) => col.isEntityKey)?.id ??
    null;

  const distinctCounts = new Map<string, number>();
  for (const col of table.schema) {
    if (!col.isDimension || col.isDateField) continue;
    const seen = new Set<string>();
    for (const row of table.rows) {
      for (const token of normalizeFilterCellValues(row[col.id])) {
        seen.add(token);
      }
    }
    distinctCounts.set(col.id, seen.size || (col.values?.length ?? 0));
  }

  const isStageCandidate = (col: TableColumnSchema, allowEntityKey: boolean): boolean => {
    if (!col.isDimension || col.isDateField) return false;
    if (!allowEntityKey && col.id === defaultEntityColId) return false;
    const count = distinctCounts.get(col.id) ?? 0;
    return count >= 2 && count <= 12;
  };

  const stageCol =
    table.schema.find((col) => isStageCandidate(col, false) && !col.sensitive && Boolean(col.valueOrder?.length)) ??
    table.schema.find((col) => isStageCandidate(col, false) && !col.sensitive) ??
    table.schema.find((col) => isStageCandidate(col, false)) ??
    table.schema.find((col) => isStageCandidate(col, true));

  const stages: FunnelStageRule[] = stageCol
    ? buildStagesFromDimension(table, stageCol.id, { maxStages: 12, locale })
    : [
        {
          id: "all-records",
          label: locale?.toLowerCase().startsWith("zh") ? "全部记录" : "All Records",
          labelZh: "全部记录",
          labelEn: "All Records",
          tableId: table.id,
          conditions: [],
          enabled: true,
        },
      ];

  return {
    tableId: table.id,
    stageField: stageCol?.id ?? null,
    entityKeyField: null,
    countMode: "row_count",
    valueField: null,
    valueAgg: "none",
    progressionMode: "cumulative_from_previous",
    stages,
    breakdownDimension: null,
    globalFilters: [],
    metricBasis: "count",
  };
}
