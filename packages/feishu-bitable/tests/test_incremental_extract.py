from __future__ import annotations

import datetime as dt
import json
import random
import tempfile
import unittest
import urllib.parse
from pathlib import Path
from typing import Any, Mapping

from feishu_bitable_kit import (
    BitableClient,
    BitableConfigurationError,
    DateWindow,
    FeishuBitableSourceAdapter,
    FieldBinding,
    FieldBindingRegistry,
    FieldUnpacker,
    HttpResponse,
    IncrementalExtractResult,
    LocalJsonSourceAdapter,
    MixedDateParser,
    PaginationLoopError,
    SchemaContractError,
    TableExtractStats,
    TableSnapshot,
    TableSyncSpec,
    TokenBucketRateLimiter,
    WindowLimitExceededError,
    build_empty_field_filter,
    build_exact_date_window_filter,
    build_month_filter,
    build_single_exact_date_filter,
)

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
_EPOCH_UTC = dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc)


def _ms_utc8(iso_date: str, *, hour: int = 0, minute: int = 0) -> int:
    d = dt.date.fromisoformat(iso_date)
    return int(
        (dt.datetime(d.year, d.month, d.day, hour, minute, 0, tzinfo=TZ_UTC8) - _EPOCH_UTC)
        // dt.timedelta(milliseconds=1)
    )


def _ok_resp(data: dict[str, Any]) -> HttpResponse:
    return HttpResponse(
        status=200,
        headers={"Content-Type": "application/json"},
        body=json.dumps({"code": 0, "data": data}, ensure_ascii=False).encode("utf-8"),
    )


class _QueuedTransport:
    def __init__(self, responses: list[HttpResponse]) -> None:
        self._responses = list(responses)
        self.calls: list[tuple[str, str, dict[str, str], dict[str, Any] | None]] = []

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        parsed_body = json.loads(body.decode("utf-8")) if body is not None else None
        self.calls.append((method, url, dict(headers or {}), parsed_body))
        if not self._responses:
            raise AssertionError(f"Unexpected HTTP call: {method} {url}")
        return self._responses.pop(0)


class _InMemoryBitableServerTransport:
    """Deterministic fake Bitable OpenAPI transport evaluating filter expressions & pagination."""

    def __init__(
        self,
        fields_by_table: Mapping[str, list[dict[str, Any]]],
        records_by_table: Mapping[str, list[dict[str, Any]]],
        *,
        default_page_size: int = 500,
    ) -> None:
        self._fields = {k: list(v) for k, v in fields_by_table.items()}
        self._records = {k: list(v) for k, v in records_by_table.items()}
        self._default_page_size = default_page_size
        self.requests: list[tuple[str, str, dict[str, Any] | None]] = []
        self._cursor_tokens: dict[str, tuple[list[dict[str, Any]], int]] = {}
        self._token_seq = 0

    @staticmethod
    def _eval_condition(rec: Mapping[str, Any], cond: Mapping[str, Any], field_types: Mapping[str, int]) -> bool:
        field_name = str(cond["field_name"])
        op = str(cond["operator"])
        val_list = list(cond.get("value") or [])
        cell = (rec.get("fields") or {}).get(field_name)

        if op == "isEmpty":
            return cell is None or cell == "" or (isinstance(cell, str) and not cell.strip()) or cell == []

        if cell is None or cell == "":
            return False

        ftype = field_types.get(field_name, 1)
        if len(val_list) == 2 and val_list[0] == "ExactDate":
            target_ms = int(val_list[1])
            iso = MixedDateParser.parse(cell).iso_date
            if iso is None:
                return False
            cell_ms = _ms_utc8(iso)
            if op == "isGreater":
                return cell_ms > target_ms
            if op == "isLess":
                return cell_ms < target_ms
            if op == "is":
                return cell_ms == target_ms
            raise AssertionError(f"Unsupported ExactDate operator: {op}")

        if op == "is" and len(val_list) == 1:
            unpacked = FieldUnpacker.unpack(ftype, cell)
            return str(unpacked or "").strip() == str(val_list[0])

        raise AssertionError(f"Unsupported filter condition: {cond}")

    def _matches_filter(
        self,
        rec: Mapping[str, Any],
        filter_expr: Mapping[str, Any] | None,
        field_types: Mapping[str, int],
    ) -> bool:
        if filter_expr is None:
            return True
        conj = filter_expr.get("conjunction", "and")
        conds = filter_expr.get("conditions") or []
        if not conds:
            return True
        results = [self._eval_condition(rec, c, field_types) for c in conds]
        if conj == "and":
            return all(results)
        if conj == "or":
            return any(results)
        raise AssertionError(f"Unsupported conjunction: {conj}")

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        parsed_body = json.loads(body.decode("utf-8")) if body is not None else None
        self.requests.append((method, url, parsed_body))

        split = urllib.parse.urlsplit(url)
        parts = [p for p in split.path.split("/") if p]
        tbl_idx = parts.index("tables") + 1
        table_id = parts[tbl_idx]
        tail = "/".join(parts[tbl_idx + 1 :])
        qs = urllib.parse.parse_qs(split.query)

        if method == "GET" and tail == "fields":
            return _ok_resp({"items": self._fields[table_id], "has_more": False})

        if method == "POST" and tail == "records/search":
            page_size = int(qs.get("page_size", [str(self._default_page_size)])[0])
            page_token = qs.get("page_token", [None])[0]
            if page_token is not None:
                matched, offset = self._cursor_tokens[page_token]
            else:
                field_types = {
                    str(f.get("field_name") or ""): int(f.get("type") or 1)
                    for f in self._fields[table_id]
                }
                filter_expr = (parsed_body or {}).get("filter")
                matched = [
                    r for r in self._records[table_id] if self._matches_filter(r, filter_expr, field_types)
                ]
                offset = 0

            effective_page_size = min(page_size, self._default_page_size)
            page_items = matched[offset : offset + effective_page_size]
            next_offset = offset + len(page_items)
            has_more = next_offset < len(matched)
            data: dict[str, Any] = {"items": page_items, "has_more": has_more}
            if has_more:
                self._token_seq += 1
                tok = f"tok_{self._token_seq}"
                self._cursor_tokens[tok] = (matched, next_offset)
                data["page_token"] = tok
            return _ok_resp(data)

        raise AssertionError(f"Unexpected route: {method} {url}")


