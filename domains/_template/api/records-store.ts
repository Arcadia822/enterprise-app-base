import {
  buildV3RlsOrgIndex,
  createV3RlsOrgHierarchyMatcher,
  evaluateV3RlsRow,
  filterRowsWithV3Rls,
  type CerbosPrincipal,
  type DataSourceFieldType,
  type DomainSqlExecutor,
  type EffectivePermissionsResponse,
  type V3RlsDynamicOrgNodeInput,
  type V3RlsOrgColumnRoles,
} from '@local-bi/contracts';
import {
  createEntityTripleStore,
  ENTITY_TRIPLES_TABLE,
  MemoryTripleStore,
  TripleStoreConflictError,
  type EntitySubjectRecord,
  type EntityTriple,
  type TripleStorageMode,
} from '@local-bi/platform-core';
import { TEMPLATE_PERMISSIONS_CATALOG } from '../contracts/index.ts';

export type TemplateWorkItemCategory = 'OPS' | 'SUPPORT';
export type TemplateWorkItemStatus = 'OPEN' | 'CLOSED' | 'ARCHIVED';

export interface TemplateWorkItemRecord {
  readonly id: string;
  readonly source_id: string;
  readonly title: string;
  readonly org_unit: string;
  readonly attribution_dept: string;
  readonly category: TemplateWorkItemCategory;
  readonly status: TemplateWorkItemStatus;
  readonly assignee_id: string;
  readonly owner_name: string;
  readonly metric_value: number;
  readonly biz_date: string;
  readonly biz_month: string;
  readonly version: number;
  readonly updated_at: string;
  readonly updated_by: string;
  readonly is_synthetic: boolean;
}

export interface CreateTemplateRecordInput {
  readonly title: string;
  readonly org_unit: string;
  readonly category: TemplateWorkItemCategory;
  readonly status?: TemplateWorkItemStatus;
  readonly assignee_id?: string;
  readonly owner_name?: string;
  readonly metric_value?: number;
  readonly biz_date?: string;
}

export interface UpdateTemplateRecordInput {
  readonly title?: string;
  readonly org_unit?: string;
  readonly category?: TemplateWorkItemCategory;
  readonly status?: TemplateWorkItemStatus;
  readonly assignee_id?: string;
  readonly owner_name?: string;
  readonly metric_value?: number;
  readonly biz_date?: string;
  readonly expected_version?: number;
}

export interface TemplateRecordTriplesResult {
  readonly record: TemplateWorkItemRecord;
  readonly version: number;
  readonly triples: readonly EntityTriple[];
}

export interface TemplateRecordStore {
  readonly domainId: string;
  readonly entityType: string;
  list(domainDb?: DomainSqlExecutor | null): Promise<readonly TemplateWorkItemRecord[]>;
  getById(id: string, domainDb?: DomainSqlExecutor | null): Promise<TemplateWorkItemRecord | null>;
  getTriplesById(
    id: string,
    domainDb?: DomainSqlExecutor | null,
  ): Promise<TemplateRecordTriplesResult | null>;
  create(
    input: CreateTemplateRecordInput,
    actor: { readonly userId: string; readonly displayName: string },
    domainDb?: DomainSqlExecutor | null,
  ): Promise<TemplateWorkItemRecord>;
  update(
    id: string,
    patch: UpdateTemplateRecordInput,
    actor: { readonly userId: string },
    domainDb?: DomainSqlExecutor | null,
  ): Promise<TemplateWorkItemRecord | null>;
  delete(
    id: string,
    domainDb?: DomainSqlExecutor | null,
    options?: { readonly expectedVersion?: number },
  ): Promise<boolean>;
  reset(): void;
}

export const TEMPLATE_TRIPLE_DOMAIN_ID = 'template-demo';
export const TEMPLATE_TRIPLE_ENTITY_TYPE = 'work_item';
export const TEMPLATE_OLTP_TABLE = ENTITY_TRIPLES_TABLE;

export function resolveTripleStorageMode(domainDb?: DomainSqlExecutor | null): TripleStorageMode {
  return domainDb ? 'pg_triple_store' : 'memory_triple';
}

