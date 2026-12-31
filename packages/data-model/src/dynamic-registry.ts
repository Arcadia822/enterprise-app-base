import { z } from 'zod';

/**
 * Runtime Dynamic Schema Registry (`DynamicSchemaRegistry`).
 *
 * Supports two complementary runtime schema paths without server restarts:
 * 1. Plugin Hot-Load Registration (WordPress-style): `registerPluginSchema` and
 *    `deactivatePluginSchemas` (soft-deactivates on unload or rollback, never
 *    drops data, and emits schema-change listener events).
 * 2. Live Runtime Table and Field Builder (Bitable-style): `createTable`,
 *    `addField`, `updateFieldDisplay` (immutable `fieldId` survives display-name
 *    renames), `deprecateField`, `deprecateEnumOption` (soft-deprecate, never
 *    delete keys), `compileTableZodSchema` (live runtime Zod validator), and
 *    `emitTableDts` (generates `.d.ts` with JSDoc and literal enum unions for
 *    Schema-as-Types and ESM workflow agents).
 */

const SAFE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const SAFE_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export type DynamicFieldType =
  | 'text'
  | 'number'
  | 'boolean'
  | 'date'
  | 'enum'
  | 'multi_enum'
  | 'person_ref'
  | 'entity_ref'
  | 'json';

export const DynamicFieldTypeSchema = z.enum([
  'text',
  'number',
  'boolean',
  'date',
  'enum',
  'multi_enum',
  'person_ref',
  'entity_ref',
  'json',
]);

export type DynamicLifecycleStatus = 'active' | 'deprecated';
export const DynamicLifecycleStatusSchema = z.enum(['active', 'deprecated']);

export type DynamicTableStatus = 'active' | 'inactive' | 'deprecated';
export const DynamicTableStatusSchema = z.enum(['active', 'inactive', 'deprecated']);

export type DynamicTableOrigin = 'plugin' | 'live_builder';
export const DynamicTableOriginSchema = z.enum(['plugin', 'live_builder']);

export interface DynamicEnumOption {
  readonly value: string;
  readonly label: string;
  readonly status: DynamicLifecycleStatus;
}

export const DynamicEnumOptionSchema = z.object({
  value: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(256),
  status: DynamicLifecycleStatusSchema,
});

export interface DynamicFieldDefinition {
  /** Immutable identifier that never changes when `displayName` is renamed. */
  readonly fieldId: string;
  /** Stable snake_case identifier used for typed code generation and storage mapping. */
  readonly key: string;
  readonly displayName: string;
  readonly description?: string;
  readonly fieldType: DynamicFieldType;
  readonly required: boolean;
  readonly status: DynamicLifecycleStatus;
  readonly order?: number;
  readonly enumOptions?: readonly DynamicEnumOption[];
  readonly targetEntityType?: string;
}

export const DynamicFieldDefinitionSchema = z.object({
  fieldId: z.string().regex(SAFE_ID_RE),
  key: z
    .string()
    .regex(SAFE_KEY_RE)
    .refine((v) => !FORBIDDEN_KEYS.has(v), 'Reserved property key is forbidden'),
  displayName: z.string().trim().min(1).max(256),
  description: z.string().max(1024).optional(),
  fieldType: DynamicFieldTypeSchema,
  required: z.boolean(),
  status: DynamicLifecycleStatusSchema.default('active'),
  order: z.number().int().min(0).optional(),
  enumOptions: z.array(DynamicEnumOptionSchema).optional(),
  targetEntityType: z.string().trim().min(1).max(64).optional(),
});

export interface DynamicFieldInput {
  readonly fieldId: string;
  readonly key: string;
  readonly displayName: string;
  readonly description?: string;
  readonly fieldType: DynamicFieldType;
  readonly required?: boolean;
  readonly order?: number;
  readonly enumOptions?: readonly {
    readonly value: string;
    readonly label: string;
    readonly status?: DynamicLifecycleStatus;
  }[];
  readonly targetEntityType?: string;
}

