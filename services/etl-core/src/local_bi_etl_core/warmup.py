"""Domain-agnostic three-tier edge slice pre-warming orchestrator, transports, and ledger."""

from __future__ import annotations

import datetime as dt
import ipaddress
import json
import math
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import Future, ThreadPoolExecutor, wait
from dataclasses import asdict, dataclass, field
from http.client import HTTPMessage
from pathlib import Path
from typing import IO, Any, Literal, Protocol, runtime_checkable

from .alerts import sanitize_sensitive_text
from .control_plane import validate_lake_identifier
from .edge_signature import (
    DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
    MAX_EDGE_SIGNATURE_TTL_SECONDS,
    MIN_EDGE_SECRET_BYTES,
    EdgeSlicePathStyle,
    sanitize_signed_url,
    sign_edge_slice_url,
)
from .protocols import EtlDomainPack, WarmupSliceTierSpec, WarmupTier

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
_WARMUP_TIERS: tuple[WarmupTier, ...] = (1, 2, 3)
_VALID_FORMATS = frozenset(("parquet", "json"))
_RETRYABLE_HTTP_STATUSES = frozenset((429, 500, 502, 503, 504))
_SAFE_REGION_TOKEN_PATTERN = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")

REGIONAL_POP_PRESETS: Mapping[str, tuple[str, ...]] = {
    "sea": ("sea-sg", "sea-kul", "sea-jkt"),
    "mea": ("mea-dxb", "mea-bah", "mea-fra"),
    "hmt": ("hmt-hkg", "hmt-tpe"),
    "cn": ("cn-bj",),
    "sea-mea-hmt": (
        "sea-sg",
        "sea-kul",
        "sea-jkt",
        "mea-dxb",
        "mea-bah",
        "mea-fra",
        "hmt-hkg",
        "hmt-tpe",
    ),
    "sea-mea-hmt-cn": (
        "sea-sg",
        "sea-kul",
        "sea-jkt",
        "mea-dxb",
        "mea-bah",
        "mea-fra",
        "hmt-hkg",
        "hmt-tpe",
        "cn-bj",
    ),
    "preview-smoke": ("sea-sg", "mea-dxb", "hmt-hkg"),
}


@dataclass(frozen=True)
class EdgeTopologyConfig:
    """Configurable edge POP topology presets with backward-compatible defaults."""

    presets: Mapping[str, tuple[str, ...]] = field(default_factory=lambda: dict(REGIONAL_POP_PRESETS))
    group_prefixes: Mapping[str, str] = field(
        default_factory=lambda: {"sea": "SEA", "mea": "MEA", "hmt": "HMT", "cn": "CN"}
    )

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> EdgeTopologyConfig:
        src = os.environ if env is None else env
        raw_json = (
            src.get("ETL_EDGE_POP_PRESETS_JSON")
            or src.get("DCDN_POP_PRESETS_JSON")
            or ""
        ).strip()
        merged: dict[str, tuple[str, ...]] = dict(REGIONAL_POP_PRESETS)
        if raw_json:
            parsed = json.loads(raw_json)
            if not isinstance(parsed, dict):
                raise ValueError("ETL_EDGE_POP_PRESETS_JSON must be a JSON object mapping preset -> region list")
            for k, v in parsed.items():
                if not isinstance(k, str) or not k.strip() or not isinstance(v, list) or not v:
                    raise ValueError(f"Invalid edge preset entry for {k!r}")
                merged[k.strip().lower()] = tuple(str(item).strip().lower() for item in v if str(item).strip())
        return cls(presets=merged)


def resolve_region_group(
    region_code: str,
    *,
    topology: EdgeTopologyConfig | None = None,
) -> str:
    """Classify an edge POP/region identifier into its macro region group."""
    cleaned = str(region_code or "").strip().lower()
    prefixes = topology.group_prefixes if topology is not None else {
        "sea": "SEA",
        "mea": "MEA",
        "hmt": "HMT",
        "cn": "CN",
    }
    for prefix, label in prefixes.items():
        if cleaned.startswith(f"{prefix}-") or cleaned == prefix:
            return label
    return "GLOBAL"


def resolve_edge_regions(
    raw_regions: str | Sequence[str],
    *,
    topology: EdgeTopologyConfig | None = None,
) -> tuple[str, ...]:
    """Expand preset names (built-in or env-configured) and deduplicate validated ASCII edge region tokens."""
    if isinstance(raw_regions, (bytes, bytearray)):
        raise ValueError("edge_regions must be a string or sequence of strings, not bytes")
    if isinstance(raw_regions, str):
        tokens = [part.strip() for part in raw_regions.split(",") if part.strip()]
    elif isinstance(raw_regions, Sequence):
        tokens = []
        for part in raw_regions:
            if not isinstance(part, str):
                raise ValueError(f"edge_regions elements must be str, got {type(part).__name__}")
            cleaned = part.strip()
            if cleaned:
                tokens.append(cleaned)
    else:
        raise ValueError("edge_regions must be a non-empty sequence of region strings")

    active_presets = topology.presets if topology is not None else EdgeTopologyConfig.from_env().presets
    expanded: list[str] = []
    for token in tokens:
        if _has_control_or_backslash(token):
            raise ValueError(f"Unsafe edge region token: {token!r}")
        normalized = token.lower()
        if normalized.startswith("preset:"):
            preset_key = normalized[len("preset:") :]
            if preset_key not in active_presets:
                raise ValueError(f"Unknown warmup region preset: {token!r}")
            expanded.extend(active_presets[preset_key])
        elif normalized in active_presets:
            expanded.extend(active_presets[normalized])
        else:
            if _SAFE_REGION_TOKEN_PATTERN.fullmatch(normalized) is None:
                raise ValueError(
                    f"Invalid edge region token {token!r}: must match ^[a-z0-9][a-z0-9._-]{{0,63}}$"
                )
            expanded.append(normalized)

    regions = tuple(dict.fromkeys(expanded))
    if not regions:
        raise ValueError("edge_regions must contain at least one non-empty region")
    return regions


