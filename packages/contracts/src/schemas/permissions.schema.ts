import { z } from 'zod';
import type {
  AdminLoginAllowlistEntryDeleteResponse,
  AdminLoginAllowlistEntryMutationResponse,
  AdminLoginAllowlistEntryView,
  AdminLoginAllowlistListResponse,
  AdminPermissionsRolesResponse,
  AdminPermissionsRulesResponse,
  AdminPermissionsUpdateResponse,
  AdminUserRoleAssignmentResponse,
  AdminUserRoleDeleteResponse,
  DataSourceConditionGroupV3,
  DataSourceConditionV3,
  DataSourceFieldPermissionV3,
  DataSourceLegacyRule,
  DataSourcePolicyV3,
  DataSourceRecordScopeV3,
  DataSourceRule,
  DataSourceViewPermissionV3,
  EffectiveDataSourcePermission,
  EffectivePageVariablePermission,
  EffectivePermissionsResponse,
  HiddenPageReason,
  LoginAllowlistConfig,
  PageAccessConfigV2,
  PagePoliciesConfig,
  PagePolicyRule,
  PageVariableRuleV2,
  PageVariablesRule,
  PermissionRoleDefinition,
  PermissionRuleV2,
  PermissionRuleV2Input,
  PermissionsPolicyConfig,
  ResolvedDataSourceCondition,
  ResolvedDataSourceExpressionClause,
  RuleScopeCondition,
  RuleScopeGroup,
  UserRoleAssignmentsMap,
} from '../permissions.ts';
import type { AssertAssignable, AssertTrue } from './common.schema.ts';

export const LoginAllowlistEntryTypeSchema = z.enum(['user_id', 'email', 'dept_id']);

export const LoginAllowlistConfigSchema = z.object({
  mode: z.literal('allowlist'),
  allowedUserIds: z.array(z.string()),
  allowedEmails: z.array(z.string()),
  allowedDeptIds: z.array(z.string()),
});

export const DataSourceActionSchema = z.string().min(1);

export const OrgTreeMatchModeSchema = z.enum([
  'exact',
  'self_and_descendants',
  'self_and_ancestors',
  'ancestors_self_and_descendants',
]);

export const PageOrgDynamicModeSchema = z.enum([
  'self_and_descendants',
  'ancestors_self_and_descendants',
]);

export const OrgHierarchyBindingModeSchema = z.enum([
  'self_and_descendants',
  'ancestors_self_and_descendants',
  'l1',
  'l2',
]);

export const PermissionRoleDefinitionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  isBuiltin: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const UserRoleAssignmentsMapSchema = z.record(z.string(), z.array(z.string()));

export const VariableDynamicBindingSchema = z.enum([
  'user.orgSubtree',
  'user.orgAncestorsAndSubtree',
  'user.self',
  'user.email',
  'user.region',
  'user.l1Dept',
  'user.l2Dept',
]);

export const VariableScopeModeSchema = z.enum(['all', 'org_bound', 'manual']);
export const PageVariableModeV2Schema = z.enum(['all', 'dynamic', 'manual']);
export const PageVariantModeSchema = z.enum(['inherit', 'override']);
export const PageVariableSourceModeSchema = z.enum(['global_inherit', 'page_override', 'mixed']);

export const PageVariableRuleV2Schema = z.object({
  mode: PageVariableModeV2Schema,
  allowUnfilteredAll: z.boolean().optional(),
  orgTreeMode: PageOrgDynamicModeSchema.optional(),
  dynamicBinding: VariableDynamicBindingSchema.optional(),
  manualValues: z.array(z.string()).optional(),
});

export const PageAccessConfigV2Schema = z.object({
  variantMode: PageVariantModeSchema.optional(),
  variables: z.record(z.string(), PageVariableRuleV2Schema).optional(),
});

export const RuleScopeConditionSchema = z.object({
  dimension: z.enum(['role', 'user', 'org_unit']),
  operator: z.enum(['in', 'not_in']),
  values: z.array(z.string()),
});

export const RuleScopeGroupSchema: z.ZodType<RuleScopeGroup> = z.lazy(() =>
  z.object({
    combinator: z.enum(['and', 'or']),
    conditions: z.array(RuleScopeConditionSchema),
    groups: z.array(RuleScopeGroupSchema).optional(),
  }),
);

export const PermissionRuleSourceOriginSchema = z.object({
  kind: z.enum(['role_rule', 'user_override', 'dept_rule', 'default_policy']),
  key: z.string().optional(),
  label: z.string().optional(),
  catalogNormalized: z.boolean().optional(),
});

