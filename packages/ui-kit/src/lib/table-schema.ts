import type { Agg, FieldFormat, PivotField } from "../arc/blocks/pivot-builder/pivot-builder-data";
import type { TableDateRangePolicy, TableKind } from "./table-date-range-policy";

export {
  DEFAULT_LOCAL_MAX_ROWS,
  DEFAULT_LOCAL_WINDOW_DAYS,
  countCalendarDaysInclusive,
  isEventOrRecordTable,
  resolveEffectiveDateRangePolicy,
  resolveInitialTableDateRange,
  shouldUseServerDrilldownFallback,
  useTableDateRangePolicy,
  type ResolvedInitialTableDateRange,
  type ResolvedTableDateRangePolicy,
  type ResolveInitialTableDateRangeInput,
  type ServerDrilldownFallbackDecision,
  type TableDateRangeDefaultPreset,
  type TableDateRangePolicy,
  type TableKind,
  type UseTableDateRangePolicyOptions,
  type UseTableDateRangePolicyResult,
} from "./table-date-range-policy";

export type GenericColumnType =
  | "string"
  | "number"
  | "boolean"
  | "date"
  | "string_array"
  | "org_hierarchy";
export type GenericColumnRole = "dimension" | "measure" | "identifier" | "date";
export type GenericColumnFormat = "text" | "number" | "currency" | "percent" | "date" | "boolean";
export type SensitiveFieldKind = "money" | "name" | "project" | "contract";

/** Platform-generic entity type identifier registered by the active domain. */
export type EntityType = string;

/**
 * Platform-generic entity reference type identifier for declarative schema-driven
 * single-line entity reference cells.
 */
export type EntityRefType = "person" | "org" | "project" | "client" | (string & {});

/**
 * Declarative entity reference binding attached to a column or field schema.
 * `subtitleField` is strictly surfaced in hover preview / tooltip metadata, never as a second table line.
 */
