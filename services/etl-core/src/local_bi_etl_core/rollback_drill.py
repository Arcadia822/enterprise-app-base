"""Generic <=1s immutable release-pointer rollback drill engine and receipt store."""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import math
import os
import re
import stat
import threading
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from .alerts import sanitize_sensitive_text
from .control_plane import (
    ControlPlanePointerError,
    ControlPlanePointerStore,
    PointerNotFoundError,
    _atomic_write_json,
    validate_lake_identifier,
)
from .edge_signature import sanitize_signed_url
from .object_storage import ObjectStorageAdapter, ObjectStorageError
from .publisher import LakePublisher

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
DEFAULT_ROLLBACK_SLA_MS = 1000.0
MIN_ROLLBACK_SLA_MS = 10.0
MAX_ROLLBACK_SLA_MS = 60000.0
MAX_STORED_DRILL_RECEIPTS = 50
MAX_DRILL_FILE_BYTES = 5 * 1024 * 1024
MAX_REASON_LENGTH = 512
ActorScope = Literal["system", "admin"]

_WEBHOOK_URL_RE = re.compile(
    r"https?://[^\s\"'<>]*(?:webhook|hook|bot)[^\s\"'<>]*",
    re.IGNORECASE,
)
_URL_USERINFO_RE = re.compile(
    r"(https?|postgres(?:ql)?|redis)://[^/\s@]+@",
    re.IGNORECASE,
)
_BEARER_RE = re.compile(r"\bBearer\s+[^\s\"',;]+", re.IGNORECASE)
_SECRET_KV_RE = re.compile(
    r"(^|[^A-Za-z0-9])([A-Za-z0-9_-]*(?:secret|token|password|passwd|api[_-]?key|signing[_-]?key|access[_-]?key|webhook(?:_url)?|credential|authorization|cookie|sig))([\"']?\s*[:=]\s*[\"']?)([^\s\"'&<>,}]+)",
    re.IGNORECASE,
)
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")


class _CorruptDrillStoreError(ValueError):
    """Internal marker for corrupt JSON/schema in historical drill store."""


def _validate_sla_ms(sla_ms: float) -> float:
    if isinstance(sla_ms, bool) or not isinstance(sla_ms, (int, float)):
        raise ValueError(f"sla_ms must be a finite number in [{MIN_ROLLBACK_SLA_MS}, {MAX_ROLLBACK_SLA_MS}]")
    value = float(sla_ms)
    if not math.isfinite(value) or value < MIN_ROLLBACK_SLA_MS or value > MAX_ROLLBACK_SLA_MS:
        raise ValueError(
            f"sla_ms must be between {MIN_ROLLBACK_SLA_MS} and {MAX_ROLLBACK_SLA_MS}, got {sla_ms!r}"
        )
    return value


def _derive_actor_scope(
    switched_by: str,
    actor_scope: ActorScope | None = None,
) -> ActorScope:
    if actor_scope is not None:
        if actor_scope not in ("system", "admin"):
            raise ValueError(f"Unsupported actor_scope: {actor_scope!r}")
        return actor_scope
    cleaned = (switched_by or "").strip().upper()
    if cleaned in ("", "SYSTEM", "AUTO", "SCHEDULER", "ETL_SYSTEM"):
        return "system"
    return "admin"


def _sanitize_reason(reason: str) -> str:
    cleaned = sanitize_signed_url(sanitize_sensitive_text(str(reason or "")))
    cleaned = _WEBHOOK_URL_RE.sub("[REDACTED_WEBHOOK]", cleaned)
    cleaned = _URL_USERINFO_RE.sub(r"\1://[REDACTED_CREDENTIALS]@", cleaned)
    cleaned = _BEARER_RE.sub("Bearer [REDACTED_TOKEN]", cleaned)
    cleaned = _SECRET_KV_RE.sub(r"\1\2\3[REDACTED]", cleaned)
    cleaned = _EMAIL_RE.sub("[REDACTED_EMAIL]", cleaned)
    if len(cleaned) > MAX_REASON_LENGTH:
        cleaned = cleaned[:MAX_REASON_LENGTH]
    return cleaned


