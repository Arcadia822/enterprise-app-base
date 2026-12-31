from __future__ import annotations

import contextlib
import datetime as dt
import json
import logging
import os
import re
import socket
import tempfile
import threading
import time
import uuid
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Literal, Mapping, Protocol, Sequence, runtime_checkable

fcntl: Any
try:
    import fcntl
except ImportError:
    fcntl = None

from .runtime_kit import UpstreamTableSource

from .alerts import AlertEvent, AlertNotifier, sanitize_sensitive_text
from .control_plane import (
    ControlPlanePointerStore,
    FileControlPlanePointerStore,
    validate_lake_identifier,
)
from .gates import Gate3DriftConfig
from .incremental import IncrementalSyncOptions, SyncMode
from .object_storage import ObjectStorageAdapter, ObjectStorageError
from .parquet import DEFAULT_PARQUET_COMPRESSION
from .protocols import EtlDomainPack, GatePolicyConfig, ReportPayload, ReportScope
from .report_delivery import (
    DeliveryChannelType,
    DryRunReportDeliveryAdapter,
    ReportDeliveryAdapter,
    ReportDeliveryReceipt,
    ReportTarget,
)
from .runner import PipelineRunReport, PipelineRunner
from .warmup import ThreeTierWarmupOrchestrator, WarmupReceipt

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
DEFAULT_TIMEZONE_NAME = "Asia/Shanghai"
DEFAULT_WINDOW_ID = "1900"
DEFAULT_BATCH_START_HHMM = "19:00"
DEFAULT_REPORT_DISPATCH_HHMM = "19:00"

_MIN_WINDOW_MINUTES = 19 * 60
_MAX_WINDOW_MINUTES = 19 * 60 + 59
_BIZ_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_HHMM_RE = re.compile(r"^(\d{2}):(\d{2})$")
_WINDOW_ID_SINGLE_RE = re.compile(r"^(\d{2})(\d{2})$")
_WINDOW_ID_HHMM_RE = re.compile(r"^(\d{2})(\d{2})-(\d{2})(\d{2})$")
_LOGGER = logging.getLogger("local_bi_etl_core.scheduler")

LedgerStatus = Literal["RUNNING", "SUCCEEDED", "BLOCKED", "FAILED"]


class SchedulerLockConflictError(RuntimeError):
    """Raised when an active single-writer run lock is already held."""


def validate_biz_date(biz_date: str) -> str:
    """Validate strict YYYY-MM-DD business date string."""
    if not isinstance(biz_date, str) or not _BIZ_DATE_RE.fullmatch(biz_date):
        raise ValueError(f"biz_date must match YYYY-MM-DD: {biz_date!r}")
    try:
        dt.date.fromisoformat(biz_date)
    except ValueError as exc:
        raise ValueError(f"Invalid calendar biz_date: {biz_date!r}") from exc
    return biz_date


def _parse_hhmm_minutes(value: str, label: str) -> tuple[str, int]:
    if not isinstance(value, str):
        raise ValueError(f"{label} must be an HH:MM string: {value!r}")
    cleaned = value.strip()
    match = _HHMM_RE.fullmatch(cleaned)
    if match is None:
        raise ValueError(f"{label} must match HH:MM: {value!r}")
    hour = int(match.group(1))
    minute = int(match.group(2))
    if hour > 23 or minute > 59:
        raise ValueError(f"{label} out of clock range: {value!r}")
    return cleaned, hour * 60 + minute


@dataclass(frozen=True)
class ScheduleWindowConfig:
    """Configurable batch schedule window policy (backward-compatible 19:00 Asia/Shanghai default)."""

    timezone: str = DEFAULT_TIMEZONE_NAME
    window_id: str = DEFAULT_WINDOW_ID
    batch_start_hhmm: str = DEFAULT_BATCH_START_HHMM
    report_dispatch_hhmm: str = DEFAULT_REPORT_DISPATCH_HHMM
    allowed_window_start_hhmm: str = "19:00"
    allowed_window_end_hhmm: str = "19:59"

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> ScheduleWindowConfig:
        src = os.environ if env is None else env
        tz = (src.get("ETL_SCHEDULE_TIMEZONE") or DEFAULT_TIMEZONE_NAME).strip() or DEFAULT_TIMEZONE_NAME
        win_id = (src.get("ETL_SCHEDULE_WINDOW_ID") or DEFAULT_WINDOW_ID).strip() or DEFAULT_WINDOW_ID
        b_start = (src.get("ETL_SCHEDULE_BATCH_START") or DEFAULT_BATCH_START_HHMM).strip() or DEFAULT_BATCH_START_HHMM
        r_disp = (src.get("ETL_SCHEDULE_REPORT_DISPATCH") or DEFAULT_REPORT_DISPATCH_HHMM).strip() or DEFAULT_REPORT_DISPATCH_HHMM
        allow_start = (src.get("ETL_SCHEDULE_ALLOWED_START") or "").strip()
        allow_end = (src.get("ETL_SCHEDULE_ALLOWED_END") or "").strip()
        if not allow_start:
            allow_start = "19:00" if b_start.startswith("19:") else "00:00"
        if not allow_end:
            allow_end = "19:59" if r_disp.startswith("19:") else "23:59"
        return cls(
            timezone=tz,
            window_id=win_id,
            batch_start_hhmm=b_start,
            report_dispatch_hhmm=r_disp,
            allowed_window_start_hhmm=allow_start,
            allowed_window_end_hhmm=allow_end,
        )


def _resolve_tzinfo(tz_name: str) -> dt.tzinfo:
    cleaned = (tz_name or DEFAULT_TIMEZONE_NAME).strip()
    if cleaned in ("Asia/Shanghai", "UTC+8", "+08:00"):
        return TZ_UTC8
    try:
        return ZoneInfo(cleaned)
    except ZoneInfoNotFoundError as exc:
        raise ValueError(f"Unsupported timezone: {tz_name!r}") from exc


@dataclass(frozen=True)
class DailyWindowSpec:
    window_id: str
    timezone: str = DEFAULT_TIMEZONE_NAME
    batch_start_hhmm: str = DEFAULT_BATCH_START_HHMM
    report_dispatch_hhmm: str = DEFAULT_REPORT_DISPATCH_HHMM


@dataclass(frozen=True)
class SchedulePlan:
    domain_id: str
    biz_date: str
    window_id: str
    timezone: str
    batch_start_at: str
    report_dispatch_at: str
    evaluated_at: str
    within_window: bool


def resolve_daily_window(
    window_id: str | None = None,
    *,
    batch_start: str | None = None,
    report_dispatch: str | None = None,
    timezone: str | None = None,
    allowed_start: str | None = None,
    allowed_end: str | None = None,
    schedule_config: ScheduleWindowConfig | None = None,
) -> DailyWindowSpec:
    """Resolve and fail-closed validate a daily window against ScheduleWindowConfig (default 19:00-19:59 Asia/Shanghai)."""
    cfg = schedule_config or ScheduleWindowConfig()
    eff_tz = (timezone or cfg.timezone or DEFAULT_TIMEZONE_NAME).strip()
    _resolve_tzinfo(eff_tz)
    _, min_mins = _parse_hhmm_minutes(
        allowed_start if allowed_start is not None else cfg.allowed_window_start_hhmm,
        "allowed_start",
    )
    _, max_mins = _parse_hhmm_minutes(
        allowed_end if allowed_end is not None else cfg.allowed_window_end_hhmm,
        "allowed_end",
    )
    eff_window_id = (window_id or cfg.window_id or DEFAULT_WINDOW_ID).strip()
    validate_lake_identifier(eff_window_id, "window_id")

    bounds_label = (
        f"{allowed_start or cfg.allowed_window_start_hhmm}-"
        f"{allowed_end or cfg.allowed_window_end_hhmm} {eff_tz}"
    )
    parsed_start: str | None = None
    parsed_dispatch: str | None = None
    single_match = _WINDOW_ID_SINGLE_RE.fullmatch(eff_window_id)
    win_match = _WINDOW_ID_HHMM_RE.fullmatch(eff_window_id)
    if single_match is not None:
        hhmm = f"{single_match.group(1)}:{single_match.group(2)}"
        _, w_mins = _parse_hhmm_minutes(hhmm, "window_id")
        if w_mins < min_mins or w_mins > max_mins:
            raise ValueError(f"window_id {eff_window_id!r} must lie within {bounds_label}")
        parsed_start = hhmm
        parsed_dispatch = hhmm
    elif win_match is not None:
        parsed_start = f"{win_match.group(1)}:{win_match.group(2)}"
        parsed_dispatch = f"{win_match.group(3)}:{win_match.group(4)}"
        _, w_start_mins = _parse_hhmm_minutes(parsed_start, "window_id start")
        _, w_end_mins = _parse_hhmm_minutes(parsed_dispatch, "window_id end")
        if w_start_mins < min_mins or w_end_mins > max_mins or w_start_mins > w_end_mins:
            raise ValueError(
                f"window_id {eff_window_id!r} must lie within {bounds_label} with start <= end"
            )

    eff_start_raw = batch_start if batch_start is not None else parsed_start
    eff_dispatch_raw = report_dispatch if report_dispatch is not None else parsed_dispatch
    if eff_start_raw is None or eff_dispatch_raw is None:
        raise ValueError(
            f"Unrecognized window_id {eff_window_id!r}; expected HHMM or HHMM-HHMM within {bounds_label} or explicit batch_start/report_dispatch"
        )

    eff_start, start_mins = _parse_hhmm_minutes(eff_start_raw, "batch_start")
    eff_dispatch, dispatch_mins = _parse_hhmm_minutes(eff_dispatch_raw, "report_dispatch")
    if start_mins < min_mins or dispatch_mins > max_mins:
        raise ValueError(
            f"Daily window {eff_start}-{eff_dispatch} must lie strictly within {bounds_label}"
        )
    if start_mins > dispatch_mins:
        raise ValueError(
            f"batch_start ({eff_start}) must not be later than report_dispatch ({eff_dispatch})"
        )

    return DailyWindowSpec(
        window_id=eff_window_id,
        timezone=eff_tz,
        batch_start_hhmm=eff_start,
        report_dispatch_hhmm=eff_dispatch,
    )


