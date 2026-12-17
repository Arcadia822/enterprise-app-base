import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, Mapping

from feishu_bitable_kit import (
    BitableClient,
    FeishuBitableSourceAdapter,
    FieldBinding,
    FieldBindingRegistry,
    HttpResponse,
    TokenBucketRateLimiter,
)
from local_bi_etl_core import (
    AdsResult,
    ArtifactSchemaDomainPack,
    BindableEtlDomainPack,
    BitableSchemaSpec,
    DwdResult,
    EtlDomainPack,
    GateOutcome,
    LakeContext,
    LakeWriter,
    ParquetColumnSpec,
    PipelineRunner,
    ReportPayload,
    build_search_doc,
    evaluate_gate2_field_bindings,
    inspect_parquet_metadata,
    swap_release_pointer,
)


class _DummyDomainPack:
    domain_id = "demo-unit"
    lake_artifacts = ("ads/summary_cube",)
    prewarm_slices = ("summary_cube",)

    def __init__(self, schema_path: str) -> None:
        self.bitable_schema = BitableSchemaSpec(schema_path=schema_path)

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        rows = [
            {
                "id": r["fields"]["id"],
                "attribution_dept": "DEPT_A",
                "_search_doc": build_search_doc([r["fields"]["id"], "DEPT_A"]),
            }
            for r in ctx.source_tables["items"]
        ]
        return DwdResult(active_rows=rows, excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        assert ctx.dwd_result is not None
        return AdsResult(artifacts={"ads/summary_cube": [{"count": len(ctx.dwd_result.active_rows)}]})

    def run_gate5_reconciliation(self, ctx: LakeContext) -> GateOutcome:
        return GateOutcome(gate_name="gate5_reconcile", passed=True, detail="diff=0.00")

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> list[ReportPayload]:
        return [ReportPayload(target_key="DEPT_A", title=f"Daily {report_date}", summary={"ok": True})]


class EtlCoreTests(unittest.TestCase):
    def test_dry_run_writes_nothing_and_apply_swaps_pointer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = root / "schema.json"
            src_dir = root / "src"
            lake_root = root / "lake"
            src_dir.mkdir(parents=True)

            schema_file.write_text(
                json.dumps({"bases": [{"base_slug": "b1", "tables": [{"table_slug": "items"}]}]}),
                encoding="utf-8",
            )
            (src_dir / "items.json").write_text(
                json.dumps({"table_slug": "items", "records": [{"fields": {"id": "R1"}}]}),
                encoding="utf-8",
            )

            runner = PipelineRunner(_DummyDomainPack(str(schema_file)))
            dry_report = runner.run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v1",
                dry_run=True,
            )
            self.assertTrue(dry_report.gates_passed)
            self.assertFalse(lake_root.exists())

            real_report = runner.run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v1",
                dry_run=False,
            )
            self.assertTrue(real_report.gates_passed)

            status = LakeWriter(lake_root).inspect_status("demo-unit")
            self.assertEqual(status.active_version, "v1")
            self.assertEqual(status.available_versions, ["v1"])

            preview_swap = swap_release_pointer(lake_root, "demo-unit", "v1", dry_run=True)
            self.assertEqual(preview_swap["activeVersion"], "v1")


class _RecordingHttpTransport:
    """In-memory HttpTransport recording every OpenAPI request without touching network sockets."""

    def __init__(self, routes: dict[tuple[str, str], dict[str, Any]]) -> None:
        self._routes = routes
        self.calls: list[tuple[str, str]] = []

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        del headers, body, timeout
        path = url.split("/bitable/v1", 1)[1].split("?", 1)[0]
        self.calls.append((method, path))
        if (method, path) not in self._routes:
            raise AssertionError(f"Unexpected OpenAPI route: {method} {path}")
        payload = {"code": 0, "data": self._routes[(method, path)]}
        return HttpResponse(
            status=200,
            headers={"Content-Type": "application/json"},
            body=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        )


