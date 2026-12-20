import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  validateApiDomainExtension,
  type ApiDomainExtension,
  type CerbosPrincipal,
  type DomainPermissionsCatalog,
  type EffectiveDataSourcePermission,
  type McpStarterDataSourceDescriptor,
} from '@local-bi/contracts';
import {
  resolveAllowedColumnsForSlice,
  resolveMatchingCatalogDataSources,
} from '../src/index.ts';

function createMemberPrincipal(
  userId = 'usr_member_1',
  roles: CerbosPrincipal['roles'] = ['platform_user'],
): CerbosPrincipal {
  return {
    id: userId,
    roles,
    attr: {
      status: 'active',
      env: 'dev',
      is_synthetic: true,
      primary_dept_id: 'dept_sales',
      dept_ids: ['dept_sales'],
      ancestor_dept_ids: [],
      allowed_dept_ids: ['dept_sales'],
      allowed_agg_dept_ids: ['dept_sales'],
      allowed_menus: [],
      delegated_user_ids: [],
      allowed_project_ids: [],
      allow_detail_drilldown: true,
      perm_version: 1,
      security_epoch: 1,
      custom: {},
    },
  };
}

function makeCustomDsPerm(readableFields: readonly string[]): EffectiveDataSourcePermission {
  return {
    allowed: true,
    mode: 'all',
    allowedValues: [],
    fieldPermissions: {
      mode: 'custom',
      readableFields,
    },
  };
}

function makeAllDsPerm(): EffectiveDataSourcePermission {
  return {
    allowed: true,
    mode: 'all',
    allowedValues: [],
    fieldPermissions: {
      mode: 'all',
      readableFields: [],
    },
  };
}

function makeDeniedDsPerm(): EffectiveDataSourcePermission {
  return {
    allowed: false,
    mode: 'denied',
    allowedValues: [],
    fieldPermissions: {
      mode: 'custom',
      readableFields: [],
    },
  };
}

