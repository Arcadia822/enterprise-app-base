import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as rootUiKit from '../src/index.ts';
import * as arcBlocks from '../src/arc/blocks/index.ts';
import {
  DEFAULT_FUNNEL_BREAKDOWN_ORG_LEVEL,
  DEFAULT_UNSPLIT_ORG_GROUP_LABEL,
  evaluateFunnel,
  filterRowsByFunnelOrgBreakdownGroup,
  isFunnelOrgUnsplitGroupKey,
  matchesFunnelOrgBreakdownGroup,
  normalizeFunnelBreakdownOrgLevel,
  parseFunnelOrgUnsplitGroupKey,
  resolveRowOrgHierarchyBreakdownGroup,
  type FunnelConfig,
  type FunnelEvaluationResult,
} from '../src/arc/blocks/funnel-builder/index.ts';
import type {
  OrgHierarchyFieldNode,
  TableColumnSchema,
  TableDataset,
} from '../src/lib/table-schema.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FUNNEL_ENGINE_PATH = path.resolve(
  TEST_DIR,
  '../src/arc/blocks/funnel-builder/funnel-engine.ts',
);

const SYNTHETIC_ORG_NODES: readonly OrgHierarchyFieldNode[] = [
  { id: 'org-l1-hq', label: '集团总部', labelZh: '集团总部', labelEn: 'Group HQ', level: 1 },
  {
    id: 'org-l2-delivery',
    label: '交付中心',
    labelZh: '交付中心',
    labelEn: 'Delivery Center',
    parentId: 'org-l1-hq',
    level: 2,
  },
  {
    id: 'org-l3-north',
    label: '华北区',
    labelZh: '华北区',
    labelEn: 'North Region',
    parentId: 'org-l2-delivery',
    level: 3,
  },
  {
    id: 'org-l3-south',
    label: '华南区',
    labelZh: '华南区',
    labelEn: 'South Region',
    parentId: 'org-l2-delivery',
    level: 3,
  },
  {
    id: 'org-l4-north-squad',
    label: '华北专项组',
    labelZh: '华北专项组',
    labelEn: 'North Squad',
    parentId: 'org-l3-north',
    level: 4,
  },
  {
    id: 'org-l2-platform',
    label: '研发中心',
    labelZh: '研发中心',
    labelEn: 'R&D Center',
    parentId: 'org-l1-hq',
    level: 2,
  },
  {
    id: 'org-l3-core',
    label: '核心架构组',
    labelZh: '核心架构组',
    labelEn: 'Core Architecture',
    parentId: 'org-l2-platform',
    level: 3,
  },
  { id: 'org-l1-sales', label: '销售事业部', labelZh: '销售事业部', labelEn: 'Sales Division', level: 1 },
  {
    id: 'org-l2-enterprise',
    label: '政企客户部',
    labelZh: '政企客户部',
    labelEn: 'Enterprise Accounts',
    parentId: 'org-l1-sales',
    level: 2,
  },
  {
    id: 'org-l3-east',
    label: '华东大区',
    labelZh: '华东大区',
    labelEn: 'East Territory',
    parentId: 'org-l2-enterprise',
    level: 3,
  },
  { id: 'org-l1-ops', label: '运营保障部', labelZh: '运营保障部', labelEn: 'Operations', level: 1 },
];

interface SyntheticRecord extends Record<string, unknown> {
  readonly id: string;
  readonly entityId: string;
  readonly stage: string;
  readonly amount: number;
  readonly margin: number;
  readonly orgId: string | null | undefined;
  readonly subOrgId?: string | null;
  readonly channel: string;
  readonly channelKey: string;
}

const MIXED_ORG_ROWS: readonly SyntheticRecord[] = [
  // L1-only rows (directly under L1, no L2 or L3)
  {
    id: 'r1',
    entityId: 'E-01',
    stage: 'lead',
    amount: 100.25,
    margin: 20.1,
    orgId: 'org-l1-hq',
    channel: 'Direct',
    channelKey: 'ch_direct',
  },
  {
    id: 'r2',
    entityId: 'E-02',
    stage: 'won',
    amount: 50.5,
    margin: 15.2,
    orgId: 'org-l1-sales',
    channel: 'Partner',
    channelKey: 'ch_partner',
  },
  {
    id: 'r3',
    entityId: 'E-03',
    stage: 'qualified',
    amount: 75.0,
    margin: 18.0,
    orgId: 'org-l1-ops',
    channel: 'Direct',
    channelKey: 'ch_direct',
  },
  // L1+L2-only rows (directly under L2, no L3)
  {
    id: 'r4',
    entityId: 'E-04',
    stage: 'qualified',
    amount: 200.4,
    margin: 60.0,
    orgId: 'org-l2-delivery',
    channel: 'Direct',
    channelKey: 'ch_direct',
  },
  {
    id: 'r5',
    entityId: 'E-05',
    stage: 'won',
    amount: 150.75,
    margin: 45.25,
    orgId: 'org-l2-enterprise',
    channel: 'Partner',
    channelKey: 'ch_partner',
  },
  // L1+L2+L3 rows
  {
    id: 'r6',
    entityId: 'E-06',
    stage: 'won',
    amount: 300.0,
    margin: 90.0,
    orgId: 'org-l3-north',
    channel: 'Direct',
    channelKey: 'ch_direct',
  },
  {
    id: 'r7',
    entityId: 'E-07',
    stage: 'qualified',
    amount: 400.1,
    margin: 110.3,
    orgId: 'org-l3-south',
    channel: 'Referral',
    channelKey: 'ch_referral',
  },
  {
    id: 'r8',
    entityId: 'E-08',
    stage: 'won',
    amount: 250.6,
    margin: 80.4,
    orgId: 'org-l3-core',
    channel: 'Direct',
    channelKey: 'ch_direct',
  },
  {
    id: 'r9',
    entityId: 'E-09',
    stage: 'lead',
    amount: 180.0,
    margin: 40.0,
    orgId: 'org-l3-east',
    channel: 'Partner',
    channelKey: 'ch_partner',
  },
  // L4 row -> must roll up into L3 (org-l3-north), L2 (org-l2-delivery), L1 (org-l1-hq)
  {
    id: 'r10',
    entityId: 'E-10',
    stage: 'won',
    amount: 120.4,
    margin: 35.6,
    orgId: 'org-l4-north-squad',
    channel: 'Direct',
    channelKey: 'ch_direct',
  },
  // Missing / null / empty org rows -> must go to unattributed conservation bucket
  {
    id: 'r11',
    entityId: 'E-11',
    stage: 'lead',
    amount: 40.0,
    margin: 5.0,
    orgId: null,
    channel: 'Referral',
    channelKey: 'ch_referral',
  },
  {
    id: 'r12',
    entityId: 'E-12',
    stage: 'won',
    amount: 60.0,
    margin: 12.0,
    orgId: '   ',
    channel: 'Direct',
    channelKey: 'ch_direct',
  },
];

