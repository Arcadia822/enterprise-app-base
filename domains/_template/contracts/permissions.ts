import type {
  DomainPermissionDataSourceMeta,
  DomainPermissionDeptMeta,
  DomainPermissionOrgHierarchyNode,
  DomainPermissionPageMeta,
  DomainPermissionUserAttributeMeta,
  DomainPermissionVariableMeta,
  DomainPermissionsCatalog,
} from '@local-bi/contracts';
import {
  DEFAULT_DATA_SOURCE_ACTIONS,
  DEFAULT_FALLBACK_ROLE_ID,
  ORG_TREE_MATCH_MODES,
  PAGE_ORG_DYNAMIC_MODES,
} from '@local-bi/contracts';

export const TEMPLATE_ORG_HIERARCHY_NODES: readonly DomainPermissionOrgHierarchyNode[] = [
  {
    key: 'org_north',
    canonicalId: 'org_north',
    label: { zh: '北区事业部', en: 'North Division' },
    fullLabel: { zh: '北区事业部', en: 'North Division' },
    level: 1,
    aliases: ['DEPT_NORTH'],
  },
  {
    key: 'org_north_ops',
    canonicalId: 'org_north_ops',
    label: { zh: '北区运维部', en: 'North Operations' },
    fullLabel: { zh: '北区事业部 / 北区运维部', en: 'North Division / North Operations' },
    level: 2,
    parentKey: 'org_north',
  },
  {
    key: 'org_north_ops_t1',
    canonicalId: 'org_north_ops_t1',
    label: { zh: '一线运维组', en: 'Tier-1 Ops Team' },
    fullLabel: {
      zh: '北区事业部 / 北区运维部 / 一线运维组',
      en: 'North Division / North Operations / Tier-1 Ops Team',
    },
    level: 3,
    parentKey: 'org_north_ops',
  },
  {
    key: 'org_north_ops_t1_pod_a',
    canonicalId: 'org_north_ops_t1_pod_a',
    label: { zh: '值守小队 A', en: 'On-Call Pod A' },
    fullLabel: {
      zh: '北区事业部 / 北区运维部 / 一线运维组 / 值守小队 A',
      en: 'North Division / North Operations / Tier-1 Ops Team / On-Call Pod A',
    },
    level: 4,
    parentKey: 'org_north_ops_t1',
  },
  {
    key: 'org_north_ops_t1_pod_b',
    canonicalId: 'org_north_ops_t1_pod_b',
    label: { zh: '值守小队 B', en: 'On-Call Pod B' },
    fullLabel: {
      zh: '北区事业部 / 北区运维部 / 一线运维组 / 值守小队 B',
      en: 'North Division / North Operations / Tier-1 Ops Team / On-Call Pod B',
    },
    level: 4,
    parentKey: 'org_north_ops_t1',
  },
  {
    key: 'org_north_ops_t2',
    canonicalId: 'org_north_ops_t2',
    label: { zh: '二线平台组', en: 'Tier-2 Platform Team' },
    fullLabel: {
      zh: '北区事业部 / 北区运维部 / 二线平台组',
      en: 'North Division / North Operations / Tier-2 Platform Team',
    },
    level: 3,
    parentKey: 'org_north_ops',
  },
  {
    key: 'org_south',
    canonicalId: 'org_south',
    label: { zh: '南区事业部', en: 'South Division' },
    fullLabel: { zh: '南区事业部', en: 'South Division' },
    level: 1,
    aliases: ['DEPT_SOUTH'],
  },
  {
    key: 'org_south_support',
    canonicalId: 'org_south_support',
    label: { zh: '南区支持部', en: 'South Support' },
    fullLabel: { zh: '南区事业部 / 南区支持部', en: 'South Division / South Support' },
    level: 2,
    parentKey: 'org_south',
  },
  {
    key: 'org_south_support_desk',
    canonicalId: 'org_south_support_desk',
    label: { zh: '服务台小组', en: 'Service Desk Squad' },
    fullLabel: {
      zh: '南区事业部 / 南区支持部 / 服务台小组',
      en: 'South Division / South Support / Service Desk Squad',
    },
    level: 3,
    parentKey: 'org_south_support',
  },
  {
    key: 'org_south_support_desk_pod_a',
    canonicalId: 'org_south_support_desk_pod_a',
    label: { zh: '夜间响应小队', en: 'Night Shift Pod' },
    fullLabel: {
      zh: '南区事业部 / 南区支持部 / 服务台小组 / 夜间响应小队',
      en: 'South Division / South Support / Service Desk Squad / Night Shift Pod',
    },
    level: 4,
    parentKey: 'org_south_support_desk',
  },
];

