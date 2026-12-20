from __future__ import annotations

import datetime as dt
import importlib
import json
import os
import re
import tempfile
import threading
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Literal, Mapping, Protocol, Sequence, TypeVar, runtime_checkable
from urllib.parse import urlparse, urlunparse

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
_SAFE_IDENT_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_T = TypeVar("_T")


class ControlPlanePointerError(RuntimeError):
    """Base error for control-plane release pointer and version store operations."""


class ImmutableVersionExistsError(ControlPlanePointerError):
    """Raised when attempting to overwrite an already-published immutable release version."""


class PointerNotFoundError(ControlPlanePointerError):
    """Raised when a domain release pointer or target release version cannot be found."""


def validate_lake_identifier(value: str, label: str) -> str:
    """Validate domain_id or data_version against safe path/identifier constraints."""
    if not isinstance(value, str) or not value:
        raise ValueError(f"{label} must be a non-empty string")
    if value in (".", "..", "uninitialized") or not _SAFE_IDENT_RE.fullmatch(value):
        raise ValueError(f"Unsafe or invalid {label}: {value!r}")
    return value


@runtime_checkable
class PgSqlExecutor(Protocol):
    """Minimal parameterized PostgreSQL executor protocol (%s placeholders)."""

    def query(self, sql: str, params: Sequence[Any] = ()) -> list[dict[str, Any]]: ...


@dataclass(frozen=True)
class LakeReleaseVersionRecord:
    domain_id: str
    data_version: str
    manifest_path: str
    manifest_sha256: str
    artifact_count: int
    total_byte_size: int
    storage_backend: str
    storage_bucket: str | None
    storage_prefix: str
    is_synthetic: bool
    source_mode: str
    manifest_json: dict[str, Any]
    published_by: str
    published_at: str
    verified_at: str


@dataclass(frozen=True)
class ControlReleasePointerRecord:
    domain_id: str
    active_version: str
    previous_version: str | None
    manifest_path: str
    manifest_sha256: str | None
    storage_backend: str
    storage_bucket: str | None
    storage_prefix: str
    is_synthetic: bool
    source_mode: str
    pointer_revision: int
    batch_id: str | None
    switched_by: str
    switched_at: str


BatchAuditStatus = Literal["RUNNING", "PASSED", "FAILED", "ROLLED_BACK"]


@dataclass(frozen=True)
class BatchAuditRecord:
    batch_id: str
    domain_id: str
    status: BatchAuditStatus
    gate_summary: dict[str, Any]
    row_counts: dict[str, int]
    started_at: str
    completed_at: str | None = None


@runtime_checkable
class BatchAuditStore(Protocol):
    def upsert_batch_audit(self, record: BatchAuditRecord) -> None: ...

    def get_batch_audit(self, batch_id: str) -> BatchAuditRecord | None: ...

    def list_batch_audits(
        self,
        domain_id: str,
        *,
        status: BatchAuditStatus | None = None,
        limit: int = 50,
    ) -> list[BatchAuditRecord]: ...


@dataclass(frozen=True)
class ReleasePointerHistoryRecord:
    history_id: int
    domain_id: str
    action: Literal["PROMOTE", "ROLLBACK", "BOOTSTRAP"]
    from_version: str | None
    to_version: str
    manifest_path: str
    manifest_sha256: str | None
    pointer_revision: int
    switched_by: str
    reason: str
    switched_at: str


@runtime_checkable
class ControlPlanePointerStore(Protocol):
    def get_release_pointer(self, domain_id: str) -> ControlReleasePointerRecord | None: ...

    def register_version(self, record: LakeReleaseVersionRecord) -> None: ...

    def get_version(self, domain_id: str, data_version: str) -> LakeReleaseVersionRecord | None: ...

    def list_versions(self, domain_id: str, *, limit: int = 50) -> list[LakeReleaseVersionRecord]: ...

    def promote_pointer(
        self,
        domain_id: str,
        target_version: str,
        *,
        manifest_path: str,
        manifest_sha256: str,
        storage_backend: str,
        storage_bucket: str | None,
        storage_prefix: str,
        is_synthetic: bool,
        source_mode: str,
        switched_by: str,
        batch_id: str | None = None,
        reason: str = "",
        expected_revision: int | None = None,
    ) -> ControlReleasePointerRecord: ...

    def rollback_pointer(
        self,
        domain_id: str,
        target_version: str | None = None,
        *,
        switched_by: str = "SYSTEM",
        reason: str = "",
        expected_revision: int | None = None,
    ) -> ControlReleasePointerRecord: ...

    def list_pointer_history(
        self,
        domain_id: str,
        *,
        limit: int = 50,
    ) -> list[ReleasePointerHistoryRecord]: ...


def _now_iso(wall_clock: Callable[[], float] | None = None) -> str:
    if wall_clock is None:
        return dt.datetime.now(TZ_UTC8).isoformat()
    return dt.datetime.fromtimestamp(wall_clock(), TZ_UTC8).isoformat()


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


def pointer_record_to_json_dict(record: ControlReleasePointerRecord) -> dict[str, Any]:
    """Serialize ControlReleasePointerRecord into backward-compatible current-pointer.json schema."""
    return {
        "domainId": record.domain_id,
        "activeVersion": record.active_version,
        "previousVersion": record.previous_version,
        "switchedAt": record.switched_at,
        "manifestPath": record.manifest_path,
        "manifestSha256": record.manifest_sha256,
        "storageBackend": record.storage_backend,
        "storageBucket": record.storage_bucket,
        "storagePrefix": record.storage_prefix,
        "isSynthetic": record.is_synthetic,
        "sourceMode": record.source_mode,
        "pointerRevision": record.pointer_revision,
        "batchId": record.batch_id,
        "switchedBy": record.switched_by,
    }