const VALID_CATEGORIES = new Set<TemplateWorkItemCategory>(['OPS', 'SUPPORT']);
const VALID_STATUSES = new Set<TemplateWorkItemStatus>(['OPEN', 'CLOSED', 'ARCHIVED']);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidIsoCalendarDate(raw: string): boolean {
  const m = ISO_DATE_RE.exec(raw);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

export const TEMPLATE_SEED_RECORDS: readonly TemplateWorkItemRecord[] = [
  {
    id: 'TPL-001',
    source_id: 'TPL-001',
    title: 'North Cluster Readiness Review',
    org_unit: 'org_north_ops_t1_pod_a',
    attribution_dept: 'DEPT_NORTH',
    category: 'OPS',
    status: 'OPEN',
    assignee_id: 'usr_synth_analyst',
    owner_name: 'Synth Analyst',
    metric_value: 120.5,
    biz_date: '2026-12-01',
    biz_month: '2026-12',
    version: 1,
    updated_at: '2026-12-01T08:00:00.000Z',
    updated_by: 'usr_synth_admin',
    is_synthetic: true,
  },
  {
    id: 'TPL-002',
    source_id: 'TPL-002',
    title: 'South Service Desk Onboarding',
    org_unit: 'org_south_support_desk_pod_a',
    attribution_dept: 'DEPT_SOUTH',
    category: 'SUPPORT',
    status: 'CLOSED',
    assignee_id: 'usr_synth_viewer',
    owner_name: 'Synth Viewer',
    metric_value: 245.0,
    biz_date: '2026-12-02',
    biz_month: '2026-12',
    version: 1,
    updated_at: '2026-12-02T09:30:00.000Z',
    updated_by: 'usr_synth_admin',
    is_synthetic: true,
  },
  {
    id: 'TPL-003',
    source_id: 'TPL-003',
    title: 'North Platform Capacity Audit',
    org_unit: 'org_north_ops_t2',
    attribution_dept: 'DEPT_NORTH',
    category: 'OPS',
    status: 'CLOSED',
    assignee_id: 'usr_synth_admin',
    owner_name: 'Synth Admin',
    metric_value: 180.75,
    biz_date: '2026-12-03',
    biz_month: '2026-12',
    version: 1,
    updated_at: '2026-12-03T11:15:00.000Z',
    updated_by: 'usr_synth_admin',
    is_synthetic: true,
  },
  {
    id: 'TPL-004',
    source_id: 'TPL-004',
    title: 'South Tier-1 Escalation Triage',
    org_unit: 'org_south_support',
    attribution_dept: 'DEPT_SOUTH',
    category: 'SUPPORT',
    status: 'OPEN',
    assignee_id: 'usr_synth_viewer',
    owner_name: 'Synth Viewer',
    metric_value: 310.25,
    biz_date: '2026-12-04',
    biz_month: '2026-12',
    version: 1,
    updated_at: '2026-12-04T14:20:00.000Z',
    updated_by: 'usr_synth_admin',
    is_synthetic: true,
  },
  {
    id: 'TPL-005',
    source_id: 'TPL-005',
    title: 'North Division Quarterly Runbook',
    org_unit: 'org_north',
    attribution_dept: 'DEPT_NORTH',
    category: 'OPS',
    status: 'OPEN',
    assignee_id: 'usr_synth_analyst',
    owner_name: 'Synth Analyst',
    metric_value: 95.0,
    biz_date: '2026-12-05',
    biz_month: '2026-12',
    version: 1,
    updated_at: '2026-12-05T10:00:00.000Z',
    updated_by: 'usr_synth_admin',
    is_synthetic: true,
  },
];

const TEMPLATE_ORG_COLUMN_ROLES: V3RlsOrgColumnRoles = {
  l1Columns: ['attribution_dept', 'dept'],
  orgUnitIdColumns: ['org_unit', 'owner_dept_id'],
};

const WORK_ITEMS_V3_SCHEMA = (() => {
  const ds = TEMPLATE_PERMISSIONS_CATALOG.dataSources.find((d) => d.key === 'work_items');
  const schemaCols: Record<string, string[]> = {};
  const fieldTypes = new Map<string, DataSourceFieldType>();
  for (const field of ds?.fields ?? []) {
    fieldTypes.set(field.key, field.type);
    const cols = [field.key, ...(field.legacyKeys ?? [])];
    schemaCols[field.key] = cols;
    for (const legacy of field.legacyKeys ?? []) {
      const trimmed = legacy.trim();
      if (!trimmed) continue;
      if (!fieldTypes.has(trimmed)) {
        fieldTypes.set(trimmed, field.type);
      }
      if (!schemaCols[trimmed]) {
        schemaCols[trimmed] = cols;
      }
    }
  }
  return { schemaCols, fieldTypes };
})();

const TEMPLATE_STATIC_ORG_INDEX = buildV3RlsOrgIndex(TEMPLATE_PERMISSIONS_CATALOG);
const TEMPLATE_STATIC_ORG_MATCHER = createV3RlsOrgHierarchyMatcher(TEMPLATE_STATIC_ORG_INDEX);

export function extractDynamicOrgNodesFromPrincipal(
  principal?: CerbosPrincipal | null,
): readonly V3RlsDynamicOrgNodeInput[] {
  const rawNodes = principal?.attr.custom?.orgTreeNodes;
  if (!Array.isArray(rawNodes) || rawNodes.length === 0) {
    return [];
  }
  const out: V3RlsDynamicOrgNodeInput[] = [];
  for (const item of rawNodes) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.key !== 'string' || !rec.key.trim()) continue;
    const rawTokens = Array.isArray(rec.tokens)
      ? rec.tokens.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : undefined;
    out.push({
      key: rec.key.trim(),
      ...(typeof rec.canonicalId === 'string' && rec.canonicalId.trim()
        ? { canonicalId: rec.canonicalId.trim() }
        : {}),
      ...(typeof rec.parentKey === 'string' && rec.parentKey.trim()
        ? { parentKey: rec.parentKey.trim() }
        : {}),
      ...(typeof rec.depth === 'number' && Number.isFinite(rec.depth) ? { depth: rec.depth } : {}),
      ...(typeof rec.level === 'number' && Number.isFinite(rec.level) ? { level: rec.level } : {}),
      ...(rawTokens && rawTokens.length > 0 ? { tokens: rawTokens } : {}),
    });
  }
  return out;
}

