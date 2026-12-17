from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any, Mapping
from unittest.mock import patch

from feishu_bitable_kit import HttpResponse
from local_bi_etl_core import (
    FileSchedulerStore,
    InMemoryAlertNotifier,
    InMemoryReportDeliveryAdapter,
)
from domains._template.etl.fixtures import generate_template_synthetic_fixtures
from pipeline.cli import main as cli_main

REPO_ROOT = Path(__file__).resolve().parents[3]


def _copy_fixtures(target_dir: Path) -> None:
    generate_template_synthetic_fixtures(target_dir)


def _snapshot_tree(root: Path) -> dict[str, str]:
    if not root.exists():
        return {}
    snap: dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_dir():
            snap[rel + "/"] = "<dir>"
        else:
            snap[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return snap


def _run_cli(
    argv: list[str],
    *,
    env_override: Mapping[str, str] | None = None,
    org_sync_runner: Any = None,
    http_transport: Any = None,
    alert_notifier: Any = None,
    report_delivery_adapter: Any = None,
) -> tuple[int, dict[str, Any]]:
    buf = io.StringIO()
    env_ctx = (
        patch.dict(os.environ, dict(env_override), clear=False)
        if env_override
        else contextlib.nullcontext()
    )
    with env_ctx, contextlib.redirect_stdout(buf):
        code = cli_main(
            argv,
            org_sync_runner=org_sync_runner,
            http_transport=http_transport,
            alert_notifier=alert_notifier,
            report_delivery_adapter=report_delivery_adapter,
        )
    raw = buf.getvalue().strip()
    return code, json.loads(raw) if raw else {}


class _FailingWebhookTransport:
    def __init__(self, *, status: int = 500, body_text: str = "") -> None:
        self.status = status
        self.body_text = body_text
        self.calls: list[tuple[str, str, dict[str, Any]]] = []

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        del headers, timeout
        parsed = json.loads(body.decode("utf-8")) if body else {}
        self.calls.append((method, url, parsed))
        return HttpResponse(
            status=self.status,
            headers={"Content-Type": "application/json"},
            body=self.body_text.encode("utf-8"),
        )


def _stub_org_sync_runner(argv: list[str]) -> subprocess.CompletedProcess[str]:
    dry_run = "--dry-run" in argv
    out_idx = argv.index("--out") + 1
    out_path = Path(argv[out_idx])
    if not dry_run:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "providerId": "mock",
                    "generatedAt": "2026-12-10T19:00:00+08:00",
                    "departments": [{"deptId": "dept_root", "name": "Root"}],
                    "users": [{"userId": "mock:u-1", "status": "active"}],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
    payload = {
        "ok": True,
        "report": {
            "ok": True,
            "providerId": "mock",
            "dryRun": dry_run,
            "applied": not dry_run,
            "circuitBreaker": {"tripped": False},
        },
    }
    return subprocess.CompletedProcess(
        args=argv,
        returncode=0,
        stdout=json.dumps(payload),
        stderr="",
    )


class PipelineDailySchedulerCliTests(unittest.TestCase):
    def test_schedule_plan_valid_and_invalid_windows_fail_closed(self) -> None:
        c_ok, out_ok = _run_cli(
            [
                "--domain",
                "template-demo",
                "schedule-plan",
                "--biz-date",
                "2026-12-10",
            ]
        )
        self.assertEqual(c_ok, 0, msg=str(out_ok))
        self.assertTrue(out_ok["ok"])
        self.assertEqual(out_ok["command"], "schedule-plan")
        self.assertEqual(out_ok["window"]["window_id"], "1900")
        self.assertEqual(out_ok["window"]["timezone"], "Asia/Shanghai")
        self.assertEqual(out_ok["plan"]["batch_start_at"], "2026-12-10T19:00:00+08:00")
        self.assertEqual(out_ok["plan"]["report_dispatch_at"], "2026-12-10T19:00:00+08:00")

        for bad_win in ("1700-1830", "1900-2000"):
            c_bad_win, out_bad_win = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "schedule-plan",
                    "--biz-date",
                    "2026-12-10",
                    "--window",
                    bad_win,
                ]
            )
            self.assertEqual(c_bad_win, 1)
            self.assertFalse(out_bad_win["ok"])
            self.assertEqual(out_bad_win["command"], "schedule-plan")
            self.assertIn("19:00-19:59", out_bad_win["error"])

        c_bad_date, out_bad_date = _run_cli(
            [
                "--domain",
                "template-demo",
                "schedule-plan",
                "--biz-date",
                "2026-13-45",
            ]
        )
        self.assertEqual(c_bad_date, 1)
        self.assertFalse(out_bad_date["ok"])
        self.assertEqual(out_bad_date["command"], "schedule-plan")

    def test_daily_run_template_demo_e2e_scope_isolation_and_idempotency(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "src"
            lake_root = root / "lake"
            _copy_fixtures(src_dir)
            sink = InMemoryReportDeliveryAdapter()

            c1, out1 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(src_dir),
                    "--biz-date",
                    "2026-12-10",
                    "--version",
                    "v-day1",
                    "--org-reconcile",
                ],
                org_sync_runner=_stub_org_sync_runner,
                report_delivery_adapter=sink,
            )
            self.assertEqual(c1, 0, msg=str(out1))
            self.assertTrue(out1["ok"])
            self.assertEqual(out1["command"], "daily-run")
            self.assertEqual(out1["source_mode"], "local-synthetic")
            self.assertTrue(out1["is_synthetic"])
            self.assertTrue(out1["gates_passed"])
            self.assertFalse(out1["skipped_duplicate"])
            self.assertTrue(out1["reports_dispatched"])
            self.assertEqual(out1["active_version"], "v-day1")
            self.assertTrue((lake_root / "_platform" / "org-directory.json").is_file())
            self.assertTrue(
                (lake_root / "template-demo" / "lake" / "v=v-day1" / "ads" / "summary_cube.parquet").is_file()
            )
            self.assertTrue(
                (lake_root / "template-demo" / "lake" / "v=v-day1" / "ads" / "summary_cube.json").is_file()
            )

            delivered_keys = sorted(p.target_key for p, _, _, _ in sink.deliveries)
            self.assertEqual(delivered_keys, ["DEPT_NORTH", "DEPT_SOUTH"])
            dept_deliveries = [p for p, _, _, _ in sink.deliveries if p.report_scope == "department"]
            self.assertEqual(len(dept_deliveries), 2)
            for payload, target, _, ver in sink.deliveries:
                self.assertTrue(payload.is_synthetic)
                self.assertEqual(ver, "v-day1")
                dept_name = payload.summary["attribution_dept"]
                for other_payload in dept_deliveries:
                    other_dept = other_payload.summary["attribution_dept"]
                    if other_dept != dept_name:
                        self.assertNotIn(other_dept, payload.rendered_zh)
                        self.assertNotIn(other_dept, payload.rendered_en)

            cs, status_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "status"]
            )
            self.assertEqual(cs, 0)
            self.assertIsNotNone(status_out["latest_scheduler_run"])
            self.assertEqual(status_out["latest_scheduler_run"]["status"], "SUCCEEDED")
            self.assertEqual(status_out["latest_scheduler_run"]["data_version"], "v-day1")

            count_before_dup = len(sink.deliveries)
            c2, out2 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(src_dir),
                    "--biz-date",
                    "2026-12-10",
                    "--version",
                    "v-day1-dup",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c2, 0, msg=str(out2))
            self.assertTrue(out2["skipped_duplicate"])
            self.assertEqual(out2["data_version"], "v-day1")
            self.assertEqual(len(sink.deliveries), count_before_dup)
            self.assertFalse((lake_root / "template-demo" / "lake" / "v=v-day1-dup").exists())

            c3, out3 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(src_dir),
                    "--biz-date",
                    "2026-12-10",
                    "--version",
                    "v-day1-forced",
                    "--force",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c3, 0, msg=str(out3))
            self.assertFalse(out3["skipped_duplicate"])
            self.assertEqual(out3["active_version"], "v-day1-forced")
            self.assertTrue(out3["reports_dispatched"])
            self.assertEqual(len(sink.deliveries), count_before_dup * 2)

    def test_split_1900_batch_and_2000_push_report_idempotency(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "src"
            lake_root = root / "lake"
            _copy_fixtures(src_dir)
            sink = InMemoryReportDeliveryAdapter()

            c1, out1 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(src_dir),
                    "--biz-date",
                    "2026-12-10",
                    "--version",
                    "v-1900",
                    "--no-push-reports",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c1, 0, msg=str(out1))
            self.assertFalse(out1["reports_dispatched"])
            self.assertEqual(out1["deliveries"], [])
            self.assertEqual(len(sink.deliveries), 0)

            c2, out2 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "push-report",
                    "--biz-date",
                    "2026-12-10",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c2, 0, msg=str(out2))
            self.assertTrue(out2["ok"])
            self.assertEqual(out2["command"], "push-report")
            self.assertFalse(out2["skipped_duplicate"])
            self.assertTrue(out2["reports_dispatched"])
            first_push_count = len(sink.deliveries)
            self.assertGreater(first_push_count, 1)

            c3, out3 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "push-report",
                    "--biz-date",
                    "2026-12-10",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c3, 0, msg=str(out3))
            self.assertTrue(out3["skipped_duplicate"])
            self.assertEqual(out3["deliveries"], [])
            self.assertEqual(len(sink.deliveries), first_push_count)

            c4, out4 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "push-report",
                    "--biz-date",
                    "2026-12-10",
                    "--force",
                    "--target",
                    "DEPT_NORTH",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c4, 0, msg=str(out4))
            self.assertEqual(len(sink.deliveries), first_push_count + 1)
            self.assertEqual(sink.deliveries[-1][0].target_key, "DEPT_NORTH")

    def test_gate_failure_retains_v1_blocks_dispatch_emits_alert_and_blocks_push_report(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "src"
            lake_root = root / "lake"
            _copy_fixtures(src_dir)
            sink = InMemoryReportDeliveryAdapter()
            notifier = InMemoryAlertNotifier()

            c1, out1 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(src_dir),
                    "--biz-date",
                    "2026-12-09",
                    "--version",
                    "v1",
                ],
                alert_notifier=notifier,
                report_delivery_adapter=sink,
            )
            self.assertEqual(c1, 0, msg=str(out1))
            day1_deliveries = len(sink.deliveries)
            self.assertGreater(day1_deliveries, 0)
            self.assertEqual(len(notifier.events), 0)

            items_path = src_dir / "work_items.json"
            items_payload = json.loads(items_path.read_text(encoding="utf-8"))
            items_payload["records"][0]["fields"]["Department"] = ""
            items_path.write_text(
                json.dumps(items_payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )

            c2, out2 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(src_dir),
                    "--biz-date",
                    "2026-12-10",
                    "--version",
                    "v2",
                ],
                alert_notifier=notifier,
                report_delivery_adapter=sink,
            )
            self.assertEqual(c2, 1)
            self.assertFalse(out2["ok"])
            self.assertFalse(out2["gates_passed"])
            self.assertEqual(out2["blocked_stage"], "post_transform")
            self.assertEqual(out2["active_version"], "v1")
            self.assertEqual(out2["retained_version"], "v1")
            self.assertTrue(out2["fallback_to_retained"])
            self.assertFalse(out2["reports_dispatched"])
            self.assertEqual(len(sink.deliveries), day1_deliveries)
            self.assertGreaterEqual(len(notifier.events), 1)
            self.assertFalse((lake_root / "template-demo" / "lake" / "v=v2").exists())

            c3, out3 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "push-report",
                    "--biz-date",
                    "2026-12-10",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c3, 1)
            self.assertFalse(out3["ok"])
            self.assertFalse(out3["reports_dispatched"])
            self.assertIn("BLOCKED", out3["error"])
            self.assertEqual(len(sink.deliveries), day1_deliveries)

            c4, out4 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(src_dir),
                    "--biz-date",
                    "2026-12-09",
                    "--version",
                    "v3",
                    "--force",
                ],
                alert_notifier=notifier,
                report_delivery_adapter=sink,
            )
            self.assertEqual(c4, 1)
            self.assertFalse(out4["ok"])
            c5, out5 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "push-report",
                    "--biz-date",
                    "2026-12-09",
                    "--force",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c5, 1)
            self.assertFalse(out5["ok"])
            self.assertIn("BLOCKED", out5["error"])
            self.assertEqual(len(sink.deliveries), day1_deliveries)

    def test_dry_run_zero_side_effects_for_daily_run_and_push_report(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "src"
            lake_root = root / "lake"
            _copy_fixtures(src_dir)
            sink = InMemoryReportDeliveryAdapter()
            notifier = InMemoryAlertNotifier()

            snap_before_daily = _snapshot_tree(lake_root)
            c1, out1 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(src_dir),
                    "--biz-date",
                    "2026-12-10",
                    "--dry-run",
                    "--org-reconcile",
                ],
                org_sync_runner=_stub_org_sync_runner,
                alert_notifier=notifier,
                report_delivery_adapter=sink,
            )
            self.assertEqual(c1, 0, msg=str(out1))
            self.assertTrue(out1["ok"])
            self.assertTrue(out1["dry_run"])
            self.assertFalse(out1["reports_dispatched"])
            self.assertGreater(len(out1["deliveries"]), 0)
            self.assertTrue(all(d["status"] == "DRY_RUN" for d in out1["deliveries"]))
            self.assertEqual(_snapshot_tree(lake_root), snap_before_daily)
            self.assertEqual(len(sink.deliveries), 0)
            self.assertEqual(len(notifier.events), 0)

            c2, out2 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(src_dir),
                    "--biz-date",
                    "2026-12-10",
                    "--no-push-reports",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c2, 0, msg=str(out2))
            snap_before_push = _snapshot_tree(lake_root)

            c3, out3 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "push-report",
                    "--biz-date",
                    "2026-12-10",
                    "--dry-run",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c3, 0, msg=str(out3))
            self.assertTrue(out3["ok"])
            self.assertTrue(out3["dry_run"])
            self.assertFalse(out3["reports_dispatched"])
            self.assertGreater(len(out3["deliveries"]), 0)
            self.assertTrue(all(d["status"] == "DRY_RUN" for d in out3["deliveries"]))
            self.assertEqual(_snapshot_tree(lake_root), snap_before_push)
            self.assertEqual(len(sink.deliveries), 0)

    def test_template_demo_daily_run_without_foreign_pack(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            template_src_dir = root / "template-src"
            generate_template_synthetic_fixtures(template_src_dir)
            lake_root = root / "lake"
            sink = InMemoryReportDeliveryAdapter()

            c1, out1 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(template_src_dir),
                    "--biz-date",
                    "2026-12-10",
                    "--version",
                    "v-tpl-1",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c1, 0, msg=str(out1))
            self.assertTrue(out1["ok"])
            self.assertEqual(out1["domain_id"], "template-demo")
            self.assertEqual(out1["active_version"], "v-tpl-1")
            self.assertTrue(out1["reports_dispatched"])
            delivered_keys = sorted(p.target_key for p, _, _, _ in sink.deliveries)
            self.assertEqual(delivered_keys, ["DEPT_NORTH", "DEPT_SOUTH"])

    def test_failing_webhook_delivery_redacts_secrets_and_lock_conflict_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lake_root = root / "lake"

            hook_token = "super-secret-report-hook-token-999"
            hook_secret = "super-secret-report-hmac-888"
            webhook_url = f"https://open.feishu.cn/open-apis/bot/v2/hook/{hook_token}"
            transport = _FailingWebhookTransport(
                status=500,
                body_text=f"failed calling {webhook_url} with secret={hook_secret}",
            )

            c1, out1 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--biz-date",
                    "2026-12-10",
                    "--delivery-mode",
                    "feishu-webhook",
                    "--report-webhook-url",
                    webhook_url,
                    "--report-webhook-secret",
                    hook_secret,
                ],
                http_transport=transport,
            )
            self.assertEqual(c1, 1)
            self.assertFalse(out1["ok"])
            self.assertFalse(out1["reports_dispatched"])
            self.assertGreater(len(transport.calls), 0)
            stdout_json = json.dumps(out1, ensure_ascii=False)
            self.assertNotIn(hook_token, stdout_json)
            self.assertNotIn(hook_secret, stdout_json)

            store = FileSchedulerStore(lake_root, lock_ttl_seconds=3600)
            lock = store.acquire_lock(
                "template-demo",
                "2026-12-11",
                "1900",
                owner_run_id="other-active-writer",
            )
            try:
                c2, out2 = _run_cli(
                    [
                        "--domain",
                        "template-demo",
                        "--lake-root",
                        str(lake_root),
                        "daily-run",
                        "--source",
                        "synthetic",
                        "--biz-date",
                        "2026-12-11",
                    ]
                )
                self.assertEqual(c2, 1)
                self.assertFalse(out2["ok"])
                self.assertEqual(out2["stage"], "scheduler-lock")
            finally:
                store.release_lock(lock)

    def test_org_reconcile_failure_blocks_daily_run_and_subprocess_schedule_plan(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "src"
            lake_root = root / "lake"
            _copy_fixtures(src_dir)
            sink = InMemoryReportDeliveryAdapter()
            notifier = InMemoryAlertNotifier()

            c1, _ = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(src_dir),
                    "--biz-date",
                    "2026-12-09",
                    "--version",
                    "v1",
                ],
                report_delivery_adapter=sink,
            )
            self.assertEqual(c1, 0)
            baseline_deliveries = len(sink.deliveries)

            def _tripped_org_sync(argv: list[str]) -> subprocess.CompletedProcess[str]:
                return subprocess.CompletedProcess(
                    args=argv,
                    returncode=1,
                    stdout=json.dumps(
                        {
                            "ok": False,
                            "report": {
                                "ok": False,
                                "circuitBreaker": {"tripped": True},
                            },
                        }
                    ),
                    stderr="",
                )

            c2, out2 = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--source",
                    "synthetic",
                    "--source-dir",
                    str(src_dir),
                    "--biz-date",
                    "2026-12-10",
                    "--version",
                    "v2",
                    "--org-reconcile",
                ],
                org_sync_runner=_tripped_org_sync,
                alert_notifier=notifier,
                report_delivery_adapter=sink,
            )
            self.assertEqual(c2, 1)
            self.assertFalse(out2["ok"])
            self.assertEqual(out2["blocked_stage"], "org_reconcile")
            self.assertEqual(out2["active_version"], "v1")
            self.assertEqual(out2["retained_version"], "v1")
            self.assertTrue(out2["fallback_to_retained"])
            self.assertFalse(out2["reports_dispatched"])
            self.assertEqual(len(sink.deliveries), baseline_deliveries)
            self.assertEqual(len(notifier.events), 1)
            self.assertEqual(notifier.events[0].code, "ORG_RECONCILE_FAILED")

        env = dict(os.environ)
        py_path = os.pathsep.join(
            [
                str(REPO_ROOT / "packages/feishu-bitable/src"),
                str(REPO_ROOT / "services/etl-core/src"),
                str(REPO_ROOT / "services/pipeline/src"),
                str(REPO_ROOT),
            ]
        )
        env["PYTHONPATH"] = py_path
        proc = subprocess.run(
            [
                "python3",
                "-m",
                "pipeline.cli",
                "--domain",
                "template-demo",
                "schedule-plan",
                "--biz-date",
                "2026-12-10",
            ],
            cwd=str(REPO_ROOT),
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        parsed = json.loads(proc.stdout)
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["window"]["window_id"], "1900")

        env_bad_tz = dict(env)
        env_bad_tz["ETL_SCHEDULE_TIMEZONE"] = "UTC"
        proc_bad = subprocess.run(
            [
                "python3",
                "-m",
                "pipeline.cli",
                "--domain",
                "template-demo",
                "schedule-plan",
                "--biz-date",
                "2026-12-10",
            ],
            cwd=str(REPO_ROOT),
            env=env_bad_tz,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc_bad.returncode, 1)
        parsed_bad = json.loads(proc_bad.stdout)
        self.assertFalse(parsed_bad["ok"])
        self.assertIn("Asia/Shanghai", parsed_bad["error"])


if __name__ == "__main__":
    unittest.main()
