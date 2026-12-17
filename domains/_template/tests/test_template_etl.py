from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

from local_bi_etl_core import (
    ArtifactSchemaDomainPack,
    GateEvaluationContext,
    InMemoryWarmupTransport,
    LakeContext,
    LakeWriter,
    PipelineRunner,
    ThreeTierWarmupOrchestrator,
    WarmupConfig,
    WarmupDomainPack,
    build_version_artifact_payloads,
    derive_edge_signing_key,
    inspect_parquet_metadata,
    validate_etl_domain_pack,
    verify_parquet_bytes,
)
from pipeline.domain_registry import (
    load_domain_pack_from_dir,
    materialize_default_source_dir,
    resolve_domain_pack,
)

from domains._template.etl.fixtures import generate_template_synthetic_fixtures
from domains._template.etl.pack import SyntheticConsistencyGate, TemplateDomainPack

REPO_ROOT = Path(__file__).resolve().parents[3]


class TemplateEtlTests(unittest.TestCase):
    def test_template_pack_runs_pipeline_with_bindings_and_without_gate5_or_foreign_domain(self) -> None:
        """Intent: TemplateDomainPack executes end-to-end through PipelineRunner with FieldBindingRegistry, Gates 1-4 + template_synthetic_consistency, zero gate5_reconciliation, and zero foreign domain imports."""
        pack = TemplateDomainPack()
        self.assertFalse(hasattr(pack, "run_gate5_reconciliation"))
        self.assertEqual(pack.domain_id, "template-demo")

        runner = PipelineRunner(pack)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "src"
            lake_root = root / "lake"
            generate_template_synthetic_fixtures(src_dir)

            report = runner.run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="tpl-test-20261210",
                report_date="2026-12-10",
                dry_run=False,
            )

            self.assertTrue(report.gates_passed, msg=str(report.gates))
            self.assertEqual(report.active_rows, 20)
            self.assertEqual(report.excluded_rows, 2)
            self.assertTrue(report.is_synthetic)
            self.assertIsNotNone(report.schema_validation)
            assert report.schema_validation is not None
            self.assertTrue(report.schema_validation.passed)

            gate_names = [g.gate_name for g in report.gates]
            self.assertIn("gate1_sources", gate_names)
            self.assertIn("gate2_contracts", gate_names)
            self.assertIn("gate3_row_drift", gate_names)
            self.assertIn("gate4_mapping", gate_names)
            self.assertIn("template_synthetic_consistency", gate_names)
            self.assertNotIn("gate5_reconciliation", gate_names)

            vdir = LakeWriter(lake_root).version_dir("template-demo", "tpl-test-20261210")
            active_rows = json.loads((vdir / "dwd/active_rows.json").read_text(encoding="utf-8"))
            self.assertEqual(len(active_rows), 20)
            self.assertTrue(all(r["is_synthetic"] is True for r in active_rows))
            self.assertTrue(all(bool(r["source_id"]) and bool(r["_search_doc"]) for r in active_rows))

            summary_cube = json.loads((vdir / "ads/summary_cube.json").read_text(encoding="utf-8"))
            self.assertEqual(len(summary_cube), 2)
            by_dept = {row["attribution_dept"]: row for row in summary_cube}
            self.assertEqual(by_dept["DEPT_NORTH"]["record_count"], 10)
            self.assertEqual(by_dept["DEPT_SOUTH"]["record_count"], 10)

            self.assertEqual(report.report_count, 2)
            self.assertEqual([r.target_key for r in report.reports], ["DEPT_NORTH", "DEPT_SOUTH"])
            self.assertTrue(all(r.is_synthetic and r.rendered_zh and r.rendered_en for r in report.reports))

        foreign_domain_modules = [
            m for m in sys.modules if m.startswith("domains.") and not m.startswith("domains._template")
        ]
        self.assertEqual(foreign_domain_modules, [])

    def test_synthetic_consistency_gate_fails_closed_on_mismatched_flag_or_missing_id(self) -> None:
        """Intent: SyntheticConsistencyGate blocks DWD rows missing source_id or violating is_synthetic parity."""
        gate = SyntheticConsistencyGate()
        pack = TemplateDomainPack()
        lake_ctx = LakeContext(
            domain_id=pack.domain_id,
            data_version="v-bad",
            source_dir=None,
            source_tables={},
            is_synthetic=True,
        )
        lake_ctx.dwd_result = pack.transform_dwd(
            LakeContext(
                domain_id=pack.domain_id,
                data_version="v-bad",
                source_dir=None,
                source_tables={
                    "work_items": [
                        {
                            "source_id": "TPL-001",
                            "fields": {
                                "SourceID": "TPL-001",
                                "Department": "DEPT_NORTH",
                                "Category": "OPS",
                                "Status": "OPEN",
                                "BizDate": "2026-12-01",
                                "MetricValue": 10.0,
                                "OwnerName": "Synth Operator 01",
                            },
                        }
                    ]
                },
                is_synthetic=False,
            )
        )
        outcome = gate.evaluate(
            GateEvaluationContext(
                lake_ctx=lake_ctx,
                expected_tables=("work_items",),
                current_row_counts={"source.work_items": 1},
            )
        )
        self.assertFalse(outcome.passed)
        self.assertEqual(outcome.severity, "blocking")
        self.assertEqual(outcome.issues[0]["kind"], "is_synthetic_mismatch")

        blank_id_ctx = LakeContext(
            domain_id=pack.domain_id,
            data_version="v-blank-id",
            source_dir=None,
            source_tables={},
            is_synthetic=True,
        )
        blank_id_ctx.dwd_result = pack.transform_dwd(
            LakeContext(
                domain_id=pack.domain_id,
                data_version="v-blank-id",
                source_dir=None,
                source_tables={
                    "work_items": [
                        {
                            "source_id": "",
                            "fields": {
                                "SourceID": "   ",
                                "Department": "DEPT_NORTH",
                                "Category": "OPS",
                                "Status": "OPEN",
                                "BizDate": "2026-12-01",
                                "MetricValue": 10.0,
                                "OwnerName": "Synth Operator 01",
                            },
                        }
                    ]
                },
                is_synthetic=True,
            )
        )
        blank_outcome = gate.evaluate(
            GateEvaluationContext(
                lake_ctx=blank_id_ctx,
                expected_tables=("work_items",),
                current_row_counts={"source.work_items": 1},
            )
        )
        self.assertFalse(blank_outcome.passed)
        self.assertEqual(blank_outcome.severity, "blocking")
        self.assertIn("missing_source_id", [issue["kind"] for issue in blank_outcome.issues])

    def test_domain_registry_resolves_and_loads_template_without_foreign_domain(self) -> None:
        """Intent: domain_registry resolves template-demo and dynamically loads pack from directory without importing foreign domains."""
        pack = resolve_domain_pack("template-demo")
        self.assertEqual(pack.domain_id, "template-demo")
        with tempfile.TemporaryDirectory() as tmp:
            mat_dir = materialize_default_source_dir("template-demo", Path(tmp))
            self.assertTrue((mat_dir / "work_items.json").is_file())

        loaded = load_domain_pack_from_dir(REPO_ROOT / "domains/_template")
        self.assertEqual(loaded.domain_id, "template-demo")
        self.assertFalse(hasattr(loaded, "run_gate5_reconciliation"))

        cli_source = (REPO_ROOT / "services/pipeline/src/pipeline/cli.py").read_text(encoding="utf-8")
        self.assertNotIn("domains.", cli_source)
        foreign_domain_modules = [
            m for m in sys.modules if m.startswith("domains.") and not m.startswith("domains._template")
        ]
        self.assertEqual(foreign_domain_modules, [])

    def test_template_pack_warmup_tiers_pass_spi_without_foreign_domain(self) -> None:
        """Intent: TemplateDomainPack.get_warmup_tiers() passes SPI validation and executes through ThreeTierWarmupOrchestrator with zero foreign domain slice names."""
        pack = TemplateDomainPack()
        self.assertIsInstance(pack, WarmupDomainPack)
        manifest = json.loads(
            (REPO_ROOT / "domains/_template/domain.manifest.json").read_text(encoding="utf-8")
        )
        res = validate_etl_domain_pack(pack, manifest=manifest, forbid_legacy_reconcile=True)
        self.assertTrue(res.ok, res.to_dict())

        tiers = list(pack.get_warmup_tiers())
        self.assertEqual(
            [(t.slice_name, t.tier, t.priority, t.edge_cacheable) for t in tiers],
            [
                ("summary_cube", 1, 1, True),
                ("row_detail", 3, 1, False),
            ],
        )

        key = derive_edge_signing_key("synthetic-template-warmup-session-secret")
        transport = InMemoryWarmupTransport()
        with tempfile.TemporaryDirectory() as tmp:
            orch = ThreeTierWarmupOrchestrator(
                pack,
                WarmupConfig(base_url="https://edge.example.com", signing_key=key, edge_only=True),
                transport=transport,
                lake_root=Path(tmp) / "lake",
            )
            receipt = orch.run_warmup(data_version="tpl-20261210")
            self.assertTrue(receipt.ok)
            self.assertEqual(receipt.total_succeeded, 2)
            self.assertEqual(receipt.total_skipped, 2)
            self.assertEqual(len(transport.calls), 2)
            foreign_domain_modules = [
                m for m in sys.modules if m.startswith("domains.") and not m.startswith("domains._template")
            ]
            self.assertEqual(foreign_domain_modules, [])

    def test_template_pack_explicit_artifact_schemas_cover_empty_and_all_null_slices(self) -> None:
        """Intent: TemplateDomainPack declares explicit ParquetColumnSpec schemas for ads/summary_cube and dwd/active_rows so empty runs preserve typed schemas."""
        pack = TemplateDomainPack()
        self.assertIsInstance(pack, ArtifactSchemaDomainPack)
        schemas = pack.get_artifact_schemas()
        self.assertEqual(set(schemas.keys()), {"ads/summary_cube", "dwd/active_rows"})

        _, _, objects = build_version_artifact_payloads(
            pack.domain_id,
            "v-empty-tpl",
            {"ads/summary_cube": [], "dwd/active_rows": []},
            formats=("parquet",),
            artifact_schemas=schemas,
        )
        by_rel = {rel: raw for rel, raw, _, _, _ in objects}

        cube_meta = verify_parquet_bytes(
            by_rel["ads/summary_cube.parquet"],
            expected_rows=0,
            require_non_empty_schema=True,
        )
        self.assertEqual(
            [(c.name, c.physical_type) for c in cube_meta.columns],
            [
                ("biz_month", "BYTE_ARRAY"),
                ("dept", "BYTE_ARRAY"),
                ("attribution_dept", "BYTE_ARRAY"),
                ("record_count", "INT64"),
                ("metric_total", "DOUBLE"),
                ("is_synthetic", "BOOLEAN"),
            ],
        )

        dwd_meta = inspect_parquet_metadata(by_rel["dwd/active_rows.parquet"])
        self.assertEqual(dwd_meta.num_rows, 0)
        self.assertEqual(
            [(c.name, c.physical_type) for c in dwd_meta.columns],
            [
                ("source_id", "BYTE_ARRAY"),
                ("attribution_dept", "BYTE_ARRAY"),
                ("category", "BYTE_ARRAY"),
                ("status", "BYTE_ARRAY"),
                ("biz_date", "BYTE_ARRAY"),
                ("biz_month", "BYTE_ARRAY"),
                ("metric_value", "DOUBLE"),
                ("owner_name", "BYTE_ARRAY"),
                ("is_synthetic", "BOOLEAN"),
                ("_search_doc", "BYTE_ARRAY"),
            ],
        )


if __name__ == "__main__":
    unittest.main()
