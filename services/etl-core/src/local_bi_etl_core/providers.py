"""Format-neutral SourceProvider and TargetProvider protocols, built-in providers, and registries.

Enables `local_bi_etl_core` to extract from and load into heterogeneous formats/backends
(JSON, CSV, Parquet, SQLite, PGlite export, Postgres, DuckDB, Kafka, and optional lazy
Feishu Bitable) while preserving platform Quality Gates, ObjectStorageAdapter, and
atomic ControlPlanePointerStore semantics.
"""

from __future__ import annotations

import contextlib
import csv
import datetime as dt
import hashlib
import importlib
import io
import json
import os
import re
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Protocol, Sequence, runtime_checkable

from .control_plane import ControlPlanePointerStore, validate_lake_identifier
from .lake_writer import _strict_json_dumps, build_version_artifact_payloads
from .object_storage import (
    LocalFilesystemObjectStorageAdapter,
    ObjectStorageAdapter,
)
from .parquet import ParquetColumnSpec, decode_parquet_table
from .publisher import LakePublisher

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
_SAFE_SQL_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")


class ProviderRegistryError(KeyError):
    """Raised when a requested source or target provider is unknown or misconfigured."""


class OptionalConnectorUnavailableError(ImportError):
    """Raised when an optional connector/backend extra is activated without being installed."""


def _validate_sql_identifier(name: str, label: str = "identifier") -> str:
    if not isinstance(name, str) or not _SAFE_SQL_IDENT_RE.fullmatch(name.strip()):
        raise ValueError(f"Unsafe SQL {label}: {name!r}")
    return name.strip()


def _safe_table_filename(table_name: str) -> str:
    cleaned = str(table_name or "").strip().strip("/")
    if not cleaned or ".." in cleaned.split("/"):
        raise ValueError(f"Unsafe table/artifact name: {table_name!r}")
    return cleaned


