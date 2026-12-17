import {
  DEFAULT_DATA_SOURCE_ACTIONS,
  type AuthorizationDataSourceActionInput,
  type AuthorizationPageAccessInput,
  type AuthorizationPdp,
  type AuthorizationPdpDecision,
  type AuthorizationPdpHealthStatus,
  type AuthorizationPdpMode,
  type AuthorizationPdpProvider,
  type CerbosCheckRequest,
  type CerbosCheckResponse,
  type CerbosEffect,
  type CerbosPlanInput,
  type CerbosPlanRequest,
  type CerbosPrincipal,
  type ColumnWhitelist,
  type CompiledDuckDbWhere,
  type DataSourceAction,
  type DataSourceActionCheckResult,
  type DeclarativeCerbosPolicy,
  type DomainPermissionDataSourceMeta,
  type DomainPermissionsCatalog,
  type EffectiveDataSourcePermission,
  type EffectivePermissionsResponse,
  type McpStarterDataSourceDescriptor,
  type PlatformPolicyDecisionPoint,
  type SliceDescriptor,
} from '@local-bi/contracts';
import {
  extractPrincipalDataSourcePermissions,
} from '../auth/data-source-expression.ts';
import {
  compileGenericDataSourcePermissionsWhere,
  filterRowsWithGenericDataSourcePermissions,
  resolveMatchingCatalogDataSources,
  type GenericDataSourceRowFilterInput,
  type GenericDataSourceWhereCompileInput,
} from '../permissions/index.ts';
import {
  checkDataSourceActionWithPdp,
  checkEffectiveDataSourceAction,
} from '../server/request-context.ts';
export { checkDataSourceActionWithPdp };
import type { CerbosRuntimeConfig } from './config.ts';
import {
  CerbosUnavailableError,
  DEFAULT_PLATFORM_POLICIES,
  HttpCerbosClient,
  isPrincipalPermitted,
  LocalCerbosPolicyEngine,
  type CerbosService,
  type HttpCerbosClientOptions,
} from './engine.ts';
import { intersectCompiledWhere } from './plan-to-duckdb-where.ts';

const LAYER1_READ_ACTIONS = new Set([
  'view_summary',
  'view_agg_cube',
  'view_project_board',
  'view_calendar',
]);

const DETAIL_READ_ACTIONS = new Set(['view_detail', 'drilldown_from_board']);
const ADMIN_ONLY_ACTIONS = new Set([
  'manage_platform',
  'manage_permissions',
  'trigger_kill_switch',
]);
const STANDARD_DATA_SOURCE_ACTIONS = new Set<string>([
  'read',
  'write',
  'create',
  'update',
  'delete',
  'export',
]);

function extractEffectivePermissionsFromPrincipal(
  principal?: CerbosPrincipal,
): EffectivePermissionsResponse | null {
  const raw = principal?.attr.custom?.__effectivePermissions;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  return raw as EffectivePermissionsResponse;
}

function synthesizeEffectivePermissionsFromPrincipal(
  principal?: CerbosPrincipal,
): EffectivePermissionsResponse | null {
  if (!principal) {
    return null;
  }
  const embedded = extractEffectivePermissionsFromPrincipal(principal);
  if (embedded) {
    return embedded;
  }
  const dsPerms = extractPrincipalDataSourcePermissions(principal);
  const isAdmin = principal.roles.includes('platform_admin');
  const isGuest = principal.attr.custom?.isGuest === true;
  if (!dsPerms && !isAdmin && !isGuest) {
    return null;
  }
  return {
    ok: true,
    userId: principal.id,
    isAdmin,
    isGuest,
    loginAllowed: principal.attr.status === 'active',
    permHash: '',
    policyRevision: 1,
    allowedPages: [...principal.attr.allowed_menus],
    variables: {
      mode: isAdmin ? 'all' : 'manual',
      allowUnfilteredAll: isAdmin,
      allowedValues: [...principal.attr.allowed_dept_ids],
    },
    dataSources: dsPerms ?? {},
  };
}

function mapResourceActionToDataSourceAction(
  rawAction: string,
  matchedSources: readonly DomainPermissionDataSourceMeta[],
): DataSourceAction | null {
  const normalized = rawAction.trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (DETAIL_READ_ACTIONS.has(normalized) || LAYER1_READ_ACTIONS.has(normalized)) {
    return 'read';
  }
  if (STANDARD_DATA_SOURCE_ACTIONS.has(normalized)) {
    return normalized as DataSourceAction;
  }
  for (const ds of matchedSources) {
    if (ds.supportedActions?.some((act) => act.trim().toLowerCase() === normalized)) {
      return normalized as DataSourceAction;
    }
  }
  return null;
}

