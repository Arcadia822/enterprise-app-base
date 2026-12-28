from __future__ import annotations

import argparse
import contextlib
from contextvars import ContextVar
import datetime as dt
import json
import logging
import os
import re
import subprocess
import sys
import time
import urllib.parse
from collections.abc import Callable, Sequence
from dataclasses import asdict
from pathlib import Path
from typing import Any, Literal

from feishu_bitable_kit import (
    AuthConfigurationError,
    BindingValidationSummary,
    BitableClient,
    BitableConfigurationError,
    FeishuAuthClient,
    FeishuBitableSourceAdapter,
    FieldBindingRegistry,
    HttpTransport,
    PaginationLoopError,
    ReadOnlyViolationError,
    SchemaContractError,
    UpstreamPayloadError,
    UpstreamTransportError,
    WindowLimitExceededError,
)
from local_bi_etl_core import (
    DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
    DEFAULT_WINDOW_ID,
    AlertEvent,
    AlertNotifier,
    BatchAuditRecord,
    BatchAuditStore,
    ControlPlanePointerError,
    ControlPlanePointerStore,
    DailyBatchOrchestrator,
    DailyWindowSpec,
    DeliveryMode,
    EdgeSlicePathStyle,
    EtlDomainPack,
    FileControlPlanePointerStore,
    FileSchedulerStore,
    FileWarmupLedgerStore,
    Gate3DriftConfig,
    IdempotencyLedgerRecord,
    ImmutableVersionExistsError,
    IncrementalSyncOptions,
    LakePublisher,
    LakeWriter,
    ObjectAlreadyExistsError,
    ObjectNotFoundError,
    ObjectStorageAdapter,
    ObjectStorageConfigError,
    ObjectStorageError,
    ParquetError,
    PipelineRunner,
    PointerNotFoundError,
    ReportDeliveryAdapter,
    ReportDeliveryError,
    ReportDeliveryReceipt,
    RollbackDrillStore,
    SchedulerLockConflictError,
    SyncMode,
    ThreeTierWarmupOrchestrator,
    UnsafeStorageKeyError,
    WarmupConfig,
    WarmupTransport,
    build_alert_notifier_from_env,
    build_control_plane_pointer_store_from_env,
    build_object_storage_from_env,
    build_report_delivery_adapter,
    build_schedule_plan,
    derive_edge_signing_key,
    load_both_checkpoints_readonly,
    pointer_record_to_json_dict,
    resolve_daily_window,
    resolve_edge_regions,
    run_rollback_drill,
    sanitize_sensitive_text,
    sanitize_signed_url,
    validate_biz_date,
    validate_lake_identifier,
)

from .domain_registry import (
    materialize_default_source_dir,
    resolve_default_domain_id,
    resolve_domain_pack,
    synthetic_source_dir,
)
from .observability import emit_etl_observability, resolve_runtime_env

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
_LOGGER = logging.getLogger("pipeline.cli")

REPO_ROOT = Path(__file__).resolve().parents[4]
ORG_SYNC_CLI_PATH = REPO_ROOT / "packages/platform-core/src/org-sync/cli.ts"

OrgSyncRunner = Callable[[list[str]], subprocess.CompletedProcess[str]]


def default_org_snapshot_path(lake_root: Path) -> Path:
    """Return the default platform org directory snapshot path under a lake root."""
    return lake_root / "_platform" / "org-directory.json"


def default_control_plane_state_path(lake_root: Path) -> Path:
    """Return the default unified control-plane state path under a lake root."""
    return lake_root / "_platform" / "control-plane-state.json"


def validate_org_snapshot(snapshot_path: Path) -> tuple[bool, dict[str, Any]]:
    """Validate an existing org-directory JSON snapshot (schemaVersion == 1)."""
    if not snapshot_path.is_file():
        return False, {"error": f"Org snapshot not found: {snapshot_path}"}

    try:
        raw = snapshot_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        return False, {"error": f"Failed to read org snapshot {snapshot_path}: {exc}"}

    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        return False, {"error": f"Malformed org snapshot JSON in {snapshot_path}: {exc}"}

    if not isinstance(data, dict):
        return False, {"error": f"Invalid org snapshot in {snapshot_path}: root must be a JSON object"}

    schema_version = data.get("schemaVersion")
    if type(schema_version) is not int or schema_version != 1:
        return False, {"error": f"Unsupported org snapshot schemaVersion: {schema_version!r}"}

    provider_id = data.get("providerId")
    if not isinstance(provider_id, str) or not provider_id.strip():
        return False, {"error": "Invalid org snapshot: missing non-empty providerId"}

    generated_at = data.get("generatedAt")
    if not isinstance(generated_at, str) or not generated_at.strip():
        return False, {"error": "Invalid org snapshot: missing non-empty generatedAt"}

    departments = data.get("departments")
    if not isinstance(departments, list):
        return False, {"error": "Invalid org snapshot: departments must be a list"}

    users = data.get("users")
    if not isinstance(users, list):
        return False, {"error": "Invalid org snapshot: users must be a list"}

    return True, {
        "snapshot_path": str(snapshot_path),
        "schema_version": 1,
        "provider_id": provider_id,
        "generated_at": generated_at,
        "department_count": len(departments),
        "user_count": len(users),
    }


def run_org_reconciliation(
    *,
    provider: str,
    snapshot_path: Path,
    control_plane_state_path: Path | None = None,
    dry_run: bool = False,
    force_circuit_override: bool = False,
    max_deactivation_ratio: float | None = None,
    min_baseline: int | None = None,
    runner: OrgSyncRunner | None = None,
    cli_path: Path | None = None,
) -> tuple[bool, dict[str, Any]]:
    """Invoke the platform-core org-sync CLI reconciler and parse its JSON output."""
    target_cli = cli_path or ORG_SYNC_CLI_PATH
    cmd: list[str] = [
        "bun",
        str(target_cli),
        "reconcile",
        "--provider",
        provider,
        "--out",
        str(snapshot_path),
    ]
    cp_driver = (os.environ.get("CONTROL_PLANE_DRIVER") or "memory").strip().lower() or "memory"
    if cp_driver not in ("memory", "file", "postgres"):
        return False, {
            "error": (
                f"Unsupported CONTROL_PLANE_DRIVER {cp_driver!r}; "
                "expected 'memory', 'file', or 'postgres'"
            )
        }
    effective_cp_state_path = control_plane_state_path
    if effective_cp_state_path is None and cp_driver != "postgres":
        cp_state_env = (os.environ.get("CONTROL_PLANE_STATE_PATH") or "").strip()
        if cp_state_env:
            effective_cp_state_path = Path(cp_state_env).resolve()
        elif snapshot_path.parent.name == "_platform":
            effective_cp_state_path = snapshot_path.parent / "control-plane-state.json"
    if cp_driver != "postgres" and effective_cp_state_path is not None:
        cmd.extend(["--control-plane-state", str(effective_cp_state_path)])
    if dry_run:
        cmd.append("--dry-run")
    if force_circuit_override:
        cmd.append("--force-circuit-override")
    if max_deactivation_ratio is not None:
        cmd.extend(["--max-deactivation-ratio", str(max_deactivation_ratio)])
    if min_baseline is not None:
        cmd.extend(["--min-baseline", str(min_baseline)])

    exec_fn = runner or (
        lambda argv: subprocess.run(argv, cwd=str(REPO_ROOT), capture_output=True, text=True)
    )
    try:
        proc = exec_fn(cmd)
    except OSError as exc:
        return False, {"error": f"Failed to run org-sync CLI: {exc}"}

    raw_stdout = (proc.stdout or "").strip()
    raw_stderr = (proc.stderr or "").strip()
    if not raw_stdout:
        return False, {
            "error": raw_stderr or f"org-sync CLI exited with code {proc.returncode} and no output",
            "returncode": proc.returncode,
        }

    try:
        parsed = json.loads(raw_stdout)
    except json.JSONDecodeError as exc:
        return False, {
            "error": raw_stderr or f"org-sync CLI emitted invalid JSON (exit {proc.returncode}): {exc}",
            "returncode": proc.returncode,
        }

    if not isinstance(parsed, dict):
        return False, {
            "error": f"org-sync CLI emitted unexpected JSON payload (exit {proc.returncode})",
            "returncode": proc.returncode,
        }

    payload = dict(parsed)
    ok = (proc.returncode == 0) and (payload.get("ok") is True if "ok" in payload else True)
    if not ok and "error" not in payload and raw_stderr:
        payload["stderr"] = raw_stderr
    return ok, payload


__all__ = [
    "materialize_default_source_dir",
    "resolve_domain_pack",
    "synthetic_source_dir",
]


_VALID_DATA_SOURCES = ("local-synthetic", "feishu-bitable")
_SOURCE_ALIASES = {
    "synthetic": "local-synthetic",
    "bitable": "feishu-bitable",
}
_ACCEPTED_DATA_SOURCES = (*_VALID_DATA_SOURCES, *_SOURCE_ALIASES.keys())
_DELIVERY_MODE_MAP: dict[str, DeliveryMode] = {
    "dry-run": "dry-run",
    "fake-sink": "fake-sink",
    "feishu-webhook": "feishu-webhook",
    "feishu-app-bot": "feishu-app-bot",
}
_VALID_DELIVERY_MODES: tuple[DeliveryMode, ...] = tuple(_DELIVERY_MODE_MAP.values())
_PATH_STYLE_MAP: dict[str, EdgeSlicePathStyle] = {
    "version_prefix": "version_prefix",
    "domain_first": "domain_first",
}
_HTTP_METHOD_MAP: dict[str, Literal["GET", "HEAD"]] = {
    "GET": "GET",
    "HEAD": "HEAD",
}
_VALID_STORAGE_DRIVERS = ("local", "memory", "s3", "oss", "tos")
_VALID_ARTIFACT_FORMATS = ("both", "parquet", "json")
_VALID_PARQUET_COMPRESSIONS = ("uncompressed", "gzip")
_LAKE_SPECIFIC_ERRORS = (
    ControlPlanePointerError,
    ImmutableVersionExistsError,
    ObjectAlreadyExistsError,
    ObjectNotFoundError,
    ObjectStorageConfigError,
    ObjectStorageError,
    ParquetError,
    PointerNotFoundError,
    UnsafeStorageKeyError,
)
_LAKE_PUBLISH_ERRORS = (
    *_LAKE_SPECIFIC_ERRORS,
    UpstreamTransportError,
    FileNotFoundError,
    ValueError,
    RuntimeError,
    OSError,
)
_SOURCE_CONFIG_ERRORS = (
    AuthConfigurationError,
    BitableConfigurationError,
    SchemaContractError,
    OSError,
    ValueError,
    RuntimeError,
)
_SOURCE_EXTRACT_ERRORS = (
    AuthConfigurationError,
    BitableConfigurationError,
    PaginationLoopError,
    ReadOnlyViolationError,
    SchemaContractError,
    UpstreamPayloadError,
    UpstreamTransportError,
    WindowLimitExceededError,
    OSError,
    ValueError,
    RuntimeError,
)
_BEARER_TOKEN_PATTERN = re.compile(r"(Bearer\s+)[^\s\"',;]+", re.IGNORECASE)


def _sanitize_error_message(
    message: str,
    *,
    extra_secrets: Sequence[str | None] = (),
) -> str:
    return sanitize_signed_url(sanitize_sensitive_text(message, extra_secrets=extra_secrets))


def _resolve_warmup_signing_key(
    *,
    dry_run: bool,
    explicit_signing_key: bytes | None = None,
) -> tuple[bytes | None, tuple[str | None, ...]]:
    edge_secret = _resolve_env_nonempty("AUTH_EDGE_SIGNING_SECRET")
    session_secret = _resolve_env_nonempty("AUTH_SESSION_SECRET")
    secrets: list[str | None] = [edge_secret, session_secret]
    if explicit_signing_key is not None:
        return bytes(explicit_signing_key), tuple(secrets)
    if edge_secret is None and session_secret is None:
        if dry_run:
            return None, tuple(secrets)
        raise ValueError(
            "AUTH_EDGE_SIGNING_SECRET or AUTH_SESSION_SECRET is required for live slice warmup"
        )
    key = derive_edge_signing_key(
        session_secret or "",
        explicit_edge_secret=edge_secret,
    )
    return key, tuple(secrets)


def _parse_edge_regions(raw_regions: str | None) -> tuple[str, ...]:
    source = raw_regions if raw_regions is not None else (_resolve_env_nonempty("DCDN_WARMUP_REGIONS") or "default")
    return resolve_edge_regions(str(source))


def _parse_bool_env(name: str, *, default: bool = False) -> bool:
    raw = _resolve_env_nonempty(name)
    if raw is None:
        return default
    normalized = raw.lower()
    if normalized in ("1", "true", "yes", "on"):
        return True
    if normalized in ("0", "false", "no", "off"):
        return False
    raise ValueError(f"Invalid boolean value for {name}: {raw!r} (expected true/false/1/0)")


def _resolve_security_epoch(raw_epoch: int | None) -> int:
    if raw_epoch is not None:
        return int(raw_epoch)
    env_epoch = _resolve_env_nonempty("AUTH_SECURITY_EPOCH")
    return int(env_epoch) if env_epoch is not None else 1


