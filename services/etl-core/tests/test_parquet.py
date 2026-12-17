from __future__ import annotations

import gzip
import json
import math
import random
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any

from local_bi_etl_core import (
    InMemoryObjectStorageAdapter,
    LakePublisher,
    LakeWriter,
    ParquetColumnSpec,
    ParquetError,
    build_version_artifact_payloads,
    decode_parquet_table,
    encode_parquet_table,
    infer_parquet_schema,
    inspect_parquet_metadata,
    swap_release_pointer,
    verify_parquet_bytes,
)
from local_bi_etl_core.lake_writer import verify_disk_version_dir
from local_bi_etl_core.parquet import PhysicalType, _decode_rle_hybrid

REPO_ROOT = Path(__file__).resolve().parents[3]
DUCKDB_DIST_DIR = REPO_ROOT / "packages/analytics-core/node_modules/@duckdb/duckdb-wasm/dist"
DUCKDB_BLOCKING_ENTRY = DUCKDB_DIST_DIR / "duckdb-node-blocking.cjs"


def _run_real_duckdb_batch(queries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Execute SQL checks against real @duckdb/duckdb-wasm in Node without mocks or silent skips."""
    if not DUCKDB_BLOCKING_ENTRY.is_file():
        raise AssertionError(
            f"Real DuckDB runtime missing at {DUCKDB_BLOCKING_ENTRY}; cannot run Parquet DuckDB verification"
        )
    script = """
const path = require("path");
const blockingEntry = process.argv[1];
const distDir = process.argv[2];
const queries = JSON.parse(process.argv[3]);
const duckdbNode = require(blockingEntry);
(async () => {
  const db = await duckdbNode.createDuckDB(
    {
      mvp: {
        mainModule: path.join(distDir, "duckdb-mvp.wasm"),
        mainWorker: path.join(distDir, "duckdb-node-mvp.worker.cjs"),
      },
      eh: {
        mainModule: path.join(distDir, "duckdb-eh.wasm"),
        mainWorker: path.join(distDir, "duckdb-node-eh.worker.cjs"),
      },
    },
    new duckdbNode.VoidLogger(),
    duckdbNode.NODE_RUNTIME,
  );
  await db.instantiate();
  db.open({ query: { castBigIntToDouble: true } });
  const conn = db.connect();
  const results = [];
  try {
    for (const item of queries) {
      try {
        const rows = conn.query(item.sql).toArray().map((r) => r.toJSON());
        results.push({ id: item.id, ok: true, rows });
      } catch (err) {
        results.push({ id: item.id, ok: false, error: err && err.message ? err.message : String(err) });
      }
    }
  } finally {
    conn.close();
  }
  console.log(JSON.stringify(results));
})();
"""
    proc = subprocess.run(
        [
            "node",
            "-e",
            script,
            str(DUCKDB_BLOCKING_ENTRY),
            str(DUCKDB_DIST_DIR),
            json.dumps(queries),
        ],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)


class ParquetCodecTests(unittest.TestCase):
    def test_magic_footer_and_bool_before_int_inference(self) -> None:
        rows = [
            {"flag": True, "count": 42, "ratio": 1.25, "label": "alpha"},
            {"flag": False, "count": -7, "ratio": 0.5, "label": "beta"},
        ]
        schema = infer_parquet_schema(rows)
        self.assertEqual([c.physical_type for c in schema], ["BOOLEAN", "INT64", "DOUBLE", "BYTE_ARRAY"])
        self.assertTrue(schema[3].logical_utf8)

        mixed_schema = infer_parquet_schema([{"v": True}, {"v": 1}])
        self.assertEqual(mixed_schema[0].physical_type, "BYTE_ARRAY")
        self.assertTrue(mixed_schema[0].logical_utf8)

        raw = encode_parquet_table(rows, compression="uncompressed")
        self.assertEqual(raw[:4], b"PAR1")
        self.assertEqual(raw[-4:], b"PAR1")
        footer_len = struct.unpack_from("<I", raw, len(raw) - 8)[0]
        self.assertGreater(footer_len, 0)
        self.assertLess(footer_len + 12, len(raw))

        meta = verify_parquet_bytes(raw, expected_rows=2)
        self.assertEqual(meta.version, 1)
        self.assertEqual(meta.num_rows, 2)
        self.assertEqual(meta.row_group_count, 1)
        self.assertEqual(meta.codec, "uncompressed")
        self.assertEqual(decode_parquet_table(raw), rows)

    def test_gzip_compression_int64_extremes_double_and_unicode(self) -> None:
        rows = [
            {
                "b": True,
                "i64": -(1 << 63),
                "dbl": -12345.678901234,
                "txt": "hello-世界-🚀",
            },
            {
                "b": None,
                "i64": (1 << 63) - 1,
                "dbl": 0.0,
                "txt": None,
            },
            {
                "b": False,
                "i64": None,
                "dbl": 3.141592653589793,
                "txt": "",
            },
        ]
        raw = encode_parquet_table(rows, compression="gzip")
        self.assertIn(b"\x1f\x8b", raw[4:-8])

        meta = inspect_parquet_metadata(raw)
        self.assertEqual(meta.codec, "gzip")
        self.assertEqual(meta.num_rows, 3)

        verified = verify_parquet_bytes(raw, expected_rows=3)
        self.assertEqual(verified.codec, "gzip")
        self.assertEqual(decode_parquet_table(raw), rows)

    def test_empty_table_and_all_null_columns(self) -> None:
        empty_no_schema = encode_parquet_table([])
        meta0 = verify_parquet_bytes(empty_no_schema, expected_rows=0)
        self.assertEqual(meta0.num_rows, 0)
        self.assertEqual(meta0.row_group_count, 0)
        self.assertEqual(decode_parquet_table(empty_no_schema), [])

        explicit_schema = (
            ParquetColumnSpec(name="id", physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True),
            ParquetColumnSpec(name="amount", physical_type="DOUBLE", nullable=True),
        )
        empty_with_schema = encode_parquet_table([], schema=explicit_schema)
        meta1 = verify_parquet_bytes(empty_with_schema, expected_rows=0)
        self.assertEqual([c.name for c in meta1.columns], ["id", "amount"])
        self.assertEqual(decode_parquet_table(empty_with_schema), [])

        all_null_rows = [{"k": None, "n": None}, {"k": None, "n": None}]
        raw_nulls = encode_parquet_table(all_null_rows)
        verify_parquet_bytes(raw_nulls, expected_rows=2)
        self.assertEqual(decode_parquet_table(raw_nulls), all_null_rows)

    def test_int32_float_required_columns_and_rle_bitpacked_decoder(self) -> None:
        schema = (
            ParquetColumnSpec(name="i32", physical_type="INT32", nullable=False),
            ParquetColumnSpec(name="f32", physical_type="FLOAT", nullable=True),
            ParquetColumnSpec(name="raw", physical_type="BYTE_ARRAY", nullable=True, logical_utf8=False),
        )
        rows = [
            {"i32": -2147483648, "f32": 1.5, "raw": b"\x00\x01\xff"},
            {"i32": 2147483647, "f32": None, "raw": b"abc"},
        ]
        raw = encode_parquet_table(rows, schema=schema)
        verify_parquet_bytes(raw, expected_rows=2)
        decoded = decode_parquet_table(raw)
        self.assertEqual(decoded[0]["i32"], -2147483648)
        self.assertAlmostEqual(decoded[0]["f32"], 1.5, places=6)
        self.assertEqual(decoded[0]["raw"], b"\x00\x01\xff")
        self.assertIsNone(decoded[1]["f32"])
        self.assertEqual(decoded[1]["raw"], b"abc")

        bit_packed = bytes([0x03, 0b10110100])
        self.assertEqual(_decode_rle_hybrid(bit_packed, 8, 1), [0, 0, 1, 0, 1, 1, 0, 1])

    def test_verify_rejects_corrupt_or_mismatched_parquet(self) -> None:
        valid = encode_parquet_table([{"a": 1, "b": "ok"}], compression="gzip")

        with self.assertRaises(ParquetError):
            verify_parquet_bytes(b"BAD!" + valid[4:])
        with self.assertRaises(ParquetError):
            verify_parquet_bytes(valid[:-4] + b"NOPE")
        with self.assertRaises(ParquetError):
            verify_parquet_bytes(valid, expected_rows=99)

        corrupted = bytearray(valid)
        corrupted[18] ^= 0xFF
        with self.assertRaises(ParquetError):
            verify_parquet_bytes(bytes(corrupted))

        req_schema = (ParquetColumnSpec(name="req", physical_type="INT64", nullable=False),)
        with self.assertRaises(ParquetError):
            encode_parquet_table([{"req": None}], schema=req_schema)

    def test_fixed_seed_property_roundtrip_over_200_tables(self) -> None:
        rng = random.Random(20261210)
        unicode_pool = ["plain", "中文字符", "emoji🎯✅", "line\nbreak", "", "a~b/c?x=1"]

        for trial in range(220):
            codec = "gzip" if trial % 2 == 1 else "uncompressed"
            n_rows = 0 if trial % 25 == 0 else rng.randint(1, 18)

            rows: list[dict[str, Any]] = []
            has_bool = rng.random() < 0.8
            has_int = rng.random() < 0.85
            has_dbl = rng.random() < 0.85
            has_str = rng.random() < 0.9

            for _ in range(n_rows):
                row: dict[str, Any] = {}
                if has_bool:
                    row["col_bool"] = None if rng.random() < 0.2 else rng.choice([True, False])
                if has_int:
                    if rng.random() < 0.2:
                        row["col_int"] = None
                    else:
                        row["col_int"] = rng.choice(
                            [0, 1, -1, -(1 << 63), (1 << 63) - 1, rng.randint(-10**12, 10**12)]
                        )
                if has_dbl:
                    if rng.random() < 0.2:
                        row["col_dbl"] = None
                    else:
                        row["col_dbl"] = rng.choice([0.0, -0.0, 1e-9, -1e12, rng.uniform(-1e6, 1e6)])
                if has_str:
                    row["col_str"] = None if rng.random() < 0.2 else rng.choice(unicode_pool)
                if not row:
                    row["fallback"] = rng.randint(0, 100)
                rows.append(row)

            schema = infer_parquet_schema(rows)
            encoded = encode_parquet_table(rows, schema=schema, compression=codec)
            meta = verify_parquet_bytes(encoded, expected_rows=n_rows)
            self.assertEqual(meta.num_rows, n_rows)
            decoded = decode_parquet_table(encoded)
            self.assertEqual(len(decoded), len(rows))

            for expected_row, actual_row in zip(rows, decoded):
                self.assertEqual(set(actual_row.keys()), set(expected_row.keys()))
                for k, exp_v in expected_row.items():
                    act_v = actual_row[k]
                    if exp_v is None:
                        self.assertIsNone(act_v)
                    elif isinstance(exp_v, float):
                        self.assertTrue(
                            math.isclose(act_v, exp_v, rel_tol=0.0, abs_tol=0.0) or (act_v == exp_v),
                            msg=f"trial={trial} key={k} exp={exp_v!r} act={act_v!r}",
                        )
                    else:
                        self.assertEqual(type(act_v), type(exp_v))
                        self.assertEqual(act_v, exp_v)

    def test_bool_rejected_for_numeric_physical_types(self) -> None:
        numeric_types: tuple[PhysicalType, ...] = ("INT32", "INT64", "FLOAT", "DOUBLE")
        for ptype in numeric_types:
            spec = (ParquetColumnSpec(name="metric", physical_type=ptype, nullable=True),)
            with self.assertRaises(ParquetError):
                encode_parquet_table([{"metric": True}], schema=spec)

    def test_real_duckdb_zero_row_and_all_null_numeric_roundtrip(self) -> None:
        schema = (
            ParquetColumnSpec(name="id", physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True),
            ParquetColumnSpec(name="count", physical_type="INT64", nullable=True),
            ParquetColumnSpec(name="amount", physical_type="DOUBLE", nullable=True),
            ParquetColumnSpec(name="active", physical_type="BOOLEAN", nullable=True),
        )
        all_null_rows = [
            {"id": None, "count": None, "amount": None, "active": None},
            {"id": "row-2", "count": None, "amount": None, "active": True},
        ]

        with tempfile.TemporaryDirectory() as tmp:
            tdir = Path(tmp)
            empty_uncomp_path = tdir / "empty_uncompressed.parquet"
            empty_gzip_path = tdir / "empty_gzip.parquet"
            empty_noschema_path = tdir / "empty_noschema.parquet"
            nulls_uncomp_path = tdir / "nulls_uncompressed.parquet"
            nulls_gzip_path = tdir / "nulls_gzip.parquet"
            nulls_noschema_path = tdir / "nulls_noschema.parquet"

            empty_uncomp = encode_parquet_table([], schema=schema, compression="uncompressed", allow_empty_schema=False)
            empty_gzip = encode_parquet_table([], schema=schema, compression="gzip", allow_empty_schema=False)
            empty_noschema = encode_parquet_table([])
            nulls_uncomp = encode_parquet_table(all_null_rows, schema=schema, compression="uncompressed")
            nulls_gzip = encode_parquet_table(all_null_rows, schema=schema, compression="gzip")
            nulls_noschema = encode_parquet_table(all_null_rows)

            empty_uncomp_path.write_bytes(empty_uncomp)
            empty_gzip_path.write_bytes(empty_gzip)
            empty_noschema_path.write_bytes(empty_noschema)
            nulls_uncomp_path.write_bytes(nulls_uncomp)
            nulls_gzip_path.write_bytes(nulls_gzip)
            nulls_noschema_path.write_bytes(nulls_noschema)

            for raw in (empty_uncomp, empty_gzip):
                meta = verify_parquet_bytes(raw, expected_rows=0, require_non_empty_schema=True)
                self.assertEqual(meta.num_rows, 0)
                self.assertEqual(len(meta.columns), 4)
                self.assertEqual(decode_parquet_table(raw), [])

            with self.assertRaises(ParquetError):
                verify_parquet_bytes(empty_noschema, expected_rows=0, require_non_empty_schema=True)
            with self.assertRaises(ParquetError):
                encode_parquet_table([], schema=(), allow_empty_schema=False)

            for raw in (nulls_uncomp, nulls_gzip):
                meta = verify_parquet_bytes(raw, expected_rows=2, require_non_empty_schema=True)
                self.assertEqual([c.physical_type for c in meta.columns], ["BYTE_ARRAY", "INT64", "DOUBLE", "BOOLEAN"])
                self.assertEqual(decode_parquet_table(raw), all_null_rows)

            results = _run_real_duckdb_batch([
                {"id": "desc_empty_u", "sql": f"DESCRIBE SELECT * FROM read_parquet('{empty_uncomp_path}')"},
                {"id": "agg_empty_u", "sql": f"SELECT COUNT(*) AS n, SUM(amount) AS s_amt, SUM(count) AS s_cnt FROM read_parquet('{empty_uncomp_path}')"},
                {"id": "desc_empty_g", "sql": f"DESCRIBE SELECT * FROM read_parquet('{empty_gzip_path}')"},
                {"id": "agg_empty_g", "sql": f"SELECT COUNT(*) AS n, SUM(amount) AS s_amt, SUM(count) AS s_cnt FROM read_parquet('{empty_gzip_path}')"},
                {"id": "err_empty_ns", "sql": f"SELECT * FROM read_parquet('{empty_noschema_path}')"},
                {"id": "desc_nulls_u", "sql": f"DESCRIBE SELECT * FROM read_parquet('{nulls_uncomp_path}')"},
                {"id": "sel_nulls_u", "sql": f"SELECT id, count, amount, active FROM read_parquet('{nulls_uncomp_path}') ORDER BY id NULLS FIRST"},
                {"id": "agg_nulls_u", "sql": f"SELECT COUNT(*) AS n, SUM(amount) AS s_amt, SUM(count) AS s_cnt FROM read_parquet('{nulls_uncomp_path}')"},
                {"id": "pred_nulls_u", "sql": f"SELECT COUNT(*) AS pos_n FROM read_parquet('{nulls_uncomp_path}') WHERE amount > 0 AND count > 0"},
                {"id": "desc_nulls_g", "sql": f"DESCRIBE SELECT * FROM read_parquet('{nulls_gzip_path}')"},
                {"id": "pred_nulls_g", "sql": f"SELECT COUNT(*) AS pos_n FROM read_parquet('{nulls_gzip_path}') WHERE amount > 0 AND count > 0"},
                {"id": "err_nulls_ns", "sql": f"SELECT SUM(amount) AS s_amt FROM read_parquet('{nulls_noschema_path}')"},
            ])
            by_id = {item["id"]: item for item in results}

            expected_types = [
                ("id", "VARCHAR"),
                ("count", "BIGINT"),
                ("amount", "DOUBLE"),
                ("active", "BOOLEAN"),
            ]
            for key in ("desc_empty_u", "desc_empty_g", "desc_nulls_u", "desc_nulls_g"):
                self.assertTrue(by_id[key]["ok"], msg=str(by_id[key]))
                actual_types = [(r["column_name"], r["column_type"]) for r in by_id[key]["rows"]]
                self.assertEqual(actual_types, expected_types)

            for key in ("agg_empty_u", "agg_empty_g"):
                self.assertTrue(by_id[key]["ok"], msg=str(by_id[key]))
                self.assertEqual(by_id[key]["rows"], [{"n": 0, "s_amt": None, "s_cnt": None}])

            self.assertFalse(by_id["err_empty_ns"]["ok"])
            self.assertIn("non-root column", by_id["err_empty_ns"]["error"])

            self.assertTrue(by_id["sel_nulls_u"]["ok"], msg=str(by_id["sel_nulls_u"]))
            self.assertEqual(
                by_id["sel_nulls_u"]["rows"],
                [
                    {"id": None, "count": None, "amount": None, "active": None},
                    {"id": "row-2", "count": None, "amount": None, "active": True},
                ],
            )
            self.assertTrue(by_id["agg_nulls_u"]["ok"], msg=str(by_id["agg_nulls_u"]))
            self.assertEqual(by_id["agg_nulls_u"]["rows"], [{"n": 2, "s_amt": None, "s_cnt": None}])
            self.assertTrue(by_id["pred_nulls_u"]["ok"], msg=str(by_id["pred_nulls_u"]))
            self.assertEqual(by_id["pred_nulls_u"]["rows"], [{"pos_n": 0}])
            self.assertTrue(by_id["pred_nulls_g"]["ok"], msg=str(by_id["pred_nulls_g"]))
            self.assertEqual(by_id["pred_nulls_g"]["rows"], [{"pos_n": 0}])

            self.assertFalse(by_id["err_nulls_ns"]["ok"])
            self.assertIn("VARCHAR", by_id["err_nulls_ns"]["error"])

    def test_build_payloads_writer_and_publisher_apply_artifact_schemas_with_real_duckdb(self) -> None:
        schemas = {
            "ads/empty_metrics": (
                ParquetColumnSpec(name="dept", physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True),
                ParquetColumnSpec(name="row_count", physical_type="INT64", nullable=True),
                ParquetColumnSpec(name="total_amount", physical_type="DOUBLE", nullable=True),
                ParquetColumnSpec(name="is_synthetic", physical_type="BOOLEAN", nullable=True),
            ),
            "dwd/null_detail.parquet": (
                ParquetColumnSpec(name="source_id", physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True),
                ParquetColumnSpec(name="amount", physical_type="DOUBLE", nullable=True),
                ParquetColumnSpec(name="seq_no", physical_type="INT64", nullable=True),
            ),
        }
        artifacts = {
            "ads/empty_metrics": [],
            "dwd/null_detail": [
                {"source_id": "S1", "amount": None, "seq_no": None, "extra_flag": True},
            ],
        }

        with self.assertRaises(ParquetError):
            build_version_artifact_payloads(
                "demo-schema",
                "v-missing-schema",
                {"ads/empty_metrics": [], "ads/undeclared": [{"x": 1}]},
                formats=("parquet",),
                artifact_schemas=schemas,
            )
        with self.assertRaises(ParquetError):
            build_version_artifact_payloads(
                "demo-schema",
                "v-basename-only",
                {"dwd/null_detail": [{"source_id": "S1"}]},
                formats=("parquet",),
                artifact_schemas={"null_detail": schemas["dwd/null_detail.parquet"]},
            )

        _, _, objects = build_version_artifact_payloads(
            "demo-schema",
            "v1",
            artifacts,
            formats=("parquet",),
            artifact_schemas=schemas,
        )
        by_rel = {rel: raw for rel, raw, _, _, _ in objects}
        empty_meta = verify_parquet_bytes(by_rel["ads/empty_metrics.parquet"], expected_rows=0, require_non_empty_schema=True)
        self.assertEqual([c.name for c in empty_meta.columns], ["dept", "row_count", "total_amount", "is_synthetic"])
        null_meta = verify_parquet_bytes(by_rel["dwd/null_detail.parquet"], expected_rows=1, require_non_empty_schema=True)
        self.assertEqual(
            [(c.name, c.physical_type) for c in null_meta.columns],
            [("source_id", "BYTE_ARRAY"), ("amount", "DOUBLE"), ("seq_no", "INT64"), ("extra_flag", "BOOLEAN")],
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            writer = LakeWriter(root / "lake")
            writer.write_version(
                "demo-schema",
                "v1",
                artifacts,
                artifact_schemas=schemas,
            )
            vdir = writer.version_dir("demo-schema", "v1")
            empty_file = vdir / "ads/empty_metrics.parquet"
            null_file = vdir / "dwd/null_detail.parquet"

            results = _run_real_duckdb_batch([
                {"id": "desc_empty", "sql": f"DESCRIBE SELECT * FROM read_parquet('{empty_file}', hive_partitioning=false)"},
                {"id": "agg_empty", "sql": f"SELECT COUNT(*) AS n, SUM(total_amount) AS s_amt, SUM(row_count) AS s_cnt FROM read_parquet('{empty_file}', hive_partitioning=false)"},
                {"id": "desc_null", "sql": f"DESCRIBE SELECT * FROM read_parquet('{null_file}', hive_partitioning=false)"},
                {"id": "pred_null", "sql": f"SELECT COUNT(*) AS pos_n FROM read_parquet('{null_file}', hive_partitioning=false) WHERE amount > 0 OR seq_no > 0"},
            ])
            by_id = {item["id"]: item for item in results}
            self.assertEqual(
                [(r["column_name"], r["column_type"]) for r in by_id["desc_empty"]["rows"]],
                [("dept", "VARCHAR"), ("row_count", "BIGINT"), ("total_amount", "DOUBLE"), ("is_synthetic", "BOOLEAN")],
            )
            self.assertEqual(by_id["agg_empty"]["rows"], [{"n": 0, "s_amt": None, "s_cnt": None}])
            self.assertEqual(
                [(r["column_name"], r["column_type"]) for r in by_id["desc_null"]["rows"]],
                [("source_id", "VARCHAR"), ("amount", "DOUBLE"), ("seq_no", "BIGINT"), ("extra_flag", "BOOLEAN")],
            )
            self.assertEqual(by_id["pred_null"]["rows"], [{"pos_n": 0}])

        storage = InMemoryObjectStorageAdapter()
        pub = LakePublisher(storage)
        pub.publish_rows(
            "demo-schema",
            "v2",
            artifacts,
            is_synthetic=True,
            source_mode="local-synthetic",
            artifact_schemas=schemas,
        )
        pub_empty = storage.get_object("demo-schema/lake/v=v2/ads/empty_metrics.parquet")
        pub_meta = inspect_parquet_metadata(pub_empty)
        self.assertEqual(len(pub_meta.columns), 4)
        self.assertEqual([c.physical_type for c in pub_meta.columns], ["BYTE_ARRAY", "INT64", "DOUBLE", "BOOLEAN"])

        with tempfile.TemporaryDirectory() as tmp_bad:
            bad_lake = Path(tmp_bad) / "lake"
            bad_writer = LakeWriter(bad_lake)
            bad_writer.write_version("demo-schema", "v-empty-cols", {"ads/empty_metrics": []})
            bad_vdir = bad_writer.version_dir("demo-schema", "v-empty-cols")
            with self.assertRaises(ParquetError):
                verify_disk_version_dir(bad_vdir, "demo-schema", "v-empty-cols")
            with self.assertRaises(ParquetError):
                swap_release_pointer(bad_lake, "demo-schema", "v-empty-cols")

        bad_storage = InMemoryObjectStorageAdapter()
        bad_pub = LakePublisher(bad_storage)
        with self.assertRaises(ParquetError):
            bad_pub.publish_rows(
                "demo-schema",
                "v-empty-cols",
                {"ads/empty_metrics": []},
                is_synthetic=True,
                source_mode="local-synthetic",
            )


if __name__ == "__main__":
    unittest.main()
