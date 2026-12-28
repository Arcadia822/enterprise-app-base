from __future__ import annotations

import hashlib
import json
import random
import tempfile
import unittest
from pathlib import Path
from typing import Any

from local_bi_etl_core.lake_writer import (
    LakeWriter,
    build_version_artifact_payloads,
    verify_disk_version_dir,
)
from local_bi_etl_core.object_storage import (
    InMemoryObjectStorageAdapter,
    ObjectStorageError,
)
from local_bi_etl_core.parquet import ParquetColumnSpec, inspect_parquet_metadata
from local_bi_etl_core.partitioned_lake import (
    NULL_PARTITION_MONTH,
    artifact_supports_monthly_partitioning,
    build_monthly_partition_payloads,
    compute_rows_content_hash,
    group_rows_by_month,
    infer_row_partition_month,
    normalize_partition_month,
    read_monthly_partitions,
)
from local_bi_etl_core.publisher import LakePublisher


class TestPartitionHelpers(unittest.TestCase):
    def test_normalize_partition_month_variants(self) -> None:
        self.assertEqual(normalize_partition_month("2026-10"), "2026-10")
        self.assertEqual(normalize_partition_month(" 2026-01 "), "2026-01")
        self.assertEqual(normalize_partition_month("2026-12-31"), "2026-12")
        self.assertEqual(normalize_partition_month("2026-03-15T08:30:00Z"), "2026-03")
        self.assertEqual(normalize_partition_month("2026/07/09"), "2026-07")
        self.assertEqual(normalize_partition_month("2026/11/02 14:00"), "2026-11")

        for invalid in (
            None,
            "",
            "   ",
            12345,
            True,
            "2026-00",
            "2026-13",
            "2026-10-00",
            "2026-10-32",
            "2026-10-051",
            "not-a-date",
        ):
            self.assertEqual(normalize_partition_month(invalid), NULL_PARTITION_MONTH)

    def test_infer_row_partition_month_precedence_and_grouping(self) -> None:
        rows = [
            {"id": "r4", "biz_month": None, "biz_date": None, "event_date": None},
            {"id": "r3", "biz_month": "invalid", "biz_date": "2026/12/04"},
            {"id": "r1", "biz_month": "2026-10", "biz_date": "2026-11-01"},
            {"id": "r2", "event_date": "2026-11-18T00:00:00+08:00"},
        ]
        self.assertEqual(infer_row_partition_month(rows[0]), NULL_PARTITION_MONTH)
        self.assertEqual(infer_row_partition_month(rows[1]), "2026-12")
        self.assertEqual(infer_row_partition_month(rows[2]), "2026-10")
        self.assertEqual(infer_row_partition_month(rows[3]), "2026-11")

        self.assertTrue(artifact_supports_monthly_partitioning(rows))
        self.assertFalse(artifact_supports_monthly_partitioning([]))
        self.assertFalse(
            artifact_supports_monthly_partitioning(
                [{"id": "a", "name": "alpha"}, {"id": "b", "biz_month": "bad"}]
            )
        )

        grouped = group_rows_by_month(rows)
        self.assertEqual(
            list(grouped.keys()),
            ["2026-10", "2026-11", "2026-12", NULL_PARTITION_MONTH],
        )
        self.assertEqual([r["id"] for r in grouped["2026-10"]], ["r1"])
        self.assertEqual([r["id"] for r in grouped["2026-11"]], ["r2"])
        self.assertEqual([r["id"] for r in grouped["2026-12"]], ["r3"])
        self.assertEqual([r["id"] for r in grouped[NULL_PARTITION_MONTH]], ["r4"])

    def test_compute_rows_content_hash_is_key_order_independent(self) -> None:
        rows_a = [{"b": 2, "a": 1}, {"d": "x", "c": None}]
        rows_b = [{"a": 1, "b": 2}, {"c": None, "d": "x"}]
        self.assertEqual(compute_rows_content_hash(rows_a), compute_rows_content_hash(rows_b))
        self.assertNotEqual(
            compute_rows_content_hash(rows_a),
            compute_rows_content_hash([{"a": 1, "b": 3}, {"c": None, "d": "x"}]),
        )


