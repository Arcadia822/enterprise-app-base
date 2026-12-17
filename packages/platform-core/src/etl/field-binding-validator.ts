import type {
  BindingValidationReport,
  BindingViolation,
  BindingWarning,
  BitableFieldType,
  EtlFieldBindingRecord,
  FieldBindingContract,
  LiveBitableFieldMeta,
  SchemaValidationSummary,
} from '@local-bi/contracts';
import { ERROR_CODES, SUPPORTED_BITABLE_FIELD_TYPES } from '@local-bi/contracts';

const SUPPORTED_FIELD_TYPE_SET: ReadonlySet<number> = new Set(SUPPORTED_BITABLE_FIELD_TYPES);

export interface ValidateFieldBindingsOptions {
  readonly requireLiveType?: boolean;
}

export interface FieldTypeCompatibilityResult {
  readonly compatible: boolean;
  readonly isDrift: boolean;
}

export class SchemaContractError extends Error {
  readonly code = ERROR_CODES.SCHEMA_CONTRACT_ERROR;
  readonly violations: readonly BindingViolation[];

  constructor(message: string, violations: readonly BindingViolation[] = []) {
    super(message);
    this.name = 'SchemaContractError';
    this.violations = violations;
  }
}

export function isSupportedBitableFieldType(value: unknown): value is BitableFieldType {
  return typeof value === 'number' && Number.isInteger(value) && SUPPORTED_FIELD_TYPE_SET.has(value);
}

export function isFieldTypeCompatible(
  contract: FieldBindingContract,
  liveType: number,
): FieldTypeCompatibilityResult {
  if (!isSupportedBitableFieldType(liveType) || !isSupportedBitableFieldType(contract.fieldType)) {
    return { compatible: false, isDrift: false };
  }
  if (liveType === contract.fieldType) {
    return { compatible: true, isDrift: false };
  }
  if (contract.compatibleFieldTypes?.includes(liveType)) {
    return { compatible: true, isDrift: true };
  }
  return { compatible: false, isDrift: false };
}

function makeConfigViolation(
  tableId: string,
  fieldId: string,
  canonicalColumn: string,
  detail: string,
): BindingViolation {
  return {
    code: 'invalid_registry_config',
    tableId,
    fieldId,
    canonicalColumn,
    detail,
  };
}