def _build_warmup_config_for_cli(
    *,
    base_url: str | None,
    edge_regions: str | None,
    max_concurrency: int,
    max_retries: int,
    path_style: str,
    http_method: str,
    security_epoch: int | None,
    signature_ttl: int,
    edge_only: bool,
    allow_insecure_http: bool,
    dry_run: bool,
    explicit_signing_key: bytes | None,
) -> tuple[WarmupConfig, tuple[str | None, ...]]:
    eff_base_url = (
        base_url.strip()
        if isinstance(base_url, str) and base_url.strip()
        else _resolve_env_nonempty("DCDN_WARMUP_BASE_URL")
    )
    if not eff_base_url:
        if dry_run:
            eff_base_url = "https://edge.local"
        else:
            raise ValueError("DCDN_WARMUP_BASE_URL (or --base-url / --warmup-base-url) is required")

    signing_key, extra_secrets = _resolve_warmup_signing_key(
        dry_run=dry_run,
        explicit_signing_key=explicit_signing_key,
    )
    resolved_path_style = _PATH_STYLE_MAP.get(path_style)
    if resolved_path_style is None:
        raise ValueError(f"Unsupported warmup path_style: {path_style!r}")
    resolved_http_method = _HTTP_METHOD_MAP.get(http_method.strip().upper())
    if resolved_http_method is None:
        raise ValueError(f"Unsupported warmup http_method: {http_method!r}")

    cfg = WarmupConfig(
        base_url=eff_base_url,
        edge_regions=_parse_edge_regions(edge_regions),
        max_concurrency=int(max_concurrency),
        max_retries=int(max_retries),
        path_style=resolved_path_style,
        signature_ttl_seconds=int(signature_ttl),
        security_epoch=_resolve_security_epoch(security_epoch),
        signing_key=signing_key,
        http_method=resolved_http_method,
        edge_only=bool(edge_only),
        allow_insecure_http=bool(allow_insecure_http),
    )
    return cfg, extra_secrets


def _load_release_manifest_for_warmup(
    storage: ObjectStorageAdapter | None,
    lake_root: Path,
    domain_id: str,
    data_version: str,
) -> dict[str, Any] | None:
    if storage is not None:
        mkey = f"{domain_id}/lake/v={data_version}/release-manifest.json"
        if storage.head_object(mkey) is not None:
            try:
                raw = json.loads(storage.get_object(mkey).decode("utf-8"))
                return dict(raw) if isinstance(raw, dict) else None
            except (ObjectStorageError, OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                _LOGGER.warning(
                    "Failed to load release manifest for warmup from storage key=%s: %s",
                    mkey,
                    type(exc).__name__,
                )
                return None
    mpath = lake_root / domain_id / "lake" / f"v={data_version}" / "release-manifest.json"
    if mpath.is_file():
        try:
            raw = json.loads(mpath.read_text(encoding="utf-8"))
            return dict(raw) if isinstance(raw, dict) else None
        except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
            _LOGGER.warning(
                "Failed to load release manifest for warmup from file path=%s: %s",
                mpath,
                type(exc).__name__,
            )
            return None
    return None


def _extract_storage_secrets(storage: ObjectStorageAdapter | None) -> tuple[str | None, ...]:
    cfg = getattr(storage, "_config", None)
    if cfg is None:
        return ()
    return (
        getattr(cfg, "secret_access_key", None),
        getattr(cfg, "session_token", None),
    )


def _extract_url_secrets(raw_url: str | None, secret: str | None = None) -> tuple[str, ...]:
    items: list[str] = []
    cleaned_url = (raw_url or "").strip()
    if cleaned_url:
        items.append(cleaned_url)
        parsed = urllib.parse.urlsplit(cleaned_url)
        if parsed.password:
            items.append(parsed.password)
        if parsed.query:
            items.append(parsed.query)
        if "/hook/" in parsed.path:
            _, _, token = parsed.path.partition("/hook/")
            token = token.split("?", 1)[0].strip()
            if token:
                items.append(token)
    cleaned_secret = (secret or "").strip()
    if cleaned_secret:
        items.append(cleaned_secret)
    return tuple(dict.fromkeys(items))


def _collect_cli_secrets(
    args: argparse.Namespace,
    *,
    storage: ObjectStorageAdapter | None = None,
) -> tuple[str | None, ...]:
    return (
        *_extract_url_secrets(
            getattr(args, "report_webhook_url", None),
            getattr(args, "report_webhook_secret", None),
        ),
        *_extract_url_secrets(
            os.environ.get("REPORT_WEBHOOK_URL"),
            os.environ.get("REPORT_WEBHOOK_SECRET"),
        ),
        *_extract_url_secrets(
            getattr(args, "alert_webhook_url", None),
            getattr(args, "alert_webhook_secret", None),
        ),
        *_extract_url_secrets(
            os.environ.get("ETL_ALERT_WEBHOOK_URL"),
            os.environ.get("ETL_ALERT_WEBHOOK_SECRET"),
        ),
        *_extract_storage_secrets(storage),
    )


def _build_cli_target_resolver(
    pack: EtlDomainPack,
    *,
    report_webhook_url: str | None,
    report_webhook_secret: str | None,
    eff_report_url: str | None,
    eff_report_secret: str | None,
) -> Callable[[Sequence[Any]], Sequence[Any]] | None:
    pack_get_targets = getattr(pack, "get_report_targets", None)
    if not callable(pack_get_targets):
        return None
    if report_webhook_url is None and report_webhook_secret is None:
        return None

    delivery_env = dict(os.environ)
    if eff_report_url is not None:
        delivery_env["REPORT_WEBHOOK_URL"] = eff_report_url
    if eff_report_secret is not None:
        delivery_env["REPORT_WEBHOOK_SECRET"] = eff_report_secret

    def _resolve_targets_with_cli_env(payloads: Sequence[Any]) -> Sequence[Any]:
        return pack_get_targets(payloads, env=delivery_env)

    return _resolve_targets_with_cli_env


def _resolve_env_nonempty(name: str) -> str | None:
    raw = os.environ.get(name)
    if raw is None:
        return None
    cleaned = raw.strip()
    return cleaned or None


def _normalize_source_mode(raw: str) -> str:
    cleaned = str(raw).strip()
    return _SOURCE_ALIASES.get(cleaned, cleaned)


def _default_data_source() -> str:
    raw = (os.environ.get("BI_DATA_SOURCE") or "local-synthetic").strip() or "local-synthetic"
    return _normalize_source_mode(raw)


def _default_biz_date() -> str:
    return dt.datetime.now(TZ_UTC8).date().isoformat()


def _resolve_biz_date_and_window(
    *,
    domain_id: str,
    biz_date: str | None,
    window_id: str | None,
    batch_start: str | None,
    report_dispatch: str | None,
) -> tuple[str, str, DailyWindowSpec]:
    clean_domain = validate_lake_identifier(domain_id, "domain_id")
    eff_biz_date = validate_biz_date(
        biz_date.strip() if isinstance(biz_date, str) else _default_biz_date()
    )
    eff_window_id = (
        window_id.strip()
        if isinstance(window_id, str) and window_id.strip()
        else (_resolve_env_nonempty("ETL_SCHEDULE_WINDOW_ID") or DEFAULT_WINDOW_ID)
    )
    eff_batch_start = batch_start
    if eff_batch_start is None and window_id is None:
        eff_batch_start = _resolve_env_nonempty("ETL_SCHEDULE_BATCH_START")
    eff_report_dispatch = report_dispatch
    if eff_report_dispatch is None and window_id is None:
        eff_report_dispatch = _resolve_env_nonempty("ETL_SCHEDULE_REPORT_DISPATCH")
    eff_tz = _resolve_env_nonempty("ETL_SCHEDULE_TIMEZONE") or "Asia/Shanghai"
    if eff_tz != "Asia/Shanghai":
        raise ValueError(
            f"Unsupported ETL_SCHEDULE_TIMEZONE {eff_tz!r}; daily pipeline window requires 'Asia/Shanghai'"
        )
    window_spec = resolve_daily_window(
        eff_window_id,
        batch_start=eff_batch_start,
        report_dispatch=eff_report_dispatch,
    )
    return clean_domain, eff_biz_date, window_spec


def _resolve_lock_ttl_seconds(raw_ttl: int | None) -> int:
    if raw_ttl is not None:
        ttl = int(raw_ttl)
    else:
        env_ttl = _resolve_env_nonempty("ETL_LOCK_TTL_SECONDS")
        ttl = int(env_ttl) if env_ttl is not None else 3600
    if ttl <= 0:
        raise ValueError("lock_ttl_seconds must be a positive integer")
    return ttl


def _build_drift_config(args: argparse.Namespace) -> Gate3DriftConfig:
    drop_ratio = (
        float(args.gate3_max_drop_ratio)
        if args.gate3_max_drop_ratio is not None
        else float(os.environ.get("ETL_GATE3_MAX_DROP_RATIO") or "0.20")
    )
    spike_mult = (
        float(args.gate3_max_spike_multiplier)
        if args.gate3_max_spike_multiplier is not None
        else float(os.environ.get("ETL_GATE3_MAX_SPIKE_MULTIPLIER") or "3.0")
    )
    return Gate3DriftConfig(
        max_drop_ratio=drop_ratio,
        max_spike_multiplier=spike_mult,
    )


def _build_effective_alert_notifier(
    *,
    alert_notifier: AlertNotifier | None,
    alert_webhook_url: str | None,
    alert_webhook_secret: str | None,
    http_transport: HttpTransport | None,
) -> AlertNotifier:
    if alert_notifier is not None:
        return alert_notifier
    alert_env = dict(os.environ)
    if alert_webhook_url is not None:
        alert_env["ETL_ALERT_WEBHOOK_URL"] = alert_webhook_url
    if alert_webhook_secret is not None:
        alert_env["ETL_ALERT_WEBHOOK_SECRET"] = alert_webhook_secret
    return build_alert_notifier_from_env(alert_env, transport=http_transport)


def _resolve_delivery_adapter(
    *,
    report_delivery_adapter: ReportDeliveryAdapter | None,
    delivery_mode: str | None,
    report_webhook_url: str | None,
    report_webhook_secret: str | None,
    dry_run: bool,
    push_reports: bool,
    http_transport: HttpTransport | None,
) -> tuple[ReportDeliveryAdapter, str | None, str | None]:
    eff_webhook_url = (
        report_webhook_url
        if report_webhook_url is not None
        else _resolve_env_nonempty("REPORT_WEBHOOK_URL")
    )
    eff_webhook_secret = (
        report_webhook_secret
        if report_webhook_secret is not None
        else _resolve_env_nonempty("REPORT_WEBHOOK_SECRET")
    )
    if report_delivery_adapter is not None:
        return report_delivery_adapter, eff_webhook_url, eff_webhook_secret

    raw_mode = (
        delivery_mode.strip()
        if isinstance(delivery_mode, str) and delivery_mode.strip()
        else (_resolve_env_nonempty("REPORT_DELIVERY_MODE") or "dry-run")
    )
    mode = _DELIVERY_MODE_MAP.get(raw_mode)
    if mode is None:
        raise ValueError(f"Unsupported delivery mode: {raw_mode!r}")
    auth_client: FeishuAuthClient | None = None
    if mode == "feishu-app-bot" and not dry_run and push_reports:
        auth_client = FeishuAuthClient.from_env(transport=http_transport)

    adapter = build_report_delivery_adapter(
        mode,
        webhook_url=eff_webhook_url,
        webhook_secret=eff_webhook_secret,
        api_base_url=_resolve_env_nonempty("FEISHU_API_BASE_URL"),
        transport=http_transport,
        auth_client=auth_client,
    )
    return adapter, eff_webhook_url, eff_webhook_secret


def _sanitize_alert_list(
    alerts: Sequence[AlertEvent],
    extra_secrets: Sequence[str | None],
) -> list[dict[str, Any]]:
    sanitized: list[dict[str, Any]] = []
    for alert in alerts:
        alert_dict = alert.to_dict()
        alert_dict["title"] = _sanitize_error_message(
            str(alert_dict["title"]),
            extra_secrets=extra_secrets,
        )
        alert_dict["message"] = _sanitize_error_message(
            str(alert_dict["message"]),
            extra_secrets=extra_secrets,
        )
        sanitized.append(alert_dict)
    return sanitized


def _sanitize_receipt_list(
    receipts: Sequence[ReportDeliveryReceipt],
    extra_secrets: Sequence[str | None],
) -> list[dict[str, Any]]:
    sanitized: list[dict[str, Any]] = []
    for receipt in receipts:
        item = asdict(receipt)
        if item.get("error"):
            item["error"] = _sanitize_error_message(
                str(item["error"]),
                extra_secrets=extra_secrets,
            )
        if item.get("endpoint_sanitized"):
            item["endpoint_sanitized"] = _sanitize_error_message(
                str(item["endpoint_sanitized"]),
                extra_secrets=extra_secrets,
            )
        sanitized.append(item)
    return sanitized


def _ledger_record_to_dict(rec: IdempotencyLedgerRecord) -> dict[str, Any]:
    return {
        "idempotency_key": rec.idempotency_key,
        "domain_id": rec.domain_id,
        "biz_date": rec.biz_date,
        "window_id": rec.window_id,
        "run_id": rec.run_id,
        "batch_id": rec.batch_id,
        "data_version": rec.data_version,
        "active_version_after": rec.active_version_after,
        "status": rec.status,
        "reports_dispatched": bool(rec.reports_dispatched),
        "report_targets_sent": list(rec.report_targets_sent),
        "report_targets_failed": list(rec.report_targets_failed),
        "fallback_to_retained": bool(rec.fallback_to_retained),
        "blocked_stage": rec.blocked_stage,
        "error": rec.error,
        "started_at": rec.started_at,
        "completed_at": rec.completed_at,
    }


def _default_artifact_format() -> str:
    raw = (os.environ.get("LAKE_ARTIFACT_FORMAT") or "both").strip().lower()
    return raw if raw in _VALID_ARTIFACT_FORMATS else "both"


def _default_parquet_compression() -> str:
    raw = (os.environ.get("LAKE_PARQUET_COMPRESSION") or "gzip").strip().lower()
    return raw if raw in _VALID_PARQUET_COMPRESSIONS else "gzip"


def _default_omit_deprecated_legacy_artifacts() -> bool:
    raw = (os.environ.get("LAKE_OMIT_DEPRECATED_LEGACY_ARTIFACTS") or "").strip().lower()
    return raw in ("1", "true", "yes", "on")


def _parse_artifact_formats(raw: str | None) -> tuple[str, ...]:
    normalized = (raw or _default_artifact_format()).strip().lower()
    if normalized == "both":
        return ("parquet", "json")
    if normalized == "parquet":
        return ("parquet",)
    if normalized == "json":
        return ("json",)
    raise ValueError(f"Unsupported artifact format {raw!r}; expected both, parquet, or json")


_OWNED_POINTER_STORES: ContextVar[list[ControlPlanePointerStore] | None] = ContextVar(
    "_OWNED_POINTER_STORES",
    default=None,
)


def _resolve_storage_and_pointer_store(
    *,
    lake_root: Path,
    storage_driver: str | None,
    object_storage: ObjectStorageAdapter | None,
    pointer_store: ControlPlanePointerStore | None,
    http_transport: HttpTransport | None,
) -> tuple[ObjectStorageAdapter, ControlPlanePointerStore]:
    if object_storage is not None:
        storage = object_storage
    else:
        env = dict(os.environ)
        if storage_driver:
            env["OBJECT_STORAGE_DRIVER"] = storage_driver
        storage = build_object_storage_from_env(
            env,
            lake_root=lake_root,
            transport=http_transport,
        )
    if pointer_store is not None:
        resolved_pointer_store = pointer_store
    else:
        resolved_pointer_store = build_control_plane_pointer_store_from_env(
            os.environ,
            lake_root=lake_root,
        )
        owned = _OWNED_POINTER_STORES.get()
        if owned is not None:
            owned.append(resolved_pointer_store)
    return storage, resolved_pointer_store


def _collect_storage_versions(
    storage: ObjectStorageAdapter,
    domain_id: str,
) -> list[str]:
    prefix = f"{domain_id}/lake/v="
    versions: set[str] = set()
    for item in storage.list_objects(prefix):
        if not item.key.startswith(prefix):
            continue
        rest = item.key[len(prefix):]
        ver = rest.split("/", 1)[0]
        if ver:
            versions.add(ver)
    return sorted(versions)


def _read_storage_pointer(
    storage: ObjectStorageAdapter,
    domain_id: str,
) -> dict[str, Any] | None:
    validate_lake_identifier(domain_id, "domain_id")
    pkey = f"{domain_id}/current-pointer.json"
    if storage.head_object(pkey) is None:
        return None
    try:
        raw = storage.get_object(pkey)
    except ObjectNotFoundError:
        return None
    parsed = json.loads(raw.decode("utf-8"))
    return dict(parsed) if isinstance(parsed, dict) else None


def _resolve_is_synthetic(source_mode: str, flag_value: bool | None) -> bool:
    if flag_value is not None:
        return bool(flag_value)
    if source_mode == "local-synthetic":
        return True
    return os.environ.get("BITABLE_IS_SYNTHETIC", "").strip().lower() in ("true", "1")


def _resolve_optional_path(raw_path: str | None, flag_name: str) -> Path | None:
    if raw_path is None:
        return None
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise ValueError(f"{flag_name} must be a non-empty path when provided")
    return Path(raw_path.strip()).resolve()


def _resolve_optional_app_token(raw_token: str | None) -> str | None:
    if raw_token is None:
        return None
    if not isinstance(raw_token, str) or not raw_token.strip():
        raise ValueError("--app-token must be a non-empty string when provided")
    return raw_token.strip()


def _build_feishu_source_adapter(
    pack: EtlDomainPack,
    *,
    bindings_path: Path | None,
    app_token: str | None,
    is_synthetic: bool,
    http_transport: HttpTransport | None = None,
) -> FeishuBitableSourceAdapter:
    """Build a strictly read-only Feishu Bitable source adapter with fail-closed auth and binding checks."""
    explicit_app_token = (
        app_token if app_token is not None else os.environ.get("BITABLE_APP_TOKEN", "").strip()
    )
    if not explicit_app_token:
        raise BitableConfigurationError(
            "Missing required BITABLE_APP_TOKEN (or --app-token) for feishu-bitable source"
        )

    auth_client = FeishuAuthClient.from_env(transport=http_transport)
    api_base = os.environ.get("FEISHU_API_BASE_URL", "").strip() or FeishuAuthClient.DEFAULT_API_BASE_URL
    bitable_base_url = f"{api_base.rstrip('/')}/bitable/v1"
    client = BitableClient(
        auth_client.get_tenant_access_token,
        base_url=bitable_base_url,
        transport=http_transport,
    )

    if hasattr(pack, "resolve_binding_config"):
        registry, table_slug_to_id, effective_app_token = pack.resolve_binding_config(
            bindings_path=bindings_path,
            app_token=explicit_app_token,
        )
    elif hasattr(pack, "get_binding_registry"):
        registry, table_slug_to_id = pack.get_binding_registry(
            bindings_path=bindings_path,
            app_token=explicit_app_token,
        )
        effective_app_token = explicit_app_token
    elif bindings_path is not None:
        registry, table_slug_to_id = FieldBindingRegistry.from_json_file(
            bindings_path,
            app_token_override=explicit_app_token,
        )
        effective_app_token = explicit_app_token
    else:
        raise SchemaContractError(
            f"Domain pack {pack.domain_id!r} has no field bindings for feishu-bitable source"
        )

    if not table_slug_to_id:
        raise SchemaContractError(
            f"Domain pack {pack.domain_id!r} resolved empty table_slug_to_id bindings"
        )

    return FeishuBitableSourceAdapter(
        client,
        effective_app_token,
        registry,
        table_slug_to_id,
        is_synthetic=is_synthetic,
    )


def _format_schema_validation_payload(summary: BindingValidationSummary) -> dict[str, Any]:
    payload = summary.to_metrics()
    if not summary.passed or summary.violations:
        payload["violations"] = [v.to_dict() for v in summary.violations]
    if summary.warnings:
        payload["warnings"] = [w.to_dict() for w in summary.warnings]
    return payload


def _add_source_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--source-dir", default=None, help="输入源 JSON 目录路径（仅 local-synthetic 模式）")
    parser.add_argument(
        "--source",
        default=_default_data_source(),
        choices=_ACCEPTED_DATA_SOURCES,
        help="数据源模式（local-synthetic/synthetic 或 feishu-bitable/bitable，默认取 BI_DATA_SOURCE 或 local-synthetic）",
    )
    parser.add_argument(
        "--bindings-path",
        default=None,
        help="字段契约绑定 JSON 路径（默认回退 BITABLE_BINDINGS_PATH 或域内置沙盒绑定）",
    )
    parser.add_argument(
        "--app-token",
        default=None,
        help="飞书多维表格 App Token（默认回退 BITABLE_APP_TOKEN）",
    )
    syn_group = parser.add_mutually_exclusive_group()
    syn_group.add_argument(
        "--synthetic",
        dest="is_synthetic",
        action="store_true",
        default=None,
        help="显式标记产出数据为合成测试数据",
    )
    syn_group.add_argument(
        "--no-synthetic",
        dest="is_synthetic",
        action="store_false",
        help="显式标记产出数据为真实业务数据",
    )


def _add_schedule_window_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--biz-date",
        default=None,
        help="业务跑批日期 YYYY-MM-DD（默认取 Asia/Shanghai UTC+8 当日日期）",
    )
    parser.add_argument(
        "--window",
        default=None,
        help="调度窗口标识（默认取 ETL_SCHEDULE_WINDOW_ID 或 1900，严格限定在 19:00-19:59 Asia/Shanghai）",
    )
    parser.add_argument(
        "--batch-start",
        default=None,
        help="跑批开始时刻 HH:MM（默认取 ETL_SCHEDULE_BATCH_START 或 19:00）",
    )
    parser.add_argument(
        "--report-dispatch",
        default=None,
        help="报告推送时刻 HH:MM（默认取 ETL_SCHEDULE_REPORT_DISPATCH 或 19:00）",
    )


