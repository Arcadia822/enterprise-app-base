from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any

from local_bi_etl_core import (
    DEFAULT_PARQUET_COMPRESSION,
    InMemoryObjectStorageAdapter,
    LakePublisher,
    build_version_artifact_payloads,
    encode_parquet_table,
    inspect_parquet_metadata,
    verify_parquet_bytes,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
DUCKDB_DIST_DIR = REPO_ROOT / "packages/analytics-core/node_modules/@duckdb/duckdb-wasm/dist"
DUCKDB_BLOCKING_ENTRY = DUCKDB_DIST_DIR / "duckdb-node-blocking.cjs"


def _run_real_duckdb_queries(queries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Run SQL against real @duckdb/duckdb-wasm in Node (no mocks, no skips)."""
    if not DUCKDB_BLOCKING_ENTRY.is_file():
        raise AssertionError(f"DuckDB-WASM runtime missing at {DUCKDB_BLOCKING_ENTRY}")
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
      const rows = conn.query(item.sql).toArray().map((r) => r.toJSON());
      results.push({ id: item.id, rows });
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


def _generate_synthetic_record_rows(count: int = 1979) -> list[dict[str, Any]]:
    """Generate multi-column synthetic ledger rows for Parquet compression and DuckDB verification."""
    depts = [
        ("DEPT_NA", "North America Delivery", "REGION_A"),
        ("DEPT_EMEA", "EMEA Enterprise Services", "REGION_B"),
        ("DEPT_APAC", "APAC Regional Operations", "REGION_C"),
        ("DEPT_LATAM", "LATAM Implementation", "REGION_D"),
        ("DEPT_HQ", "Global Shared Delivery", "REGION_HQ"),
    ]
    categories = [
        ("Travel & Lodging", "Flight Ticket"),
        ("Travel & Lodging", "Hotel Accommodation"),
        ("Cloud Infrastructure", "Compute & Storage"),
        ("Professional Services", "Subcontractor Fee"),
        ("Marketing & Events", "Regional Summit"),
        ("Office & Ops", "Tooling License"),
    ]
    statuses = ("Approved", "Settled", "Posted")
    record_types = ("Direct", "Indirect", "Shared")
    rows: list[dict[str, Any]] = []
    for idx in range(count):
        month_num = (idx % 12) + 1
        day_num = (idx % 28) + 1
        biz_date = f"2026-{month_num:02d}-{day_num:02d}"
        month = f"2026-{month_num:02d}"
        dept_id, dept_name, region_id = depts[idx % len(depts)]
        cat, sub_cat = categories[idx % len(categories)]
        item_idx = (idx % 48) + 1
        amount = round(((idx * 137) % 9500) + 125.5 + ((idx % 99) / 100.0), 2)
        rows.append(
            {
                "row_id": f"REC-2026-{idx + 1:05d}",
                "biz_date": biz_date,
                "month": month,
                "department_id": dept_id,
                "department_name": dept_name,
                "region_id": region_id,
                "item_code": f"ITEM-2026-{item_idx:03d}",
                "item_name": f"Demo Workstream Phase {item_idx:02d}",
                "account_name": f"Demo Account {(idx % 30) + 1:02d}",
                "owner_name": f"Owner {(idx % 25) + 1:02d}",
                "category": cat,
                "subcategory": sub_cat,
                "record_type": record_types[idx % len(record_types)],
                "status": statuses[idx % len(statuses)],
                "currency": "USD" if idx % 3 else "EUR",
                "amount": amount,
                "tax_amount": round(amount * 0.06, 2),
                "voucher_no": f"VCH-{month.replace('-', '')}-{idx + 1:05d}",
                "description": (
                    f"{dept_name} - {cat}/{sub_cat} for ITEM-2026-{item_idx:03d} "
                    f"settlement batch {month} ref INV-{idx + 10000}"
                ),
            }
        )
    return rows


class ParquetCompressionAndDedupTests(unittest.TestCase):
    def test_default_compression_is_gzip_and_duckdb_wasm_reads_1979_rows_accurately(self) -> None:
        self.assertEqual(DEFAULT_PARQUET_COMPRESSION, "gzip")

        rows = _generate_synthetic_record_rows(1979)
        expected_total = round(sum(r["amount"] for r in rows), 2)

        raw_uncompressed = encode_parquet_table(rows, compression="uncompressed")
        raw_default_gzip = encode_parquet_table(rows)

        meta_unc = verify_parquet_bytes(raw_uncompressed, expected_rows=1979)
        meta_gzip = verify_parquet_bytes(raw_default_gzip, expected_rows=1979)
        self.assertEqual(meta_unc.codec, "uncompressed")
        self.assertEqual(meta_gzip.codec, "gzip")
        self.assertEqual(inspect_parquet_metadata(raw_default_gzip).codec, "gzip")

        # Real compression ratio check: gzip MUST shrink multi-column Parquet dramatically (>65% savings).
        savings_ratio = 1.0 - (len(raw_default_gzip) / len(raw_uncompressed))
        self.assertGreater(
            savings_ratio,
            0.65,
            f"Expected >65% size reduction; got {len(raw_uncompressed)} -> {len(raw_default_gzip)} ({savings_ratio:.2%})",
        )

        # Verify real @duckdb/duckdb-wasm in Node reads the gzip Parquet cleanly with exact 0.00 parity.
        with tempfile.TemporaryDirectory(prefix="etl-gzip-duckdb-") as tmpdir:
            gz_path = Path(tmpdir) / "demo_record_fact.parquet"
            gz_path.write_bytes(raw_default_gzip)
            sql_path = gz_path.as_posix().replace("'", "''")

            results = _run_real_duckdb_queries(
                [
                    {
                        "id": "totals",
                        "sql": (
                            f"SELECT COUNT(*) AS cnt, ROUND(SUM(amount), 2) AS total_amount, "
                            f"MAX(biz_date) AS latest_date FROM read_parquet('{sql_path}')"
                        ),
                    },
                    {
                        "id": "page1",
                        "sql": (
                            f"SELECT row_id, biz_date, amount FROM read_parquet('{sql_path}') "
                            f"ORDER BY biz_date DESC, row_id DESC LIMIT 50 OFFSET 0"
                        ),
                    },
                    {
                        "id": "group_by_dept",
                        "sql": (
                            f"SELECT department_id, COUNT(*) AS cnt, ROUND(SUM(amount), 2) AS total_amount "
                            f"FROM read_parquet('{sql_path}') GROUP BY department_id ORDER BY department_id"
                        ),
                    },
                ]
            )
            by_id = {item["id"]: item["rows"] for item in results}

            self.assertEqual(len(by_id["totals"]), 1)
            self.assertEqual(int(by_id["totals"][0]["cnt"]), 1979)
            self.assertAlmostEqual(float(by_id["totals"][0]["total_amount"]), expected_total, places=2)
            self.assertEqual(by_id["totals"][0]["latest_date"], "2026-12-28")

            self.assertEqual(len(by_id["page1"]), 50)
            self.assertEqual(by_id["page1"][0]["biz_date"], "2026-12-28")

            dept_sum = round(sum(float(r["total_amount"]) for r in by_id["group_by_dept"]), 2)
            self.assertAlmostEqual(dept_sum, expected_total, places=2)
            self.assertEqual(len(by_id["group_by_dept"]), 5)

    def test_canonical_detail_metadata_and_legacy_alias_deduplication(self) -> None:
        rows = _generate_synthetic_record_rows(1979)
        record_policy = {
            "defaultPreset": "latest_business_day",
            "dateColumn": "biz_date",
            "localWindowDays": 90,
            "localMaxRows": 200000,
        }
        artifacts = {
            "dwd/demo_record_fact": rows,
            "ads/demo_records_legacy": rows,
            "dwd/demo_records_mirror": rows,
        }
        artifact_metadata = {
            "dwd/demo_record_fact": {
                "sliceRole": "canonical_detail",
                "tableKind": "record",
                "dateRangePolicy": record_policy,
            },
            "ads/demo_records_legacy": {
                "sliceRole": "legacy_detail_alias",
                "deprecatedLegacy": True,
                "canonicalSliceName": "demo_record_fact",
                "tableKind": "record",
                "dateRangePolicy": record_policy,
            },
            "dwd/demo_records_mirror": {
                "sliceRole": "legacy_detail_alias",
                "deprecatedLegacy": True,
                "canonicalSliceName": "demo_record_fact",
                "tableKind": "record",
                "dateRangePolicy": record_policy,
            },
            # Bare basename keys MUST NOT ambiguously match layer-qualified artifacts
            "demo_record_fact": {
                "deprecatedLegacy": True,
            },
        }

        # Mode A: Compat mode (omit_deprecated_legacy_artifacts=False) emits metadata & defaults to gzip.
        manifest_compat, _, objects_compat = build_version_artifact_payloads(
            "demo-bi",
            "v20261228-compat",
            artifacts,
            formats=("parquet",),
            artifact_metadata=artifact_metadata,
            omit_deprecated_legacy_artifacts=False,
        )
        self.assertEqual(manifest_compat["parquetCompression"], "gzip")
        self.assertEqual(len(manifest_compat["artifacts"]), 3)
        by_path = {a["path"]: a for a in manifest_compat["artifacts"]}
        self.assertEqual(by_path["dwd/demo_record_fact.parquet"]["sliceRole"], "canonical_detail")
        self.assertNotIn("deprecatedLegacy", by_path["dwd/demo_record_fact.parquet"])
        self.assertEqual(by_path["dwd/demo_record_fact.parquet"]["tableKind"], "record")
        self.assertEqual(
            by_path["dwd/demo_record_fact.parquet"]["dateRangePolicy"]["defaultPreset"],
            "latest_business_day",
        )
        self.assertEqual(by_path["dwd/demo_record_fact.parquet"]["compression"], "gzip")
        self.assertTrue(by_path["ads/demo_records_legacy.parquet"]["deprecatedLegacy"])
        self.assertEqual(by_path["ads/demo_records_legacy.parquet"]["canonicalSliceName"], "demo_record_fact")
        self.assertTrue(by_path["dwd/demo_records_mirror.parquet"]["deprecatedLegacy"])
        self.assertNotIn("legacySliceAliases", manifest_compat)

        # Mode B: Deduplicated mode (omit_deprecated_legacy_artifacts=True) eliminates 3x duplication.
        manifest_dedup, _, objects_dedup = build_version_artifact_payloads(
            "demo-bi",
            "v20261228-dedup",
            artifacts,
            formats=("parquet",),
            artifact_metadata=artifact_metadata,
            omit_deprecated_legacy_artifacts=True,
        )
        self.assertEqual(len(manifest_dedup["artifacts"]), 1)
        self.assertEqual(manifest_dedup["artifacts"][0]["path"], "dwd/demo_record_fact.parquet")
        self.assertIn("legacySliceAliases", manifest_dedup)
        self.assertEqual(
            sorted(manifest_dedup["legacySliceAliases"].keys()),
            ["ads/demo_records_legacy", "dwd/demo_records_mirror"],
        )
        self.assertEqual(
            manifest_dedup["legacySliceAliases"]["ads/demo_records_legacy"]["canonicalSliceName"],
            "demo_record_fact",
        )

        # Total wire bytes drop by ~3x from compat (3 copies) to dedup (1 canonical copy).
        compat_bytes = sum(len(raw) for _, raw, _, _, _ in objects_compat)
        dedup_bytes = sum(len(raw) for _, raw, _, _, _ in objects_dedup)
        self.assertLess(dedup_bytes, compat_bytes * 0.4)

        # Verify LakePublisher publishes & verifies deduplicated gzip release cleanly.
        storage = InMemoryObjectStorageAdapter()
        pub = LakePublisher(storage=storage)
        pub_report = pub.publish_rows(
            "demo-bi",
            "v20261228-pub",
            artifacts,
            is_synthetic=True,
            source_mode="local-synthetic",
            formats=("parquet",),
            artifact_metadata=artifact_metadata,
            omit_deprecated_legacy_artifacts=True,
            promote=False,
        )
        self.assertEqual(pub_report.artifact_count, 1)
        self.assertTrue(pub.verify_published_version("demo-bi", "v20261228-pub"))

    def test_gzip_parquet_encoding_is_deterministic_across_seconds(self) -> None:
        from unittest.mock import patch

        rows = _generate_synthetic_record_rows(120)
        with patch("time.time", return_value=1700000001.25):
            raw_t1 = encode_parquet_table(rows, compression="gzip")
        with patch("time.time", return_value=1700000099.75):
            raw_t2 = encode_parquet_table(rows, compression="gzip")
        self.assertEqual(raw_t1, raw_t2, "gzip Parquet bytes must be deterministic across wall-clock seconds (mtime=0)")

        # Simulate crash after artifact upload (at t1) before release-manifest.json write,
        # then retry publish_rows for the same data_version at a later wall-clock second (t2).
        storage = InMemoryObjectStorageAdapter()
        with patch("time.time", return_value=1700000001.0):
            _, _, pre_objects = build_version_artifact_payloads(
                "demo-bi",
                "v20261228-retry",
                {"dwd/demo_record_fact": rows},
                formats=("parquet",),
            )
            for rel_path, raw_bytes, content_type, _, _ in pre_objects:
                storage.put_object(
                    f"demo-bi/lake/v=v20261228-retry/{rel_path}",
                    raw_bytes,
                    content_type=content_type,
                    if_none_match=True,
                )
        pub = LakePublisher(storage=storage)
        with patch("time.time", return_value=1700000050.0):
            r2 = pub.publish_rows(
                "demo-bi",
                "v20261228-retry",
                {"dwd/demo_record_fact": rows},
                is_synthetic=True,
                source_mode="local-synthetic",
                formats=("parquet",),
                promote=False,
            )
        self.assertEqual(r2.artifact_count, 1)
        self.assertTrue(pub.verify_published_version("demo-bi", "v20261228-retry"))

    def test_omit_deprecated_legacy_fails_closed_when_replacement_missing(self) -> None:
        rows = _generate_synthetic_record_rows(20)
        with self.assertRaises(ValueError):
            build_version_artifact_payloads(
                "demo-bi",
                "v20261228-missing-canon",
                {"ads/demo_records_legacy": rows},
                formats=("parquet",),
                artifact_metadata={
                    "ads/demo_records_legacy": {
                        "deprecatedLegacy": True,
                        "canonicalSliceName": "demo_record_fact",
                    }
                },
                omit_deprecated_legacy_artifacts=True,
            )
        with self.assertRaises(ValueError):
            build_version_artifact_payloads(
                "demo-bi",
                "v20261228-empty-canon",
                {"ads/demo_records_legacy": rows},
                formats=("parquet",),
                artifact_metadata={
                    "ads/demo_records_legacy": {
                        "deprecatedLegacy": True,
                    }
                },
                omit_deprecated_legacy_artifacts=True,
            )


if __name__ == "__main__":
    unittest.main()
