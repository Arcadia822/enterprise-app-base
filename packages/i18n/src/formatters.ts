import type { SupportedLocale } from './types.ts';

export type PrivacyMaskFormatter = (formatted: string) => string;

export interface PrivacyMaskOptions {
  /** When `true`, masks the formatted value using `mask` (or `defaultMaskDigits`). */
  readonly privacyMask?: boolean;
  /** Custom masking callback invoked only when `privacyMask` is `true`. */
  readonly mask?: PrivacyMaskFormatter;
}

export type DateFormatStyle = 'iso' | 'short' | 'medium' | 'long';
export type MonthFormatStyle = 'iso' | 'short' | 'long';

export interface FormatDateOptions {
  readonly style?: DateFormatStyle;
  /** IANA time zone for timestamps/Dates (defaults to `'UTC'` for cross-runtime determinism). */
  readonly timeZone?: string;
  readonly fallback?: string;
}

export interface FormatMonthOptions {
  readonly style?: MonthFormatStyle;
  /** IANA time zone for timestamps/Dates (defaults to `'UTC'` for cross-runtime determinism). */
  readonly timeZone?: string;
  readonly fallback?: string;
}

export interface FormatNumberOptions extends PrivacyMaskOptions {
  readonly style?: 'decimal' | 'percent';
  readonly minimumFractionDigits?: number;
  readonly maximumFractionDigits?: number;
  readonly useGrouping?: boolean;
  readonly showSign?: boolean;
  readonly fallback?: string;
}

export interface FormatCurrencyOptions extends PrivacyMaskOptions {
  /** ISO 4217 currency code. Defaults to `'CNY'` (never silently changes unit on locale switch). */
  readonly currency?: string;
  /** Explicit currency symbol override (e.g. `'¥'`, `'$'`, `'€'`). */
  readonly currencySymbol?: string;
  readonly minimumFractionDigits?: number;
  readonly maximumFractionDigits?: number;
  readonly useGrouping?: boolean;
  readonly showSign?: boolean;
  readonly fallback?: string;
}

export interface FormatCompactCurrencyOptions extends PrivacyMaskOptions {
  /** ISO 4217 currency code. Defaults to `'CNY'` (never silently changes unit on locale switch). */
  readonly currency?: string;
  /** Explicit currency symbol override (e.g. `'¥'`, `'$'`, `'€'`). */
  readonly currencySymbol?: string;
  readonly minimumFractionDigits?: number;
  readonly maximumFractionDigits?: number;
  readonly showSign?: boolean;
  readonly fallback?: string;
}

const DEFAULT_FALLBACK = '-';

const EN_MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const EN_MONTHS_LONG = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = Object.freeze({
  CNY: '¥',
  RMB: '¥',
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  HKD: 'HK$',
  SGD: 'S$',
  AUD: 'A$',
  CAD: 'CA$',
  CHF: 'CHF ',
  KRW: '₩',
});

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_ONLY_PATTERN = /^(\d{4})-(\d{2})$/;

/**
 * Default digit-preserving privacy mask used when `privacyMask: true` and no
 * custom `mask` callback is provided. Preserves currency symbols, signs,
 * grouping punctuation, and compact unit suffixes while masking every digit.
 */
export function defaultMaskDigits(value: string): string {
  return value.replace(/\d/g, '*');
}

function applyPrivacyMask(formatted: string, options?: PrivacyMaskOptions): string {
  if (!options?.privacyMask) {
    return formatted;
  }
  return options.mask ? options.mask(formatted) : defaultMaskDigits(formatted);
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) || value === 0 ? 0 : value;
}

function toBcp47Locale(locale: SupportedLocale): string {
  return locale === 'en' ? 'en-US' : 'zh-CN';
}

function resolveSign(normalized: number, formattedMagnitude: string, showSign?: boolean): string {
  if (!/[1-9]/.test(formattedMagnitude)) {
    return '';
  }
  if (normalized < 0) {
    return '-';
  }
  return showSign && normalized > 0 ? '+' : '';
}

function resolveCurrencySymbol(currency?: string, explicitSymbol?: string): string {
  if (explicitSymbol !== undefined) {
    return explicitSymbol;
  }
  const code = (currency ?? 'CNY').trim().toUpperCase();
  if (Object.prototype.hasOwnProperty.call(CURRENCY_SYMBOLS, code)) {
    return CURRENCY_SYMBOLS[code] as string;
  }
  return code ? `${code} ` : '¥';
}