export function validateBindingDefinitions(
  bindings: readonly FieldBindingContract[],
): readonly BindingViolation[] {
  if (!Array.isArray(bindings) || bindings.length === 0) {
    return [makeConfigViolation('', '', '', 'Field binding registry cannot be empty')];
  }

  const violations: BindingViolation[] = [];
  const seenFieldKeys = new Set<string>();
  const seenColumnKeys = new Set<string>();
  const slugToTableId = new Map<string, string>();
  const tableIdToSlug = new Map<string, string>();

  for (const binding of bindings) {
    const tableId = typeof binding.tableId === 'string' ? binding.tableId.trim() : '';
    const fieldId = typeof binding.fieldId === 'string' ? binding.fieldId.trim() : '';
    const fieldName = typeof binding.fieldName === 'string' ? binding.fieldName.trim() : '';
    const canonicalColumn =
      typeof binding.canonicalColumn === 'string' ? binding.canonicalColumn.trim() : '';
    const tableSlug = typeof binding.tableSlug === 'string' ? binding.tableSlug.trim() : '';

    if (!tableId) {
      violations.push(
        makeConfigViolation('', fieldId, canonicalColumn, 'Binding tableId must be non-empty'),
      );
    }
    if (!fieldId) {
      violations.push(
        makeConfigViolation(tableId, '', canonicalColumn, 'Binding fieldId must be non-empty'),
      );
    }
    if (!fieldName) {
      violations.push(
        makeConfigViolation(
          tableId,
          fieldId,
          canonicalColumn,
          `Binding fieldName must be non-empty for fieldId=${fieldId || '<empty>'}`,
        ),
      );
    }
    if (!canonicalColumn) {
      violations.push(
        makeConfigViolation(
          tableId,
          fieldId,
          '',
          `Binding canonicalColumn must be non-empty for fieldId=${fieldId || '<empty>'}`,
        ),
      );
    }
    if (!isSupportedBitableFieldType(binding.fieldType)) {
      violations.push(
        makeConfigViolation(
          tableId,
          fieldId,
          canonicalColumn,
          `Unsupported Bitable fieldType=${String(binding.fieldType)} for fieldId=${fieldId}`,
        ),
      );
    }
    if (binding.compatibleFieldTypes !== undefined) {
      if (!Array.isArray(binding.compatibleFieldTypes)) {
        violations.push(
          makeConfigViolation(
            tableId,
            fieldId,
            canonicalColumn,
            `compatibleFieldTypes must be an array for fieldId=${fieldId}`,
          ),
        );
      } else {
        for (const compatType of binding.compatibleFieldTypes) {
          if (!isSupportedBitableFieldType(compatType)) {
            violations.push(
              makeConfigViolation(
                tableId,
                fieldId,
                canonicalColumn,
                `Unsupported compatibleFieldType=${String(compatType)} for fieldId=${fieldId}`,
              ),
            );
          }
        }
      }
    }
    if (binding.etlContract !== 'CRITICAL' && binding.etlContract !== 'OPTIONAL') {
      violations.push(
        makeConfigViolation(
          tableId,
          fieldId,
          canonicalColumn,
          `Invalid etlContract=${String(binding.etlContract)} for fieldId=${fieldId}`,
        ),
      );
    }

    if (tableId && fieldId) {
      const fieldKey = `${tableId}\u0000${fieldId}`;
      if (seenFieldKeys.has(fieldKey)) {
        violations.push(
          makeConfigViolation(
            tableId,
            fieldId,
            canonicalColumn,
            `Duplicate (tableId, fieldId) binding: (${tableId}, ${fieldId})`,
          ),
        );
      } else {
        seenFieldKeys.add(fieldKey);
      }
    }

    if (tableId && canonicalColumn) {
      const columnKey = `${tableId}\u0000${canonicalColumn}`;
      if (seenColumnKeys.has(columnKey)) {
        violations.push(
          makeConfigViolation(
            tableId,
            fieldId,
            canonicalColumn,
            `Duplicate (tableId, canonicalColumn) binding: (${tableId}, ${canonicalColumn})`,
          ),
        );
      } else {
        seenColumnKeys.add(columnKey);
      }
    }

    if (tableId && tableSlug) {
      const prevTableId = slugToTableId.get(tableSlug);
      if (prevTableId !== undefined && prevTableId !== tableId) {
        violations.push(
          makeConfigViolation(
            tableId,
            fieldId,
            canonicalColumn,
            `Conflicting tableSlug "${tableSlug}" mapped to both "${prevTableId}" and "${tableId}"`,
          ),
        );
      } else {
        slugToTableId.set(tableSlug, tableId);
      }

      const prevSlug = tableIdToSlug.get(tableId);
      if (prevSlug !== undefined && prevSlug !== tableSlug) {
        violations.push(
          makeConfigViolation(
            tableId,
            fieldId,
            canonicalColumn,
            `Conflicting tableId "${tableId}" mapped to both "${prevSlug}" and "${tableSlug}"`,
          ),
        );
      } else {
        tableIdToSlug.set(tableId, tableSlug);
      }
    }
  }

  return violations;
}

