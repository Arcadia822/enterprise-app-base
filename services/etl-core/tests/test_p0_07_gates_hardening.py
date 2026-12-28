"""P0-07 unit tests: domain-agnostic Gate 1 onboarding optional-empty warnings and
Gate 3 min_baseline_rows floor + baseline-reset / cutover-marker allowance."""

from __future__ import annotations

import datetime as dt
import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

from feishu_bitable_kit import TableSnapshot
from local_bi_etl_core import (
    AdsResult,
    BatchAuditRecord,
    BitableSchemaSpec,
    DEFAULT_GATE3_MIN_BASELINE_ROWS,
    DwdResult,
    ENV_GATE1_ALLOW_EMPTY_IN_ONBOARDING,
    ENV_GATE1_OPTIONAL_EMPTY_TABLES,
    ENV_GATE3_CUTOVER_MARKER,
    ENV_GATE3_MIN_BASELINE_ROWS,
    ENV_GATE3_RESET_BASELINE,
    FileControlPlanePointerStore,
    Gate1SourcesGate,
    Gate3DriftConfig,
    Gate3RowDriftGate,
    GateEvaluationContext,
    GatePolicyConfig,
    LakeContext,
    PipelineRunner,
    ReportPayload,
    evaluate_gate1_sources,
    evaluate_gate3_row_drift,
)

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))


