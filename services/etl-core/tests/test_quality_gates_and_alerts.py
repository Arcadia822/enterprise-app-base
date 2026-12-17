from __future__ import annotations

import base64
import datetime as dt
import hashlib
import hmac
import json
import random
import tempfile
import unittest
from pathlib import Path
from typing import Any, Mapping, Sequence

from feishu_bitable_kit import HttpResponse, TableSnapshot
from local_bi_etl_core import (
    AdsResult,
    AlertDeliveryError,
    AlertEvent,
    BatchAuditRecord,
    BitableSchemaSpec,
    CompositeAlertNotifier,
    DwdResult,
    EtlDomainPack,
    FeishuWebhookAlertNotifier,
    FileControlPlanePointerStore,
    Gate1SourcesGate,
    Gate3DriftConfig,
    Gate4MappingConfig,
    GateEvaluationContext,
    GateOutcome,
    GatePolicyConfig,
    GateSeverity,
    GateStage,
    InMemoryAlertNotifier,
    InMemoryControlPlanePointerStore,
    InMemoryObjectStorageAdapter,
    LakeContext,
    LakeWriter,
    LogAlertNotifier,
    ObjectStorageConfig,
    PipelineRunner,
    PluggableGatesDomainPack,
    PostgresControlPlanePointerStore,
    QualityGate,
    ReportPayload,
    build_alert_notifier_from_env,
    build_search_doc,
    evaluate_gate3_row_drift,
    sanitize_sensitive_text,
    sanitize_webhook_url,
)

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))


