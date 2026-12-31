"use client";

import * as React from "react";
import {
  ChartLegend,
  type ChartLegendOrientation,
  type ChartLegendProps,
} from "../chart-legend/index.ts";
import {
  PanelSurface,
  type PanelSurfaceElementMap,
  type PanelSurfaceProps,
  type PanelSurfaceTag,
} from "./panel-surface.tsx";
import styles from "./panel-block.module.css";

export type PanelBlockLegendPlacement = "bottom" | "right" | "top";

const RIGHT_LEGEND_MIN_WIDTH = 520;

export interface PanelBlockProps<T extends PanelSurfaceTag = "section">
  extends Omit<PanelSurfaceProps<T>, "title"> {
  /** Structured panel title (string or custom ReactNode). */
  title?: React.ReactNode;
  /** Optional subtitle below the title. */
  subtitle?: React.ReactNode;
  /** Optional badges rendered inline alongside the title. */
  badges?: React.ReactNode;
  /** Optional top-right header action controls (e.g. ChartDocLink, export button). */
  headerActions?: React.ReactNode;
  /** Optional controls bar beneath the header (e.g. view/level switcher). */
  controls?: React.ReactNode;
  /** Main visualization or panel body content. */
  children?: React.ReactNode;
  /**
   * Legend slot:
   * - Pass a `ChartLegendProps` object (`{ items: [...] }`) to auto-render `ChartLegend`
   *   with orientation synced to `legendPlacement`.
   * - Pass any custom `ReactNode` to render it as-is inside the structured legend region.
   */
  legend?: ChartLegendProps | React.ReactNode;
  /** Placement of the legend relative to the main body. Default `"bottom"`. */
  legendPlacement?: PanelBlockLegendPlacement;
  /** Optional footer bar below body & legend (e.g. funnel bypass/footnote bar). */
  footer?: React.ReactNode;
  /** Optional test ID forwarded to the PanelSurface root; sub-slots derive `${testId}-*`. */
  testId?: string;
}

/**
 * Type guard distinguishing a structured `ChartLegendProps` object from an arbitrary `ReactNode`.
 */
export function isChartLegendProps(
  legend: ChartLegendProps | React.ReactNode,
): legend is ChartLegendProps {
  if (
    legend === null ||
    legend === undefined ||
    typeof legend !== "object" ||
    Array.isArray(legend) ||
    React.isValidElement(legend)
  ) {
    return false;
  }
  return "items" in legend && Array.isArray((legend as { items?: unknown }).items);
}

function assignRef<E>(ref: React.Ref<E> | undefined, value: E | null): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
  } else if ("current" in ref) {
    (ref as { current: E | null }).current = value;
  }
}

