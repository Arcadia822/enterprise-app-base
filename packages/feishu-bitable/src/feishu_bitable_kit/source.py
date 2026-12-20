from __future__ import annotations

import datetime as dt
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Literal, Mapping, Protocol, Sequence, runtime_checkable

from .bindings import FieldBindingRegistry, SchemaContractError
from .client import (
    _MONTH_PATTERN,
    BitableClient,
    BitableConfigurationError,
    UpstreamPayloadError,
    WindowLimitExceededError,
    _parse_strict_iso_date,
    build_empty_field_filter,
    build_exact_date_window_filter,
    build_month_filter,
    build_single_exact_date_filter,
    deduplicate_records,
)
from .unpacker import FieldUnpacker, MixedDateParser

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
TableSyncStrategy = Literal["FULL", "INCREMENTAL_DATE_WINDOW", "MONTHLY_FULL_REFRESH"]
_VALID_SYNC_STRATEGIES = frozenset(("FULL", "INCREMENTAL_DATE_WINDOW", "MONTHLY_FULL_REFRESH"))


def _require_positive_int(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise BitableConfigurationError(f"{label} must be a positive integer")
    return value


def _require_non_negative_int(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise BitableConfigurationError(f"{label} must be a non-negative integer")
    return value


def _derive_contiguous_months(start_d: dt.date, end_d: dt.date) -> tuple[str, ...]:
    months: list[str] = []
    year, month = start_d.year, start_d.month
    while (year, month) <= (end_d.year, end_d.month):
        months.append(f"{year:04d}-{month:02d}")
        if month == 12:
            year += 1
            month = 1
        else:
            month += 1
    return tuple(months)


@dataclass(frozen=True)
class DateWindow:
    start_date: str
    end_date: str
    months: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        start_d = _parse_strict_iso_date(self.start_date, "start_date")
        end_d = _parse_strict_iso_date(self.end_date, "end_date")
        if start_d > end_d:
            raise BitableConfigurationError(
                f"Invalid DateWindow: start_date={self.start_date!r} must be <= end_date={self.end_date!r}"
            )
        if not self.months:
            object.__setattr__(self, "months", _derive_contiguous_months(start_d, end_d))
            return
        if isinstance(self.months, (str, bytes)):
            raise BitableConfigurationError("DateWindow.months must be a sequence/tuple of YYYY-MM strings")
        try:
            raw_months = list(self.months)
        except TypeError as exc:
            raise BitableConfigurationError("DateWindow.months must be an iterable of YYYY-MM strings") from exc
        normalized: set[str] = set()
        for m in raw_months:
            if not isinstance(m, str) or not _MONTH_PATTERN.fullmatch(m):
                raise BitableConfigurationError(f"Invalid month in DateWindow.months: {m!r}")
            normalized.add(m)
        object.__setattr__(self, "months", tuple(sorted(normalized)))

    def split_chunks(self, max_days: int) -> list[DateWindow]:
        step = _require_positive_int(max_days, "max_days")
        start_d = dt.date.fromisoformat(self.start_date)
        end_d = dt.date.fromisoformat(self.end_date)
        chunks: list[DateWindow] = []
        cursor = start_d
        while cursor <= end_d:
            chunk_end = min(end_d, cursor + dt.timedelta(days=step - 1))
            chunks.append(DateWindow(start_date=cursor.isoformat(), end_date=chunk_end.isoformat()))
            cursor = chunk_end + dt.timedelta(days=1)
        return chunks


@dataclass(frozen=True)
class TableSyncSpec:
    table_slug: str
    strategy: TableSyncStrategy = "FULL"
    cursor_canonical_column: str | None = None
    cursor_field_name: str | None = None
    overlap_days: int = 3
    include_empty_cursor: bool = True
    partition_by_month: bool = True
    partition_canonical_column: str | None = None
    refresh_months_lookback: int = 2
    max_window_days: int = 31
    max_records_per_window: int = 100_000
    max_pages_per_window: int | None = None
    allow_unfiltered_fallback: bool = False
    full_refresh_interval_days: int | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.table_slug, str) or not self.table_slug.strip():
            raise BitableConfigurationError("TableSyncSpec.table_slug must be a non-empty string")
        object.__setattr__(self, "table_slug", self.table_slug.strip())

        if self.strategy not in _VALID_SYNC_STRATEGIES:
            raise BitableConfigurationError(f"Invalid TableSyncSpec.strategy: {self.strategy!r}")

        for attr_name in ("cursor_canonical_column", "cursor_field_name", "partition_canonical_column"):
            raw_opt = getattr(self, attr_name)
            if raw_opt is not None:
                if not isinstance(raw_opt, str) or not raw_opt.strip():
                    raise BitableConfigurationError(
                        f"TableSyncSpec.{attr_name} must be a non-empty string when provided"
                    )
                object.__setattr__(self, attr_name, raw_opt.strip())

        for bool_attr in ("include_empty_cursor", "partition_by_month", "allow_unfiltered_fallback"):
            if not isinstance(getattr(self, bool_attr), bool):
                raise BitableConfigurationError(f"TableSyncSpec.{bool_attr} must be a bool")

        _require_non_negative_int(self.overlap_days, "overlap_days")
        _require_positive_int(self.refresh_months_lookback, "refresh_months_lookback")
        _require_positive_int(self.max_window_days, "max_window_days")
        _require_positive_int(self.max_records_per_window, "max_records_per_window")
        if self.max_pages_per_window is not None:
            _require_positive_int(self.max_pages_per_window, "max_pages_per_window")
        if self.full_refresh_interval_days is not None:
            _require_positive_int(self.full_refresh_interval_days, "full_refresh_interval_days")


@dataclass(frozen=True)
class TableExtractStats:
    table_slug: str
    strategy: TableSyncStrategy
    window: DateWindow | None
    pages_fetched: int
    records_fetched: int
    bisected_windows: int
    empty_cursor_records: int
    max_observed_cursor: str | None
    used_fallback_full: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "table_slug": self.table_slug,
            "strategy": self.strategy,
            "window": (
                {
                    "start_date": self.window.start_date,
                    "end_date": self.window.end_date,
                    "months": list(self.window.months),
                }
                if self.window is not None
                else None
            ),
            "pages_fetched": self.pages_fetched,
            "records_fetched": self.records_fetched,
            "bisected_windows": self.bisected_windows,
            "empty_cursor_records": self.empty_cursor_records,
            "max_observed_cursor": self.max_observed_cursor,
            "used_fallback_full": self.used_fallback_full,
        }


