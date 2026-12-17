import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  DEFAULT_FALLBACK_ROLE_ID,
  evaluateResolvedDataSourceExpressions,
  isDataSourcePolicyV3,
  MAX_DATA_SOURCE_CONDITION_DEPTH,
  ORG_TREE_MATCH_MODES,
  PAGE_ORG_DYNAMIC_MODES,
  type AdminPermissionsRoleMutationResponse,
  type AdminPermissionsRuleMutationResponse,
  type AdminPermissionsSimulateResponse,
  type ApiDomainExtension,
  type AuthUserIdentity,
  type ColumnWhitelist,
  type DataSourceAction,
  type DataSourceConditionGroupV3,
  type DataSourceLegacyRule,
  type DataSourcePolicySet,
  type DataSourcePolicyV3,
  type DataSourceRule,
  type DomainPermissionsCatalog,
  type EffectivePermissionsResponse,
  type OrgTreeMatchMode,
  type PageAccessConfigV2,
  type PageOrgDynamicMode,
  type PagePolicyRule,
  type PageVariableRuleV2,
  type PermissionRoleDefinition,
  type PermissionRuleV2,
  type PermissionsPolicyConfig,
  type ResolvedDataSourceExpressionClause,
} from '@local-bi/contracts';
import {
  BUILTIN_DEFAULT_ROLE,
  buildArbitraryOrgTree,
  buildUserOrgGraph,
  computeDataSourceExpressionsHash,
  createDefaultPermissionsConfig,
  createPlatformServer,
  createRuntimeOrgTreeMatcher,
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  MAX_DATA_SOURCE_DNF_CLAUSES,
  migratePermissionsConfigToV3,
  normalizePermissionsPolicyConfig,
  PostgresControlPlaneStore,
  resolveArbitraryDepthOrgNodes,
  resolveAuthConfigFromEnv,
  resolveDataSourceConditionGroupV3,
  resolveEffectivePermissions,
  resolveEffectivePermissionsWithAttribution,
  validatePermissionRuleInput,
  validateRoleCreateInput,
  validateRoleUpdateInput,
  type PgPoolLike,
  type PgQueryResult,
  type PgSqlExecutor,
} from '../src/index.ts';

const ORIGIN = 'http://localhost:3000';
const TEST_SECRET = 'cbi63-permissions-v3-pbt-secret-32b';

const FROZEN_VALID_ORG_BINDING_MODES = new Set(['l1', 'l2', 'self_and_descendants']);
const FROZEN_VALID_DYNAMIC_BINDINGS = new Set([
  'user.l1Dept',
  'user.l2Dept',
  'user.orgSubtree',
  'user.self',
  'user.email',
  'user.region',
]);
const FROZEN_VALID_DS_MODES = new Set(['all', 'org_bound', 'manual', 'expression', 'denied']);
const FROZEN_VALID_EXPR_OPERATORS = new Set([
  'eq',
  'neq',
  'in',
  'not_in',
  'contains',
  'org_subtree_of',
  'equals_user_l1',
  'equals_user_l2',
]);

function assertFrozenClientWireCompatibility(payload: EffectivePermissionsResponse): void {
  if (payload.variables.orgBindingMode !== undefined) {
    assert.ok(
      FROZEN_VALID_ORG_BINDING_MODES.has(payload.variables.orgBindingMode),
      `variables.orgBindingMode "${payload.variables.orgBindingMode}" would break legacy V2 client parser`,
    );
  }
  for (const [pageId, varsMap] of Object.entries(payload.pageVariables ?? {})) {
    for (const [varKey, varPerm] of Object.entries(varsMap)) {
      if (varPerm.orgBindingMode !== undefined) {
        assert.ok(
          FROZEN_VALID_ORG_BINDING_MODES.has(varPerm.orgBindingMode),
          `pageVariables.${pageId}.${varKey}.orgBindingMode "${varPerm.orgBindingMode}" breaks frozen client`,
        );
      }
      if (varPerm.dynamicBinding !== undefined) {
        assert.ok(
          FROZEN_VALID_DYNAMIC_BINDINGS.has(varPerm.dynamicBinding),
          `pageVariables.${pageId}.${varKey}.dynamicBinding "${varPerm.dynamicBinding}" breaks frozen client`,
        );
      }
    }
  }
  for (const [dsKey, dsPerm] of Object.entries(payload.dataSources)) {
    assert.ok(
      FROZEN_VALID_DS_MODES.has(dsPerm.mode),
      `dataSources.${dsKey}.mode "${dsPerm.mode}" breaks frozen client`,
    );
    for (const clause of dsPerm.expressions ?? []) {
      assert.ok(clause.combinator === 'all' || clause.combinator === 'any');
      assert.equal(
        clause.groups,
        undefined,
        `dataSources.${dsKey}.expressions must emit flat DNF clauses without wire-strippable groups`,
      );
      for (const cond of clause.conditions) {
        assert.ok(
          FROZEN_VALID_EXPR_OPERATORS.has(cond.operator),
          `dataSources.${dsKey}.expressions condition operator "${cond.operator}" breaks frozen client`,
        );
      }
    }
  }
}