function PanelBlockInner<T extends PanelSurfaceTag = "section">(
  {
    title,
    subtitle,
    badges,
    headerActions,
    controls,
    children,
    legend,
    legendPlacement = "bottom",
    footer,
    testId,
    className,
    ...surfaceProps
  }: PanelBlockProps<T>,
  forwardedRef: React.ForwardedRef<PanelSurfaceElementMap[T]>,
) {
  const hostRef = React.useRef<PanelSurfaceElementMap[T] | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = React.useState(0);

  const setMergedRef = React.useCallback(
    (node: PanelSurfaceElementMap[T] | null) => {
      hostRef.current = node;
      assignRef(forwardedRef, node);
    },
    [forwardedRef],
  );

  React.useLayoutEffect(() => {
    if (legendPlacement !== "right") return;
    const node = contentRef.current ?? hostRef.current;
    if (!node) return;
    const updateWidth = (rawWidth: number) => {
      const nextWidth = Number.isFinite(rawWidth) ? Math.round(rawWidth) : 0;
      setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    };
    updateWidth(Number(node.clientWidth) || 0);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const boxWidth = entry?.contentBoxSize?.[0]?.inlineSize ?? entry?.contentRect?.width;
      updateWidth(boxWidth !== undefined ? boxWidth : Number(node.clientWidth) || 0);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [legendPlacement]);

  const restRecord = surfaceProps as Record<string, unknown>;
  const resolvedTestId =
    testId ?? (typeof restRecord["data-testid"] === "string" ? restRecord["data-testid"] : undefined);

  const hasTitle = title !== undefined && title !== null && title !== false;
  const hasBadges = badges !== undefined && badges !== null && badges !== false;
  const hasSubtitle = subtitle !== undefined && subtitle !== null && subtitle !== false;
  const hasHeaderActions =
    headerActions !== undefined && headerActions !== null && headerActions !== false;
  const hasHeader = hasTitle || hasBadges || hasSubtitle || hasHeaderActions;
  const hasControls = controls !== undefined && controls !== null && controls !== false;
  const legendIsSpec = isChartLegendProps(legend);
  const hasLegend =
    legend !== undefined &&
    legend !== null &&
    legend !== false &&
    (!legendIsSpec ||
      legend.items.length > 0 ||
      (legend.trailing !== undefined && legend.trailing !== null));
  const hasFooter = footer !== undefined && footer !== null && footer !== false;

  const autoLegendOrientation: ChartLegendOrientation =
    legendPlacement === "right"
      ? containerWidth > 0 && containerWidth < RIGHT_LEGEND_MIN_WIDTH
        ? "row"
        : "column"
      : "row";

  const resolvedLegendNode = hasLegend
    ? legendIsSpec
      ? React.createElement(ChartLegend, {
          ...legend,
          orientation: legend.orientation ?? autoLegendOrientation,
          testId: legend.testId ?? (resolvedTestId ? `${resolvedTestId}-legend` : undefined),
        })
      : legend
    : null;

  const resolvedLegendOrientation: ChartLegendOrientation | undefined = hasLegend
    ? legendIsSpec
      ? (legend.orientation ?? autoLegendOrientation)
      : autoLegendOrientation
    : undefined;

  const legendEl =
    resolvedLegendNode !== null ? (
      <div
        className={styles.legend}
        data-panel-block-slot="legend"
        data-testid={resolvedTestId ? `${resolvedTestId}-legend-slot` : undefined}
      >
        {resolvedLegendNode}
      </div>
    ) : null;

  const bodyEl = (
    <div
      className={styles.body}
      data-panel-block-slot="body"
      data-testid={resolvedTestId ? `${resolvedTestId}-body` : undefined}
    >
      {children}
    </div>
  );

  const mergedClassName = [styles.panel, className].filter(Boolean).join(" ");

  return (
    <PanelSurface
      {...(surfaceProps as PanelSurfaceProps<T>)}
      ref={setMergedRef}
      className={mergedClassName}
      data-panel-block=""
      data-testid={resolvedTestId}
    >
      {hasHeader ? (
        <div
          className={styles.header}
          data-panel-block-slot="header"
          data-testid={resolvedTestId ? `${resolvedTestId}-header` : undefined}
        >
          <div className={styles.headingGroup}>
            {hasTitle || hasBadges ? (
              <div className={styles.titleRow}>
                {hasTitle ? (
                  typeof title === "string" || typeof title === "number" ? (
                    <h3
                      className={styles.title}
                      data-testid={resolvedTestId ? `${resolvedTestId}-title` : undefined}
                    >
                      {title}
                    </h3>
                  ) : (
                    <div
                      className={styles.title}
                      data-testid={resolvedTestId ? `${resolvedTestId}-title` : undefined}
                    >
                      {title}
                    </div>
                  )
                ) : null}
                {hasBadges ? (
                  <div
                    className={styles.badges}
                    data-testid={resolvedTestId ? `${resolvedTestId}-badges` : undefined}
                  >
                    {badges}
                  </div>
                ) : null}
              </div>
            ) : null}
            {hasSubtitle ? (
              typeof subtitle === "string" || typeof subtitle === "number" ? (
                <p
                  className={styles.subtitle}
                  data-testid={resolvedTestId ? `${resolvedTestId}-subtitle` : undefined}
                >
                  {subtitle}
                </p>
              ) : (
                <div
                  className={styles.subtitle}
                  data-testid={resolvedTestId ? `${resolvedTestId}-subtitle` : undefined}
                >
                  {subtitle}
                </div>
              )
            ) : null}
          </div>
          {hasHeaderActions ? (
            <div
              className={styles.headerActions}
              data-panel-block-slot="header-actions"
              data-testid={resolvedTestId ? `${resolvedTestId}-header-actions` : undefined}
            >
              {headerActions}
            </div>
          ) : null}
        </div>
      ) : null}

      {hasControls ? (
        <div
          className={styles.controls}
          data-panel-block-slot="controls"
          data-testid={resolvedTestId ? `${resolvedTestId}-controls` : undefined}
        >
          {controls}
        </div>
      ) : null}

      <div
        ref={contentRef}
        className={styles.content}
        data-legend-placement={hasLegend ? legendPlacement : undefined}
        data-resolved-legend-orientation={resolvedLegendOrientation}
        data-testid={resolvedTestId ? `${resolvedTestId}-content` : undefined}
      >
        {legendPlacement === "top" ? (
          <>
            {legendEl}
            {bodyEl}
          </>
        ) : (
          <>
            {bodyEl}
            {legendEl}
          </>
        )}
      </div>

      {hasFooter ? (
        <div
          className={styles.footer}
          data-panel-block-slot="footer"
          data-testid={resolvedTestId ? `${resolvedTestId}-footer` : undefined}
        >
          {footer}
        </div>
      ) : null}
    </PanelSurface>
  );
}

PanelBlockInner.displayName = "PanelBlock";

export const PanelBlock = React.forwardRef(PanelBlockInner) as <
  T extends PanelSurfaceTag = "section",
>(
  props: PanelBlockProps<T> & { ref?: React.Ref<PanelSurfaceElementMap[T]> },
) => React.ReactElement | null;

export const DashboardPanelBlock = PanelBlock;
export type DashboardPanelBlockProps<T extends PanelSurfaceTag = "section"> = PanelBlockProps<T>;

export default PanelBlock;