@dataclass(frozen=True)
class TableSnapshot:
    table_slug: str
    table_id: str
    fields: list[dict[str, Any]]
    records: list[dict[str, Any]]
    is_synthetic: bool
    source_kind: str
    fetched_at: str
    extract_stats: TableExtractStats | None = None


@dataclass(frozen=True)
class IncrementalExtractResult:
    snapshots: dict[str, TableSnapshot]
    stats_by_table: dict[str, TableExtractStats]


@runtime_checkable
class UpstreamTableSource(Protocol):
    source_kind: str
    is_synthetic: bool

    def fetch_table_fields(
        self,
        table_slugs: Sequence[str] | None = None,
    ) -> dict[str, list[dict[str, Any]]]: ...

    def extract_tables(
        self,
        table_slugs: Sequence[str] | None = None,
    ) -> dict[str, TableSnapshot]: ...


def _default_now() -> dt.datetime:
    return dt.datetime.now(TZ_UTC8)


def _validate_slug_mapping(
    registry: FieldBindingRegistry,
    table_slug_to_id: Mapping[str, str],
) -> dict[str, str]:
    if not table_slug_to_id:
        raise BitableConfigurationError("table_slug_to_id must be non-empty")

    normalized: dict[str, str] = {}
    for slug, table_id in table_slug_to_id.items():
        if not isinstance(slug, str) or not slug.strip():
            raise BitableConfigurationError("table_slug_to_id contains an empty table_slug")
        if not isinstance(table_id, str) or not table_id.strip():
            raise BitableConfigurationError(f"table_slug_to_id contains an empty table_id for {slug!r}")
        clean_slug = slug.strip()
        clean_id = table_id.strip()
        registry.get_table_bindings(clean_id)
        normalized[clean_slug] = clean_id
    return normalized


def _resolve_requested_slugs(
    slug_to_id: Mapping[str, str],
    table_slugs: Sequence[str] | None,
) -> list[str]:
    if table_slugs is None:
        return sorted(slug_to_id.keys())
    resolved: list[str] = []
    seen: set[str] = set()
    for slug in table_slugs:
        if slug not in slug_to_id:
            raise BitableConfigurationError(f"Unknown table_slug: {slug!r}")
        if slug not in seen:
            seen.add(slug)
            resolved.append(slug)
    return resolved


def _resolve_source_key_params(
    registry: FieldBindingRegistry,
    table_id: str,
    live_fields: Sequence[Mapping[str, Any]],
) -> tuple[str, tuple[str, ...]]:
    source_key_binding = registry.get_source_key_binding(table_id)
    if source_key_binding is None:
        return "SourceID", ()

    for lf in live_fields:
        fid = str(lf.get("field_id") or lf.get("id") or "").strip()
        if fid == source_key_binding.field_id:
            live_name = str(lf.get("field_name") or lf.get("name") or "").strip()
            if live_name and live_name != source_key_binding.field_name:
                # Omit stale contract.field_name once renamed so an unrelated unbound column
                # reusing the old name cannot hijack source-key deduplication.
                aliases = (source_key_binding.field_id,) if source_key_binding.field_id != live_name else ()
                return live_name, aliases
            break
    aliases = (
        (source_key_binding.field_id,)
        if source_key_binding.field_id != source_key_binding.field_name
        else ()
    )
    return source_key_binding.field_name, aliases


@dataclass(frozen=True)
class _ResolvedCursor:
    live_field_name: str | None
    live_field_type: int | None
    field_id: str | None
    contract_field_name: str | None
    etl_contract: str


def _extract_live_field_type(lf: Mapping[str, Any], default_type: int | None) -> int | None:
    raw_type = lf.get("type")
    if raw_type is None:
        raw_type = lf.get("field_type")
    if raw_type is None:
        return default_type
    return raw_type if type(raw_type) is int else None


