"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode, RefObject } from "react";
import { ArrowUp } from "lucide-react";
import { AnimatePresence, animate, motion, useMotionValue, useReducedMotion, type Transition, type Variants } from "motion/react";
import { motionTokens } from "../lib/motion-tokens";
import { getCollator } from "../lib/intl";
import { EntityRefCell } from "../entity-ref-cell/entity-ref-cell";
import { EntityRelationValue } from "../entity-relation/entity-relation-value";
import { ScrollThumb } from "../scroll-area/scroll-thumb";
import {
  extractRowEntityRef,
  extractRowEntityRelation,
  type EntityRefSpec,
  type EntityRefType,
  type EntityRelationBinding,
} from "../../lib/table-schema";
import styles from "./sortable-data-table.module.css";

export type SortDirection = "asc" | "desc";
export type SortState = { key: string; direction: SortDirection };

export type DataColumn<T> = {
  key: string;
  label: string;
  sortable?: boolean;
  render?: (value: unknown, row: T) => ReactNode;
  /** Right-aligns the column with tabular numerals. Detected when every value is a number. */
  numeric?: boolean;
  /** Fixed width such as 120 or "20%". Other columns are measured once and held, so sorting never reflows them. */
  width?: number | string;
  /** Optional comparable value extractor for sorting when raw row[key] differs from display/sort value. */
  sortValue?: (row: T) => string | number | Date | null | undefined;
  /** Optional custom ascending comparator for sorting this column. */
  sortCompare?: (a: T, b: T) => number;
  /** Initial direction applied when sorting this column for the first time (defaults to "asc"). */
  defaultSortDirection?: SortDirection;
  /** Optional declarative entity type shorthand rendered via EntityRefCell when `render` is omitted. */
  entityType?: EntityRefType;
  /** Optional declarative entity reference spec rendered via EntityRefCell when `render` is omitted. */
  entityRef?: EntityRefType | EntityRefSpec;
  /** Optional declarative entity relation binding rendered via EntityRelationValue when `render` is omitted. */
  entityRelation?: EntityRelationBinding;
  /** Optional source context forwarded to the domain entity relation resolver. */
  entitySourceContext?: string;
};

export type SortableDataTableProps<T extends Record<string, unknown>> = {
  rows: T[];
  columns: DataColumn<T>[];
  rowKey: keyof T | ((row: T) => string);
  caption?: string;
  emptyMessage?: string;
  /** Controlled sort state (overrides internal sort when provided). */
  sort?: SortState | null;
  /** Sort applied on the first render when uncontrolled. */
  defaultSort?: SortState | null;
  /** When true, assumes `rows` are already sorted by the caller (e.g. before pagination). */
  externalSort?: boolean;
  onSortChange?: (sort: SortState) => void;
  /** Adds a checkbox column, row click selection, and a count line with a clear action. */
  selectable?: boolean;
  selectedKeys?: string[];
  defaultSelectedKeys?: string[];
  onSelectionChange?: (keys: string[]) => void;
  /** Noun for the count line, as in "6 projects". */
  itemName?: { one: string; other: string };
  /** Called when a table row is clicked (or activated with Enter/Space). */
  onRowClick?: (row: T, event?: ReactMouseEvent<HTMLTableRowElement> | KeyboardEvent<HTMLTableRowElement>) => void;
  /** Optional hook executed before any declarative column entityRelation navigates (e.g. closing a modal). */
  onBeforeEntityNavigate?: () => void;
  /** Forward privacy-mask redaction flag to declarative EntityRelationValue cells. */
  privacyMask?: boolean;
  /** Optional `data-testid` applied to the underlying `<table>` element. */
  tableTestId?: string;
  /** Optional `data-testid` generator applied to each rendered body `<tr>`. */
  getRowTestId?: (row: T, index: number) => string;
  /** Optional BCP 47 locale tag used for string collation and sorting (defaults to "en"). */
  locale?: string;
  /** Optional localized text overrides for built-in table chrome and actions. */
  labels?: {
    clearSelection?: string;
    selectAll?: string;
    selectRow?: (key: string) => string;
  };
};

export interface ColumnWidthSpec {
  readonly key: string;
  readonly explicitWidth?: number | string;
  readonly measuredWidth: number;
}

export interface LockedColumnLayout {
  readonly widths: Record<string, number>;
  readonly tableWidth: number;
  readonly needsHorizontalScroll: boolean;
}