function buildOrgColumnSchema(): TableColumnSchema {
  return {
    id: 'orgId',
    label: '组织部门',
    labelZh: '组织部门',
    labelEn: 'Organization',
    type: 'org_hierarchy',
    role: 'dimension',
    format: 'text',
    orgFieldGroup: {
      nodeIdField: 'orgId',
      subNodeField: 'subOrgId',
      nodes: SYNTHETIC_ORG_NODES,
    },
    isDimension: true,
    isMeasure: true,
    isEntityKey: true,
    isDateField: false,
  };
}

function buildMixedDataset(rows: readonly SyntheticRecord[] = MIXED_ORG_ROWS): TableDataset<SyntheticRecord> {
  return {
    id: 'pipeline',
    label: 'Pipeline',
    rows,
    defaultEntityKey: 'entityId',
    defaultValueField: 'amount',
    schema: [
      {
        id: 'entityId',
        label: 'Entity',
        type: 'string',
        role: 'identifier',
        format: 'text',
        isDimension: true,
        isMeasure: true,
        isEntityKey: true,
        isDateField: false,
      },
      {
        id: 'stage',
        label: 'Stage',
        type: 'string',
        role: 'dimension',
        format: 'text',
        valueOrder: ['lead', 'qualified', 'won'],
        isDimension: true,
        isMeasure: true,
        isEntityKey: false,
        isDateField: false,
      },
      {
        id: 'amount',
        label: 'Amount',
        type: 'number',
        role: 'measure',
        format: 'currency',
        isDimension: false,
        isMeasure: true,
        isEntityKey: false,
        isDateField: false,
      },
      {
        id: 'margin',
        label: 'Margin',
        type: 'number',
        role: 'measure',
        format: 'currency',
        isDimension: false,
        isMeasure: true,
        isEntityKey: false,
        isDateField: false,
      },
      buildOrgColumnSchema(),
      {
        id: 'channel',
        label: 'Channel',
        type: 'string',
        role: 'dimension',
        format: 'text',
        valueOrder: ['Direct', 'Partner', 'Referral'],
        isDimension: true,
        isMeasure: true,
        isEntityKey: false,
        isDateField: false,
        formatValue: (raw) => `CH:${String(raw)}`,
      },
    ],
  };
}

function buildBaseConfig(overrides?: Partial<FunnelConfig>): FunnelConfig {
  return {
    tableId: 'pipeline',
    stageField: 'stage',
    entityKeyField: 'entityId',
    countMode: 'row_count',
    valueField: 'amount',
    secondaryValueField: 'margin',
    valueAgg: 'sum',
    progressionMode: 'cumulative_from_previous',
    stages: [
      { id: 'st-lead', label: 'Lead', conditions: [{ field: 'stage', operator: 'in', values: ['lead'] }] },
      { id: 'st-qual', label: 'Qualified', conditions: [{ field: 'stage', operator: 'in', values: ['qualified'] }] },
      { id: 'st-won', label: 'Won', conditions: [{ field: 'stage', operator: 'in', values: ['won'] }] },
    ],
    breakdownDimension: 'orgId',
    globalFilters: [],
    metricBasis: 'value',
    ...overrides,
  };
}

function assertExactConservation(result: FunnelEvaluationResult, contextLabel: string): void {
  assert.ok(result.stages.length > 0, `${contextLabel}: expected at least 1 stage`);
  assert.ok(result.breakdown.length > 0, `${contextLabel}: expected non-empty breakdown`);

  for (let sIdx = 0; sIdx < result.stages.length; sIdx += 1) {
    const stage = result.stages[sIdx]!;
    if (stage.accessDenied) continue;

    let sumCount = 0;
    let sumValue = 0;
    let sumSecondary = 0;
    let sumRowLen = 0;

    for (const group of result.breakdown) {
      const cell = group.stages[sIdx]!;
      assert.equal(cell.stageId, stage.stageId);
      sumCount += cell.count;
      sumValue += cell.value;
      sumSecondary += cell.secondaryValue;
      sumRowLen += cell.rows?.length ?? 0;
    }

    assert.equal(
      sumCount,
      stage.count,
      `${contextLabel} [${stage.stageId}] count conservation violated: Σgroups=${sumCount} !== total=${stage.count}`,
    );
    assert.equal(
      sumRowLen,
      stage.rows.length,
      `${contextLabel} [${stage.stageId}] row count conservation violated: Σrows=${sumRowLen} !== total=${stage.rows.length}`,
    );
    assert.ok(
      Math.abs(sumValue - stage.value) <= 1e-9,
      `${contextLabel} [${stage.stageId}] value conservation violated: Σgroups=${sumValue} !== total=${stage.value}`,
    );
    assert.ok(
      Math.abs(sumSecondary - stage.secondaryValue) <= 1e-9,
      `${contextLabel} [${stage.stageId}] secondaryValue conservation violated: Σgroups=${sumSecondary} !== total=${stage.secondaryValue}`,
    );
  }
}