def _add_delivery_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--delivery-mode",
        default=None,
        choices=_VALID_DELIVERY_MODES,
        help="报告推送模式（dry-run/fake-sink/feishu-webhook/feishu-app-bot，默认取 REPORT_DELIVERY_MODE 或 dry-run）",
    )
    parser.add_argument(
        "--report-webhook-url",
        default=None,
        help="报告推送飞书 Webhook URL（默认取 REPORT_WEBHOOK_URL）",
    )
    parser.add_argument(
        "--report-webhook-secret",
        default=None,
        help="报告推送飞书 Webhook 签名密钥（默认取 REPORT_WEBHOOK_SECRET）",
    )
    parser.add_argument(
        "--lock-ttl-seconds",
        type=int,
        default=None,
        help="单写入运行锁 TTL 秒数（默认取 ETL_LOCK_TTL_SECONDS 或 3600）",
    )


def _add_incremental_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--sync-mode",
        choices=("auto", "incremental", "full", "backfill"),
        default=None,
        help="增量同步模式（auto/incremental/full/backfill，默认 auto；配合 --backfill 不可与非 backfill 值混用）",
    )
    parser.add_argument(
        "--backfill",
        action="store_true",
        help="便捷开关，等价于 --sync-mode backfill（未指定时间窗时执行全量基线重建，指定 --window-start/--window-end 时执行定向历史回填）",
    )
    parser.add_argument(
        "--window-start",
        default=None,
        help="增量或回填起始日期 YYYY-MM-DD（含）",
    )
    parser.add_argument(
        "--window-end",
        default=None,
        help="增量或回填截止日期 YYYY-MM-DD（含）",
    )
    parser.add_argument(
        "--overlap-days",
        type=int,
        default=None,
        help="增量日期窗口回溯重叠天数覆盖（默认取表策略配置，通常为 3 天）",
    )
    parser.add_argument(
        "--max-window-days",
        type=int,
        default=None,
        help="单次 Bitable 日期窗口最大天数上限（默认 31）",
    )
    parser.add_argument(
        "--max-records-per-window",
        type=int,
        default=None,
        help="单次 Bitable 查询窗口最大记录数护栏（超过时自动二分日期窗口，默认 100000）",
    )