function resolveOrgIndexAndMatcher(principal?: CerbosPrincipal | null) {
  const dynamicNodes = extractDynamicOrgNodesFromPrincipal(principal);
  if (dynamicNodes.length === 0) {
    return { orgIndex: TEMPLATE_STATIC_ORG_INDEX, orgMatcher: TEMPLATE_STATIC_ORG_MATCHER };
  }
  const orgIndex = buildV3RlsOrgIndex(
    TEMPLATE_PERMISSIONS_CATALOG,
    dynamicNodes,
    TEMPLATE_STATIC_ORG_INDEX,
  );
  return { orgIndex, orgMatcher: createV3RlsOrgHierarchyMatcher(orgIndex) };
}

export interface TemplateV3RlsAuthzContext {
  readonly isAdmin: boolean;
  readonly effectivePermissions: EffectivePermissionsResponse | null | undefined;
  readonly principal?: CerbosPrincipal | null;
}

export function filterTemplateRowsByV3Rls<TRow extends Readonly<Record<string, unknown>>>(
  rows: readonly TRow[],
  authz: TemplateV3RlsAuthzContext,
): TRow[] {
  if (authz.isAdmin || authz.effectivePermissions?.isAdmin === true) {
    return [...rows];
  }
  const rule = authz.effectivePermissions?.dataSources?.work_items;
  if (!rule || !rule.allowed || rule.mode === 'denied') {
    return [];
  }
  const { orgIndex, orgMatcher } = resolveOrgIndexAndMatcher(authz.principal);
  return filterRowsWithV3Rls({
    rows,
    rule,
    catalog: TEMPLATE_PERMISSIONS_CATALOG,
    dataSourceKey: 'work_items',
    schemaCols: WORK_ITEMS_V3_SCHEMA.schemaCols,
    fieldTypes: WORK_ITEMS_V3_SCHEMA.fieldTypes,
    orgIndex,
    orgMatcher,
    orgColumnRoles: TEMPLATE_ORG_COLUMN_ROLES,
    defaultOrgField: 'org_unit',
  });
}

