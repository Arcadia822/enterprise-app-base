import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  createCatalogOrgHierarchyMatcher,
  evaluateResolvedDataSourceExpressions,
  type ApiDomainExtension,
  type ColumnWhitelist,
  type DeviceAuthorizationResponse,
  type DeviceTokenResponse,
  type DomainCerbosPolicyBundle,
  type DomainPermissionsCatalog,
  type McpStarterDashboardProvider,
  type McpStarterDataSourceDescriptor,
  type McpStarterFunnelConfig,
  type McpStarterMetricDescriptor,
  type McpStarterSavedViewsProvider,
  type PermissionsPolicyConfig,
} from '@local-bi/contracts';
import {
  createMcpToolRegistry,
  createPlatformServer,
  InMemoryControlPlaneStore,
  resolveAuthConfigFromEnv,
  STARTER_MCP_TOOL_NAMES,
} from '../src/index.ts';

const TEST_SECRET = 'cbi77-starter-mcp-test-secret-with-at-least-32-bytes';

const GENERIC_WHITELIST: ColumnWhitelist = {
  item_row: {
    owner_dept_id: { col: 'org_node_id', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
  summary_row: {
    owner_dept_id: { col: 'org_node_id', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const GENERIC_CERBOS: DomainCerbosPolicyBundle = {
  domainId: 'generic-starter-bi',
  defaultMenus: ['exec-overview', 'item-list', 'funnel-board'],
  policies: [
    {
      id: 'generic.item_row',
      kind: 'resource',
      resource: 'item_row',
      version: 'default',
      layer: 'layer2_row',
      rules: [
        {
          id: 'allow-admin',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
        {
          id: 'allow-user-org',
          actions: ['view_detail'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: {
            kind: 'all',
            of: [
              { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
              { kind: 'principal_attr_eq', attr: 'allow_detail_drilldown', value: true },
              {
                kind: 'resource_attr_in_principal_list',
                resourceAttr: 'owner_dept_id',
                principalAttr: 'allowed_dept_ids',
              },
            ],
          },
        },
      ],
    },
  ],
};

const GENERIC_PERMISSIONS_CATALOG: DomainPermissionsCatalog = {
  defaultLandingRoute: 'exec-overview',
  pages: [
    {
      id: 'exec-overview',
      group: 'overview',
      label: { zh: '执行总览', en: 'Executive Overview' },
      supportsVariableFilter: true,
      variableKeys: ['org_scope'],
      headerBindings: [
        {
          variableKey: 'org_scope',
          slot: 'primary',
          controlType: 'tree_select',
          paramKey: 'orgUnitId',
          requiredForVisibility: true,
        },
      ],
    },
    {
      id: 'item-list',
      group: 'core',
      label: { zh: '记录台账', en: 'Item Ledger' },
    },
    {
      id: 'funnel-board',
      group: 'analytics',
      label: { zh: '转化漏斗', en: 'Conversion Funnel' },
    },
    {
      id: 'restricted-audit',
      group: 'analytics',
      label: { zh: '受限审计看板', en: 'Restricted Audit' },
    },
  ],
  departmentOptions: [
    {
      key: 'org_north',
      canonicalId: 'org_north',
      label: { zh: '北区', en: 'North' },
      level: 1,
      aliases: ['dept_analytics', 'DEPT_NORTH'],
    },
    {
      key: 'org_north_team_a',
      canonicalId: 'org_north_team_a',
      label: { zh: '北区一组', en: 'North Team A' },
      level: 2,
      parentKey: 'org_north',
    },
    {
      key: 'org_north_team_b',
      canonicalId: 'org_north_team_b',
      label: { zh: '北区二组', en: 'North Team B' },
      level: 2,
      parentKey: 'org_north',
    },
    {
      key: 'org_south',
      canonicalId: 'org_south',
      label: { zh: '南区', en: 'South' },
      level: 1,
      aliases: ['dept_operations', 'DEPT_SOUTH'],
    },
  ],
  variables: [
    {
      key: 'org_scope',
      kind: 'org_hierarchy',
      label: { zh: '组织范围', en: 'Org Scope' },
      supportedOrgModes: ['self_and_descendants', 'ancestors_self_and_descendants'],
      supportedDynamicBindings: ['user.orgSubtree'],
      nodes: [
        {
          key: 'org_north',
          canonicalId: 'org_north',
          label: { zh: '北区', en: 'North' },
          level: 1,
          aliases: ['dept_analytics', 'DEPT_NORTH'],
        },
        {
          key: 'org_north_team_a',
          canonicalId: 'org_north_team_a',
          label: { zh: '北区一组', en: 'North Team A' },
          level: 2,
          parentKey: 'org_north',
        },
        {
          key: 'org_north_team_b',
          canonicalId: 'org_north_team_b',
          label: { zh: '北区二组', en: 'North Team B' },
          level: 2,
          parentKey: 'org_north',
        },
        {
          key: 'org_south',
          canonicalId: 'org_south',
          label: { zh: '南区', en: 'South' },
          level: 1,
          aliases: ['dept_operations', 'DEPT_SOUTH'],
        },
      ],
    },
  ],
  dataSources: [
    {
      key: 'orders',
      label: { zh: '订单明细', en: 'Orders' },
      targetKinds: ['item_row'],
      sliceNames: ['orders_detail'],
      fields: [
        { key: 'org_node_id', label: { zh: '组织', en: 'Org' }, type: 'org_hierarchy' },
        { key: 'stage', label: { zh: '阶段', en: 'Stage' }, type: 'enum' },
      ],
    },
    {
      key: 'sensitive_ledger',
      label: { zh: '敏感台账', en: 'Sensitive Ledger' },
      targetKinds: ['item_row'],
      sliceNames: ['sensitive_detail'],
      fields: [
        { key: 'org_node_id', label: { zh: '组织', en: 'Org' }, type: 'org_hierarchy' },
      ],
    },
  ],
};

const GENERIC_DATA_SOURCES: readonly McpStarterDataSourceDescriptor[] = [
  {
    key: 'orders',
    permissionDataSourceKey: 'orders',
    label: { zh: '订单明细', en: 'Orders' },
    description: { zh: '通用订单记录表', en: 'Generic order detail records' },
    primaryEntityType: 'order',
    sliceName: 'orders_detail',
    targetKind: 'item_row',
    cerbosAction: 'view_detail',
    defaultSort: { field: 'biz_date', direction: 'desc' },
    defaultColumns: ['order_id', 'org_node_id', 'stage', 'region', 'amount', 'margin', 'owner', 'biz_date', 'is_vip'],
    dateField: 'biz_date',
    orgField: 'org_node_id',
    fields: [
      { key: 'order_id', label: { zh: '订单号', en: 'Order ID' }, type: 'string' },
      {
        key: 'org_node_id',
        label: { zh: '归属组织', en: 'Org Node' },
        type: 'org_hierarchy',
        orgPathField: 'org_path',
      },
      {
        key: 'stage',
        label: { zh: '阶段', en: 'Stage' },
        type: 'enum',
        enumOptions: [
          { value: 'LEAD', label: { zh: '线索', en: 'Lead' } },
          { value: 'QUALIFIED', label: { zh: '有效商机', en: 'Qualified' } },
          { value: 'WON', label: { zh: '赢单', en: 'Won' } },
        ],
      },
      { key: 'region', label: { zh: '区域', en: 'Region' }, type: 'enum' },
      { key: 'owner', label: { zh: '负责人', en: 'Owner' }, type: 'user' },
      { key: 'amount', label: { zh: '金额', en: 'Amount' }, type: 'currency', unit: 'USD' },
      { key: 'margin', label: { zh: '毛利', en: 'Margin' }, type: 'number', unit: 'USD' },
      { key: 'biz_date', label: { zh: '业务日期', en: 'Business Date' }, type: 'date' },
      { key: 'biz_month', label: { zh: '业务月份', en: 'Business Month' }, type: 'date' },
      { key: 'is_vip', label: { zh: 'VIP客户', en: 'VIP Customer' }, type: 'boolean' },
    ],
  },
  {
    key: 'sensitive_ledger',
    permissionDataSourceKey: 'sensitive_ledger',
    label: { zh: '敏感台账', en: 'Sensitive Ledger' },
    description: { zh: '仅授权角色可见的敏感财务记录', en: 'Restricted sensitive ledger rows' },
    primaryEntityType: 'sensitive_entry',
    sliceName: 'sensitive_detail',
    targetKind: 'item_row',
    cerbosAction: 'view_detail',
    dateField: 'biz_date',
    orgField: 'org_node_id',
    fields: [
      { key: 'entry_id', label: { zh: '记录ID', en: 'Entry ID' }, type: 'string' },
      { key: 'org_node_id', label: { zh: '归属组织', en: 'Org Node' }, type: 'org_hierarchy' },
      { key: 'secret_amount', label: { zh: '敏感金额', en: 'Secret Amount' }, type: 'currency', unit: 'USD' },
      { key: 'biz_date', label: { zh: '业务日期', en: 'Business Date' }, type: 'date' },
    ],
  },
];

const GENERIC_METRICS: readonly McpStarterMetricDescriptor[] = [
  {
    key: 'order_gmv',
    name: { zh: '订单总额', en: 'Order GMV' },
    description: { zh: '订单金额合计', en: 'Total order amount' },
    formula: 'SUM(orders.amount)',
    unit: 'USD',
    dataSources: ['orders'],
    dimensions: ['org_node_id', 'stage', 'region', 'biz_month'],
    category: 'sales',
  },
  {
    key: 'sensitive_total',
    name: { zh: '敏感台账总额', en: 'Sensitive Total' },
    description: { zh: '敏感台账金额合计', en: 'Sum of sensitive ledger' },
    formula: 'SUM(sensitive_ledger.secret_amount)',
    unit: 'USD',
    dataSources: ['sensitive_ledger'],
    category: 'restricted',
  },
  {
    key: 'blended_ratio',
    name: { zh: '跨源比率', en: 'Blended Ratio' },
    description: { zh: '需要同时拥有订单与敏感台账权限的复合指标', en: 'Composite metric requiring both orders and sensitive_ledger' },
    formula: 'SUM(sensitive_ledger.secret_amount) / SUM(orders.amount)',
    unit: '%',
    dataSources: ['orders', 'sensitive_ledger'],
    category: 'restricted',
  },
];

const GENERIC_DASHBOARDS: readonly McpStarterDashboardProvider[] = [
  {
    pageId: 'exec-overview',
    title: { zh: '执行总览', en: 'Executive Overview' },
    async computeSummary(params, ctx) {
      const orgFilter = typeof params.orgUnitId === 'string' ? params.orgUnitId.trim() : '';
      const ordersRes = await ctx.readAuthorizedDataSourceRows('orders');
      const rows = ordersRes.rows.filter(
        (r) => !orgFilter || orgFilter === 'all' || String(r.org_node_id) === orgFilter,
      );
      const totalAmount = rows.reduce((s, r) => s + Number(r.amount ?? 0), 0);
      const totalMargin = rows.reduce((s, r) => s + (Object.hasOwn(r, 'margin') ? Number(r.margin ?? 0) : 0), 0);
      const hasMarginProp = rows.some((r) => Object.hasOwn(r, 'margin'));
      const byRegion = new Map<string, number>();
      for (const r of rows) {
        const reg = String(r.region ?? 'unknown');
        byRegion.set(reg, (byRegion.get(reg) ?? 0) + Number(r.amount ?? 0));
      }
      return {
        pageId: 'exec-overview',
        title: { zh: '执行总览', en: 'Executive Overview' },
        dataVersion: ctx.dataVersion,
        publishedAt: ctx.publishedAt,
        appliedFilters: orgFilter ? { orgUnitId: orgFilter } : {},
        kpis: [
          { key: 'order_count', label: { zh: '订单数', en: 'Orders' }, value: rows.length, unit: 'count' },
          { key: 'total_amount', label: { zh: '总金额', en: 'Total Amount' }, value: Math.round(totalAmount * 100) / 100, unit: 'USD' },
          { key: 'total_margin', label: { zh: '总毛利', en: 'Total Margin' }, value: Math.round(totalMargin * 100) / 100, unit: 'USD' },
          { key: 'margin_prop_present', label: { zh: '毛利字段可见', en: 'Margin Field Present' }, value: hasMarginProp ? 1 : 0, unit: 'flag' },
        ],
        breakdowns: [
          {
            key: 'by_region',
            title: { zh: '按区域汇总', en: 'By Region' },
            dimension: 'region',
            items: Array.from(byRegion.entries()).map(([reg, amt]) => ({
              key: reg,
              label: reg,
              metrics: { amount: amt },
            })),
          },
        ],
      };
    },
  },
  {
    pageId: 'restricted-audit',
    title: { zh: '受限审计看板', en: 'Restricted Audit' },
    async computeSummary(_params, ctx) {
      const sensitive = await ctx.readAuthorizedDataSourceRows('sensitive_ledger');
      return {
        pageId: 'restricted-audit',
        title: { zh: '受限审计看板', en: 'Restricted Audit' },
        dataVersion: ctx.dataVersion,
        publishedAt: ctx.publishedAt,
        appliedFilters: {},
        kpis: [{ key: 'sensitive_count', label: { zh: '敏感记录数', en: 'Sensitive Count' }, value: sensitive.rows.length }],
        breakdowns: [],
      };
    },
  },
];

const GENERIC_SAVED_VIEWS: McpStarterSavedViewsProvider = {
  listViews() {
    return [
      {
        id: 'view-won-orders',
        name: { zh: '赢单订单视图', en: 'Won Orders View' },
        kind: 'preset',
        pageId: 'item-list',
        dataSource: 'orders',
        columns: ['order_id', 'org_node_id', 'stage', 'amount', 'margin'],
        filters: [{ field: 'stage', operator: 'eq', value: 'WON' }],
        sort: [{ field: 'amount', direction: 'desc' }],
        defaultLimit: 20,
        summaryMetrics: [
          { op: 'count', alias: 'won_count' },
          { op: 'sum', field: 'amount', alias: 'won_amount' },
        ],
      },
      {
        id: 'view-all-orders',
        name: { zh: '全部订单视图', en: 'All Orders View' },
        kind: 'saved',
        pageId: 'item-list',
        dataSource: 'orders',
        columns: ['order_id', 'org_node_id', 'stage', 'amount'],
        defaultLimit: 25,
      },
      {
        id: 'view-restricted-sensitive',
        name: { zh: '受限敏感视图', en: 'Restricted Sensitive View' },
        kind: 'preset',
        pageId: 'restricted-audit',
        dataSource: 'sensitive_ledger',
        columns: ['entry_id', 'org_node_id', 'secret_amount'],
      },
    ];
  },
};

const GENERIC_FUNNELS: readonly McpStarterFunnelConfig[] = [
  {
    id: 'order-funnel',
    name: { zh: '订单转化漏斗', en: 'Order Conversion Funnel' },
    pageId: 'funnel-board',
    dataSource: 'orders',
    stageField: 'stage',
    stages: ['LEAD', 'QUALIFIED', 'WON'],
    conversionMode: 'cumulative',
    valueField: 'amount',
    valueAggregation: 'sum',
    entityKeyField: 'order_id',
    defaultSegmentBy: 'region',
  },
];

function createGenericExtension(): ApiDomainExtension {
  return {
    domainId: 'generic-starter-bi',
    slices: [
      {
        name: 'orders_detail',
        lakeArtifact: 'dwd/orders_detail.json',
        wave: 2,
        layer: 'layer2_row',
        cerbosResource: 'item_row',
        cerbosAction: 'view_detail',
        targetKind: 'item_row',
        orderBy: ['biz_date DESC'],
      },
      {
        name: 'sensitive_detail',
        lakeArtifact: 'dwd/sensitive_detail.json',
        wave: 2,
        layer: 'layer2_row',
        cerbosResource: 'item_row',
        cerbosAction: 'view_detail',
        targetKind: 'item_row',
        orderBy: ['biz_date DESC'],
      },
    ],
    columnWhitelists: GENERIC_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'dwd/orders_detail.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'biz_date DESC',
    },
    mcpTools: [
      {
        name: 'ping_domain_tool',
        description: 'Sample domain-tier tool',
        readOnly: true,
        tier: 'domain',
        execute: () => ({ pong: true }),
      },
    ],
    cerbos: GENERIC_CERBOS,
    permissionsCatalog: GENERIC_PERMISSIONS_CATALOG,
    dataSourceCatalog: GENERIC_DATA_SOURCES,
    metricCatalog: GENERIC_METRICS,
    dashboardProviders: GENERIC_DASHBOARDS,
    savedViewsProvider: GENERIC_SAVED_VIEWS,
    funnelConfigs: GENERIC_FUNNELS,
    directoryFixtures: {
      departments: [
        { deptId: 'org_north', parentDeptId: null, name: '北区', ancestorDeptIds: [], externalId: 'org_north' },
        { deptId: 'org_north_team_a', parentDeptId: 'org_north', name: '北区一组', ancestorDeptIds: ['org_north'], externalId: 'org_north_team_a' },
        { deptId: 'org_north_team_b', parentDeptId: 'org_north', name: '北区二组', ancestorDeptIds: ['org_north'], externalId: 'org_north_team_b' },
        { deptId: 'org_south', parentDeptId: null, name: '南区', ancestorDeptIds: [], externalId: 'org_south' },
      ],
      users: [
        {
          userId: 'usr_synth_admin',
          displayName: 'Synthetic Admin',
          primaryDeptId: 'org_north',
          status: 'active',
          externalProvider: 'mock',
          externalSubjectId: 'synth-admin',
          attributes: { roles: ['platform_admin'], isSynthetic: true },
        },
        {
          userId: 'usr_synth_analyst',
          displayName: 'Synthetic Analyst',
          primaryDeptId: 'org_north',
          status: 'active',
          externalProvider: 'mock',
          externalSubjectId: 'synth-analyst',
          attributes: { roles: ['platform_user'], isSynthetic: true },
        },
      ],
    },
    enrichPrincipal(principal) {
      if (principal.roles.includes('platform_admin')) {
        return {
          ...principal,
          attr: {
            ...principal.attr,
            allowed_agg_dept_ids: ['*'],
            allowed_dept_ids: ['*'],
            allow_detail_drilldown: true,
          },
        };
      }
      if (principal.id === 'usr_synth_analyst') {
        return {
          ...principal,
          attr: {
            ...principal.attr,
            allowed_agg_dept_ids: ['org_north', 'org_north_team_a', 'org_north_team_b'],
            allowed_dept_ids: ['org_north', 'org_north_team_a', 'org_north_team_b'],
            allow_detail_drilldown: true,
          },
        };
      }
      return principal;
    },
    filterRowsByDataSourcePermissions(input) {
      if (input.principal.roles.includes('platform_admin')) {
        return input.rows;
      }
      const perm = input.activeDataSourceKey ? input.dataSourcePermissions[input.activeDataSourceKey] : undefined;
      if (!perm || !perm.allowed) return [];
      if (perm.mode === 'all' || perm.allowedValues.includes('*')) return input.rows;
      const orgMatcher = createCatalogOrgHierarchyMatcher(GENERIC_PERMISSIONS_CATALOG);
      if (perm.mode === 'expression' && perm.expressions && perm.expressions.length > 0) {
        return input.rows.filter((row) =>
          evaluateResolvedDataSourceExpressions(
            perm.expressions!,
            (field) => row[field] as string | undefined,
            orgMatcher,
          ),
        );
      }
      return input.rows.filter((row) =>
        orgMatcher([String(row.org_node_id ?? '')], perm.allowedValues, 'org_subtree_of', 'self_and_descendants'),
      );
    },
  };
}

function seedGenericLake(lakeRoot: string, domainId: string, extraRows = 0): void {
  const version = '2026-12-16-001';
  const domainDir = join(lakeRoot, domainId);
  const versionDir = join(domainDir, 'lake', `v=${version}`);
  mkdirSync(join(versionDir, 'dwd'), { recursive: true });
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId,
      activeVersion: version,
      previousVersion: null,
      switchedAt: '2026-12-16T01:00:00.000Z',
      manifestPath: `lake/v=${version}/release-manifest.json`,
      isSynthetic: true,
    }),
  );
  writeFileSync(
    join(versionDir, 'release-manifest.json'),
    JSON.stringify({
      domainId,
      dataVersion: version,
      generatedAt: '2026-12-16T00:55:00.000Z',
      artifacts: [],
    }),
  );

  const orders: Record<string, unknown>[] = [
    {
      order_id: 'ORD-1',
      org_node_id: 'org_north',
      org_path: 'org_north',
      stage: 'LEAD',
      region: 'EAST',
      owner: 'Alice',
      amount: 100,
      margin: 20,
      biz_date: '2026-11-10',
      biz_month: '2026-11',
      is_vip: true,
      is_synthetic: true,
      _secret_note: 'DO-NOT-LEAK-1',
    },
    {
      order_id: 'ORD-2',
      org_node_id: 'org_north_team_a',
      org_path: 'org_north/org_north_team_a',
      stage: 'QUALIFIED',
      region: 'EAST',
      owner: 'Alice',
      amount: 200,
      margin: 50,
      biz_date: '2026-11-20',
      biz_month: '2026-11',
      is_vip: false,
      is_synthetic: true,
      _secret_note: 'DO-NOT-LEAK-2',
    },
    {
      order_id: 'ORD-3',
      org_node_id: 'org_north_team_b',
      org_path: 'org_north/org_north_team_b',
      stage: 'WON',
      region: 'WEST',
      owner: 'Bob',
      amount: 300,
      margin: 90,
      biz_date: '2026-12-05',
      biz_month: '2026-12',
      is_vip: true,
      is_synthetic: true,
      _secret_note: 'DO-NOT-LEAK-3',
    },
    {
      order_id: 'ORD-4',
      org_node_id: 'org_north_team_a',
      org_path: 'org_north/org_north_team_a',
      stage: 'WON',
      region: 'EAST',
      owner: 'Alice',
      amount: 400,
      margin: 120,
      biz_date: '2026-12-12',
      biz_month: '2026-12',
      is_vip: true,
      is_synthetic: true,
      _secret_note: 'DO-NOT-LEAK-4',
    },
    {
      order_id: 'ORD-5',
      org_node_id: 'org_south',
      org_path: 'org_south',
      stage: 'WON',
      region: 'SOUTH',
      owner: 'Carol',
      amount: 900,
      margin: 300,
      biz_date: '2026-12-15',
      biz_month: '2026-12',
      is_vip: false,
      is_synthetic: true,
      _secret_note: 'DO-NOT-LEAK-5',
    },
  ];

  for (let i = 0; i < extraRows; i += 1) {
    orders.push({
      order_id: `ORD-BULK-${String(i + 1).padStart(3, '0')}`,
      org_node_id: 'org_north_team_a',
      org_path: 'org_north/org_north_team_a',
      stage: 'LEAD',
      region: 'EAST',
      owner: 'BulkBot',
      amount: 10,
      margin: 2,
      biz_date: '2026-12-01',
      biz_month: '2026-12',
      is_vip: false,
      is_synthetic: true,
      _secret_note: 'BULK-SECRET',
    });
  }

  writeFileSync(join(versionDir, 'dwd', 'orders_detail.json'), JSON.stringify({ rows: orders }));
  writeFileSync(
    join(versionDir, 'dwd', 'sensitive_detail.json'),
    JSON.stringify({
      rows: [
        { entry_id: 'SEC-1', org_node_id: 'org_north', secret_amount: 9999, biz_date: '2026-12-10', is_synthetic: true },
        { entry_id: 'SEC-2', org_node_id: 'org_south', secret_amount: 8888, biz_date: '2026-12-12', is_synthetic: true },
      ],
    }),
  );
}

function extractCookiePair(setCookieHeaders: readonly string[], name: string): string {
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq) === name) {
      return first;
    }
  }
  throw new Error(`Missing cookie ${name}`);
}

async function loginMockWebUser(baseUrl: string, personaId: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200);
  return extractCookiePair(res.headers.getSetCookie(), 'bi_sid');
}

