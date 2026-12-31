import { z } from 'zod';

/**
 * Four-pillar optional capability profile ("base ready, assemble on demand").
 *
 * Lets zero-HRIS installations and full-enterprise deployments run on the same
 * platform codebase without schema forks.
 */

/** Pluggable identity provider mode for the `auth.*` bounded context. */
export type IdentityProviderMode = 'local' | 'oidc' | 'saml' | 'feishu' | 'none';
export const IdentityProviderModeSchema = z.enum(['local', 'oidc', 'saml', 'feishu', 'none']);

/** Pluggable organization directory sync mode for the `directory.*` bounded context. */
export type DirectorySyncMode = 'disabled' | 'local' | 'feishu' | 'scim' | 'ldap';
export const DirectorySyncModeSchema = z.enum(['disabled', 'local', 'feishu', 'scim', 'ldap']);

/** Optional toggle for platform roles and functional approval groups. */
export type RolesMode = 'disabled' | 'enabled';
export const RolesModeSchema = z.enum(['disabled', 'enabled']);

/** Pluggable authorization policy decision point mode. */
export type AuthzPdpMode = 'disabled' | 'rbac' | 'v3' | 'cerbos';
export const AuthzPdpModeSchema = z.enum(['disabled', 'rbac', 'v3', 'cerbos']);

/** Four-pillar capability assembly profile for an enterprise deployment. */
export interface EnterpriseCapabilityProfile {
  readonly identityProvider: IdentityProviderMode;
  readonly directorySync: DirectorySyncMode;
  readonly roles: RolesMode;
  readonly authzPdp: AuthzPdpMode;
}

export const EnterpriseCapabilityProfileSchema = z.object({
  identityProvider: IdentityProviderModeSchema,
  directorySync: DirectorySyncModeSchema,
  roles: RolesModeSchema,
  authzPdp: AuthzPdpModeSchema,
});

export const DEFAULT_ENTERPRISE_CAPABILITY_PROFILE: EnterpriseCapabilityProfile = Object.freeze({
  identityProvider: 'local',
  directorySync: 'disabled',
  roles: 'enabled',
  authzPdp: 'v3',
});