export const PageVariablesRuleSchema = z.object({
  mode: VariableScopeModeSchema,
  allowUnfilteredAll: z.boolean(),
  manualValues: z.array(z.string()),
  orgBindingMode: OrgHierarchyBindingModeSchema.optional(),
});

export const PagePolicyRuleSchema = z.object({
  allowedPages: z.array(z.string()),
  variables: PageVariablesRuleSchema,
});

export const PagePoliciesConfigSchema = z.object({
  defaultPolicy: PagePolicyRuleSchema,
  roleRules: z.record(z.string(), PagePolicyRuleSchema).optional(),
  deptRules: z.record(z.string(), PagePolicyRuleSchema).optional(),
  userOverrides: z.record(z.string(), PagePolicyRuleSchema).optional(),
});

export const DataSourceRuleModeSchema = z.enum([
  'all',
  'org_bound',
  'manual',
  'expression',
  'denied',
]);

export const DataSourceFieldTypeSchema = z.enum([
  'org_hierarchy',
  'user_id',
  'enum',
  'string',
  'number',
  'date',
  'boolean',
]);

export const DataSourceUserAttributeKeySchema = z.enum([
  'user.userId',
  'user.openId',
  'user.email',
  'user.name',
  'user.l1Dept',
  'user.l2Dept',
  'user.orgSubtree',
]);

export const DataSourceExpressionOperatorSchema = z.enum([
  'eq',
  'neq',
  'in',
  'not_in',
  'contains',
  'not_contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_empty',
  'is_not_empty',
  'org_subtree_of',
  'equals_user_l1',
  'equals_user_l2',
]);

export const DataSourceExpressionValueSourceSchema = z.union([
  z.object({
    kind: z.literal('user_attribute'),
    attribute: DataSourceUserAttributeKeySchema,
  }),
  z.object({
    kind: z.literal('literal'),
    values: z.array(z.string()),
  }),
]);

export const DataSourceExpressionConditionSchema = z.object({
  field: z.string(),
  operator: DataSourceExpressionOperatorSchema,
  valueSource: DataSourceExpressionValueSourceSchema.optional(),
});

export const DataSourceExpressionGroupSchema = z.object({
  combinator: z.enum(['all', 'any']),
  conditions: z.array(DataSourceExpressionConditionSchema),
});

export const DataSourceLegacyRuleSchema = z.object({
  mode: DataSourceRuleModeSchema,
  manualValues: z.array(z.string()).optional(),
  orgBindingMode: OrgHierarchyBindingModeSchema.optional(),
  expression: DataSourceExpressionGroupSchema.optional(),
});

export const DataSourceRelatedToMeTargetV3Schema = z.union([
  z.object({
    kind: z.literal('user_field'),
    field: z.string(),
  }),
  z.object({
    kind: z.literal('org_field'),
    field: z.string(),
    orgTreeMode: OrgTreeMatchModeSchema,
  }),
]);

export const DataSourceConditionValueSourceV3Schema = z.union([
  z.object({ kind: z.literal('current_user') }),
  z.object({
    kind: z.literal('current_user_org'),
    orgTreeMode: OrgTreeMatchModeSchema,
  }),
  z.object({
    kind: z.literal('literal'),
    values: z.array(z.string()),
    orgTreeMode: OrgTreeMatchModeSchema.optional(),
  }),
  z.object({
    kind: z.literal('user_attribute'),
    attribute: DataSourceUserAttributeKeySchema,
    orgTreeMode: OrgTreeMatchModeSchema.optional(),
  }),
]);

export const DataSourceConditionOperatorV3Schema = z.enum([
  'eq',
  'neq',
  'in',
  'not_in',
  'contains',
  'not_contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_empty',
  'is_not_empty',
  'is_current_user',
  'org_matches_user',
  'org_exact',
  'org_self_and_descendants',
  'org_self_and_ancestors',
  'org_ancestors_self_and_descendants',
]);

export const DataSourceConditionV3Schema = z.object({
  field: z.string(),
  operator: DataSourceConditionOperatorV3Schema,
  orgTreeMode: OrgTreeMatchModeSchema.optional(),
  valueSource: DataSourceConditionValueSourceV3Schema.optional(),
});

export const DataSourceConditionGroupV3Schema: z.ZodType<DataSourceConditionGroupV3> = z.lazy(() =>
  z.object({
    combinator: z.enum(['and', 'or']),
    conditions: z.array(DataSourceConditionV3Schema),
    groups: z.array(DataSourceConditionGroupV3Schema).optional(),
  }),
);