def _parse_iso_timestamp(value: str) -> float:
    cleaned = str(value or "").strip()
    if not cleaned:
        return 0.0
    if cleaned.endswith("Z"):
        cleaned = f"{cleaned[:-1]}+00:00"
    try:
        return dt.datetime.fromisoformat(cleaned).timestamp()
    except ValueError:
        return 0.0


def _pick_field(
    raw: Mapping[str, Any],
    camel_key: str,
    snake_key: str,
    default: Any = None,
) -> Any:
    if camel_key in raw:
        return raw[camel_key]
    if snake_key in raw:
        return raw[snake_key]
    return default


@dataclass(frozen=True)
class RollbackDrillReceipt:
    """Structured <=1s release-pointer rollback drill receipt compatible with TS contracts."""

    drill_id: str
    domain_id: str
    ok: bool
    dry_run: bool
    mutated: bool
    from_version: str
    to_version: str
    active_version_after: str
    previous_version_after: str | None
    pointer_revision_after: int | None
    elapsed_ms: float
    sla_ms: float
    within_sla: bool
    immutable_artifacts_intact: bool
    from_manifest_sha256: str | None
    to_manifest_sha256: str | None
    verified_artifacts: int
    reason: str
    executed_at: str
    actor_scope: ActorScope

    def __post_init__(self) -> None:
        if self.actor_scope not in ("system", "admin"):
            raise ValueError(f"Unsupported actor_scope: {self.actor_scope!r}")
        if not math.isfinite(float(self.elapsed_ms)) or float(self.elapsed_ms) < 0.0:
            raise ValueError(f"elapsed_ms must be finite >= 0, got {self.elapsed_ms!r}")
        if not math.isfinite(float(self.sla_ms)) or float(self.sla_ms) <= 0.0:
            raise ValueError(f"sla_ms must be finite > 0, got {self.sla_ms!r}")

    def to_dict(self) -> dict[str, Any]:
        """Serialize into camelCase JSON matching packages/contracts/src/observability.ts."""
        return {
            "drillId": self.drill_id,
            "domainId": self.domain_id,
            "ok": bool(self.ok),
            "dryRun": bool(self.dry_run),
            "mutated": bool(self.mutated),
            "fromVersion": self.from_version,
            "toVersion": self.to_version,
            "activeVersionAfter": self.active_version_after,
            "previousVersionAfter": self.previous_version_after,
            "pointerRevisionAfter": self.pointer_revision_after,
            "elapsedMs": float(self.elapsed_ms),
            "slaMs": float(self.sla_ms),
            "withinSla": bool(self.within_sla),
            "immutableArtifactsIntact": bool(self.immutable_artifacts_intact),
            "fromManifestSha256": self.from_manifest_sha256,
            "toManifestSha256": self.to_manifest_sha256,
            "verifiedArtifacts": int(self.verified_artifacts),
            "reason": self.reason,
            "executedAt": self.executed_at,
            "actorScope": self.actor_scope,
        }

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> RollbackDrillReceipt:
        """Deserialize from either camelCase (TS/API) or snake_case JSON payloads."""
        if not isinstance(raw, Mapping):
            raise ValueError("RollbackDrillReceipt payload must be a JSON object")

        drill_id = str(_pick_field(raw, "drillId", "drill_id", "") or "").strip()
        domain_id = str(_pick_field(raw, "domainId", "domain_id", "") or "").strip()
        from_version = str(_pick_field(raw, "fromVersion", "from_version", "") or "").strip()
        to_version = str(_pick_field(raw, "toVersion", "to_version", "") or "").strip()
        active_after = str(
            _pick_field(raw, "activeVersionAfter", "active_version_after", "") or ""
        ).strip()
        executed_at = str(_pick_field(raw, "executedAt", "executed_at", "") or "").strip()

        if not drill_id or not domain_id or not from_version or not to_version or not active_after or not executed_at:
            raise ValueError("RollbackDrillReceipt missing required identifier or timestamp fields")

        prev_raw = _pick_field(raw, "previousVersionAfter", "previous_version_after", None)
        previous_version_after = str(prev_raw) if prev_raw is not None else None

        rev_raw = _pick_field(raw, "pointerRevisionAfter", "pointer_revision_after", None)
        if rev_raw is None:
            pointer_revision_after: int | None = None
        elif isinstance(rev_raw, bool):
            raise ValueError("pointerRevisionAfter must be an integer or null")
        else:
            pointer_revision_after = int(rev_raw)

        from_sha_raw = _pick_field(raw, "fromManifestSha256", "from_manifest_sha256", None)
        from_manifest_sha256 = str(from_sha_raw) if from_sha_raw is not None else None

        to_sha_raw = _pick_field(raw, "toManifestSha256", "to_manifest_sha256", None)
        to_manifest_sha256 = str(to_sha_raw) if to_sha_raw is not None else None

        scope_raw = str(_pick_field(raw, "actorScope", "actor_scope", "system") or "system").strip()
        if scope_raw == "system":
            actor_scope: ActorScope = "system"
        elif scope_raw == "admin":
            actor_scope = "admin"
        else:
            raise ValueError(f"Unsupported actorScope in RollbackDrillReceipt: {scope_raw!r}")

        return cls(
            drill_id=drill_id,
            domain_id=domain_id,
            ok=bool(_pick_field(raw, "ok", "ok", False)),
            dry_run=bool(_pick_field(raw, "dryRun", "dry_run", False)),
            mutated=bool(_pick_field(raw, "mutated", "mutated", False)),
            from_version=from_version,
            to_version=to_version,
            active_version_after=active_after,
            previous_version_after=previous_version_after,
            pointer_revision_after=pointer_revision_after,
            elapsed_ms=float(_pick_field(raw, "elapsedMs", "elapsed_ms", 0.0)),
            sla_ms=float(_pick_field(raw, "slaMs", "sla_ms", DEFAULT_ROLLBACK_SLA_MS)),
            within_sla=bool(_pick_field(raw, "withinSla", "within_sla", False)),
            immutable_artifacts_intact=bool(
                _pick_field(raw, "immutableArtifactsIntact", "immutable_artifacts_intact", False)
            ),
            from_manifest_sha256=from_manifest_sha256,
            to_manifest_sha256=to_manifest_sha256,
            verified_artifacts=int(_pick_field(raw, "verifiedArtifacts", "verified_artifacts", 0)),
            reason=str(_pick_field(raw, "reason", "reason", "") or ""),
            executed_at=executed_at,
            actor_scope=actor_scope,
        )


