import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  DEFAULT_FALLBACK_ROLE_ID,
  PLATFORM_ADMIN_ROLE_ID,
  type AdminPermissionsRuleMutationResponse,
  type AdminPermissionsSimulateResponse,
  type ApiDomainExtension,
  type AuthUserIdentity,
  type DataSourcePolicyV3,
  type DomainPermissionsCatalog,
  type EffectivePermissionsResponse,
  type PermissionRuleV2,
  type PermissionsPolicyConfig,
} from '@local-bi/contracts';
import {
  BUILTIN_ADMIN_ROLE,
  BUILTIN_DEFAULT_ROLE,
  createDefaultPermissionsConfig,
  createMockIdentityProvider,
  normalizePermissionsPolicyConfig,
  resolveAuthConfigFromEnv,
  resolveEffectivePermissions,
  resolveEffectivePermissionsWithAttribution,
  validatePermissionRuleInput,
} from '../src/auth/index.ts';
import { FileControlPlaneStore, InMemoryControlPlaneStore } from '../src/control-plane/index.ts';
import { InMemoryOrgDirectoryStore } from '../src/org-sync/index.ts';
import { createPlatformServer } from '../src/server/create-platform-server.ts';

const ORIGIN = 'http://127.0.0.1:4299';
const TEST_SECRET = 'cbi100-global-variants-combinator-test-secret-0123456789abcdef';

const GENERIC_CATALOG: DomainPermissionsCatalog = {
  defaultLandingRoute: 'home',
  pages: [
    {
      id: 'home',
      group: 'overview',
      alwaysIncluded: true,
      label: { zh: '首页', en: 'Home' },
      supportsVariableFilter: false,
      variableKeys: [],
    },
    {
      id: 'board-a',
      group: 'core',
      label: { zh: '看板 A', en: 'Board A' },
      supportsVariableFilter: true,
      variableKeys: ['org_dept', 'region'],
      headerBindings: [
        { variableKey: 'org_dept', slot: 'primary', controlType: 'segmented', paramKey: 'dept', requiredForVisibility: true },
        { variableKey: 'region', slot: 'secondary', controlType: 'select', paramKey: 'region', requiredForVisibility: true },
      ],
    },
    {
      id: 'board-b',
      group: 'analytics',
      label: { zh: '看板 B', en: 'Board B' },
      supportsVariableFilter: true,
      variableKeys: ['org_dept'],
      headerBindings: [
        { variableKey: 'org_dept', slot: 'primary', controlType: 'segmented', paramKey: 'dept', requiredForVisibility: true },
      ],
    },
    {
      id: 'board-b-detail',
      group: 'detail',
      derivedFromPages: ['board-b'],
      label: { zh: '看板 B 详情', en: 'Board B Detail' },
    },
    {
      id: 'table-zero',
      group: 'core',
      label: { zh: '零变量数据表', en: 'Zero Var Table' },
      supportsVariableFilter: false,
      variableKeys: [],
      headerBindings: [],
    },
    {
      id: 'table-zero-detail',
      group: 'detail',
      derivedFromPages: ['table-zero'],
      label: { zh: '零变量详情页', en: 'Zero Var Detail' },
    },
    {
      id: 'mixed-detail',
      group: 'detail',
      derivedFromPages: ['table-zero', 'board-b'],
      label: { zh: '混合父页详情', en: 'Mixed Parent Detail' },
    },
    {
      id: 'shared-ab-detail',
      group: 'detail',
      derivedFromPages: ['board-a', 'board-b'],
      label: { zh: 'AB 共享详情', en: 'Shared A/B Detail' },
    },
  ],
  departmentOptions: [
    { key: 'bu_alpha', canonicalId: 'dept_alpha', label: { zh: '事业部 A', en: 'BU Alpha' }, level: 1 },
    { key: 'bu_alpha::team_1', canonicalId: 'dept_a1', label: { zh: '一队', en: 'Team 1' }, level: 2, parentKey: 'bu_alpha' },
    { key: 'bu_alpha::team_2', canonicalId: 'dept_a2', label: { zh: '二队', en: 'Team 2' }, level: 2, parentKey: 'bu_alpha' },
    { key: 'bu_beta', canonicalId: 'dept_beta', label: { zh: '事业部 B', en: 'BU Beta' }, level: 1 },
  ],
  variables: [
    {
      key: 'org_dept',
      kind: 'org_hierarchy',
      label: { zh: '组织部门', en: 'Org Dept' },
      supportedOrgModes: ['self_and_descendants', 'ancestors_self_and_descendants'],
      supportedDynamicBindings: ['user.orgSubtree', 'user.orgAncestorsAndSubtree'],
      nodes: [
        { key: 'bu_alpha', canonicalId: 'dept_alpha', label: { zh: '事业部 A', en: 'BU Alpha' }, level: 1 },
        { key: 'bu_alpha::team_1', canonicalId: 'dept_a1', label: { zh: '一队', en: 'Team 1' }, level: 2, parentKey: 'bu_alpha' },
        { key: 'bu_alpha::team_2', canonicalId: 'dept_a2', label: { zh: '二队', en: 'Team 2' }, level: 2, parentKey: 'bu_alpha' },
        { key: 'bu_beta', canonicalId: 'dept_beta', label: { zh: '事业部 B', en: 'BU Beta' }, level: 1 },
      ],
    },
    {
      key: 'region',
      kind: 'enum',
      label: { zh: '区域', en: 'Region' },
      enumOptions: [
        { value: 'east', label: { zh: '华东', en: 'East' } },
        { value: 'west', label: { zh: '华西', en: 'West' } },
      ],
    },
  ],
  dataSources: [
    {
      key: 'records',
      label: { zh: '业务记录', en: 'Business Records' },
      supportedActions: ['read'],
      fields: [
        {
          key: 'dept',
          label: { zh: '所属部门', en: 'Dept' },
          type: 'org_hierarchy',
          operators: ['org_matches_user', 'org_exact', 'org_self_and_descendants'],
          supportedOrgTreeModes: [
            'exact',
            'self_and_descendants',
            'self_and_ancestors',
            'ancestors_self_and_descendants',
          ],
        },
        {
          key: 'owner_id',
          label: { zh: '负责人', en: 'Owner' },
          type: 'user_id',
          operators: ['is_current_user', 'eq', 'neq', 'in', 'not_in'],
        },
        {
          key: 'reviewer_id',
          label: { zh: '审核人', en: 'Reviewer' },
          type: 'user_id',
          operators: ['is_current_user', 'eq', 'neq', 'in', 'not_in'],
        },
      ],
    },
  ],
};

