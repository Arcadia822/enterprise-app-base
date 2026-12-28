"""Deterministic watermark store, idempotent partition merge engine, and sync planner."""

from __future__ import annotations

import calendar
import datetime as dt
import json
import math
import re
import uuid
from dataclasses import dataclass, field, replace
from decimal import Decimal
from typing import Any, Collection, Literal, Mapping, Sequence

from feishu_bitable_kit import (
    DateWindow,
    FieldUnpacker,
    MixedDateParser,
    TableExtractStats,
    TableSyncSpec,
    TableSyncStrategy,
)

from .control_plane import validate_lake_identifier
from .object_storage import (
    ObjectNotFoundError,
    ObjectStorageAdapter,
    ObjectStorageError,
    normalize_storage_key,
)
from .parquet import (
    DEFAULT_PARQUET_COMPRESSION,
    ParquetColumnSpec,
    decode_parquet_table,
    encode_parquet_table,
    verify_parquet_bytes,
)
from .partitioned_lake import NULL_PARTITION_MONTH, normalize_partition_month

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))

SyncMode = Literal["auto", "incremental", "full", "backfill"]
EffectiveSyncMode = Literal[
    "full",
    "full_cold_start",
    "incremental",
    "backfill_window",
    "backfill_full",
]
ScopeName = Literal["real", "synthetic"]

_VALID_SYNC_MODES = frozenset(("auto", "incremental", "full", "backfill"))
_VALID_STRATEGIES = frozenset(("FULL", "INCREMENTAL_DATE_WINDOW", "MONTHLY_FULL_REFRESH"))
_VALID_SCOPES = frozenset(("real", "synthetic"))
_FULL_REBUILD_MODES = frozenset(("full", "full_cold_start", "backfill_full"))
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_MONTH_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")

SOURCE_PARTITION_SCHEMA: tuple[ParquetColumnSpec, ...] = (
    ParquetColumnSpec(name="source_key", physical_type="BYTE_ARRAY", nullable=False, logical_utf8=True),
    ParquetColumnSpec(name="record_id", physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True),
    ParquetColumnSpec(name="last_modified_time", physical_type="DOUBLE", nullable=True, logical_utf8=False),
    ParquetColumnSpec(name="partition_month", physical_type="BYTE_ARRAY", nullable=False, logical_utf8=True),
    ParquetColumnSpec(name="record_json", physical_type="BYTE_ARRAY", nullable=False, logical_utf8=True),
)


def _parse_strict_date(value: Any, label: str) -> str:
    if not isinstance(value, str) or not _DATE_RE.fullmatch(value):
        raise ValueError(f"{label} must match YYYY-MM-DD: {value!r}")
    try:
        dt.date.fromisoformat(value)
    except ValueError as exc:
        raise ValueError(f"Invalid calendar {label}: {value!r}") from exc
    return value


def _validate_optional_int(value: Any, label: str, *, min_value: int) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < min_value:
        raise ValueError(f"{label} must be an integer >= {min_value}, got {value!r}")
    return value


def _sort_months(months: Collection[str]) -> list[str]:
    return sorted(set(months), key=lambda m: (m == NULL_PARTITION_MONTH, m))


def _json_default(obj: Any) -> Any:
    if isinstance(obj, Decimal):
        if not obj.is_finite():
            raise ValueError(f"Non-finite Decimal cannot be serialized to JSON: {obj!r}")
        return float(obj)
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


def _canonical_json(value: Any) -> str:
    return json.dumps(
        value,
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
        default=_json_default,
    )


def _finite_mtime(record: Mapping[str, Any]) -> float | None:
    raw = record.get("last_modified_time")
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    return val if math.isfinite(val) else None


def _incoming_wins(old_rec: Mapping[str, Any] | None, new_rec: Mapping[str, Any]) -> bool:
    if old_rec is None:
        return True
    old_mtime = _finite_mtime(old_rec)
    new_mtime = _finite_mtime(new_rec)
    if new_mtime is not None:
        return old_mtime is None or new_mtime >= old_mtime
    return old_mtime is None


def _last_day_of_month(ym: str) -> str:
    year_s, month_s = ym.split("-")
    year = int(year_s)
    month = int(month_s)
    last_day = calendar.monthrange(year, month)[1]
    return f"{year:04d}-{month:02d}-{last_day:02d}"


def _derive_months_in_range(start_date: str, end_date: str) -> list[str]:
    start_d = dt.date.fromisoformat(start_date)
    end_d = dt.date.fromisoformat(end_date)
    months: list[str] = []
    year, month = start_d.year, start_d.month
    while (year, month) <= (end_d.year, end_d.month):
        months.append(f"{year:04d}-{month:02d}")
        if month == 12:
            year += 1
            month = 1
        else:
            month += 1
    return months


def _derive_trailing_months(end_ym: str, lookback: int) -> list[str]:
    year_s, month_s = end_ym.split("-")
    year = int(year_s)
    month = int(month_s)
    out: list[str] = []
    for _ in range(max(1, lookback)):
        out.append(f"{year:04d}-{month:02d}")
        if month == 1:
            year -= 1
            month = 12
        else:
            month -= 1
    return sorted(out)


@dataclass(frozen=True)
class IncrementalSyncOptions:
    """Validated CLI/orchestrator options controlling incremental sync behavior."""

    sync_mode: SyncMode = "auto"
    window_start: str | None = None
    window_end: str | None = None
    overlap_days: int | None = None
    max_window_days: int | None = None
    max_records_per_window: int | None = None

    def __post_init__(self) -> None:
        if self.sync_mode not in _VALID_SYNC_MODES:
            raise ValueError(f"Unsupported sync_mode: {self.sync_mode!r}")
        if self.window_start is not None:
            object.__setattr__(
                self,
                "window_start",
                _parse_strict_date(self.window_start, "window_start"),
            )
        if self.window_end is not None:
            object.__setattr__(
                self,
                "window_end",
                _parse_strict_date(self.window_end, "window_end"),
            )
        if (
            self.window_start is not None
            and self.window_end is not None
            and self.window_start > self.window_end
        ):
            raise ValueError(
                f"window_start ({self.window_start}) must be <= window_end ({self.window_end})"
            )
        _validate_optional_int(self.overlap_days, "overlap_days", min_value=0)
        _validate_optional_int(self.max_window_days, "max_window_days", min_value=1)
        _validate_optional_int(self.max_records_per_window, "max_records_per_window", min_value=1)


