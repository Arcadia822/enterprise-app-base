import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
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
  'packages/mcp-bridge/package.json',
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

  test('turbo.json configures cached typecheck, build, and lint:ox tasks', () => {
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
    expect(turbo.tasks.build?.outputs).toContain('dist/**');
    expect(turbo.tasks['lint:ox']).toBeDefined();
  });

  test('oxlint and oxfmt config files are valid JSON and root scripts are wired', () => {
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
    expect(rootPkg.scripts['lint:ox']).toContain('oxlint --config .oxlintrc.json');
    expect(rootPkg.scripts['format:check']).toContain('oxfmt --config .oxfmtrc.json --check');
    expect(rootPkg.scripts['format:write']).toContain('oxfmt --config .oxfmtrc.json --write');
    expect(rootPkg.scripts['verify:foundation']).toContain('pnpm run lint:ox');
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