def _resolve_cursor_field(
    registry: FieldBindingRegistry,
    table_id: str,
    live_fields: Sequence[Mapping[str, Any]],
    spec: TableSyncSpec,
) -> _ResolvedCursor:
    bindings = registry.get_table_bindings(table_id)
    if spec.cursor_canonical_column is not None:
        contract = next(
            (b for b in bindings if b.canonical_column == spec.cursor_canonical_column),
            None,
        )
        if contract is None:
            raise SchemaContractError(
                f"Unknown cursor_canonical_column={spec.cursor_canonical_column!r} for table_id={table_id}"
            )
        for lf in live_fields:
            fid = str(lf.get("field_id") or lf.get("id") or "").strip()
            if fid == contract.field_id:
                live_name = str(lf.get("field_name") or lf.get("name") or "").strip() or None
                live_type = _extract_live_field_type(lf, contract.field_type)
                return _ResolvedCursor(
                    live_field_name=live_name,
                    live_field_type=live_type,
                    field_id=contract.field_id,
                    contract_field_name=contract.field_name,
                    etl_contract=contract.etl_contract,
                )
        return _ResolvedCursor(
            live_field_name=None,
            live_field_type=None,
            field_id=contract.field_id,
            contract_field_name=contract.field_name,
            etl_contract=contract.etl_contract,
        )

    if spec.cursor_field_name is not None:
        bound_match = next(
            (b for b in bindings if b.field_name == spec.cursor_field_name),
            None,
        )
        if bound_match is not None:
            for lf in live_fields:
                fid = str(lf.get("field_id") or lf.get("id") or "").strip()
                if fid == bound_match.field_id:
                    live_name = str(lf.get("field_name") or lf.get("name") or "").strip() or None
                    live_type = _extract_live_field_type(lf, bound_match.field_type)
                    return _ResolvedCursor(
                        live_field_name=live_name,
                        live_field_type=live_type,
                        field_id=bound_match.field_id,
                        contract_field_name=bound_match.field_name,
                        etl_contract=bound_match.etl_contract,
                    )
        for lf in live_fields:
            live_name = str(lf.get("field_name") or lf.get("name") or "").strip()
            if live_name == spec.cursor_field_name:
                fid = str(lf.get("field_id") or lf.get("id") or "").strip() or None
                live_type = _extract_live_field_type(
                    lf, bound_match.field_type if bound_match is not None else None
                )
                return _ResolvedCursor(
                    live_field_name=live_name,
                    live_field_type=live_type,
                    field_id=fid,
                    contract_field_name=spec.cursor_field_name,
                    etl_contract=bound_match.etl_contract if bound_match is not None else "CRITICAL",
                )
        return _ResolvedCursor(
            live_field_name=None,
            live_field_type=None,
            field_id=bound_match.field_id if bound_match is not None else None,
            contract_field_name=spec.cursor_field_name,
            etl_contract=bound_match.etl_contract if bound_match is not None else "CRITICAL",
        )

    raise BitableConfigurationError(
        f"TableSyncSpec for {spec.table_slug!r} with strategy={spec.strategy} "
        "requires cursor_canonical_column or cursor_field_name"
    )


def _extract_cursor_cell_value(
    record: Mapping[str, Any],
    *,
    field_id: str | None,
    live_field_name: str | None,
) -> Any:
    raw_fields = record.get("fields")
    source_map: Mapping[str, Any] = raw_fields if isinstance(raw_fields, Mapping) else record
    if field_id is not None and field_id in source_map:
        return source_map[field_id]
    if live_field_name is not None and live_field_name in source_map:
        return source_map[live_field_name]
    return None


def _is_empty_cell(value: Any) -> bool:
    if value is None or value == "":
        return True
    if isinstance(value, str):
        return not value.strip()
    if isinstance(value, list):
        return len(value) == 0
    return False


def _parse_cursor_date(raw_val: Any, live_field_type: int | None) -> tuple[bool, str | None]:
    if _is_empty_cell(raw_val):
        return True, None
    val = raw_val
    if live_field_type is not None and live_field_type != 5 and live_field_type in FieldUnpacker.SUPPORTED_TYPES:
        val = FieldUnpacker.unpack(live_field_type, raw_val)
        if _is_empty_cell(val):
            return True, None
    parsed = MixedDateParser.parse(val)
    return False, parsed.iso_date


def _parse_cursor_month(raw_val: Any, live_field_type: int | None) -> tuple[bool, str | None]:
    if _is_empty_cell(raw_val):
        return True, None
    val = raw_val
    if live_field_type is not None and live_field_type in FieldUnpacker.SUPPORTED_TYPES:
        val = FieldUnpacker.unpack(live_field_type, raw_val)
        if _is_empty_cell(val):
            return True, None
    if isinstance(val, str):
        text = val.strip()
        if _MONTH_PATTERN.fullmatch(text):
            return False, text
        if len(text) >= 7 and _MONTH_PATTERN.fullmatch(text[:7]):
            parsed = MixedDateParser.parse(text)
            if parsed.iso_date is not None:
                return False, parsed.iso_date[:7]
    return False, None