async function issueMcpTokens(baseUrl: string, cookie: string): Promise<DeviceTokenResponse> {
  const codeRes = await fetch(`${baseUrl}/api/auth/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read offline_access' }),
  });
  assert.equal(codeRes.status, 200);
  const authz = (await codeRes.json()) as DeviceAuthorizationResponse;

  const approveRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
    body: JSON.stringify({ user_code: authz.user_code, decision: 'approve' }),
  });
  assert.equal(approveRes.status, 200);

  const tokenRes = await fetch(`${baseUrl}/api/auth/device/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: authz.device_code,
      client_id: 'bi-mcp-cli',
    }),
  });
  assert.equal(tokenRes.status, 200);
  return (await tokenRes.json()) as DeviceTokenResponse;
}

async function mcpRpcCall(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{
  readonly httpStatus: number;
  readonly isError: boolean;
  readonly contentText: string;
  readonly structured: Record<string, unknown>;
}> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `call-${name}`,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const body = (await res.json()) as {
    result?: {
      content: Array<{ type: string; text: string }>;
      structuredContent: Record<string, unknown>;
      isError: boolean;
    };
  };
  assert.ok(body.result, `Expected JSON-RPC result for ${name}: ${JSON.stringify(body)}`);
  const text = body.result.content[0]?.text ?? '';
  assert.deepEqual(JSON.parse(text), body.result.structuredContent);
  return {
    httpStatus: res.status,
    isError: body.result.isError,
    contentText: text,
    structured: body.result.structuredContent,
  };
}

