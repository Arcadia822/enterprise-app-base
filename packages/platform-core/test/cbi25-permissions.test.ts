import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  AuthUserIdentity,
  DomainPermissionsCatalog,
  LoginAllowlistConfig,
  PermissionsPolicyConfig,
} from '@local-bi/contracts';
import { validateApiDomainExtension } from '@local-bi/contracts';
import {
  createDefaultPermissionsConfig,
  isUserAllowedToLogin,
  normalizeLoginAllowlistConfig,
  normalizePermissionsPolicyConfig,
  resolveEffectivePermissions,
  validateDataSourcePoliciesUpdate,
  validateLoginAllowlistUpdate,
  validatePagePoliciesUpdate,
} from '../src/auth/permissions-resolver.ts';
import { InMemoryOrgDirectoryStore } from '../src/org-sync/index.ts';
import { FileControlPlaneStore, InMemoryControlPlaneStore } from '../src/control-plane/index.ts';

const SAMPLE_CATALOG: DomainPermissionsCatalog = {
  pages: [
    {
      id: 'overview',
      group: 'overview',
      label: { zh: '总览', en: 'Overview' },
      supportsVariableFilter: true,
    },
    {
      id: 'activities',
      group: 'core',
      label: { zh: '动态', en: 'Activities' },
      alwaysIncluded: true,
      supportsVariableFilter: true,
    },
    {
      id: 'projects',
      group: 'core',
      label: { zh: '项目', en: 'Projects' },
      supportsVariableFilter: true,
    },
    {
      id: 'project-detail',
      group: 'detail',
      label: { zh: '项目详情', en: 'Project Detail' },
    },
  ],
  departmentOptions: [
    {
      key: 'alpha_bu',
      canonicalId: 'DEPT_ALPHA',
      label: { zh: '阿尔法事业部', en: 'Alpha BU' },
      level: 1,
      aliases: ['dept_alpha', 'ALPHA_SANDBOX'],
    },
    {
      key: 'alpha_bu::交付一组',
      canonicalId: 'DEPT_ALPHA_DELIVERY',
      label: { zh: '交付一组', en: 'Delivery Team 1' },
      level: 2,
      parentKey: 'alpha_bu',
      aliases: ['dept_alpha_delivery'],
    },
    {
      key: 'beta_bu',
      canonicalId: 'DEPT_BETA',
      label: { zh: '贝塔事业部', en: 'Beta BU' },
      level: 1,
      aliases: ['dept_beta'],
    },
  ],
  dataSources: [
    {
      key: 'orders',
      label: { zh: '订单明细', en: 'Orders Detail' },
      description: { zh: '订单明细记录', en: 'Order detail rows' },
      targetKinds: ['order_row'],
      sliceNames: ['orders'],
    },
    {
      key: 'invoices',
      label: { zh: '开票明细', en: 'Invoices Detail' },
      description: { zh: '开票明细记录', en: 'Invoice detail rows' },
      targetKinds: ['invoice_row'],
    },
  ],
};

