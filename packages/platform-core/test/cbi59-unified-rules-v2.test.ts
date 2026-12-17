import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  createCatalogOrgHierarchyMatcher,
  DEFAULT_FALLBACK_ROLE_ID,
  isDataSourceLegacyRule,
  isDataSourcePolicyV3,
  type AdminPermissionsConfigResponse,
  type AdminPermissionsRoleMutationResponse,
  type AdminPermissionsRuleMutationResponse,
  type AdminPermissionsRulesResponse,
  type AdminPermissionsSimulateResponse,
  type AdminPermissionsUpdateResponse,
  type ApiDomainExtension,
  type AuthUserIdentity,
  type ColumnWhitelist,
  type DataSourceLegacyRule,
  type DataSourcePoliciesConfig,
  type DataSourcePolicySet,
  type DataSourceRule,
  type DataSourceRuleMode,
  type DomainPermissionsCatalog,
  type EffectivePageVariablePermission,
  type EffectivePermissionsResponse,
  type PageAccessConfigV2,
  type PagePoliciesConfig,
  type PagePolicyRule,
  type PageVariableRuleV2,
  type PermissionRoleDefinition,
  type PermissionRuleV2,
  type PermissionsPolicyConfig,
  type RuleScopeCondition,
  type RuleScopeGroup,
  type VariableScopeMode,
} from '@local-bi/contracts';
import {
  BUILTIN_DEFAULT_ROLE,
  buildArbitraryOrgTree,
  cleanupDeletedRoleFromRules,
  createDefaultPermissionsConfig,
  createMockIdentityProvider,
  matchesRuleScope,
  migratePermissionsConfigV1ToV2,
  normalizePermissionsPolicyConfig,
  resolveAuthConfigFromEnv,
  resolveEffectivePermissions,
  resolveEffectivePermissionsWithAttribution,
  resolveNodeKeysByOrgTreeMode,
  resolveOrgValuesByMode,
  unionOrgNodeValues,
  validatePermissionRuleInput,
  validatePermissionRulesBulkInput,
} from '../src/auth/index.ts';
import { FileControlPlaneStore, InMemoryControlPlaneStore } from '../src/control-plane/index.ts';
import { InMemoryOrgDirectoryStore } from '../src/org-sync/index.ts';
import { createPlatformServer } from '../src/server/create-platform-server.ts';

const ORIGIN = 'http://127.0.0.1:4199';
const TEST_SECRET = 'cbi59-unified-rules-v2-test-secret-0123456789abcdef';

const V2_CATALOG: DomainPermissionsCatalog = {
  pages: [
    {
      id: 'overview-today',
      group: 'overview',
      sidebarGroup: 'base',
      parentNodeId: 'overview-group',
      label: { zh: '今日概览', en: 'Today Overview' },
      supportsVariableFilter: true,
      variableKeys: ['org_dept', 'region'],
    },
    {
      id: 'overview-month',
      group: 'overview',
      sidebarGroup: 'base',
      parentNodeId: 'overview-group',
      label: { zh: '本月概览', en: 'Month Overview' },
      supportsVariableFilter: true,
      variableKeys: ['org_dept', 'region'],
    },
    {
      id: 'overview',
      group: 'overview',
      sidebarGroup: 'base',
      parentNodeId: 'overview-group',
      label: { zh: '全年概览', en: 'Annual Overview' },
      supportsVariableFilter: true,
      variableKeys: ['org_dept', 'region'],
    },
    {
      id: 'activities',
      group: 'core',
      sidebarGroup: 'base',
      label: { zh: '动态', en: 'Activities' },
      alwaysIncluded: true,
      supportsVariableFilter: false,
    },
    {
      id: 'departments',
      group: 'core',
      sidebarGroup: 'dashboards',
      label: { zh: '部门', en: 'Departments' },
      supportsVariableFilter: true,
      variableKeys: ['org_dept', 'region'],
    },
    {
      id: 'people-cost',
      group: 'analytics',
      sidebarGroup: 'dashboards',
      label: { zh: '人员成本', en: 'People Cost' },
      supportsVariableFilter: true,
      variableKeys: ['org_dept', 'region', 'owner_user'],
    },
    {
      id: 'projects',
      group: 'core',
      sidebarGroup: 'tables',
      label: { zh: '项目', en: 'Projects' },
      supportsVariableFilter: true,
      variableKeys: ['org_dept', 'region', 'owner_user'],
    },
    {
      id: 'funnel',
      group: 'analytics',
      sidebarGroup: 'tools',
      label: { zh: '漏斗', en: 'Funnel' },
      supportsVariableFilter: true,
      variableKeys: ['org_dept', 'region'],
    },
    {
      id: 'project-detail',
      group: 'detail',
      derivedFromPages: ['projects', 'funnel'],
      label: { zh: '项目详情', en: 'Project Detail' },
    },
    {
      id: 'client-detail',
      group: 'detail',
      derivedFromPages: ['projects'],
      label: { zh: '客户详情', en: 'Client Detail' },
    },
    {
      id: 'department-detail',
      group: 'detail',
      derivedFromPages: ['departments', 'funnel'],
      label: { zh: '部门详情', en: 'Department Detail' },
    },
    {
      id: 'person-detail',
      group: 'detail',
      derivedFromPages: ['people-cost'],
      label: { zh: '人员详情', en: 'Person Detail' },
    },
  ],
  departmentOptions: [
    {
      key: 'bu_alpha',
      canonicalId: 'DEPT_ALPHA',
      label: { zh: '阿尔法事业部', en: 'Alpha BU' },
      level: 1,
      aliases: ['dept_alpha', 'ALPHA_ALIAS'],
    },
    {
      key: 'bu_alpha::team_a1',
      canonicalId: 'DEPT_A1',
      label: { zh: '交付一组', en: 'Team A1' },
      level: 2,
      parentKey: 'bu_alpha',
      aliases: ['dept_a1', 'Team-A1'],
    },
    {
      key: 'bu_alpha::team_a2',
      canonicalId: 'DEPT_A2',
      label: { zh: '交付二组', en: 'Team A2' },
      level: 2,
      parentKey: 'bu_alpha',
      aliases: ['dept_a2'],
    },
    {
      key: 'bu_beta',
      canonicalId: 'DEPT_BETA',
      label: { zh: '贝塔事业部', en: 'Beta BU' },
      level: 1,
      aliases: ['dept_beta', 'BETA_ALIAS'],
    },
    {
      key: 'bu_beta::team_b1',
      canonicalId: 'DEPT_B1',
      label: { zh: '解决方案组', en: 'Team B1' },
      level: 2,
      parentKey: 'bu_beta',
      aliases: ['dept_b1'],
    },
    {
      key: 'bu_gamma',
      canonicalId: 'DEPT_GAMMA',
      label: { zh: '伽马事业部', en: 'Gamma BU' },
      level: 1,
      aliases: ['dept_gamma'],
    },
  ],
  variables: [
    {
      key: 'org_dept',
      kind: 'org_hierarchy',
      label: { zh: '组织架构', en: 'Org Hierarchy' },
      supportedOrgModes: ['l1', 'l2', 'self_and_descendants'],
      supportedDynamicBindings: ['user.l1Dept', 'user.l2Dept', 'user.orgSubtree'],
      nodes: [
        {
          key: 'bu_alpha',
          canonicalId: 'DEPT_ALPHA',
          label: { zh: '阿尔法事业部', en: 'Alpha BU' },
          level: 1,
          aliases: ['dept_alpha', 'ALPHA_ALIAS'],
        },
        {
          key: 'bu_alpha::team_a1',
          canonicalId: 'DEPT_A1',
          label: { zh: '交付一组', en: 'Team A1' },
          level: 2,
          parentKey: 'bu_alpha',
          aliases: ['dept_a1', 'Team-A1'],
        },
        {
          key: 'bu_alpha::team_a1::squad_1',
          canonicalId: 'DEPT_A1_S1',
          label: { zh: '一线小队', en: 'Squad 1' },
          level: 3,
          parentKey: 'bu_alpha::team_a1',
          aliases: ['dept_a1_s1'],
        },
        {
          key: 'bu_alpha::team_a2',
          canonicalId: 'DEPT_A2',
          label: { zh: '交付二组', en: 'Team A2' },
          level: 2,
          parentKey: 'bu_alpha',
          aliases: ['dept_a2'],
        },
        {
          key: 'bu_beta',
          canonicalId: 'DEPT_BETA',
          label: { zh: '贝塔事业部', en: 'Beta BU' },
          level: 1,
          aliases: ['dept_beta', 'BETA_ALIAS'],
        },
        {
          key: 'bu_beta::team_b1',
          canonicalId: 'DEPT_B1',
          label: { zh: '解决方案组', en: 'Team B1' },
          level: 2,
          parentKey: 'bu_beta',
          aliases: ['dept_b1'],
        },
        {
          key: 'bu_gamma',
          canonicalId: 'DEPT_GAMMA',
          label: { zh: '伽马事业部', en: 'Gamma BU' },
          level: 1,
          aliases: ['dept_gamma'],
        },
      ],
    },
    {
      key: 'region',
      kind: 'enum',
      label: { zh: '业务区域', en: 'Region' },
      supportedDynamicBindings: ['user.region'],
      enumOptions: [
        { value: 'east', label: { zh: '华东', en: 'East' } },
        { value: 'west', label: { zh: '华西', en: 'West' } },
        { value: 'north', label: { zh: '华北', en: 'North' } },
      ],
    },
    {
      key: 'owner_user',
      kind: 'user',
      label: { zh: '负责人', en: 'Owner' },
      supportedDynamicBindings: ['user.self', 'user.email'],
    },
  ],
  dataSources: [
    {
      key: 'orders',
      label: { zh: '订单明细', en: 'Orders' },
      description: { zh: '订单行明细', en: 'Order rows' },
      sliceNames: ['orders_summary'],
      targetKinds: ['order_row'],
      fields: [
        {
          key: 'dept_key',
          label: { zh: '部门', en: 'Dept' },
          type: 'org_hierarchy',
          operators: ['org_subtree_of', 'eq', 'in', 'equals_user_l1', 'equals_user_l2'],
        },
        {
          key: 'owner_id',
          label: { zh: '负责人', en: 'Owner' },
          type: 'user_id',
          operators: ['eq', 'in', 'neq'],
        },
        {
          key: 'region',
          label: { zh: '区域', en: 'Region' },
          type: 'enum',
          operators: ['eq', 'in', 'neq', 'not_in'],
        },
      ],
    },
    {
      key: 'invoices',
      label: { zh: '发票明细', en: 'Invoices' },
      description: { zh: '发票行明细', en: 'Invoice rows' },
      fields: [
        {
          key: 'dept_key',
          label: { zh: '部门', en: 'Dept' },
          type: 'org_hierarchy',
          operators: ['org_subtree_of', 'eq', 'in', 'equals_user_l1', 'equals_user_l2'],
        },
      ],
    },
    {
      key: 'expenses',
      label: { zh: '费用明细', en: 'Expenses' },
      description: { zh: '费用行明细', en: 'Expense rows' },
      fields: [
        {
          key: 'dept_key',
          label: { zh: '部门', en: 'Dept' },
          type: 'org_hierarchy',
          operators: ['org_subtree_of', 'eq', 'in', 'equals_user_l1', 'equals_user_l2'],
        },
      ],
    },
    {
      key: 'budget_reviews',
      label: { zh: '预算评审', en: 'Budget Reviews' },
      description: { zh: '评审记录', en: 'Review rows' },
    },
  ],
};

const V1_PARITY_CATALOG: DomainPermissionsCatalog = {
  ...V2_CATALOG,
  pages: V2_CATALOG.pages.map(({ derivedFromPages: _omit, ...rest }) => rest),
};

