from __future__ import annotations

import base64
import hashlib
import hmac
import http.server
import json
import random
import re
import tempfile
import threading
import unittest
import urllib.parse
from pathlib import Path
from typing import Any, Literal, Mapping, Sequence

from local_bi_etl_core import (
    DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
    MAX_EDGE_SIGNATURE_TTL_SECONDS,
    MIN_EDGE_SECRET_BYTES,
    AdsResult,
    BitableSchemaSpec,
    DailyBatchOrchestrator,
    DwdResult,
    EdgeSlicePathStyle,
    FileControlPlanePointerStore,
    FileSchedulerStore,
    FileWarmupLedgerStore,
    GateOutcome,
    InMemoryAlertNotifier,
    InMemoryWarmupTransport,
    LakeContext,
    QualityGate,
    REGIONAL_POP_PRESETS,
    ReportPayload,
    ThreeTierWarmupOrchestrator,
    UrllibWarmupTransport,
    WarmupConfig,
    WarmupDomainPack,
    WarmupHttpResponse,
    WarmupSliceTierSpec,
    WarmupTier,
    build_search_doc,
    derive_edge_signing_key,
    parse_edge_slice_path,
    resolve_edge_regions,
    resolve_region_group,
    sanitize_signed_url,
    sign_edge_slice_url,
    validate_etl_domain_pack,
    verify_edge_slice_signature,
)


def _independent_hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int = 32) -> bytes:
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    okm = bytearray()
    prev = b""
    counter = 1
    while len(okm) < length:
        prev = hmac.new(prk, prev + info + bytes([counter]), hashlib.sha256).digest()
        okm.extend(prev)
        counter += 1
    return bytes(okm[:length])