def _atomic_write_bytes(target: Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(f"{target.suffix}.tmp.{os.getpid()}")
    tmp.write_bytes(data)
    os.replace(tmp, target)


@dataclass(frozen=True)
class SourceProviderDescriptor:
    provider_id: str
    display_name: str
    formats: tuple[str, ...]
    supports_incremental: bool = False
    optional_extra: str | None = None
    aliases: tuple[str, ...] = ()


@dataclass(frozen=True)
class TargetProviderDescriptor:
    provider_id: str
    display_name: str
    formats: tuple[str, ...]
    supports_atomic_swap: bool = True
    supports_streaming: bool = False
    dlt_destination: str | None = None
    dlt_loader_file_format: str | None = None
    optional_extra: str | None = None
    aliases: tuple[str, ...] = ()


@dataclass(frozen=True)
class SourceExtractContext:
    domain_id: str
    table_slugs: Sequence[str] | None = None
    source_dir: Path | None = None
    is_synthetic: bool = True
    options: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SourceTableBatch:
    table_name: str
    rows: list[dict[str, Any]]
    schema: Sequence[dict[str, Any]] | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class TargetWriteContext:
    domain_id: str
    data_version: str
    lake_root: Path | None = None
    output_dir: Path | None = None
    storage: ObjectStorageAdapter | None = None
    pointer_store: ControlPlanePointerStore | None = None
    promote: bool = True
    dry_run: bool = False
    is_synthetic: bool = True
    source_mode: str = "local-json"
    write_disposition: str = "replace"
    artifact_schemas: Mapping[str, Sequence[ParquetColumnSpec]] | None = None
    options: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class TargetWriteReceipt:
    provider_id: str
    target_format: str
    domain_id: str
    data_version: str
    table_row_counts: dict[str, int]
    artifacts: list[dict[str, Any]] = field(default_factory=list)
    committed: bool = False
    pointer: dict[str, Any] | None = None
    location: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


@runtime_checkable
class SourceProvider(Protocol):
    descriptor: SourceProviderDescriptor

    def validate(self, ctx: SourceExtractContext) -> dict[str, Any]: ...

    def extract(self, ctx: SourceExtractContext) -> dict[str, SourceTableBatch]: ...

    def to_dlt_resources(
        self,
        ctx: SourceExtractContext,
        *,
        dlt_module: Any = None,
    ) -> list[Any]: ...


@runtime_checkable
class TargetProvider(Protocol):
    descriptor: TargetProviderDescriptor

    def destination_spec(self, ctx: TargetWriteContext) -> dict[str, Any]: ...

    def load(
        self,
        tables: Mapping[str, Sequence[Mapping[str, Any]]],
        ctx: TargetWriteContext,
    ) -> TargetWriteReceipt: ...


def _wrap_batches_as_dlt_resources(
    batches: Mapping[str, SourceTableBatch],
    *,
    dlt_module: Any = None,
    write_disposition: str = "replace",
) -> list[Any]:
    resources: list[Any] = []
    for table_name, batch in sorted(batches.items()):
        rows = list(batch.rows)
        if dlt_module is not None and hasattr(dlt_module, "resource"):
            def _make_gen(data: list[dict[str, Any]]) -> Callable[[], Iterable[dict[str, Any]]]:
                def _gen() -> Iterable[dict[str, Any]]:
                    yield from data
                return _gen

            res = dlt_module.resource(
                _make_gen(rows),
                name=table_name,
                write_disposition=write_disposition,
            )
            resources.append(res)
        else:
            resources.append({"name": table_name, "rows": rows, "write_disposition": write_disposition})
    return resources


def _coerce_csv_value(raw: str | None) -> Any:
    if raw is None:
        return None
    text = raw.strip()
    if text == "":
        return None
    lower = text.lower()
    if lower == "true":
        return True
    if lower == "false":
        return False
    try:
        if re.fullmatch(r"-?\d+", text):
            return int(text)
        if re.fullmatch(r"-?\d+\.\d+", text):
            return float(text)
    except ValueError:
        pass
    return raw


class LocalJsonSourceProvider:
    """Format-neutral local JSON directory source provider."""

    descriptor = SourceProviderDescriptor(
        provider_id="local-json",
        display_name="Local JSON Files",
        formats=("json", "jsonl"),
        supports_incremental=False,
        aliases=("local-synthetic", "json"),
    )

    def _resolve_dir(self, ctx: SourceExtractContext) -> Path:
        raw = ctx.source_dir or ctx.options.get("source_dir")
        if raw is None:
            raise ValueError("local-json source provider requires source_dir")
        path = Path(raw)
        if not path.is_dir():
            raise ValueError(f"local-json source_dir does not exist: {path}")
        return path

    def validate(self, ctx: SourceExtractContext) -> dict[str, Any]:
        src_dir = self._resolve_dir(ctx)
        files = sorted(list(src_dir.glob("*.json")) + list(src_dir.glob("*.jsonl")))
        discovered = [f.stem for f in files]
        requested = list(ctx.table_slugs) if ctx.table_slugs else discovered
        missing = [t for t in requested if t not in discovered]
        return {
            "ok": len(missing) == 0 and len(requested) > 0,
            "provider_id": self.descriptor.provider_id,
            "discovered_tables": discovered,
            "missing_tables": missing,
        }

    def extract(self, ctx: SourceExtractContext) -> dict[str, SourceTableBatch]:
        src_dir = self._resolve_dir(ctx)
        requested = set(ctx.table_slugs) if ctx.table_slugs is not None else None
        batches: dict[str, SourceTableBatch] = {}

        for json_file in sorted(src_dir.glob("*.json")):
            payload = json.loads(json_file.read_text(encoding="utf-8"))
            if isinstance(payload, dict):
                slug = str(payload.get("table_slug") or json_file.stem)
                records = list(payload.get("records") or [])
                fields = payload.get("fields")
            elif isinstance(payload, list):
                slug = json_file.stem
                records = list(payload)
                fields = None
            else:
                raise ValueError(f"Unsupported JSON payload root in {json_file}")
            if requested is not None and slug not in requested:
                continue
            batches[slug] = SourceTableBatch(
                table_name=slug,
                rows=records,
                schema=fields if isinstance(fields, list) else None,
                metadata={"source_file": str(json_file), "format": "json"},
            )

        for jsonl_file in sorted(src_dir.glob("*.jsonl")):
            slug = jsonl_file.stem
            if requested is not None and slug not in requested:
                continue
            rows = [
                json.loads(line)
                for line in jsonl_file.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            batches[slug] = SourceTableBatch(
                table_name=slug,
                rows=rows,
                metadata={"source_file": str(jsonl_file), "format": "jsonl"},
            )

        return batches

    def to_dlt_resources(
        self,
        ctx: SourceExtractContext,
        *,
        dlt_module: Any = None,
    ) -> list[Any]:
        return _wrap_batches_as_dlt_resources(self.extract(ctx), dlt_module=dlt_module)


class CsvSourceProvider:
    """Stdlib CSV directory/file source provider."""

    descriptor = SourceProviderDescriptor(
        provider_id="csv",
        display_name="CSV Files",
        formats=("csv",),
        supports_incremental=False,
    )

    def _resolve_dir(self, ctx: SourceExtractContext) -> Path:
        raw = ctx.source_dir or ctx.options.get("source_dir")
        if raw is None:
            raise ValueError("csv source provider requires source_dir")
        path = Path(raw)
        if not path.is_dir():
            raise ValueError(f"csv source_dir does not exist: {path}")
        return path

    def validate(self, ctx: SourceExtractContext) -> dict[str, Any]:
        src_dir = self._resolve_dir(ctx)
        discovered = sorted(f.stem for f in src_dir.glob("*.csv"))
        requested = list(ctx.table_slugs) if ctx.table_slugs else discovered
        missing = [t for t in requested if t not in discovered]
        return {
            "ok": len(missing) == 0 and len(requested) > 0,
            "provider_id": self.descriptor.provider_id,
            "discovered_tables": discovered,
            "missing_tables": missing,
        }

    def extract(self, ctx: SourceExtractContext) -> dict[str, SourceTableBatch]:
        src_dir = self._resolve_dir(ctx)
        delimiter = str(ctx.options.get("delimiter", ","))
        coerce_types = bool(ctx.options.get("coerce_types", True))
        requested = set(ctx.table_slugs) if ctx.table_slugs is not None else None
        batches: dict[str, SourceTableBatch] = {}

        for csv_file in sorted(src_dir.glob("*.csv")):
            slug = csv_file.stem
            if requested is not None and slug not in requested:
                continue
            with csv_file.open("r", encoding="utf-8", newline="") as fh:
                reader = csv.DictReader(fh, delimiter=delimiter)
                rows: list[dict[str, Any]] = []
                for row in reader:
                    if coerce_types:
                        rows.append({k: _coerce_csv_value(v) for k, v in row.items() if k is not None})
                    else:
                        rows.append({k: v for k, v in row.items() if k is not None})
            batches[slug] = SourceTableBatch(
                table_name=slug,
                rows=rows,
                metadata={"source_file": str(csv_file), "format": "csv"},
            )

        return batches

    def to_dlt_resources(
        self,
        ctx: SourceExtractContext,
        *,
        dlt_module: Any = None,
    ) -> list[Any]:
        return _wrap_batches_as_dlt_resources(self.extract(ctx), dlt_module=dlt_module)


class ParquetFilesystemSourceProvider:
    """Zero-dependency Parquet / multi-format filesystem source provider."""

    descriptor = SourceProviderDescriptor(
        provider_id="parquet",
        display_name="Parquet / Filesystem",
        formats=("parquet", "json", "jsonl", "csv"),
        supports_incremental=False,
        aliases=("filesystem", "filesystem-parquet"),
    )

    def _resolve_dir(self, ctx: SourceExtractContext) -> Path:
        raw = ctx.source_dir or ctx.options.get("source_dir")
        if raw is None:
            raise ValueError("parquet/filesystem source provider requires source_dir")
        path = Path(raw)
        if not path.is_dir():
            raise ValueError(f"parquet/filesystem source_dir does not exist: {path}")
        return path

    def validate(self, ctx: SourceExtractContext) -> dict[str, Any]:
        src_dir = self._resolve_dir(ctx)
        discovered = sorted({
            f.stem
            for ext in ("*.parquet", "*.json", "*.jsonl", "*.csv")
            for f in src_dir.glob(ext)
        })
        requested = list(ctx.table_slugs) if ctx.table_slugs else discovered
        missing = [t for t in requested if t not in discovered]
        return {
            "ok": len(missing) == 0 and len(requested) > 0,
            "provider_id": self.descriptor.provider_id,
            "discovered_tables": discovered,
            "missing_tables": missing,
        }

    def extract(self, ctx: SourceExtractContext) -> dict[str, SourceTableBatch]:
        src_dir = self._resolve_dir(ctx)
        requested = set(ctx.table_slugs) if ctx.table_slugs is not None else None
        batches: dict[str, SourceTableBatch] = {}

        for pq_file in sorted(src_dir.glob("*.parquet")):
            slug = pq_file.stem
            if requested is not None and slug not in requested:
                continue
            rows = decode_parquet_table(pq_file.read_bytes())
            batches[slug] = SourceTableBatch(
                table_name=slug,
                rows=rows,
                metadata={"source_file": str(pq_file), "format": "parquet"},
            )

        # Also support fallback JSON/JSONL/CSV files in mixed filesystem directories
        if any(src_dir.glob("*.json")) or any(src_dir.glob("*.jsonl")):
            for slug, batch in LocalJsonSourceProvider().extract(ctx).items():
                batches.setdefault(slug, batch)
        if any(src_dir.glob("*.csv")):
            for slug, batch in CsvSourceProvider().extract(ctx).items():
                batches.setdefault(slug, batch)

        return batches

    def to_dlt_resources(
        self,
        ctx: SourceExtractContext,
        *,
        dlt_module: Any = None,
    ) -> list[Any]:
        return _wrap_batches_as_dlt_resources(self.extract(ctx), dlt_module=dlt_module)


class SqliteSourceProvider:
    """Stdlib SQLite database source provider."""

    descriptor = SourceProviderDescriptor(
        provider_id="sqlite",
        display_name="SQLite Database",
        formats=("sqlite",),
        supports_incremental=True,
    )

    def _resolve_db_path(self, ctx: SourceExtractContext) -> Path:
        raw = ctx.options.get("sqlite_path") or ctx.options.get("db_path")
        if raw is None and ctx.source_dir is not None:
            candidate = Path(ctx.source_dir)
            if candidate.is_file():
                raw = candidate
            else:
                matches = sorted(candidate.glob("*.sqlite")) + sorted(candidate.glob("*.db"))
                if matches:
                    raw = matches[0]
        if raw is None:
            raise ValueError("sqlite source provider requires options['sqlite_path'] or a .sqlite/.db file")
        path = Path(raw)
        if not path.is_file():
            raise ValueError(f"SQLite database file does not exist: {path}")
        return path

    def validate(self, ctx: SourceExtractContext) -> dict[str, Any]:
        db_path = self._resolve_db_path(ctx)
        with contextlib.closing(sqlite3.connect(str(db_path))) as conn:
            cur = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
            )
            discovered = [str(row[0]) for row in cur.fetchall()]
        requested = list(ctx.table_slugs) if ctx.table_slugs else discovered
        missing = [t for t in requested if t not in discovered]
        return {
            "ok": len(missing) == 0 and len(requested) > 0,
            "provider_id": self.descriptor.provider_id,
            "db_path": str(db_path),
            "discovered_tables": discovered,
            "missing_tables": missing,
        }

    def extract(self, ctx: SourceExtractContext) -> dict[str, SourceTableBatch]:
        db_path = self._resolve_db_path(ctx)
        batches: dict[str, SourceTableBatch] = {}
        with contextlib.closing(sqlite3.connect(str(db_path))) as conn:
            conn.row_factory = sqlite3.Row
            cur = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
            )
            discovered = [str(row[0]) for row in cur.fetchall()]
            target_tables = list(ctx.table_slugs) if ctx.table_slugs else discovered
            for tbl in target_tables:
                safe_tbl = _validate_sql_identifier(tbl, "table_name")
                rows = [
                    dict(r)
                    for r in conn.execute(f'SELECT * FROM "{safe_tbl}"').fetchall()
                ]
                batches[safe_tbl] = SourceTableBatch(
                    table_name=safe_tbl,
                    rows=rows,
                    metadata={"db_path": str(db_path), "format": "sqlite"},
                )
        return batches

    def to_dlt_resources(
        self,
        ctx: SourceExtractContext,
        *,
        dlt_module: Any = None,
    ) -> list[Any]:
        return _wrap_batches_as_dlt_resources(self.extract(ctx), dlt_module=dlt_module)


