"""Domain-agnostic edge-signature derivation, signing, verification, and URL sanitization."""

from __future__ import annotations

import base64
import binascii
import datetime as dt
import hashlib
import hmac
import math
import re
import time
import urllib.parse
from dataclasses import dataclass
from typing import Literal, Mapping, Sequence

DEFAULT_EDGE_SIGNATURE_TTL_SECONDS = 300
MAX_EDGE_SIGNATURE_TTL_SECONDS = 900
MIN_EDGE_SECRET_BYTES = 32

_EDGE_HKDF_SALT = b"local-bi:edge-sig:v1"
_EDGE_HKDF_INFO = b"hmac-sha256-url-signing"

_BASE64URL_PATTERN = re.compile(r"^[A-Za-z0-9_-]+$")
_SAFE_SEGMENT_PATTERN = re.compile(r"^[A-Za-z0-9._-]+$")
_STRICT_POSITIVE_INT_PATTERN = re.compile(r"^[1-9]\d*$")
_CONTROL_CHAR_PATTERN = re.compile(r"[\x00-\x1f\x7f]")
_SIG_QUERY_PARAM_PATTERN = re.compile(r"([?&]sig=)[^&#]*")

EdgeSlicePathStyle = Literal["version_prefix", "domain_first"]


@dataclass(frozen=True)
class SignedEdgeSliceUrl:
    url: str
    path_style: EdgeSlicePathStyle
    expires_at_sec: int
    expires_at: str


@dataclass(frozen=True)
class ParsedEdgeSlicePath:
    domain_id: str
    data_version: str
    artifact_path: str
    path_style: EdgeSlicePathStyle
    canonical_path: str


@dataclass(frozen=True)
class VerifyEdgeSliceResult:
    ok: bool
    status_code: int
    ep: int | None = None
    exp: int | None = None
    perm_hash: str | None = None
    code: str | None = None
    message: str | None = None
    action: str | None = None
    reason: str | None = None


def _encode_uri_component(value: str) -> str:
    """Match JavaScript encodeURIComponent escaping semantics."""
    return urllib.parse.quote(value, safe="-_.!~*'()")


def _hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int) -> bytes:
    """RFC 5869 HKDF-SHA256 using Python stdlib hmac + hashlib."""
    if length <= 0 or length > 255 * 32:
        raise ValueError(f"Invalid HKDF output length: {length}")
    effective_salt = salt if salt else b"\x00" * 32
    prk = hmac.new(effective_salt, ikm, hashlib.sha256).digest()
    okm = bytearray()
    t_prev = b""
    counter = 1
    while len(okm) < length:
        t_prev = hmac.new(prk, t_prev + info + bytes([counter]), hashlib.sha256).digest()
        okm.extend(t_prev)
        counter += 1
    return bytes(okm[:length])


def derive_edge_signing_key(
    session_secret: str,
    explicit_edge_secret: str | None = None,
) -> bytes:
    """Derive 32-byte edge HMAC key matching TypeScript deriveEdgeSigningKey byte-for-byte."""
    trimmed_explicit = explicit_edge_secret.strip() if isinstance(explicit_edge_secret, str) else ""
    if len(trimmed_explicit) > 0:
        key_bytes = trimmed_explicit.encode("utf-8")
        if len(key_bytes) < MIN_EDGE_SECRET_BYTES:
            raise ValueError(
                f"AUTH_EDGE_SIGNING_SECRET must be at least {MIN_EDGE_SECRET_BYTES} bytes when provided"
            )
        return key_bytes

    if not isinstance(session_secret, str) or len(session_secret) == 0:
        raise ValueError("session_secret must not be empty when deriving edge signing key")

    return _hkdf_sha256(
        session_secret.encode("utf-8"),
        _EDGE_HKDF_SALT,
        _EDGE_HKDF_INFO,
        32,
    )


def _is_valid_segment_id(value: str) -> bool:
    if not isinstance(value, str) or not value:
        return False
    if value in (".", "..") or value.lower() == "uninitialized":
        return False
    return _SAFE_SEGMENT_PATTERN.fullmatch(value) is not None