def build_schedule_plan(
    *,
    domain_id: str,
    biz_date: str,
    window: DailyWindowSpec | None = None,
    now: dt.datetime | None = None,
    schedule_config: ScheduleWindowConfig | None = None,
) -> SchedulePlan:
    """Build a concrete schedule plan for (domain_id, biz_date, window)."""
    clean_domain = validate_lake_identifier(domain_id, "domain_id")
    clean_date = validate_biz_date(biz_date)
    eff_window = window or resolve_daily_window(schedule_config=schedule_config)
    start_str, _ = _parse_hhmm_minutes(eff_window.batch_start_hhmm, "batch_start_hhmm")
    dispatch_str, _ = _parse_hhmm_minutes(eff_window.report_dispatch_hhmm, "report_dispatch_hhmm")
    resolve_daily_window(
        eff_window.window_id,
        batch_start=start_str,
        report_dispatch=dispatch_str,
        timezone=eff_window.timezone,
        schedule_config=schedule_config,
    )

    tzinfo = _resolve_tzinfo(eff_window.timezone)
    date_obj = dt.date.fromisoformat(clean_date)
    sh, sm = (int(p) for p in start_str.split(":"))
    eh, em = (int(p) for p in dispatch_str.split(":"))
    start_dt = dt.datetime(date_obj.year, date_obj.month, date_obj.day, sh, sm, 0, tzinfo=tzinfo)
    dispatch_dt = dt.datetime(date_obj.year, date_obj.month, date_obj.day, eh, em, 0, tzinfo=tzinfo)

    if now is None:
        eval_dt = dt.datetime.now(tzinfo)
    elif now.tzinfo is None:
        eval_dt = now.replace(tzinfo=tzinfo)
    else:
        eval_dt = now.astimezone(tzinfo)

    return SchedulePlan(
        domain_id=clean_domain,
        biz_date=clean_date,
        window_id=eff_window.window_id,
        timezone=eff_window.timezone,
        batch_start_at=start_dt.isoformat(),
        report_dispatch_at=dispatch_dt.isoformat(),
        evaluated_at=eval_dt.isoformat(),
        within_window=(start_dt <= eval_dt <= dispatch_dt),
    )


@dataclass(frozen=True)
class RunLockRecord:
    lock_key: str
    domain_id: str
    biz_date: str
    window_id: str
    owner_run_id: str
    pid: int
    hostname: str
    acquired_at: str
    expires_at: str


@dataclass(frozen=True)
class IdempotencyLedgerRecord:
    idempotency_key: str
    domain_id: str
    biz_date: str
    window_id: str
    run_id: str
    batch_id: str | None
    data_version: str | None
    active_version_after: str | None
    status: LedgerStatus
    reports_dispatched: bool
    report_targets_sent: tuple[str, ...]
    report_targets_failed: tuple[str, ...]
    fallback_to_retained: bool
    blocked_stage: str | None
    error: str | None
    started_at: str
    completed_at: str | None


@dataclass(frozen=True)
class DailyReportArchiveEntry:
    domain_id: str
    report_date: str
    target_key: str
    report_scope: ReportScope
    report_type: Literal["DAILY", "MTD"]
    data_version: str
    data_cutoff_date: str
    is_fallback_yesterday: bool
    is_synthetic: bool
    title: str
    summary: dict[str, Any]
    rendered_zh: str
    rendered_en: str
    created_at: str


@dataclass(frozen=True)
class DailyRunResult:
    ok: bool
    domain_id: str
    biz_date: str
    window_id: str
    idempotency_key: str
    run_id: str
    dry_run: bool
    skipped_duplicate: bool
    status: Literal["RUNNING", "SUCCEEDED", "BLOCKED", "FAILED", "DRY_RUN"]
    data_version: str | None = None
    active_version_after: str | None = None
    retained_version: str | None = None
    fallback_to_retained: bool = False
    blocked_stage: str | None = None
    reports_dispatched: bool = False
    report_targets_sent: tuple[str, ...] = ()
    report_targets_failed: tuple[str, ...] = ()
    receipts: tuple[ReportDeliveryReceipt, ...] = ()
    alerts: tuple[AlertEvent, ...] = ()
    pipeline_report: PipelineRunReport | None = None
    ledger_record: IdempotencyLedgerRecord | None = None
    error: str | None = None
    warmup_receipt: WarmupReceipt | None = None


@dataclass(frozen=True)
class PushReportResult:
    ok: bool
    domain_id: str
    biz_date: str
    window_id: str
    idempotency_key: str
    data_version: str | None
    dry_run: bool
    skipped_duplicate: bool
    reports_dispatched: bool
    report_targets_sent: tuple[str, ...] = ()
    report_targets_failed: tuple[str, ...] = ()
    receipts: tuple[ReportDeliveryReceipt, ...] = ()
    alerts: tuple[AlertEvent, ...] = ()
    ledger_record: IdempotencyLedgerRecord | None = None
    error: str | None = None


@runtime_checkable
class SchedulerStore(Protocol):
    def acquire_lock(
        self,
        domain_id: str,
        biz_date: str,
        window_id: str,
        *,
        owner_run_id: str,
        ttl_seconds: int | None = None,
    ) -> RunLockRecord: ...

    def release_lock(self, lock: RunLockRecord) -> bool: ...

    def get_ledger_entry(
        self,
        domain_id: str,
        biz_date: str,
        window_id: str,
    ) -> IdempotencyLedgerRecord | None: ...

    def upsert_ledger_entry(self, record: IdempotencyLedgerRecord) -> None: ...

    def list_ledger_entries(
        self,
        domain_id: str,
        *,
        limit: int = 50,
    ) -> list[IdempotencyLedgerRecord]: ...

    def save_daily_reports(
        self,
        domain_id: str,
        biz_date: str,
        entries: Sequence[DailyReportArchiveEntry],
    ) -> None: ...

    def load_daily_reports(
        self,
        domain_id: str,
        biz_date: str,
    ) -> list[DailyReportArchiveEntry]: ...


def _atomic_write_json(target: Path, payload: Any) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp_", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fp:
            fp.write(text)
        os.replace(tmp_name, target)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def _parse_iso_dt(value: str) -> dt.datetime:
    parsed = dt.datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=TZ_UTC8)
    return parsed.astimezone(TZ_UTC8)


def _ledger_to_dict(rec: IdempotencyLedgerRecord) -> dict[str, Any]:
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


def _ledger_from_dict(raw: dict[str, Any]) -> IdempotencyLedgerRecord:
    return IdempotencyLedgerRecord(
        idempotency_key=str(raw["idempotency_key"]),
        domain_id=str(raw["domain_id"]),
        biz_date=str(raw["biz_date"]),
        window_id=str(raw["window_id"]),
        run_id=str(raw["run_id"]),
        batch_id=raw.get("batch_id"),
        data_version=raw.get("data_version"),
        active_version_after=raw.get("active_version_after"),
        status=raw["status"],
        reports_dispatched=bool(raw.get("reports_dispatched", False)),
        report_targets_sent=tuple(str(x) for x in (raw.get("report_targets_sent") or ())),
        report_targets_failed=tuple(str(x) for x in (raw.get("report_targets_failed") or ())),
        fallback_to_retained=bool(raw.get("fallback_to_retained", False)),
        blocked_stage=raw.get("blocked_stage"),
        error=raw.get("error"),
        started_at=str(raw["started_at"]),
        completed_at=raw.get("completed_at"),
    )


