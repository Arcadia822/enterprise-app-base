import { randomUUID } from 'node:crypto';
import type {
  AuthorizationPdpMode,
  CerbosCheckRequest,
  CerbosCheckResponse,
  CerbosEffect,
  CerbosMode,
  CerbosOperand,
  CerbosPlanInput,
  CerbosPlanKind,
  CerbosPlanRequest,
  CerbosPrincipal,
  ColumnWhitelist,
  CompiledDuckDbWhere,
  DeclarativeCerbosPolicy,
  DeclarativeCondition,
  DeclarativePolicyRule,
  DetailDrilldownScope,
  PlatformRole,
  SliceAuthzSummary,
  SliceDescriptor,
  UiPermissionsSummary,
} from '@local-bi/contracts';
import {
  compileCerbosPlanToDuckDbWhere,
  intersectCompiledWhere,
  InvalidDrilldownFilterError,
  type CompileCerbosWhereOptions,
} from './plan-to-duckdb-where.ts';

export class CerbosUnavailableError extends Error {
  readonly code = 'CERBOS_UNAVAILABLE' as const;

  constructor(message: string) {
    super(message);
    this.name = 'CerbosUnavailableError';
  }
}

export class InvalidPolicyDefinitionError extends Error {
  readonly code = 'INVALID_POLICY_DEFINITION' as const;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidPolicyDefinitionError';
  }
}

export interface CerbosHealthStatus {
  readonly ok: boolean;
  readonly mode: CerbosMode | AuthorizationPdpMode;
  readonly detail?: string;
}

export interface CerbosService {
  readonly mode: CerbosMode | AuthorizationPdpMode;
  checkResources(req: CerbosCheckRequest): Promise<CerbosCheckResponse>;
  planResources(req: CerbosPlanRequest): Promise<CerbosPlanInput>;
  upsertPolicies(policies: readonly DeclarativeCerbosPolicy[]): Promise<void>;
  healthCheck(): Promise<CerbosHealthStatus>;
}

// Mirrors policies/cerbos/resource_policies/bi_dashboard.yaml for local PDP parity.
export const DEFAULT_PLATFORM_POLICIES: readonly DeclarativeCerbosPolicy[] = [
  {
    id: 'platform.bi_dashboard',
    kind: 'resource',
    resource: 'bi_dashboard',
    version: 'default',
    description: 'Layer 1 generic dashboard visibility, menu, aggregate cube, and admin policy',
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
        actions: ['view_summary', 'view_agg_cube', 'view_project_board', 'view_calendar'],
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
];

const VALID_ROLES = new Set<PlatformRole>(['platform_admin', 'platform_user']);
const VALID_EFFECTS = new Set<CerbosEffect>(['EFFECT_ALLOW', 'EFFECT_DENY']);
const VALID_PLAN_KINDS = new Set<CerbosPlanKind>([
  'KIND_ALWAYS_ALLOWED',
  'KIND_ALWAYS_DENIED',
  'KIND_CONDITIONAL',
  'ALWAYS_ALLOWED',
  'ALWAYS_DENIED',
  'CONDITIONAL',
]);
const LAYER1_SLICE_ACTIONS = new Set([
  'view_menu',
  'view_summary',
  'view_agg_cube',
  'view_project_board',
  'view_calendar',
]);
const MAX_POLICY_CONDITION_DEPTH = 32;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isScalarConditionValue(value: unknown): value is string | number | boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function getOwnValue(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || !Object.hasOwn(record, key)) {
    return undefined;
  }
  return record[key];
}

function hasOwnKey(record: unknown, key: string): boolean {
  return isPlainRecord(record) && Object.hasOwn(record, key);
}

function validateCondition(cond: unknown, depth: number, path: string): asserts cond is DeclarativeCondition {
  if (depth > MAX_POLICY_CONDITION_DEPTH) {
    throw new InvalidPolicyDefinitionError(
      `Policy condition at ${path} exceeds max depth (${MAX_POLICY_CONDITION_DEPTH})`,
    );
  }
  if (!isPlainRecord(cond) || typeof cond.kind !== 'string') {
    throw new InvalidPolicyDefinitionError(`Invalid condition object at ${path}`);
  }

  switch (cond.kind) {
    case 'always':
    case 'never':
      return;
    case 'all':
    case 'any': {
      if (!Array.isArray(cond.of) || cond.of.length === 0) {
        throw new InvalidPolicyDefinitionError(`Condition "${cond.kind}" at ${path} requires non-empty "of" array`);
      }
      for (let i = 0; i < cond.of.length; i += 1) {
        validateCondition(cond.of[i], depth + 1, `${path}.of[${i}]`);
      }
      return;
    }
    case 'not':
      validateCondition(cond.of, depth + 1, `${path}.of`);
      return;
    case 'principal_attr_eq':
    case 'resource_attr_eq':
    case 'resource_attr_ne':
      if (typeof cond.attr !== 'string' || cond.attr.length === 0) {
        throw new InvalidPolicyDefinitionError(`Condition "${cond.kind}" at ${path} requires non-empty "attr"`);
      }
      if (!isScalarConditionValue(cond.value)) {
        throw new InvalidPolicyDefinitionError(`Condition "${cond.kind}" at ${path} requires scalar "value"`);
      }
      return;
    case 'principal_custom_eq':
      if (typeof cond.key !== 'string' || cond.key.length === 0) {
        throw new InvalidPolicyDefinitionError(`Condition "principal_custom_eq" at ${path} requires non-empty "key"`);
      }
      if (!isScalarConditionValue(cond.value)) {
        throw new InvalidPolicyDefinitionError(`Condition "principal_custom_eq" at ${path} requires scalar "value"`);
      }
      return;
    case 'principal_custom_includes':
      if (typeof cond.key !== 'string' || cond.key.length === 0) {
        throw new InvalidPolicyDefinitionError(`Condition "principal_custom_includes" at ${path} requires non-empty "key"`);
      }
      if (typeof cond.value !== 'string') {
        throw new InvalidPolicyDefinitionError(`Condition "principal_custom_includes" at ${path} requires string "value"`);
      }
      return;
    case 'resource_attr_eq_principal_attr':
    case 'resource_attr_in_principal_list':
      if (typeof cond.resourceAttr !== 'string' || cond.resourceAttr.length === 0) {
        throw new InvalidPolicyDefinitionError(`Condition "${cond.kind}" at ${path} requires non-empty "resourceAttr"`);
      }
      if (typeof cond.principalAttr !== 'string' || cond.principalAttr.length === 0) {
        throw new InvalidPolicyDefinitionError(`Condition "${cond.kind}" at ${path} requires non-empty "principalAttr"`);
      }
      return;
    case 'resource_attr_in_principal_custom_list':
      if (typeof cond.resourceAttr !== 'string' || cond.resourceAttr.length === 0) {
        throw new InvalidPolicyDefinitionError(`Condition "resource_attr_in_principal_custom_list" at ${path} requires non-empty "resourceAttr"`);
      }
      if (typeof cond.customKey !== 'string' || cond.customKey.length === 0) {
        throw new InvalidPolicyDefinitionError(`Condition "resource_attr_in_principal_custom_list" at ${path} requires non-empty "customKey"`);
      }
      return;
    case 'resource_attr_eq_principal_id':
    case 'resource_attr_is_not_null':
      if (cond.kind === 'resource_attr_is_not_null') {
        if (typeof cond.attr !== 'string' || cond.attr.length === 0) {
          throw new InvalidPolicyDefinitionError(`Condition "resource_attr_is_not_null" at ${path} requires non-empty "attr"`);
        }
        return;
      }
      if (typeof cond.resourceAttr !== 'string' || cond.resourceAttr.length === 0) {
        throw new InvalidPolicyDefinitionError(`Condition "resource_attr_eq_principal_id" at ${path} requires non-empty "resourceAttr"`);
      }
      return;
    default:
      throw new InvalidPolicyDefinitionError(`Unknown condition kind "${cond.kind}" at ${path}`);
  }
}

