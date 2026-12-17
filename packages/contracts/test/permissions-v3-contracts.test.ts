import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  createCatalogOrgHierarchyMatcher,
  DEFAULT_DATA_SOURCE_ACTIONS,
  evaluateResolvedDataSourceCondition,
  evaluateResolvedDataSourceExpressions,
  isDataSourceLegacyRule,
  isDataSourcePolicyV3,
  MAX_DATA_SOURCE_CONDITION_DEPTH,
  ORG_TREE_MATCH_MODES,
  PAGE_ORG_DYNAMIC_MODES,
  validateApiDomainExtension,
  type ApiDomainExtension,
  type DataSourceLegacyRule,
  type DataSourcePolicyV3,
  type DomainPermissionsCatalog,
  type ResolvedDataSourceExpressionClause,
} from '../src/index.ts';

function buildDepth6Catalog(): DomainPermissionsCatalog {
  return {
    defaultLandingRoute: 'overview',
    defaultDataSourceActions: ['read'],
    capabilities: {
      readOnly: false,
      supportedActions: ['read', 'create', 'update', 'delete', 'export'],
    },
    pages: [
      {
        id: 'overview',
        group: 'overview',
        label: { zh: '总览', en: 'Overview' },
        supportsVariableFilter: true,
        variableKeys: ['org_scope', 'region'],
        headerBindings: [
          {
            variableKey: 'org_scope',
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
        id: 'raw-table',
        group: 'core',
        label: { zh: '纯数据表', en: 'Raw Table' },
        supportsVariableFilter: false,
        variableKeys: [],
      },
    ],
    departmentOptions: [
      {
        key: 'd1_hq',
        canonicalId: 'HQ',
        label: { zh: '总部', en: 'HQ' },
        level: 1,
        aliases: ['hq_alias'],
      },
      {
        key: 'd2_east',
        canonicalId: 'EAST',
        label: { zh: '华东大区', en: 'East Region' },
        level: 2,
        parentKey: 'd1_hq',
      },
      {
        key: 'd2_west',
        canonicalId: 'WEST',
        label: { zh: '华西大区', en: 'West Region' },
        level: 2,
        parentKey: 'd1_hq',
      },
      {
        key: 'd3_sh',
        canonicalId: 'SH',
        label: { zh: '上海中心', en: 'Shanghai Center' },
        level: 3,
        parentKey: 'd2_east',
      },
      {
        key: 'd3_hz',
        canonicalId: 'HZ',
        label: { zh: '杭州中心', en: 'Hangzhou Center' },
        level: 3,
        parentKey: 'd2_east',
      },
      {
        key: 'd4_delivery',
        canonicalId: 'DEL',
        label: { zh: '交付部', en: 'Delivery Dept' },
        level: 4,
        parentKey: 'd3_sh',
      },
      {
        key: 'd5_squad_a',
        canonicalId: 'SQ_A',
        label: { zh: '交付A组', en: 'Squad A' },
        level: 5,
        parentKey: 'd4_delivery',
        aliases: ['squad_a_alias'],
      },
      {
        key: 'd6_pod_1',
        canonicalId: 'POD_1',
        label: { zh: '一线小分队1', en: 'Pod 1' },
        level: 6,
        parentKey: 'd5_squad_a',
      },
    ],
    variables: [
      {
        key: 'org_scope',
        kind: 'org_hierarchy',
        label: { zh: '组织范围', en: 'Org Scope' },
        supportedOrgModes: ['self_and_descendants', 'ancestors_self_and_descendants'],
        supportedDynamicBindings: ['user.orgSubtree', 'user.orgAncestorsAndSubtree'],
        defaultHeaderBinding: {
          slot: 'primary',
          controlType: 'tree_select',
          paramKey: 'dept',
        },
        nodes: [
          { key: 'd1_hq', canonicalId: 'HQ', label: { zh: '总部', en: 'HQ' }, level: 1 },
          {
            key: 'd2_east',
            canonicalId: 'EAST',
            label: { zh: '华东大区', en: 'East Region' },
            level: 2,
            parentKey: 'd1_hq',
          },
          {
            key: 'd2_west',
            canonicalId: 'WEST',
            label: { zh: '华西大区', en: 'West Region' },
            level: 2,
            parentKey: 'd1_hq',
          },
          {
            key: 'd3_sh',
            canonicalId: 'SH',
            label: { zh: '上海中心', en: 'Shanghai Center' },
            level: 3,
            parentKey: 'd2_east',
          },
          {
            key: 'd3_hz',
            canonicalId: 'HZ',
            label: { zh: '杭州中心', en: 'Hangzhou Center' },
            level: 3,
            parentKey: 'd2_east',
          },
          {
            key: 'd4_delivery',
            canonicalId: 'DEL',
            label: { zh: '交付部', en: 'Delivery Dept' },
            level: 4,
            parentKey: 'd3_sh',
          },
          {
            key: 'd5_squad_a',
            canonicalId: 'SQ_A',
            label: { zh: '交付A组', en: 'Squad A' },
            level: 5,
            parentKey: 'd4_delivery',
            aliases: ['squad_a_alias'],
          },
          {
            key: 'd6_pod_1',
            canonicalId: 'POD_1',
            label: { zh: '一线小分队1', en: 'Pod 1' },
            level: 6,
            parentKey: 'd5_squad_a',
          },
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
        ],
      },
    ],
    dataSources: [
      {
        key: 'orders',
        label: { zh: '订单表', en: 'Orders' },
        description: { zh: '订单明细数据', en: 'Order detail records' },
        supportedActions: ['read', 'create', 'update', 'delete'],
        fields: [
          {
            key: 'dept_key',
            label: { zh: '部门', en: 'Dept' },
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
            key: 'status',
            label: { zh: '状态', en: 'Status' },
            type: 'enum',
            operators: ['eq', 'neq', 'in', 'not_in'],
            enumOptions: [
              { value: 'open', label: { zh: '开启', en: 'Open' } },
              { value: 'closed', label: { zh: '关闭', en: 'Closed' } },
            ],
          },
        ],
      },
    ],
  };
}

describe('@local-bi/contracts Permissions V3 contracts, 4-mode org matcher, recursive expressions & SPI validator', () => {
  test('1. V3 constants and DataSourcePolicyV3 vs DataSourceLegacyRule type guards', () => {
    assert.deepEqual(ORG_TREE_MATCH_MODES, [
      'exact',
      'self_and_descendants',
      'self_and_ancestors',
      'ancestors_self_and_descendants',
    ]);
    assert.deepEqual(PAGE_ORG_DYNAMIC_MODES, [
      'self_and_descendants',
      'ancestors_self_and_descendants',
    ]);
    assert.deepEqual(DEFAULT_DATA_SOURCE_ACTIONS, ['read']);
    assert.equal(MAX_DATA_SOURCE_CONDITION_DEPTH, 4);

    const v3Rule: DataSourcePolicyV3 = {
      enabled: true,
      actions: ['read', 'update'],
      recordScope: {
        kind: 'related_to_me',
        targets: [{ kind: 'org_field', field: 'dept_key', orgTreeMode: 'self_and_descendants' }],
      },
    };
    const legacyRule: DataSourceLegacyRule = {
      mode: 'org_bound',
      orgBindingMode: 'self_and_descendants',
    };

    assert.equal(isDataSourcePolicyV3(v3Rule), true);
    assert.equal(isDataSourceLegacyRule(v3Rule), false);
    assert.equal(isDataSourcePolicyV3(legacyRule), false);
    assert.equal(isDataSourceLegacyRule(legacyRule), true);
    assert.equal(isDataSourcePolicyV3(null), false);
    assert.equal(isDataSourceLegacyRule(undefined), false);
    assert.equal(isDataSourcePolicyV3({} as unknown as DataSourcePolicyV3), false);
    assert.equal(isDataSourceLegacyRule({} as unknown as DataSourceLegacyRule), false);
  });

  test('2. 4-mode createCatalogOrgHierarchyMatcher handles depth-6 trees, aliases, sibling exclusion, and cycles', () => {
    const catalog = buildDepth6Catalog();
    const matcher = createCatalogOrgHierarchyMatcher(catalog);

    const allNodes = [
      'd1_hq',
      'd2_east',
      'd2_west',
      'd3_sh',
      'd3_hz',
      'd4_delivery',
      'd5_squad_a',
      'd6_pod_1',
    ];

    const matchedFor = (mode: (typeof ORG_TREE_MATCH_MODES)[number]) =>
      allNodes.filter((n) => matcher([n], ['d4_delivery'], 'org_subtree_of', mode));

    assert.deepEqual(matchedFor('exact'), ['d4_delivery']);
    assert.deepEqual(matchedFor('self_and_descendants'), [
      'd4_delivery',
      'd5_squad_a',
      'd6_pod_1',
    ]);
    assert.deepEqual(matchedFor('self_and_ancestors'), [
      'd1_hq',
      'd2_east',
      'd3_sh',
      'd4_delivery',
    ]);
    assert.deepEqual(matchedFor('ancestors_self_and_descendants'), [
      'd1_hq',
      'd2_east',
      'd3_sh',
      'd4_delivery',
      'd5_squad_a',
      'd6_pod_1',
    ]);

    assert.equal(matcher(['d3_hz'], ['d4_delivery'], 'org_subtree_of', 'ancestors_self_and_descendants'), false);
    assert.equal(matcher(['d2_west'], ['d4_delivery'], 'org_subtree_of', 'ancestors_self_and_descendants'), false);

    assert.equal(matcher(['POD_1'], ['squad_a_alias'], 'org_subtree_of', 'self_and_descendants'), true);
    assert.equal(matcher(['hq_alias'], ['d6_pod_1'], 'org_subtree_of', 'self_and_ancestors'), true);
    assert.equal(matcher(['交付A组'], ['d5_squad_a'], 'in'), true);

    assert.equal(matcher(['d6_pod_1'], ['d4_delivery'], 'in'), false);
    assert.equal(matcher(['d4_delivery'], ['d4_delivery'], 'in'), true);
    assert.equal(matcher(['d6_pod_1'], ['d4_delivery'], 'org_subtree_of'), true);

    const cyclicCatalog: DomainPermissionsCatalog = {
      pages: [],
      departmentOptions: [
        { key: 'cyc_a', canonicalId: 'CYC_A', label: { zh: 'A', en: 'A' }, level: 1, parentKey: 'cyc_b' },
        { key: 'cyc_b', canonicalId: 'CYC_B', label: { zh: 'B', en: 'B' }, level: 2, parentKey: 'cyc_a' },
      ],
      dataSources: [],
    };
    const cyclicMatcher = createCatalogOrgHierarchyMatcher(cyclicCatalog);
    assert.equal(cyclicMatcher(['cyc_a'], ['cyc_b'], 'org_subtree_of', 'self_and_descendants'), true);
    assert.equal(cyclicMatcher(['cyc_a'], ['outside'], 'org_subtree_of', 'ancestors_self_and_descendants'), false);
  });

  test('3. Recursive evaluateResolvedDataSourceExpressions supports nested groups, 4 orgTreeModes, user_id aliases, and fail-closed guards', () => {
    const catalog = buildDepth6Catalog();
    const orgMatcher = createCatalogOrgHierarchyMatcher(catalog);

    const nestedClauses: ResolvedDataSourceExpressionClause[] = [
      {
        combinator: 'any',
        conditions: [],
        groups: [
          {
            combinator: 'all',
            conditions: [
              {
                field: 'dept_key',
                operator: 'org_subtree_of',
                values: ['d5_squad_a'],
                fieldType: 'org_hierarchy',
                orgTreeMode: 'self_and_ancestors',
              },
              {
                field: 'status',
                operator: 'eq',
                values: ['open'],
                fieldType: 'enum',
              },
            ],
          },
          {
            combinator: 'all',
            conditions: [
              {
                field: 'owner_id',
                operator: 'in',
                values: ['feishu:ou_alice'],
                fieldType: 'user_id',
              },
            ],
            groups: [
              {
                combinator: 'any',
                conditions: [
                  { field: 'region', operator: 'eq', values: ['east'], fieldType: 'enum' },
                  { field: 'priority', operator: 'eq', values: ['p0'], fieldType: 'string' },
                ],
              },
            ],
          },
        ],
      },
    ];

    const evalRow = (row: Record<string, string | readonly string[] | number | boolean | null | undefined>) =>
      evaluateResolvedDataSourceExpressions(nestedClauses, (f) => row[f], orgMatcher);

    assert.equal(evalRow({ dept_key: 'd2_east', status: 'open', owner_id: 'ou_bob' }), true);
    assert.equal(evalRow({ dept_key: 'd6_pod_1', status: 'open', owner_id: 'ou_bob' }), false);
    assert.equal(
      evalRow({ dept_key: 'd2_west', status: 'closed', owner_id: 'ou_alice', region: 'west', priority: 'p0' }),
      true,
    );
    assert.equal(
      evalRow({ dept_key: 'd2_west', status: 'closed', owner_id: 'ou_alice', region: 'west', priority: 'p2' }),
      false,
    );

    assert.equal(
      evaluateResolvedDataSourceCondition(
        {
          field: 'owner_id',
          operator: 'in',
          values: ['ou_alice'],
          fieldType: 'user_id',
          emptyUserAttribute: true,
        },
        () => 'ou_alice',
        orgMatcher,
      ),
      false,
    );
    assert.equal(evaluateResolvedDataSourceExpressions([], () => 'x', orgMatcher), false);
    assert.equal(
      evaluateResolvedDataSourceExpressions([{ combinator: 'all', conditions: [] }], () => 'x', orgMatcher),
      false,
    );

    let deepClause: ResolvedDataSourceExpressionClause = {
      combinator: 'all',
      conditions: [{ field: 'status', operator: 'eq', values: ['open'] }],
    };
    for (let i = 0; i < MAX_DATA_SOURCE_CONDITION_DEPTH + 4; i += 1) {
      deepClause = { combinator: 'all', conditions: [], groups: [deepClause] };
    }
    assert.equal(evaluateResolvedDataSourceExpressions([deepClause], () => 'open', orgMatcher), false);
  });

  test('4. SPI validator accepts V3 catalog extensions and fails closed on legacy L1/L2 & malformed V3 fields', () => {
    const baseExt: ApiDomainExtension = {
      domainId: 'v3-sample',
      slices: [
        {
          name: 'orders_slice',
          lakeArtifact: 'ads/orders.json',
          wave: 1,
          cerbosResource: 'bi_dashboard',
          cerbosAction: 'view_summary',
          targetKind: 'order_row',
          orderBy: ['id'],
        },
      ],
      columnWhitelists: {
        order_row: {
          id: { col: 'id', duckdbType: 'VARCHAR' },
          dept_key: { col: 'dept_key', duckdbType: 'VARCHAR' },
          owner_id: { col: 'owner_id', duckdbType: 'VARCHAR' },
        },
      },
      permissionsCatalog: buildDepth6Catalog(),
      drilldownConfig: {
        lakeGlob: 'dwd/*.json',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'id',
      },
      mcpTools: [],
    };

    const validRes = validateApiDomainExtension(baseExt);
    assert.equal(validRes.ok, true, JSON.stringify(validRes.issues));

    const invalidCatalog = {
      defaultLandingRoute: '',
      defaultDataSourceActions: [],
      capabilities: {
        readOnly: 'yes',
        supportedActions: ['bad action!'],
      },
      pages: [
        {
          id: 'overview',
          group: 'overview',
          label: { zh: '总览', en: 'Overview' },
          variableKeys: ['undeclared_var'],
          headerBindings: [
            {
              variableKey: 'undeclared_var',
              slot: 'invalid_slot',
              controlType: 'invalid_ctrl',
              paramKey: '',
            },
          ],
        },
      ],
      departmentOptions: [
        {
          key: 'bad_lvl',
          canonicalId: 'BAD',
          label: { zh: 'Bad', en: 'Bad' },
          level: 0,
        },
      ],
      variables: [
        {
          key: 'org_scope',
          kind: 'org_hierarchy',
          label: { zh: '组织', en: 'Org' },
          supportedOrgModes: ['l1'],
          defaultHeaderBinding: {
            slot: 'bad',
            controlType: 'bad',
            paramKey: '',
          },
          nodes: [
            {
              key: 'n0',
              canonicalId: 'N0',
              label: { zh: 'N0', en: 'N0' },
              level: 0,
            },
          ],
        },
      ],
      dataSources: [
        {
          key: 'orders',
          label: { zh: '订单', en: 'Orders' },
          description: { zh: '订单', en: 'Orders' },
          supportedActions: [],
          fields: [
            {
              key: 'dept_key',
              label: { zh: '部门', en: 'Dept' },
              type: 'org_hierarchy',
              operators: ['equals_user_l1'],
              supportedOrgTreeModes: ['l1'],
            },
          ],
        },
      ],
    };

    const invalidRes = validateApiDomainExtension({
      ...baseExt,
      permissionsCatalog: invalidCatalog,
    });
    assert.equal(invalidRes.ok, false);
    const codes = new Set(invalidRes.issues.map((i) => i.code));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_DEFAULT_LANDING_ROUTE'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_DEFAULT_ACTIONS'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_CAPABILITIES_READONLY'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_CAPABILITIES_ACTIONS'));
    assert.ok(codes.has('API_EXT_UNKNOWN_PERMISSIONS_PAGE_VARIABLE_KEY'));
    assert.ok(codes.has('API_EXT_UNKNOWN_PERMISSIONS_PAGE_HEADER_VAR_KEY'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_DEPT_LEVEL'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_VARIABLE_ORG_MODES'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_VARIABLE_NODE_LEVEL'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_DS_FIELD_OPERATORS'));
    assert.ok(codes.has('API_EXT_INVALID_PERMISSIONS_DS_FIELD_ORG_MODES'));
  });
});
