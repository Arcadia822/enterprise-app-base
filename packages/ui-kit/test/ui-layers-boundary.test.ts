import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface LayerViolation {
  file: string;
  line: number;
  column: number;
  code: string;
  specifier: string;
  message: string;
}

interface LintSourceResult {
  violations: LayerViolation[];
  legacyAllowlistedCount: number;
}

interface ScanReport {
  ok: boolean;
  rootDir: string;
  strict: boolean;
  scannedFiles: number;
  violationCount: number;
  legacyAllowlistedCount: number;
  violations: LayerViolation[];
}

interface UiLayersGuardModule {
  classifyLayer: (relPath: string) => string | null;
  lintUiLayersSource: (
    content: string,
    relPath: string,
    options?: { strict?: boolean },
  ) => LintSourceResult;
  scanUiLayers: (rootDir?: string, options?: { strict?: boolean }) => ScanReport;
  LEGACY_UI_DEEP_IMPORT_ALLOWLIST: Map<string, Set<string>>;
}

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../..');
const GUARD_SCRIPT = path.join(REPO_ROOT, 'scripts/check-ui-layers.mjs');

async function loadGuardModule(): Promise<UiLayersGuardModule> {
  return (await import(pathToFileURL(GUARD_SCRIPT).href)) as UiLayersGuardModule;
}

function writeFixtureFile(rootDir: string, relPath: string, content: string): void {
  const fullPath = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf-8');
}

