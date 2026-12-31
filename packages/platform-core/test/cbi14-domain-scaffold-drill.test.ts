import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SCAFFOLD_CLI = join(REPO_ROOT, 'scripts', 'scaffold-domain.mjs');
const VERIFY_SPI_CLI = join(REPO_ROOT, 'scripts', 'verify-domain-spi.mjs');

interface ScaffoldDomainModule {
  readonly validateScaffoldDomainId: (rawDomainId: string) => string;
  readonly buildReplacementTokens: (
    domainId: string,
    options?: { readonly displayZh?: string; readonly displayEn?: string },
  ) => {
    readonly domainId: string;
    readonly snakeId: string;
    readonly upperSnake: string;
    readonly pascalName: string;
    readonly camelName: string;
    readonly shortName: string;
    readonly displayZh: string;
    readonly displayEn: string;
    readonly packageName: string;
    readonly storagePrefix: string;
  };
  readonly scaffoldDomain: (options: {
    readonly domainId: string;
    readonly displayZh?: string;
    readonly displayEn?: string;
    readonly targetDir?: string;
    readonly minimal?: boolean;
    readonly withAnalytics?: boolean;
    readonly dryRun?: boolean;
    readonly overwrite?: boolean;
  }) => {
    readonly ok: boolean;
    readonly dryRun: boolean;
    readonly minimal: boolean;
    readonly mode: string;
    readonly totalLines: number;
    readonly domainId: string;
    readonly targetDir: string;
    readonly fileCount: number;
  };
}

async function loadScaffoldModule(): Promise<ScaffoldDomainModule> {
  return (await import(pathToFileURL(SCAFFOLD_CLI).href)) as ScaffoldDomainModule;
}

function runBunScript(scriptPath: string, args: readonly string[]) {
  return spawnSync('bun', [scriptPath, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  });
}

