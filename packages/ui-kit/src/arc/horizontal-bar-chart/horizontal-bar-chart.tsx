"use client";

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import styles from "./horizontal-bar-chart.module.css";

export const DEFAULT_HORIZONTAL_BAR_MAX_ITEMS = 10;

export interface HorizontalBarDatum {
  key: string;
  label: string;
  value: number;
  formattedValue?: string;
  meta?: string;
  leading?: ReactNode;
  color?: string;
  tone?: "default" | "positive" | "warning" | "danger";
  interactive?: boolean;
  dataEntityLink?: string;
}

export interface HorizontalBarChartProps {
  data: HorizontalBarDatum[];
  label: string;
  period?: string;
  averageLabel?: string;
  categoryLabel?: string;
  valueLabel?: string;
  showAverage?: boolean;
  formatValue?: (value: number) => string;
  /** Optional BCP 47 locale tag for default numeric formatting (defaults to "en-US"). */
  locale?: string;
  onBarClick?: (datum: HorizontalBarDatum) => void;
  emptyLabel?: string;
  labelWidth?: number;
  /**
   * Maximum number of rows rendered. Defaults to {@link DEFAULT_HORIZONTAL_BAR_MAX_ITEMS} (10).
   * Pass `Infinity` (or any non-finite / non-positive value) to disable truncation and render all rows.
   * When truncated, bar scaling (`min`/`max`/`span`) and the `average` reference line are computed over
   * the visible slice so displayed bars scale cleanly without hidden-row distortion.
   */
  maxItems?: number;
  /**
   * Whether to show the subtle truncation meta hint below the bar list when rows are capped.
   * Defaults to `true`.
   */
  showTruncatedHint?: boolean;
  /**
   * Custom formatter for the truncation meta hint when `data.length` exceeds `maxItems`.
   * Defaults to `(shown, total) => \`Top ${shown} / ${total}\``.
   */
  formatTruncatedLabel?: (shown: number, total: number) => string;
  className?: string;
}

const numberFormatCache = new Map<string, Intl.NumberFormat>();
function getGroupedFormatter(locale?: string): Intl.NumberFormat {
  const key = locale?.trim() || "en-US";
  let cached = numberFormatCache.get(key);
  if (!cached) {
    cached = new Intl.NumberFormat(key, { maximumFractionDigits: 1 });
    numberFormatCache.set(key, cached);
  }
  return cached;
}

const defaultFormatTruncatedLabel = (shown: number, total: number): string =>
  `Top ${shown} / ${total}`;

