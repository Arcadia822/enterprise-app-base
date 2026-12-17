from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

from pipeline import cli as pipeline_cli


def _capture_main(
    argv: list[str],
    *,
    org_sync_runner: pipeline_cli.OrgSyncRunner | None = None,
) -> tuple[int, dict[str, Any]]:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        code = pipeline_cli.main(argv, org_sync_runner=org_sync_runner)
    return code, json.loads(buf.getvalue())


def _valid_snapshot_payload() -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "providerId": "mock",
        "generatedAt": "2026-12-10T11:00:00.000Z",
        "cursor": None,
        "departments": [
            {
                "deptId": "dept_root",
                "externalId": "0",
                "parentDeptId": None,
                "name": "Root",
                "ancestorDeptIds": ["dept_root"],
                "externalProvider": "mock",
                "isDeleted": False,
                "lastEventTs": 1,
                "lastEventId": "evt-1",
                "unresolvedParent": False,
            }
        ],
        "users": [
            {
                "userId": "mock:u-1",
                "externalProvider": "mock",
                "externalSubjectId": "u-1",
                "displayName": "Analyst",
                "primaryDeptId": "dept_root",
                "status": "active",
                "ancestorDeptIds": ["dept_root"],
                "deptIds": ["dept_root"],
                "roles": ["platform_user"],
                "permVersion": 1,
                "isSynthetic": True,
                "lastEventTs": 1,
                "lastEventId": "evt-2",
            }
        ],
        "dedupEventIds": ["evt-1", "evt-2"],
    }


def _reconcile_report(*, ok: bool, dry_run: bool, tripped: bool = False) -> dict[str, Any]:
    return {
        "ok": ok,
        "providerId": "mock",
        "dryRun": dry_run,
        "applied": ok and not dry_run,
        "startedAt": "2026-12-10T11:00:00.000Z",
        "completedAt": "2026-12-10T11:00:01.000Z",
        "departmentsCreated": 1,
        "departmentsUpdated": 0,
        "departmentsDeleted": 0,
        "usersCreated": 1,
        "usersUpdated": 0,
        "usersDeactivated": 2 if tripped else 0,
        "sessionsRevoked": 0,
        "sessionsSynced": 0,
        "orphanedDeptIds": [],
        "orphanedUserIds": [],
        "circuitBreaker": {
            "tripped": tripped,
            "thresholdRatio": 0.1,
            "minBaseline": 10,
            "baselineActiveCount": 10 if tripped else 1,
            "pendingDeactivationCount": 2 if tripped else 0,
            "observedRatio": 0.2 if tripped else 0.0,
            "overridden": False,
        },
        "cursor": {
            "providerId": "mock",
            "cursor": None,
            "watermarkTs": 1,
            "updatedAt": "2026-12-10T11:00:01.000Z",
        },
    }