def _assert_valid_domain_and_version(domain_id: str, data_version: str) -> None:
    if not _is_valid_segment_id(domain_id):
        raise ValueError(f"Invalid domain_id for edge slice URL: {domain_id!r}")
    if not _is_valid_segment_id(data_version):
        raise ValueError(f"Invalid data_version for edge slice URL: {data_version!r}")


def _validate_artifact_path(artifact_path: str) -> list[str]:
    if (
        not isinstance(artifact_path, str)
        or not artifact_path
        or artifact_path != artifact_path.strip()
        or artifact_path.startswith("/")
        or artifact_path.endswith("/")
        or "\\" in artifact_path
        or "//" in artifact_path
        or _CONTROL_CHAR_PATTERN.search(artifact_path) is not None
    ):
        raise ValueError(f"Invalid artifact_path for edge slice URL: {artifact_path!r}")

    segments = artifact_path.split("/")
    for seg in segments:
        if not seg or seg in (".", "..") or seg.lower() == "uninitialized" or ".." in seg:
            raise ValueError(f"Unsafe artifact_path segment for edge slice URL: {artifact_path!r}")
        decoded = urllib.parse.unquote(seg)
        if (
            not decoded
            or decoded in (".", "..")
            or decoded.lower() == "uninitialized"
            or ".." in decoded
            or "\\" in decoded
            or "/" in decoded
            or _CONTROL_CHAR_PATTERN.search(decoded) is not None
        ):
            raise ValueError(f"Unsafe encoded artifact_path segment for edge slice URL: {artifact_path!r}")
    return segments


def build_canonical_edge_payload(
    *,
    domain_id: str,
    data_version: str,
    artifact_path: str,
    ep: int,
    exp: int,
    perm_hash: str,
) -> str:
    """Build canonical newline-delimited signing payload matching TS v1 format."""
    return "\n".join(
        (
            "v1",
            domain_id,
            data_version,
            artifact_path,
            str(ep),
            str(exp),
            perm_hash,
        )
    )


def parse_edge_slice_path(raw_path: str) -> ParsedEdgeSlicePath:
    """Parse and validate `/slices/v=<ver>/<domain>/<artifact>` or `/slices/<domain>/<ver>/<artifact>`."""
    if not isinstance(raw_path, str) or not raw_path:
        raise ValueError("Edge slice path must be a non-empty string")
    path_only = raw_path.split("?", 1)[0].split("#", 1)[0]
    if (
        "\\" in path_only
        or "//" in path_only
        or _CONTROL_CHAR_PATTERN.search(path_only) is not None
    ):
        raise ValueError(f"Unsafe edge slice path: {raw_path!r}")
    lowered = path_only.lower()
    if "%2e" in lowered or "%5c" in lowered or "%00" in lowered:
        raise ValueError(f"Unsafe encoded sequence in edge slice path: {raw_path!r}")
    if not path_only.startswith("/slices/"):
        raise ValueError(f"Edge slice path must start with '/slices/': {raw_path!r}")

    remainder = path_only[len("/slices/") :]
    raw_segments = remainder.split("/")
    if len(raw_segments) < 3:
        raise ValueError(f"Incomplete edge slice path: {raw_path!r}")

    decoded_segments: list[str] = []
    for seg in raw_segments:
        if not seg:
            raise ValueError(f"Empty path segment in edge slice path: {raw_path!r}")
        dec = urllib.parse.unquote(seg)
        if (
            not dec
            or dec in (".", "..")
            or dec.lower() == "uninitialized"
            or ".." in dec
            or "\\" in dec
            or "/" in dec
            or _CONTROL_CHAR_PATTERN.search(dec) is not None
        ):
            raise ValueError(f"Unsafe decoded segment in edge slice path: {raw_path!r}")
        decoded_segments.append(dec)

    first, second, *rest = decoded_segments
    if first.startswith("v="):
        data_version = first[2:]
        domain_id = second
        path_style: EdgeSlicePathStyle = "version_prefix"
        if second.startswith("v="):
            raise ValueError(f"Duplicate version prefix in edge slice path: {raw_path!r}")
    else:
        if second.startswith("v="):
            raise ValueError(f"Unexpected version prefix in second segment of edge slice path: {raw_path!r}")
        domain_id = first
        data_version = second
        path_style = "domain_first"

    if any(seg.startswith("v=") for seg in rest):
        raise ValueError(f"Cross-version smuggling segment rejected in edge slice path: {raw_path!r}")

    artifact_path = "/".join(rest)
    _assert_valid_domain_and_version(domain_id, data_version)
    _validate_artifact_path(artifact_path)

    canonical_path = f"/slices/v={data_version}/{domain_id}/{artifact_path}"
    return ParsedEdgeSlicePath(
        domain_id=domain_id,
        data_version=data_version,
        artifact_path=artifact_path,
        path_style=path_style,
        canonical_path=canonical_path,
    )


