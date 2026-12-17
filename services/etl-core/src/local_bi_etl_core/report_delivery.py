from __future__ import annotations

import base64
import datetime as dt
import hashlib
import hmac
import json
import threading
import time
import urllib.parse
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Literal, Protocol, Sequence, runtime_checkable

from feishu_bitable_kit import (
    FeishuAuthClient,
    HttpTransport,
    UpstreamTransportError,
    UrllibHttpTransport,
)

from .alerts import sanitize_sensitive_text, sanitize_webhook_url
from .protocols import ReportPayload, ReportScope

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))

DeliveryMode = Literal["dry-run", "fake-sink", "feishu-webhook", "feishu-app-bot"]
DeliveryChannelType = Literal["feishu_webhook", "feishu_app_bot", "fake_sink", "dry_run"]
ReceiveIdType = Literal["open_id", "union_id", "user_id", "chat_id", "email"]


class ReportDeliveryError(RuntimeError):
    """Raised when targeted report delivery fails."""


@dataclass(frozen=True)
class ReportTarget:
    target_key: str
    scope: ReportScope
    channel_type: DeliveryChannelType
    receive_id: str | None = None
    receive_id_type: ReceiveIdType = "chat_id"
    webhook_url: str | None = None
    webhook_secret: str | None = None
    display_name: str = ""


@dataclass(frozen=True)
class ReportDeliveryReceipt:
    target_key: str
    scope: ReportScope
    delivery_mode: DeliveryMode
    status: Literal["SENT", "DRY_RUN", "SKIPPED", "FAILED"]
    idempotency_key: str
    data_version: str
    is_synthetic: bool
    delivered_at: str
    message_id: str | None = None
    endpoint_sanitized: str = ""
    error: str | None = None
    preview: dict[str, Any] | None = None


@runtime_checkable
class ReportDeliveryAdapter(Protocol):
    mode: DeliveryMode

    def send_report(
        self,
        payload: ReportPayload,
        target: ReportTarget,
        *,
        idempotency_key: str,
        data_version: str,
        dry_run: bool = False,
    ) -> ReportDeliveryReceipt: ...


def _now_iso(wall_clock: Callable[[], float] | None = None) -> str:
    if wall_clock is None:
        return dt.datetime.now(TZ_UTC8).isoformat()
    return dt.datetime.fromtimestamp(wall_clock(), TZ_UTC8).isoformat()


def _sign_feishu_webhook(timestamp: str, secret: str) -> str:
    string_to_sign = f"{timestamp}\n{secret}"
    digest = hmac.new(
        string_to_sign.encode("utf-8"),
        b"",
        digestmod=hashlib.sha256,
    ).digest()
    return base64.b64encode(digest).decode("utf-8")


def _extract_url_secrets(raw_url: str | None, secret: str | None = None) -> tuple[str, ...]:
    items: list[str] = []
    cleaned_url = (raw_url or "").strip()
    if cleaned_url:
        items.append(cleaned_url)
        parsed = urllib.parse.urlsplit(cleaned_url)
        if parsed.password:
            items.append(parsed.password)
        if parsed.query:
            items.append(parsed.query)
        if "/hook/" in parsed.path:
            _, _, token = parsed.path.partition("/hook/")
            token = token.split("?", 1)[0].strip()
            if token:
                items.append(token)
    cleaned_secret = (secret or "").strip()
    if cleaned_secret:
        items.append(cleaned_secret)
    return tuple(dict.fromkeys(items))