export function validateDeclarativePolicy(policy: unknown): DeclarativeCerbosPolicy {
  if (!isPlainRecord(policy)) {
    throw new InvalidPolicyDefinitionError('Policy must be a plain object');
  }
  if (typeof policy.id !== 'string' || policy.id.trim().length === 0) {
    throw new InvalidPolicyDefinitionError('Policy requires non-empty string "id"');
  }
  if (policy.kind !== 'resource') {
    throw new InvalidPolicyDefinitionError(`Policy "${policy.id}" must have kind === "resource"`);
  }
  if (typeof policy.resource !== 'string' || policy.resource.trim().length === 0) {
    throw new InvalidPolicyDefinitionError(`Policy "${policy.id}" requires non-empty string "resource"`);
  }
  if (typeof policy.version !== 'string' || policy.version.trim().length === 0) {
    throw new InvalidPolicyDefinitionError(`Policy "${policy.id}" requires non-empty string "version"`);
  }
  if (policy.layer !== 'layer1_summary' && policy.layer !== 'layer2_row') {
    throw new InvalidPolicyDefinitionError(
      `Policy "${policy.id}" must specify layer "layer1_summary" or "layer2_row"`,
    );
  }
  if (!Array.isArray(policy.rules)) {
    throw new InvalidPolicyDefinitionError(`Policy "${policy.id}" requires a "rules" array`);
  }

  const validatedRules: DeclarativePolicyRule[] = [];
  for (let i = 0; i < policy.rules.length; i += 1) {
    const rule = policy.rules[i];
    if (!isPlainRecord(rule)) {
      throw new InvalidPolicyDefinitionError(`Policy "${policy.id}" rule[${i}] must be an object`);
    }
    if (
      !Array.isArray(rule.actions) ||
      rule.actions.length === 0 ||
      !rule.actions.every((a): a is string => typeof a === 'string' && a.length > 0)
    ) {
      throw new InvalidPolicyDefinitionError(
        `Policy "${policy.id}" rule[${i}] requires a non-empty string array "actions"`,
      );
    }
    if (typeof rule.effect !== 'string' || !VALID_EFFECTS.has(rule.effect as CerbosEffect)) {
      throw new InvalidPolicyDefinitionError(
        `Policy "${policy.id}" rule[${i}] has invalid effect "${String(rule.effect)}"`,
      );
    }
    if (
      !Array.isArray(rule.roles) ||
      rule.roles.length === 0 ||
      !rule.roles.every((r): r is PlatformRole => typeof r === 'string' && VALID_ROLES.has(r as PlatformRole))
    ) {
      throw new InvalidPolicyDefinitionError(
        `Policy "${policy.id}" rule[${i}] requires valid platform roles`,
      );
    }
    if (rule.condition !== undefined) {
      validateCondition(rule.condition, 1, `rules[${i}].condition`);
    }
    validatedRules.push({
      ...(typeof rule.id === 'string' ? { id: rule.id } : {}),
      actions: rule.actions,
      effect: rule.effect as CerbosEffect,
      roles: rule.roles,
      ...(rule.condition !== undefined ? { condition: rule.condition } : {}),
    });
  }

  return {
    id: policy.id,
    kind: policy.kind,
    resource: policy.resource,
    version: policy.version,
    ...(typeof policy.scope === 'string' ? { scope: policy.scope } : {}),
    ...(typeof policy.description === 'string' ? { description: policy.description } : {}),
    ...(typeof policy.disabled === 'boolean' ? { disabled: policy.disabled } : {}),
    layer: policy.layer,
    rules: validatedRules,
  };
}

type PartialCondition =
  | { readonly kind: 'const'; readonly value: boolean }
  | { readonly kind: 'ast'; readonly operand: CerbosOperand };

