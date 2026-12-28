from __future__ import annotations

import datetime as dt
import hashlib
import json
import re
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Collection, Literal, Mapping, Sequence

from .control_plane import validate_lake_identifier
from .object_storage import ObjectStorageAdapter, ObjectStorageError, normalize_storage_key
from .parquet import (
    DEFAULT_PARQUET_COMPRESSION,
    ParquetColumnSpec,
    ParquetError,
    decode_parquet_table,
    encode_parquet_table,
    infer_parquet_schema,
    merge_parquet_schema_with_rows,
    verify_parquet_bytes,
)

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
NULL_PARTITION_MONTH = "__null__"
_MONTH_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
_DATE_PREFIX_RE = re.compile(
    r"^(\d{4})[-/](0[1-9]|1[0-2])[-/](0[1-9]|[12]\d|3[01])(?=$|[^0-9])"
)
DEFAULT_MONTH_FIELDS: tuple[str, ...] = ("biz_month", "biz_date", "event_date")
_VALID_COMPRESSIONS = ("uncompressed", "gzip")


def strip_artifact_extension(rel_name: str) -> str:
    """Normalize an artifact path and strip trailing `.json` or `.parquet`."""
    clean_rel = normalize_storage_key(rel_name.lstrip("/"))
    for ext in (".json", ".parquet"):
        if clean_rel.endswith(ext):
            return clean_rel[: -len(ext)]
    return clean_rel


def resolve_artifact_schema(
    rel_name: str,
    stem: str,
    artifact_schemas: Mapping[str, Sequence[ParquetColumnSpec]] | None,
) -> tuple[ParquetColumnSpec, ...] | None:
    """Resolve an explicit Parquet schema for an artifact by raw name, normalized path, or stem."""
    if not artifact_schemas:
        return None
    normalized_rel = normalize_storage_key(rel_name.lstrip("/"))
    matched: Sequence[ParquetColumnSpec] | None = None
    if rel_name in artifact_schemas:
        matched = artifact_schemas[rel_name]
    elif normalized_rel in artifact_schemas:
        matched = artifact_schemas[normalized_rel]
    elif stem in artifact_schemas:
        matched = artifact_schemas[stem]
    else:
        normalized_map = {strip_artifact_extension(k): v for k, v in artifact_schemas.items()}
        if stem in normalized_map:
            matched = normalized_map[stem]
    if matched is None:
        raise ParquetError(
            f"Missing explicit Parquet schema for artifact {stem!r} when artifact_schemas is provided"
        )
    resolved = tuple(matched)
    if len(resolved) == 0:
        raise ParquetError(f"Explicit Parquet schema for artifact {stem!r} cannot be empty")
    return resolved


def _json_default(obj: Any) -> Any:
    if isinstance(obj, Decimal):
        if not obj.is_finite():
            raise ValueError(f"Non-finite Decimal cannot be serialized to JSON: {obj!r}")
        return float(obj)
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


def normalize_partition_month(raw: Any) -> str:
    """Normalize a month or date string to `YYYY-MM` (Asia/Shanghai UTC+8 for tz-aware ISO strings), or `NULL_PARTITION_MONTH`."""
    if not isinstance(raw, str):
        return NULL_PARTITION_MONTH
    text = raw.strip()
    if not text:
        return NULL_PARTITION_MONTH
    if _MONTH_RE.fullmatch(text):
        return text
    if "T" in text or " " in text or text.endswith(("Z", "z")):
        try:
            iso_candidate = f"{text[:-1]}+00:00" if text.endswith(("Z", "z")) else text
            parsed_dt = dt.datetime.fromisoformat(iso_candidate)
            if parsed_dt.tzinfo is not None:
                parsed_dt = parsed_dt.astimezone(TZ_UTC8)
            return parsed_dt.date().isoformat()[:7]
        except ValueError:
            pass
    if _MONTH_RE.match(text):
        return text[:7]
    date_match = _DATE_PREFIX_RE.match(text)
    if date_match:
        return f"{date_match.group(1)}-{date_match.group(2)}"
    return NULL_PARTITION_MONTH


def infer_row_partition_month(
    row: Mapping[str, Any],
    *,
    month_fields: Sequence[str] = DEFAULT_MONTH_FIELDS,
) -> str:
    """Return the first valid `YYYY-MM` partition month across `month_fields`, else `__null__`."""
    for field in month_fields:
        if field not in row:
            continue
        month = normalize_partition_month(row.get(field))
        if month != NULL_PARTITION_MONTH:
            return month
    return NULL_PARTITION_MONTH


