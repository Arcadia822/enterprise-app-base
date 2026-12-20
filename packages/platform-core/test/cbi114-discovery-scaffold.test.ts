import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createPlatformServer } from '../src/index.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SCAFFOLD_CLI = join(REPO_ROOT, 'scripts', 'scaffold-domain.mjs');
const VERIFY_SPI_CLI = join(REPO_ROOT, 'scripts', 'verify-domain-spi.mjs');

function runBunScript(scriptPath: string, args: readonly string[]) {
  return spawnSync('bun', [scriptPath, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  });
}

describe('CBI-114 Minimal Non-BI Domain SPI, Auto-Discovery & Self-Registering Scaffold', () => {
  test('minimal non-BI domain (0 slices, 0 bitable_schema, 0 batch gates) passes verify:spi and boots platform server', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi114-minimal-nonbi-'));
    try {
      const domainsDir = join(tmpRoot, 'domains');
      const domainDir = join(domainsDir, 'crm-oltp');
      symlinkSync(join(REPO_ROOT, 'domains', '_template', 'node_modules'), join(tmpRoot, 'node_modules'), 'dir');

      const scaffoldProc = runBunScript(SCAFFOLD_CLI, [
        '--domain-id',
        'crm-oltp',
        '--display-zh',
        '客户协同系统',
        '--display-en',
        'CRM Workspace',
        '--target-dir',
        domainDir,
        '--minimal',
        '--json',
      ]);
      assert.equal(
        scaffoldProc.status,
        0,
        `Minimal scaffold failed: ${scaffoldProc.stderr || scaffoldProc.stdout}`,
      );
      const scaffoldReceipt = JSON.parse(scaffoldProc.stdout.trim()) as {
        readonly ok: boolean;
        readonly minimal: boolean;
        readonly domainId: string;
        readonly registration: { readonly manualEditsRequired: number };
      };
      assert.equal(scaffoldReceipt.ok, true);
      assert.equal(scaffoldReceipt.minimal, true);
      assert.equal(scaffoldReceipt.domainId, 'crm-oltp');
      assert.equal(scaffoldReceipt.registration.manualEditsRequired, 0);
      assert.equal(existsSync(join(domainDir, 'tsconfig.json')), true);
      const minimalTsconfig = JSON.parse(readFileSync(join(domainDir, 'tsconfig.json'), 'utf-8')) as {
        readonly extends: string;
        readonly include: readonly string[];
      };
      assert.equal(minimalTsconfig.extends, '../../tsconfig.base.json');
      assert.deepEqual(minimalTsconfig.include, ['src', 'api', 'web']);

      // 1. Passes full 3-tier SPI verifier with etl/pack.py having zero bitable_schema & zero slices
      const spiProc = runBunScript(VERIFY_SPI_CLI, ['--domain-dir', domainDir, '--json']);
      assert.equal(spiProc.status, 0, `SPI verify failed: ${spiProc.stdout || spiProc.stderr}`);
      const spiReport = JSON.parse(spiProc.stdout.trim()) as {
        readonly ok: boolean;
        readonly domains: ReadonlyArray<{
          readonly ok: boolean;
          readonly tiers: {
            readonly manifest: { readonly ok: boolean };
            readonly web: { readonly ok: boolean };
            readonly api: { readonly ok: boolean };
            readonly etl: { readonly ok: boolean; readonly skipped?: boolean };
          };
        }>;
      };
      assert.equal(spiReport.ok, true);
      assert.equal(spiReport.domains[0]?.tiers.manifest.ok, true);
      assert.equal(spiReport.domains[0]?.tiers.web.ok, true);
      assert.equal(spiReport.domains[0]?.tiers.api.ok, true);
      assert.equal(spiReport.domains[0]?.tiers.etl.ok, true);

      // 2. Auto-discovered by Web Vite config and API domain registry with zero manual edits
      const { discoverWebDomains, resolveActiveWebDomain } = await import(
        '../../../apps/web/vite.config.ts'
      );
      const { discoverApiDomainManifests, resolveApiDomainExtensionAsync } = await import(
        '../../../apps/api/src/domain-registry.ts'
      );
      const webDomains = discoverWebDomains(domainsDir);
      assert.equal(webDomains.some((d) => d.domainId === 'crm-oltp'), true);
      assert.equal(resolveActiveWebDomain('crm-oltp', domainsDir).domainId, 'crm-oltp');

      const apiDomains = discoverApiDomainManifests(domainsDir);
      assert.equal(apiDomains.some((d) => d.domainId === 'crm-oltp'), true);
      const apiExt = await resolveApiDomainExtensionAsync('crm-oltp', { domainsRoot: domainsDir });
      assert.equal(apiExt.domainId, 'crm-oltp');
      assert.equal(apiExt.slices, undefined);

      // 3. Boots createPlatformServer with zero slices cleanly
      const server = createPlatformServer({
        domainExtension: apiExt,
        lakeRoot: join(tmpRoot, 'lake'),
      });
      await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
      try {
        const addr = server.address();
        assert.ok(addr && typeof addr !== 'string');
        const healthRes = await fetch(`http://127.0.0.1:${addr.port}/healthz`);
        assert.equal(healthRes.status, 200);
        const healthJson = (await healthRes.json()) as { readonly domainId: string };
        assert.equal(healthJson.domainId, 'crm-oltp');
      } finally {
        await new Promise<void>((res) => server.close(() => res()));
      }

      // 4. Even when etl/pack.py is completely absent for a zero-slice non-BI app, verify:spi still passes
      rmSync(join(domainDir, 'etl'), { recursive: true, force: true });
      const noEtlSpiProc = runBunScript(VERIFY_SPI_CLI, ['--domain-dir', domainDir, '--json']);
      assert.equal(
        noEtlSpiProc.status,
        0,
        `SPI verify without etl/pack.py failed: ${noEtlSpiProc.stdout || noEtlSpiProc.stderr}`,
      );
      const noEtlReport = JSON.parse(noEtlSpiProc.stdout.trim()) as {
        readonly ok: boolean;
        readonly domains: ReadonlyArray<{
          readonly tiers: { readonly etl: { readonly ok: boolean; readonly skipped?: boolean } };
        }>;
      };
      assert.equal(noEtlReport.ok, true);
      assert.equal(noEtlReport.domains[0]?.tiers.etl.ok, true);
      assert.equal(noEtlReport.domains[0]?.tiers.etl.skipped, true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('scaffold-domain.mjs --dry-run and temp-repo scaffold auto-wire apps/*/package.json with zero manual edits', async () => {
    const fakeRepo = mkdtempSync(join(tmpdir(), 'cbi114-fake-repo-'));
    try {
      mkdirSync(join(fakeRepo, 'apps', 'web'), { recursive: true });
      mkdirSync(join(fakeRepo, 'apps', 'api'), { recursive: true });
      mkdirSync(join(fakeRepo, 'domains'), { recursive: true });

      const initialWebPkg = {
        name: '@local-bi/web',
        dependencies: { '@local-bi/contracts': 'workspace:*' },
      };
      const initialApiPkg = {
        name: '@local-bi/api',
        dependencies: { '@local-bi/contracts': 'workspace:*' },
      };
      const webPkgPath = join(fakeRepo, 'apps', 'web', 'package.json');
      const apiPkgPath = join(fakeRepo, 'apps', 'api', 'package.json');
      writeFileSync(webPkgPath, `${JSON.stringify(initialWebPkg, null, 2)}\n`, 'utf-8');
      writeFileSync(apiPkgPath, `${JSON.stringify(initialApiPkg, null, 2)}\n`, 'utf-8');

      // Dry-run must perform ZERO writes to target domain directory or apps/*/package.json
      const dryRunProc = runBunScript(SCAFFOLD_CLI, [
        '--domain-id',
        'billing-ops',
        '--repo-root',
        fakeRepo,
        '--dry-run',
        '--json',
      ]);
      assert.equal(dryRunProc.status, 0, dryRunProc.stderr || dryRunProc.stdout);
      const dryReceipt = JSON.parse(dryRunProc.stdout.trim()) as {
        readonly ok: boolean;
        readonly dryRun: boolean;
        readonly registration: {
          readonly manualEditsRequired: number;
          readonly autoDiscovered: readonly string[];
          readonly workspaceDeps: ReadonlyArray<{
            readonly file: string;
            readonly packageName: string;
            readonly status: string;
          }>;
        };
      };
      assert.equal(dryReceipt.ok, true);
      assert.equal(dryReceipt.dryRun, true);
      assert.equal(dryReceipt.registration.manualEditsRequired, 0);
      assert.ok(dryReceipt.registration.autoDiscovered.length >= 5);
      assert.deepEqual(
        dryReceipt.registration.workspaceDeps.map((d) => ({ file: d.file, status: d.status })),
        [
          { file: 'apps/web/package.json', status: 'planned' },
          { file: 'apps/api/package.json', status: 'planned' },
        ],
      );
      assert.equal(existsSync(join(fakeRepo, 'domains', 'billing-ops')), false);
      assert.deepEqual(JSON.parse(readFileSync(webPkgPath, 'utf-8')), initialWebPkg);
      assert.deepEqual(JSON.parse(readFileSync(apiPkgPath, 'utf-8')), initialApiPkg);

      // Real scaffold writes domain + auto-wires both apps/*/package.json
      const realProc = runBunScript(SCAFFOLD_CLI, [
        '--domain-id',
        'billing-ops',
        '--repo-root',
        fakeRepo,
        '--json',
      ]);
      assert.equal(realProc.status, 0, realProc.stderr || realProc.stdout);
      const realReceipt = JSON.parse(realProc.stdout.trim()) as {
        readonly ok: boolean;
        readonly registration: {
          readonly workspaceDeps: ReadonlyArray<{ readonly file: string; readonly status: string }>;
        };
      };
      assert.equal(realReceipt.ok, true);
      assert.deepEqual(
        realReceipt.registration.workspaceDeps.map((d) => ({ file: d.file, status: d.status })),
        [
          { file: 'apps/web/package.json', status: 'added' },
          { file: 'apps/api/package.json', status: 'added' },
        ],
      );

      const updatedWebPkg = JSON.parse(readFileSync(webPkgPath, 'utf-8')) as {
        readonly dependencies: Record<string, string>;
      };
      const updatedApiPkg = JSON.parse(readFileSync(apiPkgPath, 'utf-8')) as {
        readonly dependencies: Record<string, string>;
      };
      assert.equal(updatedWebPkg.dependencies['@local-bi/domain-billing-ops'], 'workspace:*');
      assert.equal(updatedApiPkg.dependencies['@local-bi/domain-billing-ops'], 'workspace:*');

      // Re-running wiring is idempotent
      const { wireWorkspaceRegistration } = (await import(pathToFileURL(SCAFFOLD_CLI).href)) as {
        readonly wireWorkspaceRegistration: (opts: {
          readonly domainId: string;
          readonly packageName: string;
          readonly targetDir: string;
          readonly repoRoot: string;
          readonly dryRun: boolean;
        }) => {
          readonly workspaceDeps: ReadonlyArray<{ readonly status: string }>;
        };
      };
      const secondWire = wireWorkspaceRegistration({
        domainId: 'billing-ops',
        packageName: '@local-bi/domain-billing-ops',
        targetDir: join(fakeRepo, 'domains', 'billing-ops'),
        repoRoot: fakeRepo,
        dryRun: false,
      });
      assert.deepEqual(
        secondWire.workspaceDeps.map((d) => d.status),
        ['unchanged', 'unchanged'],
      );

      // Generated domain passes verify:spi cleanly
      const spiProc = runBunScript(VERIFY_SPI_CLI, [
        '--domain-dir',
        join(fakeRepo, 'domains', 'billing-ops'),
        '--json',
      ]);
      assert.equal(spiProc.status, 0, spiProc.stdout || spiProc.stderr);

      // Nested target directory must not wire workspace dependencies
      const nestedWire = wireWorkspaceRegistration({
        domainId: 'nested-ops',
        packageName: '@local-bi/domain-nested-ops',
        targetDir: join(fakeRepo, 'domains', 'sub', 'nested-ops'),
        repoRoot: fakeRepo,
        dryRun: false,
      });
      assert.deepEqual(
        nestedWire.workspaceDeps.map((d) => d.status),
        ['skipped_external_target', 'skipped_external_target'],
      );
    } finally {
      rmSync(fakeRepo, { recursive: true, force: true });
    }
  });

  test('auto-discovery fails closed on duplicate domainId and safely ignores malformed siblings & escaping symlinks', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi114-discovery-sec-'));
    try {
      const domainsDir = join(tmpRoot, 'domains');
      const outsideDir = join(tmpRoot, 'outside-domain');
      mkdirSync(join(domainsDir, 'alpha', 'web'), { recursive: true });
      mkdirSync(join(domainsDir, 'alpha', 'api'), { recursive: true });
      mkdirSync(join(domainsDir, 'broken-json', 'web'), { recursive: true });
      mkdirSync(join(domainsDir, 'broken-json', 'api'), { recursive: true });
      mkdirSync(join(outsideDir, 'web'), { recursive: true });
      mkdirSync(join(outsideDir, 'api'), { recursive: true });

      const validManifest = JSON.stringify({
        domainId: 'alpha-app',
        displayName: { zh: 'Alpha', en: 'Alpha' },
        defaultRoute: 'overview',
      });
      writeFileSync(join(domainsDir, 'alpha', 'domain.manifest.json'), validManifest);
      writeFileSync(join(domainsDir, 'alpha', 'web', 'index.tsx'), 'export const p = {};\n');
      writeFileSync(join(domainsDir, 'alpha', 'api', 'index.ts'), 'export const a = {};\n');

      // Malformed sibling JSON MUST fail loud in API domain discovery (CARBON-S2-022)
      writeFileSync(join(domainsDir, 'broken-json', 'domain.manifest.json'), '{not-json');
      writeFileSync(join(domainsDir, 'broken-json', 'web', 'index.tsx'), 'export const p = {};\n');
      writeFileSync(join(domainsDir, 'broken-json', 'api', 'index.ts'), 'export const a = {};\n');

      // Symlink escaping domainsRoot should be ignored
      writeFileSync(
        join(outsideDir, 'domain.manifest.json'),
        JSON.stringify({
          domainId: 'escaped-app',
          displayName: { zh: 'Escaped', en: 'Escaped' },
          defaultRoute: 'overview',
        }),
      );
      writeFileSync(join(outsideDir, 'web', 'index.tsx'), 'export const p = {};\n');
      writeFileSync(join(outsideDir, 'api', 'index.ts'), 'export const a = {};\n');
      symlinkSync(outsideDir, join(domainsDir, 'escaped-link'));

      const { discoverWebDomains } = await import('../../../apps/web/vite.config.ts');
      const { discoverApiDomainManifests } = await import('../../../apps/api/src/domain-registry.ts');

      assert.throws(
        () => discoverApiDomainManifests(domainsDir),
        /Malformed domain manifest JSON/i,
      );

      // Remove malformed sibling so remaining discovery + escaping symlink + duplicate checks run
      rmSync(join(domainsDir, 'broken-json'), { recursive: true, force: true });

      assert.deepEqual(
        discoverWebDomains(domainsDir).map((d) => d.domainId),
        ['alpha-app'],
      );
      assert.deepEqual(
        discoverApiDomainManifests(domainsDir).map((d) => d.domainId),
        ['alpha-app'],
      );

      // Duplicate domainId across two directories must fail closed
      mkdirSync(join(domainsDir, 'beta', 'web'), { recursive: true });
      mkdirSync(join(domainsDir, 'beta', 'api'), { recursive: true });
      writeFileSync(join(domainsDir, 'beta', 'domain.manifest.json'), validManifest);
      writeFileSync(join(domainsDir, 'beta', 'web', 'index.tsx'), 'export const p = {};\n');
      writeFileSync(join(domainsDir, 'beta', 'api', 'index.ts'), 'export const a = {};\n');

      assert.throws(() => discoverWebDomains(domainsDir), /Duplicate domainId "alpha-app"/);
      assert.throws(() => discoverApiDomainManifests(domainsDir), /Duplicate domainId "alpha-app"/);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
