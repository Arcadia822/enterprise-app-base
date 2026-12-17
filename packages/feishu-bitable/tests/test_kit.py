import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any, Mapping
from unittest.mock import patch

from feishu_bitable_kit import (
    AuthConfigurationError,
    BitableBootstrapper,
    BitableClient,
    BitableConfigurationError,
    FeishuAuthClient,
    FieldBinding,
    FieldBindingRegistry,
    FieldUnpacker,
    HttpResponse,
    MixedDateParser,
    PaginationLoopError,
    ReadOnlyViolationError,
    SchemaContractError,
    TokenBucketRateLimiter,
    UpstreamPayloadError,
    UpstreamTransportError,
    UrllibHttpTransport,
    resolve_secret_from_env_or_op,
)


class _FakeClock:
    def __init__(self, initial: float = 1000.0) -> None:
        self.now = initial

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class _QueuedTransport:
    """In-memory deterministic HttpTransport that records calls without network I/O."""

    def __init__(self, outcomes: list[HttpResponse | Exception]) -> None:
        self._outcomes = list(outcomes)
        self.calls: list[tuple[str, str, dict[str, str], bytes | None, float]] = []

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        self.calls.append((method, url, dict(headers or {}), body, timeout))
        if not self._outcomes:
            raise AssertionError(f"Unexpected HTTP call: {method} {url}")
        outcome = self._outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def _json_response(payload: Any, *, status: int = 200, headers: dict[str, str] | None = None) -> HttpResponse:
    return HttpResponse(
        status=status,
        headers=headers or {"Content-Type": "application/json"},
        body=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
    )