class InMemoryControlPlanePointerStore:
    """Thread-safe in-memory ControlPlanePointerStore for testing and ephemeral runs."""

    def __init__(self, *, wall_clock: Callable[[], float] | None = None) -> None:
        self._lock = threading.RLock()
        self._wall_clock = wall_clock
        self._versions: dict[tuple[str, str], LakeReleaseVersionRecord] = {}
        self._pointers: dict[str, ControlReleasePointerRecord] = {}
        self._history: dict[str, list[ReleasePointerHistoryRecord]] = {}
        self._audits: dict[str, BatchAuditRecord] = {}
        self._next_history_id = 1

    def get_release_pointer(self, domain_id: str) -> ControlReleasePointerRecord | None:
        validate_lake_identifier(domain_id, "domain_id")
        with self._lock:
            return self._pointers.get(domain_id)

    def register_version(self, record: LakeReleaseVersionRecord) -> None:
        validate_lake_identifier(record.domain_id, "domain_id")
        validate_lake_identifier(record.data_version, "data_version")
        key = (record.domain_id, record.data_version)
        with self._lock:
            if key in self._versions:
                raise ImmutableVersionExistsError(
                    f"Version {record.data_version!r} already registered for domain {record.domain_id!r}"
                )
            self._versions[key] = record

    def get_version(self, domain_id: str, data_version: str) -> LakeReleaseVersionRecord | None:
        validate_lake_identifier(domain_id, "domain_id")
        validate_lake_identifier(data_version, "data_version")
        with self._lock:
            return self._versions.get((domain_id, data_version))

    def list_versions(self, domain_id: str, *, limit: int = 50) -> list[LakeReleaseVersionRecord]:
        validate_lake_identifier(domain_id, "domain_id")
        if limit <= 0:
            return []
        with self._lock:
            matched = [rec for (dom, _), rec in self._versions.items() if dom == domain_id]
            matched.sort(key=lambda r: (r.published_at, r.data_version), reverse=True)
            return matched[:limit]

    def promote_pointer(
        self,
        domain_id: str,
        target_version: str,
        *,
        manifest_path: str,
        manifest_sha256: str,
        storage_backend: str,
        storage_bucket: str | None,
        storage_prefix: str,
        is_synthetic: bool,
        source_mode: str,
        switched_by: str,
        batch_id: str | None = None,
        reason: str = "",
        expected_revision: int | None = None,
    ) -> ControlReleasePointerRecord:
        validate_lake_identifier(domain_id, "domain_id")
        validate_lake_identifier(target_version, "target_version")
        with self._lock:
            if (domain_id, target_version) not in self._versions:
                raise PointerNotFoundError(
                    f"Target version {target_version!r} is not registered for domain {domain_id!r}"
                )
            current = self._pointers.get(domain_id)
            if expected_revision is not None:
                actual_rev = current.pointer_revision if current is not None else 0
                if actual_rev != expected_revision:
                    raise ControlPlanePointerError(
                        f"Pointer revision conflict for {domain_id}: expected {expected_revision}, got {actual_rev}"
                    )
            now_iso = _now_iso(self._wall_clock)
            from_version = current.active_version if current is not None else None
            action: Literal["PROMOTE", "ROLLBACK", "BOOTSTRAP"] = (
                "PROMOTE" if current is not None else "BOOTSTRAP"
            )
            next_revision = (current.pointer_revision + 1) if current is not None else 1

            next_ptr = ControlReleasePointerRecord(
                domain_id=domain_id,
                active_version=target_version,
                previous_version=from_version,
                manifest_path=manifest_path,
                manifest_sha256=manifest_sha256,
                storage_backend=storage_backend,
                storage_bucket=storage_bucket,
                storage_prefix=storage_prefix,
                is_synthetic=bool(is_synthetic),
                source_mode=source_mode,
                pointer_revision=next_revision,
                batch_id=batch_id,
                switched_by=switched_by,
                switched_at=now_iso,
            )
            hist = ReleasePointerHistoryRecord(
                history_id=self._next_history_id,
                domain_id=domain_id,
                action=action,
                from_version=from_version,
                to_version=target_version,
                manifest_path=manifest_path,
                manifest_sha256=manifest_sha256,
                pointer_revision=next_revision,
                switched_by=switched_by,
                reason=reason,
                switched_at=now_iso,
            )
            self._next_history_id += 1
            self._pointers[domain_id] = next_ptr
            self._history.setdefault(domain_id, []).append(hist)
            return next_ptr

    def rollback_pointer(
        self,
        domain_id: str,
        target_version: str | None = None,
        *,
        switched_by: str = "SYSTEM",
        reason: str = "",
        expected_revision: int | None = None,
    ) -> ControlReleasePointerRecord:
        validate_lake_identifier(domain_id, "domain_id")
        if target_version is not None:
            validate_lake_identifier(target_version, "target_version")
        with self._lock:
            current = self._pointers.get(domain_id)
            if current is None:
                raise PointerNotFoundError(f"No active release pointer for domain {domain_id!r}")
            if expected_revision is not None and current.pointer_revision != expected_revision:
                raise ControlPlanePointerError(
                    f"Pointer revision conflict for {domain_id}: expected {expected_revision}, got {current.pointer_revision}"
                )
            resolved_target = target_version or current.previous_version
            if not resolved_target:
                raise PointerNotFoundError(f"No rollback target or previousVersion for domain {domain_id!r}")
            ver_rec = self._versions.get((domain_id, resolved_target))
            if ver_rec is None:
                raise PointerNotFoundError(
                    f"Target rollback version {resolved_target!r} is not registered for domain {domain_id!r}"
                )

            now_iso = _now_iso(self._wall_clock)
            next_revision = current.pointer_revision + 1
            next_ptr = ControlReleasePointerRecord(
                domain_id=domain_id,
                active_version=resolved_target,
                previous_version=current.active_version,
                manifest_path=ver_rec.manifest_path,
                manifest_sha256=ver_rec.manifest_sha256,
                storage_backend=ver_rec.storage_backend,
                storage_bucket=ver_rec.storage_bucket,
                storage_prefix=ver_rec.storage_prefix,
                is_synthetic=ver_rec.is_synthetic,
                source_mode=ver_rec.source_mode,
                pointer_revision=next_revision,
                batch_id=None,
                switched_by=switched_by,
                switched_at=now_iso,
            )
            hist = ReleasePointerHistoryRecord(
                history_id=self._next_history_id,
                domain_id=domain_id,
                action="ROLLBACK",
                from_version=current.active_version,
                to_version=resolved_target,
                manifest_path=ver_rec.manifest_path,
                manifest_sha256=ver_rec.manifest_sha256,
                pointer_revision=next_revision,
                switched_by=switched_by,
                reason=reason,
                switched_at=now_iso,
            )
            self._next_history_id += 1
            self._pointers[domain_id] = next_ptr
            self._history.setdefault(domain_id, []).append(hist)
            return next_ptr

    def list_pointer_history(
        self,
        domain_id: str,
        *,
        limit: int = 50,
    ) -> list[ReleasePointerHistoryRecord]:
        validate_lake_identifier(domain_id, "domain_id")
        if limit <= 0:
            return []
        with self._lock:
            entries = list(self._history.get(domain_id, []))
            entries.sort(key=lambda h: h.history_id, reverse=True)
            return entries[:limit]

    def upsert_batch_audit(self, record: BatchAuditRecord) -> None:
        validate_lake_identifier(record.domain_id, "domain_id")
        if not isinstance(record.batch_id, str) or not record.batch_id.strip():
            raise ValueError("batch_id must be a non-empty string")
        with self._lock:
            self._audits[record.batch_id] = BatchAuditRecord(
                batch_id=record.batch_id,
                domain_id=record.domain_id,
                status=record.status,
                gate_summary=dict(record.gate_summary),
                row_counts={str(k): int(v) for k, v in record.row_counts.items()},
                started_at=record.started_at,
                completed_at=record.completed_at,
            )

    def get_batch_audit(self, batch_id: str) -> BatchAuditRecord | None:
        if not isinstance(batch_id, str) or not batch_id.strip():
            raise ValueError("batch_id must be a non-empty string")
        with self._lock:
            return self._audits.get(batch_id)

    def list_batch_audits(
        self,
        domain_id: str,
        *,
        status: BatchAuditStatus | None = None,
        limit: int = 50,
    ) -> list[BatchAuditRecord]:
        validate_lake_identifier(domain_id, "domain_id")
        if limit <= 0:
            return []
        with self._lock:
            matched = [
                rec
                for rec in self._audits.values()
                if rec.domain_id == domain_id and (status is None or rec.status == status)
            ]
            matched.sort(key=lambda r: (r.started_at, r.batch_id), reverse=True)
            return matched[:limit]