function evalConditionConcrete(
  cond: DeclarativeCondition,
  principal: CerbosPrincipal,
  resourceAttr: Readonly<Record<string, unknown>> | undefined,
): boolean {
  switch (cond.kind) {
    case 'always':
      return true;
    case 'never':
      return false;
    case 'all':
      return cond.of.every((child) => evalConditionConcrete(child, principal, resourceAttr));
    case 'any':
      return cond.of.some((child) => evalConditionConcrete(child, principal, resourceAttr));
    case 'not':
      return !evalConditionConcrete(cond.of, principal, resourceAttr);
    case 'principal_attr_eq':
      return getOwnValue(principal.attr, cond.attr) === cond.value;
    case 'principal_custom_eq':
      return getOwnValue(principal.attr.custom, cond.key) === cond.value;
    case 'principal_custom_includes': {
      const list = getOwnValue(principal.attr.custom, cond.key);
      return Array.isArray(list) && list.includes(cond.value);
    }
    case 'resource_attr_eq':
      return hasOwnKey(resourceAttr, cond.attr) && resourceAttr![cond.attr] === cond.value;
    case 'resource_attr_ne':
      return hasOwnKey(resourceAttr, cond.attr) && resourceAttr![cond.attr] !== cond.value;
    case 'resource_attr_is_not_null':
      return (
        hasOwnKey(resourceAttr, cond.attr) &&
        resourceAttr![cond.attr] !== undefined &&
        resourceAttr![cond.attr] !== null
      );
    case 'resource_attr_eq_principal_attr': {
      const pVal = getOwnValue(principal.attr, cond.principalAttr);
      return (
        isScalarConditionValue(pVal) &&
        hasOwnKey(resourceAttr, cond.resourceAttr) &&
        resourceAttr![cond.resourceAttr] === pVal
      );
    }
    case 'resource_attr_eq_principal_id':
      return hasOwnKey(resourceAttr, cond.resourceAttr) && resourceAttr![cond.resourceAttr] === principal.id;
    case 'resource_attr_in_principal_list': {
      const list = getOwnValue(principal.attr, cond.principalAttr);
      if (!Array.isArray(list)) {
        return false;
      }
      if (list.includes('*')) {
        return true;
      }
      return hasOwnKey(resourceAttr, cond.resourceAttr) && list.includes(resourceAttr![cond.resourceAttr]);
    }
    case 'resource_attr_in_principal_custom_list': {
      const list = getOwnValue(principal.attr.custom, cond.customKey);
      if (!Array.isArray(list)) {
        return false;
      }
      if (list.includes('*')) {
        return true;
      }
      return hasOwnKey(resourceAttr, cond.resourceAttr) && list.includes(resourceAttr![cond.resourceAttr]);
    }
  }
}

function partialEvalListMembership(
  list: unknown,
  resourceAttrName: string,
  knownResourceAttr: Readonly<Record<string, unknown>> | undefined,
): PartialCondition {
  if (!Array.isArray(list)) {
    return { kind: 'const', value: false };
  }
  if (list.includes('*')) {
    return { kind: 'const', value: true };
  }
  const scalarItems = list.filter((item) => isScalarConditionValue(item));
  if (scalarItems.length === 0) {
    return { kind: 'const', value: false };
  }
  if (hasOwnKey(knownResourceAttr, resourceAttrName)) {
    return { kind: 'const', value: scalarItems.includes(knownResourceAttr![resourceAttrName] as string | number | boolean) };
  }
  return {
    kind: 'ast',
    operand: {
      expression: {
        operator: 'in',
        operands: [
          { variable: `request.resource.attr.${resourceAttrName}` },
          { value: [...scalarItems] },
        ],
      },
    },
  };
}

function partialEvalCondition(
  cond: DeclarativeCondition,
  principal: CerbosPrincipal,
  knownResourceAttr: Readonly<Record<string, unknown>> | undefined,
): PartialCondition {
  switch (cond.kind) {
    case 'always':
      return { kind: 'const', value: true };
    case 'never':
      return { kind: 'const', value: false };
    case 'principal_attr_eq':
      return { kind: 'const', value: getOwnValue(principal.attr, cond.attr) === cond.value };
    case 'principal_custom_eq':
      return { kind: 'const', value: getOwnValue(principal.attr.custom, cond.key) === cond.value };
    case 'principal_custom_includes': {
      const list = getOwnValue(principal.attr.custom, cond.key);
      return { kind: 'const', value: Array.isArray(list) && list.includes(cond.value) };
    }
    case 'resource_attr_eq':
      if (hasOwnKey(knownResourceAttr, cond.attr)) {
        return { kind: 'const', value: knownResourceAttr![cond.attr] === cond.value };
      }
      return {
        kind: 'ast',
        operand: {
          expression: {
            operator: 'eq',
            operands: [{ variable: `request.resource.attr.${cond.attr}` }, { value: cond.value }],
          },
        },
      };
    case 'resource_attr_ne':
      if (hasOwnKey(knownResourceAttr, cond.attr)) {
        return { kind: 'const', value: knownResourceAttr![cond.attr] !== cond.value };
      }
      return {
        kind: 'ast',
        operand: {
          expression: {
            operator: 'ne',
            operands: [{ variable: `request.resource.attr.${cond.attr}` }, { value: cond.value }],
          },
        },
      };
    case 'resource_attr_is_not_null':
      if (hasOwnKey(knownResourceAttr, cond.attr)) {
        const val = knownResourceAttr![cond.attr];
        return { kind: 'const', value: val !== undefined && val !== null };
      }
      return {
        kind: 'ast',
        operand: {
          expression: {
            operator: 'isSet',
            operands: [{ variable: `request.resource.attr.${cond.attr}` }],
          },
        },
      };
    case 'resource_attr_eq_principal_attr': {
      const pVal = getOwnValue(principal.attr, cond.principalAttr);
      if (!isScalarConditionValue(pVal)) {
        return { kind: 'const', value: false };
      }
      if (hasOwnKey(knownResourceAttr, cond.resourceAttr)) {
        return { kind: 'const', value: knownResourceAttr![cond.resourceAttr] === pVal };
      }
      return {
        kind: 'ast',
        operand: {
          expression: {
            operator: 'eq',
            operands: [{ variable: `request.resource.attr.${cond.resourceAttr}` }, { value: pVal }],
          },
        },
      };
    }
    case 'resource_attr_eq_principal_id':
      if (hasOwnKey(knownResourceAttr, cond.resourceAttr)) {
        return { kind: 'const', value: knownResourceAttr![cond.resourceAttr] === principal.id };
      }
      return {
        kind: 'ast',
        operand: {
          expression: {
            operator: 'eq',
            operands: [{ variable: `request.resource.attr.${cond.resourceAttr}` }, { value: principal.id }],
          },
        },
      };
    case 'resource_attr_in_principal_list':
      return partialEvalListMembership(
        getOwnValue(principal.attr, cond.principalAttr),
        cond.resourceAttr,
        knownResourceAttr,
      );
    case 'resource_attr_in_principal_custom_list':
      return partialEvalListMembership(
        getOwnValue(principal.attr.custom, cond.customKey),
        cond.resourceAttr,
        knownResourceAttr,
      );
    case 'all': {
      const astTerms: CerbosOperand[] = [];
      for (const child of cond.of) {
        const evaluated = partialEvalCondition(child, principal, knownResourceAttr);
        if (evaluated.kind === 'const') {
          if (!evaluated.value) {
            return { kind: 'const', value: false };
          }
        } else {
          astTerms.push(evaluated.operand);
        }
      }
      if (astTerms.length === 0) {
        return { kind: 'const', value: true };
      }
      if (astTerms.length === 1) {
        return { kind: 'ast', operand: astTerms[0]! };
      }
      return { kind: 'ast', operand: { expression: { operator: 'and', operands: astTerms } } };
    }
    case 'any': {
      const astTerms: CerbosOperand[] = [];
      for (const child of cond.of) {
        const evaluated = partialEvalCondition(child, principal, knownResourceAttr);
        if (evaluated.kind === 'const') {
          if (evaluated.value) {
            return { kind: 'const', value: true };
          }
        } else {
          astTerms.push(evaluated.operand);
        }
      }
      if (astTerms.length === 0) {
        return { kind: 'const', value: false };
      }
      if (astTerms.length === 1) {
        return { kind: 'ast', operand: astTerms[0]! };
      }
      return { kind: 'ast', operand: { expression: { operator: 'or', operands: astTerms } } };
    }
    case 'not': {
      const evaluated = partialEvalCondition(cond.of, principal, knownResourceAttr);
      if (evaluated.kind === 'const') {
        return { kind: 'const', value: !evaluated.value };
      }
      return {
        kind: 'ast',
        operand: { expression: { operator: 'not', operands: [evaluated.operand] } },
      };
    }
  }
}

