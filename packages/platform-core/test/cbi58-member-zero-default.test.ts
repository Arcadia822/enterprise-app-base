import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  DEFAULT_FALLBACK_ROLE_ID,
  type AuthUserIdentity,
  type DomainPermissionsCatalog,
  type PermissionsPolicyConfig,
} from '@local-bi/contracts';
import {
  BUILTIN_DEFAULT_ROLE,
  createDefaultPermissionsConfig,
  normalizePermissionsPolicyConfig,
  resolveEffectivePermissions,
  resolveEffectivePermissionsWithAttribution,
  validateDataSourcePoliciesUpdate,
  validateRoleCreateInput,
  validateRoleUpdateInput,
} from '../src/auth/permissions-resolver.ts';

const TEST_CATALOG: DomainPermissionsCatalog = {
  pages: [
    { id: 'overview-today', group: 'overview', label: { zh: '今日概览', en: 'Today' }, supportsVariableFilter: true },
    { id: 'activities', group: 'core', label: { zh: '动态', en: 'Activities' }, alwaysIncluded: true, supportsVariableFilter: true },
    { id: 'projects', group: 'core', label: { zh: '项目', en: 'Projects' }, supportsVariableFilter: true },
    { id: 'departments', group: 'core', label: { zh: '部门', en: 'Departments' }, supportsVariableFilter: true },
  ],
  departmentOptions: [
    { key: 'china', canonicalId: 'dept_china', label: { zh: '中国区', en: 'China' }, level: 1, aliases: ['china'] },
  ],
  dataSources: [
    { key: 'contracts', label: { zh: '项目与合同明细', en: 'Contracts' }, description: { zh: '合同明细', en: 'Contracts' } },
    { key: 'collections', label: { zh: '回款明细', en: 'Collections' }, description: { zh: '回款明细', en: 'Collections' } },
    { key: 'expenses', label: { zh: '一般支出明细', en: 'Expenses' }, description: { zh: '支出明细', en: 'Expenses' } },
  ],
};

function makeIdentity(overrides: Partial<AuthUserIdentity> = {}): AuthUserIdentity {
  return {
    userId: 'usr_member_1',
    displayName: '普通成员',
    email: 'member1@example.test',
    departmentId: 'dept_china',
    departmentName: '中国区',
    ancestorDeptIds: ['dept_china'],
    roles: ['platform_user'],
    activeSecurityEpoch: 1,
    permVersion: 1,
    externalProvider: 'feishu',
    externalSubjectId: 'ou_member_1',
    ...overrides,
  };
}

