import type { DomainSqlExecutor } from '@local-bi/contracts';

export const ENTITY_TRIPLES_TABLE = 'domain_oltp.entity_triples';
export const TRIPLE_PREDICATE_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const TRIPLE_DOMAIN_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const TRIPLE_ENTITY_TYPE_RE = /^[a-z][a-z0-9_-]{0,63}$/;

const FORBIDDEN_PREDICATES = new Set(['__proto__', 'prototype', 'constructor']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export type TripleObjectType = 'text' | 'num' | 'bool' | 'json' | 'ref';
export type TripleStorageMode = 'pg_triple_store' | 'memory_triple';

export interface TripleRefValue {
  readonly $ref: string;
}

export interface EntityTriple {
  readonly domainId: string;
  readonly entityType: string;
  readonly subjectId: string;
  readonly predicate: string;
  readonly objectType: TripleObjectType;
  readonly objectText: string | null;
  readonly objectNum: number | null;
  readonly objectBool: boolean | null;
  readonly objectJson: unknown | null;
  readonly objectRef: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

export interface EntitySubjectRecord {
  readonly domainId: string;
  readonly entityType: string;
  readonly subjectId: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly triples: readonly EntityTriple[];
}

export interface QueryTriplesFilter {
  readonly subjectId?: string;
  readonly subjectIds?: readonly string[];
  readonly predicate?: string;
  readonly predicates?: readonly string[];
  readonly objectType?: TripleObjectType;
  readonly objectText?: string;
  readonly objectNum?: number;
  readonly objectBool?: boolean;
  readonly objectRef?: string;
  readonly limit?: number;
}

export interface ListSubjectsOptions {
  readonly predicates?: readonly string[];
  readonly equals?: Readonly<Record<string, string | number | boolean>>;
  readonly limit?: number;
  readonly offset?: number;
  readonly rlsPredicate?: (subject: EntitySubjectRecord) => boolean;
}

export interface CreateSubjectOptions {
  readonly updatedBy: string;
  readonly now?: string;
}

export interface PatchSubjectOptions {
  readonly expectedVersion?: number;
  readonly unsetPredicates?: readonly string[];
  readonly updatedBy: string;
  readonly now?: string;
}

export interface DeleteSubjectOptions {
  readonly expectedVersion?: number;
}

export interface EntityTripleStore {
  readonly storageMode: TripleStorageMode;
  readonly domainId: string;
  readonly entityType: string;

  createSubject(
    subjectId: string,
    attributes: Readonly<Record<string, unknown>>,
    options: CreateSubjectOptions,
  ): Promise<EntitySubjectRecord>;

  patchSubject(
    subjectId: string,
    patch: Readonly<Record<string, unknown>>,
    options: PatchSubjectOptions,
  ): Promise<EntitySubjectRecord | null>;

  deleteSubject(
    subjectId: string,
    options?: DeleteSubjectOptions,
  ): Promise<boolean>;

  getSubject(
    subjectId: string,
    options?: { readonly rlsPredicate?: (subject: EntitySubjectRecord) => boolean },
  ): Promise<EntitySubjectRecord | null>;

  listSubjects(
    options?: ListSubjectsOptions,
  ): Promise<readonly EntitySubjectRecord[]>;

  queryTriples(
    filter?: QueryTriplesFilter,
  ): Promise<readonly EntityTriple[]>;
}

export class TripleStoreValidationError extends Error {
  readonly code = 'TRIPLE_VALIDATION_ERROR' as const;

  constructor(message: string) {
    super(message);
    this.name = 'TripleStoreValidationError';
  }
}

export class TripleStoreConflictError extends Error {
  readonly code: 'TRIPLE_VERSION_CONFLICT' | 'TRIPLE_SUBJECT_EXISTS';
  readonly conflictKind: 'version_mismatch' | 'subject_exists';
  readonly subjectId: string;
  readonly expectedVersion?: number;
  readonly actualVersion?: number;

  constructor(
    conflictKind: 'version_mismatch' | 'subject_exists',
    subjectId: string,
    message: string,
    versions?: { readonly expectedVersion?: number; readonly actualVersion?: number },
  ) {
    super(message);
    this.name = 'TripleStoreConflictError';
    this.conflictKind = conflictKind;
    this.code = conflictKind === 'version_mismatch' ? 'TRIPLE_VERSION_CONFLICT' : 'TRIPLE_SUBJECT_EXISTS';
    this.subjectId = subjectId;
    if (versions?.expectedVersion !== undefined) {
      this.expectedVersion = versions.expectedVersion;
    }
    if (versions?.actualVersion !== undefined) {
      this.actualVersion = versions.actualVersion;
    }
  }
}

export interface EncodedTripleValue {
  readonly objectType: TripleObjectType;
  readonly objectText: string | null;
  readonly objectNum: number | null;
  readonly objectBool: boolean | null;
  readonly objectJson: unknown | null;
  readonly objectRef: string | null;
}

export function assertValidTripleDomainId(domainId: string): string {
  if (typeof domainId !== 'string' || !TRIPLE_DOMAIN_ID_RE.test(domainId)) {
    throw new TripleStoreValidationError(
      `Invalid triple domain_id "${String(domainId)}": must match ${TRIPLE_DOMAIN_ID_RE.source}`,
    );
  }
  return domainId;
}

export function assertValidTripleEntityType(entityType: string): string {
  if (typeof entityType !== 'string' || !TRIPLE_ENTITY_TYPE_RE.test(entityType)) {
    throw new TripleStoreValidationError(
      `Invalid triple entity_type "${String(entityType)}": must match ${TRIPLE_ENTITY_TYPE_RE.source}`,
    );
  }
  return entityType;
}

export function assertValidTripleSubjectId(subjectId: string): string {
  if (typeof subjectId !== 'string') {
    throw new TripleStoreValidationError('subject_id must be a non-empty string');
  }
  const trimmed = subjectId.trim();
  if (!trimmed || trimmed !== subjectId || trimmed.length > 128 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new TripleStoreValidationError(
      'Invalid subject_id: must be 1-128 chars with no surrounding whitespace or control characters',
    );
  }
  return trimmed;
}

export function assertValidTriplePredicate(predicate: string): string {
  if (
    typeof predicate !== 'string' ||
    !TRIPLE_PREDICATE_RE.test(predicate) ||
    FORBIDDEN_PREDICATES.has(predicate)
  ) {
    throw new TripleStoreValidationError(
      `Invalid triple predicate "${String(predicate)}": must match ${TRIPLE_PREDICATE_RE.source}`,
    );
  }
  return predicate;
}

function assertValidExpectedVersion(version: number | undefined): number | undefined {
  if (version === undefined) {
    return undefined;
  }
  if (!Number.isInteger(version) || version < 1) {
    throw new TripleStoreValidationError('expectedVersion must be a positive integer');
  }
  return version;
}

function assertValidUpdatedBy(updatedBy: string): string {
  if (typeof updatedBy !== 'string' || CONTROL_CHAR_RE.test(updatedBy) || updatedBy.length > 128) {
    throw new TripleStoreValidationError('updatedBy must be a string up to 128 chars without control chars');
  }
  return updatedBy.trim();
}

function isTripleRefValue(value: unknown): value is TripleRefValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value as Record<string, unknown>);
  return keys.length === 1 && keys[0] === '$ref' && typeof (value as TripleRefValue).$ref === 'string';
}