class PostgresSourceProvider:
    """PostgreSQL source provider using injected PgSqlExecutor or optional psycopg."""

    descriptor = SourceProviderDescriptor(
        provider_id="postgres",
        display_name="PostgreSQL",
        formats=("postgres",),
        supports_incremental=True,
        optional_extra="postgres",
    )

    def _get_executor(self, ctx: SourceExtractContext) -> Any:
        executor = ctx.options.get("executor")
        if executor is not None:
            return executor
        dsn = str(ctx.options.get("dsn") or os.environ.get("ETL_SOURCE_PG_URL") or "").strip()
        if not dsn:
            raise ValueError("postgres source provider requires options['executor'], options['dsn'], or ETL_SOURCE_PG_URL")
        from .control_plane import PsycopgSqlExecutor

        return PsycopgSqlExecutor(dsn)

    def validate(self, ctx: SourceExtractContext) -> dict[str, Any]:
        executor = self._get_executor(ctx)
        schema_name = _validate_sql_identifier(str(ctx.options.get("schema") or "public"), "schema")
        rows = executor.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = %s ORDER BY table_name",
            (schema_name,),
        )
        discovered = [str(r["table_name"]) for r in rows]
        requested = list(ctx.table_slugs) if ctx.table_slugs else discovered
        missing = [t for t in requested if t not in discovered]
        return {
            "ok": len(missing) == 0 and len(requested) > 0,
            "provider_id": self.descriptor.provider_id,
            "schema": schema_name,
            "discovered_tables": discovered,
            "missing_tables": missing,
        }

    def extract(self, ctx: SourceExtractContext) -> dict[str, SourceTableBatch]:
        executor = self._get_executor(ctx)
        schema_name = _validate_sql_identifier(str(ctx.options.get("schema") or "public"), "schema")
        target_tables = list(ctx.table_slugs or ctx.options.get("tables") or ())
        if not target_tables:
            info = self.validate(ctx)
            target_tables = list(info["discovered_tables"])
        batches: dict[str, SourceTableBatch] = {}
        for tbl in target_tables:
            safe_tbl = _validate_sql_identifier(tbl, "table_name")
            rows = [dict(r) for r in executor.query(f'SELECT * FROM "{schema_name}"."{safe_tbl}"')]
            batches[safe_tbl] = SourceTableBatch(
                table_name=safe_tbl,
                rows=rows,
                metadata={"schema": schema_name, "format": "postgres"},
            )
        return batches

    def to_dlt_resources(
        self,
        ctx: SourceExtractContext,
        *,
        dlt_module: Any = None,
    ) -> list[Any]:
        return _wrap_batches_as_dlt_resources(self.extract(ctx), dlt_module=dlt_module)


class KafkaSourceProvider:
    """Kafka topic consumer source provider (injected consumer or optional confluent_kafka)."""

    descriptor = SourceProviderDescriptor(
        provider_id="kafka",
        display_name="Apache Kafka",
        formats=("kafka", "json"),
        supports_incremental=True,
        optional_extra="kafka",
    )

    def _resolve_topics(self, ctx: SourceExtractContext) -> list[str]:
        topics = ctx.options.get("topics") or ctx.table_slugs or ()
        return [str(t).strip() for t in topics if str(t).strip()]

    def validate(self, ctx: SourceExtractContext) -> dict[str, Any]:
        topics = self._resolve_topics(ctx)
        has_consumer = callable(ctx.options.get("consumer_fn")) or bool(
            ctx.options.get("bootstrap_servers") or os.environ.get("KAFKA_BOOTSTRAP_SERVERS")
        )
        return {
            "ok": bool(topics) and has_consumer,
            "provider_id": self.descriptor.provider_id,
            "topics": topics,
            "has_consumer": has_consumer,
        }

    def extract(self, ctx: SourceExtractContext) -> dict[str, SourceTableBatch]:
        topics = self._resolve_topics(ctx)
        if not topics:
            raise ValueError("kafka source provider requires topics (table_slugs or options['topics'])")
        consumer_fn = ctx.options.get("consumer_fn")
        max_messages = int(ctx.options.get("max_messages", 10_000))
        batches: dict[str, SourceTableBatch] = {}

        if callable(consumer_fn):
            for topic in topics:
                raw_msgs = list(consumer_fn(topic, max_messages))
                rows: list[dict[str, Any]] = []
                for msg in raw_msgs:
                    if isinstance(msg, (bytes, bytearray)):
                        rows.append(json.loads(msg.decode("utf-8")))
                    elif isinstance(msg, str):
                        rows.append(json.loads(msg))
                    elif isinstance(msg, Mapping):
                        rows.append(dict(msg))
                batches[topic] = SourceTableBatch(
                    table_name=topic,
                    rows=rows,
                    metadata={"topic": topic, "format": "kafka"},
                )
            return batches

        try:
            confluent_kafka = importlib.import_module("confluent_kafka")
        except ImportError as exc:
            raise OptionalConnectorUnavailableError(
                "Kafka source provider requires optional dependency 'confluent-kafka' "
                "(install with `pip install 'local-bi-etl-core[kafka]'`) or options['consumer_fn']"
            ) from exc

        bootstrap = str(
            ctx.options.get("bootstrap_servers") or os.environ.get("KAFKA_BOOTSTRAP_SERVERS") or ""
        ).strip()
        if not bootstrap:
            raise ValueError("kafka source provider requires bootstrap_servers or KAFKA_BOOTSTRAP_SERVERS")
        group_id = str(ctx.options.get("group_id") or f"etl-{ctx.domain_id}")
        consumer = confluent_kafka.Consumer(
            {
                "bootstrap.servers": bootstrap,
                "group.id": group_id,
                "auto.offset.reset": str(ctx.options.get("auto_offset_reset", "earliest")),
            }
        )
        try:
            consumer.subscribe(topics)
            grouped: dict[str, list[dict[str, Any]]] = {t: [] for t in topics}
            poll_timeout = float(ctx.options.get("poll_timeout_seconds", 1.0))
            count = 0
            while count < max_messages:
                msg = consumer.poll(poll_timeout)
                if msg is None:
                    break
                if msg.error():
                    continue
                payload = msg.value()
                decoded = json.loads(payload.decode("utf-8")) if isinstance(payload, (bytes, bytearray)) else payload
                if isinstance(decoded, dict):
                    grouped.setdefault(str(msg.topic()), []).append(decoded)
                    count += 1
            for topic, rows in grouped.items():
                batches[topic] = SourceTableBatch(
                    table_name=topic,
                    rows=rows,
                    metadata={"topic": topic, "format": "kafka"},
                )
        finally:
            consumer.close()
        return batches

    def to_dlt_resources(
        self,
        ctx: SourceExtractContext,
        *,
        dlt_module: Any = None,
    ) -> list[Any]:
        return _wrap_batches_as_dlt_resources(self.extract(ctx), dlt_module=dlt_module)


def _lazy_import_feishu_bitable_kit() -> Any:
    """Lazily import optional `feishu_bitable_kit` connector package."""
    try:
        return importlib.import_module("feishu_bitable_kit")
    except ImportError as exc:
        raise OptionalConnectorUnavailableError(
            "Feishu Bitable connector is an optional dependency; install with "
            "`pip install 'local-bi-etl-core[feishu]'` or add packages/feishu-bitable/src to PYTHONPATH"
        ) from exc