describe('CBI-58 Built-in Member Role & Fail-Closed Zero Default Permissions', () => {
  test('1. BUILTIN_DEFAULT_ROLE is named "成员" with id "__default__" and omitted description', () => {
    assert.equal(BUILTIN_DEFAULT_ROLE.id, DEFAULT_FALLBACK_ROLE_ID);
    assert.equal(BUILTIN_DEFAULT_ROLE.id, '__default__');
    assert.equal(BUILTIN_DEFAULT_ROLE.name, '成员');
    assert.equal(BUILTIN_DEFAULT_ROLE.description, undefined);
    assert.equal(BUILTIN_DEFAULT_ROLE.isBuiltin, true);
  });

  test('2. normalizePermissionsPolicyConfig migrates legacy "默认兜底角色" name & description to "成员" while preserving id __default__ and builtin protection', () => {
    const legacyConfig: PermissionsPolicyConfig = {
      schemaVersion: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      updatedBy: 'admin_1',
      revision: 5,
      roles: [
        {
          id: DEFAULT_FALLBACK_ROLE_ID,
          name: '默认兜底角色',
          description: '未分配任何自定义角色时的兜底权限角色',
          isBuiltin: true,
          createdAt: '2025-01-01T00:00:00.000Z',
          updatedAt: '2025-01-01T00:00:00.000Z',
        },
        {
          id: 'role_sales',
          name: '客户经理',
          description: '销售与客户管理',
          createdAt: '2025-02-01T00:00:00.000Z',
          updatedAt: '2025-02-01T00:00:00.000Z',
        },
      ],
      userRoleAssignments: { usr_a: ['role_sales'] },
      loginAllowlist: { mode: 'allowlist', allowedUserIds: ['usr_a'], allowedEmails: [], allowedDeptIds: [] },
      pagePolicies: {
        defaultPolicy: undefined as unknown as PermissionsPolicyConfig['pagePolicies']['defaultPolicy'],
        roleRules: {},
        deptRules: {},
        userOverrides: {},
      },
      dataSourcePolicies: {
        defaultRules: {},
        roleRules: {},
        deptRules: {},
        userOverrides: {},
      },
    };

    const normalized = normalizePermissionsPolicyConfig(legacyConfig);
    const builtin = normalized.roles?.find((r) => r.id === DEFAULT_FALLBACK_ROLE_ID);
    assert.ok(builtin, 'Built-in __default__ role must be present');
    assert.equal(builtin.id, '__default__');
    assert.equal(builtin.name, '成员');
    assert.equal(builtin.description, undefined);
    assert.equal(builtin.isBuiltin, true);

    const custom = normalized.roles?.find((r) => r.id === 'role_sales');
    assert.equal(custom?.name, '客户经理');

    assert.deepEqual(normalized.pagePolicies.defaultPolicy, {
      allowedPages: [],
      variables: {
        mode: 'manual',
        allowUnfilteredAll: false,
        manualValues: [],
      },
    });

    const updateBuiltin = validateRoleUpdateInput(
      { name: '改名尝试', description: '' },
      DEFAULT_FALLBACK_ROLE_ID,
      normalized.roles ?? [],
    );
    assert.equal(updateBuiltin.ok, false);
    if (!updateBuiltin.ok) {
      assert.equal(updateBuiltin.code, 'BUILTIN_ROLE_PROTECTED');
    }

    for (const reservedName of ['成员', 'Member', '默认兜底角色', 'Default Fallback Role']) {
      const createRes = validateRoleCreateInput({ name: reservedName }, normalized.roles ?? []);
      assert.equal(createRes.ok, false, `Creating custom role named "${reservedName}" must be rejected`);
      const renameRes = validateRoleUpdateInput(
        { name: reservedName },
        'role_sales',
        normalized.roles ?? [],
      );
      assert.equal(renameRes.ok, false, `Renaming custom role to "${reservedName}" must be rejected`);
    }
  });

  test('3. createDefaultPermissionsConfig sets zero configurable pages & all dataSources denied, while resolveEffectivePermissions keeps activities landing page and preserves adminBypass/guest', () => {
    const defaultConfig = createDefaultPermissionsConfig(TEST_CATALOG);

    assert.deepEqual(defaultConfig.pagePolicies.defaultPolicy, {
      allowedPages: [],
      variables: {
        mode: 'manual',
        allowUnfilteredAll: false,
        manualValues: [],
      },
    });
    for (const ds of TEST_CATALOG.dataSources) {
      assert.deepEqual(defaultConfig.dataSourcePolicies.defaultRules[ds.key], { mode: 'denied' });
    }

    const memberConfig: PermissionsPolicyConfig = {
      ...defaultConfig,
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: ['usr_member_1'],
        allowedEmails: [],
        allowedDeptIds: [],
      },
    };
    const memberPerm = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: memberConfig,
      catalog: TEST_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'hash_member_1',
    });
    assert.equal(memberPerm.loginAllowed, true);
    assert.deepEqual(memberPerm.allowedPages, ['activities']);
    assert.deepEqual(memberPerm.variables, {
      mode: 'manual',
      allowUnfilteredAll: false,
      allowedValues: [],
    });
    for (const ds of TEST_CATALOG.dataSources) {
      assert.deepEqual(memberPerm.dataSources[ds.key], {
        allowed: false,
        mode: 'denied',
        allowedValues: [],
        enabled: false,
        actions: [],
      });
    }

    const configWithMissingDsRule: PermissionsPolicyConfig = {
      ...memberConfig,
      dataSourcePolicies: {
        ...memberConfig.dataSourcePolicies,
        defaultRules: {
          contracts: { mode: 'all' },
        },
      },
    };
    const missingDsSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity(),
      config: configWithMissingDsRule,
      catalog: TEST_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 2,
    });
    assert.equal(missingDsSim.dataSources.contracts?.allowed, true);
    assert.deepEqual(missingDsSim.dataSources.collections, {
      allowed: false,
      mode: 'denied',
      allowedValues: [],
      enabled: false,
      actions: [],
      attribution: { kind: 'implicit_default' },
    });
    assert.deepEqual(missingDsSim.dataSources.expenses, {
      allowed: false,
      mode: 'denied',
      allowedValues: [],
      enabled: false,
      actions: [],
      attribution: { kind: 'implicit_default' },
    });

    const adminSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({ userId: 'usr_admin', roles: ['platform_admin'] }),
      config: memberConfig,
      catalog: TEST_CATALOG,
      isAdmin: true,
      isGuest: false,
      policyRevision: 1,
    });
    assert.equal(adminSim.isAdmin, true);
    assert.deepEqual(adminSim.allowedPages, ['*']);
    assert.equal(adminSim.pagesAttribution.kind, 'admin_bypass');
    assert.equal(adminSim.variables.mode, 'all');
    for (const ds of TEST_CATALOG.dataSources) {
      assert.equal(adminSim.dataSources[ds.key]?.allowed, true);
      assert.equal(adminSim.dataSources[ds.key]?.mode, 'all');
      assert.equal(adminSim.dataSources[ds.key]?.attribution.kind, 'admin_bypass');
    }

    const guestSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({ userId: 'guest', isGuest: true, roles: ['platform_user'] }),
      config: memberConfig,
      catalog: TEST_CATALOG,
      isAdmin: false,
      isGuest: true,
      policyRevision: 1,
    });
    assert.equal(guestSim.isGuest, true);
    assert.deepEqual(guestSim.allowedPages, ['*']);
    assert.equal(guestSim.pagesAttribution.kind, 'guest_bypass');
    for (const ds of TEST_CATALOG.dataSources) {
      assert.equal(guestSim.dataSources[ds.key]?.allowed, true);
      assert.equal(guestSim.dataSources[ds.key]?.mode, 'all');
      assert.equal(guestSim.dataSources[ds.key]?.attribution.kind, 'guest_bypass');
    }

    const validatedEmptyDefaults = validateDataSourcePoliciesUpdate(
      { defaultRules: {}, roleRules: {} },
      TEST_CATALOG,
    );
    assert.equal(validatedEmptyDefaults.ok, true);
    if (validatedEmptyDefaults.ok) {
      for (const ds of TEST_CATALOG.dataSources) {
        assert.deepEqual(
          validatedEmptyDefaults.value.defaultRules[ds.key],
          { mode: 'denied' },
          `Omitted defaultRules.${ds.key} must backfill to fail-closed denied`,
        );
      }
    }
  });
});
