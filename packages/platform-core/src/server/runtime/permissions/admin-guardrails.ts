import {
  DEFAULT_FALLBACK_ROLE_ID,
  PLATFORM_ADMIN_ROLE_ID,
  extractExternalIdentities,
  type AuthUserIdentity,
  type LoginAllowlistEntryType,
  type PermissionRuleV2,
  type PermissionsPolicyConfig,
  type ProtectedAdminSummary,
} from '@local-bi/contracts';
import { GUEST_USER_ID } from '../../../auth/guest-session.ts';
import {
  BUILTIN_ADMIN_ROLE,
  BUILTIN_DEFAULT_ROLE,
  buildUserIdAliases,
  collectRuleScopeUserTokens,
  hasAssignedPlatformAdminRole,
  isReservedSuperAdminRoleIdOrName,
  isUserAllowedToLogin,
  resolveUserAliasEquivalenceGroup,
  type PermissionsOrgLookup,
} from '../../../auth/permissions-resolver.ts';
import { isMockProvider } from '../../http-helpers.ts';
import type {
  AdminGuardrailsRuntime,
  AdminRoleAssignmentGuardrailResult,
  ConfiguredAdminLists,
  CreateAdminGuardrailsContext,
  IdentityAdminCheckTarget,
  ResolvedIdentityWithRbacAdmin,
} from './types.ts';

export function isAllowlistEntryPinnedToProtectedAdmin(input: {
  readonly entryType: LoginAllowlistEntryType;
  readonly entryValue: string;
  readonly protectedAdmins: readonly ProtectedAdminSummary[];
  readonly isProtectedSuperAdmin: (candidateUserId: string) => boolean;
  readonly actorUserId: string;
  readonly actorEmail?: string;
  readonly resolvedAliases?: readonly string[];
}): boolean {
  const trimmed = input.entryValue.trim();
  const lower = trimmed.toLowerCase();
  if (!lower) {
    return false;
  }

  if (input.entryType === 'user_id') {
    if (input.isProtectedSuperAdmin(trimmed)) {
      return true;
    }
    const actorAliases = new Set(
      buildUserIdAliases(input.actorUserId).map((a) => a.toLowerCase()),
    );
    const candidateAliases = [
      ...buildUserIdAliases(trimmed),
      ...(input.resolvedAliases ?? []),
    ];
    for (const alias of candidateAliases) {
      if (input.isProtectedSuperAdmin(alias) || actorAliases.has(alias.toLowerCase())) {
        return true;
      }
    }
    return false;
  }

  if (input.entryType === 'email') {
    if (input.isProtectedSuperAdmin(lower)) {
      return true;
    }
    if (input.actorEmail && input.actorEmail.trim().toLowerCase() === lower) {
      return true;
    }
    return input.protectedAdmins.some(
      (admin) => typeof admin.email === 'string' && admin.email.trim().toLowerCase() === lower,
    );
  }

  return false;
}

/**
 * L3a Admin Guardrails & Allowlist submodule:
 * configured admin lookup, protected superadmin discovery/stripping,
 * login allowlist checks, RBAC platform_admin role resolution,
 * self-demotion prevention, and last-admin lockout guardrails.
 */
