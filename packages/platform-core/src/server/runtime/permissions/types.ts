import type {
  AuthorizationPdp,
  AuthProviderId,
  AuthUserIdentity,
  CerbosPrincipal,
  DeclarativeCerbosPolicy,
  DomainPermissionsCatalog,
  EffectivePermissionsResponse,
  LoginAllowlistEntryType,
  PermissionRuleV2,
  PermissionsPolicyConfig,
  ProtectedAdminSummary,
  SecurityEpochState,
  SimulatedEffectivePermissions,
  StoredCerbosPolicyRecord,
} from '@local-bi/contracts';
import type { AuthRuntimeConfig } from '../../../auth/config.ts';
import type { PermissionsOrgLookup } from '../../../auth/permissions-resolver.ts';
import type { ServerIdentityOrgProvider } from '../../../auth/provider-types.ts';
import type { PlatformSession } from '../../../auth/session-store.ts';
import type {
  CerbosRuntimeConfig,
  CerbosRuntimeEnv,
  CerbosService,
  TwoLayerAuthorizer,
} from '../../../cerbos/index.ts';
import type {
  BumpSecurityEpochInput,
  BumpSecurityEpochResult,
  ControlPlaneAuditLogger,
  ControlPlaneStore,
} from '../../../control-plane/index.ts';
import type {
  ApiDomainExtensionWithBackendSpi,
  DomainDefaultPermissionsFactory,
  PlatformCerbosOptions,
} from '../../types.ts';
import type {
  OnPolicyMutatedCallback,
  OrgDirectoryRuntime,
  RuntimeSyncCoordinator,
} from '../types.ts';

export interface ConfiguredAdminLists {
  readonly adminSubjectIds: readonly string[];
  readonly adminEmails: readonly string[];
}

export interface IdentityAdminCheckTarget {
  readonly externalProvider?: string;
  readonly externalSubjectId?: string;
  readonly externalIdentities?: Readonly<Record<string, string>>;
  readonly userId?: string;
  readonly openId?: string;
  readonly unionId?: string;
  readonly email?: string | null;
}

export interface ResolvedIdentityWithRbacAdmin {
  readonly identity: AuthUserIdentity;
  readonly isEnvAdmin: boolean;
  readonly isAssignedAdmin: boolean;
  readonly isAdmin: boolean;
  readonly config: PermissionsPolicyConfig | null;
}

export type AdminRoleAssignmentGuardrailResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: 'ADMIN_SELF_DEMOTION_FORBIDDEN' | 'LAST_ADMIN_LOCKOUT_FORBIDDEN';
      readonly message: string;
    };

export interface EffectivePermissionsConfigResult {
  readonly saved: PermissionsPolicyConfig | null;
  readonly config: PermissionsPolicyConfig;
}

export interface SavePermissionsConfigMutationInput {
  readonly nextConfig: PermissionsPolicyConfig;
  readonly authed: { readonly session: PlatformSession };
  readonly eventAction: string;
  readonly detail: Record<string, unknown>;
  readonly metadataOnly?: boolean;
  readonly removedRoleId?: string;
}

export interface SavePermissionsConfigMutationResult {
  readonly config: PermissionsPolicyConfig;
  readonly epochState: SecurityEpochState;
}

export interface BuildEffectivePrincipalOptions {
  readonly activeDrilldownDataSourceKey?: string;
  readonly preloadedPermissionsConfig?: PermissionsPolicyConfig | null;
  readonly policyRevision?: number;
}

export interface BuildEffectivePrincipalResult {
  readonly allowed: boolean;
  readonly principal: CerbosPrincipal;
  readonly reason?: 'user_inactive';
}

export interface SimulateEffectivePermissionsInput {
  readonly identity: AuthUserIdentity;
  readonly orgLookup?: PermissionsOrgLookup;
  readonly preloadedConfig?: PermissionsPolicyConfig;
  readonly policyRevision?: number;
  readonly isGuest?: boolean;
}

export interface UpsertDeclarativePoliciesInput {
  readonly policies: readonly DeclarativeCerbosPolicy[];
  readonly actorUserId: string;
  readonly permHash?: string;
  readonly audit?: boolean;
}

export interface UpsertDeclarativePoliciesResult {
  readonly policies: readonly DeclarativeCerbosPolicy[];
  readonly epochState: SecurityEpochState;
}

