from __future__ import annotations

import contextlib
import copy
import datetime as dt
import hashlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any, Mapping
from unittest.mock import patch

from feishu_bitable_kit import HttpResponse, MixedDateParser
from domains._template.etl.pack import TemplateDomainPack
from pipeline.cli import main as cli_main

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))


def _snapshot_tree(root: Path) -> dict[str, str]:
    if not root.exists():
        return {}
    out: dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        if p.is_file():
            out[p.relative_to(root).as_posix()] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


def _build_multimonth_work_items_sources() -> dict[str, dict[str, Any]]:
    """Deterministic multi-month work_items fixture spanning 2026-10, 2026-11, and 2026-12."""
    records: list[dict[str, Any]] = []
    departments = ("DEPT_NORTH", "DEPT_SOUTH")
    categories = ("OPS", "SUPPORT")
    dates = (
        "2026-10-05",
        "2026-10-18",
        "2026-10-25",
        "2026-10-29",
        "2026-11-04",
        "2026-11-12",
        "2026-11-20",
        "2026-11-28",
        "2026-11-30",
        "2026-12-02",
        "2026-12-06",
        "2026-12-10",
    )
    for idx, biz_date in enumerate(dates, start=1):
        dept = departments[(idx - 1) % 2]
        category = categories[(idx - 1) % 2]
        source_id = f"INC-{idx:03d}"
        records.append({
            "source_id": source_id,
            "is_synthetic": True,
            "last_modified_time": 1796000000000,
            "fields": {
                "SourceID": source_id,
                "Department": dept,
                "Category": category,
                "Status": "OPEN",
                "BizDate": biz_date,
                "MetricValue": round(float(idx * 30 + 15.0), 2),
                "OwnerName": f"Synth Operator {idx:02d}",
            },
        })
    return {
        "work_items": {
            "base_slug": "template_demo_work_items",
            "base_name": "Starter Operations Work Items (Synthetic)",
            "table_slug": "work_items",
            "table_name": "Work Items",
            "is_synthetic": True,
            "record_count": len(records),
            "records": records,
        }
    }


