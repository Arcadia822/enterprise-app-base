"use client";

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { motion } from "motion/react";
import { MOTION_TRANSITIONS, motionTokens, useEffectiveReducedMotion } from "../../motion.ts";
import styles from "./chart-legend.module.css";

export type ChartLegendOrientation = "row" | "column";

export type ChartLegendSwatchVariant = "dot" | "square" | "line" | "dashed";

export interface ChartLegendItem {
  key: string;
  label: ReactNode;
  color: string;
  swatchVariant?: ChartLegendSwatchVariant;
  value?: ReactNode;
  share?: ReactNode;
  /** Optional secondary line beneath label (useful in column legends, e.g. grouped "Other" members). */
  description?: ReactNode;
  piiKind?: string;
  testId?: string;
  ariaLabel?: string;
}

export interface ChartLegendProps {
  items: readonly ChartLegendItem[];
  orientation?: ChartLegendOrientation;
  /** Controlled excluded/hidden item keys. */
  hiddenKeys?: ReadonlySet<string> | readonly string[];
  /** Uncontrolled initial excluded/hidden item keys. */
  defaultHiddenKeys?: readonly string[];
  /** Fired with the next array of excluded keys whenever an item is toggled. */
  onHiddenKeysChange?: (next: string[]) => void;
  /** Fired for each single toggle with `(key, nextExcluded)`. */
  onToggle?: (key: string, nextExcluded: boolean) => void;
  /**
   * Whether items render as interactive click-to-exclude buttons.
   * Defaults to `true`. Pass `false` for clean read-only legends (e.g. status keys).
   */
  interactive?: boolean;
  /** Called on mouse hover or keyboard focus-visible with the hovered key, or `null` on leave/blur. */
  onHoverChange?: (key: string | null) => void;
  /** Highlighted/active item key (e.g. hovered on the chart plot). */
  activeKey?: string | null;
  /** Optional pinned/selected key for charts with an independent selection state. */
  pinnedKey?: string | null;
  /**
   * Optional activation override (e.g. DonutChart `legendAction="select"`).
   * When omitted, clicking an interactive item toggles exclusion in `hiddenKeys`.
   */
  onItemActivate?: (key: string) => void;
  /** When true, `aria-pressed` reflects `pinnedKey === item.key` instead of `!excluded`. */
  selectionMode?: boolean;
  /** Optional Escape-key handler when focus is inside the legend. */
  onEscape?: () => void;
  /** Optional trailing slot (e.g. reset action, unit caption, or doc link). */
  trailing?: ReactNode;
  className?: string;
  ariaLabel?: string;
  testId?: string;
  ref?: Ref<HTMLDivElement>;
}

