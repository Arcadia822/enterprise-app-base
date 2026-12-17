import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  ERROR_CODES,
  SUPPORTED_BITABLE_FIELD_TYPES,
  type BitableFieldType,
  type EtlFieldBindingRecord,
  type FieldBindingContract,
  type LiveBitableFieldMeta,
} from '@local-bi/contracts';
import {
  FieldBindingRegistry,
  FileReleasePointerStore,
  InMemoryControlPlaneStore,
  SchemaContractError,
  fromControlPlaneFieldBindings,
  isFieldTypeCompatible,
  isSupportedBitableFieldType,
  validateBindingDefinitions,
  validateFieldBindings,
  type ReleaseManifestRecord,
} from '../src/index.ts';

function makeContract(overrides: Partial<FieldBindingContract> = {}): FieldBindingContract {
  return {
    tableId: 'tbl_ledger_01',
    tableSlug: 'ledger_entries',
    appToken: 'app_sample_01',
    fieldId: 'fld_source_key',
    fieldName: 'SourceID',
    fieldType: 1,
    etlContract: 'CRITICAL',
    canonicalColumn: 'source_key',
    ...overrides,
  };
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('@local-bi/platform-core field-binding-validator', () => {
  test('validateBindingDefinitions and FieldBindingRegistry fail closed on invalid definitions', () => {
    const emptyViolations = validateBindingDefinitions([]);
    assert.equal(emptyViolations.length, 1);
    assert.equal(emptyViolations[0]?.code, 'invalid_registry_config');
    assert.throws(() => new FieldBindingRegistry([]), (err: unknown) => {
      assert.ok(err instanceof SchemaContractError);
      assert.equal(err.code, ERROR_CODES.SCHEMA_CONTRACT_ERROR);
      return true;
    });

    const dupFieldViolations = validateBindingDefinitions([
      makeContract({ fieldId: 'fld_a', canonicalColumn: 'col_a' }),
      makeContract({ fieldId: 'fld_a', canonicalColumn: 'col_b' }),
    ]);
    assert.ok(dupFieldViolations.some((v) => v.code === 'invalid_registry_config' && v.detail.includes('Duplicate (tableId, fieldId)')));

    const dupColViolations = validateBindingDefinitions([
      makeContract({ fieldId: 'fld_a', canonicalColumn: 'col_same' }),
      makeContract({ fieldId: 'fld_b', fieldName: 'Other', canonicalColumn: 'col_same' }),
    ]);
    assert.ok(dupColViolations.some((v) => v.code === 'invalid_registry_config' && v.detail.includes('Duplicate (tableId, canonicalColumn)')));

    const slugConflictViolations = validateBindingDefinitions([
      makeContract({ tableId: 'tbl_1', tableSlug: 'shared_slug', fieldId: 'fld_1', canonicalColumn: 'col_1' }),
      makeContract({ tableId: 'tbl_2', tableSlug: 'shared_slug', fieldId: 'fld_2', canonicalColumn: 'col_2' }),
    ]);
    assert.ok(slugConflictViolations.some((v) => v.code === 'invalid_registry_config' && v.detail.includes('Conflicting tableSlug')));

    const tableSlugMismatchViolations = validateBindingDefinitions([
      makeContract({ tableId: 'tbl_1', tableSlug: 'slug_a', fieldId: 'fld_1', canonicalColumn: 'col_1' }),
      makeContract({ tableId: 'tbl_1', tableSlug: 'slug_b', fieldId: 'fld_2', canonicalColumn: 'col_2' }),
    ]);
    assert.ok(tableSlugMismatchViolations.some((v) => v.code === 'invalid_registry_config' && v.detail.includes('Conflicting tableId')));

    const emptyFieldViolations = validateBindingDefinitions([
      makeContract({ tableId: '  ', fieldId: '', fieldName: ' ', canonicalColumn: '' }),
    ]);
    assert.equal(emptyFieldViolations.length, 4);
    assert.ok(emptyFieldViolations.every((v) => v.code === 'invalid_registry_config'));

    const unsupportedTypeContract = {
      ...makeContract(),
      fieldType: 99 as BitableFieldType,
      compatibleFieldTypes: [true as unknown as BitableFieldType],
      etlContract: 'REQUIRED' as unknown as 'CRITICAL',
    };
    const badTypeSummary = validateFieldBindings([unsupportedTypeContract], {
      tbl_ledger_01: [{ field_id: 'fld_source_key', field_name: 'SourceID', type: 1 }],
    });
    assert.equal(badTypeSummary.passed, false);
    assert.equal(badTypeSummary.checkedTables, 0);
    assert.ok(badTypeSummary.violations.some((v) => v.detail.includes('Unsupported Bitable fieldType')));
    assert.ok(badTypeSummary.violations.some((v) => v.detail.includes('Unsupported compatibleFieldType')));
    assert.ok(badTypeSummary.violations.some((v) => v.detail.includes('Invalid etlContract')));

    assert.equal(isSupportedBitableFieldType(1), true);
    assert.equal(isSupportedBitableFieldType(20), true);
    assert.equal(isSupportedBitableFieldType(true), false);
    assert.equal(isSupportedBitableFieldType(1.5), false);
    assert.equal(isSupportedBitableFieldType(Number.NaN), false);
    assert.equal(isSupportedBitableFieldType(99), false);
  });

  test('exhaustive 11 x 11 field_type compatibility matrix fails closed off-diagonal unless opted in', () => {
    assert.equal(SUPPORTED_BITABLE_FIELD_TYPES.length, 11);

    for (const expectedType of SUPPORTED_BITABLE_FIELD_TYPES) {
      for (const liveType of SUPPORTED_BITABLE_FIELD_TYPES) {
        const strictContract = makeContract({
          fieldId: 'fld_matrix',
          fieldName: 'MetricField',
          fieldType: expectedType,
          etlContract: 'CRITICAL',
          canonicalColumn: 'metric_col',
        });

        const compatCheck = isFieldTypeCompatible(strictContract, liveType);
        const strictSummary = validateFieldBindings([strictContract], {
          tbl_ledger_01: [{ field_id: 'fld_matrix', field_name: 'MetricField', type: liveType }],
        });

        if (expectedType === liveType) {
          assert.deepEqual(compatCheck, { compatible: true, isDrift: false });
          assert.equal(strictSummary.passed, true);
          assert.equal(strictSummary.warnings.length, 0);
          assert.equal(strictSummary.violations.length, 0);
          assert.equal(strictSummary.tableReports.tbl_ledger_01?.resolvedColumns.fld_matrix, 'metric_col');
        } else {
          assert.deepEqual(compatCheck, { compatible: false, isDrift: false });
          assert.equal(strictSummary.passed, false);
          assert.equal(strictSummary.violations.length, 1);
          assert.equal(strictSummary.violations[0]?.code, 'critical_field_type_mismatch');

          const optInContract = makeContract({
            fieldId: 'fld_matrix',
            fieldName: 'MetricField',
            fieldType: expectedType,
            etlContract: 'CRITICAL',
            canonicalColumn: 'metric_col',
            compatibleFieldTypes: [liveType],
          });
          const optInCheck = isFieldTypeCompatible(optInContract, liveType);
          const optInSummary = validateFieldBindings([optInContract], {
            tbl_ledger_01: [{ field_id: 'fld_matrix', field_name: 'MetricField', type: liveType }],
          });
          assert.deepEqual(optInCheck, { compatible: true, isDrift: true });
          assert.equal(optInSummary.passed, true);
          assert.equal(optInSummary.violations.length, 0);
          assert.equal(optInSummary.warnings.length, 1);
          assert.equal(optInSummary.warnings[0]?.code, 'field_type_compatible_drift');
          assert.equal(optInSummary.tableReports.tbl_ledger_01?.liveFieldTypes.fld_matrix, liveType);
          assert.equal(optInSummary.tableReports.tbl_ledger_01?.resolvedColumns.fld_matrix, 'metric_col');
        }
      }
    }
  });

  test('fixed-seed property check verifies rename resilience vs CRITICAL failure invariants across 120 trials', () => {
    const rng = createMulberry32(20261210);
    const totalTrials = 120;

    for (let trial = 0; trial < totalTrials; trial += 1) {
      const tableCount = 1 + Math.floor(rng() * 3);
      const contracts: FieldBindingContract[] = [];
      const liveFieldsByTable: Record<string, LiveBitableFieldMeta[]> = {};
      const expectedViolations: Array<{ tableId: string; fieldId: string; code: string }> = [];
      const expectedAliases: Record<string, Record<string, string>> = {};
      const expectedResolved: Record<string, Record<string, string>> = {};

      for (let t = 0; t < tableCount; t += 1) {
        const tableId = `tbl_prop_${t}`;
        const liveList: LiveBitableFieldMeta[] = [];
        liveFieldsByTable[tableId] = liveList;
        expectedAliases[tableId] = {};
        expectedResolved[tableId] = {};

        const fieldCount = 3 + Math.floor(rng() * 4);
        for (let f = 0; f < fieldCount; f += 1) {
          const fieldId = `fld_${t}_${f}`;
          const fieldName = `Field_${t}_${f}`;
          const canonicalColumn = `col_${t}_${f}`;
          const fieldType =
            SUPPORTED_BITABLE_FIELD_TYPES[
              Math.floor(rng() * SUPPORTED_BITABLE_FIELD_TYPES.length)
            ]!;
          const etlContract = f === 0 || rng() < 0.6 ? 'CRITICAL' : 'OPTIONAL';

          contracts.push({
            tableId,
            tableSlug: `slug_${t}`,
            fieldId,
            fieldName,
            fieldType,
            etlContract,
            canonicalColumn,
          });

          const roll = rng();
          const shouldDrop = roll < 0.14;
          const shouldTypeDrift = !shouldDrop && roll >= 0.14 && roll < 0.28;
          const shouldRename = !shouldDrop && rng() < 0.55;

          if (shouldDrop) {
            if (etlContract === 'CRITICAL') {
              expectedViolations.push({
                tableId,
                fieldId,
                code: 'critical_field_missing',
              });
            }
            continue;
          }

          let liveType = fieldType;
          if (shouldTypeDrift) {
            const alternatives = SUPPORTED_BITABLE_FIELD_TYPES.filter((x) => x !== fieldType);
            liveType = alternatives[Math.floor(rng() * alternatives.length)]!;
          }

          const liveName = shouldRename ? `${fieldName}_Renamed_${trial}` : fieldName;
          liveList.push({
            field_id: fieldId,
            field_name: liveName,
            type: liveType,
          });

          if (shouldTypeDrift) {
            if (etlContract === 'CRITICAL') {
              expectedViolations.push({
                tableId,
                fieldId,
                code: 'critical_field_type_mismatch',
              });
            }
            continue;
          }

          expectedResolved[tableId]![fieldId] = canonicalColumn;
          if (shouldRename) {
            expectedAliases[tableId]![liveName] = fieldName;
          }
        }
      }

      const summary = validateFieldBindings(contracts, liveFieldsByTable, {
        requireLiveType: true,
      });

      assert.equal(summary.passed, expectedViolations.length === 0);
      assert.equal(summary.checkedTables, tableCount);
      assert.equal(summary.checkedBindings, contracts.length);
      assert.deepEqual(
        summary.violations.map((v) => ({ tableId: v.tableId, fieldId: v.fieldId, code: v.code })),
        expectedViolations,
      );

      for (let t = 0; t < tableCount; t += 1) {
        const tableId = `tbl_prop_${t}`;
        const report = summary.tableReports[tableId];
        assert.ok(report);
        assert.deepEqual(report.projectedAliases, expectedAliases[tableId]);
        assert.deepEqual(report.resolvedColumns, expectedResolved[tableId]);
      }
    }
  });

  test('handles missing table metadata, requireLiveType strictness, and optional type drift omission', () => {
    const contracts: FieldBindingContract[] = [
      makeContract({
        fieldId: 'fld_amount',
        fieldName: 'Amount',
        fieldType: 2,
        etlContract: 'CRITICAL',
        canonicalColumn: 'amount_val',
      }),
      makeContract({
        fieldId: 'fld_note',
        fieldName: 'Notes',
        fieldType: 1,
        etlContract: 'OPTIONAL',
        canonicalColumn: 'note_text',
      }),
      makeContract({
        tableId: 'tbl_secondary',
        tableSlug: 'secondary_table',
        fieldId: 'fld_sec_id',
        fieldName: 'RowID',
        fieldType: 1,
        etlContract: 'CRITICAL',
        canonicalColumn: 'row_id',
      }),
    ];

    const missingTableSummary = validateFieldBindings(contracts, {
      tbl_ledger_01: [
        { id: 'fld_amount', name: 'Amount_V2', type: 2 },
        { id: 'fld_note', name: 'Notes', type: 7 },
      ],
    });
    assert.equal(missingTableSummary.passed, false);
    assert.ok(
      missingTableSummary.violations.some(
        (v) => v.code === 'table_metadata_missing' && v.tableId === 'tbl_secondary',
      ),
    );
    const primaryReport = missingTableSummary.tableReports.tbl_ledger_01;
    assert.ok(primaryReport);
    assert.equal(primaryReport.passed, true);
    assert.deepEqual(primaryReport.projectedAliases, { Amount_V2: 'Amount' });
    assert.deepEqual(primaryReport.resolvedColumns, { fld_amount: 'amount_val' });
    assert.equal(Object.hasOwn(primaryReport.resolvedColumns, 'fld_note'), false);
    assert.ok(primaryReport.warnings.some((w) => w.code === 'optional_field_type_drift' && w.fieldId === 'fld_note'));
    assert.ok(primaryReport.warnings.some((w) => w.code === 'field_name_changed' && w.fieldId === 'fld_amount'));

    const omittedTypeBindings = contracts.slice(0, 2);
    const liveWithoutTypes: Record<string, readonly LiveBitableFieldMeta[]> = {
      tbl_ledger_01: [
        { field_id: 'fld_amount', field_name: 'Amount' },
        { field_id: 'fld_note', field_name: 'Notes' },
      ],
    };

    const permissiveSummary = validateFieldBindings(omittedTypeBindings, liveWithoutTypes, {
      requireLiveType: false,
    });
    assert.equal(permissiveSummary.passed, true);
    assert.equal(permissiveSummary.warnings.filter((w) => w.code === 'field_type_missing_in_metadata').length, 2);
    assert.deepEqual(permissiveSummary.tableReports.tbl_ledger_01?.liveFieldTypes, {
      fld_amount: 2,
      fld_note: 1,
    });

    const strictSummary = validateFieldBindings(omittedTypeBindings, liveWithoutTypes, {
      requireLiveType: true,
    });
    assert.equal(strictSummary.passed, false);
    assert.deepEqual(
      strictSummary.violations.map((v) => ({ code: v.code, fieldId: v.fieldId })),
      [{ code: 'critical_field_type_missing', fieldId: 'fld_amount' }],
    );
    assert.deepEqual(strictSummary.tableReports.tbl_ledger_01?.resolvedColumns, {
      fld_note: 'note_text',
    });
  });

  test('fromControlPlaneFieldBindings integrates with InMemoryControlPlaneStore and FieldBindingRegistry', async () => {
    const store = new InMemoryControlPlaneStore();
    const records: EtlFieldBindingRecord[] = [
      {
        domainId: 'sample-domain',
        sourceAppToken: 'app_ctrl_01',
        sourceTableId: 'tbl_ctrl_01',
        fieldId: 'fld_ctrl_key',
        fieldKey: 'source_key',
        canonicalColumn: 'source_key',
        fieldType: 1,
        etlContract: 'CRITICAL',
        displayName: 'SourceID',
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
      {
        domainId: 'sample-domain',
        sourceAppToken: 'app_ctrl_01',
        sourceTableId: 'tbl_ctrl_01',
        fieldId: 'fld_ctrl_amt',
        fieldKey: 'gross_amount',
        canonicalColumn: 'gross_amount',
        fieldType: 2,
        etlContract: 'CRITICAL',
        displayName: 'Gross Amount',
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
      {
        domainId: 'other-domain',
        sourceAppToken: 'app_other_01',
        sourceTableId: 'tbl_other_01',
        fieldId: 'fld_other_01',
        fieldKey: 'other_col',
        canonicalColumn: 'other_col',
        fieldType: 1,
        etlContract: 'CRITICAL',
        displayName: 'Other Col',
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
    ];

    for (const rec of records) {
      await store.upsertFieldBinding(rec);
    }

    const domainRecords = await store.listFieldBindings('sample-domain');
    assert.equal(domainRecords.length, 2);

    const adapted = fromControlPlaneFieldBindings(domainRecords);
    const registry = new FieldBindingRegistry(adapted);
    const passSummary = registry.validateAllTables(
      {
        tbl_ctrl_01: [
          { field_id: 'fld_ctrl_key', field_name: 'SourceID', field_type: 1 },
          { field_id: 'fld_ctrl_amt', field_name: 'Gross Amount (Tax Incl)', field_type: 2 },
        ],
      },
      { requireLiveType: true },
    );

    assert.equal(passSummary.passed, true);
    assert.equal(passSummary.checkedTables, 1);
    assert.equal(passSummary.checkedBindings, 2);
    assert.deepEqual(passSummary.tableReports.tbl_ctrl_01?.projectedAliases, {
      'Gross Amount (Tax Incl)': 'Gross Amount',
    });
    assert.deepEqual(passSummary.tableReports.tbl_ctrl_01?.resolvedColumns, {
      fld_ctrl_key: 'source_key',
      fld_ctrl_amt: 'gross_amount',
    });

    const failSummary = validateFieldBindings(
      adapted,
      {
        tbl_ctrl_01: [{ field_id: 'fld_ctrl_key', field_name: 'SourceID', field_type: 1 }],
      },
      { requireLiveType: true },
    );
    assert.equal(failSummary.passed, false);
    assert.equal(failSummary.violations[0]?.code, 'critical_field_missing');
    assert.equal(failSummary.violations[0]?.fieldId, 'fld_ctrl_amt');
  });

  test('FileReleasePointerStore reads ReleaseManifestRecord with optional isSynthetic and sourceMode', () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'release-manifest-provenance-'));
    try {
      const domainDir = join(lakeRoot, 'sample-domain');
      const vDir = join(domainDir, 'lake', 'v=2026-12-10-01');
      mkdirSync(vDir, { recursive: true });
      writeFileSync(
        join(domainDir, 'current-pointer.json'),
        JSON.stringify({
          domainId: 'sample-domain',
          activeVersion: '2026-12-10-01',
          previousVersion: null,
          switchedAt: '2026-12-10T10:00:00Z',
          manifestPath: 'lake/v=2026-12-10-01/release-manifest.json',
        }),
      );
      const manifestPayload: ReleaseManifestRecord = {
        domainId: 'sample-domain',
        dataVersion: '2026-12-10-01',
        generatedAt: '2026-12-10T10:00:00Z',
        isSynthetic: false,
        sourceMode: 'feishu-bitable',
        artifacts: [],
      };
      writeFileSync(join(vDir, 'release-manifest.json'), JSON.stringify(manifestPayload));

      const store = new FileReleasePointerStore(lakeRoot);
      const loaded = store.readActiveManifest('sample-domain');
      assert.ok(loaded);
      assert.equal(loaded.isSynthetic, false);
      assert.equal(loaded.sourceMode, 'feishu-bitable');
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('CR parity: unregistered tableId throws SchemaContractError, duplicate live field_id fails closed, and liveName trims whitespace', () => {
    const registry = new FieldBindingRegistry([
      {
        tableId: 'tbl_parity',
        tableSlug: 'orders',
        fieldId: 'fld_k',
        fieldName: 'SourceID',
        fieldType: 1,
        etlContract: 'CRITICAL',
        canonicalColumn: 'source_key',
      },
      {
        tableId: 'tbl_parity',
        tableSlug: 'orders',
        fieldId: 'fld_amt',
        fieldName: 'Amount',
        fieldType: 2,
        etlContract: 'CRITICAL',
        canonicalColumn: 'amount',
      },
    ]);

    assert.throws(
      () => registry.validateTableFields('tbl_unknown', []),
      SchemaContractError,
    );

    const dupReport = registry.validateTableFields(
      'tbl_parity',
      [
        { field_id: 'fld_k', field_name: 'SourceID', type: 1 },
        { field_id: 'fld_amt', field_name: 'Amount', type: 2 },
        { field_id: 'fld_amt', field_name: 'AmountDup', type: 1 },
      ],
      { requireLiveType: true },
    );
    assert.equal(dupReport.passed, false);
    assert.ok(dupReport.violations.some((v) => v.code === 'invalid_registry_config' && v.fieldId === 'fld_amt'));

    const trimmedReport = registry.validateTableFields(
      'tbl_parity',
      [
        { field_id: 'fld_k', field_name: '  SourceID  ', type: 1 },
        { field_id: 'fld_amt', field_name: '  GrossAmount  ', type: 2 },
      ],
      { requireLiveType: true },
    );
    assert.equal(trimmedReport.passed, true);
    assert.equal(trimmedReport.warnings.length, 1);
    assert.equal(trimmedReport.warnings[0]?.code, 'field_name_changed');
    assert.equal(trimmedReport.liveFieldNames.fld_k, 'SourceID');
    assert.equal(trimmedReport.liveFieldNames.fld_amt, 'GrossAmount');
    assert.deepEqual(trimmedReport.projectedAliases, { GrossAmount: 'Amount' });
  });
});