def _archive_to_dict(entry: DailyReportArchiveEntry) -> dict[str, Any]:
    return {
        "domain_id": entry.domain_id,
        "report_date": entry.report_date,
        "target_key": entry.target_key,
        "report_scope": entry.report_scope,
        "report_type": entry.report_type,
        "data_version": entry.data_version,
        "data_cutoff_date": entry.data_cutoff_date,
        "is_fallback_yesterday": bool(entry.is_fallback_yesterday),
        "is_synthetic": bool(entry.is_synthetic),
        "title": entry.title,
        "summary": dict(entry.summary),
        "rendered_zh": entry.rendered_zh,
        "rendered_en": entry.rendered_en,
        "created_at": entry.created_at,
    }


def _archive_from_dict(raw: dict[str, Any]) -> DailyReportArchiveEntry:
    return DailyReportArchiveEntry(
        domain_id=str(raw["domain_id"]),
        report_date=str(raw["report_date"]),
        target_key=str(raw["target_key"]),
        report_scope=raw.get("report_scope", "department"),
        report_type=raw.get("report_type", "DAILY"),
        data_version=str(raw["data_version"]),
        data_cutoff_date=str(raw.get("data_cutoff_date") or raw["report_date"]),
        is_fallback_yesterday=bool(raw.get("is_fallback_yesterday", False)),
        is_synthetic=bool(raw.get("is_synthetic", True)),
        title=str(raw["title"]),
        summary=dict(raw.get("summary") or {}),
        rendered_zh=str(raw.get("rendered_zh") or ""),
        rendered_en=str(raw.get("rendered_en") or ""),
        created_at=str(raw.get("created_at") or ""),
    )


class FileSchedulerStore:
    """Filesystem-backed single-writer lock, idempotency ledger, and daily report archive store."""

    def __init__(
        self,
        lake_root: Path,
        *,
        wall_clock: Callable[[], float] | None = None,
        lock_ttl_seconds: int = 3600,
    ) -> None:
        if isinstance(lock_ttl_seconds, bool) or not isinstance(lock_ttl_seconds, int) or lock_ttl_seconds <= 0:
            raise ValueError("lock_ttl_seconds must be a positive integer")
        self._lake_root = Path(lake_root)
        self._wall_clock = wall_clock
        self._lock_ttl_seconds = lock_ttl_seconds
        self._thread_lock = threading.RLock()

    def _now_epoch(self) -> float:
        return time.time() if self._wall_clock is None else float(self._wall_clock())

    def _safe_path(self, *parts: str) -> Path:
        root_resolved = self._lake_root.resolve()
        cur = self._lake_root
        for part in parts:
            cur = cur / part
            if cur.is_symlink():
                raise ValueError(f"Symlink not allowed in scheduler path: {cur}")
        candidate = cur
        resolved = candidate.resolve()
        try:
            resolved.relative_to(root_resolved)
        except ValueError as exc:
            raise ValueError(f"Scheduler path escapes lake_root: {candidate}") from exc
        return candidate

    def _lock_guard_path(self, domain_id: str, biz_date: str, window_id: str) -> Path:
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        clean_date = validate_biz_date(biz_date)
        clean_window = validate_lake_identifier(window_id, "window_id")
        return self._safe_path(
            "_control",
            "scheduler",
            "locks",
            f"{clean_domain}__{clean_date}__{clean_window}.guard",
        )

    @contextlib.contextmanager
    def _process_lock_guard(self, domain_id: str, biz_date: str, window_id: str) -> Any:
        guard_path = self._lock_guard_path(domain_id, biz_date, window_id)
        guard_path.parent.mkdir(parents=True, exist_ok=True)
        if guard_path.is_symlink():
            raise ValueError(f"Symlink not allowed in scheduler guard path: {guard_path}")
        if fcntl is None:
            yield
            return
        fd = os.open(str(guard_path), os.O_CREAT | os.O_RDWR, 0o644)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)

    def _lock_path(self, domain_id: str, biz_date: str, window_id: str) -> Path:
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        clean_date = validate_biz_date(biz_date)
        clean_window = validate_lake_identifier(window_id, "window_id")
        return self._safe_path(
            "_control",
            "scheduler",
            "locks",
            f"{clean_domain}__{clean_date}__{clean_window}.lock.json",
        )

    def _ledger_path(self, domain_id: str) -> Path:
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        return self._safe_path("_control", "scheduler", "ledger", f"{clean_domain}.json")

    def _reports_path(self, domain_id: str, biz_date: str) -> Path:
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        clean_date = validate_biz_date(biz_date)
        return self._safe_path("_control", "daily-reports", clean_domain, f"{clean_date}.json")

    def acquire_lock(
        self,
        domain_id: str,
        biz_date: str,
        window_id: str,
        *,
        owner_run_id: str,
        ttl_seconds: int | None = None,
    ) -> RunLockRecord:
        if not isinstance(owner_run_id, str) or not owner_run_id.strip():
            raise ValueError("owner_run_id must be a non-empty string")
        eff_ttl = self._lock_ttl_seconds if ttl_seconds is None else ttl_seconds
        if isinstance(eff_ttl, bool) or not isinstance(eff_ttl, int) or eff_ttl <= 0:
            raise ValueError("ttl_seconds must be a positive integer")

        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        clean_date = validate_biz_date(biz_date)
        clean_window = validate_lake_identifier(window_id, "window_id")
        lock_key = f"{clean_domain}__{clean_date}__{clean_window}"
        lock_path = self._lock_path(clean_domain, clean_date, clean_window)

        with self._thread_lock, self._process_lock_guard(clean_domain, clean_date, clean_window):
            lock_path.parent.mkdir(parents=True, exist_ok=True)
            if lock_path.is_symlink():
                raise ValueError(f"Symlink not allowed in scheduler lock path: {lock_path}")
            now_dt = dt.datetime.fromtimestamp(self._now_epoch(), TZ_UTC8)
            expires_dt = now_dt + dt.timedelta(seconds=eff_ttl)
            record = RunLockRecord(
                lock_key=lock_key,
                domain_id=clean_domain,
                biz_date=clean_date,
                window_id=clean_window,
                owner_run_id=owner_run_id.strip(),
                pid=os.getpid(),
                hostname=socket.gethostname(),
                acquired_at=now_dt.isoformat(),
                expires_at=expires_dt.isoformat(),
            )
            payload_bytes = (json.dumps(asdict(record), ensure_ascii=False, indent=2) + "\n").encode("utf-8")

            for attempt in range(2):
                try:
                    fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
                except FileExistsError:
                    if attempt == 1:
                        raise SchedulerLockConflictError(
                            f"Run lock already held for {lock_key}"
                        )
                    try:
                        existing_raw = json.loads(lock_path.read_text(encoding="utf-8"))
                    except FileNotFoundError:
                        continue
                    except (OSError, json.JSONDecodeError) as exc:
                        raise SchedulerLockConflictError(
                            f"Existing lock file unreadable for {lock_key}"
                        ) from exc

                    existing_owner = str(existing_raw.get("owner_run_id") or "")
                    existing_expires_raw = str(existing_raw.get("expires_at") or "")
                    try:
                        existing_expires_dt = _parse_iso_dt(existing_expires_raw)
                    except ValueError as exc:
                        raise SchedulerLockConflictError(
                            f"Existing lock has invalid expires_at for {lock_key}"
                        ) from exc

                    if now_dt < existing_expires_dt:
                        raise SchedulerLockConflictError(
                            f"Run lock {lock_key} is held by {existing_owner} until {existing_expires_raw}"
                        )

                    try:
                        verify_raw = json.loads(lock_path.read_text(encoding="utf-8"))
                    except FileNotFoundError:
                        continue
                    if (
                        str(verify_raw.get("owner_run_id") or "") != existing_owner
                        or str(verify_raw.get("expires_at") or "") != existing_expires_raw
                    ):
                        raise SchedulerLockConflictError(
                            f"Run lock {lock_key} changed owner during stale check"
                        )
                    lock_path.unlink(missing_ok=True)
                    continue

                try:
                    view = memoryview(payload_bytes)
                    written = 0
                    while written < len(payload_bytes):
                        written += os.write(fd, view[written:])
                finally:
                    os.close(fd)
                return record

        raise SchedulerLockConflictError(f"Failed to acquire lock for {lock_key}")

    def release_lock(self, lock: RunLockRecord) -> bool:
        lock_path = self._lock_path(lock.domain_id, lock.biz_date, lock.window_id)
        with self._thread_lock, self._process_lock_guard(lock.domain_id, lock.biz_date, lock.window_id):
            if lock_path.is_symlink():
                raise ValueError(f"Symlink not allowed in scheduler lock path: {lock_path}")
            if not lock_path.is_file():
                return False
            try:
                existing = json.loads(lock_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                return False
            if str(existing.get("owner_run_id") or "") != lock.owner_run_id:
                return False
            lock_path.unlink(missing_ok=True)
            return True

    def _read_ledger_list(self, domain_id: str) -> list[IdempotencyLedgerRecord]:
        path = self._ledger_path(domain_id)
        if not path.is_file():
            return []
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, list):
            raise ValueError(f"Corrupted scheduler ledger at {path}: expected JSON list")
        records = [_ledger_from_dict(item) for item in raw if isinstance(item, dict)]
        records.sort(
            key=lambda r: (r.biz_date, r.window_id, r.started_at, r.run_id, r.idempotency_key),
            reverse=True,
        )
        return records

    def get_ledger_entry(
        self,
        domain_id: str,
        biz_date: str,
        window_id: str,
    ) -> IdempotencyLedgerRecord | None:
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        clean_date = validate_biz_date(biz_date)
        clean_window = validate_lake_identifier(window_id, "window_id")
        with self._thread_lock:
            for rec in self._read_ledger_list(clean_domain):
                if (
                    rec.domain_id == clean_domain
                    and rec.biz_date == clean_date
                    and rec.window_id == clean_window
                ):
                    return rec
            return None

    def upsert_ledger_entry(self, record: IdempotencyLedgerRecord) -> None:
        clean_domain = validate_lake_identifier(record.domain_id, "domain_id")
        validate_biz_date(record.biz_date)
        validate_lake_identifier(record.window_id, "window_id")
        path = self._ledger_path(clean_domain)
        with self._thread_lock:
            existing = self._read_ledger_list(clean_domain)
            filtered = [
                rec
                for rec in existing
                if not (
                    rec.domain_id == record.domain_id
                    and rec.biz_date == record.biz_date
                    and rec.window_id == record.window_id
                )
            ]
            filtered.append(record)
            filtered.sort(
                key=lambda r: (r.biz_date, r.window_id, r.started_at, r.run_id, r.idempotency_key),
                reverse=True,
            )
            _atomic_write_json(path, [_ledger_to_dict(r) for r in filtered])

    def list_ledger_entries(
        self,
        domain_id: str,
        *,
        limit: int = 50,
    ) -> list[IdempotencyLedgerRecord]:
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        if limit <= 0:
            return []
        with self._thread_lock:
            return self._read_ledger_list(clean_domain)[:limit]

    def save_daily_reports(
        self,
        domain_id: str,
        biz_date: str,
        entries: Sequence[DailyReportArchiveEntry],
    ) -> None:
        path = self._reports_path(domain_id, biz_date)
        with self._thread_lock:
            _atomic_write_json(path, [_archive_to_dict(e) for e in entries])

    def load_daily_reports(
        self,
        domain_id: str,
        biz_date: str,
    ) -> list[DailyReportArchiveEntry]:
        path = self._reports_path(domain_id, biz_date)
        with self._thread_lock:
            if not path.is_file():
                return []
            raw = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(raw, list):
                raise ValueError(f"Corrupted daily report archive at {path}: expected JSON list")
            return [_archive_from_dict(item) for item in raw if isinstance(item, dict)]


