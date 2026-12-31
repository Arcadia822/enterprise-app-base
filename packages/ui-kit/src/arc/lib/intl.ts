const numberFormatCache = new Map<string, Intl.NumberFormat>();
const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();
const collatorCache = new Map<string, Intl.Collator>();

const DEFAULT_LOCALE = "en-US";

function cacheKey(locale: string, options?: object): string {
  return options ? `${locale}|${JSON.stringify(options)}` : locale;
}

export function getNumberFormatter(
  locale?: string,
  options?: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  const resolved = locale?.trim() || DEFAULT_LOCALE;
  const key = cacheKey(resolved, options);
  let cached = numberFormatCache.get(key);
  if (!cached) {
    cached = new Intl.NumberFormat(resolved, options);
    numberFormatCache.set(key, cached);
  }
  return cached;
}

export function getDateTimeFormatter(
  locale?: string,
  options?: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const resolved = locale?.trim() || DEFAULT_LOCALE;
  const key = cacheKey(resolved, options);
  let cached = dateTimeFormatCache.get(key);
  if (!cached) {
    cached = new Intl.DateTimeFormat(resolved, options);
    dateTimeFormatCache.set(key, cached);
  }
  return cached;
}

export function getCollator(
  locale?: string,
  options?: Intl.CollatorOptions,
): Intl.Collator {
  const resolved = locale?.trim() || "en";
  const key = cacheKey(resolved, options);
  let cached = collatorCache.get(key);
  if (!cached) {
    cached = new Intl.Collator(resolved, options);
    collatorCache.set(key, cached);
  }
  return cached;
}

export function isZhLocale(locale?: string): boolean {
  return typeof locale === "string" && locale.toLowerCase().startsWith("zh");
}