class RollbackDrillStore:
    """Atomic filesystem drill receipt store at `<lake_root>/_control/rollback-drills/<domain_id>.json`."""

    def __init__(
        self,
        lake_root: Path,
        *,
        max_entries: int = MAX_STORED_DRILL_RECEIPTS,
        now_fn: Callable[[], float] | None = None,
    ) -> None:
        if isinstance(max_entries, bool) or not isinstance(max_entries, int) or max_entries < 1:
            raise ValueError("max_entries must be an integer >= 1")
        self._lake_root = Path(lake_root)
        self._max_entries = max_entries
        self._now_fn = now_fn
        self._lock = threading.RLock()

    def drills_path(self, domain_id: str) -> Path:
        """Return confined path `<lake_root>/_control/rollback-drills/<domain_id>.json`."""
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        if self._lake_root.is_symlink():
            raise ValueError(f"Symlink not allowed for lake_root: {self._lake_root}")
        root_resolved = self._lake_root.resolve()
        cur = self._lake_root
        for part in ("_control", "rollback-drills", f"{clean_domain}.json"):
            cur = cur / part
            if cur.is_symlink():
                raise ValueError(f"Symlink not allowed in rollback drill path: {cur}")
        cur.resolve().relative_to(root_resolved)
        return cur

    def _read_all_unlocked(self, path: Path) -> list[RollbackDrillReceipt]:
        try:
            st = os.lstat(path)
        except FileNotFoundError:
            return []
        if stat.S_ISLNK(st.st_mode):
            raise ValueError(f"Symlink not allowed in rollback drill path: {path}")
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"Rollback drill path is not a regular file: {path}")
        if st.st_size > MAX_DRILL_FILE_BYTES:
            raise ValueError(
                f"Rollback drill store exceeds max file size ({st.st_size} > {MAX_DRILL_FILE_BYTES} bytes): {path}"
            )
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise _CorruptDrillStoreError(f"Corrupted rollback drill JSON in {path}: {exc}") from exc
        if isinstance(raw, Mapping):
            items = raw.get("drills", [])
        elif isinstance(raw, list):
            items = raw
        else:
            raise _CorruptDrillStoreError(f"Corrupted rollback drill store: {path}")
        if not isinstance(items, list):
            raise _CorruptDrillStoreError(f"Corrupted rollback drill store drills list: {path}")
        try:
            receipts = [RollbackDrillReceipt.from_dict(item) for item in items]
        except (ValueError, KeyError, TypeError) as exc:
            raise _CorruptDrillStoreError(f"Corrupted rollback drill entry in {path}: {exc}") from exc
        receipts.sort(key=lambda r: _parse_iso_timestamp(r.executed_at), reverse=True)
        return receipts

    def list_drills(self, domain_id: str, limit: int = 20) -> list[RollbackDrillReceipt]:
        """List stored rollback drill receipts newest-first without mutating disk."""
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        if isinstance(limit, bool) or not isinstance(limit, int) or limit <= 0:
            return []
        with self._lock:
            path = self.drills_path(clean_domain)
            return self._read_all_unlocked(path)[:limit]

    def latest_drill(self, domain_id: str) -> RollbackDrillReceipt | None:
        """Return the most recent drill receipt for a domain, or None."""
        drills = self.list_drills(domain_id, limit=1)
        return drills[0] if drills else None

    def append_drill(
        self,
        receipt: RollbackDrillReceipt,
        *,
        max_entries: int | None = None,
    ) -> Path:
        """Atomically append a rollback drill receipt into the domain envelope JSON."""
        clean_domain = validate_lake_identifier(receipt.domain_id, "domain_id")
        cap = self._max_entries if max_entries is None else max_entries
        if isinstance(cap, bool) or not isinstance(cap, int) or cap < 1:
            raise ValueError("max_entries must be an integer >= 1")
        now_iso = (
            dt.datetime.now(TZ_UTC8).isoformat()
            if self._now_fn is None
            else dt.datetime.fromtimestamp(self._now_fn(), TZ_UTC8).isoformat()
        )
        with self._lock:
            path = self.drills_path(clean_domain)
            try:
                existing = [r for r in self._read_all_unlocked(path) if r.drill_id != receipt.drill_id]
            except _CorruptDrillStoreError:
                existing = []
            combined = [receipt, *existing]
            combined.sort(key=lambda r: _parse_iso_timestamp(r.executed_at), reverse=True)
            trimmed = combined[:cap]
            envelope = {
                "schemaVersion": 1,
                "domainId": clean_domain,
                "updatedAt": now_iso,
                "drills": [item.to_dict() for item in trimmed],
            }
            _atomic_write_json(path, envelope)
        return path


