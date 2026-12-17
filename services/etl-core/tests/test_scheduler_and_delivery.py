from __future__ import annotations

import base64
import datetime as dt
import hashlib
import hmac
import json
import os
import random
import tempfile
import unittest
from pathlib import Path
from typing import Any, Mapping, Sequence
from unittest import mock

from feishu_bitable_kit import FeishuAuthClient, HttpResponse, UpstreamTransportError
from local_bi_etl_core import (
    AdsResult,
    BitableSchemaSpec,
    DailyBatchOrchestrator,
    DailyReportArchiveEntry,
    DryRunReportDeliveryAdapter,
    DwdResult,
    EtlDomainPack,
    FeishuAppBotReportDeliveryAdapter,
    FeishuWebhookReportDeliveryAdapter,
    FileControlPlanePointerStore,
    FileSchedulerStore,
    GateOutcome,
    InMemoryAlertNotifier,
    InMemoryReportDeliveryAdapter,
    LakeContext,
    LakeWriter,
    PipelineRunner,
    QualityGate,
    ReportDeliveryError,
    ReportPayload,
    ReportTarget,
    SchedulerLockConflictError,
    TargetedReportDomainPack,
    build_feishu_report_card,
    build_report_delivery_adapter,
    build_schedule_plan,
    build_search_doc,
    resolve_daily_window,
    validate_biz_date,
)

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))


class _RecordingHttpTransport:
    """In-memory HttpTransport fake with zero live network calls."""

    def __init__(
        self,
        responses: Sequence[HttpResponse | Exception] | None = None,
    ) -> None:
        self._responses = list(responses or [])
        self.calls: list[dict[str, Any]] = []

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        self.calls.append(
            {
                "method": method,
                "url": url,
                "headers": dict(headers or {}),
                "body": body,
                "timeout": timeout,
            }
        )
        if self._responses:
            nxt = self._responses.pop(0)
            if isinstance(nxt, Exception):
                raise nxt
            return nxt
        return HttpResponse(
            status=200,
            headers={"Content-Type": "application/json"},
            body=json.dumps({"code": 0, "data": {"message_id": f"om_{len(self.calls)}"}}).encode("utf-8"),
        )


