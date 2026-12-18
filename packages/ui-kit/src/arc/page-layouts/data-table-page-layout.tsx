"use client";

import type { ReactNode } from "react";
import {
  FilterToolbar,
  type FilterChip,
  type FilterToolbarProps,
} from "../filter-toolbar/filter-toolbar.tsx";
import {
  SortableDataTable,
  type DataColumn,
  type SortState,
  type SortableDataTableProps,
} from "../sortable-data-table/sortable-data-table.tsx";
import styles from "./data-table-page-layout.module.css";

export interface DataTablePageLayoutProps<T extends Record<string, unknown>> {
  /** Optional single-line toolbar title (omit when AppShell header already displays the page title). */
  readonly title?: ReactNode;
  /** Optional Ghost NavTabs placed on the left of the toolbar. */
  readonly tabs?: ReactNode;
  /** Optional search control rendered cleanly in the toolbar. */
  readonly search?: ReactNode;
  /** Optional right-aligned toolbar action buttons (Refresh, Export, Create, etc.). */
  readonly actions?: ReactNode;
  /** Active FilterToolbar chips (rendered automatically when filters or addFilter are provided). */
  readonly filters?: FilterChip[];
  readonly onRemoveFilter?: (id: string) => void;
  readonly onClearAllFilters?: () => void;
  readonly addFilter?: FilterToolbarProps["addFilter"];
  readonly filterToolbarLabel?: string;
  readonly filterToolbarExtra?: ReactNode;
  /** Optional status/error banners above the table. */
  readonly banners?: ReactNode;
  /** Rows passed to SortableDataTable. */
  readonly rows: T[];
  /** Column definitions (cells are strictly single-line). */
  readonly columns: DataColumn<T>[];
  readonly rowKey: keyof T | ((row: T) => string);
  readonly caption?: string;
  readonly emptyMessage?: string;
  readonly sort?: SortState | null;
  readonly defaultSort?: SortState | null;
  readonly externalSort?: boolean;
  readonly onSortChange?: (sort: SortState) => void;
  readonly selectable?: boolean;
  readonly selectedKeys?: string[];
  readonly defaultSelectedKeys?: string[];
  readonly onSelectionChange?: (keys: string[]) => void;
  readonly itemName?: { one: string; other: string };
  readonly onRowClick?: SortableDataTableProps<T>["onRowClick"];
  readonly onBeforeEntityNavigate?: () => void;
  readonly tableTestId?: string;
  readonly getRowTestId?: (row: T, index: number) => string;
  /** Optional footer slot (e.g. pagination or summary count). */
  readonly footer?: ReactNode;
  readonly className?: string;
  readonly testId?: string;
}

export function DataTablePageLayout<T extends Record<string, unknown>>({
  title,
  tabs,
  search,
  actions,
  filters,
  onRemoveFilter,
  onClearAllFilters,
  addFilter,
  filterToolbarLabel,
  filterToolbarExtra,
  banners,
  rows,
  columns,
  rowKey,
  caption,
  emptyMessage,
  sort,
  defaultSort,
  externalSort,
  onSortChange,
  selectable,
  selectedKeys,
  defaultSelectedKeys,
  onSelectionChange,
  itemName,
  onRowClick,
  onBeforeEntityNavigate,
  tableTestId,
  getRowTestId,
  footer,
  className,
  testId,
}: DataTablePageLayoutProps<T>) {
  const showToolbar = Boolean(title || tabs || search || actions);
  const showFilters = Boolean(
    (filters && filters.length > 0) || addFilter || filterToolbarExtra,
  );

  return (
    <div
      className={[styles.root, className].filter(Boolean).join(" ")}
      data-layout="data-table"
      data-single-line-cells="true"
      data-testid={testId}
    >
      {showToolbar ? (
        <div className={styles.toolbar} data-testid="data-table-toolbar">
          <div className={styles.toolbarLeft}>
            {title ? <h2 className={styles.toolbarTitle}>{title}</h2> : null}
            {tabs}
          </div>
          {(search || actions) ? (
            <div className={styles.toolbarRight}>
              {search ? <div className={styles.searchSlot}>{search}</div> : null}
              {actions}
            </div>
          ) : null}
        </div>
      ) : null}

      {showFilters ? (
        <div className={styles.filterRow} data-testid="data-table-filter-row">
          <FilterToolbar
            filters={filters ?? []}
            onRemove={onRemoveFilter ?? (() => {})}
            onClearAll={onClearAllFilters}
            addFilter={addFilter}
            label={filterToolbarLabel}
          >
            {filterToolbarExtra}
          </FilterToolbar>
        </div>
      ) : null}

      {banners ? <div className={styles.banners}>{banners}</div> : null}

      <div className={styles.tableContainer}>
        <SortableDataTable
          rows={rows}
          columns={columns}
          rowKey={rowKey}
          caption={caption}
          emptyMessage={emptyMessage}
          sort={sort}
          defaultSort={defaultSort}
          externalSort={externalSort}
          onSortChange={onSortChange}
          selectable={selectable}
          selectedKeys={selectedKeys}
          defaultSelectedKeys={defaultSelectedKeys}
          onSelectionChange={onSelectionChange}
          itemName={itemName}
          onRowClick={onRowClick}
          onBeforeEntityNavigate={onBeforeEntityNavigate}
          tableTestId={tableTestId}
          getRowTestId={getRowTestId}
        />
      </div>

      {footer ? <div className={styles.footer}>{footer}</div> : null}
    </div>
  );
}

export default DataTablePageLayout;
