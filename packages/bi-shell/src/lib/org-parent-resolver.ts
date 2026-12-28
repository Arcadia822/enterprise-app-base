export interface OrgParentNodeInput {
  readonly id: string;
  readonly label: string;
  readonly labelEn?: string;
  readonly parentId?: string | null;
  readonly level?: number;
  readonly aliases?: readonly string[];
}

export type OrgNodeLookupOutcome<T extends OrgParentNodeInput = OrgParentNodeInput> =
  | { readonly status: 'resolved'; readonly node: T }
  | { readonly status: 'ambiguous'; readonly node: null }
  | { readonly status: 'not_found'; readonly node: null };

export interface OrgParentIndex<T extends OrgParentNodeInput = OrgParentNodeInput> {
  readonly byId: ReadonlyMap<string, T>;
  readonly parentIdById: ReadonlyMap<string, string | null>;
  /** Node IDs whose declared `parentId` matched multiple case-colliding IDs ambiguously. */
  readonly ambiguousParentIds: ReadonlySet<string>;
  readonly childrenByParentId: ReadonlyMap<string, readonly T[]>;
  readonly roots: readonly T[];
  readonly resolveNode: (idOrAlias: string | null | undefined) => T | null;
  readonly resolveNodeDetailed: (idOrAlias: string | null | undefined) => OrgNodeLookupOutcome<T>;
}

export interface OrgParentResolution<T extends OrgParentNodeInput = OrgParentNodeInput> {
  /** Resolved target node, or `null` if not found or ambiguous. */
  readonly node: T | null;
  /** Direct parent node in the org tree (or fallback root when opted in), or `null` for root/unresolved nodes. */
  readonly parent: T | null;
  /** Top-most root node in the resolved ancestor chain, or `null` when unresolved or truncated before root. */
  readonly root: T | null;
  /** Ordered ancestor nodes from root (or highest walked node when truncated) down to direct parent (excluding `node`). */
  readonly ancestors: readonly T[];
  /** Ordered lineage from root down to `node` (`[...ancestors, node]` when resolved, `[]` when unresolved). */
  readonly chain: readonly T[];
  /** Zero-based depth (`0` for root node, `-1` when unresolved). */
  readonly depth: number;
  /** True when `fallbackRootId` was applied because the target or its parent was missing and `fallbackWhenParentMissing` was true. */
  readonly usedRootFallback: boolean;
  /** True when `targetIdOrAlias` matched multiple nodes ambiguously (always fails closed). */
  readonly ambiguous: boolean;
  /** True when ancestor walk hit `maxDepth` before reaching a root node (`root` is set to `null`). */
  readonly truncated: boolean;
  /** True when a cycle was encountered and safely broken while walking parent links. */
  readonly cycleDetected: boolean;
}

export interface ResolveOrgParentOptions {
  /** Optional root node ID in the org tree used as fallback when `fallbackWhenParentMissing` is enabled. */
  readonly fallbackRootId?: string | null;
  /**
   * When true and the resolved node has no parent in the tree (and is not itself the fallback root),
   * or the target was not found (never on ambiguous lookup), resolves `parent` and `root` to `fallbackRootId`.
   * Default `false`.
   */
  readonly fallbackWhenParentMissing?: boolean;
  /** Defensive maximum ancestor walk depth (default `64`). */
  readonly maxDepth?: number;
}

export interface ResolveOrgParentLabelParams {
  /** Authoritative parent node resolved from the org tree (takes highest precedence when valid). */
  readonly parentNode?: Pick<OrgParentNodeInput, 'label' | 'labelEn'> | null;
  /** Explicit raw primary parent label (e.g. from record metadata). */
  readonly rawLabel?: string | null;
  /** Explicit raw secondary/English parent label. */
  readonly rawLabelEn?: string | null;
  /** Caller-provided root organization fallback label (used only when parentNode & rawLabel are absent/disallowed). */
  readonly rootFallbackLabel?: string | null;
  /** Caller-provided root organization fallback English label. */
  readonly rootFallbackLabelEn?: string | null;
  /** Optional caller-supplied patterns identifying disallowed/placeholder labels to strip before fallback. */
  readonly disallowedPatterns?: readonly RegExp[];
  /** When true (default), falls back `parentLabelEn` to `parentLabel` if no distinct English label exists on the winning source. */
  readonly fallbackEnToPrimary?: boolean;
}

