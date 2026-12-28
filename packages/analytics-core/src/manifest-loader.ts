import type {
  DatasetManifestResponse,
  SliceManifestItem,
  SlicePartitionManifestItem,
} from '@local-bi/contracts';

export interface PlannedSliceWaves {
  readonly dataVersion: string;
  readonly permHash: string;
  readonly wave1: readonly SliceManifestItem[];
  readonly wave2: readonly SliceManifestItem[];
  readonly deferred: readonly SliceManifestItem[];
}

export interface PlanSliceLoadWavesOptions {
  readonly prioritySliceNames?: readonly string[];
  /** When false, Wave 2 slices are placed in `deferred` for on-demand loading instead of eager background download. Default true. */
  readonly includeWave2?: boolean;
  /** When true (default), slices tagged `deprecatedLegacy: true` are placed in `deferred` unless explicitly requested in `prioritySliceNames`. */
  readonly excludeDeprecatedLegacy?: boolean;
  /** When true (default), slices tagged `lazyLoad: true` are placed in `deferred` unless explicitly requested in `prioritySliceNames`. */
  readonly skipLazySlices?: boolean;
}

export function planSliceLoadWaves(
  manifest: DatasetManifestResponse,
  options?: PlanSliceLoadWavesOptions,
): PlannedSliceWaves {
  const includeWave2 = options?.includeWave2 !== false;
  const excludeDeprecatedLegacy = options?.excludeDeprecatedLegacy !== false;
  const skipLazySlices = options?.skipLazySlices !== false;
  const priorityNames = options?.prioritySliceNames;
  const deferred: SliceManifestItem[] = [];

  const shouldDeferSlice = (slice: SliceManifestItem): boolean => {
    if (excludeDeprecatedLegacy && slice.deprecatedLegacy === true) {
      return true;
    }
    if (skipLazySlices && slice.lazyLoad === true) {
      return true;
    }
    if (!includeWave2 && slice.wave === 2) {
      return true;
    }
    return false;
  };

  if (priorityNames && priorityNames.length > 0) {
    const byName = new Map<string, SliceManifestItem>();
    for (const slice of manifest.slices) {
      if (!byName.has(slice.name)) {
        byName.set(slice.name, slice);
      }
    }

    const wave1: SliceManifestItem[] = [];
    const promoted = new Set<string>();
    for (const name of priorityNames) {
      if (promoted.has(name)) {
        continue;
      }
      const match = byName.get(name);
      if (match) {
        promoted.add(name);
        wave1.push(match);
      }
    }

    if (wave1.length > 0) {
      const wave2Core: SliceManifestItem[] = [];
      const wave2Detail: SliceManifestItem[] = [];
      for (const slice of manifest.slices) {
        if (promoted.has(slice.name)) {
          continue;
        }
        if (shouldDeferSlice(slice)) {
          deferred.push(slice);
          continue;
        }
        if (slice.wave === 1) {
          wave2Core.push(slice);
        } else {
          wave2Detail.push(slice);
        }
      }
      return {
        dataVersion: manifest.dataVersion,
        permHash: manifest.permHash,
        wave1,
        wave2: [...wave2Core, ...wave2Detail],
        deferred,
      };
    }
  }

  const wave1: SliceManifestItem[] = [];
  const wave2: SliceManifestItem[] = [];

  for (const slice of manifest.slices) {
    if (shouldDeferSlice(slice)) {
      deferred.push(slice);
      continue;
    }
    if (slice.wave === 1) {
      wave1.push(slice);
    } else {
      wave2.push(slice);
    }
  }

  return {
    dataVersion: manifest.dataVersion,
    permHash: manifest.permHash,
    wave1,
    wave2,
    deferred,
  };
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Resolves the sorted list of `YYYY-MM` months overlapped by `[startDate, endDate]`.
 * Returns `null` when either bound is missing or invalid (unbounded range).
 */
export function resolveMonthsInDateRange(
  startDate?: string,
  endDate?: string,
): readonly string[] | null {
  if (!startDate || !endDate) return null;
  const sm = ISO_DATE_RE.exec(startDate.trim());
  const em = ISO_DATE_RE.exec(endDate.trim());
  if (!sm || !em) return null;

  let startYear = Number(sm[1]);
  let startMonth = Number(sm[2]);
  let endYear = Number(em[1]);
  let endMonth = Number(em[2]);
  if (
    startMonth < 1 ||
    startMonth > 12 ||
    endMonth < 1 ||
    endMonth > 12
  ) {
    return null;
  }
  if (startYear > endYear || (startYear === endYear && startMonth > endMonth)) {
    [startYear, endYear] = [endYear, startYear];
    [startMonth, endMonth] = [endMonth, startMonth];
  }

  const months: string[] = [];
  let y = startYear;
  let m = startMonth;
  let guard = 0;
  while ((y < endYear || (y === endYear && m <= endMonth)) && guard < 1200) {
    months.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    guard += 1;
  }
  return months;
}

/**
 * Returns true when the manifest declares at least one signed partition for `sliceName`.
 */
export function hasPartitionsForSlice(
  manifest: DatasetManifestResponse,
  sliceName: string,
): boolean {
  const items = manifest.partitions?.items;
  if (!items || items.length === 0) {
    return false;
  }
  return items.some((item) => item.sliceName === sliceName && Boolean(item.url));
}

/**
 * Selects ONLY the monthly partition slice items matching `sliceName` and overlapping
 * `[startDate, endDate]` (for `latestBusinessDay`, strictly the single active month partition).
 */
export function selectDateRangePartitions(
  manifest: DatasetManifestResponse,
  options: {
    readonly sliceName: string;
    readonly startDate?: string;
    readonly endDate?: string;
  },
): readonly SlicePartitionManifestItem[] {
  const items = manifest.partitions?.items;
  if (!items || items.length === 0) {
    return [];
  }
  const matchingSlice = items.filter((item) => item.sliceName === options.sliceName && Boolean(item.url));
  if (matchingSlice.length === 0) {
    return [];
  }
  const months = resolveMonthsInDateRange(options.startDate, options.endDate);
  if (!months) {
    return matchingSlice;
  }
  const monthSet = new Set(months);
  return matchingSlice.filter((item) => monthSet.has(item.month));
}
