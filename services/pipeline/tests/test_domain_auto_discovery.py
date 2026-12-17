from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

from local_bi_etl_core import BitableEtlFacet, EtlDomainPack, validate_etl_domain_pack
from pipeline.domain_registry import (
    discover_domain_dirs,
    load_domain_pack_from_dir,
    materialize_default_source_dir,
    resolve_domain_pack,
)

REPO_ROOT = Path(__file__).resolve().parents[3]


class DomainAutoDiscoveryTests(unittest.TestCase):
    def test_registry_has_no_hardcoded_domain_dispatch_branches(self) -> None:
        source = (REPO_ROOT / "services/pipeline/src/pipeline/domain_registry.py").read_text(
            encoding="utf-8"
        )
        self.assertNotIn("domains._template", source)
        self.assertNotIn("if domain_id ==", source)

    def test_discover_and_resolve_existing_domains_via_manifest_auto_discovery(self) -> None:
        discovered = discover_domain_dirs()
        self.assertIn("template-demo", discovered)
        self.assertIn("_template", discovered)

        tpl_pack = resolve_domain_pack("template-demo")
        self.assertEqual(tpl_pack.domain_id, "template-demo")
        self.assertIsInstance(tpl_pack, EtlDomainPack)
        self.assertIsInstance(tpl_pack, BitableEtlFacet)

        with tempfile.TemporaryDirectory() as tmp:
            tpl_src = materialize_default_source_dir("template-demo", Path(tmp) / "tpl")
            self.assertTrue((tpl_src / "work_items.json").is_file())

    def test_minimal_non_bi_domain_loads_via_load_domain_pack_from_dir_and_auto_discovery(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            domains_root = Path(tmp) / "domains"
            domain_dir = domains_root / "crm-oltp"
            (domain_dir / "etl").mkdir(parents=True, exist_ok=True)

            manifest = {
                "domainId": "crm-oltp",
                "displayName": {"zh": "客户关系管理", "en": "CRM Workspace"},
                "defaultRoute": "accounts",
                "slices": [],
            }
            (domain_dir / "domain.manifest.json").write_text(
                json.dumps(manifest), encoding="utf-8"
            )
            (domain_dir / "etl" / "pack.py").write_text(
                "\n".join(
                    [
                        "from __future__ import annotations",
                        "from typing import Sequence",
                        "from local_bi_etl_core import AdsResult, DwdResult, LakeContext, ReportPayload",
                        "",
                        "class CrmOltpDomainPack:",
                        '    domain_id = "crm-oltp"',
                        "    lake_artifacts: Sequence[str] = ()",
                        "    prewarm_slices: Sequence[str] = ()",
                        "    def transform_dwd(self, ctx: LakeContext) -> DwdResult:",
                        "        return DwdResult(active_rows=[], excluded_rows=[])",
                        "    def build_ads(self, ctx: LakeContext) -> AdsResult:",
                        "        return AdsResult(artifacts={})",
                        "    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> Sequence[ReportPayload]:",
                        "        return ()",
                    ]
                ),
                encoding="utf-8",
            )

            direct_pack = load_domain_pack_from_dir(domain_dir)
            self.assertEqual(direct_pack.domain_id, "crm-oltp")
            self.assertIsInstance(direct_pack, EtlDomainPack)
            self.assertNotIsInstance(direct_pack, BitableEtlFacet)

            discovered_pack = resolve_domain_pack("crm-oltp", domains_root=domains_root)
            self.assertEqual(discovered_pack.domain_id, "crm-oltp")

            res = validate_etl_domain_pack(
                discovered_pack,
                manifest=manifest,
                forbid_legacy_reconcile=True,
            )
            self.assertTrue(res.ok, res.to_dict())

            with self.assertRaisesRegex(ValueError, "Unsupported BI_ACTIVE_DOMAIN"):
                resolve_domain_pack("nonexistent-domain", domains_root=domains_root)

            # Duplicate domainId across two directories must fail closed
            dup_dir = domains_root / "crm-oltp-copy"
            (dup_dir / "etl").mkdir(parents=True, exist_ok=True)
            (dup_dir / "domain.manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            (dup_dir / "etl" / "pack.py").write_text(
                (domain_dir / "etl" / "pack.py").read_text(encoding="utf-8"),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "Duplicate domainId"):
                discover_domain_dirs(domains_root)


if __name__ == "__main__":
    unittest.main()