export const DataSourceRecordScopeV3Schema = z.union([
  z.object({ kind: z.literal('all') }),
  z.object({
    kind: z.literal('related_to_me'),
    combinator: z.enum(['or', 'and']).optional(),
    targets: z.array(DataSourceRelatedToMeTargetV3Schema),
  }),
  z.object({
    kind: z.literal('conditions'),
    conditionGroup: DataSourceConditionGroupV3Schema,
  }),
]);

export const DataSourceFieldPermissionV3Schema = z.object({
  mode: z.enum(['all', 'custom']),
  readableFields: z.array(z.string()).optional(),
  editableFields: z.array(z.string()).optional(),
});

export const DataSourceViewPermissionV3Schema = z.object({
  mode: z.enum(['all', 'custom']),
  allowedViewIds: z.array(z.string()).optional(),
  canManageViews: z.boolean().optional(),
});

export const DataSourcePolicyV3Schema = z.object({
  enabled: z.boolean(),
  actions: z.array(DataSourceActionSchema),
  recordScope: DataSourceRecordScopeV3Schema,
  actionRecordScopes: z.record(z.string(), DataSourceRecordScopeV3Schema.optional()).optional(),
  fieldPermissions: DataSourceFieldPermissionV3Schema.optional(),
  viewPermissions: DataSourceViewPermissionV3Schema.optional(),
});

export const DataSourceRuleSchema = z.union([DataSourcePolicyV3Schema, DataSourceLegacyRuleSchema]);

export const DataSourcePoliciesConfigSchema = z.object({
  defaultRules: z.record(z.string(), DataSourceRuleSchema),
  roleRules: z.record(z.string(), z.record(z.string(), DataSourceRuleSchema.optional())).optional(),
  deptRules: z.record(z.string(), z.record(z.string(), DataSourceRuleSchema.optional())).optional(),
  userOverrides: z
    .record(z.string(), z.record(z.string(), DataSourceRuleSchema.optional()))
    .optional(),
});

export const PermissionRuleV2Schema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  enabled: z.boolean(),
  scope: RuleScopeGroupSchema,
  globalVariants: z.record(z.string(), PageVariableRuleV2Schema).optional(),
  pageConfigs: z.record(z.string(), PageAccessConfigV2Schema),
  dataSourcePolicies: z.record(z.string(), DataSourceRuleSchema.optional()),
  createdAt: z.string(),
  updatedAt: z.string(),
  sourceOrigin: PermissionRuleSourceOriginSchema.optional(),
});

export const PermissionRuleV2InputSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  scope: RuleScopeGroupSchema,
  globalVariants: z.record(z.string(), PageVariableRuleV2Schema).optional(),
  pageConfigs: z.record(z.string(), PageAccessConfigV2Schema),
  dataSourcePolicies: z.record(z.string(), DataSourceRuleSchema.optional()),
});

export const PermissionsPolicyConfigSchema = z.object({
  schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  updatedAt: z.string(),
  updatedBy: z.string().nullable(),
  revision: z.number().int(),
  roles: z.array(PermissionRoleDefinitionSchema).optional(),
  userRoleAssignments: UserRoleAssignmentsMapSchema.optional(),
  loginAllowlist: LoginAllowlistConfigSchema,
  rules: z.array(PermissionRuleV2Schema).optional(),
  pagePolicies: PagePoliciesConfigSchema,
  dataSourcePolicies: DataSourcePoliciesConfigSchema,
});

export const ResolvedDataSourceConditionSchema = z.object({
  field: z.string(),
  operator: DataSourceExpressionOperatorSchema,
  values: z.array(z.string()),
  fieldType: DataSourceFieldTypeSchema.optional(),
  emptyUserAttribute: z.boolean().optional(),
  orgTreeMode: OrgTreeMatchModeSchema.optional(),
});

export const ResolvedDataSourceExpressionClauseSchema: z.ZodType<ResolvedDataSourceExpressionClause> =
  z.lazy(() =>
    z.object({
      combinator: z.enum(['all', 'any']),
      conditions: z.array(ResolvedDataSourceConditionSchema),
      groups: z.array(ResolvedDataSourceExpressionClauseSchema).optional(),
      sourceRoleIds: z.array(z.string()).optional(),
      sourceRoleNames: z.array(z.string()).optional(),
    }),
  );

