import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  assertValidApiDomainExtension,
  assertValidBiDomainPlugin,
  assertValidDomainManifest,
  validateApiDomainExtension,
  validateBiDomainPlugin,
  validateDomainManifest,
  type ApiDomainExtension,
  type BiDomainPlugin,
  type DomainManifestSpec,
} from '../src/index.ts';

function createValidManifest(overrides: Partial<DomainManifestSpec> = {}): DomainManifestSpec {
  return {
    domainId: 'acme-ops',
    status: 'calibrated',
    spiVersion: '1.0',
    displayName: {
      zh: 'Acme 运营指标',
      en: 'Acme Operations Metrics',
    },
    defaultRoute: 'overview',
    slices: ['monthly_summary', 'daily_detail', 'work_board'],
    ...overrides,
  };
}

function createValidPlugin(overrides: Partial<BiDomainPlugin> = {}): BiDomainPlugin {
  return {
    domainId: 'acme-ops',
    storagePrefix: 'acme_ops_bi',
    brand: {
      name: 'Acme Ops BI',
      shortName: 'AOB',
      defaultLocale: 'zh',
      disclaimer: {
        zh: '内部运营指标视图（沙盒使用合成数据）。',
        en: 'Internal operations metrics view (synthetic data in sandbox).',
      },
    },
    navigation: {
      defaultRoute: 'overview',
      items: [
        {
          id: 'overview',
          menuCode: 'overview',
          label: { zh: '总览', en: 'Overview' },
          order: 1,
        },
        {
          id: 'departments',
          menuCode: 'departments',
          label: { zh: '部门视图', en: 'Departments' },
          order: 2,
        },
        {
          id: 'work-items',
          menuCode: 'work-items',
          label: { zh: '任务台账', en: 'Work Items' },
          order: 3,
        },
      ],
    },
    search: {
      fieldAliases: {
        部门: 'attribution_dept',
        分类: 'category',
        状态: 'status',
      },
    },
    i18n: {
      formatEnumLabel: (_group, code, locale) => `${locale}:${code}`,
    },
    sampleSummary: [
      {
        id: 'tables',
        label: { zh: '数据源表数', en: 'Source Tables' },
        value: '4',
        tone: 'neutral',
      },
      {
        id: 'active_rows',
        label: { zh: '有效记录', en: 'Active Records' },
        value: '128',
        tone: 'positive',
      },
      {
        id: 'excluded',
        label: { zh: '归档排除', en: 'Archived Excluded' },
        value: '6',
        tone: 'warning',
      },
    ],
    getPageTitle: ({ locale, routeId }) =>
      locale === 'zh' ? `Acme 运营 - ${routeId}` : `Acme Ops - ${routeId}`,
    ...overrides,
  };
}

function createValidApiExtension(
  overrides: Partial<ApiDomainExtension> = {},
): ApiDomainExtension {
  return {
    domainId: 'acme-ops',
    slices: [
      {
        name: 'monthly_summary',
        lakeArtifact: 'ads/monthly_summary.json',
        wave: 1,
        layer: 'layer1_summary',
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_agg_cube',
        targetKind: 'summary_cube',
        orderBy: ['biz_month', 'attribution_dept'],
      },
      {
        name: 'daily_detail',
        lakeArtifact: 'dwd/active_rows.json',
        wave: 2,
        layer: 'layer2_row',
        cerbosResource: 'ledger_row',
        cerbosAction: 'view_detail',
        targetKind: 'ledger_row',
        orderBy: ['biz_date DESC'],
        maxRowsHardLimit: 50000,
      },
      {
        name: 'work_board',
        lakeArtifact: 'ads/work_board.json',
        wave: 1,
        layer: 'layer1_summary',
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_project_board',
        targetKind: 'work_board_row',
        orderBy: ['work_id'],
      },
    ],
    columnWhitelists: {
      summary_cube: {
        attribution_dept: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
        biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
        is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
      },
      ledger_row: {
        owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
        biz_date: { col: 'biz_date', duckdbType: 'DATE' },
        metric_value: { col: 'metric_value', duckdbType: 'DOUBLE' },
        is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
      },
      work_board_row: {
        owner_dept: { col: 'dept_name', duckdbType: 'VARCHAR' },
        work_id: { col: 'work_id', duckdbType: 'VARCHAR' },
        is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
      },
    },
    drilldownConfig: {
      lakeGlob: 'dwd/active_rows.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'biz_date DESC',
    },
    cerbos: {
      domainId: 'acme-ops',
      defaultMenus: ['overview', 'departments', 'work-items'],
      policies: [
        {
          id: 'acme-ops.ledger_row',
          kind: 'resource',
          resource: 'ledger_row',
          version: 'default',
          layer: 'layer2_row',
          rules: [
            {
              id: 'allow-active-user',
              actions: ['view_detail'],
              effect: 'EFFECT_ALLOW',
              roles: ['platform_user'],
              condition: {
                kind: 'principal_attr_eq',
                attr: 'status',
                value: 'active',
              },
            },
          ],
        },
      ],
    },
    enrichPrincipal: (principal) => principal,
    mcpTools: [
      {
        name: 'query_ops_summary',
        description: 'Read monthly department summary metrics',
        readOnly: true,
        sliceName: 'monthly_summary',
        cerbosAction: 'view_agg_cube',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1 },
          },
        },
        execute: (_args, ctx) => ({
          dataVersion: ctx.dataVersion,
          rows: ctx.readSliceRows('monthly_summary'),
        }),
      },
      {
        name: 'list_ops_details',
        description: 'List row-level operational records',
        readOnly: true,
        sliceName: 'daily_detail',
        targetKind: 'ledger_row',
        cerbosAction: 'view_detail',
      },
    ],
    ...overrides,
  };
}

