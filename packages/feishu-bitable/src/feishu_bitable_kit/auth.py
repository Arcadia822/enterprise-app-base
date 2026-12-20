from __future__ import annotations

import json
import math
import os
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Protocol, runtime_checkable


class UpstreamTransportError(RuntimeError):
    """Raised when an HTTP transport call fails at the network or socket layer."""


class AuthConfigurationError(ValueError):
    """Raised when Feishu authentication credentials or endpoint configuration are invalid."""


@dataclass(frozen=True)
class HttpResponse:
    status: int
    headers: Mapping[str, str]
    body: bytes


@runtime_checkable
class HttpTransport(Protocol):
    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse: ...


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Fail-closed redirect handler that prevents urllib from following 3xx responses or forwarding Authorization."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        return None


class UrllibHttpTransport:
    """Default stdlib HTTP transport converting HTTPError into HttpResponse without following redirects."""

    def __init__(self) -> None:
        self._opener = urllib.request.build_opener(_NoRedirectHandler())

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 20.0,
    ) -> HttpResponse:
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme not in ("https", "http") or not parsed.netloc:
            raise UpstreamTransportError(f"Unsupported or invalid HTTP URL scheme: {parsed.scheme!r}")

        req = urllib.request.Request(
            url,
            data=body,
            headers=dict(headers or {}),
            method=method.upper(),
        )
        try:
            with self._opener.open(req, timeout=timeout) as resp:  # noqa: S310 - scheme validated above; redirects disabled
                status = int(getattr(resp, "status", None) or resp.getcode())
                resp_headers = {str(k): str(v) for k, v in resp.headers.items()}
                resp_body = resp.read()
                return HttpResponse(status=status, headers=resp_headers, body=resp_body)
        except urllib.error.HTTPError as exc:
            try:
                err_headers = {str(k): str(v) for k, v in exc.headers.items()} if exc.headers else {}
                try:
                    err_body = exc.read() or b""
                except OSError:
                    err_body = b""
                return HttpResponse(status=int(exc.code), headers=err_headers, body=err_body)
            finally:
                exc.close()
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise UpstreamTransportError(f"Upstream HTTP transport failure: {type(exc).__name__}") from exc


_OP_SAFE_ENV_KEYS = frozenset(
    {
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "TMPDIR",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_RUNTIME_DIR",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "no_proxy",
        "OP_SERVICE_ACCOUNT_TOKEN",
        "OP_CONNECT_HOST",
        "OP_CONNECT_TOKEN",
        "OP_ACCOUNT",
        "OP_BIOMETRIC_UNLOCK_ENABLED",
        "OP_CONFIG_DIR",
        "OP_FORMAT",
    }
)


def _build_clean_op_env(source_env: Mapping[str, str]) -> dict[str, str]:
    clean: dict[str, str] = {}
    for key, val in source_env.items():
        if key in _OP_SAFE_ENV_KEYS or key.startswith("OP_SESSION_"):
            clean[key] = val
    return clean


def _validate_op_ref(op_ref: str, label: str) -> str:
    if not isinstance(op_ref, str):
        raise AuthConfigurationError(f"Invalid {label}: reference must be a string")
    cleaned = op_ref.strip()
    if not cleaned.startswith("op://") or len(cleaned) <= len("op://"):
        raise AuthConfigurationError(f"Invalid {label}: reference must start with 'op://'")
    if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cleaned):
        raise AuthConfigurationError(
            f"Invalid {label}: reference must not contain whitespace or control characters"
        )
    return cleaned


def resolve_secret_from_env_or_op(
    env_name: str,
    op_ref_env_name: str | None = None,
    *,
    env: Mapping[str, str] | None = None,
    timeout: float = 10.0,
) -> str:
    """Resolve an API secret from an environment variable or 1Password op:// reference."""
    source_env = os.environ if env is None else env
    direct = (source_env.get(env_name) or "").strip()
    if direct:
        return direct

    if op_ref_env_name:
        raw_op_ref = (source_env.get(op_ref_env_name) or "").strip()
        if raw_op_ref:
            op_ref = _validate_op_ref(raw_op_ref, op_ref_env_name)
            try:
                proc = subprocess.run(
                    ["op", "read", "--", op_ref],
                    capture_output=True,
                    text=True,
                    check=False,
                    timeout=timeout,
                    env=_build_clean_op_env(source_env),
                )
            except subprocess.TimeoutExpired as exc:
                raise RuntimeError(
                    f"Timed out reading secret from {op_ref_env_name} via op CLI"
                ) from exc
            except OSError as exc:
                raise AuthConfigurationError(
                    f"Failed to execute op CLI for {op_ref_env_name}: {type(exc).__name__}"
                ) from exc
            if proc.returncode == 0:
                resolved = proc.stdout.strip()
                if resolved:
                    return resolved
                raise RuntimeError(f"Empty secret resolved from {op_ref_env_name} via op CLI")
            raise RuntimeError(
                f"Failed to read secret from {op_ref_env_name} via op CLI (exit_code={proc.returncode})"
            )

    raise RuntimeError(f"Missing required credential env var {env_name}")