export const EffectiveDataSourcePermissionSchema = z.object({
  allowed: z.boolean(),
  mode: DataSourceRuleModeSchema,
  allowedValues: z.array(z.string()),
  expressions: z.array(ResolvedDataSourceExpressionClauseSchema).optional(),
  enabled: z.boolean().optional(),
  actions: z.array(DataSourceActionSchema).optional(),
  recordScopeKind: z.enum(['all', 'related_to_me', 'conditions']).optional(),
  relatedToMeCombinator: z.enum(['or', 'and']).optional(),
  fieldPermissions: DataSourceFieldPermissionV3Schema.optional(),
  viewPermissions: DataSourceViewPermissionV3Schema.optional(),
});

export const EffectivePageVariablePermissionSchema = z.object({
  mode: PageVariableModeV2Schema,
  allowUnfilteredAll: z.boolean(),
  allowedValues: z.array(z.string()),
  dynamicBinding: VariableDynamicBindingSchema.optional(),
  orgBindingMode: OrgHierarchyBindingModeSchema.optional(),
  orgTreeMode: PageOrgDynamicModeSchema.optional(),
  variantSource: PageVariableSourceModeSchema.optional(),
});

export const HiddenPageReasonSchema = z.object({
  pageId: z.string(),
  reason: z.literal('empty_variable_values'),
  emptyVariableKeys: z.array(z.string()),
});

export const EffectivePermissionsResponseSchema = z.object({
  ok: z.literal(true),
  userId: z.string(),
  isAdmin: z.boolean(),
  isEnvAdmin: z.boolean().optional(),
  isGuest: z.boolean(),
  loginAllowed: z.boolean(),
  permHash: z.string(),
  policyRevision: z.number().int(),
  allowedPages: z.array(z.string()),
  defaultLandingRoute: z.string().optional(),
  hiddenPages: z.array(HiddenPageReasonSchema).optional(),
  variables: z.object({
    mode: VariableScopeModeSchema,
    allowUnfilteredAll: z.boolean(),
    allowedValues: z.array(z.string()),
    orgBindingMode: OrgHierarchyBindingModeSchema.optional(),
    orgTreeMode: PageOrgDynamicModeSchema.optional(),
  }),
  pageVariables: z
    .record(z.string(), z.record(z.string(), EffectivePageVariablePermissionSchema))
    .optional(),
  dataSources: z.record(z.string(), EffectiveDataSourcePermissionSchema),
});

