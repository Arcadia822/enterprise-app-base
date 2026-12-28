from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import tempfile
from dataclasses import dataclass
from decimal import Decimal
from pathlib import Path
from typing import Any, Collection, Literal, Mapping, Sequence

from .control_plane import (
    ControlPlanePointerStore,
    ImmutableVersionExistsError,
    LakeReleaseVersionRecord,
    pointer_record_to_json_dict,
    validate_lake_identifier,
)
from .object_storage import ObjectStorageAdapter, normalize_storage_key
from .parquet import (
    DEFAULT_PARQUET_COMPRESSION,
    ParquetColumnSpec,
    ParquetError,
    encode_parquet_table,
    merge_parquet_schema_with_rows,
    verify_parquet_bytes,
)
from .partitioned_lake import (
    DEFAULT_MONTH_FIELDS,
    build_monthly_partition_payloads,
    resolve_artifact_schema,
    strip_artifact_extension,
)

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
ArtifactFormat = Literal["parquet", "json"]
_FORMAT_MAP: dict[str, ArtifactFormat] = {"parquet": "parquet", "json": "json"}
_VALID_FORMATS = tuple(_FORMAT_MAP)
_VALID_COMPRESSIONS = ("uncompressed", "gzip")


@dataclass(frozen=True)
class LakeStatus:
    domain_id: str
    lake_root: str
    exists: bool
    active_version: str | None
    previous_version: str | None
    available_versions: list[str]


def _json_default(obj: Any) -> Any:
    if isinstance(obj, Decimal):
        if not obj.is_finite():
            raise ValueError(f"Non-finite Decimal cannot be serialized to JSON: {obj!r}")
        return float(obj)
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


def _strict_json_dumps(value: Any) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        indent=2,
        allow_nan=False,
        default=_json_default,
    )


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"Non-standard JSON numeric token rejected: {token!r}")


