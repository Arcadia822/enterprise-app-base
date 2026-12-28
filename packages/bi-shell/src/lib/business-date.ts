const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_MONTH_RE = /^(\d{4})-(\d{2})$/;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export interface TodayIsoDateOptions {
  /** Clock reference timestamp (defaults to `new Date()`). */
  readonly now?: Date;
  /** Optional IANA timezone identifier (e.g. `"UTC"`, `"Asia/Shanghai"`, `"America/New_York"`). */
  readonly timeZone?: string;
  /** Optional fixed UTC offset in minutes (e.g. `480` for UTC+8). Ignored when `timeZone` is valid. */
  readonly utcOffsetMinutes?: number;
  /** When true and neither `timeZone` nor `utcOffsetMinutes` is provided, uses UTC calendar date. */
  readonly useUtc?: boolean;
}

export interface BusinessDateGuardOptions extends TodayIsoDateOptions {
  /**
   * Explicit ISO `YYYY-MM-DD` ceiling overriding clock computation (useful for deterministic tests/snapshots).
   * If explicitly provided with an invalid value, guards fail closed rather than falling back to the system clock.
   */
  readonly todayIso?: string;
  /**
   * When true, preserves distant future-year fixture dates (`year > todayYear`, e.g. `2099-12-14`)
   * without clamping them down to `todayIso`. Defaults to `false` (strictly clamps all future dates).
   */
  readonly allowFutureFixtureYear?: boolean;
}

export interface ResolveLatestBusinessDayInput extends BusinessDateGuardOptions {
  /** Actual occurred business/transaction dates (must NOT include future planned/expected dates). */
  readonly actualDates?: readonly (string | null | undefined)[];
  /** Optional secondary candidate dates inspected only when no valid `actualDates <= todayIso` exist. */
  readonly fallbackDates?: readonly (string | null | undefined)[];
  /** Optional single fallback latest date (also acts as fixture clock ceiling when `allowFutureFixtureYear` is true). */
  readonly fallbackLatestDate?: string | null;
}

export interface TrimTrailingZeroFutureMonthsOptions<T extends { readonly month: string }>
  extends BusinessDateGuardOptions {
  /** Predicate returning true when a monthly point carries non-zero business activity. */
  readonly hasActivity: (point: T) => boolean;
  /** Optional known latest actual active month (`YYYY-MM`). */
  readonly maxActualMonth?: string | null;
}

/**
 * Validates and normalizes an ISO calendar date string (`YYYY-MM-DD`), verifying that
 * the calendar day actually exists (rejecting e.g. `2026-02-30` or `2026-13-01`).
 */
