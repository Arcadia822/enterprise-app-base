import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  AuthUserIdentity,
  DataSourcePoliciesConfig,
  DataSourcePolicySet,
  DataSourceRule,
  DataSourceRuleMode,
  DomainPermissionsCatalog,
  LoginAllowlistConfig,
  PagePoliciesConfig,
  PagePolicyRule,
  PermissionsPolicyConfig,
  VariableScopeMode,
} from '@local-bi/contracts';
import {
  isUserAllowedToLogin,
  resolveEffectivePermissions,
} from '../src/auth/permissions-resolver.ts';
import { FileControlPlaneStore, InMemoryControlPlaneStore } from '../src/control-plane/index.ts';
import { InMemoryOrgDirectoryStore } from '../src/org-sync/index.ts';

const SEED = 20261212;

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function pickSubset<T>(rng: () => number, items: readonly T[]): T[] {
  const out: T[] = [];
  for (const item of items) {
    if (rng() < 0.45) {
      out.push(item);
    }
  }
  return out;
}

const INVARIANT_CATALOG: DomainPermissionsCatalog = {
  pages: [
    { id: 'overview', group: 'overview', label: { zh: '总览', en: 'Overview' }, supportsVariableFilter: true },
    {
      id: 'activities',
      group: 'core',
      label: { zh: '动态', en: 'Activities' },
      alwaysIncluded: true,
      supportsVariableFilter: true,
    },
    { id: 'projects', group: 'core', label: { zh: '项目', en: 'Projects' }, supportsVariableFilter: true },
    { id: 'departments', group: 'core', label: { zh: '部门', en: 'Departments' }, supportsVariableFilter: true },
    { id: 'analytics', group: 'analytics', label: { zh: '分析', en: 'Analytics' }, supportsVariableFilter: true },
    { id: 'project-detail', group: 'detail', label: { zh: '项目详情', en: 'Project Detail' } },
  ],
  departmentOptions: [
    {
      key: 'bu_alpha',
      canonicalId: 'DEPT_ALPHA',
      label: { zh: '阿尔法部', en: 'Alpha BU' },
      level: 1,
      aliases: ['dept_alpha', 'ALPHA_ALIAS'],
    },
    {
      key: 'bu_alpha::team_a1',
      canonicalId: 'DEPT_A1',
      label: { zh: '团队A1', en: 'Team A1' },
      level: 2,
      parentKey: 'bu_alpha',
      aliases: ['dept_a1'],
    },
    {
      key: 'bu_alpha::team_a2',
      canonicalId: 'DEPT_A2',
      label: { zh: '团队A2', en: 'Team A2' },
      level: 2,
      parentKey: 'bu_alpha',
      aliases: ['dept_a2'],
    },
    {
      key: 'bu_beta',
      canonicalId: 'DEPT_BETA',
      label: { zh: '贝塔部', en: 'Beta BU' },
      level: 1,
      aliases: ['dept_beta'],
    },
    {
      key: 'bu_beta::team_b1',
      canonicalId: 'DEPT_B1',
      label: { zh: '团队B1', en: 'Team B1' },
      level: 2,
      parentKey: 'bu_beta',
      aliases: ['dept_b1'],
    },
    {
      key: 'bu_gamma',
      canonicalId: 'DEPT_GAMMA',
      label: { zh: '伽马部', en: 'Gamma BU' },
      level: 1,
      aliases: ['dept_gamma'],
    },
  ],
  dataSources: [
    { key: 'orders', label: { zh: '订单', en: 'Orders' }, description: { zh: '订单', en: 'Orders' } },
    { key: 'invoices', label: { zh: '发票', en: 'Invoices' }, description: { zh: '发票', en: 'Invoices' } },
    { key: 'payments', label: { zh: '付款', en: 'Payments' }, description: { zh: '付款', en: 'Payments' } },
    { key: 'shipments', label: { zh: '物流', en: 'Shipments' }, description: { zh: '物流', en: 'Shipments' } },
  ],
};