function combineOrPartials(terms: readonly PartialCondition[]): PartialCondition {
  const astTerms: CerbosOperand[] = [];
  for (const term of terms) {
    if (term.kind === 'const') {
      if (term.value) {
        return { kind: 'const', value: true };
      }
    } else {
      astTerms.push(term.operand);
    }
  }
  if (astTerms.length === 0) {
    return { kind: 'const', value: false };
  }
  if (astTerms.length === 1) {
    return { kind: 'ast', operand: astTerms[0]! };
  }
  return { kind: 'ast', operand: { expression: { operator: 'or', operands: astTerms } } };
}

export function isPrincipalPermitted(principal: CerbosPrincipal | undefined): principal is CerbosPrincipal {
  return (
    principal !== undefined &&
    typeof principal.id === 'string' &&
    principal.id.length > 0 &&
    Array.isArray(principal.roles) &&
    principal.roles.length > 0 &&
    isPlainRecord(principal.attr) &&
    principal.attr.status === 'active'
  );
}

export class LocalCerbosPolicyEngine implements CerbosService {
  readonly mode = 'local' as const;
  private readonly policies = new Map<string, DeclarativeCerbosPolicy>();

  constructor(initialPolicies: readonly DeclarativeCerbosPolicy[] = DEFAULT_PLATFORM_POLICIES) {
    this.replacePolicies(initialPolicies);
  }

  replacePolicies(policies: readonly DeclarativeCerbosPolicy[]): void {
    const validated = policies.map((p) => validateDeclarativePolicy(p));
    this.policies.clear();
    for (const p of validated) {
      this.policies.set(p.id, p);
    }
  }

  async upsertPolicies(policies: readonly DeclarativeCerbosPolicy[]): Promise<void> {
    const validated = policies.map((p) => validateDeclarativePolicy(p));
    for (const p of validated) {
      this.policies.set(p.id, p);
    }
  }

  listPolicies(): readonly DeclarativeCerbosPolicy[] {
    return Array.from(this.policies.values());
  }