def _coerce_tier(raw: Any) -> WarmupTier:
    value = int(raw)
    if value == 1:
        return 1
    if value == 2:
        return 2
    if value == 3:
        return 3
    raise ValueError(f"Unsupported warmup tier: {raw!r}")


def _has_control_or_backslash(value: str) -> bool:
    if "\\" in value or "\0" in value:
        return True
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _is_loopback_host(hostname: str | None) -> bool:
    if not hostname:
        return False
    lowered = hostname.strip().lower().strip("[]")
    if lowered == "localhost" or lowered.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(lowered).is_loopback
    except ValueError:
        return False


def _validate_base_url(base_url: str, *, allow_insecure_http: bool) -> str:
    if not isinstance(base_url, str) or not base_url.strip():
        raise ValueError("base_url must be a non-empty URL")
    cleaned = base_url.strip()
    if cleaned != base_url or any(ch.isspace() for ch in cleaned) or _has_control_or_backslash(cleaned):
        raise ValueError("base_url must not contain whitespace, backslash, or control characters")
    parsed = urllib.parse.urlsplit(cleaned)
    if (
        not parsed.scheme
        or not parsed.netloc
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or "@" in parsed.netloc
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError(
            "base_url must be an absolute http(s) URL without embedded credentials, query, or fragment"
        )
    if parsed.scheme == "https":
        return cleaned.rstrip("/")
    if parsed.scheme == "http":
        if allow_insecure_http or _is_loopback_host(parsed.hostname):
            return cleaned.rstrip("/")
        raise ValueError(
            f"Refusing insecure http:// base_url {cleaned!r} for non-loopback host without allow_insecure_http=True"
        )
    raise ValueError(f"Unsupported base_url scheme {parsed.scheme!r}; expected https or http")


def _atomic_write_json(target: Path, payload: Mapping[str, Any]) -> None:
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


def _strip_artifact_ext(path: str) -> tuple[str, str | None]:
    cleaned = path.strip().lstrip("/")
    for ext in (".parquet", ".json"):
        if cleaned.endswith(ext):
            return cleaned[: -len(ext)], ext.lstrip(".")
    return cleaned, None


def _build_canonical_slice_path(
    *,
    domain_id: str,
    data_version: str,
    artifact_path: str,
    path_style: EdgeSlicePathStyle,
) -> str:
    if path_style == "version_prefix":
        return f"/slices/v={data_version}/{domain_id}/{artifact_path}"
    return f"/slices/{domain_id}/{data_version}/{artifact_path}"


@dataclass(frozen=True)
class WarmupConfig:
    base_url: str
    edge_regions: tuple[str, ...] = ("default",)
    max_concurrency: int = 4
    max_retries: int = 2
    base_backoff_seconds: float = 0.05
    timeout_seconds: float = 10.0
    path_style: EdgeSlicePathStyle = "version_prefix"
    signature_ttl_seconds: int = DEFAULT_EDGE_SIGNATURE_TTL_SECONDS
    security_epoch: int = 1
    perm_hash: str = "edge-warmup"
    signing_key: bytes | None = field(default=None, repr=False)
    http_method: Literal["GET", "HEAD"] = "GET"
    edge_only: bool = True
    formats: tuple[str, ...] | None = None
    allow_insecure_http: bool = False
    stop_on_tier1_failure: bool = False

    def __post_init__(self) -> None:
        normalized_url = _validate_base_url(
            self.base_url,
            allow_insecure_http=bool(self.allow_insecure_http),
        )
        object.__setattr__(self, "base_url", normalized_url)

        if isinstance(self.edge_regions, str) or not isinstance(self.edge_regions, Sequence):
            raise ValueError("edge_regions must be a non-empty sequence of region strings")
        regions = resolve_edge_regions(self.edge_regions)
        object.__setattr__(self, "edge_regions", regions)

        if isinstance(self.max_concurrency, bool) or not isinstance(self.max_concurrency, int) or self.max_concurrency < 1:
            raise ValueError("max_concurrency must be an integer >= 1")
        if isinstance(self.max_retries, bool) or not isinstance(self.max_retries, int) or self.max_retries < 0:
            raise ValueError("max_retries must be an integer >= 0")
        if (
            isinstance(self.base_backoff_seconds, bool)
            or not isinstance(self.base_backoff_seconds, (int, float))
            or not math.isfinite(float(self.base_backoff_seconds))
            or float(self.base_backoff_seconds) < 0.0
        ):
            raise ValueError("base_backoff_seconds must be a finite number >= 0")
        if (
            isinstance(self.timeout_seconds, bool)
            or not isinstance(self.timeout_seconds, (int, float))
            or not math.isfinite(float(self.timeout_seconds))
            or float(self.timeout_seconds) <= 0.0
        ):
            raise ValueError("timeout_seconds must be a finite number > 0")
        if self.path_style not in ("version_prefix", "domain_first"):
            raise ValueError(f"Unsupported path_style: {self.path_style!r}")
        if (
            isinstance(self.signature_ttl_seconds, bool)
            or not isinstance(self.signature_ttl_seconds, int)
            or self.signature_ttl_seconds < 1
            or self.signature_ttl_seconds > MAX_EDGE_SIGNATURE_TTL_SECONDS
        ):
            raise ValueError(
                f"signature_ttl_seconds must be an integer in [1, {MAX_EDGE_SIGNATURE_TTL_SECONDS}]"
            )
        if isinstance(self.security_epoch, bool) or not isinstance(self.security_epoch, int) or self.security_epoch < 1:
            raise ValueError("security_epoch must be an integer >= 1")
        if (
            not isinstance(self.perm_hash, str)
            or not self.perm_hash.strip()
            or _has_control_or_backslash(self.perm_hash)
        ):
            raise ValueError("perm_hash must be a non-empty string without control characters")
        if self.signing_key is not None:
            if not isinstance(self.signing_key, (bytes, bytearray)) or len(self.signing_key) < MIN_EDGE_SECRET_BYTES:
                raise ValueError(f"signing_key must be bytes of at least {MIN_EDGE_SECRET_BYTES} bytes")
            object.__setattr__(self, "signing_key", bytes(self.signing_key))
        if self.http_method not in ("GET", "HEAD"):
            raise ValueError(f"Unsupported http_method: {self.http_method!r}")
        if self.formats is not None:
            if isinstance(self.formats, str) or not isinstance(self.formats, Sequence):
                raise ValueError("formats must be a non-empty sequence of 'parquet' or 'json'")
            norm_fmts = tuple(dict.fromkeys(str(f).strip().lower() for f in self.formats if str(f).strip()))
            if not norm_fmts or any(f not in _VALID_FORMATS for f in norm_fmts):
                raise ValueError(f"Unsupported warmup formats: {self.formats!r}")
            object.__setattr__(self, "formats", norm_fmts)

    def to_dict(self) -> dict[str, Any]:
        return {
            "base_url": self.base_url,
            "edge_regions": list(self.edge_regions),
            "max_concurrency": self.max_concurrency,
            "max_retries": self.max_retries,
            "base_backoff_seconds": float(self.base_backoff_seconds),
            "timeout_seconds": float(self.timeout_seconds),
            "path_style": self.path_style,
            "signature_ttl_seconds": self.signature_ttl_seconds,
            "security_epoch": self.security_epoch,
            "perm_hash": self.perm_hash,
            "has_signing_key": self.signing_key is not None,
            "http_method": self.http_method,
            "edge_only": bool(self.edge_only),
            "formats": list(self.formats) if self.formats is not None else None,
            "allow_insecure_http": bool(self.allow_insecure_http),
            "stop_on_tier1_failure": bool(self.stop_on_tier1_failure),
        }


@dataclass(frozen=True)
class WarmupHttpResponse:
    status_code: int
    headers: Mapping[str, str] = field(default_factory=dict)
    byte_size: int = 0
    cache_status: str | None = None
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "status_code": self.status_code,
            "headers": dict(self.headers),
            "byte_size": self.byte_size,
            "cache_status": self.cache_status,
            "error": self.error,
        }


