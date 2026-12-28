/**
 * Platform-generic table kind, date-range policy, slice role, pagination, and header-slot contracts.
 * Strictly domain-agnostic.
 */

export type TableKind = 'entity' | 'event' | 'record';

export type TableDateRangeDefaultPreset =
  | 'latest_business_day'
  | 'month'
  | 'year'
  | 'all';

export interface TableDateRangePolicy {
  /**
   * Default date range preset applied on initial load.
   * Architectural invariant: whenever `tableKind === 'event' || tableKind === 'record'`,
   * initial load resolves strictly to `'latest_business_day'` (today only — never eager full history).
   */
  readonly defaultPreset: TableDateRangeDefaultPreset;
  /** Physical/logical ISO date column used for date-range pruning (e.g. 'biz_date', 'event_date'). */
  readonly dateColumn?: string;
  /** Maximum local OPFS / DuckDB-WASM calendar day window before falling back to server drilldown (default 90). */
  readonly localWindowDays?: number;
  /** Maximum estimated row count handled locally in DuckDB-WASM before falling back to server drilldown (default 200_000). */
  readonly localMaxRows?: number;
}

export const DEFAULT_LOCAL_WINDOW_DAYS = 90;
export const DEFAULT_LOCAL_MAX_ROWS = 200_000;

export interface TableRegistryPolicyMeta {
  readonly tableKind?: TableKind;
  readonly dateRangePolicy?: TableDateRangePolicy;
}

export type SliceRole =
  | 'summary'
  | 'entity'
  | 'canonical_detail'
  | 'legacy_detail_alias'
  | 'partition';

export type PaginatedQuerySource = 'local_duckdb' | 'server_drilldown';

export type PaginatedQueryFallbackReason =
  | 'window_exceeded'
  | 'row_limit_exceeded'
  | 'slice_not_local';

export interface PaginatedAnalyticsQueryResult<TRow = Record<string, unknown>> {
  readonly rows: readonly TRow[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly source: PaginatedQuerySource;
  readonly fallbackReason?: PaginatedQueryFallbackReason;
  /** Set true when server-side authorization denied access (distinguishes 403 denied from 0 matching rows). */
  readonly denied?: boolean;
  readonly truncated?: boolean;
  readonly latencyMs?: number;
}

/**
 * Header Slot Contract Discipline:
 * - `title_chrome_generic` (`ScreenShellHeader.actions`, `pinnedActions`, `secondaryActions`,
 *   `AppShellHeaderConfig.actions`): reserved strictly for generic non-business chrome controls
 *   (e.g. privacy mask toggle, notification bell, favorite toggle, share/export, panel toggle).
 * - `custom_header_business` (`ScreenShellHeader.below`, `FilterBar.custom`,
 *   `StandardDataTablePageLayout.filterBarCustom`, page custom header bar): owns all business
 *   controls (e.g. cost/currency mode toggles, date range pickers, business dimension filters).
 */
export type HeaderSlotRole = 'title_chrome_generic' | 'custom_header_business';

export const HEADER_SLOT_DISCIPLINE = {
  titleHeaderRightSlot: 'title_chrome_generic',
  customHeaderSlot: 'custom_header_business',
  titleHeaderAllowedActions: [
    'privacy_mask',
    'notifications',
    'favorite',
    'share',
    'export',
    'refresh',
    'panel_toggle',
    'settings',
  ],
  customHeaderBusinessControls: [
    'date_range_picker',
    'cost_mode_toggle',
    'currency_toggle',
    'business_filter',
    'dimension_switch',
    'saved_views',
  ],
} as const;
