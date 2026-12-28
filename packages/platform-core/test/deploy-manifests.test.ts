import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveAuthConfigFromEnv } from '../src/auth/config.ts';
import { resolveCerbosConfigFromEnv } from '../src/cerbos/config.ts';
import { resolveRuntimeEnv } from '../src/server/runtime-env.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../../..');

function parseSimpleConfigMapData(yamlText: string): Record<string, string> {
  const data: Record<string, string> = {};
  const lines = yamlText.split(/\r?\n/);
  let inData = false;
  let dataIndent = -1;

  for (const rawLine of lines) {
    if (/^\s*#/.test(rawLine) || rawLine.trim() === '') {
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (!inData) {
      if (trimmed === 'data:') {
        inData = true;
        dataIndent = indent;
      }
      continue;
    }

    if (indent <= dataIndent) {
      break;
    }

    const kvMatch = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(trimmed);
    if (!kvMatch) {
      continue;
    }
    const key = kvMatch[1]!;
    let value = kvMatch[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    data[key] = value;
  }

  return data;
}

function parseKustomizeConfigMaps(renderedYaml: string): Map<string, Record<string, string>> {
  const result = new Map<string, Record<string, string>>();
  const docs = renderedYaml.split(/^---\s*$/m);
  for (const doc of docs) {
    if (!/\bkind:\s*ConfigMap\b/.test(doc)) {
      continue;
    }
    const nameMatch = /^\s*name:\s*["']?([^\s"']+)["']?\s*$/m.exec(doc);
    if (!nameMatch) {
      continue;
    }
    result.set(nameMatch[1]!, parseSimpleConfigMapData(doc));
  }
  return result;
}

function listWorkspacePackageMembersFromYaml(): string[] {
  const wsYaml = readFileSync(join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8');
  const members = new Set<string>();
  for (const match of wsYaml.matchAll(/^\s*-\s*["']?([^"'\n]+)["']?\s*$/gm)) {
    const pattern = match[1]!.trim();
    if (pattern.endsWith('/*')) {
      const parentDir = pattern.slice(0, -2);
      const absParent = join(REPO_ROOT, parentDir);
      if (!existsSync(absParent)) {
        continue;
      }
      for (const entry of readdirSync(absParent)) {
        const entryPath = join(absParent, entry);
        if (statSync(entryPath).isDirectory() && existsSync(join(entryPath, 'package.json'))) {
          members.add(`${parentDir}/${entry}`);
        }
      }
    } else if (existsSync(join(REPO_ROOT, pattern, 'package.json'))) {
      members.add(pattern);
    }
  }
  return Array.from(members).sort();
}

function listLockfileImporters(): string[] {
  const lockText = readFileSync(join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8');
  // pnpm v12 emits a leading YAML document for packageManagerDependencies when
  // devEngines.packageManager / packageManager is declared; workspace importers live
  // in the final document's `importers:` section.
  const importersIdx = lockText.lastIndexOf('\nimporters:\n');
  assert.ok(importersIdx !== -1, 'pnpm-lock.yaml must contain an importers section');
  const afterImporters = lockText.slice(importersIdx + '\nimporters:\n'.length);
  const packagesIdx = afterImporters.indexOf('\npackages:\n');
  const block = packagesIdx === -1 ? afterImporters : afterImporters.slice(0, packagesIdx);

  const importers: string[] = [];
  for (const match of block.matchAll(/^  ([^\s:]+):$/gm)) {
    const key = match[1]!.replace(/^['"]|['"]$/g, '');
    if (key !== '.') {
      importers.push(key);
    }
  }
  return importers.sort();
}

function extractPreInstallCopySources(dockerfilePath: string): string[] {
  const content = readFileSync(dockerfilePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const sources: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^FROM\s+/i.test(line)) {
      sources.length = 0;
      continue;
    }
    if (/^RUN\b.*pnpm\s+install\b.*--frozen-lockfile/.test(line)) {
      break;
    }
    if (!/^COPY\s+/i.test(line)) {
      continue;
    }
    const tokens = line
      .replace(/^COPY\s+/i, '')
      .split(/\s+/)
      .filter((tok) => tok.length > 0 && !tok.startsWith('--'));
    if (tokens.length < 2) {
      continue;
    }
    // Last token is destination; all preceding tokens are build-context sources.
    for (const src of tokens.slice(0, -1)) {
      sources.push(src.replace(/^\.\//, '').replace(/\/+$/, ''));
    }
  }

  return sources;
}

function isPathCoveredByCopies(relFilePath: string, copySources: readonly string[]): boolean {
  const normalizedTarget = relFilePath.replace(/^\.\//, '').replace(/\/+$/, '');
  for (const src of copySources) {
    if (src === '.' || src === normalizedTarget) {
      return true;
    }
    if (normalizedTarget.startsWith(`${src}/`)) {
      return true;
    }
    if (src.includes('*')) {
      const pattern = new RegExp(
        `^${src
          .split('*')
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('[^/]+')}$`,
      );
      if (pattern.test(normalizedTarget)) {
        return true;
      }
    }
  }
  return false;
}

describe('deploy K8s ConfigMaps and Dockerfiles contract (CARBON-S2-005)', () => {
  test('K8s base and overlay ConfigMaps set valid CERBOS_RUNTIME_ENV accepted by API startup config', () => {
    const baseData = parseSimpleConfigMapData(
      readFileSync(join(REPO_ROOT, 'deploy/k8s/base/configmap.yaml'), 'utf8'),
    );
    const prodPatch = parseSimpleConfigMapData(
      readFileSync(join(REPO_ROOT, 'deploy/k8s/overlays/prod/configmap-patch.yaml'), 'utf8'),
    );
    const previewPatch = parseSimpleConfigMapData(
      readFileSync(join(REPO_ROOT, 'deploy/k8s/overlays/preview/configmap-patch.yaml'), 'utf8'),
    );

    // Regression guard: legacy invalid values must still be rejected by resolveCerbosConfigFromEnv.
    assert.throws(() => resolveCerbosConfigFromEnv({ CERBOS_RUNTIME_ENV: 'prod' }), /CERBOS_RUNTIME_ENV/);
    assert.throws(() => resolveCerbosConfigFromEnv({ CERBOS_RUNTIME_ENV: 'preview' }), /CERBOS_RUNTIME_ENV/);

    for (const [label, merged] of [
      ['base', baseData],
      ['prod', { ...baseData, ...prodPatch }],
      ['preview', { ...baseData, ...previewPatch }],
    ] as const) {
      assert.ok(
        merged.CERBOS_RUNTIME_ENV,
        `${label} ConfigMap must explicitly define CERBOS_RUNTIME_ENV`,
      );
      const cerbos = resolveCerbosConfigFromEnv(merged);
      assert.equal(
        cerbos.runtimeEnv,
        'production',
        `${label} ConfigMap CERBOS_RUNTIME_ENV should resolve to "production"`,
      );

      // Verify full API startup env resolution succeeds when required K8s Secret values are provided.
      const auth = resolveAuthConfigFromEnv({
        ...merged,
        AUTH_SESSION_SECRET: '0123456789abcdef0123456789abcdef',
        AUTH_ALLOWED_ORIGINS: merged.AUTH_ALLOWED_ORIGINS ?? 'https://app.example.internal',
        CONTROL_PLANE_PG_URL: 'postgresql://app:secret@postgres.internal:5432/bi',
        FEISHU_APP_ID: 'cli_test_app',
        FEISHU_APP_SECRET: 'feishu_test_secret',
        FEISHU_REDIRECT_URI:
          merged.FEISHU_REDIRECT_URI ?? 'https://app.example.internal/api/auth/feishu/callback',
        OBJECT_STORAGE_BUCKET: 'bi-lake',
        OBJECT_STORAGE_ACCESS_KEY_ID: 'ak-test',
        OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk-test',
      });
      assert.equal(auth.cerbos.runtimeEnv, 'production');
      if (label === 'preview' || label === 'prod') {
        assert.equal(
          resolveRuntimeEnv(merged),
          label,
          `${label} ConfigMap must resolve runtime env to "${label}"`,
        );
      }
    }
  });

  test('offline kubectl kustomize renders valid ConfigMaps for preview and prod overlays', () => {
    const probe = spawnSync('kubectl', ['version', '--client'], {
      env: { ...process.env, KUBECONFIG: '/dev/null' },
      encoding: 'utf8',
    });
    if (probe.error && (probe.error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }

    for (const overlay of [
      'deploy/k8s/overlays/preview',
      'deploy/k8s/overlays/prod',
      'deploy/k8s/overlays/preview-blue-green',
      'deploy/k8s/overlays/prod-blue-green',
    ]) {
      const res = spawnSync('kubectl', ['kustomize', join(REPO_ROOT, overlay)], {
        env: { ...process.env, KUBECONFIG: '/dev/null' },
        encoding: 'utf8',
      });
      assert.equal(
        res.status,
        0,
        `kubectl kustomize failed for ${overlay}: ${res.stderr}`,
      );
      const configMaps = parseKustomizeConfigMaps(res.stdout);
      const appConfig = configMaps.get('app-base-config');
      assert.ok(appConfig, `${overlay} must render ConfigMap app-base-config`);
      const cerbos = resolveCerbosConfigFromEnv(appConfig);
      assert.ok(
        cerbos.runtimeEnv === 'production' || cerbos.runtimeEnv === 'ops-staging',
        `${overlay} rendered invalid CERBOS_RUNTIME_ENV: ${cerbos.runtimeEnv}`,
      );
      const expectedEnv = overlay.includes('/preview') ? 'preview' : 'prod';
      assert.equal(
        resolveRuntimeEnv(appConfig),
        expectedEnv,
        `${overlay} rendered runtime env must resolve to "${expectedEnv}"`,
      );
    }
  });

  test('Dockerfile.api, Dockerfile.web, and Dockerfile.status-page COPY all workspace package.json manifests before frozen-lockfile install', () => {
    const workspaceMembers = listWorkspacePackageMembersFromYaml();
    const lockfileImporters = listLockfileImporters();

    assert.ok(workspaceMembers.length > 0, 'Expected workspace members in pnpm-workspace.yaml');
    assert.deepEqual(
      workspaceMembers,
      lockfileImporters,
      'pnpm-workspace.yaml members must stay aligned with pnpm-lock.yaml importers',
    );
    assert.ok(
      workspaceMembers.includes('apps/status-page'),
      'Expected apps/status-page in workspace members',
    );

    const requiredRootFiles = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];
    const requiredWorkspaceManifests = [
      ...workspaceMembers.map((member) => `${member}/package.json`),
      'domains/sample-domain/package.json',
    ];

    for (const relDockerfile of [
      'deploy/docker/Dockerfile.api',
      'deploy/docker/Dockerfile.web',
      'deploy/docker/Dockerfile.pipeline',
      'deploy/docker/Dockerfile.status-page',
    ]) {
      const absDockerfile = join(REPO_ROOT, relDockerfile);
      const copySources = extractPreInstallCopySources(absDockerfile);
      assert.ok(
        copySources.length > 0,
        `${relDockerfile} must COPY workspace manifests before RUN pnpm install --frozen-lockfile`,
      );

      for (const rootFile of requiredRootFiles) {
        assert.ok(
          isPathCoveredByCopies(rootFile, copySources),
          `${relDockerfile} is missing COPY for root manifest "${rootFile}" before pnpm install --frozen-lockfile`,
        );
      }

      for (const manifest of requiredWorkspaceManifests) {
        assert.ok(
          isPathCoveredByCopies(manifest, copySources),
          `${relDockerfile} is missing COPY for workspace manifest "${manifest}" before pnpm install --frozen-lockfile`,
        );
      }
    }
  });

  test('API image and K8s manifests keep writable lake dir for uid 10001 and read-only root filesystem compatibility', () => {
    const apiDockerfile = readFileSync(join(REPO_ROOT, 'deploy/docker/Dockerfile.api'), 'utf8');
    assert.match(
      apiDockerfile,
      /RUN install -d -o 10001 -g 10001 -m 0755 \/app\/\.local-lake && chown 10001:10001 \/app/,
      'Dockerfile.api must make /app and /app/.local-lake owned by uid/gid 10001',
    );
    assert.match(apiDockerfile, /LAKE_ROOT=\/app\/\.local-lake/);
    assert.match(apiDockerfile, /USER 10001:10001/);

    const baseConfig = parseSimpleConfigMapData(
      readFileSync(join(REPO_ROOT, 'deploy/k8s/base/configmap.yaml'), 'utf8'),
    );
    assert.equal(baseConfig.CONTROL_PLANE_DRIVER, 'postgres');
    assert.equal(baseConfig.LAKE_ROOT, '/app/.local-lake');

    const apiDeployment = readFileSync(
      join(REPO_ROOT, 'deploy/k8s/base/api-deployment.yaml'),
      'utf8',
    );
    assert.match(apiDeployment, /readOnlyRootFilesystem:\s*true/);
    assert.match(apiDeployment, /mountPath:\s*\/app\/\.local-lake/);
    assert.match(apiDeployment, /mountPath:\s*\/tmp/);
    assert.match(apiDeployment, /name:\s*local-lake/);
    assert.match(apiDeployment, /emptyDir:/);

    const blueGreenApi = readFileSync(
      join(REPO_ROOT, 'deploy/k8s/components/blue-green/api-blue-green.yaml'),
      'utf8',
    );
    assert.equal((blueGreenApi.match(/mountPath: \/app\/\.local-lake/g) ?? []).length, 2);
    assert.equal((blueGreenApi.match(/readOnlyRootFilesystem: true/g) ?? []).length, 2);
  });
});
