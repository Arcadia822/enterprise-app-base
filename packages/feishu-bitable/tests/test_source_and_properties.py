import json
import random
import tempfile
import unittest
from pathlib import Path
from typing import Any, Mapping

from feishu_bitable_kit import (
    BitableClient,
    BitableConfigurationError,
    BindingValidationSummary,
    FeishuBitableSourceAdapter,
    FieldBinding,
    FieldBindingRegistry,
    FieldUnpacker,
    HttpResponse,
    LocalJsonSourceAdapter,
    SchemaContractError,
    SyntheticBitableSourceAdapter,
    TableSnapshot,
    TokenBucketRateLimiter,
    UpstreamPayloadError,
    UpstreamTableSource,
    deduplicate_records,
)


class _RouteTransport:
    """In-memory route-driven HttpTransport recording every request without sockets."""

    def __init__(self, responses: list[HttpResponse]) -> None:
        self._responses = list(responses)
        self.requests: list[tuple[str, str, dict[str, str], bytes | None]] = []

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        self.requests.append((method, url, dict(headers or {}), body))
        if not self._responses:
            raise AssertionError(f"Unexpected transport call: {method} {url}")
        return self._responses.pop(0)


def _ok_resp(data: dict[str, Any]) -> HttpResponse:
    return HttpResponse(
        status=200,
        headers={"Content-Type": "application/json"},
        body=json.dumps({"code": 0, "data": data}, ensure_ascii=False).encode("utf-8"),
    )


def _sample_raw_value_for_type(field_type: int, idx: int) -> tuple[Any, Any]:
    """Return (raw_upstream_value, expected_unpacked_value) independently for each Bitable field type."""
    if field_type == 1:
        return ([{"text": f"TXT-{idx}"}], f"TXT-{idx}")
    if field_type == 2:
        return (f"{1000 + idx}.50", float(f"{1000 + idx}.50"))
    if field_type == 3:
        return ([f"STAGE_{idx % 4}"], f"STAGE_{idx % 4}")
    if field_type == 4:
        return ([f"TAG_{idx % 3}", "CORE"], [f"TAG_{idx % 3}", "CORE"])
    if field_type == 5:
        day = 10 + (idx % 18)
        return (f"2026/10/{day}", f"2026-10-{day}")
    if field_type == 7:
        flag = bool(idx % 2)
        return (1 if flag else 0, flag)
    if field_type == 11:
        return ([{"id": f"ou_{idx}", "name": f"User {idx}"}], [{"id": f"ou_{idx}", "name": f"User {idx}"}])
    if field_type == 17:
        return (
            [{"name": f"doc_{idx}.pdf", "size": 64 + idx, "file_token": f"ft_{idx}"}],
            [{"name": f"doc_{idx}.pdf", "size": 64 + idx, "file_token": f"ft_{idx}"}],
        )
    if field_type == 18:
        return ({"link_record_ids": [f"rec_{idx}"]}, [f"rec_{idx}"])
    if field_type == 19:
        return ({"value": [f"LOOK_{idx}"]}, f"LOOK_{idx}")
    if field_type == 20:
        return ({"value": idx * 2.5}, idx * 2.5)
    raise AssertionError(f"Unexpected field_type={field_type}")


