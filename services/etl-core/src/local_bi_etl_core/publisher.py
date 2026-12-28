from __future__ import annotations

import datetime as dt
import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Collection, Literal, Mapping, Sequence

from .control_plane import (
    ControlPlanePointerStore,
    ImmutableVersionExistsError,
    LakeReleaseVersionRecord,
    PointerNotFoundError,
    pointer_record_to_json_dict,
    validate_lake_identifier,
)
from .lake_writer import (
    TZ_UTC8,
    build_version_artifact_payloads,
    verify_disk_version_dir,
)
from .object_storage import (
    ObjectAlreadyExistsError,
    ObjectNotFoundError,
    ObjectStorageAdapter,
    ObjectStorageError,
    normalize_storage_key,
)
from .parquet import DEFAULT_PARQUET_COMPRESSION, ParquetColumnSpec, verify_parquet_bytes
from .partitioned_lake import DEFAULT_MONTH_FIELDS


@dataclass(frozen=True)
class PublishedArtifactInfo:
    name: str
    key: str
    format: str
    row_count: int
    byte_size: int
    sha256: str
    alternates: dict[str, dict[str, Any]]


@dataclass(frozen=True)
class VerificationReport:
    domain_id: str
    data_version: str
    manifest_key: str
    manifest_sha256: str
    artifact_count: int
    total_byte_size: int
    verified: bool
    details: list[str]


@dataclass(frozen=True)
class PublishReport:
    domain_id: str
    data_version: str
    dry_run: bool
    promoted: bool
    storage_backend: str
    storage_bucket: str | None
    storage_prefix: str
    manifest_key: str
    manifest_sha256: str
    artifact_count: int
    total_byte_size: int
    verified: bool
    artifacts: list[PublishedArtifactInfo]
    pointer: dict[str, Any] | None
    taxonomy_manifest: dict[str, Any] | None = None
    partitions_manifest: dict[str, Any] | None = None


def _version_prefix(domain_id: str, data_version: str) -> str:
    validate_lake_identifier(domain_id, "domain_id")
    validate_lake_identifier(data_version, "data_version")
    return f"{domain_id}/lake/v={data_version}"


def _manifest_rel_path(data_version: str) -> str:
    return f"lake/v={data_version}/release-manifest.json"


def _manifest_storage_key(domain_id: str, data_version: str) -> str:
    return f"{_version_prefix(domain_id, data_version)}/release-manifest.json"


def _pointer_storage_key(domain_id: str) -> str:
    validate_lake_identifier(domain_id, "domain_id")
    return f"{domain_id}/current-pointer.json"


def _artifact_infos_from_manifest(
    domain_id: str,
    data_version: str,
    manifest: dict[str, Any],
) -> tuple[list[PublishedArtifactInfo], int]:
    vprefix = _version_prefix(domain_id, data_version)
    infos: list[PublishedArtifactInfo] = []
    total_bytes = 0
    for entry in manifest.get("artifacts") or []:
        rel_path = normalize_storage_key(str(entry["path"]))
        byte_size = int(entry["byteSize"])
        total_bytes += byte_size
        alternates = dict(entry.get("alternates") or {})
        for alt_meta in alternates.values():
            total_bytes += int(alt_meta.get("byteSize") or 0)
        infos.append(
            PublishedArtifactInfo(
                name=str(entry["name"]),
                key=f"{vprefix}/{rel_path}",
                format=str(entry["format"]),
                row_count=int(entry["rowCount"]),
                byte_size=byte_size,
                sha256=str(entry["sha256"]),
                alternates=alternates,
            )
        )
    partitions_meta = manifest.get("partitions")
    if isinstance(partitions_meta, Mapping):
        for item in partitions_meta.get("items") or []:
            if isinstance(item, Mapping):
                total_bytes += int(item.get("byteSize") or 0)
    return infos, total_bytes