export function HorizontalBarChart({
  data,
  label,
  period,
  averageLabel = "Average",
  categoryLabel = "Category",
  valueLabel = "Value",
  showAverage = true,
  locale,
  formatValue,
  onBarClick,
  emptyLabel = "No data",
  labelWidth,
  maxItems = DEFAULT_HORIZONTAL_BAR_MAX_ITEMS,
  showTruncatedHint = true,
  formatTruncatedLabel = defaultFormatTruncatedLabel,
  className,
}: HorizontalBarChartProps) {
  const defaultFmt = useMemo(() => getGroupedFormatter(locale), [locale]);
  const resolvedFormatValue = formatValue ?? ((v: number) => defaultFmt.format(v));
  const titleId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);

  const resolvedMaxItems =
    typeof maxItems === "number" && Number.isFinite(maxItems)
      ? Math.floor(maxItems)
      : undefined;

  const visibleData = useMemo(
    () =>
      resolvedMaxItems !== undefined && resolvedMaxItems > 0 && data.length > resolvedMaxItems
        ? data.slice(0, resolvedMaxItems)
        : data,
    [data, resolvedMaxItems],
  );

  const isTruncated = visibleData.length < data.length;

  // Compute scale (min/max/span) and average over visibleData so displayed bars
  // fill the track cleanly and the average indicator aligns with the rendered rows.
  const stats = useMemo(() => {
    if (visibleData.length === 0) {
      return { min: 0, max: 1, span: 1, average: 0, hasNegative: false };
    }
    let min = 0;
    let max = 0;
    let sum = 0;
    for (const item of visibleData) {
      if (item.value < min) min = item.value;
      if (item.value > max) max = item.value;
      sum += item.value;
    }
    const span = max - min > 0 ? max - min : 1;
    return {
      min,
      max,
      span,
      average: sum / visibleData.length,
      hasNegative: min < 0,
    };
  }, [visibleData]);

  const zeroPct = stats.hasNegative ? ((0 - stats.min) / stats.span) * 100 : 0;
  const avgPct = Math.max(0, Math.min(100, ((stats.average - stats.min) / stats.span) * 100));
  const showAvgIndicator = showAverage && visibleData.length >= 2;

  const onRowKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const buttons = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-hbar-row]") ?? [],
    );
    if (buttons.length === 0) return;
    const currentPos = buttons.indexOf(event.currentTarget);
    const pos = currentPos >= 0 ? currentPos : index;
    const last = buttons.length - 1;
    let next = -1;
    if (event.key === "ArrowDown") next = Math.min(last, pos + 1);
    else if (event.key === "ArrowUp") next = Math.max(0, pos - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    if (next < 0) return;
    event.preventDefault();
    buttons[next]?.focus();
  };

  const hasLeading = useMemo(
    () => visibleData.some((item) => Boolean(item.leading)),
    [visibleData],
  );

  const hasActiveVisible =
    activeKey !== null && visibleData.some((item) => item.key === activeKey);

  useEffect(() => {
    if (activeKey !== null && !hasActiveVisible) {
      setActiveKey(null);
    }
  }, [activeKey, hasActiveVisible]);

  const resolvedLabelWidth =
    typeof labelWidth === "number" && Number.isFinite(labelWidth) && labelWidth > 0
      ? labelWidth
      : undefined;

  const figureStyle =
    resolvedLabelWidth !== undefined
      ? ({ "--hbar-label-width": `${resolvedLabelWidth}px` } as CSSProperties)
      : undefined;

  const listContent = (
    <ul
      ref={listRef}
      className={styles.list}
      data-hovering={hasActiveVisible ? "true" : undefined}
      onPointerLeave={() => setActiveKey(null)}
    >
      {visibleData.map((item, idx) => {
        const clickable = Boolean(onBarClick) && item.interactive !== false;
        const primaryText = item.formattedValue ?? resolvedFormatValue(item.value);
        const isActive = activeKey === item.key;

        let barLeftPct = 0;
        let barWidthPct = 0;
        if (stats.hasNegative) {
          if (item.value >= 0) {
            barLeftPct = zeroPct;
            barWidthPct = item.value > 0 ? Math.max(1.5, (item.value / stats.span) * 100) : 0;
          } else {
            const rawWidth = Math.max(1.5, (Math.abs(item.value) / stats.span) * 100);
            barWidthPct = Math.min(zeroPct, rawWidth);
            barLeftPct = Math.max(0, zeroPct - barWidthPct);
          }
        } else {
          barLeftPct = 0;
          barWidthPct = item.value > 0 ? Math.max(1.5, (item.value / stats.span) * 100) : 0;
        }

        const resolvedTone =
          item.tone && item.tone !== "default"
            ? item.tone
            : item.value < 0
              ? "danger"
              : undefined;

        const barStyle: CSSProperties = {
          left: `${barLeftPct.toFixed(2)}%`,
          width: `${Math.min(100 - barLeftPct, barWidthPct).toFixed(2)}%`,
          ...(item.color ? ({ "--hbar-fill": item.color } as CSSProperties) : {}),
        };

        const rowInner = (
          <>
            <span className={styles.labelCell}>
              {item.leading ? <span className={styles.leading}>{item.leading}</span> : null}
              <span className={styles.labelText} title={item.label}>
                {item.label}
              </span>
            </span>
            <span className={styles.trackCell} aria-hidden="true">
              <span className={styles.track}>
                {barWidthPct > 0 && (
                  <span
                    className={styles.bar}
                    data-tone={resolvedTone}
                    style={barStyle}
                  />
                )}
              </span>
              {stats.hasNegative && (
                <span className={styles.zeroLine} style={{ left: `${zeroPct.toFixed(2)}%` }} />
              )}
              {showAvgIndicator && (
                <span className={styles.avgLine} style={{ left: `${avgPct.toFixed(2)}%` }} />
              )}
            </span>
            <span className={styles.valueCell}>
              <span className={styles.primaryValue}>{primaryText}</span>
              {item.meta ? (
                <>
                  <span className={styles.metaSep} aria-hidden="true">·</span>
                  <span className={styles.metaText}>{item.meta}</span>
                </>
              ) : null}
            </span>
          </>
        );

        const rowAriaLabel = item.meta
          ? `${item.label}: ${primaryText}, ${item.meta}`
          : `${item.label}: ${primaryText}`;

        return (
          <li key={item.key} className={styles.item}>
            {clickable ? (
              <button
                type="button"
                className={styles.row}
                data-hbar-row={item.key}
                data-interactive="true"
                data-active={isActive ? "true" : undefined}
                data-entity-link={item.dataEntityLink}
                aria-label={rowAriaLabel}
                onPointerEnter={() => setActiveKey(item.key)}
                onFocus={() => setActiveKey(item.key)}
                onBlur={() => setActiveKey((prev) => (prev === item.key ? null : prev))}
                onClick={() => onBarClick?.(item)}
                onKeyDown={(event) => onRowKeyDown(event, idx)}
              >
                {rowInner}
              </button>
            ) : (
              <div
                className={styles.row}
                data-hbar-row={item.key}
                data-active={isActive ? "true" : undefined}
                onPointerEnter={() => setActiveKey(item.key)}
              >
                {rowInner}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );

  return (
    <figure
      className={[styles.figure, className].filter(Boolean).join(" ")}
      style={figureStyle}
      aria-labelledby={titleId}
      data-orientation="horizontal"
      data-has-leading={hasLeading ? "true" : undefined}
      data-truncated={isTruncated ? "true" : undefined}
    >
      <figcaption id={titleId} className={styles.srOnly}>
        {period ? `${label}, ${period}` : label}
      </figcaption>

      {(showAvgIndicator || period) && visibleData.length > 0 && (
        <div className={styles.header}>
          {showAvgIndicator ? (
            <span className={styles.avgSummary}>
              <span className={styles.avgRuleKey} aria-hidden="true" />
              <span>{averageLabel}</span>
              <span className={styles.avgValue}>{resolvedFormatValue(stats.average)}</span>
            </span>
          ) : (
            <span />
          )}
          {period ? <span className={styles.period}>{period}</span> : null}
        </div>
      )}

      {visibleData.length === 0 ? (
        <p className={styles.empty}>{emptyLabel}</p>
      ) : (
        listContent
      )}

      {isTruncated && showTruncatedHint && (
        <p
          className={styles.truncatedHint}
          data-testid="horizontal-bar-chart-truncated-hint"
          data-shown={String(visibleData.length)}
          data-total={String(data.length)}
        >
          {formatTruncatedLabel(visibleData.length, data.length)}
        </p>
      )}

      {visibleData.length > 0 && (
        <div className={styles.srOnly}>
          <table>
            <caption>{period ? `${label}, ${period}` : label}</caption>
            <thead>
              <tr>
                <th scope="col">{categoryLabel}</th>
                <th scope="col">{valueLabel}</th>
              </tr>
            </thead>
            <tbody>
              {visibleData.map((item) => (
                <tr key={item.key}>
                  <th scope="row">{item.label}</th>
                  <td>
                    {item.formattedValue ?? resolvedFormatValue(item.value)}
                    {item.meta ? ` (${item.meta})` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </figure>
  );
}

export default HorizontalBarChart;