class FeishuBitableSourceProvider:
    """Optional Feishu Bitable source provider with strictly lazy `feishu_bitable_kit` import."""

    descriptor = SourceProviderDescriptor(
        provider_id="feishu-bitable",
        display_name="Feishu Bitable OpenAPI",
        formats=("bitable",),
        supports_incremental=True,
        optional_extra="feishu",
    )

    def _resolve_adapter(self, ctx: SourceExtractContext) -> Any:
        adapter = ctx.options.get("source_adapter")
        if adapter is not None:
            return adapter

        fb = _lazy_import_feishu_bitable_kit()
        registry = ctx.options.get("registry")
        table_slug_to_id = ctx.options.get("table_slug_to_id")
        app_token = str(ctx.options.get("app_token") or os.environ.get("BITABLE_APP_TOKEN") or "").strip()
        if registry is None or not table_slug_to_id or not app_token:
            raise ValueError(
                "feishu-bitable source provider requires options['source_adapter'] or "
                "(registry, table_slug_to_id, app_token)"
            )
        auth_client = ctx.options.get("auth_client") or fb.FeishuAuthClient.from_env(
            transport=ctx.options.get("http_transport")
        )
        client = fb.BitableClient(
            auth_client.get_tenant_access_token,
            transport=ctx.options.get("http_transport"),
        )
        return fb.FeishuBitableSourceAdapter(
            client=client,
            app_token=app_token,
            registry=registry,
            table_slug_to_id=table_slug_to_id,
            is_synthetic=ctx.is_synthetic,
        )

    def validate(self, ctx: SourceExtractContext) -> dict[str, Any]:
        adapter = self._resolve_adapter(ctx)
        fields_by_slug = adapter.fetch_table_fields(ctx.table_slugs)
        return {
            "ok": len(fields_by_slug) > 0 and all(len(v) > 0 for v in fields_by_slug.values()),
            "provider_id": self.descriptor.provider_id,
            "discovered_tables": sorted(fields_by_slug.keys()),
        }

    def extract(self, ctx: SourceExtractContext) -> dict[str, SourceTableBatch]:
        adapter = self._resolve_adapter(ctx)
        snapshots = adapter.extract_tables(ctx.table_slugs)
        batches: dict[str, SourceTableBatch] = {}
        for slug, snap in snapshots.items():
            batches[slug] = SourceTableBatch(
                table_name=slug,
                rows=list(snap.records),
                schema=list(snap.fields),
                metadata={
                    "table_id": snap.table_id,
                    "source_kind": snap.source_kind,
                    "fetched_at": snap.fetched_at,
                },
            )
        return batches

    def to_dlt_resources(
        self,
        ctx: SourceExtractContext,
        *,
        dlt_module: Any = None,
    ) -> list[Any]:
        return _wrap_batches_as_dlt_resources(self.extract(ctx), dlt_module=dlt_module)


# ---------------------------------------------------------------------------
# Target Providers
# ---------------------------------------------------------------------------


def _resolve_storage_adapter(ctx: TargetWriteContext) -> ObjectStorageAdapter | None:
    if ctx.storage is not None:
        return ctx.storage
    if ctx.lake_root is not None:
        return LocalFilesystemObjectStorageAdapter(Path(ctx.lake_root))
    return None


def _write_format_artifacts_to_storage(
    *,
    provider_id: str,
    target_format: str,
    encoded_files: list[tuple[str, bytes, str, int]],
    ctx: TargetWriteContext,
) -> TargetWriteReceipt:
    """Persist encoded artifacts to output_dir or ObjectStorageAdapter + optional pointer commit."""
    validate_lake_identifier(ctx.domain_id, "domain_id")
    validate_lake_identifier(ctx.data_version, "data_version")

    table_counts: dict[str, int] = {}
    manifest_entries: list[dict[str, Any]] = []
    for rel_path, raw_bytes, content_type, row_count in encoded_files:
        sha256 = hashlib.sha256(raw_bytes).hexdigest()
        stem = rel_path.rsplit(".", 1)[0]
        table_counts[stem] = row_count
        manifest_entries.append(
            {
                "name": Path(stem).name,
                "path": rel_path,
                "rowCount": row_count,
                "byteSize": len(raw_bytes),
                "sha256": sha256,
                "format": target_format,
                "contentType": content_type,
            }
        )

    manifest = {
        "domainId": ctx.domain_id,
        "dataVersion": ctx.data_version,
        "generatedAt": dt.datetime.now(TZ_UTC8).isoformat(),
        "targetProvider": provider_id,
        "targetFormat": target_format,
        "isSynthetic": bool(ctx.is_synthetic),
        "sourceMode": ctx.source_mode,
        "artifacts": manifest_entries,
    }
    manifest_bytes = (_strict_json_dumps(manifest) + "\n").encode("utf-8")
    manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()

    if ctx.dry_run:
        return TargetWriteReceipt(
            provider_id=provider_id,
            target_format=target_format,
            domain_id=ctx.domain_id,
            data_version=ctx.data_version,
            table_row_counts=table_counts,
            artifacts=manifest_entries,
            committed=False,
            metadata={"dry_run": True, "manifest_sha256": manifest_sha},
        )

    if ctx.output_dir is not None:
        base_dir = Path(ctx.output_dir) / ctx.domain_id / f"v={ctx.data_version}"
        for rel_path, raw_bytes, _, _ in encoded_files:
            _atomic_write_bytes(base_dir / rel_path, raw_bytes)
        _atomic_write_bytes(base_dir / "release-manifest.json", manifest_bytes)
        return TargetWriteReceipt(
            provider_id=provider_id,
            target_format=target_format,
            domain_id=ctx.domain_id,
            data_version=ctx.data_version,
            table_row_counts=table_counts,
            artifacts=manifest_entries,
            committed=True,
            location=str(base_dir),
            metadata={"manifest_sha256": manifest_sha},
        )

    storage = _resolve_storage_adapter(ctx)
    if storage is None:
        raise ValueError(f"{provider_id} target requires output_dir, lake_root, or storage")

    prefix = f"{ctx.domain_id}/lake/v={ctx.data_version}"
    for rel_path, raw_bytes, content_type, _ in encoded_files:
        storage.put_object(
            f"{prefix}/{rel_path}",
            raw_bytes,
            content_type=content_type,
            if_none_match=True,
        )
    manifest_key = f"{prefix}/release-manifest.json"
    storage.put_object(
        manifest_key,
        manifest_bytes,
        content_type="application/json; charset=utf-8",
        if_none_match=True,
    )

    pointer_dict: dict[str, Any] | None = None
    if ctx.pointer_store is not None:
        ctx.pointer_store.register_release_version(
            domain_id=ctx.domain_id,
            data_version=ctx.data_version,
            manifest_path=manifest_key,
            manifest_sha256=manifest_sha,
            artifact_count=len(manifest_entries),
            total_byte_size=sum(int(e["byteSize"]) for e in manifest_entries),
            storage_backend=storage.backend_name,
            storage_bucket=storage.bucket_name,
            storage_prefix=storage.key_prefix,
            is_synthetic=bool(ctx.is_synthetic),
            source_mode=ctx.source_mode,
            manifest_json=manifest,
        )
        if ctx.promote:
            ptr = ctx.pointer_store.swap_pointer(
                domain_id=ctx.domain_id,
                target_version=ctx.data_version,
                actor="dlt-engine",
                reason=f"publish:{provider_id}",
            )
            pointer_dict = {
                "domainId": ptr.domain_id,
                "activeVersion": ptr.active_version,
                "previousVersion": ptr.previous_version,
                "manifestPath": ptr.manifest_path,
                "pointerRevision": ptr.pointer_revision,
            }

    return TargetWriteReceipt(
        provider_id=provider_id,
        target_format=target_format,
        domain_id=ctx.domain_id,
        data_version=ctx.data_version,
        table_row_counts=table_counts,
        artifacts=manifest_entries,
        committed=True,
        pointer=pointer_dict,
        location=prefix,
        metadata={"manifest_key": manifest_key, "manifest_sha256": manifest_sha},
    )


