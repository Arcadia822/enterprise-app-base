import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import {
  DEFAULT_API_DOMAIN_ID,
  FALLBACK_API_DOMAIN_ID,
  resolveActiveApiDomainId,
  resolveDefaultApiDomainId,
} from '../src/domain-registry.ts';
import { createVercelHandler } from '../src/vercel-handler.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function createFakeApiDomain(
  domainsRoot: string,
  dirName: string,
  manifest: { readonly domainId: string; readonly status?: string },
): void {
  const domainDir = join(domainsRoot, dirName);
  mkdirSync(join(domainDir, 'api'), { recursive: true });
  writeFileSync(
    join(domainDir, 'domain.manifest.json'),
    JSON.stringify({
      domainId: manifest.domainId,
      ...(manifest.status ? { status: manifest.status } : {}),
      displayName: { zh: manifest.domainId, en: manifest.domainId },
      defaultRoute: 'overview',
    }),
    'utf-8',
  );
  writeFileSync(
    join(domainDir, 'api', 'index.ts'),
    `export const apiExtension = { domainId: ${JSON.stringify(manifest.domainId)} };\n`,
    'utf-8',
  );
}

async function fetchHealthDomainId(
  handler: ReturnType<typeof createVercelHandler>,
): Promise<string> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const res = await fetch(`http://127.0.0.1:${addr.port}/healthz`);
    assert.equal(res.status, 200);
    const json = (await res.json()) as { readonly domainId: string };
    return json.domainId;
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe('API domain registry auto-discovery, bundled fallback & env isolation', () => {
  test('auto-discovers first non-template business domain, falls back to template-demo, and honors full priority chain including bundled default', () => {
    assert.equal(FALLBACK_API_DOMAIN_ID, 'template-demo');
    assert.equal(DEFAULT_API_DOMAIN_ID, 'template-demo');

    const tmpRoot = mkdtempSync(join(tmpdir(), 'api-domain-discovery-'));
    try {
      // 1. Empty or nonexistent domains directory falls back to template-demo
      const emptyDomains = join(tmpRoot, 'empty-domains');
      mkdirSync(emptyDomains, { recursive: true });
      assert.equal(resolveDefaultApiDomainId(emptyDomains, {}), 'template-demo');
      assert.equal(
        resolveDefaultApiDomainId(join(tmpRoot, 'nonexistent-domains'), {}),
        'template-demo',
      );

      // 2. Directory with only _template and a status="template" sibling falls back to template-demo
      const templateOnlyDomains = join(tmpRoot, 'template-only');
      createFakeApiDomain(templateOnlyDomains, '_template', {
        domainId: 'template-demo',
        status: 'template',
      });
      createFakeApiDomain(templateOnlyDomains, 'starter-sandbox', {
        domainId: 'starter-sandbox',
        status: 'template',
      });
      assert.equal(resolveDefaultApiDomainId(templateOnlyDomains, {}), 'template-demo');

      // 3. Directory with _template + business domains auto-discovers first non-template business domain
      const multiDomains = join(tmpRoot, 'multi-domains');
      createFakeApiDomain(multiDomains, '_template', {
        domainId: 'template-demo',
        status: 'template',
      });
      createFakeApiDomain(multiDomains, 'zebra-ops', { domainId: 'zebra-ops' });
      createFakeApiDomain(multiDomains, 'acme-bi', { domainId: 'acme-bi' });

      assert.equal(resolveDefaultApiDomainId(multiDomains, {}), 'acme-bi');
      assert.equal(
        resolveDefaultApiDomainId(undefined, { BI_DOMAINS_DIR: multiDomains }),
        'acme-bi',
      );

      // 4. Compile-time bundled default takes priority over repo filesystem discovery ONLY when no custom domainsRoot/BI_DOMAINS_DIR is set
      assert.equal(
        resolveDefaultApiDomainId(undefined, {}, { bundledDefaultDomainId: 'bundled-prod' }),
        'bundled-prod',
      );
      assert.equal(
        resolveDefaultApiDomainId(multiDomains, {}, { bundledDefaultDomainId: 'bundled-prod' }),
        'acme-bi',
      );
      assert.equal(
        resolveDefaultApiDomainId(
          undefined,
          { BI_DOMAINS_DIR: multiDomains },
          { bundledDefaultDomainId: 'bundled-prod' },
        ),
        'acme-bi',
      );

      // 5. Full priority chain: explicitDomainId > BI_ACTIVE_DOMAIN > VITE_BI_DOMAIN (when allowed) > bundledDefault > auto-discovery
      assert.equal(
        resolveActiveApiDomainId({
          env: {},
          bundledDefaultDomainId: 'bundled-prod',
        }),
        'bundled-prod',
      );
      assert.equal(
        resolveActiveApiDomainId({
          env: { BI_ACTIVE_DOMAIN: 'zebra-ops' },
          bundledDefaultDomainId: 'bundled-prod',
        }),
        'zebra-ops',
      );
      assert.equal(
        resolveActiveApiDomainId({
          env: { VITE_BI_DOMAIN: 'zebra-ops' },
          allowViteDomainFallback: true,
          bundledDefaultDomainId: 'bundled-prod',
        }),
        'zebra-ops',
      );
      assert.equal(
        resolveActiveApiDomainId({
          env: { BI_DOMAINS_DIR: multiDomains },
        }),
        'acme-bi',
      );
      assert.equal(
        resolveActiveApiDomainId({
          env: { BI_DOMAINS_DIR: multiDomains, BI_ACTIVE_DOMAIN: 'zebra-ops' },
        }),
        'zebra-ops',
      );
      assert.equal(
        resolveActiveApiDomainId({
          env: {
            BI_DOMAINS_DIR: multiDomains,
            BI_ACTIVE_DOMAIN: 'template-demo',
            VITE_BI_DOMAIN: 'zebra-ops',
          },
          allowViteDomainFallback: true,
        }),
        'template-demo',
      );
      assert.equal(
        resolveActiveApiDomainId({
          env: {
            BI_DOMAINS_DIR: multiDomains,
            BI_ACTIVE_DOMAIN: '   ',
            VITE_BI_DOMAIN: 'zebra-ops',
          },
          allowViteDomainFallback: true,
        }),
        'zebra-ops',
      );
      assert.equal(
        resolveActiveApiDomainId({
          env: {
            BI_DOMAINS_DIR: multiDomains,
            VITE_BI_DOMAIN: 'zebra-ops',
          },
          allowViteDomainFallback: false,
        }),
        'acme-bi',
      );
      assert.equal(
        resolveActiveApiDomainId({
          explicitDomainId: 'template-demo',
          env: {
            BI_DOMAINS_DIR: multiDomains,
            BI_ACTIVE_DOMAIN: 'zebra-ops',
          },
        }),
        'template-demo',
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('createVercelHandler serves the actual auto-discovered domain, honors BI_ACTIVE_DOMAIN override, and never leaks ambient process.env.BI_DOMAINS_DIR', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'api-vercel-handler-discovery-'));
    const prevAmbientDomainsDir = process.env.BI_DOMAINS_DIR;
    try {
      const multiDomains = join(tmpRoot, 'multi-domains');
      createFakeApiDomain(multiDomains, '_template', {
        domainId: 'template-demo',
        status: 'template',
      });
      createFakeApiDomain(multiDomains, 'zebra-ops', { domainId: 'zebra-ops' });
      createFakeApiDomain(multiDomains, 'acme-bi', { domainId: 'acme-bi' });

      // 1. Auto-discovers `acme-bi` from BI_DOMAINS_DIR and actually serves domainId: "acme-bi" on /healthz
      const handlerAuto = createVercelHandler({
        env: { BI_DOMAINS_DIR: multiDomains, AUTH_PROVIDER: 'mock' },
        lakeRoot: join(tmpRoot, 'lake-auto'),
      });
      try {
        assert.equal(await fetchHealthDomainId(handlerAuto), 'acme-bi');
      } finally {
        await handlerAuto.close?.();
      }

      // 2. BI_ACTIVE_DOMAIN overrides auto-discovery and actually serves domainId: "zebra-ops" on /healthz
      const handlerOverride = createVercelHandler({
        env: {
          BI_DOMAINS_DIR: multiDomains,
          BI_ACTIVE_DOMAIN: 'zebra-ops',
          AUTH_PROVIDER: 'mock',
        },
        lakeRoot: join(tmpRoot, 'lake-override'),
      });
      try {
        assert.equal(await fetchHealthDomainId(handlerOverride), 'zebra-ops');
      } finally {
        await handlerOverride.close?.();
      }

      // 3. Ambient process.env.BI_DOMAINS_DIR must NOT leak into createVercelHandler({ env: customEnv })
      // when customEnv omits BI_DOMAINS_DIR (should resolve against repo default `template-demo`, NOT `acme-bi`).
      process.env.BI_DOMAINS_DIR = multiDomains;
      const handlerIsolated = createVercelHandler({
        env: { AUTH_PROVIDER: 'mock' },
        lakeRoot: join(tmpRoot, 'lake-isolated'),
      });
      try {
        assert.equal(await fetchHealthDomainId(handlerIsolated), 'template-demo');
      } finally {
        await handlerIsolated.close?.();
      }
    } finally {
      if (prevAmbientDomainsDir === undefined) {
        delete process.env.BI_DOMAINS_DIR;
      } else {
        process.env.BI_DOMAINS_DIR = prevAmbientDomainsDir;
      }
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('apps/api/src/server.ts --help documents BI_ACTIVE_DOMAIN, BI_DOMAINS_DIR, DEPLOYMENT_TOPOLOGY, REQUIRE_DUCKDB, and ALLOW_SHARED_DOMAIN_PG_URL', () => {
    const proc = spawnSync('bun', ['apps/api/src/server.ts', '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
    });
    assert.equal(proc.status, 0, proc.stderr || proc.stdout);
    const help = JSON.parse(proc.stdout.trim()) as { readonly env: readonly string[] };
    assert.ok(help.env.includes('BI_ACTIVE_DOMAIN'));
    assert.ok(help.env.includes('BI_DOMAINS_DIR'));
    assert.ok(help.env.includes('DEPLOYMENT_TOPOLOGY'));
    assert.ok(help.env.includes('REQUIRE_DUCKDB'));
    assert.ok(help.env.includes('ALLOW_SHARED_DOMAIN_PG_URL'));
  });
});
