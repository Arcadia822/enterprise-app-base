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
from urllib.parse import parse_qs, unquote, urlsplit

from feishu_bitable_kit import HttpResponse
from local_bi_etl_core import decode_parquet_table, verify_parquet_bytes
from pipeline.cli import main as cli_main


class _MockMinioPathStyleTransport:
    """In-memory S3 path-style HTTP transport simulating local MinIO."""

    def __init__(self, bucket: str) -> None:
        self.bucket = bucket
        self.objects: dict[str, tuple[bytes, dict[str, str]]] = {}

    def _extract_key(self, url: str) -> str:
        raw_path = unquote(urlsplit(url).path.lstrip("/"))
        prefix = f"{self.bucket}/"
        if raw_path.startswith(prefix):
            return raw_path[len(prefix):]
        return "" if raw_path == self.bucket else raw_path

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        del timeout
        hdrs = {k.lower(): v for k, v in (headers or {}).items()}
        key = self._extract_key(url)

        if method == "PUT":
            if hdrs.get("if-none-match") == "*" and key in self.objects:
                return HttpResponse(status=412, headers={}, body=b"PreconditionFailed")
            payload = body or b""
            digest = hashlib.sha256(payload).hexdigest()
            self.objects[key] = (
                payload,
                {
                    "content-length": str(len(payload)),
                    "etag": f'"{digest}"',
                    "content-type": hdrs.get("content-type", "application/octet-stream"),
                },
            )
            return HttpResponse(status=200, headers={"etag": f'"{digest}"'}, body=b"")

        if method == "HEAD":
            found = self.objects.get(key)
            if found is None:
                return HttpResponse(status=404, headers={}, body=b"")
            return HttpResponse(status=200, headers=found[1], body=b"")

        if method == "GET":
            if "list-type=2" in url:
                prefix = (parse_qs(urlsplit(url).query).get("prefix") or [""])[0]
                items = [
                    f"<Contents><Key>{k}</Key><Size>{len(b)}</Size><ETag>{h['etag']}</ETag></Contents>"
                    for k, (b, h) in sorted(self.objects.items())
                    if k.startswith(prefix)
                ]
                xml = (
                    '<?xml version="1.0" encoding="UTF-8"?>'
                    "<ListBucketResult><IsTruncated>false</IsTruncated>"
                    + "".join(items)
                    + "</ListBucketResult>"
                )
                return HttpResponse(200, {"content-type": "application/xml"}, xml.encode("utf-8"))
            found = self.objects.get(key)
            if found is None:
                return HttpResponse(status=404, headers={}, body=b"NotFound")
            return HttpResponse(status=200, headers=found[1], body=found[0])

        return HttpResponse(status=405, headers={}, body=b"MethodNotAllowed")


class MinioE2EPipelineTests(unittest.TestCase):
    def test_isolated_mock_s3_etl_template_demo_slices_and_parquet_e2e(self) -> None:
        transport = _MockMinioPathStyleTransport(bucket="app-base-local")
        env = {
            "OBJECT_STORAGE_DRIVER": "s3",
            "OBJECT_STORAGE_ENDPOINT": "http://127.0.0.1:9000",
            "OBJECT_STORAGE_REGION": "us-east-1",
            "OBJECT_STORAGE_BUCKET": "app-base-local",
            "OBJECT_STORAGE_ADDRESSING_STYLE": "path",
            "OBJECT_STORAGE_ALLOW_INSECURE_HTTP": "true",
            "OBJECT_STORAGE_ACCESS_KEY_ID": "minioadmin",
            "OBJECT_STORAGE_SECRET_ACCESS_KEY": "minio-synth-secret",
        }

        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            buf = io.StringIO()
            with patch.dict(os.environ, env, clear=False), contextlib.redirect_stdout(buf):
                rc = cli_main(
                    [
                        "--domain",
                        "template-demo",
                        "--lake-root",
                        str(lake_root),
                        "run-local",
                        "--version",
                        "ci-e2e-mock-v1",
                    ],
                    http_transport=transport,
                )
            self.assertEqual(rc, 0, msg=buf.getvalue())
            out = json.loads(buf.getvalue())
            self.assertTrue(out["ok"])
            self.assertEqual(out["storage_backend"], "s3")
            self.assertEqual(out["data_version"], "ci-e2e-mock-v1")
            self.assertEqual(out["active_rows"], 20)
            self.assertEqual(out["excluded_rows"], 2)

            summary_key = "template-demo/lake/v=ci-e2e-mock-v1/ads/summary_cube.parquet"
            active_key = "template-demo/lake/v=ci-e2e-mock-v1/dwd/active_rows.parquet"
            pointer_key = "template-demo/current-pointer.json"
            self.assertIn(summary_key, transport.objects)
            self.assertIn(active_key, transport.objects)
            self.assertIn(pointer_key, transport.objects)

            summary_bytes = transport.objects[summary_key][0]
            summary_meta = verify_parquet_bytes(summary_bytes)
            summary_rows = decode_parquet_table(summary_bytes)
            self.assertEqual(summary_meta.num_rows, 2)
            self.assertEqual(sorted(r["attribution_dept"] for r in summary_rows), ["DEPT_NORTH", "DEPT_SOUTH"])

            active_bytes = transport.objects[active_key][0]
            active_meta = verify_parquet_bytes(active_bytes)
            self.assertEqual(active_meta.num_rows, 20)

            pointer = json.loads(transport.objects[pointer_key][0].decode("utf-8"))
            self.assertEqual(pointer["activeVersion"], "ci-e2e-mock-v1")


if __name__ == "__main__":
    unittest.main()