export const TEMPLATE_PERMISSION_DEPARTMENTS: readonly DomainPermissionDeptMeta[] =
  TEMPLATE_ORG_HIERARCHY_NODES.map(({ fullLabel: _fullLabel, ...dept }) => dept);

export const TEMPLATE_PERMISSION_VARIABLES: readonly DomainPermissionVariableMeta[] = [
  {
    key: 'org_unit',
    kind: 'org_hierarchy',
    label: { zh: '组织单元', en: 'Organization Unit' },
    description: {
      zh: '按任意深度组织树节点动态或手动限定页面可见范围',
      en: 'Scope page visibility dynamically or manually across an arbitrary-depth organization tree',
    },
    supportedOrgModes: [...PAGE_ORG_DYNAMIC_MODES],
    supportedDynamicBindings: ['user.orgSubtree', 'user.orgAncestorsAndSubtree'],
    defaultHeaderBinding: {
      slot: 'primary',
      controlType: 'tree_select',
      paramKey: 'orgUnitId',
      requiredForVisibility: true,
    },
    nodes: TEMPLATE_ORG_HIERARCHY_NODES,
  },
  {
    key: 'work_category',
    kind: 'enum',
    label: { zh: '工单类型', en: 'Work Category' },
    description: {
      zh: '按工单业务分类控制总览页顶部筛选器选项',
      en: 'Control overview Custom Header filter options by operational category',
    },
    enumOptions: [
      { value: 'OPS', label: { zh: '运维巡检', en: 'Operations' } },
      { value: 'SUPPORT', label: { zh: '工单支持', en: 'Support' } },
    ],
    defaultHeaderBinding: {
      slot: 'secondary',
      controlType: 'select',
      paramKey: 'category',
      requiredForVisibility: true,
    },
  },
  {
    key: 'assignee',
    kind: 'user',
    label: { zh: '负责人', en: 'Assignee' },
    description: {
      zh: '按当前登录用户或指定负责人过滤分析页视图',
      en: 'Filter analytics view by the current visitor or explicitly selected assignees',
    },
    supportedDynamicBindings: ['user.self'],
    defaultHeaderBinding: {
      slot: 'secondary',
      controlType: 'user_picker',
      paramKey: 'assigneeId',
      requiredForVisibility: true,
    },
  },
];

export const TEMPLATE_PERMISSION_PAGES: readonly DomainPermissionPageMeta[] = [
  {
    id: 'overview',
    group: 'overview',
    label: { zh: '示例总览', en: 'Starter Overview' },
    supportsVariableFilter: true,
    variableKeys: ['org_unit', 'work_category'],
    headerBindings: [
      {
        variableKey: 'org_unit',
        slot: 'primary',
        controlType: 'tree_select',
        paramKey: 'orgUnitId',
        requiredForVisibility: true,
      },
      {
        variableKey: 'work_category',
        slot: 'secondary',
        controlType: 'select',
        paramKey: 'category',
        requiredForVisibility: true,
      },
    ],
  },
  {
    id: 'records',
    group: 'core',
    label: { zh: '工单台账', en: 'Work Items' },
    supportsVariableFilter: false,
    variableKeys: [],
    headerBindings: [],
  },
  {
    id: 'analytics',
    group: 'analytics',
    label: { zh: 'DuckDB 查询预览', en: 'Analytics Preview' },
    supportsVariableFilter: true,
    variableKeys: ['org_unit', 'assignee'],
    headerBindings: [
      {
        variableKey: 'org_unit',
        slot: 'primary',
        controlType: 'tree_select',
        paramKey: 'orgUnitId',
        requiredForVisibility: true,
      },
      {
        variableKey: 'assignee',
        slot: 'secondary',
        controlType: 'user_picker',
        paramKey: 'assigneeId',
        requiredForVisibility: true,
      },
    ],
  },
];

