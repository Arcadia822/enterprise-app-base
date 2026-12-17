from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any

from local_bi_etl_core import (
    ControlPlanePointerError,
    FileControlPlanePointerStore,
    PipelineRunner,
    PostgresControlPlanePointerStore,
    PsycopgSqlExecutor,
    build_control_plane_pointer_store_from_env,
    redact_postgres_url,
    verify_postgres_pointer_store_readiness,
)
from pipeline import cli as pipeline_cli


class _FakeDbCursor:
    def __init__(self, conn: _FakeDbConnection) -> None:
        self._conn = conn
        self.description: list[tuple[str]] | None = None
        self._rows: list[tuple[Any, ...]] = []

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        norm = " ".join(sql.split())
        self._conn.queries.append((norm, params))
        if norm == "SELECT 1 AS ok":
            self.description = [("ok",)]
            self._rows = [(1,)]
            return
        if norm == "SELECT to_regclass(%s) AS rel":
            tbl = str(params[0])
            self.description = [("rel",)]
            self._rows = [(tbl if tbl in self._conn.tables else None,)]
            return
        if norm.startswith("SELECT domain_id, active_version"):
            self.description = [("domain_id",)]
            self._rows = []
            return
        self.description = None
        self._rows = []

    def fetchall(self) -> list[tuple[Any, ...]]:
        return list(self._rows)

    def close(self) -> None:
        pass


class _FakeDbConnection:
    def __init__(self, tables: set[str] | None = None) -> None:
        self.tables = (
            set(tables)
            if tables is not None
            else {
                "control.data_release_pointer",
                "control.lake_release_version",
                "control.data_release_pointer_history",
                "control.etl_batch_audit",
            }
        )
        self.queries: list[tuple[str, tuple[Any, ...]]] = []
        self.commits = 0
        self.rollbacks = 0
        self.closed = False
        self.autocommit = False
        self.fail_next_commit = False
        self.fail_next_rollback = False

    def cursor(self) -> _FakeDbCursor:
        return _FakeDbCursor(self)

    def commit(self) -> None:
        if self.fail_next_commit:
            self.fail_next_commit = False
            raise RuntimeError("commit-serialization-failure")
        self.commits += 1

    def rollback(self) -> None:
        if self.fail_next_rollback:
            self.fail_next_rollback = False
            raise RuntimeError("rollback-broken-pipe")
        self.rollbacks += 1

    def close(self) -> None:
        self.closed = True