function makeOrgStore(): InMemoryOrgDirectoryStore {
  const store = new InMemoryOrgDirectoryStore();
  const depts = [
    { deptId: 'dept_root', name: 'Root', parentDeptId: null, ancestorDeptIds: ['dept_root'] },
    {
      deptId: 'dept_alpha',
      name: '阿尔法事业部',
      parentDeptId: 'dept_root',
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
    },
    {
      deptId: 'dept_a1',
      name: '交付一组',
      parentDeptId: 'dept_alpha',
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
    },
    {
      deptId: 'dept_a1_s1',
      name: '一线小队',
      parentDeptId: 'dept_a1',
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1', 'dept_a1_s1'],
    },
    {
      deptId: 'dept_a2',
      name: '交付二组',
      parentDeptId: 'dept_alpha',
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a2'],
    },
    {
      deptId: 'dept_beta',
      name: '贝塔事业部',
      parentDeptId: 'dept_root',
      ancestorDeptIds: ['dept_root', 'dept_beta'],
    },
    {
      deptId: 'dept_b1',
      name: '解决方案组',
      parentDeptId: 'dept_beta',
      ancestorDeptIds: ['dept_root', 'dept_beta', 'dept_b1'],
    },
    {
      deptId: 'dept_gamma',
      name: '伽马事业部',
      parentDeptId: 'dept_root',
      ancestorDeptIds: ['dept_root', 'dept_gamma'],
    },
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
      displayName: 'Alice A1',
      primaryDeptId: 'dept_a1',
      deptIds: ['dept_a1'],
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
      externalSubjectId: 'ou_alice_a1',
      email: 'Alice.A1@Example.com',
      region: '华东',
    },
    {
      userId: 'u_a1_s1',
      displayName: 'Squad Lead',
      primaryDeptId: 'dept_a1_s1',
      deptIds: ['dept_a1_s1'],
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1', 'dept_a1_s1'],
      externalSubjectId: 'ou_squad_1',
      email: 'squad1@example.com',
      region: 'east',
    },
    {
      userId: 'u_b1_dual',
      displayName: 'Bob DualDept',
      primaryDeptId: 'dept_b1',
      deptIds: ['dept_b1', 'dept_gamma'],
      ancestorDeptIds: ['dept_root', 'dept_beta', 'dept_b1'],
      externalSubjectId: 'ou_bob_b1',
      email: 'Bob.B1@Example.com',
      region: 'west',
    },
    {
      userId: 'feishu:ou_charlie',
      displayName: 'Charlie Gamma',
      primaryDeptId: 'dept_gamma',
      deptIds: ['dept_gamma'],
      ancestorDeptIds: ['dept_root', 'dept_gamma'],
      externalSubjectId: 'ou_charlie',
      email: 'charlie@example.com',
      region: 'north',
    },
    {
      userId: 'u_alpha_l1',
      displayName: 'Dana AlphaL1',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      externalSubjectId: 'ou_dana',
      email: 'dana@example.com',
      region: undefined,
    },
  ];
  for (const u of users) {
    store.upsertUser({
      userId: u.userId,
      displayName: u.displayName,
      primaryDeptId: u.primaryDeptId,
      deptIds: [...u.deptIds],
      ancestorDeptIds: [...u.ancestorDeptIds],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: true,
      lastEventTs: 1,
      lastEventId: `ev-${u.userId}`,
      externalProvider: 'mock',
      externalSubjectId: u.externalSubjectId,
      attributes: {
        email: u.email,
        openId: u.externalSubjectId,
        ...(u.region ? { region: u.region } : {}),
      },
    });
  }
  return store;
}

function makeIdentity(overrides: Partial<AuthUserIdentity> = {}): AuthUserIdentity {
  return {
    userId: 'u_a1',
    displayName: 'Alice A1',
    email: 'Alice.A1@Example.com',
    departmentId: 'dept_a1',
    ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
    roles: ['platform_user'],
    activeSecurityEpoch: 1,
    permVersion: 1,
    externalProvider: 'mock',
    externalSubjectId: 'ou_alice_a1',
    ...overrides,
  };
}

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

function pickSubset<T>(rng: () => number, items: readonly T[], p = 0.45): T[] {
  return items.filter(() => rng() < p);
}

function pickNonEmptySubset<T>(rng: () => number, items: readonly T[], p = 0.45): T[] {
  const res = pickSubset(rng, items, p);
  return res.length > 0 ? res : [pick(rng, items)];
}

async function httpCall(
  baseUrl: string,
  path: string,
  opts: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  } = {},
): Promise<{ readonly status: number; readonly text: string; readonly headers: Headers }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    redirect: 'manual',
  });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

function extractSessionCookie(headers: Headers): string {
  const setCookie = headers.get('set-cookie') ?? '';
  const match = setCookie.match(/bi_sid=[^;]+/);
  assert.ok(match, `Expected bi_sid Set-Cookie header, got: ${setCookie}`);
  return match[0];
}

const TEST_WHITELIST: ColumnWhitelist = {
  order_row: {
    dept_key: { col: 'dept_key', duckdbType: 'VARCHAR' },
    owner_id: { col: 'owner_id', duckdbType: 'VARCHAR' },
    region: { col: 'region', duckdbType: 'VARCHAR' },
  },
};