function stripExpressionsLikeFrozenClient(
  clauses: readonly ResolvedDataSourceExpressionClause[] | undefined,
): ResolvedDataSourceExpressionClause[] {
  if (!clauses) return [];
  return clauses.map((c) => ({
    combinator: c.combinator,
    conditions: c.conditions.map((cond) => ({
      field: cond.field,
      operator: cond.operator,
      values: [...cond.values],
      ...(cond.fieldType !== undefined ? { fieldType: cond.fieldType } : {}),
      ...(cond.emptyUserAttribute !== undefined ? { emptyUserAttribute: cond.emptyUserAttribute } : {}),
    })),
  }));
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

function makeIdentity(overrides: Partial<AuthUserIdentity> = {}): AuthUserIdentity {
  return {
    userId: 'u_d4',
    displayName: 'Depth4 User',
    email: 'depth4@synthetic.local',
    departmentId: 'dept_d4',
    ancestorDeptIds: ['dept_root', 'dept_d1', 'dept_d2', 'dept_d3', 'dept_d4'],
    roles: ['platform_user'],
    activeSecurityEpoch: 1,
    permVersion: 1,
    isSynthetic: true,
    externalProvider: 'mock',
    externalSubjectId: 'sub_d4',
    ...overrides,
  };
}

function buildV3Catalog(): DomainPermissionsCatalog {
  return {
    defaultLandingRoute: 'overview',
    defaultDataSourceActions: ['read'],
    capabilities: {
      readOnly: false,
      supportedActions: ['read', 'create', 'update', 'delete'],
    },
    pages: [
      {
        id: 'overview',
        group: 'overview',
        label: { zh: '总览', en: 'Overview' },
        supportsVariableFilter: true,
        variableKeys: ['org_dept', 'region'],
        headerBindings: [
          {
            variableKey: 'org_dept',
            slot: 'primary',
            controlType: 'tree_select',
            paramKey: 'dept',
            requiredForVisibility: true,
          },
          {
            variableKey: 'region',
            slot: 'secondary',
            controlType: 'multi_select',
            paramKey: 'region',
            requiredForVisibility: false,
          },
        ],
      },
      {
        id: 'projects',
        group: 'core',
        label: { zh: '项目', en: 'Projects' },
        supportsVariableFilter: true,
        variableKeys: ['org_dept', 'owner_user'],
      },
      {
        id: 'analytics',
        group: 'analytics',
        label: { zh: '分析', en: 'Analytics' },
        supportsVariableFilter: true,
        variableKeys: ['org_dept'],
      },
      {
        id: 'raw-data-table',
        group: 'core',
        label: { zh: '纯数据表', en: 'Raw Data Table' },
        supportsVariableFilter: false,
        variableKeys: [],
      },
      {
        id: 'project-detail',
        group: 'detail',
        label: { zh: '项目详情', en: 'Project Detail' },
        derivedFromPages: ['projects'],
        supportsVariableFilter: true,
        variableKeys: ['org_dept', 'owner_user'],
      },
    ],
    departmentOptions: [
      { key: 'bu_a', canonicalId: 'BU_A', label: { zh: 'A事业部', en: 'BU A' }, level: 1, aliases: ['dept_d1'] },
      { key: 'bu_a::div_1', canonicalId: 'DIV_1', label: { zh: '一区', en: 'Div 1' }, level: 2, parentKey: 'bu_a', aliases: ['dept_d2'] },
      { key: 'bu_a::div_1::center_1', canonicalId: 'CTR_1', label: { zh: '华东中心', en: 'East Center' }, level: 3, parentKey: 'bu_a::div_1', aliases: ['dept_d3'] },
      { key: 'bu_a::div_1::center_1::dept_1', canonicalId: 'DEP_1', label: { zh: '交付一组', en: 'Delivery 1' }, level: 4, parentKey: 'bu_a::div_1::center_1', aliases: ['dept_d4'] },
      { key: 'bu_a::div_1::center_1::dept_1::sq_1', canonicalId: 'SQ_1', label: { zh: '前线小队', en: 'Squad 1' }, level: 5, parentKey: 'bu_a::div_1::center_1::dept_1', aliases: ['dept_d5'] },
      { key: 'bu_a::div_1::center_1::dept_1::sq_1::pod_1', canonicalId: 'POD_1', label: { zh: '终端分队', en: 'Pod 1' }, level: 6, parentKey: 'bu_a::div_1::center_1::dept_1::sq_1', aliases: ['dept_d6'] },
      { key: 'bu_b', canonicalId: 'BU_B', label: { zh: 'B事业部', en: 'BU B' }, level: 1, aliases: ['dept_b1'] },
      { key: 'bu_b::dept_1', canonicalId: 'B_DEP_1', label: { zh: '交付一组', en: 'Delivery 1' }, level: 2, parentKey: 'bu_b', aliases: ['dept_b2'] },
    ],
    variables: [
      {
        key: 'org_dept',
        kind: 'org_hierarchy',
        label: { zh: '组织架构', en: 'Org Tree' },
        supportedOrgModes: ['self_and_descendants', 'ancestors_self_and_descendants'],
        supportedDynamicBindings: ['user.orgSubtree', 'user.orgAncestorsAndSubtree'],
        nodes: [
          { key: 'bu_a', canonicalId: 'BU_A', label: { zh: 'A事业部', en: 'BU A' }, level: 1, aliases: ['dept_d1'] },
          { key: 'bu_a::div_1', canonicalId: 'DIV_1', label: { zh: '一区', en: 'Div 1' }, level: 2, parentKey: 'bu_a', aliases: ['dept_d2'] },
          { key: 'bu_a::div_1::center_1', canonicalId: 'CTR_1', label: { zh: '华东中心', en: 'East Center' }, level: 3, parentKey: 'bu_a::div_1', aliases: ['dept_d3'] },
          { key: 'bu_a::div_1::center_1::dept_1', canonicalId: 'DEP_1', label: { zh: '交付一组', en: 'Delivery 1' }, level: 4, parentKey: 'bu_a::div_1::center_1', aliases: ['dept_d4'] },
          { key: 'bu_a::div_1::center_1::dept_1::sq_1', canonicalId: 'SQ_1', label: { zh: '前线小队', en: 'Squad 1' }, level: 5, parentKey: 'bu_a::div_1::center_1::dept_1', aliases: ['dept_d5'] },
          { key: 'bu_a::div_1::center_1::dept_1::sq_1::pod_1', canonicalId: 'POD_1', label: { zh: '终端分队', en: 'Pod 1' }, level: 6, parentKey: 'bu_a::div_1::center_1::dept_1::sq_1', aliases: ['dept_d6'] },
          { key: 'bu_b', canonicalId: 'BU_B', label: { zh: 'B事业部', en: 'BU B' }, level: 1, aliases: ['dept_b1'] },
          { key: 'bu_b::dept_1', canonicalId: 'B_DEP_1', label: { zh: '交付一组', en: 'Delivery 1' }, level: 2, parentKey: 'bu_b', aliases: ['dept_b2'] },
        ],
      },
      {
        key: 'region',
        kind: 'enum',
        label: { zh: '区域', en: 'Region' },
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
        description: { zh: '订单明细数据', en: 'Orders detail' },
        supportedActions: ['read', 'create', 'update', 'delete'],
        sliceNames: ['orders_summary'],
        targetKinds: ['order_row'],
        fields: [
          {
            key: 'dept_key',
            label: { zh: '归属部门', en: 'Dept' },
            type: 'org_hierarchy',
            operators: [
              'org_matches_user',
              'org_exact',
              'org_self_and_descendants',
              'org_self_and_ancestors',
              'org_ancestors_self_and_descendants',
              'in',
              'not_in',
            ],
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
            key: 'region',
            label: { zh: '区域', en: 'Region' },
            type: 'enum',
            operators: ['eq', 'neq', 'in', 'not_in'],
            enumOptions: [
              { value: 'east', label: { zh: '华东', en: 'East' } },
              { value: 'west', label: { zh: '华西', en: 'West' } },
              { value: 'north', label: { zh: '华北', en: 'North' } },
            ],
          },
          {
            key: 'status',
            label: { zh: '状态', en: 'Status' },
            type: 'string',
            operators: ['eq', 'neq', 'in', 'not_in', 'contains'],
          },
        ],
      },
      {
        key: 'invoices',
        label: { zh: '发票明细', en: 'Invoices' },
        description: { zh: '发票明细数据', en: 'Invoice rows' },
        supportedActions: ['read'],
        fields: [
          {
            key: 'dept_key',
            label: { zh: '部门', en: 'Dept' },
            type: 'org_hierarchy',
            operators: ['org_matches_user', 'org_self_and_descendants', 'in'],
          },
        ],
      },
    ],
  };
}

function buildDepth6OrgStore(): InMemoryOrgDirectoryStore {
  const store = new InMemoryOrgDirectoryStore();
  const depts = [
    { deptId: 'dept_root', name: 'Root', parentDeptId: null, ancestorDeptIds: ['dept_root'] },
    { deptId: 'dept_d1', name: 'A事业部', parentDeptId: 'dept_root', ancestorDeptIds: ['dept_root', 'dept_d1'] },
    { deptId: 'dept_d2', name: '一区', parentDeptId: 'dept_d1', ancestorDeptIds: ['dept_root', 'dept_d1', 'dept_d2'] },
    { deptId: 'dept_d3', name: '华东中心', parentDeptId: 'dept_d2', ancestorDeptIds: ['dept_root', 'dept_d1', 'dept_d2', 'dept_d3'] },
    { deptId: 'dept_d4', name: '交付一组', parentDeptId: 'dept_d3', ancestorDeptIds: ['dept_root', 'dept_d1', 'dept_d2', 'dept_d3', 'dept_d4'] },
    { deptId: 'dept_d5', name: '前线小队', parentDeptId: 'dept_d4', ancestorDeptIds: ['dept_root', 'dept_d1', 'dept_d2', 'dept_d3', 'dept_d4', 'dept_d5'] },
    { deptId: 'dept_d6', name: '终端分队', parentDeptId: 'dept_d5', ancestorDeptIds: ['dept_root', 'dept_d1', 'dept_d2', 'dept_d3', 'dept_d4', 'dept_d5', 'dept_d6'] },
    { deptId: 'dept_b1', name: 'B事业部', parentDeptId: 'dept_root', ancestorDeptIds: ['dept_root', 'dept_b1'] },
    { deptId: 'dept_b2', name: '交付一组', parentDeptId: 'dept_b1', ancestorDeptIds: ['dept_root', 'dept_b1', 'dept_b2'] },
  ];
  for (const d of depts) {
    store.upsertDepartment({
      ...d,
      externalProvider: 'mock',
      isDeleted: false,
      unresolvedParent: false,
      lastEventTs: 1,
      lastEventId: `ev_${d.deptId}`,
    });
  }
  store.upsertUser({
    userId: 'u_d4',
    externalProvider: 'mock',
    externalSubjectId: 'sub_d4',
    displayName: 'Depth4 User',
    primaryDeptId: 'dept_d4',
    deptIds: ['dept_d4'],
    ancestorDeptIds: ['dept_root', 'dept_d1', 'dept_d2', 'dept_d3', 'dept_d4'],
    status: 'active',
    roles: ['platform_user'],
    attributes: { email: 'depth4@synthetic.local', region: 'east' },
    permVersion: 1,
    isSynthetic: true,
    lastEventTs: 1,
    lastEventId: 'ev_u_d4',
  });
  store.upsertUser({
    userId: 'u_dual',
    externalProvider: 'mock',
    externalSubjectId: 'sub_dual',
    displayName: 'Dual Dept User',
    primaryDeptId: 'dept_d5',
    deptIds: ['dept_d5', 'dept_b2'],
    ancestorDeptIds: ['dept_root', 'dept_d1', 'dept_d2', 'dept_d3', 'dept_d4', 'dept_d5'],
    status: 'active',
    roles: ['platform_user'],
    attributes: { email: 'dual@synthetic.local', region: 'west' },
    permVersion: 1,
    isSynthetic: true,
    lastEventTs: 1,
    lastEventId: 'ev_u_dual',
  });
  store.upsertUser({
    userId: 'u_root',
    externalProvider: 'mock',
    externalSubjectId: 'sub_root',
    displayName: 'Root User',
    primaryDeptId: 'dept_root',
    deptIds: ['dept_root'],
    ancestorDeptIds: ['dept_root'],
    status: 'active',
    roles: ['platform_user'],
    attributes: { email: 'root@synthetic.local' },
    permVersion: 1,
    isSynthetic: true,
    lastEventTs: 1,
    lastEventId: 'ev_u_root',
  });
  store.upsertUser({
    userId: 'u_no_dept',
    externalProvider: 'mock',
    externalSubjectId: 'sub_no_dept',
    displayName: 'No Dept User',
    primaryDeptId: '',
    deptIds: [],
    ancestorDeptIds: [],
    status: 'active',
    roles: ['platform_user'],
    attributes: { email: 'nodept@synthetic.local' },
    permVersion: 1,
    isSynthetic: true,
    lastEventTs: 1,
    lastEventId: 'ev_u_no_dept',
  });
  return store;
}

function createMockPgPool(): PgPoolLike {
  let policyRevision = 0;
  const configs = new Map<
    string,
    { domain_id: string; config_json: string; updated_by: string; updated_at: string }
  >();
  const userRoleAssignments = new Map<
    string,
    {
      domain_id: string;
      user_id: string;
      role_id: string;
      order_index: number;
      assigned_by: string | null;
      assigned_at: string;
    }
  >();
  const loginAllowlist = new Map<
    string,
    { domain_id: string; entry_type: string; entry_value: string; created_by: string | null; created_at: string }
  >();

  const execute = async <Row = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> => {
    const trimmed = sql.trim();
    if (trimmed.startsWith('UPDATE auth.auth_security_epoch')) {
      policyRevision += 1;
      const now = new Date().toISOString();
      return {
        rowCount: 1,
        rows: [
          {
            global_epoch: 1,
            mcp_enabled: true,
            kill_switch_active: false,
            policy_revision: policyRevision,
            triggered_by: (params[0] as string | null) ?? null,
            reason: (params[1] as string | null) ?? null,
            updated_at: now,
          } as unknown as Row,
        ],
      };
    }
    if (trimmed.startsWith('SELECT domain_id, config_json')) {
      const domainId = String(params[0] ?? '');
      const row = configs.get(domainId);
      return {
        rowCount: row ? 1 : 0,
        rows: row ? ([row] as unknown as Row[]) : [],
      };
    }
    if (trimmed.startsWith('INSERT INTO control.permissions_policy_config')) {
      const domainId = String(params[0] ?? '');
      const configJson = String(params[1] ?? '{}');
      const updatedBy = String(params[2] ?? 'system');
      const updatedAt = String(params[3] ?? new Date().toISOString());
      const row = {
        domain_id: domainId,
        config_json: configJson,
        updated_by: updatedBy,
        updated_at: updatedAt,
      };
      configs.set(domainId, row);
      return { rowCount: 1, rows: [row as unknown as Row] };
    }
    if (trimmed.startsWith('SELECT domain_id, user_id, role_id')) {
      const domainId = String(params[0] ?? '');
      const rows = Array.from(userRoleAssignments.values())
        .filter((r) => r.domain_id === domainId)
        .sort(
          (a, b) =>
            a.user_id.localeCompare(b.user_id) ||
            a.order_index - b.order_index ||
            a.role_id.localeCompare(b.role_id),
        );
      return { rowCount: rows.length, rows: rows as unknown as Row[] };
    }
    if (trimmed.startsWith('DELETE FROM control.user_role_assignments')) {
      const domainId = String(params[0] ?? '');
      for (const [k, v] of userRoleAssignments.entries()) {
        if (v.domain_id === domainId) userRoleAssignments.delete(k);
      }
      return { rowCount: 0, rows: [] };
    }
    if (trimmed.startsWith('INSERT INTO control.user_role_assignments')) {
      const domainId = String(params[0] ?? '');
      const userId = String(params[1] ?? '');
      const roleId = String(params[2] ?? '');
      const row = {
        domain_id: domainId,
        user_id: userId,
        role_id: roleId,
        order_index: Number(params[3] ?? 0),
        assigned_by: (params[4] as string | null) ?? null,
        assigned_at: String(params[5] ?? new Date().toISOString()),
      };
      userRoleAssignments.set(`${domainId}\u0000${userId}\u0000${roleId}`, row);
      return { rowCount: 1, rows: [row as unknown as Row] };
    }
    if (trimmed.startsWith('SELECT domain_id, entry_type, entry_value')) {
      const domainId = String(params[0] ?? '');
      const rows = Array.from(loginAllowlist.values()).filter((r) => r.domain_id === domainId);
      return { rowCount: rows.length, rows: rows as unknown as Row[] };
    }
    if (trimmed.startsWith('DELETE FROM control.login_allowlist')) {
      const domainId = String(params[0] ?? '');
      for (const [k, v] of loginAllowlist.entries()) {
        if (v.domain_id === domainId) loginAllowlist.delete(k);
      }
      return { rowCount: 0, rows: [] };
    }
    if (trimmed.startsWith('INSERT INTO control.login_allowlist')) {
      const domainId = String(params[0] ?? '');
      const entryType = String(params[1] ?? '');
      const entryValue = String(params[2] ?? '');
      const row = {
        domain_id: domainId,
        entry_type: entryType,
        entry_value: entryValue,
        created_by: (params[3] as string | null) ?? null,
        created_at: String(params[4] ?? new Date().toISOString()),
      };
      loginAllowlist.set(`${domainId}\u0000${entryType}\u0000${entryValue}`, row);
      return { rowCount: 1, rows: [row as unknown as Row] };
    }
    throw new Error(`Unexpected SQL in mock PgPoolLike: ${trimmed.slice(0, 80)}`);
  };

  const executor: PgSqlExecutor = { query: execute };
  return {
    query: execute,
    withTransaction: async <T>(fn: (tx: PgSqlExecutor) => Promise<T>) => fn(executor),
  };
}

function extractCookiePair(headers: Headers, cookieName: string): string {
  const rawSetCookies = headers.getSetCookie?.() ?? [];
  for (const header of rawSetCookies) {
    const pair = header.split(';')[0]?.trim();
    if (pair && pair.startsWith(`${cookieName}=`)) {
      return pair;
    }
  }
  const single = headers.get('set-cookie');
  if (single) {
    for (const part of single.split(/,(?=\s*[^;=]+=)/)) {
      const pair = part.split(';')[0]?.trim();
      if (pair && pair.startsWith(`${cookieName}=`)) {
        return pair;
      }
    }
  }
  throw new Error(`Cookie ${cookieName} not found`);
}

async function httpCall(
  baseUrl: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: Headers; text: string }> {
  const init: RequestInit = {
    method: options.method ?? 'GET',
    headers: {
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  };
  const res = await fetch(`${baseUrl}${path}`, init);
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

describe('@local-bi/platform-core CBI-63 Permissions V3 Engine & Tier-1 PBTs', () => {
  test('1. Tier-1 PBT-1 (seed 0x63000001, N=220): 4 arbitrary-depth org-tree match modes on depth 1..7 trees, multi-dept, sibling disambiguation, cycles, synthetic root, and fail-closed', () => {
    const rng = createRng(0x63000001);

    for (let trial = 0; trial < 220; trial += 1) {
      const store = new InMemoryOrgDirectoryStore();
      const useZeroRoot = trial % 2 === 0;
      const rootId = useZeroRoot ? '0' : 'dept_root';
      store.upsertDepartment({
        deptId: rootId,
        name: 'Company Root',
        parentDeptId: null,
        ancestorDeptIds: [rootId],
        externalProvider: 'mock',
        isDeleted: false,
        unresolvedParent: false,
        lastEventTs: 1,
        lastEventId: `ev_${trial}_root`,
      });

      const targetMaxDepth = 6 + (trial % 2);
      const parentOf = new Map<string, string | null>();
      const childrenOf = new Map<string, string[]>();
      const activeIds: string[] = [];

      let prevId: string | null = null;
      const spineIds: string[] = [];
      for (let d = 1; d <= targetMaxDepth; d += 1) {
        const id = `n_t${trial}_s${d}`;
        parentOf.set(id, prevId);
        if (prevId) {
          const list = childrenOf.get(prevId) ?? [];
          list.push(id);
          childrenOf.set(prevId, list);
        }
        activeIds.push(id);
        spineIds.push(id);
        prevId = id;
      }

      const extraCount = 6 + Math.floor(rng() * 7);
      const sharedNames = ['交付一组', '研发中心', '华东大区', '平台部'];
      for (let e = 0; e < extraCount; e += 1) {
        const id = `n_t${trial}_e${e}`;
        const attachToRoot = rng() < 0.25;
        const parentId = attachToRoot ? null : pick(rng, activeIds);
        parentOf.set(id, parentId);
        if (parentId) {
          const list = childrenOf.get(parentId) ?? [];
          list.push(id);
          childrenOf.set(parentId, list);
        }
        activeIds.push(id);
      }

      for (let i = 0; i < activeIds.length; i += 1) {
        const id = activeIds[i]!;
        const pId = parentOf.get(id) ?? null;
        const ancestors: string[] = [];
        let cur: string | null = id;
        while (cur) {
          ancestors.unshift(cur);
          cur = parentOf.get(cur) ?? null;
        }
        store.upsertDepartment({
          deptId: id,
          name: sharedNames[i % sharedNames.length]!,
          parentDeptId: pId ?? rootId,
          ancestorDeptIds: [rootId, ...ancestors],
          externalProvider: 'mock',
          isDeleted: false,
          unresolvedParent: false,
          lastEventTs: 1,
          lastEventId: `ev_${trial}_${id}`,
        });
      }

      const deletedId = `n_t${trial}_deleted`;
      store.upsertDepartment({
        deptId: deletedId,
        name: 'Deleted Team',
        parentDeptId: spineIds[0]!,
        ancestorDeptIds: [rootId, spineIds[0]!, deletedId],
        externalProvider: 'mock',
        isDeleted: true,
        unresolvedParent: false,
        lastEventTs: 2,
        lastEventId: `ev_${trial}_del`,
      });

      const getAncestors = (id: string): Set<string> => {
        const out = new Set<string>();
        let cur = parentOf.get(id) ?? null;
        while (cur) {
          out.add(cur);
          cur = parentOf.get(cur) ?? null;
        }
        return out;
      };
      const getDescendants = (id: string): Set<string> => {
        const out = new Set<string>();
        const stack = [...(childrenOf.get(id) ?? [])];
        while (stack.length > 0) {
          const next = stack.pop()!;
          if (!out.has(next)) {
            out.add(next);
            for (const c of childrenOf.get(next) ?? []) stack.push(c);
          }
        }
        return out;
      };

      const memberCount = 1 + Math.floor(rng() * 3);
      const memberDepts = pickNonEmptySubset(rng, activeIds, 0.2).slice(0, memberCount);
      const userId = `u_pbt1_${trial}`;
      store.upsertUser({
        userId,
        externalProvider: 'mock',
        externalSubjectId: `sub_${trial}`,
        displayName: `User ${trial}`,
        primaryDeptId: memberDepts[0]!,
        deptIds: memberDepts,
        ancestorDeptIds: [rootId, memberDepts[0]!],
        status: 'active',
        roles: ['platform_user'],
        attributes: {},
        permVersion: 1,
        isSynthetic: true,
        lastEventTs: 1,
        lastEventId: `ev_u_${trial}`,
      });

      const identity = makeIdentity({ userId, departmentId: memberDepts[0]!, ancestorDeptIds: [] });
      const graph = buildUserOrgGraph(identity, store);
      const tree = buildArbitraryOrgTree({ graph });
      const matcher = createRuntimeOrgTreeMatcher(tree);

      assert.equal(tree.byKey.get(spineIds[targetMaxDepth - 1]!)?.depth, targetMaxDepth);

      for (const mode of ORG_TREE_MATCH_MODES) {
        const resolved = resolveArbitraryDepthOrgNodes({ identity, graph, tree, mode });
        const expected = new Set<string>();
        for (const m of memberDepts) {
          expected.add(m);
          if (mode === 'self_and_descendants' || mode === 'ancestors_self_and_descendants') {
            for (const desc of getDescendants(m)) expected.add(desc);
          }
          if (mode === 'self_and_ancestors' || mode === 'ancestors_self_and_descendants') {
            for (const anc of getAncestors(m)) expected.add(anc);
          }
        }
        assert.deepEqual(
          [...resolved.matchedKeys].sort(),
          [...expected].sort(),
          `PBT-1 mismatch trial=${trial} mode=${mode}`,
        );
        assert.equal(resolved.matchedKeys.includes(rootId), false, 'Synthetic root must never be emitted');

        for (const candidateNode of activeIds) {
          const matcherDecision = matcher([candidateNode], memberDepts, 'org_subtree_of', mode);
          assert.equal(
            matcherDecision,
            expected.has(candidateNode),
            `PBT-1 matcher mismatch trial=${trial} mode=${mode} node=${candidateNode}`,
          );
        }
      }

      const rootUserId = `u_root_${trial}`;
      store.upsertUser({
        userId: rootUserId,
        externalProvider: 'mock',
        externalSubjectId: `sub_root_${trial}`,
        displayName: 'Root User',
        primaryDeptId: rootId,
        deptIds: [rootId],
        ancestorDeptIds: [rootId],
        status: 'active',
        roles: ['platform_user'],
        attributes: {},
        permVersion: 1,
        isSynthetic: true,
        lastEventTs: 1,
        lastEventId: `ev_ur_${trial}`,
      });
      const rootIdentity = makeIdentity({ userId: rootUserId, departmentId: rootId, ancestorDeptIds: [rootId] });
      const rootGraph = buildUserOrgGraph(rootIdentity, store);
      const rootResolved = resolveArbitraryDepthOrgNodes({
        identity: rootIdentity,
        graph: rootGraph,
        tree,
        mode: 'self_and_descendants',
      });
      assert.equal(rootResolved.onSyntheticRoot, true);
      assert.equal(rootResolved.matchedKeys.includes(rootId), false);
      assert.deepEqual([...rootResolved.matchedKeys].sort(), [...activeIds].sort());

      for (const badDept of ['', deletedId, `unknown_dept_${trial}`]) {
        const badIdentity = makeIdentity({
          userId: `u_bad_${trial}_${badDept}`,
          departmentId: badDept,
          ancestorDeptIds: [],
        });
        const badGraph = buildUserOrgGraph(badIdentity, store);
        for (const mode of ORG_TREE_MATCH_MODES) {
          const res = resolveArbitraryDepthOrgNodes({ identity: badIdentity, graph: badGraph, tree, mode });
          assert.deepEqual(res.matchedKeys, [], `Bad dept "${badDept}" must fail closed to []`);
        }
      }
    }

    const v3Catalog = buildV3Catalog();
    const depth6Store = buildDepth6OrgStore();
    const tree6 = buildArbitraryOrgTree({ orgStore: depth6Store, catalog: v3Catalog });
    const d4User = makeIdentity({ userId: 'u_d4', departmentId: 'dept_d4' });
    const d4Resolved = resolveArbitraryDepthOrgNodes({
      identity: d4User,
      graph: buildUserOrgGraph(d4User, depth6Store),
      tree: tree6,
      catalog: v3Catalog,
      mode: 'exact',
    });
    assert.deepEqual(d4Resolved.matchedKeys, ['bu_a::div_1::center_1::dept_1']);
    assert.equal(d4Resolved.matchedKeys.includes('bu_b::dept_1'), false);

    const cycStore = new InMemoryOrgDirectoryStore();
    for (const [id, parent] of [
      ['cyc_1', 'cyc_3'],
      ['cyc_2', 'cyc_1'],
      ['cyc_3', 'cyc_2'],
    ] as const) {
      cycStore.upsertDepartment({
        deptId: id,
        name: id,
        parentDeptId: parent,
        ancestorDeptIds: [id],
        externalProvider: 'mock',
        isDeleted: false,
        unresolvedParent: false,
        lastEventTs: 1,
        lastEventId: `ev_${id}`,
      });
    }
    const cycIdentity = makeIdentity({ userId: 'u_cyc', departmentId: 'cyc_1', ancestorDeptIds: [] });
    const cycGraph = buildUserOrgGraph(cycIdentity, cycStore);
    const cycTree = buildArbitraryOrgTree({ graph: cycGraph });
    for (const mode of ORG_TREE_MATCH_MODES) {
      const res = resolveArbitraryDepthOrgNodes({ identity: cycIdentity, graph: cycGraph, tree: cycTree, mode });
      assert.ok(res.matchedKeys.length >= 1 && res.matchedKeys.length <= 3);
    }
  });

  test('2. Tier-1 PBT-2 (seed 0x63000002, N=220): dynamic page org variable V3 modes, allowUnfilteredAll===false, non-collapse, and frozen client wire compatibility', () => {
    const rng = createRng(0x63000002);
    const catalog = buildV3Catalog();
    const orgStore = buildDepth6OrgStore();
    const baseCfg = createDefaultPermissionsConfig(catalog);

    const identities = [
      makeIdentity({ userId: 'u_d4', departmentId: 'dept_d4' }),
      makeIdentity({ userId: 'u_dual', departmentId: 'dept_d5' }),
      makeIdentity({ userId: 'u_root', departmentId: 'dept_root' }),
    ];

    for (let trial = 0; trial < 220; trial += 1) {
      const mode1 = pick(rng, PAGE_ORG_DYNAMIC_MODES);
      const mode2 = pick(rng, PAGE_ORG_DYNAMIC_MODES);
      const useTwoRules = rng() < 0.5;
      const adversarialAllowAll = rng() < 0.5;

      const rules: PermissionRuleV2[] = [
        {
          id: `r_dyn1_${trial}`,
          name: 'Dynamic Org 1',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
          },
          pageConfigs: {
            overview: {
              variables: {
                org_dept: {
                  mode: 'dynamic',
                  allowUnfilteredAll: adversarialAllowAll,
                  orgTreeMode: mode1,
                  dynamicBinding:
                    mode1 === 'ancestors_self_and_descendants'
                      ? 'user.orgAncestorsAndSubtree'
                      : 'user.orgSubtree',
                },
              },
            },
          },
          dataSourcePolicies: {},
          createdAt: '2026-12-15T00:00:00.000Z',
          updatedAt: '2026-12-15T00:00:00.000Z',
        },
      ];

      if (useTwoRules) {
        rules.push({
          id: `r_dyn2_${trial}`,
          name: 'Dynamic Org 2',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
          },
          pageConfigs: {
            overview: {
              variables: {
                org_dept: {
                  mode: 'dynamic',
                  allowUnfilteredAll: true,
                  orgTreeMode: mode2,
                },
              },
            },
          },
          dataSourcePolicies: {},
          createdAt: '2026-12-15T00:00:00.000Z',
          updatedAt: '2026-12-15T00:00:00.000Z',
        });
      }

      const expectedMode: PageOrgDynamicMode =
        mode1 === 'ancestors_self_and_descendants' ||
        (useTwoRules && mode2 === 'ancestors_self_and_descendants')
          ? 'ancestors_self_and_descendants'
          : 'self_and_descendants';

      const identity = pick(rng, identities);
      const config: PermissionsPolicyConfig = { ...baseCfg, rules };
      const eff = resolveEffectivePermissions({
        identity,
        config,
        catalog,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: trial + 1,
        permHash: `ph-pbt2-${trial}`,
      });

      assertFrozenClientWireCompatibility(eff);

      const pv = eff.pageVariables?.overview?.org_dept;
      assert.ok(pv, `Missing overview.org_dept at trial=${trial}`);
      assert.equal(pv.mode, 'dynamic');
      assert.equal(pv.allowUnfilteredAll, false, `Dynamic org MUST force allowUnfilteredAll=false (trial=${trial})`);
      assert.equal(eff.variables.allowUnfilteredAll, false);
      assert.equal(pv.orgTreeMode, expectedMode);
      assert.equal(eff.variables.orgTreeMode, expectedMode);

      if (expectedMode === 'ancestors_self_and_descendants') {
        assert.equal(pv.orgBindingMode, undefined);
        assert.equal(pv.dynamicBinding, undefined);
        assert.equal(eff.variables.orgBindingMode, undefined);
      } else {
        assert.equal(pv.orgBindingMode, 'self_and_descendants');
        assert.equal(pv.dynamicBinding, 'user.orgSubtree');
        assert.equal(eff.variables.orgBindingMode, 'self_and_descendants');
      }

      if (identity.userId === 'u_d4') {
        if (expectedMode === 'ancestors_self_and_descendants') {
          assert.deepEqual(
            [...pv.allowedValues].sort(),
            [
              'bu_a',
              'bu_a::div_1',
              'bu_a::div_1::center_1',
              'bu_a::div_1::center_1::dept_1',
              'bu_a::div_1::center_1::dept_1::sq_1',
              'bu_a::div_1::center_1::dept_1::sq_1::pod_1',
            ].sort(),
          );
        } else {
          assert.deepEqual(
            [...pv.allowedValues].sort(),
            [
              'bu_a::div_1::center_1::dept_1',
              'bu_a::div_1::center_1::dept_1::sq_1',
              'bu_a::div_1::center_1::dept_1::sq_1::pod_1',
            ].sort(),
          );
        }
      }
    }
  });

  test('3. Tier-1 PBT-3 (seed 0x63000003, N=220): zero-visible-variable-values hides page automatically, expands wildcard, cascades derived detail, preserves pure zero-var table pages', () => {
    const rng = createRng(0x63000003);
    const catalog = buildV3Catalog();
    const orgStore = buildDepth6OrgStore();
    const baseCfg = createDefaultPermissionsConfig(catalog);

    const normalUser = makeIdentity({ userId: 'u_d4', departmentId: 'dept_d4' });
    const noDeptUser = makeIdentity({ userId: 'u_no_dept', departmentId: '', ancestorDeptIds: [] });

    for (let trial = 0; trial < 220; trial += 1) {
      const useWildcard = rng() < 0.3;
      const user = rng() < 0.4 ? noDeptUser : normalUser;

      const makeOrgVar = (): PageVariableRuleV2 => {
        const choice = Math.floor(rng() * 3);
        if (choice === 0) return { mode: 'manual', allowUnfilteredAll: false, manualValues: [] };
        if (choice === 1) return { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_a'] };
        return { mode: 'dynamic', allowUnfilteredAll: false, orgTreeMode: 'self_and_descendants' };
      };
      const makeRegionVar = (): PageVariableRuleV2 =>
        rng() < 0.5
          ? { mode: 'manual', allowUnfilteredAll: false, manualValues: [] }
          : { mode: 'manual', allowUnfilteredAll: false, manualValues: ['east'] };
      const makeOwnerVar = (): PageVariableRuleV2 =>
        rng() < 0.5
          ? { mode: 'manual', allowUnfilteredAll: false, manualValues: [] }
          : { mode: 'dynamic', allowUnfilteredAll: false, dynamicBinding: 'user.self' };

      const pageConfigs: Record<string, PageAccessConfigV2> = {};
      if (useWildcard) {
        pageConfigs['*'] = {
          variables: {
            org_dept: makeOrgVar(),
            region: makeRegionVar(),
            owner_user: makeOwnerVar(),
          },
        };
      } else {
        if (rng() < 0.8) {
          pageConfigs.overview = {
            variables: { org_dept: makeOrgVar(), region: makeRegionVar() },
          };
        }
        if (rng() < 0.8) {
          pageConfigs.projects = {
            variables: { org_dept: makeOrgVar(), owner_user: makeOwnerVar() },
          };
        }
        if (rng() < 0.8) {
          pageConfigs.analytics = {
            variables: { org_dept: makeOrgVar() },
          };
        }
        if (rng() < 0.8) {
          pageConfigs['raw-data-table'] = {};
        }
      }

      const rule: PermissionRuleV2 = {
        id: `r_vis_${trial}`,
        name: 'Visibility Rule',
        enabled: true,
        scope: {
          combinator: 'and',
          conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
        },
        pageConfigs,
        dataSourcePolicies: {},
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:00.000Z',
      };

      const config: PermissionsPolicyConfig = { ...baseCfg, rules: [rule] };
      const sim = resolveEffectivePermissionsWithAttribution({
        identity: user,
        config,
        catalog,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: trial + 1,
      });
      const eff = resolveEffectivePermissions({
        identity: user,
        config,
        catalog,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: trial + 1,
        permHash: `ph-pbt3-${trial}`,
      });

      assert.deepEqual(eff.allowedPages, sim.allowedPages);
      assert.deepEqual(eff.hiddenPages, sim.hiddenPages);
      assert.equal(eff.defaultLandingRoute, 'overview');
      assert.equal(sim.defaultLandingRoute, 'overview');
      assertFrozenClientWireCompatibility(eff);

      const isOrgEmpty = (vr: PageVariableRuleV2 | undefined): boolean => {
        if (!vr || vr.mode === 'all') return false;
        if (vr.mode === 'manual') return (vr.manualValues ?? []).length === 0;
        return user.userId === 'u_no_dept';
      };
      const isOwnerEmpty = (vr: PageVariableRuleV2 | undefined): boolean => {
        if (!vr || vr.mode === 'all') return false;
        if (vr.mode === 'manual') return (vr.manualValues ?? []).length === 0;
        return false;
      };

      const hiddenSet = new Set((eff.hiddenPages ?? []).map((h) => h.pageId));
      const allowedSet = new Set(eff.allowedPages);
      const isStar = eff.allowedPages.includes('*');

      if (useWildcard || Object.hasOwn(pageConfigs, 'raw-data-table')) {
        assert.equal(hiddenSet.has('raw-data-table'), false);
        assert.ok(isStar || allowedSet.has('raw-data-table'));
      }

      const overviewCfg = useWildcard ? pageConfigs['*'] : pageConfigs.overview;
      if (overviewCfg) {
        const overviewEmpty = isOrgEmpty(overviewCfg.variables?.org_dept);
        assert.equal(hiddenSet.has('overview'), overviewEmpty, `overview hidden mismatch trial=${trial}`);
        assert.equal(isStar || allowedSet.has('overview'), !overviewEmpty);
      }

      const projectsCfg = useWildcard ? pageConfigs['*'] : pageConfigs.projects;
      if (projectsCfg) {
        const projectsEmpty =
          isOrgEmpty(projectsCfg.variables?.org_dept) ||
          isOwnerEmpty(projectsCfg.variables?.owner_user);
        assert.equal(hiddenSet.has('projects'), projectsEmpty, `projects hidden mismatch trial=${trial}`);
        assert.equal(isStar || allowedSet.has('projects'), !projectsEmpty);
        if (projectsEmpty) {
          assert.equal(
            allowedSet.has('project-detail'),
            false,
            `Derived project-detail must not survive when parent projects is hidden (trial=${trial})`,
          );
        } else {
          assert.ok(isStar || allowedSet.has('project-detail'));
        }
      }

      if (useWildcard && hiddenSet.size > 0) {
        assert.equal(isStar, false, `Wildcard '*' must expand when pages are hidden (trial=${trial})`);
      }
    }
  });

  test('4. Tier-1 PBT-4 (seed 0x63000004, N=220): lossless idempotent v1/v2->v3 migration vs independent V1/V2 row oracle (incl. legacy in/not_in org subtree) and File/Memory/Postgres persistence round-trips', async () => {
    const rng = createRng(0x63000004);
    const catalog = buildV3Catalog();
    const orgStore = buildDepth6OrgStore();
    const tree = buildArbitraryOrgTree({ orgStore, catalog });
    const orgMatcher = createRuntimeOrgTreeMatcher(tree);
    const deptKeys = catalog.departmentOptions.map((d) => d.key);

    const oracleDatasetRows: ReadonlyArray<Record<string, string>> = [
      { id: 'r1', dept_key: 'bu_a', owner_id: 'u_d4', region: 'east', status: 'open' },
      { id: 'r2', dept_key: 'bu_a::div_1', owner_id: 'u_other', region: 'east', status: 'closed' },
      { id: 'r3', dept_key: 'bu_a::div_1::center_1', owner_id: 'u_dual', region: 'west', status: 'open' },
      { id: 'r4', dept_key: 'bu_a::div_1::center_1::dept_1', owner_id: 'u_d4', region: 'north', status: 'open' },
      { id: 'r5', dept_key: 'bu_a::div_1::center_1::dept_1::sq_1', owner_id: 'u_dual', region: 'east', status: 'pending' },
      { id: 'r6', dept_key: 'bu_a::div_1::center_1::dept_1::sq_1::pod_1', owner_id: 'u_other', region: 'west', status: 'open' },
      { id: 'r7', dept_key: 'bu_b', owner_id: 'u_other', region: 'east', status: 'open' },
      { id: 'r8', dept_key: 'bu_b::dept_1', owner_id: 'u_dual', region: 'west', status: 'closed' },
    ];

    const randomLegacyDsRule = (): DataSourceLegacyRule => {
      const m = pick(rng, ['denied', 'all', 'org_bound', 'manual', 'expression'] as const);
      if (m === 'denied' || m === 'all') return { mode: m };
      if (m === 'org_bound') {
        return { mode: 'org_bound', orgBindingMode: pick(rng, ['l1', 'l2', 'self_and_descendants'] as const) };
      }
      if (m === 'manual') {
        return { mode: 'manual', manualValues: pickSubset(rng, deptKeys, 0.35) };
      }
      const opChoice = pick(rng, [
        'equals_user_l1',
        'equals_user_l2',
        'org_subtree_of',
        'legacy_org_in',
        'legacy_org_not_in',
        'legacy_org_eq',
        'legacy_org_neq',
        'eq_user',
        'in_region',
      ] as const);
      if (opChoice === 'equals_user_l1' || opChoice === 'equals_user_l2') {
        return {
          mode: 'expression',
          expression: { combinator: 'all', conditions: [{ field: 'dept_key', operator: opChoice }] },
        };
      }
      if (opChoice === 'org_subtree_of') {
        return {
          mode: 'expression',
          expression: {
            combinator: 'all',
            conditions: [
              {
                field: 'dept_key',
                operator: 'org_subtree_of',
                valueSource: { kind: 'user_attribute', attribute: 'user.orgSubtree' },
              },
            ],
          },
        };
      }
      if (
        opChoice === 'legacy_org_in' ||
        opChoice === 'legacy_org_not_in' ||
        opChoice === 'legacy_org_eq' ||
        opChoice === 'legacy_org_neq'
      ) {
        const opMap = {
          legacy_org_in: 'in',
          legacy_org_not_in: 'not_in',
          legacy_org_eq: 'eq',
          legacy_org_neq: 'neq',
        } as const;
        return {
          mode: 'expression',
          expression: {
            combinator: 'all',
            conditions: [
              {
                field: 'dept_key',
                operator: opMap[opChoice],
                valueSource: { kind: 'literal', values: pickNonEmptySubset(rng, deptKeys, 0.3) },
              },
            ],
          },
        };
      }
      if (opChoice === 'eq_user') {
        return {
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
        };
      }
      return {
        mode: 'expression',
        expression: {
          combinator: 'any',
          conditions: [
            { field: 'region', operator: 'in', valueSource: { kind: 'literal', values: ['east', 'west'] } },
          ],
        },
      };
    };

    const evalLegacyDsRuleOracle = (
      legacyRule: DataSourceLegacyRule,
      identity: AuthUserIdentity,
    ): Set<string> => {
      const graph = buildUserOrgGraph(identity, orgStore);
      const userSelf = resolveArbitraryDepthOrgNodes({
        identity,
        graph,
        tree,
        catalog,
        mode: 'exact',
      }).matchedKeys;

      if (legacyRule.mode === 'denied') return new Set();
      if (legacyRule.mode === 'all') return new Set(oracleDatasetRows.map((r) => r.id!));
      if (legacyRule.mode === 'org_bound') {
        const mode: OrgTreeMatchMode =
          legacyRule.orgBindingMode === 'l1'
            ? 'ancestors_self_and_descendants'
            : 'self_and_descendants';
        return new Set(
          oracleDatasetRows
            .filter((row) => orgMatcher([row.dept_key!], userSelf, 'org_subtree_of', mode))
            .map((r) => r.id!),
        );
      }
      if (legacyRule.mode === 'manual') {
        const vals = legacyRule.manualValues ?? [];
        if (vals.length === 0) return new Set();
        return new Set(
          oracleDatasetRows
            .filter((row) => orgMatcher([row.dept_key!], vals, 'org_subtree_of', 'self_and_descendants'))
            .map((r) => r.id!),
        );
      }
      const expr = legacyRule.expression;
      if (!expr || expr.conditions.length === 0) return new Set();
      return new Set(
        oracleDatasetRows
          .filter((row) => {
            const evalCond = (cond: (typeof expr.conditions)[number]): boolean => {
              if (cond.operator === 'equals_user_l1') {
                return orgMatcher([row[cond.field]!], userSelf, 'org_subtree_of', 'ancestors_self_and_descendants');
              }
              if (cond.operator === 'equals_user_l2') {
                return orgMatcher([row[cond.field]!], userSelf, 'org_subtree_of', 'self_and_descendants');
              }
              if (cond.operator === 'org_subtree_of') {
                return orgMatcher([row[cond.field]!], userSelf, 'org_subtree_of', 'self_and_descendants');
              }
              if (cond.field === 'dept_key') {
                const vals = cond.valueSource?.kind === 'literal' ? cond.valueSource.values : [];
                if (vals.length === 0) return false;
                const pos = orgMatcher([row.dept_key!], vals, 'org_subtree_of', 'self_and_descendants');
                return cond.operator === 'neq' || cond.operator === 'not_in' ? !pos : pos;
              }
              if (cond.field === 'owner_id') {
                return row.owner_id === identity.userId;
              }
              if (cond.field === 'region') {
                const vals = cond.valueSource?.kind === 'literal' ? cond.valueSource.values : [];
                return vals.includes(row.region!);
              }
              return false;
            };
            return expr.combinator === 'any'
              ? expr.conditions.some(evalCond)
              : expr.conditions.every(evalCond);
          })
          .map((r) => r.id!),
      );
    };

    const randomLegacyPageRule = (): PagePolicyRule => {
      const mode = pick(rng, ['all', 'org_bound', 'manual'] as const);
      return {
        allowedPages: pickNonEmptySubset(rng, ['overview', 'projects', 'raw-data-table', 'activities'], 0.5),
        variables: {
          mode,
          allowUnfilteredAll: rng() < 0.5,
          manualValues: mode === 'manual' ? pickSubset(rng, deptKeys, 0.3) : [],
          ...(mode === 'org_bound'
            ? { orgBindingMode: pick(rng, ['l1', 'l2', 'self_and_descendants'] as const) }
            : {}),
        },
      };
    };

    const dir = mkdtempSync(join(tmpdir(), 'cbi63-pbt4-stores-'));
    try {
      const filePath = join(dir, 'cp-v3.json');
      const fileStore = new FileControlPlaneStore({ filePath });
      const memStore = new InMemoryControlPlaneStore();
      const pgStore = new PostgresControlPlaneStore(createMockPgPool());

      for (let trial = 0; trial < 220; trial += 1) {
        const isV2Input = trial % 2 === 1;
        const roles: PermissionRoleDefinition[] = [
          BUILTIN_DEFAULT_ROLE,
          {
            id: 'r_sales',
            name: 'Sales',
            ...(rng() < 0.5 ? { description: 'Legacy role desc' } : {}),
            createdAt: '2026-12-15T00:00:00.000Z',
            updatedAt: '2026-12-15T00:00:00.000Z',
          },
        ];

        const rawOrdersLegacy = randomLegacyDsRule();
        const rawInvoicesLegacy = randomLegacyDsRule();
        const dsRoleRules: Record<string, Partial<DataSourcePolicySet>> = {
          r_sales: { orders: rawOrdersLegacy, invoices: rawInvoicesLegacy },
        };

        const rawConfig: PermissionsPolicyConfig = isV2Input
          ? {
              schemaVersion: 2,
              updatedAt: '2026-12-15T00:00:00.000Z',
              updatedBy: 'u_admin',
              revision: trial + 1,
              roles,
              userRoleAssignments: { u_d4: ['r_sales'] },
              loginAllowlist: { mode: 'allowlist', allowedUserIds: ['u_d4'], allowedEmails: [], allowedDeptIds: [] },
              pagePolicies: {
                defaultPolicy: { allowedPages: [], variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] } },
              },
              dataSourcePolicies: { defaultRules: { orders: { mode: 'denied' }, invoices: { mode: 'denied' } } },
              rules: [
                {
                  id: `r_v2_${trial}`,
                  name: 'V2 Rule',
                  description: rng() < 0.5 ? '' : 'Keep me',
                  enabled: true,
                  scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['r_sales'] }] },
                  pageConfigs: {
                    activities: {},
                    'raw-data-table': {
                      variables: { org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_a'] } },
                    },
                    overview: {
                      variables: {
                        org_dept: {
                          mode: 'dynamic',
                          allowUnfilteredAll: true,
                          dynamicBinding: pick(rng, ['user.l1Dept', 'user.l2Dept', 'user.orgSubtree'] as const),
                        },
                      },
                    },
                  },
                  dataSourcePolicies: {
                    orders: rawOrdersLegacy,
                    invoices: rawInvoicesLegacy,
                  },
                  createdAt: '2026-12-15T00:00:00.000Z',
                  updatedAt: '2026-12-15T00:00:00.000Z',
                },
              ],
            }
          : {
              schemaVersion: 1,
              updatedAt: '2026-12-15T00:00:00.000Z',
              updatedBy: 'u_admin',
              revision: trial + 1,
              roles,
              userRoleAssignments: { u_d4: ['r_sales'] },
              loginAllowlist: { mode: 'allowlist', allowedUserIds: ['u_d4'], allowedEmails: [], allowedDeptIds: [] },
              pagePolicies: {
                defaultPolicy: randomLegacyPageRule(),
                roleRules: { r_sales: randomLegacyPageRule() },
                deptRules: {},
                userOverrides: {},
              },
              dataSourcePolicies: {
                defaultRules: { orders: randomLegacyDsRule(), invoices: randomLegacyDsRule() },
                roleRules: dsRoleRules,
                deptRules: {},
                userOverrides: {},
              },
            };

        const v3Once = migratePermissionsConfigToV3(rawConfig, catalog);
        const v3Twice = migratePermissionsConfigToV3(v3Once, catalog);
        assert.equal(v3Once.schemaVersion, 3);
        assert.deepEqual(v3Twice, v3Once, `PBT-4 migration not idempotent at trial=${trial}`);

        for (const rule of v3Once.rules ?? []) {
          assert.equal(Object.hasOwn(rule.pageConfigs, 'activities'), false, 'Non-catalog activities must be stripped');
          if (Object.hasOwn(rule.pageConfigs, 'raw-data-table')) {
            assert.equal(
              rule.pageConfigs['raw-data-table']?.variables,
              undefined,
              'Zero-variable page must strip variables on V3 migration',
            );
          }
          for (const pageCfg of Object.values(rule.pageConfigs)) {
            const orgVar = pageCfg.variables?.org_dept;
            if (orgVar?.mode === 'dynamic') {
              assert.equal(orgVar.allowUnfilteredAll, false);
              assert.ok(
                orgVar.orgTreeMode === 'self_and_descendants' ||
                  orgVar.orgTreeMode === 'ancestors_self_and_descendants',
              );
            }
          }
          for (const dsRule of Object.values(rule.dataSourcePolicies)) {
            if (dsRule) {
              assert.equal(isDataSourcePolicyV3(dsRule), true, 'All migrated DS rules must be canonical V3');
            }
          }
        }

        const identity = makeIdentity({ userId: 'u_d4', departmentId: 'dept_d4' });
        const fromV3 = resolveEffectivePermissions({
          identity,
          config: v3Once,
          catalog,
          orgStore,
          isAdmin: false,
          isGuest: false,
          policyRevision: trial + 1,
          permHash: 'ph-v3',
        });
        assertFrozenClientWireCompatibility(fromV3);

        const expectedRows = evalLegacyDsRuleOracle(rawOrdersLegacy, identity);
        const evalV3Rows = (stripWire: boolean): Set<string> => {
          const ds = fromV3.dataSources.orders;
          if (!ds || !ds.allowed) return new Set();
          if (ds.mode === 'all') return new Set(oracleDatasetRows.map((r) => r.id!));
          const clauses = stripWire
            ? stripExpressionsLikeFrozenClient(ds.expressions)
            : (ds.expressions ?? []);
          return new Set(
            oracleDatasetRows
              .filter((row) => evaluateResolvedDataSourceExpressions(clauses, (f) => row[f], orgMatcher))
              .map((r) => r.id!),
          );
        };
        assert.deepEqual(
          [...evalV3Rows(false)].sort(),
          [...expectedRows].sort(),
          `PBT-4 independent V1/V2 oracle != V3 migrated rows at trial=${trial} rule=${JSON.stringify(rawOrdersLegacy)}`,
        );
        assert.deepEqual(
          [...evalV3Rows(true)].sort(),
          [...expectedRows].sort(),
          `PBT-4 wire-stripped V3 rows != independent V1/V2 oracle at trial=${trial} rule=${JSON.stringify(rawOrdersLegacy)}`,
        );

        if (trial < 25) {
          const domainKey = `v3_dom_${trial}`;
          const [fSaved, mSaved, pSaved] = await Promise.all([
            fileStore.savePermissionsConfig(domainKey, v3Once, 'u_admin', 'pbt4'),
            memStore.savePermissionsConfig(domainKey, v3Once, 'u_admin', 'pbt4'),
            pgStore.savePermissionsConfig(domainKey, v3Once, 'u_admin', 'pbt4'),
          ]);
          assert.equal(fSaved.config.schemaVersion, 3);
          assert.equal(mSaved.config.schemaVersion, 3);
          assert.equal(pSaved.config.schemaVersion, 3);

          const fileReloaded = await new FileControlPlaneStore({ filePath }).getPermissionsConfig(domainKey);
          const memReloaded = await memStore.getPermissionsConfig(domainKey);
          const pgReloaded = await pgStore.getPermissionsConfig(domainKey);

          assert.deepEqual(fileReloaded, fSaved.config, `FileStore round-trip mismatch trial=${trial}`);
          assert.deepEqual(memReloaded, mSaved.config, `MemoryStore round-trip mismatch trial=${trial}`);
          assert.deepEqual(pgReloaded, pSaved.config, `PostgresStore round-trip mismatch trial=${trial}`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('5. Tier-1 PBT-5 (seed 0x63000005, N=220): multi-rule union monotonicity across pages, variables, CRUD actions, negated org modes, nested AND-of-OR groups, and wire-strip parity', () => {
    const rng = createRng(0x63000005);
    const catalog = buildV3Catalog();
    const orgStore = buildDepth6OrgStore();
    const baseCfg = createDefaultPermissionsConfig(catalog);
    const allActions: readonly DataSourceAction[] = ['read', 'create', 'update', 'delete'];
    const deptKeys = catalog.departmentOptions.map((d) => d.key);

    const datasetRows: ReadonlyArray<Record<string, string>> = [
      { id: 'r1', dept_key: 'bu_a', owner_id: 'u_d4', region: 'east', status: 'open' },
      { id: 'r2', dept_key: 'bu_a::div_1', owner_id: 'u_other', region: 'east', status: 'closed' },
      { id: 'r3', dept_key: 'bu_a::div_1::center_1', owner_id: 'u_dual', region: 'west', status: 'open' },
      { id: 'r4', dept_key: 'bu_a::div_1::center_1::dept_1', owner_id: 'u_d4', region: 'north', status: 'open' },
      { id: 'r5', dept_key: 'bu_a::div_1::center_1::dept_1::sq_1', owner_id: 'u_dual', region: 'east', status: 'pending' },
      { id: 'r6', dept_key: 'bu_a::div_1::center_1::dept_1::sq_1::pod_1', owner_id: 'u_other', region: 'west', status: 'open' },
      { id: 'r7', dept_key: 'bu_b', owner_id: 'u_other', region: 'east', status: 'open' },
      { id: 'r8', dept_key: 'bu_b::dept_1', owner_id: 'u_dual', region: 'west', status: 'closed' },
    ];

    const randomAtomicOrgOrUserCond = (): DataSourceConditionGroupV3['conditions'][number] => {
      const mode = pick(rng, ORG_TREE_MATCH_MODES);
      const choice = Math.floor(rng() * 5);
      if (choice === 0) {
        return {
          field: 'dept_key',
          operator: 'org_matches_user',
          orgTreeMode: mode,
          valueSource: { kind: 'current_user_org', orgTreeMode: mode },
        };
      }
      if (choice === 1) {
        return {
          field: 'dept_key',
          operator: pick(rng, ['neq', 'not_in'] as const),
          orgTreeMode: mode,
          valueSource: { kind: 'current_user_org', orgTreeMode: mode },
        };
      }
      if (choice === 2) {
        return {
          field: 'dept_key',
          operator: pick(rng, ['neq', 'not_in'] as const),
          orgTreeMode: mode,
          valueSource: { kind: 'literal', values: pickNonEmptySubset(rng, deptKeys, 0.25), orgTreeMode: mode },
        };
      }
      if (choice === 3) {
        const op = pick(rng, [
          'in',
          'org_exact',
          'org_self_and_descendants',
          'org_self_and_ancestors',
          'org_ancestors_self_and_descendants',
        ] as const);
        return {
          field: 'dept_key',
          operator: op,
          ...(op === 'in' ? { orgTreeMode: mode } : {}),
          valueSource: {
            kind: 'literal',
            values: pickNonEmptySubset(rng, deptKeys, 0.25),
            ...(op === 'in' ? { orgTreeMode: mode } : {}),
          },
        };
      }
      return {
        field: 'owner_id',
        operator: 'is_current_user',
        valueSource: { kind: 'current_user' },
      };
    };

    const randomV3DsPolicy = (): DataSourcePolicyV3 => {
      if (rng() < 0.15) {
        return { enabled: false, actions: [], recordScope: { kind: 'all' } };
      }
      const actions = pickNonEmptySubset(rng, allActions, 0.5);
      const scopeKind = pick(rng, ['all', 'related_to_me', 'conditions', 'conditions'] as const);
      if (scopeKind === 'all') {
        return { enabled: true, actions, recordScope: { kind: 'all' } };
      }
      if (scopeKind === 'related_to_me') {
        const targets: Array<
          | { readonly kind: 'user_field'; readonly field: string }
          | { readonly kind: 'org_field'; readonly field: string; readonly orgTreeMode: OrgTreeMatchMode }
        > = [];
        if (rng() < 0.5) {
          targets.push({ kind: 'user_field', field: 'owner_id' });
        }
        if (targets.length === 0 || rng() < 0.7) {
          targets.push({
            kind: 'org_field',
            field: 'dept_key',
            orgTreeMode: pick(rng, ORG_TREE_MATCH_MODES),
          });
        }
        return { enabled: true, actions, recordScope: { kind: 'related_to_me', targets } };
      }
      const topComb = pick(rng, ['and', 'or'] as const);
      const conditionGroup: DataSourceConditionGroupV3 = {
        combinator: topComb,
        conditions: [randomAtomicOrgOrUserCond()],
        ...(rng() < 0.75
          ? {
              groups: [
                {
                  combinator: topComb === 'and' ? ('or' as const) : ('and' as const),
                  conditions: [
                    randomAtomicOrgOrUserCond(),
                    {
                      field: 'region',
                      operator: 'in' as const,
                      valueSource: { kind: 'literal' as const, values: pickNonEmptySubset(rng, ['east', 'west', 'north'], 0.5) },
                    },
                  ],
                },
                ...(rng() < 0.5
                  ? [
                      {
                        combinator: 'or' as const,
                        conditions: [
                          {
                            field: 'status',
                            operator: 'eq' as const,
                            valueSource: { kind: 'literal' as const, values: [pick(rng, ['open', 'closed', 'pending'])] },
                          },
                          {
                            field: 'region',
                            operator: 'neq' as const,
                            valueSource: { kind: 'literal' as const, values: [pick(rng, ['east', 'west', 'north'])] },
                          },
                        ],
                      },
                    ]
                  : []),
              ],
            }
          : {}),
      };
      return { enabled: true, actions, recordScope: { kind: 'conditions', conditionGroup } };
    };

    const randomV3Rule = (id: string): PermissionRuleV2 => {
      const pageConfigs: Record<string, PageAccessConfigV2> = {};
      for (const pid of ['overview', 'projects', 'analytics', 'raw-data-table'] as const) {
        if (rng() < 0.55) {
          if (pid === 'raw-data-table') {
            pageConfigs[pid] = {};
          } else {
            const varChoice = Math.floor(rng() * 4);
            const orgVar: PageVariableRuleV2 =
              varChoice === 0
                ? { mode: 'all', allowUnfilteredAll: true }
                : varChoice === 1
                  ? { mode: 'dynamic', allowUnfilteredAll: false, orgTreeMode: pick(rng, PAGE_ORG_DYNAMIC_MODES) }
                  : varChoice === 2
                    ? { mode: 'manual', allowUnfilteredAll: false, manualValues: [] }
                    : { mode: 'manual', allowUnfilteredAll: false, manualValues: pickNonEmptySubset(rng, deptKeys, 0.3) };
            pageConfigs[pid] = { variables: { org_dept: orgVar } };
          }
        }
      }
      return {
        id,
        name: id,
        enabled: true,
        scope: {
          combinator: 'and',
          conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }],
        },
        pageConfigs,
        dataSourcePolicies: {
          orders: randomV3DsPolicy(),
        },
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:00.000Z',
      };
    };

    const orgMatcher = createRuntimeOrgTreeMatcher(buildArbitraryOrgTree({ orgStore, catalog }));
    const matchedRowsFor = (
      eff: EffectivePermissionsResponse,
      stripForFrozenClient: boolean,
    ): Set<string> => {
      const ds = eff.dataSources.orders;
      if (!ds || !ds.allowed) return new Set();
      if (ds.mode === 'all') return new Set(datasetRows.map((r) => r.id!));
      const clauses = stripForFrozenClient
        ? stripExpressionsLikeFrozenClient(ds.expressions)
        : (ds.expressions ?? []);
      const out = new Set<string>();
      for (const row of datasetRows) {
        if (evaluateResolvedDataSourceExpressions(clauses, (f) => row[f], orgMatcher)) {
          out.add(row.id!);
        }
      }
      return out;
    };

    const testIdentities = [
      makeIdentity({ userId: 'u_d4', departmentId: 'dept_d4' }),
      makeIdentity({ userId: 'u_dual', departmentId: 'dept_d5' }),
    ];

    for (let trial = 0; trial < 220; trial += 1) {
      const rulesA = [randomV3Rule(`ra_${trial}_1`), randomV3Rule(`ra_${trial}_2`)];
      const rulesB = [...rulesA, randomV3Rule(`rb_${trial}_3`)];
      const identity = pick(rng, testIdentities);

      const effA = resolveEffectivePermissions({
        identity,
        config: { ...baseCfg, rules: rulesA },
        catalog,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: trial * 2 + 1,
        permHash: `ph-a-${trial}`,
      });
      const effB = resolveEffectivePermissions({
        identity,
        config: { ...baseCfg, rules: rulesB },
        catalog,
        orgStore,
        isAdmin: false,
        isGuest: false,
        policyRevision: trial * 2 + 2,
        permHash: `ph-b-${trial}`,
      });

      assertFrozenClientWireCompatibility(effA);
      assertFrozenClientWireCompatibility(effB);

      if (!effB.allowedPages.includes('*')) {
        for (const p of effA.allowedPages) {
          assert.ok(
            p !== '*' && effB.allowedPages.includes(p),
            `PBT-5 page monotonicity violated at trial=${trial} page=${p}`,
          );
        }
      }

      for (const p of effA.allowedPages) {
        if (p === '*' || p === 'raw-data-table') continue;
        const varA = effA.pageVariables?.[p]?.org_dept;
        const varB = effB.pageVariables?.[p]?.org_dept;
        if (!varA || !varB) continue;
        if (varB.mode !== 'all') {
          assert.notEqual(varA.mode, 'all', `PBT-5 var all downgraded at trial=${trial}`);
          const setB = new Set(varB.allowedValues);
          for (const val of varA.allowedValues) {
            const covered =
              setB.has(val) ||
              orgMatcher([val], varB.allowedValues, 'org_subtree_of', 'self_and_descendants');
            assert.ok(covered, `PBT-5 var monotonicity violated trial=${trial} page=${p} val=${val}`);
          }
        }
      }

      const actionsA = effA.dataSources.orders?.actions ?? [];
      const actionsB = new Set(effB.dataSources.orders?.actions ?? []);
      for (const act of actionsA) {
        assert.ok(actionsB.has(act), `PBT-5 actions monotonicity violated trial=${trial} action=${act}`);
      }

      const rowsA = matchedRowsFor(effA, false);
      const rowsB = matchedRowsFor(effB, false);
      for (const rowId of rowsA) {
        assert.ok(rowsB.has(rowId), `PBT-5 row monotonicity violated trial=${trial} row=${rowId}`);
      }

      const strippedA = matchedRowsFor(effA, true);
      const strippedB = matchedRowsFor(effB, true);
      assert.deepEqual([...strippedA].sort(), [...rowsA].sort(), `PBT-5 frozen strip parity A trial=${trial}`);
      assert.deepEqual([...strippedB].sort(), [...rowsB].sort(), `PBT-5 frozen strip parity B trial=${trial}`);
    }
  });

  test('6. HTTP integration via createPlatformServer: optional description, canonical DataSourcePolicyV3 CRUD, fail-closed validation, hiddenPages/defaultLandingRoute, and expression hash sensitivity', async () => {
    const catalog = buildV3Catalog();
    const orgStore = buildDepth6OrgStore();
    const controlPlaneStore = new InMemoryControlPlaneStore();
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi63-http-v3-'));

    try {
      mkdirSync(join(lakeRoot, 'v1', 'ads'), { recursive: true });
      const ordersPayload = JSON.stringify([
        { id: 'o1', dept_key: 'bu_a', owner_id: 'u_d4', region: 'east', status: 'open' },
      ]);
      writeFileSync(join(lakeRoot, 'v1', 'ads', 'orders_summary.json'), ordersPayload, 'utf8');
      const ordersSha = createHash('sha256').update(ordersPayload, 'utf8').digest('hex');
      writeFileSync(
        join(lakeRoot, 'v1', 'manifest.json'),
        JSON.stringify({
          version: 'v1',
          createdAt: '2026-12-15T00:00:00.000Z',
          slices: {
            orders_summary: {
              path: 'ads/orders_summary.json',
              sha256: ordersSha,
              bytes: Buffer.byteLength(ordersPayload),
              rows: 1,
            },
          },
        }),
        'utf8',
      );
      writeFileSync(join(lakeRoot, 'ACTIVE_VERSION'), 'v1', 'utf8');

      const whitelists: ColumnWhitelist = {
        order_row: {
          id: { col: 'id', duckdbType: 'VARCHAR' },
          dept_key: { col: 'dept_key', duckdbType: 'VARCHAR' },
          owner_id: { col: 'owner_id', duckdbType: 'VARCHAR' },
          region: { col: 'region', duckdbType: 'VARCHAR' },
        },
      };
      const domainExtension: ApiDomainExtension = {
        domainId: 'v3-http-test',
        slices: [
          {
            name: 'orders_summary',
            lakeArtifact: 'ads/orders_summary.json',
            wave: 1,
            cerbosResource: 'bi_dashboard',
            cerbosAction: 'view_summary',
            targetKind: 'order_row',
            orderBy: ['id'],
          },
        ],
        columnWhitelists: whitelists,
        permissionsCatalog: catalog,
        drilldownConfig: {
          lakeGlob: 'ads/*.json',
          searchDocColumn: '_search_doc',
          defaultOrderBy: 'id',
        },
        mcpTools: [],
      };

      const server = createPlatformServer({
        domainExtension,
        lakeRoot,
        controlPlane: { store: controlPlaneStore },
        orgSync: { store: orgStore },
        auth: {
          config: resolveAuthConfigFromEnv({
            AUTH_PROVIDER: 'mock',
            AUTH_SESSION_SECRET: TEST_SECRET,
            AUTH_JWT_SECRET: TEST_SECRET,
            AUTH_EDGE_SIGNING_SECRET: TEST_SECRET,
            AUTH_ALLOWED_ORIGINS: ORIGIN,
            AUTH_COOKIE_SECURE: 'false',
            BI_ADMIN_USER_IDS: 'usr_synth_admin',
          }),
        },
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const adminLogin = await httpCall(baseUrl, '/api/auth/mock/login', {
          method: 'POST',
          headers: { origin: ORIGIN },
          body: { personaId: 'synth-admin' },
        });
        assert.equal(adminLogin.status, 200);
        const adminCookie = extractCookiePair(adminLogin.headers, 'bi_sid');

        const roleNoDesc = await httpCall(baseUrl, '/api/admin/permissions/roles', {
          method: 'POST',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: { id: 'role_ops_v3', name: 'Ops V3' },
        });
        assert.equal(roleNoDesc.status, 201, roleNoDesc.text);
        const roleNoDescBody = JSON.parse(roleNoDesc.text) as AdminPermissionsRoleMutationResponse;
        assert.equal(roleNoDescBody.config.schemaVersion, 3);
        assert.equal(roleNoDescBody.role?.description, undefined);
        assert.equal('description' in (roleNoDescBody.role ?? {}), false);

        const roleAddDesc = await httpCall(baseUrl, '/api/admin/permissions/roles/role_ops_v3', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: { name: 'Ops V3', description: 'Historical note' },
        });
        assert.equal(roleAddDesc.status, 200);
        assert.equal(
          (JSON.parse(roleAddDesc.text) as AdminPermissionsRoleMutationResponse).role?.description,
          'Historical note',
        );

        const roleOmitDesc = await httpCall(baseUrl, '/api/admin/permissions/roles/role_ops_v3', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: { name: 'Ops V3 Renamed' },
        });
        assert.equal(roleOmitDesc.status, 200);
        assert.equal(
          (JSON.parse(roleOmitDesc.text) as AdminPermissionsRoleMutationResponse).role?.description,
          'Historical note',
        );

        const roleClearDesc = await httpCall(baseUrl, '/api/admin/permissions/roles/role_ops_v3', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: { name: 'Ops V3 Renamed', description: '' },
        });
        assert.equal(roleClearDesc.status, 200);
        const roleCleared = (JSON.parse(roleClearDesc.text) as AdminPermissionsRoleMutationResponse).role;
        assert.equal(roleCleared?.description, undefined);
        assert.equal('description' in (roleCleared ?? {}), false);

        const assignRes = await httpCall(baseUrl, '/api/admin/permissions/user-roles', {
          method: 'PUT',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: { userId: 'u_d4', roleIds: ['role_ops_v3'] },
        });
        assert.equal(assignRes.status, 200);

        const depth4Group: DataSourceConditionGroupV3 = {
          combinator: 'or',
          conditions: [
            { field: 'owner_id', operator: 'is_current_user', valueSource: { kind: 'current_user' } },
          ],
          groups: [
            {
              combinator: 'and',
              conditions: [
                {
                  field: 'dept_key',
                  operator: 'org_matches_user',
                  orgTreeMode: 'ancestors_self_and_descendants',
                  valueSource: { kind: 'current_user_org', orgTreeMode: 'ancestors_self_and_descendants' },
                },
              ],
              groups: [
                {
                  combinator: 'or',
                  conditions: [
                    { field: 'region', operator: 'eq', valueSource: { kind: 'literal', values: ['east'] } },
                  ],
                  groups: [
                    {
                      combinator: 'and',
                      conditions: [
                        { field: 'status', operator: 'contains', valueSource: { kind: 'literal', values: ['op'] } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        };

        const postV3Rule = await httpCall(baseUrl, '/api/admin/permissions/rules', {
          method: 'POST',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            id: 'rule_v3_full',
            name: 'V3 Full Rule',
            enabled: true,
            scope: {
              combinator: 'and',
              conditions: [{ dimension: 'role', operator: 'in', values: ['role_ops_v3'] }],
            },
            pageConfigs: {
              overview: {
                variables: {
                  org_dept: {
                    mode: 'dynamic',
                    orgTreeMode: 'ancestors_self_and_descendants',
                  },
                },
              },
              analytics: {
                variables: {
                  org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] },
                },
              },
              'raw-data-table': {},
            },
            dataSourcePolicies: {
              orders: {
                enabled: true,
                actions: ['read', 'create', 'update', 'delete'],
                recordScope: { kind: 'conditions', conditionGroup: depth4Group },
                actionRecordScopes: {
                  delete: {
                    kind: 'related_to_me',
                    targets: [{ kind: 'user_field', field: 'owner_id' }],
                  },
                },
                fieldPermissions: {
                  mode: 'custom',
                  readableFields: ['dept_key', 'owner_id', 'status'],
                  editableFields: ['status'],
                },
                viewPermissions: { mode: 'all', canManageViews: true },
              },
              invoices: {
                enabled: true,
                recordScope: {
                  kind: 'related_to_me',
                  matchBy: 'org_field',
                  field: 'dept_key',
                  orgTreeMode: 'self_and_ancestors',
                },
              },
            },
          },
        });
        assert.equal(postV3Rule.status, 201, postV3Rule.text);
        const postV3Body = JSON.parse(postV3Rule.text) as AdminPermissionsRuleMutationResponse;
        assert.equal(postV3Body.config.schemaVersion, 3);
        assert.equal(postV3Body.rule?.description, undefined);
        const savedInv = postV3Body.rule?.dataSourcePolicies.invoices;
        assert.ok(savedInv && isDataSourcePolicyV3(savedInv));
        assert.deepEqual(savedInv.actions, ['read']);
        assert.equal(savedInv.recordScope.kind, 'related_to_me');
        if (savedInv.recordScope.kind === 'related_to_me') {
          assert.deepEqual(savedInv.recordScope.targets, [
            { kind: 'org_field', field: 'dept_key', orgTreeMode: 'self_and_ancestors' },
          ]);
        }

        const simRes = await httpCall(baseUrl, '/api/admin/permissions/simulate?userId=u_d4', {
          headers: { cookie: adminCookie },
        });
        assert.equal(simRes.status, 200, simRes.text);
        const simBody = JSON.parse(simRes.text) as AdminPermissionsSimulateResponse;
        assert.equal(simBody.simulation.defaultLandingRoute, 'overview');
        assert.deepEqual(simBody.simulation.allowedPages, ['overview', 'raw-data-table']);
        assert.deepEqual(simBody.simulation.hiddenPages, [
          { pageId: 'analytics', reason: 'empty_variable_values', emptyVariableKeys: ['org_dept'] },
        ]);
        assert.equal(simBody.simulation.pageVariables?.overview?.org_dept?.allowUnfilteredAll, false);
        assert.equal(
          simBody.simulation.pageVariables?.overview?.org_dept?.orgTreeMode,
          'ancestors_self_and_descendants',
        );
        assert.equal(simBody.simulation.pageVariables?.overview?.org_dept?.orgBindingMode, undefined);
        assert.equal(simBody.simulation.dataSources.orders?.enabled, true);
        assert.deepEqual(simBody.simulation.dataSources.orders?.actions, [
          'read',
          'create',
          'update',
          'delete',
        ]);
        assert.equal(simBody.simulation.dataSources.orders?.recordScopeKind, 'conditions');
        assert.equal(simBody.simulation.dataSources.invoices?.enabled, true);
        assert.deepEqual(simBody.simulation.dataSources.invoices?.actions, ['read']);
        assert.equal(simBody.simulation.dataSources.invoices?.recordScopeKind, 'related_to_me');

        const adminEffRes = await httpCall(baseUrl, '/api/permissions/effective', {
          headers: { cookie: adminCookie },
        });
        assert.equal(adminEffRes.status, 200);
        const adminEff = JSON.parse(adminEffRes.text) as EffectivePermissionsResponse;
        assert.equal(adminEff.defaultLandingRoute, 'overview');
        assertFrozenClientWireCompatibility(adminEff);

        const baseValidRule = {
          name: 'Negative Probe',
          enabled: true,
          scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['role_ops_v3'] }] },
          pageConfigs: {},
          dataSourcePolicies: {},
        };

        const depth5Group: DataSourceConditionGroupV3 = {
          combinator: 'and',
          conditions: [],
          groups: [depth4Group],
        };
        const rejectDepth5 = await httpCall(baseUrl, '/api/admin/permissions/rules', {
          method: 'POST',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            ...baseValidRule,
            dataSourcePolicies: {
              orders: { enabled: true, actions: ['read'], recordScope: { kind: 'conditions', conditionGroup: depth5Group } },
            },
          },
        });
        assert.equal(rejectDepth5.status, 400);

        const rejectDnfCap = await httpCall(baseUrl, '/api/admin/permissions/rules', {
          method: 'POST',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            ...baseValidRule,
            dataSourcePolicies: {
              orders: {
                enabled: true,
                actions: ['read'],
                recordScope: {
                  kind: 'conditions',
                  conditionGroup: {
                    combinator: 'and',
                    conditions: [],
                    groups: Array.from({ length: 9 }, () => ({
                      combinator: 'or',
                      conditions: [
                        { field: 'status', operator: 'eq', valueSource: { kind: 'literal', values: ['open'] } },
                        { field: 'status', operator: 'eq', valueSource: { kind: 'literal', values: ['closed'] } },
                      ],
                    })),
                  },
                },
              },
            },
          },
        });
        assert.equal(rejectDnfCap.status, 400);

        const rejectBadAction = await httpCall(baseUrl, '/api/admin/permissions/rules', {
          method: 'POST',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            ...baseValidRule,
            dataSourcePolicies: {
              invoices: { enabled: true, actions: ['delete'], recordScope: { kind: 'all' } },
            },
          },
        });
        assert.equal(rejectBadAction.status, 400);

        for (const badOrgVar of [
          { mode: 'dynamic', orgBindingMode: 'l1' },
          { mode: 'dynamic', dynamicBinding: 'user.l2Dept' },
          { mode: 'dynamic', orgTreeMode: 'self_and_descendants', allowUnfilteredAll: true },
        ]) {
          const rejectOrg = await httpCall(baseUrl, '/api/admin/permissions/rules', {
            method: 'POST',
            headers: { cookie: adminCookie, origin: ORIGIN },
            body: {
              ...baseValidRule,
              pageConfigs: { overview: { variables: { org_dept: badOrgVar } } },
            },
          });
          assert.equal(rejectOrg.status, 400, `Expected 400 for ${JSON.stringify(badOrgVar)}`);
        }

        const rejectTableVar = await httpCall(baseUrl, '/api/admin/permissions/rules', {
          method: 'POST',
          headers: { cookie: adminCookie, origin: ORIGIN },
          body: {
            ...baseValidRule,
            pageConfigs: {
              'raw-data-table': {
                variables: { org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['bu_a'] } },
              },
            },
          },
        });
        assert.equal(rejectTableVar.status, 400);

        assert.equal(validateRoleCreateInput({ name: 'Clean Role' }, [BUILTIN_DEFAULT_ROLE]).ok, true);
        assert.equal(
          validateRoleCreateInput({ name: 'Bad Desc', description: 123 }, [BUILTIN_DEFAULT_ROLE]).ok,
          false,
        );
        assert.equal(
          validateRoleUpdateInput(
            { name: 'Updated', description: 456 },
            'r1',
            [BUILTIN_DEFAULT_ROLE, { id: 'r1', name: 'Old', createdAt: '', updatedAt: '' }],
          ).ok,
          false,
        );
        assert.equal(
          validatePermissionRuleInput(
            {
              name: 'No Desc Rule',
              scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }] },
              pageConfigs: { 'raw-data-table': {} },
              dataSourcePolicies: {},
            },
            { catalog, validRoleIds: new Set([DEFAULT_FALLBACK_ROLE_ID]) },
          ).ok,
          true,
        );

        const basePerm = {
          orders: {
            allowed: true,
            mode: 'expression' as const,
            allowedValues: ['bu_a'],
            enabled: true,
            actions: ['read'],
            recordScopeKind: 'conditions' as const,
            expressions: [
              {
                combinator: 'all' as const,
                conditions: [
                  {
                    field: 'dept_key',
                    operator: 'org_subtree_of' as const,
                    values: ['bu_a'],
                    fieldType: 'org_hierarchy' as const,
                    orgTreeMode: 'self_and_descendants' as const,
                  },
                ],
              },
            ],
          },
        };
        const hBase = computeDataSourceExpressionsHash(basePerm);
        const hDiffActions = computeDataSourceExpressionsHash({
          orders: { ...basePerm.orders, actions: ['read', 'update'] },
        });
        const hDiffMode = computeDataSourceExpressionsHash({
          orders: {
            ...basePerm.orders,
            expressions: [
              {
                combinator: 'all' as const,
                conditions: [
                  {
                    ...basePerm.orders.expressions[0]!.conditions[0]!,
                    orgTreeMode: 'self_and_ancestors' as const,
                  },
                ],
              },
            ],
          },
        });
        const hDiffScope = computeDataSourceExpressionsHash({
          orders: { ...basePerm.orders, recordScopeKind: 'related_to_me' as const },
        });
        assert.notEqual(hBase, hDiffActions);
        assert.notEqual(hBase, hDiffMode);
        assert.notEqual(hBase, hDiffScope);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('7. CR regressions: multi-org-field AND stays allowed, DNF clause cap > 256 fails closed, mixed dynamic ancestors_self_and_descendants + manual union expands cleanly, and legacy in/not_in vs native V3 exact parity', async () => {
    const baseCatalog = buildV3Catalog();
    const multiOrgCatalog: DomainPermissionsCatalog = {
      ...baseCatalog,
      dataSources: [
        ...baseCatalog.dataSources,
        {
          key: 'approvals',
          label: { zh: '审批单', en: 'Approvals' },
          description: { zh: '跨部门审批记录', en: 'Cross-org approval rows' },
          supportedActions: ['read'],
          fields: [
            {
              key: 'requester_org',
              label: { zh: '发起部门', en: 'Requester Org' },
              type: 'org_hierarchy',
              operators: ['org_self_and_descendants', 'in', 'not_in', 'eq', 'neq'],
              supportedOrgTreeModes: ['exact', 'self_and_descendants', 'self_and_ancestors', 'ancestors_self_and_descendants'],
            },
            {
              key: 'approver_org',
              label: { zh: '审批部门', en: 'Approver Org' },
              type: 'org_hierarchy',
              operators: ['org_self_and_descendants', 'in', 'not_in', 'eq', 'neq'],
              supportedOrgTreeModes: ['exact', 'self_and_descendants', 'self_and_ancestors', 'ancestors_self_and_descendants'],
            },
          ],
        },
      ],
    };

    const orgStore = buildDepth6OrgStore();
    const tree = buildArbitraryOrgTree({ orgStore, catalog: multiOrgCatalog });
    const orgMatcher = createRuntimeOrgTreeMatcher(tree);
    const identity = makeIdentity({ userId: 'u_d4', departmentId: 'dept_d4' });
    const baseCfg = createDefaultPermissionsConfig(multiOrgCatalog);

    const multiOrgRule: PermissionRuleV2 = {
      id: 'r_multi_org_and',
      name: 'Cross-Org Approval Rule',
      enabled: true,
      scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }] },
      pageConfigs: {},
      dataSourcePolicies: {
        approvals: {
          enabled: true,
          actions: ['read'],
          recordScope: {
            kind: 'conditions',
            conditionGroup: {
              combinator: 'and',
              conditions: [
                {
                  field: 'requester_org',
                  operator: 'org_self_and_descendants',
                  orgTreeMode: 'self_and_descendants',
                  valueSource: { kind: 'literal', values: ['bu_a'], orgTreeMode: 'self_and_descendants' },
                },
                {
                  field: 'approver_org',
                  operator: 'org_self_and_descendants',
                  orgTreeMode: 'self_and_descendants',
                  valueSource: { kind: 'literal', values: ['bu_b'], orgTreeMode: 'self_and_descendants' },
                },
              ],
            },
          },
        },
        orders: {
          enabled: true,
          actions: ['read'],
          recordScope: {
            kind: 'conditions',
            conditionGroup: {
              combinator: 'and',
              conditions: [
                {
                  field: 'dept_key',
                  operator: 'org_self_and_descendants',
                  orgTreeMode: 'self_and_descendants',
                  valueSource: { kind: 'literal', values: ['bu_a'], orgTreeMode: 'self_and_descendants' },
                },
                {
                  field: 'dept_key',
                  operator: 'org_self_and_descendants',
                  orgTreeMode: 'self_and_descendants',
                  valueSource: { kind: 'literal', values: ['bu_b'], orgTreeMode: 'self_and_descendants' },
                },
              ],
            },
          },
        },
      },
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    };

    const multiOrgEff = resolveEffectivePermissions({
      identity,
      config: { ...baseCfg, rules: [multiOrgRule] },
      catalog: multiOrgCatalog,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 1,
      permHash: 'ph-reg-a',
    });
    assertFrozenClientWireCompatibility(multiOrgEff);
    assert.equal(multiOrgEff.dataSources.approvals?.allowed, true);
    assert.deepEqual(multiOrgEff.dataSources.approvals?.actions, ['read']);
    assert.equal(multiOrgEff.dataSources.orders?.allowed, false);

    const approvalClauses = stripExpressionsLikeFrozenClient(multiOrgEff.dataSources.approvals?.expressions);
    assert.equal(
      evaluateResolvedDataSourceExpressions(
        approvalClauses,
        (f) => ({ requester_org: 'bu_a::div_1', approver_org: 'bu_b::dept_1' })[f],
        orgMatcher,
      ),
      true,
    );
    assert.equal(
      evaluateResolvedDataSourceExpressions(
        approvalClauses,
        (f) => ({ requester_org: 'bu_a::div_1', approver_org: 'bu_a::div_1' })[f],
        orgMatcher,
      ),
      false,
    );

    const makeOrPairsAndGroup = (pairCount: number): DataSourceConditionGroupV3 => ({
      combinator: 'and',
      conditions: [{ field: 'region', operator: 'eq', valueSource: { kind: 'literal', values: ['east'] } }],
      groups: Array.from({ length: pairCount }, () => ({
        combinator: 'or' as const,
        conditions: [
          { field: 'status', operator: 'eq' as const, valueSource: { kind: 'literal' as const, values: ['open'] } },
          { field: 'status', operator: 'eq' as const, valueSource: { kind: 'literal' as const, values: ['pending'] } },
        ],
      })),
    });

    const group128 = makeOrPairsAndGroup(7);
    const group512 = makeOrPairsAndGroup(9);

    const valid128 = validatePermissionRuleInput(
      {
        name: '128 Clauses Valid',
        scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }] },
        pageConfigs: {},
        dataSourcePolicies: {
          orders: { enabled: true, actions: ['read'], recordScope: { kind: 'conditions', conditionGroup: group128 } },
        },
      },
      { catalog: baseCatalog, validRoleIds: new Set([DEFAULT_FALLBACK_ROLE_ID]) },
    );
    assert.equal(valid128.ok, true);

    const resolved128 = resolveDataSourceConditionGroupV3({
      group: group128,
      dsMeta: baseCatalog.dataSources[0],
      identity,
      graph: buildUserOrgGraph(identity, orgStore),
      catalog: baseCatalog,
      tree,
      roleId: 'r_128',
      roleName: '128',
    });
    assert.equal(resolved128.length, 128);
    assert.ok(resolved128.every((c) => c.groups === undefined));

    const rejected512 = validatePermissionRuleInput(
      {
        name: '512 Clauses Rejected',
        scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }] },
        pageConfigs: {},
        dataSourcePolicies: {
          orders: { enabled: true, actions: ['read'], recordScope: { kind: 'conditions', conditionGroup: group512 } },
        },
      },
      { catalog: baseCatalog, validRoleIds: new Set([DEFAULT_FALLBACK_ROLE_ID]) },
    );
    assert.equal(rejected512.ok, false);
    if (!rejected512.ok) {
      assert.ok(rejected512.message.includes(String(MAX_DATA_SOURCE_DNF_CLAUSES)));
    }

    const runtimeOverflow = resolveDataSourceConditionGroupV3({
      group: group512,
      dsMeta: baseCatalog.dataSources[0],
      identity,
      graph: buildUserOrgGraph(identity, orgStore),
      catalog: baseCatalog,
      tree,
      roleId: 'r_512',
      roleName: '512',
    });
    assert.deepEqual(runtimeOverflow, []);

    const makeMixedRules = (manualVals: readonly string[]): PermissionRuleV2[] => [
      {
        id: 'r_dyn_anc',
        name: 'Dynamic Ancestors + Subtree',
        enabled: true,
        scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }] },
        pageConfigs: {
          overview: {
            variables: {
              org_dept: { mode: 'dynamic', allowUnfilteredAll: false, orgTreeMode: 'ancestors_self_and_descendants' },
            },
          },
        },
        dataSourcePolicies: {},
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:00.000Z',
      },
      {
        id: 'r_manual_extra',
        name: 'Manual Extra Org',
        enabled: true,
        scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }] },
        pageConfigs: {
          overview: {
            variables: {
              org_dept: { mode: 'manual', allowUnfilteredAll: false, manualValues: [...manualVals] },
            },
          },
        },
        dataSourcePolicies: {},
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:00.000Z',
      },
    ];

    const mixedWithLeaf = resolveEffectivePermissions({
      identity,
      config: { ...baseCfg, rules: makeMixedRules(['bu_b::dept_1']) },
      catalog: baseCatalog,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 2,
      permHash: 'ph-mix-leaf',
    });
    assertFrozenClientWireCompatibility(mixedWithLeaf);
    const pvLeaf = mixedWithLeaf.pageVariables?.overview?.org_dept;
    assert.equal(pvLeaf?.mode, 'dynamic');
    assert.equal(pvLeaf?.orgTreeMode, 'ancestors_self_and_descendants');
    assert.equal(pvLeaf?.orgBindingMode, undefined);
    assert.equal(pvLeaf?.dynamicBinding, undefined);
    assert.equal(mixedWithLeaf.variables.mode, 'org_bound');
    assert.equal(mixedWithLeaf.variables.orgTreeMode, 'ancestors_self_and_descendants');
    assert.equal(mixedWithLeaf.variables.orgBindingMode, undefined);
    assert.ok(pvLeaf?.allowedValues.includes('bu_b::dept_1'));
    assert.equal(pvLeaf?.allowedValues.includes('bu_b'), false);

    const mixedWithL1 = resolveEffectivePermissions({
      identity,
      config: { ...baseCfg, rules: makeMixedRules(['bu_b']) },
      catalog: baseCatalog,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 3,
      permHash: 'ph-mix-l1',
    });
    assertFrozenClientWireCompatibility(mixedWithL1);
    const pvL1 = mixedWithL1.pageVariables?.overview?.org_dept;
    assert.equal(pvL1?.mode, 'dynamic');
    assert.equal(pvL1?.orgTreeMode, 'ancestors_self_and_descendants');
    assert.equal(pvL1?.orgBindingMode, undefined);
    assert.equal(pvL1?.dynamicBinding, undefined);
    assert.ok(pvL1?.allowedValues.includes('bu_b'));
    assert.ok(pvL1?.allowedValues.includes('bu_b::dept_1'), 'Manual L1 grant must expand children when mixed with dynamic org');

    const legacyNotInCfg: PermissionsPolicyConfig = {
      ...baseCfg,
      schemaVersion: 2,
      rules: [
        {
          id: 'r_legacy_notin',
          name: 'Legacy NotIn BU A',
          enabled: true,
          scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }] },
          pageConfigs: {},
          dataSourcePolicies: {
            orders: {
              mode: 'expression',
              expression: {
                combinator: 'all',
                conditions: [
                  { field: 'dept_key', operator: 'not_in', valueSource: { kind: 'literal', values: ['bu_a'] } },
                ],
              },
            },
          },
          createdAt: '2026-12-15T00:00:00.000Z',
          updatedAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    };
    const migratedLegacyNotIn = migratePermissionsConfigToV3(legacyNotInCfg, baseCatalog);
    const effLegacyNotIn = resolveEffectivePermissions({
      identity,
      config: migratedLegacyNotIn,
      catalog: baseCatalog,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 4,
      permHash: 'ph-leg-notin',
    });
    assertFrozenClientWireCompatibility(effLegacyNotIn);
    const legacyNotInClauses = stripExpressionsLikeFrozenClient(effLegacyNotIn.dataSources.orders?.expressions);
    assert.equal(legacyNotInClauses[0]?.conditions[0]?.operator, 'neq');
    assert.equal(evaluateResolvedDataSourceExpressions(legacyNotInClauses, () => 'bu_a', orgMatcher), false);
    assert.equal(evaluateResolvedDataSourceExpressions(legacyNotInClauses, () => 'bu_a::div_1', orgMatcher), false);
    assert.equal(evaluateResolvedDataSourceExpressions(legacyNotInClauses, () => 'bu_b', orgMatcher), true);

    const nativeV3ExactCfg: PermissionsPolicyConfig = {
      ...baseCfg,
      schemaVersion: 3,
      rules: [
        {
          id: 'r_v3_exact_notin',
          name: 'Native V3 Exact NotIn',
          enabled: true,
          scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: [DEFAULT_FALLBACK_ROLE_ID] }] },
          pageConfigs: {},
          dataSourcePolicies: {
            orders: {
              enabled: true,
              actions: ['read'],
              recordScope: {
                kind: 'conditions',
                conditionGroup: {
                  combinator: 'and',
                  conditions: [
                    {
                      field: 'dept_key',
                      operator: 'not_in',
                      orgTreeMode: 'exact',
                      valueSource: { kind: 'literal', values: ['bu_a'], orgTreeMode: 'exact' },
                    },
                  ],
                },
              },
            },
          },
          createdAt: '2026-12-15T00:00:00.000Z',
          updatedAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    };
    const migratedNativeExact = migratePermissionsConfigToV3(nativeV3ExactCfg, baseCatalog);
    const effNativeExact = resolveEffectivePermissions({
      identity,
      config: migratedNativeExact,
      catalog: baseCatalog,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 5,
      permHash: 'ph-v3-exact',
    });
    assertFrozenClientWireCompatibility(effNativeExact);
    const nativeExactClauses = stripExpressionsLikeFrozenClient(effNativeExact.dataSources.orders?.expressions);
    assert.equal(nativeExactClauses[0]?.conditions[0]?.operator, 'not_in');
    assert.equal(evaluateResolvedDataSourceExpressions(nativeExactClauses, () => 'bu_a', orgMatcher), false);
    assert.equal(evaluateResolvedDataSourceExpressions(nativeExactClauses, () => 'bu_a::div_1', orgMatcher), true);
  });
});
