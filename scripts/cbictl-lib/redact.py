"""Secret redaction and safe logging utilities for cbictl."""

from __future__ import annotations

import base64
import re
import urllib.parse
from typing import Any, Iterable

REDACTED = "[REDACTED]"

SENSITIVE_KEY_TOKENS = (
    "SECRET",
    "TOKEN",
    "PASSWORD",
    "PASSWD",
    "PASS",
    "DSN",
    "KEY",
    "CREDENTIAL",
    "JWT",
    "COOKIE",
    "PRIVATE",
    "SIGNATURE",
    "DATABASE_URL",
    "PG_URL",
    "CONNECTION_STRING",
    "AUTHORIZATION",
    "WEBHOOK",
    "ENCRYPT",
    "SIGNING",
    "CERT",
)

# Explicit non-secret keys that might otherwise contain a sensitive substring.
NON_SECRET_KEYS = frozenset(
    {
        "CBI_KUBECONFIG",
        "KUBECONFIG",
        "CBI_CONTEXT",
        "CBI_NAMESPACE",
        "CBI_ETL_NAMESPACE",
        "CBI_STATUS_NAMESPACE",
        "CBI_REGISTRY",
        "CBI_ALLOWED_REGISTRIES",
        "CBI_IMAGE_REPO_PREFIX",
        "CBI_STRATEGY",
        "CBI_DEFAULT_SLOT",
        "CBI_REPLICAS",
        "CBI_APP_BASE_URL",
        "CBI_API_BASE_URL",
        "CBI_STATUSPAGE_URL",
        "CBI_VICTORIAMETRICS_URL",
        "VICTORIA_METRICS_ENDPOINT",
        "CBI_ALLOWED_NAMESPACES",
        "BI_ACTIVE_DOMAIN",
        "VITE_BI_DOMAIN",
        "API_PORT",
        "OBJECT_STORAGE_ADDRESSING_STYLE",
        "OBJECT_STORAGE_DRIVER",
        "OBJECT_STORAGE_REGION",
        "OBJECT_STORAGE_BUCKET",
        "OBJECT_STORAGE_PREFIX",
        "OBJECT_STORAGE_SIGNING_PROTOCOL",
        "OBJECT_STORAGE_SIGNING_SERVICE",
        "OBJECT_STORAGE_ALLOW_INSECURE_HTTP",
        "FEISHU_USER_ID_TYPE",
        "AUTH_PROVIDER",
        "AUTH_ALLOW_MOCK_LOGIN",
        "AUTH_ALLOW_GUEST",
        "AUTH_ALLOWED_ORIGINS",
        "AUTH_SESSION_TTL_SECONDS",
        "AUTH_JWT_TTL_SECONDS",
        "COOKIE_SECURE",
        "CONTROL_PLANE_DRIVER",
        "CERBOS_MODE",
        "CERBOS_RUNTIME_ENV",
        "ADMIN_SECRET_NAME",
        "SECRET_NAME",
        "SECRET_KEY_NAMES",
        "REDACTED_KEY_COUNT",
    }
)

_URL_CRED_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^/\s?#\"'<>]+)@")
_INLINE_KV_SECRET_RE = re.compile(
    r"(?i)(^|[^A-Za-z0-9_])"
    r"([A-Za-z0-9_]*(?:token|secret|password|passwd|pass|api_?key|access_?key|private_?key|dsn|jwt|authorization|cookie|signature|webhook_?url|encrypt_?key))"
    r"([\"']?\s*[=:]\s*)"
    r"(?:\"[^\"]*\"|'[^']*'|[^\s,;\"'}\]]+)"
)
_BEARER_RE = re.compile(r"(?i)(bearer\s+)([A-Za-z0-9._~+/=-]+)")


def is_sensitive_key(key: str) -> bool:
    """Return True when a configuration key should be redacted in logs, stdout, and receipts."""
    upper = key.strip().upper()
    if not upper:
        return False
    if upper in NON_SECRET_KEYS:
        return False
    return any(token in upper for token in SENSITIVE_KEY_TOKENS)


def redact_url_credentials(value: str) -> str:
    """Scrub embedded userinfo (user:pass@ or public_key@) from URLs."""
    return _URL_CRED_RE.sub(rf"\1{REDACTED}@", value)


