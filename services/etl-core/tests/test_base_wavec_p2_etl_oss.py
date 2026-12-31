from __future__ import annotations

import hashlib
import json
import os
import subprocess
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from typing import Any, Mapping
from unittest import mock

from feishu_bitable_kit import DateWindow, HttpResponse, TableSyncSpec
from local_bi_etl_core import (
    ControlPlanePointerError,
    InMemoryObjectStorageAdapter,
    IncrementalStateStore,
    LakePublisher,
    LocalFilesystemObjectStorageAdapter,
    ObjectAlreadyExistsError,
    ObjectStorageConfig,
    ObjectStorageConfigError,
    ParquetColumnSpec,
    ParquetError,
    PsycopgSqlExecutor,
    S3CompatibleObjectStorageAdapter,
    UnsafeStorageKeyError,
    build_monthly_partition_payloads,
    build_next_checkpoint,
    build_object_storage_from_env,
    build_version_artifact_payloads,
    decode_parquet_table,
    encode_parquet_table,
    infer_parquet_schema,
    merge_table_partitions,
    normalize_storage_key,
    redact_postgres_url,
    resolve_sync_plan,
    verify_parquet_bytes,
)
from local_bi_etl_core.control_plane import _default_pg_connect
from local_bi_etl_core.object_storage import SigV4Signer
from local_bi_etl_core.partitioned_lake import normalize_partition_month

try:
    from test_parquet import _run_real_duckdb_batch
except ImportError:
    from tests.test_parquet import _run_real_duckdb_batch


class _CaptureTransport:
    def __init__(self, handler: Any) -> None:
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
        hdrs = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
        self.calls.append((method, url, hdrs, body))
        return self._handler(method, url, hdrs, body)