def _build_orders_registry(*, date_contract: str = "CRITICAL") -> tuple[FieldBindingRegistry, dict[str, str]]:
    reg = FieldBindingRegistry([
        FieldBinding("tbl_ord", "fld_sid", "SourceID", 1, "CRITICAL", "source_key", table_slug="orders"),
        FieldBinding("tbl_ord", "fld_amt", "Amount", 2, "CRITICAL", "amount", table_slug="orders"),
        FieldBinding("tbl_ord", "fld_dt", "OrderDate", 5, date_contract, "order_date", table_slug="orders"),
        FieldBinding("tbl_ord", "fld_mo", "BillingMonth", 1, "OPTIONAL", "billing_month", table_slug="orders"),
    ])
    return reg, {"orders": "tbl_ord"}


class IncrementalExtractTests(unittest.TestCase):
    def test_filter_builders_exact_structure_utc8_ms_and_fail_closed(self) -> None:
        """Intent: Verify date/single/empty/month filter payloads use UTC+8 midnight ms and reject invalid inputs."""
        win_filter = build_exact_date_window_filter("OrderDate", "2025-10-15", "2025-10-16")
        self.assertEqual(
            win_filter,
            {
                "conjunction": "and",
                "conditions": [
                    {
                        "field_name": "OrderDate",
                        "operator": "isGreater",
                        "value": ["ExactDate", str(_ms_utc8("2025-10-14"))],
                    },
                    {
                        "field_name": "OrderDate",
                        "operator": "isLess",
                        "value": ["ExactDate", str(_ms_utc8("2025-10-17"))],
                    },
                ],
            },
        )
        self.assertEqual(win_filter["conditions"][0]["value"][1], "1760371200000")
        self.assertEqual(win_filter["conditions"][1]["value"][1], "1760630400000")

        single_filter = build_single_exact_date_filter("OrderDate", "2025-10-15")
        self.assertEqual(
            single_filter,
            {
                "conjunction": "and",
                "conditions": [
                    {
                        "field_name": "OrderDate",
                        "operator": "is",
                        "value": ["ExactDate", "1760457600000"],
                    }
                ],
            },
        )

        self.assertEqual(
            build_empty_field_filter("OrderDate"),
            {
                "conjunction": "and",
                "conditions": [
                    {"field_name": "OrderDate", "operator": "isEmpty", "value": []}
                ],
            },
        )

        self.assertEqual(
            build_month_filter("BillingMonth", ["2026-12", "2026-10", "2026-10"]),
            {
                "conjunction": "or",
                "conditions": [
                    {"field_name": "BillingMonth", "operator": "is", "value": ["2026-10"]},
                    {"field_name": "BillingMonth", "operator": "is", "value": ["2026-12"]},
                ],
            },
        )

        for bad_call in (
            lambda: build_exact_date_window_filter("", "2026-10-01", "2026-10-02"),
            lambda: build_exact_date_window_filter("   ", "2026-10-01", "2026-10-02"),
            lambda: build_exact_date_window_filter("OrderDate", "2026/10/01", "2026-10-02"),
            lambda: build_exact_date_window_filter("OrderDate", "2026-02-30", "2026-03-01"),
            lambda: build_exact_date_window_filter("OrderDate", "2026-10-10", "2026-10-05"),
            lambda: build_single_exact_date_filter("OrderDate", "2026-10-1"),
            lambda: build_empty_field_filter(""),
            lambda: build_month_filter("BillingMonth", []),
            lambda: build_month_filter("BillingMonth", "2026-10"),  # type: ignore[arg-type]
            lambda: build_month_filter("BillingMonth", ["2026-13"]),
            lambda: build_month_filter("BillingMonth", ["2026-00"]),
            lambda: build_month_filter("", ["2026-10"]),
        ):
            with self.assertRaises(BitableConfigurationError):
                bad_call()

    def test_date_window_and_sync_spec_validation_and_split_chunks(self) -> None:
        """Intent: Verify DateWindow month derivation, split_chunks boundaries, and TableSyncSpec validation."""
        cross_year = DateWindow("2025-12-20", "2026-02-05")
        self.assertEqual(cross_year.months, ("2025-12", "2026-01", "2026-02"))

        chunks_15 = cross_year.split_chunks(15)
        self.assertEqual(
            [(c.start_date, c.end_date) for c in chunks_15],
            [
                ("2025-12-20", "2026-01-03"),
                ("2026-01-04", "2026-01-18"),
                ("2026-01-19", "2026-02-02"),
                ("2026-02-03", "2026-02-05"),
            ],
        )

        self.assertEqual(
            [(c.start_date, c.end_date) for c in DateWindow("2026-02-28", "2026-02-28").split_chunks(7)],
            [("2026-02-28", "2026-02-28")],
        )
        self.assertEqual(
            [(c.start_date, c.end_date) for c in DateWindow("2026-01-01", "2026-01-10").split_chunks(5)],
            [("2026-01-01", "2026-01-05"), ("2026-01-06", "2026-01-10")],
        )
        self.assertEqual(
            [(c.start_date, c.end_date) for c in DateWindow("2024-02-27", "2024-03-02").split_chunks(2)],
            [("2024-02-27", "2024-02-28"), ("2024-02-29", "2024-03-01"), ("2024-03-02", "2024-03-02")],
        )

        explicit_win = DateWindow("2026-10-01", "2026-10-31", months=("2026-11", "2026-10", "2026-10"))
        self.assertEqual(explicit_win.months, ("2026-10", "2026-11"))

        with self.assertRaises(BitableConfigurationError):
            DateWindow("2026-10-10", "2026-10-01")
        with self.assertRaises(BitableConfigurationError):
            DateWindow("2026-10-01", "2026-10-10").split_chunks(0)
        with self.assertRaises(BitableConfigurationError):
            DateWindow("2026-10-01", "2026-10-10").split_chunks(True)  # type: ignore[arg-type]

        for bad_spec in (
            lambda: TableSyncSpec(""),
            lambda: TableSyncSpec("orders", strategy="UNKNOWN"),  # type: ignore[arg-type]
            lambda: TableSyncSpec("orders", overlap_days=-1),
            lambda: TableSyncSpec("orders", overlap_days=True),  # type: ignore[arg-type]
            lambda: TableSyncSpec("orders", max_window_days=0),
            lambda: TableSyncSpec("orders", max_window_days=False),  # type: ignore[arg-type]
            lambda: TableSyncSpec("orders", max_records_per_window=0),
            lambda: TableSyncSpec("orders", max_records_per_window=True),  # type: ignore[arg-type]
            lambda: TableSyncSpec("orders", refresh_months_lookback=0),
            lambda: TableSyncSpec("orders", max_pages_per_window=0),
            lambda: TableSyncSpec("orders", max_pages_per_window=True),  # type: ignore[arg-type]
            lambda: TableSyncSpec("orders", include_empty_cursor="yes"),  # type: ignore[arg-type]
            lambda: TableSyncSpec("orders", cursor_canonical_column="   "),
        ):
            with self.assertRaises(BitableConfigurationError):
                bad_spec()

    def test_client_search_records_window_limits_and_meta(self) -> None:
        """Intent: Verify max_records and max_pages fail closed with WindowLimitExceededError without truncation."""
        ok_transport = _QueuedTransport([
            _ok_resp({"items": [{"record_id": "r1"}, {"record_id": "r2"}], "has_more": True, "page_token": "p2"}),
            _ok_resp({"items": [{"record_id": "r3"}], "has_more": False}),
        ])
        client = BitableClient(
            lambda: "tok",
            limiter=TokenBucketRateLimiter(1000.0, 10.0),
            transport=ok_transport,
        )
        items, pages = client.search_records_with_meta("app1", "tbl1", max_pages=2, max_records=3)
        self.assertEqual([r["record_id"] for r in items], ["r1", "r2", "r3"])
        self.assertEqual(pages, 2)

        eq_more_transport = _QueuedTransport([
            _ok_resp({"items": [{"record_id": "r1"}, {"record_id": "r2"}], "has_more": True, "page_token": "p2"}),
        ])
        eq_client = BitableClient(
            lambda: "tok",
            limiter=TokenBucketRateLimiter(1000.0, 10.0),
            transport=eq_more_transport,
        )
        with self.assertRaises(WindowLimitExceededError) as ctx_eq:
            eq_client.search_records("app1", "tbl1", max_records=2)
        self.assertIsInstance(ctx_eq.exception, PaginationLoopError)
        self.assertEqual(ctx_eq.exception.pages_fetched, 1)
        self.assertEqual(len(eq_more_transport.calls), 1)

        over_transport = _QueuedTransport([
            _ok_resp({"items": [{"record_id": "r1"}], "has_more": True, "page_token": "p2"}),
            _ok_resp({"items": [{"record_id": "r2"}, {"record_id": "r3"}], "has_more": False}),
        ])
        over_client = BitableClient(
            lambda: "tok",
            limiter=TokenBucketRateLimiter(1000.0, 10.0),
            transport=over_transport,
        )
        with self.assertRaises(WindowLimitExceededError) as ctx_over:
            over_client.search_records("app1", "tbl1", max_records=2)
        self.assertEqual(ctx_over.exception.pages_fetched, 2)

        page_cap_transport = _QueuedTransport([
            _ok_resp({"items": [{"record_id": "r1"}], "has_more": True, "page_token": "p2"}),
        ])
        page_cap_client = BitableClient(
            lambda: "tok",
            limiter=TokenBucketRateLimiter(1000.0, 10.0),
            transport=page_cap_transport,
        )
        with self.assertRaises(WindowLimitExceededError) as ctx_pg:
            page_cap_client.search_records("app1", "tbl1", max_pages=1)
        self.assertIsInstance(ctx_pg.exception, PaginationLoopError)
        self.assertEqual(ctx_pg.exception.pages_fetched, 1)

        for bad_kwargs in (
            {"max_pages": 0},
            {"max_pages": -1},
            {"max_pages": True},
            {"max_records": 0},
            {"max_records": False},
        ):
            with self.assertRaises(BitableConfigurationError):
                client.search_records("app1", "tbl1", **bad_kwargs)  # type: ignore[arg-type]

    def test_feishu_adapter_incremental_date_window_overshoot_empty_and_rename(self) -> None:
        """Intent: Verify renamed cursor resolution, +/-1 day overshoot trimming, single isEmpty query, and stats."""
        reg, slug_map = _build_orders_registry()
        live_fields = [
            {"field_id": "fld_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_amt", "field_name": "Amount", "type": 2},
            {"field_id": "fld_dt_stale", "field_name": "OrderDate", "type": 1},
            {"field_id": "fld_dt", "field_name": "LiveOrderDate", "type": 5},
            {"field_id": "fld_mo", "field_name": "BillingMonth", "type": 1},
        ]
        records = [
            {"record_id": "r_before", "last_modified_time": 100, "fields": {"SourceID": "ORD-0", "Amount": 5.0, "LiveOrderDate": _ms_utc8("2026-10-09")}},
            {"record_id": "r_in_1", "last_modified_time": 100, "fields": {"SourceID": "ORD-1", "Amount": 10.0, "LiveOrderDate": _ms_utc8("2026-10-10")}},
            {"record_id": "r_in_2", "last_modified_time": 100, "fields": {"SourceID": "ORD-2", "Amount": 20.0, "LiveOrderDate": _ms_utc8("2026-10-12")}},
            {"record_id": "r_in_2", "last_modified_time": 250, "fields": {"SourceID": "ORD-2", "Amount": 25.0, "LiveOrderDate": _ms_utc8("2026-10-15")}},
            {"record_id": "r_after", "last_modified_time": 100, "fields": {"SourceID": "ORD-3", "Amount": 30.0, "LiveOrderDate": _ms_utc8("2026-10-16")}},
            {"record_id": "r_empty", "last_modified_time": 100, "fields": {"SourceID": "ORD-4", "Amount": 40.0, "LiveOrderDate": None}},
        ]
        transport = _InMemoryBitableServerTransport({"tbl_ord": live_fields}, {"tbl_ord": records}, default_page_size=2)
        client = BitableClient(
            lambda: "tok",
            limiter=TokenBucketRateLimiter(1000.0, 10.0),
            transport=transport,
        )
        adapter = FeishuBitableSourceAdapter(client, "app_1", reg, slug_map)
        spec = TableSyncSpec(
            table_slug="orders",
            strategy="INCREMENTAL_DATE_WINDOW",
            cursor_canonical_column="order_date",
            include_empty_cursor=True,
        )
        window = DateWindow("2026-10-11", "2026-10-15")
        result = adapter.extract_tables_incremental(
            ["orders"],
            sync_specs={"orders": spec},
            windows={"orders": window},
        )
        self.assertIsInstance(result, IncrementalExtractResult)
        snap = result.snapshots["orders"]
        self.assertIsInstance(snap, TableSnapshot)
        self.assertEqual([r["fields"]["SourceID"] for r in snap.records], ["ORD-2", "ORD-4"])
        self.assertEqual(snap.records[0]["fields"]["Amount"], 25.0)

        stats = result.stats_by_table["orders"]
        self.assertEqual(snap.extract_stats, stats)
        self.assertEqual(stats.strategy, "INCREMENTAL_DATE_WINDOW")
        self.assertEqual(stats.empty_cursor_records, 1)
        self.assertEqual(stats.max_observed_cursor, "2026-10-15")
        self.assertFalse(stats.used_fallback_full)
        self.assertEqual(stats.to_dict()["max_observed_cursor"], "2026-10-15")

        search_bodies = [req[2] for req in transport.requests if req[0] == "POST"]
        self.assertEqual(len(search_bodies), 2)
        self.assertEqual(
            search_bodies[0]["filter"],
            build_exact_date_window_filter("LiveOrderDate", "2026-10-11", "2026-10-15"),
        )
        self.assertEqual(search_bodies[1]["filter"], build_empty_field_filter("LiveOrderDate"))

        overshoot_transport = _QueuedTransport([
            _ok_resp({"items": live_fields, "has_more": False}),
            _ok_resp({
                "items": [
                    {"record_id": "ov_lo", "fields": {"SourceID": "OV-LO", "LiveOrderDate": _ms_utc8("2026-10-10")}},
                    {"record_id": "ok_mid", "fields": {"SourceID": "OK-1", "LiveOrderDate": _ms_utc8("2026-10-12")}},
                    {"record_id": "ov_hi", "fields": {"SourceID": "OV-HI", "LiveOrderDate": _ms_utc8("2026-10-16")}},
                ],
                "has_more": False,
            }),
        ])
        overshoot_adapter = FeishuBitableSourceAdapter(
            BitableClient(lambda: "tok", limiter=TokenBucketRateLimiter(1000.0, 10.0), transport=overshoot_transport),
            "app_1",
            reg,
            slug_map,
        )
        spec_no_empty = TableSyncSpec(
            table_slug="orders",
            strategy="INCREMENTAL_DATE_WINDOW",
            cursor_canonical_column="order_date",
            include_empty_cursor=False,
        )
        ov_res = overshoot_adapter.extract_tables_incremental(
            ["orders"],
            sync_specs={"orders": spec_no_empty},
            windows={"orders": DateWindow("2026-10-11", "2026-10-15")},
        )
        self.assertEqual([r["fields"]["SourceID"] for r in ov_res.snapshots["orders"].records], ["OK-1"])
        self.assertEqual(ov_res.stats_by_table["orders"].records_fetched, 3)
        self.assertEqual(ov_res.stats_by_table["orders"].empty_cursor_records, 0)
        self.assertEqual(len(overshoot_transport.calls), 2)

    def test_feishu_adapter_adaptive_bisection_leaf_fallback_and_fail_closed(self) -> None:
        """Intent: Verify adaptive date bisection, single-day ExactDate leaf fallback, and fail-closed overflow."""
        reg, slug_map = _build_orders_registry()
        live_fields = [
            {"field_id": "fld_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_amt", "field_name": "Amount", "type": 2},
            {"field_id": "fld_dt", "field_name": "OrderDate", "type": 5},
        ]

        dense_records = [
            {"record_id": f"r_{day}_{i}", "last_modified_time": 100, "fields": {"SourceID": f"S-{day}-{i}", "Amount": 1.0, "OrderDate": _ms_utc8(f"2026-10-{day:02d}")}}
            for day in range(1, 7)
            for i in range(1)
        ]
        transport = _InMemoryBitableServerTransport({"tbl_ord": live_fields}, {"tbl_ord": dense_records}, default_page_size=2)
        adapter = FeishuBitableSourceAdapter(
            BitableClient(lambda: "tok", limiter=TokenBucketRateLimiter(1000.0, 10.0), transport=transport),
            "app_1",
            reg,
            slug_map,
        )
        res = adapter.extract_tables_incremental(
            ["orders"],
            sync_specs={
                "orders": TableSyncSpec(
                    table_slug="orders",
                    strategy="INCREMENTAL_DATE_WINDOW",
                    cursor_canonical_column="order_date",
                    include_empty_cursor=False,
                    max_records_per_window=2,
                )
            },
            windows={"orders": DateWindow("2026-10-01", "2026-10-06")},
        )
        self.assertEqual(len(res.snapshots["orders"].records), 6)
        self.assertGreater(res.stats_by_table["orders"].bisected_windows, 0)

        leaf_records = [
            {"record_id": "a1", "fields": {"SourceID": "A1", "OrderDate": _ms_utc8("2026-10-04")}},
            {"record_id": "a2", "fields": {"SourceID": "A2", "OrderDate": _ms_utc8("2026-10-04")}},
            {"record_id": "b1", "fields": {"SourceID": "B1", "OrderDate": _ms_utc8("2026-10-05")}},
            {"record_id": "b2", "fields": {"SourceID": "B2", "OrderDate": _ms_utc8("2026-10-05")}},
            {"record_id": "c1", "fields": {"SourceID": "C1", "OrderDate": _ms_utc8("2026-10-06")}},
            {"record_id": "c2", "fields": {"SourceID": "C2", "OrderDate": _ms_utc8("2026-10-06")}},
        ]
        leaf_transport = _QueuedTransport([
            _ok_resp({"items": live_fields, "has_more": False}),
            _ok_resp({"items": leaf_records[:4], "has_more": False}),
            _ok_resp({"items": [leaf_records[2], leaf_records[3]], "has_more": False}),
        ])
        leaf_adapter = FeishuBitableSourceAdapter(
            BitableClient(lambda: "tok", limiter=TokenBucketRateLimiter(1000.0, 10.0), transport=leaf_transport),
            "app_1",
            reg,
            slug_map,
        )
        leaf_res = leaf_adapter.extract_tables_incremental(
            ["orders"],
            sync_specs={
                "orders": TableSyncSpec(
                    table_slug="orders",
                    strategy="INCREMENTAL_DATE_WINDOW",
                    cursor_canonical_column="order_date",
                    include_empty_cursor=False,
                    max_records_per_window=3,
                )
            },
            windows={"orders": DateWindow("2026-10-05", "2026-10-05")},
        )
        self.assertEqual([r["fields"]["SourceID"] for r in leaf_res.snapshots["orders"].records], ["B1", "B2"])
        self.assertEqual(
            leaf_transport.calls[2][3]["filter"],
            build_single_exact_date_filter("OrderDate", "2026-10-05"),
        )

        fail_transport = _QueuedTransport([
            _ok_resp({"items": live_fields, "has_more": False}),
            _ok_resp({"items": leaf_records[:4], "has_more": False}),
            _ok_resp({"items": leaf_records[:4], "has_more": False}),
        ])
        fail_adapter = FeishuBitableSourceAdapter(
            BitableClient(lambda: "tok", limiter=TokenBucketRateLimiter(1000.0, 10.0), transport=fail_transport),
            "app_1",
            reg,
            slug_map,
        )
        with self.assertRaises(WindowLimitExceededError):
            fail_adapter.extract_tables_incremental(
                ["orders"],
                sync_specs={
                    "orders": TableSyncSpec(
                        table_slug="orders",
                        strategy="INCREMENTAL_DATE_WINDOW",
                        cursor_canonical_column="order_date",
                        include_empty_cursor=False,
                        max_records_per_window=3,
                    )
                },
                windows={"orders": DateWindow("2026-10-05", "2026-10-05")},
            )

        page_bisect_transport = _InMemoryBitableServerTransport(
            {"tbl_ord": live_fields},
            {"tbl_ord": dense_records},
            default_page_size=2,
        )
        page_bisect_adapter = FeishuBitableSourceAdapter(
            BitableClient(lambda: "tok", limiter=TokenBucketRateLimiter(1000.0, 10.0), transport=page_bisect_transport),
            "app_1",
            reg,
            slug_map,
        )
        page_bisect_res = page_bisect_adapter.extract_tables_incremental(
            ["orders"],
            sync_specs={
                "orders": TableSyncSpec(
                    table_slug="orders",
                    strategy="INCREMENTAL_DATE_WINDOW",
                    cursor_canonical_column="order_date",
                    include_empty_cursor=False,
                    max_pages_per_window=1,
                )
            },
            windows={"orders": DateWindow("2026-10-01", "2026-10-06")},
        )
        self.assertEqual(len(page_bisect_res.snapshots["orders"].records), 6)
        self.assertGreater(page_bisect_res.stats_by_table["orders"].bisected_windows, 0)

    def test_feishu_adapter_monthly_full_refresh_and_split(self) -> None:
        """Intent: Verify MONTHLY_FULL_REFRESH multi-month query, per-month split on limit, and single-month fail-closed."""
        reg, slug_map = _build_orders_registry()
        live_fields = [
            {"field_id": "fld_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_amt", "field_name": "Amount", "type": 2},
            {"field_id": "fld_dt", "field_name": "OrderDate", "type": 5},
            {"field_id": "fld_mo", "field_name": "BillingMonth", "type": 1},
        ]
        records = [
            {"record_id": "m1", "fields": {"SourceID": "M-1", "Amount": 10, "BillingMonth": "2026-10"}},
            {"record_id": "m2", "fields": {"SourceID": "M-2", "Amount": 20, "BillingMonth": "2026-10"}},
            {"record_id": "m3", "fields": {"SourceID": "M-3", "Amount": 30, "BillingMonth": "2026-11"}},
            {"record_id": "m4", "fields": {"SourceID": "M-4", "Amount": 40, "BillingMonth": "2026-12"}},
            {"record_id": "m_out", "fields": {"SourceID": "M-OUT", "Amount": 50, "BillingMonth": "2026-09"}},
            {"record_id": "m_empty", "fields": {"SourceID": "M-EMPTY", "Amount": 60, "BillingMonth": ""}},
        ]
        transport = _InMemoryBitableServerTransport({"tbl_ord": live_fields}, {"tbl_ord": records})
        adapter = FeishuBitableSourceAdapter(
            BitableClient(lambda: "tok", limiter=TokenBucketRateLimiter(1000.0, 10.0), transport=transport),
            "app_1",
            reg,
            slug_map,
        )
        res = adapter.extract_tables_incremental(
            ["orders"],
            sync_specs={
                "orders": TableSyncSpec(
                    table_slug="orders",
                    strategy="MONTHLY_FULL_REFRESH",
                    cursor_canonical_column="billing_month",
                    include_empty_cursor=True,
                    max_records_per_window=2,
                )
            },
            windows={"orders": DateWindow("2026-10-01", "2026-12-31")},
        )
        self.assertEqual(
            [r["fields"]["SourceID"] for r in res.snapshots["orders"].records],
            ["M-1", "M-2", "M-3", "M-4", "M-EMPTY"],
        )
        self.assertEqual(res.stats_by_table["orders"].bisected_windows, 1)
        self.assertEqual(res.stats_by_table["orders"].empty_cursor_records, 1)
        self.assertEqual(res.stats_by_table["orders"].max_observed_cursor, "2026-12")

        with self.assertRaises(WindowLimitExceededError):
            adapter.extract_tables_incremental(
                ["orders"],
                sync_specs={
                    "orders": TableSyncSpec(
                        table_slug="orders",
                        strategy="MONTHLY_FULL_REFRESH",
                        cursor_canonical_column="billing_month",
                        include_empty_cursor=False,
                        max_records_per_window=1,
                    )
                },
                windows={"orders": DateWindow("2026-10-01", "2026-10-31")},
            )

    def test_cursor_field_type_mismatch_and_missing_cursor_behaviors(self) -> None:
        """Intent: Verify non-DateTime cursor fails closed unless allow_unfiltered_fallback=True, and missing CRITICAL vs OPTIONAL cursor."""
        reg_crit, slug_map = _build_orders_registry(date_contract="CRITICAL")
        text_date_fields = [
            {"field_id": "fld_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_amt", "field_name": "Amount", "type": 2},
            {"field_id": "fld_dt", "field_name": "OrderDate", "type": 1},
        ]
        records = [
            {"record_id": "r1", "fields": {"SourceID": "S-1", "Amount": 10, "OrderDate": "2026/10/12"}},
            {"record_id": "r2", "fields": {"SourceID": "S-2", "Amount": 20, "OrderDate": "2026/10/25"}},
        ]
        transport = _InMemoryBitableServerTransport({"tbl_ord": text_date_fields}, {"tbl_ord": records})
        adapter = FeishuBitableSourceAdapter(
            BitableClient(lambda: "tok", limiter=TokenBucketRateLimiter(1000.0, 10.0), transport=transport),
            "app_1",
            reg_crit,
            slug_map,
        )
        win = DateWindow("2026-10-01", "2026-10-15")
        with self.assertRaises(SchemaContractError):
            adapter.extract_tables_incremental(
                ["orders"],
                sync_specs={
                    "orders": TableSyncSpec(
                        table_slug="orders",
                        strategy="INCREMENTAL_DATE_WINDOW",
                        cursor_canonical_column="order_date",
                        allow_unfiltered_fallback=False,
                    )
                },
                windows={"orders": win},
            )

        res_fb = adapter.extract_tables_incremental(
            ["orders"],
            sync_specs={
                "orders": TableSyncSpec(
                    table_slug="orders",
                    strategy="INCREMENTAL_DATE_WINDOW",
                    cursor_canonical_column="order_date",
                    allow_unfiltered_fallback=True,
                )
            },
            windows={"orders": win},
        )
        self.assertEqual([r["fields"]["SourceID"] for r in res_fb.snapshots["orders"].records], ["S-1"])
        self.assertTrue(res_fb.stats_by_table["orders"].used_fallback_full)

        missing_fields = [
            {"field_id": "fld_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_amt", "field_name": "Amount", "type": 2},
        ]
        missing_transport = _InMemoryBitableServerTransport({"tbl_ord": missing_fields}, {"tbl_ord": records})
        crit_missing_adapter = FeishuBitableSourceAdapter(
            BitableClient(lambda: "tok", limiter=TokenBucketRateLimiter(1000.0, 10.0), transport=missing_transport),
            "app_1",
            reg_crit,
            slug_map,
        )
        crit_res = crit_missing_adapter.extract_tables_incremental(
            ["orders"],
            sync_specs={
                "orders": TableSyncSpec(
                    table_slug="orders",
                    strategy="INCREMENTAL_DATE_WINDOW",
                    cursor_canonical_column="order_date",
                )
            },
            windows={"orders": win},
        )
        self.assertEqual(crit_res.snapshots["orders"].records, [])
        self.assertEqual(crit_res.stats_by_table["orders"].pages_fetched, 0)
        self.assertFalse(reg_crit.validate_all_tables({"tbl_ord": crit_res.snapshots["orders"].fields}).passed)

        reg_opt, _ = _build_orders_registry(date_contract="OPTIONAL")
        opt_missing_adapter = FeishuBitableSourceAdapter(
            BitableClient(lambda: "tok", limiter=TokenBucketRateLimiter(1000.0, 10.0), transport=missing_transport),
            "app_1",
            reg_opt,
            slug_map,
        )
        opt_res = opt_missing_adapter.extract_tables_incremental(
            ["orders"],
            sync_specs={
                "orders": TableSyncSpec(
                    table_slug="orders",
                    strategy="INCREMENTAL_DATE_WINDOW",
                    cursor_canonical_column="order_date",
                )
            },
            windows={"orders": win},
        )
        self.assertEqual(len(opt_res.snapshots["orders"].records), 2)
        self.assertTrue(opt_res.stats_by_table["orders"].used_fallback_full)

    def test_local_json_adapter_parity_with_feishu_adapter(self) -> None:
        """Intent: Verify 1:1 parity between LocalJsonSourceAdapter and FeishuBitableSourceAdapter across all strategies."""
        reg, slug_map = _build_orders_registry()
        live_fields = [
            {"field_id": "fld_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_amt", "field_name": "Amount", "type": 2},
            {"field_id": "fld_dt", "field_name": "OrderDate", "type": 5},
            {"field_id": "fld_mo", "field_name": "BillingMonth", "type": 1},
        ]
        records = [
            {"record_id": "r1", "last_modified_time": 100, "fields": {"SourceID": "K1", "Amount": 10.0, "OrderDate": _ms_utc8("2026-10-05"), "BillingMonth": "2026-10"}},
            {"record_id": "r2", "last_modified_time": 200, "fields": {"SourceID": "K1", "Amount": 15.0, "OrderDate": _ms_utc8("2026-10-08"), "BillingMonth": "2026-10"}},
            {"record_id": "r3", "last_modified_time": 100, "fields": {"SourceID": "K2", "Amount": 20.0, "OrderDate": "2026/10/18", "BillingMonth": "2026-10"}},
            {"record_id": "r4", "last_modified_time": 100, "fields": {"SourceID": "K3", "Amount": 30.0, "OrderDate": "2026-11-05", "BillingMonth": "2026-11"}},
            {"record_id": "r5", "last_modified_time": 100, "fields": {"SourceID": "K4", "Amount": 40.0, "OrderDate": None, "BillingMonth": ""}},
        ]
        feishu_adapter = FeishuBitableSourceAdapter(
            BitableClient(
                lambda: "tok",
                limiter=TokenBucketRateLimiter(1000.0, 10.0),
                transport=_InMemoryBitableServerTransport({"tbl_ord": live_fields}, {"tbl_ord": records}),
            ),
            "app_1",
            reg,
            slug_map,
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "orders.json").write_text(
                json.dumps({"table_slug": "orders", "fields": live_fields, "records": records}),
                encoding="utf-8",
            )
            local_adapter = LocalJsonSourceAdapter(root, reg, slug_map)

            configs = [
                (
                    TableSyncSpec("orders", "FULL"),
                    None,
                ),
                (
                    TableSyncSpec("orders", "INCREMENTAL_DATE_WINDOW", cursor_canonical_column="order_date", include_empty_cursor=True),
                    DateWindow("2026-10-06", "2026-10-20"),
                ),
                (
                    TableSyncSpec("orders", "INCREMENTAL_DATE_WINDOW", cursor_canonical_column="order_date", include_empty_cursor=False),
                    DateWindow("2026-10-06", "2026-10-20"),
                ),
                (
                    TableSyncSpec("orders", "MONTHLY_FULL_REFRESH", cursor_canonical_column="billing_month", include_empty_cursor=True),
                    DateWindow("2026-10-01", "2026-10-31"),
                ),
                (
                    TableSyncSpec("orders", "MONTHLY_FULL_REFRESH", cursor_canonical_column="billing_month", include_empty_cursor=False),
                    DateWindow("2026-11-01", "2026-11-30"),
                ),
            ]
            for spec, win in configs:
                f_res = feishu_adapter.extract_tables_incremental(
                    ["orders"], sync_specs={"orders": spec}, windows={"orders": win}
                )
                l_res = local_adapter.extract_tables_incremental(
                    ["orders"], sync_specs={"orders": spec}, windows={"orders": win}
                )
                f_ids = [r["record_id"] for r in f_res.snapshots["orders"].records]
                l_ids = [r["record_id"] for r in l_res.snapshots["orders"].records]
                self.assertEqual(f_ids, l_ids, msg=f"spec={spec}, win={win}")
                self.assertEqual(
                    f_res.stats_by_table["orders"].empty_cursor_records,
                    l_res.stats_by_table["orders"].empty_cursor_records,
                )
                self.assertEqual(
                    f_res.stats_by_table["orders"].max_observed_cursor,
                    l_res.stats_by_table["orders"].max_observed_cursor,
                )

    def test_property_chunking_bisection_dedup_invariance_50_trials(self) -> None:
        """Intent: Deterministic property test across 50 randomized multi-month datasets verifying chunking + bisection + dedup invariance."""
        rng = random.Random(20261214)
        reg, slug_map = _build_orders_registry()
        live_fields = [
            {"field_id": "fld_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_amt", "field_name": "Amount", "type": 2},
            {"field_id": "fld_dt", "field_name": "OrderDate", "type": 5},
        ]
        base_date = dt.date(2026, 1, 1)

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            for trial in range(50):
                num_records = rng.randint(10, 45)
                num_keys = rng.randint(5, 20)
                records: list[dict[str, Any]] = []
                for idx in range(num_records):
                    key_num = rng.randint(1, num_keys)
                    key = f"KEY-{key_num:02d}"
                    mtime = float(rng.randint(1, 5000) * 100 + idx)
                    is_empty = rng.random() < 0.15
                    if is_empty:
                        dt_val: Any = None
                    else:
                        offset = rng.randint(0, 89)
                        iso = (base_date + dt.timedelta(days=offset)).isoformat()
                        dt_val = _ms_utc8(iso, hour=rng.choice([0, 12, 23]))
                    records.append({
                        "record_id": f"rec_{trial}_{key_num:02d}",
                        "last_modified_time": mtime,
                        "fields": {
                            "SourceID": key,
                            "Amount": float(idx),
                            "OrderDate": dt_val,
                        },
                    })

                w_start_off = rng.randint(5, 35)
                w_end_off = w_start_off + rng.randint(0, 45)
                window = DateWindow(
                    (base_date + dt.timedelta(days=w_start_off)).isoformat(),
                    (base_date + dt.timedelta(days=w_end_off)).isoformat(),
                )
                include_empty = rng.choice([True, False])

                expected_by_key: dict[str, tuple[float, str]] = {}
                expected_empty_keys: set[str] = set()
                for rec in records:
                    raw_dt = rec["fields"]["OrderDate"]
                    key = rec["fields"]["SourceID"]
                    mtime = rec["last_modified_time"]
                    if raw_dt is None:
                        in_scope = include_empty
                    else:
                        iso = MixedDateParser.parse(raw_dt).iso_date
                        in_scope = iso is not None and window.start_date <= iso <= window.end_date
                    if not in_scope:
                        continue
                    prev = expected_by_key.get(key)
                    if prev is None or mtime > prev[0]:
                        expected_by_key[key] = (mtime, rec["record_id"])
                        if raw_dt is None:
                            expected_empty_keys.add(key)
                        else:
                            expected_empty_keys.discard(key)

                day_counts: dict[str, int] = {}
                empty_total = 0
                for rec in records:
                    raw_dt = rec["fields"]["OrderDate"]
                    if raw_dt is None:
                        empty_total += 1
                    else:
                        iso = MixedDateParser.parse(raw_dt).iso_date
                        assert iso is not None
                        day_counts[iso] = day_counts.get(iso, 0) + 1
                min_safe_cap = max([1, empty_total, *day_counts.values()])
                max_records_cap = min_safe_cap + rng.randint(0, 4)

                spec = TableSyncSpec(
                    table_slug="orders",
                    strategy="INCREMENTAL_DATE_WINDOW",
                    cursor_canonical_column="order_date",
                    include_empty_cursor=include_empty,
                    max_window_days=rng.randint(1, 15),
                    max_records_per_window=max_records_cap,
                )

                feishu_adapter = FeishuBitableSourceAdapter(
                    BitableClient(
                        lambda: "tok",
                        limiter=TokenBucketRateLimiter(1000.0, 10.0),
                        transport=_InMemoryBitableServerTransport(
                            {"tbl_ord": live_fields},
                            {"tbl_ord": records},
                            default_page_size=rng.randint(1, 4),
                        ),
                    ),
                    "app_1",
                    reg,
                    slug_map,
                )
                f_res = feishu_adapter.extract_tables_incremental(
                    ["orders"], sync_specs={"orders": spec}, windows={"orders": window}
                )

                (tmp_dir / "orders.json").write_text(
                    json.dumps({"table_slug": "orders", "fields": live_fields, "records": records}),
                    encoding="utf-8",
                )
                local_adapter = LocalJsonSourceAdapter(tmp_dir, reg, slug_map)
                l_res = local_adapter.extract_tables_incremental(
                    ["orders"], sync_specs={"orders": spec}, windows={"orders": window}
                )

                f_map = {r["fields"]["SourceID"]: r["record_id"] for r in f_res.snapshots["orders"].records}
                l_map = {r["fields"]["SourceID"]: r["record_id"] for r in l_res.snapshots["orders"].records}
                expected_map = {k: v[1] for k, v in expected_by_key.items()}

                self.assertEqual(f_map, expected_map, msg=f"trial={trial}")
                self.assertEqual(l_map, expected_map, msg=f"trial={trial}")
                self.assertEqual(
                    f_res.stats_by_table["orders"].max_observed_cursor,
                    l_res.stats_by_table["orders"].max_observed_cursor,
                    msg=f"trial={trial}",
                )
                self.assertEqual(
                    f_res.stats_by_table["orders"].empty_cursor_records,
                    len(expected_empty_keys),
                    msg=f"trial={trial}",
                )


if __name__ == "__main__":
    unittest.main()