export function encodeTripleValue(value: unknown): EncodedTripleValue {
  if (typeof value === 'string') {
    if (value.includes('\u0000')) {
      throw new TripleStoreValidationError('Text triple value cannot contain NUL (\\u0000) bytes');
    }
    return {
      objectType: 'text',
      objectText: value,
      objectNum: null,
      objectBool: null,
      objectJson: null,
      objectRef: null,
    };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TripleStoreValidationError('Numeric triple value must be finite');
    }
    return {
      objectType: 'num',
      objectText: null,
      objectNum: value,
      objectBool: null,
      objectJson: null,
      objectRef: null,
    };
  }
  if (typeof value === 'boolean') {
    return {
      objectType: 'bool',
      objectText: null,
      objectNum: null,
      objectBool: value,
      objectJson: null,
      objectRef: null,
    };
  }
  if (isTripleRefValue(value)) {
    const refVal = value.$ref.trim();
    if (!refVal || refVal.length > 256 || CONTROL_CHAR_RE.test(refVal)) {
      throw new TripleStoreValidationError('Triple $ref target must be a valid non-empty string');
    }
    return {
      objectType: 'ref',
      objectText: null,
      objectNum: null,
      objectBool: null,
      objectJson: null,
      objectRef: refVal,
    };
  }
  if (value !== null && typeof value === 'object') {
    let serialized: string | undefined;
    let cloned: unknown;
    try {
      serialized = JSON.stringify(value);
      if (typeof serialized !== 'string') {
        throw new Error('Non-JSON-serializable value');
      }
      if (serialized.includes('\\u0000') || serialized.includes('\u0000')) {
        throw new TripleStoreValidationError('JSON triple value cannot contain NUL (\\u0000) bytes');
      }
      cloned = JSON.parse(serialized);
    } catch (err) {
      if (err instanceof TripleStoreValidationError) {
        throw err;
      }
      throw new TripleStoreValidationError('JSON triple value must be JSON-serializable');
    }
    if (cloned === null || cloned === undefined) {
      throw new TripleStoreValidationError('JSON triple value must serialize to a non-null JSON value');
    }
    return {
      objectType: 'json',
      objectText: null,
      objectNum: null,
      objectBool: null,
      objectJson: cloned,
      objectRef: null,
    };
  }
  throw new TripleStoreValidationError(
    `Unsupported triple attribute value type "${typeof value}" (null/undefined must be omitted or unset)`,
  );
}

export function decodeTripleValue(
  triple: Pick<EntityTriple, 'objectType' | 'objectText' | 'objectNum' | 'objectBool' | 'objectJson' | 'objectRef'>,
): unknown {
  switch (triple.objectType) {
    case 'text':
      return triple.objectText ?? '';
    case 'num':
      return Number(triple.objectNum ?? 0);
    case 'bool':
      return Boolean(triple.objectBool);
    case 'ref':
      return triple.objectRef ?? '';
    case 'json':
      return triple.objectJson !== null && triple.objectJson !== undefined
        ? structuredClone(triple.objectJson)
        : null;
  }
}

