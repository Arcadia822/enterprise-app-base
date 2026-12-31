"use client";

import type { ReactNode } from "react";
import styles from "./drilldown-summary-bar.module.css";

export type DrilldownSummaryTone =
  | "default"
  | "positive"
  | "negative"
  | "accent"
  | "warning";

export interface DrilldownSummaryItem {
  readonly key: string;
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly tone?: DrilldownSummaryTone;
  readonly testId?: string;
}

export interface DrilldownSummaryBarProps {
  readonly items: readonly DrilldownSummaryItem[];
  readonly className?: string;
  readonly testId?: string;
  readonly ariaLabel?: string;
}

/**
 * Balanced, domain-agnostic horizontal summary strip for drilldown modals.
 * Renders metric label/value pairs with semantic tone styling and tabular numerals.
 * Returns `null` when `items` is empty so no ghost strip is painted.
 */
export function DrilldownSummaryBar({
  items,
  className,
  testId = "drilldown-summary-bar",
  ariaLabel,
}: DrilldownSummaryBarProps) {
  if (items.length === 0) {
    return null;
  }

  const classes = [styles.bar, className].filter(Boolean).join(" ");

  return (
    <div
      className={classes}
      role={ariaLabel ? "region" : undefined}
      aria-label={ariaLabel}
      data-testid={testId}
      data-drilldown-summary-bar=""
    >
      {items.map((item) => {
        const tone: DrilldownSummaryTone = item.tone ?? "default";
        return (
          <div
            key={item.key}
            className={styles.item}
            data-summary-key={item.key}
            data-tone={tone}
            data-testid={item.testId}
          >
            <span className={styles.label}>{item.label}</span>
            <span className={styles.value} data-tone={tone}>
              {item.value}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export default DrilldownSummaryBar;
