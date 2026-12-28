#!/usr/bin/env bun
/**
 * Automated 3-Tier Domain SPI Conformance Verifier.
 *
 * Usage:
 *   bun scripts/verify-domain-spi.mjs [--domain <id>] [--domain-dir <path>] [--json]
 *
 * Verifies every target domain across all three SPI tiers:
 *   1. domain.manifest.json  -> validateDomainManifest
 *   2. web/index.tsx         -> validateBiDomainPlugin(plugin, manifest)
 *   3. api/index.ts          -> validateApiDomainExtension(ext, manifest) [fail-closed mcpTools readOnly]
 *   4. etl/pack.py           -> validate_etl_domain_pack(pack, manifest=manifest, forbid_legacy_reconcile=...)
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  validateApiDomainExtension,
  validateBiDomainPlugin,
  validateDomainManifest,
} from '../packages/contracts/src/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

async function importDomainModule(entryPath) {
  const resolvedEntry = path.resolve(entryPath);
  if (resolvedEntry.startsWith(REPO_ROOT + path.sep) || typeof Bun === 'undefined') {
    return import(pathToFileURL(resolvedEntry).href);
  }

  const webAnchorDir = path.join(REPO_ROOT, 'apps/web');
  const apiAnchorDir = path.join(REPO_ROOT, 'apps/api');
  const templateAnchorDir = path.join(REPO_ROOT, 'domains/_template');
  const buildResult = await Bun.build({
    entrypoints: [resolvedEntry],
    target: 'bun',
    format: 'esm',
    plugins: [
      {
        name: 'spi-verifier-workspace-fallback',
        setup(build) {
          build.onResolve({ filter: /^[^./]/ }, (args) => {
            if (args.importer && args.importer.startsWith(REPO_ROOT + path.sep)) {
              return undefined;
            }
            // Resolve workspace packages from REPO_ROOT / apps/web / apps/api / domains/_template first so Bun does not
            // trigger network auto-install when importer resides in an isolated temp dir.
            for (const anchorDir of [
              webAnchorDir,
              apiAnchorDir,
              templateAnchorDir,
              REPO_ROOT,
              args.importer ? path.dirname(args.importer) : null,
            ]) {
              if (!anchorDir) {
                continue;
              }
              try {
                const resolved = Bun.resolveSync(args.path, anchorDir);
                if (existsSync(resolved)) {
                  return { path: resolved };
                }
              } catch {
                // Try next resolution anchor
              }
            }
            return undefined;
          });
        },
      },
    ],
  });

  if (!buildResult.success || buildResult.outputs.length === 0) {
    const msgs = buildResult.logs.map((l) => l.message).join('; ') || 'Bun.build failed';
    throw new Error(msgs);
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'spi-verify-bundle-'));
  try {
    // Disable Bun's auto-install network lookup for optional dynamic requires
    // (such as framer-motion's optional `@emotion/is-prop-valid`) in temp bundles.
    mkdirSync(path.join(tmpDir, 'node_modules'));
    const bundlePath = path.join(tmpDir, 'entry.mjs');
    writeFileSync(bundlePath, await buildResult.outputs[0].text(), 'utf-8');
    return await import(pathToFileURL(bundlePath).href);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const PYTHON_ETL_VALIDATOR = `
import hashlib
import importlib.util
import inspect
import json
import sys
import types
from pathlib import Path

from local_bi_etl_core import EtlDomainPack, validate_etl_domain_pack

pack_path = Path(sys.argv[1]).resolve()
manifest = json.loads(sys.argv[2]) if sys.argv[2] else None
forbid_legacy = sys.argv[3] == "1"

if not pack_path.is_file():
    print(json.dumps({
        "ok": False,
        "issues": [{"code": "ETL_PACK_FILE_NOT_FOUND", "path": str(pack_path), "message": f"pack.py not found at {pack_path}"}],
    }))
    raise SystemExit(0)

pkg_hash = hashlib.sha256(str(pack_path).encode("utf-8")).hexdigest()[:12]
pkg_name = f"_spi_verify_etl_{pkg_hash}"
pkg_mod = types.ModuleType(pkg_name)
pkg_mod.__path__ = [str(pack_path.parent)]
pkg_mod.__package__ = pkg_name
sys.modules[pkg_name] = pkg_mod

mod_name = f"{pkg_name}.pack"
spec = importlib.util.spec_from_file_location(mod_name, str(pack_path))
if spec is None or spec.loader is None:
    print(json.dumps({
        "ok": False,
        "issues": [{"code": "ETL_PACK_SPEC_ERROR", "path": str(pack_path), "message": "failed to build import spec for pack.py"}],
    }))
    raise SystemExit(0)

mod = importlib.util.module_from_spec(spec)
mod.__package__ = pkg_name
sys.modules[mod_name] = mod

try:
    spec.loader.exec_module(mod)
except Exception as exc:
    print(json.dumps({
        "ok": False,
        "issues": [{"code": "ETL_PACK_IMPORT_ERROR", "path": str(pack_path), "message": f"{type(exc).__name__}: {exc}"}],
    }))
    raise SystemExit(0)

pack_instance = None
candidate_classes = [
    obj
    for obj in mod.__dict__.values()
    if inspect.isclass(obj)
    and obj.__module__ == mod.__name__
    and callable(getattr(obj, "transform_dwd", None))
    and callable(getattr(obj, "build_ads", None))
    and callable(getattr(obj, "render_daily_reports", None))
]

for cls in candidate_classes:
    try:
        inst = cls()
    except Exception as exc:
        print(json.dumps({
            "ok": False,
            "issues": [{"code": "ETL_PACK_INSTANTIATE_ERROR", "path": cls.__name__, "message": f"failed to instantiate {cls.__name__}(): {type(exc).__name__}: {exc}"}],
        }))
        raise SystemExit(0)
    if isinstance(inst, EtlDomainPack):
        pack_instance = inst
        break

if pack_instance is None:
    for obj in mod.__dict__.values():
        if not inspect.isclass(obj) and isinstance(obj, EtlDomainPack):
            pack_instance = obj
            break

if pack_instance is None:
    print(json.dumps({
        "ok": False,
        "issues": [{"code": "ETL_PACK_NOT_FOUND", "path": str(pack_path), "message": "no EtlDomainPack implementation exported in pack.py"}],
    }))
    raise SystemExit(0)

result = validate_etl_domain_pack(
    pack_instance,
    manifest=manifest,
    forbid_legacy_reconcile=forbid_legacy,
)
print(json.dumps(result.to_dict(), ensure_ascii=False))
`;

function parseArgs(argv) {
  let domain = null;
  let domainDir = null;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--domain') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--domain requires a value');
      }
      domain = next;
    } else if (arg === '--domain-dir') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--domain-dir requires a value');
      }
      domainDir = path.resolve(next);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: bun scripts/verify-domain-spi.mjs [--domain <id>] [--domain-dir <path>] [--json]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { domain, domainDir, json };
}

function isObjectRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function findExportedWebPlugin(mod) {
  for (const value of Object.values(mod)) {
    if (
      isObjectRecord(value) &&
      typeof value.domainId === 'string' &&
      isObjectRecord(value.navigation) &&
      typeof value.getPageTitle === 'function'
    ) {
      return value;
    }
  }
  return null;
}

function findExportedApiExtension(mod) {
  let fallback = null;
  for (const [key, value] of Object.entries(mod)) {
    if (!isObjectRecord(value) || typeof value.domainId !== 'string') {
      continue;
    }
    if (isObjectRecord(value.navigation) && typeof value.getPageTitle === 'function') {
      continue;
    }
    if (
      Array.isArray(value.slices) ||
      Array.isArray(value.mcpTools) ||
      isObjectRecord(value.columnWhitelists) ||
      isObjectRecord(value.permissionsCatalog) ||
      isObjectRecord(value.cerbos) ||
      isObjectRecord(value.observability) ||
      key.toLowerCase().includes('apiextension')
    ) {
      return value;
    }
    if (fallback === null) {
      fallback = value;
    }
  }
  return fallback;
}

function discoverDomainDirs(domainFilter) {
  const domainsRoot = path.join(REPO_ROOT, 'domains');
  if (!existsSync(domainsRoot)) {
    return [];
  }
  const dirs = [];
  for (const entry of readdirSync(domainsRoot).sort()) {
    if (entry.startsWith('.') || entry === '__pycache__') {
      continue;
    }
    const full = path.join(domainsRoot, entry);
    if (!statSync(full).isDirectory()) {
      continue;
    }
    const manifestPath = path.join(full, 'domain.manifest.json');
    if (!existsSync(manifestPath)) {
      continue;
    }
    if (domainFilter !== null) {
      let manifestDomainId = null;
      try {
        manifestDomainId = JSON.parse(readFileSync(manifestPath, 'utf-8')).domainId;
      } catch {
        manifestDomainId = null;
      }
      if (entry !== domainFilter && manifestDomainId !== domainFilter) {
        continue;
      }
    }
    dirs.push(full);
  }
  return dirs;
}

function runPythonEtlValidation(packPath, manifest, forbidLegacy) {
  const pythonPaths = [
    path.join(REPO_ROOT, 'packages/feishu-bitable/src'),
    path.join(REPO_ROOT, 'services/etl-core/src'),
    path.join(REPO_ROOT, 'services/pipeline/src'),
    REPO_ROOT,
  ];
  if (process.env.PYTHONPATH) {
    pythonPaths.push(process.env.PYTHONPATH);
  }
  const proc = spawnSync(
    'python3',
    [
      '-c',
      PYTHON_ETL_VALIDATOR,
      packPath,
      manifest ? JSON.stringify(manifest) : '',
      forbidLegacy ? '1' : '0',
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PYTHONPATH: pythonPaths.join(path.delimiter),
      },
      encoding: 'utf-8',
    },
  );

  if (proc.error) {
    return {
      ok: false,
      issues: [
        {
          code: 'ETL_PYTHON_SPAWN_ERROR',
          path: packPath,
          message: proc.error.message,
        },
      ],
    };
  }
  if (proc.status !== 0) {
    return {
      ok: false,
      issues: [
        {
          code: 'ETL_PYTHON_EXIT_ERROR',
          path: packPath,
          message: (proc.stderr || proc.stdout || `exit code ${proc.status}`).trim(),
        },
      ],
    };
  }
  try {
    return JSON.parse(proc.stdout.trim());
  } catch (err) {
    return {
      ok: false,
      issues: [
        {
          code: 'ETL_PYTHON_OUTPUT_PARSE_ERROR',
          path: packPath,
          message: `Failed to parse Python validator output: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }
}

async function verifyDomainDir(domainDir) {
  const dirName = path.basename(domainDir);
  const manifestPath = path.join(domainDir, 'domain.manifest.json');
  const webPath = path.join(domainDir, 'web/index.tsx');
  const apiPath = path.join(domainDir, 'api/index.ts');
  const etlPath = path.join(domainDir, 'etl/pack.py');

  const tiers = {
    manifest: { ok: false, issues: [] },
    web: { ok: false, issues: [] },
    api: { ok: false, issues: [] },
    etl: { ok: false, issues: [] },
  };

  let manifest = null;
  if (!existsSync(manifestPath)) {
    tiers.manifest = {
      ok: false,
      issues: [
        {
          code: 'MANIFEST_FILE_NOT_FOUND',
          path: manifestPath,
          message: `Missing domain.manifest.json at ${manifestPath}`,
        },
      ],
    };
  } else {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      const res = validateDomainManifest(parsed);
      tiers.manifest = res;
      if (res.ok) {
        manifest = parsed;
      }
    } catch (err) {
      tiers.manifest = {
        ok: false,
        issues: [
          {
            code: 'MANIFEST_JSON_PARSE_ERROR',
            path: manifestPath,
            message: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }

  // Tier 1: Web BiDomainPlugin
  if (!existsSync(webPath)) {
    tiers.web = {
      ok: false,
      issues: [
        {
          code: 'WEB_ENTRY_NOT_FOUND',
          path: webPath,
          message: `Missing web/index.tsx at ${webPath}`,
        },
      ],
    };
  } else {
    try {
      const webMod = await importDomainModule(webPath);
      const plugin = findExportedWebPlugin(webMod);
      if (!plugin) {
        tiers.web = {
          ok: false,
          issues: [
            {
              code: 'WEB_PLUGIN_EXPORT_NOT_FOUND',
              path: webPath,
              message: 'No BiDomainPlugin object exported from web/index.tsx',
            },
          ],
        };
      } else {
        tiers.web = validateBiDomainPlugin(plugin, manifest ?? undefined);
      }
    } catch (err) {
      tiers.web = {
        ok: false,
        issues: [
          {
            code: 'WEB_IMPORT_ERROR',
            path: webPath,
            message: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }

  // Tier 2: API ApiDomainExtension
  if (!existsSync(apiPath)) {
    tiers.api = {
      ok: false,
      issues: [
        {
          code: 'API_ENTRY_NOT_FOUND',
          path: apiPath,
          message: `Missing api/index.ts at ${apiPath}`,
        },
      ],
    };
  } else {
    try {
      const apiMod = await importDomainModule(apiPath);
      const ext = findExportedApiExtension(apiMod);
      if (!ext) {
        tiers.api = {
          ok: false,
          issues: [
            {
              code: 'API_EXTENSION_EXPORT_NOT_FOUND',
              path: apiPath,
              message: 'No ApiDomainExtension object exported from api/index.ts',
            },
          ],
        };
      } else {
        tiers.api = validateApiDomainExtension(ext, manifest ?? undefined);
      }
    } catch (err) {
      tiers.api = {
        ok: false,
        issues: [
          {
            code: 'API_IMPORT_ERROR',
            path: apiPath,
            message: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }

  // Tier 3: ETL EtlDomainPack (optional for non-BI domains with zero slices and no etl/pack.py)
  const resolvedDomainId = manifest?.domainId ?? dirName;
  const forbidLegacy = true;
  const manifestHasLakehouseSlices =
    Array.isArray(manifest?.slices) && manifest.slices.length > 0;
  const manifestHasWarmup = manifest?.warmup !== undefined;
  if (!existsSync(etlPath) && !manifestHasLakehouseSlices && !manifestHasWarmup) {
    tiers.etl = {
      ok: true,
      skipped: true,
      issues: [],
    };
  } else {
    tiers.etl = runPythonEtlValidation(etlPath, manifest, forbidLegacy);
  }

  const ok = tiers.manifest.ok && tiers.web.ok && tiers.api.ok && tiers.etl.ok;
  return {
    domainId: resolvedDomainId,
    dirName,
    domainDir,
    forbidLegacyReconcile: forbidLegacy,
    ok,
    tiers,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const targetDirs = args.domainDir
    ? [args.domainDir]
    : discoverDomainDirs(args.domain);

  if (targetDirs.length === 0) {
    const msg = args.domain
      ? `No domain directory matched --domain "${args.domain}"`
      : 'No domain directories containing domain.manifest.json found under domains/';
    if (args.json) {
      console.log(JSON.stringify({ ok: false, error: msg, domains: [] }, null, 2));
    } else {
      console.error(`SPI VERIFICATION FAILED: ${msg}`);
    }
    process.exit(1);
  }

  const results = [];
  for (const dir of targetDirs) {
    const res = await verifyDomainDir(dir);
    if (args.domainDir && args.domain && res.domainId !== args.domain) {
      res.ok = false;
      res.tiers.manifest = {
        ok: false,
        issues: [
          ...res.tiers.manifest.issues,
          {
            code: 'CLI_DOMAIN_MISMATCH',
            path: 'domainId',
            message: `Expected domainId "${args.domain}", got "${res.domainId}"`,
          },
        ],
      };
    }
    results.push(res);
  }

  const allOk = results.every((r) => r.ok);

  if (args.json) {
    console.log(JSON.stringify({ ok: allOk, domains: results }, null, 2));
    process.exit(allOk ? 0 : 1);
  }

  for (const res of results) {
    const status = res.ok ? 'PASS' : 'FAIL';
    console.log(
      `[${status}] ${res.domainId} (${res.domainDir}) [forbidLegacyReconcile=${res.forbidLegacyReconcile}]`,
    );
    for (const [tierName, tierRes] of Object.entries(res.tiers)) {
      if (tierRes.ok) {
        console.log(`  - ${tierName}: OK`);
      } else {
        console.log(`  - ${tierName}: FAILED (${tierRes.issues.length} issue(s))`);
        for (const issue of tierRes.issues) {
          console.log(`      * [${issue.code}] ${issue.path}: ${issue.message}`);
        }
      }
    }
  }

  process.exit(allOk ? 0 : 1);
}

main().catch((err) => {
  console.error(`SPI VERIFICATION ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
