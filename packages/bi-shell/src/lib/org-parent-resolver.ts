export interface OrgParentNodeInput {
  readonly id: string;
  readonly label: string;
  readonly labelEn?: string;
  readonly parentId?: string | null;
  readonly level?: number;
  readonly aliases?: readonly string[];
}

export interface OrgParentIndex<T extends OrgParentNodeInput = OrgParentNodeInput> {
  readonly byId: ReadonlyMap<string, T>;
  readonly parentIdById: ReadonlyMap<string, string | null>;
  readonly childrenByParentId: ReadonlyMap<string, readonly T[]>;
  readonly roots: readonly T[];
  readonly resolveNode: (idOrAlias: string | null | undefined) => T | null;
}

export interface OrgParentResolution<T extends OrgParentNodeInput = OrgParentNodeInput> {
  /** Resolved target node, or `null` if not found in the index. */
  readonly node: T | null;
  /** Direct parent node in the org tree (or fallback root when opted in), or `null` for root nodes. */
  readonly parent: T | null;
  /** Top-most root node in the resolved ancestor chain (or fallback root when applicable). */
  readonly root: T | null;
  /** Ordered ancestor nodes from root down to direct parent (excluding `node`). */
  readonly ancestors: readonly T[];
  /** Ordered lineage from root down to `node` (`[...ancestors, node]` when resolved). */
  readonly chain: readonly T[];
  /** Zero-based depth (`0` for root node, `-1` when unresolved). */
  readonly depth: number;
  /** True when `fallbackRootId` was applied because the target or its parent was missing. */
  readonly usedRootFallback: boolean;
  /** True when a cycle was encountered and safely broken while walking parent links. */
  readonly cycleDetected: boolean;
}

export interface ResolveOrgParentOptions {
  /** Optional root node ID in the org tree used as fallback when unresolved or parentless. */
  readonly fallbackRootId?: string | null;
  /**
   * When true and the resolved node has no parent in the tree (and is not itself the fallback root),
   * resolves `parent` and `root` to the node referenced by `fallbackRootId`. Default `false`.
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
  /** When true (default), falls back `parentLabelEn` to `parentLabel` if no distinct English label is available. */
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
    'resolveNode' in input
  );
}

