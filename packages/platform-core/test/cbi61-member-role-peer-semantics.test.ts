import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  DEFAULT_FALLBACK_ROLE_ID,
  type AdminPermissionsConfigResponse,
  type AdminPermissionsRoleMutationResponse,
  type AdminPermissionsRolesResponse,
  type AdminPermissionsSimulateResponse,
  type ApiDomainExtension,
  type AuthUserIdentity,
  type ColumnWhitelist,
  type DomainCerbosPolicyBundle,
  type DomainPermissionsCatalog,
  type EffectivePermissionsResponse,
  type PermissionRuleV2,
  type PermissionsPolicyConfig,
} from '@local-bi/contracts';
import {
  BUILTIN_DEFAULT_ROLE,
  createDefaultPermissionsConfig,
  createMockIdentityProvider,
  createPlatformServer,
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  InMemorySessionStore,
  matchesRuleScope,
  normalizePermissionsPolicyConfig,
  resolveAuthConfigFromEnv,
  resolveEffectivePermissions,
  resolveEffectivePermissionsWithAttribution,
  signSessionCookieValue,
  validateRoleUpdateInput,
  validateUserRolesAssignmentInput,
} from '../src/index.ts';

const TEST_SECRET = 'cbi61-member-peer-semantics-secret-32b!';
const ORIGIN = 'http://127.0.0.1:3000';
const TS = '2026-12-15T00:00:00.000Z';

const TEST_CATALOG: DomainPermissionsCatalog = {
  pages: [
    {
      id: 'overview',
      group: 'overview',
      label: { zh: '总览', en: 'Overview' },
      supportsVariableFilter: true,
    },
    {
      id: 'orders-board',
      group: 'core',
      label: { zh: '订单看板', en: 'Orders Board' },
      supportsVariableFilter: true,
    },
    {
      id: 'finance-board',
      group: 'core',
      label: { zh: '财务看板', en: 'Finance Board' },
      supportsVariableFilter: true,
    },
    {
      id: 'activities',
      group: 'core',
      label: { zh: '动态', en: 'Activities' },
      alwaysIncluded: true,
      supportsVariableFilter: true,
    },
  ],
  variables: [
    {
      key: 'org_dept',
      kind: 'org_hierarchy',
      label: { zh: '部门', en: 'Department' },
    },
  ],
  departmentOptions: [
    {
      key: 'bu_alpha',
      canonicalId: 'DEPT_ALPHA',
      label: { zh: '阿尔法事业部', en: 'Alpha BU' },
      level: 1,
      aliases: ['dept_alpha'],
    },
    {
      key: 'bu_beta',
      canonicalId: 'DEPT_BETA',
      label: { zh: '贝塔事业部', en: 'Beta BU' },
      level: 1,
      aliases: ['dept_beta'],
    },
  ],
  dataSources: [
    {
      key: 'orders',
      label: { zh: '订单明细', en: 'Orders' },
      description: { zh: '订单', en: 'Orders' },
      targetKinds: ['orders_row'],
    },
    {
      key: 'invoices',
      label: { zh: '发票明细', en: 'Invoices' },
      description: { zh: '发票', en: 'Invoices' },
      targetKinds: ['invoices_row'],
    },
    {
      key: 'payments',
      label: { zh: '回款明细', en: 'Payments' },
      description: { zh: '回款', en: 'Payments' },
      targetKinds: ['payments_row'],
    },
  ],
};

const TEST_WHITELIST: ColumnWhitelist = {
  orders: { order_id: { col: 'order_id', duckdbType: 'VARCHAR' } },
  invoices: { invoice_id: { col: 'invoice_id', duckdbType: 'VARCHAR' } },
  payments: { payment_id: { col: 'payment_id', duckdbType: 'VARCHAR' } },
};

const TEST_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'cbi61-test-domain',
  defaultMenus: ['overview', 'orders-board', 'finance-board', 'activities'],
  policies: [
    {
      id: 'cbi61_dash',
      kind: 'resource',
      resource: 'bi_dashboard',
      version: '1.0',
      layer: 'layer1_summary',
      rules: [
        {
          actions: ['view_menu', 'view_summary', 'drilldown_from_board', 'view_detail'],
          roles: ['platform_admin', 'platform_user'],
          effect: 'EFFECT_ALLOW',
        },
      ],
    },
    {
      id: 'cbi61_orders',
      kind: 'resource',
      resource: 'orders_row',
      version: '1.0',
      layer: 'layer2_row',
      rules: [
        {
          actions: ['view_detail'],
          roles: ['platform_admin', 'platform_user'],
          effect: 'EFFECT_ALLOW',
        },
      ],
    },
  ],
};

const ROLES_FIXTURE = [
  BUILTIN_DEFAULT_ROLE,
  {
    id: 'role_ops',
    name: '运营',
    description: '运营视角',
    createdAt: TS,
    updatedAt: TS,
  },
  {
    id: 'role_fin',
    name: '财务',
    description: '财务视角',
    createdAt: TS,
    updatedAt: TS,
  },
] as const;

