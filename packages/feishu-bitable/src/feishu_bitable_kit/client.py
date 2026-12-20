from __future__ import annotations

import datetime as dt
import json
import math
import random
import re
import threading
import time
import urllib.parse
from typing import Any, Callable, Mapping, Sequence

from .auth import HttpTransport, UpstreamTransportError, UrllibHttpTransport
from .unpacker import TZ_UTC8, FieldUnpacker

_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]+$")
_ISO_DATE_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_MONTH_PATTERN = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
_EPOCH_UTC = dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc)
_READ_ONLY_ALLOWLIST: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("GET", re.compile(r"^/apps/[A-Za-z0-9_-]+/tables$")),
    ("GET", re.compile(r"^/apps/[A-Za-z0-9_-]+/tables/[A-Za-z0-9_-]+/fields$")),
    ("POST", re.compile(r"^/apps/[A-Za-z0-9_-]+/tables/[A-Za-z0-9_-]+/records/search$")),
)
_RETRYABLE_HTTP_STATUSES = frozenset({500, 502, 503, 504})
_FEISHU_RATE_LIMIT_CODE = 1254290


class ReadOnlyViolationError(RuntimeError):
    """Raised when a non-read-only or unallowlisted Bitable request is attempted."""


class UpstreamPayloadError(RuntimeError):
    """Raised when an upstream Bitable payload or status is malformed or invalid."""


class PaginationLoopError(RuntimeError):
    """Raised when Bitable pagination repeats a page_token, omits it, or exceeds max_pages."""


class WindowLimitExceededError(PaginationLoopError):
    """Raised when a windowed Bitable search exceeds max_pages or max_records."""

    def __init__(self, message: str, *, pages_fetched: int = 0) -> None:
        super().__init__(message)
        self.pages_fetched = pages_fetched


class BitableConfigurationError(ValueError):
    """Raised when Bitable client configuration or identifiers are invalid."""


class TokenBucketRateLimiter:
    """Thread-safe token bucket limiter for OpenAPI calls."""

    def __init__(
        self,
        rate_per_second: float = 12.0,
        capacity: float = 12.0,
        *,
        clock: Callable[[], float] = time.monotonic,
        sleeper: Callable[[float], None] = time.sleep,
    ) -> None:
        self._rate = max(0.1, float(rate_per_second))
        self._capacity = max(1.0, float(capacity))
        self._tokens = self._capacity
        self._clock = clock
        self._sleeper = sleeper
        self._last = self._clock()
        self._lock = threading.Lock()

    def acquire(self) -> float:
        waited = 0.0
        with self._lock:
            now = self._clock()
            elapsed = max(0.0, now - self._last)
            self._tokens = min(self._capacity, self._tokens + elapsed * self._rate)
            self._last = now
            if self._tokens < 1.0:
                waited = (1.0 - self._tokens) / self._rate
                self._sleeper(waited)
                self._tokens = 0.0
                self._last = self._clock()
            else:
                self._tokens -= 1.0
        return waited


def _validate_identifier(value: str, label: str) -> str:
    if not isinstance(value, str) or not _ID_PATTERN.fullmatch(value):
        raise BitableConfigurationError(f"Invalid {label}: must match ^[A-Za-z0-9_-]+$")
    return value


def _validate_filter_field_name(field_name: str) -> str:
    if not isinstance(field_name, str) or not field_name.strip():
        raise BitableConfigurationError("field_name must be a non-empty string")
    return field_name.strip()


def _parse_strict_iso_date(value: str, label: str) -> dt.date:
    if not isinstance(value, str) or not _ISO_DATE_PATTERN.fullmatch(value):
        raise BitableConfigurationError(f"Invalid {label}: expected strict YYYY-MM-DD, got {value!r}")
    try:
        return dt.date.fromisoformat(value)
    except ValueError as exc:
        raise BitableConfigurationError(f"Invalid {label}: {value!r} is not a valid calendar date") from exc


def _utc8_midnight_ms(day: dt.date) -> int:
    dt_val = dt.datetime(day.year, day.month, day.day, 0, 0, 0, tzinfo=TZ_UTC8)
    return (dt_val - _EPOCH_UTC) // dt.timedelta(milliseconds=1)


