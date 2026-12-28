from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any, Mapping
from unittest.mock import patch

from local_bi_etl_core import (
    InMemoryWarmupTransport,
    derive_edge_signing_key,
    parse_edge_slice_path,
    verify_edge_slice_signature,
)
from pipeline.cli import main as cli_main


def _snapshot_tree(root: Path) -> dict[str, str]:
    if not root.exists():
        return {}
    snap: dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_dir():
            snap[rel + "/"] = "<dir>"
        else:
            snap[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return snap


def _run_cli(
    argv: list[str],
    *,
    env_override: Mapping[str, str] | None = None,
    warmup_transport: Any = None,
    warmup_signing_key: bytes | None = None,
) -> tuple[int, dict[str, Any], str]:
    buf = io.StringIO()
    env_ctx = (
        patch.dict(os.environ, dict(env_override), clear=False)
        if env_override
        else contextlib.nullcontext()
    )
    with env_ctx, contextlib.redirect_stdout(buf):
        code = cli_main(
            argv,
            warmup_transport=warmup_transport,
            warmup_signing_key=warmup_signing_key,
        )
    raw = buf.getvalue().strip()
    return code, (json.loads(raw) if raw else {}), raw


class PipelineWarmupCliTests(unittest.TestCase):
    def test_warmup_slices_dry_run_live_idempotent_force_and_redaction(self) -> None:
        edge_secret = "synthetic-cli-edge-signing-secret-32bytes-min"
        signing_key = derive_edge_signing_key("", explicit_edge_secret=edge_secret)

        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"

            code_pub, out_pub, _ = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "run-local",
                    "--version",
                    "v-tpl-20261210",
                ]
            )
            self.assertEqual(code_pub, 0, msg=str(out_pub))

            snap_before_dry = _snapshot_tree(lake_root)
            dry_transport = InMemoryWarmupTransport()
            code_dry, out_dry, raw_dry = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "warmup-slices",
                    "--dry-run",
                ],
                env_override={
                    "AUTH_EDGE_SIGNING_SECRET": "",
                    "AUTH_SESSION_SECRET": "",
                },
                warmup_transport=dry_transport,
            )
            self.assertEqual(code_dry, 0, msg=raw_dry)
            self.assertTrue(out_dry["ok"])
            self.assertTrue(out_dry["dry_run"])
            self.assertEqual(out_dry["data_version"], "v-tpl-20261210")
            self.assertEqual(len(dry_transport.calls), 0)
            self.assertEqual(_snapshot_tree(lake_root), snap_before_dry)
            self.assertIn("sig=[REDACTED]", raw_dry)

            code_nokey, out_nokey, _ = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "warmup-slices",
                    "--base-url",
                    "https://edge.example.com",
                ],
                env_override={
                    "AUTH_EDGE_SIGNING_SECRET": "",
                    "AUTH_SESSION_SECRET": "",
                },
                warmup_transport=dry_transport,
            )
            self.assertEqual(code_nokey, 1)
            self.assertFalse(out_nokey["ok"])

            live_transport = InMemoryWarmupTransport()
            code_live, out_live, raw_live = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "warmup-slices",
                    "--base-url",
                    "https://edge.example.com",
                ],
                env_override={"AUTH_EDGE_SIGNING_SECRET": edge_secret},
                warmup_transport=live_transport,
            )
            self.assertEqual(code_live, 0, msg=raw_live)
            self.assertTrue(out_live["ok"])
            self.assertEqual(out_live["total_succeeded"], 2)
            self.assertEqual(out_live["total_skipped"], 2)
            self.assertEqual(len(live_transport.calls), 2)
            self.assertNotIn(edge_secret, raw_live)
            self.assertIn("sig=[REDACTED]", raw_live)

            for call in live_transport.calls:
                parsed = parse_edge_slice_path(call["path"])
                ver = verify_edge_slice_signature(
                    parsed.domain_id,
                    parsed.data_version,
                    parsed.artifact_path,
                    call["url"],
                    current_security_epoch=1,
                    signing_key=signing_key,
                )
                self.assertTrue(ver.ok, ver)
                sig_val = dict(urllib_parse_qs(call["url"]))["sig"]
                self.assertNotIn(sig_val, raw_live)

            code_dup, out_dup, _ = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "warmup-slices",
                    "--base-url",
                    "https://edge.example.com",
                ],
                env_override={"AUTH_EDGE_SIGNING_SECRET": edge_secret},
                warmup_transport=live_transport,
            )
            self.assertEqual(code_dup, 0)
            self.assertTrue(out_dup["skipped_duplicate"])
            self.assertEqual(len(live_transport.calls), 2)

            code_force, out_force, _ = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "warmup-slices",
                    "--base-url",
                    "https://edge.example.com",
                    "--force",
                ],
                env_override={"AUTH_EDGE_SIGNING_SECRET": edge_secret},
                warmup_transport=live_transport,
            )
            self.assertEqual(code_force, 0)
            self.assertTrue(out_force["forced"])
            self.assertFalse(out_force["skipped_duplicate"])
            self.assertEqual(len(live_transport.calls), 4)

    def test_daily_run_with_warmup_flag_executes_post_cutover_warmup(self) -> None:
        edge_secret = "synthetic-daily-edge-signing-secret-32bytes"
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            transport = InMemoryWarmupTransport()
            code, out, raw = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_root),
                    "daily-run",
                    "--biz-date",
                    "2026-12-10",
                    "--version",
                    "20261210-190000",
                    "--no-push-reports",
                    "--warmup",
                    "--warmup-base-url",
                    "https://edge.example.com",
                ],
                env_override={"AUTH_EDGE_SIGNING_SECRET": edge_secret},
                warmup_transport=transport,
            )
            self.assertEqual(code, 0, msg=raw)
            self.assertTrue(out["ok"])
            self.assertEqual(out["active_version"], "20261210-190000")
            self.assertIn("warmup", out)
            self.assertTrue(out["warmup"]["ok"])
            self.assertEqual(out["warmup"]["total_succeeded"], 2)
            self.assertEqual(out["warmup"]["total_skipped"], 2)
            self.assertEqual(len(transport.calls), 2)
            self.assertNotIn(edge_secret, raw)
            self.assertIn("sig=[REDACTED]", raw)

    def test_daily_run_respects_dcdn_warmup_enabled_env_and_sea_mea_hmt_preset(self) -> None:
        edge_secret = "synthetic-daily-edge-signing-secret-32bytes"
        with tempfile.TemporaryDirectory() as tmp:
            # 1. Safe default DCDN_WARMUP_ENABLED=false skips warmup completely
            lake_off = Path(tmp) / "lake_off"
            transport_off = InMemoryWarmupTransport()
            code_off, out_off, raw_off = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_off),
                    "daily-run",
                    "--biz-date",
                    "2026-12-28",
                    "--version",
                    "20261228-190000",
                    "--no-push-reports",
                ],
                env_override={
                    "DCDN_WARMUP_ENABLED": "false",
                    "DCDN_WARMUP_BASE_URL": "https://edge.example.com",
                    "DCDN_WARMUP_REGIONS": "sea-mea-hmt",
                },
                warmup_transport=transport_off,
            )
            self.assertEqual(code_off, 0, msg=raw_off)
            self.assertTrue(out_off["ok"])
            self.assertNotIn("warmup", out_off)
            self.assertEqual(len(transport_off.calls), 0)

            # 2. DCDN_WARMUP_ENABLED=true expands sea-mea-hmt preset across all 8 POPs
            lake_on = Path(tmp) / "lake_on"
            transport_on = InMemoryWarmupTransport()
            code_on, out_on, raw_on = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_on),
                    "daily-run",
                    "--biz-date",
                    "2026-12-28",
                    "--version",
                    "20261228-190100",
                    "--no-push-reports",
                ],
                env_override={
                    "DCDN_WARMUP_ENABLED": "true",
                    "DCDN_WARMUP_BASE_URL": "https://edge.example.com",
                    "DCDN_WARMUP_REGIONS": "sea-mea-hmt",
                    "AUTH_EDGE_SIGNING_SECRET": edge_secret,
                },
                warmup_transport=transport_on,
            )
            self.assertEqual(code_on, 0, msg=raw_on)
            self.assertTrue(out_on["ok"])
            self.assertIn("warmup", out_on)
            self.assertTrue(out_on["warmup"]["ok"])
            # template-demo has 2 edge-cacheable slices * 8 POPs = 16 requests
            self.assertEqual(out_on["warmup"]["total_succeeded"], 16)
            self.assertEqual(len(transport_on.calls), 16)
            self.assertEqual(
                {c["headers"]["X-Edge-Region"] for c in transport_on.calls},
                {"sea-sg", "sea-kul", "sea-jkt", "mea-dxb", "mea-bah", "mea-fra", "hmt-hkg", "hmt-tpe"},
            )
            self.assertEqual(
                {c["headers"]["X-Edge-Region-Group"] for c in transport_on.calls},
                {"SEA", "MEA", "HMT"},
            )
            self.assertNotIn(edge_secret, raw_on)

            # 3. Invalid boolean fails closed
            lake_bad = Path(tmp) / "lake_bad"
            code_bad, out_bad, _ = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(lake_bad),
                    "daily-run",
                    "--biz-date",
                    "2026-12-28",
                    "--no-push-reports",
                    "--dry-run",
                ],
                env_override={"DCDN_WARMUP_ENABLED": "maybe"},
            )
            self.assertEqual(code_bad, 1)
            self.assertFalse(out_bad["ok"])
            self.assertEqual(out_bad["stage"], "scheduler-config")


def urllib_parse_qs(url: str) -> dict[str, str]:
    import urllib.parse

    parsed = urllib.parse.urlsplit(url)
    return {k: v for k, v in urllib.parse.parse_qsl(parsed.query)}


if __name__ == "__main__":
    unittest.main()