const V2_RULES_FIXTURE: readonly PermissionRuleV2[] = [
  {
    id: 'rule_member',
    name: '成员基础规则',
    description: '',
    enabled: true,
    scope: {
      combinator: 'and',
      conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
    },
    pageConfigs: {
      overview: {
        variables: {
          org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
        },
      },
    },
    dataSourcePolicies: {
      orders: { mode: 'manual', manualValues: ['bu_alpha'] },
    },
    createdAt: TS,
    updatedAt: TS,
  },
  {
    id: 'rule_ops',
    name: '运营规则',
    description: '',
    enabled: true,
    scope: {
      combinator: 'and',
      conditions: [{ dimension: 'role', operator: 'in', values: ['role_ops'] }],
    },
    pageConfigs: {
      'orders-board': {
        variables: {
          org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_beta'] },
        },
      },
    },
    dataSourcePolicies: {
      orders: { mode: 'manual', manualValues: ['bu_beta'] },
      invoices: { mode: 'all' },
    },
    createdAt: TS,
    updatedAt: TS,
  },
  {
    id: 'rule_fin',
    name: '财务规则',
    description: '',
    enabled: true,
    scope: {
      combinator: 'and',
      conditions: [{ dimension: 'role', operator: 'in', values: ['role_fin'] }],
    },
    pageConfigs: {
      'finance-board': {
        variables: {
          org_dept: { mode: 'all', allowUnfilteredAll: true },
        },
      },
    },
    dataSourcePolicies: {
      payments: { mode: 'all' },
    },
    createdAt: TS,
    updatedAt: TS,
  },
];

function makeDomainExt(): ApiDomainExtension {
  return {
    domainId: 'cbi61-test-domain',
    slices: [
      {
        name: 'orders',
        lakeArtifact: 'dwd/orders.json',
        wave: 2,
        layer: 'layer2_row',
        cerbosResource: 'orders_row',
        cerbosAction: 'view_detail',
        targetKind: 'orders_row',
        orderBy: ['order_id'],
      },
    ],
    columnWhitelists: TEST_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'dwd/*.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'order_id',
    },
    cerbos: TEST_CERBOS_BUNDLE,
    mcpTools: [],
    permissionsCatalog: TEST_CATALOG,
    directoryFixtures: {
      departments: [
        {
          deptId: 'dept_alpha',
          externalId: 'dept_alpha',
          name: '阿尔法事业部',
          parentDeptId: null,
          ancestorDeptIds: [],
        },
        {
          deptId: 'dept_beta',
          externalId: 'dept_beta',
          name: '贝塔事业部',
          parentDeptId: null,
          ancestorDeptIds: [],
        },
      ],
      users: [],
    },
  };
}

function makeIdentity(
  userId: string,
  overrides: Partial<AuthUserIdentity> = {},
): AuthUserIdentity {
  return {
    userId,
    displayName: overrides.displayName ?? userId,
    email: overrides.email ?? `${userId}@synth.local`,
    departmentId: overrides.departmentId ?? 'dept_alpha',
    ancestorDeptIds: overrides.ancestorDeptIds ?? ['dept_alpha'],
    roles: overrides.roles ?? ['platform_user'],
    activeSecurityEpoch: 1,
    permVersion: 1,
    externalProvider: 'feishu',
    externalSubjectId: overrides.externalSubjectId ?? `ou_${userId}`,
    ...overrides,
  };
}

function makeOrgStore(): InMemoryOrgDirectoryStore {
  const orgStore = new InMemoryOrgDirectoryStore();
  orgStore.upsertDepartment({
    deptId: 'dept_alpha',
    externalProvider: 'feishu',
    externalId: 'dept_alpha',
    name: '阿尔法事业部',
    parentDeptId: null,
    ancestorDeptIds: [],
    isDeleted: false,
    unresolvedParent: false,
    lastEventTs: 1,
    lastEventId: 'e_d1',
  });
  orgStore.upsertDepartment({
    deptId: 'dept_beta',
    externalProvider: 'feishu',
    externalId: 'dept_beta',
    name: '贝塔事业部',
    parentDeptId: null,
    ancestorDeptIds: [],
    isDeleted: false,
    unresolvedParent: false,
    lastEventTs: 1,
    lastEventId: 'e_d2',
  });
  return orgStore;
}

async function httpCall(
  baseUrl: string,
  path: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<{ status: number; text: string }> {
  const url = new URL(path, baseUrl);
  const bodyText = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: opts.method ?? 'GET',
        headers: {
          ...(bodyText !== undefined
            ? {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(bodyText)),
              }
            : {}),
          ...opts.headers,
        },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (bodyText !== undefined) req.write(bodyText);
    req.end();
  });
}