function createSampleMcpCatalog(): readonly McpStarterDataSourceDescriptor[] {
  return [
    {
      key: 'collections',
      permissionDataSourceKey: 'collections',
      label: { zh: '回款明细', en: 'Collections' },
      description: { zh: '回款流水', en: 'Collections ledger' },
      primaryEntityType: 'collection_record',
      sliceName: 'collections',
      fallbackSliceName: 'latest_day_detail',
      additionalSliceNames: ['entity_drilldown', 'current_month_daily'],
      sliceFieldExclusionMap: {
        dwd_collection_fact: {
          client_name: ['client_name', 'client_short_name'],
          amount: ['amount_cny', 'cash_inflow_cny'],
          contract_no: ['contract_no'],
        },
        dwd_unsafe_fact: {
          contract_no: ['bad;drop_table'],
        },
      },
      targetKind: 'ledger_row',
      fields: [
        { key: 'record_id', aliases: ['doc_no'], label: { zh: '单号', en: 'ID' }, type: 'string' },
        { key: 'contract_no', label: { zh: '合同号', en: 'Contract' }, type: 'string' },
        { key: 'client_name', aliases: ['customer'], label: { zh: '客户', en: 'Client' }, type: 'string' },
        { key: 'amount', label: { zh: '金额', en: 'Amount' }, type: 'number' },
      ],
    },
    {
      key: 'expenses',
      permissionDataSourceKey: 'expenses',
      label: { zh: '费用明细', en: 'Expenses' },
      description: { zh: '费用流水', en: 'Expense ledger' },
      primaryEntityType: 'expense_record',
      sliceName: 'expenses',
      additionalSliceNames: ['entity_drilldown'],
      sliceFieldExclusionMap: {
        dwd_expense_fact: {
          category: ['expense_category_key', 'outflow_bucket'],
          amount: ['Amount_CNY', 'operating_cost_cny'],
        },
      },
      targetKind: 'ledger_row',
      fields: [
        { key: 'record_id', label: { zh: '单号', en: 'ID' }, type: 'string' },
        { key: 'category', label: { zh: '类别', en: 'Category' }, type: 'string' },
        { key: 'amount', label: { zh: '金额', en: 'Amount' }, type: 'number' },
      ],
    },
    {
      key: 'labor_cost',
      permissionDataSourceKey: 'labor_cost',
      label: { zh: '人力成本', en: 'Labor Cost' },
      description: { zh: '人力成本流水', en: 'Labor cost ledger' },
      primaryEntityType: 'labor_record',
      sliceName: 'labor_ledger',
      sliceFieldExclusionMap: {
        dwd_expense_fact: {
          amount: ['amount_cny', 'daily_labor_burn_cny'],
        },
      },
      targetKind: 'ledger_row',
      fields: [
        { key: 'record_id', label: { zh: '单号', en: 'ID' }, type: 'string' },
        { key: 'amount', label: { zh: '金额', en: 'Amount' }, type: 'number' },
      ],
    },
    // Multi-descriptor sharing a single permissionDataSourceKey across two distinct slices
    {
      key: 'work_items',
      permissionDataSourceKey: 'work_items',
      label: { zh: '工单明细', en: 'Work Items' },
      description: { zh: '工单明细表', en: 'Work items detail' },
      primaryEntityType: 'work_item',
      sliceName: 'row_detail',
      targetKind: 'work_item_row',
      fields: [
        { key: 'item_id', label: { zh: '工单ID', en: 'ID' }, type: 'string' },
        { key: 'secret_notes', label: { zh: '内部备注', en: 'Secret Notes' }, type: 'string' },
      ],
    },
    {
      key: 'work_summary',
      permissionDataSourceKey: 'work_items',
      label: { zh: '工单汇总', en: 'Work Summary' },
      description: { zh: '工单汇总视图', en: 'Work items summary' },
      primaryEntityType: 'work_summary',
      sliceName: 'summary_cube',
      targetKind: 'work_item_row',
      fields: [
        { key: 'item_id', label: { zh: '工单ID', en: 'ID' }, type: 'string' },
        { key: 'total_value', label: { zh: '汇总金额', en: 'Total Value' }, type: 'number' },
      ],
    },
  ];
}

function createSamplePermissionsCatalog(): DomainPermissionsCatalog {
  return {
    pages: [],
    departmentOptions: [],
    dataSources: [
      {
        key: 'collections',
        label: { zh: '回款', en: 'Collections' },
        sliceNames: ['collections', 'entity_drilldown', 'dwd_collection_fact'],
        targetKinds: ['ledger_row'],
        fields: [
          { key: 'record_id', label: { zh: '单号', en: 'ID' }, type: 'string' },
          { key: 'contract_no', label: { zh: '合同号', en: 'Contract' }, type: 'string' },
          { key: 'client_name', label: { zh: '客户', en: 'Client' }, type: 'string' },
          { key: 'amount', label: { zh: '金额', en: 'Amount' }, type: 'number' },
          { key: 'catalog_only_note', label: { zh: '备注', en: 'Note' }, type: 'string' },
        ],
      },
      {
        key: 'expenses',
        label: { zh: '费用', en: 'Expenses' },
        sliceNames: ['expenses', 'entity_drilldown', 'dwd_expense_fact'],
        targetKinds: ['ledger_row'],
        fields: [
          { key: 'record_id', label: { zh: '单号', en: 'ID' }, type: 'string' },
          { key: 'category', label: { zh: '类别', en: 'Category' }, type: 'string' },
          { key: 'amount', label: { zh: '金额', en: 'Amount' }, type: 'number' },
        ],
      },
      {
        key: 'labor_cost',
        label: { zh: '人力', en: 'Labor' },
        sliceNames: ['labor_ledger', 'dwd_expense_fact'],
        targetKinds: ['ledger_row'],
        fields: [
          { key: 'record_id', label: { zh: '单号', en: 'ID' }, type: 'string' },
          { key: 'amount', label: { zh: '金额', en: 'Amount' }, type: 'number' },
        ],
      },
      {
        key: 'work_items',
        label: { zh: '工单', en: 'Work Items' },
        sliceNames: ['row_detail', 'summary_cube'],
        targetKinds: ['work_item_row'],
        fields: [
          { key: 'item_id', label: { zh: '工单ID', en: 'ID' }, type: 'string' },
          { key: 'secret_notes', label: { zh: '内部备注', en: 'Secret Notes' }, type: 'string' },
          { key: 'total_value', label: { zh: '汇总金额', en: 'Total Value' }, type: 'number' },
        ],
      },
    ],
  };
}