@runtime_checkable
class WarmupTransport(Protocol):
    def send(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
        timeout_seconds: float,
    ) -> WarmupHttpResponse: ...


def _header_ci(headers: Mapping[str, str], name: str) -> str | None:
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v)
    return None


class InMemoryWarmupTransport:
    """Thread-safe deterministic in-memory WarmupTransport with concurrency tracking and scripted faults."""

    def __init__(
        self,
        *,
        scripted: Mapping[str, Sequence[WarmupHttpResponse | Exception]] | None = None,
        handler: Callable[[str, str, Mapping[str, str], int], WarmupHttpResponse] | None = None,
        on_request: Callable[[str, str, Mapping[str, str]], None] | None = None,
    ) -> None:
        self._lock = threading.Lock()
        self._scripted: dict[str, list[WarmupHttpResponse | Exception]] = {
            str(k): list(v) for k, v in (scripted or {}).items()
        }
        self._attempt_counts: dict[str, int] = {}
        self._handler = handler
        self._on_request = on_request
        self.calls: list[dict[str, Any]] = []
        self.in_flight = 0
        self.max_observed_concurrency = 0

    def _lookup_scripted_key(self, url: str, path: str) -> str | None:
        if url in self._scripted:
            return url
        if path in self._scripted:
            return path
        for key in self._scripted:
            if key and key in path:
                return key
        return None

    def send(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
        timeout_seconds: float,
    ) -> WarmupHttpResponse:
        parsed = urllib.parse.urlsplit(url)
        path = parsed.path
        sanitized = sanitize_signed_url(url)
        started_ts = time.monotonic()

        with self._lock:
            self.in_flight += 1
            if self.in_flight > self.max_observed_concurrency:
                self.max_observed_concurrency = self.in_flight
            attempt = self._attempt_counts.get(path, 0) + 1
            self._attempt_counts[path] = attempt
            script_key = self._lookup_scripted_key(url, path)
            scripted_outcome: WarmupHttpResponse | Exception | None = None
            if script_key is not None and self._scripted[script_key]:
                seq = self._scripted[script_key]
                idx = min(attempt - 1, len(seq) - 1)
                scripted_outcome = seq[idx]

        call_record: dict[str, Any] = {
            "method": method,
            "url": url,
            "sanitized_url": sanitized,
            "path": path,
            "headers": dict(headers),
            "timeout_seconds": timeout_seconds,
            "attempt": attempt,
            "started_at_monotonic": started_ts,
            "completed_at_monotonic": started_ts,
            "status_code": None,
            "error": None,
        }

        try:
            if self._on_request is not None:
                self._on_request(method, url, headers)
            if isinstance(scripted_outcome, Exception):
                call_record["error"] = sanitize_signed_url(str(scripted_outcome))
                raise scripted_outcome
            if scripted_outcome is not None:
                resp = scripted_outcome
            elif self._handler is not None:
                resp = self._handler(method, url, headers, attempt)
            else:
                resp = WarmupHttpResponse(
                    status_code=200,
                    headers={"X-DCDN-Cache-Policy": "HIT"},
                    byte_size=128,
                    cache_status="HIT",
                )
            call_record["status_code"] = resp.status_code
            call_record["error"] = resp.error
            return resp
        finally:
            call_record["completed_at_monotonic"] = time.monotonic()
            with self._lock:
                self.in_flight -= 1
                self.calls.append(call_record)