async function startTestServer(lakeRoot: string, fileStorePath?: string) {
  const orgStore = makeOrgStore();
  const controlPlaneStore = fileStorePath
    ? new FileControlPlaneStore({ filePath: fileStorePath })
    : new InMemoryControlPlaneStore();

  const mockProvider = createMockIdentityProvider();
  for (const persona of mockProvider.listSyntheticPersonas?.() ?? []) {
    const id = mockProvider.resolvePersonaIdentity(persona.personaId);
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
        ...(isAnalyst ? { region: '华东' } : {}),
      },
    });
  }

  const domainDir = join(lakeRoot, 'acme-v2');
  const vDir = join(domainDir, 'lake', 'v=20261214_v1');
  const releaseDir = join(vDir, 'ads');
  mkdirSync(releaseDir, { recursive: true });
  const summaryRows = [
    { dept_key: 'bu_alpha', owner_id: 'usr_synth_analyst', region: 'east', amount: 100 },
    { dept_key: 'bu_beta', owner_id: 'u_b1_dual', region: 'west', amount: 200 },
  ];
  const summaryBytes = Buffer.from(JSON.stringify(summaryRows), 'utf8');
  writeFileSync(join(releaseDir, 'orders_summary.json'), summaryBytes);
  const sha256Hex = createHash('sha256').update(summaryBytes).digest('hex');
  writeFileSync(
    join(vDir, 'release-manifest.json'),
    JSON.stringify({
      domainId: 'acme-v2',
      dataVersion: '20261214_v1',
      generatedAt: '2026-12-14T00:00:00.000Z',
      artifacts: [
        {
          name: 'orders_summary',
          path: 'ads/orders_summary.json',
          format: 'json',
          rowCount: summaryRows.length,
          byteSize: summaryBytes.byteLength,
          sha256: sha256Hex,
        },
      ],
    }),
    'utf8',
  );
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId: 'acme-v2',
      activeVersion: '20261214_v1',
      previousVersion: null,
      switchedAt: '2026-12-14T00:00:00.000Z',
      manifestPath: 'lake/v=20261214_v1/release-manifest.json',
    }),
    'utf8',
  );
  await controlPlaneStore.upsertReleasePointer({
    domainId: 'acme-v2',
    activeVersion: '20261214_v1',
    previousVersion: null,
    manifestPath: 'lake/v=20261214_v1/release-manifest.json',
    switchedBy: 'u_admin',
    switchedAt: '2026-12-14T00:00:00.000Z',
    manifestSha256: null,
    storageBackend: 'local',
    storageBucket: null,
    storagePrefix: '',
    isSynthetic: true,
    sourceMode: 'local-synthetic',
    pointerRevision: 1,
    batchId: null,
  });

  const domainExtension: ApiDomainExtension = {
    domainId: 'acme-v2',
    slices: [
      {
        name: 'orders_summary',
        lakeArtifact: 'ads/orders_summary.json',
        wave: 1,
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_summary',
        targetKind: 'order_row',
        orderBy: ['dept_key'],
      },
    ],
    columnWhitelists: TEST_WHITELIST,
    cerbos: {
      domainId: 'acme-v2',
      defaultMenus: ['overview-today', 'projects'],
      policies: [],
    },
    permissionsCatalog: V2_CATALOG,
    drilldownConfig: {
      lakeGlob: 'ads/orders_summary.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'dept_key ASC',
    },
    mcpTools: [],
  };

  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_SESSION_SECRET: TEST_SECRET,
    AUTH_ALLOWED_ORIGINS: ORIGIN,
    AUTH_ALLOW_MOCK_LOGIN: 'true',
  });

  const server = createPlatformServer({
    domainExtension,
    lakeRoot,
    auth: { config: authConfig, provider: mockProvider },
    orgSync: { store: orgStore, autoReconcile: false },
    controlPlane: { store: controlPlaneStore },
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    orgStore,
    controlPlaneStore,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('@local-bi/platform-core CBI-59 Unified Permissions Rules Engine V2', () => {
  test('1. matchesRuleScope evaluates role/__default__, user feishu: aliases & email, org_unit ancestry/aliases, recursive AND/OR depth 3, and fails closed on empty/over-depth', () => {
    const orgStore = makeOrgStore();
    const baseConfig: PermissionsPolicyConfig = {
      ...createDefaultPermissionsConfig(V2_CATALOG),
      roles: [
        BUILTIN_DEFAULT_ROLE,
        {
          id: 'role_sales',
          name: 'Sales',
          description: '',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
        {
          id: 'role_ops',
          name: 'Ops',
          description: '',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
      ],
      userRoleAssignments: {
        u_a1: ['role_sales'],
      },
    };

    const alice = makeIdentity({});
    const bob = makeIdentity({
      userId: 'u_b1_dual',
      displayName: 'Bob DualDept',
      email: 'Bob.B1@Example.com',
      departmentId: 'dept_b1',
      ancestorDeptIds: ['dept_root', 'dept_beta', 'dept_b1'],
      externalSubjectId: 'ou_bob_b1',
    });
    const charlie = makeIdentity({
      userId: 'feishu:ou_charlie',
      displayName: 'Charlie Gamma',
      email: 'charlie@example.com',
      departmentId: 'dept_gamma',
      ancestorDeptIds: ['dept_root', 'dept_gamma'],
      externalSubjectId: 'ou_charlie',
    });

    const defaultRoleScope: RuleScopeGroup = {
      combinator: 'and',
      conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
    };
    assert.equal(
      matchesRuleScope(defaultRoleScope, { identity: alice, config: baseConfig, orgStore, catalog: V2_CATALOG }),
      false,
    );
    assert.equal(
      matchesRuleScope(defaultRoleScope, { identity: bob, config: baseConfig, orgStore, catalog: V2_CATALOG }),
      true,
    );

    assert.equal(
      matchesRuleScope(
        { combinator: 'and', conditions: [{ dimension: 'user', operator: 'in', values: ['feishu:u_a1'] }] },
        { identity: alice, config: baseConfig, orgStore, catalog: V2_CATALOG },
      ),
      true,
    );
    assert.equal(
      matchesRuleScope(
        { combinator: 'and', conditions: [{ dimension: 'user', operator: 'in', values: ['ou_charlie'] }] },
        { identity: charlie, config: baseConfig, orgStore, catalog: V2_CATALOG },
      ),
      true,
    );
    assert.equal(
      matchesRuleScope(
        { combinator: 'and', conditions: [{ dimension: 'user', operator: 'in', values: ['alice.a1@example.com'] }] },
        { identity: alice, config: baseConfig, orgStore, catalog: V2_CATALOG },
      ),
      true,
    );

    assert.equal(
      matchesRuleScope(
        { combinator: 'and', conditions: [{ dimension: 'org_unit', operator: 'in', values: ['alpha_alias'] }] },
        { identity: alice, config: baseConfig, orgStore, catalog: V2_CATALOG },
      ),
      true,
    );
    assert.equal(
      matchesRuleScope(
        { combinator: 'and', conditions: [{ dimension: 'org_unit', operator: 'in', values: ['bu_gamma'] }] },
        { identity: bob, config: baseConfig, orgStore, catalog: V2_CATALOG },
      ),
      true,
    );
    const danaL1 = makeIdentity({
      userId: 'u_alpha_l1',
      departmentId: 'dept_alpha',
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      externalSubjectId: 'ou_dana',
    });
    assert.equal(
      matchesRuleScope(
        { combinator: 'and', conditions: [{ dimension: 'org_unit', operator: 'in', values: ['bu_alpha::team_a1'] }] },
        { identity: danaL1, config: baseConfig, orgStore, catalog: V2_CATALOG },
      ),
      false,
    );

    const depth3Scope: RuleScopeGroup = {
      combinator: 'and',
      conditions: [{ dimension: 'role', operator: 'in', values: ['role_sales'] }],
      groups: [
        {
          combinator: 'and',
          conditions: [{ dimension: 'org_unit', operator: 'in', values: ['bu_alpha'] }],
          groups: [
            {
              combinator: 'or',
              conditions: [
                { dimension: 'user', operator: 'not_in', values: ['u_a1'] },
                { dimension: 'user', operator: 'in', values: ['alice.a1@example.com'] },
              ],
            },
          ],
        },
      ],
    };
    assert.equal(
      matchesRuleScope(depth3Scope, { identity: alice, config: baseConfig, orgStore, catalog: V2_CATALOG }),
      true,
    );

    const depth4Scope: RuleScopeGroup = {
      combinator: 'and',
      conditions: [],
      groups: [
        {
          combinator: 'and',
          conditions: [],
          groups: [
            {
              combinator: 'and',
              conditions: [],
              groups: [
                { combinator: 'and', conditions: [{ dimension: 'user', operator: 'in', values: ['u_a1'] }] },
              ],
            },
          ],
        },
      ],
    };
    assert.equal(
      matchesRuleScope(depth4Scope, { identity: alice, config: baseConfig, orgStore, catalog: V2_CATALOG }),
      false,
    );

    assert.equal(
      matchesRuleScope({ combinator: 'and', conditions: [] }, { identity: alice, config: baseConfig, orgStore, catalog: V2_CATALOG }),
      false,
    );
    assert.equal(
      matchesRuleScope({ combinator: 'or', conditions: [] }, { identity: alice, config: baseConfig, orgStore, catalog: V2_CATALOG }),
      false,
    );
    assert.equal(
      matchesRuleScope(
        { combinator: 'and', conditions: [{ dimension: 'user', operator: 'not_in', values: [] }] },
        { identity: alice, config: baseConfig, orgStore, catalog: V2_CATALOG },
      ),
      false,
    );
  });

  test('2. Unified V2 resolver: derived detail pages, generalized per-page variables (org_hierarchy/enum/user), smooth unconfigured var fallback, disabled rule skip, and provenance', () => {
    const orgStore = makeOrgStore();
    const base = createDefaultPermissionsConfig(V2_CATALOG);
    assert.equal(base.schemaVersion, 3);
    assert.deepEqual(base.rules, []);

    const rule1: PermissionRuleV2 = {
      id: 'rule_sales_pages',
      name: 'Sales Pages Rule',
      description: 'Grants overview-today and projects with isolated per-page variables',
      enabled: true,
      scope: {
        combinator: 'and',
        conditions: [{ dimension: 'org_unit', operator: 'in', values: ['bu_alpha'] }],
      },
      pageConfigs: {
        'overview-today': {
          variables: {
            org_dept: { mode: 'dynamic', allowUnfilteredAll: false, dynamicBinding: 'user.l2Dept' },
            region: { mode: 'dynamic', allowUnfilteredAll: false, dynamicBinding: 'user.region' },
          },
        },
        projects: {
          variables: {
            org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
            owner_user: { mode: 'dynamic', allowUnfilteredAll: false, dynamicBinding: 'user.self' },
          },
        },
      },
      dataSourcePolicies: {
        orders: { mode: 'org_bound', orgBindingMode: 'l2' },
      },
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
    };

    const rule2: PermissionRuleV2 = {
      id: 'rule_people_extra',
      name: 'People Cost Rule',
      description: 'Grants people-cost and extra orders L1 access',
      enabled: true,
      scope: {
        combinator: 'or',
        conditions: [{ dimension: 'user', operator: 'in', values: ['u_a1'] }],
      },
      pageConfigs: {
        'people-cost': {
          variables: {
            org_dept: { mode: 'dynamic', allowUnfilteredAll: true, dynamicBinding: 'user.l1Dept' },
            region: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['west'] },
            owner_user: { mode: 'dynamic', allowUnfilteredAll: false, dynamicBinding: 'user.email' },
          },
        },
      },
      dataSourcePolicies: {
        orders: { mode: 'org_bound', orgBindingMode: 'l1' },
        invoices: { mode: 'manual', manualValues: ['bu_beta'] },
      },
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
    };

    const disabledRule: PermissionRuleV2 = {
      id: 'rule_disabled',
      name: 'Disabled Wildcard',
      description: 'Must be ignored when enabled is false',
      enabled: false,
      scope: {
        combinator: 'and',
        conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
      },
      pageConfigs: { '*': {} },
      dataSourcePolicies: { budget_reviews: { mode: 'all' } },
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
    };

    const config: PermissionsPolicyConfig = {
      ...base,
      rules: [rule1, rule2, disabledRule],
    };

    const sim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({}),
      config,
      catalog: V2_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 9,
    });

    assert.deepEqual(sim.matchedRules, [
      { ruleId: 'rule_sales_pages', ruleName: 'Sales Pages Rule' },
      { ruleId: 'rule_people_extra', ruleName: 'People Cost Rule' },
    ]);

    assert.deepEqual(sim.allowedPages, [
      'overview-today',
      'projects',
      'people-cost',
      'project-detail',
      'client-detail',
      'person-detail',
      'activities',
    ]);
    assert.equal(sim.pagesAttribution.kind, 'policy_rule_union');
    assert.equal(sim.pageAttributions?.['project-detail']?.[0]?.matchedKey, 'rule_sales_pages');
    assert.equal(sim.pageAttributions?.['person-detail']?.[0]?.matchedKey, 'rule_people_extra');

    assert.equal(sim.pageVariables?.['overview-today']?.org_dept?.mode, 'dynamic');
    assert.equal(sim.pageVariables?.['overview-today']?.org_dept?.orgTreeMode, 'self_and_descendants');
    assert.equal(sim.pageVariables?.['overview-today']?.org_dept?.dynamicBinding, 'user.orgSubtree');
    assert.deepEqual(sim.pageVariables?.['overview-today']?.org_dept?.allowedValues, [
      'bu_alpha::team_a1',
      'bu_alpha::team_a1::squad_1',
    ]);
    assert.equal(sim.pageVariables?.['overview-today']?.org_dept?.attribution.kind, 'policy_rule');
    assert.deepEqual(sim.pageVariables?.['overview-today']?.region?.allowedValues, ['east']);
    assert.equal(sim.pageVariables?.['overview-today']?.owner_user, undefined);

    assert.equal(sim.pageVariables?.projects?.org_dept?.mode, 'manual');
    assert.deepEqual(sim.pageVariables?.projects?.org_dept?.allowedValues, ['bu_alpha']);
    assert.equal(sim.pageVariables?.projects?.region?.mode, 'all');
    assert.equal(sim.pageVariables?.projects?.region?.allowUnfilteredAll, true);
    assert.deepEqual(sim.pageVariables?.projects?.region?.allowedValues, ['*']);
    assert.equal(sim.pageVariables?.projects?.owner_user?.mode, 'dynamic');
    assert.ok(sim.pageVariables?.projects?.owner_user?.allowedValues.includes('u_a1'));
    assert.ok(sim.pageVariables?.projects?.owner_user?.allowedValues.includes('ou_alice_a1'));

    assert.deepEqual(sim.pageVariables?.['project-detail']?.org_dept?.allowedValues, ['bu_alpha']);
    assert.deepEqual(sim.pageVariables?.['project-detail']?.region?.allowedValues, ['*']);
    assert.ok(sim.pageVariables?.['project-detail']?.owner_user?.allowedValues.includes('u_a1'));

    assert.equal(sim.pageVariables?.['people-cost']?.org_dept?.orgTreeMode, 'ancestors_self_and_descendants');
    assert.deepEqual(sim.pageVariables?.['people-cost']?.org_dept?.allowedValues, [
      'bu_alpha',
      'bu_alpha::team_a1',
      'bu_alpha::team_a1::squad_1',
    ]);
    assert.equal(sim.pageVariables?.['people-cost']?.org_dept?.allowUnfilteredAll, false);
    assert.deepEqual(sim.pageVariables?.['people-cost']?.region?.allowedValues, ['west']);
    assert.deepEqual(sim.pageVariables?.['people-cost']?.owner_user?.allowedValues, [
      'alice.a1@example.com',
    ]);
    assert.deepEqual(sim.pageVariables?.['person-detail']?.region?.allowedValues, ['west']);

    assert.equal(sim.dataSources.orders?.allowed, true);
    assert.equal(sim.dataSources.orders?.mode, 'expression');
    assert.deepEqual(sim.dataSources.orders?.allowedValues, ['bu_alpha::team_a1', 'bu_alpha']);
    assert.equal(sim.dataSources.orders?.attribution.kind, 'policy_rule_union');
    assert.deepEqual(sim.dataSources.invoices?.allowedValues, ['bu_beta']);
    assert.equal(sim.dataSources.budget_reviews?.allowed, false);
    assert.equal(sim.dataSources.budget_reviews?.mode, 'denied');

    const runtime = resolveEffectivePermissions({
      identity: makeIdentity({}),
      config,
      catalog: V2_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 9,
      permHash: 'ph-v2',
    });
    assert.deepEqual(runtime.allowedPages, sim.allowedPages);
    assert.deepEqual(runtime.variables.allowedValues, sim.variables.allowedValues);
    assert.deepEqual(
      runtime.pageVariables?.['overview-today']?.org_dept?.allowedValues,
      sim.pageVariables?.['overview-today']?.org_dept?.allowedValues,
    );
    assert.deepEqual(
      runtime.pageVariables?.projects?.region?.allowedValues,
      sim.pageVariables?.projects?.region?.allowedValues,
    );
    assert.deepEqual(runtime.dataSources.orders?.allowedValues, sim.dataSources.orders?.allowedValues);
  });

  test('3. Validators reject malformed scopes/depth/variables/unknown pages/roles, and cleanupDeletedRoleFromRules prevents privilege escalation', () => {
    const validRoles = new Set([DEFAULT_FALLBACK_ROLE_ID, 'role_sales', 'role_ops']);

    const overDepth = validatePermissionRuleInput(
      {
        name: 'Too Deep',
        scope: {
          combinator: 'and',
          conditions: [],
          groups: [
            {
              combinator: 'and',
              conditions: [],
              groups: [
                {
                  combinator: 'and',
                  conditions: [],
                  groups: [
                    {
                      combinator: 'and',
                      conditions: [{ dimension: 'role', operator: 'in', values: ['role_sales'] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        pageConfigs: {},
        dataSourcePolicies: {},
      },
      { catalog: V2_CATALOG, validRoleIds: validRoles },
    );
    assert.equal(overDepth.ok, false);

    const emptyScope = validatePermissionRuleInput(
      {
        name: 'Empty Scope',
        scope: { combinator: 'and', conditions: [] },
        pageConfigs: {},
        dataSourcePolicies: {},
      },
      { catalog: V2_CATALOG, validRoleIds: validRoles },
    );
    assert.equal(emptyScope.ok, false);

    const badRole = validatePermissionRuleInput(
      {
        name: 'Bad Role',
        scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['nope'] }] },
        pageConfigs: {},
        dataSourcePolicies: {},
      },
      { catalog: V2_CATALOG, validRoleIds: validRoles },
    );
    assert.equal(badRole.ok, false);

    const badBinding = validatePermissionRuleInput(
      {
        name: 'Bad Binding',
        scope: {
          combinator: 'and',
          conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
        },
        pageConfigs: {
          projects: {
            variables: {
              owner_user: { mode: 'dynamic', allowUnfilteredAll: false, dynamicBinding: 'user.l1Dept' },
            },
          },
        },
        dataSourcePolicies: {},
      },
      { catalog: V2_CATALOG, validRoleIds: validRoles },
    );
    assert.equal(badBinding.ok, false);

    const dupBulk = validatePermissionRulesBulkInput(
      {
        rules: [
          {
            id: 'dup_1',
            name: 'Rule 1',
            scope: {
              combinator: 'and',
              conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
            },
            pageConfigs: {},
            dataSourcePolicies: {},
          },
          {
            id: 'dup_1',
            name: 'Rule 2',
            scope: {
              combinator: 'and',
              conditions: [{ dimension: 'role', operator: 'in', values: ['role_sales'] }],
            },
            pageConfigs: {},
            dataSourcePolicies: {},
          },
        ],
      },
      { catalog: V2_CATALOG, validRoleIds: validRoles },
    );
    assert.equal(dupBulk.ok, false);

    const rulesBeforeDelete: PermissionRuleV2[] = [
      {
        id: 'migrated_role_role_sales',
        name: 'Sales',
        description: '',
        enabled: true,
        scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['role_sales'] }] },
        pageConfigs: { projects: {} },
        dataSourcePolicies: {},
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
        sourceOrigin: { kind: 'role_rule', key: 'role_sales', label: 'Sales' },
      },
      {
        id: 'r_and_no_escalate',
        name: 'Sales in Alpha',
        description: '',
        enabled: true,
        scope: {
          combinator: 'and',
          conditions: [
            { dimension: 'role', operator: 'in', values: ['role_sales'] },
            { dimension: 'org_unit', operator: 'in', values: ['bu_alpha'] },
          ],
        },
        pageConfigs: { '*': {} },
        dataSourcePolicies: {},
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      {
        id: 'r_multi_role',
        name: 'Sales or Ops',
        description: '',
        enabled: true,
        scope: {
          combinator: 'and',
          conditions: [{ dimension: 'role', operator: 'in', values: ['role_sales', 'role_ops'] }],
        },
        pageConfigs: { overview: {} },
        dataSourcePolicies: {},
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
      {
        id: 'r_or_keep_user',
        name: 'Sales OR Alice',
        description: '',
        enabled: true,
        scope: {
          combinator: 'or',
          conditions: [
            { dimension: 'role', operator: 'in', values: ['role_sales'] },
            { dimension: 'user', operator: 'in', values: ['u_a1'] },
          ],
        },
        pageConfigs: { departments: {} },
        dataSourcePolicies: {},
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
    ];

    const cleaned = cleanupDeletedRoleFromRules(rulesBeforeDelete, 'role_sales');
    assert.deepEqual(
      cleaned.map((r) => r.id),
      ['r_multi_role', 'r_or_keep_user'],
    );
    assert.deepEqual(cleaned[0]!.scope.conditions, [
      { dimension: 'role', operator: 'in', values: ['role_ops'] },
    ]);
    assert.deepEqual(cleaned[1]!.scope.conditions, [
      { dimension: 'user', operator: 'in', values: ['u_a1'] },
    ]);
  });

  test('4. FileControlPlaneStore & InMemoryControlPlaneStore persist V2 rules round-trip and reject prototype-pollution keys in rules[]', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cbi59-file-store-'));
    try {
      const filePath = join(dir, 'cp.json');
      const store1 = new FileControlPlaneStore({ filePath });
      const base = createDefaultPermissionsConfig(V2_CATALOG);
      const v2Rule: PermissionRuleV2 = {
        id: 'rule_persisted_1',
        name: 'Persisted Rule',
        description: 'Round-trip check',
        enabled: true,
        scope: {
          combinator: 'and',
          conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
          groups: [
            {
              combinator: 'or',
              conditions: [{ dimension: 'org_unit', operator: 'in', values: ['bu_alpha'] }],
            },
          ],
        },
        pageConfigs: {
          'overview-today': {
            variables: {
              org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
              region: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['east'] },
            },
          },
        },
        dataSourcePolicies: {
          orders: {
            mode: 'expression',
            expression: {
              combinator: 'all',
              conditions: [
                { field: 'owner_id', operator: 'eq', valueSource: { kind: 'user_attribute', attribute: 'user.userId' } },
              ],
            },
          },
        },
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
      };

      const saved = await store1.savePermissionsConfig(
        'acme-v2',
        { ...base, rules: [v2Rule] },
        'u_admin',
        'save-v2',
      );
      assert.equal(saved.config.schemaVersion, 3);
      assert.equal(saved.config.rules?.length, 1);

      const store2 = new FileControlPlaneStore({ filePath });
      const reloaded = await store2.getPermissionsConfig('acme-v2');
      assert.deepEqual(reloaded, saved.config);

      const mem = new InMemoryControlPlaneStore();
      const memSaved = await mem.savePermissionsConfig(
        'acme-v2',
        { ...base, rules: [v2Rule] },
        'u_admin',
        'mem-v2',
      );
      (memSaved.config.rules as PermissionRuleV2[]).push({ ...v2Rule, id: 'mutated' });
      const memReloaded = await mem.getPermissionsConfig('acme-v2');
      assert.equal(memReloaded?.rules?.length, 1);

      const rawJson = readFileSync(filePath, 'utf8');
      const protoPagePath = join(dir, 'proto-page.json');
      writeFileSync(protoPagePath, rawJson.replace('"overview-today":', '"__proto__":'), 'utf8');
      assert.throws(() => new FileControlPlaneStore({ filePath: protoPagePath }), /unsafe key "__proto__"/);

      const protoVarPath = join(dir, 'proto-var.json');
      writeFileSync(protoVarPath, rawJson.replace('"org_dept":', '"constructor":'), 'utf8');
      assert.throws(() => new FileControlPlaneStore({ filePath: protoVarPath }), /unsafe key "constructor"/);

      const protoRuleIdPath = join(dir, 'proto-id.json');
      writeFileSync(protoRuleIdPath, rawJson.replace('"rule_persisted_1"', '"prototype"'), 'utf8');
      assert.throws(() => new FileControlPlaneStore({ filePath: protoRuleIdPath }), /unsafe key "prototype"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('5. HTTP CRUD /api/admin/permissions/rules lifecycle, CSRF/403, sourceOrigin clearing, legacy /pages resync, effective vs simulate parity, role deletion cleanup, and Layer-1 slice expression check', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi59-http-'));
    const fileStorePath = join(lakeRoot, 'cp-state.json');
    const srv = await startTestServer(lakeRoot, fileStorePath);

    try {
      const adminLogin = await httpCall(srv.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-admin' },
      });
      assert.equal(adminLogin.status, 200);
      const adminCookie = extractSessionCookie(adminLogin.headers);

      const allowRes = await httpCall(srv.baseUrl, '/api/admin/permissions/login-allowlist', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { allowedUserIds: ['usr_synth_analyst', 'u_b1_dual'], allowedEmails: [], allowedDeptIds: [] },
      });
      assert.equal(allowRes.status, 200);
      assert.equal((JSON.parse(allowRes.text) as AdminPermissionsUpdateResponse).config.schemaVersion, 3);

      const aliceLogin = await httpCall(srv.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-analyst' },
      });
      assert.equal(aliceLogin.status, 200);
      const aliceCookie = extractSessionCookie(aliceLogin.headers);

      const csrfFail = await httpCall(srv.baseUrl, '/api/admin/permissions/rules', {
        method: 'POST',
        headers: { cookie: adminCookie, origin: 'https://evil.example' },
        body: { name: 'Bad Origin' },
      });
      assert.equal(csrfFail.status, 403);

      const nonAdminGet = await httpCall(srv.baseUrl, '/api/admin/permissions/rules', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(nonAdminGet.status, 403);

      const nonAdminPost = await httpCall(srv.baseUrl, '/api/admin/permissions/rules', {
        method: 'POST',
        headers: { cookie: aliceCookie, origin: ORIGIN },
        body: { name: 'Forbidden' },
      });
      assert.equal(nonAdminPost.status, 403);

      const initRules = await httpCall(srv.baseUrl, '/api/admin/permissions/rules', {
        headers: { cookie: adminCookie },
      });
      assert.equal(initRules.status, 200);
      assert.deepEqual((JSON.parse(initRules.text) as AdminPermissionsRulesResponse).rules, []);

      const createRole = await httpCall(srv.baseUrl, '/api/admin/permissions/roles', {
        method: 'POST',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { id: 'role_sales', name: 'Sales', description: 'Sales team' },
      });
      assert.equal(createRole.status, 201);
      assert.equal((JSON.parse(createRole.text) as AdminPermissionsRoleMutationResponse).config.schemaVersion, 3);

      const assignRole = await httpCall(srv.baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { userId: 'usr_synth_analyst', roleIds: ['role_sales'] },
      });
      assert.equal(assignRole.status, 200);

      const postRule = await httpCall(srv.baseUrl, '/api/admin/permissions/rules', {
        method: 'POST',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: {
          id: 'rule_sales_v2',
          name: 'Sales Unified V2',
          description: 'Isolated overview-today vs projects + expression orders',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'role', operator: 'in', values: ['role_sales'] }],
          },
          pageConfigs: {
            'overview-today': {
              variables: {
                org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
                region: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['east'] },
              },
            },
            projects: {
              variables: {
                org_dept: {
                  mode: 'dynamic',
                  allowUnfilteredAll: false,
                  orgTreeMode: 'self_and_descendants',
                },
                owner_user: { mode: 'dynamic', allowUnfilteredAll: false, dynamicBinding: 'user.self' },
              },
            },
          },
          dataSourcePolicies: {
            orders: {
              mode: 'expression',
              expression: {
                combinator: 'all',
                conditions: [
                  { field: 'owner_id', operator: 'eq', valueSource: { kind: 'user_attribute', attribute: 'user.userId' } },
                ],
              },
            },
          },
        },
      });
      assert.equal(postRule.status, 201);
      const postBody = JSON.parse(postRule.text) as AdminPermissionsRuleMutationResponse;
      assert.equal(postBody.rule?.id, 'rule_sales_v2');
      assert.equal(postBody.config.schemaVersion, 3);
      const revAfterPost = postBody.policyRevision;

      const effRes = await httpCall(srv.baseUrl, '/api/permissions/effective', {
        headers: { cookie: aliceCookie },
      });
      assert.equal(effRes.status, 200);
      const effBody = JSON.parse(effRes.text) as EffectivePermissionsResponse;

      const simRes = await httpCall(srv.baseUrl, '/api/admin/permissions/simulate?userId=usr_synth_analyst', {
        headers: { cookie: adminCookie },
      });
      assert.equal(simRes.status, 200);
      const simBody = JSON.parse(simRes.text) as AdminPermissionsSimulateResponse;

      assert.deepEqual(effBody.allowedPages, simBody.simulation.allowedPages);
      assert.ok(effBody.allowedPages.includes('project-detail'));
      assert.ok(effBody.allowedPages.includes('client-detail'));
      assert.deepEqual(effBody.variables, {
        mode: simBody.simulation.variables.mode,
        allowUnfilteredAll: simBody.simulation.variables.allowUnfilteredAll,
        allowedValues: simBody.simulation.variables.allowedValues,
        ...(simBody.simulation.variables.orgBindingMode !== undefined
          ? { orgBindingMode: simBody.simulation.variables.orgBindingMode }
          : {}),
        ...(simBody.simulation.variables.orgTreeMode !== undefined
          ? { orgTreeMode: simBody.simulation.variables.orgTreeMode }
          : {}),
      });
      assert.deepEqual(
        effBody.pageVariables?.['overview-today']?.org_dept?.allowedValues,
        ['bu_alpha'],
      );
      assert.deepEqual(
        effBody.pageVariables?.projects?.org_dept?.allowedValues,
        ['bu_alpha::team_a1', 'bu_alpha::team_a1::squad_1'],
      );
      assert.deepEqual(
        effBody.pageVariables?.['overview-today']?.org_dept?.allowedValues,
        simBody.simulation.pageVariables?.['overview-today']?.org_dept?.allowedValues,
      );
      assert.deepEqual(simBody.simulation.matchedRules, [
        { ruleId: 'rule_sales_v2', ruleName: 'Sales Unified V2' },
      ]);

      const manifestRes = await httpCall(srv.baseUrl, '/api/datasets/manifest', {
        headers: { cookie: adminCookie },
      });
      assert.equal(manifestRes.status, 200);
      const manifestBody = JSON.parse(manifestRes.text) as {
        slices: Array<{ name: string; url: string }>;
      };
      const ordersSlice = manifestBody.slices.find((s) => s.name === 'orders_summary');
      assert.ok(ordersSlice?.url, 'Expected signed URL for orders_summary in manifest');
      const unauthSlice = await httpCall(srv.baseUrl, ordersSlice.url);
      assert.equal(unauthSlice.status, 403);
      assert.equal(JSON.parse(unauthSlice.text).code, 'FORBIDDEN');

      const legacyPagesRes = await httpCall(srv.baseUrl, '/api/admin/permissions/pages', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: {
          defaultPolicy: {
            allowedPages: ['overview'],
            variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_beta'] },
          },
          roleRules: {},
        },
      });
      assert.equal(legacyPagesRes.status, 200);
      const legacyPagesBody = JSON.parse(legacyPagesRes.text) as AdminPermissionsUpdateResponse;
      assert.equal(legacyPagesBody.config.schemaVersion, 3);
      assert.ok(legacyPagesBody.config.rules?.some((r) => r.id === 'rule_sales_v2'));
      const migratedDefault = legacyPagesBody.config.rules?.find((r) => r.id === 'migrated_default');
      assert.ok(migratedDefault);
      assert.equal(migratedDefault.sourceOrigin?.kind, 'default_policy');

      const putMigrated = await httpCall(
        srv.baseUrl,
        '/api/admin/permissions/rules/migrated_default',
        {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            name: 'Member Native V2',
            description: 'Promoted from migrated default',
            enabled: true,
            scope: {
              combinator: 'and',
              conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
            },
            pageConfigs: { 'overview-month': {} },
            dataSourcePolicies: {},
          },
        },
      );
      assert.equal(putMigrated.status, 200);
      const putMigratedBody = JSON.parse(putMigrated.text) as AdminPermissionsRuleMutationResponse;
      assert.equal(putMigratedBody.rule?.sourceOrigin, undefined);
      assert.equal(putMigratedBody.rule?.name, 'Member Native V2');
      assert.ok(putMigratedBody.policyRevision > revAfterPost);

      const legacyDsAfterPromote = await httpCall(
        srv.baseUrl,
        '/api/admin/permissions/data-sources',
        {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            defaultRules: {
              orders: { mode: 'org_bound', orgBindingMode: 'l1' },
            },
            roleRules: {},
          },
        },
      );
      assert.equal(legacyDsAfterPromote.status, 200);
      const legacyDsBody = JSON.parse(legacyDsAfterPromote.text) as AdminPermissionsUpdateResponse;
      const preservedNative = legacyDsBody.config.rules?.find((r) => r.id === 'migrated_default');
      assert.ok(preservedNative, 'Promoted native V2 rule migrated_default must survive legacy data-sources update');
      assert.equal(preservedNative.name, 'Member Native V2');
      assert.equal(preservedNative.sourceOrigin, undefined);
      assert.deepEqual(Object.keys(preservedNative.pageConfigs), ['overview-month']);
      const disambiguatedLegacy = legacyDsBody.config.rules?.find(
        (r) => r.id !== 'migrated_default' && r.sourceOrigin?.kind === 'default_policy',
      );
      assert.ok(disambiguatedLegacy, 'New legacy rule must receive a non-colliding ID');
      const legacyOrdersRule = disambiguatedLegacy.dataSourcePolicies.orders;
      assert.ok(legacyOrdersRule);
      if (isDataSourcePolicyV3(legacyOrdersRule)) {
        assert.equal(legacyOrdersRule.enabled, true);
        assert.equal(legacyOrdersRule.recordScope.kind, 'related_to_me');
      } else {
        assert.equal(legacyOrdersRule.mode, 'org_bound');
      }
      const delLegacyCompat = await httpCall(
        srv.baseUrl,
        `/api/admin/permissions/rules/${encodeURIComponent(disambiguatedLegacy.id)}`,
        {
          method: 'DELETE',
          headers: { cookie: adminCookie, origin: ORIGIN },
        },
      );
      assert.equal(delLegacyCompat.status, 200);

      const put404 = await httpCall(srv.baseUrl, '/api/admin/permissions/rules/does_not_exist', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: {
          name: 'Ghost',
          scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }] },
          pageConfigs: {},
          dataSourcePolicies: {},
        },
      });
      assert.equal(put404.status, 404);

      const del404 = await httpCall(srv.baseUrl, '/api/admin/permissions/rules/does_not_exist', {
        method: 'DELETE',
        headers: { cookie: adminCookie, origin: ORIGIN },
      });
      assert.equal(del404.status, 404);

      const delRole = await httpCall(srv.baseUrl, '/api/admin/permissions/roles/role_sales', {
        method: 'DELETE',
        headers: { cookie: adminCookie, origin: ORIGIN },
      });
      assert.equal(delRole.status, 200);
      const delRoleBody = JSON.parse(delRole.text) as AdminPermissionsRoleMutationResponse;
      assert.equal(delRoleBody.config.schemaVersion, 3);
      assert.equal(delRoleBody.config.rules?.some((r) => r.id === 'rule_sales_v2'), false);
      assert.equal(delRoleBody.config.rules?.some((r) => r.id === 'migrated_default'), true);

      const delLastRule = await httpCall(
        srv.baseUrl,
        '/api/admin/permissions/rules/migrated_default',
        {
          method: 'DELETE',
          headers: { cookie: adminCookie, origin: ORIGIN },
        },
      );
      assert.equal(delLastRule.status, 200);
      const delLastBody = JSON.parse(delLastRule.text) as AdminPermissionsRuleMutationResponse;
      assert.deepEqual(delLastBody.rules, []);

      const effAfterDeleteAll = await httpCall(srv.baseUrl, '/api/permissions/effective', {
        headers: { cookie: aliceCookie },
      });
      const effAfterDeleteBody = JSON.parse(effAfterDeleteAll.text) as EffectivePermissionsResponse;
      assert.deepEqual(effAfterDeleteBody.allowedPages, ['activities']);
      assert.deepEqual(effAfterDeleteBody.variables, {
        mode: 'manual',
        allowUnfilteredAll: false,
        allowedValues: [],
      });

      const bulkRes = await httpCall(srv.baseUrl, '/api/admin/permissions/rules', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: {
          rules: [
            {
              id: 'bulk_rule_1',
              name: 'Bulk Rule 1',
              scope: {
                combinator: 'and',
                conditions: [{ dimension: 'user', operator: 'in', values: ['u_a1'] }],
              },
              pageConfigs: { departments: {} },
              dataSourcePolicies: { invoices: { mode: 'all' } },
            },
          ],
        },
      });
      assert.equal(bulkRes.status, 200);
      const bulkBody = JSON.parse(bulkRes.text) as AdminPermissionsRuleMutationResponse;
      assert.equal(bulkBody.rules?.length, 1);
      assert.equal(bulkBody.rules?.[0]?.id, 'bulk_rule_1');

      const cfgRes = await httpCall(srv.baseUrl, '/api/admin/permissions/config', {
        headers: { cookie: adminCookie },
      });
      assert.equal(cfgRes.status, 200);
      const cfgBody = JSON.parse(cfgRes.text) as AdminPermissionsConfigResponse;
      assert.equal(cfgBody.config.schemaVersion, 3);
      assert.equal(cfgBody.config.rules?.[0]?.id, 'bulk_rule_1');
    } finally {
      await srv.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('5b. [B3 regression] FileControlPlaneStore V1 persisted JSON boot preserves CBI-58 zero-default (rules: []) and catalog non-:: L1/L2 not_in exclusions', async () => {
    const wrapPersistedV1 = (v1Config: Record<string, unknown>) =>
      JSON.stringify(
        {
          schemaVersion: 1,
          securityEpoch: {
            globalEpoch: 1,
            mcpEnabled: true,
            killSwitchActive: false,
            policyRevision: 1,
            triggeredBy: null,
            reason: null,
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
          sessions: [],
          departments: [],
          users: [],
          orgCursors: [],
          latestCursorProviderId: null,
          processedOrgEventIds: [],
          deviceCodes: [],
          policies: [],
          auditLogs: [],
          permissionsConfigs: {
            'acme-v2': v1Config,
          },
        },
        null,
        2,
      );

    const lakeRootA = mkdtempSync(join(tmpdir(), 'cbi59-v1-zero-'));
    const fileStorePathA = join(lakeRootA, 'cp-v1-zero.json');
    writeFileSync(
      fileStorePathA,
      wrapPersistedV1({
        schemaVersion: 1,
        revision: 1,
        updatedAt: '2026-12-01T00:00:00.000Z',
        updatedBy: 'legacy-admin',
        loginAllowlist: { mode: 'allowlist', allowedDeptIds: [], allowedUserIds: ['usr_synth_analyst'], allowedEmails: [] },
        roles: [BUILTIN_DEFAULT_ROLE],
        userRoleAssignments: {},
        pagePolicies: {
          defaultPolicy: {
            allowedPages: ['activities'],
            variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] },
          },
          roleRules: {},
          deptRules: {},
          userOverrides: {},
        },
        dataSourcePolicies: {
          defaultRules: {
            orders: { mode: 'denied' },
            invoices: { mode: 'denied' },
            expenses: { mode: 'denied' },
            budget_reviews: { mode: 'denied' },
          },
          roleRules: {},
          deptRules: {},
          userOverrides: {},
        },
      }),
      'utf8',
    );
    const srvA = await startTestServer(lakeRootA, fileStorePathA);
    try {
      const adminLogin = await httpCall(srvA.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-admin' },
      });
      const adminCookie = extractSessionCookie(adminLogin.headers);
      const rulesRes = await httpCall(srvA.baseUrl, '/api/admin/permissions/rules', {
        headers: { cookie: adminCookie },
      });
      assert.equal(rulesRes.status, 200);
      const rulesBody = JSON.parse(rulesRes.text) as AdminPermissionsRulesResponse;
      assert.deepEqual(
        rulesBody.rules,
        [],
        'V1 CBI-58 zero-default config loaded via FileControlPlaneStore must yield rules: [] (no bogus migrated_default)',
      );
    } finally {
      await srvA.close();
      rmSync(lakeRootA, { recursive: true, force: true });
    }

    const lakeRootB = mkdtempSync(join(tmpdir(), 'cbi59-v1-dept-'));
    const fileStorePathB = join(lakeRootB, 'cp-v1-dept.json');
    writeFileSync(
      fileStorePathB,
      wrapPersistedV1({
        schemaVersion: 1,
        revision: 1,
        updatedAt: '2026-12-01T00:00:00.000Z',
        updatedBy: 'legacy-admin',
        loginAllowlist: { mode: 'allowlist', allowedDeptIds: [], allowedUserIds: ['usr_synth_analyst'], allowedEmails: [] },
        roles: [BUILTIN_DEFAULT_ROLE],
        userRoleAssignments: {},
        pagePolicies: {
          defaultPolicy: {
            allowedPages: ['activities'],
            variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] },
          },
          roleRules: {},
          deptRules: {
            dept_alpha: {
              allowedPages: ['overview', 'departments'],
              variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
            },
            dept_a1: {
              allowedPages: ['overview-today'],
              variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha::team_a1'] },
            },
          },
          userOverrides: {},
        },
        dataSourcePolicies: {
          defaultRules: {
            orders: { mode: 'denied' },
            invoices: { mode: 'denied' },
            expenses: { mode: 'denied' },
            budget_reviews: { mode: 'denied' },
          },
          roleRules: {},
          deptRules: {},
          userOverrides: {},
        },
      }),
      'utf8',
    );
    const srvB = await startTestServer(lakeRootB, fileStorePathB);
    try {
      const adminLogin = await httpCall(srvB.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-admin' },
      });
      const adminCookie = extractSessionCookie(adminLogin.headers);
      const rulesRes = await httpCall(srvB.baseUrl, '/api/admin/permissions/rules', {
        headers: { cookie: adminCookie },
      });
      assert.equal(rulesRes.status, 200);
      const rulesBody = JSON.parse(rulesRes.text) as AdminPermissionsRulesResponse;
      assert.equal(
        rulesBody.rules.some((r) => r.id === 'migrated_default'),
        false,
        'Zero-default activities must not produce migrated_default alongside deptRules',
      );
      const alphaRule = rulesBody.rules.find((r) => r.sourceOrigin?.key === 'dept_alpha');
      assert.ok(alphaRule, 'Expected migrated dept_alpha rule');
      const notInCond = alphaRule.scope.conditions.find(
        (c) => c.dimension === 'org_unit' && c.operator === 'not_in',
      );
      assert.ok(
        notInCond && notInCond.values.includes('dept_a1'),
        `Expected catalog-aware not_in exclusion of descendant dept_a1 in dept_alpha rule, got ${JSON.stringify(alphaRule.scope)}`,
      );
    } finally {
      await srvB.close();
      rmSync(lakeRootB, { recursive: true, force: true });
    }

    const lakeRootC = mkdtempSync(join(tmpdir(), 'cbi59-v1-sibling-del-'));
    const fileStorePathC = join(lakeRootC, 'cp-v1-sibling-del.json');
    writeFileSync(
      fileStorePathC,
      wrapPersistedV1({
        schemaVersion: 1,
        revision: 1,
        updatedAt: '2026-12-01T00:00:00.000Z',
        updatedBy: 'legacy-admin',
        loginAllowlist: { mode: 'allowlist', allowedDeptIds: [], allowedUserIds: ['usr_synth_analyst'], allowedEmails: [] },
        roles: [BUILTIN_DEFAULT_ROLE],
        userRoleAssignments: {},
        pagePolicies: {
          defaultPolicy: {
            allowedPages: ['projects'],
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
          roleRules: {},
          deptRules: {
            dept_alpha: {
              allowedPages: ['departments'],
              variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_alpha'] },
            },
          },
          userOverrides: {},
        },
        dataSourcePolicies: {
          defaultRules: {
            orders: { mode: 'denied' },
            invoices: { mode: 'denied' },
            expenses: { mode: 'denied' },
            budget_reviews: { mode: 'denied' },
          },
          roleRules: {},
          deptRules: {},
          userOverrides: {},
        },
      }),
      'utf8',
    );
    const srvC = await startTestServer(lakeRootC, fileStorePathC);
    try {
      const adminLogin = await httpCall(srvC.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-admin' },
      });
      const adminCookie = extractSessionCookie(adminLogin.headers);

      const initRulesRes = await httpCall(srvC.baseUrl, '/api/admin/permissions/rules', {
        headers: { cookie: adminCookie },
      });
      assert.equal(initRulesRes.status, 200);
      const initRules = (JSON.parse(initRulesRes.text) as AdminPermissionsRulesResponse).rules;
      assert.ok(initRules.some((r) => r.id === 'migrated_page_dept_dept_alpha'));
      const initDefault = initRules.find((r) => r.id === 'migrated_page_default');
      assert.ok(initDefault);
      assert.equal(initDefault.sourceOrigin?.catalogNormalized, true);

      const delSibling = await httpCall(
        srvC.baseUrl,
        '/api/admin/permissions/rules/migrated_page_dept_dept_alpha',
        {
          method: 'DELETE',
          headers: { cookie: adminCookie, origin: ORIGIN },
        },
      );
      assert.equal(delSibling.status, 200);

      const afterRulesRes = await httpCall(srvC.baseUrl, '/api/admin/permissions/rules', {
        headers: { cookie: adminCookie },
      });
      assert.equal(afterRulesRes.status, 200);
      const afterRules = (JSON.parse(afterRulesRes.text) as AdminPermissionsRulesResponse).rules;
      assert.equal(afterRules.length, 1);
      assert.equal(afterRules[0]?.id, 'migrated_page_default');
      const preservedNotIn = afterRules[0]?.scope.conditions.find(
        (c) => c.dimension === 'org_unit' && c.operator === 'not_in',
      );
      assert.ok(
        preservedNotIn && preservedNotIn.values.includes('dept_alpha'),
        `Surviving migrated_page_default must retain org_unit not_in ['dept_alpha'], got ${JSON.stringify(afterRules[0]?.scope)}`,
      );

      const simRes = await httpCall(
        srvC.baseUrl,
        '/api/admin/permissions/simulate?userId=usr_synth_analyst',
        { headers: { cookie: adminCookie } },
      );
      assert.equal(simRes.status, 200);
      const simBody = JSON.parse(simRes.text) as AdminPermissionsSimulateResponse;
      assert.equal(
        simBody.simulation.allowedPages.includes('projects'),
        false,
        'Deleting dept_alpha rule must NOT silently widen migrated_page_default to dept_alpha users',
      );

      const delSurviving = await httpCall(
        srvC.baseUrl,
        '/api/admin/permissions/rules/migrated_page_default',
        {
          method: 'DELETE',
          headers: { cookie: adminCookie, origin: ORIGIN },
        },
      );
      assert.equal(delSurviving.status, 200);
      const delSurvivingBody = JSON.parse(delSurviving.text) as AdminPermissionsRuleMutationResponse;
      assert.deepEqual(delSurvivingBody.rules, []);
    } finally {
      await srvC.close();
      rmSync(lakeRootC, { recursive: true, force: true });
    }
  });

  test('6. Tier-1 PBT-1 (seed 20261259, N=200): AND/OR multi-dimension & nested group scope matching matches independent reference boolean evaluator', () => {
    const rng = createRng(20261259);
    const orgStore = makeOrgStore();
    const roleDefs: PermissionRoleDefinition[] = [
      BUILTIN_DEFAULT_ROLE,
      { id: 'r_sales', name: 'Sales', description: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'r_ops', name: 'Ops', description: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'r_fin', name: 'Fin', description: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    ];

    interface UserOracle {
      readonly identity: AuthUserIdentity;
      readonly assignedCustomRoles: readonly string[];
      readonly userTokens: ReadonlySet<string>;
      readonly emailLower: string;
      readonly orgTokensLower: ReadonlySet<string>;
    }

    const users: readonly UserOracle[] = [
      {
        identity: makeIdentity({}),
        assignedCustomRoles: ['r_sales'],
        userTokens: new Set(['u_a1', 'feishu:u_a1', 'ou_alice_a1', 'feishu:ou_alice_a1']),
        emailLower: 'alice.a1@example.com',
        orgTokensLower: new Set(['dept_root', 'root', 'dept_alpha', 'bu_alpha', 'alpha_alias', 'dept_a1', 'bu_alpha::team_a1', 'team-a1']),
      },
      {
        identity: makeIdentity({
          userId: 'u_b1_dual',
          displayName: 'Bob DualDept',
          email: 'Bob.B1@Example.com',
          departmentId: 'dept_b1',
          ancestorDeptIds: ['dept_root', 'dept_beta', 'dept_b1'],
          externalSubjectId: 'ou_bob_b1',
        }),
        assignedCustomRoles: [],
        userTokens: new Set(['u_b1_dual', 'feishu:u_b1_dual', 'ou_bob_b1', 'feishu:ou_bob_b1']),
        emailLower: 'bob.b1@example.com',
        orgTokensLower: new Set(['dept_root', 'root', 'dept_beta', 'bu_beta', 'beta_alias', 'dept_b1', 'bu_beta::team_b1', 'dept_gamma', 'bu_gamma']),
      },
      {
        identity: makeIdentity({
          userId: 'feishu:ou_charlie',
          displayName: 'Charlie Gamma',
          email: 'charlie@example.com',
          departmentId: 'dept_gamma',
          ancestorDeptIds: ['dept_root', 'dept_gamma'],
          externalSubjectId: 'ou_charlie',
        }),
        assignedCustomRoles: ['r_ops', 'r_fin'],
        userTokens: new Set(['feishu:ou_charlie', 'ou_charlie']),
        emailLower: 'charlie@example.com',
        orgTokensLower: new Set(['dept_root', 'root', 'dept_gamma', 'bu_gamma']),
      },
    ];

    const config: PermissionsPolicyConfig = {
      ...createDefaultPermissionsConfig(V2_CATALOG),
      roles: roleDefs,
      userRoleAssignments: {
        u_a1: ['r_sales'],
        'feishu:ou_charlie': ['r_ops', 'r_fin'],
      },
    };

    const roleUniverse = [DEFAULT_FALLBACK_ROLE_ID, 'r_sales', 'r_ops', 'r_fin'];
    const userUniverse = ['u_a1', 'feishu:u_a1', 'ou_bob_b1', 'ou_charlie', 'alice.a1@example.com', 'u_nobody'];
    const orgUniverse = ['bu_alpha', 'ALPHA_ALIAS', 'bu_alpha::team_a1', 'bu_beta', 'bu_beta::team_b1', 'bu_gamma'];

    const randomCond = (): RuleScopeCondition => {
      const dimension = pick(rng, ['role', 'user', 'org_unit'] as const);
      const operator = pick(rng, ['in', 'not_in'] as const);
      const universe = dimension === 'role' ? roleUniverse : dimension === 'user' ? userUniverse : orgUniverse;
      const values = rng() < 0.08 ? [] : pickNonEmptySubset(rng, universe, 0.4);
      return { dimension, operator, values };
    };

    const randomGroup = (depth: number): RuleScopeGroup => {
      const combinator = pick(rng, ['and', 'or'] as const);
      if (rng() < 0.06) {
        return { combinator, conditions: [] };
      }
      const condCount = Math.floor(rng() * 3) + (depth === 3 ? 1 : 0);
      const conditions: RuleScopeCondition[] = [];
      for (let i = 0; i < condCount; i += 1) {
        conditions.push(randomCond());
      }
      const groups: RuleScopeGroup[] = [];
      if (depth < 3 && (conditions.length === 0 || rng() < 0.55)) {
        const subCount = Math.floor(rng() * 2) + 1;
        for (let i = 0; i < subCount; i += 1) {
          groups.push(randomGroup(depth + 1));
        }
      }
      return { combinator, conditions, ...(groups.length > 0 ? { groups } : {}) };
    };

    const oracleEvalCond = (cond: RuleScopeCondition, u: UserOracle): boolean => {
      if (cond.values.length === 0) return false;
      const effectiveRoles = u.assignedCustomRoles.length > 0 ? u.assignedCustomRoles : [DEFAULT_FALLBACK_ROLE_ID];
      let hit = false;
      if (cond.dimension === 'role') {
        hit = cond.values.some((v) => effectiveRoles.includes(v));
      } else if (cond.dimension === 'user') {
        hit = cond.values.some((v) => u.userTokens.has(v) || v.toLowerCase() === u.emailLower);
      } else {
        hit = cond.values.some((v) => u.orgTokensLower.has(v.toLowerCase()));
      }
      return cond.operator === 'in' ? hit : !hit;
    };

    const oracleEvalGroup = (g: RuleScopeGroup, u: UserOracle, depth: number): boolean => {
      if (depth > 3) return false;
      const cs = g.conditions ?? [];
      const gs = g.groups ?? [];
      if (cs.length === 0 && gs.length === 0) return false;
      if (g.combinator === 'and') {
        return cs.every((c) => oracleEvalCond(c, u)) && gs.every((sub) => oracleEvalGroup(sub, u, depth + 1));
      }
      return cs.some((c) => oracleEvalCond(c, u)) || gs.some((sub) => oracleEvalGroup(sub, u, depth + 1));
    };

    for (let trial = 0; trial < 200; trial += 1) {
      const scope = randomGroup(1);
      const u = pick(rng, users);
      const expected = oracleEvalGroup(scope, u, 1);
      const actual = matchesRuleScope(scope, {
        identity: u.identity,
        config,
        orgStore,
        catalog: V2_CATALOG,
      });
      assert.equal(
        actual,
        expected,
        `PBT-1 mismatch at trial=${trial} user=${u.identity.userId} scope=${JSON.stringify(scope)}`,
      );
    }
  });

  test('7. Tier-1 PBT-2 (seed 20261260, N=200): multi-rule union monotonicity holds across allowedPages, pageVariables, and dataSources', () => {
    const rng = createRng(20261260);
    const orgStore = makeOrgStore();
    const orgMatcher = createCatalogOrgHierarchyMatcher(V2_CATALOG);
    const baseCfg = createDefaultPermissionsConfig(V2_CATALOG);
    const allPages = ['overview-today', 'overview-month', 'overview', 'departments', 'people-cost', 'projects', 'funnel'];
    const orgNodes = ['bu_alpha', 'bu_alpha::team_a1', 'bu_alpha::team_a2', 'bu_beta', 'bu_beta::team_b1', 'bu_gamma'];
    const regions = ['east', 'west', 'north'];
    const owners = ['u_a1', 'u_b1_dual', 'feishu:ou_charlie'];
    const dsKeys = ['orders', 'invoices', 'expenses', 'budget_reviews'];

    const randomVarRule = (varKey: string): PageVariableRuleV2 => {
      const mode = pick(rng, ['all', 'dynamic', 'manual'] as const);
      if (mode === 'all') {
        return { mode: 'all', allowUnfilteredAll: true };
      }
      if (mode === 'dynamic') {
        const dynamicBinding =
          varKey === 'org_dept'
            ? pick(rng, ['user.l1Dept', 'user.l2Dept', 'user.orgSubtree'] as const)
            : varKey === 'region'
              ? 'user.region'
              : pick(rng, ['user.self', 'user.email'] as const);
        return { mode: 'dynamic', allowUnfilteredAll: rng() < 0.4, dynamicBinding };
      }
      const pool = varKey === 'org_dept' ? orgNodes : varKey === 'region' ? regions : owners;
      return { mode: 'manual', allowUnfilteredAll: rng() < 0.4, manualValues: pickSubset(rng, pool, 0.4) };
    };

    const randomRule = (id: string): PermissionRuleV2 => {
      const pageConfigs: Record<string, PageAccessConfigV2> = {};
      if (rng() < 0.12) {
        pageConfigs['*'] = {
          variables: { org_dept: randomVarRule('org_dept'), region: randomVarRule('region') },
        };
      } else {
        for (const p of pickSubset(rng, allPages, 0.4)) {
          const vars: Record<string, PageVariableRuleV2> = {};
          if (rng() < 0.8) vars.org_dept = randomVarRule('org_dept');
          if (rng() < 0.7) vars.region = randomVarRule('region');
          if ((p === 'projects' || p === 'people-cost') && rng() < 0.7) {
            vars.owner_user = randomVarRule('owner_user');
          }
          pageConfigs[p] = Object.keys(vars).length > 0 ? { variables: vars } : {};
        }
      }

      const dataSourcePolicies: Record<string, DataSourceRule> = {};
      for (const dsKey of dsKeys) {
        if (rng() < 0.55) {
          const mode = pick(rng, ['all', 'org_bound', 'manual', 'denied'] as const);
          if (mode === 'org_bound') {
            dataSourcePolicies[dsKey] = {
              mode: 'org_bound',
              orgBindingMode: pick(rng, ['l1', 'l2', 'self_and_descendants'] as const),
            };
          } else if (mode === 'manual') {
            dataSourcePolicies[dsKey] = { mode: 'manual', manualValues: pickSubset(rng, orgNodes, 0.4) };
          } else {
            dataSourcePolicies[dsKey] = { mode };
          }
        }
      }

      return {
        id,
        name: `Rule ${id}`,
        description: '',
        enabled: true,
        scope: {
          combinator: 'or',
          conditions: [
            { dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] },
            { dimension: 'org_unit', operator: 'in', values: pickNonEmptySubset(rng, ['bu_alpha', 'bu_beta', 'bu_gamma'], 0.5) },
          ],
        },
        pageConfigs,
        dataSourcePolicies,
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
      };
    };

    const isOrgValueCovered = (val: string, superset: readonly string[]): boolean => {
      if (superset.includes('*')) return true;
      return superset.some((s) => s === val || orgMatcher([val], [s], 'org_subtree_of'));
    };

    const user = makeIdentity({});

    for (let trial = 0; trial < 200; trial += 1) {
      const baseCount = Math.floor(rng() * 4);
      const baseRules: PermissionRuleV2[] = [];
      for (let i = 0; i < baseCount; i += 1) {
        baseRules.push(randomRule(`base_${trial}_${i}`));
      }
      const extraRule = randomRule(`extra_${trial}`);

      const resBefore = resolveEffectivePermissions({
        identity: user,
        config: { ...baseCfg, rules: baseRules },
        catalog: V2_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: 1,
        permHash: 'ph-before',
      });
      const resAfter = resolveEffectivePermissions({
        identity: user,
        config: { ...baseCfg, rules: [...baseRules, extraRule] },
        catalog: V2_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: 2,
        permHash: 'ph-after',
      });

      if (!resAfter.allowedPages.includes('*')) {
        assert.equal(resBefore.allowedPages.includes('*'), false, `PBT-2 wildcard page shrank at trial=${trial}`);
        for (const p of resBefore.allowedPages) {
          assert.ok(
            resAfter.allowedPages.includes(p),
            `PBT-2 page "${p}" lost after adding rule at trial=${trial}`,
          );
        }
      }

      for (const [pageId, beforeVars] of Object.entries(resBefore.pageVariables ?? {})) {
        const afterVars = resAfter.pageVariables?.[pageId] ?? resAfter.pageVariables?.['*'];
        assert.ok(afterVars, `PBT-2 missing pageVariables[${pageId}] after adding rule at trial=${trial}`);
        for (const [varKey, beforePerm] of Object.entries(beforeVars)) {
          const afterPerm: EffectivePageVariablePermission | undefined = afterVars[varKey];
          assert.ok(afterPerm, `PBT-2 missing pageVariables[${pageId}][${varKey}] at trial=${trial}`);
          if (beforePerm.allowUnfilteredAll) {
            assert.equal(
              afterPerm.allowUnfilteredAll,
              true,
              `PBT-2 allowUnfilteredAll shrank on ${pageId}.${varKey} at trial=${trial}`,
            );
          }
          for (const val of beforePerm.allowedValues) {
            if (varKey === 'org_dept') {
              assert.ok(
                isOrgValueCovered(val, afterPerm.allowedValues),
                `PBT-2 org value "${val}" lost on ${pageId}.${varKey} at trial=${trial}`,
              );
            } else {
              assert.ok(
                afterPerm.allowedValues.includes('*') || afterPerm.allowedValues.includes(val),
                `PBT-2 value "${val}" lost on ${pageId}.${varKey} at trial=${trial}`,
              );
            }
          }
        }
      }

      for (const dsKey of dsKeys) {
        const beforeDs = resBefore.dataSources[dsKey]!;
        const afterDs = resAfter.dataSources[dsKey]!;
        if (beforeDs.allowed) {
          assert.equal(afterDs.allowed, true, `PBT-2 dataSources.${dsKey}.allowed shrank at trial=${trial}`);
        }
        if (beforeDs.mode === 'all') {
          assert.equal(afterDs.mode, 'all', `PBT-2 dataSources.${dsKey} mode all shrank at trial=${trial}`);
        }
        for (const val of beforeDs.allowedValues) {
          assert.ok(
            isOrgValueCovered(val, afterDs.allowedValues),
            `PBT-2 dataSources.${dsKey} value "${val}" lost at trial=${trial}`,
          );
        }
      }
    }
  });

  test('8. Tier-1 PBT-3 (seed 20261261, N=200): v1 -> v2 migration idempotency AND losslessness vs independent v1 reference oracle', () => {
    const rng = createRng(20261261);
    const orgStore = makeOrgStore();
    const roles: PermissionRoleDefinition[] = [
      BUILTIN_DEFAULT_ROLE,
      { id: 'r_one', name: 'Role One', description: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'r_two', name: 'Role Two', description: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    ];
    const optionalPages = ['overview-today', 'overview-month', 'overview', 'departments', 'people-cost', 'projects', 'funnel'];
    const deptKeys = ['bu_alpha', 'bu_alpha::team_a1', 'bu_beta', 'bu_beta::team_b1', 'bu_gamma'];
    const dsKeys = ['orders', 'invoices', 'expenses', 'budget_reviews'];

    interface V1UserSpec {
      readonly identity: AuthUserIdentity;
      readonly candidateKeys: readonly string[];
      readonly deptKeysPriority: readonly string[];
    }

    const userSpecs: readonly V1UserSpec[] = [
      {
        identity: makeIdentity({}),
        candidateKeys: ['u_a1', 'ou_alice_a1', 'feishu:u_a1', 'feishu:ou_alice_a1'],
        deptKeysPriority: ['bu_alpha::team_a1', 'bu_alpha'],
      },
      {
        identity: makeIdentity({
          userId: 'u_b1_dual',
          displayName: 'Bob DualDept',
          email: 'Bob.B1@Example.com',
          departmentId: 'dept_b1',
          ancestorDeptIds: ['dept_root', 'dept_beta', 'dept_b1'],
          externalSubjectId: 'ou_bob_b1',
        }),
        candidateKeys: ['u_b1_dual', 'ou_bob_b1', 'feishu:u_b1_dual', 'feishu:ou_bob_b1'],
        deptKeysPriority: ['bu_beta::team_b1', 'bu_beta', 'bu_gamma'],
      },
      {
        identity: makeIdentity({
          userId: 'feishu:ou_charlie',
          displayName: 'Charlie Gamma',
          email: 'charlie@example.com',
          departmentId: 'dept_gamma',
          ancestorDeptIds: ['dept_root', 'dept_gamma'],
          externalSubjectId: 'ou_charlie',
        }),
        candidateKeys: ['feishu:ou_charlie', 'ou_charlie'],
        deptKeysPriority: ['bu_gamma'],
      },
      {
        identity: makeIdentity({
          userId: 'u_alpha_l1',
          displayName: 'Dana AlphaL1',
          email: 'dana@example.com',
          departmentId: 'dept_alpha',
          ancestorDeptIds: ['dept_root', 'dept_alpha'],
          externalSubjectId: 'ou_dana',
        }),
        candidateKeys: ['u_alpha_l1', 'ou_dana', 'feishu:u_alpha_l1', 'feishu:ou_dana'],
        deptKeysPriority: ['bu_alpha'],
      },
    ];

    const randomV1PageRule = (): PagePolicyRule => {
      const mode = pick(rng, ['all', 'org_bound', 'manual'] as readonly VariableScopeMode[]);
      const allowUnfilteredAll = mode === 'all' ? true : rng() < 0.5;
      const manualValues = mode === 'manual' ? pickSubset(rng, deptKeys, 0.4) : [];
      const orgBindingMode =
        mode === 'org_bound' ? pick(rng, ['l1', 'l2', 'self_and_descendants'] as const) : undefined;
      const allowedPages =
        rng() < 0.12 ? ['*'] : pickNonEmptySubset(rng, optionalPages, 0.35);
      return {
        allowedPages,
        variables: {
          mode,
          allowUnfilteredAll,
          manualValues,
          ...(orgBindingMode !== undefined ? { orgBindingMode } : {}),
        },
      };
    };

    const randomV1DsRule = (): DataSourceRule => {
      const mode = pick(rng, ['all', 'org_bound', 'manual', 'denied'] as readonly DataSourceRuleMode[]);
      if (mode === 'org_bound') {
        return { mode: 'org_bound', orgBindingMode: pick(rng, ['l1', 'l2', 'self_and_descendants'] as const) };
      }
      if (mode === 'manual') {
        return { mode: 'manual', manualValues: pickSubset(rng, deptKeys, 0.4) };
      }
      return { mode };
    };

    const randomPartialDsSet = (): Partial<DataSourcePolicySet> => {
      const out: Record<string, DataSourceRule> = {};
      for (const k of dsKeys) {
        if (rng() < 0.5) {
          out[k] = randomV1DsRule();
        }
      }
      return out;
    };

    const oracleResolveV1 = (v1: PermissionsPolicyConfig, spec: V1UserSpec) => {
      const customRoles = (v1.roles ?? []).filter((r) => !r.isBuiltin && r.id !== DEFAULT_FALLBACK_ROLE_ID);
      const roleSet = new Set(customRoles.map((r) => r.id));
      const matchedRoleIds = new Set<string>();
      for (const k of spec.candidateKeys) {
        for (const rId of v1.userRoleAssignments?.[k] ?? []) {
          if (roleSet.has(rId)) matchedRoleIds.add(rId);
        }
      }
      const assigned = customRoles.filter((r) => matchedRoleIds.has(r.id));
      const graph = {
        deptMap: new Map(orgStore.listDepartments().map((d) => [d.deptId, d])),
        orgUser: orgStore.getUser(spec.identity.userId),
        primaryDeptId: orgStore.getUser(spec.identity.userId)?.primaryDeptId ?? spec.identity.departmentId,
        secondaryDeptIds: (orgStore.getUser(spec.identity.userId)?.deptIds ?? []).filter(
          (id) => id !== (orgStore.getUser(spec.identity.userId)?.primaryDeptId ?? spec.identity.departmentId),
        ),
      };

      const mapLegacyOrgToV3 = (mode?: string) =>
        mode === 'l1' || mode === 'ancestors_self_and_descendants'
          ? ('ancestors_self_and_descendants' as const)
          : ('self_and_descendants' as const);

      if (assigned.length > 0) {
        const pEntries = assigned
          .map((r) => ({ role: r, rule: v1.pagePolicies.roleRules?.[r.id] }))
          .filter((x): x is { role: PermissionRoleDefinition; rule: PagePolicyRule } => Boolean(x.rule));

        let varMode: VariableScopeMode = 'manual';
        let allowUnfilteredAll = false;
        let varValues: string[] = [];
        if (pEntries.length > 0) {
          allowUnfilteredAll = pEntries.some(
            (e) =>
              e.rule.variables.mode === 'all' ||
              (e.rule.variables.mode === 'manual' && e.rule.variables.allowUnfilteredAll),
          );
          if (pEntries.some((e) => e.rule.variables.mode === 'all')) {
            varMode = 'all';
            allowUnfilteredAll = true;
            varValues = ['*'];
          } else {
            const anyOrgBound = pEntries.some((e) => e.rule.variables.mode === 'org_bound');
            const anyAncestors = pEntries.some(
              (e) =>
                e.rule.variables.mode === 'org_bound' &&
                mapLegacyOrgToV3(e.rule.variables.orgBindingMode) ===
                  'ancestors_self_and_descendants',
            );
            varMode =
              pEntries.every((e) => e.rule.variables.mode === 'org_bound') || anyAncestors
                ? 'org_bound'
                : 'manual';
            const tree = anyOrgBound
              ? buildArbitraryOrgTree({ graph, catalog: V1_PARITY_CATALOG })
              : undefined;
            const unioned = unionOrgNodeValues(
              pEntries.map((e) => ({
                values:
                  e.rule.variables.mode === 'org_bound'
                    ? resolveOrgValuesByMode(
                        spec.identity,
                        graph,
                        V1_PARITY_CATALOG,
                        mapLegacyOrgToV3(e.rule.variables.orgBindingMode),
                      )
                    : anyOrgBound && tree
                      ? e.rule.variables.manualValues.flatMap((v) =>
                          tree.byKey.has(v)
                            ? resolveNodeKeysByOrgTreeMode(tree, [v], 'self_and_descendants')
                                .matchedKeys
                            : [v],
                        )
                      : e.rule.variables.manualValues,
                roleId: e.role.id,
                roleName: e.role.name,
              })),
              V1_PARITY_CATALOG,
              { collapseDescendants: !anyOrgBound },
            );
            varValues = unioned.values;
          }
        }

        const isVisibleForPage = (pageId: string): boolean => {
          if (pageId === 'activities') return true;
          const matching = pEntries.filter(
            (e) => e.rule.allowedPages.includes('*') || e.rule.allowedPages.includes(pageId),
          );
          if (matching.length === 0) return false;
          if (matching.some((e) => e.rule.variables.mode === 'all')) return true;
          return matching.some((e) =>
            e.rule.variables.mode === 'org_bound'
              ? resolveOrgValuesByMode(
                  spec.identity,
                  graph,
                  V1_PARITY_CATALOG,
                  mapLegacyOrgToV3(e.rule.variables.orgBindingMode),
                ).length > 0
              : e.rule.variables.manualValues.length > 0,
          );
        };

        let allowedPages: string[];
        if (pEntries.length === 0) {
          allowedPages = ['activities'];
        } else if (pEntries.some((e) => e.rule.allowedPages.includes('*'))) {
          const allPageIds = V1_PARITY_CATALOG.pages.map((p) => p.id);
          const surviving = allPageIds.filter((pid) => isVisibleForPage(pid));
          allowedPages = surviving.length === allPageIds.length ? ['*'] : surviving;
        } else {
          const seen = new Set<string>();
          const ordered: string[] = [];
          for (const e of pEntries) {
            for (const p of e.rule.allowedPages) {
              if (!seen.has(p) && isVisibleForPage(p)) {
                seen.add(p);
                ordered.push(p);
              }
            }
          }
          if (!seen.has('activities')) ordered.push('activities');
          allowedPages = ordered;
        }

        const dataSources: Record<string, { allowed: boolean }> = {};
        for (const dsKey of dsKeys) {
          const grants = assigned
            .map((r) => ({ role: r, rule: v1.dataSourcePolicies.roleRules?.[r.id]?.[dsKey] }))
            .filter(
              (x): x is { role: PermissionRoleDefinition; rule: DataSourceLegacyRule } =>
                Boolean(x.rule) && isDataSourceLegacyRule(x.rule) && x.rule.mode !== 'denied',
            );
          if (grants.some((g) => g.rule.mode === 'all')) {
            dataSources[dsKey] = { allowed: true };
          } else if (grants.length === 0) {
            dataSources[dsKey] = { allowed: false };
          } else {
            const anyNonEmpty = grants.some((g) =>
              g.rule.mode === 'org_bound'
                ? resolveOrgValuesByMode(
                    spec.identity,
                    graph,
                    V1_PARITY_CATALOG,
                    mapLegacyOrgToV3(g.rule.orgBindingMode),
                  ).length > 0
                : (g.rule.manualValues ?? []).length > 0,
            );
            dataSources[dsKey] = { allowed: anyNonEmpty };
          }
        }
        return { allowedPages, variables: { mode: varMode, allowUnfilteredAll, allowedValues: varValues }, dataSources };
      }

      let pRule: PagePolicyRule | undefined;
      for (const k of spec.candidateKeys) {
        if (v1.pagePolicies.userOverrides?.[k]) {
          pRule = v1.pagePolicies.userOverrides[k];
          break;
        }
      }
      if (!pRule) {
        for (const dk of spec.deptKeysPriority) {
          if (v1.pagePolicies.deptRules?.[dk]) {
            pRule = v1.pagePolicies.deptRules[dk];
            break;
          }
        }
      }
      if (!pRule) pRule = v1.pagePolicies.defaultPolicy;

      const varValues =
        pRule.variables.mode === 'all'
          ? ['*']
          : pRule.variables.mode === 'org_bound'
            ? resolveOrgValuesByMode(
                spec.identity,
                graph,
                V1_PARITY_CATALOG,
                mapLegacyOrgToV3(pRule.variables.orgBindingMode),
              )
            : [...pRule.variables.manualValues];
      const allowUnfilteredAll =
        pRule.variables.mode === 'all'
          ? true
          : pRule.variables.mode === 'org_bound'
            ? false
            : pRule.variables.allowUnfilteredAll;
      const zeroVars = pRule.variables.mode !== 'all' && varValues.length === 0;
      const allowedPages = zeroVars
        ? ['activities']
        : pRule.allowedPages.includes('*')
          ? ['*']
          : pRule.allowedPages.includes('activities')
            ? [...pRule.allowedPages]
            : [...pRule.allowedPages, 'activities'];

      const dataSources: Record<string, { allowed: boolean }> = {};
      for (const dsKey of dsKeys) {
        let dsRule: DataSourceRule | undefined;
        for (const k of spec.candidateKeys) {
          if (v1.dataSourcePolicies.userOverrides?.[k]?.[dsKey]) {
            dsRule = v1.dataSourcePolicies.userOverrides[k]![dsKey];
            break;
          }
        }
        if (!dsRule) {
          for (const dk of spec.deptKeysPriority) {
            if (v1.dataSourcePolicies.deptRules?.[dk]?.[dsKey]) {
              dsRule = v1.dataSourcePolicies.deptRules[dk]![dsKey];
              break;
            }
          }
        }
        const legacyDsRule: DataSourceLegacyRule =
          dsRule && isDataSourceLegacyRule(dsRule) ? dsRule : { mode: 'denied' };
        if (!dsRule && v1.dataSourcePolicies.defaultRules[dsKey] && isDataSourceLegacyRule(v1.dataSourcePolicies.defaultRules[dsKey])) {
          const defRule = v1.dataSourcePolicies.defaultRules[dsKey] as DataSourceLegacyRule;
          const vals =
            defRule.mode === 'all'
              ? ['*']
              : defRule.mode === 'denied'
                ? []
                : defRule.mode === 'org_bound'
                  ? resolveOrgValuesByMode(
                      spec.identity,
                      graph,
                      V1_PARITY_CATALOG,
                      mapLegacyOrgToV3(defRule.orgBindingMode),
                    )
                  : [...(defRule.manualValues ?? [])];
          dataSources[dsKey] = {
            allowed: defRule.mode === 'all' ? true : defRule.mode === 'denied' ? false : vals.length > 0,
          };
        } else {
          const vals =
            legacyDsRule.mode === 'all'
              ? ['*']
              : legacyDsRule.mode === 'denied'
                ? []
                : legacyDsRule.mode === 'org_bound'
                  ? resolveOrgValuesByMode(
                      spec.identity,
                      graph,
                      V1_PARITY_CATALOG,
                      mapLegacyOrgToV3(legacyDsRule.orgBindingMode),
                    )
                  : [...(legacyDsRule.manualValues ?? [])];
          dataSources[dsKey] = {
            allowed:
              legacyDsRule.mode === 'all'
                ? true
                : legacyDsRule.mode === 'denied'
                  ? false
                  : vals.length > 0,
          };
        }
      }
      return { allowedPages, variables: { mode: pRule.variables.mode, allowUnfilteredAll, allowedValues: varValues }, dataSources };
    };

    for (let trial = 0; trial < 200; trial += 1) {
      const zeroDefault = trial % 10 === 0;
      const pageRoleRules: Record<string, PagePolicyRule> = {};
      const dsRoleRules: Record<string, Partial<DataSourcePolicySet>> = {};
      for (const rId of ['r_one', 'r_two']) {
        if (rng() < 0.6) pageRoleRules[rId] = randomV1PageRule();
        if (rng() < 0.6) dsRoleRules[rId] = randomPartialDsSet();
      }
      const pageDeptRules: Record<string, PagePolicyRule> = {};
      const dsDeptRules: Record<string, Partial<DataSourcePolicySet>> = {};
      for (const dk of deptKeys) {
        if (rng() < 0.35) pageDeptRules[dk] = randomV1PageRule();
        if (rng() < 0.35) dsDeptRules[dk] = randomPartialDsSet();
      }
      const pageUserOverrides: Record<string, PagePolicyRule> = {};
      const dsUserOverrides: Record<string, Partial<DataSourcePolicySet>> = {};
      for (const uKey of ['u_a1', 'ou_bob_b1', 'ou_charlie']) {
        if (rng() < 0.3) pageUserOverrides[uKey] = randomV1PageRule();
        if (rng() < 0.3) dsUserOverrides[uKey] = randomPartialDsSet();
      }
      const defaultRules: Record<string, DataSourceRule> = {};
      for (const k of dsKeys) {
        if (zeroDefault) {
          defaultRules[k] = { mode: 'denied' };
        } else if (rng() < 0.8) {
          defaultRules[k] = randomV1DsRule();
        }
      }
      const userRoleAssignments: Record<string, readonly string[]> = {};
      for (const spec of userSpecs) {
        if (rng() < 0.45) {
          userRoleAssignments[spec.identity.userId] = pickNonEmptySubset(rng, ['r_one', 'r_two'], 0.6);
        }
      }

      const v1Config: PermissionsPolicyConfig = {
        schemaVersion: 1,
        updatedAt: '2026-12-14T00:00:00.000Z',
        updatedBy: 'u_admin',
        revision: trial + 1,
        roles,
        userRoleAssignments,
        loginAllowlist: { mode: 'allowlist', allowedUserIds: [], allowedEmails: [], allowedDeptIds: [] },
        pagePolicies: {
          defaultPolicy: zeroDefault
            ? { allowedPages: [], variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] } }
            : randomV1PageRule(),
          roleRules: pageRoleRules,
          deptRules: pageDeptRules,
          userOverrides: pageUserOverrides,
        },
        dataSourcePolicies: {
          defaultRules,
          roleRules: dsRoleRules,
          deptRules: dsDeptRules,
          userOverrides: dsUserOverrides,
        },
      };

      const migrated1 = migratePermissionsConfigV1ToV2(v1Config, V1_PARITY_CATALOG);
      const migrated2 = migratePermissionsConfigV1ToV2(migrated1, V1_PARITY_CATALOG);
      assert.equal(migrated1.schemaVersion, 2);
      assert.deepEqual(migrated2, migrated1, `PBT-3 idempotency violated at trial=${trial}`);

      for (const spec of userSpecs) {
        const expected = oracleResolveV1(v1Config, spec);
        const fromV1 = resolveEffectivePermissions({
          identity: spec.identity,
          config: v1Config,
          catalog: V1_PARITY_CATALOG,
          orgStore,
          isAdmin: false,
          isGuest: false,
          policyRevision: trial + 1,
          permHash: 'ph-v1',
        });
        const fromV2 = resolveEffectivePermissions({
          identity: spec.identity,
          config: migrated1,
          catalog: V1_PARITY_CATALOG,
          orgStore,
          isAdmin: false,
          isGuest: false,
          policyRevision: trial + 1,
          permHash: 'ph-v2',
        });

        assert.deepEqual(fromV2.allowedPages, fromV1.allowedPages, `PBT-3 v1!=v2 pages trial=${trial} user=${spec.identity.userId}`);
        assert.deepEqual(fromV2.allowedPages, expected.allowedPages, `PBT-3 oracle!=v2 pages trial=${trial} user=${spec.identity.userId}`);
        assert.equal(fromV2.variables.mode, expected.variables.mode, `PBT-3 var mode trial=${trial} user=${spec.identity.userId}`);
        assert.equal(
          fromV2.variables.allowUnfilteredAll,
          expected.variables.allowUnfilteredAll,
          `PBT-3 allowUnfilteredAll trial=${trial} user=${spec.identity.userId}`,
        );
        assert.deepEqual(
          fromV2.variables.allowedValues,
          expected.variables.allowedValues,
          `PBT-3 var values trial=${trial} user=${spec.identity.userId}`,
        );
        assert.deepEqual(fromV2.variables, fromV1.variables, `PBT-3 v1!=v2 variables trial=${trial} user=${spec.identity.userId}`);
        for (const dsKey of dsKeys) {
          assert.equal(
            fromV2.dataSources[dsKey]?.allowed,
            expected.dataSources[dsKey]?.allowed,
            `PBT-3 oracle!=v2 ds.${dsKey} trial=${trial} user=${spec.identity.userId}`,
          );
          assert.deepEqual(
            fromV2.dataSources[dsKey],
            fromV1.dataSources[dsKey],
            `PBT-3 v1!=v2 ds.${dsKey} trial=${trial} user=${spec.identity.userId}`,
          );
        }
      }
    }
  });

  test('9. Tier-1 PBT-4 (seed 20261262, N=200): per-page variable isolation guarantees mutating pageConfigs[pageA].variables never alters pageVariables[pageB]', () => {
    const rng = createRng(20261262);
    const orgStore = makeOrgStore();
    const baseCfg = createDefaultPermissionsConfig(V2_CATALOG);
    const independentPages = ['overview-today', 'overview-month', 'overview', 'departments', 'people-cost', 'projects', 'funnel'] as const;
    const orgNodes = ['bu_alpha', 'bu_alpha::team_a1', 'bu_beta', 'bu_gamma'];
    const regions = ['east', 'west', 'north'];
    const owners = ['u_a1', 'u_b1_dual', 'feishu:ou_charlie'];

    const randomVar = (varKey: string): PageVariableRuleV2 => {
      const mode = pick(rng, ['all', 'dynamic', 'manual'] as const);
      if (mode === 'all') return { mode: 'all', allowUnfilteredAll: true };
      if (mode === 'dynamic') {
        const dynamicBinding =
          varKey === 'org_dept'
            ? pick(rng, ['user.l1Dept', 'user.l2Dept', 'user.orgSubtree'] as const)
            : varKey === 'region'
              ? 'user.region'
              : pick(rng, ['user.self', 'user.email'] as const);
        return { mode: 'dynamic', allowUnfilteredAll: rng() < 0.5, dynamicBinding };
      }
      const pool = varKey === 'org_dept' ? orgNodes : varKey === 'region' ? regions : owners;
      return { mode: 'manual', allowUnfilteredAll: rng() < 0.5, manualValues: pickSubset(rng, pool, 0.5) };
    };

    const user = makeIdentity({});

    for (let trial = 0; trial < 200; trial += 1) {
      const pageA = pick(rng, independentPages);
      const otherPages = independentPages.filter((p) => p !== pageA);
      const pageB = pick(rng, otherPages);

      const ruleBase: PermissionRuleV2 = {
        id: `iso_rule_${trial}`,
        name: `Isolation Rule ${trial}`,
        description: '',
        enabled: true,
        scope: {
          combinator: 'and',
          conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
        },
        pageConfigs: {
          [pageA]: {
            variables: {
              org_dept: randomVar('org_dept'),
              region: randomVar('region'),
              ...(pageA === 'projects' || pageA === 'people-cost'
                ? { owner_user: randomVar('owner_user') }
                : {}),
            },
          },
          [pageB]: {
            variables: {
              org_dept: randomVar('org_dept'),
              region: randomVar('region'),
              ...(pageB === 'projects' || pageB === 'people-cost'
                ? { owner_user: randomVar('owner_user') }
                : {}),
            },
          },
        },
        dataSourcePolicies: {},
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
      };

      const ruleMutated: PermissionRuleV2 = {
        ...ruleBase,
        pageConfigs: {
          ...ruleBase.pageConfigs,
          [pageA]: {
            variables: {
              org_dept: randomVar('org_dept'),
              region: randomVar('region'),
              ...(pageA === 'projects' || pageA === 'people-cost'
                ? { owner_user: randomVar('owner_user') }
                : {}),
            },
          },
        },
      };

      const resBase = resolveEffectivePermissions({
        identity: user,
        config: { ...baseCfg, rules: [ruleBase] },
        catalog: V2_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: 1,
        permHash: 'ph-iso-1',
      });
      const resMutated = resolveEffectivePermissions({
        identity: user,
        config: { ...baseCfg, rules: [ruleMutated] },
        catalog: V2_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: 2,
        permHash: 'ph-iso-2',
      });

      assert.deepEqual(
        resMutated.pageVariables?.[pageB],
        resBase.pageVariables?.[pageB],
        `PBT-4 isolation violated: mutating ${pageA} altered ${pageB} at trial=${trial}`,
      );
      const ruleMutatedDs: PermissionRuleV2 = {
        ...ruleBase,
        dataSourcePolicies: {
          orders: { mode: 'all' },
          invoices: { mode: 'denied' },
          expenses: { mode: 'manual', manualValues: ['bu_gamma'] },
        },
      };
      const resMutatedDs = resolveEffectivePermissions({
        identity: user,
        config: { ...baseCfg, rules: [ruleMutatedDs] },
        catalog: V2_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: 3,
        permHash: 'ph-iso-3',
      });
      assert.deepEqual(resMutatedDs.allowedPages, resBase.allowedPages);
      assert.deepEqual(resMutatedDs.pageVariables, resBase.pageVariables);
      assert.deepEqual(resMutatedDs.variables, resBase.variables);
    }
  });
});