def sign_edge_slice_url(
    domain_id: str,
    data_version: str,
    artifact_path: str,
    security_epoch: int,
    perm_hash: str,
    ttl_seconds: int,
    signing_key: bytes,
    *,
    now_sec: float | int | None = None,
    path_style: EdgeSlicePathStyle = "version_prefix",
) -> SignedEdgeSliceUrl:
    """Sign an edge slice path with HMAC-SHA256 matching TypeScript signEdgeSliceUrl."""
    _assert_valid_domain_and_version(domain_id, data_version)
    segments = _validate_artifact_path(artifact_path)

    if isinstance(security_epoch, bool) or not isinstance(security_epoch, int) or security_epoch < 1:
        raise ValueError(f"Invalid security_epoch for edge slice URL: {security_epoch!r}")
    if (
        not isinstance(perm_hash, str)
        or not perm_hash.strip()
        or _CONTROL_CHAR_PATTERN.search(perm_hash) is not None
    ):
        raise ValueError("perm_hash must be a non-empty string without control characters")
    if (
        isinstance(ttl_seconds, bool)
        or not isinstance(ttl_seconds, int)
        or ttl_seconds < 1
        or ttl_seconds > MAX_EDGE_SIGNATURE_TTL_SECONDS
    ):
        raise ValueError(
            f"Invalid ttl_seconds for edge slice URL: expected integer in [1, {MAX_EDGE_SIGNATURE_TTL_SECONDS}]"
        )
    if not isinstance(signing_key, (bytes, bytearray)) or len(signing_key) < MIN_EDGE_SECRET_BYTES:
        raise ValueError(f"signing_key must be bytes of at least {MIN_EDGE_SECRET_BYTES} bytes")
    if path_style not in ("version_prefix", "domain_first"):
        raise ValueError(f"Unsupported path_style: {path_style!r}")

    effective_now = int(math.floor(time.time() if now_sec is None else float(now_sec)))
    expires_at_sec = effective_now + ttl_seconds
    canonical = build_canonical_edge_payload(
        domain_id=domain_id,
        data_version=data_version,
        artifact_path=artifact_path,
        ep=security_epoch,
        exp=expires_at_sec,
        perm_hash=perm_hash,
    )
    digest = hmac.new(bytes(signing_key), canonical.encode("utf-8"), hashlib.sha256).digest()
    sig = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")

    encoded_domain = _encode_uri_component(domain_id)
    encoded_version = _encode_uri_component(data_version)
    encoded_artifact = "/".join(_encode_uri_component(seg) for seg in segments)
    encoded_ph = _encode_uri_component(perm_hash)

    if path_style == "version_prefix":
        prefix = f"/slices/v={encoded_version}/{encoded_domain}/{encoded_artifact}"
    else:
        prefix = f"/slices/{encoded_domain}/{encoded_version}/{encoded_artifact}"

    url = f"{prefix}?exp={expires_at_sec}&ep={security_epoch}&ph={encoded_ph}&sig={sig}"
    expires_at = (
        dt.datetime.fromtimestamp(expires_at_sec, dt.timezone.utc)
        .strftime("%Y-%m-%dT%H:%M:%S.000Z")
    )
    return SignedEdgeSliceUrl(
        url=url,
        path_style=path_style,
        expires_at_sec=expires_at_sec,
        expires_at=expires_at,
    )