def build_feishu_report_card(
    payload: ReportPayload,
    *,
    data_version: str,
    window_id: str = "",
) -> dict[str, Any]:
    """Build a Feishu interactive message card for a ReportPayload."""
    template = (
        "orange"
        if payload.is_fallback_yesterday
        else ("indigo" if payload.report_scope == "executive" else "blue")
    )
    title_text = sanitize_sensitive_text(payload.title or payload.target_key)
    if payload.is_synthetic and "[SYNTHETIC]" not in title_text:
        title_text = f"[SYNTHETIC] {title_text}"

    elements: list[dict[str, Any]] = []
    banners: list[str] = []
    if payload.is_synthetic:
        banners.append(
            "> **[SYNTHETIC]** Generated from synthetic dataset (`is_synthetic=true`)."
        )
    if payload.is_fallback_yesterday:
        cutoff = payload.data_cutoff_date or "N/A"
        banners.append(
            f"> **[FALLBACK]** Using retained previous version (data_cutoff_date={cutoff})."
        )
    if banners:
        elements.append({"tag": "markdown", "content": "\n".join(banners)})

    meta_parts = [
        f"**Scope**: {payload.report_scope}",
        f"**Type**: {payload.report_type}",
        f"**Report Date**: {payload.report_date or 'N/A'}",
        f"**Data Cutoff**: {payload.data_cutoff_date or payload.report_date or 'N/A'}",
        f"**Version**: {data_version}",
    ]
    if window_id:
        meta_parts.append(f"**Window**: {window_id}")
    elements.append({"tag": "markdown", "content": " | ".join(meta_parts)})

    if payload.rendered_zh:
        elements.append({"tag": "markdown", "content": sanitize_sensitive_text(payload.rendered_zh)})
    if payload.rendered_en:
        elements.append({"tag": "markdown", "content": sanitize_sensitive_text(payload.rendered_en)})
    if not payload.rendered_zh and not payload.rendered_en:
        summary_json = json.dumps(payload.summary, ensure_ascii=False, sort_keys=True)
        elements.append(
            {
                "tag": "markdown",
                "content": f"```json\n{sanitize_sensitive_text(summary_json)}\n```",
            }
        )

    return {
        "config": {"wide_screen_mode": True},
        "header": {
            "template": template,
            "title": {
                "tag": "plain_text",
                "content": title_text,
            },
        },
        "elements": elements,
    }


class DryRunReportDeliveryAdapter:
    """Zero-side-effect report delivery adapter producing preview receipts only."""

    mode: DeliveryMode = "dry-run"

    def __init__(self, *, wall_clock: Callable[[], float] | None = None) -> None:
        self._wall_clock = wall_clock

    def send_report(
        self,
        payload: ReportPayload,
        target: ReportTarget,
        *,
        idempotency_key: str,
        data_version: str,
        dry_run: bool = False,
    ) -> ReportDeliveryReceipt:
        card = build_feishu_report_card(payload, data_version=data_version)
        endpoint = (
            sanitize_webhook_url(target.webhook_url)
            if target.webhook_url
            else (target.receive_id or "dry-run")
        )
        return ReportDeliveryReceipt(
            target_key=target.target_key,
            scope=target.scope,
            delivery_mode=self.mode,
            status="DRY_RUN",
            idempotency_key=idempotency_key,
            data_version=data_version,
            is_synthetic=bool(payload.is_synthetic),
            delivered_at=_now_iso(self._wall_clock),
            message_id=None,
            endpoint_sanitized=endpoint,
            error=None,
            preview={
                "target_key": target.target_key,
                "channel_type": target.channel_type,
                "card": card,
            },
        )


class InMemoryReportDeliveryAdapter:
    """Thread-safe fake sink storing (payload, target, idempotency_key, data_version) in .deliveries."""

    mode: DeliveryMode = "fake-sink"

    def __init__(
        self,
        fail_on_targets: Iterable[str] = (),
        *,
        wall_clock: Callable[[], float] | None = None,
    ) -> None:
        self._lock = threading.RLock()
        self._fail_on_targets: set[str] = {str(t) for t in fail_on_targets}
        self._wall_clock = wall_clock
        self._deliveries: list[tuple[ReportPayload, ReportTarget, str, str]] = []

    @property
    def deliveries(self) -> list[tuple[ReportPayload, ReportTarget, str, str]]:
        with self._lock:
            return list(self._deliveries)

    @property
    def fail_on_targets(self) -> set[str]:
        with self._lock:
            return set(self._fail_on_targets)

    def set_fail_on_targets(self, targets: Iterable[str]) -> None:
        with self._lock:
            self._fail_on_targets = {str(t) for t in targets}

    def clear(self) -> None:
        with self._lock:
            self._deliveries.clear()

    def send_report(
        self,
        payload: ReportPayload,
        target: ReportTarget,
        *,
        idempotency_key: str,
        data_version: str,
        dry_run: bool = False,
    ) -> ReportDeliveryReceipt:
        if dry_run:
            card = build_feishu_report_card(payload, data_version=data_version)
            return ReportDeliveryReceipt(
                target_key=target.target_key,
                scope=target.scope,
                delivery_mode=self.mode,
                status="DRY_RUN",
                idempotency_key=idempotency_key,
                data_version=data_version,
                is_synthetic=bool(payload.is_synthetic),
                delivered_at=_now_iso(self._wall_clock),
                message_id=None,
                endpoint_sanitized="fake-sink",
                error=None,
                preview={"target_key": target.target_key, "card": card},
            )

        with self._lock:
            if target.target_key in self._fail_on_targets:
                raise ReportDeliveryError(
                    f"Simulated report delivery failure for target {target.target_key}"
                )
            self._deliveries.append((payload, target, idempotency_key, data_version))
            msg_id = f"fake-msg-{len(self._deliveries)}"

        return ReportDeliveryReceipt(
            target_key=target.target_key,
            scope=target.scope,
            delivery_mode=self.mode,
            status="SENT",
            idempotency_key=idempotency_key,
            data_version=data_version,
            is_synthetic=bool(payload.is_synthetic),
            delivered_at=_now_iso(self._wall_clock),
            message_id=msg_id,
            endpoint_sanitized="fake-sink",
            error=None,
            preview=None,
        )