def build_exact_date_window_filter(field_name: str, start_date: str, end_date: str) -> dict[str, Any]:
    """Build an ExactDate range filter using UTC+8 +/- 1 day bounds for Feishu strict inequalities."""
    clean_field = _validate_filter_field_name(field_name)
    start_d = _parse_strict_iso_date(start_date, "start_date")
    end_d = _parse_strict_iso_date(end_date, "end_date")
    if start_d > end_d:
        raise BitableConfigurationError(
            f"Invalid date window: start_date={start_date!r} must be <= end_date={end_date!r}"
        )
    # Feishu Bitable isGreater/isLess on ExactDate are strict inequalities against day zero-points.
    start_ms = _utc8_midnight_ms(start_d - dt.timedelta(days=1))
    end_ms = _utc8_midnight_ms(end_d + dt.timedelta(days=1))
    return {
        "conjunction": "and",
        "conditions": [
            {"field_name": clean_field, "operator": "isGreater", "value": ["ExactDate", str(start_ms)]},
            {"field_name": clean_field, "operator": "isLess", "value": ["ExactDate", str(end_ms)]},
        ],
    }


def build_single_exact_date_filter(field_name: str, iso_date: str) -> dict[str, Any]:
    """Build an ExactDate equality filter for a single YYYY-MM-DD date in UTC+8."""
    clean_field = _validate_filter_field_name(field_name)
    day = _parse_strict_iso_date(iso_date, "iso_date")
    date_ms = _utc8_midnight_ms(day)
    return {
        "conjunction": "and",
        "conditions": [
            {"field_name": clean_field, "operator": "is", "value": ["ExactDate", str(date_ms)]},
        ],
    }


def build_empty_field_filter(field_name: str) -> dict[str, Any]:
    """Build an isEmpty filter for records whose cursor field is blank or null."""
    clean_field = _validate_filter_field_name(field_name)
    return {
        "conjunction": "and",
        "conditions": [
            {"field_name": clean_field, "operator": "isEmpty", "value": []},
        ],
    }


def build_month_filter(field_name: str, months: Sequence[str]) -> dict[str, Any]:
    """Build an OR equality filter for one or more YYYY-MM month values."""
    clean_field = _validate_filter_field_name(field_name)
    if isinstance(months, (str, bytes)) or not isinstance(months, Sequence) or len(months) == 0:
        raise BitableConfigurationError("months must be a non-empty sequence of YYYY-MM strings")
    validated: set[str] = set()
    for month in months:
        if not isinstance(month, str) or not _MONTH_PATTERN.fullmatch(month):
            raise BitableConfigurationError(f"Invalid month: expected strict YYYY-MM, got {month!r}")
        validated.add(month)
    normalized_months = sorted(validated)
    return {
        "conjunction": "or",
        "conditions": [
            {"field_name": clean_field, "operator": "is", "value": [m]}
            for m in normalized_months
        ],
    }


def _lookup_header_ci(headers: Mapping[str, str], target: str) -> str | None:
    target_lower = target.lower()
    for key, val in headers.items():
        if str(key).lower() == target_lower:
            return str(val)
    return None


def _numeric_mtime(record: Mapping[str, Any]) -> float | None:
    raw = record.get("last_modified_time")
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    val = float(raw)
    return val if math.isfinite(val) else None


def _extract_source_key(
    table_id: str,
    record: Mapping[str, Any],
    *,
    source_key_field: str,
    source_key_aliases: Sequence[str],
) -> str:
    raw_fields = record.get("fields")
    if raw_fields is not None and not isinstance(raw_fields, Mapping):
        raise UpstreamPayloadError(f"Record in {table_id} has non-mapping 'fields'")
    fields: Mapping[str, Any] = raw_fields if isinstance(raw_fields, Mapping) else {}

    for candidate in (*source_key_aliases, source_key_field):
        if candidate in fields and fields[candidate] is not None:
            normalized = str(FieldUnpacker.unpack(1, fields[candidate]) or "").strip()
            if normalized:
                return normalized

    for fallback_attr in ("source_id", "record_id"):
        raw_fallback = record.get(fallback_attr)
        if raw_fallback is not None:
            normalized = str(FieldUnpacker.unpack(1, raw_fallback) or "").strip()
            if normalized:
                return normalized

    raise UpstreamPayloadError(
        f"Record in {table_id} missing non-empty source key ({source_key_field}, source_id, or record_id)"
    )