function isDataSourcePermissionPopulatedForAction(
  perm: EffectiveDataSourcePermission | undefined,
  action: DataSourceAction,
): boolean {
  if (!perm || !perm.allowed || perm.enabled === false || perm.mode === 'denied') {
    return false;
  }
  if (
    (perm.mode === 'org_bound' || perm.mode === 'manual') &&
    (!Array.isArray(perm.allowedValues) || perm.allowedValues.length === 0)
  ) {
    return false;
  }
  const permittedActions =
    Array.isArray(perm.actions) && perm.actions.length > 0
      ? perm.actions
      : DEFAULT_DATA_SOURCE_ACTIONS;
  const normalizedAction = action.trim().toLowerCase();
  return permittedActions.some((a) => a.trim().toLowerCase() === normalizedAction);
}

export interface V3PermissionsPdpOptions {
  readonly catalog?: DomainPermissionsCatalog;
  readonly slices?: readonly SliceDescriptor[];
  readonly dataSourceCatalog?: readonly McpStarterDataSourceDescriptor[];
  readonly columnWhitelists?: ColumnWhitelist;
  readonly declarativePolicies?: readonly DeclarativeCerbosPolicy[];
  readonly defaultMenus?: readonly string[];
}

/**
 * Default Built-In Platform V3 Permissions Engine PDP (`pdpMode: 'v3'`).
 *
 * Directly evaluates RBAC roles, page access, data-source access, `DataSourceAction`
 * (`read`/`write`/`create`/`update`/`delete`/`export`), and CBI-116 V3 RLS predicates
 * with zero external Cerbos sidecar or YAML dependency.
 *
 * When a domain explicitly supplies legacy declarative policies (or an admin upserts
 * declarative policies via `/api/admin/policies`), those resource policies continue
 * to be evaluated in-process for 100% backward compatibility.
 */
const DEFAULT_BI_DASHBOARD_POLICY_JSON = JSON.stringify(DEFAULT_PLATFORM_POLICIES[0]);

function computeHasBiDashboardOverride(policies: readonly DeclarativeCerbosPolicy[]): boolean {
  return policies.some(
    (p) =>
      p.resource === 'bi_dashboard' &&
      (p.id !== 'platform.bi_dashboard' || JSON.stringify(p) !== DEFAULT_BI_DASHBOARD_POLICY_JSON),
  );
}

export class V3PermissionsPdp implements PlatformPolicyDecisionPoint, CerbosService {
  readonly mode = 'v3' as const;
  readonly provider = 'v3_engine' as const;

  private readonly catalog?: DomainPermissionsCatalog;
  private readonly slices?: readonly SliceDescriptor[];
  private readonly dataSourceCatalog?: readonly McpStarterDataSourceDescriptor[];
  private readonly columnWhitelists?: ColumnWhitelist;
  private readonly declarativeEngine: LocalCerbosPolicyEngine;
  private hasBiDashboardOverride = false;

  constructor(options: V3PermissionsPdpOptions = {}) {
    this.catalog = options.catalog;
    this.slices = options.slices;
    this.dataSourceCatalog = options.dataSourceCatalog;
    this.columnWhitelists = options.columnWhitelists;
    const initialPolicies: readonly DeclarativeCerbosPolicy[] =
      options.declarativePolicies && options.declarativePolicies.length > 0
        ? options.declarativePolicies
        : DEFAULT_PLATFORM_POLICIES;
    this.declarativeEngine = new LocalCerbosPolicyEngine(initialPolicies);
    this.hasBiDashboardOverride = computeHasBiDashboardOverride(this.declarativeEngine.listPolicies());
  }

  listPolicies(): readonly DeclarativeCerbosPolicy[] {
    return this.declarativeEngine.listPolicies();
  }

  replacePolicies(policies: readonly DeclarativeCerbosPolicy[]): void {
    this.declarativeEngine.replacePolicies(policies);
    this.hasBiDashboardOverride = computeHasBiDashboardOverride(this.declarativeEngine.listPolicies());
  }

  async upsertPolicies(policies: readonly DeclarativeCerbosPolicy[]): Promise<void> {
    await this.declarativeEngine.upsertPolicies(policies);
    this.hasBiDashboardOverride = computeHasBiDashboardOverride(this.declarativeEngine.listPolicies());
  }

  hasDeclarativePolicyForResource(resourceKind: string): boolean {
    if (!resourceKind || resourceKind === 'bi_dashboard') {
      return false;
    }
    return this.declarativeEngine
      .listPolicies()
      .some((p) => p.resource === resourceKind);
  }

  private resolveCatalogSourcesForTarget(
    targetKind: string,
    principal: CerbosPrincipal,
  ): readonly DomainPermissionDataSourceMeta[] {
    const activeDataSourceKey =
      typeof principal.attr.custom?.activeDrilldownDataSourceKey === 'string' &&
      principal.attr.custom.activeDrilldownDataSourceKey.trim().length > 0
        ? principal.attr.custom.activeDrilldownDataSourceKey.trim()
        : undefined;
    const byTarget = resolveMatchingCatalogDataSources({
      catalog: this.catalog,
      dataSourceCatalog: this.dataSourceCatalog,
      activeDataSourceKey,
      targetKind,
      layer: 'layer2_row',
    });
    if (byTarget.length > 0) {
      return byTarget;
    }
    const exactByKey = (this.catalog?.dataSources ?? []).find((ds) => ds.key === targetKind);
    return exactByKey ? [exactByKey] : [];
  }