@dataclass(frozen=True)
class TableWatermark:
    """Persisted per-table watermark and active monthly source partition counts."""

    table_slug: str
    strategy: TableSyncStrategy
    watermark_date: str | None
    max_observed_cursor: str | None
    last_window_start: str | None
    last_window_end: str | None
    refreshed_months: tuple[str, ...]
    partition_row_counts: dict[str, int]
    total_rows: int
    updated_at: str
    partition_object_keys: dict[str, str] = field(default_factory=dict)
    key_index_object_key: str | None = None
    last_full_refresh_date: str | None = None

    def __post_init__(self) -> None:
        validate_lake_identifier(self.table_slug, "table_slug")
        if self.strategy not in _VALID_STRATEGIES:
            raise ValueError(f"Unsupported TableSyncStrategy: {self.strategy!r}")
        cleaned_counts = {
            str(m): int(cnt)
            for m, cnt in sorted(self.partition_row_counts.items())
            if not isinstance(cnt, bool) and int(cnt) > 0
        }
        cleaned_obj_keys = {
            str(m): normalize_storage_key(str(k))
            for m, k in sorted(self.partition_object_keys.items())
            if str(m) in cleaned_counts and isinstance(k, str) and k.strip()
        }
        cleaned_idx_key = (
            normalize_storage_key(self.key_index_object_key)
            if isinstance(self.key_index_object_key, str) and self.key_index_object_key.strip()
            else None
        )
        cleaned_full_date = (
            _parse_strict_date(self.last_full_refresh_date, "last_full_refresh_date")
            if self.last_full_refresh_date is not None
            else None
        )
        object.__setattr__(self, "partition_row_counts", cleaned_counts)
        object.__setattr__(self, "partition_object_keys", cleaned_obj_keys)
        object.__setattr__(self, "key_index_object_key", cleaned_idx_key)
        object.__setattr__(self, "last_full_refresh_date", cleaned_full_date)
        object.__setattr__(self, "refreshed_months", tuple(str(m) for m in self.refreshed_months))
        object.__setattr__(self, "total_rows", int(self.total_rows))

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "table_slug": self.table_slug,
            "strategy": self.strategy,
            "watermark_date": self.watermark_date,
            "max_observed_cursor": self.max_observed_cursor,
            "last_window_start": self.last_window_start,
            "last_window_end": self.last_window_end,
            "refreshed_months": list(self.refreshed_months),
            "partition_row_counts": {
                m: int(cnt)
                for m, cnt in sorted(self.partition_row_counts.items())
                if int(cnt) > 0
            },
            "total_rows": int(self.total_rows),
            "updated_at": self.updated_at,
        }
        if self.partition_object_keys:
            out["partition_object_keys"] = dict(sorted(self.partition_object_keys.items()))
        if self.key_index_object_key is not None:
            out["key_index_object_key"] = self.key_index_object_key
        if self.last_full_refresh_date is not None:
            out["last_full_refresh_date"] = self.last_full_refresh_date
        return out

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> TableWatermark:
        raw_counts = raw.get("partition_row_counts") or {}
        if not isinstance(raw_counts, Mapping):
            raise ValueError("partition_row_counts must be a mapping")
        parsed_counts: dict[str, int] = {}
        for month, cnt in raw_counts.items():
            if isinstance(cnt, bool):
                raise ValueError(f"Invalid boolean partition row count for {month!r}")
            ival = int(cnt)
            if ival > 0:
                parsed_counts[str(month)] = ival
        raw_obj_keys = raw.get("partition_object_keys") or {}
        if not isinstance(raw_obj_keys, Mapping):
            raise ValueError("partition_object_keys must be a mapping")
        parsed_obj_keys = {
            str(m): str(k)
            for m, k in raw_obj_keys.items()
            if isinstance(k, str) and k.strip()
        }
        raw_idx_key = raw.get("key_index_object_key")
        idx_key = str(raw_idx_key) if isinstance(raw_idx_key, str) and raw_idx_key.strip() else None
        raw_full_date = raw.get("last_full_refresh_date")
        full_date = str(raw_full_date) if isinstance(raw_full_date, str) and raw_full_date.strip() else None
        return cls(
            table_slug=str(raw["table_slug"]),
            strategy=raw["strategy"],
            watermark_date=raw.get("watermark_date"),
            max_observed_cursor=raw.get("max_observed_cursor"),
            last_window_start=raw.get("last_window_start"),
            last_window_end=raw.get("last_window_end"),
            refreshed_months=tuple(str(m) for m in (raw.get("refreshed_months") or ())),
            partition_row_counts=parsed_counts,
            total_rows=int(raw.get("total_rows", 0)),
            updated_at=str(raw.get("updated_at") or ""),
            partition_object_keys=parsed_obj_keys,
            key_index_object_key=idx_key,
            last_full_refresh_date=full_date,
        )


@dataclass(frozen=True)
class IncrementalCheckpoint:
    """Scope-isolated checkpoint snapshot committed atomically after release verification."""

    schema_version: int
    domain_id: str
    scope: ScopeName
    updated_at: str
    last_successful_version: str
    last_successful_batch_id: str
    tables: dict[str, TableWatermark]
    state_snapshot_id: str | None = None

    def __post_init__(self) -> None:
        if isinstance(self.schema_version, bool) or int(self.schema_version) != 1:
            raise ValueError(f"Unsupported checkpoint schema_version: {self.schema_version!r}")
        validate_lake_identifier(self.domain_id, "domain_id")
        if self.scope not in _VALID_SCOPES:
            raise ValueError(f"Unsupported checkpoint scope: {self.scope!r}")
        cleaned_snap = (
            validate_lake_identifier(self.state_snapshot_id, "state_snapshot_id")
            if isinstance(self.state_snapshot_id, str) and self.state_snapshot_id.strip()
            else None
        )
        object.__setattr__(self, "schema_version", 1)
        object.__setattr__(self, "tables", dict(sorted(self.tables.items())))
        object.__setattr__(self, "state_snapshot_id", cleaned_snap)

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "schema_version": self.schema_version,
            "domain_id": self.domain_id,
            "scope": self.scope,
            "updated_at": self.updated_at,
            "last_successful_version": self.last_successful_version,
            "last_successful_batch_id": self.last_successful_batch_id,
            "tables": {slug: wm.to_dict() for slug, wm in sorted(self.tables.items())},
        }
        if self.state_snapshot_id is not None:
            out["state_snapshot_id"] = self.state_snapshot_id
        return out

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> IncrementalCheckpoint:
        raw_tables = raw.get("tables") or {}
        if not isinstance(raw_tables, Mapping):
            raise ValueError("checkpoint.tables must be a mapping")
        tables = {
            str(slug): TableWatermark.from_dict(wm_raw)
            for slug, wm_raw in raw_tables.items()
        }
        raw_snap = raw.get("state_snapshot_id")
        snap_id = str(raw_snap) if isinstance(raw_snap, str) and raw_snap.strip() else None
        return cls(
            schema_version=int(raw["schema_version"]),
            domain_id=str(raw["domain_id"]),
            scope=raw["scope"],
            updated_at=str(raw.get("updated_at") or ""),
            last_successful_version=str(raw.get("last_successful_version") or ""),
            last_successful_batch_id=str(raw.get("last_successful_batch_id") or ""),
            tables=tables,
            state_snapshot_id=snap_id,
        )