export interface ReloadDeclarativePoliciesOptions {
  readonly invalidateCaches?: boolean;
}

export interface CreateAdminGuardrailsContext {
  readonly domainExtension: ApiDomainExtensionWithBackendSpi;
  readonly authConfig: AuthRuntimeConfig;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly orgDirectory: OrgDirectoryRuntime;
  readonly provider: ServerIdentityOrgProvider;
  readonly activeProviderId: AuthProviderId;
  readonly hasCustomDefaultPermissionsHook: boolean;
  readonly getPermissionsCatalog: () => DomainPermissionsCatalog;
  readonly createRuntimeDefaultPermissionsConfig: (
    catalog?: DomainPermissionsCatalog,
  ) => PermissionsPolicyConfig;
  readonly ensureHydrated: () => Promise<void>;
}

export interface AdminGuardrailsRuntime {
  collectConfiguredAdminLists(): ConfiguredAdminLists;
  isIdentityConfiguredAdmin(
    identity: IdentityAdminCheckTarget,
    orgLookup?: PermissionsOrgLookup,
  ): boolean;
  checkUserIsConfiguredAdmin(
    identity: Omit<IdentityAdminCheckTarget, 'externalProvider' | 'externalIdentities'>,
    orgLookup?: PermissionsOrgLookup,
  ): boolean;
  checkLoginAllowedForUser(
    identity: AuthUserIdentity,
    config: PermissionsPolicyConfig | null,
  ): boolean;
  collectProtectedAdmins(currentUser?: AuthUserIdentity): ProtectedAdminSummary[];
  buildProtectedSuperAdminPredicate(
    protectedAdmins?: readonly ProtectedAdminSummary[],
  ): (userId: string) => boolean;
  stripProtectedSuperAdminRoleAssignments(
    config: PermissionsPolicyConfig,
    protectedAdmins?: readonly ProtectedAdminSummary[],
  ): PermissionsPolicyConfig;
  hasAssignedPlatformAdminRoleForIdentity(
    identity: AuthUserIdentity,
    lookup?: PermissionsOrgLookup,
    hasSavedPolicyRow?: boolean,
  ): Promise<boolean>;
  resolveIdentityWithRbacAdmin(
    baseIdentity: AuthUserIdentity,
    options?: {
      readonly preloadedConfig?: PermissionsPolicyConfig | null;
      readonly orgLookup?: PermissionsOrgLookup;
    },
  ): Promise<ResolvedIdentityWithRbacAdmin>;
  buildCurrentAdminUserPredicate(
    config: PermissionsPolicyConfig,
    protectedAdmins?: readonly ProtectedAdminSummary[],
  ): (userId: string) => boolean;
  collectAllowedLegacyScopeUserTokens(
    rule: PermissionRuleV2 | undefined,
  ): ReadonlySet<string> | undefined;
  validateAdminRoleAssignmentGuardrails(input: {
    readonly actorIdentity: AuthUserIdentity;
    readonly currentAssignments: Readonly<Record<string, readonly string[]>>;
    readonly nextAssignments: Readonly<Record<string, readonly string[]>>;
    readonly protectedAdmins: readonly ProtectedAdminSummary[];
    readonly isProtectedSuperAdmin: (userId: string) => boolean;
  }): AdminRoleAssignmentGuardrailResult;
  isAllowlistEntryPinnedToProtectedAdmin(input: {
    readonly entryType: LoginAllowlistEntryType;
    readonly entryValue: string;
    readonly protectedAdmins: readonly ProtectedAdminSummary[];
    readonly isProtectedSuperAdmin: (candidateUserId: string) => boolean;
    readonly actorUserId: string;
    readonly actorEmail?: string;
    readonly resolvedAliases?: readonly string[];
  }): boolean;
}