export interface EntityRefSpec {
  readonly type: EntityRefType;
  readonly idField?: string;
  readonly labelField?: string;
  readonly avatarField?: string;
  readonly subtitleField?: string;
  readonly availabilityField?: string;
  readonly targetTableId?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

/**
 * Declarative entity-relation binding attached to a table column schema.
 * Remains strictly domain-agnostic: `entityType` and `targetTableId` are resolved by the host domain.
 */
export interface EntityRelationBinding {
  /** Domain-defined entity type identifier (e.g. a top-level Data Table <-> Detail Page entity). */
  readonly entityType: EntityType;
  /** Row field holding the target entity identifier; defaults to the column's own `id`. */
  readonly keyField?: string;
  /** Row field holding the human-readable display value; defaults to the column's own `id`. */
  readonly displayField?: string;
  /** Optional target table identifier in the table registry (1:1 table <-> detail & drilldown integration). */
  readonly targetTableId?: string;
  /** Optional row-level boolean permission/availability flag field (e.g. `_canOpen...`). */
  readonly availabilityField?: string;
  /** Optional domain-defined metadata forwarded to relation resolvers. */
  readonly meta?: Readonly<Record<string, unknown>>;
}

/** @deprecated Prefer `entityRelation` (`EntityRelationBinding`). Generic string alias retained for compatibility. */
export type EntityLinkKind = EntityType;

export interface OrgHierarchyFieldNode {
  readonly id: string;
  readonly label: string;
  readonly labelZh?: string;
  readonly labelEn?: string;
  readonly fullLabel?: string;
  readonly parentId?: string | null;
  readonly level?: number;
  readonly path?: readonly string[];
  readonly aliases?: readonly string[];
  readonly searchText?: string;
  readonly badge?: string;
  readonly disabled?: boolean;
}

export interface OrgFieldGroupMeta {
  readonly nodeIdField: string;
  readonly labelField?: string;
  readonly levelField?: string;
  readonly parentField?: string;
  readonly subNodeField?: string;
  readonly pathField?: string;
  readonly l1Field?: string;
  readonly l2Field?: string;
  readonly l3Field?: string;
  readonly backingFields?: readonly string[];
  readonly nodes?: readonly OrgHierarchyFieldNode[];
}

export interface TableColumnSchema {
  readonly id: string;
  readonly label: string;
  readonly labelZh?: string;
  readonly labelEn?: string;
  readonly type: GenericColumnType;
  readonly role: GenericColumnRole;
  readonly format: GenericColumnFormat;
  readonly valueOrder?: readonly string[];
  readonly values?: readonly string[];
  readonly sensitive?: SensitiveFieldKind;
  /** Declarative entity reference type shorthand routed automatically to `<EntityRefCell>`. */
  readonly entityType?: EntityRefType;
  /** Declarative entity reference binding routed automatically to `<EntityRefCell>`. */
  readonly entityRef?: EntityRefType | EntityRefSpec;
  readonly entityRelation?: EntityRelationBinding;
  /** @deprecated Prefer `entityRelation`. */
  readonly entityLinkKind?: EntityLinkKind;
  /** @deprecated Prefer `entityRelation.keyField`. */
  readonly entityLinkKeyField?: string;
  readonly orgFieldGroup?: OrgFieldGroupMeta;
  readonly isDimension: boolean;
  readonly isMeasure: boolean;
  readonly isEntityKey: boolean;
  readonly isDateField: boolean;
  readonly hiddenInDrilldown?: boolean;
  readonly formatValue?: (raw: unknown, locale?: string) => string;
}

export type TableColumnOverride = Partial<Omit<TableColumnSchema, "id">>;

export interface TableDataset<TRow extends Record<string, unknown> = Record<string, unknown>> {
  readonly id: string;
  readonly label: string;
  readonly labelZh?: string;
  readonly labelEn?: string;
  readonly title?: string;
  readonly titleZh?: string;
  readonly titleEn?: string;
  readonly rows: readonly TRow[];
  readonly schema: readonly TableColumnSchema[];
  /** Optional top-level entity type represented by rows of this dataset (1:1 Data Table <-> Detail Page contract). */
  readonly entityType?: EntityType;
  /** Declarative table kind ('entity' | 'event' | 'record'). Event/record tables default strictly to latest_business_day. */
  readonly tableKind?: TableKind;
  /** Declarative date-range & local/server window policy synced with the Bitable toolbar date picker. */
  readonly dateRangePolicy?: TableDateRangePolicy;
  readonly defaultDateField?: string;
  readonly defaultEntityKey?: string;
  readonly defaultValueField?: string;
  readonly accessDenied?: boolean;
  readonly deniedReason?: string;
  readonly stageAccessDeniedById?: Readonly<Record<string, boolean>>;
}

const ISO_DATE_RE = /^\d{4}-\d{2}(?:-\d{2}(?:[T ]\d{2}:\d{2}.*)?)?$/;

function isPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

function isObjectArray(value: unknown): boolean {
  return Array.isArray(value) && value.some((item) => typeof item === "object" && item !== null);
}

function getCompareLocale(locale?: string): string {
  return locale?.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function sortDistinctValues(
  seen: Set<string>,
  valueOrder?: readonly string[],
  locale?: string,
): string[] {
  const order = valueOrder ?? [];
  const orderSet = new Set(order);
  const known = order.filter((v) => seen.has(v));
  const compareLocale = getCompareLocale(locale);
  const rest = [...seen]
    .filter((v) => !orderSet.has(v))
    .sort((a, b) => a.localeCompare(b, compareLocale));
  return [...known, ...rest];
}

function collectDistinctStrings(rows: readonly Record<string, unknown>[], key: string): Set<string> {
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const raw = row[key];
    if (raw === null || raw === undefined) continue;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item === null || item === undefined) continue;
        const text = String(item).trim();
        if (text) seen.add(text);
      }
      continue;
    }
    if (typeof raw === "boolean") {
      seen.add(raw ? "true" : "false");
      continue;
    }
    if (typeof raw === "number") {
      if (Number.isFinite(raw)) seen.add(String(raw));
      continue;
    }
    if (raw instanceof Date) {
      seen.add(raw.toISOString());
      continue;
    }
    const text = String(raw).trim();
    if (text) seen.add(text);
  }
  return seen;
}