def _extract_param_lists(
    search_params: str | Mapping[str, str | Sequence[str]] | Sequence[tuple[str, str]],
) -> dict[str, list[str]]:
    grouped: dict[str, list[str]] = {}
    if isinstance(search_params, str):
        raw = search_params
        if "?" in raw:
            raw = raw.split("?", 1)[1]
        if "#" in raw:
            raw = raw.split("#", 1)[0]
        raw = raw.lstrip("?")
        for k, v in urllib.parse.parse_qsl(raw, keep_blank_values=True):
            grouped.setdefault(k, []).append(v)
        return grouped

    if isinstance(search_params, Mapping):
        for k, v in search_params.items():
            key = str(k)
            if isinstance(v, str):
                grouped.setdefault(key, []).append(v)
            elif isinstance(v, Sequence):
                grouped.setdefault(key, []).extend(str(item) for item in v)
            else:
                grouped.setdefault(key, []).append(str(v))
        return grouped

    for k, v in search_params:
        grouped.setdefault(str(k), []).append(str(v))
    return grouped


def _decode_base64url_unpadded(sig: str) -> bytes | None:
    if not _BASE64URL_PATTERN.fullmatch(sig):
        return None
    pad_len = (-len(sig)) % 4
    if pad_len == 3:
        return None
    try:
        return base64.urlsafe_b64decode(sig + ("=" * pad_len))
    except (binascii.Error, ValueError):
        return None


def verify_edge_slice_signature(
    domain_id: str,
    data_version: str,
    artifact_path: str,
    search_params: str | Mapping[str, str | Sequence[str]] | Sequence[tuple[str, str]],
    *,
    current_security_epoch: int,
    kill_switch_active: bool = False,
    signing_key: bytes,
    now_sec: float | int | None = None,
    max_ttl_seconds: int = MAX_EDGE_SIGNATURE_TTL_SECONDS,
) -> VerifyEdgeSliceResult:
    """Verify an edge slice signature in constant time with fail-closed security checks."""
    if not isinstance(signing_key, (bytes, bytearray)) or len(signing_key) < MIN_EDGE_SECRET_BYTES:
        raise ValueError(f"signing_key must be bytes of at least {MIN_EDGE_SECRET_BYTES} bytes")

    if kill_switch_active:
        return VerifyEdgeSliceResult(
            ok=False,
            status_code=403,
            code="KILL_SWITCH_ACTIVE",
            message="Emergency kill-switch is active",
            action="PURGE_LOCAL_CACHE",
            reason="kill_switch_active",
        )

    if (
        not isinstance(domain_id, str)
        or not isinstance(data_version, str)
        or not isinstance(artifact_path, str)
        or _CONTROL_CHAR_PATTERN.search(domain_id) is not None
        or _CONTROL_CHAR_PATTERN.search(data_version) is not None
        or _CONTROL_CHAR_PATTERN.search(artifact_path) is not None
    ):
        return VerifyEdgeSliceResult(
            ok=False,
            status_code=403,
            code="EDGE_SIGNATURE_INVALID",
            message="Unsafe control characters in edge slice path",
            reason="control_char_rejected",
        )

    try:
        _assert_valid_domain_and_version(domain_id, data_version)
        _validate_artifact_path(artifact_path)
    except ValueError as exc:
        return VerifyEdgeSliceResult(
            ok=False,
            status_code=403,
            code="EDGE_SIGNATURE_INVALID",
            message=str(exc),
            reason="unsafe_slice_identity",
        )

    params = _extract_param_lists(search_params)
    exp_values = params.get("exp", [])
    ep_values = params.get("ep", [])
    ph_values = params.get("ph", [])
    sig_values = params.get("sig", [])

    if (
        len(exp_values) != 1
        or len(ep_values) != 1
        or len(ph_values) != 1
        or len(sig_values) != 1
    ):
        return VerifyEdgeSliceResult(
            ok=False,
            status_code=403,
            code="EDGE_SIGNATURE_INVALID",
            message="Missing or duplicate edge slice signature parameters",
            reason="missing_or_duplicate_params",
        )

    raw_exp = exp_values[0]
    raw_ep = ep_values[0]
    perm_hash = ph_values[0]
    sig = sig_values[0]

    if (
        not raw_exp
        or not raw_ep
        or not perm_hash
        or not perm_hash.strip()
        or _CONTROL_CHAR_PATTERN.search(perm_hash) is not None
        or not sig
        or _STRICT_POSITIVE_INT_PATTERN.fullmatch(raw_exp) is None
        or _STRICT_POSITIVE_INT_PATTERN.fullmatch(raw_ep) is None
        or _BASE64URL_PATTERN.fullmatch(sig) is None
    ):
        return VerifyEdgeSliceResult(
            ok=False,
            status_code=403,
            code="EDGE_SIGNATURE_INVALID",
            message="Missing or malformed edge slice signature parameters",
            reason="missing_or_malformed_params",
        )

    exp = int(raw_exp)
    ep = int(raw_ep)
    if exp <= 0 or ep < 1:
        return VerifyEdgeSliceResult(
            ok=False,
            status_code=403,
            code="EDGE_SIGNATURE_INVALID",
            message="Invalid edge slice epoch or expiration claim",
            reason="invalid_numeric_claims",
        )

    canonical = build_canonical_edge_payload(
        domain_id=domain_id,
        data_version=data_version,
        artifact_path=artifact_path,
        ep=ep,
        exp=exp,
        perm_hash=perm_hash,
    )
    expected_digest = hmac.new(bytes(signing_key), canonical.encode("utf-8"), hashlib.sha256).digest()
    expected_sig = base64.urlsafe_b64encode(expected_digest).rstrip(b"=").decode("ascii")
    actual_digest = _decode_base64url_unpadded(sig)

    if (
        actual_digest is None
        or len(actual_digest) != len(expected_digest)
        or not hmac.compare_digest(actual_digest, expected_digest)
        or not hmac.compare_digest(expected_sig, sig)
    ):
        return VerifyEdgeSliceResult(
            ok=False,
            status_code=403,
            code="EDGE_SIGNATURE_INVALID",
            message="Invalid edge slice signature",
            reason="invalid_signature",
        )

    if ep != current_security_epoch:
        return VerifyEdgeSliceResult(
            ok=False,
            status_code=403,
            code="SESSION_REVOKED",
            message="Edge slice signature security epoch mismatch",
            action="PURGE_LOCAL_CACHE",
            reason="epoch_mismatch",
        )

    effective_now = int(math.floor(time.time() if now_sec is None else float(now_sec)))
    effective_max_ttl = min(int(max_ttl_seconds), MAX_EDGE_SIGNATURE_TTL_SECONDS)
    remaining_sec = exp - effective_now
    if remaining_sec <= 0 or remaining_sec > effective_max_ttl:
        return VerifyEdgeSliceResult(
            ok=False,
            status_code=403,
            code="EDGE_SIGNATURE_EXPIRED",
            message="Edge slice signature has expired or exceeds maximum TTL",
            reason="ttl_expired_or_excessive",
        )

    return VerifyEdgeSliceResult(
        ok=True,
        status_code=200,
        ep=ep,
        exp=exp,
        perm_hash=perm_hash,
    )