def _resolve_incremental_cli_args(args: argparse.Namespace) -> dict[str, Any]:
    raw_sync_mode = getattr(args, "sync_mode", None)
    if getattr(args, "backfill", False):
        if raw_sync_mode is not None and raw_sync_mode != "backfill":
            raise ValueError("--backfill cannot be combined with --sync-mode other than 'backfill'")
        sync_mode: SyncMode = "backfill"
    else:
        sync_mode = raw_sync_mode or "auto"

    opts = IncrementalSyncOptions(
        sync_mode=sync_mode,
        window_start=getattr(args, "window_start", None),
        window_end=getattr(args, "window_end", None),
        overlap_days=getattr(args, "overlap_days", None),
        max_window_days=getattr(args, "max_window_days", None),
        max_records_per_window=getattr(args, "max_records_per_window", None),
    )
    if opts.sync_mode == "backfill" and ((opts.window_start is None) != (opts.window_end is None)):
        raise ValueError(
            "backfill with a partial window requires both --window-start and --window-end"
        )
    return {
        "sync_mode": opts.sync_mode,
        "window_start": opts.window_start,
        "window_end": opts.window_end,
        "overlap_days": opts.overlap_days,
        "max_window_days": opts.max_window_days,
        "max_records_per_window": opts.max_records_per_window,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pipeline.cli",
        description="Local BI 模板化数据管线命令入口（支持只读状态查询、离线跑批与原子版本切换）",
    )
    parser.add_argument(
        "--domain",
        default=None,
        help="目标业务域 ID（默认取环境变量 BI_ACTIVE_DOMAIN 或按 domains/*/domain.manifest.json 自动发现）",
    )
    parser.add_argument(
        "--lake-root",
        default=os.environ.get("LAKE_ROOT", ".local-lake"),
        help="本地湖仓根目录（默认取环境变量 LAKE_ROOT 或 .local-lake）",
    )

    sub = parser.add_subparsers(dest="command", required=True)

    p_status = sub.add_parser("status", help="只读查询指定域当前湖仓指针与快照清单")
    p_status.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_status.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    p_status.add_argument(
        "--storage-driver",
        default=None,
        choices=_VALID_STORAGE_DRIVERS,
        help="对象存储后端（local/memory/s3/oss/tos，默认取 OBJECT_STORAGE_DRIVER）",
    )

    p_run = sub.add_parser("run-local", help="基于本地 JSON 或受控飞书 Bitable 源跑通 ETL 转换、质量闸门与湖仓发布")
    p_run.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_run.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    _add_source_arguments(p_run)
    _add_incremental_arguments(p_run)
    p_run.add_argument("--version", default=None, help="显式指定数据版本号（默认按时间戳生成）")
    p_run.add_argument(
        "--report-date",
        default=None,
        help="日报基准日期 YYYY-MM-DD（默认取 Asia/Shanghai UTC+8 当日日期）",
    )
    p_run.add_argument("--dry-run", action="store_true", help="仅验证与演练，不向磁盘写入任何文件")
    p_run.add_argument(
        "--storage-driver",
        default=None,
        choices=_VALID_STORAGE_DRIVERS,
        help="对象存储后端（local/memory/s3/oss/tos，默认取 OBJECT_STORAGE_DRIVER）",
    )
    p_run.add_argument(
        "--format",
        dest="artifact_format",
        default=_default_artifact_format(),
        choices=_VALID_ARTIFACT_FORMATS,
        help="湖仓切片输出格式（both/parquet/json，默认取 LAKE_ARTIFACT_FORMAT 或 both）",
    )
    p_run.add_argument(
        "--compression",
        dest="parquet_compression",
        default=_default_parquet_compression(),
        choices=_VALID_PARQUET_COMPRESSIONS,
        help="Parquet 页面压缩方式（默认取 LAKE_PARQUET_COMPRESSION 或 gzip；支持 gzip 或 uncompressed）",
    )
    p_run.add_argument(
        "--no-promote",
        action="store_true",
        help="仅上传并校验不可变版本，不切换控制面活跃发布指针",
    )
    p_run.add_argument("--org-reconcile", action="store_true", help="跑批前执行组织目录全量对账钩子")
    p_run.add_argument(
        "--org-provider",
        default=os.environ.get("AUTH_PROVIDER", "mock"),
        help="组织目录同步提供方（mock 或 feishu）",
    )
    p_run.add_argument(
        "--org-snapshot",
        default=None,
        help="组织目录快照路径（默认 <lake-root>/_platform/org-directory.json）",
    )
    p_run.add_argument(
        "--require-org-snapshot",
        action="store_true",
        help="要求跑批前存在合法的组织目录快照",
    )
    p_run.add_argument("--force-circuit-override", action="store_true", help="强制覆盖批量离职熔断保护")
    p_run.add_argument("--max-deactivation-ratio", type=float, default=None, help="批量离职熔断比例阈值")
    p_run.add_argument("--min-baseline", type=int, default=None, help="触发熔断校验的最小基线人数")
    p_run.add_argument("--batch-id", default=None, help="可选批次审计 ID")
    p_run.add_argument(
        "--gate3-max-drop-ratio",
        type=float,
        default=None,
        help="Gate 3 行数跌落容忍比例阈值（默认取 ETL_GATE3_MAX_DROP_RATIO 或 0.20）",
    )
    p_run.add_argument(
        "--gate3-max-spike-multiplier",
        type=float,
        default=None,
        help="Gate 3 行数激增倍数阈值（默认取 ETL_GATE3_MAX_SPIKE_MULTIPLIER 或 3.0）",
    )
    p_run.add_argument(
        "--alert-webhook-url",
        default=None,
        help="飞书自定义机器人告警 Webhook URL（默认取 ETL_ALERT_WEBHOOK_URL）",
    )
    p_run.add_argument(
        "--alert-webhook-secret",
        default=None,
        help="飞书自定义机器人告警 Webhook 签名密钥（默认取 ETL_ALERT_WEBHOOK_SECRET）",
    )

    p_val = sub.add_parser("validate-source", help="只读预检上游数据源与 Gate 1/Gate 2 字段契约（零记录拉取、零磁盘写入）")
    p_val.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_val.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    _add_source_arguments(p_val)

    p_org = sub.add_parser("org-reconcile", help="执行每日跑批前组织目录全量对账并可选落盘快照")
    p_org.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_org.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    p_org.add_argument(
        "--provider",
        default=os.environ.get("AUTH_PROVIDER", "mock"),
        help="组织目录同步提供方（mock 或 feishu）",
    )
    p_org.add_argument(
        "--snapshot-path",
        default=None,
        help="组织目录快照路径（默认 <lake-root>/_platform/org-directory.json）",
    )
    p_org.add_argument("--dry-run", action="store_true", help="仅演练对账与熔断校验，不向磁盘写入任何文件")
    p_org.add_argument("--force-circuit-override", action="store_true", help="强制覆盖批量离职熔断保护")
    p_org.add_argument("--max-deactivation-ratio", type=float, default=None, help="批量离职熔断比例阈值")
    p_org.add_argument("--min-baseline", type=int, default=None, help="触发熔断校验的最小基线人数")

    p_pub = sub.add_parser(
        "publish",
        help="将本地已校验的不可变版本目录上传至对象存储并可选原子切换控制面指针",
    )
    p_pub.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_pub.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    p_pub.add_argument("--version", required=True, help="待发布的本地版本号")
    p_pub.add_argument(
        "--storage-driver",
        default=None,
        choices=_VALID_STORAGE_DRIVERS,
        help="目标对象存储后端（local/memory/s3/oss/tos）",
    )
    p_pub.add_argument("--no-promote", action="store_true", help="仅上传并校验不可变版本，不切换活跃指针")
    p_pub.add_argument("--switched-by", default="SYSTEM", help="控制面发布操作者标识")
    p_pub.add_argument("--batch-id", default=None, help="可选批次审计 ID")
    p_pub.add_argument("--dry-run", action="store_true", help="仅校验本地目录并预览上传计划，零写入")
    p_pub.add_argument("--yes", action="store_true", help="确认执行对象上传与控制面写入（未传 --dry-run 时必填）")

    p_swap = sub.add_parser("swap-pointer", help="原子切换活跃版本指针到已发布的版本目录")
    p_swap.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_swap.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    p_swap.add_argument("--version", required=True, help="目标发布版本号")
    p_swap.add_argument(
        "--storage-driver",
        default=None,
        choices=_VALID_STORAGE_DRIVERS,
        help="对象存储后端（local/memory/s3/oss/tos）",
    )
    p_swap.add_argument("--switched-by", default="SYSTEM", help="控制面切换操作者标识")
    p_swap.add_argument("--reason", default="", help="切换说明")
    p_swap.add_argument("--dry-run", action="store_true", help="预览切换计划，不修改指针文件")
    p_swap.add_argument("--yes", action="store_true", help="确认执行指针写入（未传 --dry-run 时必填）")

    p_rb = sub.add_parser("rollback", help="将活跃版本指针回退到上一版本或指定历史版本")
    p_rb.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_rb.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    p_rb.add_argument("--version", default=None, help="目标回退版本号（省略时使用 previousVersion）")
    p_rb.add_argument(
        "--storage-driver",
        default=None,
        choices=_VALID_STORAGE_DRIVERS,
        help="对象存储后端（local/memory/s3/oss/tos）",
    )
    p_rb.add_argument("--switched-by", default="SYSTEM", help="控制面回退操作者标识")
    p_rb.add_argument("--reason", default="", help="回退说明")
    p_rb.add_argument("--dry-run", action="store_true", help="预览回退计划，不修改指针文件")
    p_rb.add_argument("--yes", action="store_true", help="确认执行指针回退（未传 --dry-run 时必填）")

    p_rbd = sub.add_parser("rollback-drill", help="执行并校验 <=1s 不可变发布指针回滚演练")
    p_rbd.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_rbd.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    p_rbd.add_argument("--version", default=None, help="目标回退版本号（省略时使用 previousVersion）")
    p_rbd.add_argument("--sla-ms", type=float, default=1000.0, help="回滚演练 SLA 毫秒阈值（默认 1000.0）")
    p_rbd.add_argument(
        "--verify-bytes",
        action="store_true",
        default=False,
        help="强制对全部 JSON/Parquet 制品做字节流 SHA-256 校验（默认仅快速元数据与 Parquet 校验）",
    )
    p_rbd.add_argument("--switched-by", default="OPS_CLI", help="控制面回滚演练操作者标识")
    p_rbd.add_argument("--reason", default="rollback-drill", help="回滚演练说明")
    p_rbd.add_argument(
        "--storage-driver",
        default=None,
        choices=_VALID_STORAGE_DRIVERS,
        help="对象存储后端（local/memory/s3/oss/tos）",
    )
    p_rbd.add_argument("--dry-run", action="store_true", help="仅演练校验目标版本完整性，零写入")
    p_rbd.add_argument("--yes", action="store_true", help="确认执行指针回滚演练（未传 --dry-run 时必填）")

    p_plan = sub.add_parser("schedule-plan", help="只读计算并校验指定业务日与 19:00 Asia/Shanghai 调度窗口计划")
    p_plan.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_plan.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    _add_schedule_window_arguments(p_plan)

    p_daily = sub.add_parser(
        "daily-run",
        help="按单写入锁与幂等台账执行每日 19:00 跑批编排、质量闸门发布及定向报告推送",
    )
    p_daily.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_daily.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    _add_source_arguments(p_daily)
    _add_schedule_window_arguments(p_daily)
    _add_incremental_arguments(p_daily)
    p_daily.add_argument("--version", default=None, help="显式指定数据版本号（默认按业务日与时间戳生成）")
    p_daily.add_argument("--dry-run", action="store_true", help="仅演练校验，零磁盘写入、零锁定、零外部推送/告警")
    p_daily.add_argument("--force", action="store_true", help="强制重跑并重新发布/推送已成功的 (domain, biz_date, window) 批次")
    p_daily.add_argument("--no-promote", action="store_true", help="仅上传并校验不可变版本，不切换控制面活跃发布指针")
    p_daily.add_argument("--no-push-reports", action="store_true", help="仅执行跑批与报告归档，暂不推送报告（供 19:00 push-report 使用）")
    p_daily.add_argument(
        "--storage-driver",
        default=None,
        choices=_VALID_STORAGE_DRIVERS,
        help="对象存储后端（local/memory/s3/oss/tos，默认取 OBJECT_STORAGE_DRIVER）",
    )
    p_daily.add_argument(
        "--format",
        dest="artifact_format",
        default=_default_artifact_format(),
        choices=_VALID_ARTIFACT_FORMATS,
        help="湖仓切片输出格式（both/parquet/json，默认取 LAKE_ARTIFACT_FORMAT 或 both）",
    )
    p_daily.add_argument(
        "--compression",
        dest="parquet_compression",
        default=_default_parquet_compression(),
        choices=_VALID_PARQUET_COMPRESSIONS,
        help="Parquet 页面压缩方式（默认取 LAKE_PARQUET_COMPRESSION 或 gzip；支持 gzip 或 uncompressed）",
    )
    p_daily.add_argument("--org-reconcile", action="store_true", help="跑批前执行组织目录全量对账钩子")
    p_daily.add_argument(
        "--org-provider",
        default=os.environ.get("AUTH_PROVIDER", "mock"),
        help="组织目录同步提供方（mock 或 feishu）",
    )
    p_daily.add_argument(
        "--org-snapshot",
        default=None,
        help="组织目录快照路径（默认 <lake-root>/_platform/org-directory.json）",
    )
    p_daily.add_argument("--force-circuit-override", action="store_true", help="强制覆盖批量离职熔断保护")
    p_daily.add_argument("--max-deactivation-ratio", type=float, default=None, help="批量离职熔断比例阈值")
    p_daily.add_argument("--min-baseline", type=int, default=None, help="触发熔断校验的最小基线人数")
    p_daily.add_argument("--batch-id", default=None, help="可选批次审计 ID")
    p_daily.add_argument(
        "--gate3-max-drop-ratio",
        type=float,
        default=None,
        help="Gate 3 行数跌落容忍比例阈值（默认取 ETL_GATE3_MAX_DROP_RATIO 或 0.20）",
    )
    p_daily.add_argument(
        "--gate3-max-spike-multiplier",
        type=float,
        default=None,
        help="Gate 3 行数激增倍数阈值（默认取 ETL_GATE3_MAX_SPIKE_MULTIPLIER 或 3.0）",
    )
    p_daily.add_argument(
        "--alert-webhook-url",
        default=None,
        help="飞书自定义机器人告警 Webhook URL（默认取 ETL_ALERT_WEBHOOK_URL）",
    )
    p_daily.add_argument(
        "--alert-webhook-secret",
        default=None,
        help="飞书自定义机器人告警 Webhook 签名密钥（默认取 ETL_ALERT_WEBHOOK_SECRET）",
    )
    _add_delivery_arguments(p_daily)
    p_daily.add_argument(
        "--warmup",
        action="store_true",
        help="指针原子切换成功后执行三层边缘切片预热",
    )
    p_daily.add_argument(
        "--warmup-base-url",
        default=None,
        help="三层切片预热边缘基准 URL（默认取 DCDN_WARMUP_BASE_URL）",
    )
    p_daily.add_argument(
        "--warmup-regions",
        default=None,
        help="边缘区域逗号分隔列表（默认取 DCDN_WARMUP_REGIONS 或 default）",
    )
    p_daily.add_argument(
        "--warmup-concurrency",
        type=int,
        default=4,
        help="单层预热最大并发数（默认 4）",
    )
    p_daily.add_argument(
        "--warmup-path-style",
        default="version_prefix",
        choices=("version_prefix", "domain_first"),
        help="签名切片路径风格（version_prefix 或 domain_first）",
    )
    p_daily.add_argument(
        "--allow-insecure-http",
        action="store_true",
        help="允许非回环地址使用 http:// 执行预热（默认仅允许 https:// 与本地回环）",
    )

    p_warmup = sub.add_parser(
        "warmup-slices",
        help="按三层优先级与严格层间屏障预热已发布版本的可边缘缓存切片",
    )
    p_warmup.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_warmup.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    p_warmup.add_argument("--version", default=None, help="目标数据版本号（默认取当前活跃发布指针）")
    p_warmup.add_argument(
        "--base-url",
        default=None,
        help="边缘基准 URL（默认取 DCDN_WARMUP_BASE_URL）",
    )
    p_warmup.add_argument(
        "--edge-regions",
        default=None,
        help="边缘区域逗号分隔列表（默认取 DCDN_WARMUP_REGIONS 或 default）",
    )
    p_warmup.add_argument("--max-concurrency", type=int, default=4, help="单层最大并发请求数（默认 4）")
    p_warmup.add_argument("--max-retries", type=int, default=2, help="429/5xx/传输异常最大重试次数（默认 2）")
    p_warmup.add_argument(
        "--path-style",
        default="version_prefix",
        choices=("version_prefix", "domain_first"),
        help="签名切片路径风格（version_prefix 或 domain_first）",
    )
    p_warmup.add_argument(
        "--http-method",
        default="GET",
        choices=("GET", "HEAD"),
        help="预热 HTTP 方法（GET 或 HEAD）",
    )
    p_warmup.add_argument(
        "--security-epoch",
        type=int,
        default=None,
        help="边缘签名安全纪元（默认取 AUTH_SECURITY_EPOCH 或 1）",
    )
    p_warmup.add_argument(
        "--signature-ttl",
        type=int,
        default=DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
        help="边缘签名有效期秒数（1..900，默认 300）",
    )
    p_warmup.add_argument(
        "--include-non-edge",
        action="store_true",
        help="同时预热 edge_cacheable=false 的切片（默认仅预热可边缘缓存切片）",
    )
    p_warmup.add_argument(
        "--allow-insecure-http",
        action="store_true",
        help="允许非回环地址使用 http://（默认仅允许 https:// 与本地回环）",
    )
    p_warmup.add_argument(
        "--storage-driver",
        default=None,
        choices=_VALID_STORAGE_DRIVERS,
        help="对象存储后端（local/memory/s3/oss/tos，默认取 OBJECT_STORAGE_DRIVER）",
    )
    p_warmup.add_argument("--dry-run", action="store_true", help="仅生成三层预热计划，零网络请求、零台账写入")
    p_warmup.add_argument("--force", action="store_true", help="忽略已完成预热台账，强制重新执行预热")

    p_push = sub.add_parser(
        "push-report",
        help="基于已成功跑批归档的日报执行 19:00 定向报告推送或失败重试",
    )
    p_push.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
    p_push.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
    _add_schedule_window_arguments(p_push)
    p_push.add_argument("--version", default=None, help="可选指定报告数据版本号（默认取台账记录版本）")
    p_push.add_argument("--dry-run", action="store_true", help="仅预览推送卡片与目标，零外部发送、零台账修改")
    p_push.add_argument("--force", action="store_true", help="强制重推已发送的目标")
    p_push.add_argument(
        "--target",
        dest="targets",
        action="append",
        default=None,
        help="仅推送指定 target_key（可重复传入）",
    )
    p_push.add_argument(
        "--alert-webhook-url",
        default=None,
        help="飞书自定义机器人告警 Webhook URL（默认取 ETL_ALERT_WEBHOOK_URL）",
    )
    p_push.add_argument(
        "--alert-webhook-secret",
        default=None,
        help="飞书自定义机器人告警 Webhook 签名密钥（默认取 ETL_ALERT_WEBHOOK_SECRET）",
    )
    _add_delivery_arguments(p_push)

    return parser