const MIN_AUTO_COL_WIDTH = 72;
const MIN_EXPLICIT_COL_WIDTH = 40;
const SELECT_COL_WIDTH = 44;

function parseExplicitPixelWidth(
  width: number | string | undefined,
  referenceWidth: number,
): number | null {
  if (typeof width === "number") {
    return Number.isFinite(width) && width > 0
      ? Math.max(MIN_EXPLICIT_COL_WIDTH, Math.round(width))
      : null;
  }
  if (typeof width === "string") {
    const trimmed = width.trim();
    const pxMatch = /^(\d+(?:\.\d+)?)px$/i.exec(trimmed);
    if (pxMatch) {
      const parsed = Number.parseFloat(pxMatch[1]!);
      return Number.isFinite(parsed) && parsed > 0
        ? Math.max(MIN_EXPLICIT_COL_WIDTH, Math.round(parsed))
        : null;
    }
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(trimmed);
    if (pctMatch && referenceWidth > 0) {
      const parsed = Number.parseFloat(pctMatch[1]!);
      return Number.isFinite(parsed) && parsed > 0
        ? Math.max(MIN_EXPLICIT_COL_WIDTH, Math.round((parsed / 100) * referenceWidth))
        : null;
    }
  }
  return null;
}

/**
 * Computes deterministic pixel column widths and total table width from measured header widths.
 * - Clamps auto columns between a readable floor and a sensible ceiling so single long cells
 *   truncate cleanly via `text-overflow: ellipsis` instead of starving sibling columns.
 * - Fills 100% of `containerWidth` (or `minTableWidth`) when columns fit, distributing slack
 *   proportionally across flexible columns.
 * - When columns genuinely exceed `containerWidth`, locks the table to the exact real sum of
 *   pixel column widths (`needsHorizontalScroll: true`), avoiding percentage-based fixed-table
 *   intrinsic blow-up.
 */
export function computeLockedColumnLayout(params: {
  readonly columns: readonly ColumnWidthSpec[];
  readonly containerWidth: number;
  readonly minTableWidth?: number;
  readonly selectable?: boolean;
}): LockedColumnLayout | null {
  const { columns, containerWidth, minTableWidth = 0, selectable = false } = params;
  if (columns.length === 0 || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return null;
  }

  const floorContainer = Math.floor(containerWidth);
  if (floorContainer <= 0) return null;

  const effectiveMinWidth = Math.max(
    floorContainer,
    Number.isFinite(minTableWidth) && minTableWidth > 0 ? Math.ceil(minTableWidth) : 0,
  );
  const selectWidth = selectable ? SELECT_COL_WIDTH : 0;
  const maxAutoColWidth =
    columns.length > 1
      ? Math.max(240, Math.min(380, Math.round(effectiveMinWidth * 0.42)))
      : Math.max(240, effectiveMinWidth - selectWidth);

  const entries = columns.map((col) => {
    const explicitPx = parseExplicitPixelWidth(col.explicitWidth, effectiveMinWidth);
    const hasExplicit = col.explicitWidth !== undefined && explicitPx !== null;
    const raw = Number.isFinite(col.measuredWidth) && col.measuredWidth > 0 ? col.measuredWidth : 0;
    let width: number;
    if (hasExplicit) {
      width = explicitPx;
    } else if (col.explicitWidth !== undefined) {
      width = Math.max(MIN_EXPLICIT_COL_WIDTH, Math.round(raw || MIN_AUTO_COL_WIDTH));
    } else {
      const clampedRaw = Math.round(raw || MIN_AUTO_COL_WIDTH);
      width = Math.min(maxAutoColWidth, Math.max(MIN_AUTO_COL_WIDTH, clampedRaw));
    }
    return {
      key: col.key,
      flexible: col.explicitWidth === undefined,
      width,
    };
  });

  let sum = selectWidth + entries.reduce((acc, entry) => acc + entry.width, 0);

  if (sum < effectiveMinWidth) {
    const slack = effectiveMinWidth - sum;
    const targets = entries.some((entry) => entry.flexible)
      ? entries.filter((entry) => entry.flexible)
      : entries;
    const targetSum = targets.reduce((acc, entry) => acc + entry.width, 0);
    let distributed = 0;
    for (let i = 0; i < targets.length; i += 1) {
      const entry = targets[i]!;
      const share =
        i === targets.length - 1
          ? slack - distributed
          : targetSum > 0
            ? Math.floor((slack * entry.width) / targetSum)
            : Math.floor(slack / targets.length);
      entry.width += share;
      distributed += share;
    }
    sum = selectWidth + entries.reduce((acc, entry) => acc + entry.width, 0);
  }

  const widths: Record<string, number> = {};
  for (const entry of entries) {
    widths[entry.key] = entry.width;
  }

  return {
    widths,
    tableWidth: sum,
    needsHorizontalScroll: sum > floorContainer,
  };
}