def deduplicate_records(
    table_id: str,
    records: list[dict[str, Any]],
    *,
    source_key_field: str = "SourceID",
    source_key_aliases: Sequence[str] = (),
) -> list[dict[str, Any]]:
    """Deterministically deduplicate pagination overlaps by identical record_id.

    Distinct Bitable record_ids sharing an accidental duplicate SourceID are preserved
    so downstream Gate 2 uniqueness checks can surface and block the conflict instead
    of silently dropping transactions. When record_id is absent/empty, falls back to
    (table_id, source_key).
    """
    if not isinstance(records, list):
        raise UpstreamPayloadError(f"Expected list of records for {table_id}")

    winners: list[dict[str, Any]] = []
    index_by_key: dict[tuple[str, str, str], int] = {}

    for rec in records:
        if not isinstance(rec, dict):
            raise UpstreamPayloadError(f"Expected dict record entry in {table_id}")
        source_key = _extract_source_key(
            table_id,
            rec,
            source_key_field=source_key_field,
            source_key_aliases=source_key_aliases,
        )
        raw_record_id = rec.get("record_id")
        clean_record_id = (
            str(FieldUnpacker.unpack(1, raw_record_id) or "").strip()
            if raw_record_id is not None and not isinstance(raw_record_id, bool)
            else ""
        )
        if clean_record_id:
            dedup_key = (table_id, "record_id", clean_record_id)
        else:
            dedup_key = (table_id, "source_key", source_key)

        existing_idx = index_by_key.get(dedup_key)
        if existing_idx is None:
            index_by_key[dedup_key] = len(winners)
            winners.append(rec)
            continue

        new_mtime = _numeric_mtime(rec)
        old_mtime = _numeric_mtime(winners[existing_idx])
        if new_mtime is not None and (old_mtime is None or new_mtime > old_mtime):
            winners[existing_idx] = rec

    return winners