class TestPartitionedPublishAndCarryForward(unittest.TestCase):
    def _sample_artifacts(self) -> dict[str, list[dict[str, Any]]]:
        return {
            "dwd/active_rows": [
                {"id": "d1", "biz_month": "2026-10", "dept": "DEPT_A", "amount": 100.5},
                {"id": "d2", "biz_month": "2026-11", "dept": "DEPT_B", "amount": 200.25},
                {"id": "d3", "biz_month": "2026-12", "dept": "DEPT_A", "amount": 300.0},
                {"id": "d4", "biz_month": None, "dept": "DEPT_C", "amount": 50.0},
            ],
            "ads/summary_cube": [
                {"biz_month": "2026-10", "dept": "DEPT_A", "total_amount": 100.5},
                {"biz_month": "2026-12", "dept": "DEPT_A", "total_amount": 300.0},
            ],
            "ads/static_lookup": [
                {"code": "K1", "label": "Static Row"},
            ],
        }

    def test_publish_rows_round_trip_and_selective_month_reads(self) -> None:
        storage = InMemoryObjectStorageAdapter()
        publisher = LakePublisher(storage)
        artifacts = self._sample_artifacts()
        schemas = {
            "dwd/active_rows": (
                ParquetColumnSpec("id", "BYTE_ARRAY", nullable=False, logical_utf8=True),
                ParquetColumnSpec("biz_month", "BYTE_ARRAY", nullable=True, logical_utf8=True),
                ParquetColumnSpec("dept", "BYTE_ARRAY", nullable=False, logical_utf8=True),
                ParquetColumnSpec("amount", "DOUBLE", nullable=False),
            ),
            "ads/summary_cube": (
                ParquetColumnSpec("biz_month", "BYTE_ARRAY", nullable=False, logical_utf8=True),
                ParquetColumnSpec("dept", "BYTE_ARRAY", nullable=False, logical_utf8=True),
                ParquetColumnSpec("total_amount", "DOUBLE", nullable=False),
            ),
            "ads/static_lookup": (
                ParquetColumnSpec("code", "BYTE_ARRAY", nullable=False, logical_utf8=True),
                ParquetColumnSpec("label", "BYTE_ARRAY", nullable=False, logical_utf8=True),
            ),
        }

        dry_report = publisher.publish_rows(
            "demo-lake",
            "v1",
            artifacts,
            is_synthetic=True,
            source_mode="local-synthetic",
            compression="gzip",
            dry_run=True,
            artifact_schemas=schemas,
            include_monthly_partitions=True,
        )
        self.assertIsNotNone(dry_report.partitions_manifest)

        report = publisher.publish_rows(
            "demo-lake",
            "v1",
            artifacts,
            is_synthetic=True,
            source_mode="local-synthetic",
            compression="gzip",
            artifact_schemas=schemas,
            include_monthly_partitions=True,
        )
        self.assertTrue(report.verified)
        self.assertEqual(report.total_byte_size, dry_report.total_byte_size)
        self.assertIsNotNone(report.partitions_manifest)

        manifest = json.loads(
            storage.get_object("demo-lake/lake/v=v1/release-manifest.json").decode("utf-8")
        )
        self.assertEqual(
            [a["name"] for a in manifest["artifacts"]],
            ["active_rows", "summary_cube", "static_lookup"],
        )
        partitions = manifest["partitions"]
        self.assertEqual(partitions["schemaVersion"], 1)
        self.assertEqual(partitions["partitionBy"], "month")
        items = partitions["items"]
        self.assertEqual(
            [(it["artifact"], it["month"]) for it in items],
            [
                ("dwd/active_rows", "2026-10"),
                ("dwd/active_rows", "2026-11"),
                ("dwd/active_rows", "2026-12"),
                ("dwd/active_rows", NULL_PARTITION_MONTH),
                ("ads/summary_cube", "2026-10"),
                ("ads/summary_cube", "2026-12"),
            ],
        )
        self.assertTrue(all(it["carriedForwardFromVersion"] is None for it in items))

        oct_rows = read_monthly_partitions(
            storage, "demo-lake", "v1", "dwd/active_rows", months=["2026-10"]
        )
        self.assertEqual(oct_rows, [artifacts["dwd/active_rows"][0]])

        subset_rows = read_monthly_partitions(
            storage,
            "demo-lake",
            "v1",
            "dwd/active_rows.parquet",
            months=[NULL_PARTITION_MONTH, "2026-12"],
        )
        self.assertEqual(
            subset_rows,
            [artifacts["dwd/active_rows"][2], artifacts["dwd/active_rows"][3]],
        )

        all_rows = read_monthly_partitions(storage, "demo-lake", "v1", "dwd/active_rows")
        self.assertEqual(all_rows, artifacts["dwd/active_rows"])

        self.assertEqual(
            read_monthly_partitions(storage, "demo-lake", "v1", "ads/static_lookup"),
            [],
        )

    def test_carry_forward_unchanged_months_and_tamper_fallback(self) -> None:
        storage = InMemoryObjectStorageAdapter()
        publisher = LakePublisher(storage)
        v1_artifacts = {
            "dwd/active_rows": [
                {"id": "1", "biz_month": "2026-10", "amount": 10.0},
                {"id": "2", "biz_month": "2026-11", "amount": 20.0},
                {"id": "3", "biz_month": "2026-12", "amount": 30.0},
            ]
        }
        publisher.publish_rows(
            "demo-lake",
            "v1",
            v1_artifacts,
            is_synthetic=True,
            source_mode="local-synthetic",
            include_monthly_partitions=True,
        )
        v1_manifest = json.loads(
            storage.get_object("demo-lake/lake/v=v1/release-manifest.json").decode("utf-8")
        )
        v1_items = {it["month"]: it for it in v1_manifest["partitions"]["items"]}

        v2_artifacts = {
            "dwd/active_rows": [
                {"id": "1", "biz_month": "2026-10", "amount": 10.0},
                {"id": "2", "biz_month": "2026-11", "amount": 20.0},
                {"id": "3", "biz_month": "2026-12", "amount": 99.0},
                {"id": "4", "biz_month": "2026-12", "amount": 1.0},
            ]
        }
        build_res = build_monthly_partition_payloads(
            v2_artifacts,
            dirty_months={"2026-12"},
            previous_version="v1",
            previous_manifest=v1_manifest,
            previous_storage=storage,
            domain_id="demo-lake",
        )
        self.assertEqual(build_res.carried_forward_count, 2)
        self.assertEqual(build_res.rebuilt_count, 1)

        publisher.publish_rows(
            "demo-lake",
            "v2",
            v2_artifacts,
            is_synthetic=True,
            source_mode="local-synthetic",
            include_monthly_partitions=True,
            dirty_months={"2026-12"},
            previous_version="v1",
        )
        v2_manifest = json.loads(
            storage.get_object("demo-lake/lake/v=v2/release-manifest.json").decode("utf-8")
        )
        v2_items = {it["month"]: it for it in v2_manifest["partitions"]["items"]}

        for unchanged_month in ("2026-10", "2026-11"):
            self.assertEqual(v2_items[unchanged_month]["carriedForwardFromVersion"], "v1")
            self.assertEqual(v2_items[unchanged_month]["sha256"], v1_items[unchanged_month]["sha256"])
            v1_bytes = storage.get_object(f"demo-lake/lake/v=v1/{v1_items[unchanged_month]['path']}")
            v2_bytes = storage.get_object(f"demo-lake/lake/v=v2/{v2_items[unchanged_month]['path']}")
            self.assertEqual(v1_bytes, v2_bytes)

        self.assertIsNone(v2_items["2026-12"]["carriedForwardFromVersion"])
        self.assertNotEqual(v2_items["2026-12"]["sha256"], v1_items["2026-12"]["sha256"])
        self.assertEqual(
            read_monthly_partitions(storage, "demo-lake", "v2", "dwd/active_rows"),
            v2_artifacts["dwd/active_rows"],
        )

        codec_change_build = build_monthly_partition_payloads(
            v2_artifacts,
            compression="uncompressed",
            dirty_months={"2026-12"},
            previous_version="v1",
            previous_manifest=v1_manifest,
            previous_storage=storage,
            domain_id="demo-lake",
        )
        self.assertEqual(codec_change_build.carried_forward_count, 0)
        self.assertEqual(codec_change_build.rebuilt_count, 3)
        for _, raw_bytes, _, _, _ in codec_change_build.encoded_objects:
            self.assertEqual(inspect_parquet_metadata(raw_bytes).codec, "uncompressed")

        tampered_key = f"demo-lake/lake/v=v1/{v1_items['2026-10']['path']}"
        storage.put_object(tampered_key, b"CORRUPTED_PARQUET", if_none_match=False)

        with self.assertRaises(ObjectStorageError):
            publisher.verify_published_version("demo-lake", "v1")
        with self.assertRaises(ObjectStorageError):
            read_monthly_partitions(storage, "demo-lake", "v1", "dwd/active_rows")

        fallback_build = build_monthly_partition_payloads(
            v2_artifacts,
            dirty_months={"2026-12"},
            previous_version="v1",
            previous_manifest=v1_manifest,
            previous_storage=storage,
            domain_id="demo-lake",
        )
        self.assertEqual(fallback_build.carried_forward_count, 1)
        self.assertEqual(fallback_build.rebuilt_count, 2)
        fallback_items = {it["month"]: it for it in fallback_build.manifest_section["items"]}
        self.assertIsNone(fallback_items["2026-10"]["carriedForwardFromVersion"])
        self.assertEqual(fallback_items["2026-11"]["carriedForwardFromVersion"], "v1")

    def test_backward_compatibility_without_partitions(self) -> None:
        artifacts = self._sample_artifacts()
        manifest_off, _, objects_off = build_version_artifact_payloads(
            "demo-lake",
            "v-compat",
            artifacts,
            include_monthly_partitions=False,
        )
        self.assertNotIn("partitions", manifest_off)
        self.assertFalse(any(rel.startswith("partitions/") for rel, _, _, _, _ in objects_off))

        non_temporal = {"ads/static_lookup": [{"code": "K1", "label": "Static"}]}
        manifest_nt, _, objects_nt = build_version_artifact_payloads(
            "demo-lake",
            "v-non-temporal",
            non_temporal,
            include_monthly_partitions=True,
        )
        self.assertNotIn("partitions", manifest_nt)
        self.assertFalse(any(rel.startswith("partitions/") for rel, _, _, _, _ in objects_nt))

        storage = InMemoryObjectStorageAdapter()
        publisher = LakePublisher(storage)
        report = publisher.publish_rows(
            "demo-lake",
            "v-compat",
            artifacts,
            is_synthetic=True,
            source_mode="local-synthetic",
        )
        self.assertIsNone(report.partitions_manifest)