function normalizeIsoTimestamp(raw: unknown, fallback: string): string {
  if (raw instanceof Date) {
    return raw.toISOString();
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return fallback;
}

function hydrateTripleRow(row: Readonly<Record<string, unknown>>): EntityTriple {
  const objectType = String(row.object_type ?? 'text') as TripleObjectType;
  if (!['text', 'num', 'bool', 'json', 'ref'].includes(objectType)) {
    throw new TripleStoreValidationError(`Corrupted object_type "${objectType}" in entity_triples`);
  }
  let parsedJson: unknown = row.object_json ?? null;
  if (objectType === 'json' && typeof parsedJson === 'string') {
    try {
      parsedJson = JSON.parse(parsedJson);
    } catch {
      // Keep raw string if already non-JSON
    }
  }
  const nowFallback = new Date().toISOString();
  return {
    domainId: String(row.domain_id),
    entityType: String(row.entity_type),
    subjectId: String(row.subject_id),
    predicate: String(row.predicate),
    objectType,
    objectText: row.object_text === null || row.object_text === undefined ? null : String(row.object_text),
    objectNum: row.object_num === null || row.object_num === undefined ? null : Number(row.object_num),
    objectBool: row.object_bool === null || row.object_bool === undefined ? null : Boolean(row.object_bool),
    objectJson: objectType === 'json' ? parsedJson : null,
    objectRef: row.object_ref === null || row.object_ref === undefined ? null : String(row.object_ref),
    version: Math.max(1, Number(row.version ?? 1)),
    createdAt: normalizeIsoTimestamp(row.created_at, nowFallback),
    updatedAt: normalizeIsoTimestamp(row.updated_at, nowFallback),
    updatedBy: String(row.updated_by ?? ''),
  };
}

function assembleSubject(
  domainId: string,
  entityType: string,
  subjectId: string,
  triples: readonly EntityTriple[],
): EntitySubjectRecord {
  const sorted = [...triples].sort((a, b) => a.predicate.localeCompare(b.predicate));
  const attributes: Record<string, unknown> = Object.create(null);
  let version = 1;
  let createdAt = sorted[0]?.createdAt ?? '';
  let updatedAt = sorted[0]?.updatedAt ?? '';
  let updatedBy = sorted[0]?.updatedBy ?? '';

  for (const triple of sorted) {
    assertValidTriplePredicate(triple.predicate);
    attributes[triple.predicate] = decodeTripleValue(triple);
    if (triple.version > version) {
      version = triple.version;
    }
    if (triple.createdAt && (!createdAt || triple.createdAt < createdAt)) {
      createdAt = triple.createdAt;
    }
    if (triple.updatedAt && (!updatedAt || triple.updatedAt >= updatedAt)) {
      updatedAt = triple.updatedAt;
      updatedBy = triple.updatedBy;
    }
  }

  return {
    domainId,
    entityType,
    subjectId,
    version,
    createdAt,
    updatedAt,
    updatedBy,
    attributes: { ...attributes },
    triples: sorted,
  };
}

function groupTriplesToSubjects(
  domainId: string,
  entityType: string,
  triples: readonly EntityTriple[],
): EntitySubjectRecord[] {
  const bySubject = new Map<string, EntityTriple[]>();
  for (const triple of triples) {
    if (triple.domainId !== domainId || triple.entityType !== entityType) {
      continue;
    }
    const bucket = bySubject.get(triple.subjectId);
    if (bucket) {
      bucket.push(triple);
    } else {
      bySubject.set(triple.subjectId, [triple]);
    }
  }
  const subjects: EntitySubjectRecord[] = [];
  for (const [subjectId, rows] of bySubject.entries()) {
    subjects.push(assembleSubject(domainId, entityType, subjectId, rows));
  }
  subjects.sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.subjectId.localeCompare(b.subjectId),
  );
  return subjects;
}

function validateAttributeEntries(
  attributes: Readonly<Record<string, unknown>>,
  allowNullForUnset: boolean,
): {
  readonly upserts: Array<{ readonly predicate: string; readonly encoded: EncodedTripleValue }>;
  readonly unsets: string[];
} {
  if (attributes === null || typeof attributes !== 'object' || Array.isArray(attributes)) {
    throw new TripleStoreValidationError('attributes must be a plain object');
  }
  const upserts: Array<{ readonly predicate: string; readonly encoded: EncodedTripleValue }> = [];
  const unsets: string[] = [];

  for (const [rawKey, value] of Object.entries(attributes)) {
    const predicate = assertValidTriplePredicate(rawKey);
    if (value === undefined) {
      continue;
    }
    if (value === null) {
      if (allowNullForUnset) {
        unsets.push(predicate);
        continue;
      }
      throw new TripleStoreValidationError(
        `Attribute "${predicate}" cannot be null when creating a subject`,
      );
    }
    upserts.push({ predicate, encoded: encodeTripleValue(value) });
  }
  return { upserts, unsets };
}

function projectSubjectPredicates(
  subject: EntitySubjectRecord,
  predicateFilter: ReadonlySet<string> | null,
): EntitySubjectRecord | null {
  if (!predicateFilter) {
    return subject;
  }
  const projectedTriples = subject.triples.filter((t) => predicateFilter.has(t.predicate));
  if (projectedTriples.length === 0) {
    return null;
  }
  const projectedAttributes: Record<string, unknown> = Object.create(null);
  for (const triple of projectedTriples) {
    projectedAttributes[triple.predicate] = subject.attributes[triple.predicate];
  }
  return {
    ...subject,
    attributes: { ...projectedAttributes },
    triples: projectedTriples,
  };
}

function isPgUniqueViolationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const rec = err as { readonly code?: unknown; readonly cause?: unknown };
  if (rec.code === '23505') {
    return true;
  }
  if (rec.cause && typeof rec.cause === 'object' && (rec.cause as { readonly code?: unknown }).code === '23505') {
    return true;
  }
  return false;
}