export interface CreatePermissionsPolicyServiceContext {
  readonly domainExtension: ApiDomainExtensionWithBackendSpi;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly auditLogger: ControlPlaneAuditLogger;
  readonly orgDirectory: OrgDirectoryRuntime;
  readonly provider: ServerIdentityOrgProvider;
  readonly activeProviderId: AuthProviderId;
  readonly nowMs: () => number;
  readonly hasDomainPermissionsCatalog: boolean;
  readonly defaultMenus: readonly string[] | undefined;
  readonly cerbosRuntimeEnv: CerbosRuntimeEnv;
  readonly initialPolicies: readonly DeclarativeCerbosPolicy[];
  readonly pdp: AuthorizationPdp;
  readonly cerbosService: CerbosService;
  readonly customDefaultPermissionsFactory?: DomainDefaultPermissionsFactory;
  readonly getPermissionsCatalog: () => DomainPermissionsCatalog;
  readonly isIdentityConfiguredAdmin: AdminGuardrailsRuntime['isIdentityConfiguredAdmin'];
  readonly checkUserIsConfiguredAdmin: AdminGuardrailsRuntime['checkUserIsConfiguredAdmin'];
  readonly syncCoordinator?: RuntimeSyncCoordinator;
  readonly onPolicyMutated?: OnPolicyMutatedCallback;
}

export interface PermissionsPolicyServiceRuntime {
  createRuntimeDefaultPermissionsConfig(
    catalog?: DomainPermissionsCatalog,
  ): PermissionsPolicyConfig;
  loadEffectivePermissionsConfig(): Promise<EffectivePermissionsConfigResult>;
  loadEffectivePermissionsMetadata(): Promise<EffectivePermissionsConfigResult>;
  savePermissionsConfigMutation(
    input: SavePermissionsConfigMutationInput,
  ): Promise<SavePermissionsConfigMutationResult>;
  loadLoginEnforcementConfig(): Promise<PermissionsPolicyConfig | null>;
  buildEffectivePrincipal(
    session: PlatformSession,
    options?: BuildEffectivePrincipalOptions,
  ): Promise<BuildEffectivePrincipalResult>;
  resolveMcpEffectivePermissions(
    session: PlatformSession,
  ): Promise<EffectivePermissionsResponse | null>;
  simulateEffectivePermissions(
    input: SimulateEffectivePermissionsInput,
  ): Promise<SimulatedEffectivePermissions>;
  buildMergedDeclarativePolicies(
    storedPolicies: readonly StoredCerbosPolicyRecord[],
  ): readonly DeclarativeCerbosPolicy[];
  hydrateDeclarativePolicies(getSecurityEpoch: () => Promise<SecurityEpochState>): Promise<void>;
  reloadDeclarativePoliciesFromControlPlane(
    options?: ReloadDeclarativePoliciesOptions,
  ): Promise<SecurityEpochState>;
  upsertDeclarativePolicies(
    input: UpsertDeclarativePoliciesInput,
  ): Promise<UpsertDeclarativePoliciesResult>;
  bumpSecurityEpoch(input: BumpSecurityEpochInput): Promise<BumpSecurityEpochResult>;
  getHydratedPolicyRevision(): number;
}

export interface CreatePermissionsRuntimeContext {
  readonly domainExtension: ApiDomainExtensionWithBackendSpi;
  readonly authConfig: AuthRuntimeConfig;
  readonly cerbosOptions?: PlatformCerbosOptions;
  readonly createDefaultPermissionsConfig?: DomainDefaultPermissionsFactory;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly auditLogger: ControlPlaneAuditLogger;
  readonly orgDirectory: OrgDirectoryRuntime;
  readonly provider: ServerIdentityOrgProvider;
  readonly activeProviderId: AuthProviderId;
  readonly nowMs: () => number;
  readonly syncCoordinator?: RuntimeSyncCoordinator;
  readonly onPolicyMutated?: OnPolicyMutatedCallback;
}

export interface PermissionsRuntime
  extends AdminGuardrailsRuntime,
    Omit<PermissionsPolicyServiceRuntime, 'hydrateDeclarativePolicies'> {
  readonly hasCustomDefaultPermissionsHook: boolean;
  readonly cerbosConfig: CerbosRuntimeConfig;
  readonly hasDomainPermissionsCatalog: boolean;
  readonly defaultMenus: readonly string[] | undefined;
  readonly pdpActive: boolean;
  readonly cerbosActive: boolean;
  readonly cerbosRuntimeEnv: CerbosRuntimeEnv;
  readonly initialPolicies: readonly DeclarativeCerbosPolicy[];
  readonly pdp: AuthorizationPdp;
  readonly cerbosService: CerbosService;
  readonly authorizer: TwoLayerAuthorizer | null;
  readonly permissionsAuthorizer: TwoLayerAuthorizer;
  getPermissionsCatalog(): DomainPermissionsCatalog;
  isV3PdpWithoutDeclarativePolicy(targetKind: string): boolean;
}
