from __future__ import annotations

import subprocess
import unittest
from typing import Any
from unittest import mock

from feishu_bitable_kit import (
    AuthConfigurationError,
    MixedDateParser,
    deduplicate_records,
    resolve_secret_from_env_or_op,
)


class BaseWaveCP2BitableTests(unittest.TestCase):
    def test_carbon_s2_012_op_read_hardening(self) -> None:
        seen: list[tuple[list[str], dict[str, Any]]] = []

        def _fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
            seen.append((cmd, kwargs))
            return subprocess.CompletedProcess(cmd, 0, stdout="secret-from-op\n", stderr="")

        env = {
            "PATH": "/usr/bin",
            "FEISHU_APP_SECRET_OP_REF": "op://prod/feishu/app_secret",
            "EXTRA_SECRET": "DO_NOT_LEAK",
        }
        with mock.patch("feishu_bitable_kit.auth.subprocess.run", side_effect=_fake_run):
            val = resolve_secret_from_env_or_op(
                "FEISHU_APP_SECRET",
                "FEISHU_APP_SECRET_OP_REF",
                env=env,
            )
        self.assertEqual(val, "secret-from-op")
        self.assertEqual(seen[0][0], ["op", "read", "--", "op://prod/feishu/app_secret"])
        self.assertEqual(seen[0][1]["timeout"], 10.0)
        self.assertNotIn("EXTRA_SECRET", seen[0][1]["env"])

        for bad in ("--vault=x", "not-op://x", "op://", "op://v/i with space", "op://v/i\nx"):
            with self.assertRaises(AuthConfigurationError):
                resolve_secret_from_env_or_op(
                    "FEISHU_APP_SECRET",
                    "FEISHU_APP_SECRET_OP_REF",
                    env={"FEISHU_APP_SECRET_OP_REF": bad},
                )

        def _timeout_run(cmd: list[str], **kwargs: Any) -> Any:
            raise subprocess.TimeoutExpired(cmd=cmd, timeout=kwargs.get("timeout", 10.0))

        with mock.patch("feishu_bitable_kit.auth.subprocess.run", side_effect=_timeout_run):
            with self.assertRaisesRegex(RuntimeError, "Timed out"):
                resolve_secret_from_env_or_op(
                    "FEISHU_APP_SECRET",
                    "FEISHU_APP_SECRET_OP_REF",
                    env=env,
                )

    def test_carbon_s2_013_mixed_date_parser_utc8_boundary_bool_and_nonfinite(self) -> None:
        # UTC evening shifts across month boundary into Asia/Shanghai (+08:00).
        self.assertEqual(MixedDateParser.parse("2026-01-31T18:30:00Z").iso_date, "2026-02-01")
        self.assertEqual(MixedDateParser.parse("2026-01-31T18:30:00+00:00").iso_date, "2026-02-01")
        self.assertEqual(MixedDateParser.parse("2026-01-31T15:59:59Z").iso_date, "2026-01-31")
        self.assertEqual(MixedDateParser.parse("2026-01-31T23:30:00+08:00").iso_date, "2026-01-31")
        # Naive ISO dates stay unchanged.
        self.assertEqual(MixedDateParser.parse("2026-01-31T18:30:00").iso_date, "2026-01-31")

        # Booleans and non-finite floats must warn and return iso_date=None instead of 1970-01-01 or crashing.
        for bad_raw in (True, False, float("nan"), float("inf"), float("-inf"), 1e30):
            res = MixedDateParser.parse(bad_raw)
            self.assertIsNone(res.iso_date, msg=f"bad_raw={bad_raw!r}")
            self.assertIsNotNone(res.warning, msg=f"bad_raw={bad_raw!r}")

    def test_carbon_s2_020_deduplicate_records_preserves_distinct_record_ids_with_duplicate_source_id(self) -> None:
        # Distinct Bitable record_ids with duplicate SourceID must BOTH survive for Gate 2.
        distinct_rows = [
            {"record_id": "rec_A", "last_modified_time": 100, "fields": {"SourceID": "TX-001", "Amount": 100}},
            {"record_id": "rec_B", "last_modified_time": 200, "fields": {"SourceID": "TX-001", "Amount": 200}},
        ]
        res = deduplicate_records("tbl_tx", distinct_rows)
        self.assertEqual([r["record_id"] for r in res], ["rec_A", "rec_B"])

        # Same record_id across pagination overlap collapses to latest mtime.
        overlap_rows = [
            {"record_id": "rec_A", "last_modified_time": 100, "fields": {"SourceID": "TX-001", "Amount": 100}},
            {"record_id": "rec_A", "last_modified_time": 250, "fields": {"SourceID": "TX-001", "Amount": 150}},
        ]
        res_overlap = deduplicate_records("tbl_tx", overlap_rows)
        self.assertEqual(len(res_overlap), 1)
        self.assertEqual(res_overlap[0]["fields"]["Amount"], 150)


if __name__ == "__main__":
    unittest.main()