  private collectMatchingRules(
    resourceKind: string,
    action: string,
    roles: readonly PlatformRole[],
  ): DeclarativePolicyRule[] {
    const roleSet = new Set(roles);
    const matching: DeclarativePolicyRule[] = [];
    for (const policy of this.policies.values()) {
      if (policy.disabled || policy.resource !== resourceKind) {
        continue;
      }
      for (const rule of policy.rules) {
        const actionMatches = rule.actions.includes('*') || rule.actions.includes(action);
        const roleMatches = rule.roles.some((r) => roleSet.has(r));
        if (actionMatches && roleMatches) {
          matching.push(rule);
        }
      }
    }
    return matching;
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

    for (const action of req.actions) {
      const rules = this.collectMatchingRules(req.resource.kind, action, req.principal.roles);
      let denied = false;
      let allowed = false;
      for (const rule of rules) {
        const matches = rule.condition
          ? evalConditionConcrete(rule.condition, req.principal, req.resource.attr)
          : true;
        if (!matches) {
          continue;
        }
        if (rule.effect === 'EFFECT_DENY') {
          denied = true;
          break;
        }
        allowed = true;
      }
      actionsResult[action] = !denied && allowed ? 'EFFECT_ALLOW' : 'EFFECT_DENY';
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

    const rules = this.collectMatchingRules(req.resource.kind, req.action, req.principal.roles);
    if (rules.length === 0) {
      return { kind: 'KIND_ALWAYS_DENIED' };
    }

    const allowTerms: PartialCondition[] = [];
    const denyTerms: PartialCondition[] = [];

    for (const rule of rules) {
      const partial: PartialCondition = rule.condition
        ? partialEvalCondition(rule.condition, req.principal, req.resource.attr)
        : { kind: 'const', value: true };
      if (rule.effect === 'EFFECT_DENY') {
        denyTerms.push(partial);
      } else {
        allowTerms.push(partial);
      }
    }

    const combinedAllow = combineOrPartials(allowTerms);
    if (combinedAllow.kind === 'const' && !combinedAllow.value) {
      return { kind: 'KIND_ALWAYS_DENIED' };
    }

    const combinedDeny = combineOrPartials(denyTerms);
    if (combinedDeny.kind === 'const') {
      if (combinedDeny.value) {
        return { kind: 'KIND_ALWAYS_DENIED' };
      }
      if (combinedAllow.kind === 'const') {
        return { kind: 'KIND_ALWAYS_ALLOWED' };
      }
      return { kind: 'KIND_CONDITIONAL', condition: combinedAllow.operand };
    }

    const notDenyOperand: CerbosOperand = {
      expression: { operator: 'not', operands: [combinedDeny.operand] },
    };

    if (combinedAllow.kind === 'const') {
      return { kind: 'KIND_CONDITIONAL', condition: notDenyOperand };
    }

    return {
      kind: 'KIND_CONDITIONAL',
      condition: {
        expression: {
          operator: 'and',
          operands: [combinedAllow.operand, notDenyOperand],
        },
      },
    };
  }

  async healthCheck(): Promise<CerbosHealthStatus> {
    return {
      ok: true,
      mode: 'local',
      detail: `${this.policies.size} declarative policies active`,
    };
  }
}

export interface HttpCerbosClientOptions {
  readonly endpoint: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly getAdminAuthHeader?: () => string | undefined;
}

function toCelLiteral(value: string | number | boolean): string {
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  return String(value);
}

function celAttrExpr(root: 'P.attr' | 'P.attr.custom' | 'R.attr', attr: string): string {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(attr)
    ? `${root}.${attr}`
    : `${root}[${JSON.stringify(attr)}]`;
}

function conditionToCel(cond: DeclarativeCondition): string {
  switch (cond.kind) {
    case 'always':
      return 'true';
    case 'never':
      return 'false';
    case 'all':
      return `(${cond.of.map((c) => conditionToCel(c)).join(' && ')})`;
    case 'any':
      return `(${cond.of.map((c) => conditionToCel(c)).join(' || ')})`;
    case 'not':
      return `!(${conditionToCel(cond.of)})`;
    case 'principal_attr_eq':
      return `${celAttrExpr('P.attr', cond.attr)} == ${toCelLiteral(cond.value)}`;
    case 'principal_custom_eq':
      return `${celAttrExpr('P.attr.custom', cond.key)} == ${toCelLiteral(cond.value)}`;
    case 'principal_custom_includes':
      return `${toCelLiteral(cond.value)} in ${celAttrExpr('P.attr.custom', cond.key)}`;
    case 'resource_attr_eq':
      return `has(${celAttrExpr('R.attr', cond.attr)}) && ${celAttrExpr('R.attr', cond.attr)} == ${toCelLiteral(cond.value)}`;
    case 'resource_attr_ne':
      return `has(${celAttrExpr('R.attr', cond.attr)}) && ${celAttrExpr('R.attr', cond.attr)} != ${toCelLiteral(cond.value)}`;
    case 'resource_attr_is_not_null':
      return `has(${celAttrExpr('R.attr', cond.attr)})`;
    case 'resource_attr_eq_principal_attr':
      return `has(${celAttrExpr('R.attr', cond.resourceAttr)}) && ${celAttrExpr('R.attr', cond.resourceAttr)} == ${celAttrExpr('P.attr', cond.principalAttr)}`;
    case 'resource_attr_in_principal_list':
      return `("*" in ${celAttrExpr('P.attr', cond.principalAttr)} || (has(${celAttrExpr('R.attr', cond.resourceAttr)}) && ${celAttrExpr('R.attr', cond.resourceAttr)} in ${celAttrExpr('P.attr', cond.principalAttr)}))`;
    case 'resource_attr_in_principal_custom_list':
      return `("*" in ${celAttrExpr('P.attr.custom', cond.customKey)} || (has(${celAttrExpr('R.attr', cond.resourceAttr)}) && ${celAttrExpr('R.attr', cond.resourceAttr)} in ${celAttrExpr('P.attr.custom', cond.customKey)}))`;
    case 'resource_attr_eq_principal_id':
      return `has(${celAttrExpr('R.attr', cond.resourceAttr)}) && ${celAttrExpr('R.attr', cond.resourceAttr)} == P.id`;
  }
}

export interface CerbosV1AdminPolicyPayload {
  readonly apiVersion: 'api.cerbos.dev/v1';
  readonly description?: string;
  readonly disabled?: boolean;
  readonly resourcePolicy: {
    readonly version: string;
    readonly resource: string;
    readonly scope?: string;
    readonly rules: readonly {
      readonly actions: readonly string[];
      readonly effect: CerbosEffect;
      readonly roles: readonly PlatformRole[];
      readonly condition?: { readonly match: { readonly expr: string } };
    }[];
  };
}

export function serializePolicyToCerbosV1(
  policy: DeclarativeCerbosPolicy,
): CerbosV1AdminPolicyPayload {
  const validated = validateDeclarativePolicy(policy);
  return {
    apiVersion: 'api.cerbos.dev/v1',
    ...(validated.description !== undefined ? { description: validated.description } : {}),
    ...(validated.disabled !== undefined ? { disabled: validated.disabled } : {}),
    resourcePolicy: {
      version: validated.version,
      resource: validated.resource,
      ...(validated.scope !== undefined ? { scope: validated.scope } : {}),
      rules: validated.rules.map((rule) => ({
        actions: [...rule.actions],
        effect: rule.effect,
        roles: [...rule.roles],
        ...(rule.condition !== undefined
          ? { condition: { match: { expr: conditionToCel(rule.condition) } } }
          : {}),
      })),
    },
  };
}

function parseCerbosOperand(raw: unknown, depth = 0): CerbosOperand {
  if (depth > MAX_POLICY_CONDITION_DEPTH || !isPlainRecord(raw)) {
    throw new CerbosUnavailableError('Cerbos /api/plan/resources returned invalid condition AST');
  }
  const hasExpression = raw.expression !== undefined;
  const hasVariable = raw.variable !== undefined;
  const hasValue = Object.hasOwn(raw, 'value') && raw.value !== undefined;
  if (Number(hasExpression) + Number(hasVariable) + Number(hasValue) !== 1) {
    throw new CerbosUnavailableError('Cerbos /api/plan/resources returned invalid condition operand');
  }
  if (hasExpression) {
    if (
      !isPlainRecord(raw.expression) ||
      typeof raw.expression.operator !== 'string' ||
      !Array.isArray(raw.expression.operands)
    ) {
      throw new CerbosUnavailableError('Cerbos /api/plan/resources returned invalid condition expression');
    }
    return {
      expression: {
        operator: raw.expression.operator,
        operands: raw.expression.operands.map((op) => parseCerbosOperand(op, depth + 1)),
      },
    };
  }
  if (hasVariable) {
    if (typeof raw.variable !== 'string' || raw.variable.length === 0) {
      throw new CerbosUnavailableError('Cerbos /api/plan/resources returned invalid condition variable');
    }
    return { variable: raw.variable };
  }
  return { value: raw.value };
}

export class HttpCerbosClient implements CerbosService {
  readonly mode = 'http' as const;
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly getAdminAuthHeader?: () => string | undefined;