function buildOrgStore(): InMemoryOrgDirectoryStore {
  const store = new InMemoryOrgDirectoryStore();
  const depts = [
    { deptId: 'dept_root', name: 'Root', parentDeptId: null, ancestorDeptIds: ['dept_root'] },
    { deptId: 'dept_alpha', name: '阿尔法部', parentDeptId: 'dept_root', ancestorDeptIds: ['dept_root', 'dept_alpha'] },
    { deptId: 'dept_a1', name: '团队A1', parentDeptId: 'dept_alpha', ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'] },
    { deptId: 'dept_a2', name: '团队A2', parentDeptId: 'dept_alpha', ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a2'] },
    { deptId: 'dept_beta', name: '贝塔部', parentDeptId: 'dept_root', ancestorDeptIds: ['dept_root', 'dept_beta'] },
    { deptId: 'dept_b1', name: '团队B1', parentDeptId: 'dept_beta', ancestorDeptIds: ['dept_root', 'dept_beta', 'dept_b1'] },
    { deptId: 'dept_gamma', name: '伽马部', parentDeptId: 'dept_root', ancestorDeptIds: ['dept_root', 'dept_gamma'] },
  ];
  for (const d of depts) {
    store.upsertDepartment({
      ...d,
      externalProvider: 'mock',
      externalId: d.deptId,
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: `ev-${d.deptId}`,
      unresolvedParent: false,
    });
  }
  const users = [
    {
      userId: 'u_a1',
      displayName: 'User A1',
      primaryDeptId: 'dept_a1',
      deptIds: ['dept_a1'],
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
      roles: ['platform_user'] as const,
      externalSubjectId: 'ext_a1',
      email: 'User.A1@Example.com',
    },
    {
      userId: 'u_b1',
      displayName: 'User B1',
      primaryDeptId: 'dept_b1',
      deptIds: ['dept_b1', 'dept_gamma'],
      ancestorDeptIds: ['dept_root', 'dept_beta', 'dept_b1'],
      roles: ['platform_user'] as const,
      externalSubjectId: 'ext_b1',
      email: 'User.B1@Example.com',
    },
    {
      userId: 'u_gamma',
      displayName: 'User Gamma',
      primaryDeptId: 'dept_gamma',
      deptIds: ['dept_gamma'],
      ancestorDeptIds: ['dept_root', 'dept_gamma'],
      roles: ['platform_user'] as const,
      externalSubjectId: 'ext_gamma',
      email: 'User.Gamma@Example.com',
    },
    {
      userId: 'u_admin',
      displayName: 'Admin',
      primaryDeptId: 'dept_root',
      deptIds: ['dept_root'],
      ancestorDeptIds: ['dept_root'],
      roles: ['platform_admin'] as const,
      externalSubjectId: 'ext_admin',
      email: 'Admin@Example.com',
    },
  ];
  for (const u of users) {
    store.upsertUser({
      userId: u.userId,
      displayName: u.displayName,
      primaryDeptId: u.primaryDeptId,
      deptIds: [...u.deptIds],
      ancestorDeptIds: [...u.ancestorDeptIds],
      roles: [...u.roles],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      lastEventTs: 1,
      lastEventId: `ev-${u.userId}`,
      externalProvider: 'mock',
      externalSubjectId: u.externalSubjectId,
      attributes: { email: u.email, roles: [...u.roles] },
    });
  }
  return store;
}

interface UserOracleSpec {
  readonly identity: AuthUserIdentity;
  readonly isAdminRole: boolean;
  readonly allowedDeptTokens: ReadonlySet<string>;
  readonly primaryLeafRuleKey: string;
  readonly primaryL1RuleKey: string;
  readonly secondaryRuleKeys: readonly string[];
}

const USER_SPECS: readonly UserOracleSpec[] = [
  {
    identity: {
      userId: 'u_a1',
      displayName: 'User A1',
      email: 'User.A1@Example.com',
      departmentId: 'dept_a1',
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      externalProvider: 'mock',
      externalSubjectId: 'ext_a1',
    },
    isAdminRole: false,
    allowedDeptTokens: new Set([
      'dept_root',
      'dept_alpha',
      'dept_a1',
      'bu_alpha',
      'DEPT_ALPHA',
      'ALPHA_ALIAS',
      'bu_alpha::team_a1',
      'DEPT_A1',
    ]),
    primaryLeafRuleKey: 'bu_alpha::team_a1',
    primaryL1RuleKey: 'bu_alpha',
    secondaryRuleKeys: [],
  },
  {
    identity: {
      userId: 'u_b1',
      displayName: 'User B1',
      email: 'User.B1@Example.com',
      departmentId: 'dept_b1',
      ancestorDeptIds: ['dept_root', 'dept_beta', 'dept_b1'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      externalProvider: 'mock',
      externalSubjectId: 'ext_b1',
    },
    isAdminRole: false,
    allowedDeptTokens: new Set([
      'dept_root',
      'dept_beta',
      'dept_b1',
      'dept_gamma',
      'bu_beta',
      'DEPT_BETA',
      'bu_beta::team_b1',
      'DEPT_B1',
      'bu_gamma',
      'DEPT_GAMMA',
    ]),
    primaryLeafRuleKey: 'bu_beta::team_b1',
    primaryL1RuleKey: 'bu_beta',
    secondaryRuleKeys: ['bu_gamma'],
  },
  {
    identity: {
      userId: 'u_gamma',
      displayName: 'User Gamma',
      email: 'User.Gamma@Example.com',
      departmentId: 'dept_gamma',
      ancestorDeptIds: ['dept_root', 'dept_gamma'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      externalProvider: 'mock',
      externalSubjectId: 'ext_gamma',
    },
    isAdminRole: false,
    allowedDeptTokens: new Set(['dept_root', 'dept_gamma', 'bu_gamma', 'DEPT_GAMMA']),
    primaryLeafRuleKey: 'bu_gamma',
    primaryL1RuleKey: 'bu_gamma',
    secondaryRuleKeys: [],
  },
  {
    identity: {
      userId: 'u_admin',
      displayName: 'Admin',
      email: 'Admin@Example.com',
      departmentId: 'dept_root',
      ancestorDeptIds: ['dept_root'],
      roles: ['platform_admin'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      externalProvider: 'mock',
      externalSubjectId: 'ext_admin',
    },
    isAdminRole: true,
    allowedDeptTokens: new Set(['dept_root']),
    primaryLeafRuleKey: 'dept_root',
    primaryL1RuleKey: 'dept_root',
    secondaryRuleKeys: [],
  },
];

const NON_ADMIN_SPECS = USER_SPECS.filter((u) => !u.isAdminRole);
const OPTIONAL_PAGE_IDS = ['overview', 'projects', 'departments', 'analytics', 'project-detail'];
const VARIABLE_MODES: readonly VariableScopeMode[] = ['all', 'org_bound', 'manual'];
const DS_MODES: readonly DataSourceRuleMode[] = ['all', 'org_bound', 'manual', 'denied'];
const DEPT_RULE_KEYS = ['bu_alpha', 'bu_alpha::team_a1', 'bu_beta', 'bu_beta::team_b1', 'bu_gamma'];

function randomPageRule(rng: () => number, allowWildcard = false): PagePolicyRule {
  const mode = pick(rng, VARIABLE_MODES);
  const allowUnfilteredAll = mode === 'all' ? true : rng() < 0.5;
  const manualValues = mode === 'manual' ? pickSubset(rng, DEPT_RULE_KEYS) : [];
  if (allowWildcard && rng() < 0.15) {
    return { allowedPages: ['*'], variables: { mode, allowUnfilteredAll, manualValues } };
  }
  const pages = pickSubset(rng, OPTIONAL_PAGE_IDS);
  if (rng() < 0.25) {
    pages.push('activities');
  }
  return {
    allowedPages: pages.length > 0 ? pages : ['overview'],
    variables: { mode, allowUnfilteredAll, manualValues },
  };
}

function randomDataSourceRule(rng: () => number): DataSourceRule {
  const mode = pick(rng, DS_MODES);
  return mode === 'manual' ? { mode, manualValues: pickSubset(rng, DEPT_RULE_KEYS) } : { mode };
}

function randomDataSourcePolicies(rng: () => number, forceAllDenied = false): DataSourcePoliciesConfig {
  const dsKeys = INVARIANT_CATALOG.dataSources.map((d) => d.key);
  const defaultRules: Record<string, DataSourceRule> = {};
  for (const k of dsKeys) {
    defaultRules[k] = forceAllDenied ? { mode: 'denied' } : randomDataSourceRule(rng);
  }
  const deptRules: Record<string, Partial<DataSourcePolicySet>> = {};
  for (const deptKey of DEPT_RULE_KEYS) {
    if (rng() < 0.4) {
      const partial: Record<string, DataSourceRule> = {};
      for (const k of dsKeys) {
        if (rng() < 0.5) {
          partial[k] = forceAllDenied ? { mode: 'denied' } : randomDataSourceRule(rng);
        }
      }
      deptRules[deptKey] = partial;
    }
  }
  const userOverrides: Record<string, Partial<DataSourcePolicySet>> = {};
  for (const spec of NON_ADMIN_SPECS) {
    if (rng() < 0.35) {
      const partial: Record<string, DataSourceRule> = {};
      for (const k of dsKeys) {
        if (rng() < 0.5) {
          partial[k] = forceAllDenied ? { mode: 'denied' } : randomDataSourceRule(rng);
        }
      }
      userOverrides[spec.identity.userId] = partial;
    }
  }
  return { defaultRules, deptRules, userOverrides };
}

describe('@local-bi/platform-core CBI-25 Property-Based Formal Invariants (Seed 20261212)', () => {
  test('I2 (N=500): anti-lockout invariants and allowlist enforcement match independent set-membership oracle', () => {
    const rng = createRng(SEED);
    const orgStore = buildOrgStore();
    const userCandidateIds = ['u_a1', 'u_b1', 'u_gamma', 'ext_a1', 'ext_b1', 'u_other'];
    const emailCandidates = [
      'user.a1@example.com',
      'USER.B1@EXAMPLE.COM',
      'User.Gamma@Example.com',
      'nobody@example.com',
    ];
    const deptCandidates = [
      'bu_alpha',
      'ALPHA_ALIAS',
      'bu_alpha::team_a1',
      'bu_alpha::team_a2',
      'bu_beta',
      'bu_beta::team_b1',
      'bu_gamma',
      'dept_root',
    ];

    for (let trial = 0; trial < 500; trial += 1) {
      const forceEmpty = trial % 10 === 0;
      const allowlist: LoginAllowlistConfig = {
        mode: (trial % 7 === 0 ? 'all_org' : 'allowlist') as unknown as LoginAllowlistConfig['mode'],
        allowedUserIds: forceEmpty ? [] : pickSubset(rng, userCandidateIds),
        allowedEmails: forceEmpty ? [] : pickSubset(rng, emailCandidates),
        allowedDeptIds: forceEmpty ? [] : pickSubset(rng, deptCandidates),
      };

      const spec = pick(rng, USER_SPECS);
      const isConfiguredAdmin = !spec.isAdminRole && rng() < 0.2;

      const normalizedEmails = allowlist.allowedEmails.map((e) => e.trim().toLowerCase());
      const userEmailLower = (spec.identity.email ?? '').trim().toLowerCase();
      const expectedAllowed =
        spec.isAdminRole ||
        isConfiguredAdmin ||
        allowlist.allowedUserIds.includes(spec.identity.userId) ||
        (spec.identity.externalSubjectId !== undefined &&
          allowlist.allowedUserIds.includes(spec.identity.externalSubjectId)) ||
        (userEmailLower.length > 0 && normalizedEmails.includes(userEmailLower)) ||
        allowlist.allowedDeptIds.some((d) => spec.allowedDeptTokens.has(d));

      const actual = isUserAllowedToLogin({
        identity: spec.identity,
        allowlist,
        orgStore,
        catalog: INVARIANT_CATALOG,
        isConfiguredAdmin,
        isGuest: false,
      });

      assert.equal(
        actual,
        expectedAllowed,
        `I2 failed at trial=${trial} user=${spec.identity.userId} allowlist=${JSON.stringify(allowlist)}`,
      );
    }
  });

  test('I3 (N=500): Tab 2 precedence (userOverrides > nearest deptRules > defaultPolicy) and alwaysIncluded activities hold strictly', () => {
    const rng = createRng(SEED + 1);
    const orgStore = buildOrgStore();

    for (let trial = 0; trial < 500; trial += 1) {
      const deptRules: Record<string, PagePolicyRule> = {};
      for (const dk of DEPT_RULE_KEYS) {
        if (rng() < 0.45) {
          deptRules[dk] = randomPageRule(rng, true);
        }
      }
      const userOverrides: Record<string, PagePolicyRule> = {};
      for (const spec of NON_ADMIN_SPECS) {
        if (rng() < 0.3) {
          userOverrides[spec.identity.userId] = randomPageRule(rng, true);
        }
      }
      const pagePolicies: PagePoliciesConfig = {
        defaultPolicy: randomPageRule(rng, false),
        deptRules,
        userOverrides,
      };
      const config: PermissionsPolicyConfig = {
        schemaVersion: 1,
        updatedAt: '2026-12-12T00:00:00.000Z',
        updatedBy: 'u_admin',
        revision: trial + 1,
        loginAllowlist: { mode: 'allowlist', allowedUserIds: [], allowedEmails: [], allowedDeptIds: [] },
        pagePolicies,
        dataSourcePolicies: { defaultRules: {}, deptRules: {}, userOverrides: {} },
      };

      const spec = pick(rng, NON_ADMIN_SPECS);

      let expectedRule: PagePolicyRule | undefined = userOverrides[spec.identity.userId];
      if (!expectedRule) {
        expectedRule = deptRules[spec.primaryLeafRuleKey];
      }
      if (!expectedRule && spec.primaryL1RuleKey !== spec.primaryLeafRuleKey) {
        expectedRule = deptRules[spec.primaryL1RuleKey];
      }
      if (!expectedRule) {
        for (const secKey of spec.secondaryRuleKeys) {
          if (deptRules[secKey]) {
            expectedRule = deptRules[secKey];
            break;
          }
        }
      }
      if (!expectedRule) {
        expectedRule = pagePolicies.defaultPolicy;
      }

      const hasEmptyManualVars =
        expectedRule.variables.mode === 'manual' && expectedRule.variables.manualValues.length === 0;
      const expectedPages = hasEmptyManualVars
        ? ['activities']
        : expectedRule.allowedPages.includes('*')
          ? ['*']
          : expectedRule.allowedPages.includes('activities')
            ? expectedRule.allowedPages
            : [...expectedRule.allowedPages, 'activities'];

      const effective = resolveEffectivePermissions({
        identity: spec.identity,
        config,
        catalog: INVARIANT_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        permHash: 'ph-i3',
        policyRevision: trial + 1,
      });

      assert.ok(
        effective.allowedPages.includes('*') || effective.allowedPages.includes('activities'),
        `I3 alwaysIncluded invariant violated at trial=${trial}`,
      );
      assert.deepEqual(
        effective.allowedPages,
        expectedPages,
        `I3 precedence pages mismatch at trial=${trial} user=${spec.identity.userId}`,
      );
      if (hasEmptyManualVars) {
        const expectedHidden = expectedRule.allowedPages.includes('*')
          ? OPTIONAL_PAGE_IDS
          : expectedRule.allowedPages.filter((p) => p !== 'activities');
        assert.deepEqual(
          (effective.hiddenPages ?? []).map((h) => h.pageId).sort(),
          [...expectedHidden].sort(),
          `I3 hiddenPages mismatch at trial=${trial}`,
        );
      }
      assert.equal(effective.variables.mode, expectedRule.variables.mode);
      assert.equal(
        effective.variables.allowUnfilteredAll,
        expectedRule.variables.mode === 'all'
          ? true
          : expectedRule.variables.mode === 'org_bound'
            ? false
            : expectedRule.variables.allowUnfilteredAll,
      );
    }
  });

  test('I4 (N=500): mutating dataSourcePolicies never alters effective allowedPages or variables', () => {
    const rng = createRng(SEED + 2);
    const orgStore = buildOrgStore();

    const fixedPagePolicies: PagePoliciesConfig = {
      defaultPolicy: {
        allowedPages: ['overview', 'projects'],
        variables: { mode: 'org_bound', allowUnfilteredAll: false, manualValues: [] },
      },
      deptRules: {
        bu_alpha: {
          allowedPages: ['overview', 'departments'],
          variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
        },
      },
      userOverrides: {
        u_b1: {
          allowedPages: ['analytics'],
          variables: { mode: 'manual', allowUnfilteredAll: true, manualValues: ['bu_beta'] },
        },
      },
    };

    const baselineConfig: PermissionsPolicyConfig = {
      schemaVersion: 1,
      updatedAt: '2026-12-12T00:00:00.000Z',
      updatedBy: 'u_admin',
      revision: 1,
      loginAllowlist: { mode: 'allowlist', allowedUserIds: [], allowedEmails: [], allowedDeptIds: [] },
      pagePolicies: fixedPagePolicies,
      dataSourcePolicies: {
        defaultRules: {
          orders: { mode: 'all' },
          invoices: { mode: 'all' },
          payments: { mode: 'all' },
          shipments: { mode: 'all' },
        },
        deptRules: {},
        userOverrides: {},
      },
    };

    const baselineByUser = new Map(
      NON_ADMIN_SPECS.map((spec) => [
        spec.identity.userId,
        resolveEffectivePermissions({
          identity: spec.identity,
          config: baselineConfig,
          catalog: INVARIANT_CATALOG,
          orgStore,
          isAdmin: false,
          isGuest: false,
          permHash: 'ph-i4',
          policyRevision: 1,
        }),
      ]),
    );

    for (let trial = 0; trial < 500; trial += 1) {
      const forceAllDenied = trial % 25 === 0;
      const mutatedConfig: PermissionsPolicyConfig = {
        ...baselineConfig,
        revision: trial + 2,
        dataSourcePolicies: randomDataSourcePolicies(rng, forceAllDenied),
      };

      const spec = pick(rng, NON_ADMIN_SPECS);
      const baseline = baselineByUser.get(spec.identity.userId)!;
      const mutated = resolveEffectivePermissions({
        identity: spec.identity,
        config: mutatedConfig,
        catalog: INVARIANT_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        permHash: 'ph-i4',
        policyRevision: trial + 2,
      });

      assert.deepEqual(
        mutated.allowedPages,
        baseline.allowedPages,
        `I4 Tab 3 leaked into allowedPages at trial=${trial}`,
      );
      assert.deepEqual(
        mutated.variables,
        baseline.variables,
        `I4 Tab 3 leaked into variables at trial=${trial}`,
      );
    }
  });

  test('I5 (N=50): persistence round-trip and monotonic policyRevision across InMemory and File stores', async () => {
    const rng = createRng(SEED + 3);
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi25-i5-'));
    const filePath = join(tmpDir, 'control-plane.json');
    const memStore = new InMemoryControlPlaneStore();

    try {
      let expectedRevision = 1;
      for (let trial = 0; trial < 50; trial += 1) {
        const candidate: PermissionsPolicyConfig = {
          schemaVersion: 1,
          updatedAt: `2026-12-12T00:00:${String(trial).padStart(2, '0')}.000Z`,
          updatedBy: 'u_admin',
          revision: 0,
          loginAllowlist: {
            mode: (rng() < 0.5 ? 'all_org' : 'allowlist') as unknown as LoginAllowlistConfig['mode'],
            allowedUserIds: pickSubset(rng, ['u_a1', 'u_b1', 'u_gamma']),
            allowedEmails: pickSubset(rng, ['user.a1@example.com', 'user.b1@example.com']),
            allowedDeptIds: pickSubset(rng, DEPT_RULE_KEYS),
          },
          pagePolicies: {
            defaultPolicy: randomPageRule(rng, true),
            deptRules: {
              bu_alpha: randomPageRule(rng, false),
            },
            userOverrides: rng() < 0.5 ? { u_a1: randomPageRule(rng, false) } : {},
          },
          dataSourcePolicies: randomDataSourcePolicies(rng, false),
        };

        expectedRevision += 1;

        const memSaved = await memStore.savePermissionsConfig('demo', candidate, 'u_admin', `i5-${trial}`);
        assert.equal(memSaved.epochState.policyRevision, expectedRevision);
        assert.equal(memSaved.config.revision, expectedRevision);
        assert.equal(memSaved.config.loginAllowlist.mode, 'allowlist');
        const memLoaded = await memStore.getPermissionsConfig('demo');
        assert.deepEqual(memLoaded, memSaved.config);

        const writerFileStore = new FileControlPlaneStore({ filePath });
        const fileSaved = await writerFileStore.savePermissionsConfig('demo', candidate, 'u_admin', `i5-${trial}`);
        assert.equal(fileSaved.epochState.policyRevision, expectedRevision);
        assert.equal(fileSaved.config.revision, expectedRevision);
        assert.equal(fileSaved.config.loginAllowlist.mode, 'allowlist');

        const readerFileStore = new FileControlPlaneStore({ filePath });
        const fileLoaded = await readerFileStore.getPermissionsConfig('demo');
        assert.deepEqual(fileLoaded, fileSaved.config);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
