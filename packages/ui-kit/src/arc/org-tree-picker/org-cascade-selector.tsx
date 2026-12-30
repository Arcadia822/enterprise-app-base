"use client";

import { forwardRef, useCallback, useEffect, useMemo, useRef } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  buildOrgTreeHierarchy,
  type OrgTreeHierarchy,
  type OrgTreeHierarchyNode,
  type OrgTreeNode,
} from "./org-tree-picker";
import styles from "./org-cascade-selector.module.css";

export type OrgCascadeRowLevel = 1 | 2 | 3;

export interface OrgCascadeSelectorProps {
  /** Flat list of organization tree nodes linked via `parentId` (supports L1/L2/L3 cascading). */
  readonly nodes: readonly OrgTreeNode[];
  /** Currently selected node ID, or `allValue` when all organizations are selected. */
  readonly value: string;
  /** Invoked when the user selects the root "all" option or any authorized node in the cascade. */
  readonly onValueChange: (nextValue: string) => void;
  /** Whether to show the Row 1 root "all organizations" option. Set `false` for restricted scopes. Default `true`. */
  readonly allowAll?: boolean;
  /** Sentinel value representing all organizations. Default `"all"`. */
  readonly allValue?: string;
  /** Display label for the Row 1 root option. Default `"全部组织"`. */
  readonly allLabel?: string;
  /**
   * Formatter for the "all under parent" pill in Row 2 and Row 3 (e.g. `全部<L1>`, `全部<L2>`).
   * Defaults to `(node) => \`全部${node.label}\``.
   */
  readonly formatBranchAllLabel?: (parentNode: OrgTreeNode, level: 2 | 3) => string;
  /**
   * Optional allowlist of selectable/visible node IDs (e.g. V3 RLS scope).
   * Nodes outside this set are hidden and cannot be selected.
   * Passing an empty collection hides all organization nodes (fail-closed).
   */
  readonly selectableNodeIds?: readonly string[] | ReadonlySet<string>;
  /**
   * Alias for `selectableNodeIds`. When both are provided, their intersection is enforced (fail-closed).
   */
  readonly allowedNodeIds?: readonly string[] | ReadonlySet<string>;
  /** Optional compact prefix labels rendered at the start of each visible row. */
  readonly rowLabels?: Partial<Record<OrgCascadeRowLevel, string>>;
  /** Optional accessible labels for each cascade row. */
  readonly rowAriaLabels?: Partial<Record<OrgCascadeRowLevel, string>>;
  /**
   * Invoked when `value` is not selectable/present in the currently authorized hierarchy
   * (and is not an allowed `allValue`). Prevents silently presenting `allLabel` as active.
   */
  readonly onUnresolvedValue?: (unresolvedValue: string) => void;
  /** Optional subtle status hint displayed when `value` does not resolve to an authorized option. */
  readonly unresolvedHint?: string;
  /** Disable all selections. Default `false`. */
  readonly disabled?: boolean;
  /** Accessible label for the overall selector group. */
  readonly ariaLabel?: string;
  readonly "aria-label"?: string;
  /** Optional class name for the outer container. */
  readonly className?: string;
  /** Base test ID prefix (defaults to `"org-cascade-selector"`). */
  readonly "data-testid"?: string;
  readonly testId?: string;
  /** Optional prefix for node option test IDs (`<prefix>-<nodeId>`). */
  readonly optionTestIdPrefix?: string;
}

export interface OrgCascadeState {
  readonly hierarchy: OrgTreeHierarchy;
  readonly row1Nodes: readonly OrgTreeHierarchyNode[];
  readonly row2Nodes: readonly OrgTreeHierarchyNode[];
  readonly row3Nodes: readonly OrgTreeHierarchyNode[];
  readonly activeL1: OrgTreeHierarchyNode | null;
  readonly activeL2: OrgTreeHierarchyNode | null;
  readonly activeL3: OrgTreeHierarchyNode | null;
  readonly selectedNode: OrgTreeHierarchyNode | null;
  readonly isAllSelected: boolean;
  readonly isUnresolved: boolean;
  readonly visibleRowCount: 0 | 1 | 2 | 3;
}

function toIdSet(
  input: readonly string[] | ReadonlySet<string> | undefined,
): ReadonlySet<string> | null {
  if (input === undefined) return null;
  return input instanceof Set ? input : new Set(input);
}