export function filterTemplateRecordsByV3Rls(
  records: readonly TemplateWorkItemRecord[],
  authz: TemplateV3RlsAuthzContext,
): TemplateWorkItemRecord[] {
  return filterTemplateRowsByV3Rls(
    records as unknown as readonly Readonly<Record<string, unknown>>[],
    authz,
  ) as unknown as TemplateWorkItemRecord[];
}

export function canAccessTemplateRecordByV3Rls(
  record: TemplateWorkItemRecord,
  authz: TemplateV3RlsAuthzContext,
): boolean {
  if (authz.isAdmin || authz.effectivePermissions?.isAdmin === true) {
    return true;
  }
  const rule = authz.effectivePermissions?.dataSources?.work_items;
  if (!rule || !rule.allowed || rule.mode === 'denied') {
    return false;
  }
  const { orgIndex, orgMatcher } = resolveOrgIndexAndMatcher(authz.principal);
  return evaluateV3RlsRow({
    row: record as unknown as Record<string, unknown>,
    rule,
    catalog: TEMPLATE_PERMISSIONS_CATALOG,
    dataSourceKey: 'work_items',
    schemaCols: WORK_ITEMS_V3_SCHEMA.schemaCols,
    fieldTypes: WORK_ITEMS_V3_SCHEMA.fieldTypes,
    orgIndex,
    orgMatcher,
    orgColumnRoles: TEMPLATE_ORG_COLUMN_ROLES,
    defaultOrgField: 'org_unit',
  });
}

function resolveAttributionDept(orgUnit: string): string {
  const lower = orgUnit.trim().toLowerCase();
  if (lower.startsWith('org_south') || lower === 'dept_south') {
    return 'DEPT_SOUTH';
  }
  if (lower.startsWith('org_north') || lower === 'dept_north') {
    return 'DEPT_NORTH';
  }
  return orgUnit.trim();
}

export function validateCreateTemplateRecordInput(
  raw: Readonly<Record<string, unknown>>,
): { readonly ok: true; readonly data: CreateTemplateRecordInput } | { readonly ok: false; readonly message: string } {
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title || title.length > 160) {
    return { ok: false, message: 'title must be a non-empty string (1-160 chars)' };
  }
  const orgUnit =
    typeof raw.org_unit === 'string' && raw.org_unit.trim()
      ? raw.org_unit.trim()
      : typeof raw.attribution_dept === 'string' && raw.attribution_dept.trim()
        ? raw.attribution_dept.trim()
        : '';
  if (!orgUnit || orgUnit.length > 80) {
    return { ok: false, message: 'org_unit must be a non-empty string' };
  }
  const rawCategory = typeof raw.category === 'string' ? raw.category.trim().toUpperCase() : 'OPS';
  if (!VALID_CATEGORIES.has(rawCategory as TemplateWorkItemCategory)) {
    return { ok: false, message: 'category must be OPS or SUPPORT' };
  }
  const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toUpperCase() : 'OPEN';
  if (!VALID_STATUSES.has(rawStatus as TemplateWorkItemStatus)) {
    return { ok: false, message: 'status must be OPEN, CLOSED, or ARCHIVED' };
  }
  let metricValue = 0;
  if (raw.metric_value !== undefined) {
    const parsed = typeof raw.metric_value === 'number' ? raw.metric_value : Number(raw.metric_value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return { ok: false, message: 'metric_value must be a non-negative finite number' };
    }
    metricValue = Math.round((parsed + Number.EPSILON) * 100) / 100;
  }
  const bizDate = typeof raw.biz_date === 'string' && raw.biz_date.trim() ? raw.biz_date.trim() : '2026-12-15';
  if (!isValidIsoCalendarDate(bizDate)) {
    return { ok: false, message: 'biz_date must be a valid calendar date matching YYYY-MM-DD' };
  }
  const assigneeId =
    typeof raw.assignee_id === 'string' && raw.assignee_id.trim()
      ? raw.assignee_id.trim()
      : undefined;
  const ownerName =
    typeof raw.owner_name === 'string' && raw.owner_name.trim()
      ? raw.owner_name.trim()
      : undefined;

  return {
    ok: true,
    data: {
      title,
      org_unit: orgUnit,
      category: rawCategory as TemplateWorkItemCategory,
      status: rawStatus as TemplateWorkItemStatus,
      metric_value: metricValue,
      biz_date: bizDate,
      ...(assigneeId ? { assignee_id: assigneeId } : {}),
      ...(ownerName ? { owner_name: ownerName } : {}),
    },
  };
}