function inferTypeFromOverrideFormat(format?: GenericColumnFormat): GenericColumnType {
  if (format === "number" || format === "currency" || format === "percent") return "number";
  if (format === "date") return "date";
  if (format === "boolean") return "boolean";
  return "string";
}

function inferColumnType(
  rows: readonly Record<string, unknown>[],
  key: string,
  override?: TableColumnOverride,
): { type: GenericColumnType; skip: boolean } {
  let hasValues = false;
  let anyArray = false;
  let allBoolean = true;
  let allNumber = true;
  let allDateLike = true;
  let hasNonEmptyDate = false;

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const val = row[key];
    if (val === null || val === undefined) continue;
    if (isPlainObject(val) || isObjectArray(val)) {
      if (!override?.type) {
        return { type: "string", skip: true };
      }
      continue;
    }
    hasValues = true;
    if (Array.isArray(val)) {
      anyArray = true;
      allBoolean = false;
      allNumber = false;
      allDateLike = false;
      continue;
    }
    if (typeof val !== "boolean") allBoolean = false;
    if (typeof val !== "number" || !Number.isFinite(val)) allNumber = false;
    if (val instanceof Date) {
      hasNonEmptyDate = true;
    } else if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed !== "") {
        if (ISO_DATE_RE.test(trimmed)) {
          hasNonEmptyDate = true;
        } else {
          allDateLike = false;
        }
      }
    } else {
      allDateLike = false;
    }
  }

  if (override?.type) {
    return { type: override.type, skip: false };
  }
  if (!hasValues) {
    return { type: inferTypeFromOverrideFormat(override?.format), skip: false };
  }
  if (anyArray) return { type: "string_array", skip: false };
  if (allBoolean) return { type: "boolean", skip: false };
  if (allNumber) return { type: "number", skip: false };
  if (allDateLike && hasNonEmptyDate) return { type: "date", skip: false };
  return { type: "string", skip: false };
}

export function getLocalizedColumnLabel(
  col: Pick<TableColumnSchema, "id" | "label" | "labelZh" | "labelEn">,
  locale?: string,
): string {
  if (locale?.toLowerCase().startsWith("zh")) {
    return col.labelZh || col.label || col.labelEn || col.id;
  }
  if (locale) {
    return col.labelEn || col.label || col.labelZh || col.id;
  }
  return col.label || col.labelEn || col.labelZh || col.id;
}