  private evaluateBiDashboardAction(
    principal: CerbosPrincipal,
    action: string,
    resourceAttr: Readonly<Record<string, unknown>> | undefined,
  ): CerbosEffect {
    if (!isPrincipalPermitted(principal)) {
      return 'EFFECT_DENY';
    }
    if (action === 'drilldown_from_board' && resourceAttr?.is_public_dashboard === true) {
      return 'EFFECT_DENY';
    }
    const isAdmin = principal.roles.includes('platform_admin');
    const isGuest = principal.attr.custom?.isGuest === true;

    if (ADMIN_ONLY_ACTIONS.has(action)) {
      return isAdmin ? 'EFFECT_ALLOW' : 'EFFECT_DENY';
    }
    if (isAdmin) {
      return 'EFFECT_ALLOW';
    }

    const effectivePerms = extractEffectivePermissionsFromPrincipal(principal);

    if (action === 'view_menu') {
      const menuCode = resourceAttr?.menu_code;
      if (effectivePerms && !isGuest) {
        if (effectivePerms.allowedPages.includes('*')) {
          return 'EFFECT_ALLOW';
        }
        if (menuCode === '*') {
          return effectivePerms.allowedPages.length > 0 ? 'EFFECT_ALLOW' : 'EFFECT_DENY';
        }
        return typeof menuCode === 'string' && effectivePerms.allowedPages.includes(menuCode)
          ? 'EFFECT_ALLOW'
          : 'EFFECT_DENY';
      }
      if (principal.attr.allowed_menus.includes('*')) {
        return 'EFFECT_ALLOW';
      }
      return typeof menuCode === 'string' && principal.attr.allowed_menus.includes(menuCode)
        ? 'EFFECT_ALLOW'
        : 'EFFECT_DENY';
    }

    if (LAYER1_READ_ACTIONS.has(action)) {
      return 'EFFECT_ALLOW';
    }

    if (DETAIL_READ_ACTIONS.has(action)) {
      return principal.attr.allow_detail_drilldown === true ? 'EFFECT_ALLOW' : 'EFFECT_DENY';
    }

    return 'EFFECT_DENY';
  }

  private evaluateCatalogTargetAction(
    principal: CerbosPrincipal,
    targetKind: string,
    action: string,
  ): CerbosEffect {
    if (!isPrincipalPermitted(principal)) {
      return 'EFFECT_DENY';
    }
    const matchedSources = this.resolveCatalogSourcesForTarget(targetKind, principal);
    if (matchedSources.length === 0) {
      const hasNoCatalogDataSources = !this.catalog || this.catalog.dataSources.length === 0;
      const isDeclaredSliceTarget = Boolean(
        hasNoCatalogDataSources && this.slices?.some((s) => s.targetKind === targetKind),
      );
      const normalizedAction = action.trim().toLowerCase();
      if (
        isDeclaredSliceTarget &&
        principal.roles.includes('platform_admin') &&
        (DETAIL_READ_ACTIONS.has(normalizedAction) ||
          LAYER1_READ_ACTIONS.has(normalizedAction) ||
          normalizedAction === 'read')
      ) {
        return 'EFFECT_ALLOW';
      }
      return 'EFFECT_DENY';
    }
    const requiredAction = mapResourceActionToDataSourceAction(action, matchedSources);
    if (!requiredAction) {
      return 'EFFECT_DENY';
    }

    const isGuest = principal.attr.custom?.isGuest === true;
    if (isGuest) {
      return requiredAction === 'read' ? 'EFFECT_ALLOW' : 'EFFECT_DENY';
    }
    const isAdmin = principal.roles.includes('platform_admin');
    if (isAdmin) {
      return 'EFFECT_ALLOW';
    }

    const effectivePerms = extractEffectivePermissionsFromPrincipal(principal);
    const dsPerms =
      effectivePerms?.dataSources ?? extractPrincipalDataSourcePermissions(principal);
    if (!dsPerms) {
      return 'EFFECT_DENY';
    }

    const anyAllowed = matchedSources.some((ds) =>
      isDataSourcePermissionPopulatedForAction(dsPerms[ds.key], requiredAction),
    );
    return anyAllowed ? 'EFFECT_ALLOW' : 'EFFECT_DENY';
  }