function readLayoutWidth(el: HTMLElement): number {
  const rectWidth = el.getBoundingClientRect().width;
  if (!Number.isFinite(rectWidth) || rectWidth <= 0) return 0;
  const offsetWidth = el.offsetWidth;
  // Prefer unscaled offsetWidth so CSS transform: scale(...) on an opening Dialog
  // does not skew measured widths.
  return Number.isFinite(offsetWidth) && offsetWidth > 0 ? offsetWidth : rectWidth;
}

function readContainerWidth(scroller: HTMLElement): number {
  const rectWidth = scroller.getBoundingClientRect().width;
  if (!Number.isFinite(rectWidth) || rectWidth <= 0) return 0;
  if (Number.isFinite(scroller.clientWidth) && scroller.clientWidth > 0) {
    return scroller.clientWidth;
  }
  if (Number.isFinite(scroller.offsetWidth) && scroller.offsetWidth > 0) {
    return scroller.offsetWidth;
  }
  return rectWidth;
}

const isEmpty = (value: unknown) => value == null || value === "";
const comparable = (value: unknown) => value instanceof Date ? value.getTime() : value;

/** Sorts table rows stably using column-level comparators, extractors, or default numeric/collator rules. */
export function sortTableRows<T extends Record<string, unknown>>(
  rows: readonly T[],
  columns: readonly DataColumn<T>[],
  sort: SortState | null,
  locale?: string,
): T[] {
  if (!sort) return [...rows];
  const collator = getCollator(locale, { numeric: true, sensitivity: "base" });
  const column = columns.find((col) => col.key === sort.key);
  if (!column || column.sortable === false) return [...rows];
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      if (column.sortCompare) {
        const cmp = column.sortCompare(a.row, b.row);
        if (cmp !== 0) return sort.direction === "asc" ? cmp : -cmp;
        return a.index - b.index;
      }
      const left = comparable(column.sortValue ? column.sortValue(a.row) : a.row[sort.key]);
      const right = comparable(column.sortValue ? column.sortValue(b.row) : b.row[sort.key]);
      // Empty values stay at the bottom in both directions.
      if (isEmpty(left) || isEmpty(right)) {
        return isEmpty(left) === isEmpty(right) ? a.index - b.index : isEmpty(left) ? 1 : -1;
      }
      const result =
        typeof left === "number" && typeof right === "number"
          ? left - right
          : collator.compare(String(left), String(right));
      return (sort.direction === "asc" ? result : -result) || a.index - b.index;
    })
    .map((entry) => entry.row);
}
const blur = (px: number) => `blur(${px}px)`;
const enter: Transition = { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] };
const leave: Transition = { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.standard] };
const instant: Transition = { duration: motionTokens.duration.instant };
/** Changing text rises in from the side it is moving toward and lifts away on the other. */
const rise: Variants = {
  enter: (direction: number) => ({ opacity: 0, y: `${.3 * direction}em`, filter: blur(motionTokens.blur.soft) }),
  shown: { opacity: 1, y: "0em", filter: blur(0), transition: enter },
  gone: (direction: number) => ({ opacity: 0, y: `${-.3 * direction}em`, filter: blur(motionTokens.blur.subtle), transition: leave }),
};
/** Reduced motion keeps the same properties as rise (no travel, no blur) so the server and a reduced-motion client render identical styles. */
const fade: Variants = { enter: { opacity: 0, y: "0em", filter: blur(0) }, shown: { opacity: 1, y: "0em", filter: blur(0), transition: instant }, gone: { opacity: 0, y: "0em", filter: blur(0), transition: instant } };
/** Check and dash share three points, so the header box morphs between all and some. */
const checkPath = "M4.25 9.25 L7.25 12.25 L13.75 5.75";
const dashPath = "M4.75 9 L9 9 L13.25 9";

