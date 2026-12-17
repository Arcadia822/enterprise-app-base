from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from typing import Sequence

from local_bi_etl_core import (
    AdsResult,
    BatchObservabilityFacet,
    BitableEtlFacet,
    BitableSchemaSpec,
    DwdResult,
    EtlDomainPack,
    LakeContext,
    LakehouseSlicesFacet,
    PipelineRunner,
    ReportPayload,
    assert_valid_etl_domain_pack,
    has_lakehouse_slices_facet,
    validate_etl_domain_pack,
)


class _BareNonBiPack:
    """Minimal non-BI OLTP domain pack omitting bitable_schema, lake_artifacts, prewarm_slices, and gates."""

    domain_id = "crm-oltp"

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        return DwdResult(active_rows=[], excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        return AdsResult(artifacts={})

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> Sequence[ReportPayload]:
        return ()


class _EmptySliceAttrsNonBiPack(_BareNonBiPack):
    """Minimal non-BI pack with explicit empty lake_artifacts and prewarm_slices tuples."""

    lake_artifacts: Sequence[str] = ()
    prewarm_slices: Sequence[str] = ()


class SpiFacetsTests(unittest.TestCase):
    def test_bare_non_bi_pack_omitting_lake_slices_and_bitable_passes_protocol_and_validator(self) -> None:
        pack = _BareNonBiPack()
        self.assertIsInstance(pack, EtlDomainPack)
        self.assertNotIsInstance(pack, LakehouseSlicesFacet)
        self.assertNotIsInstance(pack, BitableEtlFacet)
        self.assertNotIsInstance(pack, BatchObservabilityFacet)
        self.assertFalse(has_lakehouse_slices_facet(pack))

        for manifest in ({"domainId": "crm-oltp"}, {"domainId": "crm-oltp", "slices": []}):
            res = validate_etl_domain_pack(
                pack,
                manifest=manifest,
                forbid_legacy_reconcile=True,
            )
            self.assertTrue(res.ok, res.to_dict())
            self.assertEqual(res.issues, ())
            self.assertIs(assert_valid_etl_domain_pack(pack, manifest=manifest), pack)

    def test_empty_tuple_non_bi_pack_reports_has_lakehouse_slices_facet_false(self) -> None:
        pack = _EmptySliceAttrsNonBiPack()
        self.assertIsInstance(pack, EtlDomainPack)
        self.assertFalse(has_lakehouse_slices_facet(pack))
        self.assertNotIsInstance(pack, BitableEtlFacet)

        res = validate_etl_domain_pack(
            pack,
            manifest={"domainId": "crm-oltp", "slices": []},
            forbid_legacy_reconcile=True,
        )
        self.assertTrue(res.ok, res.to_dict())

    def test_pipeline_runner_runs_end_to_end_without_bitable_schema(self) -> None:
        pack = _BareNonBiPack()
        runner = PipelineRunner(pack)
        self.assertEqual(runner._expected_tables(), [])
        self.assertEqual(runner._resolve_bindings(), (None, None))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "src"
            lake_root = root / "lake"
            src_dir.mkdir(parents=True, exist_ok=True)
            report = runner.run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="oltp-v1",
                report_date="2026-12-10",
                dry_run=True,
            )
            self.assertEqual(report.domain_id, "crm-oltp")
            self.assertTrue(report.gates_passed, msg=str(report.gates))

    def test_manifest_omitting_slices_fails_closed_on_undeclared_prewarm_and_warmup(self) -> None:
        class _UndeclaredPrewarmPack(_BareNonBiPack):
            lake_artifacts = ("ads/orders_cube",)
            prewarm_slices = ("orders_cube",)

        pack = _UndeclaredPrewarmPack()
        self.assertTrue(has_lakehouse_slices_facet(pack))
        res = validate_etl_domain_pack(
            pack,
            manifest={
                "domainId": "crm-oltp",
                "warmup": {
                    "schemaVersion": 1,
                    "tiers": [{"slice": "orders_cube", "tier": 1, "priority": 1}],
                },
            },
            forbid_legacy_reconcile=True,
        )
        self.assertFalse(res.ok)
        codes = {issue.code for issue in res.issues}
        self.assertIn("ETL_PREWARM_SLICE_UNDECLARED", codes)
        self.assertIn("ETL_MANIFEST_WARMUP_SLICE_UNDECLARED", codes)

    def test_manifest_with_slices_still_requires_non_empty_lake_artifacts_and_prewarm(self) -> None:
        pack = _BareNonBiPack()
        res = validate_etl_domain_pack(
            pack,
            manifest={"domainId": "crm-oltp", "slices": ["summary_cube"]},
            forbid_legacy_reconcile=True,
        )
        self.assertFalse(res.ok)
        codes = {issue.code for issue in res.issues}
        self.assertIn("ETL_INVALID_LAKE_ARTIFACTS", codes)
        self.assertIn("ETL_INVALID_PREWARM_SLICES", codes)

    def test_malformed_bitable_schema_still_fails_closed_when_provided(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            class _BadBitablePack(_EmptySliceAttrsNonBiPack):
                bitable_schema = BitableSchemaSpec(schema_path=str(Path(tmp) / "missing.json"))

            pack = _BadBitablePack()
            self.assertIsInstance(pack, BitableEtlFacet)
            res = validate_etl_domain_pack(pack)
            self.assertFalse(res.ok)
            codes = {issue.code for issue in res.issues}
            self.assertIn("ETL_SCHEMA_FILE_NOT_FOUND", codes)


if __name__ == "__main__":
    unittest.main()
