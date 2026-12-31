import {
  ALL_TIME_DATE_RANGE_PRESETS,
  isValidIsoDate,
  normalizeDateRange,
  type DateRangePresetId,
  type DateRangeValue,
} from '@local-bi/ui-kit/arc/date-range-picker/utils';
import { isOrgFilterOperator, type FilterOperator } from '@local-bi/ui-kit/filters';
import { sanitizeClientReturnTo } from '../auth/auth-client.ts';

export const SHELL_NAVIGATE_EVENT = 'workbench:navigate';

export interface ShellFilterConditionLike {
  readonly field: string;
  readonly operator: FilterOperator;
  readonly values: readonly string[];
}

export interface AppRouteHistoryState<TRouteId extends string = string> {
  readonly __appRouteState: 1;
  readonly entryId: string;
  readonly route: TRouteId;
  readonly fullPath: string;
  readonly scrollTop?: number;
  readonly scrollTargets?: Readonly<Record<string, number>>;
  readonly returnRoutes?: Readonly<Record<string, TRouteId | undefined>>;
  readonly pageMeta?: Readonly<Record<string, unknown>>;
}

let shellHistoryEntryCounter = 0;

export function nextShellHistoryEntryId(prefix = 'app'): string {
  shellHistoryEntryCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${shellHistoryEntryCounter}`;
}

export function readAppRouteHistoryState<TRouteId extends string = string>(
  raw: unknown,
): AppRouteHistoryState<TRouteId> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as Partial<AppRouteHistoryState<TRouteId>>;
  if (candidate.__appRouteState !== 1) {
    return null;
  }
  if (typeof candidate.entryId !== 'string' || !candidate.entryId) {
    return null;
  }
  if (typeof candidate.route !== 'string' || !candidate.route) {
    return null;
  }
  return {
    __appRouteState: 1,
    entryId: candidate.entryId,
    route: candidate.route as TRouteId,
    fullPath: typeof candidate.fullPath === 'string' ? candidate.fullPath : '/',
    ...(typeof candidate.scrollTop === 'number' && Number.isFinite(candidate.scrollTop)
      ? { scrollTop: Math.max(0, candidate.scrollTop) }
      : null),
    ...(candidate.scrollTargets && typeof candidate.scrollTargets === 'object'
      ? { scrollTargets: { ...candidate.scrollTargets } }
      : null),
    ...(candidate.returnRoutes && typeof candidate.returnRoutes === 'object'
      ? { returnRoutes: { ...candidate.returnRoutes } }
      : null),
    ...(candidate.pageMeta && typeof candidate.pageMeta === 'object'
      ? { pageMeta: { ...candidate.pageMeta } }
      : null),
  };
}

export function createAppRouteHistoryState<TRouteId extends string = string>(
  route: TRouteId,
  fullPath: string,
  extra?: Partial<Omit<AppRouteHistoryState<TRouteId>, '__appRouteState' | 'route' | 'fullPath'>>,
): AppRouteHistoryState<TRouteId> {
  return {
    __appRouteState: 1,
    entryId: extra?.entryId || nextShellHistoryEntryId(),
    route,
    fullPath,
    ...(extra?.scrollTop !== undefined ? { scrollTop: Math.max(0, extra.scrollTop) } : null),
    ...(extra?.scrollTargets ? { scrollTargets: { ...extra.scrollTargets } } : null),
    ...(extra?.returnRoutes ? { returnRoutes: { ...extra.returnRoutes } } : null),
    ...(extra?.pageMeta ? { pageMeta: { ...extra.pageMeta } } : null),
  };
}

export function mergeAppRouteHistoryState<TRouteId extends string = string>(
  base: AppRouteHistoryState<TRouteId> | null,
  route: TRouteId,
  fullPath: string,
  patch?: Partial<Omit<AppRouteHistoryState<TRouteId>, '__appRouteState' | 'route' | 'fullPath'>>,
): AppRouteHistoryState<TRouteId> {
  const prevScrollTargets = base?.scrollTargets ?? {};
  const nextScrollTargets = patch?.scrollTargets
    ? { ...prevScrollTargets, ...patch.scrollTargets }
    : base?.scrollTargets;
  const prevPageMeta = base?.pageMeta ?? {};
  const nextPageMeta = patch?.pageMeta
    ? { ...prevPageMeta, ...patch.pageMeta }
    : base?.pageMeta;
  const nextReturnRoutes = patch?.returnRoutes
    ? { ...(base?.returnRoutes ?? {}), ...patch.returnRoutes }
    : base?.returnRoutes;

  return createAppRouteHistoryState(route, fullPath, {
    entryId: patch?.entryId ?? base?.entryId,
    scrollTop: patch?.scrollTop ?? base?.scrollTop,
    scrollTargets: nextScrollTargets,
    returnRoutes: nextReturnRoutes,
    pageMeta: nextPageMeta,
  });
}

let shellBasePath = '';

export function setShellBasePath(basePath: string | null | undefined): void {
  const raw = (basePath ?? '').trim().replace(/\/+$/, '');
  shellBasePath = raw && raw !== '/' ? (raw.startsWith('/') ? raw : `/${raw}`) : '';
}

export function getShellBasePath(): string {
  return shellBasePath;
}

export function normalizeShellPath(pathname: string): string {
  let path = pathname || '/';
  if (shellBasePath && (path === shellBasePath || path.startsWith(`${shellBasePath}/`))) {
    path = path.slice(shellBasePath.length) || '/';
  }
  const clean = path.replace(/\/+$/, '');
  return clean || '/';
}

export function normalizeSafeRelativeUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed)) {
    return null;
  }
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return null;
  }
  try {
    const parsed = new URL(trimmed, 'https://shell.local');
    if (parsed.origin !== 'https://shell.local') {
      return null;
    }
    if (parsed.pathname.startsWith('//')) {
      return null;
    }
    const cleanPath = normalizeShellPath(parsed.pathname);
    return `${cleanPath}${parsed.search}`;
  } catch {
    return null;
  }
}

export function resolveShellPostLoginPath(
  pathname: string,
  search: string,
  fallbackPath: string,
): string {
  const cleanPath = normalizeShellPath(pathname);
  if (cleanPath === '/login') {
    const rawReturnTo = new URLSearchParams(search).get('returnTo');
    if (rawReturnTo) {
      const sanitized = sanitizeClientReturnTo(rawReturnTo);
      const parsed = new URL(sanitized, 'http://localhost.invalid');
      const targetClean = normalizeShellPath(parsed.pathname);
      if (
        targetClean !== '/login' &&
        targetClean !== '/status' &&
        (sanitized !== '/' || rawReturnTo.trim() === '/')
      ) {
        return sanitized;
      }
    }
    return fallbackPath;
  }
  if (cleanPath === '/status') {
    return fallbackPath;
  }
  const params = new URLSearchParams(search);
  params.delete('auth_error');
  const errParam = params.get('error')?.trim().toLowerCase();
  if (errParam === 'not_in_allowlist' || errParam === 'login_not_allowed') {
    params.delete('error');
  }
  const qs = params.toString();
  return sanitizeClientReturnTo(`${cleanPath}${qs ? `?${qs}` : ''}`);
}

export function canonicalizeShellSearchParams(
  paramsInput: URLSearchParams | string,
  allowedKeys?: ReadonlySet<string>,
): URLSearchParams {
  const source = typeof paramsInput === 'string' ? new URLSearchParams(paramsInput) : paramsInput;
  const entries: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const [k, rawVal] of source.entries()) {
    if (allowedKeys && !allowedKeys.has(k)) {
      continue;
    }
    const val = rawVal.trim();
    if (!val) {
      continue;
    }
    if (seen.has(k)) {
      const idx = entries.findIndex(([ek]) => ek === k);
      if (idx >= 0) {
        entries[idx] = [k, val];
      }
      continue;
    }
    seen.add(k);
    entries.push([k, val]);
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  const out = new URLSearchParams();
  for (const [k, v] of entries) {
    out.set(k, v);
  }
  return out;
}

export function buildCanonicalShellRouteUrl(
  pathname: string,
  paramsInput?: URLSearchParams | string | Record<string, string | null | undefined>,
  allowedKeys?: ReadonlySet<string>,
): string {
  const cleanPath = normalizeShellPath(pathname);
  if (!paramsInput) {
    return cleanPath;
  }
  let params: URLSearchParams;
  if (typeof paramsInput === 'string') {
    params = new URLSearchParams(paramsInput);
  } else if (paramsInput instanceof URLSearchParams) {
    params = paramsInput;
  } else {
    params = new URLSearchParams();
    for (const [key, val] of Object.entries(paramsInput)) {
      if (typeof val === 'string' && val.trim()) {
        params.set(key, val.trim());
      }
    }
  }
  const canonical = canonicalizeShellSearchParams(params, allowedKeys);
  const qs = canonical.toString();
  return qs ? `${cleanPath}?${qs}` : cleanPath;
}

export function navigateShellHistory(
  targetUrl: string,
  options?: {
    readonly replace?: boolean;
    readonly state?: unknown;
  },
): boolean {
  const safeUrl = normalizeSafeRelativeUrl(targetUrl);
  if (!safeUrl || typeof window === 'undefined' || !window.history) {
    return false;
  }
  const current = `${normalizeShellPath(window.location?.pathname ?? '/')}${window.location?.search ?? ''}`;
  const historyUrl = shellBasePath ? `${shellBasePath}${safeUrl === '/' ? '/' : safeUrl}` : safeUrl;
  if (options?.replace || current === safeUrl) {
    window.history.replaceState(options?.state ?? null, '', historyUrl);
  } else {
    window.history.pushState(options?.state ?? null, '', historyUrl);
  }
  window.dispatchEvent(new Event(SHELL_NAVIGATE_EVENT));
  return true;
}

export function subscribeShellNavigation(listener: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }
  window.addEventListener('popstate', listener);
  window.addEventListener(SHELL_NAVIGATE_EVENT, listener);
  return () => {
    window.removeEventListener('popstate', listener);
    window.removeEventListener(SHELL_NAVIGATE_EVENT, listener);
  };
}

const VALID_SHELL_FILTER_OPERATORS = new Set<string>([
  'in',
  'not',
  'not_in',
  'contains',
  'not_contains',
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'is_empty',
  'is_not_empty',
  'org_exact',
  'org_self_and_descendants',
  'org_matches_user',
]);

export function encodeShellFilterConditionsParam(
  conditions: readonly ShellFilterConditionLike[],
): string | null {
  const cleaned = conditions
    .filter((c) => c && typeof c.field === 'string' && c.field.trim().length > 0)
    .map((c) => {
      const rawArr = Array.isArray(c.values) ? c.values : [];
      if (c.operator === 'between') {
        const minVal =
          rawArr[0] === undefined || rawArr[0] === null
            ? ''
            : typeof rawArr[0] === 'string'
              ? rawArr[0].trim()
              : String(rawArr[0]).trim();
        const maxVal =
          rawArr[1] === undefined || rawArr[1] === null
            ? ''
            : typeof rawArr[1] === 'string'
              ? rawArr[1].trim()
              : String(rawArr[1]).trim();
        return {
          field: c.field.trim(),
          operator: c.operator,
          values: minVal || maxVal ? [minVal, maxVal] : [],
        };
      }
      return {
        field: c.field.trim(),
        operator: c.operator,
        values: Array.from(
          new Set(
            rawArr
              .map((v) => (typeof v === 'string' ? v.trim() : String(v ?? '').trim()))
              .filter(Boolean),
          ),
        ),
      };
    })
    .filter((c) => c.values.length > 0 || isOrgFilterOperator(c.operator));

  if (cleaned.length === 0) return null;
  cleaned.sort(
    (a, b) => a.field.localeCompare(b.field) || a.operator.localeCompare(b.operator),
  );
  return JSON.stringify(cleaned);
}

export function decodeShellFilterConditionsParam(
  raw: string | null | undefined,
): ShellFilterConditionLike[] {
  if (!raw || typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return [];
    const out: ShellFilterConditionLike[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const candidate = item as {
        field?: unknown;
        operator?: unknown;
        values?: unknown;
      };
      if (typeof candidate.field !== 'string' || !candidate.field.trim()) continue;
      if (
        typeof candidate.operator !== 'string' ||
        !VALID_SHELL_FILTER_OPERATORS.has(candidate.operator)
      ) {
        continue;
      }
      const operator = candidate.operator as FilterOperator;
      const rawVals = Array.isArray(candidate.values) ? candidate.values : [];
      if (operator === 'between') {
        const minVal = typeof rawVals[0] === 'string' ? rawVals[0].trim() : '';
        const maxVal = typeof rawVals[1] === 'string' ? rawVals[1].trim() : '';
        if (!minVal && !maxVal) continue;
        out.push({
          field: candidate.field.trim(),
          operator,
          values: [minVal, maxVal],
        });
        continue;
      }
      const values = Array.from(
        new Set(
          rawVals
            .filter((v): v is string => typeof v === 'string')
            .map((v) => v.trim())
            .filter(Boolean),
        ),
      );
      if (values.length === 0 && !isOrgFilterOperator(operator)) continue;
      out.push({
        field: candidate.field.trim(),
        operator,
        values,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function isValidShellRouteDatePreset(
  raw: string | null | undefined,
): raw is DateRangePresetId {
  return Boolean(raw && (ALL_TIME_DATE_RANGE_PRESETS as readonly string[]).includes(raw));
}

export interface ParsedShellRouteDateRange {
  readonly preset: DateRangePresetId | 'custom';
  readonly range?: DateRangeValue;
}

export function parseShellRouteDateRangeParams(
  params: URLSearchParams,
): ParsedShellRouteDateRange | null {
  const rawPreset = params.get('datePreset')?.trim();
  const rawFrom = params.get('dateFrom')?.trim();
  const rawTo = params.get('dateTo')?.trim();

  if (rawPreset && rawPreset !== 'custom' && isValidShellRouteDatePreset(rawPreset)) {
    return { preset: rawPreset };
  }
  if (rawFrom && rawTo && isValidIsoDate(rawFrom) && isValidIsoDate(rawTo)) {
    return {
      preset: 'custom',
      range: normalizeDateRange({ startDate: rawFrom, endDate: rawTo }),
    };
  }
  return null;
}

export function serializeShellRouteDateRangeParams(dateRange: {
  readonly isCustomized: boolean;
  readonly preset: DateRangePresetId | 'custom';
  readonly range: DateRangeValue;
}): Record<string, string | null> {
  if (!dateRange.isCustomized) {
    return { datePreset: null, dateFrom: null, dateTo: null };
  }
  if (dateRange.preset !== 'custom') {
    return { datePreset: dateRange.preset, dateFrom: null, dateTo: null };
  }
  if (isValidIsoDate(dateRange.range.startDate) && isValidIsoDate(dateRange.range.endDate)) {
    const normalized = normalizeDateRange(dateRange.range);
    return {
      datePreset: 'custom',
      dateFrom: normalized.startDate,
      dateTo: normalized.endDate,
    };
  }
  return { datePreset: null, dateFrom: null, dateTo: null };
}

/**
 * Domain-agnostic declaration of which shared variants a route actively consumes.
 * Omitting `variants` or passing an empty array fails closed (no variants declared).
 */
export interface RouteVariantSchema<TVariantKey extends string = string> {
  readonly variants?: readonly TVariantKey[];
}

/**
 * Generic readonly map from route identifier to its declared shared variants.
 */
export type RouteVariantSchemaMap<
  TRouteId extends string = string,
  TVariantKey extends string = string,
> = Readonly<Partial<Record<TRouteId, RouteVariantSchema<TVariantKey>>>>;

/**
 * Fail-closed check for whether `route` explicitly declares `variant` in `schemas`.
 * Returns `false` for unknown routes, inherited prototype keys, missing/malformed
 * schema entries, or undeclared variants.
 */
export function routeDeclaresVariant<TRouteId extends string, TVariantKey extends string>(
  route: TRouteId,
  variant: TVariantKey,
  schemas: RouteVariantSchemaMap<TRouteId, TVariantKey>,
): boolean {
  if (
    typeof route !== 'string' ||
    route.length === 0 ||
    typeof variant !== 'string' ||
    variant.length === 0 ||
    !schemas ||
    typeof schemas !== 'object' ||
    Array.isArray(schemas)
  ) {
    return false;
  }
  if (!Object.hasOwn(schemas, route)) {
    return false;
  }
  const routeSchema = schemas[route];
  if (
    !routeSchema ||
    typeof routeSchema !== 'object' ||
    Array.isArray(routeSchema) ||
    !Object.hasOwn(routeSchema, 'variants') ||
    !Array.isArray(routeSchema.variants)
  ) {
    return false;
  }
  return routeSchema.variants.includes(variant);
}

export interface ResolveEffectiveRouteVariantParams<
  TRouteId extends string,
  TVariantKey extends string,
  TValue,
> {
  readonly route: TRouteId;
  readonly variant: TVariantKey;
  readonly schemas: RouteVariantSchemaMap<TRouteId, TVariantKey>;
  readonly rememberedValue: TValue;
  readonly defaultValue: TValue;
}

/**
 * Resolves the effective value of a single shared variant for the active `route`.
 *
 * - Returns `rememberedValue` ONLY when `routeDeclaresVariant(route, variant, schemas)` is `true`.
 * - Otherwise returns `defaultValue` without ever mutating `rememberedValue` so the user's
 *   background remembered selection stays intact when navigating through routes that do not
 *   declare `variant`.
 */
export function resolveEffectiveRouteVariant<
  TRouteId extends string,
  TVariantKey extends string,
  TValue,
>(params: ResolveEffectiveRouteVariantParams<TRouteId, TVariantKey, TValue>): TValue {
  return routeDeclaresVariant(params.route, params.variant, params.schemas)
    ? params.rememberedValue
    : params.defaultValue;
}

export interface ResolveEffectiveRouteVariantsParams<
  TRouteId extends string,
  TVariantKey extends string,
  TValues extends object,
> {
  readonly route: TRouteId;
  readonly schemas: RouteVariantSchemaMap<TRouteId, TVariantKey>;
  readonly rememberedValues: Readonly<TValues>;
  readonly defaultValues: Readonly<TValues>;
}

/**
 * Batch-resolves all shared variants for `route`, preserving per-key static typing
 * (`TValues[K]`) and returning a new object without mutating `rememberedValues` or
 * `defaultValues`.
 */
export function resolveEffectiveRouteVariants<
  TRouteId extends string,
  TVariantKey extends string,
  TValues extends object,
>(params: ResolveEffectiveRouteVariantsParams<TRouteId, TVariantKey, TValues>): TValues {
  const resolved: Record<string, unknown> = {};
  const hasRememberedObj = Boolean(
    params.rememberedValues &&
    typeof params.rememberedValues === 'object' &&
    !Array.isArray(params.rememberedValues),
  );
  const defaultObj =
    params.defaultValues &&
    typeof params.defaultValues === 'object' &&
    !Array.isArray(params.defaultValues)
      ? params.defaultValues
      : ({} as Readonly<TValues>);

  for (const key of Object.keys(defaultObj)) {
    const defaultValue = (defaultObj as Record<string, unknown>)[key];
    const hasRememberedKey = hasRememberedObj && Object.hasOwn(params.rememberedValues, key);
    const effectiveValue = hasRememberedKey
      ? resolveEffectiveRouteVariant({
          route: params.route,
          variant: key as TVariantKey,
          schemas: params.schemas,
          rememberedValue: (params.rememberedValues as Record<string, unknown>)[key],
          defaultValue,
        })
      : defaultValue;
    Object.defineProperty(resolved, key, {
      value: effectiveValue,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return resolved as TValues;
}

/**
 * Determines whether route/RLS-scope clamping effects are allowed to clamp the user's
 * remembered value for `variant` on `route`.
 *
 * Returns `false` whenever `!routeDeclaresVariant(route, variant, schemas)` so a route
 * that does not declare `variant` (even with a narrower RLS allowlist) never overwrites
 * the user's background remembered choice.
 */
export function shouldClampRememberedVariant<TRouteId extends string, TVariantKey extends string>(
  route: TRouteId,
  variant: TVariantKey,
  schemas: RouteVariantSchemaMap<TRouteId, TVariantKey>,
): boolean {
  return routeDeclaresVariant(route, variant, schemas);
}
