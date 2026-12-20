"""Unit, integration, fail-closed, and property tests for incremental lakehouse ETL."""

from __future__ import annotations

import json
import random
import tempfile
import unittest
from pathlib import Path
from typing import Any, Sequence

from feishu_bitable_kit import (
    BitableClient,
    DateWindow,
    FeishuBitableSourceAdapter,
    FieldBinding,
    FieldBindingRegistry,
    TableSnapshot,
    TableSyncSpec,
)
from local_bi_etl_core import (
    SOURCE_PARTITION_SCHEMA,
    AdsResult,
    BitableSchemaSpec,
    DailyBatchOrchestrator,
    DwdResult,
    FileControlPlanePointerStore,
    Gate3DriftConfig,
    GateEvaluationContext,
    GateOutcome,
    IncrementalDomainPack,
    IncrementalStateStore,
    IncrementalSyncOptions,
    InMemoryObjectStorageAdapter,
    LakeContext,
    ObjectStorageError,
    ParquetError,
    PipelineRunner,
    QualityGate,
    ReportPayload,
    encode_parquet_table,
    load_both_checkpoints_readonly,
    merge_table_partitions,
    read_monthly_partitions,
    resolve_sync_plan,
    validate_etl_domain_pack,
)


def _date_to_epoch_ms(iso_date: str) -> int:
    import datetime as dt

    tz_utc8 = dt.timezone(dt.timedelta(hours=8))
    d = dt.date.fromisoformat(iso_date)
    return int(dt.datetime(d.year, d.month, d.day, 12, 0, 0, tzinfo=tz_utc8).timestamp() * 1000)