describe('Funnel engine: breakdownOrgLevel (1|2|3) & org_hierarchy exact conservation', () => {
  test('1. Exports are wired identically across root, arc/blocks, and arc/blocks/funnel-builder barrels with zero domain leakage', () => {
    assert.equal(rootUiKit.evaluateFunnel, evaluateFunnel);
    assert.equal(arcBlocks.evaluateFunnel, evaluateFunnel);
    assert.equal(rootUiKit.resolveRowOrgHierarchyBreakdownGroup, resolveRowOrgHierarchyBreakdownGroup);
    assert.equal(arcBlocks.resolveRowOrgHierarchyBreakdownGroup, resolveRowOrgHierarchyBreakdownGroup);
    assert.equal(rootUiKit.matchesFunnelOrgBreakdownGroup, matchesFunnelOrgBreakdownGroup);
    assert.equal(arcBlocks.matchesFunnelOrgBreakdownGroup, matchesFunnelOrgBreakdownGroup);
    assert.equal(rootUiKit.filterRowsByFunnelOrgBreakdownGroup, filterRowsByFunnelOrgBreakdownGroup);
    assert.equal(rootUiKit.isFunnelOrgUnsplitGroupKey, isFunnelOrgUnsplitGroupKey);
    assert.equal(rootUiKit.parseFunnelOrgUnsplitGroupKey, parseFunnelOrgUnsplitGroupKey);
    assert.equal(rootUiKit.normalizeFunnelBreakdownOrgLevel, normalizeFunnelBreakdownOrgLevel);
    assert.equal(DEFAULT_FUNNEL_BREAKDOWN_ORG_LEVEL, 1);
    assert.equal(DEFAULT_UNSPLIT_ORG_GROUP_LABEL, '直属 / 未拆分');

    assert.equal(normalizeFunnelBreakdownOrgLevel(undefined), 1);
    assert.equal(normalizeFunnelBreakdownOrgLevel(1), 1);
    assert.equal(normalizeFunnelBreakdownOrgLevel(2), 2);
    assert.equal(normalizeFunnelBreakdownOrgLevel(3), 3);
    assert.equal(normalizeFunnelBreakdownOrgLevel('2'), 2);
    assert.equal(normalizeFunnelBreakdownOrgLevel('3'), 3);
    assert.equal(normalizeFunnelBreakdownOrgLevel(99), 1);

    const src = fs.readFileSync(FUNNEL_ENGINE_PATH, 'utf8');
    assert.doesNotMatch(src, /domains\//, 'funnel-engine.ts must remain 100% domain-agnostic');
  });

  test('2. L1 (omitted default & explicit 1), L2, and L3 grouping satisfy exact conservation (Σgroups === total) for EVERY stage count and metric', () => {
    const dataset = buildMixedDataset();
    const tables = { pipeline: dataset };

    const defaultRes = evaluateFunnel(tables, buildBaseConfig());
    const l1Res = evaluateFunnel(tables, buildBaseConfig({ breakdownOrgLevel: 1 }));
    const l2Res = evaluateFunnel(tables, buildBaseConfig({ breakdownOrgLevel: 2 }));
    const l3Res = evaluateFunnel(tables, buildBaseConfig({ breakdownOrgLevel: 3 }));

    // Default (omitted breakdownOrgLevel) must be 100% identical to explicit breakdownOrgLevel: 1
    assert.deepEqual(defaultRes.breakdown, l1Res.breakdown);

    // Exact mathematical conservation at EVERY depth across EVERY stage
    assertExactConservation(defaultRes, 'L1-default');
    assertExactConservation(l1Res, 'L1-explicit');
    assertExactConservation(l2Res, 'L2');
    assertExactConservation(l3Res, 'L3');

    // Verify L1 totals across levels remain identical (total stage metrics are invariant to breakdownOrgLevel)
    for (let i = 0; i < l1Res.stages.length; i += 1) {
      assert.equal(l1Res.stages[i]!.count, l2Res.stages[i]!.count);
      assert.equal(l1Res.stages[i]!.count, l3Res.stages[i]!.count);
      assert.ok(Math.abs(l1Res.stages[i]!.value - l2Res.stages[i]!.value) <= 1e-9);
      assert.ok(Math.abs(l1Res.stages[i]!.value - l3Res.stages[i]!.value) <= 1e-9);
    }

    // Inspect L1 buckets: 3 L1 orgs + 1 unattributed Direct/Unsplit bucket
    assert.deepEqual(
      l1Res.breakdown.map((b) => ({
        value: b.value,
        label: b.label,
        isUnsplit: b.orgGroup?.isUnsplit,
        topCount: b.stages[0]!.count,
        wonCount: b.stages[2]!.count,
      })),
      [
        { value: 'org-l1-hq', label: '集团总部', isUnsplit: false, topCount: 6, wonCount: 3 },
        { value: 'org-l1-sales', label: '销售事业部', isUnsplit: false, topCount: 3, wonCount: 2 },
        { value: 'org-l1-ops', label: '运营保障部', isUnsplit: false, topCount: 1, wonCount: 0 },
        {
          value: '__org_unsplit__:L1:unattributed',
          label: '直属 / 未拆分',
          isUnsplit: true,
          topCount: 2,
          wonCount: 1,
        },
      ],
    );

    // Inspect L2 buckets: 3 L2 orgs + 3 parent-qualified L1 Direct/Unsplit + 1 unattributed
    assert.deepEqual(
      l2Res.breakdown.map((b) => ({
        value: b.value,
        label: b.label,
        isUnsplit: b.orgGroup?.isUnsplit,
        parentNodeId: b.orgGroup?.parentNodeId,
        topCount: b.stages[0]!.count,
      })),
      [
        { value: 'org-l2-delivery', label: '交付中心', isUnsplit: false, parentNodeId: 'org-l1-hq', topCount: 4 },
        { value: 'org-l2-platform', label: '研发中心', isUnsplit: false, parentNodeId: 'org-l1-hq', topCount: 1 },
        { value: 'org-l2-enterprise', label: '政企客户部', isUnsplit: false, parentNodeId: 'org-l1-sales', topCount: 2 },
        {
          value: '__org_unsplit__:L2:parent:org-l1-hq',
          label: '集团总部 · 直属 / 未拆分',
          isUnsplit: true,
          parentNodeId: 'org-l1-hq',
          topCount: 1,
        },
        {
          value: '__org_unsplit__:L2:parent:org-l1-sales',
          label: '销售事业部 · 直属 / 未拆分',
          isUnsplit: true,
          parentNodeId: 'org-l1-sales',
          topCount: 1,
        },
        {
          value: '__org_unsplit__:L2:parent:org-l1-ops',
          label: '运营保障部 · 直属 / 未拆分',
          isUnsplit: true,
          parentNodeId: 'org-l1-ops',
          topCount: 1,
        },
        {
          value: '__org_unsplit__:L2:unattributed',
          label: '直属 / 未拆分',
          isUnsplit: true,
          parentNodeId: null,
          topCount: 2,
        },
      ],
    );

    // Inspect L3 buckets: 4 L3 orgs (including L4 rollup into org-l3-north -> count 2) + 2 L2 unsplit + 3 L1 unsplit + 1 unattributed
    const l3North = l3Res.breakdown.find((b) => b.value === 'org-l3-north')!;
    assert.equal(l3North.label, '华北区');
    assert.equal(l3North.stages[0]!.count, 2, 'L4 row (r10) must roll up into its L3 ancestor org-l3-north');
    assert.ok(Math.abs(l3North.stages[0]!.value - (300.0 + 120.4)) <= 1e-9);

    const l3DeliveryUnsplit = l3Res.breakdown.find(
      (b) => b.value === '__org_unsplit__:L3:parent:org-l1-hq/org-l2-delivery',
    )!;
    assert.equal(l3DeliveryUnsplit.label, '交付中心 · 直属 / 未拆分');
    assert.equal(l3DeliveryUnsplit.orgGroup?.isUnsplit, true);
    assert.equal(l3DeliveryUnsplit.orgGroup?.resolvedDepth, 2);
    assert.deepEqual(l3DeliveryUnsplit.orgGroup?.ancestorPath, ['org-l1-hq', 'org-l2-delivery']);
    assert.equal(l3DeliveryUnsplit.stages[0]!.count, 1);

    const l3HqUnsplit = l3Res.breakdown.find(
      (b) => b.value === '__org_unsplit__:L3:parent:org-l1-hq',
    )!;
    assert.equal(l3HqUnsplit.label, '集团总部 · 直属 / 未拆分');
    assert.equal(l3HqUnsplit.orgGroup?.resolvedDepth, 1);
    assert.equal(l3HqUnsplit.stages[0]!.count, 1);

    // Verify independent progression mode + distinct_entity mode conservation (including multi-row entity with differing orgs!)
    const multiRowEntityRows: SyntheticRecord[] = [
      ...MIXED_ORG_ROWS,
      {
        id: 'r6-dup',
        entityId: 'E-06',
        stage: 'won',
        amount: 50.0,
        margin: 10.0,
        orgId: 'org-l3-south',
        channel: 'Direct',
        channelKey: 'ch_direct',
      },
    ];
    const multiEntityTable = { pipeline: buildMixedDataset(multiRowEntityRows) };
    for (const level of [1, 2, 3] as const) {
      const distinctRes = evaluateFunnel(
        multiEntityTable,
        buildBaseConfig({
          countMode: 'distinct_entity',
          progressionMode: 'independent',
          breakdownOrgLevel: level,
        }),
      );
      assertExactConservation(distinctRes, `distinct_entity-independent-L${level}`);
    }
  });

  test('3. Drilldown predicate & filter helpers match exact rows and reconcile 100% for EVERY L1/L2/L3 and Direct/Unsplit bucket', () => {
    const dataset = buildMixedDataset();
    const orgCol = dataset.schema.find((c) => c.id === 'orgId')!;
    const tables = { pipeline: dataset };

    for (const level of [1, 2, 3] as const) {
      const res = evaluateFunnel(tables, buildBaseConfig({ breakdownOrgLevel: level }));

      for (let sIdx = 0; sIdx < res.stages.length; sIdx += 1) {
        const stage = res.stages[sIdx]!;
        let reconciledRowCount = 0;
        let reconciledAmount = 0;

        for (const group of res.breakdown) {
          const cell = group.stages[sIdx]!;
          const opts = {
            breakdownDimension: 'orgId',
            column: orgCol,
            breakdownOrgLevel: level,
          };

          // Both string key and FunnelBreakdownRow object forms must match identically
          const byKey = filterRowsByFunnelOrgBreakdownGroup(stage.rows, group.value, opts);
          const byRow = filterRowsByFunnelOrgBreakdownGroup(stage.rows, group, {
            breakdownDimension: 'orgId',
            column: orgCol,
          });
          assert.deepEqual(byKey, byRow);
          assert.deepEqual(
            byKey.map((r) => r.id),
            (cell.rows ?? []).map((r) => r.id),
            `L${level} [${stage.stageId}] bucket "${group.value}" drilldown rows must match cell.rows exactly`,
          );

          // Per-row predicate matches every returned row and rejects every other row
          const matchedIds = new Set(byKey.map((r) => r.id));
          for (const row of stage.rows) {
            assert.equal(
              matchesFunnelOrgBreakdownGroup(row, group.value, opts),
              matchedIds.has(row.id),
            );
          }

          const bucketSum = byKey.reduce((acc, r) => acc + Number(r.amount), 0);
          assert.ok(
            Math.abs(bucketSum - cell.value) <= 1e-9,
            `L${level} [${stage.stageId}] bucket "${group.value}" sum ${bucketSum} !== cell.value ${cell.value}`,
          );

          reconciledRowCount += byKey.length;
          reconciledAmount += bucketSum;

          // Verify structured key parsing for all Direct / Unsplit buckets
          if (group.orgGroup?.isUnsplit) {
            assert.equal(isFunnelOrgUnsplitGroupKey(group.value), true);
            const parsed = parseFunnelOrgUnsplitGroupKey(group.value);
            assert.ok(parsed);
            assert.equal(parsed.level, level);
            assert.equal(parsed.isUnattributed, group.orgGroup.resolvedDepth === 0);
            assert.deepEqual(parsed.ancestorPath, group.orgGroup.ancestorPath);
            assert.equal(parsed.parentNodeId, group.orgGroup.parentNodeId);
          } else {
            assert.equal(isFunnelOrgUnsplitGroupKey(group.value), false);
            assert.equal(parseFunnelOrgUnsplitGroupKey(group.value), null);
          }
        }

        assert.equal(reconciledRowCount, stage.rows.length);
        assert.ok(Math.abs(reconciledAmount - stage.value) <= 1e-9);
      }
    }

    // Invalid and structurally impossible unsplit key strings must safely return null / false
    assert.equal(isFunnelOrgUnsplitGroupKey('org-l1-hq'), false);
    assert.equal(parseFunnelOrgUnsplitGroupKey('__org_unsplit__:L9:unattributed'), null);
    assert.equal(parseFunnelOrgUnsplitGroupKey('__org_unsplit__:L2:parent:%E0%A4%A'), null);
    assert.equal(parseFunnelOrgUnsplitGroupKey('__org_unsplit__:L2:parent:'), null);
    assert.equal(isFunnelOrgUnsplitGroupKey('__org_unsplit__:L1:parent:org-l1-hq'), false);
    assert.equal(parseFunnelOrgUnsplitGroupKey('__org_unsplit__:L1:parent:org-l1-hq'), null);
    assert.equal(isFunnelOrgUnsplitGroupKey('__org_unsplit__:L2:parent:a/b'), false);
    assert.equal(parseFunnelOrgUnsplitGroupKey('__org_unsplit__:L2:parent:a/b/c'), null);
    assert.equal(parseFunnelOrgUnsplitGroupKey('__org_unsplit__:L3:parent:a/b/c'), null);
  });

  test('4. Supports nodeIdField + subNodeField, explicit l1/l2/l3Field, pathField, duplicate branch names, custom unsplitOrgGroupLabel & locale', () => {
    // 4a. nodeIdField + subNodeField (including redundant L1 repeated in subNodeField)
    const subNodeDataset: TableDataset = {
      id: 'sub',
      label: 'SubNode',
      rows: [
        { id: '1', stage: 'open', amount: 100, dept: 'org-l1-hq', subDept: 'org-l2-delivery' },
        { id: '2', stage: 'open', amount: 80, dept: 'org-l1-hq', subDept: 'org-l1-hq' }, // redundant L1 repeat -> unsplit at L2!
        { id: '3', stage: 'open', amount: 60, dept: 'org-l1-hq', subDept: null },
        { id: '4', stage: 'open', amount: 40, dept: 'org-l1-hq', subDept: 'org-l3-north' },
      ],
      schema: [
        {
          id: 'stage',
          label: 'Stage',
          type: 'string',
          role: 'dimension',
          format: 'text',
          isDimension: true,
          isMeasure: false,
          isEntityKey: false,
          isDateField: false,
        },
        {
          id: 'amount',
          label: 'Amount',
          type: 'number',
          role: 'measure',
          format: 'number',
          isDimension: false,
          isMeasure: true,
          isEntityKey: false,
          isDateField: false,
        },
        {
          id: 'orgScope', // deliberately differs from nodeIdField ('dept')
          label: 'Org',
          type: 'org_hierarchy',
          role: 'dimension',
          format: 'text',
          orgFieldGroup: {
            nodeIdField: 'dept',
            subNodeField: 'subDept',
            nodes: SYNTHETIC_ORG_NODES,
          },
          isDimension: true,
          isMeasure: false,
          isEntityKey: true,
          isDateField: false,
        },
      ],
    };

    const subL2 = evaluateFunnel(
      { sub: subNodeDataset },
      {
        tableId: 'sub',
        entityKeyField: null,
        countMode: 'row_count',
        valueField: 'amount',
        valueAgg: 'sum',
        progressionMode: 'independent',
        stages: [{ id: 's1', label: 'Open', conditions: [] }],
        breakdownDimension: 'orgScope',
        breakdownOrgLevel: 2,
        unsplitOrgGroupLabel: 'Direct / Unsplit',
        globalFilters: [],
        metricBasis: 'value',
      },
      { locale: 'en' },
    );
    assertExactConservation(subL2, 'subNode-L2');
    assert.deepEqual(
      subL2.breakdown.map((b) => ({ value: b.value, label: b.label, valueSum: b.stages[0]!.value })),
      [
        { value: 'org-l2-delivery', label: 'Delivery Center', valueSum: 140 },
        {
          value: '__org_unsplit__:L2:parent:org-l1-hq',
          label: 'Group HQ · Direct / Unsplit',
          valueSum: 140,
        },
      ],
    );

    // 4b. Explicit l1Field / l2Field / l3Field without nodes + duplicate short team labels across L1 branches
    const explicitFieldsDataset: TableDataset = {
      id: 'exp',
      label: 'Explicit',
      rows: [
        { id: '1', amount: 100, l1: 'East', l2: 'Ops', l3: 'Alpha' },
        { id: '2', amount: 200, l1: 'West', l2: 'Ops', l3: 'Beta' },
        { id: '3', amount: 50, l1: 'East', l2: 'Ops', l3: null },
        { id: '4', amount: 75, l1: 'West', l2: 'Ops', l3: '' },
        { id: '5', amount: 25, l1: 'East', l2: null, l3: null },
        { id: '6', amount: 10, l1: null, l2: null, l3: null },
      ],
      schema: [
        {
          id: 'amount',
          label: 'Amount',
          type: 'number',
          role: 'measure',
          format: 'number',
          isDimension: false,
          isMeasure: true,
          isEntityKey: false,
          isDateField: false,
        },
        {
          id: 'org',
          label: 'Org',
          type: 'org_hierarchy',
          role: 'dimension',
          format: 'text',
          orgFieldGroup: {
            nodeIdField: 'l1',
            l1Field: 'l1',
            l2Field: 'l2',
            l3Field: 'l3',
          },
          isDimension: true,
          isMeasure: false,
          isEntityKey: false,
          isDateField: false,
        },
      ],
    };

    const expL2 = evaluateFunnel(
      { exp: explicitFieldsDataset },
      {
        tableId: 'exp',
        entityKeyField: null,
        countMode: 'row_count',
        valueField: 'amount',
        valueAgg: 'sum',
        progressionMode: 'independent',
        stages: [{ id: 'all', label: 'All', conditions: [] }],
        breakdownDimension: 'org',
        breakdownOrgLevel: 2,
        globalFilters: [],
        metricBasis: 'value',
      },
    );
    assertExactConservation(expL2, 'explicit-fields-L2');
    // Same-named 'Ops' under 'East' and 'West' stay separate and get disambiguated labels!
    const opsBuckets = expL2.breakdown.filter((b) => !b.orgGroup?.isUnsplit);
    assert.deepEqual(
      opsBuckets.map((b) => ({ value: b.value, label: b.label, val: b.stages[0]!.value })),
      [
        { value: 'East::Ops', label: 'East / Ops', val: 150 },
        { value: 'West::Ops', label: 'West / Ops', val: 275 },
      ],
    );

    const expL3 = evaluateFunnel(
      { exp: explicitFieldsDataset },
      {
        tableId: 'exp',
        entityKeyField: null,
        countMode: 'row_count',
        valueField: 'amount',
        valueAgg: 'sum',
        progressionMode: 'independent',
        stages: [{ id: 'all', label: 'All', conditions: [] }],
        breakdownDimension: 'org',
        breakdownOrgLevel: 3,
        globalFilters: [],
        metricBasis: 'value',
      },
    );
    assertExactConservation(expL3, 'explicit-fields-L3');
    // Unsplit buckets for East/Ops and West/Ops also get disambiguated labels!
    const unsplitL3Labels = expL3.breakdown.filter((b) => b.orgGroup?.isUnsplit).map((b) => b.label);
    assert.ok(unsplitL3Labels.includes('East / Ops · 直属 / 未拆分'));
    assert.ok(unsplitL3Labels.includes('West / Ops · 直属 / 未拆分'));
    assert.ok(unsplitL3Labels.includes('East · 直属 / 未拆分'));
    assert.ok(unsplitL3Labels.includes('直属 / 未拆分'));

    // 4c. pathField (both array and delimited string) + cycle safety in nodes
    const pathDataset: TableDataset = {
      id: 'p',
      label: 'Path',
      rows: [
        { id: '1', amount: 10, orgPath: ['Region A', 'Unit 1', 'Pod X'] },
        { id: '2', amount: 20, orgPath: 'Region A / Unit 1' },
        { id: '3', amount: 30, orgPath: 'Region B' },
      ],
      schema: [
        {
          id: 'amount',
          label: 'Amount',
          type: 'number',
          role: 'measure',
          format: 'number',
          isDimension: false,
          isMeasure: true,
          isEntityKey: false,
          isDateField: false,
        },
        {
          id: 'orgPath',
          label: 'Org Path',
          type: 'org_hierarchy',
          role: 'dimension',
          format: 'text',
          orgFieldGroup: {
            nodeIdField: 'missingField',
            pathField: 'orgPath',
          },
          isDimension: true,
          isMeasure: false,
          isEntityKey: false,
          isDateField: false,
        },
      ],
    };
    const pathL3 = evaluateFunnel(
      { p: pathDataset },
      {
        tableId: 'p',
        entityKeyField: null,
        countMode: 'row_count',
        valueField: 'amount',
        valueAgg: 'sum',
        progressionMode: 'independent',
        stages: [{ id: 's', label: 'S', conditions: [] }],
        breakdownDimension: 'orgPath',
        breakdownOrgLevel: 3,
        globalFilters: [],
        metricBasis: 'value',
      },
    );
    assertExactConservation(pathL3, 'pathField-L3');
    assert.equal(pathL3.breakdown.length, 3);

    // Cycle safety in org nodes must never hang
    const cyclicNodes: OrgHierarchyFieldNode[] = [
      { id: 'cyc-a', label: 'Node A', parentId: 'cyc-b' },
      { id: 'cyc-b', label: 'Node B', parentId: 'cyc-a' },
    ];
    const resolvedCyclic = resolveRowOrgHierarchyBreakdownGroup(
      { orgId: 'cyc-b' },
      { breakdownDimension: 'orgId', orgNodes: cyclicNodes, breakdownOrgLevel: 2 },
    );
    assert.equal(resolvedCyclic.value, 'cyc-b');
    assert.equal(resolvedCyclic.orgGroup.parentNodeId, 'cyc-a');

    // 4d. parentField without nodes, filterContext.orgNodes fallback, empty dataset & accessDenied stage
    const parentFieldDataset: TableDataset = {
      id: 'pf',
      label: 'ParentField',
      rows: [
        { id: '1', amount: 50, deptId: 'Team-A', parentDeptId: 'Div-1' },
        { id: '2', amount: 30, deptId: 'Div-2', parentDeptId: null },
      ],
      schema: [
        {
          id: 'amount',
          label: 'Amount',
          type: 'number',
          role: 'measure',
          format: 'number',
          isDimension: false,
          isMeasure: true,
          isEntityKey: false,
          isDateField: false,
        },
        {
          id: 'deptId',
          label: 'Dept',
          type: 'org_hierarchy',
          role: 'dimension',
          format: 'text',
          orgFieldGroup: {
            nodeIdField: 'deptId',
            parentField: 'parentDeptId',
          },
          isDimension: true,
          isMeasure: false,
          isEntityKey: false,
          isDateField: false,
        },
      ],
    };
    const pfL2 = evaluateFunnel(
      { pf: parentFieldDataset },
      {
        tableId: 'pf',
        entityKeyField: null,
        countMode: 'row_count',
        valueField: 'amount',
        valueAgg: 'sum',
        progressionMode: 'independent',
        stages: [
          { id: 'ok', label: 'OK', conditions: [] },
          { id: 'denied', label: 'Denied', conditions: [] },
        ],
        breakdownDimension: 'deptId',
        breakdownOrgLevel: 2,
        globalFilters: [],
        metricBasis: 'value',
      },
      { stageAccessDeniedById: { denied: true } },
    );
    assertExactConservation(pfL2, 'parentField-with-accessDenied');
    assert.equal(pfL2.breakdown.length, 2);
    assert.equal(pfL2.breakdown[0]!.stages[1]!.accessDenied, true);
    assert.equal(pfL2.breakdown[0]!.stages[1]!.count, 0);

    // Empty dataset produces empty breakdown (no ghost unsplit bucket)
    const emptyDataset = buildMixedDataset([]);
    const emptyRes = evaluateFunnel({ pipeline: emptyDataset }, buildBaseConfig({ breakdownOrgLevel: 2 }));
    assert.deepEqual(emptyRes.breakdown, []);
  });

  test('5. Prevents cross-org branch hijacking when parent token is unresolved across subNodeField, l1/l2Field, pathField & parentField', () => {
    const partialOrgNodes: readonly OrgHierarchyFieldNode[] = [
      { id: 'hq', label: 'HQ', level: 1 },
      { id: 'hq-ops', label: 'Ops', parentId: 'hq', level: 2 },
    ];

    // 5a. subNodeField: unknown parent 'ExternalPartner' + child 'Ops' must NOT hijack 'hq' / 'hq-ops'
    const subCol: TableColumnSchema = {
      id: 'orgScope',
      label: 'Org',
      type: 'org_hierarchy',
      role: 'dimension',
      format: 'text',
      orgFieldGroup: { nodeIdField: 'dept', subNodeField: 'subDept', nodes: partialOrgNodes },
      isDimension: true,
      isMeasure: false,
      isEntityKey: false,
      isDateField: false,
    };
    const subRow = { dept: 'ExternalPartner', subDept: 'Ops' };
    const subL1 = resolveRowOrgHierarchyBreakdownGroup(subRow, {
      breakdownDimension: 'orgScope',
      column: subCol,
      breakdownOrgLevel: 1,
    });
    const subL2 = resolveRowOrgHierarchyBreakdownGroup(subRow, {
      breakdownDimension: 'orgScope',
      column: subCol,
      breakdownOrgLevel: 2,
    });
    assert.equal(subL1.value, 'ExternalPartner');
    assert.equal(subL2.value, 'ExternalPartner::Ops');
    assert.equal(subL2.orgGroup.parentNodeId, 'ExternalPartner');

    // 5b. l1Field / l2Field: unknown L1 + child matching canonical L2 label must stay under ExternalPartner
    const explicitCol: TableColumnSchema = {
      id: 'orgExplicit',
      label: 'Org',
      type: 'org_hierarchy',
      role: 'dimension',
      format: 'text',
      orgFieldGroup: { nodeIdField: 'l1', l1Field: 'l1', l2Field: 'l2', nodes: partialOrgNodes },
      isDimension: true,
      isMeasure: false,
      isEntityKey: false,
      isDateField: false,
    };
    const expRow = { l1: 'ExternalPartner', l2: 'Ops' };
    const expL1 = resolveRowOrgHierarchyBreakdownGroup(expRow, {
      breakdownDimension: 'orgExplicit',
      column: explicitCol,
      breakdownOrgLevel: 1,
    });
    const expL2 = resolveRowOrgHierarchyBreakdownGroup(expRow, {
      breakdownDimension: 'orgExplicit',
      column: explicitCol,
      breakdownOrgLevel: 2,
    });
    assert.equal(expL1.value, 'ExternalPartner');
    assert.equal(expL2.value, 'ExternalPartner::Ops');
    assert.equal(expL2.orgGroup.parentNodeId, 'ExternalPartner');

    // 5c. pathField: 'ExternalPartner / Ops' must NOT be rewritten to 'hq / hq-ops'
    const pathCol: TableColumnSchema = {
      id: 'orgPath',
      label: 'Org',
      type: 'org_hierarchy',
      role: 'dimension',
      format: 'text',
      orgFieldGroup: { nodeIdField: 'missing', pathField: 'orgPath', nodes: partialOrgNodes },
      isDimension: true,
      isMeasure: false,
      isEntityKey: false,
      isDateField: false,
    };
    const pathRow = { orgPath: 'ExternalPartner / Ops' };
    const pathL1 = resolveRowOrgHierarchyBreakdownGroup(pathRow, {
      breakdownDimension: 'orgPath',
      column: pathCol,
      breakdownOrgLevel: 1,
    });
    const pathL2 = resolveRowOrgHierarchyBreakdownGroup(pathRow, {
      breakdownDimension: 'orgPath',
      column: pathCol,
      breakdownOrgLevel: 2,
    });
    assert.equal(pathL1.value, 'ExternalPartner');
    assert.equal(pathL2.value, 'ExternalPartner::Ops');
    assert.equal(pathL2.orgGroup.parentNodeId, 'ExternalPartner');

    // 5d. parentField: unresolved parent + child 'Ops' must NOT hijack 'hq-ops'
    const parentCol: TableColumnSchema = {
      id: 'deptId',
      label: 'Org',
      type: 'org_hierarchy',
      role: 'dimension',
      format: 'text',
      orgFieldGroup: { nodeIdField: 'deptId', parentField: 'parentDeptId', nodes: partialOrgNodes },
      isDimension: true,
      isMeasure: false,
      isEntityKey: false,
      isDateField: false,
    };
    const parentRow = { deptId: 'Ops', parentDeptId: 'ExternalPartner' };
    const parentL1 = resolveRowOrgHierarchyBreakdownGroup(parentRow, {
      breakdownDimension: 'deptId',
      column: parentCol,
      breakdownOrgLevel: 1,
    });
    const parentL2 = resolveRowOrgHierarchyBreakdownGroup(parentRow, {
      breakdownDimension: 'deptId',
      column: parentCol,
      breakdownOrgLevel: 2,
    });
    assert.equal(parentL1.value, 'ExternalPartner');
    assert.equal(parentL2.value, 'ExternalPartner::Ops');
    assert.equal(parentL2.orgGroup.parentNodeId, 'ExternalPartner');

    // Known parent 'hq' + child 'Ops' MUST still resolve to canonical 'hq-ops'
    const knownParentL2 = resolveRowOrgHierarchyBreakdownGroup(
      { deptId: 'Ops', parentDeptId: 'hq' },
      { breakdownDimension: 'deptId', column: parentCol, breakdownOrgLevel: 2 },
    );
    assert.equal(knownParentL2.value, 'hq-ops');
    assert.equal(knownParentL2.orgGroup.parentNodeId, 'hq');

    // Full funnel evaluation combining HQ/Ops and ExternalPartner/Ops keeps buckets strictly separate with exact conservation
    const mixedBranchTable: TableDataset = {
      id: 'mb',
      label: 'MixedBranch',
      rows: [
        { id: '1', amount: 100, dept: 'hq', subDept: 'Ops' },
        { id: '2', amount: 250, dept: 'ExternalPartner', subDept: 'Ops' },
      ],
      schema: [
        {
          id: 'amount',
          label: 'Amount',
          type: 'number',
          role: 'measure',
          format: 'number',
          isDimension: false,
          isMeasure: true,
          isEntityKey: false,
          isDateField: false,
        },
        subCol,
      ],
    };
    const mbL2 = evaluateFunnel(
      { mb: mixedBranchTable },
      {
        tableId: 'mb',
        entityKeyField: null,
        countMode: 'row_count',
        valueField: 'amount',
        valueAgg: 'sum',
        progressionMode: 'independent',
        stages: [{ id: 's', label: 'S', conditions: [] }],
        breakdownDimension: 'orgScope',
        breakdownOrgLevel: 2,
        globalFilters: [],
        metricBasis: 'value',
      },
    );
    assertExactConservation(mbL2, 'cross-org-scoping-L2');
    assert.deepEqual(
      mbL2.breakdown.map((b) => ({ value: b.value, label: b.label, val: b.stages[0]!.value })),
      [
        { value: 'hq-ops', label: 'HQ / Ops', val: 100 },
        { value: 'ExternalPartner::Ops', label: 'ExternalPartner / Ops', val: 250 },
      ],
    );
  });

  test('6. Covers filterContext.orgNodes fallback, multi-table stages, distinct_entity+cumulative_from_previous & breakdownExcludeValues', () => {
    // 6a. filterContext.orgNodes fallback when schema column omits orgFieldGroup.nodes
    const noInlineNodesDataset: TableDataset = {
      id: 'ctx',
      label: 'Ctx',
      rows: [
        { id: '1', entityId: 'E1', amount: 100, orgId: 'org-l3-north' },
        { id: '2', entityId: 'E2', amount: 50, orgId: 'org-l1-hq' },
      ],
      schema: [
        {
          id: 'amount',
          label: 'Amount',
          type: 'number',
          role: 'measure',
          format: 'number',
          isDimension: false,
          isMeasure: true,
          isEntityKey: false,
          isDateField: false,
        },
        {
          id: 'orgId',
          label: 'Org',
          type: 'org_hierarchy',
          role: 'dimension',
          format: 'text',
          orgFieldGroup: { nodeIdField: 'orgId' },
          isDimension: true,
          isMeasure: false,
          isEntityKey: false,
          isDateField: false,
        },
      ],
    };
    const ctxL2 = evaluateFunnel(
      { ctx: noInlineNodesDataset },
      {
        tableId: 'ctx',
        entityKeyField: null,
        countMode: 'row_count',
        valueField: 'amount',
        valueAgg: 'sum',
        progressionMode: 'independent',
        stages: [{ id: 'all', label: 'All', conditions: [] }],
        breakdownDimension: 'orgId',
        breakdownOrgLevel: 2,
        globalFilters: [],
        metricBasis: 'value',
      },
      { filterContext: { org: { orgNodes: SYNTHETIC_ORG_NODES } } },
    );
    assertExactConservation(ctxL2, 'filterContext-orgNodes-L2');
    assert.deepEqual(
      ctxL2.breakdown.map((b) => ({ value: b.value, label: b.label, val: b.stages[0]!.value })),
      [
        { value: 'org-l2-delivery', label: '交付中心', val: 100 },
        { value: '__org_unsplit__:L2:parent:org-l1-hq', label: '集团总部 · 直属 / 未拆分', val: 50 },
      ],
    );

    // 6b. Multi-table funnel stages (leads table -> deals table) + distinct_entity + cumulative_from_previous
    const leadsTable: TableDataset = {
      id: 'leads',
      label: 'Leads',
      defaultEntityKey: 'acctId',
      defaultValueField: 'estValue',
      rows: [
        { id: 'l1', acctId: 'A1', estValue: 100, orgId: 'org-l3-north' },
        { id: 'l2', acctId: 'A2', estValue: 200, orgId: 'org-l2-delivery' },
        { id: 'l3', acctId: 'A3', estValue: 80, orgId: 'org-l1-sales' },
        { id: 'l4', acctId: 'A4', estValue: 40, orgId: null },
        // Duplicate entity row in leads with different org to exercise distinct_entity conservation
        { id: 'l1b', acctId: 'A1', estValue: 50, orgId: 'org-l3-south' },
      ],
      schema: [
        {
          id: 'acctId',
          label: 'Account',
          type: 'string',
          role: 'identifier',
          format: 'text',
          isDimension: true,
          isMeasure: false,
          isEntityKey: true,
          isDateField: false,
        },
        {
          id: 'estValue',
          label: 'Est Value',
          type: 'number',
          role: 'measure',
          format: 'number',
          isDimension: false,
          isMeasure: true,
          isEntityKey: false,
          isDateField: false,
        },
        buildOrgColumnSchema(),
      ],
    };
    const dealsTable: TableDataset = {
      id: 'deals',
      label: 'Deals',
      defaultEntityKey: 'acctId',
      defaultValueField: 'dealValue',
      rows: [
        { id: 'd1', acctId: 'A1', dealValue: 140, orgId: 'org-l3-north' },
        { id: 'd2', acctId: 'A2', dealValue: 190, orgId: 'org-l2-delivery' },
        { id: 'd4', acctId: 'A4', dealValue: 35, orgId: '' },
        // Entity not present in leads -> filtered out by cumulative_from_previous
        { id: 'd5', acctId: 'A999', dealValue: 999, orgId: 'org-l3-east' },
      ],
      schema: [
        {
          id: 'acctId',
          label: 'Account',
          type: 'string',
          role: 'identifier',
          format: 'text',
          isDimension: true,
          isMeasure: false,
          isEntityKey: true,
          isDateField: false,
        },
        {
          id: 'dealValue',
          label: 'Deal Value',
          type: 'number',
          role: 'measure',
          format: 'number',
          isDimension: false,
          isMeasure: true,
          isEntityKey: false,
          isDateField: false,
        },
        {
          // Secondary stage omits inline nodes -> must inherit primary table's orgFieldGroup.nodes seamlessly
          id: 'orgId',
          label: 'Org',
          type: 'org_hierarchy',
          role: 'dimension',
          format: 'text',
          isDimension: true,
          isMeasure: false,
          isEntityKey: false,
          isDateField: false,
        },
      ],
    };

    for (const level of [1, 2, 3] as const) {
      const multiRes = evaluateFunnel(
        { leads: leadsTable, deals: dealsTable },
        {
          tableId: 'leads',
          entityKeyField: 'acctId',
          countMode: 'distinct_entity',
          valueField: null,
          valueAgg: 'sum',
          progressionMode: 'cumulative_from_previous',
          stages: [
            { id: 's-leads', label: 'Leads', tableId: 'leads', valueField: 'estValue', conditions: [] },
            { id: 's-deals', label: 'Deals', tableId: 'deals', valueField: 'dealValue', conditions: [] },
          ],
          breakdownDimension: 'orgId',
          breakdownOrgLevel: level,
          globalFilters: [],
          metricBasis: 'value',
        },
      );
      assertExactConservation(multiRes, `multi-table-distinct-cumulative-L${level}`);
      // Verify A999 was excluded by cumulative_from_previous
      assert.equal(multiRes.stages[0]!.count, 4);
      assert.equal(multiRes.stages[1]!.count, 3);
      assert.equal(multiRes.stages[1]!.value, 365);
    }

    // 6c. breakdownExcludeValues on org_hierarchy dimension (by node ID and by unsplit key)
    const excludedRes = evaluateFunnel(
      { pipeline: buildMixedDataset() },
      buildBaseConfig({
        breakdownOrgLevel: 1,
        breakdownExcludeValues: ['org-l1-ops', '__org_unsplit__:L1:unattributed'],
      }),
    );
    assert.deepEqual(
      excludedRes.breakdown.map((b) => b.value),
      ['org-l1-hq', 'org-l1-sales'],
    );
  });

  test('7. Non-org breakdown dimensions remain 100% unchanged (no orgGroup, valueOrder, rawKey, formatValue, excludeValues)', () => {
    const dataset = buildMixedDataset();
    const resDefault = evaluateFunnel(
      { pipeline: dataset },
      buildBaseConfig({
        breakdownDimension: 'channel',
        breakdownExcludeValues: ['Referral'],
      }),
    );
    const resWithOrgLevel = evaluateFunnel(
      { pipeline: dataset },
      buildBaseConfig({
        breakdownDimension: 'channel',
        breakdownOrgLevel: 3,
        unsplitOrgGroupLabel: 'ShouldBeIgnored',
        breakdownExcludeValues: ['Referral'],
      }),
    );

    assert.deepEqual(resDefault.breakdown, resWithOrgLevel.breakdown);
    assert.deepEqual(
      resDefault.breakdown.map((b) => ({
        value: b.value,
        label: b.label,
        rawKey: b.rawKey,
        orgGroup: b.orgGroup,
        topCount: b.stages[0]!.count,
      })),
      [
        { value: 'Direct', label: 'CH:Direct', rawKey: 'ch_direct', orgGroup: undefined, topCount: 7 },
        { value: 'Partner', label: 'CH:Partner', rawKey: 'ch_partner', orgGroup: undefined, topCount: 3 },
      ],
    );
  });
});
