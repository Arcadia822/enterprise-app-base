import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  assertValidApiDomainExtension,
  assertValidDomainManifest,
  assertValidDomainPlugin,
  hasBatchObservabilityFacet,
  hasLakehouseSlicesFacet,
  validateApiDomainExtension,
  validateDomainManifest,
  validateDomainPlugin,
  type ApiDomainExtension,
  type BatchObservabilityFacet,
  type CoreApiDomainExtension,
  type CoreAppDomainPlugin,
  type DomainManifestSpec,
  type DomainObservabilitySpec,
} from '../src/index.ts';

function createMinimalNonBiManifest(
  overrides: Partial<DomainManifestSpec> = {},
): DomainManifestSpec {
  return {
    domainId: 'crm-oltp',
    displayName: { zh: '客户关系管理', en: 'CRM Workspace' },
    defaultRoute: 'accounts',
    ...overrides,
  };
}

function createMinimalNonBiWebPlugin(
  overrides: Partial<CoreAppDomainPlugin> = {},
): CoreAppDomainPlugin {
  return {
    domainId: 'crm-oltp',
    storagePrefix: 'crm_oltp',
    brand: {
      name: 'CRM Workspace',
      shortName: 'CRM',
      defaultLocale: 'en',
    },
    navigation: {
      defaultRoute: 'accounts',
      items: [
        {
          id: 'accounts',
          menuCode: 'accounts',
          label: { zh: '客户列表', en: 'Accounts' },
          order: 1,
        },
      ],
    },
    getPageTitle: ({ locale }) => (locale === 'zh' ? '客户管理' : 'CRM Accounts'),
    ...overrides,
  };
}

function createMinimalNonBiApiExtension(
  overrides: Partial<ApiDomainExtension> = {},
): CoreApiDomainExtension {
  return {
    domainId: 'crm-oltp',
    ...overrides,
  };
}

