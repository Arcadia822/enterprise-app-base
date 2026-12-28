"use client";

import * as React from "react";
import styles from "./single-line-cell.module.css";

export const SINGLE_LINE_CELL_ATTR = "data-single-line-cell";

export type SingleLineCellAlign = "left" | "right" | "center";

export interface SingleLineCellProps
  extends Omit<React.HTMLAttributes<HTMLSpanElement>, "children" | "title"> {
  /** Scalar display value; null, undefined, non-finite numbers, and blank strings render `fallback`. */
  value: string | number | null | undefined;
  /** Optional hover tooltip text surfaced via native `title` attribute (takes precedence over `title`). */
  tooltip?: string;
  /** Optional native `title` attribute fallback when `tooltip` is not provided. */
  title?: string;
  /** Text alignment inside the cell (default `"left"`). */
  align?: SingleLineCellAlign;
  /** Fallback string when `value` is empty (default `"—"`). */
  fallback?: string;
  /** Render using muted secondary foreground token (default `false`). */
  muted?: boolean;
  /** Convenience test identifier forwarded to `data-testid`. */
  testId?: string;
  /** Strictly forbidden: SingleLineCell renders a single plain-text line only. */
  children?: never;
  /** Strictly forbidden: multi-line subtext is disallowed in data table cells. */
  subText?: never;
  /** Strictly forbidden: multi-line subtitles are disallowed in data table cells. */
  subtitle?: never;
}

export interface FormattedSingleLineCellValue {
  text: string;
  isEmpty: boolean;
}

/**
 * Normalize a scalar table cell value into a guaranteed single-line plain string.
 * Collapses any embedded CR/LF sequences so upstream text can never force a line break.
 */
export function formatSingleLineCellValue(
  value: string | number | null | undefined,
  fallback = "—",
): FormattedSingleLineCellValue {
  const safeFallback = typeof fallback === "string" ? fallback.replace(/[\r\n]+/g, " ") : "—";

  if (value === null || value === undefined) {
    return { text: safeFallback, isEmpty: true };
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { text: safeFallback, isEmpty: true };
    }
    return { text: String(value), isEmpty: false };
  }

  if (typeof value === "string") {
    const collapsed = value.replace(/[\r\n]+/g, " ").trim();
    if (!collapsed) {
      return { text: safeFallback, isEmpty: true };
    }
    return { text: collapsed, isEmpty: false };
  }

  return { text: safeFallback, isEmpty: true };
}

/**
 * Declarative single-line data-table cell primitive.
 * Enforces single-line rendering both at compile time (`children?: never`, `subText?: never`,
 * `subtitle?: never`) and at runtime/CSS (collapsed single-line text + fixed single-line height
 * + `white-space: nowrap; overflow: hidden; text-overflow: ellipsis;`).
 */
export const SingleLineCell = React.forwardRef<HTMLSpanElement, SingleLineCellProps>(
  function SingleLineCell(props, forwardedRef) {
    const {
      value,
      tooltip,
      title,
      align = "left",
      fallback = "—",
      muted = false,
      className,
      testId,
      children: _forbiddenChildren,
      subText: _forbiddenSubText,
      subtitle: _forbiddenSubtitle,
      ...rest
    } = props;

    // Strip any forbidden props passed via untyped/casted spreads so they never leak to the DOM.
    const safeRest = { ...rest } as Record<string, unknown>;
    delete safeRest.children;
    delete safeRest.subText;
    delete safeRest.subtitle;
    delete safeRest["data-single-line-cell"];
    delete safeRest["data-align"];
    delete safeRest["data-muted"];
    delete safeRest["data-empty"];

    const { text, isEmpty } = formatSingleLineCellValue(value, fallback);
    const rawTooltip = tooltip ?? title;
    const resolvedTitle =
      typeof rawTooltip === "string" && rawTooltip.trim().length > 0 ? rawTooltip.trim() : undefined;
    const resolvedTestId = testId ?? (safeRest["data-testid"] as string | undefined);
    delete safeRest["data-testid"];

    const classes = [styles.cell, className].filter(Boolean).join(" ");

    return (
      <span
        {...(safeRest as React.HTMLAttributes<HTMLSpanElement>)}
        ref={forwardedRef}
        className={classes}
        title={resolvedTitle}
        data-single-line-cell="true"
        data-align={align}
        data-muted={muted ? "true" : undefined}
        data-empty={isEmpty ? "true" : undefined}
        data-testid={resolvedTestId}
      >
        {text}
      </span>
    );
  },
);

SingleLineCell.displayName = "SingleLineCell";

export default SingleLineCell;