def _write_two_table_schema(root: Path) -> Path:
    schema_path = root / "schema.json"
    schema_path.write_text(
        json.dumps(
            {
                "bases": [
                    {
                        "tables": [
                            {"table_slug": "core_orders", "table_name": "Core Orders"},
                            {"table_slug": "sparse_bills", "table_name": "Sparse Bills"},
                        ]
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    return schema_path


def _write_two_table_sources(src_dir: Path, core_count: int, sparse_count: int) -> None:
    src_dir.mkdir(parents=True, exist_ok=True)
    (src_dir / "core_orders.json").write_text(
        json.dumps(
            {
                "table_slug": "core_orders",
                "records": [
                    {"record_id": f"ord_{i}", "fields": {"id": i, "dept": "alpha"}}
                    for i in range(core_count)
                ],
            }
        ),
        encoding="utf-8",
    )
    (src_dir / "sparse_bills.json").write_text(
        json.dumps(
            {
                "table_slug": "sparse_bills",
                "records": [
                    {"record_id": f"bill_{i}", "fields": {"id": i, "dept": "alpha"}}
                    for i in range(sparse_count)
                ],
            }
        ),
        encoding="utf-8",
    )


class _MinimalGenericPack:
    domain_id = "generic-p0-07"
    lake_artifacts = ("ads/summary",)
    prewarm_slices = ("summary",)

    def __init__(self, schema_path: str, policy: GatePolicyConfig | None = None) -> None:
        self.bitable_schema = BitableSchemaSpec(schema_path=schema_path)
        self._policy = policy

    def get_gate_policy_config(self) -> GatePolicyConfig | None:
        return self._policy

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        rows = [
            {
                "id": r.get("record_id"),
                "attribution_dept": "alpha",
                "is_synthetic": ctx.is_synthetic,
            }
            for r in ctx.source_tables.get("core_orders", [])
        ]
        return DwdResult(active_rows=rows, excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        assert ctx.dwd_result is not None
        return AdsResult(
            artifacts={
                "ads/summary": [
                    {
                        "dept": "alpha",
                        "row_count": len(ctx.dwd_result.active_rows),
                        "is_synthetic": ctx.is_synthetic,
                    }
                ]
            }
        )

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> list[ReportPayload]:
        del ctx, report_date
        return []


class TestP007Gate1OnboardingOptionalEmpty(unittest.TestCase):
    def test_gate1_default_fails_closed_on_empty_table(self) -> None:
        outcome = evaluate_gate1_sources(
            {"core_orders": [{"id": 1}], "sparse_bills": []},
            ["core_orders", "sparse_bills"],
        )
        self.assertFalse(outcome.passed)
        self.assertEqual(outcome.metrics["warning_count"], 0)
        self.assertEqual([i["kind"] for i in outcome.issues], ["empty_table"])

    def test_gate1_optional_empty_tables_emits_warn_and_keeps_required_fail_closed(self) -> None:
        # Optional empty table emits structured WARN and passes
        ok = evaluate_gate1_sources(
            {"core_orders": [{"id": 1}], "sparse_bills": []},
            ["core_orders", "sparse_bills"],
            optional_empty_tables=("sparse_bills",),
        )
        self.assertTrue(ok.passed)
        self.assertEqual(ok.metrics["warning_count"], 1)
        self.assertEqual(ok.metrics["optional_empty_tables"], ["sparse_bills"])
        self.assertEqual(ok.metrics["warnings"][0]["level"], "WARN")
        self.assertEqual(ok.metrics["warnings"][0]["kind"], "optional_empty_table")
        self.assertEqual(ok.metrics["warnings"][0]["table"], "sparse_bills")

        # Required core table empty STILL fails closed even when sparse_bills is optional
        core_empty = evaluate_gate1_sources(
            {"core_orders": [], "sparse_bills": []},
            ["core_orders", "sparse_bills"],
            optional_empty_tables=("sparse_bills",),
        )
        self.assertFalse(core_empty.passed)
        blocking = [i for i in core_empty.issues if i.get("severity") == "blocking"]
        self.assertEqual(blocking, [{"kind": "empty_table", "severity": "blocking", "table": "core_orders"}])

        # Missing table STILL fails closed even if listed in optional_empty_tables
        missing = evaluate_gate1_sources(
            {"core_orders": [{"id": 1}]},
            ["core_orders", "sparse_bills"],
            optional_empty_tables=("sparse_bills",),
        )
        self.assertFalse(missing.passed)
        self.assertTrue(any(i["kind"] == "missing_table" and i["table"] == "sparse_bills" for i in missing.issues))

    def test_gate1_allow_empty_in_onboarding_warns_on_empty_but_blocks_missing_and_stale(self) -> None:
        now = dt.datetime(2026, 12, 28, 12, 0, tzinfo=TZ_UTC8)
        policy = GatePolicyConfig(
            allow_empty_in_onboarding=True,
            max_source_age_seconds=600,
        )
        gate = Gate1SourcesGate(policy)
        ctx = GateEvaluationContext(
            lake_ctx=LakeContext(
                domain_id="d",
                data_version="v1",
                source_dir=None,
                source_tables={"core_orders": [{"id": 1}], "sparse_bills": []},
            ),
            expected_tables=("core_orders", "sparse_bills"),
            current_row_counts={"source.core_orders": 1, "source.sparse_bills": 0, "source_total": 1},
            snapshots={
                "core_orders": TableSnapshot(
                    table_slug="core_orders",
                    table_id="tbl_1",
                    fields=[],
                    records=[{"id": 1}],
                    fetched_at=(now - dt.timedelta(seconds=60)).isoformat(),
                    is_synthetic=True,
                    source_kind="local-synthetic",
                ),
                "sparse_bills": TableSnapshot(
                    table_slug="sparse_bills",
                    table_id="tbl_2",
                    fields=[],
                    records=[],
                    fetched_at=(now - dt.timedelta(seconds=60)).isoformat(),
                    is_synthetic=True,
                    source_kind="local-synthetic",
                ),
            },
            reference_time=now,
        )
        outcome = gate.evaluate(ctx)
        self.assertTrue(outcome.passed)
        self.assertEqual(outcome.metrics["warning_count"], 1)
        self.assertEqual(outcome.metrics["warnings"][0]["reason"], "allow_empty_in_onboarding")

        # Stale snapshot STILL blocks even with allow_empty_in_onboarding=True
        stale_ctx = GateEvaluationContext(
            lake_ctx=ctx.lake_ctx,
            expected_tables=ctx.expected_tables,
            current_row_counts=ctx.current_row_counts,
            snapshots={
                **ctx.snapshots,
                "core_orders": TableSnapshot(
                    table_slug="core_orders",
                    table_id="tbl_1",
                    fields=[],
                    records=[{"id": 1}],
                    fetched_at=(now - dt.timedelta(seconds=3600)).isoformat(),
                    is_synthetic=True,
                    source_kind="local-synthetic",
                ),
            },
            reference_time=now,
        )
        stale_outcome = gate.evaluate(stale_ctx)
        self.assertFalse(stale_outcome.passed)
        self.assertTrue(any(i["kind"] == "stale_source" for i in stale_outcome.issues))

    def test_gate1_env_vars_honored_when_policy_unspecified(self) -> None:
        gate = Gate1SourcesGate()
        ctx = GateEvaluationContext(
            lake_ctx=LakeContext(
                domain_id="d",
                data_version="v1",
                source_dir=None,
                source_tables={"core_orders": [{"id": 1}], "sparse_bills": []},
            ),
            expected_tables=("core_orders", "sparse_bills"),
            current_row_counts={"source.core_orders": 1, "source.sparse_bills": 0, "source_total": 1},
        )
        with patch.dict(os.environ, {ENV_GATE1_OPTIONAL_EMPTY_TABLES: "sparse_bills"}, clear=False):
            outcome = gate.evaluate(ctx)
        self.assertTrue(outcome.passed)
        self.assertEqual(outcome.metrics["optional_empty_tables"], ["sparse_bills"])

        with patch.dict(os.environ, {ENV_GATE1_ALLOW_EMPTY_IN_ONBOARDING: "true"}, clear=False):
            outcome_onb = gate.evaluate(ctx)
        self.assertTrue(outcome_onb.passed)
        self.assertTrue(outcome_onb.metrics["allow_empty_in_onboarding"])


class TestP007Gate3LowBaselineFloorAndCutoverReset(unittest.TestCase):
    def _audit(
        self,
        batch_id: str,
        started_at: dt.datetime,
        row_counts: dict[str, int],
        *,
        is_synthetic: bool = False,
        cutover_marker: str | None = None,
    ) -> BatchAuditRecord:
        summary: dict[str, Any] = {"isSynthetic": is_synthetic, "dryRun": False}
        if cutover_marker is not None:
            summary["cutoverMarker"] = cutover_marker
        return BatchAuditRecord(
            batch_id=batch_id,
            domain_id="generic-domain",
            status="PASSED",
            gate_summary=summary,
            row_counts=row_counts,
            started_at=started_at.isoformat(),
        )

    def test_default_min_baseline_rows_is_20_preventing_low_baseline_false_kills(self) -> None:
        self.assertEqual(DEFAULT_GATE3_MIN_BASELINE_ROWS, 20)
        self.assertEqual(Gate3DriftConfig().min_baseline_rows, 20)

        now = dt.datetime(2026, 12, 28, 19, 0, tzinfo=TZ_UTC8)
        prev = now - dt.timedelta(days=7)
        audits = [
            self._audit(
                "b-pilot-1",
                prev,
                {
                    "source.sparse_bills": 1,
                    "source.small_proc": 3,
                    "source.project_master": 17,
                    "source.expense_ledger": 1725,
                    "source_total": 2041,
                },
            )
        ]

        # Sparse tables (< 20 baseline) growing > 3x MUST NOT trigger false spike kills!
        outcome = evaluate_gate3_row_drift(
            {
                "source.sparse_bills": 8,
                "source.small_proc": 15,
                "source.project_master": 95,
                "source.expense_ledger": 1800,
                "source_total": 2200,
            },
            audits,
            reference_time=now,
            is_synthetic=False,
        )
        self.assertTrue(outcome.passed, msg=str(outcome))
        self.assertTrue(outcome.metrics["tables"]["source.sparse_bills"]["below_min_baseline_floor"])
        self.assertTrue(outcome.metrics["tables"]["source.project_master"]["below_min_baseline_floor"])
        self.assertFalse(outcome.metrics["tables"]["source.expense_ledger"]["below_min_baseline_floor"])

        # Large table (>= 20 baseline) still enforces strict 3x spike / 20% drop!
        spike = evaluate_gate3_row_drift(
            {
                "source.sparse_bills": 4,
                "source.expense_ledger": 6000,
                "source_total": 6200,
            },
            audits,
            reference_time=now,
            is_synthetic=False,
        )
        self.assertFalse(spike.passed)
        keys = {i["key"] for i in spike.issues}
        self.assertIn("source.expense_ledger", keys)
        self.assertNotIn("source.sparse_bills", keys)

        # Env override for min_baseline_rows works when config is None
        strict_env = evaluate_gate3_row_drift(
            {"source.sparse_bills": 4, "source_total": 2044},
            audits,
            reference_time=now,
            is_synthetic=False,
            env={ENV_GATE3_MIN_BASELINE_ROWS: "1"},
        )
        self.assertFalse(strict_env.passed)
        self.assertEqual(strict_env.issues[0]["key"], "source.sparse_bills")

    def test_baseline_reset_flag_and_env_allow_multi_dept_cutover(self) -> None:
        now = dt.datetime(2026, 12, 28, 19, 0, tzinfo=TZ_UTC8)
        prev = now - dt.timedelta(days=7)
        audits = [
            self._audit(
                "b-single-dept",
                prev,
                {"source.expense_ledger": 1725, "source_total": 2041},
            )
        ]

        # Without reset, 8x multi-dept cutover is blocked
        blocked = evaluate_gate3_row_drift(
            {"source.expense_ledger": 14000, "source_total": 16500},
            audits,
            reference_time=now,
            is_synthetic=False,
        )
        self.assertFalse(blocked.passed)

        # With explicit config reset_baseline=True -> passes with structured WARN audit
        reset_cfg = evaluate_gate3_row_drift(
            {"source.expense_ledger": 14000, "source_total": 16500},
            audits,
            config=Gate3DriftConfig(reset_baseline=True),
            reference_time=now,
            is_synthetic=False,
        )
        self.assertTrue(reset_cfg.passed)
        self.assertEqual(reset_cfg.metrics["baseline_mode"], "baseline_reset")
        self.assertTrue(reset_cfg.metrics["reset_baseline"])
        self.assertEqual(reset_cfg.metrics["skipped_historical_batches"], 1)
        self.assertEqual(reset_cfg.metrics["warnings"][0]["kind"], "baseline_reset_cutover")

        # With env ETL_GATE3_RESET_BASELINE=true -> same clean cutover allowance
        reset_env = evaluate_gate3_row_drift(
            {"source.expense_ledger": 14000, "source_total": 16500},
            audits,
            reference_time=now,
            is_synthetic=False,
            env={ENV_GATE3_RESET_BASELINE: "true"},
        )
        self.assertTrue(reset_env.passed)
        self.assertEqual(reset_env.metrics["baseline_mode"], "baseline_reset")

    def test_cutover_marker_isolates_post_cutover_baseline_in_pipeline_runner(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_two_table_schema(root)
            src_dir = root / "src"
            lake_root = root / "lake"
            cp_store = FileControlPlanePointerStore(lake_root)

            # Batch 1: pre-cutover pilot volume (50 core rows, 1 sparse row)
            _write_two_table_sources(src_dir, core_count=50, sparse_count=1)
            pack_pilot = _MinimalGenericPack(str(schema_path))
            r1 = PipelineRunner(pack_pilot).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v1-pilot",
                pointer_store=cp_store,
            )
            self.assertTrue(r1.gates_passed)

            # Batch 2: multi-dept cutover jumps 10x to 500 core rows -> allowed under new cutover_marker
            _write_two_table_sources(src_dir, core_count=500, sparse_count=10)
            policy_cutover = GatePolicyConfig(
                drift_config=Gate3DriftConfig(cutover_marker="multi-dept-2026q4"),
            )
            r2 = PipelineRunner(_MinimalGenericPack(str(schema_path), policy=policy_cutover)).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v2-cutover",
                pointer_store=cp_store,
            )
            self.assertTrue(r2.gates_passed, msg=str(r2.gates))
            g3_r2 = next(g for g in r2.gates if g.gate_name == "gate3_row_drift")
            self.assertEqual(g3_r2.metrics["baseline_mode"], "cutover_cold_start")
            self.assertEqual(g3_r2.metrics["cutover_marker"], "multi-dept-2026q4")
            self.assertEqual(g3_r2.metrics["skipped_pre_cutover_batches"], 1)
            assert r2.audit_record is not None
            self.assertEqual(r2.audit_record.gate_summary.get("cutoverMarker"), "multi-dept-2026q4")

            # Batch 3: same cutover_marker now enforces strict drift against 500-row baseline (drop to 200 blocks!)
            _write_two_table_sources(src_dir, core_count=200, sparse_count=10)
            r3 = PipelineRunner(_MinimalGenericPack(str(schema_path), policy=policy_cutover)).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v3-post-cutover-drop",
                pointer_store=cp_store,
            )
            self.assertFalse(r3.gates_passed)
            g3_r3 = next(g for g in r3.gates if g.gate_name == "gate3_row_drift")
            self.assertEqual(g3_r3.metrics["baseline_batches"], 1)
            self.assertTrue(any(i["kind"] == "row_count_drop" and i["key"] == "source.core_orders" for i in g3_r3.issues))

    def test_gate3_optional_empty_table_warns_instead_of_zero_row_collapse(self) -> None:
        now = dt.datetime(2026, 12, 28, 19, 0, tzinfo=TZ_UTC8)
        prev = now - dt.timedelta(days=7)
        audits = [
            self._audit(
                "b1",
                prev,
                {"source.core_orders": 100, "source.sparse_bills": 5, "source_total": 105},
            )
        ]
        res = evaluate_gate3_row_drift(
            {"source.core_orders": 100, "source.sparse_bills": 0, "source_total": 100},
            audits,
            config=Gate3DriftConfig(optional_empty_tables=("sparse_bills",)),
            reference_time=now,
            is_synthetic=False,
        )
        self.assertTrue(res.passed, msg=str(res))
        self.assertEqual(res.metrics["warning_count"], 1)
        self.assertEqual(res.metrics["warnings"][0]["kind"], "optional_empty_table")
        self.assertEqual(res.metrics["warnings"][0]["key"], "source.sparse_bills")

    def test_baseline_reset_persists_boundary_so_next_normal_batch_uses_post_reset_baseline(self) -> None:
        """CR Round 1 Finding #2: subsequent normal batches ignore pre-reset pilot batches."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_two_table_schema(root)
            src_dir = root / "src"
            lake_root = root / "lake"
            cp_store = FileControlPlanePointerStore(lake_root)
            pack = _MinimalGenericPack(str(schema_path))

            # 3 pre-reset pilot batches (50 rows each)
            _write_two_table_sources(src_dir, core_count=50, sparse_count=2)
            for idx in range(1, 4):
                r = PipelineRunner(pack).run_local(
                    source_dir=src_dir,
                    lake_root=lake_root,
                    data_version=f"v-pilot-{idx}",
                    pointer_store=cp_store,
                )
                self.assertTrue(r.gates_passed, msg=str(r.gates))

            # Batch 4: 10x multi-dept cutover with ETL_GATE3_RESET_BASELINE=true
            _write_two_table_sources(src_dir, core_count=500, sparse_count=20)
            with patch.dict(os.environ, {ENV_GATE3_RESET_BASELINE: "true"}, clear=False):
                r_reset = PipelineRunner(pack).run_local(
                    source_dir=src_dir,
                    lake_root=lake_root,
                    data_version="v-reset-4",
                    pointer_store=cp_store,
                )
            self.assertTrue(r_reset.gates_passed, msg=str(r_reset.gates))
            assert r_reset.audit_record is not None
            self.assertTrue(r_reset.audit_record.gate_summary.get("gate3BaselineReset"))

            # Batch 5: next normal run (env unset, 500 rows) MUST PASS using only post-reset baseline
            r_next = PipelineRunner(pack).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v-post-reset-5",
                pointer_store=cp_store,
            )
            self.assertTrue(r_next.gates_passed, msg=str(r_next.gates))
            g3_next = next(g for g in r_next.gates if g.gate_name == "gate3_row_drift")
            self.assertEqual(g3_next.metrics["baseline_batches"], 1)
            self.assertEqual(g3_next.metrics["skipped_pre_reset_batches"], 3)

            # Batch 6: post-reset drop to 150 rows MUST FAIL with row_count_drop against 500-row baseline
            _write_two_table_sources(src_dir, core_count=150, sparse_count=20)
            r_drop = PipelineRunner(pack).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v-post-reset-drop-6",
                pointer_store=cp_store,
            )
            self.assertFalse(r_drop.gates_passed)
            g3_drop = next(g for g in r_drop.gates if g.gate_name == "gate3_row_drift")
            self.assertTrue(any(i["kind"] == "row_count_drop" and i["key"] == "source.core_orders" for i in g3_drop.issues))

    def test_runner_and_gate3_honor_env_min_baseline_and_gate1_optional_empty_vars(self) -> None:
        """CR Round 1 Finding #3 + P2 #4: CLI-constructed Gate3DriftConfig honors env vars cleanly."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_two_table_schema(root)
            src_dir = root / "src"
            lake_root = root / "lake"
            cp_store = FileControlPlanePointerStore(lake_root)
            pack = _MinimalGenericPack(str(schema_path))

            # Establish baseline with 50 core rows and 2 sparse rows
            _write_two_table_sources(src_dir, core_count=50, sparse_count=2)
            r1 = PipelineRunner(pack).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v-env-1",
                pointer_store=cp_store,
            )
            self.assertTrue(r1.gates_passed)

            # 1) CLI-style explicit drift_config (default min_baseline_rows=20) + ENV_GATE3_MIN_BASELINE_ROWS=1
            #    trips spike when sparse_bills jumps 2 -> 10
            _write_two_table_sources(src_dir, core_count=50, sparse_count=10)
            cli_drift = Gate3DriftConfig(max_drop_ratio=0.20, max_spike_multiplier=3.0)
            with patch.dict(os.environ, {ENV_GATE3_MIN_BASELINE_ROWS: "1"}, clear=False):
                r_strict = PipelineRunner(pack, drift_config=cli_drift).run_local(
                    source_dir=src_dir,
                    lake_root=lake_root,
                    data_version="v-env-strict-2",
                    pointer_store=cp_store,
                )
            self.assertFalse(r_strict.gates_passed)
            g3_strict = next(g for g in r_strict.gates if g.gate_name == "gate3_row_drift")
            self.assertTrue(any(i["key"] == "source.sparse_bills" and i["kind"] == "row_count_spike" for i in g3_strict.issues))

            # 2) ENV_GATE1_OPTIONAL_EMPTY_TABLES (with surrounding whitespace) lets BOTH Gate 1 and Gate 3 pass
            _write_two_table_sources(src_dir, core_count=50, sparse_count=0)
            with patch.dict(os.environ, {ENV_GATE1_OPTIONAL_EMPTY_TABLES: " sparse_bills "}, clear=False):
                val_res = PipelineRunner(pack).validate_source(source_mode="local-synthetic", source_dir=src_dir)
                self.assertTrue(val_res["ok"], msg=str(val_res))
                r_opt = PipelineRunner(pack, drift_config=cli_drift).run_local(
                    source_dir=src_dir,
                    lake_root=lake_root,
                    data_version="v-env-opt-3",
                    pointer_store=cp_store,
                )
            self.assertTrue(r_opt.gates_passed, msg=str(r_opt.gates))
            g3_opt = next(g for g in r_opt.gates if g.gate_name == "gate3_row_drift")
            self.assertEqual(g3_opt.metrics["warnings"][0]["key"], "source.sparse_bills")

            # 3) ENV_GATE1_ALLOW_EMPTY_IN_ONBOARDING=true also prevents Gate 3 zero_row_collapse
            with patch.dict(os.environ, {ENV_GATE1_ALLOW_EMPTY_IN_ONBOARDING: "true"}, clear=False):
                r_onb = PipelineRunner(pack, drift_config=cli_drift).run_local(
                    source_dir=src_dir,
                    lake_root=lake_root,
                    data_version="v-env-onb-4",
                    pointer_store=cp_store,
                )
            self.assertTrue(r_onb.gates_passed, msg=str(r_onb.gates))

    def test_gate3_rejects_nan_and_inf_drift_thresholds(self) -> None:
        for bad in (float("nan"), float("inf"), float("-inf")):
            with self.assertRaises(ValueError):
                Gate3DriftConfig(max_drop_ratio=bad)
            with self.assertRaises(ValueError):
                Gate3DriftConfig(max_spike_multiplier=bad)


if __name__ == "__main__":
    unittest.main()
