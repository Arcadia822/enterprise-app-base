"use client";

import type { CSSProperties, ReactNode } from "react";
import { ScrollArea } from "../scroll-area";
import styles from "./data-view-layout-block.module.css";

export type DataViewLayoutVariant = "table" | "tool";

export type DataViewBodyScroll = "none" | "vertical" | "both";

export type DataViewSecondaryToolbarPosition = "above" | "below";

export type DataViewFooterTone = "muted" | "surface";

export interface DataViewSummaryItem {
  readonly id?: string;
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly subValue?: ReactNode;
  readonly tone?: "default" | "success" | "warning" | "danger";
  readonly testId?: string;
}

export interface DataViewLayoutBlockProps {
  /**
   * Visual/behavioral archetype:
   * - `"table"`: full-bleed edge-to-edge data table / multi-view surface (default `flushBody: true`, `bodyScroll: "none"`).
   * - `"tool"`: analytical workbench canvas such as pivot or funnel (default `flushBody: false`, `bodyScroll: "vertical"`).
   */
  readonly variant?: DataViewLayoutVariant;
  /**
   * Whether the main content area renders flush edge-to-edge with zero outer padding.
   * Defaults to `true` for `variant="table"`, `false` for `variant="tool"`.
   */
  readonly flushBody?: boolean;
  /**
   * Scroll container strategy for the main body region:
   * - `"none"`: viewport-locked flex frame (`overflow: hidden`) for inner tables/canvases managing their own `<ScrollArea>`.
   * - `"vertical"`: wraps body inside standard `<ScrollArea axis="vertical">`.
   * - `"both"`: wraps body inside standard `<ScrollArea axis="both">`.
   */
  readonly bodyScroll?: DataViewBodyScroll;

  /** Optional single-line header title (hoisted into AppShell when using `@local-bi/bi-shell/layouts`). */
  readonly title?: ReactNode;
  /** Optional single-line muted metadata shown inline beside the title (strictly single-line). */
  readonly subtitle?: ReactNode;
  /** Optional compact inline status/count badge rendered beside the title. */
  readonly badge?: ReactNode;
  /**
   * Right-aligned generic chrome controls (`title_chrome_generic` under Stage 5A header slot discipline,
   * e.g. export, share, favorite, refresh, panel toggle).
   * Business controls (date pickers, cost modes, filters) belong in `toolbar` / `filters` / `toolbarActions`.
   */
  readonly headerActions?: ReactNode;
  /** Suppresses the standalone header bar when an enclosing AppShell hosts the single-line page header. */
  readonly headerHoisted?: boolean;
  /** Whether the standalone header renders a bottom hairline divider. Default `true`. */
  readonly headerDivider?: boolean;

  /**
   * Primary toolbar content mounted in the Custom Header slot (`custom_header_business`),
   * e.g. `<FilterBar flush ... />`. Set `toolbarFlush={true}` when mounting a self-padded bar to avoid double padding.
   */
  readonly toolbar?: ReactNode;
  /** Composable left-side view/table switcher slot (e.g. `SegmentedControl` or Ghost `NavTabs`). */
  readonly viewSwitcher?: ReactNode;
  /** Composable business filter controls slot inside the locked primary toolbar (`custom_header_business`). */
  readonly filters?: ReactNode;
  /** Composable right-side toolbar controls slot (e.g. `DisplayMenu`, `DateRangePicker`, settings trigger). */
  readonly toolbarActions?: ReactNode;
  /** Removes default toolbar padding when child already applies `--shell-pad-x` (e.g. `<FilterBar flush />`). Default `false`. */
  readonly toolbarFlush?: boolean;
  /** Whether the primary toolbar draws a bottom hairline divider. Default `true`. */
  readonly toolbarDivider?: boolean;
  readonly toolbarAriaLabel?: string;

  /** Optional secondary toolbar row (e.g. `<SavedViewTabs />` or cross-filter bar). */
  readonly secondaryToolbar?: ReactNode;
  /** Places `secondaryToolbar` above or below the primary `toolbar`. Default `"below"`. */
  readonly secondaryToolbarPosition?: DataViewSecondaryToolbarPosition;
  /** Removes default padding on `secondaryToolbar` when child manages its own horizontal padding. Default `false`. */
  readonly secondaryToolbarFlush?: boolean;
  /** Whether `secondaryToolbar` draws a bottom hairline divider. Default `true`. */
  readonly secondaryToolbarDivider?: boolean;