@dataclass(frozen=True)
class IncrementalRunSummary:
    """Structured incremental execution telemetry attached to PipelineRunReport and audit records."""

    requested_sync_mode: SyncMode
    effective_sync_mode: EffectiveSyncMode
    scope: ScopeName
    windows: dict[str, dict[str, Any]]
    delta_row_counts: dict[str, int]
    merged_row_counts: dict[str, int]
    dirty_months: tuple[str, ...]
    carried_forward_partitions: int
    rebuilt_partitions: int
    watermarks: dict[str, str | None]
    checkpoint_updated: bool
    extract_stats: dict[str, dict[str, Any]]

    def to_dict(self) -> dict[str, Any]:
        return {
            "requested_sync_mode": self.requested_sync_mode,
            "effective_sync_mode": self.effective_sync_mode,
            "scope": self.scope,
            "windows": {slug: dict(info) for slug, info in sorted(self.windows.items())},
            "delta_row_counts": {slug: int(cnt) for slug, cnt in sorted(self.delta_row_counts.items())},
            "merged_row_counts": {slug: int(cnt) for slug, cnt in sorted(self.merged_row_counts.items())},
            "dirty_months": list(self.dirty_months),
            "carried_forward_partitions": int(self.carried_forward_partitions),
            "rebuilt_partitions": int(self.rebuilt_partitions),
            "watermarks": dict(sorted(self.watermarks.items())),
            "checkpoint_updated": bool(self.checkpoint_updated),
            "extract_stats": {slug: dict(st) for slug, st in sorted(self.extract_stats.items())},
        }


@dataclass(frozen=True)
class TableMergePlan:
    """Deterministic in-memory merge result for one upstream table."""

    table_slug: str
    merged_by_month: dict[str, list[dict[str, Any]]]
    next_key_index: dict[str, str]
    dirty_months: tuple[str, ...]
    cleared_months: tuple[str, ...]
    merged_records: list[dict[str, Any]]
    delta_count: int


@dataclass(frozen=True)
class ResolvedSyncPlan:
    """Resolved effective sync mode, specs, and date windows for a pipeline run."""

    requested_sync_mode: SyncMode
    effective_sync_mode: EffectiveSyncMode
    scope: ScopeName
    specs_by_slug: dict[str, TableSyncSpec]
    windows_by_slug: dict[str, DateWindow | None]
    effective_end_date: str


def extract_record_source_key(record: Mapping[str, Any]) -> str:
    """Extract a non-empty deterministic source key from a raw or projected record."""
    canonical = record.get("canonical_fields")
    fields = record.get("fields")
    candidates: list[Any] = [record.get("source_id")]
    if isinstance(canonical, Mapping):
        candidates.append(canonical.get("source_key"))
    if isinstance(fields, Mapping):
        candidates.append(fields.get("SourceID"))
    candidates.append(record.get("record_id"))

    for raw in candidates:
        if raw is None or isinstance(raw, bool):
            continue
        if isinstance(raw, list):
            unpacked = FieldUnpacker.unpack(1, raw)
            text = str(unpacked or "").strip()
        else:
            text = str(raw).strip()
        if text:
            return text
    raise ValueError("Record is missing a non-empty source key")


def _parse_month_candidate(value: Any) -> str:
    if value is None or isinstance(value, bool):
        return NULL_PARTITION_MONTH
    if isinstance(value, list):
        unpacked = FieldUnpacker.unpack(1, value)
        if not unpacked:
            return NULL_PARTITION_MONTH
        value = unpacked
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return NULL_PARTITION_MONTH
        if _MONTH_RE.fullmatch(text):
            return text
        parsed = MixedDateParser.parse(text)
        if parsed.iso_date is not None:
            return parsed.iso_date[:7]
        return normalize_partition_month(text)
    parsed = MixedDateParser.parse(value)
    if parsed.iso_date is not None:
        return parsed.iso_date[:7]
    return NULL_PARTITION_MONTH


def _extract_record_cursor_date(record: Mapping[str, Any], spec: TableSyncSpec) -> str | None:
    """Extract canonical Asia/Shanghai YYYY-MM-DD cursor date for a record, or None if empty/unparseable."""
    canonical = record.get("canonical_fields")
    fields = record.get("fields")
    found_val: Any = None
    has_val = False
    if isinstance(canonical, Mapping) and spec.cursor_canonical_column:
        if spec.cursor_canonical_column in canonical:
            found_val = canonical.get(spec.cursor_canonical_column)
            has_val = True
    if not has_val and isinstance(fields, Mapping) and spec.cursor_field_name:
        if spec.cursor_field_name in fields:
            found_val = fields.get(spec.cursor_field_name)
            has_val = True
    if not has_val and spec.cursor_canonical_column:
        if isinstance(fields, Mapping) and spec.cursor_canonical_column in fields:
            found_val = fields.get(spec.cursor_canonical_column)
            has_val = True
        elif spec.cursor_canonical_column in record:
            found_val = record.get(spec.cursor_canonical_column)
            has_val = True
    if not has_val or found_val is None or isinstance(found_val, bool):
        return None
    if isinstance(found_val, list):
        found_val = FieldUnpacker.unpack(1, found_val)
    parsed = MixedDateParser.parse(found_val)
    return parsed.iso_date


def _is_cursor_empty(record: Mapping[str, Any], spec: TableSyncSpec) -> bool:
    """Return True iff the configured cursor value on `record` is absent, None, or blank."""
    canonical = record.get("canonical_fields")
    fields = record.get("fields")
    found_val: Any = None
    has_val = False
    if isinstance(canonical, Mapping) and spec.cursor_canonical_column:
        if spec.cursor_canonical_column in canonical:
            found_val = canonical.get(spec.cursor_canonical_column)
            has_val = True
    if not has_val and isinstance(fields, Mapping) and spec.cursor_field_name:
        if spec.cursor_field_name in fields:
            found_val = fields.get(spec.cursor_field_name)
            has_val = True
    if not has_val and spec.cursor_canonical_column:
        if isinstance(fields, Mapping) and spec.cursor_canonical_column in fields:
            found_val = fields.get(spec.cursor_canonical_column)
            has_val = True
        elif spec.cursor_canonical_column in record:
            found_val = record.get(spec.cursor_canonical_column)
            has_val = True
    if not has_val or found_val is None:
        return True
    if isinstance(found_val, str):
        return not found_val.strip()
    if isinstance(found_val, list):
        unpacked = FieldUnpacker.unpack(1, found_val)
        return not str(unpacked or "").strip()
    return False


