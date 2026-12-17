import type { ColumnWhitelist, SliceDescriptor } from '@local-bi/contracts';

export const TEMPLATE_SAMPLE_DEPARTMENTS = ['DEPT_NORTH', 'DEPT_SOUTH'] as const;

export const TEMPLATE_SLICES: readonly SliceDescriptor[] = [
  {
    name: 'summary_cube',
    lakeArtifact: 'ads/summary_cube.json',
    wave: 1,
    layer: 'layer1_summary',
    cerbosResource: 'bi_dashboard',
    cerbosAction: 'view_agg_cube',
    targetKind: 'ledger_row',
    orderBy: ['biz_month', 'attribution_dept'],
    warmupTier: 1,
    warmupPriority: 1,
    edgeCacheable: true,
  },
  {
    name: 'row_detail',
    lakeArtifact: 'dwd/active_rows.json',
    wave: 2,
    layer: 'layer2_row',
    cerbosResource: 'ledger_row',
    cerbosAction: 'view_detail',
    targetKind: 'ledger_row',
    orderBy: ['biz_date DESC'],
    maxRowsHardLimit: 1000,
    warmupTier: 3,
    warmupPriority: 1,
    edgeCacheable: false,
  },
];

export const TEMPLATE_WHITELISTS: ColumnWhitelist = {
  ledger_row: {
    org_unit: { col: 'org_unit', duckdbType: 'VARCHAR' },
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    record_id: { col: 'source_id', duckdbType: 'VARCHAR' },
    biz_date: { col: 'biz_date', duckdbType: 'DATE' },
    biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
    category: { col: 'category', duckdbType: 'VARCHAR' },
    status: { col: 'status', duckdbType: 'VARCHAR' },
    metric_value: { col: 'metric_value', duckdbType: 'DOUBLE' },
    owner_name: { col: 'owner_name', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
    _search_doc: { col: '_search_doc', duckdbType: 'VARCHAR' },
  },
};

export {
  TEMPLATE_ORG_HIERARCHY_NODES,
  TEMPLATE_PERMISSIONS_CATALOG,
  TEMPLATE_PERMISSION_DATA_SOURCES,
  TEMPLATE_PERMISSION_DEPARTMENTS,
  TEMPLATE_PERMISSION_PAGES,
  TEMPLATE_PERMISSION_USER_ATTRIBUTES,
  TEMPLATE_PERMISSION_VARIABLES,
} from './permissions.ts';
