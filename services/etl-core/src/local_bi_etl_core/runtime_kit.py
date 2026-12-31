"""Business-agnostic ETL runtime kit: HTTP transport, secret resolution, date/value parsers,
schema field bindings, sync DTOs, and local JSON source adapter.

Hoisted into `local_bi_etl_core` so the core ETL engine has ZERO unconditional dependency
on optional connector packages such as `feishu_bitable_kit`.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import os
import re
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Literal, Mapping, Protocol, Sequence, runtime_checkable

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
_DATE_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_MONTH_PATTERN = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
TableSyncStrategy = Literal["FULL", "INCREMENTAL_DATE_WINDOW", "MONTHLY_FULL_REFRESH"]
_VALID_SYNC_STRATEGIES = frozenset(("FULL", "INCREMENTAL_DATE_WINDOW", "MONTHLY_FULL_REFRESH"))


class UpstreamTransportError(RuntimeError):
    """Raised when an HTTP transport call fails at the network or socket layer."""


class AuthConfigurationError(ValueError):
    """Raised when authentication credentials or endpoint configuration are invalid."""


class SchemaContractError(RuntimeError):
    """Raised when a CRITICAL field binding is missing, invalid, or incompatible."""


class SourceConfigurationError(ValueError):
    """Raised when an upstream table source or sync specification is misconfigured."""


class UpstreamPayloadError(RuntimeError):
    """Raised when an upstream source returns malformed or unexpected payloads."""


def is_upstream_transport_error(exc: BaseException) -> bool:
    """Return True for runtime_kit or connector-provided UpstreamTransportError instances."""
    return isinstance(exc, UpstreamTransportError) or (
        isinstance(exc, RuntimeError) and type(exc).__name__ == "UpstreamTransportError"
    )


def is_auth_configuration_error(exc: BaseException) -> bool:
    """Return True for runtime_kit or connector-provided AuthConfigurationError instances."""
    return isinstance(exc, AuthConfigurationError) or (
        isinstance(exc, ValueError) and type(exc).__name__ == "AuthConfigurationError"
    )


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
    """Fail-closed redirect handler preventing urllib from following 3xx or leaking Authorization."""

    def redirect_request(
        self,
        req: Any,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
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
            raise UpstreamTransportError(
                f"Unsupported or invalid HTTP URL scheme: {parsed.scheme!r}"
            )

        req = urllib.request.Request(
            url,
            data=body,
            headers=dict(headers or {}),
            method=method.upper(),
        )
        try:
            with self._opener.open(req, timeout=timeout) as resp:  # noqa: S310
                status = int(getattr(resp, "status", None) or resp.getcode())
                resp_headers = {str(k): str(v) for k, v in resp.headers.items()}
                resp_body = resp.read()
                return HttpResponse(status=status, headers=resp_headers, body=resp_body)
        except urllib.error.HTTPError as exc:
            try:
                err_headers = (
                    {str(k): str(v) for k, v in exc.headers.items()} if exc.headers else {}
                )
                try:
                    err_body = exc.read() or b""
                except OSError:
                    err_body = b""
                return HttpResponse(status=int(exc.code), headers=err_headers, body=err_body)
            finally:
                exc.close()
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise UpstreamTransportError(
                f"Upstream HTTP transport failure: {type(exc).__name__}"
            ) from exc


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
    """Resolve a secret from an environment variable or 1Password op:// reference."""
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


@dataclass(frozen=True)
class ParsedDateResult:
    iso_date: str | None
    warning: str | None = None


class MixedDateParser:
    """Parse millisecond/second timestamps, ISO-8601 strings, and slash/dash text dates."""

    @staticmethod
    def parse(raw: Any) -> ParsedDateResult:
        if raw is None or raw == "":
            return ParsedDateResult(iso_date=None)

        if isinstance(raw, bool):
            return ParsedDateResult(iso_date=None, warning=f"unparseable_date:{raw!r}")

        if isinstance(raw, (int, float)):
            val = float(raw)
            if not math.isfinite(val):
                return ParsedDateResult(iso_date=None, warning=f"unparseable_date:{raw!r}")
            seconds = val / 1000.0 if abs(val) > 1e11 else val
            try:
                parsed = dt.datetime.fromtimestamp(seconds, tz=TZ_UTC8).date()
            except (OverflowError, OSError, ValueError):
                return ParsedDateResult(iso_date=None, warning=f"unparseable_date:{raw!r}")
            return ParsedDateResult(iso_date=parsed.isoformat())

        text = str(raw).strip()
        if not text:
            return ParsedDateResult(iso_date=None)

        for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M"):
            try:
                return ParsedDateResult(
                    iso_date=dt.datetime.strptime(text, fmt).date().isoformat()
                )
            except ValueError:
                continue

        try:
            iso_candidate = f"{text[:-1]}+00:00" if text.endswith(("Z", "z")) else text
            parsed_dt = dt.datetime.fromisoformat(iso_candidate)
            if parsed_dt.tzinfo is not None:
                parsed_dt = parsed_dt.astimezone(TZ_UTC8)
            return ParsedDateResult(iso_date=parsed_dt.date().isoformat())
        except ValueError:
            return ParsedDateResult(iso_date=None, warning=f"unparseable_date:{text}")


class FieldUnpacker:
    """Normalize rich structured cell values across typed tabular connectors."""

    SUPPORTED_TYPES = {1, 2, 3, 4, 5, 7, 11, 17, 18, 19, 20}

    @classmethod
    def unpack(cls, field_type: int, raw: Any) -> Any:
        if raw is None:
            return None

        if field_type == 1:
            if isinstance(raw, list):
                return "".join(
                    str(seg.get("text", "")) if isinstance(seg, dict) else str(seg)
                    for seg in raw
                )
            return str(raw)

        if field_type == 2:
            if isinstance(raw, (int, float)):
                return float(raw)
            try:
                return float(str(raw).replace(",", ""))
            except ValueError:
                return None

        if field_type == 3:
            if isinstance(raw, list):
                return str(raw[0]) if raw else None
            return str(raw)

        if field_type == 4:
            if isinstance(raw, list):
                return [str(x) for x in raw if str(x)]
            return [str(raw)] if str(raw) else []

        if field_type == 5:
            return MixedDateParser.parse(raw).iso_date

        if field_type == 7:
            return bool(raw)

        if field_type == 11:
            if not isinstance(raw, list):
                return []
            return [
                {
                    "id": str(item.get("id") or item.get("open_id") or ""),
                    "name": str(item.get("name") or item.get("en_name") or ""),
                }
                for item in raw
                if isinstance(item, dict) and (item.get("id") or item.get("open_id"))
            ]

        if field_type == 17:
            if not isinstance(raw, list):
                return []
            return [
                {
                    "name": str(item.get("name") or ""),
                    "size": int(item.get("size") or 0),
                    "file_token": str(item.get("file_token") or ""),
                }
                for item in raw
                if isinstance(item, dict)
            ]

        if field_type == 18:
            if isinstance(raw, dict):
                return list(raw.get("link_record_ids") or [])
            if isinstance(raw, list):
                out: list[str] = []
                for item in raw:
                    if isinstance(item, dict) and "record_ids" in item:
                        out.extend(str(rid) for rid in item["record_ids"])
                    else:
                        out.append(str(item))
                return out
            return [str(raw)]

        if field_type in (19, 20):
            if isinstance(raw, dict) and "value" in raw:
                inner = raw["value"]
                if isinstance(inner, list) and len(inner) == 1:
                    return inner[0]
                return inner
            if (
                isinstance(raw, list)
                and len(raw) == 1
                and isinstance(raw[0], dict)
                and "text" in raw[0]
            ):
                return raw[0]["text"]
            return raw

        raise ValueError(f"Unsupported field type: {field_type}")


@dataclass(frozen=True)
class FieldBinding:
    table_id: str
    field_id: str
    field_name: str
    field_type: int
    etl_contract: str
    canonical_column: str
    table_slug: str = ""
    app_token: str = ""
    compatible_field_types: tuple[int, ...] = ()