class FilesystemParquetTargetProvider:
    """Parquet lakehouse target provider backed by ObjectStorageAdapter + ControlPlanePointerStore."""

    descriptor = TargetProviderDescriptor(
        provider_id="filesystem-parquet",
        display_name="Filesystem / Object Storage (Parquet)",
        formats=("parquet",),
        supports_atomic_swap=True,
        dlt_destination="filesystem",
        dlt_loader_file_format="parquet",
        aliases=("parquet", "lakehouse"),
    )

    def destination_spec(self, ctx: TargetWriteContext) -> dict[str, Any]:
        bucket_url = str(ctx.output_dir or ctx.lake_root or ".local-lake")
        return {
            "destination": "filesystem",
            "loader_file_format": "parquet",
            "destination_kwargs": {"bucket_url": bucket_url},
        }

    def load(
        self,
        tables: Mapping[str, Sequence[Mapping[str, Any]]],
        ctx: TargetWriteContext,
    ) -> TargetWriteReceipt:
        artifacts = {k: [dict(r) for r in rows] for k, rows in tables.items()}
        formats = tuple(ctx.options.get("artifact_formats") or ("parquet",))
        compression = str(ctx.options.get("parquet_compression") or "gzip")

        if ctx.dry_run:
            manifest, _, encoded = build_version_artifact_payloads(
                ctx.domain_id,
                ctx.data_version,
                artifacts,
                is_synthetic=ctx.is_synthetic,
                source_mode=ctx.source_mode,
                formats=formats,
                compression=compression,  # type: ignore[arg-type]
                artifact_schemas=ctx.artifact_schemas,
            )
            return TargetWriteReceipt(
                provider_id=self.descriptor.provider_id,
                target_format="parquet",
                domain_id=ctx.domain_id,
                data_version=ctx.data_version,
                table_row_counts={k: len(v) for k, v in artifacts.items()},
                artifacts=list(manifest.get("artifacts") or []),
                committed=False,
                metadata={"dry_run": True, "encoded_count": len(encoded)},
            )

        if ctx.output_dir is not None and ctx.storage is None and ctx.pointer_store is None:
            manifest, manifest_bytes, encoded = build_version_artifact_payloads(
                ctx.domain_id,
                ctx.data_version,
                artifacts,
                is_synthetic=ctx.is_synthetic,
                source_mode=ctx.source_mode,
                formats=formats,
                compression=compression,  # type: ignore[arg-type]
                artifact_schemas=ctx.artifact_schemas,
            )
            base_dir = Path(ctx.output_dir) / ctx.domain_id / f"v={ctx.data_version}"
            for rel_path, raw_bytes, _, _, _ in encoded:
                _atomic_write_bytes(base_dir / rel_path, raw_bytes)
            _atomic_write_bytes(base_dir / "release-manifest.json", manifest_bytes)
            return TargetWriteReceipt(
                provider_id=self.descriptor.provider_id,
                target_format="parquet",
                domain_id=ctx.domain_id,
                data_version=ctx.data_version,
                table_row_counts={k: len(v) for k, v in artifacts.items()},
                artifacts=list(manifest.get("artifacts") or []),
                committed=True,
                location=str(base_dir),
            )

        storage = _resolve_storage_adapter(ctx)
        if storage is None:
            raise ValueError("filesystem-parquet target requires lake_root, output_dir, or storage")
        publisher = LakePublisher(storage, pointer_store=ctx.pointer_store)
        report = publisher.publish_rows(
            ctx.domain_id,
            ctx.data_version,
            artifacts,
            is_synthetic=ctx.is_synthetic,
            source_mode=ctx.source_mode,
            formats=formats,
            compression=compression,  # type: ignore[arg-type]
            promote=ctx.promote,
            artifact_schemas=ctx.artifact_schemas,
        )
        return TargetWriteReceipt(
            provider_id=self.descriptor.provider_id,
            target_format="parquet",
            domain_id=ctx.domain_id,
            data_version=ctx.data_version,
            table_row_counts={k: len(v) for k, v in artifacts.items()},
            artifacts=[
                {
                    "name": a.name,
                    "path": a.key,
                    "rowCount": a.row_count,
                    "byteSize": a.byte_size,
                    "sha256": a.sha256,
                    "format": a.format,
                }
                for a in report.artifacts
            ],
            committed=True,
            pointer=report.pointer,
            location=report.manifest_key,
            metadata={"verified": report.verified, "manifest_sha256": report.manifest_sha256},
        )


class FilesystemCsvTargetProvider:
    """RFC-4180 CSV target provider writing versioned CSV files + release manifest."""

    descriptor = TargetProviderDescriptor(
        provider_id="filesystem-csv",
        display_name="Filesystem / Object Storage (CSV)",
        formats=("csv",),
        supports_atomic_swap=True,
        dlt_destination="filesystem",
        dlt_loader_file_format="csv",
        aliases=("csv",),
    )

    def destination_spec(self, ctx: TargetWriteContext) -> dict[str, Any]:
        bucket_url = str(ctx.output_dir or ctx.lake_root or ".local-lake")
        return {
            "destination": "filesystem",
            "loader_file_format": "csv",
            "destination_kwargs": {"bucket_url": bucket_url},
        }

    def load(
        self,
        tables: Mapping[str, Sequence[Mapping[str, Any]]],
        ctx: TargetWriteContext,
    ) -> TargetWriteReceipt:
        encoded: list[tuple[str, bytes, str, int]] = []
        for table_name, raw_rows in sorted(tables.items()):
            stem = _safe_table_filename(table_name)
            rows = [dict(r) for r in raw_rows]
            columns: list[str] = []
            seen: set[str] = set()
            for r in rows:
                for col in r.keys():
                    if col not in seen:
                        seen.add(col)
                        columns.append(str(col))
            buf = io.StringIO()
            if columns:
                writer = csv.DictWriter(buf, fieldnames=columns, extrasaction="ignore")
                writer.writeheader()
                for r in rows:
                    flat = {
                        k: (json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else v)
                        for k, v in r.items()
                    }
                    writer.writerow(flat)
            encoded.append(
                (f"{stem}.csv", buf.getvalue().encode("utf-8"), "text/csv; charset=utf-8", len(rows))
            )
        return _write_format_artifacts_to_storage(
            provider_id=self.descriptor.provider_id,
            target_format="csv",
            encoded_files=encoded,
            ctx=ctx,
        )


class FilesystemJsonlTargetProvider:
    """Newline-delimited JSONL target provider writing versioned JSONL files + manifest."""

    descriptor = TargetProviderDescriptor(
        provider_id="filesystem-jsonl",
        display_name="Filesystem / Object Storage (JSONL)",
        formats=("jsonl",),
        supports_atomic_swap=True,
        dlt_destination="filesystem",
        dlt_loader_file_format="jsonl",
        aliases=("jsonl",),
    )

    def destination_spec(self, ctx: TargetWriteContext) -> dict[str, Any]:
        bucket_url = str(ctx.output_dir or ctx.lake_root or ".local-lake")
        return {
            "destination": "filesystem",
            "loader_file_format": "jsonl",
            "destination_kwargs": {"bucket_url": bucket_url},
        }

    def load(
        self,
        tables: Mapping[str, Sequence[Mapping[str, Any]]],
        ctx: TargetWriteContext,
    ) -> TargetWriteReceipt:
        encoded: list[tuple[str, bytes, str, int]] = []
        for table_name, raw_rows in sorted(tables.items()):
            stem = _safe_table_filename(table_name)
            rows = [dict(r) for r in raw_rows]
            lines = [
                json.dumps(r, ensure_ascii=False, allow_nan=False, default=str) for r in rows
            ]
            payload = ("\n".join(lines) + ("\n" if lines else "")).encode("utf-8")
            encoded.append(
                (
                    f"{stem}.jsonl",
                    payload,
                    "application/x-ndjson; charset=utf-8",
                    len(rows),
                )
            )
        return _write_format_artifacts_to_storage(
            provider_id=self.descriptor.provider_id,
            target_format="jsonl",
            encoded_files=encoded,
            ctx=ctx,
        )