def extract_record_partition_month(record: Mapping[str, Any], spec: TableSyncSpec) -> str:
    """Determine the canonical YYYY-MM partition month (or __null__) for a source record."""
    canonical = record.get("canonical_fields")
    fields = record.get("fields")

    if isinstance(canonical, Mapping):
        for col in (spec.partition_canonical_column, spec.cursor_canonical_column):
            if col and col in canonical:
                month = _parse_month_candidate(canonical.get(col))
                if month != NULL_PARTITION_MONTH:
                    return month

    if isinstance(fields, Mapping) and spec.cursor_field_name and spec.cursor_field_name in fields:
        month = _parse_month_candidate(fields.get(spec.cursor_field_name))
        if month != NULL_PARTITION_MONTH:
            return month

    for fallback_key in ("biz_month", "biz_date"):
        for container in (canonical, fields, record):
            if isinstance(container, Mapping) and fallback_key in container:
                month = _parse_month_candidate(container.get(fallback_key))
                if month != NULL_PARTITION_MONTH:
                    return month

    return NULL_PARTITION_MONTH


def _dedupe_records_by_mtime(
    records: Sequence[Mapping[str, Any]],
    spec: TableSyncSpec,
) -> list[dict[str, Any]]:
    by_key: dict[str, dict[str, Any]] = {}
    for rec in records:
        skey = extract_record_source_key(rec)
        rec_copy = dict(rec)
        existing = by_key.get(skey)
        if _incoming_wins(existing, rec_copy):
            by_key[skey] = rec_copy
    return [by_key[k] for k in sorted(by_key.keys())]


def merge_table_partitions(
    *,
    table_slug: str,
    spec: TableSyncSpec,
    baseline_by_month: Mapping[str, Sequence[Mapping[str, Any]]],
    baseline_key_index: Mapping[str, str],
    incoming_records: Sequence[Mapping[str, Any]],
    effective_mode: EffectiveSyncMode,
    window: DateWindow | None,
) -> TableMergePlan:
    """Idempotently merge incoming records into monthly source partitions."""
    validate_lake_identifier(table_slug, "table_slug")
    if spec.table_slug != table_slug:
        raise ValueError(f"TableSyncSpec.table_slug {spec.table_slug!r} != {table_slug!r}")

    before_by_month: dict[str, dict[str, dict[str, Any]]] = {}
    for month, rows in baseline_by_month.items():
        if not rows:
            continue
        month_bucket: dict[str, dict[str, Any]] = {}
        for rec in rows:
            skey = extract_record_source_key(rec)
            rec_copy = dict(rec)
            if _incoming_wins(month_bucket.get(skey), rec_copy):
                month_bucket[skey] = rec_copy
        if month_bucket:
            before_by_month[str(month)] = month_bucket

    baseline_sorted: dict[str, list[dict[str, Any]]] = {
        m: [before_by_month[m][k] for k in sorted(before_by_month[m].keys())]
        for m in _sort_months(before_by_month.keys())
    }
    prior_months = set(baseline_sorted.keys()) | {str(m) for m in baseline_key_index.values()}

    if effective_mode in _FULL_REBUILD_MODES or spec.strategy == "FULL" or window is None:
        deduped = _dedupe_records_by_mtime(incoming_records, spec)
        month_maps: dict[str, dict[str, dict[str, Any]]] = {}
        next_key_index: dict[str, str] = {}
        for rec in deduped:
            skey = extract_record_source_key(rec)
            month = extract_record_partition_month(rec, spec)
            month_maps.setdefault(month, {})[skey] = rec
            next_key_index[skey] = month

        merged_by_month: dict[str, list[dict[str, Any]]] = {
            m: [month_maps[m][k] for k in sorted(month_maps[m].keys())]
            for m in _sort_months(month_maps.keys())
            if month_maps[m]
        }
        new_months = set(merged_by_month.keys())
        cleared_months = tuple(_sort_months(prior_months - new_months))
        if effective_mode in _FULL_REBUILD_MODES:
            dirty_months = tuple(_sort_months(new_months | set(cleared_months)))
        else:
            dirty_set: set[str] = set(cleared_months)
            for m in set(baseline_sorted.keys()) | new_months:
                if _canonical_json(baseline_sorted.get(m, [])) != _canonical_json(
                    merged_by_month.get(m, [])
                ):
                    dirty_set.add(m)
            dirty_months = tuple(_sort_months(dirty_set))
        merged_records = [
            rec
            for m in _sort_months(merged_by_month.keys())
            for rec in merged_by_month[m]
        ]
        return TableMergePlan(
            table_slug=table_slug,
            merged_by_month=merged_by_month,
            next_key_index=next_key_index,
            dirty_months=dirty_months,
            cleared_months=cleared_months,
            merged_records=merged_records,
            delta_count=len(incoming_records),
        )

    month_maps = {
        m: dict(bucket)
        for m, bucket in before_by_month.items()
    }
    next_key_index = {str(k): str(v) for k, v in baseline_key_index.items()}
    for m, bucket in month_maps.items():
        for skey in bucket:
            next_key_index.setdefault(skey, m)

    if spec.strategy == "INCREMENTAL_DATE_WINDOW":
        incoming_keys = {extract_record_source_key(r) for r in incoming_records}
        if window is not None:
            # Because the upstream date-window fetch is complete over [start_date, end_date],
            # evict baseline keys whose stored cursor date lies in the window (hard deletes
            # or back-dated moves out of the active window) when absent from incoming_records.
            for m in list(month_maps.keys()):
                bucket = month_maps[m]
                for skey in list(bucket.keys()):
                    if skey in incoming_keys:
                        continue
                    stored_rec = bucket[skey]
                    if m == NULL_PARTITION_MONTH and spec.include_empty_cursor and _is_cursor_empty(stored_rec, spec):
                        bucket.pop(skey, None)
                        if next_key_index.get(skey) == m:
                            next_key_index.pop(skey, None)
                        continue
                    cursor_iso = _extract_record_cursor_date(stored_rec, spec)
                    if cursor_iso is not None and window.start_date <= cursor_iso <= window.end_date:
                        bucket.pop(skey, None)
                        if next_key_index.get(skey) == m:
                            next_key_index.pop(skey, None)
                if not bucket:
                    month_maps.pop(m, None)

        for raw_rec in incoming_records:
            rec = dict(raw_rec)
            skey = extract_record_source_key(rec)
            new_month = extract_record_partition_month(rec, spec)
            old_month = next_key_index.get(skey)
            old_rec = (
                month_maps[old_month].get(skey)
                if old_month is not None and old_month in month_maps
                else None
            )
            if not _incoming_wins(old_rec, rec):
                continue

            for other_month in list(month_maps.keys()):
                if other_month != new_month and skey in month_maps[other_month]:
                    month_maps[other_month].pop(skey, None)
                    if not month_maps[other_month]:
                        month_maps.pop(other_month, None)
            month_maps.setdefault(new_month, {})[skey] = rec
            next_key_index[skey] = new_month

    elif spec.strategy == "MONTHLY_FULL_REFRESH":
        refreshed = set(window.months) if window is not None else set()
        for m in refreshed:
            month_maps.pop(m, None)
            for skey in [k for k, indexed_m in next_key_index.items() if indexed_m == m]:
                next_key_index.pop(skey, None)

        deduped = _dedupe_records_by_mtime(incoming_records, spec)
        for rec in deduped:
            skey = extract_record_source_key(rec)
            new_month = extract_record_partition_month(rec, spec)
            old_month = next_key_index.get(skey)
            if old_month is not None and old_month != new_month and old_month in month_maps:
                month_maps[old_month].pop(skey, None)
                if not month_maps[old_month]:
                    month_maps.pop(old_month, None)
            month_maps.setdefault(new_month, {})[skey] = rec
            next_key_index[skey] = new_month
    else:
        raise ValueError(f"Unsupported TableSyncStrategy: {spec.strategy!r}")

    merged_by_month = {
        m: [month_maps[m][k] for k in sorted(month_maps[m].keys())]
        for m in _sort_months(month_maps.keys())
        if month_maps[m]
    }

    dirty_set: set[str] = set()
    cleared_set: set[str] = set()
    all_touched_months = set(baseline_sorted.keys()) | set(merged_by_month.keys())
    for m in all_touched_months:
        before_rows = baseline_sorted.get(m, [])
        after_rows = merged_by_month.get(m, [])
        if before_rows and not after_rows:
            cleared_set.add(m)
            dirty_set.add(m)
        elif _canonical_json(before_rows) != _canonical_json(after_rows):
            dirty_set.add(m)

    merged_records = [
        rec
        for m in _sort_months(merged_by_month.keys())
        for rec in merged_by_month[m]
    ]
    return TableMergePlan(
        table_slug=table_slug,
        merged_by_month=merged_by_month,
        next_key_index=next_key_index,
        dirty_months=tuple(_sort_months(dirty_set)),
        cleared_months=tuple(_sort_months(cleared_set)),
        merged_records=merged_records,
        delta_count=len(incoming_records),
    )