describe('3-Layer UI boundary static enforcer (scripts/check-ui-layers.mjs)', () => {
  test('1. classifyLayer maps UI layers accurately and ignores server/test paths', async () => {
    const { classifyLayer } = await loadGuardModule();

    assert.equal(classifyLayer('packages/ui-kit/src/arc/button/button.tsx'), 'ui-kit');
    assert.equal(classifyLayer('packages/bi-shell/src/AppShell.tsx'), 'bi-shell');
    assert.equal(classifyLayer('packages/app-shell/src/shell.ts'), 'app-shell');
    assert.equal(classifyLayer('domains/_template/web/TemplateWorkbenchApp.tsx'), 'domain-web');
    assert.equal(classifyLayer('domains/acme/web/pages/Overview.tsx'), 'domain-web');
    assert.equal(classifyLayer('apps/web/src/main.tsx'), 'app-web');
    assert.equal(classifyLayer('apps/status-page/src/main.tsx'), 'app-status-page');

    // Non-UI / server / test directories must not be classified as browser UI layers
    assert.equal(classifyLayer('domains/acme/api/routes.ts'), null);
    assert.equal(classifyLayer('domains/acme/contracts/index.ts'), null);
    assert.equal(classifyLayer('domains/acme/web/__tests__/mock.test.tsx'), null);
    assert.equal(classifyLayer('domains/acme/web/pages/Overview.spec.ts'), null);
    assert.equal(classifyLayer('apps/api/src/server.ts'), null);
    assert.equal(classifyLayer('packages/platform-core/src/index.ts'), null);
    assert.equal(classifyLayer('packages/ui-kit/test/ui-layers-boundary.test.ts'), null);
  });

  test('2. UI_LAYER_UPWARD_IMPORT blocks upward and domain imports in Layer 1 and Layer 2', async () => {
    const { lintUiLayersSource } = await loadGuardModule();

    // Positive: valid Layer 1 imports + comments/strings mentioning forbidden packages
    const cleanUiKit = `
      import React from 'react';
      import * as Dialog from '@radix-ui/react-dialog';
      import { Check } from 'lucide-react';
      import { motion } from 'motion/react';
      import type { Locale } from '@local-bi/contracts';
      import { clamp } from './lib/clamp.ts';
      // Comment mentioning '@local-bi/bi-shell' and 'domains/demo/web/App'
      export const note = "Never import @local-bi/platform-core in ui-kit";
      export { React, Dialog, Check, motion, clamp };
      export type { Locale };
    `;
    assert.equal(
      lintUiLayersSource(cleanUiKit, 'packages/ui-kit/src/arc/demo/demo.tsx').violations.length,
      0,
    );

    // Negative: all forbidden upward imports in Layer 1 (static, re-export, dynamic, require, import type, relative)
    const domainAppSpec = ['domains', 'demo', 'web', 'App.tsx'].join('/');
    const domainIndexSpec = ['domains', 'demo', 'web', 'index.tsx'].join('/');
    const badUiKit = [
      `import { AppShell } from '@local-bi/bi-shell/shell';`,
      `import { AppShellHost } from '@local-bi/app-shell/shell';`,
      `import { createServer } from '@local-bi/platform-core';`,
      `import { createDuckDb } from '@local-bi/analytics-core';`,
      `import { DemoApp } from '${domainAppSpec}';`,
      `import { leakShell } from '../../../../bi-shell/src/shell.ts';`,
      `import { leakDomain } from '../../../../../${domainAppSpec}';`,
      `export * from '@local-bi/bi-shell';`,
      `export type LeakType = import('@local-bi/analytics-core').QueryResult;`,
      `export const loadDyn = () => import('@local-bi/app-shell');`,
      `export const loadReq = () => require('@local-bi/platform-core/permissions');`,
    ].join('\n');
    const uiKitResult = lintUiLayersSource(badUiKit, 'packages/ui-kit/src/arc/demo/bad.tsx');
    assert.equal(uiKitResult.violations.length, 11);
    assert.ok(uiKitResult.violations.every((v) => v.code === 'UI_LAYER_UPWARD_IMPORT'));
    assert.ok(uiKitResult.violations.every((v) => v.line > 0 && v.column > 0));

    // Negative: Layer 2 (bi-shell / app-shell) must not import Layer 3 domains
    const badShell = [
      `import { DemoPlugin } from '${domainIndexSpec}';`,
      `import { OtherPlugin } from '../../../${domainIndexSpec}';`,
    ].join('\n');
    const biShellRes = lintUiLayersSource(badShell, 'packages/bi-shell/src/AppShell.tsx');
    assert.equal(biShellRes.violations.length, 2);
    assert.ok(biShellRes.violations.every((v) => v.code === 'UI_LAYER_UPWARD_IMPORT'));

    const appShellRes = lintUiLayersSource(badShell, 'packages/app-shell/src/index.ts');
    assert.equal(appShellRes.violations.length, 2);
    assert.ok(appShellRes.violations.every((v) => v.code === 'UI_LAYER_UPWARD_IMPORT'));
  });

  test('3. DOMAIN_DIRECT_BI_SHELL_IMPORT blocks direct @local-bi/bi-shell in domains and apps while allowing @local-bi/app-shell', async () => {
    const { lintUiLayersSource } = await loadGuardModule();

    // Positive: app-shell imports in domain and app-web, and bi-shell re-export inside packages/app-shell
    const cleanDomain = `
      import { AppShellHost, setShellBasePath } from '@local-bi/app-shell/shell';
      import { DataTablePageLayout } from '@local-bi/app-shell/layouts';
      import '@local-bi/app-shell/shell.css';
      export { AppShellHost, setShellBasePath, DataTablePageLayout };
    `;
    assert.equal(
      lintUiLayersSource(cleanDomain, 'domains/demo/web/pages/Home.tsx').violations.length,
      0,
    );
    assert.equal(lintUiLayersSource(cleanDomain, 'apps/web/src/main.tsx').violations.length, 0);
    assert.equal(
      lintUiLayersSource(
        `export * from '@local-bi/bi-shell/shell';`,
        'packages/app-shell/src/shell.ts',
      ).violations.length,
      0,
    );

    // Negative: direct bi-shell import in domains/*/web, apps/web/src, and apps/status-page/src
    // including template-literal dynamic import and Vite import.meta.glob
    const badBiShell = `
      import { setShellBasePath } from '@local-bi/bi-shell/shell';
      import { AppShell } from '@local-bi/bi-shell';
      import { leaked } from '../../../packages/bi-shell/src/shell.ts';
      export const lazy = () => import('@local-bi/bi-shell/layouts');
      export const tmpl = (sub: string) => import(\`@local-bi/bi-shell/\${sub}\`);
      export const globbed = import.meta.glob('../../../packages/bi-shell/src/**');
    `;
    for (const file of [
      'domains/demo/web/App.tsx',
      'apps/web/src/main.tsx',
      'apps/status-page/src/main.tsx',
    ]) {
      const res = lintUiLayersSource(badBiShell, file);
      assert.equal(res.violations.length, 6, `${file} must report all 6 direct bi-shell imports`);
      assert.ok(res.violations.every((v) => v.code === 'DOMAIN_DIRECT_BI_SHELL_IMPORT'));
    }
  });

  test('4. DOMAIN_BYPASS_SHELL_LAYOUT blocks shell-hoisted layouts from ui-kit in domains/*/web only', async () => {
    const { lintUiLayersSource } = await loadGuardModule();

    // Positive: canonical @local-bi/app-shell/layouts in domain, non-layout ui-kit exports, and bi-shell wrapper itself
    const cleanDomain = `
      import {
        DataTablePageLayout,
        EntityDetailPageLayout,
        InboxPageLayout,
      } from '@local-bi/app-shell/layouts';
      import { SingleLineCell } from '@local-bi/ui-kit';
      import type { EntityPropertyItem } from '@local-bi/ui-kit/arc/page-layouts';
      export { DataTablePageLayout, EntityDetailPageLayout, InboxPageLayout, SingleLineCell };
      export type { EntityPropertyItem };
    `;
    assert.equal(
      lintUiLayersSource(cleanDomain, 'domains/demo/web/pages/LedgerPage.tsx').violations.length,
      0,
    );

    const biShellWrapper = `
      import {
        DataTablePageLayout,
        EntityDetailPageLayout,
        InboxPageLayout,
      } from '@local-bi/ui-kit/arc/page-layouts';
      export { DataTablePageLayout, EntityDetailPageLayout, InboxPageLayout };
    `;
    assert.equal(
      lintUiLayersSource(biShellWrapper, 'packages/bi-shell/src/layouts.ts').violations.length,
      0,
    );

    // Negative: direct, aliased, barrel (including arc/index.ts), re-exported, namespace, and dynamic page-layout bypasses
    const badDomainLayouts = `
      import { DataTablePageLayout } from '@local-bi/ui-kit/arc/page-layouts';
      import { EntityDetailPageLayout as Detail } from '@local-bi/ui-kit/arc/page-layouts';
      import { InboxPageLayout } from '@local-bi/ui-kit';
      import { DataTablePageLayout as BarrelTable } from '@local-bi/ui-kit/arc';
      import { DataTablePageLayout as ArcIndexTable } from '@local-bi/ui-kit/arc/index.ts';
      import * as RawLayouts from '@local-bi/ui-kit/arc/page-layouts';
      import * as UI from '@local-bi/ui-kit';
      import * as Arc from '@local-bi/ui-kit/arc';
      export { InboxPageLayout as ReExportedInbox } from '@local-bi/ui-kit/arc/page-layouts';
      export const loadRaw = () => import('@local-bi/ui-kit/arc/page-layouts');
      export const loadBarrel = () => import('@local-bi/ui-kit');
    `;
    const res = lintUiLayersSource(badDomainLayouts, 'domains/demo/web/pages/BadLedger.tsx');
    const layoutViolations = res.violations.filter((v) => v.code === 'DOMAIN_BYPASS_SHELL_LAYOUT');
    assert.equal(layoutViolations.length, 11);
    assert.ok(
      res.violations.some(
        (v) => v.code === 'UI_DEEP_INTERNAL_PATH' && v.specifier === '@local-bi/ui-kit/arc/index.ts',
      ),
    );
  });

  test('5. DOMAIN_DIRECT_RADIX_IMPORT blocks @radix-ui/* in domains/*/web while allowing it in packages/ui-kit', async () => {
    const { lintUiLayersSource } = await loadGuardModule();

    // Positive: Radix inside ui-kit, and comments/strings inside domain
    assert.equal(
      lintUiLayersSource(
        `import * as Popover from '@radix-ui/react-popover'; export { Popover };`,
        'packages/ui-kit/src/arc/popover/popover.tsx',
      ).violations.length,
      0,
    );
    assert.equal(
      lintUiLayersSource(
        `
        import { ScrollArea } from '@local-bi/ui-kit/arc/scroll-area';
        // Do not import @radix-ui/react-dialog directly
        export const hint = "@radix-ui/react-dialog";
        export { ScrollArea };
        `,
        'domains/demo/web/components/Panel.tsx',
      ).violations.length,
      0,
    );

    // Negative: static, dynamic, and CommonJS Radix imports in domain
    const badRadix = `
      import * as Dialog from '@radix-ui/react-dialog';
      import { Root } from '@radix-ui/react-tooltip';
      export const dyn = () => import('@radix-ui/react-popover');
      export const cjs = () => require('@radix-ui/react-tabs');
    `;
    const res = lintUiLayersSource(badRadix, 'domains/demo/web/components/BadModal.tsx');
    assert.equal(res.violations.length, 4);
    assert.ok(res.violations.every((v) => v.code === 'DOMAIN_DIRECT_RADIX_IMPORT'));
  });

  test('6. UI_DEEP_INTERNAL_PATH blocks /arc/lib/ and raw .tsx leaves outside ui-kit and ratchets legacy allowlist', async () => {
    const { lintUiLayersSource } = await loadGuardModule();

    // Positive: public ui-kit entrypoints outside ui-kit, and internal paths inside ui-kit
    const cleanPublic = `
      import '@local-bi/ui-kit/arc/foundation.css';
      import { ScrollArea } from '@local-bi/ui-kit/arc/scroll-area';
      import { parseDateRange } from '@local-bi/ui-kit/arc/date-range-picker/utils';
      import { AgentRoutines } from '@local-bi/ui-kit/arc/blocks/agent-routines';
      import { FACTORY_THEMES } from '@local-bi/ui-kit/theme/factory-themes';
      import { SingleLineCell } from '@local-bi/ui-kit';
      export { ScrollArea, parseDateRange, AgentRoutines, FACTORY_THEMES, SingleLineCell };
    `;
    assert.equal(
      lintUiLayersSource(cleanPublic, 'domains/demo/web/pages/Clean.tsx').violations.length,
      0,
    );
    assert.equal(
      lintUiLayersSource(
        `import { clamp } from './arc/lib/clamp.ts'; import { Badge } from './arc/badge/badge.tsx'; export { clamp, Badge };`,
        'packages/ui-kit/src/internal.ts',
      ).violations.length,
      0,
    );

    // Negative: deep /arc/lib/, raw .tsx/.ts leaves (including query suffix and extensionless), /src/, and relative deep paths
    const badDeep = `
      import { motionTokens } from '@local-bi/ui-kit/arc/lib/motion-tokens.ts';
      import { ArcProvider } from '@local-bi/ui-kit/arc/lib/arc-provider';
      import { Badge } from '@local-bi/ui-kit/arc/badge/badge.tsx';
      import { BadgeNoExt } from '@local-bi/ui-kit/arc/badge/badge';
      import rawBadge from '@local-bi/ui-kit/arc/badge/badge.tsx?raw';
      import { rawUtil } from '@local-bi/ui-kit/arc/date-range-picker/date-range-utils.ts';
      import { rawTokens } from '@local-bi/ui-kit/arc/motion-tokens.ts';
      import { internal } from '@local-bi/ui-kit/src/index.ts';
      import { relLeak } from '../../../packages/ui-kit/src/arc/lib/clamp.ts';
      import { relLeafNoExt } from '../../../packages/ui-kit/src/arc/badge/badge';
    `;
    const res = lintUiLayersSource(badDeep, 'domains/demo/web/App.tsx');
    const deepViolations = res.violations.filter((v) => v.code === 'UI_DEEP_INTERNAL_PATH');
    assert.equal(deepViolations.length, 10);

    // Ratchet check on legacy-allowlisted file:
    // - Exact legacy entry is allowed in default mode and flagged in strict mode
    // - Any NEW deep import or query-suffixed variant fails even in default mode
    const legacySnippet = `
      import { Badge } from '@local-bi/ui-kit/arc/badge/badge.tsx';
      import { motionTokens } from '@local-bi/ui-kit/arc/lib/motion-tokens.ts';
      import rawBadge from '@local-bi/ui-kit/arc/badge/badge.tsx?raw';
    `;
    const defaultLegacy = lintUiLayersSource(
      legacySnippet,
      'packages/bi-shell/src/pages/ReportsPage.tsx',
    );
    assert.equal(defaultLegacy.legacyAllowlistedCount, 1);
    assert.equal(defaultLegacy.violations.length, 2);
    assert.deepEqual(
      defaultLegacy.violations.map((v) => v.specifier),
      ['@local-bi/ui-kit/arc/lib/motion-tokens.ts', '@local-bi/ui-kit/arc/badge/badge.tsx?raw'],
    );

    const strictLegacy = lintUiLayersSource(
      legacySnippet,
      'packages/bi-shell/src/pages/ReportsPage.tsx',
      { strict: true },
    );
    assert.equal(strictLegacy.legacyAllowlistedCount, 0);
    assert.equal(strictLegacy.violations.length, 3);

    // PermissionsPage.tsx was migrated to barrel imports and removed from the legacy allowlist
    const migratedPermissions = lintUiLayersSource(
      `import { Badge } from '@local-bi/ui-kit/arc/badge/badge.tsx';`,
      'packages/bi-shell/src/pages/PermissionsPage.tsx',
    );
    assert.equal(migratedPermissions.legacyAllowlistedCount, 0);
    assert.equal(migratedPermissions.violations.length, 1);
    assert.equal(migratedPermissions.violations[0]?.code, 'UI_DEEP_INTERNAL_PATH');
  });

  test('7. DOMAIN_RAW_SERVER_IMPORT blocks @local-bi/platform-core and server-only modules in browser layers', async () => {
    const { lintUiLayersSource } = await loadGuardModule();

    // Positive: browser @local-bi/analytics-core and same-domain contracts in web, plus platform-core in server api
    const cleanWeb = `
      import { registerDefaultDuckDbBundles } from '@local-bi/analytics-core';
      import { DEMO_CONST } from '../contracts/index.ts';
      export { registerDefaultDuckDbBundles, DEMO_CONST };
    `;
    assert.equal(
      lintUiLayersSource(cleanWeb, 'domains/demo/web/pages/Analytics.tsx').violations.length,
      0,
    );
    assert.equal(
      lintUiLayersSource(
        `import { createPlatformServer } from '@local-bi/platform-core'; export { createPlatformServer };`,
        'domains/demo/api/records-store.ts',
      ).violations.length,
      0,
    );

    // Negative: platform-core, subpaths, analytics-core/server, relative platform-core, and relative domain api
    const badServer = `
      import { createPlatformServer } from '@local-bi/platform-core';
      import { evaluatePolicy } from '@local-bi/platform-core/permissions';
      import { createDuckDbNodeSlicePruner } from '@local-bi/analytics-core/server';
      import { leakedStore } from '../../../../packages/platform-core/src/index.ts';
      import { domainApiLeak } from '../../api/records-store.ts';
    `;
    const domainRes = lintUiLayersSource(badServer, 'domains/demo/web/pages/Admin.tsx');
    assert.equal(domainRes.violations.length, 5);
    assert.ok(domainRes.violations.every((v) => v.code === 'DOMAIN_RAW_SERVER_IMPORT'));

    const appWebRes = lintUiLayersSource(
      `import { createPlatformServer } from '@local-bi/platform-core';`,
      'apps/web/src/main.tsx',
    );
    assert.equal(appWebRes.violations.length, 1);
    assert.equal(appWebRes.violations[0]?.code, 'DOMAIN_RAW_SERVER_IMPORT');

    // Cross-domain isolation: importing sibling domain fails while same-domain relative imports pass
    const otherDomainPkg = ['@local-bi', 'domain-other'].join('/');
    const crossDomainBad = [
      `import { SiblingApp } from '../../other/web/App.tsx';`,
      `import { OtherPkg } from '${otherDomainPkg}';`,
      `export { SiblingApp, OtherPkg };`,
    ].join('\n');
    const crossRes = lintUiLayersSource(crossDomainBad, 'domains/demo/web/App.tsx');
    assert.equal(crossRes.violations.length, 2);
    assert.ok(crossRes.violations.every((v) => v.code === 'DOMAIN_CROSS_DOMAIN_IMPORT'));
  });

  test('8. CLI --root <dir> scans synthetic fixture trees accurately (pass, fail, --strict, --root=, invalid args)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-layers-enforcer-'));
    try {
      // Clean synthetic 3-layer workspace (including a legacy-allowlisted entry for --strict verification)
      writeFixtureFile(
        tmpRoot,
        'packages/ui-kit/src/arc/button/index.ts',
        `import * as Radix from '@radix-ui/react-dialog'; export const Button = Radix;`,
      );
      writeFixtureFile(
        tmpRoot,
        'packages/bi-shell/src/layouts.ts',
        `export { DataTablePageLayout } from '@local-bi/ui-kit/arc/page-layouts';`,
      );
      writeFixtureFile(
        tmpRoot,
        'packages/bi-shell/src/pages/ReportsPage.tsx',
        `import { Badge } from '@local-bi/ui-kit/arc/badge/badge.tsx'; export { Badge };`,
      );
      writeFixtureFile(
        tmpRoot,
        'packages/app-shell/src/shell.ts',
        `export * from '@local-bi/bi-shell/shell';`,
      );
      writeFixtureFile(
        tmpRoot,
        'apps/web/src/main.tsx',
        `import { AppShell, setShellBasePath } from '@local-bi/app-shell/shell'; export { AppShell, setShellBasePath };`,
      );
      writeFixtureFile(
        tmpRoot,
        'domains/demo/web/pages/Home.tsx',
        `
        import { DataTablePageLayout } from '@local-bi/app-shell/layouts';
        import { ScrollArea } from '@local-bi/ui-kit/arc/scroll-area';
        export { DataTablePageLayout, ScrollArea };
        `,
      );
      // Co-located test file mocking Radix must be ignored by layer scanner
      writeFixtureFile(
        tmpRoot,
        'domains/demo/web/__tests__/Home.test.tsx',
        `import * as Dialog from '@radix-ui/react-dialog'; export { Dialog };`,
      );
      // Server-side API file importing platform-core must NOT be flagged
      writeFixtureFile(
        tmpRoot,
        'domains/demo/api/routes.ts',
        `import { createServer } from '@local-bi/platform-core'; export { createServer };`,
      );

      const cleanCli = spawnSync(process.execPath, [GUARD_SCRIPT, `--root=${tmpRoot}`, '--json'], {
        encoding: 'utf-8',
      });
      assert.equal(cleanCli.status, 0, `Clean fixture must exit 0: ${cleanCli.stderr}`);
      const cleanReport = JSON.parse(cleanCli.stdout) as ScanReport;
      assert.equal(cleanReport.ok, true);
      assert.equal(cleanReport.scannedFiles, 6);
      assert.equal(cleanReport.violationCount, 0);
      assert.equal(cleanReport.legacyAllowlistedCount, 1);

      // --strict must fail on the legacy-allowlisted deep import
      const strictCli = spawnSync(
        process.execPath,
        [GUARD_SCRIPT, '--root', tmpRoot, '--strict', '--json'],
        { encoding: 'utf-8' },
      );
      assert.equal(strictCli.status, 1, '--strict CLI run must fail on legacy deep imports');
      const strictReport = JSON.parse(strictCli.stdout) as ScanReport;
      assert.equal(strictReport.ok, false);
      assert.equal(strictReport.strict, true);
      assert.equal(strictReport.legacyAllowlistedCount, 0);
      assert.equal(strictReport.violationCount, 1);
      assert.equal(strictReport.violations[0]?.code, 'UI_DEEP_INTERNAL_PATH');

      // Inject one violation for every single rule code
      writeFixtureFile(
        tmpRoot,
        'packages/ui-kit/src/bad-upward.ts',
        `import { AppShell } from '@local-bi/app-shell/shell'; export { AppShell };`,
      );
      writeFixtureFile(
        tmpRoot,
        'apps/web/src/bad-bishell.ts',
        `import { setShellBasePath } from '@local-bi/bi-shell/shell'; export { setShellBasePath };`,
      );
      writeFixtureFile(
        tmpRoot,
        'domains/demo/web/pages/BadAll.tsx',
        `
        import { DataTablePageLayout } from '@local-bi/ui-kit/arc/page-layouts';
        import * as Dialog from '@radix-ui/react-dialog';
        import { motionTokens } from '@local-bi/ui-kit/arc/lib/motion-tokens.ts';
        import { createPlatformServer } from '@local-bi/platform-core';
        export { DataTablePageLayout, Dialog, motionTokens, createPlatformServer };
        `,
      );

      const failCli = spawnSync(process.execPath, [GUARD_SCRIPT, '--root', tmpRoot, '--json'], {
        encoding: 'utf-8',
      });
      assert.equal(failCli.status, 1, 'Violating fixture must exit 1');
      const failReport = JSON.parse(failCli.stdout) as ScanReport;
      assert.equal(failReport.ok, false);
      assert.equal(failReport.violationCount, 6);
      const codes = new Set(failReport.violations.map((v) => v.code));
      assert.deepEqual(
        codes,
        new Set([
          'UI_LAYER_UPWARD_IMPORT',
          'DOMAIN_DIRECT_BI_SHELL_IMPORT',
          'DOMAIN_BYPASS_SHELL_LAYOUT',
          'DOMAIN_DIRECT_RADIX_IMPORT',
          'UI_DEEP_INTERNAL_PATH',
          'DOMAIN_RAW_SERVER_IMPORT',
        ]),
      );

      // Invalid --root must exit 1 cleanly
      const invalidRootCli = spawnSync(
        process.execPath,
        [GUARD_SCRIPT, '--root', path.join(tmpRoot, 'does-not-exist'), '--json'],
        { encoding: 'utf-8' },
      );
      assert.equal(invalidRootCli.status, 1);
      assert.equal(JSON.parse(invalidRootCli.stderr).ok, false);

      // Missing --root value followed by another flag must reject cleanly
      const missingRootValCli = spawnSync(
        process.execPath,
        [GUARD_SCRIPT, '--root', '--json'],
        { encoding: 'utf-8' },
      );
      assert.equal(missingRootValCli.status, 1);
      assert.match(missingRootValCli.stderr, /--root requires a directory path/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('9. Real repository passes node scripts/check-ui-layers.mjs with exit 0 and apps/web/src/main.tsx uses @local-bi/app-shell/shell', () => {
    const mainTsx = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/src/main.tsx'), 'utf-8');
    assert.match(mainTsx, /setShellBasePath[\s\S]*from ['"]@local-bi\/app-shell\/shell['"]/);
    assert.doesNotMatch(mainTsx, /@local-bi\/bi-shell/);

    const appShellTs = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/app-shell/src/shell.ts'),
      'utf-8',
    );
    assert.match(appShellTs, /export \* from ['"]@local-bi\/bi-shell\/shell['"]/);

    const cli = spawnSync(process.execPath, [GUARD_SCRIPT, '--json'], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
    });
    assert.equal(cli.status, 0, `Real repo check must exit 0:\n${cli.stderr}\n${cli.stdout}`);
    const report = JSON.parse(cli.stdout) as ScanReport;
    assert.equal(report.ok, true);
    assert.equal(report.violationCount, 0);
    assert.ok(report.scannedFiles > 0, 'Must scan repository UI source files');
  });
});