describe('CBI-114 SPI Core + Optional Capability Facets', () => {
  test('minimal non-BI OLTP domain (0 slices, 0 drilldownConfig, 0 batch gates) passes all TS SPI validators', () => {
    const manifestNoSlices = createMinimalNonBiManifest();
    const manifestEmptySlices = createMinimalNonBiManifest({ slices: [] });
    const plugin = createMinimalNonBiWebPlugin();
    const apiExt = createMinimalNonBiApiExtension();

    assert.equal(validateDomainManifest(manifestNoSlices).ok, true);
    assert.equal(validateDomainManifest(manifestEmptySlices).ok, true);
    assert.equal(assertValidDomainManifest(manifestNoSlices).domainId, 'crm-oltp');

    const pluginRes = validateDomainPlugin(plugin, manifestNoSlices);
    assert.equal(pluginRes.ok, true, JSON.stringify(pluginRes.issues));
    assert.equal(assertValidDomainPlugin(plugin, manifestNoSlices).domainId, 'crm-oltp');

    const apiResNoSlices = validateApiDomainExtension(apiExt, manifestNoSlices);
    assert.equal(apiResNoSlices.ok, true, JSON.stringify(apiResNoSlices.issues));
    assert.equal(assertValidApiDomainExtension(apiExt, manifestNoSlices).domainId, 'crm-oltp');

    const apiResEmptySlices = validateApiDomainExtension(
      { domainId: 'crm-oltp', slices: [], columnWhitelists: {}, mcpTools: [] },
      manifestEmptySlices,
    );
    assert.equal(apiResEmptySlices.ok, true, JSON.stringify(apiResEmptySlices.issues));

    assert.equal(hasLakehouseSlicesFacet(apiExt), false);
    assert.equal(hasBatchObservabilityFacet(apiExt), false);
    assert.equal(hasBatchObservabilityFacet(plugin), false);
  });

  test('non-BI domain with service-only observability (zero batch thresholds / gate3~gate5) passes validation', () => {
    const serviceOnlyObs: DomainObservabilitySpec = {
      schemaVersion: 1,
      services: [
        {
          id: 'oltp-api',
          nameZh: '业务接口',
          nameEn: 'OLTP API',
          detailZh: '核心交易接口',
          detailEn: 'Core transactional API',
          slaTargetMs: 250,
          baseLatencyMs: 42,
          spread: 1.5,
          signalSource: 'api',
        },
      ],
    };

    const plugin = createMinimalNonBiWebPlugin({ observability: serviceOnlyObs });
    const apiExt = createMinimalNonBiApiExtension({ observability: serviceOnlyObs });

    assert.equal(validateDomainPlugin(plugin).ok, true);
    assert.equal(validateApiDomainExtension(apiExt).ok, true);
    assert.equal(hasBatchObservabilityFacet(apiExt), false);
  });

  test('optional BatchObservabilityFacet validates generic qualityGateThresholds and fails closed on bad values', () => {
    const validFacet: BatchObservabilityFacet = {
      rollbackSlaMs: 1000,
      batchWindow: '02:00',
      killSwitchSlaMinutes: 15,
      qualityGateThresholds: [
        {
          id: 'row-completeness',
          labelZh: '字段完整率',
          labelEn: 'Field Completeness',
          metric: 'completeness_ratio',
          comparator: '>=',
          value: 0.995,
          unit: 'ratio',
        },
      ],
    };

    const validExt = createMinimalNonBiApiExtension({
      batchObservability: validFacet,
      observability: {
        schemaVersion: 1,
        services: [
          {
            id: 'batch-worker',
            nameZh: '批处理引擎',
            nameEn: 'Batch Worker',
            detailZh: '定时同步',
            detailEn: 'Scheduled ETL worker',
            slaTargetMs: 600,
            baseLatencyMs: 110,
            spread: 2.0,
            signalSource: 'batch',
          },
        ],
        batch: validFacet,
      },
    });
    const validRes = validateApiDomainExtension(validExt);
    assert.equal(validRes.ok, true, JSON.stringify(validRes.issues));
    assert.equal(hasBatchObservabilityFacet(validExt), true);

    const badExt = createMinimalNonBiApiExtension({
      batchObservability: {
        rollbackSlaMs: -5,
        qualityGateThresholds: [
          {
            id: 'dup-gate',
            labelZh: '',
            labelEn: 'Gate',
            metric: 'm',
            comparator: '!=' as unknown as '<=',
            value: Number.NaN,
          },
          {
            id: 'dup-gate',
            labelZh: '重复',
            labelEn: 'Dup',
            metric: 'm',
            comparator: '<=',
            value: 1,
            unit: '   ',
          },
        ],
      },
    });
    const badRes = validateApiDomainExtension(badExt);
    assert.equal(badRes.ok, false);
    const codes = new Set(badRes.issues.map((i) => i.code));
    assert.equal(codes.has('API_EXT_INVALID_OBSERVABILITY_ROLLBACK_SLA'), true);
    assert.equal(codes.has('API_EXT_INVALID_BATCH_GATE_THRESHOLD_TEXT'), true);
    assert.equal(codes.has('API_EXT_INVALID_BATCH_GATE_THRESHOLD_COMPARATOR'), true);
    assert.equal(codes.has('API_EXT_INVALID_BATCH_GATE_THRESHOLD_VALUE'), true);
    assert.equal(codes.has('API_EXT_DUPLICATE_BATCH_GATE_THRESHOLD_ID'), true);
    assert.equal(codes.has('API_EXT_INVALID_BATCH_GATE_THRESHOLD_UNIT'), true);
  });

  test('opting into LakehouseSlicesFacet enforces columnWhitelists and drilldownConfig fail-closed', () => {
    const extMissingWhitelists: ApiDomainExtension = {
      domainId: 'analytics-app',
      slices: [
        {
          name: 'orders_cube',
          lakeArtifact: 'ads/orders_cube.parquet',
          wave: 1,
          cerbosResource: 'bi_dashboard',
          cerbosAction: 'view_summary',
          targetKind: 'orders',
          orderBy: ['biz_month DESC'],
        },
      ],
    };
    const resMissing = validateApiDomainExtension(extMissingWhitelists);
    assert.equal(resMissing.ok, false);
    assert.equal(
      resMissing.issues.some((i) => i.code === 'API_EXT_INVALID_COLUMN_WHITELISTS'),
      true,
    );

    const extWithFacet: ApiDomainExtension = {
      ...extMissingWhitelists,
      columnWhitelists: {
        orders: {
          biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
        },
      },
      drilldownConfig: {
        lakeGlob: 'dwd/orders.parquet',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'biz_month DESC',
      },
    };
    assert.equal(hasLakehouseSlicesFacet(extWithFacet), true);
    const manifest = createMinimalNonBiManifest({
      domainId: 'analytics-app',
      slices: ['orders_cube'],
    });
    const validRes = validateApiDomainExtension(extWithFacet, manifest);
    assert.equal(validRes.ok, true, JSON.stringify(validRes.issues));

    const manifestWarmupNoSlices = createMinimalNonBiManifest({
      slices: [],
      warmup: {
        schemaVersion: 1,
        tiers: [{ slice: 'undeclared_slice', tier: 1, priority: 1 }],
      },
    });
    const warmupRes = validateDomainManifest(manifestWarmupNoSlices);
    assert.equal(warmupRes.ok, false);
    assert.equal(
      warmupRes.issues.some((i) => i.code === 'MANIFEST_UNKNOWN_WARMUP_SLICE'),
      true,
    );

    // Orphaned drilldownConfig without columnWhitelists must fail closed
    const orphanDrilldownRes = validateApiDomainExtension({
      domainId: 'crm-oltp',
      drilldownConfig: {
        lakeGlob: 'dwd/active_rows.parquet',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'biz_date DESC',
      },
    });
    assert.equal(orphanDrilldownRes.ok, false);
    assert.equal(
      orphanDrilldownRes.issues.some((i) => i.code === 'API_EXT_INVALID_COLUMN_WHITELISTS'),
      true,
    );

    const emptyWhitelistDrilldownRes = validateApiDomainExtension({
      domainId: 'crm-oltp',
      columnWhitelists: {},
      drilldownConfig: {
        lakeGlob: 'dwd/active_rows.parquet',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'biz_date DESC',
      },
    });
    assert.equal(emptyWhitelistDrilldownRes.ok, false);
    assert.equal(
      emptyWhitelistDrilldownRes.issues.some((i) => i.code === 'API_EXT_EMPTY_COLUMN_WHITELISTS'),
      true,
    );

    // dataSourceCatalog[].targetKind without columnWhitelists must fail closed
    const dsNoWhitelistsRes = validateApiDomainExtension({
      domainId: 'crm-oltp',
      dataSourceCatalog: [
        {
          key: 'accounts_ds',
          label: { zh: '客户', en: 'Accounts' },
          description: { zh: '客户表', en: 'Accounts table' },
          primaryEntityType: 'account',
          sliceName: 'accounts_slice',
          targetKind: 'account_row',
          fields: [{ key: 'id', label: { zh: 'ID', en: 'ID' }, type: 'string' }],
        },
      ],
    });
    assert.equal(dsNoWhitelistsRes.ok, false);
    assert.equal(
      dsNoWhitelistsRes.issues.some((i) => i.code === 'API_EXT_UNKNOWN_STARTER_DS_TARGET_KIND'),
      true,
    );
  });
});