class FileControlPlanePointerStore:
    """Atomic filesystem ControlPlanePointerStore preserving current-pointer.json compatibility."""

    def __init__(self, lake_root: Path, *, wall_clock: Callable[[], float] | None = None) -> None:
        self._lake_root = Path(lake_root)
        self._wall_clock = wall_clock
        self._lock = threading.RLock()

    def _pointer_file(self, domain_id: str) -> Path:
        return self._lake_root / domain_id / "current-pointer.json"

    def _versions_file(self, domain_id: str) -> Path:
        return self._lake_root / "_control" / "versions" / f"{domain_id}.json"

    def _history_file(self, domain_id: str) -> Path:
        return self._lake_root / "_control" / "pointer-history" / f"{domain_id}.json"

    def _batch_audits_dir(self) -> Path:
        return self._lake_root / "_control" / "batch-audits"

    def _batch_audits_file(self, domain_id: str) -> Path:
        return self._batch_audits_dir() / f"{domain_id}.json"

    @staticmethod
    def _coerce_row_counts(raw: Any) -> dict[str, int]:
        if not isinstance(raw, dict):
            return {}
        out: dict[str, int] = {}
        for k, v in raw.items():
            if isinstance(v, bool):
                continue
            try:
                out[str(k)] = int(v)
            except (TypeError, ValueError):
                continue
        return out

    def _load_batch_audits(self, domain_id: str) -> list[BatchAuditRecord]:
        apath = self._batch_audits_file(domain_id)
        if not apath.exists():
            return []
        raw = json.loads(apath.read_text(encoding="utf-8"))
        items = raw.get("audits") if isinstance(raw, dict) else raw
        out: list[BatchAuditRecord] = []
        for item in items if isinstance(items, list) else []:
            if not isinstance(item, dict):
                continue
            batch_id = item.get("batch_id") or item.get("batchId")
            dom = item.get("domain_id") or item.get("domainId") or domain_id
            started_at = item.get("started_at") or item.get("startedAt")
            if not batch_id or not started_at:
                continue
            out.append(
                BatchAuditRecord(
                    batch_id=str(batch_id),
                    domain_id=str(dom),
                    status=item["status"],
                    gate_summary=dict(item.get("gate_summary") or item.get("gateSummary") or {}),
                    row_counts=self._coerce_row_counts(item.get("row_counts") or item.get("rowCounts")),
                    started_at=str(started_at),
                    completed_at=(
                        str(item["completed_at"])
                        if item.get("completed_at") is not None
                        else (str(item["completedAt"]) if item.get("completedAt") is not None else None)
                    ),
                )
            )
        out.sort(key=lambda r: (r.started_at, r.batch_id), reverse=True)
        return out

    def _save_batch_audits(self, domain_id: str, records: list[BatchAuditRecord]) -> None:
        ordered = sorted(records, key=lambda r: (r.started_at, r.batch_id), reverse=True)
        payload = [
            {
                "batch_id": r.batch_id,
                "domain_id": r.domain_id,
                "status": r.status,
                "gate_summary": dict(r.gate_summary),
                "row_counts": {str(k): int(v) for k, v in r.row_counts.items()},
                "started_at": r.started_at,
                "completed_at": r.completed_at,
            }
            for r in ordered
        ]
        _atomic_write_json(self._batch_audits_file(domain_id), payload)

    def _load_versions(self, domain_id: str) -> dict[str, LakeReleaseVersionRecord]:
        vpath = self._versions_file(domain_id)
        if not vpath.exists():
            return {}
        raw = json.loads(vpath.read_text(encoding="utf-8"))
        out: dict[str, LakeReleaseVersionRecord] = {}
        for item in raw if isinstance(raw, list) else []:
            rec = LakeReleaseVersionRecord(
                domain_id=str(item["domain_id"]),
                data_version=str(item["data_version"]),
                manifest_path=str(item["manifest_path"]),
                manifest_sha256=str(item["manifest_sha256"]),
                artifact_count=int(item["artifact_count"]),
                total_byte_size=int(item["total_byte_size"]),
                storage_backend=str(item["storage_backend"]),
                storage_bucket=item.get("storage_bucket"),
                storage_prefix=str(item.get("storage_prefix") or ""),
                is_synthetic=bool(item.get("is_synthetic", True)),
                source_mode=str(item.get("source_mode") or "local-synthetic"),
                manifest_json=dict(item.get("manifest_json") or {}),
                published_by=str(item.get("published_by") or "SYSTEM"),
                published_at=str(item["published_at"]),
                verified_at=str(item["verified_at"]),
            )
            out[rec.data_version] = rec
        return out

    def _save_versions(self, domain_id: str, versions: dict[str, LakeReleaseVersionRecord]) -> None:
        ordered = [asdict(versions[k]) for k in sorted(versions.keys())]
        _atomic_write_json(self._versions_file(domain_id), ordered)

    def _load_history(self, domain_id: str) -> list[ReleasePointerHistoryRecord]:
        hpath = self._history_file(domain_id)
        if not hpath.exists():
            return []
        raw = json.loads(hpath.read_text(encoding="utf-8"))
        out: list[ReleasePointerHistoryRecord] = []
        for item in raw if isinstance(raw, list) else []:
            out.append(
                ReleasePointerHistoryRecord(
                    history_id=int(item["history_id"]),
                    domain_id=str(item["domain_id"]),
                    action=item["action"],
                    from_version=item.get("from_version"),
                    to_version=str(item["to_version"]),
                    manifest_path=str(item["manifest_path"]),
                    manifest_sha256=item.get("manifest_sha256"),
                    pointer_revision=int(item["pointer_revision"]),
                    switched_by=str(item.get("switched_by") or "SYSTEM"),
                    reason=str(item.get("reason") or ""),
                    switched_at=str(item["switched_at"]),
                )
            )
        return out

    def _save_history(self, domain_id: str, history: list[ReleasePointerHistoryRecord]) -> None:
        _atomic_write_json(self._history_file(domain_id), [asdict(h) for h in history])

    def get_release_pointer(self, domain_id: str) -> ControlReleasePointerRecord | None:
        validate_lake_identifier(domain_id, "domain_id")
        with self._lock:
            pfile = self._pointer_file(domain_id)
            if not pfile.exists():
                return None
            raw = json.loads(pfile.read_text(encoding="utf-8"))
            return ControlReleasePointerRecord(
                domain_id=str(raw.get("domainId") or domain_id),
                active_version=str(raw["activeVersion"]),
                previous_version=raw.get("previousVersion"),
                manifest_path=str(raw["manifestPath"]),
                manifest_sha256=raw.get("manifestSha256"),
                storage_backend=str(raw.get("storageBackend") or "local"),
                storage_bucket=raw.get("storageBucket"),
                storage_prefix=str(raw.get("storagePrefix") or ""),
                is_synthetic=bool(raw.get("isSynthetic", True)),
                source_mode=str(raw.get("sourceMode") or "local-synthetic"),
                pointer_revision=int(raw.get("pointerRevision") or 1),
                batch_id=raw.get("batchId"),
                switched_by=str(raw.get("switchedBy") or "SYSTEM"),
                switched_at=str(raw["switchedAt"]),
            )

    def register_version(self, record: LakeReleaseVersionRecord) -> None:
        validate_lake_identifier(record.domain_id, "domain_id")
        validate_lake_identifier(record.data_version, "data_version")
        with self._lock:
            versions = self._load_versions(record.domain_id)
            if record.data_version in versions:
                raise ImmutableVersionExistsError(
                    f"Version {record.data_version!r} already registered for domain {record.domain_id!r}"
                )
            versions[record.data_version] = record
            self._save_versions(record.domain_id, versions)

    def get_version(self, domain_id: str, data_version: str) -> LakeReleaseVersionRecord | None:
        validate_lake_identifier(domain_id, "domain_id")
        validate_lake_identifier(data_version, "data_version")
        with self._lock:
            return self._load_versions(domain_id).get(data_version)

    def list_versions(self, domain_id: str, *, limit: int = 50) -> list[LakeReleaseVersionRecord]:
        validate_lake_identifier(domain_id, "domain_id")
        if limit <= 0:
            return []
        with self._lock:
            recs = list(self._load_versions(domain_id).values())
            recs.sort(key=lambda r: (r.published_at, r.data_version), reverse=True)
            return recs[:limit]

    def promote_pointer(
        self,
        domain_id: str,
        target_version: str,
        *,
        manifest_path: str,
        manifest_sha256: str,
        storage_backend: str,
        storage_bucket: str | None,
        storage_prefix: str,
        is_synthetic: bool,
        source_mode: str,
        switched_by: str,
        batch_id: str | None = None,
        reason: str = "",
        expected_revision: int | None = None,
    ) -> ControlReleasePointerRecord:
        validate_lake_identifier(domain_id, "domain_id")
        validate_lake_identifier(target_version, "target_version")
        with self._lock:
            versions = self._load_versions(domain_id)
            if target_version not in versions:
                raise PointerNotFoundError(
                    f"Target version {target_version!r} is not registered for domain {domain_id!r}"
                )
            current = self.get_release_pointer(domain_id)
            if expected_revision is not None:
                actual_rev = current.pointer_revision if current is not None else 0
                if actual_rev != expected_revision:
                    raise ControlPlanePointerError(
                        f"Pointer revision conflict for {domain_id}: expected {expected_revision}, got {actual_rev}"
                    )

            now_iso = _now_iso(self._wall_clock)
            from_version = current.active_version if current is not None else None
            action: Literal["PROMOTE", "ROLLBACK", "BOOTSTRAP"] = (
                "PROMOTE" if current is not None else "BOOTSTRAP"
            )
            next_revision = (current.pointer_revision + 1) if current is not None else 1

            next_ptr = ControlReleasePointerRecord(
                domain_id=domain_id,
                active_version=target_version,
                previous_version=from_version,
                manifest_path=manifest_path,
                manifest_sha256=manifest_sha256,
                storage_backend=storage_backend,
                storage_bucket=storage_bucket,
                storage_prefix=storage_prefix,
                is_synthetic=bool(is_synthetic),
                source_mode=source_mode,
                pointer_revision=next_revision,
                batch_id=batch_id,
                switched_by=switched_by,
                switched_at=now_iso,
            )
            history = self._load_history(domain_id)
            next_hid = (max(h.history_id for h in history) + 1) if history else 1
            history.append(
                ReleasePointerHistoryRecord(
                    history_id=next_hid,
                    domain_id=domain_id,
                    action=action,
                    from_version=from_version,
                    to_version=target_version,
                    manifest_path=manifest_path,
                    manifest_sha256=manifest_sha256,
                    pointer_revision=next_revision,
                    switched_by=switched_by,
                    reason=reason,
                    switched_at=now_iso,
                )
            )
            _atomic_write_json(self._pointer_file(domain_id), pointer_record_to_json_dict(next_ptr))
            self._save_history(domain_id, history)
            return next_ptr

    def rollback_pointer(
        self,
        domain_id: str,
        target_version: str | None = None,
        *,
        switched_by: str = "SYSTEM",
        reason: str = "",
        expected_revision: int | None = None,
    ) -> ControlReleasePointerRecord:
        validate_lake_identifier(domain_id, "domain_id")
        if target_version is not None:
            validate_lake_identifier(target_version, "target_version")
        with self._lock:
            current = self.get_release_pointer(domain_id)
            if current is None:
                raise PointerNotFoundError(f"No active release pointer for domain {domain_id!r}")
            if expected_revision is not None and current.pointer_revision != expected_revision:
                raise ControlPlanePointerError(
                    f"Pointer revision conflict for {domain_id}: expected {expected_revision}, got {current.pointer_revision}"
                )
            resolved_target = target_version or current.previous_version
            if not resolved_target:
                raise PointerNotFoundError(f"No rollback target or previousVersion for domain {domain_id!r}")
            versions = self._load_versions(domain_id)
            ver_rec = versions.get(resolved_target)
            if ver_rec is None:
                raise PointerNotFoundError(
                    f"Target rollback version {resolved_target!r} is not registered for domain {domain_id!r}"
                )

            now_iso = _now_iso(self._wall_clock)
            next_revision = current.pointer_revision + 1
            next_ptr = ControlReleasePointerRecord(
                domain_id=domain_id,
                active_version=resolved_target,
                previous_version=current.active_version,
                manifest_path=ver_rec.manifest_path,
                manifest_sha256=ver_rec.manifest_sha256,
                storage_backend=ver_rec.storage_backend,
                storage_bucket=ver_rec.storage_bucket,
                storage_prefix=ver_rec.storage_prefix,
                is_synthetic=ver_rec.is_synthetic,
                source_mode=ver_rec.source_mode,
                pointer_revision=next_revision,
                batch_id=None,
                switched_by=switched_by,
                switched_at=now_iso,
            )
            history = self._load_history(domain_id)
            next_hid = (max(h.history_id for h in history) + 1) if history else 1
            history.append(
                ReleasePointerHistoryRecord(
                    history_id=next_hid,
                    domain_id=domain_id,
                    action="ROLLBACK",
                    from_version=current.active_version,
                    to_version=resolved_target,
                    manifest_path=ver_rec.manifest_path,
                    manifest_sha256=ver_rec.manifest_sha256,
                    pointer_revision=next_revision,
                    switched_by=switched_by,
                    reason=reason,
                    switched_at=now_iso,
                )
            )
            _atomic_write_json(self._pointer_file(domain_id), pointer_record_to_json_dict(next_ptr))
            self._save_history(domain_id, history)
            return next_ptr

    def list_pointer_history(
        self,
        domain_id: str,
        *,
        limit: int = 50,
    ) -> list[ReleasePointerHistoryRecord]:
        validate_lake_identifier(domain_id, "domain_id")
        if limit <= 0:
            return []
        with self._lock:
            history = self._load_history(domain_id)
            history.sort(key=lambda h: h.history_id, reverse=True)
            return history[:limit]

    def upsert_batch_audit(self, record: BatchAuditRecord) -> None:
        validate_lake_identifier(record.domain_id, "domain_id")
        if not isinstance(record.batch_id, str) or not record.batch_id.strip():
            raise ValueError("batch_id must be a non-empty string")
        with self._lock:
            existing = self._load_batch_audits(record.domain_id)
            by_id = {r.batch_id: r for r in existing}
            by_id[record.batch_id] = BatchAuditRecord(
                batch_id=record.batch_id,
                domain_id=record.domain_id,
                status=record.status,
                gate_summary=dict(record.gate_summary),
                row_counts={str(k): int(v) for k, v in record.row_counts.items()},
                started_at=record.started_at,
                completed_at=record.completed_at,
            )
            self._save_batch_audits(record.domain_id, list(by_id.values()))

    def get_batch_audit(self, batch_id: str) -> BatchAuditRecord | None:
        if not isinstance(batch_id, str) or not batch_id.strip():
            raise ValueError("batch_id must be a non-empty string")
        with self._lock:
            audits_dir = self._batch_audits_dir()
            if not audits_dir.exists():
                return None
            for path in sorted(audits_dir.glob("*.json")):
                dom = path.stem
                for rec in self._load_batch_audits(dom):
                    if rec.batch_id == batch_id:
                        return rec
            return None

    def list_batch_audits(
        self,
        domain_id: str,
        *,
        status: BatchAuditStatus | None = None,
        limit: int = 50,
    ) -> list[BatchAuditRecord]:
        validate_lake_identifier(domain_id, "domain_id")
        if limit <= 0:
            return []
        with self._lock:
            records = self._load_batch_audits(domain_id)
            if status is not None:
                records = [r for r in records if r.status == status]
            return records[:limit]