interface CalendarDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function extractDatePartsFromDate(date: Date, timeZone: string): CalendarDateParts | null {
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
    };
  }
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    let year = Number.NaN;
    let month = Number.NaN;
    let day = Number.NaN;
    for (const part of parts) {
      if (part.type === 'year') year = Number.parseInt(part.value, 10);
      else if (part.type === 'month') month = Number.parseInt(part.value, 10);
      else if (part.type === 'day') day = Number.parseInt(part.value, 10);
    }
    if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)) {
      return { year, month, day };
    }
  } catch {
    // Fall back to UTC if an unsupported time zone is passed.
  }
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function parseDateParts(
  value: Date | string | number | null | undefined,
  timeZone: string,
): CalendarDateParts | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return extractDatePartsFromDate(value, timeZone);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return null;
    }
    return extractDatePartsFromDate(new Date(value), timeZone);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    const dateOnlyMatch = DATE_ONLY_PATTERN.exec(trimmed);
    if (dateOnlyMatch) {
      const year = Number.parseInt(dateOnlyMatch[1] as string, 10);
      const month = Number.parseInt(dateOnlyMatch[2] as string, 10);
      const day = Number.parseInt(dateOnlyMatch[3] as string, 10);
      return isValidCalendarDate(year, month, day) ? { year, month, day } : null;
    }
    const parsed = new Date(trimmed);
    return extractDatePartsFromDate(parsed, timeZone);
  }
  return null;
}

function parseMonthParts(
  value: Date | string | number | null | undefined,
  timeZone: string,
): { readonly year: number; readonly month: number } | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const monthOnlyMatch = MONTH_ONLY_PATTERN.exec(trimmed);
    if (monthOnlyMatch) {
      const year = Number.parseInt(monthOnlyMatch[1] as string, 10);
      const month = Number.parseInt(monthOnlyMatch[2] as string, 10);
      if (month >= 1 && month <= 12) {
        return { year, month };
      }
      return null;
    }
  }
  const dateParts = parseDateParts(value, timeZone);
  return dateParts ? { year: dateParts.year, month: dateParts.month } : null;
}

function clampFractionDigits(
  minOpt: number | undefined,
  maxOpt: number | undefined,
  defaultMin: number,
  defaultMax: number,
): { readonly minimumFractionDigits: number; readonly maximumFractionDigits: number } {
  const validMax =
    typeof maxOpt === 'number' && Number.isFinite(maxOpt)
      ? Math.max(0, Math.min(20, Math.trunc(maxOpt)))
      : undefined;
  const validMin =
    typeof minOpt === 'number' && Number.isFinite(minOpt)
      ? Math.max(0, Math.min(20, Math.trunc(minOpt)))
      : undefined;
  const minimumFractionDigits =
    validMin !== undefined
      ? validMin
      : validMax !== undefined
        ? Math.min(defaultMin, validMax)
        : defaultMin;
  const maximumFractionDigits = Math.max(
    minimumFractionDigits,
    validMax !== undefined ? validMax : Math.max(defaultMax, minimumFractionDigits),
  );
  return { minimumFractionDigits, maximumFractionDigits };
}

function formatGroupedDecimal(
  magnitude: number,
  locale: SupportedLocale,
  minimumFractionDigits: number,
  maximumFractionDigits: number,
  useGrouping: boolean,
): string {
  return new Intl.NumberFormat(toBcp47Locale(locale), {
    style: 'decimal',
    useGrouping,
    minimumFractionDigits,
    maximumFractionDigits,
  }).format(normalizeZero(magnitude));
}

/**
 * Formats a date deterministically across Node, Bun, and browser runtimes.
 */
export function formatDate(
  value: Date | string | number | null | undefined,
  locale: SupportedLocale,
  options?: FormatDateOptions,
): string {
  const fallback = options?.fallback ?? DEFAULT_FALLBACK;
  const timeZone = options?.timeZone ?? 'UTC';
  const style = options?.style ?? 'medium';

  const parts = parseDateParts(value, timeZone);
  if (!parts) {
    return fallback;
  }

  const yyyy = pad4(parts.year);
  const mm = pad2(parts.month);
  const dd = pad2(parts.day);

  if (style === 'iso') {
    return `${yyyy}-${mm}-${dd}`;
  }

  if (locale !== 'en') {
    if (style === 'short') {
      return `${yyyy}/${mm}/${dd}`;
    }
    return `${yyyy}年${parts.month}月${parts.day}日`;
  }

  if (style === 'short') {
    return `${mm}/${dd}/${yyyy}`;
  }
  const monthLabel =
    style === 'long' ? EN_MONTHS_LONG[parts.month - 1] : EN_MONTHS_SHORT[parts.month - 1];
  return `${monthLabel} ${parts.day}, ${yyyy}`;
}