class RollbackDrillEngine:
    """Measures and executes fail-closed <=1s immutable release-pointer rollback drills."""

    def __init__(
        self,
        storage: ObjectStorageAdapter,
        pointer_store: ControlPlanePointerStore | None = None,
        *,
        lake_root: Path | None = None,
        drill_store: RollbackDrillStore | None = None,
        publisher: LakePublisher | None = None,
        now_fn: Callable[[], float] | None = None,
    ) -> None:
        self._storage = storage
        self._pointer_store = pointer_store
        self._publisher = publisher if publisher is not None else LakePublisher(storage, pointer_store)
        self._drill_store = (
            drill_store
            if drill_store is not None
            else (RollbackDrillStore(lake_root, now_fn=now_fn) if lake_root is not None else None)
        )
        self._now_fn = now_fn

    def _read_current_pointer(self, domain_id: str) -> dict[str, Any] | None:
        if self._pointer_store is not None:
            rec = self._pointer_store.get_release_pointer(domain_id)
            if rec is not None:
                from .control_plane import pointer_record_to_json_dict

                return pointer_record_to_json_dict(rec)
        pkey = f"{domain_id}/current-pointer.json"
        if self._storage.head_object(pkey) is None:
            return None
        raw = json.loads(self._storage.get_object(pkey).decode("utf-8"))
        return dict(raw) if isinstance(raw, dict) else None

    def _verify_target_or_fail(
        self,
        domain_id: str,
        target_version: str,
        *,
        verify_bytes: bool,
    ) -> tuple[str, int]:
        try:
            report = self._publisher.verify_published_version(
                domain_id,
                target_version,
                verify_bytes=verify_bytes,
            )
        except (AttributeError, KeyError, TypeError, json.JSONDecodeError) as exc:
            raise ObjectStorageError(
                f"Malformed release manifest for {domain_id}@{target_version}: {exc}"
            ) from exc
        if not report.verified:
            raise ObjectStorageError(f"Release verification failed for {domain_id}@{target_version}")
        return report.manifest_sha256, int(report.artifact_count)

    def run_drill(
        self,
        domain_id: str,
        target_version: str | None = None,
        *,
        dry_run: bool = False,
        sla_ms: float = DEFAULT_ROLLBACK_SLA_MS,
        verify_bytes: bool = False,
        switched_by: str = "OPS_CLI",
        reason: str = "rollback-drill",
        actor_scope: ActorScope | None = None,
    ) -> RollbackDrillReceipt:
        """Execute a dry-run or live <=1s rollback drill and return a RollbackDrillReceipt."""
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        eff_sla_ms = _validate_sla_ms(sla_ms)
        eff_actor_scope = _derive_actor_scope(switched_by, actor_scope)
        clean_reason = _sanitize_reason(reason)

        t0 = time.perf_counter()

        current = self._read_current_pointer(clean_domain)
        if current is None:
            raise PointerNotFoundError(f"No active release pointer found for domain {clean_domain!r}")

        raw_from = str(current.get("activeVersion") or "").strip()
        if not raw_from or raw_from == "uninitialized":
            raise PointerNotFoundError(f"Active release pointer is uninitialized for domain {clean_domain!r}")
        from_version = validate_lake_identifier(raw_from, "active_version")

        raw_target = (
            target_version.strip()
            if isinstance(target_version, str) and target_version.strip()
            else current.get("previousVersion")
        )
        if not raw_target or str(raw_target).strip() == "uninitialized":
            raise PointerNotFoundError(
                f"No target_version or previousVersion available for rollback on {clean_domain!r}"
            )
        to_version = validate_lake_identifier(str(raw_target).strip(), "target_version")

        if to_version == from_version:
            raise ValueError(
                f"Target rollback version {to_version!r} equals current activeVersion for domain {clean_domain!r}"
            )

        to_manifest_sha256, verified_artifacts = self._verify_target_or_fail(
            clean_domain,
            to_version,
            verify_bytes=verify_bytes,
        )

        from_mkey = f"{clean_domain}/lake/v={from_version}/release-manifest.json"
        from_manifest_sha256: str | None = None
        if self._storage.head_object(from_mkey) is not None:
            from_manifest_bytes = self._storage.get_object(from_mkey)
            from_manifest_sha256 = hashlib.sha256(from_manifest_bytes).hexdigest()

        executed_at = (
            dt.datetime.now(TZ_UTC8).isoformat()
            if self._now_fn is None
            else dt.datetime.fromtimestamp(self._now_fn(), TZ_UTC8).isoformat()
        )
        drill_id = f"drill-{uuid.uuid4().hex[:12]}"

        if dry_run:
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            prev_after = current.get("previousVersion")
            rev_raw = current.get("pointerRevision")
            return RollbackDrillReceipt(
                drill_id=drill_id,
                domain_id=clean_domain,
                ok=True,
                dry_run=True,
                mutated=False,
                from_version=from_version,
                to_version=to_version,
                active_version_after=from_version,
                previous_version_after=str(prev_after) if prev_after is not None else None,
                pointer_revision_after=int(rev_raw) if rev_raw is not None else None,
                elapsed_ms=elapsed_ms,
                sla_ms=eff_sla_ms,
                within_sla=(elapsed_ms <= eff_sla_ms),
                immutable_artifacts_intact=True,
                from_manifest_sha256=from_manifest_sha256,
                to_manifest_sha256=to_manifest_sha256,
                verified_artifacts=verified_artifacts,
                reason=clean_reason,
                executed_at=executed_at,
                actor_scope=eff_actor_scope,
            )

        ptr_after = self._publisher.rollback_version(
            clean_domain,
            to_version,
            dry_run=False,
            switched_by=switched_by,
            reason=clean_reason,
        )

        readback = self._read_current_pointer(clean_domain)
        if readback is None or readback.get("activeVersion") != to_version:
            actual_ver = readback.get("activeVersion") if readback else None
            raise ControlPlanePointerError(
                f"Pointer read-back mismatch after rollback for {clean_domain!r}: "
                f"expected {to_version!r}, got {actual_ver!r}"
            )

        to_intact = False
        try:
            to_after_sha, verified_after = self._verify_target_or_fail(
                clean_domain,
                to_version,
                verify_bytes=verify_bytes,
            )
            to_intact = to_after_sha == to_manifest_sha256
            verified_artifacts = verified_after
        except Exception:
            to_intact = False

        from_intact = True
        if from_manifest_sha256 is not None:
            try:
                from_after_bytes = self._storage.get_object(from_mkey)
                from_after_sha = hashlib.sha256(from_after_bytes).hexdigest()
                from_after_verify = self._publisher.verify_published_version(
                    clean_domain,
                    from_version,
                    verify_bytes=verify_bytes,
                )
                from_intact = bool(
                    from_after_verify.verified
                    and from_after_sha == from_manifest_sha256
                    and from_after_verify.manifest_sha256 == from_manifest_sha256
                )
            except Exception:
                from_intact = False

        immutable_artifacts_intact = bool(to_intact and from_intact)
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        prev_after = readback.get("previousVersion")
        rev_raw = readback.get("pointerRevision") if readback.get("pointerRevision") is not None else ptr_after.get("pointerRevision")
        receipt = RollbackDrillReceipt(
            drill_id=drill_id,
            domain_id=clean_domain,
            ok=immutable_artifacts_intact,
            dry_run=False,
            mutated=True,
            from_version=from_version,
            to_version=to_version,
            active_version_after=str(readback["activeVersion"]),
            previous_version_after=str(prev_after) if prev_after is not None else None,
            pointer_revision_after=int(rev_raw) if rev_raw is not None else None,
            elapsed_ms=elapsed_ms,
            sla_ms=eff_sla_ms,
            within_sla=(elapsed_ms <= eff_sla_ms),
            immutable_artifacts_intact=immutable_artifacts_intact,
            from_manifest_sha256=from_manifest_sha256,
            to_manifest_sha256=to_manifest_sha256,
            verified_artifacts=verified_artifacts,
            reason=clean_reason,
            executed_at=executed_at,
            actor_scope=eff_actor_scope,
        )

        if self._drill_store is not None:
            self._drill_store.append_drill(receipt)

        return receipt