export function validateUpdateTemplateRecordInput(
  raw: Readonly<Record<string, unknown>>,
): { readonly ok: true; readonly data: UpdateTemplateRecordInput } | { readonly ok: false; readonly message: string } {
  const patch: Record<string, unknown> = {};
  if (raw.title !== undefined) {
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (!title || title.length > 160) {
      return { ok: false, message: 'title must be a non-empty string (1-160 chars)' };
    }
    patch.title = title;
  }
  if (raw.org_unit !== undefined) {
    const orgUnit = typeof raw.org_unit === 'string' ? raw.org_unit.trim() : '';
    if (!orgUnit || orgUnit.length > 80) {
      return { ok: false, message: 'org_unit must be a non-empty string' };
    }
    patch.org_unit = orgUnit;
  }
  if (raw.category !== undefined) {
    const category = typeof raw.category === 'string' ? raw.category.trim().toUpperCase() : '';
    if (!VALID_CATEGORIES.has(category as TemplateWorkItemCategory)) {
      return { ok: false, message: 'category must be OPS or SUPPORT' };
    }
    patch.category = category;
  }
  if (raw.status !== undefined) {
    const status = typeof raw.status === 'string' ? raw.status.trim().toUpperCase() : '';
    if (!VALID_STATUSES.has(status as TemplateWorkItemStatus)) {
      return { ok: false, message: 'status must be OPEN, CLOSED, or ARCHIVED' };
    }
    patch.status = status;
  }
  if (raw.metric_value !== undefined) {
    const parsed = typeof raw.metric_value === 'number' ? raw.metric_value : Number(raw.metric_value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return { ok: false, message: 'metric_value must be a non-negative finite number' };
    }
    patch.metric_value = Math.round((parsed + Number.EPSILON) * 100) / 100;
  }
  if (raw.biz_date !== undefined) {
    const bizDate = typeof raw.biz_date === 'string' ? raw.biz_date.trim() : '';
    if (!isValidIsoCalendarDate(bizDate)) {
      return { ok: false, message: 'biz_date must be a valid calendar date matching YYYY-MM-DD' };
    }
    patch.biz_date = bizDate;
  }
  if (raw.assignee_id !== undefined) {
    const assigneeId = typeof raw.assignee_id === 'string' ? raw.assignee_id.trim() : '';
    if (!assigneeId) {
      return { ok: false, message: 'assignee_id must be a non-empty string' };
    }
    patch.assignee_id = assigneeId;
  }
  if (raw.owner_name !== undefined) {
    const ownerName = typeof raw.owner_name === 'string' ? raw.owner_name.trim() : '';
    if (!ownerName) {
      return { ok: false, message: 'owner_name must be a non-empty string' };
    }
    patch.owner_name = ownerName;
  }
  let expectedVersion: number | undefined;
  const rawExpected = raw.expected_version ?? raw.version;
  if (rawExpected !== undefined) {
    const parsedVer = typeof rawExpected === 'number' ? rawExpected : Number(rawExpected);
    if (!Number.isInteger(parsedVer) || parsedVer < 1) {
      return { ok: false, message: 'expected_version must be a positive integer' };
    }
    expectedVersion = parsedVer;
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, message: 'At least one mutable field must be provided' };
  }
  return {
    ok: true,
    data: {
      ...(patch as UpdateTemplateRecordInput),
      ...(expectedVersion !== undefined ? { expected_version: expectedVersion } : {}),
    },
  };
}

