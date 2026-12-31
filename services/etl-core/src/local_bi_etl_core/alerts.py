from __future__ import annotations

import base64
import datetime as dt
import hashlib
import hmac
import json
import logging
import os
import re
import threading
import time
import urllib.parse
from dataclasses import dataclass, field
from typing import Any, Callable, Literal, Mapping, Protocol, Sequence, runtime_checkable

from .runtime_kit import (
    HttpTransport,
    UpstreamTransportError,
    UrllibHttpTransport,
    is_upstream_transport_error,
)

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
AlertSeverity = Literal["info", "warning", "critical"]

_LOG_LEVEL_BY_SEVERITY: dict[str, int] = {
    "info": logging.INFO,
    "warning": logging.WARNING,
    "critical": logging.ERROR,
}
_BEARER_TOKEN_PATTERN = re.compile(r"(Bearer\s+)[^\s\"',;]+", re.IGNORECASE)
_EMBEDDED_URL_PATTERN = re.compile(r"https?://[^\s\"'<>]+", re.IGNORECASE)
_SENSITIVE_ENV_NAMES: tuple[str, ...] = (
    "FEISHU_APP_SECRET",
    "AUTH_SESSION_SECRET",
    "AUTH_EDGE_SIGNING_SECRET",
    "CERBOS_ADMIN_PASS",
    "CONTROL_PLANE_PG_URL",
    "OBJECT_STORAGE_SECRET_ACCESS_KEY",
    "OBJECT_STORAGE_SESSION_TOKEN",
    "ETL_ALERT_WEBHOOK_URL",
    "ETL_ALERT_WEBHOOK_SECRET",
    "REPORT_WEBHOOK_URL",
    "REPORT_WEBHOOK_SECRET",
)


class AlertDeliveryError(RuntimeError):
    """Raised when an alert notifier fails to deliver an alert event."""


def sanitize_webhook_url(url: str) -> str:
    """Redact webhook path tokens, userinfo, and query parameters from a URL."""
    raw = (url or "").strip()
    if not raw:
        return ""
    parsed = urllib.parse.urlsplit(raw)
    if not parsed.scheme or not parsed.netloc:
        return "[REDACTED_URL]"

    netloc = parsed.netloc
    if "@" in netloc:
        _, host_part = netloc.rsplit("@", 1)
        netloc = f"[REDACTED]@{host_part}"

    path = parsed.path or ""
    if "/hook/" in path:
        prefix, _, _ = path.partition("/hook/")
        path = f"{prefix}/hook/[REDACTED]"
    elif path and path != "/":
        parts = path.rsplit("/", 1)
        if len(parts) == 2 and parts[1]:
            path = f"{parts[0]}/[REDACTED]"

    query = "[REDACTED]" if parsed.query else ""
    return urllib.parse.urlunsplit((parsed.scheme, netloc, path, query, ""))