export interface ResolvedOrgParentLabel {
  readonly parentLabel: string;
  readonly parentLabelEn: string;
}

const DEFAULT_MAX_DEPTH = 64;

function isOrgParentIndex<T extends OrgParentNodeInput>(
  input: readonly T[] | OrgParentIndex<T>,
): input is OrgParentIndex<T> {
  return (
    !Array.isArray(input) &&
    typeof input === 'object' &&
    input !== null &&
    'byId' in input &&
    'resolveNodeDetailed' in input
  );
}

function addTokenBucket(
  map: Map<string, Set<string>>,
  token: string | null | undefined,
  canonicalId: string,
): void {
  if (typeof token !== 'string') return;
  const normalized = token.trim().toLowerCase();
  if (!normalized) return;
  let set = map.get(normalized);
  if (!set) {
    set = new Set<string>();
    map.set(normalized, set);
  }
  set.add(canonicalId);
}

/**
 * Builds an immutable, domain-agnostic index over a flat list of organization tree nodes.
 * - Deduplicates by exact trimmed `id` (preserving first occurrence).
 * - Resolves exact case-sensitive `id` first, then unique case-insensitive `id`, then unambiguous
 *   label/alias lookup (failing closed on case-only ID collisions or ambiguous bare aliases).
 * - Links `parentId` strictly to existing distinct nodes in the index (ignoring self-loops, missing, or ambiguous parents).
 */
export function buildOrgParentIndex<T extends OrgParentNodeInput>(
  nodes: readonly T[],
): OrgParentIndex<T> {
  const byId = new Map<string, T>();
  const lowerIdToIds = new Map<string, Set<string>>();
  const aliasToIds = new Map<string, Set<string>>();

  for (const node of nodes) {
    const id = typeof node.id === 'string' ? node.id.trim() : '';
    if (!id || byId.has(id)) continue;
    byId.set(id, node);
    addTokenBucket(lowerIdToIds, id, id);
  }

  const resolveParentIdDetailed = (
    rawId: string,
  ): { readonly status: 'resolved'; readonly id: string } | { readonly status: 'ambiguous' } | { readonly status: 'not_found' } => {
    if (byId.has(rawId)) return { status: 'resolved', id: rawId };
    const lowerBucket = lowerIdToIds.get(rawId.toLowerCase());
    if (lowerBucket && lowerBucket.size > 0) {
      if (lowerBucket.size === 1) {
        const onlyId = lowerBucket.values().next().value;
        if (onlyId) return { status: 'resolved', id: onlyId };
      }
      return { status: 'ambiguous' };
    }
    return { status: 'not_found' };
  };

  const parentIdById = new Map<string, string | null>();
  const ambiguousParentIds = new Set<string>();
  const childLists = new Map<string, T[]>();
  const roots: T[] = [];

  for (const [id, node] of byId.entries()) {
    addTokenBucket(aliasToIds, node.label, id);
    addTokenBucket(aliasToIds, node.labelEn, id);
    for (const alias of node.aliases ?? []) {
      addTokenBucket(aliasToIds, alias, id);
    }

    const rawParent = typeof node.parentId === 'string' ? node.parentId.trim() : '';
    const parentLookup = rawParent ? resolveParentIdDetailed(rawParent) : { status: 'not_found' as const };
    if (parentLookup.status === 'ambiguous') {
      parentIdById.set(id, null);
      ambiguousParentIds.add(id);
    } else if (
      parentLookup.status === 'resolved' &&
      parentLookup.id !== id &&
      byId.has(parentLookup.id)
    ) {
      parentIdById.set(id, parentLookup.id);
      let children = childLists.get(parentLookup.id);
      if (!children) {
        children = [];
        childLists.set(parentLookup.id, children);
      }
      children.push(node);
    } else {
      parentIdById.set(id, null);
      roots.push(node);
    }
  }

  const childrenByParentId = new Map<string, readonly T[]>();
  for (const [parentId, children] of childLists.entries()) {
    childrenByParentId.set(parentId, children);
  }

  const resolveNodeDetailed = (idOrAlias: string | null | undefined): OrgNodeLookupOutcome<T> => {
    if (typeof idOrAlias !== 'string') return { status: 'not_found', node: null };
    const trimmed = idOrAlias.trim();
    if (!trimmed) return { status: 'not_found', node: null };

    // 1. Exact case-sensitive canonical ID match always wins.
    const exactNode = byId.get(trimmed);
    if (exactNode) {
      return { status: 'resolved', node: exactNode };
    }

    const normalized = trimmed.toLowerCase();

    // 2. Case-insensitive ID lookup: unique match resolves; multi-case collision fails closed as ambiguous.
    const idCandidates = lowerIdToIds.get(normalized);
    if (idCandidates && idCandidates.size > 0) {
      if (idCandidates.size === 1) {
        const onlyId = idCandidates.values().next().value;
        const match = onlyId ? byId.get(onlyId) : undefined;
        if (match) return { status: 'resolved', node: match };
      }
      return { status: 'ambiguous', node: null };
    }

    // 3. Unambiguous label/alias lookup; ambiguous bare labels fail closed.
    const aliasCandidates = aliasToIds.get(normalized);
    if (aliasCandidates && aliasCandidates.size > 0) {
      if (aliasCandidates.size === 1) {
        const onlyId = aliasCandidates.values().next().value;
        const match = onlyId ? byId.get(onlyId) : undefined;
        if (match) return { status: 'resolved', node: match };
      }
      return { status: 'ambiguous', node: null };
    }

    return { status: 'not_found', node: null };
  };

  const resolveNode = (idOrAlias: string | null | undefined): T | null =>
    resolveNodeDetailed(idOrAlias).node;

  return {
    byId,
    parentIdById,
    ambiguousParentIds,
    childrenByParentId,
    roots,
    resolveNode,
    resolveNodeDetailed,
  };
}

