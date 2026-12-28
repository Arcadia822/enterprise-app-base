"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ALL_TIME_DATE_RANGE_PRESETS,
  computeDateRangePreset,
  inferMatchingPreset,
  isValidIsoDate,
  normalizeDateRange,
  toLocalIsoDate,
  type DateRangePresetId,
  type DateRangeValue,
} from "../arc/date-range-picker/date-range-utils";

export type TableKind = "entity" | "event" | "record";

export type TableDateRangeDefaultPreset =
  | "latest_business_day"
  | "month"
  | "year"
  | "all";

export interface TableDateRangePolicy {
  /**
   * Default date range preset applied on initial load.
   * Architectural invariant: when `tableKind === 'event' || tableKind === 'record'`,
   * the effective initial default is ALWAYS `'latest_business_day'` (today only — never eager full history).
   */
  readonly defaultPreset: TableDateRangeDefaultPreset;
  /** Physical/logical ISO date column used for date-range filtering (e.g. 'biz_date'). */
  readonly dateColumn?: string;
  /** Local DuckDB-WASM / OPFS window limit in calendar days before transparent server fallback (default 90). */
  readonly localWindowDays?: number;
  /** Local DuckDB-WASM estimated row threshold before transparent server fallback (default 200_000). */
  readonly localMaxRows?: number;
}

export interface ResolvedTableDateRangePolicy {
  readonly tableKind: TableKind;
  readonly defaultPreset: TableDateRangeDefaultPreset;
  readonly dateColumn?: string;
  readonly localWindowDays: number;
  readonly localMaxRows: number;
  /** True when the table toolbar should automatically mount the unified DateRangePicker. */
  readonly autoMountDateRangePicker: boolean;
}

export const DEFAULT_LOCAL_WINDOW_DAYS = 90;
export const DEFAULT_LOCAL_MAX_ROWS = 200_000;

export function isEventOrRecordTable(tableKind?: TableKind): boolean {
  return tableKind === "event" || tableKind === "record";
}

function normalizePositiveInt(raw: number | undefined, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
    return fallback;
  }
  return Math.floor(raw);
}

/**
 * Resolves the effective table date-range policy.
 * Enforces the architectural invariant: `event` and `record` tables ALWAYS default
 * to `'latest_business_day'` on initial paint, never loading full historical details eagerly.
 */
export function resolveEffectiveDateRangePolicy(input: {
  readonly tableKind?: TableKind;
  readonly dateRangePolicy?: Partial<TableDateRangePolicy>;
  readonly defaultDateField?: string;
}): ResolvedTableDateRangePolicy {
  const tableKind: TableKind = input.tableKind ?? "entity";
  const isEventOrRecord = isEventOrRecordTable(tableKind);
  const defaultPreset: TableDateRangeDefaultPreset = isEventOrRecord
    ? "latest_business_day"
    : (input.dateRangePolicy?.defaultPreset ?? "all");
  const dateColumn =
    input.dateRangePolicy?.dateColumn?.trim() ||
    input.defaultDateField?.trim() ||
    undefined;

  return {
    tableKind,
    defaultPreset,
    ...(dateColumn ? { dateColumn } : {}),
    localWindowDays: normalizePositiveInt(
      input.dateRangePolicy?.localWindowDays,
      DEFAULT_LOCAL_WINDOW_DAYS,
    ),
    localMaxRows: normalizePositiveInt(
      input.dateRangePolicy?.localMaxRows,
      DEFAULT_LOCAL_MAX_ROWS,
    ),
    autoMountDateRangePicker: isEventOrRecord || Boolean(input.dateRangePolicy),
  };
}

function parseUtcDayMs(iso: string): number | null {
  if (!isValidIsoDate(iso)) return null;
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return Date.UTC(y, m - 1, d);
}

/**
 * Returns the inclusive calendar-day count of a valid ISO date range (`1` for single day),
 * or `null` when the range is unbounded (e.g. "All time").
 */
export function countCalendarDaysInclusive(range: DateRangeValue): number | null {
  const startMs = parseUtcDayMs(range.startDate);
  const endMs = parseUtcDayMs(range.endDate);
  if (startMs === null || endMs === null) {
    return null;
  }
  const diffDays = Math.round(Math.abs(endMs - startMs) / 86_400_000);
  return diffDays + 1;
}

export interface ResolveInitialTableDateRangeInput {
  readonly tableKind?: TableKind;
  readonly dateRangePolicy?: Partial<TableDateRangePolicy>;
  readonly defaultDateField?: string;
  readonly latestBusinessDay?: string;
  readonly minDate?: string;
  readonly maxDate?: string;
}

export interface ResolvedInitialTableDateRange {
  readonly range: DateRangeValue;
  readonly presetId: DateRangePresetId | "custom";
  readonly policy: ResolvedTableDateRangePolicy;
}