describe('V3 field permissions hardening: additionalSliceNames, sliceFieldExclusionMap & SPI validation', () => {
  test('additionalSliceNames applies same-schema custom fieldPermissions, aligns V3 RLS matching, supports multi-descriptor keys, and prevents targetKind clobbering', () => {
    const mcpCatalog = createSampleMcpCatalog();
    const catalog = createSamplePermissionsCatalog();
    const dsPerms: Record<string, EffectiveDataSourcePermission> = {
      collections: makeCustomDsPerm(['doc_no', 'client_name']),
      work_items: makeCustomDsPerm(['item_id']),
    };

    const resAdditional = resolveAllowedColumnsForSlice(dsPerms, {
      sliceName: 'current_month_daily',
      catalog,
      dataSourceCatalog: mcpCatalog,
      principal: createMemberPrincipal(),
    });
    assert.equal(resAdditional.restricted, true);
    assert.equal(resAdditional.denied, false);
    assert.deepEqual(
      [...(resAdditional.allowedColumns ?? [])].sort(),
      ['client_name', 'customer', 'doc_no', 'record_id'],
    );
    assert.equal(resAdditional.excludedColumns, null);

    // V3 RLS source matching must also match `current_month_daily` via `additionalSliceNames`
    // (NOT fall through to targetKind and match all ledger_row data sources).
    const rlsMatched = resolveMatchingCatalogDataSources({
      catalog,
      dataSourceCatalog: mcpCatalog,
      sliceName: 'current_month_daily',
      targetKind: 'ledger_row',
      layer: 'layer1_summary',
    });
    assert.deepEqual(
      rlsMatched.map((d) => d.key),
      ['collections'],
    );

    // Multi-descriptor permissionDataSourceKey (`work_items` + `work_summary` -> `summary_cube`)
    const secondarySliceRes = resolveAllowedColumnsForSlice(dsPerms, {
      sliceName: 'summary_cube',
      catalog,
      dataSourceCatalog: mcpCatalog,
      principal: createMemberPrincipal(),
    });
    assert.equal(secondarySliceRes.restricted, true);
    assert.equal(secondarySliceRes.denied, false);
    assert.deepEqual(secondarySliceRes.allowedColumns, ['item_id']);

    // Unrelated slice sharing targetKind must NOT be clobbered by slice-scoped MCP descriptors
    const resUnrelated = resolveAllowedColumnsForSlice(dsPerms, {
      sliceName: 'account_managers_summary',
      targetKind: 'ledger_row',
      catalog,
      dataSourceCatalog: mcpCatalog,
      principal: createMemberPrincipal(),
    });
    assert.deepEqual(resUnrelated, {
      restricted: false,
      denied: false,
      allowedColumns: null,
      excludedColumns: null,
    });
  });

  test('sliceFieldExclusionMap strips omitted columns consistently with or without activeDataSourceKey and fails closed on unsafe SQL denylist identifiers', () => {
    const mcpCatalog = createSampleMcpCatalog();
    const catalog = createSamplePermissionsCatalog();
    const dsPerms: Record<string, EffectiveDataSourcePermission> = {
      // `customer` is an alias for `client_name`, so `client_name` columns remain permitted
      collections: makeCustomDsPerm(['record_id', 'customer']),
    };

    const withoutActiveKey = resolveAllowedColumnsForSlice(dsPerms, {
      sliceName: 'dwd_collection_fact',
      catalog,
      dataSourceCatalog: mcpCatalog,
      principal: createMemberPrincipal(),
    });
    const withActiveKey = resolveAllowedColumnsForSlice(dsPerms, {
      sliceName: 'dwd_collection_fact',
      activeDataSourceKey: 'collections',
      catalog,
      dataSourceCatalog: mcpCatalog,
      principal: createMemberPrincipal(),
    });

    for (const res of [withoutActiveKey, withActiveKey]) {
      assert.equal(res.restricted, true);
      assert.equal(res.denied, false);
      assert.equal(res.allowedColumns, null);
      assert.deepEqual(
        [...(res.excludedColumns ?? [])].sort(),
        ['_search_doc', 'amount_cny', 'cash_inflow_cny', 'contract_no'],
      );
    }

    // Fail-closed: an unsafe SQL identifier in an omitted denylist entry MUST deny the slice
    // rather than silently dropping it and exposing the sensitive column.
    const unsafeDenylistRes = resolveAllowedColumnsForSlice(dsPerms, {
      sliceName: 'dwd_unsafe_fact',
      catalog,
      dataSourceCatalog: mcpCatalog,
      principal: createMemberPrincipal(),
    });
    assert.deepEqual(unsafeDenylistRes, {
      restricted: true,
      denied: true,
      allowedColumns: [],
      excludedColumns: null,
    });
  });

  test('multi-descriptor sliceFieldExclusionMap prevents cross-descriptor leaks, enforces monotonicity on denied siblings, and maintains drilldown activeDataSourceKey parity', () => {
    const mcpCatalog = createSampleMcpCatalog();
    const catalog = createSamplePermissionsCatalog();

    // 1. Custom + Custom with case-insensitive shared physical column (`Amount_CNY` vs `amount_cny`):
    // `expenses` omits `amount` (`Amount_CNY`, `operating_cost_cny`) and `category`,
    // while `labor_cost` permits `amount` (`amount_cny`, `daily_labor_burn_cny`).
    // Shared-slice intersection (CARBON-S2-009): any column omitted by an enabled sibling MUST be
    // excluded (alongside `_search_doc`) so enabled siblings cannot leak restricted rows' values.
    const customUnionRes = resolveAllowedColumnsForSlice(
      {
        expenses: makeCustomDsPerm(['record_id']),
        labor_cost: makeCustomDsPerm(['record_id', 'amount']),
      },
      {
        sliceName: 'dwd_expense_fact',
        catalog,
        dataSourceCatalog: mcpCatalog,
        principal: createMemberPrincipal(),
      },
    );
    assert.equal(customUnionRes.restricted, true);
    assert.equal(customUnionRes.denied, false);
    assert.deepEqual(
      [...(customUnionRes.excludedColumns ?? [])].sort(),
      ['Amount_CNY', '_search_doc', 'expense_category_key', 'operating_cost_cny', 'outflow_bucket'],
    );

    // 2. Unrestricted (`mode: 'all'`) sibling must NOT leak another enabled sibling's restricted columns!
    // `expenses` is `mode: 'all'`, `labor_cost` is `mode: 'custom'` omitting `amount` (`amount_cny`, `daily_labor_burn_cny`).
    // Must match identically whether called from `/slices/*` (no activeKey) OR `/api/analytics/drilldown` (`activeDataSourceKey: 'expenses'`).
    const mixedPerms = {
      expenses: makeAllDsPerm(),
      labor_cost: makeCustomDsPerm(['record_id']),
    };
    const slicesRes = resolveAllowedColumnsForSlice(mixedPerms, {
      sliceName: 'dwd_expense_fact',
      catalog,
      dataSourceCatalog: mcpCatalog,
      principal: createMemberPrincipal(),
    });
    const drilldownRes = resolveAllowedColumnsForSlice(mixedPerms, {
      sliceName: 'dwd_expense_fact',
      activeDataSourceKey: 'expenses',
      catalog,
      dataSourceCatalog: mcpCatalog,
      principal: createMemberPrincipal(),
    });
    assert.deepEqual(drilldownRes, slicesRes);
    assert.equal(slicesRes.restricted, true);
    assert.equal(slicesRes.denied, false);
    assert.deepEqual(
      [...(slicesRes.excludedColumns ?? [])].sort(),
      ['_search_doc', 'amount_cny', 'daily_labor_burn_cny'],
    );

    // Reverse direction: `labor_cost` is `mode: 'all'`, `expenses` is `mode: 'custom'` omitting `category` & `amount`
    const reverseMixedRes = resolveAllowedColumnsForSlice(
      {
        expenses: makeCustomDsPerm(['record_id']),
        labor_cost: makeAllDsPerm(),
      },
      {
        sliceName: 'dwd_expense_fact',
        catalog,
        dataSourceCatalog: mcpCatalog,
        principal: createMemberPrincipal(),
      },
    );
    assert.equal(reverseMixedRes.restricted, true);
    assert.equal(reverseMixedRes.denied, false);
    assert.deepEqual(
      [...(reverseMixedRes.excludedColumns ?? [])].sort(),
      ['Amount_CNY', '_search_doc', 'expense_category_key', 'operating_cost_cny', 'outflow_bucket'],
    );

    // 3. Monotonicity: completely revoking `labor_cost` (`allowed: false`) MUST keep `daily_labor_burn_cny` & `_search_doc` excluded
    const deniedSiblingRes = resolveAllowedColumnsForSlice(
      {
        expenses: makeCustomDsPerm(['record_id', 'category', 'amount']),
        labor_cost: makeDeniedDsPerm(),
      },
      {
        sliceName: 'dwd_expense_fact',
        catalog,
        dataSourceCatalog: mcpCatalog,
        principal: createMemberPrincipal(),
      },
    );
    assert.equal(deniedSiblingRes.restricted, true);
    assert.equal(deniedSiblingRes.denied, false);
    assert.deepEqual(
      [...(deniedSiblingRes.excludedColumns ?? [])].sort(),
      ['_search_doc', 'daily_labor_burn_cny'],
    );

    // 4. All mapped descriptors explicitly denied -> fail closed
    const allDeniedRes = resolveAllowedColumnsForSlice(
      {
        expenses: makeDeniedDsPerm(),
        labor_cost: makeDeniedDsPerm(),
      },
      {
        sliceName: 'dwd_expense_fact',
        catalog,
        dataSourceCatalog: mcpCatalog,
        principal: createMemberPrincipal(),
      },
    );
    assert.deepEqual(allDeniedRes, {
      restricted: true,
      denied: true,
      allowedColumns: [],
      excludedColumns: null,
    });

    // 5. All mapped descriptors unrestricted (`mode: 'all'`) -> unrestricted
    const allOpenRes = resolveAllowedColumnsForSlice(
      {
        expenses: makeAllDsPerm(),
        labor_cost: makeAllDsPerm(),
      },
      {
        sliceName: 'dwd_expense_fact',
        catalog,
        dataSourceCatalog: mcpCatalog,
        principal: createMemberPrincipal(),
      },
    );
    assert.deepEqual(allOpenRes, {
      restricted: false,
      denied: false,
      allowedColumns: null,
      excludedColumns: null,
    });

    // 6. Fail-closed when zero valid readable fields remain
    const emptyWhitelistRes = resolveAllowedColumnsForSlice(
      {
        collections: makeCustomDsPerm(['nonexistent_field']),
      },
      {
        sliceName: 'dwd_collection_fact',
        catalog,
        dataSourceCatalog: mcpCatalog,
        principal: createMemberPrincipal(),
      },
    );
    assert.deepEqual(emptyWhitelistRes, {
      restricted: true,
      denied: true,
      allowedColumns: [],
      excludedColumns: null,
    });

    // 7. Catalog-only readable field counts as valid readable field so slice excludes omitted columns rather than denying
    const catalogFieldRes = resolveAllowedColumnsForSlice(
      {
        collections: makeCustomDsPerm(['catalog_only_note']),
      },
      {
        sliceName: 'dwd_collection_fact',
        catalog,
        dataSourceCatalog: mcpCatalog,
        principal: createMemberPrincipal(),
      },
    );
    assert.equal(catalogFieldRes.restricted, true);
    assert.equal(catalogFieldRes.denied, false);
    assert.deepEqual(
      [...(catalogFieldRes.excludedColumns ?? [])].sort(),
      ['_search_doc', 'amount_cny', 'cash_inflow_cny', 'client_name', 'client_short_name', 'contract_no'],
    );

    // 8. Platform admin bypasses column pruning completely
    const adminRes = resolveAllowedColumnsForSlice(
      {
        collections: makeCustomDsPerm(['nonexistent_field']),
      },
      {
        sliceName: 'dwd_collection_fact',
        catalog,
        dataSourceCatalog: mcpCatalog,
        principal: createMemberPrincipal('usr_admin_1', ['platform_admin']),
      },
    );
    assert.deepEqual(adminRes, {
      restricted: false,
      denied: false,
      allowedColumns: null,
      excludedColumns: null,
    });
  });

  test('SPI validator accepts valid additionalSliceNames/sliceFieldExclusionMap and rejects unknown slices or unsafe SQL identifiers', () => {
    const baseExt: ApiDomainExtension = {
      domainId: 'acme-bi',
      slices: [
        {
          name: 'collections',
          lakeArtifact: 'ads/collections.parquet',
          wave: 1,
          cerbosResource: 'ledger_row',
          cerbosAction: 'view_detail',
          targetKind: 'ledger_row',
          orderBy: ['record_id'],
        },
        {
          name: 'entity_drilldown',
          lakeArtifact: 'dwd/entity_drilldown.parquet',
          wave: 2,
          cerbosResource: 'ledger_row',
          cerbosAction: 'view_detail',
          targetKind: 'ledger_row',
          orderBy: ['record_id'],
        },
        {
          name: 'dwd_collection_fact',
          lakeArtifact: 'dwd/dwd_collection_fact.parquet',
          wave: 2,
          cerbosResource: 'ledger_row',
          cerbosAction: 'view_detail',
          targetKind: 'ledger_row',
          orderBy: ['record_id'],
        },
      ],
      dataSourceCatalog: [
        {
          key: 'collections',
          permissionDataSourceKey: 'collections',
          label: { zh: '回款', en: 'Collections' },
          description: { zh: '回款明细', en: 'Collections detail' },
          primaryEntityType: 'collection',
          sliceName: 'collections',
          additionalSliceNames: ['entity_drilldown'],
          sliceFieldExclusionMap: {
            dwd_collection_fact: {
              amount: ['amount_cny', 'cash_inflow_cny'],
            },
          },
          fields: [{ key: 'amount', label: { zh: '金额', en: 'Amount' }, type: 'number' }],
        },
      ],
    };
    const validResult = validateApiDomainExtension(baseExt);
    assert.equal(
      validResult.issues.filter((i) => i.code.includes('ADDITIONAL_SLICE') || i.code.includes('EXCLUSION')).length,
      0,
    );

    const invalidExt: ApiDomainExtension = {
      ...baseExt,
      dataSourceCatalog: [
        {
          ...baseExt.dataSourceCatalog![0]!,
          additionalSliceNames: ['undeclared_slice'],
          sliceFieldExclusionMap: {
            undeclared_exclusion_slice: {
              amount: [' amount_cny ', 'bad;sql'],
            },
          },
        },
      ],
    };
    const invalidResult = validateApiDomainExtension(invalidExt);
    const codes = new Set(invalidResult.issues.map((i) => i.code));
    assert.ok(codes.has('API_EXT_UNKNOWN_STARTER_DS_ADDITIONAL_SLICE'));
    assert.ok(codes.has('API_EXT_UNKNOWN_STARTER_DS_EXCLUSION_SLICE'));
    assert.ok(codes.has('API_EXT_INVALID_STARTER_DS_EXCLUSION_COLUMN_IDENT'));
  });
});