describe('CBI-61 Built-in Member Role Peer Semantics', () => {
  test('1. normalizePermissionsPolicyConfig & FileControlPlaneStore preserve __default__, combinations, and explicit [] while stripping forbidden/super-admin entries', async () => {
    const rawConfig: PermissionsPolicyConfig = {
      ...createDefaultPermissionsConfig(TEST_CATALOG),
      roles: [...ROLES_FIXTURE],
      userRoleAssignments: {
        u_member: [DEFAULT_FALLBACK_ROLE_ID, DEFAULT_FALLBACK_ROLE_ID],
        u_both: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops', 'super_admin'],
        u_ops: ['role_ops'],
        u_zero: [],
        u_only_reserved: ['super_admin', 'role_super_admin'],
      },
    };

    const normalized = normalizePermissionsPolicyConfig(rawConfig, TEST_CATALOG);
    assert.deepEqual(normalized.userRoleAssignments, {
      u_member: [DEFAULT_FALLBACK_ROLE_ID],
      u_both: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops'],
      u_ops: ['role_ops'],
      u_zero: [],
      u_only_reserved: [],
    });

    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi61-file-store-'));
    try {
      const filePath = join(tmpDir, 'control-plane-state.json');
      const store1 = new FileControlPlaneStore({ filePath });
      await store1.savePermissionsConfig('cbi61-test-domain', normalized, 'usr_admin', 'TEST_SAVE');

      const store2 = new FileControlPlaneStore({ filePath });
      const reloaded = await store2.getPermissionsConfig('cbi61-test-domain');
      assert.ok(reloaded);
      const renormalized = normalizePermissionsPolicyConfig(reloaded, TEST_CATALOG);
      assert.deepEqual(renormalized.userRoleAssignments, {
        u_member: [DEFAULT_FALLBACK_ROLE_ID],
        u_both: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops'],
        u_ops: ['role_ops'],
        u_zero: [],
        u_only_reserved: [],
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('2. validateUserRolesAssignmentInput accepts __default__ alone, combined, and [], while preserving all security rejections & BUILTIN_ROLE_PROTECTED on role update', () => {
    const orgStore = makeOrgStore();
    const ctx = {
      roles: [...ROLES_FIXTURE],
      orgStore,
      catalog: TEST_CATALOG,
      isProtectedSuperAdmin: (uid: string) => uid === 'usr_super',
    };

    const memberOnly = validateUserRolesAssignmentInput(
      { userId: 'u1', roleIds: [DEFAULT_FALLBACK_ROLE_ID] },
      ctx,
    );
    assert.equal(memberOnly.ok, true);
    if (memberOnly.ok) {
      assert.deepEqual(memberOnly.value, { u1: [DEFAULT_FALLBACK_ROLE_ID] });
    }

    const memberAndCustom = validateUserRolesAssignmentInput(
      { userId: 'u2', roleIds: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops'] },
      ctx,
    );
    assert.equal(memberAndCustom.ok, true);
    if (memberAndCustom.ok) {
      assert.deepEqual(memberAndCustom.value, { u2: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops'] });
    }

    const zeroRoles = validateUserRolesAssignmentInput({ userId: 'u3', roleIds: [] }, ctx);
    assert.equal(zeroRoles.ok, true);
    if (zeroRoles.ok) {
      assert.deepEqual(zeroRoles.value, { u3: [] });
    }

    const batch = validateUserRolesAssignmentInput(
      {
        assignments: {
          u1: [DEFAULT_FALLBACK_ROLE_ID],
          u2: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops'],
          u3: ['role_ops'],
          u4: [],
        },
      },
      ctx,
    );
    assert.equal(batch.ok, true);
    if (batch.ok) {
      assert.deepEqual(batch.value, {
        u1: [DEFAULT_FALLBACK_ROLE_ID],
        u2: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops'],
        u3: ['role_ops'],
        u4: [],
      });
    }

    const unknownRole = validateUserRolesAssignmentInput(
      { userId: 'u1', roleIds: [DEFAULT_FALLBACK_ROLE_ID, 'role_missing'] },
      ctx,
    );
    assert.equal(unknownRole.ok, false);
    if (!unknownRole.ok) {
      assert.equal(unknownRole.code, 'INVALID_PERMISSIONS_CONFIG');
    }

    const reservedRole = validateUserRolesAssignmentInput(
      { userId: 'u1', roleIds: ['super_admin'] },
      ctx,
    );
    assert.equal(reservedRole.ok, false);
    if (!reservedRole.ok) {
      assert.equal(reservedRole.code, 'INVALID_PERMISSIONS_CONFIG');
    }

    const orgUnitTarget = validateUserRolesAssignmentInput(
      { userId: 'dept_alpha', roleIds: [DEFAULT_FALLBACK_ROLE_ID] },
      ctx,
    );
    assert.equal(orgUnitTarget.ok, false);
    if (!orgUnitTarget.ok) {
      assert.equal(orgUnitTarget.code, 'ORG_UNIT_ROLE_ASSIGNMENT_FORBIDDEN');
    }

    const superTarget = validateUserRolesAssignmentInput(
      { userId: 'usr_super', roleIds: [DEFAULT_FALLBACK_ROLE_ID] },
      ctx,
    );
    assert.equal(superTarget.ok, false);
    if (!superTarget.ok) {
      assert.equal(superTarget.code, 'SUPER_ADMIN_ROLE_ASSIGNMENT_FORBIDDEN');
    }

    const updateBuiltin = validateRoleUpdateInput(
      { name: '改名成员', description: '' },
      DEFAULT_FALLBACK_ROLE_ID,
      [...ROLES_FIXTURE],
    );
    assert.equal(updateBuiltin.ok, false);
    if (!updateBuiltin.ok) {
      assert.equal(updateBuiltin.code, 'BUILTIN_ROLE_PROTECTED');
    }
  });

  test('3. All 5 role states resolve consistently across resolveEffectivePermissionsWithAttribution, resolveEffectivePermissions, and standalone matchesRuleScope', () => {
    const orgStore = makeOrgStore();
    const config: PermissionsPolicyConfig = {
      ...createDefaultPermissionsConfig(TEST_CATALOG),
      schemaVersion: 2,
      roles: [...ROLES_FIXTURE],
      userRoleAssignments: {
        u_member: [DEFAULT_FALLBACK_ROLE_ID],
        u_both: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops'],
        u_both_rev: ['role_ops', DEFAULT_FALLBACK_ROLE_ID],
        u_ops: ['role_ops'],
        u_zero: [],
        'feishu:ou_alias_zero': [],
      },
      rules: [...V2_RULES_FIXTURE],
    };

    const scopeDefault = V2_RULES_FIXTURE[0]!.scope;
    const scopeOps = V2_RULES_FIXTURE[1]!.scope;
    const scopeBothAnd = {
      combinator: 'and' as const,
      conditions: [
        { dimension: 'role' as const, operator: 'in' as const, values: [DEFAULT_FALLBACK_ROLE_ID] },
        { dimension: 'role' as const, operator: 'in' as const, values: ['role_ops'] },
      ],
    };
    const scopeNotOps = {
      combinator: 'and' as const,
      conditions: [{ dimension: 'role' as const, operator: 'not_in' as const, values: ['role_ops'] }],
    };

    const idMissing = makeIdentity('u_missing');
    const simMissing = resolveEffectivePermissionsWithAttribution({
      identity: idMissing,
      config,
      catalog: TEST_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 10,
    });
    assert.deepEqual(simMissing.assignedRoles, []);
    assert.equal(simMissing.usedDefaultFallback, true);
    assert.deepEqual(
      (simMissing.matchedRules ?? []).map((r) => r.ruleId),
      ['rule_member'],
    );
    assert.deepEqual(simMissing.allowedPages, ['overview', 'activities']);
    assert.deepEqual(simMissing.variables.allowedValues, ['bu_alpha']);
    assert.equal(simMissing.dataSources.orders?.allowed, true);
    assert.deepEqual(simMissing.dataSources.orders?.allowedValues, ['bu_alpha']);
    assert.equal(simMissing.dataSources.invoices?.allowed, false);
    assert.equal(simMissing.dataSources.invoices?.mode, 'denied');
    assert.equal(simMissing.dataSources.payments?.allowed, false);
    assert.equal(
      matchesRuleScope(scopeDefault, { identity: idMissing, config, orgStore, catalog: TEST_CATALOG }),
      true,
    );
    assert.equal(
      matchesRuleScope(scopeOps, { identity: idMissing, config, orgStore, catalog: TEST_CATALOG }),
      false,
    );

    const idMember = makeIdentity('u_member');
    const simMember = resolveEffectivePermissionsWithAttribution({
      identity: idMember,
      config,
      catalog: TEST_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 10,
    });
    assert.deepEqual(simMember.assignedRoles, [
      { roleId: DEFAULT_FALLBACK_ROLE_ID, roleName: BUILTIN_DEFAULT_ROLE.name },
    ]);
    assert.equal(simMember.usedDefaultFallback, false);
    assert.deepEqual(
      (simMember.matchedRules ?? []).map((r) => r.ruleId),
      ['rule_member'],
    );
    assert.deepEqual(simMember.allowedPages, ['overview', 'activities']);
    assert.deepEqual(simMember.variables.allowedValues, ['bu_alpha']);
    assert.deepEqual(simMember.dataSources.orders?.allowedValues, ['bu_alpha']);
    assert.equal(simMember.dataSources.invoices?.allowed, false);
    assert.equal(
      matchesRuleScope(scopeDefault, { identity: idMember, config, orgStore, catalog: TEST_CATALOG }),
      true,
    );
    assert.equal(
      matchesRuleScope(scopeOps, { identity: idMember, config, orgStore, catalog: TEST_CATALOG }),
      false,
    );

    for (const uid of ['u_both', 'u_both_rev'] as const) {
      const idBoth = makeIdentity(uid);
      const simBoth = resolveEffectivePermissionsWithAttribution({
        identity: idBoth,
        config,
        catalog: TEST_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: 10,
      });
      assert.deepEqual(simBoth.assignedRoles, [
        { roleId: DEFAULT_FALLBACK_ROLE_ID, roleName: BUILTIN_DEFAULT_ROLE.name },
        { roleId: 'role_ops', roleName: '运营' },
      ]);
      assert.equal(simBoth.usedDefaultFallback, false);
      assert.deepEqual(
        (simBoth.matchedRules ?? []).map((r) => r.ruleId),
        ['rule_member', 'rule_ops'],
      );
      assert.deepEqual(new Set(simBoth.allowedPages), new Set(['overview', 'orders-board', 'activities']));
      assert.deepEqual(new Set(simBoth.variables.allowedValues), new Set(['bu_alpha', 'bu_beta']));
      assert.equal(simBoth.dataSources.orders?.allowed, true);
      assert.deepEqual(
        new Set(simBoth.dataSources.orders?.allowedValues),
        new Set(['bu_alpha', 'bu_beta']),
      );
      assert.equal(simBoth.dataSources.invoices?.allowed, true);
      assert.equal(simBoth.dataSources.invoices?.mode, 'all');
      assert.equal(simBoth.dataSources.payments?.allowed, false);
      assert.equal(
        matchesRuleScope(scopeBothAnd, { identity: idBoth, config, orgStore, catalog: TEST_CATALOG }),
        true,
      );
    }

    const idOps = makeIdentity('u_ops');
    const simOps = resolveEffectivePermissionsWithAttribution({
      identity: idOps,
      config,
      catalog: TEST_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 10,
    });
    assert.deepEqual(simOps.assignedRoles, [{ roleId: 'role_ops', roleName: '运营' }]);
    assert.equal(simOps.usedDefaultFallback, false);
    assert.deepEqual(
      (simOps.matchedRules ?? []).map((r) => r.ruleId),
      ['rule_ops'],
    );
    assert.deepEqual(simOps.allowedPages, ['orders-board', 'activities']);
    assert.deepEqual(simOps.variables.allowedValues, ['bu_beta']);
    assert.deepEqual(simOps.dataSources.orders?.allowedValues, ['bu_beta']);
    assert.equal(simOps.dataSources.invoices?.allowed, true);
    assert.equal(simOps.dataSources.payments?.allowed, false);
    assert.equal(
      matchesRuleScope(scopeDefault, { identity: idOps, config, orgStore, catalog: TEST_CATALOG }),
      false,
    );
    assert.equal(
      matchesRuleScope(scopeOps, { identity: idOps, config, orgStore, catalog: TEST_CATALOG }),
      true,
    );

    for (const idZero of [
      makeIdentity('u_zero'),
      makeIdentity('u_alias_zero', { externalSubjectId: 'ou_alias_zero' }),
    ]) {
      const simZero = resolveEffectivePermissionsWithAttribution({
        identity: idZero,
        config,
        catalog: TEST_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: 10,
      });
      assert.deepEqual(simZero.assignedRoles, []);
      assert.equal(simZero.usedDefaultFallback, false);
      assert.deepEqual(simZero.matchedRules, []);
      assert.deepEqual(simZero.allowedPages, ['activities']);
      assert.equal(simZero.variables.mode, 'manual');
      assert.equal(simZero.variables.allowUnfilteredAll, false);
      assert.deepEqual(simZero.variables.allowedValues, []);
      assert.deepEqual(simZero.pageVariables, {});
      for (const dsKey of ['orders', 'invoices', 'payments'] as const) {
        assert.equal(simZero.dataSources[dsKey]?.allowed, false);
        assert.equal(simZero.dataSources[dsKey]?.mode, 'denied');
        assert.deepEqual(simZero.dataSources[dsKey]?.allowedValues, []);
      }

      const effZero = resolveEffectivePermissions({
        identity: idZero,
        config,
        catalog: TEST_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: 10,
        permHash: 'ph-zero',
      });
      assert.deepEqual(effZero.allowedPages, ['activities']);
      assert.deepEqual(effZero.variables.allowedValues, []);
      assert.equal(effZero.dataSources.orders?.allowed, false);
      assert.equal(effZero.dataSources.invoices?.allowed, false);

      assert.equal(
        matchesRuleScope(scopeDefault, { identity: idZero, config, orgStore, catalog: TEST_CATALOG }),
        false,
      );
      assert.equal(
        matchesRuleScope(scopeOps, { identity: idZero, config, orgStore, catalog: TEST_CATALOG }),
        false,
      );
      assert.equal(
        matchesRuleScope(scopeNotOps, { identity: idZero, config, orgStore, catalog: TEST_CATALOG }),
        true,
      );
    }

    const v1Config: PermissionsPolicyConfig = {
      ...createDefaultPermissionsConfig(TEST_CATALOG),
      schemaVersion: 1,
      rules: undefined,
      roles: [...ROLES_FIXTURE],
      userRoleAssignments: {
        u_both: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops'],
        u_zero: [],
      },
      pagePolicies: {
        defaultPolicy: {
          allowedPages: ['overview'],
          variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
        },
        roleRules: {
          role_ops: {
            allowedPages: ['orders-board'],
            variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_beta'] },
          },
        },
        deptRules: {},
        userOverrides: {},
      },
      dataSourcePolicies: {
        defaultRules: {
          orders: { mode: 'manual', manualValues: ['bu_alpha'] },
          invoices: { mode: 'denied' },
          payments: { mode: 'denied' },
        },
        roleRules: {
          role_ops: {
            orders: { mode: 'manual', manualValues: ['bu_beta'] },
            invoices: { mode: 'all' },
          },
        },
        deptRules: {},
        userOverrides: {},
      },
    };
    const v1Both = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity('u_both'),
      config: v1Config,
      catalog: TEST_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
    });
    assert.equal(v1Both.usedDefaultFallback, false);
    assert.deepEqual(new Set(v1Both.allowedPages), new Set(['overview', 'orders-board', 'activities']));
    assert.deepEqual(new Set(v1Both.dataSources.orders?.allowedValues), new Set(['bu_alpha', 'bu_beta']));
    assert.equal(v1Both.dataSources.invoices?.allowed, true);

    const v1Zero = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity('u_zero'),
      config: v1Config,
      catalog: TEST_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
    });
    assert.equal(v1Zero.usedDefaultFallback, false);
    assert.deepEqual(v1Zero.allowedPages, ['activities']);
    assert.equal(v1Zero.dataSources.orders?.allowed, false);
    assert.equal(v1Zero.dataSources.invoices?.allowed, false);
  });

  test('4. HTTP API lifecycle: PUT /user-roles, /simulate, /permissions/effective, BUILTIN_ROLE_PROTECTED, /roles/:id/members, DELETE /roles/:id, and super-admin stripping', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi61-http-'));
    try {
      const orgStore = makeOrgStore();
      const usersSpec = [
        { userId: 'usr_super', openId: 'ou_super', name: 'Super Admin', email: 'super@synth.local', roles: ['platform_admin'] },
        { userId: 'u_unconfigured', openId: 'ou_unconfigured', name: 'Unconfigured User', email: 'unconfigured@synth.local', roles: ['platform_user'] },
        { userId: 'u_member', openId: 'ou_member', name: 'Member User', email: 'member@synth.local', roles: ['platform_user'] },
        { userId: 'u_both', openId: 'ou_both', name: 'Both User', email: 'both@synth.local', roles: ['platform_user'] },
        { userId: 'u_ops', openId: 'ou_ops', name: 'Ops User', email: 'ops@synth.local', roles: ['platform_user'] },
        { userId: 'u_zero', openId: 'ou_zero', name: 'Zero User', email: 'zero@synth.local', roles: ['platform_user'] },
        { userId: 'u_fin_only', openId: 'ou_fin_only', name: 'Fin Only', email: 'fin_only@synth.local', roles: ['platform_user'] },
        { userId: 'u_fin_member', openId: 'ou_fin_member', name: 'Fin Member', email: 'fin_member@synth.local', roles: ['platform_user'] },
      ] as const;

      for (const u of usersSpec) {
        orgStore.upsertUser({
          userId: u.userId,
          externalProvider: 'feishu',
          externalSubjectId: u.openId,
          displayName: u.name,
          primaryDeptId: 'dept_alpha',
          deptIds: ['dept_alpha'],
          ancestorDeptIds: [],
          status: 'active',
          roles: [...u.roles],
          permVersion: 1,
          isSynthetic: true,
          lastEventTs: 2,
          lastEventId: `e_${u.userId}`,
          attributes: { openId: u.openId, email: u.email, roles: [...u.roles] },
        });
      }

      const controlPlaneStore = new InMemoryControlPlaneStore();
      const seededConfig: PermissionsPolicyConfig = {
        ...createDefaultPermissionsConfig(TEST_CATALOG),
        schemaVersion: 2,
        loginAllowlist: {
          mode: 'allowlist',
          allowedUserIds: usersSpec.map((u) => u.userId),
          allowedEmails: [],
          allowedDeptIds: [],
        },
        roles: [...ROLES_FIXTURE],
        userRoleAssignments: {
          usr_super: ['role_ops'],
          'feishu:ou_zero': ['role_ops'],
          u_member: [DEFAULT_FALLBACK_ROLE_ID, 'super_admin'],
          u_fin_only: ['role_fin'],
          u_fin_member: [DEFAULT_FALLBACK_ROLE_ID, 'role_fin'],
        },
        rules: [...V2_RULES_FIXTURE],
      };
      await controlPlaneStore.savePermissionsConfig(
        'cbi61-test-domain',
        seededConfig,
        'usr_super',
        'SEED',
      );

      const sessionStore = new InMemorySessionStore();
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_ENABLED: 'true',
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ORIGIN,
        FEISHU_ADMIN_SUBJECT_IDS: 'usr_super,feishu:ou_super',
        FEISHU_ADMIN_EMAILS: 'super@synth.local',
      });

      const server = createPlatformServer({
        domainExtension: makeDomainExt(),
        lakeRoot: tmpDir,
        auth: { config: authConfig, provider: createMockIdentityProvider(), sessionStore },
        orgSync: { store: orgStore, autoReconcile: false },
        controlPlane: { store: controlPlaneStore },
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const makeCookie = (identity: AuthUserIdentity) => {
        const sess = sessionStore.createSession({
          providerId: 'mock',
          user: identity,
          permHash: `ph-${identity.userId}`,
          ttlMs: 3_600_000,
        });
        return `bi_sid=${signSessionCookieValue(sess.sessionId, TEST_SECRET)}`;
      };

      try {
        const adminCookie = makeCookie(
          makeIdentity('usr_super', {
            displayName: 'Super Admin',
            email: 'super@synth.local',
            externalSubjectId: 'ou_super',
            roles: ['platform_admin'],
          }),
        );
        const zeroCookie = makeCookie(
          makeIdentity('u_zero', {
            displayName: 'Zero User',
            email: 'zero@synth.local',
            externalSubjectId: 'ou_zero',
          }),
        );
        const bothCookie = makeCookie(
          makeIdentity('u_both', {
            displayName: 'Both User',
            email: 'both@synth.local',
            externalSubjectId: 'ou_both',
          }),
        );

        const cfg0 = await httpCall(baseUrl, '/api/admin/permissions/config', {
          headers: { cookie: adminCookie },
        });
        assert.equal(cfg0.status, 200);
        const cfg0Body = JSON.parse(cfg0.text) as AdminPermissionsConfigResponse;
        assert.deepEqual(cfg0Body.config.userRoleAssignments, {
          'feishu:ou_zero': ['role_ops'],
          u_member: [DEFAULT_FALLBACK_ROLE_ID],
          u_fin_only: ['role_fin'],
          u_fin_member: [DEFAULT_FALLBACK_ROLE_ID, 'role_fin'],
        });

        const assignRes = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            assignments: {
              u_member: [DEFAULT_FALLBACK_ROLE_ID],
              u_both: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops'],
              u_ops: ['role_ops'],
              u_zero: [],
            },
          },
        });
        assert.equal(assignRes.status, 200);
        const assignBody = JSON.parse(assignRes.text) as AdminPermissionsRoleMutationResponse;
        assert.deepEqual(assignBody.config.userRoleAssignments, {
          u_member: [DEFAULT_FALLBACK_ROLE_ID],
          u_both: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops'],
          u_ops: ['role_ops'],
          u_zero: [],
          u_fin_only: ['role_fin'],
          u_fin_member: [DEFAULT_FALLBACK_ROLE_ID, 'role_fin'],
        });
        assert.equal(
          Object.hasOwn(assignBody.config.userRoleAssignments ?? {}, 'feishu:ou_zero'),
          false,
        );

        const rolesGet = await httpCall(baseUrl, '/api/admin/permissions/roles', {
          headers: { cookie: adminCookie },
        });
        assert.equal(rolesGet.status, 200);
        const rolesGetBody = JSON.parse(rolesGet.text) as AdminPermissionsRolesResponse;
        assert.deepEqual(rolesGetBody.userRoleAssignments, {
          u_member: [DEFAULT_FALLBACK_ROLE_ID],
          u_both: [DEFAULT_FALLBACK_ROLE_ID, 'role_ops'],
          u_ops: ['role_ops'],
          u_zero: [],
          u_fin_only: ['role_fin'],
          u_fin_member: [DEFAULT_FALLBACK_ROLE_ID, 'role_fin'],
        });

        const simulateUser = async (uid: string) => {
          const r = await httpCall(
            baseUrl,
            `/api/admin/permissions/simulate?userId=${encodeURIComponent(uid)}`,
            { headers: { cookie: adminCookie } },
          );
          assert.equal(r.status, 200, `simulate ${uid} failed: ${r.text}`);
          return (JSON.parse(r.text) as AdminPermissionsSimulateResponse).simulation;
        };

        const simUnconfigured = await simulateUser('u_unconfigured');
        assert.deepEqual(simUnconfigured.assignedRoles, []);
        assert.equal(simUnconfigured.usedDefaultFallback, true);
        assert.deepEqual(
          (simUnconfigured.matchedRules ?? []).map((r) => r.ruleId),
          ['rule_member'],
        );
        assert.deepEqual(simUnconfigured.allowedPages, ['overview', 'activities']);
        assert.deepEqual(simUnconfigured.variables.allowedValues, ['bu_alpha']);
        assert.deepEqual(simUnconfigured.dataSources.orders?.allowedValues, ['bu_alpha']);
        assert.equal(simUnconfigured.dataSources.invoices?.allowed, false);

        const simMember = await simulateUser('u_member');
        assert.deepEqual(simMember.assignedRoles, [
          { roleId: DEFAULT_FALLBACK_ROLE_ID, roleName: BUILTIN_DEFAULT_ROLE.name },
        ]);
        assert.equal(simMember.usedDefaultFallback, false);
        assert.deepEqual(
          (simMember.matchedRules ?? []).map((r) => r.ruleId),
          ['rule_member'],
        );
        assert.deepEqual(simMember.allowedPages, ['overview', 'activities']);
        assert.deepEqual(simMember.variables.allowedValues, ['bu_alpha']);
        assert.deepEqual(simMember.dataSources.orders?.allowedValues, ['bu_alpha']);
        assert.equal(simMember.dataSources.invoices?.allowed, false);

        const simBoth = await simulateUser('u_both');
        assert.deepEqual(simBoth.assignedRoles, [
          { roleId: DEFAULT_FALLBACK_ROLE_ID, roleName: BUILTIN_DEFAULT_ROLE.name },
          { roleId: 'role_ops', roleName: '运营' },
        ]);
        assert.equal(simBoth.usedDefaultFallback, false);
        assert.deepEqual(
          (simBoth.matchedRules ?? []).map((r) => r.ruleId),
          ['rule_member', 'rule_ops'],
        );
        assert.deepEqual(
          new Set(simBoth.allowedPages),
          new Set(['overview', 'orders-board', 'activities']),
        );
        assert.deepEqual(new Set(simBoth.variables.allowedValues), new Set(['bu_alpha', 'bu_beta']));
        assert.deepEqual(
          new Set(simBoth.dataSources.orders?.allowedValues),
          new Set(['bu_alpha', 'bu_beta']),
        );
        assert.equal(simBoth.dataSources.invoices?.allowed, true);
        assert.equal(simBoth.dataSources.invoices?.mode, 'all');

        const simOps = await simulateUser('u_ops');
        assert.deepEqual(simOps.assignedRoles, [{ roleId: 'role_ops', roleName: '运营' }]);
        assert.equal(simOps.usedDefaultFallback, false);
        assert.deepEqual(
          (simOps.matchedRules ?? []).map((r) => r.ruleId),
          ['rule_ops'],
        );
        assert.deepEqual(simOps.allowedPages, ['orders-board', 'activities']);
        assert.deepEqual(simOps.variables.allowedValues, ['bu_beta']);
        assert.deepEqual(simOps.dataSources.orders?.allowedValues, ['bu_beta']);
        assert.equal(simOps.dataSources.invoices?.allowed, true);

        const simZero = await simulateUser('u_zero');
        assert.deepEqual(simZero.assignedRoles, []);
        assert.equal(simZero.usedDefaultFallback, false);
        assert.deepEqual(simZero.matchedRules, []);
        assert.deepEqual(simZero.allowedPages, ['activities']);
        assert.deepEqual(simZero.variables.allowedValues, []);
        assert.equal(simZero.dataSources.orders?.allowed, false);
        assert.equal(simZero.dataSources.orders?.mode, 'denied');
        assert.equal(simZero.dataSources.invoices?.allowed, false);
        assert.equal(simZero.dataSources.payments?.allowed, false);

        const effZeroRes = await httpCall(baseUrl, '/api/permissions/effective', {
          headers: { cookie: zeroCookie },
        });
        assert.equal(effZeroRes.status, 200);
        const effZeroBody = JSON.parse(effZeroRes.text) as EffectivePermissionsResponse;
        assert.deepEqual(effZeroBody.allowedPages, ['activities']);
        assert.deepEqual(effZeroBody.variables.allowedValues, []);
        assert.equal(effZeroBody.dataSources.orders?.allowed, false);
        assert.equal(effZeroBody.dataSources.invoices?.allowed, false);

        const effBothRes = await httpCall(baseUrl, '/api/permissions/effective', {
          headers: { cookie: bothCookie },
        });
        assert.equal(effBothRes.status, 200);
        const effBothBody = JSON.parse(effBothRes.text) as EffectivePermissionsResponse;
        assert.deepEqual(
          new Set(effBothBody.allowedPages),
          new Set(['overview', 'orders-board', 'activities']),
        );
        assert.deepEqual(
          new Set(effBothBody.dataSources.orders?.allowedValues),
          new Set(['bu_alpha', 'bu_beta']),
        );
        assert.equal(effBothBody.dataSources.invoices?.allowed, true);

        const putBuiltin = await httpCall(
          baseUrl,
          `/api/admin/permissions/roles/${DEFAULT_FALLBACK_ROLE_ID}`,
          {
            method: 'PUT',
            headers: { cookie: adminCookie, origin: ORIGIN },
            body: { name: 'Renamed Member' },
          },
        );
        assert.equal(putBuiltin.status, 400);
        assert.equal((JSON.parse(putBuiltin.text) as { code: string }).code, 'BUILTIN_ROLE_PROTECTED');

        const delBuiltin = await httpCall(
          baseUrl,
          `/api/admin/permissions/roles/${DEFAULT_FALLBACK_ROLE_ID}`,
          {
            method: 'DELETE',
            headers: { cookie: adminCookie, origin: ORIGIN },
          },
        );
        assert.equal(delBuiltin.status, 400);
        assert.equal((JSON.parse(delBuiltin.text) as { code: string }).code, 'BUILTIN_ROLE_PROTECTED');

        const membersBuiltin = await httpCall(
          baseUrl,
          `/api/admin/permissions/roles/${DEFAULT_FALLBACK_ROLE_ID}/members`,
          {
            method: 'PUT',
            headers: { cookie: adminCookie, origin: ORIGIN },
            body: { userIds: ['u_member'] },
          },
        );
        assert.equal(membersBuiltin.status, 400);
        assert.equal(
          (JSON.parse(membersBuiltin.text) as { code: string }).code,
          'BUILTIN_ROLE_PROTECTED',
        );

        const updateOpsMembers = await httpCall(
          baseUrl,
          '/api/admin/permissions/roles/role_ops/members',
          {
            method: 'PUT',
            headers: { cookie: adminCookie, origin: ORIGIN },
            body: { userIds: [] },
          },
        );
        assert.equal(updateOpsMembers.status, 200);
        const opsMembersBody = JSON.parse(
          updateOpsMembers.text,
        ) as AdminPermissionsRoleMutationResponse;
        assert.deepEqual(opsMembersBody.config.userRoleAssignments, {
          u_member: [DEFAULT_FALLBACK_ROLE_ID],
          u_both: [DEFAULT_FALLBACK_ROLE_ID],
          u_zero: [],
          u_fin_only: ['role_fin'],
          u_fin_member: [DEFAULT_FALLBACK_ROLE_ID, 'role_fin'],
        });
        const simZeroAfterMembers = await simulateUser('u_zero');
        assert.equal(simZeroAfterMembers.usedDefaultFallback, false);
        assert.deepEqual(simZeroAfterMembers.allowedPages, ['activities']);

        const deleteFin = await httpCall(baseUrl, '/api/admin/permissions/roles/role_fin', {
          method: 'DELETE',
          headers: { cookie: adminCookie, origin: ORIGIN },
        });
        assert.equal(deleteFin.status, 200);
        const deleteFinBody = JSON.parse(deleteFin.text) as AdminPermissionsRoleMutationResponse;
        assert.deepEqual(deleteFinBody.config.userRoleAssignments, {
          u_member: [DEFAULT_FALLBACK_ROLE_ID],
          u_both: [DEFAULT_FALLBACK_ROLE_ID],
          u_zero: [],
          u_fin_member: [DEFAULT_FALLBACK_ROLE_ID],
        });
        assert.equal(
          Object.hasOwn(deleteFinBody.config.userRoleAssignments ?? {}, 'u_fin_only'),
          false,
        );

        const simFinOnlyAfterDelete = await simulateUser('u_fin_only');
        assert.equal(simFinOnlyAfterDelete.usedDefaultFallback, true);
        assert.deepEqual(simFinOnlyAfterDelete.assignedRoles, []);
        assert.deepEqual(simFinOnlyAfterDelete.allowedPages, ['overview', 'activities']);

        const simFinMemberAfterDelete = await simulateUser('u_fin_member');
        assert.equal(simFinMemberAfterDelete.usedDefaultFallback, false);
        assert.deepEqual(simFinMemberAfterDelete.assignedRoles, [
          { roleId: DEFAULT_FALLBACK_ROLE_ID, roleName: BUILTIN_DEFAULT_ROLE.name },
        ]);
        assert.deepEqual(simFinMemberAfterDelete.allowedPages, ['overview', 'activities']);

        const simZeroAfterDelete = await simulateUser('u_zero');
        assert.equal(simZeroAfterDelete.usedDefaultFallback, false);
        assert.deepEqual(simZeroAfterDelete.assignedRoles, []);
        assert.deepEqual(simZeroAfterDelete.allowedPages, ['activities']);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