def sanitize_signed_url(url: str) -> str:
    """Redact `sig=...` values (and URL userinfo) from a signed URL for safe receipts and logs."""
    if not isinstance(url, str) or not url:
        return ""
    cleaned = _SIG_QUERY_PARAM_PATTERN.sub(r"\1[REDACTED]", url)
    parsed = urllib.parse.urlsplit(cleaned)
    if parsed.netloc and "@" in parsed.netloc:
        _, host_part = parsed.netloc.rsplit("@", 1)
        cleaned = urllib.parse.urlunsplit(
            (parsed.scheme, f"[REDACTED]@{host_part}", parsed.path, parsed.query, parsed.fragment)
        )
        cleaned = _SIG_QUERY_PARAM_PATTERN.sub(r"\1[REDACTED]", cleaned)
    return cleaned


__all__ = [
    "DEFAULT_EDGE_SIGNATURE_TTL_SECONDS",
    "EdgeSlicePathStyle",
    "MAX_EDGE_SIGNATURE_TTL_SECONDS",
    "MIN_EDGE_SECRET_BYTES",
    "ParsedEdgeSlicePath",
    "SignedEdgeSliceUrl",
    "VerifyEdgeSliceResult",
    "build_canonical_edge_payload",
    "derive_edge_signing_key",
    "parse_edge_slice_path",
    "sanitize_signed_url",
    "sign_edge_slice_url",
    "verify_edge_slice_signature",
]
