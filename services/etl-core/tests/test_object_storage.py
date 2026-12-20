from __future__ import annotations

import hashlib
import hmac
import os
import random
import tempfile
import unittest
from pathlib import Path
from typing import Callable, Mapping

from feishu_bitable_kit import HttpResponse, UpstreamTransportError
from local_bi_etl_core import (
    InMemoryObjectStorageAdapter,
    LocalFilesystemObjectStorageAdapter,
    ObjectAlreadyExistsError,
    ObjectNotFoundError,
    ObjectStorageConfig,
    ObjectStorageConfigError,
    ObjectStorageError,
    S3CompatibleObjectStorageAdapter,
    UnsafeStorageKeyError,
    build_object_storage_from_env,
    normalize_storage_key,
)


class _ScriptedObjectStorageTransport:
    """In-memory HttpTransport recording signed requests and simulating S3/OSS/TOS responses."""

    def __init__(self, handler: Callable[[str, str, dict[str, str], bytes | None], HttpResponse]) -> None:
        self._handler = handler
        self.calls: list[tuple[str, str, dict[str, str], bytes | None]] = []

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
        hdr_dict = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
        self.calls.append((method, url, hdr_dict, body))
        return self._handler(method, url, hdr_dict, body)


class ObjectStorageTests(unittest.TestCase):
    def test_fixed_seed_property_rejects_over_200_unsafe_keys(self) -> None:
        rng = random.Random(20261210)
        unsafe_tokens = [
            "..",
            ".",
            "%2e%2e",
            "%2E%2e",
            "%2f",
            "%2F",
            "%5c",
            "%5C",
            "%00",
            "\\",
            "\0",
            "\n",
            "\r",
            "\x1f",
            "\x7f",
            "//",
        ]

        rejected = 0
        for i in range(240):
            tok = rng.choice(unsafe_tokens)
            mode = i % 5
            if mode == 0:
                bad_key = f"/{tok}/file.parquet"
            elif mode == 1:
                bad_key = f"domain/{tok}/ads/cube.parquet"
            elif mode == 2:
                bad_key = f"domain/lake/{tok}"
            elif mode == 3:
                bad_key = f"domain/lake/file{tok}name.json" if tok not in (".", "..") else f"domain/{tok}"
            else:
                bad_key = f" domain/lake/a.parquet" if i % 10 == 4 else f"domain/lake/a.parquet/"
            with self.assertRaises(UnsafeStorageKeyError, msg=f"Should reject unsafe key: {bad_key!r}"):
                normalize_storage_key(bad_key)
            rejected += 1

        self.assertGreaterEqual(rejected, 200)
        self.assertEqual(
            normalize_storage_key("demo/lake/v=20261210/ads/summary_cube.parquet"),
            "demo/lake/v=20261210/ads/summary_cube.parquet",
        )

    def test_in_memory_adapter_crud_immutability_and_fail_hook(self) -> None:
        store = InMemoryObjectStorageAdapter(bucket="lake-bkt", prefix="tenant-x")
        h1 = store.put_object("demo/v1/a.json", b'{"ok":1}', content_type="application/json", if_none_match=True)
        self.assertEqual(h1.byte_size, 8)
        self.assertEqual(h1.sha256, hashlib.sha256(b'{"ok":1}').hexdigest())
        self.assertEqual(store.get_object("demo/v1/a.json"), b'{"ok":1}')
        self.assertIsNone(store.head_object("demo/v1/missing.json"))

        with self.assertRaises(ObjectNotFoundError):
            store.get_object("demo/v1/missing.json")
        with self.assertRaises(ObjectAlreadyExistsError):
            store.put_object("demo/v1/a.json", b"overwrite", if_none_match=True)

        listed = store.list_objects("demo/v1/")
        self.assertEqual([item.key for item in listed], ["demo/v1/a.json"])

        def _fail_second(key: str, count: int) -> Exception | None:
            del key
            return RuntimeError("injected io error") if count == 2 else None

        faulty = InMemoryObjectStorageAdapter(fail_on_put=_fail_second)
        faulty.put_object("k1", b"one")
        with self.assertRaises(RuntimeError):
            faulty.put_object("k2", b"two")

    def test_local_filesystem_adapter_symlink_rejection_and_exclusive_create(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "lake-root"
            outside = Path(tmp) / "secret.txt"
            outside.write_text("top-secret", encoding="utf-8")

            adapter = LocalFilesystemObjectStorageAdapter(root, prefix="env-a")
            self.assertIsNone(adapter.head_object("demo/v1/none.json"))
            self.assertEqual(adapter.list_objects(), [])
            self.assertFalse(root.exists())

            h = adapter.put_object("demo/v1/slice.parquet", b"PAR1testPAR1", if_none_match=True)
            self.assertEqual(h.byte_size, 12)
            self.assertEqual(adapter.get_object("demo/v1/slice.parquet"), b"PAR1testPAR1")

            with self.assertRaises(ObjectAlreadyExistsError):
                adapter.put_object("demo/v1/slice.parquet", b"other", if_none_match=True)

            sym_file = root / "env-a" / "demo" / "v1" / "link.json"
            os.symlink(outside, sym_file)
            with self.assertRaises(UnsafeStorageKeyError):
                adapter.get_object("demo/v1/link.json")
            with self.assertRaises(UnsafeStorageKeyError):
                adapter.head_object("demo/v1/link.json")

            outside_dir = Path(tmp) / "outside-dir"
            outside_dir.mkdir()
            sym_dir = root / "env-a" / "demo" / "escaped"
            os.symlink(outside_dir, sym_dir)
            with self.assertRaises(UnsafeStorageKeyError):
                adapter.put_object("demo/escaped/pwn.json", b"{}")

    def test_sigv4_s3_and_tos_virtual_hosted_vs_path_style_and_uri_encoding(self) -> None:
        s3_cfg = ObjectStorageConfig(
            driver="s3",
            endpoint="https://s3.us-east-1.amazonaws.com",
            region="us-east-1",
            bucket="my-lake",
            prefix="prod",
            access_key_id="AKIAEXAMPLE",
            secret_access_key="SecretKey123",
            addressing_style="auto",
            signing_protocol="aws4",
        )
        s3 = S3CompatibleObjectStorageAdapter(s3_cfg, wall_clock=lambda: 1700000000.0)
        self.assertEqual(s3.addressing_style, "virtual-hosted")

        req = s3.build_signed_request(
            method="PUT",
            key="domain/v=1/file~name 100%.parquet",
            headers={"content-type": "application/vnd.apache.parquet", "if-none-match": "*"},
            body=b"PAR1",
        )
        self.assertEqual(
            req.url,
            "https://my-lake.s3.us-east-1.amazonaws.com/prod/domain/v%3D1/file~name%20100%25.parquet",
        )
        self.assertEqual(req.headers["host"], "my-lake.s3.us-east-1.amazonaws.com")
        self.assertEqual(req.headers["x-amz-date"], "20231114T221320Z")
        self.assertIn("AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20231114/us-east-1/s3/aws4_request", req.headers["authorization"])

        canonical_lines = req.canonical_request.split("\n")
        self.assertEqual(canonical_lines[0], "PUT")
        self.assertEqual(canonical_lines[1], "/prod/domain/v%3D1/file~name%20100%25.parquet")
        self.assertIn("if-none-match", req.signed_headers)

        k_date = hmac.new(b"AWS4SecretKey123", b"20231114", hashlib.sha256).digest()
        k_region = hmac.new(k_date, b"us-east-1", hashlib.sha256).digest()
        k_svc = hmac.new(k_region, b"s3", hashlib.sha256).digest()
        k_sign = hmac.new(k_svc, b"aws4_request", hashlib.sha256).digest()
        expected_sig = hmac.new(k_sign, req.string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
        self.assertTrue(req.headers["authorization"].endswith(f"Signature={expected_sig}"))

        minio_cfg = ObjectStorageConfig(
            driver="s3",
            endpoint="http://127.0.0.1:9000",
            region="us-east-1",
            bucket="local-bkt",
            access_key_id="minio",
            secret_access_key="minio123",
            allow_insecure_http=True,
        )
        minio = S3CompatibleObjectStorageAdapter(minio_cfg, wall_clock=lambda: 1700000000.0)
        self.assertEqual(minio.addressing_style, "path")
        mreq = minio.build_signed_request(method="GET", key="demo/a.json")
        self.assertEqual(mreq.url, "http://127.0.0.1:9000/local-bkt/demo/a.json")
        self.assertEqual(mreq.headers["host"], "127.0.0.1:9000")
        self.assertEqual(mreq.canonical_request.split("\n")[1], "/local-bkt/demo/a.json")

        tos_cfg = ObjectStorageConfig(
            driver="tos",
            endpoint="https://tos-s3-cn-beijing.volces.com",
            region="cn-beijing",
            bucket="bi-lake",
            access_key_id="TOSAK",
            secret_access_key="TOSSK",
        )
        tos = S3CompatibleObjectStorageAdapter(tos_cfg, wall_clock=lambda: 1700000000.0)
        self.assertEqual(tos.addressing_style, "virtual-hosted")
        treq = tos.build_signed_request(method="HEAD", key="d/m.json")
        self.assertEqual(treq.headers["host"], "bi-lake.tos-s3-cn-beijing.volces.com")
        self.assertIn("/20231114/cn-beijing/s3/aws4_request", treq.headers["authorization"])

        for endpoint_host in (
            "tos-s3-cn-beijing.volces.com",
            "tos-s3-cn-beijing.bytepluses.com.cn",
            "tos-s3-cn-beijing.ivolces.com",
            "tos-s3-ap-southeast-1.bytepluses.com",
            "tos-s3-cn-beijing.vpc.example.internal",
        ):
            tos_s3_cfg = ObjectStorageConfig(
                driver="tos",
                endpoint=f"https://{endpoint_host}",
                region="cn-beijing",
                bucket="bi-lake",
                access_key_id="TOSAK",
                secret_access_key="TOSSK",
                addressing_style="auto",
            )
            tos_s3 = S3CompatibleObjectStorageAdapter(tos_s3_cfg, wall_clock=lambda: 1700000000.0)
            self.assertEqual(
                tos_s3.addressing_style,
                "virtual-hosted",
                f"Expected virtual-hosted addressing for {endpoint_host}",
            )
            ts3_req = tos_s3.build_signed_request(method="HEAD", key="d/m.json")
            self.assertEqual(ts3_req.headers["host"], f"bi-lake.{endpoint_host}")
            self.assertIn("/20231114/cn-beijing/s3/aws4_request", ts3_req.headers["authorization"])

        local_tos = S3CompatibleObjectStorageAdapter(
            ObjectStorageConfig(
                driver="tos",
                endpoint="http://127.0.0.1:9000",
                region="cn-beijing",
                bucket="bi-lake",
                access_key_id="TOSAK",
                secret_access_key="TOSSK",
                addressing_style="auto",
                allow_insecure_http=True,
            ),
            wall_clock=lambda: 1700000000.0,
        )
        self.assertEqual(local_tos.addressing_style, "path")

        for s3_tos_host in (
            "tos-s3-ap-southeast-1.bytepluses.com",
            "tos-s3-ap-southeast-1.vpc.example.internal",
            "tos-s3.vpc.example.internal",
        ):
            s3_tos_env = build_object_storage_from_env(
                {
                    "OBJECT_STORAGE_DRIVER": "s3",
                    "OBJECT_STORAGE_ENDPOINT": f"https://{s3_tos_host}",
                    "OBJECT_STORAGE_REGION": "ap-southeast-1",
                    "OBJECT_STORAGE_BUCKET": "bi-lake",
                    "OBJECT_STORAGE_ACCESS_KEY_ID": "S3AK",
                    "OBJECT_STORAGE_SECRET_ACCESS_KEY": "S3SK",
                }
            )
            self.assertIsInstance(s3_tos_env, S3CompatibleObjectStorageAdapter)
            assert isinstance(s3_tos_env, S3CompatibleObjectStorageAdapter)
            self.assertEqual(
                s3_tos_env.addressing_style,
                "virtual-hosted",
                f"Expected driver=s3 virtual-hosted addressing for {s3_tos_host}",
            )
            s3_tos_req = s3_tos_env.build_signed_request(method="HEAD", key="d/m.json")
            self.assertEqual(s3_tos_req.headers["host"], f"bi-lake.{s3_tos_host}")
            self.assertIn("/ap-southeast-1/s3/aws4_request", s3_tos_req.headers["authorization"])

        tos_env = build_object_storage_from_env(
            {
                "OBJECT_STORAGE_DRIVER": "tos",
                "OBJECT_STORAGE_ENDPOINT": "https://tos-s3-cn-beijing.bytepluses.com.cn",
                "OBJECT_STORAGE_REGION": "cn-beijing",
                "OBJECT_STORAGE_BUCKET": "bi-lake",
                "OBJECT_STORAGE_ACCESS_KEY_ID": "TOSAK",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY": "TOSSK",
            }
        )
        self.assertIsInstance(tos_env, S3CompatibleObjectStorageAdapter)
        assert isinstance(tos_env, S3CompatibleObjectStorageAdapter)
        self.assertEqual(tos_env.addressing_style, "virtual-hosted")
        tos_env_req = tos_env.build_signed_request(method="HEAD", key="d/m.json")
        self.assertEqual(tos_env_req.headers["host"], "bi-lake.tos-s3-cn-beijing.bytepluses.com.cn")
        self.assertIn("/cn-beijing/s3/aws4_request", tos_env_req.headers["authorization"])

        custom_port_s3_tos = S3CompatibleObjectStorageAdapter(
            ObjectStorageConfig(
                driver="s3",
                endpoint="https://tos-s3-ap-southeast-1.vpc.example.internal:9443",
                region="ap-southeast-1",
                bucket="bi-lake",
                access_key_id="S3AK",
                secret_access_key="S3SK",
                addressing_style="auto",
            ),
            wall_clock=lambda: 1700000000.0,
        )
        self.assertEqual(custom_port_s3_tos.addressing_style, "path")

        custom_s3 = S3CompatibleObjectStorageAdapter(
            ObjectStorageConfig(
                driver="s3",
                endpoint="https://s3.vpc.example.internal",
                region="us-east-1",
                bucket="bi-lake",
                access_key_id="S3AK",
                secret_access_key="S3SK",
                addressing_style="auto",
            ),
            wall_clock=lambda: 1700000000.0,
        )
        self.assertEqual(custom_s3.addressing_style, "path")

    def test_oss4_canonical_uri_includes_bucket_even_in_virtual_hosted_mode(self) -> None:
        oss_cfg = ObjectStorageConfig(
            driver="oss",
            endpoint="https://oss-cn-beijing.aliyuncs.com",
            region="cn-beijing",
            bucket="bi-oss-lake",
            prefix="lake",
            access_key_id="OSSAK",
            secret_access_key="OSSSK",
            session_token="STS_TOKEN",
            addressing_style="auto",
            signing_protocol="oss4",
        )
        oss = S3CompatibleObjectStorageAdapter(oss_cfg, wall_clock=lambda: 1700000000.0)
        self.assertEqual(oss.addressing_style, "virtual-hosted")

        req = oss.build_signed_request(
            method="PUT",
            key="dom/v=1/cube.parquet",
            headers={"content-type": "application/vnd.apache.parquet"},
            body=b"PAR1DATA",
        )
        self.assertEqual(req.url, "https://bi-oss-lake.oss-cn-beijing.aliyuncs.com/lake/dom/v%3D1/cube.parquet")
        self.assertEqual(req.headers["x-oss-date"], "20231114T221320Z")
        self.assertEqual(req.headers["x-oss-security-token"], "STS_TOKEN")
        self.assertEqual(
            req.headers["x-oss-content-sha256"],
            hashlib.sha256(b"PAR1DATA").hexdigest(),
        )
        self.assertIn("OSS4-HMAC-SHA256 Credential=OSSAK/20231114/cn-beijing/oss/aliyun_v4_request", req.headers["authorization"])
        self.assertIn("AdditionalHeaders=content-type;host", req.headers["authorization"])

        canonical_lines = req.canonical_request.split("\n")
        self.assertEqual(canonical_lines[1], "/bi-oss-lake/lake/dom/v%3D1/cube.parquet")

        k_date = hmac.new(b"aliyun_v4OSSSK", b"20231114", hashlib.sha256).digest()
        k_region = hmac.new(k_date, b"cn-beijing", hashlib.sha256).digest()
        k_svc = hmac.new(k_region, b"oss", hashlib.sha256).digest()
        k_sign = hmac.new(k_svc, b"aliyun_v4_request", hashlib.sha256).digest()
        expected_sig = hmac.new(k_sign, req.string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
        self.assertTrue(req.headers["authorization"].endswith(f"Signature={expected_sig}"))

    def test_s3_compatible_retries_error_mapping_and_list_xml(self) -> None:
        attempts = {"count": 0}
        sleeps: list[float] = []

        def _handler(method: str, url: str, headers: dict[str, str], body: bytes | None) -> HttpResponse:
            attempts["count"] += 1
            if method == "PUT" and attempts["count"] == 1:
                raise UpstreamTransportError("transient socket reset")
            if method == "PUT" and attempts["count"] == 2:
                return HttpResponse(503, {}, b"slow down")
            if method == "PUT" and headers.get("if-none-match") == "*" and "exists" in url:
                return HttpResponse(412, {}, b"PreconditionFailed")
            if method == "PUT":
                return HttpResponse(200, {"ETag": '"abc"', "Content-Length": str(len(body or b""))}, b"")
            if method == "HEAD" and "missing" in url:
                return HttpResponse(404, {}, b"")
            if method == "GET" and "missing" in url:
                return HttpResponse(404, {}, b"")
            if method == "GET" and "list-type=2" in url:
                xml = (
                    b'<?xml version="1.0" encoding="UTF-8"?>'
                    b'<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                    b"<Contents><Key>pfx/demo/v1/a.parquet</Key><Size>128</Size><ETag>\"e1\"</ETag></Contents>"
                    b"</ListBucketResult>"
                )
                return HttpResponse(200, {"Content-Type": "application/xml"}, xml)
            if method == "GET":
                return HttpResponse(200, {}, b"PAR1OK")
            raise AssertionError(f"Unhandled request: {method} {url}")

        transport = _ScriptedObjectStorageTransport(_handler)
        cfg = ObjectStorageConfig(
            driver="s3",
            endpoint="https://s3.us-east-1.amazonaws.com",
            region="us-east-1",
            bucket="bkt",
            prefix="pfx",
            access_key_id="AK",
            secret_access_key="SK",
        )
        adapter = S3CompatibleObjectStorageAdapter(
            cfg,
            transport=transport,
            wall_clock=lambda: 1700000000.0,
            sleeper=sleeps.append,
            max_retries=3,
        )

        head = adapter.put_object("demo/v1/a.parquet", b"PAR1OK")
        self.assertEqual(head.byte_size, 6)
        self.assertEqual(len(sleeps), 2)

        with self.assertRaises(ObjectAlreadyExistsError):
            adapter.put_object("demo/v1/exists.parquet", b"x", if_none_match=True)

        self.assertIsNone(adapter.head_object("demo/v1/missing.json"))
        with self.assertRaises(ObjectNotFoundError):
            adapter.get_object("demo/v1/missing.json")

        self.assertEqual(adapter.get_object("demo/v1/a.parquet"), b"PAR1OK")
        listed = adapter.list_objects("demo/v1/")
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0].key, "demo/v1/a.parquet")
        self.assertEqual(listed[0].byte_size, 128)

        fail_transport = _ScriptedObjectStorageTransport(lambda *_: HttpResponse(429, {"Retry-After": "1"}, b"busy"))
        fail_adapter = S3CompatibleObjectStorageAdapter(
            cfg,
            transport=fail_transport,
            sleeper=lambda _: None,
            max_retries=1,
        )
        with self.assertRaises(ObjectStorageError):
            fail_adapter.get_object("demo/v1/a.parquet")

    def test_build_object_storage_from_env_variants(self) -> None:
        mem = build_object_storage_from_env({"OBJECT_STORAGE_DRIVER": "memory", "OBJECT_STORAGE_BUCKET": "m1"})
        self.assertEqual(mem.backend_name, "memory")
        self.assertEqual(mem.bucket_name, "m1")

        with tempfile.TemporaryDirectory() as tmp:
            loc = build_object_storage_from_env({"OBJECT_STORAGE_DRIVER": "local"}, lake_root=Path(tmp))
            self.assertEqual(loc.backend_name, "local")

        oss = build_object_storage_from_env(
            {
                "OBJECT_STORAGE_DRIVER": "oss",
                "OBJECT_STORAGE_ENDPOINT": "https://oss-cn-hangzhou.aliyuncs.com",
                "OBJECT_STORAGE_REGION": "cn-hangzhou",
                "OBJECT_STORAGE_BUCKET": "bkt-hz",
                "OBJECT_STORAGE_ACCESS_KEY_ID": "AK",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY": "SK",
            }
        )
        self.assertEqual(oss.backend_name, "oss")
        self.assertEqual(oss.bucket_name, "bkt-hz")

        with self.assertRaises(ObjectStorageConfigError):
            build_object_storage_from_env({"OBJECT_STORAGE_DRIVER": "s3", "OBJECT_STORAGE_ENDPOINT": "http://s3.amazonaws.com"})

    def test_s3_list_objects_paginates_caps_max_keys_and_filters_prefix(self) -> None:
        calls: list[str] = []

        class _PaginatedTransport:
            def request(
                self,
                method: str,
                url: str,
                *,
                headers: Mapping[str, str] | None = None,
                body: bytes | None = None,
                timeout: float = 20.0,
            ) -> HttpResponse:
                del method, headers, body, timeout
                calls.append(url)
                if "continuation-token=tok-2" not in url:
                    xml = (
                        "<ListBucketResult>"
                        "<IsTruncated>true</IsTruncated>"
                        "<NextContinuationToken>tok-2</NextContinuationToken>"
                        "<Contents><Key>wh/dom/v1/a.parquet</Key><Size>10</Size></Contents>"
                        "<Contents><Key>other-prefix/leak.parquet</Key><Size>99</Size></Contents>"
                        "</ListBucketResult>"
                    )
                else:
                    xml = (
                        "<ListBucketResult>"
                        "<IsTruncated>false</IsTruncated>"
                        "<Contents><Key>wh/dom/v2/b.parquet</Key><Size>20</Size></Contents>"
                        "</ListBucketResult>"
                    )
                return HttpResponse(status=200, headers={"content-type": "application/xml"}, body=xml.encode("utf-8"))

        adapter = S3CompatibleObjectStorageAdapter(
            ObjectStorageConfig(
                driver="s3",
                endpoint="https://s3.us-east-1.amazonaws.com",
                region="us-east-1",
                bucket="bkt-page",
                prefix="wh",
                access_key_id="ak",
                secret_access_key="sk",
            ),
            transport=_PaginatedTransport(),
            wall_clock=lambda: 1700000000.0,
        )
        items = adapter.list_objects("dom/", max_keys=1500)
        self.assertEqual(len(calls), 2)
        self.assertIn("max-keys=1000", calls[0])
        self.assertIn("continuation-token=tok-2", calls[1])
        self.assertEqual([i.key for i in items], ["dom/v1/a.parquet", "dom/v2/b.parquet"])

    def test_minio_path_style_http_env_and_insecure_http_fail_closed(self) -> None:
        for bad_env in (
            {
                "OBJECT_STORAGE_DRIVER": "s3",
                "OBJECT_STORAGE_ENDPOINT": "http://127.0.0.1:9000",
                "OBJECT_STORAGE_BUCKET": "bi-lake",
                "OBJECT_STORAGE_ADDRESSING_STYLE": "path",
                "OBJECT_STORAGE_ACCESS_KEY_ID": "minio",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY": "minio123",
            },
            {
                "OBJECT_STORAGE_DRIVER": "s3",
                "OBJECT_STORAGE_ENDPOINT": "http://127.0.0.1:9000",
                "OBJECT_STORAGE_BUCKET": "bi-lake",
                "OBJECT_STORAGE_ADDRESSING_STYLE": "path",
                "OBJECT_STORAGE_ALLOW_INSECURE_HTTP": "false",
                "OBJECT_STORAGE_ACCESS_KEY_ID": "minio",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY": "minio123",
            },
            {
                "OBJECT_STORAGE_DRIVER": "s3",
                "OBJECT_STORAGE_ENDPOINT": "https://s3.us-east-1.amazonaws.com?",
                "OBJECT_STORAGE_BUCKET": "bi-lake",
                "OBJECT_STORAGE_ACCESS_KEY_ID": "ak",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY": "sk",
            },
        ):
            with self.assertRaises(ObjectStorageConfigError):
                build_object_storage_from_env(bad_env)

        recorded: list[tuple[str, str, dict[str, str]]] = []

        def _minio_handler(method: str, url: str, headers: dict[str, str], body: bytes | None) -> HttpResponse:
            recorded.append((method, url, headers))
            if method == "PUT":
                return HttpResponse(200, {"ETag": '"d1"', "Content-Length": str(len(body or b""))}, b"")
            if method == "HEAD":
                return HttpResponse(200, {"Content-Length": " 4 ", "ETag": '"d1"'}, b"")
            if method == "GET" and "list-type=2" in url:
                xml = (
                    b"<ListBucketResult><IsTruncated>false</IsTruncated>"
                    b"<Contents><Key>demo/v1/slice.parquet</Key><Size>4</Size>"
                    b"<ETag>&#34;d1&#34;</ETag></Contents></ListBucketResult>"
                )
                return HttpResponse(200, {"Content-Type": "application/xml"}, xml)
            if method == "GET":
                return HttpResponse(200, {}, b"PAR1")
            raise AssertionError(f"Unhandled: {method} {url}")

        transport = _ScriptedObjectStorageTransport(_minio_handler)
        adapter = build_object_storage_from_env(
            {
                "OBJECT_STORAGE_DRIVER": "s3",
                "OBJECT_STORAGE_ENDPOINT": "http://127.0.0.1:9000",
                "OBJECT_STORAGE_REGION": "us-east-1",
                "OBJECT_STORAGE_BUCKET": "bi-lake",
                "OBJECT_STORAGE_ADDRESSING_STYLE": "path",
                "OBJECT_STORAGE_ALLOW_INSECURE_HTTP": "true",
                "OBJECT_STORAGE_ACCESS_KEY_ID": "minio",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY": "minio123",
            },
            transport=transport,
        )
        assert isinstance(adapter, S3CompatibleObjectStorageAdapter)
        self.assertEqual(adapter.addressing_style, "path")
        adapter.put_object("demo/v1/slice.parquet", b"PAR1", if_none_match=True)
        head = adapter.head_object("demo/v1/slice.parquet")
        assert head is not None
        self.assertEqual(head.byte_size, 4)
        self.assertEqual(adapter.get_object("demo/v1/slice.parquet"), b"PAR1")
        listed = adapter.list_objects("demo/v1/")
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0].etag, '"d1"')
        self.assertTrue(recorded[0][1].startswith("http://127.0.0.1:9000/bi-lake/demo/v1/slice.parquet"))
        self.assertEqual(recorded[0][2]["host"], "127.0.0.1:9000")

    def test_native_tos_endpoints_and_aws4_tos_service_rejected(self) -> None:
        native_hosts = (
            "tos-cn-beijing.volces.com",
            "tos-cn-beijing.ivolces.com",
            "tos-ap-southeast-1.bytepluses.com",
            "tos-ap-southeast-1.bytepluses.com.cn",
            "tos-cn-beijing.vpc.example.internal",
            "tos-ap-southeast-1.vpc.example.internal",
            "tos.volces.com",
            "my-bucket.tos-cn-beijing.volces.com",
        )
        for native_host in native_hosts:
            for driver in ("tos", "s3"):
                with self.assertRaises(ObjectStorageConfigError) as ctx:
                    build_object_storage_from_env(
                        {
                            "OBJECT_STORAGE_DRIVER": driver,
                            "OBJECT_STORAGE_ENDPOINT": f"https://{native_host}",
                            "OBJECT_STORAGE_REGION": "cn-beijing",
                            "OBJECT_STORAGE_BUCKET": "bi-lake",
                            "OBJECT_STORAGE_ACCESS_KEY_ID": "TOSAK",
                            "OBJECT_STORAGE_SECRET_ACCESS_KEY": "TOSSK",
                        }
                    )
                self.assertIn("tos-s3-", str(ctx.exception))
                self.assertIn("OBJECT_STORAGE_SIGNING_SERVICE=s3", str(ctx.exception))

                with self.assertRaises(ObjectStorageConfigError):
                    S3CompatibleObjectStorageAdapter(
                        ObjectStorageConfig(
                            driver=driver,  # type: ignore[arg-type]
                            endpoint=f"https://{native_host}",
                            region="cn-beijing",
                            bucket="bi-lake",
                            access_key_id="TOSAK",
                            secret_access_key="TOSSK",
                        )
                    )

        # Explicit signing_service='tos' under aws4 fails closed even for tos-s3-* endpoints.
        with self.assertRaises(ObjectStorageConfigError):
            build_object_storage_from_env(
                {
                    "OBJECT_STORAGE_DRIVER": "tos",
                    "OBJECT_STORAGE_ENDPOINT": "https://tos-s3-cn-beijing.volces.com",
                    "OBJECT_STORAGE_REGION": "cn-beijing",
                    "OBJECT_STORAGE_BUCKET": "bi-lake",
                    "OBJECT_STORAGE_SIGNING_PROTOCOL": "aws4",
                    "OBJECT_STORAGE_SIGNING_SERVICE": "tos",
                    "OBJECT_STORAGE_ACCESS_KEY_ID": "TOSAK",
                    "OBJECT_STORAGE_SECRET_ACCESS_KEY": "TOSSK",
                }
            )
        with self.assertRaises(ObjectStorageConfigError):
            S3CompatibleObjectStorageAdapter(
                ObjectStorageConfig(
                    driver="tos",
                    endpoint="https://tos-s3-cn-beijing.volces.com",
                    region="cn-beijing",
                    bucket="bi-lake",
                    signing_protocol="aws4",
                    signing_service="tos",
                    access_key_id="TOSAK",
                    secret_access_key="TOSSK",
                )
            )

    def test_oss4_and_s3_path_style_list_objects_signing_parity(self) -> None:
        specs = (
            (
                "oss",
                "https://oss-cn-beijing.aliyuncs.com",
                "cn-beijing",
                "bi-oss-lake",
                "oss4",
                "oss",
                b"aliyun_v4",
                b"aliyun_v4_request",
                False,
            ),
            (
                "s3",
                "http://127.0.0.1:9000",
                "us-east-1",
                "bi-s3-lake",
                "aws4",
                "s3",
                b"AWS4",
                b"aws4_request",
                True,
            ),
        )
        for driver, endpoint, region, bucket, protocol, service, key_prefix, req_type, allow_http in specs:
            recorded_urls: list[str] = []

            def _list_handler(method: str, url: str, headers: dict[str, str], body: bytes | None) -> HttpResponse:
                del method, headers, body
                recorded_urls.append(url)
                xml = (
                    b"<ListBucketResult><IsTruncated>false</IsTruncated>"
                    b"<Contents><Key>pfx/dom/v1/cube.parquet</Key><Size>32</Size></Contents>"
                    b"</ListBucketResult>"
                )
                return HttpResponse(200, {"Content-Type": "application/xml"}, xml)

            transport = _ScriptedObjectStorageTransport(_list_handler)
            adapter = S3CompatibleObjectStorageAdapter(
                ObjectStorageConfig(
                    driver=driver,  # type: ignore[arg-type]
                    endpoint=endpoint,
                    region=region,
                    bucket=bucket,
                    prefix="pfx",
                    addressing_style="path",
                    signing_protocol=protocol,  # type: ignore[arg-type]
                    signing_service=service,
                    access_key_id="PATHAK",
                    secret_access_key="PATHSK",
                    allow_insecure_http=allow_http,
                ),
                transport=transport,
                wall_clock=lambda: 1700000000.0,
            )
            self.assertEqual(adapter.addressing_style, "path")

            signed = adapter.build_signed_request(
                method="GET",
                key=None,
                query_params=(("list-type", "2"), ("max-keys", "1000"), ("prefix", "pfx/dom/")),
            )
            self.assertTrue(
                signed.url.startswith(f"{endpoint}/{bucket}/?"),
                f"Expected trailing slash in path-style list URL, got {signed.url}",
            )
            self.assertEqual(signed.canonical_request.split("\n")[1], f"/{bucket}/")

            k_date = hmac.new(key_prefix + b"PATHSK", b"20231114", hashlib.sha256).digest()
            k_region = hmac.new(k_date, region.encode("utf-8"), hashlib.sha256).digest()
            k_svc = hmac.new(k_region, service.encode("utf-8"), hashlib.sha256).digest()
            k_sign = hmac.new(k_svc, req_type, hashlib.sha256).digest()
            expected_sig = hmac.new(k_sign, signed.string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
            self.assertTrue(signed.headers["authorization"].endswith(f"Signature={expected_sig}"))

            listed = adapter.list_objects("dom/")
            self.assertEqual([item.key for item in listed], ["dom/v1/cube.parquet"])
            self.assertEqual(len(recorded_urls), 1)
            self.assertTrue(recorded_urls[0].startswith(f"{endpoint}/{bucket}/?"))


if __name__ == "__main__":
    unittest.main()
