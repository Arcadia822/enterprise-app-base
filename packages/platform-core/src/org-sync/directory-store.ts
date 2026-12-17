import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  normalizeAuthProviderId,
  normalizeExternalIdentities,
  type OrgDirectoryDepartmentRecord,
  type OrgDirectorySnapshot,
  type OrgDirectoryUserRecord,
  type OrgSyncCursor,
  type PlatformRole,
} from '@local-bi/contracts';

const DEFAULT_MAX_DEDUP_ENTRIES = 10_000;

export interface InMemoryOrgDirectoryStoreOptions {
  readonly maxDedupEntries?: number;
}

export interface OrgDirectoryStore {
  getDepartment(deptId: string): OrgDirectoryDepartmentRecord | null;
  listDepartments(): readonly OrgDirectoryDepartmentRecord[];
  upsertDepartment(record: OrgDirectoryDepartmentRecord): void;
  getUser(userId: string): OrgDirectoryUserRecord | null;
  getUserByExternalSubject(
    externalProvider: string,
    externalSubjectId: string,
  ): OrgDirectoryUserRecord | null;
  listUsers(): readonly OrgDirectoryUserRecord[];
  upsertUser(record: OrgDirectoryUserRecord): void;
  hasProcessedEvent(eventId: string): boolean;
  recordProcessedEvent(eventId: string): void;
  getCursor(): OrgSyncCursor | null;
  setCursor(cursor: OrgSyncCursor | null): void;
  exportSnapshot(providerId: string, nowMs?: number): OrgDirectorySnapshot;
  importSnapshot(snapshot: OrgDirectorySnapshot): void;
  saveSnapshotAtomic(filePath: string, providerId: string, nowMs?: number): OrgDirectorySnapshot;
  loadSnapshot(filePath: string): OrgDirectorySnapshot | null;
}

function makeExternalSubjectKey(externalProvider: string, externalSubjectId: string): string {
  return `${externalProvider.trim().toLowerCase()}\u0000${externalSubjectId}`;
}

function cloneUnknownValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => cloneUnknownValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = cloneUnknownValue(v);
    }
    return out;
  }
  return value;
}

