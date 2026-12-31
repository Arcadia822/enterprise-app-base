import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentFilename = fileURLToPath(import.meta.url);
const currentDirname = path.dirname(currentFilename);
const REPO_ROOT = path.resolve(currentDirname, '..', '..');

const tempDirs: string[] = [];

function makeTempFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-base-lint-fixture-'));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf-8');
  }
  return dir;
}

function runScriptJson(scriptRel: string, rootDir: string) {
  const res = spawnSync('node', [path.join(REPO_ROOT, scriptRel), '--root', rootDir, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  });
  return {
    status: res.status,
    stderr: res.stderr,
    report: JSON.parse(res.stdout) as {
      ok: boolean;
      scannedFiles: number;
      violationCount: number;
      exemptionCount?: number;
      violations: Array<{ file: string; line: number; code: string; message: string }>;
      exemptions?: Array<{ file: string; line: number; code?: string; reason: string }>;
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('CI parallel grouping, path pruning, and Turbo caching', () => {
  test('.github/workflows/ci.yml parses cleanly, defines parallel jobs, caches, path pruning, and preserves security invariants', () => {
    const ciPath = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
    const raw = readFileSync(ciPath, 'utf-8');
    expect(raw).not.toContain('/tmp/');
    expect(raw).not.toContain('/Users/');
    expect(raw).not.toContain('/home/');

    const ci = Bun.YAML.parse(raw) as Record<string, any>;

    expect(ci.permissions?.contents).toBe('read');
    expect(ci.concurrency?.['cancel-in-progress']).toBe(true);
    expect(ci.env?.KUBECONFIG).toBe('/dev/null');
    expect(ci.env?.CONTROL_PLANE_DRIVER).toBe('memory');
    expect(ci.env?.COOKIE_SECURE).toBe('false');
    expect(ci.env?.CERBOS_MODE).toBe('v3');
    expect(ci.env?.REPORT_SCHEDULER_ENABLED).toBe('false');
    expect(ci.env?.NO_PROXY).toBe('127.0.0.1,localhost');
    expect(ci.env?.PNPM_STORE_DIR).toBe('.pnpm-store');
    expect(ci.env?.TURBO_CACHE_DIR).toBe('.turbo');
    expect(ci.env?.UV_CACHE_DIR).toBe('.uv-cache');

    // Path-filter job exists and runs full matrix on non-PR pushes / root config changes
    const changesJob = ci.jobs?.changes;
    expect(changesJob).toBeDefined();
    expect(changesJob.outputs?.ts).toBeDefined();
    expect(changesJob.outputs?.py).toBeDefined();
    expect(changesJob.outputs?.boundary).toBeDefined();
    expect(changesJob.outputs?.web_build).toBeDefined();
    const filterScript = String(
      changesJob.steps.find((s: any) => s.id === 'filter')?.run ?? '',
    );
    expect(filterScript).toContain('GITHUB_EVENT_NAME');
    expect(filterScript).toContain('pnpm-lock.yaml');
    expect(filterScript).toContain('.github/workflows/ci.yml');
    expect(filterScript).toContain('services/*');
    expect(filterScript).toContain('packages/ui-kit/*');

    const parallelJobs: Record<string, { output: string; cmd: string }> = {
      'ci-ts-quality': {
        output: 'ts',
        cmd: 'pnpm run typecheck:workspace && pnpm run lint:ox',
      },
      'ci-ts-tests': {
        output: 'ts',
        cmd: 'pnpm run test:ts',
      },
      'ci-py-tests': {
        output: 'py',
        cmd: 'pnpm run test:py',
      },
      'ci-boundary-gates': {
        output: 'boundary',
        cmd: 'pnpm run check:boundaries',
      },
      'ci-web-builds': {
        output: 'web_build',
        cmd: 'VITE_BI_DOMAIN=template-demo pnpm run build:web && pnpm run build:status-page',
      },
    };

    for (const [jobName, spec] of Object.entries(parallelJobs)) {
      const job = ci.jobs?.[jobName];
      expect(job, `Missing parallel job ${jobName}`).toBeDefined();
      expect(job.needs).toBe('changes');
      expect(job.if).toBe(`needs.changes.outputs.${spec.output} == 'true'`);
      expect(job['runs-on']).toBe('ubuntu-latest');
      const runCommands = (job.steps ?? [])
        .map((s: any) => String(s.run ?? ''))
        .join('\n');
      expect(runCommands).toContain(spec.cmd);
    }

    // Verify pnpm store, .turbo, and uv caches are configured
    expect(raw).toContain('path: .pnpm-store');
    expect(raw).toContain('path: .turbo');
    expect(raw).toContain('path: .uv-cache');
    expect(raw).toContain('astral-sh/setup-uv');

    // No privileged self-hosted deploy tags
    expect(raw).not.toContain('local-deploy');
  });

  test('turbo.json defines clean cache and inputs settings across tasks', () => {
    const turbo = JSON.parse(readFileSync(path.join(REPO_ROOT, 'turbo.json'), 'utf-8')) as {
      globalDependencies: string[];
      tasks: Record<string, { cache?: boolean; inputs?: string[]; outputs?: string[]; dependsOn?: string[] }>;
    };
    expect(turbo.globalDependencies).toContain('tsconfig.base.json');
    expect(turbo.globalDependencies).toContain('.oxlintrc.json');
    expect(turbo.globalDependencies).toContain('.oxfmtrc.json');
    expect(turbo.tasks.typecheck.cache).toBe(true);
    expect(turbo.tasks.build.cache).toBe(true);
    expect(turbo.tasks['lint:ox'].cache).toBe(true);
    expect(turbo.tasks.test.cache).toBe(true);
    expect(turbo.tasks.test.dependsOn).toContain('^build');
  });
});

describe('scripts/check-design-tokens.mjs', () => {
  test('passes on semantic tokens, theme files, benign mask-image alpha stops, zero durations, and low z-index', () => {
    const root = makeTempFixture({
      'packages/ui-kit/src/theme/theme.css': `.root { --surface: #ffffff; --ink: oklch(20% 0.02 250); }`,
      'packages/ui-kit/src/theme/factory-themes.css': `.t { --accent: rgb(10, 20, 30); }`,
      'packages/ui-kit/src/theme/foundation.css': `.f { --fg: hsl(0 0% 10%); }`,
      'packages/ui-kit/src/arc/demo/demo.module.css': `
        .box {
          color: var(--foreground);
          background: var(--surface);
          z-index: 2;
          transition: opacity var(--duration-fast) var(--ease-standard), transform 0ms ease;
          -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 10%, #000 90%, transparent 100%);
          mask-image: linear-gradient(to bottom, transparent 0, oklch(0% 0 0 / 1) 10%, transparent 100%);
          clip-path: url(#clip-mask);
        }
        .overlay {
          z-index: var(--z-modal);
          /* design-token-lint-ignore: intentional brand swatch for third-party mark */
          color: #5e6ad2;
        }
      `,
      'packages/ui-kit/src/arc/blocks/research-run/research-run.module.css': `
        .shimmer { animation: shimmer 2.2s linear infinite; }
      `,
      'packages/ui-kit/src/arc/demo/demo.tsx': `
        export function Demo() {
          return <div className="layout-card" data-tone="neutral">ok</div>;
        }
      `,
      'domains/sample/web/Sample.module.css': `
        .panel {
          border: 1px solid var(--border);
          transition: color var(--duration-standard) var(--ease-standard);
        }
      `,
    });

    const { status, report } = runScriptJson('scripts/check-design-tokens.mjs', root);
    expect(status).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.violationCount).toBe(0);
    expect(report.exemptionCount).toBe(2);
  });

  test('fails on raw color literals, Tailwind palette classes, z-index >= 10, hardcoded durations, and bare ignore comments', () => {
    const root = makeTempFixture({
      'packages/ui-kit/src/arc/bad/bad.module.css': `
        .a { color: #ff0000; }
        .b { background: rgba(12, 34, 56, 0.5); }
        .c { border-color: hsl(210, 50%, 40%); }
        .d { outline-color: oklch(60% 0.15 240); }
        .e { z-index: 42; }
        .f { transition: opacity 250ms ease; }
        .g { animation: pulse 1.2s ease-in-out infinite; }
        /* design-token-lint-ignore: todo */
        .h { z-index: 100; }
      `,
      'domains/sample/web/Bad.tsx': `
        export function Bad() {
          return <div className="bg-white text-slate-500 hover:bg-gray-100">bad</div>;
        }
      `,
    });

    const { status, report } = runScriptJson('scripts/check-design-tokens.mjs', root);
    expect(status).toBe(1);
    expect(report.ok).toBe(false);
    const codes = new Set(report.violations.map((v) => v.code));
    expect(codes.has('RAW_COLOR_LITERAL')).toBe(true);
    expect(codes.has('HARDCODED_Z_INDEX')).toBe(true);
    expect(codes.has('HARDCODED_MOTION_DURATION')).toBe(true);
    expect(codes.has('RAW_TAILWIND_COLOR_CLASS')).toBe(true);
    expect(codes.has('INVALID_EXEMPTION')).toBe(true);
    expect(report.violations.filter((v) => v.code === 'RAW_COLOR_LITERAL').length).toBe(4);
    expect(report.violations.filter((v) => v.code === 'RAW_TAILWIND_COLOR_CLASS').length).toBe(3);
  });
});

describe('scripts/check-ui-i18n.mjs', () => {
  test('passes on dynamic locale and excluded helper/test files', () => {
    const root = makeTempFixture({
      'packages/ui-kit/src/arc/lib/intl.ts': `export const f = new Intl.NumberFormat('en-US');`,
      'packages/ui-kit/src/lib/timezone.ts': `export const t = new Intl.DateTimeFormat('en-US');`,
      'packages/ui-kit/src/arc/widget/widget.test.ts': `export const x = (1).toLocaleString('zh-CN');`,
      'packages/ui-kit/src/arc/widget/widget.tsx': `
        export function Widget({ locale, n }: { locale: string; n: number }) {
          // Example in comment: new Intl.NumberFormat("en-US")
          const nf = new Intl.NumberFormat(locale);
          return <span>{nf.format(n)} {n.toLocaleString(locale)}</span>;
        }
      `,
    });

    const { status, report } = runScriptJson('scripts/check-ui-i18n.mjs', root);
    expect(status).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.violationCount).toBe(0);
  });

  test('fails on hardcoded Intl.* and toLocale* locale literals', () => {
    const root = makeTempFixture({
      'packages/ui-kit/src/arc/bad/bad.tsx': `
        const a = new Intl.NumberFormat('en-US');
        const b = new Intl.DateTimeFormat("zh-CN");
        const c = Intl.Collator('en');
        export function Bad({ n, d }: { n: number; d: Date }) {
          return <div>{a.format(n)} {b.format(d)} {c.compare('a', 'b')} {n.toLocaleString('zh-CN')} {d.toLocaleDateString('en-US')}</div>;
        }
      `,
    });

    const { status, report } = runScriptJson('scripts/check-ui-i18n.mjs', root);
    expect(status).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.violations.filter((v) => v.code === 'HARDCODED_INTL_LOCALE').length).toBe(3);
    expect(report.violations.filter((v) => v.code === 'HARDCODED_TO_LOCALE').length).toBe(2);
  });
});