/**
 * Computes the effective allowlist from `selectableNodeIds` and `allowedNodeIds`.
 * Returns `null` when neither restriction is specified (all nodes in `nodes` are allowed).
 * When both are specified, returns their intersection (fail-closed).
 */
export function resolveAuthorizedNodeIdSet(
  selectableNodeIds?: readonly string[] | ReadonlySet<string>,
  allowedNodeIds?: readonly string[] | ReadonlySet<string>,
): ReadonlySet<string> | null {
  const selectableSet = toIdSet(selectableNodeIds);
  const allowedSet = toIdSet(allowedNodeIds);
  if (selectableSet === null) return allowedSet;
  if (allowedSet === null) return selectableSet;

  const intersection = new Set<string>();
  for (const id of selectableSet) {
    if (allowedSet.has(id)) {
      intersection.add(id);
    }
  }
  return intersection;
}

/**
 * Filters a flat organization node list to authorized IDs while preserving
 * ancestor-descendant relationships across pruned intermediate ancestors.
 */
export function buildAuthorizedOrgHierarchy(
  nodes: readonly OrgTreeNode[],
  authorizedIds: ReadonlySet<string> | null,
): OrgTreeHierarchy {
  const fullHierarchy = buildOrgTreeHierarchy(nodes);
  if (authorizedIds === null) {
    return fullHierarchy;
  }

  const authorizedNodes: OrgTreeNode[] = [];
  for (const entry of fullHierarchy.flatNodes) {
    if (!authorizedIds.has(entry.id)) continue;

    let nearestAuthorizedParentId: string | null = null;
    for (let i = entry.ancestorIds.length - 1; i >= 0; i -= 1) {
      const ancestorId = entry.ancestorIds[i]!;
      if (authorizedIds.has(ancestorId)) {
        nearestAuthorizedParentId = ancestorId;
        break;
      }
    }

    authorizedNodes.push({
      ...entry.node,
      parentId: nearestAuthorizedParentId,
    });
  }

  return buildOrgTreeHierarchy(authorizedNodes);
}

/**
 * Pure state resolver for `OrgCascadeSelector`:
 * - Enforces RLS allowlist pruning (`selectableNodeIds` / `allowedNodeIds`)
 * - Resolves deep-linked L1/L2/L3 ancestor chains immediately
 * - Auto-expands Row 2 / Row 3 only when the active parent has visible children
 * - Marks non-`'all'` unmatched values (or `'all'` when `allowAll=false`) as unresolved
 *   so the root "all" pill is NEVER falsely highlighted.
 */
export function resolveOrgCascadeState(params: {
  readonly nodes: readonly OrgTreeNode[];
  readonly value: string;
  readonly allowAll: boolean;
  readonly allValue: string;
  readonly selectableNodeIds?: readonly string[] | ReadonlySet<string>;
  readonly allowedNodeIds?: readonly string[] | ReadonlySet<string>;
}): OrgCascadeState {
  const { nodes, value, allowAll, allValue, selectableNodeIds, allowedNodeIds } = params;
  const authorizedIds = resolveAuthorizedNodeIdSet(selectableNodeIds, allowedNodeIds);
  const hierarchy = buildAuthorizedOrgHierarchy(nodes, authorizedIds);

  const isAllSelected = Boolean(allowAll && value === allValue);
  const selectedNode = isAllSelected ? null : (hierarchy.nodeById.get(value) ?? null);
  const isUnresolved = !isAllSelected && selectedNode === null;

  let activeL1: OrgTreeHierarchyNode | null = null;
  let activeL2: OrgTreeHierarchyNode | null = null;
  let activeL3: OrgTreeHierarchyNode | null = null;

  if (selectedNode) {
    const chain: OrgTreeHierarchyNode[] = [];
    for (const ancestorId of selectedNode.ancestorIds) {
      const ancestorEntry = hierarchy.nodeById.get(ancestorId);
      if (ancestorEntry) {
        chain.push(ancestorEntry);
      }
    }
    chain.push(selectedNode);

    activeL1 = chain[0] ?? null;
    activeL2 = chain[1] ?? null;
    activeL3 = chain[2] ?? null;
  }

  const row1Nodes = hierarchy.roots;
  const showRow1 = allowAll || row1Nodes.length > 0;
  const row2Nodes = activeL1 ? activeL1.children : [];
  const showRow2 = Boolean(showRow1 && activeL1 && row2Nodes.length > 0);
  const row3Nodes = showRow2 && activeL2 ? activeL2.children : [];
  const showRow3 = Boolean(showRow2 && activeL2 && row3Nodes.length > 0);

  const visibleRowCount: 0 | 1 | 2 | 3 = !showRow1
    ? 0
    : showRow3
      ? 3
      : showRow2
        ? 2
        : 1;

  return {
    hierarchy,
    row1Nodes,
    row2Nodes,
    row3Nodes,
    activeL1,
    activeL2,
    activeL3,
    selectedNode,
    isAllSelected,
    isUnresolved,
    visibleRowCount,
  };
}

