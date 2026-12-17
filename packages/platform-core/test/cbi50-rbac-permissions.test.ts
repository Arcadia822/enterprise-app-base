import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  createCatalogOrgHierarchyMatcher,
  DEFAULT_FALLBACK_ROLE_ID,
  evaluateResolvedDataSourceCondition,
  evaluateResolvedDataSourceExpressions,
  isDataSourceLegacyRule,
  validateApiDomainExtension,
  type AdminPermissionsConfigResponse,
  type AdminPermissionsRoleMutationResponse,
  type AdminPermissionsRolesResponse,
  type AdminPermissionsSimulateResponse,
  type ApiDomainExtension,
  type AuthPermissionsResponse,
  type AuthUserIdentity,
  type ColumnWhitelist,
  type DataSourceLegacyRule,
  type DataSourcePermissionsRowFilterInput,
  type DataSourcePermissionsWhereCompileInput,
  type DataSourcePoliciesConfig,
  type DataSourceRule,
  type DatasetManifestResponse,
  type DomainCerbosPolicyBundle,
  type DomainPermissionsCatalog,
  type DrilldownResponse,
  type EffectivePermissionsResponse,
  type OrgDepartmentNode,
  type OrgUserNode,
  type PagePoliciesConfig,
  type PagePolicyRule,
  type PermissionsPolicyConfig,
  type ResolvedDataSourceExpressionClause,
} from '@local-bi/contracts';
import {
  BUILTIN_DEFAULT_ROLE,
  createDefaultPermissionsConfig,
  createMockIdentityProvider,
  createPlatformServer,
  extractAllowedValuesFromExpressionClauses,
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  isUserAllowedToLogin,
  normalizePermissionsPolicyConfig,
  resolveAuthConfigFromEnv,
  resolveEffectivePermissions,
  resolveEffectivePermissionsWithAttribution,
  unionOrgNodeValues,
  validateDataSourcePoliciesUpdate,
  validatePagePoliciesUpdate,
} from '../src/index.ts';

const TEST_SECRET = 'cbi50-rbac-permissions-test-secret-32b!';
const ORIGIN = 'http://127.0.0.1:3000';
const SEED = 20261214;

const RBAC_CATALOG: DomainPermissionsCatalog = {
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
      id: 'orders-board',
      group: 'core',
      label: { zh: '订单看板', en: 'Orders Board' },
      supportsVariableFilter: true,
    },
    {
      id: 'analytics',
      group: 'analytics',
      label: { zh: '分析', en: 'Analytics' },
      supportsVariableFilter: true,
    },
    {
      id: 'order-detail',
      group: 'detail',
      label: { zh: '订单详情', en: 'Order Detail' },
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
      label: { zh: '贝塔事业部', en: 'Beta BU' },
      level: 1,
      aliases: ['dept_beta'],
    },
    {
      key: 'bu_beta::region_south',
      canonicalId: 'DEPT_B_SOUTH',
      label: { zh: '南部大区', en: 'Region South' },
      level: 2,
      parentKey: 'bu_beta',
      aliases: ['dept_b_south'],
    },
  ],
  variables: [
    {
      key: 'org_scope',
      kind: 'org_hierarchy',
      label: { zh: '组织范围', en: 'Org Scope' },
      supportedOrgModes: ['self_and_descendants', 'ancestors_self_and_descendants'],
      nodes: [
        {
          key: 'bu_alpha',
          canonicalId: 'DEPT_ALPHA',
          label: { zh: '阿尔法事业部', en: 'Alpha BU' },
          level: 1,
          aliases: ['dept_alpha'],
        },
        {
          key: 'bu_alpha::team_a1',
          canonicalId: 'DEPT_A1',
          label: { zh: '团队A1', en: 'Team A1' },
          fullLabel: { zh: '阿尔法事业部 / 团队A1', en: 'Alpha BU / Team A1' },
          level: 2,
          parentKey: 'bu_alpha',
          aliases: ['dept_a1'],
        },
        {
          key: 'bu_alpha::team_a1::squad_1',
          canonicalId: 'DEPT_A1_S1',
          label: { zh: '小队1', en: 'Squad 1' },
          fullLabel: { zh: '阿尔法事业部 / 团队A1 / 小队1', en: 'Alpha BU / Team A1 / Squad 1' },
          level: 3,
          parentKey: 'bu_alpha::team_a1',
          aliases: ['dept_a1_s1'],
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
          label: { zh: '贝塔事业部', en: 'Beta BU' },
          level: 1,
          aliases: ['dept_beta'],
        },
        {
          key: 'bu_beta::region_south',
          canonicalId: 'DEPT_B_SOUTH',
          label: { zh: '南部大区', en: 'Region South' },
          level: 2,
          parentKey: 'bu_beta',
          aliases: ['dept_b_south'],
        },
      ],
    },
  ],
  dataSourceUserAttributes: [
    { key: 'user.userId', label: { zh: '用户ID', en: 'User ID' }, valueType: 'scalar' },
    { key: 'user.openId', label: { zh: 'OpenID', en: 'OpenID' }, valueType: 'scalar' },
    { key: 'user.email', label: { zh: '邮箱', en: 'Email' }, valueType: 'scalar' },
    { key: 'user.name', label: { zh: '姓名', en: 'Name' }, valueType: 'scalar' },
    { key: 'user.l1Dept', label: { zh: '一级部门', en: 'L1 Dept' }, valueType: 'org_hierarchy' },
    { key: 'user.l2Dept', label: { zh: '二级部门', en: 'L2 Dept' }, valueType: 'org_hierarchy' },
    {
      key: 'user.orgSubtree',
      label: { zh: '所属部门及子部门', en: 'Org Subtree' },
      valueType: 'org_hierarchy',
    },
  ],
  dataSources: [
    {
      key: 'orders',
      label: { zh: '订单明细', en: 'Orders' },
      description: { zh: '订单明细数据', en: 'Order rows' },
      targetKinds: ['ledger_row'],
      fields: [
        {
          key: 'dept_key',
          label: { zh: '归属部门', en: 'Dept' },
          type: 'org_hierarchy',
          operators: ['eq', 'neq', 'in', 'not_in', 'org_subtree_of', 'org_matches_user'],
        },
        {
          key: 'owner_id',
          label: { zh: '负责人', en: 'Owner' },
          type: 'user_id',
          operators: ['eq', 'neq', 'in', 'not_in'],
        },
        {
          key: 'owner_email',
          label: { zh: '负责人邮箱', en: 'Owner Email' },
          type: 'string',
          operators: ['eq', 'neq', 'contains'],
        },
        {
          key: 'region_tag',
          label: { zh: '区域标签', en: 'Region Tag' },
          type: 'enum',
          operators: ['eq', 'in', 'not_in'],
          enumOptions: [
            { value: 'east', label: { zh: '华东', en: 'East' } },
            { value: 'south', label: { zh: '华南', en: 'South' } },
          ],
        },
      ],
    },
    {
      key: 'invoices',
      label: { zh: '发票明细', en: 'Invoices' },
      description: { zh: '发票明细数据', en: 'Invoice rows' },
      targetKinds: ['ledger_row'],
      fields: [
        {
          key: 'dept_key',
          label: { zh: '归属部门', en: 'Dept' },
          type: 'org_hierarchy',
        },
      ],
    },
    {
      key: 'payments',
      label: { zh: '付款明细', en: 'Payments' },
      description: { zh: '付款明细数据', en: 'Payment rows' },
      targetKinds: ['ledger_row'],
    },
    {
      key: 'shipments',
      label: { zh: '物流明细', en: 'Shipments' },
      description: { zh: '物流明细数据', en: 'Shipment rows' },
      targetKinds: ['ledger_row'],
    },
  ],
};

function makeOrgStore(): InMemoryOrgDirectoryStore {
  const store = new InMemoryOrgDirectoryStore();
  const depts = [
    { deptId: 'dept_root', name: 'Root Org', parentDeptId: null, ancestorDeptIds: ['dept_root'] },
    {
      deptId: 'dept_alpha',
      name: '阿尔法事业部',
      parentDeptId: 'dept_root',
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
    },
    {
      deptId: 'dept_a1',
      name: '团队A1',
      parentDeptId: 'dept_alpha',
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
    },
    {
      deptId: 'dept_a1_s1',
      name: '小队1',
      parentDeptId: 'dept_a1',
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1', 'dept_a1_s1'],
    },
    {
      deptId: 'dept_a2',
      name: '团队A2',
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
      deptId: 'dept_b_south',
      name: '南部大区',
      parentDeptId: 'dept_beta',
      ancestorDeptIds: ['dept_root', 'dept_beta', 'dept_b_south'],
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
      userId: 'u_alpha_l1',
      displayName: 'Alpha Lead',
      primaryDeptId: 'dept_alpha',
      deptIds: ['dept_alpha'],
      ancestorDeptIds: ['dept_root', 'dept_alpha'],
      roles: ['platform_user'] as const,
      externalSubjectId: 'sub_alpha_l1',
      email: 'alpha.lead@example.com',
    },
    {
      userId: 'u_a1',
      displayName: 'User A1',
      primaryDeptId: 'dept_a1',
      deptIds: ['dept_a1'],
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
      roles: ['platform_user'] as const,
      externalSubjectId: 'sub_a1',
      email: 'user.a1@example.com',
      openId: 'open_a1_short',
    },
    {
      userId: 'u_a1_s1',
      displayName: 'User Squad 1',
      primaryDeptId: 'dept_a1_s1',
      deptIds: ['dept_a1_s1'],
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1', 'dept_a1_s1'],
      roles: ['platform_user'] as const,
      externalSubjectId: 'sub_a1_s1',
      email: 'user.s1@example.com',
    },
    {
      userId: 'feishu:open_bob_1',
      displayName: 'Bob South',
      primaryDeptId: 'dept_b_south',
      deptIds: ['dept_b_south'],
      ancestorDeptIds: ['dept_root', 'dept_beta', 'dept_b_south'],
      roles: ['platform_user'] as const,
      externalProvider: 'feishu',
      externalSubjectId: 'open_bob_1',
      openId: 'open_bob_1',
    },
    {
      userId: 'u_admin',
      displayName: 'Platform Admin',
      primaryDeptId: 'dept_root',
      deptIds: ['dept_root'],
      ancestorDeptIds: ['dept_root'],
      roles: ['platform_admin'] as const,
      externalSubjectId: 'sub_admin',
      email: 'admin@example.com',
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
      externalProvider: u.externalProvider ?? 'mock',
      externalSubjectId: u.externalSubjectId,
      attributes: {
        ...(u.email ? { email: u.email } : {}),
        ...(u.openId ? { open_id: u.openId, openId: u.openId } : {}),
        roles: [...u.roles],
      },
    });
  }
  return store;
}

function makeIdentity(overrides: Partial<AuthUserIdentity> = {}): AuthUserIdentity {
  return {
    userId: 'u_a1',
    displayName: 'User A1',
    email: 'user.a1@example.com',
    departmentId: 'dept_a1',
    ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
    roles: ['platform_user'],
    activeSecurityEpoch: 1,
    permVersion: 1,
    externalProvider: 'mock',
    externalSubjectId: 'sub_a1',
    ...overrides,
  };
}

interface HttpResponse {
  readonly status: number;
  readonly headers: IncomingMessage['headers'];
  readonly text: string;
}

function httpCall(
  baseUrl: string,
  path: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  } = {},
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const bodyText = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers: {
          ...(bodyText !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyText !== undefined) {
      req.write(bodyText);
    }
    req.end();
  });
}

function extractCookiePair(headers: IncomingMessage['headers'], cookieName: string): string {
  const raw = headers['set-cookie'];
  const list = !raw ? [] : Array.isArray(raw) ? raw : [raw];
  for (const header of list) {
    const first = header.split(';', 1)[0]?.trim() ?? '';
    if (first.startsWith(`${cookieName}=`)) {
      return first;
    }
  }
  throw new Error(`Missing Set-Cookie for ${cookieName}`);
}