export const TEMPLATE_PERMISSION_DATA_SOURCES: readonly DomainPermissionDataSourceMeta[] = [
  {
    key: 'work_items',
    label: { zh: '工单台账数据源', en: 'Work Items' },
    description: {
      zh: '支持读/建/改/删动作权限的通用业务工单数据源',
      en: 'Domain-agnostic work-items dataset supporting read, create, update, and delete actions',
    },
    supportedActions: ['read', 'create', 'update', 'delete'],
    targetKinds: ['ledger_row'],
    sliceNames: ['summary_cube', 'row_detail'],
    fields: [
      {
        key: 'org_unit',
        legacyKeys: ['attribution_dept', 'owner_dept_id', 'dept'],
        label: { zh: '归属组织单元', en: 'Organization Unit' },
        type: 'org_hierarchy',
        supportedOrgTreeModes: [...ORG_TREE_MATCH_MODES],
        operators: [
          'org_matches_user',
          'org_exact',
          'org_self_and_descendants',
          'org_self_and_ancestors',
          'org_ancestors_self_and_descendants',
          'in',
          'not_in',
        ],
      },
      {
        key: 'assignee_id',
        legacyKeys: ['owner_id'],
        label: { zh: '负责人', en: 'Assignee' },
        type: 'user_id',
        operators: ['is_current_user', 'eq', 'neq', 'in', 'not_in'],
      },
      {
        key: 'category',
        label: { zh: '工单类型', en: 'Category' },
        type: 'enum',
        operators: ['eq', 'neq', 'in', 'not_in'],
        enumOptions: [
          { value: 'OPS', label: { zh: '运维巡检', en: 'Operations' } },
          { value: 'SUPPORT', label: { zh: '工单支持', en: 'Support' } },
        ],
      },
      {
        key: 'status',
        label: { zh: '工单状态', en: 'Status' },
        type: 'enum',
        operators: ['eq', 'neq', 'in', 'not_in'],
        enumOptions: [
          { value: 'OPEN', label: { zh: '处理中', en: 'Open' } },
          { value: 'CLOSED', label: { zh: '已完成', en: 'Closed' } },
          { value: 'ARCHIVED', label: { zh: '已归档', en: 'Archived' } },
        ],
      },
    ],
  },
];

export const TEMPLATE_PERMISSION_USER_ATTRIBUTES: readonly DomainPermissionUserAttributeMeta[] = [
  {
    key: 'user.userId',
    label: { zh: '当前用户 ID', en: 'Current User ID' },
    valueType: 'scalar',
  },
  {
    key: 'user.email',
    label: { zh: '当前用户邮箱', en: 'Current User Email' },
    valueType: 'scalar',
  },
  {
    key: 'user.name',
    label: { zh: '当前用户姓名', en: 'Current User Name' },
    valueType: 'scalar',
  },
  {
    key: 'user.orgSubtree',
    label: { zh: '当前用户组织树', en: 'Current User Org Tree' },
    valueType: 'org_hierarchy',
  },
];

export const TEMPLATE_PERMISSIONS_CATALOG: DomainPermissionsCatalog = {
  defaultLandingRoute: 'overview',
  capabilities: {
    readOnly: false,
    supportedActions: ['read', 'create', 'update', 'delete'],
  },
  defaultDataSourceActions: [...DEFAULT_DATA_SOURCE_ACTIONS],
  pages: TEMPLATE_PERMISSION_PAGES,
  departmentOptions: TEMPLATE_PERMISSION_DEPARTMENTS,
  variables: TEMPLATE_PERMISSION_VARIABLES,
  dataSources: TEMPLATE_PERMISSION_DATA_SOURCES,
  dataSourceUserAttributes: TEMPLATE_PERMISSION_USER_ATTRIBUTES,
  // Out-of-box demo policy: any member who logs in with the built-in default role can
  // open the three template pages and read rows in their own org subtree. Administrators
  // can override this later in the Permissions page.
  defaultPolicy: {
    schemaVersion: 3,
    revision: 1,
    updatedAt: '2026-12-23T00:00:00.000Z',
    updatedBy: 'system',
    loginAllowlist: {
      mode: 'allowlist',
      allowedUserIds: [],
      allowedEmails: [],
      allowedDeptIds: [],
    },
    rules: [
      {
        id: 'rule-template-demo-member',
        name: '示例成员默认权限',
        description: '默认成员可访问示例总览、工单台账与查询预览，并查看本组织树或分配给自己的工单',
        enabled: true,
        scope: {
          combinator: 'and',
          conditions: [
            {
              dimension: 'role',
              operator: 'in',
              values: [DEFAULT_FALLBACK_ROLE_ID],
            },
          ],
        },
        pageConfigs: { overview: {}, records: {}, analytics: {} },
        dataSourcePolicies: {
          work_items: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'or',
                conditions: [
                  {
                    field: 'org_unit',
                    operator: 'org_self_and_descendants',
                    orgTreeMode: 'self_and_descendants',
                    valueSource: {
                      kind: 'current_user_org',
                      orgTreeMode: 'self_and_descendants',
                    },
                  },
                  {
                    field: 'assignee_id',
                    operator: 'is_current_user',
                  },
                ],
              },
            },
          },
        },
        createdAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
      },
    ],
    pagePolicies: {
      defaultPolicy: {
        allowedPages: [],
        variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] },
      },
    },
    dataSourcePolicies: { defaultRules: {} },
  },
};