def _iso_from_row_ts(val: Any) -> str:
    if isinstance(val, dt.datetime):
        return val.isoformat()
    return str(val)


def _json_dict_from_row(val: Any) -> dict[str, Any]:
    if isinstance(val, str):
        parsed = json.loads(val)
        return dict(parsed) if isinstance(parsed, dict) else {}
    if isinstance(val, dict):
        return dict(val)
    return {}


class PostgresControlPlanePointerStore:
    """Transactional PostgreSQL ControlPlanePointerStore using SELECT ... FOR UPDATE."""

    def __init__(
        self,
        executor: PgSqlExecutor,
        *,
        wall_clock: Callable[[], float] | None = None,
    ) -> None:
        self._executor = executor
        self._wall_clock = wall_clock

    def close(self) -> None:
        close_fn = getattr(self._executor, "close", None)
        if callable(close_fn):
            close_fn()

    def __enter__(self) -> PostgresControlPlanePointerStore:
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        self.close()

    def _run_in_tx(self, fn: Callable[[PgSqlExecutor], _T]) -> _T:
        tx_fn = getattr(self._executor, "with_transaction", None)
        if callable(tx_fn):
            return tx_fn(fn)
        self._executor.query("BEGIN", ())
        try:
            result = fn(self._executor)
        except Exception:
            self._executor.query("ROLLBACK", ())
            raise
        self._executor.query("COMMIT", ())
        return result

    @staticmethod
    def _map_version_row(row: dict[str, Any]) -> LakeReleaseVersionRecord:
        return LakeReleaseVersionRecord(
            domain_id=str(row["domain_id"]),
            data_version=str(row["data_version"]),
            manifest_path=str(row["manifest_path"]),
            manifest_sha256=str(row["manifest_sha256"]),
            artifact_count=int(row["artifact_count"]),
            total_byte_size=int(row["total_byte_size"]),
            storage_backend=str(row["storage_backend"]),
            storage_bucket=row.get("storage_bucket"),
            storage_prefix=str(row.get("storage_prefix") or ""),
            is_synthetic=bool(row.get("is_synthetic", True)),
            source_mode=str(row.get("source_mode") or "local-synthetic"),
            manifest_json=_json_dict_from_row(row.get("manifest_json")),
            published_by=str(row.get("published_by") or "SYSTEM"),
            published_at=_iso_from_row_ts(row["published_at"]),
            verified_at=_iso_from_row_ts(row["verified_at"]),
        )

    @staticmethod
    def _map_pointer_row(row: dict[str, Any]) -> ControlReleasePointerRecord:
        return ControlReleasePointerRecord(
            domain_id=str(row["domain_id"]),
            active_version=str(row["active_version"]),
            previous_version=row.get("previous_version"),
            manifest_path=str(row["manifest_path"]),
            manifest_sha256=row.get("manifest_sha256"),
            storage_backend=str(row.get("storage_backend") or "local"),
            storage_bucket=row.get("storage_bucket"),
            storage_prefix=str(row.get("storage_prefix") or ""),
            is_synthetic=bool(row.get("is_synthetic", True)),
            source_mode=str(row.get("source_mode") or "local-synthetic"),
            pointer_revision=int(row.get("pointer_revision") or 1),
            batch_id=row.get("batch_id"),
            switched_by=str(row.get("switched_by") or "SYSTEM"),
            switched_at=_iso_from_row_ts(row["switched_at"]),
        )

    @staticmethod
    def _map_batch_audit_row(row: dict[str, Any]) -> BatchAuditRecord:
        raw_counts = _json_dict_from_row(row.get("row_counts"))
        row_counts: dict[str, int] = {}
        for k, v in raw_counts.items():
            if isinstance(v, bool):
                continue
            try:
                row_counts[str(k)] = int(v)
            except (TypeError, ValueError):
                continue
        completed_raw = row.get("completed_at")
        return BatchAuditRecord(
            batch_id=str(row["batch_id"]),
            domain_id=str(row["domain_id"]),
            status=row["status"],
            gate_summary=_json_dict_from_row(row.get("gate_summary")),
            row_counts=row_counts,
            started_at=_iso_from_row_ts(row["started_at"]),
            completed_at=_iso_from_row_ts(completed_raw) if completed_raw is not None else None,
        )

    @staticmethod
    def _map_history_row(row: dict[str, Any]) -> ReleasePointerHistoryRecord:
        return ReleasePointerHistoryRecord(
            history_id=int(row["history_id"]),
            domain_id=str(row["domain_id"]),
            action=row["action"],
            from_version=row.get("from_version"),
            to_version=str(row["to_version"]),
            manifest_path=str(row["manifest_path"]),
            manifest_sha256=row.get("manifest_sha256"),
            pointer_revision=int(row["pointer_revision"]),
            switched_by=str(row.get("switched_by") or "SYSTEM"),
            reason=str(row.get("reason") or ""),
            switched_at=_iso_from_row_ts(row["switched_at"]),
        )

    @staticmethod
    def _map_batch_audit_row(row: dict[str, Any]) -> BatchAuditRecord:
        raw_counts = _json_dict_from_row(row.get("row_counts"))
        row_counts: dict[str, int] = {}
        for k, v in raw_counts.items():
            if isinstance(v, bool):
                continue
            try:
                row_counts[str(k)] = int(v)
            except (TypeError, ValueError):
                continue
        completed_raw = row.get("completed_at")
        return BatchAuditRecord(
            batch_id=str(row["batch_id"]),
            domain_id=str(row["domain_id"]),
            status=row["status"],
            gate_summary=_json_dict_from_row(row.get("gate_summary")),
            row_counts=row_counts,
            started_at=_iso_from_row_ts(row["started_at"]),
            completed_at=_iso_from_row_ts(completed_raw) if completed_raw is not None else None,
        )

    def get_release_pointer(self, domain_id: str) -> ControlReleasePointerRecord | None:
        validate_lake_identifier(domain_id, "domain_id")
        rows = self._executor.query(
            """
            SELECT domain_id, active_version, previous_version, manifest_path, manifest_sha256,
                   storage_backend, storage_bucket, storage_prefix, is_synthetic, source_mode,
                   pointer_revision, batch_id, switched_by, switched_at
            FROM control.data_release_pointer
            WHERE domain_id = %s
            """,
            (domain_id,),
        )
        return self._map_pointer_row(rows[0]) if rows else None

    def register_version(self, record: LakeReleaseVersionRecord) -> None:
        validate_lake_identifier(record.domain_id, "domain_id")
        validate_lake_identifier(record.data_version, "data_version")

        def _tx(tx: PgSqlExecutor) -> None:
            inserted = tx.query(
                """
                INSERT INTO control.lake_release_version (
                    domain_id, data_version, manifest_path, manifest_sha256,
                    artifact_count, total_byte_size, storage_backend, storage_bucket,
                    storage_prefix, is_synthetic, source_mode, manifest_json,
                    published_by, published_at, verified_at
                ) VALUES (
                    %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb,
                    %s, %s::timestamptz, %s::timestamptz
                )
                ON CONFLICT (domain_id, data_version) DO NOTHING
                RETURNING domain_id
                """,
                (
                    record.domain_id,
                    record.data_version,
                    record.manifest_path,
                    record.manifest_sha256,
                    record.artifact_count,
                    record.total_byte_size,
                    record.storage_backend,
                    record.storage_bucket,
                    record.storage_prefix,
                    bool(record.is_synthetic),
                    record.source_mode,
                    json.dumps(record.manifest_json, ensure_ascii=False),
                    record.published_by,
                    record.published_at,
                    record.verified_at,
                ),
            )
            if not inserted:
                raise ImmutableVersionExistsError(
                    f"Version {record.data_version!r} already registered for domain {record.domain_id!r}"
                )

        self._run_in_tx(_tx)

    def get_version(self, domain_id: str, data_version: str) -> LakeReleaseVersionRecord | None:
        validate_lake_identifier(domain_id, "domain_id")
        validate_lake_identifier(data_version, "data_version")
        rows = self._executor.query(
            """
            SELECT domain_id, data_version, manifest_path, manifest_sha256,
                   artifact_count, total_byte_size, storage_backend, storage_bucket,
                   storage_prefix, is_synthetic, source_mode, manifest_json,
                   published_by, published_at, verified_at
            FROM control.lake_release_version
            WHERE domain_id = %s AND data_version = %s
            """,
            (domain_id, data_version),
        )
        return self._map_version_row(rows[0]) if rows else None

    def list_versions(self, domain_id: str, *, limit: int = 50) -> list[LakeReleaseVersionRecord]:
        validate_lake_identifier(domain_id, "domain_id")
        if limit <= 0:
            return []
        rows = self._executor.query(
            """
            SELECT domain_id, data_version, manifest_path, manifest_sha256,
                   artifact_count, total_byte_size, storage_backend, storage_bucket,
                   storage_prefix, is_synthetic, source_mode, manifest_json,
                   published_by, published_at, verified_at
            FROM control.lake_release_version
            WHERE domain_id = %s
            ORDER BY published_at DESC, data_version DESC
            LIMIT %s
            """,
            (domain_id, int(limit)),
        )
        return [self._map_version_row(r) for r in rows]

    def promote_pointer(
        self,
        domain_id: str,
        target_version: str,
        *,
        manifest_path: str,
        manifest_sha256: str,
        storage_backend: str,
        storage_bucket: str | None,
        storage_prefix: str,
        is_synthetic: bool,
        source_mode: str,
        switched_by: str,
        batch_id: str | None = None,
        reason: str = "",
        expected_revision: int | None = None,
    ) -> ControlReleasePointerRecord:
        validate_lake_identifier(domain_id, "domain_id")
        validate_lake_identifier(target_version, "target_version")

        def _tx(tx: PgSqlExecutor) -> ControlReleasePointerRecord:
            ver_rows = tx.query(
                """
                SELECT domain_id, data_version
                FROM control.lake_release_version
                WHERE domain_id = %s AND data_version = %s
                """,
                (domain_id, target_version),
            )
            if not ver_rows:
                raise PointerNotFoundError(
                    f"Target version {target_version!r} is not registered for domain {domain_id!r}"
                )

            ptr_rows = tx.query(
                """
                SELECT domain_id, active_version, previous_version, manifest_path, manifest_sha256,
                       storage_backend, storage_bucket, storage_prefix, is_synthetic, source_mode,
                       pointer_revision, batch_id, switched_by, switched_at
                FROM control.data_release_pointer
                WHERE domain_id = %s
                FOR UPDATE
                """,
                (domain_id,),
            )
            current = self._map_pointer_row(ptr_rows[0]) if ptr_rows else None
            if expected_revision is not None:
                actual_rev = current.pointer_revision if current is not None else 0
                if actual_rev != expected_revision:
                    raise ControlPlanePointerError(
                        f"Pointer revision conflict for {domain_id}: expected {expected_revision}, got {actual_rev}"
                    )

            now_iso = _now_iso(self._wall_clock)
            from_version = current.active_version if current is not None else None
            action = "PROMOTE" if current is not None else "BOOTSTRAP"
            next_revision = (current.pointer_revision + 1) if current is not None else 1

            upserted = tx.query(
                """
                INSERT INTO control.data_release_pointer (
                    domain_id, active_version, previous_version, manifest_path, manifest_sha256,
                    storage_backend, storage_bucket, storage_prefix, is_synthetic, source_mode,
                    pointer_revision, batch_id, switched_by, switched_at
                ) VALUES (
                    %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::timestamptz
                )
                ON CONFLICT (domain_id) DO UPDATE SET
                    active_version = EXCLUDED.active_version,
                    previous_version = EXCLUDED.previous_version,
                    manifest_path = EXCLUDED.manifest_path,
                    manifest_sha256 = EXCLUDED.manifest_sha256,
                    storage_backend = EXCLUDED.storage_backend,
                    storage_bucket = EXCLUDED.storage_bucket,
                    storage_prefix = EXCLUDED.storage_prefix,
                    is_synthetic = EXCLUDED.is_synthetic,
                    source_mode = EXCLUDED.source_mode,
                    pointer_revision = EXCLUDED.pointer_revision,
                    batch_id = EXCLUDED.batch_id,
                    switched_by = EXCLUDED.switched_by,
                    switched_at = EXCLUDED.switched_at
                RETURNING domain_id, active_version, previous_version, manifest_path, manifest_sha256,
                          storage_backend, storage_bucket, storage_prefix, is_synthetic, source_mode,
                          pointer_revision, batch_id, switched_by, switched_at
                """,
                (
                    domain_id,
                    target_version,
                    from_version,
                    manifest_path,
                    manifest_sha256,
                    storage_backend,
                    storage_bucket,
                    storage_prefix,
                    bool(is_synthetic),
                    source_mode,
                    next_revision,
                    batch_id,
                    switched_by,
                    now_iso,
                ),
            )
            tx.query(
                """
                INSERT INTO control.data_release_pointer_history (
                    domain_id, action, from_version, to_version, manifest_path, manifest_sha256,
                    pointer_revision, switched_by, reason, switched_at
                ) VALUES (
                    %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::timestamptz
                )
                RETURNING history_id, switched_at
                """,
                (
                    domain_id,
                    action,
                    from_version,
                    target_version,
                    manifest_path,
                    manifest_sha256,
                    next_revision,
                    switched_by,
                    reason,
                    now_iso,
                ),
            )
            return self._map_pointer_row(upserted[0])

        return self._run_in_tx(_tx)

    def rollback_pointer(
        self,
        domain_id: str,
        target_version: str | None = None,
        *,
        switched_by: str = "SYSTEM",
        reason: str = "",
        expected_revision: int | None = None,
    ) -> ControlReleasePointerRecord:
        validate_lake_identifier(domain_id, "domain_id")
        if target_version is not None:
            validate_lake_identifier(target_version, "target_version")

        def _tx(tx: PgSqlExecutor) -> ControlReleasePointerRecord:
            ptr_rows = tx.query(
                """
                SELECT domain_id, active_version, previous_version, manifest_path, manifest_sha256,
                       storage_backend, storage_bucket, storage_prefix, is_synthetic, source_mode,
                       pointer_revision, batch_id, switched_by, switched_at
                FROM control.data_release_pointer
                WHERE domain_id = %s
                FOR UPDATE
                """,
                (domain_id,),
            )
            if not ptr_rows:
                raise PointerNotFoundError(f"No active release pointer for domain {domain_id!r}")
            current = self._map_pointer_row(ptr_rows[0])
            if expected_revision is not None and current.pointer_revision != expected_revision:
                raise ControlPlanePointerError(
                    f"Pointer revision conflict for {domain_id}: expected {expected_revision}, got {current.pointer_revision}"
                )
            resolved_target = target_version or current.previous_version
            if not resolved_target:
                raise PointerNotFoundError(f"No rollback target or previousVersion for domain {domain_id!r}")

            ver_rows = tx.query(
                """
                SELECT domain_id, data_version, manifest_path, manifest_sha256,
                       artifact_count, total_byte_size, storage_backend, storage_bucket,
                       storage_prefix, is_synthetic, source_mode, manifest_json,
                       published_by, published_at, verified_at
                FROM control.lake_release_version
                WHERE domain_id = %s AND data_version = %s
                """,
                (domain_id, resolved_target),
            )
            if not ver_rows:
                raise PointerNotFoundError(
                    f"Target rollback version {resolved_target!r} is not registered for domain {domain_id!r}"
                )
            ver_rec = self._map_version_row(ver_rows[0])
            now_iso = _now_iso(self._wall_clock)
            next_revision = current.pointer_revision + 1

            updated = tx.query(
                """
                UPDATE control.data_release_pointer
                SET active_version = %s,
                    previous_version = %s,
                    manifest_path = %s,
                    manifest_sha256 = %s,
                    storage_backend = %s,
                    storage_bucket = %s,
                    storage_prefix = %s,
                    is_synthetic = %s,
                    source_mode = %s,
                    pointer_revision = %s,
                    batch_id = %s,
                    switched_by = %s,
                    switched_at = %s::timestamptz
                WHERE domain_id = %s
                RETURNING domain_id, active_version, previous_version, manifest_path, manifest_sha256,
                          storage_backend, storage_bucket, storage_prefix, is_synthetic, source_mode,
                          pointer_revision, batch_id, switched_by, switched_at
                """,
                (
                    resolved_target,
                    current.active_version,
                    ver_rec.manifest_path,
                    ver_rec.manifest_sha256,
                    ver_rec.storage_backend,
                    ver_rec.storage_bucket,
                    ver_rec.storage_prefix,
                    bool(ver_rec.is_synthetic),
                    ver_rec.source_mode,
                    next_revision,
                    None,
                    switched_by,
                    now_iso,
                    domain_id,
                ),
            )
            tx.query(
                """
                INSERT INTO control.data_release_pointer_history (
                    domain_id, action, from_version, to_version, manifest_path, manifest_sha256,
                    pointer_revision, switched_by, reason, switched_at
                ) VALUES (
                    %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::timestamptz
                )
                RETURNING history_id, switched_at
                """,
                (
                    domain_id,
                    "ROLLBACK",
                    current.active_version,
                    resolved_target,
                    ver_rec.manifest_path,
                    ver_rec.manifest_sha256,
                    next_revision,
                    switched_by,
                    reason,
                    now_iso,
                ),
            )
            return self._map_pointer_row(updated[0])

        return self._run_in_tx(_tx)

    def list_pointer_history(
        self,
        domain_id: str,
        *,
        limit: int = 50,
    ) -> list[ReleasePointerHistoryRecord]:
        validate_lake_identifier(domain_id, "domain_id")
        if limit <= 0:
            return []
        rows = self._executor.query(
            """
            SELECT history_id, domain_id, action, from_version, to_version,
                   manifest_path, manifest_sha256, pointer_revision,
                   switched_by, reason, switched_at
            FROM control.data_release_pointer_history
            WHERE domain_id = %s
            ORDER BY switched_at DESC, history_id DESC
            LIMIT %s
            """,
            (domain_id, int(limit)),
        )
        return [self._map_history_row(r) for r in rows]

    def upsert_batch_audit(self, record: BatchAuditRecord) -> None:
        validate_lake_identifier(record.domain_id, "domain_id")
        if not isinstance(record.batch_id, str) or not record.batch_id.strip():
            raise ValueError("batch_id must be a non-empty string")
        self._executor.query(
            """
            INSERT INTO control.etl_batch_audit (
                batch_id, domain_id, status, gate_summary, row_counts, started_at, completed_at
            ) VALUES (
                %s, %s, %s, %s::jsonb, %s::jsonb, %s::timestamptz, %s::timestamptz
            )
            ON CONFLICT (batch_id) DO UPDATE SET
                domain_id = EXCLUDED.domain_id,
                status = EXCLUDED.status,
                gate_summary = EXCLUDED.gate_summary,
                row_counts = EXCLUDED.row_counts,
                started_at = EXCLUDED.started_at,
                completed_at = EXCLUDED.completed_at
            """,
            (
                record.batch_id,
                record.domain_id,
                record.status,
                json.dumps(record.gate_summary, ensure_ascii=False),
                json.dumps({str(k): int(v) for k, v in record.row_counts.items()}, ensure_ascii=False),
                record.started_at,
                record.completed_at,
            ),
        )

    def get_batch_audit(self, batch_id: str) -> BatchAuditRecord | None:
        if not isinstance(batch_id, str) or not batch_id.strip():
            raise ValueError("batch_id must be a non-empty string")
        rows = self._executor.query(
            """
            SELECT batch_id, domain_id, status, gate_summary, row_counts, started_at, completed_at
            FROM control.etl_batch_audit
            WHERE batch_id = %s
            """,
            (batch_id,),
        )
        return self._map_batch_audit_row(rows[0]) if rows else None

    def list_batch_audits(
        self,
        domain_id: str,
        *,
        status: BatchAuditStatus | None = None,
        limit: int = 50,
    ) -> list[BatchAuditRecord]:
        validate_lake_identifier(domain_id, "domain_id")
        if limit <= 0:
            return []
        if status is not None:
            rows = self._executor.query(
                """
                SELECT batch_id, domain_id, status, gate_summary, row_counts, started_at, completed_at
                FROM control.etl_batch_audit
                WHERE domain_id = %s AND status = %s
                ORDER BY started_at DESC, batch_id DESC
                LIMIT %s
                """,
                (domain_id, status, int(limit)),
            )
        else:
            rows = self._executor.query(
                """
                SELECT batch_id, domain_id, status, gate_summary, row_counts, started_at, completed_at
                FROM control.etl_batch_audit
                WHERE domain_id = %s
                ORDER BY started_at DESC, batch_id DESC
                LIMIT %s
                """,
                (domain_id, int(limit)),
            )
        return [self._map_batch_audit_row(r) for r in rows]