function matchesEqualsFilter(
  subject: EntitySubjectRecord,
  equals: Readonly<Record<string, string | number | boolean>> | undefined,
): boolean {
  if (!equals) {
    return true;
  }
  for (const [pred, expected] of Object.entries(equals)) {
    assertValidTriplePredicate(pred);
    const actual = subject.attributes[pred];
    if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function filterTriplesInMemory(
  triples: readonly EntityTriple[],
  filter?: QueryTriplesFilter,
): EntityTriple[] {
  const subjectSet =
    filter?.subjectIds && filter.subjectIds.length > 0
      ? new Set(filter.subjectIds.map(assertValidTripleSubjectId))
      : null;
  const singleSubject =
    filter?.subjectId !== undefined ? assertValidTripleSubjectId(filter.subjectId) : null;
  const predicateSet =
    filter?.predicates && filter.predicates.length > 0
      ? new Set(filter.predicates.map(assertValidTriplePredicate))
      : null;
  const singlePredicate =
    filter?.predicate !== undefined ? assertValidTriplePredicate(filter.predicate) : null;

  const out: EntityTriple[] = [];
  const maxRows =
    filter?.limit !== undefined && Number.isFinite(filter.limit) && filter.limit >= 1
      ? Math.floor(filter.limit)
      : Number.POSITIVE_INFINITY;

  for (const triple of triples) {
    if (singleSubject !== null && triple.subjectId !== singleSubject) continue;
    if (subjectSet !== null && !subjectSet.has(triple.subjectId)) continue;
    if (singlePredicate !== null && triple.predicate !== singlePredicate) continue;
    if (predicateSet !== null && !predicateSet.has(triple.predicate)) continue;
    if (filter?.objectType !== undefined && triple.objectType !== filter.objectType) continue;
    if (filter?.objectText !== undefined && triple.objectText !== filter.objectText) continue;
    if (filter?.objectNum !== undefined && triple.objectNum !== filter.objectNum) continue;
    if (filter?.objectBool !== undefined && triple.objectBool !== filter.objectBool) continue;
    if (filter?.objectRef !== undefined && triple.objectRef !== filter.objectRef) continue;
    out.push(triple);
    if (out.length >= maxRows) break;
  }
  return out;
}

export interface MemoryTripleStoreOptions {
  readonly domainId: string;
  readonly entityType: string;
  readonly initialSubjects?: ReadonlyArray<{
    readonly subjectId: string;
    readonly attributes: Readonly<Record<string, unknown>>;
    readonly updatedBy?: string;
    readonly createdAt?: string;
    readonly updatedAt?: string;
    readonly version?: number;
  }>;
}

export class MemoryTripleStore implements EntityTripleStore {
  readonly storageMode = 'memory_triple' as const;
  readonly domainId: string;
  readonly entityType: string;

  private readonly initialSubjects: NonNullable<MemoryTripleStoreOptions['initialSubjects']>;
  private readonly store = new Map<string, Map<string, EntityTriple>>();

  constructor(options: MemoryTripleStoreOptions) {
    this.domainId = assertValidTripleDomainId(options.domainId);
    this.entityType = assertValidTripleEntityType(options.entityType);
    this.initialSubjects = options.initialSubjects ?? [];
    this.reset();
  }

  reset(): void {
    this.store.clear();
    for (const seed of this.initialSubjects) {
      const subjectId = assertValidTripleSubjectId(seed.subjectId);
      const now = seed.updatedAt ?? seed.createdAt ?? new Date().toISOString();
      const createdAt = seed.createdAt ?? now;
      const updatedBy = assertValidUpdatedBy(seed.updatedBy ?? 'system');
      const version = seed.version ?? 1;
      const { upserts } = validateAttributeEntries(seed.attributes, false);
      if (upserts.length === 0) {
        continue;
      }
      const bucket = new Map<string, EntityTriple>();
      for (const { predicate, encoded } of upserts) {
        bucket.set(predicate, {
          domainId: this.domainId,
          entityType: this.entityType,
          subjectId,
          predicate,
          ...encoded,
          version,
          createdAt,
          updatedAt: now,
          updatedBy,
        });
      }
      this.store.set(subjectId, bucket);
    }
  }

  hasSubject(subjectId: string): boolean {
    return this.store.has(subjectId);
  }

  async createSubject(
    subjectId: string,
    attributes: Readonly<Record<string, unknown>>,
    options: CreateSubjectOptions,
  ): Promise<EntitySubjectRecord> {
    const validSubjectId = assertValidTripleSubjectId(subjectId);
    const updatedBy = assertValidUpdatedBy(options.updatedBy);
    const { upserts } = validateAttributeEntries(attributes, false);
    if (upserts.length === 0) {
      throw new TripleStoreValidationError('createSubject requires at least one non-null attribute');
    }
    if (this.store.has(validSubjectId)) {
      throw new TripleStoreConflictError(
        'subject_exists',
        validSubjectId,
        `Subject "${validSubjectId}" already exists in ${this.domainId}/${this.entityType}`,
      );
    }

    const now = options.now ?? new Date().toISOString();
    const bucket = new Map<string, EntityTriple>();
    for (const { predicate, encoded } of upserts) {
      bucket.set(predicate, {
        domainId: this.domainId,
        entityType: this.entityType,
        subjectId: validSubjectId,
        predicate,
        ...encoded,
        version: 1,
        createdAt: now,
        updatedAt: now,
        updatedBy,
      });
    }
    this.store.set(validSubjectId, bucket);
    return assembleSubject(this.domainId, this.entityType, validSubjectId, Array.from(bucket.values()));
  }

  async patchSubject(
    subjectId: string,
    patch: Readonly<Record<string, unknown>>,
    options: PatchSubjectOptions,
  ): Promise<EntitySubjectRecord | null> {
    const validSubjectId = assertValidTripleSubjectId(subjectId);
    const updatedBy = assertValidUpdatedBy(options.updatedBy);
    const expectedVersion = assertValidExpectedVersion(options.expectedVersion);
    const { upserts, unsets } = validateAttributeEntries(patch, true);
    const unsetSet = new Set<string>(unsets);
    for (const pred of options.unsetPredicates ?? []) {
      unsetSet.add(assertValidTriplePredicate(pred));
    }
    if (upserts.length === 0 && unsetSet.size === 0) {
      throw new TripleStoreValidationError(
        'patchSubject requires at least one attribute mutation or unset predicate',
      );
    }

    const existing = this.store.get(validSubjectId);
    if (!existing || existing.size === 0) {
      return null;
    }

    let currentVersion = 1;
    let earliestCreatedAt = '';
    for (const triple of existing.values()) {
      if (triple.version > currentVersion) currentVersion = triple.version;
      if (!earliestCreatedAt || triple.createdAt < earliestCreatedAt) {
        earliestCreatedAt = triple.createdAt;
      }
    }

    if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
      throw new TripleStoreConflictError(
        'version_mismatch',
        validSubjectId,
        `Optimistic lock conflict for subject "${validSubjectId}": expected version ${expectedVersion}, actual ${currentVersion}`,
        { expectedVersion, actualVersion: currentVersion },
      );
    }

    const nextVersion = currentVersion + 1;
    const now = options.now ?? new Date().toISOString();
    const nextBucket = new Map<string, EntityTriple>();

    for (const [pred, triple] of existing.entries()) {
      if (unsetSet.has(pred)) {
        continue;
      }
      nextBucket.set(pred, {
        ...triple,
        version: nextVersion,
        updatedAt: now,
        updatedBy,
      });
    }
    for (const { predicate, encoded } of upserts) {
      const prev = existing.get(predicate);
      nextBucket.set(predicate, {
        domainId: this.domainId,
        entityType: this.entityType,
        subjectId: validSubjectId,
        predicate,
        ...encoded,
        version: nextVersion,
        createdAt: prev?.createdAt ?? earliestCreatedAt ?? now,
        updatedAt: now,
        updatedBy,
      });
    }

    if (nextBucket.size === 0) {
      throw new TripleStoreValidationError(
        'patchSubject cannot remove all predicates from a subject; use deleteSubject instead',
      );
    }

    this.store.set(validSubjectId, nextBucket);
    return assembleSubject(
      this.domainId,
      this.entityType,
      validSubjectId,
      Array.from(nextBucket.values()),
    );
  }

  async deleteSubject(subjectId: string, options?: DeleteSubjectOptions): Promise<boolean> {
    const validSubjectId = assertValidTripleSubjectId(subjectId);
    const expectedVersion = assertValidExpectedVersion(options?.expectedVersion);
    const existing = this.store.get(validSubjectId);
    if (!existing || existing.size === 0) {
      return false;
    }
    if (expectedVersion !== undefined) {
      let currentVersion = 1;
      for (const triple of existing.values()) {
        if (triple.version > currentVersion) currentVersion = triple.version;
      }
      if (expectedVersion !== currentVersion) {
        throw new TripleStoreConflictError(
          'version_mismatch',
          validSubjectId,
          `Optimistic lock conflict deleting subject "${validSubjectId}": expected version ${expectedVersion}, actual ${currentVersion}`,
          { expectedVersion, actualVersion: currentVersion },
        );
      }
    }
    return this.store.delete(validSubjectId);
  }

  async getSubject(
    subjectId: string,
    options?: { readonly rlsPredicate?: (subject: EntitySubjectRecord) => boolean },
  ): Promise<EntitySubjectRecord | null> {
    const validSubjectId = assertValidTripleSubjectId(subjectId);
    const bucket = this.store.get(validSubjectId);
    if (!bucket || bucket.size === 0) {
      return null;
    }
    const subject = assembleSubject(
      this.domainId,
      this.entityType,
      validSubjectId,
      Array.from(bucket.values()),
    );
    if (options?.rlsPredicate && !options.rlsPredicate(subject)) {
      return null;
    }
    return subject;
  }

  async listSubjects(options?: ListSubjectsOptions): Promise<readonly EntitySubjectRecord[]> {
    const predicateFilter =
      options?.predicates && options.predicates.length > 0
        ? new Set(options.predicates.map(assertValidTriplePredicate))
        : null;
    const subjects: EntitySubjectRecord[] = [];
    for (const [subjectId, bucket] of this.store.entries()) {
      if (bucket.size === 0) continue;
      const fullSubject = assembleSubject(
        this.domainId,
        this.entityType,
        subjectId,
        Array.from(bucket.values()),
      );
      if (!matchesEqualsFilter(fullSubject, options?.equals)) continue;
      if (options?.rlsPredicate && !options.rlsPredicate(fullSubject)) continue;
      const projected = projectSubjectPredicates(fullSubject, predicateFilter);
      if (projected) {
        subjects.push(projected);
      }
    }
    subjects.sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.subjectId.localeCompare(b.subjectId),
    );
    const offset =
      options?.offset !== undefined && Number.isFinite(options.offset) && options.offset > 0
        ? Math.floor(options.offset)
        : 0;
    const limit =
      options?.limit !== undefined && Number.isFinite(options.limit) && options.limit >= 1
        ? Math.floor(options.limit)
        : subjects.length;
    return subjects.slice(offset, offset + limit);
  }

  async queryTriples(filter?: QueryTriplesFilter): Promise<readonly EntityTriple[]> {
    const all: EntityTriple[] = [];
    for (const bucket of this.store.values()) {
      for (const triple of bucket.values()) {
        all.push(triple);
      }
    }
    all.sort(
      (a, b) =>
        a.subjectId.localeCompare(b.subjectId) || a.predicate.localeCompare(b.predicate),
    );
    return filterTriplesInMemory(all, filter);
  }
}