function recordToTripleAttributes(record: TemplateWorkItemRecord): Record<string, unknown> {
  return {
    source_id: record.source_id,
    title: record.title,
    org_unit: record.org_unit,
    attribution_dept: record.attribution_dept,
    category: record.category,
    status: record.status,
    assignee_id: record.assignee_id,
    owner_name: record.owner_name,
    metric_value: record.metric_value,
    biz_date: record.biz_date,
    biz_month: record.biz_month,
    is_synthetic: record.is_synthetic,
  };
}

function hydrateSubjectToRecord(subject: EntitySubjectRecord): TemplateWorkItemRecord {
  const attr = subject.attributes;
  const id = subject.subjectId;
  const orgUnit = String(attr.org_unit ?? attr.attribution_dept ?? 'org_north');
  const bizDate = String(attr.biz_date ?? '2026-12-15');
  return {
    id,
    source_id: String(attr.source_id ?? id),
    title: String(attr.title ?? ''),
    org_unit: orgUnit,
    attribution_dept: String(attr.attribution_dept ?? resolveAttributionDept(orgUnit)),
    category: String(attr.category ?? 'OPS').toUpperCase() === 'SUPPORT' ? 'SUPPORT' : 'OPS',
    status: (['OPEN', 'CLOSED', 'ARCHIVED'].includes(String(attr.status ?? 'OPEN').toUpperCase())
      ? String(attr.status).toUpperCase()
      : 'OPEN') as TemplateWorkItemStatus,
    assignee_id: String(attr.assignee_id ?? ''),
    owner_name: String(attr.owner_name ?? ''),
    metric_value: Number.isFinite(Number(attr.metric_value)) ? Number(attr.metric_value) : 0,
    biz_date: bizDate,
    biz_month: String(attr.biz_month ?? bizDate.slice(0, 7)),
    version: subject.version,
    updated_at: subject.updatedAt || new Date().toISOString(),
    updated_by: subject.updatedBy || '',
    is_synthetic: attr.is_synthetic !== false,
  };
}

export function buildCandidateTemplateRecord(
  id: string,
  input: CreateTemplateRecordInput,
  actor: { readonly userId: string; readonly displayName: string },
): TemplateWorkItemRecord {
  const bizDate = input.biz_date ?? '2026-12-15';
  return {
    id,
    source_id: id,
    title: input.title,
    org_unit: input.org_unit,
    attribution_dept: resolveAttributionDept(input.org_unit),
    category: input.category,
    status: input.status ?? 'OPEN',
    assignee_id: input.assignee_id ?? actor.userId,
    owner_name: input.owner_name ?? actor.displayName,
    metric_value: input.metric_value ?? 0,
    biz_date: bizDate,
    biz_month: bizDate.slice(0, 7),
    version: 1,
    updated_at: new Date().toISOString(),
    updated_by: actor.userId,
    is_synthetic: true,
  };
}

export function applyTemplateRecordPatch(
  existing: TemplateWorkItemRecord,
  patch: UpdateTemplateRecordInput,
  actorUserId: string,
): TemplateWorkItemRecord {
  const nextOrgUnit = patch.org_unit ?? existing.org_unit;
  const nextBizDate = patch.biz_date ?? existing.biz_date;
  return {
    ...existing,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    org_unit: nextOrgUnit,
    attribution_dept: resolveAttributionDept(nextOrgUnit),
    ...(patch.category !== undefined ? { category: patch.category } : {}),
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.assignee_id !== undefined ? { assignee_id: patch.assignee_id } : {}),
    ...(patch.owner_name !== undefined ? { owner_name: patch.owner_name } : {}),
    ...(patch.metric_value !== undefined ? { metric_value: patch.metric_value } : {}),
    biz_date: nextBizDate,
    biz_month: nextBizDate.slice(0, 7),
    version: existing.version + 1,
    updated_at: new Date().toISOString(),
    updated_by: actorUserId,
  };
}

