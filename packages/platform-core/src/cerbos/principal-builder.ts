import type {
  CerbosPrincipal,
  PlatformRole,
} from '@local-bi/contracts';
import type { PlatformSession } from '../auth/session-store.ts';
import { GUEST_USER_ID } from '../auth/guest-session.ts';
import type { OrgDirectoryStore } from '../org-sync/directory-store.ts';
import type { CerbosRuntimeEnv } from './config.ts';

export interface PrincipalOrgDirectoryLookup {
  getUser(userId: string): {
    readonly userId: string;
    readonly primaryDeptId: string;
    readonly status: 'active' | 'inactive';
    readonly ancestorDeptIds: readonly string[];
    readonly deptIds: readonly string[];
    readonly roles: readonly PlatformRole[];
    readonly permVersion: number;
    readonly isSynthetic: boolean;
    readonly attributes?: Record<string, unknown>;
  } | null;
  getDepartment(deptId: string): {
    readonly deptId: string;
    readonly isDeleted: boolean;
  } | null;
  listDepartments(): readonly {
    readonly deptId: string;
    readonly ancestorDeptIds: readonly string[];
    readonly isDeleted: boolean;
  }[];
}

export interface BuildCerbosPrincipalInput {
  readonly session: PlatformSession;
  readonly orgStore?: OrgDirectoryStore | PrincipalOrgDirectoryLookup;
  readonly runtimeEnv?: CerbosRuntimeEnv;
  readonly defaultMenus?: readonly string[];
}

export interface BuildCerbosPrincipalResult {
  readonly allowed: boolean;
  readonly principal: CerbosPrincipal;
  readonly reason?: 'user_inactive';
}

const FORBIDDEN_CUSTOM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function dedupStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (typeof val === 'string' && val.length > 0 && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function sanitizeCustomValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (Array.isArray(value)) {
    const cleaned: unknown[] = [];
    for (const item of value) {
      if (item === null || typeof item === 'string' || typeof item === 'boolean') {
        cleaned.push(item);
      } else if (typeof item === 'number' && Number.isFinite(item)) {
        cleaned.push(item);
      }
    }
    return cleaned;
  }
  return undefined;
}

function sanitizeCustomAttributes(
  raw: Record<string, unknown> | undefined,
): Readonly<Record<string, unknown>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_CUSTOM_KEYS.has(key)) {
      continue;
    }
    const sanitized = sanitizeCustomValue(raw[key]);
    if (sanitized !== undefined) {
      out[key] = sanitized;
    }
  }
  return out;
}