class BitableClient:
    """Strictly read-only Feishu Bitable OpenAPI v1 client with rate limiting and retry."""

    BASE_URL = "https://open.feishu.cn/open-apis/bitable/v1"

    def __init__(
        self,
        token_provider: Callable[[], str],
        *,
        base_url: str = BASE_URL,
        limiter: TokenBucketRateLimiter | None = None,
        max_retries: int = 5,
        sleeper: Callable[[float], None] = time.sleep,
        wall_clock: Callable[[], float] = time.time,
        rng: Callable[[float, float], float] = random.uniform,
        transport: HttpTransport | None = None,
        allow_insecure_http: bool = False,
        max_pages: int = 1000,
    ) -> None:
        if not callable(token_provider):
            raise BitableConfigurationError("token_provider must be callable")
        if isinstance(max_retries, bool) or not isinstance(max_retries, int) or max_retries < 0:
            raise BitableConfigurationError("max_retries must be a non-negative integer")
        if isinstance(max_pages, bool) or not isinstance(max_pages, int) or max_pages < 1:
            raise BitableConfigurationError("max_pages must be a positive integer")
        if not isinstance(base_url, str) or not base_url.strip():
            raise BitableConfigurationError("base_url must be a non-empty URL")

        normalized_base = base_url.strip().rstrip("/")
        if "\\" in normalized_base or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in normalized_base):
            raise BitableConfigurationError(
                "base_url must not contain whitespace, control characters, or backslashes"
            )
        parsed_base = urllib.parse.urlsplit(normalized_base)
        allowed_schemes = ("https", "http") if allow_insecure_http else ("https",)
        if (
            parsed_base.scheme not in allowed_schemes
            or not parsed_base.netloc.strip()
            or parsed_base.username is not None
            or parsed_base.password is not None
            or "@" in parsed_base.netloc
            or parsed_base.query
            or parsed_base.fragment
        ):
            raise BitableConfigurationError(
                f"base_url must use {'https/http' if allow_insecure_http else 'https'} with valid host and no userinfo/query/fragment"
            )

        self._token_provider = token_provider
        self._base_url = normalized_base
        self._base_scheme = parsed_base.scheme
        self._base_netloc = parsed_base.netloc
        self._base_path = parsed_base.path.rstrip("/")
        self._limiter = limiter or TokenBucketRateLimiter()
        self._max_retries = max_retries
        self._sleeper = sleeper
        self._wall_clock = wall_clock
        self._rng = rng
        self._transport: HttpTransport = transport or UrllibHttpTransport()
        self._max_pages = max_pages

    def _assert_read_only_request(self, method: str, url: str) -> None:
        if not isinstance(method, str) or not isinstance(url, str):
            raise ReadOnlyViolationError("Method and URL must be strings")
        if "\\" in url or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in url):
            raise ReadOnlyViolationError("Blocked Bitable URL containing whitespace, control characters, or backslashes")
        method_upper = method.upper()
        parsed = urllib.parse.urlsplit(url)
        if (
            parsed.scheme != self._base_scheme
            or parsed.netloc != self._base_netloc
            or parsed.username is not None
            or parsed.password is not None
            or "@" in parsed.netloc
            or parsed.fragment
        ):
            raise ReadOnlyViolationError(
                f"Blocked request outside configured Bitable base_url: {method_upper} {parsed.scheme}://{parsed.netloc}"
            )
        lowered_path = parsed.path.lower()
        if (
            ".." in parsed.path
            or "\\" in parsed.path
            or "%2f" in lowered_path
            or "%2e" in lowered_path
            or "%5c" in lowered_path
        ):
            raise ReadOnlyViolationError(f"Blocked path traversal attempt in Bitable URL: {parsed.path!r}")

        prefix = f"{self._base_path}/"
        if not parsed.path.startswith(prefix):
            raise ReadOnlyViolationError(f"Blocked request outside base path: {parsed.path!r}")

        rel_path = parsed.path[len(self._base_path):]
        for allowed_method, pattern in _READ_ONLY_ALLOWLIST:
            if method_upper == allowed_method and pattern.fullmatch(rel_path):
                return

        raise ReadOnlyViolationError(f"Blocked non-read-only or unallowlisted request: {method_upper} {rel_path}")

    def list_tables(self, app_token: str, *, page_size: int = 100) -> list[dict[str, Any]]:
        safe_app = _validate_identifier(app_token, "app_token")
        return self._paginate_get(
            path=f"/apps/{safe_app}/tables",
            page_size=page_size,
        )

    def list_fields(self, app_token: str, table_id: str, *, page_size: int = 200) -> list[dict[str, Any]]:
        safe_app = _validate_identifier(app_token, "app_token")
        safe_table = _validate_identifier(table_id, "table_id")
        return self._paginate_get(
            path=f"/apps/{safe_app}/tables/{safe_table}/fields",
            page_size=page_size,
        )

    def _prepare_search_request(
        self,
        app_token: str,
        table_id: str,
        *,
        page_size: int,
        filter_expr: dict[str, Any] | None,
        field_names: list[str] | None,
        max_pages: int | None,
        max_records: int | None,
    ) -> tuple[str, dict[str, Any]]:
        safe_app = _validate_identifier(app_token, "app_token")
        safe_table = _validate_identifier(table_id, "table_id")
        if isinstance(page_size, bool) or not isinstance(page_size, int) or page_size < 1:
            raise BitableConfigurationError("page_size must be a positive integer")
        if max_pages is not None and (isinstance(max_pages, bool) or not isinstance(max_pages, int) or max_pages < 1):
            raise BitableConfigurationError("max_pages must be a positive integer")
        if max_records is not None and (
            isinstance(max_records, bool) or not isinstance(max_records, int) or max_records < 1
        ):
            raise BitableConfigurationError("max_records must be a positive integer")

        body: dict[str, Any] = {"automatic_fields": True}
        if filter_expr is not None:
            body["filter"] = filter_expr
        if field_names is not None:
            body["field_names"] = list(field_names)
        return f"/apps/{safe_app}/tables/{safe_table}/records/search", body

    def search_records(
        self,
        app_token: str,
        table_id: str,
        *,
        page_size: int = 500,
        filter_expr: dict[str, Any] | None = None,
        field_names: list[str] | None = None,
        max_pages: int | None = None,
        max_records: int | None = None,
    ) -> list[dict[str, Any]]:
        items, _ = self.search_records_with_meta(
            app_token,
            table_id,
            page_size=page_size,
            filter_expr=filter_expr,
            field_names=field_names,
            max_pages=max_pages,
            max_records=max_records,
        )
        return items

    def search_records_with_meta(
        self,
        app_token: str,
        table_id: str,
        *,
        page_size: int = 500,
        filter_expr: dict[str, Any] | None = None,
        field_names: list[str] | None = None,
        max_pages: int | None = None,
        max_records: int | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        """Search records and return (items, pages_fetched) without mutating shared client state."""
        path, body = self._prepare_search_request(
            app_token,
            table_id,
            page_size=page_size,
            filter_expr=filter_expr,
            field_names=field_names,
            max_pages=max_pages,
            max_records=max_records,
        )
        return self._paginate_with_stats(
            method="POST",
            path=path,
            page_size=page_size,
            body=body,
            max_pages=max_pages,
            max_records=max_records,
        )

    def _paginate_get(self, *, path: str, page_size: int) -> list[dict[str, Any]]:
        if isinstance(page_size, bool) or not isinstance(page_size, int) or page_size < 1:
            raise BitableConfigurationError("page_size must be a positive integer")
        return self._paginate(method="GET", path=path, page_size=page_size, body=None)

    def _paginate(
        self,
        *,
        method: str,
        path: str,
        page_size: int,
        body: dict[str, Any] | None,
        max_pages: int | None = None,
        max_records: int | None = None,
    ) -> list[dict[str, Any]]:
        items, _ = self._paginate_with_stats(
            method=method,
            path=path,
            page_size=page_size,
            body=body,
            max_pages=max_pages,
            max_records=max_records,
        )
        return items

    def _paginate_with_stats(
        self,
        *,
        method: str,
        path: str,
        page_size: int,
        body: dict[str, Any] | None,
        max_pages: int | None = None,
        max_records: int | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        items: list[dict[str, Any]] = []
        page_token: str | None = None
        seen_tokens: set[str] = set()
        page_count = 0
        effective_max_pages = max_pages if max_pages is not None else self._max_pages

        while True:
            params: dict[str, Any] = {"page_size": page_size}
            if page_token is not None:
                params["page_token"] = page_token
            query = urllib.parse.urlencode(params)
            url = f"{self._base_url}{path}?{query}"
            resp = self._request(method, url, body=body)
            data = resp["data"]
            raw_items = data.get("items")
            if raw_items is not None:
                for entry in raw_items:
                    if not isinstance(entry, dict):
                        raise UpstreamPayloadError("Malformed Bitable payload: item entry must be a dict")
                    items.append(entry)

            page_count += 1
            if max_records is not None and len(items) > max_records:
                raise WindowLimitExceededError(
                    f"Exceeded max_records={max_records} (fetched={len(items)}) while paginating {path}",
                    pages_fetched=page_count,
                )

            has_more = data.get("has_more", False)
            if not isinstance(has_more, bool):
                raise UpstreamPayloadError("Malformed Bitable payload: 'has_more' must be a bool")
            if not has_more:
                break

            if max_records is not None and len(items) == max_records:
                raise WindowLimitExceededError(
                    f"Exceeded max_records={max_records} (has_more=True at {len(items)}) while paginating {path}",
                    pages_fetched=page_count,
                )

            if page_count >= effective_max_pages:
                raise WindowLimitExceededError(
                    f"Exceeded max_pages={effective_max_pages} while paginating {path}",
                    pages_fetched=page_count,
                )

            next_token = data.get("page_token")
            if not isinstance(next_token, str) or not next_token:
                raise PaginationLoopError(f"Pagination has_more=True without valid page_token on {path}")
            if next_token in seen_tokens:
                raise PaginationLoopError(f"Detected pagination cycle on {path} for page_token={next_token!r}")
            seen_tokens.add(next_token)
            page_token = next_token

        return items, page_count

    def _compute_rate_limit_delay(self, headers: Mapping[str, str], attempt: int) -> float:
        reset_hdr = _lookup_header_ci(headers, "X-RateLimit-Reset")
        if reset_hdr is not None:
            try:
                val = float(reset_hdr.strip())
                if math.isfinite(val):
                    base_wait = max(0.0, val - self._wall_clock()) if val > 1e9 else max(0.0, val)
                    capped = min(60.0, base_wait)
                    return capped + float(self._rng(0.0, 0.25))
            except ValueError:
                pass
        return float(self._rng(0.0, min(16.0, 0.5 * (2**attempt))))

    def _compute_backoff_delay(self, attempt: int) -> float:
        return float(self._rng(0.0, min(16.0, 0.5 * (2**attempt))))

    def _request(self, method: str, url: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        # Guard must execute before rate limiter, token acquisition, or transport I/O.
        self._assert_read_only_request(method, url)

        for attempt in range(self._max_retries + 1):
            self._limiter.acquire()
            token = self._token_provider()
            if not isinstance(token, str) or not token.strip():
                raise UpstreamPayloadError("Token provider returned empty tenant access token")

            headers = {"Authorization": f"Bearer {token}"}
            encoded: bytes | None = None
            if body is not None:
                headers["Content-Type"] = "application/json; charset=utf-8"
                encoded = json.dumps(body, ensure_ascii=False).encode("utf-8")

            try:
                resp = self._transport.request(
                    method,
                    url,
                    headers=headers,
                    body=encoded,
                    timeout=20.0,
                )
            except UpstreamTransportError:
                if attempt < self._max_retries:
                    self._sleeper(self._compute_backoff_delay(attempt))
                    continue
                raise

            if resp.status == 429:
                if attempt < self._max_retries:
                    self._sleeper(self._compute_rate_limit_delay(resp.headers, attempt))
                    continue
                raise UpstreamPayloadError(
                    f"Bitable OpenAPI rate limited after {self._max_retries} retries (http_status=429)"
                )

            if resp.status in _RETRYABLE_HTTP_STATUSES:
                if attempt < self._max_retries:
                    self._sleeper(self._compute_backoff_delay(attempt))
                    continue
                raise UpstreamPayloadError(
                    f"Bitable OpenAPI error after {self._max_retries} retries (http_status={resp.status})"
                )

            if resp.status != 200:
                raise UpstreamPayloadError(f"Bitable OpenAPI non-retryable HTTP error: status={resp.status}")

            try:
                parsed = json.loads(resp.body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise UpstreamPayloadError("Bitable OpenAPI returned invalid JSON") from exc

            if not isinstance(parsed, dict):
                raise UpstreamPayloadError("Bitable OpenAPI returned non-object JSON payload")

            code = parsed.get("code")
            if type(code) is not int:
                raise UpstreamPayloadError("Bitable OpenAPI payload missing integer 'code'")

            if code == _FEISHU_RATE_LIMIT_CODE:
                if attempt < self._max_retries:
                    self._sleeper(self._compute_backoff_delay(attempt))
                    continue
                raise UpstreamPayloadError(
                    f"Bitable OpenAPI rate limited (code={_FEISHU_RATE_LIMIT_CODE}) after {self._max_retries} retries"
                )

            if code != 0:
                raw_msg = str(parsed.get("msg") or "")
                if token and token in raw_msg:
                    raw_msg = raw_msg.replace(token, "[REDACTED]")
                raise UpstreamPayloadError(f"Bitable OpenAPI error: code={code} msg={raw_msg!r}")

            data = parsed.get("data")
            if not isinstance(data, dict):
                raise UpstreamPayloadError("Bitable OpenAPI payload 'data' must be a dict")

            if "items" in data and data["items"] is not None and not isinstance(data["items"], list):
                raise UpstreamPayloadError("Bitable OpenAPI payload 'items' must be a list")

            return parsed

        raise UpstreamPayloadError("Exceeded max retries for Feishu Bitable OpenAPI request")