export function parseValidIsoDate(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  check.setUTCFullYear(year, month - 1, day);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Returns true iff `raw` is a valid ISO year-month string (`YYYY-MM`, month `01`..`12`).
 */
export function isValidIsoMonth(raw?: string | null): boolean {
  if (typeof raw !== 'string') return false;
  const match = ISO_MONTH_RE.exec(raw.trim());
  if (!match) return false;
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

/**
 * Formats a `Date` as a local or timezone/UTC-safe ISO calendar date (`YYYY-MM-DD`).
 */
export function getTodayIsoDate(options?: TodayIsoDateOptions): string {
  const now = options?.now ?? new Date();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    return '';
  }

  const timeZone = options?.timeZone?.trim();
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(now);
      const year = parts.find((p) => p.type === 'year')?.value;
      const month = parts.find((p) => p.type === 'month')?.value;
      const day = parts.find((p) => p.type === 'day')?.value;
      const formatted = year && month && day ? `${year.padStart(4, '0')}-${month}-${day}` : '';
      if (parseValidIsoDate(formatted)) {
        return formatted;
      }
    } catch {
      // Fall through to utcOffsetMinutes / UTC / local calendar parts if timezone is unsupported.
    }
  }

  if (typeof options?.utcOffsetMinutes === 'number' && Number.isFinite(options.utcOffsetMinutes)) {
    const shifted = new Date(now.getTime() + Math.trunc(options.utcOffsetMinutes) * 60_000);
    return `${String(shifted.getUTCFullYear()).padStart(4, '0')}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
  }

  if (options?.useUtc === true) {
    return `${String(now.getUTCFullYear()).padStart(4, '0')}-${pad2(now.getUTCMonth() + 1)}-${pad2(now.getUTCDate())}`;
  }

  return `${String(now.getFullYear()).padStart(4, '0')}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/**
 * Resolves the effective `todayIso` ceiling.
 * Fails closed (`null`) if caller explicitly supplies an invalid `todayIso` or invalid `now` Date
 * so deterministic guards never silently fall open to the system clock.
 */
function resolveEffectiveTodayIso(options?: BusinessDateGuardOptions): string | null {
  if (options?.todayIso !== undefined) {
    return parseValidIsoDate(options.todayIso);
  }
  const computed = getTodayIsoDate(options);
  return computed || null;
}

/**
 * Computes the signed whole-day calendar difference (`toIso - fromIso`) using UTC midnight
 * arithmetic so Daylight Saving Time transitions never skew day counts.
 */
export function computeIsoCalendarDaysDiff(
  fromIso?: string | null,
  toIso?: string | null,
): number | null {
  const fromValid = parseValidIsoDate(fromIso);
  const toValid = parseValidIsoDate(toIso);
  if (!fromValid || !toValid) return null;
  const fromMs = Date.UTC(
    Number(fromValid.slice(0, 4)),
    Number(fromValid.slice(5, 7)) - 1,
    Number(fromValid.slice(8, 10)),
  );
  const toMs = Date.UTC(
    Number(toValid.slice(0, 4)),
    Number(toValid.slice(5, 7)) - 1,
    Number(toValid.slice(8, 10)),
  );
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
  return Math.round((toMs - fromMs) / 86_400_000);
}

/**
 * Returns true when `rawDate` is a valid ISO date strictly after the effective `todayIso` ceiling,
 * or fails closed (`true`) when an explicit `todayIso` / `now` clock is invalid so callers filtering
 * out future dates (`!isFutureBusinessDate(d, opts)`) never let unverified dates pass through.
 */
export function isFutureBusinessDate(
  rawDate?: string | null,
  options?: BusinessDateGuardOptions,
): boolean {
  const valid = parseValidIsoDate(rawDate);
  if (!valid) return false;
  const todayIso = resolveEffectiveTodayIso(options);
  if (!todayIso) return true;
  if (valid <= todayIso) return false;
  if (options?.allowFutureFixtureYear === true && valid.slice(0, 4) > todayIso.slice(0, 4)) {
    return false;
  }
  return true;
}

/**
 * Clamps a business date string so it never exceeds `todayIso` (`latestBusinessDay <= today`),
 * returning `""` for invalid, null, empty inputs, or an invalid explicit `todayIso` / `now` clock.
 */
export function clampBusinessDateToToday(
  rawDate?: string | null,
  options?: BusinessDateGuardOptions,
): string {
  const valid = parseValidIsoDate(rawDate);
  if (!valid) return '';
  const todayIso = resolveEffectiveTodayIso(options);
  if (!todayIso) return '';
  if (valid <= todayIso) return valid;
  if (options?.allowFutureFixtureYear === true && valid.slice(0, 4) > todayIso.slice(0, 4)) {
    return valid;
  }
  return todayIso;
}

/**
 * Resolves `latestBusinessDay` strictly from actual occurred dates capped at `<= todayIso`.
 *
 * Safeguards against future-date contamination:
 * - Future planned/scheduled dates exceeding `todayIso` are ignored.
 * - Fails closed (`""`) if an explicit `todayIso` or `now` clock is invalid.
 * - When all `actualDates` are in the future, never fabricates `todayIso`; inspects
 *   `fallbackDates` / `fallbackLatestDate` capped at `<= todayIso` or returns `""`.
 * - Distant future-year test fixtures are preserved only when `allowFutureFixtureYear: true`.
 */
export function resolveLatestBusinessDay(input: ResolveLatestBusinessDayInput): string {
  const todayIso = resolveEffectiveTodayIso(input);
  if (!todayIso) return '';
  const allowFutureFixtureYear = input.allowFutureFixtureYear === true;

  const validActual: string[] = [];
  for (const raw of input.actualDates ?? []) {
    const valid = parseValidIsoDate(raw);
    if (valid) validActual.push(valid);
  }

  const actualUpToToday = validActual
    .filter((d) => d <= todayIso)
    .sort((a, b) => a.localeCompare(b));
  if (actualUpToToday.length > 0) {
    return actualUpToToday[actualUpToToday.length - 1]!;
  }

  if (validActual.length > 0) {
    validActual.sort((a, b) => a.localeCompare(b));
    const maxActual = validActual[validActual.length - 1]!;
    if (allowFutureFixtureYear && maxActual.slice(0, 4) > todayIso.slice(0, 4)) {
      const validFallback = parseValidIsoDate(input.fallbackLatestDate);
      if (validFallback && validFallback.slice(0, 4) > todayIso.slice(0, 4)) {
        const upToFixtureCeiling = validActual.filter((d) => d <= validFallback);
        return upToFixtureCeiling.length > 0
          ? upToFixtureCeiling[upToFixtureCeiling.length - 1]!
          : validFallback;
      }
      return maxActual;
    }
  }

  const fallbackPool: string[] = [];
  const validFallbackLatest = parseValidIsoDate(input.fallbackLatestDate);
  if (validFallbackLatest) fallbackPool.push(validFallbackLatest);
  for (const raw of input.fallbackDates ?? []) {
    const valid = parseValidIsoDate(raw);
    if (valid) fallbackPool.push(valid);
  }

  const fallbackUpToToday = fallbackPool
    .filter((d) => d <= todayIso)
    .sort((a, b) => a.localeCompare(b));
  if (fallbackUpToToday.length > 0) {
    return fallbackUpToToday[fallbackUpToToday.length - 1]!;
  }

  if (fallbackPool.length > 0) {
    fallbackPool.sort((a, b) => a.localeCompare(b));
    const maxFallback = fallbackPool[fallbackPool.length - 1]!;
    if (allowFutureFixtureYear && maxFallback.slice(0, 4) > todayIso.slice(0, 4)) {
      return maxFallback;
    }
    return '';
  }

  return '';
}

/**
 * Trims trailing zero-activity future months (e.g. scheduled future-year placeholders)
 * from a chronological monthly series while keeping all actual active months intact.
 * Honors `maxActualMonth` in both standard and `allowFutureFixtureYear` modes.
 */
export function trimTrailingZeroFutureMonths<T extends { readonly month: string }>(
  points: readonly T[],
  options: TrimTrailingZeroFutureMonthsOptions<T>,
): T[] {
  if (points.length === 0) return [];
  const todayIso = resolveEffectiveTodayIso(options);
  const allowFutureFixtureYear = options.allowFutureFixtureYear === true;
  const { hasActivity } = options;

  let lastActiveIdx = -1;
  for (let i = points.length - 1; i >= 0; i -= 1) {
    if (hasActivity(points[i]!)) {
      lastActiveIdx = i;
      break;
    }
  }

  // Fail closed when explicit todayIso/now is invalid: trim all trailing zero-activity months deterministically.
  if (!todayIso) {
    return lastActiveIdx >= 0 ? points.slice(0, lastActiveIdx + 1) : [];
  }

  const todayMonth = todayIso.slice(0, 7);
  const validMaxActual =
    options.maxActualMonth && isValidIsoMonth(options.maxActualMonth)
      ? options.maxActualMonth.trim()
      : null;

  const effectiveCapMonth = (() => {
    if (validMaxActual) {
      if (validMaxActual <= todayMonth) return validMaxActual;
      if (allowFutureFixtureYear && validMaxActual.slice(0, 4) > todayMonth.slice(0, 4)) {
        return validMaxActual;
      }
      return todayMonth;
    }
    if (lastActiveIdx >= 0) {
      const lastActiveMonth = points[lastActiveIdx]!.month;
      if (lastActiveMonth <= todayMonth) return todayMonth;
      if (allowFutureFixtureYear && lastActiveMonth.slice(0, 4) > todayMonth.slice(0, 4)) {
        return lastActiveMonth;
      }
      return todayMonth;
    }
    return todayMonth;
  })();

  let endIdx = points.length - 1;
  while (endIdx >= 0) {
    const pt = points[endIdx]!;
    if (hasActivity(pt)) break;
    if (pt.month > effectiveCapMonth || (!allowFutureFixtureYear && pt.month > todayMonth)) {
      endIdx -= 1;
      continue;
    }
    break;
  }

  return endIdx >= 0 ? points.slice(0, endIdx + 1) : [];
}