describe('DomainManifestSpec SPI validator', () => {
  test('accepts compliant manifest and asserts cleanly', () => {
    const manifest = createValidManifest();
    const res = validateDomainManifest(manifest);
    assert.equal(res.ok, true);
    assert.deepEqual(res.issues, []);
    assert.equal(assertValidDomainManifest(manifest).domainId, 'acme-ops');
  });

  test('rejects invalid domainId, duplicate slices, and empty bilingual names', () => {
    const res = validateDomainManifest({
      domainId: 'Bad_Domain!',
      displayName: { zh: '', en: '   ' },
      defaultRoute: '',
      slices: ['summary_cube', 'summary_cube', 'bad-slice-id'],
    });
    assert.equal(res.ok, false);
    const codes = new Set(res.issues.map((i) => i.code));
    assert.equal(codes.has('MANIFEST_INVALID_DOMAIN_ID'), true);
    assert.equal(codes.has('MANIFEST_MISSING_ZH'), true);
    assert.equal(codes.has('MANIFEST_MISSING_EN'), true);
    assert.equal(codes.has('MANIFEST_INVALID_DEFAULT_ROUTE'), true);
    assert.equal(codes.has('MANIFEST_DUPLICATE_SLICE'), true);
    assert.equal(codes.has('MANIFEST_INVALID_SLICE_ID'), true);
    assert.throws(() => assertValidDomainManifest({}), /MANIFEST_INVALID_DOMAIN_ID/);
  });
});

describe('BiDomainPlugin SPI validator', () => {
  test('accepts compliant plugin matching manifest', () => {
    const manifest = createValidManifest();
    const plugin = createValidPlugin();
    const res = validateBiDomainPlugin(plugin, manifest);
    assert.equal(res.ok, true);
    assert.deepEqual(res.issues, []);
    assert.equal(assertValidBiDomainPlugin(plugin, manifest).domainId, 'acme-ops');
  });

  test('rejects defaultRoute not present in navigation.items and manifest mismatches', () => {
    const manifest = createValidManifest({ domainId: 'other-domain', defaultRoute: 'overview' });
    const plugin = createValidPlugin({
      navigation: {
        defaultRoute: 'missing-route',
        items: [
          {
            id: 'overview',
            menuCode: 'overview',
            label: { zh: '总览', en: 'Overview' },
            order: 1,
          },
        ],
      },
    });
    const res = validateBiDomainPlugin(plugin, manifest);
    assert.equal(res.ok, false);
    const codes = new Set(res.issues.map((i) => i.code));
    assert.equal(codes.has('PLUGIN_DEFAULT_ROUTE_NOT_FOUND'), true);
    assert.equal(codes.has('PLUGIN_MANIFEST_DOMAIN_MISMATCH'), true);
    assert.equal(codes.has('PLUGIN_MANIFEST_ROUTE_MISMATCH'), true);
  });

  test('rejects broken getPageTitle and i18n.formatEnumLabel probes', () => {
    const plugin = createValidPlugin({
      i18n: {
        formatEnumLabel: (() => 123) as unknown as NonNullable<
          BiDomainPlugin['i18n']
        >['formatEnumLabel'],
      },
      getPageTitle: () => '   ',
    });
    const res = validateBiDomainPlugin(plugin);
    assert.equal(res.ok, false);
    const codes = new Set(res.issues.map((i) => i.code));
    assert.equal(codes.has('PLUGIN_FORMAT_ENUM_LABEL_RETURN_TYPE'), true);
    assert.equal(codes.has('PLUGIN_GET_PAGE_TITLE_EMPTY'), true);
  });
});