def _channel_type_for_adapter(adapter: ReportDeliveryAdapter) -> DeliveryChannelType:
    mode = getattr(adapter, "mode", "dry-run")
    if mode == "fake-sink":
        return "fake_sink"
    if mode == "feishu-webhook":
        return "feishu_webhook"
    if mode == "feishu-app-bot":
        return "feishu_app_bot"
    return "dry_run"


def _archive_entry_to_payload(entry: DailyReportArchiveEntry) -> ReportPayload:
    return ReportPayload(
        target_key=entry.target_key,
        title=entry.title,
        summary=dict(entry.summary),
        report_scope=entry.report_scope,
        report_type=entry.report_type,
        report_date=entry.report_date,
        data_cutoff_date=entry.data_cutoff_date,
        is_fallback_yesterday=entry.is_fallback_yesterday,
        is_synthetic=entry.is_synthetic,
        rendered_zh=entry.rendered_zh,
        rendered_en=entry.rendered_en,
    )


class DailyBatchOrchestrator:
    """Coordinate single-writer locked daily batch runs, idempotency ledger, and targeted report delivery."""

    def __init__(
        self,
        pack: EtlDomainPack,
        *,
        lake_root: Path,
        scheduler_store: SchedulerStore | None = None,
        storage: ObjectStorageAdapter | None = None,
        pointer_store: ControlPlanePointerStore | None = None,
        alert_notifier: AlertNotifier | None = None,
        delivery_adapter: ReportDeliveryAdapter | None = None,
        drift_config: Gate3DriftConfig | None = None,
        gate_policy: GatePolicyConfig | None = None,
        wall_clock: Callable[[], float] | None = None,
        warmup_orchestrator: ThreeTierWarmupOrchestrator | None = None,
    ) -> None:
        self.pack = pack
        self._lake_root = Path(lake_root)
        self._wall_clock = wall_clock
        self._scheduler_store: SchedulerStore = (
            scheduler_store
            if scheduler_store is not None
            else FileSchedulerStore(self._lake_root, wall_clock=wall_clock)
        )
        self._storage = storage
        self._pointer_store = pointer_store
        self._alert_notifier = alert_notifier
        self._delivery_adapter: ReportDeliveryAdapter = (
            delivery_adapter if delivery_adapter is not None else DryRunReportDeliveryAdapter()
        )
        self._drift_config = drift_config
        self._gate_policy = gate_policy
        self._warmup_orchestrator = warmup_orchestrator

    def _now_epoch(self) -> float:
        return time.time() if self._wall_clock is None else float(self._wall_clock())

    def _now_iso(self) -> str:
        return dt.datetime.fromtimestamp(self._now_epoch(), TZ_UTC8).isoformat()

    def _inspect_active_version(self, domain_id: str) -> str | None:
        if self._pointer_store is not None:
            ptr = self._pointer_store.get_release_pointer(domain_id)
            return ptr.active_version if ptr is not None else None
        if self._storage is not None:
            key = f"{domain_id}/current-pointer.json"
            if self._storage.head_object(key) is not None:
                try:
                    raw = json.loads(self._storage.get_object(key).decode("utf-8"))
                    if isinstance(raw, dict) and raw.get("activeVersion"):
                        return str(raw["activeVersion"])
                except (ObjectStorageError, OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                    _LOGGER.warning(
                        "Failed to inspect active version from storage key=%s: %s",
                        key,
                        type(exc).__name__,
                    )
                    return None
            return None
        ptr_file = self._lake_root / domain_id / "current-pointer.json"
        if ptr_file.is_file():
            ptr = FileControlPlanePointerStore(self._lake_root).get_release_pointer(domain_id)
            return ptr.active_version if ptr is not None else None
        return None

    def _load_release_manifest(self, domain_id: str, data_version: str) -> dict[str, Any] | None:
        if self._storage is not None:
            mkey = f"{domain_id}/lake/v={data_version}/release-manifest.json"
            if self._storage.head_object(mkey) is not None:
                try:
                    raw = json.loads(self._storage.get_object(mkey).decode("utf-8"))
                    return dict(raw) if isinstance(raw, dict) else None
                except (ObjectStorageError, OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                    _LOGGER.warning(
                        "Failed to load release manifest from storage key=%s: %s",
                        mkey,
                        type(exc).__name__,
                    )
                    return None
        mpath = self._lake_root / domain_id / "lake" / f"v={data_version}" / "release-manifest.json"
        if mpath.is_file():
            try:
                raw = json.loads(mpath.read_text(encoding="utf-8"))
                return dict(raw) if isinstance(raw, dict) else None
            except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                _LOGGER.warning(
                    "Failed to load release manifest from file path=%s: %s",
                    mpath,
                    type(exc).__name__,
                )
                return None
        return None

    def _emit_alert(self, event: AlertEvent, *, dry_run: bool) -> None:
        if dry_run or self._alert_notifier is None:
            return
        try:
            self._alert_notifier.notify(event)
        except Exception as exc:
            _LOGGER.warning(
                "Alert delivery isolated in scheduler for event=%s: %s",
                event.event_id,
                type(exc).__name__,
            )

    def _resolve_targets(
        self,
        payloads: Sequence[ReportPayload],
        target_resolver: Callable[[Sequence[ReportPayload]], Sequence[tuple[ReportPayload, ReportTarget]]] | None,
    ) -> list[tuple[ReportPayload, ReportTarget]]:
        if target_resolver is not None:
            return list(target_resolver(payloads))
        pack_resolver = getattr(self.pack, "get_report_targets", None)
        if callable(pack_resolver):
            return list(pack_resolver(payloads))
        channel_type = _channel_type_for_adapter(self._delivery_adapter)
        return [
            (
                p,
                ReportTarget(
                    target_key=p.target_key,
                    scope=p.report_scope,
                    channel_type=channel_type,
                    display_name=p.title,
                ),
            )
            for p in payloads
        ]

    def _dispatch_targets(
        self,
        target_pairs: Sequence[tuple[ReportPayload, ReportTarget]],
        *,
        idempotency_key: str,
        run_id: str,
        data_version: str,
        dry_run: bool,
        force: bool,
    ) -> tuple[tuple[str, ...], tuple[str, ...], tuple[ReportDeliveryReceipt, ...]]:
        sent: list[str] = []
        failed: list[str] = []
        receipts: list[ReportDeliveryReceipt] = []

        for payload, target in target_pairs:
            target_idem_key = (
                f"{idempotency_key}:{target.target_key}"
                if not force
                else f"{idempotency_key}:{target.target_key}:{run_id}"
            )
            try:
                receipt = self._delivery_adapter.send_report(
                    payload,
                    target,
                    idempotency_key=target_idem_key,
                    data_version=data_version,
                    dry_run=dry_run,
                )
                receipts.append(receipt)
                if receipt.status == "FAILED":
                    failed.append(target.target_key)
                elif receipt.status == "SENT":
                    sent.append(target.target_key)
                elif receipt.status == "DRY_RUN":
                    sent.append(target.target_key)
            except Exception as exc:
                cleaned_err = sanitize_sensitive_text(
                    str(exc),
                    extra_secrets=(target.webhook_url, target.webhook_secret),
                )
                failed.append(target.target_key)
                receipts.append(
                    ReportDeliveryReceipt(
                        target_key=target.target_key,
                        scope=target.scope,
                        delivery_mode=getattr(self._delivery_adapter, "mode", "dry-run"),
                        status="FAILED",
                        idempotency_key=target_idem_key,
                        data_version=data_version,
                        is_synthetic=bool(payload.is_synthetic),
                        delivered_at=self._now_iso(),
                        message_id=None,
                        endpoint_sanitized="",
                        error=cleaned_err,
                        preview=None,
                    )
                )
        return tuple(sent), tuple(failed), tuple(receipts)

    def _build_delivery_failure_alert(
        self,
        *,
        domain_id: str,
        run_id: str,
        batch_id: str,
        data_version: str,
        failed_targets: Sequence[str],
        is_synthetic: bool,
        source_mode: str,
    ) -> AlertEvent:
        return AlertEvent(
            event_id=f"{run_id}:delivery-failed",
            domain_id=domain_id,
            batch_id=batch_id,
            data_version=data_version,
            severity="critical",
            code="REPORT_DELIVERY_FAILED",
            title=f"{domain_id} targeted report delivery failed",
            message=f"Failed targets: {', '.join(failed_targets)}",
            gate_name="report_delivery",
            retained_version=data_version,
            is_synthetic=is_synthetic,
            source_mode=source_mode,
            details={"failed_targets": list(failed_targets)},
            occurred_at=self._now_iso(),
        )

    def run_daily(
        self,
        *,
        biz_date: str,
        window_id: str = DEFAULT_WINDOW_ID,
        source_mode: str = "local-synthetic",
        source_dir: Path | None = None,
        source_adapter: UpstreamTableSource | None = None,
        bindings_path: Path | None = None,
        app_token: str | None = None,
        is_synthetic: bool | None = None,
        data_version: str | None = None,
        dry_run: bool = False,
        force: bool = False,
        promote: bool = True,
        push_reports: bool = True,
        artifact_formats: Sequence[str] = ("parquet", "json"),
        parquet_compression: Literal["uncompressed", "gzip"] = DEFAULT_PARQUET_COMPRESSION,
        omit_deprecated_legacy_artifacts: bool = False,
        org_reconcile_fn: Callable[[], tuple[bool, dict[str, Any]]] | None = None,
        target_resolver: Callable[[Sequence[ReportPayload]], Sequence[tuple[ReportPayload, ReportTarget]]] | None = None,
        batch_id: str | None = None,
        run_warmup: bool | None = None,
        sync_mode: SyncMode = "auto",
        window_start: str | None = None,
        window_end: str | None = None,
        overlap_days: int | None = None,
        max_window_days: int | None = None,
        max_records_per_window: int | None = None,
        org_directory: dict[str, Any] | None = None,
        org_snapshot_path: Path | None = None,
    ) -> DailyRunResult:
        domain_id = validate_lake_identifier(self.pack.domain_id, "domain_id")
        clean_date = validate_biz_date(biz_date)
        window_spec = resolve_daily_window(window_id)
        if data_version is not None:
            validate_lake_identifier(data_version, "data_version")
        if source_mode not in ("local-synthetic", "feishu-bitable"):
            raise ValueError(f"Unsupported source_mode: {source_mode!r}")
        if not artifact_formats or any(fmt not in ("parquet", "json") for fmt in artifact_formats):
            raise ValueError(f"Unsupported artifact_formats: {artifact_formats!r}")
        if omit_deprecated_legacy_artifacts and not bool(
            getattr(self.pack, "supports_omit_deprecated_legacy_artifacts", False)
        ):
            raise ValueError(
                f"omit_deprecated_legacy_artifacts=True refused for domain {domain_id!r}: "
                "domain pack has not declared supports_omit_deprecated_legacy_artifacts=True "
                "(complete frontend/MCP canonical cutover before enabling artifact omission)"
            )
        IncrementalSyncOptions(
            sync_mode=sync_mode,
            window_start=window_start,
            window_end=window_end,
            overlap_days=overlap_days,
            max_window_days=max_window_days,
            max_records_per_window=max_records_per_window,
        )
        effective_run_warmup = (
            (self._warmup_orchestrator is not None) if run_warmup is None else bool(run_warmup)
        )
        if effective_run_warmup and self._warmup_orchestrator is None:
            raise ValueError("warmup_orchestrator is required when run_warmup=True")
        idempotency_key = f"{domain_id}:{clean_date}:{window_spec.window_id}"
        run_id = f"run-{clean_date.replace('-', '')}-{uuid.uuid4().hex[:8]}"
        started_at = self._now_iso()
        existing_active = self._inspect_active_version(domain_id)

        existing = self._scheduler_store.get_ledger_entry(domain_id, clean_date, window_spec.window_id)
        if existing is not None and existing.status == "SUCCEEDED" and not force:
            if not push_reports or existing.reports_dispatched:
                return DailyRunResult(
                    ok=True,
                    domain_id=domain_id,
                    biz_date=clean_date,
                    window_id=window_spec.window_id,
                    idempotency_key=idempotency_key,
                    run_id=run_id,
                    dry_run=dry_run,
                    skipped_duplicate=True,
                    status="DRY_RUN" if dry_run else "SUCCEEDED",
                    data_version=existing.data_version,
                    active_version_after=existing.active_version_after,
                    retained_version=existing_active,
                    fallback_to_retained=existing.fallback_to_retained,
                    blocked_stage=existing.blocked_stage,
                    reports_dispatched=existing.reports_dispatched,
                    report_targets_sent=existing.report_targets_sent,
                    report_targets_failed=existing.report_targets_failed,
                    ledger_record=existing,
                )

            lock = (
                None
                if dry_run
                else self._scheduler_store.acquire_lock(
                    domain_id,
                    clean_date,
                    window_spec.window_id,
                    owner_run_id=run_id,
                )
            )
            try:
                archived = self._scheduler_store.load_daily_reports(domain_id, clean_date)
                payloads = [_archive_entry_to_payload(entry) for entry in archived]
                pairs = self._resolve_targets(payloads, target_resolver)
                all_target_keys = tuple(dict.fromkeys(t.target_key for _, t in pairs))
                already_sent = set(existing.report_targets_sent)
                pending_pairs = [(p, t) for p, t in pairs if t.target_key not in already_sent]
                eff_version = existing.data_version or existing.active_version_after or clean_date.replace("-", "")
                newly_sent, newly_failed, receipts = self._dispatch_targets(
                    pending_pairs,
                    idempotency_key=idempotency_key,
                    run_id=run_id,
                    data_version=eff_version,
                    dry_run=dry_run,
                    force=False,
                )
                merged_sent = (
                    existing.report_targets_sent
                    if dry_run
                    else tuple(dict.fromkeys([*existing.report_targets_sent, *newly_sent]))
                )
                all_dispatched = (
                    (not dry_run)
                    and len(newly_failed) == 0
                    and all(k in merged_sent for k in all_target_keys)
                )
                alerts_list: list[AlertEvent] = []
                updated_ledger = existing
                if not dry_run:
                    if newly_failed:
                        alert = self._build_delivery_failure_alert(
                            domain_id=domain_id,
                            run_id=run_id,
                            batch_id=existing.batch_id or run_id,
                            data_version=eff_version,
                            failed_targets=newly_failed,
                            is_synthetic=bool(payloads[0].is_synthetic) if payloads else True,
                            source_mode=source_mode,
                        )
                        alerts_list.append(alert)
                        self._emit_alert(alert, dry_run=False)
                    updated_ledger = IdempotencyLedgerRecord(
                        idempotency_key=idempotency_key,
                        domain_id=domain_id,
                        biz_date=clean_date,
                        window_id=window_spec.window_id,
                        run_id=existing.run_id,
                        batch_id=existing.batch_id,
                        data_version=existing.data_version,
                        active_version_after=existing.active_version_after,
                        status="SUCCEEDED",
                        reports_dispatched=all_dispatched,
                        report_targets_sent=merged_sent,
                        report_targets_failed=newly_failed,
                        fallback_to_retained=existing.fallback_to_retained,
                        blocked_stage=existing.blocked_stage,
                        error=f"Failed targets: {', '.join(newly_failed)}" if newly_failed else None,
                        started_at=existing.started_at,
                        completed_at=self._now_iso(),
                    )
                    self._scheduler_store.upsert_ledger_entry(updated_ledger)
                return DailyRunResult(
                    ok=len(newly_failed) == 0,
                    domain_id=domain_id,
                    biz_date=clean_date,
                    window_id=window_spec.window_id,
                    idempotency_key=idempotency_key,
                    run_id=run_id,
                    dry_run=dry_run,
                    skipped_duplicate=True,
                    status="DRY_RUN" if dry_run else "SUCCEEDED",
                    data_version=existing.data_version,
                    active_version_after=existing.active_version_after,
                    retained_version=existing_active,
                    fallback_to_retained=existing.fallback_to_retained,
                    blocked_stage=existing.blocked_stage,
                    reports_dispatched=all_dispatched,
                    report_targets_sent=tuple(newly_sent) if dry_run else merged_sent,
                    report_targets_failed=newly_failed,
                    receipts=receipts,
                    alerts=tuple(alerts_list),
                    ledger_record=updated_ledger,
                    error=f"Failed targets: {', '.join(newly_failed)}" if newly_failed else None,
                )
            finally:
                if lock is not None:
                    self._scheduler_store.release_lock(lock)

        lock = (
            None
            if dry_run
            else self._scheduler_store.acquire_lock(
                domain_id,
                clean_date,
                window_spec.window_id,
                owner_run_id=run_id,
            )
        )

        now_ts = dt.datetime.fromtimestamp(self._now_epoch(), TZ_UTC8)
        eff_version = (
            data_version
            if data_version is not None
            else f"{clean_date.replace('-', '')}-{now_ts.strftime('%H%M%S')}-{uuid.uuid4().hex[:4]}"
        )
        eff_batch_id = (batch_id or "").strip() or f"batch-{clean_date.replace('-', '')}-{uuid.uuid4().hex[:8]}"
        eff_synthetic = True if is_synthetic is None else bool(is_synthetic)

        try:
            if org_reconcile_fn is not None:
                try:
                    reconcile_ok, reconcile_details = org_reconcile_fn()
                except Exception as exc:
                    reconcile_ok = False
                    reconcile_details = {"error": sanitize_sensitive_text(str(exc))}
                if not reconcile_ok:
                    err_msg = sanitize_sensitive_text(
                        str((reconcile_details or {}).get("detail") or (reconcile_details or {}).get("error") or "org reconciliation failed")
                    )
                    alert = AlertEvent(
                        event_id=f"{run_id}:org-reconcile",
                        domain_id=domain_id,
                        batch_id=eff_batch_id,
                        data_version=eff_version,
                        severity="critical",
                        code="ORG_RECONCILE_FAILED",
                        title=f"{domain_id} pre-run org reconciliation failed",
                        message=err_msg,
                        gate_name="org_reconcile",
                        retained_version=existing_active,
                        is_synthetic=eff_synthetic,
                        source_mode=source_mode,
                        details=dict(reconcile_details or {}),
                        occurred_at=self._now_iso(),
                    )
                    self._emit_alert(alert, dry_run=dry_run)
                    blocked_ledger: IdempotencyLedgerRecord | None = None
                    if not dry_run:
                        blocked_ledger = IdempotencyLedgerRecord(
                            idempotency_key=idempotency_key,
                            domain_id=domain_id,
                            biz_date=clean_date,
                            window_id=window_spec.window_id,
                            run_id=run_id,
                            batch_id=eff_batch_id,
                            data_version=eff_version,
                            active_version_after=existing_active,
                            status="BLOCKED",
                            reports_dispatched=False,
                            report_targets_sent=(),
                            report_targets_failed=(),
                            fallback_to_retained=existing_active is not None,
                            blocked_stage="org_reconcile",
                            error=err_msg,
                            started_at=started_at,
                            completed_at=self._now_iso(),
                        )
                        self._scheduler_store.upsert_ledger_entry(blocked_ledger)
                    return DailyRunResult(
                        ok=False,
                        domain_id=domain_id,
                        biz_date=clean_date,
                        window_id=window_spec.window_id,
                        idempotency_key=idempotency_key,
                        run_id=run_id,
                        dry_run=dry_run,
                        skipped_duplicate=False,
                        status="DRY_RUN" if dry_run else "BLOCKED",
                        data_version=eff_version,
                        active_version_after=existing_active,
                        retained_version=existing_active,
                        fallback_to_retained=existing_active is not None,
                        blocked_stage="org_reconcile",
                        reports_dispatched=False,
                        alerts=(alert,),
                        ledger_record=blocked_ledger,
                        error=err_msg,
                    )

            pipeline_runner = PipelineRunner(
                self.pack,
                alert_notifier=self._alert_notifier,
                drift_config=self._drift_config,
                gate_policy=self._gate_policy,
            )
            try:
                run_report = pipeline_runner.run_local(
                    source_dir=source_dir,
                    lake_root=self._lake_root,
                    data_version=eff_version,
                    report_date=clean_date,
                    dry_run=dry_run,
                    source_mode=source_mode,
                    source_adapter=source_adapter,
                    bindings_path=bindings_path,
                    app_token=app_token,
                    is_synthetic=is_synthetic,
                    storage=self._storage,
                    pointer_store=self._pointer_store,
                    artifact_formats=artifact_formats,
                    parquet_compression=parquet_compression,
                    omit_deprecated_legacy_artifacts=omit_deprecated_legacy_artifacts,
                    promote=promote,
                    batch_id=eff_batch_id,
                    alert_notifier=self._alert_notifier,
                    sync_mode=sync_mode,
                    window_start=window_start,
                    window_end=window_end,
                    overlap_days=overlap_days,
                    max_window_days=max_window_days,
                    max_records_per_window=max_records_per_window,
                    org_directory=org_directory,
                    org_snapshot_path=org_snapshot_path,
                )
            except Exception as exc:
                err_msg = sanitize_sensitive_text(str(exc))
                fail_alert = AlertEvent(
                    event_id=f"{run_id}:pipeline-failed",
                    domain_id=domain_id,
                    batch_id=eff_batch_id,
                    data_version=eff_version,
                    severity="critical",
                    code="DAILY_BATCH_FAILED",
                    title=f"{domain_id} daily batch failed",
                    message=err_msg,
                    gate_name="pipeline_run",
                    retained_version=existing_active,
                    is_synthetic=eff_synthetic,
                    source_mode=source_mode,
                    details={"error_type": type(exc).__name__},
                    occurred_at=self._now_iso(),
                )
                self._emit_alert(fail_alert, dry_run=dry_run)
                failed_ledger: IdempotencyLedgerRecord | None = None
                if not dry_run:
                    failed_ledger = IdempotencyLedgerRecord(
                        idempotency_key=idempotency_key,
                        domain_id=domain_id,
                        biz_date=clean_date,
                        window_id=window_spec.window_id,
                        run_id=run_id,
                        batch_id=eff_batch_id,
                        data_version=eff_version,
                        active_version_after=existing_active,
                        status="FAILED",
                        reports_dispatched=False,
                        report_targets_sent=(),
                        report_targets_failed=(),
                        fallback_to_retained=existing_active is not None,
                        blocked_stage="pipeline_run",
                        error=err_msg,
                        started_at=started_at,
                        completed_at=self._now_iso(),
                    )
                    self._scheduler_store.upsert_ledger_entry(failed_ledger)
                return DailyRunResult(
                    ok=False,
                    domain_id=domain_id,
                    biz_date=clean_date,
                    window_id=window_spec.window_id,
                    idempotency_key=idempotency_key,
                    run_id=run_id,
                    dry_run=dry_run,
                    skipped_duplicate=False,
                    status="DRY_RUN" if dry_run else "FAILED",
                    data_version=eff_version,
                    active_version_after=existing_active,
                    retained_version=existing_active,
                    fallback_to_retained=existing_active is not None,
                    blocked_stage="pipeline_run",
                    reports_dispatched=False,
                    alerts=(fail_alert,),
                    ledger_record=failed_ledger,
                    error=err_msg,
                )

            if not run_report.gates_passed:
                failed_gate_details = "; ".join(
                    f"{g.gate_name}: {g.detail}"
                    for g in run_report.gates
                    if not g.passed and g.severity == "blocking"
                ) or "blocking quality gate failed"
                blocked_ledger = None
                if not dry_run:
                    blocked_ledger = IdempotencyLedgerRecord(
                        idempotency_key=idempotency_key,
                        domain_id=domain_id,
                        biz_date=clean_date,
                        window_id=window_spec.window_id,
                        run_id=run_id,
                        batch_id=run_report.batch_id,
                        data_version=run_report.data_version,
                        active_version_after=existing_active,
                        status="BLOCKED",
                        reports_dispatched=False,
                        report_targets_sent=(),
                        report_targets_failed=(),
                        fallback_to_retained=run_report.fallback_to_retained,
                        blocked_stage=run_report.blocked_stage,
                        error=failed_gate_details,
                        started_at=started_at,
                        completed_at=self._now_iso(),
                    )
                    self._scheduler_store.upsert_ledger_entry(blocked_ledger)
                return DailyRunResult(
                    ok=False,
                    domain_id=domain_id,
                    biz_date=clean_date,
                    window_id=window_spec.window_id,
                    idempotency_key=idempotency_key,
                    run_id=run_id,
                    dry_run=dry_run,
                    skipped_duplicate=False,
                    status="DRY_RUN" if dry_run else "BLOCKED",
                    data_version=run_report.data_version,
                    active_version_after=existing_active,
                    retained_version=run_report.retained_version,
                    fallback_to_retained=run_report.fallback_to_retained,
                    blocked_stage=run_report.blocked_stage,
                    reports_dispatched=False,
                    alerts=tuple(run_report.alerts),
                    pipeline_report=run_report,
                    ledger_record=blocked_ledger,
                    error=failed_gate_details,
                )

            active_after = (
                str((run_report.pointer or {}).get("activeVersion") or run_report.data_version)
                if promote
                else existing_active
            )
            now_iso = self._now_iso()
            archive_entries = [
                DailyReportArchiveEntry(
                    domain_id=domain_id,
                    report_date=p.report_date or clean_date,
                    target_key=p.target_key,
                    report_scope=p.report_scope,
                    report_type=p.report_type,
                    data_version=run_report.data_version,
                    data_cutoff_date=p.data_cutoff_date or p.report_date or clean_date,
                    is_fallback_yesterday=bool(p.is_fallback_yesterday),
                    is_synthetic=bool(p.is_synthetic),
                    title=p.title,
                    summary=dict(p.summary),
                    rendered_zh=p.rendered_zh,
                    rendered_en=p.rendered_en,
                    created_at=now_iso,
                )
                for p in run_report.reports
            ]
            ledger_rec: IdempotencyLedgerRecord | None = None
            if not dry_run:
                self._scheduler_store.save_daily_reports(domain_id, clean_date, archive_entries)
                ledger_rec = IdempotencyLedgerRecord(
                    idempotency_key=idempotency_key,
                    domain_id=domain_id,
                    biz_date=clean_date,
                    window_id=window_spec.window_id,
                    run_id=run_id,
                    batch_id=run_report.batch_id,
                    data_version=run_report.data_version,
                    active_version_after=active_after,
                    status="SUCCEEDED",
                    reports_dispatched=False,
                    report_targets_sent=(),
                    report_targets_failed=(),
                    fallback_to_retained=False,
                    blocked_stage=None,
                    error=None,
                    started_at=started_at,
                    completed_at=now_iso,
                )
                self._scheduler_store.upsert_ledger_entry(ledger_rec)

            all_alerts = list(run_report.alerts)
            warmup_receipt: WarmupReceipt | None = None
            should_run_warmup = (
                effective_run_warmup
                and self._warmup_orchestrator is not None
                and run_report.gates_passed
                and (dry_run or (promote and active_after == run_report.data_version))
            )
            if should_run_warmup:
                assert self._warmup_orchestrator is not None
                release_manifest = (
                    None
                    if dry_run
                    else self._load_release_manifest(domain_id, run_report.data_version)
                )
                warmup_receipt = self._warmup_orchestrator.run_warmup(
                    data_version=run_report.data_version,
                    dry_run=dry_run,
                    force=force,
                    release_manifest=release_manifest,
                )
                if not warmup_receipt.ok and not dry_run:
                    warmup_alert = AlertEvent(
                        event_id=f"{run_id}:warmup-partial-failure",
                        domain_id=domain_id,
                        batch_id=run_report.batch_id,
                        data_version=run_report.data_version,
                        severity="warning",
                        code="SLICE_WARMUP_PARTIAL_FAILURE",
                        title=f"{domain_id} post-cutover slice warmup partial failure",
                        message=(
                            f"Slice warmup completed with partial failures: "
                            f"succeeded={warmup_receipt.total_succeeded}, "
                            f"failed={warmup_receipt.total_failed}, "
                            f"skipped={warmup_receipt.total_skipped}"
                        ),
                        gate_name="slice_warmup",
                        retained_version=run_report.data_version,
                        is_synthetic=run_report.is_synthetic,
                        source_mode=run_report.source_mode,
                        details={
                            "warmup_run_id": warmup_receipt.run_id,
                            "total_planned": warmup_receipt.total_planned,
                            "total_succeeded": warmup_receipt.total_succeeded,
                            "total_failed": warmup_receipt.total_failed,
                            "total_skipped": warmup_receipt.total_skipped,
                        },
                        occurred_at=self._now_iso(),
                    )
                    all_alerts.append(warmup_alert)
                    self._emit_alert(warmup_alert, dry_run=False)

            sent_targets: tuple[str, ...] = ()
            failed_targets: tuple[str, ...] = ()
            receipts: tuple[ReportDeliveryReceipt, ...] = ()
            reports_dispatched = False
            delivery_error: str | None = None

            if push_reports:
                target_pairs = self._resolve_targets(run_report.reports, target_resolver)
                sent_targets, failed_targets, receipts = self._dispatch_targets(
                    target_pairs,
                    idempotency_key=idempotency_key,
                    run_id=run_id,
                    data_version=run_report.data_version,
                    dry_run=dry_run,
                    force=force,
                )
                reports_dispatched = (not dry_run) and len(failed_targets) == 0
                if failed_targets:
                    delivery_error = f"Failed targets: {', '.join(failed_targets)}"
                    if not dry_run:
                        deliv_alert = self._build_delivery_failure_alert(
                            domain_id=domain_id,
                            run_id=run_id,
                            batch_id=run_report.batch_id,
                            data_version=run_report.data_version,
                            failed_targets=failed_targets,
                            is_synthetic=run_report.is_synthetic,
                            source_mode=run_report.source_mode,
                        )
                        all_alerts.append(deliv_alert)
                        self._emit_alert(deliv_alert, dry_run=False)
                if not dry_run:
                    ledger_rec = IdempotencyLedgerRecord(
                        idempotency_key=idempotency_key,
                        domain_id=domain_id,
                        biz_date=clean_date,
                        window_id=window_spec.window_id,
                        run_id=run_id,
                        batch_id=run_report.batch_id,
                        data_version=run_report.data_version,
                        active_version_after=active_after,
                        status="SUCCEEDED",
                        reports_dispatched=reports_dispatched,
                        report_targets_sent=sent_targets,
                        report_targets_failed=failed_targets,
                        fallback_to_retained=False,
                        blocked_stage=None,
                        error=delivery_error,
                        started_at=started_at,
                        completed_at=self._now_iso(),
                    )
                    self._scheduler_store.upsert_ledger_entry(ledger_rec)

            return DailyRunResult(
                ok=len(failed_targets) == 0,
                domain_id=domain_id,
                biz_date=clean_date,
                window_id=window_spec.window_id,
                idempotency_key=idempotency_key,
                run_id=run_id,
                dry_run=dry_run,
                skipped_duplicate=False,
                status="DRY_RUN" if dry_run else "SUCCEEDED",
                data_version=run_report.data_version,
                active_version_after=active_after,
                retained_version=None,
                fallback_to_retained=False,
                blocked_stage=None,
                reports_dispatched=reports_dispatched,
                report_targets_sent=sent_targets,
                report_targets_failed=failed_targets,
                receipts=receipts,
                alerts=tuple(all_alerts),
                pipeline_report=run_report,
                ledger_record=ledger_rec,
                error=delivery_error,
                warmup_receipt=warmup_receipt,
            )
        finally:
            if lock is not None:
                self._scheduler_store.release_lock(lock)

    def push_reports(
        self,
        *,
        biz_date: str,
        window_id: str = DEFAULT_WINDOW_ID,
        data_version: str | None = None,
        dry_run: bool = False,
        force: bool = False,
        target_keys: Sequence[str] | None = None,
        target_resolver: Callable[[Sequence[ReportPayload]], Sequence[tuple[ReportPayload, ReportTarget]]] | None = None,
    ) -> PushReportResult:
        domain_id = validate_lake_identifier(self.pack.domain_id, "domain_id")
        clean_date = validate_biz_date(biz_date)
        window_spec = resolve_daily_window(window_id)
        if data_version is not None:
            validate_lake_identifier(data_version, "data_version")
        idempotency_key = f"{domain_id}:{clean_date}:{window_spec.window_id}"
        run_id = f"push-{clean_date.replace('-', '')}-{uuid.uuid4().hex[:8]}"

        existing = self._scheduler_store.get_ledger_entry(domain_id, clean_date, window_spec.window_id)
        if existing is None:
            return PushReportResult(
                ok=False,
                domain_id=domain_id,
                biz_date=clean_date,
                window_id=window_spec.window_id,
                idempotency_key=idempotency_key,
                data_version=data_version,
                dry_run=dry_run,
                skipped_duplicate=False,
                reports_dispatched=False,
                error=f"No daily batch ledger entry found for {idempotency_key}; refusing to push unverified reports",
            )
        if existing.status != "SUCCEEDED":
            return PushReportResult(
                ok=False,
                domain_id=domain_id,
                biz_date=clean_date,
                window_id=window_spec.window_id,
                idempotency_key=idempotency_key,
                data_version=existing.data_version,
                dry_run=dry_run,
                skipped_duplicate=False,
                reports_dispatched=False,
                ledger_record=existing,
                error=f"Refusing to push reports for {idempotency_key} with ledger status={existing.status}",
            )

        eff_version = data_version or existing.data_version or existing.active_version_after or clean_date.replace("-", "")
        archived = self._scheduler_store.load_daily_reports(domain_id, clean_date)
        if not archived:
            return PushReportResult(
                ok=False,
                domain_id=domain_id,
                biz_date=clean_date,
                window_id=window_spec.window_id,
                idempotency_key=idempotency_key,
                data_version=eff_version,
                dry_run=dry_run,
                skipped_duplicate=False,
                reports_dispatched=False,
                ledger_record=existing,
                error=f"No archived daily reports found for {domain_id}/{clean_date}",
            )

        all_payloads = [_archive_entry_to_payload(entry) for entry in archived]
        all_target_pairs = self._resolve_targets(all_payloads, target_resolver)
        all_target_keys = tuple(dict.fromkeys(t.target_key for _, t in all_target_pairs))

        key_filter = set(target_keys) if target_keys is not None else None
        if key_filter is not None:
            target_pairs = [
                (p, t)
                for p, t in all_target_pairs
                if p.target_key in key_filter or t.target_key in key_filter
            ]
        else:
            target_pairs = list(all_target_pairs)
        payloads = [p for p, _ in target_pairs]

        already_sent = set() if force else set(existing.report_targets_sent)
        pending_pairs = [(p, t) for p, t in target_pairs if t.target_key not in already_sent]

        if not pending_pairs and not force:
            return PushReportResult(
                ok=True,
                domain_id=domain_id,
                biz_date=clean_date,
                window_id=window_spec.window_id,
                idempotency_key=idempotency_key,
                data_version=eff_version,
                dry_run=dry_run,
                skipped_duplicate=True,
                reports_dispatched=existing.reports_dispatched,
                report_targets_sent=existing.report_targets_sent,
                report_targets_failed=existing.report_targets_failed,
                ledger_record=existing,
            )

        lock = (
            None
            if dry_run
            else self._scheduler_store.acquire_lock(
                domain_id,
                clean_date,
                window_spec.window_id,
                owner_run_id=run_id,
            )
        )
        try:
            newly_sent, newly_failed, receipts = self._dispatch_targets(
                pending_pairs,
                idempotency_key=idempotency_key,
                run_id=run_id,
                data_version=eff_version,
                dry_run=dry_run,
                force=force,
            )
            alerts_list: list[AlertEvent] = []
            updated_ledger = existing
            if dry_run:
                return PushReportResult(
                    ok=len(newly_failed) == 0,
                    domain_id=domain_id,
                    biz_date=clean_date,
                    window_id=window_spec.window_id,
                    idempotency_key=idempotency_key,
                    data_version=eff_version,
                    dry_run=True,
                    skipped_duplicate=False,
                    reports_dispatched=False,
                    report_targets_sent=newly_sent,
                    report_targets_failed=newly_failed,
                    receipts=receipts,
                    ledger_record=existing,
                    error=f"Failed targets: {', '.join(newly_failed)}" if newly_failed else None,
                )

            merged_sent = tuple(dict.fromkeys([*existing.report_targets_sent, *newly_sent]))
            remaining_failed = tuple(
                dict.fromkeys(
                    [
                        *(t for t in existing.report_targets_failed if t not in newly_sent),
                        *newly_failed,
                    ]
                )
            )
            all_dispatched = (
                len(remaining_failed) == 0
                and all(k in merged_sent for k in all_target_keys)
            )
            err_msg = f"Failed targets: {', '.join(remaining_failed)}" if remaining_failed else None
            if newly_failed:
                alert = self._build_delivery_failure_alert(
                    domain_id=domain_id,
                    run_id=run_id,
                    batch_id=existing.batch_id or run_id,
                    data_version=eff_version,
                    failed_targets=newly_failed,
                    is_synthetic=bool(payloads[0].is_synthetic) if payloads else True,
                    source_mode="scheduled-push",
                )
                alerts_list.append(alert)
                self._emit_alert(alert, dry_run=False)

            updated_ledger = IdempotencyLedgerRecord(
                idempotency_key=idempotency_key,
                domain_id=domain_id,
                biz_date=clean_date,
                window_id=window_spec.window_id,
                run_id=existing.run_id,
                batch_id=existing.batch_id,
                data_version=existing.data_version,
                active_version_after=existing.active_version_after,
                status="SUCCEEDED",
                reports_dispatched=all_dispatched,
                report_targets_sent=merged_sent,
                report_targets_failed=remaining_failed,
                fallback_to_retained=existing.fallback_to_retained,
                blocked_stage=existing.blocked_stage,
                error=err_msg,
                started_at=existing.started_at,
                completed_at=self._now_iso(),
            )
            self._scheduler_store.upsert_ledger_entry(updated_ledger)
            return PushReportResult(
                ok=len(newly_failed) == 0,
                domain_id=domain_id,
                biz_date=clean_date,
                window_id=window_spec.window_id,
                idempotency_key=idempotency_key,
                data_version=eff_version,
                dry_run=False,
                skipped_duplicate=False,
                reports_dispatched=all_dispatched,
                report_targets_sent=merged_sent,
                report_targets_failed=remaining_failed,
                receipts=receipts,
                alerts=tuple(alerts_list),
                ledger_record=updated_ledger,
                error=err_msg,
            )
        finally:
            if lock is not None:
                self._scheduler_store.release_lock(lock)


__all__ = [
    "DEFAULT_BATCH_START_HHMM",
    "DEFAULT_REPORT_DISPATCH_HHMM",
    "DEFAULT_TIMEZONE_NAME",
    "DEFAULT_WINDOW_ID",
    "DailyBatchOrchestrator",
    "DailyReportArchiveEntry",
    "DailyRunResult",
    "DailyWindowSpec",
    "FileSchedulerStore",
    "IdempotencyLedgerRecord",
    "LedgerStatus",
    "PushReportResult",
    "RunLockRecord",
    "SchedulePlan",
    "SchedulerLockConflictError",
    "SchedulerStore",
    "build_schedule_plan",
    "resolve_daily_window",
    "validate_biz_date",
]