async function withGenericServer(
  opts: { readonly extraRows?: number; readonly permissionsConfig?: PermissionsPolicyConfig },
  fn: (ctx: {
    readonly baseUrl: string;
    readonly controlPlaneStore: InMemoryControlPlaneStore;
    readonly adminToken: string;
    readonly analystToken: string;
  }) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi77-starter-mcp-'));
  const ext = createGenericExtension();
  seedGenericLake(lakeRoot, ext.domainId, opts.extraRows ?? 0);
  const clock = { nowMs: 1_765_800_000_000 };
  const controlPlaneStore = new InMemoryControlPlaneStore({ nowMs: () => clock.nowMs });
  if (opts.permissionsConfig) {
    await controlPlaneStore.savePermissionsConfig(
      ext.domainId,
      opts.permissionsConfig,
      'usr_synth_admin',
      'TEST_SEED_PERMS',
    );
  }
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_SESSION_SECRET: TEST_SECRET,
    MCP_MAX_ROWS_PER_CALL: '500',
  });
  if (!opts.permissionsConfig) {
    const nowIso = '2026-12-16T00:00:00.000Z';
    await controlPlaneStore.savePermissionsConfig(
      ext.domainId,
      {
        schemaVersion: 3,
        updatedAt: nowIso,
        updatedBy: 'usr_synth_admin',
        revision: 1,
        roles: [{ id: 'role_analyst', name: 'Analyst', createdAt: nowIso, updatedAt: nowIso }],
        userRoleAssignments: { usr_synth_analyst: ['role_analyst'] },
        loginAllowlist: { mode: 'allowlist', allowedUserIds: ['usr_synth_analyst'], allowedEmails: [], allowedDeptIds: [] },
        rules: [
          {
            id: 'rule-analyst-default',
            name: 'Analyst Default',
            enabled: true,
            scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['role_analyst'] }] },
            pageConfigs: { 'exec-overview': {}, 'item-list': {}, 'funnel-board': {} },
            dataSourcePolicies: {
              orders: { enabled: true, actions: ['read'], recordScope: { kind: 'all' } },
              sensitive_ledger: { enabled: false, actions: [], recordScope: { kind: 'all' } },
            },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        pagePolicies: { defaultPolicy: { allowedPages: [], variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] } } },
        dataSourcePolicies: { defaultRules: {} },
      },
      'usr_synth_admin',
      'TEST_DEFAULT_ALLOWLIST',
    );
  }
  const server = createPlatformServer({
    domainExtension: ext,
    lakeRoot,
    controlPlane: { store: controlPlaneStore },
    auth: { config: authConfig, nowMs: () => clock.nowMs },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
    throw new Error('Expected TCP port');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const adminCookie = await loginMockWebUser(baseUrl, 'synth-admin');
    const adminTokens = await issueMcpTokens(baseUrl, adminCookie);
    const analystCookie = await loginMockWebUser(baseUrl, 'synth-analyst');
    const analystTokens = await issueMcpTokens(baseUrl, analystCookie);
    await fn({
      baseUrl,
      controlPlaneStore,
      adminToken: adminTokens.access_token,
      analystToken: analystTokens.access_token,
    });
  } finally {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

describe('CBI-77: Platform-Generic 10-Tool Starter MCP Layer', () => {
  test('registry rejects domain tool shadowing a Starter tool name and exposes tier metadata', () => {
    const ext = createGenericExtension();
    const registry = createMcpToolRegistry(ext);
    const starterTools = registry.list().filter((t) => t.tier === 'starter');
    const domainTools = registry.list().filter((t) => t.tier === 'domain');
    assert.equal(starterTools.length, 10);
    assert.equal(domainTools.length, 1);
    assert.deepEqual(
      starterTools.map((t) => t.name),
      [...STARTER_MCP_TOOL_NAMES],
    );

    const shadowingExt: ApiDomainExtension = {
      ...ext,
      mcpTools: [
        {
          name: 'query_records',
          description: 'Attempt to hijack starter tool',
          readOnly: true,
        },
      ],
    };
    assert.throws(() => createMcpToolRegistry(shadowingExt), /conflicts with a reserved Starter MCP tool name/);
  });

  test('Layer 1 discovery tools (get_workspace_context, list_data_sources, describe_data_source, list_metrics) return accurate metadata with readOnly annotations', async () => {
    await withGenericServer({}, async ({ baseUrl, adminToken }) => {
      const listRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as {
        result: {
          tools: Array<{
            name: string;
            annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean };
            _meta: { tier: string };
          }>;
        };
      };
      const starterList = listJson.result.tools.filter((t) => t._meta.tier === 'starter');
      assert.equal(starterList.length, 10);
      for (const tool of starterList) {
        assert.equal(tool.annotations.readOnlyHint, true);
        assert.equal(tool.annotations.destructiveHint, false);
        assert.equal(tool.annotations.idempotentHint, true);
      }

      const ctxRes = await mcpRpcCall(baseUrl, adminToken, 'get_workspace_context');
      assert.equal(ctxRes.isError, false);
      const ctxData = ctxRes.structured.data as {
        domainId: string;
        caller: { userId: string; isAdmin: boolean; visibleOrgSubtree: Array<{ key: string }> };
        lakehouse: { activeVersion: string; publishedAt: string };
        authorizedSummary: { pageCount: number; dataSourceCount: number; metricCount: number; viewCount: number };
      };
      assert.equal(ctxData.domainId, 'generic-starter-bi');
      assert.equal(ctxData.caller.userId, 'usr_synth_admin');
      assert.equal(ctxData.caller.isAdmin, true);
      assert.equal(ctxData.lakehouse.activeVersion, '2026-12-16-001');
      assert.equal(ctxData.lakehouse.publishedAt, '2026-12-16T01:00:00.000Z');
      assert.equal(ctxData.authorizedSummary.dataSourceCount, 2);
      assert.equal(ctxData.authorizedSummary.metricCount, 3);
      assert.equal(ctxData.authorizedSummary.viewCount, 3);

      const dsListRes = await mcpRpcCall(baseUrl, adminToken, 'list_data_sources');
      assert.equal(dsListRes.isError, false);
      const dsListData = dsListRes.structured.data as {
        dataSources: Array<{ key: string; rowCount: number }>;
      };
      assert.equal(dsListData.dataSources.find((d) => d.key === 'orders')?.rowCount, 5);
      assert.equal(dsListData.dataSources.find((d) => d.key === 'sensitive_ledger')?.rowCount, 2);

      const descRes = await mcpRpcCall(baseUrl, adminToken, 'describe_data_source', { dataSource: 'orders' });
      assert.equal(descRes.isError, false);
      const descData = descRes.structured.data as {
        fields: Array<{ key: string; type: string; supportedOperators: string[]; enumOptions?: Array<{ value: string }> }>;
      };
      const orgField = descData.fields.find((f) => f.key === 'org_node_id');
      assert.equal(orgField?.type, 'org_hierarchy');
      assert.ok(orgField?.supportedOperators.includes('visitor_org'));
      assert.ok(orgField?.supportedOperators.includes('org_exact'));
      assert.ok(orgField?.supportedOperators.includes('org_subtree'));
      assert.equal(descData.fields.some((f) => f.key === '_secret_note'), false);

      const metricsRes = await mcpRpcCall(baseUrl, adminToken, 'list_metrics');
      assert.equal(metricsRes.isError, false);
      const metricsData = metricsRes.structured.data as { metrics: Array<{ key: string }> };
      assert.deepEqual(
        metricsData.metrics.map((m) => m.key),
        ['order_gmv', 'sensitive_total', 'blended_ratio'],
      );
    });
  });

  test('Layer 2 query_records supports all FilterBar & org_hierarchy operators, column projection, and 200-row hard cap', async () => {
    await withGenericServer({ extraRows: 240 }, async ({ baseUrl, adminToken, analystToken }) => {
      // 1. Over-cap limit (999) is truncated to hard max 200, never leaks _secret_note
      const cappedRes = await mcpRpcCall(baseUrl, adminToken, 'query_records', {
        dataSource: 'orders',
        limit: 999,
      });
      assert.equal(cappedRes.isError, false);
      const cappedData = cappedRes.structured.data as {
        rows: Array<Record<string, unknown>>;
        rowCount: number;
        totalCount: number;
        limit: number;
        limitCapped: boolean;
        truncated: boolean;
      };
      assert.equal(cappedData.totalCount, 245);
      assert.equal(cappedData.limit, 200);
      assert.equal(cappedData.rowCount, 200);
      assert.equal(cappedData.limitCapped, true);
      assert.equal(cappedData.truncated, true);
      assert.equal(Object.hasOwn(cappedData.rows[0]!, '_secret_note'), false);

      // 2. org_exact vs org_subtree on org_hierarchy field (F5 leaf-most semantics: L1 exact never matches L2 child rows)
      const exactRes = await mcpRpcCall(baseUrl, adminToken, 'query_records', {
        dataSource: 'orders',
        filters: [{ field: 'org_node_id', operator: 'org_exact', value: 'org_north' }],
        columns: ['order_id', 'org_node_id'],
      });
      const exactRows = (exactRes.structured.data as { rows: Array<{ order_id: string }> }).rows;
      assert.deepEqual(exactRows.map((r) => r.order_id), ['ORD-1']);

      // F6 regression: reserved JS property aliases, _comparison, and groupBy collision fail closed
      for (const badAlias of ['__proto__', 'constructor', 'prototype', '_comparison', 'region']) {
        const badAliasRes = await mcpRpcCall(baseUrl, adminToken, 'aggregate_table', {
          dataSource: 'orders',
          groupBy: ['region'],
          metrics: [{ op: 'sum', field: 'amount', alias: badAlias }],
        });
        assert.equal(badAliasRes.isError, true, `Expected alias "${badAlias}" to be rejected`);
      }

      const subtreeRes = await mcpRpcCall(baseUrl, adminToken, 'query_records', {
        dataSource: 'orders',
        filters: [
          { field: 'org_node_id', operator: 'org_subtree', value: 'org_north' },
          { field: 'amount', operator: 'gte', value: 100 },
        ],
        columns: ['order_id', 'amount'],
        sort: [{ field: 'amount', direction: 'asc' }],
      });
      const subtreeRows = (subtreeRes.structured.data as { rows: Array<{ order_id: string }> }).rows;
      assert.deepEqual(subtreeRows.map((r) => r.order_id), ['ORD-1', 'ORD-2', 'ORD-3', 'ORD-4']);

      // 3. visitor_org / org_matches_user for analyst (dept_analytics -> aliased to org_north)
      const visitorExact = await mcpRpcCall(baseUrl, analystToken, 'query_records', {
        dataSource: 'orders',
        filters: [{ field: 'org_node_id', operator: 'visitor_org', mode: 'exact' }],
        columns: ['order_id'],
      });
      assert.deepEqual(
        (visitorExact.structured.data as { rows: Array<{ order_id: string }> }).rows.map((r) => r.order_id),
        ['ORD-1'],
      );

      const visitorSubtree = await mcpRpcCall(baseUrl, analystToken, 'query_records', {
        dataSource: 'orders',
        filters: [
          { field: 'org_node_id', operator: 'org_matches_user', mode: 'self_and_descendants' },
          { field: 'amount', operator: 'between', values: [150, 350] },
        ],
        columns: ['order_id', 'amount'],
        sort: [{ field: 'amount', direction: 'asc' }],
      });
      assert.deepEqual(
        (visitorSubtree.structured.data as { rows: Array<{ order_id: string }> }).rows.map((r) => r.order_id),
        ['ORD-2', 'ORD-3'],
      );

      // 4. contains, not_in, boolean eq
      const multiFilterRes = await mcpRpcCall(baseUrl, adminToken, 'query_records', {
        dataSource: 'orders',
        filters: [
          { field: 'owner', operator: 'contains', value: 'ali' },
          { field: 'stage', operator: 'not_in', values: ['LEAD'] },
          { field: 'is_vip', operator: 'eq', value: true },
        ],
        columns: ['order_id', 'owner', 'stage'],
      });
      assert.deepEqual(
        (multiFilterRes.structured.data as { rows: Array<{ order_id: string }> }).rows.map((r) => r.order_id),
        ['ORD-4'],
      );
    });
  });

  test('Layer 2 aggregate_table (multi-agg, 2D groupBy, periodComparison) and analyze_funnel (cumulative, independent, segmentBy)', async () => {
    await withGenericServer({}, async ({ baseUrl, adminToken }) => {
      const aggRes = await mcpRpcCall(baseUrl, adminToken, 'aggregate_table', {
        dataSource: 'orders',
        groupBy: ['region'],
        metrics: [
          { op: 'count', alias: 'cnt' },
          { op: 'sum', field: 'amount', alias: 'sum_amt' },
          { op: 'avg', field: 'amount', alias: 'avg_amt' },
          { op: 'min', field: 'amount', alias: 'min_amt' },
          { op: 'max', field: 'amount', alias: 'max_amt' },
          { op: 'count_distinct', field: 'owner', alias: 'distinct_owners' },
        ],
        sort: { field: 'sum_amt', direction: 'desc' },
        topN: 2,
      });
      assert.equal(aggRes.isError, false);
      const aggData = aggRes.structured.data as {
        rows: Array<Record<string, unknown>>;
        totalGroups: number;
        truncated: boolean;
        totals: Record<string, number>;
      };
      assert.equal(aggData.totalGroups, 3);
      assert.equal(aggData.truncated, true);
      assert.equal(aggData.rows.length, 2);
      assert.equal(aggData.rows[0]?.region, 'SOUTH');
      assert.equal(aggData.rows[0]?.sum_amt, 900);
      assert.equal(aggData.rows[1]?.region, 'EAST');
      assert.equal(aggData.rows[1]?.sum_amt, 700);
      assert.equal(aggData.rows[1]?.distinct_owners, 1);
      assert.equal(aggData.totals.sum_amt, 1900);

      // Period comparison: 2026-12 vs 2026-11
      const periodRes = await mcpRpcCall(baseUrl, adminToken, 'aggregate_table', {
        dataSource: 'orders',
        groupBy: ['region'],
        metrics: [{ op: 'sum', field: 'amount', alias: 'gmv' }],
        periodComparison: {
          dateField: 'biz_month',
          basePeriod: { start: '2026-12', end: '2026-12' },
          comparePeriod: { start: '2026-11', end: '2026-11' },
        },
      });
      assert.equal(periodRes.isError, false);
      const periodData = periodRes.structured.data as {
        totals: { gmv: { base: number; compare: number; delta: number; deltaPct: number } };
        rows: Array<{ region: string; _comparison: { gmv: { base: number; compare: number; delta: number } } }>;
      };
      assert.equal(periodData.totals.gmv.base, 1600);
      assert.equal(periodData.totals.gmv.compare, 300);
      assert.equal(periodData.totals.gmv.delta, 1300);
      assert.equal(periodData.totals.gmv.deltaPct, 433.33);
      const eastComp = periodData.rows.find((r) => r.region === 'EAST')?._comparison.gmv;
      assert.equal(eastComp?.base, 400);
      assert.equal(eastComp?.compare, 300);
      assert.equal(eastComp?.delta, 100);

      // Funnel: cumulative with sum + segmentBy via presetId
      const funnelCumRes = await mcpRpcCall(baseUrl, adminToken, 'analyze_funnel', {
        presetId: 'order-funnel',
      });
      assert.equal(funnelCumRes.isError, false);
      const funnelCum = funnelCumRes.structured.data as {
        stages: Array<{ stage: string; count: number; value: number; overallConversionCountPct: number }>;
        segments: Array<{ segment: string; stages: Array<{ stage: string; count: number }> }>;
      };
      assert.deepEqual(
        funnelCum.stages.map((s) => [s.stage, s.count, s.value]),
        [
          ['LEAD', 5, 1900],
          ['QUALIFIED', 4, 1800],
          ['WON', 3, 1600],
        ],
      );
      assert.equal(funnelCum.stages[2]?.overallConversionCountPct, 60);
      assert.equal(funnelCum.segments.length, 3);

      // Funnel: independent mode with avg
      const funnelIndRes = await mcpRpcCall(baseUrl, adminToken, 'analyze_funnel', {
        dataSource: 'orders',
        stageField: 'stage',
        stages: ['LEAD', 'QUALIFIED', 'WON'],
        conversionMode: 'independent',
        valueField: 'amount',
        valueAggregation: 'avg',
      });
      assert.equal(funnelIndRes.isError, false);
      const funnelInd = funnelIndRes.structured.data as {
        stages: Array<{ stage: string; count: number; value: number }>;
      };
      assert.deepEqual(
        funnelInd.stages.map((s) => [s.stage, s.count, s.value]),
        [
          ['LEAD', 1, 100],
          ['QUALIFIED', 1, 200],
          ['WON', 3, 533.33],
        ],
      );
    });
  });

  test('Layer 3 dashboards & views + strict Permissions V3 security matrix (RLS, page authz, fieldPermissions, viewPermissions, invalid fields/ops, Kill Switch)', async () => {
    const nowIso = '2026-12-16T00:00:00.000Z';
    const permsConfig: PermissionsPolicyConfig = {
      schemaVersion: 3,
      updatedAt: nowIso,
      updatedBy: 'usr_synth_admin',
      revision: 1,
      roles: [
        { id: 'role_north_limited', name: 'North Limited', createdAt: nowIso, updatedAt: nowIso },
      ],
      userRoleAssignments: {
        usr_synth_analyst: ['role_north_limited'],
      },
      loginAllowlist: { mode: 'allowlist', allowedUserIds: ['usr_synth_analyst'], allowedEmails: [], allowedDeptIds: [] },
      rules: [
        {
          id: 'rule-north-limited',
          name: 'North Limited Rule',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'role', operator: 'in', values: ['role_north_limited'] }],
          },
          pageConfigs: {
            'exec-overview': {
              variables: {
                org_scope: {
                  mode: 'manual',
                  allowUnfilteredAll: false,
                  manualValues: ['org_north'],
                },
              },
            },
            'item-list': {},
          },
          dataSourcePolicies: {
            orders: {
              enabled: true,
              actions: ['read'],
              recordScope: {
                kind: 'conditions',
                conditionGroup: {
                  combinator: 'and',
                  conditions: [
                    {
                      field: 'org_node_id',
                      operator: 'org_self_and_descendants',
                      valueSource: { kind: 'literal', values: ['org_north'] },
                    },
                  ],
                },
              },
              fieldPermissions: {
                mode: 'custom',
                readableFields: ['order_id', 'org_node_id', 'stage', 'region', 'amount', 'biz_date'],
              },
              viewPermissions: {
                mode: 'custom',
                allowedViewIds: ['view-won-orders'],
              },
            },
            sensitive_ledger: {
              enabled: false,
              actions: [],
              recordScope: { kind: 'all' },
            },
          },
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      pagePolicies: {
        defaultPolicy: {
          allowedPages: [],
          variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] },
        },
      },
      dataSourcePolicies: {
        defaultRules: {},
      },
    };

    await withGenericServer({ permissionsConfig: permsConfig }, async ({ baseUrl, controlPlaneStore, adminToken, analystToken }) => {
      // 1. Unauthorized data source & composite metrics excluded
      const dsList = await mcpRpcCall(baseUrl, analystToken, 'list_data_sources');
      assert.deepEqual(
        (dsList.structured.data as { dataSources: Array<{ key: string }> }).dataSources.map((d) => d.key),
        ['orders'],
      );
      const metricsList = await mcpRpcCall(baseUrl, analystToken, 'list_metrics');
      assert.deepEqual(
        (metricsList.structured.data as { metrics: Array<{ key: string }> }).metrics.map((m) => m.key),
        ['order_gmv'],
      );

      // 2. Direct call on unauthorized data source fails closed
      const deniedDs = await mcpRpcCall(baseUrl, analystToken, 'describe_data_source', {
        dataSource: 'sensitive_ledger',
      });
      assert.equal(deniedDs.isError, true);
      assert.equal(deniedDs.structured.code, 'FORBIDDEN');

      // 3. Column-level fieldPermissions prunes `margin`, `owner`, `is_vip`
      const descOrders = await mcpRpcCall(baseUrl, analystToken, 'describe_data_source', { dataSource: 'orders' });
      const fieldKeys = (descOrders.structured.data as { fields: Array<{ key: string }> }).fields.map((f) => f.key);
      assert.equal(fieldKeys.includes('amount'), true);
      assert.equal(fieldKeys.includes('margin'), false);
      assert.equal(fieldKeys.includes('owner'), false);

      // Requesting unauthorized column `margin` fails closed!
      const badCol = await mcpRpcCall(baseUrl, analystToken, 'query_records', {
        dataSource: 'orders',
        columns: ['order_id', 'margin'],
      });
      assert.equal(badCol.isError, true);
      assert.equal(badCol.structured.code, 'INVALID_FIELD');

      // Malicious field / disallowed operator fail closed!
      const sqlInjectField = await mcpRpcCall(baseUrl, analystToken, 'query_records', {
        dataSource: 'orders',
        filters: [{ field: '1=1; DROP TABLE orders', operator: 'eq', value: 'x' }],
      });
      assert.equal(sqlInjectField.isError, true);
      assert.equal(sqlInjectField.structured.code, 'INVALID_FIELD');

      const badOp = await mcpRpcCall(baseUrl, analystToken, 'query_records', {
        dataSource: 'orders',
        filters: [{ field: 'amount', operator: 'org_subtree', value: 'org_north' }],
      });
      assert.equal(badOp.isError, true);
      assert.equal(badOp.structured.code, 'INVALID_OPERATOR');

      // 4. Cross-org RLS enforced: ORD-5 (org_south) never visible
      const northOrders = await mcpRpcCall(baseUrl, analystToken, 'query_records', { dataSource: 'orders' });
      const visibleIds = (northOrders.structured.data as { rows: Array<{ order_id: string }> }).rows.map((r) => r.order_id);
      assert.equal(visibleIds.includes('ORD-5'), false);
      assert.equal(visibleIds.length, 4);

      // 5. list_views_and_dashboards excludes unauthorized pages & views
      const vdList = await mcpRpcCall(baseUrl, analystToken, 'list_views_and_dashboards');
      const vdData = vdList.structured.data as {
        dashboards: Array<{ pageId: string }>;
        views: Array<{ id: string }>;
      };
      assert.deepEqual(vdData.dashboards.map((d) => d.pageId), ['exec-overview', 'item-list']);
      assert.deepEqual(vdData.views.map((v) => v.id), ['view-won-orders']);

      // 6. Unauthorized dashboard & page-variable escape fail closed
      const deniedDash = await mcpRpcCall(baseUrl, analystToken, 'get_dashboard_summary', {
        pageId: 'restricted-audit',
      });
      assert.equal(deniedDash.isError, true);
      assert.equal(deniedDash.structured.code, 'FORBIDDEN');

      const escapedOrgDash = await mcpRpcCall(baseUrl, analystToken, 'get_dashboard_summary', {
        pageId: 'exec-overview',
        filters: { orgUnitId: 'org_south' },
      });
      assert.equal(escapedOrgDash.isError, true);
      assert.equal(escapedOrgDash.structured.code, 'FORBIDDEN');

      const allowedDash = await mcpRpcCall(baseUrl, analystToken, 'get_dashboard_summary', {
        pageId: 'exec-overview',
        filters: { orgUnitId: 'org_north' },
      });
      assert.equal(allowedDash.isError, false);
      const dashKpis = (allowedDash.structured.data as { kpis: Array<{ key: string; value: number }> }).kpis;
      assert.equal(dashKpis.find((k) => k.key === 'total_amount')?.value, 100);

      // F1 regression: omitting filters (or passing empty string) must STILL enforce pageVariables[pageId] scope!
      // BF1 regression: get_dashboard_summary must project rows to authRes.allowedFields so hidden fieldPermissions columns (margin) are stripped!
      const omittedFilterDash = await mcpRpcCall(baseUrl, analystToken, 'get_dashboard_summary', {
        pageId: 'exec-overview',
      });
      assert.equal(omittedFilterDash.isError, false);
      const omittedKpis = (omittedFilterDash.structured.data as { kpis: Array<{ key: string; value: number }> }).kpis;
      assert.equal(omittedKpis.find((k) => k.key === 'total_amount')?.value, 1000);
      assert.equal(omittedKpis.find((k) => k.key === 'order_count')?.value, 4);
      assert.equal(omittedKpis.find((k) => k.key === 'total_margin')?.value, 0);
      assert.equal(omittedKpis.find((k) => k.key === 'margin_prop_present')?.value, 0);

      // Admin DOES receive margin in exec-overview because admin has all fields
      const adminDash = await mcpRpcCall(baseUrl, adminToken, 'get_dashboard_summary', {
        pageId: 'exec-overview',
      });
      assert.equal(adminDash.isError, false);
      const adminKpis = (adminDash.structured.data as { kpis: Array<{ key: string; value: number }> }).kpis;
      assert.equal(adminKpis.find((k) => k.key === 'margin_prop_present')?.value, 1);
      assert.ok((adminKpis.find((k) => k.key === 'total_margin')?.value ?? 0) > 0);

      const emptyFilterDash = await mcpRpcCall(baseUrl, analystToken, 'get_dashboard_summary', {
        pageId: 'exec-overview',
        filters: { orgUnitId: '' },
      });
      assert.equal(emptyFilterDash.isError, false);
      assert.equal(
        (emptyFilterDash.structured.data as { kpis: Array<{ key: string; value: number }> }).kpis.find(
          (k) => k.key === 'order_count',
        )?.value,
        4,
      );

      // 7. View permissions & snapshot projection (margin stripped even though view declares it)
      const deniedView = await mcpRpcCall(baseUrl, analystToken, 'get_view_snapshot', {
        viewId: 'view-all-orders',
      });
      assert.equal(deniedView.isError, true);
      assert.equal(deniedView.structured.code, 'FORBIDDEN');

      const allowedView = await mcpRpcCall(baseUrl, analystToken, 'get_view_snapshot', {
        viewId: 'view-won-orders',
      });
      assert.equal(allowedView.isError, false);
      const viewData = allowedView.structured.data as {
        columns: string[];
        summary: { totalCount: number; won_amount: number };
        rows: Array<Record<string, unknown>>;
      };
      assert.equal(viewData.columns.includes('margin'), false);
      assert.equal(viewData.summary.totalCount, 2);
      assert.equal(viewData.summary.won_amount, 700);
      assert.equal(Object.hasOwn(viewData.rows[0]!, 'margin'), false);

      // 8. Unauthorized funnel page fails closed
      const deniedFunnel = await mcpRpcCall(baseUrl, analystToken, 'analyze_funnel', {
        presetId: 'order-funnel',
      });
      assert.equal(deniedFunnel.isError, true);
      assert.equal(deniedFunnel.structured.code, 'FORBIDDEN');

      // 9. Audit trail recorded ALLOW & DENY events
      const audits = await controlPlaneStore.listAuditLogs({ limit: 100 });
      const mcpEvents = audits.filter((e) => e.eventAction === 'MCP_TOOL_CALL');
      assert.ok(mcpEvents.some((e) => e.decision === 'ALLOW'));
      assert.ok(mcpEvents.some((e) => e.decision === 'DENY'));

      // 10. Kill Switch immediately blocks Starter tools
      await controlPlaneStore.triggerKillSwitch({
        actorUserId: 'usr_synth_admin',
        reason: 'cbi77-test-kill',
      });
      const ksRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${analystToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'ks-1',
          method: 'tools/call',
          params: { name: 'get_workspace_context', arguments: {} },
        }),
      });
      assert.equal(ksRes.status, 403);
      const ksBody = (await ksRes.json()) as { code: string };
      assert.equal(ksBody.code, 'KILL_SWITCH_ACTIVE');
    });
  });
});