def _sanitize_embedded_url(url: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    if not parsed.scheme or not parsed.netloc:
        return url
    has_userinfo = "@" in parsed.netloc
    has_hook = "/hook/" in parsed.path
    has_query = bool(parsed.query)
    if not (has_userinfo or has_hook or has_query):
        return url
    netloc = parsed.netloc
    if has_userinfo:
        _, host_part = netloc.rsplit("@", 1)
        netloc = f"[REDACTED]@{host_part}"
    path = parsed.path or ""
    if has_hook:
        prefix, _, _ = path.partition("/hook/")
        path = f"{prefix}/hook/[REDACTED]"
    query = "[REDACTED]" if has_query else ""
    return urllib.parse.urlunsplit((parsed.scheme, netloc, path, query, ""))


def sanitize_sensitive_text(
    text: str,
    *,
    extra_secrets: Sequence[str | None] = (),
) -> str:
    """Redact Bearer tokens, embedded URL secrets/queries, env secrets, and explicit secrets."""
    if not text:
        return text
    cleaned = _BEARER_TOKEN_PATTERN.sub(r"\1[REDACTED]", text)
    cleaned = _EMBEDDED_URL_PATTERN.sub(lambda m: _sanitize_embedded_url(m.group(0)), cleaned)

    candidates: list[str] = []
    for env_name in _SENSITIVE_ENV_NAMES:
        val = os.environ.get(env_name, "").strip()
        if len(val) >= 4:
            candidates.append(val)
        if env_name == "ETL_ALERT_WEBHOOK_URL" and "/hook/" in val:
            _, _, hook_tok = val.partition("/hook/")
            hook_tok = hook_tok.split("?", 1)[0].strip()
            if len(hook_tok) >= 4:
                candidates.append(hook_tok)
    for extra in extra_secrets:
        val = (extra or "").strip()
        if len(val) >= 4:
            candidates.append(val)
        if "/hook/" in val:
            _, _, hook_tok = val.partition("/hook/")
            hook_tok = hook_tok.split("?", 1)[0].strip()
            if len(hook_tok) >= 4:
                candidates.append(hook_tok)

    for sec in candidates:
        if sec in cleaned:
            cleaned = cleaned.replace(sec, "[REDACTED]")
    return cleaned


def _sanitize_text(text: str, secrets: Sequence[str] = ()) -> str:
    return sanitize_sensitive_text(text, extra_secrets=secrets)


def _sanitize_value(value: Any, secrets: Sequence[str] = ()) -> Any:
    if isinstance(value, str):
        return sanitize_sensitive_text(value, extra_secrets=secrets)
    if isinstance(value, Mapping):
        return {str(k): _sanitize_value(v, secrets) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_sanitize_value(v, secrets) for v in value]
    return value


@dataclass(frozen=True)
class AlertEvent:
    event_id: str
    domain_id: str
    batch_id: str
    data_version: str
    severity: AlertSeverity
    code: str
    title: str
    message: str
    gate_name: str | None = None
    retained_version: str | None = None
    is_synthetic: bool = True
    source_mode: str = "local-synthetic"
    occurred_at: str = ""
    details: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not self.occurred_at:
            object.__setattr__(self, "occurred_at", dt.datetime.now(TZ_UTC8).isoformat())

    def to_dict(self) -> dict[str, Any]:
        return {
            "event_id": self.event_id,
            "domain_id": self.domain_id,
            "batch_id": self.batch_id,
            "data_version": self.data_version,
            "severity": self.severity,
            "code": self.code,
            "title": self.title,
            "message": self.message,
            "gate_name": self.gate_name,
            "retained_version": self.retained_version,
            "is_synthetic": self.is_synthetic,
            "source_mode": self.source_mode,
            "occurred_at": self.occurred_at,
            "details": dict(self.details),
        }


@runtime_checkable
class AlertNotifier(Protocol):
    def notify(self, event: AlertEvent) -> None: ...


class InMemoryAlertNotifier:
    """Thread-safe in-memory AlertNotifier for tests and inspection."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._events: list[AlertEvent] = []

    @property
    def events(self) -> list[AlertEvent]:
        with self._lock:
            return list(self._events)

    def notify(self, event: AlertEvent) -> None:
        with self._lock:
            self._events.append(event)

    def clear(self) -> None:
        with self._lock:
            self._events.clear()


class LogAlertNotifier:
    """Structured JSON logger AlertNotifier."""

    def __init__(
        self,
        *,
        logger: logging.Logger | None = None,
        sink: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        self._logger = logger or logging.getLogger("local_bi_etl_core.alerts")
        self._sink = sink

    def notify(self, event: AlertEvent) -> None:
        payload = event.to_dict()
        if self._sink is not None:
            self._sink(payload)
            return
        level = _LOG_LEVEL_BY_SEVERITY.get(event.severity, logging.WARNING)
        self._logger.log(level, "%s", json.dumps(payload, ensure_ascii=False))


class CompositeAlertNotifier:
    """Fan-out AlertNotifier that optionally isolates delivery failures."""

    def __init__(
        self,
        notifiers: Sequence[AlertNotifier],
        *,
        swallow_errors: bool = False,
    ) -> None:
        self._notifiers = list(notifiers)
        self._swallow_errors = bool(swallow_errors)
        self._lock = threading.RLock()
        self._errors: list[tuple[str, str]] = []

    @property
    def errors(self) -> list[tuple[str, str]]:
        with self._lock:
            return list(self._errors)

    def notify(self, event: AlertEvent) -> None:
        for notifier in self._notifiers:
            try:
                notifier.notify(event)
            except Exception as exc:
                if not self._swallow_errors:
                    raise
                with self._lock:
                    self._errors.append((type(notifier).__name__, str(exc)))


class FeishuWebhookAlertNotifier:
    """Feishu custom bot webhook notifier with optional HMAC-SHA256 signing and zero secret leakage."""

    def __init__(
        self,
        webhook_url: str,
        *,
        secret: str | None = None,
        transport: HttpTransport | None = None,
        timeout: float = 10.0,
        clock: Callable[[], float] | None = None,
    ) -> None:
        raw_url = (webhook_url or "").strip()
        parsed = urllib.parse.urlsplit(raw_url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError(f"Invalid Feishu webhook URL: {sanitize_webhook_url(raw_url)}")
        self._webhook_url = raw_url
        self._sanitized_url = sanitize_webhook_url(raw_url)
        self._secret = (secret or "").strip() or None
        self._transport = transport or UrllibHttpTransport()
        self._timeout = float(timeout)
        self._clock = clock or time.time

    def __repr__(self) -> str:
        return f"FeishuWebhookAlertNotifier(webhook_url={self._sanitized_url!r}, signed={bool(self._secret)})"

    def _secrets_for_redaction(self) -> tuple[str, ...]:
        items: list[str] = [self._webhook_url]
        parsed = urllib.parse.urlsplit(self._webhook_url)
        if parsed.path and "/hook/" in parsed.path:
            _, _, token = parsed.path.partition("/hook/")
            if token:
                items.append(token)
        if self._secret:
            items.append(self._secret)
        return tuple(items)

    def _sign_payload(self, timestamp: str) -> str:
        assert self._secret is not None
        string_to_sign = f"{timestamp}\n{self._secret}"
        digest = hmac.new(
            string_to_sign.encode("utf-8"),
            b"",
            digestmod=hashlib.sha256,
        ).digest()
        return base64.b64encode(digest).decode("utf-8")

    def build_payload(self, event: AlertEvent) -> dict[str, Any]:
        secrets = self._secrets_for_redaction()
        sanitized_details = _sanitize_value(event.details, secrets)
        sanitized_message = _sanitize_text(event.message, secrets)
        sanitized_title = _sanitize_text(event.title, secrets)

        template = "red" if event.severity == "critical" else ("orange" if event.severity == "warning" else "blue")
        detail_lines = [
            f"**Severity**: {event.severity}",
            f"**Domain**: {event.domain_id}",
            f"**Batch ID**: {event.batch_id}",
            f"**Data Version**: {event.data_version}",
            f"**Gate**: {event.gate_name or 'N/A'}",
            f"**Retained Version**: {event.retained_version or 'N/A'}",
            f"**Mode**: {event.source_mode} (synthetic={event.is_synthetic})",
            f"**Message**: {sanitized_message}",
        ]
        if sanitized_details:
            detail_lines.append(
                f"**Details**: `{json.dumps(sanitized_details, ensure_ascii=False, sort_keys=True)}`"
            )

        payload: dict[str, Any] = {
            "msg_type": "interactive",
            "card": {
                "header": {
                    "template": template,
                    "title": {
                        "tag": "plain_text",
                        "content": f"[{event.severity.upper()}] {sanitized_title}",
                    },
                },
                "elements": [
                    {
                        "tag": "markdown",
                        "content": "\n".join(detail_lines),
                    }
                ],
            },
            "meta": {
                "event_id": event.event_id,
                "severity": event.severity,
                "code": event.code,
                "domain_id": event.domain_id,
                "batch_id": event.batch_id,
                "data_version": event.data_version,
                "gate_name": event.gate_name,
                "retained_version": event.retained_version,
                "is_synthetic": event.is_synthetic,
                "source_mode": event.source_mode,
                "occurred_at": event.occurred_at,
                "title": sanitized_title,
                "message": sanitized_message,
                "details": sanitized_details,
            },
        }
        if self._secret is not None:
            ts = str(int(self._clock()))
            payload["timestamp"] = ts
            payload["sign"] = self._sign_payload(ts)
        return payload

    def notify(self, event: AlertEvent) -> None:
        secrets = self._secrets_for_redaction()
        payload = self.build_payload(event)
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            resp = self._transport.request(
                "POST",
                self._webhook_url,
                headers={"Content-Type": "application/json; charset=utf-8"},
                body=body,
                timeout=self._timeout,
            )
        except RuntimeError as exc:
            if not is_upstream_transport_error(exc):
                raise
            raise AlertDeliveryError(
                f"Webhook transport failed for {self._sanitized_url}: "
                f"{_sanitize_text(str(exc), secrets)}"
            ) from exc

        if resp.status >= 400:
            body_preview = _sanitize_text(
                resp.body.decode("utf-8", errors="replace")[:200],
                secrets,
            )
            raise AlertDeliveryError(
                f"Webhook HTTP {resp.status} from {self._sanitized_url}: {body_preview}"
            )

        if resp.body:
            try:
                parsed = json.loads(resp.body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed = None
            if isinstance(parsed, dict):
                code = parsed.get("code", parsed.get("StatusCode", 0))
                if code != 0:
                    msg = _sanitize_text(
                        str(parsed.get("msg") or parsed.get("StatusMessage") or "unknown error"),
                        secrets,
                    )
                    raise AlertDeliveryError(
                        f"Webhook API error code={code} from {self._sanitized_url}: {msg}"
                    )


def build_alert_notifier_from_env(
    env: Mapping[str, str] | None = None,
    *,
    transport: HttpTransport | None = None,
) -> AlertNotifier:
    """Build FeishuWebhookAlertNotifier if ETL_ALERT_WEBHOOK_URL is set, else LogAlertNotifier."""
    source = os.environ if env is None else env
    webhook_url = (source.get("ETL_ALERT_WEBHOOK_URL") or "").strip()
    secret = (source.get("ETL_ALERT_WEBHOOK_SECRET") or "").strip() or None
    if webhook_url:
        return FeishuWebhookAlertNotifier(
            webhook_url,
            secret=secret,
            transport=transport,
        )
    return LogAlertNotifier()


__all__ = [
    "AlertDeliveryError",
    "AlertEvent",
    "AlertNotifier",
    "AlertSeverity",
    "CompositeAlertNotifier",
    "FeishuWebhookAlertNotifier",
    "InMemoryAlertNotifier",
    "LogAlertNotifier",
    "build_alert_notifier_from_env",
    "sanitize_sensitive_text",
    "sanitize_webhook_url",
]