def resolve_sync_plan(
    specs: Sequence[TableSyncSpec],
    *,
    checkpoint: IncrementalCheckpoint | None,
    sync_options: IncrementalSyncOptions,
    source_mode: str,
    report_date: str,
    is_synthetic: bool,
) -> ResolvedSyncPlan:
    """Resolve effective sync mode and per-table DateWindows from checkpoint and options."""
    clean_report_date = _parse_strict_date(report_date, "report_date")
    scope: ScopeName = "synthetic" if is_synthetic else "real"

    overrides: dict[str, Any] = {}
    if sync_options.overlap_days is not None:
        overrides["overlap_days"] = sync_options.overlap_days
    if sync_options.max_window_days is not None:
        overrides["max_window_days"] = sync_options.max_window_days
    if sync_options.max_records_per_window is not None:
        overrides["max_records_per_window"] = sync_options.max_records_per_window

    specs_by_slug: dict[str, TableSyncSpec] = {}
    for spec in specs:
        if spec.table_slug in specs_by_slug:
            raise ValueError(f"Duplicate TableSyncSpec for table_slug={spec.table_slug!r}")
        specs_by_slug[spec.table_slug] = replace(spec, **overrides) if overrides else spec

    req_mode = sync_options.sync_mode
    if req_mode == "full":
        effective_mode: EffectiveSyncMode = "full"
    elif req_mode == "backfill":
        if sync_options.window_start is None and sync_options.window_end is None:
            effective_mode = "backfill_full"
        elif sync_options.window_start is not None and sync_options.window_end is not None:
            effective_mode = "backfill_window"
        else:
            raise ValueError(
                "backfill with a partial window requires both --window-start and --window-end"
            )
    elif req_mode == "incremental":
        effective_mode = "full_cold_start" if checkpoint is None else "incremental"
    elif req_mode == "auto":
        if checkpoint is None:
            effective_mode = "full_cold_start"
        elif (
            source_mode == "feishu-bitable"
            or sync_options.window_start is not None
            or sync_options.window_end is not None
        ):
            effective_mode = "incremental"
        else:
            effective_mode = "full"
    else:
        raise ValueError(f"Unsupported sync_mode: {req_mode!r}")

    effective_end = sync_options.window_end or clean_report_date
    windows_by_slug: dict[str, DateWindow | None] = {}

    if effective_mode in _FULL_REBUILD_MODES:
        for slug in specs_by_slug:
            windows_by_slug[slug] = None
    else:
        for slug, spec in specs_by_slug.items():
            if spec.strategy == "FULL":
                windows_by_slug[slug] = None
                continue

            prior_wm = (
                checkpoint.tables[slug].watermark_date
                if checkpoint is not None and slug in checkpoint.tables
                else None
            )
            if spec.strategy == "INCREMENTAL_DATE_WINDOW":
                prior_table_wm = (
                    checkpoint.tables.get(slug)
                    if checkpoint is not None
                    else None
                )
                if (
                    sync_options.window_start is None
                    and effective_mode == "incremental"
                    and spec.full_refresh_interval_days is not None
                ):
                    last_full = (
                        prior_table_wm.last_full_refresh_date
                        if prior_table_wm is not None
                        else None
                    )
                    if last_full is None or (
                        dt.date.fromisoformat(effective_end) - dt.date.fromisoformat(last_full)
                    ).days >= spec.full_refresh_interval_days:
                        windows_by_slug[slug] = None
                        continue

                if sync_options.window_start is not None:
                    start = sync_options.window_start
                else:
                    anchor = min(prior_wm, effective_end) if prior_wm is not None else effective_end
                    start = (
                        dt.date.fromisoformat(anchor) - dt.timedelta(days=spec.overlap_days)
                    ).isoformat()
                if start > effective_end:
                    raise ValueError(
                        f"Computed window_start ({start}) exceeds window_end ({effective_end}) for {slug}"
                    )
                windows_by_slug[slug] = DateWindow(start_date=start, end_date=effective_end)
            elif spec.strategy == "MONTHLY_FULL_REFRESH":
                if sync_options.window_start is not None:
                    start_anchor = sync_options.window_start
                else:
                    anchor = min(prior_wm, effective_end) if prior_wm is not None else effective_end
                    start_anchor = (
                        dt.date.fromisoformat(anchor) - dt.timedelta(days=spec.overlap_days)
                    ).isoformat()
                if start_anchor > effective_end:
                    raise ValueError(
                        f"Computed window_start ({start_anchor}) exceeds window_end ({effective_end}) for {slug}"
                    )
                range_months = _derive_months_in_range(start_anchor, effective_end)
                if effective_mode == "backfill_window":
                    combined_months = sorted(set(range_months))
                else:
                    trailing_months = _derive_trailing_months(
                        effective_end[:7], spec.refresh_months_lookback
                    )
                    combined_months = sorted(set(range_months) | set(trailing_months))
                earliest_day = f"{combined_months[0]}-01"
                windows_by_slug[slug] = DateWindow(
                    start_date=earliest_day,
                    end_date=effective_end,
                    months=tuple(combined_months),
                )
            else:
                raise ValueError(f"Unsupported TableSyncStrategy: {spec.strategy!r}")

    return ResolvedSyncPlan(
        requested_sync_mode=req_mode,
        effective_sync_mode=effective_mode,
        scope=scope,
        specs_by_slug=specs_by_slug,
        windows_by_slug=windows_by_slug,
        effective_end_date=effective_end,
    )