class PropertyAndSourceAdapterTests(unittest.TestCase):
    def test_deduplicate_records_property_invariants_120_trials(self) -> None:
        """Intent: Property test (>=100 trials) for idempotence, precedence, page-split invariance, and mtime dominance."""
        rng = random.Random(20261210)
        for trial in range(120):
            key_count = rng.randint(1, 10)
            records: list[dict[str, Any]] = []
            max_mtime_by_key: dict[str, tuple[float, int]] = {}

            for rec_idx in range(rng.randint(key_count, key_count * 4)):
                key_num = rng.randint(0, key_count - 1)
                key_str = f"KEY-{key_num:02d}"
                mtime = float(rng.randint(100, 9999))
                mode = rec_idx % 4
                if mode == 0:
                    rec = {
                        "record_id": f"rec_{key_num:02d}",
                        "source_id": f"IGNORED-{rec_idx}",
                        "last_modified_time": mtime,
                        "fields": {"SourceID": [{"text": "KEY-"}, {"text": f"{key_num:02d}"}]},
                    }
                elif mode == 1:
                    rec = {
                        "record_id": f"rec_{key_num:02d}",
                        "last_modified_time": mtime,
                        "fields": {"SourceID": key_str},
                    }
                elif mode == 2:
                    rec = {
                        "record_id": f"rec_{key_num:02d}",
                        "source_id": key_str,
                        "last_modified_time": mtime,
                        "fields": {"SourceID": "   "},
                    }
                else:
                    rec = {
                        "record_id": f"rec_{key_num:02d}",
                        "last_modified_time": mtime,
                        "fields": {},
                    }
                records.append(rec)

                prev = max_mtime_by_key.get(f"rec_{key_num:02d}")
                if prev is None or mtime > prev[0]:
                    max_mtime_by_key[f"rec_{key_num:02d}"] = (mtime, rec_idx)

            deduped = deduplicate_records("tbl_prop", records)
            self.assertEqual(deduplicate_records("tbl_prop", deduped), deduped, msg=f"trial={trial}")
            self.assertEqual(len(deduped), len(max_mtime_by_key), msg=f"trial={trial}")

            shuffled = list(records)
            rng.shuffle(shuffled)
            deduped_shuffled = deduplicate_records("tbl_prop", shuffled)
            def _test_key(rec: dict[str, Any]) -> str:
                return str(rec["record_id"])

            by_key_orig = {_test_key(r): r["last_modified_time"] for r in deduped}
            by_key_shuf = {_test_key(r): r["last_modified_time"] for r in deduped_shuffled}
            for k, (expected_max, _) in max_mtime_by_key.items():
                self.assertEqual(by_key_orig[k], expected_max)
                self.assertEqual(by_key_shuf[k], expected_max)

            if len(records) >= 2:
                split = rng.randint(1, len(records) - 1)
                page_a = deduplicate_records("tbl_prop", records[:split])
                page_b = deduplicate_records("tbl_prop", records[split:])
                merged = deduplicate_records("tbl_prop", page_a + page_b)
                self.assertEqual(len(merged), len(deduped))
                self.assertEqual(
                    {_test_key(r): r["last_modified_time"] for r in merged},
                    by_key_orig,
                )

        recs_with_bool = [
            {"record_id": "r1", "last_modified_time": True, "fields": {"SourceID": "S1"}, "v": "first"},
            {"record_id": "r1", "last_modified_time": 500, "fields": {"SourceID": "S1"}, "v": "numeric"},
        ]
        self.assertEqual(deduplicate_records("tbl_x", recs_with_bool)[0]["v"], "numeric")

        # CARBON-S2-020: distinct record_ids sharing a duplicate SourceID must NOT be collapsed before Gate 2.
        distinct_dup_sid = [
            {"record_id": "r1", "last_modified_time": 100, "fields": {"SourceID": "S_DUP"}, "v": "tx1"},
            {"record_id": "r2", "last_modified_time": 200, "fields": {"SourceID": "S_DUP"}, "v": "tx2"},
        ]
        self.assertEqual(len(deduplicate_records("tbl_x", distinct_dup_sid)), 2)

        with self.assertRaises(UpstreamPayloadError):
            deduplicate_records("tbl_x", [{"fields": {"SourceID": "  "}}])
        with self.assertRaises(UpstreamPayloadError):
            deduplicate_records("tbl_x", ["not-a-dict"])  # type: ignore[list-item]

    def test_binding_registry_11x11_matrix_and_fail_closed_construction(self) -> None:
        """Intent: Exhaustively verify 11x11 type compatibility matrix and fail-closed registry construction."""
        all_types = sorted(FieldUnpacker.SUPPORTED_TYPES)
        self.assertEqual(len(all_types), 11)

        for expected_type in all_types:
            for live_type in all_types:
                crit_reg = FieldBindingRegistry([
                    FieldBinding("tbl_m", "fld_c", "CritCol", expected_type, "CRITICAL", "crit_col")
                ])
                live_meta = [{"field_id": "fld_c", "field_name": "CritCol", "type": live_type}]
                if expected_type == live_type:
                    rep = crit_reg.validate_table_fields("tbl_m", live_meta, require_live_type=True)
                    self.assertEqual(rep.warnings, [])
                    self.assertEqual(rep.resolved_columns, {"fld_c": "crit_col"})
                else:
                    with self.assertRaises(SchemaContractError, msg=f"({expected_type} -> {live_type})"):
                        crit_reg.validate_table_fields("tbl_m", live_meta, require_live_type=True)

                    opt_in_reg = FieldBindingRegistry([
                        FieldBinding(
                            "tbl_m",
                            "fld_c",
                            "CritCol",
                            expected_type,
                            "CRITICAL",
                            "crit_col",
                            compatible_field_types=(live_type,),
                        )
                    ])
                    rep_opt_in = opt_in_reg.validate_table_fields("tbl_m", live_meta, require_live_type=True)
                    self.assertEqual(
                        [w.code for w in rep_opt_in.structured_warnings],
                        ["field_type_compatible_drift"],
                    )
                    self.assertEqual(rep_opt_in.live_field_types["fld_c"], live_type)

                opt_reg = FieldBindingRegistry([
                    FieldBinding("tbl_m", "fld_o", "OptCol", expected_type, "OPTIONAL", "opt_col")
                ])
                rep_opt = opt_reg.validate_table_fields(
                    "tbl_m",
                    [{"field_id": "fld_o", "field_name": "OptCol", "type": live_type}],
                    require_live_type=True,
                )
                if expected_type == live_type:
                    self.assertEqual(rep_opt.resolved_columns, {"fld_o": "opt_col"})
                    self.assertEqual(rep_opt.warnings, [])
                else:
                    self.assertEqual(rep_opt.resolved_columns, {})
                    self.assertEqual([w.code for w in rep_opt.structured_warnings], ["optional_field_type_drift"])

        invalid_constructions = [
            [],
            [FieldBinding("", "f1", "N", 1, "CRITICAL", "c1")],
            [FieldBinding("t1", "", "N", 1, "CRITICAL", "c1")],
            [FieldBinding("t1", "f1", "", 1, "CRITICAL", "c1")],
            [FieldBinding("t1", "f1", "N", 1, "CRITICAL", "")],
            [FieldBinding("t1", "f1", "N", 1, "REQUIRED", "c1")],
            [FieldBinding("t1", "f1", "N", 999, "CRITICAL", "c1")],
            [FieldBinding("t1", "f1", "N", True, "CRITICAL", "c1")],  # type: ignore[arg-type]
            [FieldBinding("t1", "f1", "N", 1, "CRITICAL", "c1", compatible_field_types=(999,))],
            [
                FieldBinding("t1", "f1", "N1", 1, "CRITICAL", "c1"),
                FieldBinding("t1", "f1", "N2", 1, "CRITICAL", "c2"),
            ],
            [
                FieldBinding("t1", "f1", "N1", 1, "CRITICAL", "c1"),
                FieldBinding("t1", "f2", "N2", 1, "CRITICAL", "c1"),
            ],
            [
                FieldBinding("t1", "f1", "N1", 1, "CRITICAL", "c1", table_slug="orders"),
                FieldBinding("t2", "f2", "N2", 1, "CRITICAL", "c2", table_slug="orders"),
            ],
        ]
        for bad_bindings in invalid_constructions:
            with self.assertRaises(SchemaContractError):
                FieldBindingRegistry(bad_bindings)

    def test_binding_registry_rename_fuzzing_110_trials_and_projection(self) -> None:
        """Intent: Fuzz live column renames across all 11 types (>=100 trials) and verify lossless projection."""
        rng = random.Random(20261211)
        all_types = sorted(FieldUnpacker.SUPPORTED_TYPES)

        for trial in range(110):
            bindings = [
                FieldBinding("tbl_fuzz", "fld_src", "SourceID", 1, "CRITICAL", "source_key", table_slug="orders"),
            ]
            expected_by_contract_name: dict[str, Any] = {"SourceID": f"ORD-{trial:03d}"}
            expected_by_canonical: dict[str, Any] = {"source_key": f"ORD-{trial:03d}"}
            live_fields: list[dict[str, Any]] = [
                {"field_id": "fld_src", "field_name": f"SourceID_v{trial}", "type": 1},
            ]
            raw_record_fields: dict[str, Any] = {
                f"SourceID_v{trial}": [{"text": f"ORD-{trial:03d}"}],
            }

            selected_types = rng.sample(all_types, k=5)
            for idx, ftype in enumerate(selected_types):
                contract_name = f"Col_{idx}_T{ftype}"
                canonical_name = f"col_{idx}_t{ftype}"
                live_name = f"Renamed_{trial}_{idx}"
                fid = f"fld_{idx}_{ftype}"
                bindings.append(
                    FieldBinding("tbl_fuzz", fid, contract_name, ftype, "CRITICAL", canonical_name, table_slug="orders")
                )
                live_fields.append({"field_id": fid, "field_name": live_name, "type": ftype})
                raw_val, expected_val = _sample_raw_value_for_type(ftype, trial + idx)
                raw_record_fields[live_name] = raw_val
                expected_by_contract_name[contract_name] = expected_val
                expected_by_canonical[canonical_name] = expected_val

            reg = FieldBindingRegistry(bindings)
            summary = reg.validate_all_tables({"tbl_fuzz": live_fields}, require_live_type=True)
            self.assertIsInstance(summary, BindingValidationSummary)
            self.assertTrue(summary.passed, msg=f"trial={trial} violations={summary.violations}")
            report = summary.table_reports["tbl_fuzz"]
            self.assertEqual(len(report.projected_aliases), 6)
            self.assertEqual(report.projected_aliases[f"SourceID_v{trial}"], "SourceID")

            projected = reg.project_records(
                "tbl_fuzz",
                [{"record_id": f"rec_{trial}", "fields": raw_record_fields}],
                report,
            )
            self.assertEqual(len(projected), 1)
            self.assertEqual(projected[0]["source_id"], f"ORD-{trial:03d}")
            self.assertEqual(projected[0]["record_id"], f"rec_{trial}")
            self.assertEqual(projected[0]["fields"], expected_by_contract_name)
            self.assertEqual(projected[0]["canonical_fields"], expected_by_canonical)

    def test_validate_all_tables_aggregates_without_short_circuiting(self) -> None:
        """Intent: Verify validate_all_tables collects all table errors and fails closed on missing table or type."""
        reg = FieldBindingRegistry([
            FieldBinding("tbl_a", "f1", "ID", 1, "CRITICAL", "source_key", table_slug="t_alpha"),
            FieldBinding("tbl_a", "f2", "Val", 2, "CRITICAL", "val", table_slug="t_alpha"),
            FieldBinding("tbl_b", "f3", "ID", 1, "CRITICAL", "source_key", table_slug="t_beta"),
        ])
        summary = reg.validate_all_tables(
            {"tbl_a": [{"field_id": "f1", "field_name": "ID"}]},
            require_live_type=True,
        )
        self.assertFalse(summary.passed)
        codes = {(v.table_id, v.code) for v in summary.violations}
        self.assertEqual(
            codes,
            {
                ("tbl_a", "critical_field_type_missing"),
                ("tbl_a", "critical_field_missing"),
                ("tbl_b", "table_metadata_missing"),
            },
        )
        metrics = summary.to_metrics()
        self.assertEqual(metrics["checked_tables"], 2)
        self.assertEqual(metrics["checked_bindings"], 3)
        self.assertEqual(metrics["violation_count"], 3)

        bool_summary = reg.validate_all_tables(
            {
                "tbl_a": [
                    {"field_id": "f1", "field_name": "ID", "type": True},
                    {"field_id": "f2", "field_name": "Val", "type": 2},
                ],
                "tbl_b": [{"field_id": "f3", "field_name": "ID", "type": 1}],
            },
            require_live_type=True,
        )
        self.assertFalse(bool_summary.passed)
        self.assertEqual(bool_summary.violations[0].code, "critical_field_type_mismatch")

    def test_from_json_file_and_adapters_end_to_end(self) -> None:
        """Intent: Verify from_json_file, FeishuBitableSourceAdapter, and LocalJsonSourceAdapter end-to-end."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "json"
            src_dir.mkdir(parents=True, exist_ok=True)

            bindings_path = root / "field-bindings.json"
            bindings_path.write_text(
                json.dumps({
                    "bases": [{
                        "base_slug": "generic_ops",
                        "app_token": "app_base_orig",
                        "tables": [
                            {"table_slug": "orders", "table_id": "tbl_orders"},
                            {"table_slug": "shipments", "table_id": "tbl_shipments"},
                        ],
                    }],
                    "bindings": [
                        {
                            "app_token": "app_base_orig",
                            "table_id": "tbl_orders",
                            "table_slug": "orders",
                            "field_id": "fld_ord_sid",
                            "field_key": "source_id",
                            "field_name": "SourceID",
                            "field_type": 1,
                            "etl_contract": "CRITICAL",
                            "canonical_column": "source_key",
                        },
                        {
                            "app_token": "app_base_orig",
                            "table_id": "tbl_orders",
                            "table_slug": "orders",
                            "field_id": "fld_ord_amt",
                            "field_key": "amount",
                            "field_name": "Amount",
                            "field_type": 2,
                            "etl_contract": "CRITICAL",
                            "canonical_column": "amount",
                        },
                        {
                            "app_token": "app_base_orig",
                            "table_id": "tbl_orders",
                            "table_slug": "orders",
                            "field_id": "fld_ord_dt",
                            "field_key": "order_date",
                            "field_name": "OrderDate",
                            "field_type": 5,
                            "etl_contract": "CRITICAL",
                            "canonical_column": "order_date",
                        },
                        {
                            "app_token": "app_base_orig",
                            "table_id": "tbl_shipments",
                            "table_slug": "shipments",
                            "field_id": "fld_shp_sid",
                            "field_key": "source_id",
                            "field_name": "SourceID",
                            "field_type": 1,
                            "etl_contract": "CRITICAL",
                            "canonical_column": "source_key",
                        },
                        {
                            "app_token": "app_base_orig",
                            "table_id": "tbl_shipments",
                            "table_slug": "shipments",
                            "field_id": "fld_shp_car",
                            "field_key": "carrier",
                            "field_name": "Carrier",
                            "field_type": 3,
                            "etl_contract": "OPTIONAL",
                            "canonical_column": "carrier",
                        },
                    ],
                }),
                encoding="utf-8",
            )

            schema_path = root / "schema.json"
            schema_path.write_text(
                json.dumps({
                    "bases": [{
                        "base_slug": "generic_ops",
                        "tables": [
                            {
                                "table_slug": "orders",
                                "fields": [
                                    {"field_name": "SourceID", "type": 1},
                                    {"field_name": "Amount", "type": 2},
                                    {"field_name": "OrderDate", "type": 5},
                                ],
                            },
                            {
                                "table_slug": "shipments",
                                "fields": [
                                    {"field_name": "SourceID", "type": 1},
                                    {"field_name": "Carrier", "type": 3},
                                ],
                            },
                        ],
                    }],
                }),
                encoding="utf-8",
            )

            (src_dir / "orders.json").write_text(
                json.dumps({
                    "table_slug": "orders",
                    "is_synthetic": True,
                    "records": [
                        {"source_id": "ORD-101", "fields": {"SourceID": "ORD-101", "Amount": 120.5, "OrderDate": 1792031400000}},
                        {"source_id": "ORD-102", "fields": {"SourceID": "ORD-102", "Amount": 250.0, "OrderDate": 1792117800000}},
                        {"source_id": "ORD-103", "fields": {"SourceID": "ORD-103", "Amount": 89.25, "OrderDate": 1792204200000}},
                    ],
                }),
                encoding="utf-8",
            )
            (src_dir / "shipments.json").write_text(
                json.dumps({
                    "table_slug": "shipments",
                    "is_synthetic": True,
                    "records": [
                        {"source_id": "SHP-201", "fields": {"SourceID": "SHP-201", "Carrier": "EXPRESS"}},
                        {"source_id": "SHP-202", "fields": {"SourceID": "SHP-202", "Carrier": "FREIGHT"}},
                    ],
                }),
                encoding="utf-8",
            )

            reg, slug_to_id = FieldBindingRegistry.from_json_file(
                bindings_path,
                app_token_override="app_override_tok",
            )
            self.assertEqual(len(slug_to_id), 2)
            first_binding = reg.get_table_bindings(slug_to_id["orders"])[0]
            self.assertEqual(first_binding.app_token, "app_override_tok")

            local_adapter: UpstreamTableSource = LocalJsonSourceAdapter(
                src_dir,
                reg,
                slug_to_id,
                schema_path=schema_path,
            )
            self.assertTrue(local_adapter.is_synthetic)
            self.assertEqual(local_adapter.source_kind, "local-synthetic")

            local_fields = local_adapter.fetch_table_fields()
            local_summary = reg.validate_all_tables(local_fields, require_live_type=True)
            self.assertTrue(local_summary.passed)

            local_snaps = local_adapter.extract_tables()
            self.assertEqual(set(local_snaps.keys()), set(slug_to_id.keys()))
            self.assertIsInstance(local_snaps["orders"], TableSnapshot)
            self.assertTrue(local_snaps["orders"].is_synthetic)
            self.assertEqual(len(local_snaps["orders"].records), 3)
            self.assertEqual(len(local_snaps["shipments"].records), 2)

            self.assertIs(SyntheticBitableSourceAdapter, LocalJsonSourceAdapter)
            with self.assertRaises(BitableConfigurationError):
                LocalJsonSourceAdapter(src_dir / "nonexistent_dir", reg, slug_to_id)
            empty_dir = root / "empty"
            empty_dir.mkdir(parents=True, exist_ok=True)
            with self.assertRaises(UpstreamPayloadError):
                LocalJsonSourceAdapter(empty_dir, reg, slug_to_id).fetch_table_fields(["orders"])

        mini_reg = FieldBindingRegistry([
            FieldBinding("tbl_ord", "fld_sid", "SourceID", 1, "CRITICAL", "source_key", table_slug="orders"),
            FieldBinding("tbl_ord", "fld_amt", "Amount", 2, "CRITICAL", "amount", table_slug="orders"),
            FieldBinding("tbl_ord", "fld_dt", "OrderDate", 5, "CRITICAL", "order_date", table_slug="orders"),
        ])
        mini_slug_map = {"orders": "tbl_ord"}

        fields_transport = _RouteTransport([
            _ok_resp({
                "items": [
                    {"field_id": "fld_sid", "field_name": "KeyRenamed", "type": 1},
                    {"field_id": "fld_amt", "field_name": "GrossAmount", "type": 2},
                    {"field_id": "fld_dt", "field_name": "OrderDate", "type": 5},
                ],
                "has_more": False,
            }),
        ])
        feishu_client = BitableClient(
            lambda: "tok-live",
            limiter=TokenBucketRateLimiter(1000.0, 10.0),
            transport=fields_transport,
        )
        feishu_adapter = FeishuBitableSourceAdapter(feishu_client, "app_live_1", mini_reg, mini_slug_map)
        self.assertFalse(feishu_adapter.is_synthetic)
        self.assertEqual(feishu_adapter.source_kind, "feishu-bitable")

        fetched_fields = feishu_adapter.fetch_table_fields(["orders"])
        self.assertEqual(len(fields_transport.requests), 1)
        self.assertEqual(fields_transport.requests[0][0], "GET")
        self.assertIn("/fields", fields_transport.requests[0][1])
        self.assertTrue(mini_reg.validate_all_tables(fetched_fields, require_live_type=True).passed)

        extract_transport = _RouteTransport([
            _ok_resp({
                "items": [
                    {"field_id": "fld_sid", "field_name": "KeyRenamed", "type": 1},
                    {"field_id": "fld_amt", "field_name": "GrossAmount", "type": 2},
                    {"field_id": "fld_dt", "field_name": "OrderDate", "type": 5},
                ],
                "has_more": False,
            }),
            _ok_resp({
                "items": [
                    {
                        "record_id": "rec_1",
                        "last_modified_time": 100,
                        "fields": {"KeyRenamed": "ORD-1", "GrossAmount": 10.0, "OrderDate": "2026/10/01"},
                    },
                ],
                "has_more": True,
                "page_token": "pg2",
            }),
            _ok_resp({
                "items": [
                    {
                        "record_id": "rec_1",
                        "last_modified_time": 200,
                        "fields": {"KeyRenamed": [{"text": "ORD-1"}], "GrossAmount": 25.5, "OrderDate": "2026/10/02"},
                    },
                    {
                        "record_id": "rec_2",
                        "last_modified_time": 150,
                        "fields": {"KeyRenamed": "ORD-2", "GrossAmount": 99.0, "OrderDate": 1792031400000},
                    },
                ],
                "has_more": False,
            }),
        ])
        extract_client = BitableClient(
            lambda: "tok-live",
            limiter=TokenBucketRateLimiter(1000.0, 10.0),
            transport=extract_transport,
        )
        extract_adapter = FeishuBitableSourceAdapter(extract_client, "app_live_1", mini_reg, mini_slug_map)
        snaps = extract_adapter.extract_tables()
        snap = snaps["orders"]
        self.assertFalse(snap.is_synthetic)
        self.assertEqual(snap.source_kind, "feishu-bitable")
        self.assertEqual(len(snap.records), 2)

        summary = mini_reg.validate_all_tables({snap.table_id: snap.fields}, require_live_type=True)
        self.assertTrue(summary.passed)
        projected = mini_reg.project_records(snap.table_id, snap.records, summary.table_reports[snap.table_id])
        self.assertEqual(projected[0]["source_id"], "ORD-1")
        self.assertEqual(projected[0]["fields"]["Amount"], 25.5)
        self.assertEqual(projected[0]["fields"]["OrderDate"], "2026-10-02")
        self.assertEqual(projected[1]["source_id"], "ORD-2")
        self.assertEqual(projected[1]["canonical_fields"]["amount"], 99.0)

    def test_cr_regressions_no_redirect_url_hygiene_local_missing_field_and_rename_collision(self) -> None:
        """Intent: verify CR/security fixes (UrllibHttpTransport disables redirects, URL authority/query/fragment guards, LocalJsonSourceAdapter fails closed on missing CRITICAL fields, project_records avoids stale-name collision, and token redaction in payload errors)."""
        import http.server
        import threading
        from feishu_bitable_kit import (
            AuthConfigurationError,
            BitableConfigurationError,
            FeishuAuthClient,
            LocalJsonSourceAdapter,
            ReadOnlyViolationError,
            UpstreamPayloadError,
            UrllibHttpTransport,
        )

        seen_paths: list[str] = []

        class _RedirectHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                seen_paths.append(self.path)
                if self.path == "/start":
                    self.send_response(302)
                    self.send_header("Location", "/secret-target")
                    self.end_headers()
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"SHOULD_NOT_BE_REACHED")

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _RedirectHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            transport = UrllibHttpTransport()
            resp = transport.request("GET", f"http://127.0.0.1:{port}/start", headers={"Authorization": "Bearer secret-tok"})
            self.assertEqual(resp.status, 302)
            self.assertEqual(seen_paths, ["/start"])
        finally:
            server.shutdown()
            server.server_close()

        for bad_url in (
            "https://open.feishu.cn@evil.example/open-apis/auth/v3/tenant_access_token/internal",
            "https://open.feishu.cn/open-apis?x=1",
            "https://open.feishu.cn/open-apis#frag",
            "https://open.feishu.cn\\evil",
            "https://open.feishu.cn/open-apis\r\nX-Inject: 1",
        ):
            with self.assertRaises(AuthConfigurationError):
                FeishuAuthClient("cli_1", "sec_1", token_url=bad_url)
            with self.assertRaises(BitableConfigurationError):
                BitableClient(lambda: "tok", base_url=bad_url)

        client = BitableClient(lambda: "secret-live-token", limiter=TokenBucketRateLimiter(1000.0, 10.0), transport=_RouteTransport([]))
        for bad_req_url in (
            f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1/fields#frag",
            f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1/fields?a=1\r\nX: y",
            f"{BitableClient.BASE_URL}/apps/app1/tables/tbl1\\fields",
        ):
            with self.assertRaises(ReadOnlyViolationError):
                client._assert_read_only_request("GET", bad_req_url)

        echo_transport = _RouteTransport([
            HttpResponse(
                status=200,
                headers={},
                body=json.dumps({"code": 99991, "msg": "invalid secret-live-token value"}).encode("utf-8"),
            )
        ])
        echo_client = BitableClient(
            lambda: "secret-live-token",
            limiter=TokenBucketRateLimiter(1000.0, 10.0),
            transport=echo_transport,
        )
        with self.assertRaises(UpstreamPayloadError) as ctx_err:
            echo_client.list_fields("app1", "tbl1")
        self.assertNotIn("secret-live-token", str(ctx_err.exception))
        self.assertIn("[REDACTED]", str(ctx_err.exception))

        reg = FieldBindingRegistry([
            FieldBinding("tbl_local", "fld_k", "SourceID", 1, "CRITICAL", "source_key", table_slug="orders"),
            FieldBinding("tbl_local", "fld_a", "Amount", 2, "CRITICAL", "amount", table_slug="orders"),
            FieldBinding("tbl_local", "fld_f", "NetTotal", 20, "CRITICAL", "net_total", table_slug="orders"),
        ])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "orders.json").write_text(
                json.dumps({"table_slug": "orders", "records": [{"source_id": "O1", "fields": {"SourceID": "O1"}}]}),
                encoding="utf-8",
            )
            schema_file = root / "schema.json"
            schema_file.write_text(
                json.dumps({
                    "bases": [{
                        "base_slug": "b1",
                        "tables": [{
                            "table_slug": "orders",
                            "fields": [
                                {"field_name": "SourceID", "type": 1},
                                {"field_name": "Amount", "type": 2},
                                {"field_name": "NetTotal", "type": 20},
                            ],
                        }],
                    }]
                }),
                encoding="utf-8",
            )
            local_adapter = LocalJsonSourceAdapter(root, reg, {"orders": "tbl_local"}, schema_path=schema_file)
            fetched = local_adapter.fetch_table_fields(["orders"])
            summary = reg.validate_all_tables({"tbl_local": fetched["orders"]}, require_live_type=False)
            self.assertFalse(summary.passed)
            self.assertEqual([v.code for v in summary.violations], ["critical_field_missing"])
            self.assertEqual(summary.violations[0].field_id, "fld_a")

        rename_reg = FieldBindingRegistry([
            FieldBinding("tbl_r", "fld_k", "SourceID", 1, "CRITICAL", "source_key", table_slug="items"),
            FieldBinding("tbl_r", "fld_a", "Amount", 2, "CRITICAL", "amount", table_slug="items"),
        ])
        rep = rename_reg.validate_table_fields(
            "tbl_r",
            [
                {"field_id": "fld_k", "field_name": "SourceID", "type": 1},
                {"field_id": "fld_a", "field_name": "GrossAmount", "type": 2},
            ],
            require_live_type=True,
        )
        projected = rename_reg.project_records(
            "tbl_r",
            [{"record_id": "r1", "fields": {"SourceID": "S1", "Amount": 999999.0}}],
            rep,
        )
        self.assertNotIn("Amount", projected[0]["fields"])
        self.assertNotIn("amount", projected[0]["canonical_fields"])

    def test_duplicate_live_field_name_bound_vs_unbound_disambiguation(self) -> None:
        """Intent: Bound-vs-unbound duplicate live field_names emit warnings regardless of order and project deterministically."""
        reg = FieldBindingRegistry([
            FieldBinding("tbl_dup", "fld_sid", "SourceID", 1, "CRITICAL", "source_key", table_slug="orders"),
            FieldBinding("tbl_dup", "fld_rev", "review_status", 19, "OPTIONAL", "review_status", table_slug="orders"),
            FieldBinding("tbl_dup", "fld_par", "parent_item", 18, "OPTIONAL", "parent_item", table_slug="orders"),
        ])
        live_fields = [
            {"field_id": "fld_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_rev_unbound", "field_name": "review_status", "type": 3},
            {"field_id": "fld_rev", "field_name": "review_status", "type": 19},
            {"field_id": "fld_par", "field_name": "parent_item", "type": 18},
            {"field_id": "fld_par_unbound", "field_name": "parent_item", "type": 18},
        ]

        report = reg.validate_table_fields("tbl_dup", live_fields, require_live_type=True)
        self.assertEqual(
            report.resolved_columns,
            {
                "fld_sid": "source_key",
                "fld_rev": "review_status",
                "fld_par": "parent_item",
            },
        )
        self.assertEqual(
            report.duplicate_field_names,
            {
                "review_status": ("fld_rev_unbound",),
                "parent_item": ("fld_par_unbound",),
            },
        )
        dup_warnings = [w for w in report.structured_warnings if w.code == "duplicate_live_field_name"]
        self.assertEqual({w.field_id for w in dup_warnings}, {"fld_rev", "fld_par"})
        self.assertIn(
            "duplicate_live_field_name:fld_rev:review_status:unbound=fld_rev_unbound",
            report.warnings,
        )
        self.assertIn(
            "duplicate_live_field_name:fld_par:parent_item:unbound=fld_par_unbound",
            report.warnings,
        )

        summary = reg.validate_all_tables({"tbl_dup": live_fields}, require_live_type=True)
        self.assertTrue(summary.passed)
        self.assertEqual(
            summary.to_dict()["tables"]["tbl_dup"]["duplicate_field_names"],
            {
                "review_status": ["fld_rev_unbound"],
                "parent_item": ["fld_par_unbound"],
            },
        )

        projected = reg.project_records(
            "tbl_dup",
            [
                {
                    "record_id": "rec_by_id",
                    "fields": {
                        "SourceID": "ORD-1",
                        "fld_rev": {"value": ["APPROVED"]},
                        "review_status": {"value": ["STALE_UNBOUND"]},
                        "parent_item": {"link_record_ids": ["rec_p1"]},
                    },
                },
                {
                    "record_id": "rec_by_name",
                    "fields": {
                        "SourceID": "ORD-2",
                        "review_status": {"value": ["PENDING"]},
                        "fld_par": {"link_record_ids": ["rec_p2"]},
                    },
                },
            ],
            report,
        )
        self.assertEqual(projected[0]["canonical_fields"]["review_status"], "APPROVED")
        self.assertEqual(projected[0]["canonical_fields"]["parent_item"], ["rec_p1"])
        self.assertEqual(projected[1]["canonical_fields"]["review_status"], "PENDING")
        self.assertEqual(projected[1]["canonical_fields"]["parent_item"], ["rec_p2"])

    def test_duplicate_live_field_name_bound_vs_bound_fails_closed(self) -> None:
        """Intent: Bound-vs-bound duplicate live field_names fail closed and exclude colliding fields from resolved_columns."""
        reg = FieldBindingRegistry([
            FieldBinding("tbl_col", "fld_sid", "SourceID", 1, "CRITICAL", "source_key", table_slug="items"),
            FieldBinding("tbl_col", "fld_a", "item_code", 1, "CRITICAL", "item_code", table_slug="items"),
            FieldBinding("tbl_col", "fld_b", "alt_code", 1, "OPTIONAL", "alt_code", table_slug="items"),
        ])
        live_fields = [
            {"field_id": "fld_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_a", "field_name": "shared_name", "type": 1},
            {"field_id": "fld_b", "field_name": "shared_name", "type": 1},
        ]

        with self.assertRaises(SchemaContractError) as err_ctx:
            reg.validate_table_fields("tbl_col", live_fields, require_live_type=True, raise_on_error=True)
        self.assertIn("shared_name", str(err_ctx.exception))

        summary = reg.validate_all_tables({"tbl_col": live_fields}, require_live_type=True)
        self.assertFalse(summary.passed)
        codes = [(v.field_id, v.code) for v in summary.violations]
        self.assertEqual(
            codes,
            [
                ("fld_a", "duplicate_bound_field_name"),
                ("fld_b", "duplicate_bound_field_name"),
            ],
        )
        report = summary.table_reports["tbl_col"]
        self.assertEqual(report.resolved_columns, {"fld_sid": "source_key"})

    def test_feishu_adapter_extract_tables_with_duplicate_source_id_name(self) -> None:
        """Intent: FeishuBitableSourceAdapter.extract_tables resolves SourceID and columns via field_id when duplicate names exist."""
        reg = FieldBindingRegistry([
            FieldBinding("tbl_ext", "fld_sid", "SourceID", 1, "CRITICAL", "source_key", table_slug="orders"),
            FieldBinding("tbl_ext", "fld_rev", "review_status", 3, "OPTIONAL", "review_status", table_slug="orders"),
        ])
        transport = _RouteTransport([
            _ok_resp({
                "items": [
                    {"field_id": "fld_sid_dup", "field_name": "SourceID", "type": 1},
                    {"field_id": "fld_sid", "field_name": "SourceID", "type": 1},
                    {"field_id": "fld_rev_dup", "field_name": "review_status", "type": 1},
                    {"field_id": "fld_rev", "field_name": "review_status", "type": 3},
                ],
                "has_more": False,
            }),
            _ok_resp({
                "items": [
                    {
                        "record_id": "rec_1",
                        "last_modified_time": 100,
                        "fields": {
                            "fld_sid": "ORD-100",
                            "SourceID": "WRONG-UNBOUND-KEY",
                            "fld_rev": "CONFIRMED",
                            "review_status": "WRONG-UNBOUND-STATUS",
                        },
                    },
                    {
                        "record_id": "rec_1",
                        "last_modified_time": 200,
                        "fields": {
                            "fld_sid": "ORD-100",
                            "SourceID": "WRONG-UNBOUND-KEY-2",
                            "fld_rev": "SHIPPED",
                            "review_status": "WRONG-UNBOUND-STATUS-2",
                        },
                    },
                ],
                "has_more": False,
            }),
        ])
        client = BitableClient(
            lambda: "tok-live",
            limiter=TokenBucketRateLimiter(1000.0, 10.0),
            transport=transport,
        )
        adapter = FeishuBitableSourceAdapter(client, "app_live_dup", reg, {"orders": "tbl_ext"})
        snaps = adapter.extract_tables(["orders"])
        snap = snaps["orders"]
        self.assertEqual(len(snap.records), 1)
        self.assertEqual(snap.records[0]["record_id"], "rec_1")
        self.assertEqual(snap.records[0]["last_modified_time"], 200)

        summary = reg.validate_all_tables({snap.table_id: snap.fields}, require_live_type=True)
        self.assertTrue(summary.passed)
        report = summary.table_reports[snap.table_id]
        self.assertEqual(
            report.duplicate_field_names,
            {
                "SourceID": ("fld_sid_dup",),
                "review_status": ("fld_rev_dup",),
            },
        )
        projected = reg.project_records(snap.table_id, snap.records, report)
        self.assertEqual(projected[0]["source_id"], "ORD-100")
        self.assertEqual(projected[0]["canonical_fields"]["review_status"], "SHIPPED")

    def test_duplicate_bound_collision_with_optional_type_drift_and_renamed_source_key_no_stale_fallback(self) -> None:
        """Intent: CR regressions — (1) OPTIONAL bound field with live type drift colliding on another bound field's live field_name still fails closed with duplicate_bound_field_name; (2) renamed SourceID does not fall back to stale contract.field_name reused by an unrelated column."""
        reg_drift_col = FieldBindingRegistry([
            FieldBinding("tbl_dc", "fld_sid", "SourceID", 1, "CRITICAL", "source_key", table_slug="items"),
            FieldBinding("tbl_dc", "fld_opt", "status_tag", 3, "OPTIONAL", "status_tag", table_slug="items"),
        ])
        live_fields_drift_col = [
            {"field_id": "fld_sid", "field_name": "SourceID", "type": 1},
            {"field_id": "fld_opt", "field_name": "SourceID", "type": 1},
        ]
        summary = reg_drift_col.validate_all_tables({"tbl_dc": live_fields_drift_col}, require_live_type=True)
        self.assertFalse(summary.passed)
        self.assertEqual(
            [(v.field_id, v.code) for v in summary.violations],
            [
                ("fld_sid", "duplicate_bound_field_name"),
                ("fld_opt", "duplicate_bound_field_name"),
            ],
        )
        self.assertEqual(summary.table_reports["tbl_dc"].resolved_columns, {})
        self.assertEqual(summary.table_reports["tbl_dc"].duplicate_field_names, {})

        reg_ren = FieldBindingRegistry([
            FieldBinding("tbl_rn", "fld_sid", "SourceID", 1, "CRITICAL", "source_key", table_slug="orders"),
            FieldBinding("tbl_rn", "fld_amt", "Amount", 2, "CRITICAL", "amount", table_slug="orders"),
        ])
        transport = _RouteTransport([
            _ok_resp({
                "items": [
                    {"field_id": "fld_sid", "field_name": "KeyRenamed", "type": 1},
                    {"field_id": "fld_unrelated", "field_name": "SourceID", "type": 1},
                    {"field_id": "fld_amt", "field_name": "Amount", "type": 2},
                ],
                "has_more": False,
            }),
            _ok_resp({
                "items": [
                    {"record_id": "rec_a", "last_modified_time": 100, "fields": {"SourceID": "SHARED_UNRELATED", "Amount": 10.0}},
                    {"record_id": "rec_b", "last_modified_time": 200, "fields": {"SourceID": "SHARED_UNRELATED", "Amount": 20.0}},
                ],
                "has_more": False,
            }),
        ])
        client = BitableClient(
            lambda: "tok-live",
            limiter=TokenBucketRateLimiter(1000.0, 10.0),
            transport=transport,
        )
        adapter = FeishuBitableSourceAdapter(client, "app_ren", reg_ren, {"orders": "tbl_rn"})
        snaps = adapter.extract_tables(["orders"])
        self.assertEqual([r["record_id"] for r in snaps["orders"].records], ["rec_a", "rec_b"])


if __name__ == "__main__":
    unittest.main()
