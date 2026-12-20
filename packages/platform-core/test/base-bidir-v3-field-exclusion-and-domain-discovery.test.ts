import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  CerbosPrincipal,
  DomainPermissionsCatalog,
  EffectiveDataSourcePermission,
  McpStarterDataSourceDescriptor,
} from '@local-bi/contracts';
import { resolveAllowedColumnsForSlice } from '../src/index.ts';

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
          contract_no: ['contract_no', 'bad;drop_table'],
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
          amount: ['amount_cny', 'operating_cost_cny'],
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
    ],
  };
}

function createFakeApiDomain(
  domainsRoot: string,
  dirName: string,
  manifest: { readonly domainId: string; readonly status?: string },
): void {
  const domainDir = join(domainsRoot, dirName);
  mkdirSync(join(domainDir, 'api'), { recursive: true });
  writeFileSync(
    join(domainDir, 'domain.manifest.json'),
    JSON.stringify({
      domainId: manifest.domainId,
      ...(manifest.status ? { status: manifest.status } : {}),
      displayName: { zh: manifest.domainId, en: manifest.domainId },
      defaultRoute: 'overview',
    }),
    'utf-8',
  );
  writeFileSync(
    join(domainDir, 'api', 'index.ts'),
    `export const apiExtension = { domainId: ${JSON.stringify(manifest.domainId)} };\n`,
    'utf-8',
  );
}