def build_next_checkpoint(
    *,
    domain_id: str,
    scope: ScopeName,
    version: str,
    batch_id: str,
    sync_plan: ResolvedSyncPlan,
    prior_checkpoint: IncrementalCheckpoint | None,
    table_plans: Mapping[str, TableMergePlan],
    extract_stats: Mapping[str, TableExtractStats],
    updated_at: str | None = None,
) -> IncrementalCheckpoint:
    """Construct the next monotonic IncrementalCheckpoint after successful release publishing."""
    now_iso = updated_at or dt.datetime.now(TZ_UTC8).isoformat()
    effective_end = sync_plan.effective_end_date
    is_full_rebuild = sync_plan.effective_sync_mode in _FULL_REBUILD_MODES

    next_tables: dict[str, TableWatermark] = {}
    for slug, spec in sorted(sync_plan.specs_by_slug.items()):
        plan = table_plans[slug]
        window = sync_plan.windows_by_slug.get(slug)
        stats = extract_stats.get(slug)
        prior_wm = prior_checkpoint.tables.get(slug) if prior_checkpoint is not None else None

        if stats is not None and stats.window is not None:
            eff_win = stats.window
        else:
            eff_win = window

        if is_full_rebuild or prior_wm is None or prior_wm.watermark_date is None:
            next_watermark = effective_end
        elif eff_win is None:
            next_watermark = max(prior_wm.watermark_date, effective_end)
        else:
            # Advance watermark only when the extracted window overlaps or is contiguous
            # with prior_wm.watermark_date; preserve prior watermark across forward gaps.
            win_start_d = dt.date.fromisoformat(eff_win.start_date)
            prior_wm_d = dt.date.fromisoformat(prior_wm.watermark_date)
            if win_start_d <= prior_wm_d + dt.timedelta(days=1):
                next_watermark = max(prior_wm.watermark_date, effective_end)
            else:
                next_watermark = prior_wm.watermark_date

        observed_cursor = stats.max_observed_cursor if stats is not None else None
        if is_full_rebuild or prior_wm is None or prior_wm.max_observed_cursor is None:
            next_observed_cursor = observed_cursor
        elif observed_cursor is not None:
            next_observed_cursor = max(prior_wm.max_observed_cursor, observed_cursor)
        else:
            next_observed_cursor = prior_wm.max_observed_cursor

        refreshed_months = (
            tuple(eff_win.months)
            if eff_win is not None
            else plan.dirty_months
        )
        partition_row_counts = {
            month: len(rows)
            for month, rows in sorted(plan.merged_by_month.items())
            if len(rows) > 0
        }
        did_full_table_refresh = is_full_rebuild or spec.strategy == "FULL" or eff_win is None
        next_full_refresh_date = (
            effective_end
            if did_full_table_refresh
            else (prior_wm.last_full_refresh_date if prior_wm is not None else None)
        )
        next_tables[slug] = TableWatermark(
            table_slug=slug,
            strategy=spec.strategy,
            watermark_date=next_watermark,
            max_observed_cursor=next_observed_cursor,
            last_window_start=eff_win.start_date if eff_win is not None else None,
            last_window_end=eff_win.end_date if eff_win is not None else None,
            refreshed_months=refreshed_months,
            partition_row_counts=partition_row_counts,
            total_rows=len(plan.merged_records),
            updated_at=now_iso,
            partition_object_keys=(
                {
                    m: k
                    for m, k in prior_wm.partition_object_keys.items()
                    if m in partition_row_counts
                }
                if (prior_wm is not None and not is_full_rebuild)
                else {}
            ),
            key_index_object_key=prior_wm.key_index_object_key if prior_wm is not None else None,
            last_full_refresh_date=next_full_refresh_date,
        )

    return IncrementalCheckpoint(
        schema_version=1,
        domain_id=domain_id,
        scope=scope,
        updated_at=now_iso,
        last_successful_version=version,
        last_successful_batch_id=batch_id,
        tables=next_tables,
    )