_REQUIRED_PG_CONTROL_PLANE_TABLES: tuple[str, ...] = (
    "control.data_release_pointer",
    "control.lake_release_version",
    "control.data_release_pointer_history",
    "control.etl_batch_audit",
)


_SENSITIVE_PG_QUERY_KEYS = frozenset({"password", "pass", "pwd", "sslpassword", "token", "secret"})


def _redact_pg_query_params(raw_query: str) -> str:
    if not raw_query:
        return ""
    redacted_parts: list[str] = []
    for part in raw_query.split("&"):
        if "=" in part:
            k, v = part.split("=", 1)
            if k.strip().lower() in _SENSITIVE_PG_QUERY_KEYS:
                redacted_parts.append(f"{k}=***")
            else:
                redacted_parts.append(f"{k}={v}")
        else:
            redacted_parts.append(part)
    return "&".join(redacted_parts)


def _extract_pg_secrets(raw_url: str) -> list[str]:
    secrets: list[str] = []
    try:
        parsed = urlparse(raw_url)
        if parsed.password:
            secrets.append(parsed.password)
        for part in (parsed.query or "").split("&"):
            if "=" in part:
                k, v = part.split("=", 1)
                if k.strip().lower() in _SENSITIVE_PG_QUERY_KEYS and v:
                    secrets.append(v)
    except Exception:
        pass
    return secrets


