from __future__ import annotations

import contextlib
import csv
import io
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from pipeline.cli import BASE_CLI_COMMANDS, build_parser, main as cli_main
from pipeline.plugins import create_default_plugin_registry


def _run_cli_json(argv: list[str], env: dict[str, str] | None = None) -> tuple[int, dict[str, object]]:
    buf = io.StringIO()
    ctx = mock.patch.dict(os.environ, env, clear=False) if env else contextlib.nullcontext()
    with ctx, contextlib.redirect_stdout(buf):
        rc = cli_main(argv)
    return rc, json.loads(buf.getvalue())


class PipelinePluginsAndProvidersCliTests(unittest.TestCase):
    def test_minimal_base_parser_excludes_optional_bi_plugins(self) -> None:
        base_parser = build_parser(include_plugins=False)
        sub_actions = [a for a in base_parser._actions if hasattr(a, "choices") and isinstance(a.choices, dict)]
        self.assertEqual(len(sub_actions), 1)
        commands = set(sub_actions[0].choices.keys())
        self.assertEqual(commands, set(BASE_CLI_COMMANDS))
        for bi_cmd in ("daily-run", "push-report", "warmup-slices", "schedule-plan", "org-reconcile"):
            self.assertNotIn(bi_cmd, commands)

        # Selective plugin registration via env
        reg_min = create_default_plugin_registry(env={"ETL_PIPELINE_PLUGINS": "minimal"})
        self.assertEqual(reg_min.commands, ())

        reg_sel = create_default_plugin_registry(env={"ETL_PIPELINE_PLUGINS": "org-reconcile"})
        self.assertEqual(reg_sel.commands, ("org-reconcile",))

        reg_full = create_default_plugin_registry(env={})
        self.assertEqual(
            set(reg_full.commands),
            {"org-reconcile", "schedule-plan", "daily-run", "push-report", "warmup-slices"},
        )

    def test_cli_run_and_run_local_with_format_neutral_providers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            csv_dir = root / "csv_in"
            csv_dir.mkdir()
            with (csv_dir / "events.csv").open("w", encoding="utf-8", newline="") as fh:
                writer = csv.DictWriter(fh, fieldnames=["id", "category", "score"])
                writer.writeheader()
                writer.writerow({"id": "E1", "category": "alpha", "score": "10"})
                writer.writerow({"id": "E2", "category": "beta", "score": "20"})

            # 1) `run --source-provider csv --target-provider sqlite --skip-pack`
            out_dir = root / "out_sqlite"
            rc, payload = _run_cli_json(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(root / "lake"),
                    "run",
                    "--source-provider",
                    "csv",
                    "--target-provider",
                    "sqlite",
                    "--source-dir",
                    str(csv_dir),
                    "--output-dir",
                    str(out_dir),
                    "--version",
                    "v-cli-sq",
                    "--skip-pack",
                ]
            )
            self.assertEqual(rc, 0, payload)
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["source_provider"], "csv")
            self.assertEqual(payload["target_provider"], "sqlite")
            db_file = out_dir / "template-demo" / "v=v-cli-sq" / "template-demo.sqlite"
            self.assertTrue(db_file.is_file())
            with contextlib.closing(sqlite3.connect(str(db_file))) as conn:
                rows = conn.execute('SELECT id, score FROM "events" ORDER BY id').fetchall()
            self.assertEqual(rows, [("E1", 10), ("E2", 20)])

            # 2) `run-local --source-provider local-json --target-provider pglite-export` with template pack
            rc2, payload2 = _run_cli_json(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(root / "lake"),
                    "run-local",
                    "--source-provider",
                    "local-json",
                    "--target-provider",
                    "pglite-export",
                    "--output-dir",
                    str(root / "out_pglite"),
                    "--version",
                    "v-cli-pglite",
                ]
            )
            self.assertEqual(rc2, 0, payload2)
            self.assertTrue(payload2["ok"])
            self.assertEqual(payload2["target_provider"], "pglite-export")
            self.assertTrue(
                (root / "out_pglite/template-demo/v=v-cli-pglite/pglite/schema.sql").is_file()
            )

    def test_schedule_plan_allows_custom_timezone_when_configured(self) -> None:
        rc, payload = _run_cli_json(
            [
                "--domain",
                "template-demo",
                "schedule-plan",
                "--biz-date",
                "2026-12-10",
                "--window",
                "0200",
            ],
            env={
                "ETL_SCHEDULE_TIMEZONE": "UTC",
                "ETL_SCHEDULE_ALLOWED_TIMEZONES": "UTC",
                "ETL_SCHEDULE_ALLOWED_START": "00:00",
                "ETL_SCHEDULE_ALLOWED_END": "23:59",
            },
        )
        self.assertEqual(rc, 0, payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["window"]["timezone"], "UTC")
        self.assertEqual(payload["window"]["window_id"], "0200")


if __name__ == "__main__":
    unittest.main()
