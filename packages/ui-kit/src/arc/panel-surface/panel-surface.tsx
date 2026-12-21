"use client";

import * as React from "react";
import styles from "./panel-surface.module.css";

export const BI_PANEL_SURFACE_CLASS = "bi-panel-surface";
export const BI_PANEL_ATTR = "data-bi-panel";

export type PanelSurfaceTag = "section" | "article" | "div" | "aside";
export type PanelSurfacePadding = "none" | "sm" | "md" | "lg";

export interface PanelSurfaceProps extends React.HTMLAttributes<HTMLElement> {
  /** Underlying semantic element (default `"section"`). */
  as?: PanelSurfaceTag;
  /** Internal padding scale (default `"md"` -> `var(--space-5)`). */
  padding?: PanelSurfacePadding;
  /** Opt-in hover/focus emphasis; set `false` to disable panel hover treatment (default `true`). */
  interactive?: boolean;
  children?: React.ReactNode;
}

/**
 * Unified Base dashboard panel surface primitive.
 * Automatically participates in the restrained Base panel hover, keyboard focus-within,
 * scrollable-panel accent ring, high-contrast, and reduced-motion contract.
 */
export const PanelSurface = React.forwardRef<HTMLElement, PanelSurfaceProps>(function PanelSurface(
  { as = "section", padding = "md", interactive = true, className, children, ...rest },
  forwardedRef,
) {
  const Tag = as as React.ElementType;
  const classes = [
    styles.panel,
    interactive ? BI_PANEL_SURFACE_CLASS : undefined,
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Tag
      ref={forwardedRef}
      className={classes}
      data-bi-panel={interactive ? "true" : "false"}
      data-panel-padding={padding}
      {...rest}
    >
      {children}
    </Tag>
  );
});

export const DashboardPanel = PanelSurface;
export type DashboardPanelProps = PanelSurfaceProps;

export default PanelSurface;
