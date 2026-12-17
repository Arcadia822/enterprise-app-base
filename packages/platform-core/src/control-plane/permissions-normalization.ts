import type {
  LoginAllowlistConfig,
  LoginAllowlistEntryRecord,
  LoginAllowlistEntryType,
  PermissionsPolicyConfig,
  UserRoleAssignmentRecord,
  UserRoleAssignmentsMap,
} from '@local-bi/contracts';
import { normalizePermissionsPolicyConfig } from '../auth/permissions-resolver.ts';

export function extractNormalizedUserRoleAssignments(
  domainId: string,
  config: PermissionsPolicyConfig,
  assignedBy: string | null,
  assignedAt: string,
): UserRoleAssignmentRecord[] {
  const normalizedDomainId = domainId.trim();
  const rawMap = config.userRoleAssignments ?? {};
  const seen = new Set<string>();
  const rows: UserRoleAssignmentRecord[] = [];

  const sortedUserEntries = Object.entries(rawMap).sort(([a], [b]) => a.localeCompare(b));
  for (const [rawUserId, roleIds] of sortedUserEntries) {
    const userId = rawUserId.trim();
    if (!userId || !Array.isArray(roleIds)) {
      continue;
    }
    let orderIndex = 0;
    for (const rawRoleId of roleIds) {
      if (typeof rawRoleId !== 'string') {
        continue;
      }
      const roleId = rawRoleId.trim();
      if (!roleId) {
        continue;
      }
      const key = `${userId}\u0000${roleId}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      rows.push({
        domainId: normalizedDomainId,
        userId,
        roleId,
        orderIndex,
        assignedBy,
        assignedAt,
      });
      orderIndex += 1;
    }
  }

  return rows;
}

export function extractNormalizedLoginAllowlistEntries(
  domainId: string,
  config: PermissionsPolicyConfig,
  createdBy: string | null,
  createdAt: string,
): LoginAllowlistEntryRecord[] {
  const normalizedDomainId = domainId.trim();
  const allowlist = config.loginAllowlist;
  const seen = new Set<string>();
  const rows: LoginAllowlistEntryRecord[] = [];

  const pushEntries = (
    entryType: LoginAllowlistEntryType,
    values: readonly string[] | undefined,
    lowercase: boolean,
  ): void => {
    if (!Array.isArray(values)) {
      return;
    }
    for (const raw of values) {
      if (typeof raw !== 'string') {
        continue;
      }
      const trimmed = raw.trim();
      const entryValue = lowercase ? trimmed.toLowerCase() : trimmed;
      if (!entryValue) {
        continue;
      }
      const key = `${entryType}\u0000${entryValue}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      rows.push({
        domainId: normalizedDomainId,
        entryType,
        entryValue,
        createdBy,
        createdAt,
      });
    }
  };

  pushEntries('user_id', allowlist?.allowedUserIds, false);
  pushEntries('email', allowlist?.allowedEmails, true);
  pushEntries('dept_id', allowlist?.allowedDeptIds, false);

  rows.sort(
    (a, b) =>
      a.entryType.localeCompare(b.entryType) ||
      a.entryValue.localeCompare(b.entryValue),
  );
  return rows;
}

