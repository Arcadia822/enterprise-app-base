from __future__ import annotations

import ast
import contextlib
import csv
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from local_bi_etl_core import (
    AdsResult,
    DltPipelineConfig,
    DltPipelineEngine,
    DltRuntimeUnavailableError,
    DwdResult,
    EdgeTopologyConfig,
    FeishuBitableSourceProvider,
    FileControlPlanePointerStore,
    GateOutcome,
    InMemoryObjectStorageAdapter,
    LakeContext,
    OptionalConnectorUnavailableError,
    ProviderRegistryError,
    ScheduleWindowConfig,
    SourceExtractContext,
    build_feishu_dlt_resource,
    build_schedule_plan,
    create_default_source_registry,
    create_default_target_registry,
    decode_parquet_table,
    encode_parquet_table,
    resolve_daily_window,
    resolve_edge_regions,
)

REPO_ROOT = Path(__file__).resolve().parents[3]


class _GenericSummaryPack:
    domain_id = "generic-demo"

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        rows = [dict(r) for r in ctx.source_tables.get("work_items", [])]
        return DwdResult(active_rows=rows, excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        assert ctx.dwd_result is not None
        by_dept: dict[str, float] = {}
        for r in ctx.dwd_result.active_rows:
            dept = str(r.get("Department") or "")
            by_dept[dept] = round(by_dept.get(dept, 0.0) + float(r.get("MetricValue") or 0.0), 2)
        summary = [
            {"dept": dept, "metric_total": total}
            for dept, total in sorted(by_dept.items())
        ]
        return AdsResult(artifacts={"ads/summary_cube": summary})

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> tuple[Any, ...]:
        del ctx, report_date
        return ()


def _top_level_imported_roots(py_file: Path) -> set[str]:
    tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
    roots: set[str] = set()
    for node in tree.body:
        if isinstance(node, ast.Import):
            for alias in node.names:
                roots.add(alias.name.split(".", 1)[0])
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            roots.add(node.module.split(".", 1)[0])
    return roots


def _all_imported_roots(py_file: Path) -> set[str]:
    tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
    roots: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                roots.add(alias.name.split(".", 1)[0])
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            roots.add(node.module.split(".", 1)[0])
    return roots


class _FakeDltModule:
    __version__ = "1.9.0-test"

    def __init__(self, *, fail_jobs: bool = False) -> None:
        self.fail_jobs = fail_jobs
        self.resource_calls: list[dict[str, Any]] = []
        self.pipeline_calls: list[dict[str, Any]] = []
        self.run_calls: list[dict[str, Any]] = []
        self.destinations = self._Destinations()

    class _Destinations:
        def __init__(self) -> None:
            self.calls: list[tuple[str, dict[str, Any]]] = []

        def filesystem(self, **kwargs: Any) -> dict[str, Any]:
            self.calls.append(("filesystem", kwargs))
            return {"kind": "filesystem", **kwargs}

        def postgres(self, **kwargs: Any) -> dict[str, Any]:
            self.calls.append(("postgres", kwargs))
            return {"kind": "postgres", **kwargs}

        def duckdb(self, **kwargs: Any) -> dict[str, Any]:
            self.calls.append(("duckdb", kwargs))
            return {"kind": "duckdb", **kwargs}

    def resource(self, fn: Any, *, name: str, write_disposition: str = "replace") -> dict[str, Any]:
        rows = list(fn())
        entry = {"name": name, "write_disposition": write_disposition, "rows": rows}
        self.resource_calls.append(entry)
        return entry

    def pipeline(
        self,
        *,
        pipeline_name: str,
        destination: Any,
        dataset_name: str,
        dev_mode: bool = False,
    ) -> Any:
        self.pipeline_calls.append(
            {
                "pipeline_name": pipeline_name,
                "destination": destination,
                "dataset_name": dataset_name,
                "dev_mode": dev_mode,
            }
        )
        outer = self

        class _Pipe:
            def run(self, resources: Any, **kwargs: Any) -> Any:
                outer.run_calls.append({"resources": list(resources), "kwargs": kwargs})

                class _LoadInfo:
                    has_failed_jobs = outer.fail_jobs
                    loads_ids = ["load-001"]

                return _LoadInfo()

        return _Pipe()


class _FakePgExecutor:
    def __init__(self, tables: dict[str, list[dict[str, Any]]] | None = None) -> None:
        self.tables = tables or {}
        self.executed: list[tuple[str, tuple[Any, ...]]] = []

    def query(self, sql: str, params: Any = ()) -> list[dict[str, Any]]:
        self.executed.append((sql, tuple(params)))
        if "information_schema.tables" in sql:
            return [{"table_name": name} for name in sorted(self.tables.keys())]
        if sql.startswith("SELECT * FROM "):
            tbl = sql.rsplit(".", 1)[-1].strip('"')
            return list(self.tables.get(tbl, []))
        return []


class _AlwaysFailGate:
    gate_name = "test_blocking_gate"
    stage = "pre_transform"
    severity = "blocking"

    def evaluate(self, ctx: Any) -> GateOutcome:
        del ctx
        return GateOutcome(
            gate_name=self.gate_name,
            passed=False,
            detail="intentional test gate block",
            stage="pre_transform",
            severity="blocking",
        )


class DecouplingAndImportBoundaryTests(unittest.TestCase):
    def test_static_import_boundaries_and_pyproject_optional_feishu(self) -> None:
        # 1) feishu_bitable_kit stays 100% independent of etl-core, pipeline, domains
        for py_file in (REPO_ROOT / "packages/feishu-bitable/src/feishu_bitable_kit").rglob("*.py"):
            imported = _all_imported_roots(py_file)
            self.assertEqual(
                imported & {"local_bi_etl_core", "pipeline", "domains"},
                set(),
                f"{py_file} violated importlinter contract",
            )

        # 2) local_bi_etl_core never imports domains/pipeline and has ZERO top-level feishu_bitable_kit imports
        for py_file in (REPO_ROOT / "services/etl-core/src/local_bi_etl_core").rglob("*.py"):
            all_roots = _all_imported_roots(py_file)
            self.assertEqual(
                all_roots & {"domains", "pipeline"},
                set(),
                f"{py_file} violated etl-core importlinter contract",
            )
            top_roots = _top_level_imported_roots(py_file)
            self.assertNotIn(
                "feishu_bitable_kit",
                top_roots,
                f"{py_file} must not unconditionally import feishu_bitable_kit",
            )

        # 3) services/pipeline has ZERO top-level feishu_bitable_kit imports
        for py_file in (REPO_ROOT / "services/pipeline/src/pipeline").rglob("*.py"):
            top_roots = _top_level_imported_roots(py_file)
            self.assertNotIn(
                "feishu_bitable_kit",
                top_roots,
                f"{py_file} must not unconditionally import feishu_bitable_kit",
            )

        # 4) services/etl-core/pyproject.toml puts dlt in core deps and feishu-bitable-kit in optional extras
        pyproject = tomllib.loads(
            (REPO_ROOT / "services/etl-core/pyproject.toml").read_text(encoding="utf-8")
        )
        core_deps = pyproject["project"]["dependencies"]
        self.assertTrue(any(d.startswith("dlt") for d in core_deps), core_deps)
        self.assertFalse(any("feishu-bitable-kit" in d for d in core_deps), core_deps)
        opt_deps = pyproject["project"]["optional-dependencies"]
        for extra in ("postgres", "duckdb", "parquet", "kafka", "feishu"):
            self.assertIn(extra, opt_deps)
        self.assertIn("feishu-bitable-kit", opt_deps["feishu"])

    def test_etl_core_and_pipeline_import_without_feishu_bitable_on_pythonpath(self) -> None:
        env = dict(os.environ)
        env["PYTHONPATH"] = f"{REPO_ROOT / 'services/etl-core/src'}:{REPO_ROOT / 'services/pipeline/src'}:{REPO_ROOT}"
        proc = subprocess.run(
            [
                sys.executable,
                "-c",
                "import sys, local_bi_etl_core, pipeline.cli; "
                "assert 'feishu_bitable_kit' not in sys.modules; "
                "print('CLEAN')",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertEqual(proc.stdout.strip(), "CLEAN")

    def test_feishu_provider_loads_lazily_and_fails_cleanly_when_missing(self) -> None:
        provider = FeishuBitableSourceProvider()
        ctx = SourceExtractContext(domain_id="demo", table_slugs=("work_items",))
        with mock.patch(
            "local_bi_etl_core.providers.importlib.import_module",
            side_effect=ImportError("No module named 'feishu_bitable_kit'"),
        ):
            with self.assertRaises(OptionalConnectorUnavailableError) as err:
                provider.extract(ctx)
        self.assertIn("local-bi-etl-core[feishu]", str(err.exception))

        # With injected adapter + fake dlt, build_feishu_dlt_resource produces @dlt.resource objects
        class _FakeSnap:
            table_id = "tbl1"
            records = [{"source_id": "S1", "val": 10}]
            fields = [{"field_id": "f1", "field_name": "SourceID"}]
            source_kind = "feishu-bitable"
            fetched_at = "2026-12-10T00:00:00+08:00"

        class _FakeAdapter:
            def extract_tables(self, slugs: Any = None) -> dict[str, Any]:
                del slugs
                return {"work_items": _FakeSnap()}

        fake_dlt = _FakeDltModule()
        resources = build_feishu_dlt_resource(
            domain_id="demo",
            source_adapter=_FakeAdapter(),
            dlt_module=fake_dlt,
        )
        self.assertEqual(len(resources), 1)
        self.assertEqual(resources[0]["name"], "work_items")
        self.assertEqual(len(resources[0]["rows"]), 1)


class FormatNeutralProvidersAndDltEngineTests(unittest.TestCase):
    def test_registries_expose_all_required_providers_and_aliases(self) -> None:
        src_reg = create_default_source_registry()
        tgt_reg = create_default_target_registry()

        for pid in ("local-json", "csv", "parquet", "filesystem", "sqlite", "postgres", "kafka", "feishu-bitable"):
            self.assertTrue(src_reg.has(pid), f"Missing source provider: {pid}")
        for pid in (
            "filesystem-parquet",
            "parquet",
            "filesystem-csv",
            "csv",
            "filesystem-jsonl",
            "jsonl",
            "sqlite",
            "pglite-export",
            "pglite",
            "postgres",
            "duckdb",
            "kafka",
        ):
            self.assertTrue(tgt_reg.has(pid), f"Missing target provider: {pid}")

        with self.assertRaises(ProviderRegistryError):
            src_reg.get("nonexistent-source")
        with self.assertRaises(ProviderRegistryError):
            tgt_reg.get("nonexistent-target")

    def test_csv_to_parquet_with_gates_object_storage_and_atomic_pointer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "csv_in"
            src_dir.mkdir()
            with (src_dir / "work_items.csv").open("w", encoding="utf-8", newline="") as fh:
                writer = csv.DictWriter(
                    fh,
                    fieldnames=[
                        "SourceID",
                        "Department",
                        "Category",
                        "Status",
                        "BizDate",
                        "MetricValue",
                        "OwnerName",
                    ],
                )
                writer.writeheader()
                writer.writerow(
                    {
                        "SourceID": "WI-001",
                        "Department": "DEPT_NORTH",
                        "Category": "OPS",
                        "Status": "ACTIVE",
                        "BizDate": "2026-12-10",
                        "MetricValue": "125.5",
                        "OwnerName": "Alice",
                    }
                )
                writer.writerow(
                    {
                        "SourceID": "WI-002",
                        "Department": "DEPT_SOUTH",
                        "Category": "OPS",
                        "Status": "ACTIVE",
                        "BizDate": "2026-12-10",
                        "MetricValue": "74.5",
                        "OwnerName": "Bob",
                    }
                )

            storage = InMemoryObjectStorageAdapter()
            pointer_store = FileControlPlanePointerStore(root / "lake")
            engine = DltPipelineEngine()
            report = engine.run(
                DltPipelineConfig(
                    domain_id="generic-demo",
                    source_provider="csv",
                    target_provider="filesystem-parquet",
                    use_dlt_runtime="native",
                ),
                pack=_GenericSummaryPack(),
                source_dir=src_dir,
                storage=storage,
                pointer_store=pointer_store,
                data_version="v-csv-pq-01",
            )
            self.assertTrue(report.ok)
            self.assertTrue(report.gates_passed)
            self.assertEqual(report.source_provider, "csv")
            self.assertEqual(report.target_provider, "filesystem-parquet")
            self.assertIsNotNone(report.pointer)
            assert report.pointer is not None
            self.assertEqual(report.pointer["activeVersion"], "v-csv-pq-01")

            pq_bytes = storage.get_object("generic-demo/lake/v=v-csv-pq-01/ads/summary_cube.parquet")
            decoded = decode_parquet_table(pq_bytes)
            self.assertEqual(len(decoded), 2)
            self.assertAlmostEqual(sum(r["metric_total"] for r in decoded), 200.0)

    def test_parquet_to_pglite_export_and_sqlite_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pq_dir = root / "pq_in"
            pq_dir.mkdir()
            rows = [
                {"id": "r1", "dept": "ENG", "amount": 42.5, "active": True},
                {"id": "r2", "dept": "OPS", "amount": 57.5, "active": False},
            ]
            (pq_dir / "metrics.parquet").write_bytes(encode_parquet_table(rows))

            engine = DltPipelineEngine()
            # 1) Parquet -> PGlite SQL export
            pg_report = engine.run(
                DltPipelineConfig(
                    domain_id="metrics-demo",
                    source_provider="parquet",
                    target_provider="pglite-export",
                    use_dlt_runtime="native",
                ),
                source_dir=pq_dir,
                output_dir=root / "pglite_out",
                data_version="v1",
            )
            self.assertTrue(pg_report.ok)
            schema_sql = (root / "pglite_out/metrics-demo/v=v1/pglite/schema.sql").read_text(encoding="utf-8")
            table_sql = (root / "pglite_out/metrics-demo/v=v1/pglite/metrics.sql").read_text(encoding="utf-8")
            self.assertIn('CREATE TABLE "metrics"', schema_sql)
            self.assertIn('INSERT INTO "metrics"', table_sql)

            # 2) Parquet -> SQLite -> SQLite source -> JSONL + CSV
            sqlite_path = root / "out.sqlite"
            sq_report = engine.run(
                DltPipelineConfig(
                    domain_id="metrics-demo",
                    source_provider="parquet",
                    target_provider="sqlite",
                    use_dlt_runtime="native",
                ),
                source_dir=pq_dir,
                target_options={"sqlite_path": sqlite_path},
                data_version="v1",
            )
            self.assertTrue(sq_report.ok)
            with contextlib.closing(sqlite3.connect(str(sqlite_path))) as conn:
                db_rows = conn.execute('SELECT id, dept, amount FROM "metrics" ORDER BY id').fetchall()
            self.assertEqual(db_rows, [("r1", "ENG", 42.5), ("r2", "OPS", 57.5)])

            jsonl_report = engine.run(
                DltPipelineConfig(
                    domain_id="metrics-demo",
                    source_provider="sqlite",
                    target_provider="filesystem-jsonl",
                    use_dlt_runtime="native",
                ),
                source_options={"sqlite_path": sqlite_path},
                output_dir=root / "jsonl_out",
                data_version="v2",
            )
            self.assertTrue(jsonl_report.ok)
            lines = (root / "jsonl_out/metrics-demo/v=v2/metrics.jsonl").read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 2)
            self.assertEqual(json.loads(lines[0])["id"], "r1")

    def test_postgres_and_kafka_providers_and_blocking_gate(self) -> None:
        pg_src = _FakePgExecutor({"orders": [{"id": "O1", "total": 99.0}]})
        pg_tgt = _FakePgExecutor()
        engine = DltPipelineEngine()
        pg_res = engine.run(
            DltPipelineConfig(
                domain_id="orders-demo",
                source_provider="postgres",
                target_provider="postgres",
                use_dlt_runtime="native",
            ),
            source_options={"executor": pg_src},
            target_options={"executor": pg_tgt, "schema": "analytics"},
            data_version="v1",
        )
        self.assertTrue(pg_res.ok)
        self.assertTrue(any('CREATE TABLE IF NOT EXISTS "analytics"."orders"' in q[0] for q in pg_tgt.executed))
        self.assertTrue(any('INSERT INTO "analytics"."orders"' in q[0] for q in pg_tgt.executed))

        # Kafka -> Kafka
        produced: list[tuple[str, bytes, bytes]] = []
        k_res = engine.run(
            DltPipelineConfig(
                domain_id="events-demo",
                source_provider="kafka",
                target_provider="kafka",
                use_dlt_runtime="native",
            ),
            table_slugs=("clicks",),
            source_options={"consumer_fn": lambda topic, limit: [{"id": "e1", "topic": topic}]},
            target_options={"producer_fn": lambda t, k, v: produced.append((t, k, v))},
            data_version="v1",
        )
        self.assertTrue(k_res.ok)
        self.assertEqual(len(produced), 1)
        self.assertEqual(produced[0][0], "events-demo.clicks")

        # Blocking Quality Gate aborts BEFORE target load
        produced.clear()
        gated_engine = DltPipelineEngine(extra_gates=(_AlwaysFailGate(),))
        blocked = gated_engine.run(
            DltPipelineConfig(
                domain_id="events-demo",
                source_provider="kafka",
                target_provider="kafka",
                use_dlt_runtime="native",
            ),
            table_slugs=("clicks",),
            source_options={"consumer_fn": lambda topic, limit: [{"id": "e1"}]},
            target_options={"producer_fn": lambda t, k, v: produced.append((t, k, v))},
            data_version="v1",
        )
        self.assertFalse(blocked.ok)
        self.assertFalse(blocked.gates_passed)
        self.assertEqual(blocked.blocked_stage, "pre_transform")
        self.assertEqual(produced, [])

    def test_dlt_pipeline_delegation_and_require_mode_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_dir = root / "in"
            src_dir.mkdir()
            (src_dir / "items.json").write_text(
                json.dumps([{"id": "1", "val": 10}, {"id": "2", "val": 20}]),
                encoding="utf-8",
            )

            fake_dlt = _FakeDltModule()
            engine = DltPipelineEngine(dlt_module=fake_dlt)
            res = engine.run(
                DltPipelineConfig(
                    domain_id="dlt-demo",
                    source_provider="local-json",
                    target_provider="filesystem-csv",
                    write_disposition="append",
                    use_dlt_runtime="require",
                ),
                source_dir=src_dir,
                output_dir=root / "out",
                data_version="v-dlt-1",
            )
            self.assertTrue(res.ok)
            self.assertEqual(res.runtime_engine, "dlt")
            self.assertEqual(res.dlt_version, "1.9.0-test")
            self.assertEqual(len(fake_dlt.resource_calls), 1)
            self.assertEqual(fake_dlt.pipeline_calls[0]["pipeline_name"], "etl_dlt_demo")
            self.assertEqual(fake_dlt.run_calls[0]["kwargs"]["loader_file_format"], "csv")
            self.assertEqual(fake_dlt.run_calls[0]["kwargs"]["write_disposition"], "append")

            # Missing dlt with use_dlt_runtime="require" raises DltRuntimeUnavailableError
            engine_no_dlt = DltPipelineEngine()
            with mock.patch("local_bi_etl_core.dlt_engine._try_import_dlt", return_value=None):
                with self.assertRaises(DltRuntimeUnavailableError):
                    engine_no_dlt.run(
                        DltPipelineConfig(
                            domain_id="dlt-demo",
                            source_provider="local-json",
                            target_provider="filesystem-parquet",
                            use_dlt_runtime="require",
                        ),
                        source_dir=src_dir,
                        output_dir=root / "out2",
                        data_version="v-dlt-2",
                    )

    def test_configurable_schedule_window_and_edge_topology_configs(self) -> None:
        cfg = ScheduleWindowConfig.from_env(
            {
                "ETL_SCHEDULE_TIMEZONE": "UTC",
                "ETL_SCHEDULE_WINDOW_ID": "0200",
                "ETL_SCHEDULE_BATCH_START": "02:00",
                "ETL_SCHEDULE_REPORT_DISPATCH": "02:30",
            }
        )
        win = resolve_daily_window(schedule_config=cfg)
        self.assertEqual(win.timezone, "UTC")
        self.assertEqual(win.batch_start_hhmm, "02:00")
        plan = build_schedule_plan(
            domain_id="global-ops",
            biz_date="2026-12-10",
            window=win,
            schedule_config=cfg,
        )
        self.assertEqual(plan.timezone, "UTC")
        self.assertIn("+00:00", plan.batch_start_at)

        topo = EdgeTopologyConfig.from_env(
            {"ETL_EDGE_POP_PRESETS_JSON": json.dumps({"eu-us": ["eu-fra", "us-iad"]})}
        )
        self.assertEqual(resolve_edge_regions("eu-us", topology=topo), ("eu-fra", "us-iad"))


if __name__ == "__main__":
    unittest.main()