export function createTemplateRecordStore(
  initialRecords: readonly TemplateWorkItemRecord[] = TEMPLATE_SEED_RECORDS,
  options?: { readonly domainId?: string; readonly entityType?: string },
): TemplateRecordStore {
  const domainId = options?.domainId ?? TEMPLATE_TRIPLE_DOMAIN_ID;
  const entityType = options?.entityType ?? TEMPLATE_TRIPLE_ENTITY_TYPE;

  const memoryTriples = new MemoryTripleStore({
    domainId,
    entityType,
    initialSubjects: initialRecords.map((row) => ({
      subjectId: row.id,
      attributes: recordToTripleAttributes(row),
      updatedBy: row.updated_by,
      createdAt: row.updated_at,
      updatedAt: row.updated_at,
      version: row.version ?? 1,
    })),
  });

  const getStore = (domainDb?: DomainSqlExecutor | null) =>
    createEntityTripleStore({
      domainId,
      entityType,
      domainDb,
      memoryStore: memoryTriples,
    });

  const nextRecordId = (): string => {
    const nextUuid = () => globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase();
    let candidate = `TPL-${nextUuid()}`;
    while (memoryTriples.hasSubject(candidate)) {
      candidate = `TPL-${nextUuid()}`;
    }
    return candidate;
  };

  return {
    domainId,
    entityType,

    async list(domainDb) {
      const subjects = await getStore(domainDb).listSubjects();
      return subjects
        .map(hydrateSubjectToRecord)
        .sort((a, b) => b.biz_date.localeCompare(a.biz_date) || a.id.localeCompare(b.id));
    },

    async getById(id, domainDb) {
      const subject = await getStore(domainDb).getSubject(id);
      return subject ? hydrateSubjectToRecord(subject) : null;
    },

    async getTriplesById(id, domainDb) {
      const subject = await getStore(domainDb).getSubject(id);
      if (!subject) {
        return null;
      }
      return {
        record: hydrateSubjectToRecord(subject),
        version: subject.version,
        triples: subject.triples,
      };
    },

    async create(input, actor, domainDb) {
      const id = nextRecordId();
      const candidate = buildCandidateTemplateRecord(id, input, actor);
      const subject = await getStore(domainDb).createSubject(
        id,
        recordToTripleAttributes(candidate),
        { updatedBy: actor.userId, now: candidate.updated_at },
      );
      return hydrateSubjectToRecord(subject);
    },

    async update(id, patch, actor, domainDb) {
      const tripleStore = getStore(domainDb);
      const existingSubject = await tripleStore.getSubject(id);
      if (!existingSubject) {
        return null;
      }
      const existing = hydrateSubjectToRecord(existingSubject);
      const next = applyTemplateRecordPatch(existing, patch, actor.userId);
      const patchAttrs: Record<string, unknown> = {};
      if (patch.title !== undefined) patchAttrs.title = next.title;
      if (patch.org_unit !== undefined) {
        patchAttrs.org_unit = next.org_unit;
        patchAttrs.attribution_dept = next.attribution_dept;
      }
      if (patch.category !== undefined) patchAttrs.category = next.category;
      if (patch.status !== undefined) patchAttrs.status = next.status;
      if (patch.assignee_id !== undefined) patchAttrs.assignee_id = next.assignee_id;
      if (patch.owner_name !== undefined) patchAttrs.owner_name = next.owner_name;
      if (patch.metric_value !== undefined) patchAttrs.metric_value = next.metric_value;
      if (patch.biz_date !== undefined) {
        patchAttrs.biz_date = next.biz_date;
        patchAttrs.biz_month = next.biz_month;
      }
      const updatedSubject = await tripleStore.patchSubject(id, patchAttrs, {
        updatedBy: actor.userId,
        now: next.updated_at,
        ...(patch.expected_version !== undefined
          ? { expectedVersion: patch.expected_version }
          : {}),
      });
      return updatedSubject ? hydrateSubjectToRecord(updatedSubject) : null;
    },

    async delete(id, domainDb, deleteOpts) {
      return getStore(domainDb).deleteSubject(id, deleteOpts);
    },

    reset() {
      memoryTriples.reset();
    },
  };
}

export { TripleStoreConflictError };