class _GenericNonBiPack:
    """Minimal EtlDomainPack WITHOUT get_quality_gates or run_gate5_reconciliation."""

    domain_id = "generic-ops"
    lake_artifacts = ("ads/ops_summary",)
    prewarm_slices = ("ops_summary",)

    def __init__(
        self,
        schema_path: str,
        *,
        policy: GatePolicyConfig | None = None,
        quality_gates: Sequence[QualityGate] = (),
        drop_dept_on_missing: bool = False,
    ) -> None:
        self.bitable_schema = BitableSchemaSpec(schema_path=schema_path)
        self._policy = policy
        self._quality_gates = tuple(quality_gates)
        self._drop_dept_on_missing = drop_dept_on_missing

    def get_gate_policy_config(self) -> GatePolicyConfig | None:
        return self._policy

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        rows = []
        for rec in ctx.source_tables.get("events", []):
            f = rec.get("fields", rec)
            dept = f.get("dept")
            if not dept and self._drop_dept_on_missing:
                dept = None
            rows.append({
                "event_id": f["event_id"],
                "attribution_dept": dept,
                "metric_val": float(f.get("metric_val", 1.0)),
                "is_synthetic": ctx.is_synthetic,
                "_search_doc": build_search_doc([f["event_id"], dept]),
            })
        return DwdResult(active_rows=rows, excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        assert ctx.dwd_result is not None
        by_dept: dict[str, float] = {}
        for row in ctx.dwd_result.active_rows:
            dept = str(row.get("attribution_dept") or "UNMAPPED")
            by_dept[dept] = by_dept.get(dept, 0.0) + float(row["metric_val"])
        summary = [
            {"dept": k, "total_metric": v, "is_synthetic": ctx.is_synthetic}
            for k, v in sorted(by_dept.items())
        ]
        return AdsResult(artifacts={"ads/ops_summary": summary})

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> list[ReportPayload]:
        assert ctx.ads_result is not None
        return [
            ReportPayload(
                target_key=str(item["dept"]),
                title=f"Ops Daily {report_date}",
                summary=item,
            )
            for item in ctx.ads_result.artifacts["ads/ops_summary"]
        ]


class _PluggableGenericPack(_GenericNonBiPack):
    def get_quality_gates(self) -> Sequence[QualityGate]:
        return self._quality_gates


class _AdvisoryWarningGate:
    gate_name = "advisory_threshold_check"
    stage: GateStage = "post_transform"
    severity: GateSeverity = "warning"

    def __init__(self, *, should_pass: bool = False) -> None:
        self._should_pass = should_pass

    def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
        return GateOutcome(
            gate_name=self.gate_name,
            passed=self._should_pass,
            detail="advisory ok" if self._should_pass else "advisory threshold exceeded",
            metrics={"checked": len(ctx.lake_ctx.dwd_result.active_rows if ctx.lake_ctx.dwd_result else [])},
            stage=self.stage,
            severity=self.severity,
            issues=[] if self._should_pass else [{"kind": "advisory_warn", "value": 42}],
        )


class _BlockingCustomGate:
    gate_name = "custom_blocking_gate"
    stage: GateStage = "post_transform"
    severity: GateSeverity = "blocking"

    def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
        return GateOutcome(
            gate_name=self.gate_name,
            passed=False,
            detail="custom blocking failure",
            metrics={"rows": len(ctx.lake_ctx.dwd_result.active_rows if ctx.lake_ctx.dwd_result else [])},
            stage=self.stage,
            severity=self.severity,
            issues=[{"kind": "custom_block"}],
        )


class _FakeWebhookTransport:
    def __init__(self, *, status: int = 200, resp_body: dict[str, Any] | None = None, error: Exception | None = None) -> None:
        self._status = status
        self._resp_body = resp_body if resp_body is not None else {"code": 0, "msg": "success"}
        self._error = error
        self.requests: list[tuple[str, str, dict[str, str], dict[str, Any]]] = []

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        del timeout
        if self._error is not None:
            raise self._error
        parsed = json.loads(body.decode("utf-8")) if body else {}
        self.requests.append((method, url, dict(headers or {}), parsed))
        return HttpResponse(
            status=self._status,
            headers={"Content-Type": "application/json"},
            body=json.dumps(self._resp_body, ensure_ascii=False).encode("utf-8"),
        )


class _FakeBatchAuditPgExecutor:
    def __init__(self) -> None:
        self.audits: dict[str, dict[str, Any]] = {}
        self.queries: list[str] = []

    def query(self, sql: str, params: Sequence[Any] = ()) -> list[dict[str, Any]]:
        norm = " ".join(sql.split())
        self.queries.append(norm)
        if norm.startswith("INSERT INTO control.etl_batch_audit"):
            batch_id = str(params[0])
            self.audits[batch_id] = {
                "batch_id": batch_id,
                "domain_id": str(params[1]),
                "status": str(params[2]),
                "gate_summary": json.loads(str(params[3])),
                "row_counts": json.loads(str(params[4])),
                "started_at": str(params[5]),
                "completed_at": params[6],
            }
            return []
        if "FROM control.etl_batch_audit WHERE batch_id = %s" in norm:
            rec = self.audits.get(str(params[0]))
            return [dict(rec)] if rec is not None else []
        if "FROM control.etl_batch_audit WHERE domain_id = %s AND status = %s" in norm:
            dom, status, limit = str(params[0]), str(params[1]), int(params[2])
            matched = [dict(r) for r in self.audits.values() if r["domain_id"] == dom and r["status"] == status]
            matched.sort(key=lambda r: (r["started_at"], r["batch_id"]), reverse=True)
            return matched[:limit]
        if "FROM control.etl_batch_audit WHERE domain_id = %s ORDER BY" in norm:
            dom, limit = str(params[0]), int(params[1])
            matched = [dict(r) for r in self.audits.values() if r["domain_id"] == dom]
            matched.sort(key=lambda r: (r["started_at"], r["batch_id"]), reverse=True)
            return matched[:limit]
        raise AssertionError(f"Unexpected SQL: {norm}")


def _write_generic_schema(root: Path, tables: Sequence[str] = ("events",)) -> Path:
    schema_file = root / "schema.json"
    schema_file.write_text(
        json.dumps({"bases": [{"base_slug": "ops", "tables": [{"table_slug": t} for t in tables]}]}),
        encoding="utf-8",
    )
    return schema_file


def _write_events_source(src_dir: Path, count: int, *, dept: str = "DEPT_OPS") -> None:
    src_dir.mkdir(parents=True, exist_ok=True)
    records = [
        {"fields": {"event_id": f"EVT-{i:03d}", "dept": dept, "metric_val": 10.0}}
        for i in range(1, count + 1)
    ]
    (src_dir / "events.json").write_text(
        json.dumps({"table_slug": "events", "records": records}),
        encoding="utf-8",
    )


class QualityGatesAndAlertsTests(unittest.TestCase):
    def test_generic_non_bi_pack_runs_core_gates_only_without_gate5(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = _write_generic_schema(root)
            src_dir = root / "src"
            lake_root = root / "lake"
            _write_events_source(src_dir, 10)

            pack = _GenericNonBiPack(str(schema_file))
            self.assertIsInstance(pack, EtlDomainPack)
            self.assertNotIsInstance(pack, PluggableGatesDomainPack)

            report = PipelineRunner(pack).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v1",
                batch_id="batch-generic-v1",
            )
            self.assertTrue(report.gates_passed)
            gate_names = [g.gate_name for g in report.gates]
            self.assertEqual(
                gate_names,
                ["gate1_sources", "gate2_contracts", "gate3_row_drift", "gate4_mapping"],
            )
            self.assertNotIn("gate5_reconciliation", gate_names)
            self.assertIsNotNone(report.pointer)
            assert report.audit_record is not None
            self.assertEqual(report.audit_record.status, "PASSED")
            self.assertEqual(report.audit_record.gate_summary["pointerAction"], "PROMOTED")

    def test_gate2_null_pk_and_referential_integrity_checks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = _write_generic_schema(root, ("parents", "events"))
            src_dir = root / "src"
            lake_root = root / "lake"
            src_dir.mkdir(parents=True)

            (src_dir / "parents.json").write_text(
                json.dumps({
                    "table_slug": "parents",
                    "records": [{"fields": {"dept_id": "D1"}}, {"fields": {"dept_id": "D2"}}],
                }),
                encoding="utf-8",
            )
            (src_dir / "events.json").write_text(
                json.dumps({
                    "table_slug": "events",
                    "records": [
                        {"fields": {"event_id": "E1", "dept": "D1", "metric_val": 5}},
                        {"fields": {"event_id": "E1", "dept": "UNKNOWN_DEPT", "metric_val": None}},
                    ],
                }),
                encoding="utf-8",
            )

            policy = GatePolicyConfig(
                not_null_columns={"events": ("metric_val",)},
                primary_key_columns={"events": ("event_id",)},
                referential_checks=(("events", "dept", "parents", "dept_id"),),
            )
            pack = _GenericNonBiPack(str(schema_file), policy=policy)
            report = PipelineRunner(pack).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v-bad-g2",
                persist_audit=True,
            )
            self.assertFalse(report.gates_passed)
            self.assertEqual(report.blocked_stage, "pre_transform")
            gate2 = next(g for g in report.gates if g.gate_name == "gate2_contracts")
            self.assertFalse(gate2.passed)
            kinds = {issue["kind"] for issue in gate2.issues}
            self.assertEqual(kinds, {"null_value", "duplicate_primary_key", "referential_integrity"})

    def test_gate3_drift_modes_and_failed_audit_non_poisoning(self) -> None:
        cold = evaluate_gate3_row_drift({"source.events": 10, "source_total": 10}, [])
        self.assertTrue(cold.passed)
        self.assertEqual(cold.metrics["baseline_mode"], "cold_start")
        self.assertEqual(cold.metrics["baseline_batches"], 0)

        thursday = dt.datetime(2026, 12, 10, 20, 0, tzinfo=TZ_UTC8)
        last_thursday = dt.datetime(2026, 12, 3, 20, 0, tzinfo=TZ_UTC8)
        prev_thursday = dt.datetime(2026, 11, 26, 20, 0, tzinfo=TZ_UTC8)
        wednesday = dt.datetime(2026, 12, 9, 20, 0, tzinfo=TZ_UTC8)

        audits = [
            BatchAuditRecord(
                batch_id="b-ok-1",
                domain_id="d",
                status="PASSED",
                gate_summary={"isSynthetic": True, "dryRun": False},
                row_counts={"source.events": 100, "source_total": 100},
                started_at=last_thursday.isoformat(),
            ),
            BatchAuditRecord(
                batch_id="b-ok-2",
                domain_id="d",
                status="PASSED",
                gate_summary={"isSynthetic": True, "dryRun": False},
                row_counts={"source.events": 100, "source_total": 100},
                started_at=prev_thursday.isoformat(),
            ),
            BatchAuditRecord(
                batch_id="b-failed-poison",
                domain_id="d",
                status="FAILED",
                gate_summary={"isSynthetic": True, "dryRun": False},
                row_counts={"source.events": 1, "source_total": 1},
                started_at=thursday.isoformat(),
            ),
            BatchAuditRecord(
                batch_id="b-dry-poison",
                domain_id="d",
                status="PASSED",
                gate_summary={"isSynthetic": True, "dryRun": True},
                row_counts={"source.events": 999999, "source_total": 999999},
                started_at=thursday.isoformat(),
            ),
            BatchAuditRecord(
                batch_id="b-live-other-mode",
                domain_id="d",
                status="PASSED",
                gate_summary={"isSynthetic": False, "dryRun": False},
                row_counts={"source.events": 5000, "source_total": 5000},
                started_at=thursday.isoformat(),
            ),
            BatchAuditRecord(
                batch_id="b-wednesday",
                domain_id="d",
                status="PASSED",
                gate_summary={"isSynthetic": True, "dryRun": False},
                row_counts={"source.events": 500, "source_total": 500},
                started_at=wednesday.isoformat(),
            ),
        ]

        ok_res = evaluate_gate3_row_drift(
            {"source.events": 85, "source_total": 85},
            audits,
            reference_time=thursday,
            is_synthetic=True,
        )
        self.assertTrue(ok_res.passed)
        self.assertEqual(ok_res.metrics["baseline_mode"], "weekday_rolling_mean")
        self.assertEqual(ok_res.metrics["baseline_batches"], 2)

        drop_res = evaluate_gate3_row_drift(
            {"source.events": 79, "source_total": 79},
            audits,
            reference_time=thursday,
            is_synthetic=True,
        )
        self.assertFalse(drop_res.passed)
        self.assertEqual({i["kind"] for i in drop_res.issues}, {"row_count_drop"})

        spike_res = evaluate_gate3_row_drift(
            {"source.events": 301, "source_total": 301},
            audits,
            reference_time=thursday,
            is_synthetic=True,
        )
        self.assertFalse(spike_res.passed)
        self.assertEqual({i["kind"] for i in spike_res.issues}, {"row_count_spike"})

        zero_res = evaluate_gate3_row_drift(
            {"source.events": 0, "source_total": 0},
            audits,
            reference_time=thursday,
            is_synthetic=True,
        )
        self.assertFalse(zero_res.passed)
        self.assertEqual({i["kind"] for i in zero_res.issues}, {"zero_row_collapse"})

        friday = dt.datetime(2026, 12, 11, 20, 0, tzinfo=TZ_UTC8)
        fb_res = evaluate_gate3_row_drift(
            {"source.events": 500, "source_total": 500},
            [audits[-1]],
            reference_time=friday,
            is_synthetic=True,
        )
        self.assertTrue(fb_res.passed)
        self.assertEqual(fb_res.metrics["baseline_mode"], "recent_fallback")

    def test_gate3_property_based_fixed_seed_200_cases(self) -> None:
        rng = random.Random(20261210)
        cfg = Gate3DriftConfig(max_drop_ratio=0.20, max_spike_multiplier=3.0, min_baseline_rows=1)
        ref = dt.datetime(2026, 12, 10, 12, 0, tzinfo=TZ_UTC8)

        for idx in range(220):
            n_hist = rng.randint(1, 7)
            hist_vals = [rng.randint(10, 500) for _ in range(n_hist)]
            audits = [
                BatchAuditRecord(
                    batch_id=f"prop-{idx}-{k}",
                    domain_id="prop",
                    status="PASSED",
                    gate_summary={"isSynthetic": True, "dryRun": False},
                    row_counts={"source.tbl": val, "source_total": val},
                    started_at=(ref - dt.timedelta(days=7 * (k + 1))).isoformat(),
                )
                for k, val in enumerate(hist_vals)
            ]
            mean = sum(hist_vals) / len(hist_vals)
            current = rng.choice([0, int(mean * 0.5), int(mean * 0.8), int(mean), int(mean * 2.5), int(mean * 4.0)])
            outcome = evaluate_gate3_row_drift(
                {"source.tbl": current, "source_total": current},
                audits,
                config=cfg,
                reference_time=ref,
                is_synthetic=True,
            )
            should_fail = (
                current == 0
                or ((mean - current) / mean > cfg.max_drop_ratio)
                or (current > mean * cfg.max_spike_multiplier)
            )
            self.assertEqual(outcome.passed, not should_fail, msg=f"case {idx}: mean={mean} current={current}")

    def test_advisory_warning_gate_emits_alert_without_blocking_publish(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = _write_generic_schema(root)
            src_dir = root / "src"
            lake_root = root / "lake"
            _write_events_source(src_dir, 8)

            notifier = InMemoryAlertNotifier()
            pack = _PluggableGenericPack(
                str(schema_file),
                quality_gates=(_AdvisoryWarningGate(should_pass=False),),
            )
            report = PipelineRunner(pack, alert_notifier=notifier).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v-warn",
            )
            self.assertTrue(report.gates_passed)
            self.assertIsNotNone(report.pointer)
            self.assertEqual(report.pointer["activeVersion"], "v-warn")
            self.assertEqual(len(report.alerts), 1)
            self.assertEqual(report.alerts[0].severity, "warning")
            self.assertEqual(len(notifier.events), 1)
            assert report.audit_record is not None
            self.assertEqual(report.audit_record.status, "PASSED")
            self.assertEqual(report.audit_record.gate_summary["alertSummary"]["bySeverity"], {"warning": 1})

    def test_fail_closed_publish_guard_retains_v1_pointer_across_gate_failures(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = _write_generic_schema(root)
            src_dir = root / "src"
            lake_root = root / "lake"
            _write_events_source(src_dir, 20)

            cp_store = FileControlPlanePointerStore(lake_root)
            notifier = InMemoryAlertNotifier()

            base_pack = _GenericNonBiPack(str(schema_file))
            r1 = PipelineRunner(base_pack, alert_notifier=notifier).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v1",
                pointer_store=cp_store,
            )
            self.assertTrue(r1.gates_passed)
            ptr_v1 = cp_store.get_release_pointer("generic-ops")
            assert ptr_v1 is not None
            self.assertEqual(ptr_v1.active_version, "v1")
            self.assertEqual(ptr_v1.pointer_revision, 1)

            _write_events_source(src_dir, 0)
            r_g1 = PipelineRunner(base_pack, alert_notifier=notifier).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v2-g1",
                pointer_store=cp_store,
            )
            self.assertFalse(r_g1.gates_passed)
            self.assertEqual(r_g1.blocked_stage, "pre_transform")
            self.assertEqual(r_g1.retained_version, "v1")
            self.assertTrue(r_g1.fallback_to_retained)
            self.assertFalse((lake_root / "generic-ops" / "lake" / "v=v2-g1").exists())

            _write_events_source(src_dir, 5)
            r_g3 = PipelineRunner(base_pack, alert_notifier=notifier).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v2-g3",
                pointer_store=cp_store,
            )
            self.assertFalse(r_g3.gates_passed)
            self.assertEqual(r_g3.blocked_stage, "pre_transform")
            self.assertEqual(r_g3.retained_version, "v1")
            self.assertTrue(r_g3.fallback_to_retained)
            self.assertFalse((lake_root / "generic-ops" / "lake" / "v=v2-g3").exists())

            _write_events_source(src_dir, 20, dept="")
            g4_pack = _GenericNonBiPack(
                str(schema_file),
                policy=GatePolicyConfig(
                    mapping_checks=(Gate4MappingConfig(required_key="attribution_dept", min_ratio=0.99),),
                ),
                drop_dept_on_missing=True,
            )
            r_g4 = PipelineRunner(g4_pack, alert_notifier=notifier).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v2-g4",
                pointer_store=cp_store,
            )
            self.assertFalse(r_g4.gates_passed)
            self.assertEqual(r_g4.blocked_stage, "post_transform")
            self.assertEqual(r_g4.retained_version, "v1")
            self.assertFalse((lake_root / "generic-ops" / "lake" / "v=v2-g4").exists())

            _write_events_source(src_dir, 20, dept="DEPT_OK")
            r_custom = PipelineRunner(
                base_pack,
                extra_gates=(_BlockingCustomGate(),),
                alert_notifier=notifier,
            ).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v2-custom",
                pointer_store=cp_store,
            )
            self.assertFalse(r_custom.gates_passed)
            self.assertEqual(r_custom.blocked_stage, "post_transform")
            self.assertEqual(r_custom.retained_version, "v1")
            self.assertFalse((lake_root / "generic-ops" / "lake" / "v=v2-custom").exists())

            ptr_after = cp_store.get_release_pointer("generic-ops")
            assert ptr_after is not None
            self.assertEqual(ptr_after.active_version, ptr_v1.active_version)
            self.assertEqual(ptr_after.pointer_revision, ptr_v1.pointer_revision)
            self.assertEqual(ptr_after.manifest_sha256, ptr_v1.manifest_sha256)

            critical_alerts = [e for e in notifier.events if e.severity == "critical"]
            self.assertGreaterEqual(len(critical_alerts), 4)
            self.assertTrue(all(a.retained_version == "v1" for a in critical_alerts))

            audits = cp_store.list_batch_audits("generic-ops", limit=10)
            self.assertEqual(len(audits), 5)
            self.assertEqual(audits[0].status, "FAILED")
            summary = audits[0].gate_summary
            self.assertEqual(summary["schemaVersion"], 1)
            self.assertEqual(summary["pointerAction"], "RETAINED")
            self.assertTrue(summary["fallbackToRetained"])
            self.assertEqual(summary["retainedVersion"], "v1")

    def test_dry_run_writes_zero_files_and_sends_zero_alerts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = _write_generic_schema(root)
            src_dir = root / "src"
            lake_root = root / "lake"
            _write_events_source(src_dir, 5)

            notifier = InMemoryAlertNotifier()
            pack = _PluggableGenericPack(str(schema_file), quality_gates=(_BlockingCustomGate(),))
            report = PipelineRunner(pack, alert_notifier=notifier).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v-dry-fail",
                dry_run=True,
            )
            self.assertFalse(report.gates_passed)
            self.assertTrue(report.dry_run)
            self.assertIsNone(report.audit_record)
            self.assertFalse(lake_root.exists())
            self.assertEqual(len(notifier.events), 0)

    def test_feishu_webhook_notifier_hmac_signing_errors_and_redaction(self) -> None:
        secret = "feishu-webhook-secret-xyz987"
        raw_url = "https://open.feishu.cn/open-apis/bot/v2/hook/hook-token-secret-12345"
        self.assertEqual(
            sanitize_webhook_url(raw_url + "?foo=bar"),
            "https://open.feishu.cn/open-apis/bot/v2/hook/[REDACTED]?[REDACTED]",
        )

        transport_ok = _FakeWebhookTransport()
        notifier = FeishuWebhookAlertNotifier(
            raw_url,
            secret=secret,
            transport=transport_ok,
            clock=lambda: 1765368000.0,
        )
        self.assertNotIn("hook-token-secret-12345", repr(notifier))
        self.assertNotIn(secret, repr(notifier))

        event = AlertEvent(
            event_id="evt-1",
            domain_id="generic-ops",
            batch_id="batch-1",
            data_version="v2",
            severity="critical",
            code="GATE3_ROW_DRIFT_FAILED",
            title="Row drift failure",
            message=f"error referencing {secret} and {raw_url}",
            gate_name="gate3_row_drift",
            retained_version="v1",
        )
        notifier.notify(event)
        self.assertEqual(len(transport_ok.requests), 1)
        method, url, _, body = transport_ok.requests[0]
        self.assertEqual(method, "POST")
        self.assertEqual(url, raw_url)
        self.assertEqual(body["timestamp"], "1765368000")
        expected_sign = base64.b64encode(
            hmac.new(f"1765368000\n{secret}".encode("utf-8"), b"", hashlib.sha256).digest()
        ).decode("utf-8")
        self.assertEqual(body["sign"], expected_sign)
        serialized_body = json.dumps(body)
        self.assertNotIn(secret, serialized_body)
        self.assertNotIn("hook-token-secret-12345", serialized_body)

        transport_500 = _FakeWebhookTransport(
            status=500,
            resp_body={"msg": f"bad {secret} at hook-token-secret-12345"},
        )
        notifier_500 = FeishuWebhookAlertNotifier(raw_url, secret=secret, transport=transport_500)
        with self.assertRaises(AlertDeliveryError) as ctx_500:
            notifier_500.notify(event)
        self.assertNotIn(secret, str(ctx_500.exception))
        self.assertNotIn("hook-token-secret-12345", str(ctx_500.exception))

        transport_api_err = _FakeWebhookTransport(status=200, resp_body={"code": 19021, "msg": "sign match fail"})
        notifier_api_err = FeishuWebhookAlertNotifier(raw_url, secret=secret, transport=transport_api_err)
        with self.assertRaises(AlertDeliveryError):
            notifier_api_err.notify(event)

        built_webhook = build_alert_notifier_from_env(
            {"ETL_ALERT_WEBHOOK_URL": raw_url, "ETL_ALERT_WEBHOOK_SECRET": secret},
            transport=transport_ok,
        )
        self.assertIsInstance(built_webhook, FeishuWebhookAlertNotifier)
        built_log = build_alert_notifier_from_env({})
        self.assertIsInstance(built_log, LogAlertNotifier)

    def test_alert_delivery_failure_does_not_crash_runner_or_audit_persistence(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = _write_generic_schema(root)
            src_dir = root / "src"
            lake_root = root / "lake"
            _write_events_source(src_dir, 5)

            bad_transport = _FakeWebhookTransport(status=503, resp_body={"msg": "unavailable"})
            webhook = FeishuWebhookAlertNotifier(
                "https://open.feishu.cn/open-apis/bot/v2/hook/tok-isolated",
                transport=bad_transport,
            )
            mem = InMemoryAlertNotifier()
            composite = CompositeAlertNotifier([webhook, mem], swallow_errors=True)

            pack = _PluggableGenericPack(str(schema_file), quality_gates=(_BlockingCustomGate(),))
            cp_store = FileControlPlanePointerStore(lake_root)
            report = PipelineRunner(pack, alert_notifier=composite).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v-alert-fail",
                pointer_store=cp_store,
            )
            self.assertFalse(report.gates_passed)
            assert report.audit_record is not None
            self.assertEqual(report.audit_record.status, "FAILED")
            self.assertEqual(len(mem.events), 1)
            self.assertEqual(len(composite.errors), 1)

    def test_batch_audit_store_round_trip_memory_file_and_postgres(self) -> None:
        rec1 = BatchAuditRecord(
            batch_id="b-1",
            domain_id="generic-ops",
            status="PASSED",
            gate_summary={"schemaVersion": 1, "gatesPassed": True},
            row_counts={"source.events": 10, "source_total": 10},
            started_at="2026-12-10T10:00:00+08:00",
            completed_at="2026-12-10T10:00:05+08:00",
        )
        rec2 = BatchAuditRecord(
            batch_id="b-2",
            domain_id="generic-ops",
            status="FAILED",
            gate_summary={"schemaVersion": 1, "gatesPassed": False, "fallbackToRetained": True},
            row_counts={"source.events": 2, "source_total": 2},
            started_at="2026-12-10T11:00:00+08:00",
            completed_at="2026-12-10T11:00:02+08:00",
        )

        mem = InMemoryControlPlanePointerStore()
        mem.upsert_batch_audit(rec1)
        mem.upsert_batch_audit(rec2)
        self.assertEqual(mem.get_batch_audit("b-1"), rec1)
        self.assertEqual([r.batch_id for r in mem.list_batch_audits("generic-ops")], ["b-2", "b-1"])
        self.assertEqual([r.batch_id for r in mem.list_batch_audits("generic-ops", status="PASSED")], ["b-1"])

        with tempfile.TemporaryDirectory() as tmp:
            fs = FileControlPlanePointerStore(Path(tmp))
            fs.upsert_batch_audit(rec1)
            fs.upsert_batch_audit(rec2)
            raw = json.loads((Path(tmp) / "_control" / "batch-audits" / "generic-ops.json").read_text("utf-8"))
            self.assertEqual([item["batch_id"] for item in raw], ["b-2", "b-1"])
            self.assertEqual(fs.get_batch_audit("b-2"), rec2)
            self.assertEqual([r.batch_id for r in fs.list_batch_audits("generic-ops", status="FAILED")], ["b-2"])

        pg_exec = _FakeBatchAuditPgExecutor()
        pg = PostgresControlPlanePointerStore(pg_exec)
        pg.upsert_batch_audit(rec1)
        pg.upsert_batch_audit(rec2)
        self.assertEqual(pg.get_batch_audit("b-1"), rec1)
        self.assertEqual([r.batch_id for r in pg.list_batch_audits("generic-ops")], ["b-2", "b-1"])
        self.assertEqual([r.batch_id for r in pg.list_batch_audits("generic-ops", status="PASSED")], ["b-1"])

    def test_gate1_source_staleness_check(self) -> None:
        ref_time = dt.datetime(2026, 12, 10, 12, 0, tzinfo=TZ_UTC8)
        fresh_snap = TableSnapshot(
            table_slug="events",
            table_id="tbl_1",
            fields=[],
            records=[{"fields": {"event_id": "E1"}}],
            is_synthetic=True,
            source_kind="local-json",
            fetched_at="2026-12-10T11:55:00+08:00",
        )
        stale_snap = TableSnapshot(
            table_slug="events",
            table_id="tbl_1",
            fields=[],
            records=[{"fields": {"event_id": "E1"}}],
            is_synthetic=True,
            source_kind="local-json",
            fetched_at="2026-12-10T09:00:00+08:00",
        )
        gate = Gate1SourcesGate(GatePolicyConfig(max_source_age_seconds=600))
        lake_ctx = LakeContext(
            domain_id="generic-ops",
            data_version="v-fresh",
            source_dir=None,
            source_tables={"events": [{"fields": {"event_id": "E1"}}]},
        )

        ok_out = gate.evaluate(
            GateEvaluationContext(
                lake_ctx=lake_ctx,
                expected_tables=("events",),
                current_row_counts={"source.events": 1},
                snapshots={"events": fresh_snap},
                reference_time=ref_time,
            )
        )
        self.assertTrue(ok_out.passed)

        stale_out = gate.evaluate(
            GateEvaluationContext(
                lake_ctx=lake_ctx,
                expected_tables=("events",),
                current_row_counts={"source.events": 1},
                snapshots={"events": stale_snap},
                reference_time=ref_time,
            )
        )
        self.assertFalse(stale_out.passed)
        self.assertEqual(stale_out.metrics["stale_table_count"], 1)
        self.assertEqual(stale_out.issues[0]["kind"], "stale_source")

    def test_publish_failed_redacts_secrets_in_audit_and_alerts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = _write_generic_schema(root)
            src_dir = root / "src"
            lake_root = root / "lake"
            _write_events_source(src_dir, 5)

            storage_secret = "sk-storage-secret-must-not-persist"
            bearer_tok = "bearer-secret-token-4455"
            hook_url = "https://open.feishu.cn/open-apis/bot/v2/hook/hook-secret-tok-7788"

            storage = InMemoryObjectStorageAdapter(
                bucket="test-bucket",
                fail_on_put=lambda _k, _idx: RuntimeError(
                    f"upload failed key={storage_secret} auth=Bearer {bearer_tok} hook={hook_url}"
                ),
            )
            setattr(
                storage,
                "_config",
                ObjectStorageConfig(
                    driver="oss",
                    endpoint="https://oss.example.com",
                    region="cn-beijing",
                    bucket="test-bucket",
                    prefix="warehouse",
                    access_key_id="ak-test",
                    secret_access_key=storage_secret,
                ),
            )
            cp_store = FileControlPlanePointerStore(lake_root)
            notifier = InMemoryAlertNotifier()
            pack = _GenericNonBiPack(str(schema_file))

            with self.assertRaises(RuntimeError):
                PipelineRunner(pack, alert_notifier=notifier).run_local(
                    source_dir=src_dir,
                    lake_root=lake_root,
                    data_version="v-pub-err",
                    batch_id="batch-pub-err",
                    storage=storage,
                    pointer_store=cp_store,
                )

            self.assertEqual(len(notifier.events), 1)
            alert = notifier.events[0]
            self.assertEqual(alert.code, "PUBLISH_FAILED")
            self.assertNotIn(storage_secret, alert.message)
            self.assertNotIn(bearer_tok, alert.message)
            self.assertNotIn("hook-secret-tok-7788", alert.message)
            self.assertIn("[REDACTED]", alert.message)

            audit = cp_store.get_batch_audit("batch-pub-err")
            assert audit is not None
            self.assertEqual(audit.status, "FAILED")
            serialized_audit = json.dumps(audit.gate_summary)
            self.assertNotIn(storage_secret, serialized_audit)
            self.assertNotIn(bearer_tok, serialized_audit)
            self.assertNotIn("hook-secret-tok-7788", serialized_audit)

            sanitized = sanitize_sensitive_text(
                f"Bearer {bearer_tok} https://user:pass@db.internal/app?token=abc",
                extra_secrets=(storage_secret,),
            )
            self.assertNotIn(bearer_tok, sanitized)
            self.assertNotIn("pass@", sanitized)
            self.assertNotIn("token=abc", sanitized)


if __name__ == "__main__":
    unittest.main()
