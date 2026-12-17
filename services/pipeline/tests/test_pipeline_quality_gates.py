from __future__ import annotations

import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any, Mapping
from unittest.mock import patch

from feishu_bitable_kit import HttpResponse
from domains._template.etl.fixtures import generate_template_synthetic_fixtures
from pipeline.cli import main as cli_main


def _copy_fixtures(target_dir: Path) -> None:
    generate_template_synthetic_fixtures(target_dir)


class _RecordingWebhookTransport:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict[str, Any]]] = []

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        del headers, timeout
        parsed = json.loads(body.decode("utf-8")) if body else {}
        self.calls.append((method, url, parsed))
        return HttpResponse(
            status=200,
            headers={"Content-Type": "application/json"},
            body=b'{"code": 0, "msg": "success"}',
        )


def _run_cli(
    argv: list[str],
    *,
    env_override: Mapping[str, str] | None = None,
    http_transport: Any = None,
) -> tuple[int, dict[str, Any]]:
    buf = io.StringIO()
    env_ctx = patch.dict(os.environ, dict(env_override), clear=False) if env_override else contextlib.nullcontext()
    with env_ctx, contextlib.redirect_stdout(buf):
        code = cli_main(argv, http_transport=http_transport)
    raw = buf.getvalue().strip()
    return code, json.loads(raw) if raw else {}


class PipelineQualityGatesCliTests(unittest.TestCase):
    def test_cli_post_transform_gate_failure_retains_v1_updates_status_and_sends_signed_webhook(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "src"
            lake_root = root / "lake"
            _copy_fixtures(src_dir)

            webhook_url = "https://open.feishu.cn/open-apis/bot/v2/hook/cli-hook-secret-token"
            webhook_secret = "cli-hmac-secret-98765"
            transport = _RecordingWebhookTransport()
            env = {
                "ETL_ALERT_WEBHOOK_URL": webhook_url,
                "ETL_ALERT_WEBHOOK_SECRET": webhook_secret,
            }

            c1, out1 = _run_cli(
                [
                    "--domain", "template-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source-dir", str(src_dir),
                    "--version", "v1",
                    "--batch-id", "batch-cli-v1",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c1, 0, msg=str(out1))
            self.assertTrue(out1["ok"])
            self.assertEqual(out1["batch_id"], "batch-cli-v1")
            self.assertEqual(out1["audit_status"], "PASSED")
            self.assertEqual(len(transport.calls), 0)

            items_path = src_dir / "work_items.json"
            items_payload = json.loads(items_path.read_text(encoding="utf-8"))
            items_payload["records"][0]["fields"]["Department"] = ""
            items_path.write_text(json.dumps(items_payload, ensure_ascii=False, indent=2), encoding="utf-8")

            c2, out2 = _run_cli(
                [
                    "--domain", "template-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source-dir", str(src_dir),
                    "--version", "v2",
                    "--batch-id", "batch-cli-v2",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c2, 1)
            self.assertFalse(out2["ok"])
            self.assertEqual(out2["retained_version"], "v1")
            self.assertTrue(out2["fallback_to_retained"])
            self.assertEqual(out2["blocked_stage"], "post_transform")
            self.assertEqual(out2["audit_status"], "FAILED")
            self.assertFalse((lake_root / "template-demo" / "lake" / "v=v2").exists())

            stdout_str = json.dumps(out2)
            self.assertNotIn("cli-hook-secret-token", stdout_str)
            self.assertNotIn(webhook_secret, stdout_str)

            self.assertEqual(len(transport.calls), 1)
            method, url, body = transport.calls[0]
            self.assertEqual(method, "POST")
            self.assertEqual(url, webhook_url)
            self.assertIn("timestamp", body)
            self.assertIn("sign", body)
            self.assertEqual(body["meta"]["retained_version"], "v1")

            cs, st = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "status"],
                env_override=env,
            )
            self.assertEqual(cs, 0)
            self.assertEqual(st["active_version"], "v1")
            self.assertTrue(st["retained_fallback_active"])
            self.assertIsNotNone(st["latest_batch_audit"])
            self.assertEqual(st["latest_batch_audit"]["batch_id"], "batch-cli-v2")
            self.assertEqual(st["latest_batch_audit"]["status"], "FAILED")

    def test_cli_gate3_row_drop_interception_retains_v1_and_dry_run_sends_zero_http(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "src"
            lake_root = root / "lake"
            _copy_fixtures(src_dir)

            c1, _ = _run_cli([
                "--domain", "template-demo",
                "--lake-root", str(lake_root),
                "run-local",
                "--source-dir", str(src_dir),
                "--version", "v1",
            ])
            self.assertEqual(c1, 0)

            items_path = src_dir / "work_items.json"
            items_payload = json.loads(items_path.read_text(encoding="utf-8"))
            items_payload["records"] = items_payload["records"][:2]
            items_path.write_text(json.dumps(items_payload, ensure_ascii=False, indent=2), encoding="utf-8")

            transport = _RecordingWebhookTransport()
            webhook_url = "https://open.feishu.cn/open-apis/bot/v2/hook/cli-g3-tok"

            c_dry, out_dry = _run_cli(
                [
                    "--domain", "template-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source-dir", str(src_dir),
                    "--version", "v2-dry-drop",
                    "--dry-run",
                    "--gate3-max-drop-ratio", "0.20",
                    "--alert-webhook-url", webhook_url,
                ],
                http_transport=transport,
            )
            self.assertEqual(c_dry, 1)
            self.assertFalse(out_dry["ok"])
            self.assertTrue(out_dry["dry_run"])
            self.assertEqual(out_dry["blocked_stage"], "pre_transform")
            self.assertEqual(len(transport.calls), 0)
            self.assertFalse((lake_root / "template-demo" / "lake" / "v=v2-dry-drop").exists())

            c2, out2 = _run_cli(
                [
                    "--domain", "template-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source-dir", str(src_dir),
                    "--version", "v2-drop",
                    "--gate3-max-drop-ratio", "0.20",
                    "--alert-webhook-url", webhook_url,
                ],
                http_transport=transport,
            )
            self.assertEqual(c2, 1)
            self.assertFalse(out2["ok"])
            self.assertEqual(out2["blocked_stage"], "pre_transform")
            self.assertEqual(out2["retained_version"], "v1")
            self.assertTrue(out2["fallback_to_retained"])
            self.assertFalse((lake_root / "template-demo" / "lake" / "v=v2-drop").exists())
            self.assertEqual(len(transport.calls), 1)


if __name__ == "__main__":
    unittest.main()