  constructor(options: HttpCerbosClientOptions) {
    let parsed: URL;
    try {
      parsed = new URL(options.endpoint);
    } catch {
      throw new CerbosUnavailableError('Invalid Cerbos HTTP endpoint URL');
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
      throw new CerbosUnavailableError('Cerbos HTTP endpoint must use http or https protocol');
    }
    this.endpoint = parsed.toString().replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.getAdminAuthHeader = options.getAdminAuthHeader;
  }

  private async requestJson(
    path: string,
    init: {
      readonly method: 'GET' | 'POST' | 'PUT';
      readonly body?: unknown;
      readonly headers?: Record<string, string>;
    },
  ): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.endpoint}${path}`, {
        method: init.method,
        headers: {
          ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new CerbosUnavailableError(`Cerbos PDP request failed (${path}): ${msg}`);
    }

    if (!res.ok) {
      throw new CerbosUnavailableError(`Cerbos PDP returned HTTP ${res.status} for ${path}`);
    }

    try {
      return (await res.json()) as unknown;
    } catch {
      throw new CerbosUnavailableError(`Cerbos PDP returned malformed JSON for ${path}`);
    }
  }

  async checkResources(req: CerbosCheckRequest): Promise<CerbosCheckResponse> {
    const raw = await this.requestJson('/api/check/resources', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        principal: req.principal,
        resources: [
          {
            resource: {
              kind: req.resource.kind,
              id: req.resource.id ?? req.resource.kind,
              attr: req.resource.attr ?? {},
            },
            actions: [...req.actions],
          },
        ],
      },
    });

    if (!isPlainRecord(raw) || !Array.isArray(raw.results) || raw.results.length === 0) {
      throw new CerbosUnavailableError('Cerbos /api/check/resources response missing results');
    }
    const first = raw.results[0];
    if (!isPlainRecord(first) || !isPlainRecord(first.actions)) {
      throw new CerbosUnavailableError('Cerbos /api/check/resources response missing actions map');
    }

    const actions: Record<string, CerbosEffect> = {};
    for (const action of req.actions) {
      const effect = Object.hasOwn(first.actions, action) ? first.actions[action] : undefined;
      if (effect !== 'EFFECT_ALLOW' && effect !== 'EFFECT_DENY') {
        throw new CerbosUnavailableError(
          `Cerbos /api/check/resources missing valid effect for action "${action}"`,
        );
      }
      actions[action] = effect;
    }

    return {
      resourceKind: req.resource.kind,
      ...(req.resource.id !== undefined ? { resourceId: req.resource.id } : {}),
      actions,
    };
  }

  async planResources(req: CerbosPlanRequest): Promise<CerbosPlanInput> {
    const raw = await this.requestJson('/api/plan/resources', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        principal: req.principal,
        resource: {
          kind: req.resource.kind,
          attr: req.resource.attr ?? {},
        },
        action: req.action,
      },
    });

    if (!isPlainRecord(raw) || !isPlainRecord(raw.filter)) {
      throw new CerbosUnavailableError('Cerbos /api/plan/resources response missing filter');
    }
    const kind = raw.filter.kind;
    if (typeof kind !== 'string' || !VALID_PLAN_KINDS.has(kind as CerbosPlanKind)) {
      throw new CerbosUnavailableError(
        `Cerbos /api/plan/resources returned unknown filter.kind "${String(kind)}"`,
      );
    }

    if (kind === 'KIND_CONDITIONAL' || kind === 'CONDITIONAL') {
      if (!isPlainRecord(raw.filter.condition)) {
        throw new CerbosUnavailableError(
          'Cerbos /api/plan/resources returned conditional filter without condition AST',
        );
      }
      return {
        kind: kind as CerbosPlanKind,
        condition: parseCerbosOperand(raw.filter.condition),
      };
    }

    return { kind: kind as CerbosPlanKind };
  }

  async upsertPolicies(policies: readonly DeclarativeCerbosPolicy[]): Promise<void> {
    const serialized = policies.map((p) => serializePolicyToCerbosV1(p));
    const authHeader = this.getAdminAuthHeader?.();
    await this.requestJson('/admin/policy', {
      method: 'PUT',
      body: { policies: serialized },
      headers: authHeader ? { authorization: authHeader } : undefined,
    });
  }

  async healthCheck(): Promise<CerbosHealthStatus> {
    try {
      const res = await this.fetchImpl(`${this.endpoint}/_cerbos/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        return { ok: false, mode: 'http', detail: `HTTP ${res.status}` };
      }
      return { ok: true, mode: 'http' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, mode: 'http', detail: msg };
    }
  }
}

export interface ManifestAuthzResult {
  readonly layer1: UiPermissionsSummary;
  readonly layer2: Readonly<Record<string, CompiledDuckDbWhere>>;
  readonly slices: readonly SliceAuthzSummary[];
  readonly plans?: Readonly<Record<string, CerbosPlanInput>>;
  /** Plan-level compiled WHERE prior to V3 RLS intersection (for schema-adapted Parquet pruning). */
  readonly baseSliceWheres?: Readonly<Record<string, CompiledDuckDbWhere>>;
}