  /** Optional status/warning banners rendered cleanly above the main content workspace. */
  readonly banners?: ReactNode;
  /** Removes default padding/divider wrapper on `banners` when caller provides edge-to-edge banner strips. Default `false`. */
  readonly bannersFlush?: boolean;

  /** Main data view content (Bitable table, Kanban, Timeline, Calendar, List, PivotBuilder, Funnel, Cockpit, EmptyState). */
  readonly children?: ReactNode;

  /** Optional right-hand detail / inspector side panel rendered alongside the body with standard `<ScrollArea>`. */
  readonly detailSlot?: ReactNode;
  /** Alias for `detailSlot` for convenient drawer/inspector composition. */
  readonly drawer?: ReactNode;
  /** Controls visibility of `detailSlot` / `drawer`. Defaults to `true` when content is present. */
  readonly detailOpen?: boolean;
  /** Accessible name for the detail/inspector `<aside>` landmark. */
  readonly detailLabel?: string;
  /** Optional width override for the detail/inspector panel (px number clamped to 200–720, or CSS length). */
  readonly detailWidth?: number | string;

  /** Optional custom footer summary / pagination / status bar node. */
  readonly footer?: ReactNode;
  /** Structured left-aligned footer slot (e.g. total row count or pagination summary) when `footer` is omitted. */
  readonly footerStart?: ReactNode;
  /** Structured summary metrics rendered on the right of the locked 38px footer bar. */
  readonly summaryItems?: readonly DataViewSummaryItem[];
  /** Structured right-aligned footer controls (e.g. pagination buttons) composed alongside `summaryItems`. */
  readonly footerEnd?: ReactNode;
  /** Footer background surface: `"muted"` (default benchmark) or `"surface"`. */
  readonly footerTone?: DataViewFooterTone;
  /** Removes default footer padding when caller supplies a fully styled bar. Default `false`. */
  readonly footerFlush?: boolean;

  readonly className?: string;
  readonly bodyClassName?: string;
  readonly style?: CSSProperties;
  readonly testId?: string;
  readonly "data-testid"?: string;
  /** Optional extra `data-*` attributes forwarded onto the root container (e.g. `{ "cost-mode": "full" }`). */
  readonly dataAttributes?: Readonly<Record<string, string | undefined>>;
}

const LOWERCASE_DATA_SUFFIX_RE = /^[a-z][a-z0-9-]*$/;
const RESERVED_ROOT_DATA_ATTRS = new Set([
  "data-layout",
  "data-variant",
  "data-flush-body",
  "data-body-scroll",
  "data-testid",
]);

function isRenderableSlot(node: ReactNode): boolean {
  if (node === undefined || node === null || typeof node === "boolean") {
    return false;
  }
  if (typeof node === "string") {
    return node.trim().length > 0;
  }
  return true;
}

function buildSafeDataAttributes(
  attrs?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  if (!attrs) return {};
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(attrs)) {
    if (rawVal === undefined) continue;
    const suffix = rawKey.startsWith("data-") ? rawKey.slice(5) : rawKey;
    if (!suffix || !LOWERCASE_DATA_SUFFIX_RE.test(suffix)) continue;
    const key = `data-${suffix}`;
    if (RESERVED_ROOT_DATA_ATTRS.has(key)) continue;
    out[key] = rawVal;
  }
  return out;
}

function resolveDetailWidthCss(width?: number | string): string | undefined {
  if (typeof width === "number") {
    if (!Number.isFinite(width)) return undefined;
    const clamped = Math.max(200, Math.min(720, Math.round(width)));
    return `${clamped}px`;
  }
  if (typeof width === "string") {
    const trimmed = width.trim();
    return trimmed ? trimmed : undefined;
  }
  return undefined;
}

/**
 * Unified DataViewLayoutBlock (`@local-bi/ui-kit/arc/page-layouts`).
 *
 * Locks horizontal rhythm (`--data-view-pad-x`), toolbar/secondary-toolbar dividers,
 * full-bleed edge-to-edge table/canvas geometry, optional right detail panel, and
 * 38px summary/pagination/status footer bar across both multi-dimensional data tables
 * (`variant="table"`) and analytical tool surfaces (`variant="tool"`).
 *
 * Inside `AppShell`, prefer importing `DataViewLayoutBlock` from `@local-bi/bi-shell/layouts`
 * so `fullBleed: true` and single-line header hoisting connect automatically.
 */