/**
 * Resolves the pure org-tree parent node, ancestor lineage, and root node for a given target ID or alias.
 * - Cycle-safe: breaks any circular `parentId` chain deterministically and sets `cycleDetected: true`.
 * - Depth-bounded: when `maxDepth` truncates the walk before reaching a root, sets `truncated: true` and `root: null`.
 * - Fail-closed on ambiguity: never fabricates a parent when `targetIdOrAlias` matches multiple nodes.
 * - Pure & domain-agnostic: never injects synthetic nodes or hardcoded organization names.
 */
export function resolveOrgParentChain<T extends OrgParentNodeInput>(
  targetIdOrAlias: string | null | undefined,
  nodesOrIndex: readonly T[] | OrgParentIndex<T>,
  options?: ResolveOrgParentOptions,
): OrgParentResolution<T> {
  const index = isOrgParentIndex(nodesOrIndex)
    ? nodesOrIndex
    : buildOrgParentIndex(nodesOrIndex);
  const maxDepth =
    typeof options?.maxDepth === 'number' && Number.isFinite(options.maxDepth) && options.maxDepth >= 1
      ? Math.floor(options.maxDepth)
      : DEFAULT_MAX_DEPTH;
  const allowRootFallback = options?.fallbackWhenParentMissing === true;

  const fallbackRoot =
    allowRootFallback && options?.fallbackRootId
      ? index.resolveNode(options.fallbackRootId)
      : null;

  const lookup = index.resolveNodeDetailed(targetIdOrAlias);
  if (lookup.status === 'ambiguous') {
    return {
      node: null,
      parent: null,
      root: null,
      ancestors: [],
      chain: [],
      depth: -1,
      usedRootFallback: false,
      ambiguous: true,
      truncated: false,
      cycleDetected: false,
    };
  }

  if (lookup.status === 'not_found') {
    return {
      node: null,
      parent: fallbackRoot,
      root: fallbackRoot,
      ancestors: [],
      chain: [],
      depth: -1,
      usedRootFallback: Boolean(fallbackRoot),
      ambiguous: false,
      truncated: false,
      cycleDetected: false,
    };
  }

  const target = lookup.node;
  const targetId = target.id.trim();
  const visited = new Set<string>([targetId]);
  const ancestorsReversed: T[] = [];
  let cycleDetected = false;
  let truncated = false;
  let ambiguousParent = index.ambiguousParentIds.has(targetId);
  let currentId = index.parentIdById.get(targetId) ?? null;

  while (currentId !== null && ancestorsReversed.length < maxDepth) {
    if (visited.has(currentId)) {
      cycleDetected = true;
      break;
    }
    const parentNode = index.byId.get(currentId);
    if (!parentNode) {
      break;
    }
    visited.add(currentId);
    ancestorsReversed.push(parentNode);
    if (index.ambiguousParentIds.has(currentId)) {
      ambiguousParent = true;
      currentId = null;
      break;
    }
    currentId = index.parentIdById.get(currentId) ?? null;
  }

  if (currentId !== null) {
    if (visited.has(currentId)) {
      cycleDetected = true;
    } else if (index.byId.has(currentId)) {
      truncated = true;
    }
  }

  const ancestors = ancestorsReversed.reverse();
  let usedRootFallback = false;

  if (
    ancestors.length === 0 &&
    !ambiguousParent &&
    !cycleDetected &&
    allowRootFallback &&
    fallbackRoot &&
    fallbackRoot.id.trim() !== targetId
  ) {
    ancestors.push(fallbackRoot);
    usedRootFallback = true;
  }

  const directParent = ancestors.length > 0 ? ancestors[ancestors.length - 1]! : null;
  const root =
    truncated || cycleDetected || ambiguousParent
      ? null
      : ancestors.length > 0
        ? ancestors[0]!
        : target;
  const chain = [...ancestors, target];

  return {
    node: target,
    parent: directParent,
    root,
    ancestors,
    chain,
    depth: ancestors.length,
    usedRootFallback,
    ambiguous: ambiguousParent,
    truncated,
    cycleDetected,
  };
}

