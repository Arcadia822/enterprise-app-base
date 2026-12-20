from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from pipeline.cli import build_parser, main
from pipeline.domain_registry import (
    discover_domain_dirs,
    resolve_default_domain_id,
    resolve_domain_pack,
)


def _write_minimal_domain(domains_root: Path, dir_name: str, domain_id: str, status: str | None = None) -> Path:
    domain_dir = domains_root / dir_name
    (domain_dir / "etl").mkdir(parents=True, exist_ok=True)
    manifest: dict[str, object] = {
        "domainId": domain_id,
        "displayName": {"zh": domain_id, "en": domain_id},
        "defaultRoute": "home",
        "slices": [],
    }
    if status is not None:
        manifest["status"] = status
    (domain_dir / "domain.manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (domain_dir / "etl" / "pack.py").write_text(
        "\n".join(
            [
                "from __future__ import annotations",
                "from typing import Sequence",
                "from local_bi_etl_core import AdsResult, DwdResult, LakeContext, ReportPayload",
                "",
                "class CustomDomainPack:",
                f"    domain_id = {domain_id!r}",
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
    return domain_dir


class BaseWaveCP2PipelineDiscoveryTests(unittest.TestCase):
    def test_carbon_s2_022_parser_has_no_hardcoded_domain_default_and_autodiscovers_single_domain(self) -> None:
        parser = build_parser()
        parsed = parser.parse_args(["status"])
        self.assertIsNone(parsed.domain)

        with tempfile.TemporaryDirectory() as tmp:
            domains_root = Path(tmp) / "domains"
            _write_minimal_domain(domains_root, "acme", "acme-bi")

            # Single business domain auto-selected without BI_ACTIVE_DOMAIN or --domain.
            self.assertEqual(
                resolve_default_domain_id(domains_root=domains_root, env={}),
                "acme-bi",
            )
            pack = resolve_domain_pack(None, domains_root=domains_root)
            self.assertEqual(pack.domain_id, "acme-bi")

            # Adding a template domain alongside single business domain still selects the business domain.
            _write_minimal_domain(domains_root, "_template", "template-demo", status="template")
            self.assertEqual(
                resolve_default_domain_id(domains_root=domains_root, env={}),
                "acme-bi",
            )

            # Adding a second business domain without BI_ACTIVE_DOMAIN fails loud (no silent guess).
            _write_minimal_domain(domains_root, "beta", "beta-bi")
            with self.assertRaisesRegex(ValueError, "Multiple business domains discovered"):
                resolve_default_domain_id(domains_root=domains_root, env={})

            # Explicit BI_ACTIVE_DOMAIN resolves ambiguity.
            self.assertEqual(
                resolve_default_domain_id(domains_root=domains_root, env={"BI_ACTIVE_DOMAIN": "beta-bi"}),
                "beta-bi",
            )

        # CLI status without --domain or BI_ACTIVE_DOMAIN auto-discovers the single domain via BI_DOMAINS_DIR.
        with tempfile.TemporaryDirectory() as tmp:
            domains_root = Path(tmp) / "domains"
            lake_root = Path(tmp) / "lake"
            _write_minimal_domain(domains_root, "acme", "acme-bi")
            env_patch = {"BI_DOMAINS_DIR": str(domains_root)}
            with mock.patch.dict(os.environ, env_patch, clear=False):
                os.environ.pop("BI_ACTIVE_DOMAIN", None)
                rc = main(["--lake-root", str(lake_root), "status"])
            self.assertEqual(rc, 0)

    def test_carbon_s2_022_malformed_domain_manifest_fails_loud(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            domains_root = Path(tmp) / "domains"
            _write_minimal_domain(domains_root, "good", "good-bi")

            broken_dir = domains_root / "broken"
            (broken_dir / "etl").mkdir(parents=True, exist_ok=True)
            (broken_dir / "domain.manifest.json").write_text("{not valid json", encoding="utf-8")
            (broken_dir / "etl" / "pack.py").write_text("", encoding="utf-8")

            with self.assertRaisesRegex(ValueError, "Malformed domain.manifest.json"):
                discover_domain_dirs(domains_root)

            # Invalid domainId schema also fails loud even when valid JSON.
            (broken_dir / "domain.manifest.json").write_text(
                json.dumps({"domainId": "INVALID_UPPER"}),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "invalid or missing 'domainId'"):
                discover_domain_dirs(domains_root)

            # Non-object JSON root also fails loud.
            (broken_dir / "domain.manifest.json").write_text("[]", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "root must be a JSON object"):
                discover_domain_dirs(domains_root)


if __name__ == "__main__":
    unittest.main()