def _validate_https_url(url: str, *, allow_insecure_http: bool, label: str) -> str:
    if not isinstance(url, str) or not url.strip():
        raise AuthConfigurationError(f"{label} must be a non-empty URL")
    normalized = url.strip()
    if "\\" in normalized or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in normalized):
        raise AuthConfigurationError(f"{label} must not contain whitespace, control characters, or backslashes")
    parsed = urllib.parse.urlsplit(normalized)
    allowed = ("https", "http") if allow_insecure_http else ("https",)
    if (
        parsed.scheme not in allowed
        or not parsed.netloc.strip()
        or parsed.username is not None
        or parsed.password is not None
        or "@" in parsed.netloc
        or parsed.query
        or parsed.fragment
    ):
        raise AuthConfigurationError(
            f"{label} must use {'https/http' if allow_insecure_http else 'https'} with a valid host and no userinfo/query/fragment"
        )
    return normalized


@dataclass
class _CachedToken:
    value: str
    expires_at: float


class FeishuAuthClient:
    """Tenant access token manager with in-memory caching and early renewal."""

    TOKEN_URL = "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal"
    DEFAULT_API_BASE_URL = "https://open.feishu.cn/open-apis"

    def __init__(
        self,
        app_id: str,
        app_secret: str,
        *,
        token_url: str = TOKEN_URL,
        refresh_skew_seconds: int = 300,
        clock: Callable[[], float] = time.monotonic,
        transport: HttpTransport | None = None,
        allow_insecure_http: bool = False,
    ) -> None:
        if not isinstance(app_id, str) or not app_id.strip():
            raise AuthConfigurationError("Feishu app_id must be a non-empty string")
        if not isinstance(app_secret, str) or not app_secret.strip():
            raise AuthConfigurationError("Feishu app_secret must be a non-empty string")
        if isinstance(refresh_skew_seconds, bool) or not isinstance(refresh_skew_seconds, int) or refresh_skew_seconds < 0:
            raise AuthConfigurationError("refresh_skew_seconds must be a non-negative integer")

        self._app_id = app_id.strip()
        self._app_secret = app_secret.strip()
        self._token_url = _validate_https_url(
            token_url,
            allow_insecure_http=allow_insecure_http,
            label="token_url",
        )
        self._skew = refresh_skew_seconds
        self._clock = clock
        self._transport: HttpTransport = transport or UrllibHttpTransport()
        self._cached: _CachedToken | None = None
        self._lock = threading.Lock()

    @classmethod
    def from_env(
        cls,
        *,
        app_id_env: str = "FEISHU_APP_ID",
        app_secret_env: str = "FEISHU_APP_SECRET",
        op_ref_env: str = "FEISHU_APP_SECRET_OP_REF",
        api_base_url_env: str = "FEISHU_API_BASE_URL",
        transport: HttpTransport | None = None,
        clock: Callable[[], float] = time.monotonic,
        allow_insecure_http: bool = False,
    ) -> FeishuAuthClient:
        app_id = os.environ.get(app_id_env, "").strip()
        if not app_id:
            raise AuthConfigurationError(f"Missing required env var {app_id_env}")

        app_secret = resolve_secret_from_env_or_op(app_secret_env, op_ref_env)
        api_base = os.environ.get(api_base_url_env, "").strip() or cls.DEFAULT_API_BASE_URL
        validated_base = _validate_https_url(
            api_base.rstrip("/"),
            allow_insecure_http=allow_insecure_http,
            label=api_base_url_env,
        )
        token_url = f"{validated_base}/auth/v3/tenant_access_token/internal"
        return cls(
            app_id,
            app_secret,
            token_url=token_url,
            clock=clock,
            transport=transport,
            allow_insecure_http=allow_insecure_http,
        )

    def get_tenant_access_token(self) -> str:
        with self._lock:
            now = self._clock()
            if self._cached is not None and now < (self._cached.expires_at - self._skew):
                return self._cached.value

            payload = json.dumps(
                {"app_id": self._app_id, "app_secret": self._app_secret},
                ensure_ascii=False,
            ).encode("utf-8")
            resp = self._transport.request(
                "POST",
                self._token_url,
                headers={"Content-Type": "application/json; charset=utf-8"},
                body=payload,
                timeout=15.0,
            )
            if resp.status != 200:
                raise RuntimeError(f"Feishu tenant token exchange failed: http_status={resp.status}")

            try:
                body = json.loads(resp.body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise RuntimeError("Feishu tenant token exchange returned invalid JSON") from exc

            if not isinstance(body, dict):
                raise RuntimeError("Feishu tenant token exchange returned non-object JSON payload")

            code = body.get("code")
            if type(code) is not int or code != 0:
                raise RuntimeError(f"Feishu tenant token exchange failed: code={code!r}")

            token = body.get("tenant_access_token")
            if not isinstance(token, str) or not token.strip():
                raise RuntimeError("Feishu tenant token exchange returned missing tenant_access_token")

            raw_expire = body.get("expire", 7200)
            if isinstance(raw_expire, bool) or not isinstance(raw_expire, (int, float)):
                raise RuntimeError("Feishu tenant token exchange returned non-numeric expire")
            ttl = float(raw_expire)
            if not math.isfinite(ttl) or ttl <= 0:
                raise RuntimeError("Feishu tenant token exchange returned non-positive expire")

            self._cached = _CachedToken(
                value=token,
                expires_at=now + ttl,
            )
            return self._cached.value