def redact_postgres_url(raw_url: str) -> str:
    """Mask username/password credentials (including query secrets and '@' passwords) in a PostgreSQL DSN."""
    try:
        parsed = urlparse(raw_url)
        if not parsed.hostname:
            return "[REDACTED_PG_URL]"
        host = parsed.hostname
        formatted_host = f"[{host}]" if ":" in host else host
        try:
            port = parsed.port
        except ValueError:
            return "[REDACTED_PG_URL]"
        host_port = f"{formatted_host}:{port}" if port else formatted_host
        if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
            netloc = f"***:***@{host_port}"
        else:
            netloc = host_port
        redacted_query = _redact_pg_query_params(parsed.query)
        return urlunparse((parsed.scheme, netloc, parsed.path, parsed.params, redacted_query, ""))
    except Exception:
        return "[REDACTED_PG_URL]"


def _validate_postgres_url(raw_url: str) -> str:
    url = raw_url.strip()
    parsed = urlparse(url)
    if parsed.scheme not in ("postgres", "postgresql") or not parsed.hostname:
        raise ControlPlanePointerError(
            "Invalid CONTROL_PLANE_PG_URL: expected a valid postgres:// or postgresql:// URL"
        )
    return url


def _default_pg_connect(dsn: str, *, connect_timeout: int = 10) -> Any:
    for mod_name in ("psycopg", "psycopg2"):
        try:
            mod = importlib.import_module(mod_name)
        except ImportError:
            continue
        connect_fn = getattr(mod, "connect", None)
        if callable(connect_fn):
            if "connect_timeout=" in dsn:
                return connect_fn(dsn)
            try:
                return connect_fn(dsn, connect_timeout=connect_timeout)
            except TypeError:
                return connect_fn(dsn)
    raise ControlPlanePointerError(
        "CONTROL_PLANE_DRIVER=postgres requires Python driver 'psycopg' (v3, e.g. psycopg[binary]) "
        "or 'psycopg2' to be installed (or an injected PostgresControlPlanePointerStore)"
    )