export interface EvaluateDrilldownOptions {
  readonly isPublicDashboard?: boolean;
  readonly clientPlan?: CerbosPlanInput;
  readonly action?: string;
  readonly resourceAttr?: Readonly<Record<string, unknown>>;
  readonly compileOptions?: CompileCerbosWhereOptions;
}

export interface DrilldownAuthzResult {
  readonly allowed: boolean;
  readonly publicDrilldownBlocked: boolean;
  readonly compiledWhere: CompiledDuckDbWhere;
  /** Plan-level compiled WHERE prior to V3 RLS intersection (for schema-adapted Parquet pruning). */
  readonly basePlanWhere?: CompiledDuckDbWhere;
  readonly v3RlsApplied?: boolean;
  readonly plan: CerbosPlanInput;
}

export class TwoLayerAuthorizer {
  constructor(private readonly cerbos: CerbosService) {}

  async evaluateManifestAuthz(
    principal: CerbosPrincipal,
    slices: readonly SliceDescriptor[],
    whitelists: ColumnWhitelist,
    knownMenus?: readonly string[],
  ): Promise<ManifestAuthzResult> {
    let allowedMenus: string[] = [];
    if (knownMenus && knownMenus.length > 0) {
      const menuChecks = await Promise.all(
        knownMenus.map(async (menuCode) => {
          const check = await this.cerbos.checkResources({
            principal,
            resource: { kind: 'bi_dashboard', id: menuCode, attr: { menu_code: menuCode } },
            actions: ['view_menu'],
          });
          return check.actions.view_menu === 'EFFECT_ALLOW' ? menuCode : null;
        }),
      );
      allowedMenus = menuChecks.filter((m): m is string => m !== null);
    } else if (principal.attr.allowed_menus.includes('*')) {
      const wildcardCheck = await this.cerbos.checkResources({
        principal,
        resource: { kind: 'bi_dashboard', id: 'default', attr: { menu_code: '*' } },
        actions: ['view_menu'],
      });
      allowedMenus = wildcardCheck.actions.view_menu === 'EFFECT_ALLOW' ? ['*'] : [];
    } else {
      const menuChecks = await Promise.all(
        principal.attr.allowed_menus.map(async (menuCode) => {
          const check = await this.cerbos.checkResources({
            principal,
            resource: { kind: 'bi_dashboard', id: menuCode, attr: { menu_code: menuCode } },
            actions: ['view_menu'],
          });
          return check.actions.view_menu === 'EFFECT_ALLOW' ? menuCode : null;
        }),
      );
      allowedMenus = menuChecks.filter((m): m is string => m !== null);
    }

    const drilldownGate = await this.cerbos.checkResources({
      principal,
      resource: { kind: 'bi_dashboard', attr: { is_public_dashboard: false } },
      actions: ['drilldown_from_board', 'view_detail'],
    });
    const canDrilldownFromBoard = drilldownGate.actions.drilldown_from_board === 'EFFECT_ALLOW';
    const canViewDetailLayer1 =
      canDrilldownFromBoard && drilldownGate.actions.view_detail === 'EFFECT_ALLOW';

    const layer2Map: Record<string, CompiledDuckDbWhere> = {};
    const sliceSummaries: SliceAuthzSummary[] = [];
    const planBySlice: Record<string, CerbosPlanInput> = {};
    const baseSliceWheres: Record<string, CompiledDuckDbWhere> = {};
    const maybeV3Compiler = this.cerbos as {
      readonly hasDeclarativePolicyForResource?: (resourceKind: string) => boolean;
      readonly compileLayer2TargetWhere?: (input: {
        readonly targetKind: string;
        readonly sliceName?: string;
        readonly principal: CerbosPrincipal;
        readonly baseWhere: CompiledDuckDbWhere;
      }) => CompiledDuckDbWhere | null;
    };
    const hasLayer2V3Compiler = typeof maybeV3Compiler.compileLayer2TargetWhere === 'function';
    let anyLayer2DeclarativePolicy = false;

    for (const slice of slices) {
      const isLayer1Slice =
        slice.layer !== 'layer2_row' &&
        (slice.layer === 'layer1_summary' || LAYER1_SLICE_ACTIONS.has(slice.cerbosAction));
      if (isLayer1Slice) {
        const plan = await this.cerbos.planResources({
          principal,
          resource: { kind: slice.cerbosResource || 'bi_dashboard' },
          action: slice.cerbosAction,
        });
        const compiledWhere = compileCerbosPlanToDuckDbWhere(plan, slice.targetKind, whitelists);
        planBySlice[slice.name] = plan;
        baseSliceWheres[slice.name] = compiledWhere;
        sliceSummaries.push({
          name: slice.name,
          wave: slice.wave,
          layer: 'layer1_summary',
          targetKind: slice.targetKind,
          allowed: compiledWhere.allowed,
          compiledWhere,
        });
      } else if (!canViewDetailLayer1) {
        const deniedWhere: CompiledDuckDbWhere = { allowed: false, sql: '1 = 0', params: [] };
        layer2Map[slice.targetKind] = deniedWhere;
        planBySlice[slice.name] = { kind: 'KIND_ALWAYS_DENIED' };
        baseSliceWheres[slice.name] = deniedWhere;
        sliceSummaries.push({
          name: slice.name,
          wave: slice.wave,
          layer: 'layer2_row',
          targetKind: slice.targetKind,
          allowed: false,
          compiledWhere: deniedWhere,
        });
      } else {
        const action = slice.cerbosAction === 'view_detail' || !slice.cerbosAction
          ? 'view_detail'
          : slice.cerbosAction;
        const plan = await this.cerbos.planResources({
          principal,
          resource: { kind: slice.targetKind },
          action,
        });
        const planWhere = compileCerbosPlanToDuckDbWhere(plan, slice.targetKind, whitelists);
        baseSliceWheres[slice.name] = planWhere;
        if (maybeV3Compiler.hasDeclarativePolicyForResource?.(slice.targetKind)) {
          anyLayer2DeclarativePolicy = true;
        }
        const sliceV3Where =
          planWhere.allowed && hasLayer2V3Compiler
            ? maybeV3Compiler.compileLayer2TargetWhere!({
                targetKind: slice.targetKind,
                sliceName: slice.name,
                principal,
                baseWhere: planWhere,
              })
            : null;
        const effectiveSliceWhere = sliceV3Where ?? planWhere;
        const sliceAllowed =
          planWhere.allowed &&
          effectiveSliceWhere.allowed &&
          effectiveSliceWhere.sql.trim() !== '1 = 0';
        const finalSliceWhere: CompiledDuckDbWhere = sliceAllowed
          ? effectiveSliceWhere
          : { allowed: false, sql: '1 = 0', params: [] };

        if (!Object.hasOwn(layer2Map, slice.targetKind)) {
          const targetV3Where =
            planWhere.allowed && hasLayer2V3Compiler
              ? maybeV3Compiler.compileLayer2TargetWhere!({
                  targetKind: slice.targetKind,
                  principal,
                  baseWhere: planWhere,
                })
              : null;
          const targetWhere = targetV3Where ?? planWhere;
          const targetAllowed =
            planWhere.allowed && targetWhere.allowed && targetWhere.sql.trim() !== '1 = 0';
          layer2Map[slice.targetKind] = targetAllowed
            ? targetWhere
            : { allowed: false, sql: '1 = 0', params: [] };
        }
        planBySlice[slice.name] = plan;
        sliceSummaries.push({
          name: slice.name,
          wave: slice.wave,
          layer: 'layer2_row',
          targetKind: slice.targetKind,
          allowed: sliceAllowed,
          compiledWhere: finalSliceWhere,
        });
      }
    }

    const hasLayer2Slices = sliceSummaries.some((s) => s.layer === 'layer2_row');
    const anyLayer2Allowed = sliceSummaries.some(
      (s) => s.layer === 'layer2_row' && s.allowed && s.compiledWhere.sql.trim() !== '1 = 0',
    );
    const allV3Layer2Denied =
      this.cerbos.mode === 'v3' &&
      hasLayer2Slices &&
      !anyLayer2Allowed &&
      !anyLayer2DeclarativePolicy;

    const effectiveCanDrilldownFromBoard = canDrilldownFromBoard && !allV3Layer2Denied;
    let detailDrilldownScope: DetailDrilldownScope;
    let allowedDetailDeptIds: string[];
    if (!canViewDetailLayer1 || allV3Layer2Denied) {
      detailDrilldownScope = 'denied';
      allowedDetailDeptIds = [];
    } else if (
      principal.roles.includes('platform_admin') ||
      principal.attr.allowed_dept_ids.includes('*')
    ) {
      detailDrilldownScope = 'all';
      allowedDetailDeptIds = ['*'];
    } else {
      detailDrilldownScope = 'scoped';
      allowedDetailDeptIds = [...principal.attr.allowed_dept_ids];
    }

    const layer1: UiPermissionsSummary = {
      allowedMenus,
      canDrilldownFromBoard: effectiveCanDrilldownFromBoard,
      allowedAggDeptIds:
        principal.attr.status === 'active' ? [...principal.attr.allowed_agg_dept_ids] : [],
      detailDrilldownScope,
      allowedDetailDeptIds,
    };

    return {
      layer1,
      layer2: layer2Map,
      slices: sliceSummaries,
      plans: planBySlice,
      baseSliceWheres,
    };
  }

