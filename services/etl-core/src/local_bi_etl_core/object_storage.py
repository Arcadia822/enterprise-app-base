from __future__ import annotations

import datetime as dt
import hashlib
import hmac
import ipaddress
import os
import re
import tempfile
import time
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Literal, Mapping, Protocol, Sequence, runtime_checkable

from .runtime_kit import (
    AuthConfigurationError,
    HttpResponse,
    HttpTransport,
    UpstreamTransportError,
    UrllibHttpTransport,
    is_auth_configuration_error,
    is_upstream_transport_error,
    resolve_secret_from_env_or_op,
)

StorageDriver = Literal["local", "memory", "s3", "oss", "tos"]
AddressingStyle = Literal["auto", "virtual-hosted", "path"]
SigningProtocol = Literal["aws4", "oss4"]

_DRIVER_MAP: dict[str, StorageDriver] = {
    "local": "local",
    "memory": "memory",
    "s3": "s3",
    "oss": "oss",
    "tos": "tos",
}
_ADDRESSING_MAP: dict[str, AddressingStyle] = {
    "auto": "auto",
    "virtual-hosted": "virtual-hosted",
    "path": "path",
}
_SIGNING_PROTOCOL_MAP: dict[str, SigningProtocol] = {
    "aws4": "aws4",
    "oss4": "oss4",
}
_VALID_DRIVERS = frozenset(_DRIVER_MAP)
_VALID_ADDRESSING = frozenset(_ADDRESSING_MAP)
_VALID_SIGNING_PROTOCOLS = frozenset(_SIGNING_PROTOCOL_MAP)
_RETRYABLE_STATUSES = frozenset({429, 500, 502, 503, 504})
_VOLC_BYTEPLUS_DOMAIN_SUFFIXES = (
    ".volces.com",
    ".ivolces.com",
    ".bytepluses.com",
    ".bytepluses.com.cn",
)

_VIRTUAL_HOSTED_SUFFIXES = (
    ".aliyuncs.com",
    *_VOLC_BYTEPLUS_DOMAIN_SUFFIXES,
    ".amazonaws.com",
)


class ObjectStorageError(RuntimeError):
    """Base error for object storage operations."""


class ObjectStorageConfigError(ValueError):
    """Raised when object storage configuration or endpoint settings are invalid."""


class ObjectNotFoundError(ObjectStorageError):
    """Raised when a requested object key does not exist."""


class ObjectAlreadyExistsError(ObjectStorageError):
    """Raised when conditional creation fails because the object already exists."""


class UnsafeStorageKeyError(ValueError):
    """Raised when an object storage key or prefix violates path/key containment rules."""


@dataclass(frozen=True)
class ObjectHead:
    key: str
    byte_size: int
    sha256: str | None = None
    etag: str | None = None
    content_type: str | None = None
    last_modified: str | None = None


@dataclass(frozen=True)
class ObjectListItem:
    key: str
    byte_size: int
    etag: str | None = None
    last_modified: str | None = None


@dataclass(frozen=True)
class ObjectStorageConfig:
    driver: StorageDriver = "local"
    endpoint: str | None = None
    region: str | None = None
    bucket: str | None = None
    prefix: str = ""
    access_key_id: str | None = None
    secret_access_key: str | None = field(default=None, repr=False)
    session_token: str | None = field(default=None, repr=False)
    addressing_style: AddressingStyle = "auto"
    signing_protocol: SigningProtocol = "aws4"
    signing_service: str | None = None
    allow_insecure_http: bool = False
    root_dir: Path | None = None


@runtime_checkable
class ObjectStorageAdapter(Protocol):
    @property
    def backend_name(self) -> str: ...

    @property
    def bucket_name(self) -> str | None: ...

    @property
    def key_prefix(self) -> str: ...

    def head_object(self, key: str) -> ObjectHead | None: ...

    def get_object(self, key: str) -> bytes: ...

    def put_object(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        metadata: Mapping[str, str] | None = None,
        if_none_match: bool = False,
    ) -> ObjectHead: ...

    def list_objects(self, prefix: str = "", *, max_keys: int = 1000) -> list[ObjectListItem]: ...


_ENCODED_UNSAFE_RE = re.compile(r"%(?:[01][0-9a-f]|7f|2e|2f|5c)", re.IGNORECASE)
_S3_BUCKET_NAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9.-]{1,61})[a-z0-9]$")
_IPV4_LITERAL_RE = re.compile(r"^\d+(?:\.\d+){3}$")
_METADATA_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9._-]*$")


def _has_control_or_unsafe_chars(value: str) -> bool:
    if "\\" in value or "\0" in value:
        return True
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _validate_s3_bucket_name(raw_bucket: str | None) -> str:
    if not isinstance(raw_bucket, str):
        raise ObjectStorageConfigError("Object storage bucket must be a non-empty valid bucket name")
    bucket = raw_bucket.strip()
    if (
        len(bucket) < 3
        or len(bucket) > 63
        or not _S3_BUCKET_NAME_RE.fullmatch(bucket)
        or ".." in bucket
        or ".-" in bucket
        or "-." in bucket
        or _IPV4_LITERAL_RE.fullmatch(bucket)
    ):
        raise ObjectStorageConfigError(
            f"Invalid object storage bucket {raw_bucket!r}: must be a valid DNS-compliant bucket name "
            "(3-63 lowercase letters, digits, hyphens, or non-adjacent dots, not an IPv4 address)"
        )
    return bucket


def _normalize_and_validate_metadata(metadata: Mapping[str, str] | None) -> dict[str, str]:
    if not metadata:
        return {}
    validated: dict[str, str] = {}
    for mk, mv in metadata.items():
        clean_mk = str(mk).strip().lower()
        if not clean_mk or not _METADATA_KEY_RE.fullmatch(clean_mk):
            raise ObjectStorageConfigError(f"Invalid metadata header key: {mk!r}")
        raw_mv = str(mv)
        if _has_control_or_unsafe_chars(raw_mv):
            raise ObjectStorageConfigError(f"Invalid metadata header value for {clean_mk!r}")
        validated[clean_mk] = raw_mv.strip()
    return validated