class PsycopgSqlExecutor:
    """Thread-safe PgSqlExecutor backed by psycopg (v3) or psycopg2 DB-API connections."""

    def __init__(
        self,
        dsn: str,
        *,
        connect_fn: Callable[[str], Any] | None = None,
    ) -> None:
        self._dsn = _validate_postgres_url(dsn)
        self._connect_fn = connect_fn or _default_pg_connect
        self._lock = threading.RLock()
        self._conn: Any | None = None
        self._in_tx = False

    def __repr__(self) -> str:
        return f"PsycopgSqlExecutor(dsn={redact_postgres_url(self._dsn)!r})"

    def _sanitize_error_text(self, message: str) -> str:
        redacted = message.replace(self._dsn, redact_postgres_url(self._dsn))
        for secret in _extract_pg_secrets(self._dsn):
            if secret:
                redacted = redacted.replace(secret, "***")
        return redacted

    def _ensure_conn(self) -> Any:
        if self._conn is None or getattr(self._conn, "closed", False):
            try:
                conn = self._connect_fn(self._dsn)
            except ControlPlanePointerError:
                raise
            except Exception as exc:
                safe_err = self._sanitize_error_text(str(exc))
                raise ControlPlanePointerError(
                    f"Failed to connect to PostgreSQL control plane ({redact_postgres_url(self._dsn)}): {safe_err}"
                ) from None
            try:
                conn.autocommit = False
            except Exception:
                pass
            self._conn = conn
        return self._conn

    def _execute_cursor(self, conn: Any, sql: str, params: Sequence[Any]) -> list[dict[str, Any]]:
        cur = conn.cursor()
        try:
            if params:
                cur.execute(sql, tuple(params))
            else:
                cur.execute(sql)
            description = getattr(cur, "description", None)
            if not description:
                return []
            col_names = [str(col[0]) for col in description]
            fetched = cur.fetchall()
            out: list[dict[str, Any]] = []
            for row in fetched:
                if isinstance(row, Mapping):
                    out.append(dict(row))
                else:
                    out.append({col_names[idx]: row[idx] for idx in range(len(col_names))})
            return out
        finally:
            try:
                cur.close()
            except Exception:
                pass

    def _discard_conn(self) -> None:
        conn = self._conn
        self._conn = None
        self._in_tx = False
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    def query(self, sql: str, params: Sequence[Any] = ()) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._ensure_conn()
            normalized = sql.strip().rstrip(";").strip().upper()
            if normalized == "BEGIN":
                self._in_tx = True
                return []
            if normalized == "COMMIT":
                try:
                    conn.commit()
                    return []
                except Exception:
                    try:
                        conn.rollback()
                    except Exception:
                        self._discard_conn()
                    raise
                finally:
                    self._in_tx = False
            if normalized == "ROLLBACK":
                try:
                    conn.rollback()
                    return []
                except Exception:
                    self._discard_conn()
                    raise
                finally:
                    self._in_tx = False
            try:
                rows = self._execute_cursor(conn, sql, params)
                if not self._in_tx:
                    conn.commit()
                return rows
            except Exception:
                if not self._in_tx:
                    try:
                        conn.rollback()
                    except Exception:
                        self._discard_conn()
                raise

    def with_transaction(self, fn: Callable[[PgSqlExecutor], _T]) -> _T:
        with self._lock:
            conn = self._ensure_conn()
            prev_in_tx = self._in_tx
            self._in_tx = True
            try:
                result = fn(self)
                if not prev_in_tx:
                    conn.commit()
                return result
            except Exception:
                if not prev_in_tx:
                    try:
                        conn.rollback()
                    except Exception:
                        self._discard_conn()
                raise
            finally:
                self._in_tx = prev_in_tx

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                finally:
                    self._conn = None
                    self._in_tx = False