function validateTableAgainstMetadata(
  tableId: string,
  tableBindings: readonly FieldBindingContract[],
  liveFields: readonly LiveBitableFieldMeta[],
  options?: ValidateFieldBindingsOptions,
): BindingValidationReport {
  const requireLiveType = options?.requireLiveType === true;
  const warnings: BindingWarning[] = [];
  const violations: BindingViolation[] = [];
  const resolvedColumns: Record<string, string> = {};
  const liveFieldNames: Record<string, string> = {};
  const liveFieldTypes: Record<string, number> = {};
  const projectedAliases: Record<string, string> = {};

  const byId = new Map<string, LiveBitableFieldMeta>();
  for (const lf of liveFields) {
    const fid = String(lf.field_id ?? lf.id ?? '').trim();
    if (!fid) {
      continue;
    }
    if (byId.has(fid)) {
      violations.push({
        code: 'invalid_registry_config',
        tableId,
        fieldId: fid,
        canonicalColumn: '',
        detail: `Duplicate field_id=${fid} in live metadata for ${tableId}`,
      });
      continue;
    }
    byId.set(fid, lf);
  }

  for (const contract of tableBindings) {
    const live = byId.get(contract.fieldId);
    if (!live) {
      if (contract.etlContract === 'CRITICAL') {
        violations.push({
          code: 'critical_field_missing',
          tableId,
          fieldId: contract.fieldId,
          canonicalColumn: contract.canonicalColumn,
          detail: `Missing CRITICAL field_id=${contract.fieldId} (${contract.canonicalColumn}) in ${tableId}`,
        });
      } else {
        warnings.push({
          code: 'optional_field_missing',
          tableId,
          fieldId: contract.fieldId,
          canonicalColumn: contract.canonicalColumn,
          detail: `Missing OPTIONAL field_id=${contract.fieldId} (${contract.canonicalColumn}) in ${tableId}`,
        });
      }
      continue;
    }

    const liveName = String(live.field_name ?? live.name ?? '').trim();
    if (liveName) {
      liveFieldNames[contract.fieldId] = liveName;
    }

    const rawType = live.type ?? live.field_type;
    if (rawType === undefined || rawType === null) {
      if (requireLiveType && contract.etlContract === 'CRITICAL') {
        violations.push({
          code: 'critical_field_type_missing',
          tableId,
          fieldId: contract.fieldId,
          canonicalColumn: contract.canonicalColumn,
          detail: `Missing live field type for CRITICAL field_id=${contract.fieldId} (${contract.canonicalColumn}) in ${tableId}`,
        });
        continue;
      }
      warnings.push({
        code: 'field_type_missing_in_metadata',
        tableId,
        fieldId: contract.fieldId,
        canonicalColumn: contract.canonicalColumn,
        detail: `Live metadata omitted field type for field_id=${contract.fieldId} (${contract.canonicalColumn}) in ${tableId}`,
      });
      liveFieldTypes[contract.fieldId] = contract.fieldType;
    } else {
      const { compatible, isDrift } = isFieldTypeCompatible(contract, rawType);
      if (!compatible) {
        if (contract.etlContract === 'CRITICAL') {
          violations.push({
            code: 'critical_field_type_mismatch',
            tableId,
            fieldId: contract.fieldId,
            canonicalColumn: contract.canonicalColumn,
            detail: `Incompatible type ${String(rawType)} for CRITICAL field_id=${contract.fieldId} (${contract.canonicalColumn}); expected ${contract.fieldType}`,
          });
        } else {
          warnings.push({
            code: 'optional_field_type_drift',
            tableId,
            fieldId: contract.fieldId,
            canonicalColumn: contract.canonicalColumn,
            detail: `Incompatible type ${String(rawType)} for OPTIONAL field_id=${contract.fieldId} (${contract.canonicalColumn}); expected ${contract.fieldType}`,
          });
        }
        continue;
      }

      liveFieldTypes[contract.fieldId] = rawType;
      if (isDrift) {
        warnings.push({
          code: 'field_type_compatible_drift',
          tableId,
          fieldId: contract.fieldId,
          canonicalColumn: contract.canonicalColumn,
          detail: `Compatible type drift ${contract.fieldType}->${rawType} for field_id=${contract.fieldId} (${contract.canonicalColumn})`,
        });
      }
    }

    if (liveName && liveName !== contract.fieldName) {
      warnings.push({
        code: 'field_name_changed',
        tableId,
        fieldId: contract.fieldId,
        canonicalColumn: contract.canonicalColumn,
        detail: `Field renamed on ${contract.fieldId}: ${contract.fieldName} -> ${liveName}`,
      });
      projectedAliases[liveName] = contract.fieldName;
    }

    resolvedColumns[contract.fieldId] = contract.canonicalColumn;
  }

  return {
    tableId,
    passed: violations.length === 0,
    warnings,
    violations,
    resolvedColumns,
    liveFieldNames,
    liveFieldTypes,
    projectedAliases,
  };
}

function groupBindingsByTable(
  bindings: readonly FieldBindingContract[],
): Map<string, FieldBindingContract[]> {
  const byTable = new Map<string, FieldBindingContract[]>();
  for (const contract of bindings) {
    const existing = byTable.get(contract.tableId);
    if (existing) {
      existing.push(contract);
    } else {
      byTable.set(contract.tableId, [contract]);
    }
  }
  return byTable;
}