def _validate_http_url(url: str, label: str) -> str:
    raw = (url or "").strip()
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Invalid {label}: {sanitize_webhook_url(raw)}")
    return raw


class FeishuWebhookReportDeliveryAdapter:
    """Feishu custom bot webhook report delivery adapter with optional HMAC-SHA256 signing."""

    mode: DeliveryMode = "feishu-webhook"

    def __init__(
        self,
        default_webhook_url: str | None = None,
        *,
        default_secret: str | None = None,
        transport: HttpTransport | None = None,
        timeout: float = 10.0,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._default_webhook_url = (
            _validate_http_url(default_webhook_url, "Feishu webhook URL")
            if default_webhook_url and default_webhook_url.strip()
            else None
        )
        self._default_secret = (default_secret or "").strip() or None
        self._transport = transport or UrllibHttpTransport()
        self._timeout = float(timeout)
        self._clock = clock or time.time

    def __repr__(self) -> str:
        sanitized = (
            sanitize_webhook_url(self._default_webhook_url)
            if self._default_webhook_url
            else None
        )
        return (
            f"FeishuWebhookReportDeliveryAdapter("
            f"default_webhook_url={sanitized!r}, signed={bool(self._default_secret)})"
        )

    def send_report(
        self,
        payload: ReportPayload,
        target: ReportTarget,
        *,
        idempotency_key: str,
        data_version: str,
        dry_run: bool = False,
    ) -> ReportDeliveryReceipt:
        raw_url = (target.webhook_url or self._default_webhook_url or "").strip()
        secret = (
            target.webhook_secret
            if target.webhook_secret is not None
            else self._default_secret
        )
        secret = (secret or "").strip() or None

        if raw_url:
            parsed = urllib.parse.urlsplit(raw_url)
            if parsed.scheme not in ("http", "https") or not parsed.netloc:
                raise ReportDeliveryError(
                    f"Invalid Feishu webhook URL for target {target.target_key}: "
                    f"{sanitize_webhook_url(raw_url)}"
                )
            sanitized_url = sanitize_webhook_url(raw_url)
        elif dry_run:
            sanitized_url = "feishu-webhook:dry-run"
        else:
            raise ReportDeliveryError(
                f"Missing Feishu webhook URL for target {target.target_key}"
            )

        card = build_feishu_report_card(payload, data_version=data_version)
        body_dict: dict[str, Any] = {
            "msg_type": "interactive",
            "card": card,
        }
        if secret is not None:
            ts = str(int(self._clock()))
            body_dict["timestamp"] = ts
            body_dict["sign"] = _sign_feishu_webhook(ts, secret)

        if dry_run:
            return ReportDeliveryReceipt(
                target_key=target.target_key,
                scope=target.scope,
                delivery_mode=self.mode,
                status="DRY_RUN",
                idempotency_key=idempotency_key,
                data_version=data_version,
                is_synthetic=bool(payload.is_synthetic),
                delivered_at=_now_iso(self._clock),
                message_id=None,
                endpoint_sanitized=sanitized_url,
                error=None,
                preview={
                    "url": sanitized_url,
                    "msg_type": "interactive",
                    "signed": secret is not None,
                    "card": card,
                },
            )

        secrets = _extract_url_secrets(raw_url, secret) + _extract_url_secrets(
            self._default_webhook_url, self._default_secret
        )
        body_bytes = json.dumps(body_dict, ensure_ascii=False).encode("utf-8")
        try:
            resp = self._transport.request(
                "POST",
                raw_url,
                headers={"Content-Type": "application/json; charset=utf-8"},
                body=body_bytes,
                timeout=self._timeout,
            )
        except Exception as exc:
            cleaned = sanitize_sensitive_text(str(exc), extra_secrets=secrets)
            raise ReportDeliveryError(
                f"Webhook transport failed for {sanitized_url}: {cleaned}"
            ) from exc

        if resp.status >= 400:
            preview = sanitize_sensitive_text(
                resp.body.decode("utf-8", errors="replace")[:200],
                extra_secrets=secrets,
            )
            raise ReportDeliveryError(
                f"Webhook HTTP {resp.status} from {sanitized_url}: {preview}"
            )

        message_id: str | None = None
        if resp.body:
            try:
                parsed_resp = json.loads(resp.body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed_resp = None
            if isinstance(parsed_resp, dict):
                code = parsed_resp.get("code", parsed_resp.get("StatusCode", 0))
                if code != 0:
                    msg = sanitize_sensitive_text(
                        str(parsed_resp.get("msg") or parsed_resp.get("StatusMessage") or "unknown error"),
                        extra_secrets=secrets,
                    )
                    raise ReportDeliveryError(
                        f"Webhook API error code={code} from {sanitized_url}: {msg}"
                    )
                data_obj = parsed_resp.get("data")
                if isinstance(data_obj, dict) and data_obj.get("message_id"):
                    message_id = str(data_obj["message_id"])

        return ReportDeliveryReceipt(
            target_key=target.target_key,
            scope=target.scope,
            delivery_mode=self.mode,
            status="SENT",
            idempotency_key=idempotency_key,
            data_version=data_version,
            is_synthetic=bool(payload.is_synthetic),
            delivered_at=_now_iso(self._clock),
            message_id=message_id,
            endpoint_sanitized=sanitized_url,
            error=None,
            preview=None,
        )


class FeishuAppBotReportDeliveryAdapter:
    """Feishu OpenAPI app bot IM message delivery adapter."""

    mode: DeliveryMode = "feishu-app-bot"

    def __init__(
        self,
        *,
        token_provider: Callable[[], str] | None = None,
        auth_client: FeishuAuthClient | None = None,
        api_base_url: str | None = None,
        transport: HttpTransport | None = None,
        timeout: float = 10.0,
        clock: Callable[[], float] | None = None,
    ) -> None:
        raw_base = (api_base_url or FeishuAuthClient.DEFAULT_API_BASE_URL).strip().rstrip("/")
        _validate_http_url(raw_base, "Feishu API base URL")
        self._api_base_url = raw_base
        self._token_provider = token_provider
        self._auth_client = auth_client
        self._transport = transport or UrllibHttpTransport()
        self._timeout = float(timeout)
        self._clock = clock

    def __repr__(self) -> str:
        return f"FeishuAppBotReportDeliveryAdapter(api_base_url={self._api_base_url!r})"

    def _resolve_token(self) -> str:
        try:
            if self._token_provider is not None:
                token = self._token_provider()
            elif self._auth_client is not None:
                token = self._auth_client.get_tenant_access_token()
            else:
                raise ReportDeliveryError(
                    "FeishuAppBotReportDeliveryAdapter requires token_provider or auth_client"
                )
        except ReportDeliveryError:
            raise
        except Exception as exc:
            raise ReportDeliveryError(
                f"Failed to acquire Feishu tenant access token: {sanitize_sensitive_text(str(exc))}"
            ) from exc
        cleaned = (token or "").strip()
        if not cleaned:
            raise ReportDeliveryError("Feishu tenant access token is empty")
        return cleaned

    def send_report(
        self,
        payload: ReportPayload,
        target: ReportTarget,
        *,
        idempotency_key: str,
        data_version: str,
        dry_run: bool = False,
    ) -> ReportDeliveryReceipt:
        receive_id = (target.receive_id or "").strip()
        if not receive_id and not dry_run:
            raise ReportDeliveryError(
                f"Missing receive_id for Feishu app bot target {target.target_key}"
            )

        query = urllib.parse.urlencode({"receive_id_type": target.receive_id_type})
        url = f"{self._api_base_url}/im/v1/messages?{query}"
        card = build_feishu_report_card(payload, data_version=data_version)
        req_payload = {
            "receive_id": receive_id,
            "msg_type": "interactive",
            "content": json.dumps(card, ensure_ascii=False),
            "uuid": idempotency_key,
        }

        if dry_run:
            return ReportDeliveryReceipt(
                target_key=target.target_key,
                scope=target.scope,
                delivery_mode=self.mode,
                status="DRY_RUN",
                idempotency_key=idempotency_key,
                data_version=data_version,
                is_synthetic=bool(payload.is_synthetic),
                delivered_at=_now_iso(self._clock),
                message_id=None,
                endpoint_sanitized=url,
                error=None,
                preview={
                    "url": url,
                    "body": req_payload,
                },
            )

        token = self._resolve_token()
        secrets: tuple[str, ...] = (token,)
        body_bytes = json.dumps(req_payload, ensure_ascii=False).encode("utf-8")
        try:
            resp = self._transport.request(
                "POST",
                url,
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json; charset=utf-8",
                },
                body=body_bytes,
                timeout=self._timeout,
            )
        except UpstreamTransportError as exc:
            cleaned = sanitize_sensitive_text(str(exc), extra_secrets=secrets)
            raise ReportDeliveryError(
                f"Feishu app bot transport failed for {url}: {cleaned}"
            ) from exc
        except Exception as exc:
            cleaned = sanitize_sensitive_text(str(exc), extra_secrets=secrets)
            raise ReportDeliveryError(
                f"Feishu app bot transport failed for {url}: {cleaned}"
            ) from exc

        if resp.status >= 400:
            preview = sanitize_sensitive_text(
                resp.body.decode("utf-8", errors="replace")[:200],
                extra_secrets=secrets,
            )
            raise ReportDeliveryError(
                f"Feishu app bot HTTP {resp.status} from {url}: {preview}"
            )

        message_id: str | None = None
        if resp.body:
            try:
                parsed_resp = json.loads(resp.body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise ReportDeliveryError(
                    f"Feishu app bot returned invalid JSON from {url}"
                ) from exc
            if isinstance(parsed_resp, dict):
                code = parsed_resp.get("code", 0)
                if code != 0:
                    msg = sanitize_sensitive_text(
                        str(parsed_resp.get("msg") or "unknown error"),
                        extra_secrets=secrets,
                    )
                    raise ReportDeliveryError(
                        f"Feishu app bot API error code={code} from {url}: {msg}"
                    )
                data_obj = parsed_resp.get("data")
                if isinstance(data_obj, dict) and data_obj.get("message_id"):
                    message_id = str(data_obj["message_id"])

        return ReportDeliveryReceipt(
            target_key=target.target_key,
            scope=target.scope,
            delivery_mode=self.mode,
            status="SENT",
            idempotency_key=idempotency_key,
            data_version=data_version,
            is_synthetic=bool(payload.is_synthetic),
            delivered_at=_now_iso(self._clock),
            message_id=message_id,
            endpoint_sanitized=url,
            error=None,
            preview=None,
        )


def build_report_delivery_adapter(
    mode: DeliveryMode,
    *,
    webhook_url: str | None = None,
    webhook_secret: str | None = None,
    api_base_url: str | None = None,
    transport: HttpTransport | None = None,
    token_provider: Callable[[], str] | None = None,
    auth_client: FeishuAuthClient | None = None,
    fake_sink: InMemoryReportDeliveryAdapter | None = None,
) -> ReportDeliveryAdapter:
    """Factory creating a ReportDeliveryAdapter for the requested DeliveryMode."""
    if mode == "dry-run":
        return DryRunReportDeliveryAdapter()
    if mode == "fake-sink":
        return fake_sink if fake_sink is not None else InMemoryReportDeliveryAdapter()
    if mode == "feishu-webhook":
        return FeishuWebhookReportDeliveryAdapter(
            default_webhook_url=webhook_url,
            default_secret=webhook_secret,
            transport=transport,
        )
    if mode == "feishu-app-bot":
        return FeishuAppBotReportDeliveryAdapter(
            token_provider=token_provider,
            auth_client=auth_client,
            api_base_url=api_base_url,
            transport=transport,
        )
    raise ValueError(f"Unsupported delivery mode: {mode!r}")


__all__ = [
    "DeliveryChannelType",
    "DeliveryMode",
    "DryRunReportDeliveryAdapter",
    "FeishuAppBotReportDeliveryAdapter",
    "FeishuWebhookReportDeliveryAdapter",
    "InMemoryReportDeliveryAdapter",
    "ReceiveIdType",
    "ReportDeliveryAdapter",
    "ReportDeliveryError",
    "ReportDeliveryReceipt",
    "ReportTarget",
    "build_feishu_report_card",
    "build_report_delivery_adapter",
]