/** Normalizes a Set or array of legend keys into a deduplicated string array preserving order. */
export function normalizeLegendKeyList(
  keys: ReadonlySet<string> | readonly string[] | undefined,
): string[] {
  if (!keys) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

export function ChartLegend({
  items,
  orientation = "row",
  hiddenKeys,
  defaultHiddenKeys,
  onHiddenKeysChange,
  onToggle,
  interactive = true,
  onHoverChange,
  activeKey = null,
  pinnedKey = null,
  onItemActivate,
  selectionMode = false,
  onEscape,
  trailing,
  className,
  ariaLabel = "Chart legend",
  testId,
  ref,
}: ChartLegendProps) {
  const reduced = useEffectiveReducedMotion();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const lastHoveredRef = useRef<string | null>(null);
  const [ownHidden, setOwnHidden] = useState<string[]>(() =>
    normalizeLegendKeyList(defaultHiddenKeys),
  );

  const emitHover = useCallback(
    (next: string | null) => {
      if (lastHoveredRef.current === next) return;
      lastHoveredRef.current = next;
      onHoverChange?.(next);
    },
    [onHoverChange],
  );

  const hiddenList = useMemo(
    () => (hiddenKeys !== undefined ? normalizeLegendKeyList(hiddenKeys) : ownHidden),
    [hiddenKeys, ownHidden],
  );
  const hiddenSet = useMemo(() => new Set(hiddenList), [hiddenList]);

  const setRootNode = useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node;
      if (typeof ref === "function") {
        ref(node);
      } else if (ref && "current" in ref) {
        (ref as { current: HTMLDivElement | null }).current = node;
      }
    },
    [ref],
  );

  const handleToggle = useCallback(
    (key: string) => {
      if (onItemActivate) {
        onItemActivate(key);
        return;
      }
      const wasExcluded = hiddenSet.has(key);
      const nextExcluded = !wasExcluded;
      const next = nextExcluded
        ? [...hiddenList, key]
        : hiddenList.filter((entry) => entry !== key);
      if (hiddenKeys === undefined) {
        setOwnHidden(next);
      }
      onHiddenKeysChange?.(next);
      onToggle?.(key, nextExcluded);
    },
    [hiddenKeys, hiddenList, hiddenSet, onHiddenKeysChange, onItemActivate, onToggle],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "Escape") {
        emitHover(null);
        if (onEscape) {
          event.preventDefault();
          onEscape();
        }
        return;
      }
      const count = items.length;
      if (count <= 1) return;

      let nextIndex: number | null = null;
      if (orientation === "row") {
        if (event.key === "ArrowRight") nextIndex = (index + 1) % count;
        else if (event.key === "ArrowLeft") nextIndex = (index - 1 + count) % count;
      } else {
        if (event.key === "ArrowDown") nextIndex = (index + 1) % count;
        else if (event.key === "ArrowUp") nextIndex = (index - 1 + count) % count;
      }
      if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = count - 1;

      if (nextIndex === null) return;
      event.preventDefault();
      buttonRefs.current[nextIndex]?.focus();
    },
    [emitHover, items.length, onEscape, orientation],
  );

  const handleBlur = useCallback(
    (event: FocusEvent<HTMLButtonElement>) => {
      if (!onHoverChange) return;
      const related = event.relatedTarget;
      if (related && rootRef.current?.contains(related as Node)) return;
      emitHover(null);
    },
    [emitHover, onHoverChange],
  );

  if (items.length === 0 && (trailing === undefined || trailing === null)) {
    return null;
  }

  const swatchTransition = reduced
    ? MOTION_TRANSITIONS.none
    : { ...motionTokens.spring.snappy, opacity: MOTION_TRANSITIONS.fast };
  const labelTransition = reduced ? MOTION_TRANSITIONS.none : MOTION_TRANSITIONS.fast;
  const buttonTransition = reduced ? MOTION_TRANSITIONS.none : MOTION_TRANSITIONS.snappySpring;

  return (
    <div
      ref={setRootNode}
      className={[styles.root, className].filter(Boolean).join(" ")}
      data-chart-legend=""
      data-orientation={orientation}
      data-interactive={interactive ? "true" : "false"}
      data-testid={testId}
    >
      <div
        className={styles.list}
        role={interactive ? "group" : "list"}
        aria-label={ariaLabel}
        onPointerLeave={() => {
          if (interactive) emitHover(null);
        }}
      >
        {items.map((item, index) => {
          const variant = item.swatchVariant ?? "dot";
          const excluded = interactive && hiddenSet.has(item.key);
          const isLineSwatch = variant === "line" || variant === "dashed";
          const itemTestId =
            item.testId ?? (testId ? `${testId}-item-${item.key}` : undefined);

          const swatchAnimate = isLineSwatch
            ? { opacity: excluded ? 0.45 : 1, scaleX: excluded ? 0.55 : 1 }
            : { opacity: excluded ? 0.55 : 1, scale: excluded ? 0.85 : 1 };

          const content = (
            <>
              <motion.span
                className={styles.swatch}
                style={{ color: item.color }}
                data-variant={variant}
                data-excluded={excluded ? "true" : "false"}
                aria-hidden="true"
                initial={false}
                animate={swatchAnimate}
                transition={swatchTransition}
              />
              <span className={styles.text}>
                <motion.span
                  className={styles.label}
                  data-pii={item.piiKind || undefined}
                  initial={false}
                  animate={{ opacity: excluded ? 0.68 : 1 }}
                  transition={labelTransition}
                >
                  {item.label}
                </motion.span>
                {item.description !== undefined && item.description !== null ? (
                  <span className={styles.description}>{item.description}</span>
                ) : null}
              </span>
              {item.value !== undefined && item.value !== null ? (
                <span
                  className={styles.value}
                  data-pii={item.piiKind || undefined}
                  aria-hidden={item.ariaLabel ? "true" : undefined}
                >
                  {item.value}
                </span>
              ) : null}
              {item.share !== undefined && item.share !== null ? (
                <span
                  className={styles.share}
                  aria-hidden={item.ariaLabel ? "true" : undefined}
                >
                  {item.share}
                </span>
              ) : null}
            </>
          );

          if (!interactive) {
            return (
              <div
                key={item.key}
                role="listitem"
                className={styles.staticItem}
                data-legend-item={item.key}
                data-excluded="false"
                data-state="static"
                data-active={activeKey === item.key ? "true" : undefined}
                data-swatch-variant={variant}
                data-testid={itemTestId}
                aria-label={item.ariaLabel}
              >
                {content}
              </div>
            );
          }

          return (
            <motion.button
              key={item.key}
              ref={(node) => {
                buttonRefs.current[index] = node;
              }}
              type="button"
              className={styles.item}
              aria-pressed={selectionMode ? pinnedKey === item.key : !excluded}
              aria-label={item.ariaLabel}
              data-legend-item={item.key}
              data-excluded={excluded ? "true" : "false"}
              data-state={excluded ? "disabled" : "active"}
              data-active={activeKey === item.key ? "true" : undefined}
              data-pinned={pinnedKey === item.key ? "true" : undefined}
              data-swatch-variant={variant}
              data-testid={itemTestId}
              whileTap={reduced ? undefined : { scale: 0.975 }}
              transition={buttonTransition}
              onClick={() => handleToggle(item.key)}
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse") {
                  emitHover(item.key);
                }
              }}
              onPointerLeave={(event) => {
                if (event.pointerType === "mouse") {
                  emitHover(null);
                }
              }}
              onFocus={(event) => {
                if (event.currentTarget.matches?.(":focus-visible")) {
                  emitHover(item.key);
                }
              }}
              onBlur={handleBlur}
              onKeyDown={(event) => handleKeyDown(event, index)}
            >
              {content}
            </motion.button>
          );
        })}
      </div>
      {trailing !== undefined && trailing !== null ? (
        <div
          className={styles.trailing}
          data-testid={testId ? `${testId}-trailing` : undefined}
        >
          {trailing}
        </div>
      ) : null}
    </div>
  );
}

export default ChartLegend;