export function buildSlimPermissionsConfigBlob(
  config: PermissionsPolicyConfig,
): PermissionsPolicyConfig {
  const explicitEmptyAssignments: Record<string, readonly string[]> = {};
  if (config.userRoleAssignments) {
    for (const [userId, roleIds] of Object.entries(config.userRoleAssignments)) {
      if (Array.isArray(roleIds) && roleIds.length === 0) {
        Object.defineProperty(explicitEmptyAssignments, userId, {
          value: [],
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
  }
  return {
    ...config,
    userRoleAssignments: explicitEmptyAssignments,
    loginAllowlist: {
      mode: 'allowlist',
      allowedUserIds: [],
      allowedEmails: [],
      allowedDeptIds: [],
    },
  };
}

export function buildUserRoleAssignmentsMapFromRows(
  rows: readonly UserRoleAssignmentRecord[],
): UserRoleAssignmentsMap {
  const byUser = new Map<string, Array<{ readonly roleId: string; readonly orderIndex: number; readonly seq: number }>>();
  for (let seq = 0; seq < rows.length; seq += 1) {
    const row = rows[seq]!;
    const userId = row.userId.trim();
    const roleId = row.roleId.trim();
    if (!userId || !roleId) {
      continue;
    }
    let list = byUser.get(userId);
    if (!list) {
      list = [];
      byUser.set(userId, list);
    }
    if (!list.some((item) => item.roleId === roleId)) {
      list.push({
        roleId,
        orderIndex: typeof row.orderIndex === 'number' && Number.isFinite(row.orderIndex) ? row.orderIndex : seq,
        seq,
      });
    }
  }
  const out: Record<string, string[]> = {};
  const sortedUsers = Array.from(byUser.keys()).sort((a, b) => a.localeCompare(b));
  for (const userId of sortedUsers) {
    const ordered = byUser
      .get(userId)!
      .sort((a, b) => a.orderIndex - b.orderIndex || a.seq - b.seq || a.roleId.localeCompare(b.roleId))
      .map((item) => item.roleId);
    Object.defineProperty(out, userId, {
      value: ordered,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

export function buildLoginAllowlistFromRows(
  rows: readonly LoginAllowlistEntryRecord[],
): LoginAllowlistConfig {
  const allowedUserIds: string[] = [];
  const allowedEmails: string[] = [];
  const allowedDeptIds: string[] = [];
  const seenUser = new Set<string>();
  const seenEmail = new Set<string>();
  const seenDept = new Set<string>();

  for (const row of rows) {
    const value = row.entryValue.trim();
    if (!value) {
      continue;
    }
    if (row.entryType === 'user_id') {
      if (!seenUser.has(value)) {
        seenUser.add(value);
        allowedUserIds.push(value);
      }
    } else if (row.entryType === 'email') {
      const normalized = value.toLowerCase();
      if (!seenEmail.has(normalized)) {
        seenEmail.add(normalized);
        allowedEmails.push(normalized);
      }
    } else if (row.entryType === 'dept_id') {
      if (!seenDept.has(value)) {
        seenDept.add(value);
        allowedDeptIds.push(value);
      }
    }
  }

  return {
    mode: 'allowlist',
    allowedUserIds,
    allowedEmails,
    allowedDeptIds,
  };
}

export function hydratePermissionsConfigFromNormalizedRows(
  baseConfig: PermissionsPolicyConfig,
  assignmentRows: readonly UserRoleAssignmentRecord[],
  allowlistRows: readonly LoginAllowlistEntryRecord[],
): PermissionsPolicyConfig {
  let userRoleAssignments: UserRoleAssignmentsMap;
  if (assignmentRows.length > 0) {
    const merged: Record<string, readonly string[]> = {};
    if (baseConfig.userRoleAssignments) {
      for (const [userId, roleIds] of Object.entries(baseConfig.userRoleAssignments)) {
        if (Array.isArray(roleIds) && roleIds.length === 0) {
          Object.defineProperty(merged, userId, {
            value: [],
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }
    }
    const fromRows = buildUserRoleAssignmentsMapFromRows(assignmentRows);
    for (const [userId, roleIds] of Object.entries(fromRows)) {
      Object.defineProperty(merged, userId, {
        value: roleIds,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    userRoleAssignments = merged;
  } else {
    userRoleAssignments = baseConfig.userRoleAssignments ?? {};
  }

  const loginAllowlist =
    allowlistRows.length > 0
      ? buildLoginAllowlistFromRows(allowlistRows)
      : baseConfig.loginAllowlist;

  return normalizePermissionsPolicyConfig({
    ...baseConfig,
    userRoleAssignments,
    loginAllowlist,
  });
}