  async checkResources(req: CerbosCheckRequest): Promise<CerbosCheckResponse> {
    const actionsResult: Record<string, CerbosEffect> = {};
    if (!isPrincipalPermitted(req.principal)) {
      for (const action of req.actions) {
        actionsResult[action] = 'EFFECT_DENY';
      }
      return {
        resourceKind: req.resource.kind,
        ...(req.resource.id !== undefined ? { resourceId: req.resource.id } : {}),
        actions: actionsResult,
      };
    }

    if (req.resource.kind === 'data_source' || req.resource.kind.startsWith('data_source:')) {
      const dsKey = req.resource.kind.startsWith('data_source:')
        ? req.resource.kind.slice('data_source:'.length)
        : typeof req.resource.attr?.data_source_key === 'string' &&
            req.resource.attr.data_source_key.trim().length > 0
          ? req.resource.attr.data_source_key.trim()
          : (req.resource.id ?? '');
      for (const action of req.actions) {
        const res = await this.checkDataSourceAction({
          principal: req.principal,
          dataSourceKey: dsKey,
          action: action as DataSourceAction,
        });
        actionsResult[action] = res.allowed ? 'EFFECT_ALLOW' : 'EFFECT_DENY';
      }
      return {
        resourceKind: req.resource.kind,
        ...(req.resource.id !== undefined ? { resourceId: req.resource.id } : {}),
        actions: actionsResult,
      };
    }

    if (req.resource.kind === 'bi_dashboard') {
      if (this.hasBiDashboardOverride) {
        const declarative = await this.declarativeEngine.checkResources(req);
        for (const action of req.actions) {
          const v3Effect = this.evaluateBiDashboardAction(req.principal, action, req.resource.attr);
          actionsResult[action] =
            declarative.actions[action] === 'EFFECT_ALLOW' && v3Effect === 'EFFECT_ALLOW'
              ? 'EFFECT_ALLOW'
              : 'EFFECT_DENY';
        }
        return {
          resourceKind: req.resource.kind,
          ...(req.resource.id !== undefined ? { resourceId: req.resource.id } : {}),
          actions: actionsResult,
        };
      }
      for (const action of req.actions) {
        actionsResult[action] = this.evaluateBiDashboardAction(
          req.principal,
          action,
          req.resource.attr,
        );
      }
      return {
        resourceKind: req.resource.kind,
        ...(req.resource.id !== undefined ? { resourceId: req.resource.id } : {}),
        actions: actionsResult,
      };
    }

    if (this.hasDeclarativePolicyForResource(req.resource.kind)) {
      return this.declarativeEngine.checkResources(req);
    }

    for (const action of req.actions) {
      actionsResult[action] = this.evaluateCatalogTargetAction(
        req.principal,
        req.resource.kind,
        action,
      );
    }
    return {
      resourceKind: req.resource.kind,
      ...(req.resource.id !== undefined ? { resourceId: req.resource.id } : {}),
      actions: actionsResult,
    };
  }

  async planResources(req: CerbosPlanRequest): Promise<CerbosPlanInput> {
    if (!isPrincipalPermitted(req.principal)) {
      return { kind: 'KIND_ALWAYS_DENIED' };
    }

    if (req.resource.kind === 'bi_dashboard') {
      const v3Effect = this.evaluateBiDashboardAction(req.principal, req.action, req.resource.attr);
      if (v3Effect !== 'EFFECT_ALLOW') {
        return { kind: 'KIND_ALWAYS_DENIED' };
      }
      if (this.hasBiDashboardOverride) {
        return this.declarativeEngine.planResources(req);
      }
      return { kind: 'KIND_ALWAYS_ALLOWED' };
    }

    if (this.hasDeclarativePolicyForResource(req.resource.kind)) {
      return this.declarativeEngine.planResources(req);
    }

    const effect = this.evaluateCatalogTargetAction(req.principal, req.resource.kind, req.action);
    return effect === 'EFFECT_ALLOW'
      ? { kind: 'KIND_ALWAYS_ALLOWED' }
      : { kind: 'KIND_ALWAYS_DENIED' };
  }

  /**
   * Used by `TwoLayerAuthorizer` to populate `layer2[targetKind]` and `evaluateDrilldownAuthz`
   * with the CBI-116 V3 RLS compiled predicate for any targetKind lacking a declarative Cerbos
   * policy (enforcing `org_bound`, `manual`, `expression`, and `denied` rules fail-closed).
   */
  compileLayer2TargetWhere(input: {
    readonly targetKind: string;
    readonly sliceName?: string;
    readonly principal: CerbosPrincipal;
    readonly baseWhere: CompiledDuckDbWhere;
  }): CompiledDuckDbWhere | null {
    if (this.hasDeclarativePolicyForResource(input.targetKind)) {
      return null;
    }
    if (
      input.principal.roles.includes('platform_admin') ||
      input.principal.attr.custom?.isGuest === true
    ) {
      return input.baseWhere;
    }
    const dsPerms = extractPrincipalDataSourcePermissions(input.principal);
    if (!dsPerms) {
      return { allowed: false, sql: '1 = 0', params: [] };
    }
    const activeDataSourceKey =
      typeof input.principal.attr.custom?.activeDrilldownDataSourceKey === 'string' &&
      input.principal.attr.custom.activeDrilldownDataSourceKey.trim().length > 0
        ? input.principal.attr.custom.activeDrilldownDataSourceKey.trim()
        : undefined;
    const matchedSources = resolveMatchingCatalogDataSources({
      catalog: this.catalog,
      dataSourceCatalog: this.dataSourceCatalog,
      activeDataSourceKey,
      sliceName: input.sliceName,
      targetKind: input.targetKind,
      layer: 'layer2_row',
    });
    if (matchedSources.length === 0) {
      return { allowed: false, sql: '1 = 0', params: [] };
    }
    const allUnrestricted = matchedSources.every((ds) => {
      const perm = dsPerms[ds.key];
      if (!perm || !perm.allowed || perm.enabled === false || perm.mode === 'denied') {
        return false;
      }
      if (perm.mode === 'all') {
        return true;
      }
      return (
        (perm.mode === 'org_bound' || perm.mode === 'manual') &&
        Array.isArray(perm.allowedValues) &&
        perm.allowedValues.includes('*')
      );
    });
    if (allUnrestricted) {
      return input.baseWhere;
    }
    const compiled = this.compileDataSourceWhere({
      targetKind: input.targetKind,
      ...(input.sliceName !== undefined ? { sliceName: input.sliceName } : {}),
      ...(activeDataSourceKey !== undefined ? { activeDataSourceKey } : {}),
      layer: 'layer2_row',
      principal: input.principal,
      dataSourcePermissions: dsPerms,
    });
    if (!compiled || !compiled.allowed || compiled.sql.trim() === '1 = 0') {
      return { allowed: false, sql: '1 = 0', params: [] };
    }
    return intersectCompiledWhere(input.baseWhere, compiled);
  }

