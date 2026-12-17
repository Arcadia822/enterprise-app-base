from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any, Mapping
from unittest.mock import patch

from feishu_bitable_kit import HttpResponse
from local_bi_etl_core import (
    InMemoryControlPlanePointerStore,
    InMemoryObjectStorageAdapter,
    LakeWriter,
    decode_parquet_table,
    verify_parquet_bytes,
)
from pipeline.cli import main as cli_main


def _run_cli(
    argv: list[str],
    *,
    env_override: Mapping[str, str] | None = None,
    http_transport: Any = None,
    object_storage: Any = None,
    pointer_store: Any = None,
) -> tuple[int, dict[str, Any]]:
    buf = io.StringIO()
    env_ctx = patch.dict(os.environ, dict(env_override), clear=False) if env_override else contextlib.nullcontext()
    with env_ctx, contextlib.redirect_stdout(buf):
        code = cli_main(
            argv,
            http_transport=http_transport,
            object_storage=object_storage,
            pointer_store=pointer_store,
        )
    raw = buf.getvalue().strip()
    return code, json.loads(raw) if raw else {}


class _FakeS3Transport:
    """In-memory S3/OSS/TOS HTTP transport for keyless CLI integration testing."""

    def __init__(
        self,
        *,
        fail_on_put_suffix: str | None = None,
        path_style_bucket: str | None = None,
    ) -> None:
        self.objects: dict[str, tuple[bytes, dict[str, str]]] = {}
        self.requests: list[tuple[str, str, dict[str, str]]] = []
        self._fail_on_put_suffix = fail_on_put_suffix
        self._path_style_bucket = path_style_bucket

    def _extract_key(self, url: str) -> str:
        from urllib.parse import urlsplit, unquote

        parsed = urlsplit(url)
        raw_path = unquote(parsed.path.lstrip("/"))
        if self._path_style_bucket:
            bkt_prefix = f"{self._path_style_bucket}/"
            if raw_path.startswith(bkt_prefix):
                return raw_path[len(bkt_prefix):]
            if raw_path == self._path_style_bucket:
                return ""
        return raw_path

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
        self.requests.append((method, url, hdrs))
        key = self._extract_key(url)

        if method == "PUT":
            if self._fail_on_put_suffix and key.endswith(self._fail_on_put_suffix):
                return HttpResponse(status=500, headers={}, body=b"injected upload error")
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
                from urllib.parse import parse_qs, urlsplit

                qs = parse_qs(urlsplit(url).query)
                prefix = (qs.get("prefix") or [""])[0]
                items_xml = []
                for obj_key, (obj_bytes, obj_hdrs) in sorted(self.objects.items()):
                    if obj_key.startswith(prefix):
                        items_xml.append(
                            f"<Contents><Key>{obj_key}</Key><Size>{len(obj_bytes)}</Size>"
                            f"<ETag>{obj_hdrs['etag']}</ETag></Contents>"
                        )
                xml = (
                    '<?xml version="1.0" encoding="UTF-8"?>'
                    "<ListBucketResult><IsTruncated>false</IsTruncated>"
                    + "".join(items_xml)
                    + "</ListBucketResult>"
                )
                return HttpResponse(
                    status=200,
                    headers={"content-type": "application/xml"},
                    body=xml.encode("utf-8"),
                )
            found = self.objects.get(key)
            if found is None:
                return HttpResponse(status=404, headers={}, body=b"NotFound")
            return HttpResponse(status=200, headers=found[1], body=found[0])

        return HttpResponse(status=405, headers={}, body=b"MethodNotAllowed")


