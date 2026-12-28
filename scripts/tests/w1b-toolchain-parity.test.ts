import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const WORKSPACE_PACKAGE_JSONS = [
  'package.json',
  'packages/analytics-core/package.json',
  'packages/app-shell/package.json',
  'packages/bi-shell/package.json',
  'packages/contracts/package.json',
  'packages/i18n/package.json',
  'packages/logs/package.json',
  'packages/mcp-bridge/package.json',
  'packages/notifications/package.json',
  'packages/platform-core/package.json',
  'packages/ui-kit/package.json',
  'apps/api/package.json',
  'apps/status-page/package.json',
  'apps/web/package.json',
  'domains/_template/package.json',
] as const;

describe('W1b: pnpm catalog, Turborepo, and Oxlint/Oxfmt base toolchain', () => {
  test('pnpm-workspace.yaml defines catalog and all workspace package.json files consume catalog: for external deps', () => {
    const workspaceYaml = readFileSync(path.join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf-8');
    expect(workspaceYaml).toContain('\ncatalog:\n');
    expect(workspaceYaml).toContain('turbo:');
    expect(workspaceYaml).toContain('oxlint:');
    expect(workspaceYaml).toContain('oxfmt:');
    expect(workspaceYaml).not.toContain('minimumReleaseAgeExclude');

    for (const rel of WORKSPACE_PACKAGE_JSONS) {
      const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, rel), 'utf-8')) as Record<
        string,
        Record<string, string> | undefined
      >;
      for (const section of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
        const deps = pkg[section];
        if (!deps) continue;
        for (const [name, spec] of Object.entries(deps)) {
          if (name.startsWith('@local-bi/')) {
            expect(spec).toBe('workspace:*');
          } else {
            expect(spec, `${rel} -> ${section}.${name}`).toBe('catalog:');
          }
        }
      }
    }
  });

  test('turbo.json configures cached typecheck, build, and live lint:ox tasks across all workspace packages', () => {
    const turbo = JSON.parse(readFileSync(path.join(REPO_ROOT, 'turbo.json'), 'utf-8')) as {
      tasks: Record<string, { dependsOn?: string[]; env?: string[]; outputs?: string[] }>;
      globalDependencies?: string[];
    };
    expect(turbo.globalDependencies).toContain('tsconfig.base.json');
    expect(turbo.globalDependencies).toContain('.oxlintrc.json');
    expect(turbo.tasks.typecheck?.dependsOn).toContain('^typecheck');
    expect(turbo.tasks.build?.dependsOn).toContain('^build');
    expect(turbo.tasks.build?.dependsOn).toContain('typecheck');
    expect(turbo.tasks.build?.env).toContain('VITE_*');
    expect(turbo.tasks.build?.env).toContain('BI_DOMAINS_DIR');
    expect(turbo.tasks.build?.outputs).toContain('dist/**');
    expect(turbo.tasks['lint:ox']).toBeDefined();

    const dryRun = spawnSync(
      path.join(REPO_ROOT, 'node_modules', '.bin', 'turbo'),
      ['run', 'lint:ox', '--dry-run=json'],
      { cwd: REPO_ROOT, encoding: 'utf-8' },
    );
    expect(dryRun.status).toBe(0);
    const discoveredPkgNames: string[] = [];
    for (const group of ['packages', 'apps', 'domains'] as const) {
      const groupDir = path.join(REPO_ROOT, group);
      if (!existsSync(groupDir)) continue;
      for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const manifestPath = path.join(groupDir, entry.name, 'package.json');
        if (!existsSync(manifestPath)) continue;
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
          name?: string;
          scripts?: Record<string, string>;
        };
        if (manifest.name && manifest.scripts?.['lint:ox']) {
          discoveredPkgNames.push(manifest.name);
        }
      }
    }

    const parsed = JSON.parse(dryRun.stdout) as {
      tasks: Array<{ taskId: string; command: string }>;
    };
    expect(parsed.tasks.length).toBe(discoveredPkgNames.length);
    const taskIds = new Set(parsed.tasks.map((task) => task.taskId));
    for (const pkgName of discoveredPkgNames) {
      expect(taskIds.has(`${pkgName}#lint:ox`), `Missing Turbo lint:ox task for ${pkgName}`).toBe(
        true,
      );
    }
    for (const task of parsed.tasks) {
      expect(task.command, `Turbo lint:ox task ${task.taskId} must not be <NONEXISTENT>`).not.toBe(
        '<NONEXISTENT>',
      );
      expect(task.command).toContain('oxlint');
    }
  });

  test('oxlint and oxfmt config files are valid JSON, root scripts are wired, and format:write guards shared */src', () => {
    const oxlintCfg = JSON.parse(readFileSync(path.join(REPO_ROOT, '.oxlintrc.json'), 'utf-8')) as {
      categories?: Record<string, string>;
      ignorePatterns?: string[];
    };
    expect(oxlintCfg.categories?.correctness).toBe('error');
    expect(oxlintCfg.ignorePatterns).toContain('.turbo/**');

    const oxfmtCfg = JSON.parse(readFileSync(path.join(REPO_ROOT, '.oxfmtrc.json'), 'utf-8')) as {
      singleQuote?: boolean;
      semi?: boolean;
      printWidth?: number;
      trailingComma?: string;
      ignorePatterns?: string[];
    };
    expect(oxfmtCfg.singleQuote).toBe(true);
    expect(oxfmtCfg.semi).toBe(true);
    expect(oxfmtCfg.printWidth).toBe(100);
    expect(oxfmtCfg.trailingComma).toBe('all');
    expect(oxfmtCfg.ignorePatterns).toContain('.turbo/**');

    const rootPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8')) as {
      packageManager?: string;
      devEngines?: { packageManager?: { name?: string; version?: string } };
      scripts: Record<string, string>;
    };
    const hasPm =
      Boolean(rootPkg.packageManager?.startsWith('pnpm@')) ||
      rootPkg.devEngines?.packageManager?.name === 'pnpm';
    expect(hasPm).toBe(true);
    expect(rootPkg.scripts['typecheck:workspace']).toBe('turbo run typecheck');
    expect(rootPkg.scripts['build:all']).toBe('turbo run build');
    expect(rootPkg.scripts['lint:ox']).toBe('turbo run lint:ox');
    expect(rootPkg.scripts['format:check']).toBe('node scripts/run-oxfmt.mjs --check');
    expect(rootPkg.scripts['format:write']).toBe('node scripts/run-oxfmt.mjs --write');
    expect(rootPkg.scripts['verify:foundation']).toContain('pnpm run lint:ox');

    // Unguarded repo-wide format:write, ancestor dirs, globs, and shared */src writes must fail closed (exit 2)
    const unguardedWrite = spawnSync('node', ['scripts/run-oxfmt.mjs', '--write'], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
    });
    expect(unguardedWrite.status).toBe(2);

    for (const blockedTarget of [
      'packages/contracts/src/index.ts',
      'packages/logs/src/index.ts',
      'packages/ui-kit',
      'apps/web',
      'packages/*/src',
      '.',
    ]) {
      const blockedWrite = spawnSync('node', ['scripts/run-oxfmt.mjs', '--write', blockedTarget], {
        cwd: REPO_ROOT,
        encoding: 'utf-8',
      });
      expect(blockedWrite.status, `Expected exit 2 for --write ${blockedTarget}`).toBe(2);
    }
  });

  test('.turbo is excluded from .gitignore, .dockerignore, cleanliness audit, and leakage scanner', () => {
    const gitignore = readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf-8');
    const dockerignore = readFileSync(path.join(REPO_ROOT, '.dockerignore'), 'utf-8');
    const cleanliness = readFileSync(
      path.join(REPO_ROOT, 'scripts/audit-base-cleanliness.mjs'),
      'utf-8',
    );
    const leakage = readFileSync(path.join(REPO_ROOT, 'scripts/check-no-prod-leakage.py'), 'utf-8');

    expect(gitignore.split(/\r?\n/)).toContain('.turbo');
    expect(dockerignore.split(/\r?\n/)).toContain('.turbo');
    expect(cleanliness).toContain("'.turbo'");
    expect(leakage).toContain('".turbo"');
  });
});