def _sqlite_col_type(values: Sequence[Any]) -> str:
    non_null = [v for v in values if v is not None]
    if not non_null:
        return "TEXT"
    if all(isinstance(v, bool) for v in non_null):
        return "INTEGER"
    if all(isinstance(v, int) and not isinstance(v, bool) for v in non_null):
        return "INTEGER"
    if all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in non_null):
        return "REAL"
    return "TEXT"


class SqliteTargetProvider:
    """Atomic stdlib SQLite database target provider."""

    descriptor = TargetProviderDescriptor(
        provider_id="sqlite",
        display_name="SQLite Database",
        formats=("sqlite",),
        supports_atomic_swap=True,
        dlt_destination=None,
    )

    def destination_spec(self, ctx: TargetWriteContext) -> dict[str, Any]:
        db_path = self._resolve_db_path(ctx)
        return {"destination": "sqlite", "destination_kwargs": {"db_path": str(db_path)}}

    def _resolve_db_path(self, ctx: TargetWriteContext) -> Path:
        raw = ctx.options.get("sqlite_path") or ctx.options.get("db_path")
        if raw is not None:
            return Path(raw)
        base = Path(ctx.output_dir or ctx.lake_root or ".local-lake")
        return base / ctx.domain_id / f"v={ctx.data_version}" / f"{ctx.domain_id}.sqlite"

    def load(
        self,
        tables: Mapping[str, Sequence[Mapping[str, Any]]],
        ctx: TargetWriteContext,
    ) -> TargetWriteReceipt:
        db_path = self._resolve_db_path(ctx)
        counts = {k: len(v) for k, v in tables.items()}
        if ctx.dry_run:
            return TargetWriteReceipt(
                provider_id=self.descriptor.provider_id,
                target_format="sqlite",
                domain_id=ctx.domain_id,
                data_version=ctx.data_version,
                table_row_counts=counts,
                committed=False,
                location=str(db_path),
                metadata={"dry_run": True},
            )

        db_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = db_path.with_suffix(f"{db_path.suffix}.tmp.{os.getpid()}")
        if tmp_path.exists():
            tmp_path.unlink()

        conn = sqlite3.connect(str(tmp_path))
        try:
            with conn:
                for raw_name, raw_rows in sorted(tables.items()):
                    tbl = _validate_sql_identifier(raw_name.replace("/", "_").replace("-", "_"), "table_name")
                    rows = [dict(r) for r in raw_rows]
                    cols: list[str] = []
                    seen: set[str] = set()
                    for r in rows:
                        for c in r.keys():
                            if c not in seen:
                                seen.add(c)
                                cols.append(_validate_sql_identifier(str(c), "column_name"))
                    if not cols:
                        cols = ["_empty"]
                    col_defs = ", ".join(
                        f'"{c}" {_sqlite_col_type([r.get(c) for r in rows])}' for c in cols
                    )
                    conn.execute(f'CREATE TABLE "{tbl}" ({col_defs})')
                    if rows:
                        placeholders = ", ".join("?" for _ in cols)
                        col_list = ", ".join(f'"{c}"' for c in cols)
                        insert_sql = f'INSERT INTO "{tbl}" ({col_list}) VALUES ({placeholders})'
                        batch_vals: list[tuple[Any, ...]] = []
                        for r in rows:
                            vals = []
                            for c in cols:
                                v = r.get(c)
                                if isinstance(v, (dict, list)):
                                    vals.append(json.dumps(v, ensure_ascii=False))
                                elif isinstance(v, bool):
                                    vals.append(1 if v else 0)
                                else:
                                    vals.append(v)
                            batch_vals.append(tuple(vals))
                        conn.executemany(insert_sql, batch_vals)
        finally:
            conn.close()

        os.replace(tmp_path, db_path)
        sha256 = hashlib.sha256(db_path.read_bytes()).hexdigest()
        return TargetWriteReceipt(
            provider_id=self.descriptor.provider_id,
            target_format="sqlite",
            domain_id=ctx.domain_id,
            data_version=ctx.data_version,
            table_row_counts=counts,
            artifacts=[
                {
                    "path": db_path.name,
                    "byteSize": db_path.stat().st_size,
                    "sha256": sha256,
                    "format": "sqlite",
                }
            ],
            committed=True,
            location=str(db_path),
            metadata={"sha256": sha256},
        )


def _pg_col_type(values: Sequence[Any]) -> str:
    non_null = [v for v in values if v is not None]
    if not non_null:
        return "TEXT"
    if all(isinstance(v, bool) for v in non_null):
        return "BOOLEAN"
    if all(isinstance(v, int) and not isinstance(v, bool) for v in non_null):
        return "BIGINT"
    if all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in non_null):
        return "DOUBLE PRECISION"
    if any(isinstance(v, (dict, list)) for v in non_null):
        return "JSONB"
    return "TEXT"


def _sql_literal(value: Any) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, (dict, list)):
        text = json.dumps(value, ensure_ascii=False).replace("'", "''")
        return f"'{text}'::jsonb"
    text = str(value).replace("'", "''")
    return f"'{text}'"


class PgliteExportTargetProvider:
    """PostgreSQL/PGlite-compatible SQL + JSONL hydration bundle target provider."""

    descriptor = TargetProviderDescriptor(
        provider_id="pglite-export",
        display_name="PGlite SQL/Bundle Export",
        formats=("sql", "jsonl"),
        supports_atomic_swap=True,
        aliases=("pglite",),
    )

    def destination_spec(self, ctx: TargetWriteContext) -> dict[str, Any]:
        return {
            "destination": "filesystem",
            "loader_file_format": "jsonl",
            "destination_kwargs": {"bucket_url": str(ctx.output_dir or ctx.lake_root or ".local-lake")},
        }

    def load(
        self,
        tables: Mapping[str, Sequence[Mapping[str, Any]]],
        ctx: TargetWriteContext,
    ) -> TargetWriteReceipt:
        encoded: list[tuple[str, bytes, str, int]] = []
        schema_parts: list[str] = [
            f"-- PGlite hydration schema for {ctx.domain_id}@{ctx.data_version}",
            "BEGIN;",
        ]
        for raw_name, raw_rows in sorted(tables.items()):
            tbl = _validate_sql_identifier(raw_name.replace("/", "_").replace("-", "_"), "table_name")
            rows = [dict(r) for r in raw_rows]
            cols: list[str] = []
            seen: set[str] = set()
            for r in rows:
                for c in r.keys():
                    if c not in seen:
                        seen.add(c)
                        cols.append(_validate_sql_identifier(str(c), "column_name"))
            if not cols:
                cols = ["_empty"]
            col_defs = ", ".join(
                f'"{c}" {_pg_col_type([r.get(c) for r in rows])}' for c in cols
            )
            ddl = f'DROP TABLE IF EXISTS "{tbl}";\nCREATE TABLE "{tbl}" ({col_defs});'
            schema_parts.append(ddl)

            table_sql = [ddl]
            col_list = ", ".join(f'"{c}"' for c in cols)
            for r in rows:
                vals = ", ".join(_sql_literal(r.get(c)) for c in cols)
                table_sql.append(f'INSERT INTO "{tbl}" ({col_list}) VALUES ({vals});')
            encoded.append(
                (
                    f"pglite/{tbl}.sql",
                    ("\n".join(table_sql) + "\n").encode("utf-8"),
                    "application/sql; charset=utf-8",
                    len(rows),
                )
            )

        schema_parts.append("COMMIT;")
        encoded.append(
            (
                "pglite/schema.sql",
                ("\n".join(schema_parts) + "\n").encode("utf-8"),
                "application/sql; charset=utf-8",
                len(tables),
            )
        )
        return _write_format_artifacts_to_storage(
            provider_id=self.descriptor.provider_id,
            target_format="pglite-sql",
            encoded_files=encoded,
            ctx=ctx,
        )