class BaseWaveCP2EtlOssTests(unittest.TestCase):
    def test_carbon_s2_011_strict_bucket_validation_and_dotted_https_path_fallback(self) -> None:
        for bad_bucket in (
            "",
            "ab",
            "UpperBucket",
            "evil.com/path",
            "bad..dots",
            "bad.-dash",
            "bad-.dash",
            "192.168.0.1",
            "a" * 64,
        ):
            with self.assertRaises(ObjectStorageConfigError, msg=f"bad_bucket={bad_bucket!r}"):
                S3CompatibleObjectStorageAdapter(
                    ObjectStorageConfig(
                        driver="s3",
                        endpoint="https://s3.us-east-1.amazonaws.com",
                        region="us-east-1",
                        bucket=bad_bucket,
                        access_key_id="ak",
                        secret_access_key="sk",
                    )
                )

        dotted = S3CompatibleObjectStorageAdapter(
            ObjectStorageConfig(
                driver="tos",
                endpoint="https://tos-s3-cn-beijing.volces.com",
                region="cn-beijing",
                bucket="my.dotted.lake",
                access_key_id="ak",
                secret_access_key="sk",
                addressing_style="auto",
            )
        )
        self.assertEqual(dotted.addressing_style, "path")

    def test_carbon_s2_012_op_ref_hardening_env_copy_clean_env_and_redacted_stderr(self) -> None:
        env_copy = dict(os.environ)
        env_copy.update(
            {
                "OBJECT_STORAGE_DRIVER": "s3",
                "OBJECT_STORAGE_ENDPOINT": "https://s3.us-east-1.amazonaws.com",
                "OBJECT_STORAGE_REGION": "us-east-1",
                "OBJECT_STORAGE_BUCKET": "op-hardened-lake",
                "OBJECT_STORAGE_ACCESS_KEY_ID": "ak-op",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF": "op://vault/item/secret",
                "UNRELATED_APP_SECRET": "DO_NOT_PASS_TO_OP_SUBPROCESS",
            }
        )
        env_copy.pop("OBJECT_STORAGE_SECRET_ACCESS_KEY", None)

        seen_calls: list[tuple[list[str], dict[str, Any]]] = []

        def _fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
            seen_calls.append((cmd, kwargs))
            return subprocess.CompletedProcess(cmd, 0, stdout="resolved-sk\n", stderr="")

        with mock.patch("local_bi_etl_core.runtime_kit.subprocess.run", side_effect=_fake_run):
            adapter = build_object_storage_from_env(env_copy)
        self.assertIsInstance(adapter, S3CompatibleObjectStorageAdapter)
        self.assertEqual(len(seen_calls), 1)
        cmd, kwargs = seen_calls[0]
        self.assertEqual(cmd, ["op", "read", "--", "op://vault/item/secret"])
        self.assertEqual(kwargs.get("timeout"), 10.0)
        self.assertNotIn("UNRELATED_APP_SECRET", kwargs.get("env", {}))

        # Raw stderr must NEVER leak into ObjectStorageConfigError.
        def _fail_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
            del kwargs
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="SENSITIVE_TOKEN_LEAK_XYZ")

        with mock.patch("local_bi_etl_core.runtime_kit.subprocess.run", side_effect=_fail_run):
            with self.assertRaises(ObjectStorageConfigError) as ctx:
                build_object_storage_from_env(env_copy)
        self.assertNotIn("SENSITIVE_TOKEN_LEAK_XYZ", str(ctx.exception))

        # Flag injection and invalid op:// refs rejected before invoking subprocess.run.
        for bad_ref in ("--vault=evil", "-h", "http://bad", "op://", "op://vault/with space", "op://vault/a\nb"):
            bad_env = dict(env_copy)
            bad_env["OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF"] = bad_ref
            with mock.patch("local_bi_etl_core.runtime_kit.subprocess.run") as run_mock:
                with self.assertRaises(ObjectStorageConfigError):
                    build_object_storage_from_env(bad_env)
                run_mock.assert_not_called()

    def test_carbon_s2_013_incremental_hard_deletes_backdated_moves_periodic_full_and_utc8_month(self) -> None:
        self.assertEqual(normalize_partition_month("2026-01-31T18:30:00Z"), "2026-02")
        self.assertEqual(normalize_partition_month("2026-01-31T15:59:59Z"), "2026-01")

        spec = TableSyncSpec(
            table_slug="tx",
            strategy="INCREMENTAL_DATE_WINDOW",
            cursor_canonical_column="tx_date",
            partition_canonical_column="tx_date",
            overlap_days=3,
            full_refresh_interval_days=7,
        )
        t0_records = [
            {
                "source_id": "K_OLD_OUTSIDE",
                "record_id": "r1",
                "last_modified_time": 100,
                "canonical_fields": {"source_key": "K_OLD_OUTSIDE", "tx_date": "2026-10-10"},
                "fields": {"SourceID": "K_OLD_OUTSIDE", "TxDate": "2026-10-10"},
            },
            {
                "source_id": "K_DELETED",
                "record_id": "r2",
                "last_modified_time": 100,
                "canonical_fields": {"source_key": "K_DELETED", "tx_date": "2026-11-15"},
                "fields": {"SourceID": "K_DELETED", "TxDate": "2026-11-15"},
            },
            {
                "source_id": "K_BACKDATED",
                "record_id": "r3",
                "last_modified_time": 100,
                "canonical_fields": {"source_key": "K_BACKDATED", "tx_date": "2026-11-18"},
                "fields": {"SourceID": "K_BACKDATED", "TxDate": "2026-11-18"},
            },
            {
                "source_id": "K_STAY",
                "record_id": "r4",
                "last_modified_time": 100,
                "canonical_fields": {"source_key": "K_STAY", "tx_date": "2026-11-19"},
                "fields": {"SourceID": "K_STAY", "TxDate": "2026-11-19"},
            },
        ]
        p0 = merge_table_partitions(
            table_slug="tx",
            spec=spec,
            baseline_by_month={},
            baseline_key_index={},
            incoming_records=t0_records,
            effective_mode="full_cold_start",
            window=None,
        )

        # Window [2026-11-12, 2026-11-20]: K_DELETED was hard-deleted, K_BACKDATED moved to 2026-10-05
        # (outside window), only K_STAY + new UTC end-of-month record returned.
        t1_window = DateWindow("2026-11-12", "2026-11-20")
        t1_incoming = [
            t0_records[3],
            {
                "source_id": "K_UTC_SHIFT",
                "record_id": "r5",
                "last_modified_time": 200,
                "canonical_fields": {"source_key": "K_UTC_SHIFT", "tx_date": "2026-11-30T18:30:00Z"},
                "fields": {"SourceID": "K_UTC_SHIFT", "TxDate": "2026-11-30T18:30:00Z"},
            },
        ]
        p1 = merge_table_partitions(
            table_slug="tx",
            spec=spec,
            baseline_by_month=p0.merged_by_month,
            baseline_key_index=p0.next_key_index,
            incoming_records=t1_incoming,
            effective_mode="incremental",
            window=t1_window,
        )
        remaining_ids = sorted(r["source_id"] for r in p1.merged_records)
        self.assertEqual(remaining_ids, ["K_OLD_OUTSIDE", "K_STAY", "K_UTC_SHIFT"])
        self.assertNotIn("K_DELETED", p1.next_key_index)
        self.assertNotIn("K_BACKDATED", p1.next_key_index)
        # 2026-11-30T18:30:00Z == 2026-12-01T02:30:00+08:00 -> month=2026-12!
        self.assertEqual(p1.next_key_index["K_UTC_SHIFT"], "2026-12")

        # Periodic full_refresh_interval_days triggers full refresh (window=None) after 7 days.
        plan0 = resolve_sync_plan(
            [spec],
            checkpoint=None,
            sync_options=self._inc_opts("incremental"),
            source_mode="feishu-bitable",
            report_date="2026-11-20",
            is_synthetic=False,
        )
        cp0 = build_next_checkpoint(
            domain_id="demo",
            scope="real",
            version="v1",
            batch_id="b1",
            sync_plan=plan0,
            prior_checkpoint=None,
            table_plans={"tx": p0},
            extract_stats={},
        )
        plan_day3 = resolve_sync_plan(
            [spec],
            checkpoint=cp0,
            sync_options=self._inc_opts("incremental"),
            source_mode="feishu-bitable",
            report_date="2026-11-23",
            is_synthetic=False,
        )
        self.assertIsNotNone(plan_day3.windows_by_slug["tx"])
        plan_day7 = resolve_sync_plan(
            [spec],
            checkpoint=cp0,
            sync_options=self._inc_opts("incremental"),
            source_mode="feishu-bitable",
            report_date="2026-11-27",
            is_synthetic=False,
        )
        self.assertIsNone(plan_day7.windows_by_slug["tx"])

    @staticmethod
    def _inc_opts(mode: str) -> Any:
        from local_bi_etl_core import IncrementalSyncOptions

        return IncrementalSyncOptions(sync_mode=mode)  # type: ignore[arg-type]

    def test_carbon_s2_014_atomic_commit_state_mid_failure_rollback_and_same_version_retry(self) -> None:
        fail_state = {"fail_on_key_sub": None}

        def _fail_hook(key: str, _attempt: int) -> Exception | None:
            sub = fail_state["fail_on_key_sub"]
            if sub and sub in key:
                return RuntimeError("simulated mid-commit storage outage")
            return None

        storage = InMemoryObjectStorageAdapter(fail_on_put=_fail_hook)
        store = IncrementalStateStore(storage)
        spec = TableSyncSpec(
            table_slug="tx",
            strategy="INCREMENTAL_DATE_WINDOW",
            cursor_canonical_column="tx_date",
            partition_canonical_column="tx_date",
        )
        t0 = [
            {
                "source_id": "K1",
                "record_id": "r1",
                "last_modified_time": 100,
                "canonical_fields": {"source_key": "K1", "tx_date": "2026-10-15"},
                "fields": {"SourceID": "K1", "TxDate": "2026-10-15"},
            }
        ]
        p0 = merge_table_partitions(
            table_slug="tx",
            spec=spec,
            baseline_by_month={},
            baseline_key_index={},
            incoming_records=t0,
            effective_mode="full_cold_start",
            window=None,
        )
        plan0 = resolve_sync_plan(
            [spec],
            checkpoint=None,
            sync_options=self._inc_opts("incremental"),
            source_mode="feishu-bitable",
            report_date="2026-10-20",
            is_synthetic=False,
        )
        cp0 = build_next_checkpoint(
            domain_id="demo",
            scope="real",
            version="v1",
            batch_id="b1",
            sync_plan=plan0,
            prior_checkpoint=None,
            table_plans={"tx": p0},
            extract_stats={},
        )
        committed_v1 = store.commit_state(
            domain_id="demo",
            is_synthetic=False,
            checkpoint=cp0,
            table_plans={"tx": p0},
            activate=True,
        )
        self.assertIsNotNone(committed_v1.state_snapshot_id)

        # Simulate mid-commit failure during v2 key-index write after partition write succeeded.
        t1 = t0 + [
            {
                "source_id": "K2",
                "record_id": "r2",
                "last_modified_time": 200,
                "canonical_fields": {"source_key": "K2", "tx_date": "2026-10-18"},
                "fields": {"SourceID": "K2", "TxDate": "2026-10-18"},
            }
        ]
        p1 = merge_table_partitions(
            table_slug="tx",
            spec=spec,
            baseline_by_month=p0.merged_by_month,
            baseline_key_index=p0.next_key_index,
            incoming_records=t1,
            effective_mode="incremental",
            window=DateWindow("2026-10-12", "2026-10-20"),
        )
        cp1 = build_next_checkpoint(
            domain_id="demo",
            scope="real",
            version="v2",
            batch_id="b2",
            sync_plan=plan0,
            prior_checkpoint=committed_v1,
            table_plans={"tx": p1},
            extract_stats={},
        )
        fail_state["fail_on_key_sub"] = "/key-index/"
        with self.assertRaises(RuntimeError):
            store.commit_state(
                domain_id="demo",
                is_synthetic=False,
                checkpoint=cp1,
                table_plans={"tx": p1},
                prior_checkpoint=committed_v1,
                activate=True,
            )
        fail_state["fail_on_key_sub"] = None

        # Active checkpoint AND v1's immutable partition file remain 100% uncorrupted!
        loaded_cp = store.load_checkpoint("demo", is_synthetic=False)
        assert loaded_cp is not None
        self.assertEqual(loaded_cp.last_successful_version, "v1")
        v1_wm = loaded_cp.tables["tx"]
        parts = store.load_all_source_partitions(
            "demo",
            "tx",
            ["2026-10"],
            is_synthetic=False,
            expected_row_counts=v1_wm.partition_row_counts,
            partition_object_keys=v1_wm.partition_object_keys,
        )
        self.assertEqual(len(parts["2026-10"]), 1)
        self.assertEqual(parts["2026-10"][0]["source_id"], "K1")

        # Staged commit (activate=False for --no-promote) does NOT mutate active checkpoint.
        store.commit_state(
            domain_id="demo",
            is_synthetic=False,
            checkpoint=cp1,
            table_plans={"tx": p1},
            prior_checkpoint=committed_v1,
            activate=False,
        )
        still_v1 = store.load_checkpoint("demo", is_synthetic=False)
        assert still_v1 is not None
        self.assertEqual(still_v1.last_successful_version, "v1")

        # Activating v2 switches active checkpoint; rolling back via publisher restores v1.
        pub = LakePublisher(storage)
        pub.publish_rows(
            "demo",
            "v1",
            {"ads/cube": [{"id": "1", "val": 10.0}]},
            is_synthetic=False,
            source_mode="feishu-bitable",
            formats=("parquet",),
            promote=True,
        )
        pub.publish_rows(
            "demo",
            "v2",
            {"ads/cube": [{"id": "2", "val": 20.0}]},
            is_synthetic=False,
            source_mode="feishu-bitable",
            formats=("parquet",),
            promote=False,
        )
        pub.promote_version("demo", "v2")
        cp_after_promote = store.load_checkpoint("demo", is_synthetic=False)
        assert cp_after_promote is not None
        self.assertEqual(cp_after_promote.last_successful_version, "v2")

        pub.rollback_version("demo", "v1")
        cp_after_rollback = store.load_checkpoint("demo", is_synthetic=False)
        assert cp_after_rollback is not None
        self.assertEqual(cp_after_rollback.last_successful_version, "v1")

        # Same-version unpublished partial retry skips byte-identical uploaded artifacts and rejects differing bytes.
        fail_state["fail_on_key_sub"] = "release-manifest.json"
        with self.assertRaises(RuntimeError):
            pub.publish_rows(
                "demo",
                "v3-retry",
                {"ads/cube": [{"id": "3", "val": 30.0}]},
                is_synthetic=False,
                source_mode="feishu-bitable",
                formats=("parquet",),
                promote=False,
            )
        fail_state["fail_on_key_sub"] = None

        # Differing content for same unpublished version MUST still fail closed with ObjectAlreadyExistsError.
        with self.assertRaises(ObjectAlreadyExistsError):
            pub.publish_rows(
                "demo",
                "v3-retry",
                {"ads/cube": [{"id": "3", "val": 999.0}]},
                is_synthetic=False,
                source_mode="feishu-bitable",
                formats=("parquet",),
                promote=False,
            )

        # Byte-identical retry succeeds cleanly.
        retry_rep = pub.publish_rows(
            "demo",
            "v3-retry",
            {"ads/cube": [{"id": "3", "val": 30.0}]},
            is_synthetic=False,
            source_mode="feishu-bitable",
            formats=("parquet",),
            promote=False,
        )
        self.assertTrue(retry_rep.verified)

    def test_carbon_s2_015_control_plane_pg_redaction_timeout_and_repr(self) -> None:
        self.assertEqual(
            redact_postgres_url("postgresql://admin:s3cr3t@[::1]:5432/bi?sslmode=require&password=leak"),
            "postgresql://***:***@[::1]:5432/bi?sslmode=require&password=***",
        )
        self.assertEqual(
            redact_postgres_url("postgres://admin:p@ss@db.internal:5432/bi"),
            "postgres://***:***@db.internal:5432/bi",
        )

        # _default_pg_connect passes connect_timeout=10 when driver is available.
        connect_calls: list[tuple[str, dict[str, Any]]] = []

        class _FakePsycopg:
            @staticmethod
            def connect(dsn: str, **kwargs: Any) -> str:
                connect_calls.append((dsn, kwargs))
                return "conn"

        with mock.patch("local_bi_etl_core.control_plane.importlib.import_module", return_value=_FakePsycopg):
            self.assertEqual(_default_pg_connect("postgresql://u:p@localhost:5432/db"), "conn")
        self.assertEqual(connect_calls[0][1], {"connect_timeout": 10})

        # PsycopgSqlExecutor redacts password/DSN from connect exceptions and __repr__.
        def _boom(dsn: str) -> Any:
            raise RuntimeError(f"auth failed for {dsn} password=MySecretPass!")

        exec_obj = PsycopgSqlExecutor("postgresql://u:MySecretPass!@localhost:5432/db", connect_fn=_boom)
        self.assertNotIn("MySecretPass!", repr(exec_obj))
        with self.assertRaises(ControlPlanePointerError) as ctx:
            exec_obj.query("SELECT 1")
        self.assertNotIn("MySecretPass!", str(ctx.exception))

    def test_carbon_s2_020_parquet_decimal_nonfinite_rejection_and_all_null_partition_schema_in_duckdb(self) -> None:
        # 1) Exact DECIMAL(18, 2) roundtrip with zero IEEE-754 precision loss.
        dec_schema = (
            ParquetColumnSpec(name="id", physical_type="BYTE_ARRAY", nullable=False, logical_utf8=True),
            ParquetColumnSpec(
                name="amount_cny",
                physical_type="INT64",
                nullable=True,
                logical_utf8=False,
                decimal_precision=18,
                decimal_scale=2,
            ),
        )
        dec_rows = [
            {"id": "r1", "amount_cny": Decimal("0.10")},
            {"id": "r2", "amount_cny": Decimal("0.20")},
            {"id": "r3", "amount_cny": Decimal("1234567890123.45")},
            {"id": "r4", "amount_cny": None},
        ]
        pq_dec = encode_parquet_table(dec_rows, schema=dec_schema)
        meta = verify_parquet_bytes(pq_dec, expected_rows=4)
        self.assertEqual(meta.columns[1].decimal_precision, 18)
        self.assertEqual(meta.columns[1].decimal_scale, 2)
        decoded = decode_parquet_table(pq_dec)
        self.assertEqual(decoded, dec_rows)
        self.assertEqual(decoded[0]["amount_cny"] + decoded[1]["amount_cny"], Decimal("0.30"))

        # Inferred Decimal schema also yields INT64 DECIMAL.
        inferred = infer_parquet_schema([{"amt": Decimal("10.25")}, {"amt": Decimal("20.50")}])
        self.assertEqual(inferred[0].physical_type, "INT64")
        self.assertEqual(inferred[0].decimal_precision, 18)
        self.assertEqual(inferred[0].decimal_scale, 2)

        # 2) Reject NaN / Inf / -Inf in parquet.py and lake_writer.py (allow_nan=False).
        for bad_val in (float("nan"), float("inf"), float("-inf"), Decimal("NaN"), Decimal("Infinity")):
            with self.assertRaises(ParquetError):
                encode_parquet_table([{"x": bad_val}])
            with self.assertRaises(ValueError):
                build_version_artifact_payloads(
                    "demo",
                    "v-bad",
                    {"ads/cube": [{"x": bad_val}]},
                    formats=("json",),
                )

        # 3) All-null monthly partition preserves unified artifact schema (no VARCHAR vs DOUBLE drift in DuckDB union!).
        rows_multi = [
            {"biz_month": "2026-10", "id": "a", "bonus": None, "amount": Decimal("100.10")},
            {"biz_month": "2026-11", "id": "b", "bonus": 250.5, "amount": Decimal("200.20")},
        ]
        part_res = build_monthly_partition_payloads({"ads/ledger": rows_multi})
        self.assertEqual(len(part_res.encoded_objects), 2)

        with tempfile.TemporaryDirectory() as tmp:
            p_dir = Path(tmp)
            dec_file = p_dir / "dec.parquet"
            dec_file.write_bytes(pq_dec)
            for rel_path, raw_bytes, _ct, _sha, _cnt in part_res.encoded_objects:
                target = p_dir / rel_path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(raw_bytes)

            glob_path = (p_dir / "partitions/ads/ledger/month=*.parquet").as_posix()
            results = _run_real_duckdb_batch(
                [
                    {
                        "id": "decimal_sum",
                        "sql": f"SELECT CAST(SUM(amount_cny) AS VARCHAR) AS total FROM read_parquet('{dec_file.as_posix()}')",
                    },
                    {
                        "id": "union_partitions",
                        "sql": f"SELECT COUNT(*) AS cnt, CAST(SUM(bonus) AS DOUBLE) AS bonus_sum, CAST(SUM(amount) AS VARCHAR) AS amt_sum FROM read_parquet('{glob_path}')",
                    },
                ]
            )
            by_id = {r["id"]: r for r in results}
            self.assertTrue(by_id["decimal_sum"]["ok"], by_id["decimal_sum"])
            self.assertEqual(by_id["decimal_sum"]["rows"][0]["total"], "1234567890123.75")
            self.assertTrue(by_id["union_partitions"]["ok"], by_id["union_partitions"])
            self.assertEqual(by_id["union_partitions"]["rows"][0]["cnt"], 2)
            self.assertAlmostEqual(by_id["union_partitions"]["rows"][0]["bonus_sum"], 250.5, places=6)
            self.assertEqual(by_id["union_partitions"]["rows"][0]["amt_sum"], "300.30")

    def test_carbon_s2_021_python_ipv6_prefix_basepath_key_whitespace_and_region_parity(self) -> None:
        # Encoded control chars rejected; literal v1..2 accepted symmetrically with TS.
        with self.assertRaises(UnsafeStorageKeyError):
            normalize_storage_key("dom/a%0ab.json")
        with self.assertRaises(UnsafeStorageKeyError):
            normalize_storage_key("dom/a%0db.json")
        self.assertEqual(normalize_storage_key("dom/v=1..2/cube.parquet"), "dom/v=1..2/cube.parquet")

        # Leading-slash OBJECT_STORAGE_PREFIX + IPv6 brackets + endpoint base path.
        def _handler(method: str, url: str, headers: dict[str, str], body: bytes | None) -> HttpResponse:
            del method, url, headers, body
            xml = (
                b"<ListBucketResult><IsTruncated>false</IsTruncated>"
                b"<Contents><Key>prod/dom/ spaced key .json</Key><Size>12</Size></Contents>"
                b"</ListBucketResult>"
            )
            return HttpResponse(200, {"Content-Type": "application/xml"}, xml)

        transport = _CaptureTransport(_handler)
        adapter = build_object_storage_from_env(
            {
                "OBJECT_STORAGE_DRIVER": "s3",
                "OBJECT_STORAGE_ENDPOINT": "http://[::1]:9000/minio",
                "OBJECT_STORAGE_REGION": "us-east-1",
                "OBJECT_STORAGE_BUCKET": "ipv6-lake",
                "OBJECT_STORAGE_PREFIX": "/prod/",
                "OBJECT_STORAGE_ALLOW_INSECURE_HTTP": "true",
                "OBJECT_STORAGE_ACCESS_KEY_ID": "ak",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY": "sk",
            },
            transport=transport,
        )
        assert isinstance(adapter, S3CompatibleObjectStorageAdapter)
        self.assertEqual(adapter.key_prefix, "prod")
        self.assertEqual(adapter.addressing_style, "path")
        listed = adapter.list_objects("dom/")
        self.assertEqual(len(listed), 1)
        # Significant leading/trailing whitespace inside <Key> must be preserved.
        self.assertEqual(listed[0].key, "dom/ spaced key .json")
        self.assertTrue(transport.calls[0][1].startswith("http://[::1]:9000/minio/ipv6-lake/?"))
        self.assertEqual(transport.calls[0][2]["host"], "[::1]:9000")

        # Unset region on tos/oss infers from hostname or raises ObjectStorageConfigError.
        oss_inferred = build_object_storage_from_env(
            {
                "OBJECT_STORAGE_DRIVER": "oss",
                "OBJECT_STORAGE_ENDPOINT": "https://oss-cn-shanghai-internal.aliyuncs.com",
                "OBJECT_STORAGE_BUCKET": "oss-lake",
                "OBJECT_STORAGE_ACCESS_KEY_ID": "ak",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY": "sk",
            }
        )
        assert isinstance(oss_inferred, S3CompatibleObjectStorageAdapter)
        self.assertEqual(oss_inferred._signer.region, "cn-shanghai")

        tos_inferred = build_object_storage_from_env(
            {
                "OBJECT_STORAGE_DRIVER": "tos",
                "OBJECT_STORAGE_ENDPOINT": "https://tos-s3-ap-southeast-1.bytepluses.com",
                "OBJECT_STORAGE_BUCKET": "tos-lake",
                "OBJECT_STORAGE_ACCESS_KEY_ID": "ak",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY": "sk",
            }
        )
        assert isinstance(tos_inferred, S3CompatibleObjectStorageAdapter)
        self.assertEqual(tos_inferred._signer.region, "ap-southeast-1")

        with self.assertRaises(ObjectStorageConfigError):
            build_object_storage_from_env(
                {
                    "OBJECT_STORAGE_DRIVER": "tos",
                    "OBJECT_STORAGE_ENDPOINT": "https://tos-s3.vpc.example.internal",
                    "OBJECT_STORAGE_BUCKET": "tos-lake",
                    "OBJECT_STORAGE_ACCESS_KEY_ID": "ak",
                    "OBJECT_STORAGE_SECRET_ACCESS_KEY": "sk",
                }
            )

    def test_carbon_s2_025_metadata_validation_sha256_protection_and_credential_repr_redaction(self) -> None:
        cfg = ObjectStorageConfig(
            driver="s3",
            endpoint="https://s3.us-east-1.amazonaws.com",
            region="us-east-1",
            bucket="sec-lake",
            access_key_id="AKIA_TEST",
            secret_access_key="SUPER_SECRET_SK",
            session_token="SUPER_SECRET_TOK",
        )
        self.assertNotIn("SUPER_SECRET_SK", repr(cfg))
        self.assertNotIn("SUPER_SECRET_TOK", repr(cfg))

        signer = SigV4Signer(
            protocol="aws4",
            access_key_id="AKIA_TEST",
            secret_access_key="SUPER_SECRET_SK",
            region="us-east-1",
            service="s3",
            session_token="SUPER_SECRET_TOK",
        )
        self.assertNotIn("SUPER_SECRET_SK", repr(signer))
        self.assertNotIn("SUPER_SECRET_TOK", repr(signer))

        transport = _CaptureTransport(lambda *_: HttpResponse(200, {"ETag": '"ok"'}, b""))
        adapter = S3CompatibleObjectStorageAdapter(cfg, transport=transport)
        self.assertNotIn("SUPER_SECRET_SK", repr(adapter))
        self.assertNotIn("SUPER_SECRET_TOK", repr(adapter))

        payload = b'{"a":1}'
        expected_sha = hashlib.sha256(payload).hexdigest()
        adapter.put_object(
            "dom/a.json",
            payload,
            metadata={"sha256": "0" * 64, "owner": "etl"},
        )
        sent_headers = transport.calls[0][2]
        self.assertEqual(sent_headers["x-amz-meta-sha256"], expected_sha)
        self.assertEqual(sent_headers["x-amz-meta-owner"], "etl")

        # Control chars / unsafe metadata keys rejected across all adapters.
        mem = InMemoryObjectStorageAdapter()
        with tempfile.TemporaryDirectory() as tmp:
            loc = LocalFilesystemObjectStorageAdapter(Path(tmp))
            for target in (adapter, mem, loc):
                with self.assertRaises(ObjectStorageConfigError):
                    target.put_object("dom/b.json", b"{}", metadata={"k": "v\r\ninjected"})
                with self.assertRaises(ObjectStorageConfigError):
                    target.put_object("dom/b.json", b"{}", metadata={"bad:key": "ok"})


if __name__ == "__main__":
    unittest.main()