export interface PgTripleStoreOptions {
  readonly domainId: string;
  readonly entityType: string;
  readonly domainDb: DomainSqlExecutor;
}

const SELECT_TRIPLE_COLS =
  'domain_id, entity_type, subject_id, predicate, object_type, object_text, object_num, object_bool, object_json, object_ref, version, created_at, updated_at, updated_by';

export class PgTripleStore implements EntityTripleStore {
  readonly storageMode = 'pg_triple_store' as const;
  readonly domainId: string;
  readonly entityType: string;
  private readonly domainDb: DomainSqlExecutor;

  constructor(options: PgTripleStoreOptions) {
    this.domainId = assertValidTripleDomainId(options.domainId);
    this.entityType = assertValidTripleEntityType(options.entityType);
    this.domainDb = options.domainDb;
  }

  private async runInTransaction<T>(fn: (tx: DomainSqlExecutor) => Promise<T>): Promise<T> {
    if (typeof this.domainDb.withTransaction === 'function') {
      return this.domainDb.withTransaction(fn);
    }
    return fn(this.domainDb);
  }

  async createSubject(
    subjectId: string,
    attributes: Readonly<Record<string, unknown>>,
    options: CreateSubjectOptions,
  ): Promise<EntitySubjectRecord> {
    const validSubjectId = assertValidTripleSubjectId(subjectId);
    const updatedBy = assertValidUpdatedBy(options.updatedBy);
    const { upserts } = validateAttributeEntries(attributes, false);
    if (upserts.length === 0) {
      throw new TripleStoreValidationError('createSubject requires at least one non-null attribute');
    }
    const now = options.now ?? new Date().toISOString();

    return this.runInTransaction(async (tx) => {
      // Serialize concurrent creates for the same (domain_id, entity_type, subject_id)
      // under PostgreSQL READ COMMITTED so disjoint-predicate creates cannot silently merge.
      // Use ":" (excluded by TRIPLE_DOMAIN_ID_RE & TRIPLE_ENTITY_TYPE_RE) so $1 stays valid PG UTF-8.
      await tx.query<Record<string, unknown>>(
        `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2));`,
        [`${this.domainId}:${this.entityType}`, validSubjectId],
      );

      const existingCheck = await tx.query<Record<string, unknown>>(
        `SELECT subject_id FROM ${ENTITY_TRIPLES_TABLE} WHERE domain_id = $1 AND entity_type = $2 AND subject_id = $3 LIMIT 1;`,
        [this.domainId, this.entityType, validSubjectId],
      );
      if (existingCheck.rows.length > 0) {
        throw new TripleStoreConflictError(
          'subject_exists',
          validSubjectId,
          `Subject "${validSubjectId}" already exists in ${this.domainId}/${this.entityType}`,
        );
      }

      const createdTriples: EntityTriple[] = [];
      for (const { predicate, encoded } of upserts) {
        let res;
        try {
          res = await tx.query<Record<string, unknown>>(
            `INSERT INTO ${ENTITY_TRIPLES_TABLE} (domain_id, entity_type, subject_id, predicate, object_type, object_text, object_num, object_bool, object_json, object_ref, version, created_at, updated_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14) RETURNING ${SELECT_TRIPLE_COLS};`,
            [
              this.domainId,
              this.entityType,
              validSubjectId,
              predicate,
              encoded.objectType,
              encoded.objectText,
              encoded.objectNum,
              encoded.objectBool,
              encoded.objectJson !== null ? JSON.stringify(encoded.objectJson) : null,
              encoded.objectRef,
              1,
              now,
              now,
              updatedBy,
            ],
          );
        } catch (err) {
          if (isPgUniqueViolationError(err)) {
            throw new TripleStoreConflictError(
              'subject_exists',
              validSubjectId,
              `Subject "${validSubjectId}" already exists in ${this.domainId}/${this.entityType}`,
            );
          }
          throw err;
        }
        if (res.rows[0]) {
          createdTriples.push(hydrateTripleRow(res.rows[0]));
        } else {
          createdTriples.push({
            domainId: this.domainId,
            entityType: this.entityType,
            subjectId: validSubjectId,
            predicate,
            ...encoded,
            version: 1,
            createdAt: now,
            updatedAt: now,
            updatedBy,
          });
        }
      }

      return assembleSubject(this.domainId, this.entityType, validSubjectId, createdTriples);
    });
  }