class PipelineOrgSyncTests(unittest.TestCase):
    def test_validate_org_snapshot_rejects_invalid_and_accepts_v1(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            missing = root / "missing.json"
            ok, err = pipeline_cli.validate_org_snapshot(missing)
            self.assertFalse(ok)
            self.assertIn("not found", err["error"])

            malformed = root / "malformed.json"
            malformed.write_text("{not valid json", encoding="utf-8")
            ok, err = pipeline_cli.validate_org_snapshot(malformed)
            self.assertFalse(ok)
            self.assertIn("Malformed", err["error"])

            wrong_ver = root / "v2.json"
            bad_payload = _valid_snapshot_payload()
            bad_payload["schemaVersion"] = 2
            wrong_ver.write_text(json.dumps(bad_payload), encoding="utf-8")
            ok, err = pipeline_cli.validate_org_snapshot(wrong_ver)
            self.assertFalse(ok)
            self.assertIn("schemaVersion", err["error"])

            bool_ver = root / "bool_ver.json"
            bool_payload = _valid_snapshot_payload()
            bool_payload["schemaVersion"] = True
            bool_ver.write_text(json.dumps(bool_payload), encoding="utf-8")
            ok, err = pipeline_cli.validate_org_snapshot(bool_ver)
            self.assertFalse(ok)
            self.assertIn("schemaVersion", err["error"])

            valid = root / "org-directory.json"
            valid.write_text(json.dumps(_valid_snapshot_payload()), encoding="utf-8")
            ok, summary = pipeline_cli.validate_org_snapshot(valid)
            self.assertTrue(ok)
            self.assertEqual(summary["schema_version"], 1)
            self.assertEqual(summary["provider_id"], "mock")
            self.assertEqual(summary["department_count"], 1)
            self.assertEqual(summary["user_count"], 1)

    def test_run_local_require_org_snapshot_fails_closed_and_succeeds_with_valid_snapshot(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"

            code, out = _capture_main([
                "--lake-root",
                str(lake_root),
                "run-local",
                "--require-org-snapshot",
                "--dry-run",
            ])
            self.assertEqual(code, 1)
            self.assertFalse(out["ok"])
            self.assertEqual(out["stage"], "org-snapshot-check")
            self.assertFalse(lake_root.exists())

            snapshot_path = pipeline_cli.default_org_snapshot_path(lake_root)
            snapshot_path.parent.mkdir(parents=True, exist_ok=True)
            snapshot_path.write_text(json.dumps({"schemaVersion": 99}), encoding="utf-8")

            code_bad, out_bad = _capture_main([
                "--lake-root",
                str(lake_root),
                "run-local",
                "--require-org-snapshot",
                "--dry-run",
            ])
            self.assertEqual(code_bad, 1)
            self.assertEqual(out_bad["stage"], "org-snapshot-check")
            self.assertFalse((lake_root / "template-demo").exists())

            snapshot_path.write_text(json.dumps(_valid_snapshot_payload()), encoding="utf-8")
            code_ok, out_ok = _capture_main([
                "--lake-root",
                str(lake_root),
                "run-local",
                "--require-org-snapshot",
                "--dry-run",
            ])
            self.assertEqual(code_ok, 0)
            self.assertTrue(out_ok["ok"])
            self.assertTrue(out_ok["gates_passed"])
            self.assertEqual(out_ok["org_snapshot"]["department_count"], 1)
            self.assertEqual(out_ok["org_snapshot"]["user_count"], 1)
            self.assertFalse((lake_root / "template-demo").exists())

    def test_run_local_org_reconcile_aborts_before_etl_on_circuit_breaker(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            seen_cmds: list[list[str]] = []

            def tripped_runner(cmd: list[str]) -> subprocess.CompletedProcess[str]:
                seen_cmds.append(cmd)
                return subprocess.CompletedProcess(
                    args=cmd,
                    returncode=1,
                    stdout=json.dumps(_reconcile_report(ok=False, dry_run=False, tripped=True)),
                    stderr="",
                )

            code, out = _capture_main(
                [
                    "--lake-root",
                    str(lake_root),
                    "run-local",
                    "--org-reconcile",
                    "--org-provider",
                    "mock",
                    "--max-deactivation-ratio",
                    "0.1",
                    "--min-baseline",
                    "10",
                ],
                org_sync_runner=tripped_runner,
            )
            self.assertEqual(code, 1)
            self.assertFalse(out["ok"])
            self.assertEqual(out["stage"], "org-reconcile")
            self.assertTrue(out["report"]["circuitBreaker"]["tripped"])
            self.assertFalse(lake_root.exists())
            self.assertEqual(len(seen_cmds), 1)
            self.assertIn("--max-deactivation-ratio", seen_cmds[0])
            self.assertIn("--min-baseline", seen_cmds[0])

    def test_org_reconcile_dry_run_forwards_flag_and_writes_zero_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            seen_cmds: list[list[str]] = []

            def dry_runner(cmd: list[str]) -> subprocess.CompletedProcess[str]:
                seen_cmds.append(cmd)
                return subprocess.CompletedProcess(
                    args=cmd,
                    returncode=0,
                    stdout=json.dumps(_reconcile_report(ok=True, dry_run=True, tripped=False)),
                    stderr="",
                )

            code, out = _capture_main(
                [
                    "--lake-root",
                    str(lake_root),
                    "org-reconcile",
                    "--provider",
                    "mock",
                    "--dry-run",
                    "--force-circuit-override",
                ],
                org_sync_runner=dry_runner,
            )
            self.assertEqual(code, 0)
            self.assertTrue(out["ok"])
            self.assertEqual(out["command"], "org-reconcile")
            self.assertTrue(out["dry_run"])
            self.assertTrue(out["report"]["dryRun"])
            self.assertFalse(lake_root.exists())

            expected_snapshot = str(pipeline_cli.default_org_snapshot_path(lake_root.resolve()))
            self.assertEqual(len(seen_cmds), 1)
            cmd = seen_cmds[0]
            self.assertEqual(cmd[0], "bun")
            self.assertTrue(cmd[1].endswith("packages/platform-core/src/org-sync/cli.ts"))
            self.assertIn("reconcile", cmd)
            self.assertIn("--dry-run", cmd)
            self.assertIn("--force-circuit-override", cmd)
            self.assertIn(expected_snapshot, cmd)

            def fail_runner(argv: list[str]) -> subprocess.CompletedProcess[str]:
                return subprocess.CompletedProcess(
                    args=argv,
                    returncode=1,
                    stdout=json.dumps(_reconcile_report(ok=False, dry_run=True, tripped=True)),
                    stderr="",
                )

            fail_code, fail_out = _capture_main(
                ["--lake-root", str(lake_root), "org-reconcile", "--provider", "mock", "--dry-run"],
                org_sync_runner=fail_runner,
            )
            self.assertEqual(fail_code, 1)
            self.assertFalse(fail_out["ok"])
            self.assertIn("circuit breaker", fail_out["error"].lower())
            self.assertTrue(fail_out["report"]["circuitBreaker"]["tripped"])

    def test_run_local_org_reconcile_dry_run_succeeds_without_writes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"

            def ok_dry_runner(cmd: list[str]) -> subprocess.CompletedProcess[str]:
                self.assertIn("--dry-run", cmd)
                return subprocess.CompletedProcess(
                    args=cmd,
                    returncode=0,
                    stdout=json.dumps(_reconcile_report(ok=True, dry_run=True, tripped=False)),
                    stderr="",
                )

            code, out = _capture_main(
                [
                    "--lake-root",
                    str(lake_root),
                    "run-local",
                    "--org-reconcile",
                    "--org-provider",
                    "mock",
                    "--dry-run",
                ],
                org_sync_runner=ok_dry_runner,
            )
            self.assertEqual(code, 0)
            self.assertTrue(out["ok"])
            self.assertTrue(out["gates_passed"])
            self.assertEqual(out["org_reconciliation"]["provider"], "mock")
            self.assertTrue(out["org_reconciliation"]["report"]["dryRun"])
            self.assertFalse(lake_root.exists())

    def test_default_run_local_dry_run_remains_backward_compatible(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            code, out = _capture_main([
                "--lake-root",
                str(lake_root),
                "run-local",
                "--dry-run",
            ])
            self.assertEqual(code, 0)
            self.assertTrue(out["ok"])
            self.assertEqual(out["command"], "run-local")
            self.assertTrue(out["gates_passed"])
            self.assertNotIn("org_reconciliation", out)
            self.assertNotIn("org_snapshot", out)
            self.assertFalse(lake_root.exists())

    def _run_pipeline_subprocess(self, args: list[str]) -> subprocess.CompletedProcess[str]:
        repo_root = pipeline_cli.REPO_ROOT
        env = dict(os.environ)
        python_paths = [
            str(repo_root / "packages/feishu-bitable/src"),
            str(repo_root / "services/etl-core/src"),
            str(repo_root / "services/pipeline/src"),
            str(repo_root),
        ]
        existing_pp = env.get("PYTHONPATH", "").strip()
        if existing_pp:
            python_paths.append(existing_pp)
        env["PYTHONPATH"] = os.pathsep.join(python_paths)
        return subprocess.run(
            [sys.executable, "-m", "pipeline.cli", *args],
            cwd=str(repo_root),
            env=env,
            capture_output=True,
            text=True,
        )

    def test_real_subprocess_org_reconcile_dry_run_writes_zero_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            proc = self._run_pipeline_subprocess([
                "--lake-root",
                str(lake_root),
                "org-reconcile",
                "--provider",
                "mock",
                "--dry-run",
            ])
            self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr}\nstdout={proc.stdout}")
            out = json.loads(proc.stdout)
            self.assertTrue(out["ok"])
            self.assertEqual(out["command"], "org-reconcile")
            self.assertEqual(out["provider"], "mock")
            self.assertTrue(out["dry_run"])
            self.assertTrue(out["report"]["ok"])
            self.assertTrue(out["report"]["dryRun"])
            self.assertFalse(out["report"]["applied"])
            self.assertGreaterEqual(out["report"]["departmentsCreated"], 4)
            self.assertGreaterEqual(out["report"]["usersCreated"], 3)
            self.assertFalse(lake_root.exists())

    def test_real_subprocess_run_local_with_org_reconcile_writes_snapshot_and_passes_gates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            proc = self._run_pipeline_subprocess([
                "run-local",
                "--domain",
                "template-demo",
                "--lake-root",
                str(lake_root),
                "--version",
                "test-org-v1",
                "--org-reconcile",
                "--org-provider",
                "mock",
            ])
            self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr}\nstdout={proc.stdout}")
            out = json.loads(proc.stdout)
            self.assertTrue(out["ok"])
            self.assertEqual(out["command"], "run-local")
            self.assertEqual(out["domain_id"], "template-demo")
            self.assertEqual(out["data_version"], "test-org-v1")
            self.assertTrue(out["gates_passed"])
            self.assertEqual(out["org_reconciliation"]["provider"], "mock")
            self.assertTrue(out["org_reconciliation"]["report"]["applied"])

            snapshot_path = lake_root / "_platform" / "org-directory.json"
            self.assertTrue(snapshot_path.is_file())
            snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
            self.assertEqual(snapshot["schemaVersion"], 1)
            self.assertEqual(snapshot["providerId"], "mock")
            self.assertGreaterEqual(len(snapshot["departments"]), 4)
            self.assertGreaterEqual(len(snapshot["users"]), 3)

            ok_snap, summary = pipeline_cli.validate_org_snapshot(snapshot_path)
            self.assertTrue(ok_snap)
            self.assertEqual(summary["schema_version"], 1)


if __name__ == "__main__":
    unittest.main()