export function DataViewLayoutBlock({
  variant = "table",
  flushBody,
  bodyScroll,
  title,
  subtitle,
  badge,
  headerActions,
  headerHoisted = false,
  headerDivider = true,
  toolbar,
  viewSwitcher,
  filters,
  toolbarActions,
  toolbarFlush = false,
  toolbarDivider = true,
  toolbarAriaLabel,
  secondaryToolbar,
  secondaryToolbarPosition = "below",
  secondaryToolbarFlush = false,
  secondaryToolbarDivider = true,
  banners,
  bannersFlush = false,
  children,
  detailSlot,
  drawer,
  detailOpen,
  detailLabel = "Details",
  detailWidth,
  footer,
  footerStart,
  summaryItems,
  footerEnd,
  footerTone = "muted",
  footerFlush = false,
  className,
  bodyClassName,
  style,
  testId,
  "data-testid": dataTestId,
  dataAttributes,
}: DataViewLayoutBlockProps) {
  const effectiveFlushBody = flushBody ?? variant === "table";
  const effectiveBodyScroll: DataViewBodyScroll =
    bodyScroll ?? (variant === "tool" && !effectiveFlushBody ? "vertical" : "none");

  const hasTitle = isRenderableSlot(title);
  const hasSubtitle = isRenderableSlot(subtitle);
  const hasBadge = isRenderableSlot(badge);
  const hasHeaderActions = isRenderableSlot(headerActions);
  const hasStandaloneHeader =
    !headerHoisted && Boolean(hasTitle || hasSubtitle || hasBadge || hasHeaderActions);

  const hasStructuredToolbarSlots = Boolean(viewSwitcher || filters || toolbarActions);
  const hasPrimaryToolbar = Boolean(toolbar || hasStructuredToolbarSlots);
  const hasSecondaryToolbar = Boolean(secondaryToolbar);

  const resolvedDetail = detailSlot ?? drawer;
  const isDetailVisible = Boolean(resolvedDetail) && detailOpen !== false;
  const resolvedDetailWidth = resolveDetailWidthCss(detailWidth);
  const detailStyle = resolvedDetailWidth
    ? ({ "--data-view-drawer-width": resolvedDetailWidth } as CSSProperties)
    : undefined;

  const hasSummaryItems = Boolean(summaryItems && summaryItems.length > 0);
  const hasFooter = Boolean(footer || footerStart || footerEnd || hasSummaryItems);

  const resolvedTestId = dataTestId ?? testId ?? "data-view-layout-block";
  const extraDataAttrs = buildSafeDataAttributes(dataAttributes);

  const secondaryToolbarNode = hasSecondaryToolbar ? (
    <div
      className={styles.secondaryToolbar}
      data-slot="secondary-toolbar"
      data-header-slot="custom-business"
      data-position={secondaryToolbarPosition}
      data-flush={secondaryToolbarFlush ? "true" : "false"}
      data-divider={secondaryToolbarDivider ? "true" : "false"}
    >
      {secondaryToolbar}
    </div>
  ) : null;

  const primaryToolbarNode = hasPrimaryToolbar ? (
    <div
      className={styles.toolbar}
      role={toolbarAriaLabel ? "region" : undefined}
      aria-label={toolbarAriaLabel}
      data-slot="toolbar"
      data-header-slot="custom-business"
      data-flush={toolbarFlush ? "true" : "false"}
      data-divider={toolbarDivider ? "true" : "false"}
    >
      {hasStructuredToolbarSlots ? (
        <div className={styles.toolbarInner}>
          <div className={styles.toolbarLeft}>
            {viewSwitcher ? (
              <div className={styles.toolbarViewSwitcher} data-slot="view-switcher">
                {viewSwitcher}
              </div>
            ) : null}
            {filters ? (
              <div className={styles.toolbarFilters} data-slot="filters">
                {filters}
              </div>
            ) : null}
            {toolbar}
          </div>
          {toolbarActions ? (
            <div className={styles.toolbarRight} data-slot="toolbar-actions">
              {toolbarActions}
            </div>
          ) : null}
        </div>
      ) : (
        toolbar
      )}
    </div>
  ) : null;

  return (
    <div
      {...extraDataAttrs}
      className={className ? `${styles.root} ${className}` : styles.root}
      style={style}
      data-layout="data-view"
      data-variant={variant}
      data-flush-body={effectiveFlushBody ? "true" : "false"}
      data-body-scroll={effectiveBodyScroll}
      data-testid={resolvedTestId}
    >
      {hasStandaloneHeader ? (
        <header
          className={styles.header}
          data-slot="header"
          data-divider={headerDivider ? "true" : "false"}
        >
          <div className={styles.headerMain}>
            {hasTitle ? <h2 className={styles.title}>{title}</h2> : null}
            {hasBadge ? (
              <span className={styles.badge} data-slot="header-badge">
                {badge}
              </span>
            ) : null}
            {hasSubtitle ? (
              <span className={styles.subtitle} data-slot="header-subtitle">
                {subtitle}
              </span>
            ) : null}
          </div>
          {hasHeaderActions ? (
            <div className={styles.headerActions} data-header-slot="title-chrome">
              {headerActions}
            </div>
          ) : null}
        </header>
      ) : null}

      {secondaryToolbarPosition === "above" ? secondaryToolbarNode : null}
      {primaryToolbarNode}
      {secondaryToolbarPosition === "below" ? secondaryToolbarNode : null}

      {banners ? (
        <div
          className={styles.banners}
          data-slot="banners"
          data-flush={bannersFlush ? "true" : "false"}
        >
          {banners}
        </div>
      ) : null}

      <div
        className={styles.workspace}
        data-slot="workspace"
        data-detail-open={isDetailVisible ? "true" : undefined}
      >
        <div
          className={bodyClassName ? `${styles.body} ${bodyClassName}` : styles.body}
          data-slot="body"
          data-flush-body={effectiveFlushBody ? "true" : "false"}
          data-body-scroll={effectiveBodyScroll}
        >
          {effectiveBodyScroll === "none" ? (
            children
          ) : (
            <ScrollArea
              axis={effectiveBodyScroll}
              className={styles.bodyScrollWrap}
              viewportClassName={styles.bodyScrollViewport}
            >
              <div
                className={styles.bodyScrollInner}
                data-flush-body={effectiveFlushBody ? "true" : "false"}
              >
                {children}
              </div>
            </ScrollArea>
          )}
        </div>

        {isDetailVisible ? (
          <aside
            className={styles.detailPane}
            style={detailStyle}
            aria-label={detailLabel}
            data-slot="detail"
          >
            <ScrollArea axis="vertical" className={styles.detailScrollWrap}>
              <div className={styles.detailInner}>{resolvedDetail}</div>
            </ScrollArea>
          </aside>
        ) : null}
      </div>

      {hasFooter ? (
        <footer
          className={styles.footer}
          data-slot="footer"
          data-tone={footerTone}
          data-flush={footerFlush ? "true" : "false"}
        >
          {footer ? (
            footer
          ) : (
            <>
              {footerStart ? (
                <div className={styles.footerStart} data-slot="footer-start">
                  {footerStart}
                </div>
              ) : null}
              {hasSummaryItems || footerEnd ? (
                <div className={styles.footerEnd} data-slot="footer-end">
                  {hasSummaryItems ? (
                    <div className={styles.summaryMetrics} data-slot="summary-metrics">
                      {summaryItems!.map((item, idx) => (
                        <span
                          key={item.id ?? String(idx)}
                          className={styles.summaryItem}
                          data-summary-metric={item.id}
                          data-testid={item.testId}
                        >
                          <span className={styles.summaryLabel}>{item.label}</span>
                          <span
                            className={styles.summaryValue}
                            data-tone={
                              item.tone && item.tone !== "default" ? item.tone : undefined
                            }
                          >
                            {item.value}
                          </span>
                          {item.subValue !== undefined && item.subValue !== null ? (
                            <span className={styles.summarySub}>{item.subValue}</span>
                          ) : null}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {footerEnd}
                </div>
              ) : null}
            </>
          )}
        </footer>
      ) : null}
    </div>
  );
}

export default DataViewLayoutBlock;