  async evaluateDrilldownAuthz(
    principal: CerbosPrincipal,
    targetKind: string,
    whitelists: ColumnWhitelist,
    options?: EvaluateDrilldownOptions,
  ): Promise<DrilldownAuthzResult> {
    if (
      typeof targetKind !== 'string' ||
      !isPlainRecord(whitelists) ||
      !Object.hasOwn(whitelists, targetKind)
    ) {
      throw new InvalidDrilldownFilterError(`Unknown Cerbos targetKind "${String(targetKind)}"`);
    }

    const isPublicDashboard = Boolean(options?.isPublicDashboard);
    const gate = await this.cerbos.checkResources({
      principal,
      resource: {
        kind: 'bi_dashboard',
        attr: { is_public_dashboard: isPublicDashboard },
      },
      actions: ['drilldown_from_board'],
    });

    if (gate.actions.drilldown_from_board !== 'EFFECT_ALLOW') {
      const deniedWhere: CompiledDuckDbWhere = { allowed: false, sql: '1 = 0', params: [] };
      return {
        allowed: false,
        publicDrilldownBlocked: isPublicDashboard,
        compiledWhere: deniedWhere,
        plan: { kind: 'KIND_ALWAYS_DENIED' },
      };
    }

    const plan = await this.cerbos.planResources({
      principal,
      resource: {
        kind: targetKind,
        ...(options?.resourceAttr ? { attr: options.resourceAttr } : {}),
      },
      action: options?.action ?? 'view_detail',
    });

    const serverWhere = compileCerbosPlanToDuckDbWhere(
      plan,
      targetKind,
      whitelists,
      options?.compileOptions,
    );

    const maybeV3Compiler = this.cerbos as {
      readonly compileLayer2TargetWhere?: (input: {
        readonly targetKind: string;
        readonly sliceName?: string;
        readonly principal: CerbosPrincipal;
        readonly baseWhere: CompiledDuckDbWhere;
      }) => CompiledDuckDbWhere | null;
    };
    const v3Where =
      serverWhere.allowed && typeof maybeV3Compiler.compileLayer2TargetWhere === 'function'
        ? maybeV3Compiler.compileLayer2TargetWhere({
            targetKind,
            principal,
            baseWhere: serverWhere,
          })
        : null;
    const effectiveServerWhere = v3Where ?? serverWhere;

    let basePlanWhere = serverWhere;
    let finalWhere = effectiveServerWhere;
    if (options?.clientPlan !== undefined) {
      const clientWhere = compileCerbosPlanToDuckDbWhere(
        options.clientPlan,
        targetKind,
        whitelists,
        options.compileOptions,
      );
      basePlanWhere = intersectCompiledWhere(serverWhere, clientWhere);
      finalWhere = intersectCompiledWhere(effectiveServerWhere, clientWhere);
    }

    return {
      allowed: finalWhere.allowed && finalWhere.sql.trim() !== '1 = 0',
      publicDrilldownBlocked: false,
      compiledWhere: finalWhere,
      basePlanWhere,
      v3RlsApplied: v3Where !== null,
      plan,
    };
  }
}