def run_rollback_drill(
    storage: ObjectStorageAdapter,
    domain_id: str,
    target_version: str | None = None,
    *,
    pointer_store: ControlPlanePointerStore | None = None,
    lake_root: Path | None = None,
    drill_store: RollbackDrillStore | None = None,
    dry_run: bool = False,
    sla_ms: float = DEFAULT_ROLLBACK_SLA_MS,
    verify_bytes: bool = False,
    switched_by: str = "OPS_CLI",
    reason: str = "rollback-drill",
    actor_scope: ActorScope | None = None,
    now_fn: Callable[[], float] | None = None,
) -> RollbackDrillReceipt:
    """Convenience wrapper to execute a <=1s release-pointer rollback drill."""
    engine = RollbackDrillEngine(
        storage,
        pointer_store,
        lake_root=lake_root,
        drill_store=drill_store,
        now_fn=now_fn,
    )
    return engine.run_drill(
        domain_id,
        target_version,
        dry_run=dry_run,
        sla_ms=sla_ms,
        verify_bytes=verify_bytes,
        switched_by=switched_by,
        reason=reason,
        actor_scope=actor_scope,
    )


__all__ = [
    "DEFAULT_ROLLBACK_SLA_MS",
    "MAX_ROLLBACK_SLA_MS",
    "MIN_ROLLBACK_SLA_MS",
    "ActorScope",
    "RollbackDrillEngine",
    "RollbackDrillReceipt",
    "RollbackDrillStore",
    "run_rollback_drill",
]