class PostgresTargetProvider:
    """PostgreSQL target provider supporting dlt `postgres` destination or PgSqlExecutor."""

    descriptor = TargetProviderDescriptor(
        provider_id="postgres",
        display_name="PostgreSQL",
        formats=("postgres",),
        supports_atomic_swap=True,
        dlt_destination="postgres",
        optional_extra="postgres",
    )

    def destination_spec(self, ctx: TargetWriteContext) -> dict[str, Any]:
        dsn = str(ctx.options.get("dsn") or os.environ.get("ETL_TARGET_PG_URL") or "").strip()
        kwargs: dict[str, Any] = {}
        if dsn:
            kwargs["credentials"] = dsn
        return {"destination": "postgres", "destination_kwargs": kwargs}

    def load(
        self,
        tables: Mapping[str, Sequence[Mapping[str, Any]]],
        ctx: TargetWriteContext,
    ) -> TargetWriteReceipt:
        schema_name = _validate_sql_identifier(str(ctx.options.get("schema") or "public"), "schema")
        counts = {k: len(v) for k, v in tables.items()}
        if ctx.dry_run:
            return TargetWriteReceipt(
                provider_id=self.descriptor.provider_id,
                target_format="postgres",
                domain_id=ctx.domain_id,
                data_version=ctx.data_version,
                table_row_counts=counts,
                committed=False,
                location=f"postgres://{schema_name}",
                metadata={"dry_run": True},
            )

        executor = ctx.options.get("executor")
        if executor is None:
            dsn = str(ctx.options.get("dsn") or os.environ.get("ETL_TARGET_PG_URL") or "").strip()
            if not dsn:
                raise ValueError(
                    "postgres target requires options['executor'], options['dsn'], or ETL_TARGET_PG_URL"
                )
            from .control_plane import PsycopgSqlExecutor

            executor = PsycopgSqlExecutor(dsn)

        for raw_name, raw_rows in sorted(tables.items()):
            tbl = _validate_sql_identifier(raw_name.replace("/", "_").replace("-", "_"), "table_name")
            rows = [dict(r) for r in raw_rows]
            cols: list[str] = []
            seen: set[str] = set()
            for r in rows:
                for c in r.keys():
                    if c not in seen:
                        seen.add(c)
                        cols.append(_validate_sql_identifier(str(c), "column_name"))
            if not cols:
                continue
            col_defs = ", ".join(
                f'"{c}" {_pg_col_type([r.get(c) for r in rows])}' for c in cols
            )
            executor.query(f'CREATE TABLE IF NOT EXISTS "{schema_name}"."{tbl}" ({col_defs})')
            if ctx.write_disposition == "replace":
                executor.query(f'TRUNCATE TABLE "{schema_name}"."{tbl}"')
            placeholders = ", ".join("%s" for _ in cols)
            col_list = ", ".join(f'"{c}"' for c in cols)
            insert_sql = f'INSERT INTO "{schema_name}"."{tbl}" ({col_list}) VALUES ({placeholders})'
            for r in rows:
                params = tuple(
                    json.dumps(r.get(c), ensure_ascii=False)
                    if isinstance(r.get(c), (dict, list))
                    else r.get(c)
                    for c in cols
                )
                executor.query(insert_sql, params)

        return TargetWriteReceipt(
            provider_id=self.descriptor.provider_id,
            target_format="postgres",
            domain_id=ctx.domain_id,
            data_version=ctx.data_version,
            table_row_counts=counts,
            committed=True,
            location=f"postgres://{schema_name}",
            metadata={"schema": schema_name},
        )


class DuckdbTargetProvider:
    """DuckDB target provider supporting dlt `duckdb` destination or optional `duckdb` Python package."""

    descriptor = TargetProviderDescriptor(
        provider_id="duckdb",
        display_name="DuckDB",
        formats=("duckdb",),
        supports_atomic_swap=True,
        dlt_destination="duckdb",
        optional_extra="duckdb",
    )

    def _resolve_db_path(self, ctx: TargetWriteContext) -> Path:
        raw = ctx.options.get("duckdb_path") or ctx.options.get("db_path")
        if raw is not None:
            return Path(raw)
        base = Path(ctx.output_dir or ctx.lake_root or ".local-lake")
        return base / ctx.domain_id / f"v={ctx.data_version}" / f"{ctx.domain_id}.duckdb"

    def destination_spec(self, ctx: TargetWriteContext) -> dict[str, Any]:
        return {
            "destination": "duckdb",
            "destination_kwargs": {"credentials": str(self._resolve_db_path(ctx))},
        }

    def load(
        self,
        tables: Mapping[str, Sequence[Mapping[str, Any]]],
        ctx: TargetWriteContext,
    ) -> TargetWriteReceipt:
        db_path = self._resolve_db_path(ctx)
        counts = {k: len(v) for k, v in tables.items()}
        if ctx.dry_run:
            return TargetWriteReceipt(
                provider_id=self.descriptor.provider_id,
                target_format="duckdb",
                domain_id=ctx.domain_id,
                data_version=ctx.data_version,
                table_row_counts=counts,
                committed=False,
                location=str(db_path),
                metadata={"dry_run": True},
            )

        executor = ctx.options.get("executor")
        if executor is not None:
            for raw_name, raw_rows in sorted(tables.items()):
                executor.load_table(raw_name, [dict(r) for r in raw_rows], ctx=ctx)
            return TargetWriteReceipt(
                provider_id=self.descriptor.provider_id,
                target_format="duckdb",
                domain_id=ctx.domain_id,
                data_version=ctx.data_version,
                table_row_counts=counts,
                committed=True,
                location=str(db_path),
            )

        try:
            duckdb_mod = importlib.import_module("duckdb")
        except ImportError as exc:
            raise OptionalConnectorUnavailableError(
                "DuckDB native target requires optional dependency 'duckdb' "
                "(install with `pip install 'local-bi-etl-core[duckdb]'`) or dlt runtime"
            ) from exc

        db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = duckdb_mod.connect(str(db_path))
        try:
            for raw_name, raw_rows in sorted(tables.items()):
                tbl = _validate_sql_identifier(raw_name.replace("/", "_").replace("-", "_"), "table_name")
                rows = [dict(r) for r in raw_rows]
                cols: list[str] = []
                seen: set[str] = set()
                for r in rows:
                    for c in r.keys():
                        if c not in seen:
                            seen.add(c)
                            cols.append(_validate_sql_identifier(str(c), "column_name"))
                if not cols:
                    continue
                col_defs = ", ".join(f'"{c}" VARCHAR' for c in cols)
                conn.execute(f'CREATE OR REPLACE TABLE "{tbl}" ({col_defs})')
                placeholders = ", ".join("?" for _ in cols)
                for r in rows:
                    conn.execute(
                        f'INSERT INTO "{tbl}" VALUES ({placeholders})',
                        [None if r.get(c) is None else str(r.get(c)) for c in cols],
                    )
        finally:
            conn.close()

        return TargetWriteReceipt(
            provider_id=self.descriptor.provider_id,
            target_format="duckdb",
            domain_id=ctx.domain_id,
            data_version=ctx.data_version,
            table_row_counts=counts,
            committed=True,
            location=str(db_path),
        )


