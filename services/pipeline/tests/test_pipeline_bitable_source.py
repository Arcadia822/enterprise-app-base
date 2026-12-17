from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, Mapping
from unittest import mock

from feishu_bitable_kit import HttpResponse
from domains._template.etl.fixtures import build_template_work_items_payload
from domains._template.etl.pack import TemplateDomainPack
from pipeline import cli as pipeline_cli

REPO_ROOT = pipeline_cli.REPO_ROOT


def _capture_main(
    argv: list[str],
    *,
    http_transport: Any = None,
) -> tuple[int, dict[str, Any]]:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        code = pipeline_cli.main(argv, http_transport=http_transport)
    return code, json.loads(buf.getvalue())


def _run_pipeline_subprocess(
    args: list[str],
    *,
    env_overrides: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    python_paths = [
        str(REPO_ROOT / "packages/feishu-bitable/src"),
        str(REPO_ROOT / "services/etl-core/src"),
        str(REPO_ROOT / "services/pipeline/src"),
        str(REPO_ROOT),
    ]
    existing_pp = env.get("PYTHONPATH", "").strip()
    if existing_pp:
        python_paths.append(existing_pp)
    env["PYTHONPATH"] = os.pathsep.join(python_paths)
    if env_overrides:
        env.update(env_overrides)
    return subprocess.run(
        [sys.executable, "-m", "pipeline.cli", *args],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
    )


class _ScriptedFeishuTransport:
    """In-memory Feishu OpenAPI HttpTransport supporting pagination, 429 rate-limit retries, and error injection."""

    def __init__(
        self,
        *,
        app_token: str,
        fields_by_table_id: dict[str, list[dict[str, Any]]],
        records_by_table_id: dict[str, list[dict[str, Any]]],
        paginated_table_ids: dict[str, int] | None = None,
        rate_limit_once_table_ids: set[str] | None = None,
        token_error: Exception | None = None,
    ) -> None:
        self._app_token = app_token
        self._fields_by_table_id = fields_by_table_id
        self._records_by_table_id = records_by_table_id
        self._paginated_table_ids = dict(paginated_table_ids or {})
        self._rate_limit_remaining = set(rate_limit_once_table_ids or set())
        self._token_error = token_error
        self.calls: list[tuple[str, str, dict[str, Any] | None]] = []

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
        path_and_query = url.split("/open-apis", 1)[1]
        path, _, query = path_and_query.partition("?")
        self.calls.append((method, path, parsed_body))

        if method == "POST" and path == "/auth/v3/tenant_access_token/internal":
            if self._token_error is not None:
                raise self._token_error
            payload = {"code": 0, "tenant_access_token": "tenant_tok_pipeline", "expire": 7200}
            return HttpResponse(200, {"Content-Type": "application/json"}, json.dumps(payload).encode("utf-8"))

        prefix = f"/bitable/v1/apps/{self._app_token}/tables/"
        if path.startswith(prefix):
            rest = path[len(prefix):]
            table_id, _, tail = rest.partition("/")
            if method == "GET" and tail == "fields":
                items = self._fields_by_table_id[table_id]
                payload = {"code": 0, "data": {"has_more": False, "items": items}}
                return HttpResponse(200, {"Content-Type": "application/json"}, json.dumps(payload).encode("utf-8"))

            if method == "POST" and tail == "records/search":
                if table_id in self._rate_limit_remaining:
                    self._rate_limit_remaining.remove(table_id)
                    return HttpResponse(
                        429,
                        {"Content-Type": "application/json", "X-RateLimit-Reset": "0"},
                        b'{"code":1254290,"msg":"rate limited"}',
                    )

                all_items = self._records_by_table_id[table_id]
                chunk_size = self._paginated_table_ids.get(table_id)
                if chunk_size is None:
                    data = {"has_more": False, "items": all_items}
                else:
                    offset = 0
                    for part in query.split("&"):
                        if part.startswith("page_token=offset_"):
                            offset = int(part.split("offset_", 1)[1])
                    end = min(len(all_items), offset + chunk_size)
                    has_more = end < len(all_items)
                    data = {"has_more": has_more, "items": all_items[offset:end]}
                    if has_more:
                        data["page_token"] = f"offset_{end}"

                return HttpResponse(
                    200,
                    {"Content-Type": "application/json"},
                    json.dumps({"code": 0, "data": data}, ensure_ascii=False).encode("utf-8"),
                )

        raise AssertionError(f"Unexpected Feishu route: {method} {url}")


def _build_fixtures(
    *,
    app_token_override: str = "app_live_template_001",
    renamed_fields: dict[tuple[str, str], str] | None = None,
    omitted_fields: set[tuple[str, str]] | None = None,
    type_overrides: dict[tuple[str, str], int] | None = None,
) -> tuple[dict[str, str], dict[str, list[dict[str, Any]]], dict[str, list[dict[str, Any]]]]:
    pack = TemplateDomainPack()
    registry, slug_to_id, _ = pack.resolve_binding_config(app_token=app_token_override)
    renamed = renamed_fields or {}
    omitted = omitted_fields or set()
    types = type_overrides or {}

    fields_by_table_id: dict[str, list[dict[str, Any]]] = {}
    records_by_table_id: dict[str, list[dict[str, Any]]] = {}

    payloads = {"work_items": build_template_work_items_payload()}
    for slug, table_id in slug_to_id.items():
        bindings = registry.get_table_bindings(table_id)
        live_fields: list[dict[str, Any]] = []
        rename_map: dict[str, str] = {}
        for b in bindings:
            if (slug, b.field_id) in omitted:
                continue
            live_name = renamed.get((slug, b.field_id), b.field_name)
            if live_name != b.field_name:
                rename_map[b.field_name] = live_name
            live_fields.append({
                "field_id": b.field_id,
                "field_name": live_name,
                "type": types.get((slug, b.field_id), b.field_type),
            })
        fields_by_table_id[table_id] = live_fields

        raw_payload = payloads[slug]
        live_records: list[dict[str, Any]] = []
        for idx, rec in enumerate(raw_payload.get("records") or []):
            mapped_fields = {rename_map.get(k, k): v for k, v in (rec.get("fields") or {}).items()}
            live_records.append({"record_id": f"rec_{slug}_{idx:03d}", "fields": mapped_fields})
        records_by_table_id[table_id] = live_records

    return slug_to_id, fields_by_table_id, records_by_table_id


class PipelineBitableSourceTests(unittest.TestCase):
    def test_validate_source_local_synthetic_in_process_and_subprocess(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"

            with mock.patch.dict(os.environ, {"BI_DATA_SOURCE": "local-synthetic"}, clear=False):
                code, out = _capture_main([
                    "--lake-root",
                    str(lake_root),
                    "validate-source",
                    "--source",
                    "local-synthetic",
                ])
            self.assertEqual(code, 0)
            self.assertTrue(out["ok"])
            self.assertEqual(out["command"], "validate-source")
            self.assertEqual(out["domain_id"], "template-demo")
            self.assertEqual(out["source_mode"], "local-synthetic")
            self.assertIs(out["is_synthetic"], True)
            self.assertTrue(out["schema_validation"]["passed"])
            self.assertFalse(lake_root.exists())

            proc = _run_pipeline_subprocess(
                ["--lake-root", str(lake_root), "validate-source"],
                env_overrides={"BI_DATA_SOURCE": "local-synthetic"},
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr}\nstdout={proc.stdout}")
            sub_out = json.loads(proc.stdout)
            self.assertTrue(sub_out["ok"])
            self.assertEqual(sub_out["command"], "validate-source")
            self.assertEqual(sub_out["source_mode"], "local-synthetic")
            self.assertIs(sub_out["is_synthetic"], True)
            self.assertFalse(lake_root.exists())

    def test_validate_source_feishu_bitable_preflight_and_drift_fail_closed(self) -> None:
        app_token = "app_live_preflight_001"
        env = {
            "FEISHU_APP_ID": "cli_test_preflight",
            "FEISHU_APP_SECRET": "sec_test_preflight_secret",
            "FEISHU_APP_SECRET_OP_REF": "",
            "BITABLE_APP_TOKEN": app_token,
            "BITABLE_BINDINGS_PATH": "",
            "BITABLE_IS_SYNTHETIC": "",
            "FEISHU_API_BASE_URL": "https://open.feishu.cn/open-apis",
        }

        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"

            _, fields_ok, records_ok = _build_fixtures(
                app_token_override=app_token,
                renamed_fields={("work_items", "fldTplMetricValue"): "MetricValue(Renamed)"},
            )
            t_ok = _ScriptedFeishuTransport(
                app_token=app_token,
                fields_by_table_id=fields_ok,
                records_by_table_id=records_ok,
            )
            with mock.patch.dict(os.environ, env, clear=False):
                code, out = _capture_main(
                    ["--lake-root", str(lake_root), "validate-source", "--source", "feishu-bitable"],
                    http_transport=t_ok,
                )
            self.assertEqual(code, 0)
            self.assertTrue(out["ok"])
            self.assertEqual(out["command"], "validate-source")
            self.assertEqual(out["source_mode"], "feishu-bitable")
            self.assertIs(out["is_synthetic"], False)
            self.assertTrue(out["schema_validation"]["passed"])
            self.assertGreaterEqual(out["schema_validation"]["warning_count"], 1)
            self.assertFalse(lake_root.exists())
            paths = [p for _, p, _ in t_ok.calls]
            self.assertIn("/auth/v3/tenant_access_token/internal", paths)
            self.assertEqual(sum(1 for p in paths if p.endswith("/fields")), 1)
            self.assertEqual(sum(1 for p in paths if p.endswith("/records/search")), 0)

            _, fields_missing, records_missing = _build_fixtures(
                app_token_override=app_token,
                omitted_fields={("work_items", "fldTplMetricValue")},
            )
            t_missing = _ScriptedFeishuTransport(
                app_token=app_token,
                fields_by_table_id=fields_missing,
                records_by_table_id=records_missing,
            )
            with mock.patch.dict(os.environ, env, clear=False):
                code_m, out_m = _capture_main(
                    ["--lake-root", str(lake_root), "validate-source", "--source", "feishu-bitable"],
                    http_transport=t_missing,
                )
            self.assertEqual(code_m, 1)
            self.assertFalse(out_m["ok"])
            self.assertEqual(out_m["schema_validation"]["violation_count"], 1)
            self.assertEqual(out_m["schema_validation"]["violations"][0]["code"], "critical_field_missing")
            self.assertEqual(sum(1 for _, p, _ in t_missing.calls if p.endswith("/records/search")), 0)
            self.assertFalse(lake_root.exists())

            _, fields_drift, records_drift = _build_fixtures(
                app_token_override=app_token,
                type_overrides={("work_items", "fldTplMetricValue"): 1},
            )
            t_drift = _ScriptedFeishuTransport(
                app_token=app_token,
                fields_by_table_id=fields_drift,
                records_by_table_id=records_drift,
            )
            with mock.patch.dict(os.environ, env, clear=False):
                code_d, out_d = _capture_main(
                    ["--lake-root", str(lake_root), "validate-source", "--source", "feishu-bitable"],
                    http_transport=t_drift,
                )
            self.assertEqual(code_d, 1)
            self.assertFalse(out_d["ok"])
            self.assertEqual(out_d["schema_validation"]["violations"][0]["code"], "critical_field_type_mismatch")
            self.assertEqual(sum(1 for _, p, _ in t_drift.calls if p.endswith("/records/search")), 0)
            self.assertFalse(lake_root.exists())

    def test_run_local_feishu_bitable_missing_credentials_and_secret_redaction(self) -> None:
        base_env = {
            "FEISHU_APP_ID": "cli_test_cfg",
            "FEISHU_APP_SECRET": "super-secret-value-never-leak",
            "FEISHU_APP_SECRET_OP_REF": "",
            "BITABLE_APP_TOKEN": "app_cfg_test_001",
            "BITABLE_BINDINGS_PATH": "",
        }
        _, fields_ok, records_ok = _build_fixtures(app_token_override="app_cfg_test_001")

        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"

            for missing_key in ("FEISHU_APP_ID", "FEISHU_APP_SECRET", "BITABLE_APP_TOKEN"):
                transport = _ScriptedFeishuTransport(
                    app_token="app_cfg_test_001",
                    fields_by_table_id=fields_ok,
                    records_by_table_id=records_ok,
                )
                env_case = dict(base_env)
                env_case[missing_key] = ""
                with mock.patch.dict(os.environ, env_case, clear=False):
                    code, out = _capture_main(
                        ["--lake-root", str(lake_root), "run-local", "--source", "feishu-bitable"],
                        http_transport=transport,
                    )
                self.assertEqual(code, 1, msg=f"expected exit 1 when {missing_key} missing")
                self.assertFalse(out["ok"])
                self.assertEqual(out["stage"], "source-config")
                self.assertEqual(out["source"], "feishu-bitable")
                self.assertEqual(len(transport.calls), 0, msg=f"unexpected network call when {missing_key} missing")
                self.assertNotIn("super-secret-value-never-leak", json.dumps(out))
                self.assertFalse(lake_root.exists())

            leaking_transport = _ScriptedFeishuTransport(
                app_token="app_cfg_test_001",
                fields_by_table_id=fields_ok,
                records_by_table_id=records_ok,
                token_error=RuntimeError("token exchange rejected secret super-secret-value-never-leak"),
            )
            with mock.patch.dict(os.environ, base_env, clear=False):
                code_err, out_err = _capture_main(
                    ["--lake-root", str(lake_root), "run-local", "--source", "feishu-bitable"],
                    http_transport=leaking_transport,
                )
            self.assertEqual(code_err, 1)
            self.assertFalse(out_err["ok"])
            self.assertEqual(out_err["stage"], "source-extract")
            self.assertNotIn("super-secret-value-never-leak", json.dumps(out_err))
            self.assertIn("[REDACTED]", out_err["error"])
            self.assertFalse(lake_root.exists())

    def test_run_local_feishu_bitable_paginated_429_renamed_columns_end_to_end(self) -> None:
        app_token = "app_live_e2e_001"
        slug_to_id, fields_by_tid, records_by_tid = _build_fixtures(
            app_token_override=app_token,
            renamed_fields={
                ("work_items", "fldTplMetricValue"): "MetricValue(Live)",
                ("work_items", "fldTplBizDate"): "BizDate(Live)",
                ("work_items", "fldTplDepartment"): "Department(Live)",
            },
        )
        transport = _ScriptedFeishuTransport(
            app_token=app_token,
            fields_by_table_id=fields_by_tid,
            records_by_table_id=records_by_tid,
            paginated_table_ids={slug_to_id["work_items"]: 8},
            rate_limit_once_table_ids={slug_to_id["work_items"]},
        )
        env = {
            "FEISHU_APP_ID": "cli_live_e2e",
            "FEISHU_APP_SECRET": "sec_live_e2e_secret",
            "FEISHU_APP_SECRET_OP_REF": "",
            "BITABLE_APP_TOKEN": app_token,
            "BITABLE_BINDINGS_PATH": "",
            "BITABLE_IS_SYNTHETIC": "false",
            "FEISHU_API_BASE_URL": "https://open.feishu.cn/open-apis",
        }

        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            with mock.patch.dict(os.environ, env, clear=False):
                code, out = _capture_main(
                    [
                        "--lake-root",
                        str(lake_root),
                        "run-local",
                        "--source",
                        "feishu-bitable",
                        "--version",
                        "live-e2e-v1",
                    ],
                    http_transport=transport,
                )

            self.assertEqual(code, 0, msg=json.dumps(out, ensure_ascii=False))
            self.assertTrue(out["ok"])
            self.assertEqual(out["command"], "run-local")
            self.assertEqual(out["source_mode"], "feishu-bitable")
            self.assertIs(out["is_synthetic"], False)
            self.assertTrue(out["gates_passed"])
            self.assertEqual(out["active_rows"], 20)
            self.assertEqual(out["excluded_rows"], 2)
            self.assertTrue(out["schema_validation"]["passed"])
            self.assertGreaterEqual(out["schema_validation"]["warning_count"], 3)
            self.assertEqual(len(out["schema_validation"]["warnings"]), out["schema_validation"]["warning_count"])

            consistency_gate = next(
                g for g in out["gates"] if g["gate_name"] == "template_synthetic_consistency"
            )
            self.assertTrue(consistency_gate["passed"])

            # 22 records / page size 8 = 3 pages + 1 initial 429 retry = 4 search calls
            work_item_searches = [
                1
                for _, p, _ in transport.calls
                if p == f"/bitable/v1/apps/{app_token}/tables/{slug_to_id['work_items']}/records/search"
            ]
            self.assertEqual(len(work_item_searches), 4)

            vdir = lake_root / "template-demo" / "lake" / "v=live-e2e-v1"
            manifest = json.loads((vdir / "release-manifest.json").read_text(encoding="utf-8"))
            self.assertIs(manifest["isSynthetic"], False)
            self.assertEqual(manifest["sourceMode"], "feishu-bitable")

            pointer = json.loads((lake_root / "template-demo" / "current-pointer.json").read_text(encoding="utf-8"))
            self.assertEqual(pointer["activeVersion"], "live-e2e-v1")

            for rel in (
                "dwd/active_rows.json",
                "ads/summary_cube.json",
            ):
                rows = json.loads((vdir / rel).read_text(encoding="utf-8"))
                self.assertGreater(len(rows), 0)
                self.assertTrue(all(r.get("is_synthetic") is False for r in rows), msg=f"bad is_synthetic in {rel}")

    def test_run_local_feishu_bitable_gate2_drift_preserves_existing_pointer(self) -> None:
        app_token = "app_live_drift_001"
        env = {
            "FEISHU_APP_ID": "cli_live_drift",
            "FEISHU_APP_SECRET": "sec_live_drift_secret",
            "FEISHU_APP_SECRET_OP_REF": "",
            "BITABLE_APP_TOKEN": app_token,
            "BITABLE_BINDINGS_PATH": "",
            "BITABLE_IS_SYNTHETIC": "false",
        }
        _, fields_bad, records_bad = _build_fixtures(
            app_token_override=app_token,
            omitted_fields={("work_items", "fldTplMetricValue")},
        )
        transport = _ScriptedFeishuTransport(
            app_token=app_token,
            fields_by_table_id=fields_bad,
            records_by_table_id=records_bad,
        )

        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            base_code, _ = _capture_main([
                "--lake-root",
                str(lake_root),
                "run-local",
                "--source",
                "local-synthetic",
                "--version",
                "v-baseline",
            ])
            self.assertEqual(base_code, 0)
            pointer_before = json.loads((lake_root / "template-demo" / "current-pointer.json").read_text(encoding="utf-8"))
            self.assertEqual(pointer_before["activeVersion"], "v-baseline")

            with mock.patch.dict(os.environ, env, clear=False):
                fail_code, fail_out = _capture_main(
                    [
                        "--lake-root",
                        str(lake_root),
                        "run-local",
                        "--source",
                        "feishu-bitable",
                        "--version",
                        "v-drifted",
                    ],
                    http_transport=transport,
                )

            self.assertEqual(fail_code, 1)
            self.assertFalse(fail_out["ok"])
            self.assertFalse(fail_out["gates_passed"])
            self.assertIsNone(fail_out["pointer"])
            self.assertEqual(fail_out["schema_validation"]["violation_count"], 1)
            self.assertEqual(fail_out["schema_validation"]["violations"][0]["code"], "critical_field_missing")
            self.assertFalse((lake_root / "template-demo" / "lake" / "v=v-drifted").exists())

            pointer_after = json.loads((lake_root / "template-demo" / "current-pointer.json").read_text(encoding="utf-8"))
            self.assertEqual(pointer_after, pointer_before)

    def test_real_subprocess_run_local_default_synthetic_dry_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"
            proc = _run_pipeline_subprocess(
                [
                    "--lake-root",
                    str(lake_root),
                    "run-local",
                    "--source",
                    "local-synthetic",
                    "--dry-run",
                ],
                env_overrides={"BI_DATA_SOURCE": "local-synthetic"},
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr}\nstdout={proc.stdout}")
            out = json.loads(proc.stdout)
            self.assertTrue(out["ok"])
            self.assertEqual(out["command"], "run-local")
            self.assertEqual(out["source_mode"], "local-synthetic")
            self.assertIs(out["is_synthetic"], True)
            self.assertTrue(out["gates_passed"])
            self.assertEqual(out["active_rows"], 20)
            self.assertEqual(out["excluded_rows"], 2)
            self.assertTrue(out["schema_validation"]["passed"])
            self.assertFalse(lake_root.exists())

    def test_duplicate_live_field_names_work_items_table_disambiguation_e2e(self) -> None:
        app_token = "app_live_dup_e2e_001"
        slug_to_id, fields_by_tid, records_by_tid = _build_fixtures(app_token_override=app_token)
        work_items_tid = slug_to_id["work_items"]
        self.assertEqual(work_items_tid, "tblTplWorkItems")

        injected_fields: list[dict[str, Any]] = []
        for field_meta in fields_by_tid[work_items_tid]:
            fid = field_meta["field_id"]
            if fid == "fldTplDepartment":
                injected_fields.append({"field_id": "fldExtraDupDept", "field_name": "Department", "type": 1})
            elif fid == "fldTplCategory":
                injected_fields.append({"field_id": "fldExtraDupCat", "field_name": "Category", "type": 1})
            injected_fields.append(field_meta)
            if fid == "fldTplStatus":
                injected_fields.append({"field_id": "fldExtraDupStatus", "field_name": "Status", "type": 1})
        fields_by_tid[work_items_tid] = injected_fields

        env = {
            "FEISHU_APP_ID": "cli_dup_e2e",
            "FEISHU_APP_SECRET": "sec_dup_e2e_secret",
            "FEISHU_APP_SECRET_OP_REF": "",
            "BITABLE_APP_TOKEN": app_token,
            "BITABLE_BINDINGS_PATH": "",
            "BITABLE_IS_SYNTHETIC": "false",
            "FEISHU_API_BASE_URL": "https://open.feishu.cn/open-apis",
        }

        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"

            val_transport = _ScriptedFeishuTransport(
                app_token=app_token,
                fields_by_table_id=fields_by_tid,
                records_by_table_id=records_by_tid,
            )
            with mock.patch.dict(os.environ, env, clear=False):
                val_code, val_out = _capture_main(
                    ["--lake-root", str(lake_root), "validate-source", "--source", "feishu-bitable"],
                    http_transport=val_transport,
                )
            self.assertEqual(val_code, 0, msg=json.dumps(val_out, ensure_ascii=False))
            self.assertTrue(val_out["ok"])
            self.assertTrue(val_out["schema_validation"]["passed"])
            dup_warnings = [
                w for w in val_out["schema_validation"]["warnings"] if w["code"] == "duplicate_live_field_name"
            ]
            self.assertEqual(
                {w["field_id"] for w in dup_warnings},
                {"fldTplDepartment", "fldTplCategory", "fldTplStatus"},
            )
            self.assertEqual(sum(1 for _, p, _ in val_transport.calls if p.endswith("/records/search")), 0)
            self.assertFalse(lake_root.exists())

            run_transport = _ScriptedFeishuTransport(
                app_token=app_token,
                fields_by_table_id=fields_by_tid,
                records_by_table_id=records_by_tid,
            )
            with mock.patch.dict(os.environ, env, clear=False):
                run_code, run_out = _capture_main(
                    [
                        "--lake-root",
                        str(lake_root),
                        "run-local",
                        "--source",
                        "feishu-bitable",
                        "--dry-run",
                    ],
                    http_transport=run_transport,
                )
            self.assertEqual(run_code, 0, msg=json.dumps(run_out, ensure_ascii=False))
            self.assertTrue(run_out["ok"])
            self.assertTrue(run_out["gates_passed"])
            self.assertTrue(run_out["schema_validation"]["passed"])
            run_dup_warnings = [
                w for w in run_out["schema_validation"]["warnings"] if w["code"] == "duplicate_live_field_name"
            ]
            self.assertEqual(
                {w["field_id"] for w in run_dup_warnings},
                {"fldTplDepartment", "fldTplCategory", "fldTplStatus"},
            )
            self.assertFalse(lake_root.exists())

    def test_duplicate_bound_live_field_name_fails_closed_in_validate_and_run_local(self) -> None:
        app_token = "app_live_bound_dup_001"
        _, fields_bad, records_bad = _build_fixtures(
            app_token_override=app_token,
            renamed_fields={("work_items", "fldTplCategory"): "Department"},
        )
        env = {
            "FEISHU_APP_ID": "cli_bound_dup",
            "FEISHU_APP_SECRET": "sec_bound_dup_secret",
            "FEISHU_APP_SECRET_OP_REF": "",
            "BITABLE_APP_TOKEN": app_token,
            "BITABLE_BINDINGS_PATH": "",
            "BITABLE_IS_SYNTHETIC": "false",
            "FEISHU_API_BASE_URL": "https://open.feishu.cn/open-apis",
        }

        with tempfile.TemporaryDirectory() as tmp:
            lake_root = Path(tmp) / "lake"

            val_transport = _ScriptedFeishuTransport(
                app_token=app_token,
                fields_by_table_id=fields_bad,
                records_by_table_id=records_bad,
            )
            with mock.patch.dict(os.environ, env, clear=False):
                val_code, val_out = _capture_main(
                    ["--lake-root", str(lake_root), "validate-source", "--source", "feishu-bitable"],
                    http_transport=val_transport,
                )
            self.assertEqual(val_code, 1)
            self.assertFalse(val_out["ok"])
            self.assertFalse(val_out["schema_validation"]["passed"])
            self.assertEqual(val_out["schema_validation"]["violation_count"], 2)
            self.assertEqual(
                {(v["field_id"], v["code"]) for v in val_out["schema_validation"]["violations"]},
                {
                    ("fldTplDepartment", "duplicate_bound_field_name"),
                    ("fldTplCategory", "duplicate_bound_field_name"),
                },
            )
            self.assertEqual(sum(1 for _, p, _ in val_transport.calls if p.endswith("/records/search")), 0)
            self.assertFalse(lake_root.exists())

            run_transport = _ScriptedFeishuTransport(
                app_token=app_token,
                fields_by_table_id=fields_bad,
                records_by_table_id=records_bad,
            )
            with mock.patch.dict(os.environ, env, clear=False):
                run_code, run_out = _capture_main(
                    [
                        "--lake-root",
                        str(lake_root),
                        "run-local",
                        "--source",
                        "feishu-bitable",
                        "--version",
                        "v-bound-dup-fail",
                    ],
                    http_transport=run_transport,
                )
            self.assertEqual(run_code, 1)
            self.assertFalse(run_out["ok"])
            self.assertFalse(run_out["gates_passed"])
            self.assertEqual(run_out["schema_validation"]["violation_count"], 2)
            self.assertEqual(
                {v["code"] for v in run_out["schema_validation"]["violations"]},
                {"duplicate_bound_field_name"},
            )
            self.assertFalse((lake_root / "template-demo" / "lake" / "v=v-bound-dup-fail").exists())
            self.assertFalse((lake_root / "template-demo" / "current-pointer.json").exists())

            dry_lake_root = Path(tmp) / "lake_dry"
            dry_transport = _ScriptedFeishuTransport(
                app_token=app_token,
                fields_by_table_id=fields_bad,
                records_by_table_id=records_bad,
            )
            with mock.patch.dict(os.environ, env, clear=False):
                dry_code, dry_out = _capture_main(
                    [
                        "--lake-root",
                        str(dry_lake_root),
                        "run-local",
                        "--source",
                        "feishu-bitable",
                        "--dry-run",
                    ],
                    http_transport=dry_transport,
                )
            self.assertEqual(dry_code, 1)
            self.assertFalse(dry_out["ok"])
            self.assertFalse(dry_out["gates_passed"])
            self.assertFalse(dry_lake_root.exists())


if __name__ == "__main__":
    unittest.main()