def normalize_storage_key(key: str) -> str:
    """Validate and normalize an object key, rejecting traversal, control chars, and double slashes."""
    if not isinstance(key, str) or not key:
        raise UnsafeStorageKeyError("Storage key must be a non-empty string")
    if key != key.strip():
        raise UnsafeStorageKeyError("Storage key must not have leading or trailing whitespace")
    if key.startswith("/") or key.endswith("/"):
        raise UnsafeStorageKeyError(f"Storage key must not start or end with '/': {key!r}")
    if "//" in key:
        raise UnsafeStorageKeyError(f"Storage key must not contain '//': {key!r}")
    if _has_control_or_unsafe_chars(key):
        raise UnsafeStorageKeyError(f"Storage key contains forbidden control or backslash characters: {key!r}")
    if _ENCODED_UNSAFE_RE.search(key):
        raise UnsafeStorageKeyError(f"Storage key contains forbidden encoded traversal or control sequences: {key!r}")

    segments = key.split("/")
    for seg in segments:
        if not seg or seg in (".", ".."):
            raise UnsafeStorageKeyError(f"Unsafe path segment {seg!r} in storage key {key!r}")
        decoded = urllib.parse.unquote(seg)
        if _has_control_or_unsafe_chars(decoded) or "/" in decoded or decoded in (".", ".."):
            raise UnsafeStorageKeyError(f"Unsafe encoded segment {seg!r} in storage key {key!r}")
    return "/".join(segments)


def normalize_configured_prefix(prefix: str | None) -> str:
    """Normalize a configured OBJECT_STORAGE_PREFIX, stripping optional leading/trailing slashes."""
    if prefix is None:
        return ""
    if not isinstance(prefix, str):
        raise UnsafeStorageKeyError("Storage prefix must be a string")
    trimmed = prefix.strip().strip("/")
    if not trimmed:
        return ""
    return normalize_storage_key(trimmed)


def normalize_storage_prefix(prefix: str, *, allow_trailing_slash: bool = False) -> str:
    """Validate and normalize an optional object prefix."""
    if not isinstance(prefix, str):
        raise UnsafeStorageKeyError("Storage prefix must be a string")
    if prefix == "":
        return ""
    if prefix != prefix.strip():
        raise UnsafeStorageKeyError("Storage prefix must not have leading or trailing whitespace")
    if prefix.startswith("/"):
        raise UnsafeStorageKeyError(f"Storage prefix must not start with '/': {prefix!r}")
    if "//" in prefix:
        raise UnsafeStorageKeyError(f"Storage prefix must not contain '//': {prefix!r}")
    has_trailing = prefix.endswith("/")
    if has_trailing and not allow_trailing_slash:
        cleaned = prefix[:-1]
    elif has_trailing and allow_trailing_slash:
        cleaned = prefix[:-1]
    else:
        cleaned = prefix
    if not cleaned:
        raise UnsafeStorageKeyError(f"Invalid storage prefix: {prefix!r}")
    normalized = normalize_storage_key(cleaned)
    return f"{normalized}/" if (has_trailing and allow_trailing_slash) else normalized


def _join_key(prefix: str, key: str) -> str:
    clean_key = normalize_storage_key(key)
    if not prefix:
        return clean_key
    return f"{prefix}/{clean_key}"


def _strip_prefix(full_key: str, prefix: str) -> str:
    if not prefix:
        return full_key
    marker = f"{prefix}/"
    if full_key.startswith(marker):
        return full_key[len(marker) :]
    return full_key