  compileDataSourceWhere(
    input: Omit<
      GenericDataSourceWhereCompileInput,
      'catalog' | 'columnWhitelists' | 'dataSourceCatalog'
    >,
  ): CompiledDuckDbWhere | null {
    return compileGenericDataSourcePermissionsWhere({
      ...input,
      catalog: this.catalog,
      columnWhitelists: this.columnWhitelists,
      dataSourceCatalog: this.dataSourceCatalog,
    });
  }

  filterDataSourceRows(
    input: Omit<
      GenericDataSourceRowFilterInput,
      'catalog' | 'columnWhitelists' | 'dataSourceCatalog'
    >,
  ): readonly Record<string, unknown>[] {
    return filterRowsWithGenericDataSourcePermissions({
      ...input,
      catalog: this.catalog,
      columnWhitelists: this.columnWhitelists,
      dataSourceCatalog: this.dataSourceCatalog,
    });
  }

  async checkPageAccess(input: AuthorizationPageAccessInput): Promise<AuthorizationPdpDecision> {
    const pageId = typeof input.pageId === 'string' ? input.pageId.trim() : '';
    if (!pageId || !isPrincipalPermitted(input.principal)) {
      return {
        allowed: false,
        mode: this.mode,
        provider: this.provider,
        reason: !pageId ? 'invalid_input' : 'principal_inactive',
      };
    }
    let declarativeAllowed = true;
    if (this.hasBiDashboardOverride) {
      const declarative = await this.declarativeEngine.checkResources({
        principal: input.principal,
        resource: {
          kind: 'bi_dashboard',
          id: pageId,
          attr: {
            page_id: pageId,
            menu_id: pageId,
            is_public_dashboard: input.principal.attr.custom?.isGuest === true,
          },
        },
        actions: ['view_summary'],
      });
      declarativeAllowed = declarative.actions.view_summary === 'EFFECT_ALLOW';
    }
    if (!declarativeAllowed) {
      return {
        allowed: false,
        mode: this.mode,
        provider: this.provider,
        reason: 'declarative_policy_denied',
      };
    }
    const effective =
      input.effectivePermissions ?? extractEffectivePermissionsFromPrincipal(input.principal);
    const isAdmin =
      input.principal.roles.includes('platform_admin') || effective?.isAdmin === true;
    if (isAdmin) {
      return {
        allowed: true,
        mode: this.mode,
        provider: this.provider,
        reason: 'platform_admin',
      };
    }
    if (effective) {
      const allowed =
        effective.allowedPages.includes('*') || effective.allowedPages.includes(pageId);
      return {
        allowed,
        mode: this.mode,
        provider: this.provider,
        reason: allowed ? 'page_permitted' : 'page_denied',
      };
    }
    const allowed =
      input.principal.attr.allowed_menus.includes('*') ||
      input.principal.attr.allowed_menus.includes(pageId);
    return {
      allowed,
      mode: this.mode,
      provider: this.provider,
      reason: allowed ? 'page_permitted' : 'page_denied',
    };
  }

