import type {
  McpStarterDashboardProvider,
  McpStarterDataSourceDescriptor,
  McpStarterFunnelConfig,
  McpStarterMetricDescriptor,
  McpStarterSavedViewsProvider,
  McpStarterViewDefinition,
} from '@local-bi/contracts';

function round2(value: number): number {
  return Number.isFinite(value) ? Math.round((value + Number.EPSILON) * 100) / 100 : 0;
}

function toNum(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function readStr(row: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = row[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

export const TEMPLATE_DATA_SOURCE_CATALOG: readonly McpStarterDataSourceDescriptor[] = [
  {
    key: 'work_items',
    permissionDataSourceKey: 'work_items',
    label: { zh: '工单台账明细', en: 'Work Items Detail' },
    description: {
      zh: '模板域行级工单记录，支持组织树、分类、状态与指标值筛选',
      en: 'Template domain row-level work items with org hierarchy, category, status, and metric values',
    },
    primaryEntityType: 'work_item',
    sliceName: 'row_detail',
    targetKind: 'ledger_row',
    cerbosAction: 'view_detail',
    defaultSort: { field: 'biz_date', direction: 'desc' },
    defaultColumns: [
      'source_id',
      'attribution_dept',
      'category',
      'status',
      'metric_value',
      'owner_name',
      'biz_date',
    ],
    dateField: 'biz_date',
    orgField: 'attribution_dept',
    fields: [
      {
        key: 'source_id',
        aliases: ['record_id'],
        label: { zh: '工单编号', en: 'Record ID' },
        type: 'string',
      },
      {
        key: 'attribution_dept',
        aliases: ['owner_dept_id', 'org_unit', 'dept'],
        label: { zh: '归属组织单元', en: 'Organization Unit' },
        description: { zh: '工单归属组织树节点', en: 'Owning organization hierarchy node' },
        type: 'org_hierarchy',
        orgPathField: 'org_path',
      },
      {
        key: 'category',
        label: { zh: '工单类型', en: 'Category' },
        type: 'enum',
        enumOptions: [
          { value: 'OPS', label: { zh: '运维巡检', en: 'Operations' } },
          { value: 'SUPPORT', label: { zh: '工单支持', en: 'Support' } },
        ],
      },
      {
        key: 'status',
        label: { zh: '工单状态', en: 'Status' },
        type: 'enum',
        enumOptions: [
          { value: 'OPEN', label: { zh: '处理中', en: 'Open' } },
          { value: 'CLOSED', label: { zh: '已完成', en: 'Closed' } },
          { value: 'ARCHIVED', label: { zh: '已归档', en: 'Archived' } },
        ],
      },
      {
        key: 'metric_value',
        label: { zh: '工单指标值', en: 'Metric Value' },
        type: 'number',
        unit: 'points',
      },
      {
        key: 'owner_name',
        aliases: ['assignee_id'],
        label: { zh: '负责人', en: 'Owner' },
        type: 'user',
      },
      {
        key: 'biz_date',
        label: { zh: '业务日期', en: 'Business Date' },
        type: 'date',
      },
      {
        key: 'biz_month',
        label: { zh: '业务月份', en: 'Business Month' },
        type: 'date',
      },
    ],
  },
  {
    key: 'work_summary',
    permissionDataSourceKey: 'work_items',
    label: { zh: '月度工单汇总', en: 'Monthly Work Summary' },
    description: {
      zh: '按月份和组织单元聚合的工单数量与指标总计立方',
      en: 'Monthly and organization-unit aggregated work item counts and metric totals',
    },
    primaryEntityType: 'summary_cube',
    sliceName: 'summary_cube',
    targetKind: 'ledger_row',
    cerbosAction: 'view_agg_cube',
    defaultSort: { field: 'biz_month', direction: 'desc' },
    defaultColumns: ['biz_month', 'attribution_dept', 'record_count', 'metric_total'],
    dateField: 'biz_month',
    orgField: 'attribution_dept',
    fields: [
      { key: 'biz_month', label: { zh: '业务月份', en: 'Business Month' }, type: 'date' },
      {
        key: 'attribution_dept',
        aliases: ['dept', 'org_unit'],
        label: { zh: '归属组织单元', en: 'Organization Unit' },
        type: 'org_hierarchy',
      },
      { key: 'record_count', label: { zh: '工单笔数', en: 'Record Count' }, type: 'number', unit: 'count' },
      { key: 'metric_total', label: { zh: '指标总量', en: 'Metric Total' }, type: 'number', unit: 'points' },
    ],
  },
];

export const TEMPLATE_METRIC_CATALOG: readonly McpStarterMetricDescriptor[] = [
  {
    key: 'work_item_count',
    name: { zh: '工单总数', en: 'Work Item Count' },
    description: { zh: '当前权限范围内可见工单总笔数', en: 'Count of authorized work items' },
    formula: 'COUNT(work_items.source_id)',
    unit: 'count',
    dataSources: ['work_items'],
    dimensions: ['attribution_dept', 'category', 'status', 'biz_month'],
    category: 'operations',
  },
  {
    key: 'work_metric_total',
    name: { zh: '工单指标总计', en: 'Work Metric Total' },
    description: { zh: '可见工单记录的指标值累计', en: 'Sum of metric values across visible work items' },
    formula: 'SUM(work_items.metric_value)',
    unit: 'points',
    dataSources: ['work_items'],
    dimensions: ['attribution_dept', 'category', 'status', 'biz_month'],
    category: 'operations',
  },
  {
    key: 'summary_metric_total',
    name: { zh: '汇总立方指标总量', en: 'Summary Cube Metric Total' },
    description: { zh: '月度汇总立方中的指标总量', en: 'Total metric value from the monthly summary cube' },
    formula: 'SUM(work_summary.metric_total)',
    unit: 'points',
    dataSources: ['work_summary'],
    dimensions: ['attribution_dept', 'biz_month'],
    category: 'summary',
  },
];

export const TEMPLATE_DASHBOARD_PROVIDERS: readonly McpStarterDashboardProvider[] = [
  {
    pageId: 'overview',
    title: { zh: '示例总览', en: 'Starter Overview' },
    description: { zh: '模板域总览 KPI 及组织/月份分布', en: 'Starter template overview KPIs and org/month breakdowns' },
    requiredDataSources: ['work_summary'],
    async computeSummary(params, ctx) {
      const orgFilter = typeof params.orgUnitId === 'string' ? params.orgUnitId.trim() : '';
      const summaryRes = await ctx.readAuthorizedDataSourceRows('work_summary');
      const rows = summaryRes.rows.filter((r) => {
        if (!orgFilter || orgFilter === 'all' || orgFilter === '*') return true;
        return readStr(r, ['attribution_dept', 'dept']) === orgFilter;
      });
      let recordCount = 0;
      let metricTotal = 0;
      const byDept = new Map<string, { recordCount: number; metricTotal: number }>();
      for (const r of rows) {
        const rc = toNum(r.record_count);
        const mt = toNum(r.metric_total);
        recordCount += rc;
        metricTotal = round2(metricTotal + mt);
        const dept = readStr(r, ['attribution_dept', 'dept']) || '(unassigned)';
        const slot = byDept.get(dept) ?? { recordCount: 0, metricTotal: 0 };
        slot.recordCount += rc;
        slot.metricTotal = round2(slot.metricTotal + mt);
        byDept.set(dept, slot);
      }
      return {
        pageId: 'overview',
        title: { zh: '示例总览', en: 'Starter Overview' },
        dataVersion: ctx.dataVersion,
        publishedAt: ctx.publishedAt,
        appliedFilters: orgFilter ? { orgUnitId: orgFilter } : {},
        kpis: [
          { key: 'total_records', label: { zh: '工单总数', en: 'Total Work Items' }, value: recordCount, unit: 'count', tone: 'neutral' },
          { key: 'metric_total', label: { zh: '指标总量', en: 'Metric Total' }, value: metricTotal, unit: 'points', tone: 'positive' },
          { key: 'org_count', label: { zh: '覆盖组织数', en: 'Org Units' }, value: byDept.size, unit: 'count', tone: 'neutral' },
        ],
        breakdowns: [
          {
            key: 'by_org',
            title: { zh: '按组织单元汇总', en: 'By Organization Unit' },
            dimension: 'attribution_dept',
            items: Array.from(byDept.entries())
              .sort(([, a], [, b]) => b.metricTotal - a.metricTotal)
              .map(([dept, stats]) => ({
                key: dept,
                label: dept,
                metrics: { record_count: stats.recordCount, metric_total: stats.metricTotal },
              })),
          },
        ],
      };
    },
  },
  {
    pageId: 'analytics',
    title: { zh: 'DuckDB 查询预览', en: 'Analytics Preview' },
    description: { zh: '按类型与状态统计行级工单指标', en: 'Row-level work item breakdown by category and status' },
    requiredDataSources: ['work_items'],
    async computeSummary(params, ctx) {
      const categoryFilter = typeof params.category === 'string' ? params.category.trim() : '';
      const detailRes = await ctx.readAuthorizedDataSourceRows('work_items');
      const rows = detailRes.rows.filter(
        (r) => !categoryFilter || readStr(r, ['category']) === categoryFilter,
      );
      let metricTotal = 0;
      let openCount = 0;
      let closedCount = 0;
      const byCat = new Map<string, { count: number; metricTotal: number }>();
      for (const r of rows) {
        const mv = toNum(r.metric_value);
        metricTotal = round2(metricTotal + mv);
        const st = readStr(r, ['status']).toUpperCase();
        if (st === 'OPEN') openCount += 1;
        if (st === 'CLOSED') closedCount += 1;
        const cat = readStr(r, ['category']) || '(other)';
        const slot = byCat.get(cat) ?? { count: 0, metricTotal: 0 };
        slot.count += 1;
        slot.metricTotal = round2(slot.metricTotal + mv);
        byCat.set(cat, slot);
      }
      return {
        pageId: 'analytics',
        title: { zh: 'DuckDB 查询预览', en: 'Analytics Preview' },
        dataVersion: ctx.dataVersion,
        publishedAt: ctx.publishedAt,
        appliedFilters: categoryFilter ? { category: categoryFilter } : {},
        kpis: [
          { key: 'visible_items', label: { zh: '可见工单数', en: 'Visible Items' }, value: rows.length, unit: 'count', tone: 'neutral' },
          { key: 'open_items', label: { zh: '处理中', en: 'Open Items' }, value: openCount, unit: 'count', tone: 'warning' },
          { key: 'closed_items', label: { zh: '已完成', en: 'Closed Items' }, value: closedCount, unit: 'count', tone: 'positive' },
          { key: 'metric_total', label: { zh: '指标总量', en: 'Metric Total' }, value: metricTotal, unit: 'points', tone: 'positive' },
        ],
        breakdowns: [
          {
            key: 'by_category',
            title: { zh: '按工单类型分布', en: 'By Category' },
            dimension: 'category',
            items: Array.from(byCat.entries()).map(([cat, s]) => ({
              key: cat,
              label: cat,
              metrics: { count: s.count, metric_total: s.metricTotal },
            })),
          },
        ],
      };
    },
  },
];

const TEMPLATE_PRESET_VIEWS: readonly McpStarterViewDefinition[] = [
  {
    id: 'preset-open-work-items',
    name: { zh: '处理中工单', en: 'Open Work Items' },
    description: { zh: '仅展示处于处理中状态的工单记录', en: 'Active work items currently in OPEN status' },
    kind: 'preset',
    pageId: 'records',
    dataSource: 'work_items',
    columns: ['source_id', 'attribution_dept', 'category', 'status', 'metric_value', 'biz_date'],
    filters: [{ field: 'status', operator: 'eq', value: 'OPEN' }],
    sort: [{ field: 'metric_value', direction: 'desc' }],
    defaultLimit: 50,
    summaryMetrics: [
      { op: 'count', alias: 'open_count' },
      { op: 'sum', field: 'metric_value', alias: 'open_metric_total' },
    ],
  },
  {
    id: 'preset-all-work-items',
    name: { zh: '全部工单台账', en: 'All Work Items' },
    description: { zh: '当前权限范围内全部工单明细视图', en: 'All authorized work item records' },
    kind: 'preset',
    pageId: 'records',
    dataSource: 'work_items',
    columns: ['source_id', 'attribution_dept', 'category', 'status', 'metric_value', 'owner_name', 'biz_date'],
    sort: [{ field: 'biz_date', direction: 'desc' }],
    defaultLimit: 50,
    summaryMetrics: [
      { op: 'count', alias: 'item_count' },
      { op: 'sum', field: 'metric_value', alias: 'metric_total' },
    ],
  },
  {
    id: 'preset-monthly-summary',
    name: { zh: '月度工单汇总视图', en: 'Monthly Summary View' },
    description: { zh: '按月与组织汇总的工单数量与指标', en: 'Monthly work item summary grouped by org unit' },
    kind: 'preset',
    pageId: 'overview',
    dataSource: 'work_summary',
    columns: ['biz_month', 'attribution_dept', 'record_count', 'metric_total'],
    sort: [{ field: 'biz_month', direction: 'desc' }],
    defaultLimit: 50,
    summaryMetrics: [
      { op: 'sum', field: 'record_count', alias: 'total_records' },
      { op: 'sum', field: 'metric_total', alias: 'total_metric' },
    ],
  },
];

export const TEMPLATE_SAVED_VIEWS_PROVIDER: McpStarterSavedViewsProvider = {
  listViews() {
    return TEMPLATE_PRESET_VIEWS;
  },
};

export const TEMPLATE_FUNNEL_CONFIGS: readonly McpStarterFunnelConfig[] = [
  {
    id: 'template-work-item-funnel',
    name: { zh: '工单处理转化漏斗', en: 'Work Item Lifecycle Funnel' },
    description: { zh: '追踪工单从处理中到已完成的转化率', en: 'Track work item progression from OPEN to CLOSED' },
    pageId: 'analytics',
    dataSource: 'work_items',
    stageField: 'status',
    stages: ['OPEN', 'CLOSED'],
    conversionMode: 'cumulative',
    valueField: 'metric_value',
    valueAggregation: 'sum',
    entityKeyField: 'source_id',
    defaultSegmentBy: 'attribution_dept',
  },
];
