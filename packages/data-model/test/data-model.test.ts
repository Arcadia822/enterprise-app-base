import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  AuthPrincipalSchema,
  CoreEntityLinkSchema,
  DEFAULT_ENTERPRISE_CAPABILITY_PROFILE,
  DirectoryGroupSchema,
  DirectoryPersonSchema,
  DynamicSchemaRegistry,
  DynamicSchemaRegistryError,
  ENTERPRISE_DATA_MODEL_CONTEXTS,
  EnterpriseCapabilityProfileSchema,
  WorkflowActivitySchema,
  WorkflowWorkItemSchema,
  type DynamicSchemaChangeEvent,
} from '../src/index.ts';

describe('@local-bi/data-model built-in schemas and bounded-context catalog', () => {
  test('validates 4-pillar capability profile and decoupled AuthPrincipal vs DirectoryPerson', () => {
    const profile = EnterpriseCapabilityProfileSchema.parse(DEFAULT_ENTERPRISE_CAPABILITY_PROFILE);
    assert.equal(profile.identityProvider, 'local');
    assert.equal(profile.directorySync, 'disabled');
    assert.equal(profile.roles, 'enabled');
    assert.equal(profile.authzPdp, 'v3');

    const servicePrincipal = AuthPrincipalSchema.parse({
      principalId: 'sa_billing_sync',
      kind: 'service_account',
      provider: 'local',
      externalSubject: 'sa:billing-sync',
      personId: null,
      email: null,
      displayName: 'Billing Sync Bot',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(servicePrincipal.personId, null);

    const person = DirectoryPersonSchema.parse({
      personId: 'per_001',
      externalEmployeeId: 'EMP-1001',
      displayName: 'Alice Lin',
      email: 'alice@example.com',
      managerPersonId: null,
      title: 'Operations Lead',
      status: 'active',
      source: 'local',
      attributes: { site: 'hq' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(person.personId, 'per_001');

    const group = DirectoryGroupSchema.parse({
      groupId: 'grp_finance',
      key: 'finance_review',
      name: 'Finance Review Pool',
      kind: 'approval',
      memberPrincipalIds: ['usr_001'],
      memberPersonIds: ['per_001'],
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(group.kind, 'approval');
  });

  test('validates core links, workflow work items, activities, and all 7 bounded contexts', () => {
    const link = CoreEntityLinkSchema.parse({
      linkId: 'lnk_1',
      domainId: 'template-demo',
      sourceEntityType: 'work_item',
      sourceEntityId: 'wi_1',
      targetEntityType: 'asset',
      targetEntityId: 'ast_42',
      relationType: 'reserves',
      snapshotJson: { assetTag: 'MBP-042', status: 'AVAILABLE' },
      createdBy: 'usr_001',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(link.snapshotJson.assetTag, 'MBP-042');

    const workItem = WorkflowWorkItemSchema.parse({
      workItemId: 'wi_1',
      domainId: 'template-demo',
      workspaceId: 'ws_ops',
      sequenceKey: 'IT-101',
      definitionId: 'wf_asset_checkout',
      definitionVersion: 1,
      title: 'Checkout laptop MBP-042',
      status: 'in_review',
      priority: 'normal',
      requesterPrincipalId: 'usr_001',
      assigneePrincipalId: 'usr_002',
      currentStepId: 'manager_approval',
      cycle: 2,
      version: 3,
      slaDueAt: '2026-01-03T00:00:00.000Z',
      fieldValues: { asset_id: 'ast_42', amount: 1800 },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      closedAt: null,
    });
    assert.equal(workItem.cycle, 2);

    const activity = WorkflowActivitySchema.parse({
      activityId: 'act_1',
      domainId: 'template-demo',
      workItemId: 'wi_1',
      cycle: 2,
      stepId: 'manager_approval',
      action: 'approval.submitted',
      actorPrincipalId: 'usr_002',
      idempotencyKey: 'wi_1:2:manager_approval:commit',
      fieldDiffs: [{ field: 'status', before: 'submitted', after: 'in_review' }],
      metadata: { runId: 'run_9' },
      occurredAt: '2026-01-02T00:00:00.000Z',
    });
    assert.equal(activity.fieldDiffs.length, 1);

    assert.deepEqual(
      new Set(Object.keys(ENTERPRISE_DATA_MODEL_CONTEXTS)),
      new Set([
        'auth',
        'control',
        'core',
        'directory',
        'domain_oltp',
        'olap_projection',
        'workflow',
      ]),
    );
  });
});

describe('DynamicSchemaRegistry', () => {
  test('supports plugin hot-load registration and soft deactivation without dropping data', () => {
    const events: DynamicSchemaChangeEvent[] = [];
    const registry = new DynamicSchemaRegistry({
      nowIso: () => '2026-05-01T00:00:00.000Z',
    });
    const unsubscribe = registry.onChange((ev) => events.push(ev));

    const registered = registry.registerPluginSchema('plugin_assets', {
      tableId: 'tbl_assets',
      domainId: 'it-ops',
      key: 'it_assets',
      displayName: 'IT Assets',
      fields: [
        {
          fieldId: 'fld_tag',
          key: 'asset_tag',
          displayName: 'Asset Tag',
          fieldType: 'text',
          required: true,
        },
        {
          fieldId: 'fld_status',
          key: 'status',
          displayName: 'Status',
          fieldType: 'enum',
          required: true,
          enumOptions: [
            { value: 'AVAILABLE', label: 'Available' },
            { value: 'RESERVED', label: 'Reserved' },
            { value: 'ASSIGNED', label: 'Assigned' },
          ],
        },
      ],
    });

    assert.equal(registered.status, 'active');
    assert.equal(registered.origin, 'plugin');
    assert.equal(registered.pluginId, 'plugin_assets');
    assert.equal(registry.listTables().length, 1);

    assert.throws(
      () =>
        registry.registerPluginSchema('plugin_other', {
          tableId: 'tbl_assets',
          domainId: 'it-ops',
          key: 'it_assets',
          displayName: 'Hijack Attempt',
        }),
      (err: unknown) =>
        err instanceof DynamicSchemaRegistryError && err.code === 'PLUGIN_OWNERSHIP_CONFLICT',
    );

    const deactivated = registry.deactivatePluginSchemas('plugin_assets');
    assert.equal(deactivated.length, 1);
    assert.equal(deactivated[0]?.status, 'inactive');
    assert.equal(registry.listTables().length, 0);
    assert.equal(registry.listTables({ includeInactive: true }).length, 1);
    assert.equal(registry.getTable('tbl_assets')?.fields.length, 2);

    assert.deepEqual(
      events.map((e) => e.kind),
      ['plugin_schema_registered', 'plugin_schemas_deactivated'],
    );
    unsubscribe();
  });

  test('supports live Bitable table/field builder, immutable fieldId renames, soft deprecation, Zod validation, and .d.ts emission', () => {
    const registry = new DynamicSchemaRegistry({
      nowIso: () => '2026-05-02T00:00:00.000Z',
    });

    const table = registry.createTable({
      tableId: 'tbl_purchase_requests',
      domainId: 'procurement',
      key: 'purchase_request',
      displayName: 'Purchase Requests',
      description: 'Live runtime purchase intake table',
      fields: [
        {
          fieldId: 'fld_title',
          key: 'request_title',
          displayName: 'Request Title',
          fieldType: 'text',
          required: true,
        },
      ],
    });
    assert.equal(table.version, 1);

    registry.addField('tbl_purchase_requests', {
      fieldId: 'fld_amount',
      key: 'amount_usd',
      displayName: 'Amount',
      fieldType: 'number',
      required: true,
    });

    registry.addField('tbl_purchase_requests', {
      fieldId: 'fld_priority',
      key: 'priority',
      displayName: 'Priority',
      fieldType: 'enum',
      required: true,
      enumOptions: [
        { value: 'low', label: 'Low' },
        { value: 'normal', label: 'Normal' },
        { value: 'legacy_p0', label: 'Legacy P0' },
      ],
    });

    // Rename displayName while keeping fieldId immutable.
    const renamed = registry.updateFieldDisplay('tbl_purchase_requests', 'fld_amount', {
      displayName: 'Estimated Budget (USD)',
      description: 'Pre-tax total amount',
    });
    const amountField = renamed.fields.find((f) => f.fieldId === 'fld_amount');
    assert.equal(amountField?.fieldId, 'fld_amount');
    assert.equal(amountField?.key, 'amount_usd');
    assert.equal(amountField?.displayName, 'Estimated Budget (USD)');

    // Soft-deprecate an enum option and a field without removing keys.
    registry.deprecateEnumOption('tbl_purchase_requests', 'fld_priority', 'legacy_p0');
    registry.addField('tbl_purchase_requests', {
      fieldId: 'fld_legacy_note',
      key: 'legacy_note',
      displayName: 'Legacy Note',
      fieldType: 'text',
      required: true,
    });
    registry.deprecateField('tbl_purchase_requests', 'fld_legacy_note');

    // Live Zod validator keyed by immutable fieldId rejects deprecated enum on new writes.
    const writeSchema = registry.compileTableZodSchema('tbl_purchase_requests');
    const validWrite = writeSchema.parse({
      fld_title: 'Laptop procurement',
      fld_amount: 4200,
      fld_priority: 'normal',
    });
    assert.equal(validWrite.fld_amount, 4200);

    assert.throws(() =>
      writeSchema.parse({
        fld_title: 'Bad enum write',
        fld_amount: 100,
        fld_priority: 'legacy_p0',
      }),
    );

    // Historical read validator accepts deprecated enum options and deprecated fields.
    const historicalReadSchema = registry.compileTableZodSchema('tbl_purchase_requests', {
      includeDeprecatedOptions: true,
    });
    const historicalRow = historicalReadSchema.parse({
      fld_title: 'Old ticket',
      fld_amount: 999,
      fld_priority: 'legacy_p0',
      fld_legacy_note: 'Imported from previous tool',
    });
    assert.equal(historicalRow.fld_priority, 'legacy_p0');
    assert.equal(historicalRow.fld_legacy_note, 'Imported from previous tool');

    // Emit TypeScript .d.ts for Schema-as-Types / ESM workflow agents.
    const dts = registry.emitTableDts('tbl_purchase_requests');
    assert.match(dts, /export interface PurchaseRequestRecord \{/);
    assert.match(dts, /Estimated Budget \(USD\) \(fieldId: fld_amount\)/);
    assert.match(dts, /readonly amount_usd: number;/);
    assert.match(dts, /readonly priority: "low" \| "normal";/);
    assert.match(dts, /Deprecated options \(historical only\): legacy_p0/);
    assert.match(dts, /@deprecated Soft-deprecated field retained for historical reads\./);
    assert.match(dts, /readonly legacy_note\?: string;/);
  });
});