def _utc_iso_now(wall_clock: Callable[[], float] | None = None) -> str:
    ts = wall_clock() if wall_clock is not None else time.time()
    return dt.datetime.fromtimestamp(ts, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass
class _MemoryObjectEntry:
    data: bytes
    head: ObjectHead
    metadata: dict[str, str]


class InMemoryObjectStorageAdapter:
    """Thread-unsafe deterministic in-memory ObjectStorageAdapter with fault-injection support."""

    def __init__(
        self,
        bucket: str = "memory-lake",
        prefix: str = "",
        fail_on_put: Callable[[str, int], Exception | None] | None = None,
    ) -> None:
        if not bucket or _has_control_or_unsafe_chars(bucket) or "/" in bucket:
            raise ObjectStorageConfigError(f"Invalid bucket name: {bucket!r}")
        self._bucket = bucket
        self._prefix = normalize_configured_prefix(prefix)
        self._fail_on_put = fail_on_put
        self._objects: dict[str, _MemoryObjectEntry] = {}
        self._put_count = 0

    @property
    def backend_name(self) -> str:
        return "memory"

    @property
    def bucket_name(self) -> str | None:
        return self._bucket

    @property
    def key_prefix(self) -> str:
        return self._prefix

    @property
    def put_call_count(self) -> int:
        return self._put_count

    def head_object(self, key: str) -> ObjectHead | None:
        full_key = _join_key(self._prefix, key)
        entry = self._objects.get(full_key)
        if entry is None:
            return None
        return ObjectHead(
            key=normalize_storage_key(key),
            byte_size=entry.head.byte_size,
            sha256=entry.head.sha256,
            etag=entry.head.etag,
            content_type=entry.head.content_type,
            last_modified=entry.head.last_modified,
        )

    def get_object(self, key: str) -> bytes:
        full_key = _join_key(self._prefix, key)
        entry = self._objects.get(full_key)
        if entry is None:
            raise ObjectNotFoundError(f"Object not found: {key}")
        return entry.data

    def put_object(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        metadata: Mapping[str, str] | None = None,
        if_none_match: bool = False,
    ) -> ObjectHead:
        rel_key = normalize_storage_key(key)
        full_key = _join_key(self._prefix, rel_key)
        self._put_count += 1
        if self._fail_on_put is not None:
            injected = self._fail_on_put(rel_key, self._put_count)
            if injected is not None:
                raise injected
        if if_none_match and full_key in self._objects:
            raise ObjectAlreadyExistsError(f"Object already exists: {rel_key}")

        payload = bytes(data)
        digest = hashlib.sha256(payload).hexdigest()
        validated_meta = _normalize_and_validate_metadata(metadata)
        validated_meta["sha256"] = digest
        head = ObjectHead(
            key=rel_key,
            byte_size=len(payload),
            sha256=digest,
            etag=f'"{digest}"',
            content_type=content_type,
            last_modified=_utc_iso_now(),
        )
        self._objects[full_key] = _MemoryObjectEntry(
            data=payload,
            head=head,
            metadata=validated_meta,
        )
        return head

    def list_objects(self, prefix: str = "", *, max_keys: int = 1000) -> list[ObjectListItem]:
        if max_keys <= 0:
            return []
        clean_sub = normalize_storage_prefix(prefix, allow_trailing_slash=True)
        full_prefix = f"{self._prefix}/{clean_sub}" if self._prefix and clean_sub else (self._prefix + "/" if self._prefix else clean_sub)
        items: list[ObjectListItem] = []
        for full_key in sorted(self._objects.keys()):
            if full_prefix and not full_key.startswith(full_prefix):
                continue
            entry = self._objects[full_key]
            items.append(
                ObjectListItem(
                    key=_strip_prefix(full_key, self._prefix),
                    byte_size=entry.head.byte_size,
                    etag=entry.head.etag,
                    last_modified=entry.head.last_modified,
                )
            )
            if len(items) >= max_keys:
                break
        return items


class LocalFilesystemObjectStorageAdapter:
    """Local filesystem ObjectStorageAdapter with symlink rejection and O_CREAT|O_EXCL immutability."""

    def __init__(self, root_dir: Path, *, prefix: str = "") -> None:
        self._root_dir = Path(root_dir)
        self._prefix = normalize_configured_prefix(prefix)

    @property
    def backend_name(self) -> str:
        return "local"

    @property
    def bucket_name(self) -> str | None:
        return None

    @property
    def key_prefix(self) -> str:
        return self._prefix

    def _base_dir(self) -> Path:
        return self._root_dir / self._prefix if self._prefix else self._root_dir

    def _assert_no_symlinks_on_path(self, target: Path, base: Path) -> None:
        cur = base
        if cur.exists() and cur.is_symlink():
            raise UnsafeStorageKeyError(f"Symlink rejected at base storage root: {cur}")
        rel = target.relative_to(base)
        for part in rel.parts:
            cur = cur / part
            if cur.exists() or cur.is_symlink():
                st = cur.lstat()
                if os.path.stat.S_ISLNK(st.st_mode):
                    raise UnsafeStorageKeyError(f"Symlink rejected in storage path: {cur}")

    def _resolve_target(self, key: str) -> tuple[str, Path, Path]:
        rel_key = normalize_storage_key(key)
        base = self._base_dir()
        target = base / rel_key
        self._assert_no_symlinks_on_path(target, base)
        resolved_base = base.resolve()
        resolved_parent = target.parent.resolve()
        try:
            resolved_parent.relative_to(resolved_base)
            if target.exists():
                target.resolve().relative_to(resolved_base)
        except ValueError as exc:
            raise UnsafeStorageKeyError(f"Storage key escapes base directory: {rel_key!r}") from exc
        return rel_key, base, target

    @staticmethod
    def _sha256_file(path: Path) -> str:
        h = hashlib.sha256()
        with path.open("rb") as fp:
            while True:
                chunk = fp.read(65536)
                if not chunk:
                    break
                h.update(chunk)
        return h.hexdigest()

    def head_object(self, key: str) -> ObjectHead | None:
        rel_key, _, target = self._resolve_target(key)
        if not target.exists():
            return None
        if target.is_dir():
            raise ObjectStorageError(f"Target key resolves to a directory: {rel_key}")
        st = target.lstat()
        if os.path.stat.S_ISLNK(st.st_mode):
            raise UnsafeStorageKeyError(f"Symlink rejected for key: {rel_key}")
        digest = self._sha256_file(target)
        mtime = dt.datetime.fromtimestamp(st.st_mtime, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        return ObjectHead(
            key=rel_key,
            byte_size=int(st.st_size),
            sha256=digest,
            etag=f'"{digest}"',
            content_type=None,
            last_modified=mtime,
        )

    def get_object(self, key: str) -> bytes:
        rel_key, _, target = self._resolve_target(key)
        if not target.exists():
            raise ObjectNotFoundError(f"Object not found: {rel_key}")
        st = target.lstat()
        if os.path.stat.S_ISLNK(st.st_mode):
            raise UnsafeStorageKeyError(f"Symlink rejected for key: {rel_key}")
        if target.is_dir():
            raise ObjectStorageError(f"Target key resolves to a directory: {rel_key}")
        return target.read_bytes()

    def put_object(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        metadata: Mapping[str, str] | None = None,
        if_none_match: bool = False,
    ) -> ObjectHead:
        _normalize_and_validate_metadata(metadata)
        rel_key, base, target = self._resolve_target(key)
        payload = bytes(data)

        cur = base
        cur.mkdir(parents=True, exist_ok=True)
        for part in target.relative_to(base).parts[:-1]:
            cur = cur / part
            if cur.is_symlink():
                raise UnsafeStorageKeyError(f"Symlink directory rejected: {cur}")
            cur.mkdir(exist_ok=True)
        self._assert_no_symlinks_on_path(target, base)

        if if_none_match:
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
            if hasattr(os, "O_NOFOLLOW"):
                flags |= os.O_NOFOLLOW
            try:
                fd = os.open(target, flags, 0o644)
            except FileExistsError as exc:
                raise ObjectAlreadyExistsError(f"Object already exists: {rel_key}") from exc
            try:
                with os.fdopen(fd, "wb") as fp:
                    fp.write(payload)
            except Exception:
                if target.exists():
                    target.unlink()
                raise
        else:
            fd, tmp_name = tempfile.mkstemp(prefix=".tmp_", dir=str(target.parent))
            try:
                with os.fdopen(fd, "wb") as fp:
                    fp.write(payload)
                os.replace(tmp_name, target)
            except Exception:
                if os.path.exists(tmp_name):
                    os.unlink(tmp_name)
                raise

        digest = hashlib.sha256(payload).hexdigest()
        st = target.lstat()
        mtime = dt.datetime.fromtimestamp(st.st_mtime, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        return ObjectHead(
            key=rel_key,
            byte_size=len(payload),
            sha256=digest,
            etag=f'"{digest}"',
            content_type=content_type,
            last_modified=mtime,
        )

    def list_objects(self, prefix: str = "", *, max_keys: int = 1000) -> list[ObjectListItem]:
        if max_keys <= 0:
            return []
        clean_sub = normalize_storage_prefix(prefix, allow_trailing_slash=True)
        base = self._base_dir()
        if not base.exists():
            return []
        if base.is_symlink():
            raise UnsafeStorageKeyError(f"Symlink rejected at base directory: {base}")

        items: list[ObjectListItem] = []
        for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
            dp = Path(dirpath)
            dirnames[:] = sorted(
                d for d in dirnames if not (dp / d).is_symlink() and not d.startswith(".tmp_")
            )
            for fname in sorted(filenames):
                if fname.startswith(".tmp_"):
                    continue
                fpath = dp / fname
                if fpath.is_symlink():
                    continue
                rel_key = fpath.relative_to(base).as_posix()
                if clean_sub and not rel_key.startswith(clean_sub):
                    continue
                st = fpath.lstat()
                mtime = dt.datetime.fromtimestamp(st.st_mtime, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                items.append(
                    ObjectListItem(
                        key=rel_key,
                        byte_size=int(st.st_size),
                        etag=None,
                        last_modified=mtime,
                    )
                )
        items.sort(key=lambda item: item.key)
        return items[:max_keys]


def _uri_encode(value: str, *, encode_slash: bool = True) -> str:
    safe = "-_.~" if encode_slash else "-_.~/"
    return urllib.parse.quote(value, safe=safe)


def _validate_endpoint_url(endpoint: str, *, allow_insecure_http: bool) -> urllib.parse.SplitResult:
    if not isinstance(endpoint, str) or not endpoint.strip():
        raise ObjectStorageConfigError("Object storage endpoint must be a non-empty URL")
    cleaned = endpoint.strip()
    if _has_control_or_unsafe_chars(cleaned) or any(ch.isspace() for ch in cleaned):
        raise ObjectStorageConfigError("Object storage endpoint must not contain whitespace, backslash, or control chars")
    if _ENCODED_UNSAFE_RE.search(cleaned):
        raise ObjectStorageConfigError(
            "Object storage endpoint must not contain encoded traversal or control sequences"
        )
    parsed = urllib.parse.urlsplit(cleaned)
    allowed_schemes = ("https", "http") if allow_insecure_http else ("https",)
    if (
        parsed.scheme not in allowed_schemes
        or not parsed.netloc
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or "@" in cleaned
        or "?" in cleaned
        or "#" in cleaned
        or parsed.query
        or parsed.fragment
    ):
        raise ObjectStorageConfigError(
            f"Invalid object storage endpoint {endpoint!r}: expected {'https/http' if allow_insecure_http else 'https'} without userinfo/query/fragment"
        )
    if parsed.path not in ("", "/"):
        if "//" in parsed.path:
            raise ObjectStorageConfigError("Object storage endpoint base path must not contain '//'")
        for seg in parsed.path.split("/"):
            if seg in (".", ".."):
                raise ObjectStorageConfigError("Object storage endpoint base path must not contain traversal segments")
    return parsed


def _format_endpoint_host(hostname: str) -> str:
    clean = hostname.strip().lower().strip("[]")
    if ":" in clean:
        return f"[{clean}]"
    return clean


def _infer_region_from_hostname(driver: StorageDriver, hostname: str) -> str | None:
    normalized = hostname.strip().lower().rstrip(".")
    if not normalized:
        return None
    first_label = normalized.split(".")[0]
    if driver == "oss":
        m = re.fullmatch(r"oss-([a-z]{2}-[a-z0-9-]+?)(?:-internal)?", first_label)
        return m.group(1) if m else None
    if driver == "tos":
        m = re.fullmatch(r"tos-s3-([a-z]{2}-[a-z0-9-]+)", first_label)
        return m.group(1) if m else None
    return None


def _resolve_required_region(
    driver: StorageDriver,
    configured_region: str | None,
    hostname: str = "",
) -> str:
    explicit = (configured_region or "").strip()
    if explicit:
        return explicit
    if driver in ("tos", "oss"):
        inferred = _infer_region_from_hostname(driver, hostname)
        if inferred:
            return inferred
        raise ObjectStorageConfigError(
            f"OBJECT_STORAGE_DRIVER={driver} requires explicit OBJECT_STORAGE_REGION "
            "when region cannot be inferred from endpoint hostname"
        )
    return "us-east-1"


def _is_ip_or_localhost(hostname: str) -> bool:
    lowered = hostname.lower()
    if lowered == "localhost" or lowered.endswith(".localhost"):
        return True
    try:
        ipaddress.ip_address(lowered)
        return True
    except ValueError:
        return False


def _is_tos_s3_hostname(hostname: str) -> bool:
    normalized = hostname.strip().lower().rstrip(".")
    if not normalized:
        return False
    return any(label == "tos-s3" or label.startswith("tos-s3-") for label in normalized.split("."))


def _is_native_tos_endpoint_hostname(hostname: str) -> bool:
    normalized = hostname.strip().lower().rstrip(".")
    if not normalized or _is_tos_s3_hostname(normalized):
        return False
    labels = normalized.split(".")
    if any(
        label == "tos" or (label.startswith("tos-") and label != "tos-s3" and not label.startswith("tos-s3-"))
        for label in labels
    ):
        return True
    return any(normalized.endswith(suffix) for suffix in _VOLC_BYTEPLUS_DOMAIN_SUFFIXES)


def _suggest_tos_s3_hostname(hostname: str) -> str:
    normalized = hostname.strip().lower().rstrip(".")
    if normalized.startswith("tos-") and not normalized.startswith(("tos-s3-", "tos-s3.")):
        return f"tos-s3-{normalized[len('tos-'):]}"
    if normalized.startswith("tos."):
        return f"tos-s3-<region>.{normalized[len('tos.'):]}"
    return f"tos-s3-<region>.{normalized}"


def _validate_tos_s3_compatibility(
    hostname: str,
    signing_protocol: SigningProtocol,
    signing_service: str,
) -> None:
    normalized_host = hostname.strip().lower().rstrip(".")
    if _is_native_tos_endpoint_hostname(normalized_host):
        suggested = _suggest_tos_s3_hostname(normalized_host)
        raise ObjectStorageConfigError(
            f'Unsupported native Volcengine/BytePlus TOS endpoint "{normalized_host}": '
            f'this adapter uses AWS SigV4 (service="s3") and S3 XML; '
            f'switch to the S3-compatible endpoint "{suggested}" (tos-s3-<region>.*) '
            f"with OBJECT_STORAGE_SIGNING_SERVICE=s3"
        )
    if signing_protocol == "aws4" and signing_service.strip().lower() == "tos":
        raise ObjectStorageConfigError(
            'Invalid OBJECT_STORAGE_SIGNING_SERVICE "tos" for aws4 signing: '
            'Volcengine/BytePlus S3-compatible endpoints (tos-s3-<region>.*) require signing_service="s3" '
            "(native TOS4-HMAC-SHA256 is not supported)"
        )


def _resolve_addressing_style(
    parsed_endpoint: urllib.parse.SplitResult,
    requested: AddressingStyle,
    driver: StorageDriver | None = None,
    bucket_name: str | None = None,
) -> Literal["virtual-hosted", "path"]:
    if requested in ("virtual-hosted", "path"):
        return requested
    if parsed_endpoint.scheme == "https" and bucket_name and "." in bucket_name:
        return "path"
    hostname = (parsed_endpoint.hostname or "").lower()
    port = parsed_endpoint.port
    default_port = 443 if parsed_endpoint.scheme == "https" else 80
    if port is not None and port != default_port:
        return "path"
    if _is_ip_or_localhost(hostname):
        return "path"
    if (
        driver == "tos"
        or hostname.startswith(("tos-s3-", "tos-s3."))
        or any(hostname.endswith(suffix) for suffix in _VIRTUAL_HOSTED_SUFFIXES)
    ):
        return "virtual-hosted"
    return "path"


@dataclass(frozen=True)
class SignedHttpRequest:
    method: str
    url: str
    headers: dict[str, str]
    canonical_request: str
    string_to_sign: str
    credential_scope: str
    signed_headers: str


class SigV4Signer:
    """Parameterized SigV4 signer supporting AWS4 (S3/TOS) and OSS4 (Aliyun OSS)."""

    def __init__(
        self,
        *,
        protocol: SigningProtocol,
        access_key_id: str,
        secret_access_key: str,
        region: str,
        service: str,
        session_token: str | None = None,
    ) -> None:
        if protocol not in _VALID_SIGNING_PROTOCOLS:
            raise ObjectStorageConfigError(f"Unsupported signing protocol: {protocol!r}")
        if not access_key_id or not secret_access_key:
            raise ObjectStorageConfigError("access_key_id and secret_access_key are required for SigV4 signing")
        self.protocol = protocol
        self.access_key_id = access_key_id
        self.secret_access_key = secret_access_key
        self.region = region
        self.service = service
        self.session_token = session_token

    @property
    def metadata_prefix(self) -> str:
        return "x-oss-meta-" if self.protocol == "oss4" else "x-amz-meta-"

    def __repr__(self) -> str:
        return (
            f"SigV4Signer(protocol={self.protocol!r}, region={self.region!r}, "
            f"service={self.service!r}, access_key_id='***', secret_access_key='***')"
        )

    def sign(
        self,
        *,
        method: str,
        scheme: str,
        host_header: str,
        request_path: str,
        canonical_uri: str,
        query_params: Sequence[tuple[str, str]] = (),
        headers: Mapping[str, str] | None = None,
        body: bytes = b"",
        timestamp: float,
    ) -> SignedHttpRequest:
        utc_dt = dt.datetime.fromtimestamp(timestamp, dt.timezone.utc)
        amz_date = utc_dt.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = utc_dt.strftime("%Y%m%d")
        payload_hash = hashlib.sha256(body).hexdigest()

        if self.protocol == "oss4":
            algorithm = "OSS4-HMAC-SHA256"
            key_prefix = "aliyun_v4"
            request_type = "aliyun_v4_request"
            date_hdr = "x-oss-date"
            hash_hdr = "x-oss-content-sha256"
            tok_hdr = "x-oss-security-token"
        else:
            algorithm = "AWS4-HMAC-SHA256"
            key_prefix = "AWS4"
            request_type = "aws4_request"
            date_hdr = "x-amz-date"
            hash_hdr = "x-amz-content-sha256"
            tok_hdr = "x-amz-security-token"

        norm_headers: dict[str, str] = {}
        for k, v in (headers or {}).items():
            lk = str(k).strip().lower()
            nv = " ".join(str(v).strip().split())
            if lk:
                norm_headers[lk] = nv
        norm_headers["host"] = host_header.lower()
        norm_headers[date_hdr] = amz_date
        norm_headers[hash_hdr] = payload_hash
        if self.session_token:
            norm_headers[tok_hdr] = self.session_token

        sorted_keys = sorted(norm_headers.keys())
        canonical_headers = "".join(f"{k}:{norm_headers[k]}\n" for k in sorted_keys)

        if self.protocol == "oss4":
            # OSS4 signs all x-oss-* headers implicitly and lists non-x-oss-* headers in AdditionalHeaders.
            additional_keys = [k for k in sorted_keys if not k.startswith("x-oss-")]
            signed_header_list_str = ";".join(additional_keys)
        else:
            signed_header_list_str = ";".join(sorted_keys)

        encoded_query_pairs = sorted(
            (_uri_encode(str(k), encode_slash=True), _uri_encode(str(v), encode_slash=True))
            for k, v in query_params
        )
        canonical_query = "&".join(f"{k}={v}" for k, v in encoded_query_pairs)

        canonical_request = (
            f"{method.upper()}\n"
            f"{canonical_uri}\n"
            f"{canonical_query}\n"
            f"{canonical_headers}\n"
            f"{signed_header_list_str}\n"
            f"{payload_hash}"
        )

        credential_scope = f"{date_stamp}/{self.region}/{self.service}/{request_type}"
        hashed_canonical = hashlib.sha256(canonical_request.encode("utf-8")).hexdigest()
        string_to_sign = f"{algorithm}\n{amz_date}\n{credential_scope}\n{hashed_canonical}"

        k_date = hmac.new(
            (key_prefix + self.secret_access_key).encode("utf-8"),
            date_stamp.encode("utf-8"),
            hashlib.sha256,
        ).digest()
        k_region = hmac.new(k_date, self.region.encode("utf-8"), hashlib.sha256).digest()
        k_service = hmac.new(k_region, self.service.encode("utf-8"), hashlib.sha256).digest()
        k_signing = hmac.new(k_service, request_type.encode("utf-8"), hashlib.sha256).digest()
        signature = hmac.new(
            k_signing,
            string_to_sign.encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()

        if self.protocol == "oss4":
            auth_header = (
                f"{algorithm} Credential={self.access_key_id}/{credential_scope}, "
                f"AdditionalHeaders={signed_header_list_str}, Signature={signature}"
            )
        else:
            auth_header = (
                f"{algorithm} Credential={self.access_key_id}/{credential_scope}, "
                f"SignedHeaders={signed_header_list_str}, Signature={signature}"
            )

        out_headers = dict(norm_headers)
        out_headers["authorization"] = auth_header

        url = f"{scheme}://{host_header}{request_path}"
        if canonical_query:
            url = f"{url}?{canonical_query}"

        return SignedHttpRequest(
            method=method.upper(),
            url=url,
            headers=out_headers,
            canonical_request=canonical_request,
            string_to_sign=string_to_sign,
            credential_scope=credential_scope,
            signed_headers=signed_header_list_str,
        )


def _header_ci(headers: Mapping[str, str], target: str) -> str | None:
    lt = target.lower()
    for k, v in headers.items():
        if str(k).lower() == lt:
            return str(v)
    return None


_CONTENTS_BLOCK_RE = re.compile(
    r"<(?:[A-Za-z0-9_.-]+:)?Contents\b[^>]*>(.*?)</(?:[A-Za-z0-9_.-]+:)?Contents>",
    re.DOTALL,
)
_XML_ENTITY_RE = re.compile(r"&#(\d+);|&#x([0-9a-fA-F]+);|&(lt|gt|quot|apos|amp);")
_NAMED_XML_ENTITIES: dict[str, str] = {
    "lt": "<",
    "gt": ">",
    "quot": '"',
    "apos": "'",
    "amp": "&",
}


def _decode_xml_entities(raw: str) -> str:
    def _replace(m: re.Match[str]) -> str:
        dec_str, hex_str, named = m.group(1), m.group(2), m.group(3)
        if dec_str is not None:
            cp = int(dec_str, 10)
            if 0 <= cp <= 0x10FFFF and not (0xD800 <= cp <= 0xDFFF):
                return chr(cp)
            return m.group(0)
        if hex_str is not None:
            cp = int(hex_str, 16)
            if 0 <= cp <= 0x10FFFF and not (0xD800 <= cp <= 0xDFFF):
                return chr(cp)
            return m.group(0)
        if named is not None:
            return _NAMED_XML_ENTITIES.get(named, m.group(0))
        return m.group(0)

    return _XML_ENTITY_RE.sub(_replace, raw)


def _extract_xml_tag(block: str, tag_name: str, *, strip_whitespace: bool = True) -> str | None:
    match = re.search(
        rf"<(?:[A-Za-z0-9_.-]+:)?{tag_name}\b[^>]*>(.*?)</(?:[A-Za-z0-9_.-]+:)?{tag_name}>",
        block,
        re.DOTALL,
    )
    if match is None:
        return None
    raw_val = match.group(1)
    if strip_whitespace:
        raw_val = raw_val.strip()
    return _decode_xml_entities(raw_val)


def _parse_list_objects_xml(
    xml_bytes: bytes,
    *,
    key_prefix: str,
) -> tuple[list[ObjectListItem], bool, str | None]:
    try:
        xml_text = xml_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ObjectStorageError(f"Invalid UTF-8 XML response from list_objects: {exc}") from exc

    if not re.search(r"<(?:[A-Za-z0-9_.-]+:)?ListBucketResult\b", xml_text):
        raise ObjectStorageError("Invalid XML response from list_objects: missing ListBucketResult")

    required_prefix = f"{key_prefix}/" if key_prefix else ""
    items: list[ObjectListItem] = []
    for block in _CONTENTS_BLOCK_RE.findall(xml_text):
        key_val = _extract_xml_tag(block, "Key", strip_whitespace=False)
        size_text = _extract_xml_tag(block, "Size")
        etag_val = _extract_xml_tag(block, "ETag")
        last_mod_val = _extract_xml_tag(block, "LastModified")
        if key_val is None or key_val == "":
            continue
        if required_prefix and not key_val.startswith(required_prefix):
            continue
        exposed_key = key_val[len(required_prefix):] if required_prefix else key_val
        if not exposed_key:
            continue
        size_val = int(size_text) if size_text and size_text.isdigit() else 0
        items.append(
            ObjectListItem(
                key=exposed_key,
                byte_size=size_val,
                etag=etag_val or None,
                last_modified=last_mod_val or None,
            )
        )

    truncated_raw = _extract_xml_tag(xml_text, "IsTruncated")
    is_truncated = (truncated_raw or "").strip().lower() == "true"
    next_token = _extract_xml_tag(xml_text, "NextContinuationToken")
    return items, is_truncated, (next_token if next_token else None)


class S3CompatibleObjectStorageAdapter:
    """S3 / Aliyun OSS / Volcengine TOS object storage adapter using SigV4 over HttpTransport."""

    def __init__(
        self,
        config: ObjectStorageConfig,
        *,
        transport: HttpTransport | None = None,
        wall_clock: Callable[[], float] = time.time,
        sleeper: Callable[[float], None] = time.sleep,
        max_retries: int = 3,
    ) -> None:
        if config.driver not in ("s3", "oss", "tos"):
            raise ObjectStorageConfigError(f"S3CompatibleObjectStorageAdapter does not support driver {config.driver!r}")
        validated_bucket = _validate_s3_bucket_name(config.bucket)
        if config.addressing_style not in _VALID_ADDRESSING:
            raise ObjectStorageConfigError(f"Invalid addressing_style: {config.addressing_style!r}")

        parsed = _validate_endpoint_url(config.endpoint or "", allow_insecure_http=config.allow_insecure_http)
        raw_hostname = (parsed.hostname or "").strip().lower().strip("[]")
        resolved_region = _resolve_required_region(config.driver, config.region, raw_hostname)
        self._config = config
        self._bucket = validated_bucket
        self._prefix = normalize_configured_prefix(config.prefix)
        self._scheme = parsed.scheme
        self._endpoint_host = _format_endpoint_host(raw_hostname)
        self._endpoint_port = parsed.port
        self._base_path = parsed.path.rstrip("/")
        self._addressing = _resolve_addressing_style(
            parsed,
            config.addressing_style,
            config.driver,
            self._bucket,
        )

        default_service = (
            "oss"
            if (config.signing_protocol == "oss4" or config.driver == "oss")
            else "s3"
        )
        service = (config.signing_service or default_service).strip()
        _validate_tos_s3_compatibility(raw_hostname, config.signing_protocol, service)
        self._signer = SigV4Signer(
            protocol=config.signing_protocol,
            access_key_id=config.access_key_id or "",
            secret_access_key=config.secret_access_key or "",
            region=resolved_region,
            service=service,
            session_token=config.session_token,
        )
        self._transport: HttpTransport = transport or UrllibHttpTransport()
        self._wall_clock = wall_clock
        self._sleeper = sleeper
        self._max_retries = max(0, int(max_retries))

    def __repr__(self) -> str:
        return (
            f"S3CompatibleObjectStorageAdapter(driver={self._config.driver!r}, "
            f"bucket={self._bucket!r}, prefix={self._prefix!r}, "
            f"addressing_style={self._addressing!r}, region={self._signer.region!r})"
        )

    @property
    def backend_name(self) -> str:
        return self._config.driver

    @property
    def bucket_name(self) -> str | None:
        return self._bucket

    @property
    def key_prefix(self) -> str:
        return self._prefix

    @property
    def addressing_style(self) -> Literal["virtual-hosted", "path"]:
        return self._addressing

    def _host_header(self) -> str:
        default_port = 443 if self._scheme == "https" else 80
        port_suffix = (
            f":{self._endpoint_port}"
            if self._endpoint_port is not None and self._endpoint_port != default_port
            else ""
        )
        if self._addressing == "virtual-hosted":
            return f"{self._bucket}.{self._endpoint_host}{port_suffix}"
        return f"{self._endpoint_host}{port_suffix}"

    def _paths_for_key(self, full_key: str | None) -> tuple[str, str]:
        enc_base = _uri_encode(self._base_path, encode_slash=False) if self._base_path else ""
        enc_bucket = _uri_encode(self._bucket, encode_slash=True)
        if full_key is None:
            if self._addressing == "virtual-hosted":
                req_path = f"{enc_base}/"
                canonical_uri = f"{enc_base}/{enc_bucket}/" if self._signer.protocol == "oss4" else f"{enc_base}/"
                return req_path, canonical_uri
            req_path = f"{enc_base}/{enc_bucket}/"
            return req_path, req_path

        enc_key = _uri_encode(full_key, encode_slash=False)
        if self._addressing == "virtual-hosted":
            req_path = f"{enc_base}/{enc_key}"
        else:
            req_path = f"{enc_base}/{enc_bucket}/{enc_key}"

        if self._signer.protocol == "oss4" or self._addressing == "path":
            canonical_uri = f"{enc_base}/{enc_bucket}/{enc_key}"
        else:
            canonical_uri = f"{enc_base}/{enc_key}"
        return req_path, canonical_uri

    def build_signed_request(
        self,
        *,
        method: str,
        key: str | None = None,
        query_params: Sequence[tuple[str, str]] = (),
        headers: Mapping[str, str] | None = None,
        body: bytes = b"",
    ) -> SignedHttpRequest:
        full_key = _join_key(self._prefix, key) if key is not None else None
        req_path, canonical_uri = self._paths_for_key(full_key)
        return self._signer.sign(
            method=method,
            scheme=self._scheme,
            host_header=self._host_header(),
            request_path=req_path,
            canonical_uri=canonical_uri,
            query_params=query_params,
            headers=headers,
            body=body,
            timestamp=self._wall_clock(),
        )

    def _execute_with_retry(
        self,
        *,
        method: str,
        key: str | None = None,
        query_params: Sequence[tuple[str, str]] = (),
        headers: Mapping[str, str] | None = None,
        body: bytes = b"",
    ) -> HttpResponse:
        last_exc: Exception | None = None
        for attempt in range(self._max_retries + 1):
            signed = self.build_signed_request(
                method=method,
                key=key,
                query_params=query_params,
                headers=headers,
                body=body,
            )
            try:
                resp = self._transport.request(
                    signed.method,
                    signed.url,
                    headers=signed.headers,
                    body=body if method.upper() in ("PUT", "POST") else None,
                )
            except RuntimeError as exc:
                if not is_upstream_transport_error(exc):
                    raise
                last_exc = exc
                if attempt >= self._max_retries:
                    raise ObjectStorageError(
                        f"Object storage transport failed after {attempt + 1} attempts: {exc}"
                    ) from exc
                self._sleeper(0.25 * (2 ** attempt))
                continue

            if resp.status in _RETRYABLE_STATUSES and attempt < self._max_retries:
                retry_after = _header_ci(resp.headers, "Retry-After")
                delay = 0.25 * (2 ** attempt)
                if retry_after and retry_after.isdigit():
                    delay = min(10.0, float(int(retry_after)))
                self._sleeper(delay)
                continue
            return resp

        raise ObjectStorageError(f"Object storage request failed: {last_exc}")

    def head_object(self, key: str) -> ObjectHead | None:
        rel_key = normalize_storage_key(key)
        resp = self._execute_with_retry(method="HEAD", key=rel_key)
        if resp.status == 404:
            return None
        if not (200 <= resp.status < 300):
            raise ObjectStorageError(f"HEAD {rel_key} failed with HTTP {resp.status}")

        cl_str = (_header_ci(resp.headers, "Content-Length") or "0").strip()
        byte_size = int(cl_str) if cl_str.isdigit() else 0
        sha256 = _header_ci(resp.headers, f"{self._signer.metadata_prefix}sha256")
        return ObjectHead(
            key=rel_key,
            byte_size=byte_size,
            sha256=sha256,
            etag=_header_ci(resp.headers, "ETag"),
            content_type=_header_ci(resp.headers, "Content-Type"),
            last_modified=_header_ci(resp.headers, "Last-Modified"),
        )

    def get_object(self, key: str) -> bytes:
        rel_key = normalize_storage_key(key)
        resp = self._execute_with_retry(method="GET", key=rel_key)
        if resp.status == 404:
            raise ObjectNotFoundError(f"Object not found: {rel_key}")
        if not (200 <= resp.status < 300):
            raise ObjectStorageError(f"GET {rel_key} failed with HTTP {resp.status}")
        return bytes(resp.body)

    def put_object(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        metadata: Mapping[str, str] | None = None,
        if_none_match: bool = False,
    ) -> ObjectHead:
        rel_key = normalize_storage_key(key)
        payload = bytes(data)
        digest = hashlib.sha256(payload).hexdigest()

        req_headers: dict[str, str] = {"content-type": content_type}
        if if_none_match:
            req_headers["if-none-match"] = "*"
        validated_meta = _normalize_and_validate_metadata(metadata)
        for clean_mk, clean_mv in validated_meta.items():
            req_headers[f"{self._signer.metadata_prefix}{clean_mk}"] = clean_mv
        # Always enforce adapter-computed SHA-256 after user metadata so callers cannot clobber it.
        req_headers[f"{self._signer.metadata_prefix}sha256"] = digest

        resp = self._execute_with_retry(
            method="PUT",
            key=rel_key,
            headers=req_headers,
            body=payload,
        )
        if resp.status in (412, 409) and if_none_match:
            raise ObjectAlreadyExistsError(f"Object already exists (HTTP {resp.status}): {rel_key}")
        if not (200 <= resp.status < 300):
            raise ObjectStorageError(f"PUT {rel_key} failed with HTTP {resp.status}")

        return ObjectHead(
            key=rel_key,
            byte_size=len(payload),
            sha256=digest,
            etag=_header_ci(resp.headers, "ETag") or f'"{digest}"',
            content_type=content_type,
            last_modified=_header_ci(resp.headers, "Last-Modified"),
        )

    def list_objects(self, prefix: str = "", *, max_keys: int = 1000) -> list[ObjectListItem]:
        if max_keys <= 0:
            return []
        clean_sub = normalize_storage_prefix(prefix, allow_trailing_slash=True)
        full_prefix = (
            f"{self._prefix}/{clean_sub}"
            if self._prefix and clean_sub
            else (f"{self._prefix}/" if self._prefix else clean_sub)
        )

        collected: list[ObjectListItem] = []
        continuation_token: str | None = None
        seen_tokens: set[str] = set()

        while len(collected) < max_keys:
            page_limit = min(1000, max_keys - len(collected))
            query: list[tuple[str, str]] = [("list-type", "2"), ("max-keys", str(page_limit))]
            if full_prefix:
                query.append(("prefix", full_prefix))
            if continuation_token is not None:
                query.append(("continuation-token", continuation_token))

            resp = self._execute_with_retry(method="GET", key=None, query_params=query)
            if not (200 <= resp.status < 300):
                raise ObjectStorageError(f"LIST failed with HTTP {resp.status}")

            page_items, is_truncated, next_token = _parse_list_objects_xml(
                resp.body,
                key_prefix=self._prefix,
            )
            collected.extend(page_items)
            if not is_truncated or not next_token or len(collected) >= max_keys:
                break
            if next_token in seen_tokens:
                raise ObjectStorageError(
                    f"Pagination loop detected in list_objects: repeated token {next_token!r}"
                )
            seen_tokens.add(next_token)
            continuation_token = next_token

        collected.sort(key=lambda item: item.key)
        return collected[:max_keys]


def _resolve_secret(
    env: Mapping[str, str],
    direct_key: str,
    op_ref_key: str,
) -> str | None:
    direct = (env.get(direct_key) or "").strip()
    if direct:
        return direct
    op_ref = (env.get(op_ref_key) or "").strip()
    if not op_ref:
        return None
    try:
        return resolve_secret_from_env_or_op(direct_key, op_ref_key, env=env)
    except (AuthConfigurationError, RuntimeError) as exc:
        raise ObjectStorageConfigError(str(exc)) from exc
    except ValueError as exc:
        if is_auth_configuration_error(exc):
            raise ObjectStorageConfigError(str(exc)) from exc
        raise


def build_object_storage_from_env(
    env: Mapping[str, str] | None = None,
    *,
    lake_root: Path | None = None,
    transport: HttpTransport | None = None,
) -> ObjectStorageAdapter:
    """Construct an ObjectStorageAdapter from environment configuration."""
    source_env = env if env is not None else os.environ
    driver_raw = (source_env.get("OBJECT_STORAGE_DRIVER") or "local").strip().lower()
    driver = _DRIVER_MAP.get(driver_raw)
    if driver is None:
        raise ObjectStorageConfigError(f"Unsupported OBJECT_STORAGE_DRIVER: {driver_raw!r}")
    prefix = normalize_configured_prefix(source_env.get("OBJECT_STORAGE_PREFIX") or "")
    bucket = (source_env.get("OBJECT_STORAGE_BUCKET") or "").strip() or None

    if driver == "memory":
        return InMemoryObjectStorageAdapter(bucket=bucket or "memory-lake", prefix=prefix)

    if driver == "local":
        env_root = (source_env.get("OBJECT_STORAGE_ROOT_DIR") or "").strip()
        resolved_root = lake_root if lake_root is not None else (Path(env_root) if env_root else None)
        if resolved_root is None:
            raise ObjectStorageConfigError("lake_root or OBJECT_STORAGE_ROOT_DIR is required for local driver")
        return LocalFilesystemObjectStorageAdapter(resolved_root, prefix=prefix)

    endpoint = (source_env.get("OBJECT_STORAGE_ENDPOINT") or "").strip() or None
    region = (source_env.get("OBJECT_STORAGE_REGION") or "").strip() or None
    addr_raw = (source_env.get("OBJECT_STORAGE_ADDRESSING_STYLE") or "auto").strip().lower()
    addressing_style = _ADDRESSING_MAP.get(addr_raw)
    if addressing_style is None:
        raise ObjectStorageConfigError(f"Unsupported OBJECT_STORAGE_ADDRESSING_STYLE: {addr_raw!r}")

    default_proto = "oss4" if driver == "oss" else "aws4"
    proto_raw = (source_env.get("OBJECT_STORAGE_SIGNING_PROTOCOL") or default_proto).strip().lower()
    signing_protocol = _SIGNING_PROTOCOL_MAP.get(proto_raw)
    if signing_protocol is None:
        raise ObjectStorageConfigError(f"Unsupported OBJECT_STORAGE_SIGNING_PROTOCOL: {proto_raw!r}")

    signing_service = (source_env.get("OBJECT_STORAGE_SIGNING_SERVICE") or "").strip() or None
    allow_insecure = (source_env.get("OBJECT_STORAGE_ALLOW_INSECURE_HTTP") or "false").strip().lower() in (
        "1",
        "true",
        "yes",
    )
    access_key_id = (source_env.get("OBJECT_STORAGE_ACCESS_KEY_ID") or "").strip() or None
    secret_access_key = _resolve_secret(
        source_env,
        "OBJECT_STORAGE_SECRET_ACCESS_KEY",
        "OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF",
    )
    session_token = (source_env.get("OBJECT_STORAGE_SESSION_TOKEN") or "").strip() or None

    config = ObjectStorageConfig(
        driver=driver,
        endpoint=endpoint,
        region=region,
        bucket=bucket,
        prefix=prefix,
        access_key_id=access_key_id,
        secret_access_key=secret_access_key,
        session_token=session_token,
        addressing_style=addressing_style,
        signing_protocol=signing_protocol,
        signing_service=signing_service,
        allow_insecure_http=allow_insecure,
        root_dir=lake_root,
    )
    return S3CompatibleObjectStorageAdapter(config, transport=transport)