const TEST_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    dept_key: { col: 'dept_key', duckdbType: 'VARCHAR' },
  },
};

async function startRbacTestServer(lakeRoot: string) {
  const orgStore = makeOrgStore();
  const controlPlaneStore = new InMemoryControlPlaneStore();
  const mockProvider = createMockIdentityProvider();
  for (const persona of mockProvider.listSyntheticPersonas?.() ?? []) {
    const id = mockProvider.resolvePersonaIdentity(persona.personaId);
    if (id) {
      orgStore.upsertUser({
        userId: id.userId,
        displayName: id.displayName,
        primaryDeptId: id.departmentId,
        deptIds: [id.departmentId],
        ancestorDeptIds: [...id.ancestorDeptIds],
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
  }

  const domainExtension: ApiDomainExtension = {
    domainId: 'cbi50-rbac-domain',
    slices: [
      {
        name: 'summary_cube',
        lakeArtifact: 'ads/summary_cube.json',
        wave: 1,
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_summary',
        targetKind: 'ledger_row',
        orderBy: ['biz_month'],
      },
    ],
    columnWhitelists: TEST_WHITELIST,
    permissionsCatalog: RBAC_CATALOG,
    drilldownConfig: {
      lakeGlob: 'dwd/biz_month=*/part-*.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'biz_date DESC',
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
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    orgStore,
    controlPlaneStore,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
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

function pickSubset<T>(rng: () => number, items: readonly T[]): T[] {
  return items.filter(() => rng() < 0.45);
}

describe('@local-bi/platform-core CBI-50 RBAC, Org-Hierarchy, and Expressions', () => {
  test('SPI validator validates catalog.variables, dataSourceUserAttributes, and ds.fields cleanly and fails closed on invalid specs', () => {
    const validRes = validateApiDomainExtension({
      domainId: 'acme-rbac',
      slices: [
        {
          name: 'orders_summary',
          lakeArtifact: 'ads/orders_summary.json',
          wave: 1,
          cerbosResource: 'bi_dashboard',
          cerbosAction: 'view_summary',
          targetKind: 'ledger_row',
          orderBy: ['dept_key'],
        },
      ],
      columnWhitelists: TEST_WHITELIST,
      permissionsCatalog: RBAC_CATALOG,
      drilldownConfig: {
        lakeGlob: 'dwd/*.json',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'id',
      },
      mcpTools: [],
    } satisfies ApiDomainExtension);
    assert.equal(validRes.ok, true, JSON.stringify(validRes.issues));

    const badRes = validateApiDomainExtension({
      domainId: 'acme-rbac',
      slices: [],
      columnWhitelists: {},
      permissionsCatalog: {
        ...RBAC_CATALOG,
        variables: [
          {
            key: 'org_scope',
            kind: 'invalid_kind' as unknown as 'org_hierarchy',
            label: { zh: '组织', en: 'Org' },
            supportedOrgModes: ['bad_mode' as unknown as 'l1'],
            nodes: [
              {
                key: 'n1',
                canonicalId: 'N1',
                label: { zh: 'N1', en: 'N1' },
                level: 0,
              },
            ],
          },
        ],
        dataSourceUserAttributes: [
          {
            key: 'user.badAttr' as unknown as 'user.email',
            label: { zh: 'Bad', en: 'Bad' },
            valueType: 'bad_type' as unknown as 'scalar',
          },
        ],
        dataSources: [
          {
            key: 'orders',
            label: { zh: '订单', en: 'Orders' },
            description: { zh: '订单', en: 'Orders' },
            fields: [
              {
                key: 'dept_key',
                label: { zh: '部门', en: 'Dept' },
                type: 'bad_field_type' as unknown as 'string',
                operators: ['bad_op' as unknown as 'eq'],
              },
            ],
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
    assert.equal(badRes.ok, false);
    const codes = new Set(badRes.issues.map((i) => i.code));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_VARIABLE_KIND'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_VARIABLE_ORG_MODES'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_VARIABLE_NODE_LEVEL'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_USER_ATTRIBUTE_KEY'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_USER_ATTRIBUTE_VALUE_TYPE'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_DS_FIELD_TYPE'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_DS_FIELD_OPERATORS'));
  });

  test('Role CRUD HTTP API + strict user-only assignment enforcement + policyRevision & cascade cleanup', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi50-http-roles-'));
    const srv = await startRbacTestServer(lakeRoot);
    try {
      const loginAdmin = await httpCall(srv.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-admin' },
      });
      assert.equal(loginAdmin.status, 200);
      const adminCookie = extractCookiePair(loginAdmin.headers, 'bi_sid');

      const cfgRes = await httpCall(srv.baseUrl, '/api/admin/permissions/config', {
        headers: { cookie: adminCookie },
      });
      assert.equal(cfgRes.status, 200);
      const cfgBody = JSON.parse(cfgRes.text) as AdminPermissionsConfigResponse;
      assert.ok(cfgBody.config.roles?.some((r) => r.id === DEFAULT_FALLBACK_ROLE_ID && r.isBuiltin));

      const rolesRes0 = await httpCall(srv.baseUrl, '/api/admin/permissions/roles', {
        headers: { cookie: adminCookie },
      });
      assert.equal(rolesRes0.status, 200);
      const rolesBody0 = JSON.parse(rolesRes0.text) as AdminPermissionsRolesResponse;
      assert.equal(rolesBody0.roles.length, 2);
      assert.equal(rolesBody0.roles[0]?.id, DEFAULT_FALLBACK_ROLE_ID);
      assert.equal(rolesBody0.roles[1]?.id, 'platform_admin');

      const create1 = await httpCall(srv.baseUrl, '/api/admin/permissions/roles', {
        method: 'POST',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { id: 'role_sales', name: 'Sales Rep', description: 'Regional sales access' },
      });
      assert.equal(create1.status, 201);
      const create1Body = JSON.parse(create1.text) as AdminPermissionsRoleMutationResponse;
      assert.equal(create1Body.role?.id, 'role_sales');
      assert.equal(create1Body.policyRevision, 2);

      const dupCreate = await httpCall(srv.baseUrl, '/api/admin/permissions/roles', {
        method: 'POST',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { name: 'sales rep' },
      });
      assert.equal(dupCreate.status, 400);

      const builtinEdit = await httpCall(
        srv.baseUrl,
        `/api/admin/permissions/roles/${DEFAULT_FALLBACK_ROLE_ID}`,
        {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: { name: 'Renamed Default' },
        },
      );
      assert.equal(builtinEdit.status, 400);
      assert.equal((JSON.parse(builtinEdit.text) as { code: string }).code, 'BUILTIN_ROLE_PROTECTED');

      const builtinDelete = await httpCall(
        srv.baseUrl,
        `/api/admin/permissions/roles/${DEFAULT_FALLBACK_ROLE_ID}`,
        {
          method: 'DELETE',
          headers: { cookie: adminCookie, origin: ORIGIN },
        },
      );
      assert.equal(builtinDelete.status, 400);
      assert.equal(
        (JSON.parse(builtinDelete.text) as { code: string }).code,
        'BUILTIN_ROLE_PROTECTED',
      );

      const edit1 = await httpCall(srv.baseUrl, '/api/admin/permissions/roles/role_sales', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { name: 'Sales Lead', description: 'Updated sales lead' },
      });
      assert.equal(edit1.status, 200);
      const edit1Body = JSON.parse(edit1.text) as AdminPermissionsRoleMutationResponse;
      assert.equal(edit1Body.role?.name, 'Sales Lead');
      assert.equal(edit1Body.policyRevision, 3);

      const forbiddenPayloads: Array<{ path: string; body: Record<string, unknown> }> = [
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['u_a1'], deptIds: ['dept_alpha'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['u_a1'], departmentIds: ['dept_alpha'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['u_a1'], allowedDeptIds: ['dept_alpha'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['u_a1'], orgUnitIds: ['od_1'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['u_a1'], departments: ['bu_alpha'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['u_a1'], deptRules: {} } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['u_a1'], targetKind: 'dept' } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['u_a1'], scope: 'dept' } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['dept_alpha'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['dept_a1'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['bu_alpha'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['bu_alpha::team_a1'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['DEPT_ALPHA'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['od_123'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['od-456'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['dept_custom'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['feishu:dept:99'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['feishu:od_abc'] } },
        { path: '/api/admin/permissions/roles/role_sales/members', body: { userIds: ['x::y'] } },
        { path: '/api/admin/permissions/user-roles', body: { userId: 'dept_alpha', roleIds: ['role_sales'] } },
        { path: '/api/admin/permissions/user-roles', body: { userId: 'bu_alpha::team_a1', roleIds: ['role_sales'] } },
        { path: '/api/admin/permissions/user-roles', body: { userId: 'u_a1', roleIds: ['role_sales'], deptIds: ['dept_a1'] } },
      ];

      for (const bad of forbiddenPayloads) {
        const res = await httpCall(srv.baseUrl, bad.path, {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: bad.body,
        });
        assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(bad.body)}`);
        assert.equal(
          (JSON.parse(res.text) as { code: string }).code,
          'ORG_UNIT_ROLE_ASSIGNMENT_FORBIDDEN',
          `Expected ORG_UNIT_ROLE_ASSIGNMENT_FORBIDDEN for ${JSON.stringify(bad.body)}`,
        );
      }

      const afterRejectRoles = await httpCall(srv.baseUrl, '/api/admin/permissions/roles', {
        headers: { cookie: adminCookie },
      });
      assert.equal((JSON.parse(afterRejectRoles.text) as AdminPermissionsRolesResponse).policyRevision, 3);

      const membersOk = await httpCall(srv.baseUrl, '/api/admin/permissions/roles/role_sales/members', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { userIds: ['u_a1', 'feishu:open_bob_1'] },
      });
      assert.equal(membersOk.status, 200);
      const membersOkBody = JSON.parse(membersOk.text) as AdminPermissionsRoleMutationResponse;
      assert.deepEqual(membersOkBody.userIds, ['u_a1', 'feishu:open_bob_1']);
      assert.deepEqual(membersOkBody.config.userRoleAssignments, {
        u_a1: ['role_sales'],
        'feishu:open_bob_1': ['role_sales'],
      });

      const badPages = await httpCall(srv.baseUrl, '/api/admin/permissions/pages', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: {
          defaultPolicy: {
            allowedPages: ['overview'],
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
          roleRules: {
            nonexistent_role: {
              allowedPages: ['orders-board'],
              variables: { mode: 'org_bound', allowUnfilteredAll: false, manualValues: [] },
            },
          },
        },
      });
      assert.equal(badPages.status, 400);

      const goodPages = await httpCall(srv.baseUrl, '/api/admin/permissions/pages', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: {
          defaultPolicy: {
            allowedPages: ['overview'],
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
          roleRules: {
            role_sales: {
              allowedPages: ['orders-board'],
              variables: {
                mode: 'org_bound',
                allowUnfilteredAll: false,
                manualValues: [],
                orgBindingMode: 'l1',
              },
            },
          },
        },
      });
      assert.equal(goodPages.status, 200);

      const goodDs = await httpCall(srv.baseUrl, '/api/admin/permissions/data-sources', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: {
          defaultRules: {
            orders: { mode: 'denied' },
          },
          roleRules: {
            role_sales: {
              orders: {
                mode: 'expression',
                expression: {
                  combinator: 'all',
                  conditions: [
                    { field: 'dept_key', operator: 'equals_user_l1' },
                    {
                      field: 'owner_email',
                      operator: 'eq',
                      valueSource: { kind: 'user_attribute', attribute: 'user.email' },
                    },
                  ],
                },
              },
            },
          },
        },
      });
      assert.equal(goodDs.status, 200);

      const simRes = await httpCall(srv.baseUrl, '/api/admin/permissions/simulate?userId=u_a1', {
        headers: { cookie: adminCookie },
      });
      assert.equal(simRes.status, 200);
      const simBody = JSON.parse(simRes.text) as AdminPermissionsSimulateResponse;
      assert.deepEqual(simBody.simulation.assignedRoles, [
        { roleId: 'role_sales', roleName: 'Sales Lead' },
      ]);
      assert.equal(simBody.simulation.usedDefaultFallback, false);
      assert.deepEqual(simBody.simulation.allowedPages, ['orders-board', 'activities']);
      assert.equal(simBody.simulation.variables.mode, 'org_bound');
      assert.equal(simBody.simulation.variables.orgBindingMode, undefined);
      assert.equal(simBody.simulation.variables.orgTreeMode, 'ancestors_self_and_descendants');
      assert.deepEqual(simBody.simulation.variables.allowedValues, [
        'bu_alpha',
        'bu_alpha::team_a1',
        'bu_alpha::team_a1::squad_1',
      ]);
      assert.equal(simBody.simulation.dataSources.orders?.allowed, true);
      assert.equal(simBody.simulation.dataSources.orders?.mode, 'expression');
      assert.deepEqual(simBody.simulation.dataSources.orders?.allowedValues, [
        'bu_alpha',
        'bu_alpha::team_a1',
      ]);
      assert.equal(simBody.simulation.dataSources.invoices?.allowed, false);
      assert.equal(simBody.simulation.dataSources.invoices?.mode, 'denied');

      const delRes = await httpCall(srv.baseUrl, '/api/admin/permissions/roles/role_sales', {
        method: 'DELETE',
        headers: { cookie: adminCookie, origin: ORIGIN },
      });
      assert.equal(delRes.status, 200);
      const delBody = JSON.parse(delRes.text) as AdminPermissionsRoleMutationResponse;
      assert.equal(delBody.deletedRoleId, 'role_sales');
      assert.deepEqual(delBody.config.userRoleAssignments, {});
      assert.deepEqual(delBody.config.pagePolicies.roleRules, {});
      assert.deepEqual(delBody.config.dataSourcePolicies.roleRules, {});
    } finally {
      await srv.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('Multi-role union, orgBindingMode (l1/l2/self_and_descendants), L1-subsumes-L2, and expression union', () => {
    const orgStore = makeOrgStore();
    const base = createDefaultPermissionsConfig(RBAC_CATALOG);

    const config: PermissionsPolicyConfig = {
      ...base,
      roles: [
        BUILTIN_DEFAULT_ROLE,
        {
          id: 'r_l1_var',
          name: 'L1 Variable Role',
          description: '',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
        {
          id: 'r_l2_var',
          name: 'L2 Variable Role',
          description: '',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
        {
          id: 'r_subtree',
          name: 'Subtree Role',
          description: '',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
        {
          id: 'r_expr_owner',
          name: 'Expr Owner Role',
          description: '',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
        {
          id: 'r_all_shipments',
          name: 'All Shipments Role',
          description: '',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
        {
          id: 'r_empty_rules',
          name: 'Empty Rules Role',
          description: '',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
      ],
      userRoleAssignments: {
        u_a1: ['r_l1_var', 'r_l2_var', 'r_expr_owner', 'r_all_shipments'],
        u_a1_s1: ['r_subtree'],
        u_alpha_l1: ['r_empty_rules'],
      },
      pagePolicies: {
        defaultPolicy: {
          allowedPages: ['overview'],
          variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
        },
        roleRules: {
          r_l1_var: {
            allowedPages: ['orders-board'],
            variables: {
              mode: 'org_bound',
              allowUnfilteredAll: false,
              manualValues: [],
              orgBindingMode: 'l1',
            },
          },
          r_l2_var: {
            allowedPages: ['analytics'],
            variables: {
              mode: 'org_bound',
              allowUnfilteredAll: false,
              manualValues: [],
              orgBindingMode: 'l2',
            },
          },
          r_subtree: {
            allowedPages: ['orders-board'],
            variables: {
              mode: 'org_bound',
              allowUnfilteredAll: false,
              manualValues: [],
              orgBindingMode: 'self_and_descendants',
            },
          },
        },
      },
      dataSourcePolicies: {
        defaultRules: {
          orders: { mode: 'all' },
          invoices: { mode: 'all' },
          payments: { mode: 'all' },
          shipments: { mode: 'all' },
        },
        roleRules: {
          r_l1_var: {
            orders: { mode: 'org_bound', orgBindingMode: 'l1' },
            invoices: { mode: 'org_bound', orgBindingMode: 'l1' },
            shipments: { mode: 'denied' },
          },
          r_l2_var: {
            invoices: { mode: 'org_bound', orgBindingMode: 'l2' },
            payments: { mode: 'denied' },
          },
          r_expr_owner: {
            orders: {
              mode: 'expression',
              expression: {
                combinator: 'all',
                conditions: [
                  {
                    field: 'owner_id',
                    operator: 'eq',
                    valueSource: { kind: 'user_attribute', attribute: 'user.userId' },
                  },
                ],
              },
            },
          },
          r_all_shipments: {
            shipments: { mode: 'all' },
          },
        },
      },
    };

    const simA1 = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({}),
      config,
      catalog: RBAC_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 5,
    });
    assert.equal(simA1.usedDefaultFallback, false);
    assert.deepEqual(simA1.allowedPages, ['orders-board', 'analytics', 'activities']);
    assert.equal(simA1.pagesAttribution.kind, 'role_union');
    assert.deepEqual(simA1.pageAttributions?.['orders-board']?.map((a) => a.matchedKey), ['r_l1_var']);
    assert.deepEqual(simA1.pageAttributions?.analytics?.map((a) => a.matchedKey), ['r_l2_var']);

    assert.equal(simA1.variables.mode, 'org_bound');
    assert.equal(simA1.variables.orgBindingMode, undefined);
    assert.equal(simA1.variables.orgTreeMode, 'ancestors_self_and_descendants');
    assert.deepEqual(simA1.variables.allowedValues, [
      'bu_alpha',
      'bu_alpha::team_a1',
      'bu_alpha::team_a1::squad_1',
    ]);
    assert.deepEqual(
      simA1.variables.valueAttributions?.['bu_alpha::team_a1']?.map((a) => a.matchedKey),
      ['r_l1_var', 'r_l2_var'],
    );

    assert.equal(simA1.dataSources.invoices?.allowed, true);
    assert.equal(simA1.dataSources.invoices?.mode, 'expression');
    assert.deepEqual(simA1.dataSources.invoices?.allowedValues, ['bu_alpha', 'bu_alpha::team_a1']);
    assert.equal(simA1.dataSources.orders?.allowed, true);
    assert.equal(simA1.dataSources.orders?.mode, 'expression');
    assert.deepEqual(simA1.dataSources.orders?.allowedValues, ['*']);
    assert.ok((simA1.dataSources.orders?.expressions?.length ?? 0) >= 2);
    assert.equal(simA1.dataSources.shipments?.allowed, true);
    assert.equal(simA1.dataSources.shipments?.mode, 'all');
    assert.deepEqual(simA1.dataSources.shipments?.allowedValues, ['*']);
    assert.equal(simA1.dataSources.payments?.allowed, false);
    assert.equal(simA1.dataSources.payments?.mode, 'denied');

    const simS1 = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({
        userId: 'u_a1_s1',
        externalSubjectId: 'sub_a1_s1',
        departmentId: 'dept_a1_s1',
        ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1', 'dept_a1_s1'],
      }),
      config,
      catalog: RBAC_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 5,
    });
    assert.equal(simS1.variables.orgBindingMode, 'self_and_descendants');
    assert.deepEqual(simS1.variables.allowedValues, ['bu_alpha::team_a1::squad_1']);

    const simEmpty = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({
        userId: 'u_alpha_l1',
        externalSubjectId: 'sub_alpha_l1',
        departmentId: 'dept_alpha',
        ancestorDeptIds: ['dept_root', 'dept_alpha'],
      }),
      config,
      catalog: RBAC_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 5,
    });
    assert.equal(simEmpty.usedDefaultFallback, false);
    assert.deepEqual(simEmpty.allowedPages, ['activities']);
    assert.deepEqual(simEmpty.variables.allowedValues, []);
    assert.equal(simEmpty.variables.allowUnfilteredAll, false);
    assert.equal(simEmpty.dataSources.orders?.allowed, false);
    assert.equal(simEmpty.dataSources.orders?.mode, 'denied');

    const simUnassigned = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({
        userId: 'u_unassigned',
        externalSubjectId: 'sub_unassigned',
        departmentId: 'dept_a2',
        ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a2'],
      }),
      config,
      catalog: RBAC_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 5,
    });
    assert.equal(simUnassigned.usedDefaultFallback, true);
    assert.deepEqual(simUnassigned.assignedRoles, []);
    assert.deepEqual(simUnassigned.allowedPages, ['overview', 'activities']);
  });

  test('evaluateResolvedDataSourceExpressions evaluates all operators, combinators, feishu: aliases, org subtrees, and fails closed on empty attributes', () => {
    const orgMatcher = createCatalogOrgHierarchyMatcher(RBAC_CATALOG);

    assert.equal(
      evaluateResolvedDataSourceCondition(
        {
          field: 'owner_email',
          operator: 'neq',
          values: [],
          fieldType: 'string',
          emptyUserAttribute: true,
        },
        (f) => (f === 'owner_email' ? 'someone@example.com' : undefined),
        orgMatcher,
      ),
      false,
    );
    assert.equal(
      evaluateResolvedDataSourceCondition(
        {
          field: 'owner_email',
          operator: 'not_in',
          values: ['a@example.com'],
          fieldType: 'string',
          emptyUserAttribute: true,
        },
        (f) => (f === 'owner_email' ? 'someone@example.com' : undefined),
        orgMatcher,
      ),
      false,
    );

    assert.equal(
      evaluateResolvedDataSourceCondition(
        {
          field: 'owner_id',
          operator: 'eq',
          values: ['feishu:open_bob_1'],
          fieldType: 'user_id',
        },
        (f) => (f === 'owner_id' ? 'open_bob_1' : undefined),
        orgMatcher,
      ),
      true,
    );

    const l1Clause: ResolvedDataSourceExpressionClause = {
      combinator: 'all',
      conditions: [
        {
          field: 'dept_key',
          operator: 'equals_user_l1',
          values: ['bu_alpha'],
          fieldType: 'org_hierarchy',
        },
        {
          field: 'region_tag',
          operator: 'not_in',
          values: ['blocked'],
          fieldType: 'enum',
        },
      ],
    };
    assert.equal(
      evaluateResolvedDataSourceExpressions(
        [l1Clause],
        (f) => (f === 'dept_key' ? 'bu_alpha::team_a1::squad_1' : 'east'),
        orgMatcher,
      ),
      true,
    );
    assert.equal(
      evaluateResolvedDataSourceExpressions(
        [l1Clause],
        (f) => (f === 'dept_key' ? 'bu_beta::region_south' : 'east'),
        orgMatcher,
      ),
      false,
    );

    const clauses: ResolvedDataSourceExpressionClause[] = [
      {
        combinator: 'all',
        conditions: [
          { field: 'dept_key', operator: 'org_subtree_of', values: ['bu_beta'], fieldType: 'org_hierarchy' },
          { field: 'owner_email', operator: 'contains', values: ['@example.com'], fieldType: 'string' },
        ],
      },
      {
        combinator: 'any',
        conditions: [
          { field: 'region_tag', operator: 'in', values: ['south'], fieldType: 'enum' },
        ],
      },
    ];
    assert.equal(
      evaluateResolvedDataSourceExpressions(
        clauses,
        (f) =>
          f === 'dept_key'
            ? 'bu_alpha'
            : f === 'region_tag'
              ? 'south'
              : 'other@corp.test',
        orgMatcher,
      ),
      true,
    );
    assert.equal(
      evaluateResolvedDataSourceExpressions(
        clauses,
        (f) =>
          f === 'dept_key'
            ? 'bu_alpha'
            : f === 'region_tag'
              ? 'east'
              : 'other@corp.test',
        orgMatcher,
      ),
      false,
    );
    assert.equal(evaluateResolvedDataSourceExpressions([], () => 'anything', orgMatcher), false);
  });

  test('Legacy control-plane-state.json migration, schemaVersion 1|2 reload, and prototype-pollution guards', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cbi50-legacy-migration-'));
    try {
      const filePath = join(dir, 'control-plane-state.json');

      const legacyJson = {
        schemaVersion: 1,
        securityEpoch: {
          globalEpoch: 1,
          mcpEnabled: true,
          killSwitchActive: false,
          policyRevision: 4,
          triggeredBy: 'u_admin',
          reason: 'legacy_seed',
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
        permissionsConfigs: {
          demo: {
            schemaVersion: 1,
            updatedAt: '2026-12-01T00:00:00.000Z',
            updatedBy: 'u_admin',
            revision: 4,
            loginAllowlist: {
              mode: 'allowlist',
              allowedUserIds: ['u_a1'],
              allowedEmails: [],
              allowedDeptIds: [],
            },
            pagePolicies: {
              defaultPolicy: {
                allowedPages: ['overview'],
                variables: { mode: 'org_bound', allowUnfilteredAll: false, manualValues: [] },
              },
              deptRules: {
                bu_alpha: {
                  allowedPages: ['overview', 'orders-board'],
                  variables: { mode: 'org_bound', allowUnfilteredAll: false, manualValues: [] },
                },
              },
              userOverrides: {},
            },
            dataSourcePolicies: {
              defaultRules: {
                orders: { mode: 'org_bound' },
              },
              deptRules: {},
              userOverrides: {},
            },
          },
        },
        auditLogs: [],
      };
      writeFileSync(filePath, JSON.stringify(legacyJson, null, 2), 'utf8');

      const store1 = new FileControlPlaneStore({ filePath });
      const loaded = await store1.getPermissionsConfig('demo');
      assert.ok(loaded);
      assert.equal(loaded.schemaVersion, 3);
      assert.ok(Array.isArray(loaded.rules) && loaded.rules.length > 0);
      assert.equal(loaded.roles?.[0]?.id, DEFAULT_FALLBACK_ROLE_ID);
      assert.equal(loaded.roles?.[0]?.isBuiltin, true);
      assert.deepEqual(loaded.pagePolicies.deptRules?.bu_alpha?.allowedPages, [
        'overview',
        'orders-board',
      ]);

      const nextCfg: PermissionsPolicyConfig = {
        ...loaded,
        roles: [
          ...(loaded.roles ?? []),
          {
            id: 'r_expr',
            name: 'Expr Role',
            description: 'Expression role',
            createdAt: '2026-12-14T00:00:00.000Z',
            updatedAt: '2026-12-14T00:00:00.000Z',
          },
        ],
        userRoleAssignments: { u_a1: ['r_expr'] },
        dataSourcePolicies: {
          ...loaded.dataSourcePolicies,
          roleRules: {
            r_expr: {
              orders: {
                mode: 'expression',
                expression: {
                  combinator: 'all',
                  conditions: [{ field: 'dept_key', operator: 'equals_user_l1' }],
                },
              },
            },
          },
        },
      };
      const saved = await store1.savePermissionsConfig('demo', nextCfg, 'u_admin', 'upgrade_rbac');
      assert.equal(saved.config.schemaVersion, 3);

      const store2 = new FileControlPlaneStore({ filePath });
      const reloaded = await store2.getPermissionsConfig('demo');
      assert.deepEqual(reloaded, saved.config);

      const v1Text = readFileSync(filePath, 'utf8').replace('"schemaVersion": 3,\n      "updatedAt":', '"schemaVersion": 1,\n      "updatedAt":');
      writeFileSync(filePath, v1Text, 'utf8');
      const storeV1 = new FileControlPlaneStore({ filePath });
      assert.equal((await storeV1.getPermissionsConfig('demo'))?.schemaVersion, 3);

      const protoRoleRulePath = join(dir, 'proto-role-rule.json');
      writeFileSync(
        protoRoleRulePath,
        readFileSync(filePath, 'utf8').replace('"r_expr": {', '"__proto__": {'),
        'utf8',
      );
      assert.throws(() => new FileControlPlaneStore({ filePath: protoRoleRulePath }), /unsafe key "__proto__"/);

      const protoUserAssignPath = join(dir, 'proto-user-assign.json');
      writeFileSync(
        protoUserAssignPath,
        readFileSync(filePath, 'utf8').replace('"userId": "u_a1"', '"userId": "constructor"'),
        'utf8',
      );
      assert.throws(() => new FileControlPlaneStore({ filePath: protoUserAssignPath }), /unsafe key "constructor"/);

      const protoLegacyUserAssignPath = join(dir, 'proto-legacy-user-assign.json');
      writeFileSync(
        protoLegacyUserAssignPath,
        readFileSync(filePath, 'utf8').replace('"userRoleAssignments": {}', '"userRoleAssignments": { "constructor": ["r_expr"] }'),
        'utf8',
      );
      assert.throws(() => new FileControlPlaneStore({ filePath: protoLegacyUserAssignPath }), /unsafe key "constructor"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Tier-1 Property-Based Invariants (seed 20261214, N=500): I1-I5', () => {
    const rng = createRng(SEED);
    const orgStore = makeOrgStore();
    const pageIds = ['overview', 'orders-board', 'analytics', 'order-detail'];
    const dsKeys = ['orders', 'invoices', 'payments', 'shipments'] as const;
    const orgNodes = ['bu_alpha', 'bu_alpha::team_a1', 'bu_alpha::team_a1::squad_1', 'bu_beta'];

    const rolesPool = [
      { id: 'r1', name: 'Role 1', description: '', createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z' },
      { id: 'r2', name: 'Role 2', description: '', createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z' },
      { id: 'r3', name: 'Role 3', description: '', createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z' },
    ];

    const identities = [
      makeIdentity({ userId: 'u_alpha_l1', externalSubjectId: 'sub_alpha_l1', departmentId: 'dept_alpha', ancestorDeptIds: ['dept_root', 'dept_alpha'] }),
      makeIdentity({ userId: 'u_a1', externalSubjectId: 'sub_a1', departmentId: 'dept_a1', ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'] }),
      makeIdentity({ userId: 'u_a1_s1', externalSubjectId: 'sub_a1_s1', departmentId: 'dept_a1_s1', ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1', 'dept_a1_s1'] }),
    ];

    const randomPageRule = (): PagePolicyRule => {
      const mode = pick(rng, ['all', 'org_bound', 'manual'] as const);
      return {
        allowedPages: rng() < 0.15 ? ['*'] : pickSubset(rng, pageIds),
        variables: {
          mode,
          allowUnfilteredAll: mode === 'all' ? true : rng() < 0.4,
          manualValues: mode === 'manual' ? pickSubset(rng, orgNodes) : [],
          ...(mode === 'org_bound'
            ? { orgBindingMode: pick(rng, ['l1', 'l2', 'self_and_descendants'] as const) }
            : {}),
        },
      };
    };

    const randomDsRule = (): DataSourceRule => {
      const mode = pick(rng, ['all', 'org_bound', 'manual', 'expression', 'denied'] as const);
      if (mode === 'manual') {
        return { mode, manualValues: pickSubset(rng, orgNodes) };
      }
      if (mode === 'org_bound') {
        return { mode, orgBindingMode: pick(rng, ['l1', 'l2', 'self_and_descendants'] as const) };
      }
      if (mode === 'expression') {
        return {
          mode,
          expression: {
            combinator: pick(rng, ['all', 'any'] as const),
            conditions: [
              { field: 'dept_key', operator: pick(rng, ['equals_user_l1', 'equals_user_l2'] as const) },
            ],
          },
        };
      }
      return { mode };
    };

    const orgMatcher = createCatalogOrgHierarchyMatcher(RBAC_CATALOG);

    for (let trial = 0; trial < 500; trial += 1) {
      const identity = pick(rng, identities);
      const assignedIds = ['r1', 'r2'];
      const extendedIds = ['r1', 'r2', 'r3'];

      const pageRoleRules: Record<string, PagePolicyRule> = {
        r1: randomPageRule(),
        r2: randomPageRule(),
        r3: randomPageRule(),
      };
      const dsRoleRules: Record<string, Record<string, DataSourceRule>> = {
        r1: {},
        r2: {},
        r3: {},
      };
      for (const rId of ['r1', 'r2', 'r3']) {
        for (const dsKey of dsKeys) {
          if (rng() < 0.75) {
            dsRoleRules[rId]![dsKey] = randomDsRule();
          }
        }
      }

      const baseCfg: PermissionsPolicyConfig = {
        schemaVersion: 1,
        updatedAt: '2026-12-14T00:00:00.000Z',
        updatedBy: 'u_admin',
        revision: trial + 1,
        roles: [BUILTIN_DEFAULT_ROLE, ...rolesPool],
        userRoleAssignments: {
          [identity.userId]: assignedIds,
        },
        loginAllowlist: {
          mode: 'allowlist',
          allowedUserIds: rng() < 0.5 ? [identity.userId] : [],
          allowedEmails: [],
          allowedDeptIds: [],
        },
        pagePolicies: {
          defaultPolicy: randomPageRule(),
          roleRules: pageRoleRules,
          deptRules: {},
          userOverrides: {},
        },
        dataSourcePolicies: {
          defaultRules: {
            orders: randomDsRule(),
            invoices: randomDsRule(),
            payments: randomDsRule(),
            shipments: randomDsRule(),
          },
          roleRules: dsRoleRules,
          deptRules: {},
          userOverrides: {},
        },
      };

      const resBase = resolveEffectivePermissions({
        identity,
        config: baseCfg,
        catalog: RBAC_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        permHash: `ph-${trial}`,
        policyRevision: trial + 1,
      });

      const expectedLogin = isUserAllowedToLogin({
        identity,
        allowlist: baseCfg.loginAllowlist,
        orgStore,
        catalog: RBAC_CATALOG,
      });
      assert.equal(resBase.loginAllowed, expectedLogin);

      const reversedCfg: PermissionsPolicyConfig = {
        ...baseCfg,
        roles: [BUILTIN_DEFAULT_ROLE, ...rolesPool.slice().reverse()],
        userRoleAssignments: { [identity.userId]: assignedIds.slice().reverse() },
      };
      const resRev = resolveEffectivePermissions({
        identity,
        config: reversedCfg,
        catalog: RBAC_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        permHash: `ph-${trial}`,
        policyRevision: trial + 1,
      });
      assert.deepEqual(new Set(resRev.allowedPages), new Set(resBase.allowedPages));
      assert.equal(resRev.variables.mode, resBase.variables.mode);
      assert.equal(resRev.variables.allowUnfilteredAll, resBase.variables.allowUnfilteredAll);
      assert.deepEqual(new Set(resRev.variables.allowedValues), new Set(resBase.variables.allowedValues));
      for (const dsKey of dsKeys) {
        assert.equal(resRev.dataSources[dsKey]?.allowed, resBase.dataSources[dsKey]?.allowed);
        assert.equal(resRev.dataSources[dsKey]?.mode, resBase.dataSources[dsKey]?.mode);
      }

      const extendedCfg: PermissionsPolicyConfig = {
        ...baseCfg,
        userRoleAssignments: { [identity.userId]: extendedIds },
      };
      const resExt = resolveEffectivePermissions({
        identity,
        config: extendedCfg,
        catalog: RBAC_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        permHash: `ph-${trial}`,
        policyRevision: trial + 1,
      });
      if (!resExt.allowedPages.includes('*')) {
        for (const p of resBase.allowedPages) {
          assert.ok(p !== '*' && resExt.allowedPages.includes(p), `I1 page monotonicity violated at ${trial}`);
        }
      }
      for (const dsKey of dsKeys) {
        if (resBase.dataSources[dsKey]?.allowed) {
          assert.equal(resExt.dataSources[dsKey]?.allowed, true, `I1 DS monotonicity violated at ${trial}`);
        }
        const anyAll = extendedIds.some((id) => {
          const r = dsRoleRules[id]?.[dsKey];
          return r && isDataSourceLegacyRule(r) && r.mode === 'all';
        });
        if (anyAll) {
          assert.equal(resExt.dataSources[dsKey]?.mode, 'all');
        }
      }

      const mutatedDefaultCfg: PermissionsPolicyConfig = {
        ...baseCfg,
        pagePolicies: {
          ...baseCfg.pagePolicies,
          defaultPolicy: {
            allowedPages: ['*'],
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
        },
        dataSourcePolicies: {
          ...baseCfg.dataSourcePolicies,
          defaultRules: {
            orders: { mode: 'all' },
            invoices: { mode: 'all' },
            payments: { mode: 'all' },
            shipments: { mode: 'all' },
          },
        },
      };
      const resDefaultMutated = resolveEffectivePermissions({
        identity,
        config: mutatedDefaultCfg,
        catalog: RBAC_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        permHash: `ph-${trial}`,
        policyRevision: trial + 1,
      });
      assert.deepEqual(resDefaultMutated.allowedPages, resBase.allowedPages);
      assert.deepEqual(resDefaultMutated.variables, resBase.variables);
      assert.deepEqual(resDefaultMutated.dataSources, resBase.dataSources);

      const mutatedDsOnlyCfg: PermissionsPolicyConfig = {
        ...baseCfg,
        dataSourcePolicies: {
          ...baseCfg.dataSourcePolicies,
          roleRules: {
            r1: { orders: { mode: 'denied' } },
            r2: { invoices: { mode: 'all' } },
          },
        },
      };
      const resDsMutated = resolveEffectivePermissions({
        identity,
        config: mutatedDsOnlyCfg,
        catalog: RBAC_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        permHash: `ph-${trial}`,
        policyRevision: trial + 1,
      });
      assert.deepEqual(resDsMutated.allowedPages, resBase.allowedPages);
      assert.deepEqual(resDsMutated.variables, resBase.variables);

      const makeSingleOrgModeCfg = (orgBindingMode: 'l1' | 'l2' | 'self_and_descendants'): PermissionsPolicyConfig => ({
        ...baseCfg,
        userRoleAssignments: { [identity.userId]: ['r1'] },
        pagePolicies: {
          defaultPolicy: baseCfg.pagePolicies.defaultPolicy,
          roleRules: {
            r1: {
              allowedPages: ['overview'],
              variables: {
                mode: 'org_bound',
                allowUnfilteredAll: false,
                manualValues: [],
                orgBindingMode,
              },
            },
          },
          deptRules: {},
          userOverrides: {},
        },
      });
      const valsL1 = resolveEffectivePermissions({
        identity,
        config: makeSingleOrgModeCfg('l1'),
        catalog: RBAC_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        permHash: `ph-l1-${trial}`,
        policyRevision: 1,
      }).variables.allowedValues;
      const valsSelf = resolveEffectivePermissions({
        identity,
        config: makeSingleOrgModeCfg('self_and_descendants'),
        catalog: RBAC_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        permHash: `ph-self-${trial}`,
        policyRevision: 1,
      }).variables.allowedValues;
      const valsL2 = resolveEffectivePermissions({
        identity,
        config: makeSingleOrgModeCfg('l2'),
        catalog: RBAC_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        permHash: `ph-l2-${trial}`,
        policyRevision: 1,
      }).variables.allowedValues;

      for (const v of [...valsSelf, ...valsL2]) {
        assert.equal(orgMatcher([v], valsL1, 'org_subtree_of'), true);
      }
      if (identity.userId !== 'u_a1_s1') {
        for (const v of valsL2) {
          assert.equal(orgMatcher([v], valsSelf, 'org_subtree_of'), true);
        }
      }

      const rawSubset = pickSubset(rng, orgNodes);
      const u1 = unionOrgNodeValues(
        [{ values: rawSubset, roleId: 'r1', roleName: 'Role 1' }],
        RBAC_CATALOG,
      );
      const u2 = unionOrgNodeValues(
        [{ values: u1.values, roleId: 'r1', roleName: 'Role 1' }],
        RBAC_CATALOG,
      );
      assert.deepEqual(u2.values, u1.values);
    }
  });

  test('extractAllowedValuesFromExpressionClauses fixes ANY union, disjoint ALL contradiction, L1∩L2 narrowing, and contains exclusion', () => {
    const orgCatalog: DomainPermissionsCatalog = {
      ...RBAC_CATALOG,
      departmentOptions: [
        { key: 'div_a', canonicalId: 'DIV_A', label: { zh: 'A部', en: 'Div A' }, level: 1 },
        {
          key: 'div_a::team_1',
          canonicalId: 'TEAM_1',
          label: { zh: '一组', en: 'Team 1' },
          level: 2,
          parentKey: 'div_a',
        },
        { key: 'div_b', canonicalId: 'DIV_B', label: { zh: 'B部', en: 'Div B' }, level: 1 },
      ],
      variables: [],
      dataSources: [
        {
          key: 'orders',
          label: { zh: '订单', en: 'Orders' },
          description: { zh: '订单', en: 'Orders' },
          targetKinds: ['ledger_row'],
          fields: [
            {
              key: 'dept_key',
              label: { zh: '部门', en: 'Dept' },
              type: 'org_hierarchy',
              operators: ['eq', 'in', 'neq', 'not_in', 'contains', 'org_subtree_of'],
            },
          ],
        },
      ],
    };

    assert.deepEqual(
      extractAllowedValuesFromExpressionClauses(
        [
          {
            combinator: 'any',
            conditions: [
              { field: 'dept_key', operator: 'eq', values: ['div_a'], fieldType: 'org_hierarchy' },
              { field: 'dept_key', operator: 'eq', values: ['div_b'], fieldType: 'org_hierarchy' },
            ],
          },
        ],
        orgCatalog,
      ),
      ['div_a', 'div_b'],
    );

    assert.deepEqual(
      extractAllowedValuesFromExpressionClauses(
        [
          {
            combinator: 'all',
            conditions: [
              { field: 'dept_key', operator: 'eq', values: ['div_a'], fieldType: 'org_hierarchy' },
              { field: 'dept_key', operator: 'eq', values: ['div_b'], fieldType: 'org_hierarchy' },
            ],
          },
        ],
        orgCatalog,
      ),
      [],
    );

    const baseCfg = createDefaultPermissionsConfig(orgCatalog);
    const disjointRoleCfg: PermissionsPolicyConfig = {
      ...baseCfg,
      roles: [
        BUILTIN_DEFAULT_ROLE,
        {
          id: 'role_disjoint',
          name: 'Disjoint',
          description: 'Disjoint orgs',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
      ],
      userRoleAssignments: { u_a1: ['role_disjoint'] },
      dataSourcePolicies: {
        ...baseCfg.dataSourcePolicies,
        roleRules: {
          role_disjoint: {
            orders: {
              mode: 'expression',
              expression: {
                combinator: 'all',
                conditions: [
                  { field: 'dept_key', operator: 'eq', valueSource: { kind: 'literal', values: ['div_a'] } },
                  { field: 'dept_key', operator: 'eq', valueSource: { kind: 'literal', values: ['div_b'] } },
                ],
              },
            },
          },
        },
      },
    };
    const disjointSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({ userId: 'u_a1' }),
      config: disjointRoleCfg,
      catalog: orgCatalog,
      orgStore: makeOrgStore(),
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
    });
    assert.equal(disjointSim.dataSources.orders?.allowed, false);
    assert.deepEqual(disjointSim.dataSources.orders?.allowedValues, []);

    const disjointFallbackCfg: PermissionsPolicyConfig = {
      ...baseCfg,
      dataSourcePolicies: {
        ...baseCfg.dataSourcePolicies,
        defaultRules: {
          orders: {
            mode: 'expression',
            expression: {
              combinator: 'all',
              conditions: [
                { field: 'dept_key', operator: 'eq', valueSource: { kind: 'literal', values: ['div_a'] } },
                { field: 'dept_key', operator: 'eq', valueSource: { kind: 'literal', values: ['div_b'] } },
              ],
            },
          },
        },
      },
    };
    const disjointFallbackSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({ userId: 'u_a1' }),
      config: disjointFallbackCfg,
      catalog: orgCatalog,
      orgStore: makeOrgStore(),
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
    });
    assert.equal(disjointFallbackSim.dataSources.orders?.allowed, false);
    assert.deepEqual(disjointFallbackSim.dataSources.orders?.allowedValues, []);

    assert.deepEqual(
      extractAllowedValuesFromExpressionClauses(
        [
          {
            combinator: 'all',
            conditions: [
              { field: 'dept_key', operator: 'eq', values: ['div_a'], fieldType: 'org_hierarchy' },
              {
                field: 'dept_key',
                operator: 'eq',
                values: ['div_a::team_1'],
                fieldType: 'org_hierarchy',
              },
            ],
          },
        ],
        orgCatalog,
      ),
      ['div_a::team_1'],
    );

    assert.deepEqual(
      extractAllowedValuesFromExpressionClauses(
        [
          {
            combinator: 'all',
            conditions: [
              {
                field: 'dept_key',
                operator: 'contains',
                values: ['div'],
                fieldType: 'org_hierarchy',
              },
            ],
          },
        ],
        orgCatalog,
      ),
      ['*'],
    );
  });

  test('Server-side expression SPI enforcement + fail-closed without hooks + /slices/* cache isolation', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi50-expr-spi-'));
    try {
      const exprCatalog: DomainPermissionsCatalog = {
        pages: [
          { id: 'overview', group: 'overview', label: { zh: '总览', en: 'Overview' } },
          { id: 'orders', group: 'core', label: { zh: '订单', en: 'Orders' } },
        ],
        departmentOptions: [
          { key: 'div_a', canonicalId: 'DIV_A', label: { zh: 'A部', en: 'Div A' }, level: 1 },
          { key: 'div_b', canonicalId: 'DIV_B', label: { zh: 'B部', en: 'Div B' }, level: 1 },
        ],
        dataSources: [
          {
            key: 'orders',
            label: { zh: '订单', en: 'Orders' },
            description: { zh: '订单明细', en: 'Order rows' },
            targetKinds: ['ledger_row'],
            sliceNames: ['orders_detail'],
            fields: [
              {
                key: 'dept_key',
                label: { zh: '部门', en: 'Dept' },
                type: 'org_hierarchy',
                operators: ['eq', 'neq', 'in', 'not_in', 'org_subtree_of'],
              },
              {
                key: 'owner_id',
                label: { zh: '负责人', en: 'Owner' },
                type: 'user_id',
                operators: ['eq', 'in', 'neq'],
              },
            ],
          },
        ],
      };

      const whitelist: ColumnWhitelist = {
        ledger_row: {
          dept_key: { col: 'dept_key', duckdbType: 'VARCHAR' },
          owner_id: { col: 'owner_id', duckdbType: 'VARCHAR' },
        },
        summary_row: {
          dept_key: { col: 'dept_key', duckdbType: 'VARCHAR' },
        },
      };

      const cerbosBundle: DomainCerbosPolicyBundle = {
        domainId: 'expr-spi-domain',
        defaultMenus: ['overview', 'orders'],
        policies: [
          {
            id: 'expr_bi_dashboard',
            kind: 'resource',
            resource: 'bi_dashboard',
            version: '1.0',
            layer: 'layer1_summary',
            rules: [
              {
                actions: ['view_menu', 'view_summary', 'drilldown_from_board', 'view_detail'],
                effect: 'EFFECT_ALLOW',
                roles: ['platform_admin', 'platform_user'],
              },
            ],
          },
          {
            id: 'expr_ledger_row',
            kind: 'resource',
            resource: 'ledger_row',
            version: '1.0',
            layer: 'layer2_row',
            rules: [
              {
                actions: ['view_detail'],
                effect: 'EFFECT_ALLOW',
                roles: ['platform_admin', 'platform_user'],
              },
            ],
          },
        ],
      };

      const sampleRows = [
        { row_id: 'R1', dept_key: 'div_a', owner_id: 'open_u1', amount: 100 },
        { row_id: 'R2', dept_key: 'div_a', owner_id: 'open_u2', amount: 200 },
        { row_id: 'R3', dept_key: 'div_b', owner_id: 'open_u1', amount: 300 },
        { row_id: 'R4', dept_key: 'div_b', owner_id: 'open_u2', amount: 400 },
      ];
      const summaryRows = [{ dept_key: 'div_a', total: 300 }];

      const domainDir = join(lakeRoot, 'expr-spi-domain');
      const vDir = join(domainDir, 'lake', 'v=v1-expr');
      mkdirSync(join(vDir, 'ads'), { recursive: true });
      mkdirSync(join(vDir, 'dwd'), { recursive: true });
      const summaryBytes = Buffer.from(JSON.stringify(summaryRows), 'utf8');
      const detailBytes = Buffer.from(JSON.stringify(sampleRows), 'utf8');
      writeFileSync(join(vDir, 'ads', 'summary.json'), summaryBytes);
      writeFileSync(join(vDir, 'dwd', 'orders_detail.json'), detailBytes);
      const sha256Hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
      writeFileSync(
        join(vDir, 'release-manifest.json'),
        JSON.stringify({
          domainId: 'expr-spi-domain',
          dataVersion: 'v1-expr',
          generatedAt: '2026-12-14T00:00:00Z',
          artifacts: [
            {
              name: 'summary',
              path: 'ads/summary.json',
              format: 'json',
              rowCount: summaryRows.length,
              byteSize: summaryBytes.byteLength,
              sha256: sha256Hex(summaryBytes),
            },
            {
              name: 'orders_detail',
              path: 'dwd/orders_detail.json',
              format: 'json',
              rowCount: sampleRows.length,
              byteSize: detailBytes.byteLength,
              sha256: sha256Hex(detailBytes),
            },
          ],
        }),
      );
      writeFileSync(
        join(domainDir, 'current-pointer.json'),
        JSON.stringify({
          domainId: 'expr-spi-domain',
          activeVersion: 'v1-expr',
          previousVersion: null,
          switchedAt: '2026-12-14T00:00:00Z',
          manifestPath: 'lake/v=v1-expr/release-manifest.json',
        }),
      );

      const mockMatcher = createCatalogOrgHierarchyMatcher(exprCatalog);
      const filterRowsHook = (input: DataSourcePermissionsRowFilterInput) => {
        const perm = input.dataSourcePermissions.orders;
        if (!perm?.allowed) return [];
        if (perm.mode !== 'expression' || !perm.expressions) return input.rows;
        return input.rows.filter((row) =>
          evaluateResolvedDataSourceExpressions(
            perm.expressions!,
            (f) => row[f] as string | undefined,
            mockMatcher,
          ),
        );
      };
      const compileWhereHook = (input: DataSourcePermissionsWhereCompileInput) => {
        if (input.targetKind !== 'ledger_row') return null;
        const perm = input.dataSourcePermissions.orders;
        if (!perm?.allowed) return { allowed: false, sql: '1 = 0', params: [] };
        if (perm.mode !== 'expression' || !perm.expressions || perm.expressions.length === 0) {
          return { allowed: true, sql: '1 = 1', params: [] };
        }
        const params: unknown[] = [];
        const clauseSqls = perm.expressions.map((clause) => {
          const parts = clause.conditions.map((c) => {
            const op = c.operator;
            if (op === 'neq' || op === 'not_in') {
              const placeholders = c.values.map((v) => {
                params.push(v);
                return `$${params.length}`;
              });
              return `${c.field} NOT IN (${placeholders.join(', ')})`;
            }
            const placeholders = c.values.map((v) => {
              params.push(v);
              return `$${params.length}`;
            });
            return `${c.field} IN (${placeholders.join(', ')})`;
          });
          return `(${parts.join(clause.combinator === 'all' ? ' AND ' : ' OR ')})`;
        });
        return { allowed: true, sql: `(${clauseSqls.join(' OR ')})`, params };
      };

      const startExprServer = async (withHooks: boolean) => {
        const orgStore = new InMemoryOrgDirectoryStore();
        orgStore.upsertDepartment({
          deptId: 'div_a',
          parentDeptId: null,
          name: 'Div A',
          ancestorDeptIds: ['div_a'],
          externalProvider: 'mock',
          externalId: 'div_a',
          isDeleted: false,
          lastEventTs: 1,
          lastEventId: 'd-a',
          unresolvedParent: false,
        });
        const baseMock = createMockIdentityProvider();
        const customIdentities: Record<string, AuthUserIdentity> = {
          usr_admin: {
            userId: 'usr_admin',
            displayName: 'Admin',
            departmentId: 'div_a',
            ancestorDeptIds: ['div_a'],
            roles: ['platform_admin'],
            activeSecurityEpoch: 1,
            permVersion: 1,
            externalProvider: 'mock',
            externalSubjectId: 'sub_admin',
          },
          usr_u1: {
            userId: 'usr_u1',
            displayName: 'User One',
            departmentId: 'div_a',
            ancestorDeptIds: ['div_a'],
            roles: ['platform_user'],
            activeSecurityEpoch: 1,
            permVersion: 1,
            externalProvider: 'mock',
            externalSubjectId: 'open_u1',
          },
          usr_u2: {
            userId: 'usr_u2',
            displayName: 'User Two',
            departmentId: 'div_a',
            ancestorDeptIds: ['div_a'],
            roles: ['platform_user'],
            activeSecurityEpoch: 1,
            permVersion: 1,
            externalProvider: 'mock',
            externalSubjectId: 'open_u2',
          },
        };
        const mockProvider = {
          ...baseMock,
          resolvePersonaIdentity: (personaId: string) =>
            customIdentities[personaId] ?? baseMock.resolvePersonaIdentity(personaId),
        };
        for (const id of Object.values(customIdentities)) {
          orgStore.upsertUser({
            userId: id.userId,
            displayName: id.displayName,
            primaryDeptId: id.departmentId,
            deptIds: [id.departmentId],
            ancestorDeptIds: [...id.ancestorDeptIds],
            roles: [...id.roles],
            status: 'active',
            permVersion: 1,
            isSynthetic: false,
            lastEventTs: 1,
            lastEventId: `u-${id.userId}`,
            externalProvider: 'mock',
            externalSubjectId: id.externalSubjectId!,
            attributes: {
              roles: [...id.roles],
              ...(id.externalSubjectId?.startsWith('open_')
                ? { open_id: id.externalSubjectId, openId: id.externalSubjectId }
                : {}),
            },
          });
        }
        const cpStore = new InMemoryControlPlaneStore();
        const ext: ApiDomainExtension = {
          domainId: 'expr-spi-domain',
          slices: [
            {
              name: 'summary',
              lakeArtifact: 'ads/summary.json',
              wave: 1,
              layer: 'layer1_summary',
              cerbosResource: 'bi_dashboard',
              cerbosAction: 'view_summary',
              targetKind: 'summary_row',
              orderBy: ['dept_key'],
            },
            {
              name: 'orders_detail',
              lakeArtifact: 'dwd/orders_detail.json',
              wave: 2,
              layer: 'layer2_row',
              cerbosResource: 'ledger_row',
              cerbosAction: 'view_detail',
              targetKind: 'ledger_row',
              orderBy: ['dept_key'],
            },
          ],
          columnWhitelists: whitelist,
          cerbos: cerbosBundle,
          permissionsCatalog: exprCatalogWithDefault,
          drilldownConfig: {
            lakeGlob: 'dwd/orders_detail.json',
            searchDocColumn: '_search_doc',
            defaultOrderBy: 'dept_key ASC',
          },
          mcpTools: [
            {
              name: 'read_orders_detail',
              description: 'Read orders detail',
              readOnly: true,
              targetKind: 'ledger_row',
              sliceName: 'orders_detail',
            },
          ],
          ...(withHooks
            ? {
                filterRowsByDataSourcePermissions: filterRowsHook,
                compileDataSourcePermissionsWhere: compileWhereHook,
              }
            : {}),
        };
        const authConfig = resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          AUTH_ALLOWED_ORIGINS: ORIGIN,
          AUTH_ALLOW_MOCK_LOGIN: 'true',
          MCP_ENABLED: 'true',
          MCP_CLIENT_IDS: 'bi-mcp-cli',
        });
        const server = createPlatformServer({
          domainExtension: ext,
          lakeRoot,
          auth: { config: authConfig, provider: mockProvider },
          orgSync: { store: orgStore, autoReconcile: false },
          controlPlane: { store: cpStore },
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const addr = server.address();
        assert.ok(addr && typeof addr !== 'string');
        return {
          baseUrl: `http://127.0.0.1:${addr.port}`,
          cpStore,
          close: () => new Promise<void>((resolve) => server.close(() => resolve())),
        };
      };

      const loginUser = async (baseUrl: string, personaId: string) => {
        const res = await httpCall(baseUrl, '/api/auth/mock/login', {
          method: 'POST',
          headers: { origin: ORIGIN },
          body: { personaId },
        });
        assert.equal(res.status, 200);
        return extractCookiePair(res.headers, 'bi_sid');
      };

      const mintMcpToken = async (baseUrl: string, cookie: string) => {
        const codeRes = await httpCall(baseUrl, '/api/auth/device/code', {
          method: 'POST',
          body: { client_id: 'bi-mcp-cli', scope: 'bi:read' },
        });
        assert.equal(codeRes.status, 200);
        const { device_code, user_code } = JSON.parse(codeRes.text) as {
          device_code: string;
          user_code: string;
        };
        const verifyRes = await httpCall(baseUrl, '/api/auth/device/verify', {
          method: 'POST',
          headers: { cookie, origin: ORIGIN },
          body: { user_code, decision: 'approve' },
        });
        assert.equal(verifyRes.status, 200);
        const tokenRes = await httpCall(baseUrl, '/api/auth/device/token', {
          method: 'POST',
          body: {
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code,
            client_id: 'bi-mcp-cli',
          },
        });
        assert.equal(tokenRes.status, 200);
        return (JSON.parse(tokenRes.text) as { access_token: string }).access_token;
      };

      const baseExpr = createDefaultPermissionsConfig(exprCatalog);
      const exprCatalogWithDefault: DomainPermissionsCatalog = {
        ...exprCatalog,
        defaultPolicy: {
          ...baseExpr,
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: ['usr_u1', 'usr_u2'],
            allowedEmails: [],
            allowedDeptIds: ['div_a'],
          },
        },
      };
      const applyRoleWithExpression = async (
        cpStore: InMemoryControlPlaneStore,
        expression: DataSourceLegacyRule['expression'],
      ) => {
        const base = createDefaultPermissionsConfig(exprCatalogWithDefault);
        await cpStore.savePermissionsConfig(
          'expr-spi-domain',
          {
            ...base,
            loginAllowlist: {
              mode: 'allowlist',
              allowedUserIds: ['usr_u1', 'usr_u2'],
              allowedEmails: [],
              allowedDeptIds: ['div_a'],
            },
            roles: [
              BUILTIN_DEFAULT_ROLE,
              {
                id: 'role_expr',
                name: 'Expr Role',
                description: 'Expression test role',
                createdAt: '2026-12-14T00:00:00.000Z',
                updatedAt: '2026-12-14T00:00:00.000Z',
              },
            ],
            userRoleAssignments: {
              usr_u1: ['role_expr'],
              usr_u2: ['role_expr'],
            },
            dataSourcePolicies: {
              ...base.dataSourcePolicies,
              roleRules: {
                role_expr: {
                  orders: { mode: 'expression', expression },
                },
              },
            },
          },
          'usr_admin',
        );
      };

      const srv = await startExprServer(true);
      try {
        const u1Cookie = await loginUser(srv.baseUrl, 'usr_u1');
        const u2Cookie = await loginUser(srv.baseUrl, 'usr_u2');
        const u1Mcp = await mintMcpToken(srv.baseUrl, u1Cookie);

        await applyRoleWithExpression(srv.cpStore, {
          combinator: 'all',
          conditions: [
            {
              field: 'owner_id',
              operator: 'eq',
              valueSource: { kind: 'user_attribute', attribute: 'user.openId' },
            },
          ],
        });

        const permsU1 = JSON.parse(
          (await httpCall(srv.baseUrl, '/api/auth/permissions', { headers: { cookie: u1Cookie } })).text,
        ) as AuthPermissionsResponse;
        assert.equal(permsU1.layer1.detailDrilldownScope, 'scoped');
        assert.ok(permsU1.layer2.ledger_row?.sql.includes('owner_id'));
        assert.deepEqual(permsU1.layer2.ledger_row?.params, ['open_u1']);

        const mU1 = JSON.parse(
          (await httpCall(srv.baseUrl, '/api/datasets/manifest', { headers: { cookie: u1Cookie } })).text,
        ) as DatasetManifestResponse;
        const mU2 = JSON.parse(
          (await httpCall(srv.baseUrl, '/api/datasets/manifest', { headers: { cookie: u2Cookie } })).text,
        ) as DatasetManifestResponse;
        const sU1 = mU1.slices.find((s) => s.name === 'orders_detail')!;
        const sU2 = mU2.slices.find((s) => s.name === 'orders_detail')!;
        assert.equal(sU1.rowCount, 2);
        assert.equal(sU2.rowCount, 2);

        const sliceResU1 = await httpCall(srv.baseUrl, sU1.url);
        const sliceResU2 = await httpCall(srv.baseUrl, sU2.url);
        assert.equal(sliceResU1.status, 200);
        assert.equal(sliceResU2.status, 200);
        assert.equal(sliceResU1.headers['cache-control'], 'private, no-store');
        assert.deepEqual(
          (JSON.parse(sliceResU1.text) as Array<{ row_id: string }>).map((r) => r.row_id),
          ['R1', 'R3'],
        );
        assert.deepEqual(
          (JSON.parse(sliceResU2.text) as Array<{ row_id: string }>).map((r) => r.row_id),
          ['R2', 'R4'],
        );

        const ddU1 = await httpCall(srv.baseUrl, '/api/analytics/drilldown', {
          method: 'POST',
          headers: { cookie: u1Cookie, origin: ORIGIN },
          body: { targetKind: 'ledger_row', sliceName: 'orders_detail', includeRows: true },
        });
        assert.equal(ddU1.status, 200);
        const ddU1Body = JSON.parse(ddU1.text) as DrilldownResponse;
        assert.equal(ddU1Body.scopeMode, 'scoped');
        assert.ok(ddU1Body.whereSql.includes('owner_id'));
        assert.deepEqual(
          (ddU1Body.rows as Array<{ row_id: string }>).map((r) => r.row_id),
          ['R1', 'R3'],
        );

        const mcpU1 = await httpCall(srv.baseUrl, '/api/mcp/tools/call', {
          method: 'POST',
          headers: { authorization: `Bearer ${u1Mcp}` },
          body: { name: 'read_orders_detail', arguments: {} },
        });
        assert.equal(mcpU1.status, 200);
        const mcpU1Body = JSON.parse(mcpU1.text) as {
          ok: boolean;
          whereSql?: string;
          data: { rows: Array<{ row_id: string }> };
        };
        assert.ok(mcpU1Body.whereSql?.includes('owner_id'));
        assert.deepEqual(
          mcpU1Body.data.rows.map((r) => r.row_id),
          ['R1', 'R3'],
        );

        await applyRoleWithExpression(srv.cpStore, {
          combinator: 'all',
          conditions: [
            { field: 'dept_key', operator: 'neq', valueSource: { kind: 'literal', values: ['div_a'] } },
          ],
        });
        const ddNeg = await httpCall(srv.baseUrl, '/api/analytics/drilldown', {
          method: 'POST',
          headers: { cookie: u1Cookie, origin: ORIGIN },
          body: { targetKind: 'ledger_row', sliceName: 'orders_detail', includeRows: true },
        });
        assert.equal(ddNeg.status, 200);
        assert.deepEqual(
          ((JSON.parse(ddNeg.text) as DrilldownResponse).rows as Array<{ row_id: string }>).map(
            (r) => r.row_id,
          ),
          ['R3', 'R4'],
        );

        await applyRoleWithExpression(srv.cpStore, {
          combinator: 'all',
          conditions: [
            { field: 'dept_key', operator: 'eq', valueSource: { kind: 'literal', values: ['div_a'] } },
            {
              field: 'owner_id',
              operator: 'eq',
              valueSource: { kind: 'user_attribute', attribute: 'user.openId' },
            },
          ],
        });
        const ddMixed = await httpCall(srv.baseUrl, '/api/analytics/drilldown', {
          method: 'POST',
          headers: { cookie: u1Cookie, origin: ORIGIN },
          body: { targetKind: 'ledger_row', sliceName: 'orders_detail', includeRows: true },
        });
        assert.equal(ddMixed.status, 200);
        assert.deepEqual(
          ((JSON.parse(ddMixed.text) as DrilldownResponse).rows as Array<{ row_id: string }>).map(
            (r) => r.row_id,
          ),
          ['R1'],
        );
      } finally {
        await srv.close();
      }

      const noHooksSrv = await startExprServer(false);
      try {
        const u1Cookie = await loginUser(noHooksSrv.baseUrl, 'usr_u1');
        const u1Mcp = await mintMcpToken(noHooksSrv.baseUrl, u1Cookie);
        await applyRoleWithExpression(noHooksSrv.cpStore, {
          combinator: 'all',
          conditions: [
            {
              field: 'owner_id',
              operator: 'eq',
              valueSource: { kind: 'user_attribute', attribute: 'user.openId' },
            },
          ],
        });

        // CBI-116: Built-in domain-agnostic V3 RLS compiler automatically enforces catalog-backed
        // expressions without requiring hand-written custom SQL/JS domain hooks.
        const permsNoHooks = JSON.parse(
          (await httpCall(noHooksSrv.baseUrl, '/api/auth/permissions', { headers: { cookie: u1Cookie } }))
            .text,
        ) as AuthPermissionsResponse;
        assert.equal(permsNoHooks.layer1.detailDrilldownScope, 'scoped');
        assert.equal(permsNoHooks.layer2.ledger_row?.allowed, true);
        assert.ok(permsNoHooks.layer2.ledger_row?.sql.includes('owner_id'));

        const ddNoHooks = await httpCall(noHooksSrv.baseUrl, '/api/analytics/drilldown', {
          method: 'POST',
          headers: { cookie: u1Cookie, origin: ORIGIN },
          body: { targetKind: 'ledger_row', sliceName: 'orders_detail', includeRows: true },
        });
        assert.equal(ddNoHooks.status, 200);
        const ddNoHooksBody = JSON.parse(ddNoHooks.text) as DrilldownResponse;
        assert.equal(ddNoHooksBody.scopeMode, 'scoped');
        assert.deepEqual(
          (ddNoHooksBody.rows as Array<{ row_id: string }>).map((r) => r.row_id),
          ['R1', 'R3'],
        );

        const mcpNoHooks = await httpCall(noHooksSrv.baseUrl, '/api/mcp/tools/call', {
          method: 'POST',
          headers: { authorization: `Bearer ${u1Mcp}` },
          body: { name: 'read_orders_detail', arguments: {} },
        });
        assert.equal(mcpNoHooks.status, 200);
        const mcpNoHooksBody = JSON.parse(mcpNoHooks.text) as {
          ok: boolean;
          whereSql?: string;
          data: { rows: Array<{ row_id: string }> };
        };
        assert.ok(mcpNoHooksBody.whereSql?.includes('owner_id'));
        assert.deepEqual(
          mcpNoHooksBody.data.rows.map((r) => r.row_id),
          ['R1', 'R3'],
        );

        const mNoHooks = JSON.parse(
          (await httpCall(noHooksSrv.baseUrl, '/api/datasets/manifest', { headers: { cookie: u1Cookie } }))
            .text,
        ) as DatasetManifestResponse;
        const sNoHooks = mNoHooks.slices.find((s) => s.name === 'orders_detail');
        assert.ok(sNoHooks, 'orders_detail slice must be included via built-in V3 RLS compiler');
        assert.equal(sNoHooks.rowCount, 2);

        // Fail-closed invariant preserved: unknown/undeclared field MUST still compile to 1 = 0 / 403.
        await applyRoleWithExpression(noHooksSrv.cpStore, {
          combinator: 'all',
          conditions: [
            {
              field: 'undeclared_secret_col',
              operator: 'eq',
              valueSource: { kind: 'literal', values: ['anything'] },
            },
          ],
        });
        const permsBadField = JSON.parse(
          (await httpCall(noHooksSrv.baseUrl, '/api/auth/permissions', { headers: { cookie: u1Cookie } }))
            .text,
        ) as AuthPermissionsResponse;
        assert.equal(permsBadField.layer1.detailDrilldownScope, 'denied');
        assert.equal(permsBadField.layer2.ledger_row?.allowed, false);

        const ddBadField = await httpCall(noHooksSrv.baseUrl, '/api/analytics/drilldown', {
          method: 'POST',
          headers: { cookie: u1Cookie, origin: ORIGIN },
          body: { targetKind: 'ledger_row', sliceName: 'orders_detail', includeRows: true },
        });
        assert.equal(ddBadField.status, 403);

        const mcpBadField = await httpCall(noHooksSrv.baseUrl, '/api/mcp/tools/call', {
          method: 'POST',
          headers: { authorization: `Bearer ${u1Mcp}` },
          body: { name: 'read_orders_detail', arguments: {} },
        });
        assert.equal(mcpBadField.status, 403);
      } finally {
        await noHooksSrv.close();
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('User-ID alias consolidation on PUT /user-roles & /roles/:id/members + unreconciled directoryFixtures.departments rejection', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi50-alias-dept-'));
    const orgStore = new InMemoryOrgDirectoryStore();
    const cpStore = new InMemoryControlPlaneStore();
    const mockProvider = createMockIdentityProvider();

    const fixtureDepts: OrgDepartmentNode[] = [
      {
        deptId: 'DIV_ROOT',
        parentDeptId: null,
        name: 'Global Corp',
        ancestorDeptIds: ['DIV_ROOT'],
        externalId: 'EXT_ROOT',
      },
    ];
    const fixtureUsers: OrgUserNode[] = [
      {
        userId: 'usr_alice',
        displayName: 'Alice',
        primaryDeptId: 'DIV_ROOT',
        status: 'active',
        externalProvider: 'feishu',
        externalSubjectId: 'ou_alice',
        attributes: { open_id: 'ou_alice', openId: 'ou_alice', union_id: 'on_alice' },
      },
      {
        userId: 'usr_bob',
        displayName: 'Bob',
        primaryDeptId: 'DIV_ROOT',
        status: 'active',
        externalProvider: 'feishu',
        externalSubjectId: 'ou_bob',
        attributes: { open_id: 'ou_bob', openId: 'ou_bob' },
      },
    ];

    const ext: ApiDomainExtension = {
      domainId: 'alias-dept-domain',
      slices: [],
      columnWhitelists: TEST_WHITELIST,
      permissionsCatalog: RBAC_CATALOG,
      directoryFixtures: { departments: fixtureDepts, users: fixtureUsers },
      drilldownConfig: {
        lakeGlob: 'dwd/*.json',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'id',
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
      domainExtension: ext,
      lakeRoot,
      auth: { config: authConfig, provider: mockProvider },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const loginAdmin = await httpCall(baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-admin' },
      });
      const adminCookie = extractCookiePair(loginAdmin.headers, 'bi_sid');

      const baseCfg = createDefaultPermissionsConfig(RBAC_CATALOG);
      await cpStore.savePermissionsConfig(
        'alias-dept-domain',
        {
          ...baseCfg,
          roles: [
            BUILTIN_DEFAULT_ROLE,
            {
              id: 'role_a',
              name: 'Role A',
              description: 'A',
              createdAt: '2026-12-14T00:00:00.000Z',
              updatedAt: '2026-12-14T00:00:00.000Z',
            },
            {
              id: 'role_b',
              name: 'Role B',
              description: 'B',
              createdAt: '2026-12-14T00:00:00.000Z',
              updatedAt: '2026-12-14T00:00:00.000Z',
            },
          ],
          userRoleAssignments: {
            'feishu:ou_alice': ['role_a', 'role_b'],
          },
        },
        'usr_synth_admin',
      );

      for (const badToken of ['DIV_ROOT', 'Global Corp', 'EXT_ROOT']) {
        const resUserRoles = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: { userId: badToken, roleIds: ['role_a'] },
        });
        assert.equal(resUserRoles.status, 400);
        assert.equal(
          (JSON.parse(resUserRoles.text) as { code: string }).code,
          'ORG_UNIT_ROLE_ASSIGNMENT_FORBIDDEN',
        );

        const resMembers = await httpCall(baseUrl, '/api/admin/permissions/roles/role_a/members', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: { userIds: [badToken] },
        });
        assert.equal(resMembers.status, 400);
        assert.equal(
          (JSON.parse(resMembers.text) as { code: string }).code,
          'ORG_UNIT_ROLE_ASSIGNMENT_FORBIDDEN',
        );
      }

      const membersRes = await httpCall(baseUrl, '/api/admin/permissions/roles/role_a/members', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { userIds: ['usr_alice', 'usr_bob'] },
      });
      assert.equal(membersRes.status, 200);
      const membersBody = JSON.parse(membersRes.text) as AdminPermissionsRoleMutationResponse;
      assert.deepEqual(membersBody.config.userRoleAssignments, {
        usr_alice: ['role_b', 'role_a'],
        usr_bob: ['role_a'],
      });
      assert.equal(Object.hasOwn(membersBody.config.userRoleAssignments ?? {}, 'feishu:ou_alice'), false);

      await cpStore.savePermissionsConfig(
        'alias-dept-domain',
        {
          ...membersBody.config,
          userRoleAssignments: {
            'feishu:ou_alice': ['role_a', 'role_b'],
          },
        },
        'usr_synth_admin',
      );
      const revokeRes = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: { userId: 'usr_alice', roleIds: [] },
      });
      assert.equal(revokeRes.status, 200);
      const revokeBody = JSON.parse(revokeRes.text) as AdminPermissionsRoleMutationResponse;
      assert.deepEqual(revokeBody.config.userRoleAssignments, { usr_alice: [] });
      assert.equal(Object.hasOwn(revokeBody.config.userRoleAssignments ?? {}, 'feishu:ou_alice'), false);

      const aliceSim = resolveEffectivePermissionsWithAttribution({
        identity: makeIdentity({
          userId: 'usr_alice',
          externalProvider: 'feishu',
          externalSubjectId: 'ou_alice',
        }),
        config: revokeBody.config,
        catalog: RBAC_CATALOG,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: revokeBody.policyRevision,
      });
      assert.deepEqual(aliceSim.assignedRoles, []);
      assert.equal(aliceSim.usedDefaultFallback, false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('isConfiguredAdmin runtime parity + __default__ fallback fail-closed parity', async () => {
    const baseCfg = createDefaultPermissionsConfig(RBAC_CATALOG);
    const deptLessIdentity = makeIdentity({
      userId: 'usr_deptless',
      departmentId: '',
      ancestorDeptIds: [],
      roles: ['platform_user'],
    });
    const configuredAdminIdentity = makeIdentity({
      userId: 'usr_cfg_admin',
      departmentId: 'dept_a1',
      ancestorDeptIds: ['dept_alpha', 'dept_a1'],
      roles: ['platform_user'],
      externalSubjectId: 'sub_cfg_admin',
    });

    const directSim = resolveEffectivePermissionsWithAttribution({
      identity: configuredAdminIdentity,
      config: baseCfg,
      catalog: RBAC_CATALOG,
      isAdmin: false,
      isGuest: false,
      isConfiguredAdmin: true,
      policyRevision: 1,
    });
    assert.equal(directSim.isAdmin, true);
    assert.equal(directSim.pagesAttribution.kind, 'admin_bypass');
    assert.deepEqual(directSim.allowedPages, ['*']);
    assert.equal(directSim.dataSources.orders?.mode, 'all');

    const fallbackCfg: PermissionsPolicyConfig = {
      ...baseCfg,
      dataSourcePolicies: {
        ...baseCfg.dataSourcePolicies,
        defaultRules: {
          orders: { mode: 'org_bound', orgBindingMode: 'l2' },
          invoices: { mode: 'manual', manualValues: [] },
        },
      },
    };
    const fallbackSim = resolveEffectivePermissionsWithAttribution({
      identity: deptLessIdentity,
      config: fallbackCfg,
      catalog: RBAC_CATALOG,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
    });
    assert.equal(fallbackSim.dataSources.orders?.allowed, false);
    assert.deepEqual(fallbackSim.dataSources.orders?.allowedValues, []);
    assert.equal(fallbackSim.dataSources.invoices?.allowed, false);
    assert.deepEqual(fallbackSim.dataSources.invoices?.allowedValues, []);

    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi50-cfg-admin-'));
    const orgStore = makeOrgStore();
    orgStore.upsertUser({
      userId: 'usr_cfg_admin',
      displayName: 'Configured Admin',
      primaryDeptId: 'dept_a1',
      deptIds: ['dept_a1'],
      ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_a1'],
      roles: ['platform_user'],
      status: 'active',
      permVersion: 1,
      isSynthetic: false,
      lastEventTs: 1,
      lastEventId: 'ev-cfg-admin',
      externalProvider: 'mock',
      externalSubjectId: 'sub_cfg_admin',
      attributes: { roles: ['platform_user'] },
    });
    const cpStore = new InMemoryControlPlaneStore();
    const baseMock = createMockIdentityProvider();
    const customProvider = {
      ...baseMock,
      resolvePersonaIdentity: (personaId: string) =>
        personaId === 'usr_cfg_admin'
          ? configuredAdminIdentity
          : baseMock.resolvePersonaIdentity(personaId),
      isConfiguredAdmin: (candidate: { readonly userId?: string; readonly externalSubjectId?: string }) =>
        candidate.userId === 'usr_cfg_admin' || candidate.externalSubjectId === 'sub_cfg_admin',
    };
    const cerbosBundle: DomainCerbosPolicyBundle = {
      domainId: 'cfg-admin-domain',
      defaultMenus: ['overview'],
      policies: [
        {
          id: 'cfg_dash',
          kind: 'resource',
          resource: 'bi_dashboard',
          version: '1.0',
          layer: 'layer1_summary',
          rules: [
            {
              actions: ['view_menu', 'view_summary', 'drilldown_from_board', 'view_detail'],
              effect: 'EFFECT_ALLOW',
              roles: ['platform_admin'],
            },
          ],
        },
        {
          id: 'cfg_ledger',
          kind: 'resource',
          resource: 'ledger_row',
          version: '1.0',
          layer: 'layer2_row',
          rules: [
            {
              actions: ['view_detail'],
              effect: 'EFFECT_ALLOW',
              roles: ['platform_admin'],
            },
          ],
        },
      ],
    };
    const ext: ApiDomainExtension = {
      domainId: 'cfg-admin-domain',
      slices: [
        {
          name: 'orders_detail',
          lakeArtifact: 'dwd/orders.json',
          wave: 2,
          layer: 'layer2_row',
          cerbosResource: 'ledger_row',
          cerbosAction: 'view_detail',
          targetKind: 'ledger_row',
          orderBy: ['dept_key'],
        },
      ],
      columnWhitelists: TEST_WHITELIST,
      cerbos: cerbosBundle,
      permissionsCatalog: RBAC_CATALOG,
      drilldownConfig: {
        lakeGlob: 'dwd/*.json',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'dept_key',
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
      domainExtension: ext,
      lakeRoot,
      auth: { config: authConfig, provider: customProvider },
      orgSync: { store: orgStore, autoReconcile: false },
      controlPlane: { store: cpStore },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      await cpStore.savePermissionsConfig(
        'cfg-admin-domain',
        {
          ...baseCfg,
          pagePolicies: {
            ...baseCfg.pagePolicies,
            defaultPolicy: {
              allowedPages: [],
              variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] },
            },
          },
          dataSourcePolicies: {
            ...baseCfg.dataSourcePolicies,
            defaultRules: {
              orders: { mode: 'denied' },
              invoices: { mode: 'denied' },
              payments: { mode: 'denied' },
              shipments: { mode: 'denied' },
            },
          },
        },
        'usr_synth_admin',
      );

      const loginCfgAdmin = await httpCall(baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'usr_cfg_admin' },
      });
      assert.equal(loginCfgAdmin.status, 200);
      const cfgCookie = extractCookiePair(loginCfgAdmin.headers, 'bi_sid');

      const loginAdmin = await httpCall(baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-admin' },
      });
      const adminCookie = extractCookiePair(loginAdmin.headers, 'bi_sid');

      const effRes = await httpCall(baseUrl, '/api/permissions/effective', {
        headers: { cookie: cfgCookie },
      });
      assert.equal(effRes.status, 200);
      const effBody = JSON.parse(effRes.text) as EffectivePermissionsResponse;
      assert.equal(effBody.isAdmin, true);
      assert.deepEqual(effBody.allowedPages, ['*']);
      assert.equal(effBody.dataSources.orders?.mode, 'all');

      const simRes = await httpCall(
        baseUrl,
        '/api/admin/permissions/simulate?userId=usr_cfg_admin',
        { headers: { cookie: adminCookie } },
      );
      assert.equal(simRes.status, 200);
      const simBody = JSON.parse(simRes.text) as AdminPermissionsSimulateResponse;
      assert.equal(simBody.simulation.isAdmin, true);
      assert.equal(simBody.simulation.pagesAttribution.kind, 'admin_bypass');

      const authPermsRes = await httpCall(baseUrl, '/api/auth/permissions', {
        headers: { cookie: cfgCookie },
      });
      assert.equal(authPermsRes.status, 200);
      const authPermsBody = JSON.parse(authPermsRes.text) as AuthPermissionsResponse;
      assert.ok(authPermsBody.roles.includes('platform_admin'));
      assert.equal(authPermsBody.layer1.detailDrilldownScope, 'all');
      assert.equal(authPermsBody.layer2.ledger_row?.allowed, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
