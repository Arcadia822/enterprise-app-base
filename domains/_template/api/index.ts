import type { ApiDomainExtension, CerbosPrincipal } from '@local-bi/contracts';
import {
  TEMPLATE_PERMISSIONS_CATALOG,
  TEMPLATE_SLICES,
  TEMPLATE_WHITELISTS,
} from '../contracts/index.ts';
import { TEMPLATE_CERBOS_BUNDLE } from '../policies/index.ts';
import {
  DEFAULT_TEMPLATE_RECORD_STORE,
  createTemplateMcpTools,
} from './mcp-tools.ts';
import {
  createTemplateRecordStore,
  type TemplateRecordStore,
} from './records-store.ts';
import { createTemplateRouteRegistrar } from './routes.ts';
import {
  TEMPLATE_DASHBOARD_PROVIDERS,
  TEMPLATE_DATA_SOURCE_CATALOG,
  TEMPLATE_FUNNEL_CONFIGS,
  TEMPLATE_METRIC_CATALOG,
  TEMPLATE_SAVED_VIEWS_PROVIDER,
} from './starter-mcp.ts';

function enrichTemplatePrincipal(principal: CerbosPrincipal): CerbosPrincipal {
  if (principal.attr.status !== 'active') {
    return principal;
  }

  const explicitDenyDrilldown =
    principal.attr.allow_detail_drilldown === false ||
    principal.attr.custom?.allowDetailDrilldown === false;
  const isSynthetic = principal.attr.is_synthetic === true;
  const custom = principal.attr.custom;
  const dsPerms = custom?.dataSourcePermissions as
    | Readonly<Record<string, { readonly allowed?: boolean; readonly mode?: string }>>
    | undefined;
  const workItemsPerm = dsPerms?.work_items;
  const v3AllowsWorkItems =
    custom?.__hasV3Rules === true && workItemsPerm?.allowed === true;
  const v3HasScopedWorkItems = v3AllowsWorkItems && workItemsPerm?.mode !== 'all';

  if (principal.roles.includes('platform_admin')) {
    return {
      ...principal,
      attr: {
        ...principal.attr,
        allowed_agg_dept_ids: ['*'],
        allowed_dept_ids: explicitDenyDrilldown ? [] : ['*'],
        allow_detail_drilldown: !explicitDenyDrilldown,
      },
    };
  }

  if (isSynthetic && principal.id === 'usr_synth_analyst') {
    return {
      ...principal,
      attr: {
        ...principal.attr,
        allowed_agg_dept_ids: ['*'],
        allow_detail_drilldown: !explicitDenyDrilldown,
        allowed_dept_ids: explicitDenyDrilldown
          ? []
          : v3HasScopedWorkItems
            ? ['*']
            : ['DEPT_NORTH', 'dept_analytics'],
      },
    };
  }

  // When V3 rules explicitly authorize work_items, defer row-level filtering to
  // the platform's generic V3 RLS SQL+JS compiler instead of legacy static persona overrides.
  if (v3AllowsWorkItems && custom?.allowDetailDrilldown !== false) {
    return {
      ...principal,
      attr: {
        ...principal.attr,
        allowed_agg_dept_ids: ['*'],
        allow_detail_drilldown: true,
        allowed_dept_ids: ['*'],
      },
    };
  }

  if (isSynthetic && principal.id === 'usr_synth_viewer') {
    return {
      ...principal,
      attr: {
        ...principal.attr,
        allowed_agg_dept_ids: ['*'],
        allow_detail_drilldown: false,
        allowed_dept_ids: [],
      },
    };
  }

  const hasExplicitAggRestriction = Array.isArray(principal.attr.custom?.allowedAggDeptIds);
  const explicitCustomAggDepts = hasExplicitAggRestriction
    ? (principal.attr.custom.allowedAggDeptIds as readonly string[])
    : null;

  return {
    ...principal,
    attr: {
      ...principal.attr,
      allow_detail_drilldown: explicitDenyDrilldown
        ? false
        : principal.attr.allow_detail_drilldown,
      allowed_dept_ids: explicitDenyDrilldown ? [] : principal.attr.allowed_dept_ids,
      allowed_agg_dept_ids:
        explicitCustomAggDepts !== null && explicitCustomAggDepts.length === 0
          ? []
          : hasExplicitAggRestriction || principal.attr.allowed_agg_dept_ids.length > 0
            ? principal.attr.allowed_agg_dept_ids
            : ['*'],
    },
  };
}

export function createTemplateApiExtension(
  store: TemplateRecordStore = createTemplateRecordStore(),
): ApiDomainExtension {
  return {
    domainId: 'template-demo',
    slices: TEMPLATE_SLICES,
    columnWhitelists: TEMPLATE_WHITELISTS,
    cerbos: TEMPLATE_CERBOS_BUNDLE,
    enrichPrincipal: enrichTemplatePrincipal,
    drilldownConfig: {
      lakeGlob: 'dwd/active_rows.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'biz_date DESC',
    },
    // Intentionally omit filterRowsByDataSourcePermissions & compileDataSourcePermissionsWhere
    // so all row-level security is driven purely by the platform's generic V3 RLS SQL+JS compiler.
    permissionsCatalog: TEMPLATE_PERMISSIONS_CATALOG,
    registerRoutes: createTemplateRouteRegistrar(store),
    mcpTools: createTemplateMcpTools(store),
    dataSourceCatalog: TEMPLATE_DATA_SOURCE_CATALOG,
    metricCatalog: TEMPLATE_METRIC_CATALOG,
    dashboardProviders: TEMPLATE_DASHBOARD_PROVIDERS,
    savedViewsProvider: TEMPLATE_SAVED_VIEWS_PROVIDER,
    funnelConfigs: TEMPLATE_FUNNEL_CONFIGS,
  };
}

export const templateApiExtension: ApiDomainExtension = createTemplateApiExtension(
  DEFAULT_TEMPLATE_RECORD_STORE,
);

export function resetTemplateRecordStore(): void {
  DEFAULT_TEMPLATE_RECORD_STORE.reset();
}