@dataclass(frozen=True)
class BindingWarning:
    code: str
    table_id: str
    field_id: str
    canonical_column: str
    detail: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "table_id": self.table_id,
            "field_id": self.field_id,
            "canonical_column": self.canonical_column,
            "detail": self.detail,
        }


@dataclass(frozen=True)
class BindingViolation:
    code: str
    table_id: str
    field_id: str
    canonical_column: str
    expected_type: int | None
    actual_type: int | None
    detail: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "table_id": self.table_id,
            "field_id": self.field_id,
            "canonical_column": self.canonical_column,
            "expected_type": self.expected_type,
            "actual_type": self.actual_type,
            "detail": self.detail,
        }


@dataclass(frozen=True)
class BindingCheckReport:
    warnings: list[str]
    resolved_columns: dict[str, str]
    table_id: str = ""
    structured_warnings: tuple[BindingWarning, ...] = ()
    violations: tuple[BindingViolation, ...] = ()
    live_field_names: Mapping[str, str] = field(default_factory=dict)
    live_field_types: Mapping[str, int] = field(default_factory=dict)
    projected_aliases: Mapping[str, str] = field(default_factory=dict)
    duplicate_field_names: Mapping[str, tuple[str, ...]] = field(default_factory=dict)


@dataclass(frozen=True)
class BindingValidationSummary:
    passed: bool
    table_reports: dict[str, BindingCheckReport]
    warnings: list[BindingWarning]
    violations: list[BindingViolation]
    checked_tables: int
    checked_bindings: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "passed": self.passed,
            "checked_tables": self.checked_tables,
            "checked_bindings": self.checked_bindings,
            "warning_count": len(self.warnings),
            "violation_count": len(self.violations),
            "warnings": [w.to_dict() for w in self.warnings],
            "violations": [v.to_dict() for v in self.violations],
            "tables": {
                table_id: {
                    "resolved_columns": dict(rep.resolved_columns),
                    "warnings": list(rep.warnings),
                    "violations": [v.to_dict() for v in rep.violations],
                    "projected_aliases": dict(rep.projected_aliases),
                    "duplicate_field_names": {
                        k: list(v) for k, v in rep.duplicate_field_names.items()
                    },
                }
                for table_id, rep in self.table_reports.items()
            },
        }

    def to_metrics(self) -> dict[str, Any]:
        return {
            "passed": self.passed,
            "checked_tables": self.checked_tables,
            "checked_bindings": self.checked_bindings,
            "warning_count": len(self.warnings),
            "violation_count": len(self.violations),
            "warning_codes": sorted({w.code for w in self.warnings}),
            "violation_codes": sorted({v.code for v in self.violations}),
        }


@runtime_checkable
class FieldBindingRegistryProtocol(Protocol):
    @property
    def table_ids(self) -> tuple[str, ...]: ...

    @property
    def table_slug_to_id(self) -> dict[str, str]: ...

    def get_table_bindings(self, table_id: str) -> tuple[Any, ...]: ...

    def get_source_key_binding(self, table_id: str) -> Any | None: ...

    def validate_all_tables(
        self,
        live_fields_by_table: Mapping[str, list[dict[str, Any]]],
        *,
        require_live_type: bool = False,
    ) -> Any: ...

    def project_records(
        self,
        table_id: str,
        records: list[dict[str, Any]],
        report: Any,
    ) -> list[dict[str, Any]]: ...


def is_field_binding_registry(obj: Any) -> bool:
    """Structural check accepting both runtime_kit and optional connector FieldBindingRegistry."""
    return isinstance(obj, FieldBindingRegistry) or (
        isinstance(obj, FieldBindingRegistryProtocol)
        and hasattr(obj, "validate_table_fields")
    )


