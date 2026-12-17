from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any, Mapping
from unittest.mock import patch

from local_bi_etl_core import (
    FileWarmupLedgerStore,
    LakeWriter,
    WarmupReceipt,
    WarmupTierSummary,
)
from pipeline.cli import main as cli_main


def _run_cli(
    argv: list[str],
    *,
    env_override: Mapping[str, str] | None = None,
) -> tuple[int, dict[str, Any]]:
    buf = io.StringIO()
    env_ctx = patch.dict(os.environ, dict(env_override), clear=False) if env_override else contextlib.nullcontext()
    with env_ctx, contextlib.redirect_stdout(buf):
        code = cli_main(argv)
    raw = buf.getvalue().strip()
    return code, json.loads(raw) if raw else {}


def _snapshot_tree(root: Path) -> dict[str, str]:
    if not root.exists():
        return {}
    snap: dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        if p.is_file():
            rel = p.relative_to(root).as_posix()
            snap[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return snap


class PipelineRollbackDrillCliTests(unittest.TestCase):
    def test_cli_rollback_drill_guards_dry_run_live_sla_and_status(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"

            c1, out1 = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "run-local", "--version", "v1-drill"]
            )
            c2, out2 = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "run-local", "--version", "v2-drill"]
            )
            self.assertEqual(c1, 0)
            self.assertEqual(c2, 0)
            self.assertTrue(out1["ok"])
            self.assertEqual(out2["pointer"]["activeVersion"], "v2-drill")

            warmup_store = FileWarmupLedgerStore(lake_root)
            warmup_store.save_receipt(
                WarmupReceipt(
                    ok=True,
                    domain_id="template-demo",
                    data_version="v1-drill",
                    run_id="warmup-v1-test",
                    idempotency_key="warmup:template-demo:v1-drill",
                    dry_run=False,
                    skipped_duplicate=False,
                    forced=False,
                    total_planned=2,
                    total_succeeded=2,
                    total_failed=0,
                    total_skipped=0,
                    max_observed_concurrency=2,
                    started_at="2026-12-10T19:10:00+08:00",
                    completed_at="2026-12-10T19:10:01+08:00",
                    duration_ms=42.5,
                    tier_summaries=(
                        WarmupTierSummary(tier=1, planned=2, succeeded=2, failed=0, skipped=0, duration_ms=40.0),
                    ),
                    receipts=(),
                )
            )

            v1_dir = LakeWriter(lake_root).version_dir("template-demo", "v1-drill")
            v2_dir = LakeWriter(lake_root).version_dir("template-demo", "v2-drill")
            v1_before = _snapshot_tree(v1_dir)
            v2_before = _snapshot_tree(v2_dir)
            disk_before_drill = _snapshot_tree(lake_root)

            guard_code, guard_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "rollback-drill"]
            )
            self.assertEqual(guard_code, 1)
            self.assertFalse(guard_out["ok"])
            self.assertEqual(_snapshot_tree(lake_root), disk_before_drill)

            dry_code, dry_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "rollback-drill", "--dry-run"]
            )
            self.assertEqual(dry_code, 0)
            self.assertTrue(dry_out["ok"])
            self.assertEqual(dry_out["command"], "rollback-drill")
            self.assertTrue(dry_out["dry_run"])
            self.assertFalse(dry_out["mutated"])
            self.assertEqual(dry_out["from_version"], "v2-drill")
            self.assertEqual(dry_out["to_version"], "v1-drill")
            self.assertEqual(dry_out["active_version_after"], "v2-drill")
            self.assertTrue(dry_out["within_sla"])
            self.assertTrue(dry_out["immutable_artifacts_intact"])
            self.assertEqual(_snapshot_tree(lake_root), disk_before_drill)

            live_code, live_out = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "rollback-drill",
                    "--yes",
                    "--reason",
                    "incident-42",
                ]
            )
            self.assertEqual(live_code, 0)
            self.assertTrue(live_out["ok"])
            self.assertEqual(live_out["command"], "rollback-drill")
            self.assertFalse(live_out["dry_run"])
            self.assertTrue(live_out["mutated"])
            self.assertEqual(live_out["from_version"], "v2-drill")
            self.assertEqual(live_out["to_version"], "v1-drill")
            self.assertEqual(live_out["active_version_after"], "v1-drill")
            self.assertLess(live_out["elapsed_ms"], 1000.0)
            self.assertEqual(live_out["sla_ms"], 1000.0)
            self.assertTrue(live_out["within_sla"])
            self.assertTrue(live_out["immutable_artifacts_intact"])
            self.assertEqual(live_out["pointer"]["activeVersion"], "v1-drill")
            self.assertEqual(live_out["pointer"]["previousVersion"], "v2-drill")
            self.assertTrue(str(live_out["receipt"]["drillId"]).startswith("drill-"))
            self.assertIsNotNone(live_out["receipt"]["toManifestSha256"])
            self.assertEqual(live_out["receipt"]["activeVersionAfter"], "v1-drill")
            self.assertEqual(live_out["receipt"]["actorScope"], "admin")

            self.assertEqual(_snapshot_tree(v1_dir), v1_before)
            self.assertEqual(_snapshot_tree(v2_dir), v2_before)

            st_code, st_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "status"]
            )
            self.assertEqual(st_code, 0)
            self.assertTrue(st_out["ok"])
            self.assertEqual(st_out["active_version"], "v1-drill")
            self.assertIsNotNone(st_out["latest_rollback_drill"])
            self.assertEqual(
                st_out["latest_rollback_drill"]["drillId"],
                live_out["receipt"]["drillId"],
            )
            self.assertIsNotNone(st_out["latest_warmup"])
            self.assertEqual(st_out["latest_warmup"]["data_version"], "v1-drill")

            rb_code, rb_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "rollback", "--yes", "--reason", "restore-v2"]
            )
            self.assertEqual(rb_code, 0)
            self.assertTrue(rb_out["ok"])
            self.assertEqual(rb_out["command"], "rollback")
            self.assertIn("elapsed_ms", rb_out)
            self.assertEqual(rb_out["sla_ms"], 1000.0)
            self.assertTrue(rb_out["within_sla"])
            self.assertEqual(rb_out["pointer"]["activeVersion"], "v2-drill")

            st2_code, st2_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "status"]
            )
            self.assertEqual(st2_code, 0)
            self.assertIsNone(st2_out["latest_warmup"])

    def test_cli_rollback_drill_fails_closed_on_missing_previous_and_bad_sla(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            c1, _ = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "run-local", "--version", "v1-only"]
            )
            self.assertEqual(c1, 0)

            miss_code, miss_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "rollback-drill", "--yes"]
            )
            self.assertEqual(miss_code, 1)
            self.assertFalse(miss_out["ok"])

            bad_sla_code, bad_sla_out = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "rollback-drill",
                    "--dry-run",
                    "--sla-ms",
                    "1.0",
                ]
            )
            self.assertEqual(bad_sla_code, 1)
            self.assertFalse(bad_sla_out["ok"])


if __name__ == "__main__":
    unittest.main()