describe('CBI-14 Domain Scaffold CLI & Isolated Domain-Switch Drill', () => {
  test('--dry-run creates zero files on disk and returns planned manifest and tokens', async () => {
    const { buildReplacementTokens } = await loadScaffoldModule();
    const parentTmp = mkdtempSync(join(tmpdir(), 'cbi14-dryrun-'));
    try {
      const targetDir = join(parentTmp, 'inventory-pulse');
      const beforeEntries = readdirSync(parentTmp);

      const proc = runBunScript(SCAFFOLD_CLI, [
        '--domain-id',
        'inventory-pulse',
        '--display-zh',
        '库存脉冲域',
        '--display-en',
        'Inventory Pulse',
        '--target-dir',
        targetDir,
        '--with-analytics',
        '--dry-run',
        '--json',
      ]);

      assert.equal(proc.status, 0, `Expected exit 0, got ${proc.status}: ${proc.stderr}`);
      const afterEntries = readdirSync(parentTmp);
      assert.deepEqual(afterEntries, beforeEntries);
      assert.equal(existsSync(targetDir), false);

      const receipt = JSON.parse(proc.stdout.trim()) as {
        readonly ok: boolean;
        readonly dryRun: boolean;
        readonly domainId: string;
        readonly targetDir: string;
        readonly fileCount: number;
        readonly tokens: {
          readonly domainId: string;
          readonly snakeId: string;
          readonly upperSnake: string;
          readonly pascalName: string;
          readonly camelName: string;
          readonly packageName: string;
          readonly storagePrefix: string;
          readonly displayZh: string;
          readonly displayEn: string;
        };
        readonly files: ReadonlyArray<{ readonly source: string; readonly target: string }>;
      };

      assert.equal(receipt.ok, true);
      assert.equal(receipt.dryRun, true);
      assert.equal(receipt.domainId, 'inventory-pulse');
      assert.equal(receipt.targetDir, targetDir);
      assert.equal(receipt.tokens.snakeId, 'inventory_pulse');
      assert.equal(receipt.tokens.upperSnake, 'INVENTORY_PULSE');
      assert.equal(receipt.tokens.pascalName, 'InventoryPulse');
      assert.equal(receipt.tokens.camelName, 'inventoryPulse');
      assert.equal(receipt.tokens.storagePrefix, 'inventory_pulse_bi');
      assert.equal(receipt.tokens.displayZh, '库存脉冲域');
      assert.equal(receipt.tokens.displayEn, 'Inventory Pulse');
      assert.ok(receipt.fileCount >= 20);
      assert.ok(receipt.files.some((f) => f.target === 'domain.manifest.json'));
      assert.ok(receipt.files.some((f) => f.target === 'web/InventoryPulseWorkbenchPages.tsx'));
      assert.ok(receipt.files.some((f) => f.target === 'web/InventoryPulseWorkbench.module.css'));
      assert.ok(receipt.files.some((f) => f.target === 'web/analytics/inventory-pulse-schemas.ts'));
      assert.ok(receipt.files.some((f) => f.target === 'tests/inventory-pulse-spi.test.ts'));
      assert.ok(receipt.files.some((f) => f.target === 'tests/test_inventory_pulse_etl.py'));

      const directTokens = buildReplacementTokens('inventory-pulse', {
        displayZh: '库存脉冲域',
        displayEn: 'Inventory Pulse',
      });
      assert.equal(directTokens.pascalName, 'InventoryPulse');
      assert.equal(directTokens.camelName, 'inventoryPulse');
    } finally {
      rmSync(parentTmp, { recursive: true, force: true });
    }
  });

  test('invalid --domain-id fails closed with non-zero exit code and zero writes', async () => {
    const { validateScaffoldDomainId } = await loadScaffoldModule();
    const parentTmp = mkdtempSync(join(tmpdir(), 'cbi14-invalid-id-'));
    try {
      const invalidIds = [
        '_template',
        'template-demo',
        'platform',
        'core',
        'OpsTickets',
        'ops_tickets',
        '../evil',
        'a/b',
        'a\\b',
        'x',
        '1starts-with-digit',
        '-starts-with-dash',
        'ops-',
        'a--b',
        'ops-tickets-',
      ];

      for (const badId of invalidIds) {
        assert.throws(() => validateScaffoldDomainId(badId));

        const targetDir = join(parentTmp, 'candidate-target');
        const proc = runBunScript(SCAFFOLD_CLI, [
          '--domain-id',
          badId,
          '--target-dir',
          targetDir,
          '--json',
        ]);
        assert.notEqual(proc.status, 0, `Expected non-zero exit for "${badId}"`);
        assert.equal(existsSync(targetDir), false, `Expected zero writes for "${badId}"`);
      }

      const ctrlProc = runBunScript(SCAFFOLD_CLI, [
        '--domain-id',
        'valid-slug',
        '--display-en',
        'Bad\nLabel',
        '--target-dir',
        join(parentTmp, 'should-not-exist'),
        '--json',
      ]);
      assert.notEqual(ctrlProc.status, 0);
      assert.equal(existsSync(join(parentTmp, 'should-not-exist')), false);

      const regularFileTarget = join(parentTmp, 'existing-file');
      writeFileSync(regularFileTarget, 'occupied', 'utf-8');
      const fileTargetProc = runBunScript(SCAFFOLD_CLI, [
        '--domain-id',
        'valid-slug',
        '--target-dir',
        regularFileTarget,
        '--json',
      ]);
      assert.notEqual(fileTargetProc.status, 0);
      assert.equal(readFileSync(regularFileTarget, 'utf-8'), 'occupied');
      rmSync(regularFileTarget, { force: true });

      assert.deepEqual(readdirSync(parentTmp), []);
    } finally {
      rmSync(parentTmp, { recursive: true, force: true });
    }
  });

  test('full --drill --with-analytics --domain-id ops-tickets --json succeeds end-to-end and cleans up temp dir', () => {
    const proc = runBunScript(SCAFFOLD_CLI, [
      '--drill',
      '--with-analytics',
      '--domain-id',
      'ops-tickets',
      '--json',
    ]);

    assert.equal(proc.status, 0, `Drill failed (status ${proc.status}): ${proc.stderr || proc.stdout}`);
    const receipt = JSON.parse(proc.stdout.trim()) as {
      readonly ok: boolean;
      readonly domainId: string;
      readonly tempDir: string;
      readonly cleanedUp: boolean;
      readonly steps: ReadonlyArray<{ readonly step: string; readonly ok: boolean }>;
      readonly boundaries: { readonly ok: boolean; readonly violations: readonly string[] };
      readonly spi: {
        readonly ok: boolean;
        readonly forbidLegacyReconcile: boolean;
        readonly tiers: { readonly manifest: boolean; readonly web: boolean; readonly api: boolean; readonly etl: boolean };
      };
      readonly etl: {
        readonly ok: boolean;
        readonly activeRows: number;
        readonly gatesPassed: boolean;
        readonly gateNames: readonly string[];
        readonly activeVersion: string;
      };
      readonly api: {
        readonly ok: boolean;
        readonly domainId: string;
        readonly activeVersion: string;
        readonly manifestSlices: readonly string[];
        readonly drilldownRowCount: number;
        readonly mcpTools: readonly string[];
        readonly mcpSummaryRowCount: number;
        readonly mcpReadOnly: boolean;
      };
      readonly web: {
        readonly ok: boolean;
        readonly domainId: string;
        readonly navItemCount: number;
        readonly ssrHtmlBytes: number;
      };
    };

    assert.equal(receipt.ok, true);
    assert.equal(receipt.domainId, 'ops-tickets');
    assert.equal(receipt.cleanedUp, true);
    assert.equal(existsSync(receipt.tempDir), false);

    assert.equal(receipt.boundaries.ok, true);
    assert.deepEqual(receipt.boundaries.violations, []);

    assert.equal(receipt.spi.ok, true);
    assert.equal(receipt.spi.forbidLegacyReconcile, true);
    assert.deepEqual(receipt.spi.tiers, {
      manifest: true,
      web: true,
      api: true,
      etl: true,
    });

    assert.equal(receipt.etl.ok, true);
    assert.equal(receipt.etl.gatesPassed, true);
    assert.ok(receipt.etl.activeRows > 0);
    assert.equal(receipt.etl.activeVersion, 'drill-v1');
    assert.ok(!receipt.etl.gateNames.includes('gate5_reconciliation'));
    assert.ok(receipt.etl.gateNames.includes('ops_tickets_synthetic_consistency'));

    assert.equal(receipt.api.ok, true);
    assert.equal(receipt.api.domainId, 'ops-tickets');
    assert.equal(receipt.api.activeVersion, 'drill-v1');
    assert.ok(receipt.api.manifestSlices.includes('summary_cube'));
    assert.ok(receipt.api.manifestSlices.includes('row_detail'));
    assert.ok(receipt.api.drilldownRowCount > 0);
    assert.ok(receipt.api.mcpTools.includes('query_ops_tickets_summary'));
    assert.ok(receipt.api.mcpTools.includes('list_ops_tickets_records'));
    assert.ok(receipt.api.mcpSummaryRowCount > 0);
    assert.equal(receipt.api.mcpReadOnly, true);

    assert.equal(receipt.web.ok, true);
    assert.equal(receipt.web.domainId, 'ops-tickets');
    assert.ok(receipt.web.navItemCount >= 3);
    assert.ok(receipt.web.ssrHtmlBytes > 100);
  });

  test('negative SPI tampering rejects readOnly: false and getter readOnly() fail-closed', async () => {
    const { scaffoldDomain } = await loadScaffoldModule();
    const tmpFalse = mkdtempSync(join(tmpdir(), 'cbi14-tamper-ro-false-'));
    const tmpGetter = mkdtempSync(join(tmpdir(), 'cbi14-tamper-ro-getter-'));

    try {
      const domainDirFalse = join(tmpFalse, 'forbidden-ro-false');
      scaffoldDomain({ domainId: 'forbidden-ro-false', targetDir: domainDirFalse, withAnalytics: true });
      const mcpToolsFalsePath = join(domainDirFalse, 'api', 'mcp-tools.ts');
      const origFalse = readFileSync(mcpToolsFalsePath, 'utf-8');
      assert.ok(origFalse.includes('readOnly: true,'));
      writeFileSync(
        mcpToolsFalsePath,
        origFalse.replace('readOnly: true,', 'readOnly: false,'),
        'utf-8',
      );

      const procFalse = runBunScript(VERIFY_SPI_CLI, ['--domain-dir', domainDirFalse, '--json']);
      assert.notEqual(procFalse.status, 0, 'Expected readOnly: false tampering to exit non-zero');
      const reportFalse = JSON.parse(procFalse.stdout.trim()) as {
        readonly ok: boolean;
        readonly domains: ReadonlyArray<{
          readonly ok: boolean;
          readonly tiers: { readonly api: { readonly ok: boolean; readonly issues: ReadonlyArray<{ readonly code: string }> } };
        }>;
      };
      assert.equal(reportFalse.ok, false);
      assert.equal(reportFalse.domains[0]?.tiers.api.ok, false);
      assert.ok(
        reportFalse.domains[0]?.tiers.api.issues.some((i) => i.code === 'MCP_TOOL_READONLY_REQUIRED'),
      );

      const domainDirGetter = join(tmpGetter, 'forbidden-ro-getter');
      scaffoldDomain({ domainId: 'forbidden-ro-getter', targetDir: domainDirGetter, withAnalytics: true });
      const mcpToolsGetterPath = join(domainDirGetter, 'api', 'mcp-tools.ts');
      const origGetter = readFileSync(mcpToolsGetterPath, 'utf-8');
      writeFileSync(
        mcpToolsGetterPath,
        origGetter.replace('readOnly: true,', 'get readOnly() { return true; },'),
        'utf-8',
      );

      const procGetter = runBunScript(VERIFY_SPI_CLI, ['--domain-dir', domainDirGetter, '--json']);
      assert.notEqual(procGetter.status, 0, 'Expected getter readOnly() tampering to exit non-zero');
      const reportGetter = JSON.parse(procGetter.stdout.trim()) as {
        readonly ok: boolean;
        readonly domains: ReadonlyArray<{
          readonly ok: boolean;
          readonly tiers: { readonly api: { readonly ok: boolean; readonly issues: ReadonlyArray<{ readonly code: string }> } };
        }>;
      };
      assert.equal(reportGetter.ok, false);
      assert.equal(reportGetter.domains[0]?.tiers.api.ok, false);
      assert.ok(
        reportGetter.domains[0]?.tiers.api.issues.some((i) => i.code === 'MCP_TOOL_READONLY_REQUIRED'),
      );
    } finally {
      rmSync(tmpFalse, { recursive: true, force: true });
      rmSync(tmpGetter, { recursive: true, force: true });
    }
  });

  test('negative Gate 5 accounting tampering rejects injected run_gate5_reconciliation hook fail-closed', async () => {
    const { scaffoldDomain } = await loadScaffoldModule();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi14-tamper-gate5-'));
    try {
      const domainDir = join(tmpRoot, 'forbidden-bi-pack');
      scaffoldDomain({ domainId: 'forbidden-bi-pack', targetDir: domainDir, withAnalytics: true });

      const packPath = join(domainDir, 'etl', 'pack.py');
      const origPack = readFileSync(packPath, 'utf-8');
      const tamperedPack = origPack.replace(
        '    def render_daily_reports(',
        [
          '    def run_gate5_reconciliation(self, ctx: LakeContext) -> GateOutcome:',
          '        return GateOutcome(gate_name="gate5_reconciliation", passed=True, detail="tampered")',
          '',
          '    def render_daily_reports(',
        ].join('\n'),
      );
      assert.notEqual(tamperedPack, origPack, 'Expected pack.py injection point to match');
      writeFileSync(packPath, tamperedPack, 'utf-8');

      const proc = runBunScript(VERIFY_SPI_CLI, ['--domain-dir', domainDir, '--json']);
      assert.notEqual(proc.status, 0, 'Expected run_gate5_reconciliation tampering to exit non-zero');
      const report = JSON.parse(proc.stdout.trim()) as {
        readonly ok: boolean;
        readonly domains: ReadonlyArray<{
          readonly ok: boolean;
          readonly forbidLegacyReconcile: boolean;
          readonly tiers: { readonly etl: { readonly ok: boolean; readonly issues: ReadonlyArray<{ readonly code: string }> } };
        }>;
      };
      assert.equal(report.ok, false);
      assert.equal(report.domains[0]?.forbidLegacyReconcile, true);
      assert.equal(report.domains[0]?.tiers.etl.ok, false);
      assert.ok(
        report.domains[0]?.tiers.etl.issues.some(
          (i) => i.code === 'ETL_FORBIDDEN_LEGACY_RECONCILE_HOOK',
        ),
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('special characters in display labels escape cleanly across JSON, TS, and Python without corrupting syntax or SPI', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi14-special-labels-'));
    try {
      const domainDir = join(tmpRoot, 'acme-ops');
      const trickyEn = 'Acme\'s "Ops" {1+1}';
      const trickyZh = '艾克米"运维\'{1+1}域';

      const proc = runBunScript(SCAFFOLD_CLI, [
        '--domain-id',
        'acme-ops',
        '--display-zh',
        trickyZh,
        '--display-en',
        trickyEn,
        '--target-dir',
        domainDir,
        '--with-analytics',
        '--json',
      ]);
      assert.equal(proc.status, 0, `Expected exit 0: ${proc.stderr || proc.stdout}`);

      const manifest = JSON.parse(readFileSync(join(domainDir, 'domain.manifest.json'), 'utf-8')) as {
        readonly displayName: { readonly zh: string; readonly en: string };
      };
      assert.equal(manifest.displayName.en, trickyEn);
      assert.equal(manifest.displayName.zh, trickyZh);

      const schemaJson = JSON.parse(readFileSync(join(domainDir, 'etl', 'schema.json'), 'utf-8')) as {
        readonly organization: { readonly company_name_en: string; readonly company_name_zh: string };
      };
      assert.equal(schemaJson.organization.company_name_en, `${trickyEn} (Synthetic)`);

      const spiProc = runBunScript(VERIFY_SPI_CLI, ['--domain-dir', domainDir, '--json']);
      assert.equal(spiProc.status, 0, `SPI failed: ${spiProc.stdout || spiProc.stderr}`);

      const pyReportProc = spawnSync(
        'python3',
        [
          '-c',
          [
            'import importlib.util, json, sys',
            'from pathlib import Path',
            'from local_bi_etl_core import PipelineRunner',
            'from pipeline.domain_registry import load_domain_pack_from_dir',
            'domain_dir = Path(sys.argv[1])',
            'pack = load_domain_pack_from_dir(domain_dir)',
            'spec = importlib.util.spec_from_file_location("acme_ops_etl_fixtures", domain_dir / "etl" / "fixtures.py")',
            'assert spec is not None and spec.loader is not None',
            'mod = importlib.util.module_from_spec(spec)',
            'spec.loader.exec_module(mod)',
            'source_dir = Path(sys.argv[4])',
            'mod.generate_acme_ops_synthetic_fixtures(source_dir)',
            'report = PipelineRunner(pack).run_local(source_dir=source_dir, lake_root=Path(sys.argv[2]), data_version="lbl-v1", dry_run=True)',
            'assert report.gates_passed is True',
            'assert report.report_count == 2',
            'assert all(sys.argv[3] in r.title for r in report.reports)',
            'print(json.dumps({"ok": True, "titles": [r.title for r in report.reports]}))',
          ].join('\n'),
          domainDir,
          join(tmpRoot, 'lake'),
          trickyEn,
          join(tmpRoot, 'source'),
        ],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            PYTHONPATH: [
              join(REPO_ROOT, 'packages', 'feishu-bitable', 'src'),
              join(REPO_ROOT, 'services', 'etl-core', 'src'),
              join(REPO_ROOT, 'services', 'pipeline', 'src'),
              REPO_ROOT,
            ].join(':'),
          },
          encoding: 'utf-8',
        },
      );
      assert.equal(
        pyReportProc.status,
        0,
        `Python report rendering failed: ${pyReportProc.stderr || pyReportProc.stdout}`,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('external --domain-dir spoofing legacy domainId still fails closed on run_gate5_reconciliation', async () => {
    const { scaffoldDomain } = await loadScaffoldModule();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi14-spoof-legacy-id-'));
    try {
      const domainDir = join(tmpRoot, 'spoofed-legacy');
      scaffoldDomain({ domainId: 'spoofed-legacy', targetDir: domainDir, withAnalytics: true });

      const legacyDomainId = ['cloud', 'wise'].join('');
      const manifestPath = join(domainDir, 'domain.manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
      manifest.domainId = legacyDomainId;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');

      const packPath = join(domainDir, 'etl', 'pack.py');
      const origPack = readFileSync(packPath, 'utf-8');
      const tamperedPack = origPack
        .replace('domain_id = "spoofed-legacy"', `domain_id = "${legacyDomainId}"`)
        .replace(
          '    def render_daily_reports(',
          [
            '    def run_gate5_reconciliation(self, ctx: LakeContext) -> GateOutcome:',
            '        return GateOutcome(gate_name="gate5_reconciliation", passed=True, detail="spoofed")',
            '',
            '    def render_daily_reports(',
          ].join('\n'),
        );
      writeFileSync(packPath, tamperedPack, 'utf-8');

      const proc = runBunScript(VERIFY_SPI_CLI, ['--domain-dir', domainDir, '--json']);
      assert.notEqual(proc.status, 0, 'Expected spoofed external domainId with Gate 5 hook to exit non-zero');
      const report = JSON.parse(proc.stdout.trim()) as {
        readonly ok: boolean;
        readonly domains: ReadonlyArray<{
          readonly forbidLegacyReconcile: boolean;
          readonly tiers: { readonly etl: { readonly ok: boolean; readonly issues: ReadonlyArray<{ readonly code: string }> } };
        }>;
      };
      assert.equal(report.ok, false);
      assert.equal(report.domains[0]?.forbidLegacyReconcile, true);
      assert.equal(report.domains[0]?.tiers.etl.ok, false);
      assert.ok(
        report.domains[0]?.tiers.etl.issues.some(
          (i) => i.code === 'ETL_FORBIDDEN_LEGACY_RECONCILE_HOOK',
        ),
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