class _FakeBitableClient:
    """In-memory BitableClient double implementing list_fields and search_records_with_meta."""

    def __init__(
        self,
        *,
        fields_by_table: dict[str, list[dict[str, Any]]],
        records_by_table: dict[str, list[dict[str, Any]]],
    ) -> None:
        self.fields_by_table = fields_by_table
        self.records_by_table = records_by_table
        self.search_calls: list[tuple[str, dict[str, Any] | None]] = []

    def list_fields(self, app_token: str, table_id: str) -> list[dict[str, Any]]:
        del app_token
        return [dict(f) for f in self.fields_by_table[table_id]]

    def search_records_with_meta(
        self,
        app_token: str,
        table_id: str,
        *,
        filter_expr: dict[str, Any] | None = None,
        max_pages: int | None = None,
        max_records: int | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        del app_token, max_pages, max_records
        self.search_calls.append((table_id, filter_expr))
        all_recs = [dict(r) for r in self.records_by_table[table_id]]
        if not filter_expr:
            return all_recs, 1
        conditions = filter_expr.get("conditions") or []
        conjunction = filter_expr.get("conjunction", "and")

        def matches_cond(rec: dict[str, Any], cond: dict[str, Any]) -> bool:
            fname = cond.get("field_name")
            op = cond.get("operator")
            vals = cond.get("value") or []
            raw_val = (rec.get("fields") or {}).get(fname)
            if op == "isEmpty":
                return raw_val is None or raw_val == ""
            if op == "is":
                return str(raw_val) in {str(v) for v in vals}
            if op in ("isGreater", "isLess"):
                if raw_val is None or raw_val == "":
                    return False
                if len(vals) >= 2 and vals[0] == "ExactDate":
                    target_ms = int(vals[1])
                    val_ms = int(raw_val)
                    return val_ms > target_ms if op == "isGreater" else val_ms < target_ms
            return True

        filtered: list[dict[str, Any]] = []
        for rec in all_recs:
            if not conditions:
                filtered.append(rec)
            elif conjunction == "or":
                if any(matches_cond(rec, c) for c in conditions):
                    filtered.append(rec)
            else:
                if all(matches_cond(rec, c) for c in conditions):
                    filtered.append(rec)
        return filtered, 1


class _LedgerReconciliationGate:
    gate_name = "ledger_reconciliation"
    stage = "post_transform"
    severity = "blocking"

    def __init__(self, fail_switch: dict[str, bool]) -> None:
        self._fail_switch = fail_switch

    def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
        if self._fail_switch.get("fail", False):
            return GateOutcome(
                gate_name=self.gate_name,
                passed=False,
                detail="forced reconciliation failure",
                stage=self.stage,
                severity=self.severity,
            )
        active = ctx.lake_ctx.dwd_result.active_rows if ctx.lake_ctx.dwd_result else []
        ads_rows = (
            ctx.lake_ctx.ads_result.artifacts.get("ads/dept_monthly", [])
            if ctx.lake_ctx.ads_result
            else []
        )
        dwd_sum = round(sum(float(r.get("amount") or 0.0) for r in active), 6)
        ads_sum = round(sum(float(r.get("actual_amount") or 0.0) for r in ads_rows), 6)
        passed = abs(dwd_sum - ads_sum) < 1e-6
        return GateOutcome(
            gate_name=self.gate_name,
            passed=passed,
            detail=f"dwd_sum={dwd_sum}, ads_sum={ads_sum}",
            metrics={"dwd_sum": dwd_sum, "ads_sum": ads_sum},
            stage=self.stage,
            severity=self.severity,
        )


class _IncrementalDemoPack:
    domain_id = "ledger-demo"
    lake_artifacts = ("dwd/active_rows", "ads/dept_monthly")
    prewarm_slices = ("dept_monthly",)

    def __init__(self, schema_path: Path, *, fail_reconcile: bool = False) -> None:
        self.bitable_schema = BitableSchemaSpec(schema_path=str(schema_path))
        self.fail_switch = {"fail": fail_reconcile}

    def get_incremental_table_specs(self) -> Sequence[TableSyncSpec]:
        return (
            TableSyncSpec(
                table_slug="transactions",
                strategy="INCREMENTAL_DATE_WINDOW",
                cursor_canonical_column="tx_date",
                partition_canonical_column="tx_date",
                overlap_days=3,
                include_empty_cursor=True,
                partition_by_month=True,
                refresh_months_lookback=2,
            ),
            TableSyncSpec(
                table_slug="monthly_targets",
                strategy="MONTHLY_FULL_REFRESH",
                cursor_canonical_column="biz_month",
                partition_canonical_column="biz_month",
                overlap_days=3,
                include_empty_cursor=False,
                partition_by_month=True,
                refresh_months_lookback=1,
            ),
            TableSyncSpec(
                table_slug="departments",
                strategy="FULL",
                partition_by_month=False,
            ),
        )

    def get_binding_registry(
        self,
        bindings_path: Path | str | None = None,
        app_token: str | None = None,
    ) -> tuple[FieldBindingRegistry, dict[str, str]]:
        del bindings_path
        tok = app_token or "app_demo_001"
        bindings = [
            FieldBinding(
                app_token=tok,
                table_id="tbl_tx_001",
                table_slug="transactions",
                field_id="fld_tx_sid",
                field_name="SourceID",
                field_type=1,
                etl_contract="CRITICAL",
                canonical_column="source_key",
            ),
            FieldBinding(
                app_token=tok,
                table_id="tbl_tx_001",
                table_slug="transactions",
                field_id="fld_tx_date",
                field_name="TxDate",
                field_type=5,
                etl_contract="CRITICAL",
                canonical_column="tx_date",
            ),
            FieldBinding(
                app_token=tok,
                table_id="tbl_tx_001",
                table_slug="transactions",
                field_id="fld_tx_dept",
                field_name="DeptCode",
                field_type=1,
                etl_contract="CRITICAL",
                canonical_column="dept_code",
            ),
            FieldBinding(
                app_token=tok,
                table_id="tbl_tx_001",
                table_slug="transactions",
                field_id="fld_tx_amt",
                field_name="Amount",
                field_type=2,
                etl_contract="CRITICAL",
                canonical_column="amount",
            ),
            FieldBinding(
                app_token=tok,
                table_id="tbl_tgt_002",
                table_slug="monthly_targets",
                field_id="fld_tgt_sid",
                field_name="SourceID",
                field_type=1,
                etl_contract="CRITICAL",
                canonical_column="source_key",
            ),
            FieldBinding(
                app_token=tok,
                table_id="tbl_tgt_002",
                table_slug="monthly_targets",
                field_id="fld_tgt_month",
                field_name="BizMonth",
                field_type=1,
                etl_contract="CRITICAL",
                canonical_column="biz_month",
            ),
            FieldBinding(
                app_token=tok,
                table_id="tbl_tgt_002",
                table_slug="monthly_targets",
                field_id="fld_tgt_dept",
                field_name="DeptCode",
                field_type=1,
                etl_contract="CRITICAL",
                canonical_column="dept_code",
            ),
            FieldBinding(
                app_token=tok,
                table_id="tbl_tgt_002",
                table_slug="monthly_targets",
                field_id="fld_tgt_amt",
                field_name="TargetAmount",
                field_type=2,
                etl_contract="CRITICAL",
                canonical_column="target_amount",
            ),
            FieldBinding(
                app_token=tok,
                table_id="tbl_dept_003",
                table_slug="departments",
                field_id="fld_dept_sid",
                field_name="SourceID",
                field_type=1,
                etl_contract="CRITICAL",
                canonical_column="source_key",
            ),
            FieldBinding(
                app_token=tok,
                table_id="tbl_dept_003",
                table_slug="departments",
                field_id="fld_dept_code",
                field_name="DeptCode",
                field_type=1,
                etl_contract="CRITICAL",
                canonical_column="dept_code",
            ),
            FieldBinding(
                app_token=tok,
                table_id="tbl_dept_003",
                table_slug="departments",
                field_id="fld_dept_name",
                field_name="DeptName",
                field_type=1,
                etl_contract="CRITICAL",
                canonical_column="dept_name",
            ),
        ]
        registry = FieldBindingRegistry(bindings)
        return registry, {
            "transactions": "tbl_tx_001",
            "monthly_targets": "tbl_tgt_002",
            "departments": "tbl_dept_003",
        }

    def get_quality_gates(self) -> Sequence[QualityGate]:
        return (_LedgerReconciliationGate(self.fail_switch),)

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        dept_map = {
            str(r["canonical_fields"]["dept_code"]): str(r["canonical_fields"]["dept_name"])
            for r in ctx.source_tables.get("departments", [])
            if isinstance(r.get("canonical_fields"), dict)
        }
        active_rows: list[dict[str, Any]] = []
        for rec in ctx.source_tables.get("transactions", []):
            cf = rec.get("canonical_fields") or {}
            tx_date = cf.get("tx_date")
            biz_month = str(tx_date)[:7] if isinstance(tx_date, str) and len(tx_date) >= 7 else None
            dept_code = str(cf.get("dept_code") or "")
            active_rows.append(
                {
                    "source_key": str(cf.get("source_key") or rec.get("source_id") or ""),
                    "tx_date": tx_date,
                    "biz_month": biz_month,
                    "dept_code": dept_code,
                    "dept_name": dept_map.get(dept_code, dept_code),
                    "amount": round(float(cf.get("amount") or 0.0), 4),
                }
            )
        active_rows.sort(key=lambda r: (str(r["biz_month"] or ""), str(r["source_key"])))
        return DwdResult(active_rows=active_rows, excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        dwd_rows = ctx.dwd_result.active_rows if ctx.dwd_result else []
        actual_by_key: dict[tuple[str, str], float] = {}
        for r in dwd_rows:
            month = str(r.get("biz_month") or "__null__")
            dept = str(r.get("dept_code") or "")
            actual_by_key[(month, dept)] = round(
                actual_by_key.get((month, dept), 0.0) + float(r.get("amount") or 0.0),
                4,
            )

        target_by_key: dict[tuple[str, str], float] = {}
        for rec in ctx.source_tables.get("monthly_targets", []):
            cf = rec.get("canonical_fields") or {}
            month = str(cf.get("biz_month") or "__null__")
            dept = str(cf.get("dept_code") or "")
            target_by_key[(month, dept)] = round(
                target_by_key.get((month, dept), 0.0) + float(cf.get("target_amount") or 0.0),
                4,
            )

        all_keys = sorted(set(actual_by_key.keys()) | set(target_by_key.keys()))
        cube_rows = [
            {
                "biz_month": month,
                "dept_code": dept,
                "actual_amount": actual_by_key.get((month, dept), 0.0),
                "target_amount": target_by_key.get((month, dept), 0.0),
            }
            for month, dept in all_keys
        ]
        return AdsResult(artifacts={"ads/dept_monthly": cube_rows})

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> Sequence[ReportPayload]:
        dwd_count = len(ctx.dwd_result.active_rows) if ctx.dwd_result else 0
        return (
            ReportPayload(
                target_key="exec",
                title=f"Daily Summary {report_date}",
                summary={"active_rows": dwd_count},
                report_scope="executive",
                report_date=report_date,
                data_cutoff_date=report_date,
                is_synthetic=ctx.is_synthetic,
            ),
        )


def _write_demo_schema(root: Path) -> Path:
    schema_path = root / "bitable-schema.json"
    schema_path.write_text(
        json.dumps(
            {
                "bases": [
                    {
                        "base_id": "app_demo_001",
                        "tables": [
                            {"table_slug": "transactions", "table_id": "tbl_tx_001"},
                            {"table_slug": "monthly_targets", "table_id": "tbl_tgt_002"},
                            {"table_slug": "departments", "table_id": "tbl_dept_003"},
                        ],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    return schema_path


def _demo_live_fields() -> dict[str, list[dict[str, Any]]]:
    return {
        "tbl_tx_001": [
            {"field_id": "fld_tx_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_tx_date", "field_name": "TxDate", "type": 5},
            {"field_id": "fld_tx_dept", "field_name": "DeptCode", "type": 1},
            {"field_id": "fld_tx_amt", "field_name": "Amount", "type": 2},
        ],
        "tbl_tgt_002": [
            {"field_id": "fld_tgt_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_tgt_month", "field_name": "BizMonth", "type": 1},
            {"field_id": "fld_tgt_dept", "field_name": "DeptCode", "type": 1},
            {"field_id": "fld_tgt_amt", "field_name": "TargetAmount", "type": 2},
        ],
        "tbl_dept_003": [
            {"field_id": "fld_dept_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_dept_code", "field_name": "DeptCode", "type": 1},
            {"field_id": "fld_dept_name", "field_name": "DeptName", "type": 1},
        ],
    }


def _make_tx(
    source_id: str,
    tx_date: str | None,
    dept_code: str,
    amount: float,
    *,
    mtime: int,
) -> dict[str, Any]:
    return {
        "record_id": f"rec_{source_id}",
        "last_modified_time": mtime,
        "fields": {
            "SourceID": source_id,
            "TxDate": _date_to_epoch_ms(tx_date) if tx_date is not None else None,
            "DeptCode": dept_code,
            "Amount": amount,
        },
    }


def _make_target(
    source_id: str,
    biz_month: str,
    dept_code: str,
    target_amount: float,
    *,
    mtime: int,
) -> dict[str, Any]:
    return {
        "record_id": f"rec_{source_id}",
        "last_modified_time": mtime,
        "fields": {
            "SourceID": source_id,
            "BizMonth": biz_month,
            "DeptCode": dept_code,
            "TargetAmount": target_amount,
        },
    }


def _make_dept(source_id: str, dept_code: str, dept_name: str, *, mtime: int = 100) -> dict[str, Any]:
    return {
        "record_id": f"rec_{source_id}",
        "last_modified_time": mtime,
        "fields": {
            "SourceID": source_id,
            "DeptCode": dept_code,
            "DeptName": dept_name,
        },
    }


def _write_local_json_sources(
    source_dir: Path,
    *,
    transactions: list[dict[str, Any]],
    monthly_targets: list[dict[str, Any]],
    departments: list[dict[str, Any]],
) -> None:
    source_dir.mkdir(parents=True, exist_ok=True)
    for slug, recs in (
        ("transactions", transactions),
        ("monthly_targets", monthly_targets),
        ("departments", departments),
    ):
        (source_dir / f"{slug}.json").write_text(
            json.dumps({"table_slug": slug, "records": recs}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )


def _snapshot_storage(storage: InMemoryObjectStorageAdapter) -> dict[str, bytes]:
    return {
        item.key: storage.get_object(item.key)
        for item in storage.list_objects(max_keys=10_000)
    }


class TestIncrementalProtocolsAndOptions(unittest.TestCase):
    def test_spi_validator_supports_optional_incremental_domain_pack(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            schema_path = _write_demo_schema(Path(tmp))
            pack = _IncrementalDemoPack(schema_path)
            self.assertIsInstance(pack, IncrementalDomainPack)
            res = validate_etl_domain_pack(pack)
            self.assertTrue(res.ok, res.to_dict())

            class _BadDuplicatePack(_IncrementalDemoPack):
                def get_incremental_table_specs(self) -> Sequence[TableSyncSpec]:
                    return (
                        TableSyncSpec(table_slug="transactions", strategy="FULL"),
                        TableSyncSpec(table_slug="transactions", strategy="FULL"),
                    )

            bad_res = validate_etl_domain_pack(_BadDuplicatePack(schema_path))
            self.assertFalse(bad_res.ok)
            self.assertIn("ETL_DUPLICATE_INCREMENTAL_TABLE_SLUG", {i.code for i in bad_res.issues})

            class _EmptyPack(_IncrementalDemoPack):
                def get_incremental_table_specs(self) -> Sequence[TableSyncSpec]:
                    return ()

            empty_res = validate_etl_domain_pack(_EmptyPack(schema_path))
            self.assertFalse(empty_res.ok)
            self.assertIn("ETL_EMPTY_INCREMENTAL_SPECS", {i.code for i in empty_res.issues})

            class _WrongTypePack(_IncrementalDemoPack):
                def get_incremental_table_specs(self) -> Sequence[Any]:
                    return ("transactions",)

            wrong_res = validate_etl_domain_pack(_WrongTypePack(schema_path))
            self.assertFalse(wrong_res.ok)
            self.assertIn("ETL_INVALID_INCREMENTAL_SPEC", {i.code for i in wrong_res.issues})

    def test_sync_options_validation_and_partial_backfill_rejection(self) -> None:
        with self.assertRaises(ValueError):
            IncrementalSyncOptions(sync_mode="invalid")  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            IncrementalSyncOptions(window_start="2026-13-01")
        with self.assertRaises(ValueError):
            IncrementalSyncOptions(window_start="2026-11-10", window_end="2026-11-01")
        with self.assertRaises(ValueError):
            IncrementalSyncOptions(overlap_days=-1)
        with self.assertRaises(ValueError):
            IncrementalSyncOptions(overlap_days=True)  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            IncrementalSyncOptions(max_window_days=0)
        with self.assertRaises(ValueError):
            IncrementalSyncOptions(max_records_per_window=0)

        with self.assertRaises(ValueError):
            resolve_sync_plan(
                [TableSyncSpec(table_slug="transactions", strategy="FULL")],
                checkpoint=None,
                sync_options=IncrementalSyncOptions(sync_mode="backfill", window_start="2026-10-01"),
                source_mode="local-synthetic",
                report_date="2026-12-10",
                is_synthetic=True,
            )


class TestIncrementalLakehouseEndToEnd(unittest.TestCase):
    def _setup_adapter(
        self,
        pack: _IncrementalDemoPack,
        *,
        transactions: list[dict[str, Any]],
        monthly_targets: list[dict[str, Any]],
        departments: list[dict[str, Any]],
        is_synthetic: bool = False,
        source_kind: str = "feishu-bitable",
    ) -> tuple[_FakeBitableClient, FeishuBitableSourceAdapter]:
        registry, slug_to_id = pack.get_binding_registry()
        client = _FakeBitableClient(
            fields_by_table=_demo_live_fields(),
            records_by_table={
                "tbl_tx_001": transactions,
                "tbl_tgt_002": monthly_targets,
                "tbl_dept_003": departments,
            },
        )
        adapter = FeishuBitableSourceAdapter(
            client,  # type: ignore[arg-type]
            "app_demo_001",
            registry,
            slug_to_id,
            is_synthetic=is_synthetic,
            source_kind=source_kind,
        )
        return client, adapter

    def test_cold_start_incremental_equivalence_and_idempotency(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_demo_schema(root)
            pack = _IncrementalDemoPack(schema_path)
            storage = InMemoryObjectStorageAdapter()
            runner = PipelineRunner(pack)

            depts = [_make_dept("D1", "D1", "Alpha"), _make_dept("D2", "D2", "Beta")]
            t0_tx = [
                _make_tx("TX1", "2026-10-15", "D1", 100.0, mtime=100),
                _make_tx("TX2", "2026-10-30", "D2", 200.0, mtime=100),
                _make_tx("TX3", "2026-11-05", "D1", 50.0, mtime=100),
            ]
            t0_tgt = [
                _make_target("TG10_D1", "2026-10", "D1", 120.0, mtime=100),
                _make_target("TG10_D2", "2026-10", "D2", 180.0, mtime=100),
                _make_target("TG11_D1", "2026-11", "D1", 90.0, mtime=100),
            ]
            _, adapter_t0 = self._setup_adapter(
                pack, transactions=t0_tx, monthly_targets=t0_tgt, departments=depts
            )

            r1 = runner.run_local(
                lake_root=root / "lake",
                data_version="v1",
                report_date="2026-11-10",
                source_mode="feishu-bitable",
                source_adapter=adapter_t0,
                storage=storage,
                sync_mode="auto",
            )
            self.assertTrue(r1.gates_passed)
            self.assertIsNotNone(r1.incremental_summary)
            assert r1.incremental_summary is not None
            self.assertEqual(r1.incremental_summary.effective_sync_mode, "full_cold_start")
            self.assertEqual(r1.incremental_summary.scope, "real")
            self.assertTrue(r1.incremental_summary.checkpoint_updated)
            self.assertEqual(r1.incremental_summary.watermarks["transactions"], "2026-11-10")
            self.assertIsNotNone(r1.partitions_manifest)
            self.assertEqual(
                read_monthly_partitions(storage, "ledger-demo", "v1", "dwd/active_rows", months=["2026-10"]),
                [
                    {
                        "source_key": "TX1",
                        "tx_date": "2026-10-15",
                        "biz_month": "2026-10",
                        "dept_code": "D1",
                        "dept_name": "Alpha",
                        "amount": 100.0,
                    },
                    {
                        "source_key": "TX2",
                        "tx_date": "2026-10-30",
                        "biz_month": "2026-10",
                        "dept_code": "D2",
                        "dept_name": "Beta",
                        "amount": 200.0,
                    },
                ],
            )

            t1_tx = [
                _make_tx("TX1", "2026-10-15", "D1", 100.0, mtime=100),
                _make_tx("TX2", "2026-10-30", "D2", 200.0, mtime=100),
                _make_tx("TX3", "2026-11-12", "D1", 75.0, mtime=200),
                _make_tx("TX4", "2026-11-18", "D2", 300.0, mtime=200),
            ]
            t1_tgt = [
                _make_target("TG10_D1", "2026-10", "D1", 120.0, mtime=100),
                _make_target("TG10_D2", "2026-10", "D2", 180.0, mtime=100),
                _make_target("TG11_D1", "2026-11", "D1", 150.0, mtime=200),
            ]
            _, adapter_t1 = self._setup_adapter(
                pack, transactions=t1_tx, monthly_targets=t1_tgt, departments=depts
            )

            r2 = runner.run_local(
                lake_root=root / "lake",
                data_version="v2",
                report_date="2026-11-20",
                source_mode="feishu-bitable",
                source_adapter=adapter_t1,
                storage=storage,
                sync_mode="auto",
            )
            self.assertTrue(r2.gates_passed)
            assert r2.incremental_summary is not None
            self.assertEqual(r2.incremental_summary.effective_sync_mode, "incremental")
            self.assertEqual(r2.incremental_summary.dirty_months, ("2026-11",))
            self.assertEqual(r2.incremental_summary.delta_row_counts["transactions"], 2)
            self.assertEqual(r2.incremental_summary.merged_row_counts["transactions"], 4)

            assert r2.partitions_manifest is not None
            items_by_key = {
                (it["artifact"], it["month"]): it
                for it in r2.partitions_manifest["items"]
            }
            self.assertEqual(items_by_key[("dwd/active_rows", "2026-10")]["carriedForwardFromVersion"], "v1")
            self.assertIsNone(items_by_key[("dwd/active_rows", "2026-11")]["carriedForwardFromVersion"])
            self.assertEqual(items_by_key[("ads/dept_monthly", "2026-10")]["carriedForwardFromVersion"], "v1")
            self.assertIsNone(items_by_key[("ads/dept_monthly", "2026-11")]["carriedForwardFromVersion"])

            full_storage = InMemoryObjectStorageAdapter()
            r_full = runner.run_local(
                lake_root=root / "lake_full",
                data_version="v_full",
                report_date="2026-11-20",
                source_mode="feishu-bitable",
                source_adapter=adapter_t1,
                storage=full_storage,
                sync_mode="full",
            )
            self.assertEqual(
                read_monthly_partitions(storage, "ledger-demo", "v2", "dwd/active_rows"),
                read_monthly_partitions(full_storage, "ledger-demo", "v_full", "dwd/active_rows"),
            )
            self.assertEqual(
                read_monthly_partitions(storage, "ledger-demo", "v2", "ads/dept_monthly"),
                read_monthly_partitions(full_storage, "ledger-demo", "v_full", "ads/dept_monthly"),
            )
            self.assertEqual(
                json.loads(storage.get_object("ledger-demo/lake/v=v2/dwd/active_rows.json").decode("utf-8")),
                json.loads(full_storage.get_object("ledger-demo/lake/v=v_full/dwd/active_rows.json").decode("utf-8")),
            )
            self.assertEqual(r2.active_rows, r_full.active_rows)

            r3 = runner.run_local(
                lake_root=root / "lake",
                data_version="v3",
                report_date="2026-11-20",
                source_mode="feishu-bitable",
                source_adapter=adapter_t1,
                storage=storage,
                sync_mode="incremental",
            )
            assert r3.incremental_summary is not None
            self.assertEqual(r3.incremental_summary.dirty_months, ())
            self.assertEqual(r3.incremental_summary.rebuilt_partitions, 0)
            self.assertGreater(r3.incremental_summary.carried_forward_partitions, 0)
            self.assertEqual(
                read_monthly_partitions(storage, "ledger-demo", "v3", "dwd/active_rows"),
                read_monthly_partitions(storage, "ledger-demo", "v2", "dwd/active_rows"),
            )

    def test_cross_month_move_eviction_and_followup_monthly_refresh(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_demo_schema(root)
            pack = _IncrementalDemoPack(schema_path)
            storage = InMemoryObjectStorageAdapter()
            runner = PipelineRunner(pack)

            depts = [_make_dept("D1", "D1", "Alpha")]
            t0_tx = [
                _make_tx("TX1", "2026-10-31", "D1", 100.0, mtime=100),
                _make_tx("TX2", "2026-12-05", "D1", 50.0, mtime=100),
            ]
            t0_tgt = [
                _make_target("TG10", "2026-10", "D1", 100.0, mtime=100),
                _make_target("TG11", "2026-11", "D1", 0.0, mtime=100),
                _make_target("TG12", "2026-12", "D1", 50.0, mtime=100),
            ]
            _, adapter_t0 = self._setup_adapter(
                pack, transactions=t0_tx, monthly_targets=t0_tgt, departments=depts
            )
            runner.run_local(
                lake_root=root / "lake",
                data_version="v1",
                report_date="2026-12-10",
                source_mode="feishu-bitable",
                source_adapter=adapter_t0,
                storage=storage,
                sync_mode="incremental",
            )

            t1_tx = [
                _make_tx("TX1", "2026-11-02", "D1", 100.0, mtime=200),
                _make_tx("TX2", "2026-12-05", "D1", 50.0, mtime=100),
            ]
            t1_tgt = [
                _make_target("TG10", "2026-10", "D1", 0.0, mtime=200),
                _make_target("TG11", "2026-11", "D1", 100.0, mtime=200),
                _make_target("TG12", "2026-12", "D1", 50.0, mtime=100),
            ]
            _, adapter_t1 = self._setup_adapter(
                pack, transactions=t1_tx, monthly_targets=t1_tgt, departments=depts
            )
            r2 = runner.run_local(
                lake_root=root / "lake",
                data_version="v2",
                report_date="2026-12-10",
                window_start="2026-11-01",
                window_end="2026-12-10",
                source_mode="feishu-bitable",
                source_adapter=adapter_t1,
                storage=storage,
                sync_mode="incremental",
            )
            self.assertTrue(r2.gates_passed)
            assert r2.incremental_summary is not None
            self.assertIn("2026-10", r2.incremental_summary.dirty_months)
            self.assertIn("2026-11", r2.incremental_summary.dirty_months)
            self.assertIn("2026-10", r2.incremental_summary.windows["monthly_targets"]["months"])
            self.assertIn("2026-11", r2.incremental_summary.windows["monthly_targets"]["months"])

            self.assertEqual(
                read_monthly_partitions(storage, "ledger-demo", "v2", "dwd/active_rows", months=["2026-10"]),
                [],
            )
            nov_rows = read_monthly_partitions(
                storage, "ledger-demo", "v2", "dwd/active_rows", months=["2026-11"]
            )
            self.assertEqual(len(nov_rows), 1)
            self.assertEqual(nov_rows[0]["source_key"], "TX1")

            ads_rows = read_monthly_partitions(storage, "ledger-demo", "v2", "ads/dept_monthly")
            self.assertEqual(
                ads_rows,
                [
                    {"biz_month": "2026-10", "dept_code": "D1", "actual_amount": 0.0, "target_amount": 0.0},
                    {"biz_month": "2026-11", "dept_code": "D1", "actual_amount": 100.0, "target_amount": 100.0},
                    {"biz_month": "2026-12", "dept_code": "D1", "actual_amount": 50.0, "target_amount": 50.0},
                ],
            )

    def test_stale_mtime_rejection_and_monthly_delete_removal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_demo_schema(root)
            pack = _IncrementalDemoPack(schema_path)
            storage = InMemoryObjectStorageAdapter()
            runner = PipelineRunner(pack)

            depts = [_make_dept("D1", "D1", "Alpha")]
            t0_tx = [_make_tx("TX1", "2026-11-10", "D1", 500.0, mtime=500)]
            t0_tgt = [
                _make_target("TG10_A", "2026-10", "D1", 100.0, mtime=100),
                _make_target("TG11_A", "2026-11", "D1", 250.0, mtime=100),
                _make_target("TG11_DEL", "2026-11", "D1", 999.0, mtime=100),
            ]
            _, adapter_t0 = self._setup_adapter(
                pack, transactions=t0_tx, monthly_targets=t0_tgt, departments=depts
            )
            runner.run_local(
                lake_root=root / "lake",
                data_version="v1",
                report_date="2026-11-15",
                source_mode="feishu-bitable",
                source_adapter=adapter_t0,
                storage=storage,
                sync_mode="incremental",
            )

            t1_tx = [_make_tx("TX1", "2026-10-31", "D1", 1.0, mtime=400)]
            t1_tgt = [
                _make_target("TG10_A", "2026-10", "D1", 100.0, mtime=100),
                _make_target("TG11_A", "2026-11", "D1", 250.0, mtime=200),
            ]
            _, adapter_t1 = self._setup_adapter(
                pack, transactions=t1_tx, monthly_targets=t1_tgt, departments=depts
            )
            r2 = runner.run_local(
                lake_root=root / "lake",
                data_version="v2",
                report_date="2026-11-15",
                window_start="2026-10-25",
                window_end="2026-11-15",
                source_mode="feishu-bitable",
                source_adapter=adapter_t1,
                storage=storage,
                sync_mode="incremental",
            )
            self.assertTrue(r2.gates_passed)
            dwd_rows = read_monthly_partitions(storage, "ledger-demo", "v2", "dwd/active_rows")
            self.assertEqual(len(dwd_rows), 1)
            self.assertEqual(dwd_rows[0]["biz_month"], "2026-11")
            self.assertEqual(dwd_rows[0]["amount"], 500.0)

            ads_rows = read_monthly_partitions(storage, "ledger-demo", "v2", "ads/dept_monthly")
            self.assertEqual(
                ads_rows,
                [
                    {"biz_month": "2026-10", "dept_code": "D1", "actual_amount": 0.0, "target_amount": 100.0},
                    {"biz_month": "2026-11", "dept_code": "D1", "actual_amount": 500.0, "target_amount": 250.0},
                ],
            )

    def test_empty_delta_passes_gate1_and_gate3_on_merged_counts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_demo_schema(root)
            pack = _IncrementalDemoPack(schema_path)
            storage = InMemoryObjectStorageAdapter()
            runner = PipelineRunner(
                pack,
                drift_config=Gate3DriftConfig(max_drop_ratio=0.1, min_baseline_rows=1),
            )

            depts = [_make_dept("D1", "D1", "Alpha")]
            t0_tx = [
                _make_tx("TX1", "2026-10-10", "D1", 100.0, mtime=100),
                _make_tx("TX2", "2026-10-20", "D1", 200.0, mtime=100),
            ]
            t0_tgt = [_make_target("TG10", "2026-10", "D1", 300.0, mtime=100)]
            _, adapter = self._setup_adapter(
                pack, transactions=t0_tx, monthly_targets=t0_tgt, departments=depts
            )

            r1 = runner.run_local(
                lake_root=root / "lake",
                data_version="v1",
                report_date="2026-11-01",
                source_mode="feishu-bitable",
                source_adapter=adapter,
                storage=storage,
                sync_mode="incremental",
            )
            self.assertTrue(r1.gates_passed)

            r2 = runner.run_local(
                lake_root=root / "lake",
                data_version="v2",
                report_date="2026-12-20",
                window_start="2026-12-01",
                window_end="2026-12-20",
                source_mode="feishu-bitable",
                source_adapter=adapter,
                storage=storage,
                sync_mode="incremental",
            )
            self.assertTrue(r2.gates_passed, r2.gates)
            assert r2.incremental_summary is not None
            self.assertEqual(r2.incremental_summary.delta_row_counts["transactions"], 0)
            self.assertEqual(r2.incremental_summary.merged_row_counts["transactions"], 2)
            self.assertEqual(r2.active_rows, 2)

    def test_dry_run_and_all_failure_modes_zero_state_mutation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_demo_schema(root)
            pack = _IncrementalDemoPack(schema_path)
            storage = InMemoryObjectStorageAdapter()
            runner = PipelineRunner(
                pack,
                drift_config=Gate3DriftConfig(max_drop_ratio=0.1, min_baseline_rows=1),
            )

            depts = [_make_dept("D1", "D1", "Alpha")]
            t0_tx = [
                _make_tx("TX1", "2026-10-10", "D1", 100.0, mtime=100),
                _make_tx("TX2", "2026-10-20", "D1", 200.0, mtime=100),
            ]
            t0_tgt = [_make_target("TG10", "2026-10", "D1", 300.0, mtime=100)]
            _, adapter = self._setup_adapter(
                pack, transactions=t0_tx, monthly_targets=t0_tgt, departments=depts
            )

            dry_lake = root / "dry_lake"
            r_dry_cold = runner.run_local(
                lake_root=dry_lake,
                data_version="v_dry",
                report_date="2026-11-01",
                dry_run=True,
                source_mode="feishu-bitable",
                source_adapter=adapter,
                sync_mode="incremental",
            )
            self.assertTrue(r_dry_cold.gates_passed)
            self.assertFalse(dry_lake.exists())
            assert r_dry_cold.incremental_summary is not None
            self.assertFalse(r_dry_cold.incremental_summary.checkpoint_updated)

            audit_store = FileControlPlanePointerStore(root / "audit_store")
            r1 = runner.run_local(
                lake_root=root / "lake",
                data_version="v1",
                report_date="2026-11-01",
                source_mode="feishu-bitable",
                source_adapter=adapter,
                storage=storage,
                audit_store=audit_store,
                sync_mode="incremental",
            )
            self.assertTrue(r1.gates_passed)
            baseline_snap = _snapshot_storage(storage)

            t1_tx = [*t0_tx, _make_tx("TX3", "2026-11-05", "D1", 300.0, mtime=200)]
            _, adapter_t1 = self._setup_adapter(
                pack, transactions=t1_tx, monthly_targets=t0_tgt, departments=depts
            )
            r_dry_inc = runner.run_local(
                lake_root=root / "lake",
                data_version="v2_dry",
                report_date="2026-11-10",
                dry_run=True,
                source_mode="feishu-bitable",
                source_adapter=adapter_t1,
                storage=storage,
                sync_mode="incremental",
            )
            self.assertTrue(r_dry_inc.gates_passed)
            self.assertEqual(_snapshot_storage(storage), baseline_snap)

            bad_fields = _demo_live_fields()
            bad_fields["tbl_tx_001"] = [
                f for f in bad_fields["tbl_tx_001"] if f["field_id"] != "fld_tx_amt"
            ]
            bad_client = _FakeBitableClient(
                fields_by_table=bad_fields,
                records_by_table={
                    "tbl_tx_001": t1_tx,
                    "tbl_tgt_002": t0_tgt,
                    "tbl_dept_003": depts,
                },
            )
            registry, slug_to_id = pack.get_binding_registry()
            bad_adapter = FeishuBitableSourceAdapter(
                bad_client,  # type: ignore[arg-type]
                "app_demo_001",
                registry,
                slug_to_id,
                is_synthetic=False,
            )
            r_g2 = runner.run_local(
                lake_root=root / "lake",
                data_version="v2_g2",
                report_date="2026-11-10",
                source_mode="feishu-bitable",
                source_adapter=bad_adapter,
                storage=storage,
                sync_mode="incremental",
            )
            self.assertFalse(r_g2.gates_passed)
            self.assertEqual(r_g2.blocked_stage, "pre_transform")
            self.assertEqual(_snapshot_storage(storage), baseline_snap)

            _, adapter_drop = self._setup_adapter(
                pack,
                transactions=[_make_tx("TX1", "2026-10-10", "D1", 100.0, mtime=100)],
                monthly_targets=t0_tgt,
                departments=depts,
            )
            r_g3 = runner.run_local(
                lake_root=root / "lake",
                data_version="v2_g3",
                report_date="2026-11-10",
                source_mode="feishu-bitable",
                source_adapter=adapter_drop,
                storage=storage,
                audit_store=audit_store,
                sync_mode="full",
            )
            self.assertFalse(r_g3.gates_passed)
            self.assertEqual(r_g3.blocked_stage, "pre_transform")
            self.assertEqual(_snapshot_storage(storage), baseline_snap)

            pack.fail_switch["fail"] = True
            r_g5 = runner.run_local(
                lake_root=root / "lake",
                data_version="v2_g5",
                report_date="2026-11-10",
                source_mode="feishu-bitable",
                source_adapter=adapter_t1,
                storage=storage,
                sync_mode="incremental",
            )
            self.assertFalse(r_g5.gates_passed)
            self.assertEqual(r_g5.blocked_stage, "post_transform")
            self.assertEqual(_snapshot_storage(storage), baseline_snap)
            pack.fail_switch["fail"] = False

            failing_storage = InMemoryObjectStorageAdapter(
                fail_on_put=lambda key, _: RuntimeError("injected put failure")
                if "v=v2_pubfail/release-manifest.json" in key
                else None
            )
            for k, v in baseline_snap.items():
                failing_storage.put_object(k, v, if_none_match=False)
            failing_baseline = _snapshot_storage(failing_storage)

            with self.assertRaises(RuntimeError):
                runner.run_local(
                    lake_root=root / "lake",
                    data_version="v2_pubfail",
                    report_date="2026-11-10",
                    source_mode="feishu-bitable",
                    source_adapter=adapter_t1,
                    storage=failing_storage,
                    sync_mode="incremental",
                )
            self.assertEqual(
                failing_storage.get_object("ledger-demo/_state/real/incremental-checkpoints.json"),
                failing_baseline["ledger-demo/_state/real/incremental-checkpoints.json"],
            )
            self.assertEqual(
                failing_storage.get_object("ledger-demo/current-pointer.json"),
                failing_baseline["ledger-demo/current-pointer.json"],
            )

    def test_synthetic_vs_real_scope_isolation_and_backfill(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_demo_schema(root)
            pack = _IncrementalDemoPack(schema_path)
            storage = InMemoryObjectStorageAdapter()
            runner = PipelineRunner(pack)

            depts = [_make_dept("D1", "D1", "Alpha")]
            synth_tx = [_make_tx("STX1", "2026-10-10", "D1", 50.0, mtime=100)]
            synth_tgt = [_make_target("STG10", "2026-10", "D1", 50.0, mtime=100)]
            source_dir = root / "sources"
            _write_local_json_sources(
                source_dir, transactions=synth_tx, monthly_targets=synth_tgt, departments=depts
            )

            r_syn = runner.run_local(
                source_dir=source_dir,
                lake_root=root / "lake",
                data_version="v1_syn",
                report_date="2026-11-01",
                source_mode="local-synthetic",
                storage=storage,
                sync_mode="incremental",
            )
            self.assertTrue(r_syn.gates_passed)
            both_after_syn = load_both_checkpoints_readonly(storage, "ledger-demo")
            self.assertIsNotNone(both_after_syn["synthetic"])
            self.assertIsNone(both_after_syn["real"])

            real_tx = [
                _make_tx("RTX1", "2026-10-15", "D1", 100.0, mtime=100),
                _make_tx("RTX2", "2026-12-01", "D1", 200.0, mtime=100),
            ]
            real_tgt = [
                _make_target("RTG10", "2026-10", "D1", 100.0, mtime=100),
                _make_target("RTG12", "2026-12", "D1", 200.0, mtime=100),
            ]
            _, real_adapter = self._setup_adapter(
                pack,
                transactions=real_tx,
                monthly_targets=real_tgt,
                departments=depts,
                is_synthetic=False,
            )
            r_real_1 = runner.run_local(
                lake_root=root / "lake",
                data_version="v2_real",
                report_date="2026-12-10",
                source_mode="feishu-bitable",
                source_adapter=real_adapter,
                storage=storage,
                sync_mode="auto",
            )
            self.assertTrue(r_real_1.gates_passed)
            assert r_real_1.incremental_summary is not None
            self.assertEqual(r_real_1.incremental_summary.effective_sync_mode, "full_cold_start")
            self.assertEqual(r_real_1.incremental_summary.carried_forward_partitions, 0)
            self.assertEqual(r_real_1.incremental_summary.watermarks["transactions"], "2026-12-10")

            both_after_real = load_both_checkpoints_readonly(storage, "ledger-demo")
            self.assertIsNotNone(both_after_real["synthetic"])
            self.assertIsNotNone(both_after_real["real"])

            real_tx_bf = [
                _make_tx("RTX1", "2026-10-15", "D1", 150.0, mtime=200),
                _make_tx("RTX3", "2026-10-20", "D1", 50.0, mtime=200),
                _make_tx("RTX2", "2026-12-01", "D1", 200.0, mtime=100),
            ]
            _, real_adapter_bf = self._setup_adapter(
                pack,
                transactions=real_tx_bf,
                monthly_targets=real_tgt,
                departments=depts,
                is_synthetic=False,
            )
            r_bf_win = runner.run_local(
                lake_root=root / "lake",
                data_version="v3_bf_win",
                report_date="2026-12-10",
                source_mode="feishu-bitable",
                source_adapter=real_adapter_bf,
                storage=storage,
                sync_mode="backfill",
                window_start="2026-10-01",
                window_end="2026-10-31",
            )
            self.assertTrue(r_bf_win.gates_passed)
            assert r_bf_win.incremental_summary is not None
            self.assertEqual(r_bf_win.incremental_summary.effective_sync_mode, "backfill_window")
            self.assertEqual(r_bf_win.incremental_summary.watermarks["transactions"], "2026-12-10")
            self.assertEqual(r_bf_win.incremental_summary.dirty_months, ("2026-10",))
            oct_rows = read_monthly_partitions(
                storage, "ledger-demo", "v3_bf_win", "dwd/active_rows", months=["2026-10"]
            )
            self.assertEqual(sum(r["amount"] for r in oct_rows), 200.0)

            real_tx_final = [_make_tx("RTX2", "2026-12-01", "D1", 200.0, mtime=100)]
            real_tgt_final = [_make_target("RTG12", "2026-12", "D1", 200.0, mtime=100)]
            _, real_adapter_full = self._setup_adapter(
                pack,
                transactions=real_tx_final,
                monthly_targets=real_tgt_final,
                departments=depts,
                is_synthetic=False,
            )
            r_bf_full = runner.run_local(
                lake_root=root / "lake",
                data_version="v4_bf_full",
                report_date="2026-12-10",
                source_mode="feishu-bitable",
                source_adapter=real_adapter_full,
                storage=storage,
                sync_mode="backfill",
            )
            self.assertTrue(r_bf_full.gates_passed)
            assert r_bf_full.incremental_summary is not None
            self.assertEqual(r_bf_full.incremental_summary.effective_sync_mode, "backfill_full")
            cp_real = IncrementalStateStore(storage).load_checkpoint("ledger-demo", is_synthetic=False)
            assert cp_real is not None
            self.assertNotIn("2026-10", cp_real.tables["transactions"].partition_row_counts)
            self.assertEqual(cp_real.tables["transactions"].partition_row_counts, {"2026-12": 1})

    def test_scheduler_run_daily_threads_incremental_options(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_demo_schema(root)
            pack = _IncrementalDemoPack(schema_path)
            storage = InMemoryObjectStorageAdapter()

            depts = [_make_dept("D1", "D1", "Alpha")]
            t0_tx = [_make_tx("TX1", "2026-11-10", "D1", 100.0, mtime=100)]
            t0_tgt = [_make_target("TG11", "2026-11", "D1", 100.0, mtime=100)]
            source_dir = root / "sources"
            _write_local_json_sources(
                source_dir, transactions=t0_tx, monthly_targets=t0_tgt, departments=depts
            )

            orchestrator = DailyBatchOrchestrator(pack, lake_root=root / "lake", storage=storage)
            res1 = orchestrator.run_daily(
                biz_date="2026-11-10",
                source_mode="local-synthetic",
                source_dir=source_dir,
                data_version="v1",
                sync_mode="incremental",
                push_reports=False,
            )
            self.assertTrue(res1.ok)
            assert res1.pipeline_report is not None
            assert res1.pipeline_report.incremental_summary is not None
            self.assertEqual(res1.pipeline_report.incremental_summary.effective_sync_mode, "full_cold_start")
            assert res1.pipeline_report.audit_record is not None
            self.assertIn("incrementalSummary", res1.pipeline_report.audit_record.gate_summary)

    def test_gapped_forward_window_preserves_watermark_and_subsequent_auto_covers_gap(self) -> None:
        """CR-MAJOR-1: A forward gapped window must never advance watermark_date over un-extracted dates."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_demo_schema(root)
            pack = _IncrementalDemoPack(schema_path)
            storage = InMemoryObjectStorageAdapter()
            runner = PipelineRunner(pack)

            depts = [_make_dept("D1", "D1", "Alpha")]
            t0_tx = [_make_tx("TX10", "2026-10-15", "D1", 100.0, mtime=100)]
            t0_tgt = [_make_target("TG10", "2026-10", "D1", 100.0, mtime=100)]
            _, adapter_t0 = self._setup_adapter(
                pack, transactions=t0_tx, monthly_targets=t0_tgt, departments=depts
            )
            r1 = runner.run_local(
                lake_root=root / "lake",
                data_version="v1",
                report_date="2026-10-31",
                source_mode="feishu-bitable",
                source_adapter=adapter_t0,
                storage=storage,
                sync_mode="auto",
            )
            self.assertTrue(r1.gates_passed)
            store = IncrementalStateStore(storage)
            cp1 = store.load_checkpoint("ledger-demo", is_synthetic=False)
            assert cp1 is not None
            self.assertEqual(cp1.tables["transactions"].watermark_date, "2026-10-31")

            full_tx = [
                _make_tx("TX10", "2026-10-15", "D1", 100.0, mtime=100),
                _make_tx("TX11", "2026-11-15", "D1", 200.0, mtime=200),
                _make_tx("TX12", "2026-12-03", "D1", 300.0, mtime=300),
            ]
            full_tgt = [
                _make_target("TG10", "2026-10", "D1", 100.0, mtime=100),
                _make_target("TG11", "2026-11", "D1", 200.0, mtime=200),
                _make_target("TG12", "2026-12", "D1", 300.0, mtime=300),
            ]
            _, adapter_full = self._setup_adapter(
                pack, transactions=full_tx, monthly_targets=full_tgt, departments=depts
            )

            r2 = runner.run_local(
                lake_root=root / "lake",
                data_version="v2-gap",
                report_date="2026-12-05",
                window_start="2026-12-01",
                window_end="2026-12-05",
                source_mode="feishu-bitable",
                source_adapter=adapter_full,
                storage=storage,
                sync_mode="backfill",
            )
            self.assertTrue(r2.gates_passed, r2.gates)
            cp2 = store.load_checkpoint("ledger-demo", is_synthetic=False)
            assert cp2 is not None
            self.assertEqual(cp2.tables["transactions"].watermark_date, "2026-10-31")
            self.assertEqual(cp2.tables["monthly_targets"].watermark_date, "2026-10-31")

            r3 = runner.run_local(
                lake_root=root / "lake",
                data_version="v3-recover",
                report_date="2026-12-06",
                source_mode="feishu-bitable",
                source_adapter=adapter_full,
                storage=storage,
                sync_mode="auto",
            )
            self.assertTrue(r3.gates_passed, r3.gates)
            dwd_v3 = read_monthly_partitions(storage, "ledger-demo", "v3-recover", "dwd/active_rows")
            self.assertEqual(sorted(r["source_key"] for r in dwd_v3), ["TX10", "TX11", "TX12"])
            cp3 = store.load_checkpoint("ledger-demo", is_synthetic=False)
            assert cp3 is not None
            self.assertEqual(cp3.tables["transactions"].watermark_date, "2026-12-06")

    def test_missing_or_truncated_baseline_source_partition_fails_closed(self) -> None:
        """CR-MAJOR-2: Missing or row-count-mismatched _state source partition must fail closed."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_demo_schema(root)
            pack = _IncrementalDemoPack(schema_path)
            storage = InMemoryObjectStorageAdapter()
            runner = PipelineRunner(pack)

            depts = [_make_dept("D1", "D1", "Alpha")]
            t0_tx = [
                _make_tx("TX10", "2026-10-15", "D1", 100.0, mtime=100),
                _make_tx("TX11", "2026-11-15", "D1", 200.0, mtime=100),
            ]
            t0_tgt = [
                _make_target("TG10", "2026-10", "D1", 100.0, mtime=100),
                _make_target("TG11", "2026-11", "D1", 200.0, mtime=100),
            ]
            _, adapter = self._setup_adapter(
                pack, transactions=t0_tx, monthly_targets=t0_tgt, departments=depts
            )
            r1 = runner.run_local(
                lake_root=root / "lake",
                data_version="v1",
                report_date="2026-11-20",
                source_mode="feishu-bitable",
                source_adapter=adapter,
                storage=storage,
                sync_mode="incremental",
            )
            self.assertTrue(r1.gates_passed)

            store = IncrementalStateStore(storage)
            cp_before = store.load_checkpoint("ledger-demo", is_synthetic=False)
            assert cp_before is not None
            oct_key = cp_before.tables["transactions"].partition_object_keys.get(
                "2026-10"
            ) or store.source_partition_key("ledger-demo", "transactions", "2026-10", is_synthetic=False)

            empty_parquet = encode_parquet_table([], schema=SOURCE_PARTITION_SCHEMA, allow_empty_schema=False)
            storage.put_object(oct_key, empty_parquet, if_none_match=False)
            with self.assertRaises(ParquetError):
                runner.run_local(
                    lake_root=root / "lake",
                    data_version="v2-trunc",
                    report_date="2026-11-21",
                    source_mode="feishu-bitable",
                    source_adapter=adapter,
                    storage=storage,
                    sync_mode="incremental",
                )
            self.assertEqual(store.load_checkpoint("ledger-demo", is_synthetic=False), cp_before)

            storage._objects.pop(oct_key, None)
            with self.assertRaises(ObjectStorageError):
                runner.run_local(
                    lake_root=root / "lake",
                    data_version="v2-missing",
                    report_date="2026-11-21",
                    source_mode="feishu-bitable",
                    source_adapter=adapter,
                    storage=storage,
                    sync_mode="incremental",
                )
            self.assertEqual(store.load_checkpoint("ledger-demo", is_synthetic=False), cp_before)

    def test_deleted_empty_cursor_draft_evicted_on_incremental_window(self) -> None:
        """CR-MINOR-3: Deleting an empty-cursor draft upstream evicts it from __null__ partition."""
        spec = TableSyncSpec(
            table_slug="items",
            strategy="INCREMENTAL_DATE_WINDOW",
            cursor_canonical_column="biz_date",
            cursor_field_name="BizDate",
            include_empty_cursor=True,
        )
        t0_records = [
            {
                "source_id": "K_DATED",
                "last_modified_time": 100,
                "fields": {"SourceID": "K_DATED", "BizDate": "2026-10-10"},
                "canonical_fields": {"source_key": "K_DATED", "biz_date": "2026-10-10"},
            },
            {
                "source_id": "K_DRAFT_KEEP",
                "last_modified_time": 100,
                "fields": {"SourceID": "K_DRAFT_KEEP", "BizDate": None},
                "canonical_fields": {"source_key": "K_DRAFT_KEEP", "biz_date": None},
            },
            {
                "source_id": "K_DRAFT_DEL",
                "last_modified_time": 100,
                "fields": {"SourceID": "K_DRAFT_DEL", "BizDate": None},
                "canonical_fields": {"source_key": "K_DRAFT_DEL", "biz_date": None},
            },
        ]
        p0 = merge_table_partitions(
            table_slug="items",
            spec=spec,
            baseline_by_month={},
            baseline_key_index={},
            incoming_records=t0_records,
            effective_mode="full_cold_start",
            window=None,
        )
        p1 = merge_table_partitions(
            table_slug="items",
            spec=spec,
            baseline_by_month=p0.merged_by_month,
            baseline_key_index=p0.next_key_index,
            incoming_records=[t0_records[1]],
            effective_mode="incremental",
            window=DateWindow(start_date="2026-11-01", end_date="2026-11-10"),
        )
        self.assertEqual(
            sorted(r["source_id"] for r in p1.merged_records),
            ["K_DATED", "K_DRAFT_KEEP"],
        )
        self.assertNotIn("K_DRAFT_DEL", p1.next_key_index)

    def test_monthly_followup_does_not_double_fetch_empty_cursor_rows(self) -> None:
        """CR-MINOR-4: Follow-up MONTHLY_FULL_REFRESH omits isEmpty so empty-cursor rows are not double-counted."""
        class _MonthlyEmptyDemoPack(_IncrementalDemoPack):
            def get_incremental_table_specs(self) -> tuple[TableSyncSpec, ...]:
                return (
                    TableSyncSpec(
                        table_slug="transactions",
                        strategy="INCREMENTAL_DATE_WINDOW",
                        cursor_canonical_column="tx_date",
                        partition_canonical_column="tx_date",
                        overlap_days=3,
                        include_empty_cursor=True,
                        partition_by_month=True,
                    ),
                    TableSyncSpec(
                        table_slug="monthly_targets",
                        strategy="MONTHLY_FULL_REFRESH",
                        cursor_canonical_column="biz_month",
                        cursor_field_name="BizMonth",
                        overlap_days=0,
                        include_empty_cursor=True,
                        partition_by_month=True,
                        refresh_months_lookback=1,
                    ),
                    TableSyncSpec(
                        table_slug="departments",
                        strategy="FULL",
                        partition_by_month=False,
                    ),
                )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_demo_schema(root)
            pack = _MonthlyEmptyDemoPack(schema_path)
            storage = InMemoryObjectStorageAdapter()
            runner = PipelineRunner(pack)

            depts = [_make_dept("D1", "D1", "Alpha")]
            t0_tx = [
                _make_tx("TX1", "2026-10-15", "D1", 100.0, mtime=100),
                _make_tx("TX2", "2026-12-02", "D1", 50.0, mtime=100),
            ]
            t0_tgt = [
                _make_target("TG10", "2026-10", "D1", 100.0, mtime=100),
                _make_target("TG12", "2026-12", "D1", 50.0, mtime=100),
                {
                    "record_id": "rec_empty",
                    "last_modified_time": 100,
                    "fields": {"SourceID": "TG_EMPTY", "BizMonth": None, "DeptCode": "D1", "TargetAmount": 0.0},
                },
            ]
            _, adapter_t0 = self._setup_adapter(
                pack, transactions=t0_tx, monthly_targets=t0_tgt, departments=depts
            )
            r1 = runner.run_local(
                lake_root=root / "lake",
                data_version="v1",
                report_date="2026-12-05",
                source_mode="feishu-bitable",
                source_adapter=adapter_t0,
                storage=storage,
                sync_mode="incremental",
            )
            self.assertTrue(r1.gates_passed)

            t1_tx = [
                _make_tx("TX1", "2026-12-04", "D1", 100.0, mtime=200),
                _make_tx("TX2", "2026-12-02", "D1", 50.0, mtime=100),
            ]
            t1_tgt = [
                _make_target("TG10", "2026-10", "D1", 0.0, mtime=200),
                _make_target("TG12", "2026-12", "D1", 150.0, mtime=200),
                t0_tgt[2],
            ]
            fake_client, adapter_t1 = self._setup_adapter(
                pack, transactions=t1_tx, monthly_targets=t1_tgt, departments=depts
            )
            r2 = runner.run_local(
                lake_root=root / "lake",
                data_version="v2",
                report_date="2026-12-06",
                source_mode="feishu-bitable",
                source_adapter=adapter_t1,
                storage=storage,
                sync_mode="incremental",
            )
            self.assertTrue(r2.gates_passed, r2.gates)
            assert r2.incremental_summary is not None
            self.assertEqual(
                r2.incremental_summary.extract_stats["monthly_targets"]["empty_cursor_records"],
                1,
            )
            empty_calls = [
                (tid, flt)
                for tid, flt in fake_client.search_calls
                if tid == "tbl_tgt_002"
                and isinstance(flt, dict)
                and any(cond.get("operator") == "isEmpty" for cond in flt.get("conditions", []))
            ]
            self.assertEqual(len(empty_calls), 1)


class TestIncrementalPropertyEquivalence(unittest.TestCase):
    def test_fixed_seed_property_equivalence_over_30_sequences(self) -> None:
        """Property test: full(final) == full(T0) -> incremental(T1) -> incremental(T2) across 30 seeds."""
        months = ("2026-09", "2026-10", "2026-11", "2026-12")
        spec = TableSyncSpec(
            table_slug="items",
            strategy="INCREMENTAL_DATE_WINDOW",
            cursor_canonical_column="tx_date",
            partition_canonical_column="tx_date",
            overlap_days=3,
        )

        for seed in range(30):
            rng = random.Random(1000 + seed)
            truth: dict[str, tuple[str, int, float]] = {}

            def make_rec(k: str, d: str, amt: float, mt: int) -> dict[str, Any]:
                return {
                    "source_id": k,
                    "record_id": f"rec_{k}",
                    "last_modified_time": mt,
                    "canonical_fields": {"source_key": k, "tx_date": d, "amount": amt},
                    "fields": {"SourceID": k, "TxDate": d, "Amount": amt},
                }

            t0_records: list[dict[str, Any]] = []
            for idx in range(rng.randint(8, 16)):
                key = f"K{idx:03d}"
                m = rng.choice(months[:3])
                day = rng.randint(1, 28)
                d = f"{m}-{day:02d}"
                amt = round(rng.uniform(10.0, 500.0), 2)
                mt = rng.randint(100, 200)
                truth[key] = (d, mt, amt)
                t0_records.append(make_rec(key, d, amt, mt))

            store = IncrementalStateStore(InMemoryObjectStorageAdapter())
            p0 = merge_table_partitions(
                table_slug="items",
                spec=spec,
                baseline_by_month={},
                baseline_key_index={},
                incoming_records=t0_records,
                effective_mode="full_cold_start",
                window=None,
            )

            current_plan = p0
            for step in range(2):
                step_window = DateWindow(start_date="2026-10-01", end_date="2026-12-31")
                batch: list[dict[str, Any]] = []
                existing_keys = list(truth.keys())
                rng.shuffle(existing_keys)
                stale_candidates: list[dict[str, Any]] = []
                for key in existing_keys[: max(1, len(existing_keys) // 2)]:
                    old_d, old_mt, old_amt = truth[key]
                    op = rng.choice(("same", "newer_move", "stale_move", "hard_delete"))
                    if op == "same":
                        pass
                    elif op == "newer_move":
                        new_m = rng.choice(months)
                        new_d = f"{new_m}-{rng.randint(1, 28):02d}"
                        new_mt = old_mt + rng.randint(10, 100)
                        new_amt = round(rng.uniform(10.0, 500.0), 2)
                        if new_d >= step_window.start_date:
                            truth[key] = (new_d, new_mt, new_amt)
                        elif old_d >= step_window.start_date:
                            # Back-dated move out of active window: evicted from active window partitions.
                            truth.pop(key, None)
                    elif op == "hard_delete":
                        if old_d >= step_window.start_date:
                            truth.pop(key, None)
                    else:
                        stale_m = rng.choice(months[1:])
                        stale_d = f"{stale_m}-{rng.randint(1, 28):02d}"
                        stale_mt = old_mt - rng.randint(1, 50)
                        stale_candidates.append(make_rec(key, stale_d, 9999.99, stale_mt))

                for extra in range(rng.randint(2, 6)):
                    key = f"K{100 + step * 20 + extra:03d}"
                    new_m = rng.choice(months[1:])
                    new_d = f"{new_m}-{rng.randint(1, 28):02d}"
                    new_amt = round(rng.uniform(10.0, 500.0), 2)
                    new_mt = rng.randint(300, 500)
                    truth[key] = (new_d, new_mt, new_amt)

                # Simulate a complete upstream date-window fetch for [step_window.start_date, step_window.end_date].
                for k, (d, mt, amt) in truth.items():
                    if step_window.start_date <= d <= step_window.end_date:
                        batch.append(make_rec(k, d, amt, mt))
                batch.extend(stale_candidates)

                rng.shuffle(batch)
                current_plan = merge_table_partitions(
                    table_slug="items",
                    spec=spec,
                    baseline_by_month=current_plan.merged_by_month,
                    baseline_key_index=current_plan.next_key_index,
                    incoming_records=batch,
                    effective_mode="incremental",
                    window=step_window,
                )

            final_truth_records = [
                make_rec(k, d, amt, mt)
                for k, (d, mt, amt) in sorted(truth.items())
            ]
            p_full = merge_table_partitions(
                table_slug="items",
                spec=spec,
                baseline_by_month={},
                baseline_key_index={},
                incoming_records=final_truth_records,
                effective_mode="full",
                window=None,
            )

            self.assertEqual(current_plan.merged_records, p_full.merged_records, f"seed={seed}")
            self.assertEqual(current_plan.merged_by_month, p_full.merged_by_month, f"seed={seed}")
            self.assertEqual(current_plan.next_key_index, p_full.next_key_index, f"seed={seed}")
            inc_sum = round(sum(r["canonical_fields"]["amount"] for r in current_plan.merged_records), 4)
            full_sum = round(sum(r["canonical_fields"]["amount"] for r in p_full.merged_records), 4)
            self.assertEqual(inc_sum, full_sum, f"seed={seed}")


if __name__ == "__main__":
    unittest.main()