class TestDiskWriteAndDirectoryPublish(unittest.TestCase):
    def test_write_version_verify_disk_and_publish_directory_with_partitions(self) -> None:
        artifacts = {
            "dwd/active_rows": [
                {"id": "a1", "biz_date": "2026-08-01", "val": 12.5},
                {"id": "a2", "biz_date": "2026-09-15", "val": 25.0},
            ]
        }
        with tempfile.TemporaryDirectory() as tmp:
            writer = LakeWriter(Path(tmp))
            manifest_path = writer.write_version(
                "demo-disk",
                "v-disk-1",
                artifacts,
                is_synthetic=True,
                source_mode="local-synthetic",
                include_monthly_partitions=True,
            )
            vdir = manifest_path.parent
            disk_manifest = verify_disk_version_dir(vdir, "demo-disk", "v-disk-1")
            self.assertIn("partitions", disk_manifest)
            self.assertEqual(len(disk_manifest["partitions"]["items"]), 2)

            storage = InMemoryObjectStorageAdapter()
            publisher = LakePublisher(storage)
            pub_report = publisher.publish_directory("demo-disk", "v-disk-1", vdir)
            self.assertTrue(pub_report.verified)
            self.assertIsNotNone(pub_report.partitions_manifest)
            self.assertEqual(
                read_monthly_partitions(storage, "demo-disk", "v-disk-1", "dwd/active_rows"),
                artifacts["dwd/active_rows"],
            )

            first_part = vdir / disk_manifest["partitions"]["items"][0]["path"]
            first_part.write_bytes(b"TAMPERED")
            with self.assertRaises(ValueError):
                verify_disk_version_dir(vdir, "demo-disk", "v-disk-1")