def artifact_supports_monthly_partitioning(
    rows: Sequence[Mapping[str, Any]],
    *,
    month_fields: Sequence[str] = DEFAULT_MONTH_FIELDS,
) -> bool:
    """Return True if at least one row yields a valid `YYYY-MM` month from `month_fields`."""
    return any(
        infer_row_partition_month(row, month_fields=month_fields) != NULL_PARTITION_MONTH
        for row in rows
    )


def group_rows_by_month(
    rows: Sequence[Mapping[str, Any]],
    *,
    month_fields: Sequence[str] = DEFAULT_MONTH_FIELDS,
) -> dict[str, list[dict[str, Any]]]:
    """Deterministically group rows by month (`YYYY-MM` ascending, `__null__` last)."""
    buckets: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        month = infer_row_partition_month(row, month_fields=month_fields)
        buckets.setdefault(month, []).append(dict(row))
    sorted_months = sorted(buckets.keys(), key=lambda m: (m == NULL_PARTITION_MONTH, m))
    return {month: buckets[month] for month in sorted_months}


def compute_rows_content_hash(rows: Sequence[Mapping[str, Any]]) -> str:
    """Compute a deterministic SHA-256 hash over canonical JSON row payloads."""
    normalized_rows = [dict(row) if not isinstance(row, dict) else row for row in rows]
    canonical = json.dumps(
        normalized_rows,
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
        default=_json_default,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _normalize_month_filter(months: Collection[str] | None) -> set[str] | None:
    if months is None:
        return None
    normalized: set[str] = set()
    for raw in months:
        text = str(raw).strip()
        if text == NULL_PARTITION_MONTH:
            normalized.add(NULL_PARTITION_MONTH)
        else:
            parsed = normalize_partition_month(text)
            normalized.add(parsed if parsed != NULL_PARTITION_MONTH else text)
    return normalized


def _index_previous_partitions(
    previous_manifest: Mapping[str, Any] | None,
    *,
    domain_id: str | None,
    previous_version: str | None,
) -> dict[tuple[str, str], Mapping[str, Any]]:
    if not previous_manifest or not domain_id or not previous_version:
        return {}
    prev_domain = previous_manifest.get("domainId")
    prev_ver = previous_manifest.get("dataVersion")
    if (prev_domain is not None and prev_domain != domain_id) or (
        prev_ver is not None and prev_ver != previous_version
    ):
        return {}
    partitions = previous_manifest.get("partitions")
    if not isinstance(partitions, Mapping):
        return {}
    schema_version = partitions.get("schemaVersion")
    if type(schema_version) is not int or schema_version != 1:
        return {}
    items = partitions.get("items")
    if not isinstance(items, Sequence) or isinstance(items, (str, bytes)):
        return {}
    index: dict[tuple[str, str], Mapping[str, Any]] = {}
    for item in items:
        if not isinstance(item, Mapping):
            continue
        artifact = item.get("artifact")
        month = item.get("month")
        if isinstance(artifact, str) and isinstance(month, str):
            index[(strip_artifact_extension(artifact), month)] = item
    return index


def _try_carry_forward_partition(
    *,
    stem: str,
    month: str,
    month_rows: Sequence[Mapping[str, Any]],
    content_hash: str,
    compression: Literal["uncompressed", "gzip"],
    previous_version: str,
    previous_storage: ObjectStorageAdapter,
    domain_id: str,
    prev_index: Mapping[tuple[str, str], Mapping[str, Any]],
    expected_schema: tuple[ParquetColumnSpec, ...] | None = None,
) -> tuple[bytes, str] | None:
    prev_item = prev_index.get((stem, month))
    if prev_item is None:
        return None
    if prev_item.get("contentHash") != content_hash:
        return None
    try:
        prev_rows = int(prev_item.get("rowCount", -1))
        if prev_rows != len(month_rows):
            return None
        prev_rel_path = normalize_storage_key(str(prev_item["path"]))
        prev_expected_size = int(prev_item["byteSize"])
        prev_expected_sha = str(prev_item["sha256"])
        validate_lake_identifier(domain_id, "domain_id")
        validate_lake_identifier(previous_version, "previous_version")
        prev_key = f"{domain_id}/lake/v={previous_version}/{prev_rel_path}"
        prev_bytes = previous_storage.get_object(prev_key)
        if len(prev_bytes) != prev_expected_size:
            return None
        actual_sha = hashlib.sha256(prev_bytes).hexdigest()
        if actual_sha != prev_expected_sha:
            return None
        meta = verify_parquet_bytes(
            prev_bytes,
            expected_rows=len(month_rows),
            require_non_empty_schema=True,
        )
        if meta.codec != compression:
            return None
        if expected_schema is not None and meta.columns != expected_schema:
            return None
        return prev_bytes, actual_sha
    except (ObjectStorageError, ParquetError, ValueError, TypeError, KeyError):
        return None


def _resolve_previous_artifact_schema(
    *,
    stem: str,
    prev_index: Mapping[tuple[str, str], Mapping[str, Any]],
    previous_version: str | None,
    previous_storage: ObjectStorageAdapter | None,
    domain_id: str | None,
) -> tuple[ParquetColumnSpec, ...] | None:
    if not previous_version or previous_storage is None or not domain_id:
        return None
    for (item_stem, _), item in prev_index.items():
        if item_stem != stem:
            continue
        try:
            prev_rel_path = normalize_storage_key(str(item["path"]))
            prev_key = f"{domain_id}/lake/v={previous_version}/{prev_rel_path}"
            prev_bytes = previous_storage.get_object(prev_key)
            meta = verify_parquet_bytes(prev_bytes, require_non_empty_schema=True)
            return meta.columns
        except (ObjectStorageError, ParquetError, ValueError, KeyError):
            continue
    return None


@dataclass(frozen=True)
class MonthlyPartitionEntry:
    artifact: str
    month: str
    path: str
    row_count: int
    byte_size: int
    sha256: str
    content_hash: str
    carried_forward_from_version: str | None = None

    def to_manifest_dict(self) -> dict[str, Any]:
        return {
            "artifact": self.artifact,
            "month": self.month,
            "path": self.path,
            "rowCount": self.row_count,
            "byteSize": self.byte_size,
            "sha256": self.sha256,
            "contentHash": self.content_hash,
            "carriedForwardFromVersion": self.carried_forward_from_version,
        }


@dataclass(frozen=True)
class PartitionedBuildResult:
    manifest_section: dict[str, Any]
    encoded_objects: list[tuple[str, bytes, str, str, int]]
    carried_forward_count: int
    rebuilt_count: int


def build_monthly_partition_payloads(
    artifacts: Mapping[str, Sequence[Mapping[str, Any]]],
    *,
    artifact_schemas: Mapping[str, Sequence[ParquetColumnSpec]] | None = None,
    compression: Literal["uncompressed", "gzip"] = DEFAULT_PARQUET_COMPRESSION,
    month_fields: Sequence[str] = DEFAULT_MONTH_FIELDS,
    dirty_months: Collection[str] | None = None,
    previous_version: str | None = None,
    previous_manifest: Mapping[str, Any] | None = None,
    previous_storage: ObjectStorageAdapter | None = None,
    domain_id: str | None = None,
) -> PartitionedBuildResult:
    """Build monthly-partitioned Parquet objects and manifest section, with carry-forward."""
    if compression not in _VALID_COMPRESSIONS:
        raise ValueError(f"Unsupported Parquet compression: {compression!r}")

    dirty_set = _normalize_month_filter(dirty_months)
    prev_index = _index_previous_partitions(
        previous_manifest,
        domain_id=domain_id,
        previous_version=previous_version,
    )

    entries: list[MonthlyPartitionEntry] = []
    encoded_objects: list[tuple[str, bytes, str, str, int]] = []
    carried_forward_count = 0
    rebuilt_count = 0

    for rel_name, rows in artifacts.items():
        if not artifact_supports_monthly_partitioning(rows, month_fields=month_fields):
            continue
        stem = strip_artifact_extension(rel_name)
        explicit_schema = resolve_artifact_schema(rel_name, stem, artifact_schemas)
        prev_ref_schema = _resolve_previous_artifact_schema(
            stem=stem,
            prev_index=prev_index,
            previous_version=previous_version,
            previous_storage=previous_storage,
            domain_id=domain_id,
        )
        # Compute a single unified schema across ALL months of the artifact (preserving declared
        # and prior-version column types) so all-null monthly partitions never drift to VARCHAR.
        if explicit_schema is not None:
            unified_schema = merge_parquet_schema_with_rows(
                explicit_schema,
                rows,
                reference_schema=prev_ref_schema,
            )
        else:
            unified_schema = infer_parquet_schema(rows, reference_schema=prev_ref_schema)
        by_month = group_rows_by_month(rows, month_fields=month_fields)

        for month, month_rows in by_month.items():
            rel_path = normalize_storage_key(f"partitions/{stem}/month={month}.parquet")
            content_hash = compute_rows_content_hash(month_rows)

            carried_from: str | None = None
            raw_bytes: bytes | None = None
            sha256: str | None = None

            can_carry_forward = (
                dirty_set is not None
                and month not in dirty_set
                and bool(previous_version)
                and previous_manifest is not None
                and previous_storage is not None
                and bool(domain_id)
            )
            if can_carry_forward:
                assert previous_version is not None
                assert previous_storage is not None
                assert domain_id is not None
                reused = _try_carry_forward_partition(
                    stem=stem,
                    month=month,
                    month_rows=month_rows,
                    content_hash=content_hash,
                    compression=compression,
                    previous_version=previous_version,
                    previous_storage=previous_storage,
                    domain_id=domain_id,
                    prev_index=prev_index,
                    expected_schema=unified_schema,
                )
                if reused is not None:
                    raw_bytes, sha256 = reused
                    carried_from = previous_version
                    carried_forward_count += 1

            if raw_bytes is None or sha256 is None:
                raw_bytes = encode_parquet_table(
                    month_rows,
                    schema=unified_schema,
                    compression=compression,
                    allow_empty_schema=False,
                )
                sha256 = hashlib.sha256(raw_bytes).hexdigest()
                carried_from = None
                rebuilt_count += 1

            row_count = len(month_rows)
            entries.append(
                MonthlyPartitionEntry(
                    artifact=stem,
                    month=month,
                    path=rel_path,
                    row_count=row_count,
                    byte_size=len(raw_bytes),
                    sha256=sha256,
                    content_hash=content_hash,
                    carried_forward_from_version=carried_from,
                )
            )
            encoded_objects.append(
                (rel_path, raw_bytes, "application/vnd.apache.parquet", sha256, row_count)
            )

    manifest_section = {
        "schemaVersion": 1,
        "partitionBy": "month",
        "items": [entry.to_manifest_dict() for entry in entries],
    }
    return PartitionedBuildResult(
        manifest_section=manifest_section,
        encoded_objects=encoded_objects,
        carried_forward_count=carried_forward_count,
        rebuilt_count=rebuilt_count,
    )


def read_monthly_partitions(
    storage: ObjectStorageAdapter,
    domain_id: str,
    data_version: str,
    artifact_stem: str,
    *,
    months: Sequence[str] | None = None,
) -> list[dict[str, Any]]:
    """Read and verify monthly Parquet partitions for an artifact in deterministic month order."""
    validate_lake_identifier(domain_id, "domain_id")
    validate_lake_identifier(data_version, "data_version")
    target_stem = strip_artifact_extension(artifact_stem)
    month_filter = _normalize_month_filter(months)

    vprefix = f"{domain_id}/lake/v={data_version}"
    manifest_key = f"{vprefix}/release-manifest.json"
    manifest_raw = storage.get_object(manifest_key)
    manifest = json.loads(manifest_raw.decode("utf-8"))
    if manifest.get("domainId") != domain_id or manifest.get("dataVersion") != data_version:
        raise ObjectStorageError(
            f"Manifest identity mismatch in {manifest_key}: "
            f"expected ({domain_id}, {data_version}), "
            f"got ({manifest.get('domainId')!r}, {manifest.get('dataVersion')!r})"
        )

    partitions = manifest.get("partitions")
    if partitions is None:
        return []
    if not isinstance(partitions, Mapping):
        raise ObjectStorageError(f"Invalid partitions section in {manifest_key}")
    schema_version = partitions.get("schemaVersion")
    if type(schema_version) is not int or schema_version != 1:
        raise ObjectStorageError(
            f"Unsupported partitions.schemaVersion={schema_version!r} in {manifest_key}"
        )
    items = partitions.get("items")
    if not isinstance(items, list):
        raise ObjectStorageError(f"Invalid partitions.items in {manifest_key}")

    matching: list[Mapping[str, Any]] = []
    for item in items:
        if not isinstance(item, Mapping):
            raise ObjectStorageError(f"Invalid partition item in {manifest_key}")
        item_stem = strip_artifact_extension(str(item.get("artifact") or ""))
        item_month = str(item.get("month") or "")
        if item_stem != target_stem:
            continue
        if month_filter is not None and item_month not in month_filter:
            continue
        matching.append(item)

    matching.sort(key=lambda it: (str(it["month"]) == NULL_PARTITION_MONTH, str(it["month"])))

    rows: list[dict[str, Any]] = []
    for item in matching:
        rel_path = normalize_storage_key(str(item["path"]))
        obj_key = f"{vprefix}/{rel_path}"
        expected_size = int(item["byteSize"])
        expected_sha = str(item["sha256"])
        expected_rows = int(item["rowCount"])

        raw = storage.get_object(obj_key)
        if len(raw) != expected_size:
            raise ObjectStorageError(
                f"Partition byte size mismatch for {obj_key}: expected {expected_size}, got {len(raw)}"
            )
        actual_sha = hashlib.sha256(raw).hexdigest()
        if actual_sha != expected_sha:
            raise ObjectStorageError(
                f"Partition SHA-256 mismatch for {obj_key}: expected {expected_sha}, got {actual_sha}"
            )
        verify_parquet_bytes(
            raw,
            expected_rows=expected_rows,
            require_non_empty_schema=True,
        )
        rows.extend(decode_parquet_table(raw))
    return rows
