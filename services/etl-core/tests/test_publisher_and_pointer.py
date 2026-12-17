from __future__ import annotations

import hashlib
import json
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any, Callable, Sequence

from local_bi_etl_core import (
    AdsResult,
    BitableSchemaSpec,
    ControlPlanePointerError,
    DwdResult,
    FileControlPlanePointerStore,
    GateOutcome,
    ImmutableVersionExistsError,
    InMemoryControlPlanePointerStore,
    InMemoryObjectStorageAdapter,
    LakeContext,
    LakePublisher,
    LakeReleaseVersionRecord,
    LakeWriter,
    ObjectStorageError,
    PipelineRunner,
    PointerNotFoundError,
    PostgresControlPlanePointerStore,
    ReportPayload,
    TaxonomyDomainPack,
    decode_parquet_table,
    swap_release_pointer,
    verify_parquet_bytes,
)
from local_bi_etl_core.lake_writer import verify_disk_version_dir


class _SamplePack:
    domain_id = "demo-lake"
    lake_artifacts = ("ads/summary_cube",)
    prewarm_slices = ("summary_cube",)

    def __init__(self, schema_path: str) -> None:
        self.bitable_schema = BitableSchemaSpec(schema_path=schema_path)

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        rows = [
            {
                "id": str(r["fields"]["id"]),
                "attribution_dept": "DEPT_ONE",
                "amount": float(r["fields"]["amount"]),
                "is_synthetic": ctx.is_synthetic,
            }
            for r in ctx.source_tables["items"]
        ]
        return DwdResult(active_rows=rows, excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        assert ctx.dwd_result is not None
        total = sum(r["amount"] for r in ctx.dwd_result.active_rows)
        return AdsResult(
            artifacts={
                "ads/summary_cube": [
                    {
                        "dept": "DEPT_ONE",
                        "total_amount": total,
                        "row_count": len(ctx.dwd_result.active_rows),
                        "is_synthetic": ctx.is_synthetic,
                    }
                ]
            }
        )

    def run_gate5_reconciliation(self, ctx: LakeContext) -> GateOutcome:
        return GateOutcome(gate_name="gate5_reconcile", passed=True, detail="diff=0.00")

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> list[ReportPayload]:
        return [ReportPayload(target_key="DEPT_ONE", title=f"Daily {report_date}", summary={"ok": True})]


class MockPgSqlExecutor:
    """Transactional in-memory PostgreSQL mock supporting FOR UPDATE, ON CONFLICT DO NOTHING, and history logging."""

    def __init__(self) -> None:
        self.versions: dict[tuple[str, str], dict[str, Any]] = {}
        self.pointers: dict[str, dict[str, Any]] = {}
        self.history: list[dict[str, Any]] = []
        self.queries: list[str] = []
        self._next_history_id = 1
        self.tx_count = 0

    def with_transaction(self, fn: Callable[[MockPgSqlExecutor], Any]) -> Any:
        self.tx_count += 1
        snap_versions = {k: dict(v) for k, v in self.versions.items()}
        snap_pointers = {k: dict(v) for k, v in self.pointers.items()}
        snap_history = [dict(h) for h in self.history]
        snap_hid = self._next_history_id
        try:
            return fn(self)
        except Exception:
            self.versions = snap_versions
            self.pointers = snap_pointers
            self.history = snap_history
            self._next_history_id = snap_hid
            raise

    def query(self, sql: str, params: Sequence[Any] = ()) -> list[dict[str, Any]]:
        norm = " ".join(sql.split())
        self.queries.append(norm)

        if norm.startswith("INSERT INTO control.lake_release_version"):
            domain_id, data_version = str(params[0]), str(params[1])
            key = (domain_id, data_version)
            if key in self.versions:
                return []
            self.versions[key] = {
                "domain_id": domain_id,
                "data_version": data_version,
                "manifest_path": params[2],
                "manifest_sha256": params[3],
                "artifact_count": int(params[4]),
                "total_byte_size": int(params[5]),
                "storage_backend": params[6],
                "storage_bucket": params[7],
                "storage_prefix": params[8],
                "is_synthetic": bool(params[9]),
                "source_mode": params[10],
                "manifest_json": json.loads(params[11]),
                "published_by": params[12],
                "published_at": params[13],
                "verified_at": params[14],
            }
            return [{"domain_id": domain_id}]

        if "FROM control.lake_release_version WHERE domain_id = %s AND data_version = %s" in norm:
            rec = self.versions.get((str(params[0]), str(params[1])))
            return [dict(rec)] if rec else []

        if "FROM control.lake_release_version WHERE domain_id = %s ORDER BY" in norm:
            dom, limit = str(params[0]), int(params[1])
            rows = [dict(v) for (d, _), v in self.versions.items() if d == dom]
            rows.sort(key=lambda r: (r["published_at"], r["data_version"]), reverse=True)
            return rows[:limit]

        if "FROM control.data_release_pointer WHERE domain_id = %s" in norm:
            ptr = self.pointers.get(str(params[0]))
            return [dict(ptr)] if ptr else []

        if norm.startswith("INSERT INTO control.data_release_pointer ("):
            domain_id = str(params[0])
            row = {
                "domain_id": domain_id,
                "active_version": params[1],
                "previous_version": params[2],
                "manifest_path": params[3],
                "manifest_sha256": params[4],
                "storage_backend": params[5],
                "storage_bucket": params[6],
                "storage_prefix": params[7],
                "is_synthetic": bool(params[8]),
                "source_mode": params[9],
                "pointer_revision": int(params[10]),
                "batch_id": params[11],
                "switched_by": params[12],
                "switched_at": params[13],
            }
            self.pointers[domain_id] = row
            return [dict(row)]

        if norm.startswith("UPDATE control.data_release_pointer SET"):
            domain_id = str(params[13])
            row = {
                "domain_id": domain_id,
                "active_version": params[0],
                "previous_version": params[1],
                "manifest_path": params[2],
                "manifest_sha256": params[3],
                "storage_backend": params[4],
                "storage_bucket": params[5],
                "storage_prefix": params[6],
                "is_synthetic": bool(params[7]),
                "source_mode": params[8],
                "pointer_revision": int(params[9]),
                "batch_id": params[10],
                "switched_by": params[11],
                "switched_at": params[12],
            }
            self.pointers[domain_id] = row
            return [dict(row)]

        if norm.startswith("INSERT INTO control.data_release_pointer_history"):
            hid = self._next_history_id
            self._next_history_id += 1
            hrow = {
                "history_id": hid,
                "domain_id": params[0],
                "action": params[1],
                "from_version": params[2],
                "to_version": params[3],
                "manifest_path": params[4],
                "manifest_sha256": params[5],
                "pointer_revision": int(params[6]),
                "switched_by": params[7],
                "reason": params[8],
                "switched_at": params[9],
            }
            self.history.append(hrow)
            return [{"history_id": hid, "switched_at": params[9]}]

        if "FROM control.data_release_pointer_history WHERE domain_id = %s" in norm:
            dom, limit = str(params[0]), int(params[1])
            rows = [dict(h) for h in self.history if h["domain_id"] == dom]
            rows.sort(key=lambda r: r["history_id"], reverse=True)
            return rows[:limit]

        raise AssertionError(f"Unexpected SQL in MockPgSqlExecutor: {norm}")


class PublisherAndPointerTests(unittest.TestCase):
    def test_lake_writer_dual_format_and_overwrite_rejection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            writer = LakeWriter(lake_root)
            artifacts = {"ads/summary_cube": [{"id": "A1", "val": 12.5}]}
            mpath = writer.write_version(
                "demo-lake",
                "v1",
                artifacts,
                is_synthetic=True,
                source_mode="local-synthetic",
            )
            manifest = json.loads(mpath.read_text(encoding="utf-8"))
            self.assertEqual(len(manifest["artifacts"]), 1)
            entry = manifest["artifacts"][0]
            self.assertEqual(entry["format"], "parquet")
            self.assertEqual(entry["path"], "ads/summary_cube.parquet")
            self.assertEqual(entry["alternates"]["json"]["path"], "ads/summary_cube.json")

            pq_bytes = (writer.version_dir("demo-lake", "v1") / "ads/summary_cube.parquet").read_bytes()
            verify_parquet_bytes(pq_bytes, expected_rows=1)
            self.assertEqual(decode_parquet_table(pq_bytes), [{"id": "A1", "val": 12.5}])

            with self.assertRaises(ImmutableVersionExistsError):
                writer.write_version(
                    "demo-lake",
                    "v1",
                    {"ads/summary_cube": [{"id": "MUTATED", "val": 99.0}]},
                )
            self.assertEqual(
                (writer.version_dir("demo-lake", "v1") / "ads/summary_cube.parquet").read_bytes(),
                pq_bytes,
            )

    def test_partial_upload_failure_leaves_manifest_and_pointer_untouched(self) -> None:
        ptr_store = InMemoryControlPlanePointerStore()
        seed_storage = InMemoryObjectStorageAdapter()
        seed_pub = LakePublisher(seed_storage, ptr_store)
        seed_pub.publish_rows(
            "demo-lake",
            "v1",
            {"ads/cube": [{"id": "1"}]},
            is_synthetic=True,
            source_mode="local-synthetic",
        )
        baseline_ptr = ptr_store.get_release_pointer("demo-lake")
        assert baseline_ptr is not None

        def _fail_on_third_put(key: str, call_idx: int) -> Exception | None:
            del key
            return RuntimeError("simulated network drop") if call_idx == 2 else None

        faulty_storage = InMemoryObjectStorageAdapter(fail_on_put=_fail_on_third_put)
        pub = LakePublisher(faulty_storage, ptr_store)

        with self.assertRaises(RuntimeError):
            pub.publish_rows(
                "demo-lake",
                "v2",
                {"ads/cube": [{"id": "2"}], "dwd/rows": [{"id": "2"}]},
                is_synthetic=False,
                source_mode="feishu-bitable",
            )

        self.assertIsNone(faulty_storage.head_object("demo-lake/lake/v=v2/release-manifest.json"))
        self.assertIsNone(ptr_store.get_version("demo-lake", "v2"))
        self.assertEqual(ptr_store.get_release_pointer("demo-lake"), baseline_ptr)

    def test_corruption_rejection_before_promote_and_rollback(self) -> None:
        storage = InMemoryObjectStorageAdapter()
        ptr_store = InMemoryControlPlanePointerStore()
        pub = LakePublisher(storage, ptr_store)

        pub.publish_rows(
            "demo-lake",
            "v1",
            {"ads/cube": [{"id": "1", "amt": 10.0}]},
            is_synthetic=True,
            source_mode="local-synthetic",
        )
        pub.publish_rows(
            "demo-lake",
            "v2",
            {"ads/cube": [{"id": "2", "amt": 20.0}]},
            is_synthetic=True,
            source_mode="local-synthetic",
            promote=False,
        )

        storage.put_object("demo-lake/lake/v=v2/ads/cube.parquet", b"CORRUPT_DATA", if_none_match=False)
        with self.assertRaises(Exception):
            pub.promote_version("demo-lake", "v2")
        ptr = ptr_store.get_release_pointer("demo-lake")
        assert ptr is not None
        self.assertEqual(ptr.active_version, "v1")

        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            writer = LakeWriter(lake_root)
            writer.write_version("demo-lake", "v1", {"ads/cube": [{"x": 1}]})
            swap_release_pointer(lake_root, "demo-lake", "v1")
            writer.write_version("demo-lake", "v2", {"ads/cube": [{"x": 2}]})
            (writer.version_dir("demo-lake", "v2") / "ads/cube.parquet").write_bytes(b"NOTPARQUET")
            with self.assertRaises(Exception):
                swap_release_pointer(lake_root, "demo-lake", "v2")
            self.assertEqual(writer.inspect_status("demo-lake").active_version, "v1")

    def test_atomic_promote_fast_rollback_and_immutable_objects_preserved(self) -> None:
        storage = InMemoryObjectStorageAdapter()
        ptr_store = InMemoryControlPlanePointerStore()
        pub = LakePublisher(storage, ptr_store)

        r1 = pub.publish_rows(
            "demo-lake",
            "v1",
            {"ads/cube": [{"n": 1}]},
            is_synthetic=True,
            source_mode="local-synthetic",
        )
        r2 = pub.publish_rows(
            "demo-lake",
            "v2",
            {"ads/cube": [{"n": 2}]},
            is_synthetic=False,
            source_mode="feishu-bitable",
        )
        assert r1.pointer is not None
        assert r2.pointer is not None
        self.assertEqual(r1.pointer["activeVersion"], "v1")
        self.assertEqual(r2.pointer["activeVersion"], "v2")
        self.assertEqual(r2.pointer["previousVersion"], "v1")

        with self.assertRaises(ImmutableVersionExistsError):
            pub.publish_rows(
                "demo-lake",
                "v1",
                {"ads/cube": [{"n": 999}]},
                is_synthetic=True,
                source_mode="local-synthetic",
            )

        v1_bytes_before = storage.get_object("demo-lake/lake/v=v1/ads/cube.parquet")
        v2_bytes_before = storage.get_object("demo-lake/lake/v=v2/ads/cube.parquet")

        t0 = time.monotonic()
        rolled = pub.rollback_version("demo-lake", switched_by="ops-admin", reason="revert bad release")
        elapsed = time.monotonic() - t0
        self.assertLessEqual(elapsed, 1.0)
        self.assertEqual(rolled["activeVersion"], "v1")
        self.assertEqual(rolled["previousVersion"], "v2")
        self.assertEqual(rolled["pointerRevision"], 3)

        self.assertEqual(storage.get_object("demo-lake/lake/v=v1/ads/cube.parquet"), v1_bytes_before)
        self.assertEqual(storage.get_object("demo-lake/lake/v=v2/ads/cube.parquet"), v2_bytes_before)

        history = ptr_store.list_pointer_history("demo-lake")
        self.assertEqual([h.action for h in history], ["ROLLBACK", "PROMOTE", "BOOTSTRAP"])

    def test_dry_run_zero_write_and_synthetic_isolation(self) -> None:
        storage = InMemoryObjectStorageAdapter()
        ptr_store = InMemoryControlPlanePointerStore()
        pub = LakePublisher(storage, ptr_store)

        dry = pub.publish_rows(
            "demo-lake",
            "v-dry",
            {"ads/cube": [{"a": 1}]},
            is_synthetic=True,
            source_mode="local-synthetic",
            dry_run=True,
        )
        self.assertTrue(dry.dry_run)
        self.assertFalse(dry.promoted)
        self.assertEqual(storage.put_call_count, 0)
        self.assertEqual(storage.list_objects(), [])
        self.assertIsNone(ptr_store.get_release_pointer("demo-lake"))
        self.assertIsNone(ptr_store.get_version("demo-lake", "v-dry"))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = root / "schema.json"
            src_dir = root / "src"
            lake_root = root / "lake"
            src_dir.mkdir(parents=True)
            schema_file.write_text(
                json.dumps({"bases": [{"base_slug": "b1", "tables": [{"table_slug": "items"}]}]}),
                encoding="utf-8",
            )
            (src_dir / "items.json").write_text(
                json.dumps({"table_slug": "items", "records": [{"fields": {"id": "I1", "amount": 55}}]}),
                encoding="utf-8",
            )

            runner = PipelineRunner(_SamplePack(str(schema_file)))
            dry_rep = runner.run_local(source_dir=src_dir, lake_root=lake_root, data_version="v-run", dry_run=True)
            self.assertTrue(dry_rep.gates_passed)
            self.assertFalse(lake_root.exists())

            real_rep = runner.run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v-live-like",
                dry_run=False,
                is_synthetic=False,
                parquet_compression="gzip",
            )
            self.assertTrue(real_rep.gates_passed)
            self.assertFalse(real_rep.is_synthetic)
            assert real_rep.pointer is not None
            self.assertIs(real_rep.pointer["isSynthetic"], False)

            file_store = FileControlPlanePointerStore(lake_root)
            ver_rec = file_store.get_version("demo-lake", "v-live-like")
            assert ver_rec is not None
            self.assertFalse(ver_rec.is_synthetic)

            remote = InMemoryObjectStorageAdapter()
            remote_ptr = InMemoryControlPlanePointerStore()
            remote_pub = LakePublisher(remote, remote_ptr)
            vdir = LakeWriter(lake_root).version_dir("demo-lake", "v-live-like")

            dry_dir = remote_pub.publish_directory("demo-lake", "v-live-like", vdir, dry_run=True)
            self.assertTrue(dry_dir.dry_run)
            self.assertEqual(remote.put_call_count, 0)

            applied_dir = remote_pub.publish_directory("demo-lake", "v-live-like", vdir, dry_run=False)
            self.assertTrue(applied_dir.verified)
            self.assertTrue(applied_dir.promoted)
            assert applied_dir.pointer is not None
            self.assertIs(applied_dir.pointer["isSynthetic"], False)

    def test_postgres_pointer_store_transactions_for_update_cas_and_rollback(self) -> None:
        exec_mock = MockPgSqlExecutor()
        pg_store = PostgresControlPlanePointerStore(exec_mock)
        storage = InMemoryObjectStorageAdapter()
        pub = LakePublisher(storage, pg_store)

        pub.publish_rows(
            "demo-lake",
            "v1",
            {"ads/cube": [{"id": "1"}]},
            is_synthetic=True,
            source_mode="local-synthetic",
            switched_by="etl-job-1",
            batch_id="batch-1",
        )
        pub.publish_rows(
            "demo-lake",
            "v2",
            {"ads/cube": [{"id": "2"}]},
            is_synthetic=False,
            source_mode="feishu-bitable",
            switched_by="etl-job-2",
            batch_id="batch-2",
        )

        self.assertTrue(any("FOR UPDATE" in q for q in exec_mock.queries))
        self.assertGreaterEqual(exec_mock.tx_count, 4)

        ptr = pg_store.get_release_pointer("demo-lake")
        assert ptr is not None
        self.assertEqual(ptr.active_version, "v2")
        self.assertEqual(ptr.previous_version, "v1")
        self.assertEqual(ptr.pointer_revision, 2)
        self.assertFalse(ptr.is_synthetic)

        v1_rec = pg_store.get_version("demo-lake", "v1")
        assert v1_rec is not None
        with self.assertRaises(ImmutableVersionExistsError):
            pg_store.register_version(v1_rec)

        with self.assertRaises(ControlPlanePointerError):
            pg_store.rollback_pointer("demo-lake", expected_revision=999)

        with self.assertRaises(PointerNotFoundError):
            pg_store.rollback_pointer("demo-lake", target_version="v-missing")

        rolled = pg_store.rollback_pointer("demo-lake", switched_by="admin-1", reason="incident-1")
        self.assertEqual(rolled.active_version, "v1")
        self.assertEqual(rolled.previous_version, "v2")
        self.assertEqual(rolled.pointer_revision, 3)

        hist = pg_store.list_pointer_history("demo-lake")
        self.assertEqual([h.action for h in hist], ["ROLLBACK", "PROMOTE", "BOOTSTRAP"])
        self.assertEqual(hist[0].reason, "incident-1")

        self.assertEqual(len(pg_store.list_versions("demo-lake")), 2)
        self.assertEqual(pg_store.list_versions("demo-lake", limit=0), [])

    def test_dataset_taxonomy_immutable_publish_and_tamper_fail_closed(self) -> None:
        class _TaxPack(_SamplePack):
            def build_dataset_taxonomy(self, ctx: LakeContext) -> dict[str, Any]:
                return {
                    "departments": [
                        {"key": "dept_one", "code": "DEPT_ONE", "labelZh": "部门一", "labelEn": "Dept One", "kind": "unit", "recordCount": len(ctx.source_tables["items"])}
                    ],
                    "enums": {
                        "status": [{"key": "ok", "code": "OK", "labelZh": "正常", "labelEn": "OK", "count": 1}]
                    },
                    "accounts": [
                        {"key": "rev", "code": "REV_01", "labelZh": "主营收入", "labelEn": "Revenue", "group": "inflow", "count": 1}
                    ],
                    "temporal": {
                        "availableMonths": ["2026-12"],
                        "availableDates": ["2026-12-10"],
                        "earliestMonth": "2026-12",
                        "latestMonth": "2026-12",
                        "earliestBizDate": "2026-12-10",
                        "latestBizDate": "2026-12-10",
                    },
                    "metadata": {"taxonomySchemaVersion": "1.0.0"},
                }

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_file = root / "schema.json"
            src_dir = root / "src"
            lake_root = root / "lake"
            src_dir.mkdir(parents=True)
            schema_file.write_text(
                json.dumps({"bases": [{"base_slug": "b1", "tables": [{"table_slug": "items"}]}]}),
                encoding="utf-8",
            )
            (src_dir / "items.json").write_text(
                json.dumps({"table_slug": "items", "records": [{"fields": {"id": "I1", "amount": 42.5}}]}),
                encoding="utf-8",
            )

            pack = _TaxPack(str(schema_file))
            self.assertIsInstance(pack, TaxonomyDomainPack)

            storage = InMemoryObjectStorageAdapter(bucket="tax-bkt")
            ptr_store = InMemoryControlPlanePointerStore()
            report = PipelineRunner(pack).run_local(
                source_dir=src_dir,
                lake_root=lake_root,
                data_version="v-tax-1",
                storage=storage,
                pointer_store=ptr_store,
                dry_run=False,
            )
            self.assertTrue(report.gates_passed)
            self.assertIsNotNone(report.taxonomy_manifest)
            assert report.taxonomy_manifest is not None
            self.assertEqual(report.taxonomy_manifest["path"], "dataset-taxonomy.json")

            tax_raw = storage.get_object("demo-lake/lake/v=v-tax-1/dataset-taxonomy.json")
            self.assertEqual(hashlib.sha256(tax_raw).hexdigest(), report.taxonomy_manifest["sha256"])
            tax_obj = json.loads(tax_raw.decode("utf-8"))
            self.assertEqual(tax_obj["schemaVersion"], 1)
            self.assertEqual(tax_obj["domainId"], "demo-lake")
            self.assertEqual(tax_obj["dataVersion"], "v-tax-1")
            self.assertEqual(len(tax_obj["slices"]), 2)
            self.assertEqual(tax_obj["departments"][0]["code"], "DEPT_ONE")
            self.assertEqual(tax_obj["accounts"][0]["code"], "REV_01")

            storage.put_object(
                "demo-lake/lake/v=v-tax-1/dataset-taxonomy.json",
                b'{"tampered": true}\n',
                if_none_match=False,
            )
            pub = LakePublisher(storage, ptr_store)
            with self.assertRaises(ObjectStorageError):
                pub.verify_published_version("demo-lake", "v-tax-1")

            writer = LakeWriter(lake_root)
            writer.write_version(
                "demo-lake",
                "v-disk-tax",
                {"ads/cube": [{"id": "X1", "val": 10.0}]},
                is_synthetic=True,
                source_mode="local-synthetic",
                dataset_taxonomy={
                    "departments": [{"key": "d1", "code": "D1", "labelZh": "D1", "labelEn": "D1", "kind": "unit"}],
                    "enums": {},
                    "temporal": {"availableMonths": [], "availableDates": [], "earliestMonth": None, "latestMonth": None, "earliestBizDate": None, "latestBizDate": None},
                },
            )
            vdir = writer.version_dir("demo-lake", "v-disk-tax")
            disk_manifest = verify_disk_version_dir(vdir, "demo-lake", "v-disk-tax")
            self.assertIn("taxonomyManifest", disk_manifest)

            remote_store = InMemoryObjectStorageAdapter()
            remote_pub = LakePublisher(remote_store, InMemoryControlPlanePointerStore())
            dir_report = remote_pub.publish_directory("demo-lake", "v-disk-tax", vdir)
            self.assertIsNotNone(dir_report.taxonomy_manifest)
            self.assertIsNotNone(remote_store.head_object("demo-lake/lake/v=v-disk-tax/dataset-taxonomy.json"))

            (vdir / "dataset-taxonomy.json").write_text('{"corrupted": 1}\n', encoding="utf-8")
            with self.assertRaises(ValueError):
                verify_disk_version_dir(vdir, "demo-lake", "v-disk-tax")


if __name__ == "__main__":
    unittest.main()