function makeOrgStore(): InMemoryOrgDirectoryStore {
  const store = new InMemoryOrgDirectoryStore();
  store.upsertDepartment({
    deptId: 'dept_root',
    externalProvider: 'mock',
    externalId: 'dept_root',
    name: 'Root Org',
    parentDeptId: null,
    ancestorDeptIds: ['dept_root'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-root',
    unresolvedParent: false,
  });
  store.upsertDepartment({
    deptId: 'dept_alpha',
    externalProvider: 'mock',
    externalId: 'dept_alpha',
    name: '阿尔法事业部',
    parentDeptId: 'dept_root',
    ancestorDeptIds: ['dept_root', 'dept_alpha'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-alpha',
    unresolvedParent: false,
  });
  store.upsertDepartment({
    deptId: 'dept_alpha_delivery',
    externalProvider: 'mock',
    externalId: 'dept_alpha_delivery',
    name: '交付一组',
    parentDeptId: 'dept_alpha',
    ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_alpha_delivery'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-delivery',
    unresolvedParent: false,
  });
  store.upsertDepartment({
    deptId: 'dept_beta',
    externalProvider: 'mock',
    externalId: 'dept_beta',
    name: '贝塔事业部',
    parentDeptId: 'dept_root',
    ancestorDeptIds: ['dept_root', 'dept_beta'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-beta',
    unresolvedParent: false,
  });
  store.upsertUser({
    userId: 'u-delivery',
    displayName: 'Delivery Member',
    primaryDeptId: 'dept_alpha_delivery',
    deptIds: ['dept_alpha_delivery'],
    ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_alpha_delivery'],
    roles: ['platform_user'],
    status: 'active',
    permVersion: 1,
    isSynthetic: false,
    lastEventTs: 1,
    lastEventId: 'ev-u-delivery',
    externalProvider: 'mock',
    externalSubjectId: 'sub-delivery',
    attributes: {
      email: 'Delivery.User@Example.com',
      roles: ['platform_user'],
    },
  });
  store.upsertUser({
    userId: 'u-beta',
    displayName: 'Beta Member',
    primaryDeptId: 'dept_beta',
    deptIds: ['dept_beta', 'dept_alpha'],
    ancestorDeptIds: ['dept_root', 'dept_beta'],
    roles: ['platform_user'],
    status: 'active',
    permVersion: 1,
    isSynthetic: false,
    lastEventTs: 1,
    lastEventId: 'ev-u-beta',
    externalProvider: 'mock',
    externalSubjectId: 'sub-beta',
    attributes: {
      email: 'beta@example.com',
      roles: ['platform_user'],
    },
  });
  store.upsertUser({
    userId: 'u-admin',
    displayName: 'Platform Admin',
    primaryDeptId: 'dept_root',
    ancestorDeptIds: ['dept_root'],
    deptIds: ['dept_root'],
    roles: ['platform_admin'],
    status: 'active',
    permVersion: 1,
    isSynthetic: false,
    lastEventTs: 1,
    lastEventId: 'ev-u-admin',
    externalProvider: 'mock',
    externalSubjectId: 'sub-admin',
    attributes: {
      email: 'admin@example.com',
      roles: ['platform_admin'],
    },
  });
  return store;
}

function makeIdentity(overrides: Partial<AuthUserIdentity>): AuthUserIdentity {
  return {
    userId: 'u-delivery',
    displayName: 'Delivery Member',
    email: 'Delivery.User@Example.com',
    departmentId: 'dept_alpha_delivery',
    ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_alpha_delivery'],
    roles: ['platform_user'],
    activeSecurityEpoch: 1,
    permVersion: 1,
    externalProvider: 'mock',
    externalSubjectId: 'sub-delivery',
    ...overrides,
  };
}

describe('@local-bi/platform-core CBI-25 Permissions Control Plane & Resolver', () => {
  test('FileControlPlaneStore persists and reloads permissionsConfigs cleanly while keeping schemaVersion=1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cbi25-file-store-'));
    try {
      const filePath = join(dir, 'cp.json');
      const store1 = new FileControlPlaneStore({ filePath });
      assert.equal(await store1.getPermissionsConfig('demo'), null);

      const defaultCfg = createDefaultPermissionsConfig(SAMPLE_CATALOG);
      const nextCfg: PermissionsPolicyConfig = {
        ...defaultCfg,
        loginAllowlist: {
          mode: 'allowlist',
          allowedUserIds: ['u-delivery'],
          allowedEmails: ['other@example.com'],
          allowedDeptIds: ['alpha_bu'],
        },
      };
      const saved = await store1.savePermissionsConfig('demo', nextCfg, 'u-admin', 'init');
      assert.equal(saved.epochState.policyRevision, 2);
      assert.equal(saved.config.revision, 2);

      const store2 = new FileControlPlaneStore({ filePath });
      const reloaded = await store2.getPermissionsConfig('demo');
      assert.deepEqual(reloaded?.loginAllowlist, nextCfg.loginAllowlist);
      assert.equal(reloaded?.revision, 2);

      const mem1 = new InMemoryControlPlaneStore();
      const memSaved = await mem1.savePermissionsConfig('demo', nextCfg, 'u-admin', 'mem-init');
      (memSaved.config.loginAllowlist.allowedUserIds as string[]).push('mutated');
      const memReloaded = await mem1.getPermissionsConfig('demo');
      assert.deepEqual(memReloaded?.loginAllowlist.allowedUserIds, ['u-delivery']);

      const { readFileSync, writeFileSync } = await import('node:fs');
      const legacyFilePath = join(dir, 'cp-legacy-all-org.json');
      const legacySeed = new FileControlPlaneStore({ filePath: legacyFilePath });
      await legacySeed.savePermissionsConfig('demo', nextCfg, 'u-admin', 'seed');
      const rawLegacy = readFileSync(legacyFilePath, 'utf8').replace('"mode": "allowlist"', '"mode": "all_org"');
      assert.ok(rawLegacy.includes('"mode": "all_org"'));
      writeFileSync(legacyFilePath, rawLegacy, 'utf8');

      const legacyReloadedStore = new FileControlPlaneStore({ filePath: legacyFilePath });
      const legacyReloadedCfg = await legacyReloadedStore.getPermissionsConfig('demo');
      assert.equal(legacyReloadedCfg?.loginAllowlist.mode, 'allowlist');
      assert.deepEqual(legacyReloadedCfg?.loginAllowlist.allowedUserIds, ['u-delivery']);

      const legacyMemSaved = await mem1.savePermissionsConfig(
        'legacy-domain',
        {
          ...defaultCfg,
          loginAllowlist: {
            mode: 'all_org' as unknown as LoginAllowlistConfig['mode'],
            allowedUserIds: ['u-delivery'],
            allowedEmails: [],
            allowedDeptIds: [],
          },
        },
        'u-admin',
        'legacy-mem',
      );
      assert.equal(legacyMemSaved.config.loginAllowlist.mode, 'allowlist');
      assert.equal((await mem1.getPermissionsConfig('legacy-domain'))?.loginAllowlist.mode, 'allowlist');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('isUserAllowedToLogin enforces anti-lockout invariants and matches userId, externalSubjectId, normalized email, and ancestor depts', () => {
    const orgStore = makeOrgStore();
    const deliveryUser = makeIdentity({});
    const betaUser = makeIdentity({
      userId: 'u-beta',
      email: 'beta@example.com',
      departmentId: 'dept_beta',
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      externalSubjectId: 'sub-beta',
    });
    const adminUser = makeIdentity({
      userId: 'u-admin',
      email: 'admin@example.com',
      departmentId: 'dept_root',
      ancestorDeptIds: ['dept_root'],
      roles: ['platform_admin'],
      externalSubjectId: 'sub-admin',
    });

    const emptyAllowlist = {
      mode: 'allowlist' as const,
      allowedUserIds: [],
      allowedEmails: [],
      allowedDeptIds: [],
    };
    assert.equal(
      isUserAllowedToLogin({ identity: adminUser, allowlist: emptyAllowlist, orgStore, catalog: SAMPLE_CATALOG }),
      true,
    );
    assert.equal(
      isUserAllowedToLogin({
        identity: deliveryUser,
        allowlist: emptyAllowlist,
        orgStore,
        catalog: SAMPLE_CATALOG,
        isConfiguredAdmin: true,
      }),
      true,
    );
    assert.equal(
      isUserAllowedToLogin({
        identity: deliveryUser,
        allowlist: emptyAllowlist,
        orgStore,
        catalog: SAMPLE_CATALOG,
        isGuest: true,
      }),
      true,
    );
    assert.equal(
      isUserAllowedToLogin({ identity: deliveryUser, allowlist: emptyAllowlist, orgStore, catalog: SAMPLE_CATALOG }),
      false,
    );

    const legacyRuntimeAllowlist: LoginAllowlistConfig = {
      mode: 'all_org' as unknown as LoginAllowlistConfig['mode'],
      allowedUserIds: [],
      allowedEmails: [],
      allowedDeptIds: [],
    };
    assert.equal(
      isUserAllowedToLogin({ identity: deliveryUser, allowlist: legacyRuntimeAllowlist, orgStore, catalog: SAMPLE_CATALOG }),
      false,
    );
    assert.equal(
      isUserAllowedToLogin({ identity: adminUser, allowlist: legacyRuntimeAllowlist, orgStore, catalog: SAMPLE_CATALOG }),
      true,
    );

    assert.equal(
      isUserAllowedToLogin({
        identity: deliveryUser,
        allowlist: { mode: 'allowlist', allowedUserIds: [], allowedEmails: ['delivery.user@example.com'], allowedDeptIds: [] },
        orgStore,
        catalog: SAMPLE_CATALOG,
      }),
      true,
    );

    assert.equal(
      isUserAllowedToLogin({
        identity: deliveryUser,
        allowlist: { mode: 'allowlist', allowedUserIds: ['sub-delivery'], allowedEmails: [], allowedDeptIds: [] },
        orgStore,
        catalog: SAMPLE_CATALOG,
      }),
      true,
    );

    assert.equal(
      isUserAllowedToLogin({
        identity: deliveryUser,
        allowlist: { mode: 'allowlist', allowedUserIds: [], allowedEmails: [], allowedDeptIds: ['alpha_bu'] },
        orgStore,
        catalog: SAMPLE_CATALOG,
      }),
      true,
    );
    assert.equal(
      isUserAllowedToLogin({
        identity: betaUser,
        allowlist: { mode: 'allowlist', allowedUserIds: [], allowedEmails: [], allowedDeptIds: ['alpha_bu'] },
        orgStore,
        catalog: SAMPLE_CATALOG,
      }),
      true,
    );
    assert.equal(
      isUserAllowedToLogin({
        identity: betaUser,
        allowlist: { mode: 'allowlist', allowedUserIds: [], allowedEmails: [], allowedDeptIds: ['alpha_bu::交付一组'] },
        orgStore,
        catalog: SAMPLE_CATALOG,
      }),
      false,
    );
  });

  test('resolveEffectivePermissions enforces Tab 2 precedence, alwaysIncluded pages, org_bound scoping, and strict Tab 2 vs Tab 3 independence', () => {
    const orgStore = makeOrgStore();
    const baseConfig = createDefaultPermissionsConfig(SAMPLE_CATALOG);
    const config: PermissionsPolicyConfig = {
      ...baseConfig,
      pagePolicies: {
        defaultPolicy: {
          allowedPages: ['overview'],
          variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
        },
        deptRules: {
          alpha_bu: {
            allowedPages: ['overview', 'projects'],
            variables: { mode: 'org_bound', allowUnfilteredAll: false, manualValues: [] },
          },
          'alpha_bu::交付一组': {
            allowedPages: ['projects'],
            variables: { mode: 'org_bound', allowUnfilteredAll: false, manualValues: [] },
          },
        },
        userOverrides: {
          'u-beta': {
            allowedPages: ['project-detail'],
            variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['alpha_bu', 'beta_bu', 'alpha_bu'] },
          },
        },
      },
      dataSourcePolicies: {
        defaultRules: {
          orders: { mode: 'denied' },
          invoices: { mode: 'all' },
        },
        deptRules: {
          alpha_bu: {
            orders: { mode: 'org_bound' },
            invoices: { mode: 'denied' },
          },
        },
        userOverrides: {},
      },
    };

    const deliveryRes = resolveEffectivePermissions({
      identity: makeIdentity({}),
      config,
      catalog: SAMPLE_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      permHash: 'ph-1',
      policyRevision: 3,
    });
    assert.deepEqual(deliveryRes.allowedPages, ['projects', 'activities']);
    assert.equal(deliveryRes.variables.mode, 'org_bound');
    assert.equal(deliveryRes.variables.allowUnfilteredAll, false);
    assert.deepEqual(deliveryRes.variables.allowedValues, ['alpha_bu::交付一组']);
    assert.equal(deliveryRes.variables.allowedValues.includes('alpha_bu'), false);
    assert.equal(deliveryRes.dataSources.orders?.allowed, true);
    assert.equal(deliveryRes.dataSources.orders?.mode, 'org_bound');
    assert.equal(deliveryRes.dataSources.invoices?.allowed, false);
    assert.equal(deliveryRes.dataSources.invoices?.mode, 'denied');

    const betaRes = resolveEffectivePermissions({
      identity: makeIdentity({
        userId: 'u-beta',
        departmentId: 'dept_beta',
        ancestorDeptIds: ['dept_root', 'dept_beta'],
        externalSubjectId: 'sub-beta',
      }),
      config,
      catalog: SAMPLE_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      permHash: 'ph-2',
      policyRevision: 3,
    });
    assert.deepEqual(betaRes.allowedPages, ['project-detail', 'activities']);
    assert.deepEqual(betaRes.variables, {
      mode: 'manual',
      allowUnfilteredAll: false,
      allowedValues: ['alpha_bu', 'beta_bu'],
    });
    assert.equal(betaRes.dataSources.orders?.mode, 'org_bound');

    const adminRes = resolveEffectivePermissions({
      identity: makeIdentity({ userId: 'u-admin', roles: ['platform_admin'] }),
      config,
      catalog: SAMPLE_CATALOG,
      orgStore,
      isAdmin: true,
      isGuest: false,
      permHash: 'ph-admin',
      policyRevision: 3,
    });
    assert.deepEqual(adminRes.allowedPages, ['*']);
    assert.equal(adminRes.dataSources.orders?.allowed, true);
    assert.equal(adminRes.dataSources.invoices?.allowed, true);
  });

  test('validators reject invalid payloads, coerce legacy/omitted allowlist mode, and SPI validator checks permissionsCatalog', () => {
    const defaultCfg = createDefaultPermissionsConfig(SAMPLE_CATALOG);
    assert.equal(defaultCfg.loginAllowlist.mode, 'allowlist');

    const normalizedAllowlist = normalizeLoginAllowlistConfig({
      mode: 'all_org' as unknown as LoginAllowlistConfig['mode'],
      allowedUserIds: ['u-1'],
      allowedEmails: [],
      allowedDeptIds: [],
    });
    assert.equal(normalizedAllowlist.mode, 'allowlist');
    const normalizedPolicy = normalizePermissionsPolicyConfig({
      ...defaultCfg,
      loginAllowlist: {
        mode: 'all_org' as unknown as LoginAllowlistConfig['mode'],
        allowedUserIds: [],
        allowedEmails: [],
        allowedDeptIds: [],
      },
    });
    assert.equal(normalizedPolicy.loginAllowlist.mode, 'allowlist');
    const catalogWithLegacyDefault = createDefaultPermissionsConfig({
      ...SAMPLE_CATALOG,
      defaultPolicy: {
        ...defaultCfg,
        loginAllowlist: {
          mode: 'all_org' as unknown as LoginAllowlistConfig['mode'],
          allowedUserIds: [],
          allowedEmails: [],
          allowedDeptIds: [],
        },
      },
    });
    assert.equal(catalogWithLegacyDefault.loginAllowlist.mode, 'allowlist');

    const coercedLegacy = validateLoginAllowlistUpdate({
      mode: 'all_org',
      allowedUserIds: ['u-delivery'],
      allowedEmails: ['User@Example.com'],
      allowedDeptIds: [],
    });
    assert.equal(coercedLegacy.ok, true);
    if (coercedLegacy.ok) {
      assert.equal(coercedLegacy.value.mode, 'allowlist');
      assert.deepEqual(coercedLegacy.value.allowedEmails, ['user@example.com']);
    }

    const coercedUndefined = validateLoginAllowlistUpdate({
      allowedUserIds: [],
      allowedEmails: [],
      allowedDeptIds: ['alpha_bu'],
    });
    assert.equal(coercedUndefined.ok, true);
    if (coercedUndefined.ok) {
      assert.equal(coercedUndefined.value.mode, 'allowlist');
    }

    for (const badMode of ['bad_mode', null, 123]) {
      const badRes = validateLoginAllowlistUpdate({
        mode: badMode,
        allowedUserIds: [],
        allowedEmails: [],
        allowedDeptIds: [],
      });
      assert.equal(badRes.ok, false);
      if (!badRes.ok) {
        assert.equal(badRes.message, 'loginAllowlist.mode must be "allowlist"');
      }
    }
    assert.equal(
      validatePagePoliciesUpdate(
        {
          defaultPolicy: {
            allowedPages: 'overview',
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
          deptRules: {},
          userOverrides: {},
        },
        SAMPLE_CATALOG,
      ).ok,
      false,
    );
    assert.equal(
      validateDataSourcePoliciesUpdate(
        {
          defaultRules: {
            unknown_source: { mode: 'all' },
          },
          deptRules: {},
          userOverrides: {},
        },
        SAMPLE_CATALOG,
      ).ok,
      false,
    );

    const extResult = validateApiDomainExtension({
      domainId: 'demo',
      slices: [],
      columnWhitelists: {},
      permissionsCatalog: {
        ...SAMPLE_CATALOG,
        dataSources: [
          {
            key: 'orders',
            label: { zh: '订单', en: 'Orders' },
            description: { zh: '说明', en: 'Desc' },
            sliceNames: [''] as unknown as string[],
          },
        ],
      },
      drilldownConfig: {
        lakeGlob: 'dwd/*.json',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'id',
      },
      mcpTools: [],
    } satisfies ApiDomainExtension);
    assert.equal(extResult.ok, false);
    assert.ok(extResult.issues.some((i) => i.code === 'API_EXT_INVALID_PERMISSIONS_DS_SLICE_NAMES'));
  });

  test('FileControlPlaneStore rejects prototype-pollution keys (__proto__, constructor, prototype) in persisted permissionsConfigs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cbi25-proto-guard-'));
    try {
      const { readFileSync, writeFileSync } = await import('node:fs');
      const baseCfg = createDefaultPermissionsConfig(SAMPLE_CATALOG);

      const protoDomainPath = join(dir, 'proto-domain.json');
      const seedStore1 = new FileControlPlaneStore({ filePath: protoDomainPath });
      await seedStore1.savePermissionsConfig('demo', baseCfg, 'u-admin', 'init');
      const raw1 = readFileSync(protoDomainPath, 'utf8');
      writeFileSync(protoDomainPath, raw1.replace('"demo":', '"__proto__":'), 'utf8');
      assert.throws(() => new FileControlPlaneStore({ filePath: protoDomainPath }), /unsafe key "__proto__"/);

      const constructorRulePath = join(dir, 'ctor-rule.json');
      const seedStore2 = new FileControlPlaneStore({ filePath: constructorRulePath });
      await seedStore2.savePermissionsConfig(
        'demo',
        {
          ...baseCfg,
          pagePolicies: {
            ...baseCfg.pagePolicies,
            deptRules: {
              dept_placeholder: baseCfg.pagePolicies.defaultPolicy,
            },
          },
        },
        'u-admin',
        'init',
      );
      const raw2 = readFileSync(constructorRulePath, 'utf8');
      writeFileSync(constructorRulePath, raw2.replace('"dept_placeholder":', '"constructor":'), 'utf8');
      assert.throws(() => new FileControlPlaneStore({ filePath: constructorRulePath }), /unsafe key "constructor"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