function validateGroupedTables(
  byTable: ReadonlyMap<string, readonly FieldBindingContract[]>,
  totalBindings: number,
  liveFieldsByTable: Readonly<Record<string, readonly LiveBitableFieldMeta[]>>,
  options?: ValidateFieldBindingsOptions,
): SchemaValidationSummary {
  const tableReports: Record<string, BindingValidationReport> = {};
  const warnings: BindingWarning[] = [];
  const violations: BindingViolation[] = [];

  for (const [tableId, tableBindings] of byTable.entries()) {
    const hasTable = Object.prototype.hasOwnProperty.call(liveFieldsByTable, tableId);
    const liveFields = hasTable ? liveFieldsByTable[tableId] : undefined;
    if (!Array.isArray(liveFields)) {
      const missingViolation: BindingViolation = {
        code: 'table_metadata_missing',
        tableId,
        fieldId: '',
        canonicalColumn: '',
        detail: `Missing live field metadata for bound table ${tableId}`,
      };
      violations.push(missingViolation);
      tableReports[tableId] = {
        tableId,
        passed: false,
        warnings: [],
        violations: [missingViolation],
        resolvedColumns: {},
        liveFieldNames: {},
        liveFieldTypes: {},
        projectedAliases: {},
      };
      continue;
    }

    const report = validateTableAgainstMetadata(tableId, tableBindings, liveFields, options);
    tableReports[tableId] = report;
    warnings.push(...report.warnings);
    violations.push(...report.violations);
  }

  return {
    passed: violations.length === 0,
    tableReports,
    warnings,
    violations,
    checkedTables: byTable.size,
    checkedBindings: totalBindings,
  };
}

export function validateFieldBindings(
  bindings: readonly FieldBindingContract[],
  liveFieldsByTable: Readonly<Record<string, readonly LiveBitableFieldMeta[]>>,
  options?: ValidateFieldBindingsOptions,
): SchemaValidationSummary {
  const defViolations = validateBindingDefinitions(bindings);
  if (defViolations.length > 0) {
    return {
      passed: false,
      tableReports: {},
      warnings: [],
      violations: defViolations,
      checkedTables: 0,
      checkedBindings: bindings.length,
    };
  }

  return validateGroupedTables(
    groupBindingsByTable(bindings),
    bindings.length,
    liveFieldsByTable,
    options,
  );
}

export class FieldBindingRegistry {
  private readonly bindings: readonly FieldBindingContract[];
  private readonly byTable: ReadonlyMap<string, readonly FieldBindingContract[]>;
  private readonly slugToTableId: ReadonlyMap<string, string>;

  constructor(bindings: readonly FieldBindingContract[]) {
    const violations = validateBindingDefinitions(bindings);
    if (violations.length > 0) {
      throw new SchemaContractError(violations[0].detail, violations);
    }
    this.bindings = [...bindings];
    this.byTable = groupBindingsByTable(this.bindings);
    const slugs = new Map<string, string>();
    for (const binding of this.bindings) {
      const slug = binding.tableSlug?.trim();
      if (slug) {
        slugs.set(slug, binding.tableId);
      }
    }
    this.slugToTableId = slugs;
  }

  getBindings(): readonly FieldBindingContract[] {
    return this.bindings;
  }

  getBindingsForTable(tableId: string): readonly FieldBindingContract[] {
    return this.byTable.get(tableId) ?? [];
  }

  getTableIdBySlug(tableSlug: string): string | undefined {
    return this.slugToTableId.get(tableSlug);
  }

  validateTableFields(
    tableId: string,
    liveFields: readonly LiveBitableFieldMeta[],
    options?: ValidateFieldBindingsOptions,
  ): BindingValidationReport {
    const tableBindings = this.byTable.get(tableId);
    if (!tableBindings) {
      throw new SchemaContractError(`Unregistered tableId: ${tableId}`, [
        {
          code: 'table_metadata_missing',
          tableId,
          fieldId: '',
          canonicalColumn: '',
          detail: `Unregistered tableId: ${tableId}`,
        },
      ]);
    }
    return validateTableAgainstMetadata(tableId, tableBindings, liveFields, options);
  }

  validateAllTables(
    liveFieldsByTable: Readonly<Record<string, readonly LiveBitableFieldMeta[]>>,
    options?: ValidateFieldBindingsOptions,
  ): SchemaValidationSummary {
    return validateGroupedTables(
      this.byTable,
      this.bindings.length,
      liveFieldsByTable,
      options,
    );
  }
}

export function fromControlPlaneFieldBindings(
  records: readonly EtlFieldBindingRecord[],
): readonly FieldBindingContract[] {
  return records.map((record) => {
    const appToken = typeof record.sourceAppToken === 'string' ? record.sourceAppToken.trim() : '';
    const displayName = typeof record.displayName === 'string' ? record.displayName.trim() : '';
    const fieldKey = typeof record.fieldKey === 'string' ? record.fieldKey.trim() : '';
    return {
      tableId: record.sourceTableId,
      ...(appToken ? { appToken } : {}),
      fieldId: record.fieldId,
      fieldName: displayName || fieldKey,
      fieldType: record.fieldType as BitableFieldType,
      etlContract: record.etlContract,
      canonicalColumn: record.canonicalColumn,
    };
  });
}