/** Text that changes in place. The slot eases to the new width, so the words beside it never jump. */
function Swap({ value, direction, reduced, className }: { value: string; direction: number; reduced: boolean; className?: string }) {
  const inner = useRef<HTMLSpanElement>(null);
  const width = useMotionValue<number | string>("auto");
  useLayoutEffect(() => {
    const node = inner.current;
    if (!node) return;
    let settled = false;
    const measure = () => {
      const next = node.getBoundingClientRect().width;
      if (settled && !reduced) animate(width, next, motionTokens.spring.morph); else width.jump(next);
      settled = true;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [reduced, width]);
  return <motion.span className={[styles.swap, className].filter(Boolean).join(" ")} style={{ width }}>
    <span ref={inner} className={styles.swapInner}>
      <AnimatePresence mode="popLayout" initial={false} custom={direction}>
        <motion.span key={value} className={styles.swapText} custom={direction} variants={reduced ? fade : rise} initial="enter" animate="shown" exit="gone">{value}</motion.span>
      </AnimatePresence>
    </span>
  </motion.span>;
}

/** The arrow fades in where a column becomes sorted and flips on a spring when the direction changes. */
function SortGlyph({ active, descending, reduced }: { active: boolean; descending: boolean; reduced: boolean }) {
  const rotate = useMotionValue(descending ? 180 : 0);
  const seen = useRef({ active, hiddenAt: -Infinity });
  useLayoutEffect(() => {
    const state = seen.current;
    if (active) {
      // Turn only while the arrow is visible; a freshly shown arrow starts pointing the right way.
      const visible = state.active || performance.now() - state.hiddenAt < 160;
      if (visible && !reduced) animate(rotate, descending ? 180 : 0, motionTokens.spring.snappy);
      else rotate.jump(descending ? 180 : 0);
    } else if (state.active) state.hiddenAt = performance.now();
    state.active = active;
  }, [active, descending, reduced, rotate]);
  const transition: Transition = reduced ? instant : active ? { opacity: enter, filter: enter, scale: motionTokens.spring.snappy } : { duration: motionTokens.duration.instant, ease: [...motionTokens.ease.standard] };
  return <span className={styles.sortIcon} aria-hidden="true">
    <ArrowUp className={styles.sortHint} size={16} strokeWidth={1.75} />
    <motion.span className={styles.sortArrow} style={{ rotate }} initial={false} animate={active ? { opacity: 1, scale: 1, filter: blur(0) } : { opacity: 0, scale: .6, filter: blur(motionTokens.blur.subtle) }} transition={transition}><ArrowUp size={16} strokeWidth={1.75} /></motion.span>
  </span>;
}

function SelectBox({ checked, mixed = false, label, nav, reduced, onToggle, inputRef }: { checked: boolean; mixed?: boolean; label: string; nav: "head" | "row"; reduced: boolean; onToggle: (extend: boolean) => void; inputRef?: RefObject<HTMLInputElement | null> }) {
  const local = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? local;
  const on = checked || mixed;
  useLayoutEffect(() => { if (ref.current) ref.current.indeterminate = mixed; }, [mixed, ref]);
  const opacity: Transition = { duration: on ? motionTokens.duration.instant : motionTokens.duration.fast, ease: [...motionTokens.ease.standard] };
  return <label className={styles.selectHit}>
    <input ref={ref} type="checkbox" className={styles.selectInput} checked={checked} aria-label={label} data-nav={nav} onChange={event => onToggle((event.nativeEvent as MouseEvent).shiftKey === true)} />
    <span className={styles.selectBox} data-on={on || undefined} aria-hidden="true">
      <motion.span className={styles.selectFill} initial={false} animate={{ opacity: on ? 1 : 0, scale: on ? 1 : .6 }} transition={reduced ? { duration: 0 } : { scale: motionTokens.spring.snappy, opacity }} />
      <svg className={styles.selectMark} viewBox="0 0 18 18" fill="none" focusable="false">
        <motion.path initial={false} animate={{ d: mixed ? dashPath : checkPath, pathLength: on ? 1 : 0, opacity: on ? 1 : 0 }} transition={reduced ? { duration: 0 } : { d: motionTokens.spring.morph, pathLength: motionTokens.spring.snappy, opacity }} stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  </label>;
}

export function SortableDataTable<T extends Record<string, unknown>>({ rows, columns, rowKey, caption = "Data table", emptyMessage = "No rows to show", sort: sortProp, defaultSort, externalSort = false, onSortChange, selectable = false, selectedKeys, defaultSelectedKeys, onSelectionChange, itemName = { one: "row", other: "rows" }, onRowClick, onBeforeEntityNavigate, privacyMask = false, tableTestId, getRowTestId, locale, labels }: SortableDataTableProps<T>) {
  const reduced = useReducedMotion() ?? false;
  const tableRef = useRef<HTMLTableElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const anchor = useRef<string | null>(null);
  const [internalSort, setInternalSort] = useState<SortState | null>(defaultSort ?? null);
  const sort = sortProp !== undefined ? sortProp : internalSort;
  const [announcement, setAnnouncement] = useState("");
  const [internalSelection, setInternalSelection] = useState<string[]>(defaultSelectedKeys ?? []);
  const selection = useMemo(() => new Set(selectedKeys ?? internalSelection), [internalSelection, selectedKeys]);

  const sortedRows = useMemo(
    () => (externalSort ? rows : sortTableRows(rows, columns, sort, locale)),
    [columns, externalSort, locale, rows, sort],
  );

  const numeric = useMemo(() => new Set(columns.filter(column => column.numeric ?? (rows.some(row => typeof row[column.key] === "number") && rows.every(row => typeof row[column.key] === "number" || isEmpty(row[column.key])))).map(column => column.key)), [columns, rows]);
  const getRowKey = (row: T) => String(typeof rowKey === "function" ? rowKey(row) : row[rowKey]);
  const keys = sortedRows.map(getRowKey);
  const order = keys.join("\u0000");
  const selectedCount = keys.filter(key => selection.has(key)).length;
  const allSelected = keys.length > 0 && selectedCount === keys.length;

  const hasRows = sortedRows.length > 0;
  // Invariant under sorting (same rows, different order), while resetting measurement if
  // rows transition from empty/sparse to populated columns.
  const populatedColumnsSignature = useMemo(
    () =>
      hasRows
        ? columns
            .map((column) =>
              sortedRows.some((row) => !isEmpty(row[column.key])) ? "1" : "0",
            )
            .join("")
        : "",
    [columns, hasRows, sortedRows],
  );

  // Measure the natural column widths once rows & container width are ready, then hold them
  // with an explicit pixel fixed layout so sorting never reflows columns and modal tables
  // never hit Blink's intrinsic max-content width blow-up.
  const signature = [
    selectable ? "select" : "",
    hasRows ? "rows" : "empty",
    populatedColumnsSignature,
    ...columns.map((column) => `${column.key}=${column.width ?? ""}`),
  ].join("\u0000");

  const [locked, setLocked] = useState<{
    signature: string;
    layout: LockedColumnLayout;
  } | null>(null);
  const lockedLayout = hasRows && locked?.signature === signature ? locked.layout : null;

  useLayoutEffect(() => {
    if (!hasRows) {
      setLocked((prev) => (prev ? null : prev));
      return;
    }
    const table = tableRef.current;
    const scroller = scrollerRef.current;
    if (!table || !scroller || lockedLayout) return;

    let cancelled = false;
    let rafId = 0;
    let rafRetries = 0;
    const MAX_TRANSFORM_RETRIES = 30;
    let observer: ResizeObserver | null = null;

    const measure = () => {
      if (cancelled) return true;
      const tableStyle = getComputedStyle(table);
      if (tableStyle.display !== "table") return false;
      const containerWidth = readContainerWidth(scroller);
      const tableRectWidth = table.getBoundingClientRect().width;
      if (containerWidth <= 0 || tableRectWidth <= 0) {
        if (
          !rafId &&
          table.offsetWidth > 0 &&
          tableRectWidth <= 0 &&
          rafRetries < MAX_TRANSFORM_RETRIES
        ) {
          rafRetries += 1;
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            if (!cancelled && measure()) {
              observer?.disconnect();
            }
          });
        }
        return false;
      }

      const cells = Array.from(table.querySelectorAll<HTMLElement>("thead th[data-key]"));
      if (cells.length !== columns.length) return false;

      const measuredByKey = new Map<string, number>();
      for (const cell of cells) {
        const key = cell.dataset.key ?? "";
        const width = readLayoutWidth(cell);
        if (!key || width <= 0) return false;
        measuredByKey.set(key, width);
      }

      const specs: ColumnWidthSpec[] = [];
      for (const column of columns) {
        const measuredWidth = measuredByKey.get(column.key);
        if (!measuredWidth || measuredWidth <= 0) return false;
        specs.push({
          key: column.key,
          explicitWidth: column.width,
          measuredWidth,
        });
      }

      const parsedMinWidth = Number.parseFloat(tableStyle.minWidth ?? "");
      const minTableWidth = Number.isFinite(parsedMinWidth) && parsedMinWidth > 0 ? parsedMinWidth : 0;
      const layout = computeLockedColumnLayout({
        columns: specs,
        containerWidth,
        minTableWidth,
        selectable,
      });
      if (!layout) return false;

      setLocked({ signature, layout });
      return true;
    };

    if (measure()) return;
    observer = new ResizeObserver(() => {
      if (measure()) observer?.disconnect();
    });
    observer.observe(table);
    observer.observe(scroller);
    return () => {
      cancelled = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      observer?.disconnect();
    };
  }, [columns, hasRows, lockedLayout, selectable, signature]);

  // Re-measure cleanly whenever the enclosing scroller viewport genuinely resizes
  // (e.g. window resize, sidebar toggle, or Dialog finishing layout expansion).
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!hasRows || !scroller || !lockedLayout) return;

    const baselineWidth = Math.floor(readContainerWidth(scroller));
    if (baselineWidth <= 0) return;

    const observer = new ResizeObserver(() => {
      const nextWidth = Math.floor(readContainerWidth(scroller));
      if (nextWidth > 0 && Math.abs(nextWidth - baselineWidth) > 1) {
        setLocked(null);
      }
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [hasRows, lockedLayout]);

  // A still tint under the sorted column fills the gaps that open while rows pass each other.
  const [band, setBand] = useState<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const table = tableRef.current;
    const key = sort?.key;
    const update = () => {
      const cell = key ? table?.querySelector<HTMLElement>(`thead th[data-key="${CSS.escape(key)}"]`) : null;
      setBand(current => !cell ? null : current?.left === cell.offsetLeft && current.width === cell.offsetWidth ? current : { left: cell.offsetLeft, width: cell.offsetWidth });
    };
    update();
    if (!table || !key) return;
    const observer = new ResizeObserver(update);
    observer.observe(table);
    return () => observer.disconnect();
  }, [sort?.key, lockedLayout]);

  const shownCount = selectedCount || keys.length;
  const noun = selectedCount ? "selected" : keys.length === 1 ? itemName.one : itemName.other;
  const [lastCount, setLastCount] = useState(shownCount);
  const [countDirection, setCountDirection] = useState(1);
  if (shownCount !== lastCount) { setLastCount(shownCount); setCountDirection(shownCount > lastCount ? 1 : -1); }

  function sortBy(column: DataColumn<T>) {
    const nextDirection: SortDirection =
      sort?.key === column.key
        ? sort.direction === "asc"
          ? "desc"
          : "asc"
        : column.defaultSortDirection ?? "asc";
    const next: SortState = { key: column.key, direction: nextDirection };
    if (sortProp === undefined) setInternalSort(next);
    onSortChange?.(next);
    setAnnouncement(`Sorted by ${column.label}, ${next.direction === "asc" ? "ascending" : "descending"}`);
  }

  function commit(next: Set<string>) {
    const list = keys.filter(key => next.has(key));
    if (selectedKeys === undefined) setInternalSelection(list);
    onSelectionChange?.(list);
    setAnnouncement(list.length ? `${list.length} of ${keys.length} selected` : "Selection cleared");
  }

  function toggleRow(key: string, extend: boolean) {
    const next = new Set(selection);
    const checked = !selection.has(key);
    const from = extend && anchor.current ? keys.indexOf(anchor.current) : -1;
    const to = keys.indexOf(key);
    (from < 0 ? [key] : keys.slice(Math.min(from, to), Math.max(from, to) + 1)).forEach(item => checked ? next.add(item) : next.delete(item));
    anchor.current = key;
    commit(next);
  }

  function clearSelection() {
    commit(new Set());
    selectAllRef.current?.focus();
  }

  function handleRowClick(event: ReactMouseEvent<HTMLTableRowElement>, key: string, row: T) {
    if ((!selectable && !onRowClick) || (event.target as HTMLElement).closest("a, button, input, label, select, textarea, [role='button'], [contenteditable='true']") || window.getSelection()?.toString()) return;
    if (selectable) {
      toggleRow(key, event.shiftKey);
      // Keep the keyboard path where the pointer left off, so arrows continue from this row.
      event.currentTarget.querySelector<HTMLInputElement>("input[type='checkbox']")?.focus({ preventScroll: true });
    }
    onRowClick?.(row, event);
  }

  /** Arrows walk the header controls and the row checkboxes; Escape clears the selection. */
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (event.key === "Escape" && selectedCount) {
      event.preventDefault();
      event.stopPropagation();
      if (target.dataset.clear !== undefined) clearSelection(); else commit(new Set());
      return;
    }
    const nav = target.dataset.nav;
    if (!nav) return;
    const list = (name: string) => [...event.currentTarget.querySelectorAll<HTMLElement>(`[data-nav="${name}"]`)];
    const items = list(nav);
    const index = items.indexOf(target);
    const steps: Record<string, [HTMLElement[], number]> = nav === "head"
      ? { ArrowRight: [items, index + 1], ArrowLeft: [items, index - 1], Home: [items, 0], End: [items, items.length - 1], ...(target === selectAllRef.current ? { ArrowDown: [list("row"), 0] } : {}) }
      : { ArrowDown: [items, index + 1], ArrowUp: index === 0 && selectAllRef.current ? [[selectAllRef.current], 0] : [items, index - 1], Home: [items, 0], End: [items, items.length - 1] };
    const step = steps[event.key];
    const next = step?.[0][step[1]];
    if (!next) return;
    event.preventDefault();
    next.focus();
  }

  return <div className={styles.wrapper} data-table-wrapper="" data-bi-panel="auto-nested" onKeyDown={onKeyDown}>
    <div className={styles.scrollerWrap}>
      <div ref={scrollerRef} className={styles.scroller} data-table-scroller="">
        {band ? <span className={styles.band} style={{ left: band.left, width: band.width }} aria-hidden="true" /> : null}
        <table
          ref={tableRef}
          role="table"
          data-testid={tableTestId}
          className={styles.table}
          data-fixed={lockedLayout ? "" : undefined}
          data-selectable={selectable || undefined}
          style={
            lockedLayout?.needsHorizontalScroll
              ? {
                  width: `${lockedLayout.tableWidth}px`,
                  minWidth: `${lockedLayout.tableWidth}px`,
                }
              : undefined
          }
        >
          <caption>{caption}</caption>
          <colgroup>
            {selectable ? <col className={styles.selectCol} /> : null}
            {columns.map((column) => (
              <col
                key={column.key}
                style={{
                  width: lockedLayout
                    ? `${lockedLayout.widths[column.key]}px`
                    : column.width !== undefined
                      ? typeof column.width === "number"
                        ? `${column.width}px`
                        : column.width
                      : undefined,
                }}
              />
            ))}
          </colgroup>
          <thead role="rowgroup"><tr role="row">
            {selectable ? <th scope="col" role="columnheader" className={styles.selectCell}><SelectBox inputRef={selectAllRef} checked={allSelected} mixed={selectedCount > 0 && !allSelected} label="Select all rows" nav="head" reduced={reduced} onToggle={() => commit(allSelected ? new Set() : new Set(keys))} /></th> : null}
            {columns.map((column, index) => {
              const active = sort?.key === column.key;
              const sortable = column.sortable !== false;
              return <th key={column.key} scope="col" role="columnheader" data-key={column.key} data-primary={index === 0 || undefined} data-sorted={active || undefined} data-numeric={numeric.has(column.key) || undefined} data-sortable={sortable || undefined} aria-sort={!sortable ? undefined : active ? (sort.direction === "asc" ? "ascending" : "descending") : "none"}>
                {sortable ? <button className={styles.sortButton} type="button" data-nav="head" onClick={() => sortBy(column)} aria-label={`Sort by ${column.label}${active ? `, currently ${sort.direction === "asc" ? "ascending" : "descending"}` : ""}`}>
                  <span className={styles.sortInner}><span>{column.label}</span><SortGlyph active={active} descending={active && sort.direction === "desc"} reduced={reduced} /></span>
                </button> : column.label}
              </th>;
            })}
          </tr></thead>
          <tbody role="rowgroup">{sortedRows.length ? sortedRows.map((row, index) => {
            const key = keys[index]!;
            const selected = selectable && selection.has(key);
            return <motion.tr key={key} role="row" data-testid={getRowTestId?.(row, index)} layout={reduced ? false : "position"} layoutDependency={order} transition={motionTokens.spring.smooth} data-selected={selected || undefined} style={onRowClick ? { cursor: "pointer" } : undefined} tabIndex={onRowClick && !selectable ? 0 : undefined} onClick={event => handleRowClick(event, key, row)} onKeyDown={onRowClick && !selectable ? event => { if (event.target !== event.currentTarget) return; if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onRowClick(row, event); } } : undefined} onMouseDown={event => { if (selectable && event.shiftKey) event.preventDefault(); }}>
              {selectable ? <td role="cell" className={styles.selectCell}><SelectBox checked={selected} label={`Select ${String(row[columns[0]?.key as string] ?? key)}`} nav="row" reduced={reduced} onToggle={extend => toggleRow(key, extend)} /></td> : null}
              {columns.map((column, columnIndex) => {
                let cellContent: ReactNode;
                if (column.render) {
                  cellContent = column.render(row[column.key], row);
                } else if (column.entityRef || column.entityType) {
                  const extracted = extractRowEntityRef(row, {
                    id: column.key,
                    entityType: column.entityType,
                    entityRef: column.entityRef,
                    entityRelation: column.entityRelation,
                  });
                  cellContent = extracted ? (
                    <EntityRefCell
                      entityType={extracted.entityType}
                      entityId={extracted.entityId}
                      label={extracted.label}
                      avatarUrl={extracted.avatarUrl}
                      hoverSubtitle={extracted.subtitle}
                      relation={extracted.relation}
                      row={row}
                      fallback="—"
                      masked={privacyMask}
                      sourceContext={column.entitySourceContext}
                      onBeforeNavigate={onBeforeEntityNavigate}
                    />
                  ) : (
                    String(row[column.key] ?? "—")
                  );
                } else if (column.entityRelation) {
                  const extracted = extractRowEntityRelation(row, {
                    id: column.key,
                    entityRelation: column.entityRelation,
                  });
                  const displayText =
                    extracted?.displayValue === null || extracted?.displayValue === undefined
                      ? ""
                      : String(extracted.displayValue);
                  cellContent = extracted ? (
                    <EntityRelationValue
                      entityType={extracted.entityType}
                      entityId={extracted.entityId}
                      relation={extracted.relation}
                      row={row}
                      label={displayText}
                      fallback="–"
                      masked={privacyMask}
                      sourceContext={column.entitySourceContext}
                      onBeforeNavigate={onBeforeEntityNavigate}
                    />
                  ) : (
                    String(row[column.key] ?? "–")
                  );
                } else {
                  cellContent = String(row[column.key] ?? "–");
                }
                return <td key={column.key} role="cell" data-label={column.label} data-primary={columnIndex === 0 || undefined} data-sorted={sort?.key === column.key || undefined} data-numeric={numeric.has(column.key) || undefined}>{cellContent}</td>;
              })}
            </motion.tr>;
          }) : <tr role="row"><td role="cell" className={styles.empty} colSpan={columns.length + (selectable ? 1 : 0)}>{emptyMessage}</td></tr>}</tbody>
        </table>
      </div>
      <ScrollThumb scroller={scrollerRef} axis="both" />
    </div>
    {selectable ? <div className={styles.footer} data-table-footer="">
      <span className={styles.srOnly}>{shownCount} {noun}</span>
      <span className={styles.count} data-active={selectedCount > 0 || undefined} aria-hidden="true">
        <Swap className={styles.number} value={String(shownCount)} direction={countDirection} reduced={reduced} />
        <Swap value={noun} direction={selectedCount ? 1 : -1} reduced={reduced} />
      </span>
      <AnimatePresence initial={false}>{selectedCount ? <motion.button key="clear" type="button" className={styles.clear} data-clear="" onClick={clearSelection} initial={reduced ? { opacity: 0 } : { opacity: 0, scale: .96, filter: blur(motionTokens.blur.soft) }} animate={{ opacity: 1, scale: 1, filter: blur(0) }} exit={reduced ? { opacity: 0, transition: instant } : { opacity: 0, scale: .98, filter: blur(motionTokens.blur.subtle), transition: leave }} transition={reduced ? instant : enter} whileTap={reduced ? undefined : { scale: .97, transition: { duration: motionTokens.duration.instant } }}>{labels?.clearSelection ?? "Clear selection"}</motion.button> : null}</AnimatePresence>
    </div> : null}
    <p className={styles.srOnly} role="status">{announcement}</p>
  </div>;
}

export default SortableDataTable;