class FeishuBitableKitTests(unittest.TestCase):
    def test_mixed_date_parser(self) -> None:
        """Intent: Verify MixedDateParser normalizes ms timestamps, slash/dash strings, and warns on invalid text."""
        self.assertEqual(MixedDateParser.parse(1760457600000).iso_date, "2025-10-15")
        self.assertEqual(MixedDateParser.parse("2026/10/15").iso_date, "2026-10-15")
        self.assertEqual(MixedDateParser.parse("2026-12-10").iso_date, "2026-12-10")
        bad = MixedDateParser.parse("invalid-date")
        self.assertIsNone(bad.iso_date)
        self.assertTrue((bad.warning or "").startswith("unparseable_date:"))

    def test_field_unpacker_covers_all_types(self) -> None:
        """Intent: Verify FieldUnpacker normalizes all 11 supported Bitable field types."""
        self.assertEqual(FieldUnpacker.unpack(1, [{"text": "ABC"}]), "ABC")
        self.assertEqual(FieldUnpacker.unpack(2, "1,234.50"), 1234.5)
        self.assertEqual(FieldUnpacker.unpack(3, ["OptA"]), "OptA")
        self.assertEqual(FieldUnpacker.unpack(4, ["T1", "T2"]), ["T1", "T2"])
        self.assertEqual(FieldUnpacker.unpack(5, "2026/11/01"), "2026-11-01")
        self.assertEqual(FieldUnpacker.unpack(7, 1), True)
        self.assertEqual(FieldUnpacker.unpack(11, [{"id": "ou_1", "name": "Alice"}]), [{"id": "ou_1", "name": "Alice"}])
        self.assertEqual(FieldUnpacker.unpack(17, [{"name": "a.pdf", "size": 10, "file_token": "tok"}])[0]["file_token"], "tok")
        self.assertEqual(FieldUnpacker.unpack(18, {"link_record_ids": ["rec1"]}), ["rec1"])
        self.assertEqual(FieldUnpacker.unpack(19, {"value": ["Approved"]}), "Approved")
        self.assertEqual(FieldUnpacker.unpack(20, {"value": 99.5}), 99.5)

    def test_binding_registry_critical_vs_rename(self) -> None:
        """Intent: Verify CRITICAL missing field fails closed while renamed CRITICAL field emits warning."""
        reg = FieldBindingRegistry([
            FieldBinding("tbl1", "fld_a", "Amount", 2, "CRITICAL", "amount"),
            FieldBinding("tbl1", "fld_b", "Remark", 1, "OPTIONAL", "remark"),
        ])
        report = reg.validate_table_fields("tbl1", [{"field_id": "fld_a", "field_name": "AmountRenamed"}])
        self.assertIn("field_name_changed:fld_a:Amount->AmountRenamed", report.warnings)
        self.assertIn("optional_field_missing:fld_b", report.warnings)

        with self.assertRaises(SchemaContractError):
            reg.validate_table_fields("tbl1", [{"field_id": "fld_b", "field_name": "Remark"}])

    def test_bootstrapper_dry_run_and_secret_env(self) -> None:
        """Intent: Verify secret env resolution, rate limiter immediate acquire, and bootstrapper dry-run summary."""
        os.environ["TEST_FEISHU_KEY_TEMP"] = "placeholder-for-unit-test"
        try:
            self.assertEqual(resolve_secret_from_env_or_op("TEST_FEISHU_KEY_TEMP"), "placeholder-for-unit-test")
        finally:
            os.environ.pop("TEST_FEISHU_KEY_TEMP", None)

        limiter = TokenBucketRateLimiter(rate_per_second=100.0, capacity=10.0)
        self.assertEqual(limiter.acquire(), 0.0)
        self.assertIsNotNone(BitableClient(lambda: "tok", limiter=limiter))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = root / "schema.json"
            data_dir = root / "json" / "demo_base"
            data_dir.mkdir(parents=True)
            schema_file.write_text(
                json.dumps({
                    "bases": [{
                        "base_slug": "demo_base",
                        "tables": [{
                            "table_slug": "items",
                            "create_order": 1,
                            "fields": [{"field_name": "SourceID", "type": 1}],
                        }],
                    }]
                }),
                encoding="utf-8",
            )
            (data_dir / "items.json").write_text(
                json.dumps({"records": [{"source_id": "S1", "fields": {"SourceID": "S1"}}]}),
                encoding="utf-8",
            )
            summary = BitableBootstrapper.dry_run_validate(schema_file, root / "json")
            self.assertEqual(summary.table_count, 1)
            self.assertEqual(summary.field_count, 1)
            self.assertEqual(summary.record_count, 1)

    def test_auth_client_caching_early_skew_and_fail_closed(self) -> None:
        """Intent: Verify FeishuAuthClient caches tokens, refreshes within skew, fails closed, and never leaks secrets."""
        clock = _FakeClock(100.0)
        transport = _QueuedTransport([
            _json_response({"code": 0, "tenant_access_token": "tok-alpha", "expire": 1000}),
            _json_response({"code": 0, "tenant_access_token": "tok-beta", "expire": 1000}),
        ])
        auth = FeishuAuthClient(
            "cli_app_1",
            "super-secret-value-xyz",
            refresh_skew_seconds=300,
            clock=clock,
            transport=transport,
        )
        self.assertEqual(auth.get_tenant_access_token(), "tok-alpha")
        clock.advance(699.0)
        self.assertEqual(auth.get_tenant_access_token(), "tok-alpha")
        self.assertEqual(len(transport.calls), 1)

        clock.advance(1.0)
        self.assertEqual(auth.get_tenant_access_token(), "tok-beta")
        self.assertEqual(len(transport.calls), 2)
        self.assertEqual(transport.calls[0][0], "POST")
        self.assertEqual(transport.calls[0][1], FeishuAuthClient.TOKEN_URL)

        with self.assertRaises(AuthConfigurationError):
            FeishuAuthClient("  ", "secret")
        with self.assertRaises(AuthConfigurationError):
            FeishuAuthClient("app_1", "\t\n")
        with self.assertRaises(AuthConfigurationError):
            FeishuAuthClient("app_1", "secret", token_url="http://open.feishu.cn/auth")
        with self.assertRaises(AuthConfigurationError):
            FeishuAuthClient("app_1", "secret", token_url="file:///etc/passwd", allow_insecure_http=True)

        http_client = FeishuAuthClient(
            "app_1",
            "secret",
            token_url="http://127.0.0.1:8080/token",
            transport=_QueuedTransport([_json_response({"code": 0, "tenant_access_token": "t-local", "expire": 60})]),
            allow_insecure_http=True,
        )
        self.assertEqual(http_client.get_tenant_access_token(), "t-local")

        bad_payloads: list[HttpResponse] = [
            _json_response({"code": 0}, status=500),
            HttpResponse(status=200, headers={}, body=b"not-json"),
            _json_response(["unexpected-list"]),
            _json_response({"code": 99991, "msg": "bad secret super-secret-value-xyz"}),
            _json_response({"code": True, "tenant_access_token": "t", "expire": 100}),
            _json_response({"code": 0, "tenant_access_token": "", "expire": 100}),
            _json_response({"code": 0, "tenant_access_token": 12345, "expire": 100}),
            _json_response({"code": 0, "tenant_access_token": "t", "expire": 0}),
            _json_response({"code": 0, "tenant_access_token": "t", "expire": -5}),
            _json_response({"code": 0, "tenant_access_token": "t", "expire": True}),
        ]
        for bad_resp in bad_payloads:
            bad_client = FeishuAuthClient(
                "app_1",
                "super-secret-value-xyz",
                transport=_QueuedTransport([bad_resp]),
            )
            with self.assertRaises(RuntimeError) as ctx:
                bad_client.get_tenant_access_token()
            self.assertNotIn("super-secret-value-xyz", str(ctx.exception))

        with self.assertRaises(UpstreamTransportError):
            UrllibHttpTransport().request("GET", "file:///etc/hosts")

    def test_auth_client_from_env_and_op_ref_validation(self) -> None:
        """Intent: Verify FeishuAuthClient.from_env derives token_url cleanly and fails closed on invalid env/op_ref."""
        transport = _QueuedTransport([
            _json_response({"code": 0, "tenant_access_token": "tok-env", "expire": 3600}),
        ])
        with patch.dict(
            os.environ,
            {
                "FEISHU_APP_ID": "cli_env_1",
                "FEISHU_APP_SECRET": "sec_env_1",
                "FEISHU_API_BASE_URL": "https://tenant.feishu.test/open-apis/",
            },
            clear=True,
        ):
            client = FeishuAuthClient.from_env(transport=transport)
            self.assertEqual(client.get_tenant_access_token(), "tok-env")
            self.assertEqual(
                transport.calls[0][1],
                "https://tenant.feishu.test/open-apis/auth/v3/tenant_access_token/internal",
            )

        with patch.dict(os.environ, {"FEISHU_APP_SECRET": "sec"}, clear=True):
            with self.assertRaises(AuthConfigurationError):
                FeishuAuthClient.from_env()

        with patch.dict(
            os.environ,
            {"FEISHU_APP_ID": "cli_1", "FEISHU_APP_SECRET_OP_REF": "https://not-op-ref"},
            clear=True,
        ):
            with self.assertRaises(AuthConfigurationError):
                FeishuAuthClient.from_env()

    def test_bitable_client_strict_read_only_guard_blocks_before_transport(self) -> None:
        """Intent: Verify non-read-only methods, write paths, cross-host URLs, and path traversals fail with zero I/O."""
        transport = _QueuedTransport([])
        client = BitableClient(lambda: "tok-1", transport=transport)

        blocked_calls = [
            ("PUT", f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1/records/rec1"),
            ("PATCH", f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1/records/rec1"),
            ("DELETE", f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1/records/rec1"),
            ("POST", f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1/records"),
            ("POST", f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1/records/batch_create"),
            ("POST", f"{BitableClient.BASE_URL}/apps/app1/tables"),
            ("POST", f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1/fields"),
            ("GET", f"{BitableClient.BASE_URL}/apps/app1/tables/../tables"),
            ("GET", f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1%2f..%2frecords/fields"),
            ("GET", f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1%2e%2e/fields"),
            ("GET", f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1%5c/fields"),
            ("GET", "https://evil.example.com/open-apis/bitable/v1/apps/app1/tables"),
        ]
        for method, url in blocked_calls:
            with self.assertRaises(ReadOnlyViolationError, msg=f"Expected block for {method} {url}"):
                client._request(method, url)
        self.assertEqual(len(transport.calls), 0)

        with self.assertRaises(BitableConfigurationError):
            BitableClient(lambda: "tok", base_url="http://open.feishu.cn/open-apis/bitable/v1")
        with self.assertRaises(BitableConfigurationError):
            BitableClient(lambda: "tok", base_url="file:///tmp/bitable", allow_insecure_http=True)
        for bad_id in ("", "../etc", "tbl/1", "tbl?a=1", "tbl 1"):
            with self.assertRaises(BitableConfigurationError):
                client.list_fields("app1", bad_id)
            with self.assertRaises(BitableConfigurationError):
                client.list_tables(bad_id)

    def test_bitable_client_rate_limit_retry_and_pacing(self) -> None:
        """Intent: Verify TokenBucketRateLimiter pacing plus 429 X-RateLimit-Reset, 1254290, and 503 retries."""
        clock = _FakeClock(500.0)
        sleeps: list[float] = []

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            clock.advance(seconds)

        limiter = TokenBucketRateLimiter(rate_per_second=10.0, capacity=1.0, clock=clock, sleeper=fake_sleep)
        self.assertEqual(limiter.acquire(), 0.0)
        waited = limiter.acquire()
        self.assertAlmostEqual(waited, 0.1, places=6)
        self.assertEqual(len(sleeps), 1)

        retry_sleeps: list[float] = []
        transport = _QueuedTransport([
            HttpResponse(status=429, headers={"x-ratelimit-reset": "2.5"}, body=b"{}"),
            HttpResponse(status=429, headers={"X-RateLimit-Reset": "1700000010"}, body=b"{}"),
            _json_response({"code": 1254290, "msg": "rate limit"}),
            HttpResponse(status=503, headers={}, body=b"unavailable"),
            UpstreamTransportError("connection reset"),
            _json_response({"code": 0, "data": {"items": [{"field_id": "fld_1"}], "has_more": False}}),
        ])
        client = BitableClient(
            lambda: "tok-live",
            limiter=TokenBucketRateLimiter(rate_per_second=1000.0, capacity=10.0),
            max_retries=5,
            sleeper=retry_sleeps.append,
            wall_clock=lambda: 1700000000.0,
            rng=lambda low, high: min(high, 0.1),
            transport=transport,
        )
        fields = client.list_fields("app_1", "tbl_1")
        self.assertEqual(fields, [{"field_id": "fld_1"}])
        self.assertEqual(len(retry_sleeps), 5)
        self.assertAlmostEqual(retry_sleeps[0], 2.6, places=6)
        self.assertAlmostEqual(retry_sleeps[1], 10.1, places=6)

        exhaust_transport = _QueuedTransport([
            HttpResponse(status=503, headers={}, body=b"err"),
            HttpResponse(status=503, headers={}, body=b"err"),
        ])
        exhaust_client = BitableClient(
            lambda: "tok",
            max_retries=1,
            sleeper=lambda _: None,
            rng=lambda _a, _b: 0.0,
            transport=exhaust_transport,
        )
        with self.assertRaises(UpstreamPayloadError):
            exhaust_client.list_tables("app_1")

    def test_bitable_client_pagination_cycles_and_malformed_payloads(self) -> None:
        """Intent: Verify multi-page pagination, cycle/max_pages guards, and fail-closed payload checks."""
        transport = _QueuedTransport([
            _json_response({"code": 0, "data": {"items": [{"table_id": "t1"}], "has_more": True, "page_token": "p+2"}}),
            _json_response({"code": 0, "data": {"items": [{"table_id": "t2"}], "has_more": False}}),
            _json_response({"code": 0, "data": {"items": [{"record_id": "r1"}], "has_more": True, "page_token": "rp=2"}}),
            _json_response({"code": 0, "data": {"items": [{"record_id": "r2"}], "has_more": False}}),
        ])
        client = BitableClient(lambda: "tok", transport=transport)
        tables = client.list_tables("app_ok", page_size=1)
        self.assertEqual([t["table_id"] for t in tables], ["t1", "t2"])
        self.assertIn("page_token=p%2B2", transport.calls[1][1])

        recs = client.search_records(
            "app_ok",
            "tbl_ok",
            page_size=1,
            filter_expr={"conjunction": "and", "conditions": []},
            field_names=["SourceID"],
        )
        self.assertEqual([r["record_id"] for r in recs], ["r1", "r2"])
        sent_body = json.loads((transport.calls[2][3] or b"{}").decode("utf-8"))
        self.assertEqual(sent_body["field_names"], ["SourceID"])
        self.assertEqual(sent_body["automatic_fields"], True)

        cycle_client = BitableClient(
            lambda: "tok",
            transport=_QueuedTransport([
                _json_response({"code": 0, "data": {"items": [], "has_more": True, "page_token": "dup"}}),
                _json_response({"code": 0, "data": {"items": [], "has_more": True, "page_token": "dup"}}),
            ]),
        )
        with self.assertRaises(PaginationLoopError):
            cycle_client.list_fields("app_1", "tbl_1")

        empty_tok_client = BitableClient(
            lambda: "tok",
            transport=_QueuedTransport([
                _json_response({"code": 0, "data": {"items": [], "has_more": True, "page_token": ""}}),
            ]),
        )
        with self.assertRaises(PaginationLoopError):
            empty_tok_client.search_records("app_1", "tbl_1")

        cap_client = BitableClient(
            lambda: "tok",
            max_pages=1,
            transport=_QueuedTransport([
                _json_response({"code": 0, "data": {"items": [], "has_more": True, "page_token": "next"}}),
            ]),
        )
        with self.assertRaises(PaginationLoopError):
            cap_client.list_tables("app_1")

        malformed_responses = [
            HttpResponse(status=403, headers={}, body=b"{}"),
            HttpResponse(status=200, headers={}, body=b"invalid-json"),
            _json_response(["not-a-dict"]),
            _json_response({"data": {}}),
            _json_response({"code": False, "data": {}}),
            _json_response({"code": 1254001, "msg": "permission denied"}),
            _json_response({"code": 0, "data": ["not-a-dict"]}),
            _json_response({"code": 0, "data": {"items": "not-a-list"}}),
        ]
        for bad_resp in malformed_responses:
            bad_client = BitableClient(lambda: "tok", transport=_QueuedTransport([bad_resp]))
            with self.assertRaises(UpstreamPayloadError):
                bad_client.list_fields("app_1", "tbl_1")


if __name__ == "__main__":
    unittest.main()