class PipelineLakehouseCliTests(unittest.TestCase):
    def test_run_local_writes_parquet_and_json_and_refuses_immutable_overwrite(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"

            dry_code, dry_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "run-local", "--version", "v-dry", "--dry-run"]
            )
            self.assertEqual(dry_code, 0)
            self.assertTrue(dry_out["ok"])
            self.assertTrue(dry_out["dry_run"])
            self.assertFalse(lake_root.exists())

            v1_code, v1_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "run-local", "--version", "v1-20261210"]
            )
            self.assertEqual(v1_code, 0)
            self.assertTrue(v1_out["ok"])
            self.assertTrue(v1_out["is_synthetic"])
            self.assertEqual(v1_out["storage_backend"], "local")
            self.assertEqual(v1_out["pointer"]["activeVersion"], "v1-20261210")
            self.assertEqual(v1_out["pointer"]["pointerRevision"], 1)

            v1_dir = LakeWriter(lake_root).version_dir("template-demo", "v1-20261210")
            parquet_file = v1_dir / "ads/summary_cube.parquet"
            json_file = v1_dir / "ads/summary_cube.json"
            self.assertTrue(parquet_file.is_file())
            self.assertTrue(json_file.is_file())

            parquet_bytes = parquet_file.read_bytes()
            meta = verify_parquet_bytes(parquet_bytes)
            decoded_rows = decode_parquet_table(parquet_bytes)
            json_rows = json.loads(json_file.read_text(encoding="utf-8"))
            self.assertEqual(meta.num_rows, len(json_rows))
            self.assertEqual(len(decoded_rows), len(json_rows))
            self.assertTrue(all(r["is_synthetic"] is True for r in decoded_rows))

            dup_code, dup_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "run-local", "--version", "v1-20261210"]
            )
            self.assertEqual(dup_code, 1)
            self.assertFalse(dup_out["ok"])
            self.assertEqual(dup_out["stage"], "lake-publish")
            self.assertEqual(parquet_file.read_bytes(), parquet_bytes)

    def test_publish_and_fast_rollback_over_keyless_oss_transport(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            code1, _ = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "run-local", "--version", "v1-oss"]
            )
            code2, _ = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "run-local", "--version", "v2-oss"]
            )
            self.assertEqual(code1, 0)
            self.assertEqual(code2, 0)

            transport = _FakeS3Transport()
            cp_store = InMemoryControlPlanePointerStore()
            oss_env = {
                "OBJECT_STORAGE_DRIVER": "oss",
                "OBJECT_STORAGE_ENDPOINT": "https://oss-cn-beijing.aliyuncs.com",
                "OBJECT_STORAGE_REGION": "cn-beijing",
                "OBJECT_STORAGE_BUCKET": "synthetic-lake-bucket",
                "OBJECT_STORAGE_PREFIX": "warehouse",
                "OBJECT_STORAGE_SIGNING_PROTOCOL": "oss4",
                "OBJECT_STORAGE_ACCESS_KEY_ID": "ak-synth-test",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY": "sk-synth-secret-must-not-leak",
            }

            guard_code, guard_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "publish", "--version", "v1-oss"],
                env_override=oss_env,
                http_transport=transport,
                pointer_store=cp_store,
            )
            self.assertEqual(guard_code, 1)
            self.assertFalse(guard_out["ok"])
            self.assertEqual(len(transport.objects), 0)

            dry_code, dry_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "publish", "--version", "v1-oss", "--dry-run"],
                env_override=oss_env,
                http_transport=transport,
                pointer_store=cp_store,
            )
            self.assertEqual(dry_code, 0)
            self.assertTrue(dry_out["ok"])
            self.assertTrue(dry_out["dry_run"])
            self.assertEqual(len(transport.objects), 0)
            self.assertIsNone(cp_store.get_release_pointer("template-demo"))

            p1_code, p1_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "publish", "--version", "v1-oss", "--yes", "--switched-by", "etl-bot"],
                env_override=oss_env,
                http_transport=transport,
                pointer_store=cp_store,
            )
            self.assertEqual(p1_code, 0)
            self.assertTrue(p1_out["ok"])
            self.assertTrue(p1_out["verified"])
            self.assertTrue(p1_out["promoted"])
            self.assertEqual(p1_out["storage_backend"], "oss")
            self.assertEqual(p1_out["pointer"]["activeVersion"], "v1-oss")

            put_auth_headers = [
                hdrs.get("authorization", "")
                for method, _, hdrs in transport.requests
                if method == "PUT"
            ]
            self.assertTrue(any(h.startswith("OSS4-HMAC-SHA256 ") for h in put_auth_headers))

            p2_code, p2_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "publish", "--version", "v2-oss", "--yes"],
                env_override=oss_env,
                http_transport=transport,
                pointer_store=cp_store,
            )
            self.assertEqual(p2_code, 0)
            self.assertEqual(p2_out["pointer"]["activeVersion"], "v2-oss")
            self.assertEqual(p2_out["pointer"]["previousVersion"], "v1-oss")
            self.assertEqual(p2_out["pointer"]["pointerRevision"], 2)

            keys_before = {k: v[0] for k, v in transport.objects.items() if "/lake/v=" in k}
            self.assertTrue(any("lake/v=v1-oss/ads/summary_cube.parquet" in k for k in keys_before))
            self.assertTrue(any("lake/v=v2-oss/ads/summary_cube.parquet" in k for k in keys_before))

            t0 = time.monotonic()
            rb_code, rb_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "rollback", "--yes", "--reason", "smoke-rollback"],
                env_override=oss_env,
                http_transport=transport,
                pointer_store=cp_store,
            )
            elapsed = time.monotonic() - t0
            self.assertEqual(rb_code, 0)
            self.assertTrue(rb_out["ok"])
            self.assertLessEqual(elapsed, 1.0)
            self.assertEqual(rb_out["pointer"]["activeVersion"], "v1-oss")
            self.assertEqual(rb_out["pointer"]["previousVersion"], "v2-oss")
            self.assertEqual(rb_out["pointer"]["pointerRevision"], 3)

            keys_after = {k: v[0] for k, v in transport.objects.items() if "/lake/v=" in k}
            self.assertEqual(keys_after, keys_before)

            st_code, st_out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "status"],
                env_override=oss_env,
                http_transport=transport,
                pointer_store=cp_store,
            )
            self.assertEqual(st_code, 0)
            self.assertEqual(st_out["active_version"], "v1-oss")
            self.assertEqual(st_out["previous_version"], "v2-oss")
            self.assertEqual(st_out["pointer_revision"], 3)
            self.assertEqual(st_out["storage_backend"], "oss")
            self.assertEqual(len(st_out["history"]), 3)
            self.assertEqual(st_out["history"][0]["action"], "ROLLBACK")

    def test_partial_upload_failure_leaves_pointer_untouched_and_redacts_secrets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            _run_cli(["--domain", "template-demo", "--lake-root", str(lake_root), "run-local", "--version", "v1-good"])
            _run_cli(["--domain", "template-demo", "--lake-root", str(lake_root), "run-local", "--version", "v2-partial"])

            secret_val = "sk-super-secret-value-9999"
            storage = InMemoryObjectStorageAdapter(
                bucket="test-bucket",
                fail_on_put=lambda key, _idx: (
                    RuntimeError(f"upload failed with {secret_val}")
                    if "v2-partial" in key and key.endswith("summary_cube.parquet")
                    else None
                ),
            )
            cp_store = InMemoryControlPlanePointerStore()

            c1, _ = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "publish", "--version", "v1-good", "--yes"],
                object_storage=storage,
                pointer_store=cp_store,
            )
            self.assertEqual(c1, 0)

            c2, out2 = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "publish", "--version", "v2-partial", "--yes"],
                env_override={"OBJECT_STORAGE_SECRET_ACCESS_KEY": secret_val},
                object_storage=storage,
                pointer_store=cp_store,
            )
            self.assertEqual(c2, 1)
            self.assertFalse(out2["ok"])
            self.assertEqual(out2["stage"], "lake-publish")
            self.assertNotIn(secret_val, out2["error"])
            self.assertIn("[REDACTED]", out2["error"])

            ptr = cp_store.get_release_pointer("template-demo")
            assert ptr is not None
            self.assertEqual(ptr.active_version, "v1-good")
            self.assertEqual(ptr.pointer_revision, 1)
            self.assertIsNone(storage.head_object("template-demo/lake/v=v2-partial/release-manifest.json"))

    def test_postgres_control_plane_driver_fails_closed_without_injected_store(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            code, out = _run_cli(
                ["--domain", "template-demo", "--lake-root", str(lake_root), "status"],
                env_override={"CONTROL_PLANE_DRIVER": "postgres"},
            )
            self.assertEqual(code, 1)
            self.assertFalse(out["ok"])
            self.assertIn("CONTROL_PLANE_DRIVER=postgres", out["error"])

    def test_run_local_and_status_against_minio_path_style_http_with_empty_lake_root(self) -> None:
        transport = _FakeS3Transport(path_style_bucket="bi-lake")
        minio_env = {
            "OBJECT_STORAGE_DRIVER": "s3",
            "OBJECT_STORAGE_ENDPOINT": "http://127.0.0.1:9000",
            "OBJECT_STORAGE_REGION": "us-east-1",
            "OBJECT_STORAGE_BUCKET": "bi-lake",
            "OBJECT_STORAGE_ADDRESSING_STYLE": "path",
            "OBJECT_STORAGE_ALLOW_INSECURE_HTTP": "true",
            "OBJECT_STORAGE_ACCESS_KEY_ID": "minioadmin",
            "OBJECT_STORAGE_SECRET_ACCESS_KEY": "minio-secret-key",
        }

        with tempfile.TemporaryDirectory() as tmp:
            writer_lake_root = Path(tmp) / "writer-lake"
            code, out = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(writer_lake_root),
                    "run-local",
                    "--version",
                    "v-minio-1",
                ],
                env_override=minio_env,
                http_transport=transport,
            )
            self.assertEqual(code, 0, msg=str(out))
            self.assertTrue(out["ok"])
            self.assertEqual(out["storage_backend"], "s3")
            self.assertIn("template-demo/lake/v=v-minio-1/ads/summary_cube.parquet", transport.objects)
            self.assertIn("template-demo/lake/v=v-minio-1/dwd/active_rows.parquet", transport.objects)
            self.assertIn("template-demo/current-pointer.json", transport.objects)

            put_urls = [url for method, url, _ in transport.requests if method == "PUT"]
            cube_idx = next(i for i, u in enumerate(put_urls) if u.endswith("/ads/summary_cube.parquet"))
            man_idx = next(i for i, u in enumerate(put_urls) if u.endswith("/release-manifest.json"))
            self.assertLess(cube_idx, man_idx)
            self.assertTrue(put_urls[0].startswith("http://127.0.0.1:9000/bi-lake/"))

            empty_lake_root = Path(tmp) / "empty-local-lake"
            st_code, st_out = _run_cli(
                [
                    "--domain",
                    "template-demo",
                    "--lake-root",
                    str(empty_lake_root),
                    "status",
                ],
                env_override=minio_env,
                http_transport=transport,
            )
            self.assertEqual(st_code, 0, msg=str(st_out))
            self.assertTrue(st_out["ok"])
            self.assertTrue(st_out["exists"])
            self.assertEqual(st_out["active_version"], "v-minio-1")
            self.assertEqual(st_out["storage_backend"], "s3")
            self.assertEqual(st_out["pointer_revision"], 1)
            self.assertIs(st_out["is_synthetic"], True)
            self.assertEqual(st_out["source_mode"], "local-synthetic")
            self.assertEqual(st_out["available_versions"], ["v-minio-1"])
            self.assertEqual(st_out["pointer"]["activeVersion"], "v-minio-1")
            self.assertFalse(empty_lake_root.exists())


if __name__ == "__main__":
    unittest.main()