/**
 * Formats a year-month (`'YYYY-MM'`, `'YYYY-MM-DD'`, `Date`, or timestamp) deterministically.
 */
export function formatMonth(
  value: Date | string | number | null | undefined,
  locale: SupportedLocale,
  options?: FormatMonthOptions,
): string {
  const fallback = options?.fallback ?? DEFAULT_FALLBACK;
  const timeZone = options?.timeZone ?? 'UTC';
  const style = options?.style ?? 'short';

  const parts = parseMonthParts(value, timeZone);
  if (!parts) {
    return fallback;
  }

  const yyyy = pad4(parts.year);
  const mm = pad2(parts.month);

  if (style === 'iso') {
    return `${yyyy}-${mm}`;
  }

  if (locale !== 'en') {
    return `${yyyy}年${parts.month}月`;
  }

  const monthLabel =
    style === 'long' ? EN_MONTHS_LONG[parts.month - 1] : EN_MONTHS_SHORT[parts.month - 1];
  return `${monthLabel} ${yyyy}`;
}

/**
 * Formats a decimal or percentage number with optional privacy masking.
 */
export function formatNumber(
  value: number | null | undefined,
  locale: SupportedLocale,
  options?: FormatNumberOptions,
): string {
  const fallback = options?.fallback ?? DEFAULT_FALLBACK;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }

  const normalized = normalizeZero(value);
  const style = options?.style ?? 'decimal';
  const useGrouping = options?.useGrouping ?? true;
  const defaultMax = style === 'percent' ? 1 : 2;
  const { minimumFractionDigits, maximumFractionDigits } = clampFractionDigits(
    options?.minimumFractionDigits,
    options?.maximumFractionDigits,
    0,
    defaultMax,
  );

  const absFormatted = new Intl.NumberFormat(toBcp47Locale(locale), {
    style,
    useGrouping,
    minimumFractionDigits,
    maximumFractionDigits,
  }).format(Math.abs(normalized));

  const sign = resolveSign(normalized, absFormatted, options?.showSign);
  return applyPrivacyMask(`${sign}${absFormatted}`, options);
}

/**
 * Formats a monetary value deterministically with locale grouping and optional privacy masking.
 */
export function formatCurrency(
  value: number | null | undefined,
  locale: SupportedLocale,
  options?: FormatCurrencyOptions,
): string {
  const fallback = options?.fallback ?? DEFAULT_FALLBACK;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }

  const normalized = normalizeZero(value);
  const symbol = resolveCurrencySymbol(options?.currency, options?.currencySymbol);
  const useGrouping = options?.useGrouping ?? true;
  const { minimumFractionDigits, maximumFractionDigits } = clampFractionDigits(
    options?.minimumFractionDigits,
    options?.maximumFractionDigits,
    2,
    2,
  );

  const absFormatted = formatGroupedDecimal(
    Math.abs(normalized),
    locale,
    minimumFractionDigits,
    maximumFractionDigits,
    useGrouping,
  );
  const sign = resolveSign(normalized, absFormatted, options?.showSign);
  return applyPrivacyMask(`${sign}${symbol}${absFormatted}`, options);
}

interface CompactTier {
  readonly divisor: number;
  readonly suffix: string;
}

const COMPACT_TIERS_ZH: readonly CompactTier[] = Object.freeze([
  { divisor: 1e8, suffix: '亿' },
  { divisor: 1e4, suffix: '万' },
]);

const COMPACT_TIERS_EN: readonly CompactTier[] = Object.freeze([
  { divisor: 1e9, suffix: 'B' },
  { divisor: 1e6, suffix: 'M' },
  { divisor: 1e3, suffix: 'K' },
]);

/**
 * Formats a monetary value using locale-appropriate compact units (`万`/`亿` for `zh`,
 * `K`/`M`/`B` for `en`) with rounding-rollover handling and optional privacy masking.
 */