describe('V3 field permissions hardening: additionalSliceNames & sliceFieldExclusionMap', () => {
  test('additionalSliceNames applies same-schema custom fieldPermissions and prevents targetKind clobbering on unrelated slices', () => {
    const mcpCatalog = createSampleMcpCatalog();
    const catalog = createSamplePermissionsCatalog();
    const dsPerms: Record<string, EffectiveDataSourcePermission> = {
      collections: makeCustomDsPerm(['doc_no', 'client_name']),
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
      ['client_name', 'doc_no', 'record_id'],
    );
    assert.equal(resAdditional.excludedColumns, null);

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

  test('sliceFieldExclusionMap strips omitted sensitive physical columns consistently with or without activeDataSourceKey and filters unsafe SQL identifiers', () => {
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
      // `bad;drop_table` must be filtered out by SAFE_SQL_IDENT_RE; `client_name` kept via alias `customer`
      assert.deepEqual(
        [...(res.excludedColumns ?? [])].sort(),
        ['amount_cny', 'cash_inflow_cny', 'contract_no'],
      );
    }
  });

  test('sliceFieldExclusionMap enforces union across multiple mapped data sources, catalog-only readable fields, and fail-closed empty whitelists', () => {
    const mcpCatalog = createSampleMcpCatalog();
    const catalog = createSamplePermissionsCatalog();

    // Multi-descriptor custom union: `expenses` omits `amount` (`amount_cny`, `operating_cost_cny`) and `category`,
    // while `labor_cost` permits `amount` (`amount_cny`, `daily_labor_burn_cny`).
    // Shared `amount_cny` stays permitted; only non-permitted omitted columns are excluded.
    const unionRes = resolveAllowedColumnsForSlice(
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
    assert.equal(unionRes.restricted, true);
    assert.equal(unionRes.denied, false);
    assert.deepEqual(
      [...(unionRes.excludedColumns ?? [])].sort(),
      ['expense_category_key', 'operating_cost_cny', 'outflow_bucket'],
    );

    // If any enabled mapped descriptor has unrestricted fields (`mode: 'all'`), physical slice is unrestricted
    const unrestrictedUnion = resolveAllowedColumnsForSlice(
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
    assert.equal(unrestrictedUnion.restricted, false);
    assert.equal(unrestrictedUnion.denied, false);

    // Fail-closed when zero valid readable fields remain
    const deniedRes = resolveAllowedColumnsForSlice(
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
    assert.deepEqual(deniedRes, {
      restricted: true,
      denied: true,
      allowedColumns: [],
      excludedColumns: null,
    });

    // Catalog-only readable field counts as valid readable field so slice is excluded rather than denied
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
      ['amount_cny', 'cash_inflow_cny', 'client_name', 'client_short_name', 'contract_no'],
    );

    // Platform admin bypasses column pruning completely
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
});

describe('API domain registry auto-discovery, fallback & env priority', () => {
  test('auto-discovers first non-template business domain, falls back to template-demo, and preserves BI_ACTIVE_DOMAIN priority', async () => {
    const {
      DEFAULT_API_DOMAIN_ID,
      FALLBACK_API_DOMAIN_ID,
      resolveActiveApiDomainId,
      resolveDefaultApiDomainId,
    } = await import('../../../apps/api/src/domain-registry.ts');
    const { createVercelHandler } = await import('../../../apps/api/src/vercel-handler.ts');

    // In enterprise-app-base (only domains/_template), default resolves to template-demo
    assert.equal(FALLBACK_API_DOMAIN_ID, 'template-demo');
    assert.equal(DEFAULT_API_DOMAIN_ID, 'template-demo');

    const tmpRoot = mkdtempSync(join(tmpdir(), 'base-bidir-domain-discovery-'));
    try {
      // 1. Empty domains directory falls back to template-demo
      const emptyDomains = join(tmpRoot, 'empty-domains');
      mkdirSync(emptyDomains, { recursive: true });
      assert.equal(resolveDefaultApiDomainId(emptyDomains, {}), 'template-demo');
      assert.equal(
        resolveDefaultApiDomainId(join(tmpRoot, 'nonexistent-domains'), {}),
        'template-demo',
      );

      // 2. Directory with only _template and a status="template" sibling falls back to template-demo
      const templateOnlyDomains = join(tmpRoot, 'template-only');
      createFakeApiDomain(templateOnlyDomains, '_template', {
        domainId: 'template-demo',
        status: 'template',
      });
      createFakeApiDomain(templateOnlyDomains, 'starter-sandbox', {
        domainId: 'starter-sandbox',
        status: 'template',
      });
      assert.equal(resolveDefaultApiDomainId(templateOnlyDomains, {}), 'template-demo');

      // 3. Directory with _template + business domains auto-discovers first non-template business domain
      const multiDomains = join(tmpRoot, 'multi-domains');
      createFakeApiDomain(multiDomains, '_template', {
        domainId: 'template-demo',
        status: 'template',
      });
      createFakeApiDomain(multiDomains, 'zebra-ops', { domainId: 'zebra-ops' });
      createFakeApiDomain(multiDomains, 'acme-bi', { domainId: 'acme-bi' });

      assert.equal(resolveDefaultApiDomainId(multiDomains, {}), 'acme-bi');
      assert.equal(
        resolveDefaultApiDomainId(undefined, { BI_DOMAINS_DIR: multiDomains }),
        'acme-bi',
      );

      // 4. Priority order: explicitDomainId > BI_ACTIVE_DOMAIN > VITE_BI_DOMAIN (when allowed) > auto-discovery
      assert.equal(
        resolveActiveApiDomainId({
          env: { BI_DOMAINS_DIR: multiDomains },
        }),
        'acme-bi',
      );
      assert.equal(
        resolveActiveApiDomainId({
          env: { BI_DOMAINS_DIR: multiDomains, BI_ACTIVE_DOMAIN: 'zebra-ops' },
        }),
        'zebra-ops',
      );
      assert.equal(
        resolveActiveApiDomainId({
          env: {
            BI_DOMAINS_DIR: multiDomains,
            BI_ACTIVE_DOMAIN: 'template-demo',
            VITE_BI_DOMAIN: 'zebra-ops',
          },
          allowViteDomainFallback: true,
        }),
        'template-demo',
      );
      assert.equal(
        resolveActiveApiDomainId({
          env: {
            BI_DOMAINS_DIR: multiDomains,
            BI_ACTIVE_DOMAIN: '   ',
            VITE_BI_DOMAIN: 'zebra-ops',
          },
          allowViteDomainFallback: true,
        }),
        'zebra-ops',
      );
      assert.equal(
        resolveActiveApiDomainId({
          env: {
            BI_DOMAINS_DIR: multiDomains,
            VITE_BI_DOMAIN: 'zebra-ops',
          },
          allowViteDomainFallback: false,
        }),
        'acme-bi',
      );
      assert.equal(
        resolveActiveApiDomainId({
          explicitDomainId: 'template-demo',
          env: {
            BI_DOMAINS_DIR: multiDomains,
            BI_ACTIVE_DOMAIN: 'zebra-ops',
          },
        }),
        'template-demo',
      );

      // 5. createVercelHandler dynamically auto-discovers from BI_DOMAINS_DIR and respects BI_ACTIVE_DOMAIN
      const handlerAuto = createVercelHandler({
        env: { BI_DOMAINS_DIR: multiDomains, AUTH_PROVIDER: 'mock' },
        lakeRoot: join(tmpRoot, 'lake-auto'),
      });
      assert.ok(handlerAuto);

      const handlerOverride = createVercelHandler({
        env: {
          BI_DOMAINS_DIR: multiDomains,
          BI_ACTIVE_DOMAIN: 'zebra-ops',
          AUTH_PROVIDER: 'mock',
        },
        lakeRoot: join(tmpRoot, 'lake-override'),
      });
      assert.ok(handlerOverride);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