class LakePublisher:
    """Immutable verify-before-promote publisher over ObjectStorageAdapter and ControlPlanePointerStore."""

    def __init__(
        self,
        storage: ObjectStorageAdapter,
        pointer_store: ControlPlanePointerStore | None = None,
    ) -> None:
        self._storage = storage
        self._pointer_store = pointer_store

    def _current_storage_pointer(self, domain_id: str) -> dict[str, Any] | None:
        if self._pointer_store is not None:
            rec = self._pointer_store.get_release_pointer(domain_id)
            if rec is not None:
                return pointer_record_to_json_dict(rec)
        pkey = _pointer_storage_key(domain_id)
        if self._storage.head_object(pkey) is None:
            return None
        try:
            raw = self._storage.get_object(pkey)
        except ObjectNotFoundError:
            return None
        parsed = json.loads(raw.decode("utf-8"))
        return dict(parsed) if isinstance(parsed, dict) else None

    def _check_version_not_published(self, domain_id: str, data_version: str) -> None:
        mkey = _manifest_storage_key(domain_id, data_version)
        if self._storage.head_object(mkey) is not None:
            raise ImmutableVersionExistsError(
                f"Immutable release manifest already exists in storage for {domain_id}@{data_version}"
            )
        if self._pointer_store is not None and self._pointer_store.get_version(domain_id, data_version) is not None:
            raise ImmutableVersionExistsError(
                f"Immutable release version already registered in control plane for {domain_id}@{data_version}"
            )

    def _verify_uploaded_object(
        self,
        key: str,
        *,
        expected_size: int,
        expected_sha256: str,
        expected_rows: int | None,
        is_parquet: bool,
    ) -> bytes:
        head = self._storage.head_object(key)
        if head is None:
            raise ObjectStorageError(f"Uploaded object missing from HEAD verification: {key}")
        if head.byte_size != expected_size:
            raise ObjectStorageError(
                f"HEAD byte_size mismatch for {key}: expected {expected_size}, got {head.byte_size}"
            )
        if head.sha256 is not None and head.sha256 != expected_sha256:
            raise ObjectStorageError(f"HEAD sha256 mismatch for {key}")

        data = self._storage.get_object(key)
        if len(data) != expected_size:
            raise ObjectStorageError(
                f"GET byte_size mismatch for {key}: expected {expected_size}, got {len(data)}"
            )
        actual_sha = hashlib.sha256(data).hexdigest()
        if actual_sha != expected_sha256:
            raise ObjectStorageError(
                f"GET sha256 mismatch for {key}: expected {expected_sha256}, got {actual_sha}"
            )
        if is_parquet:
            verify_parquet_bytes(
                data,
                expected_rows=expected_rows,
                require_non_empty_schema=True,
            )
        return data

    def _ensure_registered(
        self,
        *,
        domain_id: str,
        data_version: str,
        manifest: dict[str, Any],
        manifest_sha256: str,
        total_byte_size: int,
        published_by: str,
    ) -> None:
        if self._pointer_store is None:
            return
        if self._pointer_store.get_version(domain_id, data_version) is not None:
            return
        now_iso = dt.datetime.now(TZ_UTC8).isoformat()
        self._pointer_store.register_version(
            LakeReleaseVersionRecord(
                domain_id=domain_id,
                data_version=data_version,
                manifest_path=_manifest_rel_path(data_version),
                manifest_sha256=manifest_sha256,
                artifact_count=len(manifest.get("artifacts") or []),
                total_byte_size=total_byte_size,
                storage_backend=self._storage.backend_name,
                storage_bucket=self._storage.bucket_name,
                storage_prefix=self._storage.key_prefix,
                is_synthetic=bool(manifest.get("isSynthetic", True)),
                source_mode=str(manifest.get("sourceMode") or "local-synthetic"),
                manifest_json=manifest,
                published_by=published_by,
                published_at=str(manifest.get("generatedAt") or now_iso),
                verified_at=now_iso,
            )
        )

    def _put_immutable_artifact(
        self,
        obj_key: str,
        raw_bytes: bytes,
        *,
        content_type: str,
        sha256: str,
        allow_overwrite: bool,
    ) -> None:
        """Upload an artifact with if_none_match; allow byte-identical unpublished retries."""
        try:
            self._storage.put_object(
                obj_key,
                raw_bytes,
                content_type=content_type,
                metadata={"sha256": sha256},
                if_none_match=not allow_overwrite,
            )
        except ObjectAlreadyExistsError:
            if allow_overwrite:
                raise
            existing = self._storage.get_object(obj_key)
            if len(existing) == len(raw_bytes) and hashlib.sha256(existing).hexdigest() == sha256:
                return
            raise

    def _sync_incremental_checkpoint_for_version(
        self,
        domain_id: str,
        data_version: str,
        *,
        is_synthetic: bool,
    ) -> None:
        from .incremental import IncrementalStateStore

        IncrementalStateStore(self._storage).activate_version_checkpoint(
            domain_id,
            data_version,
            is_synthetic=is_synthetic,
        )

    def _commit_pointer_promote(
        self,
        *,
        domain_id: str,
        data_version: str,
        manifest: dict[str, Any],
        manifest_sha256: str,
        switched_by: str,
        batch_id: str | None,
        reason: str = "",
    ) -> dict[str, Any]:
        manifest_rel = _manifest_rel_path(data_version)
        is_synthetic = bool(manifest.get("isSynthetic", True))
        source_mode = str(manifest.get("sourceMode") or "local-synthetic")

        if self._pointer_store is not None:
            ptr_rec = self._pointer_store.promote_pointer(
                domain_id,
                data_version,
                manifest_path=manifest_rel,
                manifest_sha256=manifest_sha256,
                storage_backend=self._storage.backend_name,
                storage_bucket=self._storage.bucket_name,
                storage_prefix=self._storage.key_prefix,
                is_synthetic=is_synthetic,
                source_mode=source_mode,
                switched_by=switched_by,
                batch_id=batch_id,
                reason=reason,
            )
            ptr_dict = pointer_record_to_json_dict(ptr_rec)
        else:
            existing = self._current_storage_pointer(domain_id)
            prev_ver = existing.get("activeVersion") if existing else None
            prev_rev = int(existing.get("pointerRevision") or 0) if existing else 0
            ptr_dict = {
                "domainId": domain_id,
                "activeVersion": data_version,
                "previousVersion": prev_ver,
                "switchedAt": dt.datetime.now(TZ_UTC8).isoformat(),
                "manifestPath": manifest_rel,
                "manifestSha256": manifest_sha256,
                "storageBackend": self._storage.backend_name,
                "storageBucket": self._storage.bucket_name,
                "storagePrefix": self._storage.key_prefix,
                "isSynthetic": is_synthetic,
                "sourceMode": source_mode,
                "pointerRevision": prev_rev + 1,
                "batchId": batch_id,
                "switchedBy": switched_by,
            }

        self._storage.put_object(
            _pointer_storage_key(domain_id),
            (json.dumps(ptr_dict, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
            content_type="application/json; charset=utf-8",
            if_none_match=False,
        )
        return ptr_dict

    def verify_published_version(
        self,
        domain_id: str,
        data_version: str,
        *,
        verify_bytes: bool = True,
    ) -> VerificationReport:
        validate_lake_identifier(domain_id, "domain_id")
        validate_lake_identifier(data_version, "data_version")
        mkey = _manifest_storage_key(domain_id, data_version)
        manifest_bytes = self._storage.get_object(mkey)
        manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
        manifest = json.loads(manifest_bytes.decode("utf-8"))

        if manifest.get("domainId") != domain_id or manifest.get("dataVersion") != data_version:
            raise ObjectStorageError(
                f"Manifest identity mismatch in {mkey}: "
                f"expected ({domain_id}, {data_version}), got ({manifest.get('domainId')!r}, {manifest.get('dataVersion')!r})"
            )

        vprefix = _version_prefix(domain_id, data_version)
        details: list[str] = []
        total_bytes = 0
        entries = list(manifest.get("artifacts") or [])

        for entry in entries:
            rel_path = normalize_storage_key(str(entry["path"]))
            obj_key = f"{vprefix}/{rel_path}"
            exp_size = int(entry["byteSize"])
            exp_sha = str(entry["sha256"])
            exp_rows = int(entry["rowCount"])
            total_bytes += exp_size
            is_parquet = entry.get("format") == "parquet" or rel_path.endswith(".parquet")

            if verify_bytes or is_parquet:
                self._verify_uploaded_object(
                    obj_key,
                    expected_size=exp_size,
                    expected_sha256=exp_sha,
                    expected_rows=exp_rows,
                    is_parquet=is_parquet,
                )
            else:
                head = self._storage.head_object(obj_key)
                if head is None or head.byte_size != exp_size:
                    raise ObjectStorageError(f"HEAD verification failed for {obj_key}")
            details.append(f"verified:{obj_key}")

            for alt_fmt, alt_meta in (entry.get("alternates") or {}).items():
                alt_rel = normalize_storage_key(str(alt_meta["path"]))
                alt_key = f"{vprefix}/{alt_rel}"
                alt_size = int(alt_meta["byteSize"])
                alt_sha = str(alt_meta["sha256"])
                total_bytes += alt_size
                alt_is_parquet = alt_fmt == "parquet" or alt_rel.endswith(".parquet")
                if verify_bytes or alt_is_parquet:
                    self._verify_uploaded_object(
                        alt_key,
                        expected_size=alt_size,
                        expected_sha256=alt_sha,
                        expected_rows=exp_rows,
                        is_parquet=alt_is_parquet,
                    )
                else:
                    head = self._storage.head_object(alt_key)
                    if head is None or head.byte_size != alt_size:
                        raise ObjectStorageError(f"HEAD verification failed for {alt_key}")
                details.append(f"verified:{alt_key}")

        tax_meta = manifest.get("taxonomyManifest")
        if tax_meta is not None:
            if not isinstance(tax_meta, Mapping):
                raise ObjectStorageError(f"Invalid taxonomyManifest in {mkey}")
            tax_rel = normalize_storage_key(str(tax_meta["path"]))
            tax_key = f"{vprefix}/{tax_rel}"
            tax_size = int(tax_meta["byteSize"])
            tax_sha = str(tax_meta["sha256"])
            if verify_bytes:
                tax_data = self._verify_uploaded_object(
                    tax_key,
                    expected_size=tax_size,
                    expected_sha256=tax_sha,
                    expected_rows=None,
                    is_parquet=False,
                )
                try:
                    tax_parsed = json.loads(tax_data.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    raise ObjectStorageError(f"Invalid JSON in {tax_key}: {exc}") from exc
                if not isinstance(tax_parsed, dict):
                    raise ObjectStorageError(f"Taxonomy manifest {tax_key} must parse as a JSON object")
            else:
                head = self._storage.head_object(tax_key)
                if head is None or head.byte_size != tax_size:
                    raise ObjectStorageError(f"HEAD verification failed for {tax_key}")
            details.append(f"verified:{tax_key}")

        partitions_meta = manifest.get("partitions")
        if partitions_meta is not None:
            if (
                not isinstance(partitions_meta, Mapping)
                or partitions_meta.get("schemaVersion") != 1
                or not isinstance(partitions_meta.get("items"), list)
            ):
                raise ObjectStorageError(f"Invalid partitions section in {mkey}")
            for item in partitions_meta["items"]:
                if not isinstance(item, Mapping):
                    raise ObjectStorageError(f"Invalid partition item in {mkey}")
                part_rel = normalize_storage_key(str(item["path"]))
                part_key = f"{vprefix}/{part_rel}"
                part_size = int(item["byteSize"])
                part_sha = str(item["sha256"])
                part_rows = int(item["rowCount"])
                total_bytes += part_size
                self._verify_uploaded_object(
                    part_key,
                    expected_size=part_size,
                    expected_sha256=part_sha,
                    expected_rows=part_rows,
                    is_parquet=True,
                )
                details.append(f"verified:{part_key}")

        return VerificationReport(
            domain_id=domain_id,
            data_version=data_version,
            manifest_key=mkey,
            manifest_sha256=manifest_sha,
            artifact_count=len(entries),
            total_byte_size=total_bytes,
            verified=True,
            details=details,
        )

    def publish_rows(
        self,
        domain_id: str,
        data_version: str,
        artifacts: dict[str, list[dict[str, Any]]],
        *,
        is_synthetic: bool,
        source_mode: str,
        formats: Sequence[str] = ("parquet", "json"),
        compression: Literal["uncompressed", "gzip"] = DEFAULT_PARQUET_COMPRESSION,
        dry_run: bool = False,
        promote: bool = True,
        switched_by: str = "SYSTEM",
        batch_id: str | None = None,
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
    ) -> PublishReport:
        resolved_prev_manifest = previous_manifest
        if include_monthly_partitions and previous_version and resolved_prev_manifest is None:
            try:
                prev_raw = self._storage.get_object(
                    _manifest_storage_key(domain_id, previous_version)
                )
                parsed_prev = json.loads(prev_raw.decode("utf-8"))
                if isinstance(parsed_prev, Mapping):
                    resolved_prev_manifest = parsed_prev
            except (ObjectStorageError, UnicodeDecodeError, json.JSONDecodeError):
                resolved_prev_manifest = None

        manifest, manifest_bytes, encoded_objects = build_version_artifact_payloads(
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
            previous_manifest=resolved_prev_manifest,
            previous_storage=self._storage if previous_version else None,
        )
        manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
        mkey = _manifest_storage_key(domain_id, data_version)
        vprefix = _version_prefix(domain_id, data_version)
        art_infos, total_bytes = _artifact_infos_from_manifest(domain_id, data_version, manifest)
        tax_manifest = dict(manifest["taxonomyManifest"]) if manifest.get("taxonomyManifest") else None
        partitions_manifest = dict(manifest["partitions"]) if manifest.get("partitions") else None

        if dry_run:
            existing_ptr = self._current_storage_pointer(domain_id)
            preview_ptr = (
                {
                    "domainId": domain_id,
                    "activeVersion": data_version,
                    "previousVersion": existing_ptr.get("activeVersion") if existing_ptr else None,
                    "manifestPath": _manifest_rel_path(data_version),
                    "manifestSha256": manifest_sha,
                    "storageBackend": self._storage.backend_name,
                    "storageBucket": self._storage.bucket_name,
                    "storagePrefix": self._storage.key_prefix,
                    "isSynthetic": bool(is_synthetic),
                    "sourceMode": source_mode,
                    "dryRun": True,
                }
                if promote
                else None
            )
            return PublishReport(
                domain_id=domain_id,
                data_version=data_version,
                dry_run=True,
                promoted=False,
                storage_backend=self._storage.backend_name,
                storage_bucket=self._storage.bucket_name,
                storage_prefix=self._storage.key_prefix,
                manifest_key=mkey,
                manifest_sha256=manifest_sha,
                artifact_count=len(art_infos),
                total_byte_size=total_bytes,
                verified=False,
                artifacts=art_infos,
                pointer=preview_ptr,
                taxonomy_manifest=tax_manifest,
                partitions_manifest=partitions_manifest,
            )

        if not allow_overwrite:
            self._check_version_not_published(domain_id, data_version)

        for rel_path, raw_bytes, content_type, sha256, row_count in encoded_objects:
            obj_key = f"{vprefix}/{rel_path}"
            self._put_immutable_artifact(
                obj_key,
                raw_bytes,
                content_type=content_type,
                sha256=sha256,
                allow_overwrite=allow_overwrite,
            )
            self._verify_uploaded_object(
                obj_key,
                expected_size=len(raw_bytes),
                expected_sha256=sha256,
                expected_rows=row_count,
                is_parquet=rel_path.endswith(".parquet"),
            )

        self._storage.put_object(
            mkey,
            manifest_bytes,
            content_type="application/json; charset=utf-8",
            metadata={"sha256": manifest_sha},
            if_none_match=not allow_overwrite,
        )

        verification = self.verify_published_version(domain_id, data_version, verify_bytes=True)

        self._ensure_registered(
            domain_id=domain_id,
            data_version=data_version,
            manifest=manifest,
            manifest_sha256=verification.manifest_sha256,
            total_byte_size=verification.total_byte_size,
            published_by=switched_by,
        )

        pointer_dict: dict[str, Any] | None = None
        if promote:
            pointer_dict = self._commit_pointer_promote(
                domain_id=domain_id,
                data_version=data_version,
                manifest=manifest,
                manifest_sha256=verification.manifest_sha256,
                switched_by=switched_by,
                batch_id=batch_id,
            )

        return PublishReport(
            domain_id=domain_id,
            data_version=data_version,
            dry_run=False,
            promoted=bool(promote),
            storage_backend=self._storage.backend_name,
            storage_bucket=self._storage.bucket_name,
            storage_prefix=self._storage.key_prefix,
            manifest_key=mkey,
            manifest_sha256=verification.manifest_sha256,
            artifact_count=verification.artifact_count,
            total_byte_size=verification.total_byte_size,
            verified=True,
            artifacts=art_infos,
            pointer=pointer_dict,
            taxonomy_manifest=tax_manifest,
            partitions_manifest=partitions_manifest,
        )

    def publish_directory(
        self,
        domain_id: str,
        data_version: str,
        version_dir: Path,
        *,
        dry_run: bool = False,
        promote: bool = True,
        switched_by: str = "SYSTEM",
        batch_id: str | None = None,
        allow_overwrite: bool = False,
    ) -> PublishReport:
        validate_lake_identifier(domain_id, "domain_id")
        validate_lake_identifier(data_version, "data_version")
        vdir = Path(version_dir)
        manifest = verify_disk_version_dir(vdir, domain_id, data_version)
        manifest_file = vdir / "release-manifest.json"
        manifest_bytes = manifest_file.read_bytes()
        manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
        mkey = _manifest_storage_key(domain_id, data_version)
        vprefix = _version_prefix(domain_id, data_version)
        art_infos, total_bytes = _artifact_infos_from_manifest(domain_id, data_version, manifest)
        tax_manifest = dict(manifest["taxonomyManifest"]) if manifest.get("taxonomyManifest") else None
        partitions_manifest = dict(manifest["partitions"]) if manifest.get("partitions") else None

        if dry_run:
            existing_ptr = self._current_storage_pointer(domain_id)
            preview_ptr = (
                {
                    "domainId": domain_id,
                    "activeVersion": data_version,
                    "previousVersion": existing_ptr.get("activeVersion") if existing_ptr else None,
                    "manifestPath": _manifest_rel_path(data_version),
                    "manifestSha256": manifest_sha,
                    "storageBackend": self._storage.backend_name,
                    "storageBucket": self._storage.bucket_name,
                    "storagePrefix": self._storage.key_prefix,
                    "isSynthetic": bool(manifest.get("isSynthetic", True)),
                    "sourceMode": str(manifest.get("sourceMode") or "local-synthetic"),
                    "dryRun": True,
                }
                if promote
                else None
            )
            return PublishReport(
                domain_id=domain_id,
                data_version=data_version,
                dry_run=True,
                promoted=False,
                storage_backend=self._storage.backend_name,
                storage_bucket=self._storage.bucket_name,
                storage_prefix=self._storage.key_prefix,
                manifest_key=mkey,
                manifest_sha256=manifest_sha,
                artifact_count=len(art_infos),
                total_byte_size=total_bytes,
                verified=True,
                artifacts=art_infos,
                pointer=preview_ptr,
                taxonomy_manifest=tax_manifest,
                partitions_manifest=partitions_manifest,
            )

        if not allow_overwrite:
            self._check_version_not_published(domain_id, data_version)

        upload_queue: list[tuple[str, bytes, str, str, int]] = []
        for entry in manifest.get("artifacts") or []:
            rel_path = normalize_storage_key(str(entry["path"]))
            raw_bytes = (vdir / rel_path).read_bytes()
            ctype = (
                "application/vnd.apache.parquet"
                if rel_path.endswith(".parquet")
                else "application/json; charset=utf-8"
            )
            upload_queue.append(
                (rel_path, raw_bytes, ctype, str(entry["sha256"]), int(entry["rowCount"]))
            )
            for alt_fmt, alt_meta in (entry.get("alternates") or {}).items():
                alt_rel = normalize_storage_key(str(alt_meta["path"]))
                alt_raw = (vdir / alt_rel).read_bytes()
                alt_ctype = (
                    "application/vnd.apache.parquet"
                    if alt_fmt == "parquet" or alt_rel.endswith(".parquet")
                    else "application/json; charset=utf-8"
                )
                upload_queue.append(
                    (alt_rel, alt_raw, alt_ctype, str(alt_meta["sha256"]), int(entry["rowCount"]))
                )

        if tax_manifest is not None:
            tax_rel = normalize_storage_key(str(tax_manifest["path"]))
            tax_raw = (vdir / tax_rel).read_bytes()
            upload_queue.append(
                (tax_rel, tax_raw, "application/json; charset=utf-8", str(tax_manifest["sha256"]), 0)
            )

        if partitions_manifest is not None:
            for item in partitions_manifest.get("items") or []:
                part_rel = normalize_storage_key(str(item["path"]))
                part_raw = (vdir / part_rel).read_bytes()
                upload_queue.append(
                    (
                        part_rel,
                        part_raw,
                        "application/vnd.apache.parquet",
                        str(item["sha256"]),
                        int(item["rowCount"]),
                    )
                )

        for rel_path, raw_bytes, ctype, sha256, row_count in upload_queue:
            obj_key = f"{vprefix}/{rel_path}"
            self._put_immutable_artifact(
                obj_key,
                raw_bytes,
                content_type=ctype,
                sha256=sha256,
                allow_overwrite=allow_overwrite,
            )
            self._verify_uploaded_object(
                obj_key,
                expected_size=len(raw_bytes),
                expected_sha256=sha256,
                expected_rows=row_count,
                is_parquet=rel_path.endswith(".parquet"),
            )

        self._storage.put_object(
            mkey,
            manifest_bytes,
            content_type="application/json; charset=utf-8",
            metadata={"sha256": manifest_sha},
            if_none_match=not allow_overwrite,
        )

        verification = self.verify_published_version(domain_id, data_version, verify_bytes=True)

        self._ensure_registered(
            domain_id=domain_id,
            data_version=data_version,
            manifest=manifest,
            manifest_sha256=verification.manifest_sha256,
            total_byte_size=verification.total_byte_size,
            published_by=switched_by,
        )

        pointer_dict: dict[str, Any] | None = None
        if promote:
            pointer_dict = self._commit_pointer_promote(
                domain_id=domain_id,
                data_version=data_version,
                manifest=manifest,
                manifest_sha256=verification.manifest_sha256,
                switched_by=switched_by,
                batch_id=batch_id,
            )

        return PublishReport(
            domain_id=domain_id,
            data_version=data_version,
            dry_run=False,
            promoted=bool(promote),
            storage_backend=self._storage.backend_name,
            storage_bucket=self._storage.bucket_name,
            storage_prefix=self._storage.key_prefix,
            manifest_key=mkey,
            manifest_sha256=verification.manifest_sha256,
            artifact_count=verification.artifact_count,
            total_byte_size=verification.total_byte_size,
            verified=True,
            artifacts=art_infos,
            pointer=pointer_dict,
            taxonomy_manifest=tax_manifest,
            partitions_manifest=partitions_manifest,
        )

    def promote_version(
        self,
        domain_id: str,
        target_version: str,
        *,
        dry_run: bool = False,
        verify_bytes: bool = True,
        switched_by: str = "SYSTEM",
        batch_id: str | None = None,
        reason: str = "",
    ) -> dict[str, Any]:
        validate_lake_identifier(domain_id, "domain_id")
        validate_lake_identifier(target_version, "target_version")

        verification = self.verify_published_version(
            domain_id,
            target_version,
            verify_bytes=verify_bytes,
        )
        manifest = json.loads(
            self._storage.get_object(verification.manifest_key).decode("utf-8")
        )

        if dry_run:
            existing = self._current_storage_pointer(domain_id)
            return {
                "domainId": domain_id,
                "activeVersion": target_version,
                "previousVersion": existing.get("activeVersion") if existing else None,
                "switchedAt": dt.datetime.now(TZ_UTC8).isoformat(),
                "manifestPath": _manifest_rel_path(target_version),
                "manifestSha256": verification.manifest_sha256,
                "storageBackend": self._storage.backend_name,
                "storageBucket": self._storage.bucket_name,
                "storagePrefix": self._storage.key_prefix,
                "isSynthetic": bool(manifest.get("isSynthetic", True)),
                "sourceMode": str(manifest.get("sourceMode") or "local-synthetic"),
                "dryRun": True,
            }

        self._ensure_registered(
            domain_id=domain_id,
            data_version=target_version,
            manifest=manifest,
            manifest_sha256=verification.manifest_sha256,
            total_byte_size=verification.total_byte_size,
            published_by=switched_by,
        )
        ptr_dict = self._commit_pointer_promote(
            domain_id=domain_id,
            data_version=target_version,
            manifest=manifest,
            manifest_sha256=verification.manifest_sha256,
            switched_by=switched_by,
            batch_id=batch_id,
            reason=reason,
        )
        self._sync_incremental_checkpoint_for_version(
            domain_id,
            target_version,
            is_synthetic=bool(manifest.get("isSynthetic", True)),
        )
        return ptr_dict

    def rollback_version(
        self,
        domain_id: str,
        target_version: str | None = None,
        *,
        dry_run: bool = False,
        switched_by: str = "SYSTEM",
        reason: str = "",
    ) -> dict[str, Any]:
        validate_lake_identifier(domain_id, "domain_id")
        current = self._current_storage_pointer(domain_id)
        if current is None:
            raise PointerNotFoundError(f"No active release pointer found for domain {domain_id!r}")

        resolved_target = target_version or current.get("previousVersion")
        if not resolved_target:
            raise PointerNotFoundError(
                f"No target_version or previousVersion available for rollback on {domain_id!r}"
            )
        validate_lake_identifier(str(resolved_target), "target_version")

        verification = self.verify_published_version(
            domain_id,
            str(resolved_target),
            verify_bytes=True,
        )
        manifest = json.loads(
            self._storage.get_object(verification.manifest_key).decode("utf-8")
        )

        if dry_run:
            return {
                "domainId": domain_id,
                "activeVersion": str(resolved_target),
                "previousVersion": current.get("activeVersion"),
                "switchedAt": dt.datetime.now(TZ_UTC8).isoformat(),
                "manifestPath": _manifest_rel_path(str(resolved_target)),
                "manifestSha256": verification.manifest_sha256,
                "storageBackend": self._storage.backend_name,
                "storageBucket": self._storage.bucket_name,
                "storagePrefix": self._storage.key_prefix,
                "isSynthetic": bool(manifest.get("isSynthetic", True)),
                "sourceMode": str(manifest.get("sourceMode") or "local-synthetic"),
                "dryRun": True,
            }

        if self._pointer_store is not None:
            self._ensure_registered(
                domain_id=domain_id,
                data_version=str(resolved_target),
                manifest=manifest,
                manifest_sha256=verification.manifest_sha256,
                total_byte_size=verification.total_byte_size,
                published_by=switched_by,
            )
            ptr_rec = self._pointer_store.rollback_pointer(
                domain_id,
                str(resolved_target),
                switched_by=switched_by,
                reason=reason,
            )
            ptr_dict = pointer_record_to_json_dict(ptr_rec)
        else:
            prev_rev = int(current.get("pointerRevision") or 1)
            ptr_dict = {
                "domainId": domain_id,
                "activeVersion": str(resolved_target),
                "previousVersion": current.get("activeVersion"),
                "switchedAt": dt.datetime.now(TZ_UTC8).isoformat(),
                "manifestPath": _manifest_rel_path(str(resolved_target)),
                "manifestSha256": verification.manifest_sha256,
                "storageBackend": self._storage.backend_name,
                "storageBucket": self._storage.bucket_name,
                "storagePrefix": self._storage.key_prefix,
                "isSynthetic": bool(manifest.get("isSynthetic", True)),
                "sourceMode": str(manifest.get("sourceMode") or "local-synthetic"),
                "pointerRevision": prev_rev + 1,
                "batchId": None,
                "switchedBy": switched_by,
            }

        self._storage.put_object(
            _pointer_storage_key(domain_id),
            (json.dumps(ptr_dict, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
            content_type="application/json; charset=utf-8",
            if_none_match=False,
        )
        self._sync_incremental_checkpoint_for_version(
            domain_id,
            str(resolved_target),
            is_synthetic=bool(manifest.get("isSynthetic", True)),
        )
        return ptr_dict
