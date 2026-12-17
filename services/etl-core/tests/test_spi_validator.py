from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, Sequence

from feishu_bitable_kit import FieldBinding, FieldBindingRegistry
from local_bi_etl_core import (
    AdsResult,
    BitableSchemaSpec,
    DwdResult,
    GateEvaluationContext,
    GateOutcome,
    LakeContext,
    QualityGate,
    ReportPayload,
    assert_valid_etl_domain_pack,
    validate_etl_domain_pack,
)


def _write_valid_schema(root: Path, *, table_slug: str = "work_items") -> Path:
    schema_path = root / "bitable-schema.json"
    schema_path.write_text(
        json.dumps(
            {
                "bases": [
                    {
                        "base_id": "app_starter_001",
                        "tables": [
                            {
                                "table_slug": table_slug,
                                "table_id": "tbl_starter_001",
                            }
                        ],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    return schema_path


class _ValidQualityGate:
    gate_name = "starter_synthetic_consistency"
    stage = "post_transform"
    severity = "blocking"

    def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
        return GateOutcome(
            gate_name=self.gate_name,
            passed=True,
            detail="ok",
            stage=self.stage,
            severity=self.severity,
        )


class _CompliantPack:
    domain_id = "starter-ops"
    lake_artifacts = ("ads/summary_cube",)
    prewarm_slices = ("summary_cube",)

    def __init__(self, schema_path: Path) -> None:
        self.bitable_schema = BitableSchemaSpec(schema_path=str(schema_path))

    def get_binding_registry(
        self,
        bindings_path: Path | str | None = None,
        app_token: str | None = None,
    ) -> tuple[FieldBindingRegistry, dict[str, str]]:
        registry = FieldBindingRegistry(
            [
                FieldBinding(
                    app_token="app_starter_001",
                    table_id="tbl_starter_001",
                    table_slug="work_items",
                    canonical_column="source_id",
                    field_id="fld_source_id",
                    field_name="SourceID",
                    field_type=1,
                    etl_contract="CRITICAL",
                )
            ]
        )
        return registry, {"work_items": "tbl_starter_001"}

    def get_quality_gates(self) -> Sequence[QualityGate]:
        return (_ValidQualityGate(),)

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        return DwdResult(active_rows=[], excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        return AdsResult(artifacts={"ads/summary_cube": []})

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> Sequence[ReportPayload]:
        return ()


class SpiValidatorTests(unittest.TestCase):
    def test_valid_bindable_pluggable_pack_passes_with_forbid_legacy_reconcile(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            schema_path = _write_valid_schema(Path(tmp))
            pack = _CompliantPack(schema_path)
            manifest = {"domainId": "starter-ops", "slices": ["summary_cube", "row_detail"]}
            res = validate_etl_domain_pack(
                pack,
                manifest=manifest,
                forbid_legacy_reconcile=True,
            )
            self.assertTrue(res.ok, res.to_dict())
            self.assertEqual(res.issues, ())
            self.assertEqual(res.to_dict(), {"ok": True, "issues": []})
            returned = assert_valid_etl_domain_pack(
                pack,
                manifest=manifest,
                forbid_legacy_reconcile=True,
            )
            self.assertIs(returned, pack)

    def test_missing_methods_and_invalid_schema_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            bad_schema = tmp_dir / "bad-schema.json"
            bad_schema.write_text(json.dumps({"bases": [{"tables": [{}]}]}), encoding="utf-8")

            class _BrokenPack:
                domain_id = "Bad_Domain"
                bitable_schema = BitableSchemaSpec(schema_path=str(tmp_dir / "nonexistent.json"))
                lake_artifacts = ()
                prewarm_slices = ()

            res1 = validate_etl_domain_pack(_BrokenPack(), manifest={"domainId": "other-domain"})
            self.assertFalse(res1.ok)
            codes1 = {i.code for i in res1.issues}
            self.assertIn("ETL_PACK_PROTOCOL_MISMATCH", codes1)
            self.assertIn("ETL_INVALID_DOMAIN_ID", codes1)
            self.assertIn("ETL_SCHEMA_FILE_NOT_FOUND", codes1)
            self.assertIn("ETL_INVALID_LAKE_ARTIFACTS", codes1)
            self.assertIn("ETL_INVALID_PREWARM_SLICES", codes1)
            self.assertIn("ETL_MISSING_METHOD", codes1)
            self.assertIn("ETL_MANIFEST_DOMAIN_MISMATCH", codes1)

            class _BadTableSlugPack(_CompliantPack):
                pass

            pack2 = _BadTableSlugPack(bad_schema)
            res2 = validate_etl_domain_pack(pack2)
            self.assertFalse(res2.ok)
            self.assertIn("ETL_SCHEMA_INVALID_TABLE_SLUG", {i.code for i in res2.issues})
            with self.assertRaisesRegex(ValueError, "ETL_SCHEMA_INVALID_TABLE_SLUG"):
                assert_valid_etl_domain_pack(pack2)

    def test_malformed_gate_and_binding_registry_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            schema_path = _write_valid_schema(Path(tmp))

            class _BadGate:
                gate_name = ""
                stage = "invalid_stage"
                severity = "critical"
                evaluate = "not_callable"

            class _BadExtensionsPack(_CompliantPack):
                def get_binding_registry(
                    self,
                    bindings_path: Path | str | None = None,
                    app_token: str | None = None,
                ) -> Any:
                    return ("not_a_registry", {})

                def get_quality_gates(self) -> Sequence[Any]:
                    return (_BadGate(),)

            res = validate_etl_domain_pack(_BadExtensionsPack(schema_path))
            self.assertFalse(res.ok)
            codes = {i.code for i in res.issues}
            self.assertIn("ETL_INVALID_BINDING_REGISTRY_TYPE", codes)
            self.assertIn("ETL_INVALID_SLUG_TO_ID", codes)
            self.assertIn("ETL_INVALID_GATE_NAME", codes)
            self.assertIn("ETL_INVALID_GATE_STAGE", codes)
            self.assertIn("ETL_INVALID_GATE_SEVERITY", codes)
            self.assertIn("ETL_INVALID_GATE_EVALUATE", codes)

    def test_legacy_reconcile_hook_and_gate_rejected_when_forbidden(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            schema_path = _write_valid_schema(Path(tmp))

            class _Gate5NamedGate:
                gate_name = "gate5_reconciliation"
                stage = "post_transform"
                severity = "blocking"

                def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
                    return GateOutcome(gate_name=self.gate_name, passed=True, detail="ok")

            class _SubstrReconcileGate:
                gate_name = "custom_reconcil_audit"
                stage = "post_transform"
                severity = "blocking"

                def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
                    return GateOutcome(gate_name=self.gate_name, passed=True, detail="ok")

            class _LegacyHookAndGatePack(_CompliantPack):
                def run_gate5_reconciliation(self, ctx: LakeContext) -> GateOutcome:
                    return GateOutcome(gate_name="gate5_reconciliation", passed=True, detail="ok")

                def get_quality_gates(self) -> Sequence[QualityGate]:
                    return (_Gate5NamedGate(), _SubstrReconcileGate())

            pack = _LegacyHookAndGatePack(schema_path)

            allowed_res = validate_etl_domain_pack(pack, forbid_legacy_reconcile=False)
            self.assertTrue(allowed_res.ok, allowed_res.to_dict())

            forbidden_res = validate_etl_domain_pack(pack, forbid_legacy_reconcile=True)
            self.assertFalse(forbidden_res.ok)
            codes = {i.code for i in forbidden_res.issues}
            self.assertIn("ETL_FORBIDDEN_LEGACY_RECONCILE_HOOK", codes)
            self.assertIn("ETL_FORBIDDEN_LEGACY_RECONCILE_GATE", codes)
            reconcile_issues = [
                i for i in forbidden_res.issues if i.code == "ETL_FORBIDDEN_LEGACY_RECONCILE_GATE"
            ]
            self.assertEqual(len(reconcile_issues), 2)

    def test_unsafe_lake_artifacts_mismatched_bindings_undeclared_prewarm_and_raising_gates_generator(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            schema_path = _write_valid_schema(Path(tmp))

            class _Cr05BadPack(_CompliantPack):
                lake_artifacts = ("../escape/cube", "/abs/cube")
                prewarm_slices = ("undeclared_slice",)

                def get_binding_registry(
                    self,
                    bindings_path: Path | str | None = None,
                    app_token: str | None = None,
                ) -> tuple[FieldBindingRegistry, dict[str, str]]:
                    registry, _ = super().get_binding_registry(bindings_path, app_token)
                    return registry, {"work_items": "tbl_missing_from_registry"}

                def get_quality_gates(self) -> Any:
                    def _broken_gen() -> Any:
                        yield _ValidQualityGate()
                        raise RuntimeError("boom during gate iteration")

                    return _broken_gen()

            res = validate_etl_domain_pack(
                _Cr05BadPack(schema_path),
                manifest={"domainId": "starter-ops", "slices": ["summary_cube"]},
            )
            self.assertFalse(res.ok)
            codes = {i.code for i in res.issues}
            self.assertIn("ETL_UNSAFE_LAKE_ARTIFACT", codes)
            self.assertIn("ETL_BINDING_TABLE_ID_MISMATCH", codes)
            self.assertIn("ETL_PREWARM_SLICE_UNDECLARED", codes)
            self.assertIn("ETL_QUALITY_GATES_ITER_FAILED", codes)


if __name__ == "__main__":
    unittest.main()