function cloneAttributes(
  attributes: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (attributes === undefined) {
    return undefined;
  }
  const cloned = cloneUnknownValue(attributes) as Record<string, unknown>;
  if ('feishuUserId' in cloned) {
    const normalized = nonEmptyString(cloned.feishuUserId);
    if (normalized !== undefined) {
      cloned.feishuUserId = normalized;
    } else {
      delete cloned.feishuUserId;
    }
  }
  return cloned;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cloneDepartment(record: OrgDirectoryDepartmentRecord): OrgDirectoryDepartmentRecord {
  const departmentId = nonEmptyString(record.departmentId);
  return {
    deptId: record.deptId,
    parentDeptId: record.parentDeptId,
    name: record.name,
    ancestorDeptIds: [...record.ancestorDeptIds],
    ...(record.externalId !== undefined ? { externalId: record.externalId } : {}),
    ...(departmentId !== undefined ? { departmentId } : {}),
    externalProvider: record.externalProvider,
    isDeleted: record.isDeleted,
    lastEventTs: record.lastEventTs,
    lastEventId: record.lastEventId,
    unresolvedParent: record.unresolvedParent,
  };
}

function cloneUser(record: OrgDirectoryUserRecord): OrgDirectoryUserRecord {
  const clonedAttributes = cloneAttributes(record.attributes);
  const clonedExternalIdentities = normalizeExternalIdentities(record.externalIdentities);
  return {
    userId: record.userId,
    displayName: record.displayName,
    primaryDeptId: record.primaryDeptId,
    status: record.status,
    externalProvider: record.externalProvider,
    externalSubjectId: record.externalSubjectId,
    ...(clonedExternalIdentities !== undefined
      ? { externalIdentities: clonedExternalIdentities }
      : {}),
    ...(clonedAttributes !== undefined ? { attributes: clonedAttributes } : {}),
    ancestorDeptIds: [...record.ancestorDeptIds],
    deptIds: [...record.deptIds],
    roles: [...record.roles],
    permVersion: record.permVersion,
    isSynthetic: record.isSynthetic,
    lastEventTs: record.lastEventTs,
    lastEventId: record.lastEventId,
  };
}

function cloneCursor(cursor: OrgSyncCursor | null): OrgSyncCursor | null {
  if (!cursor) {
    return null;
  }
  return {
    providerId: cursor.providerId,
    cursor: cursor.cursor,
    watermarkTs: cursor.watermarkTs,
    updatedAt: cursor.updatedAt,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function validateCursor(raw: unknown): OrgSyncCursor | null {
  if (raw === null) {
    return null;
  }
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid org directory snapshot: cursor must be an object or null');
  }
  if (
    typeof raw.providerId !== 'string' ||
    (raw.cursor !== null && typeof raw.cursor !== 'string') ||
    typeof raw.watermarkTs !== 'number' ||
    !Number.isFinite(raw.watermarkTs) ||
    typeof raw.updatedAt !== 'string'
  ) {
    throw new Error('Invalid org directory snapshot: malformed cursor fields');
  }
  return {
    providerId: raw.providerId,
    cursor: raw.cursor,
    watermarkTs: raw.watermarkTs,
    updatedAt: raw.updatedAt,
  };
}

function validateDepartmentRecord(raw: unknown, index: number): OrgDirectoryDepartmentRecord {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid org directory snapshot: departments[${index}] must be an object`);
  }
  if (
    typeof raw.deptId !== 'string' ||
    raw.deptId.length === 0 ||
    (raw.parentDeptId !== null && typeof raw.parentDeptId !== 'string') ||
    (raw.departmentId !== undefined &&
      raw.departmentId !== null &&
      typeof raw.departmentId !== 'string') ||
    typeof raw.name !== 'string' ||
    !isStringArray(raw.ancestorDeptIds) ||
    typeof raw.externalProvider !== 'string' ||
    typeof raw.isDeleted !== 'boolean' ||
    typeof raw.lastEventTs !== 'number' ||
    !Number.isFinite(raw.lastEventTs) ||
    typeof raw.lastEventId !== 'string' ||
    typeof raw.unresolvedParent !== 'boolean'
  ) {
    throw new Error(`Invalid org directory snapshot: malformed departments[${index}]`);
  }
  const externalProvider = normalizeAuthProviderId(raw.externalProvider);
  if (!externalProvider) {
    throw new Error(
      `Invalid org directory snapshot: malformed departments[${index}].externalProvider`,
    );
  }
  const departmentId = nonEmptyString(raw.departmentId);
  return cloneDepartment({
    deptId: raw.deptId,
    externalProvider,
    ...(typeof raw.externalId === 'string' ? { externalId: raw.externalId } : {}),
    ...(departmentId !== undefined ? { departmentId } : {}),
    name: raw.name,
    parentDeptId: raw.parentDeptId,
    ancestorDeptIds: raw.ancestorDeptIds,
    isDeleted: raw.isDeleted,
    unresolvedParent: raw.unresolvedParent,
    lastEventTs: raw.lastEventTs,
    lastEventId: raw.lastEventId,
  });
}

function validateUserRecord(raw: unknown, index: number): OrgDirectoryUserRecord {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid org directory snapshot: users[${index}] must be an object`);
  }
  if (
    typeof raw.userId !== 'string' ||
    raw.userId.length === 0 ||
    typeof raw.displayName !== 'string' ||
    typeof raw.primaryDeptId !== 'string' ||
    (raw.status !== 'active' && raw.status !== 'inactive') ||
    typeof raw.externalProvider !== 'string' ||
    typeof raw.externalSubjectId !== 'string' ||
    !isStringArray(raw.ancestorDeptIds) ||
    !isStringArray(raw.deptIds) ||
    !isStringArray(raw.roles) ||
    typeof raw.permVersion !== 'number' ||
    !Number.isFinite(raw.permVersion) ||
    typeof raw.isSynthetic !== 'boolean' ||
    typeof raw.lastEventTs !== 'number' ||
    !Number.isFinite(raw.lastEventTs) ||
    typeof raw.lastEventId !== 'string'
  ) {
    throw new Error(`Invalid org directory snapshot: malformed users[${index}]`);
  }
  const externalProvider = normalizeAuthProviderId(raw.externalProvider);
  if (!externalProvider) {
    throw new Error(`Invalid org directory snapshot: malformed users[${index}].externalProvider`);
  }
  const normalizedExternalIdentities = normalizeExternalIdentities(raw.externalIdentities);
  return cloneUser({
    userId: raw.userId,
    externalProvider,
    externalSubjectId: raw.externalSubjectId,
    ...(normalizedExternalIdentities !== undefined
      ? { externalIdentities: normalizedExternalIdentities }
      : {}),
    displayName: raw.displayName,
    primaryDeptId: raw.primaryDeptId,
    deptIds: raw.deptIds,
    ancestorDeptIds: raw.ancestorDeptIds,
    status: raw.status,
    roles: raw.roles as PlatformRole[],
    ...(isPlainRecord(raw.attributes) ? { attributes: raw.attributes } : {}),
    permVersion: raw.permVersion,
    isSynthetic: raw.isSynthetic,
    lastEventTs: raw.lastEventTs,
    lastEventId: raw.lastEventId,
  });
}

