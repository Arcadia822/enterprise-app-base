"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Calendar, ChevronLeft, ChevronRight, Clock, X } from "lucide-react";
import { Button } from "../button/button";
import { ScrollArea } from "../scroll-area/scroll-area";
import {
  buildMonthGrid,
  isValidIsoDate,
  parseMonthIsoParts,
  shiftMonthIso,
  toLocalIsoDate,
} from "../date-range-picker/date-range-utils";
import styles from "./date-picker.module.css";

export interface DatePickerProps {
  /** Selected ISO date string (`YYYY-MM-DD`) or empty string / null / undefined. */
  readonly value?: string | null;
  readonly defaultValue?: string;
  readonly onChange?: (next: string) => void;
  readonly label?: string;
  readonly description?: string;
  readonly error?: string;
  readonly required?: boolean;
  readonly placeholder?: string;
  readonly minDate?: string;
  readonly maxDate?: string;
  readonly weekStartsOn?: 0 | 1;
  readonly locale?: "zh" | "en";
  readonly clearable?: boolean;
  readonly disabled?: boolean;
  readonly align?: "start" | "center" | "end";
  readonly id?: string;
  readonly className?: string;
  readonly "aria-label"?: string;
  readonly "data-testid"?: string;
}

export interface DateTimePickerProps extends Omit<DatePickerProps, "value" | "defaultValue" | "onChange"> {
  /** Selected local datetime string (`YYYY-MM-DDTHH:mm`) or ISO string. */
  readonly value?: string | null;
  readonly defaultValue?: string;
  /** Emits local `YYYY-MM-DDTHH:mm` (or `""` when cleared). */
  readonly onChange?: (next: string) => void;
  /** Step in minutes for the minute picker list (default 5; values 1, 5, 10, 15, 30 supported). */
  readonly minuteStep?: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isDateDisabled(iso: string, minDate?: string, maxDate?: string): boolean {
  if (minDate && isValidIsoDate(minDate) && iso < minDate) return true;
  if (maxDate && isValidIsoDate(maxDate) && iso > maxDate) return true;
  return false;
}

function getWeekdays(
  isZh: boolean,
  weekStartsOn: 0 | 1,
): readonly [string, string, string, string, string, string, string] {
  if (isZh) {
    return weekStartsOn === 1
      ? ["一", "二", "三", "四", "五", "六", "日"]
      : ["日", "一", "二", "三", "四", "五", "六"];
  }
  return weekStartsOn === 1
    ? ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"]
    : ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
}

function formatMonthHeading(monthIso: string, isZh: boolean): string {
  const parts = parseMonthIsoParts(monthIso);
  if (!parts) return monthIso;
  if (isZh) {
    return `${parts.year}年${parts.month}月`;
  }
  return `${parts.year}-${pad2(parts.month)}`;
}

/**
 * Parses `YYYY-MM-DDTHH:mm`, `YYYY-MM-DD HH:mm`, or full ISO timestamp into local date + HH:mm parts.
 */
export function parseDateTimeParts(raw: string | null | undefined): {
  readonly date: string;
  readonly hour: number;
  readonly minute: number;
} | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const localMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (localMatch && isValidIsoDate(localMatch[1]!)) {
    // If string has explicit UTC/offset suffix (Z or +HH:MM / -HH:MM), convert via Date to local wall time
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
      const parsed = new Date(trimmed);
      if (!Number.isNaN(parsed.getTime())) {
        return {
          date: toLocalIsoDate(parsed),
          hour: parsed.getHours(),
          minute: parsed.getMinutes(),
        };
      }
    }
    const hour = localMatch[2] !== undefined ? Math.min(23, Math.max(0, Number(localMatch[2]))) : 9;
    const minute = localMatch[3] !== undefined ? Math.min(59, Math.max(0, Number(localMatch[3]))) : 0;
    return { date: localMatch[1]!, hour, minute };
  }
  return null;
}