describe('ApiDomainExtension SPI validator', () => {
  test('accepts compliant multi-slice ApiDomainExtension with Cerbos and readOnly MCP tools', () => {
    const manifest = createValidManifest();
    const ext = createValidApiExtension();
    const res = validateApiDomainExtension(ext, manifest);
    assert.equal(res.ok, true);
    assert.deepEqual(res.issues, []);
    assert.equal(assertValidApiDomainExtension(ext, manifest).domainId, 'acme-ops');
  });

  test('fails closed on mcpTools readOnly=false, missing, getter, and inherited prototype property', () => {
    const protoTool = { readOnly: true };
    const inheritedTool = Object.create(protoTool) as Record<string, unknown>;
    inheritedTool.name = 'inherited_tool';
    inheritedTool.description = 'Inherits readOnly from prototype';

    const getterTool: Record<string, unknown> = {
      name: 'getter_tool',
      description: 'Defines readOnly via getter',
    };
    Object.defineProperty(getterTool, 'readOnly', {
      enumerable: true,
      get() {
        return true;
      },
    });

    const falseTool = {
      name: 'false_tool',
      description: 'Sets readOnly to false',
      readOnly: false,
    };

    const missingTool = {
      name: 'missing_tool',
      description: 'Omits readOnly',
    };

    for (const [label, badTool] of [
      ['false', falseTool],
      ['missing', missingTool],
      ['getter', getterTool],
      ['inherited', inheritedTool],
    ] as const) {
      const ext = createValidApiExtension({
        mcpTools: [badTool as unknown as NonNullable<ApiDomainExtension['mcpTools']>[number]],
      });
      const res = validateApiDomainExtension(ext);
      assert.equal(res.ok, false, `expected ${label} readOnly tool to be rejected`);
      assert.equal(
        res.issues.some((i) => i.code === 'MCP_TOOL_READONLY_REQUIRED'),
        true,
        `expected MCP_TOOL_READONLY_REQUIRED for ${label}`,
      );
    }
  });

  test('rejects unknown targetKind, invalid searchDocColumn, and manifest slice mismatch', () => {
    const manifest = createValidManifest({
      slices: ['monthly_summary', 'daily_detail', 'work_board', 'declared_missing_slice'],
    });
    const base = createValidApiExtension();
    const baseSlices = base.slices ?? [];
    const ext: ApiDomainExtension = {
      ...base,
      slices: [
        ...baseSlices.slice(0, 2),
        {
          ...baseSlices[2]!,
          targetKind: 'toString',
        },
        {
          name: 'undeclared_extra_slice',
          lakeArtifact: 'ads/extra.json',
          wave: 1,
          cerbosResource: 'bi_dashboard',
          cerbosAction: 'view_agg_cube',
          targetKind: 'unknown_kind',
          orderBy: ['id'],
        },
      ],
      drilldownConfig: {
        lakeGlob: 'dwd/active_rows.json',
        searchDocColumn: 'wrong_col' as unknown as '_search_doc',
        defaultOrderBy: 'biz_date DESC',
      },
      mcpTools: [
        {
          name: 'bad_slice_ref_tool',
          description: 'References unknown slice and unknown targetKind',
          readOnly: true,
          sliceName: 'nonexistent_slice',
          targetKind: 'nonexistent_kind',
        },
      ],
    };

    const res = validateApiDomainExtension(ext, manifest);
    assert.equal(res.ok, false);
    const codes = new Set(res.issues.map((i) => i.code));
    assert.equal(codes.has('API_EXT_UNKNOWN_SLICE_TARGET_KIND'), true);
    assert.equal(codes.has('API_EXT_INVALID_DRILLDOWN_SEARCH_DOC'), true);
    assert.equal(codes.has('API_EXT_MANIFEST_MISSING_SLICE'), true);
    assert.equal(codes.has('API_EXT_UNDECLARED_SLICE'), true);
    assert.equal(codes.has('MCP_TOOL_UNKNOWN_SLICE_NAME'), true);
    assert.equal(codes.has('MCP_TOOL_UNKNOWN_TARGET_KIND'), true);
    assert.throws(() => assertValidApiDomainExtension(ext, manifest), /API_EXT_UNKNOWN_SLICE_TARGET_KIND/);
  });

  test('rejects path traversal in lakeArtifact/lakeGlob and unsafe orderBy SQL clauses', () => {
    const base = createValidApiExtension();
    const baseSlices = base.slices ?? [];
    const ext: ApiDomainExtension = {
      ...base,
      slices: [
        {
          ...baseSlices[0]!,
          lakeArtifact: '../secrets/dump.json',
          orderBy: ['biz_month; DROP TABLE users'],
        },
        {
          ...baseSlices[1]!,
          lakeArtifact: '/abs/path/rows.json',
          orderBy: ['biz_date DESC'],
        },
        baseSlices[2]!,
      ],
      drilldownConfig: {
        lakeGlob: 'dwd\\..\\active.json',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'biz_date DESC, 1=1',
      },
    };

    const res = validateApiDomainExtension(ext);
    assert.equal(res.ok, false);
    const codes = new Set(res.issues.map((i) => i.code));
    assert.equal(codes.has('API_EXT_UNSAFE_SLICE_ARTIFACT'), true);
    assert.equal(codes.has('API_EXT_UNSAFE_SLICE_ORDER_BY'), true);
    assert.equal(codes.has('API_EXT_UNSAFE_DRILLDOWN_LAKE_GLOB'), true);
    assert.equal(codes.has('API_EXT_UNSAFE_DRILLDOWN_ORDER_BY'), true);
  });

  test('validates optional warmup manifest spec and SliceDescriptor warmup fields fail-closed', () => {
    const validManifest = createValidManifest({
      warmup: {
        schemaVersion: 1,
        defaultConcurrency: 4,
        defaultRetryAttempts: 0,
        tiers: [
          {
            slice: 'monthly_summary',
            tier: 1,
            priority: 1,
            artifact: 'ads/monthly_summary.parquet',
            edgeCacheable: true,
            formats: ['parquet', 'json'],
          },
          {
            slice: 'work_board',
            tier: 2,
            priority: 1,
            artifact: 'ads/work_board.parquet',
            edgeCacheable: true,
            formats: ['parquet'],
          },
          {
            slice: 'daily_detail',
            tier: 3,
            priority: 1,
            artifact: 'dwd/active_rows.parquet',
            edgeCacheable: false,
            formats: ['parquet', 'json'],
          },
        ],
      },
    });
    assert.equal(validateDomainManifest(validManifest).ok, true);
    assert.doesNotThrow(() => assertValidDomainManifest(validManifest));

    const validExt = createValidApiExtension({
      slices: (createValidApiExtension().slices ?? []).map((s, i) => ({
        ...s,
        warmupTier: ((i % 3) + 1) as 1 | 2 | 3,
        warmupPriority: i + 1,
        edgeCacheable: s.layer !== 'layer2_row',
      })),
    });
    assert.equal(validateApiDomainExtension(validExt, validManifest).ok, true);

    const invalidManifest = createValidManifest({
      warmup: {
        schemaVersion: 2 as unknown as 1,
        defaultConcurrency: 0,
        defaultRetryAttempts: -1,
        tiers: [
          {
            slice: 'monthly_summary',
            tier: 4 as unknown as 1,
            priority: 0,
            artifact: '../escape/monthly_summary.parquet',
            edgeCacheable: 'yes' as unknown as boolean,
            formats: ['csv' as unknown as 'parquet'],
          },
          {
            slice: 'monthly_summary',
            tier: 1,
            priority: 1,
          },
          {
            slice: 'undeclared_slice',
            tier: 2,
            priority: 1,
          },
        ],
      },
    });
    const manifestRes = validateDomainManifest(invalidManifest);
    assert.equal(manifestRes.ok, false);
    const manifestCodes = new Set(manifestRes.issues.map((i) => i.code));
    assert.equal(manifestCodes.has('MANIFEST_INVALID_WARMUP_SCHEMA_VERSION'), true);
    assert.equal(manifestCodes.has('MANIFEST_INVALID_WARMUP_CONCURRENCY'), true);
    assert.equal(manifestCodes.has('MANIFEST_INVALID_WARMUP_RETRIES'), true);
    assert.equal(manifestCodes.has('MANIFEST_INVALID_WARMUP_TIER'), true);
    assert.equal(manifestCodes.has('MANIFEST_INVALID_WARMUP_PRIORITY'), true);
    assert.equal(manifestCodes.has('MANIFEST_INVALID_WARMUP_ARTIFACT'), true);
    assert.equal(manifestCodes.has('MANIFEST_INVALID_WARMUP_EDGE_CACHEABLE'), true);
    assert.equal(manifestCodes.has('MANIFEST_INVALID_WARMUP_FORMATS'), true);
    assert.equal(manifestCodes.has('MANIFEST_DUPLICATE_WARMUP_SLICE'), true);
    assert.equal(manifestCodes.has('MANIFEST_UNKNOWN_WARMUP_SLICE'), true);

    const emptyTiersRes = validateDomainManifest(
      createValidManifest({
        warmup: { schemaVersion: 1, tiers: [] },
      }),
    );
    assert.equal(emptyTiersRes.ok, false);
    assert.equal(
      emptyTiersRes.issues.some((i) => i.code === 'MANIFEST_INVALID_WARMUP_TIERS'),
      true,
    );

    const invalidExt = createValidApiExtension({
      slices: (createValidApiExtension().slices ?? []).map((s, idx) =>
        idx === 0
          ? {
              ...s,
              warmupTier: 9 as unknown as 1,
              warmupPriority: 0,
              edgeCacheable: 'true' as unknown as boolean,
            }
          : s,
      ),
    });
    const extRes = validateApiDomainExtension(invalidExt);
    assert.equal(extRes.ok, false);
    const extCodes = new Set(extRes.issues.map((i) => i.code));
    assert.equal(extCodes.has('API_EXT_INVALID_SLICE_WARMUP_TIER'), true);
    assert.equal(extCodes.has('API_EXT_INVALID_SLICE_WARMUP_PRIORITY'), true);
    assert.equal(extCodes.has('API_EXT_INVALID_SLICE_EDGE_CACHEABLE'), true);
  });

  test('validates Starter MCP SPI extensions (tier, dataSourceCatalog, metricCatalog, dashboardProviders, savedViewsProvider, funnelConfigs)', () => {
    const validExt = createValidApiExtension({
      mcpTools: [
        {
          name: 'custom_domain_tool',
          description: 'Domain tool with valid tier',
          readOnly: true,
          tier: 'domain',
          sliceName: 'monthly_summary',
        },
      ],
      dataSourceCatalog: [
        {
          key: 'summary_ds',
          label: { zh: '汇总源', en: 'Summary DS' },
          description: { zh: '月度汇总', en: 'Monthly summary' },
          primaryEntityType: 'summary',
          sliceName: 'monthly_summary',
          targetKind: 'ledger_row',
          fields: [
            { key: 'biz_month', label: { zh: '月份', en: 'Month' }, type: 'date' },
            { key: 'owner_dept_id', label: { zh: '组织', en: 'Org' }, type: 'org_hierarchy' },
          ],
        },
      ],
      metricCatalog: [
        {
          key: 'sample_metric',
          name: { zh: '示例指标', en: 'Sample Metric' },
          description: { zh: '示例公式', en: 'Sample formula' },
          formula: 'COUNT(*)',
          dataSources: ['summary_ds'],
        },
      ],
      dashboardProviders: [
        {
          pageId: 'overview',
          title: { zh: '总览', en: 'Overview' },
          computeSummary: () => ({
            pageId: 'overview',
            title: { zh: '总览', en: 'Overview' },
            dataVersion: 'v1',
            publishedAt: null,
            appliedFilters: {},
            kpis: [],
            breakdowns: [],
          }),
        },
      ],
      savedViewsProvider: { listViews: () => [] },
      funnelConfigs: [
        {
          id: 'sample-funnel',
          name: { zh: '示例漏斗', en: 'Sample Funnel' },
          dataSource: 'summary_ds',
          stageField: 'biz_month',
          stages: ['2026-11', '2026-12'],
          conversionMode: 'cumulative',
          valueAggregation: 'count',
        },
      ],
    });
    assert.equal(validateApiDomainExtension(validExt).ok, true);

    const invalidExt = createValidApiExtension({
      mcpTools: [
        {
          name: 'bad_tier_tool',
          description: 'Invalid tier',
          readOnly: true,
          tier: 'admin' as unknown as 'domain',
        },
      ],
      dataSourceCatalog: [
        {
          key: 'BadKey',
          label: { zh: '', en: 'Bad' },
          description: { zh: 'desc', en: '' },
          primaryEntityType: '',
          sliceName: 'missing_slice',
          targetKind: 'missing_target',
          fields: [],
        },
      ],
      metricCatalog: [
        {
          key: 'BadMetric',
          name: { zh: 'x', en: 'y' },
          description: { zh: 'x', en: 'y' },
          formula: '',
          dataSources: [''],
        },
      ],
      funnelConfigs: [
        {
          id: 'f1',
          name: { zh: 'f', en: 'f' },
          dataSource: 'summary_ds',
          stageField: 'stage',
          stages: ['ONLY_ONE'],
          conversionMode: 'invalid' as unknown as 'cumulative',
        },
      ],
    });
    const res = validateApiDomainExtension(invalidExt);
    assert.equal(res.ok, false);
    const codes = new Set(res.issues.map((i) => i.code));
    assert.equal(codes.has('MCP_TOOL_INVALID_TIER'), true);
    assert.equal(codes.has('API_EXT_INVALID_STARTER_DS_KEY'), true);
    assert.equal(codes.has('API_EXT_UNKNOWN_STARTER_DS_SLICE'), true);
    assert.equal(codes.has('API_EXT_UNKNOWN_STARTER_DS_TARGET_KIND'), true);
    assert.equal(codes.has('API_EXT_INVALID_STARTER_DS_FIELDS'), true);
    assert.equal(codes.has('API_EXT_INVALID_METRIC_FORMULA'), true);
    assert.equal(codes.has('API_EXT_INVALID_FUNNEL_STAGES'), true);
    assert.equal(codes.has('API_EXT_INVALID_FUNNEL_CONVERSION_MODE'), true);

    const badRefExt = createValidApiExtension({
      dataSourceCatalog: [
        {
          key: 'summary_ds',
          label: { zh: '汇总源', en: 'Summary DS' },
          description: { zh: '月度汇总', en: 'Monthly summary' },
          primaryEntityType: 'summary',
          sliceName: 'monthly_summary',
          defaultSort: { field: 'missing_sort_field', direction: 'desc' },
          defaultColumns: ['missing_col'],
          dateField: 'missing_date',
          orgField: 'missing_org',
          fields: [{ key: 'biz_month', label: { zh: '月份', en: 'Month' }, type: 'date' }],
        },
      ],
      metricCatalog: [
        {
          key: 'bad_ref_metric',
          name: { zh: '坏引用', en: 'Bad Ref' },
          description: { zh: 'desc', en: 'desc' },
          formula: 'COUNT(*)',
          dataSources: ['nonexistent_ds'],
        },
      ],
      dashboardProviders: [
        {
          pageId: 'overview',
          title: { zh: '总览', en: 'Overview' },
          requiredDataSources: ['nonexistent_ds'],
          computeSummary: () => ({
            pageId: 'overview',
            title: { zh: '总览', en: 'Overview' },
            dataVersion: 'v1',
            publishedAt: null,
            appliedFilters: {},
            kpis: [],
            breakdowns: [],
          }),
        },
      ],
      funnelConfigs: [
        {
          id: 'bad-ref-funnel',
          name: { zh: '坏漏斗', en: 'Bad Funnel' },
          dataSource: 'nonexistent_ds',
          stageField: 'stage',
          stages: ['A', 'B'],
        },
      ],
    });
    const badRefRes = validateApiDomainExtension(badRefExt);
    assert.equal(badRefRes.ok, false);
    const badRefCodes = new Set(badRefRes.issues.map((i) => i.code));
    assert.equal(badRefCodes.has('API_EXT_UNKNOWN_STARTER_DS_SORT_FIELD'), true);
    assert.equal(badRefCodes.has('API_EXT_UNKNOWN_STARTER_DS_DEFAULT_COLUMN'), true);
    assert.equal(badRefCodes.has('API_EXT_UNKNOWN_STARTER_DS_DATE_FIELD'), true);
    assert.equal(badRefCodes.has('API_EXT_UNKNOWN_STARTER_DS_ORG_FIELD'), true);
    assert.equal(badRefCodes.has('API_EXT_UNKNOWN_METRIC_DATA_SOURCE'), true);
    assert.equal(badRefCodes.has('API_EXT_UNKNOWN_DASHBOARD_DATA_SOURCE'), true);
    assert.equal(badRefCodes.has('API_EXT_UNKNOWN_FUNNEL_DATA_SOURCE'), true);
  });
});
