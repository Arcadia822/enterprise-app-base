import type { DomainCerbosPolicyBundle } from '@local-bi/contracts';

export const TEMPLATE_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'template-demo',
  defaultMenus: ['overview', 'records', 'analytics'],
  policies: [
    {
      id: 'template.bi_dashboard',
      kind: 'resource',
      resource: 'bi_dashboard',
      version: 'default',
      description: 'Template Layer 1 dashboard visibility, menu, summary cube, and drilldown gate',
      layer: 'layer1_summary',
      rules: [
        {
          id: 'deny-inactive-principal',
          actions: ['*'],
          effect: 'EFFECT_DENY',
          roles: ['platform_admin', 'platform_user'],
          condition: {
            kind: 'not',
            of: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
          },
        },
        {
          id: 'deny-public-dashboard-drilldown',
          actions: ['drilldown_from_board'],
          effect: 'EFFECT_DENY',
          roles: ['platform_admin', 'platform_user'],
          condition: {
            kind: 'resource_attr_eq',
            attr: 'is_public_dashboard',
            value: true,
          },
        },
        {
          id: 'deny-user-admin-actions',
          actions: ['manage_platform', 'manage_permissions', 'trigger_kill_switch'],
          effect: 'EFFECT_DENY',
          roles: ['platform_user'],
        },
        {
          id: 'allow-active-admin',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
        {
          id: 'allow-active-user-menu',
          actions: ['view_menu'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: {
            kind: 'all',
            of: [
              { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
              {
                kind: 'resource_attr_in_principal_list',
                resourceAttr: 'menu_code',
                principalAttr: 'allowed_menus',
              },
            ],
          },
        },
        {
          id: 'allow-active-user-layer1-views',
          actions: ['view_summary', 'view_agg_cube'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
        {
          id: 'allow-active-user-drilldown',
          actions: ['view_detail', 'drilldown_from_board'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: {
            kind: 'all',
            of: [
              { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
              { kind: 'principal_attr_eq', attr: 'allow_detail_drilldown', value: true },
            ],
          },
        },
      ],
    },
    {
      id: 'template.ledger_row',
      kind: 'resource',
      resource: 'ledger_row',
      version: 'default',
      description: 'Template Layer 2 row scope, drilldown gate, and synthetic isolation policy',
      layer: 'layer2_row',
      rules: [
        {
          id: 'deny-inactive-principal',
          actions: ['*'],
          effect: 'EFFECT_DENY',
          roles: ['platform_admin', 'platform_user'],
          condition: {
            kind: 'not',
            of: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
          },
        },
        {
          id: 'deny-user-without-drilldown',
          actions: ['view_detail', 'drilldown_from_board'],
          effect: 'EFFECT_DENY',
          roles: ['platform_user'],
          condition: {
            kind: 'not',
            of: { kind: 'principal_attr_eq', attr: 'allow_detail_drilldown', value: true },
          },
        },
        {
          id: 'allow-active-admin',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin'],
          condition: {
            kind: 'all',
            of: [
              { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
              {
                kind: 'resource_attr_eq_principal_attr',
                resourceAttr: 'is_synthetic',
                principalAttr: 'is_synthetic',
              },
            ],
          },
        },
        {
          id: 'allow-active-user-dept-scope',
          actions: ['view_detail', 'drilldown_from_board'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: {
            kind: 'all',
            of: [
              { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
              { kind: 'principal_attr_eq', attr: 'allow_detail_drilldown', value: true },
              {
                kind: 'resource_attr_eq_principal_attr',
                resourceAttr: 'is_synthetic',
                principalAttr: 'is_synthetic',
              },
              {
                kind: 'resource_attr_in_principal_list',
                resourceAttr: 'owner_dept_id',
                principalAttr: 'allowed_dept_ids',
              },
            ],
          },
        },
      ],
    },
  ],
};