class _SampleTargetedPack:
    """Pure generic TargetedReportDomainPack using zero domain-specific business terms."""

    domain_id = "sample-domain"
    lake_artifacts: Sequence[str] = ("ads/dept_metrics",)
    prewarm_slices: Sequence[str] = ("dept_metrics",)

    def __init__(self, schema_path: str, *, fail_gate: bool = False) -> None:
        self.bitable_schema = BitableSchemaSpec(schema_path=schema_path)
        self.fail_gate = fail_gate

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        rows = []
        for rec in ctx.source_tables.get("records", []):
            fields = rec.get("fields", rec)
            dept = str(fields["dept"])
            val = float(fields["metric_inflow"])
            rows.append(
                {
                    "record_id": str(fields["record_id"]),
                    "attribution_dept": dept,
                    "metric_inflow": val,
                    "is_synthetic": ctx.is_synthetic,
                    "_search_doc": build_search_doc([fields["record_id"], dept, val]),
                }
            )
        return DwdResult(active_rows=rows, excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        assert ctx.dwd_result is not None
        by_dept: dict[str, float] = {}
        for row in ctx.dwd_result.active_rows:
            dept = str(row["attribution_dept"])
            by_dept[dept] = by_dept.get(dept, 0.0) + float(row["metric_inflow"])
        cube = [
            {
                "dept": dept,
                "metric_inflow": round(total, 2),
                "is_synthetic": ctx.is_synthetic,
            }
            for dept, total in sorted(by_dept.items())
        ]
        return AdsResult(artifacts={"ads/dept_metrics": cube})

    def get_quality_gates(self) -> Sequence[QualityGate]:
        pack_ref = self

        class _SampleCheckGate:
            gate_name = "sample_reconcile_gate"
            stage = "post_transform"
            severity = "blocking"

            def evaluate(self, ctx: Any) -> GateOutcome:
                if pack_ref.fail_gate:
                    return GateOutcome(
                        gate_name=self.gate_name,
                        passed=False,
                        detail="forced gate failure for test",
                        stage="post_transform",
                        severity="blocking",
                    )
                return GateOutcome(
                    gate_name=self.gate_name,
                    passed=True,
                    detail="ok",
                    stage="post_transform",
                    severity="blocking",
                )

        return (_SampleCheckGate(),)

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> Sequence[ReportPayload]:
        assert ctx.ads_result is not None
        return [
            ReportPayload(
                target_key=str(item["dept"]),
                title=f"Sample Daily {report_date} - {item['dept']}",
                summary=item,
                report_scope="department",
                report_date=report_date,
                data_cutoff_date=report_date,
                is_synthetic=ctx.is_synthetic,
            )
            for item in ctx.ads_result.artifacts["ads/dept_metrics"]
        ]

    def build_targeted_reports(
        self,
        ctx: LakeContext,
        report_date: str,
        *,
        is_fallback_yesterday: bool = False,
        data_cutoff_date: str | None = None,
        audience_config: Any = None,
    ) -> Sequence[ReportPayload]:
        assert ctx.ads_result is not None
        cube = ctx.ads_result.artifacts["ads/dept_metrics"]
        cutoff = data_cutoff_date or report_date
        total_inflow = round(sum(float(r["metric_inflow"]) for r in cube), 2)
        payloads: list[ReportPayload] = [
            ReportPayload(
                target_key="executive:all",
                title=f"Executive Summary {report_date}",
                summary={"total_inflow": total_inflow, "dept_count": len(cube)},
                report_scope="executive",
                report_type="DAILY",
                report_date=report_date,
                data_cutoff_date=cutoff,
                is_fallback_yesterday=is_fallback_yesterday,
                is_synthetic=ctx.is_synthetic,
                rendered_zh=f"汇总指标: {total_inflow}",
                rendered_en=f"Executive inflow: {total_inflow}",
                audience_tags=("executive",),
            )
        ]
        for row in cube:
            dept = str(row["dept"])
            payloads.append(
                ReportPayload(
                    target_key=dept,
                    title=f"Department Daily {report_date} - {dept}",
                    summary=dict(row),
                    report_scope="department",
                    report_type="DAILY",
                    report_date=report_date,
                    data_cutoff_date=cutoff,
                    is_fallback_yesterday=is_fallback_yesterday,
                    is_synthetic=ctx.is_synthetic,
                    rendered_zh=f"{dept} 指标: {row['metric_inflow']}",
                    rendered_en=f"{dept} inflow: {row['metric_inflow']}",
                    audience_tags=(dept,),
                )
            )
        return payloads

    def get_report_targets(self, payloads: Sequence[ReportPayload]) -> Sequence[tuple[ReportPayload, ReportTarget]]:
        return [
            (
                p,
                ReportTarget(
                    target_key=p.target_key,
                    scope=p.report_scope,
                    channel_type="fake_sink",
                    display_name=p.title,
                ),
            )
            for p in payloads
        ]


class _LegacyBasicPack:
    """Minimal EtlDomainPack WITHOUT build_targeted_reports to verify fallback compatibility."""

    domain_id = "legacy-sample"
    lake_artifacts: Sequence[str] = ("ads/summary",)
    prewarm_slices: Sequence[str] = ("summary",)

    def __init__(self, schema_path: str) -> None:
        self.bitable_schema = BitableSchemaSpec(schema_path=schema_path)

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        rows = [
            {
                "record_id": str(r["fields"]["record_id"]),
                "attribution_dept": str(r["fields"]["dept"]),
                "metric_inflow": float(r["fields"]["metric_inflow"]),
                "_search_doc": build_search_doc([r["fields"]["record_id"]]),
            }
            for r in ctx.source_tables.get("records", [])
        ]
        return DwdResult(active_rows=rows, excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        assert ctx.dwd_result is not None
        return AdsResult(
            artifacts={"ads/summary": [{"count": len(ctx.dwd_result.active_rows)}]}
        )

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> Sequence[ReportPayload]:
        return [
            ReportPayload(
                target_key="dept_alpha",
                title=f"Legacy Daily {report_date}",
                summary={"count": len(ctx.dwd_result.active_rows) if ctx.dwd_result else 0},
            )
        ]


def _write_sample_fixture(root: Path) -> tuple[Path, Path]:
    schema_file = root / "schema.json"
    src_dir = root / "sources"
    src_dir.mkdir(parents=True, exist_ok=True)
    schema_file.write_text(
        json.dumps({"bases": [{"base_slug": "b1", "tables": [{"table_slug": "records"}]}]}),
        encoding="utf-8",
    )
    (src_dir / "records.json").write_text(
        json.dumps(
            {
                "table_slug": "records",
                "records": [
                    {"fields": {"record_id": "R1", "dept": "dept_alpha", "metric_inflow": 120.0}},
                    {"fields": {"record_id": "R2", "dept": "dept_beta", "metric_inflow": 80.0}},
                ],
            }
        ),
        encoding="utf-8",
    )
    return schema_file, src_dir


def _snapshot_tree(root: Path) -> dict[str, bytes]:
    if not root.exists():
        return {}
    snap: dict[str, bytes] = {}
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_dir():
            snap[f"DIR:{rel}"] = b""
        elif p.is_file():
            snap[f"FILE:{rel}"] = p.read_bytes()
    return snap


class SchedulerAndDeliveryTests(unittest.TestCase):
    def test_window_validation_and_schedule_plan(self) -> None:
        self.assertEqual(validate_biz_date("2026-12-10"), "2026-12-10")
        for bad_date in ("2026-13-01", "2026-12-32", "2026/12/10", "12-10-2026", ""):
            with self.assertRaises(ValueError):
                validate_biz_date(bad_date)

        default_win = resolve_daily_window()
        self.assertEqual(default_win.window_id, "1900")
        self.assertEqual(default_win.timezone, "Asia/Shanghai")
        self.assertEqual(default_win.batch_start_hhmm, "19:00")
        self.assertEqual(default_win.report_dispatch_hhmm, "19:00")

        same_range_win = resolve_daily_window("1900-1900")
        self.assertEqual(same_range_win.batch_start_hhmm, "19:00")
        self.assertEqual(same_range_win.report_dispatch_hhmm, "19:00")

        sub_win = resolve_daily_window("1915-1945")
        self.assertEqual(sub_win.batch_start_hhmm, "19:15")
        self.assertEqual(sub_win.report_dispatch_hhmm, "19:45")

        point_win = resolve_daily_window("1930-1930")
        self.assertEqual(point_win.batch_start_hhmm, "19:30")
        self.assertEqual(point_win.report_dispatch_hhmm, "19:30")

        for bad_kwargs in (
            {"window_id": "1800-1900"},
            {"window_id": "1900-2000"},
            {"window_id": "2000-2100"},
            {"window_id": "2000"},
            {"window_id": "1830"},
            {"window_id": "1945-1915"},
            {"window_id": "1900", "batch_start": "18:59"},
            {"window_id": "1900", "report_dispatch": "20:00"},
            {"window_id": "1900", "batch_start": "19:30", "report_dispatch": "19:15"},
            {"window_id": "bad-window"},
            {"window_id": "../evil"},
        ):
            with self.assertRaises(ValueError):
                resolve_daily_window(**bad_kwargs)

        plan_in = build_schedule_plan(
            domain_id="sample-domain",
            biz_date="2026-12-10",
            now=dt.datetime(2026, 12, 10, 19, 0, 0, tzinfo=TZ_UTC8),
        )
        self.assertTrue(plan_in.within_window)
        self.assertEqual(plan_in.batch_start_at, "2026-12-10T19:00:00+08:00")
        self.assertEqual(plan_in.report_dispatch_at, "2026-12-10T19:00:00+08:00")

        plan_early = build_schedule_plan(
            domain_id="sample-domain",
            biz_date="2026-12-10",
            now=dt.datetime(2026, 12, 10, 18, 59, 59, tzinfo=TZ_UTC8),
        )
        self.assertFalse(plan_early.within_window)

        plan_sub = build_schedule_plan(
            domain_id="sample-domain",
            biz_date="2026-12-10",
            window=sub_win,
            now=dt.datetime(2026, 12, 10, 19, 30, 0, tzinfo=TZ_UTC8),
        )
        self.assertTrue(plan_sub.within_window)

        plan_utc = build_schedule_plan(
            domain_id="sample-domain",
            biz_date="2026-12-10",
            now=dt.datetime(2026, 12, 10, 11, 0, 0, tzinfo=dt.timezone.utc),
        )
        self.assertTrue(plan_utc.within_window)

    def test_end_to_end_daily_run_and_targeted_pack_protocol(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file, src_dir = _write_sample_fixture(root)
            lake_root = root / "lake"
            pack = _SampleTargetedPack(str(schema_file))
            self.assertIsInstance(pack, TargetedReportDomainPack)
            self.assertIsInstance(pack, EtlDomainPack)

            sink = InMemoryReportDeliveryAdapter()
            alerts = InMemoryAlertNotifier()
            orchestrator = DailyBatchOrchestrator(
                pack,
                lake_root=lake_root,
                alert_notifier=alerts,
                delivery_adapter=sink,
            )

            res = orchestrator.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v20261210-1900",
                push_reports=True,
            )
            self.assertTrue(res.ok)
            self.assertFalse(res.skipped_duplicate)
            self.assertEqual(res.status, "SUCCEEDED")
            self.assertTrue(res.reports_dispatched)
            self.assertEqual(res.active_version_after, "v20261210-1900")
            self.assertEqual(
                set(res.report_targets_sent),
                {"executive:all", "dept_alpha", "dept_beta"},
            )
            self.assertEqual(res.report_targets_failed, ())
            self.assertEqual(len(sink.deliveries), 3)
            self.assertTrue(all(d[0].is_synthetic for d in sink.deliveries))

            status = LakeWriter(lake_root).inspect_status("sample-domain")
            self.assertEqual(status.active_version, "v20261210-1900")

            ledger_file = lake_root / "_control" / "scheduler" / "ledger" / "sample-domain.json"
            self.assertTrue(ledger_file.is_file())
            ledger_json = json.loads(ledger_file.read_text(encoding="utf-8"))
            self.assertEqual(len(ledger_json), 1)
            self.assertEqual(ledger_json[0]["status"], "SUCCEEDED")
            self.assertTrue(ledger_json[0]["reports_dispatched"])

            archive_file = lake_root / "_control" / "daily-reports" / "sample-domain" / "2026-12-10.json"
            self.assertTrue(archive_file.is_file())
            archive_json = json.loads(archive_file.read_text(encoding="utf-8"))
            self.assertEqual(len(archive_json), 3)
            self.assertEqual({e["target_key"] for e in archive_json}, {"executive:all", "dept_alpha", "dept_beta"})

    def test_legacy_pack_compatibility_in_runner_and_orchestrator(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file, src_dir = _write_sample_fixture(root)
            lake_root = root / "lake"
            legacy_pack = _LegacyBasicPack(str(schema_file))
            self.assertNotIsInstance(legacy_pack, TargetedReportDomainPack)

            run_report = PipelineRunner(legacy_pack).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v1",
                report_date="2026-12-10",
            )
            self.assertEqual(len(run_report.reports), 1)
            self.assertEqual(run_report.reports[0].target_key, "dept_alpha")

            sink = InMemoryReportDeliveryAdapter()
            orch = DailyBatchOrchestrator(
                legacy_pack,
                lake_root=lake_root,
                delivery_adapter=sink,
            )
            res = orch.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v2",
                push_reports=True,
            )
            self.assertTrue(res.ok)
            self.assertEqual(len(sink.deliveries), 1)
            self.assertEqual(sink.deliveries[0][1].target_key, "dept_alpha")

    def test_split_flow_and_idempotent_duplicate_suppression_and_force(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file, src_dir = _write_sample_fixture(root)
            lake_root = root / "lake"
            pack = _SampleTargetedPack(str(schema_file))
            sink = InMemoryReportDeliveryAdapter()
            orch = DailyBatchOrchestrator(pack, lake_root=lake_root, delivery_adapter=sink)

            batch_res = orch.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v1",
                push_reports=False,
            )
            self.assertTrue(batch_res.ok)
            self.assertFalse(batch_res.reports_dispatched)
            self.assertEqual(len(sink.deliveries), 0)

            push_res = orch.push_reports(biz_date="2026-12-10")
            self.assertTrue(push_res.ok)
            self.assertFalse(push_res.skipped_duplicate)
            self.assertTrue(push_res.reports_dispatched)
            self.assertEqual(len(sink.deliveries), 3)

            dup_run = orch.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v2-should-not-publish",
                push_reports=True,
            )
            self.assertTrue(dup_run.ok)
            self.assertTrue(dup_run.skipped_duplicate)
            self.assertEqual(dup_run.data_version, "v1")
            self.assertEqual(len(sink.deliveries), 3)
            self.assertEqual(
                LakeWriter(lake_root).inspect_status("sample-domain").available_versions,
                ["v1"],
            )

            dup_push = orch.push_reports(biz_date="2026-12-10")
            self.assertTrue(dup_push.ok)
            self.assertTrue(dup_push.skipped_duplicate)
            self.assertEqual(len(sink.deliveries), 3)

            forced = orch.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v2-forced",
                push_reports=True,
                force=True,
            )
            self.assertTrue(forced.ok)
            self.assertFalse(forced.skipped_duplicate)
            self.assertEqual(forced.active_version_after, "v2-forced")
            self.assertEqual(len(sink.deliveries), 6)

    def test_partial_delivery_failure_and_idempotent_retry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file, src_dir = _write_sample_fixture(root)
            lake_root = root / "lake"
            pack = _SampleTargetedPack(str(schema_file))
            sink = InMemoryReportDeliveryAdapter(fail_on_targets={"dept_beta"})
            alerts = InMemoryAlertNotifier()
            orch = DailyBatchOrchestrator(
                pack,
                lake_root=lake_root,
                alert_notifier=alerts,
                delivery_adapter=sink,
            )

            res1 = orch.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v1",
                push_reports=True,
            )
            self.assertFalse(res1.ok)
            self.assertEqual(res1.status, "SUCCEEDED")
            self.assertFalse(res1.reports_dispatched)
            self.assertEqual(set(res1.report_targets_sent), {"executive:all", "dept_alpha"})
            self.assertEqual(res1.report_targets_failed, ("dept_beta",))
            self.assertEqual(len(sink.deliveries), 2)
            self.assertEqual(len(alerts.events), 1)
            self.assertEqual(alerts.events[0].code, "REPORT_DELIVERY_FAILED")
            self.assertEqual(LakeWriter(lake_root).inspect_status("sample-domain").active_version, "v1")

            sink.set_fail_on_targets(())
            res2 = orch.push_reports(biz_date="2026-12-10")
            self.assertTrue(res2.ok)
            self.assertTrue(res2.reports_dispatched)
            self.assertEqual(set(res2.report_targets_sent), {"executive:all", "dept_alpha", "dept_beta"})
            self.assertEqual(res2.report_targets_failed, ())
            self.assertEqual(len(sink.deliveries), 3)
            self.assertEqual(sink.deliveries[2][1].target_key, "dept_beta")

            sink2 = InMemoryReportDeliveryAdapter(fail_on_targets={"dept_alpha"})
            orch2 = DailyBatchOrchestrator(pack, lake_root=lake_root, delivery_adapter=sink2)
            r_partial = orch2.run_daily(
                biz_date="2026-12-11",
                source_dir=src_dir,
                data_version="v2",
                push_reports=True,
            )
            self.assertFalse(r_partial.ok)
            self.assertEqual(len(sink2.deliveries), 2)
            sink2.set_fail_on_targets(())
            r_retry = orch2.run_daily(
                biz_date="2026-12-11",
                source_dir=src_dir,
                data_version="v3-must-not-publish",
                push_reports=True,
            )
            self.assertTrue(r_retry.ok)
            self.assertTrue(r_retry.skipped_duplicate)
            self.assertTrue(r_retry.reports_dispatched)
            self.assertEqual(len(sink2.deliveries), 3)
            self.assertEqual(sink2.deliveries[2][1].target_key, "dept_alpha")
            self.assertNotIn("v3-must-not-publish", LakeWriter(lake_root).inspect_status("sample-domain").available_versions)

    def test_single_writer_lock_conflict_owner_release_and_stale_reclamation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            now_epoch = [1796900400.0]
            store = FileSchedulerStore(
                lake_root,
                wall_clock=lambda: now_epoch[0],
                lock_ttl_seconds=60,
            )

            lock1 = store.acquire_lock(
                "sample-domain",
                "2026-12-10",
                "1900",
                owner_run_id="run-1",
            )
            with self.assertRaises(SchedulerLockConflictError):
                store.acquire_lock(
                    "sample-domain",
                    "2026-12-10",
                    "1900",
                    owner_run_id="run-2",
                )

            wrong_lock = type(lock1)(
                lock_key=lock1.lock_key,
                domain_id=lock1.domain_id,
                biz_date=lock1.biz_date,
                window_id=lock1.window_id,
                owner_run_id="wrong-owner",
                pid=lock1.pid,
                hostname=lock1.hostname,
                acquired_at=lock1.acquired_at,
                expires_at=lock1.expires_at,
            )
            self.assertFalse(store.release_lock(wrong_lock))

            now_epoch[0] += 61.0
            lock2 = store.acquire_lock(
                "sample-domain",
                "2026-12-10",
                "1900",
                owner_run_id="run-2",
            )
            self.assertEqual(lock2.owner_run_id, "run-2")
            self.assertFalse(store.release_lock(lock1))
            self.assertTrue(store.release_lock(lock2))

    def test_fail_closed_gate_and_org_reconcile_block_push_and_retain_pointer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file, src_dir = _write_sample_fixture(root)
            lake_root = root / "lake"
            sink = InMemoryReportDeliveryAdapter()
            alerts = InMemoryAlertNotifier()

            pack_ok = _SampleTargetedPack(str(schema_file), fail_gate=False)
            orch_ok = DailyBatchOrchestrator(
                pack_ok,
                lake_root=lake_root,
                alert_notifier=alerts,
                delivery_adapter=sink,
            )
            day1 = orch_ok.run_daily(
                biz_date="2026-12-09",
                source_dir=src_dir,
                data_version="v1",
                push_reports=True,
            )
            self.assertTrue(day1.ok)
            self.assertEqual(len(sink.deliveries), 3)

            day2_reconcile = orch_ok.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v2-reconcile-fail",
                org_reconcile_fn=lambda: (False, {"detail": "dept mismatch"}),
            )
            self.assertFalse(day2_reconcile.ok)
            self.assertEqual(day2_reconcile.status, "BLOCKED")
            self.assertEqual(day2_reconcile.blocked_stage, "org_reconcile")
            self.assertTrue(day2_reconcile.fallback_to_retained)
            self.assertEqual(day2_reconcile.retained_version, "v1")
            self.assertEqual(LakeWriter(lake_root).inspect_status("sample-domain").active_version, "v1")
            self.assertEqual(len(sink.deliveries), 3)
            self.assertEqual(alerts.events[-1].code, "ORG_RECONCILE_FAILED")

            pack_fail = _SampleTargetedPack(str(schema_file), fail_gate=True)
            orch_fail = DailyBatchOrchestrator(
                pack_fail,
                lake_root=lake_root,
                alert_notifier=alerts,
                delivery_adapter=sink,
            )
            day2_gate = orch_fail.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v2-gate-fail",
            )
            self.assertFalse(day2_gate.ok)
            self.assertEqual(day2_gate.status, "BLOCKED")
            self.assertEqual(day2_gate.blocked_stage, "post_transform")
            self.assertTrue(day2_gate.fallback_to_retained)
            self.assertEqual(day2_gate.retained_version, "v1")
            self.assertEqual(LakeWriter(lake_root).inspect_status("sample-domain").active_version, "v1")
            self.assertEqual(len(sink.deliveries), 3)
            self.assertFalse(
                (lake_root / "_control" / "daily-reports" / "sample-domain" / "2026-12-10.json").exists()
            )

            blocked_push = orch_fail.push_reports(biz_date="2026-12-10")
            self.assertFalse(blocked_push.ok)
            self.assertFalse(blocked_push.reports_dispatched)
            self.assertEqual(len(sink.deliveries), 3)

    def test_dry_run_zero_side_effects_on_disk_deliveries_and_alerts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file, src_dir = _write_sample_fixture(root)
            lake_root = root / "lake"
            pack = _SampleTargetedPack(str(schema_file))
            sink = InMemoryReportDeliveryAdapter()
            alerts = InMemoryAlertNotifier()
            orch = DailyBatchOrchestrator(
                pack,
                lake_root=lake_root,
                alert_notifier=alerts,
                delivery_adapter=sink,
            )

            before_empty = _snapshot_tree(lake_root)
            dry1 = orch.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v1-dry",
                dry_run=True,
                push_reports=True,
            )
            self.assertTrue(dry1.ok)
            self.assertTrue(dry1.dry_run)
            self.assertEqual(dry1.status, "DRY_RUN")
            self.assertFalse(dry1.reports_dispatched)
            self.assertEqual(len(dry1.receipts), 3)
            self.assertTrue(all(r.status == "DRY_RUN" for r in dry1.receipts))
            self.assertEqual(_snapshot_tree(lake_root), before_empty)
            self.assertEqual(sink.deliveries, [])
            self.assertEqual(alerts.events, [])

            orch.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v1",
                push_reports=False,
            )
            before_populated = _snapshot_tree(lake_root)
            dry_push = orch.push_reports(biz_date="2026-12-10", dry_run=True)
            self.assertTrue(dry_push.ok)
            self.assertTrue(dry_push.dry_run)
            self.assertEqual(len(dry_push.receipts), 3)
            self.assertTrue(all(r.status == "DRY_RUN" for r in dry_push.receipts))
            self.assertEqual(_snapshot_tree(lake_root), before_populated)
            self.assertEqual(sink.deliveries, [])
            self.assertEqual(alerts.events, [])

    def test_feishu_webhook_hmac_app_bot_and_secret_redaction(self) -> None:
        payload = ReportPayload(
            target_key="executive:all",
            title="Daily Executive Report",
            summary={"metric_inflow": 100.0},
            report_scope="executive",
            report_type="DAILY",
            report_date="2026-12-10",
            data_cutoff_date="2026-12-09",
            is_fallback_yesterday=True,
            is_synthetic=True,
            rendered_zh="核心指标 100",
            rendered_en="Core inflow 100",
        )
        card = build_feishu_report_card(payload, data_version="v9", window_id="1900")
        self.assertEqual(card["header"]["template"], "orange")
        card_text = json.dumps(card, ensure_ascii=False)
        self.assertIn("[SYNTHETIC]", card_text)
        self.assertIn("[FALLBACK]", card_text)

        webhook_url = "https://open.feishu.cn/open-apis/bot/v2/hook/hook-secret-token-xyz?sig=qsecret"
        webhook_secret = "hmac-super-secret-abc"
        transport = _RecordingHttpTransport()
        adapter = FeishuWebhookReportDeliveryAdapter(
            webhook_url,
            default_secret=webhook_secret,
            transport=transport,
            clock=lambda: 1796904000.0,
        )
        self.assertNotIn("hook-secret-token-xyz", repr(adapter))
        self.assertNotIn(webhook_secret, repr(adapter))

        target = ReportTarget(
            target_key="executive:all",
            scope="executive",
            channel_type="feishu_webhook",
        )
        dry_receipt = adapter.send_report(
            payload,
            target,
            idempotency_key="k1",
            data_version="v9",
            dry_run=True,
        )
        self.assertEqual(dry_receipt.status, "DRY_RUN")
        self.assertEqual(len(transport.calls), 0)

        sent_receipt = adapter.send_report(
            payload,
            target,
            idempotency_key="k1",
            data_version="v9",
            dry_run=False,
        )
        self.assertEqual(sent_receipt.status, "SENT")
        self.assertEqual(len(transport.calls), 1)
        sent_body = json.loads(transport.calls[0]["body"].decode("utf-8"))
        self.assertEqual(sent_body["msg_type"], "interactive")
        self.assertEqual(sent_body["timestamp"], "1796904000")
        expected_sig = base64.b64encode(
            hmac.new(
                f"1796904000\n{webhook_secret}".encode("utf-8"),
                b"",
                digestmod=hashlib.sha256,
            ).digest()
        ).decode("utf-8")
        self.assertEqual(sent_body["sign"], expected_sig)

        failing_transport = _RecordingHttpTransport(
            responses=[
                HttpResponse(
                    status=500,
                    headers={},
                    body=f"leaked url={webhook_url} secret={webhook_secret}".encode("utf-8"),
                ),
                UpstreamTransportError(f"conn reset to {webhook_url} using {webhook_secret}"),
            ]
        )
        failing_adapter = build_report_delivery_adapter(
            "feishu-webhook",
            webhook_url=webhook_url,
            webhook_secret=webhook_secret,
            transport=failing_transport,
        )
        with mock.patch.dict(
            os.environ,
            {
                "REPORT_WEBHOOK_URL": webhook_url,
                "REPORT_WEBHOOK_SECRET": webhook_secret,
            },
        ):
            for _ in range(2):
                with self.assertRaises(ReportDeliveryError) as ctx_err:
                    failing_adapter.send_report(
                        payload,
                        target,
                        idempotency_key="k-fail",
                        data_version="v9",
                    )
                err_msg = str(ctx_err.exception)
                self.assertNotIn("hook-secret-token-xyz", err_msg)
                self.assertNotIn(webhook_secret, err_msg)
                self.assertNotIn("qsecret", err_msg)
                self.assertIn("[REDACTED]", err_msg)

        bot_transport = _RecordingHttpTransport(
            responses=[
                HttpResponse(
                    status=200,
                    headers={},
                    body=json.dumps({"code": 0, "tenant_access_token": "t-bot-secret-999", "expire": 7200}).encode("utf-8"),
                ),
                HttpResponse(
                    status=200,
                    headers={},
                    body=json.dumps({"code": 0, "data": {"message_id": "om_bot_1"}}).encode("utf-8"),
                ),
                HttpResponse(
                    status=403,
                    headers={},
                    body=b"invalid Bearer t-bot-secret-999 rejected",
                ),
            ]
        )
        auth_client = FeishuAuthClient(
            "cli_app_123",
            "app_secret_xyz",
            token_url="https://mock.feishu.local/open-apis/auth/v3/tenant_access_token/internal",
            transport=bot_transport,
        )
        bot_adapter = build_report_delivery_adapter(
            "feishu-app-bot",
            api_base_url="https://mock.feishu.local/open-apis",
            auth_client=auth_client,
            transport=bot_transport,
        )
        bot_target = ReportTarget(
            target_key="dept_alpha",
            scope="department",
            channel_type="feishu_app_bot",
            receive_id="oc_chat_alpha",
            receive_id_type="chat_id",
        )
        bot_receipt = bot_adapter.send_report(
            payload,
            bot_target,
            idempotency_key="idem-bot-1",
            data_version="v9",
        )
        self.assertEqual(bot_receipt.status, "SENT")
        self.assertEqual(bot_receipt.message_id, "om_bot_1")
        im_call = bot_transport.calls[1]
        self.assertEqual(
            im_call["url"],
            "https://mock.feishu.local/open-apis/im/v1/messages?receive_id_type=chat_id",
        )
        self.assertEqual(im_call["headers"]["Authorization"], "Bearer t-bot-secret-999")
        im_body = json.loads(im_call["body"].decode("utf-8"))
        self.assertEqual(im_body["uuid"], "idem-bot-1")
        self.assertEqual(im_body["receive_id"], "oc_chat_alpha")
        self.assertEqual(im_body["msg_type"], "interactive")

        with self.assertRaises(ReportDeliveryError) as bot_err:
            bot_adapter.send_report(
                payload,
                bot_target,
                idempotency_key="idem-bot-2",
                data_version="v9",
            )
        self.assertNotIn("t-bot-secret-999", str(bot_err.exception))
        self.assertIn("[REDACTED]", str(bot_err.exception))

        dry_adapter = build_report_delivery_adapter("dry-run")
        self.assertIsInstance(dry_adapter, DryRunReportDeliveryAdapter)
        self.assertEqual(
            dry_adapter.send_report(payload, bot_target, idempotency_key="k", data_version="v9").status,
            "DRY_RUN",
        )

    def test_property_window_validation_invariants_fixed_seed(self) -> None:
        rng = random.Random(20261210)
        with self.assertRaises(ValueError):
            resolve_daily_window("1900-2000")
        for _ in range(150):
            sh = rng.randint(17, 21)
            sm = rng.choice([0, 1, 15, 30, 45, 59])
            eh = rng.randint(17, 21)
            em = rng.choice([0, 1, 15, 30, 45, 59])
            start_str = f"{sh:02d}:{sm:02d}"
            end_str = f"{eh:02d}:{em:02d}"
            win_id = f"{sh:02d}{sm:02d}-{eh:02d}{em:02d}"

            start_mins = sh * 60 + sm
            end_mins = eh * 60 + em
            expected_valid = (19 * 60) <= start_mins <= end_mins <= (19 * 60 + 59)

            if expected_valid:
                spec = resolve_daily_window(win_id)
                self.assertEqual(spec.batch_start_hhmm, start_str)
                self.assertEqual(spec.report_dispatch_hhmm, end_str)
                if start_mins == end_mins:
                    single_spec = resolve_daily_window(f"{sh:02d}{sm:02d}")
                    self.assertEqual(single_spec.batch_start_hhmm, start_str)
                    self.assertEqual(single_spec.report_dispatch_hhmm, end_str)
            else:
                with self.assertRaises(ValueError):
                    resolve_daily_window(win_id)
                with self.assertRaises(ValueError):
                    resolve_daily_window(
                        "1900",
                        batch_start=start_str,
                        report_dispatch=end_str,
                    )

    def test_property_scheduler_interleavings_invariants_fixed_seed(self) -> None:
        rng = random.Random(20261210)
        targets_all = ("executive:all", "dept_alpha", "dept_beta")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file, src_dir = _write_sample_fixture(root)
            lake_root = root / "lake"
            pack = _SampleTargetedPack(str(schema_file), fail_gate=False)
            sink = InMemoryReportDeliveryAdapter()
            orch = DailyBatchOrchestrator(pack, lake_root=lake_root, delivery_adapter=sink)

            dates = [f"2026-12-{10 + i:02d}" for i in range(6)]
            verified_versions: set[tuple[str, str]] = set()
            latest_verified_version: dict[str, str] = {}
            unforced_sent: dict[tuple[str, str], set[str]] = {}

            for step in range(120):
                d = rng.choice(dates)
                op = rng.choice(["run_daily", "push_reports"])
                force = rng.random() < 0.15
                dry_run = rng.random() < 0.2
                gate_fail = rng.random() < 0.3
                fail_subset = {t for t in targets_all if rng.random() < 0.3}

                pack.fail_gate = gate_fail
                sink.set_fail_on_targets(fail_subset)
                deliveries_before = len(sink.deliveries)
                tree_before = _snapshot_tree(lake_root) if dry_run else None

                if op == "run_daily":
                    push_flag = rng.random() < 0.7
                    res = orch.run_daily(
                        biz_date=d,
                        source_dir=src_dir,
                        dry_run=dry_run,
                        force=force,
                        push_reports=push_flag,
                    )
                    if dry_run:
                        self.assertEqual(_snapshot_tree(lake_root), tree_before)
                        self.assertEqual(len(sink.deliveries), deliveries_before)
                        continue

                    if res.status == "SUCCEEDED":
                        assert res.data_version is not None
                        verified_versions.add((d, res.data_version))
                        latest_verified_version[d] = res.data_version
                        unforced_sent.setdefault((d, res.data_version), set())
                        if not force and d in latest_verified_version and res.skipped_duplicate:
                            self.assertEqual(res.data_version, latest_verified_version[d])
                    else:
                        self.assertEqual(len(sink.deliveries), deliveries_before)
                        latest_verified_version.pop(d, None)
                else:
                    push_res = orch.push_reports(
                        biz_date=d,
                        dry_run=dry_run,
                        force=force,
                    )
                    if dry_run:
                        self.assertEqual(_snapshot_tree(lake_root), tree_before)
                        self.assertEqual(len(sink.deliveries), deliveries_before)
                        continue

                    if d not in latest_verified_version:
                        self.assertFalse(push_res.ok)
                        self.assertEqual(len(sink.deliveries), deliveries_before)

                for payload, tgt, _, delivered_version in sink.deliveries[deliveries_before:]:
                    rdate = payload.report_date
                    key = (rdate, delivered_version)
                    self.assertIn(key, verified_versions)
                    sent_set = unforced_sent.setdefault(key, set())
                    if not force:
                        self.assertNotIn(
                            tgt.target_key,
                            sent_set,
                            f"Duplicate unforced delivery on step={step} key={key} target={tgt.target_key}",
                        )
                    sent_set.add(tgt.target_key)

            sink.set_fail_on_targets(())
            for d, ver in sorted(latest_verified_version.items()):
                before = len(sink.deliveries)
                final_push = orch.push_reports(biz_date=d, force=False)
                self.assertTrue(final_push.ok)
                self.assertTrue(final_push.reports_dispatched)
                key = (d, ver)
                sent_set = unforced_sent.setdefault(key, set())
                for _, tgt, _, delivered_version in sink.deliveries[before:]:
                    self.assertEqual(delivered_version, ver)
                    self.assertNotIn(tgt.target_key, sent_set)
                    sent_set.add(tgt.target_key)
                self.assertEqual(sent_set, set(targets_all))

    def test_cr_regressions_partial_target_push_symlinks_value_error_and_secret_redaction(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as outside_tmp:
            root = Path(tmp)
            outside = Path(outside_tmp)
            schema_path, src_dir = _write_sample_fixture(root)
            lake_root = root / "lake"
            sink = InMemoryReportDeliveryAdapter()
            alerts = InMemoryAlertNotifier()
            store = FileSchedulerStore(lake_root)
            pack = _SampleTargetedPack(str(schema_path))
            orch = DailyBatchOrchestrator(
                pack,
                lake_root=lake_root,
                scheduler_store=store,
                alert_notifier=alerts,
                delivery_adapter=sink,
            )

            r1 = orch.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v1",
                push_reports=False,
            )
            self.assertTrue(r1.ok)
            self.assertFalse(r1.reports_dispatched)

            p1 = orch.push_reports(biz_date="2026-12-10", target_keys=["executive:all"])
            self.assertTrue(p1.ok)
            self.assertFalse(p1.reports_dispatched)
            self.assertEqual(p1.report_targets_sent, ("executive:all",))
            ledger_after_p1 = store.get_ledger_entry("sample-domain", "2026-12-10", "1900")
            assert ledger_after_p1 is not None
            self.assertFalse(ledger_after_p1.reports_dispatched)

            r2 = orch.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v2",
                push_reports=True,
            )
            self.assertTrue(r2.ok)
            self.assertTrue(r2.skipped_duplicate)
            self.assertEqual(r2.data_version, "v1")
            self.assertTrue(r2.reports_dispatched)
            self.assertEqual(
                set(r2.report_targets_sent),
                {"executive:all", "dept_alpha", "dept_beta"},
            )
            delivered_keys = [tgt.target_key for _, tgt, _, _ in sink.deliveries]
            self.assertEqual(delivered_keys.count("executive:all"), 1)
            self.assertEqual(delivered_keys.count("dept_alpha"), 1)
            self.assertEqual(delivered_keys.count("dept_beta"), 1)

            outside_file = outside / "outside.json"
            outside_file.write_text("[]", encoding="utf-8")
            ledger_dir = lake_root / "_control" / "scheduler" / "ledger"
            ledger_dir.mkdir(parents=True, exist_ok=True)
            (ledger_dir / "symlink-dom.json").symlink_to(outside_file)
            with self.assertRaises(ValueError):
                store.list_ledger_entries("symlink-dom")

            reports_dir = lake_root / "_control" / "daily-reports" / "symlink-dom"
            reports_dir.mkdir(parents=True, exist_ok=True)
            (reports_dir / "2026-12-10.json").symlink_to(outside_file)
            with self.assertRaises(ValueError):
                store.load_daily_reports("symlink-dom", "2026-12-10")

            class _ValueErrorPack(_SampleTargetedPack):
                domain_id = "bad-val-domain"

                def transform_dwd(self, ctx: LakeContext) -> DwdResult:
                    raise ValueError("malformed upstream payload value")

            bad_alerts = InMemoryAlertNotifier()
            bad_orch = DailyBatchOrchestrator(
                _ValueErrorPack(str(schema_path)),
                lake_root=lake_root,
                scheduler_store=store,
                alert_notifier=bad_alerts,
                delivery_adapter=sink,
            )
            bad_res = bad_orch.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="v1",
            )
            self.assertFalse(bad_res.ok)
            self.assertEqual(bad_res.status, "FAILED")
            self.assertEqual(bad_res.blocked_stage, "pipeline_run")
            self.assertEqual(len(bad_alerts.events), 1)
            self.assertEqual(bad_alerts.events[0].code, "DAILY_BATCH_FAILED")
            bad_ledger = store.get_ledger_entry("bad-val-domain", "2026-12-10", "1900")
            assert bad_ledger is not None
            self.assertEqual(bad_ledger.status, "FAILED")

            class _ExplodingAdapter:
                mode = "feishu-webhook"

                def send_report(self, payload: ReportPayload, target: ReportTarget, *, idempotency_key: str, data_version: str, dry_run: bool = False) -> ReportDeliveryReceipt:
                    raise RuntimeError(f"boom url={target.webhook_url} sec={target.webhook_secret}")

            secret_orch = DailyBatchOrchestrator(
                pack,
                lake_root=lake_root,
                scheduler_store=store,
                alert_notifier=alerts,
                delivery_adapter=_ExplodingAdapter(),
            )
            custom_url = "https://open.feishu.cn/open-apis/bot/v2/hook/custom-hook-tok-777"
            custom_sec = "custom-hmac-sec-888"
            p_sec = secret_orch.push_reports(
                biz_date="2026-12-10",
                force=True,
                target_keys=["executive:all"],
                target_resolver=lambda ps: [
                    (
                        ps[0],
                        ReportTarget(
                            target_key=ps[0].target_key,
                            scope=ps[0].report_scope,
                            channel_type="feishu_webhook",
                            webhook_url=custom_url,
                            webhook_secret=custom_sec,
                        ),
                    )
                ],
            )
            self.assertFalse(p_sec.ok)
            self.assertEqual(len(p_sec.receipts), 1)
            err_text = p_sec.receipts[0].error or ""
            self.assertNotIn("custom-hook-tok-777", err_text)
            self.assertNotIn(custom_sec, err_text)
            self.assertIn("[REDACTED]", err_text)


if __name__ == "__main__":
    unittest.main()