function makeIdentity(overrides: Partial<AuthUserIdentity> = {}): AuthUserIdentity {
  return {
    userId: 'u_alice',
    displayName: 'Alice',
    email: 'alice@example.test',
    departmentId: 'dept_a1',
    departmentName: '一队',
    ancestorDeptIds: ['dept_alpha'],
    roles: ['platform_user'],
    activeSecurityEpoch: 1,
    permVersion: 1,
    isSynthetic: true,
    ...overrides,
  };
}

function makeBaseConfig(rules: readonly PermissionRuleV2[]): PermissionsPolicyConfig {
  return {
    ...createDefaultPermissionsConfig(GENERIC_CATALOG),
    schemaVersion: 3,
    roles: [
      BUILTIN_DEFAULT_ROLE,
      BUILTIN_ADMIN_ROLE,
      {
        id: 'role_analyst',
        name: 'Analyst',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'role_lead',
        name: 'Lead',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    userRoleAssignments: {
      u_alice: ['role_analyst'],
      u_bob: ['role_analyst', 'role_lead'],
    },
    loginAllowlist: {
      mode: 'allowlist',
      allowedUserIds: ['u_alice', 'u_bob', 'u_no_dept', 'u_admin_assigned'],
      allowedEmails: [],
      allowedDeptIds: [],
    },
    rules,
  };
}

describe('CBI-100 Platform-Generic Global Shared Variants & related_to_me Combinator', () => {
  test('1. globalVariants cascades strictly to declared page variants, honors per-page override, and exposes global_inherit vs page_override attribution', () => {
    const rule: PermissionRuleV2 = {
      id: 'rule_global_demo',
      name: 'Global Variant Rule',
      enabled: true,
      scope: {
        combinator: 'and',
        conditions: [{ dimension: 'role', operator: 'in', values: ['role_analyst'] }],
      },
      globalVariants: {
        org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
        region: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['east'] },
      },
      pageConfigs: {
        'board-a': { variantMode: 'inherit' },
        'board-b': {
          variantMode: 'override',
          variables: {
            org_dept: { mode: 'manual', allowUnfilteredAll: true, manualValues: ['bu_beta'] },
          },
        },
        'table-zero': {},
      },
      dataSourcePolicies: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const config = makeBaseConfig([rule]);
    const sim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity(),
      config,
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
    });
    const eff = resolveEffectivePermissions({
      identity: makeIdentity(),
      config,
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h1',
    });

    // board-a inherits both declared variants: org_dept and region
    assert.deepEqual(sim.pageVariables?.['board-a']?.org_dept?.allowedValues, ['bu_alpha']);
    assert.equal(sim.pageVariables?.['board-a']?.org_dept?.variantSource, 'global_inherit');
    assert.deepEqual(sim.pageVariables?.['board-a']?.region?.allowedValues, ['east']);
    assert.equal(sim.pageVariables?.['board-a']?.region?.variantSource, 'global_inherit');

    // board-b overrides org_dept AND MUST NOT receive undeclared 'region' from globalVariants
    assert.deepEqual(sim.pageVariables?.['board-b']?.org_dept?.allowedValues, ['bu_beta']);
    assert.equal(sim.pageVariables?.['board-b']?.org_dept?.allowUnfilteredAll, true);
    assert.equal(sim.pageVariables?.['board-b']?.org_dept?.variantSource, 'page_override');
    assert.equal(sim.pageVariables?.['board-b']?.region, undefined);

    // derived detail page inherits parent's override and schema constraints
    assert.deepEqual(sim.pageVariables?.['board-b-detail']?.org_dept?.allowedValues, ['bu_beta']);
    assert.equal(sim.pageVariables?.['board-b-detail']?.org_dept?.variantSource, 'page_override');
    assert.equal(sim.pageVariables?.['board-b-detail']?.region, undefined);

    // zero-variable page receives NO pageVariables entry at all
    assert.equal(sim.pageVariables?.['table-zero'], undefined);
    assert.ok(sim.allowedPages.includes('table-zero'));

    // effectivePermissions API parity preserves variantSource
    assert.equal(eff.pageVariables?.['board-a']?.org_dept?.variantSource, 'global_inherit');
    assert.equal(eff.pageVariables?.['board-b']?.org_dept?.variantSource, 'page_override');
    assert.deepEqual(eff.pageVariables?.['board-a']?.region?.allowedValues, ['east']);
    assert.equal(eff.pageVariables?.['board-b']?.region, undefined);
  });

  test('2. Unauthorized pruning, empty globalVariants auto-hide, per-page override rescue, and CBI-91 admin global invariant', () => {
    // 2a. globalVariants with empty pageConfigs grants ZERO non-base pages
    const emptyPagesRule: PermissionRuleV2 = {
      id: 'rule_no_pages',
      name: 'No Pages Rule',
      enabled: true,
      scope: {
        combinator: 'and',
        conditions: [{ dimension: 'role', operator: 'in', values: ['role_analyst'] }],
      },
      globalVariants: {
        org_dept: { mode: 'all', allowUnfilteredAll: true },
      },
      pageConfigs: {},
      dataSourcePolicies: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const resEmptyPages = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([emptyPagesRule]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-empty',
    });
    assert.deepEqual(resEmptyPages.allowedPages, ['home']);
    assert.deepEqual(resEmptyPages.pageVariables, {});

    // 2b. Inheriting dynamic org_dept for user without dept auto-hides board-a, while board-b override survives
    const dynamicGlobalRule: PermissionRuleV2 = {
      id: 'rule_dyn_global',
      name: 'Dynamic Global',
      enabled: true,
      scope: {
        combinator: 'and',
        conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
      },
      globalVariants: {
        org_dept: {
          mode: 'dynamic',
          allowUnfilteredAll: false,
          orgTreeMode: 'self_and_descendants',
          dynamicBinding: 'user.orgSubtree',
        },
        region: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['east'] },
      },
      pageConfigs: {
        'board-a': { variantMode: 'inherit' },
        'board-b': {
          variantMode: 'override',
          variables: {
            org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_beta'] },
          },
        },
      },
      dataSourcePolicies: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const noDeptUser = makeIdentity({
      userId: 'u_no_dept',
      departmentId: '',
      departmentName: '',
      ancestorDeptIds: [],
    });
    const resNoDept = resolveEffectivePermissionsWithAttribution({
      identity: noDeptUser,
      config: makeBaseConfig([dynamicGlobalRule]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
    });
    assert.equal(resNoDept.allowedPages.includes('board-a'), false, 'Empty inherited globalVariant must hide board-a');
    assert.ok(
      resNoDept.hiddenPages?.some((h) => h.pageId === 'board-a' && h.emptyVariableKeys.includes('org_dept')),
    );
    assert.equal(resNoDept.allowedPages.includes('board-b'), true, 'Overridden board-b with valid values must remain visible');
    assert.deepEqual(resNoDept.pageVariables?.['board-b']?.org_dept?.allowedValues, ['bu_beta']);

    // 2c. CBI-91 Admin Global Invariant: admin bypasses restrictive globalVariants completely
    const adminConfig = makeBaseConfig([dynamicGlobalRule]);
    const assignedAdminConfig: PermissionsPolicyConfig = {
      ...adminConfig,
      userRoleAssignments: {
        ...adminConfig.userRoleAssignments,
        u_admin_assigned: [PLATFORM_ADMIN_ROLE_ID],
      },
    };
    const resAdmin = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({ userId: 'u_admin_assigned', departmentId: '', ancestorDeptIds: [] }),
      config: assignedAdminConfig,
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
    });
    assert.equal(resAdmin.isAdmin, true);
    assert.deepEqual(resAdmin.allowedPages, ['*']);
    assert.equal(resAdmin.pagesAttribution.kind, 'admin_bypass');
    assert.deepEqual(resAdmin.pageVariables?.['*']?.org_dept?.allowedValues, ['*']);
  });

  test('3. Multi-rule merge produces global_inherit, page_override, and mixed attributions accurately + backward compat without globalVariants', () => {
    const ruleA: PermissionRuleV2 = {
      id: 'rule_a',
      name: 'Rule A (Global Inherit)',
      enabled: true,
      scope: {
        combinator: 'and',
        conditions: [{ dimension: 'role', operator: 'in', values: ['role_analyst'] }],
      },
      globalVariants: {
        org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
        region: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['east'] },
      },
      pageConfigs: {
        'board-a': { variantMode: 'inherit' },
        'board-b': { variantMode: 'inherit' },
      },
      dataSourcePolicies: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const ruleB: PermissionRuleV2 = {
      id: 'rule_b',
      name: 'Rule B (Mixed & Override All)',
      enabled: true,
      scope: {
        combinator: 'and',
        conditions: [{ dimension: 'role', operator: 'in', values: ['role_lead'] }],
      },
      globalVariants: {
        region: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['west'] },
      },
      pageConfigs: {
        'board-a': {
          variantMode: 'override',
          variables: {
            org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_beta'] },
            region: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['west'] },
          },
        },
        'board-b': {
          variantMode: 'override',
          variables: {
            org_dept: { mode: 'all', allowUnfilteredAll: true },
          },
        },
      },
      dataSourcePolicies: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const bob = makeIdentity({ userId: 'u_bob' });
    const sim = resolveEffectivePermissionsWithAttribution({
      identity: bob,
      config: makeBaseConfig([ruleA, ruleB]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 2,
    });

    // board-a org_dept: Rule A global_inherit (bu_alpha) + Rule B page_override (bu_beta) -> union + 'mixed'
    assert.deepEqual(sim.pageVariables?.['board-a']?.org_dept?.allowedValues, ['bu_alpha', 'bu_beta']);
    assert.equal(sim.pageVariables?.['board-a']?.org_dept?.variantSource, 'mixed');
    // board-b org_dept: Rule A global_inherit (bu_alpha) + Rule B page_override (all) -> all wins -> 'page_override'
    assert.deepEqual(sim.pageVariables?.['board-b']?.org_dept?.allowedValues, ['*']);
    assert.equal(sim.pageVariables?.['board-b']?.org_dept?.variantSource, 'page_override');

    // Backward compat: legacy stored rule WITHOUT globalVariants & WITHOUT variantMode
    const legacyRule: PermissionRuleV2 = {
      id: 'rule_legacy_v2',
      name: 'Legacy Rule',
      enabled: true,
      scope: {
        combinator: 'and',
        conditions: [{ dimension: 'role', operator: 'in', values: ['role_analyst'] }],
      },
      pageConfigs: {
        'board-a': {
          variables: {
            org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
          },
        },
        'board-b': {},
      },
      dataSourcePolicies: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const legacyNormalized = normalizePermissionsPolicyConfig(makeBaseConfig([legacyRule]), GENERIC_CATALOG);
    const legacyRes = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: legacyNormalized,
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-legacy',
    });
    assert.deepEqual(legacyRes.pageVariables?.['board-a']?.org_dept?.allowedValues, ['bu_alpha']);
    assert.deepEqual(legacyRes.pageVariables?.['board-b']?.org_dept?.allowedValues, ['*']);
  });

  test('4. related_to_me combinator ("or" default vs "and") in resolver, validation, and store round-trip', async () => {
    const makeRelatedRule = (combinator?: 'or' | 'and'): PermissionRuleV2 => ({
      id: `rule_rel_${combinator ?? 'default'}`,
      name: `Related ${combinator ?? 'default'}`,
      enabled: true,
      scope: {
        combinator: 'and',
        conditions: [{ dimension: 'role', operator: 'in', values: ['role_analyst'] }],
      },
      pageConfigs: {},
      dataSourcePolicies: {
        records: {
          enabled: true,
          actions: ['read'],
          recordScope: {
            kind: 'related_to_me',
            ...(combinator !== undefined ? { combinator } : {}),
            targets: [
              { kind: 'user_field', field: 'owner_id' },
              { kind: 'org_field', field: 'dept', orgTreeMode: 'self_and_descendants' },
            ],
          },
        },
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    // Default (omitted) and explicit 'or' -> 2 separate OR-able clauses
    const effDefault = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([makeRelatedRule(undefined)]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-or-default',
    });
    const effOr = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([makeRelatedRule('or')]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-or',
    });
    assert.equal(effDefault.dataSources.records?.recordScopeKind, 'related_to_me');
    assert.equal(effDefault.dataSources.records?.relatedToMeCombinator, 'or');
    assert.equal(effDefault.dataSources.records?.expressions?.length, 2);
    assert.deepEqual(
      effOr.dataSources.records?.expressions?.map((c) => ({
        combinator: c.combinator,
        conditions: c.conditions,
      })),
      effDefault.dataSources.records?.expressions?.map((c) => ({
        combinator: c.combinator,
        conditions: c.conditions,
      })),
    );
    assert.equal(effOr.dataSources.records?.relatedToMeCombinator, 'or');

    // Explicit 'and' -> 1 conjunctive clause containing BOTH conditions
    const effAnd = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([makeRelatedRule('and')]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-and',
    });
    assert.equal(effAnd.dataSources.records?.allowed, true);
    assert.equal(effAnd.dataSources.records?.recordScopeKind, 'related_to_me');
    assert.equal(effAnd.dataSources.records?.relatedToMeCombinator, 'and');
    assert.equal(effAnd.dataSources.records?.expressions?.length, 1);
    assert.equal(effAnd.dataSources.records?.expressions?.[0]?.combinator, 'all');
    assert.equal(effAnd.dataSources.records?.expressions?.[0]?.conditions.length, 2);

    // User with no department: 'or' still matches via owner_id, while 'and' fails closed!
    const noDeptUser = makeIdentity({ departmentId: '', departmentName: '', ancestorDeptIds: [] });
    const effOrNoDept = resolveEffectivePermissions({
      identity: noDeptUser,
      config: makeBaseConfig([makeRelatedRule('or')]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-or-nodept',
    });
    const effAndNoDept = resolveEffectivePermissions({
      identity: noDeptUser,
      config: makeBaseConfig([makeRelatedRule('and')]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-and-nodept',
    });
    assert.equal(effOrNoDept.dataSources.records?.allowed, true);
    assert.equal(effAndNoDept.dataSources.records?.allowed, false);

    // Validation checks
    const invalidCombinator = validatePermissionRuleInput(
      {
        name: 'Bad Combinator',
        scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['role_analyst'] }] },
        pageConfigs: {},
        dataSourcePolicies: {
          records: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'related_to_me',
              combinator: 'xor',
              targets: [{ kind: 'user_field', field: 'owner_id' }],
            },
          },
        },
      },
      { catalog: GENERIC_CATALOG, validRoleIds: new Set(['role_analyst']) },
    );
    assert.equal(invalidCombinator.ok, false);

    const invalidGlobalVarKey = validatePermissionRuleInput(
      {
        name: 'Bad Global Var',
        scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['role_analyst'] }] },
        globalVariants: { nonexistent_var: { mode: 'all', allowUnfilteredAll: true } },
        pageConfigs: {},
        dataSourcePolicies: {},
      },
      { catalog: GENERIC_CATALOG, validRoleIds: new Set(['role_analyst']) },
    );
    assert.equal(invalidGlobalVarKey.ok, false);

    const invalidZeroVarOverride = validatePermissionRuleInput(
      {
        name: 'Bad Zero Var Override',
        scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['role_analyst'] }] },
        pageConfigs: { 'table-zero': { variantMode: 'override' } },
        dataSourcePolicies: {},
      },
      { catalog: GENERIC_CATALOG, validRoleIds: new Set(['role_analyst']) },
    );
    assert.equal(invalidZeroVarOverride.ok, false);

    // FileControlPlaneStore & InMemoryControlPlaneStore round-trip
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi100-store-'));
    try {
      const ruleCombined: PermissionRuleV2 = {
        ...makeRelatedRule('and'),
        id: 'rule_roundtrip',
        globalVariants: {
          org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
        },
        pageConfigs: {
          'board-a': { variantMode: 'inherit' },
          'board-b': {
            variantMode: 'override',
            variables: { org_dept: { mode: 'all', allowUnfilteredAll: true } },
          },
        },
      };
      const fileStore = new FileControlPlaneStore({
        filePath: join(tmpDir, 'control-plane.json'),
      });
      const memStore = new InMemoryControlPlaneStore();
      const toSave = makeBaseConfig([ruleCombined]);
      await fileStore.savePermissionsConfig('generic-test', toSave, 'u_admin', 'cbi100-save');
      await memStore.savePermissionsConfig('generic-test', toSave, 'u_admin', 'cbi100-save');

      const reloadedFileStore = new FileControlPlaneStore({
        filePath: join(tmpDir, 'control-plane.json'),
      });
      const loadedFile = await reloadedFileStore.getPermissionsConfig('generic-test');
      const loadedMem = await memStore.getPermissionsConfig('generic-test');
      for (const loaded of [loadedFile, loadedMem]) {
        assert.ok(loaded);
        const savedRule = loaded.rules?.find((r) => r.id === 'rule_roundtrip');
        assert.ok(savedRule);
        assert.deepEqual(savedRule.globalVariants?.org_dept?.manualValues, ['bu_alpha']);
        assert.equal(savedRule.pageConfigs['board-a']?.variantMode, 'inherit');
        assert.equal(savedRule.pageConfigs['board-b']?.variantMode, 'override');
        const ds = savedRule.dataSourcePolicies.records;
        assert.ok(ds && 'recordScope' in ds && ds.recordScope.kind === 'related_to_me');
        assert.equal(ds.recordScope.combinator, 'and');
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('5. HTTP CRUD lifecycle (/api/admin/permissions/rules -> /simulate -> /permissions/effective) round-trips globalVariants & related_to_me combinator', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi100-http-'));
    try {
      const store = new FileControlPlaneStore({
        filePath: join(tmpDir, 'control-plane.json'),
      });
      const orgStore = new InMemoryOrgDirectoryStore();
      orgStore.upsertDepartment({
        deptId: 'dept_root',
        name: 'Root',
        parentDeptId: null,
        ancestorDeptIds: ['dept_root'],
        externalProvider: 'mock',
        externalId: 'dept_root',
        isDeleted: false,
        lastEventTs: 1,
        lastEventId: 'ev-root',
        unresolvedParent: false,
      });
      orgStore.upsertDepartment({
        deptId: 'dept_alpha',
        name: 'BU Alpha',
        parentDeptId: 'dept_root',
        ancestorDeptIds: ['dept_root', 'dept_alpha'],
        externalProvider: 'mock',
        externalId: 'dept_alpha',
        isDeleted: false,
        lastEventTs: 1,
        lastEventId: 'ev-alpha',
        unresolvedParent: false,
      });
      orgStore.upsertDepartment({
        deptId: 'dept_a1',
        name: 'Team 1',
        parentDeptId: 'dept_alpha',
        ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
        externalProvider: 'mock',
        externalId: 'dept_a1',
        isDeleted: false,
        lastEventTs: 1,
        lastEventId: 'ev-a1',
        unresolvedParent: false,
      });

      const provider = createMockIdentityProvider();
      for (const persona of provider.listSyntheticPersonas?.() ?? []) {
        const id = provider.resolvePersonaIdentity(persona.personaId);
        if (!id) continue;
        const isAnalyst = persona.personaId === 'synth-analyst';
        orgStore.upsertUser({
          userId: id.userId,
          displayName: id.displayName,
          primaryDeptId: isAnalyst ? 'dept_a1' : id.departmentId,
          deptIds: isAnalyst ? ['dept_a1'] : [id.departmentId],
          ancestorDeptIds: isAnalyst ? ['dept_root', 'dept_alpha', 'dept_a1'] : [...id.ancestorDeptIds],
          roles: [...id.roles],
          status: 'active',
          permVersion: 1,
          isSynthetic: true,
          lastEventTs: 1,
          lastEventId: `ev-${id.userId}`,
          externalProvider: 'mock',
          externalSubjectId: id.externalSubjectId ?? id.userId,
          attributes: {
            ...(id.email ? { email: id.email } : {}),
            roles: [...id.roles],
            isSynthetic: true,
          },
        });
      }

      const authConfig = resolveAuthConfigFromEnv({
        AUTH_ENABLED: 'true',
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
        AUTH_ALLOW_MOCK_LOGIN: 'true',
      });
      const extension: ApiDomainExtension = {
        domainId: 'generic-test',
        slices: [],
        columnWhitelists: {},
        cerbos: {
          domainId: 'generic-test',
          defaultMenus: ['home'],
          policies: [],
        },
        permissionsCatalog: GENERIC_CATALOG,
        drilldownConfig: {
          lakeGlob: 'ads/empty.json',
          searchDocColumn: '_search_doc',
          defaultOrderBy: 'id ASC',
        },
        mcpTools: [],
      };
      const server = createPlatformServer({
        auth: { config: authConfig, provider },
        controlPlane: { store },
        orgSync: { store: orgStore },
        domainExtension: extension,
        lakeRoot: tmpDir,
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const loginAsPersona = async (personaId: string): Promise<string> => {
        const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', origin: ORIGIN },
          body: JSON.stringify({ personaId }),
        });
        assert.equal(res.status, 200);
        const cookie = res.headers.get('set-cookie');
        assert.ok(cookie);
        const match = cookie.match(/bi_sid=[^;]+/);
        assert.ok(match);
        return match[0];
      };

      try {
        const adminCookie = await loginAsPersona('synth-admin');
        const allowRes = await fetch(`${baseUrl}/api/admin/permissions/login-allowlist`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie: adminCookie, origin: ORIGIN },
          body: JSON.stringify({
            mode: 'allowlist',
            allowedUserIds: ['usr_synth_analyst'],
            allowedEmails: [],
            allowedDeptIds: [],
          }),
        });
        assert.equal(allowRes.status, 200);

        const createRes = await fetch(`${baseUrl}/api/admin/permissions/rules`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: adminCookie, origin: ORIGIN },
          body: JSON.stringify({
            name: 'HTTP Global & AND Rule',
            enabled: true,
            scope: {
              combinator: 'and',
              conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
            },
            globalVariants: {
              org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
              region: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['east'] },
            },
            pageConfigs: {
              'board-a': { variantMode: 'inherit' },
              'board-b': {
                variantMode: 'override',
                variables: {
                  org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_beta'] },
                },
              },
            },
            dataSourcePolicies: {
              records: {
                enabled: true,
                actions: ['read'],
                recordScope: {
                  kind: 'related_to_me',
                  combinator: 'and',
                  targets: [
                    { kind: 'user_field', field: 'owner_id' },
                    { kind: 'org_field', field: 'dept', orgTreeMode: 'self_and_descendants' },
                  ],
                },
              },
            },
          }),
        });
        assert.equal(createRes.status, 201);
        const createdBody = (await createRes.json()) as AdminPermissionsRuleMutationResponse;
        assert.equal(createdBody.ok, true);
        assert.deepEqual(createdBody.rule?.globalVariants?.org_dept?.manualValues, ['bu_alpha']);

        const simRes = await fetch(`${baseUrl}/api/admin/permissions/simulate?userId=usr_synth_analyst`, {
          headers: { cookie: adminCookie },
        });
        assert.equal(simRes.status, 200);
        const simBody = (await simRes.json()) as AdminPermissionsSimulateResponse;
        assert.equal(simBody.simulation.pageVariables?.['board-a']?.org_dept?.variantSource, 'global_inherit');
        assert.deepEqual(simBody.simulation.pageVariables?.['board-a']?.org_dept?.allowedValues, ['bu_alpha']);
        assert.equal(simBody.simulation.pageVariables?.['board-b']?.org_dept?.variantSource, 'page_override');
        assert.deepEqual(simBody.simulation.pageVariables?.['board-b']?.org_dept?.allowedValues, ['bu_beta']);
        assert.equal(simBody.simulation.dataSources.records?.relatedToMeCombinator, 'and');
        assert.equal(simBody.simulation.dataSources.records?.expressions?.length, 1);

        const analystCookie = await loginAsPersona('synth-analyst');
        const effRes = await fetch(`${baseUrl}/api/permissions/effective`, {
          headers: { cookie: analystCookie },
        });
        assert.equal(effRes.status, 200);
        const effBody = (await effRes.json()) as EffectivePermissionsResponse;
        assert.equal(effBody.pageVariables?.['board-a']?.org_dept?.variantSource, 'global_inherit');
        assert.equal(effBody.pageVariables?.['board-b']?.org_dept?.variantSource, 'page_override');
        assert.equal(effBody.dataSources.records?.relatedToMeCombinator, 'and');
        assert.equal(effBody.dataSources.records?.expressions?.length, 1);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('6. Carbon CR regressions: derived detail page isolation from zero-var/non-declaring parents (P1) & multi-rule related_to_me combinator algebra (P2)', () => {
    // P1-a: User with NO org dept granted table-zero + board-b (inherit dynamic org_dept).
    // board-b is hidden, but table-zero, table-zero-detail, and mixed-detail MUST remain allowed!
    const noDeptUser = makeIdentity({ departmentId: '', departmentName: '', ancestorDeptIds: [] });
    const ruleZeroAndDynamic: PermissionRuleV2 = {
      id: 'r_zero_dyn',
      name: 'Zero Table + Dynamic Global',
      enabled: true,
      scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['role_analyst'] }] },
      globalVariants: {
        org_dept: {
          mode: 'dynamic',
          allowUnfilteredAll: false,
          orgTreeMode: 'self_and_descendants',
          dynamicBinding: 'user.orgSubtree',
        },
      },
      pageConfigs: {
        'table-zero': {},
        'board-b': { variantMode: 'inherit' },
      },
      dataSourcePolicies: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const simNoDept = resolveEffectivePermissionsWithAttribution({
      identity: noDeptUser,
      config: makeBaseConfig([ruleZeroAndDynamic]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
    });
    assert.equal(simNoDept.allowedPages.includes('board-b'), false);
    assert.equal(simNoDept.allowedPages.includes('table-zero'), true);
    assert.equal(simNoDept.allowedPages.includes('table-zero-detail'), true);
    assert.equal(simNoDept.allowedPages.includes('mixed-detail'), true);
    assert.equal(
      (simNoDept.hiddenPages ?? []).some((h) => h.pageId === 'table-zero-detail' || h.pageId === 'mixed-detail'),
      false,
    );

    // P1-b: Parity between inherit globalVariants and per-page override on mixed-detail (table-zero + board-b)
    const ruleMixedInherit: PermissionRuleV2 = {
      ...ruleZeroAndDynamic,
      id: 'r_mixed_inherit',
      globalVariants: {
        org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
      },
      pageConfigs: {
        'table-zero': {},
        'board-b': { variantMode: 'inherit' },
      },
    };
    const ruleMixedOverride: PermissionRuleV2 = {
      ...ruleZeroAndDynamic,
      id: 'r_mixed_override',
      globalVariants: undefined,
      pageConfigs: {
        'table-zero': {},
        'board-b': {
          variantMode: 'override',
          variables: {
            org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
          },
        },
      },
    };
    const effMixedInherit = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([ruleMixedInherit]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-mi',
    });
    const effMixedOverride = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([ruleMixedOverride]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-mo',
    });
    assert.equal(effMixedInherit.pageVariables?.['table-zero-detail'], undefined);
    assert.deepEqual(
      effMixedInherit.pageVariables?.['mixed-detail']?.org_dept?.allowedValues,
      ['*'],
      'Zero-variable parent table-zero must keep mixed-detail unrestricted, matching override parity',
    );
    assert.deepEqual(
      effMixedInherit.pageVariables?.['mixed-detail']?.org_dept?.allowedValues,
      effMixedOverride.pageVariables?.['mixed-detail']?.org_dept?.allowedValues,
    );

    // P1-c: Multi-variable catalog where board-b does NOT declare 'region' while board-a declares ['org_dept', 'region']
    const ruleBoardBOnly: PermissionRuleV2 = {
      ...ruleZeroAndDynamic,
      id: 'r_b_only',
      globalVariants: {
        org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
        region: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['east'] },
      },
      pageConfigs: {
        'board-b': { variantMode: 'inherit' },
      },
    };
    const effBoardBOnly = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([ruleBoardBOnly]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-bonly',
    });
    assert.equal(
      effBoardBOnly.pageVariables?.['shared-ab-detail']?.region,
      undefined,
      'shared-ab-detail via board-b only must NOT receive undeclared globalVariants.region',
    );
    assert.deepEqual(
      effBoardBOnly.pageVariables?.['shared-ab-detail']?.org_dept?.allowedValues,
      ['bu_alpha'],
    );

    const ruleBothAB: PermissionRuleV2 = {
      ...ruleBoardBOnly,
      id: 'r_both_ab',
      pageConfigs: {
        'board-a': { variantMode: 'inherit' },
        'board-b': { variantMode: 'inherit' },
      },
    };
    const effBothAB = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([ruleBothAB]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-bothab',
    });
    assert.deepEqual(
      effBothAB.pageVariables?.['shared-ab-detail']?.region?.allowedValues,
      ['*'],
      'board-b does not declare region, so unioning with board-a keeps shared-ab-detail region unrestricted',
    );
    assert.deepEqual(
      effBothAB.pageVariables?.['shared-ab-detail']?.org_dept?.allowedValues,
      ['bu_alpha'],
    );

    // P1-d (Round 2): Wildcard pageConfigs['*'] must resolve derived detail pages per surviving parent,
    // honoring zero-variable parents, non-declaring parents, and parent per-page overrides!
    const ruleWildcardInherit: PermissionRuleV2 = {
      ...ruleZeroAndDynamic,
      id: 'r_wc_inherit',
      globalVariants: {
        org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
        region: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['east'] },
      },
      pageConfigs: {
        '*': { variantMode: 'inherit' },
      },
    };
    const effWcInherit = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([ruleWildcardInherit]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-wc-inherit',
    });
    assert.deepEqual(
      effWcInherit.pageVariables?.['mixed-detail']?.org_dept?.allowedValues,
      ['*'],
      'Wildcard inherit must honor zero-var parent table-zero on mixed-detail',
    );
    assert.deepEqual(
      effWcInherit.pageVariables?.['shared-ab-detail']?.region?.allowedValues,
      ['*'],
      'Wildcard inherit must honor non-declaring parent board-b on shared-ab-detail',
    );

    const ruleWildcardWithParentOverride: PermissionRuleV2 = {
      ...ruleZeroAndDynamic,
      id: 'r_wc_parent_override',
      globalVariants: {
        org_dept: {
          mode: 'dynamic',
          allowUnfilteredAll: false,
          orgTreeMode: 'self_and_descendants',
          dynamicBinding: 'user.orgSubtree',
        },
      },
      pageConfigs: {
        '*': { variantMode: 'inherit' },
        'board-b': {
          variantMode: 'override',
          variables: {
            org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_beta'] },
          },
        },
      },
    };
    const simWcNoDept = resolveEffectivePermissionsWithAttribution({
      identity: noDeptUser,
      config: makeBaseConfig([ruleWildcardWithParentOverride]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
    });
    assert.equal(simWcNoDept.allowedPages.includes('board-b'), true);
    assert.equal(simWcNoDept.allowedPages.includes('board-b-detail'), true);
    assert.equal(simWcNoDept.allowedPages.includes('mixed-detail'), true);
    assert.equal(simWcNoDept.allowedPages.includes('shared-ab-detail'), true);
    assert.deepEqual(
      simWcNoDept.pageVariables?.['board-b-detail']?.org_dept?.allowedValues,
      ['bu_beta'],
    );
    assert.equal(
      simWcNoDept.pageVariables?.['board-b-detail']?.org_dept?.variantSource,
      'page_override',
    );

    const simWcAlice = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity(),
      config: makeBaseConfig([ruleWildcardWithParentOverride]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
    });
    assert.deepEqual(
      simWcAlice.pageVariables?.['board-b-detail']?.org_dept?.allowedValues,
      ['bu_beta'],
      'board-b-detail must inherit board-b override rather than wildcard globalVariants',
    );
    assert.equal(
      simWcAlice.pageVariables?.['board-b-detail']?.org_dept?.variantSource,
      'page_override',
    );

    // P2: Multi-rule related_to_me combinator algebra across OR-unioned rules
    const makeMultiRule = (
      id: string,
      targets: Extract<DataSourcePolicyV3['recordScope'], { readonly kind: 'related_to_me' }>['targets'],
      combinator?: 'or' | 'and',
    ): PermissionRuleV2 => ({
      id,
      name: id,
      enabled: true,
      scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['role_analyst'] }] },
      pageConfigs: {},
      dataSourcePolicies: {
        records: {
          enabled: true,
          actions: ['read'],
          recordScope: {
            kind: 'related_to_me',
            ...(combinator !== undefined ? { combinator } : {}),
            targets,
          },
        },
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const tOwner = { kind: 'user_field' as const, field: 'owner_id' };
    const tReviewer = { kind: 'user_field' as const, field: 'reviewer_id' };
    const tDept = { kind: 'org_field' as const, field: 'dept', orgTreeMode: 'self_and_descendants' as const };

    // (owner AND dept) OR reviewer -> mixed DNF -> relatedToMeCombinator MUST be undefined (NOT 'and')
    const effAndPlusSingle = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([
        makeMultiRule('r1', [tOwner, tDept], 'and'),
        makeMultiRule('r2', [tReviewer]),
      ]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-and-single',
    });
    assert.equal(effAndPlusSingle.dataSources.records?.recordScopeKind, 'related_to_me');
    assert.equal(effAndPlusSingle.dataSources.records?.relatedToMeCombinator, undefined);
    assert.equal(effAndPlusSingle.dataSources.records?.expressions?.length, 2);

    // (owner AND dept) OR (reviewer AND dept) -> distinct AND rules OR-merged -> undefined (NOT 'and')
    const effTwoDistinctAnds = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([
        makeMultiRule('r1', [tOwner, tDept], 'and'),
        makeMultiRule('r2', [tReviewer, tDept], 'and'),
      ]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-two-ands',
    });
    assert.equal(effTwoDistinctAnds.dataSources.records?.relatedToMeCombinator, undefined);
    assert.equal(effTwoDistinctAnds.dataSources.records?.expressions?.length, 2);

    // (owner AND dept) OR (dept AND owner) -> identical conjunctive target set -> 'and'
    const effIdenticalAnds = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([
        makeMultiRule('r1', [tOwner, tDept], 'and'),
        makeMultiRule('r2', [tDept, tOwner], 'and'),
      ]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-same-ands',
    });
    assert.equal(effIdenticalAnds.dataSources.records?.relatedToMeCombinator, 'and');
    assert.ok(
      effIdenticalAnds.dataSources.records?.expressions?.every(
        (c) => c.combinator === 'all' && c.conditions.length === 2,
      ),
    );
    const effExactDupAnds = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([
        makeMultiRule('r1', [tOwner, tDept], 'and'),
        makeMultiRule('r2', [tOwner, tDept], 'and'),
      ]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-exact-dup-ands',
    });
    assert.equal(effExactDupAnds.dataSources.records?.relatedToMeCombinator, 'and');
    assert.equal(effExactDupAnds.dataSources.records?.expressions?.length, 1);

    // (owner OR dept) OR reviewer -> pure associative OR -> 'or'
    const effPureOrUnion = resolveEffectivePermissions({
      identity: makeIdentity(),
      config: makeBaseConfig([
        makeMultiRule('r1', [tOwner, tDept], 'or'),
        makeMultiRule('r2', [tReviewer]),
      ]),
      catalog: GENERIC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'h-pure-or',
    });
    assert.equal(effPureOrUnion.dataSources.records?.relatedToMeCombinator, 'or');
  });
});