def _write_generic_schema(root: Path, *, table_slug: str = "items") -> Path:
    schema_path = root / "bitable-schema.json"
    schema_path.write_text(
        json.dumps(
            {
                "bases": [
                    {
                        "base_id": "app_generic_001",
                        "tables": [{"table_slug": table_slug, "table_id": "tbl_generic_001"}],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    return schema_path


def _write_generic_source(src_dir: Path) -> None:
    src_dir.mkdir(parents=True, exist_ok=True)
    records = [
        {
            "source_id": f"REC-{idx:03d}",
            "fields": {
                "source_id": f"REC-{idx:03d}",
                "dept": "DEPT_A" if idx % 2 == 0 else "DEPT_B",
                "metric_val": 100.0 + idx,
                "biz_date": "2026-12-10",
            },
        }
        for idx in range(1, 7)
    ]
    (src_dir / "items.json").write_text(
        json.dumps({"table_slug": "items", "records": records}),
        encoding="utf-8",
    )


class _GenericWarmupPack:
    domain_id = "generic-ops"
    lake_artifacts: Sequence[str] = (
        "ads/summary_cube",
        "ads/board_view",
        "ads/milestone_cal",
        "ads/daily_stream",
        "dwd/active_rows",
    )
    prewarm_slices: Sequence[str] = ("summary_cube", "board_view")

    def __init__(
        self,
        schema_path: Path,
        *,
        tiers: Sequence[WarmupSliceTierSpec] | None = None,
        fail_gate: bool = False,
    ) -> None:
        self.bitable_schema = BitableSchemaSpec(schema_path=str(schema_path))
        self._fail_gate = fail_gate
        self._tiers = (
            tuple(tiers)
            if tiers is not None
            else (
                WarmupSliceTierSpec("summary_cube", tier=1, priority=1, artifact="ads/summary_cube.parquet", edge_cacheable=True, formats=("parquet", "json")),
                WarmupSliceTierSpec("board_view", tier=1, priority=2, artifact="ads/board_view.parquet", edge_cacheable=True, formats=("parquet",)),
                WarmupSliceTierSpec("milestone_cal", tier=2, priority=1, artifact="ads/milestone_cal.parquet", edge_cacheable=True, formats=("parquet",)),
                WarmupSliceTierSpec("daily_stream", tier=2, priority=2, artifact="ads/daily_stream.parquet", edge_cacheable=False, formats=("parquet",)),
                WarmupSliceTierSpec("detail_view_a", tier=3, priority=1, artifact="dwd/active_rows.parquet", edge_cacheable=False, formats=("parquet",)),
                WarmupSliceTierSpec("detail_view_b", tier=3, priority=2, artifact="dwd/active_rows.parquet", edge_cacheable=False, formats=("parquet",)),
            )
        )

    def get_warmup_tiers(self) -> Sequence[WarmupSliceTierSpec]:
        return self._tiers

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        rows = []
        for rec in ctx.source_tables.get("items", []):
            fields = rec.get("fields", rec)
            rows.append(
                {
                    "source_id": str(fields["source_id"]),
                    "attribution_dept": str(fields["dept"]),
                    "metric_val": float(fields["metric_val"]),
                    "biz_date": str(fields["biz_date"]),
                    "is_synthetic": ctx.is_synthetic,
                    "_search_doc": build_search_doc([fields["source_id"], fields["dept"], fields["metric_val"]]),
                }
            )
        return DwdResult(active_rows=rows, excluded_rows=[])

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        assert ctx.dwd_result is not None
        summary = [
            {
                "dept": r["attribution_dept"],
                "metric_val": r["metric_val"],
                "is_synthetic": ctx.is_synthetic,
            }
            for r in ctx.dwd_result.active_rows
        ]
        return AdsResult(
            artifacts={
                "ads/summary_cube": summary,
                "ads/board_view": summary,
                "ads/milestone_cal": summary,
                "ads/daily_stream": summary,
            }
        )

    def get_quality_gates(self) -> Sequence[QualityGate]:
        fail = self._fail_gate

        class _CheckGate:
            gate_name = "generic_blocking_check"
            stage = "post_transform"
            severity = "blocking"

            def evaluate(self, ctx: Any) -> GateOutcome:
                return GateOutcome(
                    gate_name=self.gate_name,
                    passed=not fail,
                    detail="forced block" if fail else "ok",
                    stage="post_transform",
                    severity="blocking",
                )

        return (_CheckGate(),)

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> Sequence[ReportPayload]:
        return (
            ReportPayload(
                target_key="DEPT_A",
                title=f"Generic Daily {report_date}",
                summary={"rows": len(ctx.dwd_result.active_rows) if ctx.dwd_result else 0},
                report_date=report_date,
                data_cutoff_date=report_date,
                is_synthetic=ctx.is_synthetic,
                rendered_zh="ok",
                rendered_en="ok",
            ),
        )


def _snapshot_tree(root: Path) -> dict[str, str]:
    if not root.exists():
        return {}
    snap: dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_dir():
            snap[rel + "/"] = "<dir>"
        else:
            snap[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return snap


class EdgeSignatureTests(unittest.TestCase):
    def test_hkdf_and_hmac_parity_with_independent_rfc5869_calculation(self) -> None:
        self.assertEqual(DEFAULT_EDGE_SIGNATURE_TTL_SECONDS, 300)
        self.assertEqual(MAX_EDGE_SIGNATURE_TTL_SECONDS, 900)
        self.assertEqual(MIN_EDGE_SECRET_BYTES, 32)

        session_secret = "synthetic-session-secret-0123456789abcdef"
        derived = derive_edge_signing_key(session_secret)
        expected_key = _independent_hkdf_sha256(
            session_secret.encode("utf-8"),
            b"local-bi:edge-sig:v1",
            b"hmac-sha256-url-signing",
            32,
        )
        self.assertEqual(derived, expected_key)
        self.assertEqual(len(derived), 32)

        explicit_raw = "  explicit-edge-secret-key-at-least-32-bytes  "
        self.assertEqual(
            derive_edge_signing_key(session_secret, explicit_raw),
            explicit_raw.strip().encode("utf-8"),
        )
        with self.assertRaises(ValueError):
            derive_edge_signing_key(session_secret, "too-short-secret")
        with self.assertRaises(ValueError):
            derive_edge_signing_key("")

        now_sec = 1765364400
        signed_vp = sign_edge_slice_url(
            "generic-ops",
            "20261210-190000",
            "ads/summary_cube.parquet",
            2,
            "edge-warmup",
            300,
            derived,
            now_sec=now_sec,
            path_style="version_prefix",
        )
        exp = now_sec + 300
        canonical = "v1\ngeneric-ops\n20261210-190000\nads/summary_cube.parquet\n2\n" + str(exp) + "\nedge-warmup"
        expected_sig = (
            base64.urlsafe_b64encode(
                hmac.new(derived, canonical.encode("utf-8"), hashlib.sha256).digest()
            )
            .rstrip(b"=")
            .decode("ascii")
        )
        self.assertEqual(
            signed_vp.url,
            f"/slices/v=20261210-190000/generic-ops/ads/summary_cube.parquet?exp={exp}&ep=2&ph=edge-warmup&sig={expected_sig}",
        )
        self.assertEqual(signed_vp.expires_at_sec, exp)

        signed_df = sign_edge_slice_url(
            "generic-ops",
            "20261210-190000",
            "ads/summary_cube.parquet",
            2,
            "edge-warmup",
            300,
            derived,
            now_sec=now_sec,
            path_style="domain_first",
        )
        self.assertEqual(
            signed_df.url,
            f"/slices/generic-ops/20261210-190000/ads/summary_cube.parquet?exp={exp}&ep=2&ph=edge-warmup&sig={expected_sig}",
        )

        sanitized = sanitize_signed_url(f"https://edge.example.com{signed_vp.url}")
        self.assertNotIn(expected_sig, sanitized)
        self.assertIn("sig=[REDACTED]", sanitized)
        self.assertIn("/slices/v=20261210-190000/generic-ops/ads/summary_cube.parquet", sanitized)

    def test_verify_edge_slice_signature_enforces_security_boundaries(self) -> None:
        key = derive_edge_signing_key("synthetic-session-secret-0123456789abcdef")
        now_sec = 1765364400
        signed = sign_edge_slice_url(
            "generic-ops",
            "v-20261210",
            "ads/summary_cube.parquet",
            3,
            "perm-a",
            300,
            key,
            now_sec=now_sec,
        )

        ok_res = verify_edge_slice_signature(
            "generic-ops",
            "v-20261210",
            "ads/summary_cube.parquet",
            signed.url,
            current_security_epoch=3,
            kill_switch_active=False,
            signing_key=key,
            now_sec=now_sec + 10,
        )
        self.assertTrue(ok_res.ok)
        self.assertEqual(ok_res.status_code, 200)
        self.assertEqual(ok_res.ep, 3)

        ks_res = verify_edge_slice_signature(
            "generic-ops",
            "v-20261210",
            "ads/summary_cube.parquet",
            signed.url,
            current_security_epoch=3,
            kill_switch_active=True,
            signing_key=key,
            now_sec=now_sec + 10,
        )
        self.assertFalse(ks_res.ok)
        self.assertEqual(ks_res.code, "KILL_SWITCH_ACTIVE")
        self.assertEqual(ks_res.action, "PURGE_LOCAL_CACHE")

        ep_res = verify_edge_slice_signature(
            "generic-ops",
            "v-20261210",
            "ads/summary_cube.parquet",
            signed.url,
            current_security_epoch=4,
            signing_key=key,
            now_sec=now_sec + 10,
        )
        self.assertFalse(ep_res.ok)
        self.assertEqual(ep_res.code, "SESSION_REVOKED")
        self.assertEqual(ep_res.action, "PURGE_LOCAL_CACHE")

        exp_res = verify_edge_slice_signature(
            "generic-ops",
            "v-20261210",
            "ads/summary_cube.parquet",
            signed.url,
            current_security_epoch=3,
            signing_key=key,
            now_sec=now_sec + 300,
        )
        self.assertFalse(exp_res.ok)
        self.assertEqual(exp_res.code, "EDGE_SIGNATURE_EXPIRED")

        excessive_ttl_res = verify_edge_slice_signature(
            "generic-ops",
            "v-20261210",
            "ads/summary_cube.parquet",
            signed.url,
            current_security_epoch=3,
            signing_key=key,
            now_sec=now_sec - 700,
        )
        self.assertFalse(excessive_ttl_res.ok)
        self.assertEqual(excessive_ttl_res.code, "EDGE_SIGNATURE_EXPIRED")

        dup_res = verify_edge_slice_signature(
            "generic-ops",
            "v-20261210",
            "ads/summary_cube.parquet",
            signed.url + "&exp=9999999999",
            current_security_epoch=3,
            signing_key=key,
            now_sec=now_sec,
        )
        self.assertFalse(dup_res.ok)
        self.assertEqual(dup_res.reason, "missing_or_duplicate_params")

        ver_mismatch = verify_edge_slice_signature(
            "generic-ops",
            "v-20261211",
            "ads/summary_cube.parquet",
            signed.url,
            current_security_epoch=3,
            signing_key=key,
            now_sec=now_sec,
        )
        self.assertFalse(ver_mismatch.ok)
        self.assertEqual(ver_mismatch.code, "EDGE_SIGNATURE_INVALID")

        for bad_ttl in (0, -1, 901):
            with self.assertRaises(ValueError):
                sign_edge_slice_url("generic-ops", "v1", "ads/a.parquet", 1, "ph", bad_ttl, key)
        for bad_art in ("../secret", "ads/../a.parquet", "/ads/a.parquet", "ads\\a.parquet", "ads/a\x00.parquet", "uninitialized"):
            with self.assertRaises(ValueError):
                sign_edge_slice_url("generic-ops", "v1", bad_art, 1, "ph", 300, key)
        for bad_ver in ("uninitialized", "..", "v1/v2"):
            with self.assertRaises(ValueError):
                sign_edge_slice_url("generic-ops", bad_ver, "ads/a.parquet", 1, "ph", 300, key)
        for bad_raw_path in (
            "/slices/v=v1/generic-ops/%2e%2e/secret",
            "/slices/v=uninitialized/generic-ops/ads/a.parquet",
            "/slices/generic-ops/v1/v=v2/ads/a.parquet",
        ):
            with self.assertRaises(ValueError):
                parse_edge_slice_path(bad_raw_path)


class SpiWarmupValidationTests(unittest.TestCase):
    def test_spi_validator_validates_pack_warmup_tiers_and_manifest_warmup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            schema_path = _write_generic_schema(Path(tmp))
            pack = _GenericWarmupPack(
                schema_path,
                tiers=(
                    WarmupSliceTierSpec("summary_cube", tier=1, priority=1, artifact="ads/summary_cube.parquet", edge_cacheable=True, formats=("parquet", "json")),
                    WarmupSliceTierSpec("board_view", tier=2, priority=1, artifact="ads/board_view.parquet", edge_cacheable=False, formats=("parquet",)),
                ),
            )
            self.assertIsInstance(pack, WarmupDomainPack)
            good_manifest = {
                "domainId": "generic-ops",
                "slices": ["summary_cube", "board_view"],
                "warmup": {
                    "schemaVersion": 1,
                    "defaultConcurrency": 4,
                    "defaultRetryAttempts": 2,
                    "tiers": [
                        {"slice": "summary_cube", "tier": 1, "priority": 1, "artifact": "ads/summary_cube.parquet", "edgeCacheable": True, "formats": ["parquet", "json"]},
                        {"slice": "board_view", "tier": 2, "priority": 1, "artifact": "ads/board_view.parquet", "edgeCacheable": False, "formats": ["parquet"]},
                    ],
                },
            }
            res_ok = validate_etl_domain_pack(pack, manifest=good_manifest, forbid_legacy_reconcile=True)
            self.assertTrue(res_ok.ok, res_ok.to_dict())

            bad_pack = _GenericWarmupPack(
                schema_path,
                tiers=(
                    WarmupSliceTierSpec("summary_cube", tier=4, priority=0, artifact="../bad.parquet", edge_cacheable=True, formats=("csv",)),  # type: ignore[arg-type]
                    WarmupSliceTierSpec("summary_cube", tier=1, priority=1, artifact="ads/ok.parquet"),
                ),
            )
            bad_manifest = {
                "domainId": "generic-ops",
                "slices": ["board_view"],
                "warmup": {
                    "schemaVersion": 2,
                    "tiers": [
                        {"slice": "undeclared_slice", "tier": 9, "priority": 0, "artifact": "/abs/x", "edgeCacheable": "yes", "formats": []},
                    ],
                },
            }
            res_bad = validate_etl_domain_pack(bad_pack, manifest=bad_manifest)
            self.assertFalse(res_bad.ok)
            codes = {i.code for i in res_bad.issues}
            self.assertIn("ETL_INVALID_WARMUP_TIER", codes)
            self.assertIn("ETL_INVALID_WARMUP_PRIORITY", codes)
            self.assertIn("ETL_UNSAFE_WARMUP_ARTIFACT", codes)
            self.assertIn("ETL_INVALID_WARMUP_FORMATS", codes)
            self.assertIn("ETL_DUPLICATE_WARMUP_SLICE", codes)
            self.assertIn("ETL_WARMUP_SLICE_UNDECLARED", codes)
            self.assertIn("ETL_MANIFEST_INVALID_WARMUP_SCHEMA_VERSION", codes)
            self.assertIn("ETL_MANIFEST_WARMUP_SLICE_UNDECLARED", codes)
            self.assertIn("ETL_MANIFEST_INVALID_WARMUP_TIER", codes)
            self.assertIn("ETL_MANIFEST_INVALID_WARMUP_PRIORITY", codes)
            self.assertIn("ETL_MANIFEST_UNSAFE_WARMUP_ARTIFACT", codes)
            self.assertIn("ETL_MANIFEST_INVALID_WARMUP_EDGE_CACHEABLE", codes)
            self.assertIn("ETL_MANIFEST_INVALID_WARMUP_FORMATS", codes)


class ThreeTierWarmupOrchestratorTests(unittest.TestCase):
    def test_config_validation_fail_closed(self) -> None:
        key = derive_edge_signing_key("synthetic-session-secret-0123456789abcdef")
        cfg_loop = WarmupConfig(base_url="http://127.0.0.1:8080", signing_key=key)
        self.assertEqual(cfg_loop.base_url, "http://127.0.0.1:8080")
        self.assertNotIn("signing_key", cfg_loop.to_dict())

        with self.assertRaises(ValueError):
            WarmupConfig(base_url="http://edge.example.com", signing_key=key)
        with self.assertRaises(ValueError):
            WarmupConfig(base_url="https://user:pass@edge.example.com", signing_key=key)
        with self.assertRaises(ValueError):
            WarmupConfig(base_url="https://edge.example.com", signature_ttl_seconds=901, signing_key=key)
        with self.assertRaises(ValueError):
            WarmupConfig(base_url="https://edge.example.com", max_concurrency=0, signing_key=key)
        with self.assertRaises(ValueError):
            WarmupConfig(base_url="https://edge.example.com", signing_key=b"short")

    def test_strict_tier_barrier_concurrency_dedup_and_non_edge_skip(self) -> None:
        key = derive_edge_signing_key("synthetic-session-secret-0123456789abcdef")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_generic_schema(root)
            tiers = (
                WarmupSliceTierSpec("t1_a", tier=1, priority=1, artifact="ads/t1_a.parquet", edge_cacheable=True, formats=("parquet",)),
                WarmupSliceTierSpec("t1_b", tier=1, priority=2, artifact="ads/t1_b.parquet", edge_cacheable=True, formats=("parquet",)),
                WarmupSliceTierSpec("t2_a", tier=2, priority=1, artifact="ads/t2_a.parquet", edge_cacheable=True, formats=("parquet",)),
                WarmupSliceTierSpec("t2_skip", tier=2, priority=2, artifact="ads/t2_skip.parquet", edge_cacheable=False, formats=("parquet",)),
                WarmupSliceTierSpec("t3_dup1", tier=3, priority=1, artifact="dwd/active_rows.parquet", edge_cacheable=True, formats=("parquet",)),
                WarmupSliceTierSpec("t3_dup2", tier=3, priority=2, artifact="dwd/active_rows.parquet", edge_cacheable=True, formats=("parquet",)),
            )
            pack = _GenericWarmupPack(schema_path, tiers=tiers)

            tier1_barrier = threading.Barrier(2, timeout=2.0)
            events: list[tuple[str, str]] = []
            events_lock = threading.Lock()

            def _on_req(method: str, url: str, headers: Mapping[str, str]) -> None:
                del method, url
                tier_hdr = headers["X-Warmup-Tier"]
                slice_hdr = headers["X-Warmup-Slice"]
                with events_lock:
                    events.append(("start", f"T{tier_hdr}:{slice_hdr}"))
                if tier_hdr == "1":
                    tier1_barrier.wait()

            transport = InMemoryWarmupTransport(on_request=_on_req)
            cfg = WarmupConfig(
                base_url="https://edge.example.com",
                max_concurrency=2,
                signing_key=key,
                edge_only=True,
            )
            orch = ThreeTierWarmupOrchestrator(
                pack,
                cfg,
                transport=transport,
                lake_root=root / "lake",
                sleep_fn=lambda _: None,
            )
            receipt = orch.run_warmup(data_version="20261210-190000")

            self.assertTrue(receipt.ok)
            self.assertEqual(receipt.total_planned, 5)
            self.assertEqual(receipt.total_succeeded, 4)
            self.assertEqual(receipt.total_failed, 0)
            self.assertEqual(receipt.total_skipped, 1)
            self.assertEqual(receipt.max_observed_concurrency, 2)
            self.assertEqual(transport.max_observed_concurrency, 2)

            tiers_called = [int(c["headers"]["X-Warmup-Tier"]) for c in transport.calls]
            self.assertEqual(tiers_called, [1, 1, 2, 3])
            t1_calls = [c for c in transport.calls if c["headers"]["X-Warmup-Tier"] == "1"]
            t2_calls = [c for c in transport.calls if c["headers"]["X-Warmup-Tier"] == "2"]
            t3_calls = [c for c in transport.calls if c["headers"]["X-Warmup-Tier"] == "3"]
            self.assertLessEqual(
                max(c["completed_at_monotonic"] for c in t1_calls),
                min(c["started_at_monotonic"] for c in t2_calls),
            )
            self.assertLessEqual(
                max(c["completed_at_monotonic"] for c in t2_calls),
                min(c["started_at_monotonic"] for c in t3_calls),
            )

            for call in transport.calls:
                lower_hdrs = {k.lower() for k in call["headers"]}
                self.assertNotIn("cookie", lower_hdrs)
                self.assertNotIn("authorization", lower_hdrs)
                parsed_path = parse_edge_slice_path(call["path"])
                ver = verify_edge_slice_signature(
                    parsed_path.domain_id,
                    parsed_path.data_version,
                    parsed_path.artifact_path,
                    call["url"],
                    current_security_epoch=1,
                    signing_key=key,
                )
                self.assertTrue(ver.ok, ver)

            by_slice = {r.slice_name: r for r in receipt.receipts}
            self.assertEqual(by_slice["t2_skip"].status, "SKIPPED")
            self.assertEqual(by_slice["t2_skip"].reason, "non_edge_cacheable")
            self.assertIn("t3_dup1", by_slice)
            self.assertNotIn("t3_dup2", by_slice)

            ledger_file = root / "lake" / "_scheduler" / "warmup" / "generic-ops" / "20261210-190000.json"
            self.assertTrue(ledger_file.is_file())
            self.assertIn("sig=[REDACTED]", ledger_file.read_text(encoding="utf-8"))

    def test_retries_backoff_partial_failure_idempotency_and_dry_run(self) -> None:
        key = derive_edge_signing_key("synthetic-session-secret-0123456789abcdef")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_generic_schema(root)
            tiers = (
                WarmupSliceTierSpec("s_retry", tier=1, priority=1, artifact="ads/s_retry.parquet", edge_cacheable=True, formats=("parquet",)),
                WarmupSliceTierSpec("s_403", tier=2, priority=1, artifact="ads/s_403.parquet", edge_cacheable=True, formats=("parquet",)),
                WarmupSliceTierSpec("s_ok", tier=3, priority=1, artifact="ads/s_ok.parquet", edge_cacheable=True, formats=("parquet",)),
            )
            pack = _GenericWarmupPack(schema_path, tiers=tiers)
            lake_root = root / "lake"

            sleep_calls: list[float] = []
            cfg = WarmupConfig(
                base_url="https://edge.example.com",
                max_concurrency=1,
                max_retries=2,
                base_backoff_seconds=0.1,
                signing_key=key,
            )

            dry_transport = InMemoryWarmupTransport()
            dry_orch = ThreeTierWarmupOrchestrator(
                pack,
                WarmupConfig(base_url="https://edge.example.com", signing_key=None),
                transport=dry_transport,
                lake_root=lake_root,
                sleep_fn=sleep_calls.append,
            )
            dry_receipt = dry_orch.run_warmup(data_version="v-dry", dry_run=True)
            self.assertTrue(dry_receipt.ok)
            self.assertTrue(dry_receipt.dry_run)
            self.assertEqual(dry_receipt.total_planned, 3)
            self.assertEqual(len(dry_transport.calls), 0)
            self.assertEqual(_snapshot_tree(lake_root), {})

            transport = InMemoryWarmupTransport(
                scripted={
                    "s_retry.parquet": [
                        WarmupHttpResponse(503, error="edge busy"),
                        WarmupHttpResponse(429, error="rate limited"),
                        WarmupHttpResponse(200, byte_size=512, cache_status="HIT"),
                    ],
                    "s_403.parquet": [
                        WarmupHttpResponse(403, error="forbidden"),
                    ],
                }
            )
            orch = ThreeTierWarmupOrchestrator(
                pack,
                cfg,
                transport=transport,
                lake_root=lake_root,
                sleep_fn=sleep_calls.append,
            )
            partial = orch.run_warmup(data_version="v-part")
            self.assertFalse(partial.ok)
            self.assertEqual(partial.total_succeeded, 2)
            self.assertEqual(partial.total_failed, 1)
            by_slice = {r.slice_name: r for r in partial.receipts}
            self.assertEqual(by_slice["s_retry"].status, "SUCCEEDED")
            self.assertEqual(by_slice["s_retry"].attempts, 3)
            self.assertEqual(by_slice["s_403"].status, "FAILED")
            self.assertEqual(by_slice["s_403"].attempts, 1)
            self.assertEqual(sleep_calls, [0.1, 0.2])

            ok_transport = InMemoryWarmupTransport()
            ok_orch = ThreeTierWarmupOrchestrator(
                pack,
                cfg,
                transport=ok_transport,
                lake_root=lake_root,
                sleep_fn=lambda _: None,
            )
            r1 = ok_orch.run_warmup(data_version="v-ok")
            self.assertTrue(r1.ok)
            self.assertFalse(r1.skipped_duplicate)
            self.assertEqual(len(ok_transport.calls), 3)

            r2 = ok_orch.run_warmup(data_version="v-ok")
            self.assertTrue(r2.ok)
            self.assertTrue(r2.skipped_duplicate)
            self.assertEqual(r2.total_skipped, 3)
            self.assertEqual(len(ok_transport.calls), 3)

            r3 = ok_orch.run_warmup(data_version="v-ok", force=True)
            self.assertTrue(r3.ok)
            self.assertFalse(r3.skipped_duplicate)
            self.assertTrue(r3.forced)
            self.assertEqual(len(ok_transport.calls), 6)

    def test_urllib_transport_loopback_e2e_verifies_real_http_get_and_head(self) -> None:
        key = derive_edge_signing_key("synthetic-session-secret-0123456789abcdef")
        seen_requests: list[dict[str, Any]] = []

        class _EdgeHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                self._handle("GET")

            def do_HEAD(self) -> None:
                self._handle("HEAD")

            def _handle(self, method: str) -> None:
                parsed = urllib.parse.urlsplit(self.path)
                sliced = parse_edge_slice_path(parsed.path)
                ver = verify_edge_slice_signature(
                    sliced.domain_id,
                    sliced.data_version,
                    sliced.artifact_path,
                    self.path,
                    current_security_epoch=1,
                    signing_key=key,
                )
                seen_requests.append(
                    {
                        "method": method,
                        "path": parsed.path,
                        "cookie": self.headers.get("Cookie"),
                        "authorization": self.headers.get("Authorization"),
                        "verified": ver.ok,
                    }
                )
                payload = b'{"rows":[]}'
                self.send_response(200 if ver.ok else 403)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("X-DCDN-Cache-Policy", "EDGE_WARMED")
                self.end_headers()
                if method == "GET":
                    self.wfile.write(payload)

            def log_message(self, format: str, *args: Any) -> None:
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _EdgeHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            with tempfile.TemporaryDirectory() as tmp:
                schema_path = _write_generic_schema(Path(tmp))
                pack = _GenericWarmupPack(
                    schema_path,
                    tiers=(
                        WarmupSliceTierSpec("summary_cube", tier=1, priority=1, artifact="ads/summary_cube.parquet", edge_cacheable=True, formats=("parquet",)),
                    ),
                )
                http_methods: tuple[Literal["GET", "HEAD"], ...] = ("GET", "HEAD")
                for http_method in http_methods:
                    cfg = WarmupConfig(
                        base_url=f"http://127.0.0.1:{port}",
                        http_method=http_method,
                        signing_key=key,
                    )
                    orch = ThreeTierWarmupOrchestrator(
                        pack,
                        cfg,
                        transport=UrllibWarmupTransport(),
                    )
                    receipt = orch.run_warmup(data_version=f"v-{http_method.lower()}")
                    self.assertTrue(receipt.ok, receipt)
                    self.assertEqual(receipt.receipts[0].cache_status, "EDGE_WARMED")

            self.assertEqual(len(seen_requests), 2)
            self.assertTrue(all(r["verified"] for r in seen_requests))
            self.assertTrue(all(r["cookie"] is None and r["authorization"] is None for r in seen_requests))
        finally:
            server.shutdown()
            server.server_close()

    def test_seeded_property_invariants_across_160_trials(self) -> None:
        rng = random.Random(0xC1500001)
        key = derive_edge_signing_key("synthetic-session-secret-0123456789abcdef")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_generic_schema(root)

            for trial in range(160):
                n_slices = rng.randint(1, 10)
                tiers: list[WarmupSliceTierSpec] = []
                scripted: dict[str, list[WarmupHttpResponse]] = {}
                tier_choices: tuple[WarmupTier, ...] = (1, 2, 3)
                path_style_choices: tuple[EdgeSlicePathStyle, ...] = ("version_prefix", "domain_first")
                for idx in range(n_slices):
                    tier = rng.choice(tier_choices)
                    prio = rng.randint(1, 4)
                    edge_cacheable = rng.choice((True, False))
                    fmts = rng.choice((("parquet",), ("json",), ("parquet", "json")))
                    art = f"ads/slice_{idx}.parquet"
                    tiers.append(
                        WarmupSliceTierSpec(
                            slice_name=f"slice_{idx}",
                            tier=tier,
                            priority=prio,
                            artifact=art,
                            edge_cacheable=edge_cacheable,
                            formats=fmts,
                        )
                    )
                    outcome_kind = rng.choice(("ok", "ok", "ok", "retry_ok", "fail_403"))
                    if outcome_kind == "retry_ok":
                        scripted[f"slice_{idx}"] = [WarmupHttpResponse(503), WarmupHttpResponse(200)]
                    elif outcome_kind == "fail_403":
                        scripted[f"slice_{idx}"] = [WarmupHttpResponse(403)]

                max_conc = rng.randint(1, 4)
                edge_only = rng.choice((True, False))
                dry_run = rng.choice((True, False))
                path_style = rng.choice(path_style_choices)
                regions = ("default",) if rng.random() < 0.7 else ("cn-east", "cn-north")

                pack = _GenericWarmupPack(schema_path, tiers=tiers)
                transport = InMemoryWarmupTransport(scripted=scripted)
                trial_lake = root / f"trial_{trial}"
                cfg = WarmupConfig(
                    base_url="https://edge.example.com",
                    edge_regions=regions,
                    max_concurrency=max_conc,
                    max_retries=1,
                    base_backoff_seconds=0.0,
                    path_style=path_style,
                    signing_key=key,
                    edge_only=edge_only,
                )
                orch = ThreeTierWarmupOrchestrator(
                    pack,
                    cfg,
                    transport=transport,
                    lake_root=trial_lake,
                    sleep_fn=lambda _: None,
                )
                data_ver = f"v-prop-{trial}"
                receipt = orch.run_warmup(data_version=data_ver, dry_run=dry_run)

                self.assertEqual(receipt.total_planned, len(receipt.receipts))
                self.assertLessEqual(receipt.max_observed_concurrency, max_conc)
                self.assertLessEqual(transport.max_observed_concurrency, max_conc)
                serialized_receipt = json.dumps(receipt.to_dict())
                self.assertIsNone(re.search(r"sig=(?!\[REDACTED\])", serialized_receipt))

                if dry_run:
                    self.assertTrue(receipt.ok)
                    self.assertEqual(len(transport.calls), 0)
                    self.assertEqual(_snapshot_tree(trial_lake), {})
                    self.assertEqual(receipt.total_succeeded, 0)
                    self.assertEqual(receipt.total_failed, 0)
                else:
                    self.assertEqual(
                        receipt.total_succeeded + receipt.total_failed + receipt.total_skipped,
                        receipt.total_planned,
                    )
                    by_tier: dict[int, list[dict[str, Any]]] = {1: [], 2: [], 3: []}
                    for call in transport.calls:
                        by_tier[int(call["headers"]["X-Warmup-Tier"])].append(call)
                    for t_low, t_high in ((1, 2), (2, 3), (1, 3)):
                        if by_tier[t_low] and by_tier[t_high]:
                            self.assertLessEqual(
                                max(c["completed_at_monotonic"] for c in by_tier[t_low]),
                                min(c["started_at_monotonic"] for c in by_tier[t_high]),
                            )
                    if receipt.ok:
                        calls_before = len(transport.calls)
                        dup = orch.run_warmup(data_version=data_ver)
                        self.assertTrue(dup.skipped_duplicate)
                        self.assertEqual(len(transport.calls), calls_before)


class SchedulerWarmupIntegrationTests(unittest.TestCase):
    def test_daily_batch_orchestrator_runs_warmup_post_cutover_and_preserves_pointer_on_partial_failure(self) -> None:
        key = derive_edge_signing_key("synthetic-session-secret-0123456789abcdef")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_generic_schema(root)
            src_dir = root / "src"
            _write_generic_source(src_dir)

            lake_ok = root / "lake_ok"
            pack_ok = _GenericWarmupPack(schema_path)
            transport_ok = InMemoryWarmupTransport()
            warmup_ok = ThreeTierWarmupOrchestrator(
                pack_ok,
                WarmupConfig(base_url="https://edge.example.com", signing_key=key),
                transport=transport_ok,
                lake_root=lake_ok,
                sleep_fn=lambda _: None,
            )
            orch_ok = DailyBatchOrchestrator(
                pack_ok,
                lake_root=lake_ok,
                warmup_orchestrator=warmup_ok,
            )
            res_ok = orch_ok.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="20261210-190000",
                push_reports=False,
            )
            self.assertTrue(res_ok.ok)
            self.assertEqual(res_ok.active_version_after, "20261210-190000")
            self.assertIsNotNone(res_ok.warmup_receipt)
            assert res_ok.warmup_receipt is not None
            self.assertTrue(res_ok.warmup_receipt.ok)
            self.assertEqual(res_ok.warmup_receipt.total_succeeded, 4)
            self.assertEqual(res_ok.warmup_receipt.total_skipped, 2)

            lake_blocked = root / "lake_blocked"
            pack_blocked = _GenericWarmupPack(schema_path, fail_gate=True)
            transport_blocked = InMemoryWarmupTransport()
            warmup_blocked = ThreeTierWarmupOrchestrator(
                pack_blocked,
                WarmupConfig(base_url="https://edge.example.com", signing_key=key),
                transport=transport_blocked,
                lake_root=lake_blocked,
            )
            orch_blocked = DailyBatchOrchestrator(
                pack_blocked,
                lake_root=lake_blocked,
                warmup_orchestrator=warmup_blocked,
            )
            res_blocked = orch_blocked.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="20261210-190100",
                push_reports=False,
            )
            self.assertFalse(res_blocked.ok)
            self.assertIsNone(res_blocked.warmup_receipt)
            self.assertEqual(len(transport_blocked.calls), 0)

            lake_partial = root / "lake_partial"
            notifier = InMemoryAlertNotifier()
            transport_partial = InMemoryWarmupTransport(
                scripted={"board_view.parquet": [WarmupHttpResponse(403, error="edge denied")]}
            )
            warmup_partial = ThreeTierWarmupOrchestrator(
                pack_ok,
                WarmupConfig(base_url="https://edge.example.com", signing_key=key),
                transport=transport_partial,
                lake_root=lake_partial,
                sleep_fn=lambda _: None,
            )
            orch_partial = DailyBatchOrchestrator(
                pack_ok,
                lake_root=lake_partial,
                alert_notifier=notifier,
                warmup_orchestrator=warmup_partial,
            )
            res_partial = orch_partial.run_daily(
                biz_date="2026-12-10",
                source_dir=src_dir,
                data_version="20261210-190200",
                push_reports=False,
            )
            self.assertTrue(res_partial.ok)
            self.assertEqual(res_partial.active_version_after, "20261210-190200")
            ptr = FileControlPlanePointerStore(lake_partial).get_release_pointer("generic-ops")
            self.assertIsNotNone(ptr)
            assert ptr is not None
            self.assertEqual(ptr.active_version, "20261210-190200")
            self.assertIsNotNone(res_partial.warmup_receipt)
            assert res_partial.warmup_receipt is not None
            self.assertFalse(res_partial.warmup_receipt.ok)
            warmup_alerts = [a for a in res_partial.alerts if a.code == "SLICE_WARMUP_PARTIAL_FAILURE"]
            self.assertEqual(len(warmup_alerts), 1)
            self.assertEqual(warmup_alerts[0].severity, "warning")
            self.assertTrue(any(e.code == "SLICE_WARMUP_PARTIAL_FAILURE" for e in notifier.events))

    def test_sea_mea_hmt_regional_pop_presets_and_tier_dry_run_and_live_warmup(self) -> None:
        expected_pops = (
            "sea-sg",
            "sea-kul",
            "sea-jkt",
            "mea-dxb",
            "mea-bah",
            "mea-fra",
            "hmt-hkg",
            "hmt-tpe",
        )
        self.assertEqual(REGIONAL_POP_PRESETS["sea-mea-hmt"], expected_pops)
        self.assertEqual(resolve_edge_regions("sea-mea-hmt"), expected_pops)
        self.assertEqual(resolve_edge_regions("preset:sea-mea-hmt"), expected_pops)
        self.assertEqual(resolve_edge_regions(("sea", "mea", "hmt")), expected_pops)
        self.assertEqual(resolve_region_group("sea-sg"), "SEA")
        self.assertEqual(resolve_region_group("mea-dxb"), "MEA")
        self.assertEqual(resolve_region_group("hmt-hkg"), "HMT")
        self.assertEqual(resolve_region_group("cn-bj"), "CN")
        self.assertEqual(resolve_region_group("default"), "GLOBAL")

        with self.assertRaises(ValueError):
            resolve_edge_regions("sea-sg,bad\nregion")
        with self.assertRaises(ValueError):
            resolve_edge_regions("preset:sea-mea-ht")
        with self.assertRaises(ValueError):
            resolve_edge_regions(b"sea-sg")  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            resolve_edge_regions("sea-测试")
        self.assertEqual(resolve_edge_regions("SEA-SG,sea-sg"), ("sea-sg",))

        key = derive_edge_signing_key("synthetic-session-secret-0123456789abcdef")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            schema_path = _write_generic_schema(root)
            pack = _GenericWarmupPack(schema_path)
            cfg = WarmupConfig(
                base_url="https://edge.example.com",
                edge_regions=("sea-mea-hmt",),
                max_concurrency=4,
                signing_key=key,
                edge_only=True,
                formats=("parquet",),
            )
            self.assertEqual(cfg.edge_regions, expected_pops)

            # Dry-run verifies full 3-tier plan across all 8 SEA/MEA/HMT POPs with zero writes/requests
            dry_transport = InMemoryWarmupTransport()
            dry_orch = ThreeTierWarmupOrchestrator(
                pack,
                cfg,
                transport=dry_transport,
                lake_root=root / "lake-dry",
                sleep_fn=lambda _: None,
            )
            dry_receipt = dry_orch.run_warmup(data_version="20261228-190000", dry_run=True)
            self.assertTrue(dry_receipt.ok)
            self.assertTrue(dry_receipt.dry_run)
            self.assertEqual(len(dry_transport.calls), 0)
            self.assertEqual(_snapshot_tree(root / "lake-dry"), {})
            dry_regions = {r.edge_region for r in dry_receipt.receipts}
            self.assertEqual(dry_regions, set(expected_pops))
            # 3 edge-cacheable slices (2 Tier-1 + 1 Tier-2) * 8 POPs = 24 DRY_RUN;
            # 2 non-edge-cacheable unique artifacts (daily_stream + active_rows) * 8 POPs = 16 SKIPPED
            self.assertEqual(sum(1 for r in dry_receipt.receipts if r.status == "DRY_RUN"), 24)
            self.assertEqual(sum(1 for r in dry_receipt.receipts if r.status == "SKIPPED"), 16)

            # Live in-memory run validates signed URLs + X-Edge-Region + X-Edge-Region-Group headers
            live_transport = InMemoryWarmupTransport()
            live_orch = ThreeTierWarmupOrchestrator(
                pack,
                cfg,
                transport=live_transport,
                lake_root=root / "lake-live",
                sleep_fn=lambda _: None,
            )
            live_receipt = live_orch.run_warmup(data_version="20261228-190000", dry_run=False)
            self.assertTrue(live_receipt.ok)
            self.assertEqual(live_receipt.total_succeeded, 24)
            self.assertEqual(live_receipt.total_skipped, 16)
            seen_groups = {c["headers"]["X-Edge-Region-Group"] for c in live_transport.calls}
            self.assertEqual(seen_groups, {"SEA", "MEA", "HMT"})
            for call in live_transport.calls:
                self.assertEqual(
                    call["headers"]["X-Edge-Region-Group"],
                    resolve_region_group(call["headers"]["X-Edge-Region"]),
                )


if __name__ == "__main__":
    unittest.main()