class _SafeEdgeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strip sensitive auth/cookie headers on redirects and reject insecure non-loopback targets."""

    def __init__(self, *, allow_insecure_http: bool) -> None:
        super().__init__()
        self._allow_insecure_http = allow_insecure_http

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: HTTPMessage,
        newurl: str,
    ) -> urllib.request.Request | None:
        parsed = urllib.parse.urlsplit(newurl)
        if parsed.scheme == "http" and not (
            self._allow_insecure_http or _is_loopback_host(parsed.hostname)
        ):
            raise urllib.error.URLError("Refusing redirect to non-loopback insecure http:// URL")
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None:
            for hdr_name in list(redirected.headers.keys()):
                if hdr_name.lower() in ("cookie", "authorization"):
                    redirected.remove_header(hdr_name)
        return redirected


class UrllibWarmupTransport:
    """Stdlib urllib.request transport for real local/edge HTTP slice pre-warming."""

    def __init__(self, *, allow_insecure_http: bool = False) -> None:
        self._allow_insecure_http = bool(allow_insecure_http)
        self._opener = urllib.request.build_opener(
            _SafeEdgeRedirectHandler(allow_insecure_http=self._allow_insecure_http)
        )

    def send(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
        timeout_seconds: float,
    ) -> WarmupHttpResponse:
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme == "http":
            if not (self._allow_insecure_http or _is_loopback_host(parsed.hostname)):
                raise ValueError(
                    "Refusing insecure http:// warmup request for non-loopback host without allow_insecure_http=True"
                )
        elif parsed.scheme != "https":
            raise ValueError(f"Unsupported warmup URL scheme: {parsed.scheme!r}")

        safe_headers: dict[str, str] = {}
        for k, v in headers.items():
            key = str(k)
            if key.lower() in ("cookie", "authorization"):
                continue
            safe_headers[key] = str(v)

        req = urllib.request.Request(url, method=method.upper(), headers=safe_headers)
        try:
            with self._opener.open(req, timeout=float(timeout_seconds)) as resp:
                body = resp.read() if method.upper() != "HEAD" else b""
                resp_headers = {k: v for k, v in resp.headers.items()}
                content_len = _header_ci(resp_headers, "content-length")
                byte_size = len(body) if method.upper() != "HEAD" else (
                    int(content_len) if content_len and content_len.isdigit() else 0
                )
                cache_status = (
                    _header_ci(resp_headers, "x-dcdn-cache-policy")
                    or _header_ci(resp_headers, "x-cache")
                )
                return WarmupHttpResponse(
                    status_code=int(resp.status),
                    headers=resp_headers,
                    byte_size=byte_size,
                    cache_status=cache_status,
                )
        except urllib.error.HTTPError as exc:
            body = b""
            try:
                body = exc.read()
            except Exception:
                body = b""
            resp_headers = {k: v for k, v in exc.headers.items()} if exc.headers else {}
            cache_status = (
                _header_ci(resp_headers, "x-dcdn-cache-policy")
                or _header_ci(resp_headers, "x-cache")
            )
            return WarmupHttpResponse(
                status_code=int(exc.code),
                headers=resp_headers,
                byte_size=len(body),
                cache_status=cache_status,
                error=sanitize_signed_url(f"HTTP {exc.code}: {exc.reason}"),
            )
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise RuntimeError(sanitize_signed_url(str(exc))) from exc


@dataclass(frozen=True)
class WarmupPlanItem:
    slice_name: str
    tier: WarmupTier
    priority: int
    artifact_path: str
    format: str
    edge_region: str
    edge_cacheable: bool
    canonical_path: str
    url_sanitized: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class WarmupSliceReceipt:
    slice_name: str
    tier: WarmupTier
    priority: int
    artifact_path: str
    format: str
    edge_region: str
    edge_cacheable: bool
    canonical_path: str
    url_sanitized: str
    status: Literal["SUCCEEDED", "FAILED", "SKIPPED", "DRY_RUN"]
    attempts: int
    http_status: int | None = None
    byte_size: int = 0
    cache_status: str | None = None
    duration_ms: float = 0.0
    reason: str | None = None
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class WarmupTierSummary:
    tier: WarmupTier
    planned: int
    succeeded: int
    failed: int
    skipped: int
    duration_ms: float

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class WarmupReceipt:
    ok: bool
    domain_id: str
    data_version: str
    run_id: str
    idempotency_key: str
    dry_run: bool
    skipped_duplicate: bool
    forced: bool
    total_planned: int
    total_succeeded: int
    total_failed: int
    total_skipped: int
    max_observed_concurrency: int
    started_at: str
    completed_at: str
    duration_ms: float
    tier_summaries: tuple[WarmupTierSummary, ...]
    receipts: tuple[WarmupSliceReceipt, ...]
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "domain_id": self.domain_id,
            "data_version": self.data_version,
            "run_id": self.run_id,
            "idempotency_key": self.idempotency_key,
            "dry_run": self.dry_run,
            "skipped_duplicate": self.skipped_duplicate,
            "forced": self.forced,
            "total_planned": self.total_planned,
            "total_succeeded": self.total_succeeded,
            "total_failed": self.total_failed,
            "total_skipped": self.total_skipped,
            "max_observed_concurrency": self.max_observed_concurrency,
            "started_at": self.started_at,
            "completed_at": self.completed_at,
            "duration_ms": self.duration_ms,
            "tier_summaries": [t.to_dict() for t in self.tier_summaries],
            "receipts": [r.to_dict() for r in self.receipts],
            "error": self.error,
        }

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> WarmupReceipt:
        summaries = tuple(
            WarmupTierSummary(
                tier=_coerce_tier(item["tier"]),
                planned=int(item["planned"]),
                succeeded=int(item["succeeded"]),
                failed=int(item["failed"]),
                skipped=int(item["skipped"]),
                duration_ms=float(item["duration_ms"]),
            )
            for item in (raw.get("tier_summaries") or ())
        )
        receipts = tuple(
            WarmupSliceReceipt(
                slice_name=str(item["slice_name"]),
                tier=_coerce_tier(item["tier"]),
                priority=int(item["priority"]),
                artifact_path=str(item["artifact_path"]),
                format=str(item["format"]),
                edge_region=str(item["edge_region"]),
                edge_cacheable=bool(item["edge_cacheable"]),
                canonical_path=str(item["canonical_path"]),
                url_sanitized=sanitize_signed_url(str(item["url_sanitized"])),
                status=item["status"],
                attempts=int(item["attempts"]),
                http_status=int(item["http_status"]) if item.get("http_status") is not None else None,
                byte_size=int(item.get("byte_size") or 0),
                cache_status=item.get("cache_status"),
                duration_ms=float(item.get("duration_ms") or 0.0),
                reason=item.get("reason"),
                error=item.get("error"),
            )
            for item in (raw.get("receipts") or ())
        )
        return cls(
            ok=bool(raw["ok"]),
            domain_id=str(raw["domain_id"]),
            data_version=str(raw["data_version"]),
            run_id=str(raw["run_id"]),
            idempotency_key=str(raw["idempotency_key"]),
            dry_run=bool(raw["dry_run"]),
            skipped_duplicate=bool(raw["skipped_duplicate"]),
            forced=bool(raw["forced"]),
            total_planned=int(raw["total_planned"]),
            total_succeeded=int(raw["total_succeeded"]),
            total_failed=int(raw["total_failed"]),
            total_skipped=int(raw["total_skipped"]),
            max_observed_concurrency=int(raw.get("max_observed_concurrency") or 0),
            started_at=str(raw["started_at"]),
            completed_at=str(raw["completed_at"]),
            duration_ms=float(raw.get("duration_ms") or 0.0),
            tier_summaries=summaries,
            receipts=receipts,
            error=raw.get("error"),
        )


@runtime_checkable
class WarmupLedgerStore(Protocol):
    def get_receipt(self, domain_id: str, data_version: str) -> WarmupReceipt | None: ...

    def save_receipt(self, receipt: WarmupReceipt) -> Path: ...


class FileWarmupLedgerStore:
    """Atomic filesystem warmup ledger at `<lake_root>/_scheduler/warmup/<domain_id>/<data_version>.json`."""

    def __init__(self, lake_root: Path) -> None:
        self._lake_root = Path(lake_root)
        self._lock = threading.RLock()

    def _receipt_path(self, domain_id: str, data_version: str) -> Path:
        clean_domain = validate_lake_identifier(domain_id, "domain_id")
        clean_version = validate_lake_identifier(data_version, "data_version")
        root_resolved = self._lake_root.resolve()
        cur = self._lake_root
        for part in ("_scheduler", "warmup", clean_domain, f"{clean_version}.json"):
            cur = cur / part
            if cur.is_symlink():
                raise ValueError(f"Symlink not allowed in warmup ledger path: {cur}")
        cur.resolve().relative_to(root_resolved)
        return cur

    def get_receipt(self, domain_id: str, data_version: str) -> WarmupReceipt | None:
        path = self._receipt_path(domain_id, data_version)
        with self._lock:
            if not path.is_file():
                return None
            raw = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(raw, Mapping):
                raise ValueError(f"Corrupted warmup ledger file: {path}")
            return WarmupReceipt.from_dict(raw)

    def save_receipt(self, receipt: WarmupReceipt) -> Path:
        path = self._receipt_path(receipt.domain_id, receipt.data_version)
        with self._lock:
            _atomic_write_json(path, receipt.to_dict())
        return path


def _sanitize_error_text(text: str, extra_secrets: Sequence[str | None] = ()) -> str:
    return sanitize_signed_url(sanitize_sensitive_text(text, extra_secrets=extra_secrets))


class ThreeTierWarmupOrchestrator:
    """Domain-agnostic 3-tier slice pre-warming orchestrator with strict tier barriers and idempotency."""

    def __init__(
        self,
        pack: EtlDomainPack,
        config: WarmupConfig,
        *,
        transport: WarmupTransport | None = None,
        ledger_store: WarmupLedgerStore | None = None,
        lake_root: Path | None = None,
        domain_manifest: Mapping[str, Any] | None = None,
        sleep_fn: Callable[[float], None] | None = None,
        now_fn: Callable[[], float] | None = None,
    ) -> None:
        self.pack = pack
        self._config = config
        self._transport: WarmupTransport = (
            transport
            if transport is not None
            else UrllibWarmupTransport(allow_insecure_http=config.allow_insecure_http)
        )
        self._ledger_store: WarmupLedgerStore | None = (
            ledger_store
            if ledger_store is not None
            else (FileWarmupLedgerStore(lake_root) if lake_root is not None else None)
        )
        self._domain_manifest = domain_manifest
        self._sleep_fn = sleep_fn or time.sleep
        self._now_fn = now_fn or time.time

    def _resolve_tier_specs(self) -> tuple[WarmupSliceTierSpec, ...]:
        get_tiers = getattr(self.pack, "get_warmup_tiers", None)
        if callable(get_tiers):
            specs = tuple(get_tiers())
            if specs:
                return specs

        if self._domain_manifest and isinstance(self._domain_manifest.get("warmup"), Mapping):
            raw_tiers = self._domain_manifest["warmup"].get("tiers")
            if isinstance(raw_tiers, Sequence) and not isinstance(raw_tiers, (str, bytes)):
                specs_from_manifest: list[WarmupSliceTierSpec] = []
                for entry in raw_tiers:
                    if not isinstance(entry, Mapping):
                        continue
                    formats_raw = entry.get("formats") or ("parquet",)
                    specs_from_manifest.append(
                        WarmupSliceTierSpec(
                            slice_name=str(entry["slice"]),
                            tier=_coerce_tier(entry["tier"]),
                            priority=int(entry.get("priority", 1)),
                            artifact=str(entry["artifact"]) if entry.get("artifact") else None,
                            edge_cacheable=bool(entry.get("edgeCacheable", True)),
                            formats=tuple(str(f) for f in formats_raw),
                        )
                    )
                if specs_from_manifest:
                    return tuple(specs_from_manifest)

        return tuple(
            WarmupSliceTierSpec(
                slice_name=str(slice_name),
                tier=1,
                priority=idx + 1,
                artifact=None,
                edge_cacheable=True,
                formats=("parquet",),
            )
            for idx, slice_name in enumerate(getattr(self.pack, "prewarm_slices", ()) or ())
        )

    def _index_release_manifest(
        self,
        release_manifest: Mapping[str, Any] | None,
    ) -> dict[str, dict[str, str]]:
        """Map artifact stem -> {format: rel_path} from release-manifest.json."""
        index: dict[str, dict[str, str]] = {}
        if not release_manifest:
            return index
        for entry in release_manifest.get("artifacts") or ():
            if not isinstance(entry, Mapping):
                continue
            rel_path = str(entry.get("path") or "").strip()
            if not rel_path:
                continue
            stem, inferred_fmt = _strip_artifact_ext(rel_path)
            fmt = str(entry.get("format") or inferred_fmt or "parquet").lower()
            fmt_map = index.setdefault(stem, {})
            fmt_map[fmt] = rel_path.lstrip("/")
            alternates = entry.get("alternates") or {}
            if isinstance(alternates, Mapping):
                for alt_fmt, alt_meta in alternates.items():
                    if isinstance(alt_meta, Mapping) and alt_meta.get("path"):
                        fmt_map[str(alt_fmt).lower()] = str(alt_meta["path"]).lstrip("/")
        return index

    def _resolve_artifact_stem(self, spec: WarmupSliceTierSpec) -> str:
        if spec.artifact:
            stem, _ = _strip_artifact_ext(spec.artifact)
            return stem
        for lake_art in getattr(self.pack, "lake_artifacts", ()) or ():
            stem, _ = _strip_artifact_ext(str(lake_art))
            if Path(stem).name == spec.slice_name or stem == spec.slice_name:
                return stem
        return f"ads/{spec.slice_name}"

    def _resolve_artifact_paths(
        self,
        spec: WarmupSliceTierSpec,
        manifest_index: Mapping[str, Mapping[str, str]],
    ) -> list[tuple[str, str]]:
        stem = self._resolve_artifact_stem(spec)
        requested_formats = self._config.formats if self._config.formats is not None else spec.formats
        if not requested_formats:
            requested_formats = ("parquet",)

        resolved: list[tuple[str, str]] = []
        manifest_entry = manifest_index.get(stem)
        if manifest_entry:
            for fmt in requested_formats:
                if fmt in manifest_entry:
                    resolved.append((fmt, manifest_entry[fmt]))
            if not resolved:
                first_fmt, first_path = next(iter(manifest_entry.items()))
                resolved.append((first_fmt, first_path))
            return resolved

        for fmt in requested_formats:
            resolved.append((fmt, f"{stem}.{fmt}"))
        return resolved

    def build_plan(
        self,
        *,
        data_version: str,
        release_manifest: Mapping[str, Any] | None = None,
    ) -> list[WarmupPlanItem]:
        """Build deduplicated, strictly tier/priority ordered warmup plan."""
        domain_id = validate_lake_identifier(self.pack.domain_id, "domain_id")
        clean_version = validate_lake_identifier(data_version, "data_version")
        specs = self._resolve_tier_specs()
        manifest_index = self._index_release_manifest(release_manifest)

        ordered_specs = sorted(specs, key=lambda s: (int(s.tier), int(s.priority), s.slice_name))
        seen_keys: set[tuple[str, str]] = set()
        plan: list[WarmupPlanItem] = []

        now_sec = int(math.floor(self._now_fn()))
        preview_exp = now_sec + self._config.signature_ttl_seconds
        encoded_ph = urllib.parse.quote(self._config.perm_hash, safe="-_.!~*'()")

        for spec in ordered_specs:
            artifact_variants = self._resolve_artifact_paths(spec, manifest_index)
            for fmt, rel_artifact in artifact_variants:
                canonical_path = _build_canonical_slice_path(
                    domain_id=domain_id,
                    data_version=clean_version,
                    artifact_path=rel_artifact,
                    path_style=self._config.path_style,
                )
                for region in self._config.edge_regions:
                    dedup_key = (region, canonical_path)
                    if dedup_key in seen_keys:
                        continue
                    seen_keys.add(dedup_key)
                    url_sanitized = (
                        f"{self._config.base_url}{canonical_path}"
                        f"?exp={preview_exp}&ep={self._config.security_epoch}&ph={encoded_ph}&sig=[REDACTED]"
                    )
                    plan.append(
                        WarmupPlanItem(
                            slice_name=spec.slice_name,
                            tier=spec.tier,
                            priority=spec.priority,
                            artifact_path=rel_artifact,
                            format=fmt,
                            edge_region=region,
                            edge_cacheable=bool(spec.edge_cacheable),
                            canonical_path=canonical_path,
                            url_sanitized=url_sanitized,
                        )
                    )

        plan.sort(key=lambda item: (int(item.tier), int(item.priority), item.edge_region, item.format, item.slice_name))
        return plan

    def _execute_item(
        self,
        item: WarmupPlanItem,
        *,
        domain_id: str,
        data_version: str,
        signing_key: bytes,
        concurrency_tracker: dict[str, Any],
    ) -> WarmupSliceReceipt:
        t0 = time.monotonic()
        now_sec = self._now_fn()
        signed = sign_edge_slice_url(
            domain_id=domain_id,
            data_version=data_version,
            artifact_path=item.artifact_path,
            security_epoch=self._config.security_epoch,
            perm_hash=self._config.perm_hash,
            ttl_seconds=self._config.signature_ttl_seconds,
            signing_key=signing_key,
            now_sec=now_sec,
            path_style=self._config.path_style,
        )
        full_url = f"{self._config.base_url}{signed.url}"
        url_sanitized = sanitize_signed_url(full_url)
        headers = {
            "X-Edge-Region": item.edge_region,
            "X-Edge-Region-Group": resolve_region_group(item.edge_region),
            "X-Warmup-Tier": str(item.tier),
            "X-Warmup-Slice": item.slice_name,
        }

        last_status: int | None = None
        last_error: str | None = None
        last_cache_status: str | None = None
        last_byte_size = 0
        attempts = 0

        for attempt in range(self._config.max_retries + 1):
            attempts = attempt + 1
            try:
                with concurrency_tracker["lock"]:
                    concurrency_tracker["in_flight"] += 1
                    if concurrency_tracker["in_flight"] > concurrency_tracker["max"]:
                        concurrency_tracker["max"] = concurrency_tracker["in_flight"]
                try:
                    resp = self._transport.send(
                        self._config.http_method,
                        full_url,
                        headers,
                        self._config.timeout_seconds,
                    )
                finally:
                    with concurrency_tracker["lock"]:
                        concurrency_tracker["in_flight"] -= 1

                last_status = int(resp.status_code)
                last_cache_status = resp.cache_status
                last_byte_size = int(resp.byte_size)

                if 200 <= last_status < 400:
                    return WarmupSliceReceipt(
                        slice_name=item.slice_name,
                        tier=item.tier,
                        priority=item.priority,
                        artifact_path=item.artifact_path,
                        format=item.format,
                        edge_region=item.edge_region,
                        edge_cacheable=item.edge_cacheable,
                        canonical_path=item.canonical_path,
                        url_sanitized=url_sanitized,
                        status="SUCCEEDED",
                        attempts=attempts,
                        http_status=last_status,
                        byte_size=last_byte_size,
                        cache_status=last_cache_status,
                        duration_ms=round((time.monotonic() - t0) * 1000.0, 3),
                    )

                last_error = _sanitize_error_text(
                    resp.error or f"HTTP {last_status}",
                )
                is_retryable = last_status == 0 or last_status in _RETRYABLE_HTTP_STATUSES
                if not is_retryable:
                    break
            except Exception as exc:
                last_error = _sanitize_error_text(f"{type(exc).__name__}: {exc}")

            if attempt < self._config.max_retries:
                backoff = float(self._config.base_backoff_seconds) * (2**attempt)
                if backoff > 0:
                    self._sleep_fn(backoff)

        return WarmupSliceReceipt(
            slice_name=item.slice_name,
            tier=item.tier,
            priority=item.priority,
            artifact_path=item.artifact_path,
            format=item.format,
            edge_region=item.edge_region,
            edge_cacheable=item.edge_cacheable,
            canonical_path=item.canonical_path,
            url_sanitized=url_sanitized,
            status="FAILED",
            attempts=attempts,
            http_status=last_status,
            byte_size=last_byte_size,
            cache_status=last_cache_status,
            duration_ms=round((time.monotonic() - t0) * 1000.0, 3),
            error=last_error,
        )

    def run_warmup(
        self,
        *,
        data_version: str,
        dry_run: bool = False,
        force: bool = False,
        release_manifest: Mapping[str, Any] | None = None,
        run_id: str | None = None,
    ) -> WarmupReceipt:
        """Execute strict 3-tier slice pre-warming with per-version idempotency."""
        domain_id = validate_lake_identifier(self.pack.domain_id, "domain_id")
        clean_version = validate_lake_identifier(data_version, "data_version")
        eff_run_id = (run_id or "").strip() or f"warmup-{clean_version}-{uuid.uuid4().hex[:8]}"
        idempotency_key = f"warmup:{domain_id}:{clean_version}"
        started_iso = dt.datetime.fromtimestamp(self._now_fn(), TZ_UTC8).isoformat()
        wall_t0 = time.monotonic()

        if self._ledger_store is not None and not force:
            existing = self._ledger_store.get_receipt(domain_id, clean_version)
            if existing is not None and existing.ok:
                dup_receipts = tuple(
                    WarmupSliceReceipt(
                        slice_name=r.slice_name,
                        tier=r.tier,
                        priority=r.priority,
                        artifact_path=r.artifact_path,
                        format=r.format,
                        edge_region=r.edge_region,
                        edge_cacheable=r.edge_cacheable,
                        canonical_path=r.canonical_path,
                        url_sanitized=sanitize_signed_url(r.url_sanitized),
                        status="SKIPPED",
                        attempts=0,
                        http_status=None,
                        byte_size=0,
                        cache_status=None,
                        duration_ms=0.0,
                        reason="already_warmed",
                        error=None,
                    )
                    for r in existing.receipts
                )
                dup_summaries = tuple(
                    WarmupTierSummary(
                        tier=t.tier,
                        planned=t.planned,
                        succeeded=0,
                        failed=0,
                        skipped=t.planned,
                        duration_ms=0.0,
                    )
                    for t in existing.tier_summaries
                )
                completed_iso = dt.datetime.fromtimestamp(self._now_fn(), TZ_UTC8).isoformat()
                return WarmupReceipt(
                    ok=True,
                    domain_id=domain_id,
                    data_version=clean_version,
                    run_id=eff_run_id,
                    idempotency_key=idempotency_key,
                    dry_run=bool(dry_run),
                    skipped_duplicate=True,
                    forced=False,
                    total_planned=len(dup_receipts),
                    total_succeeded=0,
                    total_failed=0,
                    total_skipped=len(dup_receipts),
                    max_observed_concurrency=0,
                    started_at=started_iso,
                    completed_at=completed_iso,
                    duration_ms=round((time.monotonic() - wall_t0) * 1000.0, 3),
                    tier_summaries=dup_summaries,
                    receipts=dup_receipts,
                )

        plan = self.build_plan(data_version=clean_version, release_manifest=release_manifest)

        if dry_run:
            dry_receipts: list[WarmupSliceReceipt] = []
            tier_counts: dict[WarmupTier, dict[str, int]] = {
                1: {"planned": 0, "skipped": 0},
                2: {"planned": 0, "skipped": 0},
                3: {"planned": 0, "skipped": 0},
            }
            for item in plan:
                tier_counts[item.tier]["planned"] += 1
                is_skipped = (not item.edge_cacheable) and self._config.edge_only
                if is_skipped:
                    tier_counts[item.tier]["skipped"] += 1
                dry_receipts.append(
                    WarmupSliceReceipt(
                        slice_name=item.slice_name,
                        tier=item.tier,
                        priority=item.priority,
                        artifact_path=item.artifact_path,
                        format=item.format,
                        edge_region=item.edge_region,
                        edge_cacheable=item.edge_cacheable,
                        canonical_path=item.canonical_path,
                        url_sanitized=item.url_sanitized,
                        status="SKIPPED" if is_skipped else "DRY_RUN",
                        attempts=0,
                        reason="non_edge_cacheable" if is_skipped else None,
                    )
                )
            dry_summaries = tuple(
                WarmupTierSummary(
                    tier=t,
                    planned=tier_counts[t]["planned"],
                    succeeded=0,
                    failed=0,
                    skipped=tier_counts[t]["skipped"],
                    duration_ms=0.0,
                )
                for t in _WARMUP_TIERS
            )
            completed_iso = dt.datetime.fromtimestamp(self._now_fn(), TZ_UTC8).isoformat()
            return WarmupReceipt(
                ok=True,
                domain_id=domain_id,
                data_version=clean_version,
                run_id=eff_run_id,
                idempotency_key=idempotency_key,
                dry_run=True,
                skipped_duplicate=False,
                forced=bool(force),
                total_planned=len(dry_receipts),
                total_succeeded=0,
                total_failed=0,
                total_skipped=sum(c["skipped"] for c in tier_counts.values()),
                max_observed_concurrency=0,
                started_at=started_iso,
                completed_at=completed_iso,
                duration_ms=round((time.monotonic() - wall_t0) * 1000.0, 3),
                tier_summaries=dry_summaries,
                receipts=tuple(dry_receipts),
            )

        if self._config.signing_key is None:
            raise ValueError("signing_key is required when running warmup with dry_run=False")
        signing_key = self._config.signing_key

        concurrency_tracker: dict[str, Any] = {
            "lock": threading.Lock(),
            "in_flight": 0,
            "max": 0,
        }

        all_receipts: list[WarmupSliceReceipt] = []
        tier_summaries: list[WarmupTierSummary] = []
        tier1_failed = False

        for tier in _WARMUP_TIERS:
            tier_t0 = time.monotonic()
            tier_items = [item for item in plan if item.tier == tier]
            tier_receipts: list[WarmupSliceReceipt] = []
            runnable: list[WarmupPlanItem] = []

            for item in tier_items:
                if (not item.edge_cacheable) and self._config.edge_only:
                    tier_receipts.append(
                        WarmupSliceReceipt(
                            slice_name=item.slice_name,
                            tier=item.tier,
                            priority=item.priority,
                            artifact_path=item.artifact_path,
                            format=item.format,
                            edge_region=item.edge_region,
                            edge_cacheable=item.edge_cacheable,
                            canonical_path=item.canonical_path,
                            url_sanitized=item.url_sanitized,
                            status="SKIPPED",
                            attempts=0,
                            reason="non_edge_cacheable",
                        )
                    )
                elif tier > 1 and tier1_failed and self._config.stop_on_tier1_failure:
                    tier_receipts.append(
                        WarmupSliceReceipt(
                            slice_name=item.slice_name,
                            tier=item.tier,
                            priority=item.priority,
                            artifact_path=item.artifact_path,
                            format=item.format,
                            edge_region=item.edge_region,
                            edge_cacheable=item.edge_cacheable,
                            canonical_path=item.canonical_path,
                            url_sanitized=item.url_sanitized,
                            status="SKIPPED",
                            attempts=0,
                            reason="tier1_failure_abort",
                        )
                    )
                else:
                    runnable.append(item)

            if runnable:
                workers = min(self._config.max_concurrency, len(runnable))
                with ThreadPoolExecutor(max_workers=workers) as pool:
                    futures: list[Future[WarmupSliceReceipt]] = [
                        pool.submit(
                            self._execute_item,
                            item,
                            domain_id=domain_id,
                            data_version=clean_version,
                            signing_key=signing_key,
                            concurrency_tracker=concurrency_tracker,
                        )
                        for item in runnable
                    ]
                    wait(futures)
                    for fut in futures:
                        tier_receipts.append(fut.result())

            tier_receipts.sort(key=lambda r: (int(r.priority), r.edge_region, r.format, r.slice_name))
            succeeded_cnt = sum(1 for r in tier_receipts if r.status == "SUCCEEDED")
            failed_cnt = sum(1 for r in tier_receipts if r.status == "FAILED")
            skipped_cnt = sum(1 for r in tier_receipts if r.status == "SKIPPED")
            if tier == 1 and failed_cnt > 0:
                tier1_failed = True

            tier_summaries.append(
                WarmupTierSummary(
                    tier=tier,
                    planned=len(tier_items),
                    succeeded=succeeded_cnt,
                    failed=failed_cnt,
                    skipped=skipped_cnt,
                    duration_ms=round((time.monotonic() - tier_t0) * 1000.0, 3),
                )
            )
            all_receipts.extend(tier_receipts)

        total_planned = len(all_receipts)
        total_succeeded = sum(1 for r in all_receipts if r.status == "SUCCEEDED")
        total_failed = sum(1 for r in all_receipts if r.status == "FAILED")
        total_skipped = sum(1 for r in all_receipts if r.status == "SKIPPED")
        ok = total_failed == 0
        error_msg = (
            f"{total_failed} of {total_planned} warmup request(s) failed"
            if total_failed > 0
            else None
        )
        completed_iso = dt.datetime.fromtimestamp(self._now_fn(), TZ_UTC8).isoformat()

        receipt = WarmupReceipt(
            ok=ok,
            domain_id=domain_id,
            data_version=clean_version,
            run_id=eff_run_id,
            idempotency_key=idempotency_key,
            dry_run=False,
            skipped_duplicate=False,
            forced=bool(force),
            total_planned=total_planned,
            total_succeeded=total_succeeded,
            total_failed=total_failed,
            total_skipped=total_skipped,
            max_observed_concurrency=int(concurrency_tracker["max"]),
            started_at=started_iso,
            completed_at=completed_iso,
            duration_ms=round((time.monotonic() - wall_t0) * 1000.0, 3),
            tier_summaries=tuple(tier_summaries),
            receipts=tuple(all_receipts),
            error=error_msg,
        )

        if self._ledger_store is not None:
            self._ledger_store.save_receipt(receipt)

        return receipt


__all__ = [
    "FileWarmupLedgerStore",
    "InMemoryWarmupTransport",
    "REGIONAL_POP_PRESETS",
    "ThreeTierWarmupOrchestrator",
    "UrllibWarmupTransport",
    "WarmupConfig",
    "WarmupHttpResponse",
    "WarmupLedgerStore",
    "WarmupPlanItem",
    "WarmupReceipt",
    "WarmupSliceReceipt",
    "WarmupTierSummary",
    "WarmupTransport",
    "resolve_edge_regions",
    "resolve_region_group",
]