describe('scripts/check-ui-copy-and-nav.mjs', () => {
  test('passes on current repository domains/_template with 0 violations', () => {
    const { status, report } = runScriptJson('scripts/check-ui-copy-and-nav.mjs', REPO_ROOT);
    expect(status).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.scannedFiles).toBeGreaterThan(0);
    expect(report.violationCount).toBe(0);
  });

  test('passes on clean domain fixture with concise <=4 CJK labels and distinct icons', () => {
    const root = makeTempFixture({
      'domains/good/web/index.tsx': `
        function HomeIcon() { return null; }
        function ListIcon() { return null; }
        export const plugin = {
          navigation: {
            defaultRoute: 'home',
            items: [
              { id: 'home', menuCode: 'home', label: { zh: '工作台', en: 'Home' }, icon: HomeIcon, order: 1 },
              { id: 'orders', menuCode: 'orders', label: { zh: '整改工单', en: 'Orders' }, icon: ListIcon, order: 2 },
            ],
          },
          shell: { routes: [] },
        };
      `,
      'domains/good/web/pages/GoodPage.tsx': `
        export function GoodPage() {
          return <button type="button">导出 CSV</button>;
        }
      `,
    });

    const { status, report } = runScriptJson('scripts/check-ui-copy-and-nav.mjs', root);
    expect(status).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.violationCount).toBe(0);
  });

  test('fails on forbidden AI filler, tech jargon, >4 CJK nav labels, missing icon, and duplicate /permissions nav item', () => {
    const root = makeTempFixture({
      'domains/bad/web/index.tsx': `
        function A() { return null; }
        export const plugin = {
          navigation: {
            defaultRoute: 'home',
            items: [
              { id: 'home', menuCode: 'home', label: { zh: '工作台与待办中心', en: 'Home' }, order: 1 },
              { id: 'permissions', menuCode: 'permissions', label: { zh: '权限管理', en: 'Permissions' }, icon: A, order: 2 },
              { id: 'perm-2', menuCode: 'permissions', label: { zh: '权限设置', en: 'Perm 2' }, icon: A, order: 3 },
            ],
          },
          shell: { features: { permissions: true }, routes: [] },
        };
      `,
      'domains/bad/web/pages/BadPage.tsx': `
        export function BadPage() {
          return (
            <div>
              <p>实时掌握业务动态，智能洞察风险，打造闭环并一键赋能</p>
              <p>全流程追踪，全面提升并赋能业务效率</p>
              <span>基于 Triple-Store 的 V3 权限引擎</span>
              <span>Canvas 防作弊与 UTF-8 BOM 合成测试身份</span>
            </div>
          );
        }
      `,
    });

    const { status, report } = runScriptJson('scripts/check-ui-copy-and-nav.mjs', root);
    expect(status).toBe(1);
    expect(report.ok).toBe(false);
    const codes = new Set(report.violations.map((v) => v.code));
    expect(codes.has('FORBIDDEN_AI_FILLER')).toBe(true);
    expect(codes.has('FORBIDDEN_TECH_JARGON')).toBe(true);
    expect(codes.has('NAV_LABEL_TOO_LONG')).toBe(true);
    expect(codes.has('MISSING_NAV_ICON')).toBe(true);
    expect(codes.has('DUPLICATE_PERMISSIONS_NAV_ITEM')).toBe(true);
    expect(report.violations.filter((v) => v.code === 'FORBIDDEN_AI_FILLER').length).toBe(7);
    expect(report.violations.filter((v) => v.code === 'FORBIDDEN_TECH_JARGON').length).toBe(5);
  });

  test('fails on permissions nav item when shell.features.permissions is explicitly true and detects defineNamespace nav label overflow', () => {
    const root = makeTempFixture({
      'domains/mapped/web/index.tsx': `
        const IDS = ['overview', 'permissions'] as const;
        const ICONS = { overview: () => null };
        const ns = defineNamespace({
          name: 'mapped',
          zh: { nav: { overview: '现场巡检与模板', permissions: '权限管理' } },
          en: { nav: { overview: 'Overview', permissions: 'Permissions' } },
        });
        export const plugin = {
          navigation: {
            defaultRoute: 'overview',
            items: IDS.map((id, i) => ({
              id,
              menuCode: id,
              label: { zh: ns.zh.nav[id], en: ns.en.nav[id] },
              icon: ICONS[id],
              order: i + 1,
            })),
          },
          shell: { features: { permissions: true }, routes: [] },
        };
      `,
    });

    const { status, report } = runScriptJson('scripts/check-ui-copy-and-nav.mjs', root);
    expect(status).toBe(1);
    const codes = new Set(report.violations.map((v) => v.code));
    expect(codes.has('NAV_LABEL_TOO_LONG')).toBe(true);
    expect(codes.has('MISSING_NAV_ICON')).toBe(true);
    expect(codes.has('DUPLICATE_PERMISSIONS_NAV_ITEM')).toBe(true);
  });
});