export function validateOrgDirectorySnapshot(raw: unknown): OrgDirectorySnapshot {
  if (!isPlainRecord(raw)) {
    throw new Error('Invalid org directory snapshot: expected a JSON object');
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(
      `Invalid org directory snapshot: expected schemaVersion 1, got ${String(raw.schemaVersion)}`,
    );
  }
  if (typeof raw.providerId !== 'string' || raw.providerId.length === 0) {
    throw new Error('Invalid org directory snapshot: missing providerId');
  }
  if (typeof raw.generatedAt !== 'string' || raw.generatedAt.length === 0) {
    throw new Error('Invalid org directory snapshot: missing generatedAt');
  }
  if (!Array.isArray(raw.departments)) {
    throw new Error('Invalid org directory snapshot: departments must be an array');
  }
  if (!Array.isArray(raw.users)) {
    throw new Error('Invalid org directory snapshot: users must be an array');
  }
  if (!isStringArray(raw.dedupEventIds)) {
    throw new Error('Invalid org directory snapshot: dedupEventIds must be a string array');
  }

  return {
    schemaVersion: 1,
    providerId: raw.providerId,
    generatedAt: raw.generatedAt,
    cursor: validateCursor(raw.cursor),
    departments: raw.departments.map((entry, idx) => validateDepartmentRecord(entry, idx)),
    users: raw.users.map((entry, idx) => validateUserRecord(entry, idx)),
    dedupEventIds: [...raw.dedupEventIds],
  };
}

export class InMemoryOrgDirectoryStore implements OrgDirectoryStore {
  private readonly departments = new Map<string, OrgDirectoryDepartmentRecord>();
  private readonly users = new Map<string, OrgDirectoryUserRecord>();
  private readonly externalSubjectIndex = new Map<string, string>();
  private cursor: OrgSyncCursor | null = null;
  private readonly dedupSet = new Set<string>();
  private dedupOrder: string[] = [];
  private dedupHead = 0;
  private readonly maxDedupEntries: number;

  constructor(options: InMemoryOrgDirectoryStoreOptions = {}) {
    const maxEntries = options.maxDedupEntries ?? DEFAULT_MAX_DEDUP_ENTRIES;
    if (!Number.isInteger(maxEntries) || maxEntries < 0) {
      throw new Error('maxDedupEntries must be a non-negative integer');
    }
    this.maxDedupEntries = maxEntries;
  }

  getDepartment(deptId: string): OrgDirectoryDepartmentRecord | null {
    const found = this.departments.get(deptId);
    return found ? cloneDepartment(found) : null;
  }

  listDepartments(): readonly OrgDirectoryDepartmentRecord[] {
    return Array.from(this.departments.values(), (dept) => cloneDepartment(dept));
  }

  upsertDepartment(record: OrgDirectoryDepartmentRecord): void {
    this.departments.set(record.deptId, cloneDepartment(record));
  }

  getUser(userId: string): OrgDirectoryUserRecord | null {
    const found = this.users.get(userId);
    return found ? cloneUser(found) : null;
  }

  getUserByExternalSubject(
    externalProvider: string,
    externalSubjectId: string,
  ): OrgDirectoryUserRecord | null {
    const userId = this.externalSubjectIndex.get(
      makeExternalSubjectKey(externalProvider, externalSubjectId),
    );
    if (!userId) {
      return null;
    }
    return this.getUser(userId);
  }

  listUsers(): readonly OrgDirectoryUserRecord[] {
    return Array.from(this.users.values(), (user) => cloneUser(user));
  }