interface CascadeRowButtonDescriptor {
  readonly key: string;
  readonly targetValue: string;
  readonly label: string;
  readonly title?: string;
  readonly pressed: boolean;
  readonly isAncestor: boolean;
  readonly isBranchAll: boolean;
  readonly disabled: boolean;
  readonly testId: string;
  readonly orgNodeId?: string;
  readonly branchAllTargetId?: string;
}

const defaultFormatBranchAllLabel = (parentNode: OrgTreeNode): string => `全部${parentNode.label}`;

export const OrgCascadeSelector = forwardRef<HTMLDivElement, OrgCascadeSelectorProps>(
  function OrgCascadeSelector(
    {
      nodes,
      value,
      onValueChange,
      allowAll = true,
      allValue = "all",
      allLabel = "全部组织",
      formatBranchAllLabel = defaultFormatBranchAllLabel,
      selectableNodeIds,
      allowedNodeIds,
      rowLabels,
      rowAriaLabels,
      onUnresolvedValue,
      unresolvedHint,
      disabled = false,
      ariaLabel,
      "aria-label": ariaLabelAttr,
      className,
      "data-testid": dataTestId,
      testId,
      optionTestIdPrefix,
    },
    forwardedRef,
  ) {
    const baseTestId = dataTestId ?? testId ?? "org-cascade-selector";
    const resolvedAriaLabel = ariaLabelAttr ?? ariaLabel ?? "组织范围筛选";

    const cascadeState = useMemo(
      () =>
        resolveOrgCascadeState({
          nodes,
          value,
          allowAll,
          allValue,
          selectableNodeIds,
          allowedNodeIds,
        }),
      [allowAll, allValue, allowedNodeIds, nodes, selectableNodeIds, value],
    );

    const {
      hierarchy,
      row1Nodes,
      row2Nodes,
      row3Nodes,
      activeL1,
      activeL2,
      activeL3,
      selectedNode,
      isAllSelected,
      isUnresolved,
      visibleRowCount,
    } = cascadeState;

    const lastNotifiedUnresolvedRef = useRef<string | null>(null);
    useEffect(() => {
      if (isUnresolved) {
        if (lastNotifiedUnresolvedRef.current !== value) {
          lastNotifiedUnresolvedRef.current = value;
          onUnresolvedValue?.(value);
        }
      } else {
        lastNotifiedUnresolvedRef.current = null;
      }
    }, [isUnresolved, onUnresolvedValue, value]);

    const buttonNodesByRowRef = useRef<Record<OrgCascadeRowLevel, Map<string, HTMLButtonElement>>>({
      1: new Map(),
      2: new Map(),
      3: new Map(),
    });

    const registerRowButton = useCallback(
      (level: OrgCascadeRowLevel, key: string, el: HTMLButtonElement | null) => {
        const map = buttonNodesByRowRef.current[level];
        if (el) {
          map.set(key, el);
        } else {
          map.delete(key);
        }
      },
      [],
    );

    const handleSelectValue = useCallback(
      (targetValue: string) => {
        if (disabled) return;
        if (targetValue === allValue) {
          if (!allowAll) return;
          onValueChange(allValue);
          return;
        }
        const entry = hierarchy.nodeById.get(targetValue);
        if (!entry || entry.node.disabled) return;
        onValueChange(targetValue);
      },
      [allowAll, allValue, disabled, hierarchy.nodeById, onValueChange],
    );

    const getOptionTestId = useCallback(
      (nodeId: string) =>
        optionTestIdPrefix ? `${optionTestIdPrefix}-${nodeId}` : `${baseTestId}-option-${nodeId}`,
      [baseTestId, optionTestIdPrefix],
    );

    const row1Buttons = useMemo<readonly CascadeRowButtonDescriptor[]>(() => {
      const items: CascadeRowButtonDescriptor[] = [];
      if (allowAll) {
        items.push({
          key: "__all__",
          targetValue: allValue,
          label: allLabel,
          pressed: isAllSelected,
          isAncestor: false,
          isBranchAll: true,
          disabled,
          testId: `${baseTestId}-all-option`,
        });
      }
      for (const item of row1Nodes) {
        const isActive = activeL1?.id === item.id;
        const isExact = selectedNode?.id === item.id;
        items.push({
          key: item.id,
          targetValue: item.id,
          label: item.node.label,
          title:
            item.node.fullLabel && item.node.fullLabel !== item.node.label
              ? item.node.fullLabel
              : undefined,
          pressed: isActive,
          isAncestor: isActive && !isExact,
          isBranchAll: false,
          disabled: Boolean(disabled || item.node.disabled),
          testId: getOptionTestId(item.id),
          orgNodeId: item.id,
        });
      }
      return items;
    }, [
      activeL1?.id,
      allLabel,
      allValue,
      allowAll,
      baseTestId,
      disabled,
      getOptionTestId,
      isAllSelected,
      row1Nodes,
      selectedNode?.id,
    ]);

    const row2Buttons = useMemo<readonly CascadeRowButtonDescriptor[]>(() => {
      if (!activeL1 || row2Nodes.length === 0) return [];
      const items: CascadeRowButtonDescriptor[] = [
        {
          key: `__branch_all_2_${activeL1.id}`,
          targetValue: activeL1.id,
          label: formatBranchAllLabel(activeL1.node, 2),
          pressed: selectedNode?.id === activeL1.id,
          isAncestor: false,
          isBranchAll: true,
          disabled: Boolean(disabled || activeL1.node.disabled),
          testId: `${baseTestId}-row-2-all-option`,
          branchAllTargetId: activeL1.id,
        },
      ];
      for (const item of row2Nodes) {
        const isActive = activeL2?.id === item.id;
        const isExact = selectedNode?.id === item.id;
        items.push({
          key: item.id,
          targetValue: item.id,
          label: item.node.label,
          title:
            item.node.fullLabel && item.node.fullLabel !== item.node.label
              ? item.node.fullLabel
              : undefined,
          pressed: isActive,
          isAncestor: isActive && !isExact,
          isBranchAll: false,
          disabled: Boolean(disabled || item.node.disabled),
          testId: getOptionTestId(item.id),
          orgNodeId: item.id,
        });
      }
      return items;
    }, [
      activeL1,
      activeL2?.id,
      baseTestId,
      disabled,
      formatBranchAllLabel,
      getOptionTestId,
      row2Nodes,
      selectedNode?.id,
    ]);

    const row3Buttons = useMemo<readonly CascadeRowButtonDescriptor[]>(() => {
      if (!activeL2 || row3Nodes.length === 0) return [];
      const items: CascadeRowButtonDescriptor[] = [
        {
          key: `__branch_all_3_${activeL2.id}`,
          targetValue: activeL2.id,
          label: formatBranchAllLabel(activeL2.node, 3),
          pressed: selectedNode?.id === activeL2.id,
          isAncestor: false,
          isBranchAll: true,
          disabled: Boolean(disabled || activeL2.node.disabled),
          testId: `${baseTestId}-row-3-all-option`,
          branchAllTargetId: activeL2.id,
        },
      ];
      for (const item of row3Nodes) {
        const isActive = activeL3?.id === item.id;
        const isExact = selectedNode?.id === item.id;
        items.push({
          key: item.id,
          targetValue: item.id,
          label: item.node.label,
          title:
            item.node.fullLabel && item.node.fullLabel !== item.node.label
              ? item.node.fullLabel
              : undefined,
          pressed: isActive,
          isAncestor: isActive && !isExact,
          isBranchAll: false,
          disabled: Boolean(disabled || item.node.disabled),
          testId: getOptionTestId(item.id),
          orgNodeId: item.id,
        });
      }
      return items;
    }, [
      activeL2,
      activeL3?.id,
      baseTestId,
      disabled,
      formatBranchAllLabel,
      getOptionTestId,
      row3Nodes,
      selectedNode?.id,
    ]);

    const handleRowButtonKeyDown = useCallback(
      (
        level: OrgCascadeRowLevel,
        descriptors: readonly CascadeRowButtonDescriptor[],
        currentKey: string,
        event: ReactKeyboardEvent<HTMLButtonElement>,
      ) => {
        if (event.altKey || event.ctrlKey || event.metaKey) {
          return;
        }
        if (
          event.key !== "ArrowRight" &&
          event.key !== "ArrowLeft" &&
          event.key !== "Home" &&
          event.key !== "End"
        ) {
          return;
        }

        const enabledKeys = descriptors.filter((d) => !d.disabled).map((d) => d.key);
        if (enabledKeys.length === 0) return;

        const currentIndex = enabledKeys.indexOf(currentKey);
        if (currentIndex === -1) return;

        let nextIndex = currentIndex;
        if (event.key === "ArrowRight") {
          nextIndex = (currentIndex + 1) % enabledKeys.length;
        } else if (event.key === "ArrowLeft") {
          nextIndex = (currentIndex - 1 + enabledKeys.length) % enabledKeys.length;
        } else if (event.key === "Home") {
          nextIndex = 0;
        } else if (event.key === "End") {
          nextIndex = enabledKeys.length - 1;
        }

        event.preventDefault();
        const nextKey = enabledKeys[nextIndex]!;
        buttonNodesByRowRef.current[level].get(nextKey)?.focus?.();
      },
      [],
    );

    const renderRow = (
      level: OrgCascadeRowLevel,
      descriptors: readonly CascadeRowButtonDescriptor[],
      defaultRowAriaLabel: string,
    ) => {
      if (descriptors.length === 0) return null;
      const prefixLabel = rowLabels?.[level];
      const computedAriaLabel = rowAriaLabels?.[level] ?? prefixLabel ?? defaultRowAriaLabel;

      return (
        <div
          key={`row-${level}`}
          role="group"
          aria-label={computedAriaLabel}
          data-org-cascade-row={String(level)}
          data-testid={`${baseTestId}-row-${level}`}
          className={styles.row}
        >
          {prefixLabel ? (
            <span className={styles.rowLabel} aria-hidden="true">
              {prefixLabel}
            </span>
          ) : null}
          {descriptors.map((item) => (
            <button
              key={item.key}
              ref={(el) => registerRowButton(level, item.key, el)}
              type="button"
              disabled={item.disabled}
              aria-pressed={item.pressed}
              title={item.title}
              data-active={item.pressed ? "true" : undefined}
              data-ancestor={item.isAncestor ? "true" : undefined}
              data-selection-state={
                item.pressed ? (item.isAncestor ? "ancestor" : "selected") : undefined
              }
              data-branch-all={item.isBranchAll ? "true" : undefined}
              data-org-node={item.orgNodeId}
              data-org-branch-all={item.branchAllTargetId}
              data-testid={item.testId}
              className={styles.pill}
              onClick={() => handleSelectValue(item.targetValue)}
              onKeyDown={(event) => handleRowButtonKeyDown(level, descriptors, item.key, event)}
            >
              <span className={styles.pillLabel}>{item.label}</span>
            </button>
          ))}
        </div>
      );
    };

    return (
      <div
        ref={forwardedRef}
        role="group"
        aria-label={resolvedAriaLabel}
        data-org-cascade-selector="true"
        data-visible-rows={String(visibleRowCount)}
        data-unresolved-value={isUnresolved ? "true" : undefined}
        data-testid={baseTestId}
        className={[styles.root, className].filter(Boolean).join(" ")}
      >
        {visibleRowCount >= 1 ? renderRow(1, row1Buttons, "一级组织") : null}
        {visibleRowCount >= 2
          ? renderRow(
              2,
              row2Buttons,
              activeL1 ? `${activeL1.node.label}下级组织` : "二级组织",
            )
          : null}
        {visibleRowCount >= 3
          ? renderRow(
              3,
              row3Buttons,
              activeL2 ? `${activeL2.node.label}下级组织` : "三级组织",
            )
          : null}
        {isUnresolved && unresolvedHint ? (
          <p
            role="status"
            aria-live="polite"
            data-org-cascade-unresolved="true"
            data-testid={`${baseTestId}-unresolved-hint`}
            className={styles.unresolvedHint}
          >
            {unresolvedHint}
          </p>
        ) : null}
      </div>
    );
  },
);

OrgCascadeSelector.displayName = "OrgCascadeSelector";

export default OrgCascadeSelector;