export const AdminLoginAllowlistEntryViewSchema = z.object({
  entryType: LoginAllowlistEntryTypeSchema,
  entryValue: z.string(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
});

export const AdminLoginAllowlistQuerySchema = z.object({
  entryType: LoginAllowlistEntryTypeSchema.optional(),
  q: z.string().trim().max(200).optional(),
  limit: z
    .string()
    .trim()
    .regex(/^\d+$/)
    .transform((v) => Number(v))
    .refine((n) => Number.isInteger(n) && n >= 1 && n <= 500)
    .optional(),
  offset: z
    .string()
    .trim()
    .regex(/^\d+$/)
    .transform((v) => Number(v))
    .refine((n) => Number.isInteger(n) && n >= 0)
    .optional(),
});

export const AdminLoginAllowlistMutationRequestSchema = z.object({
  entryType: LoginAllowlistEntryTypeSchema,
  entryValue: z.string().trim().min(1).max(256),
});

export const AdminLoginAllowlistListResponseSchema = z.object({
  ok: z.literal(true),
  policyRevision: z.number().int(),
  total: z.number().int().min(0),
  entries: z.array(AdminLoginAllowlistEntryViewSchema),
});

export const AdminLoginAllowlistEntryMutationResponseSchema = z.object({
  ok: z.literal(true),
  policyRevision: z.number().int(),
  entry: AdminLoginAllowlistEntryViewSchema,
  created: z.boolean(),
});

export const AdminLoginAllowlistEntryDeleteResponseSchema = z.object({
  ok: z.literal(true),
  policyRevision: z.number().int(),
  entryType: LoginAllowlistEntryTypeSchema,
  entryValue: z.string(),
  deleted: z.boolean(),
});

export const AdminPermissionsUpdateResponseSchema = z.object({
  ok: z.literal(true),
  policyRevision: z.number().int(),
  config: PermissionsPolicyConfigSchema,
});

export const AdminPermissionsRolesResponseSchema = z.object({
  ok: z.literal(true),
  policyRevision: z.number().int(),
  roles: z.array(PermissionRoleDefinitionSchema),
  userRoleAssignments: UserRoleAssignmentsMapSchema,
});

export const AdminPermissionsRulesResponseSchema = z.object({
  ok: z.literal(true),
  policyRevision: z.number().int(),
  rules: z.array(PermissionRuleV2Schema),
});

export const AdminUserRoleAssignmentResponseSchema = z.object({
  ok: z.literal(true),
  policyRevision: z.number().int(),
  userId: z.string(),
  roleIds: z.array(z.string()),
  hasExplicitAssignment: z.boolean(),
});

export const AdminUserRoleDeleteResponseSchema = z.object({
  ok: z.literal(true),
  policyRevision: z.number().int(),
  userId: z.string(),
  deleted: z.boolean(),
});

export type PermissionsSchemaTypeAssertions = [
  AssertTrue<AssertAssignable<z.infer<typeof LoginAllowlistConfigSchema>, LoginAllowlistConfig>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof PermissionRoleDefinitionSchema>, PermissionRoleDefinition>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof UserRoleAssignmentsMapSchema>, UserRoleAssignmentsMap>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof PageVariableRuleV2Schema>, PageVariableRuleV2>>,
  AssertTrue<AssertAssignable<z.infer<typeof PageAccessConfigV2Schema>, PageAccessConfigV2>>,
  AssertTrue<AssertAssignable<z.infer<typeof RuleScopeConditionSchema>, RuleScopeCondition>>,
  AssertTrue<AssertAssignable<z.infer<typeof RuleScopeGroupSchema>, RuleScopeGroup>>,
  AssertTrue<AssertAssignable<z.infer<typeof PageVariablesRuleSchema>, PageVariablesRule>>,
  AssertTrue<AssertAssignable<z.infer<typeof PagePolicyRuleSchema>, PagePolicyRule>>,
  AssertTrue<AssertAssignable<z.infer<typeof PagePoliciesConfigSchema>, PagePoliciesConfig>>,
  AssertTrue<AssertAssignable<z.infer<typeof DataSourceLegacyRuleSchema>, DataSourceLegacyRule>>,
  AssertTrue<AssertAssignable<z.infer<typeof DataSourceConditionV3Schema>, DataSourceConditionV3>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof DataSourceConditionGroupV3Schema>, DataSourceConditionGroupV3>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof DataSourceRecordScopeV3Schema>, DataSourceRecordScopeV3>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof DataSourceFieldPermissionV3Schema>, DataSourceFieldPermissionV3>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof DataSourceViewPermissionV3Schema>, DataSourceViewPermissionV3>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof DataSourcePolicyV3Schema>, DataSourcePolicyV3>>,
  AssertTrue<AssertAssignable<z.infer<typeof DataSourceRuleSchema>, DataSourceRule>>,
  AssertTrue<AssertAssignable<z.infer<typeof PermissionRuleV2Schema>, PermissionRuleV2>>,
  AssertTrue<AssertAssignable<z.infer<typeof PermissionRuleV2InputSchema>, PermissionRuleV2Input>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof PermissionsPolicyConfigSchema>, PermissionsPolicyConfig>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof ResolvedDataSourceConditionSchema>, ResolvedDataSourceCondition>
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof ResolvedDataSourceExpressionClauseSchema>,
      ResolvedDataSourceExpressionClause
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof EffectiveDataSourcePermissionSchema>,
      EffectiveDataSourcePermission
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof EffectivePageVariablePermissionSchema>,
      EffectivePageVariablePermission
    >
  >,
  AssertTrue<AssertAssignable<z.infer<typeof HiddenPageReasonSchema>, HiddenPageReason>>,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof EffectivePermissionsResponseSchema>,
      EffectivePermissionsResponse
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof AdminLoginAllowlistEntryViewSchema>,
      AdminLoginAllowlistEntryView
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof AdminLoginAllowlistListResponseSchema>,
      AdminLoginAllowlistListResponse
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof AdminLoginAllowlistEntryMutationResponseSchema>,
      AdminLoginAllowlistEntryMutationResponse
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof AdminLoginAllowlistEntryDeleteResponseSchema>,
      AdminLoginAllowlistEntryDeleteResponse
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof AdminPermissionsUpdateResponseSchema>,
      AdminPermissionsUpdateResponse
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof AdminPermissionsRolesResponseSchema>,
      AdminPermissionsRolesResponse
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof AdminPermissionsRulesResponseSchema>,
      AdminPermissionsRulesResponse
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof AdminUserRoleAssignmentResponseSchema>,
      AdminUserRoleAssignmentResponse
    >
  >,
  AssertTrue<
    AssertAssignable<
      z.infer<typeof AdminUserRoleDeleteResponseSchema>,
      AdminUserRoleDeleteResponse
    >
  >,
];