  async patchSubject(
    subjectId: string,
    patch: Readonly<Record<string, unknown>>,
    options: PatchSubjectOptions,
  ): Promise<EntitySubjectRecord | null> {
    const validSubjectId = assertValidTripleSubjectId(subjectId);
    const updatedBy = assertValidUpdatedBy(options.updatedBy);
    const expectedVersion = assertValidExpectedVersion(options.expectedVersion);
    const { upserts, unsets } = validateAttributeEntries(patch, true);
    const unsetSet = new Set<string>(unsets);
    for (const pred of options.unsetPredicates ?? []) {
      unsetSet.add(assertValidTriplePredicate(pred));
    }
    if (upserts.length === 0 && unsetSet.size === 0) {
      throw new TripleStoreValidationError(
        'patchSubject requires at least one attribute mutation or unset predicate',
      );
    }
    const now = options.now ?? new Date().toISOString();

    return this.runInTransaction(async (tx) => {
      const locked = await tx.query<Record<string, unknown>>(
        `SELECT ${SELECT_TRIPLE_COLS} FROM ${ENTITY_TRIPLES_TABLE} WHERE domain_id = $1 AND entity_type = $2 AND subject_id = $3 ORDER BY predicate ASC FOR UPDATE;`,
        [this.domainId, this.entityType, validSubjectId],
      );
      if (locked.rows.length === 0) {
        return null;
      }

      const existingTriples = locked.rows.map(hydrateTripleRow);
      let currentVersion = 1;
      let earliestCreatedAt = existingTriples[0]?.createdAt ?? now;
      for (const triple of existingTriples) {
        if (triple.version > currentVersion) currentVersion = triple.version;
        if (triple.createdAt && triple.createdAt < earliestCreatedAt) {
          earliestCreatedAt = triple.createdAt;
        }
      }

      if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
        throw new TripleStoreConflictError(
          'version_mismatch',
          validSubjectId,
          `Optimistic lock conflict for subject "${validSubjectId}": expected version ${expectedVersion}, actual ${currentVersion}`,
          { expectedVersion, actualVersion: currentVersion },
        );
      }

      const remainingPredicates = new Set(existingTriples.map((t) => t.predicate));
      for (const pred of unsetSet) {
        remainingPredicates.delete(pred);
      }
      for (const { predicate } of upserts) {
        remainingPredicates.add(predicate);
      }
      if (remainingPredicates.size === 0) {
        throw new TripleStoreValidationError(
          'patchSubject cannot remove all predicates from a subject; use deleteSubject instead',
        );
      }

      const nextVersion = currentVersion + 1;

      if (unsetSet.size > 0) {
        const unsetList = Array.from(unsetSet);
        const placeholders = unsetList.map((_, idx) => `$${idx + 4}`).join(', ');
        await tx.query<Record<string, unknown>>(
          `DELETE FROM ${ENTITY_TRIPLES_TABLE} WHERE domain_id = $1 AND entity_type = $2 AND subject_id = $3 AND predicate IN (${placeholders});`,
          [this.domainId, this.entityType, validSubjectId, ...unsetList],
        );
      }

      for (const { predicate, encoded } of upserts) {
        await tx.query<Record<string, unknown>>(
          `INSERT INTO ${ENTITY_TRIPLES_TABLE} (domain_id, entity_type, subject_id, predicate, object_type, object_text, object_num, object_bool, object_json, object_ref, version, created_at, updated_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14) ON CONFLICT (domain_id, entity_type, subject_id, predicate) DO UPDATE SET object_type = EXCLUDED.object_type, object_text = EXCLUDED.object_text, object_num = EXCLUDED.object_num, object_bool = EXCLUDED.object_bool, object_json = EXCLUDED.object_json, object_ref = EXCLUDED.object_ref, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by RETURNING ${SELECT_TRIPLE_COLS};`,
          [
            this.domainId,
            this.entityType,
            validSubjectId,
            predicate,
            encoded.objectType,
            encoded.objectText,
            encoded.objectNum,
            encoded.objectBool,
            encoded.objectJson !== null ? JSON.stringify(encoded.objectJson) : null,
            encoded.objectRef,
            nextVersion,
            earliestCreatedAt,
            now,
            updatedBy,
          ],
        );
      }

      await tx.query<Record<string, unknown>>(
        `UPDATE ${ENTITY_TRIPLES_TABLE} SET version = $4, updated_at = $5, updated_by = $6 WHERE domain_id = $1 AND entity_type = $2 AND subject_id = $3 AND version <> $4;`,
        [this.domainId, this.entityType, validSubjectId, nextVersion, now, updatedBy],
      );

      const refreshed = await tx.query<Record<string, unknown>>(
        `SELECT ${SELECT_TRIPLE_COLS} FROM ${ENTITY_TRIPLES_TABLE} WHERE domain_id = $1 AND entity_type = $2 AND subject_id = $3 ORDER BY predicate ASC;`,
        [this.domainId, this.entityType, validSubjectId],
      );
      return assembleSubject(
        this.domainId,
        this.entityType,
        validSubjectId,
        refreshed.rows.map(hydrateTripleRow),
      );
    });
  }

  async deleteSubject(subjectId: string, options?: DeleteSubjectOptions): Promise<boolean> {
    const validSubjectId = assertValidTripleSubjectId(subjectId);
    const expectedVersion = assertValidExpectedVersion(options?.expectedVersion);

    return this.runInTransaction(async (tx) => {
      if (expectedVersion !== undefined) {
        const locked = await tx.query<Record<string, unknown>>(
          `SELECT ${SELECT_TRIPLE_COLS} FROM ${ENTITY_TRIPLES_TABLE} WHERE domain_id = $1 AND entity_type = $2 AND subject_id = $3 ORDER BY predicate ASC FOR UPDATE;`,
          [this.domainId, this.entityType, validSubjectId],
        );
        if (locked.rows.length === 0) {
          return false;
        }
        const existingTriples = locked.rows.map(hydrateTripleRow);
        let currentVersion = 1;
        for (const triple of existingTriples) {
          if (triple.version > currentVersion) currentVersion = triple.version;
        }
        if (currentVersion !== expectedVersion) {
          throw new TripleStoreConflictError(
            'version_mismatch',
            validSubjectId,
            `Optimistic lock conflict deleting subject "${validSubjectId}": expected version ${expectedVersion}, actual ${currentVersion}`,
            { expectedVersion, actualVersion: currentVersion },
          );
        }
      }

      const deleted = await tx.query<Record<string, unknown>>(
        `DELETE FROM ${ENTITY_TRIPLES_TABLE} WHERE domain_id = $1 AND entity_type = $2 AND subject_id = $3 RETURNING subject_id;`,
        [this.domainId, this.entityType, validSubjectId],
      );
      return deleted.rowCount > 0 || deleted.rows.length > 0;
    });
  }

  async getSubject(
    subjectId: string,
    options?: { readonly rlsPredicate?: (subject: EntitySubjectRecord) => boolean },
  ): Promise<EntitySubjectRecord | null> {
    const validSubjectId = assertValidTripleSubjectId(subjectId);
    const res = await this.domainDb.query<Record<string, unknown>>(
      `SELECT ${SELECT_TRIPLE_COLS} FROM ${ENTITY_TRIPLES_TABLE} WHERE domain_id = $1 AND entity_type = $2 AND subject_id = $3 ORDER BY predicate ASC;`,
      [this.domainId, this.entityType, validSubjectId],
    );
    if (res.rows.length === 0) {
      return null;
    }
    const subject = assembleSubject(
      this.domainId,
      this.entityType,
      validSubjectId,
      res.rows.map(hydrateTripleRow),
    );
    if (options?.rlsPredicate && !options.rlsPredicate(subject)) {
      return null;
    }
    return subject;
  }

  async listSubjects(options?: ListSubjectsOptions): Promise<readonly EntitySubjectRecord[]> {
    const predicateFilter =
      options?.predicates && options.predicates.length > 0
        ? new Set(options.predicates.map(assertValidTriplePredicate))
        : null;

    const res = await this.domainDb.query<Record<string, unknown>>(
      `SELECT ${SELECT_TRIPLE_COLS} FROM ${ENTITY_TRIPLES_TABLE} WHERE domain_id = $1 AND entity_type = $2 ORDER BY updated_at DESC, subject_id ASC, predicate ASC;`,
      [this.domainId, this.entityType],
    );
    const allSubjects = groupTriplesToSubjects(
      this.domainId,
      this.entityType,
      res.rows.map(hydrateTripleRow),
    );
    const filtered: EntitySubjectRecord[] = [];
    for (const fullSubject of allSubjects) {
      if (!matchesEqualsFilter(fullSubject, options?.equals)) continue;
      if (options?.rlsPredicate && !options.rlsPredicate(fullSubject)) continue;
      const projected = projectSubjectPredicates(fullSubject, predicateFilter);
      if (projected) {
        filtered.push(projected);
      }
    }

    const offset =
      options?.offset !== undefined && Number.isFinite(options.offset) && options.offset > 0
        ? Math.floor(options.offset)
        : 0;
    const limit =
      options?.limit !== undefined && Number.isFinite(options.limit) && options.limit >= 1
        ? Math.floor(options.limit)
        : filtered.length;
    return filtered.slice(offset, offset + limit);
  }

  async queryTriples(filter?: QueryTriplesFilter): Promise<readonly EntityTriple[]> {
    const params: unknown[] = [this.domainId, this.entityType];
    const clauses: string[] = ['domain_id = $1', 'entity_type = $2'];

    if (filter?.subjectId !== undefined) {
      params.push(assertValidTripleSubjectId(filter.subjectId));
      clauses.push(`subject_id = $${params.length}`);
    }
    if (filter?.subjectIds && filter.subjectIds.length > 0) {
      const placeholders = filter.subjectIds.map((sid) => {
        params.push(assertValidTripleSubjectId(sid));
        return `$${params.length}`;
      });
      clauses.push(`subject_id IN (${placeholders.join(', ')})`);
    }
    if (filter?.predicate !== undefined) {
      params.push(assertValidTriplePredicate(filter.predicate));
      clauses.push(`predicate = $${params.length}`);
    }
    if (filter?.predicates && filter.predicates.length > 0) {
      const placeholders = filter.predicates.map((pred) => {
        params.push(assertValidTriplePredicate(pred));
        return `$${params.length}`;
      });
      clauses.push(`predicate IN (${placeholders.join(', ')})`);
    }
    if (filter?.objectType !== undefined) {
      if (!['text', 'num', 'bool', 'json', 'ref'].includes(filter.objectType)) {
        throw new TripleStoreValidationError(`Invalid objectType filter "${String(filter.objectType)}"`);
      }
      params.push(filter.objectType);
      clauses.push(`object_type = $${params.length}`);
    }
    if (filter?.objectText !== undefined) {
      params.push(filter.objectText);
      clauses.push(`object_text = $${params.length}`);
    }
    if (filter?.objectNum !== undefined) {
      if (!Number.isFinite(filter.objectNum)) {
        throw new TripleStoreValidationError('objectNum filter must be a finite number');
      }
      params.push(filter.objectNum);
      clauses.push(`object_num = $${params.length}`);
    }
    if (filter?.objectBool !== undefined) {
      params.push(Boolean(filter.objectBool));
      clauses.push(`object_bool = $${params.length}`);
    }
    if (filter?.objectRef !== undefined) {
      params.push(filter.objectRef);
      clauses.push(`object_ref = $${params.length}`);
    }

    let limitSql = '';
    if (filter?.limit !== undefined) {
      if (!Number.isInteger(filter.limit) || filter.limit < 1) {
        throw new TripleStoreValidationError('queryTriples limit must be a positive integer');
      }
      params.push(filter.limit);
      limitSql = ` LIMIT $${params.length}`;
    }

    const res = await this.domainDb.query<Record<string, unknown>>(
      `SELECT ${SELECT_TRIPLE_COLS} FROM ${ENTITY_TRIPLES_TABLE} WHERE ${clauses.join(' AND ')} ORDER BY subject_id ASC, predicate ASC${limitSql};`,
      params,
    );
    return res.rows.map(hydrateTripleRow);
  }
}

export interface CreateEntityTripleStoreOptions {
  readonly domainId: string;
  readonly entityType: string;
  readonly domainDb?: DomainSqlExecutor | null;
  readonly memoryStore?: MemoryTripleStore;
  readonly initialSubjects?: MemoryTripleStoreOptions['initialSubjects'];
}

export function createEntityTripleStore(
  options: CreateEntityTripleStoreOptions,
): EntityTripleStore {
  if (options.domainDb) {
    return new PgTripleStore({
      domainId: options.domainId,
      entityType: options.entityType,
      domainDb: options.domainDb,
    });
  }
  if (options.memoryStore) {
    if (
      options.memoryStore.domainId !== options.domainId ||
      options.memoryStore.entityType !== options.entityType
    ) {
      throw new TripleStoreValidationError(
        `MemoryTripleStore scope mismatch (${options.memoryStore.domainId}/${options.memoryStore.entityType} !== ${options.domainId}/${options.entityType})`,
      );
    }
    return options.memoryStore;
  }
  return new MemoryTripleStore({
    domainId: options.domainId,
    entityType: options.entityType,
    initialSubjects: options.initialSubjects,
  });
}