class IncrementalStateStore:
    """ObjectStorageAdapter-backed store for incremental checkpoints, key indices, and source partitions."""

    def __init__(self, storage: ObjectStorageAdapter) -> None:
        self._storage = storage

    @staticmethod
    def scope_name(is_synthetic: bool) -> ScopeName:
        return "synthetic" if is_synthetic else "real"

    @classmethod
    def state_prefix(cls, domain_id: str, *, is_synthetic: bool) -> str:
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        return f"{clean_domain}/_state/{cls.scope_name(is_synthetic)}"

    @classmethod
    def checkpoint_key(cls, domain_id: str, *, is_synthetic: bool) -> str:
        return normalize_storage_key(
            f"{cls.state_prefix(domain_id, is_synthetic=is_synthetic)}/incremental-checkpoints.json"
        )

    @classmethod
    def version_checkpoint_key(
        cls,
        domain_id: str,
        version: str,
        *,
        is_synthetic: bool,
    ) -> str:
        clean_version = validate_lake_identifier(version, "version")
        return normalize_storage_key(
            f"{cls.state_prefix(domain_id, is_synthetic=is_synthetic)}/versions/v={clean_version}/incremental-checkpoints.json"
        )

    @classmethod
    def key_index_key(cls, domain_id: str, table_slug: str, *, is_synthetic: bool) -> str:
        clean_slug = validate_lake_identifier(table_slug, "table_slug")
        return normalize_storage_key(
            f"{cls.state_prefix(domain_id, is_synthetic=is_synthetic)}/key-index/{clean_slug}.json"
        )

    @classmethod
    def snapshot_key_index_key(
        cls,
        domain_id: str,
        snapshot_id: str,
        table_slug: str,
        *,
        is_synthetic: bool,
    ) -> str:
        clean_snap = validate_lake_identifier(snapshot_id, "snapshot_id")
        clean_slug = validate_lake_identifier(table_slug, "table_slug")
        return normalize_storage_key(
            f"{cls.state_prefix(domain_id, is_synthetic=is_synthetic)}/snapshots/{clean_snap}/key-index/{clean_slug}.json"
        )

    @classmethod
    def source_partition_key(
        cls,
        domain_id: str,
        table_slug: str,
        month: str,
        *,
        is_synthetic: bool,
    ) -> str:
        clean_slug = validate_lake_identifier(table_slug, "table_slug")
        clean_month = validate_lake_identifier(month, "month")
        if clean_month != NULL_PARTITION_MONTH and not _MONTH_RE.fullmatch(clean_month):
            raise ValueError(f"Invalid partition month: {month!r}")
        return normalize_storage_key(
            f"{cls.state_prefix(domain_id, is_synthetic=is_synthetic)}/source-partitions/{clean_slug}/month={clean_month}.parquet"
        )

    @classmethod
    def snapshot_source_partition_key(
        cls,
        domain_id: str,
        snapshot_id: str,
        table_slug: str,
        month: str,
        *,
        is_synthetic: bool,
    ) -> str:
        clean_snap = validate_lake_identifier(snapshot_id, "snapshot_id")
        clean_slug = validate_lake_identifier(table_slug, "table_slug")
        clean_month = validate_lake_identifier(month, "month")
        if clean_month != NULL_PARTITION_MONTH and not _MONTH_RE.fullmatch(clean_month):
            raise ValueError(f"Invalid partition month: {month!r}")
        return normalize_storage_key(
            f"{cls.state_prefix(domain_id, is_synthetic=is_synthetic)}/snapshots/{clean_snap}/source-partitions/{clean_slug}/month={clean_month}.parquet"
        )

    def _load_checkpoint_at_key(self, key: str) -> IncrementalCheckpoint | None:
        if self._storage.head_object(key) is None:
            return None
        try:
            raw = self._storage.get_object(key)
        except ObjectNotFoundError:
            return None
        parsed = json.loads(raw.decode("utf-8"))
        if not isinstance(parsed, Mapping):
            raise ValueError(f"Corrupted incremental checkpoint at {key}: expected JSON object")
        return IncrementalCheckpoint.from_dict(parsed)

    def load_checkpoint(
        self,
        domain_id: str,
        *,
        is_synthetic: bool,
    ) -> IncrementalCheckpoint | None:
        key = self.checkpoint_key(domain_id, is_synthetic=is_synthetic)
        return self._load_checkpoint_at_key(key)

    def load_version_checkpoint(
        self,
        domain_id: str,
        version: str,
        *,
        is_synthetic: bool,
    ) -> IncrementalCheckpoint | None:
        key = self.version_checkpoint_key(domain_id, version, is_synthetic=is_synthetic)
        return self._load_checkpoint_at_key(key)

    def activate_version_checkpoint(
        self,
        domain_id: str,
        version: str,
        *,
        is_synthetic: bool,
    ) -> IncrementalCheckpoint | None:
        """Atomically point active incremental-checkpoints.json to a previously staged/committed version snapshot."""
        version_cp = self.load_version_checkpoint(domain_id, version, is_synthetic=is_synthetic)
        if version_cp is None:
            return None
        cp_key = self.checkpoint_key(domain_id, is_synthetic=is_synthetic)
        cp_bytes = (
            json.dumps(version_cp.to_dict(), ensure_ascii=False, indent=2, allow_nan=False) + "\n"
        ).encode("utf-8")
        self._storage.put_object(
            cp_key,
            cp_bytes,
            content_type="application/json; charset=utf-8",
            if_none_match=False,
        )
        return version_cp

    def load_key_index(
        self,
        domain_id: str,
        table_slug: str,
        *,
        is_synthetic: bool,
        key_override: str | None = None,
    ) -> dict[str, str]:
        key = (
            normalize_storage_key(key_override)
            if key_override is not None
            else self.key_index_key(domain_id, table_slug, is_synthetic=is_synthetic)
        )
        if self._storage.head_object(key) is None:
            return {}
        try:
            raw = self._storage.get_object(key)
        except ObjectNotFoundError:
            return {}
        parsed = json.loads(raw.decode("utf-8"))
        if not isinstance(parsed, Mapping):
            raise ValueError(f"Corrupted key index at {key}: expected JSON object")
        return {str(k): str(v) for k, v in parsed.items()}

    def load_source_partition(
        self,
        domain_id: str,
        table_slug: str,
        month: str,
        *,
        is_synthetic: bool,
        require_exists: bool = False,
        expected_rows: int | None = None,
        key_override: str | None = None,
    ) -> list[dict[str, Any]]:
        key = (
            normalize_storage_key(key_override)
            if key_override is not None
            else self.source_partition_key(domain_id, table_slug, month, is_synthetic=is_synthetic)
        )
        if self._storage.head_object(key) is None:
            if require_exists:
                raise ObjectStorageError(
                    f"Missing committed baseline source partition object: {key}"
                )
            return []
        try:
            raw = self._storage.get_object(key)
        except ObjectNotFoundError as exc:
            if require_exists:
                raise ObjectStorageError(
                    f"Missing committed baseline source partition object: {key}"
                ) from exc
            return []
        verify_parquet_bytes(
            raw,
            expected_rows=expected_rows,
            require_non_empty_schema=True,
        )
        decoded_rows = decode_parquet_table(raw)
        out: list[dict[str, Any]] = []
        for row in decoded_rows:
            rec_json = row.get("record_json")
            if not isinstance(rec_json, str):
                raise ValueError(f"Invalid record_json in source partition {key}")
            parsed_rec = json.loads(rec_json)
            if not isinstance(parsed_rec, dict):
                raise ValueError(f"Decoded source partition record must be an object in {key}")
            out.append(parsed_rec)
        return out

    def load_all_source_partitions(
        self,
        domain_id: str,
        table_slug: str,
        active_months: Collection[str],
        *,
        is_synthetic: bool,
        expected_row_counts: Mapping[str, int] | None = None,
        partition_object_keys: Mapping[str, str] | None = None,
    ) -> dict[str, list[dict[str, Any]]]:
        """Read ONLY active non-zero months listed in checkpoint partition_row_counts."""
        loaded: dict[str, list[dict[str, Any]]] = {}
        for month in _sort_months(active_months):
            expected_cnt: int | None = None
            require_exists = False
            if expected_row_counts is not None and month in expected_row_counts:
                expected_cnt = int(expected_row_counts[month])
                require_exists = expected_cnt > 0
            override_key = (
                partition_object_keys.get(month)
                if partition_object_keys is not None
                else None
            )
            rows = self.load_source_partition(
                domain_id,
                table_slug,
                month,
                is_synthetic=is_synthetic,
                require_exists=require_exists,
                expected_rows=expected_cnt,
                key_override=override_key,
            )
            if rows:
                loaded[month] = rows
        return loaded

    def commit_state(
        self,
        *,
        domain_id: str,
        is_synthetic: bool,
        checkpoint: IncrementalCheckpoint,
        table_plans: Mapping[str, TableMergePlan],
        prior_checkpoint: IncrementalCheckpoint | None = None,
        activate: bool = True,
    ) -> IncrementalCheckpoint:
        """Atomically persist immutable snapshot partitions & key indices, then flip checkpoint pointer last."""
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        ver_slug = re.sub(r"[^A-Za-z0-9._-]", "_", checkpoint.last_successful_version or "snap")[:40] or "snap"
        snapshot_id = validate_lake_identifier(f"{ver_slug}-{uuid.uuid4().hex[:8]}", "snapshot_id")

        next_tables: dict[str, TableWatermark] = {}
        for table_slug, plan in sorted(table_plans.items()):
            dirty_set = set(plan.dirty_months) | set(plan.cleared_months)
            prior_wm = (
                prior_checkpoint.tables.get(table_slug)
                if prior_checkpoint is not None
                else None
            )
            cp_wm = checkpoint.tables.get(table_slug)
            prior_part_keys: dict[str, str] = {}
            if prior_wm is not None:
                prior_part_keys.update(prior_wm.partition_object_keys)
            if cp_wm is not None:
                for m, k in cp_wm.partition_object_keys.items():
                    prior_part_keys.setdefault(m, k)

            active_months = [m for m, rows in plan.merged_by_month.items() if len(rows) > 0]
            resolved_part_keys: dict[str, str] = {}
            months_to_write: set[str] = set()

            for month in active_months:
                if month in dirty_set:
                    months_to_write.add(month)
                    continue
                reusable_key = prior_part_keys.get(month)
                if reusable_key is None:
                    legacy_key = self.source_partition_key(
                        clean_domain,
                        table_slug,
                        month,
                        is_synthetic=is_synthetic,
                    )
                    if self._storage.head_object(legacy_key) is not None:
                        reusable_key = legacy_key
                if reusable_key is not None:
                    resolved_part_keys[month] = reusable_key
                else:
                    months_to_write.add(month)

            for month in _sort_months(months_to_write):
                records = plan.merged_by_month.get(month, [])
                parquet_rows = [
                    {
                        "source_key": extract_record_source_key(rec),
                        "record_id": (
                            str(rec["record_id"])
                            if rec.get("record_id") is not None
                            else None
                        ),
                        "last_modified_time": _finite_mtime(rec),
                        "partition_month": month,
                        "record_json": _canonical_json(rec),
                    }
                    for rec in records
                ]
                payload = encode_parquet_table(
                    parquet_rows,
                    schema=SOURCE_PARTITION_SCHEMA,
                    compression=DEFAULT_PARQUET_COMPRESSION,
                    allow_empty_schema=False,
                )
                part_key = self.snapshot_source_partition_key(
                    clean_domain,
                    snapshot_id,
                    table_slug,
                    month,
                    is_synthetic=is_synthetic,
                )
                self._storage.put_object(
                    part_key,
                    payload,
                    content_type="application/vnd.apache.parquet",
                    if_none_match=True,
                )
                if len(records) > 0:
                    resolved_part_keys[month] = part_key

            idx_key = self.snapshot_key_index_key(
                clean_domain,
                snapshot_id,
                table_slug,
                is_synthetic=is_synthetic,
            )
            idx_bytes = (
                json.dumps(
                    dict(sorted(plan.next_key_index.items())),
                    ensure_ascii=False,
                    indent=2,
                    allow_nan=False,
                )
                + "\n"
            ).encode("utf-8")
            self._storage.put_object(
                idx_key,
                idx_bytes,
                content_type="application/json; charset=utf-8",
                if_none_match=True,
            )

            if cp_wm is not None:
                next_tables[table_slug] = replace(
                    cp_wm,
                    partition_object_keys=resolved_part_keys,
                    key_index_object_key=idx_key,
                )

        for slug, wm in checkpoint.tables.items():
            if slug not in next_tables:
                next_tables[slug] = wm

        committed_cp = replace(
            checkpoint,
            tables=next_tables,
            state_snapshot_id=snapshot_id,
        )
        cp_bytes = (
            json.dumps(committed_cp.to_dict(), ensure_ascii=False, indent=2, allow_nan=False) + "\n"
        ).encode("utf-8")

        if committed_cp.last_successful_version:
            ver_cp_key = self.version_checkpoint_key(
                clean_domain,
                committed_cp.last_successful_version,
                is_synthetic=is_synthetic,
            )
            self._storage.put_object(
                ver_cp_key,
                cp_bytes,
                content_type="application/json; charset=utf-8",
                if_none_match=False,
            )

        if activate:
            cp_key = self.checkpoint_key(clean_domain, is_synthetic=is_synthetic)
            self._storage.put_object(
                cp_key,
                cp_bytes,
                content_type="application/json; charset=utf-8",
                if_none_match=False,
            )

        return committed_cp


def load_both_checkpoints_readonly(
    storage: ObjectStorageAdapter,
    domain_id: str,
) -> dict[str, dict[str, Any] | None]:
    """Read real and synthetic incremental checkpoints without mutating storage."""
    store = IncrementalStateStore(storage)
    real_cp = store.load_checkpoint(domain_id, is_synthetic=False)
    synth_cp = store.load_checkpoint(domain_id, is_synthetic=True)
    return {
        "real": real_cp.to_dict() if real_cp is not None else None,
        "synthetic": synth_cp.to_dict() if synth_cp is not None else None,
    }


__all__ = [
    "EffectiveSyncMode",
    "IncrementalCheckpoint",
    "IncrementalRunSummary",
    "IncrementalStateStore",
    "IncrementalSyncOptions",
    "ResolvedSyncPlan",
    "SOURCE_PARTITION_SCHEMA",
    "ScopeName",
    "SyncMode",
    "TableMergePlan",
    "TableWatermark",
    "build_next_checkpoint",
    "extract_record_partition_month",
    "extract_record_source_key",
    "load_both_checkpoints_readonly",
    "merge_table_partitions",
    "resolve_sync_plan",
]
