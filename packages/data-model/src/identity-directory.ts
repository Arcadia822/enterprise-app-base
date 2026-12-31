import { z } from 'zod';
import {
  DirectorySyncModeSchema,
  IdentityProviderModeSchema,
  type DirectorySyncMode,
  type IdentityProviderMode,
} from './capabilities.ts';

/**
 * Decoupled Identity (`auth.*`) vs Organization Directory (`directory.*`) contracts.
 *
 * Authentication principals (`AuthPrincipal`) are separated from HR directory
 * records (`DirectoryPerson`). The nullable `AuthPrincipal.personId` link lets
 * service accounts, external guests, and zero-HRIS deployments authenticate
 * without a `directory.persons` row.
 */

export type AuthPrincipalKind = 'human' | 'service_account' | 'external_guest';
export const AuthPrincipalKindSchema = z.enum(['human', 'service_account', 'external_guest']);

export type AuthPrincipalStatus = 'active' | 'disabled' | 'revoked';
export const AuthPrincipalStatusSchema = z.enum(['active', 'disabled', 'revoked']);

/** Authentication principal (`auth.principals`) with optional nullable `personId`. */
export interface AuthPrincipal {
  readonly principalId: string;
  readonly kind: AuthPrincipalKind;
  readonly provider: IdentityProviderMode;
  readonly externalSubject: string;
  readonly personId: string | null;
  readonly email: string | null;
  readonly displayName: string;
  readonly status: AuthPrincipalStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const AuthPrincipalSchema = z.object({
  principalId: z.string().trim().min(1).max(128),
  kind: AuthPrincipalKindSchema,
  provider: IdentityProviderModeSchema,
  externalSubject: z.string().trim().min(1).max(256),
  personId: z.string().trim().min(1).max(128).nullable(),
  email: z.string().trim().email().nullable(),
  displayName: z.string().trim().min(1).max(256),
  status: AuthPrincipalStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type DirectoryRecordStatus = 'active' | 'inactive' | 'archived';
export const DirectoryRecordStatusSchema = z.enum(['active', 'inactive', 'archived']);

/** Organization directory person (`directory.persons`), independent of login credentials. */
export interface DirectoryPerson {
  readonly personId: string;
  readonly externalEmployeeId: string | null;
  readonly displayName: string;
  readonly email: string | null;
  readonly managerPersonId: string | null;
  readonly title: string | null;
  readonly status: DirectoryRecordStatus;
  readonly source: DirectorySyncMode;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const DirectoryPersonSchema = z.object({
  personId: z.string().trim().min(1).max(128),
  externalEmployeeId: z.string().trim().min(1).max(128).nullable(),
  displayName: z.string().trim().min(1).max(256),
  email: z.string().trim().email().nullable(),
  managerPersonId: z.string().trim().min(1).max(128).nullable(),
  title: z.string().trim().max(256).nullable(),
  status: DirectoryRecordStatusSchema,
  source: DirectorySyncModeSchema,
  attributes: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Hierarchical department or cost center (`directory.org_units`). */
export interface DirectoryOrgUnit {
  readonly orgUnitId: string;
  readonly externalOrgId: string | null;
  readonly parentOrgUnitId: string | null;
  readonly name: string;
  readonly path: string;
  readonly leaderPersonId: string | null;
  readonly status: DirectoryRecordStatus;
  readonly source: DirectorySyncMode;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const DirectoryOrgUnitSchema = z.object({
  orgUnitId: z.string().trim().min(1).max(128),
  externalOrgId: z.string().trim().min(1).max(128).nullable(),
  parentOrgUnitId: z.string().trim().min(1).max(128).nullable(),
  name: z.string().trim().min(1).max(256),
  path: z.string().trim().min(1).max(1024),
  leaderPersonId: z.string().trim().min(1).max(128).nullable(),
  status: DirectoryRecordStatusSchema,
  source: DirectorySyncModeSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Many-to-many org membership supporting primary and dotted-line reporting (`directory.person_org_memberships`). */
export interface DirectoryPersonOrgMembership {
  readonly personId: string;
  readonly orgUnitId: string;
  readonly isPrimary: boolean;
  readonly roleInUnit: string | null;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
}

export const DirectoryPersonOrgMembershipSchema = z.object({
  personId: z.string().trim().min(1).max(128),
  orgUnitId: z.string().trim().min(1).max(128),
  isPrimary: z.boolean(),
  roleInUnit: z.string().trim().max(128).nullable(),
  effectiveFrom: z.string(),
  effectiveTo: z.string().nullable(),
});

export type DirectoryGroupKind = 'static' | 'dynamic' | 'approval' | 'oncall';
export const DirectoryGroupKindSchema = z.enum(['static', 'dynamic', 'approval', 'oncall']);

/** Cross-org functional group or approval pool (`directory.groups`). */
export interface DirectoryGroup {
  readonly groupId: string;
  readonly key: string;
  readonly name: string;
  readonly kind: DirectoryGroupKind;
  readonly memberPrincipalIds: readonly string[];
  readonly memberPersonIds: readonly string[];
  readonly status: DirectoryRecordStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const DirectoryGroupSchema = z.object({
  groupId: z.string().trim().min(1).max(128),
  key: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(256),
  kind: DirectoryGroupKindSchema,
  memberPrincipalIds: z.array(z.string().trim().min(1).max(128)),
  memberPersonIds: z.array(z.string().trim().min(1).max(128)),
  status: DirectoryRecordStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