def _write_sources_dir(target_dir: Path, payloads: Mapping[str, dict[str, Any]]) -> Path:
    target_dir.mkdir(parents=True, exist_ok=True)
    for slug, payload in payloads.items():
        (target_dir / f"{slug}.json").write_text(
            json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    return target_dir


def _slice_v1_through_nov(full_sources: Mapping[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for slug, payload in full_sources.items():
        kept: list[dict[str, Any]] = []
        for rec in payload["records"]:
            rec_copy = copy.deepcopy(rec)
            rec_copy.setdefault("last_modified_time", 1796000000000)
            iso = MixedDateParser.parse(rec_copy["fields"].get("BizDate")).iso_date or ""
            if iso <= "2026-11-30":
                kept.append(rec_copy)
        out[slug] = {**copy.deepcopy(payload), "records": kept}
    return out


def _apply_v2_delta(full_sources: Mapping[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    updated = copy.deepcopy(dict(full_sources))
    for payload in updated.values():
        for rec in payload["records"]:
            rec.setdefault("last_modified_time", 1796000000000)
    for rec in updated["work_items"]["records"]:
        f = rec["fields"]
        if f.get("SourceID") == "INC-008":
            f["MetricValue"] = round(float(f["MetricValue"]) + 50.0, 2)
            rec["last_modified_time"] = 1797000000000
            break
    return updated


def _setup_incremental_domain(domains_root: Path) -> Path:
    """Create an isolated incremental domain pack under domains_root for BI_DOMAINS_DIR auto-discovery."""
    domain_dir = domains_root / "inc-demo"
    (domain_dir / "etl").mkdir(parents=True, exist_ok=True)
    manifest = {
        "domainId": "inc-demo",
        "displayName": {"zh": "增量同步示例域", "en": "Incremental Demo"},
        "defaultRoute": "overview",
        "slices": ["summary_cube", "row_detail"],
    }
    (domain_dir / "domain.manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (domain_dir / "etl" / "pack.py").write_text(
        "\n".join(
            [
                "from __future__ import annotations",
                "from typing import Sequence",
                "from feishu_bitable_kit import TableSyncSpec",
                "from domains._template.etl.pack import TemplateDomainPack",
                "",
                "class IncrementalDemoDomainPack(TemplateDomainPack):",
                '    domain_id = "inc-demo"',
                "    def get_incremental_table_specs(self) -> Sequence[TableSyncSpec]:",
                "        return (",
                "            TableSyncSpec(",
                '                table_slug="work_items",',
                '                strategy="INCREMENTAL_DATE_WINDOW",',
                '                cursor_canonical_column="biz_date",',
                '                cursor_field_name="BizDate",',
                "                overlap_days=3,",
                "                partition_by_month=True,",
                "            ),",
                "        )",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    return domain_dir


def _matches_filter(fields: Mapping[str, Any], filter_expr: Mapping[str, Any] | None) -> bool:
    if not filter_expr:
        return True
    conjunction = filter_expr.get("conjunction", "and")
    conditions = filter_expr.get("conditions") or []
    results: list[bool] = []
    for cond in conditions:
        fname = cond["field_name"]
        op = cond["operator"]
        vals = cond.get("value") or []
        raw_val = fields.get(fname)

        if op == "isEmpty":
            is_empty = (
                raw_val is None
                or (isinstance(raw_val, str) and not raw_val.strip())
                or (isinstance(raw_val, list) and len(raw_val) == 0)
            )
            results.append(is_empty)
            continue

        if isinstance(vals, list) and len(vals) == 2 and vals[0] == "ExactDate":
            bound_ms = int(vals[1])
            parsed_iso = MixedDateParser.parse(raw_val).iso_date
            if parsed_iso is None:
                results.append(False)
                continue
            d = dt.date.fromisoformat(parsed_iso)
            rec_ms = int(
                (
                    dt.datetime(d.year, d.month, d.day, 0, 0, 0, tzinfo=TZ_UTC8)
                    - dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc)
                )
                // dt.timedelta(milliseconds=1)
            )
            if op == "isGreater":
                results.append(rec_ms > bound_ms)
            elif op == "isLess":
                results.append(rec_ms < bound_ms)
            elif op == "is":
                results.append(rec_ms == bound_ms)
            else:
                raise AssertionError(f"Unsupported ExactDate operator: {op}")
            continue

        if op == "is":
            target = str(vals[0]) if vals else ""
            results.append(str(raw_val or "").strip() == target)
            continue

        raise AssertionError(f"Unsupported filter condition: {cond}")

    if conjunction == "and":
        return all(results)
    if conjunction == "or":
        return any(results)
    raise AssertionError(f"Unsupported conjunction: {conjunction}")


class _FakeBitableIncrementalTransport:
    def __init__(
        self,
        *,
        app_token: str,
        fields_by_table_id: Mapping[str, list[dict[str, Any]]],
        records_by_table_id: Mapping[str, list[dict[str, Any]]],
    ) -> None:
        self._app_token = app_token
        self._fields_by_table_id = {k: list(v) for k, v in fields_by_table_id.items()}
        self._records_by_table_id = {k: list(v) for k, v in records_by_table_id.items()}
        self.search_calls: list[tuple[str, dict[str, Any] | None]] = []

    def update_records(self, records_by_table_id: Mapping[str, list[dict[str, Any]]]) -> None:
        self._records_by_table_id = {k: list(v) for k, v in records_by_table_id.items()}

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        del headers, timeout
        parsed_body = json.loads(body.decode("utf-8")) if body else None
        path = url.split("/open-apis", 1)[1].split("?", 1)[0]

        if method == "POST" and path == "/auth/v3/tenant_access_token/internal":
            payload = {"code": 0, "tenant_access_token": "tok_cli_inc", "expire": 7200}
            return HttpResponse(200, {"Content-Type": "application/json"}, json.dumps(payload).encode("utf-8"))

        prefix = f"/bitable/v1/apps/{self._app_token}/tables/"
        if path.startswith(prefix):
            rest = path[len(prefix):]
            table_id, _, tail = rest.partition("/")
            if method == "GET" and tail == "fields":
                payload = {"code": 0, "data": {"has_more": False, "items": self._fields_by_table_id[table_id]}}
                return HttpResponse(200, {"Content-Type": "application/json"}, json.dumps(payload).encode("utf-8"))
            if method == "POST" and tail == "records/search":
                filter_expr = parsed_body.get("filter") if isinstance(parsed_body, dict) else None
                self.search_calls.append((table_id, filter_expr))
                matched = [
                    rec
                    for rec in self._records_by_table_id[table_id]
                    if _matches_filter(rec.get("fields", {}), filter_expr)
                ]
                payload = {"code": 0, "data": {"has_more": False, "items": matched}}
                return HttpResponse(
                    200,
                    {"Content-Type": "application/json"},
                    json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                )

        raise AssertionError(f"Unexpected Feishu route: {method} {url}")


def _to_bitable_maps(
    sources_by_slug: Mapping[str, dict[str, Any]],
) -> tuple[str, dict[str, list[dict[str, Any]]], dict[str, list[dict[str, Any]]]]:
    pack = TemplateDomainPack()
    registry, slug_to_id, app_token = pack.resolve_binding_config()
    fields_by_tid: dict[str, list[dict[str, Any]]] = {}
    records_by_tid: dict[str, list[dict[str, Any]]] = {}
    for slug, table_id in slug_to_id.items():
        fields_by_tid[table_id] = [
            {"field_id": b.field_id, "field_name": b.field_name, "type": b.field_type}
            for b in registry.get_table_bindings(table_id)
        ]
        recs: list[dict[str, Any]] = []
        for idx, rec in enumerate(sources_by_slug[slug]["records"]):
            r = copy.deepcopy(rec)
            r.setdefault("record_id", f"rec_{slug}_{idx:03d}")
            recs.append(r)
        records_by_tid[table_id] = recs
    return app_token, fields_by_tid, records_by_tid


def _run_cli(
    argv: list[str],
    *,
    env_override: Mapping[str, str] | None = None,
    http_transport: Any = None,
) -> tuple[int, dict[str, Any]]:
    buf = io.StringIO()
    env_ctx = (
        patch.dict(os.environ, dict(env_override), clear=False)
        if env_override
        else contextlib.nullcontext()
    )
    with env_ctx, contextlib.redirect_stdout(buf):
        code = cli_main(argv, http_transport=http_transport)
    raw = buf.getvalue().strip()
    return code, json.loads(raw) if raw else {}


class PipelineIncrementalCliTests(unittest.TestCase):
    def test_cold_start_and_status_scope_isolation(self) -> None:
        full_raw = _build_multimonth_work_items_sources()
        v1_sources = _slice_v1_through_nov(full_raw)
        app_token, fields_by_tid, v1_recs = _to_bitable_maps(v1_sources)
        transport = _FakeBitableIncrementalTransport(
            app_token=app_token,
            fields_by_table_id=fields_by_tid,
            records_by_table_id=v1_recs,
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            domains_root = root / "domains"
            _setup_incremental_domain(domains_root)
            v1_dir = _write_sources_dir(root / "src_v1", v1_sources)
            lake_root = root / "lake"
            base_env = {"BI_DOMAINS_DIR": str(domains_root)}

            c0, st0 = _run_cli(
                ["--domain", "inc-demo", "--lake-root", str(lake_root), "status"],
                env_override=base_env,
            )
            self.assertEqual(c0, 0)
            self.assertEqual(st0["incremental_state"], {"real": None, "synthetic": None})

            c1, out1 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "local-synthetic",
                    "--source-dir", str(v1_dir),
                    "--version", "v1-syn",
                    "--report-date", "2026-11-30",
                ],
                env_override=base_env,
            )
            self.assertEqual(c1, 0, msg=str(out1))
            self.assertEqual(out1["incremental_state"]["effective_sync_mode"], "full_cold_start")
            self.assertEqual(out1["incremental_state"]["scope"], "synthetic")
            self.assertIn("partitions_manifest", out1)

            c_st1, st1 = _run_cli(
                ["--domain", "inc-demo", "--lake-root", str(lake_root), "status"],
                env_override=base_env,
            )
            self.assertEqual(c_st1, 0)
            self.assertIsNotNone(st1["incremental_state"]["synthetic"])
            self.assertIsNone(st1["incremental_state"]["real"])
            self.assertEqual(
                st1["incremental_state"]["synthetic"]["tables"]["work_items"]["watermark_date"],
                "2026-11-30",
            )

            c2, out2 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--version", "v1-real",
                    "--report-date", "2026-11-30",
                ],
                env_override={**base_env, "FEISHU_APP_ID": "cli_test", "FEISHU_APP_SECRET": "sec_test"},
                http_transport=transport,
            )
            self.assertEqual(c2, 0, msg=str(out2))
            self.assertEqual(out2["incremental_state"]["scope"], "real")

            c_st2, st2 = _run_cli(
                ["--domain", "inc-demo", "--lake-root", str(lake_root), "status"],
                env_override=base_env,
            )
            self.assertEqual(c_st2, 0)
            self.assertIsNotNone(st2["incremental_state"]["real"])
            self.assertIsNotNone(st2["incremental_state"]["synthetic"])
            self.assertEqual(
                st2["incremental_state"]["real"]["last_successful_version"],
                "v1-real",
            )
            self.assertEqual(
                st2["incremental_state"]["synthetic"]["last_successful_version"],
                "v1-syn",
            )

    def test_incremental_bitable_auto_exact_date_dry_run_and_backfill(self) -> None:
        full_raw = _build_multimonth_work_items_sources()
        v1_sources = _slice_v1_through_nov(full_raw)
        v2_sources = _apply_v2_delta(full_raw)
        app_token, fields_by_tid, v1_recs = _to_bitable_maps(v1_sources)
        _, _, v2_recs = _to_bitable_maps(v2_sources)

        transport = _FakeBitableIncrementalTransport(
            app_token=app_token,
            fields_by_table_id=fields_by_tid,
            records_by_table_id=v1_recs,
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            domains_root = root / "domains"
            _setup_incremental_domain(domains_root)
            lake_root = root / "lake"
            env = {
                "BI_DOMAINS_DIR": str(domains_root),
                "FEISHU_APP_ID": "cli_test",
                "FEISHU_APP_SECRET": "sec_test",
            }

            c1, out1 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--sync-mode", "auto",
                    "--version", "v1",
                    "--report-date", "2026-11-30",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c1, 0, msg=str(out1))

            transport.update_records(v2_recs)

            before_dry = _snapshot_tree(lake_root)
            c_dry, out_dry = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--sync-mode", "auto",
                    "--version", "v2-dry",
                    "--report-date", "2026-12-10",
                    "--dry-run",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c_dry, 0, msg=str(out_dry))
            self.assertTrue(out_dry["dry_run"])
            self.assertEqual(out_dry["incremental_state"]["effective_sync_mode"], "incremental")
            self.assertFalse(out_dry["incremental_state"]["checkpoint_updated"])
            self.assertEqual(_snapshot_tree(lake_root), before_dry)

            transport.search_calls.clear()
            c2, out2 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--sync-mode", "auto",
                    "--overlap-days", "3",
                    "--max-window-days", "31",
                    "--max-records-per-window", "100000",
                    "--version", "v2",
                    "--report-date", "2026-12-10",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c2, 0, msg=str(out2))
            self.assertEqual(out2["incremental_state"]["effective_sync_mode"], "incremental")
            self.assertTrue(out2["incremental_state"]["checkpoint_updated"])
            self.assertGreater(out2["incremental_state"]["carried_forward_partitions"], 0)
            self.assertEqual(out2["incremental_state"]["watermarks"]["work_items"], "2026-12-10")
            self.assertIn("partitions_manifest", out2)

            exact_date_calls = [
                f for _, f in transport.search_calls
                if f is not None and any(
                    isinstance(c.get("value"), list) and c["value"] and c["value"][0] == "ExactDate"
                    for c in f.get("conditions", [])
                )
            ]
            self.assertGreater(len(exact_date_calls), 0)

            c_bf_win, out_bf_win = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--backfill",
                    "--window-start", "2026-10-01",
                    "--window-end", "2026-10-31",
                    "--version", "v3-bf-win",
                    "--report-date", "2026-12-10",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c_bf_win, 0, msg=str(out_bf_win))
            self.assertEqual(out_bf_win["incremental_state"]["effective_sync_mode"], "backfill_window")
            self.assertEqual(out_bf_win["incremental_state"]["watermarks"]["work_items"], "2026-12-10")

            c_bf_full, out_bf_full = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--backfill",
                    "--version", "v4-bf-full",
                    "--report-date", "2026-12-10",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c_bf_full, 0, msg=str(out_bf_full))
            self.assertEqual(out_bf_full["incremental_state"]["effective_sync_mode"], "backfill_full")
            self.assertEqual(out_bf_full["incremental_state"]["carried_forward_partitions"], 0)

    def test_fail_closed_incremental_cli_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            invalid_cases = [
                ["run-local", "--backfill", "--sync-mode", "incremental"],
                ["run-local", "--window-start", "2026-13-45"],
                ["run-local", "--window-start", "2026-12-10", "--window-end", "2026-12-01"],
                ["run-local", "--backfill", "--window-start", "2026-11-01"],
                ["run-local", "--overlap-days", "-1"],
                ["daily-run", "--biz-date", "2026-12-10", "--backfill", "--sync-mode", "full"],
                ["daily-run", "--biz-date", "2026-12-10", "--backfill", "--window-end", "2026-11-30"],
            ]
            for sub_args in invalid_cases:
                code, payload = _run_cli(
                    ["--domain", "template-demo", "--lake-root", str(lake_root), *sub_args]
                )
                self.assertEqual(code, 1, msg=f"Expected exit 1 for {sub_args}, got {payload}")
                self.assertFalse(payload["ok"])
                self.assertIn("error", payload)

    def test_daily_run_threads_incremental_options_through_orchestrator(self) -> None:
        full_raw = _build_multimonth_work_items_sources()
        v1_sources = _slice_v1_through_nov(full_raw)
        v2_sources = _apply_v2_delta(full_raw)
        app_token, fields_by_tid, v1_recs = _to_bitable_maps(v1_sources)
        _, _, v2_recs = _to_bitable_maps(v2_sources)

        transport = _FakeBitableIncrementalTransport(
            app_token=app_token,
            fields_by_table_id=fields_by_tid,
            records_by_table_id=v1_recs,
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            domains_root = root / "domains"
            _setup_incremental_domain(domains_root)
            lake_root = root / "lake"
            env = {
                "BI_DOMAINS_DIR": str(domains_root),
                "FEISHU_APP_ID": "cli_test",
                "FEISHU_APP_SECRET": "sec_test",
            }

            c1, out1 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "daily-run",
                    "--biz-date", "2026-11-30",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--no-push-reports",
                    "--version", "daily-v1",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c1, 0, msg=str(out1))
            self.assertEqual(out1["incremental_state"]["effective_sync_mode"], "full_cold_start")
            self.assertIn("partitions_manifest", out1)

            transport.update_records(v2_recs)
            c2, out2 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "daily-run",
                    "--biz-date", "2026-12-10",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--no-push-reports",
                    "--sync-mode", "incremental",
                    "--overlap-days", "3",
                    "--max-window-days", "31",
                    "--max-records-per-window", "100000",
                    "--version", "daily-v2",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c2, 0, msg=str(out2))
            self.assertTrue(out2["ok"])
            self.assertEqual(out2["incremental_state"]["effective_sync_mode"], "incremental")
            self.assertGreater(out2["incremental_state"]["carried_forward_partitions"], 0)
            self.assertIn("partitions_manifest", out2)

            c_st, st = _run_cli(
                ["--domain", "inc-demo", "--lake-root", str(lake_root), "status"],
                env_override=env,
            )
            self.assertEqual(c_st, 0)
            self.assertEqual(
                st["incremental_state"]["real"]["tables"]["work_items"]["watermark_date"],
                "2026-12-10",
            )

    def test_explicit_report_date_aligns_incremental_window_and_reports(self) -> None:
        full_raw = _build_multimonth_work_items_sources()
        v1_sources = _slice_v1_through_nov(full_raw)
        v2_sources = _apply_v2_delta(full_raw)
        app_token, fields_by_tid, v1_recs = _to_bitable_maps(v1_sources)
        _, _, v2_recs = _to_bitable_maps(v2_sources)

        transport = _FakeBitableIncrementalTransport(
            app_token=app_token,
            fields_by_table_id=fields_by_tid,
            records_by_table_id=v1_recs,
        )
        pack = TemplateDomainPack()
        _, slug_to_id, _ = pack.resolve_binding_config()
        work_items_tid = slug_to_id["work_items"]

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            domains_root = root / "domains"
            _setup_incremental_domain(domains_root)
            lake_root = root / "lake"
            env = {
                "BI_DOMAINS_DIR": str(domains_root),
                "FEISHU_APP_ID": "cli_test",
                "FEISHU_APP_SECRET": "sec_test",
            }

            c1, out1 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--sync-mode", "auto",
                    "--version", "rd-v1",
                    "--report-date", "2026-11-30",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c1, 0, msg=str(out1))
            self.assertEqual(out1["incremental_state"]["watermarks"]["work_items"], "2026-11-30")

            transport.update_records(v2_recs)
            transport.search_calls.clear()
            c2, out2 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--sync-mode", "auto",
                    "--overlap-days", "2",
                    "--max-window-days", "31",
                    "--version", "rd-v2",
                    "--report-date", "2026-12-15",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c2, 0, msg=str(out2))
            self.assertEqual(out2["incremental_state"]["effective_sync_mode"], "incremental")
            self.assertEqual(out2["incremental_state"]["watermarks"]["work_items"], "2026-12-15")
            self.assertEqual(
                out2["incremental_state"]["windows"]["work_items"]["start_date"],
                "2026-11-28",
            )
            self.assertEqual(
                out2["incremental_state"]["windows"]["work_items"]["end_date"],
                "2026-12-15",
            )

            wi_filters = [f for tid, f in transport.search_calls if tid == work_items_tid and f is not None]
            self.assertGreater(len(wi_filters), 0)
            exact_bounds_ms: list[tuple[str, int]] = []
            for flt in wi_filters:
                for cond in flt.get("conditions", []):
                    val = cond.get("value")
                    if isinstance(val, list) and len(val) == 2 and val[0] == "ExactDate":
                        exact_bounds_ms.append((str(cond.get("operator")), int(val[1])))
            self.assertTrue(any(op == "isGreater" for op, _ in exact_bounds_ms))
            self.assertTrue(any(op == "isLess" for op, _ in exact_bounds_ms))

            def _utc8_ms(iso_date: str) -> int:
                d = dt.date.fromisoformat(iso_date)
                return int(
                    (
                        dt.datetime(d.year, d.month, d.day, 0, 0, 0, tzinfo=TZ_UTC8)
                        - dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc)
                    )
                    // dt.timedelta(milliseconds=1)
                )

            date_filter = next(
                flt for flt in wi_filters
                if any(
                    isinstance(c.get("value"), list) and c["value"] and c["value"][0] == "ExactDate"
                    for c in flt.get("conditions", [])
                )
            )
            self.assertFalse(_matches_filter({"BizDate": _utc8_ms("2026-11-27")}, date_filter))
            self.assertTrue(_matches_filter({"BizDate": _utc8_ms("2026-11-28")}, date_filter))
            self.assertTrue(_matches_filter({"BizDate": _utc8_ms("2026-12-15")}, date_filter))
            self.assertFalse(_matches_filter({"BizDate": _utc8_ms("2026-12-16")}, date_filter))

    def test_window_override_inverted_report_date_and_non_regressing_replay(self) -> None:
        full_raw = _build_multimonth_work_items_sources()
        v1_sources = _slice_v1_through_nov(full_raw)
        v2_sources = _apply_v2_delta(full_raw)
        app_token, fields_by_tid, v1_recs = _to_bitable_maps(v1_sources)
        _, _, v2_recs = _to_bitable_maps(v2_sources)

        transport = _FakeBitableIncrementalTransport(
            app_token=app_token,
            fields_by_table_id=fields_by_tid,
            records_by_table_id=v1_recs,
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            domains_root = root / "domains"
            _setup_incremental_domain(domains_root)
            lake_root = root / "lake"
            env = {
                "BI_DOMAINS_DIR": str(domains_root),
                "FEISHU_APP_ID": "cli_test",
                "FEISHU_APP_SECRET": "sec_test",
            }

            c_bad, out_bad = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--version", "bad-date",
                    "--report-date", "2026-02-30",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c_bad, 1, msg=str(out_bad))
            self.assertFalse(out_bad["ok"])
            self.assertEqual(_snapshot_tree(lake_root), {})

            c1, out1 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--sync-mode", "auto",
                    "--version", "align-v1",
                    "--report-date", "2026-11-30",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c1, 0, msg=str(out1))

            transport.update_records(v2_recs)
            before_inverted = _snapshot_tree(lake_root)
            c_inv, out_inv = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--sync-mode", "incremental",
                    "--window-start", "2026-12-18",
                    "--version", "align-inv",
                    "--report-date", "2026-12-15",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c_inv, 1, msg=str(out_inv))
            self.assertFalse(out_inv["ok"])
            self.assertIn("exceeds window_end", str(out_inv.get("error", "")))
            self.assertEqual(_snapshot_tree(lake_root), before_inverted)

            c2, out2 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--sync-mode", "incremental",
                    "--window-start", "2026-11-28",
                    "--window-end", "2026-12-12",
                    "--version", "align-v2",
                    "--report-date", "2026-12-15",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c2, 0, msg=str(out2))
            self.assertEqual(out2["incremental_state"]["windows"]["work_items"]["end_date"], "2026-12-12")
            self.assertEqual(out2["incremental_state"]["watermarks"]["work_items"], "2026-12-12")

            c3, out3 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--sync-mode", "incremental",
                    "--overlap-days", "2",
                    "--version", "align-v3",
                    "--report-date", "2026-12-15",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c3, 0, msg=str(out3))
            self.assertEqual(out3["incremental_state"]["watermarks"]["work_items"], "2026-12-15")

            c4, out4 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--sync-mode", "incremental",
                    "--overlap-days", "2",
                    "--version", "align-v4-replay",
                    "--report-date", "2026-12-12",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c4, 0, msg=str(out4))
            self.assertEqual(out4["incremental_state"]["windows"]["work_items"]["start_date"], "2026-12-10")
            self.assertEqual(out4["incremental_state"]["windows"]["work_items"]["end_date"], "2026-12-12")
            self.assertEqual(out4["incremental_state"]["watermarks"]["work_items"], "2026-12-15")

    def test_run_local_report_date_dynamic_default_override_and_validation(self) -> None:
        from unittest import mock

        import pipeline.cli as pipeline_cli
        from local_bi_etl_core import PipelineRunner
        from pipeline.domain_registry import materialize_default_source_dir

        full_raw = _build_multimonth_work_items_sources()
        v1_sources = _slice_v1_through_nov(full_raw)
        v2_sources = _apply_v2_delta(full_raw)
        app_token, fields_by_tid, v1_recs = _to_bitable_maps(v1_sources)
        _, _, v2_recs = _to_bitable_maps(v2_sources)

        transport = _FakeBitableIncrementalTransport(
            app_token=app_token,
            fields_by_table_id=fields_by_tid,
            records_by_table_id=v1_recs,
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            domains_root = root / "domains"
            _setup_incremental_domain(domains_root)
            lake_root = root / "lake"
            env = {
                "BI_DOMAINS_DIR": str(domains_root),
                "FEISHU_APP_ID": "cli_test",
                "FEISHU_APP_SECRET": "sec_test",
            }

            c1, out1 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--source", "feishu-bitable",
                    "--app-token", app_token,
                    "--no-synthetic",
                    "--version", "v1-nov",
                    "--report-date", "2026-11-30",
                ],
                env_override=env,
                http_transport=transport,
            )
            self.assertEqual(c1, 0, msg=str(out1))
            self.assertEqual(out1["report_date"], "2026-11-30")

            transport.update_records(v2_recs)
            with mock.patch.object(pipeline_cli, "_default_biz_date", return_value="2026-12-15"):
                c2, out2 = _run_cli(
                    [
                        "--domain", "inc-demo",
                        "--lake-root", str(lake_root),
                        "run-local",
                        "--source", "feishu-bitable",
                        "--app-token", app_token,
                        "--no-synthetic",
                        "--sync-mode", "incremental",
                        "--version", "v2-dynamic-today",
                    ],
                    env_override=env,
                    http_transport=transport,
                )
            self.assertEqual(c2, 0, msg=str(out2))
            self.assertEqual(out2["report_date"], "2026-12-15")
            self.assertEqual(
                out2["incremental_state"]["watermarks"]["work_items"],
                "2026-12-15",
            )

            c3, out3 = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--dry-run",
                    "--report-date", "2026-12-12",
                ],
                env_override=env,
            )
            self.assertEqual(c3, 0, msg=str(out3))
            self.assertEqual(out3["report_date"], "2026-12-12")

            c_bad, out_bad = _run_cli(
                [
                    "--domain", "inc-demo",
                    "--lake-root", str(lake_root),
                    "run-local",
                    "--dry-run",
                    "--report-date", "2026-13-45",
                ],
                env_override=env,
            )
            self.assertEqual(c_bad, 1, msg=str(out_bad))
            self.assertFalse(out_bad["ok"])
            self.assertEqual(out_bad["stage"], "report-date")

            pack = TemplateDomainPack()
            source_dir = materialize_default_source_dir("template-demo", root / "synth-src")
            runner_report = PipelineRunner(pack).run_local(
                source_dir=source_dir,
                lake_root=root / "runner-lake",
                report_date=None,
                reference_time=dt.datetime(2026, 12, 14, 18, 0, 0, tzinfo=dt.timezone.utc),
                dry_run=True,
            )
            self.assertTrue(runner_report.gates_passed)
            self.assertGreater(len(runner_report.reports), 0)
            self.assertTrue(
                all(r.report_date == "2026-12-15" for r in runner_report.reports),
                msg=f"Expected UTC+8 date 2026-12-15, got {[r.report_date for r in runner_report.reports]}",
            )


if __name__ == "__main__":
    unittest.main()