class _BindableDemoPack:
    domain_id = "demo-bindable"
    lake_artifacts = ("ads/summary_cube",)
    prewarm_slices = ("summary_cube",)

    def __init__(
        self,
        schema_path: str,
        registry: FieldBindingRegistry,
        slug_to_id: dict[str, str],
    ) -> None:
        self.bitable_schema = BitableSchemaSpec(schema_path=schema_path)
        self._registry = registry
        self._slug_to_id = dict(slug_to_id)
        self.transform_calls = 0
        self.last_ctx: LakeContext | None = None

    def get_binding_registry(
        self,
        bindings_path: Path | str | None = None,
        app_token: str | None = None,
    ) -> tuple[FieldBindingRegistry, dict[str, str]]:
        if bindings_path is not None:
            return FieldBindingRegistry.from_json_file(Path(bindings_path), app_token_override=app_token)
        return self._registry, dict(self._slug_to_id)

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        self.transform_calls += 1
        self.last_ctx = ctx
        rows = []
        for rec in ctx.source_tables["items"]:
            fields = rec["fields"]
            rows.append(
                {
                    "source_id": rec.get("source_id") or fields["SourceID"],
                    "attribution_dept": str(fields["Dept"]),
                    "amount": float(fields["Amount"]),
                    "_search_doc": build_search_doc([fields["SourceID"], fields["Dept"]]),
                }
            )
        return DwdResult(active_rows=rows, excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        assert ctx.dwd_result is not None
        total = sum(float(r["amount"]) for r in ctx.dwd_result.active_rows)
        return AdsResult(artifacts={"ads/summary_cube": [{"total_amount": round(total, 2)}]})

    def run_gate5_reconciliation(self, ctx: LakeContext) -> GateOutcome:
        return GateOutcome(gate_name="gate5_reconciliation", passed=True, detail="diff=0.00")

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> list[ReportPayload]:
        return [ReportPayload(target_key="ALL", title=f"Daily {report_date}", summary={"ok": True})]


def _build_demo_registry() -> tuple[FieldBindingRegistry, dict[str, str]]:
    bindings = [
        FieldBinding(
            table_id="tbl_demo_items",
            field_id="fld_src",
            field_name="SourceID",
            field_type=1,
            etl_contract="CRITICAL",
            canonical_column="source_key",
            table_slug="items",
            app_token="app_demo_001",
        ),
        FieldBinding(
            table_id="tbl_demo_items",
            field_id="fld_dept",
            field_name="Dept",
            field_type=1,
            etl_contract="CRITICAL",
            canonical_column="dept_name",
            table_slug="items",
            app_token="app_demo_001",
        ),
        FieldBinding(
            table_id="tbl_demo_items",
            field_id="fld_amt",
            field_name="Amount",
            field_type=2,
            etl_contract="CRITICAL",
            canonical_column="amount",
            table_slug="items",
            app_token="app_demo_001",
        ),
        FieldBinding(
            table_id="tbl_demo_items",
            field_id="fld_note",
            field_name="Note",
            field_type=1,
            etl_contract="OPTIONAL",
            canonical_column="note",
            table_slug="items",
            app_token="app_demo_001",
        ),
    ]
    registry = FieldBindingRegistry(bindings)
    return registry, {"items": "tbl_demo_items"}


def _make_client(transport: _RecordingHttpTransport) -> BitableClient:
    return BitableClient(
        lambda: "tenant_tok_demo",
        limiter=TokenBucketRateLimiter(rate_per_second=1000.0, capacity=1000.0),
        transport=transport,
    )


class Gate2AndSourceAdapterTests(unittest.TestCase):
    def test_protocol_compatibility_for_legacy_and_bindable_packs(self) -> None:
        registry, slug_to_id = _build_demo_registry()
        with tempfile.TemporaryDirectory() as tmp:
            schema_file = Path(tmp) / "schema.json"
            schema_file.write_text(
                json.dumps({"bases": [{"base_slug": "b1", "tables": [{"table_slug": "items"}]}]}),
                encoding="utf-8",
            )
            legacy_pack = _DummyDomainPack(str(schema_file))
            bindable_pack = _BindableDemoPack(str(schema_file), registry, slug_to_id)

            self.assertIsInstance(legacy_pack, EtlDomainPack)
            self.assertNotIsInstance(legacy_pack, BindableEtlDomainPack)
            self.assertIsInstance(bindable_pack, EtlDomainPack)
            self.assertIsInstance(bindable_pack, BindableEtlDomainPack)

    def test_gate2_missing_critical_field_short_circuits_before_transform_dwd(self) -> None:
        registry, slug_to_id = _build_demo_registry()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = root / "schema.json"
            lake_root = root / "lake"
            schema_file.write_text(
                json.dumps({"bases": [{"base_slug": "b1", "tables": [{"table_slug": "items"}]}]}),
                encoding="utf-8",
            )

            transport = _RecordingHttpTransport(
                {
                    ("GET", "/apps/app_demo_001/tables/tbl_demo_items/fields"): {
                        "has_more": False,
                        "items": [
                            {"field_id": "fld_src", "field_name": "SourceID", "type": 1},
                            {"field_id": "fld_dept", "field_name": "Dept", "type": 1},
                        ],
                    },
                    ("POST", "/apps/app_demo_001/tables/tbl_demo_items/records/search"): {
                        "has_more": False,
                        "items": [
                            {
                                "record_id": "rec_1",
                                "fields": {"SourceID": "S1", "Dept": "DEPT_A"},
                            }
                        ],
                    },
                }
            )
            adapter = FeishuBitableSourceAdapter(
                _make_client(transport),
                "app_demo_001",
                registry,
                slug_to_id,
            )
            pack = _BindableDemoPack(str(schema_file), registry, slug_to_id)
            report = PipelineRunner(pack).run_local(
                lake_root=lake_root,
                data_version="v-fail-missing",
                source_mode="feishu-bitable",
                source_adapter=adapter,
            )

            self.assertFalse(report.gates_passed)
            self.assertEqual(pack.transform_calls, 0)
            self.assertFalse(lake_root.exists())
            self.assertIsNone(report.pointer)
            self.assertEqual(report.source_mode, "feishu-bitable")
            self.assertFalse(report.is_synthetic)
            self.assertIsNotNone(report.schema_validation)
            assert report.schema_validation is not None
            self.assertFalse(report.schema_validation.passed)
            self.assertEqual(len(report.schema_validation.violations), 1)
            self.assertEqual(report.schema_validation.violations[0].code, "critical_field_missing")
            self.assertEqual(report.schema_validation.violations[0].field_id, "fld_amt")

    def test_gate2_incompatible_critical_type_short_circuits_before_transform_dwd(self) -> None:
        registry, slug_to_id = _build_demo_registry()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = root / "schema.json"
            lake_root = root / "lake"
            schema_file.write_text(
                json.dumps({"bases": [{"base_slug": "b1", "tables": [{"table_slug": "items"}]}]}),
                encoding="utf-8",
            )

            transport = _RecordingHttpTransport(
                {
                    ("GET", "/apps/app_demo_001/tables/tbl_demo_items/fields"): {
                        "has_more": False,
                        "items": [
                            {"field_id": "fld_src", "field_name": "SourceID", "type": 1},
                            {"field_id": "fld_dept", "field_name": "Dept", "type": 1},
                            {"field_id": "fld_amt", "field_name": "Amount", "type": 1},
                        ],
                    },
                    ("POST", "/apps/app_demo_001/tables/tbl_demo_items/records/search"): {
                        "has_more": False,
                        "items": [
                            {
                                "record_id": "rec_1",
                                "fields": {"SourceID": "S1", "Dept": "DEPT_A", "Amount": "123.45"},
                            }
                        ],
                    },
                }
            )
            adapter = FeishuBitableSourceAdapter(
                _make_client(transport),
                "app_demo_001",
                registry,
                slug_to_id,
            )
            pack = _BindableDemoPack(str(schema_file), registry, slug_to_id)
            report = PipelineRunner(pack).run_local(
                lake_root=lake_root,
                data_version="v-fail-type",
                source_mode="feishu-bitable",
                source_adapter=adapter,
            )

            self.assertFalse(report.gates_passed)
            self.assertEqual(pack.transform_calls, 0)
            self.assertFalse(lake_root.exists())
            assert report.schema_validation is not None
            self.assertEqual(report.schema_validation.violations[0].code, "critical_field_type_mismatch")
            self.assertEqual(report.schema_validation.violations[0].expected_type, 2)
            self.assertEqual(report.schema_validation.violations[0].actual_type, 1)

    def test_gate2_column_rename_projects_records_and_writes_manifest_metadata(self) -> None:
        registry, slug_to_id = _build_demo_registry()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = root / "schema.json"
            lake_root = root / "lake"
            schema_file.write_text(
                json.dumps({"bases": [{"base_slug": "b1", "tables": [{"table_slug": "items"}]}]}),
                encoding="utf-8",
            )

            transport = _RecordingHttpTransport(
                {
                    ("GET", "/apps/app_demo_001/tables/tbl_demo_items/fields"): {
                        "has_more": False,
                        "items": [
                            {"field_id": "fld_src", "field_name": "SourceID_Renamed", "type": 1},
                            {"field_id": "fld_dept", "field_name": "Department_Display", "type": 1},
                            {"field_id": "fld_amt", "field_name": "Gross_Amount_RMB", "type": 2},
                        ],
                    },
                    ("POST", "/apps/app_demo_001/tables/tbl_demo_items/records/search"): {
                        "has_more": False,
                        "items": [
                            {
                                "record_id": "rec_100",
                                "fields": {
                                    "SourceID_Renamed": [{"text": "ITEM-100"}],
                                    "Department_Display": "DEPT_ALPHA",
                                    "Gross_Amount_RMB": "2500.50",
                                },
                            }
                        ],
                    },
                }
            )
            adapter = FeishuBitableSourceAdapter(
                _make_client(transport),
                "app_demo_001",
                registry,
                slug_to_id,
                is_synthetic=False,
            )
            pack = _BindableDemoPack(str(schema_file), registry, slug_to_id)
            report = PipelineRunner(pack).run_local(
                lake_root=lake_root,
                data_version="v-renamed",
                source_mode="feishu-bitable",
                source_adapter=adapter,
                dry_run=False,
            )

            self.assertTrue(report.gates_passed)
            self.assertEqual(pack.transform_calls, 1)
            self.assertEqual(report.active_rows, 1)
            self.assertEqual(report.source_mode, "feishu-bitable")
            self.assertFalse(report.is_synthetic)
            assert report.schema_validation is not None
            warning_codes = [w.code for w in report.schema_validation.warnings]
            self.assertEqual(warning_codes.count("field_name_changed"), 3)
            self.assertIn("optional_field_missing", warning_codes)

            gate2 = next(g for g in report.gates if g.gate_name == "gate2_contracts")
            self.assertTrue(gate2.passed)
            self.assertIn("warnings", gate2.detail)

            assert pack.last_ctx is not None
            self.assertFalse(pack.last_ctx.is_synthetic)
            self.assertEqual(pack.last_ctx.source_mode, "feishu-bitable")
            projected_row = pack.last_ctx.source_tables["items"][0]
            self.assertEqual(projected_row["fields"]["SourceID"], "ITEM-100")
            self.assertEqual(projected_row["fields"]["Dept"], "DEPT_ALPHA")
            self.assertEqual(projected_row["fields"]["Amount"], 2500.5)
            self.assertEqual(projected_row["canonical_fields"]["amount"], 2500.5)

            manifest_path = LakeWriter(lake_root).version_dir("demo-bindable", "v-renamed") / "release-manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertIs(manifest["isSynthetic"], False)
            self.assertEqual(manifest["sourceMode"], "feishu-bitable")

    def test_local_synthetic_mode_projects_and_writes_synthetic_manifest(self) -> None:
        registry, slug_to_id = _build_demo_registry()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = root / "schema.json"
            src_dir = root / "src"
            lake_root = root / "lake"
            src_dir.mkdir(parents=True)
            schema_file.write_text(
                json.dumps({"bases": [{"base_slug": "b1", "tables": [{"table_slug": "items"}]}]}),
                encoding="utf-8",
            )
            (src_dir / "items.json").write_text(
                json.dumps(
                    {
                        "table_slug": "items",
                        "records": [
                            {
                                "record_id": "rec_syn_1",
                                "fields": {
                                    "SourceID": "SYN-01",
                                    "Dept": "DEPT_BETA",
                                    "Amount": 1200,
                                },
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )

            pack = _BindableDemoPack(str(schema_file), registry, slug_to_id)
            report = PipelineRunner(pack).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v-syn",
                source_mode="local-synthetic",
                dry_run=False,
            )

            self.assertTrue(report.gates_passed)
            self.assertTrue(report.is_synthetic)
            self.assertEqual(report.source_mode, "local-synthetic")
            manifest_path = LakeWriter(lake_root).version_dir("demo-bindable", "v-syn") / "release-manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertIs(manifest["isSynthetic"], True)
            self.assertEqual(manifest["sourceMode"], "local-synthetic")

    def test_validate_source_preflight_zero_record_fetches_and_zero_writes(self) -> None:
        registry, slug_to_id = _build_demo_registry()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = root / "schema.json"
            src_dir = root / "src"
            src_dir.mkdir(parents=True)
            schema_file.write_text(
                json.dumps({"bases": [{"base_slug": "b1", "tables": [{"table_slug": "items"}]}]}),
                encoding="utf-8",
            )
            (src_dir / "items.json").write_text(
                json.dumps({"table_slug": "items", "records": [{"fields": {"SourceID": "S1", "Dept": "D1", "Amount": 10}}]}),
                encoding="utf-8",
            )

            pack = _BindableDemoPack(str(schema_file), registry, slug_to_id)
            runner = PipelineRunner(pack)

            ok_transport = _RecordingHttpTransport(
                {
                    ("GET", "/apps/app_demo_001/tables/tbl_demo_items/fields"): {
                        "has_more": False,
                        "items": [
                            {"field_id": "fld_src", "field_name": "SourceID", "type": 1},
                            {"field_id": "fld_dept", "field_name": "Dept", "type": 1},
                            {"field_id": "fld_amt", "field_name": "Amount", "type": 2},
                        ],
                    }
                }
            )
            ok_adapter = FeishuBitableSourceAdapter(
                _make_client(ok_transport),
                "app_demo_001",
                registry,
                slug_to_id,
            )
            ok_res = runner.validate_source(
                source_mode="feishu-bitable",
                source_adapter=ok_adapter,
            )
            self.assertTrue(ok_res["ok"])
            self.assertFalse(ok_res["is_synthetic"])
            self.assertEqual(pack.transform_calls, 0)
            self.assertEqual(
                [path for _, path in ok_transport.calls],
                ["/apps/app_demo_001/tables/tbl_demo_items/fields"],
            )
            self.assertEqual(
                sum(1 for _, path in ok_transport.calls if path.endswith("/records/search")),
                0,
            )

            drift_transport = _RecordingHttpTransport(
                {
                    ("GET", "/apps/app_demo_001/tables/tbl_demo_items/fields"): {
                        "has_more": False,
                        "items": [
                            {"field_id": "fld_src", "field_name": "SourceID", "type": 1},
                            {"field_id": "fld_dept", "field_name": "Dept", "type": 1},
                        ],
                    }
                }
            )
            drift_adapter = FeishuBitableSourceAdapter(
                _make_client(drift_transport),
                "app_demo_001",
                registry,
                slug_to_id,
            )
            drift_res = runner.validate_source(
                source_mode="feishu-bitable",
                source_adapter=drift_adapter,
            )
            self.assertFalse(drift_res["ok"])
            self.assertEqual(drift_res["schema_validation"]["violation_count"], 1)
            self.assertEqual(
                drift_res["schema_validation"]["violations"][0]["code"],
                "critical_field_missing",
            )
            self.assertEqual(
                sum(1 for _, path in drift_transport.calls if path.endswith("/records/search")),
                0,
            )

            local_res = runner.validate_source(
                source_mode="local-synthetic",
                source_dir=src_dir,
            )
            self.assertTrue(local_res["ok"])
            self.assertTrue(local_res["is_synthetic"])
            self.assertFalse((root / "lake").exists())
            self.assertEqual(pack.transform_calls, 0)

            outcome, summary = evaluate_gate2_field_bindings(registry, {}, require_live_type=True)
            self.assertFalse(outcome.passed)
            self.assertFalse(summary.passed)
            self.assertIn("tbl_demo_items", outcome.detail)
            self.assertIn("table_metadata_missing", outcome.detail)

    def test_artifact_schema_domain_pack_protocol_and_runner_wiring(self) -> None:
        class _SchemaAwarePack(_DummyDomainPack):
            def get_artifact_schemas(self) -> Mapping[str, tuple[ParquetColumnSpec, ...]]:
                return {
                    "ads/summary_cube": (
                        ParquetColumnSpec(name="dept", physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True),
                        ParquetColumnSpec(name="count", physical_type="INT64", nullable=True),
                        ParquetColumnSpec(name="amount", physical_type="DOUBLE", nullable=True),
                    ),
                    "dwd/active_rows": (
                        ParquetColumnSpec(name="id", physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True),
                        ParquetColumnSpec(name="attribution_dept", physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True),
                        ParquetColumnSpec(name="_search_doc", physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True),
                    ),
                }

            def build_ads(self, ctx: LakeContext) -> AdsResult:
                del ctx
                return AdsResult(artifacts={"ads/summary_cube": []})

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = root / "schema.json"
            src_dir = root / "src"
            lake_root = root / "lake"
            src_dir.mkdir(parents=True)
            schema_file.write_text(
                json.dumps({"bases": [{"base_slug": "b1", "tables": [{"table_slug": "items"}]}]}),
                encoding="utf-8",
            )
            (src_dir / "items.json").write_text(
                json.dumps({"table_slug": "items", "records": [{"fields": {"id": "R1"}}]}),
                encoding="utf-8",
            )

            legacy = _DummyDomainPack(str(schema_file))
            self.assertIsInstance(legacy, EtlDomainPack)
            self.assertNotIsInstance(legacy, ArtifactSchemaDomainPack)

            aware = _SchemaAwarePack(str(schema_file))
            self.assertIsInstance(aware, EtlDomainPack)
            self.assertIsInstance(aware, ArtifactSchemaDomainPack)

            rep = PipelineRunner(aware).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v-schema",
                dry_run=False,
            )
            self.assertTrue(rep.gates_passed, msg=str(rep.gates))
            pq_bytes = (LakeWriter(lake_root).version_dir("demo-unit", "v-schema") / "ads/summary_cube.parquet").read_bytes()
            meta = inspect_parquet_metadata(pq_bytes)
            self.assertEqual(meta.num_rows, 0)
            self.assertEqual(
                [(c.name, c.physical_type) for c in meta.columns],
                [("dept", "BYTE_ARRAY"), ("count", "INT64"), ("amount", "DOUBLE")],
            )


if __name__ == "__main__":
    unittest.main()