def _expand_secret_variants(known_secrets: Iterable[str]) -> list[str]:
    variants: set[str] = set()
    for secret in known_secrets:
        if not isinstance(secret, str) or len(secret) < 4:
            continue
        variants.add(secret)
        quoted = urllib.parse.quote(secret, safe="")
        if quoted != secret:
            variants.add(quoted)
        b64 = base64.b64encode(secret.encode("utf-8")).decode("ascii")
        if len(b64) >= 6:
            variants.add(b64)
    return sorted(variants, key=len, reverse=True)


def redact_text(value: str, known_secrets: Iterable[str] = ()) -> str:
    """Redact credentials in URLs, inline key=val/JSON pairs, bearer headers, and known secret literals."""
    out = redact_url_credentials(value)
    out = _BEARER_RE.sub(rf"\1{REDACTED}", out)
    out = _INLINE_KV_SECRET_RE.sub(rf"\1\2\3{REDACTED}", out)
    for secret in _expand_secret_variants(known_secrets):
        out = out.replace(secret, REDACTED)
    return out


def redact_mapping(mapping: dict[str, Any], known_secrets: Iterable[str] = ()) -> dict[str, Any]:
    """Recursively redact sensitive keys and credential-bearing strings in a dictionary."""
    redacted: dict[str, Any] = {}
    secrets = list(known_secrets)
    for k, v in mapping.items():
        key_str = str(k)
        if is_sensitive_key(key_str):
            redacted[key_str] = REDACTED if (v not in (None, "")) else ""
        else:
            redacted[key_str] = redact_value(v, secrets)
    return redacted


def redact_value(value: Any, known_secrets: Iterable[str] = ()) -> Any:
    """Recursively redact a JSON-compatible value."""
    if isinstance(value, dict):
        return redact_mapping(value, known_secrets)
    if isinstance(value, list):
        return [redact_value(item, known_secrets) for item in value]
    if isinstance(value, str):
        return redact_text(value, known_secrets)
    return value


def extract_url_secret_components(value: str, *, include_username: bool = False) -> list[str]:
    """Extract embedded credential components (password, unquoted password, optional user) from a URL."""
    raw = value.strip()
    if "://" not in raw or "@" not in raw:
        return []
    out: list[str] = []
    try:
        parsed = urllib.parse.urlsplit(raw)
    except ValueError:
        return out
    if parsed.password:
        out.append(parsed.password)
        unquoted_pw = urllib.parse.unquote(parsed.password)
        if unquoted_pw and unquoted_pw != parsed.password:
            out.append(unquoted_pw)
    if include_username and parsed.username and parsed.scheme in ("http", "https", "postgres", "postgresql", "redis"):
        out.append(parsed.username)
        unquoted_user = urllib.parse.unquote(parsed.username)
        if unquoted_user and unquoted_user != parsed.username:
            out.append(unquoted_user)
    return out


def extract_known_secrets(env_vars: dict[str, str]) -> list[str]:
    """Collect non-empty values for sensitive keys so they can be scrubbed from arbitrary text."""
    secrets: list[str] = []
    for k, v in env_vars.items():
        if not isinstance(v, str) or not v:
            continue
        if is_sensitive_key(k):
            secrets.append(v)
            # Also register parsed URL passwords (e.g., DB passwords containing '@') so standalone password
            # echoes from psql/libpq or URL-split error messages are always scrubbed.
            secrets.extend(extract_url_secret_components(v, include_username=False))
        else:
            secrets.extend(extract_url_secret_components(v, include_username=True))
    return secrets


def parse_dsn_safe(dsn: str) -> dict[str, Any]:
    """Extract non-secret host and project info from a GlitchTip/Sentry DSN without leaking the key."""
    raw = dsn.strip()
    if not raw:
        return {"configured": False, "scheme": None, "host": None, "health_url": None}
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return {"configured": True, "valid": False, "scheme": None, "host": None, "health_url": None}
    host = parsed.hostname
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    netloc = f"{host}:{parsed.port}" if parsed.port is not None else host
    project_id = parsed.path.strip("/").split("/")[-1] if parsed.path.strip("/") else None
    health_url = f"{parsed.scheme}://{netloc}/_health/"
    return {
        "configured": True,
        "valid": True,
        "scheme": parsed.scheme,
        "host": netloc,
        "project_id": project_id,
        "health_url": health_url,
    }