class TestPartitionedLakeProperty(unittest.TestCase):
    def test_fixed_seed_random_multi_month_round_trip(self) -> None:
        month_choices = [
            "2026-01",
            "2026-02",
            "2026-03-14",
            "2026/04/21",
            None,
        ]
        for seed in range(40):
            rng = random.Random(1000 + seed)
            row_count = rng.randint(5, 35)
            rows: list[dict[str, Any]] = []
            for idx in range(row_count):
                month_token = rng.choice(month_choices)
                amount = round(rng.uniform(-500.0, 1500.0), 2)
                rows.append(
                    {
                        "row_id": f"r-{seed}-{idx}",
                        "biz_month": month_token,
                        "seq": idx,
                        "amount": amount,
                    }
                )
            if not artifact_supports_monthly_partitioning(rows):
                rows[0]["biz_month"] = "2026-01"

            storage = InMemoryObjectStorageAdapter()
            publisher = LakePublisher(storage)
            publisher.publish_rows(
                "prop-lake",
                f"v-{seed}",
                {"dwd/active_rows": rows},
                is_synthetic=True,
                source_mode="local-synthetic",
                include_monthly_partitions=True,
            )

            decoded = read_monthly_partitions(
                storage, "prop-lake", f"v-{seed}", "dwd/active_rows"
            )

            expected_multiset = sorted(
                (r["row_id"], r["biz_month"], r["seq"], r["amount"]) for r in rows
            )
            actual_multiset = sorted(
                (r["row_id"], r["biz_month"], r["seq"], r["amount"]) for r in decoded
            )
            self.assertEqual(actual_multiset, expected_multiset, msg=f"seed={seed}")

            expected_sum = round(sum(r["amount"] for r in rows), 6)
            actual_sum = round(sum(r["amount"] for r in decoded), 6)
            self.assertEqual(actual_sum, expected_sum, msg=f"seed={seed}")

    def test_unsupported_partitions_schema_version_rejected_consistently(self) -> None:
        """CR-NIT-5: read_monthly_partitions fails closed and carry-forward skips unsupported schemaVersion."""
        storage = InMemoryObjectStorageAdapter()
        publisher = LakePublisher(storage)
        rows = [{"id": "a1", "biz_month": "2026-10", "amount": 10.0}]
        publisher.publish_rows(
            "schema-ver-lake",
            "v1",
            {"dwd/active_rows": rows},
            is_synthetic=True,
            source_mode="local-synthetic",
            include_monthly_partitions=True,
        )
        mkey = "schema-ver-lake/lake/v=v1/release-manifest.json"
        manifest = json.loads(storage.get_object(mkey).decode("utf-8"))
        manifest["partitions"]["schemaVersion"] = 99
        storage.put_object(mkey, json.dumps(manifest).encode("utf-8"), if_none_match=False)

        with self.assertRaises(ObjectStorageError):
            read_monthly_partitions(storage, "schema-ver-lake", "v1", "dwd/active_rows")

        res = build_monthly_partition_payloads(
            {"dwd/active_rows": rows},
            dirty_months=set(),
            previous_version="v1",
            previous_manifest=manifest,
            previous_storage=storage,
            domain_id="schema-ver-lake",
        )
        self.assertEqual(res.carried_forward_count, 0)
        self.assertEqual(res.rebuilt_count, 1)


if __name__ == "__main__":
    unittest.main()