function addAliasBucket(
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
 * - Deduplicates by trimmed canonical `id` (preserving first occurrence).
 * - Links `parentId` strictly to existing distinct nodes in the index (ignoring self-loops & missing parents).
 * - Supports exact ID lookup and unambiguous label/alias lookup (failing closed on ambiguous bare aliases).
 */
export function buildOrgParentIndex<T extends OrgParentNodeInput>(
  nodes: readonly T[],
): OrgParentIndex<T> {
  const byId = new Map<string, T>();
  const lowerIdToId = new Map<string, string>();
  const aliasToIds = new Map<string, Set<string>>();

  for (const node of nodes) {
    const id = typeof node.id === 'string' ? node.id.trim() : '';
    if (!id || byId.has(id)) continue;
    byId.set(id, node);
    lowerIdToId.set(id.toLowerCase(), id);
  }

  const parentIdById = new Map<string, string | null>();
  const childLists = new Map<string, T[]>();
  const roots: T[] = [];

  for (const [id, node] of byId.entries()) {
    addAliasBucket(aliasToIds, node.label, id);
    addAliasBucket(aliasToIds, node.labelEn, id);
    for (const alias of node.aliases ?? []) {
      addAliasBucket(aliasToIds, alias, id);
    }

    const rawParent = typeof node.parentId === 'string' ? node.parentId.trim() : '';
    const canonicalParent = rawParent ? (lowerIdToId.get(rawParent.toLowerCase()) ?? '') : '';
    if (canonicalParent && canonicalParent !== id && byId.has(canonicalParent)) {
      parentIdById.set(id, canonicalParent);
      let children = childLists.get(canonicalParent);
      if (!children) {
        children = [];
        childLists.set(canonicalParent, children);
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

  const resolveNode = (idOrAlias: string | null | undefined): T | null => {
    if (typeof idOrAlias !== 'string') return null;
    const normalized = idOrAlias.trim().toLowerCase();
    if (!normalized) return null;
    const exactId = lowerIdToId.get(normalized);
    if (exactId) {
      return byId.get(exactId) ?? null;
    }
    const candidates = aliasToIds.get(normalized);
    if (candidates && candidates.size === 1) {
      const onlyId = candidates.values().next().value;
      return onlyId ? (byId.get(onlyId) ?? null) : null;
    }
    return null;
  };

  return {
    byId,
    parentIdById,
    childrenByParentId,
    roots,
    resolveNode,
  };
}

/**
 * Resolves the pure org-tree parent node, ancestor lineage, and root node for a given target ID or alias.
 * - Cycle-safe: breaks any circular `parentId` chain deterministically and sets `cycleDetected: true`.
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

  const fallbackRoot = options?.fallbackRootId
    ? index.resolveNode(options.fallbackRootId)
    : null;

  const target = index.resolveNode(targetIdOrAlias);
  if (!target) {
    return {
      node: null,
      parent: fallbackRoot,
      root: fallbackRoot,
      ancestors: fallbackRoot ? [fallbackRoot] : [],
      chain: fallbackRoot ? [fallbackRoot] : [],
      depth: -1,
      usedRootFallback: Boolean(fallbackRoot),
      cycleDetected: false,
    };
  }

  const targetId = target.id.trim();
  const visited = new Set<string>([targetId]);
  const ancestorsReversed: T[] = [];
  let cycleDetected = false;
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
    currentId = index.parentIdById.get(currentId) ?? null;
  }

  if (currentId !== null && ancestorsReversed.length >= maxDepth && visited.has(currentId)) {
    cycleDetected = true;
  }

  const ancestors = ancestorsReversed.reverse();
  let usedRootFallback = false;

  if (
    ancestors.length === 0 &&
    options?.fallbackWhenParentMissing === true &&
    fallbackRoot &&
    fallbackRoot.id.trim() !== targetId
  ) {
    ancestors.push(fallbackRoot);
    usedRootFallback = true;
  }

  const directParent = ancestors.length > 0 ? ancestors[ancestors.length - 1]! : null;
  const root = ancestors.length > 0 ? ancestors[0]! : target;
  const chain = [...ancestors, target];

  return {
    node: target,
    parent: directParent,
    root,
    ancestors,
    chain,
    depth: ancestors.length,
    usedRootFallback,
    cycleDetected,
  };
}

/**
 * Tests whether a raw organization label matches any caller-provided disallowed/placeholder pattern.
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
    pattern.lastIndex = 0;
    return pattern.test(trimmed);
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

/**
 * Resolves clean primary & English parent organization labels using pure precedence:
 *   1. Authoritative tree `parentNode` (when present and not disallowed)
 *   2. Explicit `rawLabel` / `rawLabelEn` (when present and not disallowed)
 *   3. Caller-provided `rootFallbackLabel` / `rootFallbackLabelEn`
 *   4. Empty string `""` (never fabricates hardcoded company or synthetic labels)
 */
export function resolveOrgParentLabel(
  params: ResolveOrgParentLabelParams,
): ResolvedOrgParentLabel {
  const { disallowedPatterns, fallbackEnToPrimary = true } = params;

  const treePrimary = pickCleanLabel(params.parentNode?.label, disallowedPatterns);
  const treeEn = pickCleanLabel(params.parentNode?.labelEn, disallowedPatterns);
  const rawPrimary = pickCleanLabel(params.rawLabel, disallowedPatterns);
  const rawEn = pickCleanLabel(params.rawLabelEn, disallowedPatterns);
  const rootPrimary = pickCleanLabel(params.rootFallbackLabel, disallowedPatterns);
  const rootEn = pickCleanLabel(params.rootFallbackLabelEn, disallowedPatterns);

  const parentLabel = treePrimary || rawPrimary || rootPrimary;
  const resolvedEn = treeEn || rawEn || rootEn;
  const parentLabelEn = resolvedEn || (fallbackEnToPrimary ? parentLabel : '');

  return {
    parentLabel,
    parentLabelEn,
  };
}