export interface DynamicFieldDisplayPatch {
  readonly displayName?: string;
  readonly description?: string;
  readonly required?: boolean;
  readonly order?: number;
}

export interface DynamicTableInput {
  readonly tableId: string;
  readonly domainId: string;
  readonly key: string;
  readonly displayName: string;
  readonly description?: string;
  readonly fields?: readonly DynamicFieldInput[];
}

export interface DynamicTableDefinition {
  readonly tableId: string;
  readonly domainId: string;
  readonly key: string;
  readonly displayName: string;
  readonly description?: string;
  readonly origin: DynamicTableOrigin;
  readonly pluginId: string | null;
  readonly status: DynamicTableStatus;
  readonly version: number;
  readonly fields: readonly DynamicFieldDefinition[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type DynamicSchemaChangeKind =
  | 'plugin_schema_registered'
  | 'plugin_schemas_deactivated'
  | 'table_created'
  | 'field_added'
  | 'field_display_updated'
  | 'field_deprecated'
  | 'enum_option_deprecated';

export interface DynamicSchemaChangeEvent {
  readonly kind: DynamicSchemaChangeKind;
  readonly tableId: string;
  readonly domainId: string;
  readonly pluginId: string | null;
  readonly version: number;
  readonly fieldId?: string;
  readonly optionValue?: string;
  readonly occurredAt: string;
}

export type DynamicSchemaChangeListener = (event: DynamicSchemaChangeEvent) => void;

export interface CompileTableZodOptions {
  /** Field key used on validated payloads (`'fieldId'` by default so display-name renames stay stable). */
  readonly keyBy?: 'fieldId' | 'key';
  /** Allow deprecated enum options during historical read validation (defaults to `false`). */
  readonly includeDeprecatedOptions?: boolean;
  /** Strip unknown keys (`'strip'`), keep them (`'passthrough'`), or reject them (`'strict'`). */
  readonly unknownKeys?: 'strip' | 'passthrough' | 'strict';
}

export interface EmitTableDtsOptions {
  /** Interface name override (defaults to PascalCase of `table.key` + `Record`). */
  readonly interfaceName?: string;
  /** Property naming mode (`'fieldId'` or `'key'`, defaults to `'key'`). */
  readonly propertyBy?: 'fieldId' | 'key';
}

export class DynamicSchemaRegistryError extends Error {
  readonly code:
    | 'TABLE_NOT_FOUND'
    | 'TABLE_ALREADY_EXISTS'
    | 'PLUGIN_OWNERSHIP_CONFLICT'
    | 'FIELD_NOT_FOUND'
    | 'FIELD_ALREADY_EXISTS'
    | 'ENUM_OPTION_NOT_FOUND'
    | 'INVALID_SCHEMA';

  constructor(code: DynamicSchemaRegistryError['code'], message: string) {
    super(message);
    this.name = 'DynamicSchemaRegistryError';
    this.code = code;
  }
}

function assertSafeIdentifier(value: string, label: string): string {
  if (!SAFE_ID_RE.test(value) || FORBIDDEN_KEYS.has(value)) {
    throw new DynamicSchemaRegistryError(
      'INVALID_SCHEMA',
      `Invalid ${label} "${value}": expected ${SAFE_ID_RE.source}`,
    );
  }
  return value;
}

function assertSafeKey(value: string, label: string): string {
  if (!SAFE_KEY_RE.test(value) || FORBIDDEN_KEYS.has(value)) {
    throw new DynamicSchemaRegistryError(
      'INVALID_SCHEMA',
      `Invalid ${label} "${value}": expected ${SAFE_KEY_RE.source}`,
    );
  }
  return value;
}

function normalizeFieldInput(
  input: DynamicFieldInput,
  defaultOrder: number,
): DynamicFieldDefinition {
  assertSafeIdentifier(input.fieldId, 'fieldId');
  assertSafeKey(input.key, 'field key');
  const displayName = input.displayName.trim();
  if (!displayName) {
    throw new DynamicSchemaRegistryError('INVALID_SCHEMA', 'Field displayName must be non-empty');
  }

  let enumOptions: readonly DynamicEnumOption[] | undefined;
  if (input.fieldType === 'enum' || input.fieldType === 'multi_enum') {
    if (!input.enumOptions || input.enumOptions.length === 0) {
      throw new DynamicSchemaRegistryError(
        'INVALID_SCHEMA',
        `Field "${input.fieldId}" of type "${input.fieldType}" requires at least one enum option`,
      );
    }
    const seenValues = new Set<string>();
    enumOptions = Object.freeze(
      input.enumOptions.map((opt) => {
        const val = opt.value.trim();
        const label = opt.label.trim();
        if (!val || !label) {
          throw new DynamicSchemaRegistryError(
            'INVALID_SCHEMA',
            `Enum option value and label must be non-empty on field "${input.fieldId}"`,
          );
        }
        if (seenValues.has(val)) {
          throw new DynamicSchemaRegistryError(
            'INVALID_SCHEMA',
            `Duplicate enum option "${val}" on field "${input.fieldId}"`,
          );
        }
        seenValues.add(val);
        return Object.freeze({
          value: val,
          label,
          status: opt.status ?? 'active',
        });
      }),
    );
  }

  return Object.freeze({
    fieldId: input.fieldId,
    key: input.key,
    displayName,
    ...(input.description !== undefined ? { description: input.description } : {}),
    fieldType: input.fieldType,
    required: input.required ?? false,
    status: 'active',
    order: input.order ?? defaultOrder,
    ...(enumOptions ? { enumOptions } : {}),
    ...(input.targetEntityType ? { targetEntityType: input.targetEntityType } : {}),
  });
}

function toPascalCase(raw: string): string {
  return raw
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join('');
}

function sanitizeJsDoc(text: string): string {
  return text.replaceAll('*/', '* /').replace(/\r?\n/g, ' ').trim();
}

function buildFieldZodSchema(
  field: DynamicFieldDefinition,
  includeDeprecatedOptions: boolean,
): z.ZodTypeAny {
  let base: z.ZodTypeAny;
  switch (field.fieldType) {
    case 'text':
    case 'date':
    case 'person_ref':
    case 'entity_ref':
      base = z.string();
      break;
    case 'number':
      base = z.number().finite();
      break;
    case 'boolean':
      base = z.boolean();
      break;
    case 'json':
      base = z.unknown();
      break;
    case 'enum':
    case 'multi_enum': {
      const allowed = (field.enumOptions ?? [])
        .filter((opt) => includeDeprecatedOptions || opt.status === 'active')
        .map((opt) => opt.value);
      const itemSchema = allowed.length > 0 ? z.enum(allowed as [string, ...string[]]) : z.never();
      base = field.fieldType === 'multi_enum' ? z.array(itemSchema) : itemSchema;
      break;
    }
  }

  // Deprecated fields are never required on new payloads so historical keys stay compatible.
  if (field.status === 'deprecated' || !field.required) {
    return base.optional();
  }
  return base;
}

function formatFieldTsType(field: DynamicFieldDefinition): string {
  switch (field.fieldType) {
    case 'text':
    case 'date':
    case 'person_ref':
    case 'entity_ref':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'json':
      return 'Record<string, unknown> | unknown';
    case 'enum':
    case 'multi_enum': {
      const options = field.enumOptions ?? [];
      const active = options.filter((opt) => opt.status === 'active');
      const unionSource = active.length > 0 ? active : options;
      const union =
        unionSource.length > 0
          ? unionSource.map((opt) => JSON.stringify(opt.value)).join(' | ')
          : 'never';
      return field.fieldType === 'multi_enum' ? `readonly (${union})[]` : union;
    }
  }
}

/**
 * In-memory dynamic schema registry coordinating plugin hot-load schemas and
 * live runtime table/field builders with Zod validation and `.d.ts` emission.
 */
export class DynamicSchemaRegistry {
  private readonly tables = new Map<string, DynamicTableDefinition>();
  private readonly listeners = new Set<DynamicSchemaChangeListener>();
  private readonly nowIso: () => string;

  constructor(options: { readonly nowIso?: () => string } = {}) {
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  onChange(listener: DynamicSchemaChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: DynamicSchemaChangeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  getTable(tableId: string): DynamicTableDefinition | undefined {
    return this.tables.get(tableId);
  }

  listTables(
    options: { readonly includeInactive?: boolean } = {},
  ): readonly DynamicTableDefinition[] {
    const all = Array.from(this.tables.values());
    if (options.includeInactive) {
      return all;
    }
    return all.filter((table) => table.status === 'active');
  }

  /**
   * Path 1 (WordPress-style Plugin Hot-Load): registers or reactivates a table
   * owned by `pluginId`. Preserves historical fields if the same plugin reloads
   * an existing table and blocks conflicting ownership by another active plugin.
   */
  registerPluginSchema(pluginId: string, tableDef: DynamicTableInput): DynamicTableDefinition {
    const normalizedPluginId = assertSafeIdentifier(pluginId.trim(), 'pluginId');
    assertSafeIdentifier(tableDef.tableId, 'tableId');
    assertSafeKey(tableDef.key, 'table key');
    const displayName = tableDef.displayName.trim();
    if (!displayName) {
      throw new DynamicSchemaRegistryError('INVALID_SCHEMA', 'Table displayName must be non-empty');
    }

    const existing = this.tables.get(tableDef.tableId);
    if (existing && existing.pluginId !== normalizedPluginId) {
      throw new DynamicSchemaRegistryError(
        'PLUGIN_OWNERSHIP_CONFLICT',
        `Table "${tableDef.tableId}" is already owned by "${existing.pluginId ?? 'live_builder'}"`,
      );
    }

    const normalizedFields: DynamicFieldDefinition[] = [];
    const seenFieldIds = new Set<string>();
    const seenKeys = new Set<string>();
    for (const [idx, rawField] of (tableDef.fields ?? []).entries()) {
      const normalized = normalizeFieldInput(rawField, idx);
      if (seenFieldIds.has(normalized.fieldId) || seenKeys.has(normalized.key)) {
        throw new DynamicSchemaRegistryError(
          'FIELD_ALREADY_EXISTS',
          `Duplicate field "${normalized.fieldId}" / "${normalized.key}" in table "${tableDef.tableId}"`,
        );
      }
      seenFieldIds.add(normalized.fieldId);
      seenKeys.add(normalized.key);
      normalizedFields.push(normalized);
    }

    // Never physically drop previously persisted fields when a plugin reloads.
    if (existing) {
      for (const prevField of existing.fields) {
        if (!seenFieldIds.has(prevField.fieldId)) {
          normalizedFields.push(
            Object.freeze({
              ...prevField,
              status: 'deprecated',
            }),
          );
        }
      }
    }

    const now = this.nowIso();
    const record: DynamicTableDefinition = Object.freeze({
      tableId: tableDef.tableId,
      domainId: tableDef.domainId.trim(),
      key: tableDef.key,
      displayName,
      ...(tableDef.description !== undefined ? { description: tableDef.description } : {}),
      origin: 'plugin',
      pluginId: normalizedPluginId,
      status: 'active',
      version: existing ? existing.version + 1 : 1,
      fields: Object.freeze(normalizedFields),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    this.tables.set(record.tableId, record);
    this.emit({
      kind: 'plugin_schema_registered',
      tableId: record.tableId,
      domainId: record.domainId,
      pluginId: normalizedPluginId,
      version: record.version,
      occurredAt: now,
    });
    return record;
  }

  /**
   * Path 1 (WordPress-style Plugin Unload / Rollback): soft-deactivates every
   * schema owned by `pluginId` without dropping table or field definitions.
   */
  deactivatePluginSchemas(pluginId: string): readonly DynamicTableDefinition[] {
    const normalizedPluginId = pluginId.trim();
    const now = this.nowIso();
    const deactivated: DynamicTableDefinition[] = [];

    for (const [tableId, table] of this.tables.entries()) {
      if (table.pluginId === normalizedPluginId && table.status === 'active') {
        const updated: DynamicTableDefinition = Object.freeze({
          ...table,
          status: 'inactive',
          version: table.version + 1,
          updatedAt: now,
        });
        this.tables.set(tableId, updated);
        deactivated.push(updated);
        this.emit({
          kind: 'plugin_schemas_deactivated',
          tableId: updated.tableId,
          domainId: updated.domainId,
          pluginId: normalizedPluginId,
          version: updated.version,
          occurredAt: now,
        });
      }
    }

    return deactivated;
  }

  /**
   * Path 2 (Live Runtime Table Builder): creates a new user-managed table at runtime.
   */
  createTable(def: DynamicTableInput): DynamicTableDefinition {
    assertSafeIdentifier(def.tableId, 'tableId');
    assertSafeKey(def.key, 'table key');
    const displayName = def.displayName.trim();
    if (!displayName) {
      throw new DynamicSchemaRegistryError('INVALID_SCHEMA', 'Table displayName must be non-empty');
    }
    if (this.tables.has(def.tableId)) {
      throw new DynamicSchemaRegistryError(
        'TABLE_ALREADY_EXISTS',
        `Table "${def.tableId}" already exists`,
      );
    }

    const fields: DynamicFieldDefinition[] = [];
    const seenIds = new Set<string>();
    const seenKeys = new Set<string>();
    for (const [idx, rawField] of (def.fields ?? []).entries()) {
      const normalized = normalizeFieldInput(rawField, idx);
      if (seenIds.has(normalized.fieldId) || seenKeys.has(normalized.key)) {
        throw new DynamicSchemaRegistryError(
          'FIELD_ALREADY_EXISTS',
          `Duplicate field "${normalized.fieldId}" / "${normalized.key}"`,
        );
      }
      seenIds.add(normalized.fieldId);
      seenKeys.add(normalized.key);
      fields.push(normalized);
    }

    const now = this.nowIso();
    const record: DynamicTableDefinition = Object.freeze({
      tableId: def.tableId,
      domainId: def.domainId.trim(),
      key: def.key,
      displayName,
      ...(def.description !== undefined ? { description: def.description } : {}),
      origin: 'live_builder',
      pluginId: null,
      status: 'active',
      version: 1,
      fields: Object.freeze(fields),
      createdAt: now,
      updatedAt: now,
    });

    this.tables.set(record.tableId, record);
    this.emit({
      kind: 'table_created',
      tableId: record.tableId,
      domainId: record.domainId,
      pluginId: null,
      version: record.version,
      occurredAt: now,
    });
    return record;
  }

  /** Appends a new field with an immutable `fieldId` to an existing table. */
  addField(tableId: string, field: DynamicFieldInput): DynamicTableDefinition {
    const existing = this.requireTable(tableId);
    const normalized = normalizeFieldInput(field, existing.fields.length);
    if (existing.fields.some((f) => f.fieldId === normalized.fieldId || f.key === normalized.key)) {
      throw new DynamicSchemaRegistryError(
        'FIELD_ALREADY_EXISTS',
        `Field "${normalized.fieldId}" or key "${normalized.key}" already exists on "${tableId}"`,
      );
    }

    const now = this.nowIso();
    const updated: DynamicTableDefinition = Object.freeze({
      ...existing,
      version: existing.version + 1,
      fields: Object.freeze([...existing.fields, normalized]),
      updatedAt: now,
    });
    this.tables.set(tableId, updated);
    this.emit({
      kind: 'field_added',
      tableId,
      domainId: updated.domainId,
      pluginId: updated.pluginId,
      version: updated.version,
      fieldId: normalized.fieldId,
      occurredAt: now,
    });
    return updated;
  }

  /**
   * Updates display metadata (`displayName`, `description`, `required`, `order`)
   * while keeping `fieldId` and `key` immutable so display renames never break
   * persisted records, formulas, or compiled scripts.
   */
  updateFieldDisplay(
    tableId: string,
    fieldId: string,
    patch: DynamicFieldDisplayPatch,
  ): DynamicTableDefinition {
    const existing = this.requireTable(tableId);
    const targetIdx = existing.fields.findIndex((f) => f.fieldId === fieldId);
    if (targetIdx < 0) {
      throw new DynamicSchemaRegistryError(
        'FIELD_NOT_FOUND',
        `Field "${fieldId}" not found on table "${tableId}"`,
      );
    }

    const current = existing.fields[targetIdx]!;
    const nextDisplayName =
      patch.displayName !== undefined ? patch.displayName.trim() : current.displayName;
    if (!nextDisplayName) {
      throw new DynamicSchemaRegistryError('INVALID_SCHEMA', 'Field displayName must be non-empty');
    }

    const nextField: DynamicFieldDefinition = Object.freeze({
      ...current,
      displayName: nextDisplayName,
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.required !== undefined ? { required: patch.required } : {}),
      ...(patch.order !== undefined ? { order: patch.order } : {}),
    });

    const nextFields = existing.fields.map((f, idx) => (idx === targetIdx ? nextField : f));
    const now = this.nowIso();
    const updated: DynamicTableDefinition = Object.freeze({
      ...existing,
      version: existing.version + 1,
      fields: Object.freeze(nextFields),
      updatedAt: now,
    });
    this.tables.set(tableId, updated);
    this.emit({
      kind: 'field_display_updated',
      tableId,
      domainId: updated.domainId,
      pluginId: updated.pluginId,
      version: updated.version,
      fieldId,
      occurredAt: now,
    });
    return updated;
  }

  /** Soft-deprecates a field without physically deleting its key or historical values. */
  deprecateField(tableId: string, fieldId: string): DynamicTableDefinition {
    const existing = this.requireTable(tableId);
    const targetIdx = existing.fields.findIndex((f) => f.fieldId === fieldId);
    if (targetIdx < 0) {
      throw new DynamicSchemaRegistryError(
        'FIELD_NOT_FOUND',
        `Field "${fieldId}" not found on table "${tableId}"`,
      );
    }

    const current = existing.fields[targetIdx]!;
    const nextField: DynamicFieldDefinition = Object.freeze({
      ...current,
      status: 'deprecated',
      required: false,
    });

    const nextFields = existing.fields.map((f, idx) => (idx === targetIdx ? nextField : f));
    const now = this.nowIso();
    const updated: DynamicTableDefinition = Object.freeze({
      ...existing,
      version: existing.version + 1,
      fields: Object.freeze(nextFields),
      updatedAt: now,
    });
    this.tables.set(tableId, updated);
    this.emit({
      kind: 'field_deprecated',
      tableId,
      domainId: updated.domainId,
      pluginId: updated.pluginId,
      version: updated.version,
      fieldId,
      occurredAt: now,
    });
    return updated;
  }

  /** Soft-deprecates an enum option without deleting historical values. */
  deprecateEnumOption(
    tableId: string,
    fieldId: string,
    optionValue: string,
  ): DynamicTableDefinition {
    const existing = this.requireTable(tableId);
    const targetIdx = existing.fields.findIndex((f) => f.fieldId === fieldId);
    if (targetIdx < 0) {
      throw new DynamicSchemaRegistryError(
        'FIELD_NOT_FOUND',
        `Field "${fieldId}" not found on table "${tableId}"`,
      );
    }

    const current = existing.fields[targetIdx]!;
    const options = current.enumOptions ?? [];
    const optIdx = options.findIndex((opt) => opt.value === optionValue);
    if (optIdx < 0) {
      throw new DynamicSchemaRegistryError(
        'ENUM_OPTION_NOT_FOUND',
        `Enum option "${optionValue}" not found on field "${fieldId}"`,
      );
    }

    const nextOptions = Object.freeze(
      options.map((opt, idx) =>
        idx === optIdx ? Object.freeze({ ...opt, status: 'deprecated' as const }) : opt,
      ),
    );
    const nextField: DynamicFieldDefinition = Object.freeze({
      ...current,
      enumOptions: nextOptions,
    });

    const nextFields = existing.fields.map((f, idx) => (idx === targetIdx ? nextField : f));
    const now = this.nowIso();
    const updated: DynamicTableDefinition = Object.freeze({
      ...existing,
      version: existing.version + 1,
      fields: Object.freeze(nextFields),
      updatedAt: now,
    });
    this.tables.set(tableId, updated);
    this.emit({
      kind: 'enum_option_deprecated',
      tableId,
      domainId: updated.domainId,
      pluginId: updated.pluginId,
      version: updated.version,
      fieldId,
      optionValue,
      occurredAt: now,
    });
    return updated;
  }

  /**
   * Compiles a live runtime Zod object validator for `tableId`.
   * Defaults to keying by immutable `fieldId` so display-name renames never break payloads.
   */
  compileTableZodSchema(
    tableId: string,
    options: CompileTableZodOptions = {},
  ): z.ZodObject<Record<string, z.ZodTypeAny>> {
    const table = this.requireTable(tableId);
    const keyBy = options.keyBy ?? 'fieldId';
    const includeDeprecatedOptions = options.includeDeprecatedOptions ?? false;
    const shape: Record<string, z.ZodTypeAny> = {};

    for (const field of table.fields) {
      const propKey = keyBy === 'fieldId' ? field.fieldId : field.key;
      shape[propKey] = buildFieldZodSchema(field, includeDeprecatedOptions);
    }

    const obj = z.object(shape);
    if (options.unknownKeys === 'strict') {
      return obj.strict();
    }
    if (options.unknownKeys === 'passthrough') {
      return obj.passthrough();
    }
    return obj;
  }

  /**
   * Emits a TypeScript `.d.ts` declaration with JSDoc comments and literal enum
   * unions so Schema-as-Types compilers and ESM workflow agents validate against
   * the live schema.
   */
  emitTableDts(tableId: string, options: EmitTableDtsOptions = {}): string {
    const table = this.requireTable(tableId);
    const interfaceName = options.interfaceName ?? `${toPascalCase(table.key)}Record`;
    const propertyBy = options.propertyBy ?? 'key';
    const lines: string[] = [];

    lines.push('/**');
    lines.push(
      ` * ${sanitizeJsDoc(table.displayName)} (tableId: ${table.tableId}, version: ${table.version})`,
    );
    if (table.description) {
      lines.push(` * ${sanitizeJsDoc(table.description)}`);
    }
    lines.push(' */');
    lines.push(`export interface ${interfaceName} {`);

    for (const field of table.fields) {
      const propName = propertyBy === 'fieldId' ? field.fieldId : field.key;
      const optionalMark = field.status === 'deprecated' || !field.required ? '?' : '';
      const tsType = formatFieldTsType(field);
      const deprecatedOptions = (field.enumOptions ?? [])
        .filter((opt) => opt.status === 'deprecated')
        .map((opt) => opt.value);

      lines.push('  /**');
      lines.push(`   * ${sanitizeJsDoc(field.displayName)} (fieldId: ${field.fieldId})`);
      if (field.description) {
        lines.push(`   * ${sanitizeJsDoc(field.description)}`);
      }
      if (deprecatedOptions.length > 0) {
        lines.push(`   * Deprecated options (historical only): ${deprecatedOptions.join(', ')}`);
      }
      if (field.status === 'deprecated') {
        lines.push('   * @deprecated Soft-deprecated field retained for historical reads.');
      }
      lines.push('   */');
      lines.push(`  readonly ${propName}${optionalMark}: ${tsType};`);
    }

    lines.push('}');
    return `${lines.join('\n')}\n`;
  }

  private requireTable(tableId: string): DynamicTableDefinition {
    const table = this.tables.get(tableId);
    if (!table) {
      throw new DynamicSchemaRegistryError('TABLE_NOT_FOUND', `Table "${tableId}" was not found`);
    }
    return table;
  }
}