/**
 * Resolves the initial date range for a table from its `tableKind` and `dateRangePolicy`.
 * For `event`/`record` tables, strictly resolves to `{ startDate: latestBusinessDay, endDate: latestBusinessDay }`.
 */
export function resolveInitialTableDateRange(
  input: ResolveInitialTableDateRangeInput,
): ResolvedInitialTableDateRange {
  const policy = resolveEffectiveDateRangePolicy({
    tableKind: input.tableKind,
    dateRangePolicy: input.dateRangePolicy,
    defaultDateField: input.defaultDateField,
  });

  const referenceDate =
    input.latestBusinessDay && isValidIsoDate(input.latestBusinessDay)
      ? input.latestBusinessDay
      : input.maxDate && isValidIsoDate(input.maxDate)
        ? input.maxDate
        : toLocalIsoDate(new Date());

  if (policy.defaultPreset === "latest_business_day") {
    const range = normalizeDateRange(
      { startDate: referenceDate, endDate: referenceDate },
      input.minDate,
      input.maxDate,
    );
    return { range, presetId: "today", policy };
  }

  if (policy.defaultPreset === "month") {
    const range = computeDateRangePreset(
      "this_month",
      referenceDate,
      input.minDate,
      input.maxDate,
    );
    return { range, presetId: "this_month", policy };
  }

  if (policy.defaultPreset === "year") {
    const range = computeDateRangePreset(
      "ytd",
      referenceDate,
      input.minDate,
      input.maxDate,
    );
    return { range, presetId: "ytd", policy };
  }

  return {
    range: { startDate: "", endDate: "" },
    presetId: "all",
    policy,
  };
}

export interface ServerDrilldownFallbackDecision {
  readonly useServer: boolean;
  readonly reason?: "window_exceeded" | "row_limit_exceeded";
  readonly windowDays: number | null;
  readonly localWindowDays: number;
  readonly localMaxRows: number;
}

/**
 * Determines whether a table query exceeds the local OPFS / DuckDB-WASM budget
 * (`> localWindowDays`, default 90 days; or `estimatedRows > localMaxRows`, default 200,000)
 * and should transparently fall back to server-side `POST /api/analytics/drilldown`.
 */
export function shouldUseServerDrilldownFallback(input: {
  readonly range: DateRangeValue;
  readonly policy?: Partial<TableDateRangePolicy>;
  readonly tableKind?: TableKind;
  readonly estimatedRows?: number;
  readonly minAvailableDate?: string;
  readonly maxAvailableDate?: string;
  readonly unboundedTriggersFallback?: boolean;
}): ServerDrilldownFallbackDecision {
  const localWindowDays = normalizePositiveInt(
    input.policy?.localWindowDays,
    DEFAULT_LOCAL_WINDOW_DAYS,
  );
  const localMaxRows = normalizePositiveInt(
    input.policy?.localMaxRows,
    DEFAULT_LOCAL_MAX_ROWS,
  );

  if (
    typeof input.estimatedRows === "number" &&
    Number.isFinite(input.estimatedRows) &&
    input.estimatedRows > localMaxRows
  ) {
    return {
      useServer: true,
      reason: "row_limit_exceeded",
      windowDays: countCalendarDaysInclusive(input.range),
      localWindowDays,
      localMaxRows,
    };
  }

  const boundedDays = countCalendarDaysInclusive(input.range);
  if (boundedDays !== null) {
    if (boundedDays > localWindowDays) {
      return {
        useServer: true,
        reason: "window_exceeded",
        windowDays: boundedDays,
        localWindowDays,
        localMaxRows,
      };
    }
    return {
      useServer: false,
      windowDays: boundedDays,
      localWindowDays,
      localMaxRows,
    };
  }

  // Unbounded range ("all"): check known dataset span if available; otherwise fall back when configured or event/record.
  if (input.minAvailableDate && input.maxAvailableDate) {
    const spanDays = countCalendarDaysInclusive({
      startDate: input.minAvailableDate,
      endDate: input.maxAvailableDate,
    });
    if (spanDays !== null && spanDays <= localWindowDays) {
      return {
        useServer: false,
        windowDays: spanDays,
        localWindowDays,
        localMaxRows,
      };
    }
    return {
      useServer: true,
      reason: "window_exceeded",
      windowDays: spanDays,
      localWindowDays,
      localMaxRows,
    };
  }

  const shouldFallbackOnUnbounded =
    input.unboundedTriggersFallback ?? isEventOrRecordTable(input.tableKind);
  if (shouldFallbackOnUnbounded) {
    return {
      useServer: true,
      reason: "window_exceeded",
      windowDays: null,
      localWindowDays,
      localMaxRows,
    };
  }

  return {
    useServer: false,
    windowDays: null,
    localWindowDays,
    localMaxRows,
  };
}