export function inferTableSchema(
  rows: readonly Record<string, unknown>[],
  overrides?: Record<string, TableColumnOverride>,
  locale?: string,
): TableColumnSchema[] {
  const seenKeys = new Set<string>();
  const orderedKeys: string[] = [];

  if (overrides) {
    for (const key of Object.keys(overrides)) {
      if (key.startsWith("_")) continue;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        orderedKeys.push(key);
      }
    }
  }

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    for (const key of Object.keys(row)) {
      if (key.startsWith("_")) continue;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        orderedKeys.push(key);
      }
    }
  }

  const schema: TableColumnSchema[] = [];
  const isZh = locale?.toLowerCase().startsWith("zh");

  for (const key of orderedKeys) {
    const override = overrides?.[key];
    const { type, skip } = inferColumnType(rows, key, override);
    if (skip) continue;

    const isDimension = override?.isDimension ?? (type !== "number");
    const isMeasure = override?.isMeasure ?? true;
    const isEntityKey = override?.isEntityKey ?? (type === "string" || type === "org_hierarchy");
    const isDateField = override?.isDateField ?? (type === "date");
    const role: GenericColumnRole =
      override?.role ??
      (type === "number" ? "measure" : type === "date" ? "date" : "dimension");
    const format: GenericColumnFormat =
      override?.format ??
      (type === "number"
        ? "number"
        : type === "date"
          ? "date"
          : type === "boolean"
            ? "boolean"
            : "text");

    const labelZh = override?.labelZh;
    const labelEn = override?.labelEn;
    const label = isZh
      ? (labelZh ?? override?.label ?? labelEn ?? key)
      : locale
        ? (labelEn ?? override?.label ?? labelZh ?? key)
        : (override?.label ?? labelEn ?? labelZh ?? key);

    const distinctSet = collectDistinctStrings(rows, key);
    const values =
      override?.values ??
      sortDistinctValues(distinctSet, override?.valueOrder, locale);

    schema.push({
      id: key,
      label,
      ...(labelZh !== undefined ? { labelZh } : {}),
      ...(labelEn !== undefined ? { labelEn } : {}),
      type,
      role,
      format,
      ...(override?.valueOrder !== undefined ? { valueOrder: override.valueOrder } : {}),
      values,
      ...(override?.sensitive !== undefined ? { sensitive: override.sensitive } : {}),
      ...(override?.entityType !== undefined ? { entityType: override.entityType } : {}),
      ...(override?.entityRef !== undefined ? { entityRef: override.entityRef } : {}),
      ...(override?.entityRelation !== undefined ? { entityRelation: override.entityRelation } : {}),
      ...(override?.entityLinkKind !== undefined ? { entityLinkKind: override.entityLinkKind } : {}),
      ...(override?.entityLinkKeyField !== undefined ? { entityLinkKeyField: override.entityLinkKeyField } : {}),
      ...(override?.orgFieldGroup !== undefined ? { orgFieldGroup: override.orgFieldGroup } : {}),
      isDimension,
      isMeasure,
      isEntityKey,
      isDateField,
      ...(override?.hiddenInDrilldown !== undefined ? { hiddenInDrilldown: override.hiddenInDrilldown } : {}),
      ...(override?.formatValue !== undefined ? { formatValue: override.formatValue } : {}),
    });
  }

  return schema;
}

function mapToPivotFormat(format: GenericColumnFormat): FieldFormat {
  if (format === "currency") return "currency";
  if (format === "percent") return "percent";
  if (format === "number") return "number";
  return "text";
}

export interface DerivePivotFieldsOptions {
  locale?: string;
  formatCurrency?: (n: number) => string;
  formatNumber?: (n: number) => string;
  formatPercent?: (n: number) => string;
  formatValue?: (col: TableColumnSchema, value: string) => string;
}

export function derivePivotFieldsFromSchema(
  schema: readonly TableColumnSchema[],
  rows: readonly Record<string, unknown>[],
  options?: DerivePivotFieldsOptions,
): PivotField[] {
  const locale = options?.locale;
  const absorbedOrgBackingFields = new Set<string>();
  for (const col of schema) {
    if (!col.orgFieldGroup) continue;
    for (const backingId of col.orgFieldGroup.backingFields ?? []) {
      if (backingId !== col.id) absorbedOrgBackingFields.add(backingId);
    }
    if (col.orgFieldGroup.subNodeField && col.orgFieldGroup.subNodeField !== col.id) {
      absorbedOrgBackingFields.add(col.orgFieldGroup.subNodeField);
    }
  }

  return schema
    .filter((col) => !absorbedOrgBackingFields.has(col.id))
    .map((col) => {
    const label = getLocalizedColumnLabel(col, locale);
    if (col.isDimension) {
      const seen = rows.length ? collectDistinctStrings(rows, col.id) : new Set(col.values ?? []);
      const ordered = sortDistinctValues(seen, col.valueOrder, locale);
      const aggs: Agg[] =
        col.type === "number"
          ? ["sum", "average", "count", "percent"]
          : ["distinct", "count", "percent"];
      return {
        id: col.id,
        label,
        kind: "dimension",
        countable: col.isMeasure,
        values: ordered,
        format: col.type === "number" ? mapToPivotFormat(col.format) : "text",
        aggs,
      };
    }

    const format = mapToPivotFormat(col.format);
    const aggs: Agg[] =
      format === "percent"
        ? ["average", "sum", "count"]
        : ["sum", "average", "count", "percent"];

    return {
      id: col.id,
      label,
      kind: "measure",
      format,
      aggs,
    };
  });
}