def verify_postgres_pointer_store_readiness(executor: PgSqlExecutor) -> dict[str, Any]:
    """Verify PostgreSQL connectivity and required control-plane pointer/audit tables."""
    executor.query("SELECT 1 AS ok", ())
    missing: list[str] = []
    for table_name in _REQUIRED_PG_CONTROL_PLANE_TABLES:
        rows = executor.query("SELECT to_regclass(%s) AS rel", (table_name,))
        if not rows or not rows[0].get("rel"):
            missing.append(table_name)
    if missing:
        raise ControlPlanePointerError(
            f"PostgreSQL control-plane schema is not ready (missing tables: {', '.join(missing)}). "
            "Apply db/migrations/*.sql first."
        )
    return {"ready": True, "checked_tables": list(_REQUIRED_PG_CONTROL_PLANE_TABLES)}


def build_control_plane_pointer_store_from_env(
    env: Mapping[str, str],
    *,
    lake_root: Path,
    connect_fn: Callable[[str], Any] | None = None,
    verify_readiness: bool = True,
) -> ControlPlanePointerStore:
    """Resolve ControlPlanePointerStore from environment (memory/file vs real PostgreSQL)."""
    cp_driver = (env.get("CONTROL_PLANE_DRIVER") or "memory").strip().lower() or "memory"
    if cp_driver == "postgres":
        pg_url = (env.get("CONTROL_PLANE_PG_URL") or env.get("DATABASE_URL") or "").strip()
        if not pg_url:
            raise ControlPlanePointerError(
                "CONTROL_PLANE_DRIVER=postgres requires CONTROL_PLANE_PG_URL or DATABASE_URL "
                "(or an injected PostgresControlPlanePointerStore); "
                "refusing silent local-file fallback to prevent split-brain"
            )
        executor = PsycopgSqlExecutor(pg_url, connect_fn=connect_fn)
        if verify_readiness:
            try:
                verify_postgres_pointer_store_readiness(executor)
            except Exception:
                executor.close()
                raise
        return PostgresControlPlanePointerStore(executor)
    if cp_driver in ("memory", "file"):
        return FileControlPlanePointerStore(lake_root)
    raise ControlPlanePointerError(
        f"Unsupported CONTROL_PLANE_DRIVER {cp_driver!r}; expected 'memory', 'file', or 'postgres'"
    )
