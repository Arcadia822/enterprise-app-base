from __future__ import annotations

import importlib.util
import io
import json
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any

_REPO_ROOT = Path(__file__).resolve().parents[3]
_SCANNER_PATH = _REPO_ROOT / "scripts" / "check-no-prod-leakage.py"
_FORBIDDEN_DATASET_FILENAME = "bi-dataset" + ".json"
_FORBIDDEN_RESEARCH_REF = "research" + "-tmp"
_FAKE_LOCAL_USERS_PATH = "/Users" + "/demo_user/private.csv"


def _load_scanner_module() -> Any:
    spec = importlib.util.spec_from_file_location("check_no_prod_leakage", _SCANNER_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    import sys

    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


_SCANNER = _load_scanner_module()


def _write_file(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def _build_clean_repo(root: Path) -> None:
    _write_file(
        root / "packages" / "platform-core" / "src" / "index.ts",
        "export const coreVersion = '1.0.0';\n",
    )
    _write_file(
        root / "packages" / "analytics-core" / "src" / "index.ts",
        "import { coreVersion } from '@local-bi/platform-core';\nexport const v = coreVersion;\n",
    )
    _write_file(
        root / "services" / "etl-core" / "src" / "local_bi_etl_core" / "__init__.py",
        "CORE_OK = True\n",
    )
    _write_file(
        root / "services" / "pipeline" / "src" / "pipeline" / "domain_registry.py",
        "from domains.alpha.etl.pack import AlphaPack\nREGISTRY = {'alpha': AlphaPack}\n",
    )
    _write_file(
        root / "services" / "pipeline" / "src" / "pipeline" / "cli.py",
        "import os\nDEFAULT_DOMAIN = os.environ.get('BI_ACTIVE_DOMAIN', 'template-demo')\n",
    )
    _write_file(
        root / "domains" / "alpha" / "package.json",
        json.dumps({"name": "@local-bi/domain-alpha", "dependencies": {"@local-bi/contracts": "workspace:*"}}),
    )
    _write_file(
        root / "domains" / "alpha" / "api" / "index.ts",
        "export const alphaApi = { domainId: 'alpha' };\n",
    )
    _write_file(
        root / "domains" / "alpha" / "etl" / "pack.py",
        "class AlphaPack:\n    domain_id = 'alpha'\n",
    )
    _write_file(
        root / "domains" / "beta" / "package.json",
        json.dumps({"name": "@local-bi/domain-beta"}),
    )
    _write_file(
        root / "domains" / "beta" / "etl" / "pack.py",
        "class BetaPack:\n    domain_id = 'beta'\n",
    )
    _write_file(
        root / "domains" / "_template" / "etl" / "pack.py",
        "class TemplatePack:\n    domain_id = 'template-demo'\n",
    )


class BoundaryScannerTests(unittest.TestCase):
    def test_clean_synthetic_repo_passes_including_composition_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _build_clean_repo(root)

            report = _SCANNER.scan_repository(root)
            self.assertEqual(report.violations, [])
            self.assertGreaterEqual(report.scanned_files, 10)

            buf = io.StringIO()
            with redirect_stdout(buf):
                exit_code = _SCANNER.main(["--repo-root", str(root), "--json"])
            self.assertEqual(exit_code, 0)
            payload = json.loads(buf.getvalue())
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["violations"], [])

    def test_reverse_ts_static_and_package_json_imports_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _build_clean_repo(root)
            _write_file(
                root / "packages" / "platform-core" / "src" / "bad_static.ts",
                "import { alphaApi } from '@local-bi/domain-alpha';\nexport { alphaApi };\n",
            )
            _write_file(
                root / "packages" / "platform-core" / "src" / "bad_rel.ts",
                "export * from '../../../domains/alpha/api/index.ts';\n",
            )
            _write_file(
                root / "packages" / "platform-core" / "package.json",
                json.dumps(
                    {
                        "name": "@local-bi/platform-core",
                        "dependencies": {"@local-bi/domain-alpha": "workspace:*"},
                    }
                ),
            )

            report = _SCANNER.scan_repository(root)
            joined = "\n".join(report.violations)
            self.assertIn("[core-backflow] packages/platform-core/src/bad_static.ts", joined)
            self.assertIn("[core-backflow] packages/platform-core/src/bad_rel.ts", joined)
            self.assertIn("[core-pkg-dep] packages/platform-core/package.json", joined)

    def test_reverse_ts_dynamic_and_require_imports_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _build_clean_repo(root)
            _write_file(
                root / "packages" / "analytics-core" / "src" / "bad_dynamic.ts",
                "export async function load() {\n  return await import('@local-bi/domain-alpha');\n}\n",
            )
            _write_file(
                root / "packages" / "analytics-core" / "src" / "bad_require.cjs",
                "const mod = require('../../../domains/alpha/api/index.ts');\nmodule.exports = mod;\n",
            )

            report = _SCANNER.scan_repository(root)
            joined = "\n".join(report.violations)
            self.assertIn("[core-backflow] packages/analytics-core/src/bad_dynamic.ts", joined)
            self.assertIn("[core-backflow] packages/analytics-core/src/bad_require.cjs", joined)

    def test_reverse_python_ast_and_importlib_imports_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _build_clean_repo(root)
            _write_file(
                root / "services" / "etl-core" / "src" / "local_bi_etl_core" / "bad_static.py",
                "from domains.alpha.etl.pack import AlphaPack\n",
            )
            _write_file(
                root / "services" / "pipeline" / "src" / "pipeline" / "cli.py",
                "import importlib\nmod = importlib.import_module('domains.alpha.etl.pack')\n",
            )

            report = _SCANNER.scan_repository(root)
            joined = "\n".join(report.violations)
            self.assertIn(
                "[core-backflow] services/etl-core/src/local_bi_etl_core/bad_static.py",
                joined,
            )
            self.assertIn(
                "[core-backflow] services/pipeline/src/pipeline/cli.py",
                joined,
            )

    def test_cross_domain_ts_and_python_imports_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _build_clean_repo(root)
            _write_file(
                root / "domains" / "alpha" / "api" / "index.ts",
                "import { x } from '@local-bi/domain-beta';\n"
                "export const y = require('../../beta/api/index.ts');\n",
            )
            _write_file(
                root / "domains" / "alpha" / "etl" / "pack.py",
                "import importlib\n"
                "from domains.beta.etl.pack import BetaPack\n"
                "other = importlib.import_module('domains.beta.etl.pack')\n",
            )

            report = _SCANNER.scan_repository(root)
            alpha_api_violations = [
                v for v in report.violations if "[domain-cross-import] domains/alpha/api/index.ts" in v
            ]
            alpha_py_violations = [
                v for v in report.violations if "[domain-cross-import] domains/alpha/etl/pack.py" in v
            ]
            self.assertEqual(len(alpha_api_violations), 2, report.violations)
            self.assertEqual(len(alpha_py_violations), 2, report.violations)

    def test_template_domain_rejects_business_terms_and_gate5_accounting(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _build_clean_repo(root)
            _write_file(
                root / "domains" / "_template" / "etl" / "pack.py",
                "SCHEMA = 'sandbox/feishu-bitable/schema.json'\n"
                "COL = 'exp_labor_cost'\n"
                "def run_gate5_reconciliation(ctx):\n"
                "    return diff <= 0.01\n",
            )

            report = _SCANNER.scan_repository(root)
            template_violations = [
                v for v in report.violations if "[template-boundary] domains/_template/etl/pack.py" in v
            ]
            joined = "\n".join(template_violations)
            self.assertIn("exp_labor_cost", joined)
            self.assertIn("run_gate5_reconciliation", joined)
            self.assertIn("sandbox/feishu-bitable", joined)
            self.assertIn("<= 0.01", joined)

    def test_cr01_bypasses_comments_import_attrs_ast_concat_package_and_bad_json_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _build_clean_repo(root)

            _write_file(
                root / "services" / "pipeline" / "src" / "pipeline" / "cli.py",
                "import os\nDEFAULT = os.environ.get('BI_ACTIVE_DOMAIN', 'template-demo')  # exp_labor_cost\n",
            )

            _write_file(
                root / "packages" / "platform-core" / "src" / "tricky_imports.ts",
                "const url = 'https://example.com/a/*b*/';\n"
                "/* lead */ import /* mid */ { a } from /* pre */ '@local-bi/domain-alpha';\n"
                "import /* side */ '@local-bi/domain-beta';\n"
                "export const dyn = import('@local-bi/domain-alpha', { with: { type: 'json' } });\n"
                "export const req = require('@local-bi/domain-beta',);\n",
            )

            _write_file(
                root / "services" / "etl-core" / "src" / "local_bi_etl_core" / "tricky_py.py",
                "import builtins, importlib\n"
                "m1 = builtins.__import__('domains.' + 'alpha.etl.pack')\n"
                "m2 = importlib.import_module('.etl.pack', package='domains.alpha')\n"
                "m3 = importlib.import_module('..beta.etl.pack', 'domains.alpha.etl')\n",
            )

            _write_file(root / "packages" / "platform-core" / "package.json", "{bad json")
            _write_file(root / "domains" / "alpha" / "package.json", "{bad json")

            report = _SCANNER.scan_repository(root)
            joined = "\n".join(report.violations)

            self.assertIn("[core-business-term] services/pipeline/src/pipeline/cli.py: forbidden term 'exp_labor_cost'", joined)

            tricky_ts_violations = [
                v for v in report.violations if "[core-backflow] packages/platform-core/src/tricky_imports.ts" in v
            ]
            self.assertEqual(len(tricky_ts_violations), 4, tricky_ts_violations)

            tricky_py_violations = [
                v for v in report.violations if "[core-backflow] services/etl-core/src/local_bi_etl_core/tricky_py.py" in v
            ]
            self.assertEqual(len(tricky_py_violations), 3, tricky_py_violations)

            self.assertIn("[core-pkg-invalid-json] packages/platform-core/package.json", joined)
            self.assertIn("[domain-pkg-invalid-json] domains/alpha/package.json", joined)

    def test_scripts_api_and_infra_roots_fail_closed_on_leakage_and_local_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _build_clean_repo(root)
            _write_file(root / "scripts" / "clean.mjs", "export const ok = true;\n")
            _write_file(root / "api" / "index.mjs", "export default function handler() { return null; }\n")
            _write_file(
                root / "api" / "_duckdb" / "duckdb-node-blocking.cjs",
                f"/* {'/home' + '/runner/build'} */\n",
            )
            _write_file(root / "api" / "_bundle" / "handler.mjs", "export default function () {}\n")
            _write_file(root / "infra" / "ci" / "pr-checks.yml", "name: CI\n")

            clean_report = _SCANNER.scan_repository(root)
            self.assertEqual(clean_report.violations, [])

            _write_file(
                root / "scripts" / "bad_script.py",
                f"DATA_DIR = '{_FORBIDDEN_RESEARCH_REF}/data'\n",
            )
            _write_file(
                root / "api" / "bad_handler.mjs",
                f"export const file = '{_FORBIDDEN_DATASET_FILENAME}';\n",
            )
            _write_file(
                root / "infra" / "ci" / "bad_ci.yml",
                f"env:\n  CSV_PATH: {_FAKE_LOCAL_USERS_PATH}\n",
            )

            report = _SCANNER.scan_repository(root)
            joined = "\n".join(report.violations)
            self.assertIn("[data-leakage] scripts/bad_script.py", joined)
            self.assertIn("[data-leakage] api/bad_handler.mjs", joined)
            self.assertIn("[local-path] infra/ci/bad_ci.yml", joined)
            buf = io.StringIO()
            with redirect_stdout(buf):
                exit_code = _SCANNER.main(["--repo-root", str(root)])
            self.assertEqual(exit_code, 1)

    def test_legacy_root_src_directory_fails_immediately(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _build_clean_repo(root)
            _write_file(root / "src" / "App.tsx", "export const App = () => null;\n")

            report = _SCANNER.scan_repository(root)
            joined = "\n".join(report.violations)
            self.assertIn("[legacy-root-src] src/", joined)

            buf = io.StringIO()
            with redirect_stdout(buf):
                exit_code = _SCANNER.main(["--repo-root", str(root), "--json"])
            self.assertEqual(exit_code, 1)
            payload = json.loads(buf.getvalue())
            self.assertFalse(payload["ok"])

        for kind in ("file", "broken-symlink"):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                _build_clean_repo(root)
                if kind == "file":
                    _write_file(root / "src", "placeholder\n")
                else:
                    os.symlink(root / "nonexistent_target", root / "src")
                report = _SCANNER.scan_repository(root)
                joined = "\n".join(report.violations)
                self.assertIn("[legacy-root-src] src/", joined, f"Expected failure for root src {kind}")

    def test_forbidden_dataset_file_fails_anywhere_except_skipped_dirs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _build_clean_repo(root)

            for skip_dir in (".git", "node_modules", "dist", ".venv", "__pycache__", ".pytest_cache"):
                _write_file(root / skip_dir / _FORBIDDEN_DATASET_FILENAME, "{}\n")

            skipped_report = _SCANNER.scan_repository(root)
            self.assertEqual(skipped_report.violations, [], skipped_report.violations)

            _write_file(root / "docs" / _FORBIDDEN_DATASET_FILENAME, "{}\n")
            _write_file(root / "domains" / "alpha" / "web" / _FORBIDDEN_DATASET_FILENAME, "{}\n")
            (root / "infra" / _FORBIDDEN_DATASET_FILENAME).mkdir(parents=True, exist_ok=True)

            report = _SCANNER.scan_repository(root)
            joined = "\n".join(report.violations)
            self.assertIn(f"[legacy-dataset-file] docs/{_FORBIDDEN_DATASET_FILENAME}", joined)
            self.assertIn(
                f"[legacy-dataset-file] domains/alpha/web/{_FORBIDDEN_DATASET_FILENAME}",
                joined,
            )
            self.assertIn(f"[legacy-dataset-file] infra/{_FORBIDDEN_DATASET_FILENAME}", joined)

            buf = io.StringIO()
            with redirect_stdout(buf):
                exit_code = _SCANNER.main(["--repo-root", str(root)])
            self.assertEqual(exit_code, 1)

    def test_git_tracked_guardrails_fail_on_data_blobs_and_32_hex_open_ids(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=root, check=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=root, check=True)
            _build_clean_repo(root)
            _write_file(root / "docs" / "note.md", "Synthetic IDs: ou_synth_001, ou_open_42, ou_user_9\n")
            subprocess.run(["git", "add", "."], cwd=root, check=True)

            clean_report = _SCANNER.scan_repository(root)
            self.assertEqual(clean_report.violations, [], clean_report.violations)

            blob_paths = (
                "api/_lakehouse/template-demo/current-pointer.json",
                "sandbox/feishu-bitable/data/org-fixtures.json",
                "domains/_template/etl/data/work_items.json",
                "domains/foo/etl/data/rows.json",
                "packages/platform-core/leaked.parquet",
                "docs/export.csv",
            )
            for rel in blob_paths:
                _write_file(root / rel, "{}\n")

            lower_open_id = "ou_" + "a1b2" * 8
            upper_open_id = "ou_" + "A1B2" * 8
            _write_file(root / "docs" / "note.md", f"Lowercase leak: {lower_open_id}\n")
            _write_file(root / "docs" / "upper.md", f"Uppercase leak: {upper_open_id}\n")
            subprocess.run(["git", "add", "-f", "."], cwd=root, check=True)

            report = _SCANNER.scan_repository(root)
            joined = "\n".join(report.violations)
            for rel in blob_paths:
                self.assertIn(f"[tracked-data-blob] {rel}", joined)
            self.assertIn("[pii-open-id] docs/note.md", joined)
            self.assertIn("[pii-open-id] docs/upper.md", joined)

    def test_git_worktree_passes_and_broken_git_pointer_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            main_repo = base / "main"
            wt_repo = base / "linked-wt"
            main_repo.mkdir()
            subprocess.run(["git", "init", "-q"], cwd=main_repo, check=True)
            subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=main_repo, check=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=main_repo, check=True)
            _build_clean_repo(main_repo)
            subprocess.run(["git", "add", "."], cwd=main_repo, check=True)
            subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=main_repo, check=True)

            subprocess.run(["git", "worktree", "add", "-q", "-b", "wt-check", str(wt_repo)], cwd=main_repo, check=True)
            try:
                self.assertTrue((wt_repo / ".git").is_file())
                wt_report = _SCANNER.scan_repository(wt_repo)
                self.assertEqual(wt_report.violations, [], wt_report.violations)
            finally:
                subprocess.run(["git", "worktree", "remove", "--force", str(wt_repo)], cwd=main_repo, check=False)

            broken_repo = base / "broken"
            _build_clean_repo(broken_repo)
            _write_file(broken_repo / ".git", "gitdir: /nonexistent/broken/gitdir\n")
            broken_report = _SCANNER.scan_repository(broken_repo)
            joined = "\n".join(broken_report.violations)
            self.assertIn("[git-check-error]", joined)

    def test_apps_pillar_and_ui_kit_arc_enforce_strict_anti_leakage_without_cashflow_exemption(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _build_clean_repo(root)

            # Clean apps/ setup including composition roots, valid workspace:* app manifests,
            # and VITE_BI_DOMAIN fallback line in apps/web/src/main.tsx
            _write_file(
                root / "apps" / "web" / "src" / "domain-registry.ts",
                "import { a } from '@local-bi/domain-alpha/web';\nexport const reg = { alpha: a };\n",
            )
            _write_file(
                root / "apps" / "api" / "src" / "domain-registry.ts",
                "import { a } from '@local-bi/domain-alpha/api';\nexport const DEFAULT_API_DOMAIN_ID = 'template-demo';\nexport const reg = { alpha: a };\n",
            )
            _write_file(
                root / "apps" / "web" / "package.json",
                json.dumps(
                    {
                        "name": "@local-bi/web",
                        "dependencies": {
                            "@local-bi/domain-alpha": "workspace:*",
                            "@local-bi/domain-template": "workspace:*",
                        },
                    }
                ),
            )
            _write_file(
                root / "apps" / "api" / "package.json",
                json.dumps(
                    {
                        "name": "@local-bi/api",
                        "dependencies": {
                            "@local-bi/domain-alpha": "workspace:*",
                            "@local-bi/domain-template": "workspace:*",
                        },
                    }
                ),
            )
            _write_file(
                root / "apps" / "web" / "src" / "main.tsx",
                "const activeDomain = import.meta.env.VITE_BI_DOMAIN ?? 'template-demo';\nexport { activeDomain };\n",
            )
            _write_file(
                root / "apps" / "web" / "vite.config.ts",
                "export const re = /\\/domains\\/[^/]+\\/web\\//;\n",
            )
            _write_file(
                root / "apps" / "api" / "src" / "server.ts",
                "import { DEFAULT_API_DOMAIN_ID } from './domain-registry.ts';\nexport const d = DEFAULT_API_DOMAIN_ID;\n",
            )
            _write_file(
                root / "packages" / "ui-kit" / "src" / "arc" / "blocks" / "sample.ts",
                "export const metric = 'revenue';\n",
            )

            clean_report = _SCANNER.scan_repository(root)
            self.assertEqual(clean_report.violations, [], clean_report.violations)

            # 1) 'cashflow' in packages/ui-kit/src/arc/ must now FAIL (exemption removed!)
            _write_file(
                root / "packages" / "ui-kit" / "src" / "arc" / "blocks" / "sample.ts",
                "export const metric = 'cashflow_total';\n",
            )
            # 2) Domain business term or reverse import in apps/web/vite.config.ts and apps/api/src/server.ts must FAIL
            _write_file(
                root / "apps" / "web" / "vite.config.ts",
                "export const bad = 'dwd_cashflow_ledger';\n",
            )
            _write_file(
                root / "apps" / "api" / "src" / "server.ts",
                "import { alphaApi } from '@local-bi/domain-alpha';\nexport const leak = 'cashflow';\nexport { alphaApi };\n",
            )
            # 3) Business term in apps/web/src/main.tsx must FAIL
            _write_file(
                root / "apps" / "web" / "src" / "main.tsx",
                "const activeDomain = import.meta.env.VITE_BI_DOMAIN ?? 'template-demo';\n"
                "export const badTitle = 'enterprise cashflow';\n",
            )
            # 4) Business term or non-workspace:* domain dep in apps/web/package.json must FAIL
            _write_file(
                root / "apps" / "web" / "package.json",
                json.dumps(
                    {
                        "name": "@local-bi/web",
                        "description": "enterprise cashflow portal",
                        "dependencies": {"@local-bi/domain-template": "workspace:*"},
                        "devDependencies": {"@local-bi/domain-alpha": "workspace:*"},
                    }
                ),
            )

            report = _SCANNER.scan_repository(root)
            joined = "\n".join(report.violations)
            self.assertIn(
                "[core-business-term] packages/ui-kit/src/arc/blocks/sample.ts: forbidden term 'cashflow'",
                joined,
            )
            self.assertIn(
                "[core-business-term] apps/web/vite.config.ts: forbidden term 'dwd_cashflow_ledger'",
                joined,
            )
            self.assertIn(
                "[core-backflow] apps/api/src/server.ts: core file imports domain '@local-bi/domain-alpha'",
                joined,
            )
            self.assertIn(
                "[core-business-term] apps/api/src/server.ts: forbidden term 'cashflow'",
                joined,
            )
            self.assertIn(
                "[core-business-term] apps/web/src/main.tsx: forbidden term 'cashflow'",
                joined,
            )
            self.assertIn(
                "[core-business-term] apps/web/package.json: forbidden term 'cashflow'",
                joined,
            )
            self.assertIn(
                "[core-pkg-dep] apps/web/package.json: forbidden dependency '@local-bi/domain-alpha'",
                joined,
            )


if __name__ == "__main__":
    unittest.main()