export function createAdminGuardrails(
  ctx: CreateAdminGuardrailsContext,
): AdminGuardrailsRuntime {
  const {
    domainExtension,
    authConfig,
    controlPlaneStore,
    orgDirectory,
    provider,
    activeProviderId,
    hasCustomDefaultPermissionsHook,
    getPermissionsCatalog,
    createRuntimeDefaultPermissionsConfig,
    ensureHydrated,
  } = ctx;

  const {
    orgStore,
    extractOrgUserIdentityInfo,
    findOrgUserByIdentityTokens,
    expandUserTokensWithEmails,
  } = orgDirectory;

  const mockFixtureUsers =
    activeProviderId === 'mock' ? (domainExtension.directoryFixtures?.users ?? []) : [];

  function collectConfiguredAdminLists(): ConfiguredAdminLists {
    const subjects = new Set<string>();
    const emails = new Set<string>();
    for (const list of [
      authConfig.adminSubjectIds,
      authConfig.feishu?.adminSubjectIds,
      authConfig.oidc?.adminSubjectIds,
    ]) {
      for (const raw of list ?? []) {
        const trimmed = raw.trim();
        if (trimmed) subjects.add(trimmed);
      }
    }
    for (const list of [
      authConfig.adminEmails,
      authConfig.feishu?.adminEmails,
      authConfig.oidc?.adminEmails,
    ]) {
      for (const raw of list ?? []) {
        const trimmed = raw.trim().toLowerCase();
        if (trimmed) emails.add(trimmed);
      }
    }
    return {
      adminSubjectIds: Array.from(subjects),
      adminEmails: Array.from(emails),
    };
  }

  function isIdentityConfiguredAdmin(
    identity: IdentityAdminCheckTarget,
    orgLookup: PermissionsOrgLookup = orgStore,
  ): boolean {
    const extIds = extractExternalIdentities({
      userId: identity.userId,
      externalProvider: identity.externalProvider,
      externalSubjectId: identity.externalSubjectId,
      externalIdentities: identity.externalIdentities,
      openId: identity.openId,
      unionId: identity.unionId,
    });
    const extTokens: string[] = [];
    if (extIds) {
      for (const [providerKey, subjectVal] of Object.entries(extIds)) {
        extTokens.push(subjectVal);
        extTokens.push(`${providerKey}:${subjectVal}`);
      }
    }
    const rawSeedTokens = [
      identity.userId,
      identity.externalSubjectId,
      identity.openId,
      identity.unionId,
      ...extTokens,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const seedTokens = rawSeedTokens.flatMap((v) =>
      buildUserIdAliases(v, identity.externalProvider ?? activeProviderId),
    );

    const matchedOrgUser = findOrgUserByIdentityTokens(
      seedTokens,
      orgLookup,
      identity.externalProvider ?? activeProviderId,
    );
    const orgInfo = matchedOrgUser ? extractOrgUserIdentityInfo(matchedOrgUser) : null;
    const allTokens = Array.from(new Set([...seedTokens, ...(orgInfo?.tokens ?? [])]));
    const allEmails = Array.from(
      new Set(
        [identity.email, orgInfo?.email]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((e) => e.trim()),
      ),
    );

    const configured = collectConfiguredAdminLists();
    const adminSubjects = new Set(configured.adminSubjectIds);
    const adminEmails = new Set(configured.adminEmails);

    for (const email of allEmails) {
      if (adminEmails.has(email.toLowerCase())) {
        return true;
      }
    }
    for (const tok of allTokens) {
      if (adminSubjects.has(tok)) {
        return true;
      }
    }

    if (provider.isConfiguredAdmin) {
      if (
        provider.isConfiguredAdmin({
          externalSubjectId: identity.externalSubjectId ?? matchedOrgUser?.externalSubjectId,
          userId: identity.userId ?? matchedOrgUser?.userId,
          email: allEmails[0],
        })
      ) {
        return true;
      }
      for (const email of allEmails) {
        if (provider.isConfiguredAdmin({ email })) {
          return true;
        }
      }
      for (const tok of allTokens) {
        if (
          provider.isConfiguredAdmin({
            userId: tok,
            externalSubjectId: tok,
            email: allEmails[0],
          })
        ) {
          return true;
        }
      }
    }

    return false;
  }

  function checkUserIsConfiguredAdmin(
    identity: Omit<IdentityAdminCheckTarget, 'externalProvider' | 'externalIdentities'>,
    orgLookup: PermissionsOrgLookup = orgStore,
  ): boolean {
    return isIdentityConfiguredAdmin(identity, orgLookup);
  }

  function checkLoginAllowedForUser(
    identity: AuthUserIdentity,
    config: PermissionsPolicyConfig | null,
  ): boolean {
    if (!config) {
      return true;
    }
    const isGuest = identity.isGuest === true || identity.userId === GUEST_USER_ID;
    return isUserAllowedToLogin({
      identity,
      allowlist: config.loginAllowlist,
      orgStore,
      catalog: getPermissionsCatalog(),
      isConfiguredAdmin: !isGuest && isIdentityConfiguredAdmin(identity, orgStore),
      isAssignedAdmin: !isGuest && hasAssignedPlatformAdminRole({ identity, config, orgStore }),
      isGuest: false,
    });
  }

  function collectProtectedAdmins(currentUser?: AuthUserIdentity): ProtectedAdminSummary[] {
    const byUserId = new Map<string, ProtectedAdminSummary>();
    const matchedTokensLower = new Set<string>();
    const matchedEmailsLower = new Set<string>();
    const inactiveTokensLower = new Set<string>();
    const inactiveEmailsLower = new Set<string>();

    const recordTokensAndEmail = (entry: ProtectedAdminSummary): void => {
      const rawTokens = [entry.userId, entry.externalSubjectId, entry.openId, entry.unionId];
      for (const raw of rawTokens) {
        if (!raw) continue;
        for (const alias of buildUserIdAliases(raw)) {
          matchedTokensLower.add(alias.toLowerCase());
        }
      }
      if (entry.email && entry.email.trim()) {
        matchedEmailsLower.add(entry.email.trim().toLowerCase());
      }
    };

    const mergeAdminSummary = (next: ProtectedAdminSummary): void => {
      const nextTokens = [next.userId, next.externalSubjectId, next.openId, next.unionId]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .flatMap((v) => buildUserIdAliases(v))
        .map((v) => v.toLowerCase());
      const existing =
        byUserId.get(next.userId) ??
        Array.from(byUserId.values()).find((item) => {
          const itemTokens = new Set(
            [item.userId, item.externalSubjectId, item.openId, item.unionId]
              .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
              .flatMap((v) => buildUserIdAliases(v))
              .map((v) => v.toLowerCase()),
          );
          return nextTokens.some((t) => itemTokens.has(t));
        });
      if (!existing) {
        byUserId.set(next.userId, next);
        recordTokensAndEmail(next);
        return;
      }
      const merged: ProtectedAdminSummary = {
        ...existing,
        email: existing.email ?? next.email,
        externalSubjectId: existing.externalSubjectId ?? next.externalSubjectId,
        openId: existing.openId ?? next.openId,
        unionId: existing.unionId ?? next.unionId,
        primaryDeptId: existing.primaryDeptId ?? next.primaryDeptId,
        deptIds: existing.deptIds ?? next.deptIds,
        avatarUrl: existing.avatarUrl ?? next.avatarUrl,
        jobTitle: existing.jobTitle ?? next.jobTitle,
        isEnvAdmin: Boolean(existing.isEnvAdmin || next.isEnvAdmin),
      };
      byUserId.set(existing.userId, merged);
      recordTokensAndEmail(merged);
    };

    for (const user of orgStore.listUsers()) {
      const info = extractOrgUserIdentityInfo(user);
      if (user.status !== 'active') {
        const rawInactiveTokens = [user.userId, user.externalSubjectId, info.openId, info.unionId];
        for (const raw of rawInactiveTokens) {
          if (!raw) continue;
          for (const alias of buildUserIdAliases(raw)) {
            inactiveTokensLower.add(alias.toLowerCase());
          }
        }
        if (info.email && info.email.trim()) {
          inactiveEmailsLower.add(info.email.trim().toLowerCase());
        }
        continue;
      }
      const isRoleAdmin =
        user.roles.includes('platform_admin') || info.attrRoles.includes('platform_admin');
      const isEnvAdmin = isIdentityConfiguredAdmin(
        {
          userId: user.userId,
          externalSubjectId: user.externalSubjectId,
          openId: info.openId,
          unionId: info.unionId,
          email: info.email ?? null,
        },
        orgStore,
      );
      if (isRoleAdmin || isEnvAdmin) {
        const deptIds =
          user.deptIds && user.deptIds.length > 0
            ? [...user.deptIds]
            : user.primaryDeptId
              ? [user.primaryDeptId]
              : undefined;
        mergeAdminSummary({
          userId: user.userId,
          name: user.displayName,
          email: info.email ?? null,
          ...(user.externalSubjectId ? { externalSubjectId: user.externalSubjectId } : {}),
          ...(info.openId ? { openId: info.openId } : {}),
          ...(info.unionId ? { unionId: info.unionId } : {}),
          ...(user.primaryDeptId ? { primaryDeptId: user.primaryDeptId } : {}),
          ...(deptIds && deptIds.length > 0 ? { deptIds } : {}),
          ...(info.avatarUrl ? { avatarUrl: info.avatarUrl } : {}),
          ...(info.jobTitle ? { jobTitle: info.jobTitle } : {}),
          isEnvAdmin,
        });
      }
    }

    if (isMockProvider(provider) && provider.listSyntheticPersonas) {
      for (const persona of provider.listSyntheticPersonas()) {
        const identity = provider.resolvePersonaIdentity(persona.personaId);
        if (!identity) {
          continue;
        }
        const matchedOrg = findOrgUserByIdentityTokens(
          [identity.userId, identity.externalSubjectId]
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .flatMap((v) => buildUserIdAliases(v)),
          orgStore,
        );
        if (matchedOrg && matchedOrg.status !== 'active') {
          continue;
        }
        const orgInfo = matchedOrg ? extractOrgUserIdentityInfo(matchedOrg) : null;
        const isEnvAdmin = isIdentityConfiguredAdmin(identity, orgStore);
        if (identity.roles.includes('platform_admin') || isEnvAdmin) {
          const primaryDeptId = matchedOrg?.primaryDeptId || identity.departmentId || undefined;
          const deptIds =
            matchedOrg?.deptIds && matchedOrg.deptIds.length > 0
              ? [...matchedOrg.deptIds]
              : primaryDeptId
                ? [primaryDeptId]
                : undefined;
          mergeAdminSummary({
            userId: identity.userId,
            name: identity.displayName,
            email: identity.email ?? orgInfo?.email ?? null,
            ...(identity.externalSubjectId || matchedOrg?.externalSubjectId
              ? { externalSubjectId: identity.externalSubjectId ?? matchedOrg?.externalSubjectId }
              : {}),
            ...(orgInfo?.openId ? { openId: orgInfo.openId } : {}),
            ...(orgInfo?.unionId ? { unionId: orgInfo.unionId } : {}),
            ...(primaryDeptId ? { primaryDeptId } : {}),
            ...(deptIds && deptIds.length > 0 ? { deptIds } : {}),
            ...(identity.avatarUrl || orgInfo?.avatarUrl
              ? { avatarUrl: identity.avatarUrl ?? orgInfo?.avatarUrl }
              : {}),
            ...(orgInfo?.jobTitle ? { jobTitle: orgInfo.jobTitle } : {}),
            isEnvAdmin,
          });
        }
      }
    }

    if (
      currentUser &&
      currentUser.isGuest !== true &&
      currentUser.userId !== GUEST_USER_ID
    ) {
      const matchedOrg = findOrgUserByIdentityTokens(
        [currentUser.userId, currentUser.externalSubjectId]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .flatMap((v) => buildUserIdAliases(v)),
        orgStore,
      );
      if (!matchedOrg || matchedOrg.status === 'active') {
        const orgInfo = matchedOrg ? extractOrgUserIdentityInfo(matchedOrg) : null;
        const isEnvAdmin = isIdentityConfiguredAdmin(currentUser, orgStore);
        if (currentUser.roles.includes('platform_admin') || isEnvAdmin) {
          const primaryDeptId = matchedOrg?.primaryDeptId || currentUser.departmentId || undefined;
          const deptIds =
            matchedOrg?.deptIds && matchedOrg.deptIds.length > 0
              ? [...matchedOrg.deptIds]
              : primaryDeptId
                ? [primaryDeptId]
                : undefined;
          mergeAdminSummary({
            userId: currentUser.userId,
            name: currentUser.displayName,
            email: currentUser.email ?? orgInfo?.email ?? null,
            ...(currentUser.externalSubjectId || matchedOrg?.externalSubjectId
              ? { externalSubjectId: currentUser.externalSubjectId ?? matchedOrg?.externalSubjectId }
              : {}),
            ...(orgInfo?.openId ? { openId: orgInfo.openId } : {}),
            ...(orgInfo?.unionId ? { unionId: orgInfo.unionId } : {}),
            ...(primaryDeptId ? { primaryDeptId } : {}),
            ...(deptIds && deptIds.length > 0 ? { deptIds } : {}),
            ...(currentUser.avatarUrl || orgInfo?.avatarUrl
              ? { avatarUrl: currentUser.avatarUrl ?? orgInfo?.avatarUrl }
              : {}),
            ...(orgInfo?.jobTitle ? { jobTitle: orgInfo.jobTitle } : {}),
            isEnvAdmin,
          });
        }
      }
    }

    const configuredAdmins = collectConfiguredAdminLists();
    for (const rawSub of configuredAdmins.adminSubjectIds) {
      const sub = rawSub.trim();
      if (!sub) {
        continue;
      }
      const aliases = buildUserIdAliases(sub, activeProviderId);
      if (
        aliases.some(
          (alias) =>
            matchedTokensLower.has(alias.toLowerCase()) ||
            inactiveTokensLower.has(alias.toLowerCase()),
        )
      ) {
        continue;
      }
      const colonIdx = sub.indexOf(':');
      const stripped =
        colonIdx > 0 && colonIdx < sub.length - 1 ? sub.slice(colonIdx + 1) : sub;
      mergeAdminSummary({
        userId: sub,
        name: stripped,
        email: null,
        externalSubjectId: stripped,
        ...(stripped.startsWith('ou_') ? { openId: stripped } : {}),
        ...(stripped.startsWith('on_') ? { unionId: stripped } : {}),
        isEnvAdmin: true,
      });
    }

    for (const rawEmail of configuredAdmins.adminEmails) {
      const email = rawEmail.trim().toLowerCase();
      if (!email || matchedEmailsLower.has(email) || inactiveEmailsLower.has(email)) {
        continue;
      }
      mergeAdminSummary({
        userId: email,
        name: email,
        email,
        isEnvAdmin: true,
      });
    }

    return Array.from(byUserId.values()).sort((a, b) => a.userId.localeCompare(b.userId));
  }

  function buildProtectedSuperAdminPredicate(
    protectedAdmins: readonly ProtectedAdminSummary[] = collectProtectedAdmins(),
  ): (userId: string) => boolean {
    const protectedTokenLower = new Set<string>();
    const protectedEmailLower = new Set<string>();

    const addToken = (raw: string | undefined): void => {
      if (!raw || !raw.trim()) return;
      for (const alias of buildUserIdAliases(raw)) {
        protectedTokenLower.add(alias.toLowerCase());
      }
    };
    const addEmail = (raw: string | null | undefined): void => {
      const norm = raw?.trim().toLowerCase();
      if (norm) {
        protectedEmailLower.add(norm);
      }
    };

    for (const admin of protectedAdmins) {
      addToken(admin.userId);
      addToken(admin.externalSubjectId);
      addToken(admin.openId);
      addToken(admin.unionId);
      addEmail(admin.email);
    }
    const configuredAdmins = collectConfiguredAdminLists();
    for (const sub of configuredAdmins.adminSubjectIds) {
      addToken(sub);
    }
    for (const email of configuredAdmins.adminEmails) {
      addEmail(email);
    }

    for (const user of orgStore.listUsers()) {
      const info = extractOrgUserIdentityInfo(user);
      const isRoleAdmin =
        user.roles.includes('platform_admin') || info.attrRoles.includes('platform_admin');
      const isEnvAdmin = isIdentityConfiguredAdmin(
        {
          userId: user.userId,
          externalSubjectId: user.externalSubjectId,
          openId: info.openId,
          unionId: info.unionId,
          email: info.email ?? null,
        },
        orgStore,
      );
      if (isRoleAdmin || isEnvAdmin) {
        for (const tok of info.tokens) addToken(tok);
        addEmail(info.email);
      }
    }

    for (const fixtureUser of mockFixtureUsers) {
      const info = extractOrgUserIdentityInfo(fixtureUser);
      const rawRoles = (fixtureUser as { readonly roles?: readonly string[] }).roles ?? [];
      const isRoleAdmin =
        rawRoles.includes('platform_admin') || info.attrRoles.includes('platform_admin');
      const isEnvAdmin = isIdentityConfiguredAdmin(
        {
          userId: fixtureUser.userId,
          externalSubjectId: fixtureUser.externalSubjectId,
          openId: info.openId,
          unionId: info.unionId,
          email: info.email ?? null,
        },
        orgStore,
      );
      if (isRoleAdmin || isEnvAdmin) {
        for (const tok of info.tokens) addToken(tok);
        addEmail(info.email);
      }
    }

    return (rawUserId: string): boolean => {
      const trimmed = rawUserId.trim();
      if (!trimmed) {
        return false;
      }
      const group = resolveUserAliasEquivalenceGroup(
        trimmed,
        orgStore,
        mockFixtureUsers.length > 0 ? mockFixtureUsers : undefined,
      );
      const candidates = [trimmed, group.canonicalUserId, ...group.aliases];
      for (const candidate of candidates) {
        const lower = candidate.toLowerCase();
        if (protectedTokenLower.has(lower) || protectedEmailLower.has(lower)) {
          return true;
        }
        if (
          isIdentityConfiguredAdmin({ userId: candidate, externalSubjectId: candidate }, orgStore)
        ) {
          return true;
        }
      }
      return false;
    };
  }

  function stripProtectedSuperAdminRoleAssignments(
    config: PermissionsPolicyConfig,
    protectedAdmins?: readonly ProtectedAdminSummary[],
  ): PermissionsPolicyConfig {
    const rawAssignments = config.userRoleAssignments ?? {};
    const keys = Object.keys(rawAssignments);
    const isProtected = buildProtectedSuperAdminPredicate(protectedAdmins);
    const cleanedAssignments: Record<string, readonly string[]> = {};
    let changed = false;
    for (const key of keys) {
      if (isProtected(key)) {
        changed = true;
        continue;
      }
      const rawRoleIds = rawAssignments[key] ?? [];
      const roleIds = rawRoleIds.filter(
        (id) => id === PLATFORM_ADMIN_ROLE_ID || !isReservedSuperAdminRoleIdOrName(id),
      );
      if (roleIds.length !== rawRoleIds.length) {
        changed = true;
      }
      cleanedAssignments[key] = roleIds;
    }
    const rawRoles = config.roles ?? [BUILTIN_DEFAULT_ROLE, BUILTIN_ADMIN_ROLE];
    const cleanedRoles = rawRoles.filter(
      (r) =>
        r.id === DEFAULT_FALLBACK_ROLE_ID ||
        r.id === PLATFORM_ADMIN_ROLE_ID ||
        !isReservedSuperAdminRoleIdOrName(r.id, r.name),
    );
    if (!changed && cleanedRoles.length === rawRoles.length) {
      return config;
    }
    return {
      ...config,
      roles: cleanedRoles,
      userRoleAssignments: cleanedAssignments,
    };
  }

  async function hasAssignedPlatformAdminRoleForIdentity(
    identity: AuthUserIdentity,
    lookup: PermissionsOrgLookup = orgStore,
    hasSavedPolicyRow?: boolean,
  ): Promise<boolean> {
    if (identity.isGuest === true || identity.userId === GUEST_USER_ID) {
      return false;
    }
    const identityProvider = identity.externalProvider ?? activeProviderId;
    const allowFixtureUsers = activeProviderId === 'mock' || identity.isSynthetic === true;
    const candidateAliases = new Set<string>();
    const addAliases = (raw: string | undefined, tokenProvider?: string): void => {
      if (!raw || !raw.trim()) return;
      for (const alias of buildUserIdAliases(raw.trim(), tokenProvider ?? identityProvider)) {
        candidateAliases.add(alias);
      }
    };
    addAliases(identity.userId);
    addAliases(identity.externalSubjectId);
    if (identity.externalIdentities) {
      for (const [providerKey, subjectVal] of Object.entries(identity.externalIdentities)) {
        addAliases(`${providerKey}:${subjectVal}`, providerKey);
        addAliases(subjectVal, providerKey);
      }
    }
    const group = resolveUserAliasEquivalenceGroup(
      identity.userId,
      orgStore,
      allowFixtureUsers ? domainExtension.directoryFixtures?.users : undefined,
      identityProvider,
    );
    addAliases(group.canonicalUserId);
    for (const alias of group.aliases) {
      addAliases(alias);
    }
    const matchedOrg = findOrgUserByIdentityTokens(
      Array.from(candidateAliases),
      lookup,
      identityProvider,
    );
    if (matchedOrg) {
      const info = extractOrgUserIdentityInfo(matchedOrg);
      for (const tok of info.tokens) {
        addAliases(tok, matchedOrg.externalProvider ?? identityProvider);
      }
    }
    for (const candidate of candidateAliases) {
      const assignment = await controlPlaneStore.getUserRoleAssignment(
        domainExtension.domainId,
        candidate,
      );
      if (assignment.hasExplicitAssignment && assignment.roleIds.includes(PLATFORM_ADMIN_ROLE_ID)) {
        return true;
      }
    }
    if (hasCustomDefaultPermissionsHook && hasSavedPolicyRow !== true) {
      const rawMeta = await controlPlaneStore.getPermissionsPolicyMetadata(
        domainExtension.domainId,
      );
      if (!rawMeta) {
        const defaultConfig = createRuntimeDefaultPermissionsConfig(getPermissionsCatalog());
        if (hasAssignedPlatformAdminRole({ identity, config: defaultConfig, orgStore: lookup })) {
          return true;
        }
      }
    }
    return false;
  }

  async function resolveIdentityWithRbacAdmin(
    baseIdentity: AuthUserIdentity,
    options?: {
      readonly preloadedConfig?: PermissionsPolicyConfig | null;
      readonly orgLookup?: PermissionsOrgLookup;
    },
  ): Promise<ResolvedIdentityWithRbacAdmin> {
    const lookup = options?.orgLookup ?? orgStore;
    const isGuest = baseIdentity.isGuest === true || baseIdentity.userId === GUEST_USER_ID;
    const isEnvAdmin = !isGuest && isIdentityConfiguredAdmin(baseIdentity, lookup);

    let config: PermissionsPolicyConfig | null = null;
    let isAssignedAdmin = false;
    if (options?.preloadedConfig !== undefined) {
      config = options.preloadedConfig;
      isAssignedAdmin =
        !isGuest &&
        hasAssignedPlatformAdminRole({
          identity: baseIdentity,
          config,
          orgStore: lookup,
        });
    } else if (!isGuest && !isEnvAdmin && !baseIdentity.roles.includes('platform_admin')) {
      await ensureHydrated();
      isAssignedAdmin = await hasAssignedPlatformAdminRoleForIdentity(baseIdentity, lookup);
    }

    const isAdmin =
      !isGuest &&
      (baseIdentity.roles.includes('platform_admin') || isEnvAdmin || isAssignedAdmin);
    const identity: AuthUserIdentity =
      isAdmin && !baseIdentity.roles.includes('platform_admin')
        ? {
            ...baseIdentity,
            roles: ['platform_admin'],
          }
        : baseIdentity;
    return { identity, isEnvAdmin, isAssignedAdmin, isAdmin, config };
  }

  function buildCurrentAdminUserPredicate(
    config: PermissionsPolicyConfig,
    protectedAdmins?: readonly ProtectedAdminSummary[],
  ): (userId: string) => boolean {
    const isProtected = buildProtectedSuperAdminPredicate(protectedAdmins);
    const assignedAdminTokensLower = new Set<string>();
    for (const [rawUserId, roleIds] of Object.entries(config.userRoleAssignments ?? {})) {
      if (!Array.isArray(roleIds) || !roleIds.includes(PLATFORM_ADMIN_ROLE_ID)) {
        continue;
      }
      for (const tok of expandUserTokensWithEmails(rawUserId)) {
        assignedAdminTokensLower.add(tok);
      }
    }
    return (rawUserId: string): boolean => {
      const trimmed = rawUserId.trim();
      if (!trimmed) {
        return false;
      }
      if (isProtected(trimmed)) {
        return true;
      }
      for (const candidate of expandUserTokensWithEmails(trimmed)) {
        if (assignedAdminTokensLower.has(candidate)) {
          return true;
        }
      }
      return false;
    };
  }

  function collectAllowedLegacyScopeUserTokens(
    rule: PermissionRuleV2 | undefined,
  ): ReadonlySet<string> | undefined {
    if (!rule) {
      return undefined;
    }
    const rawTokens = collectRuleScopeUserTokens(rule.scope);
    if (rawTokens.length === 0) {
      return undefined;
    }
    const expanded = new Set<string>();
    for (const tok of rawTokens) {
      for (const alias of expandUserTokensWithEmails(tok)) {
        expanded.add(alias);
      }
    }
    return expanded;
  }

  function validateAdminRoleAssignmentGuardrails(input: {
    readonly actorIdentity: AuthUserIdentity;
    readonly currentAssignments: Readonly<Record<string, readonly string[]>>;
    readonly nextAssignments: Readonly<Record<string, readonly string[]>>;
    readonly protectedAdmins: readonly ProtectedAdminSummary[];
    readonly isProtectedSuperAdmin: (userId: string) => boolean;
  }): AdminRoleAssignmentGuardrailResult {
    const actorExtIds = extractExternalIdentities({
      userId: input.actorIdentity.userId,
      externalProvider: input.actorIdentity.externalProvider,
      externalSubjectId: input.actorIdentity.externalSubjectId,
      externalIdentities: input.actorIdentity.externalIdentities,
    });
    const actorExtTokens: string[] = [];
    if (actorExtIds) {
      for (const [providerKey, subjectVal] of Object.entries(actorExtIds)) {
        actorExtTokens.push(subjectVal);
        actorExtTokens.push(`${providerKey}:${subjectVal}`);
      }
    }
    const actorSeedTokens = [
      input.actorIdentity.userId,
      input.actorIdentity.externalSubjectId,
      input.actorIdentity.email,
      ...actorExtTokens,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const actorAliasesLower = new Set<string>();
    for (const seed of actorSeedTokens) {
      for (const tok of expandUserTokensWithEmails(seed)) {
        actorAliasesLower.add(tok);
      }
    }
    const actorIsProtected = Array.from(actorAliasesLower).some((tok) =>
      input.isProtectedSuperAdmin(tok),
    );
    if (!actorIsProtected) {
      const matchesActorKey = (assignmentKey: string): boolean => {
        for (const tok of expandUserTokensWithEmails(assignmentKey)) {
          if (actorAliasesLower.has(tok)) {
            return true;
          }
        }
        return false;
      };
      const hadPlatformAdmin = Object.entries(input.currentAssignments).some(
        ([key, roles]) => roles.includes(PLATFORM_ADMIN_ROLE_ID) && matchesActorKey(key),
      );
      const keepsPlatformAdmin = Object.entries(input.nextAssignments).some(
        ([key, roles]) => roles.includes(PLATFORM_ADMIN_ROLE_ID) && matchesActorKey(key),
      );
      if (hadPlatformAdmin && !keepsPlatformAdmin) {
        return {
          ok: false,
          code: 'ADMIN_SELF_DEMOTION_FORBIDDEN',
          message:
            'Cannot revoke your own platform_admin role; another administrator must perform this change',
        };
      }
    }

    const knownUsers = [...(orgStore?.listUsers?.() ?? []), ...mockFixtureUsers];
    const hasDirectory = knownUsers.length > 0;
    const findDirectoryUserForKey = (rawKey: string) => {
      const keyTokens = expandUserTokensWithEmails(rawKey);
      for (const user of knownUsers) {
        const attrs = (user.attributes ?? {}) as Record<string, unknown>;
        const userEmail =
          typeof attrs.email === 'string' && attrs.email.trim()
            ? attrs.email.trim().toLowerCase()
            : '';
        const candidates = [
          user.userId,
          user.externalSubjectId,
          typeof attrs.openId === 'string' ? attrs.openId : undefined,
          typeof attrs.open_id === 'string' ? attrs.open_id : undefined,
          typeof attrs.unionId === 'string' ? attrs.unionId : undefined,
          typeof attrs.union_id === 'string' ? attrs.union_id : undefined,
          userEmail || undefined,
        ]
          .map((v) => v?.trim().toLowerCase() ?? '')
          .filter(Boolean);
        if (
          candidates.some(
            (c) =>
              keyTokens.has(c) ||
              (!c.includes('@') &&
                (c.startsWith('feishu:')
                  ? keyTokens.has(c.slice('feishu:'.length))
                  : keyTokens.has(`feishu:${c}`))),
          )
        ) {
          return user;
        }
      }
      return null;
    };

    let remainingAdminCount = input.protectedAdmins.length;
    const countedCanonicalIds = new Set<string>();
    for (const [rawUserId, roleIds] of Object.entries(input.nextAssignments)) {
      if (!roleIds.includes(PLATFORM_ADMIN_ROLE_ID)) {
        continue;
      }
      if (rawUserId.trim().toLowerCase() === GUEST_USER_ID) {
        continue;
      }
      const group = resolveUserAliasEquivalenceGroup(
        rawUserId,
        orgStore,
        mockFixtureUsers.length > 0 ? mockFixtureUsers : undefined,
      );
      const canonicalLower = group.canonicalUserId.toLowerCase();
      if (countedCanonicalIds.has(canonicalLower)) {
        continue;
      }
      const matchedUser = findDirectoryUserForKey(rawUserId);
      if (matchedUser) {
        if (matchedUser.status !== 'active') {
          continue;
        }
      } else if (hasDirectory) {
        const matchesLiveActor = Array.from(expandUserTokensWithEmails(rawUserId)).some((tok) =>
          actorAliasesLower.has(tok),
        );
        if (!matchesLiveActor) {
          continue;
        }
      }
      countedCanonicalIds.add(canonicalLower);
      remainingAdminCount += 1;
    }

    if (remainingAdminCount === 0) {
      return {
        ok: false,
        code: 'LAST_ADMIN_LOCKOUT_FORBIDDEN',
        message: 'Cannot remove the last remaining administrator',
      };
    }

    return { ok: true };
  }

  return {
    collectConfiguredAdminLists,
    isIdentityConfiguredAdmin,
    checkUserIsConfiguredAdmin,
    checkLoginAllowedForUser,
    collectProtectedAdmins,
    buildProtectedSuperAdminPredicate,
    stripProtectedSuperAdminRoleAssignments,
    hasAssignedPlatformAdminRoleForIdentity,
    resolveIdentityWithRbacAdmin,
    buildCurrentAdminUserPredicate,
    collectAllowedLegacyScopeUserTokens,
    validateAdminRoleAssignmentGuardrails,
    isAllowlistEntryPinnedToProtectedAdmin,
  };
}