export interface ExtractedRowEntityRelation {
  readonly relation: EntityRelationBinding;
  readonly entityType: EntityType;
  readonly entityId: string;
  readonly displayValue: unknown;
  readonly available: boolean;
}

export interface ExtractedRowEntityRef {
  readonly spec: EntityRefSpec;
  readonly entityType: EntityRefType;
  readonly entityId: string;
  readonly label: string;
  readonly avatarUrl?: string;
  readonly subtitle?: string;
  readonly available: boolean;
  readonly relation: EntityRelationBinding;
}

/**
 * Resolves the canonical declarative `EntityRefSpec` for a column from `entityRef`,
 * `entityType`, `entityRelation`, or legacy `entityLinkKind`.
 */
export function resolveColumnEntityRef(
  col: Pick<
    TableColumnSchema,
    "id" | "entityType" | "entityRef" | "entityRelation" | "entityLinkKind" | "entityLinkKeyField"
  >,
): EntityRefSpec | undefined {
  const rel = col.entityRelation;
  if (typeof col.entityRef === "string") {
    const type = col.entityRef.trim();
    if (type) {
      return {
        type,
        idField: rel?.keyField ?? col.entityLinkKeyField ?? col.id,
        labelField: rel?.displayField ?? col.id,
        ...(rel?.availabilityField ? { availabilityField: rel.availabilityField } : {}),
        ...(rel?.targetTableId ? { targetTableId: rel.targetTableId } : {}),
        ...(rel?.meta ? { meta: rel.meta } : {}),
      };
    }
  } else if (col.entityRef && col.entityRef.type.trim()) {
    const availabilityField = col.entityRef.availabilityField ?? rel?.availabilityField;
    const targetTableId = col.entityRef.targetTableId ?? rel?.targetTableId;
    const meta = col.entityRef.meta ?? rel?.meta;
    return {
      ...col.entityRef,
      type: col.entityRef.type.trim(),
      idField: col.entityRef.idField ?? rel?.keyField ?? col.entityLinkKeyField ?? col.id,
      labelField: col.entityRef.labelField ?? rel?.displayField ?? col.id,
      ...(availabilityField ? { availabilityField } : {}),
      ...(targetTableId ? { targetTableId } : {}),
      ...(meta ? { meta } : {}),
    };
  }

  const directType = col.entityType?.trim();
  if (directType) {
    return {
      type: directType,
      idField: rel?.keyField ?? col.entityLinkKeyField ?? col.id,
      labelField: rel?.displayField ?? col.id,
      ...(rel?.availabilityField ? { availabilityField: rel.availabilityField } : {}),
      ...(rel?.targetTableId ? { targetTableId: rel.targetTableId } : {}),
      ...(rel?.meta ? { meta: rel.meta } : {}),
    };
  }

  if (rel && rel.entityType.trim()) {
    return {
      type: rel.entityType.trim(),
      idField: rel.keyField ?? col.id,
      labelField: rel.displayField ?? col.id,
      ...(rel.availabilityField ? { availabilityField: rel.availabilityField } : {}),
      ...(rel.targetTableId ? { targetTableId: rel.targetTableId } : {}),
      ...(rel.meta ? { meta: rel.meta } : {}),
    };
  }

  const legacyType = col.entityLinkKind?.trim();
  if (!legacyType) return undefined;
  return {
    type: legacyType,
    idField: col.entityLinkKeyField ?? col.id,
    labelField: col.id,
  };
}

/**
 * Extracts normalized entity reference identity, label, optional avatar URL, optional hover-card
 * subtitle, and row-level availability for a schema column.
 */