def _atomic_write_bytes(target: Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp_", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as fp:
            fp.write(data)
        os.replace(tmp_name, target)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def _atomic_write_text(target: Path, content: str) -> None:
    _atomic_write_bytes(target, content.encode("utf-8"))


def normalize_artifact_formats(formats: Sequence[str]) -> tuple[ArtifactFormat, ...]:
    if not formats:
        raise ValueError("At least one artifact format must be specified")
    out: list[ArtifactFormat] = []
    for raw in formats:
        fmt = _FORMAT_MAP.get(str(raw).strip().lower())
        if fmt is None:
            raise ValueError(f"Unsupported artifact format: {raw!r}")
        if fmt not in out:
            out.append(fmt)
    return tuple(out)


_strip_artifact_extension = strip_artifact_extension
_resolve_artifact_schema = resolve_artifact_schema


_ALLOWED_ARTIFACT_META_KEYS = (
    "sliceRole",
    "deprecatedLegacy",
    "canonicalSliceName",
    "tableKind",
    "dateRangePolicy",
)


def _resolve_artifact_metadata(
    rel_name: str,
    stem: str,
    artifact_metadata: Mapping[str, Mapping[str, Any]] | None,
) -> dict[str, Any]:
    if not artifact_metadata:
        return {}
    raw = artifact_metadata.get(rel_name) or artifact_metadata.get(stem)
    if not isinstance(raw, Mapping):
        return {}
    return {k: raw[k] for k in _ALLOWED_ARTIFACT_META_KEYS if k in raw and raw[k] is not None}


def build_version_artifact_payloads(
    domain_id: str,
    data_version: str,
    artifacts: dict[str, list[dict[str, Any]]],
    *,
    is_synthetic: bool | None = None,
    source_mode: str | None = None,
    formats: Sequence[str] = ("parquet", "json"),
    compression: Literal["uncompressed", "gzip"] = DEFAULT_PARQUET_COMPRESSION,
    dataset_taxonomy: Mapping[str, Any] | None = None,
    artifact_schemas: Mapping[str, Sequence[ParquetColumnSpec]] | None = None,
    artifact_metadata: Mapping[str, Mapping[str, Any]] | None = None,
    omit_deprecated_legacy_artifacts: bool = False,
    include_monthly_partitions: bool = False,
    partition_month_fields: Sequence[str] = DEFAULT_MONTH_FIELDS,
    dirty_months: Collection[str] | None = None,
    previous_version: str | None = None,
    previous_manifest: Mapping[str, Any] | None = None,
    previous_storage: ObjectStorageAdapter | None = None,
) -> tuple[dict[str, Any], bytes, list[tuple[str, bytes, str, str, int]]]:
    """Encode artifacts and release-manifest.json bytes without performing I/O.

    Returns `(manifest_dict, manifest_bytes, encoded_objects)` where each item in
    `encoded_objects` is `(rel_path, payload_bytes, content_type, sha256, row_count)`.
    """
    validate_lake_identifier(domain_id, "domain_id")
    validate_lake_identifier(data_version, "data_version")
    norm_formats = normalize_artifact_formats(formats)
    if compression not in _VALID_COMPRESSIONS:
        raise ValueError(f"Unsupported Parquet compression: {compression!r}")

    manifest_entries: list[dict[str, Any]] = []
    encoded_objects: list[tuple[str, bytes, str, str, int]] = []
    active_artifacts_for_partitions: dict[str, list[dict[str, Any]]] = {}
    omitted_legacy_aliases: dict[str, dict[str, Any]] = {}

    non_deprecated_stems: set[str] = set()
    non_deprecated_basenames: set[str] = set()
    for rel_name in artifacts:
        stem = _strip_artifact_extension(rel_name)
        art_meta = _resolve_artifact_metadata(rel_name, stem, artifact_metadata)
        if art_meta.get("deprecatedLegacy") is not True:
            non_deprecated_stems.add(stem)
            non_deprecated_basenames.add(stem.rsplit("/", 1)[-1])

    for rel_name, rows in artifacts.items():
        stem = _strip_artifact_extension(rel_name)
        art_meta = _resolve_artifact_metadata(rel_name, stem, artifact_metadata)
        if omit_deprecated_legacy_artifacts and art_meta.get("deprecatedLegacy") is True:
            canonical_name = art_meta.get("canonicalSliceName")
            if not isinstance(canonical_name, str) or not canonical_name.strip():
                raise ValueError(
                    f"Cannot omit deprecated legacy artifact {stem!r}: missing canonicalSliceName"
                )
            canonical_clean = _strip_artifact_extension(canonical_name.strip())
            if (
                canonical_clean not in non_deprecated_stems
                and canonical_clean not in non_deprecated_basenames
            ):
                raise ValueError(
                    f"Cannot omit deprecated legacy artifact {stem!r}: replacement canonical slice "
                    f"{canonical_clean!r} is missing from non-deprecated artifacts"
                )
            omitted_legacy_aliases[stem] = {
                "sliceRole": art_meta.get("sliceRole", "legacy_detail_alias"),
                "deprecatedLegacy": True,
                "canonicalSliceName": canonical_name.strip(),
                "rowCount": len(rows),
            }
            continue
        active_artifacts_for_partitions[rel_name] = rows
        row_count = len(rows)
        explicit_schema = _resolve_artifact_schema(rel_name, stem, artifact_schemas)

        per_fmt: dict[str, tuple[str, bytes, str, str]] = {}
        for fmt in norm_formats:
            if fmt == "parquet":
                rel_path = f"{stem}.parquet"
                if explicit_schema is not None:
                    merged_schema = merge_parquet_schema_with_rows(explicit_schema, rows)
                    raw_bytes = encode_parquet_table(
                        rows,
                        schema=merged_schema,
                        compression=compression,
                        allow_empty_schema=False,
                    )
                else:
                    raw_bytes = encode_parquet_table(rows, compression=compression)
                content_type = "application/vnd.apache.parquet"
            else:
                rel_path = f"{stem}.json"
                raw_bytes = (_strict_json_dumps(rows) + "\n").encode("utf-8")
                content_type = "application/json; charset=utf-8"
            digest = hashlib.sha256(raw_bytes).hexdigest()
            per_fmt[fmt] = (rel_path, raw_bytes, content_type, digest)
            encoded_objects.append((rel_path, raw_bytes, content_type, digest, row_count))

        primary_fmt = norm_formats[0]
        p_path, p_bytes, _, p_digest = per_fmt[primary_fmt]
        entry: dict[str, Any] = {
            "name": Path(stem).name,
            "path": p_path,
            "rowCount": row_count,
            "byteSize": len(p_bytes),
            "sha256": p_digest,
            "format": primary_fmt,
        }
        if primary_fmt == "parquet":
            entry["compression"] = compression
        for meta_key, meta_val in art_meta.items():
            entry[meta_key] = meta_val
        if len(norm_formats) > 1:
            alternates: dict[str, dict[str, Any]] = {}
            for alt_fmt in norm_formats[1:]:
                a_path, a_bytes, _, a_digest = per_fmt[alt_fmt]
                alternates[alt_fmt] = {
                    "path": a_path,
                    "byteSize": len(a_bytes),
                    "sha256": a_digest,
                }
                if alt_fmt == "parquet":
                    alternates[alt_fmt]["compression"] = compression
            entry["alternates"] = alternates
        manifest_entries.append(entry)

    generated_at = dt.datetime.now(TZ_UTC8).isoformat()
    manifest: dict[str, Any] = {
        "domainId": domain_id,
        "dataVersion": data_version,
        "generatedAt": generated_at,
        "parquetCompression": compression,
        "artifacts": manifest_entries,
    }
    if omitted_legacy_aliases:
        manifest["legacySliceAliases"] = omitted_legacy_aliases
    if is_synthetic is not None:
        manifest["isSynthetic"] = bool(is_synthetic)
    if source_mode is not None:
        manifest["sourceMode"] = str(source_mode)

    if dataset_taxonomy is not None:
        slices_desc: list[dict[str, Any]] = []
        for entry in manifest_entries:
            slice_item: dict[str, Any] = {
                "name": entry["name"],
                "path": entry["path"],
                "format": entry["format"],
                "rowCount": entry["rowCount"],
                "byteSize": entry["byteSize"],
                "sha256": entry["sha256"],
            }
            for meta_key in _ALLOWED_ARTIFACT_META_KEYS:
                if meta_key in entry:
                    slice_item[meta_key] = entry[meta_key]
            if "alternates" in entry:
                slice_item["alternates"] = {
                    k: dict(v) for k, v in entry["alternates"].items()
                }
            slices_desc.append(slice_item)

        taxonomy_payload: dict[str, Any] = {
            "schemaVersion": 1,
            "domainId": domain_id,
            "dataVersion": data_version,
            "generatedAt": generated_at,
            "isSynthetic": bool(is_synthetic) if is_synthetic is not None else True,
            "sourceMode": str(source_mode) if source_mode is not None else "local-synthetic",
            "departments": list(dataset_taxonomy.get("departments") or []),
            "enums": dict(dataset_taxonomy.get("enums") or {}),
            "slices": slices_desc,
            "temporal": dict(dataset_taxonomy.get("temporal") or {}),
        }
        if dataset_taxonomy.get("accounts") is not None:
            taxonomy_payload["accounts"] = list(dataset_taxonomy["accounts"])
        if dataset_taxonomy.get("metadata") is not None:
            taxonomy_payload["metadata"] = dict(dataset_taxonomy["metadata"])

        tax_bytes = (_strict_json_dumps(taxonomy_payload) + "\n").encode("utf-8")
        tax_sha = hashlib.sha256(tax_bytes).hexdigest()
        manifest["taxonomyManifest"] = {
            "path": "dataset-taxonomy.json",
            "byteSize": len(tax_bytes),
            "sha256": tax_sha,
        }
        encoded_objects.append(
            ("dataset-taxonomy.json", tax_bytes, "application/json; charset=utf-8", tax_sha, 0)
        )

    if include_monthly_partitions:
        partition_result = build_monthly_partition_payloads(
            active_artifacts_for_partitions,
            artifact_schemas=artifact_schemas,
            compression=compression,
            month_fields=partition_month_fields,
            dirty_months=dirty_months,
            previous_version=previous_version,
            previous_manifest=previous_manifest,
            previous_storage=previous_storage,
            domain_id=domain_id,
        )
        if partition_result.manifest_section["items"]:
            manifest["partitions"] = partition_result.manifest_section
            encoded_objects.extend(partition_result.encoded_objects)

    manifest_bytes = (_strict_json_dumps(manifest) + "\n").encode("utf-8")
    return manifest, manifest_bytes, encoded_objects


def verify_disk_version_dir(vdir: Path, domain_id: str, data_version: str) -> dict[str, Any]:
    """Verify release-manifest.json and every listed artifact (+ alternates) on local disk."""
    manifest_file = vdir / "release-manifest.json"
    if not manifest_file.exists():
        raise FileNotFoundError(f"Release manifest not found for {domain_id} version {data_version}")
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    if manifest.get("domainId") != domain_id or manifest.get("dataVersion") != data_version:
        raise ValueError(
            f"Manifest identity mismatch: expected ({domain_id}, {data_version}), "
            f"got ({manifest.get('domainId')!r}, {manifest.get('dataVersion')!r})"
        )

    base_resolved = vdir.resolve()
    for entry in manifest.get("artifacts") or []:
        rel_path = normalize_storage_key(str(entry["path"]))
        art_file = vdir / rel_path
        if art_file.is_symlink() or not art_file.is_file():
            raise FileNotFoundError(f"Missing artifact {rel_path} for {domain_id}@{data_version}")
        art_file.resolve().relative_to(base_resolved)
        raw = art_file.read_bytes()
        if len(raw) != int(entry["byteSize"]):
            raise ValueError(
                f"Byte size mismatch for {rel_path}: expected {entry['byteSize']}, got {len(raw)}"
            )
        actual_sha = hashlib.sha256(raw).hexdigest()
        if actual_sha != str(entry["sha256"]):
            raise ValueError(f"SHA-256 mismatch for {rel_path}")
        if entry.get("format") == "parquet" or rel_path.endswith(".parquet"):
            verify_parquet_bytes(
                raw,
                expected_rows=int(entry["rowCount"]),
                require_non_empty_schema=True,
            )
        elif entry.get("format") == "json" or rel_path.endswith(".json"):
            json.loads(raw.decode("utf-8"), parse_constant=_reject_json_constant)

        for alt_fmt, alt_meta in (entry.get("alternates") or {}).items():
            alt_rel = normalize_storage_key(str(alt_meta["path"]))
            alt_file = vdir / alt_rel
            if alt_file.is_symlink() or not alt_file.is_file():
                raise FileNotFoundError(f"Missing alternate artifact {alt_rel} for {domain_id}@{data_version}")
            alt_file.resolve().relative_to(base_resolved)
            alt_raw = alt_file.read_bytes()
            if len(alt_raw) != int(alt_meta["byteSize"]):
                raise ValueError(f"Alternate byte size mismatch for {alt_rel}")
            if hashlib.sha256(alt_raw).hexdigest() != str(alt_meta["sha256"]):
                raise ValueError(f"Alternate SHA-256 mismatch for {alt_rel}")
            if alt_fmt == "parquet" or alt_rel.endswith(".parquet"):
                verify_parquet_bytes(
                    alt_raw,
                    expected_rows=int(entry["rowCount"]),
                    require_non_empty_schema=True,
                )
            elif alt_fmt == "json" or alt_rel.endswith(".json"):
                json.loads(alt_raw.decode("utf-8"), parse_constant=_reject_json_constant)

    tax_meta = manifest.get("taxonomyManifest")
    if tax_meta is not None:
        if not isinstance(tax_meta, Mapping):
            raise ValueError(f"Invalid taxonomyManifest entry in {domain_id}@{data_version}")
        tax_rel = normalize_storage_key(str(tax_meta["path"]))
        tax_file = vdir / tax_rel
        if tax_file.is_symlink() or not tax_file.is_file():
            raise FileNotFoundError(f"Missing taxonomy manifest {tax_rel} for {domain_id}@{data_version}")
        tax_file.resolve().relative_to(base_resolved)
        tax_raw = tax_file.read_bytes()
        if len(tax_raw) != int(tax_meta["byteSize"]):
            raise ValueError(
                f"Byte size mismatch for {tax_rel}: expected {tax_meta['byteSize']}, got {len(tax_raw)}"
            )
        if hashlib.sha256(tax_raw).hexdigest() != str(tax_meta["sha256"]):
            raise ValueError(f"SHA-256 mismatch for {tax_rel}")
        parsed_tax = json.loads(tax_raw.decode("utf-8"))
        if not isinstance(parsed_tax, dict):
            raise ValueError(f"Taxonomy manifest {tax_rel} must parse as a JSON object")

    partitions_meta = manifest.get("partitions")
    if partitions_meta is not None:
        if (
            not isinstance(partitions_meta, Mapping)
            or partitions_meta.get("schemaVersion") != 1
            or not isinstance(partitions_meta.get("items"), list)
        ):
            raise ValueError(f"Invalid partitions section in {domain_id}@{data_version}")
        for item in partitions_meta["items"]:
            if not isinstance(item, Mapping):
                raise ValueError(f"Invalid partition entry in {domain_id}@{data_version}")
            part_rel = normalize_storage_key(str(item["path"]))
            part_file = vdir / part_rel
            if part_file.is_symlink() or not part_file.is_file():
                raise FileNotFoundError(
                    f"Missing partition artifact {part_rel} for {domain_id}@{data_version}"
                )
            part_file.resolve().relative_to(base_resolved)
            part_raw = part_file.read_bytes()
            if len(part_raw) != int(item["byteSize"]):
                raise ValueError(
                    f"Byte size mismatch for {part_rel}: expected {item['byteSize']}, got {len(part_raw)}"
                )
            if hashlib.sha256(part_raw).hexdigest() != str(item["sha256"]):
                raise ValueError(f"SHA-256 mismatch for {part_rel}")
            verify_parquet_bytes(
                part_raw,
                expected_rows=int(item["rowCount"]),
                require_non_empty_schema=True,
            )

    return manifest


class LakeWriter:
    """Write immutable versioned lake artifacts and read lake status."""

    def __init__(self, lake_root: Path) -> None:
        self.lake_root = Path(lake_root)

    def domain_dir(self, domain_id: str) -> Path:
        validate_lake_identifier(domain_id, "domain_id")
        return self.lake_root / domain_id

    def version_dir(self, domain_id: str, data_version: str) -> Path:
        validate_lake_identifier(data_version, "data_version")
        return self.domain_dir(domain_id) / "lake" / f"v={data_version}"

    def pointer_path(self, domain_id: str) -> Path:
        return self.domain_dir(domain_id) / "current-pointer.json"

    def inspect_status(self, domain_id: str) -> LakeStatus:
        ddir = self.domain_dir(domain_id)
        lake_dir = ddir / "lake"
        versions: list[str] = []
        if lake_dir.exists():
            versions = sorted(
                p.name[2:]
                for p in lake_dir.iterdir()
                if p.is_dir() and p.name.startswith("v=")
            )

        pointer_file = self.pointer_path(domain_id)
        active_version: str | None = None
        previous_version: str | None = None
        if pointer_file.exists():
            ptr = json.loads(pointer_file.read_text(encoding="utf-8"))
            active_version = ptr.get("activeVersion")
            previous_version = ptr.get("previousVersion")

        return LakeStatus(
            domain_id=domain_id,
            lake_root=str(self.lake_root),
            exists=ddir.exists(),
            active_version=active_version,
            previous_version=previous_version,
            available_versions=versions,
        )

    def write_version(
        self,
        domain_id: str,
        data_version: str,
        artifacts: dict[str, list[dict[str, Any]]],
        *,
        is_synthetic: bool | None = None,
        source_mode: str | None = None,
        formats: Sequence[str] = ("parquet", "json"),
        compression: Literal["uncompressed", "gzip"] = DEFAULT_PARQUET_COMPRESSION,
        allow_overwrite: bool = False,
        dataset_taxonomy: Mapping[str, Any] | None = None,
        artifact_schemas: Mapping[str, Sequence[ParquetColumnSpec]] | None = None,
        artifact_metadata: Mapping[str, Mapping[str, Any]] | None = None,
        omit_deprecated_legacy_artifacts: bool = False,
        include_monthly_partitions: bool = False,
        partition_month_fields: Sequence[str] = DEFAULT_MONTH_FIELDS,
        dirty_months: Collection[str] | None = None,
        previous_version: str | None = None,
        previous_manifest: Mapping[str, Any] | None = None,
        previous_storage: ObjectStorageAdapter | None = None,
    ) -> Path:
        vdir = self.version_dir(domain_id, data_version)
        manifest_path = vdir / "release-manifest.json"
        if not allow_overwrite and manifest_path.exists():
            raise ImmutableVersionExistsError(
                f"Immutable release version {data_version!r} already exists for domain {domain_id!r}"
            )

        _, manifest_bytes, encoded_objects = build_version_artifact_payloads(
            domain_id,
            data_version,
            artifacts,
            is_synthetic=is_synthetic,
            source_mode=source_mode,
            formats=formats,
            compression=compression,
            dataset_taxonomy=dataset_taxonomy,
            artifact_schemas=artifact_schemas,
            artifact_metadata=artifact_metadata,
            omit_deprecated_legacy_artifacts=omit_deprecated_legacy_artifacts,
            include_monthly_partitions=include_monthly_partitions,
            partition_month_fields=partition_month_fields,
            dirty_months=dirty_months,
            previous_version=previous_version,
            previous_manifest=previous_manifest,
            previous_storage=previous_storage,
        )

        if not allow_overwrite:
            for rel_path, _, _, _, _ in encoded_objects:
                if (vdir / rel_path).exists():
                    raise ImmutableVersionExistsError(
                        f"Immutable artifact {rel_path!r} already exists for {domain_id}@{data_version}"
                    )

        for rel_path, raw_bytes, _, _, _ in encoded_objects:
            _atomic_write_bytes(vdir / rel_path, raw_bytes)

        _atomic_write_bytes(manifest_path, manifest_bytes)
        return manifest_path


def swap_release_pointer(
    lake_root: Path,
    domain_id: str,
    target_version: str,
    *,
    dry_run: bool = False,
    verify_manifest: bool = True,
    pointer_store: ControlPlanePointerStore | None = None,
    storage: ObjectStorageAdapter | None = None,
) -> dict[str, Any]:
    validate_lake_identifier(domain_id, "domain_id")
    validate_lake_identifier(target_version, "target_version")

    if storage is not None:
        from .publisher import LakePublisher

        return LakePublisher(storage, pointer_store).promote_version(
            domain_id,
            target_version,
            dry_run=dry_run,
            verify_bytes=verify_manifest,
        )

    writer = LakeWriter(lake_root)
    vdir = writer.version_dir(domain_id, target_version)
    manifest_file = vdir / "release-manifest.json"
    if not manifest_file.exists():
        raise FileNotFoundError(f"Release manifest not found for {domain_id} version {target_version}")

    if verify_manifest:
        try:
            manifest = verify_disk_version_dir(vdir, domain_id, target_version)
        except ParquetError:
            raise
    else:
        manifest = json.loads(manifest_file.read_text(encoding="utf-8"))

    manifest_bytes = manifest_file.read_bytes()
    manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
    manifest_rel = f"lake/v={target_version}/release-manifest.json"
    is_synthetic = bool(manifest.get("isSynthetic", True))
    source_mode = str(manifest.get("sourceMode") or "local-synthetic")

    pointer_file = writer.pointer_path(domain_id)
    prev_version: str | None = None
    prev_revision = 0
    if pointer_file.exists():
        current = json.loads(pointer_file.read_text(encoding="utf-8"))
        prev_version = current.get("activeVersion")
        prev_revision = int(current.get("pointerRevision") or 1)

    if pointer_store is not None:
        if dry_run:
            existing_ptr = pointer_store.get_release_pointer(domain_id)
            return {
                "domainId": domain_id,
                "activeVersion": target_version,
                "previousVersion": existing_ptr.active_version if existing_ptr else prev_version,
                "switchedAt": dt.datetime.now(TZ_UTC8).isoformat(),
                "manifestPath": manifest_rel,
                "manifestSha256": manifest_sha,
                "storageBackend": "local",
                "storageBucket": None,
                "storagePrefix": "",
                "isSynthetic": is_synthetic,
                "sourceMode": source_mode,
                "dryRun": True,
            }
        if pointer_store.get_version(domain_id, target_version) is None:
            total_bytes = sum(int(a.get("byteSize") or 0) for a in (manifest.get("artifacts") or []))
            now_iso = dt.datetime.now(TZ_UTC8).isoformat()
            pointer_store.register_version(
                LakeReleaseVersionRecord(
                    domain_id=domain_id,
                    data_version=target_version,
                    manifest_path=manifest_rel,
                    manifest_sha256=manifest_sha,
                    artifact_count=len(manifest.get("artifacts") or []),
                    total_byte_size=total_bytes,
                    storage_backend="local",
                    storage_bucket=None,
                    storage_prefix="",
                    is_synthetic=is_synthetic,
                    source_mode=source_mode,
                    manifest_json=manifest,
                    published_by="SYSTEM",
                    published_at=str(manifest.get("generatedAt") or now_iso),
                    verified_at=now_iso,
                )
            )
        promoted = pointer_store.promote_pointer(
            domain_id,
            target_version,
            manifest_path=manifest_rel,
            manifest_sha256=manifest_sha,
            storage_backend="local",
            storage_bucket=None,
            storage_prefix="",
            is_synthetic=is_synthetic,
            source_mode=source_mode,
            switched_by="SYSTEM",
        )
        out_dict = pointer_record_to_json_dict(promoted)
        _atomic_write_text(pointer_file, json.dumps(out_dict, ensure_ascii=False, indent=2) + "\n")
        return out_dict

    next_pointer: dict[str, Any] = {
        "domainId": domain_id,
        "activeVersion": target_version,
        "previousVersion": prev_version,
        "switchedAt": dt.datetime.now(TZ_UTC8).isoformat(),
        "manifestPath": manifest_rel,
        "manifestSha256": manifest_sha,
        "storageBackend": "local",
        "storageBucket": None,
        "storagePrefix": "",
        "isSynthetic": is_synthetic,
        "sourceMode": source_mode,
        "pointerRevision": prev_revision + 1,
    }
    if not dry_run:
        _atomic_write_text(pointer_file, json.dumps(next_pointer, ensure_ascii=False, indent=2) + "\n")
    return next_pointer