  async checkDataSourceAction(
    input: AuthorizationDataSourceActionInput,
  ): Promise<DataSourceActionCheckResult> {
    const normalizedKey = typeof input.dataSourceKey === 'string' ? input.dataSourceKey.trim() : '';
    const normalizedAction =
      typeof input.action === 'string' ? input.action.trim().toLowerCase() : '';
    if (!normalizedKey || !normalizedAction) {
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'invalid_input',
      };
    }
    if (input.principal && !isPrincipalPermitted(input.principal)) {
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'permissions_unavailable',
      };
    }
    const effective =
      input.effectivePermissions ?? synthesizeEffectivePermissionsFromPrincipal(input.principal);
    const isGuest =
      input.principal?.attr.custom?.isGuest === true || effective?.isGuest === true;
    if (isGuest && normalizedAction !== 'read') {
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'action_not_permitted',
      };
    }

    // Fail closed on unknown data sources and unknown/unsupported actions even for platform_admin.
    if (this.catalog && this.catalog.dataSources.length > 0) {
      const dsMeta = this.catalog.dataSources.find((ds) => ds.key === normalizedKey);
      if (!dsMeta) {
        return {
          allowed: false,
          dataSourceKey: normalizedKey,
          action: normalizedAction as DataSourceAction,
          reason: 'data_source_not_found',
        };
      }
      if (dsMeta.supportedActions && dsMeta.supportedActions.length > 0) {
        const supported = dsMeta.supportedActions.some(
          (a) => a.trim().toLowerCase() === normalizedAction,
        );
        if (!supported) {
          return {
            allowed: false,
            dataSourceKey: normalizedKey,
            action: normalizedAction as DataSourceAction,
            reason: 'action_not_permitted',
          };
        }
      } else if (!STANDARD_DATA_SOURCE_ACTIONS.has(normalizedAction)) {
        return {
          allowed: false,
          dataSourceKey: normalizedKey,
          action: normalizedAction as DataSourceAction,
          reason: 'action_not_permitted',
        };
      }
    } else if (!STANDARD_DATA_SOURCE_ACTIONS.has(normalizedAction)) {
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'action_not_permitted',
      };
    }

    const isAdmin =
      !isGuest &&
      (input.isAdmin === true ||
        input.principal?.roles.includes('platform_admin') === true ||
        effective?.isAdmin === true);
    return checkEffectiveDataSourceAction({
      effectivePermissions: effective,
      dataSourceKey: normalizedKey,
      action: normalizedAction as DataSourceAction,
      isAdmin,
      isGuest,
    });
  }

  async healthCheck(): Promise<AuthorizationPdpHealthStatus> {
    const catalogDataSources = this.catalog?.dataSources.length ?? 0;
    const declarativeCount = this.declarativeEngine.listPolicies().length;
    return {
      ok: true,
      mode: this.mode,
      provider: this.provider,
      detail: `V3 engine active (${catalogDataSources} catalog data sources, ${declarativeCount} declarative policies)`,
    };
  }
}

/**
 * Optional External Cerbos HTTP PDP Adapter (`pdpMode: 'http'`).
 *
 * Activated ONLY when `CERBOS_MODE=http` and a valid `CERBOS_HTTP_URL` / `CERBOS_ENDPOINT`
 * are explicitly configured. Fails closed (`CerbosUnavailableError` -> 503) on any network
 * error, timeout, 4xx/5xx status, or malformed PDP response.
 */
export class ExternalCerbosHttpPdpAdapter implements PlatformPolicyDecisionPoint, CerbosService {
  readonly mode = 'http' as const;
  readonly provider = 'cerbos_http' as const;
  private readonly client: HttpCerbosClient;

  constructor(optionsOrClient: HttpCerbosClientOptions | HttpCerbosClient) {
    this.client =
      optionsOrClient instanceof HttpCerbosClient
        ? optionsOrClient
        : new HttpCerbosClient(optionsOrClient);
  }

  checkResources(req: CerbosCheckRequest): Promise<CerbosCheckResponse> {
    return this.client.checkResources(req);
  }

  planResources(req: CerbosPlanRequest): Promise<CerbosPlanInput> {
    return this.client.planResources(req);
  }

  upsertPolicies(policies: readonly DeclarativeCerbosPolicy[]): Promise<void> {
    return this.client.upsertPolicies(policies);
  }

  async checkPageAccess(input: AuthorizationPageAccessInput): Promise<AuthorizationPdpDecision> {
    const pageId = typeof input.pageId === 'string' ? input.pageId.trim() : '';
    if (!pageId || !isPrincipalPermitted(input.principal)) {
      return {
        allowed: false,
        mode: this.mode,
        provider: this.provider,
        reason: !pageId ? 'invalid_input' : 'principal_inactive',
      };
    }
    const check = await this.client.checkResources({
      principal: input.principal,
      resource: {
        kind: 'bi_dashboard',
        id: pageId,
        attr: { menu_code: pageId },
      },
      actions: ['view_menu'],
    });
    if (check.actions.view_menu !== 'EFFECT_ALLOW') {
      return {
        allowed: false,
        mode: this.mode,
        provider: this.provider,
        reason: 'policy_denied',
      };
    }
    const effective =
      input.effectivePermissions ?? extractEffectivePermissionsFromPrincipal(input.principal);
    const isAdmin =
      input.principal.roles.includes('platform_admin') || effective?.isAdmin === true;
    if (!isAdmin && effective) {
      const v3Allowed =
        effective.allowedPages.includes('*') || effective.allowedPages.includes(pageId);
      if (!v3Allowed) {
        return {
          allowed: false,
          mode: this.mode,
          provider: this.provider,
          reason: 'page_denied',
        };
      }
    }
    return {
      allowed: true,
      mode: this.mode,
      provider: this.provider,
      reason: isAdmin ? 'platform_admin' : 'page_permitted',
    };
  }

