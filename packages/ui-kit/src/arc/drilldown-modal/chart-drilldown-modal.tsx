"use client";

import { DrilldownModal, type DrilldownModalProps } from "./drilldown-modal";
import {
  DrilldownSummaryBar,
  type DrilldownSummaryItem,
} from "./drilldown-summary-bar";

export interface ChartDrilldownModalProps<T extends Record<string, unknown>>
  extends DrilldownModalProps<T> {
  /**
   * Optional summary metrics rendered in a balanced `DrilldownSummaryBar` above the toolbar.
   * Ignored when `customHeader` is explicitly provided.
   */
  readonly summaryItems?: readonly DrilldownSummaryItem[];
  /** Optional `data-testid` forwarded to the default `DrilldownSummaryBar`. */
  readonly summaryBarTestId?: string;
  /** Optional accessible label forwarded to the default `DrilldownSummaryBar`. */
  readonly summaryBarAriaLabel?: string;
}

/**
 * Chart-oriented composition of `DrilldownModal` with an optional declarative
 * `DrilldownSummaryBar` header strip. Supplying `customHeader` overrides the
 * default `summaryItems` bar cleanly while preserving 100% of `DrilldownModalProps`.
 */
export function ChartDrilldownModal<T extends Record<string, unknown>>({
  summaryItems,
  summaryBarTestId,
  summaryBarAriaLabel,
  customHeader,
  ...modalProps
}: ChartDrilldownModalProps<T>) {
  const resolvedHeader =
    customHeader !== undefined
      ? customHeader
      : summaryItems && summaryItems.length > 0
        ? (
            <DrilldownSummaryBar
              items={summaryItems}
              testId={summaryBarTestId}
              ariaLabel={summaryBarAriaLabel}
            />
          )
        : undefined;

  return <DrilldownModal<T> {...modalProps} customHeader={resolvedHeader} />;
}

export default ChartDrilldownModal;