class TestCbi113PgWiringAndOrgReconcile(unittest.TestCase):
    def test_redact_postgres_url_masks_credentials(self) -> None:
        raw = "postgresql://app_control_rw:very-secret-pw@pg.internal:5432/bi_control?sslmode=require"
        redacted = redact_postgres_url(raw)
        self.assertNotIn("very-secret-pw", redacted)
        self.assertNotIn("app_control_rw", redacted)
        self.assertIn("pg.internal:5432/bi_control", redacted)

    def test_build_control_plane_pointer_store_from_env_postgres_file_memory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"

            # Zero-config memory & file preserve local FileControlPlanePointerStore
            self.assertIsInstance(
                build_control_plane_pointer_store_from_env({}, lake_root=lake_root),
                FileControlPlanePointerStore,
            )
            self.assertIsInstance(
                build_control_plane_pointer_store_from_env(
                    {"CONTROL_PLANE_DRIVER": "file"}, lake_root=lake_root
                ),
                FileControlPlanePointerStore,
            )

            # postgres without URL fails closed
            with self.assertRaises(ControlPlanePointerError):
                build_control_plane_pointer_store_from_env(
                    {"CONTROL_PLANE_DRIVER": "postgres"}, lake_root=lake_root
                )

            # postgres with missing tables fails closed and closes connection
            missing_conn = _FakeDbConnection(tables=set())
            with self.assertRaises(ControlPlanePointerError) as ctx:
                build_control_plane_pointer_store_from_env(
                    {
                        "CONTROL_PLANE_DRIVER": "postgres",
                        "CONTROL_PLANE_PG_URL": "postgresql://u:p@127.0.0.1:5432/db",
                    },
                    lake_root=lake_root,
                    connect_fn=lambda _dsn: missing_conn,
                )
            self.assertIn("missing tables", str(ctx.exception))
            self.assertTrue(missing_conn.closed)

            # postgres with DATABASE_URL fallback connects and verifies readiness cleanly
            ready_conn = _FakeDbConnection()
            pg_store = build_control_plane_pointer_store_from_env(
                {
                    "CONTROL_PLANE_DRIVER": "postgres",
                    "DATABASE_URL": "postgresql://u:p@127.0.0.1:5432/db",
                },
                lake_root=lake_root,
                connect_fn=lambda _dsn: ready_conn,
            )
            self.assertIsInstance(pg_store, PostgresControlPlanePointerStore)
            self.assertIsNone(pg_store.get_release_pointer("template-demo"))
            self.assertGreaterEqual(ready_conn.commits, 1)

            # PsycopgSqlExecutor transaction commit & rollback lifecycle
            exec_conn = _FakeDbConnection()
            executor = PsycopgSqlExecutor(
                "postgresql://u:p@127.0.0.1:5432/db",
                connect_fn=lambda _dsn: exec_conn,
            )
            readiness = verify_postgres_pointer_store_readiness(executor)
            self.assertTrue(readiness["ready"])
            executor.with_transaction(lambda tx: tx.query("SELECT 1 AS ok", ()))
            self.assertGreaterEqual(exec_conn.commits, 1)
            with self.assertRaises(RuntimeError):
                def _boom(tx: Any) -> None:
                    tx.query("SELECT 1 AS ok", ())
                    raise RuntimeError("tx-fail")
                executor.with_transaction(_boom)
            self.assertEqual(exec_conn.rollbacks, 1)

            # Failed COMMIT resets _in_tx and rolls back cleanly
            exec_conn.fail_next_commit = True
            executor.query("BEGIN", ())
            with self.assertRaises(RuntimeError):
                executor.query("COMMIT", ())
            self.assertFalse(executor._in_tx)
            self.assertEqual(exec_conn.rollbacks, 2)

            # Failed ROLLBACK discards poisoned connection and opens a fresh one next call
            conns: list[_FakeDbConnection] = []

            def _make_conn(_dsn: str) -> _FakeDbConnection:
                c = _FakeDbConnection()
                conns.append(c)
                return c

            recovering_exec = PsycopgSqlExecutor(
                "postgresql://u:p@127.0.0.1:5432/db",
                connect_fn=_make_conn,
            )
            recovering_exec.query("SELECT 1 AS ok", ())
            conns[0].fail_next_rollback = True
            with self.assertRaises(RuntimeError):
                recovering_exec.with_transaction(lambda _tx: (_ for _ in ()).throw(RuntimeError("boom")))
            self.assertTrue(conns[0].closed)
            recovering_exec.query("SELECT 1 AS ok", ())
            self.assertEqual(len(conns), 2)
            pg_store.close()
            self.assertTrue(ready_conn.closed)
            executor.close()
            self.assertTrue(exec_conn.closed)
            recovering_exec.close()
            self.assertTrue(conns[1].closed)

    def test_pipeline_org_reconcile_writes_unified_control_plane_state_and_etl_reads_fallback(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = pipeline_cli.main(
                    ["--lake-root", str(lake_root), "org-reconcile", "--provider", "mock"]
                )
            self.assertEqual(rc, 0, msg=buf.getvalue())
            out = json.loads(buf.getvalue())
            self.assertTrue(out["ok"])

            snapshot_path = lake_root / "_platform" / "org-directory.json"
            cp_state_path = lake_root / "_platform" / "control-plane-state.json"
            self.assertTrue(snapshot_path.is_file())
            self.assertTrue(cp_state_path.is_file())

            cp_data = json.loads(cp_state_path.read_text(encoding="utf-8"))
            self.assertGreater(len(cp_data["departments"]), 0)
            self.assertGreater(len(cp_data["users"]), 0)

            # Even if org-directory.json is removed, PipelineRunner reads directly from control-plane-state.json
            os.remove(snapshot_path)
            pack = pipeline_cli.resolve_domain_pack("template-demo")
            runner = PipelineRunner(pack)
            loaded = runner._load_org_directory_snapshot(
                lake_root=lake_root,
                org_directory=None,
                org_snapshot_path=None,
            )
            self.assertIsNotNone(loaded)
            assert loaded is not None
            self.assertEqual(loaded["schemaVersion"], 1)
            self.assertEqual(len(loaded["departments"]), len(cp_data["departments"]))
            self.assertEqual(len(loaded["users"]), len(cp_data["users"]))


if __name__ == "__main__":
    unittest.main()