  async checkDataSourceAction(
    input: AuthorizationDataSourceActionInput,
  ): Promise<DataSourceActionCheckResult> {
    const normalizedKey = typeof input.dataSourceKey === 'string' ? input.dataSourceKey.trim() : '';
    const normalizedAction =
      typeof input.action === 'string' ? input.action.trim().toLowerCase() : '';
    if (!normalizedKey || !normalizedAction) {
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'invalid_input',
      };
    }
    if (!input.principal || !isPrincipalPermitted(input.principal)) {
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'permissions_unavailable',
      };
    }
    const effective =
      input.effectivePermissions ?? extractEffectivePermissionsFromPrincipal(input.principal);
    const isGuest =
      input.principal.attr.custom?.isGuest === true || effective?.isGuest === true;
    if (isGuest && normalizedAction !== 'read') {
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'action_not_permitted',
      };
    }
    const check = await this.client.checkResources({
      principal: input.principal,
      resource: {
        kind: 'data_source',
        id: input.resourceId ?? normalizedKey,
        attr: {
          data_source_key: normalizedKey,
          ...(input.resourceAttr ?? {}),
        },
      },
      actions: [normalizedAction],
    });
    if (check.actions[normalizedAction] !== 'EFFECT_ALLOW') {
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'action_not_permitted',
      };
    }
    const isAdmin = !isGuest && (input.isAdmin === true || input.principal.roles.includes('platform_admin'));
    if (effective) {
      return checkEffectiveDataSourceAction({
        effectivePermissions: effective,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        isAdmin,
        isGuest,
      });
    }
    return {
      allowed: true,
      dataSourceKey: normalizedKey,
      action: normalizedAction as DataSourceAction,
      reason: isAdmin ? 'platform_admin' : 'action_permitted',
    };
  }

  async healthCheck(): Promise<AuthorizationPdpHealthStatus> {
    const status = await this.client.healthCheck();
    return {
      ok: status.ok,
      mode: this.mode,
      provider: this.provider,
      ...(status.detail !== undefined ? { detail: status.detail } : {}),
    };
  }
}

class InjectedCerbosServicePdpAdapter implements PlatformPolicyDecisionPoint, CerbosService {
  readonly mode: AuthorizationPdpMode | 'local';
  readonly provider: AuthorizationPdpProvider;

  constructor(private readonly service: CerbosService) {
    this.mode = service.mode;
    this.provider =
      service.mode === 'http'
        ? 'cerbos_http'
        : service.mode === 'v3'
          ? 'v3_engine'
          : 'cerbos_local';
  }

  checkResources(req: CerbosCheckRequest): Promise<CerbosCheckResponse> {
    return this.service.checkResources(req);
  }

  planResources(req: CerbosPlanRequest): Promise<CerbosPlanInput> {
    return this.service.planResources(req);
  }

  upsertPolicies(policies: readonly DeclarativeCerbosPolicy[]): Promise<void> {
    return this.service.upsertPolicies(policies);
  }

  async checkPageAccess(input: AuthorizationPageAccessInput): Promise<AuthorizationPdpDecision> {
    const pageId = typeof input.pageId === 'string' ? input.pageId.trim() : '';
    if (!pageId || !isPrincipalPermitted(input.principal)) {
      return {
        allowed: false,
        mode: this.mode,
        provider: this.provider,
        reason: !pageId ? 'invalid_input' : 'principal_inactive',
      };
    }
    const check = await this.service.checkResources({
      principal: input.principal,
      resource: { kind: 'bi_dashboard', id: pageId, attr: { menu_code: pageId } },
      actions: ['view_menu'],
    });
    const allowed = check.actions.view_menu === 'EFFECT_ALLOW';
    return {
      allowed,
      mode: this.mode,
      provider: this.provider,
      reason: allowed ? 'page_permitted' : 'page_denied',
    };
  }

  async checkDataSourceAction(
    input: AuthorizationDataSourceActionInput,
  ): Promise<DataSourceActionCheckResult> {
    const normalizedKey = typeof input.dataSourceKey === 'string' ? input.dataSourceKey.trim() : '';
    const normalizedAction =
      typeof input.action === 'string' ? input.action.trim().toLowerCase() : '';
    if (!normalizedKey || !normalizedAction) {
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'invalid_input',
      };
    }
    if (input.principal && !isPrincipalPermitted(input.principal)) {
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'permissions_unavailable',
      };
    }
    const effective =
      input.effectivePermissions ?? synthesizeEffectivePermissionsFromPrincipal(input.principal);
    const isGuest =
      input.principal?.attr.custom?.isGuest === true || effective?.isGuest === true;
    if (isGuest && normalizedAction !== 'read') {
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'action_not_permitted',
      };
    }
    const isAdmin =
      !isGuest &&
      (input.isAdmin === true ||
        input.principal?.roles.includes('platform_admin') === true ||
        effective?.isAdmin === true);
    return checkEffectiveDataSourceAction({
      effectivePermissions: effective,
      dataSourceKey: normalizedKey,
      action: normalizedAction as DataSourceAction,
      isAdmin,
      isGuest,
    });
  }

  async healthCheck(): Promise<AuthorizationPdpHealthStatus> {
    const status = await this.service.healthCheck();
    return {
      ok: status.ok,
      mode: this.mode,
      provider: this.provider,
      ...(status.detail !== undefined ? { detail: status.detail } : {}),
    };
  }
}