export function formatDateTimeDisplay(
  raw: string | null | undefined,
  includeTime: boolean,
): string {
  if (!raw) return "";
  const parts = parseDateTimeParts(raw);
  if (!parts) return "";
  if (!includeTime) return parts.date;
  return `${parts.date} ${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

/**
 * Standard accessible single-date picker with custom styled calendar popover
 * (zero native `<input type="date">` browser quirks).
 */
export function DatePicker({
  value: controlledValue,
  defaultValue = "",
  onChange,
  label,
  description,
  error,
  required,
  placeholder,
  minDate,
  maxDate,
  weekStartsOn = 1,
  locale = "zh",
  clearable = true,
  disabled = false,
  align = "start",
  id,
  className,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: DatePickerProps) {
  const isZh = locale === "zh";
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = description ? `${controlId}-description` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;

  const [uncontrolledValue, setUncontrolledValue] = useState(defaultValue);
  const currentValue = controlledValue !== undefined ? (controlledValue ?? "") : uncontrolledValue;
  const validSelectedDate = isValidIsoDate(currentValue) ? currentValue : "";

  const todayIso = useMemo(() => toLocalIsoDate(new Date()), []);
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [viewMonth, setViewMonth] = useState<string>(() =>
    (validSelectedDate || todayIso).slice(0, 7),
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const commit = (next: string) => {
    if (controlledValue === undefined) {
      setUncontrolledValue(next);
    }
    onChange?.(next);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (disabled && nextOpen) return;
    setOpen(nextOpen);
    if (nextOpen) {
      const anchor = validSelectedDate || todayIso;
      setViewMonth(anchor.slice(0, 7));
    }
  };

  const grid = useMemo(() => buildMonthGrid(viewMonth, weekStartsOn), [viewMonth, weekStartsOn]);
  const weekdays = useMemo(() => getWeekdays(isZh, weekStartsOn), [isZh, weekStartsOn]);
  const resolvedPlaceholder = placeholder ?? (isZh ? "选择日期" : "Select date");

  return (
    <div ref={rootRef} className={styles.field}>
      {label ? (
        <label htmlFor={controlId} className={styles.label}>
          {label}
          {required ? (
            <span className={styles.required} aria-hidden="true">
              {" "}
              *
            </span>
          ) : null}
        </label>
      ) : null}

      <div className={styles.triggerShell}>
        <button
          type="button"
          id={controlId}
          disabled={disabled}
          aria-label={!label ? (ariaLabel ?? resolvedPlaceholder) : ariaLabel}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          aria-haspopup="dialog"
          aria-expanded={open}
          data-testid={testId}
          data-filled={validSelectedDate ? "true" : undefined}
          className={[styles.trigger, className].filter(Boolean).join(" ")}
          onClick={() => handleOpenChange(!open)}
        >
          <Calendar size={15} strokeWidth={1.75} className={styles.triggerIcon} aria-hidden="true" />
          <span
            className={styles.triggerText}
            data-placeholder={validSelectedDate ? undefined : "true"}
          >
            {validSelectedDate || resolvedPlaceholder}
          </span>
        </button>
        {clearable && validSelectedDate && !disabled ? (
          <button
            type="button"
            className={styles.clearBtn}
            aria-label={isZh ? "清除日期" : "Clear date"}
            onClick={() => commit("")}
          >
            <X size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        ) : null}

        {open ? (
          <div className={styles.popover} data-align={align}>
            <div className={styles.calendarPanel} role="dialog" aria-label={resolvedPlaceholder}>
              <div className={styles.calHeader}>
                <button
                  type="button"
                  className={styles.navBtn}
                  aria-label={isZh ? "上个月" : "Previous month"}
                  onClick={() => setViewMonth((m) => shiftMonthIso(m, -1))}
                >
                  <ChevronLeft size={15} strokeWidth={1.75} aria-hidden="true" />
                </button>
                <span className={styles.monthLabel}>{formatMonthHeading(viewMonth, isZh)}</span>
                <button
                  type="button"
                  className={styles.navBtn}
                  aria-label={isZh ? "下个月" : "Next month"}
                  onClick={() => setViewMonth((m) => shiftMonthIso(m, 1))}
                >
                  <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>

              <div className={styles.weekdayRow} aria-hidden="true">
                {weekdays.map((day) => (
                  <span key={day} className={styles.weekday}>
                    {day}
                  </span>
                ))}
              </div>

              <div className={styles.dayGrid} role="grid">
                {grid.map((cell) => {
                  const cellDisabled = isDateDisabled(cell.iso, minDate, maxDate);
                  const selected = cell.iso === validSelectedDate;
                  const isToday = cell.iso === todayIso;
                  return (
                    <button
                      key={cell.iso}
                      type="button"
                      className={styles.dayBtn}
                      disabled={cellDisabled}
                      aria-pressed={selected}
                      aria-label={cell.iso}
                      data-outside={!cell.inMonth ? "true" : undefined}
                      data-selected={selected ? "true" : undefined}
                      data-today={isToday ? "true" : undefined}
                      data-date={cell.iso}
                      onClick={() => {
                        commit(cell.iso);
                        setOpen(false);
                      }}
                    >
                      {cell.day}
                    </button>
                  );
                })}
              </div>

              <div className={styles.calFooter}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isDateDisabled(todayIso, minDate, maxDate)}
                  onClick={() => {
                    commit(todayIso);
                    setOpen(false);
                  }}
                >
                  {isZh ? "今天" : "Today"}
                </Button>
                {clearable && validSelectedDate ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      commit("");
                      setOpen(false);
                    }}
                  >
                    {isZh ? "清除" : "Clear"}
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {description ? (
        <span id={hintId} className={styles.description}>
          {description}
        </span>
      ) : null}
      {error ? (
        <span id={errorId} className={styles.error} role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Standard accessible date + time picker with custom calendar and custom scrollable
 * hour/minute selector (zero native `<input type="datetime-local">` or `<select>`).
 */
export function DateTimePicker({
  value: controlledValue,
  defaultValue = "",
  onChange,
  minuteStep = 5,
  label,
  description,
  error,
  required,
  placeholder,
  minDate,
  maxDate,
  weekStartsOn = 1,
  locale = "zh",
  clearable = true,
  disabled = false,
  align = "start",
  id,
  className,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: DateTimePickerProps) {
  const isZh = locale === "zh";
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = description ? `${controlId}-description` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;

  const [uncontrolledValue, setUncontrolledValue] = useState(defaultValue);
  const currentValue = controlledValue !== undefined ? (controlledValue ?? "") : uncontrolledValue;
  const parsed = useMemo(() => parseDateTimeParts(currentValue), [currentValue]);

  const todayIso = useMemo(() => toLocalIsoDate(new Date()), []);
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [viewMonth, setViewMonth] = useState<string>(() =>
    (parsed?.date || todayIso).slice(0, 7),
  );
  const [draftDate, setDraftDate] = useState<string>(() => parsed?.date || todayIso);
  const [draftHour, setDraftHour] = useState<number>(() => parsed?.hour ?? 18);
  const [draftMinute, setDraftMinute] = useState<number>(() => parsed?.minute ?? 0);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const safeStep = Math.max(1, Math.min(30, Math.round(minuteStep)));
  const hours = useMemo(() => Array.from({ length: 24 }, (_, h) => h), []);
  const minutes = useMemo(() => {
    const out: number[] = [];
    for (let m = 0; m < 60; m += safeStep) {
      out.push(m);
    }
    if (draftMinute % safeStep !== 0 && !out.includes(draftMinute)) {
      out.push(draftMinute);
      out.sort((a, b) => a - b);
    }
    return out;
  }, [draftMinute, safeStep]);

  const commit = (next: string) => {
    if (controlledValue === undefined) {
      setUncontrolledValue(next);
    }
    onChange?.(next);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (disabled && nextOpen) return;
    setOpen(nextOpen);
    if (nextOpen) {
      const nextDate = parsed?.date || todayIso;
      setDraftDate(nextDate);
      setDraftHour(parsed?.hour ?? 18);
      setDraftMinute(parsed?.minute ?? 0);
      setViewMonth(nextDate.slice(0, 7));
    }
  };

  const grid = useMemo(() => buildMonthGrid(viewMonth, weekStartsOn), [viewMonth, weekStartsOn]);
  const weekdays = useMemo(() => getWeekdays(isZh, weekStartsOn), [isZh, weekStartsOn]);
  const resolvedPlaceholder = placeholder ?? (isZh ? "选择日期与时间" : "Select date & time");
  const displayValue = parsed ? formatDateTimeDisplay(currentValue, true) : "";

  const applyDraft = () => {
    if (!isValidIsoDate(draftDate) || isDateDisabled(draftDate, minDate, maxDate)) return;
    commit(`${draftDate}T${pad2(draftHour)}:${pad2(draftMinute)}`);
    setOpen(false);
  };

  return (
    <div ref={rootRef} className={styles.field}>
      {label ? (
        <label htmlFor={controlId} className={styles.label}>
          {label}
          {required ? (
            <span className={styles.required} aria-hidden="true">
              {" "}
              *
            </span>
          ) : null}
        </label>
      ) : null}

      <div className={styles.triggerShell}>
        <button
          type="button"
          id={controlId}
          disabled={disabled}
          aria-label={!label ? (ariaLabel ?? resolvedPlaceholder) : ariaLabel}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          aria-haspopup="dialog"
          aria-expanded={open}
          data-testid={testId}
          data-filled={displayValue ? "true" : undefined}
          className={[styles.trigger, className].filter(Boolean).join(" ")}
          onClick={() => handleOpenChange(!open)}
        >
          <Calendar size={15} strokeWidth={1.75} className={styles.triggerIcon} aria-hidden="true" />
          <span
            className={styles.triggerText}
            data-placeholder={displayValue ? undefined : "true"}
          >
            {displayValue || resolvedPlaceholder}
          </span>
        </button>
        {clearable && displayValue && !disabled ? (
          <button
            type="button"
            className={styles.clearBtn}
            aria-label={isZh ? "清除日期时间" : "Clear date and time"}
            onClick={() => commit("")}
          >
            <X size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        ) : null}

        {open ? (
          <div className={styles.popover} data-align={align}>
            <div className={styles.dateTimeBody} role="dialog" aria-label={resolvedPlaceholder}>
              <div className={styles.dateTimeSplit}>
                <div className={styles.calendarPanel}>
                  <div className={styles.calHeader}>
                    <button
                      type="button"
                      className={styles.navBtn}
                      aria-label={isZh ? "上个月" : "Previous month"}
                      onClick={() => setViewMonth((m) => shiftMonthIso(m, -1))}
                    >
                      <ChevronLeft size={15} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                    <span className={styles.monthLabel}>{formatMonthHeading(viewMonth, isZh)}</span>
                    <button
                      type="button"
                      className={styles.navBtn}
                      aria-label={isZh ? "下个月" : "Next month"}
                      onClick={() => setViewMonth((m) => shiftMonthIso(m, 1))}
                    >
                      <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  </div>

                  <div className={styles.weekdayRow} aria-hidden="true">
                    {weekdays.map((day) => (
                      <span key={day} className={styles.weekday}>
                        {day}
                      </span>
                    ))}
                  </div>

                  <div className={styles.dayGrid} role="grid">
                    {grid.map((cell) => {
                      const cellDisabled = isDateDisabled(cell.iso, minDate, maxDate);
                      const selected = cell.iso === draftDate;
                      const isToday = cell.iso === todayIso;
                      return (
                        <button
                          key={cell.iso}
                          type="button"
                          className={styles.dayBtn}
                          disabled={cellDisabled}
                          aria-pressed={selected}
                          aria-label={cell.iso}
                          data-outside={!cell.inMonth ? "true" : undefined}
                          data-selected={selected ? "true" : undefined}
                          data-today={isToday ? "true" : undefined}
                          data-date={cell.iso}
                          onClick={() => setDraftDate(cell.iso)}
                        >
                          {cell.day}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className={styles.timeColumns}>
                  <div className={styles.timeHeader}>
                    <Clock size={13} strokeWidth={1.75} aria-hidden="true" />
                    <span>{`${pad2(draftHour)}:${pad2(draftMinute)}`}</span>
                  </div>
                  <div className={styles.timeLists}>
                    <ScrollArea axis="vertical" className={styles.timeScroll}>
                      <div
                        className={styles.timeList}
                        role="listbox"
                        aria-label={isZh ? "小时" : "Hour"}
                      >
                        {hours.map((h) => {
                          const active = h === draftHour;
                          return (
                            <button
                              key={h}
                              type="button"
                              role="option"
                              aria-selected={active}
                              className={styles.timeOption}
                              data-selected={active ? "true" : undefined}
                              onClick={() => setDraftHour(h)}
                            >
                              {pad2(h)}
                            </button>
                          );
                        })}
                      </div>
                    </ScrollArea>
                    <ScrollArea axis="vertical" className={styles.timeScroll}>
                      <div
                        className={styles.timeList}
                        role="listbox"
                        aria-label={isZh ? "分钟" : "Minute"}
                      >
                        {minutes.map((m) => {
                          const active = m === draftMinute;
                          return (
                            <button
                              key={m}
                              type="button"
                              role="option"
                              aria-selected={active}
                              className={styles.timeOption}
                              data-selected={active ? "true" : undefined}
                              onClick={() => setDraftMinute(m)}
                            >
                              {pad2(m)}
                            </button>
                          );
                        })}
                      </div>
                    </ScrollArea>
                  </div>
                </div>
              </div>

              <div className={styles.calFooter}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isDateDisabled(todayIso, minDate, maxDate)}
                  onClick={() => {
                    const now = new Date();
                    const nextDate = toLocalIsoDate(now);
                    const nextHour = now.getHours();
                    const nextMinute = Math.floor(now.getMinutes() / safeStep) * safeStep;
                    setDraftDate(nextDate);
                    setDraftHour(nextHour);
                    setDraftMinute(nextMinute);
                    setViewMonth(nextDate.slice(0, 7));
                  }}
                >
                  {isZh ? "此刻" : "Now"}
                </Button>
                <div className={styles.calFooterRight}>
                  {clearable && displayValue ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        commit("");
                        setOpen(false);
                      }}
                    >
                      {isZh ? "清除" : "Clear"}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    data-testid={testId ? `${testId}-confirm` : "datetime-picker-confirm"}
                    onClick={applyDraft}
                  >
                    {isZh ? "确定" : "Confirm"}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {description ? (
        <span id={hintId} className={styles.description}>
          {description}
        </span>
      ) : null}
      {error ? (
        <span id={errorId} className={styles.error} role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