export interface UseTableDateRangePolicyOptions {
  readonly tableKind?: TableKind;
  readonly dateRangePolicy?: Partial<TableDateRangePolicy>;
  readonly defaultDateField?: string;
  readonly latestBusinessDay?: string;
  readonly minDate?: string;
  readonly maxDate?: string;
  readonly value?: DateRangeValue;
  readonly onChange?: (next: DateRangeValue, presetId: DateRangePresetId | "custom") => void;
  readonly presets?: readonly DateRangePresetId[];
  readonly estimatedRows?: number;
}

export interface UseTableDateRangePolicyResult {
  readonly range: DateRangeValue;
  readonly presetId: DateRangePresetId | "custom";
  readonly policy: ResolvedTableDateRangePolicy;
  readonly referenceDate: string;
  readonly hasUserExpanded: boolean;
  readonly fallbackDecision: ServerDrilldownFallbackDecision;
  readonly setDateRange: (next: DateRangeValue, presetId?: DateRangePresetId | "custom") => void;
  readonly resetToDefault: () => void;
}

/**
 * Unified hook for managing declarative table date-range state synced with `tableKind` & `dateRangePolicy`.
 * Guarantees `event`/`record` tables initialize strictly to `latestBusinessDay` (today only)
 * and only expand when explicitly requested by user interaction.
 */
export function useTableDateRangePolicy(
  options: UseTableDateRangePolicyOptions,
): UseTableDateRangePolicyResult {
  const {
    tableKind,
    dateRangePolicy,
    defaultDateField,
    latestBusinessDay,
    minDate,
    maxDate,
    value: controlledValue,
    onChange,
    presets = ALL_TIME_DATE_RANGE_PRESETS,
    estimatedRows,
  } = options;

  const initial = useMemo(
    () =>
      resolveInitialTableDateRange({
        tableKind,
        dateRangePolicy,
        defaultDateField,
        latestBusinessDay,
        minDate,
        maxDate,
      }),
    [tableKind, dateRangePolicy, defaultDateField, latestBusinessDay, minDate, maxDate],
  );

  const referenceDate = useMemo(() => {
    if (latestBusinessDay && isValidIsoDate(latestBusinessDay)) return latestBusinessDay;
    if (maxDate && isValidIsoDate(maxDate)) return maxDate;
    return toLocalIsoDate(new Date());
  }, [latestBusinessDay, maxDate]);

  const [internalRange, setInternalRange] = useState<DateRangeValue>(initial.range);
  const [hasUserExpanded, setHasUserExpanded] = useState(false);
  const lastDefaultKeyRef = useRef(`${initial.range.startDate}..${initial.range.endDate}`);

  useEffect(() => {
    const nextDefaultKey = `${initial.range.startDate}..${initial.range.endDate}`;
    if (
      controlledValue === undefined &&
      !hasUserExpanded &&
      nextDefaultKey !== lastDefaultKeyRef.current
    ) {
      lastDefaultKeyRef.current = nextDefaultKey;
      setInternalRange(initial.range);
    }
  }, [controlledValue, hasUserExpanded, initial.range]);

  const activeRange = controlledValue ?? internalRange;

  const presetId = useMemo(
    () => inferMatchingPreset(activeRange, referenceDate, presets, minDate, maxDate),
    [activeRange, maxDate, minDate, presets, referenceDate],
  );

  const setDateRange = useCallback(
    (next: DateRangeValue, explicitPreset?: DateRangePresetId | "custom") => {
      const normalized =
        next.startDate || next.endDate
          ? normalizeDateRange(next, minDate, maxDate)
          : { startDate: "", endDate: "" };
      const resolvedPreset =
        explicitPreset ??
        inferMatchingPreset(normalized, referenceDate, presets, minDate, maxDate);
      const isStillInitialDefault =
        normalized.startDate === initial.range.startDate &&
        normalized.endDate === initial.range.endDate;
      setHasUserExpanded(!isStillInitialDefault);
      if (controlledValue === undefined) {
        setInternalRange(normalized);
      }
      onChange?.(normalized, resolvedPreset);
    },
    [controlledValue, initial.range.endDate, initial.range.startDate, maxDate, minDate, onChange, presets, referenceDate],
  );

  const resetToDefault = useCallback(() => {
    setHasUserExpanded(false);
    lastDefaultKeyRef.current = `${initial.range.startDate}..${initial.range.endDate}`;
    if (controlledValue === undefined) {
      setInternalRange(initial.range);
    }
    onChange?.(initial.range, initial.presetId);
  }, [controlledValue, initial.presetId, initial.range, onChange]);

  const fallbackDecision = useMemo(
    () =>
      shouldUseServerDrilldownFallback({
        range: activeRange,
        policy: initial.policy,
        tableKind: initial.policy.tableKind,
        estimatedRows,
        minAvailableDate: minDate,
        maxAvailableDate: maxDate,
      }),
    [activeRange, estimatedRows, initial.policy, maxDate, minDate],
  );

  return {
    range: activeRange,
    presetId,
    policy: initial.policy,
    referenceDate,
    hasUserExpanded,
    fallbackDecision,
    setDateRange,
    resetToDefault,
  };
}