class KafkaTargetProvider:
    """Kafka streaming target provider (injected producer callable or optional confluent_kafka)."""

    descriptor = TargetProviderDescriptor(
        provider_id="kafka",
        display_name="Apache Kafka",
        formats=("kafka", "json"),
        supports_atomic_swap=False,
        supports_streaming=True,
        dlt_destination=None,
        optional_extra="kafka",
    )

    def destination_spec(self, ctx: TargetWriteContext) -> dict[str, Any]:
        return {
            "destination": "kafka",
            "destination_kwargs": {
                "topic_prefix": str(ctx.options.get("topic_prefix") or ctx.domain_id),
            },
        }

    def load(
        self,
        tables: Mapping[str, Sequence[Mapping[str, Any]]],
        ctx: TargetWriteContext,
    ) -> TargetWriteReceipt:
        topic_prefix = str(ctx.options.get("topic_prefix") or ctx.domain_id).strip()
        counts = {k: len(v) for k, v in tables.items()}
        if ctx.dry_run:
            return TargetWriteReceipt(
                provider_id=self.descriptor.provider_id,
                target_format="kafka",
                domain_id=ctx.domain_id,
                data_version=ctx.data_version,
                table_row_counts=counts,
                committed=False,
                location=f"kafka://{topic_prefix}",
                metadata={"dry_run": True},
            )

        producer_fn = ctx.options.get("producer_fn")
        published_topics: dict[str, int] = {}
        if callable(producer_fn):
            for raw_name, raw_rows in sorted(tables.items()):
                topic = f"{topic_prefix}.{raw_name.replace('/', '.')}"
                sent = 0
                for row in raw_rows:
                    key = str(row.get("source_id") or row.get("id") or f"{ctx.data_version}:{sent}")
                    payload = json.dumps(dict(row), ensure_ascii=False, default=str).encode("utf-8")
                    producer_fn(topic, key.encode("utf-8"), payload)
                    sent += 1
                published_topics[topic] = sent
            return TargetWriteReceipt(
                provider_id=self.descriptor.provider_id,
                target_format="kafka",
                domain_id=ctx.domain_id,
                data_version=ctx.data_version,
                table_row_counts=counts,
                committed=True,
                location=f"kafka://{topic_prefix}",
                metadata={"published_topics": published_topics},
            )

        try:
            confluent_kafka = importlib.import_module("confluent_kafka")
        except ImportError as exc:
            raise OptionalConnectorUnavailableError(
                "Kafka target provider requires optional dependency 'confluent-kafka' "
                "(install with `pip install 'local-bi-etl-core[kafka]'`) or options['producer_fn']"
            ) from exc

        bootstrap = str(
            ctx.options.get("bootstrap_servers") or os.environ.get("KAFKA_BOOTSTRAP_SERVERS") or ""
        ).strip()
        if not bootstrap:
            raise ValueError("kafka target provider requires bootstrap_servers or KAFKA_BOOTSTRAP_SERVERS")
        producer = confluent_kafka.Producer({"bootstrap.servers": bootstrap})
        for raw_name, raw_rows in sorted(tables.items()):
            topic = f"{topic_prefix}.{raw_name.replace('/', '.')}"
            sent = 0
            for row in raw_rows:
                key = str(row.get("source_id") or row.get("id") or f"{ctx.data_version}:{sent}")
                payload = json.dumps(dict(row), ensure_ascii=False, default=str).encode("utf-8")
                producer.produce(topic, key=key.encode("utf-8"), value=payload)
                sent += 1
            published_topics[topic] = sent
        producer.flush(10.0)
        return TargetWriteReceipt(
            provider_id=self.descriptor.provider_id,
            target_format="kafka",
            domain_id=ctx.domain_id,
            data_version=ctx.data_version,
            table_row_counts=counts,
            committed=True,
            location=f"kafka://{topic_prefix}",
            metadata={"published_topics": published_topics},
        )


# ---------------------------------------------------------------------------
# Provider Registries
# ---------------------------------------------------------------------------


class SourceProviderRegistry:
    """Registry for pluggable ETL SourceProvider implementations."""

    def __init__(self) -> None:
        self._providers: dict[str, SourceProvider] = {}
        self._aliases: dict[str, str] = {}

    def register(self, provider: SourceProvider, *, replace: bool = False) -> None:
        pid = provider.descriptor.provider_id.strip().lower()
        if not pid:
            raise ProviderRegistryError("provider_id must be non-empty")
        if pid in self._providers and not replace:
            raise ProviderRegistryError(f"Source provider already registered: {pid!r}")
        self._providers[pid] = provider
        for alias in provider.descriptor.aliases:
            clean_alias = alias.strip().lower()
            if clean_alias and clean_alias != pid:
                self._aliases[clean_alias] = pid

    def resolve_id(self, name: str) -> str:
        key = str(name or "").strip().lower()
        if key in self._providers:
            return key
        if key in self._aliases:
            return self._aliases[key]
        available = ", ".join(sorted(self._providers.keys()))
        raise ProviderRegistryError(f"Unknown source provider {name!r}; available: {available}")

    def get(self, name: str) -> SourceProvider:
        return self._providers[self.resolve_id(name)]

    def has(self, name: str) -> bool:
        key = str(name or "").strip().lower()
        return key in self._providers or key in self._aliases

    def list_descriptors(self) -> tuple[SourceProviderDescriptor, ...]:
        return tuple(p.descriptor for _, p in sorted(self._providers.items()))


class TargetProviderRegistry:
    """Registry for pluggable ETL TargetProvider implementations."""

    def __init__(self) -> None:
        self._providers: dict[str, TargetProvider] = {}
        self._aliases: dict[str, str] = {}

    def register(self, provider: TargetProvider, *, replace: bool = False) -> None:
        pid = provider.descriptor.provider_id.strip().lower()
        if not pid:
            raise ProviderRegistryError("provider_id must be non-empty")
        if pid in self._providers and not replace:
            raise ProviderRegistryError(f"Target provider already registered: {pid!r}")
        self._providers[pid] = provider
        for alias in provider.descriptor.aliases:
            clean_alias = alias.strip().lower()
            if clean_alias and clean_alias != pid:
                self._aliases[clean_alias] = pid

    def resolve_id(self, name: str) -> str:
        key = str(name or "").strip().lower()
        if key in self._providers:
            return key
        if key in self._aliases:
            return self._aliases[key]
        available = ", ".join(sorted(self._providers.keys()))
        raise ProviderRegistryError(f"Unknown target provider {name!r}; available: {available}")

    def get(self, name: str) -> TargetProvider:
        return self._providers[self.resolve_id(name)]

    def has(self, name: str) -> bool:
        key = str(name or "").strip().lower()
        return key in self._providers or key in self._aliases

    def list_descriptors(self) -> tuple[TargetProviderDescriptor, ...]:
        return tuple(p.descriptor for _, p in sorted(self._providers.items()))


def create_default_source_registry() -> SourceProviderRegistry:
    reg = SourceProviderRegistry()
    reg.register(LocalJsonSourceProvider())
    reg.register(CsvSourceProvider())
    reg.register(ParquetFilesystemSourceProvider())
    reg.register(SqliteSourceProvider())
    reg.register(PostgresSourceProvider())
    reg.register(KafkaSourceProvider())
    reg.register(FeishuBitableSourceProvider())
    return reg


def create_default_target_registry() -> TargetProviderRegistry:
    reg = TargetProviderRegistry()
    reg.register(FilesystemParquetTargetProvider())
    reg.register(FilesystemCsvTargetProvider())
    reg.register(FilesystemJsonlTargetProvider())
    reg.register(SqliteTargetProvider())
    reg.register(PgliteExportTargetProvider())
    reg.register(PostgresTargetProvider())
    reg.register(DuckdbTargetProvider())
    reg.register(KafkaTargetProvider())
    return reg


__all__ = [
    "CsvSourceProvider",
    "DuckdbTargetProvider",
    "FeishuBitableSourceProvider",
    "FilesystemCsvTargetProvider",
    "FilesystemJsonlTargetProvider",
    "FilesystemParquetTargetProvider",
    "KafkaSourceProvider",
    "KafkaTargetProvider",
    "LocalJsonSourceProvider",
    "OptionalConnectorUnavailableError",
    "ParquetFilesystemSourceProvider",
    "PgliteExportTargetProvider",
    "PostgresSourceProvider",
    "PostgresTargetProvider",
    "ProviderRegistryError",
    "SourceExtractContext",
    "SourceProvider",
    "SourceProviderDescriptor",
    "SourceProviderRegistry",
    "SourceTableBatch",
    "SqliteSourceProvider",
    "SqliteTargetProvider",
    "TargetProvider",
    "TargetProviderDescriptor",
    "TargetProviderRegistry",
    "TargetWriteContext",
    "TargetWriteReceipt",
    "create_default_source_registry",
    "create_default_target_registry",
]
