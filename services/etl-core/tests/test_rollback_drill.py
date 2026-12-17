from __future__ import annotations

import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path

from local_bi_etl_core import (
    FileControlPlanePointerStore,
    FileWarmupLedgerStore,
    LakePublisher,
    LocalFilesystemObjectStorageAdapter,
    ObjectStorageError,
    PointerNotFoundError,
    RollbackDrillReceipt,
    RollbackDrillStore,
    run_rollback_drill,
)


def _snapshot_tree(root: Path) -> dict[str, str]:
    if not root.exists():
        return {}
    snap: dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        if p.is_file():
            rel = p.relative_to(root).as_posix()
            snap[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return snap


def _publish_sample_version(
    publisher: LakePublisher,
    domain_id: str,
    version: str,
    amount: float,
) -> None:
    publisher.publish_rows(
        domain_id,
        version,
        {
            "ads/summary_cube": [
                {"dept": "DEPT_A", "amount": amount, "is_synthetic": True},
            ],
            "dwd/ledger": [
                {"id": f"row-{version}-1", "amount": amount, "is_synthetic": True},
            ],
        },
        is_synthetic=True,
        source_mode="local-synthetic",
        switched_by="SYSTEM",
    )


class RollbackDrillEngineTests(unittest.TestCase):
    def test_live_rollback_drill_within_sla_and_preserves_immutable_snapshots(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            storage = LocalFilesystemObjectStorageAdapter(lake_root)
            cp_store = FileControlPlanePointerStore(lake_root)
            publisher = LakePublisher(storage, cp_store)

            _publish_sample_version(publisher, "demo-lake", "v1", 100.0)
            _publish_sample_version(publisher, "demo-lake", "v2", 200.0)

            v1_before = _snapshot_tree(lake_root / "demo-lake" / "lake" / "v=v1")
            v2_before = _snapshot_tree(lake_root / "demo-lake" / "lake" / "v=v2")
            self.assertGreater(len(v1_before), 0)
            self.assertGreater(len(v2_before), 0)

            receipt = run_rollback_drill(
                storage,
                "demo-lake",
                pointer_store=cp_store,
                lake_root=lake_root,
                dry_run=False,
                switched_by="ops-admin",
                reason="drill-live-check",
            )

            self.assertTrue(receipt.ok)
            self.assertFalse(receipt.dry_run)
            self.assertTrue(receipt.mutated)
            self.assertEqual(receipt.domain_id, "demo-lake")
            self.assertEqual(receipt.from_version, "v2")
            self.assertEqual(receipt.to_version, "v1")
            self.assertEqual(receipt.active_version_after, "v1")
            self.assertEqual(receipt.previous_version_after, "v2")
            self.assertEqual(receipt.pointer_revision_after, 3)
            self.assertLessEqual(receipt.elapsed_ms, 1000.0)
            self.assertEqual(receipt.sla_ms, 1000.0)
            self.assertTrue(receipt.within_sla)
            self.assertTrue(receipt.immutable_artifacts_intact)
            self.assertEqual(receipt.actor_scope, "admin")
            self.assertIsNotNone(receipt.from_manifest_sha256)
            self.assertIsNotNone(receipt.to_manifest_sha256)
            self.assertEqual(receipt.verified_artifacts, 2)

            camel = receipt.to_dict()
            expected_keys = {
                "drillId",
                "domainId",
                "ok",
                "dryRun",
                "mutated",
                "fromVersion",
                "toVersion",
                "activeVersionAfter",
                "previousVersionAfter",
                "pointerRevisionAfter",
                "elapsedMs",
                "slaMs",
                "withinSla",
                "immutableArtifactsIntact",
                "fromManifestSha256",
                "toManifestSha256",
                "verifiedArtifacts",
                "reason",
                "executedAt",
                "actorScope",
            }
            self.assertEqual(set(camel.keys()), expected_keys)
            self.assertEqual(RollbackDrillReceipt.from_dict(camel), receipt)

            self.assertEqual(_snapshot_tree(lake_root / "demo-lake" / "lake" / "v=v1"), v1_before)
            self.assertEqual(_snapshot_tree(lake_root / "demo-lake" / "lake" / "v=v2"), v2_before)

            store = RollbackDrillStore(lake_root)
            drills_file = store.drills_path("demo-lake")
            self.assertTrue(drills_file.is_file())
            envelope = json.loads(drills_file.read_text(encoding="utf-8"))
            self.assertEqual(envelope["schemaVersion"], 1)
            self.assertEqual(envelope["domainId"], "demo-lake")
            self.assertEqual(len(envelope["drills"]), 1)
            self.assertEqual(store.latest_drill("demo-lake"), receipt)

    def test_dry_run_performs_zero_writes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            storage = LocalFilesystemObjectStorageAdapter(lake_root)
            cp_store = FileControlPlanePointerStore(lake_root)
            publisher = LakePublisher(storage, cp_store)

            _publish_sample_version(publisher, "demo-lake", "v1", 10.0)
            _publish_sample_version(publisher, "demo-lake", "v2", 20.0)

            disk_before = _snapshot_tree(lake_root)

            receipt = run_rollback_drill(
                storage,
                "demo-lake",
                pointer_store=cp_store,
                lake_root=lake_root,
                dry_run=True,
                switched_by="SYSTEM",
                reason="dry-check",
            )

            self.assertTrue(receipt.ok)
            self.assertTrue(receipt.dry_run)
            self.assertFalse(receipt.mutated)
            self.assertEqual(receipt.from_version, "v2")
            self.assertEqual(receipt.to_version, "v1")
            self.assertEqual(receipt.active_version_after, "v2")
            self.assertEqual(receipt.previous_version_after, "v1")
            self.assertEqual(receipt.pointer_revision_after, 2)
            self.assertTrue(receipt.within_sla)
            self.assertTrue(receipt.immutable_artifacts_intact)
            self.assertEqual(receipt.actor_scope, "system")

            self.assertEqual(_snapshot_tree(lake_root), disk_before)
            self.assertFalse((lake_root / "_control" / "rollback-drills" / "demo-lake.json").exists())

    def test_missing_previous_version_and_same_target_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            storage = LocalFilesystemObjectStorageAdapter(lake_root)
            cp_store = FileControlPlanePointerStore(lake_root)
            publisher = LakePublisher(storage, cp_store)

            with self.assertRaises(PointerNotFoundError):
                run_rollback_drill(storage, "demo-lake", pointer_store=cp_store, lake_root=lake_root)

            _publish_sample_version(publisher, "demo-lake", "v1", 10.0)
            with self.assertRaises(PointerNotFoundError):
                run_rollback_drill(storage, "demo-lake", pointer_store=cp_store, lake_root=lake_root)

            with self.assertRaises(ValueError):
                run_rollback_drill(
                    storage,
                    "demo-lake",
                    "v1",
                    pointer_store=cp_store,
                    lake_root=lake_root,
                )

            _publish_sample_version(publisher, "demo-lake", "v2", 20.0)
            for bad_sla in (5.0, 70000.0, float("nan"), True):
                with self.assertRaises(ValueError):
                    run_rollback_drill(
                        storage,
                        "demo-lake",
                        pointer_store=cp_store,
                        lake_root=lake_root,
                        sla_ms=bad_sla,  # type: ignore[arg-type]
                    )

    def test_corrupt_target_manifest_fails_closed_without_mutating_pointer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            storage = LocalFilesystemObjectStorageAdapter(lake_root)
            cp_store = FileControlPlanePointerStore(lake_root)
            publisher = LakePublisher(storage, cp_store)

            _publish_sample_version(publisher, "demo-lake", "v1", 10.0)
            _publish_sample_version(publisher, "demo-lake", "v2", 20.0)

            manifest_path = lake_root / "demo-lake" / "lake" / "v=v1" / "release-manifest.json"
            manifest_path.write_text("{corrupt-json", encoding="utf-8")

            with self.assertRaises(ObjectStorageError):
                run_rollback_drill(
                    storage,
                    "demo-lake",
                    pointer_store=cp_store,
                    lake_root=lake_root,
                    dry_run=False,
                )

            ptr = cp_store.get_release_pointer("demo-lake")
            assert ptr is not None
            self.assertEqual(ptr.active_version, "v2")
            self.assertEqual(ptr.pointer_revision, 2)

    def test_drill_store_rejects_symlinks_and_reads_mixed_case_entries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            store = RollbackDrillStore(lake_root)

            snake_entry = {
                "drill_id": "drill-snake-1",
                "domain_id": "demo-lake",
                "ok": True,
                "dry_run": False,
                "mutated": True,
                "from_version": "v2",
                "to_version": "v1",
                "active_version_after": "v1",
                "previous_version_after": "v2",
                "pointer_revision_after": 3,
                "elapsed_ms": 12.5,
                "sla_ms": 1000.0,
                "within_sla": True,
                "immutable_artifacts_intact": True,
                "from_manifest_sha256": "aaa",
                "to_manifest_sha256": "bbb",
                "verified_artifacts": 2,
                "reason": "legacy-snake",
                "executed_at": "2026-12-10T19:00:00+08:00",
                "actor_scope": "system",
            }
            newer_camel = RollbackDrillReceipt.from_dict({
                **snake_entry,
                "drillId": "drill-camel-2",
                "executedAt": "2026-12-10T19:05:00+08:00",
                "actorScope": "admin",
            })

            drills_file = store.drills_path("demo-lake")
            drills_file.parent.mkdir(parents=True, exist_ok=True)
            drills_file.write_text(
                json.dumps({"schemaVersion": 1, "domainId": "demo-lake", "drills": [snake_entry]}),
                encoding="utf-8",
            )
            store.append_drill(newer_camel)
            loaded = store.list_drills("demo-lake", limit=10)
            self.assertEqual([d.drill_id for d in loaded], ["drill-camel-2", "drill-snake-1"])

            outside = Path(tmp) / "outside.json"
            outside.write_text("{}", encoding="utf-8")
            sym_file = store.drills_path("sym-domain")
            os.symlink(outside, sym_file)
            with self.assertRaises(ValueError):
                store.list_drills("sym-domain")

            self.assertIsNone(FileWarmupLedgerStore(lake_root).get_receipt("demo-lake", "v1"))

    def test_reason_redacts_secrets_webhooks_userinfo_emails_and_caps_length(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            storage = LocalFilesystemObjectStorageAdapter(lake_root)
            cp_store = FileControlPlanePointerStore(lake_root)
            publisher = LakePublisher(storage, cp_store)

            _publish_sample_version(publisher, "demo-lake", "v1", 10.0)
            _publish_sample_version(publisher, "demo-lake", "v2", 20.0)

            raw_reason = (
                "incident by ops.user@example.com "
                "AUTH_SESSION_SECRET=super-secret-123 "
                "FEISHU_APP_SECRET=app-secret-456 "
                '{"token": "tok-json-789"} '
                "https://hooks.example.com/services/webhook/secret-hook-1?sig=abc "
                "postgres://dbuser:dbpass99@db.internal:5432/lake "
                "Bearer bearer-tok-999 "
                + ("x" * 600)
            )
            receipt = run_rollback_drill(
                storage,
                "demo-lake",
                pointer_store=cp_store,
                lake_root=lake_root,
                dry_run=True,
                switched_by="OPS_CLI",
                reason=raw_reason,
            )

            self.assertEqual(receipt.actor_scope, "admin")
            self.assertEqual(receipt.verified_artifacts, 2)
            self.assertLessEqual(len(receipt.reason), 512)
            for leaked in (
                "ops.user@example.com",
                "super-secret-123",
                "app-secret-456",
                "tok-json-789",
                "secret-hook-1",
                "dbuser:dbpass99",
                "bearer-tok-999",
            ):
                self.assertNotIn(leaked, receipt.reason)
            self.assertIn("[REDACTED_EMAIL]", receipt.reason)
            self.assertIn("[REDACTED_WEBHOOK]", receipt.reason)
            self.assertIn("postgres://[REDACTED_CREDENTIALS]@db.internal:5432/lake", receipt.reason)

    def test_corrupt_drill_store_recovers_on_live_drill_and_rejects_oversized_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            storage = LocalFilesystemObjectStorageAdapter(lake_root)
            cp_store = FileControlPlanePointerStore(lake_root)
            publisher = LakePublisher(storage, cp_store)

            _publish_sample_version(publisher, "demo-lake", "v1", 10.0)
            _publish_sample_version(publisher, "demo-lake", "v2", 20.0)

            store = RollbackDrillStore(lake_root)
            drills_file = store.drills_path("demo-lake")
            drills_file.parent.mkdir(parents=True, exist_ok=True)
            drills_file.write_text("{corrupted historical drill log", encoding="utf-8")

            receipt = run_rollback_drill(
                storage,
                "demo-lake",
                pointer_store=cp_store,
                lake_root=lake_root,
                dry_run=False,
                switched_by="OPS_CLI",
                reason="recover-after-corrupt-log",
            )
            self.assertTrue(receipt.ok)
            self.assertEqual(receipt.active_version_after, "v1")
            self.assertEqual(receipt.actor_scope, "admin")
            self.assertEqual(store.list_drills("demo-lake"), [receipt])

            oversized_file = store.drills_path("oversized-domain")
            oversized_file.write_bytes(b"{" + b" " * (5 * 1024 * 1024 + 16))
            with self.assertRaises(ValueError):
                store.list_drills("oversized-domain")


if __name__ == "__main__":
    unittest.main()