/**
 * Tests whether a raw organization label matches any caller-provided disallowed/placeholder pattern.
 * Preserves/resets `RegExp.lastIndex` cleanly so stateful `/g` or `/y` patterns are never left mutated.
 */
export function isDisallowedOrgLabel(
  raw?: string | null,
  disallowedPatterns?: readonly RegExp[],
): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || !disallowedPatterns || disallowedPatterns.length === 0) {
    return false;
  }
  return disallowedPatterns.some((pattern) => {
    const prevLastIndex = pattern.lastIndex;
    pattern.lastIndex = 0;
    try {
      return pattern.test(trimmed);
    } finally {
      pattern.lastIndex = prevLastIndex;
    }
  });
}

function pickCleanLabel(
  raw: string | null | undefined,
  disallowedPatterns?: readonly RegExp[],
): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return isDisallowedOrgLabel(trimmed, disallowedPatterns) ? '' : trimmed;
}

function buildCohesiveLabelPair(
  primary: string,
  secondaryEn: string,
  fallbackEnToPrimary: boolean,
): ResolvedOrgParentLabel | null {
  if (!primary && !secondaryEn) {
    return null;
  }
  const parentLabel = primary || secondaryEn;
  const parentLabelEn = secondaryEn || (fallbackEnToPrimary ? parentLabel : '');
  return { parentLabel, parentLabelEn };
}

/**
 * Resolves clean primary & English parent organization labels from a SINGLE winning source tier
 * (never mixing primary label from one org with English label from another):
 *   1. Authoritative tree `parentNode` (when present and not disallowed)
 *   2. Explicit `rawLabel` / `rawLabelEn` (when present and not disallowed)
 *   3. Caller-provided `rootFallbackLabel` / `rootFallbackLabelEn`
 *   4. Empty strings `{ parentLabel: "", parentLabelEn: "" }` (never fabricates hardcoded company or synthetic labels)
 */
export function resolveOrgParentLabel(
  params: ResolveOrgParentLabelParams,
): ResolvedOrgParentLabel {
  const { disallowedPatterns, fallbackEnToPrimary = true } = params;

  const treePair = buildCohesiveLabelPair(
    pickCleanLabel(params.parentNode?.label, disallowedPatterns),
    pickCleanLabel(params.parentNode?.labelEn, disallowedPatterns),
    fallbackEnToPrimary,
  );
  if (treePair) return treePair;

  const rawPair = buildCohesiveLabelPair(
    pickCleanLabel(params.rawLabel, disallowedPatterns),
    pickCleanLabel(params.rawLabelEn, disallowedPatterns),
    fallbackEnToPrimary,
  );
  if (rawPair) return rawPair;

  const rootPair = buildCohesiveLabelPair(
    pickCleanLabel(params.rootFallbackLabel, disallowedPatterns),
    pickCleanLabel(params.rootFallbackLabelEn, disallowedPatterns),
    fallbackEnToPrimary,
  );
  if (rootPair) return rootPair;

  return {
    parentLabel: '',
    parentLabelEn: '',
  };
}