def _filter_records_for_date_window(
    records: Sequence[dict[str, Any]],
    *,
    cursor: _ResolvedCursor,
    window: DateWindow,
    include_empty_cursor: bool,
) -> list[dict[str, Any]]:
    kept: list[dict[str, Any]] = []
    for rec in records:
        raw_val = _extract_cursor_cell_value(
            rec,
            field_id=cursor.field_id,
            live_field_name=cursor.live_field_name,
        )
        is_empty, iso_date = _parse_cursor_date(raw_val, cursor.live_field_type)
        if iso_date is not None and window.start_date <= iso_date <= window.end_date:
            kept.append(rec)
        elif include_empty_cursor and is_empty:
            kept.append(rec)
    return kept


def _filter_records_for_months(
    records: Sequence[dict[str, Any]],
    *,
    cursor: _ResolvedCursor,
    months: Sequence[str],
    include_empty_cursor: bool,
) -> list[dict[str, Any]]:
    target_months = set(months)
    kept: list[dict[str, Any]] = []
    for rec in records:
        raw_val = _extract_cursor_cell_value(
            rec,
            field_id=cursor.field_id,
            live_field_name=cursor.live_field_name,
        )
        is_empty, month_val = _parse_cursor_month(raw_val, cursor.live_field_type)
        if month_val is not None and month_val in target_months:
            kept.append(rec)
        elif include_empty_cursor and is_empty:
            kept.append(rec)
    return kept


def _compute_cursor_stats(
    deduped: Sequence[dict[str, Any]],
    *,
    cursor: _ResolvedCursor | None,
    strategy: TableSyncStrategy,
) -> tuple[int, str | None]:
    if cursor is None or cursor.live_field_name is None:
        return 0, None
    empty_count = 0
    max_cursor: str | None = None
    parser = _parse_cursor_month if strategy == "MONTHLY_FULL_REFRESH" else _parse_cursor_date
    for rec in deduped:
        raw_val = _extract_cursor_cell_value(
            rec,
            field_id=cursor.field_id,
            live_field_name=cursor.live_field_name,
        )
        is_empty, parsed_val = parser(raw_val, cursor.live_field_type)
        if is_empty:
            empty_count += 1
        elif parsed_val is not None and (max_cursor is None or parsed_val > max_cursor):
            max_cursor = parsed_val
    return empty_count, max_cursor


def _resolve_spec_and_window(
    slug: str,
    sync_specs: Mapping[str, TableSyncSpec] | None,
    windows: Mapping[str, DateWindow | None] | None,
) -> tuple[TableSyncSpec | None, DateWindow | None]:
    spec = sync_specs.get(slug) if sync_specs is not None else None
    if spec is not None and spec.table_slug != slug:
        raise BitableConfigurationError(
            f"sync_specs[{slug!r}] has mismatched table_slug={spec.table_slug!r}"
        )
    window = windows.get(slug) if windows is not None else None
    return spec, window