export function buildCerbosPrincipal(input: BuildCerbosPrincipalInput): BuildCerbosPrincipalResult {
  const { session, orgStore, runtimeEnv = 'dev', defaultMenus = [] } = input;
  const isGuest = session.user.isGuest === true || session.user.userId === GUEST_USER_ID;
  const isSessionActive = session.status === 'active';

  if (isGuest) {
    const isActive = isSessionActive;
    const isSynthetic = Boolean(session.user.isSynthetic);
    const roles: readonly PlatformRole[] = ['platform_user'];
    const primaryDeptId = session.user.departmentId;
    const baseDeptIds = dedupStrings([primaryDeptId]);
    const ancestorDeptIds = dedupStrings(session.user.ancestorDeptIds);
    const custom = { isGuest: true };
    const principal: CerbosPrincipal = {
      id: session.user.userId,
      roles,
      attr: {
        status: isActive ? 'active' : 'inactive',
        env: runtimeEnv,
        is_synthetic: isSynthetic,
        primary_dept_id: primaryDeptId,
        dept_ids: baseDeptIds,
        ancestor_dept_ids: ancestorDeptIds,
        allowed_dept_ids: isActive ? ['*'] : [],
        allowed_agg_dept_ids: isActive ? ['*'] : [],
        allowed_menus: isActive ? ['*'] : [],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: isActive,
        perm_version: session.permVersion,
        security_epoch: session.securityEpoch,
        custom,
      },
    };
    if (!isActive) {
      return { allowed: false, principal, reason: 'user_inactive' };
    }
    return { allowed: true, principal };
  }

  const liveUser = orgStore?.getUser(session.user.userId) ?? null;

  const isDirectoryActive = liveUser === null || liveUser.status === 'active';
  const isActive = isSessionActive && isDirectoryActive;

  const roles: readonly PlatformRole[] = liveUser
    ? [...liveUser.roles]
    : [...session.user.roles];
  const primaryDeptId = liveUser ? liveUser.primaryDeptId : session.user.departmentId;
  const baseDeptIds = dedupStrings(
    liveUser
      ? [liveUser.primaryDeptId, ...liveUser.deptIds]
      : [session.user.departmentId],
  );
  const ancestorDeptIds = dedupStrings(
    liveUser ? liveUser.ancestorDeptIds : session.user.ancestorDeptIds,
  );
  const permVersion = liveUser ? liveUser.permVersion : session.permVersion;
  const isSynthetic = liveUser ? Boolean(liveUser.isSynthetic) : Boolean(session.user.isSynthetic);
  const custom = sanitizeCustomAttributes(liveUser?.attributes);

  const seedDeptSet = new Set(baseDeptIds);
  const expandedDeptIds: string[] = [];

  if (orgStore) {
    for (const deptId of baseDeptIds) {
      const existingDept = orgStore.getDepartment(deptId);
      if (!existingDept || !existingDept.isDeleted) {
        expandedDeptIds.push(deptId);
      }
    }
    for (const dept of orgStore.listDepartments()) {
      if (dept.isDeleted) {
        continue;
      }
      if (seedDeptSet.has(dept.deptId) || dept.ancestorDeptIds.some((anc) => seedDeptSet.has(anc))) {
        expandedDeptIds.push(dept.deptId);
      }
    }
  } else {
    expandedDeptIds.push(...baseDeptIds);
  }

  if (isStringArray(custom.allowedDeptIds)) {
    expandedDeptIds.push(...custom.allowedDeptIds);
  }

  const allowedDeptIds = isActive ? dedupStrings(expandedDeptIds) : [];
  const isAdmin = roles.includes('platform_admin');

  const allowedAggDeptIds: readonly string[] = !isActive
    ? []
    : isAdmin
      ? ['*']
      : isStringArray(custom.allowedAggDeptIds)
        ? dedupStrings(custom.allowedAggDeptIds)
        : allowedDeptIds;

  const allowedMenus: readonly string[] = !isActive
    ? []
    : isAdmin
      ? ['*']
      : isStringArray(custom.allowedMenus)
        ? dedupStrings(custom.allowedMenus)
        : dedupStrings(defaultMenus);

  const allowDetailDrilldown = isActive && custom.allowDetailDrilldown !== false;
  const delegatedUserIds =
    isActive && isStringArray(custom.delegatedUserIds) ? dedupStrings(custom.delegatedUserIds) : [];
  const allowedProjectIds =
    isActive && isStringArray(custom.allowedProjectIds)
      ? dedupStrings(custom.allowedProjectIds)
      : [];

  const principal: CerbosPrincipal = {
    id: session.user.userId,
    roles,
    attr: {
      status: isActive ? 'active' : 'inactive',
      env: runtimeEnv,
      is_synthetic: isSynthetic,
      primary_dept_id: primaryDeptId,
      dept_ids: baseDeptIds,
      ancestor_dept_ids: ancestorDeptIds,
      allowed_dept_ids: allowedDeptIds,
      allowed_agg_dept_ids: allowedAggDeptIds,
      allowed_menus: allowedMenus,
      delegated_user_ids: delegatedUserIds,
      allowed_project_ids: allowedProjectIds,
      allow_detail_drilldown: allowDetailDrilldown,
      perm_version: permVersion,
      security_epoch: session.securityEpoch,
      custom,
    },
  };

  if (!isActive) {
    return { allowed: false, principal, reason: 'user_inactive' };
  }
  return { allowed: true, principal };
}
