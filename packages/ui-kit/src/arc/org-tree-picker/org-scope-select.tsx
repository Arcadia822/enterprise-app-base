"use client";

import { forwardRef, useCallback, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { Building2, Check, ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../popover";
import {
  OrgTreePicker,
  buildOrgTreeHierarchy,
  type OrgTreeHierarchy,
  type OrgTreeNode,
} from "./org-tree-picker";
import styles from "./org-scope-select.module.css";

export interface OrgScopeSelectProps {
  /** Flat list of organization tree nodes linked via `parentId` (supports L1/L2/L3+ nesting). */
  readonly nodes: readonly OrgTreeNode[];
  /** Currently selected node ID, or `allValue` when all organizations are selected. */
  readonly value: string;
  /** Invoked when the user selects the root "all" option or any node in the organization tree. */
  readonly onValueChange: (nextValue: string) => void;
  /** Whether to show the top root "all organizations" option. Set `false` for restricted scopes. Default `true`. */
  readonly allowAll?: boolean;
  /** Sentinel value representing all organizations. Default `"all"`. */
  readonly allValue?: string;
  /** Display label for the top root option (e.g. `"All Orgs"`). Default `"All Orgs"`. */
  readonly allLabel?: string;
  /** Fallback text when `value` does not match `allValue` or any node. Defaults to `allLabel`. */
  readonly placeholder?: string;
  /** Separator used when building a breadcrumb path from ancestor labels. Default `" / "`. */
  readonly breadcrumbSeparator?: string;
  /** Enable search filtering inside the popover. Default `true`. */
  readonly searchable?: boolean;
  /** Optional threshold for auto-hiding search input when node count is below threshold. */
  readonly searchThreshold?: number;
  /** Placeholder for the tree search input. Default `"Search organizations…"`. */
  readonly searchPlaceholder?: string;
  /** Empty state message when no nodes match the search query. Default `"No matching organizations"`. */
  readonly emptyText?: string;
  /** Popover alignment relative to the trigger button. Default `"start"`. */
  readonly align?: "start" | "center" | "end";
  /** Controlled open state. */
  readonly open?: boolean;
  /** Initial open state for uncontrolled usage. Default `false`. */
  readonly defaultOpen?: boolean;
  /** Invoked when popover open state changes. */
  readonly onOpenChange?: (open: boolean) => void;
  /** Disable opening and selection. Default `false`. */
  readonly disabled?: boolean;
  /** Accessible label for the trigger button and popover region. */
  readonly ariaLabel?: string;
  readonly "aria-label"?: string;
  /** Accessible label for the nested tree group. */
  readonly treeAriaLabel?: string;
  /** Optional class name for the trigger button. */
  readonly className?: string;
  /** Optional class name for the popover content container. */
  readonly popoverClassName?: string;
  /** Base test ID prefix (defaults to `"org-scope-select"`, yielding `-trigger`, `-popover`, `-all-option`). */
  readonly "data-testid"?: string;
  readonly testId?: string;
  /** Optional prefix for tree node option test IDs (`<prefix>-<nodeId>`). */
  readonly optionTestIdPrefix?: string;
  /** Optional prefix for tree node expand/collapse toggle test IDs (`<prefix>-<nodeId>`). */
  readonly expandTestIdPrefix?: string;
}

export interface ResolvedOrgScopeDisplay {
  readonly label: string;
  readonly isPlaceholder: boolean;
}

/**
 * Resolves the trigger display text and tooltip for an organization scope value:
 * - `allValue` (when `allowAll` is enabled) -> `allLabel`
 * - matched node with non-empty `fullLabel` -> `node.fullLabel`
 * - matched node without `fullLabel` -> ancestor labels + `node.label` joined by `breadcrumbSeparator`
 * - unmatched value -> `placeholder ?? allLabel`
 */
export function resolveOrgScopeDisplayLabel(params: {
  readonly hierarchy: OrgTreeHierarchy;
  readonly value: string;
  readonly allowAll: boolean;
  readonly allValue: string;
  readonly allLabel: string;
  readonly placeholder?: string;
  readonly breadcrumbSeparator?: string;
}): ResolvedOrgScopeDisplay {
  const {
    hierarchy,
    value,
    allowAll,
    allValue,
    allLabel,
    placeholder,
    breadcrumbSeparator = " / ",
  } = params;

  if (allowAll && value === allValue) {
    return { label: allLabel, isPlaceholder: false };
  }

  const entry = hierarchy.nodeById.get(value);
  if (entry) {
    const explicitFullLabel = entry.node.fullLabel?.trim();
    if (explicitFullLabel) {
      return { label: explicitFullLabel, isPlaceholder: false };
    }

    const segments: string[] = [];
    for (const ancestorId of entry.ancestorIds) {
      const ancestor = hierarchy.nodeById.get(ancestorId);
      if (ancestor?.node.label) {
        segments.push(ancestor.node.label);
      }
    }
    segments.push(entry.node.label);
    return { label: segments.join(breadcrumbSeparator), isPlaceholder: false };
  }

  return { label: placeholder ?? allLabel, isPlaceholder: true };
}

export const OrgScopeSelect = forwardRef<HTMLButtonElement, OrgScopeSelectProps>(
  function OrgScopeSelect(
    {
      nodes,
      value,
      onValueChange,
      allowAll = true,
      allValue = "all",
      allLabel = "All Orgs",
      placeholder,
      breadcrumbSeparator = " / ",
      searchable = true,
      searchThreshold,
      searchPlaceholder = "Search organizations…",
      emptyText = "No matching organizations",
      align = "start",
      open: controlledOpen,
      defaultOpen = false,
      onOpenChange,
      disabled = false,
      ariaLabel,
      "aria-label": ariaLabelAttr,
      treeAriaLabel,
      className,
      popoverClassName,
      "data-testid": dataTestId,
      testId,
      optionTestIdPrefix,
      expandTestIdPrefix,
    },
    forwardedRef,
  ) {
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const assignTriggerRef = useCallback(
      (node: HTMLButtonElement | null) => {
        triggerRef.current = node;
        if (typeof forwardedRef === "function") {
          forwardedRef(node);
        } else if (forwardedRef) {
          forwardedRef.current = node;
        }
      },
      [forwardedRef],
    );

    const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
    const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
    const [openSession, setOpenSession] = useState(0);
    const [prevIsOpen, setPrevIsOpen] = useState(isOpen);

    if (isOpen !== prevIsOpen) {
      setPrevIsOpen(isOpen);
      if (isOpen) {
        setOpenSession((prev) => prev + 1);
      }
    }

    const setOpen = useCallback(
      (nextOpen: boolean) => {
        if (disabled && nextOpen) return;
        if (controlledOpen === undefined) {
          setUncontrolledOpen(nextOpen);
        }
        onOpenChange?.(nextOpen);
      },
      [controlledOpen, disabled, onOpenChange],
    );

    const closeAndRestoreFocus = useCallback(() => {
      setOpen(false);
      triggerRef.current?.focus?.({ preventScroll: true });
    }, [setOpen]);

    const hierarchy = useMemo(() => buildOrgTreeHierarchy(nodes), [nodes]);
    const isAllSelected = allowAll && value === allValue;
    const selectedTreeIds = useMemo(
      () => (!isAllSelected && value ? [value] : []),
      [isAllSelected, value],
    );

    const { label: displayLabel, isPlaceholder } = useMemo(
      () =>
        resolveOrgScopeDisplayLabel({
          hierarchy,
          value,
          allowAll,
          allValue,
          allLabel,
          placeholder,
          breadcrumbSeparator,
        }),
      [allLabel, allValue, allowAll, breadcrumbSeparator, hierarchy, placeholder, value],
    );

    const baseTestId = dataTestId ?? testId ?? "org-scope-select";
    const resolvedAriaLabel = ariaLabelAttr ?? ariaLabel ?? displayLabel;

    const handleSelectAll = useCallback(() => {
      if (disabled) return;
      onValueChange(allValue);
      closeAndRestoreFocus();
    }, [allValue, closeAndRestoreFocus, disabled, onValueChange]);

    const handleTreeNodeToggle = useCallback(
      (nodeId: string) => {
        if (disabled) return;
        onValueChange(nodeId);
        closeAndRestoreFocus();
      },
      [closeAndRestoreFocus, disabled, onValueChange],
    );

    const handleTriggerKeyDown = useCallback(
      (event: ReactKeyboardEvent<HTMLButtonElement>) => {
        if (disabled) return;
        if (event.key === "Escape" && isOpen) {
          event.preventDefault();
          closeAndRestoreFocus();
        }
      },
      [closeAndRestoreFocus, disabled, isOpen],
    );

    const handlePopoverKeyDown = useCallback(
      (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeAndRestoreFocus();
        }
      },
      [closeAndRestoreFocus],
    );

    return (
      <Popover open={isOpen} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            ref={assignTriggerRef}
            type="button"
            disabled={disabled}
            aria-haspopup="dialog"
            aria-expanded={isOpen}
            aria-label={resolvedAriaLabel}
            title={displayLabel}
            data-state={isOpen ? "open" : "closed"}
            data-testid={`${baseTestId}-trigger`}
            className={[styles.trigger, className].filter(Boolean).join(" ")}
            onKeyDown={handleTriggerKeyDown}
          >
            <Building2
              size={14}
              strokeWidth={1.8}
              className={styles.triggerIcon}
              aria-hidden="true"
            />
            <span
              className={styles.triggerLabel}
              data-placeholder={isPlaceholder ? "true" : undefined}
            >
              {displayLabel}
            </span>
            <span className={styles.chevron} aria-hidden="true">
              <ChevronDown size={14} strokeWidth={1.8} />
            </span>
          </button>
        </PopoverTrigger>

        <PopoverContent
          align={align}
          role="dialog"
          aria-label={resolvedAriaLabel}
          data-testid={`${baseTestId}-popover`}
          className={[styles.popoverContent, popoverClassName].filter(Boolean).join(" ")}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            closeAndRestoreFocus();
          }}
          onKeyDown={handlePopoverKeyDown}
        >
          <div className={styles.panel}>
            {allowAll ? (
              <div className={styles.allSection} role="listbox" aria-label={allLabel}>
                <button
                  type="button"
                  role="option"
                  aria-selected={isAllSelected}
                  disabled={disabled}
                  data-active={isAllSelected ? "true" : undefined}
                  data-testid={`${baseTestId}-all-option`}
                  className={styles.allOption}
                  onClick={handleSelectAll}
                >
                  <Building2
                    size={14}
                    strokeWidth={1.8}
                    className={styles.allOptionIcon}
                    aria-hidden="true"
                  />
                  <span className={styles.allOptionLabel}>{allLabel}</span>
                  {isAllSelected ? (
                    <Check
                      size={14}
                      strokeWidth={2}
                      className={styles.allOptionCheck}
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              </div>
            ) : null}

            <div className={styles.treeSection}>
              <OrgTreePicker
                key={openSession}
                nodes={nodes}
                selectedIds={selectedTreeIds}
                onToggle={handleTreeNodeToggle}
                mode="single"
                defaultExpandAll={false}
                autoExpandSelectedAncestors
                searchable={searchable}
                searchThreshold={searchThreshold}
                searchPlaceholder={searchPlaceholder}
                emptyText={emptyText}
                ariaLabel={treeAriaLabel ?? resolvedAriaLabel}
                disabled={disabled}
                overscroll="contain"
                testId={`${baseTestId}-tree`}
                optionTestIdPrefix={optionTestIdPrefix ?? `${baseTestId}-option`}
                expandTestIdPrefix={expandTestIdPrefix ?? `${baseTestId}-toggle`}
                scrollClassName={styles.treeScroll}
              />
            </div>
          </div>
        </PopoverContent>
      </Popover>
    );
  },
);

OrgScopeSelect.displayName = "OrgScopeSelect";

export default OrgScopeSelect;