class FeishuBitableSourceAdapter:
    """Read-only upstream source adapter backed by Feishu Bitable OpenAPI."""

    def __init__(
        self,
        client: BitableClient,
        app_token: str,
        registry: FieldBindingRegistry,
        table_slug_to_id: Mapping[str, str],
        *,
        is_synthetic: bool = False,
        source_kind: str = "feishu-bitable",
        now_fn: Callable[[], dt.datetime] | None = None,
    ) -> None:
        if not isinstance(app_token, str) or not app_token.strip():
            raise BitableConfigurationError("app_token must be non-empty")
        self._client = client
        self._app_token = app_token.strip()
        self._registry = registry
        self._table_slug_to_id = _validate_slug_mapping(registry, table_slug_to_id)
        self.is_synthetic = bool(is_synthetic)
        self.source_kind = source_kind
        self._now_fn = now_fn or _default_now

    def fetch_table_fields(
        self,
        table_slugs: Sequence[str] | None = None,
    ) -> dict[str, list[dict[str, Any]]]:
        target_slugs = _resolve_requested_slugs(self._table_slug_to_id, table_slugs)
        return {
            slug: self._client.list_fields(self._app_token, self._table_slug_to_id[slug])
            for slug in target_slugs
        }

    def _search_records(
        self,
        table_id: str,
        *,
        filter_expr: dict[str, Any] | None = None,
        max_pages: int | None = None,
        max_records: int | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        if hasattr(self._client, "search_records_with_meta"):
            return self._client.search_records_with_meta(
                self._app_token,
                table_id,
                filter_expr=filter_expr,
                max_pages=max_pages,
                max_records=max_records,
            )
        items = self._client.search_records(
            self._app_token,
            table_id,
            filter_expr=filter_expr,
            max_pages=max_pages,
            max_records=max_records,
        )
        return items, 1

    def _search_date_chunk_adaptive(
        self,
        table_id: str,
        field_name: str,
        start_date: str,
        end_date: str,
        spec: TableSyncSpec,
    ) -> tuple[list[dict[str, Any]], int, int]:
        filter_expr = build_exact_date_window_filter(field_name, start_date, end_date)
        try:
            items, pages = self._search_records(
                table_id,
                filter_expr=filter_expr,
                max_pages=spec.max_pages_per_window,
                max_records=spec.max_records_per_window,
            )
            return items, pages, 0
        except WindowLimitExceededError as exc:
            pages_so_far = exc.pages_fetched
            start_d = dt.date.fromisoformat(start_date)
            end_d = dt.date.fromisoformat(end_date)
            if start_d < end_d:
                mid_d = start_d + dt.timedelta(days=(end_d - start_d).days // 2)
                left_items, left_pages, left_bisects = self._search_date_chunk_adaptive(
                    table_id,
                    field_name,
                    start_date,
                    mid_d.isoformat(),
                    spec,
                )
                right_items, right_pages, right_bisects = self._search_date_chunk_adaptive(
                    table_id,
                    field_name,
                    (mid_d + dt.timedelta(days=1)).isoformat(),
                    end_date,
                    spec,
                )
                return (
                    left_items + right_items,
                    pages_so_far + left_pages + right_pages,
                    1 + left_bisects + right_bisects,
                )

            leaf_filter = build_single_exact_date_filter(field_name, start_date)
            try:
                leaf_items, leaf_pages = self._search_records(
                    table_id,
                    filter_expr=leaf_filter,
                    max_pages=spec.max_pages_per_window,
                    max_records=spec.max_records_per_window,
                )
            except WindowLimitExceededError as leaf_exc:
                raise WindowLimitExceededError(
                    f"Single-day window {start_date} for table {table_id} exceeded limits: {leaf_exc}",
                    pages_fetched=pages_so_far + leaf_exc.pages_fetched,
                ) from leaf_exc
            return leaf_items, pages_so_far + leaf_pages, 0

    def _extract_single_table(
        self,
        slug: str,
        table_id: str,
        live_fields: list[dict[str, Any]],
        spec: TableSyncSpec | None,
        window: DateWindow | None,
    ) -> tuple[list[dict[str, Any]], TableExtractStats]:
        source_key_field, aliases = _resolve_source_key_params(self._registry, table_id, live_fields)
        effective_strategy: TableSyncStrategy = spec.strategy if spec is not None else "FULL"
        cursor: _ResolvedCursor | None = None
        if spec is not None and (
            spec.cursor_canonical_column is not None or spec.cursor_field_name is not None
        ):
            cursor = _resolve_cursor_field(self._registry, table_id, live_fields, spec)

        if spec is None or spec.strategy == "FULL" or window is None:
            raw_records, pages_fetched = self._search_records(table_id)
            deduped = deduplicate_records(
                table_id,
                raw_records,
                source_key_field=source_key_field,
                source_key_aliases=aliases,
            )
            empty_count, max_cursor = _compute_cursor_stats(
                deduped,
                cursor=cursor,
                strategy=effective_strategy,
            )
            return deduped, TableExtractStats(
                table_slug=slug,
                strategy=effective_strategy,
                window=window,
                pages_fetched=pages_fetched,
                records_fetched=len(raw_records),
                bisected_windows=0,
                empty_cursor_records=empty_count,
                max_observed_cursor=max_cursor,
                used_fallback_full=False,
            )

        assert cursor is not None
        if cursor.live_field_name is None:
            if cursor.etl_contract == "CRITICAL":
                # Return empty records so Gate 2 inspects live_fields and fails closed cleanly.
                return [], TableExtractStats(
                    table_slug=slug,
                    strategy=effective_strategy,
                    window=window,
                    pages_fetched=0,
                    records_fetched=0,
                    bisected_windows=0,
                    empty_cursor_records=0,
                    max_observed_cursor=None,
                    used_fallback_full=False,
                )
            raw_records, pages_fetched = self._search_records(table_id)
            deduped = deduplicate_records(
                table_id,
                raw_records,
                source_key_field=source_key_field,
                source_key_aliases=aliases,
            )
            return deduped, TableExtractStats(
                table_slug=slug,
                strategy=effective_strategy,
                window=window,
                pages_fetched=pages_fetched,
                records_fetched=len(raw_records),
                bisected_windows=0,
                empty_cursor_records=0,
                max_observed_cursor=None,
                used_fallback_full=True,
            )

        pages_fetched = 0
        bisected_windows = 0
        used_fallback_full = False
        combined_raw: list[dict[str, Any]] = []
        raw_fetched_count = 0

        if spec.strategy == "INCREMENTAL_DATE_WINDOW":
            if cursor.live_field_type == 5:
                for chunk in window.split_chunks(spec.max_window_days):
                    chunk_items, chunk_pages, chunk_bisects = self._search_date_chunk_adaptive(
                        table_id,
                        cursor.live_field_name,
                        chunk.start_date,
                        chunk.end_date,
                        spec,
                    )
                    pages_fetched += chunk_pages
                    bisected_windows += chunk_bisects
                    raw_fetched_count += len(chunk_items)
                    combined_raw.extend(
                        _filter_records_for_date_window(
                            chunk_items,
                            cursor=cursor,
                            window=window,
                            include_empty_cursor=False,
                        )
                    )
                if spec.include_empty_cursor:
                    empty_items, empty_pages = self._search_records(
                        table_id,
                        filter_expr=build_empty_field_filter(cursor.live_field_name),
                        max_pages=spec.max_pages_per_window,
                        max_records=spec.max_records_per_window,
                    )
                    pages_fetched += empty_pages
                    raw_fetched_count += len(empty_items)
                    combined_raw.extend(empty_items)
            elif spec.allow_unfiltered_fallback:
                used_fallback_full = True
                full_items, full_pages = self._search_records(
                    table_id,
                    max_pages=spec.max_pages_per_window,
                    max_records=spec.max_records_per_window,
                )
                pages_fetched += full_pages
                raw_fetched_count = len(full_items)
                combined_raw = _filter_records_for_date_window(
                    full_items,
                    cursor=cursor,
                    window=window,
                    include_empty_cursor=spec.include_empty_cursor,
                )
            else:
                raise SchemaContractError(
                    f"INCREMENTAL_DATE_WINDOW requires DateTime (type=5) cursor field for "
                    f"{slug}.{cursor.live_field_name}, got type={cursor.live_field_type!r}"
                )
        elif spec.strategy == "MONTHLY_FULL_REFRESH":
            months = window.months
            month_items: list[dict[str, Any]] = []
            try:
                batch_items, batch_pages = self._search_records(
                    table_id,
                    filter_expr=build_month_filter(cursor.live_field_name, months),
                    max_pages=spec.max_pages_per_window,
                    max_records=spec.max_records_per_window,
                )
                pages_fetched += batch_pages
                raw_fetched_count += len(batch_items)
                month_items.extend(batch_items)
            except WindowLimitExceededError as exc:
                pages_fetched += exc.pages_fetched
                if len(months) <= 1:
                    raise
                bisected_windows += 1
                for single_month in months:
                    single_items, single_pages = self._search_records(
                        table_id,
                        filter_expr=build_month_filter(cursor.live_field_name, [single_month]),
                        max_pages=spec.max_pages_per_window,
                        max_records=spec.max_records_per_window,
                    )
                    pages_fetched += single_pages
                    raw_fetched_count += len(single_items)
                    month_items.extend(single_items)

            combined_raw.extend(
                _filter_records_for_months(
                    month_items,
                    cursor=cursor,
                    months=months,
                    include_empty_cursor=False,
                )
            )
            if spec.include_empty_cursor:
                empty_items, empty_pages = self._search_records(
                    table_id,
                    filter_expr=build_empty_field_filter(cursor.live_field_name),
                    max_pages=spec.max_pages_per_window,
                    max_records=spec.max_records_per_window,
                )
                pages_fetched += empty_pages
                raw_fetched_count += len(empty_items)
                combined_raw.extend(empty_items)

        deduped = deduplicate_records(
            table_id,
            combined_raw,
            source_key_field=source_key_field,
            source_key_aliases=aliases,
        )
        empty_count, max_cursor = _compute_cursor_stats(
            deduped,
            cursor=cursor,
            strategy=effective_strategy,
        )
        return deduped, TableExtractStats(
            table_slug=slug,
            strategy=effective_strategy,
            window=window,
            pages_fetched=pages_fetched,
            records_fetched=raw_fetched_count,
            bisected_windows=bisected_windows,
            empty_cursor_records=empty_count,
            max_observed_cursor=max_cursor,
            used_fallback_full=used_fallback_full,
        )

    def extract_tables_incremental(
        self,
        table_slugs: Sequence[str] | None = None,
        *,
        sync_specs: Mapping[str, TableSyncSpec] | None = None,
        windows: Mapping[str, DateWindow | None] | None = None,
    ) -> IncrementalExtractResult:
        target_slugs = _resolve_requested_slugs(self._table_slug_to_id, table_slugs)
        fetched_at = self._now_fn().isoformat()
        snapshots: dict[str, TableSnapshot] = {}
        stats_by_table: dict[str, TableExtractStats] = {}

        for slug in target_slugs:
            table_id = self._table_slug_to_id[slug]
            spec, window = _resolve_spec_and_window(slug, sync_specs, windows)
            live_fields = self._client.list_fields(self._app_token, table_id)
            deduped, stats = self._extract_single_table(slug, table_id, live_fields, spec, window)
            snapshots[slug] = TableSnapshot(
                table_slug=slug,
                table_id=table_id,
                fields=live_fields,
                records=deduped,
                is_synthetic=self.is_synthetic,
                source_kind=self.source_kind,
                fetched_at=fetched_at,
                extract_stats=stats,
            )
            stats_by_table[slug] = stats

        return IncrementalExtractResult(snapshots=snapshots, stats_by_table=stats_by_table)

    def extract_tables(
        self,
        table_slugs: Sequence[str] | None = None,
        *,
        sync_specs: Mapping[str, TableSyncSpec] | None = None,
        windows: Mapping[str, DateWindow | None] | None = None,
    ) -> dict[str, TableSnapshot]:
        return self.extract_tables_incremental(
            table_slugs,
            sync_specs=sync_specs,
            windows=windows,
        ).snapshots


class LocalJsonSourceAdapter:
    """Switchable local JSON source adapter matching UpstreamTableSource."""

    def __init__(
        self,
        source_dir: Path,
        registry: FieldBindingRegistry,
        table_slug_to_id: Mapping[str, str],
        *,
        schema_path: Path | None = None,
        live_fields_override: Mapping[str, list[dict[str, Any]]] | None = None,
        is_synthetic: bool = True,
        source_kind: str = "local-synthetic",
        now_fn: Callable[[], dt.datetime] | None = None,
    ) -> None:
        resolved_dir = Path(source_dir)
        if not resolved_dir.exists() or not resolved_dir.is_dir():
            raise BitableConfigurationError(f"Local source directory does not exist: {resolved_dir}")

        self._source_dir = resolved_dir
        self._registry = registry
        self._table_slug_to_id = _validate_slug_mapping(registry, table_slug_to_id)
        self._live_fields_override = dict(live_fields_override) if live_fields_override is not None else None
        self.is_synthetic = bool(is_synthetic)
        self.source_kind = source_kind
        self._now_fn = now_fn or _default_now
        self._schema_path_provided = schema_path is not None
        self._schema_fields_by_slug = self._load_schema_fields(schema_path) if schema_path is not None else {}

    @staticmethod
    def _load_schema_fields(schema_path: Path) -> dict[str, dict[str, dict[str, Any]]]:
        path = Path(schema_path)
        if not path.exists() or not path.is_file():
            raise SchemaContractError(f"Schema file does not exist: {path}")
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise SchemaContractError(f"Invalid schema JSON in {path}: {type(exc).__name__}") from exc
        if not isinstance(payload, dict):
            raise SchemaContractError(f"Schema root must be a JSON object: {path}")

        by_slug: dict[str, dict[str, dict[str, Any]]] = {}
        for base in payload.get("bases") or []:
            if not isinstance(base, dict):
                continue
            for tbl in base.get("tables") or []:
                if not isinstance(tbl, dict):
                    continue
                t_slug = str(tbl.get("table_slug") or "").strip()
                if not t_slug:
                    continue
                field_map: dict[str, dict[str, Any]] = {}
                for f in tbl.get("fields") or []:
                    if isinstance(f, dict) and f.get("field_name"):
                        field_map[str(f["field_name"])] = f
                by_slug[t_slug] = field_map
        return by_slug

    def _read_table_payload(self, slug: str) -> dict[str, Any]:
        file_path = self._source_dir / f"{slug}.json"
        if not file_path.exists() or not file_path.is_file():
            raise UpstreamPayloadError(f"Missing local source table file: {file_path}")
        try:
            payload = json.loads(file_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise UpstreamPayloadError(f"Malformed local JSON in {file_path}: {type(exc).__name__}") from exc
        if not isinstance(payload, dict):
            raise UpstreamPayloadError(f"Local source JSON root must be an object: {file_path}")
        return payload

    def _synthesize_fields(self, slug: str, table_id: str, payload: Mapping[str, Any]) -> list[dict[str, Any]]:
        if self._live_fields_override is not None:
            if table_id in self._live_fields_override:
                return [dict(item) for item in self._live_fields_override[table_id]]
            if slug in self._live_fields_override:
                return [dict(item) for item in self._live_fields_override[slug]]

        explicit_fields = payload.get("fields")
        if explicit_fields is not None:
            if not isinstance(explicit_fields, list):
                raise UpstreamPayloadError(f"Malformed 'fields' list in local table {slug}")
            return [dict(item) if isinstance(item, dict) else item for item in explicit_fields]

        schema_fields = self._schema_fields_by_slug.get(slug, {})
        raw_records = payload.get("records")
        has_records = isinstance(raw_records, list) and len(raw_records) > 0
        observed_keys: set[str] = set()
        if isinstance(raw_records, list):
            for rec in raw_records:
                if not isinstance(rec, Mapping):
                    continue
                rec_fields = rec.get("fields")
                source_map = rec_fields if isinstance(rec_fields, Mapping) else rec
                for key in source_map.keys():
                    if isinstance(key, str):
                        observed_keys.add(key)

        # Link (18), Lookup (19), and Formula (20) columns may be unmaterialized in static JSON fixtures.
        computed_or_relation_types = (18, 19, 20)
        enforce_schema_membership = self._schema_path_provided and bool(schema_fields)
        synthesized: list[dict[str, Any]] = []
        for binding in self._registry.get_table_bindings(table_id):
            in_schema = binding.field_name in schema_fields
            if enforce_schema_membership and not in_schema:
                continue

            in_records = (binding.field_name in observed_keys) or (binding.field_id in observed_keys)
            if binding.field_type in computed_or_relation_types:
                if not in_records and not in_schema:
                    continue
            elif has_records and not in_records:
                continue

            raw_type = schema_fields[binding.field_name].get("type") if in_schema else binding.field_type
            item: dict[str, Any] = {
                "field_id": binding.field_id,
                "field_name": binding.field_name,
            }
            if raw_type is not None:
                item["type"] = raw_type
                item["field_type"] = raw_type
            synthesized.append(item)
        return synthesized

    def fetch_table_fields(
        self,
        table_slugs: Sequence[str] | None = None,
    ) -> dict[str, list[dict[str, Any]]]:
        target_slugs = _resolve_requested_slugs(self._table_slug_to_id, table_slugs)
        fields_by_slug: dict[str, list[dict[str, Any]]] = {}
        for slug in target_slugs:
            payload = self._read_table_payload(slug)
            fields_by_slug[slug] = self._synthesize_fields(slug, self._table_slug_to_id[slug], payload)
        return fields_by_slug

    def _extract_single_table(
        self,
        slug: str,
        table_id: str,
        fields: list[dict[str, Any]],
        raw_records: list[dict[str, Any]],
        spec: TableSyncSpec | None,
        window: DateWindow | None,
    ) -> tuple[list[dict[str, Any]], TableExtractStats]:
        source_key_field, aliases = _resolve_source_key_params(self._registry, table_id, fields)
        effective_strategy: TableSyncStrategy = spec.strategy if spec is not None else "FULL"
        cursor: _ResolvedCursor | None = None
        if spec is not None and (
            spec.cursor_canonical_column is not None or spec.cursor_field_name is not None
        ):
            cursor = _resolve_cursor_field(self._registry, table_id, fields, spec)

        if spec is None or spec.strategy == "FULL" or window is None:
            deduped = deduplicate_records(
                table_id,
                list(raw_records),
                source_key_field=source_key_field,
                source_key_aliases=aliases,
            )
            empty_count, max_cursor = _compute_cursor_stats(
                deduped,
                cursor=cursor,
                strategy=effective_strategy,
            )
            return deduped, TableExtractStats(
                table_slug=slug,
                strategy=effective_strategy,
                window=window,
                pages_fetched=1,
                records_fetched=len(raw_records),
                bisected_windows=0,
                empty_cursor_records=empty_count,
                max_observed_cursor=max_cursor,
                used_fallback_full=False,
            )

        assert cursor is not None
        if cursor.live_field_name is None:
            if cursor.etl_contract == "CRITICAL":
                return [], TableExtractStats(
                    table_slug=slug,
                    strategy=effective_strategy,
                    window=window,
                    pages_fetched=0,
                    records_fetched=0,
                    bisected_windows=0,
                    empty_cursor_records=0,
                    max_observed_cursor=None,
                    used_fallback_full=False,
                )
            deduped = deduplicate_records(
                table_id,
                list(raw_records),
                source_key_field=source_key_field,
                source_key_aliases=aliases,
            )
            return deduped, TableExtractStats(
                table_slug=slug,
                strategy=effective_strategy,
                window=window,
                pages_fetched=1,
                records_fetched=len(raw_records),
                bisected_windows=0,
                empty_cursor_records=0,
                max_observed_cursor=None,
                used_fallback_full=True,
            )

        used_fallback_full = False
        if spec.strategy == "INCREMENTAL_DATE_WINDOW":
            if cursor.live_field_type != 5:
                if not spec.allow_unfiltered_fallback:
                    raise SchemaContractError(
                        f"INCREMENTAL_DATE_WINDOW requires DateTime (type=5) cursor field for "
                        f"{slug}.{cursor.live_field_name}, got type={cursor.live_field_type!r}"
                    )
                used_fallback_full = True
            filtered = _filter_records_for_date_window(
                raw_records,
                cursor=cursor,
                window=window,
                include_empty_cursor=spec.include_empty_cursor,
            )
        else:
            filtered = _filter_records_for_months(
                raw_records,
                cursor=cursor,
                months=window.months,
                include_empty_cursor=spec.include_empty_cursor,
            )

        deduped = deduplicate_records(
            table_id,
            filtered,
            source_key_field=source_key_field,
            source_key_aliases=aliases,
        )
        empty_count, max_cursor = _compute_cursor_stats(
            deduped,
            cursor=cursor,
            strategy=effective_strategy,
        )
        return deduped, TableExtractStats(
            table_slug=slug,
            strategy=effective_strategy,
            window=window,
            pages_fetched=1,
            records_fetched=len(raw_records) if used_fallback_full else len(filtered),
            bisected_windows=0,
            empty_cursor_records=empty_count,
            max_observed_cursor=max_cursor,
            used_fallback_full=used_fallback_full,
        )

    def extract_tables_incremental(
        self,
        table_slugs: Sequence[str] | None = None,
        *,
        sync_specs: Mapping[str, TableSyncSpec] | None = None,
        windows: Mapping[str, DateWindow | None] | None = None,
    ) -> IncrementalExtractResult:
        target_slugs = _resolve_requested_slugs(self._table_slug_to_id, table_slugs)
        fetched_at = self._now_fn().isoformat()
        snapshots: dict[str, TableSnapshot] = {}
        stats_by_table: dict[str, TableExtractStats] = {}

        for slug in target_slugs:
            table_id = self._table_slug_to_id[slug]
            spec, window = _resolve_spec_and_window(slug, sync_specs, windows)
            payload = self._read_table_payload(slug)
            raw_records = payload.get("records")
            if not isinstance(raw_records, list):
                raise UpstreamPayloadError(f"Local source table {slug} must contain a 'records' list")
            fields = self._synthesize_fields(slug, table_id, payload)
            deduped, stats = self._extract_single_table(slug, table_id, fields, raw_records, spec, window)
            snapshots[slug] = TableSnapshot(
                table_slug=slug,
                table_id=table_id,
                fields=fields,
                records=deduped,
                is_synthetic=self.is_synthetic,
                source_kind=self.source_kind,
                fetched_at=fetched_at,
                extract_stats=stats,
            )
            stats_by_table[slug] = stats

        return IncrementalExtractResult(snapshots=snapshots, stats_by_table=stats_by_table)

    def extract_tables(
        self,
        table_slugs: Sequence[str] | None = None,
        *,
        sync_specs: Mapping[str, TableSyncSpec] | None = None,
        windows: Mapping[str, DateWindow | None] | None = None,
    ) -> dict[str, TableSnapshot]:
        return self.extract_tables_incremental(
            table_slugs,
            sync_specs=sync_specs,
            windows=windows,
        ).snapshots


SyntheticBitableSourceAdapter = LocalJsonSourceAdapter