export function extractRowEntityRef(
  row: Readonly<Record<string, unknown>>,
  col: Pick<
    TableColumnSchema,
    "id" | "entityType" | "entityRef" | "entityRelation" | "entityLinkKind" | "entityLinkKeyField"
  >,
): ExtractedRowEntityRef | null {
  const spec = resolveColumnEntityRef(col);
  if (!spec) return null;

  const idField = spec.idField ?? col.id;
  const labelField = spec.labelField ?? col.id;
  const rawId = row[idField];
  const rawLabel = row[labelField];
  const entityId = rawId === null || rawId === undefined ? "" : String(rawId).trim();
  const label = rawLabel === null || rawLabel === undefined ? "" : String(rawLabel).trim();

  const rawAvatar = spec.avatarField ? row[spec.avatarField] : undefined;
  const avatarUrl =
    typeof rawAvatar === "string" && rawAvatar.trim().length > 0
      ? rawAvatar.trim()
      : undefined;

  const rawSubtitle = spec.subtitleField ? row[spec.subtitleField] : undefined;
  const subtitle =
    rawSubtitle === null || rawSubtitle === undefined
      ? undefined
      : String(rawSubtitle).trim() || undefined;

  const available =
    spec.availabilityField && row[spec.availabilityField] === false
      ? false
      : true;

  const relation: EntityRelationBinding = {
    entityType: spec.type,
    keyField: idField,
    displayField: labelField,
    ...(spec.targetTableId ? { targetTableId: spec.targetTableId } : {}),
    ...(spec.availabilityField ? { availabilityField: spec.availabilityField } : {}),
    ...(spec.meta ? { meta: spec.meta } : {}),
  };

  return {
    spec,
    entityType: spec.type,
    entityId,
    label,
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    ...(subtitle !== undefined ? { subtitle } : {}),
    available,
    relation,
  };
}

/**
 * Resolves the canonical declarative `EntityRelationBinding` for a column,
 * transparently normalizing `entityRef`, `entityType`, and legacy `entityLinkKind` overrides.
 */
export function resolveColumnEntityRelation(
  col: Pick<
    TableColumnSchema,
    "id" | "entityType" | "entityRef" | "entityRelation" | "entityLinkKind" | "entityLinkKeyField"
  >,
): EntityRelationBinding | undefined {
  if (col.entityRelation && col.entityRelation.entityType.trim()) {
    return col.entityRelation;
  }
  const refSpec = resolveColumnEntityRef(col);
  if (refSpec) {
    return {
      entityType: refSpec.type,
      keyField: refSpec.idField ?? col.id,
      displayField: refSpec.labelField ?? col.id,
      ...(refSpec.targetTableId ? { targetTableId: refSpec.targetTableId } : {}),
      ...(refSpec.availabilityField ? { availabilityField: refSpec.availabilityField } : {}),
      ...(refSpec.meta ? { meta: refSpec.meta } : {}),
    };
  }
  return undefined;
}

/**
 * Extracts target entity key, display value, and row-level availability for a schema column.
 */
export function extractRowEntityRelation(
  row: Readonly<Record<string, unknown>>,
  col: Pick<
    TableColumnSchema,
    "id" | "entityType" | "entityRef" | "entityRelation" | "entityLinkKind" | "entityLinkKeyField"
  >,
): ExtractedRowEntityRelation | null {
  const relation = resolveColumnEntityRelation(col);
  if (!relation) return null;
  const keyField = relation.keyField ?? col.id;
  const displayField = relation.displayField ?? col.id;
  const rawKey = row[keyField];
  const entityId =
    rawKey === null || rawKey === undefined ? "" : String(rawKey).trim();
  const displayValue = row[displayField];
  const available =
    relation.availabilityField && row[relation.availabilityField] === false
      ? false
      : true;
  return {
    relation,
    entityType: relation.entityType,
    entityId,
    displayValue,
    available,
  };
}