def _print_json(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def _extract_reconcile_report(payload: dict[str, Any]) -> dict[str, Any] | None:
    nested = payload.get("report")
    if isinstance(nested, dict):
        return nested
    if any(k in payload for k in ("circuitBreaker", "providerId", "applied")):
        return payload
    return None


def _extract_reconcile_error(payload: dict[str, Any], report: dict[str, Any] | None) -> str:
    err = payload.get("error")
    if isinstance(err, str) and err:
        return err
    if isinstance(report, dict):
        cb = report.get("circuitBreaker")
        if isinstance(cb, dict) and cb.get("tripped"):
            return "Org reconciliation circuit breaker tripped"
    stderr = payload.get("stderr")
    if isinstance(stderr, str) and stderr:
        return stderr
    return "Org reconciliation failed"


def _prepare_source_inputs(
    *,
    command: str,
    domain_id: str,
    args: argparse.Namespace,
    pack: EtlDomainPack,
    http_transport: HttpTransport | None,
    source_stack: contextlib.ExitStack,
) -> tuple[str, bool, Path | None, FeishuBitableSourceAdapter | None, Path | None, str | None] | None:
    source_mode = _normalize_source_mode(args.source)
    if source_mode not in _VALID_DATA_SOURCES:
        _print_json({
            "ok": False,
            "command": command,
            "stage": "source-config",
            "source": source_mode,
            "error": f"Unsupported source mode: {source_mode!r}",
        })
        return None

    effective_is_synthetic = _resolve_is_synthetic(source_mode, args.is_synthetic)
    try:
        bindings_path = _resolve_optional_path(args.bindings_path, "--bindings-path")
        app_token = _resolve_optional_app_token(args.app_token)
    except _SOURCE_CONFIG_ERRORS as exc:
        _print_json({
            "ok": False,
            "command": command,
            "stage": "source-config",
            "source": source_mode,
            "error": _sanitize_error_message(str(exc)),
        })
        return None

    if source_mode == "feishu-bitable":
        try:
            adapter = _build_feishu_source_adapter(
                pack,
                bindings_path=bindings_path,
                app_token=app_token,
                is_synthetic=effective_is_synthetic,
                http_transport=http_transport,
            )
        except _SOURCE_CONFIG_ERRORS as exc:
            _print_json({
                "ok": False,
                "command": command,
                "stage": "source-config",
                "source": source_mode,
                "error": _sanitize_error_message(str(exc)),
            })
            return None
        return source_mode, effective_is_synthetic, None, adapter, bindings_path, app_token

    if args.source_dir:
        source_dir = Path(args.source_dir).resolve()
    else:
        try:
            source_dir = source_stack.enter_context(synthetic_source_dir(domain_id))
        except _SOURCE_CONFIG_ERRORS as exc:
            _print_json({
                "ok": False,
                "command": command,
                "stage": "source-config",
                "source": source_mode,
                "error": _sanitize_error_message(str(exc)),
            })
            return None
    if not source_dir.exists() or not source_dir.is_dir():
        err_payload: dict[str, Any] = {
            "ok": False,
            "command": command,
            "error": f"source_dir not found: {source_dir}",
        }
        if command != "run-local":
            err_payload["stage"] = "source-config"
            err_payload["source"] = source_mode
        _print_json(err_payload)
        return None
    return source_mode, effective_is_synthetic, source_dir, None, bindings_path, app_token


def main(
    argv: list[str] | None = None,
    *,
    org_sync_runner: OrgSyncRunner | None = None,
    http_transport: HttpTransport | None = None,
    object_storage: ObjectStorageAdapter | None = None,
    pointer_store: ControlPlanePointerStore | None = None,
    alert_notifier: AlertNotifier | None = None,
    report_delivery_adapter: ReportDeliveryAdapter | None = None,
    warmup_transport: WarmupTransport | None = None,
    warmup_signing_key: bytes | None = None,
) -> int:
    owned_stores: list[ControlPlanePointerStore] = []
    token = _OWNED_POINTER_STORES.set(owned_stores)
    try:
        return _main_impl(
            argv,
            org_sync_runner=org_sync_runner,
            http_transport=http_transport,
            object_storage=object_storage,
            pointer_store=pointer_store,
            alert_notifier=alert_notifier,
            report_delivery_adapter=report_delivery_adapter,
            warmup_transport=warmup_transport,
            warmup_signing_key=warmup_signing_key,
        )
    finally:
        _OWNED_POINTER_STORES.reset(token)
        for store in owned_stores:
            close_fn = getattr(store, "close", None)
            if callable(close_fn):
                try:
                    close_fn()
                except Exception:
                    pass


def _main_impl(
    argv: list[str] | None = None,
    *,
    org_sync_runner: OrgSyncRunner | None = None,
    http_transport: HttpTransport | None = None,
    object_storage: ObjectStorageAdapter | None = None,
    pointer_store: ControlPlanePointerStore | None = None,
    alert_notifier: AlertNotifier | None = None,
    report_delivery_adapter: ReportDeliveryAdapter | None = None,
    warmup_transport: WarmupTransport | None = None,
    warmup_signing_key: bytes | None = None,
) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    raw_domain = getattr(args, "sub_domain", None) or args.domain
    domain_id = (
        raw_domain.strip()
        if isinstance(raw_domain, str) and raw_domain.strip()
        else resolve_default_domain_id()
    )
    lake_root = Path(getattr(args, "sub_lake_root", None) or args.lake_root).resolve()

    if args.command == "status":
        storage: ObjectStorageAdapter | None = None
        try:
            storage, cp_store = _resolve_storage_and_pointer_store(
                lake_root=lake_root,
                storage_driver=getattr(args, "storage_driver", None),
                object_storage=object_storage,
                pointer_store=pointer_store,
                http_transport=http_transport,
            )
            disk_status = LakeWriter(lake_root).inspect_status(domain_id)
            cp_pointer = cp_store.get_release_pointer(domain_id)
            storage_pointer: dict[str, Any] | None = (
                _read_storage_pointer(storage, domain_id) if cp_pointer is None else None
            )
            storage_versions = _collect_storage_versions(storage, domain_id)
            available_versions = sorted(set(disk_status.available_versions) | set(storage_versions))
            history = [asdict(item) for item in cp_store.list_pointer_history(domain_id, limit=20)]
            versions = [v.data_version for v in cp_store.list_versions(domain_id, limit=50)]
            batch_audits: list[BatchAuditRecord] = (
                cp_store.list_batch_audits(domain_id, limit=20)
                if isinstance(cp_store, BatchAuditStore)
                else []
            )
            latest_batch_audit = batch_audits[0] if batch_audits else None
            retained_fallback_active = bool(
                latest_batch_audit is not None
                and latest_batch_audit.status == "FAILED"
                and latest_batch_audit.gate_summary.get("fallbackToRetained")
            )
            active_version = (
                cp_pointer.active_version
                if cp_pointer
                else (
                    str(storage_pointer["activeVersion"])
                    if storage_pointer and storage_pointer.get("activeVersion") is not None
                    else disk_status.active_version
                )
            )
            previous_version = (
                cp_pointer.previous_version
                if cp_pointer
                else (
                    storage_pointer.get("previousVersion")
                    if storage_pointer
                    else disk_status.previous_version
                )
            )
            exists = (
                disk_status.exists
                or cp_pointer is not None
                or storage_pointer is not None
                or len(available_versions) > 0
            )
            scheduler_entries = FileSchedulerStore(lake_root).list_ledger_entries(domain_id, limit=1)
            latest_scheduler_run = (
                _ledger_record_to_dict(scheduler_entries[0]) if scheduler_entries else None
            )
            drills = RollbackDrillStore(lake_root).list_drills(domain_id, limit=1)
            latest_rollback_drill = drills[0].to_dict() if drills else None
            latest_warmup: dict[str, Any] | None = None
            if active_version and active_version != "uninitialized":
                warmup_receipt = FileWarmupLedgerStore(lake_root).get_receipt(domain_id, active_version)
                if warmup_receipt is not None:
                    latest_warmup = warmup_receipt.to_dict()
            incremental_state = load_both_checkpoints_readonly(storage, domain_id)
            status_payload: dict[str, Any] = {
                "ok": True,
                "command": "status",
                "domain_id": domain_id,
                "lake_root": str(lake_root),
                "exists": exists,
                "active_version": active_version,
                "previous_version": previous_version,
                "available_versions": available_versions,
                "storage_backend": (
                    cp_pointer.storage_backend
                    if cp_pointer
                    else (
                        storage_pointer.get("storageBackend")
                        if storage_pointer and storage_pointer.get("storageBackend") is not None
                        else storage.backend_name
                    )
                ),
                "pointer_revision": (
                    cp_pointer.pointer_revision
                    if cp_pointer
                    else (storage_pointer.get("pointerRevision") if storage_pointer else None)
                ),
                "manifest_sha256": (
                    cp_pointer.manifest_sha256
                    if cp_pointer
                    else (storage_pointer.get("manifestSha256") if storage_pointer else None)
                ),
                "is_synthetic": (
                    cp_pointer.is_synthetic
                    if cp_pointer
                    else (storage_pointer.get("isSynthetic") if storage_pointer else None)
                ),
                "source_mode": (
                    cp_pointer.source_mode
                    if cp_pointer
                    else (storage_pointer.get("sourceMode") if storage_pointer else None)
                ),
                "registered_versions": versions,
                "history": history,
                "latest_batch_audit": asdict(latest_batch_audit) if latest_batch_audit is not None else None,
                "batch_audits": [asdict(item) for item in batch_audits],
                "retained_fallback_active": retained_fallback_active,
                "latest_scheduler_run": latest_scheduler_run,
                "latest_rollback_drill": latest_rollback_drill,
                "latest_warmup": latest_warmup,
                "incremental_state": incremental_state,
            }
            if cp_pointer is not None:
                status_payload["pointer"] = pointer_record_to_json_dict(cp_pointer)
            elif storage_pointer is not None:
                status_payload["pointer"] = storage_pointer
            _print_json(status_payload)
            return 0
        except _LAKE_PUBLISH_ERRORS as exc:
            _print_json({
                "ok": False,
                "command": "status",
                "stage": "lake-status",
                "error": _sanitize_error_message(
                    str(exc),
                    extra_secrets=_extract_storage_secrets(storage),
                ),
            })
            return 1

    if args.command == "org-reconcile":
        snapshot_path = (
            Path(args.snapshot_path).resolve()
            if args.snapshot_path
            else default_org_snapshot_path(lake_root)
        )
        ok, payload = run_org_reconciliation(
            provider=args.provider,
            snapshot_path=snapshot_path,
            dry_run=bool(args.dry_run),
            force_circuit_override=bool(args.force_circuit_override),
            max_deactivation_ratio=args.max_deactivation_ratio,
            min_baseline=args.min_baseline,
            runner=org_sync_runner,
        )
        report_obj = _extract_reconcile_report(payload)
        out: dict[str, Any] = {
            "ok": ok,
            "command": "org-reconcile",
            "provider": args.provider,
            "snapshot_path": str(snapshot_path),
            "dry_run": bool(args.dry_run),
        }
        if report_obj is not None:
            out["report"] = report_obj
        if not ok:
            out["error"] = _extract_reconcile_error(payload, report_obj)
        _print_json(out)
        return 0 if ok else 1

    if args.command == "run-local":
        try:
            effective_report_date = validate_biz_date(
                args.report_date.strip()
                if isinstance(args.report_date, str)
                else _default_biz_date()
            )
        except ValueError as exc:
            _print_json({
                "ok": False,
                "command": "run-local",
                "stage": "report-date",
                "error": _sanitize_error_message(str(exc)),
            })
            return 1
        try:
            incremental_kwargs = _resolve_incremental_cli_args(args)
        except ValueError as exc:
            _print_json({
                "ok": False,
                "command": "run-local",
                "stage": "incremental-config",
                "error": _sanitize_error_message(str(exc)),
            })
            return 1
        org_reconcile_summary: dict[str, Any] | None = None
        org_snapshot_summary: dict[str, Any] | None = None
        effective_org_snapshot_path = (
            Path(args.org_snapshot).resolve()
            if args.org_snapshot
            else default_org_snapshot_path(lake_root)
        )
        if args.org_reconcile:
            snapshot_path = effective_org_snapshot_path
            ok, payload = run_org_reconciliation(
                provider=args.org_provider,
                snapshot_path=snapshot_path,
                dry_run=bool(args.dry_run),
                force_circuit_override=bool(args.force_circuit_override),
                max_deactivation_ratio=args.max_deactivation_ratio,
                min_baseline=args.min_baseline,
                runner=org_sync_runner,
            )
            report_obj = _extract_reconcile_report(payload)
            if not ok:
                err_out: dict[str, Any] = {
                    "ok": False,
                    "command": "run-local",
                    "stage": "org-reconcile",
                    "provider": args.org_provider,
                    "snapshot_path": str(snapshot_path),
                    "dry_run": bool(args.dry_run),
                    "error": _extract_reconcile_error(payload, report_obj),
                }
                if report_obj is not None:
                    err_out["report"] = report_obj
                _print_json(err_out)
                return 1
            org_reconcile_summary = {
                "provider": args.org_provider,
                "snapshot_path": str(snapshot_path),
                "report": report_obj if report_obj is not None else payload,
            }
        elif args.require_org_snapshot:
            snapshot_path = effective_org_snapshot_path
            ok, summary = validate_org_snapshot(snapshot_path)
            if not ok:
                _print_json({
                    "ok": False,
                    "command": "run-local",
                    "stage": "org-snapshot-check",
                    "snapshot_path": str(snapshot_path),
                    "error": summary.get("error", "Invalid org snapshot"),
                })
                return 1
            org_snapshot_summary = summary

        pack = resolve_domain_pack(domain_id)
        with contextlib.ExitStack() as source_stack:
            prepared = _prepare_source_inputs(
                command="run-local",
                domain_id=domain_id,
                args=args,
                pack=pack,
                http_transport=http_transport,
                source_stack=source_stack,
            )
            if prepared is None:
                return 1
            source_mode, effective_is_synthetic, source_dir, source_adapter, bindings_path, app_token = prepared

            extra_alert_secrets = (
                getattr(args, "alert_webhook_url", None),
                getattr(args, "alert_webhook_secret", None),
            )
            try:
                storage, cp_store = _resolve_storage_and_pointer_store(
                    lake_root=lake_root,
                    storage_driver=getattr(args, "storage_driver", None),
                    object_storage=object_storage,
                    pointer_store=pointer_store,
                    http_transport=http_transport,
                )
                artifact_formats = _parse_artifact_formats(getattr(args, "artifact_format", None))
                drop_ratio = (
                    float(args.gate3_max_drop_ratio)
                    if args.gate3_max_drop_ratio is not None
                    else float(os.environ.get("ETL_GATE3_MAX_DROP_RATIO") or "0.20")
                )
                spike_mult = (
                    float(args.gate3_max_spike_multiplier)
                    if args.gate3_max_spike_multiplier is not None
                    else float(os.environ.get("ETL_GATE3_MAX_SPIKE_MULTIPLIER") or "3.0")
                )
                drift_config = Gate3DriftConfig(
                    max_drop_ratio=drop_ratio,
                    max_spike_multiplier=spike_mult,
                )
                if alert_notifier is not None:
                    effective_notifier = alert_notifier
                else:
                    alert_env = dict(os.environ)
                    if args.alert_webhook_url is not None:
                        alert_env["ETL_ALERT_WEBHOOK_URL"] = args.alert_webhook_url
                    if args.alert_webhook_secret is not None:
                        alert_env["ETL_ALERT_WEBHOOK_SECRET"] = args.alert_webhook_secret
                    effective_notifier = build_alert_notifier_from_env(
                        alert_env,
                        transport=http_transport,
                    )
            except _LAKE_PUBLISH_ERRORS as exc:
                _print_json({
                    "ok": False,
                    "command": "run-local",
                    "stage": "lake-config",
                    "error": _sanitize_error_message(str(exc), extra_secrets=extra_alert_secrets),
                })
                return 1

            try:
                report = PipelineRunner(
                    pack,
                    alert_notifier=effective_notifier,
                    drift_config=drift_config,
                ).run_local(
                    source_dir=source_dir,
                    lake_root=lake_root,
                    data_version=args.version,
                    report_date=effective_report_date,
                    dry_run=bool(args.dry_run),
                    source_mode=source_mode,
                    source_adapter=source_adapter,
                    bindings_path=bindings_path,
                    app_token=app_token,
                    is_synthetic=effective_is_synthetic,
                    storage=storage,
                    pointer_store=cp_store,
                    artifact_formats=artifact_formats,
                    parquet_compression=args.parquet_compression,
                    omit_deprecated_legacy_artifacts=_default_omit_deprecated_legacy_artifacts(),
                    promote=not bool(args.no_promote),
                    batch_id=args.batch_id,
                    org_snapshot_path=effective_org_snapshot_path,
                    **incremental_kwargs,
                )
            except _LAKE_SPECIFIC_ERRORS as exc:
                _print_json({
                    "ok": False,
                    "command": "run-local",
                    "stage": "lake-publish",
                    "error": _sanitize_error_message(
                        str(exc),
                        extra_secrets=(*_extract_storage_secrets(storage), *extra_alert_secrets),
                    ),
                })
                return 1
            except _SOURCE_EXTRACT_ERRORS as exc:
                _print_json({
                    "ok": False,
                    "command": "run-local",
                    "stage": "source-extract",
                    "source": source_mode,
                    "error": _sanitize_error_message(
                        str(exc),
                        extra_secrets=(*_extract_storage_secrets(storage), *extra_alert_secrets),
                    ),
                })
                return 1

            all_extra_secrets = (*_extract_storage_secrets(storage), *extra_alert_secrets)
            sanitized_alerts: list[dict[str, Any]] = []
            for alert in report.alerts:
                alert_dict = alert.to_dict()
                alert_dict["title"] = _sanitize_error_message(str(alert_dict["title"]), extra_secrets=all_extra_secrets)
                alert_dict["message"] = _sanitize_error_message(str(alert_dict["message"]), extra_secrets=all_extra_secrets)
                sanitized_alerts.append(alert_dict)

            result_payload: dict[str, Any] = {
                "ok": report.gates_passed,
                "command": "run-local",
                "domain_id": report.domain_id,
                "batch_id": report.batch_id,
                "data_version": report.data_version,
                "report_date": effective_report_date,
                "dry_run": report.dry_run,
                "source_mode": report.source_mode,
                "is_synthetic": report.is_synthetic,
                "storage_backend": storage.backend_name,
                "gates_passed": report.gates_passed,
                "retained_version": report.retained_version,
                "fallback_to_retained": report.fallback_to_retained,
                "blocked_stage": report.blocked_stage,
                "audit_status": report.audit_record.status if report.audit_record is not None else None,
                "alerts": sanitized_alerts,
                "gates": [asdict(g) for g in report.gates],
                "active_rows": report.active_rows,
                "excluded_rows": report.excluded_rows,
                "artifact_count": report.artifact_count,
                "report_count": report.report_count,
                "pointer": report.pointer,
            }
            if report.taxonomy_manifest is not None:
                result_payload["taxonomy_manifest"] = report.taxonomy_manifest
                result_payload["taxonomy_path"] = report.taxonomy_manifest.get("path")
                result_payload["taxonomy_sha256"] = report.taxonomy_manifest.get("sha256")
            if report.schema_validation is not None:
                result_payload["schema_validation"] = _format_schema_validation_payload(
                    report.schema_validation
                )
            if org_reconcile_summary is not None:
                result_payload["org_reconciliation"] = org_reconcile_summary
            if org_snapshot_summary is not None:
                result_payload["org_snapshot"] = org_snapshot_summary
            if report.incremental_summary is not None:
                result_payload["incremental_state"] = report.incremental_summary.to_dict()
            if report.partitions_manifest is not None:
                result_payload["partitions_manifest"] = report.partitions_manifest
            _print_json(result_payload)
            return 0 if report.gates_passed else 1

    if args.command == "validate-source":
        pack = resolve_domain_pack(domain_id)
        with contextlib.ExitStack() as source_stack:
            prepared = _prepare_source_inputs(
                command="validate-source",
                domain_id=domain_id,
                args=args,
                pack=pack,
                http_transport=http_transport,
                source_stack=source_stack,
            )
            if prepared is None:
                return 1
            source_mode, effective_is_synthetic, source_dir, source_adapter, bindings_path, app_token = prepared

            try:
                validation = PipelineRunner(pack).validate_source(
                    source_mode=source_mode,
                    source_dir=source_dir,
                    source_adapter=source_adapter,
                    bindings_path=bindings_path,
                    app_token=app_token,
                    is_synthetic=effective_is_synthetic,
                )
            except _SOURCE_EXTRACT_ERRORS as exc:
                _print_json({
                    "ok": False,
                    "command": "validate-source",
                    "stage": "source-extract",
                    "source": source_mode,
                    "error": _sanitize_error_message(str(exc)),
                })
                return 1

            _print_json({
                "ok": validation["ok"],
                "command": "validate-source",
                "domain_id": validation["domain_id"],
                "source_mode": validation["source_mode"],
                "is_synthetic": validation["is_synthetic"],
                "gates": validation["gates"],
                "schema_validation": validation["schema_validation"],
            })
            return 0 if validation["ok"] else 1

    if args.command == "publish":
        if not args.dry_run and not args.yes:
            _print_json({
                "ok": False,
                "command": "publish",
                "error": "Refusing publish mutation without --yes or --dry-run",
            })
            return 1
        storage: ObjectStorageAdapter | None = None
        try:
            storage, cp_store = _resolve_storage_and_pointer_store(
                lake_root=lake_root,
                storage_driver=getattr(args, "storage_driver", None),
                object_storage=object_storage,
                pointer_store=pointer_store,
                http_transport=http_transport,
            )
            version_dir = LakeWriter(lake_root).version_dir(domain_id, args.version)
            publisher = LakePublisher(storage, cp_store)
            pub_report = publisher.publish_directory(
                domain_id,
                args.version,
                version_dir,
                dry_run=bool(args.dry_run),
                promote=not bool(args.no_promote),
                switched_by=args.switched_by,
                batch_id=args.batch_id,
            )
        except _LAKE_PUBLISH_ERRORS as exc:
            _print_json({
                "ok": False,
                "command": "publish",
                "stage": "lake-publish",
                "error": _sanitize_error_message(
                    str(exc),
                    extra_secrets=_extract_storage_secrets(storage),
                ),
            })
            return 1
        _print_json({
            "ok": True,
            "command": "publish",
            "domain_id": pub_report.domain_id,
            "data_version": pub_report.data_version,
            "dry_run": pub_report.dry_run,
            "promoted": pub_report.promoted,
            "storage_backend": pub_report.storage_backend,
            "storage_bucket": pub_report.storage_bucket,
            "storage_prefix": pub_report.storage_prefix,
            "manifest_key": pub_report.manifest_key,
            "manifest_sha256": pub_report.manifest_sha256,
            "artifact_count": pub_report.artifact_count,
            "total_byte_size": pub_report.total_byte_size,
            "verified": pub_report.verified,
            "artifacts": [asdict(a) for a in pub_report.artifacts],
            "pointer": pub_report.pointer,
        })
        return 0

    if args.command == "swap-pointer":
        if not args.dry_run and not args.yes:
            _print_json({"ok": False, "command": "swap-pointer", "error": "Refusing pointer mutation without --yes or --dry-run"})
            return 1
        storage = None
        try:
            storage, cp_store = _resolve_storage_and_pointer_store(
                lake_root=lake_root,
                storage_driver=getattr(args, "storage_driver", None),
                object_storage=object_storage,
                pointer_store=pointer_store,
                http_transport=http_transport,
            )
            publisher = LakePublisher(storage, cp_store)
            res = publisher.promote_version(
                domain_id,
                args.version,
                dry_run=bool(args.dry_run),
                switched_by=args.switched_by,
                reason=args.reason,
            )
        except _LAKE_PUBLISH_ERRORS as exc:
            _print_json({
                "ok": False,
                "command": "swap-pointer",
                "error": _sanitize_error_message(
                    str(exc),
                    extra_secrets=_extract_storage_secrets(storage),
                ),
            })
            return 1
        _print_json({"ok": True, "command": "swap-pointer", "dry_run": bool(args.dry_run), "pointer": res})
        return 0

    if args.command == "rollback":
        if not args.dry_run and not args.yes:
            _print_json({"ok": False, "command": "rollback", "error": "Refusing rollback mutation without --yes or --dry-run"})
            return 1
        storage = None
        try:
            storage, cp_store = _resolve_storage_and_pointer_store(
                lake_root=lake_root,
                storage_driver=getattr(args, "storage_driver", None),
                object_storage=object_storage,
                pointer_store=pointer_store,
                http_transport=http_transport,
            )
            publisher = LakePublisher(storage, cp_store)
            t0 = time.perf_counter()
            res = publisher.rollback_version(
                domain_id,
                args.version,
                dry_run=bool(args.dry_run),
                switched_by=args.switched_by,
                reason=args.reason,
            )
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            sla_ms = 1000.0
        except _LAKE_PUBLISH_ERRORS as exc:
            _print_json({
                "ok": False,
                "command": "rollback",
                "error": _sanitize_error_message(
                    str(exc),
                    extra_secrets=_extract_storage_secrets(storage),
                ),
            })
            return 1
        _print_json({
            "ok": True,
            "command": "rollback",
            "dry_run": bool(args.dry_run),
            "elapsed_ms": elapsed_ms,
            "sla_ms": sla_ms,
            "within_sla": elapsed_ms <= sla_ms,
            "pointer": res,
        })
        return 0

    if args.command == "rollback-drill":
        if not args.dry_run and not args.yes:
            _print_json({
                "ok": False,
                "command": "rollback-drill",
                "error": "Refusing rollback-drill mutation without --yes or --dry-run",
            })
            return 1
        storage = None
        try:
            storage, cp_store = _resolve_storage_and_pointer_store(
                lake_root=lake_root,
                storage_driver=getattr(args, "storage_driver", None),
                object_storage=object_storage,
                pointer_store=pointer_store,
                http_transport=http_transport,
            )
            receipt = run_rollback_drill(
                storage,
                domain_id,
                args.version,
                pointer_store=cp_store,
                lake_root=lake_root,
                dry_run=bool(args.dry_run),
                sla_ms=args.sla_ms,
                verify_bytes=bool(args.verify_bytes),
                switched_by=args.switched_by,
                reason=args.reason,
            )
            cp_ptr = cp_store.get_release_pointer(receipt.domain_id)
            if cp_ptr is not None:
                pointer_dict: dict[str, Any] | None = pointer_record_to_json_dict(cp_ptr)
            else:
                pkey = f"{receipt.domain_id}/current-pointer.json"
                if storage.head_object(pkey) is not None:
                    parsed_ptr = json.loads(storage.get_object(pkey).decode("utf-8"))
                    pointer_dict = dict(parsed_ptr) if isinstance(parsed_ptr, dict) else None
                else:
                    pointer_dict = None
        except _LAKE_PUBLISH_ERRORS as exc:
            _print_json({
                "ok": False,
                "command": "rollback-drill",
                "error": _sanitize_error_message(
                    str(exc),
                    extra_secrets=_extract_storage_secrets(storage),
                ),
            })
            return 1
        overall_ok = bool(receipt.ok and receipt.within_sla and receipt.immutable_artifacts_intact)
        _print_json({
            "ok": overall_ok,
            "command": "rollback-drill",
            "domain_id": receipt.domain_id,
            "dry_run": receipt.dry_run,
            "mutated": receipt.mutated,
            "from_version": receipt.from_version,
            "to_version": receipt.to_version,
            "active_version_after": receipt.active_version_after,
            "elapsed_ms": receipt.elapsed_ms,
            "sla_ms": receipt.sla_ms,
            "within_sla": receipt.within_sla,
            "immutable_artifacts_intact": receipt.immutable_artifacts_intact,
            "pointer": pointer_dict,
            "receipt": receipt.to_dict(),
        })
        return 0 if overall_ok else 1

    if args.command == "schedule-plan":
        try:
            clean_domain, eff_biz_date, window_spec = _resolve_biz_date_and_window(
                domain_id=domain_id,
                biz_date=args.biz_date,
                window_id=args.window,
                batch_start=args.batch_start,
                report_dispatch=args.report_dispatch,
            )
            plan = build_schedule_plan(
                domain_id=clean_domain,
                biz_date=eff_biz_date,
                window=window_spec,
            )
        except ValueError as exc:
            _print_json({
                "ok": False,
                "command": "schedule-plan",
                "error": _sanitize_error_message(str(exc)),
            })
            return 1
        _print_json({
            "ok": True,
            "command": "schedule-plan",
            "plan": asdict(plan),
            "window": asdict(window_spec),
        })
        return 0

    if args.command == "daily-run":
        daily_started_at = time.monotonic()
        runtime_env = resolve_runtime_env()
        all_extra_secrets = _collect_cli_secrets(args)
        try:
            clean_domain, eff_biz_date, window_spec = _resolve_biz_date_and_window(
                domain_id=domain_id,
                biz_date=args.biz_date,
                window_id=args.window,
                batch_start=args.batch_start,
                report_dispatch=args.report_dispatch,
            )
            lock_ttl_seconds = _resolve_lock_ttl_seconds(args.lock_ttl_seconds)
            incremental_kwargs = _resolve_incremental_cli_args(args)
            pack = resolve_domain_pack(clean_domain)
        except ValueError as exc:
            sanitized_err = _sanitize_error_message(str(exc), extra_secrets=all_extra_secrets)
            _print_json({
                "ok": False,
                "command": "daily-run",
                **({"env": runtime_env} if runtime_env else {}),
                "stage": "schedule-config",
                "error": sanitized_err,
            })
            emit_etl_observability(
                command="daily-run",
                domain_id=domain_id,
                ok=False,
                gates_passed=False,
                dry_run=bool(args.dry_run),
                duration_seconds=time.monotonic() - daily_started_at,
                error_message=sanitized_err,
            )
            return 1

        with contextlib.ExitStack() as source_stack:
            prepared = _prepare_source_inputs(
                command="daily-run",
                domain_id=clean_domain,
                args=args,
                pack=pack,
                http_transport=http_transport,
                source_stack=source_stack,
            )
            if prepared is None:
                return 1
            source_mode, effective_is_synthetic, source_dir, source_adapter, bindings_path, app_token = prepared

            storage: ObjectStorageAdapter | None = None
            try:
                storage, cp_store = _resolve_storage_and_pointer_store(
                    lake_root=lake_root,
                    storage_driver=getattr(args, "storage_driver", None),
                    object_storage=object_storage,
                    pointer_store=pointer_store,
                    http_transport=http_transport,
                )
                all_extra_secrets = (*all_extra_secrets, *_extract_storage_secrets(storage))
                artifact_formats = _parse_artifact_formats(getattr(args, "artifact_format", None))
                drift_config = _build_drift_config(args)
                effective_notifier = _build_effective_alert_notifier(
                    alert_notifier=alert_notifier,
                    alert_webhook_url=args.alert_webhook_url,
                    alert_webhook_secret=args.alert_webhook_secret,
                    http_transport=http_transport,
                )
                effective_delivery_adapter, eff_report_url, eff_report_secret = _resolve_delivery_adapter(
                    report_delivery_adapter=report_delivery_adapter,
                    delivery_mode=args.delivery_mode,
                    report_webhook_url=args.report_webhook_url,
                    report_webhook_secret=args.report_webhook_secret,
                    dry_run=bool(args.dry_run),
                    push_reports=not bool(args.no_push_reports),
                    http_transport=http_transport,
                )
                scheduler_store = FileSchedulerStore(
                    lake_root,
                    lock_ttl_seconds=lock_ttl_seconds,
                )
                warmup_orchestrator: ThreeTierWarmupOrchestrator | None = None
                warmup_enabled = bool(args.warmup) or _parse_bool_env("DCDN_WARMUP_ENABLED", default=False)
                if warmup_enabled:
                    warmup_cfg, warmup_secrets = _build_warmup_config_for_cli(
                        base_url=args.warmup_base_url,
                        edge_regions=args.warmup_regions,
                        max_concurrency=args.warmup_concurrency,
                        max_retries=2,
                        path_style=args.warmup_path_style,
                        http_method="GET",
                        security_epoch=None,
                        signature_ttl=DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
                        edge_only=True,
                        allow_insecure_http=bool(args.allow_insecure_http),
                        dry_run=bool(args.dry_run),
                        explicit_signing_key=warmup_signing_key,
                    )
                    all_extra_secrets = (*all_extra_secrets, *warmup_secrets)
                    warmup_orchestrator = ThreeTierWarmupOrchestrator(
                        pack,
                        warmup_cfg,
                        transport=warmup_transport,
                        lake_root=lake_root,
                    )
            except (*_LAKE_PUBLISH_ERRORS, AuthConfigurationError, ReportDeliveryError) as exc:
                sanitized_err = _sanitize_error_message(str(exc), extra_secrets=all_extra_secrets)
                _print_json({
                    "ok": False,
                    "command": "daily-run",
                    **({"env": runtime_env} if runtime_env else {}),
                    "stage": "scheduler-config",
                    "error": sanitized_err,
                })
                emit_etl_observability(
                    command="daily-run",
                    domain_id=clean_domain,
                    ok=False,
                    gates_passed=False,
                    dry_run=bool(args.dry_run),
                    duration_seconds=time.monotonic() - daily_started_at,
                    error_message=sanitized_err,
                )
                return 1

            effective_daily_org_snapshot_path = (
                Path(args.org_snapshot).resolve()
                if args.org_snapshot
                else default_org_snapshot_path(lake_root)
            )
            org_reconcile_fn: Callable[[], tuple[bool, dict[str, Any]]] | None = None
            if args.org_reconcile:
                snapshot_path = effective_daily_org_snapshot_path

                def _do_org_reconcile() -> tuple[bool, dict[str, Any]]:
                    ok_rec, payload_rec = run_org_reconciliation(
                        provider=args.org_provider,
                        snapshot_path=snapshot_path,
                        dry_run=bool(args.dry_run),
                        force_circuit_override=bool(args.force_circuit_override),
                        max_deactivation_ratio=args.max_deactivation_ratio,
                        min_baseline=args.min_baseline,
                        runner=org_sync_runner,
                    )
                    report_obj = _extract_reconcile_report(payload_rec)
                    if not ok_rec:
                        details: dict[str, Any] = {
                            "provider": args.org_provider,
                            "snapshot_path": str(snapshot_path),
                            "error": _extract_reconcile_error(payload_rec, report_obj),
                        }
                        if report_obj is not None:
                            details["report"] = report_obj
                        return False, details
                    return True, {
                        "provider": args.org_provider,
                        "snapshot_path": str(snapshot_path),
                        "report": report_obj if report_obj is not None else payload_rec,
                    }

                org_reconcile_fn = _do_org_reconcile

            target_resolver = _build_cli_target_resolver(
                pack,
                report_webhook_url=args.report_webhook_url,
                report_webhook_secret=args.report_webhook_secret,
                eff_report_url=eff_report_url,
                eff_report_secret=eff_report_secret,
            )

            orchestrator = DailyBatchOrchestrator(
                pack,
                lake_root=lake_root,
                scheduler_store=scheduler_store,
                storage=storage,
                pointer_store=cp_store,
                alert_notifier=effective_notifier,
                delivery_adapter=effective_delivery_adapter,
                drift_config=drift_config,
                warmup_orchestrator=warmup_orchestrator,
            )
            try:
                result = orchestrator.run_daily(
                    biz_date=eff_biz_date,
                    window_id=window_spec.window_id,
                    source_mode=source_mode,
                    source_dir=source_dir,
                    source_adapter=source_adapter,
                    bindings_path=bindings_path,
                    app_token=app_token,
                    is_synthetic=effective_is_synthetic,
                    data_version=args.version,
                    dry_run=bool(args.dry_run),
                    force=bool(args.force),
                    promote=not bool(args.no_promote),
                    push_reports=not bool(args.no_push_reports),
                    artifact_formats=artifact_formats,
                    parquet_compression=args.parquet_compression,
                    omit_deprecated_legacy_artifacts=_default_omit_deprecated_legacy_artifacts(),
                    org_reconcile_fn=org_reconcile_fn,
                    target_resolver=target_resolver,
                    batch_id=args.batch_id,
                    org_snapshot_path=effective_daily_org_snapshot_path,
                    **incremental_kwargs,
                )
            except SchedulerLockConflictError as exc:
                sanitized_err = _sanitize_error_message(str(exc), extra_secrets=all_extra_secrets)
                _print_json({
                    "ok": False,
                    "command": "daily-run",
                    **({"env": runtime_env} if runtime_env else {}),
                    "stage": "scheduler-lock",
                    "error": sanitized_err,
                })
                emit_etl_observability(
                    command="daily-run",
                    domain_id=clean_domain,
                    ok=False,
                    gates_passed=False,
                    dry_run=bool(args.dry_run),
                    duration_seconds=time.monotonic() - daily_started_at,
                    error_message=sanitized_err,
                )
                return 1
            except (*_LAKE_PUBLISH_ERRORS, *_SOURCE_EXTRACT_ERRORS, ReportDeliveryError) as exc:
                sanitized_err = _sanitize_error_message(str(exc), extra_secrets=all_extra_secrets)
                _print_json({
                    "ok": False,
                    "command": "daily-run",
                    **({"env": runtime_env} if runtime_env else {}),
                    "stage": "daily-run",
                    "error": sanitized_err,
                })
                emit_etl_observability(
                    command="daily-run",
                    domain_id=clean_domain,
                    ok=False,
                    gates_passed=False,
                    dry_run=bool(args.dry_run),
                    duration_seconds=time.monotonic() - daily_started_at,
                    error_message=sanitized_err,
                )
                return 1

            run_report = result.pipeline_report
            if run_report is not None:
                gates_passed = bool(run_report.gates_passed)
                batch_id_val = run_report.batch_id
                eff_is_synthetic_out = bool(run_report.is_synthetic)
                eff_source_mode_out = run_report.source_mode
                pointer_val = run_report.pointer
            else:
                batch_id_val = (
                    result.ledger_record.batch_id
                    if result.ledger_record is not None
                    else args.batch_id
                )
                eff_is_synthetic_out = effective_is_synthetic
                eff_source_mode_out = source_mode
                if result.skipped_duplicate and result.ledger_record is not None and result.ledger_record.status == "SUCCEEDED":
                    gates_passed = True
                elif result.blocked_stage is not None or result.status in ("BLOCKED", "FAILED"):
                    gates_passed = False
                else:
                    gates_passed = bool(result.ok)
                cp_ptr = cp_store.get_release_pointer(clean_domain)
                pointer_val = pointer_record_to_json_dict(cp_ptr) if cp_ptr is not None else None

            out_payload: dict[str, Any] = {
                "ok": bool(result.ok),
                "command": "daily-run",
                **({"env": runtime_env} if runtime_env else {}),
                "domain_id": result.domain_id,
                "biz_date": result.biz_date,
                "window_id": result.window_id,
                "run_id": result.run_id,
                "batch_id": batch_id_val,
                "data_version": result.data_version,
                "active_version": result.active_version_after,
                "retained_version": result.retained_version,
                "fallback_to_retained": result.fallback_to_retained,
                "dry_run": result.dry_run,
                "force": bool(args.force),
                "skipped_duplicate": result.skipped_duplicate,
                "gates_passed": gates_passed,
                "blocked_stage": result.blocked_stage,
                "is_synthetic": eff_is_synthetic_out,
                "source_mode": eff_source_mode_out,
                "reports_dispatched": result.reports_dispatched,
                "report_targets_sent": list(result.report_targets_sent),
                "report_targets_failed": list(result.report_targets_failed),
                "deliveries": _sanitize_receipt_list(result.receipts, all_extra_secrets),
                "alerts": _sanitize_alert_list(result.alerts, all_extra_secrets),
                "pointer": pointer_val,
            }
            if result.warmup_receipt is not None:
                out_payload["warmup"] = result.warmup_receipt.to_dict()
            if run_report is not None and run_report.incremental_summary is not None:
                out_payload["incremental_state"] = run_report.incremental_summary.to_dict()
            if run_report is not None and run_report.partitions_manifest is not None:
                out_payload["partitions_manifest"] = run_report.partitions_manifest
            if result.error:
                out_payload["error"] = _sanitize_error_message(
                    result.error,
                    extra_secrets=all_extra_secrets,
                )
            _print_json(out_payload)
            emit_etl_observability(
                command="daily-run",
                domain_id=result.domain_id,
                ok=bool(result.ok),
                gates_passed=gates_passed,
                dry_run=bool(result.dry_run),
                duration_seconds=time.monotonic() - daily_started_at,
                error_message=out_payload.get("error"),
            )
            return 0 if result.ok else 1

    if args.command == "warmup-slices":
        all_extra_secrets: tuple[str | None, ...] = (
            _resolve_env_nonempty("AUTH_EDGE_SIGNING_SECRET"),
            _resolve_env_nonempty("AUTH_SESSION_SECRET"),
        )
        storage: ObjectStorageAdapter | None = None
        try:
            clean_domain = validate_lake_identifier(domain_id, "domain_id")
            pack = resolve_domain_pack(clean_domain)
            storage, cp_store = _resolve_storage_and_pointer_store(
                lake_root=lake_root,
                storage_driver=getattr(args, "storage_driver", None),
                object_storage=object_storage,
                pointer_store=pointer_store,
                http_transport=http_transport,
            )
            all_extra_secrets = (*all_extra_secrets, *_extract_storage_secrets(storage))
            if args.version is not None:
                target_version = validate_lake_identifier(str(args.version).strip(), "version")
            else:
                cp_ptr = cp_store.get_release_pointer(clean_domain)
                if cp_ptr is not None:
                    target_version = cp_ptr.active_version
                else:
                    disk_status = LakeWriter(lake_root).inspect_status(clean_domain)
                    if not disk_status.active_version:
                        _print_json({
                            "ok": False,
                            "command": "warmup-slices",
                            "domain_id": clean_domain,
                            "stage": "version-resolve",
                            "error": f"No active release pointer found for domain {clean_domain!r}; pass --version explicitly",
                        })
                        return 1
                    target_version = disk_status.active_version

            warmup_cfg, warmup_secrets = _build_warmup_config_for_cli(
                base_url=args.base_url,
                edge_regions=args.edge_regions,
                max_concurrency=args.max_concurrency,
                max_retries=args.max_retries,
                path_style=args.path_style,
                http_method=args.http_method,
                security_epoch=args.security_epoch,
                signature_ttl=args.signature_ttl,
                edge_only=not bool(args.include_non_edge),
                allow_insecure_http=bool(args.allow_insecure_http),
                dry_run=bool(args.dry_run),
                explicit_signing_key=warmup_signing_key,
            )
            all_extra_secrets = (*all_extra_secrets, *warmup_secrets)
        except (*_LAKE_PUBLISH_ERRORS,) as exc:
            _print_json({
                "ok": False,
                "command": "warmup-slices",
                "stage": "warmup-config",
                "error": _sanitize_error_message(str(exc), extra_secrets=all_extra_secrets),
            })
            return 1

        release_manifest = _load_release_manifest_for_warmup(
            storage,
            lake_root,
            clean_domain,
            target_version,
        )
        warmup_orchestrator = ThreeTierWarmupOrchestrator(
            pack,
            warmup_cfg,
            transport=warmup_transport,
            lake_root=lake_root,
        )
        try:
            receipt = warmup_orchestrator.run_warmup(
                data_version=target_version,
                dry_run=bool(args.dry_run),
                force=bool(args.force),
                release_manifest=release_manifest,
            )
        except Exception as exc:
            _print_json({
                "ok": False,
                "command": "warmup-slices",
                "domain_id": clean_domain,
                "data_version": target_version,
                "stage": "warmup-exec",
                "error": _sanitize_error_message(str(exc), extra_secrets=all_extra_secrets),
            })
            return 1

        warmup_payload: dict[str, Any] = {
            "command": "warmup-slices",
            **receipt.to_dict(),
        }
        if warmup_payload.get("error"):
            warmup_payload["error"] = _sanitize_error_message(
                str(warmup_payload["error"]),
                extra_secrets=all_extra_secrets,
            )
        _print_json(warmup_payload)
        return 0 if receipt.ok else 1

    if args.command == "push-report":
        all_extra_secrets = _collect_cli_secrets(args, storage=object_storage)
        try:
            clean_domain, eff_biz_date, window_spec = _resolve_biz_date_and_window(
                domain_id=domain_id,
                biz_date=args.biz_date,
                window_id=args.window,
                batch_start=args.batch_start,
                report_dispatch=args.report_dispatch,
            )
            lock_ttl_seconds = _resolve_lock_ttl_seconds(args.lock_ttl_seconds)
            pack = resolve_domain_pack(clean_domain)
            effective_notifier = _build_effective_alert_notifier(
                alert_notifier=alert_notifier,
                alert_webhook_url=args.alert_webhook_url,
                alert_webhook_secret=args.alert_webhook_secret,
                http_transport=http_transport,
            )
            effective_delivery_adapter, eff_report_url, eff_report_secret = _resolve_delivery_adapter(
                report_delivery_adapter=report_delivery_adapter,
                delivery_mode=args.delivery_mode,
                report_webhook_url=args.report_webhook_url,
                report_webhook_secret=args.report_webhook_secret,
                dry_run=bool(args.dry_run),
                push_reports=True,
                http_transport=http_transport,
            )
            scheduler_store = FileSchedulerStore(
                lake_root,
                lock_ttl_seconds=lock_ttl_seconds,
            )
        except (ValueError, AuthConfigurationError, ReportDeliveryError) as exc:
            _print_json({
                "ok": False,
                "command": "push-report",
                "stage": "scheduler-config",
                "error": _sanitize_error_message(str(exc), extra_secrets=all_extra_secrets),
            })
            return 1

        target_resolver = _build_cli_target_resolver(
            pack,
            report_webhook_url=args.report_webhook_url,
            report_webhook_secret=args.report_webhook_secret,
            eff_report_url=eff_report_url,
            eff_report_secret=eff_report_secret,
        )

        orchestrator = DailyBatchOrchestrator(
            pack,
            lake_root=lake_root,
            scheduler_store=scheduler_store,
            storage=object_storage,
            pointer_store=pointer_store,
            alert_notifier=effective_notifier,
            delivery_adapter=effective_delivery_adapter,
        )
        try:
            push_res = orchestrator.push_reports(
                biz_date=eff_biz_date,
                window_id=window_spec.window_id,
                data_version=args.version,
                dry_run=bool(args.dry_run),
                force=bool(args.force),
                target_keys=args.targets,
                target_resolver=target_resolver,
            )
        except SchedulerLockConflictError as exc:
            _print_json({
                "ok": False,
                "command": "push-report",
                "stage": "scheduler-lock",
                "error": _sanitize_error_message(str(exc), extra_secrets=all_extra_secrets),
            })
            return 1
        except (ValueError, OSError, ReportDeliveryError) as exc:
            _print_json({
                "ok": False,
                "command": "push-report",
                "stage": "push-report",
                "error": _sanitize_error_message(str(exc), extra_secrets=all_extra_secrets),
            })
            return 1

        push_payload: dict[str, Any] = {
            "ok": bool(push_res.ok),
            "command": "push-report",
            "domain_id": push_res.domain_id,
            "biz_date": push_res.biz_date,
            "window_id": push_res.window_id,
            "data_version": push_res.data_version,
            "dry_run": push_res.dry_run,
            "force": bool(args.force),
            "skipped_duplicate": push_res.skipped_duplicate,
            "reports_dispatched": push_res.reports_dispatched,
            "report_targets_sent": list(push_res.report_targets_sent),
            "report_targets_failed": list(push_res.report_targets_failed),
            "deliveries": _sanitize_receipt_list(push_res.receipts, all_extra_secrets),
            "alerts": _sanitize_alert_list(push_res.alerts, all_extra_secrets),
        }
        if push_res.error:
            push_payload["error"] = _sanitize_error_message(
                push_res.error,
                extra_secrets=all_extra_secrets,
            )
        _print_json(push_payload)
        return 0 if push_res.ok else 1

    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