export function formatCompactCurrency(
  value: number | null | undefined,
  locale: SupportedLocale,
  options?: FormatCompactCurrencyOptions,
): string {
  const fallback = options?.fallback ?? DEFAULT_FALLBACK;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }

  const normalized = normalizeZero(value);
  const symbol = resolveCurrencySymbol(options?.currency, options?.currencySymbol);
  const { minimumFractionDigits, maximumFractionDigits } = clampFractionDigits(
    options?.minimumFractionDigits,
    options?.maximumFractionDigits,
    0,
    2,
  );

  const absVal = Math.abs(normalized);
  const tiers = locale === 'en' ? COMPACT_TIERS_EN : COMPACT_TIERS_ZH;
  const scaleFactor = 10 ** maximumFractionDigits;

  let chosenIndex = -1;
  for (let i = 0; i < tiers.length; i += 1) {
    if (absVal >= tiers[i]!.divisor) {
      chosenIndex = i;
      break;
    }
  }

  if (chosenIndex === -1) {
    // Check if rounding at the boundary promotes into the smallest compact tier (e.g. 999.999 -> 1K).
    const smallestTier = tiers[tiers.length - 1]!;
    const roundedPlain = Math.round(absVal * scaleFactor) / scaleFactor;
    if (roundedPlain >= smallestTier.divisor) {
      chosenIndex = tiers.length - 1;
    } else {
      const formattedPlain = formatGroupedDecimal(
        absVal,
        locale,
        minimumFractionDigits,
        maximumFractionDigits,
        true,
      );
      const sign = resolveSign(normalized, formattedPlain, options?.showSign);
      return applyPrivacyMask(`${sign}${symbol}${formattedPlain}`, options);
    }
  }

  // Promote tier if rounding hits the next higher tier threshold (e.g. 999,999.999 -> 1M, 99,999,999 -> 1亿).
  while (chosenIndex > 0) {
    const currentTier = tiers[chosenIndex]!;
    const higherTier = tiers[chosenIndex - 1]!;
    const scaled = absVal / currentTier.divisor;
    const roundedScaled = Math.round(scaled * scaleFactor) / scaleFactor;
    if (roundedScaled * currentTier.divisor >= higherTier.divisor) {
      chosenIndex -= 1;
    } else {
      break;
    }
  }

  const tier = tiers[chosenIndex]!;
  const scaledValue = absVal / tier.divisor;
  const formattedScaled = formatGroupedDecimal(
    scaledValue,
    locale,
    minimumFractionDigits,
    maximumFractionDigits,
    true,
  );
  const sign = resolveSign(normalized, formattedScaled, options?.showSign);

  return applyPrivacyMask(`${sign}${symbol}${formattedScaled}${tier.suffix}`, options);
}

export interface LocaleFormatterDefaults extends PrivacyMaskOptions {
  readonly currency?: string;
  readonly currencySymbol?: string;
  readonly timeZone?: string;
  readonly fallback?: string;
}

export interface BoundLocaleFormatters {
  readonly formatDate: (
    value: Date | string | number | null | undefined,
    options?: FormatDateOptions,
  ) => string;
  readonly formatMonth: (
    value: Date | string | number | null | undefined,
    options?: FormatMonthOptions,
  ) => string;
  readonly formatNumber: (
    value: number | null | undefined,
    options?: FormatNumberOptions,
  ) => string;
  readonly formatCurrency: (
    value: number | null | undefined,
    options?: FormatCurrencyOptions,
  ) => string;
  readonly formatCompactCurrency: (
    value: number | null | undefined,
    options?: FormatCompactCurrencyOptions,
  ) => string;
}

/**
 * Binds `locale` and optional default currency / timezone / privacy-mask settings
 * into a reusable set of pure formatter functions.
 */
export function createLocaleFormatters(
  locale: SupportedLocale,
  defaults?: LocaleFormatterDefaults,
): BoundLocaleFormatters {
  return Object.freeze<BoundLocaleFormatters>({
    formatDate: (value, options) =>
      formatDate(value, locale, {
        timeZone: defaults?.timeZone,
        fallback: defaults?.fallback,
        ...options,
      }),
    formatMonth: (value, options) =>
      formatMonth(value, locale, {
        timeZone: defaults?.timeZone,
        fallback: defaults?.fallback,
        ...options,
      }),
    formatNumber: (value, options) =>
      formatNumber(value, locale, {
        privacyMask: defaults?.privacyMask,
        mask: defaults?.mask,
        fallback: defaults?.fallback,
        ...options,
      }),
    formatCurrency: (value, options) =>
      formatCurrency(value, locale, {
        currency: defaults?.currency,
        currencySymbol: defaults?.currencySymbol,
        privacyMask: defaults?.privacyMask,
        mask: defaults?.mask,
        fallback: defaults?.fallback,
        ...options,
      }),
    formatCompactCurrency: (value, options) =>
      formatCompactCurrency(value, locale, {
        currency: defaults?.currency,
        currencySymbol: defaults?.currencySymbol,
        privacyMask: defaults?.privacyMask,
        mask: defaults?.mask,
        fallback: defaults?.fallback,
        ...options,
      }),
  });
}