export function isPlatformPolicyDecisionPoint(
  candidate: unknown,
): candidate is PlatformPolicyDecisionPoint {
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    typeof (candidate as Partial<PlatformPolicyDecisionPoint>).checkResources === 'function' &&
    typeof (candidate as Partial<PlatformPolicyDecisionPoint>).planResources === 'function' &&
    typeof (candidate as Partial<PlatformPolicyDecisionPoint>).checkPageAccess === 'function' &&
    typeof (candidate as Partial<PlatformPolicyDecisionPoint>).checkDataSourceAction === 'function' &&
    typeof (candidate as Partial<PlatformPolicyDecisionPoint>).provider === 'string'
  );
}

export interface InProcessDeclarativePolicyEngine {
  listPolicies(): readonly DeclarativeCerbosPolicy[];
  replacePolicies(policies: readonly DeclarativeCerbosPolicy[]): void;
  upsertPolicies(policies: readonly DeclarativeCerbosPolicy[]): Promise<void>;
}

export function isInProcessDeclarativePolicyEngine(
  service: unknown,
): service is InProcessDeclarativePolicyEngine {
  return (
    service instanceof LocalCerbosPolicyEngine ||
    service instanceof V3PermissionsPdp ||
    (service !== null &&
      typeof service === 'object' &&
      typeof (service as Partial<InProcessDeclarativePolicyEngine>).listPolicies === 'function' &&
      typeof (service as Partial<InProcessDeclarativePolicyEngine>).replacePolicies === 'function' &&
      typeof (service as Partial<InProcessDeclarativePolicyEngine>).upsertPolicies === 'function')
  );
}

export function adaptCerbosServiceToPdp(service: CerbosService): AuthorizationPdp {
  if (isPlatformPolicyDecisionPoint(service)) {
    return service;
  }
  if (service instanceof HttpCerbosClient) {
    return new ExternalCerbosHttpPdpAdapter(service);
  }
  return new InjectedCerbosServicePdpAdapter(service);
}

export interface CreatePlatformPdpOptions {
  readonly config?: CerbosRuntimeConfig;
  /** Explicit test/caller injection overrides config-based PDP selection. */
  readonly service?: CerbosService;
  readonly catalog?: DomainPermissionsCatalog;
  readonly slices?: readonly SliceDescriptor[];
  readonly dataSourceCatalog?: readonly McpStarterDataSourceDescriptor[];
  readonly columnWhitelists?: ColumnWhitelist;
  readonly declarativePolicies?: readonly DeclarativeCerbosPolicy[];
  readonly defaultMenus?: readonly string[];
  readonly fetchImpl?: typeof fetch;
}

/**
 * Creates the active platform Policy Decision Point:
 * - Explicit `service` injection -> preserves test/custom evaluator injection.
 * - Explicit `CERBOS_MODE=http` -> `ExternalCerbosHttpPdpAdapter` (fail-closed if URL missing/invalid/down).
 * - Default (`CERBOS_MODE` unset / `'v3'` / `'disabled'` / legacy `'local'`) -> `V3PermissionsPdp`
 *   with ZERO `HttpCerbosClient` initialization and ZERO Cerbos network dependency.
 */
export function createPlatformPolicyDecisionPoint(
  options: CreatePlatformPdpOptions = {},
): AuthorizationPdp {
  if (options.service) {
    return adaptCerbosServiceToPdp(options.service);
  }

  const useExternalHttpCerbos =
    options.config?.externalCerbosEnabled === true || options.config?.mode === 'http';
  if (useExternalHttpCerbos) {
    const endpoint = options.config?.httpUrl ?? options.config?.endpoint ?? '';
    if (!endpoint.trim()) {
      throw new CerbosUnavailableError(
        'Missing CERBOS_HTTP_URL (or legacy CERBOS_ENDPOINT): required when CERBOS_MODE=http',
      );
    }
    return new ExternalCerbosHttpPdpAdapter({
      endpoint,
      timeoutMs: options.config?.timeoutMs,
      getAdminAuthHeader: options.config?.getAdminAuthHeader,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
  }

  return new V3PermissionsPdp({
    catalog: options.catalog,
    slices: options.slices,
    dataSourceCatalog: options.dataSourceCatalog,
    columnWhitelists: options.columnWhitelists,
    declarativePolicies: options.declarativePolicies,
    defaultMenus: options.defaultMenus,
  });
}