  upsertUser(record: OrgDirectoryUserRecord): void {
    const previous = this.users.get(record.userId);
    const collectKeys = (user: OrgDirectoryUserRecord): Set<string> => {
      const keys = new Set<string>();
      if (user.externalProvider && user.externalSubjectId) {
        keys.add(makeExternalSubjectKey(user.externalProvider, user.externalSubjectId));
      }
      if (user.externalIdentities) {
        for (const [providerKey, subjectVal] of Object.entries(user.externalIdentities)) {
          keys.add(makeExternalSubjectKey(providerKey, subjectVal));
        }
      }
      return keys;
    };
    const cloned = cloneUser(record);
    const nextKeys = collectKeys(cloned);
    if (previous) {
      for (const prevKey of collectKeys(previous)) {
        if (!nextKeys.has(prevKey) && this.externalSubjectIndex.get(prevKey) === record.userId) {
          this.externalSubjectIndex.delete(prevKey);
        }
      }
    }
    this.users.set(cloned.userId, cloned);
    for (const nextKey of nextKeys) {
      this.externalSubjectIndex.set(nextKey, cloned.userId);
    }
  }

  hasProcessedEvent(eventId: string): boolean {
    return this.dedupSet.has(eventId);
  }

  recordProcessedEvent(eventId: string): void {
    if (!eventId || this.maxDedupEntries === 0 || this.dedupSet.has(eventId)) {
      return;
    }

    while (this.dedupOrder.length - this.dedupHead >= this.maxDedupEntries) {
      const evicted = this.dedupOrder[this.dedupHead];
      this.dedupHead += 1;
      if (evicted !== undefined) {
        this.dedupSet.delete(evicted);
      }
    }

    if (this.dedupHead >= 1024 && this.dedupHead * 2 >= this.dedupOrder.length) {
      this.dedupOrder = this.dedupOrder.slice(this.dedupHead);
      this.dedupHead = 0;
    }

    this.dedupSet.add(eventId);
    this.dedupOrder.push(eventId);
  }

  getCursor(): OrgSyncCursor | null {
    return cloneCursor(this.cursor);
  }

  setCursor(cursor: OrgSyncCursor | null): void {
    this.cursor = cloneCursor(cursor);
  }

  exportSnapshot(providerId: string, nowMs: number = Date.now()): OrgDirectorySnapshot {
    const departments = Array.from(this.departments.values(), (dept) => cloneDepartment(dept)).sort(
      (a, b) => a.deptId.localeCompare(b.deptId),
    );
    const users = Array.from(this.users.values(), (user) => cloneUser(user)).sort((a, b) =>
      a.userId.localeCompare(b.userId),
    );
    return {
      schemaVersion: 1,
      providerId,
      generatedAt: new Date(nowMs).toISOString(),
      cursor: cloneCursor(this.cursor),
      departments,
      users,
      dedupEventIds: this.dedupOrder.slice(this.dedupHead),
    };
  }

  importSnapshot(snapshot: OrgDirectorySnapshot): void {
    const validated = validateOrgDirectorySnapshot(snapshot);
    this.departments.clear();
    this.users.clear();
    this.externalSubjectIndex.clear();
    this.dedupSet.clear();
    this.dedupOrder = [];
    this.dedupHead = 0;

    for (const dept of validated.departments) {
      this.upsertDepartment(dept);
    }
    for (const user of validated.users) {
      this.upsertUser(user);
    }
    this.setCursor(validated.cursor);
    for (const eventId of validated.dedupEventIds) {
      this.recordProcessedEvent(eventId);
    }
  }

  saveSnapshotAtomic(
    filePath: string,
    providerId: string,
    nowMs: number = Date.now(),
  ): OrgDirectorySnapshot {
    const snapshot = this.exportSnapshot(providerId, nowMs);
    const targetDir = dirname(filePath);
    mkdirSync(targetDir, { recursive: true });
    const tmpPath = join(
      targetDir,
      `.${basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
    );
    try {
      writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf-8');
      renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) {
          unlinkSync(tmpPath);
        }
      } catch {
      }
      throw err;
    }
    return snapshot;
  }

  loadSnapshot(filePath: string): OrgDirectorySnapshot | null {
    if (!existsSync(filePath)) {
      return null;
    }
    let rawText: string;
    try {
      rawText = readFileSync(filePath, 'utf-8');
    } catch (err) {
      if (
        err !== null &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { readonly code?: unknown }).code === 'ENOENT'
      ) {
        return null;
      }
      throw err;
    }
    const parsed = JSON.parse(rawText) as unknown;
    return validateOrgDirectorySnapshot(parsed);
  }
}