def _require_non_empty_str(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise SchemaContractError(f"Invalid FieldBinding: '{label}' must be a non-empty string")
    return value.strip()


class FieldBindingRegistry:
    """Validate live table field metadata against immutable field_id contracts."""

    def __init__(self, bindings: Sequence[FieldBinding]) -> None:
        if isinstance(bindings, (str, bytes)) or not isinstance(bindings, Sequence):
            try:
                items = list(bindings)
            except TypeError as exc:
                raise SchemaContractError(
                    "bindings must be a non-empty sequence of FieldBinding"
                ) from exc
        else:
            items = list(bindings)

        if not items:
            raise SchemaContractError("FieldBindingRegistry requires at least one FieldBinding")

        self._by_table: dict[str, list[FieldBinding]] = {}
        self._slug_to_id: dict[str, str] = {}
        self._id_to_slug: dict[str, str] = {}
        seen_field_ids: set[tuple[str, str]] = set()
        seen_canonical_cols: set[tuple[str, str]] = set()

        for item in items:
            if not isinstance(item, FieldBinding):
                if (
                    hasattr(item, "table_id")
                    and hasattr(item, "field_id")
                    and hasattr(item, "field_name")
                    and hasattr(item, "field_type")
                    and hasattr(item, "etl_contract")
                    and hasattr(item, "canonical_column")
                ):
                    item = FieldBinding(
                        table_id=item.table_id,
                        field_id=item.field_id,
                        field_name=item.field_name,
                        field_type=item.field_type,
                        etl_contract=item.etl_contract,
                        canonical_column=item.canonical_column,
                        table_slug=getattr(item, "table_slug", ""),
                        app_token=getattr(item, "app_token", ""),
                        compatible_field_types=tuple(
                            getattr(item, "compatible_field_types", ())
                        ),
                    )
                else:
                    raise SchemaContractError(
                        f"Invalid binding entry type: {type(item).__name__}"
                    )

            table_id = _require_non_empty_str(item.table_id, "table_id")
            field_id = _require_non_empty_str(item.field_id, "field_id")
            _require_non_empty_str(item.field_name, "field_name")
            canonical_column = _require_non_empty_str(item.canonical_column, "canonical_column")

            if item.etl_contract not in ("CRITICAL", "OPTIONAL"):
                raise SchemaContractError(
                    f"Invalid etl_contract={item.etl_contract!r} for {table_id}.{field_id}"
                )

            if (
                type(item.field_type) is not int
                or item.field_type not in FieldUnpacker.SUPPORTED_TYPES
            ):
                raise SchemaContractError(
                    f"Unsupported field_type={item.field_type!r} for {table_id}.{field_id}"
                )

            if not isinstance(item.compatible_field_types, (tuple, list)):
                raise SchemaContractError(
                    f"compatible_field_types must be a tuple/list for {table_id}.{field_id}"
                )
            for compat_type in item.compatible_field_types:
                if (
                    type(compat_type) is not int
                    or compat_type not in FieldUnpacker.SUPPORTED_TYPES
                ):
                    raise SchemaContractError(
                        f"Unsupported compatible_field_type={compat_type!r} for {table_id}.{field_id}"
                    )

            field_key = (table_id, field_id)
            if field_key in seen_field_ids:
                raise SchemaContractError(f"Duplicate field_id binding: {table_id}.{field_id}")
            seen_field_ids.add(field_key)

            col_key = (table_id, canonical_column)
            if col_key in seen_canonical_cols:
                raise SchemaContractError(
                    f"Duplicate canonical_column binding: {table_id}.{canonical_column}"
                )
            seen_canonical_cols.add(col_key)

            table_slug = item.table_slug.strip() if isinstance(item.table_slug, str) else ""
            if table_slug:
                existing_id = self._slug_to_id.get(table_slug)
                if existing_id is not None and existing_id != table_id:
                    raise SchemaContractError(
                        f"Conflicting table_slug={table_slug!r} mapped to {existing_id} and {table_id}"
                    )
                existing_slug = self._id_to_slug.get(table_id)
                if existing_slug is not None and existing_slug != table_slug:
                    raise SchemaContractError(
                        f"Conflicting table_id={table_id!r} mapped to slugs {existing_slug!r} and {table_slug!r}"
                    )
                self._slug_to_id[table_slug] = table_id
                self._id_to_slug[table_id] = table_slug

            self._by_table.setdefault(table_id, []).append(item)

    @property
    def table_ids(self) -> tuple[str, ...]:
        return tuple(self._by_table.keys())

    @property
    def table_slug_to_id(self) -> dict[str, str]:
        return dict(self._slug_to_id)

    def get_table_bindings(self, table_id: str) -> tuple[FieldBinding, ...]:
        if table_id not in self._by_table:
            raise SchemaContractError(f"Unregistered table_id: {table_id}")
        return tuple(self._by_table[table_id])

    def get_source_key_binding(self, table_id: str) -> FieldBinding | None:
        bindings = self.get_table_bindings(table_id)
        for contract in bindings:
            if contract.canonical_column == "source_key":
                return contract
        for contract in bindings:
            if contract.field_name == "SourceID":
                return contract
        return None

    @classmethod
    def from_json_file(
        cls,
        path: Path,
        *,
        app_token_override: str | None = None,
    ) -> tuple[FieldBindingRegistry, dict[str, str]]:
        file_path = Path(path)
        if not file_path.exists() or not file_path.is_file():
            raise SchemaContractError(f"Bindings file does not exist: {file_path}")

        try:
            payload = json.loads(file_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise SchemaContractError(
                f"Invalid bindings JSON in {file_path}: {type(exc).__name__}"
            ) from exc

        if not isinstance(payload, dict):
            raise SchemaContractError(f"Bindings file root must be a JSON object: {file_path}")

        if app_token_override is not None:
            if not isinstance(app_token_override, str) or not app_token_override.strip():
                raise SchemaContractError(
                    "app_token_override must be a non-empty string when provided"
                )
            resolved_override: str | None = app_token_override.strip()
        else:
            resolved_override = None

        raw_bindings = payload.get("bindings")
        if not isinstance(raw_bindings, list) or not raw_bindings:
            raise SchemaContractError(
                f"Bindings file must contain non-empty 'bindings' list: {file_path}"
            )

        parsed_bindings: list[FieldBinding] = []
        for idx, entry in enumerate(raw_bindings):
            if not isinstance(entry, dict):
                raise SchemaContractError(
                    f"Malformed binding entry at index {idx}: expected object"
                )
            compat_raw = entry.get("compatible_field_types") or ()
            if not isinstance(compat_raw, (list, tuple)):
                raise SchemaContractError(f"Malformed compatible_field_types at index {idx}")
            for c_val in compat_raw:
                if type(c_val) is not int:
                    raise SchemaContractError(
                        f"Non-integer compatible_field_types entry at index {idx}"
                    )

            raw_type = entry.get("field_type")
            if type(raw_type) is not int:
                raise SchemaContractError(f"Non-integer field_type at binding index {idx}")

            raw_app_token = entry.get("app_token") or ""
            if not isinstance(raw_app_token, str):
                raise SchemaContractError(f"Non-string app_token at binding index {idx}")

            parsed_bindings.append(
                FieldBinding(
                    table_id=entry.get("table_id"),
                    field_id=entry.get("field_id"),
                    field_name=entry.get("field_name"),
                    field_type=raw_type,
                    etl_contract=entry.get("etl_contract"),
                    canonical_column=entry.get("canonical_column"),
                    table_slug=str(entry.get("table_slug") or "").strip(),
                    app_token=(
                        resolved_override
                        if resolved_override is not None
                        else raw_app_token.strip()
                    ),
                    compatible_field_types=tuple(compat_raw),
                )
            )

        registry = cls(parsed_bindings)
        slug_to_id = registry.table_slug_to_id

        bases = payload.get("bases")
        if bases is not None:
            if not isinstance(bases, list):
                raise SchemaContractError(
                    "Malformed 'bases' section in bindings JSON: expected list"
                )
            for base in bases:
                if not isinstance(base, dict):
                    raise SchemaContractError("Malformed base entry in bindings JSON")
                for tbl in base.get("tables") or []:
                    if not isinstance(tbl, dict):
                        raise SchemaContractError("Malformed table entry in bindings JSON")
                    t_slug = str(tbl.get("table_slug") or "").strip()
                    t_id = str(tbl.get("table_id") or "").strip()
                    if t_slug and t_id:
                        existing = slug_to_id.get(t_slug)
                        if existing is not None and existing != t_id:
                            raise SchemaContractError(
                                f"Conflicting table_slug={t_slug!r} between bases ({t_id}) and bindings ({existing})"
                            )
                        slug_to_id[t_slug] = t_id

        return registry, slug_to_id

    @staticmethod
    def is_field_type_compatible(contract: FieldBinding, live_type: int) -> tuple[bool, bool]:
        if type(live_type) is not int:
            return False, True
        if live_type == contract.field_type:
            return True, False
        if live_type in contract.compatible_field_types:
            return True, True
        return False, True

    def validate_table_fields(
        self,
        table_id: str,
        live_fields: list[dict[str, Any]],
        *,
        require_live_type: bool = False,
        raise_on_error: bool = True,
    ) -> BindingCheckReport:
        if table_id not in self._by_table:
            raise SchemaContractError(f"Unregistered table_id: {table_id}")
        if not isinstance(live_fields, list):
            raise SchemaContractError(f"live_fields for {table_id} must be a list")

        by_id: dict[str, dict[str, Any]] = {}
        by_name: dict[str, list[dict[str, Any]]] = {}
        for lf in live_fields:
            if not isinstance(lf, dict):
                raise SchemaContractError(
                    f"Malformed live field metadata entry in {table_id}: expected dict"
                )
            fid = str(lf.get("field_id") or lf.get("id") or "").strip()
            if fid:
                if fid in by_id:
                    raise SchemaContractError(f"Duplicate live field_id={fid} in {table_id}")
                by_id[fid] = lf
            fname = str(lf.get("field_name") or lf.get("name") or "").strip()
            if fname:
                by_name.setdefault(fname, []).append(lf)

        warnings: list[str] = []
        structured_warnings: list[BindingWarning] = []
        violations: list[BindingViolation] = []
        resolved: dict[str, str] = {}
        live_field_names: dict[str, str] = {}
        live_field_types: dict[str, int] = {}
        projected_aliases: dict[str, str] = {}
        bound_by_live_name: dict[str, list[FieldBinding]] = {}

        for contract in self._by_table[table_id]:
            live = by_id.get(contract.field_id)
            if live is None:
                if contract.etl_contract == "CRITICAL":
                    violations.append(
                        BindingViolation(
                            code="critical_field_missing",
                            table_id=table_id,
                            field_id=contract.field_id,
                            canonical_column=contract.canonical_column,
                            expected_type=contract.field_type,
                            actual_type=None,
                            detail=(
                                f"Missing CRITICAL field_id={contract.field_id} "
                                f"({contract.canonical_column}) in {table_id}"
                            ),
                        )
                    )
                else:
                    msg = f"optional_field_missing:{contract.field_id}"
                    warnings.append(msg)
                    structured_warnings.append(
                        BindingWarning(
                            code="optional_field_missing",
                            table_id=table_id,
                            field_id=contract.field_id,
                            canonical_column=contract.canonical_column,
                            detail=msg,
                        )
                    )
                continue

            live_name = str(live.get("field_name") or live.get("name") or "").strip()
            if live_name:
                bound_by_live_name.setdefault(live_name, []).append(contract)

            raw_type = live.get("type")
            if raw_type is None:
                raw_type = live.get("field_type")

            if raw_type is None:
                if require_live_type and contract.etl_contract == "CRITICAL":
                    violations.append(
                        BindingViolation(
                            code="critical_field_type_missing",
                            table_id=table_id,
                            field_id=contract.field_id,
                            canonical_column=contract.canonical_column,
                            expected_type=contract.field_type,
                            actual_type=None,
                            detail=(
                                f"Missing live type for CRITICAL field_id={contract.field_id} "
                                f"({contract.canonical_column}) in {table_id}"
                            ),
                        )
                    )
                    continue
                msg = f"field_type_missing_in_metadata:{contract.field_id}"
                warnings.append(msg)
                structured_warnings.append(
                    BindingWarning(
                        code="field_type_missing_in_metadata",
                        table_id=table_id,
                        field_id=contract.field_id,
                        canonical_column=contract.canonical_column,
                        detail=msg,
                    )
                )
                effective_type = contract.field_type
            elif type(raw_type) is not int:
                if contract.etl_contract == "CRITICAL":
                    violations.append(
                        BindingViolation(
                            code="critical_field_type_mismatch",
                            table_id=table_id,
                            field_id=contract.field_id,
                            canonical_column=contract.canonical_column,
                            expected_type=contract.field_type,
                            actual_type=None,
                            detail=(
                                f"Non-integer live type {raw_type!r} for CRITICAL field_id={contract.field_id} "
                                f"({contract.canonical_column}) in {table_id}"
                            ),
                        )
                    )
                else:
                    msg = (
                        f"optional_field_type_drift:{contract.field_id}:"
                        f"{contract.field_type}->{raw_type!r}"
                    )
                    warnings.append(msg)
                    structured_warnings.append(
                        BindingWarning(
                            code="optional_field_type_drift",
                            table_id=table_id,
                            field_id=contract.field_id,
                            canonical_column=contract.canonical_column,
                            detail=msg,
                        )
                    )
                continue
            else:
                compatible, is_drift = self.is_field_type_compatible(contract, raw_type)
                if not compatible:
                    if contract.etl_contract == "CRITICAL":
                        violations.append(
                            BindingViolation(
                                code="critical_field_type_mismatch",
                                table_id=table_id,
                                field_id=contract.field_id,
                                canonical_column=contract.canonical_column,
                                expected_type=contract.field_type,
                                actual_type=raw_type,
                                detail=(
                                    f"Incompatible type for CRITICAL field_id={contract.field_id} "
                                    f"({contract.canonical_column}) in {table_id}: "
                                    f"expected={contract.field_type}, actual={raw_type}"
                                ),
                            )
                        )
                    else:
                        msg = (
                            f"optional_field_type_drift:{contract.field_id}:"
                            f"{contract.field_type}->{raw_type}"
                        )
                        warnings.append(msg)
                        structured_warnings.append(
                            BindingWarning(
                                code="optional_field_type_drift",
                                table_id=table_id,
                                field_id=contract.field_id,
                                canonical_column=contract.canonical_column,
                                detail=msg,
                            )
                        )
                    continue
                if is_drift:
                    msg = (
                        f"field_type_compatible_drift:{contract.field_id}:"
                        f"{contract.field_type}->{raw_type}"
                    )
                    warnings.append(msg)
                    structured_warnings.append(
                        BindingWarning(
                            code="field_type_compatible_drift",
                            table_id=table_id,
                            field_id=contract.field_id,
                            canonical_column=contract.canonical_column,
                            detail=msg,
                        )
                    )
                effective_type = raw_type

            if live_name:
                live_field_names[contract.field_id] = live_name
                if live_name != contract.field_name:
                    msg = (
                        f"field_name_changed:{contract.field_id}:"
                        f"{contract.field_name}->{live_name}"
                    )
                    warnings.append(msg)
                    structured_warnings.append(
                        BindingWarning(
                            code="field_name_changed",
                            table_id=table_id,
                            field_id=contract.field_id,
                            canonical_column=contract.canonical_column,
                            detail=msg,
                        )
                    )
                    projected_aliases[live_name] = contract.field_name

            live_field_types[contract.field_id] = effective_type
            resolved[contract.field_id] = contract.canonical_column

        duplicate_field_names: dict[str, tuple[str, ...]] = {}
        for live_name, bound_contracts in bound_by_live_name.items():
            if len(bound_contracts) > 1:
                colliding_fids = ",".join(c.field_id for c in bound_contracts)
                for contract in bound_contracts:
                    violations.append(
                        BindingViolation(
                            code="duplicate_bound_field_name",
                            table_id=table_id,
                            field_id=contract.field_id,
                            canonical_column=contract.canonical_column,
                            expected_type=contract.field_type,
                            actual_type=live_field_types.get(contract.field_id),
                            detail=(
                                f"Bound field_id={contract.field_id} ({contract.canonical_column}) "
                                f"shares live field_name={live_name!r} with bound field_ids={colliding_fids} in {table_id}"
                            ),
                        )
                    )
                    resolved.pop(contract.field_id, None)
            elif len(bound_contracts) == 1 and len(by_name.get(live_name, [])) > 1:
                contract = bound_contracts[0]
                if contract.field_id not in resolved:
                    continue
                unbound_fids = tuple(
                    str(lf.get("field_id") or lf.get("id") or "").strip()
                    for lf in by_name[live_name]
                    if str(lf.get("field_id") or lf.get("id") or "").strip() != contract.field_id
                )
                duplicate_field_names[live_name] = unbound_fids
                msg = (
                    f"duplicate_live_field_name:{contract.field_id}:{live_name}:"
                    f"unbound={','.join(unbound_fids)}"
                )
                warnings.append(msg)
                structured_warnings.append(
                    BindingWarning(
                        code="duplicate_live_field_name",
                        table_id=table_id,
                        field_id=contract.field_id,
                        canonical_column=contract.canonical_column,
                        detail=msg,
                    )
                )

        report = BindingCheckReport(
            warnings=warnings,
            resolved_columns=resolved,
            table_id=table_id,
            structured_warnings=tuple(structured_warnings),
            violations=tuple(violations),
            live_field_names=live_field_names,
            live_field_types=live_field_types,
            projected_aliases=projected_aliases,
            duplicate_field_names=duplicate_field_names,
        )
        if violations and raise_on_error:
            raise SchemaContractError("; ".join(v.detail for v in violations))
        return report

    def validate_all_tables(
        self,
        live_fields_by_table: Mapping[str, list[dict[str, Any]]],
        *,
        require_live_type: bool = False,
    ) -> BindingValidationSummary:
        table_reports: dict[str, BindingCheckReport] = {}
        all_warnings: list[BindingWarning] = []
        all_violations: list[BindingViolation] = []

        for table_id in self._by_table:
            live_fields = live_fields_by_table.get(table_id)
            if live_fields is None and table_id in self._id_to_slug:
                live_fields = live_fields_by_table.get(self._id_to_slug[table_id])

            if live_fields is None:
                violation = BindingViolation(
                    code="table_metadata_missing",
                    table_id=table_id,
                    field_id="*",
                    canonical_column="*",
                    expected_type=None,
                    actual_type=None,
                    detail=f"Missing live field metadata for registered table_id={table_id}",
                )
                report = BindingCheckReport(
                    warnings=[],
                    resolved_columns={},
                    table_id=table_id,
                    violations=(violation,),
                )
                table_reports[table_id] = report
                all_violations.append(violation)
                continue

            report = self.validate_table_fields(
                table_id,
                live_fields,
                require_live_type=require_live_type,
                raise_on_error=False,
            )
            table_reports[table_id] = report
            all_warnings.extend(report.structured_warnings)
            all_violations.extend(report.violations)

        checked_tables = len(self._by_table)
        checked_bindings = sum(len(contracts) for contracts in self._by_table.values())
        return BindingValidationSummary(
            passed=len(all_violations) == 0,
            table_reports=table_reports,
            warnings=all_warnings,
            violations=all_violations,
            checked_tables=checked_tables,
            checked_bindings=checked_bindings,
        )

    def project_records(
        self,
        table_id: str,
        records: list[dict[str, Any]],
        report: BindingCheckReport,
    ) -> list[dict[str, Any]]:
        if table_id not in self._by_table:
            raise SchemaContractError(f"Unregistered table_id: {table_id}")
        if not isinstance(records, list):
            raise SchemaContractError(
                f"Expected list of records for projection in {table_id}"
            )

        contracts = self._by_table[table_id]
        projected_list: list[dict[str, Any]] = []

        for rec in records:
            if not isinstance(rec, dict):
                raise SchemaContractError(
                    f"Expected dict record during projection in {table_id}"
                )
            raw_fields = rec.get("fields")
            if raw_fields is not None and not isinstance(raw_fields, Mapping):
                raise SchemaContractError(
                    f"Record 'fields' must be a mapping in {table_id}"
                )
            source_fields: Mapping[str, Any] = (
                raw_fields if isinstance(raw_fields, Mapping) else rec
            )

            projected_fields: dict[str, Any] = {}
            canonical_fields: dict[str, Any] = {}

            for contract in contracts:
                if contract.field_id not in report.resolved_columns:
                    continue

                live_name = report.live_field_names.get(contract.field_id)
                if live_name and live_name in report.duplicate_field_names:
                    if contract.field_id in source_fields:
                        raw_val = source_fields[contract.field_id]
                    elif live_name in source_fields:
                        raw_val = source_fields[live_name]
                    else:
                        continue
                elif live_name and live_name != contract.field_name:
                    if live_name in source_fields:
                        raw_val = source_fields[live_name]
                    elif contract.field_id in source_fields:
                        raw_val = source_fields[contract.field_id]
                    else:
                        continue
                elif live_name and live_name in source_fields:
                    raw_val = source_fields[live_name]
                elif contract.field_name in source_fields:
                    raw_val = source_fields[contract.field_name]
                elif contract.field_id in source_fields:
                    raw_val = source_fields[contract.field_id]
                else:
                    continue

                effective_type = report.live_field_types.get(
                    contract.field_id, contract.field_type
                )
                unpacked = FieldUnpacker.unpack(effective_type, raw_val)
                projected_fields[contract.field_name] = unpacked
                canonical_fields[contract.canonical_column] = unpacked

            source_id = ""
            raw_source_key = canonical_fields.get("source_key")
            if raw_source_key is not None:
                source_id = str(FieldUnpacker.unpack(1, raw_source_key) or "").strip()
            if not source_id and rec.get("source_id") is not None:
                source_id = str(FieldUnpacker.unpack(1, rec["source_id"]) or "").strip()
            if not source_id and rec.get("record_id") is not None:
                source_id = str(rec["record_id"]).strip()

            out_rec: dict[str, Any] = {
                "fields": projected_fields,
                "canonical_fields": canonical_fields,
            }
            if source_id:
                out_rec["source_id"] = source_id
            if rec.get("record_id"):
                out_rec["record_id"] = rec["record_id"]
            if "last_modified_time" in rec:
                out_rec["last_modified_time"] = rec["last_modified_time"]

            projected_list.append(out_rec)

        return projected_list


def _parse_strict_iso_date(value: Any, label: str) -> dt.date:
    if not isinstance(value, str) or not _DATE_PATTERN.fullmatch(value):
        raise SourceConfigurationError(f"Invalid {label}: expected strict YYYY-MM-DD, got {value!r}")
    try:
        return dt.date.fromisoformat(value)
    except ValueError as exc:
        raise SourceConfigurationError(f"Invalid calendar {label}: {value!r}") from exc


def _require_positive_int(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise SourceConfigurationError(f"{label} must be a positive integer")
    return value


def _require_non_negative_int(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise SourceConfigurationError(f"{label} must be a non-negative integer")
    return value


def _derive_contiguous_months(start_d: dt.date, end_d: dt.date) -> tuple[str, ...]:
    months: list[str] = []
    year, month = start_d.year, start_d.month
    while (year, month) <= (end_d.year, end_d.month):
        months.append(f"{year:04d}-{month:02d}")
        if month == 12:
            year += 1
            month = 1
        else:
            month += 1
    return tuple(months)


@dataclass(frozen=True)
class DateWindow:
    start_date: str
    end_date: str
    months: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        start_d = _parse_strict_iso_date(self.start_date, "start_date")
        end_d = _parse_strict_iso_date(self.end_date, "end_date")
        if start_d > end_d:
            raise SourceConfigurationError(
                f"Invalid DateWindow: start_date={self.start_date!r} must be <= end_date={self.end_date!r}"
            )
        if not self.months:
            object.__setattr__(self, "months", _derive_contiguous_months(start_d, end_d))
            return
        if isinstance(self.months, (str, bytes)):
            raise SourceConfigurationError(
                "DateWindow.months must be a sequence/tuple of YYYY-MM strings"
            )
        try:
            raw_months = list(self.months)
        except TypeError as exc:
            raise SourceConfigurationError(
                "DateWindow.months must be an iterable of YYYY-MM strings"
            ) from exc
        normalized: set[str] = set()
        for m in raw_months:
            if not isinstance(m, str) or not _MONTH_PATTERN.fullmatch(m):
                raise SourceConfigurationError(f"Invalid month in DateWindow.months: {m!r}")
            normalized.add(m)
        object.__setattr__(self, "months", tuple(sorted(normalized)))

    def split_chunks(self, max_days: int) -> list[DateWindow]:
        step = _require_positive_int(max_days, "max_days")
        start_d = dt.date.fromisoformat(self.start_date)
        end_d = dt.date.fromisoformat(self.end_date)
        chunks: list[DateWindow] = []
        cursor = start_d
        while cursor <= end_d:
            chunk_end = min(end_d, cursor + dt.timedelta(days=step - 1))
            chunks.append(
                DateWindow(start_date=cursor.isoformat(), end_date=chunk_end.isoformat())
            )
            cursor = chunk_end + dt.timedelta(days=1)
        return chunks


@dataclass(frozen=True)
class TableSyncSpec:
    table_slug: str
    strategy: TableSyncStrategy = "FULL"
    cursor_canonical_column: str | None = None
    cursor_field_name: str | None = None
    overlap_days: int = 3
    include_empty_cursor: bool = True
    partition_by_month: bool = True
    partition_canonical_column: str | None = None
    refresh_months_lookback: int = 2
    max_window_days: int = 31
    max_records_per_window: int = 100_000
    max_pages_per_window: int | None = None
    allow_unfiltered_fallback: bool = False
    full_refresh_interval_days: int | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.table_slug, str) or not self.table_slug.strip():
            raise SourceConfigurationError("TableSyncSpec.table_slug must be a non-empty string")
        object.__setattr__(self, "table_slug", self.table_slug.strip())

        if self.strategy not in _VALID_SYNC_STRATEGIES:
            raise SourceConfigurationError(f"Invalid TableSyncSpec.strategy: {self.strategy!r}")

        for attr_name in (
            "cursor_canonical_column",
            "cursor_field_name",
            "partition_canonical_column",
        ):
            raw_opt = getattr(self, attr_name)
            if raw_opt is not None:
                if not isinstance(raw_opt, str) or not raw_opt.strip():
                    raise SourceConfigurationError(
                        f"TableSyncSpec.{attr_name} must be a non-empty string when provided"
                    )
                object.__setattr__(self, attr_name, raw_opt.strip())

        for bool_attr in ("include_empty_cursor", "partition_by_month", "allow_unfiltered_fallback"):
            if not isinstance(getattr(self, bool_attr), bool):
                raise SourceConfigurationError(f"TableSyncSpec.{bool_attr} must be a bool")

        _require_non_negative_int(self.overlap_days, "overlap_days")
        _require_positive_int(self.refresh_months_lookback, "refresh_months_lookback")
        _require_positive_int(self.max_window_days, "max_window_days")
        _require_positive_int(self.max_records_per_window, "max_records_per_window")
        if self.max_pages_per_window is not None:
            _require_positive_int(self.max_pages_per_window, "max_pages_per_window")
        if self.full_refresh_interval_days is not None:
            _require_positive_int(self.full_refresh_interval_days, "full_refresh_interval_days")


def is_table_sync_spec(obj: Any) -> bool:
    """Structural check accepting both runtime_kit and connector TableSyncSpec instances."""
    return isinstance(obj, TableSyncSpec) or (
        type(obj).__name__ == "TableSyncSpec"
        and hasattr(obj, "table_slug")
        and hasattr(obj, "strategy")
        and hasattr(obj, "overlap_days")
    )


@dataclass(frozen=True)
class TableExtractStats:
    table_slug: str
    strategy: TableSyncStrategy
    window: DateWindow | None
    pages_fetched: int
    records_fetched: int
    bisected_windows: int
    empty_cursor_records: int
    max_observed_cursor: str | None
    used_fallback_full: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "table_slug": self.table_slug,
            "strategy": self.strategy,
            "window": (
                {
                    "start_date": self.window.start_date,
                    "end_date": self.window.end_date,
                    "months": list(self.window.months),
                }
                if self.window is not None
                else None
            ),
            "pages_fetched": self.pages_fetched,
            "records_fetched": self.records_fetched,
            "bisected_windows": self.bisected_windows,
            "empty_cursor_records": self.empty_cursor_records,
            "max_observed_cursor": self.max_observed_cursor,
            "used_fallback_full": self.used_fallback_full,
        }


@dataclass(frozen=True)
class TableSnapshot:
    table_slug: str
    table_id: str
    fields: list[dict[str, Any]]
    records: list[dict[str, Any]]
    is_synthetic: bool
    source_kind: str
    fetched_at: str
    extract_stats: TableExtractStats | None = None


@dataclass(frozen=True)
class IncrementalExtractResult:
    snapshots: dict[str, TableSnapshot]
    stats_by_table: dict[str, TableExtractStats]


@runtime_checkable
class UpstreamTableSource(Protocol):
    source_kind: str
    is_synthetic: bool

    def fetch_table_fields(
        self,
        table_slugs: Sequence[str] | None = None,
    ) -> dict[str, list[dict[str, Any]]]: ...

    def extract_tables(
        self,
        table_slugs: Sequence[str] | None = None,
    ) -> dict[str, TableSnapshot]: ...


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
    """Deterministically deduplicate overlapping pages by record_id or (table_id, source_key)."""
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


def _default_now() -> dt.datetime:
    return dt.datetime.now(TZ_UTC8)


def _validate_slug_mapping(
    registry: FieldBindingRegistryProtocol,
    table_slug_to_id: Mapping[str, str],
) -> dict[str, str]:
    if not table_slug_to_id:
        raise SourceConfigurationError("table_slug_to_id must be non-empty")

    normalized: dict[str, str] = {}
    for slug, table_id in table_slug_to_id.items():
        if not isinstance(slug, str) or not slug.strip():
            raise SourceConfigurationError("table_slug_to_id contains an empty table_slug")
        if not isinstance(table_id, str) or not table_id.strip():
            raise SourceConfigurationError(
                f"table_slug_to_id contains an empty table_id for {slug!r}"
            )
        clean_slug = slug.strip()
        clean_id = table_id.strip()
        registry.get_table_bindings(clean_id)
        normalized[clean_slug] = clean_id
    return normalized


def _resolve_requested_slugs(
    slug_to_id: Mapping[str, str],
    table_slugs: Sequence[str] | None,
) -> list[str]:
    if table_slugs is None:
        return sorted(slug_to_id.keys())
    resolved: list[str] = []
    seen: set[str] = set()
    for slug in table_slugs:
        if slug not in slug_to_id:
            raise SourceConfigurationError(f"Unknown table_slug: {slug!r}")
        if slug not in seen:
            seen.add(slug)
            resolved.append(slug)
    return resolved


def _resolve_source_key_params(
    registry: FieldBindingRegistryProtocol,
    table_id: str,
    live_fields: Sequence[Mapping[str, Any]],
) -> tuple[str, tuple[str, ...]]:
    source_key_binding = registry.get_source_key_binding(table_id)
    if source_key_binding is None:
        return "SourceID", ()

    for lf in live_fields:
        fid = str(lf.get("field_id") or lf.get("id") or "").strip()
        if fid == source_key_binding.field_id:
            live_name = str(lf.get("field_name") or lf.get("name") or "").strip()
            if live_name and live_name != source_key_binding.field_name:
                aliases = (
                    (source_key_binding.field_id,)
                    if source_key_binding.field_id != live_name
                    else ()
                )
                return live_name, aliases
            break
    aliases = (
        (source_key_binding.field_id,)
        if source_key_binding.field_id != source_key_binding.field_name
        else ()
    )
    return source_key_binding.field_name, aliases


@dataclass(frozen=True)
class _ResolvedCursor:
    live_field_name: str | None
    live_field_type: int | None
    field_id: str | None
    contract_field_name: str | None
    etl_contract: str


def _extract_live_field_type(lf: Mapping[str, Any], default_type: int | None) -> int | None:
    raw_type = lf.get("type")
    if raw_type is None:
        raw_type = lf.get("field_type")
    if raw_type is None:
        return default_type
    return raw_type if type(raw_type) is int else None


def _resolve_cursor_field(
    registry: FieldBindingRegistryProtocol,
    table_id: str,
    live_fields: Sequence[Mapping[str, Any]],
    spec: Any,
) -> _ResolvedCursor:
    bindings = registry.get_table_bindings(table_id)
    if spec.cursor_canonical_column is not None:
        contract = next(
            (b for b in bindings if b.canonical_column == spec.cursor_canonical_column),
            None,
        )
        if contract is None:
            raise SchemaContractError(
                f"Unknown cursor_canonical_column={spec.cursor_canonical_column!r} for table_id={table_id}"
            )
        for lf in live_fields:
            fid = str(lf.get("field_id") or lf.get("id") or "").strip()
            if fid == contract.field_id:
                live_name = str(lf.get("field_name") or lf.get("name") or "").strip() or None
                live_type = _extract_live_field_type(lf, contract.field_type)
                return _ResolvedCursor(
                    live_field_name=live_name,
                    live_field_type=live_type,
                    field_id=contract.field_id,
                    contract_field_name=contract.field_name,
                    etl_contract=contract.etl_contract,
                )
        return _ResolvedCursor(
            live_field_name=None,
            live_field_type=None,
            field_id=contract.field_id,
            contract_field_name=contract.field_name,
            etl_contract=contract.etl_contract,
        )

    if spec.cursor_field_name is not None:
        bound_match = next(
            (b for b in bindings if b.field_name == spec.cursor_field_name),
            None,
        )
        if bound_match is not None:
            for lf in live_fields:
                fid = str(lf.get("field_id") or lf.get("id") or "").strip()
                if fid == bound_match.field_id:
                    live_name = (
                        str(lf.get("field_name") or lf.get("name") or "").strip() or None
                    )
                    live_type = _extract_live_field_type(lf, bound_match.field_type)
                    return _ResolvedCursor(
                        live_field_name=live_name,
                        live_field_type=live_type,
                        field_id=bound_match.field_id,
                        contract_field_name=bound_match.field_name,
                        etl_contract=bound_match.etl_contract,
                    )
        for lf in live_fields:
            live_name = str(lf.get("field_name") or lf.get("name") or "").strip()
            if live_name == spec.cursor_field_name:
                fid = str(lf.get("field_id") or lf.get("id") or "").strip() or None
                live_type = _extract_live_field_type(
                    lf, bound_match.field_type if bound_match is not None else None
                )
                return _ResolvedCursor(
                    live_field_name=live_name,
                    live_field_type=live_type,
                    field_id=fid,
                    contract_field_name=spec.cursor_field_name,
                    etl_contract=(
                        bound_match.etl_contract if bound_match is not None else "CRITICAL"
                    ),
                )
        return _ResolvedCursor(
            live_field_name=None,
            live_field_type=None,
            field_id=bound_match.field_id if bound_match is not None else None,
            contract_field_name=spec.cursor_field_name,
            etl_contract=bound_match.etl_contract if bound_match is not None else "CRITICAL",
        )

    raise SourceConfigurationError(
        f"TableSyncSpec for {spec.table_slug!r} with strategy={spec.strategy} "
        "requires cursor_canonical_column or cursor_field_name"
    )


def _extract_cursor_cell_value(
    record: Mapping[str, Any],
    *,
    field_id: str | None,
    live_field_name: str | None,
) -> Any:
    raw_fields = record.get("fields")
    source_map: Mapping[str, Any] = raw_fields if isinstance(raw_fields, Mapping) else record
    if field_id is not None and field_id in source_map:
        return source_map[field_id]
    if live_field_name is not None and live_field_name in source_map:
        return source_map[live_field_name]
    return None


def _is_empty_cell(value: Any) -> bool:
    if value is None or value == "":
        return True
    if isinstance(value, str):
        return not value.strip()
    if isinstance(value, list):
        return len(value) == 0
    return False


def _parse_cursor_date(raw_val: Any, live_field_type: int | None) -> tuple[bool, str | None]:
    if _is_empty_cell(raw_val):
        return True, None
    val = raw_val
    if (
        live_field_type is not None
        and live_field_type != 5
        and live_field_type in FieldUnpacker.SUPPORTED_TYPES
    ):
        val = FieldUnpacker.unpack(live_field_type, raw_val)
        if _is_empty_cell(val):
            return True, None
    parsed = MixedDateParser.parse(val)
    return False, parsed.iso_date


def _parse_cursor_month(raw_val: Any, live_field_type: int | None) -> tuple[bool, str | None]:
    if _is_empty_cell(raw_val):
        return True, None
    val = raw_val
    if live_field_type is not None and live_field_type in FieldUnpacker.SUPPORTED_TYPES:
        val = FieldUnpacker.unpack(live_field_type, raw_val)
        if _is_empty_cell(val):
            return True, None
    if isinstance(val, str):
        text = val.strip()
        if _MONTH_PATTERN.fullmatch(text):
            return False, text
        if len(text) >= 7 and _MONTH_PATTERN.fullmatch(text[:7]):
            parsed = MixedDateParser.parse(text)
            if parsed.iso_date is not None:
                return False, parsed.iso_date[:7]
    return False, None


def _filter_records_for_date_window(
    records: Sequence[dict[str, Any]],
    *,
    cursor: _ResolvedCursor,
    window: Any,
    include_empty_cursor: bool,
) -> list[dict[str, Any]]:
    kept: list[dict[str, Any]] = []
    for rec in records:
        raw_val = _extract_cursor_cell_value(
            rec,
            field_id=cursor.field_id,
            live_field_name=cursor.live_field_name,
        )
        is_empty, iso_date = _parse_cursor_date(raw_val, cursor.live_field_type)
        if iso_date is not None and window.start_date <= iso_date <= window.end_date:
            kept.append(rec)
        elif include_empty_cursor and is_empty:
            kept.append(rec)
    return kept


def _filter_records_for_months(
    records: Sequence[dict[str, Any]],
    *,
    cursor: _ResolvedCursor,
    months: Sequence[str],
    include_empty_cursor: bool,
) -> list[dict[str, Any]]:
    target_months = set(months)
    kept: list[dict[str, Any]] = []
    for rec in records:
        raw_val = _extract_cursor_cell_value(
            rec,
            field_id=cursor.field_id,
            live_field_name=cursor.live_field_name,
        )
        is_empty, month_val = _parse_cursor_month(raw_val, cursor.live_field_type)
        if month_val is not None and month_val in target_months:
            kept.append(rec)
        elif include_empty_cursor and is_empty:
            kept.append(rec)
    return kept


def _compute_cursor_stats(
    deduped: Sequence[dict[str, Any]],
    *,
    cursor: _ResolvedCursor | None,
    strategy: TableSyncStrategy,
) -> tuple[int, str | None]:
    if cursor is None or cursor.live_field_name is None:
        return 0, None
    empty_count = 0
    max_cursor: str | None = None
    parser = _parse_cursor_month if strategy == "MONTHLY_FULL_REFRESH" else _parse_cursor_date
    for rec in deduped:
        raw_val = _extract_cursor_cell_value(
            rec,
            field_id=cursor.field_id,
            live_field_name=cursor.live_field_name,
        )
        is_empty, parsed_val = parser(raw_val, cursor.live_field_type)
        if is_empty:
            empty_count += 1
        elif parsed_val is not None and (max_cursor is None or parsed_val > max_cursor):
            max_cursor = parsed_val
    return empty_count, max_cursor


def _resolve_spec_and_window(
    slug: str,
    sync_specs: Mapping[str, Any] | None,
    windows: Mapping[str, Any | None] | None,
) -> tuple[Any | None, Any | None]:
    spec = sync_specs.get(slug) if sync_specs is not None else None
    if spec is not None and spec.table_slug != slug:
        raise SourceConfigurationError(
            f"sync_specs[{slug!r}] has mismatched table_slug={spec.table_slug!r}"
        )
    window = windows.get(slug) if windows is not None else None
    return spec, window


class LocalJsonSourceAdapter:
    """Switchable local JSON source adapter matching UpstreamTableSource."""

    def __init__(
        self,
        source_dir: Path,
        registry: FieldBindingRegistryProtocol,
        table_slug_to_id: Mapping[str, str],
        *,
        schema_path: Path | None = None,
        live_fields_override: Mapping[str, list[dict[str, Any]]] | None = None,
        is_synthetic: bool = True,
        source_kind: str = "local-synthetic",
        now_fn: Callable[[], dt.datetime] | None = None,
    ) -> None:
        resolved_dir = Path(source_dir)
        if not resolved_dir.exists() or not resolved_dir.is_dir():
            raise SourceConfigurationError(
                f"Local source directory does not exist: {resolved_dir}"
            )

        self._source_dir = resolved_dir
        self._registry = registry
        self._table_slug_to_id = _validate_slug_mapping(registry, table_slug_to_id)
        self._live_fields_override = (
            dict(live_fields_override) if live_fields_override is not None else None
        )
        self.is_synthetic = bool(is_synthetic)
        self.source_kind = source_kind
        self._now_fn = now_fn or _default_now
        self._schema_path_provided = schema_path is not None
        self._schema_fields_by_slug = (
            self._load_schema_fields(schema_path) if schema_path is not None else {}
        )

    @staticmethod
    def _load_schema_fields(schema_path: Path) -> dict[str, dict[str, dict[str, Any]]]:
        path = Path(schema_path)
        if not path.exists() or not path.is_file():
            raise SchemaContractError(f"Schema file does not exist: {path}")
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise SchemaContractError(
                f"Invalid schema JSON in {path}: {type(exc).__name__}"
            ) from exc
        if not isinstance(payload, dict):
            raise SchemaContractError(f"Schema root must be a JSON object: {path}")

        by_slug: dict[str, dict[str, dict[str, Any]]] = {}
        for base in payload.get("bases") or []:
            if not isinstance(base, dict):
                continue
            for tbl in base.get("tables") or []:
                if not isinstance(tbl, dict):
                    continue
                t_slug = str(tbl.get("table_slug") or "").strip()
                if not t_slug:
                    continue
                field_map: dict[str, dict[str, Any]] = {}
                for f in tbl.get("fields") or []:
                    if isinstance(f, dict) and f.get("field_name"):
                        field_map[str(f["field_name"])] = f
                by_slug[t_slug] = field_map
        return by_slug

    def _read_table_payload(self, slug: str) -> dict[str, Any]:
        file_path = self._source_dir / f"{slug}.json"
        if not file_path.exists() or not file_path.is_file():
            raise UpstreamPayloadError(f"Missing local source table file: {file_path}")
        try:
            payload = json.loads(file_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise UpstreamPayloadError(
                f"Malformed local JSON in {file_path}: {type(exc).__name__}"
            ) from exc
        if not isinstance(payload, dict):
            raise UpstreamPayloadError(f"Local source JSON root must be an object: {file_path}")
        return payload

    def _synthesize_fields(
        self,
        slug: str,
        table_id: str,
        payload: Mapping[str, Any],
    ) -> list[dict[str, Any]]:
        if self._live_fields_override is not None:
            if table_id in self._live_fields_override:
                return [dict(item) for item in self._live_fields_override[table_id]]
            if slug in self._live_fields_override:
                return [dict(item) for item in self._live_fields_override[slug]]

        explicit_fields = payload.get("fields")
        if explicit_fields is not None:
            if not isinstance(explicit_fields, list):
                raise UpstreamPayloadError(f"Malformed 'fields' list in local table {slug}")
            return [dict(item) if isinstance(item, dict) else item for item in explicit_fields]

        schema_fields = self._schema_fields_by_slug.get(slug, {})
        raw_records = payload.get("records")
        has_records = isinstance(raw_records, list) and len(raw_records) > 0
        observed_keys: set[str] = set()
        if isinstance(raw_records, list):
            for rec in raw_records:
                if not isinstance(rec, Mapping):
                    continue
                rec_fields = rec.get("fields")
                source_map = rec_fields if isinstance(rec_fields, Mapping) else rec
                for key in source_map.keys():
                    if isinstance(key, str):
                        observed_keys.add(key)

        computed_or_relation_types = (18, 19, 20)
        enforce_schema_membership = self._schema_path_provided and bool(schema_fields)
        synthesized: list[dict[str, Any]] = []
        for binding in self._registry.get_table_bindings(table_id):
            in_schema = binding.field_name in schema_fields
            if enforce_schema_membership and not in_schema:
                continue

            in_records = (binding.field_name in observed_keys) or (
                binding.field_id in observed_keys
            )
            if binding.field_type in computed_or_relation_types:
                if not in_records and not in_schema:
                    continue
            elif has_records and not in_records:
                continue

            raw_type = (
                schema_fields[binding.field_name].get("type")
                if in_schema
                else binding.field_type
            )
            item: dict[str, Any] = {
                "field_id": binding.field_id,
                "field_name": binding.field_name,
            }
            if raw_type is not None:
                item["type"] = raw_type
                item["field_type"] = raw_type
            synthesized.append(item)
        return synthesized

    def fetch_table_fields(
        self,
        table_slugs: Sequence[str] | None = None,
    ) -> dict[str, list[dict[str, Any]]]:
        target_slugs = _resolve_requested_slugs(self._table_slug_to_id, table_slugs)
        fields_by_slug: dict[str, list[dict[str, Any]]] = {}
        for slug in target_slugs:
            payload = self._read_table_payload(slug)
            fields_by_slug[slug] = self._synthesize_fields(
                slug, self._table_slug_to_id[slug], payload
            )
        return fields_by_slug

    def _extract_single_table(
        self,
        slug: str,
        table_id: str,
        fields: list[dict[str, Any]],
        raw_records: list[dict[str, Any]],
        spec: Any | None,
        window: Any | None,
    ) -> tuple[list[dict[str, Any]], TableExtractStats]:
        source_key_field, aliases = _resolve_source_key_params(self._registry, table_id, fields)
        effective_strategy: TableSyncStrategy = spec.strategy if spec is not None else "FULL"
        cursor: _ResolvedCursor | None = None
        if spec is not None and (
            spec.cursor_canonical_column is not None or spec.cursor_field_name is not None
        ):
            cursor = _resolve_cursor_field(self._registry, table_id, fields, spec)

        if spec is None or spec.strategy == "FULL" or window is None:
            deduped = deduplicate_records(
                table_id,
                list(raw_records),
                source_key_field=source_key_field,
                source_key_aliases=aliases,
            )
            empty_count, max_cursor = _compute_cursor_stats(
                deduped,
                cursor=cursor,
                strategy=effective_strategy,
            )
            return deduped, TableExtractStats(
                table_slug=slug,
                strategy=effective_strategy,
                window=window,
                pages_fetched=1,
                records_fetched=len(raw_records),
                bisected_windows=0,
                empty_cursor_records=empty_count,
                max_observed_cursor=max_cursor,
                used_fallback_full=False,
            )

        assert cursor is not None
        if cursor.live_field_name is None:
            if cursor.etl_contract == "CRITICAL":
                return [], TableExtractStats(
                    table_slug=slug,
                    strategy=effective_strategy,
                    window=window,
                    pages_fetched=0,
                    records_fetched=0,
                    bisected_windows=0,
                    empty_cursor_records=0,
                    max_observed_cursor=None,
                    used_fallback_full=False,
                )
            deduped = deduplicate_records(
                table_id,
                list(raw_records),
                source_key_field=source_key_field,
                source_key_aliases=aliases,
            )
            return deduped, TableExtractStats(
                table_slug=slug,
                strategy=effective_strategy,
                window=window,
                pages_fetched=1,
                records_fetched=len(raw_records),
                bisected_windows=0,
                empty_cursor_records=0,
                max_observed_cursor=None,
                used_fallback_full=True,
            )

        used_fallback_full = False
        if spec.strategy == "INCREMENTAL_DATE_WINDOW":
            if cursor.live_field_type != 5:
                if not spec.allow_unfiltered_fallback:
                    raise SchemaContractError(
                        f"INCREMENTAL_DATE_WINDOW requires DateTime (type=5) cursor field for "
                        f"{slug}.{cursor.live_field_name}, got type={cursor.live_field_type!r}"
                    )
                used_fallback_full = True
            filtered = _filter_records_for_date_window(
                raw_records,
                cursor=cursor,
                window=window,
                include_empty_cursor=spec.include_empty_cursor,
            )
        else:
            filtered = _filter_records_for_months(
                raw_records,
                cursor=cursor,
                months=window.months,
                include_empty_cursor=spec.include_empty_cursor,
            )

        deduped = deduplicate_records(
            table_id,
            filtered,
            source_key_field=source_key_field,
            source_key_aliases=aliases,
        )
        empty_count, max_cursor = _compute_cursor_stats(
            deduped,
            cursor=cursor,
            strategy=effective_strategy,
        )
        return deduped, TableExtractStats(
            table_slug=slug,
            strategy=effective_strategy,
            window=window,
            pages_fetched=1,
            records_fetched=len(raw_records) if used_fallback_full else len(filtered),
            bisected_windows=0,
            empty_cursor_records=empty_count,
            max_observed_cursor=max_cursor,
            used_fallback_full=used_fallback_full,
        )

    def extract_tables_incremental(
        self,
        table_slugs: Sequence[str] | None = None,
        *,
        sync_specs: Mapping[str, Any] | None = None,
        windows: Mapping[str, Any | None] | None = None,
    ) -> IncrementalExtractResult:
        target_slugs = _resolve_requested_slugs(self._table_slug_to_id, table_slugs)
        fetched_at = self._now_fn().isoformat()
        snapshots: dict[str, TableSnapshot] = {}
        stats_by_table: dict[str, TableExtractStats] = {}

        for slug in target_slugs:
            table_id = self._table_slug_to_id[slug]
            spec, window = _resolve_spec_and_window(slug, sync_specs, windows)
            payload = self._read_table_payload(slug)
            raw_records = payload.get("records")
            if not isinstance(raw_records, list):
                raise UpstreamPayloadError(
                    f"Local source table {slug} must contain a 'records' list"
                )
            fields = self._synthesize_fields(slug, table_id, payload)
            deduped, stats = self._extract_single_table(
                slug, table_id, fields, raw_records, spec, window
            )
            snapshots[slug] = TableSnapshot(
                table_slug=slug,
                table_id=table_id,
                fields=fields,
                records=deduped,
                is_synthetic=self.is_synthetic,
                source_kind=self.source_kind,
                fetched_at=fetched_at,
                extract_stats=stats,
            )
            stats_by_table[slug] = stats

        return IncrementalExtractResult(snapshots=snapshots, stats_by_table=stats_by_table)

    def extract_tables(
        self,
        table_slugs: Sequence[str] | None = None,
        *,
        sync_specs: Mapping[str, Any] | None = None,
        windows: Mapping[str, Any | None] | None = None,
    ) -> dict[str, TableSnapshot]:
        return self.extract_tables_incremental(
            table_slugs,
            sync_specs=sync_specs,
            windows=windows,
        ).snapshots


__all__ = [
    "AuthConfigurationError",
    "BindingCheckReport",
    "BindingValidationSummary",
    "BindingViolation",
    "BindingWarning",
    "DateWindow",
    "FieldBinding",
    "FieldBindingRegistry",
    "FieldBindingRegistryProtocol",
    "FieldUnpacker",
    "HttpResponse",
    "HttpTransport",
    "IncrementalExtractResult",
    "LocalJsonSourceAdapter",
    "MixedDateParser",
    "ParsedDateResult",
    "SchemaContractError",
    "SourceConfigurationError",
    "TableExtractStats",
    "TableSnapshot",
    "TableSyncSpec",
    "TableSyncStrategy",
    "UpstreamPayloadError",
    "UpstreamTableSource",
    "UpstreamTransportError",
    "UrllibHttpTransport",
    "deduplicate_records",
    "is_auth_configuration_error",
    "is_field_binding_registry",
    "is_table_sync_spec",
    "is_upstream_transport_error",
    "resolve_secret_from_env_or_op",
]
